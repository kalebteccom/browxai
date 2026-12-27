//! `ZbusPortalTransport` against a scripted D-Bus peer on a loopback socket: the
//! portal request wait, its timeout, and the refusals when the bus or portal misbehaves.

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::time::Instant;

use zbus::connection::Builder;
use zbus::Message;

use super::*;

const CLIENT_NAME: &str = ":1.7";
const SHORT_TIMEOUT: Duration = Duration::from_millis(300);
const LONG_TIMEOUT: Duration = Duration::from_secs(30);
/// Upper bound for an outcome that must not wait for `LONG_TIMEOUT`.
const PROMPT: Duration = Duration::from_secs(10);

/// What the peer does with each portal request, after it returns the Request path.
#[derive(Clone, Copy, PartialEq)]
enum Portal {
    Respond(u32),
    /// Emit `Response` before the method reply.
    RespondEarly,
    /// Never emit `Response` for the first request, respond to the later ones.
    SilentOnce,
    /// Close the socket instead of emitting `Response`.
    Disconnect,
    /// Return a Request path other than the one derived from the token.
    WrongPath,
}

struct FakeBus {
    stream: TcpStream,
    calls: mpsc::Sender<String>,
}

impl FakeBus {
    fn read_exact(&mut self, len: usize) -> Option<Vec<u8>> {
        let mut buf = vec![0u8; len];
        self.stream.read_exact(&mut buf).ok()?;
        Some(buf)
    }

    fn authenticate(&mut self) -> Option<()> {
        loop {
            let mut line = Vec::new();
            while !line.ends_with(b"\r\n") {
                line.extend(self.read_exact(1)?);
            }
            let line = String::from_utf8(line).unwrap();
            let line = line.trim_start_matches('\0');
            if line.starts_with("AUTH") {
                self.stream
                    .write_all(b"OK 0123456789abcdef0123456789abcdef\r\n")
                    .ok()?;
            } else if line.starts_with("BEGIN") {
                return Some(());
            } else {
                self.stream.write_all(b"ERROR\r\n").ok()?;
            }
        }
    }

    fn read_message(&mut self) -> Option<Message> {
        let mut bytes = self.read_exact(16)?;
        let word = |at: usize| {
            let raw: [u8; 4] = bytes[at..at + 4].try_into().unwrap();
            let len = if bytes[0] == b'l' {
                u32::from_le_bytes(raw)
            } else {
                u32::from_be_bytes(raw)
            };
            len as usize
        };
        let rest = word(12).next_multiple_of(8) + word(4);
        bytes.extend(self.read_exact(rest)?);
        Some(
            Message::from_parts(
                bytes,
                #[cfg(unix)]
                &mut Vec::new(),
            )
            .unwrap(),
        )
    }

    fn send(&mut self, msg: zbus::Result<Message>) {
        // A write fails once the client is gone, which the next read reports.
        let _ = self.stream.write_all(msg.unwrap().data());
    }

    fn send_response(&mut self, path: &str, code: u32, results: HashMap<&str, Variant<'_>>) {
        self.send(Message::signal(path, IFACE_REQUEST, "Response").build(&(code, results)));
    }

