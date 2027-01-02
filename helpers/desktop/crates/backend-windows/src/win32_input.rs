//! Windows UI Automation actions, `SendInput` pointer/keyboard/text/scroll, and
//! polite app/window lifecycle (`launch`, `quit`, `focusWindow`) (RFC 0016).
//! Compiled only on `cfg(windows)`.

use std::ffi::c_void;
use std::mem::size_of;

use windows::core::{Interface, BSTR, PCWSTR};
use windows::Win32::Foundation::{HWND, LPARAM, POINT, WPARAM};
use windows::Win32::System::Com::{CoCreateInstance, CLSCTX_INPROC_SERVER};
use windows::Win32::System::Threading::{
    CreateProcessW, PROCESS_CREATION_FLAGS, PROCESS_INFORMATION, STARTUPINFOW,
};
use windows::Win32::UI::Accessibility::{
    CUIAutomation8, IUIAutomation, IUIAutomationElement, IUIAutomationExpandCollapsePattern,
    IUIAutomationInvokePattern, IUIAutomationScrollItemPattern, IUIAutomationSelectionItemPattern,
    IUIAutomationTogglePattern, IUIAutomationValuePattern, UIA_ExpandCollapsePatternId,
    UIA_InvokePatternId, UIA_ScrollItemPatternId, UIA_SelectionItemPatternId, UIA_TogglePatternId,
    UIA_ValuePatternId,
};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    GetKeyboardLayout, SendInput, VkKeyScanExW, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE,
    KEYBDINPUT, KEYBD_EVENT_FLAGS, KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP, KEYEVENTF_UNICODE,
    MOUSEEVENTF_ABSOLUTE, MOUSEEVENTF_HWHEEL, MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP,
    MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP, MOUSEEVENTF_MOVE, MOUSEEVENTF_RIGHTDOWN,
    MOUSEEVENTF_RIGHTUP, MOUSEEVENTF_VIRTUALDESK, MOUSEEVENTF_WHEEL, MOUSEINPUT, MOUSE_EVENT_FLAGS,
    VIRTUAL_KEY,
};
use windows::Win32::UI::Shell::ShellExecuteW;
use windows::Win32::UI::WindowsAndMessaging::{
    GetAncestor, GetForegroundWindow, GetSystemMetrics, GetWindowThreadProcessId, IsIconic,
    PostMessageW, SetForegroundWindow, ShowWindow, WindowFromPoint, GA_ROOT, SM_CXVIRTUALSCREEN,
    SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN, SW_RESTORE, SW_SHOWNORMAL, WM_CLOSE,
};

use browxai_desktop_core::fence::check_human_first;
use browxai_desktop_core::{HelperError, HelperResult};
use browxai_desktop_protocol::{
    DesktopApp, DesktopElementAction, DesktopElementPath, DesktopInputTarget, DesktopKeyChord,
    DesktopModifier, DesktopMouseButton, DesktopPointerEvent, DesktopPointerKind, NativePoint,
    TextResult, DESKTOP_ACTION_FAILED, DESKTOP_APP_HIGH_REACH, DESKTOP_APP_NOT_RUNNING,
    DESKTOP_WINDOW_NOT_FOUND, WINDOWS_APP_FOCUS_DENIED, WINDOWS_APP_UIA_ERROR,
};

use crate::identity::{display_name_from_path, format_hwnd, parse_hwnd};
use crate::input::{
    check_not_password_field, configured_human_idle_ms, is_denied_launch_binary,
    is_denied_system_surface, is_extended_key, is_operator_stopped, let_go_if_refused, modifier_vk,
    normalize_canonical_windows_path, own_input, parse_launch_target, plan_key, point_in_rect,
    require_not_stopped, scroll_wheel_delta, to_sendinput_abs, type_text, KeyPlan, LaunchTarget,
    TypingHost,
};
use crate::win32::{
    app_identity_for_pid, collect_top_level_hwnds, ensure_not_elevated, human_idle_ms,
    last_input_tick, locate_uia_element, process_exe_basename, window_owner_identities, window_pid,
    window_rect, ComGuard, HandleGuard,
};

