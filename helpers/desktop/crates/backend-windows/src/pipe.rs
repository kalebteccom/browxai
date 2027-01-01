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

/// Exact numeric Win32 access mask for single-instance named pipes (`0x0012019b`).
pub const PIPE_SINGLE_INSTANCE_ACCESS_MASK: u32 = 0x0012_019b;

/// Narrowed named-pipe access mask for multi-instance listener pipes:
/// `FILE_GENERIC_READ | FILE_GENERIC_WRITE` (`0x0012019f`, SDDL `FRFW`), which
/// adds only `FILE_CREATE_PIPE_INSTANCE` while still omitting `WRITE_DAC`,
/// `WRITE_OWNER`, and `DELETE`.
pub const PIPE_MULTI_INSTANCE_ACCESS_SDDL: &str = "0x0012019f";

/// Exact numeric Win32 access mask for multi-instance named pipes (`0x0012019f`, `FRFW`).
pub const PIPE_MULTI_INSTANCE_ACCESS_MASK: u32 = 0x0012_019f;

/// `GENERIC_ALL` (`GA`) access mask (`0x10000000`) used in owner-only NTFS DACLs.
pub const FS_GENERIC_ALL_ACCESS_MASK: u32 = 0x1000_0000;

/// `FILE_ALL_ACCESS` (`FA`) access mask (`0x001f01ff`) expanded by NTFS for `GA`.
pub const FS_FILE_ALL_ACCESS_MASK: u32 = 0x001f_01ff;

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

#[cfg(not(windows))]
fn is_domain_rid_sid(canonical_sid: &str, expected_rid: &str) -> bool {
    let parts: Vec<&str> = canonical_sid.split('-').collect();
    parts.len() == 8
        && parts[0] == "S"
        && parts[1] == "1"
        && parts[2] == "5"
        && parts[3] == "21"
        && parts[7] == expected_rid
}

#[cfg(not(windows))]
fn portable_sddl_sid_matches(token: &str, canonical_expected_sid: &str) -> bool {
    if token.eq_ignore_ascii_case(canonical_expected_sid) {
        return true;
    }
    match token.to_ascii_uppercase().as_str() {
        "SY" => canonical_expected_sid == "S-1-5-18",
        "BA" => canonical_expected_sid == "S-1-5-32-544",
        "BU" => canonical_expected_sid == "S-1-5-32-545",
        "BG" => canonical_expected_sid == "S-1-5-32-546",
        "WD" => canonical_expected_sid == "S-1-1-0",
        "AU" => canonical_expected_sid == "S-1-5-11",
        "OW" => canonical_expected_sid == "S-1-3-4",
        "CO" => canonical_expected_sid == "S-1-3-0",
        "LS" => canonical_expected_sid == "S-1-5-19",
        "NS" => canonical_expected_sid == "S-1-5-20",
        "LA" => is_domain_rid_sid(canonical_expected_sid, "500"),
        "LG" => is_domain_rid_sid(canonical_expected_sid, "501"),
        _ => false,
    }
}

#[cfg(not(windows))]
fn parse_sddl_access_mask(rights: &str) -> Option<u32> {
    if let Some(hex) = rights
        .strip_prefix("0x")
        .or_else(|| rights.strip_prefix("0X"))
    {
        if hex.is_empty() || hex.len() > 8 {
            return None;
        }
        return u32::from_str_radix(hex, 16).ok();
    }
    match rights.to_ascii_uppercase().as_str() {
        "GA" => Some(FS_GENERIC_ALL_ACCESS_MASK),
        "FA" => Some(FS_FILE_ALL_ACCESS_MASK),
        "FRFW" => Some(PIPE_MULTI_INSTANCE_ACCESS_MASK),
        _ => None,
    }
}

#[cfg(not(windows))]
fn validate_sddl_portable(
    sddl: &str,
    expected_sid: &str,
    allowed_masks: &[u32],
    require_owner: bool,
) -> Result<(), String> {
    let sid = expected_sid.trim();
    if !is_valid_sid(sid) {
        return Err("invalid expected Windows SID.".to_string());
    }
    if sddl.is_empty() || sddl.trim() != sddl || sddl.contains('\0') {
        return Err("invalid SDDL string.".to_string());
    }
    let canonical = sid.to_ascii_uppercase();
    if sddl.contains("S:") {
        return Err("SACL section is not allowed.".to_string());
    }

    let Some(d_idx) = sddl.find("D:") else {
        return Err("SDDL is missing a DACL section.".to_string());
    };
    let prefix = &sddl[..d_idx];
    if prefix.is_empty() {
        if require_owner {
            return Err("SDDL is missing required owner prefix.".to_string());
        }
    } else {
        let Some(after_o) = prefix.strip_prefix("O:") else {
            return Err("SDDL has unexpected section before DACL.".to_string());
        };
        let owner_token = match after_o.find("G:") {
            Some(g_idx) => &after_o[..g_idx],
            None => after_o,
        };
        if owner_token.is_empty() || !portable_sddl_sid_matches(owner_token, &canonical) {
            return Err("SDDL owner SID does not match expected user SID.".to_string());
        }
    }

    let dacl_section = &sddl[d_idx..];
    let Some(aces_str) = dacl_section.strip_prefix("D:P(") else {
        return Err("SDDL DACL is not strictly protected D:P.".to_string());
    };
    let Some(ace_inner) = aces_str.strip_suffix(')') else {
        return Err("SDDL DACL has malformed ACE terminator.".to_string());
    };
    // Reject multiple ACEs (any extra '(' or ')').
    if ace_inner.contains('(') || ace_inner.contains(')') {
        return Err("SDDL DACL must contain exactly one ACE.".to_string());
    }
    let fields: Vec<&str> = ace_inner.split(';').collect();
    if fields.len() != 6 {
        return Err("SDDL ACE must have exactly 6 fields.".to_string());
    }
    // (AceType;AceFlags;Rights;ObjectGuid;InheritObjectGuid;AccountSid)
    if !fields[0].eq_ignore_ascii_case("A")
        || !fields[1].is_empty()
        || !fields[3].is_empty()
        || !fields[4].is_empty()
    {
        return Err("SDDL ACE has disallowed type, flags, or object GUID.".to_string());
    }
    let Some(mask) = parse_sddl_access_mask(fields[2]) else {
        return Err("SDDL ACE has unrecognized access mask.".to_string());
    };
    if !allowed_masks.contains(&mask) {
        return Err("SDDL ACE access mask does not match expected policy.".to_string());
    }
    if !portable_sddl_sid_matches(fields[5], &canonical) {
        return Err("SDDL ACE trustee SID does not match expected user SID.".to_string());
    }
    Ok(())
}

