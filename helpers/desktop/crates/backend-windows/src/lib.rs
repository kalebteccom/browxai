//! Windows UI Automation, `SendInput`, and `PrintWindow` desktop backend (RFC 0016).
//!
//! Pure helpers (`pipe`, `identity`, `tree_walk`, `input`, `capture`) compile
//! and run unit tests on every host OS. Win32, COM UIA, `SendInput`, and GDI
//! calls live under `win32`, `win32_input`, and `win32_capture` (`cfg(windows)`).

pub mod capture;
pub mod endpoint;
pub mod identity;
pub mod input;
pub mod pipe;
pub mod pipe_listener;
pub mod seal_cli;
pub mod seal_store;
pub mod sha256;
pub mod tree_walk;
#[cfg(windows)]
pub mod win32;
#[cfg(windows)]
pub mod win32_capture;
#[cfg(windows)]
pub mod win32_input;

use browxai_desktop_core::{DesktopBackend, HelperError, HelperResult};
use browxai_desktop_protocol::{
    DesktopApp, DesktopCaptureResult, DesktopElementAction, DesktopElementPath, DesktopForeground,
    DesktopHello, DesktopHit, DesktopInputTarget, DesktopKeyChord, DesktopMatch,
    DesktopPermissions, DesktopPlatform, DesktopPointerEvent, DesktopQuery, DesktopTree,
    DesktopTreeBudget, DesktopWindow, NativePoint, TextResult, DESKTOP_PROTOCOL_VERSION,
};

#[derive(Debug, Default)]
pub struct WindowsBackend;

impl WindowsBackend {
    pub fn new() -> Self {
        Self
    }
}

#[cfg(not(windows))]
fn windows_host_required() -> HelperError {
    HelperError::not_built("windows-app backend requires a Windows host.")
}

impl DesktopBackend for WindowsBackend {
    fn hello(&self, client_protocol: u32) -> HelperResult<DesktopHello> {
        if client_protocol != DESKTOP_PROTOCOL_VERSION {
            return Err(HelperError::protocol_mismatch(
                client_protocol,
                DESKTOP_PROTOCOL_VERSION,
            ));
        }
        #[cfg(windows)]
        let os_version = win32::rtl_get_version();
        #[cfg(not(windows))]
        let os_version = "windows".to_string();

        Ok(DesktopHello {
            protocol: DESKTOP_PROTOCOL_VERSION,
            helper_version: env!("CARGO_PKG_VERSION").to_string(),
            platform: DesktopPlatform::Windows,
            os_version,
            permissions: DesktopPermissions::NOT_APPLICABLE,
            stopped: input::is_operator_stopped(),
        })
    }

    fn apps(&self) -> HelperResult<Vec<DesktopApp>> {
        #[cfg(windows)]
        {
            win32::enumerate_apps()
        }
        #[cfg(not(windows))]
        {
            Err(windows_host_required())
        }
    }

    fn launch(&self, identity: &str) -> HelperResult<DesktopApp> {
        input::require_not_stopped()?;
        let _ = input::parse_launch_target(identity)?;
        #[cfg(windows)]
        {
            win32_input::perform_launch(identity)
        }
        #[cfg(not(windows))]
        {
            Err(windows_host_required())
        }
    }

    fn quit(&self, identity: &str, pid: Option<u32>) -> HelperResult<()> {
        input::require_not_stopped()?;
        if input::is_denied_system_surface(identity) {
            return Err(HelperError::refused(
                browxai_desktop_protocol::DESKTOP_APP_HIGH_REACH,
                format!("refusing to quit protected Windows system surface '{identity}'."),
            ));
        }
        #[cfg(windows)]
        {
            win32_input::perform_quit(identity, pid)
        }
        #[cfg(not(windows))]
        {
            let _ = pid;
            Err(windows_host_required())
        }
    }

    fn windows(&self, pid: u32) -> HelperResult<Vec<DesktopWindow>> {
        #[cfg(windows)]
        {
            win32::enumerate_windows(pid)
        }
        #[cfg(not(windows))]
        {
            let _ = pid;
            Err(windows_host_required())
        }
    }

    fn focus_window(&self, window_id: &str) -> HelperResult<()> {
        input::require_not_stopped()?;
        let _ = identity::parse_hwnd(window_id).map_err(|e| {
            HelperError::refused(browxai_desktop_protocol::DESKTOP_WINDOW_NOT_FOUND, e)
        })?;
        #[cfg(windows)]
        {
            win32_input::perform_focus_window(window_id)
        }
        #[cfg(not(windows))]
        {
            Err(windows_host_required())
        }
    }

    fn tree(
        &self,
        pid: u32,
        window_id: &str,
        budget: &DesktopTreeBudget,
    ) -> HelperResult<DesktopTree> {
        #[cfg(windows)]
        {
            win32::walk_uia_tree(pid, window_id, budget)
        }
        #[cfg(not(windows))]
        {
            let _ = (pid, window_id, budget);
            Err(windows_host_required())
        }
    }

    fn find(&self, query: &DesktopQuery) -> HelperResult<Vec<DesktopMatch>> {
        #[cfg(windows)]
        {
            win32::find_uia(query)
        }
        #[cfg(not(windows))]
        {
            let _ = query;
            Err(windows_host_required())
        }
    }

    fn act(&self, path: &DesktopElementPath, action: DesktopElementAction) -> HelperResult<()> {
        input::require_not_stopped()?;
        #[cfg(windows)]
        {
            win32_input::perform_act(path, action)
        }
        #[cfg(not(windows))]
        {
            let _ = (path, action);
            Err(windows_host_required())
        }
    }

