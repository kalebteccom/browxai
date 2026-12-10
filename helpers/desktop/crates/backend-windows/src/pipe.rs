//! Windows named-pipe naming, SDDL DACL builder, peer SID/IL/token/PID
//! verification, hardened client connector (`SECURITY_SQOS_PRESENT |
//! SECURITY_IDENTIFICATION` and `GetNamedPipeServerProcessId`), and Windows
//! `CreateNamedPipeW` servers (RFC 0016 section 6.4, RFC 0028 sections 5.1
//! and 5.2).
//!
//! Security note: Windows pipe names under `\Device\NamedPipe` are enumerable
//! by local same-user processes, so the per-run 128-bit nonce prevents
//! collisions and squatting while the real access boundary is the strict
//! `O:<sid>D:P(A;;GA;;;<sid>)` DACL combined with peer SID, logon session,
//! integrity level, non-restricted token, and non-AppContainer verification.
//!
//! Pure helpers compile and run unit tests on Linux and macOS CI too.

use crate::sha256::sha256_hex;

/// Prefix required for every Windows local named pipe path.
pub const PIPE_PREFIX: &str = r"\\.\pipe\";

/// Prefix for browxai's desktop helper pipe name.
pub const HELPER_PIPE_STEM: &str = "browxai-desktop-";

/// Length of the lowercase hex SID hash prefix in hardened pipe names.
pub const PIPE_SID_HASH_HEX_LEN: usize = 16;

/// Length of the 128-bit cryptographic random lowercase hex nonce in hardened pipe names.
pub const PIPE_NONCE_HEX_LEN: usize = 32;

/// Well-known Windows integrity level RIDs.
pub const SECURITY_MANDATORY_UNTRUSTED_RID: u32 = 0x0000;
pub const SECURITY_MANDATORY_LOW_RID: u32 = 0x1000;
pub const SECURITY_MANDATORY_MEDIUM_RID: u32 = 0x2000;
pub const SECURITY_MANDATORY_HIGH_RID: u32 = 0x3000;

/// Logical role of a hardened browxai Windows named pipe (RFC 0028 section 5.1).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PipeRole {
    Daemon,
    Operator,
    Desktop,
}

impl PipeRole {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Daemon => "daemon",
            Self::Operator => "operator",
            Self::Desktop => "desktop",
        }
    }

    pub fn from_role_str(value: &str) -> Option<Self> {
        match value {
            "daemon" => Some(Self::Daemon),
            "operator" => Some(Self::Operator),
            "desktop" => Some(Self::Desktop),
            _ => None,
        }
    }
}

/// Non-sensitive diagnostic label for a pipe path (`role:<8-hex>` or `pipe:<8-hex>`),
/// avoiding raw pipe paths or SIDs in stderr logs and error strings.
pub fn redacted_pipe_label(pipe_name: &str) -> String {
    let short_hash = &sha256_hex(pipe_name.as_bytes())[..8];
    match parse_hardened_pipe_name(pipe_name) {
        Ok((role, _, _)) => format!("{}:{short_hash}", role.as_str()),
        Err(_) => format!("pipe:{short_hash}"),
    }
}

/// Derive `\\.\pipe\browxai-desktop-<user>` with a safe ASCII leaf.
pub fn pipe_name_for_user(username: &str) -> Result<String, String> {
    let trimmed = username.trim();
    if trimmed.is_empty() {
        return Err("Windows username is empty; cannot derive named pipe path.".to_string());
    }
    let sanitized: String = trimmed
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '.' || c == '_' || c == '-' {
                c.to_ascii_lowercase()
            } else {
                '_'
            }
        })
        .collect();
    if sanitized.is_empty() || sanitized.chars().all(|c| c == '.' || c == '_') {
        return Err(
            "Windows username has no usable ASCII characters for pipe derivation.".to_string(),
        );
    }
    let path = format!("{PIPE_PREFIX}{HELPER_PIPE_STEM}{sanitized}");
    validate_pipe_name(&path)?;
    Ok(path)
}

/// Derive `\\.\pipe\browxai-desktop-<nonce>` for a per-session helper pipe.
pub fn pipe_name_with_nonce(nonce: &str) -> Result<String, String> {
    let trimmed = nonce.trim();
    if trimmed.len() < 8
        || trimmed.len() > 64
        || !trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err("Windows pipe nonce must be 8..=64 ASCII alphanumeric characters.".to_string());
    }
    let path = format!("{PIPE_PREFIX}{HELPER_PIPE_STEM}{trimmed}");
    validate_pipe_name(&path)?;
    Ok(path)
}

/// Compute the 16-character lowercase hex SID hash:
/// first 16 hex chars of `SHA-256(canonical_user_sid)` (RFC 0028 section 5.1).
pub fn sid_hash(user_sid: &str) -> Result<String, String> {
    let trimmed = user_sid.trim();
    if !is_valid_sid(trimmed) {
        return Err("invalid Windows SID for pipe derivation.".to_string());
    }
    let canonical = trimmed.to_ascii_uppercase();
    let digest = sha256_hex(canonical.as_bytes());
    Ok(digest[..PIPE_SID_HASH_HEX_LEN].to_string())
}