/// Verify a named-pipe SDDL string grants ONLY the exact narrowed owner-only
/// `D:P` access mask required for `mode`:
/// - `SingleInstance`: strictly `0x0012019b` (rejects `0x0012019f`/`FRFW`)
/// - `MultiInstance`: strictly `0x0012019f` / `FRFW` (rejects `0x0012019b`)
///
/// On Windows, parses the SDDL with `ConvertStringSecurityDescriptorToSecurityDescriptorW`
/// and verifies binary `SECURITY_DESCRIPTOR` control bits, single ACE, exact access mask,
/// and `EqualSid` for both owner and ACE trustee (handling Windows SDDL aliases such as
/// `LA`, `BA`, and `SY`).
///
/// Always rejects missing `O:` owner, `GA`, `FA`, `WRITE_DAC`, `WRITE_OWNER`, `DELETE`,
/// `D:PAI`, `S:` SACLs, deny/audit ACEs, and any wildcard/group/secondary ACEs.
pub fn validate_user_only_pipe_sddl(
    sddl: &str,
    expected_sid: &str,
    mode: PipeInstanceMode,
) -> Result<(), String> {
    let sid = expected_sid.trim();
    if !is_valid_sid(sid) {
        return Err("invalid expected Windows SID.".to_string());
    }
    let expected_mask = match mode {
        PipeInstanceMode::SingleInstance => PIPE_SINGLE_INSTANCE_ACCESS_MASK,
        PipeInstanceMode::MultiInstance => PIPE_MULTI_INSTANCE_ACCESS_MASK,
    };
    let ok = {
        #[cfg(windows)]
        {
            server::validate_sddl_via_win32(sddl, sid, &[expected_mask], true)
        }
        #[cfg(not(windows))]
        {
            validate_sddl_portable(sddl, sid, &[expected_mask], true)
        }
    };
    ok.map_err(|detail| format!("refusing non-owner-only or wrong-mode pipe SDDL ({detail})"))
}

/// Verify an SDDL string includes an explicit owner matching `expected_sid` and
/// grants access exclusively to `expected_sid` with a protected (`D:P`, never
/// `D:PAI`) DACL and no wildcard/group/secondary ACEs.
pub fn validate_user_only_sddl(sddl: &str, expected_sid: &str) -> Result<(), String> {
    let sid = expected_sid.trim();
    if !is_valid_sid(sid) {
        return Err("invalid expected Windows SID.".to_string());
    }
    let allowed_masks = [
        PIPE_SINGLE_INSTANCE_ACCESS_MASK,
        PIPE_MULTI_INSTANCE_ACCESS_MASK,
        FS_GENERIC_ALL_ACCESS_MASK,
    ];
    let ok = {
        #[cfg(windows)]
        {
            server::validate_sddl_via_win32(sddl, sid, &allowed_masks, true)
        }
        #[cfg(not(windows))]
        {
            validate_sddl_portable(sddl, sid, &allowed_masks, true)
        }
    };
    ok.map_err(|detail| format!("refusing non-owner-only pipe SDDL ({detail})"))
}

/// Verify an NTFS file/directory read-back SDDL string includes an explicit owner
/// matching `expected_sid` and grants access exclusively to `expected_sid` with a
/// protected (`D:P`, never `D:PAI`) DACL (`GA` or `FA`, `AceFlags == 0`) and no
/// inherited, wildcard, group, or secondary ACEs.
pub fn validate_user_only_fs_sddl(sddl: &str, expected_sid: &str) -> Result<(), String> {
    let sid = expected_sid.trim();
    if !is_valid_sid(sid) {
        return Err("invalid expected Windows SID.".to_string());
    }
    let allowed_masks = [FS_GENERIC_ALL_ACCESS_MASK, FS_FILE_ALL_ACCESS_MASK];
    let ok = {
        #[cfg(windows)]
        {
            server::validate_sddl_via_win32(sddl, sid, &allowed_masks, true)
        }
        #[cfg(not(windows))]
        {
            validate_sddl_portable(sddl, sid, &allowed_masks, true)
        }
    };
    ok.map_err(|detail| format!("refusing non-owner-only NTFS SDDL ({detail})"))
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
    /// The token carries restricting SIDs (what `IsTokenRestricted` reports).
    pub is_restricted: bool,
    /// The token was filtered at some point (`TokenHasRestrictions`). The normal
    /// token of an administrator under UAC is one.
    pub has_restrictions: bool,
    pub is_app_container: bool,
}

/// Expected peer security policy enforced on every pipe server and client connection.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExpectedPeerPolicy<'a> {
    pub expected_sid: &'a str,
    pub expected_session: u32,
    pub min_integrity_rid: u32,
    /// `has_restrictions` of this process's own token.
    pub own_has_restrictions: bool,
    pub expected_pid: Option<u32>,
    pub expected_creation_time_100ns: Option<u64>,
}

/// Verify a peer process's PID, process creation time, logon session, user SID,
/// Integrity Level (`>= min_integrity_rid`), token restrictions, and
/// non-AppContainer posture BEFORE sending or reading a single byte.
///
/// A token with restricting SIDs is refused. A filtered token is refused only
/// when this process's own token is not filtered, so two processes of one UAC
/// administrator accept each other.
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
    if peer.is_restricted || (peer.has_restrictions && !policy.own_has_restrictions) {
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
        own_has_restrictions: false,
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
        has_restrictions: false,
        is_app_container: false,
    };
    verify_peer_security(&policy, &peer)
}

#[cfg(windows)]
pub mod server {
    use std::ffi::c_void;
    use std::io::{self, BufRead, BufReader, Read, Write};
    use std::ptr;

