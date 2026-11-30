//! Windows UI Automation read-only desktop backend (RFC 0016 W1).
//!
//! Pure helpers (`pipe`, `identity`, `tree_walk`) compile and run unit tests
//! on every host OS. Win32 and COM UIA calls live under `win32` (`cfg(windows)`).
//! Input and lifecycle mutations refuse with `desktop-input-not-built`; window
//! capture refuses with `desktop-capture-not-built`.

pub mod identity;
pub mod pipe;
pub mod tree_walk;
#[cfg(windows)]
pub mod win32;

use browxai_desktop_core::{DesktopBackend, HelperError, HelperResult};
use browxai_desktop_protocol::{
    DesktopApp, DesktopCaptureResult, DesktopElementAction, DesktopElementPath, DesktopForeground,
    DesktopHello, DesktopHit, DesktopInputTarget, DesktopKeyChord, DesktopMatch,
    DesktopPermissions, DesktopPlatform, DesktopPointerEvent, DesktopQuery, DesktopTree,
    DesktopTreeBudget, DesktopWindow, NativePoint, TextResult, DESKTOP_CAPTURE_NOT_BUILT,
    DESKTOP_INPUT_NOT_BUILT, DESKTOP_PROTOCOL_VERSION,
};

#[derive(Debug, Default)]
pub struct WindowsBackend;

impl WindowsBackend {
    pub fn new() -> Self {
        Self
    }
}

fn input_not_built(method: &str) -> HelperError {
    HelperError::refused(
        DESKTOP_INPUT_NOT_BUILT,
        format!("windows-app helper method `{method}` is not built in this read-only helper."),
    )
}

fn capture_not_built() -> HelperError {
    HelperError::refused(
        DESKTOP_CAPTURE_NOT_BUILT,
        "windows-app window capture is not built in this read-only helper.",
    )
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
            stopped: false,
        })
    }

    fn apps(&self) -> HelperResult<Vec<DesktopApp>> {
        #[cfg(windows)]
        {
            win32::enumerate_apps()
        }
        #[cfg(not(windows))]
        {
            Err(HelperError::not_built(
                "windows-app backend requires a Windows host.",
            ))
        }
    }

    fn launch(&self, _: &str) -> HelperResult<DesktopApp> {
        Err(input_not_built("launch"))
    }

    fn quit(&self, _: &str) -> HelperResult<()> {
        Err(input_not_built("quit"))
    }

    fn windows(&self, pid: u32) -> HelperResult<Vec<DesktopWindow>> {
        #[cfg(windows)]
        {
            win32::enumerate_windows(pid)
        }
        #[cfg(not(windows))]
        {
            let _ = pid;
            Err(HelperError::not_built(
                "windows-app backend requires a Windows host.",
            ))
        }
    }

    fn focus_window(&self, _: &str) -> HelperResult<()> {
        Err(input_not_built("focusWindow"))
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
            Err(HelperError::not_built(
                "windows-app backend requires a Windows host.",
            ))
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
            Err(HelperError::not_built(
                "windows-app backend requires a Windows host.",
            ))
        }
    }

    fn act(&self, _: &DesktopElementPath, _: DesktopElementAction) -> HelperResult<()> {
        Err(input_not_built("act"))
    }

    fn set_value(&self, _: &DesktopElementPath, _: &str) -> HelperResult<()> {
        Err(input_not_built("setValue"))
    }

    fn pointer(&self, _: &DesktopInputTarget, _: &DesktopPointerEvent) -> HelperResult<()> {
        Err(input_not_built("pointer"))
    }

    fn keys(&self, _: &DesktopInputTarget, _: &DesktopKeyChord) -> HelperResult<()> {
        Err(input_not_built("keys"))
    }

    fn text(&self, _: &DesktopInputTarget, _: &str) -> HelperResult<TextResult> {
        Err(input_not_built("text"))
    }

    fn scroll(&self, _: &DesktopInputTarget, _: NativePoint, _: f64, _: f64) -> HelperResult<()> {
        Err(input_not_built("scroll"))
    }

    fn frontmost(&self) -> HelperResult<DesktopForeground> {
        #[cfg(windows)]
        {
            win32::frontmost_window()
        }
        #[cfg(not(windows))]
        {
            Err(HelperError::not_built(
                "windows-app backend requires a Windows host.",
            ))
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
            Err(HelperError::not_built(
                "windows-app backend requires a Windows host.",
            ))
        }
    }

    fn capture_window(&self, _: &str) -> HelperResult<DesktopCaptureResult> {
        Err(capture_not_built())
    }

    fn human_idle_ms(&self) -> HelperResult<u64> {
        #[cfg(windows)]
        {
            win32::human_idle_ms()
        }
        #[cfg(not(windows))]
        {
            Err(HelperError::not_built(
                "windows-app backend requires a Windows host.",
            ))
        }
    }
}

#[cfg(test)]
mod tests {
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
    fn input_and_capture_refuse_with_stable_codes() {
        let b = WindowsBackend::new();
        let target = DesktopInputTarget {
            pid: 1,
            window_id: "100".to_string(),
        };
        let path = DesktopElementPath {
            pid: 1,
            window_id: "100".to_string(),
            index_path: vec![0],
            identifier: None,
        };
        assert_eq!(
            b.act(&path, DesktopElementAction::Press).unwrap_err().code,
            DESKTOP_INPUT_NOT_BUILT
        );
        assert_eq!(
            b.set_value(&path, "x").unwrap_err().code,
            DESKTOP_INPUT_NOT_BUILT
        );
        assert_eq!(
            b.text(&target, "hi").unwrap_err().code,
            DESKTOP_INPUT_NOT_BUILT
        );
        assert_eq!(
            b.launch("aumid:foo").unwrap_err().code,
            DESKTOP_INPUT_NOT_BUILT
        );
        assert_eq!(
            b.quit("aumid:foo").unwrap_err().code,
            DESKTOP_INPUT_NOT_BUILT
        );
        assert_eq!(
            b.focus_window("100").unwrap_err().code,
            DESKTOP_INPUT_NOT_BUILT
        );
        assert_eq!(
            b.capture_window("100").unwrap_err().code,
            DESKTOP_CAPTURE_NOT_BUILT
        );
    }
}
