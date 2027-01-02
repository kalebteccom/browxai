//! Windows Win32 + UI Automation (`CUIAutomation8`) read-only implementation
//! (RFC 0016 sections 6.1, 6.2, 6.5). Compiled only on `cfg(windows)`.

use std::collections::HashSet;
use std::ffi::c_void;

use windows::core::{Interface, BOOL, PCSTR, PWSTR};
use windows::Win32::Foundation::{
    CloseHandle, ERROR_INSUFFICIENT_BUFFER, HANDLE, HWND, LPARAM, POINT, RECT,
};
use windows::Win32::Security::{
    GetSidSubAuthority, GetSidSubAuthorityCount, GetTokenInformation, TokenIntegrityLevel,
    TOKEN_MANDATORY_LABEL, TOKEN_QUERY,
};
use windows::Win32::Storage::Packaging::Appx::GetApplicationUserModelId;
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED,
    SAFEARRAY,
};
use windows::Win32::System::LibraryLoader::{GetModuleHandleA, GetProcAddress};
use windows::Win32::System::Ole::{
    SafeArrayAccessData, SafeArrayDestroy, SafeArrayGetLBound, SafeArrayGetUBound,
    SafeArrayUnaccessData,
};
use windows::Win32::System::SystemInformation::{GetTickCount, OSVERSIONINFOW};
use windows::Win32::System::Threading::{
    GetCurrentProcess, OpenProcess, OpenProcessToken, QueryFullProcessImageNameW,
    PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows::Win32::UI::Accessibility::{
    CUIAutomation8, IUIAutomation, IUIAutomationCacheRequest, IUIAutomationElement,
    IUIAutomationValuePattern, TreeScope_Subtree, UIA_AutomationIdPropertyId,
    UIA_BoundingRectanglePropertyId, UIA_ClassNamePropertyId, UIA_ControlTypePropertyId,
    UIA_FrameworkIdPropertyId, UIA_HasKeyboardFocusPropertyId, UIA_IsDialogPropertyId,
    UIA_IsEnabledPropertyId, UIA_IsOffscreenPropertyId, UIA_IsPasswordPropertyId,
    UIA_NamePropertyId, UIA_ProcessIdPropertyId, UIA_ValuePatternId,
};
use windows::Win32::UI::HiDpi::{
    GetAwarenessFromDpiAwarenessContext, GetThreadDpiAwarenessContext,
    SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
    DPI_AWARENESS_PER_MONITOR_AWARE,
};
use windows::Win32::UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO};
use windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetAncestor, GetForegroundWindow, GetWindowRect, GetWindowTextLengthW,
    GetWindowTextW, GetWindowThreadProcessId, IsIconic, IsWindowVisible, WindowFromPoint, GA_ROOT,
};

use browxai_desktop_core::budget::{HARD_MAX_DEPTH, HARD_MAX_NODES};
use browxai_desktop_core::{HelperError, HelperResult, WalkBudget};
use browxai_desktop_protocol::{
    DesktopApp, DesktopElementPath, DesktopForeground, DesktopHit, DesktopMatch, DesktopQuery,
    DesktopTree, DesktopTreeBudget, DesktopWindow, NativePoint, NativeRect, TreeScope,
    DESKTOP_WINDOW_NOT_FOUND, WINDOWS_APP_ELEVATED_TARGET, WINDOWS_APP_UIA_ERROR,
};

use crate::identity::{
    control_type_name, display_name_from_path, format_aumid, format_hwnd, format_image_path,
    format_windows_version, integrity_is_elevated, parse_hwnd,
};
use crate::input::{normalized_exe_basename, own_input};
use crate::tree_walk::{
    admit_node, locate_in_tree, match_query_in_tree, materialize_tree_from_walk, RawUiaNode,
    MAX_UIA_MATCHES, MAX_UIA_TREE_DEPTH,
};

pub(crate) struct HandleGuard(pub(crate) HANDLE);
impl Drop for HandleGuard {
    fn drop(&mut self) {
        if !self.0.is_invalid() {
            // SAFETY: closes owned Win32 handle once.
            let _ = unsafe { CloseHandle(self.0) };
        }
    }
}

pub(crate) struct ComGuard(bool);
impl ComGuard {
    pub(crate) fn init() -> Self {
        // SAFETY: thread-local COM init for UIA; balanced by `CoUninitialize` when S_OK/S_FALSE.
        let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
        Self(hr.is_ok())
    }
}
impl Drop for ComGuard {
    fn drop(&mut self) {
        if self.0 {
            // SAFETY: balanced with `CoInitializeEx` on the same thread.
            unsafe { CoUninitialize() };
        }
    }
}

