//! Linux X11 + AT-SPI2 backend for `browxai-desktop-helper` (RFC 0016 section 7).
//!
//! Combines AT-SPI2 over D-Bus (apps, tree, find, Action.DoAction, EditableText)
//! with X11 / XTest (windows, frontmost, hitTest, screensaver idle, ZPixmap PNG
//! capture, pointer, keys, chunked text, scroll). Every synthetic input call
//! enforces the foreground fence (G5), hit test (G7), and human-first pause (G8)
//! inside the helper immediately before posting the XTest event.

pub mod atspi;
pub mod capture;
pub mod keysym;
pub mod proc;
pub mod x11;

use std::sync::Mutex;

use browxai_desktop_core::fence::HUMAN_IDLE_ENV;
use browxai_desktop_core::{
    check_foreground, check_hit_test, check_human_first, parse_human_idle_env, split_text_chunks,
    DesktopBackend, HelperError, HelperResult, TEXT_CHUNK_SIZE,
};
use browxai_desktop_protocol::{
    DesktopApp, DesktopCaptureResult, DesktopElementAction, DesktopElementPath, DesktopForeground,
    DesktopHello, DesktopHit, DesktopInputTarget, DesktopKeyChord, DesktopMatch,
    DesktopPermissions, DesktopPlatform, DesktopPointerEvent, DesktopQuery, DesktopTree,
    DesktopTreeBudget, DesktopWindow, NativePoint, TextResult, DESKTOP_PROTOCOL_VERSION,
    LINUX_APP_UNSUPPORTED_METHOD, LINUX_APP_WAYLAND_UNSUPPORTED,
};

use crate::atspi::AtSpiClient;
use crate::proc::os_version;
use crate::x11::X11Client;

pub struct LinuxBackend {
    x11: Mutex<Option<X11Client>>,
    atspi: Mutex<Option<AtSpiClient>>,
    human_idle_pause_ms: u64,
}

impl Default for LinuxBackend {
    fn default() -> Self {
        Self::new()
    }
}

impl LinuxBackend {
    pub fn new() -> Self {
        let pause_ms = parse_human_idle_env(std::env::var(HUMAN_IDLE_ENV).ok().as_deref());
        Self {
            x11: Mutex::new(None),
            atspi: Mutex::new(None),
            human_idle_pause_ms: pause_ms,
        }
    }

    fn with_x11<T>(&self, f: impl FnOnce(&X11Client) -> HelperResult<T>) -> HelperResult<T> {
        let mut guard = self.x11.lock().expect("x11 mutex poisoned");
        if guard.is_none() {
            if is_pure_wayland_env() {
                return Err(HelperError::refused(
                    LINUX_APP_WAYLAND_UNSUPPORTED,
                    "Wayland session with no X11 DISPLAY is not supported yet; run under X11 or Xwayland.",
                ));
            }
            *guard = Some(X11Client::connect()?);
        }
        f(guard.as_ref().unwrap())
    }

    fn with_atspi<T>(&self, f: impl FnOnce(&AtSpiClient) -> HelperResult<T>) -> HelperResult<T> {
        let mut guard = self.atspi.lock().expect("atspi mutex poisoned");
        if guard.is_none() {
            *guard = Some(AtSpiClient::connect()?);
        }
        f(guard.as_ref().unwrap())
    }

    fn enforce_human_and_foreground(&self, target: &DesktopInputTarget) -> HelperResult<()> {
        let idle = self.human_idle_ms()?;
        check_human_first(idle, self.human_idle_pause_ms)?;
        let fg = self.frontmost()?;
        check_foreground(target, &fg)?;
        Ok(())
    }
}

fn is_pure_wayland_env() -> bool {
    let has_display = std::env::var("DISPLAY")
        .ok()
        .is_some_and(|v| !v.trim().is_empty());
    let wayland = std::env::var("WAYLAND_DISPLAY")
        .ok()
        .is_some_and(|v| !v.trim().is_empty())
        || std::env::var("XDG_SESSION_TYPE")
            .ok()
            .is_some_and(|v| v.eq_ignore_ascii_case("wayland"));
    !has_display && wayland
}

