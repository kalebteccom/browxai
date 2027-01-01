//! Hardened daemon pipe endpoint discovery file
//! (`%LOCALAPPDATA%\Browxai\run\pipe-endpoint.json`, RFC 0028 section 5.1).
//!
//! Pure JSON schema validation and serialization run on every OS; Windows-only
//! I/O enforces zero reparse points (`FILE_ATTRIBUTE_REPARSE_POINT`) across
//! the full `Browxai\` and `Browxai\run\` directory chain, strict
//! `O:<sid>D:P(A;;GA;;;<sid>)` / `O:<sid>D:P(A;;FA;;;<sid>)` owner-only DACLs,
//! stale-endpoint deletion before atomic rewrite, `FlushFileBuffers`, atomic
//! replacement (`MoveFileExW`), and live listener liveness verification
//! (`pid` + `processStartTime` + owner SID).

use std::path::PathBuf;

use serde::{Deserialize, Serialize};

use crate::pipe::{parse_hardened_pipe_name, PipeRole};

/// Strict maximum byte size of `pipe-endpoint.json` (RFC 0028 section 5.1).
pub const MAX_PIPE_ENDPOINT_BYTES: usize = 4096;

/// Current schema version for `pipe-endpoint.json`.
pub const PIPE_ENDPOINT_VERSION: u32 = 1;

/// Contents of `%LOCALAPPDATA%\Browxai\run\pipe-endpoint.json` (zero secrets).
/// `pid` and `processStartTime` identify the hardened pipe listener process so
/// clients can pin `GetNamedPipeServerProcessId` and reject stale/dead files.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PipeEndpointRecord {
    pub version: u32,
    pub pipe: String,
    pub pid: u32,
    pub process_start_time: String,
    pub started_at: String,
}

impl PipeEndpointRecord {
    /// Parse `process_start_time` as a positive 64-bit Win32 FILETIME tick count.
    pub fn parsed_process_start_time(&self) -> Result<u64, String> {
        parse_process_start_time_str(&self.process_start_time)
    }
}

/// Parse a decimal u64 process creation timestamp (100ns FILETIME ticks, > 0).
pub fn parse_process_start_time_str(raw: &str) -> Result<u64, String> {
    if raw.is_empty() || raw.len() > 20 || !raw.bytes().all(|b| b.is_ascii_digit()) {
        return Err(
            "pipe-endpoint.json processStartTime must be a positive decimal u64.".to_string(),
        );
    }
    let val = raw
        .parse::<u64>()
        .map_err(|_| "pipe-endpoint.json processStartTime overflows u64.".to_string())?;
    if val == 0 {
        return Err("pipe-endpoint.json processStartTime must be non-zero.".to_string());
    }
    Ok(val)
}

/// Default location of the daemon pipe endpoint discovery file on Windows.
pub fn default_endpoint_path(local_app_data: &str) -> Result<PathBuf, String> {
    let trimmed = local_app_data.trim();
    if trimmed.is_empty() {
        return Err("LOCALAPPDATA is empty; cannot locate pipe-endpoint.json.".to_string());
    }
    let mut path = PathBuf::from(trimmed);
    path.push("Browxai");
    path.push("run");
    path.push("pipe-endpoint.json");
    Ok(path)
}

fn is_valid_iso_timestamp(ts: &str) -> bool {
    let bytes = ts.as_bytes();
    if bytes.len() < 20 || bytes.len() > 35 {
        return false;
    }
    if bytes[4] != b'-'
        || bytes[7] != b'-'
        || bytes[10] != b'T'
        || bytes[13] != b':'
        || bytes[16] != b':'
    {
        return false;
    }
    let digit_indices = [0, 1, 2, 3, 5, 6, 8, 9, 11, 12, 14, 15, 17, 18];
    if !digit_indices.iter().all(|&i| bytes[i].is_ascii_digit()) {
        return false;
    }
    ts.ends_with('Z') || ts.ends_with("+00:00") || ts.ends_with("-00:00")
}

