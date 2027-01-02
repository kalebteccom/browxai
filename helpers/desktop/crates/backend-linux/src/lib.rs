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
mod own_input;
mod portal_slot;
pub mod proc;
pub mod wayland;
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
    DesktopTreeBudget, DesktopWindow, NativePoint, TextResult, DESKTOP_APP_HIGH_REACH,
    DESKTOP_PROTOCOL_VERSION, LINUX_APP_NO_ACCESSIBILITY, LINUX_APP_NO_X11,
    LINUX_APP_UNSUPPORTED_METHOD, LINUX_APP_WAYLAND_FOREGROUND_UNAVAILABLE,
};

use crate::atspi::AtSpiClient;
use crate::own_input::OwnInput;
use crate::portal_slot::PortalSlot;
use crate::proc::{check_protected_pid, is_protected_linux_system_surface, os_version};
use crate::wayland::{
    current_session_mode, LinuxSessionMode, WaylandPortalClient, ZbusPortalTransport,
};
use crate::x11::X11Client;

/// How long after a portal call the compositor may still see its input: the portal
/// answers before it passes the event on. X11 handles input before it answers.
const PORTAL_INPUT_LAG_MS: f64 = 100.0;

pub struct LinuxBackend {
    session_mode: LinuxSessionMode,
    x11: Mutex<Option<X11Client>>,
    atspi: Mutex<Option<AtSpiClient>>,
    /// Also holds the operator Stop flag, which X11 calls read as well.
    wayland: PortalSlot<ZbusPortalTransport>,
    human_idle_pause_ms: u64,
    own_input: OwnInput,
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
            wayland: PortalSlot::new(),
            human_idle_pause_ms,
            own_input: OwnInput::new(),
        }
    }

    pub fn session_mode(&self) -> LinuxSessionMode {
        self.session_mode
    }

    /// Engage the operator Stop flag (G13), refusing further input on this helper.
    /// Never blocks behind an in-flight portal consent dialog. An open portal
    /// session is closed here, or by the call that is using it when that call ends.
    /// A mouse button the helper holds is released.
    pub fn set_stopped(&self, stopped: bool) {
        self.wayland.set_stopped(stopped);
        if stopped {
            self.release_held_buttons();
        }
    }

    /// Release what the helper still holds, for a Stop or the end of the connection.
    /// On Wayland closing the portal session does it.
    fn release_held_buttons(&self) {
        let held = self.own_input.take_held();
        if held.is_empty() || self.is_wayland() {
            return;
        }
        let _ = self.own_input.sending(0.0, || {
            self.with_x11(|x| held.iter().try_for_each(|button| x.release_button(*button)))
        });
    }

    fn ensure_not_stopped(&self) -> HelperResult<()> {
        self.wayland.ensure_not_stopped()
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
        self.wayland.with(ZbusPortalTransport::connect, f)
    }

    fn with_wayland_input<T>(
        &self,
        f: impl FnOnce(&mut WaylandPortalClient<ZbusPortalTransport>) -> HelperResult<T>,
    ) -> HelperResult<T> {
        self.wayland.with_input(ZbusPortalTransport::connect, f)
    }

    fn windows_for_tree(&self, pid: u32) -> HelperResult<Vec<DesktopWindow>> {
        if self.is_wayland() {
            Ok(Vec::new())
        } else {
            self.with_x11(|x| x.windows_for_pid(pid))
        }
    }

    fn ensure_wayland_session(&self) -> HelperResult<bool> {
        let created = self
            .own_input
            .consenting(|| self.with_wayland_input(|w| w.ensure_session()))?;
        self.ensure_not_stopped()?;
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
        self.enforce_foreground(target)
    }

    /// Every fence but the idle time. Also run alone in two cases: after a newly
    /// negotiated Wayland portal session returns from its OS consent dialog, which can
    /// block up to 60s and shift focus, so the operator's own Allow click does not trip
    /// the pause; and for the release of a button the helper holds.
    fn enforce_foreground(&self, target: &DesktopInputTarget) -> HelperResult<()> {
        self.ensure_not_stopped()?;
        let fg = self.frontmost()?;
        self.enforce_not_protected_surface(target.pid, &fg)?;
        check_foreground(target, &fg)?;
        Ok(())
    }

    /// Send one input event or text chunk. The checks before it can take a while, so the
    /// idle time is read once more right before: it refuses when `check_person` is set,
    /// and otherwise only keeps the person's last event, which this input would hide.
    fn send<T>(
        &self,
        check_person: bool,
        on_wayland: impl FnOnce(&mut WaylandPortalClient<ZbusPortalTransport>) -> HelperResult<T>,
        on_x11: impl FnOnce(&X11Client) -> HelperResult<T>,
    ) -> HelperResult<T> {
        if check_person {
            self.enforce_human_first()?;
        } else if self.human_idle_pause_ms > 0 {
            let _ = self.human_idle_ms();
        }
        if self.is_wayland() {
            self.own_input
                .sending(PORTAL_INPUT_LAG_MS, || self.with_wayland_input(on_wayland))
        } else {
            self.own_input.sending(0.0, || self.with_x11(on_x11))
        }
    }

    /// `pointer` behind every fence. `releasing` is set for a button the helper holds,
    /// which is released also while the person is active.
    fn fenced_pointer(
        &self,
        target: &DesktopInputTarget,
        event: &DesktopPointerEvent,
        releasing: bool,
    ) -> HelperResult<()> {
        if releasing {
            self.enforce_foreground(target)?;
        } else {
            self.enforce_human_and_foreground(target)?;
        }
        let hit = self.hit_test(event.at)?;
        check_hit_test(target, &hit)?;
        let mut check_person = !releasing;
        if self.is_wayland() && self.ensure_wayland_session()? {
            self.enforce_foreground(target)?;
            let hit = self.hit_test(event.at)?;
            check_hit_test(target, &hit)?;
            check_person = false;
        }
        self.send(
            check_person,
            |w| w.send_pointer(event),
            |x| x.send_pointer(event),
        )
    }

    /// Check focus and the person, then type one chunk. `sent` is what went out before.
    fn type_chunk(
        &self,
        target: &DesktopInputTarget,
        chunk: &str,
        sent: usize,
        check_person: bool,
    ) -> HelperResult<(usize, HelperResult<()>)> {
        self.ensure_not_stopped()?;
        let fg = self.frontmost()?;
        self.enforce_not_protected_surface(target.pid, &fg)?;
        if let Err(err) = check_foreground(target, &fg) {
            return Err(if sent == 0 {
                err
            } else {
                HelperError::focus_moved(sent)
            });
        }
        self.enforce_not_secure_focus(target)?;
        self.send(
            check_person,
            |w| Ok(w.send_text_chunk(chunk)),
            |x| Ok(x.send_text_chunk(chunk)),
        )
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
            stopped: self.wayland.is_stopped(),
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
        let releasing = self.own_input.releases_own_button(event);
        match self.fenced_pointer(target, event, releasing) {
            Ok(()) => {
                self.own_input.sent_pointer(event);
                if self.wayland.is_stopped() {
                    // Stop came while this was sent, so it did not see the button.
                    self.release_held_buttons();
                }
                Ok(())
            }
            Err(mut err) => {
                // Left down, the button would turn the person's next move into a drag.
                let button = event.button;
                if releasing
                    && self
                        .send(
                            false,
                            |w| w.release_button(button),
                            |x| x.release_button(button),
                        )
                        .is_ok()
                {
                    self.own_input.released(button);
                    err.message
                        .push_str(" The held mouse button was released where the pointer is.");
                }
                Err(err)
            }
        }
    }

    fn keys(&self, target: &DesktopInputTarget, chord: &DesktopKeyChord) -> HelperResult<()> {
        self.enforce_human_and_foreground(target)?;
        self.enforce_not_secure_focus(target)?;
        let mut check_person = true;
        if self.is_wayland() && self.ensure_wayland_session()? {
            self.enforce_foreground(target)?;
            self.enforce_not_secure_focus(target)?;
            check_person = false;
        }
        self.send(check_person, |w| w.send_keys(chord), |x| x.send_keys(chord))
    }

    /// Every refusal part way carries how many UTF-16 code units were typed before it.
    fn text(&self, target: &DesktopInputTarget, text: &str) -> HelperResult<TextResult> {
        self.enforce_human_and_foreground(target)?;
        self.enforce_not_secure_focus(target)?;
        let mut check_person = true;
        if self.is_wayland() && !text.is_empty() {
            check_person = !self.ensure_wayland_session()?;
        }
        let mut sent = 0usize;
        for chunk in split_text_chunks(text, TEXT_CHUNK_SIZE) {
            let (typed, outcome) = self
                .type_chunk(target, chunk, sent, check_person)
                .map_err(|err| err.with_sent(sent))?;
            sent += typed;
            outcome.map_err(|err| err.with_sent(sent))?;
            check_person = true;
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
        let mut check_person = true;
        if self.is_wayland() && self.ensure_wayland_session()? {
            self.enforce_foreground(target)?;
            let hit = self.hit_test(at)?;
            check_hit_test(target, &hit)?;
            check_person = false;
        }
        self.send(
            check_person,
            |w| w.send_scroll(at, dx, dy),
            |x| x.send_scroll(at, dx, dy),
        )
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
            self.ensure_not_stopped()?;
            res
        } else {
            self.with_x11(|x| x.capture_window(window_id))
        }
    }

    fn human_idle_ms(&self) -> HelperResult<u64> {
        self.own_input.person_idle_ms(|| {
            if self.is_wayland() {
                self.with_wayland(|w| w.human_idle_ms())
            } else {
                self.with_x11(|x| x.human_idle_ms())
            }
        })
    }

    fn close(&self) -> HelperResult<()> {
        self.wayland.close_if_free();
        self.release_held_buttons();
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use browxai_desktop_protocol::{
        DesktopMouseButton, DESKTOP_STOPPED_BY_OPERATOR, LINUX_APP_PORTAL_ERROR,
    };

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
            let _guard = backend.wayland.client.lock().unwrap();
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
