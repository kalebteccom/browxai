//! Pure-Rust Windows input guards, G9 system/UAC deny lists, G13 operator Stop
//! latch, UTF-16 surrogate-safe chunking, Win32 virtual-key mapping, and
//! coordinate projection (RFC 0016). Compiles and runs unit tests on every OS.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, MutexGuard, PoisonError};

use browxai_desktop_core::fence::{check_human_first, parse_human_idle_env, HUMAN_IDLE_ENV};
use browxai_desktop_core::{HelperError, HelperResult};
use browxai_desktop_protocol::{
    DesktopModifier, DesktopMouseButton, DesktopPointerKind, NativePoint, NativeRect, TextResult,
    DESKTOP_APP_HIGH_REACH, DESKTOP_KEY_INVALID, DESKTOP_STOPPED_BY_OPERATOR,
};

/// Maximum UTF-16 code units sent per `SendInput` text chunk before re-checking
/// focus, human idle, secure field state, and operator Stop.
pub const MAX_TEXT_CHUNK_UTF16: usize = 32;

/// Win32 `WHEEL_DELTA` (120 units per standard wheel notch).
pub const WHEEL_DELTA: i32 = 120;

/// Protected Windows system, UAC, lock-screen, and credential surfaces (G9).
/// The helper never launches, quits, focuses, captures, or sends input while
/// any of these binaries is target or frontmost.
const DENIED_SYSTEM_SURFACES: &[&str] = &[
    "consent.exe",
    "logonui.exe",
    "lockapp.exe",
    "credentialuibroker.exe",
    "winlogon.exe",
    "csrss.exe",
    "lsass.exe",
    "smss.exe",
    "services.exe",
    "useraccountcontrolsettings.exe",
    "credwiz.exe",
    "netplwiz.exe",
];

/// Additional elevated/high-reach system binaries refused directly on `launch`
/// inside the helper as defense-in-depth alongside daemon policy.
const DENIED_LAUNCH_BINARIES: &[&str] = &[
    "runas.exe",
    "msiexec.exe",
    "regedit.exe",
    "mmc.exe",
    "taskmgr.exe",
    "cmd.exe",
    "powershell.exe",
    "pwsh.exe",
    "wscript.exe",
    "cscript.exe",
    "mshta.exe",
];

static OPERATOR_STOPPED: AtomicBool = AtomicBool::new(false);

pub fn is_operator_stopped() -> bool {
    OPERATOR_STOPPED.load(Ordering::SeqCst)
}

/// Set the operator Stop, and let go of the mouse buttons the helper holds.
pub fn trigger_operator_stop() {
    OPERATOR_STOPPED.store(true, Ordering::SeqCst);
    #[cfg(windows)]
    crate::win32_input::release_held_buttons();
}

pub fn check_not_stopped(stopped: bool) -> HelperResult<()> {
    if stopped {
        return Err(HelperError::refused(
            DESKTOP_STOPPED_BY_OPERATOR,
            "the operator stopped the desktop helper; restart the helper before sending input.",
        ));
    }
    Ok(())
}

pub fn require_not_stopped() -> HelperResult<()> {
    check_not_stopped(is_operator_stopped())
}

/// Tells the person's input from this helper's. `GetLastInputInfo` reports one tick
/// for both, and `SendInput` moves it, so the helper keeps the tick it left behind.
#[derive(Debug, Default)]
pub struct OwnInput {
    /// The tick read right after the helper's last send.
    own_tick: Option<u32>,
    /// The person's last tick, as read before the helper's last send.
    person_tick: u32,
    held: Vec<DesktopMouseButton>,
}

static OWN_INPUT: Mutex<OwnInput> = Mutex::new(OwnInput {
    own_tick: None,
    person_tick: 0,
    held: Vec::new(),
});

/// The record of this process's input.
pub fn own_input() -> MutexGuard<'static, OwnInput> {
    OWN_INPUT.lock().unwrap_or_else(PoisonError::into_inner)
}

impl OwnInput {
    /// The tick of the person's last input when the system reports `current`. Any
    /// tick but the one the helper left is the person's.
    pub fn person_tick(&self, current: u32) -> u32 {
        if self.own_tick == Some(current) {
            self.person_tick
        } else {
            current
        }
    }

    /// Record one send, with the ticks read right before and right after it.
    pub fn record_send(&mut self, before: Option<u32>, after: Option<u32>) {
        if let (Some(before), Some(after)) = (before, after) {
            self.person_tick = self.person_tick(before);
            self.own_tick = Some(after);
        }
    }

    /// Record a pointer event that went out whole.
    pub fn record_pointer(&mut self, kind: DesktopPointerKind, button: DesktopMouseButton) {
        match kind {
            DesktopPointerKind::Down => {
                if !self.held.contains(&button) {
                    self.held.push(button);
                }
            }
            DesktopPointerKind::Move => {}
            DesktopPointerKind::Up
            | DesktopPointerKind::Click
            | DesktopPointerKind::DoubleClick => self.held.retain(|held| *held != button),
        }
    }

    /// The mouse buttons the helper pressed and has not let go of.
    pub fn held(&self) -> Vec<DesktopMouseButton> {
        self.held.clone()
    }

