//! `LinuxBackend` on Wayland against a scripted application and a portal whose idle time
//! restarts on the person's input, the answer to the consent dialog and the helper's input.

use std::sync::{Arc, Mutex};

use browxai_desktop_protocol::{
    DesktopInputTarget, DESKTOP_HUMAN_ACTIVE, DESKTOP_STOPPED_BY_OPERATOR,
    DESKTOP_TARGET_NOT_FRONTMOST,
};

use super::*;

const PAUSE: Duration = Duration::from_millis(1_000);
/// Past the time in which the compositor may still see the helper's last input.
const AFTER_OWN_INPUT: Duration = Duration::from_millis(200);

struct Desktop {
    backend: LinuxBackend,
    last_input: Arc<Mutex<Instant>>,
    input: mpsc::Receiver<String>,
}

impl Desktop {
    /// The person was last active 10 s ago.
    fn new() -> Self {
        let past = Instant::now().checked_sub(Duration::from_secs(10)).unwrap();
        let last_input = Arc::new(Mutex::new(past));
        let (transport, input) = portal(Arc::clone(&last_input));
        let pause_ms = u64::try_from(PAUSE.as_millis()).unwrap();
        let mode = LinuxSessionMode::Wayland {
            has_xwayland: false,
        };
        let backend = LinuxBackend::with_mode(mode, pause_ms);
        // This process, so that its executable can be read.
        let (app, _) = app_of(
            std::process::id(),
            vec![
                FakeNode {
                    children: vec!["/win"],
                    ..node("/app", "application", "App")
                },
                FakeNode {
                    active: true,
                    ..node("/win", "frame", "Window")
                },
            ],
        );
        *backend.atspi.lock().unwrap() = Some(app);
        *backend.wayland.client.lock().unwrap() = Some(WaylandPortalClient::new(transport));
        Self {
            backend,
            last_input,
            input,
        }
    }

    fn person_acts(&self) {
        std::thread::sleep(AFTER_OWN_INPUT);
        *self.last_input.lock().unwrap() = Instant::now();
    }

    fn pointer(&self, kind: DesktopPointerKind, window_id: &str) -> HelperResult<()> {
        let event = DesktopPointerEvent {
            kind,
            at: NativePoint { x: 10.0, y: 10.0 },
            button: DesktopMouseButton::Left,
        };
        self.backend.pointer(&target(window_id), &event)
    }

    /// What reached the portal since the last call.
    fn sent(&self) -> Vec<String> {
        self.input.try_iter().collect()
    }
}

fn target(window_id: &str) -> DesktopInputTarget {
    DesktopInputTarget {
        pid: std::process::id(),
        window_id: window_id.into(),
    }
}

/// A portal that grants every request. The receiver gets the input and `Close`.
fn portal(last_input: Arc<Mutex<Instant>>) -> (ZbusPortalTransport, mpsc::Receiver<String>) {
    let (sent, input) = mpsc::channel();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let client = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
    let (stream, _) = listener.accept().unwrap();
    std::thread::spawn(move || {
        let (calls, _) = mpsc::channel();
        let mut bus = FakeBus { stream, calls };
        if bus.authenticate().is_none() {
            return;
        }
        while let Some(msg) = bus.read_message() {
            let header = msg.header();
            let member = header.member().unwrap().to_string();
            let reply = Message::method_return(&header);
            match member.as_str() {
                "Hello" => bus.send(reply.build(&CLIENT_NAME)),
                "GetIdletime" => {
                    let idle = last_input.lock().unwrap().elapsed().as_millis();
                    bus.send(reply.build(&u64::try_from(idle).unwrap()));
                }
                "CreateSession" | "SelectDevices" | "SelectSources" | "Start" => {
                    let options = request_options(&member, &msg);
                    let token = String::try_from(options["handle_token"].clone()).unwrap();
                    let path = portal_request_path(CLIENT_NAME, &token).unwrap();
                    bus.send(reply.build(&OwnedObjectPath::try_from(path.as_str()).unwrap()));
                    if member == "Start" {
                        // The person answers the dialog with a click.
                        *last_input.lock().unwrap() = Instant::now();
                    }
                    bus.send_response(&path, 0, results_for(&member));
                }
                // Signal subscriptions are bus housekeeping, never input.
                "AddMatch" | "RemoveMatch" => bus.send(reply.build(&())),
                _ => {
                    if member.starts_with("Notify") {
                        *last_input.lock().unwrap() = Instant::now();
                    }
                    let _ = sent.send(match member.as_str() {
                        "NotifyPointerButton" => {
                            let (_, _, _, state): (
                                OwnedObjectPath,
                                HashMap<String, OwnedVariant>,
                                i32,
                                u32,
                            ) = msg.body().deserialize().unwrap();
                            let way = if state == 1 { "down" } else { "up" };
                            way.to_string()
                        }
                        "NotifyPointerMotionAbsolute" => "move".to_string(),
                        _ => member.clone(),
                    });
                    bus.send(reply.build(&()));
                }
            }
        }
    });
    let transport = ZbusPortalTransport {
        conn: Connection::build(Builder::tcp_stream(client)).unwrap(),
        entropy: test_entropy,
    };
    (transport, input)
}

