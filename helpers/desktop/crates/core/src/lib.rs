//! Shared backend trait, tree-walk budgets, last-moment input fences, and
//! JSON-RPC dispatcher for the native desktop helper.

pub mod budget;
pub mod connection;
pub mod dispatch;
pub mod fence;
pub mod idle;
pub mod scroll;

use serde_json::{Map, Value};

use browxai_desktop_protocol::{
    DesktopApp, DesktopCaptureResult, DesktopElementAction, DesktopElementPath, DesktopForeground,
    DesktopHello, DesktopHit, DesktopInputTarget, DesktopKeyChord, DesktopMatch,
    DesktopPermissions, DesktopPointerEvent, DesktopQuery, DesktopTree, DesktopTreeBudget,
    DesktopWindow, NativePoint, TextResult, DESKTOP_BACKEND_NOT_BUILT, DESKTOP_FOCUS_MOVED,
    DESKTOP_HELPER_PROTOCOL_MISMATCH, DESKTOP_HUMAN_ACTIVE, DESKTOP_POINT_NOT_IN_TARGET,
    DESKTOP_SECURE_FIELD, DESKTOP_TARGET_NOT_FRONTMOST, STALE_ELEMENT,
};

pub use budget::WalkBudget;
pub use connection::serve_connection;
pub use dispatch::dispatch_line;
pub use fence::{
    check_foreground, check_hit_test, check_human_first, parse_human_idle_env, split_text_chunks,
    DEFAULT_HUMAN_IDLE_MS, TEXT_CHUNK_SIZE,
};
pub use idle::HumanIdleLedger;
pub use scroll::scroll_notches;

/// A structured helper refusal carrying a stable refusal code and optional
/// extra payload fields (for example `sent` on `desktop-focus-moved`).
#[derive(Debug, Clone)]
pub struct HelperError {
    pub code: String,
    pub message: String,
    pub extra: Option<Map<String, Value>>,
}

impl HelperError {
    pub fn refused(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            extra: None,
        }
    }

    pub fn refused_with(
        code: impl Into<String>,
        message: impl Into<String>,
        extra: Map<String, Value>,
    ) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            extra: Some(extra),
        }
    }

    pub fn not_frontmost(detail: impl Into<String>) -> Self {
        Self::refused(DESKTOP_TARGET_NOT_FRONTMOST, detail)
    }

    pub fn point_not_in_target(detail: impl Into<String>) -> Self {
        Self::refused(DESKTOP_POINT_NOT_IN_TARGET, detail)
    }

    pub fn human_active(idle_ms: u64, pause_ms: u64) -> Self {
        Self::refused(
            DESKTOP_HUMAN_ACTIVE,
            format!(
                "the person used the mouse or keyboard {idle_ms} ms ago, inside the {pause_ms} ms pause, so the input was not sent."
            ),
        )
    }

    pub fn focus_moved(sent: usize) -> Self {
        let mut extra = Map::new();
        extra.insert("sent".to_string(), Value::from(sent));
        Self::refused_with(
            DESKTOP_FOCUS_MOVED,
            format!("focus left the target window after {sent} characters."),
            extra,
        )
    }

    /// This refusal with the count of code units typed before it. One that
    /// already carries a count, such as `focus_moved`, is returned as it is.
    pub fn with_sent(mut self, sent: usize) -> Self {
        let extra = self.extra.get_or_insert_with(Map::new);
        if extra.contains_key("sent") {
            return self;
        }
        extra.insert("sent".to_string(), Value::from(sent));
        if sent > 0 {
            self.message
                .push_str(&format!(" {sent} code units were typed before that."));
        }
        self
    }

    pub fn secure_field() -> Self {
        Self::refused(
            DESKTOP_SECURE_FIELD,
            "the target element is a password field; plain text setValue is refused.",
        )
    }

    pub fn stale_element(detail: impl Into<String>) -> Self {
        Self::refused(STALE_ELEMENT, detail)
    }

    pub fn protocol_mismatch(client: u32, server: u32) -> Self {
        Self::refused(
            DESKTOP_HELPER_PROTOCOL_MISMATCH,
            format!("client speaks protocol {client} and helper speaks protocol {server}."),
        )
    }

    pub fn not_built(detail: impl Into<String>) -> Self {
        Self::refused(DESKTOP_BACKEND_NOT_BUILT, detail)
    }
}

pub type HelperResult<T> = Result<T, HelperError>;

/// OS-specific backend implemented once per target operating system.
pub trait DesktopBackend {
    fn hello(&self, client_protocol: u32) -> HelperResult<DesktopHello>;

    fn request_permissions(&self) -> HelperResult<DesktopPermissions> {
        Ok(DesktopPermissions::NOT_APPLICABLE)
    }

    fn apps(&self) -> HelperResult<Vec<DesktopApp>>;
    fn launch(&self, identity: &str) -> HelperResult<DesktopApp>;
    fn quit(&self, identity: &str, pid: Option<u32>) -> HelperResult<()>;
    fn windows(&self, pid: u32) -> HelperResult<Vec<DesktopWindow>>;
    fn focus_window(&self, window_id: &str) -> HelperResult<()>;
    fn tree(
        &self,
        pid: u32,
        window_id: &str,
        budget: &DesktopTreeBudget,
    ) -> HelperResult<DesktopTree>;
    fn find(&self, query: &DesktopQuery) -> HelperResult<Vec<DesktopMatch>>;
    fn act(&self, path: &DesktopElementPath, action: DesktopElementAction) -> HelperResult<()>;
    fn set_value(&self, path: &DesktopElementPath, text: &str) -> HelperResult<()>;
    fn pointer(&self, target: &DesktopInputTarget, event: &DesktopPointerEvent)
        -> HelperResult<()>;
    fn keys(&self, target: &DesktopInputTarget, chord: &DesktopKeyChord) -> HelperResult<()>;
    fn text(&self, target: &DesktopInputTarget, text: &str) -> HelperResult<TextResult>;
    fn scroll(
        &self,
        target: &DesktopInputTarget,
        at: NativePoint,
        dx: f64,
        dy: f64,
    ) -> HelperResult<()>;
    fn frontmost(&self) -> HelperResult<DesktopForeground>;
    fn hit_test(&self, point: NativePoint) -> HelperResult<DesktopHit>;
    fn capture_window(&self, window_id: &str) -> HelperResult<DesktopCaptureResult>;
    fn human_idle_ms(&self) -> HelperResult<u64>;

    /// The client is done, or gone. Releases every mouse button the helper holds.
    /// Runs at the end of each connection, so after a `close` request it runs twice.
    fn close(&self) -> HelperResult<()> {
        Ok(())
    }
}