/// Make this process per-monitor DPI aware, so window frames, screen metrics,
/// captures and `SendInput` use the physical pixels UI Automation reports.
/// Call it before any other window call.
pub fn enable_per_monitor_dpi() -> Result<(), String> {
    // SAFETY: takes a constant awareness context. It fails when the awareness is already set.
    let set = unsafe { SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
    // SAFETY: reads the awareness of the calling thread, which follows the process.
    let awareness = unsafe { GetAwarenessFromDpiAwarenessContext(GetThreadDpiAwarenessContext()) };
    if awareness == DPI_AWARENESS_PER_MONITOR_AWARE {
        return Ok(());
    }
    Err(format!(
        "could not make the helper per-monitor DPI aware (awareness {}): {set:?}",
        awareness.0
    ))
}

/// Query true Windows version via `ntdll!RtlGetVersion` (unaffected by manifest shims).
pub fn rtl_get_version() -> String {
    type RtlGetVersionFn = unsafe extern "system" fn(*mut OSVERSIONINFOW) -> i32;
    let module_name = b"ntdll.dll\0";
    let proc_name = b"RtlGetVersion\0";
    // SAFETY: `ntdll.dll` is loaded in every Win32 process; function pointer signature matches WDK.
    unsafe {
        if let Ok(hmod) = GetModuleHandleA(PCSTR(module_name.as_ptr())) {
            if let Some(raw_fn) = GetProcAddress(hmod, PCSTR(proc_name.as_ptr())) {
                let func: RtlGetVersionFn = std::mem::transmute(raw_fn);
                let mut info = OSVERSIONINFOW {
                    dwOSVersionInfoSize: std::mem::size_of::<OSVERSIONINFOW>() as u32,
                    ..Default::default()
                };
                if func(&mut info) == 0 {
                    return format_windows_version(
                        info.dwMajorVersion,
                        info.dwMinorVersion,
                        info.dwBuildNumber,
                    );
                }
            }
        }
    }
    "windows".to_string()
}

fn token_integrity_rid(process: HANDLE) -> Result<u32, String> {
    let mut token = HANDLE::default();
    // SAFETY: opens query-only token on valid process handle.
    unsafe { OpenProcessToken(process, TOKEN_QUERY, &mut token) }
        .map_err(|e| format!("OpenProcessToken failed: {e}"))?;
    let _guard = HandleGuard(token);

    let mut needed: u32 = 0;
    // SAFETY: querying required buffer size with null buffer is documented Win32 behavior.
    let first = unsafe { GetTokenInformation(token, TokenIntegrityLevel, None, 0, &mut needed) };
    if let Err(err) = first {
        if err.code() != ERROR_INSUFFICIENT_BUFFER.into() {
            return Err(format!(
                "GetTokenInformation(TokenIntegrityLevel) size query failed: {err}"
            ));
        }
    }
    if (needed as usize) < std::mem::size_of::<TOKEN_MANDATORY_LABEL>() || needed > 4096 {
        return Err(format!(
            "TokenIntegrityLevel returned invalid size {needed}."
        ));
    }
    let words = (needed as usize).div_ceil(std::mem::size_of::<u64>());
    let mut buf = vec![0u64; words];
    let byte_cap = (words * std::mem::size_of::<u64>()) as u32;
    // SAFETY: `buf` is 8-byte aligned and holds at least `needed` bytes for `TOKEN_MANDATORY_LABEL`.
    unsafe {
        GetTokenInformation(
            token,
            TokenIntegrityLevel,
            Some(buf.as_mut_ptr().cast::<c_void>()),
            byte_cap,
            &mut needed,
        )
    }
    .map_err(|e| format!("GetTokenInformation(TokenIntegrityLevel) failed: {e}"))?;
    if (needed as usize) < std::mem::size_of::<TOKEN_MANDATORY_LABEL>() || needed > 4096 {
        return Err(format!(
            "TokenIntegrityLevel returned invalid size {needed}."
        ));
    }

    // SAFETY: `buf` contains a populated `TOKEN_MANDATORY_LABEL` and SID pointer.
    let label = unsafe { &*(buf.as_ptr().cast::<TOKEN_MANDATORY_LABEL>()) };
    if label.Label.Sid.is_invalid() {
        return Err("TokenIntegrityLevel returned an invalid SID.".to_string());
    }
    let count_ptr = unsafe { GetSidSubAuthorityCount(label.Label.Sid) };
    if count_ptr.is_null() {
        return Err("GetSidSubAuthorityCount returned null.".to_string());
    }
    let count = unsafe { *count_ptr };
    if count == 0 {
        return Err("Integrity SID has zero subauthorities.".to_string());
    }
    let rid_ptr = unsafe { GetSidSubAuthority(label.Label.Sid, u32::from(count - 1)) };
    if rid_ptr.is_null() {
        return Err("GetSidSubAuthority returned null.".to_string());
    }
    Ok(unsafe { *rid_ptr })
}

/// Refuse with `windows-app-elevated-target` whenever the target process runs
/// at a higher integrity level than the helper (RFC 0016 section 6.2).
pub fn ensure_not_elevated(target_pid: u32) -> HelperResult<()> {
    // SAFETY: `GetCurrentProcess` pseudo-handle requires no close.
    let self_rid = token_integrity_rid(unsafe { GetCurrentProcess() }).map_err(|e| {
        HelperError::refused(
            WINDOWS_APP_UIA_ERROR,
            format!("could not read helper integrity level: {e}"),
        )
    })?;
    // SAFETY: opens target process with query-limited rights; access denied implies higher integrity/PPL.
    let target = match unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, target_pid) }
    {
        Ok(h) => h,
        Err(_) => {
            return Err(HelperError::refused(
                WINDOWS_APP_ELEVATED_TARGET,
                format!(
                    "target pid {target_pid} could not be queried (likely elevated above helper integrity level)."
                ),
            ));
        }
    };
    let _guard = HandleGuard(target);
    let target_rid = match token_integrity_rid(target) {
        Ok(rid) => rid,
        Err(_) => {
            return Err(HelperError::refused(
                WINDOWS_APP_ELEVATED_TARGET,
                format!("target pid {target_pid} integrity level is above the helper's."),
            ));
        }
    };
    if integrity_is_elevated(self_rid, target_rid) {
        return Err(HelperError::refused(
            WINDOWS_APP_ELEVATED_TARGET,
            format!(
                "target pid {target_pid} runs at integrity 0x{target_rid:x} above helper 0x{self_rid:x}. browxai never elevates."
            ),
        ));
    }
    Ok(())
}