/// Validate a 128-bit cryptographic random pipe nonce (32 lowercase hex chars).
pub fn is_valid_pipe_nonce(nonce: &str) -> bool {
    nonce.len() == PIPE_NONCE_HEX_LEN
        && nonce
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn is_valid_sid_hash(hash: &str) -> bool {
    hash.len() == PIPE_SID_HASH_HEX_LEN
        && hash
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// Derive a hardened per-run pipe path (RFC 0028 section 5.1):
/// `\\.\pipe\browxai-<role>-<sid-hash>-<nonce>`.
pub fn pipe_name_for_role(role: PipeRole, user_sid: &str, nonce: &str) -> Result<String, String> {
    if !is_valid_pipe_nonce(nonce) {
        return Err(
            "Windows pipe nonce must be exactly 32 lowercase hexadecimal characters.".to_string(),
        );
    }
    let hash = sid_hash(user_sid)?;
    let path = format!("{PIPE_PREFIX}browxai-{}-{hash}-{nonce}", role.as_str());
    validate_pipe_name(&path)?;
    Ok(path)
}

/// Parse and validate a hardened pipe name `\\.\pipe\browxai-<role>-<sid-hash>-<nonce>`.
pub fn parse_hardened_pipe_name(path: &str) -> Result<(PipeRole, String, String), String> {
    validate_pipe_name(path)?;
    let leaf = path
        .strip_prefix(PIPE_PREFIX)
        .ok_or_else(|| "Windows pipe path must start with local pipe prefix.".to_string())?;
    let rest = leaf
        .strip_prefix("browxai-")
        .ok_or_else(|| "Windows pipe name must start with 'browxai-'.".to_string())?;
    let parts: Vec<&str> = rest.split('-').collect();
    if parts.len() != 3 {
        return Err(
            "hardened Windows pipe name must match browxai-<role>-<sid-hash>-<nonce>.".to_string(),
        );
    }
    let role = PipeRole::from_role_str(parts[0])
        .ok_or_else(|| "hardened Windows pipe name has an unknown role.".to_string())?;
    if !is_valid_sid_hash(parts[1]) {
        return Err(
            "hardened Windows pipe name has an invalid 16-char lowercase hex SID hash.".to_string(),
        );
    }
    if !is_valid_pipe_nonce(parts[2]) {
        return Err(
            "hardened Windows pipe name has an invalid 32-char lowercase hex nonce.".to_string(),
        );
    }
    Ok((role, parts[1].to_string(), parts[2].to_string()))
}

/// Validate a Windows named pipe path (`\\.\pipe\<leaf>`).
pub fn validate_pipe_name(path: &str) -> Result<(), String> {
    let Some(leaf) = path.strip_prefix(PIPE_PREFIX) else {
        return Err("Windows pipe path must start with local pipe prefix.".to_string());
    };
    if leaf.is_empty() {
        return Err("Windows pipe name is empty after prefix.".to_string());
    }
    if leaf.len() > 240 {
        return Err("Windows pipe name exceeds length cap.".to_string());
    }
    if leaf.chars().any(|c| c.is_control() || !c.is_ascii()) {
        return Err("Windows pipe name must contain printable ASCII characters only.".to_string());
    }
    if leaf.contains('\\') || leaf.contains('/') || leaf.contains("..") {
        return Err("Windows pipe name must not contain path separators or '..'.".to_string());
    }
    Ok(())
}

/// Strict validation for a string-form Windows SID (`S-1-<authority>-<subauth>...`).
/// Rejects any character that could inject extra ACEs or flags into an SDDL string.
pub fn is_valid_sid(sid: &str) -> bool {
    let mut parts = sid.split('-');
    if !matches!(parts.next(), Some("S" | "s")) {
        return false;
    }
    if parts.next() != Some("1") {
        return false;
    }
    let rest: Vec<&str> = parts.collect();
    if rest.len() < 2 {
        return false;
    }
    rest.iter()
        .all(|p| !p.is_empty() && p.len() <= 15 && p.bytes().all(|b| b.is_ascii_digit()))
}

/// Mode distinguishing single-instance pipes (which omit `FILE_CREATE_PIPE_INSTANCE`)
/// from multi-instance listener pipes (which retain `FILE_CREATE_PIPE_INSTANCE`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PipeInstanceMode {
    SingleInstance,
    MultiInstance,
}

/// Narrowed named-pipe access mask for single-instance pipes:
/// `READ_CONTROL | SYNCHRONIZE | FILE_READ_DATA | FILE_WRITE_DATA | FILE_READ_EA |
/// FILE_WRITE_EA | FILE_READ_ATTRIBUTES | FILE_WRITE_ATTRIBUTES` (omits
/// `WRITE_DAC`, `WRITE_OWNER`, `DELETE`, and `FILE_CREATE_PIPE_INSTANCE`).
pub const PIPE_SINGLE_INSTANCE_ACCESS_SDDL: &str = "0x0012019b";

/// Narrowed named-pipe access mask for multi-instance listener pipes:
/// `FILE_GENERIC_READ | FILE_GENERIC_WRITE` (`0x0012019f`, SDDL `FRFW`), which
/// adds only `FILE_CREATE_PIPE_INSTANCE` while still omitting `WRITE_DAC`,
/// `WRITE_OWNER`, and `DELETE`.
pub const PIPE_MULTI_INSTANCE_ACCESS_SDDL: &str = "0x0012019f";

/// Build a protected DACL SDDL string granting Generic All ONLY to `user_sid`
/// for private NTFS files and directories (`D:P(A;;GA;;;<sid>)`).
pub fn build_user_only_sddl(user_sid: &str) -> Result<String, String> {
    let trimmed = user_sid.trim();
    if !is_valid_sid(trimmed) {
        return Err("invalid Windows SID for DACL.".to_string());
    }
    let canonical = trimmed.to_ascii_uppercase();
    Ok(format!("D:P(A;;GA;;;{canonical})"))
}

/// Build an explicit owner + protected owner-only DACL SDDL string for NTFS
/// files and directories: `O:<sid>D:P(A;;GA;;;<sid>)` (never `D:PAI`).
pub fn build_owner_and_dacl_sddl(user_sid: &str) -> Result<String, String> {
    let trimmed = user_sid.trim();
    let dacl = build_user_only_sddl(trimmed)?;
    let canonical = trimmed.to_ascii_uppercase();
    Ok(format!("O:{canonical}{dacl}"))
}

/// Build an explicit owner + narrowed protected owner-only DACL SDDL string
/// for named pipes (omitting `WRITE_DAC`, `WRITE_OWNER`, `DELETE`, and for
/// single-instance pipes also omitting `FILE_CREATE_PIPE_INSTANCE`).
pub fn build_pipe_owner_and_dacl_sddl(
    user_sid: &str,
    mode: PipeInstanceMode,
) -> Result<String, String> {
    let trimmed = user_sid.trim();
    if !is_valid_sid(trimmed) {
        return Err("invalid Windows SID for pipe DACL.".to_string());
    }
    let canonical = trimmed.to_ascii_uppercase();
    let rights = match mode {
        PipeInstanceMode::SingleInstance => PIPE_SINGLE_INSTANCE_ACCESS_SDDL,
        PipeInstanceMode::MultiInstance => PIPE_MULTI_INSTANCE_ACCESS_SDDL,
    };
    Ok(format!("O:{canonical}D:P(A;;{rights};;;{canonical})"))
}

/// Verify a named-pipe SDDL string grants ONLY the exact narrowed owner-only
/// `D:P` access mask required for `mode`:
/// - `SingleInstance`: strictly `0x0012019b` (rejects `0x0012019f`/`FRFW`)
/// - `MultiInstance`: strictly `0x0012019f` / `FRFW` (rejects `0x0012019b`)
///
/// Always rejects `GA`, `FA`, `WRITE_DAC`, `WRITE_OWNER`, `DELETE`, `D:PAI`,
/// and any wildcard/group/secondary ACEs.
pub fn validate_user_only_pipe_sddl(
    sddl: &str,
    expected_sid: &str,
    mode: PipeInstanceMode,
) -> Result<(), String> {
    let sid = expected_sid.trim();
    if !is_valid_sid(sid) {
        return Err("invalid expected Windows SID.".to_string());
    }
    let canonical = sid.to_ascii_uppercase();
    let allowed: &[&str] = match mode {
        PipeInstanceMode::SingleInstance => &[PIPE_SINGLE_INSTANCE_ACCESS_SDDL, "0x12019b"],
        PipeInstanceMode::MultiInstance => &[PIPE_MULTI_INSTANCE_ACCESS_SDDL, "0x12019f", "FRFW"],
    };
    for rights in allowed {
        let dacl = format!("D:P(A;;{rights};;;{canonical})");
        let owned = format!("O:{canonical}{dacl}");
        if sddl.eq_ignore_ascii_case(&dacl) || sddl.eq_ignore_ascii_case(&owned) {
            return Ok(());
        }
    }
    Err(
        "refusing non-owner-only or wrong-mode pipe SDDL (expected strict narrowed protected D:P DACL)."
            .to_string(),
    )
}

/// Verify an SDDL string grants access exclusively to `expected_sid` with a
/// protected (`D:P`, never `D:PAI`) DACL and no wildcard/group/secondary ACEs.
pub fn validate_user_only_sddl(sddl: &str, expected_sid: &str) -> Result<(), String> {
    if validate_user_only_pipe_sddl(sddl, expected_sid, PipeInstanceMode::SingleInstance).is_ok()
        || validate_user_only_pipe_sddl(sddl, expected_sid, PipeInstanceMode::MultiInstance).is_ok()
    {
        return Ok(());
    }
    let sid = expected_sid.trim();
    if !is_valid_sid(sid) {
        return Err("invalid expected Windows SID.".to_string());
    }
    let canonical = sid.to_ascii_uppercase();
    let expected_dacl = format!("D:P(A;;GA;;;{canonical})");
    let expected_owned = format!("O:{canonical}{expected_dacl}");
    if sddl == expected_dacl || sddl == expected_owned {
        return Ok(());
    }
    Err("refusing non-owner-only pipe SDDL (expected strict protected D:P DACL).".to_string())
}

/// Verify an NTFS file/directory read-back SDDL string grants access exclusively
/// to `expected_sid` with a protected (`D:P`, never `D:PAI`) DACL and no
/// inherited, wildcard, group, or secondary ACEs.
pub fn validate_user_only_fs_sddl(sddl: &str, expected_sid: &str) -> Result<(), String> {
    if validate_user_only_sddl(sddl, expected_sid).is_ok() {
        return Ok(());
    }
    let sid = expected_sid.trim();
    if !is_valid_sid(sid) {
        return Err("invalid expected Windows SID.".to_string());
    }
    let canonical = sid.to_ascii_uppercase();
    let expected_fa = format!("D:P(A;;FA;;;{canonical})");
    let expected_owned_fa = format!("O:{canonical}{expected_fa}");
    if sddl == expected_fa || sddl == expected_owned_fa {
        return Ok(());
    }
    Err("refusing non-owner-only NTFS SDDL (expected strict protected D:P DACL).".to_string())
}

/// Constant-format check that the connecting peer's SID equals our user SID.
pub fn client_sid_matches(expected_sid: &str, client_sid: &str) -> bool {
    let a = expected_sid.trim();
    let b = client_sid.trim();
    is_valid_sid(a) && is_valid_sid(b) && a.eq_ignore_ascii_case(b)
}

/// Security attributes extracted from a peer process and its primary token.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PeerTokenSecurity {
    pub pid: u32,
    pub session_id: u32,
    pub sid: String,
    pub creation_time_100ns: u64,
    pub integrity_rid: u32,
    pub is_restricted: bool,
    pub is_app_container: bool,
}

/// Expected peer security policy enforced on every pipe server and client connection.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExpectedPeerPolicy<'a> {
    pub expected_sid: &'a str,
    pub expected_session: u32,
    pub min_integrity_rid: u32,
    pub expected_pid: Option<u32>,
    pub expected_creation_time_100ns: Option<u64>,
}

/// Verify a peer process's PID, process creation time, logon session, user SID,
/// Integrity Level (`>= min_integrity_rid`), non-restricted token, and
/// non-AppContainer posture BEFORE sending or reading a single byte.
pub fn verify_peer_security(
    policy: &ExpectedPeerPolicy<'_>,
    peer: &PeerTokenSecurity,
) -> Result<(), String> {
    if peer.pid == 0 {
        return Err("windows-app-peer-verify-failed: peer process ID is 0.".to_string());
    }
    if let Some(wanted_pid) = policy.expected_pid {
        if peer.pid != wanted_pid {
            return Err(format!(
                "windows-app-peer-pid-mismatch: peer pid {} does not match expected pid {wanted_pid}.",
                peer.pid
            ));
        }
    }
    if let Some(wanted_start) = policy.expected_creation_time_100ns {
        if peer.creation_time_100ns == 0 || peer.creation_time_100ns != wanted_start {
            return Err(
                "windows-app-peer-start-mismatch: peer process creation time does not match."
                    .to_string(),
            );
        }
    }
    if peer.session_id != policy.expected_session {
        return Err(
            "windows-app-client-sid-mismatch: peer process is outside this logon session."
                .to_string(),
        );
    }
    if !client_sid_matches(policy.expected_sid, &peer.sid) {
        return Err(
            "windows-app-client-sid-mismatch: peer SID does not match current user.".to_string(),
        );
    }
    if peer.is_app_container {
        return Err(
            "windows-app-peer-sandbox-rejected: AppContainer peers are refused.".to_string(),
        );
    }
    if peer.is_restricted {
        return Err(
            "windows-app-peer-restricted-rejected: restricted-token peers are refused.".to_string(),
        );
    }
    if peer.integrity_rid < policy.min_integrity_rid {
        return Err(
            "windows-app-peer-integrity-too-low: peer integrity level is below required floor."
                .to_string(),
        );
    }
    Ok(())
}

/// Backwards-compatible wrapper checking PID, session, and SID at medium integrity.
pub fn verify_peer_identity(
    expected_sid: &str,
    peer_sid: &str,
    expected_session: u32,
    peer_session: u32,
    expected_pid: Option<u32>,
    peer_pid: u32,
) -> Result<(), String> {
    let policy = ExpectedPeerPolicy {
        expected_sid,
        expected_session,
        min_integrity_rid: SECURITY_MANDATORY_MEDIUM_RID,
        expected_pid,
        expected_creation_time_100ns: None,
    };
    let peer = PeerTokenSecurity {
        pid: peer_pid,
        session_id: peer_session,
        sid: peer_sid.to_string(),
        creation_time_100ns: 1,
        integrity_rid: SECURITY_MANDATORY_MEDIUM_RID,
        is_restricted: false,
        is_app_container: false,
    };
    verify_peer_security(&policy, &peer)
}

#[cfg(windows)]
pub mod server {
    use std::ffi::c_void;
    use std::io::{self, BufRead, BufReader, Read, Write};
    use std::ptr;