    /// True for the release of a button the helper holds. It goes out while the
    /// person is active, because a button left down would drag under their pointer.
    pub fn releases_held(&self, kind: DesktopPointerKind, button: DesktopMouseButton) -> bool {
        kind == DesktopPointerKind::Up && self.held.contains(&button)
    }
}

/// The outcome of the checks before a pointer event. When they refuse the release
/// of the held button, `let_go` runs first: the button must not stay down because
/// its release was refused.
pub fn let_go_if_refused<T>(
    checks: HelperResult<T>,
    releases_held: bool,
    let_go: impl FnOnce(),
) -> HelperResult<T> {
    if checks.is_err() && releases_held {
        let_go();
    }
    checks
}

/// Read the human-first idle pause threshold from `BROWX_DESKTOP_HUMAN_IDLE_MS`
/// (defaults to 1500 ms; 0 disables pause).
pub fn configured_human_idle_ms() -> u64 {
    let raw = std::env::var(HUMAN_IDLE_ENV).ok();
    parse_human_idle_env(raw.as_deref())
}

pub(crate) fn normalized_exe_basename(identity_or_path: &str) -> String {
    let stripped = identity_or_path
        .trim()
        .strip_prefix("path:")
        .or_else(|| identity_or_path.trim().strip_prefix("aumid:"))
        .unwrap_or_else(|| identity_or_path.trim());
    let leaf = stripped
        .rsplit(['\\', '/', '!'])
        .next()
        .unwrap_or(stripped)
        .trim_end_matches(|c: char| c == '.' || c.is_ascii_whitespace())
        .trim();
    leaf.to_ascii_lowercase()
}

/// True when `identity_or_path` names a protected Windows system/UAC surface (G9).
pub fn is_denied_system_surface(identity_or_path: &str) -> bool {
    let base = normalized_exe_basename(identity_or_path);
    DENIED_SYSTEM_SURFACES.iter().any(|&d| d == base)
}

/// True when `identity_or_path` is refused for direct helper `launch`.
pub fn is_denied_launch_binary(identity_or_path: &str) -> bool {
    let base = normalized_exe_basename(identity_or_path);
    DENIED_SYSTEM_SURFACES.iter().any(|&d| d == base)
        || DENIED_LAUNCH_BINARIES.iter().any(|&d| d == base)
}

/// Normalize a canonicalized Windows executable path returned by
/// `std::fs::canonicalize` (`GetFinalPathNameByHandleW`).
///
/// Rejects remote/UNC/device paths (`\\?\UNC\...`, `\\server\...`,
/// `\\?\Volume{...}`, etc.) and strips the local verbatim `\\?\` prefix for
/// standard drive-letter paths (`\\?\C:\...` -> `C:\...`).
pub fn normalize_canonical_windows_path(raw: &str) -> HelperResult<String> {
    if raw
        .get(..8)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case(r"\\?\UNC\"))
    {
        return Err(HelperError::refused(
            DESKTOP_APP_HIGH_REACH,
            format!("refusing to launch remote UNC Windows binary '{raw}'."),
        ));
    }
    if let Some(rest) = raw.strip_prefix(r"\\?\") {
        let bytes = rest.as_bytes();
        if bytes.len() >= 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && bytes[2] == b'\\'
        {
            return Ok(rest.to_string());
        }
        return Err(HelperError::refused(
            DESKTOP_APP_HIGH_REACH,
            format!("refusing to launch non-drive verbatim Windows path '{raw}'."),
        ));
    }
    if raw.starts_with(r"\\") {
        return Err(HelperError::refused(
            DESKTOP_APP_HIGH_REACH,
            format!("refusing to launch remote or device Windows path '{raw}'."),
        ));
    }
    Ok(raw.to_string())
}

/// Parsed, validated Windows launch target (never accepts shell metacharacters,
/// arguments, UNC paths, or denied system/elevation binaries).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LaunchTarget {
    ExecutablePath(String),
    Aumid(String),
}

/// Parse and validate a Windows launch identity (`path:<drive>:\...` or `aumid:<id>`).
pub fn parse_launch_target(identity: &str) -> HelperResult<LaunchTarget> {
    let trimmed = identity.trim();
    if trimmed.is_empty() || trimmed.chars().any(|c| c.is_control()) {
        return Err(HelperError::refused(
            "desktop-app-id-invalid",
            "Windows launch identity is empty or contains control characters.",
        ));
    }
    if is_denied_launch_binary(trimmed) {
        return Err(HelperError::refused(
            DESKTOP_APP_HIGH_REACH,
            format!("refusing to launch protected or high-reach Windows binary '{trimmed}'."),
        ));
    }
    if let Some(raw_path) = trimmed.strip_prefix("path:") {
        let p = raw_path.trim();
        let bytes = p.as_bytes();
        if bytes.len() < 4
            || !bytes[0].is_ascii_alphabetic()
            || bytes[1] != b':'
            || (bytes[2] != b'\\' && bytes[2] != b'/')
            || p.contains("..")
            || p.contains('"')
            || p[2..].contains(':')
            || p[3..]
                .split(['\\', '/'])
                .any(|seg| seg.ends_with('.') || seg.ends_with(|c: char| c.is_ascii_whitespace()))
        {
            return Err(HelperError::refused(
                "desktop-app-id-invalid",
                format!("Windows launch path must be an absolute drive-letter path, got '{p}'."),
            ));
        }
        return Ok(LaunchTarget::ExecutablePath(p.replace('/', "\\")));
    }
    if let Some(raw_aumid) = trimmed.strip_prefix("aumid:") {
        let aumid = raw_aumid.trim();
        if aumid.is_empty()
            || aumid.len() > 256
            || !aumid
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-' | b'!'))
        {
            return Err(HelperError::refused(
                "desktop-app-id-invalid",
                format!("invalid Windows AppUserModelID '{aumid}'."),
            ));
        }
        return Ok(LaunchTarget::Aumid(aumid.to_string()));
    }
    Err(HelperError::refused(
        "desktop-app-id-invalid",
        format!("Windows app identity must start with 'path:' or 'aumid:', got '{trimmed}'."),
    ))
}

