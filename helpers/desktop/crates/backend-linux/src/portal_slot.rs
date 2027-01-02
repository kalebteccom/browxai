//! Holds the Wayland portal client together with the operator Stop flag (G13), so
//! that no portal session stays open once Stop is set.

use std::sync::atomic::{fence, AtomicBool, Ordering};
use std::sync::{Mutex, TryLockError};

use browxai_desktop_core::{HelperError, HelperResult};
use browxai_desktop_protocol::{DESKTOP_STOPPED_BY_OPERATOR, LINUX_APP_PORTAL_ERROR};

use crate::wayland::{PortalTransport, WaylandPortalClient};

pub(crate) struct PortalSlot<T: PortalTransport> {
    pub(crate) client: Mutex<Option<WaylandPortalClient<T>>>,
    stopped: AtomicBool,
}

impl<T: PortalTransport> PortalSlot<T> {
    pub(crate) fn new() -> Self {
        Self {
            client: Mutex::new(None),
            stopped: AtomicBool::new(false),
        }
    }

    pub(crate) fn is_stopped(&self) -> bool {
        self.stopped.load(Ordering::SeqCst)
    }

    pub(crate) fn ensure_not_stopped(&self) -> HelperResult<()> {
        if self.is_stopped() {
            return Err(HelperError::refused(
                DESKTOP_STOPPED_BY_OPERATOR,
                "operator stopped desktop helper input; restart the helper to resume.",
            ));
        }
        Ok(())
    }

    /// Never waits for a call in flight, such as an open consent dialog. That call
    /// closes the session itself when it ends, see `with`.
    pub(crate) fn set_stopped(&self, stopped: bool) {
        self.stopped.store(stopped, Ordering::SeqCst);
        if stopped {
            self.close_if_free();
        }
    }

    /// Run `f` on the client, connecting first when there is none. When Stop is set
    /// by the time the client is free again, its session is closed.
    pub(crate) fn with<R>(
        &self,
        connect: impl FnOnce() -> HelperResult<T>,
        f: impl FnOnce(&mut WaylandPortalClient<T>) -> HelperResult<R>,
    ) -> HelperResult<R> {
        // Dropped after `run` released the client, also when `f` panics.
        let _close = CloseAfterStop(self);
        self.run(connect, f)
    }

    /// `with` for a call that sends input. Stop is checked while the client is held,
    /// so a session that Stop closed is not opened again by the call.
    pub(crate) fn with_input<R>(
        &self,
        connect: impl FnOnce() -> HelperResult<T>,
        f: impl FnOnce(&mut WaylandPortalClient<T>) -> HelperResult<R>,
    ) -> HelperResult<R> {
        self.with(connect, |client| {
            self.ensure_not_stopped()?;
            f(client)
        })
    }

    fn run<R>(
        &self,
        connect: impl FnOnce() -> HelperResult<T>,
        f: impl FnOnce(&mut WaylandPortalClient<T>) -> HelperResult<R>,
    ) -> HelperResult<R> {
        let mut guard = self.client.lock().map_err(|_| {
            HelperError::refused(
                LINUX_APP_PORTAL_ERROR,
                "Wayland portal client mutex poisoned; restart the helper.",
            )
        })?;
        if guard.is_none() {
            *guard = Some(WaylandPortalClient::new(connect()?));
        }
        f(guard.as_mut().unwrap())
    }

    /// Read the flag after the lock was released. The fence pairs with the one in
    /// `close_if_free`: either Stop finds the client free, or this read sees Stop.
    fn is_stopped_after_release(&self) -> bool {
        fence(Ordering::SeqCst);
        self.is_stopped()
    }

    /// Close the open session, its buttons released. Does nothing during a call.
    pub(crate) fn close_if_free(&self) {
        fence(Ordering::SeqCst);
        let mut guard = match self.client.try_lock() {
            Ok(guard) => guard,
            Err(TryLockError::Poisoned(poisoned)) => poisoned.into_inner(),
            Err(TryLockError::WouldBlock) => return,
        };
        if let Some(client) = guard.as_mut() {
            client.close();
        }
    }
}

struct CloseAfterStop<'a, T: PortalTransport>(&'a PortalSlot<T>);

impl<T: PortalTransport> Drop for CloseAfterStop<'_, T> {
    fn drop(&mut self) {
        if self.0.is_stopped_after_release() {
            self.0.close_if_free();
        }
    }
}