fn to_wide_nul(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

fn create_uia() -> HelperResult<IUIAutomation> {
    // SAFETY: instantiates in-proc COM CUIAutomation8 singleton on an initialized COM thread.
    unsafe { CoCreateInstance(&CUIAutomation8, None, CLSCTX_INPROC_SERVER) }.map_err(|e| {
        HelperError::refused(
            WINDOWS_APP_UIA_ERROR,
            format!("CoCreateInstance(CUIAutomation8) failed: {e}"),
        )
    })
}

fn parse_target_hwnd(pid: u32, window_id: &str) -> HelperResult<HWND> {
    let hwnd_val =
        parse_hwnd(window_id).map_err(|e| HelperError::refused(DESKTOP_WINDOW_NOT_FOUND, e))?;
    let hwnd = HWND(hwnd_val as *mut c_void);
    let owner_pid = window_pid(hwnd);
    if owner_pid == 0 {
        return Err(HelperError::refused(
            DESKTOP_WINDOW_NOT_FOUND,
            format!("window '{window_id}' has no owning process."),
        ));
    }
    ensure_not_elevated(owner_pid)?;
    if owner_pid != pid {
        return Err(HelperError::refused(
            DESKTOP_WINDOW_NOT_FOUND,
            format!("window '{window_id}' does not belong to pid {pid}."),
        ));
    }
    let Some(exe) = process_exe_basename(owner_pid) else {
        return Err(HelperError::refused(
            DESKTOP_APP_HIGH_REACH,
            "target window owning executable could not be verified.",
        ));
    };
    if is_denied_system_surface(&exe) {
        return Err(HelperError::refused(
            DESKTOP_APP_HIGH_REACH,
            "target window belongs to a protected Windows system surface.",
        ));
    }
    Ok(hwnd)
}

/// Last-moment in-helper security fences before every input event:
/// G13 Stop latch, UIPI non-elevated check, G8 human-first pause, G5+G9
/// foreground & system-surface check, and optional G7 window bounds + hit test.
fn require_input_fences(
    target: &DesktopInputTarget,
    point: Option<NativePoint>,
) -> HelperResult<HWND> {
    input_fences(target, point, true)
}

/// `require_input_fences`, with the human-first pause only when `human_first`.
fn input_fences(
    target: &DesktopInputTarget,
    point: Option<NativePoint>,
    human_first: bool,
) -> HelperResult<HWND> {
    require_not_stopped()?;
    let target_hwnd = parse_target_hwnd(target.pid, &target.window_id)?;

    if human_first {
        check_human_first(human_idle_ms()?, configured_human_idle_ms())?;
    }

    // SAFETY: queries current foreground top-level HWND.
    let fg_hwnd = unsafe { GetForegroundWindow() };
    if fg_hwnd.0.is_null() {
        return Err(HelperError::not_frontmost(
            "no foreground window is active; call desktop_window_focus first.",
        ));
    }
    let fg_pid = window_pid(fg_hwnd);
    let Some(fg_exe) = process_exe_basename(fg_pid) else {
        return Err(HelperError::not_frontmost(
            "foreground window owning executable could not be verified; input was not sent.",
        ));
    };
    if is_denied_system_surface(&fg_exe) {
        return Err(HelperError::not_frontmost(
            "a protected Windows system surface is frontmost; input was not sent.",
        ));
    }
    ensure_not_elevated(fg_pid)?;
    if fg_pid != target.pid {
        return Err(HelperError::not_frontmost(
            "another application is frontmost; call desktop_window_focus first.",
        ));
    }
    if format_hwnd(fg_hwnd.0 as usize) != target.window_id {
        return Err(HelperError::not_frontmost(
            "another window of the target application has focus; call desktop_window_focus first.",
        ));
    }

    if let Some(pt) = point {
        let rect = window_rect(target_hwnd);
        if !point_in_rect(pt, rect) {
            return Err(HelperError::point_not_in_target(format!(
                "point ({}, {}) lies outside the target window.",
                pt.x.round() as i32,
                pt.y.round() as i32
            )));
        }
        let win_pt = POINT {
            x: pt.x.round() as i32,
            y: pt.y.round() as i32,
        };
        // SAFETY: resolves top-level window owning the screen pixel.
        let hit_hwnd = unsafe { WindowFromPoint(win_pt) };
        if hit_hwnd.0.is_null() {
            return Err(HelperError::point_not_in_target(
                "no window sits at the target screen point.",
            ));
        }
        let root = unsafe { GetAncestor(hit_hwnd, GA_ROOT) };
        let effective = if root.0.is_null() { hit_hwnd } else { root };
        if window_pid(effective) != target.pid {
            return Err(HelperError::point_not_in_target(
                "the point belongs to another process; pointer event was not sent.",
            ));
        }
    }

    Ok(target_hwnd)
}

/// Fail-closed G10 check on a single UIA element: only `Ok(false)` passes.
fn ensure_element_not_password(el: &IUIAutomationElement) -> HelperResult<()> {
    // SAFETY: reads CurrentIsPassword on a live COM UIA element.
    let prop = unsafe { el.CurrentIsPassword() }
        .map(|b| b.as_bool())
        .map_err(|_| "CurrentIsPassword failed");
    check_not_password_field(prop)
}

/// Fail-closed G10 check on the currently focused UIA element before typing.
fn ensure_focused_not_password(uia: &IUIAutomation) -> HelperResult<()> {
    // SAFETY: reads the currently focused UIA element; if COM fails, fail closed.
    let focused = unsafe { uia.GetFocusedElement() }.map_err(|_| HelperError::secure_field())?;
    ensure_element_not_password(&focused)
}

pub fn perform_act(path: &DesktopElementPath, action: DesktopElementAction) -> HelperResult<()> {
    let target = DesktopInputTarget {
        pid: path.pid,
        window_id: path.window_id.clone(),
    };
    let hwnd = require_input_fences(&target, None)?;
    let _com = ComGuard::init();
    let uia = create_uia()?;
    let el = locate_uia_element(&uia, hwnd, path)?;
    // Finding it can take seconds, so the checks run again right before the action.
    require_input_fences(&target, None)?;

    // SAFETY: invokes the requested UI Automation control pattern on the resolved element.
    unsafe {
        match action {
            DesktopElementAction::Focus => {
                ensure_element_not_password(&el)?;
                el.SetFocus().map_err(|e| {
                    HelperError::refused(DESKTOP_ACTION_FAILED, format!("SetFocus failed: {e}"))
                })?;
                Ok(())
            }
            DesktopElementAction::ScrollToVisible => {
                let pat = el
                    .GetCurrentPattern(UIA_ScrollItemPatternId)
                    .and_then(|u| u.cast::<IUIAutomationScrollItemPattern>())
                    .map_err(|e| {
                        HelperError::refused(
                            DESKTOP_ACTION_FAILED,
                            format!("element does not support ScrollItemPattern: {e}"),
                        )
                    })?;
                pat.ScrollIntoView().map_err(|e| {
                    HelperError::refused(
                        DESKTOP_ACTION_FAILED,
                        format!("ScrollIntoView failed: {e}"),
                    )
                })
            }
            DesktopElementAction::ShowMenu => {
                if let Ok(pat) = el
                    .GetCurrentPattern(UIA_ExpandCollapsePatternId)
                    .and_then(|u| u.cast::<IUIAutomationExpandCollapsePattern>())
                {
                    if pat.Expand().is_ok() {
                        return Ok(());
                    }
                }
                if let Ok(pat) = el
                    .GetCurrentPattern(UIA_InvokePatternId)
                    .and_then(|u| u.cast::<IUIAutomationInvokePattern>())
                {
                    if pat.Invoke().is_ok() {
                        return Ok(());
                    }
                }
                Err(HelperError::refused(
                    DESKTOP_ACTION_FAILED,
                    "element supports neither ExpandCollapsePattern nor InvokePattern.",
                ))
            }
            DesktopElementAction::Press | DesktopElementAction::Confirm => {
                if let Ok(pat) = el
                    .GetCurrentPattern(UIA_InvokePatternId)
                    .and_then(|u| u.cast::<IUIAutomationInvokePattern>())
                {
                    if pat.Invoke().is_ok() {
                        return Ok(());
                    }
                }
                if let Ok(pat) = el
                    .GetCurrentPattern(UIA_TogglePatternId)
                    .and_then(|u| u.cast::<IUIAutomationTogglePattern>())
                {
                    if pat.Toggle().is_ok() {
                        return Ok(());
                    }
                }
                if let Ok(pat) = el
                    .GetCurrentPattern(UIA_SelectionItemPatternId)
                    .and_then(|u| u.cast::<IUIAutomationSelectionItemPattern>())
                {
                    if pat.Select().is_ok() {
                        return Ok(());
                    }
                }
                if let Ok(pat) = el
                    .GetCurrentPattern(UIA_ExpandCollapsePatternId)
                    .and_then(|u| u.cast::<IUIAutomationExpandCollapsePattern>())
                {
                    if pat.Expand().is_ok() {
                        return Ok(());
                    }
                }
                Err(HelperError::refused(
                    DESKTOP_ACTION_FAILED,
                    "element does not support Invoke, Toggle, SelectionItem, or ExpandCollapse pattern.",
                ))
            }
            DesktopElementAction::Increment | DesktopElementAction::Decrement => {
                Err(HelperError::refused(
                    DESKTOP_ACTION_FAILED,
                    "increment/decrement pattern is not wired on Windows UIA yet.",
                ))
            }
        }
    }
}

pub fn perform_set_value(path: &DesktopElementPath, text: &str) -> HelperResult<()> {
    let target = DesktopInputTarget {
        pid: path.pid,
        window_id: path.window_id.clone(),
    };
    let hwnd = require_input_fences(&target, None)?;
    let _com = ComGuard::init();
    let uia = create_uia()?;
    let el = locate_uia_element(&uia, hwnd, path)?;
    // Fail-closed G10 check BEFORE querying or calling ValuePattern::SetValue.
    ensure_element_not_password(&el)?;
    require_input_fences(&target, None)?;

    // SAFETY: calls UIA ValuePattern::SetValue on a verified non-password element.
    unsafe {
        let pat = el
            .GetCurrentPattern(UIA_ValuePatternId)
            .and_then(|u| u.cast::<IUIAutomationValuePattern>())
            .map_err(|e| {
                HelperError::refused(
                    DESKTOP_ACTION_FAILED,
                    format!("element does not support ValuePattern: {e}"),
                )
            })?;
        pat.SetValue(&BSTR::from(text)).map_err(|e| {
            HelperError::refused(
                DESKTOP_ACTION_FAILED,
                format!("ValuePattern::SetValue failed: {e}"),
            )
        })
    }
}

/// Hands `inputs` to `SendInput` and returns how many it took. Every send goes
/// through here, so the input tick it leaves is known as the helper's.
fn dispatch_inputs(inputs: &[INPUT]) -> usize {
    if inputs.is_empty() {
        return 0;
    }
    let before = last_input_tick().ok().flatten();
    // SAFETY: `inputs` is a valid contiguous slice of Win32 `INPUT` structs.
    let sent = unsafe { SendInput(inputs, size_of::<INPUT>() as i32) as usize };
    if sent > 0 {
        own_input().record_send(before, last_input_tick().ok().flatten());
    }
    sent
}

fn incomplete_dispatch(sent: usize, total: usize) -> HelperError {
    HelperError::refused(
        DESKTOP_ACTION_FAILED,
        format!(
            "SendInput dispatched {sent} of {total} events (possible UIPI or desktop lock block)."
        ),
    )
}

fn send_inputs(inputs: &[INPUT]) -> HelperResult<()> {
    let sent = dispatch_inputs(inputs);
    if sent != inputs.len() {
        return Err(incomplete_dispatch(sent, inputs.len()));
    }
    Ok(())
}

fn mouse_input(dx: i32, dy: i32, mouse_data: u32, flags: MOUSE_EVENT_FLAGS) -> INPUT {
    INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx,
                dy,
                mouseData: mouse_data,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    }
}