/// Fail-closed check for UI Automation `IsPassword` property (G10).
/// Only `Ok(false)` permits input; `Ok(true)` and `Err(_)` both refuse with
/// `desktop-secure-field`.
pub fn check_not_password_field(is_password: Result<bool, &str>) -> HelperResult<()> {
    match is_password {
        Ok(false) => Ok(()),
        Ok(true) | Err(_) => Err(HelperError::secure_field()),
    }
}

/// True when `point` lies strictly inside `rect` (`[x, x+width) x [y, y+height)`).
pub fn point_in_rect(point: NativePoint, rect: NativeRect) -> bool {
    rect.width > 0.0
        && rect.height > 0.0
        && point.x >= rect.x
        && point.x < rect.x + rect.width
        && point.y >= rect.y
        && point.y < rect.y + rect.height
}

/// Split `text` into UTF-16 code-unit chunks of at most `max_units`, never
/// splitting a UTF-16 surrogate pair (`0xD800..=0xDBFF` followed by
/// `0xDC00..=0xDFFF`) across a chunk boundary.
pub fn split_utf16_chunks(text: &str, max_units: usize) -> Vec<Vec<u16>> {
    let units: Vec<u16> = text.encode_utf16().collect();
    if units.is_empty() {
        return Vec::new();
    }
    let cap = max_units.max(2);
    let mut chunks = Vec::new();
    let mut offset = 0usize;
    while offset < units.len() {
        let mut end = (offset + cap).min(units.len());
        if end < units.len() && end - offset > 1 && (0xD800..=0xDBFF).contains(&units[end - 1]) {
            end -= 1;
        }
        chunks.push(units[offset..end].to_vec());
        offset = end;
    }
    chunks
}

/// What `type_text` asks the desktop. `win32_input` answers with Win32 calls.
pub trait TypingHost {
    fn require_not_stopped(&mut self) -> HelperResult<()>;
    /// Fails unless the focused element is known not to be a password field.
    fn ensure_focus_not_secure(&mut self) -> HelperResult<()>;
    fn human_idle_ms(&mut self) -> HelperResult<u64>;
    fn last_input_tick(&mut self) -> HelperResult<Option<u32>>;
    /// True when the target window has the focus.
    fn target_has_focus(&mut self) -> bool;
    /// Types `units`. Returns how many went out, and the error when not all did.
    fn send_units(&mut self, units: &[u16]) -> (usize, HelperResult<()>);
}

/// Type `text` in chunks of at most `MAX_TEXT_CHUNK_UTF16` code units (RFC 0016
/// section 5.2). Every refusal carries how many code units were typed before it.
pub fn type_text(
    host: &mut impl TypingHost,
    text: &str,
    pause_ms: u64,
) -> HelperResult<TextResult> {
    let mut sent = 0usize;
    let mut own_tick: Option<u32> = None;
    for (index, chunk) in split_utf16_chunks(text, MAX_TEXT_CHUNK_UTF16)
        .iter()
        .enumerate()
    {
        check_before_chunk(host, index == 0, own_tick, pause_ms, sent)
            .map_err(|e| e.with_sent(sent))?;
        let (typed, outcome) = host.send_units(chunk);
        sent += typed;
        outcome.map_err(|e| e.with_sent(sent))?;
        own_tick = host.last_input_tick().map_err(|e| e.with_sent(sent))?;
    }
    Ok(TextResult { sent })
}

/// The checks before one chunk. The password field check asks another process and
/// can take long, so it goes first: a Stop, a keystroke of the person or a focus
/// change during it is seen by the checks that follow.
fn check_before_chunk(
    host: &mut impl TypingHost,
    first: bool,
    own_tick: Option<u32>,
    pause_ms: u64,
    sent: usize,
) -> HelperResult<()> {
    host.ensure_focus_not_secure()?;
    host.require_not_stopped()?;
    if first {
        check_human_first(host.human_idle_ms()?, pause_ms)?;
    } else if pause_ms > 0 {
        // Typing moved the tick itself, so any other value is the person's input.
        let tick = host.last_input_tick()?;
        if tick.is_none() || tick != own_tick {
            return Err(HelperError::human_active(host.human_idle_ms()?, pause_ms));
        }
    }
    if !host.target_has_focus() {
        return Err(HelperError::focus_moved(sent));
    }
    Ok(())
}