    fn set_value(&self, path: &DesktopElementPath, text: &str) -> HelperResult<()> {
        input::require_not_stopped()?;
        #[cfg(windows)]
        {
            win32_input::perform_set_value(path, text)
        }
        #[cfg(not(windows))]
        {
            let _ = (path, text);
            Err(windows_host_required())
        }
    }

    fn pointer(
        &self,
        target: &DesktopInputTarget,
        event: &DesktopPointerEvent,
    ) -> HelperResult<()> {
        // Checks Stop itself: a release it refuses still lets the held button go.
        #[cfg(windows)]
        {
            win32_input::perform_pointer(target, event)
        }
        #[cfg(not(windows))]
        {
            input::require_not_stopped()?;
            let _ = (target, event);
            Err(windows_host_required())
        }
    }

    fn keys(&self, target: &DesktopInputTarget, chord: &DesktopKeyChord) -> HelperResult<()> {
        input::require_not_stopped()?;
        #[cfg(windows)]
        {
            win32_input::perform_keys(target, chord)
        }
        #[cfg(not(windows))]
        {
            let _ = (target, chord);
            Err(windows_host_required())
        }
    }

    fn text(&self, target: &DesktopInputTarget, text: &str) -> HelperResult<TextResult> {
        input::require_not_stopped()?;
        #[cfg(windows)]
        {
            win32_input::perform_text(target, text)
        }
        #[cfg(not(windows))]
        {
            let _ = (target, text);
            Err(windows_host_required())
        }
    }

    fn scroll(
        &self,
        target: &DesktopInputTarget,
        at: NativePoint,
        dx: f64,
        dy: f64,
    ) -> HelperResult<()> {
        input::require_not_stopped()?;
        #[cfg(windows)]
        {
            win32_input::perform_scroll(target, at, dx, dy)
        }
        #[cfg(not(windows))]
        {
            let _ = (target, at, dx, dy);
            Err(windows_host_required())
        }
    }

    fn frontmost(&self) -> HelperResult<DesktopForeground> {
        #[cfg(windows)]
        {
            win32::frontmost_window()
        }
        #[cfg(not(windows))]
        {
            Err(windows_host_required())
        }
    }

    fn hit_test(&self, point: NativePoint) -> HelperResult<DesktopHit> {
        #[cfg(windows)]
        {
            win32::hit_test_point(point)
        }
        #[cfg(not(windows))]
        {
            let _ = point;
            Err(windows_host_required())
        }
    }

    fn capture_window(&self, window_id: &str) -> HelperResult<DesktopCaptureResult> {
        input::require_not_stopped()?;
        let _ = identity::parse_hwnd(window_id).map_err(|e| {
            HelperError::refused(browxai_desktop_protocol::DESKTOP_WINDOW_NOT_FOUND, e)
        })?;
        #[cfg(windows)]
        {
            win32_capture::capture_window_png(window_id)
        }
        #[cfg(not(windows))]
        {
            Err(windows_host_required())
        }
    }

    fn human_idle_ms(&self) -> HelperResult<u64> {
        #[cfg(windows)]
        {
            win32::human_idle_ms()
        }
        #[cfg(not(windows))]
        {
            Err(windows_host_required())
        }
    }

    fn close(&self) -> HelperResult<()> {
        #[cfg(windows)]
        win32_input::release_held_buttons();
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    #[cfg(not(windows))]
    use browxai_desktop_protocol::DESKTOP_BACKEND_NOT_BUILT;
    use browxai_desktop_protocol::{DESKTOP_APP_HIGH_REACH, DESKTOP_WINDOW_NOT_FOUND};

    use super::*;

    #[test]
    fn hello_answers_windows_not_applicable_and_not_stopped() {
        let b = WindowsBackend::new();
        let h = b.hello(DESKTOP_PROTOCOL_VERSION).unwrap();
        assert_eq!(h.platform, DesktopPlatform::Windows);
        assert_eq!(h.permissions, DesktopPermissions::NOT_APPLICABLE);
        assert!(!h.stopped);
    }

    #[test]
    fn enforces_host_independent_guards_before_win32_dispatch() {
        let b = WindowsBackend::new();
        // G9 protected system/UAC surface refusal fires on every OS.
        assert_eq!(
            b.launch(r"path:C:\Windows\System32\consent.exe")
                .unwrap_err()
                .code,
            DESKTOP_APP_HIGH_REACH
        );
        assert_eq!(
            b.quit(r"path:C:\Windows\System32\LogonUI.exe", None)
                .unwrap_err()
                .code,
            DESKTOP_APP_HIGH_REACH
        );
        // Invalid HWND refusal fires before Win32 call.
        assert_eq!(
            b.focus_window("not-an-hwnd").unwrap_err().code,
            DESKTOP_WINDOW_NOT_FOUND
        );
        assert_eq!(
            b.capture_window("0").unwrap_err().code,
            DESKTOP_WINDOW_NOT_FOUND
        );
        // Valid calls on non-Windows host report backend-not-built instead of input-not-built.
        #[cfg(not(windows))]
        {
            assert_eq!(
                b.launch(r"path:C:\Program Files\Demo\demo.exe")
                    .unwrap_err()
                    .code,
                DESKTOP_BACKEND_NOT_BUILT
            );
            assert_eq!(
                b.capture_window("12345").unwrap_err().code,
                DESKTOP_BACKEND_NOT_BUILT
            );
        }
    }
}
