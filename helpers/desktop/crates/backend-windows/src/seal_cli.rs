//! Narrow fixed JSON stdin/stdout command surface for the Windows authenticated
//! TPM/CNG seal store (RFC 0028 sections 4.3, 12.1; W2c / W3b2 S7):
//! - `seal-read`
//! - `seal-write`
//! - `seal-rotate`
//! - `seal-status`
//! - `seal-reset-family`
//!
//! Security invariants:
//! - Accepts ZERO path or key-name arguments from the caller (CLI or JSON).
//! - Production callers always resolve `<LocalAppData>\Browxai` via
//!   `SHGetKnownFolderPath(FOLDERID_LocalAppData)` and pin
//!   `DEFAULT_CNG_KEY_BASE_NAME`.
//! - Stdin is strictly bounded (`MAX_SEAL_CLI_STDIN_BYTES`) and parsed with
//!   `deny_unknown_fields`.
//! - Both `seal-read` and `seal-write` evaluate `evaluate_seal_store_read`:
//!   a pre-seeded store (`generation > 0` without a sealed settings file) is
//!   refused fail-closed (`pre-seeded-key-store`, `mustRotateKey: true`), so
//!   `seal-write` NEVER preserves a pre-seeded key.
//! - Settings-file existence checks fail closed on ACL, reparse-point, size, or
//!   I/O errors instead of reporting absent (preventing false pre-seed rotation).
//! - Permaban lists are capped by entry count (`MAX_PERMABAN_INPUT_ENTRIES`) and
//!   total UTF-8 bytes (`MAX_PERMABAN_TOTAL_BYTES`), and responses emit disjoint
//!   `verifiedPermaban` / `unverifiedPermaban` lists once so responses stay well
//!   under the 64 KiB stdout bound.
//! - `seal-write` and `seal-rotate` never accept raw key material from stdin;
//!   `seal-status` never emits key material.
//! - Honest memory residual: while `ZeroizingKey` volatile-zeroizes raw key bytes
//!   in Rust, Base64/JSON strings produced by `serde_json` (and parsed by
//!   `JsonDocument` in C#) are not zeroized across allocator copies (same-user
//!   memory residual, bounded by OS process isolation).

use std::io::Read;

use serde::{Deserialize, Serialize};

use crate::seal_store::{
    reset_seal_store_key_family_with_ops, KeyAclPosture, SealKeyStrength, SealResetOps,
    SealStoreError, UserPresencePolicy, DEFAULT_CNG_KEY_BASE_NAME,
};

/// Maximum stdin JSON bytes accepted by any seal subcommand.
pub const MAX_SEAL_CLI_STDIN_BYTES: usize = 64 * 1024;

/// Maximum `daemon-settings.json` byte size inspected when checking whether a
/// sealed v2 settings file exists on disk (matches RFC 0028 section 4.3 8 MiB cap).
pub const MAX_SETTINGS_INSPECT_BYTES: usize = 8 * 1024 * 1024;

/// Maximum permaban entries accepted on stdin / persisted across writes.
pub const MAX_PERMABAN_INPUT_ENTRIES: usize = 256;

/// Maximum UTF-8 byte length of a single permaban entry on stdin.
pub const MAX_PERMABAN_ENTRY_LEN: usize = 1024;

/// Maximum total UTF-8 bytes across all permaban entries in a request or persisted
/// list so `seal-read` / `seal-status` JSON stays bounded well below 64 KiB.
pub const MAX_PERMABAN_TOTAL_BYTES: usize = 16 * 1024;

/// Current JSON wire version for helper seal subcommands.
pub const SEAL_CLI_VERSION: u32 = 1;

/// Narrow fixed set of seal subcommands exposed by `browxai-desktop-helper`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SealSubcommand {
    Read,
    Write,
    Rotate,
    Status,
    ResetFamily,
}

impl SealSubcommand {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "seal-read" => Some(Self::Read),
            "seal-write" => Some(Self::Write),
            "seal-rotate" => Some(Self::Rotate),
            "seal-status" => Some(Self::Status),
            "seal-reset-family" => Some(Self::ResetFamily),
            _ => None,
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Read => "seal-read",
            Self::Write => "seal-write",
            Self::Rotate => "seal-rotate",
            Self::Status => "seal-status",
            Self::ResetFamily => "seal-reset-family",
        }
    }
}

/// Request payload for `seal-read` and `seal-status` (empty object only; no path
/// or key-name arguments accepted).
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SealEmptyRequest {
    #[serde(default)]
    pub version: Option<u32>,
}

/// Request payload for `seal-reset-family` (bounded version-only JSON `{ "version": 1 }`;
/// zero path, key-name, or caller-auth confirm fields allowed).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SealResetFamilyRequest {
    pub version: u32,
}

/// Request payload for `seal-write` and `seal-rotate` (no path, key-name, or raw
/// key arguments accepted).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SealMutateRequest {
    pub version: u32,
    #[serde(default)]
    pub last_good_permaban: Vec<String>,
    #[serde(default = "default_user_presence")]
    pub user_presence: UserPresencePolicy,
}

fn default_user_presence() -> UserPresencePolicy {
    UserPresencePolicy::BestEffort
}

/// Validate CLI arguments for any seal subcommand: ZERO extra arguments are allowed.
pub fn validate_no_extra_cli_args(args: &[String]) -> Result<(), String> {
    if !args.is_empty() {
        return Err(
            "seal subcommands accept no CLI arguments (zero path or key-name arguments allowed)."
                .to_string(),
        );
    }
    Ok(())
}

/// Read stdin up to `MAX_SEAL_CLI_STDIN_BYTES`, failing closed if input exceeds the cap.
pub fn read_bounded_stdin<R: Read>(reader: &mut R) -> Result<Vec<u8>, String> {
    let mut buf = Vec::new();
    let limit = (MAX_SEAL_CLI_STDIN_BYTES as u64) + 1;
    reader
        .take(limit)
        .read_to_end(&mut buf)
        .map_err(|_| "failed to read seal command stdin.".to_string())?;
    if buf.len() > MAX_SEAL_CLI_STDIN_BYTES {
        return Err("seal command stdin exceeded maximum allowed byte length.".to_string());
    }
    Ok(buf)
}

/// Validate a permaban list against entry count, per-entry length, control chars,
/// and total UTF-8 byte cap (`MAX_PERMABAN_TOTAL_BYTES`).
pub fn validate_permaban_bounds(entries: &[String]) -> Result<(), String> {
    if entries.len() > MAX_PERMABAN_INPUT_ENTRIES {
        return Err("lastGoodPermaban exceeds maximum entry count.".to_string());
    }
    let mut total_bytes = 0usize;
    for entry in entries {
        if entry.is_empty()
            || entry.len() > MAX_PERMABAN_ENTRY_LEN
            || entry.trim() != entry
            || entry.bytes().any(|b| b < 0x20 || b == 0x7F)
        {
            return Err("invalid permaban entry in seal mutation request.".to_string());
        }
        total_bytes = total_bytes.saturating_add(entry.len());
        if total_bytes > MAX_PERMABAN_TOTAL_BYTES {
            return Err("lastGoodPermaban exceeds maximum total byte cap.".to_string());
        }
    }
    Ok(())
}

/// Parse and validate stdin JSON for `seal-read` / `seal-status`.
pub fn parse_empty_seal_request(raw: &[u8]) -> Result<(), String> {
    let trimmed = std::str::from_utf8(raw)
        .map_err(|_| "seal command stdin must be valid UTF-8.".to_string())?
        .trim();
    if trimmed.is_empty() {
        return Ok(());
    }
    let req: SealEmptyRequest = serde_json::from_str(trimmed)
        .map_err(|_| "malformed or unexpected fields in seal command request.".to_string())?;
    if let Some(v) = req.version {
        if v != SEAL_CLI_VERSION {
            return Err("unsupported seal command request version.".to_string());
        }
    }
    Ok(())
}

/// Parse and validate stdin JSON for `seal-write` / `seal-rotate`.
pub fn parse_mutate_seal_request(raw: &[u8]) -> Result<SealMutateRequest, String> {
    let trimmed = std::str::from_utf8(raw)
        .map_err(|_| "seal command stdin must be valid UTF-8.".to_string())?
        .trim();
    if trimmed.is_empty() {
        return Err("seal mutation command requires a JSON request body on stdin.".to_string());
    }
    let req: SealMutateRequest = serde_json::from_str(trimmed)
        .map_err(|_| "malformed or unexpected fields in seal mutation request.".to_string())?;
    if req.version != SEAL_CLI_VERSION {
        return Err("unsupported seal mutation request version.".to_string());
    }
    validate_permaban_bounds(&req.last_good_permaban)?;
    Ok(req)
}

