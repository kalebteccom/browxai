//! Wayland xdg-desktop-portal backend for `browxai-desktop-helper` (RFC 0016 section 7.2, D21).
//!
//! Uses `org.freedesktop.portal.RemoteDesktop` (+ `ScreenCast.SelectSources` on
//! the same session for window stream coordinate binding) for pointer, keyboard,
//! text, and scroll input, `org.freedesktop.portal.Screenshot` (`interactive: true`)
//! for user-consented capture, and `org.gnome.Mutter.IdleMonitor` /
//! `org.freedesktop.ScreenSaver` for human-first idle detection (G8).
//!
//! Security invariants:
//! - Never uses `uinput` or elevated privileges (D21).
//! - Always passes `persist_mode = 0` (never persists portal consent across
//!   sessions, never stores or replays a `restore_token`).
//! - Closes the portal session on `Drop` (`org.freedesktop.portal.Session.Close`).
//! - Fails closed when user denies consent (`linux-app-portal-denied`), when no
//!   idle monitor answers (`linux-app-wayland-idle-unavailable`), or when no
//!   ScreenCast stream is bound for absolute pointer events (`linux-app-portal-error`).
//!
//! Note: runtime behavior against a live GNOME/KDE Wayland compositor has not yet
//! been verified in CI (CI runs X11/Xvfb only).

use std::collections::HashMap;
use std::fs;
use std::io::Read;
use std::num::NonZeroUsize;
use std::path::{Component, Path, PathBuf};
#[cfg(test)]
use std::sync::mpsc;
use std::time::Duration;

use zbus::message::Type as MessageType;
use zbus::{MatchRule, OwnedObjectPath, OwnedVariant, Variant};

use browxai_desktop_core::{scroll_notches, HelperError, HelperResult};
use browxai_desktop_protocol::{
    DesktopCaptureResult, DesktopKeyChord, DesktopMouseButton, DesktopPointerEvent,
    DesktopPointerKind, NativePoint, DESKTOP_KEY_INVALID, DESKTOP_POINT_NOT_IN_TARGET,
    LINUX_APP_CAPTURE_FAILED, LINUX_APP_PORTAL_DENIED, LINUX_APP_PORTAL_ERROR,
    LINUX_APP_PORTAL_UNAVAILABLE, LINUX_APP_WAYLAND_IDLE_UNAVAILABLE,
};

use crate::bus::{is_timeout, Connection, MessageIterator};
use crate::capture::{validate_and_encode_png_bytes, MAX_CAPTURE_BYTES};
use crate::keysym::{char_to_keysym, chord_keysym, modifier_keysym};

const PORTAL_BUS: &str = "org.freedesktop.portal.Desktop";
const PORTAL_PATH: &str = "/org/freedesktop/portal/desktop";
const IFACE_REMOTE_DESKTOP: &str = "org.freedesktop.portal.RemoteDesktop";
const IFACE_SCREENCAST: &str = "org.freedesktop.portal.ScreenCast";
const IFACE_SCREENSHOT: &str = "org.freedesktop.portal.Screenshot";
const IFACE_REQUEST: &str = "org.freedesktop.portal.Request";
const IFACE_SESSION: &str = "org.freedesktop.portal.Session";

const MUTTER_IDLE_BUS: &str = "org.gnome.Mutter.IdleMonitor";
const MUTTER_IDLE_PATH: &str = "/org/gnome/Mutter/IdleMonitor/Core";
const FDO_SCREENSAVER_BUS: &str = "org.freedesktop.ScreenSaver";
const FDO_SCREENSAVER_PATH: &str = "/org/freedesktop/ScreenSaver";

/// RemoteDesktop device bitmask constants (xdg-desktop-portal spec).
pub const PORTAL_DEVICE_KEYBOARD: u32 = 1;
pub const PORTAL_DEVICE_POINTER: u32 = 2;

/// ScreenCast source type bitmask (1 = MONITOR, 2 = WINDOW).
const PORTAL_SOURCE_MONITOR_OR_WINDOW: u32 = 1 | 2;

/// Explicit non-persistent portal consent mode: never cache consent across sessions.
pub const PORTAL_PERSIST_MODE_NONE: u32 = 0;

/// Linux evdev button codes accepted by `RemoteDesktop.NotifyPointerButton`.
pub const EVDEV_BTN_LEFT: i32 = 272;
pub const EVDEV_BTN_RIGHT: i32 = 273;
pub const EVDEV_BTN_MIDDLE: i32 = 274;

/// RemoteDesktop discrete scroll axes (0 = vertical, 1 = horizontal).
pub const PORTAL_AXIS_VERTICAL: u32 = 0;
pub const PORTAL_AXIS_HORIZONTAL: u32 = 1;

const PORTAL_SETUP_TIMEOUT: Duration = Duration::from_secs(10);
const PORTAL_CONSENT_TIMEOUT: Duration = Duration::from_secs(60);

/// Queue size of a portal `Response` subscription, which carries one signal.
const PORTAL_RESPONSE_QUEUE: NonZeroUsize = NonZeroUsize::new(4).unwrap();

/// Fills a portal token from the operating system's random source.
type Entropy = fn(&mut [u8; 16]) -> std::io::Result<()>;

fn os_entropy(buf: &mut [u8; 16]) -> std::io::Result<()> {
    fs::File::open("/dev/urandom")?.read_exact(buf)
}

/// Display server session detected from the helper environment.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LinuxSessionMode {
    X11,
    Wayland { has_xwayland: bool },
}

/// Detect X11 vs Wayland from `(DISPLAY, WAYLAND_DISPLAY, XDG_SESSION_TYPE)`.
pub fn detect_session_mode(
    display: Option<&str>,
    wayland_display: Option<&str>,
    xdg_session_type: Option<&str>,
) -> LinuxSessionMode {
    let has_display = display.is_some_and(|v| !v.trim().is_empty());
    let has_wayland_display = wayland_display.is_some_and(|v| !v.trim().is_empty());
    let is_wayland_type =
        xdg_session_type.is_some_and(|v| v.trim().eq_ignore_ascii_case("wayland"));
    if has_wayland_display || is_wayland_type {
        LinuxSessionMode::Wayland {
            has_xwayland: has_display,
        }
    } else {
        LinuxSessionMode::X11
    }
}

/// Detect the current process's session mode from environment variables.
pub fn current_session_mode() -> LinuxSessionMode {
    let display = std::env::var("DISPLAY").ok();
    let wayland = std::env::var("WAYLAND_DISPLAY").ok();
    let session_type = std::env::var("XDG_SESSION_TYPE").ok();
    detect_session_mode(
        display.as_deref(),
        wayland.as_deref(),
        session_type.as_deref(),
    )
}

/// PipeWire stream metadata returned by `RemoteDesktop.Start` when a
/// `ScreenCast` source is attached to the session.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PortalStream {
    pub node_id: u32,
    pub width: Option<u32>,
    pub height: Option<u32>,
}

/// Active, non-persistent RemoteDesktop portal session bound to one helper lifetime.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PortalSession {
    pub session_handle: String,
    pub devices: u32,
    pub persist_mode: u32,
    pub stream: Option<PortalStream>,
}

/// Transport seam isolating D-Bus portal calls for unit testing without a live compositor.
pub trait PortalTransport {
    fn create_remote_desktop_session(&self, persist_mode: u32) -> HelperResult<PortalSession>;
    fn close_session(&self, session_handle: &str);
    fn notify_pointer_motion_absolute(
        &self,
        session_handle: &str,
        stream_id: u32,
        x: f64,
        y: f64,
    ) -> HelperResult<()>;
    fn notify_pointer_button(
        &self,
        session_handle: &str,
        button: i32,
        pressed: bool,
    ) -> HelperResult<()>;
    fn notify_pointer_axis_discrete(
        &self,
        session_handle: &str,
        axis: u32,
        steps: i32,
    ) -> HelperResult<()>;
    fn notify_keyboard_keysym(
        &self,
        session_handle: &str,
        keysym: i32,
        pressed: bool,
    ) -> HelperResult<()>;
    fn screenshot_interactive(&self) -> HelperResult<String>;
    fn query_idle_ms(&self) -> HelperResult<u64>;
}

/// Stateful Wayland portal client that lazily negotiates one non-persistent
/// RemoteDesktop session per helper connection and closes it on `Drop`.
pub struct WaylandPortalClient<T: PortalTransport> {
    transport: T,
    session: Option<PortalSession>,
    /// The evdev buttons the session holds down.
    held: Vec<i32>,
}

