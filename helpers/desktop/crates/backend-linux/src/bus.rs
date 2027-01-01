//! Blocking D-Bus client over `zbus`, whose API is async only.
//!
//! Each call runs in `zbus::block_on` on the calling thread. Between calls, zbus's
//! helper thread reads the connection, so a signal that arrives while no call is
//! running is still queued for its iterator.
//!
//! Connection setup and every method call, `AddMatch` included, give up after a limit with
//! an [`is_timeout`] error. Waiting for a signal in [`MessageIterator`] is unbounded here:
//! the caller decides how long a person gets to answer.
//!
//! Do not call into this module from inside a future `zbus::block_on` is running: it
//! panics there.

use std::future::{poll_fn, Future};
use std::io::ErrorKind;
use std::num::NonZeroUsize;
use std::pin::{pin, Pin};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::task::Poll;
use std::time::{Duration, Instant};

use futures_core::Stream;
use zbus::connection::Builder;
use zbus::names::{BusName, InterfaceName, MemberName};
use zbus::{MatchRule, Message, MessageStream, ObjectPath};

/// How long connecting, authenticating and the bus `Hello` may take together.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// How long one method call waits for its reply. Portal and bus calls answer at once, and
/// an AT-SPI2 application that takes this long is treated as not answering.
const CALL_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Clone, Copy)]
pub(crate) struct Limits {
    pub(crate) connect: Duration,
    pub(crate) call: Duration,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            connect: CONNECT_TIMEOUT,
            call: CALL_TIMEOUT,
        }
    }
}

/// Whether `err` is one of the limits of this module running out.
pub(crate) fn is_timeout(err: &zbus::Error) -> bool {
    matches!(err, zbus::Error::InputOutput(io) if io.kind() == ErrorKind::TimedOut)
}

/// Whether `err` indicates a fatal D-Bus transport loss (closed or broken connection).
pub(crate) fn is_transport_closed(err: &zbus::Error) -> bool {
    matches!(
        err,
        zbus::Error::InputOutput(io)
            if matches!(
                io.kind(),
                ErrorKind::BrokenPipe
                    | ErrorKind::ConnectionReset
                    | ErrorKind::ConnectionAborted
                    | ErrorKind::UnexpectedEof
                    | ErrorKind::NotConnected
            )
    )
}

/// Await `future`, failing with an [`is_timeout`] error once `limit` has passed.
async fn within<T>(
    limit: Duration,
    future: impl Future<Output = zbus::Result<T>>,
) -> zbus::Result<T> {
    let deadline = Instant::now() + limit;
    let mut future = pin!(future);
    // Dropping the sender ends the timer thread.
    let mut timer = None;
    poll_fn(|cx| {
        if let Poll::Ready(output) = future.as_mut().poll(cx) {
            return Poll::Ready(output);
        }
        if Instant::now() >= deadline {
            let err = std::io::Error::new(ErrorKind::TimedOut, "timed out");
            return Poll::Ready(Err(err.into()));
        }
        if timer.is_none() {
            let (cancel, cancelled) = mpsc::channel::<()>();
            let waker = cx.waker().clone();
            let spawn = std::thread::Builder::new()
                .name("browxai-bus-within".into())
                .spawn(move || {
                    let left = deadline.saturating_duration_since(Instant::now());
                    if cancelled.recv_timeout(left) == Err(RecvTimeoutError::Timeout) {
                        waker.wake();
                    }
                });
            match spawn {
                Ok(_) => timer = Some(cancel),
                Err(err) => return Poll::Ready(Err(err.into())),
            }
        }
        Poll::Pending
    })
    .await
}

pub(crate) struct Connection(zbus::Connection);

impl Connection {
    pub(crate) fn session() -> zbus::Result<Self> {
        Self::build(Builder::session())
    }

    pub(crate) fn address(address: &str) -> zbus::Result<Self> {
        Self::build(Builder::address(address))
    }

    pub(crate) fn build(builder: Builder<'_>) -> zbus::Result<Self> {
        Self::build_within(builder, Limits::default())
    }

    pub(crate) fn build_within(builder: Builder<'_>, limits: Limits) -> zbus::Result<Self> {
        let build = builder.method_timeout(limits.call).build();
        zbus::block_on(within(limits.connect, build)).map(Self)
    }

    pub(crate) fn unique_name(&self) -> Option<&str> {
        self.0.unique_name().map(|name| name.as_str())
    }

    /// Send a method call and block until its reply. A D-Bus error reply is an `Err`.
    pub(crate) fn call_method<'d, 'p, 'i, 'm, D, P, I, M, B>(
        &self,
        destination: Option<D>,
        path: P,
        interface: Option<I>,
        method_name: M,
        body: &B,
    ) -> zbus::Result<Message>
    where
        D: TryInto<BusName<'d>>,
        P: TryInto<ObjectPath<'p>>,
        I: TryInto<InterfaceName<'i>>,
        M: TryInto<MemberName<'m>>,
        D::Error: Into<zbus::Error>,
        P::Error: Into<zbus::Error>,
        I::Error: Into<zbus::Error>,
        M::Error: Into<zbus::Error>,
        B: serde::ser::Serialize + zbus::DynamicType,
    {
        zbus::block_on(
            self.0
                .call_method(destination, path, interface, method_name, body),
        )
    }
}