/// Parse and validate stdin JSON for `seal-reset-family`: strictly `{ "version": 1 }`
/// with `deny_unknown_fields` (zero path, key-name, or caller-auth confirm fields).
pub fn parse_reset_family_request(raw: &[u8]) -> Result<SealResetFamilyRequest, String> {
    let trimmed = std::str::from_utf8(raw)
        .map_err(|_| "seal-reset-family stdin must be valid UTF-8.".to_string())?
        .trim();
    if trimmed.is_empty() {
        return Err("seal-reset-family requires a version-only JSON request on stdin.".to_string());
    }
    let req: SealResetFamilyRequest = serde_json::from_str(trimmed)
        .map_err(|_| "malformed or unexpected fields in seal-reset-family request.".to_string())?;
    if req.version != SEAL_CLI_VERSION {
        return Err("unsupported seal-reset-family request version.".to_string());
    }
    Ok(req)
}

/// Maximum stdout JSON response byte budget enforced on helper seal commands.
pub const MAX_STDOUT_JSON_BYTES: usize = 64 * 1024;

#[cfg(any(windows, test))]
pub(crate) fn bounded_stdout_output(
    json: String,
    exit_success: bool,
    on_cap_exceeded: impl FnOnce() -> Result<String, String>,
) -> Result<SealCliOutput, String> {
    if json.len() > MAX_STDOUT_JSON_BYTES {
        let bounded_json = on_cap_exceeded()?;
        if bounded_json.len() > MAX_STDOUT_JSON_BYTES {
            return Err("seal command response exceeded maximum stdout JSON byte cap.".to_string());
        }
        return Ok(SealCliOutput {
            stdout_json: bounded_json,
            exit_success: false,
        });
    }
    Ok(SealCliOutput {
        stdout_json: json,
        exit_success,
    })
}

/// Validate that a `seal-write` or `seal-rotate` mutation respects the permaban
/// entry count and byte-size cap while allowing `seal-rotate` to repair an
/// existing legacy over-cap store without dropping any verified ban.
///
/// - Within cap: allowed.
/// - Over cap + `seal-rotate` with zero new additions beyond `prior_verified`:
///   allowed so key rotation repairs the store while preserving every verified ban.
/// - Over cap + `seal-write` OR `seal-rotate` attempting to add new entries:
///   refused with `"cap-exceeded"`.
pub fn check_permaban_mutation_policy(
    cmd: SealSubcommand,
    prior_verified: &[String],
    requested: &[String],
) -> Result<(), &'static str> {
    let candidate = crate::seal_store::sorted_union_permabans(&[prior_verified, requested]);
    if validate_permaban_bounds(&candidate).is_ok() {
        return Ok(());
    }
    let prior_lower: std::collections::HashSet<String> = prior_verified
        .iter()
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .collect();
    let has_new_additions = requested.iter().any(|entry| {
        let key = entry.trim().to_ascii_lowercase();
        !key.is_empty() && !prior_lower.contains(&key)
    });
    if cmd == SealSubcommand::Rotate && !has_new_additions {
        Ok(())
    } else {
        Err("cap-exceeded")
    }
}

/// Inspect raw bytes of `daemon-settings.json` to decide whether a sealed v2
/// settings file currently exists (mirrors `DesktopSealModel.HasV2SealedDesktopFields`).
pub fn bytes_have_v2_sealed_settings_fields(raw: &[u8]) -> bool {
    let Ok(val) = serde_json::from_slice::<serde_json::Value>(raw) else {
        return false;
    };
    let Some(obj) = val.as_object() else {
        return false;
    };
    if obj.get("version").and_then(|v| v.as_u64()) != Some(2) {
        return false;
    }
    let has_non_empty_settings = obj
        .get("settings")
        .and_then(|v| v.as_object())
        .is_some_and(|m| !m.is_empty());
    has_non_empty_settings
        || obj.get("desktopAlwaysAllow").is_some_and(|v| !v.is_null())
        || obj.get("desktopPermaban").is_some_and(|v| !v.is_null())
        || obj.get("desktopApp").is_some_and(|v| !v.is_null())
        || obj.get("axTreeApps").is_some_and(|v| !v.is_null())
        || obj
            .get("desktopListsGeneration")
            .is_some_and(|v| !v.is_null())
        || obj.get("desktopListsSeal").is_some_and(|v| !v.is_null())
}

/// Structured response for `seal-read`.
/// Emits disjoint `verifiedPermaban` and `unverifiedPermaban` once (never duplicates
/// them in a third merged array; callers union them in memory for fail-closed enforcement).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SealReadResponse {
    pub version: u32,
    pub command: String,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub key_base64: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub generation: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub strength: Option<SealKeyStrength>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user_presence_policy: Option<UserPresencePolicy>,
    #[serde(default)]
    pub key_acl_posture: KeyAclPosture,
    pub must_rotate_key: bool,
    pub verified_permaban: Vec<String>,
    pub unverified_permaban: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
}

/// Structured response for `seal-write` and `seal-rotate`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SealMutateResponse {
    pub version: u32,
    pub command: String,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub key_base64: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub generation: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub strength: Option<SealKeyStrength>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub key_check_value: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user_presence_policy: Option<UserPresencePolicy>,
    #[serde(default)]
    pub must_rotate_key: bool,
    pub last_good_permaban: Vec<String>,
    pub warnings: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
}

/// Structured response for `seal-status` (never emits key bytes; emits disjoint
/// `verifiedPermaban` and `unverifiedPermaban` once).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SealStatusResponse {
    pub version: u32,
    pub command: String,
    pub ok: bool,
    pub tpm_available: bool,
    pub tpm_probe_state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub strength: Option<SealKeyStrength>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wrap_key_bits: Option<u32>,
    #[serde(default)]
    pub key_acl_posture: KeyAclPosture,
    pub store_present: bool,
    #[serde(default)]
    pub mirror_present: bool,
    #[serde(default)]
    pub tpm_auth_keys_present: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub highest_auth_key_generation: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub generation: Option<u64>,
    pub verified_permaban: Vec<String>,
    pub unverified_permaban: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
}

/// Structured value-free response for `seal-reset-family`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SealResetFamilyResponse {
    pub version: u32,
    pub command: String,
    pub ok: bool,
    pub deleted_key_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub challenged_generation: Option<u64>,
    /// `true` when the challenge signature verified from the highest-generation
    /// auth key whose CNG UI policy includes `NCRYPT_UI_PROTECT_KEY_FLAG`,
    /// invoked without `NCRYPT_SILENT_FLAG` (does not directly prove an
    /// interactive OS dialog was rendered).
    #[serde(default)]
    pub ui_protected_key_signed: bool,
    #[serde(default)]
    pub partial_reset: bool,
    pub key_acl_posture: KeyAclPosture,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
}

/// Cross-platform dispatch for `seal-reset-family` using an injectable [`SealResetOps`]
/// implementation so stdin parsing, delete-both guards, UI-protected key challenge
/// signing, post-sign file re-checks, exact retry-convergent key deletion order,
/// partial failure reporting, and structured JSON output are unit-tested on every OS.
pub fn dispatch_reset_family_with_ops(
    stdin_bytes: &[u8],
    pinned_base: &str,
    ops: &mut impl SealResetOps,
) -> Result<SealCliOutput, String> {
    let _req = parse_reset_family_request(stdin_bytes)?;
    let resp = match reset_seal_store_key_family_with_ops(pinned_base, ops) {
        Ok(outcome) => SealResetFamilyResponse {
            version: SEAL_CLI_VERSION,
            command: SealSubcommand::ResetFamily.as_str().to_string(),
            ok: true,
            deleted_key_count: outcome.deleted_key_count,
            challenged_generation: Some(outcome.challenged_generation),
            ui_protected_key_signed: outcome.ui_protected_key_signed,
            partial_reset: false,
            key_acl_posture: outcome.key_acl_posture,
            error_code: None,
        },
        Err(fail) => SealResetFamilyResponse {
            version: SEAL_CLI_VERSION,
            command: SealSubcommand::ResetFamily.as_str().to_string(),
            ok: false,
            deleted_key_count: fail.deleted_key_count,
            challenged_generation: fail.challenged_generation,
            ui_protected_key_signed: fail.ui_protected_key_signed,
            partial_reset: fail.partial_reset,
            key_acl_posture: fail.key_acl_posture,
            error_code: Some(seal_error_code(&fail.error)),
        },
    };
    let json = serde_json::to_string(&resp)
        .map_err(|_| "failed to serialize seal-reset-family response.".to_string())?;
    Ok(SealCliOutput {
        stdout_json: json,
        exit_success: resp.ok,
    })
}

/// Result of dispatching a seal subcommand: stdout JSON line + whether the
/// process should exit with code 0 (`true`) or fail closed non-zero (`false`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SealCliOutput {
    pub stdout_json: String,
    pub exit_success: bool,
}