/// Map a `DesktopModifier` to its standard Win32 virtual-key code (`VK_*`).
pub fn modifier_vk(modifier: DesktopModifier) -> u16 {
    match modifier {
        DesktopModifier::Shift => 0x10,   // VK_SHIFT
        DesktopModifier::Control => 0x11, // VK_CONTROL
        DesktopModifier::Alt => 0x12,     // VK_MENU
        DesktopModifier::Meta => 0x5B,    // VK_LWIN
    }
}

/// How one key of a chord goes out.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum KeyPlan {
    /// A virtual key, with Shift added when the character needs it.
    Virtual { vk: u16, add_shift: bool },
    /// UTF-16 code units sent with `KEYEVENTF_UNICODE`.
    Unicode(Vec<u16>),
}

/// Shift state bits of `VkKeyScanExW`.
const SCAN_SHIFT: u8 = 1;
const SCAN_CONTROL: u8 = 2;
const SCAN_ALT: u8 = 4;

/// Plan `key` with `modifiers`. `layout` gives the virtual key and the shift
/// state that produce a UTF-16 unit on the target's keyboard layout.
///
/// A character without modifiers arrives as that character on every layout. In a
/// chord, letters and digits are their own virtual keys, which shortcuts are
/// matched by, and any other character takes the key the layout has it on. A
/// character that needs a modifier the chord doesn't hold refuses.
pub fn plan_key(
    key: &str,
    modifiers: &[DesktopModifier],
    layout: impl Fn(u16) -> Option<(u16, u8)>,
) -> HelperResult<KeyPlan> {
    let plain = |vk| KeyPlan::Virtual {
        vk,
        add_shift: false,
    };
    let mut units = key.encode_utf16();
    let (Some(unit), None) = (units.next(), units.next()) else {
        // A key name, or a character outside the Basic Multilingual Plane.
        if let Some(vk) = virtual_key_for(key) {
            return Ok(plain(vk));
        }
        let units: Vec<u16> = key.encode_utf16().collect();
        if units.len() != 2 || !modifiers.is_empty() {
            return Err(key_invalid(key));
        }
        return Ok(KeyPlan::Unicode(units));
    };
    if key == " " {
        return Ok(plain(0x20));
    }
    let alphanumeric = key.bytes().all(|b| b.is_ascii_alphanumeric());
    if modifiers.is_empty() {
        return Ok(match layout(unit) {
            Some((vk, state)) if alphanumeric && state & !SCAN_SHIFT == 0 => KeyPlan::Virtual {
                vk,
                add_shift: state == SCAN_SHIFT,
            },
            _ => KeyPlan::Unicode(vec![unit]),
        });
    }
    if alphanumeric {
        return virtual_key_for(key)
            .map(plain)
            .ok_or_else(|| key_invalid(key));
    }
    let held = modifiers.iter().fold(0, |bits, m| {
        bits | match m {
            DesktopModifier::Shift => SCAN_SHIFT,
            DesktopModifier::Control => SCAN_CONTROL,
            DesktopModifier::Alt => SCAN_ALT,
            DesktopModifier::Meta => 0,
        }
    });
    match layout(unit) {
        Some((vk, state)) if state & !held == 0 => Ok(plain(vk)),
        Some((_, state)) => Err(missing_modifier(key, state & !held)),
        None => Err(key_invalid(key)),
    }
}

fn key_invalid(key: &str) -> HelperError {
    HelperError::refused(
        DESKTOP_KEY_INVALID,
        format!("'{key}' is not a key this chord can send on the current Windows keyboard layout."),
    )
}

/// `missing` holds the shift state bits the key needs and the chord lacks.
fn missing_modifier(key: &str, missing: u8) -> HelperError {
    let names: Vec<&str> = [
        (SCAN_SHIFT, "Shift"),
        (SCAN_CONTROL, "Control"),
        (SCAN_ALT, "Alt"),
    ]
    .into_iter()
    .filter_map(|(bit, name)| (missing & bit != 0).then_some(name))
    .collect();
    if names.is_empty() {
        // A state bit only some keyboard drivers define.
        return key_invalid(key);
    }
    HelperError::refused(
        DESKTOP_KEY_INVALID,
        format!(
            "'{key}' needs {} on the current Windows keyboard layout, and the chord doesn't hold it.",
            names.join("+")
        ),
    )
}

/// Keys that carry `KEYEVENTF_EXTENDEDKEY`. Without it Windows reads them as the
/// numeric keypad's, and NumLock then cancels a held Shift.
pub fn is_extended_key(vk: u16) -> bool {
    // PageUp, PageDown, End, Home, the arrows, Insert and Delete.
    matches!(vk, 0x21..=0x28 | 0x2D | 0x2E)
}