fn key_vk_input(vk: u16, key_up: bool) -> INPUT {
    let mut flags = KEYBD_EVENT_FLAGS::default();
    if key_up {
        flags |= KEYEVENTF_KEYUP;
    }
    if is_extended_key(vk) {
        flags |= KEYEVENTF_EXTENDEDKEY;
    }
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: VIRTUAL_KEY(vk),
                wScan: 0,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    }
}

fn key_unicode_input(unit: u16, key_up: bool) -> INPUT {
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: VIRTUAL_KEY(0),
                wScan: unit,
                dwFlags: if key_up {
                    KEYEVENTF_UNICODE | KEYEVENTF_KEYUP
                } else {
                    KEYEVENTF_UNICODE
                },
                time: 0,
                dwExtraInfo: 0,
            },
        },
    }
}

fn virtual_screen_abs(pt: NativePoint) -> (i32, i32) {
    // SAFETY: reads virtual screen bounding box metrics.
    let (vx, vy, vw, vh) = unsafe {
        (
            GetSystemMetrics(SM_XVIRTUALSCREEN),
            GetSystemMetrics(SM_YVIRTUALSCREEN),
            GetSystemMetrics(SM_CXVIRTUALSCREEN),
            GetSystemMetrics(SM_CYVIRTUALSCREEN),
        )
    };
    to_sendinput_abs(pt.x, pt.y, vx, vy, vw, vh)
}

