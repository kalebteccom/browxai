//! Live Windows kernel verification tests for RFC 0028 W1a named-pipe hardening:
//! - Real `CreateNamedPipeW` with narrowed `O:<sid>D:P(A;;0x0012019b;;;<sid>)` (no
//!   `WRITE_DAC`/`WRITE_OWNER`/`DELETE`/`FILE_CREATE_PIPE_INSTANCE`), `PIPE_REJECT_REMOTE_CLIENTS`,
//!   and `FILE_FLAG_FIRST_PIPE_INSTANCE` (anti-squat)
//! - Live `GetSecurityInfo` SDDL read-back against `validate_user_only_pipe_sddl`
//! - Real `connect_named_pipe_verified_with_start_time` (`SECURITY_IDENTIFICATION` +
//!   OpenProcess-first creation-time pin, SID, IL, non-restricted, non-AppContainer checks)
//! - Real NTFS `pipe-endpoint.json` atomic `MoveFileExW` write/read/ACL/stale-listener refusal/cleanup

#![cfg(windows)]

use std::ffi::c_void;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::ptr;
use std::thread;

use browxai_desktop_backend_windows::endpoint::win32_fs::{
    read_endpoint_file_verified, read_path_owner_dacl_sddl, verify_path_no_reparse_and_owner_sddl,
    write_endpoint_file_atomic, EndpointFileGuard,
};
use browxai_desktop_backend_windows::endpoint::{PipeEndpointRecord, PIPE_ENDPOINT_VERSION};
use browxai_desktop_backend_windows::pipe::client::{
    connect_named_pipe_verified, connect_named_pipe_verified_with_start_time,
};
use browxai_desktop_backend_windows::pipe::server::{
    current_process_creation_time_100ns, current_user_sid, generate_nonce_hex,
    verify_pipe_handle_security_descriptor,
};
use browxai_desktop_backend_windows::pipe::{
    build_pipe_owner_and_dacl_sddl, pipe_name_for_role, validate_user_only_fs_sddl,
    validate_user_only_pipe_sddl, PipeInstanceMode, PipeRole,
};

use windows::core::{PCWSTR, PWSTR};
use windows::Win32::Foundation::{
    CloseHandle, LocalFree, ERROR_PIPE_CONNECTED, HANDLE, HLOCAL, INVALID_HANDLE_VALUE,
};
use windows::Win32::Security::Authorization::{
    ConvertSecurityDescriptorToStringSecurityDescriptorW,
    ConvertStringSecurityDescriptorToSecurityDescriptorW, GetSecurityInfo, SDDL_REVISION_1,
    SE_KERNEL_OBJECT,
};
use windows::Win32::Security::{
    DACL_SECURITY_INFORMATION, OWNER_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR,
    SECURITY_ATTRIBUTES,
};
use windows::Win32::Storage::FileSystem::{
    FlushFileBuffers, ReadFile, WriteFile, FILE_FLAG_FIRST_PIPE_INSTANCE, PIPE_ACCESS_DUPLEX,
};
use windows::Win32::System::Pipes::{
    ConnectNamedPipe, CreateNamedPipeW, DisconnectNamedPipe, GetNamedPipeClientProcessId,
    PIPE_READMODE_BYTE, PIPE_REJECT_REMOTE_CLIENTS, PIPE_TYPE_BYTE, PIPE_WAIT,
};
use windows::Win32::System::Threading::GetCurrentProcessId;

fn to_wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

fn create_test_pipe(
    pipe_name: &str,
    owner_sid: &str,
    mode: PipeInstanceMode,
) -> Result<HANDLE, String> {
    let sddl = build_pipe_owner_and_dacl_sddl(owner_sid, mode)?;
    validate_user_only_pipe_sddl(&sddl, owner_sid, mode)?;
    let sddl_w = to_wide(&sddl);
    let mut sd = PSECURITY_DESCRIPTOR(ptr::null_mut());
    unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            PCWSTR(sddl_w.as_ptr()),
            SDDL_REVISION_1,
            &mut sd,
            None,
        )
    }
    .map_err(|e| format!("ConvertStringSecurityDescriptorToSecurityDescriptorW: {e}"))?;
    let sa = SECURITY_ATTRIBUTES {
        nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: sd.0,
        bInheritHandle: false.into(),
    };
    let name_w = to_wide(pipe_name);
    let h = unsafe {
        CreateNamedPipeW(
            PCWSTR(name_w.as_ptr()),
            PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE,
            PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
            1,
            64 * 1024,
            64 * 1024,
            0,
            Some(&sa),
        )
    };
    unsafe {
        let _ = LocalFree(Some(HLOCAL(sd.0)));
    }
    if h == INVALID_HANDLE_VALUE || h.is_invalid() {
        Err("CreateNamedPipeW failed".to_string())
    } else {
        Ok(h)
    }
}

