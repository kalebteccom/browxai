//! Hardened multi-client Windows daemon named-pipe listener (RFC 0028 section 5.2).
//!
//! Creates the external daemon pipe with strict `O:<sid>D:P(A;;GA;;;<sid>)`,
//! `PIPE_REJECT_REMOTE_CLIENTS`, and `FILE_FLAG_FIRST_PIPE_INSTANCE` (anti-squat),
//! verifies every connecting client via `GetNamedPipeClientProcessId` + same
//! logon session + user SID match BEFORE reading a single byte, and bridges each
//! verified client to the parent Node daemon over a one-shot private relay pipe
//! restricted strictly to `daemon_pid` (zero TCP ports, zero unhardened pipes).

use serde::{Deserialize, Serialize};

use crate::pipe::{parse_hardened_pipe_name, sid_hash, PipeRole};

/// Control event emitted line-by-line on stdout by `pipe-listen` to the parent daemon.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "event", rename_all = "camelCase")]
pub enum ListenerEvent {
    Listening {
        pipe: String,
    },
    Accept {
        pipe: String,
        #[serde(rename = "clientPid")]
        client_pid: u32,
    },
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
    use std::ffi::c_void;
    use std::io::{self, Read, Write};
    use std::path::Path;
    use std::sync::{Arc, Mutex};
    use std::thread;

    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{
        DuplicateHandle, GetLastError, DUPLICATE_SAME_ACCESS, HANDLE, INVALID_HANDLE_VALUE,
    };
    use windows::Win32::Security::SECURITY_ATTRIBUTES;
    use windows::Win32::Storage::FileSystem::{
        FILE_FLAG_FIRST_PIPE_INSTANCE, FILE_FLAG_OVERLAPPED, PIPE_ACCESS_DUPLEX,
    };
    use windows::Win32::System::Pipes::{
        CreateNamedPipeW, DisconnectNamedPipe, PIPE_READMODE_BYTE, PIPE_REJECT_REMOTE_CLIENTS,
        PIPE_TYPE_BYTE, PIPE_UNLIMITED_INSTANCES, PIPE_WAIT,
    };
    use windows::Win32::System::Threading::GetCurrentProcess;

    use crate::endpoint::win32_fs::{write_endpoint_file_atomic, EndpointFileGuard};
    use crate::endpoint::{PipeEndpointRecord, PIPE_ENDPOINT_VERSION};
    use crate::pipe::server::{
        build_owner_only_sd, connect_named_pipe_overlapped, current_user_sid, generate_nonce_hex,
        to_wide_nul, verify_client_sid, HandleGuard, OverlappedPipeStream,
    };
    use crate::pipe::{pipe_name_for_role, PipeRole};

    use super::{validate_daemon_listen_pipe, ListenerEvent};

