//! Placeholder Windows backend for RFC 0016 W1. Compiles on all targets so
//! workspace builds and cross-platform protocol tests work before W1 lands.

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

fn stub_refusal(method: &str) -> HelperError {
    HelperError::not_built(format!(
        "windows-app helper method `{method}` is not built in this version."
    ))
}

impl DesktopBackend for WindowsBackend {
    fn hello(&self, client_protocol: u32) -> HelperResult<DesktopHello> {
        if client_protocol != DESKTOP_PROTOCOL_VERSION {
            return Err(HelperError::protocol_mismatch(
                client_protocol,
                DESKTOP_PROTOCOL_VERSION,
            ));
        }
        Ok(DesktopHello {
            protocol: DESKTOP_PROTOCOL_VERSION,
            helper_version: env!("CARGO_PKG_VERSION").to_string(),
            platform: DesktopPlatform::Windows,
            os_version: "windows".to_string(),
            permissions: DesktopPermissions::NOT_APPLICABLE,
            stopped: false,
        })
    }

    fn apps(&self) -> HelperResult<Vec<DesktopApp>> {
        Err(stub_refusal("apps"))
    }
    fn launch(&self, _: &str) -> HelperResult<DesktopApp> {
        Err(stub_refusal("launch"))
    }
    fn quit(&self, _: &str) -> HelperResult<()> {
        Err(stub_refusal("quit"))
    }
    fn windows(&self, _: u32) -> HelperResult<Vec<DesktopWindow>> {
        Err(stub_refusal("windows"))
    }
    fn focus_window(&self, _: &str) -> HelperResult<()> {
        Err(stub_refusal("focusWindow"))
    }
    fn tree(&self, _: u32, _: &str, _: &DesktopTreeBudget) -> HelperResult<DesktopTree> {
        Err(stub_refusal("tree"))
    }
    fn find(&self, _: &DesktopQuery) -> HelperResult<Vec<DesktopMatch>> {
        Err(stub_refusal("find"))
    }
    fn act(&self, _: &DesktopElementPath, _: DesktopElementAction) -> HelperResult<()> {
        Err(stub_refusal("act"))
    }
    fn set_value(&self, _: &DesktopElementPath, _: &str) -> HelperResult<()> {
        Err(stub_refusal("setValue"))
    }
    fn pointer(&self, _: &DesktopInputTarget, _: &DesktopPointerEvent) -> HelperResult<()> {
        Err(stub_refusal("pointer"))
    }
    fn keys(&self, _: &DesktopInputTarget, _: &DesktopKeyChord) -> HelperResult<()> {
        Err(stub_refusal("keys"))
    }
    fn text(&self, _: &DesktopInputTarget, _: &str) -> HelperResult<TextResult> {
        Err(stub_refusal("text"))
    }
    fn scroll(&self, _: &DesktopInputTarget, _: NativePoint, _: f64, _: f64) -> HelperResult<()> {
        Err(stub_refusal("scroll"))
    }
    fn frontmost(&self) -> HelperResult<DesktopForeground> {
        Err(stub_refusal("frontmost"))
    }
    fn hit_test(&self, _: NativePoint) -> HelperResult<DesktopHit> {
        Err(stub_refusal("hitTest"))
    }
    fn capture_window(&self, _: &str) -> HelperResult<DesktopCaptureResult> {
        Err(stub_refusal("captureWindow"))
    }
    fn human_idle_ms(&self) -> HelperResult<u64> {
        Err(stub_refusal("humanIdleMs"))
    }
}