fn read_handle_sddl(handle: HANDLE) -> String {
    let mut sd = PSECURITY_DESCRIPTOR(ptr::null_mut());
    let flags = OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION;
    let status = unsafe {
        GetSecurityInfo(
            handle,
            SE_KERNEL_OBJECT,
            flags,
            None,
            None,
            None,
            None,
            Some(&mut sd),
        )
    };
    assert_eq!(status.0, 0, "GetSecurityInfo failed: {}", status.0);
    let mut sddl_w = PWSTR::null();
    unsafe {
        ConvertSecurityDescriptorToStringSecurityDescriptorW(
            sd,
            SDDL_REVISION_1,
            flags,
            &mut sddl_w,
            None,
        )
    }
    .expect("ConvertSecurityDescriptorToStringSecurityDescriptorW");
    let s = unsafe { sddl_w.to_string() }.expect("UTF-16 SDDL");
    unsafe {
        let _ = LocalFree(Some(HLOCAL(sd.0)));
        let _ = LocalFree(Some(HLOCAL(sddl_w.0.cast::<c_void>())));
    }
    s
}

#[test]
fn live_pipe_enforces_narrowed_dp_sddl_anti_squat_and_verified_client_roundtrip() {
    let sid = current_user_sid().expect("current_user_sid");
    let nonce = generate_nonce_hex().expect("generate_nonce_hex");
    let pipe_name = pipe_name_for_role(PipeRole::Daemon, &sid, &nonce).expect("pipe_name_for_role");
    let self_pid = unsafe { GetCurrentProcessId() };
    let self_start = current_process_creation_time_100ns().expect("creation time");

    // Single-instance narrowed pipe (0x0012019b: no WRITE_DAC, WRITE_OWNER, DELETE, FILE_CREATE_PIPE_INSTANCE).
    let server_pipe =
        create_test_pipe(&pipe_name, &sid, PipeInstanceMode::SingleInstance).expect("first pipe");

    // 1. Live kernel binary SD + SDDL read-back must be strict SingleInstance D:P owner-only
    //    verified via EqualSid (accepting SDDL aliases such as LA when running as RID-500 admin,
    //    never accepting MultiInstance/GA/FA/D:PAI).
    assert!(
        verify_pipe_handle_security_descriptor(server_pipe, &sid, PipeInstanceMode::SingleInstance)
            .is_ok(),
        "live SingleInstance pipe binary SD failed EqualSid verification"
    );
    assert!(
        verify_pipe_handle_security_descriptor(server_pipe, &sid, PipeInstanceMode::MultiInstance)
            .is_err(),
        "live SingleInstance pipe binary SD must not pass MultiInstance verification"
    );
    let live_sddl = read_handle_sddl(server_pipe);
    assert!(
        !live_sddl.contains("D:PAI"),
        "pipe SDDL must never contain D:PAI, got {live_sddl}"
    );
    assert!(
        !live_sddl.contains(";GA;") && !live_sddl.contains(";FA;"),
        "pipe SDDL must omit WRITE_DAC/WRITE_OWNER/DELETE (GA/FA), got {live_sddl}"
    );
    assert!(
        validate_user_only_pipe_sddl(&live_sddl, &sid, PipeInstanceMode::SingleInstance).is_ok(),
        "unexpected live SingleInstance pipe SDDL: {live_sddl}"
    );
    assert!(
        validate_user_only_pipe_sddl(&live_sddl, &sid, PipeInstanceMode::MultiInstance).is_err(),
        "SingleInstance pipe SDDL must not pass MultiInstance validator: {live_sddl}"
    );

    // 2. Anti-squatting: second CreateNamedPipeW with FILE_FLAG_FIRST_PIPE_INSTANCE must fail.
    assert!(
        create_test_pipe(&pipe_name, &sid, PipeInstanceMode::SingleInstance).is_err(),
        "second FILE_FLAG_FIRST_PIPE_INSTANCE must fail closed"
    );

    // 3. Verified client connect pinning PID + creation time against narrowed 0x0012019b pipe.
    let raw_server = server_pipe.0 as usize;
    let server_thread = thread::spawn(move || {
        let h = HANDLE(raw_server as *mut c_void);
        if let Err(err) = unsafe { ConnectNamedPipe(h, None) } {
            assert_eq!(err.code(), ERROR_PIPE_CONNECTED.into());
        }
        let mut client_pid: u32 = 0;
        unsafe { GetNamedPipeClientProcessId(h, &mut client_pid) }.expect("client pid");
        assert_eq!(client_pid, self_pid);
        let mut buf = [0u8; 64];
        let mut n: u32 = 0;
        unsafe { ReadFile(h, Some(&mut buf), Some(&mut n), None) }.expect("ReadFile");
        assert_eq!(&buf[..n as usize], b"ping\n");
        let mut w: u32 = 0;
        unsafe { WriteFile(h, Some(b"pong\n"), Some(&mut w), None) }.expect("WriteFile");
        unsafe { FlushFileBuffers(h) }.expect("FlushFileBuffers");
        let _ = unsafe { DisconnectNamedPipe(h) };
        let _ = unsafe { CloseHandle(h) };
    });

    let mut client =
        connect_named_pipe_verified_with_start_time(&pipe_name, Some(self_pid), Some(self_start))
            .expect("verified client connect");
    assert_eq!(client.server_pid(), self_pid);
    assert_eq!(client.server_creation_time_100ns(), self_start);
    client.write_all(b"ping\n").expect("write");
    client.flush().expect("flush");
    let mut reply = [0u8; 64];
    let n = client.read(&mut reply).expect("read");
    assert_eq!(&reply[..n], b"pong\n");
    drop(client);
    server_thread.join().expect("server thread");

    // 4. Multi-instance narrowed pipe (0x0012019f / FRFW) passes MultiInstance and fails SingleInstance.
    let nonce_m = generate_nonce_hex().expect("nonce_m");
    let multi_pipe = pipe_name_for_role(PipeRole::Daemon, &sid, &nonce_m).expect("multi pipe");
    let multi_h =
        create_test_pipe(&multi_pipe, &sid, PipeInstanceMode::MultiInstance).expect("multi pipe");
    assert!(
        verify_pipe_handle_security_descriptor(multi_h, &sid, PipeInstanceMode::MultiInstance)
            .is_ok(),
        "live MultiInstance pipe binary SD failed EqualSid verification"
    );
    assert!(
        verify_pipe_handle_security_descriptor(multi_h, &sid, PipeInstanceMode::SingleInstance)
            .is_err(),
        "live MultiInstance pipe binary SD must not pass SingleInstance verification"
    );
    let multi_sddl = read_handle_sddl(multi_h);
    assert!(
        !multi_sddl.contains(";GA;") && !multi_sddl.contains(";FA;"),
        "multi-instance pipe SDDL must not grant GA/FA, got {multi_sddl}"
    );
    assert!(
        validate_user_only_pipe_sddl(&multi_sddl, &sid, PipeInstanceMode::MultiInstance).is_ok(),
        "unexpected multi-instance pipe SDDL: {multi_sddl}"
    );
    assert!(
        validate_user_only_pipe_sddl(&multi_sddl, &sid, PipeInstanceMode::SingleInstance).is_err(),
        "MultiInstance pipe SDDL must not pass SingleInstance validator: {multi_sddl}"
    );
    let _ = unsafe { CloseHandle(multi_h) };
}