/// Time to walk a fetched window for one element, inside the client's 10 s call limit.
const LOCATE_MAX_MS: u64 = 4_000;

const MAX_QUERY_PATH_UTF16: usize = 32_768;

fn query_process_image_path(proc_handle: HANDLE) -> Option<String> {
    let mut cap = 1024usize;
    loop {
        let mut path_buf = vec![0u16; cap];
        let mut path_len = cap as u32;
        // SAFETY: writes Win32 drive-letter image path into `path_buf`.
        match unsafe {
            QueryFullProcessImageNameW(
                proc_handle,
                PROCESS_NAME_WIN32,
                PWSTR(path_buf.as_mut_ptr()),
                &mut path_len,
            )
        } {
            Ok(()) => {
                if path_len == 0 || (path_len as usize) > path_buf.len() {
                    return None;
                }
                return Some(String::from_utf16_lossy(&path_buf[..path_len as usize]));
            }
            Err(err) if err.code() == ERROR_INSUFFICIENT_BUFFER.into() => {
                if cap >= MAX_QUERY_PATH_UTF16 {
                    return None;
                }
                cap = (cap * 2).min(MAX_QUERY_PATH_UTF16);
            }
            Err(_) => return None,
        }
    }
}

/// Always read the owning process's normalized executable basename via
/// `QueryFullProcessImageNameW` (independent of AUMID) for G9 system-surface checks.
pub(crate) fn process_exe_basename(pid: u32) -> Option<String> {
    if pid == 0 {
        return None;
    }
    // SAFETY: query-only process open to read full image path.
    let proc_handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }.ok()?;
    let _guard = HandleGuard(proc_handle);
    let raw_path = query_process_image_path(proc_handle)?;
    let base = normalized_exe_basename(&raw_path);
    (!base.is_empty()).then_some(base)
}

pub(crate) fn app_identity_for_pid(pid: u32) -> Option<(String, String)> {
    // SAFETY: query-only process open to read AUMID or full image path.
    let proc_handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }.ok()?;
    let _guard = HandleGuard(proc_handle);

    let mut aumid_len: u32 = 256;
    let mut aumid_buf = vec![0u16; aumid_len as usize];
    // SAFETY: writes up to `aumid_len` UTF-16 code units into `aumid_buf`.
    let mut rc = unsafe {
        GetApplicationUserModelId(
            proc_handle,
            &mut aumid_len,
            Some(PWSTR(aumid_buf.as_mut_ptr())),
        )
    };
    if rc == ERROR_INSUFFICIENT_BUFFER && aumid_len > 0 && aumid_len <= 1024 {
        aumid_buf.resize(aumid_len as usize, 0);
        // SAFETY: `aumid_buf` now holds `aumid_len` UTF-16 code units.
        rc = unsafe {
            GetApplicationUserModelId(
                proc_handle,
                &mut aumid_len,
                Some(PWSTR(aumid_buf.as_mut_ptr())),
            )
        };
    }
    if rc.0 == 0 && aumid_len > 1 && (aumid_len as usize) <= aumid_buf.len() {
        let aumid = String::from_utf16_lossy(&aumid_buf[..(aumid_len as usize - 1)]);
        if let Ok(id) = format_aumid(&aumid) {
            return Some((id, aumid));
        }
    }

    let raw_path = query_process_image_path(proc_handle)?;
    let identity = format_image_path(&raw_path).ok()?;
    let name = display_name_from_path(&raw_path);
    Some((identity, name))
}