fn button_flags(button: DesktopMouseButton) -> (MOUSE_EVENT_FLAGS, MOUSE_EVENT_FLAGS) {
    match button {
        DesktopMouseButton::Left => (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP),
        DesktopMouseButton::Right => (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP),
        DesktopMouseButton::Middle => (MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP),
    }
}

/// Let go of `button`, which the helper holds, where the pointer is, without moving it.
fn release_button(button: DesktopMouseButton) {
    let (_, up_flag) = button_flags(button);
    if dispatch_inputs(&[mouse_input(0, 0, 0, up_flag)]) == 1 {
        own_input().record_pointer(DesktopPointerKind::Up, button);
    }
}

/// Let go of every button the helper holds. Does nothing when it holds none.
pub(crate) fn release_held_buttons() {
    let held = own_input().held();
    for button in held {
        release_button(button);
    }
}

pub fn perform_pointer(
    target: &DesktopInputTarget,
    event: &DesktopPointerEvent,
) -> HelperResult<()> {
    let releases_held = own_input().releases_held(event.kind, event.button);
    let_go_if_refused(
        input_fences(target, Some(event.at), !releases_held),
        releases_held,
        || release_button(event.button),
    )?;
    let (ax, ay) = virtual_screen_abs(event.at);
    let abs_move = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
    let (down_flag, up_flag) = button_flags(event.button);

    let inputs = match event.kind {
        DesktopPointerKind::Move => vec![mouse_input(ax, ay, 0, abs_move)],
        DesktopPointerKind::Down => vec![
            mouse_input(ax, ay, 0, abs_move),
            mouse_input(ax, ay, 0, abs_move | down_flag),
        ],
        DesktopPointerKind::Up => vec![
            mouse_input(ax, ay, 0, abs_move),
            mouse_input(ax, ay, 0, abs_move | up_flag),
        ],
        DesktopPointerKind::Click => vec![
            mouse_input(ax, ay, 0, abs_move),
            mouse_input(ax, ay, 0, abs_move | down_flag),
            mouse_input(ax, ay, 0, abs_move | up_flag),
        ],
        DesktopPointerKind::DoubleClick => vec![
            mouse_input(ax, ay, 0, abs_move),
            mouse_input(ax, ay, 0, abs_move | down_flag),
            mouse_input(ax, ay, 0, abs_move | up_flag),
            mouse_input(ax, ay, 0, abs_move | down_flag),
            mouse_input(ax, ay, 0, abs_move | up_flag),
        ],
    };
    if let Err(err) = send_inputs(&inputs) {
        if matches!(
            event.kind,
            DesktopPointerKind::Down | DesktopPointerKind::Click | DesktopPointerKind::DoubleClick
        ) {
            let release = [mouse_input(ax, ay, 0, abs_move | up_flag)];
            // Best-effort release of the mouse button after a partial send.
            dispatch_inputs(&release);
        }
        return Err(err);
    }
    own_input().record_pointer(event.kind, event.button);
    // A Stop set while the press went out found no held button to let go of.
    if is_operator_stopped() {
        release_held_buttons();
    }
    Ok(())
}

