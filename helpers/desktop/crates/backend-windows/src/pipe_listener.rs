//! Hardened multi-client Windows daemon named-pipe listener (RFC 0028 section 5.2).
//!
//! Creates the external daemon pipe with strict `O:<sid>D:P(A;;GA;;;<sid>)`,
//! `PIPE_REJECT_REMOTE_CLIENTS`, `FILE_FLAG_FIRST_PIPE_INSTANCE` (anti-squat),
//! and `FILE_FLAG_OVERLAPPED`, verifies every connecting client via
//! `GetNamedPipeClientProcessId` (with OpenProcess + re-query TOCTOU guard,
//! SID, logon session, integrity level, non-restricted token, and
//! non-AppContainer checks) BEFORE reading a single byte, records the
//! listener's own PID and creation timestamp in `pipe-endpoint.json`, and
//! relays each verified client to the parent Node daemon over a one-shot
//! private relay pipe restricted strictly to `daemon_pid`.
//!
//! Relay concurrency safety: both relay threads share `Arc<HandleGuard>` and
//! wake peers with `CancelIoEx` before joining; handles are closed ONLY after
//! both threads exit (zero UAF or handle-reuse cross-talk).

use serde::{Deserialize, Serialize};

use crate::pipe::{parse_hardened_pipe_name, sid_hash, PipeRole};

/// Control event emitted line-by-line on stdout by `pipe-listen` to the parent daemon.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "event", rename_all = "camelCase")]
pub enum ListenerEvent {
    Listening {
        pipe: String,
        #[serde(rename = "listenerPid")]
        listener_pid: u32,
        #[serde(rename = "processStartTime")]
        process_start_time: String,
    },
    Accept {
        pipe: String,
        #[serde(rename = "clientPid")]
        client_pid: u32,
    },
}

/// Parse a JSON line emitted by `pipe-listen` stdout.
pub fn parse_listener_event_json(line: &str) -> Result<ListenerEvent, String> {
    serde_json::from_str(line).map_err(|e| format!("failed to parse listener event JSON: {e}"))
}

/// Validate that a daemon listen pipe matches `\\.\pipe\browxai-daemon-<sid-hash>-<nonce>`
/// for `owner_sid` (rejecting predictable names or cross-user SID hashes).
pub fn validate_daemon_listen_pipe(pipe_name: &str, owner_sid: &str) -> Result<String, String> {
    let (role, pipe_sid_hash, _nonce) = parse_hardened_pipe_name(pipe_name)?;
    if role != PipeRole::Daemon {
        return Err("hardened daemon listener requires a daemon-role pipe path.".to_string());
    }
    let expected_hash = sid_hash(owner_sid)?;
    if pipe_sid_hash != expected_hash {
        return Err(
            "hardened daemon listener pipe SID hash does not match current user.".to_string(),
        );
    }
    Ok(expected_hash)
}

