//! Linux X11 + Wayland + AT-SPI2 backend for `browxai-desktop-helper` (RFC 0016 section 7).
//!
//! Combines AT-SPI2 over D-Bus (shared across X11 and Wayland: apps, tree, find,
//! `Action.DoAction`, `EditableText.SetTextContents`) with:
//! - X11 / XTest (`windows`, `frontmost`, `hitTest`, screensaver idle, ZPixmap PNG
//!   capture, pointer, keys, chunked text, scroll) on X11 sessions.
//! - `xdg-desktop-portal` (`RemoteDesktop` + `ScreenCast` stream binding,
//!   `Screenshot` interactive capture) and D-Bus idle monitors on Wayland sessions
//!   (RFC 0016 section 7.2, D21; runtime behavior unverified on a real Wayland
//!   compositor in CI).
//!
//! Every synthetic input call enforces the foreground fence (G5), hit test (G7),
//! human-first pause (G8), protected-surface fence (G9), secure-field check
//! (G10), and operator Stop state (G13) inside the helper immediately before
//! posting input.

pub mod atspi;
mod bus;
pub mod capture;
pub mod keysym;
pub mod proc;
pub mod wayland;
pub mod x11;

use std::sync::atomic::{AtomicBool, Ordering};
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
    DesktopTreeBudget, DesktopWindow, NativePoint, TextResult, DESKTOP_APP_HIGH_REACH,
    DESKTOP_PROTOCOL_VERSION, DESKTOP_STOPPED_BY_OPERATOR, LINUX_APP_NO_ACCESSIBILITY,
    LINUX_APP_NO_X11, LINUX_APP_PORTAL_ERROR, LINUX_APP_UNSUPPORTED_METHOD,
    LINUX_APP_WAYLAND_FOREGROUND_UNAVAILABLE,
};

use crate::atspi::AtSpiClient;
use crate::proc::{check_protected_pid, is_protected_linux_system_surface, os_version};
use crate::wayland::{
    current_session_mode, LinuxSessionMode, WaylandPortalClient, ZbusPortalTransport,
};
use crate::x11::X11Client;

pub struct LinuxBackend {
    session_mode: LinuxSessionMode,
    x11: Mutex<Option<X11Client>>,
    atspi: Mutex<Option<AtSpiClient>>,
    wayland: Mutex<Option<WaylandPortalClient<ZbusPortalTransport>>>,
    human_idle_pause_ms: u64,
    stopped: AtomicBool,
}

impl Default for LinuxBackend {
    fn default() -> Self {
        Self::new()
    }
}

impl LinuxBackend {
    pub fn new() -> Self {
        let pause_ms = parse_human_idle_env(std::env::var(HUMAN_IDLE_ENV).ok().as_deref());
        Self::with_mode(current_session_mode(), pause_ms)
    }

    pub fn with_mode(session_mode: LinuxSessionMode, human_idle_pause_ms: u64) -> Self {
        Self {
            session_mode,
            x11: Mutex::new(None),
            atspi: Mutex::new(None),
            wayland: Mutex::new(None),
            human_idle_pause_ms,
            stopped: AtomicBool::new(false),
        }
    }

    pub fn session_mode(&self) -> LinuxSessionMode {
        self.session_mode
    }

    /// Engage the operator Stop flag (G13), refusing further input on this helper.
    /// Uses `try_lock` so setting Stop never blocks behind an in-flight portal
    /// consent dialog; callers re-check `stopped` after waiting and close any
    /// newly created session immediately.
    pub fn set_stopped(&self, stopped: bool) {
        self.stopped.store(stopped, Ordering::Release);
        if stopped {
            if let Ok(mut guard) = self.wayland.try_lock() {
                if let Some(client) = guard.as_mut() {
                    client.close();
                }
            }
        }
    }

    fn ensure_not_stopped(&self) -> HelperResult<()> {
        if self.stopped.load(Ordering::Acquire) {
            return Err(HelperError::refused(
                DESKTOP_STOPPED_BY_OPERATOR,
                "operator stopped desktop helper input; restart the helper to resume.",
            ));
        }
        Ok(())
    }