/// Validate a parsed `PipeEndpointRecord`, optionally pinning `expected_sid_hash`.
pub fn validate_endpoint_record(
    record: &PipeEndpointRecord,
    expected_sid_hash: Option<&str>,
) -> Result<(), String> {
    if record.version != PIPE_ENDPOINT_VERSION {
        return Err(format!(
            "unsupported pipe-endpoint.json version {}; expected {}.",
            record.version, PIPE_ENDPOINT_VERSION
        ));
    }
    if record.pid == 0 {
        return Err("pipe-endpoint.json pid must be positive.".to_string());
    }
    let _ = parse_process_start_time_str(&record.process_start_time)?;
    if !is_valid_iso_timestamp(&record.started_at) {
        return Err("pipe-endpoint.json startedAt must be a UTC ISO-8601 timestamp.".to_string());
    }
    let (role, sid_hash, _nonce) = parse_hardened_pipe_name(&record.pipe)?;
    if role != PipeRole::Daemon {
        return Err("pipe-endpoint.json pipe must use the daemon role.".to_string());
    }
    if let Some(expected) = expected_sid_hash {
        if sid_hash != expected {
            return Err(
                "pipe-endpoint.json pipe SID hash does not match the current user.".to_string(),
            );
        }
    }
    Ok(())
}

/// Parse and strictly validate `pipe-endpoint.json` bytes (<= 4 KiB, zero unknown fields).
pub fn parse_pipe_endpoint_json(
    bytes: &[u8],
    expected_sid_hash: Option<&str>,
) -> Result<PipeEndpointRecord, String> {
    if bytes.is_empty() {
        return Err("pipe-endpoint.json is empty.".to_string());
    }
    if bytes.len() > MAX_PIPE_ENDPOINT_BYTES {
        return Err(format!(
            "pipe-endpoint.json exceeds {MAX_PIPE_ENDPOINT_BYTES} bytes."
        ));
    }
    let record: PipeEndpointRecord = serde_json::from_slice(bytes)
        .map_err(|e| format!("invalid pipe-endpoint.json payload: {e}"))?;
    validate_endpoint_record(&record, expected_sid_hash)?;
    Ok(record)
}

/// Serialize a validated `PipeEndpointRecord` to canonical JSON (<= 4 KiB).
pub fn serialize_pipe_endpoint_json(record: &PipeEndpointRecord) -> Result<String, String> {
    validate_endpoint_record(record, None)?;
    let json = serde_json::to_string(record)
        .map_err(|e| format!("failed to serialize pipe-endpoint.json: {e}"))?;
    if json.len() > MAX_PIPE_ENDPOINT_BYTES {
        return Err(format!(
            "serialized pipe-endpoint.json exceeds {MAX_PIPE_ENDPOINT_BYTES} bytes."
        ));
    }
    Ok(json)
}

#[cfg(windows)]
pub mod win32_fs {
    use std::ffi::c_void;
    use std::fs::{self, OpenOptions};
    use std::io::{ErrorKind, Read as _};
    use std::os::windows::fs::{MetadataExt as _, OpenOptionsExt as _};
    use std::path::{Path, PathBuf};
    use std::ptr;

    use windows::core::{PCWSTR, PWSTR};
    use windows::Win32::Foundation::{
        CloseHandle, GetLastError, ERROR_ALREADY_EXISTS, GENERIC_WRITE, HLOCAL,
        INVALID_HANDLE_VALUE, STILL_ACTIVE, WAIT_ABANDONED, WAIT_OBJECT_0,
    };
    use windows::Win32::Security::Authorization::{
        ConvertSecurityDescriptorToStringSecurityDescriptorW, GetNamedSecurityInfoW,
        SDDL_REVISION_1, SE_FILE_OBJECT,
    };
    use windows::Win32::Security::{
        DACL_SECURITY_INFORMATION, OWNER_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR,
        SECURITY_ATTRIBUTES,
    };
    use windows::Win32::Storage::FileSystem::{
        CreateDirectoryW, CreateFileW, FlushFileBuffers, GetFileAttributesW, MoveFileExW,
        WriteFile, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, FILE_ATTRIBUTE_REPARSE_POINT,
        FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_NONE, INVALID_FILE_ATTRIBUTES,
        MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
    };
    use windows::Win32::System::Threading::{
        CreateMutexW, GetExitCodeProcess, OpenProcess, ReleaseMutex, WaitForSingleObject,
        PROCESS_QUERY_LIMITED_INFORMATION,
    };

