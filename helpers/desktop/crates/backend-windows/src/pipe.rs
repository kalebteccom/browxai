//! Windows named-pipe naming, SDDL DACL builder, peer SID/PID verification,
//! hardened client connector (`SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION`
//! and `GetNamedPipeServerProcessId`), and Windows `CreateNamedPipeW` servers
//! (RFC 0016 section 6.4, RFC 0028 sections 5.1 and 5.2).
//!
//! Pure helpers (`pipe_name_for_role`, `parse_hardened_pipe_name`, `sid_hash`,
//! `is_valid_pipe_nonce`, `validate_pipe_name`, `build_user_only_sddl`,
//! `build_owner_and_dacl_sddl`, `validate_user_only_sddl`, `is_valid_sid`,
//! `client_sid_matches`, `verify_peer_identity`) compile and run tests on Linux
//! and macOS CI too.

use crate::sha256::sha256_hex;

/// Prefix required for every Windows local named pipe path.
pub const PIPE_PREFIX: &str = r"\\.\pipe\";

/// Prefix for browxai's desktop helper pipe name.
pub const HELPER_PIPE_STEM: &str = "browxai-desktop-";

/// Length of the lowercase hex SID hash prefix in hardened pipe names.
pub const PIPE_SID_HASH_HEX_LEN: usize = 16;

/// Length of the 128-bit cryptographic random lowercase hex nonce in hardened pipe names.
pub const PIPE_NONCE_HEX_LEN: usize = 32;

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
        return Err(format!(
            "Windows username '{trimmed}' has no usable ASCII characters for pipe derivation."
        ));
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
        return Err(format!(
            "Windows pipe nonce must be 8..=64 ASCII alphanumeric characters, got '{trimmed}'."
        ));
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
        return Err(format!(
            "Windows pipe path must start with {PIPE_PREFIX}, got '{path}'."
        ));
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
        return Err(format!(
            "Windows pipe name '{leaf}' must not contain path separators or '..'."
        ));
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

/// Build a protected DACL SDDL string granting Generic All ONLY to `user_sid`:
/// `D:P(A;;GA;;;<sid>)` (RFC 0016 section 6.4, RFC 0028 section 5.2).
pub fn build_user_only_sddl(user_sid: &str) -> Result<String, String> {
    let trimmed = user_sid.trim();
    if !is_valid_sid(trimmed) {
        return Err(format!("invalid Windows SID for pipe DACL: '{trimmed}'"));
    }
    let canonical = trimmed.to_ascii_uppercase();
    Ok(format!("D:P(A;;GA;;;{canonical})"))
}

/// Build an explicit owner + protected owner-only DACL SDDL string:
/// `O:<sid>D:P(A;;GA;;;<sid>)` (never `D:PAI`).
pub fn build_owner_and_dacl_sddl(user_sid: &str) -> Result<String, String> {
    let trimmed = user_sid.trim();
    let dacl = build_user_only_sddl(trimmed)?;
    let canonical = trimmed.to_ascii_uppercase();
    Ok(format!("O:{canonical}{dacl}"))
}

/// Verify an SDDL string grants access exclusively to `expected_sid` with a
/// protected (`D:P`, never `D:PAI`) DACL and no wildcard/group/secondary ACEs.
pub fn validate_user_only_sddl(sddl: &str, expected_sid: &str) -> Result<(), String> {
    let sid = expected_sid.trim();
    if !is_valid_sid(sid) {
        return Err(format!("invalid expected Windows SID: '{sid}'"));
    }
    let canonical = sid.to_ascii_uppercase();
    let expected_dacl = format!("D:P(A;;GA;;;{canonical})");
    let expected_owned = format!("O:{canonical}{expected_dacl}");
    if sddl == expected_dacl || sddl == expected_owned {
        return Ok(());
    }
    Err(format!(
        "refusing non-owner-only pipe SDDL '{sddl}' (expected protected owner-only DACL for {canonical})."
    ))
}

/// Verify an NTFS file/directory read-back SDDL string grants access exclusively
/// to `expected_sid` with a protected (`D:P`, never `D:PAI`) DACL and no
/// inherited, wildcard, group, or secondary ACEs. On NTFS, the kernel expands
/// `GA` (Generic All) on files and directories to `FA` (File All Access), so
/// read-back accepts `FA` or `GA` with strict `D:P` and exact owner SID match.
pub fn validate_user_only_fs_sddl(sddl: &str, expected_sid: &str) -> Result<(), String> {
    if validate_user_only_sddl(sddl, expected_sid).is_ok() {
        return Ok(());
    }
    let sid = expected_sid.trim();
    if !is_valid_sid(sid) {
        return Err(format!("invalid expected Windows SID: '{sid}'"));
    }
    let canonical = sid.to_ascii_uppercase();
    let expected_fa = format!("D:P(A;;FA;;;{canonical})");
    let expected_owned_fa = format!("O:{canonical}{expected_fa}");
    if sddl == expected_fa || sddl == expected_owned_fa {
        return Ok(());
    }
    Err(format!(
        "refusing non-owner-only NTFS SDDL '{sddl}' (expected protected owner-only DACL for {canonical})."
    ))
}