impl<T: PortalTransport> WaylandPortalClient<T> {
    pub fn new(transport: T) -> Self {
        Self {
            transport,
            session: None,
            held: Vec::new(),
        }
    }

    /// Close any open portal session cleanly when shutting down, its buttons released.
    pub fn close(&mut self) {
        if let Some(session) = self.session.take() {
            for button in std::mem::take(&mut self.held) {
                let _ =
                    self.transport
                        .notify_pointer_button(&session.session_handle, button, false);
            }
            self.transport.close_session(&session.session_handle);
        }
    }

    /// Lazily negotiate one non-persistent RemoteDesktop session for this helper
    /// connection. Returns `Ok(true)` when a new session was just negotiated
    /// (meaning the OS consent dialog may have blocked and shifted focus), or
    /// `Ok(false)` when reusing the already-open session.
    pub fn ensure_session(&mut self) -> HelperResult<bool> {
        if self.session.is_some() {
            return Ok(false);
        }
        let created = self
            .transport
            .create_remote_desktop_session(PORTAL_PERSIST_MODE_NONE)?;
        if created.persist_mode != PORTAL_PERSIST_MODE_NONE {
            self.transport.close_session(&created.session_handle);
            return Err(HelperError::refused(
                LINUX_APP_PORTAL_ERROR,
                "portal session returned unexpected non-zero persist_mode; refusing.",
            ));
        }
        if created.devices == 0 {
            self.transport.close_session(&created.session_handle);
            return Err(HelperError::refused(
                LINUX_APP_PORTAL_DENIED,
                "RemoteDesktop portal session granted no input devices; refusing.",
            ));
        }
        self.session = Some(created);
        Ok(true)
    }

    fn active_session(&mut self) -> HelperResult<PortalSession> {
        let _ = self.ensure_session()?;
        Ok(self.session.as_ref().unwrap().clone())
    }

    pub fn human_idle_ms(&self) -> HelperResult<u64> {
        self.transport.query_idle_ms()
    }

    /// Dispatch a pointer event through the RemoteDesktop portal.
    /// Note: `NotifyPointerMotionAbsolute` uses ScreenCast stream-local
    /// coordinates, which align with AT-SPI2 screen coordinates for a
    /// full-monitor stream (multi-monitor / single-window stream alignment is
    /// still unverified on a live Wayland compositor).
    pub fn send_pointer(&mut self, event: &DesktopPointerEvent) -> HelperResult<()> {
        let session = self.active_session()?;
        if (session.devices & PORTAL_DEVICE_POINTER) == 0 {
            return Err(HelperError::refused(
                LINUX_APP_PORTAL_DENIED,
                "RemoteDesktop portal session did not grant pointer access.",
            ));
        }
        let stream = session.stream.as_ref().ok_or_else(|| {
            HelperError::refused(
                LINUX_APP_PORTAL_ERROR,
                "RemoteDesktop portal session has no ScreenCast stream for absolute pointer targeting; refusing blind pointer input.",
            )
        })?;
        validate_stream_point(event.at, stream)?;
        self.transport.notify_pointer_motion_absolute(
            &session.session_handle,
            stream.node_id,
            event.at.x,
            event.at.y,
        )?;
        let button = evdev_button(event.button);
        let sent = match event.kind {
            DesktopPointerKind::Move => return Ok(()),
            DesktopPointerKind::Down => {
                let press =
                    self.transport
                        .notify_pointer_button(&session.session_handle, button, true);
                if press.is_err() {
                    // The caller hears that nothing is held, so make that so.
                    let _ = self.transport.notify_pointer_button(
                        &session.session_handle,
                        button,
                        false,
                    );
                }
                press
            }
            DesktopPointerKind::Up => {
                self.transport
                    .notify_pointer_button(&session.session_handle, button, false)
            }
            DesktopPointerKind::Click => self.tap_button(&session, button),
            DesktopPointerKind::DoubleClick => {
                let first = self.tap_button(&session, button);
                first.and_then(|()| self.tap_button(&session, button))
            }
        };
        if sent.is_ok() {
            self.held.retain(|held| *held != button);
            if event.kind == DesktopPointerKind::Down {
                self.held.push(button);
            }
        }
        sent
    }

    /// Release `button` where the pointer is. A closed session has released it already.
    pub fn release_button(&mut self, button: DesktopMouseButton) -> HelperResult<()> {
        let button = evdev_button(button);
        if let Some(session) = self.session.as_ref() {
            self.transport
                .notify_pointer_button(&session.session_handle, button, false)?;
        }
        self.held.retain(|held| *held != button);
        Ok(())
    }

    /// Press and release. The release goes out even when the press reports an error: a portal
    /// that did not answer in time may still apply the press.
    fn tap_button(&self, session: &PortalSession, button: i32) -> HelperResult<()> {
        let press = self
            .transport
            .notify_pointer_button(&session.session_handle, button, true);
        let release = self
            .transport
            .notify_pointer_button(&session.session_handle, button, false);
        press.and(release)
    }

    /// `tap_button` for a key.
    fn tap_keysym(&self, session: &PortalSession, keysym: i32) -> HelperResult<()> {
        let press = self
            .transport
            .notify_keyboard_keysym(&session.session_handle, keysym, true);
        let release = self
            .transport
            .notify_keyboard_keysym(&session.session_handle, keysym, false);
        press.and(release)
    }

    pub fn send_keys(&mut self, chord: &DesktopKeyChord) -> HelperResult<()> {
        let key_sym = chord_keysym(chord).ok_or_else(|| {
            HelperError::refused(
                DESKTOP_KEY_INVALID,
                format!("unknown Wayland keysym for key {:?}.", chord.key),
            )
        })?;
        let key_i32 = i32::try_from(key_sym).map_err(|_| {
            HelperError::refused(
                DESKTOP_KEY_INVALID,
                format!("keysym out of i32 range for key {:?}.", chord.key),
            )
        })?;
        let mut mod_syms = Vec::with_capacity(chord.modifiers.len());
        for &m in &chord.modifiers {
            let sym = i32::try_from(modifier_keysym(m)).map_err(|_| {
                HelperError::refused(DESKTOP_KEY_INVALID, "modifier keysym out of range.")
            })?;
            if !mod_syms.contains(&sym) {
                mod_syms.push(sym);
            }
        }

        let session = self.active_session()?;
        if (session.devices & PORTAL_DEVICE_KEYBOARD) == 0 {
            return Err(HelperError::refused(
                LINUX_APP_PORTAL_DENIED,
                "RemoteDesktop portal session did not grant keyboard access.",
            ));
        }

        // Every attempted press gets a release, the one that failed included.
        let mut attempted = 0;
        let mut result = Ok(());
        for &m in &mod_syms {
            attempted += 1;
            result = self
                .transport
                .notify_keyboard_keysym(&session.session_handle, m, true);
            if result.is_err() {
                break;
            }
        }
        if result.is_ok() {
            result = self.tap_keysym(&session, key_i32);
        }
        for &m in mod_syms[..attempted].iter().rev() {
            let _ = self
                .transport
                .notify_keyboard_keysym(&session.session_handle, m, false);
        }
        result
    }

    /// Type `chunk`. Returns how many UTF-16 code units went out, and the error when
    /// not all did. A character without a keysym refuses before the first one is typed.
    pub fn send_text_chunk(&mut self, chunk: &str) -> (usize, HelperResult<()>) {
        let mut typed = 0usize;
        let result = self.type_chars(chunk, &mut typed);
        (typed, result)
    }

    fn type_chars(&mut self, chunk: &str, typed: &mut usize) -> HelperResult<()> {
        let session = self.active_session()?;
        if (session.devices & PORTAL_DEVICE_KEYBOARD) == 0 {
            return Err(HelperError::refused(
                LINUX_APP_PORTAL_DENIED,
                "RemoteDesktop portal session did not grant keyboard access.",
            ));
        }
        let mut keys = Vec::with_capacity(chunk.len());
        for ch in chunk.chars() {
            let sym = char_to_keysym(ch).ok_or_else(|| {
                HelperError::refused(
                    DESKTOP_KEY_INVALID,
                    format!(
                        "character U+{:04X} cannot be mapped to a keysym.",
                        ch as u32
                    ),
                )
            })?;
            let sym_i32 = i32::try_from(sym).map_err(|_| {
                HelperError::refused(DESKTOP_KEY_INVALID, "character keysym out of i32 range.")
            })?;
            keys.push((sym_i32, ch.len_utf16()));
        }
        for (sym, units) in keys {
            self.tap_keysym(&session, sym)?;
            *typed += units;
        }
        Ok(())
    }