    use windows::core::{PCWSTR, PWSTR};
    use windows::Win32::Foundation::{
        CloseHandle, DuplicateHandle, GetLastError, LocalFree, DUPLICATE_SAME_ACCESS,
        ERROR_BROKEN_PIPE, ERROR_IO_PENDING, ERROR_OPERATION_ABORTED, ERROR_PIPE_CONNECTED,
        FILETIME, HANDLE, HLOCAL, INVALID_HANDLE_VALUE, WAIT_OBJECT_0, WAIT_TIMEOUT,
    };
    use windows::Win32::Security::Authorization::{
        ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
        SDDL_REVISION_1,
    };
    use windows::Win32::Security::Cryptography::{
        BCryptGenRandom, BCRYPT_USE_SYSTEM_PREFERRED_RNG,
    };
    use windows::Win32::Security::{
        GetSidSubAuthority, GetSidSubAuthorityCount, GetTokenInformation, TokenHasRestrictions,
        TokenIntegrityLevel, TokenIsAppContainer, TokenUser, PSECURITY_DESCRIPTOR,
        SECURITY_ATTRIBUTES, TOKEN_MANDATORY_LABEL, TOKEN_QUERY, TOKEN_USER,
    };
    use windows::Win32::Storage::FileSystem::{
        FlushFileBuffers, ReadFile, WriteFile, FILE_FLAG_FIRST_PIPE_INSTANCE, PIPE_ACCESS_DUPLEX,
    };
    use windows::Win32::System::Pipes::{
        ConnectNamedPipe, CreateNamedPipeW, DisconnectNamedPipe, GetNamedPipeClientProcessId,
        PIPE_READMODE_BYTE, PIPE_REJECT_REMOTE_CLIENTS, PIPE_TYPE_BYTE, PIPE_WAIT,
    };
    use windows::Win32::System::RemoteDesktop::ProcessIdToSessionId;
    use windows::Win32::System::Threading::{
        CreateEventW, GetCurrentProcess, GetCurrentProcessId, GetCurrentThread, GetProcessTimes,
        OpenProcess, OpenProcessToken, SetEvent, WaitForMultipleObjects, WaitForSingleObject,
        INFINITE, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    use windows::Win32::System::IO::{
        CancelIoEx, CancelSynchronousIo, GetOverlappedResult, OVERLAPPED,
    };

    use browxai_desktop_core::{dispatch_line, DesktopBackend};
    use browxai_desktop_protocol::MAX_FRAME_BYTES;

    use crate::sha256::encode_lower_hex;

    use super::{
        build_owner_and_dacl_sddl, build_pipe_owner_and_dacl_sddl, redacted_pipe_label,
        validate_pipe_name, validate_user_only_pipe_sddl, validate_user_only_sddl,
        verify_peer_security, ExpectedPeerPolicy, PeerTokenSecurity, PipeInstanceMode,
        SECURITY_MANDATORY_MEDIUM_RID,
    };

    pub(crate) fn to_wide_nul(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    /// RAII guard for Win32 `LocalAlloc` buffers (`ConvertSidToStringSidW`, SDDL strings, SDs).
    pub(crate) struct LocalAllocGuard(pub HLOCAL);

    impl Drop for LocalAllocGuard {
        fn drop(&mut self) {
            if !self.0 .0.is_null() {
                // SAFETY: owned LocalAlloc pointer freed once on drop.
                unsafe {
                    let _ = LocalFree(Some(self.0));
                }
            }
        }
    }

    /// Generate 128 cryptographically random bits as 32 lowercase hex characters
    /// via `BCryptGenRandom(BCRYPT_USE_SYSTEM_PREFERRED_RNG)`.
    pub fn generate_nonce_hex() -> Result<String, String> {
        let mut bytes = [0u8; 16];
        // SAFETY: `bytes` is a valid mutable 16-byte buffer; system-preferred RNG requires no handle.
        unsafe { BCryptGenRandom(None, &mut bytes, BCRYPT_USE_SYSTEM_PREFERRED_RNG) }
            .ok()
            .map_err(|e| format!("BCryptGenRandom failed: {e}"))?;
        Ok(encode_lower_hex(&bytes))
    }

    /// Allocate an 8-byte aligned buffer (`Vec<usize>`) for `GetTokenInformation`
    /// structs such as `TOKEN_USER` and `TOKEN_MANDATORY_LABEL`.
    fn query_token_info_aligned(
        token: HANDLE,
        class: windows::Win32::Security::TOKEN_INFORMATION_CLASS,
    ) -> Result<Vec<usize>, String> {
        let mut needed: u32 = 0;
        // SAFETY: querying required buffer size with null buffer is documented Win32 behavior.
        let _ = unsafe { GetTokenInformation(token, class, None, 0, &mut needed) };
        if needed == 0 {
            return Err("GetTokenInformation returned zero length.".to_string());
        }
        let words = (needed as usize).div_ceil(std::mem::size_of::<usize>());
        let mut buf = vec![0usize; words];
        let byte_cap = (words * std::mem::size_of::<usize>()) as u32;
        // SAFETY: `buf` is usize-aligned and sized to at least `needed` bytes.
        unsafe {
            GetTokenInformation(
                token,
                class,
                Some(buf.as_mut_ptr().cast::<c_void>()),
                byte_cap,
                &mut needed,
            )
        }
        .map_err(|e| format!("GetTokenInformation failed: {e}"))?;
        Ok(buf)
    }

    /// Read process creation time as 64-bit 100ns FILETIME ticks.
    pub(crate) fn process_creation_time_100ns(process: HANDLE) -> Result<u64, String> {
        let mut creation = FILETIME::default();
        let mut exit_t = FILETIME::default();
        let mut kernel_t = FILETIME::default();
        let mut user_t = FILETIME::default();
        // SAFETY: `process` is a valid queryable handle and all FILETIME pointers are valid.
        unsafe {
            GetProcessTimes(
                process,
                &mut creation,
                &mut exit_t,
                &mut kernel_t,
                &mut user_t,
            )
        }
        .map_err(|e| format!("GetProcessTimes failed: {e}"))?;
        Ok(((creation.dwHighDateTime as u64) << 32) | (creation.dwLowDateTime as u64))
    }

    /// Current process creation time as 64-bit 100ns FILETIME ticks.
    pub fn current_process_creation_time_100ns() -> Result<u64, String> {
        // SAFETY: `GetCurrentProcess` returns a pseudo-handle requiring no close.
        process_creation_time_100ns(unsafe { GetCurrentProcess() })
    }

    /// Read full token security attributes (SID, integrity RID, restricted, AppContainer)
    /// for an already-open `process` handle.
    pub(crate) fn inspect_process_security(
        process: HANDLE,
        pid: u32,
    ) -> Result<PeerTokenSecurity, String> {
        let mut session_id: u32 = 0;
        // SAFETY: `ProcessIdToSessionId` writes a u32 session ID.
        unsafe { ProcessIdToSessionId(pid, &mut session_id) }
            .map_err(|e| format!("ProcessIdToSessionId failed: {e}"))?;
        let creation_time_100ns = process_creation_time_100ns(process)?;

        let mut token = HANDLE::default();
        // SAFETY: `process` is open and `token` receives the query-only token handle.
        unsafe { OpenProcessToken(process, TOKEN_QUERY, &mut token) }
            .map_err(|e| format!("OpenProcessToken failed: {e}"))?;
        let _token_guard = HandleGuard(token);

        let user_buf = query_token_info_aligned(token, TokenUser)?;
        // SAFETY: `user_buf` is usize-aligned and populated by `GetTokenInformation(TokenUser)`.
        let token_user = unsafe { &*(user_buf.as_ptr().cast::<TOKEN_USER>()) };
        let mut sid_wide = PWSTR::null();
        // SAFETY: `token_user.User.Sid` is valid for `user_buf`'s lifetime; guarded by LocalAllocGuard.
        unsafe { ConvertSidToStringSidW(token_user.User.Sid, &mut sid_wide) }
            .map_err(|e| format!("ConvertSidToStringSidW failed: {e}"))?;
        let _sid_guard = LocalAllocGuard(HLOCAL(sid_wide.0.cast::<c_void>()));
        // SAFETY: `sid_wide` is NUL-terminated UTF-16 and freed by `_sid_guard` even on error.
        let sid = unsafe { sid_wide.to_string() }
            .map_err(|e| format!("SID UTF-16 decode failed: {e}"))?;

        let il_buf = query_token_info_aligned(token, TokenIntegrityLevel)?;
        // SAFETY: `il_buf` is usize-aligned and populated by `GetTokenInformation(TokenIntegrityLevel)`.
        let label = unsafe { &*(il_buf.as_ptr().cast::<TOKEN_MANDATORY_LABEL>()) };
        let integrity_rid = unsafe {
            let count_ptr = GetSidSubAuthorityCount(label.Label.Sid);
            if count_ptr.is_null() || *count_ptr == 0 {
                return Err("TokenIntegrityLevel SID has zero subauthorities.".to_string());
            }
            let last_idx = (*count_ptr as u32) - 1;
            let rid_ptr = GetSidSubAuthority(label.Label.Sid, last_idx);
            if rid_ptr.is_null() {
                return Err("GetSidSubAuthority returned null.".to_string());
            }
            *rid_ptr
        };

        let mut has_restrictions_raw: u32 = 0;
        let mut restr_len: u32 = 0;
        // SAFETY: queries u32 TokenHasRestrictions flag into stack variable; fails closed on error.
        let is_restricted = unsafe {
            GetTokenInformation(
                token,
                TokenHasRestrictions,
                Some((&mut has_restrictions_raw as *mut u32).cast::<c_void>()),
                std::mem::size_of::<u32>() as u32,
                &mut restr_len,
            )
        }
        .map(|()| has_restrictions_raw != 0)
        .unwrap_or(true);

        let mut is_app_container_raw: u32 = 0;
        let mut ret_len: u32 = 0;
        // SAFETY: queries u32 TokenIsAppContainer flag into stack variable.
        let is_app_container = unsafe {
            GetTokenInformation(
                token,
                TokenIsAppContainer,
                Some((&mut is_app_container_raw as *mut u32).cast::<c_void>()),
                std::mem::size_of::<u32>() as u32,
                &mut ret_len,
            )
        }
        .map(|()| is_app_container_raw != 0)
        .unwrap_or(true); // Fail closed if AppContainer status cannot be determined.

        Ok(PeerTokenSecurity {
            pid,
            session_id,
            sid,
            creation_time_100ns,
            integrity_rid,
            is_restricted,
            is_app_container,
        })
    }

    pub fn current_user_sid() -> Result<String, String> {
        let self_pid = unsafe { GetCurrentProcessId() };
        // SAFETY: `GetCurrentProcess` returns a pseudo-handle requiring no close.
        Ok(inspect_process_security(unsafe { GetCurrentProcess() }, self_pid)?.sid)
    }

    pub(crate) fn current_process_security() -> Result<PeerTokenSecurity, String> {
        let self_pid = unsafe { GetCurrentProcessId() };
        // SAFETY: `GetCurrentProcess` returns a pseudo-handle requiring no close.
        inspect_process_security(unsafe { GetCurrentProcess() }, self_pid)
    }

    /// Open `initial_pid` FIRST so the kernel keeps that exact process object
    /// alive, verify `creation_time_100ns` against `expected_creation_time_100ns`
    /// (the real defense against PID reuse, since `GetNamedPipe*ProcessId` returns
    /// the PID recorded at connect time), confirm the pipe PID query matches, and
    /// enforce SID + session + IL + non-restricted + non-AppContainer.
    pub(crate) fn verify_pipe_peer_with_start_time_pin<F>(
        initial_pid: u32,
        recheck_pid: F,
        expected_pid: Option<u32>,
        expected_creation_time_100ns: Option<u64>,
    ) -> Result<PeerTokenSecurity, String>
    where
        F: FnOnce() -> Result<u32, String>,
    {
        if initial_pid == 0 {
            return Err("windows-app-peer-verify-failed: peer pid is 0.".to_string());
        }
        let self_sec = current_process_security()?;
        // 1. Open process handle FIRST so the kernel pins this process object while we read its
        //    creation time and primary token.
        // SAFETY: opens peer process with query-only rights.
        let proc_handle =
            unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, initial_pid) }
                .map_err(|e| format!("OpenProcess failed: {e}"))?;
        let _proc_guard = HandleGuard(proc_handle);

        // 2. Sanity check pipe PID consistency; anti-reuse binding is enforced by
        //    comparing `peer_sec.creation_time_100ns` against `expected_creation_time_100ns`.
        let confirmed_pid = recheck_pid()?;
        if confirmed_pid != initial_pid {
            return Err(
                "windows-app-peer-pid-changed: pipe peer PID changed during verification."
                    .to_string(),
            );
        }

        let peer_sec = inspect_process_security(proc_handle, confirmed_pid)?;
        let policy = ExpectedPeerPolicy {
            expected_sid: &self_sec.sid,
            expected_session: self_sec.session_id,
            min_integrity_rid: self_sec.integrity_rid.max(SECURITY_MANDATORY_MEDIUM_RID),
            expected_pid,
            expected_creation_time_100ns,
        };
        verify_peer_security(&policy, &peer_sec)?;
        Ok(peer_sec)
    }