/// Map a Playwright/DOM key name, an ASCII letter or a digit to a Win32
/// virtual-key code (`VK_*`). Returns `None` for any other key.
pub fn virtual_key_for(key: &str) -> Option<u16> {
    if key == " " {
        return Some(0x20);
    }
    let lower = key.trim().to_ascii_lowercase();
    let vk = match lower.as_str() {
        "enter" | "return" => 0x0D,
        "tab" => 0x09,
        "space" | " " => 0x20,
        "backspace" => 0x08,
        "delete" => 0x2E,
        "escape" | "esc" => 0x1B,
        "arrowleft" | "left" => 0x25,
        "arrowup" | "up" => 0x26,
        "arrowright" | "right" => 0x27,
        "arrowdown" | "down" => 0x28,
        "home" => 0x24,
        "end" => 0x23,
        "pageup" => 0x21,
        "pagedown" => 0x22,
        "insert" => 0x2D,
        "f1" => 0x70,
        "f2" => 0x71,
        "f3" => 0x72,
        "f4" => 0x73,
        "f5" => 0x74,
        "f6" => 0x75,
        "f7" => 0x76,
        "f8" => 0x77,
        "f9" => 0x78,
        "f10" => 0x79,
        "f11" => 0x7A,
        "f12" => 0x7B,
        _ => {
            let bytes = lower.as_bytes();
            if bytes.len() == 1 {
                match bytes[0] {
                    b'a'..=b'z' => u16::from(bytes[0].to_ascii_uppercase()),
                    b'0'..=b'9' => u16::from(bytes[0]),
                    _ => return None,
                }
            } else {
                return None;
            }
        }
    };
    Some(vk)
}

/// Project a physical screen point `(x, y)` into Win32 `SendInput` absolute
/// virtual-desktop coordinates (`0..=65535`).
pub fn to_sendinput_abs(
    x: f64,
    y: f64,
    virtual_left: i32,
    virtual_top: i32,
    virtual_width: i32,
    virtual_height: i32,
) -> (i32, i32) {
    let w = f64::from(virtual_width.max(1));
    let h = f64::from(virtual_height.max(1));
    let nx = (((x - f64::from(virtual_left)) * 65535.0) / (w - 1.0).max(1.0))
        .round()
        .clamp(0.0, 65535.0) as i32;
    let ny = (((y - f64::from(virtual_top)) * 65535.0) / (h - 1.0).max(1.0))
        .round()
        .clamp(0.0, 65535.0) as i32;
    (nx, ny)
}

/// Convert a pixel scroll delta into clamped Win32 wheel delta units.
/// `invert = true` is used for vertical `MOUSEEVENTF_WHEEL` where positive
/// scroll-down corresponds to a negative wheel delta.
pub fn scroll_wheel_delta(delta_px: f64, invert: bool) -> i32 {
    if !delta_px.is_finite() || delta_px.abs() < 0.5 {
        return 0;
    }
    let notches = (delta_px / 40.0).clamp(-30.0, 30.0);
    let raw = (notches * f64::from(WHEEL_DELTA)).round() as i32;
    let non_zero = if raw == 0 {
        if delta_px > 0.0 {
            WHEEL_DELTA
        } else {
            -WHEEL_DELTA
        }
    } else {
        raw
    };
    if invert {
        -non_zero
    } else {
        non_zero
    }
}

#[cfg(test)]
mod tests {
    use browxai_desktop_protocol::{
        DESKTOP_FOCUS_MOVED, DESKTOP_HUMAN_ACTIVE, DESKTOP_SECURE_FIELD,
    };

    use super::*;

    #[test]
    fn denies_system_and_uac_surfaces_case_insensitively() {
        assert!(is_denied_system_surface(
            r"path:C:\Windows\System32\Consent.exe"
        ));
        assert!(is_denied_system_surface(r"C:\Windows\System32\LogonUI.exe"));
        assert!(is_denied_system_surface("LockApp.exe"));
        assert!(!is_denied_system_surface(r"path:C:\Apps\Demo\demo.exe"));

        assert!(is_denied_launch_binary(
            r"path:C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe"
        ));
        assert!(is_denied_launch_binary(r"path:C:\Windows\System32\cmd.exe"));
        assert!(!is_denied_launch_binary(
            r"path:C:\Program Files\Demo\demo.exe"
        ));
    }

    #[test]
    fn validates_launch_targets_and_rejects_traversal_or_shells() {
        assert_eq!(
            parse_launch_target(r"path:C:/Program Files/Demo/demo.exe").unwrap(),
            LaunchTarget::ExecutablePath(r"C:\Program Files\Demo\demo.exe".to_string())
        );
        assert_eq!(
            parse_launch_target("aumid:Contoso.Demo_8wekyb3d8bbwe!App").unwrap(),
            LaunchTarget::Aumid("Contoso.Demo_8wekyb3d8bbwe!App".to_string())
        );
        assert_eq!(
            parse_launch_target(r"path:C:\Windows\System32\consent.exe")
                .unwrap_err()
                .code,
            DESKTOP_APP_HIGH_REACH
        );
        assert!(parse_launch_target(r"path:C:\Apps\..\Windows\app.exe").is_err());
        assert!(parse_launch_target(r"path:\\server\share\app.exe").is_err());
        assert!(parse_launch_target("aumid:Bad App; calc.exe").is_err());
        assert!(parse_launch_target("notepad.exe").is_err());
    }

    #[test]
    fn stop_latch_check_refuses_when_stopped() {
        assert!(check_not_stopped(false).is_ok());
        assert_eq!(
            check_not_stopped(true).unwrap_err().code,
            DESKTOP_STOPPED_BY_OPERATOR
        );
    }