    fn serve(mut self, portal: Portal) {
        if self.authenticate().is_none() {
            return;
        }
        let mut requests = 0;
        while let Some(msg) = self.read_message() {
            let header = msg.header();
            let member = header.member().unwrap().to_string();
            let body = msg.body();
            let _ = self
                .calls
                .send(format!("{member}({})", wire_signature(&msg)));
            let options: HashMap<String, OwnedVariant> = match member.as_str() {
                "Hello" => {
                    self.send(Message::method_return(&header).build(&CLIENT_NAME));
                    continue;
                }
                "CreateSession" => body.deserialize().unwrap(),
                "SelectDevices" | "SelectSources" => {
                    let (_, options): (OwnedObjectPath, _) = body.deserialize().unwrap();
                    options
                }
                "Start" => {
                    let (_, _, options): (OwnedObjectPath, String, _) = body.deserialize().unwrap();
                    options
                }
                "Screenshot" => {
                    let (_, options): (String, _) = body.deserialize().unwrap();
                    options
                }
                "GetIdletime" if portal == Portal::Respond(0) => {
                    self.send(Message::method_return(&header).build(&1234u64));
                    continue;
                }
                "GetIdletime" | "GetSessionIdleTime" => {
                    let name = "org.freedesktop.DBus.Error.ServiceUnknown";
                    self.send(Message::error(&header, name).build(&"no such service"));
                    continue;
                }
                _ => {
                    self.send(Message::method_return(&header).build(&()));
                    continue;
                }
            };

            requests += 1;
            let token = String::try_from(options["handle_token"].clone()).unwrap();
            let path = portal_request_path(CLIENT_NAME, &token).unwrap();
            let returned = match portal {
                Portal::WrongPath => format!("{path}_other"),
                _ => path.clone(),
            };
            let reply = Message::method_return(&header)
                .build(&OwnedObjectPath::try_from(returned).unwrap());
            if portal == Portal::RespondEarly {
                self.send_response(&path, 0, results_for(&member));
            }
            self.send(reply);
            match portal {
                Portal::Respond(code) => self.send_response(&path, code, results_for(&member)),
                Portal::SilentOnce if requests > 1 => {
                    self.send_response(&path, 0, results_for(&member));
                }
                Portal::Disconnect => return,
                _ => {}
            }
        }
    }
}

/// The signature header field as sent. `Signature`'s own text form adds parentheses
/// around several arguments.
fn wire_signature(msg: &Message) -> String {
    let bytes: &[u8] = msg.data();
    let field = [8, 1, b'g', 0];
    let Some(at) = bytes.windows(4).position(|window| window == field) else {
        return String::new();
    };
    let len = usize::from(bytes[at + 4]);
    String::from_utf8(bytes[at + 5..at + 5 + len].to_vec()).unwrap()
}

fn results_for(member: &str) -> HashMap<&'static str, Variant<'static>> {
    match member {
        "CreateSession" => HashMap::from([("session_handle", Variant::from("/session/1"))]),
        "Start" => {
            let props = HashMap::from([("size", Variant::from((1280i32, 800i32)))]);
            HashMap::from([
                ("devices", Variant::from(3u32)),
                ("streams", Variant::from(vec![(42u32, props)])),
            ])
        }
        "Screenshot" => HashMap::from([("uri", Variant::from("file:///tmp/shot.png"))]),
        _ => HashMap::new(),
    }
}

fn connect(portal: Portal) -> (ZbusPortalTransport, mpsc::Receiver<String>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let client = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
    let (stream, _) = listener.accept().unwrap();
    let (calls, seen) = mpsc::channel();
    std::thread::spawn(move || FakeBus { stream, calls }.serve(portal));
    let conn = Connection::build(Builder::tcp_stream(client)).unwrap();
    (ZbusPortalTransport { conn }, seen)
}

fn screenshot(
    transport: &ZbusPortalTransport,
    timeout: Duration,
) -> HelperResult<HashMap<String, OwnedVariant>> {
    let token = ZbusPortalTransport::next_token("test");
    let options = HashMap::from([("handle_token", Variant::from(token.as_str()))]);
    transport.request_call(IFACE_SCREENSHOT, "Screenshot", &token, timeout, |conn| {
        conn.call_method(
            Some(PORTAL_BUS),
            PORTAL_PATH,
            Some(IFACE_SCREENSHOT),
            "Screenshot",
            &("", options),
        )
    })
}