pub fn perform_scroll(
    target: &DesktopInputTarget,
    at: NativePoint,
    dx: f64,
    dy: f64,
) -> HelperResult<()> {
    let _hwnd = require_input_fences(target, Some(at))?;
    let (ax, ay) = virtual_screen_abs(at);
    let abs_move = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
    let mut inputs = vec![mouse_input(ax, ay, 0, abs_move)];
    let v_delta = scroll_wheel_delta(dy, true);
    if v_delta != 0 {
        inputs.push(mouse_input(0, 0, v_delta as u32, MOUSEEVENTF_WHEEL));
    }
    let h_delta = scroll_wheel_delta(dx, false);
    if h_delta != 0 {
        inputs.push(mouse_input(0, 0, h_delta as u32, MOUSEEVENTF_HWHEEL));
    }
    send_inputs(&inputs)
}

/// The virtual key and shift state that give `unit` on the layout `hwnd` uses.
fn layout_key(hwnd: HWND, unit: u16) -> Option<(u16, u8)> {
    // SAFETY: reads the layout of the thread that owns `hwnd`, then looks one unit up in it.
    let scan = unsafe {
        let thread = GetWindowThreadProcessId(hwnd, None);
        VkKeyScanExW(unit, GetKeyboardLayout(thread))
    };
    let [vk, state] = scan.to_le_bytes();
    (scan != -1).then_some((u16::from(vk), state))
}