/// Blocking iterator over the messages of one match rule. Ends when the connection closes.
pub(crate) struct MessageIterator(MessageStream);

impl MessageIterator {
    /// Subscribe to `rule`. Messages that arrive after this returns are queued.
    pub(crate) fn for_match_rule(
        rule: MatchRule<'_>,
        conn: &Connection,
        max_queued: NonZeroUsize,
    ) -> zbus::Result<Self> {
        zbus::block_on(MessageStream::for_match_rule(
            rule,
            &conn.0,
            Some(max_queued),
        ))
        .map(Self)
    }

    /// Wait for the next queued message, failing with an [`is_timeout`] error once
    /// `limit` has passed. Returning `Ok(None)` means the connection closed.
    pub(crate) fn next_within(&mut self, limit: Duration) -> zbus::Result<Option<Message>> {
        zbus::block_on(within(limit, async {
            match poll_fn(|cx| Pin::new(&mut self.0).poll_next(cx)).await {
                Some(Ok(msg)) => Ok(Some(msg)),
                Some(Err(err)) => Err(err),
                None => Ok(None),
            }
        }))
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;

    use super::*;

    #[test]
    fn within_returns_ready_output_and_handles_zero_limit() {
        let ready = zbus::block_on(within(Duration::from_secs(2), async {
            Ok::<_, zbus::Error>(42)
        }));
        assert_eq!(ready.unwrap(), 42);

        let zero_limit = zbus::block_on(within(Duration::ZERO, async {
            Ok::<_, zbus::Error>("done")
        }));
        assert_eq!(zero_limit.unwrap(), "done");
    }

    #[test]
    fn within_propagates_non_timeout_error_from_future() {
        let err = zbus::block_on(within(Duration::from_secs(2), async {
            Err::<(), zbus::Error>(std::io::Error::new(ErrorKind::BrokenPipe, "closed").into())
        }))
        .unwrap_err();
        assert!(!is_timeout(&err));
        assert!(is_transport_closed(&err));
    }

    #[test]
    fn within_times_out_for_pending_future_via_named_timer_thread() {
        let err = zbus::block_on(within(
            Duration::from_millis(25),
            std::future::pending::<zbus::Result<()>>(),
        ))
        .unwrap_err();
        assert!(is_timeout(&err));
        assert!(!is_transport_closed(&err));
    }

    #[test]
    fn within_wakes_and_resolves_after_pending_poll() {
        let ready = Arc::new(AtomicBool::new(false));
        let started = Arc::new(AtomicBool::new(false));
        let ready_fut = Arc::clone(&ready);
        let started_fut = Arc::clone(&started);

        let out = zbus::block_on(within(
            Duration::from_secs(2),
            poll_fn(move |cx| {
                if ready_fut.load(Ordering::Acquire) {
                    return Poll::Ready(Ok::<_, zbus::Error>(7));
                }
                if !started_fut.swap(true, Ordering::AcqRel) {
                    let ready_bg = Arc::clone(&ready_fut);
                    let waker = cx.waker().clone();
                    std::thread::Builder::new()
                        .name("bus-within-test".into())
                        .spawn(move || {
                            std::thread::sleep(Duration::from_millis(10));
                            ready_bg.store(true, Ordering::Release);
                            waker.wake();
                        })
                        .expect("spawn wake helper");
                }
                Poll::Pending
            }),
        ));
        assert_eq!(out.unwrap(), 7);
    }

    #[test]
    fn is_transport_closed_classifies_io_error_kinds() {
        let closed_kinds = [
            ErrorKind::BrokenPipe,
            ErrorKind::ConnectionReset,
            ErrorKind::ConnectionAborted,
            ErrorKind::UnexpectedEof,
            ErrorKind::NotConnected,
        ];
        for kind in closed_kinds {
            let err: zbus::Error = std::io::Error::new(kind, "closed").into();
            assert!(is_transport_closed(&err), "expected closed for {kind:?}");
            assert!(!is_timeout(&err), "unexpected timeout for {kind:?}");
        }

        let timed_out: zbus::Error = std::io::Error::new(ErrorKind::TimedOut, "timeout").into();
        assert!(is_timeout(&timed_out));
        assert!(!is_transport_closed(&timed_out));

        for kind in [
            ErrorKind::PermissionDenied,
            ErrorKind::WouldBlock,
            ErrorKind::Other,
        ] {
            let err: zbus::Error = std::io::Error::new(kind, "other").into();
            assert!(!is_transport_closed(&err), "unexpected closed for {kind:?}");
            assert!(!is_timeout(&err), "unexpected timeout for {kind:?}");
        }
    }
}