    pub fn send_scroll(&mut self, at: NativePoint, dx: f64, dy: f64) -> HelperResult<()> {
        let session = self.active_session()?;
        if (session.devices & PORTAL_DEVICE_POINTER) == 0 {
            return Err(HelperError::refused(
                LINUX_APP_PORTAL_DENIED,
                "RemoteDesktop portal session did not grant pointer access.",
            ));
        }
        let stream = session.stream.as_ref().ok_or_else(|| {
            HelperError::refused(
                LINUX_APP_PORTAL_ERROR,
                "RemoteDesktop portal session has no ScreenCast stream for scroll targeting.",
            )
        })?;
        validate_stream_point(at, stream)?;
        self.transport.notify_pointer_motion_absolute(
            &session.session_handle,
            stream.node_id,
            at.x,
            at.y,
        )?;
        let v_steps = scroll_notches(dy);
        if v_steps != 0 {
            self.transport.notify_pointer_axis_discrete(
                &session.session_handle,
                PORTAL_AXIS_VERTICAL,
                v_steps,
            )?;
        }
        let h_steps = scroll_notches(dx);
        if h_steps != 0 {
            self.transport.notify_pointer_axis_discrete(
                &session.session_handle,
                PORTAL_AXIS_HORIZONTAL,
                h_steps,
            )?;
        }
        Ok(())
    }

    pub fn capture_window_png(&self) -> HelperResult<DesktopCaptureResult> {
        let uri = self.transport.screenshot_interactive()?;
        let path = parse_local_file_uri(&uri)?;
        let bytes = read_safe_portal_file(&path)?;
        validate_and_encode_png_bytes(&bytes)
    }
}

impl<T: PortalTransport> Drop for WaylandPortalClient<T> {
    fn drop(&mut self) {
        self.close();
    }
}

pub fn evdev_button(button: DesktopMouseButton) -> i32 {
    match button {
        DesktopMouseButton::Left => EVDEV_BTN_LEFT,
        DesktopMouseButton::Right => EVDEV_BTN_RIGHT,
        DesktopMouseButton::Middle => EVDEV_BTN_MIDDLE,
    }
}

fn validate_stream_point(point: NativePoint, stream: &PortalStream) -> HelperResult<()> {
    if !point.x.is_finite() || !point.y.is_finite() || point.x < 0.0 || point.y < 0.0 {
        return Err(HelperError::refused(
            DESKTOP_POINT_NOT_IN_TARGET,
            "pointer coordinates are negative or non-finite.",
        ));
    }
    if let (Some(w), Some(h)) = (stream.width, stream.height) {
        if point.x >= f64::from(w) || point.y >= f64::from(h) {
            return Err(HelperError::refused(
                DESKTOP_POINT_NOT_IN_TARGET,
                format!(
                    "pointer point ({:.1}, {:.1}) lies outside portal stream bounds ({w}x{h}).",
                    point.x, point.y
                ),
            ));
        }
    }
    Ok(())
}

/// Derive the expected XDG portal Request object path per freedesktop.org spec:
/// `/org/freedesktop/portal/desktop/request/<sender_clean>/<handle_token>`.
pub fn portal_request_path(unique_name: &str, handle_token: &str) -> HelperResult<String> {
    let trimmed = unique_name.trim().trim_start_matches(':');
    if trimmed.is_empty() || handle_token.is_empty() {
        return Err(HelperError::refused(
            LINUX_APP_PORTAL_ERROR,
            "cannot build xdg-desktop-portal request path without bus unique name and token.",
        ));
    }
    let sender = trimmed.replace('.', "_");
    Ok(format!(
        "/org/freedesktop/portal/desktop/request/{sender}/{handle_token}"
    ))
}

/// Parse a `file://` URI returned by `org.freedesktop.portal.Screenshot`,
/// percent-decoding cleanly and rejecting non-local schemes or path traversal.
pub fn parse_local_file_uri(uri: &str) -> HelperResult<PathBuf> {
    let raw = uri
        .strip_prefix("file://localhost/")
        .map(|rest| format!("/{rest}"))
        .or_else(|| uri.strip_prefix("file:///").map(|rest| format!("/{rest}")))
        .ok_or_else(|| {
            HelperError::refused(
                LINUX_APP_CAPTURE_FAILED,
                format!("Screenshot portal returned unsupported URI scheme: {uri:?}."),
            )
        })?;
    let decoded = percent_decode_utf8(&raw)?;
    let path = PathBuf::from(&decoded);
    if !path.is_absolute()
        || path
            .components()
            .any(|c| matches!(c, Component::ParentDir | Component::CurDir))
    {
        return Err(HelperError::refused(
            LINUX_APP_CAPTURE_FAILED,
            format!("Screenshot portal returned unsafe file path: {decoded:?}."),
        ));
    }
    if is_pseudo_fs_path(&path) {
        return Err(HelperError::refused(
            LINUX_APP_CAPTURE_FAILED,
            format!("Screenshot portal returned disallowed pseudo-filesystem path: {decoded:?}."),
        ));
    }
    Ok(path)
}

fn is_pseudo_fs_path(path: &Path) -> bool {
    matches!(
        path.components().nth(1),
        Some(Component::Normal(top)) if top == "proc" || top == "sys" || top == "dev"
    )
}

fn percent_decode_utf8(input: &str) -> HelperResult<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return Err(HelperError::refused(
                    LINUX_APP_CAPTURE_FAILED,
                    "malformed percent-encoding in Screenshot portal URI.",
                ));
            }
            let hi = hex_nibble(bytes[i + 1]);
            let lo = hex_nibble(bytes[i + 2]);
            match (hi, lo) {
                (Some(h), Some(l)) => {
                    let b = (h << 4) | l;
                    if b == 0 {
                        return Err(HelperError::refused(
                            LINUX_APP_CAPTURE_FAILED,
                            "NUL byte in Screenshot portal URI.",
                        ));
                    }
                    out.push(b);
                    i += 3;
                }
                _ => {
                    return Err(HelperError::refused(
                        LINUX_APP_CAPTURE_FAILED,
                        "invalid hex escape in Screenshot portal URI.",
                    ));
                }
            }
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|_| {
        HelperError::refused(
            LINUX_APP_CAPTURE_FAILED,
            "non-UTF-8 path in Screenshot portal URI.",
        )
    })
}

fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn read_safe_portal_file(path: &Path) -> HelperResult<Vec<u8>> {
    read_safe_portal_file_with_limit(path, MAX_CAPTURE_BYTES)
}