pub fn perform_keys(target: &DesktopInputTarget, chord: &DesktopKeyChord) -> HelperResult<()> {
    let hwnd = require_input_fences(target, None)?;
    let _com = ComGuard::init();
    let uia = create_uia()?;
    ensure_focused_not_password(&uia)?;

    let plan = plan_key(&chord.key, &chord.modifiers, |unit| layout_key(hwnd, unit))?;
    let mut modifiers = chord.modifiers.clone();
    if let KeyPlan::Virtual {
        add_shift: true, ..
    } = plan
    {
        modifiers.push(DesktopModifier::Shift);
    }

    let mut inputs = Vec::new();
    let mut releases = Vec::new();
    for &m in &modifiers {
        let vk = modifier_vk(m);
        inputs.push(key_vk_input(vk, false));
        releases.push(key_vk_input(vk, true));
    }

    match plan {
        KeyPlan::Virtual { vk, .. } => {
            inputs.push(key_vk_input(vk, false));
            inputs.push(key_vk_input(vk, true));
            releases.push(key_vk_input(vk, true));
        }
        KeyPlan::Unicode(units) => {
            for unit in units {
                inputs.push(key_unicode_input(unit, false));
                inputs.push(key_unicode_input(unit, true));
                releases.push(key_unicode_input(unit, true));
            }
        }
    }

    for &m in modifiers.iter().rev() {
        inputs.push(key_vk_input(modifier_vk(m), true));
    }
    if let Err(err) = send_inputs(&inputs) {
        releases.reverse();
        // Best-effort key-up release in reverse order after a partial send.
        dispatch_inputs(&releases);
        return Err(err);
    }
    Ok(())
}

pub fn perform_text(target: &DesktopInputTarget, text: &str) -> HelperResult<TextResult> {
    let _hwnd = require_input_fences(target, None)?;
    let _com = ComGuard::init();
    let uia = create_uia()?;
    ensure_focused_not_password(&uia)?;

    type_text(
        &mut Win32Typing { target, uia: &uia },
        text,
        configured_human_idle_ms(),
    )
}

struct Win32Typing<'a> {
    target: &'a DesktopInputTarget,
    uia: &'a IUIAutomation,
}

impl TypingHost for Win32Typing<'_> {
    fn require_not_stopped(&mut self) -> HelperResult<()> {
        require_not_stopped()
    }

    fn ensure_focus_not_secure(&mut self) -> HelperResult<()> {
        ensure_focused_not_password(self.uia)
    }

    fn human_idle_ms(&mut self) -> HelperResult<u64> {
        human_idle_ms()
    }

    fn last_input_tick(&mut self) -> HelperResult<Option<u32>> {
        last_input_tick()
    }

    fn target_has_focus(&mut self) -> bool {
        // SAFETY: queries current foreground top-level HWND.
        let fg_hwnd = unsafe { GetForegroundWindow() };
        !fg_hwnd.0.is_null()
            && window_pid(fg_hwnd) == self.target.pid
            && format_hwnd(fg_hwnd.0 as usize) == self.target.window_id
    }

    fn send_units(&mut self, units: &[u16]) -> (usize, HelperResult<()>) {
        let mut inputs = Vec::with_capacity(units.len() * 2);
        for unit in units {
            inputs.push(key_unicode_input(*unit, false));
            inputs.push(key_unicode_input(*unit, true));
        }
        let dispatched = dispatch_inputs(&inputs);
        if dispatched == inputs.len() {
            return (units.len(), Ok(()));
        }
        if dispatched % 2 == 1 {
            let release = [key_unicode_input(units[dispatched / 2], true)];
            // Best-effort key-up for the unit whose key-down went out alone.
            dispatch_inputs(&release);
        }
        (
            dispatched.div_ceil(2),
            Err(incomplete_dispatch(dispatched, inputs.len())),
        )
    }
}