fn window_title(hwnd: HWND) -> String {
    // SAFETY: reads title length of an enumerated top-level window.
    let len = unsafe { GetWindowTextLengthW(hwnd) };
    if len <= 0 {
        return String::new();
    }
    let mut buf = vec![0u16; (len as usize) + 1];
    // SAFETY: writes at most `buf.len()` UTF-16 code units.
    let copied = unsafe { GetWindowTextW(hwnd, &mut buf) };
    if copied <= 0 {
        return String::new();
    }
    String::from_utf16_lossy(&buf[..copied as usize])
}

pub(crate) fn window_rect(hwnd: HWND) -> NativeRect {
    let mut r = RECT::default();
    // SAFETY: fills `r` with screen-space bounds of `hwnd`.
    let _ = unsafe { GetWindowRect(hwnd, &mut r) };
    NativeRect {
        x: f64::from(r.left),
        y: f64::from(r.top),
        width: (f64::from(r.right) - f64::from(r.left)).max(0.0),
        height: (f64::from(r.bottom) - f64::from(r.top)).max(0.0),
    }
}

pub(crate) fn window_pid(hwnd: HWND) -> u32 {
    let mut pid: u32 = 0;
    // SAFETY: writes owning PID into `pid`.
    unsafe {
        let _ = GetWindowThreadProcessId(hwnd, Some(&mut pid));
    }
    pid
}

pub(crate) fn collect_top_level_hwnds() -> Vec<HWND> {
    unsafe extern "system" fn enum_cb(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let list = &mut *(lparam.0 as *mut Vec<HWND>);
        list.push(hwnd);
        BOOL(1)
    }
    let mut hwnds: Vec<HWND> = Vec::new();
    let lparam = LPARAM((&mut hwnds as *mut Vec<HWND>) as isize);
    // SAFETY: `hwnds` outlives the synchronous `EnumWindows` invocation.
    let _ = unsafe { EnumWindows(Some(enum_cb), lparam) };
    hwnds
}

/// Identities that own any top-level window, hidden ones included.
pub(crate) fn window_owner_identities() -> Vec<String> {
    let mut seen = HashSet::new();
    collect_top_level_hwnds()
        .into_iter()
        .map(window_pid)
        .filter(|pid| *pid != 0 && seen.insert(*pid))
        .filter_map(|pid| app_identity_for_pid(pid).map(|(identity, _)| identity))
        .collect()
}

pub fn enumerate_apps() -> HelperResult<Vec<DesktopApp>> {
    let fg_hwnd = unsafe { GetForegroundWindow() };
    let fg_pid = if fg_hwnd.0.is_null() {
        0
    } else {
        window_pid(fg_hwnd)
    };
    let mut seen = HashSet::new();
    let mut apps = Vec::new();
    for hwnd in collect_top_level_hwnds() {
        if !unsafe { IsWindowVisible(hwnd) }.as_bool() {
            continue;
        }
        let pid = window_pid(hwnd);
        if pid == 0 || !seen.insert(pid) {
            continue;
        }
        if let Some((identity, name)) = app_identity_for_pid(pid) {
            apps.push(DesktopApp {
                identity,
                pid,
                name,
                frontmost: pid == fg_pid,
                started: None,
            });
        }
    }
    Ok(apps)
}

pub fn enumerate_windows(pid: u32) -> HelperResult<Vec<DesktopWindow>> {
    ensure_not_elevated(pid)?;
    let fg_hwnd = unsafe { GetForegroundWindow() };
    let mut out = Vec::new();
    for hwnd in collect_top_level_hwnds() {
        if window_pid(hwnd) != pid {
            continue;
        }
        let visible = unsafe { IsWindowVisible(hwnd) }.as_bool();
        let minimized = unsafe { IsIconic(hwnd) }.as_bool();
        if !visible && !minimized {
            continue;
        }
        let frame = window_rect(hwnd);
        if !minimized && (frame.width <= 0.0 || frame.height <= 0.0) {
            continue;
        }
        out.push(DesktopWindow {
            window_id: format_hwnd(hwnd.0 as usize),
            pid,
            title: window_title(hwnd),
            frame,
            on_screen: visible && !minimized,
            focused: hwnd == fg_hwnd,
            minimized,
        });
    }
    Ok(out)
}