#[test]
fn text_goes_on_after_the_consent_and_stops_for_the_person() {
    let desktop = Desktop::new();
    let window = target(WINDOW_ID);
    let text = "a".repeat(40);
    let typed = desktop.backend.text(&window, &text).unwrap();
    assert_eq!(typed.sent, 40);
    assert_eq!(desktop.sent().len(), 80);

    desktop.person_acts();
    let err = desktop.backend.text(&window, &text).unwrap_err();
    assert_eq!(err.code, DESKTOP_HUMAN_ACTIVE);
    assert!(desktop.sent().is_empty());
}

#[test]
fn input_of_the_person_after_the_consent_pauses() {
    let desktop = Desktop::new();
    // Every input call reads the idle time before it asks for consent.
    desktop.backend.human_idle_ms().unwrap();
    assert!(desktop.backend.ensure_wayland_session().unwrap());
    assert!(desktop.backend.human_idle_ms().unwrap() >= 10_000);

    std::thread::sleep(Duration::from_millis(50));
    *desktop.last_input.lock().unwrap() = Instant::now();
    let err = desktop
        .pointer(DesktopPointerKind::Move, WINDOW_ID)
        .unwrap_err();
    assert_eq!(err.code, DESKTOP_HUMAN_ACTIVE);
}

#[test]
fn a_drag_goes_on_after_the_consent_and_its_release_passes_the_pause() {
    use DesktopPointerKind::{Down, Move, Up};
    let desktop = Desktop::new();
    desktop.pointer(Down, WINDOW_ID).unwrap();
    desktop.pointer(Move, WINDOW_ID).unwrap();

    desktop.person_acts();
    let err = desktop.pointer(Move, WINDOW_ID).unwrap_err();
    assert_eq!(err.code, DESKTOP_HUMAN_ACTIVE);
    desktop.pointer(Up, WINDOW_ID).unwrap();
    assert_eq!(desktop.sent(), ["move", "down", "move", "move", "up"]);

    // Nothing is held now, so this one waits like any input.
    let err = desktop.pointer(Up, WINDOW_ID).unwrap_err();
    assert_eq!(err.code, DESKTOP_HUMAN_ACTIVE);
    assert!(desktop.sent().is_empty());
}

#[test]
fn a_refused_release_lifts_the_held_button_in_place() {
    use DesktopPointerKind::{Down, Up};
    let desktop = Desktop::new();
    desktop.pointer(Down, WINDOW_ID).unwrap();
    assert_eq!(desktop.sent(), ["move", "down"]);

    let err = desktop.pointer(Up, "atspi:/other").unwrap_err();
    assert_eq!(err.code, DESKTOP_TARGET_NOT_FRONTMOST);
    assert!(err.message.contains("released"), "{}", err.message);
    assert_eq!(desktop.sent(), ["up"]);

    let err = desktop.pointer(Up, "atspi:/other").unwrap_err();
    assert_eq!(err.code, DESKTOP_TARGET_NOT_FRONTMOST);
    assert!(desktop.sent().is_empty());
}

#[test]
fn stop_lifts_the_held_button() {
    use DesktopPointerKind::{Down, Up};
    let desktop = Desktop::new();
    desktop.pointer(Down, WINDOW_ID).unwrap();
    desktop.sent();
    desktop.backend.set_stopped(true);
    assert_eq!(desktop.sent(), ["up", "Close"]);

    let err = desktop.pointer(Up, WINDOW_ID).unwrap_err();
    assert_eq!(err.code, DESKTOP_STOPPED_BY_OPERATOR);
    assert!(desktop.sent().is_empty());
}

#[test]
fn the_end_of_the_connection_lifts_the_held_button_once() {
    let desktop = Desktop::new();
    desktop
        .pointer(DesktopPointerKind::Down, WINDOW_ID)
        .unwrap();
    desktop.sent();
    desktop.backend.close().unwrap();
    assert_eq!(desktop.sent(), ["up", "Close"]);

    desktop.backend.close().unwrap();
    assert!(desktop.sent().is_empty());
}
