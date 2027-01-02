//! Live Windows E2E + stress tests driving the real `browxai-desktop-helper`
//! `pipe-listen`, `pipe-read-endpoint`, and `pipe-connect` subcommands:
//! 1. 12 concurrent verified clients + `ERROR_NO_DATA` early disconnect + zero cross-talk
//! 2. `pipe-connect` exits promptly (< 3s) with idle open stdin when server dies (Fix B1)
//! 3. `pipe-listen` relay thread times out and closes client cleanly when daemon drops accept (Fix B2)
//! 4. Second `pipe-listen` refuses fail-closed without clobbering a live `pipe-endpoint.json` (Fix B6)
//! 5. A client that reads after the daemon closed still gets every byte, and holds no relay slot

#![cfg(windows)]

use std::fs::OpenOptions;
use std::io::{BufRead, BufReader, Read, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

use browxai_desktop_backend_windows::endpoint::{parse_pipe_endpoint_json, PipeEndpointRecord};
use browxai_desktop_backend_windows::pipe::client::connect_named_pipe_verified_with_start_time;
use browxai_desktop_backend_windows::pipe::server::{current_user_sid, generate_nonce_hex};
use browxai_desktop_backend_windows::pipe::{pipe_name_for_role, sid_hash, PipeRole};
use browxai_desktop_backend_windows::pipe_listener::{parse_listener_event_json, ListenerEvent};

fn spawn_listener(
    pipe_name: &str,
    daemon_pid: u32,
    ep_path: &std::path::Path,
    accept_timeout_ms: Option<u32>,
) -> (
    Child,
    ChildStdin,
    BufReader<std::process::ChildStdout>,
    u32,
    u64,
) {
    let helper_exe = env!("CARGO_BIN_EXE_browxai-desktop-helper");
    let mut cmd = Command::new(helper_exe);
    cmd.args([
        "pipe-listen",
        "--pipe",
        pipe_name,
        "--daemon-pid",
        &daemon_pid.to_string(),
        "--endpoint-file",
        ep_path.to_str().expect("utf8 path"),
        "--started-at",
        "2026-12-10T10:00:00Z",
    ]);
    if let Some(ms) = accept_timeout_ms {
        cmd.args(["--daemon-accept-timeout-ms", &ms.to_string()]);
    }
    let mut child = cmd
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn pipe-listen");

    let child_pid = child.id();
    let child_stdin = child.stdin.take().expect("stdin");
    let child_stdout = child.stdout.take().expect("stdout");
    let mut stdout_reader = BufReader::new(child_stdout);

    let mut first_line = String::new();
    stdout_reader
        .read_line(&mut first_line)
        .expect("read Listening event");
    let listening = parse_listener_event_json(first_line.trim()).expect("parse Listening JSON");
    let (listener_pid, listener_start_time) = match listening {
        ListenerEvent::Listening {
            pipe,
            listener_pid,
            process_start_time,
        } => {
            assert_eq!(pipe, pipe_name);
            assert_eq!(listener_pid, child_pid);
            (
                listener_pid,
                process_start_time
                    .parse::<u64>()
                    .expect("u64 process_start_time"),
            )
        }
        other => panic!("expected Listening event, got {other:?}"),
    };
    (
        child,
        child_stdin,
        stdout_reader,
        listener_pid,
        listener_start_time,
    )
}

#[test]
fn real_pipe_listen_handles_early_disconnect_and_12_concurrent_clients_without_crosstalk() {
    let helper_exe = env!("CARGO_BIN_EXE_browxai-desktop-helper");
    let sid = current_user_sid().expect("current_user_sid");
    let sid_hash_val = sid_hash(&sid).expect("sid_hash");
    let nonce = generate_nonce_hex().expect("nonce");
    let pipe_name = pipe_name_for_role(PipeRole::Daemon, &sid, &nonce).expect("pipe name");
    let self_pid = std::process::id();

    let temp_root = std::env::temp_dir().join(format!("browxai-e2e-stress-{nonce}"));
    let ep_path = temp_root
        .join("Browxai")
        .join("run")
        .join("pipe-endpoint.json");

    let (mut child, child_stdin, mut stdout_reader, listener_pid, listener_start_time) =
        spawn_listener(&pipe_name, self_pid, &ep_path, None);

    // Verify `pipe-read-endpoint` CLI returns the exact verified endpoint record.
    let read_out = Command::new(helper_exe)
        .args([
            "pipe-read-endpoint",
            "--path",
            ep_path.to_str().expect("utf8 path"),
        ])
        .output()
        .expect("run pipe-read-endpoint");
    assert!(
        read_out.status.success(),
        "pipe-read-endpoint failed: {}",
        String::from_utf8_lossy(&read_out.stderr)
    );
    let ep_rec: PipeEndpointRecord =
        parse_pipe_endpoint_json(&read_out.stdout, Some(&sid_hash_val))
            .expect("parse endpoint json");
    assert_eq!(ep_rec.pipe, pipe_name);
    assert_eq!(ep_rec.pid, listener_pid);
    assert_eq!(ep_rec.process_start_time, listener_start_time.to_string());

    let accept_thread = thread::spawn(move || {
        let mut workers = Vec::new();
        let mut line = String::new();
        loop {
            line.clear();
            match stdout_reader.read_line(&mut line) {
                Ok(0) | Err(_) => break,
                Ok(_) => {
                    let trimmed = line.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    if let Ok(ListenerEvent::Accept { pipe, .. }) =
                        parse_listener_event_json(trimmed)
                    {
                        workers.push(thread::spawn(move || {
                            let Ok(mut conn) = connect_named_pipe_verified_with_start_time(
                                &pipe,
                                Some(listener_pid),
                                Some(listener_start_time),
                            ) else {
                                return;
                            };
                            let mut buf = [0u8; 4096];
                            let mut acc = Vec::new();
                            while let Ok(n) = conn.read(&mut buf) {
                                if n == 0 {
                                    break;
                                }
                                acc.extend_from_slice(&buf[..n]);
                                if acc.contains(&b'\n') {
                                    break;
                                }
                            }
                            if !acc.is_empty() {
                                let mut resp = b"echo:".to_vec();
                                resp.extend_from_slice(&acc);
                                let _ = conn.write_all(&resp);
                                let _ = conn.flush();
                            }
                        }));
                    }
                }
            }
        }
        for w in workers {
            let _ = w.join();
        }
    });

    // Immediate connect-and-close (ERROR_NO_DATA / early disconnect).
    if let Ok(early) = OpenOptions::new().read(true).write(true).open(&pipe_name) {
        drop(early);
    }

    // 12 concurrent verified clients exchanging tagged payloads simultaneously.
    const CLIENTS: usize = 12;
    let mut client_threads = Vec::with_capacity(CLIENTS);
    for idx in 0..CLIENTS {
        let p = pipe_name.clone();
        client_threads.push(thread::spawn(move || {
            let mut client = connect_named_pipe_verified_with_start_time(
                &p,
                Some(listener_pid),
                Some(listener_start_time),
            )
            .expect("verified client connect");
            let tag = format!("client-{idx:02}-payload-{:08x}\n", idx * 0x10101 + 7);
            client.write_all(tag.as_bytes()).expect("client write");
            client.flush().expect("client flush");
            let mut resp = Vec::new();
            let mut buf = [0u8; 256];
            while let Ok(n) = client.read(&mut buf) {
                if n == 0 {
                    break;
                }
                resp.extend_from_slice(&buf[..n]);
                if resp.contains(&b'\n') {
                    break;
                }
            }
            let expected = format!("echo:{tag}");
            assert_eq!(
                String::from_utf8_lossy(&resp),
                expected,
                "cross-talk or payload corruption on client {idx}"
            );
        }));
    }

    for ct in client_threads {
        ct.join().expect("client thread passed");
    }

    drop(child_stdin);
    let status = child.wait().expect("wait listener");
    assert!(status.success(), "listener exited non-zero: {status}");
    accept_thread.join().expect("accept thread");
    assert!(
        !ep_path.exists(),
        "pipe-endpoint.json must be cleaned up on listener exit"
    );
    let _ = std::fs::remove_dir_all(&temp_root);
}

#[test]
fn late_readers_get_the_last_bytes_and_hold_no_relay_slot() {
    // More clients than the listener relays at once (32).
    const CLIENTS: usize = 40;
    let sid = current_user_sid().expect("current_user_sid");
    let nonce = generate_nonce_hex().expect("nonce");
    let pipe_name = pipe_name_for_role(PipeRole::Daemon, &sid, &nonce).expect("pipe name");
    let temp_root = std::env::temp_dir().join(format!("browxai-e2e-late-{nonce}"));
    let ep_path = temp_root
        .join("Browxai")
        .join("run")
        .join("pipe-endpoint.json");
    let (mut child, child_stdin, mut stdout_reader, listener_pid, listener_start_time) =
        spawn_listener(&pipe_name, std::process::id(), &ep_path, None);

    let mut clients = Vec::with_capacity(CLIENTS);
    for idx in 0..CLIENTS {
        let mut client = connect_named_pipe_verified_with_start_time(
            &pipe_name,
            Some(listener_pid),
            Some(listener_start_time),
        )
        .expect("client connect");
        client.write_all(b"?").expect("client write");
        let mut line = String::new();
        stdout_reader.read_line(&mut line).expect("accept event");
        let Ok(ListenerEvent::Accept { pipe, .. }) = parse_listener_event_json(line.trim()) else {
            panic!("client {idx} was not relayed: {line:?}");
        };
        let mut daemon = connect_named_pipe_verified_with_start_time(
            &pipe,
            Some(listener_pid),
            Some(listener_start_time),
        )
        .expect("daemon connect");
        // The client's byte arriving means the relay runs both ways.
        daemon.read_exact(&mut [0u8; 1]).expect("daemon read");
        // Write and close at once. The client has read nothing yet and stays open.
        daemon
            .write_all(format!("last-{idx}\n").as_bytes())
            .expect("daemon write");
        drop(daemon);
        clients.push(client);
        thread::sleep(Duration::from_millis(50));
    }

    for (idx, mut client) in clients.into_iter().enumerate() {
        let mut got = String::new();
        client.read_to_string(&mut got).expect("late read");
        assert_eq!(got, format!("last-{idx}\n"));
    }

    drop(child_stdin);
    assert!(child.wait().expect("wait listener").success());
    let _ = std::fs::remove_dir_all(&temp_root);
}

#[test]
fn pipe_connect_exits_promptly_when_server_process_dies_with_open_stdin() {
    let helper_exe = env!("CARGO_BIN_EXE_browxai-desktop-helper");
    let sid = current_user_sid().expect("current_user_sid");
    let nonce = generate_nonce_hex().expect("nonce");
    let pipe_name = pipe_name_for_role(PipeRole::Daemon, &sid, &nonce).expect("pipe name");
    let self_pid = std::process::id();

    let temp_root = std::env::temp_dir().join(format!("browxai-e2e-kill-{nonce}"));
    let ep_path = temp_root
        .join("Browxai")
        .join("run")
        .join("pipe-endpoint.json");

    let (mut server, _server_stdin, mut stdout_reader, listener_pid, listener_start_time) =
        spawn_listener(&pipe_name, self_pid, &ep_path, None);

    // Accept one connection on the daemon side and hold it open until the listener dies.
    let accept_thread = thread::spawn(move || {
        let mut line = String::new();
        if stdout_reader.read_line(&mut line).is_ok() {
            if let Ok(ListenerEvent::Accept { pipe, .. }) = parse_listener_event_json(line.trim()) {
                if let Ok(mut conn) = connect_named_pipe_verified_with_start_time(
                    &pipe,
                    Some(listener_pid),
                    Some(listener_start_time),
                ) {
                    let mut buf = [0u8; 64];
                    let _ = conn.read(&mut buf);
                }
            }
        }
    });

    // Spawn real `pipe-connect` and KEEP its stdin open (simulating idle Node client).
    let mut client_proc = Command::new(helper_exe)
        .args([
            "pipe-connect",
            "--pipe",
            &pipe_name,
            "--expected-pid",
            &listener_pid.to_string(),
            "--expected-start-time",
            &listener_start_time.to_string(),
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn pipe-connect");

    let _keep_stdin_open = client_proc.stdin.take().expect("client stdin");
    let mut client_stderr = BufReader::new(client_proc.stderr.take().expect("client stderr"));
    let mut marker_line = String::new();
    client_stderr
        .read_line(&mut marker_line)
        .expect("read verified marker");
    assert!(
        marker_line.contains("browxai-pipe-connect: verified"),
        "expected verified marker, got: {marker_line}"
    );

    // Kill the server abruptly while pipe-connect stdin is still open and blocked in ReadFile!
    let _ = server.kill();
    let _ = server.wait();
    let _ = accept_thread.join();

    // pipe-connect MUST exit promptly (< 3s) without hanging on stdin!
    let start = Instant::now();
    let exited = loop {
        if let Some(status) = client_proc.try_wait().expect("try_wait pipe-connect") {
            break Some(status);
        }
        if start.elapsed() > Duration::from_secs(3) {
            let _ = client_proc.kill();
            let _ = client_proc.wait();
            break None;
        }
        thread::sleep(Duration::from_millis(25));
    };
    assert!(
        exited.is_some(),
        "pipe-connect hung for >3s after server process exited while stdin stayed open"
    );
    let _ = std::fs::remove_dir_all(&temp_root);
}

#[test]
fn pipe_listen_relay_thread_times_out_cleanly_when_daemon_drops_accept() {
    let sid = current_user_sid().expect("current_user_sid");
    let nonce = generate_nonce_hex().expect("nonce");
    let pipe_name = pipe_name_for_role(PipeRole::Daemon, &sid, &nonce).expect("pipe name");
    let self_pid = std::process::id();

    let temp_root = std::env::temp_dir().join(format!("browxai-e2e-timeout-{nonce}"));
    let ep_path = temp_root
        .join("Browxai")
        .join("run")
        .join("pipe-endpoint.json");

    // 400ms bounded daemon-accept timeout; we deliberately NEVER dial the internal pipe.
    let (mut server, server_stdin, _stdout_reader, listener_pid, listener_start_time) =
        spawn_listener(&pipe_name, self_pid, &ep_path, Some(400));

    let mut client = connect_named_pipe_verified_with_start_time(
        &pipe_name,
        Some(listener_pid),
        Some(listener_start_time),
    )
    .expect("verified client connect");

    // Reading from client must see EOF within < 2s once the 400ms relay accept timeout fires.
    let start = Instant::now();
    let mut buf = [0u8; 32];
    let res = client.read(&mut buf);
    let elapsed = start.elapsed();
    assert!(
        matches!(res, Ok(0) | Err(_)),
        "expected client disconnect after relay timeout, got {res:?}"
    );
    assert!(
        elapsed < Duration::from_secs(2),
        "relay timeout took too long: {elapsed:?}"
    );

    drop(server_stdin);
    let _ = server.wait();
    let _ = std::fs::remove_dir_all(&temp_root);
}

#[test]
fn second_pipe_listen_refuses_without_clobbering_live_endpoint_file() {
    let helper_exe = env!("CARGO_BIN_EXE_browxai-desktop-helper");
    let sid = current_user_sid().expect("current_user_sid");
    let sid_hash_val = sid_hash(&sid).expect("sid_hash");
    let nonce1 = generate_nonce_hex().expect("nonce1");
    let nonce2 = generate_nonce_hex().expect("nonce2");
    let pipe1 = pipe_name_for_role(PipeRole::Daemon, &sid, &nonce1).expect("pipe1");
    let pipe2 = pipe_name_for_role(PipeRole::Daemon, &sid, &nonce2).expect("pipe2");
    let self_pid = std::process::id();

    let temp_root = std::env::temp_dir().join(format!("browxai-e2e-dual-{nonce1}"));
    let ep_path = temp_root
        .join("Browxai")
        .join("run")
        .join("pipe-endpoint.json");

    let (mut server1, server1_stdin, _stdout1, listener1_pid, listener1_start) =
        spawn_listener(&pipe1, self_pid, &ep_path, None);

    // Attempt to start a SECOND listener targeting the same endpoint file while server1 is alive!
    let second_out = Command::new(helper_exe)
        .args([
            "pipe-listen",
            "--pipe",
            &pipe2,
            "--daemon-pid",
            &self_pid.to_string(),
            "--endpoint-file",
            ep_path.to_str().expect("utf8 path"),
            "--started-at",
            "2026-12-10T10:05:00Z",
        ])
        .output()
        .expect("run second pipe-listen");
    assert!(
        !second_out.status.success(),
        "second listener must fail closed while first listener is alive"
    );
    let stderr = String::from_utf8_lossy(&second_out.stderr);
    assert!(
        stderr.contains("windows-app-listener-already-running"),
        "expected windows-app-listener-already-running, got: {stderr}"
    );

    // First listener's endpoint file MUST remain intact and still point to server1!
    let read_out = Command::new(helper_exe)
        .args([
            "pipe-read-endpoint",
            "--path",
            ep_path.to_str().expect("utf8 path"),
        ])
        .output()
        .expect("read endpoint after refused second listener");
    assert!(read_out.status.success());
    let ep_rec = parse_pipe_endpoint_json(&read_out.stdout, Some(&sid_hash_val))
        .expect("parse live endpoint");
    assert_eq!(ep_rec.pipe, pipe1);
    assert_eq!(ep_rec.pid, listener1_pid);
    assert_eq!(ep_rec.process_start_time, listener1_start.to_string());

    drop(server1_stdin);
    let _ = server1.wait();
    let _ = std::fs::remove_dir_all(&temp_root);
}

#[test]
fn pipe_connect_drains_delayed_server_response_after_stdin_eof() {
    let helper_exe = env!("CARGO_BIN_EXE_browxai-desktop-helper");
    let sid = current_user_sid().expect("current_user_sid");
    let nonce = generate_nonce_hex().expect("nonce");
    let pipe_name = pipe_name_for_role(PipeRole::Daemon, &sid, &nonce).expect("pipe name");
    let self_pid = std::process::id();

    let temp_root = std::env::temp_dir().join(format!("browxai-e2e-halfclose-{nonce}"));
    let ep_path = temp_root
        .join("Browxai")
        .join("run")
        .join("pipe-endpoint.json");

    let (mut server, server_stdin, mut stdout_reader, listener_pid, listener_start_time) =
        spawn_listener(&pipe_name, self_pid, &ep_path, None);

    // Daemon reads client request, waits 250ms AFTER client closed stdin, then sends delayed response and closes.
    let accept_thread = thread::spawn(move || {
        let mut line = String::new();
        if stdout_reader.read_line(&mut line).is_ok() {
            if let Ok(ListenerEvent::Accept { pipe, .. }) = parse_listener_event_json(line.trim()) {
                if let Ok(mut conn) = connect_named_pipe_verified_with_start_time(
                    &pipe,
                    Some(listener_pid),
                    Some(listener_start_time),
                ) {
                    let mut buf = [0u8; 64];
                    let mut acc = Vec::new();
                    while let Ok(n) = conn.read(&mut buf) {
                        if n == 0 {
                            break;
                        }
                        acc.extend_from_slice(&buf[..n]);
                        if acc.contains(&b'\n') {
                            break;
                        }
                    }
                    assert_eq!(acc, b"half-close-req\n");
                    thread::sleep(Duration::from_millis(250));
                    let _ = conn.write_all(b"delayed-pong\n");
                    let _ = conn.flush();
                }
            }
        }
    });

    let mut client_proc = Command::new(helper_exe)
        .args([
            "pipe-connect",
            "--pipe",
            &pipe_name,
            "--expected-pid",
            &listener_pid.to_string(),
            "--expected-start-time",
            &listener_start_time.to_string(),
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn pipe-connect");

    let mut client_stderr = BufReader::new(client_proc.stderr.take().expect("stderr"));
    let mut marker = String::new();
    client_stderr.read_line(&mut marker).expect("marker");
    assert!(marker.contains("browxai-pipe-connect: verified"));

    // Write request and IMMEDIATELY close stdin (half-close)!
    {
        let mut client_stdin = client_proc.stdin.take().expect("stdin");
        client_stdin
            .write_all(b"half-close-req\n")
            .expect("write req");
        client_stdin.flush().expect("flush req");
    }

    // Read stdout until EOF: MUST receive the complete delayed server response before exit!
    let mut out = String::new();
    client_proc
        .stdout
        .take()
        .expect("stdout")
        .read_to_string(&mut out)
        .expect("read stdout");
    let status = client_proc.wait().expect("wait pipe-connect");
    assert!(status.success(), "pipe-connect failed: {status}");
    assert_eq!(out, "delayed-pong\n");

    drop(server_stdin);
    let _ = server.wait();
    let _ = accept_thread.join();
    let _ = std::fs::remove_dir_all(&temp_root);
}