fn read_safe_portal_file_with_limit(path: &Path, max_bytes: usize) -> HelperResult<Vec<u8>> {
    let lmeta = fs::symlink_metadata(path).map_err(|e| {
        HelperError::refused(
            LINUX_APP_CAPTURE_FAILED,
            format!(
                "cannot stat Screenshot portal output {}: {e}",
                path.display()
            ),
        )
    })?;
    if lmeta.file_type().is_symlink() || !lmeta.is_file() {
        return Err(HelperError::refused(
            LINUX_APP_CAPTURE_FAILED,
            format!(
                "Screenshot portal output {} must be a regular file, not a symlink.",
                path.display()
            ),
        ));
    }
    let mut open_opts = fs::OpenOptions::new();
    open_opts.read(true);
    #[cfg(target_os = "linux")]
    {
        use std::os::unix::fs::OpenOptionsExt;
        // Linux fcntl.h flags (avoiding adding `libc` to backend-linux/Cargo.toml).
        const O_NONBLOCK: i32 = 0x800;
        #[cfg(any(target_arch = "aarch64", target_arch = "arm"))]
        const O_NOFOLLOW: i32 = 0x8000;
        #[cfg(not(any(target_arch = "aarch64", target_arch = "arm")))]
        const O_NOFOLLOW: i32 = 0x20000;
        open_opts.custom_flags(O_NOFOLLOW | O_NONBLOCK);
    }
    let file = open_opts.open(path).map_err(|e| {
        HelperError::refused(
            LINUX_APP_CAPTURE_FAILED,
            format!(
                "cannot open Screenshot portal output {}: {e}",
                path.display()
            ),
        )
    })?;
    let fmeta = file.metadata().map_err(|e| {
        HelperError::refused(
            LINUX_APP_CAPTURE_FAILED,
            format!(
                "cannot fstat Screenshot portal output {}: {e}",
                path.display()
            ),
        )
    })?;
    if !fmeta.is_file() {
        return Err(HelperError::refused(
            LINUX_APP_CAPTURE_FAILED,
            format!(
                "Screenshot portal output {} is not a regular file after open.",
                path.display()
            ),
        ));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if (lmeta.dev(), lmeta.ino()) != (fmeta.dev(), fmeta.ino()) {
            return Err(HelperError::refused(
                LINUX_APP_CAPTURE_FAILED,
                "Screenshot portal output changed identity between stat and open; refusing.",
            ));
        }
    }
    #[cfg(target_os = "linux")]
    {
        use std::os::unix::fs::MetadataExt;
        let self_meta = fs::metadata("/proc/self").map_err(|e| {
            HelperError::refused(
                LINUX_APP_CAPTURE_FAILED,
                format!("cannot verify process UID against /proc/self: {e}"),
            )
        })?;
        if fmeta.uid() != self_meta.uid() {
            return Err(HelperError::refused(
                LINUX_APP_CAPTURE_FAILED,
                "Screenshot portal output is owned by another user.",
            ));
        }
    }
    if fmeta.len() > max_bytes as u64 {
        return Err(HelperError::refused(
            LINUX_APP_CAPTURE_FAILED,
            format!(
                "Screenshot portal output ({} bytes) exceeds {} byte ceiling.",
                fmeta.len(),
                max_bytes
            ),
        ));
    }
    let mut buf = Vec::new();
    file.take((max_bytes as u64).saturating_add(1))
        .read_to_end(&mut buf)
        .map_err(|e| {
            HelperError::refused(
                LINUX_APP_CAPTURE_FAILED,
                format!("cannot read Screenshot portal output: {e}"),
            )
        })?;
    if buf.len() > max_bytes {
        return Err(HelperError::refused(
            LINUX_APP_CAPTURE_FAILED,
            format!("Screenshot portal output exceeded {max_bytes} byte ceiling while reading."),
        ));
    }
    Ok(buf)
}

/// Concrete D-Bus session-bus implementation of `PortalTransport` reusing the
/// helper's blocking `zbus` client (`crate::bus`).
pub struct ZbusPortalTransport {
    conn: Connection,
    entropy: Entropy,
}

impl ZbusPortalTransport {
    pub fn connect() -> HelperResult<Self> {
        let conn = Connection::session().map_err(|err| {
            HelperError::refused(
                LINUX_APP_PORTAL_UNAVAILABLE,
                format!("cannot connect to D-Bus session bus for Wayland portals: {err}"),
            )
        })?;
        Ok(Self {
            conn,
            entropy: os_entropy,
        })
    }

    /// An unguessable D-Bus object path element: the portal derives the Request and
    /// Session paths from it.
    fn next_token(&self, prefix: &str) -> HelperResult<String> {
        let mut bytes = [0u8; 16];
        (self.entropy)(&mut bytes).map_err(|err| {
            HelperError::refused(
                LINUX_APP_PORTAL_UNAVAILABLE,
                format!("cannot read randomness for a portal request token: {err}"),
            )
        })?;
        Ok(format!(
            "browxai_{prefix}_{:032x}",
            u128::from_ne_bytes(bytes)
        ))
    }

    fn request_call(
        &self,
        interface: &str,
        method: &str,
        handle_token: &str,
        timeout: Duration,
        send: impl FnOnce(&Connection) -> zbus::Result<zbus::Message>,
    ) -> HelperResult<HashMap<String, OwnedVariant>> {
        let unique = self.conn.unique_name().map(str::to_string).ok_or_else(|| {
            HelperError::refused(
                LINUX_APP_PORTAL_UNAVAILABLE,
                "D-Bus session connection has no unique name.",
            )
        })?;
        let req_path = portal_request_path(&unique, handle_token)?;
        let rule = MatchRule::builder()
            .msg_type(MessageType::Signal)
            .sender(PORTAL_BUS)
            .interface(IFACE_REQUEST)
            .member("Response")
            .path(req_path.as_str())
            .build()
            .map_err(|e| {
                HelperError::refused(
                    LINUX_APP_PORTAL_ERROR,
                    format!("failed to build portal signal match rule: {e}"),
                )
            })?;

        // Subscribe BEFORE calling the portal method to avoid missing fast responses.
        let mut iter = MessageIterator::for_match_rule(rule, &self.conn, PORTAL_RESPONSE_QUEUE)
            .map_err(|e| {
                HelperError::refused(
                    LINUX_APP_PORTAL_UNAVAILABLE,
                    format!("failed to subscribe to portal Response signal: {e}"),
                )
            })?;

        let reply = send(&self.conn).map_err(|err| {
            HelperError::refused(
                LINUX_APP_PORTAL_UNAVAILABLE,
                format!("{interface}.{method} failed (is xdg-desktop-portal running?): {err}"),
            )
        })?;
        let returned_path: OwnedObjectPath = reply.body().deserialize().map_err(|e| {
            HelperError::refused(
                LINUX_APP_PORTAL_ERROR,
                format!("{interface}.{method} returned invalid Request path: {e}"),
            )
        })?;
        if returned_path.as_str() != req_path {
            let _ = self.conn.call_method(
                Some(PORTAL_BUS),
                returned_path.as_str(),
                Some(IFACE_REQUEST),
                "Close",
                &(),
            );
            return Err(HelperError::refused(
                LINUX_APP_PORTAL_ERROR,
                format!(
                    "{interface}.{method} returned unexpected Request path {:?} (expected {:?}); refusing.",
                    returned_path.as_str(),
                    req_path
                ),
            ));
        }

        let signal_msg = match iter.next_within(timeout) {
            Ok(Some(msg)) => msg,
            Ok(None) => {
                return Err(HelperError::refused(
                    LINUX_APP_PORTAL_ERROR,
                    format!("D-Bus stream closed awaiting {interface}.{method} response."),
                ));
            }
            Err(err) if is_timeout(&err) => {
                // Dropping `iter` releases the match-rule subscription and
                // connection reference immediately without leaking a waiter thread.
                drop(iter);
                let _ = self.conn.call_method(
                    Some(PORTAL_BUS),
                    returned_path.as_str(),
                    Some(IFACE_REQUEST),
                    "Close",
                    &(),
                );
                return Err(HelperError::refused(
                    LINUX_APP_PORTAL_ERROR,
                    format!(
                        "timed out after {} s awaiting {interface}.{method} portal response.",
                        timeout.as_secs()
                    ),
                ));
            }
            Err(err) => {
                return Err(HelperError::refused(
                    LINUX_APP_PORTAL_ERROR,
                    format!("D-Bus error awaiting {interface}.{method} response: {err}"),
                ));
            }
        };

        let (code, results): (u32, HashMap<String, OwnedVariant>) =
            signal_msg.body().deserialize().map_err(|e| {
                HelperError::refused(
                    LINUX_APP_PORTAL_ERROR,
                    format!("invalid {interface}.{method} Response payload: {e}"),
                )
            })?;
        match code {
            0 => Ok(results),
            1 => Err(HelperError::refused(
                LINUX_APP_PORTAL_DENIED,
                format!(
                    "user cancelled or denied xdg-desktop-portal {interface}.{method} consent."
                ),
            )),
            other => Err(HelperError::refused(
                LINUX_APP_PORTAL_ERROR,
                format!(
                    "xdg-desktop-portal {interface}.{method} failed with response code {other}."
                ),
            )),
        }
    }
}