impl DesktopBackend for LinuxBackend {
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
            platform: DesktopPlatform::Linux,
            os_version: os_version(),
            permissions: DesktopPermissions::NOT_APPLICABLE,
            stopped: false,
        })
    }

    fn apps(&self) -> HelperResult<Vec<DesktopApp>> {
        let frontmost_pid = self
            .with_x11(|x| x.frontmost())
            .map(|fg| fg.pid)
            .unwrap_or(0);
        self.with_atspi(|a| a.apps(frontmost_pid))
    }

    fn launch(&self, _identity: &str) -> HelperResult<DesktopApp> {
        Err(HelperError::refused(
            LINUX_APP_UNSUPPORTED_METHOD,
            "launch is not supported by the Linux X11 helper in this build; start the target app first.",
        ))
    }

    fn quit(&self, _identity: &str) -> HelperResult<()> {
        Err(HelperError::refused(
            LINUX_APP_UNSUPPORTED_METHOD,
            "quit is not supported by the Linux X11 helper in this build.",
        ))
    }

    fn windows(&self, pid: u32) -> HelperResult<Vec<DesktopWindow>> {
        self.with_x11(|x| x.windows_for_pid(pid))
    }

    fn focus_window(&self, _window_id: &str) -> HelperResult<()> {
        Err(HelperError::refused(
            LINUX_APP_UNSUPPORTED_METHOD,
            "focusWindow is not supported by the Linux X11 helper in this build.",
        ))
    }

    fn tree(
        &self,
        pid: u32,
        window_id: &str,
        budget: &DesktopTreeBudget,
    ) -> HelperResult<DesktopTree> {
        let wins = self
            .with_x11(|x| x.windows_for_pid(pid))
            .unwrap_or_default();
        self.with_atspi(|a| a.tree(pid, window_id, budget, &wins))
    }

    fn find(&self, query: &DesktopQuery) -> HelperResult<Vec<DesktopMatch>> {
        let wins = self
            .with_x11(|x| x.windows_for_pid(query.pid))
            .unwrap_or_default();
        self.with_atspi(|a| a.find(query, &wins))
    }

    fn act(&self, path: &DesktopElementPath, action: DesktopElementAction) -> HelperResult<()> {
        let target = DesktopInputTarget {
            pid: path.pid,
            window_id: path.window_id.clone(),
        };
        self.enforce_human_and_foreground(&target)?;
        let wins = self
            .with_x11(|x| x.windows_for_pid(path.pid))
            .unwrap_or_default();
        self.with_atspi(|a| a.act(path, action, &wins))
    }

    fn set_value(&self, path: &DesktopElementPath, text: &str) -> HelperResult<()> {
        let target = DesktopInputTarget {
            pid: path.pid,
            window_id: path.window_id.clone(),
        };
        self.enforce_human_and_foreground(&target)?;
        let wins = self
            .with_x11(|x| x.windows_for_pid(path.pid))
            .unwrap_or_default();
        self.with_atspi(|a| a.set_value(path, text, &wins))
    }

    fn pointer(
        &self,
        target: &DesktopInputTarget,
        event: &DesktopPointerEvent,
    ) -> HelperResult<()> {
        self.enforce_human_and_foreground(target)?;
        let hit = self.hit_test(event.at)?;
        check_hit_test(target, &hit)?;
        self.with_x11(|x| x.send_pointer(event))
    }

    fn keys(&self, target: &DesktopInputTarget, chord: &DesktopKeyChord) -> HelperResult<()> {
        self.enforce_human_and_foreground(target)?;
        self.with_x11(|x| x.send_keys(chord))
    }

    fn text(&self, target: &DesktopInputTarget, text: &str) -> HelperResult<TextResult> {
        let idle = self.human_idle_ms()?;
        check_human_first(idle, self.human_idle_pause_ms)?;
        let mut sent = 0usize;
        for chunk in split_text_chunks(text, TEXT_CHUNK_SIZE) {
            let fg = self.frontmost()?;
            if check_foreground(target, &fg).is_err() {
                if sent == 0 {
                    check_foreground(target, &fg)?;
                }
                return Err(HelperError::focus_moved(sent));
            }
            sent += self.with_x11(|x| x.send_text_chunk(chunk))?;
        }
        Ok(TextResult { sent })
    }

    fn scroll(
        &self,
        target: &DesktopInputTarget,
        at: NativePoint,
        dx: f64,
        dy: f64,
    ) -> HelperResult<()> {
        self.enforce_human_and_foreground(target)?;
        let hit = self.hit_test(at)?;
        check_hit_test(target, &hit)?;
        self.with_x11(|x| x.send_scroll(at, dx, dy))
    }

    fn frontmost(&self) -> HelperResult<DesktopForeground> {
        self.with_x11(|x| x.frontmost())
    }

    fn hit_test(&self, point: NativePoint) -> HelperResult<DesktopHit> {
        self.with_x11(|x| x.hit_test(point))
    }

    fn capture_window(&self, window_id: &str) -> HelperResult<DesktopCaptureResult> {
        self.with_x11(|x| x.capture_window(window_id))
    }

    fn human_idle_ms(&self) -> HelperResult<u64> {
        self.with_x11(|x| x.human_idle_ms())
    }
}
