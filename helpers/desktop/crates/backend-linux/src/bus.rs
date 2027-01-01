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
        timer.get_or_insert_with(|| {
            let (cancel, cancelled) = mpsc::channel::<()>();
            let waker = cx.waker().clone();
            std::thread::spawn(move || {
                let left = deadline.saturating_duration_since(Instant::now());
                if cancelled.recv_timeout(left) == Err(RecvTimeoutError::Timeout) {
                    waker.wake();
                }
            });
            cancel
        });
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