    pub(crate) fn verify_client_sid(
        pipe: HANDLE,
        expected_pid: Option<u32>,
    ) -> Result<PeerTokenSecurity, String> {
        let query = || -> Result<u32, String> {
            let mut client_pid: u32 = 0;
            // SAFETY: `pipe` is a connected server-side named pipe handle.
            unsafe { GetNamedPipeClientProcessId(pipe, &mut client_pid) }
                .map_err(|e| format!("GetNamedPipeClientProcessId failed: {e}"))?;
            Ok(client_pid)
        };
        let initial_pid = query()?;
        verify_pipe_peer_with_start_time_pin(initial_pid, query, expected_pid, None)
    }

    pub(crate) struct SecurityDescriptorGuard(pub PSECURITY_DESCRIPTOR);

    impl Drop for SecurityDescriptorGuard {
        fn drop(&mut self) {
            if !self.0 .0.is_null() {
                // SAFETY: allocated by `ConvertStringSecurityDescriptorToSecurityDescriptorW`.
                unsafe {
                    let _ = LocalFree(Some(HLOCAL(self.0 .0)));
                }
            }
        }
    }

    pub(crate) fn build_owner_only_sd(owner_sid: &str) -> Result<SecurityDescriptorGuard, String> {
        let sddl = build_owner_and_dacl_sddl(owner_sid)?;
        validate_user_only_sddl(&sddl, owner_sid)?;
        let sddl_wide = to_wide_nul(&sddl);
        let mut sd = PSECURITY_DESCRIPTOR(ptr::null_mut());
        // SAFETY: `sddl_wide` is NUL-terminated UTF-16; `sd` is freed on drop via `LocalFree`.
        unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                PCWSTR(sddl_wide.as_ptr()),
                SDDL_REVISION_1,
                &mut sd,
                None,
            )
        }
        .map_err(|e| format!("ConvertStringSecurityDescriptorToSecurityDescriptorW failed: {e}"))?;
        Ok(SecurityDescriptorGuard(sd))
    }

    /// Build a narrowed owner-only security descriptor for named pipes
    /// (omitting `WRITE_DAC`, `WRITE_OWNER`, `DELETE`, and for single-instance
    /// pipes also omitting `FILE_CREATE_PIPE_INSTANCE`).
    pub(crate) fn build_pipe_owner_only_sd(
        owner_sid: &str,
        mode: PipeInstanceMode,
    ) -> Result<SecurityDescriptorGuard, String> {
        let sddl = build_pipe_owner_and_dacl_sddl(owner_sid, mode)?;
        validate_user_only_pipe_sddl(&sddl, owner_sid, mode)?;
        let sddl_wide = to_wide_nul(&sddl);
        let mut sd = PSECURITY_DESCRIPTOR(ptr::null_mut());
        // SAFETY: `sddl_wide` is NUL-terminated UTF-16; `sd` is freed on drop via `LocalFree`.
        unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                PCWSTR(sddl_wide.as_ptr()),
                SDDL_REVISION_1,
                &mut sd,
                None,
            )
        }
        .map_err(|e| format!("ConvertStringSecurityDescriptorToSecurityDescriptorW failed: {e}"))?;
        Ok(SecurityDescriptorGuard(sd))
    }

    /// Duplicate the current thread's real Win32 handle so another thread can
    /// wake a blocking synchronous I/O call via `CancelSynchronousIo`.
    pub(crate) fn duplicate_current_thread_handle() -> io::Result<HandleGuard> {
        let mut real_handle = HANDLE::default();
        // SAFETY: duplicates the current thread pseudo-handle into a real closeable handle.
        unsafe {
            DuplicateHandle(
                GetCurrentProcess(),
                GetCurrentThread(),
                GetCurrentProcess(),
                &mut real_handle,
                0,
                false,
                DUPLICATE_SAME_ACCESS,
            )
        }
        .map_err(|e| io::Error::other(format!("DuplicateHandle(thread) failed: {e}")))?;
        Ok(HandleGuard(real_handle))
    }

    pub(crate) fn cancel_thread_sync_io(thread_handle: HANDLE) {
        // SAFETY: `thread_handle` is a valid duplicated Win32 thread handle.
        let _ = unsafe { CancelSynchronousIo(thread_handle) };
    }

    pub(crate) struct HandleGuard(pub HANDLE);
    // SAFETY: Win32 kernel HANDLEs are process-wide object handles safe to move and share across threads.
    unsafe impl Send for HandleGuard {}
    unsafe impl Sync for HandleGuard {}
    impl Drop for HandleGuard {
        fn drop(&mut self) {
            if !self.0.is_invalid() {
                // SAFETY: owned Win32 handle closed once on drop.
                let _ = unsafe { CloseHandle(self.0) };
            }
        }
    }

    /// Full-duplex overlapped pipe stream (avoids Win32 NPFS synchronous
    /// ReadFile/WriteFile serialization deadlocks when reading and writing
    /// concurrently on two threads).
    pub(crate) struct OverlappedPipeStream(pub HANDLE);

    pub(crate) fn new_manual_event() -> io::Result<HandleGuard> {
        // SAFETY: creates an unnamed manual-reset unsignaled event handle owned by HandleGuard.
        let ev = unsafe { CreateEventW(None, true, false, None) }
            .map_err(|e| io::Error::other(format!("CreateEventW failed: {e}")))?;
        Ok(HandleGuard(ev))
    }

    pub(crate) fn signal_stop_event(event: HANDLE) {
        // SAFETY: `event` is a valid manual-reset event handle owned by an Arc<HandleGuard>.
        let _ = unsafe { SetEvent(event) };
    }

    impl OverlappedPipeStream {
        /// Perform an overlapped read that also wakes deterministically when
        /// `stop_event` is signaled, cancelling the pending I/O and waiting for
        /// kernel completion before returning so `OVERLAPPED` and `buf` never UAF.
        pub(crate) fn read_with_stop(
            &mut self,
            buf: &mut [u8],
            stop_event: HANDLE,
        ) -> io::Result<usize> {
            // SAFETY: polling a valid event handle with timeout 0.
            if unsafe { WaitForSingleObject(stop_event, 0) } == WAIT_OBJECT_0 {
                return Ok(0);
            }
            let ev = new_manual_event()?;
            let mut ov = OVERLAPPED {
                hEvent: ev.0,
                ..Default::default()
            };
            let mut read_bytes: u32 = 0;
            // SAFETY: `self.0` was opened with FILE_FLAG_OVERLAPPED; `buf` and `ov` outlive completion.
            let res = unsafe { ReadFile(self.0, Some(buf), None, Some(&mut ov)) };
            match res {
                Ok(()) => {
                    // SAFETY: completed synchronously; query transferred byte count.
                    unsafe { GetOverlappedResult(self.0, &ov, &mut read_bytes, true) }
                        .map_err(|e| io::Error::other(e.to_string()))?;
                    Ok(read_bytes as usize)
                }
                Err(err) if err.code() == ERROR_IO_PENDING.into() => {
                    let handles = [ev.0, stop_event];
                    // SAFETY: both handles stay alive across WaitForMultipleObjects.
                    let wait = unsafe { WaitForMultipleObjects(&handles, false, INFINITE) };
                    if wait == WAIT_OBJECT_0 {
                        // SAFETY: `ev.0` signaled; read completed.
                        match unsafe { GetOverlappedResult(self.0, &ov, &mut read_bytes, true) } {
                            Ok(()) => Ok(read_bytes as usize),
                            Err(wait_err)
                                if wait_err.code() == ERROR_BROKEN_PIPE.into()
                                    || wait_err.code() == ERROR_OPERATION_ABORTED.into() =>
                            {
                                Ok(0)
                            }
                            Err(wait_err) => Err(io::Error::other(wait_err.to_string())),
                        }
                    } else {
                        // `stop_event` signaled: cancel this specific OVERLAPPED read and
                        // wait for completion so the kernel drops references to `ov` and `buf`.
                        // SAFETY: `self.0` and `ov` remain valid until GetOverlappedResult returns.
                        let _ = unsafe { CancelIoEx(self.0, Some(&ov)) };
                        let _ = unsafe { GetOverlappedResult(self.0, &ov, &mut read_bytes, true) };
                        Ok(0)
                    }
                }
                Err(err)
                    if err.code() == ERROR_BROKEN_PIPE.into()
                        || err.code() == ERROR_OPERATION_ABORTED.into() =>
                {
                    Ok(0)
                }
                Err(err) => Err(io::Error::other(err.to_string())),
            }
        }
        /// Perform an overlapped write of `buf` that wakes deterministically on
        /// `stop_event` (cancelling pending I/O and waiting for kernel completion
        /// before returning; never blocks in synchronous `FlushFileBuffers`).
        pub(crate) fn write_all_with_stop(
            &mut self,
            mut buf: &[u8],
            stop_event: HANDLE,
        ) -> io::Result<()> {
            while !buf.is_empty() {
                // SAFETY: polling a valid event handle with timeout 0.
                if unsafe { WaitForSingleObject(stop_event, 0) } == WAIT_OBJECT_0 {
                    return Err(io::Error::new(
                        io::ErrorKind::BrokenPipe,
                        "pipe relay stopped",
                    ));
                }
                let ev = new_manual_event()?;
                let mut ov = OVERLAPPED {
                    hEvent: ev.0,
                    ..Default::default()
                };
                let mut written: u32 = 0;
                // SAFETY: `self.0` was opened with FILE_FLAG_OVERLAPPED; `buf` and `ov` outlive completion.
                let res = unsafe { WriteFile(self.0, Some(buf), None, Some(&mut ov)) };
                let n = match res {
                    Ok(()) => {
                        unsafe { GetOverlappedResult(self.0, &ov, &mut written, true) }
                            .map_err(|e| io::Error::other(e.to_string()))?;
                        written as usize
                    }
                    Err(err) if err.code() == ERROR_IO_PENDING.into() => {
                        let handles = [ev.0, stop_event];
                        // SAFETY: both handles stay alive across WaitForMultipleObjects.
                        let wait = unsafe { WaitForMultipleObjects(&handles, false, INFINITE) };
                        if wait == WAIT_OBJECT_0 {
                            unsafe { GetOverlappedResult(self.0, &ov, &mut written, true) }
                                .map_err(|e| io::Error::other(e.to_string()))?;
                            written as usize
                        } else {
                            // SAFETY: cancel pending write and wait so kernel drops `ov` and `buf`.
                            let _ = unsafe { CancelIoEx(self.0, Some(&ov)) };
                            let _ = unsafe { GetOverlappedResult(self.0, &ov, &mut written, true) };
                            return Err(io::Error::new(
                                io::ErrorKind::BrokenPipe,
                                "pipe relay stopped",
                            ));
                        }
                    }
                    Err(err) => return Err(io::Error::other(err.to_string())),
                };
                if n == 0 {
                    return Err(io::Error::new(
                        io::ErrorKind::WriteZero,
                        "overlapped pipe write wrote 0 bytes",
                    ));
                }
                buf = &buf[n..];
            }
            Ok(())
        }
    }

    /// Connect outcome distinguishing transient client disconnects (`ERROR_NO_DATA`
    /// or `ERROR_BROKEN_PIPE`) and bounded accept timeouts from fatal listener errors.
    pub(crate) enum OverlappedAcceptOutcome {
        Connected,
        ClientDisconnectedBeforeAccept,
        TimedOut,
    }

    pub(crate) fn connect_named_pipe_overlapped(
        pipe: HANDLE,
    ) -> Result<OverlappedAcceptOutcome, String> {
        connect_named_pipe_overlapped_timeout(pipe, INFINITE)
    }

    pub(crate) fn connect_named_pipe_overlapped_timeout(
        pipe: HANDLE,
        timeout_ms: u32,
    ) -> Result<OverlappedAcceptOutcome, String> {
        let ev = new_manual_event().map_err(|e| e.to_string())?;
        let mut ov = OVERLAPPED {
            hEvent: ev.0,
            ..Default::default()
        };
        const ERROR_NO_DATA_HR: u32 = 0x8007_00e8;
        // SAFETY: `pipe` was opened with FILE_FLAG_OVERLAPPED and `ov` stays pinned until GetOverlappedResult.
        match unsafe { ConnectNamedPipe(pipe, Some(&mut ov)) } {
            Ok(()) => Ok(OverlappedAcceptOutcome::Connected),
            Err(err) => {
                let code_u32 = err.code().0 as u32;
                if err.code() == ERROR_PIPE_CONNECTED.into() {
                    return Ok(OverlappedAcceptOutcome::Connected);
                }
                if code_u32 == ERROR_NO_DATA_HR || err.code() == ERROR_BROKEN_PIPE.into() {
                    return Ok(OverlappedAcceptOutcome::ClientDisconnectedBeforeAccept);
                }
                if err.code() == ERROR_IO_PENDING.into() {
                    let mut transferred: u32 = 0;
                    if timeout_ms != INFINITE {
                        // SAFETY: `ev.0` stays alive across WaitForSingleObject.
                        let wait = unsafe { WaitForSingleObject(ev.0, timeout_ms) };
                        if wait == WAIT_TIMEOUT {
                            // Cancel pending ConnectNamedPipe and inspect GetOverlappedResult:
                            // if a client connected right before CancelIoEx took effect, honor
                            // the completed connection instead of falsely returning TimedOut.
                            let _ = unsafe { CancelIoEx(pipe, Some(&ov)) };
                            return match unsafe {
                                GetOverlappedResult(pipe, &ov, &mut transferred, true)
                            } {
                                Ok(()) => Ok(OverlappedAcceptOutcome::Connected),
                                Err(wait_err) if wait_err.code() == ERROR_PIPE_CONNECTED.into() => {
                                    Ok(OverlappedAcceptOutcome::Connected)
                                }
                                Err(wait_err)
                                    if (wait_err.code().0 as u32) == ERROR_NO_DATA_HR
                                        || wait_err.code() == ERROR_BROKEN_PIPE.into() =>
                                {
                                    Ok(OverlappedAcceptOutcome::ClientDisconnectedBeforeAccept)
                                }
                                Err(_) => Ok(OverlappedAcceptOutcome::TimedOut),
                            };
                        }
                    }
                    // SAFETY: waits for overlapped ConnectNamedPipe completion on `ov`.
                    return match unsafe { GetOverlappedResult(pipe, &ov, &mut transferred, true) } {
                        Ok(()) => Ok(OverlappedAcceptOutcome::Connected),
                        Err(wait_err)
                            if (wait_err.code().0 as u32) == ERROR_NO_DATA_HR
                                || wait_err.code() == ERROR_BROKEN_PIPE.into() =>
                        {
                            Ok(OverlappedAcceptOutcome::ClientDisconnectedBeforeAccept)
                        }
                        Err(wait_err) => Err(format!(
                            "GetOverlappedResult(ConnectNamedPipe) failed: {wait_err}"
                        )),
                    };
                }
                Err(format!("ConnectNamedPipe failed: {err}"))
            }
        }
    }

    impl Read for OverlappedPipeStream {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            let ev = new_manual_event()?;
            let mut ov = OVERLAPPED {
                hEvent: ev.0,
                ..Default::default()
            };
            let mut read_bytes: u32 = 0;
            // SAFETY: `self.0` was opened with FILE_FLAG_OVERLAPPED; `buf` and `ov` outlive completion.
            let res = unsafe { ReadFile(self.0, Some(buf), None, Some(&mut ov)) };
            match res {
                Ok(()) => {
                    // SAFETY: completed synchronously; query transferred byte count.
                    unsafe { GetOverlappedResult(self.0, &ov, &mut read_bytes, true) }
                        .map_err(|e| io::Error::other(e.to_string()))?;
                    Ok(read_bytes as usize)
                }
                Err(err) if err.code() == ERROR_IO_PENDING.into() => {
                    // SAFETY: wait for overlapped ReadFile to complete.
                    match unsafe { GetOverlappedResult(self.0, &ov, &mut read_bytes, true) } {
                        Ok(()) => Ok(read_bytes as usize),
                        Err(wait_err)
                            if wait_err.code() == ERROR_BROKEN_PIPE.into()
                                || wait_err.code() == ERROR_OPERATION_ABORTED.into() =>
                        {
                            Ok(0)
                        }
                        Err(wait_err) => Err(io::Error::other(wait_err.to_string())),
                    }
                }
                Err(err)
                    if err.code() == ERROR_BROKEN_PIPE.into()
                        || err.code() == ERROR_OPERATION_ABORTED.into() =>
                {
                    Ok(0)
                }
                Err(err) => Err(io::Error::other(err.to_string())),
            }
        }
    }

    impl Write for OverlappedPipeStream {
        fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
            let ev = new_manual_event()?;
            let mut ov = OVERLAPPED {
                hEvent: ev.0,
                ..Default::default()
            };
            let mut written: u32 = 0;
            // SAFETY: `self.0` was opened with FILE_FLAG_OVERLAPPED; `buf` and `ov` outlive completion.
            let res = unsafe { WriteFile(self.0, Some(buf), None, Some(&mut ov)) };
            match res {
                Ok(()) => {
                    // SAFETY: completed synchronously; query written byte count.
                    unsafe { GetOverlappedResult(self.0, &ov, &mut written, true) }
                        .map_err(|e| io::Error::other(e.to_string()))?;
                    Ok(written as usize)
                }
                Err(err) if err.code() == ERROR_IO_PENDING.into() => {
                    // SAFETY: wait for overlapped WriteFile to complete.
                    unsafe { GetOverlappedResult(self.0, &ov, &mut written, true) }
                        .map_err(|e| io::Error::other(e.to_string()))?;
                    Ok(written as usize)
                }
                Err(err) => Err(io::Error::other(err.to_string())),
            }
        }

        fn flush(&mut self) -> io::Result<()> {
            // SAFETY: `self.0` is a valid connected named pipe handle.
            unsafe { FlushFileBuffers(self.0) }.map_err(|e| io::Error::other(e.to_string()))
        }
    }

    pub(crate) struct PipeStream(pub HANDLE);

    impl Read for PipeStream {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            let mut read_bytes: u32 = 0;
            // SAFETY: `self.0` is a valid connected named pipe handle; `buf` is valid for writes.
            let res = unsafe { ReadFile(self.0, Some(buf), Some(&mut read_bytes), None) };
            match res {
                Ok(()) => Ok(read_bytes as usize),
                Err(err) => {
                    if err.code() == ERROR_BROKEN_PIPE.into() {
                        Ok(0)
                    } else {
                        Err(io::Error::other(err.to_string()))
                    }
                }
            }
        }
    }

    impl Write for PipeStream {
        fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
            let mut written: u32 = 0;
            // SAFETY: `self.0` is a valid connected named pipe handle; `buf` is valid for reads.
            unsafe { WriteFile(self.0, Some(buf), Some(&mut written), None) }
                .map_err(|e| io::Error::other(e.to_string()))?;
            Ok(written as usize)
        }

        fn flush(&mut self) -> io::Result<()> {
            // SAFETY: `self.0` is a valid connected named pipe handle.
            unsafe { FlushFileBuffers(self.0) }.map_err(|e| io::Error::other(e.to_string()))
        }
    }

    fn read_bounded_line<R: BufRead>(
        reader: &mut R,
        out: &mut Vec<u8>,
        limit: usize,
    ) -> Result<usize, String> {
        let mut total = 0usize;
        loop {
            let available = reader
                .fill_buf()
                .map_err(|e| format!("failed to read pipe request: {e}"))?;
            if available.is_empty() {
                return Ok(total);
            }
            if let Some(pos) = available.iter().position(|&b| b == b'\n') {
                let take = pos + 1;
                if total + take > limit {
                    return Err(format!("request frame exceeded {limit} bytes"));
                }
                out.extend_from_slice(&available[..take]);
                reader.consume(take);
                return Ok(total + take);
            }
            let len = available.len();
            if total + len > limit {
                return Err(format!("request frame exceeded {limit} bytes"));
            }
            out.extend_from_slice(available);
            reader.consume(len);
            total += len;
        }
    }

    /// Create an owner-only DACL named pipe (`O:<sid>D:P(A;;GA;;;<sid>)`), accept
    /// one local same-session client, verify its SID/IL/non-restricted/non-AppContainer
    /// token, and serve JSON-RPC requests until disconnect or `close`.
    pub fn serve_named_pipe<B: DesktopBackend>(pipe_name: &str, backend: &B) -> Result<(), String> {
        validate_pipe_name(pipe_name)?;
        let label = redacted_pipe_label(pipe_name);
        let own_sid = current_user_sid()?;
        // Single-instance desktop helper pipe: omit WRITE_DAC, WRITE_OWNER, DELETE,
        // and FILE_CREATE_PIPE_INSTANCE (0x0012019b).
        let sd_guard = build_pipe_owner_only_sd(&own_sid, PipeInstanceMode::SingleInstance)?;
        let pipe_wide = to_wide_nul(pipe_name);

        let sa = SECURITY_ATTRIBUTES {
            nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: sd_guard.0 .0,
            bInheritHandle: false.into(),
        };

        // SAFETY: `pipe_wide` is NUL-terminated UTF-16 and `sa` carries our valid DACL.
        let pipe = unsafe {
            CreateNamedPipeW(
                PCWSTR(pipe_wide.as_ptr()),
                PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE,
                PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
                1,
                64 * 1024,
                64 * 1024,
                0,
                Some(&sa),
            )
        };
        drop(sd_guard);

        if pipe == INVALID_HANDLE_VALUE || pipe.is_invalid() {
            let err = unsafe { GetLastError() };
            return Err(format!(
                "windows-app-pipe-error: CreateNamedPipeW({label}) failed (err={}).",
                err.0
            ));
        }
        let _pipe_guard = HandleGuard(pipe);

        eprintln!("browxai-desktop-helper: listening ({label})");

        // SAFETY: blocks until one local client connects; ERROR_PIPE_CONNECTED is success.
        if let Err(err) = unsafe { ConnectNamedPipe(pipe, None) } {
            if err.code() != ERROR_PIPE_CONNECTED.into() {
                return Err(format!("ConnectNamedPipe({label}) failed: {err}"));
            }
        }

        if let Err(err) = verify_client_sid(pipe, None) {
            let _ = unsafe { DisconnectNamedPipe(pipe) };
            return Err(err);
        }

        let mut reader = BufReader::new(PipeStream(pipe));
        let mut writer = PipeStream(pipe);
        let mut buf = Vec::new();
        loop {
            buf.clear();
            let n = read_bounded_line(&mut reader, &mut buf, MAX_FRAME_BYTES)?;
            if n == 0 {
                break;
            }
            let line = std::str::from_utf8(&buf)
                .map_err(|_| "peer sent non-UTF-8 frame".to_string())?
                .trim();
            if line.is_empty() {
                continue;
            }
            let (response, should_close) = dispatch_line(backend, line);
            writer
                .write_all(response.as_bytes())
                .and_then(|()| writer.flush())
                .map_err(|e| format!("failed to write pipe response: {e}"))?;
            if should_close {
                break;
            }
        }

        let _ = unsafe { DisconnectNamedPipe(pipe) };
        Ok(())
    }
}

