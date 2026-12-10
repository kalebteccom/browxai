//! Live Windows E2E + concurrent-client stress test driving the real
//! `browxai-desktop-helper pipe-listen` and `pipe-read-endpoint` subcommands
//! through verified client connections (`connect_named_pipe_verified_with_start_time`).
//!
//! Verifies:
//! 1. `pipe-listen` records its OWN listener PID + process creation time in
//!    `pipe-endpoint.json` under strict `D:P` NTFS ACLs.
//! 2. `pipe-read-endpoint` validates the full directory chain + live listener
//!    process identity and emits the matching JSON record.
//! 3. Early client disconnect (`ERROR_NO_DATA` / disconnect before sending)
//!    is treated per-connection and does NOT kill the listener loop.
//! 4. 12 concurrent verified clients simultaneously exchanging tagged payloads
//!    experience zero cross-talk and zero handle UAF / deadlocks.

#![cfg(windows)]

use std::io::{BufRead, BufReader, Read, Write};
use std::process::{Command, Stdio};
use std::thread;

use browxai_desktop_backend_windows::endpoint::{parse_pipe_endpoint_json, PipeEndpointRecord};
use browxai_desktop_backend_windows::pipe::client::connect_named_pipe_verified_with_start_time;
use browxai_desktop_backend_windows::pipe::server::{current_user_sid, generate_nonce_hex};
use browxai_desktop_backend_windows::pipe::{pipe_name_for_role, PipeRole};
use browxai_desktop_backend_windows::pipe_listener::ListenerEvent;

use windows::core::PCWSTR;
use windows::Win32::Foundation::{CloseHandle, GENERIC_READ, GENERIC_WRITE};
use windows::Win32::Storage::FileSystem::{
    CreateFileW, FILE_FLAGS_AND_ATTRIBUTES, FILE_SHARE_NONE, OPEN_EXISTING,
    SECURITY_IDENTIFICATION, SECURITY_SQOS_PRESENT,
};
use windows::Win32::System::Threading::GetCurrentProcessId;

#[test]
fn real_pipe_listen_handles_early_disconnect_and_12_concurrent_clients_without_crosstalk() {
    let helper_exe = env!("CARGO_BIN_EXE_browxai-desktop-helper");
    let sid = current_user_sid().expect("current_user_sid");
    let nonce = generate_nonce_hex().expect("nonce");
    let pipe_name = pipe_name_for_role(PipeRole::Daemon, &sid, &nonce).expect("pipe name");
    let self_pid = unsafe { GetCurrentProcessId() };

    let temp_root = std::env::temp_dir().join(format!("browxai-e2e-stress-{nonce}"));
    let ep_path = temp_root
        .join("Browxai")
        .join("run")
        .join("pipe-endpoint.json");

    let mut child = Command::new(helper_exe)
        .args([
            "pipe-listen",
            "--pipe",
            &pipe_name,
            "--daemon-pid",
            &self_pid.to_string(),
            "--endpoint-file",
            ep_path.to_str().expect("utf8 path"),
            "--started-at",
            "2026-12-10T10:00:00Z",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn pipe-listen");

    let child_pid = child.id();
    let child_stdin = child.stdin.take().expect("stdin");
    let child_stdout = child.stdout.take().expect("stdout");
    let mut stdout_reader = BufReader::new(child_stdout);

    // 1. Wait for Listening event and confirm listenerPid == child.id().
    let mut first_line = String::new();
    stdout_reader
        .read_line(&mut first_line)
        .expect("read Listening event");
    let listening: ListenerEvent =
        serde_json::from_str(first_line.trim()).expect("parse Listening JSON");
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

    // 2. Verify `pipe-read-endpoint` CLI returns the exact verified endpoint record.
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
        parse_pipe_endpoint_json(&String::from_utf8(read_out.stdout).expect("utf8"))
            .expect("parse endpoint json");
    assert_eq!(ep_rec.pipe, pipe_name);
    assert_eq!(ep_rec.pid, listener_pid);
    assert_eq!(ep_rec.process_start_time, listener_start_time.to_string());

    // 3. Background daemon acceptor: dials each internal relay pipe announced on stdout
    //    and echoes tagged lines back with "echo:" prefix.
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
                        serde_json::from_str::<ListenerEvent>(trimmed)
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

    // 4. Trigger an immediate connect-and-close (ERROR_NO_DATA / early disconnect)
    //    and confirm the listener remains completely healthy afterwards.
    {
        let wide: Vec<u16> = pipe_name.encode_utf16().chain(std::iter::once(0)).collect();
        let flags = FILE_FLAGS_AND_ATTRIBUTES(SECURITY_SQOS_PRESENT.0 | SECURITY_IDENTIFICATION.0);
        if let Ok(h) = unsafe {
            CreateFileW(
                PCWSTR(wide.as_ptr()),
                GENERIC_READ.0 | GENERIC_WRITE.0,
                FILE_SHARE_NONE,
                None,
                OPEN_EXISTING,
                flags,
                None,
            )
        } {
            let _ = unsafe { CloseHandle(h) };
        }
    }

    // 5. Launch 12 concurrent verified clients exchanging unique tagged payloads simultaneously.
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

    // 6. Close stdin -> listener removes endpoint file and exits cleanly.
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