#[test]
fn negotiates_a_session_and_sends_input_with_portal_signatures() {
    let (transport, seen) = connect(Portal::Respond(0));
    let session = transport
        .create_remote_desktop_session(PORTAL_PERSIST_MODE_NONE)
        .unwrap();
    assert_eq!(
        session,
        PortalSession {
            session_handle: "/session/1".into(),
            devices: PORTAL_DEVICE_KEYBOARD | PORTAL_DEVICE_POINTER,
            persist_mode: PORTAL_PERSIST_MODE_NONE,
            stream: Some(PortalStream {
                node_id: 42,
                width: Some(1280),
                height: Some(800),
            }),
        }
    );
    let handle = session.session_handle.as_str();
    transport
        .notify_pointer_motion_absolute(handle, 42, 1.0, 2.0)
        .unwrap();
    transport
        .notify_pointer_button(handle, EVDEV_BTN_LEFT, true)
        .unwrap();
    transport
        .notify_pointer_axis_discrete(handle, PORTAL_AXIS_VERTICAL, -1)
        .unwrap();
    transport.notify_keyboard_keysym(handle, 97, true).unwrap();
    assert_eq!(transport.query_idle_ms().unwrap(), 1234);
    transport.close_session(handle);

    let seen: Vec<String> = seen
        .try_iter()
        .filter(|call| !call.contains("Match"))
        .collect();
    assert_eq!(
        seen,
        [
            "Hello()",
            "CreateSession(a{sv})",
            "SelectDevices(oa{sv})",
            "SelectSources(oa{sv})",
            "Start(osa{sv})",
            "NotifyPointerMotionAbsolute(oa{sv}udd)",
            "NotifyPointerButton(oa{sv}iu)",
            "NotifyPointerAxisDiscrete(oa{sv}ui)",
            "NotifyKeyboardKeysym(oa{sv}iu)",
            "GetIdletime()",
            "Close()",
        ]
    );
}

#[test]
fn receives_a_response_emitted_before_the_method_reply() {
    let (transport, _seen) = connect(Portal::RespondEarly);
    let results = screenshot(&transport, LONG_TIMEOUT).unwrap();
    assert!(results.contains_key("uri"));
}

#[test]
fn refuses_when_the_user_denies_or_the_portal_fails() {
    for (code, expected) in [(1, LINUX_APP_PORTAL_DENIED), (2, LINUX_APP_PORTAL_ERROR)] {
        let (transport, _seen) = connect(Portal::Respond(code));
        let err = transport
            .create_remote_desktop_session(PORTAL_PERSIST_MODE_NONE)
            .unwrap_err();
        assert_eq!(err.code, expected);
    }
}

#[test]
fn times_out_closes_the_request_and_keeps_the_connection_usable() {
    let (transport, seen) = connect(Portal::SilentOnce);
    let started = Instant::now();
    let err = screenshot(&transport, SHORT_TIMEOUT).unwrap_err();
    assert_eq!(err.code, LINUX_APP_PORTAL_ERROR);
    assert!(err.message.contains("timed out"), "{}", err.message);
    assert!(started.elapsed() >= SHORT_TIMEOUT);
    assert!(started.elapsed() < PROMPT);
    assert!(seen.try_iter().any(|call| call == "Close()"));

    // The first request's waiter thread is still parked on its own iterator.
    screenshot(&transport, LONG_TIMEOUT).unwrap();
}

#[test]
fn refuses_promptly_when_the_bus_disconnects_during_the_wait() {
    let (transport, _seen) = connect(Portal::Disconnect);
    let started = Instant::now();
    let err = screenshot(&transport, LONG_TIMEOUT).unwrap_err();
    assert_eq!(err.code, LINUX_APP_PORTAL_ERROR);
    assert!(started.elapsed() < PROMPT);

    // A lost bus refuses input and reports no idle time.
    assert!(transport
        .notify_keyboard_keysym("/session/1", 97, true)
        .is_err());
    assert_eq!(
        transport.query_idle_ms().unwrap_err().code,
        LINUX_APP_WAYLAND_IDLE_UNAVAILABLE
    );
}

#[test]
fn refuses_an_unexpected_request_path_and_a_missing_idle_monitor() {
    let (transport, seen) = connect(Portal::WrongPath);
    let err = screenshot(&transport, LONG_TIMEOUT).unwrap_err();
    assert_eq!(err.code, LINUX_APP_PORTAL_ERROR);
    assert!(err.message.contains("unexpected Request path"));
    assert!(seen.try_iter().any(|call| call == "Close()"));
    assert_eq!(
        transport.query_idle_ms().unwrap_err().code,
        LINUX_APP_WAYLAND_IDLE_UNAVAILABLE
    );
}