impl PortalTransport for ZbusPortalTransport {
    fn create_remote_desktop_session(&self, persist_mode: u32) -> HelperResult<PortalSession> {
        let create_token = self.next_token("rd_create")?;
        let session_token = self.next_token("rd_sess")?;
        let mut create_opts: HashMap<&str, Variant<'_>> = HashMap::new();
        create_opts.insert("handle_token", Variant::from(create_token.as_str()));
        create_opts.insert(
            "session_handle_token",
            Variant::from(session_token.as_str()),
        );
        let create_res = self.request_call(
            IFACE_REMOTE_DESKTOP,
            "CreateSession",
            &create_token,
            PORTAL_SETUP_TIMEOUT,
            |conn| {
                conn.call_method(
                    Some(PORTAL_BUS),
                    PORTAL_PATH,
                    Some(IFACE_REMOTE_DESKTOP),
                    "CreateSession",
                    &(create_opts,),
                )
            },
        )?;
        let session_handle = create_res
            .get("session_handle")
            .and_then(|v| String::try_from(v.clone()).ok())
            .ok_or_else(|| {
                HelperError::refused(
                    LINUX_APP_PORTAL_ERROR,
                    "RemoteDesktop.CreateSession response omitted session_handle.",
                )
            })?;
        let session_path = OwnedObjectPath::try_from(session_handle.as_str()).map_err(|e| {
            HelperError::refused(
                LINUX_APP_PORTAL_ERROR,
                format!("invalid RemoteDesktop session_handle {session_handle:?}: {e}"),
            )
        })?;

        let select_token = self.next_token("rd_dev")?;
        let mut dev_opts: HashMap<&str, Variant<'_>> = HashMap::new();
        dev_opts.insert("handle_token", Variant::from(select_token.as_str()));
        dev_opts.insert(
            "types",
            Variant::from(PORTAL_DEVICE_KEYBOARD | PORTAL_DEVICE_POINTER),
        );
        dev_opts.insert("persist_mode", Variant::from(persist_mode));
        if let Err(err) = self.request_call(
            IFACE_REMOTE_DESKTOP,
            "SelectDevices",
            &select_token,
            PORTAL_SETUP_TIMEOUT,
            |conn| {
                conn.call_method(
                    Some(PORTAL_BUS),
                    PORTAL_PATH,
                    Some(IFACE_REMOTE_DESKTOP),
                    "SelectDevices",
                    &(&session_path, dev_opts),
                )
            },
        ) {
            self.close_session(&session_handle);
            return Err(err);
        }

        // Attach a ScreenCast window/monitor source to the same session so
        // RemoteDesktop.Start provides a stream node_id for absolute pointer events.
        let src_token = self.next_token("sc_src")?;
        let mut src_opts: HashMap<&str, Variant<'_>> = HashMap::new();
        src_opts.insert("handle_token", Variant::from(src_token.as_str()));
        src_opts.insert("types", Variant::from(PORTAL_SOURCE_MONITOR_OR_WINDOW));
        src_opts.insert("multiple", Variant::from(false));
        src_opts.insert("persist_mode", Variant::from(persist_mode));
        if let Err(err) = self.request_call(
            IFACE_SCREENCAST,
            "SelectSources",
            &src_token,
            PORTAL_SETUP_TIMEOUT,
            |conn| {
                conn.call_method(
                    Some(PORTAL_BUS),
                    PORTAL_PATH,
                    Some(IFACE_SCREENCAST),
                    "SelectSources",
                    &(&session_path, src_opts),
                )
            },
        ) {
            self.close_session(&session_handle);
            return Err(err);
        }

        let start_token = self.next_token("rd_start")?;
        let mut start_opts: HashMap<&str, Variant<'_>> = HashMap::new();
        start_opts.insert("handle_token", Variant::from(start_token.as_str()));
        let start_res = match self.request_call(
            IFACE_REMOTE_DESKTOP,
            "Start",
            &start_token,
            PORTAL_CONSENT_TIMEOUT,
            |conn| {
                conn.call_method(
                    Some(PORTAL_BUS),
                    PORTAL_PATH,
                    Some(IFACE_REMOTE_DESKTOP),
                    "Start",
                    &(&session_path, "", start_opts),
                )
            },
        ) {
            Ok(res) => res,
            Err(err) => {
                self.close_session(&session_handle);
                return Err(err);
            }
        };

        let granted_persist_mode = match start_res.get("persist_mode") {
            None => PORTAL_PERSIST_MODE_NONE,
            Some(v) => match u32::try_from(v) {
                Ok(mode) => mode,
                Err(_) => {
                    self.close_session(&session_handle);
                    return Err(HelperError::refused(
                        LINUX_APP_PORTAL_ERROR,
                        "RemoteDesktop.Start returned invalid persist_mode type; refusing.",
                    ));
                }
            },
        };
        let has_restore_token = match start_res.get("restore_token") {
            None => false,
            Some(v) => String::try_from(v.clone()).map_or(true, |t| !t.is_empty()),
        };
        if granted_persist_mode != PORTAL_PERSIST_MODE_NONE || has_restore_token {
            self.close_session(&session_handle);
            return Err(HelperError::refused(
                LINUX_APP_PORTAL_ERROR,
                "RemoteDesktop.Start returned unexpected persistent consent or restore_token; refusing.",
            ));
        }

        let devices = start_res
            .get("devices")
            .and_then(|v| u32::try_from(v).ok())
            .unwrap_or(0);
        let stream = parse_first_stream(&start_res);

        Ok(PortalSession {
            session_handle,
            devices,
            persist_mode: granted_persist_mode,
            stream,
        })
    }

    fn close_session(&self, session_handle: &str) {
        let _ = self.conn.call_method(
            Some(PORTAL_BUS),
            session_handle,
            Some(IFACE_SESSION),
            "Close",
            &(),
        );
    }

    fn notify_pointer_motion_absolute(
        &self,
        session_handle: &str,
        stream_id: u32,
        x: f64,
        y: f64,
    ) -> HelperResult<()> {
        let session_path = OwnedObjectPath::try_from(session_handle).map_err(|e| {
            HelperError::refused(LINUX_APP_PORTAL_ERROR, format!("invalid session path: {e}"))
        })?;
        let opts: HashMap<&str, Variant<'_>> = HashMap::new();
        self.conn
            .call_method(
                Some(PORTAL_BUS),
                PORTAL_PATH,
                Some(IFACE_REMOTE_DESKTOP),
                "NotifyPointerMotionAbsolute",
                &(&session_path, opts, stream_id, x, y),
            )
            .map_err(|e| {
                HelperError::refused(
                    LINUX_APP_PORTAL_ERROR,
                    format!("NotifyPointerMotionAbsolute failed: {e}"),
                )
            })?;
        Ok(())
    }

    fn notify_pointer_button(
        &self,
        session_handle: &str,
        button: i32,
        pressed: bool,
    ) -> HelperResult<()> {
        let session_path = OwnedObjectPath::try_from(session_handle).map_err(|e| {
            HelperError::refused(LINUX_APP_PORTAL_ERROR, format!("invalid session path: {e}"))
        })?;
        let opts: HashMap<&str, Variant<'_>> = HashMap::new();
        let state: u32 = if pressed { 1 } else { 0 };
        self.conn
            .call_method(
                Some(PORTAL_BUS),
                PORTAL_PATH,
                Some(IFACE_REMOTE_DESKTOP),
                "NotifyPointerButton",
                &(&session_path, opts, button, state),
            )
            .map_err(|e| {
                HelperError::refused(
                    LINUX_APP_PORTAL_ERROR,
                    format!("NotifyPointerButton failed: {e}"),
                )
            })?;
        Ok(())
    }

    fn notify_pointer_axis_discrete(
        &self,
        session_handle: &str,
        axis: u32,
        steps: i32,
    ) -> HelperResult<()> {
        let session_path = OwnedObjectPath::try_from(session_handle).map_err(|e| {
            HelperError::refused(LINUX_APP_PORTAL_ERROR, format!("invalid session path: {e}"))
        })?;
        let opts: HashMap<&str, Variant<'_>> = HashMap::new();
        self.conn
            .call_method(
                Some(PORTAL_BUS),
                PORTAL_PATH,
                Some(IFACE_REMOTE_DESKTOP),
                "NotifyPointerAxisDiscrete",
                &(&session_path, opts, axis, steps),
            )
            .map_err(|e| {
                HelperError::refused(
                    LINUX_APP_PORTAL_ERROR,
                    format!("NotifyPointerAxisDiscrete failed: {e}"),
                )
            })?;
        Ok(())
    }