/// Canonical pinned CNG key family name enforced in production.
pub const fn production_cng_base_name() -> &'static str {
    DEFAULT_CNG_KEY_BASE_NAME
}

/// Convert a `SealStoreError` to its stable value-free wire code.
pub fn seal_error_code(err: &SealStoreError) -> String {
    err.code().to_string()
}

#[cfg(windows)]
pub mod win32_cli {
    use std::path::{Path, PathBuf};

    use base64::engine::general_purpose::STANDARD as BASE64;
    use base64::Engine as _;
    use windows::Win32::System::Com::CoTaskMemFree;
    use windows::Win32::UI::Shell::{FOLDERID_LocalAppData, SHGetKnownFolderPath, KF_FLAG_DEFAULT};

    use crate::endpoint::win32_fs::{read_private_file_bounded_no_reparse, BoundedReadError};
    use crate::pipe::server::current_user_sid;
    use crate::seal_store::win32_seal::{
        acquire_seal_store_mutation_lock, detect_key_acl_posture_for_family,
        detect_wrap_key_bits_for_family, enumerate_tpm_auth_generations, generate_seal_key_bytes,
        probe_for_store, probe_tpm_provider, read_permaban_mirror_verified_with_probe,
        read_seal_store_verified_with_mirror_with_probe, reset_seal_store_key_family,
        write_seal_store_next_generation_with_probe, MirrorReadOutcome, TpmProbeResult,
    };
    use crate::seal_store::{
        evaluate_seal_store_read, permaban_mirror_path, SealStoreError, SealStoreReadDecision,
        DEFAULT_CNG_KEY_BASE_NAME,
    };

    use super::{
        bounded_stdout_output, bytes_have_v2_sealed_settings_fields,
        check_permaban_mutation_policy, parse_empty_seal_request, parse_mutate_seal_request,
        parse_reset_family_request, seal_error_code, validate_permaban_bounds, SealCliOutput,
        SealMutateResponse, SealReadResponse, SealResetFamilyResponse, SealStatusResponse,
        SealSubcommand, MAX_SETTINGS_INSPECT_BYTES, MAX_STDOUT_JSON_BYTES, SEAL_CLI_VERSION,
    };

    /// Fixed context for seal subcommand execution. Production callers always use
    /// [`SealCliContext::production`], which resolves `<LocalAppData>\Browxai` via
    /// `SHGetKnownFolderPath` and pins `DEFAULT_CNG_KEY_BASE_NAME`.
    pub struct SealCliContext {
        pub state_dir: PathBuf,
        pub owner_sid: String,
        pub pinned_cng_base_name: String,
    }

    impl SealCliContext {
        pub fn production() -> Result<Self, String> {
            let local_app_data = resolve_known_local_app_data()?;
            let owner_sid = current_user_sid()?;
            Ok(Self {
                state_dir: local_app_data.join("Browxai"),
                owner_sid,
                pinned_cng_base_name: DEFAULT_CNG_KEY_BASE_NAME.to_string(),
            })
        }

        pub fn seal_store_path(&self) -> PathBuf {
            self.state_dir.join("desktop-lists.sealkey")
        }

        pub fn settings_file_path(&self) -> PathBuf {
            self.state_dir.join("daemon-settings.json")
        }
    }

    /// Resolve the current user's LocalAppData directory strictly from Windows
    /// Known Folders (`SHGetKnownFolderPath(FOLDERID_LocalAppData)`), ignoring
    /// any untrusted `LOCALAPPDATA` environment variable override.
    pub fn resolve_known_local_app_data() -> Result<PathBuf, String> {
        // SAFETY: `SHGetKnownFolderPath` allocates a wide string freed via `CoTaskMemFree`.
        let raw = unsafe { SHGetKnownFolderPath(&FOLDERID_LocalAppData, KF_FLAG_DEFAULT, None) }
            .map_err(|_| "failed to resolve Windows LocalAppData known folder.".to_string())?;
        let path_str = unsafe { raw.to_string() };
        // SAFETY: `raw.0` was allocated by `SHGetKnownFolderPath`.
        unsafe { CoTaskMemFree(Some(raw.0.cast())) };
        let resolved = path_str.map_err(|_| {
            "Windows LocalAppData known folder path was not valid UTF-16.".to_string()
        })?;
        if resolved.trim().is_empty() {
            return Err("Windows LocalAppData known folder path was empty.".to_string());
        }
        Ok(PathBuf::from(resolved))
    }

    /// Verify whether a sealed v2 `daemon-settings.json` exists on disk.
    ///
    /// Security invariant (fail closed):
    /// - Returns `Ok(false)` ONLY when the settings file is cleanly absent (after
    ///   verifying the parent directory has no reparse point and owner-only `D:P`
    ///   ACL if it exists) OR is a valid, ACL-verified file without v2 sealed fields.
    /// - Returns `Err(SealStoreError::UntrustedSealStore)` on any reparse point or
    ///   ACL violation on the directory or file (NEVER `Ok(false)`, which would
    ///   falsely trigger pre-seed rotation and invalidate a valid seal).
    /// - Returns `Err(SealStoreError::LockedOrUnreadable)` or `CorruptRecord` on
    ///   unreadable/oversized files.
    pub fn sealed_settings_file_exists_verified(
        settings_path: &Path,
        owner_sid: &str,
    ) -> Result<bool, SealStoreError> {
        match read_private_file_bounded_no_reparse(
            settings_path,
            owner_sid,
            MAX_SETTINGS_INSPECT_BYTES,
        ) {
            Ok(raw) => Ok(bytes_have_v2_sealed_settings_fields(&raw)),
            Err(BoundedReadError::NotFound | BoundedReadError::Empty) => Ok(false),
            Err(BoundedReadError::Untrusted) => Err(SealStoreError::UntrustedSealStore),
            Err(BoundedReadError::TooLarge) => Err(SealStoreError::CorruptRecord),
            Err(BoundedReadError::Io) => Err(SealStoreError::LockedOrUnreadable),
        }
    }

    /// Execute one narrow fixed seal subcommand against `ctx`.
    pub fn dispatch_seal_command(
        cmd: SealSubcommand,
        stdin_bytes: &[u8],
        ctx: &SealCliContext,
    ) -> Result<SealCliOutput, String> {
        dispatch_seal_command_with_probe(cmd, stdin_bytes, ctx, probe_tpm_provider)
    }