    use crate::pipe::server::{
        build_owner_only_sd, current_process_security, generate_nonce_hex,
        inspect_process_security, to_wide_nul, verify_fs_security_descriptor, HandleGuard,
        LocalAllocGuard,
    };
    use crate::pipe::{
        sid_hash, verify_peer_security, ExpectedPeerPolicy, SECURITY_MANDATORY_MEDIUM_RID,
    };
    use crate::sha256::sha256_bytes;

    use super::{
        parse_pipe_endpoint_json, serialize_pipe_endpoint_json, PipeEndpointRecord,
        MAX_PIPE_ENDPOINT_BYTES,
    };

    /// Reject any NTFS reparse point (symlink or junction) on `path`.
    pub fn reject_reparse_point(path: &Path) -> Result<(), String> {
        let wide = to_wide_nul(&path.to_string_lossy());
        // SAFETY: `wide` is NUL-terminated UTF-16.
        let attrs = unsafe { GetFileAttributesW(PCWSTR(wide.as_ptr())) };
        if attrs == INVALID_FILE_ATTRIBUTES {
            return Err("untrusted-path: path attributes could not be read.".to_string());
        }
        if (attrs & FILE_ATTRIBUTE_REPARSE_POINT.0) != 0 {
            return Err("untrusted-path: reparse point or symlink is forbidden.".to_string());
        }
        Ok(())
    }

    /// Read Owner + DACL SDDL of an NTFS file or directory via `GetNamedSecurityInfoW`.
    pub fn read_path_owner_dacl_sddl(path: &Path) -> Result<String, String> {
        let wide = to_wide_nul(&path.to_string_lossy());
        let mut sd = PSECURITY_DESCRIPTOR(ptr::null_mut());
        let flags = OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION;
        // SAFETY: `wide` is NUL-terminated UTF-16; `sd` is guarded by LocalAllocGuard.
        let status = unsafe {
            GetNamedSecurityInfoW(
                PCWSTR(wide.as_ptr()),
                SE_FILE_OBJECT,
                flags,
                None,
                None,
                None,
                None,
                &mut sd,
            )
        };
        if status.0 != 0 {
            return Err(format!("GetNamedSecurityInfoW failed (err={}).", status.0));
        }
        let _sd_guard = LocalAllocGuard(HLOCAL(sd.0));
        let mut sddl_wide = PWSTR::null();
        // SAFETY: `sd` is valid while `_sd_guard` lives; `sddl_wide` is guarded by LocalAllocGuard.
        unsafe {
            ConvertSecurityDescriptorToStringSecurityDescriptorW(
                sd,
                SDDL_REVISION_1,
                flags,
                &mut sddl_wide,
                None,
            )
        }
        .map_err(|e| format!("ConvertSecurityDescriptorToStringSecurityDescriptorW failed: {e}"))?;
        let _sddl_guard = LocalAllocGuard(HLOCAL(sddl_wide.0.cast::<c_void>()));
        // SAFETY: `sddl_wide` is NUL-terminated UTF-16 and freed by `_sddl_guard` even on error.
        unsafe { sddl_wide.to_string() }.map_err(|e| format!("SDDL UTF-16 decode failed: {e}"))
    }