#[cfg(windows)]
pub mod win32_listener {
    use std::io::{self, Read, Write};
    use std::path::Path;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex};
    use std::thread;
    use std::time::Duration;

    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{GetLastError, INVALID_HANDLE_VALUE};
    use windows::Win32::Security::SECURITY_ATTRIBUTES;
    use windows::Win32::Storage::FileSystem::{
        FILE_FLAG_FIRST_PIPE_INSTANCE, FILE_FLAG_OVERLAPPED, PIPE_ACCESS_DUPLEX,
    };
    use windows::Win32::System::Pipes::{
        CreateNamedPipeW, DisconnectNamedPipe, PIPE_READMODE_BYTE, PIPE_REJECT_REMOTE_CLIENTS,
        PIPE_TYPE_BYTE, PIPE_UNLIMITED_INSTANCES, PIPE_WAIT,
    };
    use windows::Win32::System::Threading::GetCurrentProcessId;
    use windows::Win32::System::IO::CancelIoEx;

    use crate::endpoint::win32_fs::{
        acquire_endpoint_mutex, read_endpoint_file_verified, write_endpoint_file_atomic,
        EndpointFileGuard,
    };
    use crate::endpoint::{PipeEndpointRecord, PIPE_ENDPOINT_VERSION};
    use crate::pipe::server::{
        build_pipe_owner_only_sd, connect_named_pipe_overlapped,
        connect_named_pipe_overlapped_timeout, current_process_creation_time_100ns,
        current_user_sid, generate_nonce_hex, new_manual_event, signal_stop_event, to_wide_nul,
        verify_client_sid, verify_pipe_handle_security_descriptor, HandleGuard,
        OverlappedAcceptOutcome, OverlappedPipeStream,
    };
    use crate::pipe::{pipe_name_for_role, redacted_pipe_label, PipeInstanceMode, PipeRole};

    use super::{validate_daemon_listen_pipe, ListenerEvent};

    /// Default bounded wait for the parent Node daemon to dial an announced
    /// internal relay pipe before closing the client handle and exiting the relay thread.
    pub const DEFAULT_DAEMON_ACCEPT_TIMEOUT_MS: u32 = 5_000;

    /// Maximum consecutive retries to recreate the listening pipe instance
    /// before failing closed.
    const MAX_PIPE_RECREATE_RETRIES: u32 = 30;

    /// Maximum number of concurrent client-to-daemon pipe relay threads.
    pub const MAX_CONCURRENT_RELAYS: usize = 32;

    struct RelaySlot(Arc<AtomicUsize>);

    impl Drop for RelaySlot {
        fn drop(&mut self) {
            self.0.fetch_sub(1, Ordering::AcqRel);
        }
    }

    fn try_acquire_relay(counter: &Arc<AtomicUsize>) -> Option<RelaySlot> {
        let mut current = counter.load(Ordering::Acquire);
        loop {
            if current >= MAX_CONCURRENT_RELAYS {
                return None;
            }
            match counter.compare_exchange_weak(
                current,
                current + 1,
                Ordering::AcqRel,
                Ordering::Acquire,
            ) {
                Ok(_) => return Some(RelaySlot(Arc::clone(counter))),
                Err(observed) => current = observed,
            }
        }
    }

    fn create_hardened_pipe_instance(
        pipe_name: &str,
        owner_sid: &str,
        first_instance: bool,
        max_instances: u32,
    ) -> Result<HandleGuard, String> {
        // Narrowed multi-instance pipe DACL (0x0012019f): omits WRITE_DAC, WRITE_OWNER, and DELETE
        // while allowing multi-instance CreateNamedPipeW and Node libuv internal connect.
        let sd_guard = build_pipe_owner_only_sd(owner_sid, PipeInstanceMode::MultiInstance)?;
        let sa = SECURITY_ATTRIBUTES {
            nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: sd_guard.0 .0,
            bInheritHandle: false.into(),
        };
        let pipe_wide = to_wide_nul(pipe_name);
        let open_mode = if first_instance {
            PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE | FILE_FLAG_OVERLAPPED
        } else {
            PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED
        };
        // SAFETY: `pipe_wide` is NUL-terminated UTF-16 and `sa` carries our strict D:P DACL.
        let handle = unsafe {
            CreateNamedPipeW(
                PCWSTR(pipe_wide.as_ptr()),
                open_mode,
                PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
                max_instances,
                64 * 1024,
                64 * 1024,
                0,
                Some(&sa),
            )
        };
        drop(sd_guard);
        if handle == INVALID_HANDLE_VALUE || handle.is_invalid() {
            let err = unsafe { GetLastError() };
            let label = redacted_pipe_label(pipe_name);
            return Err(format!(
                "windows-app-pipe-error: CreateNamedPipeW({label}) failed (err={}).",
                err.0
            ));
        }
        let guard = HandleGuard(handle);
        // Verify the live kernel object security descriptor right after creation;
        // on any mismatch `guard` closes the handle and fails closed.
        verify_pipe_handle_security_descriptor(
            guard.0,
            owner_sid,
            PipeInstanceMode::MultiInstance,
        )?;
        Ok(guard)
    }

    fn emit_event(stdout_lock: &Arc<Mutex<()>>, event: &ListenerEvent) -> Result<(), String> {
        let line = serde_json::to_string(event)
            .map_err(|e| format!("failed to serialize listener event: {e}"))?;
        let _guard = stdout_lock
            .lock()
            .map_err(|_| "stdout mutex poisoned.".to_string())?;
        let mut out = io::stdout().lock();
        out.write_all(line.as_bytes())
            .and_then(|()| out.write_all(b"\n"))
            .and_then(|()| out.flush())
            .map_err(|e| format!("failed to emit listener event: {e}"))
    }

    fn copy_loop(src: &Arc<HandleGuard>, dst: &Arc<HandleGuard>, stop: &Arc<HandleGuard>) {
        let mut reader = OverlappedPipeStream(src.0);
        let mut writer = OverlappedPipeStream(dst.0);
        let mut buf = [0u8; 16 * 1024];
        loop {
            match reader.read_with_stop(&mut buf, stop.0) {
                Ok(0) => break,
                Ok(n) => {
                    if writer.write_all_with_stop(&buf[..n], stop.0).is_err() {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
    }

    fn relay_client_to_daemon(
        client_pipe: HandleGuard,
        client_pid: u32,
        owner_sid: String,
        daemon_pid: u32,
        daemon_accept_timeout_ms: u32,
        stdout_lock: Arc<Mutex<()>>,
    ) {
        let nonce = match generate_nonce_hex() {
            Ok(n) => n,
            Err(_) => return,
        };
        let internal_pipe_name = match pipe_name_for_role(PipeRole::Daemon, &owner_sid, &nonce) {
            Ok(p) => p,
            Err(_) => return,
        };
        let daemon_pipe =
            match create_hardened_pipe_instance(&internal_pipe_name, &owner_sid, true, 1) {
                Ok(h) => h,
                Err(_) => return,
            };
        if emit_event(
            &stdout_lock,
            &ListenerEvent::Accept {
                pipe: internal_pipe_name,
                client_pid,
            },
        )
        .is_err()
        {
            let _ = unsafe { DisconnectNamedPipe(client_pipe.0) };
            return;
        }
        match connect_named_pipe_overlapped_timeout(daemon_pipe.0, daemon_accept_timeout_ms) {
            Ok(OverlappedAcceptOutcome::Connected) => {}
            _ => {
                // Bounded timeout or early disconnect: close verified client handle cleanly
                // so relay threads never leak when the daemon drops an accept event.
                let _ = unsafe { DisconnectNamedPipe(client_pipe.0) };
                return;
            }
        }
        // Strictly require the internal relay peer to be `daemon_pid` with matching user SID/IL.
        if verify_client_sid(daemon_pipe.0, Some(daemon_pid)).is_err() {
            let _ = unsafe { DisconnectNamedPipe(daemon_pipe.0) };
            return;
        }

        // Wrap both owned handles and a shared manual-reset stop event in Arc<HandleGuard>:
        // handles CANNOT be closed or reused until BOTH relay threads have exited and joined.
        let client_arc = Arc::new(client_pipe);
        let daemon_arc = Arc::new(daemon_pipe);
        let stop_event = match new_manual_event() {
            Ok(ev) => Arc::new(ev),
            Err(_) => {
                let _ = unsafe { DisconnectNamedPipe(client_arc.0) };
                let _ = unsafe { DisconnectNamedPipe(daemon_arc.0) };
                return;
            }
        };

        let c1 = Arc::clone(&client_arc);
        let d1 = Arc::clone(&daemon_arc);
        let s1 = Arc::clone(&stop_event);
        let t1 = match thread::Builder::new().spawn(move || {
            copy_loop(&c1, &d1, &s1);
            // Signal manual-reset stop event + CancelIoEx so the reverse thread exits
            // deterministically without closing any handle.
            signal_stop_event(s1.0);
            let _ = unsafe { CancelIoEx(d1.0, None) };
        }) {
            Ok(h) => h,
            Err(_) => {
                signal_stop_event(stop_event.0);
                let _ = unsafe { DisconnectNamedPipe(client_arc.0) };
                let _ = unsafe { DisconnectNamedPipe(daemon_arc.0) };
                return;
            }
        };

        let c2 = Arc::clone(&client_arc);
        let d2 = Arc::clone(&daemon_arc);
        let s2 = Arc::clone(&stop_event);
        let t2 = match thread::Builder::new().spawn(move || {
            copy_loop(&d2, &c2, &s2);
            signal_stop_event(s2.0);
            let _ = unsafe { CancelIoEx(c2.0, None) };
        }) {
            Ok(h) => h,
            Err(_) => {
                signal_stop_event(stop_event.0);
                let _ = unsafe { CancelIoEx(client_arc.0, None) };
                let _ = unsafe { CancelIoEx(daemon_arc.0, None) };
                let _ = t1.join();
                let _ = unsafe { DisconnectNamedPipe(client_arc.0) };
                let _ = unsafe { DisconnectNamedPipe(daemon_arc.0) };
                return;
            }
        };

        // Join BOTH threads BEFORE dropping either HandleGuard. Closing the server end
        // without `DisconnectNamedPipe` lets the peer read what was written before the
        // close; a disconnect discards it. These are the last references, so both
        // handles close here and the relay slot frees when this thread returns.
        let _ = t1.join();
        let _ = t2.join();
        drop(client_arc);
        drop(daemon_arc);
        drop(stop_event);
    }

    /// Run the hardened multi-client daemon pipe listener until the parent daemon
    /// closes stdin or terminates (using the default 5s daemon-accept timeout).
    pub fn serve_hardened_daemon_pipe(
        pipe_name: &str,
        daemon_pid: u32,
        endpoint_path: Option<&Path>,
        started_at: &str,
    ) -> Result<(), String> {
        serve_hardened_daemon_pipe_with_timeout(
            pipe_name,
            daemon_pid,
            endpoint_path,
            started_at,
            DEFAULT_DAEMON_ACCEPT_TIMEOUT_MS,
        )
    }

    /// Run the hardened multi-client daemon pipe listener with a bounded timeout
    /// waiting for the daemon to dial each announced internal relay pipe.
    pub fn serve_hardened_daemon_pipe_with_timeout(
        pipe_name: &str,
        daemon_pid: u32,
        endpoint_path: Option<&Path>,
        started_at: &str,
        daemon_accept_timeout_ms: u32,
    ) -> Result<(), String> {
        if daemon_pid == 0 {
            return Err("hardened daemon listener requires a positive daemon PID.".to_string());
        }
        let accept_timeout = daemon_accept_timeout_ms.max(50);
        let own_sid = current_user_sid()?;
        validate_daemon_listen_pipe(pipe_name, &own_sid)?;

        let listener_pid = unsafe { GetCurrentProcessId() };
        let listener_start_time = current_process_creation_time_100ns()?.to_string();

        // Serialize stale-endpoint check + pipe creation + endpoint write with a
        // per-user private-DACL named mutex so concurrent startups never clobber.
        let startup_mutex = if let Some(ep) = endpoint_path {
            Some(acquire_endpoint_mutex(ep, &own_sid)?)
        } else {
            None
        };

        // Refuse to start a second listener while a live listener for this user
        // already holds `pipe-endpoint.json` (never clobber the active endpoint).
        if let Some(ep) = endpoint_path {
            if ep.exists() && read_endpoint_file_verified(ep, &own_sid).is_ok() {
                return Err(
                    "windows-app-listener-already-running: another verified listener is already active."
                        .to_string(),
                );
            }
        }

        let mut current_pipe =
            create_hardened_pipe_instance(pipe_name, &own_sid, true, PIPE_UNLIMITED_INSTANCES)?;

        let _endpoint_guard = if let Some(ep) = endpoint_path {
            // Record the Rust listener's own PID + process start time so client
            // GetNamedPipeServerProcessId pinning matches this exact process.
            let record = PipeEndpointRecord {
                version: PIPE_ENDPOINT_VERSION,
                pipe: pipe_name.to_string(),
                pid: listener_pid,
                process_start_time: listener_start_time.clone(),
                started_at: started_at.to_string(),
            };
            write_endpoint_file_atomic(ep, &record, &own_sid)?;
            Some(EndpointFileGuard(ep.to_path_buf()))
        } else {
            None
        };
        drop(startup_mutex);

        let stdout_lock = Arc::new(Mutex::new(()));
        let cleanup_path = endpoint_path.map(Path::to_path_buf);
        let watchdog_sid = own_sid.clone();
        let watchdog_start_time = listener_start_time.clone();
        let watchdog_stdout_lock = Arc::clone(&stdout_lock);
        thread::Builder::new()
            .spawn(move || {
                let mut stdin = io::stdin().lock();
                let mut sink = [0u8; 64];
                while let Ok(n) = stdin.read(&mut sink) {
                    if n == 0 {
                        break;
                    }
                }
                if let Some(p) = cleanup_path {
                    if let Ok(record) = read_endpoint_file_verified(&p, &watchdog_sid) {
                        if record.pid == listener_pid
                            && record.process_start_time == watchdog_start_time
                        {
                            let _ = std::fs::remove_file(p);
                        }
                    }
                }
                // Hold stdout_lock across process::exit so no in-flight or new JSON
                // event line is truncated mid-write.
                let _stdout_guard = watchdog_stdout_lock.lock();
                std::process::exit(0);
            })
            .map_err(|e| format!("failed to spawn stdin EOF watchdog thread: {e}"))?;

        emit_event(
            &stdout_lock,
            &ListenerEvent::Listening {
                pipe: pipe_name.to_string(),
                listener_pid,
                process_start_time: listener_start_time,
            },
        )?;

        let active_relays = Arc::new(AtomicUsize::new(0));
        loop {
            let accept = connect_named_pipe_overlapped(current_pipe.0)?;
            let mut connected = Some(current_pipe);
            let mut backoff_ms = 50u64;
            let mut retries = 0u32;
            current_pipe = loop {
                match create_hardened_pipe_instance(
                    pipe_name,
                    &own_sid,
                    false,
                    PIPE_UNLIMITED_INSTANCES,
                ) {
                    Ok(instance) => break instance,
                    Err(err) => {
                        if let Some(c) = connected.take() {
                            let _ = unsafe { DisconnectNamedPipe(c.0) };
                            drop(c);
                        }
                        retries += 1;
                        if retries >= MAX_PIPE_RECREATE_RETRIES {
                            return Err(format!(
                                "failed to recreate hardened daemon pipe after {MAX_PIPE_RECREATE_RETRIES} retries: {err}"
                            ));
                        }
                        thread::sleep(Duration::from_millis(backoff_ms));
                        backoff_ms = (backoff_ms * 2).min(1_000);
                    }
                }
            };

            let Some(connected) = connected else {
                continue;
            };

            // Treat ERROR_NO_DATA / early disconnect as per-connection (never DoS the listener).
            if matches!(
                accept,
                OverlappedAcceptOutcome::ClientDisconnectedBeforeAccept
            ) {
                let _ = unsafe { DisconnectNamedPipe(connected.0) };
                continue;
            }

            let Some(relay_slot) = try_acquire_relay(&active_relays) else {
                let _ = unsafe { DisconnectNamedPipe(connected.0) };
                continue;
            };

            match verify_client_sid(connected.0, None) {
                Ok(peer_sec) => {
                    struct DisconnectingPipeGuard(Option<HandleGuard>);
                    impl Drop for DisconnectingPipeGuard {
                        fn drop(&mut self) {
                            if let Some(guard) = self.0.take() {
                                // SAFETY: `guard.0` stays open until `guard` drops right after.
                                let _ = unsafe { DisconnectNamedPipe(guard.0) };
                            }
                        }
                    }

                    let sid_clone = own_sid.clone();
                    let out_clone = Arc::clone(&stdout_lock);
                    let mut connected_guard = DisconnectingPipeGuard(Some(connected));
                    let _ = thread::Builder::new().spawn(move || {
                        let _slot = relay_slot;
                        if let Some(client_pipe) = connected_guard.0.take() {
                            relay_client_to_daemon(
                                client_pipe,
                                peer_sec.pid,
                                sid_clone,
                                daemon_pid,
                                accept_timeout,
                                out_clone,
                            );
                        }
                    });
                }
                Err(_) => {
                    let _ = unsafe { DisconnectNamedPipe(connected.0) };
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use crate::pipe::{pipe_name_for_role, PipeRole};

    use super::*;

    const SAMPLE_SID: &str = "S-1-5-21-3623811015-3361044348-30300820-1013";
    const SAMPLE_NONCE: &str = "abcdef0123456789abcdef0123456789";

    #[test]
    fn validates_daemon_listen_pipe_role_and_sid_hash() {
        let daemon = pipe_name_for_role(PipeRole::Daemon, SAMPLE_SID, SAMPLE_NONCE).unwrap();
        assert!(validate_daemon_listen_pipe(&daemon, SAMPLE_SID).is_ok());

        let operator = pipe_name_for_role(PipeRole::Operator, SAMPLE_SID, SAMPLE_NONCE).unwrap();
        assert!(validate_daemon_listen_pipe(&operator, SAMPLE_SID).is_err());

        assert!(validate_daemon_listen_pipe(&daemon, "S-1-5-21-100-200-300-9999").is_err());
        assert!(validate_daemon_listen_pipe(r"\\.\pipe\browxai", SAMPLE_SID).is_err());
    }

    #[test]
    fn serializes_listener_events_cleanly() {
        let ev = ListenerEvent::Listening {
            pipe: r"\\.\pipe\browxai-daemon-0123456789abcdef-abcdef0123456789abcdef0123456789"
                .to_string(),
            listener_pid: 4242,
            process_start_time: "133800000000000000".to_string(),
        };
        let raw = serde_json::to_string(&ev).unwrap();
        let parsed: ListenerEvent = serde_json::from_str(&raw).unwrap();
        assert_eq!(parsed, ev);
    }
}