#[test]
fn live_client_rejects_mismatched_pid_or_start_time_before_sending_bytes() {
    let sid = current_user_sid().expect("current_user_sid");
    let nonce = generate_nonce_hex().expect("generate_nonce_hex");
    let pipe_name = pipe_name_for_role(PipeRole::Operator, &sid, &nonce).expect("pipe name");
    let self_pid = unsafe { GetCurrentProcessId() };
    let self_start = current_process_creation_time_100ns().expect("creation time");
    let wrong_pid = self_pid.wrapping_add(1).max(1);

    let server_pipe =
        create_test_pipe(&pipe_name, &sid, PipeInstanceMode::SingleInstance).expect("server pipe");
    let raw_server = server_pipe.0 as usize;
    let server_thread = thread::spawn(move || {
        let h = HANDLE(raw_server as *mut c_void);
        let _ = unsafe { ConnectNamedPipe(h, None) };
        let mut buf = [0u8; 16];
        let mut n: u32 = 0;
        let res = unsafe { ReadFile(h, Some(&mut buf), Some(&mut n), None) };
        assert!(res.is_err() || n == 0, "rejected client must send 0 bytes");
        let _ = unsafe { DisconnectNamedPipe(h) };
        let _ = unsafe { CloseHandle(h) };
    });

    let err = connect_named_pipe_verified(&pipe_name, Some(wrong_pid))
        .expect_err("mismatched expected server PID must fail closed");
    assert!(err.contains("windows-app-peer-pid-mismatch"), "got: {err}");
    server_thread.join().expect("server thread");

    let nonce2 = generate_nonce_hex().expect("nonce2");
    let pipe_name2 = pipe_name_for_role(PipeRole::Operator, &sid, &nonce2).expect("pipe name 2");
    let server_pipe2 = create_test_pipe(&pipe_name2, &sid, PipeInstanceMode::SingleInstance)
        .expect("server pipe 2");
    let raw_server2 = server_pipe2.0 as usize;
    let server_thread2 = thread::spawn(move || {
        let h = HANDLE(raw_server2 as *mut c_void);
        let _ = unsafe { ConnectNamedPipe(h, None) };
        let mut buf = [0u8; 16];
        let mut n: u32 = 0;
        let res = unsafe { ReadFile(h, Some(&mut buf), Some(&mut n), None) };
        assert!(res.is_err() || n == 0, "rejected client must send 0 bytes");
        let _ = unsafe { DisconnectNamedPipe(h) };
        let _ = unsafe { CloseHandle(h) };
    });

    let err2 = connect_named_pipe_verified_with_start_time(
        &pipe_name2,
        Some(self_pid),
        Some(self_start.saturating_add(1)),
    )
    .expect_err("mismatched start time must fail closed");
    assert!(
        err2.contains("windows-app-peer-start-mismatch"),
        "got: {err2}"
    );
    server_thread2.join().expect("server thread 2");
}