    /// Verify `path` has zero reparse points and carries a strict protected
    /// owner-only `D:P` DACL matching `expected_sid` by inspecting the binary
    /// `SECURITY_DESCRIPTOR` from `GetNamedSecurityInfoW` via `EqualSid`.
    pub fn verify_path_no_reparse_and_owner_sddl(
        path: &Path,
        expected_sid: &str,
    ) -> Result<(), String> {
        reject_reparse_point(path)?;
        let wide = to_wide_nul(&path.to_string_lossy());
        let mut sd = PSECURITY_DESCRIPTOR(ptr::null_mut());
        let flags = OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION;
        // SAFETY: `wide` is NUL-terminated UTF-16; `sd` is guarded by LocalAllocGuard.
        let status = unsafe {
            GetNamedSecurityInfoW(
                PCWSTR(wide.as_ptr()),
                SE_FILE_OBJECT,
                flags,
                None,
                None,
                None,
                None,
                &mut sd,
            )
        };
        if status.0 != 0 || sd.0.is_null() {
            return Err(format!("GetNamedSecurityInfoW failed (err={}).", status.0));
        }
        let _sd_guard = LocalAllocGuard(HLOCAL(sd.0));
        verify_fs_security_descriptor(sd, expected_sid)
    }

    /// Verify the full `Browxai\` and `Browxai\run\` parent chain (when present)
    /// carries zero reparse points and strict owner-only `D:P` DACLs.
    pub fn verify_endpoint_dir_chain(path: &Path, expected_sid: &str) -> Result<(), String> {
        let Some(run_dir) = path.parent() else {
            return Err("endpoint path has no parent directory.".to_string());
        };
        verify_path_no_reparse_and_owner_sddl(run_dir, expected_sid)?;
        if let Some(app_dir) = run_dir.parent() {
            if let Some(name) = app_dir.file_name().and_then(|n| n.to_str()) {
                if name.eq_ignore_ascii_case("Browxai") {
                    verify_path_no_reparse_and_owner_sddl(app_dir, expected_sid)?;
                } else {
                    reject_reparse_point(app_dir)?;
                }
            }
        }
        Ok(())
    }