    fn notify_keyboard_keysym(
        &self,
        session_handle: &str,
        keysym: i32,
        pressed: bool,
    ) -> HelperResult<()> {
        let session_path = OwnedObjectPath::try_from(session_handle).map_err(|e| {
            HelperError::refused(LINUX_APP_PORTAL_ERROR, format!("invalid session path: {e}"))
        })?;
        let opts: HashMap<&str, Variant<'_>> = HashMap::new();
        let state: u32 = if pressed { 1 } else { 0 };
        self.conn
            .call_method(
                Some(PORTAL_BUS),
                PORTAL_PATH,
                Some(IFACE_REMOTE_DESKTOP),
                "NotifyKeyboardKeysym",
                &(&session_path, opts, keysym, state),
            )
            .map_err(|e| {
                HelperError::refused(
                    LINUX_APP_PORTAL_ERROR,
                    format!("NotifyKeyboardKeysym failed: {e}"),
                )
            })?;
        Ok(())
    }

    fn screenshot_interactive(&self) -> HelperResult<String> {
        let token = self.next_token("shot")?;
        let mut opts: HashMap<&str, Variant<'_>> = HashMap::new();
        opts.insert("handle_token", Variant::from(token.as_str()));
        opts.insert("interactive", Variant::from(true));
        let res = self.request_call(
            IFACE_SCREENSHOT,
            "Screenshot",
            &token,
            PORTAL_CONSENT_TIMEOUT,
            |conn| {
                conn.call_method(
                    Some(PORTAL_BUS),
                    PORTAL_PATH,
                    Some(IFACE_SCREENSHOT),
                    "Screenshot",
                    &("", opts),
                )
            },
        )?;
        res.get("uri")
            .and_then(|v| String::try_from(v.clone()).ok())
            .ok_or_else(|| {
                HelperError::refused(
                    LINUX_APP_CAPTURE_FAILED,
                    "Screenshot portal response omitted image URI.",
                )
            })
    }

    fn query_idle_ms(&self) -> HelperResult<u64> {
        // 1. GNOME Shell / Mutter exposes idle time in milliseconds.
        match self.conn.call_method(
            Some(MUTTER_IDLE_BUS),
            MUTTER_IDLE_PATH,
            Some(MUTTER_IDLE_BUS),
            "GetIdletime",
            &(),
        ) {
            Ok(reply) => {
                let ms = reply.body().deserialize::<u64>().map_err(|err| {
                    HelperError::refused(
                        LINUX_APP_WAYLAND_IDLE_UNAVAILABLE,
                        format!(
                            "Mutter GetIdletime returned an undecodable body ({err}); refusing input (G8)."
                        ),
                    )
                })?;
                if ms == u64::MAX {
                    return Err(HelperError::refused(
                        LINUX_APP_WAYLAND_IDLE_UNAVAILABLE,
                        "Mutter GetIdletime reported unavailable idle sentinel; refusing input (G8).",
                    ));
                }
                return Ok(ms);
            }
            // A monitor that does not answer is not an absent one.
            Err(err) if is_timeout(&err) => {
                return Err(HelperError::refused(
                    LINUX_APP_WAYLAND_IDLE_UNAVAILABLE,
                    "the idle monitor did not answer in time; refusing input (G8).",
                ));
            }
            Err(_) => {}
        }
        // 2. KDE Plasma / freedesktop ScreenSaver fallback (milliseconds on KWin).
        if let Ok(reply) = self.conn.call_method(
            Some(FDO_SCREENSAVER_BUS),
            FDO_SCREENSAVER_PATH,
            Some(FDO_SCREENSAVER_BUS),
            "GetSessionIdleTime",
            &(),
        ) {
            if let Ok(ms) = reply.body().deserialize::<u32>() {
                if ms != u32::MAX {
                    return Ok(u64::from(ms));
                }
            }
        }
        Err(HelperError::refused(
            LINUX_APP_WAYLAND_IDLE_UNAVAILABLE,
            "Wayland session exposes no D-Bus idle monitor (org.gnome.Mutter.IdleMonitor or org.freedesktop.ScreenSaver); refusing input to preserve human-first fence (G8).",
        ))
    }
}

fn parse_first_stream(results: &HashMap<String, OwnedVariant>) -> Option<PortalStream> {
    let raw = results.get("streams")?;
    let streams = Vec::<(u32, HashMap<String, OwnedVariant>)>::try_from(raw.clone()).ok()?;
    let (node_id, props) = streams.into_iter().next()?;
    let size = props
        .get("size")
        .and_then(|v| <(i32, i32)>::try_from(v.clone()).ok())
        .and_then(|(w, h)| Some((u32::try_from(w).ok()?, u32::try_from(h).ok()?)));
    Some(PortalStream {
        node_id,
        width: size.map(|(w, _)| w),
        height: size.map(|(_, h)| h),
    })
}

#[cfg(test)]
#[path = "wayland_bus_tests.rs"]
mod bus_tests;

#[cfg(test)]
mod tests {
    use std::cell::RefCell;

    use base64::Engine;
    use browxai_desktop_protocol::{DesktopModifier, DESKTOP_STOPPED_BY_OPERATOR};

    use super::*;
    use crate::capture::encode_x11_zpixmap_png;
    use crate::portal_slot::PortalSlot;

    #[derive(Debug, PartialEq)]
    enum Op {
        CreateSession(u32),
        CloseSession(String),
        MoveAbs(u32, i32, i32),
        Button(i32, bool),
        Axis(u32, i32),
        Keysym(i32, bool),
        Screenshot,
    }

    struct MockPortal {
        ops: RefCell<Vec<Op>>,
        session_result: RefCell<Option<HelperResult<PortalSession>>>,
        screenshot_result: RefCell<Option<HelperResult<String>>>,
        idle_result: RefCell<HelperResult<u64>>,
        /// The keysym or button whose press reports an error after it was sent.
        failing_press: Option<i32>,
    }

    impl MockPortal {
        fn with_session(session: HelperResult<PortalSession>) -> Self {
            Self {
                ops: RefCell::new(Vec::new()),
                session_result: RefCell::new(Some(session)),
                screenshot_result: RefCell::new(None),
                idle_result: RefCell::new(Ok(5_000)),
                failing_press: None,
            }
        }

        fn press_result(&self, code: i32, pressed: bool) -> HelperResult<()> {
            if pressed && self.failing_press == Some(code) {
                return Err(HelperError::refused(LINUX_APP_PORTAL_ERROR, "no reply"));
            }
            Ok(())
        }

        fn default_ok() -> Self {
            Self::with_session(Ok(PortalSession {
                session_handle: "/org/freedesktop/portal/desktop/session/1_1/browxai".into(),
                devices: PORTAL_DEVICE_KEYBOARD | PORTAL_DEVICE_POINTER,
                persist_mode: PORTAL_PERSIST_MODE_NONE,
                stream: Some(PortalStream {
                    node_id: 42,
                    width: Some(1280),
                    height: Some(800),
                }),
            }))
        }
    }

    impl PortalTransport for MockPortal {
        fn create_remote_desktop_session(&self, persist_mode: u32) -> HelperResult<PortalSession> {
            self.ops.borrow_mut().push(Op::CreateSession(persist_mode));
            self.session_result
                .borrow_mut()
                .take()
                .unwrap_or_else(|| Err(HelperError::refused(LINUX_APP_PORTAL_DENIED, "denied")))
        }

        fn close_session(&self, session_handle: &str) {
            self.ops
                .borrow_mut()
                .push(Op::CloseSession(session_handle.to_string()));
        }

        fn notify_pointer_motion_absolute(
            &self,
            _session_handle: &str,
            stream_id: u32,
            x: f64,
            y: f64,
        ) -> HelperResult<()> {
            self.ops
                .borrow_mut()
                .push(Op::MoveAbs(stream_id, x as i32, y as i32));
            Ok(())
        }

        fn notify_pointer_button(
            &self,
            _session_handle: &str,
            button: i32,
            pressed: bool,
        ) -> HelperResult<()> {
            self.ops.borrow_mut().push(Op::Button(button, pressed));
            self.press_result(button, pressed)
        }

        fn notify_pointer_axis_discrete(
            &self,
            _session_handle: &str,
            axis: u32,
            steps: i32,
        ) -> HelperResult<()> {
            self.ops.borrow_mut().push(Op::Axis(axis, steps));
            Ok(())
        }

        fn notify_keyboard_keysym(
            &self,
            _session_handle: &str,
            keysym: i32,
            pressed: bool,
        ) -> HelperResult<()> {
            self.ops.borrow_mut().push(Op::Keysym(keysym, pressed));
            self.press_result(keysym, pressed)
        }