pub fn frontmost_window() -> HelperResult<DesktopForeground> {
    let fg_hwnd = unsafe { GetForegroundWindow() };
    if fg_hwnd.0.is_null() {
        return Ok(DesktopForeground {
            pid: 0,
            identity: None,
            focused_window_id: None,
        });
    }
    let pid = window_pid(fg_hwnd);
    let identity = app_identity_for_pid(pid).map(|(id, _)| id);
    Ok(DesktopForeground {
        pid,
        identity,
        focused_window_id: Some(format_hwnd(fg_hwnd.0 as usize)),
    })
}

pub fn hit_test_point(point: NativePoint) -> HelperResult<DesktopHit> {
    if !point.x.is_finite() || !point.y.is_finite() {
        return Err(HelperError::point_not_in_target(
            "hit-test point coordinates must be finite numbers.",
        ));
    }
    let pt = POINT {
        x: point.x.round() as i32,
        y: point.y.round() as i32,
    };
    // SAFETY: Win32 hit test returning the window under screen point `pt`.
    let hwnd = unsafe { WindowFromPoint(pt) };
    if hwnd.0.is_null() {
        return Ok(DesktopHit {
            pid: 0,
            window_id: None,
            role: None,
        });
    }
    // SAFETY: resolves top-level root window owning `hwnd`.
    let root = unsafe { GetAncestor(hwnd, GA_ROOT) };
    let effective = if root.0.is_null() { hwnd } else { root };
    let pid = window_pid(effective);
    Ok(DesktopHit {
        pid,
        window_id: Some(format_hwnd(effective.0 as usize)),
        role: None,
    })
}

pub(crate) fn last_input_tick() -> HelperResult<Option<u32>> {
    let mut info = LASTINPUTINFO {
        cbSize: std::mem::size_of::<LASTINPUTINFO>() as u32,
        dwTime: 0,
    };
    // SAFETY: `cbSize` is initialized as required by `GetLastInputInfo`.
    let ok = unsafe { GetLastInputInfo(&mut info) }.as_bool();
    if !ok {
        return Ok(None);
    }
    Ok(Some(info.dwTime))
}

/// How long the person has not used the mouse or keyboard. This helper's own
/// input is left out.
pub fn human_idle_ms() -> HelperResult<u64> {
    let Some(last_tick) = last_input_tick()? else {
        return Ok(0);
    };
    let now = unsafe { GetTickCount() };
    Ok(u64::from(
        now.wrapping_sub(own_input().person_tick(last_tick)),
    ))
}

fn create_cache_request(uia: &IUIAutomation) -> HelperResult<IUIAutomationCacheRequest> {
    // SAFETY: UIA COM calls on initialized thread.
    unsafe {
        let req = uia.CreateCacheRequest().map_err(|e| {
            HelperError::refused(
                WINDOWS_APP_UIA_ERROR,
                format!("CreateCacheRequest failed: {e}"),
            )
        })?;
        for prop in [
            UIA_ControlTypePropertyId,
            UIA_NamePropertyId,
            UIA_AutomationIdPropertyId,
            UIA_BoundingRectanglePropertyId,
            UIA_IsEnabledPropertyId,
            UIA_IsOffscreenPropertyId,
            UIA_HasKeyboardFocusPropertyId,
            UIA_IsPasswordPropertyId,
            UIA_ProcessIdPropertyId,
            UIA_ClassNamePropertyId,
            UIA_FrameworkIdPropertyId,
            UIA_IsDialogPropertyId,
        ] {
            let _ = req.AddProperty(prop);
        }
        let _ = req.SetTreeScope(TreeScope_Subtree);
        if let Ok(cond) = uia.ControlViewCondition() {
            let _ = req.SetTreeFilter(&cond);
        }
        Ok(req)
    }
}

