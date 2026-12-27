//! Blocking D-Bus client over `zbus`, whose API is async only.
//!
//! Each call runs in `zbus::block_on` on the calling thread. Between calls, zbus's
//! helper thread reads the connection, so a signal that arrives while no call is
//! running is still queued for its iterator.
//!
//! Do not call into this module from inside a future `zbus::block_on` is running: it
//! panics there.

use std::future::poll_fn;
use std::num::NonZeroUsize;
use std::pin::Pin;

use futures_core::Stream;
use zbus::connection::Builder;
use zbus::names::{BusName, InterfaceName, MemberName};
use zbus::{MatchRule, Message, MessageStream, ObjectPath};

pub(crate) struct Connection(zbus::Connection);

impl Connection {
    pub(crate) fn session() -> zbus::Result<Self> {
        zbus::block_on(zbus::Connection::session()).map(Self)
    }

    pub(crate) fn address(address: &str) -> zbus::Result<Self> {
        Self::build(Builder::address(address))
    }

    pub(crate) fn build(builder: Builder<'_>) -> zbus::Result<Self> {
        zbus::block_on(builder.build()).map(Self)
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
}

impl Iterator for MessageIterator {
    type Item = zbus::Result<Message>;

    fn next(&mut self) -> Option<Self::Item> {
        zbus::block_on(poll_fn(|cx| Pin::new(&mut self.0).poll_next(cx)))
    }
}