    #[test]
    fn the_helpers_own_input_is_not_the_persons() {
        let mut own = OwnInput::default();
        assert_eq!(own.person_tick(1_000), 1_000);
        // A click, then a chord. The person's last input stays at 1,000.
        own.record_send(Some(1_000), Some(9_000));
        assert_eq!(own.person_tick(9_000), 1_000);
        own.record_send(Some(9_000), Some(9_050));
        assert_eq!(own.person_tick(9_050), 1_000);
        // The person types between two of the helper's events.
        assert_eq!(own.person_tick(9_060), 9_060);
        own.record_send(Some(9_060), Some(9_100));
        assert_eq!(own.person_tick(9_100), 9_060);
        // With no tick to read, nothing is claimed as the helper's.
        own.record_send(None, None);
        assert_eq!(own.person_tick(9_100), 9_060);
        assert_eq!(own.person_tick(9_200), 9_200);
    }

    #[test]
    fn only_the_release_of_the_held_button_passes_the_pause() {
        use DesktopMouseButton::{Left, Right};
        use DesktopPointerKind::{Click, Down, Move, Up};
        let mut own = OwnInput::default();
        assert!(!own.releases_held(Up, Left));
        own.record_pointer(Down, Left);
        own.record_pointer(Move, Left);
        assert!(own.releases_held(Up, Left));
        assert!(!own.releases_held(Up, Right));
        for kind in [Move, Down, Click] {
            assert!(!own.releases_held(kind, Left));
        }
        own.record_pointer(Up, Left);
        assert!(!own.releases_held(Up, Left));
    }

    #[test]
    fn a_second_button_does_not_hide_the_first() {
        use DesktopMouseButton::{Left, Right};
        use DesktopPointerKind::{Click, Down, Up};
        let mut own = OwnInput::default();
        for button in [Left, Right, Left] {
            own.record_pointer(Down, button);
        }
        assert_eq!(own.held(), [Left, Right]);
        own.record_pointer(Up, Left);
        assert_eq!(own.held(), [Right]);
        own.record_pointer(Click, Right);
        assert!(own.held().is_empty());
    }

    #[test]
    fn a_refused_release_still_lets_the_held_button_go() {
        for (refused, releases_held, lets_go) in [
            (true, true, true),
            (true, false, false),
            (false, true, false),
        ] {
            let mut let_go = false;
            let checks = check_not_stopped(refused);
            let outcome = let_go_if_refused(checks, releases_held, || let_go = true);
            assert_eq!(outcome.is_err(), refused);
            assert_eq!(let_go, lets_go, "{refused} {releases_held}");
        }
    }

    #[test]
    fn password_check_is_fail_closed() {
        assert!(check_not_password_field(Ok(false)).is_ok());
        assert_eq!(
            check_not_password_field(Ok(true)).unwrap_err().code,
            DESKTOP_SECURE_FIELD
        );
        assert_eq!(
            check_not_password_field(Err("COM error")).unwrap_err().code,
            DESKTOP_SECURE_FIELD
        );
    }

    #[test]
    fn utf16_chunker_preserves_surrogate_pairs_at_boundary() {
        assert!(split_utf16_chunks("", 32).is_empty());
        // 31 ASCII chars + 1 emoji (2 UTF-16 code units = 33 total).
        // Naive split at 32 would cleave the surrogate pair; chunker must back up to 31.
        let mut s = "a".repeat(31);
        s.push('🚀');
        s.push('z');
        let chunks = split_utf16_chunks(&s, MAX_TEXT_CHUNK_UTF16);
        assert_eq!(chunks.len(), 2);
        assert_eq!(chunks[0].len(), 31);
        assert_eq!(chunks[1].len(), 3);
        assert_eq!(String::from_utf16(&chunks[0]).unwrap(), "a".repeat(31));
        assert_eq!(String::from_utf16(&chunks[1]).unwrap(), "🚀z");
    }

    /// A desktop where one thing happens during the password field check of the
    /// second chunk, or the second chunk is cut short.
    #[derive(Default)]
    struct FakeDesktop {
        during_check: Option<fn(&mut FakeDesktop)>,
        secure: bool,
        stopped: bool,
        focus_lost: bool,
        tick: u32,
        cut_to: Option<usize>,
        checks: usize,
        typed: Vec<u16>,
    }

    impl TypingHost for FakeDesktop {
        fn require_not_stopped(&mut self) -> HelperResult<()> {
            check_not_stopped(self.stopped)
        }
        fn ensure_focus_not_secure(&mut self) -> HelperResult<()> {
            self.checks += 1;
            if self.checks == 2 {
                if let Some(event) = self.during_check {
                    event(self);
                }
            }
            check_not_password_field(Ok(self.secure))
        }
        fn human_idle_ms(&mut self) -> HelperResult<u64> {
            Ok(5_000)
        }
        fn last_input_tick(&mut self) -> HelperResult<Option<u32>> {
            Ok(Some(self.tick))
        }
        fn target_has_focus(&mut self) -> bool {
            !self.focus_lost
        }
        fn send_units(&mut self, units: &[u16]) -> (usize, HelperResult<()>) {
            self.tick += 1;
            let cut = self.cut_to.filter(|_| !self.typed.is_empty());
            let count = cut.unwrap_or(units.len());
            self.typed.extend(&units[..count]);
            let outcome = match cut {
                Some(_) => Err(HelperError::refused("desktop-action-failed", "cut short.")),
                None => Ok(()),
            };
            (count, outcome)
        }
    }