#[test]
fn live_ntfs_endpoint_file_enforces_dp_acl_stale_listener_refusal_and_cleanup() {
    let sid = current_user_sid().expect("current_user_sid");
    let nonce = generate_nonce_hex().expect("nonce");
    let pipe_name = pipe_name_for_role(PipeRole::Daemon, &sid, &nonce).expect("pipe name");
    let self_pid = unsafe { GetCurrentProcessId() };
    let self_start = current_process_creation_time_100ns().expect("creation time");

    let temp_root: PathBuf = std::env::temp_dir().join(format!("browxai-ep-test-{nonce}"));
    let ep_path = temp_root
        .join("Browxai")
        .join("run")
        .join("pipe-endpoint.json");

    // 1. Write stale record with mismatched start time -> reader must refuse!
    let stale_record = PipeEndpointRecord {
        version: PIPE_ENDPOINT_VERSION,
        pipe: pipe_name.clone(),
        pid: self_pid,
        process_start_time: self_start.saturating_add(999).to_string(),
        started_at: "2026-12-10T09:00:00Z".to_string(),
    };
    write_endpoint_file_atomic(&ep_path, &stale_record, &sid).expect("write stale endpoint");
    let stale_err = read_endpoint_file_verified(&ep_path, &sid)
        .expect_err("stale endpoint with wrong start time must fail closed");
    assert!(
        stale_err.contains("windows-app-peer-start-mismatch"),
        "expected windows-app-peer-start-mismatch, got: {stale_err}"
    );

    // 1b. Dead PID record must also fail closed.
    let dead_record = PipeEndpointRecord {
        version: PIPE_ENDPOINT_VERSION,
        pipe: pipe_name.clone(),
        pid: u32::MAX - 3,
        process_start_time: self_start.to_string(),
        started_at: "2026-12-10T09:00:00Z".to_string(),
    };
    write_endpoint_file_atomic(&ep_path, &dead_record, &sid).expect("write dead pid endpoint");
    let dead_err = read_endpoint_file_verified(&ep_path, &sid)
        .expect_err("stale endpoint with dead PID must fail closed");
    assert!(
        dead_err.contains("stale-endpoint"),
        "expected stale-endpoint, got: {dead_err}"
    );

    // 2. Atomic rewrite deletes stale file and persists live listener record with strict D:P ACL.
    let live_record = PipeEndpointRecord {
        version: PIPE_ENDPOINT_VERSION,
        pipe: pipe_name,
        pid: self_pid,
        process_start_time: self_start.to_string(),
        started_at: "2026-12-10T09:01:00Z".to_string(),
    };
    write_endpoint_file_atomic(&ep_path, &live_record, &sid).expect("write live endpoint");

    for check_path in [
        ep_path.as_path(),
        ep_path.parent().expect("run dir"),
        ep_path
            .parent()
            .expect("run dir")
            .parent()
            .expect("Browxai dir"),
    ] {
        assert!(
            verify_path_no_reparse_and_owner_sddl(check_path, &sid).is_ok(),
            "binary NTFS SD verification failed on {}",
            check_path.display()
        );
        let sddl = read_path_owner_dacl_sddl(check_path).expect("read sddl");
        assert!(
            !sddl.contains("D:PAI"),
            "NTFS SDDL must not be D:PAI: {sddl}"
        );
        assert!(
            validate_user_only_fs_sddl(&sddl, &sid).is_ok(),
            "NTFS SDDL mismatch on {}: {sddl}",
            check_path.display()
        );
    }

    let read_back =
        read_endpoint_file_verified(&ep_path, &sid).expect("read_endpoint_file_verified");
    assert_eq!(read_back, live_record);

    {
        let _guard = EndpointFileGuard(ep_path.clone());
    }
    assert!(
        !ep_path.exists(),
        "EndpointFileGuard must remove endpoint file on drop"
    );
    let _ = std::fs::remove_dir_all(&temp_root);
}