/// A new process of an app that was already running hands off to that instance,
/// so only the first one counts as started. An unreadable identity does not.
fn started_by_launch(identity: Option<&str>, running_before: &[String]) -> bool {
    identity.is_some_and(|id| {
        !running_before
            .iter()
            .any(|other| other.eq_ignore_ascii_case(id))
    })
}

fn resolve_long_path(path: &str) -> HelperResult<String> {
    let canonical = std::fs::canonicalize(path).map_err(|_| {
        HelperError::refused(
            DESKTOP_APP_HIGH_REACH,
            format!("failed to resolve canonical Windows path for '{path}'."),
        )
    })?;
    let canonical_str = canonical.to_str().ok_or_else(|| {
        HelperError::refused(
            DESKTOP_APP_HIGH_REACH,
            format!("canonical Windows path for '{path}' is not valid UTF-8."),
        )
    })?;
    normalize_canonical_windows_path(canonical_str)
}

pub fn perform_launch(identity: &str) -> HelperResult<DesktopApp> {
    require_not_stopped()?;
    match parse_launch_target(identity)? {
        LaunchTarget::ExecutablePath(exe_path) => {
            let canonical_exe = resolve_long_path(&exe_path)?;
            if is_denied_launch_binary(&canonical_exe) {
                return Err(HelperError::refused(
                    DESKTOP_APP_HIGH_REACH,
                    format!(
                        "refusing to launch protected or high-reach Windows binary '{canonical_exe}'."
                    ),
                ));
            }
            let app_wide = to_wide_nul(&canonical_exe);
            let si = STARTUPINFOW {
                cb: size_of::<STARTUPINFOW>() as u32,
                ..Default::default()
            };
            let mut pi = PROCESS_INFORMATION::default();
            let running_before = window_owner_identities();
            // SAFETY: launches explicit executable path with NO command line, NO args, NO shell.
            unsafe {
                CreateProcessW(
                    PCWSTR(app_wide.as_ptr()),
                    None,
                    None,
                    None,
                    false,
                    PROCESS_CREATION_FLAGS(0),
                    None,
                    PCWSTR::null(),
                    &si,
                    &mut pi,
                )
            }
            .map_err(|e| {
                HelperError::refused(
                    DESKTOP_ACTION_FAILED,
                    format!("CreateProcessW failed for '{canonical_exe}': {e}"),
                )
            })?;
            let _proc_guard = HandleGuard(pi.hProcess);
            let _thread_guard = HandleGuard(pi.hThread);
            ensure_not_elevated(pi.dwProcessId)?;
            let resolved = app_identity_for_pid(pi.dwProcessId);
            let started = started_by_launch(
                resolved.as_ref().map(|(id, _)| id.as_str()),
                &running_before,
            );
            let (id, name) = resolved.unwrap_or_else(|| {
                (
                    format!("path:{canonical_exe}"),
                    display_name_from_path(&canonical_exe),
                )
            });
            Ok(DesktopApp {
                identity: id,
                pid: pi.dwProcessId,
                name,
                frontmost: false,
                started: Some(started),
            })
        }
        LaunchTarget::Aumid(aumid) => {
            let verb = to_wide_nul("open");
            let target = to_wide_nul(&format!("shell:AppsFolder\\{aumid}"));
            // SAFETY: launches validated AUMID via ShellExecuteW with NO arguments.
            let res = unsafe {
                ShellExecuteW(
                    None,
                    PCWSTR(verb.as_ptr()),
                    PCWSTR(target.as_ptr()),
                    PCWSTR::null(),
                    PCWSTR::null(),
                    SW_SHOWNORMAL,
                )
            };
            if (res.0 as isize) <= 32 {
                return Err(HelperError::refused(
                    DESKTOP_ACTION_FAILED,
                    format!(
                        "ShellExecuteW failed for AUMID '{aumid}' (code={}).",
                        res.0 as isize
                    ),
                ));
            }
            Ok(DesktopApp {
                identity: format!("aumid:{aumid}"),
                pid: 0,
                name: aumid,
                frontmost: false,
                // The shell returns no process id, so nothing says it started one.
                started: None,
            })
        }
    }
}