    fn refusal_of(mut desktop: FakeDesktop) -> (String, u64, usize) {
        let err = type_text(&mut desktop, &"a".repeat(70), 1500).unwrap_err();
        let sent = err.extra.as_ref().unwrap()["sent"].as_u64().unwrap();
        (err.code, sent, desktop.typed.len())
    }

    #[test]
    fn typing_sends_every_chunk_when_nothing_happens() {
        let mut desktop = FakeDesktop::default();
        let text = "a".repeat(70);
        assert_eq!(type_text(&mut desktop, &text, 1500).unwrap().sent, 70);
        assert_eq!(String::from_utf16(&desktop.typed).unwrap(), text);
    }

    type Event = fn(&mut FakeDesktop);

    #[test]
    fn typing_stops_on_what_happens_during_the_password_check() {
        let cases: [(Event, &str); 4] = [
            (|d| d.stopped = true, DESKTOP_STOPPED_BY_OPERATOR),
            (|d| d.tick += 1, DESKTOP_HUMAN_ACTIVE),
            (|d| d.focus_lost = true, DESKTOP_FOCUS_MOVED),
            (|d| d.secure = true, DESKTOP_SECURE_FIELD),
        ];
        for (event, code) in cases {
            let desktop = FakeDesktop {
                during_check: Some(event),
                ..FakeDesktop::default()
            };
            assert_eq!(refusal_of(desktop), (code.to_string(), 32, 32));
        }
    }

    #[test]
    fn typing_counts_the_part_of_a_chunk_that_went_out() {
        let desktop = FakeDesktop {
            cut_to: Some(5),
            ..FakeDesktop::default()
        };
        assert_eq!(
            refusal_of(desktop),
            ("desktop-action-failed".to_string(), 37, 37)
        );
    }

    #[test]
    fn maps_virtual_keys_and_modifiers() {
        assert_eq!(virtual_key_for("Enter"), Some(0x0D));
        assert_eq!(virtual_key_for("ArrowDown"), Some(0x28));
        assert_eq!(virtual_key_for("a"), Some(0x41));
        assert_eq!(virtual_key_for("9"), Some(0x39));
        assert_eq!(virtual_key_for("F12"), Some(0x7B));
        assert_eq!(virtual_key_for("é"), None);
        assert_eq!(modifier_vk(DesktopModifier::Control), 0x11);
        assert_eq!(modifier_vk(DesktopModifier::Meta), 0x5B);
    }

    /// The keys a few characters sit on: `;` is Shift+comma on this Spanish
    /// layout, `@` is AltGr+2, and it has no `ж`.
    fn spanish(unit: u16) -> Option<(u16, u8)> {
        match char::from_u32(u32::from(unit))? {
            c @ 'a'..='z' => Some((c.to_ascii_uppercase() as u16, 0)),
            c @ 'A'..='Z' => Some((c as u16, SCAN_SHIFT)),
            c @ '0'..='9' => Some((c as u16, 0)),
            ',' => Some((0xBC, 0)),
            ';' => Some((0xBC, SCAN_SHIFT)),
            '@' => Some((0x32, SCAN_CONTROL | SCAN_ALT)),
            _ => None,
        }
    }

    #[test]
    fn a_key_without_modifiers_arrives_as_its_character() {
        let plan = |key| plan_key(key, &[], spanish).unwrap();
        let virtual_key = |vk, add_shift| KeyPlan::Virtual { vk, add_shift };
        assert_eq!(plan("a"), virtual_key(0x41, false));
        assert_eq!(plan("A"), virtual_key(0x41, true));
        assert_eq!(plan("7"), virtual_key(0x37, false));
        assert_eq!(plan(" "), virtual_key(0x20, false));
        assert_eq!(plan("Enter"), virtual_key(0x0D, false));
        for key in [";", "@", "é", "ж", "🚀"] {
            assert_eq!(plan(key), KeyPlan::Unicode(key.encode_utf16().collect()));
        }
        // A layout without Latin letters still types one.
        assert_eq!(
            plan_key("a", &[], |_| None).unwrap(),
            KeyPlan::Unicode(vec![0x61])
        );
        // Digits behind Shift, as on a French layout.
        assert_eq!(
            plan_key("1", &[], |_| Some((0x31, SCAN_SHIFT))).unwrap(),
            virtual_key(0x31, true)
        );
        assert!(plan_key("NoSuchKey", &[], spanish).is_err());
    }