fn element_runtime_id(el: &IUIAutomationElement) -> Option<Vec<i32>> {
    struct SafeArrayGuard(*mut SAFEARRAY);
    impl Drop for SafeArrayGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                // SAFETY: `self.0` was returned by `IUIAutomationElement::GetRuntimeId`.
                let _ = unsafe { SafeArrayDestroy(self.0) };
            }
        }
    }
    struct SafeArrayAccessGuard(*mut SAFEARRAY);
    impl Drop for SafeArrayAccessGuard {
        fn drop(&mut self) {
            // SAFETY: balanced with `SafeArrayAccessData`.
            let _ = unsafe { SafeArrayUnaccessData(self.0) };
        }
    }

    // SAFETY: UIA COM call returning an owned 1D VT_I4 SAFEARRAY.
    let psa = unsafe { el.GetRuntimeId() }.ok()?;
    if psa.is_null() {
        return None;
    }
    let _sa_guard = SafeArrayGuard(psa);
    // SAFETY: `psa` is valid and non-null for the lifetime of `_sa_guard`.
    let lbound = unsafe { SafeArrayGetLBound(psa, 1) }.ok()?;
    let ubound = unsafe { SafeArrayGetUBound(psa, 1) }.ok()?;
    if ubound < lbound {
        return None;
    }
    let count = usize::try_from(ubound.checked_sub(lbound)?.checked_add(1)?).ok()?;
    if count == 0 || count > 128 {
        return None;
    }
    if unsafe { (*psa).cbElements } as usize != std::mem::size_of::<i32>() {
        return None;
    }
    let mut data_ptr: *mut c_void = std::ptr::null_mut();
    unsafe { SafeArrayAccessData(psa, &mut data_ptr) }.ok()?;
    let _access_guard = SafeArrayAccessGuard(psa);
    if data_ptr.is_null() || !(data_ptr as usize).is_multiple_of(std::mem::align_of::<i32>()) {
        return None;
    }
    // SAFETY: `data_ptr` is aligned, non-null, locked, and holds `count` `i32` elements.
    let slice = unsafe { std::slice::from_raw_parts(data_ptr.cast::<i32>(), count) };
    Some(slice.to_vec())
}

/// One walk over the cached elements of a process's windows.
struct UiaWalk<'a> {
    window_id: &'a str,
    pid: u32,
    budget: &'a mut WalkBudget,
    visited: HashSet<Vec<i32>>,
    /// The element behind each returned node, in pre-order. Set to find an element
    /// to act on; no field value is read then.
    elements: Option<Vec<IUIAutomationElement>>,
}

impl UiaWalk<'_> {
    fn extract(&mut self, el: &IUIAutomationElement, depth: u32) -> Option<RawUiaNode> {
        if depth > MAX_UIA_TREE_DEPTH {
            return None;
        }
        if let Some(rid) = element_runtime_id(el) {
            if !self.visited.insert(rid) {
                return None;
            }
        }
        // SAFETY: all cached property getters read from the COM cache built by `ElementFromHandleBuildCache`.
        unsafe {
            let control_type = el.CachedControlType().map(|c| c.0).unwrap_or(50025);
            let role = control_type_name(control_type).to_string();
            let is_offscreen = el.CachedIsOffscreen().map(|b| b.as_bool()).unwrap_or(false);
            let rect = el
                .CachedBoundingRectangle()
                .map(|r| NativeRect {
                    x: f64::from(r.left),
                    y: f64::from(r.top),
                    width: (f64::from(r.right) - f64::from(r.left)).max(0.0),
                    height: (f64::from(r.bottom) - f64::from(r.top)).max(0.0),
                })
                .unwrap_or(NativeRect {
                    x: 0.0,
                    y: 0.0,
                    width: 0.0,
                    height: 0.0,
                });
            let visible = !is_offscreen;
            if depth > 0
                && browxai_desktop_core::budget::should_prune(
                    visible,
                    rect,
                    self.budget.include_hidden(),
                )
            {
                return None;
            }
            if !admit_node(self.budget, depth) {
                return None;
            }
            if let Some(elements) = &mut self.elements {
                elements.push(el.clone());
            }

            let password_prop = el.CachedIsPassword().map(|b| b.as_bool());
            let mut is_password = matches!(password_prop, Ok(true));
            let may_read_value = matches!(password_prop, Ok(false));
            let is_enabled = el.CachedIsEnabled().map(|b| b.as_bool()).unwrap_or(true);
            let has_focus = el
                .CachedHasKeyboardFocus()
                .map(|b| b.as_bool())
                .unwrap_or(false);
            let pid = el
                .CachedProcessId()
                .ok()
                .and_then(|p| u32::try_from(p).ok())
                .unwrap_or(self.pid);
            let class_name = el
                .CachedClassName()
                .map(|b| b.to_string())
                .unwrap_or_default();
            let automation_id = el
                .CachedAutomationId()
                .ok()
                .map(|b| b.to_string())
                .filter(|s| !s.is_empty());
            let name = el
                .CachedName()
                .ok()
                .map(|b| b.to_string())
                .filter(|s| !s.is_empty());
            let is_dialog = el
                .GetCachedPropertyValue(UIA_IsDialogPropertyId)
                .ok()
                .and_then(|v| bool::try_from(&v).ok())
                .unwrap_or(false);

            // Security invariant: fail closed on CachedIsPassword() AND re-check live
            // CurrentIsPassword() immediately before and after reading ValuePattern.
            // Only Ok(false) before and after permits exposing a value.
            let value = if self.elements.is_none()
                && may_read_value
                && (role == "Edit" || role == "Document")
            {
                let live_before_ok =
                    matches!(el.CurrentIsPassword().map(|b| b.as_bool()), Ok(false));
                if !live_before_ok {
                    is_password = true;
                    None
                } else {
                    let candidate = el
                        .GetCurrentPattern(UIA_ValuePatternId)
                        .ok()
                        .and_then(|u| u.cast::<IUIAutomationValuePattern>().ok())
                        .and_then(|vp| vp.CurrentValue().ok())
                        .map(|b| b.to_string());
                    let live_after_ok =
                        matches!(el.CurrentIsPassword().map(|b| b.as_bool()), Ok(false));
                    if !live_after_ok {
                        is_password = true;
                        None
                    } else {
                        candidate
                    }
                }
            } else {
                None
            };

            let mut children = Vec::new();
            if depth < MAX_UIA_TREE_DEPTH {
                if let Ok(arr) = el.GetCachedChildren() {
                    let len = arr.Length().unwrap_or(0);
                    for idx in 0..len {
                        if !self.budget.can_descend(depth + 1) {
                            break;
                        }
                        if let Ok(child) = arr.GetElement(idx) {
                            if let Some(node) = self.extract(&child, depth + 1) {
                                children.push(node);
                            }
                        }
                    }
                }
            }

            Some(RawUiaNode {
                class_name,
                role,
                is_dialog,
                automation_id,
                name,
                value,
                is_password,
                is_enabled,
                is_offscreen,
                has_keyboard_focus: has_focus,
                rect,
                window_id: self.window_id.to_string(),
                pid,
                children,
            })
        }
    }
}