    fn close_wayland_if_stopped(&self) -> HelperResult<()> {
        if self.stopped.load(Ordering::Acquire) {
            if let Ok(mut guard) = self.wayland.lock() {
                if let Some(client) = guard.as_mut() {
                    client.close();
                }
            }
            return Err(HelperError::refused(
                DESKTOP_STOPPED_BY_OPERATOR,
                "operator stopped desktop helper input; restart the helper to resume.",
            ));
        }
        Ok(())
    }

    fn is_wayland(&self) -> bool {
        matches!(self.session_mode, LinuxSessionMode::Wayland { .. })
    }

    fn with_x11<T>(&self, f: impl FnOnce(&X11Client) -> HelperResult<T>) -> HelperResult<T> {
        let mut guard = self.x11.lock().map_err(|_| {
            HelperError::refused(
                LINUX_APP_NO_X11,
                "X11 client mutex poisoned; restart the helper.",
            )
        })?;
        if guard.is_none() {
            *guard = Some(X11Client::connect()?);
        }
        let res = f(guard.as_ref().unwrap());
        if guard.as_ref().is_some_and(X11Client::is_broken) {
            *guard = None;
        }
        res
    }

    fn with_atspi<T>(&self, f: impl FnOnce(&AtSpiClient) -> HelperResult<T>) -> HelperResult<T> {
        let mut guard = self.atspi.lock().map_err(|_| {
            HelperError::refused(
                LINUX_APP_NO_ACCESSIBILITY,
                "AT-SPI2 client mutex poisoned; restart the helper.",
            )
        })?;
        if guard.is_none() {
            *guard = Some(AtSpiClient::connect()?);
        }
        let res = f(guard.as_ref().unwrap());
        if guard.as_ref().is_some_and(AtSpiClient::is_broken) {
            *guard = None;
        }
        res
    }

    fn with_wayland<T>(
        &self,
        f: impl FnOnce(&mut WaylandPortalClient<ZbusPortalTransport>) -> HelperResult<T>,
    ) -> HelperResult<T> {
        let mut guard = self.wayland.lock().map_err(|_| {
            HelperError::refused(
                LINUX_APP_PORTAL_ERROR,
                "Wayland portal client mutex poisoned; restart the helper.",
            )
        })?;
        if guard.is_none() {
            let transport = ZbusPortalTransport::connect()?;
            *guard = Some(WaylandPortalClient::new(transport));
        }
        f(guard.as_mut().unwrap())
    }

    fn windows_for_tree(&self, pid: u32) -> HelperResult<Vec<DesktopWindow>> {
        if self.is_wayland() {
            Ok(Vec::new())
        } else {
            self.with_x11(|x| x.windows_for_pid(pid))
        }
    }

    fn ensure_wayland_session(&self) -> HelperResult<bool> {
        self.ensure_not_stopped()?;
        let created = self.with_wayland(|w| w.ensure_session())?;
        self.close_wayland_if_stopped()?;
        Ok(created)
    }

    fn enforce_human_first(&self) -> HelperResult<()> {
        if self.human_idle_pause_ms == 0 {
            return Ok(());
        }
        let idle = self.human_idle_ms()?;
        check_human_first(idle, self.human_idle_pause_ms)
    }

    fn enforce_not_protected_surface(
        &self,
        target_pid: u32,
        fg: &DesktopForeground,
    ) -> HelperResult<()> {
        if target_pid == 0 {
            return Err(HelperError::refused(
                DESKTOP_APP_HIGH_REACH,
                "refusing input with invalid target pid 0 (G9).",
            ));
        }
        if fg
            .identity
            .as_deref()
            .is_some_and(is_protected_linux_system_surface)
            || is_protected_or_unreadable_pid(fg.pid)
            || is_protected_or_unreadable_pid(target_pid)
        {
            return Err(HelperError::refused(
                DESKTOP_APP_HIGH_REACH,
                "refusing input on a protected or unreadable Linux system or portal surface (G9).",
            ));
        }
        Ok(())
    }