    /// Create a private directory with `O:<sid>D:P(A;;GA;;;<sid>)` (or verify an
    /// existing directory has zero reparse points and strict owner-only DACL).
    pub fn ensure_private_dir(dir: &Path, owner_sid: &str) -> Result<(), String> {
        if let Some(parent) = dir.parent() {
            if !parent.as_os_str().is_empty() && !parent.exists() {
                ensure_private_dir(parent, owner_sid)?;
            } else if !parent.as_os_str().is_empty() {
                reject_reparse_point(parent)?;
                if parent
                    .file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|n| n.eq_ignore_ascii_case("Browxai"))
                {
                    verify_path_no_reparse_and_owner_sddl(parent, owner_sid)?;
                }
            }
        }
        let sd_guard = build_owner_only_sd(owner_sid)?;
        let sa = SECURITY_ATTRIBUTES {
            nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: sd_guard.0 .0,
            bInheritHandle: false.into(),
        };
        let wide = to_wide_nul(&dir.to_string_lossy());
        // SAFETY: `wide` is NUL-terminated UTF-16 and `sa` holds our valid security descriptor.
        let created = unsafe { CreateDirectoryW(PCWSTR(wide.as_ptr()), Some(&sa)) };
        drop(sd_guard);
        if let Err(err) = created {
            let last = unsafe { GetLastError() };
            if last != ERROR_ALREADY_EXISTS {
                return Err(format!("CreateDirectoryW failed: {err}"));
            }
        }
        verify_path_no_reparse_and_owner_sddl(dir, owner_sid)
    }

    /// Distinguished failure mode for single-open, reparse-safe bounded file reads.
    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub(crate) enum BoundedReadError {
        Untrusted,
        NotFound,
        Empty,
        TooLarge,
        Io,
    }

    /// Open a private file ONCE with `FILE_FLAG_OPEN_REPARSE_POINT`, verify
    /// owner-only `D:P` NTFS ACL on parent and file, reject any reparse point on
    /// the open handle, size-check the open handle, and read strictly with
    /// `.take(max_bytes + 1)`.
    pub(crate) fn read_private_file_bounded_no_reparse(
        path: &Path,
        owner_sid: &str,
        max_bytes: usize,
    ) -> Result<Vec<u8>, BoundedReadError> {
        if let Some(parent) = path.parent() {
            match fs::symlink_metadata(parent) {
                Ok(_) => verify_path_no_reparse_and_owner_sddl(parent, owner_sid)
                    .map_err(|_| BoundedReadError::Untrusted)?,
                Err(err) if err.kind() == ErrorKind::NotFound => {
                    return Err(BoundedReadError::NotFound);
                }
                Err(_) => return Err(BoundedReadError::Io),
            }
        }
        match fs::symlink_metadata(path) {
            Ok(_) => {}
            Err(err) if err.kind() == ErrorKind::NotFound => {
                return Err(BoundedReadError::NotFound);
            }
            Err(_) => return Err(BoundedReadError::Io),
        }
        verify_path_no_reparse_and_owner_sddl(path, owner_sid)
            .map_err(|_| BoundedReadError::Untrusted)?;
        let file = OpenOptions::new()
            .read(true)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT.0)
            .open(path)
            .map_err(|err| {
                if err.kind() == ErrorKind::NotFound {
                    BoundedReadError::NotFound
                } else {
                    BoundedReadError::Io
                }
            })?;
        let meta = file.metadata().map_err(|_| BoundedReadError::Io)?;
        if (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT.0) != 0 {
            return Err(BoundedReadError::Untrusted);
        }
        let file_len = meta.len();
        if file_len == 0 {
            return Err(BoundedReadError::Empty);
        }
        if file_len as usize > max_bytes {
            return Err(BoundedReadError::TooLarge);
        }
        let mut buf = Vec::with_capacity(file_len as usize);
        let limit = (max_bytes as u64).saturating_add(1);
        file.take(limit)
            .read_to_end(&mut buf)
            .map_err(|_| BoundedReadError::Io)?;
        if buf.is_empty() {
            return Err(BoundedReadError::Empty);
        }
        if buf.len() > max_bytes {
            return Err(BoundedReadError::TooLarge);
        }
        Ok(buf)
    }

    /// Write `bytes` atomically to `path` with explicit owner-only `D:P` DACL,
    /// `FlushFileBuffers`, and `MoveFileExW(MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)`.
    pub fn write_private_file_atomic(
        path: &Path,
        bytes: &[u8],
        owner_sid: &str,
    ) -> Result<(), String> {
        let parent = path
            .parent()
            .ok_or_else(|| "target path has no parent directory.".to_string())?;
        ensure_private_dir(parent, owner_sid)?;
        if path.exists() {
            verify_path_no_reparse_and_owner_sddl(path, owner_sid)?;
        }

        let suffix = generate_nonce_hex()?;
        let file_name = path
            .file_name()
            .and_then(|n| n.to_str())
            .ok_or_else(|| "target path has no valid file name.".to_string())?;
        let tmp_path = parent.join(format!(".{file_name}.{suffix}.tmp"));
        let sd_guard = build_owner_only_sd(owner_sid)?;
        let sa = SECURITY_ATTRIBUTES {
            nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: sd_guard.0 .0,
            bInheritHandle: false.into(),
        };
        let tmp_wide = to_wide_nul(&tmp_path.to_string_lossy());
        // SAFETY: `tmp_wide` is NUL-terminated UTF-16 and `sa` carries our valid DACL.
        let handle = unsafe {
            CreateFileW(
                PCWSTR(tmp_wide.as_ptr()),
                GENERIC_WRITE.0,
                FILE_SHARE_NONE,
                Some(&sa),
                CREATE_ALWAYS,
                FILE_ATTRIBUTE_NORMAL,
                None,
            )
        };
        drop(sd_guard);
        let handle = handle.map_err(|e| format!("CreateFileW(tmp) failed: {e}"))?;
        if handle == INVALID_HANDLE_VALUE || handle.is_invalid() {
            return Err("CreateFileW(tmp) returned invalid handle.".to_string());
        }

        let write_res = {
            let guard = HandleGuard(handle);
            let mut written_total = 0usize;
            let mut result = Ok(());
            while written_total < bytes.len() {
                let mut written: u32 = 0;
                // SAFETY: `guard.0` is an open writable handle; slice is valid for reads.
                if let Err(e) = unsafe {
                    WriteFile(
                        guard.0,
                        Some(&bytes[written_total..]),
                        Some(&mut written),
                        None,
                    )
                } {
                    result = Err(format!("WriteFile(tmp) failed: {e}"));
                    break;
                }
                if written == 0 {
                    result = Err("WriteFile(tmp) wrote 0 bytes.".to_string());
                    break;
                }
                written_total += written as usize;
            }
            if result.is_ok() {
                // SAFETY: flush file data to storage before atomic rename.
                if let Err(e) = unsafe { FlushFileBuffers(guard.0) } {
                    result = Err(format!("FlushFileBuffers(tmp) failed: {e}"));
                }
            }
            result
        };
        if let Err(msg) = write_res {
            let _ = fs::remove_file(&tmp_path);
            return Err(msg);
        }

        let dst_wide = to_wide_nul(&path.to_string_lossy());
        // SAFETY: both paths are NUL-terminated UTF-16 in the same NTFS directory.
        unsafe {
            MoveFileExW(
                PCWSTR(tmp_wide.as_ptr()),
                PCWSTR(dst_wide.as_ptr()),
                MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
            )
        }
        .map_err(|e| {
            let _ = fs::remove_file(&tmp_path);
            format!("MoveFileExW failed: {e}")
        })?;

        verify_path_no_reparse_and_owner_sddl(path, owner_sid)
    }

    /// Delete any stale `pipe-endpoint.json` first, then atomically write the
    /// fresh record under an owner-only `D:P` DACL via `MoveFileExW`.
    /// Refuses fail-closed if another live listener for this user still holds
    /// `pipe-endpoint.json` (prevents a second listener from clobbering it).
    pub fn write_endpoint_file_atomic(
        path: &Path,
        record: &PipeEndpointRecord,
        owner_sid: &str,
    ) -> Result<(), String> {
        let json = serialize_pipe_endpoint_json(record)?;
        if path.exists() {
            verify_path_no_reparse_and_owner_sddl(path, owner_sid)?;
            if let Ok(existing) = read_endpoint_file_verified(path, owner_sid) {
                if existing.pid != record.pid {
                    return Err(
                        "windows-app-listener-already-running: refusing to overwrite live pipe-endpoint.json."
                            .to_string(),
                    );
                }
            }
        }
        write_private_file_atomic(path, json.as_bytes(), owner_sid)
    }

    /// Confirm the listener process recorded in `pipe-endpoint.json` is STILL
    /// ALIVE with matching PID, creation time, session, SID, IL, and token posture.
    pub fn verify_endpoint_listener_alive(
        record: &PipeEndpointRecord,
        expected_sid: &str,
    ) -> Result<(), String> {
        let wanted_start = record.parsed_process_start_time()?;
        let self_sec = current_process_security()?;
        // SAFETY: opens listener PID with query-only rights to verify liveness and token security.
        let proc_handle =
            unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, record.pid) }.map_err(
                |_| "stale-endpoint: listener process is no longer running.".to_string(),
            )?;
        let _guard = HandleGuard(proc_handle);

        let mut exit_code: u32 = 0;
        // SAFETY: queries process exit code; STILL_ACTIVE (259) proves process has not exited.
        unsafe { GetExitCodeProcess(proc_handle, &mut exit_code) }
            .map_err(|e| format!("GetExitCodeProcess failed: {e}"))?;
        if exit_code != STILL_ACTIVE.0 as u32 {
            return Err("stale-endpoint: listener process has already exited.".to_string());
        }

        let peer_sec = inspect_process_security(proc_handle, record.pid)?;
        let policy = ExpectedPeerPolicy {
            expected_sid,
            expected_session: self_sec.session_id,
            min_integrity_rid: self_sec.integrity_rid.max(SECURITY_MANDATORY_MEDIUM_RID),
            own_has_restrictions: self_sec.has_restrictions,
            expected_pid: Some(record.pid),
            expected_creation_time_100ns: Some(wanted_start),
        };
        verify_peer_security(&policy, &peer_sec)
    }

    /// Read and verify `pipe-endpoint.json`, refusing reparse points across the
    /// full directory chain, bad ACLs, oversized files (> 4 KiB), wrong SID hash,
    /// or stale/dead listener processes (PID + start time).
    pub fn read_endpoint_file_verified(
        path: &Path,
        expected_sid: &str,
    ) -> Result<PipeEndpointRecord, String> {
        verify_endpoint_dir_chain(path, expected_sid)?;
        let bytes =
            read_private_file_bounded_no_reparse(path, expected_sid, MAX_PIPE_ENDPOINT_BYTES)
                .map_err(|err| match err {
                    BoundedReadError::Untrusted => {
                        "untrusted-path: pipe-endpoint.json failed ACL or reparse verification."
                            .to_string()
                    }
                    BoundedReadError::NotFound => "pipe-endpoint.json does not exist.".to_string(),
                    BoundedReadError::Empty => "pipe-endpoint.json is empty.".to_string(),
                    BoundedReadError::TooLarge => {
                        format!("pipe-endpoint.json exceeds {MAX_PIPE_ENDPOINT_BYTES} bytes.")
                    }
                    BoundedReadError::Io => "failed to read pipe-endpoint.json.".to_string(),
                })?;
        let expected_hash = sid_hash(expected_sid)?;
        let record = parse_pipe_endpoint_json(&bytes, Some(&expected_hash))?;
        verify_endpoint_listener_alive(&record, expected_sid)?;
        Ok(record)
    }

    /// RAII guard for the per-user private-DACL named mutex serializing
    /// endpoint stale checks and atomic rewrites during listener startup.
    pub(crate) struct EndpointMutexGuard(windows::Win32::Foundation::HANDLE);

    impl Drop for EndpointMutexGuard {
        fn drop(&mut self) {
            if !self.0.is_invalid() {
                // SAFETY: mutex handle was acquired by WaitForSingleObject.
                let _ = unsafe { ReleaseMutex(self.0) };
                let _ = unsafe { CloseHandle(self.0) };
            }
        }
    }

    pub(crate) fn acquire_endpoint_mutex(
        endpoint_path: &Path,
        owner_sid: &str,
    ) -> Result<EndpointMutexGuard, String> {
        let normalized = endpoint_path.to_string_lossy().trim().to_ascii_lowercase();
        let preimage = format!("browxai-endpoint-mutex-v1\0{owner_sid}\0{normalized}");
        let digest = sha256_bytes(preimage.as_bytes());
        let mut hex = String::with_capacity(16);
        for byte in &digest[..8] {
            use std::fmt::Write as _;
            let _ = write!(&mut hex, "{byte:02x}");
        }
        let mutex_name = format!("Local\\BrowxaiEndpoint_{hex}");
        let sd_guard = build_owner_only_sd(owner_sid)?;
        let sa = SECURITY_ATTRIBUTES {
            nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: sd_guard.0 .0,
            bInheritHandle: false.into(),
        };
        let wide = to_wide_nul(&mutex_name);
        // SAFETY: creates or opens a session-local private-DACL named mutex.
        let handle = unsafe { CreateMutexW(Some(&sa), false, PCWSTR(wide.as_ptr())) }
            .map_err(|e| format!("CreateMutexW(endpoint) failed: {e}"))?;
        drop(sd_guard);
        if handle.is_invalid() {
            return Err("CreateMutexW(endpoint) returned invalid handle.".to_string());
        }
        // SAFETY: bounded wait on valid mutex handle; WAIT_ABANDONED recovers after a crash.
        let wait = unsafe { WaitForSingleObject(handle, 5_000) };
        if wait == WAIT_OBJECT_0 || wait == WAIT_ABANDONED {
            Ok(EndpointMutexGuard(handle))
        } else {
            let _ = unsafe { CloseHandle(handle) };
            Err("windows-app-listener-lock-timeout: timed out acquiring endpoint lock.".to_string())
        }
    }

    /// RAII cleanup guard that removes `pipe-endpoint.json` on daemon shutdown.
    pub struct EndpointFileGuard(pub PathBuf);

    impl Drop for EndpointFileGuard {
        fn drop(&mut self) {
            let _ = fs::remove_file(&self.0);
        }
    }
}

