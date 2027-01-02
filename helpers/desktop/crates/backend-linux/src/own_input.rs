//! What the helper itself sent: when, so the person's idle time leaves it out (G8),
//! and which mouse buttons it holds down.

use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::Instant;

use browxai_desktop_core::{HelperResult, HumanIdleLedger};
use browxai_desktop_protocol::{DesktopMouseButton, DesktopPointerEvent, DesktopPointerKind};

pub(crate) struct OwnInput {
    epoch: Instant,
    ledger: Mutex<HumanIdleLedger>,
    held: Mutex<Vec<DesktopMouseButton>>,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

impl OwnInput {
    pub(crate) fn new() -> Self {
        Self {
            epoch: Instant::now(),
            ledger: Mutex::new(HumanIdleLedger::default()),
            held: Mutex::new(Vec::new()),
        }
    }

    fn now_ms(&self) -> f64 {
        self.epoch.elapsed().as_secs_f64() * 1_000.0
    }

    /// The person's idle time, from `read`, the display server's.
    pub(crate) fn person_idle_ms(
        &self,
        read: impl FnOnce() -> HelperResult<u64>,
    ) -> HelperResult<u64> {
        let asked = self.now_ms();
        let idle = read()?;
        let answered = self.now_ms();
        Ok(lock(&self.ledger).person_idle_ms(asked, answered, idle))
    }

    /// Run `send` and keep when it ran, whatever its result. `lag_ms` is how long
    /// after it the display server may still see the input.
    pub(crate) fn sending<T>(
        &self,
        lag_ms: f64,
        send: impl FnOnce() -> HelperResult<T>,
    ) -> HelperResult<T> {
        let from = self.now_ms();
        let result = send();
        self.record_since(from, lag_ms);
        result
    }

    /// Run `ask`, which opens a consent dialog when it gives `true`. The person's answer
    /// to that dialog is not use of the desktop. What they do after it is.
    pub(crate) fn consenting(
        &self,
        ask: impl FnOnce() -> HelperResult<bool>,
    ) -> HelperResult<bool> {
        let from = self.now_ms();
        let asked = ask()?;
        if asked {
            self.record_since(from, 0.0);
        }
        Ok(asked)
    }

    fn record_since(&self, from: f64, lag_ms: f64) {
        lock(&self.ledger).record_own(from, self.now_ms() + lag_ms);
    }

    /// `event` was sent.
    pub(crate) fn sent_pointer(&self, event: &DesktopPointerEvent) {
        let mut held = lock(&self.held);
        match event.kind {
            DesktopPointerKind::Move => {}
            DesktopPointerKind::Down => {
                if !held.contains(&event.button) {
                    held.push(event.button);
                }
            }
            DesktopPointerKind::Up
            | DesktopPointerKind::Click
            | DesktopPointerKind::DoubleClick => held.retain(|button| *button != event.button),
        }
    }

    /// `button` was released on its own.
    pub(crate) fn released(&self, button: DesktopMouseButton) {
        lock(&self.held).retain(|held| *held != button);
    }

    /// The buttons this helper holds, which the caller releases.
    pub(crate) fn take_held(&self) -> Vec<DesktopMouseButton> {
        std::mem::take(&mut *lock(&self.held))
    }

    /// Whether `event` releases a button this helper pressed and has not released.
    pub(crate) fn releases_own_button(&self, event: &DesktopPointerEvent) -> bool {
        event.kind == DesktopPointerKind::Up && lock(&self.held).contains(&event.button)
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use browxai_desktop_core::HelperError;
    use browxai_desktop_protocol::NativePoint;

    use super::*;

    fn event(kind: DesktopPointerKind, button: DesktopMouseButton) -> DesktopPointerEvent {
        DesktopPointerEvent {
            kind,
            at: NativePoint { x: 1.0, y: 1.0 },
            button,
        }
    }

    #[test]
    fn only_an_up_for_a_held_button_releases_it() {
        use DesktopMouseButton::{Left, Right};
        use DesktopPointerKind::{Click, Down, Move, Up};
        let own = OwnInput::new();
        assert!(!own.releases_own_button(&event(Up, Left)));

        own.sent_pointer(&event(Down, Left));
        own.sent_pointer(&event(Move, Left));
        assert!(own.releases_own_button(&event(Up, Left)));
        assert!(!own.releases_own_button(&event(Up, Right)));
        assert!(!own.releases_own_button(&event(Move, Left)));

        own.sent_pointer(&event(Up, Left));
        assert!(!own.releases_own_button(&event(Up, Left)));

        own.sent_pointer(&event(Down, Right));
        own.sent_pointer(&event(Click, Right));
        assert!(!own.releases_own_button(&event(Up, Right)));
    }

    #[test]
    fn input_that_was_sent_or_failed_is_not_the_persons() {
        let own = OwnInput::new();
        assert_eq!(own.person_idle_ms(|| Ok(60_000)).unwrap(), 60_000);
        own.sending(0.0, || Ok(())).unwrap();
        assert!(own.person_idle_ms(|| Ok(0)).unwrap() >= 60_000);
        own.sending(0.0, || Err::<(), _>(HelperError::not_built("no reply")))
            .unwrap_err();
        assert!(own.person_idle_ms(|| Ok(0)).unwrap() >= 60_000);

        std::thread::sleep(Duration::from_millis(50));
        assert_eq!(own.person_idle_ms(|| Ok(0)).unwrap(), 0);
    }
}