    fn enforce_human_and_foreground(&self, target: &DesktopInputTarget) -> HelperResult<()> {
        self.ensure_not_stopped()?;
        self.enforce_human_first()?;
        let fg = self.frontmost()?;
        self.enforce_not_protected_surface(target.pid, &fg)?;
        check_foreground(target, &fg)?;
        Ok(())
    }

    /// Re-verify non-idle fences immediately after a newly negotiated Wayland
    /// portal session returns from its OS consent dialog (which can block up to
    /// 60s and shift focus). G8 human-idle is checked prior to opening the
    /// dialog so the operator's own Allow click does not trip an idle pause.
    fn recheck_post_consent_foreground(&self, target: &DesktopInputTarget) -> HelperResult<()> {
        self.ensure_not_stopped()?;
        let fg = self.frontmost()?;
        self.enforce_not_protected_surface(target.pid, &fg)?;
        check_foreground(target, &fg)?;
        Ok(())
    }

    fn enforce_not_secure_focus(&self, target: &DesktopInputTarget) -> HelperResult<()> {
        let wins = self.windows_for_tree(target.pid)?;
        let is_secure =
            self.with_atspi(|a| a.focused_node_is_secure(target.pid, &target.window_id, &wins))?;
        if is_secure {
            return Err(HelperError::secure_field());
        }
        Ok(())
    }
}