/// Ask an app to quit: the process `only_pid`, or every instance without it.
pub fn perform_quit(identity: &str, only_pid: Option<u32>) -> HelperResult<()> {
    require_not_stopped()?;
    if is_denied_system_surface(identity) {
        return Err(HelperError::refused(
            DESKTOP_APP_HIGH_REACH,
            format!("refusing to quit protected Windows system surface '{identity}'."),
        ));
    }
    let want = identity.trim().to_ascii_lowercase();
    let mut closed_any = false;
    for hwnd in collect_top_level_hwnds() {
        let pid = window_pid(hwnd);
        if pid == 0 || only_pid.is_some_and(|only| only != pid) {
            continue;
        }
        let Some((id, _)) = app_identity_for_pid(pid) else {
            continue;
        };
        if id.to_ascii_lowercase() != want {
            continue;
        }
        ensure_not_elevated(pid)?;
        // Polite quit ONLY (RFC 0016 D27): WM_CLOSE to top-level windows, NEVER TerminateProcess.
        if unsafe { PostMessageW(Some(hwnd), WM_CLOSE, WPARAM(0), LPARAM(0)) }.is_ok() {
            closed_any = true;
        }
    }
    if !closed_any {
        return Err(HelperError::refused(
            DESKTOP_APP_NOT_RUNNING,
            format!("no running top-level window found for '{identity}'."),
        ));
    }
    Ok(())
}

pub fn perform_focus_window(window_id: &str) -> HelperResult<()> {
    require_not_stopped()?;
    let hwnd_val =
        parse_hwnd(window_id).map_err(|e| HelperError::refused(DESKTOP_WINDOW_NOT_FOUND, e))?;
    let hwnd = HWND(hwnd_val as *mut c_void);
    let owner_pid = window_pid(hwnd);
    if owner_pid == 0 {
        return Err(HelperError::refused(
            DESKTOP_WINDOW_NOT_FOUND,
            format!("window '{window_id}' has no owning process."),
        ));
    }
    ensure_not_elevated(owner_pid)?;
    let Some(exe) = process_exe_basename(owner_pid) else {
        return Err(HelperError::refused(
            DESKTOP_APP_HIGH_REACH,
            "refusing to focus a window whose owning executable cannot be verified.",
        ));
    };
    if is_denied_system_surface(&exe) {
        return Err(HelperError::refused(
            DESKTOP_APP_HIGH_REACH,
            "refusing to focus a window belonging to a protected Windows system surface.",
        ));
    }
    // SAFETY: restores minimized target window and requests foreground activation.
    unsafe {
        if IsIconic(hwnd).as_bool() {
            let _ = ShowWindow(hwnd, SW_RESTORE);
        }
        if !SetForegroundWindow(hwnd).as_bool() {
            return Err(HelperError::refused(
                WINDOWS_APP_FOCUS_DENIED,
                format!(
                    "Windows refused SetForegroundWindow for window '{window_id}' (foreground lock)."
                ),
            ));
        }
    }
    Ok(())
}

#[cfg(test)]
mod launch_tests {
    use super::started_by_launch;

    #[test]
    fn only_a_launch_of_an_app_with_no_instance_is_started() {
        let before = vec!["path:C:\\Apps\\Mail.exe".to_string()];
        assert!(started_by_launch(Some("path:C:\\Apps\\Notes.exe"), &before));
        assert!(!started_by_launch(Some("path:c:\\apps\\mail.exe"), &before));
        assert!(!started_by_launch(None, &before));
    }
}
