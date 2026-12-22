//! Stable refusal and JSON-RPC error codes for the desktop helper wire protocol.

/// JSON-RPC 2.0 parse error.
pub const RPC_ERR_PARSE: i32 = -32700;
/// JSON-RPC 2.0 invalid request.
pub const RPC_ERR_INVALID_REQUEST: i32 = -32600;
/// JSON-RPC 2.0 method not found.
pub const RPC_ERR_METHOD_NOT_FOUND: i32 = -32601;
/// JSON-RPC 2.0 invalid params.
pub const RPC_ERR_INVALID_PARAMS: i32 = -32602;
/// JSON-RPC 2.0 internal error.
pub const RPC_ERR_INTERNAL: i32 = -32603;
/// Guard rail or backend refusal. `error.data.code` names the stable refusal code.
pub const RPC_ERR_REFUSED: i32 = -32000;

// Shared desktop refusal codes (must stay in step with desktop-errors.ts).
pub const DESKTOP_TARGET_NOT_FRONTMOST: &str = "desktop-target-not-frontmost";
pub const DESKTOP_POINT_NOT_IN_TARGET: &str = "desktop-point-not-in-target";
pub const DESKTOP_HUMAN_ACTIVE: &str = "desktop-human-active";
pub const DESKTOP_STOPPED_BY_OPERATOR: &str = "desktop-stopped-by-operator";
pub const DESKTOP_FOCUS_MOVED: &str = "desktop-focus-moved";
pub const DESKTOP_SECURE_FIELD: &str = "desktop-secure-field";
pub const STALE_ELEMENT: &str = "stale-element";
pub const DESKTOP_HELPER_PROTOCOL_MISMATCH: &str = "desktop-helper-protocol-mismatch";
pub const DESKTOP_WINDOW_NOT_FOUND: &str = "desktop-window-not-found";
pub const DESKTOP_ACTION_FAILED: &str = "desktop-action-failed";
pub const DESKTOP_KEY_INVALID: &str = "desktop-key-invalid";
pub const DESKTOP_APP_HIGH_REACH: &str = "desktop-app-high-reach";
pub const DESKTOP_APP_NOT_RUNNING: &str = "desktop-app-not-running";
pub const DESKTOP_BACKEND_NOT_BUILT: &str = "desktop-backend-not-built";
pub const DESKTOP_INPUT_NOT_BUILT: &str = "desktop-input-not-built";
pub const DESKTOP_CAPTURE_NOT_BUILT: &str = "desktop-capture-not-built";

// Windows UIA / Win32 helper refusal codes.
pub const WINDOWS_APP_ELEVATED_TARGET: &str = "windows-app-elevated-target";
pub const WINDOWS_APP_FOCUS_DENIED: &str = "windows-app-focus-denied";
pub const WINDOWS_APP_CAPTURE_FAILED: &str = "windows-app-capture-failed";
pub const WINDOWS_APP_UIA_ERROR: &str = "windows-app-uia-error";
pub const WINDOWS_APP_PIPE_ERROR: &str = "windows-app-pipe-error";
pub const WINDOWS_APP_CLIENT_SID_MISMATCH: &str = "windows-app-client-sid-mismatch";

// Linux X11 / Wayland / AT-SPI2 helper refusal codes.
pub const LINUX_APP_NO_ACCESSIBILITY: &str = "linux-app-no-accessibility";
pub const LINUX_APP_NO_X11: &str = "linux-app-no-x11";
pub const LINUX_APP_X11_IDLE_UNAVAILABLE: &str = "linux-app-x11-idle-unavailable";
pub const LINUX_APP_WAYLAND_UNSUPPORTED: &str = "linux-app-wayland-unsupported";
pub const LINUX_APP_WAYLAND_FOREGROUND_UNAVAILABLE: &str =
    "linux-app-wayland-foreground-unavailable";
pub const LINUX_APP_WAYLAND_IDLE_UNAVAILABLE: &str = "linux-app-wayland-idle-unavailable";
pub const LINUX_APP_PORTAL_UNAVAILABLE: &str = "linux-app-portal-unavailable";
pub const LINUX_APP_PORTAL_DENIED: &str = "linux-app-portal-denied";
pub const LINUX_APP_PORTAL_ERROR: &str = "linux-app-portal-error";
pub const LINUX_APP_NO_ATSPI_BUS: &str = "linux-app-no-atspi-bus";
pub const LINUX_APP_ACTION_UNSUPPORTED: &str = "linux-app-action-unsupported";
pub const LINUX_APP_CAPTURE_FAILED: &str = "linux-app-capture-failed";
pub const LINUX_APP_UNSUPPORTED_METHOD: &str = "linux-app-unsupported-method";