        fn screenshot_interactive(&self) -> HelperResult<String> {
            self.ops.borrow_mut().push(Op::Screenshot);
            self.screenshot_result
                .borrow_mut()
                .take()
                .unwrap_or_else(|| Err(HelperError::refused(LINUX_APP_PORTAL_DENIED, "cancelled")))
        }

        fn query_idle_ms(&self) -> HelperResult<u64> {
            self.idle_result.borrow().clone()
        }
    }

    fn session_ops(slot: &PortalSlot<MockPortal>) -> Vec<&'static str> {
        let guard = slot.client.lock().unwrap();
        let ops = guard.as_ref().unwrap().transport.ops.borrow();
        ops.iter()
            .map(|op| match op {
                Op::CreateSession(_) => "create",
                Op::CloseSession(_) => "close",
                _ => "input",
            })
            .collect()
    }

    #[test]
    fn stop_closes_the_session_of_a_call_in_flight() {
        let slot = PortalSlot::new();
        // Stop arrives while the consent call holds the client.
        let created = slot.with_input(
            || Ok(MockPortal::default_ok()),
            |client| {
                let created = client.ensure_session();
                slot.set_stopped(true);
                created
            },
        );
        assert!(created.unwrap());
        assert_eq!(session_ops(&slot), ["create", "close"]);

        // And while an input call uses a session that was already open.
        let slot = PortalSlot::new();
        slot.with_input(|| Ok(MockPortal::default_ok()), |c| c.ensure_session())
            .unwrap();
        slot.with_input(
            || unreachable!("the client is connected"),
            |client| {
                slot.set_stopped(true);
                client.send_text_chunk("a").1
            },
        )
        .unwrap();
        assert_eq!(session_ops(&slot), ["create", "input", "input", "close"]);
    }

    #[test]
    fn stop_closes_an_idle_session_and_no_input_opens_another() {
        let slot = PortalSlot::new();
        slot.with_input(|| Ok(MockPortal::default_ok()), |c| c.ensure_session())
            .unwrap();
        slot.set_stopped(true);
        assert_eq!(session_ops(&slot), ["create", "close"]);
        let err = slot
            .with_input(
                || unreachable!("the client is connected"),
                |client| client.send_text_chunk("a").1,
            )
            .unwrap_err();
        assert_eq!(err.code, DESKTOP_STOPPED_BY_OPERATOR);
        assert_eq!(session_ops(&slot), ["create", "close"]);
    }

    #[test]
    fn stop_closes_the_session_of_a_client_whose_call_panicked() {
        let slot = PortalSlot::new();
        slot.with_input(|| Ok(MockPortal::default_ok()), |c| c.ensure_session())
            .unwrap();
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            slot.with_input(
                || unreachable!("the client is connected"),
                |_| -> HelperResult<()> {
                    slot.set_stopped(true);
                    panic!("the call fails");
                },
            )
        }));
        let Err(poisoned) = slot.client.lock() else {
            panic!("the lock is poisoned");
        };
        let guard = poisoned.into_inner();
        let ops = guard.as_ref().unwrap().transport.ops.borrow();
        assert!(matches!(ops.last(), Some(Op::CloseSession(_))));
    }

    #[test]
    fn a_press_that_reports_an_error_is_still_released() {
        let button = evdev_button(DesktopMouseButton::Left);
        for kind in [
            DesktopPointerKind::Down,
            DesktopPointerKind::Click,
            DesktopPointerKind::DoubleClick,
        ] {
            let mut mock = MockPortal::default_ok();
            mock.failing_press = Some(button);
            let mut client = WaylandPortalClient::new(mock);
            let event = DesktopPointerEvent {
                kind,
                at: NativePoint { x: 5.0, y: 5.0 },
                button: DesktopMouseButton::Left,
            };
            assert!(client.send_pointer(&event).is_err());
            let ops = client.transport.ops.borrow();
            assert_eq!(
                ops[ops.len() - 2..],
                [Op::Button(button, true), Op::Button(button, false)]
            );
        }

        let control = i32::try_from(modifier_keysym(DesktopModifier::Control)).unwrap();
        let shift = i32::try_from(modifier_keysym(DesktopModifier::Shift)).unwrap();
        let mut mock = MockPortal::default_ok();
        mock.failing_press = Some(shift);
        let mut client = WaylandPortalClient::new(mock);
        let chord = DesktopKeyChord {
            key: "a".into(),
            modifiers: vec![DesktopModifier::Control, DesktopModifier::Shift],
        };
        assert!(client.send_keys(&chord).is_err());
        assert_eq!(
            client.transport.ops.borrow()[1..],
            [
                Op::Keysym(control, true),
                Op::Keysym(shift, true),
                Op::Keysym(shift, false),
                Op::Keysym(control, false),
            ]
        );
    }

    #[test]
    fn detects_x11_xwayland_and_pure_wayland_sessions() {
        assert_eq!(
            detect_session_mode(Some(":99"), None, Some("x11")),
            LinuxSessionMode::X11
        );
        assert_eq!(
            detect_session_mode(Some(":0"), Some("wayland-0"), Some("wayland")),
            LinuxSessionMode::Wayland { has_xwayland: true }
        );
        assert_eq!(
            detect_session_mode(None, Some("wayland-0"), None),
            LinuxSessionMode::Wayland {
                has_xwayland: false
            }
        );
        assert_eq!(
            detect_session_mode(None, None, Some("Wayland")),
            LinuxSessionMode::Wayland {
                has_xwayland: false
            }
        );
    }

    #[test]
    fn derives_portal_request_path_and_validates_file_uris() {
        assert_eq!(
            portal_request_path(":1.42", "browxai_1_1").unwrap(),
            "/org/freedesktop/portal/desktop/request/1_42/browxai_1_1"
        );
        assert_eq!(
            parse_local_file_uri("file:///tmp/my%20shot.png").unwrap(),
            PathBuf::from("/tmp/my shot.png")
        );
        assert_eq!(
            parse_local_file_uri("https://example.com/a.png")
                .unwrap_err()
                .code,
            LINUX_APP_CAPTURE_FAILED
        );
        assert_eq!(
            parse_local_file_uri("file:///tmp/../etc/passwd")
                .unwrap_err()
                .code,
            LINUX_APP_CAPTURE_FAILED
        );
        for blocked in [
            "file:///proc/self/mem",
            "file:///sys/kernel/notes",
            "file:///dev/zero",
            "file:///proc",
            "file:///sys",
            "file:///dev",
        ] {
            assert_eq!(
                parse_local_file_uri(blocked).unwrap_err().code,
                LINUX_APP_CAPTURE_FAILED,
                "{blocked}"
            );
        }
        assert_eq!(
            parse_local_file_uri("file:///tmp/proc-notes.png").unwrap(),
            PathBuf::from("/tmp/proc-notes.png")
        );
    }

    #[test]
    fn keyboard_chord_deduplicates_modifiers() {
        let mut client = WaylandPortalClient::new(MockPortal::default_ok());
        client
            .send_keys(&DesktopKeyChord {
                key: "a".into(),
                modifiers: vec![
                    DesktopModifier::Control,
                    DesktopModifier::Shift,
                    DesktopModifier::Control,
                    DesktopModifier::Shift,
                ],
            })
            .unwrap();
        let ops = client.transport.ops.borrow();
        assert_eq!(
            &ops[1..],
            &[
                Op::Keysym(0xFFE3, true),
                Op::Keysym(0xFFE1, true),
                Op::Keysym(b'a' as i32, true),
                Op::Keysym(b'a' as i32, false),
                Op::Keysym(0xFFE1, false),
                Op::Keysym(0xFFE3, false),
            ]
        );
    }

    #[test]
    fn pointer_click_uses_non_persistent_session_and_closes_on_drop() {
        let mock = MockPortal::default_ok();
        let mut client = WaylandPortalClient::new(mock);
        client
            .send_pointer(&DesktopPointerEvent {
                kind: DesktopPointerKind::Click,
                at: NativePoint { x: 100.0, y: 200.0 },
                button: DesktopMouseButton::Left,
            })
            .unwrap();
        // Second call reuses the same in-process session without prompting again.
        client
            .send_pointer(&DesktopPointerEvent {
                kind: DesktopPointerKind::Up,
                at: NativePoint { x: 100.0, y: 200.0 },
                button: DesktopMouseButton::Right,
            })
            .unwrap();
        client.close();
        let ops = client.transport.ops.borrow();
        assert_eq!(ops[0], Op::CreateSession(PORTAL_PERSIST_MODE_NONE));
        assert_eq!(ops[1], Op::MoveAbs(42, 100, 200));
        assert_eq!(ops[2], Op::Button(EVDEV_BTN_LEFT, true));
        assert_eq!(ops[3], Op::Button(EVDEV_BTN_LEFT, false));
        assert_eq!(ops[4], Op::MoveAbs(42, 100, 200));
        assert_eq!(ops[5], Op::Button(EVDEV_BTN_RIGHT, false));
        assert!(matches!(ops.last(), Some(Op::CloseSession(_))));
    }

    #[test]
    fn portal_denial_fails_closed_and_does_not_cache_session() {
        let mock = MockPortal::with_session(Err(HelperError::refused(
            LINUX_APP_PORTAL_DENIED,
            "user cancelled",
        )));
        let mut client = WaylandPortalClient::new(mock);
        let err = client
            .send_keys(&DesktopKeyChord {
                key: "Enter".into(),
                modifiers: vec![],
            })
            .unwrap_err();
        assert_eq!(err.code, LINUX_APP_PORTAL_DENIED);
        assert!(client.session.is_none());
    }

    #[test]
    fn pointer_refuses_when_stream_missing_or_out_of_bounds() {
        let no_stream = MockPortal::with_session(Ok(PortalSession {
            session_handle: "/s/1".into(),
            devices: PORTAL_DEVICE_POINTER,
            persist_mode: PORTAL_PERSIST_MODE_NONE,
            stream: None,
        }));
        let mut c1 = WaylandPortalClient::new(no_stream);
        assert_eq!(
            c1.send_pointer(&DesktopPointerEvent {
                kind: DesktopPointerKind::Click,
                at: NativePoint { x: 10.0, y: 10.0 },
                button: DesktopMouseButton::Left,
            })
            .unwrap_err()
            .code,
            LINUX_APP_PORTAL_ERROR
        );

        let mut c2 = WaylandPortalClient::new(MockPortal::default_ok());
        assert_eq!(
            c2.send_pointer(&DesktopPointerEvent {
                kind: DesktopPointerKind::Click,
                at: NativePoint { x: 9999.0, y: 10.0 },
                button: DesktopMouseButton::Left,
            })
            .unwrap_err()
            .code,
            DESKTOP_POINT_NOT_IN_TARGET
        );
    }

    #[test]
    fn keyboard_chord_presses_and_releases_modifiers_in_reverse_order() {
        let mut client = WaylandPortalClient::new(MockPortal::default_ok());
        client
            .send_keys(&DesktopKeyChord {
                key: "a".into(),
                modifiers: vec![DesktopModifier::Control, DesktopModifier::Shift],
            })
            .unwrap();
        let ops = client.transport.ops.borrow();
        assert_eq!(
            &ops[1..],
            &[
                Op::Keysym(0xFFE3, true),
                Op::Keysym(0xFFE1, true),
                Op::Keysym(b'a' as i32, true),
                Op::Keysym(b'a' as i32, false),
                Op::Keysym(0xFFE1, false),
                Op::Keysym(0xFFE3, false),
            ]
        );
    }

    #[test]
    fn text_chunk_and_scroll_dispatch_through_portal() {
        let mut client = WaylandPortalClient::new(MockPortal::default_ok());
        let (typed, result) = client.send_text_chunk("hi");
        result.unwrap();
        assert_eq!(typed, 2);
        client
            .send_scroll(NativePoint { x: 50.0, y: 60.0 }, 0.0, 240.0)
            .unwrap();
        let ops = client.transport.ops.borrow();
        assert!(ops.contains(&Op::Keysym(b'h' as i32, true)));
        assert!(ops.contains(&Op::Keysym(b'i' as i32, false)));
        assert!(ops.contains(&Op::MoveAbs(42, 50, 60)));
        assert!(ops.contains(&Op::Axis(PORTAL_AXIS_VERTICAL, 2)));
    }

    #[test]
    fn a_text_chunk_reports_what_was_typed_before_an_error() {
        // U+0001 has no keysym: nothing of the chunk is typed.
        let mut client = WaylandPortalClient::new(MockPortal::default_ok());
        let (typed, result) = client.send_text_chunk("ab\u{1}");
        assert_eq!(result.unwrap_err().code, DESKTOP_KEY_INVALID);
        assert_eq!(typed, 0);
        assert_eq!(client.transport.ops.borrow().len(), 1);

        let mut mock = MockPortal::default_ok();
        mock.failing_press = Some(i32::from(b'b'));
        let mut client = WaylandPortalClient::new(mock);
        let (typed, result) = client.send_text_chunk("\u{1F600}b");
        assert_eq!(result.unwrap_err().code, LINUX_APP_PORTAL_ERROR);
        assert_eq!(typed, 2);
    }

    #[test]
    fn idle_monitor_absence_fails_closed() {
        let mock = MockPortal::default_ok();
        *mock.idle_result.borrow_mut() = Err(HelperError::refused(
            LINUX_APP_WAYLAND_IDLE_UNAVAILABLE,
            "no idle monitor",
        ));
        let client = WaylandPortalClient::new(mock);
        assert_eq!(
            client.human_idle_ms().unwrap_err().code,
            LINUX_APP_WAYLAND_IDLE_UNAVAILABLE
        );
    }

    #[test]
    fn screenshot_validates_portal_png_file_and_rejects_denial() {
        let bgrx = [0u8, 0, 255, 0, 255, 0, 0, 0];
        let encoded = encode_x11_zpixmap_png(&bgrx, 2, 1, 24).unwrap();
        let raw = base64::engine::general_purpose::STANDARD
            .decode(&encoded.png_base64)
            .unwrap();
        let tmp =
            std::env::temp_dir().join(format!("browxai-wayland-shot-{}.png", std::process::id()));
        fs::write(&tmp, &raw).unwrap();

        let mock = MockPortal::default_ok();
        *mock.screenshot_result.borrow_mut() = Some(Ok(format!("file://{}", tmp.display())));
        let client = WaylandPortalClient::new(mock);
        let cap = client.capture_window_png().unwrap();
        let _ = fs::remove_file(&tmp);
        assert_eq!(cap.width, 2);
        assert_eq!(cap.height, 1);

        let denied = WaylandPortalClient::new(MockPortal::default_ok());
        assert_eq!(
            denied.capture_window_png().unwrap_err().code,
            LINUX_APP_PORTAL_DENIED
        );
    }

    #[test]
    fn ensure_session_reports_new_vs_reused_and_rejects_zero_devices() {
        let mut ok_client = WaylandPortalClient::new(MockPortal::default_ok());
        assert!(ok_client.ensure_session().unwrap());
        assert!(!ok_client.ensure_session().unwrap());

        let zero_dev = MockPortal::with_session(Ok(PortalSession {
            session_handle: "/s/zero".into(),
            devices: 0,
            persist_mode: PORTAL_PERSIST_MODE_NONE,
            stream: None,
        }));
        let mut bad_client = WaylandPortalClient::new(zero_dev);
        let err = bad_client.ensure_session().unwrap_err();
        assert_eq!(err.code, LINUX_APP_PORTAL_DENIED);
        assert!(bad_client.session.is_none());
        let ops = bad_client.transport.ops.borrow();
        assert!(ops.contains(&Op::CloseSession("/s/zero".into())));
    }

    #[test]
    fn read_safe_portal_file_enforces_size_limit_and_rejects_symlinks() {
        let dir = std::env::temp_dir();
        let pid = std::process::id();
        let big = dir.join(format!("browxai-wayland-big-{pid}.bin"));
        fs::write(&big, vec![0x42u8; 32]).unwrap();
        assert_eq!(
            read_safe_portal_file_with_limit(&big, 16).unwrap_err().code,
            LINUX_APP_CAPTURE_FAILED
        );
        assert_eq!(
            read_safe_portal_file_with_limit(&big, 32).unwrap().len(),
            32
        );

        #[cfg(unix)]
        {
            let link = dir.join(format!("browxai-wayland-link-{pid}.bin"));
            let _ = fs::remove_file(&link);
            std::os::unix::fs::symlink(&big, &link).unwrap();
            assert_eq!(
                read_safe_portal_file_with_limit(&link, 64)
                    .unwrap_err()
                    .code,
                LINUX_APP_CAPTURE_FAILED
            );
            let _ = fs::remove_file(&link);
        }

        let _ = fs::remove_file(&big);
    }
}