    fn create_hardened_pipe_instance(
        pipe_name: &str,
        owner_sid: &str,
        first_instance: bool,
        max_instances: u32,
    ) -> Result<HandleGuard, String> {
        let sd_guard = build_owner_only_sd(owner_sid)?;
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
            return Err(format!(
                "windows-app-pipe-error: CreateNamedPipeW failed (err={}).",
                err.0
            ));
        }
        Ok(HandleGuard(handle))
    }

    fn duplicate_pipe_handle(handle: HANDLE) -> Result<HandleGuard, String> {
        let mut dup = HANDLE::default();
        // SAFETY: duplicating an owned pipe handle within the current process.
        let current = unsafe { GetCurrentProcess() };
        unsafe {
            DuplicateHandle(
                current,
                handle,
                current,
                &mut dup,
                0,
                false,
                DUPLICATE_SAME_ACCESS,
            )
        }
        .map_err(|e| format!("DuplicateHandle failed: {e}"))?;
        Ok(HandleGuard(dup))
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

    fn copy_loop(src: HANDLE, dst: HANDLE) {
        let mut reader = OverlappedPipeStream(src);
        let mut writer = OverlappedPipeStream(dst);
        let mut buf = [0u8; 16 * 1024];
        loop {
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    if writer.write_all(&buf[..n]).is_err() || writer.flush().is_err() {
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
            return;
        }
        if connect_named_pipe_overlapped(daemon_pipe.0).is_err() {
            return;
        }
        // Strictly require the internal relay peer to be `daemon_pid` with matching user SID.
        if verify_client_sid(daemon_pipe.0, &owner_sid, Some(daemon_pid)).is_err() {
            let _ = unsafe { DisconnectNamedPipe(daemon_pipe.0) };
            return;
        }

        let (Ok(client_dup), Ok(daemon_dup)) = (
            duplicate_pipe_handle(client_pipe.0),
            duplicate_pipe_handle(daemon_pipe.0),
        ) else {
            return;
        };

        let c_in = client_pipe.0 .0 as usize;
        let d_out = daemon_pipe.0 .0 as usize;
        let d_in = daemon_dup.0 .0 as usize;
        let c_out = client_dup.0 .0 as usize;

        let t1 = thread::spawn(move || {
            copy_loop(HANDLE(c_in as *mut c_void), HANDLE(d_out as *mut c_void));
        });
        let t2 = thread::spawn(move || {
            copy_loop(HANDLE(d_in as *mut c_void), HANDLE(c_out as *mut c_void));
        });

        let _ = t1.join();
        let _ = unsafe { DisconnectNamedPipe(client_pipe.0) };
        let _ = unsafe { DisconnectNamedPipe(daemon_pipe.0) };
        drop(client_dup);
        drop(daemon_dup);
        let _ = t2.join();
    }

    /// Run the hardened multi-client daemon pipe listener until the parent daemon
    /// closes stdin or terminates.
    pub fn serve_hardened_daemon_pipe(
        pipe_name: &str,
        daemon_pid: u32,
        endpoint_path: Option<&Path>,
        started_at: &str,
    ) -> Result<(), String> {
        if daemon_pid == 0 {
            return Err("hardened daemon listener requires a positive daemon PID.".to_string());
        }
        let own_sid = current_user_sid()?;
        validate_daemon_listen_pipe(pipe_name, &own_sid)?;

        let mut current_pipe =
            create_hardened_pipe_instance(pipe_name, &own_sid, true, PIPE_UNLIMITED_INSTANCES)?;

        let _endpoint_guard = if let Some(ep) = endpoint_path {
            let record = PipeEndpointRecord {
                version: PIPE_ENDPOINT_VERSION,
                pipe: pipe_name.to_string(),
                pid: daemon_pid,
                started_at: started_at.to_string(),
            };
            write_endpoint_file_atomic(ep, &record, &own_sid)?;
            Some(EndpointFileGuard(ep.to_path_buf()))
        } else {
            None
        };

        let cleanup_path = endpoint_path.map(Path::to_path_buf);
        thread::spawn(move || {
            let mut stdin = io::stdin().lock();
            let mut sink = [0u8; 64];
            while let Ok(n) = stdin.read(&mut sink) {
                if n == 0 {
                    break;
                }
            }
            if let Some(p) = cleanup_path {
                let _ = std::fs::remove_file(p);
            }
            std::process::exit(0);
        });

        let stdout_lock = Arc::new(Mutex::new(()));
        emit_event(
            &stdout_lock,
            &ListenerEvent::Listening {
                pipe: pipe_name.to_string(),
            },
        )?;

        loop {
            connect_named_pipe_overlapped(current_pipe.0)?;
            let connected = current_pipe;
            current_pipe = create_hardened_pipe_instance(
                pipe_name,
                &own_sid,
                false,
                PIPE_UNLIMITED_INSTANCES,
            )?;

            match verify_client_sid(connected.0, &own_sid, None) {
                Ok(client_pid) => {
                    let sid_clone = own_sid.clone();
                    let out_clone = Arc::clone(&stdout_lock);
                    thread::spawn(move || {
                        relay_client_to_daemon(
                            connected, client_pid, sid_clone, daemon_pid, out_clone,
                        );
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
        let ev = ListenerEvent::Accept {
            pipe: r"\\.\pipe\browxai-daemon-0123456789abcdef-abcdef0123456789abcdef0123456789"
                .to_string(),
            client_pid: 4242,
        };
        let raw = serde_json::to_string(&ev).unwrap();
        let parsed: ListenerEvent = serde_json::from_str(&raw).unwrap();
        assert_eq!(parsed, ev);
    }
}