#[cfg(windows)]
pub mod client {
    use std::io::{self, Read, Write};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex};
    use std::thread;
    use std::time::{Duration, Instant};

    use windows::core::PCWSTR;
    use windows::Win32::Foundation::ERROR_PIPE_BUSY;
    use windows::Win32::Storage::FileSystem::{
        CreateFileW, FILE_FLAGS_AND_ATTRIBUTES, FILE_FLAG_OVERLAPPED, FILE_READ_ATTRIBUTES,
        FILE_READ_DATA, FILE_SHARE_NONE, FILE_WRITE_ATTRIBUTES, FILE_WRITE_DATA, OPEN_EXISTING,
        SECURITY_IDENTIFICATION, SECURITY_SQOS_PRESENT, SYNCHRONIZE,
    };
    use windows::Win32::System::Pipes::{GetNamedPipeServerProcessId, WaitNamedPipeW};
    use windows::Win32::System::IO::CancelIoEx;

    use super::server::{
        cancel_thread_sync_io, duplicate_current_thread_handle, new_manual_event,
        signal_stop_event, to_wide_nul, verify_pipe_peer_with_start_time_pin, HandleGuard,
        OverlappedPipeStream,
    };
    use super::{redacted_pipe_label, validate_pipe_name};

    /// Verified client handle to a local Windows named pipe opened with
    /// `SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION | FILE_FLAG_OVERLAPPED`
    /// after confirming the server's PID (with TOCTOU re-check), creation time,
    /// logon session, user SID, integrity level, and non-sandboxed token posture.
    pub struct VerifiedPipeClient {
        handle: Arc<HandleGuard>,
        server_pid: u32,
        server_creation_time_100ns: u64,
    }

    impl std::fmt::Debug for VerifiedPipeClient {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.debug_struct("VerifiedPipeClient")
                .field("server_pid", &self.server_pid)
                .field(
                    "server_creation_time_100ns",
                    &self.server_creation_time_100ns,
                )
                .finish()
        }
    }

    impl VerifiedPipeClient {
        pub fn server_pid(&self) -> u32 {
            self.server_pid
        }

        pub fn server_creation_time_100ns(&self) -> u64 {
            self.server_creation_time_100ns
        }

        pub(crate) fn shared_handle(&self) -> Arc<HandleGuard> {
            Arc::clone(&self.handle)
        }
    }

    impl Read for VerifiedPipeClient {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            OverlappedPipeStream(self.handle.0).read(buf)
        }
    }

    impl Write for VerifiedPipeClient {
        fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
            OverlappedPipeStream(self.handle.0).write(buf)
        }

        fn flush(&mut self) -> io::Result<()> {
            OverlappedPipeStream(self.handle.0).flush()
        }
    }

    /// Open `pipe_name` with `SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION`
    /// and verify `GetNamedPipeServerProcessId` (with OpenProcess + PID re-query
    /// TOCTOU guard, creation time, session, SID, IL, non-restricted, and
    /// non-AppContainer checks) BEFORE returning the handle or sending any byte.
    pub fn connect_named_pipe_verified(
        pipe_name: &str,
        expected_server_pid: Option<u32>,
    ) -> Result<VerifiedPipeClient, String> {
        connect_named_pipe_verified_with_start_time(pipe_name, expected_server_pid, None)
    }

    /// Same as [`connect_named_pipe_verified`], additionally pinning the server
    /// process's 64-bit FILETIME creation timestamp from `pipe-endpoint.json`.
    pub fn connect_named_pipe_verified_with_start_time(
        pipe_name: &str,
        expected_server_pid: Option<u32>,
        expected_server_start_time_100ns: Option<u64>,
    ) -> Result<VerifiedPipeClient, String> {
        validate_pipe_name(pipe_name)?;
        let label = redacted_pipe_label(pipe_name);
        let wide = to_wide_nul(pipe_name);
        let flags = FILE_FLAGS_AND_ATTRIBUTES(
            SECURITY_SQOS_PRESENT.0 | SECURITY_IDENTIFICATION.0 | FILE_FLAG_OVERLAPPED.0,
        );

        // Request ONLY read/write/attributes/synchronize (0x00100183) so single-instance
        // pipes omitting FILE_CREATE_PIPE_INSTANCE (0x0012019b) open cleanly.
        let desired_access = FILE_READ_DATA.0
            | FILE_WRITE_DATA.0
            | FILE_READ_ATTRIBUTES.0
            | FILE_WRITE_ATTRIBUTES.0
            | SYNCHRONIZE.0;
        // Bounded retry on ERROR_PIPE_BUSY (231) using WaitNamedPipeW so burst
        // concurrent clients wait cleanly for the next listening instance.
        let deadline = Instant::now() + Duration::from_secs(5);
        let handle = loop {
            // SAFETY: `wide` is NUL-terminated UTF-16; impersonation floor is SECURITY_IDENTIFICATION.
            match unsafe {
                CreateFileW(
                    PCWSTR(wide.as_ptr()),
                    desired_access,
                    FILE_SHARE_NONE,
                    None,
                    OPEN_EXISTING,
                    flags,
                    None,
                )
            } {
                Ok(h) => break h,
                Err(err) if err.code() == ERROR_PIPE_BUSY.into() => {
                    let now = Instant::now();
                    if now >= deadline {
                        return Err(format!(
                            "windows-app-pipe-error: CreateFileW({label}) timed out waiting for pipe instance: {err}"
                        ));
                    }
                    let wait_ms = (deadline - now).as_millis().clamp(1, 500) as u32;
                    // SAFETY: `wide` is NUL-terminated UTF-16 pipe name.
                    let _ = unsafe { WaitNamedPipeW(PCWSTR(wide.as_ptr()), wait_ms) };
                }
                Err(err) => {
                    return Err(format!(
                        "windows-app-pipe-error: CreateFileW({label}) failed: {err}"
                    ));
                }
            }
        };

        let guard = Arc::new(HandleGuard(handle));
        let query = || -> Result<u32, String> {
            let mut server_pid: u32 = 0;
            // SAFETY: `guard.0` is an open client named-pipe handle.
            unsafe { GetNamedPipeServerProcessId(guard.0, &mut server_pid) }
                .map_err(|e| format!("GetNamedPipeServerProcessId({label}) failed: {e}"))?;
            Ok(server_pid)
        };
        let initial_pid = query()?;
        let peer_sec = verify_pipe_peer_with_start_time_pin(
            initial_pid,
            query,
            expected_server_pid,
            expected_server_start_time_100ns,
        )?;

        Ok(VerifiedPipeClient {
            handle: guard,
            server_pid: peer_sec.pid,
            server_creation_time_100ns: peer_sec.creation_time_100ns,
        })
    }

    /// Connect to `pipe_name` with full server verification, emit
    /// `browxai-pipe-connect: verified` on stderr, and relay stdin/stdout.
    ///
    /// Both threads share an `Arc<HandleGuard>` and `CancelIoEx` wakes the
    /// reader before `join()`, guaranteeing `CloseHandle` NEVER runs while any
    /// thread still references the handle (zero UAF / handle-reuse leak).
    pub fn relay_verified_pipe_stdio(
        pipe_name: &str,
        expected_server_pid: Option<u32>,
        expected_server_start_time_100ns: Option<u64>,
    ) -> Result<(), String> {
        let client = connect_named_pipe_verified_with_start_time(
            pipe_name,
            expected_server_pid,
            expected_server_start_time_100ns,
        )?;
        let shared = client.shared_handle();
        let stop_event = Arc::new(new_manual_event().map_err(|e| e.to_string())?);
        let writer_thread_handle: Arc<Mutex<Option<HandleGuard>>> = Arc::new(Mutex::new(None));
        let writer_done = Arc::new(AtomicBool::new(false));

        let reader_handle = Arc::clone(&shared);
        let reader_stop = Arc::clone(&stop_event);
        let reader_writer_th = Arc::clone(&writer_thread_handle);
        let reader_writer_done = Arc::clone(&writer_done);

        let writer_handle = Arc::clone(&shared);
        let writer_stop = Arc::clone(&stop_event);
        let writer_th_slot = Arc::clone(&writer_thread_handle);
        let writer_done_flag = Arc::clone(&writer_done);

        eprintln!("browxai-pipe-connect: verified");

        let writer_thread = thread::spawn(move || {
            if let Ok(th) = duplicate_current_thread_handle() {
                if let Ok(mut slot) = writer_th_slot.lock() {
                    *slot = Some(th);
                }
            }
            let mut pipe_out = OverlappedPipeStream(writer_handle.0);
            let mut stdin = io::stdin().lock();
            let mut buf = [0u8; 16 * 1024];
            let mut pipe_write_failed = false;
            loop {
                match stdin.read(&mut buf) {
                    Ok(0) => {
                        // Clean stdin EOF: do NOT cancel reader_thread's pending pipe read;
                        // let reader_thread drain any in-flight server response until server EOF.
                        break;
                    }
                    Ok(n) => {
                        if pipe_out
                            .write_all_with_stop(&buf[..n], writer_stop.0)
                            .is_err()
                        {
                            pipe_write_failed = true;
                            break;
                        }
                    }
                    Err(_) => break,
                }
            }
            writer_done_flag.store(true, Ordering::Release);
            if pipe_write_failed {
                signal_stop_event(writer_stop.0);
                // SAFETY: `writer_handle.0` stays alive until both threads join.
                let _ = unsafe { CancelIoEx(writer_handle.0, None) };
            }
        });

        let reader_thread = thread::spawn(move || {
            let mut pipe_in = OverlappedPipeStream(reader_handle.0);
            let mut stdout = io::stdout().lock();
            let mut buf = [0u8; 16 * 1024];
            loop {
                match pipe_in.read_with_stop(&mut buf, reader_stop.0) {
                    Ok(0) => break,
                    Ok(n) => {
                        if stdout.write_all(&buf[..n]).is_err() || stdout.flush().is_err() {
                            break;
                        }
                    }
                    Err(_) => break,
                }
            }
            // Server closed or crashed: signal stop_event AND cancel any blocking
            // synchronous stdin.read on `writer_thread` so `pipe-connect` exits promptly.
            signal_stop_event(reader_stop.0);
            let _ = unsafe { CancelIoEx(reader_handle.0, None) };
            for _ in 0..100 {
                if reader_writer_done.load(Ordering::Acquire) {
                    break;
                }
                if let Ok(slot) = reader_writer_th.lock() {
                    if let Some(ref th) = *slot {
                        cancel_thread_sync_io(th.0);
                    }
                }
                thread::sleep(Duration::from_millis(10));
            }
        });

        // Join BOTH threads BEFORE dropping any HandleGuard (zero UAF).
        let _ = reader_thread.join();
        let _ = writer_thread.join();
        if let Ok(mut slot) = writer_thread_handle.lock() {
            *slot = None;
        }
        drop(shared);
        drop(client);
        drop(stop_event);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE_SID: &str = "S-1-5-21-3623811015-3361044348-30300820-1013";
    const SAMPLE_NONCE: &str = "0123456789abcdef0123456789abcdef";

    #[test]
    fn derives_safe_pipe_name_from_username() {
        assert_eq!(
            pipe_name_for_user("Alice.Dev").unwrap(),
            r"\\.\pipe\browxai-desktop-alice.dev"
        );
        assert_eq!(
            pipe_name_for_user("DOMAIN\\Bob").unwrap(),
            r"\\.\pipe\browxai-desktop-domain_bob"
        );
        assert!(pipe_name_for_user("").is_err());
        assert!(pipe_name_for_user("...").is_err());
    }

    #[test]
    fn derives_and_parses_sid_hash_nonce_pipe_names_for_all_roles() {
        let hash = sid_hash(SAMPLE_SID).unwrap();
        assert_eq!(hash.len(), 16);
        assert_eq!(hash, sid_hash(&SAMPLE_SID.to_ascii_lowercase()).unwrap());

        for role in [PipeRole::Daemon, PipeRole::Operator, PipeRole::Desktop] {
            let path = pipe_name_for_role(role, SAMPLE_SID, SAMPLE_NONCE).unwrap();
            assert_eq!(
                path,
                format!(r"\\.\pipe\browxai-{}-{hash}-{SAMPLE_NONCE}", role.as_str())
            );
            let (parsed_role, parsed_hash, parsed_nonce) = parse_hardened_pipe_name(&path).unwrap();
            assert_eq!(parsed_role, role);
            assert_eq!(parsed_hash, hash);
            assert_eq!(parsed_nonce, SAMPLE_NONCE);

            let label = redacted_pipe_label(&path);
            assert!(label.starts_with(&format!("{}:", role.as_str())));
            assert!(!label.contains(SAMPLE_SID));
            assert!(!label.contains(SAMPLE_NONCE));
        }

        assert!(pipe_name_for_role(PipeRole::Daemon, "not-a-sid", SAMPLE_NONCE).is_err());
        assert!(pipe_name_for_role(PipeRole::Daemon, SAMPLE_SID, "short").is_err());
        assert!(pipe_name_for_role(
            PipeRole::Daemon,
            SAMPLE_SID,
            "0123456789ABCDEF0123456789ABCDEF"
        )
        .is_err());
        assert!(parse_hardened_pipe_name(
            r"\\.\pipe\browxai-unknown-0123456789abcdef-0123456789abcdef0123456789abcdef"
        )
        .is_err());
        assert!(parse_hardened_pipe_name(r"\\.\pipe\browxai-desktop-alice").is_err());
    }

    #[test]
    fn validates_pipe_paths_and_rejects_traversal() {
        assert!(validate_pipe_name(r"\\.\pipe\browxai-desktop-user").is_ok());
        assert!(validate_pipe_name(r"\\server\pipe\browxai-desktop-user").is_err());
        assert!(validate_pipe_name(r"\\.\pipe\").is_err());
        assert!(validate_pipe_name(r"\\.\pipe\a\b").is_err());
        assert!(validate_pipe_name(r"\\.\pipe\..").is_err());
        assert!(validate_pipe_name("\\\\.\\pipe\\browxai-\u{00e9}").is_err());
    }

    #[test]
    fn builds_protected_user_only_sddl_and_rejects_inherited_and_broad_grants() {
        let dacl = build_user_only_sddl(SAMPLE_SID).unwrap();
        assert_eq!(dacl, format!("D:P(A;;GA;;;{SAMPLE_SID})"));
        assert!(validate_user_only_sddl(&dacl, SAMPLE_SID).is_ok());
        assert!(validate_user_only_fs_sddl(&dacl, SAMPLE_SID).is_ok());

        let owned = build_owner_and_dacl_sddl(SAMPLE_SID).unwrap();
        assert_eq!(owned, format!("O:{SAMPLE_SID}D:P(A;;GA;;;{SAMPLE_SID})"));
        assert!(validate_user_only_sddl(&owned, SAMPLE_SID).is_ok());
        assert!(validate_user_only_fs_sddl(&owned, SAMPLE_SID).is_ok());

        let owned_fa = format!("O:{SAMPLE_SID}D:P(A;;FA;;;{SAMPLE_SID})");
        assert!(validate_user_only_fs_sddl(&owned_fa, SAMPLE_SID).is_ok());
        assert!(validate_user_only_sddl(&owned_fa, SAMPLE_SID).is_err());

        let rejected = [
            format!("D:PAI(A;;GA;;;{SAMPLE_SID})"),
            format!("O:{SAMPLE_SID}D:PAI(A;;GA;;;{SAMPLE_SID})"),
            format!("O:{SAMPLE_SID}D:PAI(A;;FA;;;{SAMPLE_SID})"),
            format!("D:(A;;GA;;;{SAMPLE_SID})"),
            format!("D:P(A;;GA;;;{SAMPLE_SID})(A;;GA;;;WD)"),
            format!("D:P(A;;GA;;;{SAMPLE_SID})(A;;GA;;;BU)"),
            format!("D:P(A;;GA;;;{SAMPLE_SID})(A;;GA;;;BA)"),
            format!("D:P(A;;GA;;;{SAMPLE_SID})(A;;GA;;;SY)"),
            format!("D:P(A;;GA;;;{SAMPLE_SID})(A;;GA;;;AU)"),
            format!("O:BAD:P(A;;GA;;;{SAMPLE_SID})"),
            format!("O:SYD:P(A;;GA;;;{SAMPLE_SID})"),
            "D:P(A;;GA;;;S-1-5-21-1-2-3-9999)".to_string(),
            format!("D:P(A;OICI;GA;;;{SAMPLE_SID})"),
        ];
        for bad in rejected {
            let err_pipe = validate_user_only_sddl(&bad, SAMPLE_SID).unwrap_err();
            assert!(!err_pipe.contains(SAMPLE_SID));
            assert!(validate_user_only_fs_sddl(&bad, SAMPLE_SID).is_err());
        }

        assert!(build_user_only_sddl("S-1-5-21-1)(A;;GA;;;WD").is_err());
        assert!(build_user_only_sddl("WD").is_err());
        assert!(build_user_only_sddl("S-1-5").is_err());
        assert!(build_user_only_sddl("").is_err());
    }

    #[test]
    fn builds_and_validates_narrowed_pipe_sddl_rejecting_ga_and_write_dac() {
        let single =
            build_pipe_owner_and_dacl_sddl(SAMPLE_SID, PipeInstanceMode::SingleInstance).unwrap();
        assert_eq!(
            single,
            format!("O:{SAMPLE_SID}D:P(A;;0x0012019b;;;{SAMPLE_SID})")
        );
        assert!(validate_user_only_pipe_sddl(
            &single,
            SAMPLE_SID,
            PipeInstanceMode::SingleInstance
        )
        .is_ok());
        // Crossed mode: single-instance 0x0012019b must be rejected for MultiInstance!
        assert!(
            validate_user_only_pipe_sddl(&single, SAMPLE_SID, PipeInstanceMode::MultiInstance)
                .is_err()
        );

        let multi =
            build_pipe_owner_and_dacl_sddl(SAMPLE_SID, PipeInstanceMode::MultiInstance).unwrap();
        assert_eq!(
            multi,
            format!("O:{SAMPLE_SID}D:P(A;;0x0012019f;;;{SAMPLE_SID})")
        );
        assert!(
            validate_user_only_pipe_sddl(&multi, SAMPLE_SID, PipeInstanceMode::MultiInstance)
                .is_ok()
        );
        assert!(validate_user_only_pipe_sddl(
            &format!("O:{SAMPLE_SID}D:P(A;;FRFW;;;{SAMPLE_SID})"),
            SAMPLE_SID,
            PipeInstanceMode::MultiInstance,
        )
        .is_ok());
        // Crossed mode: multi-instance 0x0012019f / FRFW must be rejected for SingleInstance!
        assert!(
            validate_user_only_pipe_sddl(&multi, SAMPLE_SID, PipeInstanceMode::SingleInstance)
                .is_err()
        );
        assert!(validate_user_only_pipe_sddl(
            &format!("O:{SAMPLE_SID}D:P(A;;FRFW;;;{SAMPLE_SID})"),
            SAMPLE_SID,
            PipeInstanceMode::SingleInstance,
        )
        .is_err());

        // Broad GA/FA, D:PAI, WRITE_DAC, and extra ACEs must be rejected for both modes.
        for bad in [
            format!("O:{SAMPLE_SID}D:P(A;;GA;;;{SAMPLE_SID})"),
            format!("O:{SAMPLE_SID}D:P(A;;FA;;;{SAMPLE_SID})"),
            format!("O:{SAMPLE_SID}D:PAI(A;;0x0012019b;;;{SAMPLE_SID})"),
            format!("O:{SAMPLE_SID}D:P(A;;0x0016019b;;;{SAMPLE_SID})"),
            format!("O:{SAMPLE_SID}D:P(A;;0x0012019b;;;{SAMPLE_SID})(A;;0x0012019b;;;WD)"),
        ] {
            assert!(
                validate_user_only_pipe_sddl(&bad, SAMPLE_SID, PipeInstanceMode::SingleInstance)
                    .is_err(),
                "expected SingleInstance validator to reject {bad}"
            );
            assert!(
                validate_user_only_pipe_sddl(&bad, SAMPLE_SID, PipeInstanceMode::MultiInstance)
                    .is_err(),
                "expected MultiInstance validator to reject {bad}"
            );
        }
    }

    #[test]
    fn derives_nonce_pipe_and_rejects_control_chars() {
        assert_eq!(
            pipe_name_with_nonce("a1b2c3d4e5f6").unwrap(),
            r"\\.\pipe\browxai-desktop-a1b2c3d4e5f6"
        );
        assert!(pipe_name_with_nonce("short").is_err());
        assert!(pipe_name_with_nonce("bad/nonce123").is_err());
        assert!(validate_pipe_name("\\\\.\\pipe\\browxai\x00evil").is_err());
    }

    #[test]
    fn matches_client_sid_strictly() {
        let sid = "S-1-5-21-100-200-300-1001";
        assert!(client_sid_matches(sid, sid));
        assert!(client_sid_matches(sid, "s-1-5-21-100-200-300-1001"));
        assert!(!client_sid_matches(sid, "S-1-5-21-100-200-300-1002"));
        assert!(!client_sid_matches(sid, "invalid"));
    }

    #[test]
    fn enforces_peer_sid_session_pid_start_time_integrity_restricted_and_appcontainer() {
        let base_peer = PeerTokenSecurity {
            pid: 4242,
            session_id: 1,
            sid: SAMPLE_SID.to_string(),
            creation_time_100ns: 133_800_000_000_000_000,
            integrity_rid: SECURITY_MANDATORY_MEDIUM_RID,
            is_restricted: false,
            is_app_container: false,
        };
        let policy = ExpectedPeerPolicy {
            expected_sid: SAMPLE_SID,
            expected_session: 1,
            min_integrity_rid: SECURITY_MANDATORY_MEDIUM_RID,
            expected_pid: Some(4242),
            expected_creation_time_100ns: Some(133_800_000_000_000_000),
        };
        assert!(verify_peer_security(&policy, &base_peer).is_ok());

        // High-IL peer satisfies Medium-IL floor.
        let mut high_il = base_peer.clone();
        high_il.integrity_rid = SECURITY_MANDATORY_HIGH_RID;
        assert!(verify_peer_security(&policy, &high_il).is_ok());

        // Low-IL / Untrusted-IL rejected.
        let mut low_il = base_peer.clone();
        low_il.integrity_rid = SECURITY_MANDATORY_LOW_RID;
        assert!(verify_peer_security(&policy, &low_il)
            .unwrap_err()
            .contains("integrity-too-low"));

        let mut untrusted_il = base_peer.clone();
        untrusted_il.integrity_rid = SECURITY_MANDATORY_UNTRUSTED_RID;
        assert!(verify_peer_security(&policy, &untrusted_il).is_err());

        // Restricted token rejected.
        let mut restricted = base_peer.clone();
        restricted.is_restricted = true;
        assert!(verify_peer_security(&policy, &restricted)
            .unwrap_err()
            .contains("restricted-rejected"));

        // AppContainer rejected.
        let mut appcontainer = base_peer.clone();
        appcontainer.is_app_container = true;
        assert!(verify_peer_security(&policy, &appcontainer)
            .unwrap_err()
            .contains("sandbox-rejected"));

        // Creation time mismatch (PID reuse!) rejected.
        let mut reused_pid = base_peer.clone();
        reused_pid.creation_time_100ns += 1;
        assert!(verify_peer_security(&policy, &reused_pid)
            .unwrap_err()
            .contains("start-mismatch"));

        // Cross-session, wrong SID, wrong PID, PID 0 all rejected.
        assert!(verify_peer_identity(SAMPLE_SID, SAMPLE_SID, 1, 1, None, 0).is_err());
        assert!(verify_peer_identity(SAMPLE_SID, SAMPLE_SID, 1, 1, Some(4242), 9999).is_err());
        assert!(verify_peer_identity(SAMPLE_SID, SAMPLE_SID, 1, 2, None, 4242).is_err());
        assert!(
            verify_peer_identity(SAMPLE_SID, "S-1-5-21-100-200-300-9999", 1, 1, None, 4242)
                .is_err()
        );
    }
}