#[cfg(test)]
mod tests {
    use crate::pipe::{pipe_name_for_role, sid_hash, PipeRole};

    use super::*;

    const SAMPLE_SID: &str = "S-1-5-21-3623811015-3361044348-30300820-1013";
    const SAMPLE_NONCE: &str = "0123456789abcdef0123456789abcdef";

    fn sample_record() -> PipeEndpointRecord {
        PipeEndpointRecord {
            version: 1,
            pipe: pipe_name_for_role(PipeRole::Daemon, SAMPLE_SID, SAMPLE_NONCE).unwrap(),
            pid: 4242,
            process_start_time: "133800000000000000".to_string(),
            started_at: "2026-12-10T09:00:00Z".to_string(),
        }
    }

    #[test]
    fn round_trips_valid_endpoint_record_and_verifies_sid_hash() {
        let rec = sample_record();
        assert_eq!(
            rec.parsed_process_start_time().unwrap(),
            133_800_000_000_000_000
        );
        let json = serialize_pipe_endpoint_json(&rec).unwrap();
        let expected_hash = sid_hash(SAMPLE_SID).unwrap();
        let parsed = parse_pipe_endpoint_json(json.as_bytes(), Some(&expected_hash)).unwrap();
        assert_eq!(parsed, rec);
        assert!(parse_pipe_endpoint_json(json.as_bytes(), Some("deadbeefcafebabe")).is_err());
    }

