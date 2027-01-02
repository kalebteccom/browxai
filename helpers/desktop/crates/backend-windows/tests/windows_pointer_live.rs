//! Live pointer input on an interactive Windows desktop, with the human-first
//! pause on: a press, a move and a release go through, the person's idle time
//! keeps running, and a button never stays down after a refusal or a Stop.
//! Skips where no window can come to the front. Hands off the mouse while it runs.

#![cfg(windows)]

use std::ffi::c_void;
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};

use browxai_desktop_backend_windows::input::trigger_operator_stop;
use browxai_desktop_backend_windows::win32::{enable_per_monitor_dpi, human_idle_ms};
use browxai_desktop_backend_windows::WindowsBackend;
use browxai_desktop_core::{DesktopBackend, HelperResult};
use browxai_desktop_protocol::{
    DesktopInputTarget, DesktopMouseButton, DesktopPointerEvent, DesktopPointerKind, NativePoint,
    DESKTOP_POINT_NOT_IN_TARGET, DESKTOP_STOPPED_BY_OPERATOR,
};
use windows::core::w;
use windows::Win32::Foundation::HWND;
use windows::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, VK_LBUTTON, VK_RBUTTON};
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DispatchMessageW, GetForegroundWindow, GetMessageW, SetForegroundWindow, MSG,
    WS_EX_TOPMOST, WS_POPUP, WS_VISIBLE,
};

const PAUSE_MS: u64 = 1_500;
const LEFT: i32 = 200;
const TOP: i32 = 200;
const SIZE: i32 = 300;

/// Open a topmost window on its own thread, which answers its messages.
fn open_window() -> Option<HWND> {
    let (sender, receiver) = mpsc::channel();
    thread::spawn(move || {
        // SAFETY: an `EDIT` window owned by this thread, which runs its message loop.
        unsafe {
            let window = CreateWindowExW(
                WS_EX_TOPMOST,
                w!("EDIT"),
                w!("browxai pointer test"),
                WS_POPUP | WS_VISIBLE,
                LEFT,
                TOP,
                SIZE,
                SIZE,
                None,
                None,
                None,
                None,
            );
            if let Ok(hwnd) = window {
                let _ = SetForegroundWindow(hwnd);
            }
            let _ = sender.send(window.ok().map(|hwnd| hwnd.0 as isize));
            let mut msg = MSG::default();
            while GetMessageW(&mut msg, None, 0, 0).0 > 0 {
                DispatchMessageW(&msg);
            }
        }
    });
    let hwnd = receiver.recv().ok()??;
    Some(HWND(hwnd as *mut c_void))
}

fn wait_until(limit: Duration, done: impl Fn() -> bool) -> bool {
    let started = Instant::now();
    while !done() {
        if started.elapsed() > limit {
            return false;
        }
        thread::sleep(Duration::from_millis(20));
    }
    true
}

/// Reads both buttons, because Windows can have them swapped.
fn button_down() -> bool {
    // SAFETY: reads the state of two keys.
    unsafe {
        GetAsyncKeyState(i32::from(VK_LBUTTON.0)) < 0
            || GetAsyncKeyState(i32::from(VK_RBUTTON.0)) < 0
    }
}

/// Lets go of a held button when an assertion fails.
struct StopOnDrop;

impl Drop for StopOnDrop {
    fn drop(&mut self) {
        trigger_operator_stop();
    }
}

#[test]
fn pointer_steps_pass_the_pause_and_no_button_stays_down() {
    std::env::set_var("BROWX_DESKTOP_HUMAN_IDLE_MS", PAUSE_MS.to_string());
    enable_per_monitor_dpi().expect("DPI awareness");
    let short = Duration::from_secs(2);
    let front = open_window().filter(|hwnd| {
        // SAFETY: reads the foreground window.
        wait_until(short, || unsafe { GetForegroundWindow() } == *hwnd)
    });
    let Some(hwnd) = front else {
        eprintln!("SKIPPED: no interactive desktop where a test window can come to the front");
        return;
    };
    let idle = || human_idle_ms().expect("idle time");
    if !wait_until(Duration::from_secs(30), || idle() > PAUSE_MS + 200) {
        eprintln!("SKIPPED: the mouse or keyboard is in use");
        return;
    }

    let _stop = StopOnDrop;
    let backend = WindowsBackend::new();
    let target = DesktopInputTarget {
        pid: std::process::id(),
        window_id: (hwnd.0 as usize).to_string(),
    };
    let send = |kind, x: i32| -> HelperResult<()> {
        backend.pointer(
            &target,
            &DesktopPointerEvent {
                kind,
                at: NativePoint {
                    x: f64::from(LEFT + x),
                    y: f64::from(TOP + 50),
                },
                button: DesktopMouseButton::Left,
            },
        )
    };

    let idle_before = idle();
    for (kind, x) in [
        (DesktopPointerKind::Down, 50),
        (DesktopPointerKind::Move, 90),
        (DesktopPointerKind::Up, 130),
    ] {
        send(kind, x).unwrap_or_else(|err| panic!("{kind:?} was refused: {err:?}"));
        let now = idle();
        assert!(
            now >= idle_before,
            "{kind:?}: {now} ms after {idle_before} ms"
        );
    }
    assert!(wait_until(short, || !button_down()));

    // A release outside the window refuses, and the button goes up all the same.
    send(DesktopPointerKind::Down, 50).expect("second press");
    assert!(wait_until(short, button_down));
    let refused = send(DesktopPointerKind::Up, SIZE + 50).unwrap_err();
    assert_eq!(refused.code, DESKTOP_POINT_NOT_IN_TARGET);
    assert!(wait_until(short, || !button_down()));

    // The end of the connection lets it go too.
    send(DesktopPointerKind::Down, 50).expect("press before the close");
    assert!(wait_until(short, button_down));
    backend.close().expect("close");
    assert!(wait_until(short, || !button_down()));

    // So does a Stop while the button is down. Stop stays set, so it goes last.
    send(DesktopPointerKind::Down, 50).expect("third press");
    assert!(wait_until(short, button_down));
    trigger_operator_stop();
    assert!(wait_until(short, || !button_down()));
    let refused = send(DesktopPointerKind::Up, 50).unwrap_err();
    assert_eq!(refused.code, DESKTOP_STOPPED_BY_OPERATOR);
}