    pub(crate) fn dispatch_seal_command_with_probe(
        cmd: SealSubcommand,
        stdin_bytes: &[u8],
        ctx: &SealCliContext,
        probe: fn() -> TpmProbeResult,
    ) -> Result<SealCliOutput, String> {
        let store_path = ctx.seal_store_path();
        let settings_path = ctx.settings_file_path();

        match cmd {
            SealSubcommand::Status => {
                parse_empty_seal_request(stdin_bytes)?;
                let key_acl_posture = detect_key_acl_posture_for_family(&ctx.pinned_cng_base_name);
                let (tpm_available, mut tpm_probe_state) =
                    match probe_for_store(probe, &store_path, &ctx.owner_sid) {
                        TpmProbeResult::Available(_) => (true, "available".to_string()),
                        TpmProbeResult::Absent(_) => (false, "absent".to_string()),
                        TpmProbeResult::TransientError => (false, "transient-error".to_string()),
                    };
                let (tpm_auth_keys_present, highest_auth_key_generation) = if tpm_available {
                    match enumerate_tpm_auth_generations(&ctx.pinned_cng_base_name) {
                        Ok(gens) => (!gens.is_empty(), gens.last().map(|(g, _)| *g)),
                        Err(_) => {
                            tpm_probe_state = "transient-error".to_string();
                            (false, None)
                        }
                    }
                } else {
                    (false, None)
                };
                let wrap_key_bits = if tpm_available {
                    detect_wrap_key_bits_for_family(&ctx.pinned_cng_base_name)
                } else {
                    None
                };
                let mirror_present = permaban_mirror_path(&store_path).exists();
                let mirror_outcome = read_permaban_mirror_verified_with_probe(
                    &store_path,
                    &ctx.owner_sid,
                    &ctx.pinned_cng_base_name,
                    probe,
                );
                let resp = if !store_path.exists()
                    && matches!(mirror_outcome, MirrorReadOutcome::AbsentClean)
                {
                    SealStatusResponse {
                        version: SEAL_CLI_VERSION,
                        command: cmd.as_str().to_string(),
                        ok: true,
                        tpm_available,
                        tpm_probe_state,
                        strength: None,
                        wrap_key_bits,
                        key_acl_posture,
                        store_present: false,
                        mirror_present,
                        tpm_auth_keys_present,
                        highest_auth_key_generation,
                        generation: None,
                        verified_permaban: Vec::new(),
                        unverified_permaban: Vec::new(),
                        error_code: None,
                    }
                } else {
                    let read = read_seal_store_verified_with_mirror_with_probe(
                        &store_path,
                        &ctx.owner_sid,
                        &ctx.pinned_cng_base_name,
                        probe,
                    );
                    match read.result {
                        Ok((env, _key, strength, _tpm_gen)) => SealStatusResponse {
                            version: SEAL_CLI_VERSION,
                            command: cmd.as_str().to_string(),
                            ok: true,
                            tpm_available,
                            tpm_probe_state,
                            strength: Some(strength),
                            wrap_key_bits,
                            key_acl_posture,
                            store_present: true,
                            mirror_present,
                            tpm_auth_keys_present,
                            highest_auth_key_generation,
                            generation: Some(env.generation),
                            verified_permaban: read.verified_permaban,
                            unverified_permaban: read.unverified_permaban,
                            error_code: None,
                        },
                        Err(err) => SealStatusResponse {
                            version: SEAL_CLI_VERSION,
                            command: cmd.as_str().to_string(),
                            ok: false,
                            tpm_available,
                            tpm_probe_state,
                            strength: None,
                            wrap_key_bits,
                            key_acl_posture,
                            store_present: store_path.exists(),
                            mirror_present,
                            tpm_auth_keys_present,
                            highest_auth_key_generation,
                            generation: None,
                            verified_permaban: read.verified_permaban,
                            unverified_permaban: read.unverified_permaban,
                            error_code: Some(seal_error_code(&err)),
                        },
                    }
                };
                let json = serde_json::to_string(&resp)
                    .map_err(|_| "failed to serialize seal-status response.".to_string())?;
                bounded_stdout_output(json, resp.ok, || {
                    let bounded = SealStatusResponse {
                        version: SEAL_CLI_VERSION,
                        command: cmd.as_str().to_string(),
                        ok: false,
                        tpm_available,
                        tpm_probe_state: resp.tpm_probe_state,
                        strength: resp.strength,
                        wrap_key_bits,
                        key_acl_posture,
                        store_present: resp.store_present,
                        mirror_present,
                        tpm_auth_keys_present,
                        highest_auth_key_generation,
                        generation: resp.generation,
                        verified_permaban: Vec::new(),
                        unverified_permaban: Vec::new(),
                        error_code: Some("cap-exceeded".to_string()),
                    };
                    serde_json::to_string(&bounded)
                        .map_err(|_| "failed to serialize seal-status response.".to_string())
                })
            }

            SealSubcommand::Read => {
                parse_empty_seal_request(stdin_bytes)?;
                let key_acl_posture = detect_key_acl_posture_for_family(&ctx.pinned_cng_base_name);
                let mirror_outcome = read_permaban_mirror_verified_with_probe(
                    &store_path,
                    &ctx.owner_sid,
                    &ctx.pinned_cng_base_name,
                    probe,
                );
                if !store_path.exists() && matches!(mirror_outcome, MirrorReadOutcome::AbsentClean)
                {
                    let resp = SealReadResponse {
                        version: SEAL_CLI_VERSION,
                        command: cmd.as_str().to_string(),
                        status: "missing".to_string(),
                        key_base64: None,
                        generation: None,
                        strength: None,
                        user_presence_policy: None,
                        key_acl_posture,
                        must_rotate_key: false,
                        verified_permaban: Vec::new(),
                        unverified_permaban: Vec::new(),
                        error_code: None,
                    };
                    let json = serde_json::to_string(&resp)
                        .map_err(|_| "failed to serialize seal-read response.".to_string())?;
                    return Ok(SealCliOutput {
                        stdout_json: json,
                        exit_success: true,
                    });
                }

                let tpm_available = matches!(probe(), TpmProbeResult::Available(_));
                let read = read_seal_store_verified_with_mirror_with_probe(
                    &store_path,
                    &ctx.owner_sid,
                    &ctx.pinned_cng_base_name,
                    probe,
                );
                match read.result {
                    Ok((env, key, strength, tpm_active_gen)) => {
                        let sealed_file_exists = match sealed_settings_file_exists_verified(
                            &settings_path,
                            &ctx.owner_sid,
                        ) {
                            Ok(exists) => exists,
                            Err(err) => {
                                let resp = SealReadResponse {
                                    version: SEAL_CLI_VERSION,
                                    command: cmd.as_str().to_string(),
                                    status: "failed".to_string(),
                                    key_base64: None,
                                    generation: None,
                                    strength: None,
                                    user_presence_policy: None,
                                    key_acl_posture,
                                    must_rotate_key: false,
                                    verified_permaban: read.verified_permaban,
                                    unverified_permaban: read.unverified_permaban,
                                    error_code: Some(seal_error_code(&err)),
                                };
                                let json = serde_json::to_string(&resp).map_err(|_| {
                                    "failed to serialize seal-read response.".to_string()
                                })?;
                                return bounded_stdout_output(json, false, || {
                                    let bounded = SealReadResponse {
                                        version: SEAL_CLI_VERSION,
                                        command: cmd.as_str().to_string(),
                                        status: "failed".to_string(),
                                        key_base64: None,
                                        generation: None,
                                        strength: None,
                                        user_presence_policy: None,
                                        key_acl_posture,
                                        must_rotate_key: false,
                                        verified_permaban: Vec::new(),
                                        unverified_permaban: Vec::new(),
                                        error_code: Some("cap-exceeded".to_string()),
                                    };
                                    serde_json::to_string(&bounded).map_err(|_| {
                                        "failed to serialize seal-read response.".to_string()
                                    })
                                });
                            }
                        };
                        let sig_verified = strength == crate::seal_store::SealKeyStrength::CngKsp;
                        match evaluate_seal_store_read(
                            &env,
                            &key,
                            strength,
                            tpm_available,
                            tpm_active_gen,
                            sig_verified,
                            sealed_file_exists,
                        ) {
                            Ok(SealStoreReadDecision::Active {
                                strength: eval_strength,
                                generation,
                                user_presence_policy,
                                ..
                            }) => {
                                if validate_permaban_bounds(&read.verified_permaban).is_err() {
                                    let resp = SealReadResponse {
                                        version: SEAL_CLI_VERSION,
                                        command: cmd.as_str().to_string(),
                                        status: "failed".to_string(),
                                        key_base64: None,
                                        generation: Some(generation),
                                        strength: Some(eval_strength),
                                        user_presence_policy: Some(user_presence_policy),
                                        key_acl_posture,
                                        must_rotate_key: false,
                                        verified_permaban: Vec::new(),
                                        unverified_permaban: Vec::new(),
                                        error_code: Some("cap-exceeded".to_string()),
                                    };
                                    let json = serde_json::to_string(&resp).map_err(|_| {
                                        "failed to serialize seal-read response.".to_string()
                                    })?;
                                    return Ok(SealCliOutput {
                                        stdout_json: json,
                                        exit_success: false,
                                    });
                                }
                                let resp = SealReadResponse {
                                    version: SEAL_CLI_VERSION,
                                    command: cmd.as_str().to_string(),
                                    status: "active".to_string(),
                                    key_base64: Some(BASE64.encode(key.as_bytes())),
                                    generation: Some(generation),
                                    strength: Some(eval_strength),
                                    user_presence_policy: Some(user_presence_policy),
                                    key_acl_posture,
                                    must_rotate_key: false,
                                    verified_permaban: read.verified_permaban,
                                    unverified_permaban: read.unverified_permaban,
                                    error_code: None,
                                };
                                let json = serde_json::to_string(&resp).map_err(|_| {
                                    "failed to serialize seal-read response.".to_string()
                                })?;
                                if json.len() > MAX_STDOUT_JSON_BYTES {
                                    let bounded = SealReadResponse {
                                        version: SEAL_CLI_VERSION,
                                        command: cmd.as_str().to_string(),
                                        status: "failed".to_string(),
                                        key_base64: None,
                                        generation: Some(generation),
                                        strength: Some(eval_strength),
                                        user_presence_policy: Some(user_presence_policy),
                                        key_acl_posture,
                                        must_rotate_key: false,
                                        verified_permaban: Vec::new(),
                                        unverified_permaban: Vec::new(),
                                        error_code: Some("cap-exceeded".to_string()),
                                    };
                                    let bounded_json =
                                        serde_json::to_string(&bounded).map_err(|_| {
                                            "failed to serialize seal-read response.".to_string()
                                        })?;
                                    return Ok(SealCliOutput {
                                        stdout_json: bounded_json,
                                        exit_success: false,
                                    });
                                }
                                Ok(SealCliOutput {
                                    stdout_json: json,
                                    exit_success: true,
                                })
                            }
                            Ok(SealStoreReadDecision::PreSeededRefused {
                                code,
                                must_rotate_key,
                                ..
                            }) => {
                                let resp = SealReadResponse {
                                    version: SEAL_CLI_VERSION,
                                    command: cmd.as_str().to_string(),
                                    status: "pre-seeded-refused".to_string(),
                                    key_base64: None,
                                    generation: Some(env.generation),
                                    strength: Some(strength),
                                    user_presence_policy: Some(env.user_presence_policy),
                                    key_acl_posture,
                                    must_rotate_key,
                                    verified_permaban: read.verified_permaban,
                                    unverified_permaban: read.unverified_permaban,
                                    error_code: Some(code.to_string()),
                                };
                                let json = serde_json::to_string(&resp).map_err(|_| {
                                    "failed to serialize seal-read response.".to_string()
                                })?;
                                bounded_stdout_output(json, true, || {
                                    let bounded = SealReadResponse {
                                        version: SEAL_CLI_VERSION,
                                        command: cmd.as_str().to_string(),
                                        status: "failed".to_string(),
                                        key_base64: None,
                                        generation: Some(env.generation),
                                        strength: Some(strength),
                                        user_presence_policy: Some(env.user_presence_policy),
                                        key_acl_posture,
                                        must_rotate_key,
                                        verified_permaban: Vec::new(),
                                        unverified_permaban: Vec::new(),
                                        error_code: Some("cap-exceeded".to_string()),
                                    };
                                    serde_json::to_string(&bounded).map_err(|_| {
                                        "failed to serialize seal-read response.".to_string()
                                    })
                                })
                            }
                            Err(err) => {
                                let resp = SealReadResponse {
                                    version: SEAL_CLI_VERSION,
                                    command: cmd.as_str().to_string(),
                                    status: "failed".to_string(),
                                    key_base64: None,
                                    generation: None,
                                    strength: None,
                                    user_presence_policy: None,
                                    key_acl_posture,
                                    must_rotate_key: false,
                                    verified_permaban: read.verified_permaban,
                                    unverified_permaban: read.unverified_permaban,
                                    error_code: Some(seal_error_code(&err)),
                                };
                                let json = serde_json::to_string(&resp).map_err(|_| {
                                    "failed to serialize seal-read response.".to_string()
                                })?;
                                bounded_stdout_output(json, false, || {
                                    let bounded = SealReadResponse {
                                        version: SEAL_CLI_VERSION,
                                        command: cmd.as_str().to_string(),
                                        status: "failed".to_string(),
                                        key_base64: None,
                                        generation: None,
                                        strength: None,
                                        user_presence_policy: None,
                                        key_acl_posture,
                                        must_rotate_key: false,
                                        verified_permaban: Vec::new(),
                                        unverified_permaban: Vec::new(),
                                        error_code: Some("cap-exceeded".to_string()),
                                    };
                                    serde_json::to_string(&bounded).map_err(|_| {
                                        "failed to serialize seal-read response.".to_string()
                                    })
                                })
                            }
                        }
                    }
                    Err(err) => {
                        let resp = SealReadResponse {
                            version: SEAL_CLI_VERSION,
                            command: cmd.as_str().to_string(),
                            status: "failed".to_string(),
                            key_base64: None,
                            generation: None,
                            strength: None,
                            user_presence_policy: None,
                            key_acl_posture,
                            must_rotate_key: false,
                            verified_permaban: read.verified_permaban,
                            unverified_permaban: read.unverified_permaban,
                            error_code: Some(seal_error_code(&err)),
                        };
                        let json = serde_json::to_string(&resp)
                            .map_err(|_| "failed to serialize seal-read response.".to_string())?;
                        bounded_stdout_output(json, false, || {
                            let bounded = SealReadResponse {
                                version: SEAL_CLI_VERSION,
                                command: cmd.as_str().to_string(),
                                status: "failed".to_string(),
                                key_base64: None,
                                generation: None,
                                strength: None,
                                user_presence_policy: None,
                                key_acl_posture,
                                must_rotate_key: false,
                                verified_permaban: Vec::new(),
                                unverified_permaban: Vec::new(),
                                error_code: Some("cap-exceeded".to_string()),
                            };
                            serde_json::to_string(&bounded)
                                .map_err(|_| "failed to serialize seal-read response.".to_string())
                        })
                    }
                }
            }

            SealSubcommand::ResetFamily => {
                let _req = parse_reset_family_request(stdin_bytes)?;
                let _mutation_lock =
                    match acquire_seal_store_mutation_lock(&ctx.owner_sid, &ctx.state_dir) {
                        Ok(lock) => lock,
                        Err(err) => return Ok(failure_output(cmd, &err)),
                    };
                let resp = match reset_seal_store_key_family(
                    &store_path,
                    &ctx.owner_sid,
                    &ctx.pinned_cng_base_name,
                ) {
                    Ok(outcome) => SealResetFamilyResponse {
                        version: SEAL_CLI_VERSION,
                        command: cmd.as_str().to_string(),
                        ok: true,
                        deleted_key_count: outcome.deleted_key_count,
                        challenged_generation: Some(outcome.challenged_generation),
                        ui_protected_key_signed: outcome.ui_protected_key_signed,
                        partial_reset: false,
                        key_acl_posture: outcome.key_acl_posture,
                        error_code: None,
                    },
                    Err(fail) => SealResetFamilyResponse {
                        version: SEAL_CLI_VERSION,
                        command: cmd.as_str().to_string(),
                        ok: false,
                        deleted_key_count: fail.deleted_key_count,
                        challenged_generation: fail.challenged_generation,
                        ui_protected_key_signed: fail.ui_protected_key_signed,
                        partial_reset: fail.partial_reset,
                        key_acl_posture: fail.key_acl_posture,
                        error_code: Some(seal_error_code(&fail.error)),
                    },
                };
                let json = serde_json::to_string(&resp)
                    .map_err(|_| "failed to serialize seal-reset-family response.".to_string())?;
                Ok(SealCliOutput {
                    stdout_json: json,
                    exit_success: resp.ok,
                })
            }

            SealSubcommand::Write | SealSubcommand::Rotate => {
                let req = parse_mutate_seal_request(stdin_bytes)?;
                let _mutation_lock =
                    match acquire_seal_store_mutation_lock(&ctx.owner_sid, &ctx.state_dir) {
                        Ok(lock) => lock,
                        Err(err) => return Ok(failure_output(cmd, &err)),
                    };
                let mirror_outcome = read_permaban_mirror_verified_with_probe(
                    &store_path,
                    &ctx.owner_sid,
                    &ctx.pinned_cng_base_name,
                    probe,
                );
                let prior_verified_bans: Vec<String> = match &mirror_outcome {
                    MirrorReadOutcome::Verified { bans, .. }
                    | MirrorReadOutcome::StaleButSignatureVerified { bans, .. } => bans.clone(),
                    _ => Vec::new(),
                };
                if let Err(code) = check_permaban_mutation_policy(
                    cmd,
                    &prior_verified_bans,
                    &req.last_good_permaban,
                ) {
                    let resp = SealMutateResponse {
                        version: SEAL_CLI_VERSION,
                        command: cmd.as_str().to_string(),
                        ok: false,
                        key_base64: None,
                        generation: None,
                        strength: None,
                        key_check_value: None,
                        user_presence_policy: None,
                        must_rotate_key: false,
                        last_good_permaban: Vec::new(),
                        warnings: Vec::new(),
                        error_code: Some(code.to_string()),
                    };
                    let json = serde_json::to_string(&resp)
                        .map_err(|_| "failed to serialize seal mutation response.".to_string())?;
                    return Ok(SealCliOutput {
                        stdout_json: json,
                        exit_success: false,
                    });
                }

                let key_result = if cmd == SealSubcommand::Rotate
                    || (!store_path.exists()
                        && matches!(mirror_outcome, MirrorReadOutcome::AbsentClean))
                {
                    generate_seal_key_bytes()
                } else {
                    // RFC 0025 section 2.3 & RFC 0028 section 4.3: evaluate_seal_store_read MUST
                    // run inside seal-write too so a pre-seeded key store is NEVER preserved.
                    let tpm_available = matches!(probe(), TpmProbeResult::Available(_));
                    let existing = read_seal_store_verified_with_mirror_with_probe(
                        &store_path,
                        &ctx.owner_sid,
                        &ctx.pinned_cng_base_name,
                        probe,
                    );
                    match existing.result {
                        Ok((env, key, strength, tpm_active_gen)) => {
                            let sealed_file_exists = sealed_settings_file_exists_verified(
                                &settings_path,
                                &ctx.owner_sid,
                            );
                            match sealed_file_exists {
                                Err(err) => Err(err),
                                Ok(exists) => {
                                    let sig_verified =
                                        strength == crate::seal_store::SealKeyStrength::CngKsp;
                                    match evaluate_seal_store_read(
                                        &env,
                                        &key,
                                        strength,
                                        tpm_available,
                                        tpm_active_gen,
                                        sig_verified,
                                        exists,
                                    ) {
                                        Ok(SealStoreReadDecision::Active { .. }) => Ok(key),
                                        Ok(SealStoreReadDecision::PreSeededRefused { .. }) => {
                                            Err(SealStoreError::PreSeededKeyStore)
                                        }
                                        Err(err) => Err(err),
                                    }
                                }
                            }
                        }
                        Err(err) => Err(err),
                    }
                };

                let write_res = key_result.and_then(|key| {
                    let outcome = write_seal_store_next_generation_with_probe(
                        &store_path,
                        &ctx.owner_sid,
                        key.as_bytes(),
                        req.last_good_permaban,
                        &ctx.pinned_cng_base_name,
                        req.user_presence,
                        probe,
                    )?;
                    Ok((key, outcome))
                });

                match write_res {
                    Ok((key, outcome)) => {
                        let resp = SealMutateResponse {
                            version: SEAL_CLI_VERSION,
                            command: cmd.as_str().to_string(),
                            ok: true,
                            key_base64: Some(BASE64.encode(key.as_bytes())),
                            generation: Some(outcome.envelope.generation),
                            strength: Some(outcome.strength),
                            key_check_value: Some(outcome.envelope.key_check_value),
                            user_presence_policy: Some(outcome.envelope.user_presence_policy),
                            must_rotate_key: false,
                            last_good_permaban: outcome.envelope.last_good_permaban,
                            warnings: outcome.superseded_key_delete_warnings,
                            error_code: None,
                        };
                        let json = serde_json::to_string(&resp).map_err(|_| {
                            "failed to serialize seal mutation response.".to_string()
                        })?;
                        bounded_stdout_output(json, true, || {
                            let bounded = SealMutateResponse {
                                version: SEAL_CLI_VERSION,
                                command: cmd.as_str().to_string(),
                                ok: false,
                                key_base64: None,
                                generation: Some(outcome.envelope.generation),
                                strength: Some(outcome.strength),
                                key_check_value: None,
                                user_presence_policy: Some(outcome.envelope.user_presence_policy),
                                must_rotate_key: false,
                                last_good_permaban: Vec::new(),
                                warnings: Vec::new(),
                                error_code: Some("cap-exceeded".to_string()),
                            };
                            serde_json::to_string(&bounded).map_err(|_| {
                                "failed to serialize seal mutation response.".to_string()
                            })
                        })
                    }
                    Err(err) => {
                        let must_rotate = err == SealStoreError::PreSeededKeyStore;
                        let resp = SealMutateResponse {
                            version: SEAL_CLI_VERSION,
                            command: cmd.as_str().to_string(),
                            ok: false,
                            key_base64: None,
                            generation: None,
                            strength: None,
                            key_check_value: None,
                            user_presence_policy: None,
                            must_rotate_key: must_rotate,
                            last_good_permaban: Vec::new(),
                            warnings: Vec::new(),
                            error_code: Some(seal_error_code(&err)),
                        };
                        let json = serde_json::to_string(&resp).map_err(|_| {
                            "failed to serialize seal mutation response.".to_string()
                        })?;
                        Ok(SealCliOutput {
                            stdout_json: json,
                            exit_success: false,
                        })
                    }
                }
            }
        }
    }