    #[test]
    fn a_chord_takes_the_key_the_layout_has_the_character_on() {
        use DesktopModifier::{Alt, Control, Shift};
        let plan = |key, mods: &[DesktopModifier]| plan_key(key, mods, spanish);
        let vk = |vk| KeyPlan::Virtual {
            vk,
            add_shift: false,
        };
        assert_eq!(plan("A", &[Control]).unwrap(), vk(0x41));
        assert_eq!(plan_key("a", &[Control], |_| None).unwrap(), vk(0x41));
        assert_eq!(plan(",", &[Control]).unwrap(), vk(0xBC));
        assert_eq!(plan(";", &[Shift]).unwrap(), vk(0xBC));
        assert_eq!(plan("@", &[Control, Alt]).unwrap(), vk(0x32));
        assert_eq!(plan("ArrowLeft", &[Shift]).unwrap(), vk(0x25));
        for key in [";", "ж", "🚀"] {
            assert_eq!(plan(key, &[Control]).unwrap_err().code, DESKTOP_KEY_INVALID);
        }
        // A refusal names what the chord lacks, and nothing it holds.
        for (key, held, needs) in [
            (";", Control, "needs Shift on"),
            ("@", Alt, "needs Control on"),
            ("@", Shift, "needs Control+Alt on"),
        ] {
            let message = plan(key, &[held]).unwrap_err().message;
            assert!(message.contains(needs), "{message}");
        }
    }

    #[test]
    fn navigation_keys_are_extended() {
        for key in [
            "ArrowLeft",
            "ArrowUp",
            "ArrowRight",
            "ArrowDown",
            "Home",
            "End",
            "PageUp",
            "PageDown",
            "Insert",
            "Delete",
        ] {
            assert!(is_extended_key(virtual_key_for(key).unwrap()), "{key}");
        }
        for key in ["Enter", "Tab", "Space", "Backspace", "a", "5", "F5"] {
            assert!(!is_extended_key(virtual_key_for(key).unwrap()), "{key}");
        }
    }

    #[test]
    fn projects_virtual_desktop_coords_and_bounds() {
        let rect = NativeRect {
            x: 100.0,
            y: 50.0,
            width: 400.0,
            height: 300.0,
        };
        assert!(point_in_rect(NativePoint { x: 100.0, y: 50.0 }, rect));
        assert!(!point_in_rect(NativePoint { x: 500.0, y: 50.0 }, rect));
        assert!(!point_in_rect(NativePoint { x: 99.0, y: 50.0 }, rect));

        assert_eq!(to_sendinput_abs(0.0, 0.0, 0, 0, 1920, 1080), (0, 0));
        assert_eq!(
            to_sendinput_abs(1919.0, 1079.0, 0, 0, 1920, 1080),
            (65535, 65535)
        );
        // Multi-monitor negative left origin.
        assert_eq!(to_sendinput_abs(-1920.0, 0.0, -1920, 0, 3840, 1080), (0, 0));
    }

    #[test]
    fn converts_scroll_deltas() {
        assert_eq!(scroll_wheel_delta(0.0, true), 0);
        assert_eq!(scroll_wheel_delta(f64::NAN, false), 0);
        assert_eq!(scroll_wheel_delta(f64::INFINITY, true), 0);
        assert!(scroll_wheel_delta(120.0, true) < 0);
        assert!(scroll_wheel_delta(-120.0, true) > 0);
        assert!(scroll_wheel_delta(120.0, false) > 0);
    }

    #[test]
    fn strips_trailing_dots_and_spaces_from_exe_basename() {
        assert_eq!(
            normalized_exe_basename(r"path:C:\Windows\System32\cmd.exe. . "),
            "cmd.exe"
        );
        assert!(is_denied_system_surface(
            r"path:C:\Windows\System32\consent.exe... "
        ));
        assert!(is_denied_launch_binary(
            r"path:C:\Windows\System32\cmd.exe. "
        ));
    }

    #[test]
    fn rejects_ntfs_ads_and_trailing_dots_or_spaces_in_launch_path() {
        assert!(parse_launch_target(r"path:C:\Apps\app.exe::$DATA").is_err());
        assert!(parse_launch_target(r"path:C:\Apps\app.exe:stream").is_err());
        assert!(parse_launch_target(r"path:C:\Apps\app.exe.").is_err());
        assert!(parse_launch_target(r"path:C:\Apps.\app.exe").is_err());
        assert!(parse_launch_target(r"path:C:\Apps \app.exe").is_err());
        assert_eq!(virtual_key_for(" "), Some(0x20));
    }

    #[test]
    fn normalizes_canonical_windows_paths_and_rejects_unc() {
        assert_eq!(
            normalize_canonical_windows_path(r"\\?\C:\Program Files\Demo\demo.exe").unwrap(),
            r"C:\Program Files\Demo\demo.exe"
        );
        assert_eq!(
            normalize_canonical_windows_path(r"\\?\c:\Apps\demo.exe").unwrap(),
            r"c:\Apps\demo.exe"
        );
        assert_eq!(
            normalize_canonical_windows_path(r"C:\Apps\demo.exe").unwrap(),
            r"C:\Apps\demo.exe"
        );
        for remote in [
            r"\\?\UNC\server\share\demo.exe",
            r"\\?\unc\server\share\demo.exe",
            r"\\server\share\demo.exe",
            r"\\.\C:\Apps\demo.exe",
            r"\\?\Volume{01234567-89ab-cdef-0123-456789abcdef}\demo.exe",
            r"\\?\GLOBALROOT\Device\HarddiskVolume1\demo.exe",
        ] {
            let err = normalize_canonical_windows_path(remote).unwrap_err();
            assert_eq!(err.code, DESKTOP_APP_HIGH_REACH, "failed for {remote}");
        }
    }
}