    use windows::core::{BOOL, PCWSTR, PWSTR};
    use windows::Win32::Foundation::{
        CloseHandle, DuplicateHandle, GetLastError, LocalFree, DUPLICATE_SAME_ACCESS,
        ERROR_BROKEN_PIPE, ERROR_IO_PENDING, ERROR_OPERATION_ABORTED, ERROR_PIPE_CONNECTED,
        FILETIME, HANDLE, HLOCAL, INVALID_HANDLE_VALUE, WAIT_OBJECT_0, WAIT_TIMEOUT,
    };
    use windows::Win32::Security::Authorization::{
        ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
        ConvertStringSidToSidW, GetSecurityInfo, SDDL_REVISION_1, SE_KERNEL_OBJECT,
    };
    use windows::Win32::Security::Cryptography::{
        BCryptGenRandom, BCRYPT_USE_SYSTEM_PREFERRED_RNG,
    };
    use windows::Win32::Security::{
        AclSizeInformation, EqualSid, GetAce, GetAclInformation, GetLengthSid,
        GetSecurityDescriptorControl, GetSecurityDescriptorDacl, GetSecurityDescriptorOwner,
        GetSidSubAuthority, GetSidSubAuthorityCount, GetTokenInformation, IsValidAcl,
        IsValidSecurityDescriptor, IsValidSid, TokenHasRestrictions, TokenIntegrityLevel,
        TokenIsAppContainer, TokenRestrictedSids, TokenSessionId, TokenUser, ACCESS_ALLOWED_ACE,
        ACE_HEADER, ACL, ACL_SIZE_INFORMATION, DACL_SECURITY_INFORMATION,
        OWNER_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR, PSID, SECURITY_ATTRIBUTES,
        SE_DACL_AUTO_INHERITED, SE_DACL_AUTO_INHERIT_REQ, SE_DACL_DEFAULTED, SE_DACL_PRESENT,
        SE_DACL_PROTECTED, SE_SACL_PRESENT, TOKEN_MANDATORY_LABEL, TOKEN_QUERY, TOKEN_USER,
    };
    use windows::Win32::Storage::FileSystem::{
        FlushFileBuffers, ReadFile, WriteFile, FILE_FLAG_FIRST_PIPE_INSTANCE, PIPE_ACCESS_DUPLEX,
    };
    use windows::Win32::System::Pipes::{
        ConnectNamedPipe, CreateNamedPipeW, DisconnectNamedPipe, GetNamedPipeClientProcessId,
        PIPE_READMODE_BYTE, PIPE_REJECT_REMOTE_CLIENTS, PIPE_TYPE_BYTE, PIPE_WAIT,
    };
    use windows::Win32::System::Threading::{
        CreateEventW, GetCurrentProcess, GetCurrentProcessId, GetCurrentThread, GetProcessTimes,
        OpenProcess, OpenProcessToken, SetEvent, WaitForMultipleObjects, WaitForSingleObject,
        INFINITE, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    use windows::Win32::System::IO::{
        CancelIoEx, CancelSynchronousIo, GetOverlappedResult, OVERLAPPED,
    };

    use browxai_desktop_core::{dispatch_line, DesktopBackend};
    use browxai_desktop_protocol::MAX_REQUEST_BYTES;

    use crate::sha256::encode_lower_hex;

    use super::{
        build_owner_and_dacl_sddl, build_pipe_owner_and_dacl_sddl, is_valid_sid,
        redacted_pipe_label, validate_pipe_name, validate_user_only_pipe_sddl,
        validate_user_only_sddl, verify_peer_security, ExpectedPeerPolicy, PeerTokenSecurity,
        PipeInstanceMode, FS_FILE_ALL_ACCESS_MASK, FS_GENERIC_ALL_ACCESS_MASK,
        PIPE_MULTI_INSTANCE_ACCESS_MASK, PIPE_SINGLE_INSTANCE_ACCESS_MASK,
        SECURITY_MANDATORY_MEDIUM_RID,
    };

    const ACCESS_ALLOWED_ACE_TYPE_VALUE: u8 = 0;

    /// Validate a binary Win32 `SECURITY_DESCRIPTOR` directly using
    /// `IsValidSecurityDescriptor`, `EqualSid`, `GetSecurityDescriptorControl`,
    /// `GetSecurityDescriptorOwner`, `GetSecurityDescriptorDacl`, `IsValidAcl`,
    /// `GetAclInformation`, and `GetAce`.
    ///
    /// Enforces:
    /// - `SE_DACL_PRESENT` and `SE_DACL_PROTECTED` (`D:P`)
    /// - Rejects `SE_DACL_AUTO_INHERITED` (`D:PAI`), `SE_DACL_AUTO_INHERIT_REQ` (`D:PAR`),
    ///   `SE_DACL_DEFAULTED`, and `SE_SACL_PRESENT` (`S:`)
    /// - Owner SID (required when `require_owner` is true, and always verified when present)
    ///   is non-defaulted, valid, and `EqualSid(owner_sid, expected_sid)` is true
    /// - Non-null DACL with `AceCount == 1`
    /// - Single ACE is `ACCESS_ALLOWED_ACE_TYPE`, `AceFlags == 0`, exact access mask in
    ///   `allowed_masks`, and `EqualSid(ace_trustee_sid, expected_sid)` is true
    pub(crate) fn verify_security_descriptor_against_sid(
        sd: PSECURITY_DESCRIPTOR,
        expected_sid: &str,
        allowed_masks: &[u32],
        require_owner: bool,
    ) -> Result<(), String> {
        if sd.0.is_null() {
            return Err("security descriptor pointer is null.".to_string());
        }
        // SAFETY: `sd` is non-null; validate structural integrity before querying any field.
        if !unsafe { IsValidSecurityDescriptor(sd) }.as_bool() {
            return Err("security descriptor failed IsValidSecurityDescriptor.".to_string());
        }
        let trimmed = expected_sid.trim();
        if !is_valid_sid(trimmed) {
            return Err("invalid expected Windows SID.".to_string());
        }
        let sid_wide = to_wide_nul(trimmed);
        let mut expected_psid = PSID(ptr::null_mut());
        // SAFETY: `sid_wide` is NUL-terminated UTF-16; `expected_psid` is guarded by LocalAllocGuard.
        unsafe { ConvertStringSidToSidW(PCWSTR(sid_wide.as_ptr()), &mut expected_psid) }
            .map_err(|_| "ConvertStringSidToSidW failed for expected SID.".to_string())?;
        let _expected_sid_guard = LocalAllocGuard(HLOCAL(expected_psid.0));
        // SAFETY: `expected_psid` is valid for the lifetime of `_expected_sid_guard`.
        if expected_psid.0.is_null() || !unsafe { IsValidSid(expected_psid) }.as_bool() {
            return Err("expected Windows SID failed IsValidSid.".to_string());
        }

        let mut control: u16 = 0;
        let mut revision: u32 = 0;
        // SAFETY: `sd` is a valid security descriptor for the duration of this call.
        unsafe { GetSecurityDescriptorControl(sd, &mut control, &mut revision) }
            .map_err(|_| "GetSecurityDescriptorControl failed.".to_string())?;
        if (control & SE_DACL_PRESENT.0) == 0 || (control & SE_DACL_PROTECTED.0) == 0 {
            return Err("security descriptor lacks protected D:P DACL.".to_string());
        }
        if (control & SE_DACL_AUTO_INHERITED.0) != 0
            || (control & SE_DACL_AUTO_INHERIT_REQ.0) != 0
            || (control & SE_DACL_DEFAULTED.0) != 0
            || (control & SE_SACL_PRESENT.0) != 0
        {
            return Err("security descriptor has forbidden control flags.".to_string());
        }

        let mut owner_sid = PSID(ptr::null_mut());
        let mut owner_defaulted = BOOL(0);
        // SAFETY: `sd` is valid; `owner_sid` points inside `sd`.
        unsafe { GetSecurityDescriptorOwner(sd, &mut owner_sid, &mut owner_defaulted) }
            .map_err(|_| "GetSecurityDescriptorOwner failed.".to_string())?;
        if owner_defaulted.as_bool() {
            return Err("security descriptor owner must not be defaulted.".to_string());
        }
        if owner_sid.0.is_null() {
            if require_owner {
                return Err("security descriptor is missing required owner SID.".to_string());
            }
        } else {
            // SAFETY: both SIDs are valid pointers checked above.
            if !unsafe { IsValidSid(owner_sid) }.as_bool()
                || unsafe { EqualSid(owner_sid, expected_psid) }.is_err()
            {
                return Err(
                    "security descriptor owner SID does not match expected user.".to_string(),
                );
            }
        }

        let mut dacl_present = BOOL(0);
        let mut dacl_ptr: *mut ACL = ptr::null_mut();
        let mut dacl_defaulted = BOOL(0);
        // SAFETY: `sd` is valid; `dacl_ptr` points inside `sd` when present.
        unsafe {
            GetSecurityDescriptorDacl(sd, &mut dacl_present, &mut dacl_ptr, &mut dacl_defaulted)
        }
        .map_err(|_| "GetSecurityDescriptorDacl failed.".to_string())?;
        if !dacl_present.as_bool() || dacl_defaulted.as_bool() || dacl_ptr.is_null() {
            return Err("security descriptor DACL is absent, defaulted, or null.".to_string());
        }
        // SAFETY: `dacl_ptr` is non-null inside `sd`; validate ACL structure before walking ACEs.
        if !unsafe { IsValidAcl(dacl_ptr) }.as_bool() {
            return Err("security descriptor DACL failed IsValidAcl.".to_string());
        }

        let mut size_info = ACL_SIZE_INFORMATION::default();
        // SAFETY: `dacl_ptr` is non-null and valid inside `sd`.
        unsafe {
            GetAclInformation(
                dacl_ptr,
                (&mut size_info as *mut ACL_SIZE_INFORMATION).cast::<c_void>(),
                std::mem::size_of::<ACL_SIZE_INFORMATION>() as u32,
                AclSizeInformation,
            )
        }
        .map_err(|_| "GetAclInformation failed.".to_string())?;
        if size_info.AceCount != 1 {
            return Err("security descriptor DACL must contain exactly one ACE.".to_string());
        }

        let mut ace_ptr: *mut c_void = ptr::null_mut();
        // SAFETY: `AceCount == 1`, so index 0 is in bounds.
        unsafe { GetAce(dacl_ptr, 0, &mut ace_ptr) }
            .map_err(|_| "GetAce(0) failed.".to_string())?;
        if ace_ptr.is_null() {
            return Err("GetAce(0) returned null.".to_string());
        }

        // SAFETY: `ace_ptr` points to a valid Win32 ACE starting with `ACE_HEADER`.
        let header = unsafe { *(ace_ptr.cast::<ACE_HEADER>()) };
        if header.AceType != ACCESS_ALLOWED_ACE_TYPE_VALUE {
            return Err("DACL ACE must be ACCESS_ALLOWED_ACE_TYPE.".to_string());
        }
        if header.AceFlags != 0 {
            return Err("DACL ACE must not carry inheritance or unexpected flags.".to_string());
        }
        if (header.AceSize as usize) < std::mem::size_of::<ACCESS_ALLOWED_ACE>() {
            return Err("DACL ACE size is smaller than ACCESS_ALLOWED_ACE.".to_string());
        }

        // SAFETY: `AceType == ACCESS_ALLOWED_ACE_TYPE` and `AceSize >= size_of::<ACCESS_ALLOWED_ACE>()`.
        let ace = unsafe { &*(ace_ptr.cast::<ACCESS_ALLOWED_ACE>()) };
        if !allowed_masks.contains(&ace.Mask) {
            return Err("DACL ACE access mask does not match expected policy.".to_string());
        }
        let sid_offset = std::mem::offset_of!(ACCESS_ALLOWED_ACE, SidStart);
        let trustee_sid = PSID(ptr::addr_of!(ace.SidStart) as *mut c_void);
        // SAFETY: `trustee_sid` points to inline SID at `SidStart` inside the ACE buffer.
        if !unsafe { IsValidSid(trustee_sid) }.as_bool() {
            return Err("DACL ACE trustee SID is invalid.".to_string());
        }
        let trustee_len = unsafe { GetLengthSid(trustee_sid) } as usize;
        if (header.AceSize as usize) < sid_offset.saturating_add(trustee_len) {
            return Err("DACL ACE size does not cover inline trustee SID.".to_string());
        }
        // SAFETY: both `trustee_sid` and `expected_psid` passed `IsValidSid`.
        if unsafe { EqualSid(trustee_sid, expected_psid) }.is_err() {
            return Err("DACL ACE trustee SID does not match expected user.".to_string());
        }
        Ok(())
    }

    /// Parse `sddl` via `ConvertStringSecurityDescriptorToSecurityDescriptorW` and
    /// validate its binary `SECURITY_DESCRIPTOR` using `EqualSid`.
    pub(crate) fn validate_sddl_via_win32(
        sddl: &str,
        expected_sid: &str,
        allowed_masks: &[u32],
        require_owner: bool,
    ) -> Result<(), String> {
        if sddl.is_empty() || sddl.trim() != sddl || sddl.contains('\0') {
            return Err("invalid SDDL string.".to_string());
        }
        let sddl_wide = to_wide_nul(sddl);
        let mut sd = PSECURITY_DESCRIPTOR(ptr::null_mut());
        // SAFETY: `sddl_wide` is NUL-terminated UTF-16; `sd` is guarded by SecurityDescriptorGuard.
        unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                PCWSTR(sddl_wide.as_ptr()),
                SDDL_REVISION_1,
                &mut sd,
                None,
            )
        }
        .map_err(|_| "ConvertStringSecurityDescriptorToSecurityDescriptorW failed.".to_string())?;
        let sd_guard = SecurityDescriptorGuard(sd);
        verify_security_descriptor_against_sid(
            sd_guard.0,
            expected_sid,
            allowed_masks,
            require_owner,
        )
    }

    /// Validate a binary NTFS `SECURITY_DESCRIPTOR` directly from `GetNamedSecurityInfoW`
    /// requiring explicit matching owner (`EqualSid`) and strict protected `D:P` DACL
    /// (`GA` or `FA`).
    pub fn verify_fs_security_descriptor(
        sd: PSECURITY_DESCRIPTOR,
        expected_sid: &str,
    ) -> Result<(), String> {
        verify_security_descriptor_against_sid(
            sd,
            expected_sid,
            &[FS_GENERIC_ALL_ACCESS_MASK, FS_FILE_ALL_ACCESS_MASK],
            true,
        )
        .map_err(|detail| format!("refusing non-owner-only NTFS SDDL ({detail})"))
    }

    /// Query a live named-pipe kernel handle via `GetSecurityInfo` and verify its
    /// binary `SECURITY_DESCRIPTOR` directly using `EqualSid` for owner and single ACE.
    pub fn verify_pipe_handle_security_descriptor(
        handle: HANDLE,
        expected_sid: &str,
        mode: PipeInstanceMode,
    ) -> Result<(), String> {
        let mut sd = PSECURITY_DESCRIPTOR(ptr::null_mut());
        let flags = OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION;
        // SAFETY: `handle` is an open kernel object handle; `sd` is guarded by LocalAllocGuard.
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
        if status.0 != 0 || sd.0.is_null() {
            return Err(format!("GetSecurityInfo failed (err={}).", status.0));
        }
        let _sd_guard = LocalAllocGuard(HLOCAL(sd.0));
        let expected_mask = match mode {
            PipeInstanceMode::SingleInstance => PIPE_SINGLE_INSTANCE_ACCESS_MASK,
            PipeInstanceMode::MultiInstance => PIPE_MULTI_INSTANCE_ACCESS_MASK,
        };
        verify_security_descriptor_against_sid(sd, expected_sid, &[expected_mask], true)
            .map_err(|detail| format!("refusing non-owner-only or wrong-mode pipe SDDL ({detail})"))
    }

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

    /// Read full token security attributes (SID, integrity RID, restrictions, AppContainer)
    /// for an already-open `process` handle.
    pub(crate) fn inspect_process_security(
        process: HANDLE,
        pid: u32,
    ) -> Result<PeerTokenSecurity, String> {
        let creation_time_100ns = process_creation_time_100ns(process)?;

        let mut token = HANDLE::default();
        // SAFETY: `process` is open and `token` receives the query-only token handle.
        unsafe { OpenProcessToken(process, TOKEN_QUERY, &mut token) }
            .map_err(|e| format!("OpenProcessToken failed: {e}"))?;
        let _token_guard = HandleGuard(token);

        let mut session_id: u32 = 0;
        let mut session_len: u32 = 0;
        // SAFETY: queries u32 TokenSessionId from the already-opened token handle.
        unsafe {
            GetTokenInformation(
                token,
                TokenSessionId,
                Some((&mut session_id as *mut u32).cast::<c_void>()),
                std::mem::size_of::<u32>() as u32,
                &mut session_len,
            )
        }
        .map_err(|e| format!("GetTokenInformation(TokenSessionId) failed: {e}"))?;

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
        // SAFETY: queries u32 TokenHasRestrictions flag into stack variable.
        unsafe {
            GetTokenInformation(
                token,
                TokenHasRestrictions,
                Some((&mut has_restrictions_raw as *mut u32).cast::<c_void>()),
                std::mem::size_of::<u32>() as u32,
                &mut restr_len,
            )
        }
        .map_err(|e| format!("GetTokenInformation(TokenHasRestrictions) failed: {e}"))?;

        // The list `IsTokenRestricted` tests, read here so that an error refuses.
        let restricting_buf = query_token_info_aligned(token, TokenRestrictedSids)?;
        // SAFETY: `restricting_buf` holds a `TOKEN_GROUPS`, which starts with its u32 `GroupCount`.
        let restricting_sids = unsafe { *(restricting_buf.as_ptr().cast::<u32>()) };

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
            is_restricted: restricting_sids != 0,
            has_restrictions: has_restrictions_raw != 0,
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
    /// enforce SID + session + IL + token restrictions + non-AppContainer.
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
            own_has_restrictions: self_sec.has_restrictions,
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
                if take > limit - total {
                    return Err(format!("request frame exceeded {limit} bytes"));
                }
                out.extend_from_slice(&available[..take]);
                reader.consume(take);
                return Ok(total + take);
            }
            let len = available.len();
            if len > limit - total {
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
        // Verify the live kernel object security descriptor right after creation;
        // on any mismatch `_pipe_guard` closes the handle and fails closed.
        verify_pipe_handle_security_descriptor(pipe, &own_sid, PipeInstanceMode::SingleInstance)?;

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

        const MAX_RETAINED_BUF_CAP: usize = 64 * 1024;
        let mut reader = BufReader::new(PipeStream(pipe));
        let mut writer = PipeStream(pipe);
        let mut buf = Vec::new();
        loop {
            buf.clear();
            if buf.capacity() > MAX_RETAINED_BUF_CAP {
                buf.shrink_to(MAX_RETAINED_BUF_CAP);
            }
            let n = read_bounded_line(&mut reader, &mut buf, MAX_REQUEST_BYTES)?;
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
    /// If `writer_thread` remains blocked past the 1s cancel grace window, it
    /// is detached (retaining its own `Arc` clones) with a stderr diagnostic
    /// rather than hanging `pipe-connect` indefinitely.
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

        // Join reader first. Only join writer if it signaled completion (or
        // already exited) inside the 1s cancel grace window so a stuck
        // synchronous stdin read cannot hang `pipe-connect` indefinitely.
        // `writer_thread` retains its own `Arc` clones of the pipe and stop-event
        // handles, so detaching keeps `CloseHandle` safe (zero UAF).
        let _ = reader_thread.join();
        if writer_done.load(Ordering::Acquire) || writer_thread.is_finished() {
            let _ = writer_thread.join();
        } else {
            eprintln!(
                "browxai-pipe-connect: writer thread did not finish within 1s after server close; detaching"
            );
            drop(writer_thread);
        }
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
        // Missing O:<sid> owner prefix is refused by both validators (parity with C#).
        let err_missing_owner = validate_user_only_sddl(&dacl, SAMPLE_SID).unwrap_err();
        assert!(err_missing_owner.contains("owner"));
        assert!(!err_missing_owner.contains(SAMPLE_SID));
        let err_fs_missing_owner = validate_user_only_fs_sddl(&dacl, SAMPLE_SID).unwrap_err();
        assert!(err_fs_missing_owner.contains("owner"));
        assert!(!err_fs_missing_owner.contains(SAMPLE_SID));

        let owned = build_owner_and_dacl_sddl(SAMPLE_SID).unwrap();
        assert_eq!(owned, format!("O:{SAMPLE_SID}D:P(A;;GA;;;{SAMPLE_SID})"));
        assert!(validate_user_only_sddl(&owned, SAMPLE_SID).is_ok());
        assert!(validate_user_only_fs_sddl(&owned, SAMPLE_SID).is_ok());

        let owned_fa = format!("O:{SAMPLE_SID}D:P(A;;FA;;;{SAMPLE_SID})");
        assert!(validate_user_only_fs_sddl(&owned_fa, SAMPLE_SID).is_ok());
        let err_fa_on_pipe = validate_user_only_sddl(&owned_fa, SAMPLE_SID).unwrap_err();
        assert_ne!(err_fa_on_pipe, err_missing_owner);
        assert!(!err_fa_on_pipe.contains(SAMPLE_SID));

        // Distinct failure reasons must be preserved without leaking raw SIDs.
        let err_multi_ace = validate_user_only_fs_sddl(
            &format!("O:{SAMPLE_SID}D:P(A;;FA;;;{SAMPLE_SID})(A;;FA;;;WD)"),
            SAMPLE_SID,
        )
        .unwrap_err();
        let err_oici = validate_user_only_fs_sddl(
            &format!("O:{SAMPLE_SID}D:P(A;OICI;FA;;;{SAMPLE_SID})"),
            SAMPLE_SID,
        )
        .unwrap_err();
        assert_ne!(err_fs_missing_owner, err_multi_ace);
        assert_ne!(err_multi_ace, err_oici);
        assert!(!err_multi_ace.contains(SAMPLE_SID));
        assert!(!err_oici.contains(SAMPLE_SID));

        let rejected = [
            format!("D:P(A;;GA;;;{SAMPLE_SID})"),
            format!("D:P(A;;FA;;;{SAMPLE_SID})"),
            format!("D:PAI(A;;GA;;;{SAMPLE_SID})"),
            format!("O:{SAMPLE_SID}D:PAI(A;;GA;;;{SAMPLE_SID})"),
            format!("O:{SAMPLE_SID}D:PAI(A;;FA;;;{SAMPLE_SID})"),
            format!("O:{SAMPLE_SID}D:(A;;GA;;;{SAMPLE_SID})"),
            format!("O:{SAMPLE_SID}D:P(A;;GA;;;{SAMPLE_SID})(A;;GA;;;WD)"),
            format!("O:{SAMPLE_SID}D:P(A;;GA;;;{SAMPLE_SID})(A;;GA;;;BU)"),
            format!("O:{SAMPLE_SID}D:P(A;;GA;;;{SAMPLE_SID})(A;;GA;;;BA)"),
            format!("O:{SAMPLE_SID}D:P(A;;GA;;;{SAMPLE_SID})(A;;GA;;;SY)"),
            format!("O:{SAMPLE_SID}D:P(A;;GA;;;{SAMPLE_SID})(A;;GA;;;AU)"),
            format!("O:BAD:P(A;;GA;;;{SAMPLE_SID})"),
            format!("O:SYD:P(A;;GA;;;{SAMPLE_SID})"),
            "O:S-1-5-21-1-2-3-9999D:P(A;;GA;;;S-1-5-21-1-2-3-9999)".to_string(),
            format!("O:{SAMPLE_SID}D:P(A;OICI;GA;;;{SAMPLE_SID})"),
            format!("O:{SAMPLE_SID}D:P(A;OICI;FA;;;{SAMPLE_SID})"),
        ];
        for bad in rejected {
            let err_pipe = validate_user_only_sddl(&bad, SAMPLE_SID).unwrap_err();
            assert!(!err_pipe.contains(SAMPLE_SID));
            let err_fs = validate_user_only_fs_sddl(&bad, SAMPLE_SID).unwrap_err();
            assert!(!err_fs.contains(SAMPLE_SID));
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
            has_restrictions: false,
            is_app_container: false,
        };
        let policy = ExpectedPeerPolicy {
            expected_sid: SAMPLE_SID,
            expected_session: 1,
            min_integrity_rid: SECURITY_MANDATORY_MEDIUM_RID,
            own_has_restrictions: false,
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

        // A filtered peer is accepted only by a process that is filtered itself.
        let mut filtered = base_peer.clone();
        filtered.has_restrictions = true;
        assert!(verify_peer_security(&policy, &filtered)
            .unwrap_err()
            .contains("restricted-rejected"));
        let filtered_self = ExpectedPeerPolicy {
            own_has_restrictions: true,
            ..policy.clone()
        };
        assert!(verify_peer_security(&filtered_self, &filtered).is_ok());
        assert!(verify_peer_security(&filtered_self, &base_peer).is_ok());

        // Restricting SIDs are refused whatever this process's own token is.
        filtered.is_restricted = true;
        assert!(verify_peer_security(&filtered_self, &filtered)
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

    #[test]
    fn validates_sddl_well_known_aliases_and_rejects_mismatches_and_broad_grants() {
        const BA_SID: &str = "S-1-5-32-544";
        const SY_SID: &str = "S-1-5-18";

        // BA alias matches ONLY S-1-5-32-544.
        assert!(validate_user_only_pipe_sddl(
            "O:BAD:P(A;;0x12019b;;;BA)",
            BA_SID,
            PipeInstanceMode::SingleInstance
        )
        .is_ok());
        assert!(validate_user_only_pipe_sddl(
            "O:BAD:P(A;;0x12019b;;;BA)",
            BA_SID,
            PipeInstanceMode::MultiInstance
        )
        .is_err());
        assert!(validate_user_only_pipe_sddl(
            "O:BAD:P(A;;0x12019f;;;BA)",
            BA_SID,
            PipeInstanceMode::MultiInstance
        )
        .is_ok());
        assert!(validate_user_only_pipe_sddl(
            "O:BAD:P(A;;FRFW;;;BA)",
            BA_SID,
            PipeInstanceMode::MultiInstance
        )
        .is_ok());
        assert!(validate_user_only_pipe_sddl(
            "O:BAD:P(A;;0x12019b;;;BA)",
            SAMPLE_SID,
            PipeInstanceMode::SingleInstance
        )
        .is_err());
        assert!(validate_user_only_pipe_sddl(
            "O:BAD:P(A;;0x12019b;;;BA)",
            SY_SID,
            PipeInstanceMode::SingleInstance
        )
        .is_err());
        assert!(validate_user_only_fs_sddl("O:BAD:P(A;;FA;;;BA)", BA_SID).is_ok());
        assert!(validate_user_only_fs_sddl("O:BAD:P(A;;GA;;;BA)", BA_SID).is_ok());
        assert!(validate_user_only_fs_sddl("O:BAD:P(A;;FA;;;BA)", SAMPLE_SID).is_err());
        assert!(validate_user_only_fs_sddl("O:BAD:P(A;;FA;;;BA)", SY_SID).is_err());

        // SY alias matches ONLY S-1-5-18.
        assert!(validate_user_only_pipe_sddl(
            "O:SYD:P(A;;0x12019b;;;SY)",
            SY_SID,
            PipeInstanceMode::SingleInstance
        )
        .is_ok());
        assert!(validate_user_only_pipe_sddl(
            "O:SYD:P(A;;0x12019b;;;SY)",
            SAMPLE_SID,
            PipeInstanceMode::SingleInstance
        )
        .is_err());
        assert!(validate_user_only_pipe_sddl(
            "O:SYD:P(A;;0x12019b;;;SY)",
            BA_SID,
            PipeInstanceMode::SingleInstance
        )
        .is_err());
        assert!(validate_user_only_fs_sddl("O:SYD:P(A;;FA;;;SY)", SY_SID).is_ok());
        assert!(validate_user_only_fs_sddl("O:SYD:P(A;;GA;;;SY)", SY_SID).is_ok());
        assert!(validate_user_only_fs_sddl("O:SYD:P(A;;FA;;;SY)", SAMPLE_SID).is_err());
        assert!(validate_user_only_fs_sddl("O:SYD:P(A;;FA;;;SY)", BA_SID).is_err());

        // Missing O:, mismatched owner vs trustee, WD/AU/OW/CO, extra ACEs, unprotected D:,
        // D:PAI, deny ACE, empty/null DACL, SACL, and wider masks are ALL refused.
        let rejected_pipe = [
            "D:P(A;;0x12019b;;;BA)",
            "O:BAD:P(A;;0x12019b;;;SY)",
            "O:SYD:P(A;;0x12019b;;;BA)",
            "O:WDD:P(A;;0x12019b;;;WD)",
            "O:AUD:P(A;;0x12019b;;;AU)",
            "O:BAD:P(A;;0x12019b;;;OW)",
            "O:BAD:P(A;;0x12019b;;;CO)",
            "O:BAD:P(A;;0x12019b;;;BA)(A;;0x12019b;;;WD)",
            "O:BAD:(A;;0x12019b;;;BA)",
            "O:BAD:PAI(A;;0x12019b;;;BA)",
            "O:BAD:P(D;;0x12019b;;;BA)",
            "O:BAD:P",
            "O:BAD:NO_ACCESS_CONTROL",
            "O:BAD:P(A;;0x12019b;;;BA)S:(AU;FA;GA;;;WD)",
            "O:BAD:P(A;;GA;;;BA)",
            "O:BAD:P(A;;FA;;;BA)",
            "O:BAD:P(A;;0x0016019b;;;BA)",
        ];
        for bad in rejected_pipe {
            for target_sid in [SAMPLE_SID, BA_SID, SY_SID] {
                assert!(
                    validate_user_only_pipe_sddl(bad, target_sid, PipeInstanceMode::SingleInstance)
                        .is_err(),
                    "SingleInstance pipe validator must reject {bad} for {target_sid}"
                );
                assert!(
                    validate_user_only_pipe_sddl(bad, target_sid, PipeInstanceMode::MultiInstance)
                        .is_err(),
                    "MultiInstance pipe validator must reject {bad} for {target_sid}"
                );
            }
        }

        let rejected_fs = [
            "O:WDD:P(A;;FA;;;WD)",
            "O:AUD:P(A;;FA;;;AU)",
            "O:BAD:P(A;;FA;;;OW)",
            "O:BAD:P(A;;FA;;;CO)",
            "O:BAD:P(A;;FA;;;BA)(A;;FA;;;WD)",
            "O:BAD:(A;;FA;;;BA)",
            "O:BAD:PAI(A;;FA;;;BA)",
            "O:BAD:P(D;;FA;;;BA)",
            "O:BAD:P",
            "O:BAD:NO_ACCESS_CONTROL",
            "O:BAD:P(A;;FA;;;BA)S:(AU;FA;GA;;;WD)",
        ];
        for bad in rejected_fs {
            for target_sid in [SAMPLE_SID, BA_SID, SY_SID] {
                assert!(
                    validate_user_only_fs_sddl(bad, target_sid).is_err(),
                    "FS validator must reject {bad} for {target_sid}"
                );
            }
        }
    }

    #[cfg(not(windows))]
    #[test]
    fn portable_sddl_validator_handles_la_rid_500_alias() {
        const DOMAIN_ADMIN_500: &str = "S-1-5-21-3623811015-3361044348-30300820-500";
        assert!(validate_user_only_pipe_sddl(
            "O:LAD:P(A;;0x12019b;;;LA)",
            DOMAIN_ADMIN_500,
            PipeInstanceMode::SingleInstance
        )
        .is_ok());
        assert!(validate_user_only_pipe_sddl(
            "O:LAD:P(A;;0x12019b;;;LA)",
            SAMPLE_SID,
            PipeInstanceMode::SingleInstance
        )
        .is_err());
        assert!(validate_user_only_fs_sddl("O:LAD:P(A;;FA;;;LA)", DOMAIN_ADMIN_500).is_ok());
        assert!(validate_user_only_fs_sddl("O:LAD:P(A;;GA;;;LA)", DOMAIN_ADMIN_500).is_ok());
        assert!(validate_user_only_fs_sddl("O:LAD:P(A;;FA;;;LA)", SAMPLE_SID).is_err());
    }

    #[cfg(windows)]
    #[test]
    fn win32_sddl_equal_sid_resolves_local_admin_la_alias_strictly() {
        use std::ffi::c_void;
        use std::ptr;
        use windows::core::{PCWSTR, PWSTR};
        use windows::Win32::Foundation::HLOCAL;
        use windows::Win32::Security::Authorization::{
            ConvertSidToStringSidW, ConvertStringSidToSidW,
        };
        use windows::Win32::Security::PSID;

        // Resolve the machine's actual local Administrator RID-500 numeric SID (S-1-5-21-...-500).
        let la_wide = server::to_wide_nul("LA");
        let mut la_psid = PSID(ptr::null_mut());
        unsafe { ConvertStringSidToSidW(PCWSTR(la_wide.as_ptr()), &mut la_psid) }
            .expect("ConvertStringSidToSidW(LA)");
        let _la_guard = server::LocalAllocGuard(HLOCAL(la_psid.0));
        let mut la_str_wide = PWSTR::null();
        unsafe { ConvertSidToStringSidW(la_psid, &mut la_str_wide) }
            .expect("ConvertSidToStringSidW(LA)");
        let _la_str_guard = server::LocalAllocGuard(HLOCAL(la_str_wide.0.cast::<c_void>()));
        let local_admin_sid = unsafe { la_str_wide.to_string() }.expect("UTF-16 LA SID");
        assert!(
            local_admin_sid.starts_with("S-1-5-21-") && local_admin_sid.ends_with("-500"),
            "expected numeric S-1-5-21-...-500 local admin SID, got {local_admin_sid}"
        );

        // Accepted when expected_sid equals this machine's real local Administrator RID-500 SID.
        assert!(validate_user_only_pipe_sddl(
            "O:LAD:P(A;;0x12019b;;;LA)",
            &local_admin_sid,
            PipeInstanceMode::SingleInstance
        )
        .is_ok());
        assert!(validate_user_only_pipe_sddl(
            "O:LAD:P(A;;0x12019b;;;LA)",
            &local_admin_sid,
            PipeInstanceMode::MultiInstance
        )
        .is_err());
        assert!(validate_user_only_pipe_sddl(
            "O:LAD:P(A;;0x12019f;;;LA)",
            &local_admin_sid,
            PipeInstanceMode::MultiInstance
        )
        .is_ok());
        assert!(validate_user_only_pipe_sddl(
            "O:LAD:P(A;;FRFW;;;LA)",
            &local_admin_sid,
            PipeInstanceMode::MultiInstance
        )
        .is_ok());
        assert!(validate_user_only_pipe_sddl(
            "O:LAD:P(A;;FRFW;;;LA)",
            &local_admin_sid,
            PipeInstanceMode::SingleInstance
        )
        .is_err());
        assert!(validate_user_only_fs_sddl("O:LAD:P(A;;FA;;;LA)", &local_admin_sid).is_ok());
        assert!(validate_user_only_fs_sddl("O:LAD:P(A;;GA;;;LA)", &local_admin_sid).is_ok());

        // Refused for any other user SID, including a foreign domain's RID-500 SID, BA, SY, and current user if non-500.
        let foreign_rid_500 = "S-1-5-21-111-222-333-500";
        let current_sid = server::current_user_sid().expect("current_user_sid");
        let mut wrong_sids = vec![SAMPLE_SID, foreign_rid_500, "S-1-5-32-544", "S-1-5-18"];
        if !current_sid.eq_ignore_ascii_case(&local_admin_sid) {
            wrong_sids.push(&current_sid);
        }
        for wrong in wrong_sids {
            assert!(
                validate_user_only_pipe_sddl(
                    "O:LAD:P(A;;0x12019b;;;LA)",
                    wrong,
                    PipeInstanceMode::SingleInstance
                )
                .is_err(),
                "LA pipe SDDL must be refused for {wrong}"
            );
            assert!(
                validate_user_only_fs_sddl("O:LAD:P(A;;FA;;;LA)", wrong).is_err(),
                "LA NTFS SDDL must be refused for {wrong}"
            );
        }

        // Refused even for local_admin_sid when DACL is unprotected, inherited, multi-ACE,
        // uses OW/WD/AU, has a deny ACE, or grants a wider mask on a pipe.
        for bad_pipe in [
            "O:LAD:P(A;;0x12019b;;;LA)(A;;0x12019b;;;WD)",
            "O:LAD:P(A;;0x12019b;;;LA)(A;;0x12019b;;;AU)",
            "O:LAD:P(A;;0x12019b;;;OW)",
            "O:LAD:(A;;0x12019b;;;LA)",
            "O:LAD:PAI(A;;0x12019b;;;LA)",
            "O:LAD:P(A;;GA;;;LA)",
            "O:LAD:P(A;;FA;;;LA)",
            "O:LAD:P(D;;0x12019b;;;LA)",
            "O:LAD:P",
            "O:LAD:NO_ACCESS_CONTROL",
            "O:LAD:P(A;;0x12019b;;;LA)S:(AU;FA;GA;;;WD)",
        ] {
            assert!(
                validate_user_only_pipe_sddl(
                    bad_pipe,
                    &local_admin_sid,
                    PipeInstanceMode::SingleInstance
                )
                .is_err(),
                "expected pipe validator to refuse {bad_pipe}"
            );
        }
        for bad_fs in [
            "D:P(A;;FA;;;LA)",
            "O:LAD:P(A;OICI;FA;;;LA)",
            "O:LAD:P(A;;FA;;;LA)(A;;FA;;;WD)",
            "O:LAD:P(A;;FA;;;OW)",
            "O:LAD:(A;;FA;;;LA)",
            "O:LAD:PAI(A;;FA;;;LA)",
            "O:LAD:P(D;;FA;;;LA)",
            "O:LAD:P",
            "O:LAD:NO_ACCESS_CONTROL",
            "O:LAD:P(A;;FA;;;LA)S:(AU;FA;GA;;;WD)",
        ] {
            assert!(
                validate_user_only_fs_sddl(bad_fs, &local_admin_sid).is_err(),
                "expected FS validator to refuse {bad_fs}"
            );
        }

        // Verify IsValidSecurityDescriptor rejects an invalid/corrupt binary SD fail-closed.
        let mut invalid_sd_bytes = [0u8; 64];
        let invalid_sd = windows::Win32::Security::PSECURITY_DESCRIPTOR(
            invalid_sd_bytes.as_mut_ptr().cast::<std::ffi::c_void>(),
        );
        let invalid_err = server::verify_security_descriptor_against_sid(
            invalid_sd,
            &local_admin_sid,
            &[FS_FILE_ALL_ACCESS_MASK],
            true,
        )
        .unwrap_err();
        assert!(
            invalid_err.contains("IsValidSecurityDescriptor"),
            "expected IsValidSecurityDescriptor failure, got {invalid_err}"
        );
    }
}