/// Find the element `path` names in `hwnd`, through the same walk a snapshot takes.
pub(crate) fn locate_uia_element(
    uia: &IUIAutomation,
    hwnd: HWND,
    path: &DesktopElementPath,
) -> HelperResult<IUIAutomationElement> {
    let cache_req = create_cache_request(uia)?;
    // SAFETY: reads the UIA subtree of the verified target window.
    let root = unsafe { uia.ElementFromHandleBuildCache(hwnd, &cache_req) }.map_err(|e| {
        HelperError::refused(
            DESKTOP_WINDOW_NOT_FOUND,
            format!(
                "ElementFromHandleBuildCache({}) failed: {e}",
                path.window_id
            ),
        )
    })?;
    // Started after the fetch, and as wide as any snapshot can be.
    let mut budget = WalkBudget::new(&DesktopTreeBudget {
        max_nodes: HARD_MAX_NODES,
        max_depth: HARD_MAX_DEPTH,
        max_ms: LOCATE_MAX_MS,
        include_hidden: false,
        scope: TreeScope::Window,
    });
    let mut walk = UiaWalk {
        window_id: &path.window_id,
        pid: path.pid,
        budget: &mut budget,
        visited: HashSet::new(),
        elements: Some(Vec::new()),
    };
    let raw = walk.extract(&root, 0);
    let elements = walk.elements.take().unwrap_or_default();
    let gone = || {
        HelperError::stale_element(format!(
            "window '{}' gave no elements to look the target up in.",
            path.window_id
        ))
    };
    let tree = materialize_tree_from_walk(&raw.ok_or_else(gone)?, &budget);
    let order = locate_in_tree(&tree, path)?;
    elements.into_iter().nth(order).ok_or_else(gone)
}