/// Constant-format check that the connecting peer's SID equals our user SID.
pub fn client_sid_matches(expected_sid: &str, client_sid: &str) -> bool {
    let a = expected_sid.trim();
    let b = client_sid.trim();
    is_valid_sid(a) && is_valid_sid(b) && a.eq_ignore_ascii_case(b)
}

/// Verify a peer process's PID, logon session ID, and user SID before any byte
/// is sent or read (used by both pipe servers and pipe clients).
pub fn verify_peer_identity(
    expected_sid: &str,
    peer_sid: &str,
    expected_session: u32,
    peer_session: u32,
    expected_pid: Option<u32>,
    peer_pid: u32,
) -> Result<(), String> {
    if peer_pid == 0 {
        return Err("windows-app-peer-verify-failed: peer process ID is 0.".to_string());
    }
    if let Some(wanted_pid) = expected_pid {
        if peer_pid != wanted_pid {
            return Err(format!(
                "windows-app-peer-pid-mismatch: peer pid {peer_pid} does not match expected pid {wanted_pid}."
            ));
        }
    }
    if peer_session != expected_session {
        return Err(format!(
            "windows-app-client-sid-mismatch: peer pid {peer_pid} is outside this logon session."
        ));
    }
    if !client_sid_matches(expected_sid, peer_sid) {
        return Err(format!(
            "windows-app-client-sid-mismatch: peer pid {peer_pid} SID does not match current user."
        ));
    }
    Ok(())
}

#[cfg(windows)]
pub mod server {
    use std::ffi::c_void;
    use std::io::{self, BufRead, BufReader, Read, Write};
    use std::ptr;

    use windows::core::{PCWSTR, PWSTR};
    use windows::Win32::Foundation::{
        CloseHandle, GetLastError, LocalFree, ERROR_BROKEN_PIPE, ERROR_IO_PENDING,
        ERROR_PIPE_CONNECTED, HANDLE, HLOCAL, INVALID_HANDLE_VALUE,
    };
    use windows::Win32::Security::Authorization::{
        ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
        SDDL_REVISION_1,
    };
    use windows::Win32::Security::Cryptography::{
        BCryptGenRandom, BCRYPT_USE_SYSTEM_PREFERRED_RNG,
    };
    use windows::Win32::Security::{
        GetTokenInformation, TokenUser, PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES, TOKEN_QUERY,
        TOKEN_USER,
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
        CreateEventW, GetCurrentProcess, GetCurrentProcessId, OpenProcess, OpenProcessToken,
        PROCESS_QUERY_LIMITED_INFORMATION,
    };
    use windows::Win32::System::IO::{GetOverlappedResult, OVERLAPPED};

    use browxai_desktop_core::{dispatch_line, DesktopBackend};
    use browxai_desktop_protocol::MAX_FRAME_BYTES;

    use crate::sha256::encode_lower_hex;

    use super::{
        build_owner_and_dacl_sddl, validate_pipe_name, validate_user_only_sddl,
        verify_peer_identity,
    };

