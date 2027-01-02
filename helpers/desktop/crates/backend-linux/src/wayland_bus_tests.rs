//! `ZbusPortalTransport` against a scripted D-Bus peer on a loopback socket: the
//! portal request wait, its timeout, and the refusals when the bus or portal misbehaves.

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::time::Instant;

use zbus::connection::Builder;
use zbus::Message;

use crate::atspi::AtSpiClient;
use crate::bus::Limits;
use crate::LinuxBackend;

use super::*;
use browxai_desktop_core::DesktopBackend;
use browxai_desktop_protocol::{
    DesktopElementAction, DesktopElementPath, DesktopTreeBudget, DesktopWindow, NativeRect,
    TreeScope, DESKTOP_SECURE_FIELD, LINUX_APP_NO_ACCESSIBILITY, STALE_ELEMENT,
};

const CLIENT_NAME: &str = ":1.7";
const SHORT_TIMEOUT: Duration = Duration::from_millis(300);
const LONG_TIMEOUT: Duration = Duration::from_secs(30);
const SHORT_LIMITS: Limits = Limits {
    connect: SHORT_TIMEOUT,
    call: SHORT_TIMEOUT,
};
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
            let _ = self
                .calls
                .send(format!("{member}({})", wire_signature(&msg)));
            let options = match member.as_str() {
                "Hello" => {
                    self.send(Message::method_return(&header).build(&CLIENT_NAME));
                    continue;
                }
                "CreateSession" | "SelectDevices" | "SelectSources" | "Start" | "Screenshot" => {
                    request_options(&member, &msg)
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

/// The options a portal request carries.
fn request_options(member: &str, msg: &Message) -> HashMap<String, OwnedVariant> {
    let body = msg.body();
    match member {
        "CreateSession" => body.deserialize().unwrap(),
        "SelectDevices" | "SelectSources" => {
            let (_, options): (OwnedObjectPath, _) = body.deserialize().unwrap();
            options
        }
        "Start" => {
            let (_, _, options): (OwnedObjectPath, String, _) = body.deserialize().unwrap();
            options
        }
        _ => {
            let (_, options): (String, _) = body.deserialize().unwrap();
            options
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
    let transport = ZbusPortalTransport {
        conn,
        entropy: test_entropy,
    };
    (transport, seen)
}

#[cfg(unix)]
fn test_entropy(buf: &mut [u8; 16]) -> std::io::Result<()> {
    os_entropy(buf)
}

/// Hosts without `/dev/urandom` run the peer tests with distinct, predictable tokens.
#[cfg(not(unix))]
fn test_entropy(buf: &mut [u8; 16]) -> std::io::Result<()> {
    use std::sync::atomic::{AtomicU8, Ordering};
    static NEXT: AtomicU8 = AtomicU8::new(1);
    buf.fill(NEXT.fetch_add(1, Ordering::Relaxed));
    Ok(())
}

fn screenshot(
    transport: &ZbusPortalTransport,
    timeout: Duration,
) -> HelperResult<HashMap<String, OwnedVariant>> {
    let token = transport.next_token("test")?;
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

/// A bus whose replies come from `answer`. `None` leaves the call unanswered.
fn scripted(
    mut answer: impl FnMut(&str, &Message) -> Option<zbus::Result<Message>> + Send + 'static,
) -> (Connection, mpsc::Receiver<String>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let client = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
    let (stream, _) = listener.accept().unwrap();
    let (calls, seen) = mpsc::channel();
    std::thread::spawn(move || {
        let mut bus = FakeBus { stream, calls };
        if bus.authenticate().is_none() {
            return;
        }
        while let Some(msg) = bus.read_message() {
            let header = msg.header();
            let member = header.member().unwrap().to_string();
            let _ = bus.calls.send(member.clone());
            if member == "Hello" {
                bus.send(Message::method_return(&header).build(&CLIENT_NAME));
            } else if let Some(reply) = answer(&member, &msg) {
                bus.send(reply);
            }
        }
    });
    let conn = Connection::build_within(Builder::tcp_stream(client), SHORT_LIMITS).unwrap();
    (conn, seen)
}

fn assert_timed_out_promptly(err: &zbus::Error, started: Instant) {
    assert!(is_timeout(err), "{err}");
    assert!(started.elapsed() >= SHORT_TIMEOUT);
    assert!(started.elapsed() < PROMPT);
}

#[test]
fn a_call_that_is_never_answered_times_out() {
    let (conn, _seen) = scripted(|member, msg| {
        (member == "Ping").then(|| Message::method_return(&msg.header()).build(&()))
    });
    let call = |method| conn.call_method(Some(PORTAL_BUS), PORTAL_PATH, None::<&str>, method, &());
    let started = Instant::now();
    assert_timed_out_promptly(&call("Silent").unwrap_err(), started);
    call("Ping").unwrap();
}

#[test]
fn a_connection_that_is_never_authenticated_times_out() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let client = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
    let _silent_peer = listener.accept().unwrap();
    let started = Instant::now();
    let Err(err) = Connection::build_within(Builder::tcp_stream(client), SHORT_LIMITS) else {
        panic!("connected to a silent peer");
    };
    assert_timed_out_promptly(&err, started);
}

#[test]
fn a_match_rule_that_is_never_confirmed_times_out_and_refuses_the_request() {
    let (conn, seen) = scripted(|_, _| None);
    let transport = ZbusPortalTransport {
        conn,
        entropy: test_entropy,
    };
    let started = Instant::now();
    let err = screenshot(&transport, LONG_TIMEOUT).unwrap_err();
    assert_eq!(err.code, LINUX_APP_PORTAL_UNAVAILABLE);
    assert!(err.message.contains("timed out"), "{}", err.message);
    assert!(started.elapsed() < PROMPT);
    let seen: Vec<String> = seen.try_iter().collect();
    assert_eq!(seen, ["Hello", "AddMatch"]);
}

#[test]
fn an_unanswered_idle_monitor_refuses_without_asking_another() {
    let (conn, seen) = scripted(|_, _| None);
    let transport = ZbusPortalTransport {
        conn,
        entropy: test_entropy,
    };
    let err = transport.query_idle_ms().unwrap_err();
    assert_eq!(err.code, LINUX_APP_WAYLAND_IDLE_UNAVAILABLE);
    let seen: Vec<String> = seen.try_iter().collect();
    assert_eq!(seen, ["Hello", "GetIdletime"]);
}

#[test]
fn portal_tokens_are_unguessable_path_elements() {
    let (transport, _seen) = connect(Portal::Respond(0));
    let first = transport.next_token("shot").unwrap();
    let second = transport.next_token("shot").unwrap();
    assert_ne!(first, second);
    for token in [first, second] {
        let random = token.strip_prefix("browxai_shot_").unwrap();
        assert_eq!(random.len(), 32, "{token}");
        assert!(random.bytes().all(|b| b.is_ascii_hexdigit()), "{token}");
    }
}

#[cfg(unix)]
#[test]
fn os_entropy_differs_between_reads() {
    let (mut first, mut second) = ([0u8; 16], [0u8; 16]);
    os_entropy(&mut first).unwrap();
    os_entropy(&mut second).unwrap();
    assert_ne!(first, second);
}

#[test]
fn refuses_a_portal_request_without_randomness() {
    let (mut transport, seen) = connect(Portal::Respond(0));
    transport.entropy = |_| Err(std::io::ErrorKind::NotFound.into());
    for err in [
        transport.screenshot_interactive().unwrap_err(),
        transport
            .create_remote_desktop_session(PORTAL_PERSIST_MODE_NONE)
            .unwrap_err(),
    ] {
        assert_eq!(err.code, LINUX_APP_PORTAL_UNAVAILABLE);
    }
    let seen: Vec<String> = seen.try_iter().collect();
    assert_eq!(seen, ["Hello()"]);
}

const APP_BUS: &str = ":1.9";
const APP_PID: u32 = 4242;
const WINDOW_ID: &str = "atspi:/win";

/// One application with one window that answers for its place in the tree and leaves
/// `silent` unanswered. Every other attribute is an error reply.
fn stalled_app(silent: &'static str) -> (AtSpiClient, mpsc::Receiver<String>) {
    let (conn, seen) = scripted(move |member, msg| {
        let header = msg.header();
        let path = header.path().unwrap().to_string();
        let child = |path: &str| vec![(APP_BUS, OwnedObjectPath::try_from(path).unwrap())];
        let reply = Message::method_return(&header);
        match member {
            _ if member == silent => None,
            "GetChildren" if path.ends_with("/root") => Some(reply.build(&child("/app"))),
            "GetChildren" if path == "/app" => Some(reply.build(&child("/win"))),
            "GetChildren" => Some(reply.build(&Vec::<(&str, OwnedObjectPath)>::new())),
            "GetConnectionUnixProcessID" => Some(reply.build(&APP_PID)),
            _ => {
                let name = "org.freedesktop.DBus.Error.UnknownMethod";
                Some(Message::error(&header, name).build(&"unsupported"))
            }
        }
    });
    (AtSpiClient::over(conn), seen)
}

fn window_budget() -> DesktopTreeBudget {
    DesktopTreeBudget {
        max_nodes: 100,
        max_depth: 5,
        max_ms: 60_000,
        include_hidden: false,
        scope: TreeScope::Window,
    }
}

fn calls_of(seen: &mpsc::Receiver<String>, member: &str) -> (usize, Option<String>) {
    let seen: Vec<String> = seen.try_iter().collect();
    let count = seen.iter().filter(|call| *call == member).count();
    (count, seen.last().cloned())
}

#[test]
fn an_application_that_stops_answering_ends_the_tree_walk() {
    for silent in [
        "GetState",
        "GetExtents",
        "GetRoleName",
        "Get",
        "GetAttributes",
    ] {
        let (client, seen) = stalled_app(silent);
        let err = client
            .tree(APP_PID, WINDOW_ID, &window_budget(), &[])
            .unwrap_err();
        assert_eq!(err.code, LINUX_APP_NO_ACCESSIBILITY, "{silent}");
        assert_eq!(
            calls_of(&seen, silent),
            (1, Some(silent.to_string())),
            "{silent}"
        );
    }
}

#[test]
fn an_unanswered_application_is_not_reported_as_no_active_window() {
    let (client, _seen) = stalled_app("GetState");
    let err = client.frontmost().unwrap_err();
    assert_eq!(err.code, LINUX_APP_NO_ACCESSIBILITY);

    let backend = LinuxBackend::with_mode(
        LinuxSessionMode::Wayland {
            has_xwayland: false,
        },
        0,
    );
    let (client, _seen) = stalled_app("GetState");
    *backend.atspi.lock().unwrap() = Some(client);
    assert_eq!(backend.apps().unwrap_err().code, LINUX_APP_NO_ACCESSIBILITY);
}

#[test]
fn refuses_to_set_the_value_of_an_element_with_an_unreadable_role() {
    let path = DesktopElementPath {
        pid: APP_PID,
        window_id: WINDOW_ID.into(),
        index_path: Vec::new(),
        identifier: None,
        role: None,
        label: None,
    };
    let (client, seen) = stalled_app("Silent");
    let err = client.set_value(&path, "text", &[]).unwrap_err();
    assert_eq!(err.code, DESKTOP_SECURE_FIELD);
    assert_eq!(calls_of(&seen, "SetTextContents").0, 0);

    let (client, seen) = stalled_app("GetRoleName");
    let err = client.set_value(&path, "text", &[]).unwrap_err();
    assert_eq!(err.code, LINUX_APP_NO_ACCESSIBILITY);
    assert_eq!(calls_of(&seen, "SetTextContents").0, 0);
}

struct FakeNode {
    path: &'static str,
    /// `None` answers `GetRole` with an error.
    role: Option<u32>,
    role_name: &'static str,
    name: &'static str,
    active: bool,
    width: i32,
    children: Vec<&'static str>,
}

fn node(path: &'static str, role_name: &'static str, name: &'static str) -> FakeNode {
    FakeNode {
        path,
        role: Some(0),
        role_name,
        name,
        active: false,
        width: 80,
        children: Vec::new(),
    }
}

/// One application whose `/app` root and elements are `nodes`. The receiver gets the
/// path of every element that was acted on or written to.
fn app_with(nodes: Vec<FakeNode>) -> (AtSpiClient, mpsc::Receiver<String>) {
    app_of(APP_PID, nodes)
}

/// `app_with` for a process. Every point of it is in `/win`.
fn app_of(pid: u32, nodes: Vec<FakeNode>) -> (AtSpiClient, mpsc::Receiver<String>) {
    let (acted, seen) = mpsc::channel();
    let (conn, _) = scripted(move |member, msg| {
        let header = msg.header();
        let path = header.path().unwrap().to_string();
        let refs = |paths: &[&str]| -> Vec<(&'static str, OwnedObjectPath)> {
            paths
                .iter()
                .map(|path| (APP_BUS, OwnedObjectPath::try_from(*path).unwrap()))
                .collect()
        };
        let reply = Message::method_return(&header);
        if member == "GetConnectionUnixProcessID" {
            return Some(reply.build(&pid));
        }
        if path.ends_with("/root") {
            return Some(reply.build(&refs(&["/app"])));
        }
        let node = nodes.iter().find(|node| node.path == path).unwrap();
        let answer = match member {
            "GetChildren" => reply.build(&refs(&node.children)),
            "GetRole" if node.role.is_some() => reply.build(&node.role.unwrap()),
            "GetRoleName" => reply.build(&node.role_name),
            "GetState" => {
                let active = if node.active { 1u32 << 1 } else { 0 };
                reply.build(&vec![(1u32 << 30) | active, 0])
            }
            "GetExtents" => reply.build(&(0i32, 0i32, node.width, 20i32)),
            "GetAccessibleAtPoint" => {
                reply.build(&(APP_BUS, OwnedObjectPath::try_from("/win").unwrap()))
            }
            "GetActions" => reply.build(&vec![("click", "", "")]),
            "Get" => {
                let (_, prop): (String, String) = msg.body().deserialize().unwrap();
                let text = if prop == "Name" { node.name } else { "" };
                reply.build(&Variant::from(text))
            }
            "DoAction" | "SetTextContents" => {
                let _ = acted.send(path);
                reply.build(&true)
            }
            _ => {
                let name = "org.freedesktop.DBus.Error.UnknownMethod";
                Message::error(&header, name).build(&"unsupported")
            }
        };
        Some(answer)
    });
    (AtSpiClient::over(conn), seen)
}

fn element(window_id: &str, index_path: &[u32], role: &str, label: &str) -> DesktopElementPath {
    DesktopElementPath {
        pid: APP_PID,
        window_id: window_id.into(),
        index_path: index_path.to_vec(),
        identifier: None,
        role: Some(role.into()),
        label: Some(label.into()),
    }
}

#[test]
fn a_path_counts_the_children_a_snapshot_lists() {
    let (client, acted) = app_with(vec![
        FakeNode {
            children: vec!["/win"],
            ..node("/app", "application", "App")
        },
        FakeNode {
            children: vec!["/hidden", "/save", "/delete"],
            ..node("/win", "frame", "Window")
        },
        FakeNode {
            width: 0,
            ..node("/hidden", "push button", "Hidden")
        },
        node("/save", "push button", "Save"),
        node("/delete", "push button", "Delete"),
    ]);
    let tree = client
        .tree(APP_PID, WINDOW_ID, &window_budget(), &[])
        .unwrap();
    assert_eq!(tree.root.children[1].label.as_deref(), Some("Delete"));

    let press = DesktopElementAction::Press;
    let path = element(WINDOW_ID, &[1], "push button", "Delete");
    client.act(&path, press, &[]).unwrap();
    assert_eq!(acted.try_recv().unwrap(), "/delete");

    for (index, role, label) in [
        (0, "push button", "Delete"),
        (1, "label", "Delete"),
        (2, "push button", "Delete"),
    ] {
        let path = element(WINDOW_ID, &[index], role, label);
        let err = client.act(&path, press, &[]).unwrap_err();
        assert_eq!(err.code, STALE_ELEMENT, "{index} {role}");
    }
    assert!(acted.try_recv().is_err());
}

#[test]
fn a_field_that_is_or_may_be_a_password_is_secure() {
    // Qt and GTK 4 tell it by number. Without the number a text entry may be one.
    for (role_name, role) in [
        ("text", Some(40)),
        ("text box", Some(40)),
        ("text", None),
        ("text box", None),
        ("entry", None),
    ] {
        let (client, acted) = app_with(vec![
            FakeNode {
                children: vec!["/win"],
                ..node("/app", "application", "App")
            },
            FakeNode {
                children: vec!["/secret"],
                ..node("/win", "frame", "Window")
            },
            FakeNode {
                role,
                ..node("/secret", role_name, "Secret")
            },
        ]);
        let tree = client
            .tree(APP_PID, WINDOW_ID, &window_budget(), &[])
            .unwrap();
        let secret = &tree.root.children[0];
        assert!(secret.secure, "{role_name}");
        assert_eq!(secret.role, "password text");
        assert_eq!(secret.value.as_deref(), Some("<secure>"));

        let path = element(WINDOW_ID, &[0], "password text", "Secret");
        let err = client.set_value(&path, "text", &[]).unwrap_err();
        assert_eq!(err.code, DESKTOP_SECURE_FIELD);
        assert!(acted.try_recv().is_err());
    }
}

#[test]
fn an_x11_window_is_found_among_windows_with_its_title() {
    let (client, acted) = app_with(vec![
        FakeNode {
            children: vec!["/one", "/two"],
            ..node("/app", "application", "App")
        },
        FakeNode {
            children: vec!["/one/ok"],
            ..node("/one", "frame", "Untitled")
        },
        FakeNode {
            active: true,
            children: vec!["/two/ok"],
            ..node("/two", "frame", "Untitled")
        },
        node("/one/ok", "push button", "OK"),
        node("/two/ok", "push button", "OK"),
    ]);
    let window = |id: &str, focused| DesktopWindow {
        window_id: id.into(),
        pid: APP_PID,
        title: "Untitled".into(),
        frame: NativeRect {
            x: 0.0,
            y: 0.0,
            width: 80.0,
            height: 20.0,
        },
        on_screen: true,
        focused,
        minimized: false,
    };
    let windows = [window("100", false), window("200", true)];
    for (id, pressed) in [("200", "/two/ok"), ("100", "/one/ok")] {
        let path = element(id, &[0], "push button", "OK");
        client
            .act(&path, DesktopElementAction::Press, &windows)
            .unwrap();
        assert_eq!(acted.try_recv().unwrap(), pressed);
    }
}

#[cfg(target_os = "linux")]
#[path = "backend_bus_tests.rs"]
mod backend;