fn is_protected_or_unreadable_pid(pid: u32) -> bool {
    // Fail closed on every unreadable /proc/<pid>/exe error, including
    // NotFound (e.g. hidepid=1/2 or raced exit).
    check_protected_pid(pid).unwrap_or(true)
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
            stopped: self.stopped.load(Ordering::Acquire),
        })
    }

    fn apps(&self) -> HelperResult<Vec<DesktopApp>> {
        let frontmost_pid = match self.frontmost() {
            Ok(fg) => fg.pid,
            // Any other Wayland refusal, an unanswered application included, ends the list.
            Err(err)
                if self.is_wayland() && err.code != LINUX_APP_WAYLAND_FOREGROUND_UNAVAILABLE =>
            {
                return Err(err)
            }
            Err(_) => 0,
        };
        self.with_atspi(|a| a.apps(frontmost_pid))
    }

    fn launch(&self, _identity: &str) -> HelperResult<DesktopApp> {
        Err(HelperError::refused(
            LINUX_APP_UNSUPPORTED_METHOD,
            "launch is not supported by the Linux helper in this build; start the target app first.",
        ))
    }

    fn quit(&self, _identity: &str, _pid: Option<u32>) -> HelperResult<()> {
        Err(HelperError::refused(
            LINUX_APP_UNSUPPORTED_METHOD,
            "quit is not supported by the Linux helper in this build.",
        ))
    }

    fn windows(&self, pid: u32) -> HelperResult<Vec<DesktopWindow>> {
        if self.is_wayland() {
            self.with_atspi(|a| a.windows_for_pid(pid))
        } else {
            self.with_x11(|x| x.windows_for_pid(pid))
        }
    }

    fn focus_window(&self, _window_id: &str) -> HelperResult<()> {
        Err(HelperError::refused(
            LINUX_APP_UNSUPPORTED_METHOD,
            "focusWindow is not supported by the Linux helper in this build.",
        ))
    }

    fn tree(
        &self,
        pid: u32,
        window_id: &str,
        budget: &DesktopTreeBudget,
    ) -> HelperResult<DesktopTree> {
        let wins = self.windows_for_tree(pid)?;
        self.with_atspi(|a| a.tree(pid, window_id, budget, &wins))
    }

    fn find(&self, query: &DesktopQuery) -> HelperResult<Vec<DesktopMatch>> {
        let wins = if self.is_wayland() {
            self.with_atspi(|a| a.windows_for_pid(query.pid))?
        } else {
            self.with_x11(|x| x.windows_for_pid(query.pid))?
        };
        self.with_atspi(|a| a.find(query, &wins))
    }

    fn act(&self, path: &DesktopElementPath, action: DesktopElementAction) -> HelperResult<()> {
        let target = DesktopInputTarget {
            pid: path.pid,
            window_id: path.window_id.clone(),
        };
        self.enforce_human_and_foreground(&target)?;
        let wins = self.windows_for_tree(path.pid)?;
        self.with_atspi(|a| a.act(path, action, &wins))
    }

    fn set_value(&self, path: &DesktopElementPath, text: &str) -> HelperResult<()> {
        let target = DesktopInputTarget {
            pid: path.pid,
            window_id: path.window_id.clone(),
        };
        self.enforce_human_and_foreground(&target)?;
        let wins = self.windows_for_tree(path.pid)?;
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
        if self.is_wayland() {
            if self.ensure_wayland_session()? {
                self.recheck_post_consent_foreground(target)?;
                let hit = self.hit_test(event.at)?;
                check_hit_test(target, &hit)?;
            }
            self.with_wayland(|w| w.send_pointer(event))
        } else {
            self.with_x11(|x| x.send_pointer(event))
        }
    }

    fn keys(&self, target: &DesktopInputTarget, chord: &DesktopKeyChord) -> HelperResult<()> {
        self.enforce_human_and_foreground(target)?;
        self.enforce_not_secure_focus(target)?;
        if self.is_wayland() {
            if self.ensure_wayland_session()? {
                self.recheck_post_consent_foreground(target)?;
                self.enforce_not_secure_focus(target)?;
            }
            self.with_wayland(|w| w.send_keys(chord))
        } else {
            self.with_x11(|x| x.send_keys(chord))
        }
    }

    fn text(&self, target: &DesktopInputTarget, text: &str) -> HelperResult<TextResult> {
        self.enforce_human_and_foreground(target)?;
        self.enforce_not_secure_focus(target)?;
        if self.is_wayland() && !text.is_empty() {
            let _ = self.ensure_wayland_session()?;
        }
        let mut sent = 0usize;
        for chunk in split_text_chunks(text, TEXT_CHUNK_SIZE) {
            self.ensure_not_stopped()?;
            let fg = self.frontmost()?;
            self.enforce_not_protected_surface(target.pid, &fg)?;
            if check_foreground(target, &fg).is_err() {
                if sent == 0 {
                    check_foreground(target, &fg)?;
                }
                return Err(HelperError::focus_moved(sent));
            }
            self.enforce_not_secure_focus(target)?;
            sent += if self.is_wayland() {
                self.with_wayland(|w| w.send_text_chunk(chunk))?
            } else {
                self.with_x11(|x| x.send_text_chunk(chunk))?
            };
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
        if self.is_wayland() {
            if self.ensure_wayland_session()? {
                self.recheck_post_consent_foreground(target)?;
                let hit = self.hit_test(at)?;
                check_hit_test(target, &hit)?;
            }
            self.with_wayland(|w| w.send_scroll(at, dx, dy))
        } else {
            self.with_x11(|x| x.send_scroll(at, dx, dy))
        }
    }

    fn frontmost(&self) -> HelperResult<DesktopForeground> {
        if self.is_wayland() {
            self.with_atspi(|a| a.frontmost())
        } else {
            self.with_x11(|x| x.frontmost())
        }
    }

    fn hit_test(&self, point: NativePoint) -> HelperResult<DesktopHit> {
        if self.is_wayland() {
            self.with_atspi(|a| a.hit_test(point))
        } else {
            self.with_x11(|x| x.hit_test(point))
        }
    }

    fn capture_window(&self, window_id: &str) -> HelperResult<DesktopCaptureResult> {
        self.ensure_not_stopped()?;
        if self.is_wayland() {
            self.with_atspi(|a| a.verify_wayland_window_for_capture(window_id))?;
            self.ensure_not_stopped()?;
            let res = self.with_wayland(|w| w.capture_window_png());
            self.close_wayland_if_stopped()?;
            res
        } else {
            self.with_x11(|x| x.capture_window(window_id))
        }
    }

    fn human_idle_ms(&self) -> HelperResult<u64> {
        if self.is_wayland() {
            self.with_wayland(|w| w.human_idle_ms())
        } else {
            self.with_x11(|x| x.human_idle_ms())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use browxai_desktop_protocol::DesktopMouseButton;

    #[test]
    fn stopped_flag_refuses_input_and_reports_in_hello() {
        let backend = LinuxBackend::with_mode(
            LinuxSessionMode::Wayland {
                has_xwayland: false,
            },
            1500,
        );
        assert!(!backend.hello(DESKTOP_PROTOCOL_VERSION).unwrap().stopped);
        backend.set_stopped(true);
        assert!(backend.hello(DESKTOP_PROTOCOL_VERSION).unwrap().stopped);
        let err = backend
            .pointer(
                &DesktopInputTarget {
                    pid: 100,
                    window_id: "atspi:/win".into(),
                },
                &DesktopPointerEvent {
                    kind: browxai_desktop_protocol::DesktopPointerKind::Click,
                    at: NativePoint { x: 10.0, y: 10.0 },
                    button: DesktopMouseButton::Left,
                },
            )
            .unwrap_err();
        assert_eq!(err.code, DESKTOP_STOPPED_BY_OPERATOR);
        let cap_err = backend.capture_window("atspi:/win").unwrap_err();
        assert_eq!(cap_err.code, DESKTOP_STOPPED_BY_OPERATOR);
    }

    #[test]
    fn protected_surface_fence_refuses_high_reach_identities() {
        let backend = LinuxBackend::with_mode(
            LinuxSessionMode::Wayland {
                has_xwayland: false,
            },
            1500,
        );
        let self_pid = std::process::id();
        let fg = DesktopForeground {
            pid: self_pid,
            identity: Some("exe:/usr/bin/swaylock".into()),
            focused_window_id: Some("atspi:/lock".into()),
        };
        let err = backend
            .enforce_not_protected_surface(self_pid, &fg)
            .unwrap_err();
        assert_eq!(err.code, DESKTOP_APP_HIGH_REACH);

        let safe_fg = DesktopForeground {
            pid: self_pid,
            identity: Some("exe:/usr/bin/gedit".into()),
            focused_window_id: Some("atspi:/doc".into()),
        };
        let err = backend
            .enforce_not_protected_surface(0, &safe_fg)
            .unwrap_err();
        assert_eq!(err.code, DESKTOP_APP_HIGH_REACH);

        // Synthetic/unreadable PID fails closed (e.g. hidepid=1/2 or exited process).
        let unreadable_fg = DesktopForeground {
            pid: 999_999,
            identity: Some("exe:/usr/bin/gedit".into()),
            focused_window_id: Some("atspi:/doc".into()),
        };
        let err = backend
            .enforce_not_protected_surface(999_999, &unreadable_fg)
            .unwrap_err();
        assert_eq!(err.code, DESKTOP_APP_HIGH_REACH);
        let err = backend
            .enforce_not_protected_surface(999_999, &safe_fg)
            .unwrap_err();
        assert_eq!(err.code, DESKTOP_APP_HIGH_REACH);
        let err = backend
            .enforce_not_protected_surface(self_pid, &unreadable_fg)
            .unwrap_err();
        assert_eq!(err.code, DESKTOP_APP_HIGH_REACH);

        backend
            .enforce_not_protected_surface(self_pid, &safe_fg)
            .unwrap();
    }

    #[test]
    fn poisoned_client_mutexes_return_helper_error_instead_of_panicking() {
        let backend = LinuxBackend::with_mode(
            LinuxSessionMode::Wayland {
                has_xwayland: false,
            },
            1500,
        );
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _guard = backend.x11.lock().unwrap();
            panic!("poison x11");
        }));
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _guard = backend.atspi.lock().unwrap();
            panic!("poison atspi");
        }));
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _guard = backend.wayland.lock().unwrap();
            panic!("poison wayland");
        }));

        let x11_err = backend.with_x11(|_| Ok(())).unwrap_err();
        assert_eq!(x11_err.code, LINUX_APP_NO_X11);
        let atspi_err = backend.with_atspi(|_| Ok(())).unwrap_err();
        assert_eq!(atspi_err.code, LINUX_APP_NO_ACCESSIBILITY);
        let wayland_err = backend.with_wayland(|_| Ok(())).unwrap_err();
        assert_eq!(wayland_err.code, LINUX_APP_PORTAL_ERROR);
    }
}
