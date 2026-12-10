//! Live Windows kernel verification tests for RFC 0028 W1 named-pipe hardening:
//! - Real `CreateNamedPipeW` with `O:<sid>D:P(A;;GA;;;<sid>)`, `PIPE_REJECT_REMOTE_CLIENTS`,
//!   and `FILE_FLAG_FIRST_PIPE_INSTANCE` (anti-squat)
//! - Live `GetSecurityInfo` SDDL read-back against `validate_user_only_sddl`
//! - Real `connect_named_pipe_verified_with_start_time` (`SECURITY_IDENTIFICATION` +
//!   OpenProcess-first TOCTOU PID/creation-time/SID/IL/non-restricted/non-AppContainer checks)
//! - Real NTFS `pipe-endpoint.json` atomic write/read/ACL/stale-listener refusal/cleanup
//! - Real CNG KSP primary wrap/unwrap/rotate + DPAPI fallback + anti-spoof + pre-seed refusal

#![cfg(windows)]

use std::ffi::c_void;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::ptr;
use std::thread;

use browxai_desktop_backend_windows::endpoint::win32_fs::{
    read_endpoint_file_verified, read_path_owner_dacl_sddl, write_endpoint_file_atomic,
    EndpointFileGuard,
};
use browxai_desktop_backend_windows::endpoint::{PipeEndpointRecord, PIPE_ENDPOINT_VERSION};
use browxai_desktop_backend_windows::pipe::client::{
    connect_named_pipe_verified, connect_named_pipe_verified_with_start_time,
};
use browxai_desktop_backend_windows::pipe::server::{
    current_process_creation_time_100ns, current_user_sid, generate_nonce_hex,
};
use browxai_desktop_backend_windows::pipe::{
    build_owner_and_dacl_sddl, pipe_name_for_role, validate_user_only_fs_sddl,
    validate_user_only_sddl, PipeRole,
};
use browxai_desktop_backend_windows::seal_store::win32_seal::{
    cng_ksp_delete_key, probe_cng_ksp_available, read_seal_store_verified,
    rotate_seal_store_verified, write_dpapi_seal_store_verified, write_seal_store_verified,
};
use browxai_desktop_backend_windows::seal_store::{
    evaluate_seal_store_read, select_seal_key_strength, zeroize_bytes, SealKeyStrength,
    SealStoreReadDecision,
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

fn create_test_pipe(pipe_name: &str, owner_sid: &str) -> Result<HANDLE, String> {
    let sddl = build_owner_and_dacl_sddl(owner_sid)?;
    validate_user_only_sddl(&sddl, owner_sid)?;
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
fn live_pipe_enforces_dp_sddl_anti_squat_and_verified_client_roundtrip() {
    let sid = current_user_sid().expect("current_user_sid");
    let nonce = generate_nonce_hex().expect("generate_nonce_hex");
    let pipe_name = pipe_name_for_role(PipeRole::Daemon, &sid, &nonce).expect("pipe_name_for_role");
    let self_pid = unsafe { GetCurrentProcessId() };
    let self_start = current_process_creation_time_100ns().expect("creation time");

    let server_pipe = create_test_pipe(&pipe_name, &sid).expect("first pipe instance");

    // 1. Live kernel SDDL read-back must be strict D:P owner-only (never D:PAI).
    let live_sddl = read_handle_sddl(server_pipe);
    assert!(
        !live_sddl.contains("D:PAI"),
        "pipe SDDL must never contain D:PAI, got {live_sddl}"
    );
    assert!(
        validate_user_only_fs_sddl(&live_sddl, &sid).is_ok(),
        "unexpected live pipe SDDL: {live_sddl}"
    );

    // 2. Anti-squatting: second CreateNamedPipeW with FILE_FLAG_FIRST_PIPE_INSTANCE must fail.
    assert!(
        create_test_pipe(&pipe_name, &sid).is_err(),
        "second FILE_FLAG_FIRST_PIPE_INSTANCE must fail closed"
    );

    // 3. Verified client connect pinning PID + creation time.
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
}

#[test]
fn live_client_rejects_mismatched_pid_or_start_time_before_sending_bytes() {
    let sid = current_user_sid().expect("current_user_sid");
    let nonce = generate_nonce_hex().expect("generate_nonce_hex");
    let pipe_name = pipe_name_for_role(PipeRole::Operator, &sid, &nonce).expect("pipe name");
    let self_pid = unsafe { GetCurrentProcessId() };
    let self_start = current_process_creation_time_100ns().expect("creation time");
    let wrong_pid = self_pid.wrapping_add(1).max(1);

    // Case 1: wrong PID
    let server_pipe = create_test_pipe(&pipe_name, &sid).expect("server pipe");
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

    // Case 2: matching PID but wrong process creation time (PID-reuse attack simulation)
    let nonce2 = generate_nonce_hex().expect("nonce2");
    let pipe_name2 = pipe_name_for_role(PipeRole::Operator, &sid, &nonce2).expect("pipe name 2");
    let server_pipe2 = create_test_pipe(&pipe_name2, &sid).expect("server pipe 2");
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
        dead_err.contains("endpoint-listener-stale"),
        "expected endpoint-listener-stale, got: {dead_err}"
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

#[test]
fn live_seal_store_cng_and_dpapi_roundtrip_rotation_and_anti_spoof() {
    let sid = current_user_sid().expect("current_user_sid");
    let nonce = generate_nonce_hex().expect("nonce");
    let test_cng_key = format!("BrowxaiTestSealWrapKey_{nonce}");

    let cng_ok = probe_cng_ksp_available();
    let expected_strength = select_seal_key_strength(cng_ok);
    assert!(matches!(
        expected_strength,
        SealKeyStrength::CngKsp | SealKeyStrength::DpapiFallback
    ));

    let temp_root = std::env::temp_dir().join(format!("browxai-seal-test-{nonce}"));
    let seal_path = temp_root.join("desktop-lists.sealkey");

    // 1. Primary path: CNG KSP wrap/unwrap/rotate (or DPAPI fallback if host lacks TPM).
    let mut key1 = [0x5Au8; 32];
    let (env1, write_strength) = write_seal_store_verified(
        &seal_path,
        &sid,
        &key1,
        1,
        vec!["path:c:\\windows\\system32\\consent.exe".to_string()],
        &test_cng_key,
    )
    .expect("write_seal_store_verified");
    assert_eq!(env1.wrapping_mode, write_strength);

    let (read_env1, unwrapped1, read_strength1) =
        read_seal_store_verified(&seal_path, &sid, &test_cng_key)
            .expect("read_seal_store_verified");
    assert_eq!(read_strength1, write_strength);
    assert_eq!(unwrapped1.as_bytes(), &key1);
    let active = evaluate_seal_store_read(&read_env1, &unwrapped1, read_strength1, true)
        .expect("evaluate active");
    assert_eq!(
        active,
        SealStoreReadDecision::Active {
            strength: write_strength,
            generation: 1,
            last_good_permaban: vec!["path:c:\\windows\\system32\\consent.exe".to_string()],
        }
    );

    // 2. Rotate key: generation advances, fresh key differs from key1 and round-trips cleanly.
    let (env2, rotated_key, rot_strength) = rotate_seal_store_verified(
        &seal_path,
        &sid,
        env1.generation,
        vec!["path:c:\\windows\\system32\\consent.exe".to_string()],
        &test_cng_key,
    )
    .expect("rotate_seal_store_verified");
    assert_eq!(env2.generation, 2);
    assert_ne!(rotated_key.as_bytes(), &key1);
    let (_env2_r, unwrapped2, read_strength2) =
        read_seal_store_verified(&seal_path, &sid, &test_cng_key).expect("read rotated");
    assert_eq!(read_strength2, rot_strength);
    assert_eq!(unwrapped2.as_bytes(), rotated_key.as_bytes());

    // 3. Explicit DPAPI fallback + pre-seed refusal.
    let dpapi_path = temp_root.join("dpapi-lists.sealkey");
    let dpapi_env = write_dpapi_seal_store_verified(
        &dpapi_path,
        &sid,
        &key1,
        2,
        vec!["path:c:\\windows\\system32\\consent.exe".to_string()],
    )
    .expect("write_dpapi_seal_store_verified");
    assert_eq!(dpapi_env.wrapping_mode, SealKeyStrength::DpapiFallback);

    let (dpapi_read_env, dpapi_key, dpapi_strength) =
        read_seal_store_verified(&dpapi_path, &sid, &test_cng_key).expect("read dpapi seal store");
    assert_eq!(dpapi_strength, SealKeyStrength::DpapiFallback);
    assert_eq!(dpapi_key.as_bytes(), &key1);

    let preseed = evaluate_seal_store_read(&dpapi_read_env, &dpapi_key, dpapi_strength, false)
        .expect("evaluate pre-seed");
    assert_eq!(
        preseed,
        SealStoreReadDecision::PreSeededRefused {
            code: "pre-seeded-key-store",
            must_rotate_key: true,
            last_good_permaban: vec!["path:c:\\windows\\system32\\consent.exe".to_string()],
        }
    );

    // 4. Anti-spoof: rewriting a DPAPI envelope's wrappingMode to "cng-ksp" MUST fail closed!
    let mut spoofed = dpapi_read_env;
    spoofed.wrapping_mode = SealKeyStrength::CngKsp;
    spoofed.cng_key_name = Some(test_cng_key.clone());
    let spoof_json = serde_json::to_vec(&spoofed).expect("serialize spoof");
    std::fs::write(&dpapi_path, &spoof_json).expect("overwrite with spoofed wrappingMode");
    assert!(
        read_seal_store_verified(&dpapi_path, &sid, &test_cng_key).is_err(),
        "DPAPI blob labelled wrappingMode=cng-ksp must fail closed and never spoof CNG KSP"
    );

    zeroize_bytes(&mut key1);
    let _ = cng_ksp_delete_key(&test_cng_key);
    let _ = std::fs::remove_dir_all(&temp_root);
}