fn walk_uia_tree_with_budget(
    pid: u32,
    window_id: &str,
    budget: &DesktopTreeBudget,
    walk_budget: &mut WalkBudget,
) -> HelperResult<DesktopTree> {
    ensure_not_elevated(pid)?;
    let _com = ComGuard::init();
    // SAFETY: instantiates in-proc COM CUIAutomation8 singleton.
    let uia: IUIAutomation =
        unsafe { CoCreateInstance(&CUIAutomation8, None, CLSCTX_INPROC_SERVER) }.map_err(|e| {
            HelperError::refused(
                WINDOWS_APP_UIA_ERROR,
                format!("CoCreateInstance(CUIAutomation8) failed: {e}"),
            )
        })?;
    let cache_req = create_cache_request(&uia)?;

    if budget.scope == TreeScope::App {
        let wins = enumerate_windows(pid)?;
        if wins.is_empty() {
            return Err(HelperError::refused(
                DESKTOP_WINDOW_NOT_FOUND,
                format!("no open window found for pid {pid}."),
            ));
        }
        let _ = walk_budget.try_visit(0);
        let mut win_raws = Vec::new();
        let mut walk = UiaWalk {
            window_id,
            pid,
            budget: &mut *walk_budget,
            visited: HashSet::new(),
            elements: None,
        };
        for w in &wins {
            if !walk.budget.can_descend(1) {
                break;
            }
            if let Ok(hwnd_val) = parse_hwnd(&w.window_id) {
                let hwnd = HWND(hwnd_val as *mut c_void);
                if let Ok(el) = unsafe { uia.ElementFromHandleBuildCache(hwnd, &cache_req) } {
                    walk.window_id = &w.window_id;
                    if let Some(node) = walk.extract(&el, 1) {
                        win_raws.push(node);
                    }
                }
            }
        }
        let synthetic = RawUiaNode {
            class_name: "Application".to_string(),
            role: "Window".to_string(),
            is_dialog: false,
            automation_id: None,
            name: None,
            value: None,
            is_password: false,
            is_enabled: true,
            is_offscreen: false,
            has_keyboard_focus: false,
            rect: NativeRect {
                x: 0.0,
                y: 0.0,
                width: 0.0,
                height: 0.0,
            },
            window_id: window_id.to_string(),
            pid,
            children: win_raws,
        };
        return Ok(materialize_tree_from_walk(&synthetic, walk_budget));
    }

    let hwnd_val =
        parse_hwnd(window_id).map_err(|e| HelperError::refused(DESKTOP_WINDOW_NOT_FOUND, e))?;
    let hwnd = HWND(hwnd_val as *mut c_void);
    let owner_pid = window_pid(hwnd);
    if owner_pid == 0 {
        return Err(HelperError::refused(
            DESKTOP_WINDOW_NOT_FOUND,
            format!("window {window_id} has no owning process."),
        ));
    }
    ensure_not_elevated(owner_pid)?;
    if owner_pid != pid {
        return Err(HelperError::refused(
            DESKTOP_WINDOW_NOT_FOUND,
            format!("window {window_id} does not belong to pid {pid}."),
        ));
    }
    // SAFETY: reads UIA subtree rooted at `hwnd` using our configured `CacheRequest`.
    let el = unsafe { uia.ElementFromHandleBuildCache(hwnd, &cache_req) }.map_err(|e| {
        HelperError::refused(
            DESKTOP_WINDOW_NOT_FOUND,
            format!("ElementFromHandleBuildCache({window_id}) failed: {e}"),
        )
    })?;
    let mut walk = UiaWalk {
        window_id,
        pid,
        budget: &mut *walk_budget,
        visited: HashSet::new(),
        elements: None,
    };
    let raw = walk.extract(&el, 0).ok_or_else(|| {
        HelperError::refused(
            DESKTOP_WINDOW_NOT_FOUND,
            format!("could not walk UIA tree for window {window_id}."),
        )
    })?;
    Ok(materialize_tree_from_walk(&raw, walk_budget))
}

pub fn walk_uia_tree(
    pid: u32,
    window_id: &str,
    budget: &DesktopTreeBudget,
) -> HelperResult<DesktopTree> {
    let mut walk_budget = WalkBudget::new(budget);
    walk_uia_tree_with_budget(pid, window_id, budget, &mut walk_budget)
}

pub fn find_uia(query: &DesktopQuery) -> HelperResult<Vec<DesktopMatch>> {
    ensure_not_elevated(query.pid)?;
    let wins = enumerate_windows(query.pid)?;
    let targets: Vec<DesktopWindow> = match query.window_id.as_deref() {
        Some(wid) => wins.into_iter().filter(|w| w.window_id == wid).collect(),
        None => wins,
    };
    let budget = DesktopTreeBudget {
        max_nodes: 2000,
        max_depth: 40,
        max_ms: 3000,
        include_hidden: false,
        scope: TreeScope::Window,
    };
    let mut walk_budget = WalkBudget::new(&budget);
    let mut matches = Vec::new();
    for w in targets {
        if !walk_budget.can_descend(0) || matches.len() >= MAX_UIA_MATCHES {
            break;
        }
        match walk_uia_tree_with_budget(query.pid, &w.window_id, &budget, &mut walk_budget) {
            Ok(tree) => {
                let remaining = MAX_UIA_MATCHES - matches.len();
                matches.extend(
                    match_query_in_tree(&tree.root, query)
                        .into_iter()
                        .take(remaining),
                );
            }
            Err(err) if err.code == DESKTOP_WINDOW_NOT_FOUND => continue,
            Err(err) => return Err(err),
        }
    }
    Ok(matches)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn per_monitor_dpi_awareness_is_set_and_can_be_asked_for_twice() {
        enable_per_monitor_dpi().unwrap();
        enable_per_monitor_dpi().unwrap();
    }
}