    /// Fail closed with a structured JSON error if `SealCliContext::production()` fails.
    pub fn failure_output(cmd: SealSubcommand, err: &SealStoreError) -> SealCliOutput {
        let code = seal_error_code(err);
        let key_acl_posture = detect_key_acl_posture_for_family(DEFAULT_CNG_KEY_BASE_NAME);
        let json = match cmd {
            SealSubcommand::Read => serde_json::to_string(&SealReadResponse {
                version: SEAL_CLI_VERSION,
                command: cmd.as_str().to_string(),
                status: "failed".to_string(),
                key_base64: None,
                generation: None,
                strength: None,
                user_presence_policy: None,
                key_acl_posture,
                must_rotate_key: false,
                verified_permaban: Vec::new(),
                unverified_permaban: Vec::new(),
                error_code: Some(code),
            }),
            SealSubcommand::Status => serde_json::to_string(&SealStatusResponse {
                version: SEAL_CLI_VERSION,
                command: cmd.as_str().to_string(),
                ok: false,
                tpm_available: false,
                tpm_probe_state: "transient-error".to_string(),
                strength: None,
                wrap_key_bits: None,
                key_acl_posture,
                store_present: false,
                mirror_present: false,
                tpm_auth_keys_present: false,
                highest_auth_key_generation: None,
                generation: None,
                verified_permaban: Vec::new(),
                unverified_permaban: Vec::new(),
                error_code: Some(code),
            }),
            SealSubcommand::ResetFamily => serde_json::to_string(&SealResetFamilyResponse {
                version: SEAL_CLI_VERSION,
                command: cmd.as_str().to_string(),
                ok: false,
                deleted_key_count: 0,
                challenged_generation: None,
                ui_protected_key_signed: false,
                partial_reset: false,
                key_acl_posture,
                error_code: Some(code),
            }),
            SealSubcommand::Write | SealSubcommand::Rotate => {
                serde_json::to_string(&SealMutateResponse {
                    version: SEAL_CLI_VERSION,
                    command: cmd.as_str().to_string(),
                    ok: false,
                    key_base64: None,
                    generation: None,
                    strength: None,
                    key_check_value: None,
                    user_presence_policy: None,
                    must_rotate_key: false,
                    last_good_permaban: Vec::new(),
                    warnings: Vec::new(),
                    error_code: Some(code),
                })
            }
        }
        .unwrap_or_else(|_| {
            r#"{"version":1,"ok":false,"errorCode":"locked-seal-store"}"#.to_string()
        });
        SealCliOutput {
            stdout_json: json,
            exit_success: false,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn parses_only_fixed_five_seal_subcommands() {
        assert_eq!(
            SealSubcommand::parse("seal-read"),
            Some(SealSubcommand::Read)
        );
        assert_eq!(
            SealSubcommand::parse("seal-write"),
            Some(SealSubcommand::Write)
        );
        assert_eq!(
            SealSubcommand::parse("seal-rotate"),
            Some(SealSubcommand::Rotate)
        );
        assert_eq!(
            SealSubcommand::parse("seal-status"),
            Some(SealSubcommand::Status)
        );
        assert_eq!(
            SealSubcommand::parse("seal-reset-family"),
            Some(SealSubcommand::ResetFamily)
        );
        assert_eq!(SealSubcommand::parse("seal-delete"), None);
        assert_eq!(SealSubcommand::parse("seal-reset"), None);
    }

    #[test]
    fn rejects_any_extra_cli_arguments_to_prevent_path_or_key_injection() {
        assert!(validate_no_extra_cli_args(&[]).is_ok());
        assert!(
            validate_no_extra_cli_args(&["--path".to_string(), "C:\\tmp".to_string()]).is_err()
        );
        assert!(validate_no_extra_cli_args(&["--key-name=evil".to_string()]).is_err());
    }

    #[test]
    fn rejects_unknown_fields_and_oversized_permaban_totals() {
        assert!(parse_empty_seal_request(b"").is_ok());
        assert!(parse_empty_seal_request(b"{}").is_ok());
        assert!(parse_empty_seal_request(br#"{"version":1}"#).is_ok());
        assert!(parse_empty_seal_request(br#"{"version":2}"#).is_err());
        assert!(parse_empty_seal_request(br#"{"path":"C:\\evil"}"#).is_err());
        assert!(parse_empty_seal_request(br#"{"cngKeyName":"other"}"#).is_err());

        assert!(parse_mutate_seal_request(
            br#"{"version":1,"lastGoodPermaban":["path:C:\\App\\a.exe"]}"#
        )
        .is_ok());
        assert!(parse_mutate_seal_request(br#"{"version":1,"path":"C:\\evil"}"#).is_err());
        assert!(parse_mutate_seal_request(br#"{"version":1,"keyBase64":"AAAA"}"#).is_err());
        assert!(parse_mutate_seal_request(br#"{"version":1,"cngKeyName":"other"}"#).is_err());
        assert!(
            parse_mutate_seal_request(br#"{"version":1,"lastGoodPermaban":["bad\nentry"]}"#)
                .is_err()
        );

        // Exceeds MAX_PERMABAN_TOTAL_BYTES (16 KiB) while staying under count & per-entry caps.
        let big_entry = format!("path:C:\\{}", "a".repeat(900));
        let many: Vec<String> = (0..20).map(|i| format!("{big_entry}_{i}.exe")).collect();
        assert!(validate_permaban_bounds(&many).is_err());
    }

    #[test]
    fn bounds_stdin_reads_to_max_cap() {
        let ok_bytes = vec![b' '; MAX_SEAL_CLI_STDIN_BYTES];
        assert!(read_bounded_stdin(&mut Cursor::new(ok_bytes)).is_ok());

        let too_big = vec![b' '; MAX_SEAL_CLI_STDIN_BYTES + 1];
        assert!(read_bounded_stdin(&mut Cursor::new(too_big)).is_err());
    }

    #[test]
    fn enforces_max_stdout_json_bytes_cap() {
        let ok = "x".repeat(MAX_STDOUT_JSON_BYTES);
        let out = bounded_stdout_output(ok.clone(), true, || {
            Ok(r#"{"errorCode":"cap-exceeded"}"#.to_string())
        })
        .unwrap();
        assert!(out.exit_success);
        assert_eq!(out.stdout_json, ok);

        let too_big = "x".repeat(MAX_STDOUT_JSON_BYTES + 1);
        let capped = bounded_stdout_output(too_big, true, || {
            Ok(r#"{"ok":false,"errorCode":"cap-exceeded"}"#.to_string())
        })
        .unwrap();
        assert!(!capped.exit_success);
        assert!(capped.stdout_json.contains("cap-exceeded"));
        assert!(capped.stdout_json.len() <= MAX_STDOUT_JSON_BYTES);
    }

    #[test]
    fn detects_v2_sealed_settings_fields_accurately() {
        assert!(!bytes_have_v2_sealed_settings_fields(b"{}"));
        assert!(!bytes_have_v2_sealed_settings_fields(
            br#"{"version":1,"desktopApps":["a"]}"#
        ));
        assert!(!bytes_have_v2_sealed_settings_fields(
            br#"{"version":2,"settings":{}}"#
        ));
        assert!(bytes_have_v2_sealed_settings_fields(
            br#"{"version":2,"desktopListsGeneration":1,"desktopListsSeal":"abc"}"#
        ));
        assert!(bytes_have_v2_sealed_settings_fields(
            br#"{"version":2,"settings":{"browser.headless":true}}"#
        ));
    }

    #[test]
    fn over_cap_rotate_preserves_legacy_verified_bans_while_refusing_new_additions() {
        let legacy_over_cap: Vec<String> = (0..260)
            .map(|i| format!("path:c:\\legacy\\app{i:03}.exe"))
            .collect();
        assert!(validate_permaban_bounds(&legacy_over_cap).is_err());

        // seal-rotate with no new entries repairs cleanly without dropping any verified ban.
        assert_eq!(
            check_permaban_mutation_policy(SealSubcommand::Rotate, &legacy_over_cap, &[]),
            Ok(())
        );
        // seal-rotate repeating an already-verified entry (case-insensitive) also succeeds.
        assert_eq!(
            check_permaban_mutation_policy(
                SealSubcommand::Rotate,
                &legacy_over_cap,
                &["PATH:C:\\LEGACY\\APP000.EXE".to_string()],
            ),
            Ok(())
        );
        // seal-rotate adding a brand-new entry beyond the cap is refused with cap-exceeded.
        assert_eq!(
            check_permaban_mutation_policy(
                SealSubcommand::Rotate,
                &legacy_over_cap,
                &["path:c:\\new\\extra.exe".to_string()],
            ),
            Err("cap-exceeded")
        );
        // seal-write on an over-cap store is refused with cap-exceeded.
        assert_eq!(
            check_permaban_mutation_policy(SealSubcommand::Write, &legacy_over_cap, &[]),
            Err("cap-exceeded")
        );
    }

    #[cfg(windows)]
    #[test]
    fn win32_seal_cli_fails_closed_when_tpm_probe_returns_transient_error() {
        use std::time::{SystemTime, UNIX_EPOCH};

        use crate::endpoint::win32_fs::ensure_private_dir;
        use crate::pipe::server::current_user_sid;
        use crate::seal_store::win32_seal::TpmProbeResult;

        fn simulated_transient_probe() -> TpmProbeResult {
            TpmProbeResult::TransientError
        }

        let sid = current_user_sid().expect("current_user_sid");
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("time")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "browxai-seal-cli-transient-{}-{nanos}",
            std::process::id()
        ));
        ensure_private_dir(&dir, &sid).expect("private dir");
        let ctx = win32_cli::SealCliContext {
            state_dir: dir.clone(),
            owner_sid: sid,
            pinned_cng_base_name: "BrowxaiCliTransientTest".to_string(),
        };

        let status = win32_cli::dispatch_seal_command_with_probe(
            SealSubcommand::Status,
            b"{}",
            &ctx,
            simulated_transient_probe,
        )
        .expect("seal-status");
        assert!(!status.exit_success);
        let status_parsed: SealStatusResponse =
            serde_json::from_str(&status.stdout_json).expect("parse status");
        assert!(!status_parsed.ok);
        assert!(!status_parsed.tpm_available);
        assert_eq!(status_parsed.tpm_probe_state, "transient-error");
        assert_eq!(
            status_parsed.error_code.as_deref(),
            Some("seal-provider-unavailable")
        );

        let read = win32_cli::dispatch_seal_command_with_probe(
            SealSubcommand::Read,
            b"{}",
            &ctx,
            simulated_transient_probe,
        )
        .expect("seal-read");
        assert!(!read.exit_success);
        let read_parsed: SealReadResponse =
            serde_json::from_str(&read.stdout_json).expect("parse read");
        assert_eq!(read_parsed.status, "failed");
        assert!(read_parsed.key_base64.is_none());
        assert_eq!(
            read_parsed.error_code.as_deref(),
            Some("seal-provider-unavailable")
        );

        let mutate_req = br#"{"version":1,"lastGoodPermaban":[],"userPresence":"none"}"#;
        for cmd in [SealSubcommand::Write, SealSubcommand::Rotate] {
            let out = win32_cli::dispatch_seal_command_with_probe(
                cmd,
                mutate_req,
                &ctx,
                simulated_transient_probe,
            )
            .expect("seal mutate");
            assert!(!out.exit_success);
            let parsed: SealMutateResponse =
                serde_json::from_str(&out.stdout_json).expect("parse mutate");
            assert!(!parsed.ok);
            assert!(parsed.key_base64.is_none());
            assert_eq!(
                parsed.error_code.as_deref(),
                Some("seal-provider-unavailable")
            );
        }

        assert!(!ctx.seal_store_path().exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn seal_reset_family_rejects_unknown_fields_empty_stdin_and_confirm_flags() {
        assert!(parse_reset_family_request(br#"{"version":1}"#).is_ok());
        assert!(parse_reset_family_request(b"").is_err());
        assert!(parse_reset_family_request(b"{}").is_err());
        assert!(parse_reset_family_request(br#"{"version":2}"#).is_err());
        assert!(parse_reset_family_request(br#"{"version":1,"path":"C:\\evil"}"#).is_err());
        assert!(parse_reset_family_request(br#"{"version":1,"cngKeyName":"other"}"#).is_err());
        assert!(parse_reset_family_request(br#"{"version":1,"confirm":true}"#).is_err());
        assert!(parse_reset_family_request(br#"{"version":1,"force":true}"#).is_err());
    }

    struct StubCliResetOps {
        files_present: (bool, bool),
        post_sign_files_present: Option<(bool, bool)>,
        probe: crate::seal_store::ResetTpmProbe,
        sign_result: Result<bool, SealStoreError>,
        delete_result: Result<usize, (SealStoreError, usize)>,
        posture: KeyAclPosture,
        check_files_calls: usize,
        sign_called: bool,
        delete_called: bool,
        deleted_keys: Vec<String>,
    }

    impl SealResetOps for StubCliResetOps {
        fn verify_state_dir(&mut self) -> Result<(), SealStoreError> {
            Ok(())
        }
        fn check_files_present(&mut self) -> Result<(bool, bool), SealStoreError> {
            self.check_files_calls += 1;
            if self.check_files_calls >= 2 {
                if let Some(post) = self.post_sign_files_present {
                    return Ok(post);
                }
            }
            Ok(self.files_present)
        }
        fn probe_tpm_auth_keys(&mut self, _pinned_base: &str) -> crate::seal_store::ResetTpmProbe {
            self.probe.clone()
        }
        fn generate_challenge(&mut self) -> Result<[u8; 32], SealStoreError> {
            Ok([0x42u8; 32])
        }
        fn sign_challenge_with_auth_key(
            &mut self,
            _pinned_base: &str,
            _generation: u64,
            _challenge: &[u8; 32],
        ) -> Result<bool, SealStoreError> {
            self.sign_called = true;
            assert!(!self.delete_called, "sign must run before delete");
            self.sign_result.clone()
        }
        fn delete_exact_keys(
            &mut self,
            key_names: &[String],
        ) -> Result<usize, (SealStoreError, usize)> {
            assert!(self.sign_called, "delete must never run before sign");
            self.delete_called = true;
            self.deleted_keys = key_names.to_vec();
            self.delete_result.clone()
        }
        fn key_acl_posture(&self) -> KeyAclPosture {
            self.posture
        }
    }

    #[test]
    fn seal_reset_family_cli_enforces_delete_both_ui_consent_recheck_and_partial_failure() {
        use crate::seal_store::ResetTpmProbe;

        // 1. Store present -> seal-reset-not-required, exit_success = false, zero delete.
        let mut store_present_ops = StubCliResetOps {
            files_present: (true, false),
            post_sign_files_present: None,
            probe: ResetTpmProbe::Available(vec![(
                2,
                format!("{DEFAULT_CNG_KEY_BASE_NAME}.auth.g2"),
            )]),
            sign_result: Ok(true),
            delete_result: Ok(2),
            posture: KeyAclPosture::UnpackagedSameUser,
            check_files_calls: 0,
            sign_called: false,
            delete_called: false,
            deleted_keys: Vec::new(),
        };
        let out = dispatch_reset_family_with_ops(
            br#"{"version":1}"#,
            DEFAULT_CNG_KEY_BASE_NAME,
            &mut store_present_ops,
        )
        .expect("dispatch");
        assert!(!out.exit_success);
        let parsed: SealResetFamilyResponse =
            serde_json::from_str(&out.stdout_json).expect("parse");
        assert!(!parsed.ok);
        assert!(!parsed.ui_protected_key_signed);
        assert!(!parsed.partial_reset);
        assert_eq!(
            parsed.error_code.as_deref(),
            Some("seal-reset-not-required")
        );
        assert_eq!(parsed.deleted_key_count, 0);
        assert!(!store_present_ops.delete_called);

        // 2. ProviderUnavailable -> seal-provider-unavailable, exit_success = false, zero delete.
        let mut transient_ops = StubCliResetOps {
            files_present: (false, false),
            post_sign_files_present: None,
            probe: ResetTpmProbe::Unavailable,
            sign_result: Ok(true),
            delete_result: Ok(0),
            posture: KeyAclPosture::UnpackagedSameUser,
            check_files_calls: 0,
            sign_called: false,
            delete_called: false,
            deleted_keys: Vec::new(),
        };
        let out = dispatch_reset_family_with_ops(
            br#"{"version":1}"#,
            DEFAULT_CNG_KEY_BASE_NAME,
            &mut transient_ops,
        )
        .expect("dispatch");
        assert!(!out.exit_success);
        let parsed: SealResetFamilyResponse =
            serde_json::from_str(&out.stdout_json).expect("parse");
        assert_eq!(
            parsed.error_code.as_deref(),
            Some("seal-provider-unavailable")
        );
        assert!(!transient_ops.delete_called);

        // 3. Unprotected key or cancelled op -> seal-user-presence-required, zero delete.
        let mut cancelled_ops = StubCliResetOps {
            files_present: (false, false),
            post_sign_files_present: None,
            probe: ResetTpmProbe::Available(vec![(
                4,
                format!("{DEFAULT_CNG_KEY_BASE_NAME}.auth.g4"),
            )]),
            sign_result: Err(SealStoreError::UserPresenceRequired),
            delete_result: Ok(0),
            posture: KeyAclPosture::UnpackagedSameUser,
            check_files_calls: 0,
            sign_called: false,
            delete_called: false,
            deleted_keys: Vec::new(),
        };
        let out = dispatch_reset_family_with_ops(
            br#"{"version":1}"#,
            DEFAULT_CNG_KEY_BASE_NAME,
            &mut cancelled_ops,
        )
        .expect("dispatch");
        assert!(!out.exit_success);
        let parsed: SealResetFamilyResponse =
            serde_json::from_str(&out.stdout_json).expect("parse");
        assert!(!parsed.ui_protected_key_signed);
        assert_eq!(
            parsed.error_code.as_deref(),
            Some("seal-user-presence-required")
        );
        assert!(cancelled_ops.sign_called);
        assert!(!cancelled_ops.delete_called);

        // 4. Mirror recreated during signing -> aborts with seal-reset-not-required, zero delete.
        let mut recreated_ops = StubCliResetOps {
            files_present: (false, false),
            post_sign_files_present: Some((false, true)),
            probe: ResetTpmProbe::Available(vec![(
                4,
                format!("{DEFAULT_CNG_KEY_BASE_NAME}.auth.g4"),
            )]),
            sign_result: Ok(true),
            delete_result: Ok(2),
            posture: KeyAclPosture::UnpackagedSameUser,
            check_files_calls: 0,
            sign_called: false,
            delete_called: false,
            deleted_keys: Vec::new(),
        };
        let out = dispatch_reset_family_with_ops(
            br#"{"version":1}"#,
            DEFAULT_CNG_KEY_BASE_NAME,
            &mut recreated_ops,
        )
        .expect("dispatch");
        assert!(!out.exit_success);
        let parsed: SealResetFamilyResponse =
            serde_json::from_str(&out.stdout_json).expect("parse");
        assert_eq!(
            parsed.error_code.as_deref(),
            Some("seal-reset-not-required")
        );
        assert!(!recreated_ops.delete_called);

        // 5. Partial delete failure reports real deletedKeyCount + partialReset=true + seal-reset-partial.
        let mut partial_ops = StubCliResetOps {
            files_present: (false, false),
            post_sign_files_present: None,
            probe: ResetTpmProbe::Available(vec![
                (1, format!("{DEFAULT_CNG_KEY_BASE_NAME}.auth.g1")),
                (4, format!("{DEFAULT_CNG_KEY_BASE_NAME}.auth.g4")),
            ]),
            sign_result: Ok(true),
            delete_result: Err((SealStoreError::ProviderUnavailable, 2)),
            posture: KeyAclPosture::UnpackagedSameUser,
            check_files_calls: 0,
            sign_called: false,
            delete_called: false,
            deleted_keys: Vec::new(),
        };
        let out = dispatch_reset_family_with_ops(
            br#"{"version":1}"#,
            DEFAULT_CNG_KEY_BASE_NAME,
            &mut partial_ops,
        )
        .expect("dispatch");
        assert!(!out.exit_success);
        let parsed: SealResetFamilyResponse =
            serde_json::from_str(&out.stdout_json).expect("parse");
        assert!(!parsed.ok);
        assert!(parsed.partial_reset);
        assert!(parsed.ui_protected_key_signed);
        assert_eq!(parsed.deleted_key_count, 2);
        assert_eq!(parsed.error_code.as_deref(), Some("seal-reset-partial"));

        // 6. Exact delete-both + UI-protected key signature succeeds -> deletes exact probed keys
        //    in strict retry-convergent order (g1 -> wrap -> g4) and reports uiProtectedKeySigned=true.
        let mut ok_ops = StubCliResetOps {
            files_present: (false, false),
            post_sign_files_present: None,
            probe: ResetTpmProbe::Available(vec![
                (1, format!("{DEFAULT_CNG_KEY_BASE_NAME}.auth.g1")),
                (4, format!("{DEFAULT_CNG_KEY_BASE_NAME}.auth.g4")),
            ]),
            sign_result: Ok(true),
            delete_result: Ok(3),
            posture: KeyAclPosture::MsixPackageAcl,
            check_files_calls: 0,
            sign_called: false,
            delete_called: false,
            deleted_keys: Vec::new(),
        };
        let out = dispatch_reset_family_with_ops(
            br#"{"version":1}"#,
            DEFAULT_CNG_KEY_BASE_NAME,
            &mut ok_ops,
        )
        .expect("dispatch");
        assert!(out.exit_success);
        let parsed: SealResetFamilyResponse =
            serde_json::from_str(&out.stdout_json).expect("parse");
        assert!(parsed.ok);
        assert!(parsed.ui_protected_key_signed);
        assert!(!parsed.partial_reset);
        assert_eq!(parsed.command, "seal-reset-family");
        assert_eq!(parsed.deleted_key_count, 3);
        assert_eq!(parsed.challenged_generation, Some(4));
        assert_eq!(parsed.key_acl_posture, KeyAclPosture::MsixPackageAcl);
        assert!(parsed.error_code.is_none());
        assert!(ok_ops.sign_called && ok_ops.delete_called);
        assert_eq!(
            ok_ops.deleted_keys,
            vec![
                format!("{DEFAULT_CNG_KEY_BASE_NAME}.auth.g1"),
                format!("{DEFAULT_CNG_KEY_BASE_NAME}.wrap"),
                format!("{DEFAULT_CNG_KEY_BASE_NAME}.auth.g4"),
            ]
        );
    }
}
