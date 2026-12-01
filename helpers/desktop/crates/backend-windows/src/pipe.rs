//! Windows named-pipe naming, SDDL DACL builder, client SID matching, and
//! (on Windows) the `CreateNamedPipeW` single-client server (RFC 0016 section 6.4).
//!
//! Pure helpers (`pipe_name_for_user`, `validate_pipe_name`, `build_user_only_sddl`,
//! `is_valid_sid`, `client_sid_matches`) compile and run tests on Linux CI too.

/// Prefix required for every Windows local named pipe path.
pub const PIPE_PREFIX: &str = r"\\.\pipe\";

/// Prefix for browxai's desktop helper pipe name.
pub const HELPER_PIPE_STEM: &str = "browxai-desktop-";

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
    if leaf.chars().any(|c| c.is_control()) {
        return Err("Windows pipe name must not contain control characters.".to_string());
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
/// `D:P(A;;GA;;;<sid>)` (RFC 0016 section 6.4).
pub fn build_user_only_sddl(user_sid: &str) -> Result<String, String> {
    let trimmed = user_sid.trim();
    if !is_valid_sid(trimmed) {
        return Err(format!("invalid Windows SID for pipe DACL: '{trimmed}'"));
    }
    let canonical = trimmed.to_ascii_uppercase();
    Ok(format!("D:P(A;;GA;;;{canonical})"))
}

/// Build an explicit owner + protected owner-only DACL SDDL string:
/// `O:<sid>D:P(A;;GA;;;<sid>)`.
pub fn build_owner_and_dacl_sddl(user_sid: &str) -> Result<String, String> {
    let trimmed = user_sid.trim();
    let dacl = build_user_only_sddl(trimmed)?;
    let canonical = trimmed.to_ascii_uppercase();
    Ok(format!("O:{canonical}{dacl}"))
}

/// Verify an SDDL string grants access exclusively to `expected_sid` with a
/// protected (`P`) DACL and no wildcard/group/secondary ACEs.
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

/// Constant-format check that the connecting client's SID equals our user SID.
pub fn client_sid_matches(expected_sid: &str, client_sid: &str) -> bool {
    let a = expected_sid.trim();
    let b = client_sid.trim();
    is_valid_sid(a) && is_valid_sid(b) && a.eq_ignore_ascii_case(b)
}

#[cfg(windows)]
pub mod server {
    use std::ffi::c_void;
    use std::io::{self, BufRead, BufReader, Read, Write};
    use std::ptr;

    use windows::core::{PCWSTR, PWSTR};
    use windows::Win32::Foundation::{
        CloseHandle, GetLastError, LocalFree, ERROR_PIPE_CONNECTED, HANDLE, HLOCAL,
        INVALID_HANDLE_VALUE,
    };
    use windows::Win32::Security::Authorization::{
        ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
        SDDL_REVISION_1,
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
        GetCurrentProcess, GetCurrentProcessId, OpenProcess, OpenProcessToken,
        PROCESS_QUERY_LIMITED_INFORMATION,
    };

    use browxai_desktop_core::{dispatch_line, DesktopBackend};
    use browxai_desktop_protocol::MAX_FRAME_BYTES;

    use super::{
        build_owner_and_dacl_sddl, client_sid_matches, validate_pipe_name, validate_user_only_sddl,
    };

    fn to_wide_nul(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    /// Read the string SID (`S-1-5-21-...`) of a process handle.
    fn token_user_sid(process: HANDLE) -> Result<String, String> {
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

    fn verify_client_sid(pipe: HANDLE, expected_sid: &str) -> Result<(), String> {
        let mut client_pid: u32 = 0;
        // SAFETY: `pipe` is a connected server-side named pipe handle.
        unsafe { GetNamedPipeClientProcessId(pipe, &mut client_pid) }
            .map_err(|e| format!("GetNamedPipeClientProcessId failed: {e}"))?;
        if client_pid == 0 {
            return Err("GetNamedPipeClientProcessId returned pid 0.".to_string());
        }
        // Require the connecting client to live in the same Windows logon session.
        let mut self_session: u32 = 0;
        let mut client_session: u32 = 0;
        // SAFETY: `GetCurrentProcessId` and `ProcessIdToSessionId` write u32 session IDs.
        let same_session = unsafe {
            let self_pid = GetCurrentProcessId();
            ProcessIdToSessionId(self_pid, &mut self_session).is_ok()
                && ProcessIdToSessionId(client_pid, &mut client_session).is_ok()
                && self_session == client_session
        };
        if !same_session {
            return Err(format!(
                "windows-app-client-sid-mismatch: client pid {client_pid} is outside this interactive session."
            ));
        }
        // SAFETY: opens the peer process with query-only rights to read its token user SID.
        let proc_handle =
            unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, client_pid) }
                .map_err(|e| format!("OpenProcess({client_pid}) failed: {e}"))?;
        let _proc_guard = HandleGuard(proc_handle);
        let client_sid = token_user_sid(proc_handle)?;
        if !client_sid_matches(expected_sid, &client_sid) {
            return Err(format!(
                "windows-app-client-sid-mismatch: client pid {client_pid} SID does not match helper user."
            ));
        }
        Ok(())
    }

    struct HandleGuard(HANDLE);
    impl Drop for HandleGuard {
        fn drop(&mut self) {
            if !self.0.is_invalid() {
                // SAFETY: owned Win32 handle closed once on drop.
                let _ = unsafe { CloseHandle(self.0) };
            }
        }
    }

    struct PipeStream(HANDLE);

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
        let sddl = build_owner_and_dacl_sddl(&own_sid)?;
        validate_user_only_sddl(&sddl, &own_sid)?;
        let sddl_wide = to_wide_nul(&sddl);
        let pipe_wide = to_wide_nul(pipe_name);

        let mut sd = PSECURITY_DESCRIPTOR(ptr::null_mut());
        // SAFETY: `sddl_wide` is NUL-terminated UTF-16; `sd` is freed via `LocalFree`.
        unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                PCWSTR(sddl_wide.as_ptr()),
                SDDL_REVISION_1,
                &mut sd,
                None,
            )
        }
        .map_err(|e| format!("ConvertStringSecurityDescriptorToSecurityDescriptorW failed: {e}"))?;

        let sa = SECURITY_ATTRIBUTES {
            nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: sd.0,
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
        // SAFETY: `sd.0` was allocated by `ConvertStringSecurityDescriptorToSecurityDescriptorW`.
        unsafe {
            let _ = LocalFree(Some(HLOCAL(sd.0)));
        }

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

        if let Err(err) = verify_client_sid(pipe, &own_sid) {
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

#[cfg(test)]
mod tests {
    use super::*;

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
    fn validates_pipe_paths_and_rejects_traversal() {
        assert!(validate_pipe_name(r"\\.\pipe\browxai-desktop-user").is_ok());
        assert!(validate_pipe_name(r"\\server\pipe\browxai-desktop-user").is_err());
        assert!(validate_pipe_name(r"\\.\pipe\").is_err());
        assert!(validate_pipe_name(r"\\.\pipe\a\b").is_err());
        assert!(validate_pipe_name(r"\\.\pipe\..").is_err());
    }

    #[test]
    fn builds_protected_user_only_sddl_and_rejects_injection() {
        let sid = "S-1-5-21-3623811015-3361044348-30300820-1013";
        let dacl = build_user_only_sddl(sid).unwrap();
        assert_eq!(dacl, format!("D:P(A;;GA;;;{sid})"));
        assert!(validate_user_only_sddl(&dacl, sid).is_ok());

        let owned = build_owner_and_dacl_sddl(sid).unwrap();
        assert_eq!(owned, format!("O:{sid}D:P(A;;GA;;;{sid})"));
        assert!(validate_user_only_sddl(&owned, sid).is_ok());

        // Reject unprotected DACL, extra ACEs, Everyone (WD), or mismatched SID.
        assert!(validate_user_only_sddl(&format!("D:(A;;GA;;;{sid})"), sid).is_err());
        assert!(validate_user_only_sddl(&format!("D:P(A;;GA;;;{sid})(A;;GA;;;WD)"), sid).is_err());
        assert!(validate_user_only_sddl("D:P(A;;GA;;;S-1-5-21-1-2-3-9999)", sid).is_err());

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
}
