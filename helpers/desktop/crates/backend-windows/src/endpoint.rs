//! Hardened daemon pipe endpoint discovery file
//! (`%LOCALAPPDATA%\Browxai\run\pipe-endpoint.json`, RFC 0028 section 5.1).
//!
//! Pure JSON schema validation and serialization run on every OS; Windows-only
//! I/O enforces zero reparse points (`FILE_ATTRIBUTE_REPARSE_POINT`), strict
//! `O:<sid>D:P(A;;GA;;;<sid>)` / `O:<sid>D:P(A;;FA;;;<sid>)` owner-only DACLs,
//! `FlushFileBuffers`, and atomic replacement (`MoveFileExW` with
//! `MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH`).

use std::path::PathBuf;

use serde::{Deserialize, Serialize};

use crate::pipe::{parse_hardened_pipe_name, PipeRole};

/// Strict maximum byte size of `pipe-endpoint.json` (RFC 0028 section 5.1).
pub const MAX_PIPE_ENDPOINT_BYTES: usize = 4096;

/// Current schema version for `pipe-endpoint.json`.
pub const PIPE_ENDPOINT_VERSION: u32 = 1;

/// Contents of `%LOCALAPPDATA%\Browxai\run\pipe-endpoint.json` (zero secrets).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PipeEndpointRecord {
    pub version: u32,
    pub pipe: String,
    pub pid: u32,
    pub started_at: String,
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
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::ptr;

    use windows::core::{PCWSTR, PWSTR};
    use windows::Win32::Foundation::{
        GetLastError, LocalFree, ERROR_ALREADY_EXISTS, GENERIC_WRITE, HLOCAL, INVALID_HANDLE_VALUE,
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
        FILE_SHARE_NONE, INVALID_FILE_ATTRIBUTES, MOVEFILE_REPLACE_EXISTING,
        MOVEFILE_WRITE_THROUGH,
    };

    use crate::pipe::server::{build_owner_only_sd, generate_nonce_hex, to_wide_nul, HandleGuard};
    use crate::pipe::{sid_hash, validate_user_only_fs_sddl};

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
        // SAFETY: `wide` is NUL-terminated UTF-16; `sd` is allocated by Win32 and freed below.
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
        let mut sddl_wide = PWSTR::null();
        // SAFETY: `sd` is valid until `LocalFree`; `sddl_wide` is freed below.
        let conv = unsafe {
            ConvertSecurityDescriptorToStringSecurityDescriptorW(
                sd,
                SDDL_REVISION_1,
                flags,
                &mut sddl_wide,
                None,
            )
        };
        // SAFETY: `sd.0` was allocated by `GetNamedSecurityInfoW`.
        unsafe {
            let _ = LocalFree(Some(HLOCAL(sd.0)));
        }
        conv.map_err(|e| {
            format!("ConvertSecurityDescriptorToStringSecurityDescriptorW failed: {e}")
        })?;
        let sddl = unsafe { sddl_wide.to_string() }
            .map_err(|e| format!("SDDL UTF-16 decode failed: {e}"))?;
        // SAFETY: `sddl_wide` was allocated by ConvertSecurityDescriptorToStringSecurityDescriptorW.
        unsafe {
            let _ = LocalFree(Some(HLOCAL(sddl_wide.0.cast::<c_void>())));
        }
        Ok(sddl)
    }

    /// Verify `path` has zero reparse points and carries a strict protected
    /// owner-only `D:P` DACL matching `expected_sid`.
    pub fn verify_path_no_reparse_and_owner_sddl(
        path: &Path,
        expected_sid: &str,
    ) -> Result<(), String> {
        reject_reparse_point(path)?;
        let sddl = read_path_owner_dacl_sddl(path)?;
        validate_user_only_fs_sddl(&sddl, expected_sid)
    }

    /// Create a private directory with `O:<sid>D:P(A;;GA;;;<sid>)` (or verify an
    /// existing directory has zero reparse points and strict owner-only DACL).
    pub fn ensure_private_dir(dir: &Path, owner_sid: &str) -> Result<(), String> {
        if let Some(parent) = dir.parent() {
            if !parent.as_os_str().is_empty() && !parent.exists() {
                ensure_private_dir(parent, owner_sid)?;
            } else if !parent.as_os_str().is_empty() {
                reject_reparse_point(parent)?;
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

        {
            let guard = HandleGuard(handle);
            let mut written_total = 0usize;
            while written_total < bytes.len() {
                let mut written: u32 = 0;
                // SAFETY: `guard.0` is an open writable handle; slice is valid for reads.
                unsafe {
                    WriteFile(
                        guard.0,
                        Some(&bytes[written_total..]),
                        Some(&mut written),
                        None,
                    )
                }
                .map_err(|e| {
                    let _ = fs::remove_file(&tmp_path);
                    format!("WriteFile(tmp) failed: {e}")
                })?;
                written_total += written as usize;
            }
            // SAFETY: flush file data to storage before atomic rename.
            unsafe { FlushFileBuffers(guard.0) }.map_err(|e| {
                let _ = fs::remove_file(&tmp_path);
                format!("FlushFileBuffers(tmp) failed: {e}")
            })?;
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

    /// Write `pipe-endpoint.json` atomically under an owner-only `D:P` DACL.
    pub fn write_endpoint_file_atomic(
        path: &Path,
        record: &PipeEndpointRecord,
        owner_sid: &str,
    ) -> Result<(), String> {
        let json = serialize_pipe_endpoint_json(record)?;
        write_private_file_atomic(path, json.as_bytes(), owner_sid)
    }

    /// Read and verify `pipe-endpoint.json`, refusing reparse points, bad ACLs,
    /// oversized files (> 4 KiB), or pipes belonging to a different SID hash.
    pub fn read_endpoint_file_verified(
        path: &Path,
        expected_sid: &str,
    ) -> Result<PipeEndpointRecord, String> {
        if let Some(parent) = path.parent() {
            verify_path_no_reparse_and_owner_sddl(parent, expected_sid)?;
        }
        verify_path_no_reparse_and_owner_sddl(path, expected_sid)?;
        let meta =
            fs::metadata(path).map_err(|e| format!("failed to stat pipe-endpoint.json: {e}"))?;
        if meta.len() as usize > MAX_PIPE_ENDPOINT_BYTES {
            return Err(format!(
                "pipe-endpoint.json exceeds {MAX_PIPE_ENDPOINT_BYTES} bytes."
            ));
        }
        let bytes =
            fs::read(path).map_err(|e| format!("failed to read pipe-endpoint.json: {e}"))?;
        let expected_hash = sid_hash(expected_sid)?;
        parse_pipe_endpoint_json(&bytes, Some(&expected_hash))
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
            started_at: "2026-12-10T09:00:00Z".to_string(),
        }
    }

    #[test]
    fn round_trips_valid_endpoint_record_and_verifies_sid_hash() {
        let rec = sample_record();
        let json = serialize_pipe_endpoint_json(&rec).unwrap();
        let expected_hash = sid_hash(SAMPLE_SID).unwrap();
        let parsed = parse_pipe_endpoint_json(json.as_bytes(), Some(&expected_hash)).unwrap();
        assert_eq!(parsed, rec);
        assert!(parse_pipe_endpoint_json(json.as_bytes(), Some("deadbeefcafebabe")).is_err());
    }

    #[test]
    fn rejects_oversized_unknown_fields_wrong_role_and_bad_pid() {
        let rec = sample_record();
        // Reject unknown secret/token fields.
        let with_secret = format!(
            r#"{{"version":1,"pipe":"{}","pid":4242,"startedAt":"2026-12-10T09:00:00Z","token":"leak"}}"#,
            rec.pipe.replace('\\', "\\\\")
        );
        assert!(parse_pipe_endpoint_json(with_secret.as_bytes(), None).is_err());

        // Reject > 4 KiB payload.
        let huge = vec![b' '; MAX_PIPE_ENDPOINT_BYTES + 1];
        assert!(parse_pipe_endpoint_json(&huge, None).is_err());

        // Reject operator pipe in daemon endpoint file.
        let mut wrong_role = rec.clone();
        wrong_role.pipe = pipe_name_for_role(PipeRole::Operator, SAMPLE_SID, SAMPLE_NONCE).unwrap();
        assert!(serialize_pipe_endpoint_json(&wrong_role).is_err());

        // Reject pid 0 or wrong version.
        let mut zero_pid = rec.clone();
        zero_pid.pid = 0;
        assert!(serialize_pipe_endpoint_json(&zero_pid).is_err());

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