    pub(crate) fn to_wide_nul(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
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

    /// Read the string SID (`S-1-5-21-...`) of a process handle.
    pub(crate) fn token_user_sid(process: HANDLE) -> Result<String, String> {
        let mut token = HANDLE::default();
        // SAFETY: `process` is a valid process handle and `token` receives the opened token handle.
        unsafe { OpenProcessToken(process, TOKEN_QUERY, &mut token) }
            .map_err(|e| format!("OpenProcessToken failed: {e}"))?;
        let _token_guard = HandleGuard(token);

        let mut needed: u32 = 0;
        // SAFETY: querying required buffer size with null buffer is documented Win32 behavior.
        let _ = unsafe { GetTokenInformation(token, TokenUser, None, 0, &mut needed) };
        if needed == 0 {
            return Err("GetTokenInformation(TokenUser) returned zero length.".to_string());
        }
        let mut buf = vec![0u8; needed as usize];
        // SAFETY: `buf` is sized to `needed` bytes returned by the size query above.
        unsafe {
            GetTokenInformation(
                token,
                TokenUser,
                Some(buf.as_mut_ptr().cast::<c_void>()),
                needed,
                &mut needed,
            )
        }
        .map_err(|e| format!("GetTokenInformation(TokenUser) failed: {e}"))?;

        // SAFETY: `buf` contains a valid `TOKEN_USER` struct populated by Win32.
        let token_user = unsafe { &*(buf.as_ptr().cast::<TOKEN_USER>()) };
        let mut sid_wide = PWSTR::null();
        // SAFETY: `token_user.User.Sid` is valid for the lifetime of `buf`; freed with `LocalFree`.
        unsafe { ConvertSidToStringSidW(token_user.User.Sid, &mut sid_wide) }
            .map_err(|e| format!("ConvertSidToStringSidW failed: {e}"))?;
        let sid_str = unsafe { sid_wide.to_string() }
            .map_err(|e| format!("SID UTF-16 decode failed: {e}"))?;
        // SAFETY: `sid_wide` was allocated by `ConvertSidToStringSidW`.
        unsafe {
            let _ = LocalFree(Some(HLOCAL(sid_wide.0.cast::<c_void>())));
        }
        Ok(sid_str)
    }

    pub fn current_user_sid() -> Result<String, String> {
        // SAFETY: `GetCurrentProcess` returns a pseudo-handle that requires no close.
        token_user_sid(unsafe { GetCurrentProcess() })
    }

    pub(crate) fn verify_pid_same_user_and_session(
        peer_pid: u32,
        expected_sid: &str,
        expected_pid: Option<u32>,
    ) -> Result<(), String> {
        if peer_pid == 0 {
            return Err("windows-app-peer-verify-failed: peer pid is 0.".to_string());
        }
        let mut self_session: u32 = 0;
        let mut peer_session: u32 = 0;
        // SAFETY: `GetCurrentProcessId` and `ProcessIdToSessionId` write u32 session IDs.
        unsafe {
            let self_pid = GetCurrentProcessId();
            ProcessIdToSessionId(self_pid, &mut self_session)
                .map_err(|e| format!("ProcessIdToSessionId(self) failed: {e}"))?;
            ProcessIdToSessionId(peer_pid, &mut peer_session)
                .map_err(|e| format!("ProcessIdToSessionId({peer_pid}) failed: {e}"))?;
        }
        // SAFETY: opens the peer process with query-only rights to read its token user SID.
        let proc_handle =
            unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, peer_pid) }
                .map_err(|e| format!("OpenProcess({peer_pid}) failed: {e}"))?;
        let _proc_guard = HandleGuard(proc_handle);
        let peer_sid = token_user_sid(proc_handle)?;
        verify_peer_identity(
            expected_sid,
            &peer_sid,
            self_session,
            peer_session,
            expected_pid,
            peer_pid,
        )
    }

    pub(crate) fn verify_client_sid(
        pipe: HANDLE,
        expected_sid: &str,
        expected_pid: Option<u32>,
    ) -> Result<u32, String> {
        let mut client_pid: u32 = 0;
        // SAFETY: `pipe` is a connected server-side named pipe handle.
        unsafe { GetNamedPipeClientProcessId(pipe, &mut client_pid) }
            .map_err(|e| format!("GetNamedPipeClientProcessId failed: {e}"))?;
        verify_pid_same_user_and_session(client_pid, expected_sid, expected_pid)?;
        Ok(client_pid)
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

    pub(crate) struct HandleGuard(pub HANDLE);
    // SAFETY: Win32 kernel HANDLEs are process-wide object handles safe to move across threads.
    unsafe impl Send for HandleGuard {}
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

    fn new_manual_event() -> io::Result<HandleGuard> {
        // SAFETY: creates an unnamed manual-reset unsignaled event handle owned by HandleGuard.
        let ev = unsafe { CreateEventW(None, true, false, None) }
            .map_err(|e| io::Error::other(format!("CreateEventW failed: {e}")))?;
        Ok(HandleGuard(ev))
    }

    pub(crate) fn connect_named_pipe_overlapped(pipe: HANDLE) -> Result<(), String> {
        let ev = new_manual_event().map_err(|e| e.to_string())?;
        let mut ov = OVERLAPPED {
            hEvent: ev.0,
            ..Default::default()
        };
        // SAFETY: `pipe` was opened with FILE_FLAG_OVERLAPPED and `ov` stays pinned until GetOverlappedResult.
        match unsafe { ConnectNamedPipe(pipe, Some(&mut ov)) } {
            Ok(()) => Ok(()),
            Err(err) => {
                if err.code() == ERROR_PIPE_CONNECTED.into() {
                    return Ok(());
                }
                if err.code() == ERROR_IO_PENDING.into() {
                    let mut transferred: u32 = 0;
                    // SAFETY: waits for overlapped ConnectNamedPipe completion on `ov`.
                    unsafe { GetOverlappedResult(pipe, &ov, &mut transferred, true) }.map_err(
                        |e| format!("GetOverlappedResult(ConnectNamedPipe) failed: {e}"),
                    )?;
                    return Ok(());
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
                        Err(wait_err) if wait_err.code() == ERROR_BROKEN_PIPE.into() => Ok(0),
                        Err(wait_err) => Err(io::Error::other(wait_err.to_string())),
                    }
                }
                Err(err) if err.code() == ERROR_BROKEN_PIPE.into() => Ok(0),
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
                    // ERROR_BROKEN_PIPE (109) signals clean client disconnect.
                    if err.code().0 as u32 == 0x8007_006d {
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
    /// one local same-session client, verify its process SID, and serve JSON-RPC
    /// requests until disconnect or `close`.
    pub fn serve_named_pipe<B: DesktopBackend>(pipe_name: &str, backend: &B) -> Result<(), String> {
        validate_pipe_name(pipe_name)?;
        let own_sid = current_user_sid()?;
        let sd_guard = build_owner_only_sd(&own_sid)?;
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
                "windows-app-pipe-error: CreateNamedPipeW({pipe_name}) failed (err={}).",
                err.0
            ));
        }
        let _pipe_guard = HandleGuard(pipe);

        eprintln!("browxai-desktop-helper: listening");

        // SAFETY: blocks until one local client connects; ERROR_PIPE_CONNECTED is success.
        if let Err(err) = unsafe { ConnectNamedPipe(pipe, None) } {
            if err.code() != ERROR_PIPE_CONNECTED.into() {
                return Err(format!("ConnectNamedPipe failed: {err}"));
            }
        }

        if let Err(err) = verify_client_sid(pipe, &own_sid, None) {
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
    use std::thread;

    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{
        DuplicateHandle, DUPLICATE_SAME_ACCESS, GENERIC_READ, GENERIC_WRITE, HANDLE,
    };
    use windows::Win32::Storage::FileSystem::{
        CreateFileW, FILE_FLAGS_AND_ATTRIBUTES, FILE_FLAG_OVERLAPPED, FILE_SHARE_NONE,
        OPEN_EXISTING, SECURITY_IDENTIFICATION, SECURITY_SQOS_PRESENT,
    };
    use windows::Win32::System::Pipes::GetNamedPipeServerProcessId;
    use windows::Win32::System::Threading::GetCurrentProcess;

    use super::server::{
        current_user_sid, to_wide_nul, verify_pid_same_user_and_session, HandleGuard,
        OverlappedPipeStream,
    };
    use super::validate_pipe_name;

    /// Verified client handle to a local Windows named pipe opened with
    /// `SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION` after confirming the
    /// server's PID, logon session, and user SID via `GetNamedPipeServerProcessId`.
    pub struct VerifiedPipeClient {
        handle: HandleGuard,
        server_pid: u32,
    }

    impl VerifiedPipeClient {
        pub fn server_pid(&self) -> u32 {
            self.server_pid
        }

        pub fn raw_handle(&self) -> HANDLE {
            self.handle.0
        }

        pub(crate) fn try_clone_handle(&self) -> Result<HandleGuard, String> {
            let mut dup = HANDLE::default();
            // SAFETY: duplicating an owned pipe handle within the current process.
            let current = unsafe { GetCurrentProcess() };
            unsafe {
                DuplicateHandle(
                    current,
                    self.handle.0,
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
    /// and verify `GetNamedPipeServerProcessId` + same session + current user SID
    /// BEFORE returning the handle or sending a single byte (RFC 0028 section 5.2).
    pub fn connect_named_pipe_verified(
        pipe_name: &str,
        expected_server_pid: Option<u32>,
    ) -> Result<VerifiedPipeClient, String> {
        validate_pipe_name(pipe_name)?;
        let own_sid = current_user_sid()?;
        let wide = to_wide_nul(pipe_name);
        let flags = FILE_FLAGS_AND_ATTRIBUTES(
            SECURITY_SQOS_PRESENT.0 | SECURITY_IDENTIFICATION.0 | FILE_FLAG_OVERLAPPED.0,
        );

        // SAFETY: `wide` is NUL-terminated UTF-16; impersonation floor is SECURITY_IDENTIFICATION.
        let handle = unsafe {
            CreateFileW(
                PCWSTR(wide.as_ptr()),
                GENERIC_READ.0 | GENERIC_WRITE.0,
                FILE_SHARE_NONE,
                None,
                OPEN_EXISTING,
                flags,
                None,
            )
        }
        .map_err(|e| format!("windows-app-pipe-error: CreateFileW failed: {e}"))?;

        let guard = HandleGuard(handle);
        let mut server_pid: u32 = 0;
        // SAFETY: `guard.0` is an open client named-pipe handle.
        unsafe { GetNamedPipeServerProcessId(guard.0, &mut server_pid) }
            .map_err(|e| format!("GetNamedPipeServerProcessId failed: {e}"))?;

        verify_pid_same_user_and_session(server_pid, &own_sid, expected_server_pid)?;

        Ok(VerifiedPipeClient {
            handle: guard,
            server_pid,
        })
    }

    /// Connect to `pipe_name` with full `SECURITY_IDENTIFICATION` + server SID/PID
    /// verification, emit `browxai-pipe-connect: verified` on stderr, and relay
    /// stdin/stdout over the verified pipe handle.
    pub fn relay_verified_pipe_stdio(
        pipe_name: &str,
        expected_server_pid: Option<u32>,
    ) -> Result<(), String> {
        let client = connect_named_pipe_verified(pipe_name, expected_server_pid)?;
        let reader_handle = client.try_clone_handle()?;
        let writer_raw = client.raw_handle().0 as usize;
        let reader_raw = reader_handle.0 .0 as usize;

        eprintln!("browxai-pipe-connect: verified");

        let reader_thread = thread::spawn(move || {
            let mut pipe_in = OverlappedPipeStream(HANDLE(reader_raw as *mut std::ffi::c_void));
            let mut stdout = io::stdout().lock();
            let mut buf = [0u8; 16 * 1024];
            loop {
                match pipe_in.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        if stdout.write_all(&buf[..n]).is_err() || stdout.flush().is_err() {
                            break;
                        }
                    }
                    Err(_) => break,
                }
            }
        });

        let mut pipe_out = OverlappedPipeStream(HANDLE(writer_raw as *mut std::ffi::c_void));
        let mut stdin = io::stdin().lock();
        let mut buf = [0u8; 16 * 1024];
        loop {
            match stdin.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    if pipe_out.write_all(&buf[..n]).is_err() || pipe_out.flush().is_err() {
                        break;
                    }
                }
                Err(_) => break,
            }
        }

        drop(client);
        drop(reader_handle);
        let _ = reader_thread.join();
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

        // NTFS read-back maps GA to FA on files/directories, still strictly D:P.
        let owned_fa = format!("O:{SAMPLE_SID}D:P(A;;FA;;;{SAMPLE_SID})");
        assert!(validate_user_only_fs_sddl(&owned_fa, SAMPLE_SID).is_ok());
        assert!(validate_user_only_sddl(&owned_fa, SAMPLE_SID).is_err());

        // Reject D:PAI (auto-inherited), unprotected DACL, extra ACEs, Everyone (WD),
        // Users (BU), Administrators (BA), SYSTEM (SY), Authenticated Users (AU),
        // wrong Owner (O:BA / O:SY), or mismatched SID.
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
            assert!(
                validate_user_only_sddl(&bad, SAMPLE_SID).is_err(),
                "pipe SDDL must reject: {bad}"
            );
            assert!(
                validate_user_only_fs_sddl(&bad, SAMPLE_SID).is_err(),
                "fs SDDL must reject: {bad}"
            );
        }

        assert!(build_user_only_sddl("S-1-5-21-1)(A;;GA;;;WD").is_err());
        assert!(build_user_only_sddl("WD").is_err());
        assert!(build_user_only_sddl("S-1-5").is_err());
        assert!(build_user_only_sddl("").is_err());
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
    fn verifies_peer_identity_across_sid_session_and_pid() {
        assert!(verify_peer_identity(SAMPLE_SID, SAMPLE_SID, 1, 1, Some(4242), 4242).is_ok());
        assert!(verify_peer_identity(SAMPLE_SID, SAMPLE_SID, 1, 1, None, 4242).is_ok());
        assert!(verify_peer_identity(SAMPLE_SID, SAMPLE_SID, 1, 1, None, 0).is_err());
        assert!(verify_peer_identity(SAMPLE_SID, SAMPLE_SID, 1, 1, Some(4242), 9999).is_err());
        assert!(verify_peer_identity(SAMPLE_SID, SAMPLE_SID, 1, 2, None, 4242).is_err());
        assert!(
            verify_peer_identity(SAMPLE_SID, "S-1-5-21-100-200-300-9999", 1, 1, None, 4242)
                .is_err()
        );
    }
}