    #[test]
    fn rejects_oversized_unknown_fields_wrong_role_bad_pid_and_bad_start_time() {
        let rec = sample_record();
        let with_secret = format!(
            r#"{{"version":1,"pipe":"{}","pid":4242,"processStartTime":"133800000000000000","startedAt":"2026-12-10T09:00:00Z","token":"leak"}}"#,
            rec.pipe.replace('\\', "\\\\")
        );
        assert!(parse_pipe_endpoint_json(with_secret.as_bytes(), None).is_err());

        let huge = vec![b' '; MAX_PIPE_ENDPOINT_BYTES + 1];
        assert!(parse_pipe_endpoint_json(&huge, None).is_err());

        let mut wrong_role = rec.clone();
        wrong_role.pipe = pipe_name_for_role(PipeRole::Operator, SAMPLE_SID, SAMPLE_NONCE).unwrap();
        assert!(serialize_pipe_endpoint_json(&wrong_role).is_err());

        let mut zero_pid = rec.clone();
        zero_pid.pid = 0;
        assert!(serialize_pipe_endpoint_json(&zero_pid).is_err());

        let mut bad_start = rec.clone();
        bad_start.process_start_time = "0".to_string();
        assert!(serialize_pipe_endpoint_json(&bad_start).is_err());

        let mut bad_ver = rec;
        bad_ver.version = 2;
        assert!(serialize_pipe_endpoint_json(&bad_ver).is_err());
    }

    #[test]
    fn builds_default_endpoint_path() {
        let p = default_endpoint_path(r"C:\Users\alice\AppData\Local").unwrap();
        let s = p.to_string_lossy();
        assert!(s.contains("Browxai"));
        assert!(s.ends_with("pipe-endpoint.json"));
        assert!(default_endpoint_path("   ").is_err());
    }
}
