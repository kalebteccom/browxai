//! Authenticated TPM/CNG seal HMAC key store for Windows (RFC 0028 sections 4.3
//! and 12.1; RFC 0025 section 2.3).
//!
//! Honest security boundary (RFC 0028 sections 4.3 and 12.1 item 4):
//! - This seal store defeats file-only attackers (such as allowed text editors or
//!   agents holding file-write tools modifying `daemon-settings.json` or
//!   `desktop-lists.sealkey`) and adds hardware/machine binding via
//!   `Microsoft Platform Crypto Provider` (TPM 2.0 CNG KSP).
//! - It does **NOT** stop same-user native code execution running outside an
//!   MSIX package-identity key ACL: on Windows without package-identity key ACLs
//!   (tracked for W3/MSIX alongside RFC 0025's macOS Keychain pre-seed residual),
//!   same-user native code can call CNG KSP APIs directly.
//!
//! Hardening controls enforced here:
//! - Base key family name is strictly pinned by the caller (`DEFAULT_CNG_KEY_BASE_NAME`
//!   in production); `envelope.cng_key_name` is validated against that pin and never
//!   trusted to select an alternate key family or bypass the monotonic counter.
//! - Signing public-key hash pinning: the SHA-256 digest of the active auth key's
//!   exported public key blob and the generation number are bound inside the
//!   `<base>.wrap` RSA-OAEP-SHA256 wrapped payload (`BXW2 || gen || pubhash || key`)
//!   (since `Microsoft Platform Crypto Provider` returns `NTE_NOT_SUPPORTED` for
//!   arbitrary custom persisted key properties), and verified in constant time
//!   alongside `NCryptVerifySignature` so replacing `<base>.auth.g<gen>` with a
//!   different key or transplanting a wrapped blob across generations fails closed.
//! - User-presence policy (`NCRYPT_UI_PROTECT_KEY_FLAG`) is applied to the auth
//!   key used on write/sign/rotate (the widening-edit path) so launch-time reads
//!   (`NCryptVerifySignature` + wrap-key decrypt) do not prompt on every start.
//!   When `UserPresencePolicy::BestEffort` cannot apply UI policy, the envelope
//!   records `UserPresencePolicy::None` honestly.
//! - Monotonic anti-replay generation: `compute_next_generation` advances to
//!   `max(tpm_max_generation, envelope_generation) + 1`, creates `<base>.auth.g<gen>`,
//!   and deletes superseded `<base>.auth.g<old>` keys from PCP. `NCryptEnumKeys`
//!   fails closed on any status other than exact `NTE_NO_MORE_ITEMS`.
//! - Separate permaban mirror (`permaban_mirror_path`): `lastGoodPermaban` is
//!   persisted independently under strict `D:P` NTFS ACL so mirrored bans remain
//!   enforced even when the main envelope fails `AuthenticationFailed`,
//!   `StaleGeneration`, or a crash window between key creation and file write.
//! - Anti-downgrade: on a TPM-capable host, reads refuse `dpapi-fallback`
//!   (`dpapi-downgrade-refused`) and writes never fall back to DPAPI on a CNG or
//!   transient TPM probe error.
//! - Length-prefixed canonical transcript (`browxai-seal-store-envelope-v2`)
//!   prevents newline ambiguity across variable fields and ban entries.
//! - Unwrapped key material is held in `ZeroizingKey`, volatile-zeroized on drop.

use std::path::{Path, PathBuf};

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine as _;
use serde::{Deserialize, Serialize};

use crate::pipe::validate_user_only_fs_sddl;
use crate::sha256::sha256_bytes;

/// Maximum byte size of `desktop-lists.sealkey` and its permaban mirror.
pub const MAX_SEAL_STORE_BYTES: usize = 64 * 1024;

/// Required HMAC seal key length in bytes (256 bits).
pub const SEAL_KEY_LEN_BYTES: usize = 32;

/// Current authenticated envelope schema version.
pub const SEAL_STORE_ENVELOPE_VERSION: u32 = 2;

/// Current permaban mirror schema version.
pub const PERMABAN_MIRROR_VERSION: u32 = 1;

/// Domain separator for canonical length-prefixed seal-store envelope signatures.
pub const SEAL_ENVELOPE_DOMAIN_SEPARATOR: &str = "browxai-seal-store-envelope-v2";

/// Prefix for canonical key check values (matches `daemon-settings-v2.json` and Swift).
pub const SEAL_KCV_PREFIX: &str = "browxai-desktop-seal-kcv-v1:";

/// Primary CNG KSP provider name on Windows (TPM-backed).
pub const CNG_TPM_PROVIDER_NAME: &str = "Microsoft Platform Crypto Provider";

/// Default CNG KSP base name (`<base>.wrap` + `<base>.auth.g<gen>`).
pub const DEFAULT_CNG_KEY_BASE_NAME: &str = "BrowxaiDesktopListsSealV2";

/// Magic header for the `<base>.wrap`-encrypted payload binding generation,
/// active signing public-key SHA-256 hash, and the 256-bit HMAC seal key:
/// `BXW2 (4) || generation_le (8) || auth_pubhash (32) || seal_key (32) = 76 bytes`.
pub const CNG_WRAPPED_PAYLOAD_MAGIC: &[u8; 4] = b"BXW2";
pub const CNG_WRAPPED_PAYLOAD_LEN: usize = 4 + 8 + 32 + SEAL_KEY_LEN_BYTES;

/// Encode the `<base>.wrap` plaintext payload binding `generation`, `auth_pubhash`,
/// and `seal_key` into a zeroizing buffer.
pub fn encode_cng_wrapped_payload(
    generation: u64,
    auth_pubhash: &[u8; 32],
    seal_key: &[u8],
) -> Result<ZeroizingKey, SealStoreError> {
    if generation == 0 || seal_key.len() != SEAL_KEY_LEN_BYTES {
        return Err(SealStoreError::CorruptRecord);
    }
    let mut buf = Vec::with_capacity(CNG_WRAPPED_PAYLOAD_LEN);
    buf.extend_from_slice(CNG_WRAPPED_PAYLOAD_MAGIC);
    buf.extend_from_slice(&generation.to_le_bytes());
    buf.extend_from_slice(auth_pubhash);
    buf.extend_from_slice(seal_key);
    Ok(ZeroizingKey::new(buf))
}

/// Decode and validate a decrypted `<base>.wrap` payload against `expected_generation`,
/// returning `(pinned_auth_pubhash, zeroizing_seal_key)`.
pub fn decode_cng_wrapped_payload(
    raw: &[u8],
    expected_generation: u64,
) -> Result<([u8; 32], ZeroizingKey), SealStoreError> {
    if raw.len() != CNG_WRAPPED_PAYLOAD_LEN || &raw[0..4] != CNG_WRAPPED_PAYLOAD_MAGIC {
        return Err(SealStoreError::AuthenticationFailed);
    }
    let mut gen_bytes = [0u8; 8];
    gen_bytes.copy_from_slice(&raw[4..12]);
    let wrapped_gen = u64::from_le_bytes(gen_bytes);
    if wrapped_gen == 0 || wrapped_gen != expected_generation {
        return Err(SealStoreError::AuthenticationFailed);
    }
    let mut pubhash = [0u8; 32];
    pubhash.copy_from_slice(&raw[12..44]);
    let seal_key = ZeroizingKey::new(raw[44..CNG_WRAPPED_PAYLOAD_LEN].to_vec());
    Ok((pubhash, seal_key))
}

/// Label recorded in effective diagnostics to distinguish TPM-backed CNG KSP
/// from the explicitly weaker per-user DPAPI fallback.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum SealKeyStrength {
    #[serde(rename = "cng-ksp")]
    CngKsp,
    #[serde(rename = "dpapi-fallback")]
    DpapiFallback,
}

impl SealKeyStrength {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::CngKsp => "cng-ksp",
            Self::DpapiFallback => "dpapi-fallback",
        }
    }
}

/// Signing algorithm recorded for CNG KSP envelope authentication.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum SealAuthAlgorithm {
    #[serde(rename = "ecdsa-p256")]
    EcdsaP256,
    #[serde(rename = "rsa-pkcs1-sha256")]
    RsaPkcs1Sha256,
}

impl SealAuthAlgorithm {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::EcdsaP256 => "ecdsa-p256",
            Self::RsaPkcs1Sha256 => "rsa-pkcs1-sha256",
        }
    }
}

/// User-presence policy applied to the CNG KSP signing key used at write/rotate time.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum UserPresencePolicy {
    /// Require CNG UI key-protection policy (`NCRYPT_UI_PROTECT_KEY_FLAG`) on signing key writes.
    #[serde(rename = "required")]
    Required,
    /// Attempt UI protection; if unsupported, honestly record `UserPresencePolicy::None`.
    #[serde(rename = "best-effort")]
    BestEffort,
    /// Non-interactive policy (no CNG UI protection flag set).
    #[serde(rename = "none")]
    None,
}

impl UserPresencePolicy {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Required => "required",
            Self::BestEffort => "best-effort",
            Self::None => "none",
        }
    }
}

/// Stable, value-free error codes returned when the seal key store fails closed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SealStoreError {
    UntrustedSealStore,
    PreSeededKeyStore,
    CorruptRecord,
    LockedOrUnreadable,
    ProviderUnavailable,
    AuthenticationFailed,
    DowngradeRefused,
    StaleGeneration,
    UserPresenceRequired,
}

impl SealStoreError {
    pub const fn code(&self) -> &'static str {
        match self {
            Self::UntrustedSealStore => "untrusted-seal-store",
            Self::PreSeededKeyStore => "pre-seeded-key-store",
            Self::CorruptRecord => "corrupt-seal-store",
            Self::LockedOrUnreadable => "locked-seal-store",
            Self::ProviderUnavailable => "seal-provider-unavailable",
            Self::AuthenticationFailed => "seal-envelope-unauthenticated",
            Self::DowngradeRefused => "dpapi-downgrade-refused",
            Self::StaleGeneration => "stale-seal-generation",
            Self::UserPresenceRequired => "seal-user-presence-required",
        }
    }
}

/// Sensitive key buffer that volatile-zeroizes its bytes on drop.
pub struct ZeroizingKey(Vec<u8>);

impl ZeroizingKey {
    pub fn new(bytes: Vec<u8>) -> Self {
        Self(bytes)
    }

    pub fn as_bytes(&self) -> &[u8] {
        &self.0
    }
}

impl Drop for ZeroizingKey {
    fn drop(&mut self) {
        zeroize_bytes(&mut self.0);
    }
}

/// Independent permaban mirror record stored beside `desktop-lists.sealkey` under
/// strict `D:P` NTFS ACL. Bans only narrow posture, so this mirror survives main
/// envelope `AuthenticationFailed`, `StaleGeneration`, or crash-window failures.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PermabanMirrorRecord {
    pub version: u32,
    pub last_good_permaban: Vec<String>,
}

/// On-disk envelope persisted in `%LOCALAPPDATA%\Browxai\desktop-lists.sealkey`.
/// The caller always pins `cng_base_name` externally and refuses any mismatch.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SealKeyStoreEnvelope {
    pub version: u32,
    pub wrapping_mode: SealKeyStrength,
    pub generation: u64,
    pub key_check_value: String,
    pub last_good_permaban: Vec<String>,
    pub wrapped_key_b64: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cng_key_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auth_key_algorithm: Option<SealAuthAlgorithm>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub envelope_signature_b64: Option<String>,
    pub user_presence_policy: UserPresencePolicy,
}

/// Outcome of reading the seal store together with its independent permaban mirror.
/// Even when `result` is `Err(AuthenticationFailed | StaleGeneration | ...)`,
/// `mirrored_permaban` carries every valid mirrored ban so bans are never dropped.
pub struct SealStoreReadWithMirror {
    pub result: Result<
        (
            SealKeyStoreEnvelope,
            ZeroizingKey,
            SealKeyStrength,
            Option<u64>,
        ),
        SealStoreError,
    >,
    pub mirrored_permaban: Vec<String>,
}

/// Outcome of evaluating a seal key store read against disk and TPM state.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SealStoreReadDecision {
    Active {
        strength: SealKeyStrength,
        generation: u64,
        last_good_permaban: Vec<String>,
        user_presence_policy: UserPresencePolicy,
    },
    PreSeededRefused {
        code: &'static str,
        must_rotate_key: bool,
        last_good_permaban: Vec<String>,
    },
}

/// Derive the sibling permaban mirror path for a seal store file.
pub fn permaban_mirror_path(seal_store_path: &Path) -> PathBuf {
    let file_name = seal_store_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("desktop-lists.sealkey");
    seal_store_path.with_file_name(format!("{file_name}.permaban-mirror.json"))
}

/// Compute the strictly monotonic next generation across both TPM-resident keys
/// and any existing envelope file: `max(tpm_max_generation, envelope_generation) + 1`.
/// Safely recovers from a crash window where `<base>.auth.g<N+1>` was created
/// before the envelope file was atomically replaced.
pub fn compute_next_generation(
    tpm_max_generation: Option<u64>,
    envelope_generation: Option<u64>,
) -> Result<u64, SealStoreError> {
    let floor = tpm_max_generation
        .unwrap_or(0)
        .max(envelope_generation.unwrap_or(0));
    floor.checked_add(1).ok_or(SealStoreError::CorruptRecord)
}

/// Choose the seal key strength strictly from hardware CNG KSP availability.
pub const fn select_seal_key_strength(cng_ksp_available: bool) -> SealKeyStrength {
    if cng_ksp_available {
        SealKeyStrength::CngKsp
    } else {
        SealKeyStrength::DpapiFallback
    }
}

/// Enforce the anti-downgrade write rule: a TPM-capable host MUST NEVER write a
/// `dpapi-fallback` envelope.
pub fn validate_write_policy(
    tpm_available: bool,
    chosen_strength: SealKeyStrength,
) -> Result<(), SealStoreError> {
    if tpm_available && chosen_strength == SealKeyStrength::DpapiFallback {
        return Err(SealStoreError::DowngradeRefused);
    }
    if !tpm_available && chosen_strength == SealKeyStrength::CngKsp {
        return Err(SealStoreError::ProviderUnavailable);
    }
    Ok(())
}

/// Validate the SDDL and reparse-point check of the seal store path before any read or write.
pub fn validate_seal_store_acl(
    sddl: &str,
    expected_sid: &str,
    has_reparse_point: bool,
) -> Result<(), SealStoreError> {
    if has_reparse_point {
        return Err(SealStoreError::UntrustedSealStore);
    }
    validate_user_only_fs_sddl(sddl, expected_sid).map_err(|_| SealStoreError::UntrustedSealStore)
}

/// Compute the canonical Base64 `keyCheckValue`:
/// `Base64(SHA-256("browxai-desktop-seal-kcv-v1:" || key))`.
pub fn compute_key_check_value(key_bytes: &[u8]) -> Result<String, SealStoreError> {
    if key_bytes.len() != SEAL_KEY_LEN_BYTES {
        return Err(SealStoreError::CorruptRecord);
    }
    let mut preimage = Vec::with_capacity(SEAL_KCV_PREFIX.len() + SEAL_KEY_LEN_BYTES);
    preimage.extend_from_slice(SEAL_KCV_PREFIX.as_bytes());
    preimage.extend_from_slice(key_bytes);
    let digest = sha256_bytes(&preimage);
    zeroize_bytes(&mut preimage);
    Ok(BASE64.encode(digest))
}

/// Constant-time equality over equal-length byte slices.
pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// Verify an unwrapped 256-bit key against its persisted canonical Base64 `keyCheckValue`.
pub fn verify_key_check_value(
    key_bytes: &[u8],
    expected_kcv_b64: &str,
) -> Result<(), SealStoreError> {
    let expected_raw = BASE64
        .decode(expected_kcv_b64.as_bytes())
        .map_err(|_| SealStoreError::CorruptRecord)?;
    if expected_raw.len() != 32 || BASE64.encode(&expected_raw) != expected_kcv_b64 {
        return Err(SealStoreError::CorruptRecord);
    }
    let actual_b64 = compute_key_check_value(key_bytes)?;
    let actual_raw = BASE64
        .decode(actual_b64.as_bytes())
        .map_err(|_| SealStoreError::CorruptRecord)?;
    if constant_time_eq(&actual_raw, &expected_raw) {
        Ok(())
    } else {
        Err(SealStoreError::CorruptRecord)
    }
}

fn push_length_prefixed(out: &mut String, label: &str, value: &str) {
    out.push_str(&format!("{label}:{}:{value}\n", value.len()));
}

/// Canonical domain-separated, length-prefixed transcript signed by the TPM-backed
/// auth key `<pinned_base>.auth.g<generation>`. Every variable field (`cngKey`,
/// `kcv`, `wrapped`, and each `ban` entry) is prefixed by its exact UTF-8 byte
/// length so embedded newlines or delimiters can never cause transcript collisions.
pub fn canonical_seal_envelope_transcript(
    envelope: &SealKeyStoreEnvelope,
    pinned_cng_base_name: Option<&str>,
) -> Vec<u8> {
    let mut out = String::new();
    out.push_str(SEAL_ENVELOPE_DOMAIN_SEPARATOR);
    out.push('\n');
    out.push_str(&format!("version:{}\n", envelope.version));
    out.push_str(&format!("mode:{}\n", envelope.wrapping_mode.as_str()));
    let cng_key = pinned_cng_base_name
        .or(envelope.cng_key_name.as_deref())
        .unwrap_or("");
    push_length_prefixed(&mut out, "cngKey", cng_key);
    out.push_str(&format!(
        "authAlg:{}\n",
        envelope
            .auth_key_algorithm
            .map(SealAuthAlgorithm::as_str)
            .unwrap_or("none")
    ));
    out.push_str(&format!(
        "userPresence:{}\n",
        envelope.user_presence_policy.as_str()
    ));
    out.push_str(&format!("gen:{}\n", envelope.generation));
    push_length_prefixed(&mut out, "kcv", &envelope.key_check_value);
    push_length_prefixed(&mut out, "wrapped", &envelope.wrapped_key_b64);
    out.push_str(&format!("banCount:{}\n", envelope.last_good_permaban.len()));
    for ban in &envelope.last_good_permaban {
        push_length_prefixed(&mut out, "ban", ban);
    }
    out.into_bytes()
}

/// Derive the CNG wrapping key name for a pinned base key identifier.
pub fn cng_wrap_key_name(base_name: &str) -> String {
    format!("{base_name}.wrap")
}

/// Derive the generation-bound CNG signing key name for anti-replay enforcement.
pub fn cng_auth_key_name(base_name: &str, generation: u64) -> String {
    format!("{base_name}.auth.g{generation}")
}

/// Parse the monotonic generation number from a CNG auth key name matching
/// `<base_name>.auth.g<N>`.
pub fn parse_cng_auth_key_generation(base_name: &str, key_name: &str) -> Option<u64> {
    let prefix = format!("{base_name}.auth.g");
    let rest = key_name.strip_prefix(&prefix)?;
    if rest.is_empty() || !rest.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let gen = rest.parse::<u64>().ok()?;
    (gen >= 1).then_some(gen)
}

/// Order-preserving, case-insensitive union of two permaban lists.
pub fn union_permabans(primary: &[String], secondary: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for item in primary.iter().chain(secondary.iter()) {
        if seen.insert(item.to_ascii_lowercase()) {
            out.push(item.clone());
        }
    }
    out
}

/// Evaluate a parsed seal store envelope against cryptographic verification
/// outcomes, TPM availability, TPM-bound active generation, and whether a sealed
/// settings file exists on disk (RFC 0025 section 2.3 pre-seed rejection).
pub fn evaluate_seal_store_read(
    envelope: &SealKeyStoreEnvelope,
    unwrapped_key: &ZeroizingKey,
    actual_strength: SealKeyStrength,
    tpm_available: bool,
    tpm_active_generation: Option<u64>,
    signature_verified: bool,
    sealed_settings_file_exists: bool,
) -> Result<SealStoreReadDecision, SealStoreError> {
    if envelope.version != SEAL_STORE_ENVELOPE_VERSION {
        return Err(SealStoreError::CorruptRecord);
    }
    if envelope.wrapping_mode != actual_strength {
        return Err(SealStoreError::CorruptRecord);
    }
    if envelope.generation == 0 {
        return Err(SealStoreError::CorruptRecord);
    }
    // Anti-downgrade: never accept a DPAPI fallback envelope on a TPM-capable host.
    if tpm_available && actual_strength == SealKeyStrength::DpapiFallback {
        return Err(SealStoreError::DowngradeRefused);
    }
    // Authenticated binding: CNG KSP envelopes MUST carry a verified TPM signature.
    if actual_strength == SealKeyStrength::CngKsp && !signature_verified {
        return Err(SealStoreError::AuthenticationFailed);
    }
    // Anti-replay: reject any envelope whose generation trails the TPM's active key generation.
    if let Some(active_gen) = tpm_active_generation {
        if envelope.generation < active_gen {
            return Err(SealStoreError::StaleGeneration);
        }
    }
    verify_key_check_value(unwrapped_key.as_bytes(), &envelope.key_check_value)?;
    if envelope.generation > 0 && !sealed_settings_file_exists {
        return Ok(SealStoreReadDecision::PreSeededRefused {
            code: SealStoreError::PreSeededKeyStore.code(),
            must_rotate_key: true,
            last_good_permaban: envelope.last_good_permaban.clone(),
        });
    }
    Ok(SealStoreReadDecision::Active {
        strength: actual_strength,
        generation: envelope.generation,
        last_good_permaban: envelope.last_good_permaban.clone(),
        user_presence_policy: envelope.user_presence_policy,
    })
}

/// Best-effort volatile zeroization of sensitive key material.
pub fn zeroize_bytes(buf: &mut [u8]) {
    for byte in buf.iter_mut() {
        // SAFETY: `byte` is a valid mutable pointer to an initialized u8.
        unsafe { std::ptr::write_volatile(byte, 0) };
    }
    std::sync::atomic::compiler_fence(std::sync::atomic::Ordering::SeqCst);
}

#[cfg(windows)]
pub mod win32_seal {
    use std::ffi::c_void;
    use std::fs;
    use std::path::Path;
    use std::ptr;

    use base64::engine::general_purpose::STANDARD as BASE64;
    use base64::Engine as _;
    use windows::core::{HRESULT, PCWSTR};
    use windows::Win32::Foundation::{
        LocalFree, ERROR_NOT_FOUND, HLOCAL, NTE_BAD_PROVIDER, NTE_DEVICE_NOT_FOUND,
        NTE_DEVICE_NOT_READY, NTE_NOT_FOUND, NTE_NO_MORE_ITEMS, TPM_E_PCP_DEVICE_NOT_READY,
    };
    use windows::Win32::Security::Cryptography::{
        BCryptGenRandom, CryptProtectData, CryptUnprotectData, NCryptCreatePersistedKey,
        NCryptDecrypt, NCryptDeleteKey, NCryptEncrypt, NCryptEnumKeys, NCryptExportKey,
        NCryptFinalizeKey, NCryptFreeBuffer, NCryptFreeObject, NCryptKeyName, NCryptOpenKey,
        NCryptOpenStorageProvider, NCryptSetProperty, NCryptSignHash, NCryptVerifySignature,
        BCRYPT_ECCPUBLIC_BLOB, BCRYPT_ECDSA_P256_ALGORITHM, BCRYPT_OAEP_PADDING_INFO,
        BCRYPT_PKCS1_PADDING_INFO, BCRYPT_RSAPUBLIC_BLOB, BCRYPT_RSA_ALGORITHM,
        BCRYPT_SHA256_ALGORITHM, BCRYPT_USE_SYSTEM_PREFERRED_RNG, CERT_KEY_SPEC,
        CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB, NCRYPT_ALLOW_DECRYPT_FLAG,
        NCRYPT_ALLOW_SIGNING_FLAG, NCRYPT_EXPORT_POLICY_PROPERTY, NCRYPT_FLAGS, NCRYPT_KEY_HANDLE,
        NCRYPT_KEY_USAGE_PROPERTY, NCRYPT_LENGTH_PROPERTY, NCRYPT_PAD_OAEP_FLAG,
        NCRYPT_PAD_PKCS1_FLAG, NCRYPT_PROV_HANDLE, NCRYPT_SILENT_FLAG, NCRYPT_UI_POLICY,
        NCRYPT_UI_POLICY_PROPERTY, NCRYPT_UI_PROTECT_KEY_FLAG,
    };

    use crate::endpoint::win32_fs::{
        verify_path_no_reparse_and_owner_sddl, write_private_file_atomic,
    };
    use crate::pipe::server::to_wide_nul;
    use crate::sha256::sha256_bytes;

    use super::{
        canonical_seal_envelope_transcript, cng_auth_key_name, cng_wrap_key_name,
        compute_key_check_value, compute_next_generation, constant_time_eq,
        decode_cng_wrapped_payload, encode_cng_wrapped_payload, parse_cng_auth_key_generation,
        permaban_mirror_path, union_permabans, validate_write_policy, zeroize_bytes,
        PermabanMirrorRecord, SealAuthAlgorithm, SealKeyStoreEnvelope, SealKeyStrength,
        SealStoreError, SealStoreReadWithMirror, UserPresencePolicy, ZeroizingKey,
        CNG_TPM_PROVIDER_NAME, MAX_SEAL_STORE_BYTES, PERMABAN_MIRROR_VERSION, SEAL_KEY_LEN_BYTES,
        SEAL_STORE_ENVELOPE_VERSION,
    };

    /// Distinguished outcome of probing the hardware TPM CNG provider so writes
    /// only fall back to DPAPI when TPM hardware is genuinely absent, NEVER on a
    /// transient provider or permission error.
    pub enum TpmProbeResult {
        Available(ProvGuard),
        Absent,
        TransientError,
    }

    pub struct ProvGuard(NCRYPT_PROV_HANDLE);
    impl Drop for ProvGuard {
        fn drop(&mut self) {
            if !self.0.is_invalid() {
                // SAFETY: `self.0` was opened by NCryptOpenStorageProvider.
                let _ = unsafe { NCryptFreeObject(self.0.into()) };
            }
        }
    }

    struct KeyGuard(NCRYPT_KEY_HANDLE);
    impl Drop for KeyGuard {
        fn drop(&mut self) {
            if !self.0.is_invalid() {
                // SAFETY: `self.0` was opened or created by NCrypt*.
                let _ = unsafe { NCryptFreeObject(self.0.into()) };
            }
        }
    }

    fn is_tpm_genuinely_absent(hr: HRESULT) -> bool {
        hr == NTE_DEVICE_NOT_FOUND
            || hr == NTE_DEVICE_NOT_READY
            || hr == NTE_BAD_PROVIDER
            || hr == NTE_NOT_FOUND
            || hr == TPM_E_PCP_DEVICE_NOT_READY
            || hr == ERROR_NOT_FOUND.to_hresult()
    }

    /// Probe the hardware TPM CNG Key Storage Provider, separating genuine absence
    /// from transient/unexpected errors so writes fail closed on probe failure.
    pub fn probe_tpm_provider() -> TpmProbeResult {
        let name = to_wide_nul(CNG_TPM_PROVIDER_NAME);
        let mut handle = NCRYPT_PROV_HANDLE::default();
        // SAFETY: `name` is NUL-terminated UTF-16; `handle` is owned by ProvGuard.
        match unsafe { NCryptOpenStorageProvider(&mut handle, PCWSTR(name.as_ptr()), 0) } {
            Ok(()) => TpmProbeResult::Available(ProvGuard(handle)),
            Err(err) if is_tpm_genuinely_absent(err.code()) => TpmProbeResult::Absent,
            Err(_) => TpmProbeResult::TransientError,
        }
    }

    fn open_tpm_provider() -> Result<ProvGuard, SealStoreError> {
        match probe_tpm_provider() {
            TpmProbeResult::Available(prov) => Ok(prov),
            TpmProbeResult::Absent | TpmProbeResult::TransientError => {
                Err(SealStoreError::ProviderUnavailable)
            }
        }
    }

    /// True when the hardware TPM CNG Key Storage Provider opens cleanly.
    pub fn probe_tpm_provider_available() -> bool {
        matches!(probe_tpm_provider(), TpmProbeResult::Available(_))
    }

    /// Generate `SEAL_KEY_LEN_BYTES` cryptographically random bytes via `BCryptGenRandom`.
    pub fn generate_seal_key_bytes() -> Result<ZeroizingKey, SealStoreError> {
        let mut buf = vec![0u8; SEAL_KEY_LEN_BYTES];
        // SAFETY: `buf` is valid writable memory.
        unsafe { BCryptGenRandom(None, &mut buf, BCRYPT_USE_SYSTEM_PREFERRED_RNG) }
            .ok()
            .map_err(|_| SealStoreError::ProviderUnavailable)?;
        Ok(ZeroizingKey::new(buf))
    }

    fn set_non_exportable(key: NCRYPT_KEY_HANDLE) -> Result<(), SealStoreError> {
        let policy: u32 = 0;
        // SAFETY: setting export policy to 0 marks the key strictly non-exportable.
        unsafe {
            NCryptSetProperty(
                key.into(),
                NCRYPT_EXPORT_POLICY_PROPERTY,
                &policy.to_ne_bytes(),
                NCRYPT_FLAGS(0),
            )
        }
        .map_err(|_| SealStoreError::ProviderUnavailable)
    }

    fn set_key_usage(key: NCRYPT_KEY_HANDLE, usage: u32) -> Result<(), SealStoreError> {
        // SAFETY: sets key usage property prior to finalization; failures abort key creation.
        unsafe {
            NCryptSetProperty(
                key.into(),
                NCRYPT_KEY_USAGE_PROPERTY,
                &usage.to_ne_bytes(),
                NCRYPT_FLAGS(0),
            )
        }
        .map_err(|_| SealStoreError::ProviderUnavailable)
    }

    /// Apply CNG UI user-presence policy on the signing key (write/rotate path).
    /// Returns the HONEST effective policy actually applied: when `BestEffort`
    /// cannot apply UI protection, returns `Ok(UserPresencePolicy::None)`.
    fn apply_user_presence_policy(
        key: NCRYPT_KEY_HANDLE,
        policy: UserPresencePolicy,
    ) -> Result<UserPresencePolicy, SealStoreError> {
        match policy {
            UserPresencePolicy::None => Ok(UserPresencePolicy::None),
            UserPresencePolicy::Required | UserPresencePolicy::BestEffort => {
                let title = to_wide_nul("Browxai Settings Seal");
                let desc = to_wide_nul("Authorize updating Browxai desktop permission seal.");
                let ui = NCRYPT_UI_POLICY {
                    dwVersion: 1,
                    dwFlags: NCRYPT_UI_PROTECT_KEY_FLAG,
                    pszCreationTitle: PCWSTR(title.as_ptr()),
                    pszFriendlyName: PCWSTR(title.as_ptr()),
                    pszDescription: PCWSTR(desc.as_ptr()),
                };
                // SAFETY: `ui` is a properly aligned NCRYPT_UI_POLICY whose pointers
                // remain valid for the duration of NCryptSetProperty.
                let bytes = unsafe {
                    std::slice::from_raw_parts(
                        (&ui as *const NCRYPT_UI_POLICY).cast::<u8>(),
                        std::mem::size_of::<NCRYPT_UI_POLICY>(),
                    )
                };
                let res = unsafe {
                    NCryptSetProperty(
                        key.into(),
                        NCRYPT_UI_POLICY_PROPERTY,
                        bytes,
                        NCRYPT_FLAGS(0),
                    )
                };
                match (res, policy) {
                    (Ok(()), _) => Ok(UserPresencePolicy::Required),
                    (Err(_), UserPresencePolicy::BestEffort) => Ok(UserPresencePolicy::None),
                    (Err(_), UserPresencePolicy::Required) => {
                        Err(SealStoreError::UserPresenceRequired)
                    }
                    (Err(_), UserPresencePolicy::None) => Ok(UserPresencePolicy::None),
                }
            }
        }
    }

    fn export_public_key_sha256(
        key: NCRYPT_KEY_HANDLE,
        alg: SealAuthAlgorithm,
    ) -> Result<[u8; 32], SealStoreError> {
        let blob_type = match alg {
            SealAuthAlgorithm::EcdsaP256 => BCRYPT_ECCPUBLIC_BLOB,
            SealAuthAlgorithm::RsaPkcs1Sha256 => BCRYPT_RSAPUBLIC_BLOB,
        };
        let mut needed: u32 = 0;
        // SAFETY: queries public key blob size (public material only).
        unsafe {
            NCryptExportKey(
                key,
                None,
                blob_type,
                None,
                None,
                &mut needed,
                NCRYPT_FLAGS(0),
            )
        }
        .map_err(|_| SealStoreError::AuthenticationFailed)?;
        if needed == 0 || needed > 16 * 1024 {
            return Err(SealStoreError::AuthenticationFailed);
        }
        let mut blob = vec![0u8; needed as usize];
        // SAFETY: writes exported public key blob into `blob`.
        unsafe {
            NCryptExportKey(
                key,
                None,
                blob_type,
                None,
                Some(&mut blob),
                &mut needed,
                NCRYPT_FLAGS(0),
            )
        }
        .map_err(|_| SealStoreError::AuthenticationFailed)?;
        blob.truncate(needed as usize);
        Ok(sha256_bytes(&blob))
    }

    fn open_or_create_tpm_wrap_key(
        prov: &ProvGuard,
        wrap_name: &str,
    ) -> Result<KeyGuard, SealStoreError> {
        let key_wide = to_wide_nul(wrap_name);
        let mut key = NCRYPT_KEY_HANDLE::default();
        // SAFETY: attempts to open existing persisted wrapping key.
        let opened = unsafe {
            NCryptOpenKey(
                prov.0,
                &mut key,
                PCWSTR(key_wide.as_ptr()),
                CERT_KEY_SPEC(0),
                NCRYPT_SILENT_FLAG,
            )
        };
        if opened.is_ok() {
            return Ok(KeyGuard(key));
        }

        // SAFETY: creates a new non-exportable RSA-2048 OAEP wrapping key in TPM PCP.
        unsafe {
            NCryptCreatePersistedKey(
                prov.0,
                &mut key,
                BCRYPT_RSA_ALGORITHM,
                PCWSTR(key_wide.as_ptr()),
                CERT_KEY_SPEC(0),
                NCRYPT_FLAGS(0),
            )
        }
        .map_err(|_| SealStoreError::ProviderUnavailable)?;
        let guard = KeyGuard(key);

        let key_bits: u32 = 2048;
        // SAFETY: sets RSA modulus bit length to 2048.
        unsafe {
            NCryptSetProperty(
                guard.0.into(),
                NCRYPT_LENGTH_PROPERTY,
                &key_bits.to_ne_bytes(),
                NCRYPT_FLAGS(0),
            )
        }
        .map_err(|_| SealStoreError::ProviderUnavailable)?;

        // Propagate key usage and non-exportable errors; fail creation if either fails.
        set_key_usage(guard.0, NCRYPT_ALLOW_DECRYPT_FLAG)?;
        set_non_exportable(guard.0)?;

        // SAFETY: finalizes the TPM-resident wrapping key.
        unsafe { NCryptFinalizeKey(guard.0, NCRYPT_FLAGS(0)) }
            .map_err(|_| SealStoreError::ProviderUnavailable)?;
        Ok(guard)
    }

    fn create_tpm_auth_key(
        prov: &ProvGuard,
        auth_name: &str,
        user_presence: UserPresencePolicy,
    ) -> Result<(KeyGuard, SealAuthAlgorithm, UserPresencePolicy), SealStoreError> {
        let key_wide = to_wide_nul(auth_name);

        // Prefer fast TPM-native ECDSA-P256 signing key inside PCP.
        let mut ecdsa_key = NCRYPT_KEY_HANDLE::default();
        // SAFETY: creates a non-exportable ECDSA-P256 signing key inside TPM PCP.
        let ecdsa_created = unsafe {
            NCryptCreatePersistedKey(
                prov.0,
                &mut ecdsa_key,
                BCRYPT_ECDSA_P256_ALGORITHM,
                PCWSTR(key_wide.as_ptr()),
                CERT_KEY_SPEC(0),
                NCRYPT_FLAGS(0),
            )
        };
        if ecdsa_created.is_ok() {
            let guard = KeyGuard(ecdsa_key);
            set_key_usage(guard.0, NCRYPT_ALLOW_SIGNING_FLAG)?;
            set_non_exportable(guard.0)?;
            let effective_up = apply_user_presence_policy(guard.0, user_presence)?;
            let finalize_flags = if effective_up == UserPresencePolicy::Required {
                NCRYPT_FLAGS(0)
            } else {
                NCRYPT_SILENT_FLAG
            };
            // SAFETY: finalizes TPM-resident ECDSA-P256 signing key.
            if unsafe { NCryptFinalizeKey(guard.0, finalize_flags) }.is_ok() {
                return Ok((guard, SealAuthAlgorithm::EcdsaP256, effective_up));
            }
        }

        // Fallback inside the same hardware TPM PCP: RSA-2048 signing key.
        let mut rsa_key = NCRYPT_KEY_HANDLE::default();
        // SAFETY: creates a non-exportable RSA-2048 signing key inside TPM PCP.
        unsafe {
            NCryptCreatePersistedKey(
                prov.0,
                &mut rsa_key,
                BCRYPT_RSA_ALGORITHM,
                PCWSTR(key_wide.as_ptr()),
                CERT_KEY_SPEC(0),
                NCRYPT_FLAGS(0),
            )
        }
        .map_err(|_| SealStoreError::ProviderUnavailable)?;
        let guard = KeyGuard(rsa_key);

        let key_bits: u32 = 2048;
        // SAFETY: sets RSA modulus bit length to 2048.
        unsafe {
            NCryptSetProperty(
                guard.0.into(),
                NCRYPT_LENGTH_PROPERTY,
                &key_bits.to_ne_bytes(),
                NCRYPT_FLAGS(0),
            )
        }
        .map_err(|_| SealStoreError::ProviderUnavailable)?;
        set_key_usage(guard.0, NCRYPT_ALLOW_SIGNING_FLAG)?;
        set_non_exportable(guard.0)?;
        let effective_up = apply_user_presence_policy(guard.0, user_presence)?;
        let finalize_flags = if effective_up == UserPresencePolicy::Required {
            NCRYPT_FLAGS(0)
        } else {
            NCRYPT_SILENT_FLAG
        };
        // SAFETY: finalizes TPM-resident RSA-2048 signing key.
        unsafe { NCryptFinalizeKey(guard.0, finalize_flags) }
            .map_err(|_| SealStoreError::ProviderUnavailable)?;
        Ok((guard, SealAuthAlgorithm::RsaPkcs1Sha256, effective_up))
    }

    fn sign_digest_with_tpm_key(
        key: NCRYPT_KEY_HANDLE,
        alg: SealAuthAlgorithm,
        digest: &[u8; 32],
        effective_user_presence: UserPresencePolicy,
    ) -> Result<Vec<u8>, SealStoreError> {
        let base_flags = if effective_user_presence == UserPresencePolicy::Required {
            NCRYPT_FLAGS(0)
        } else {
            NCRYPT_SILENT_FLAG
        };
        let mut sig_len: u32 = 0;
        let pkcs1 = BCRYPT_PKCS1_PADDING_INFO {
            pszAlgId: BCRYPT_SHA256_ALGORITHM,
        };
        let (pad_ptr, flags) = match alg {
            SealAuthAlgorithm::EcdsaP256 => (None, base_flags),
            SealAuthAlgorithm::RsaPkcs1Sha256 => (
                Some((&pkcs1 as *const BCRYPT_PKCS1_PADDING_INFO).cast::<c_void>()),
                NCRYPT_FLAGS(base_flags.0 | NCRYPT_PAD_PKCS1_FLAG.0),
            ),
        };
        // SAFETY: queries required signature buffer size.
        unsafe { NCryptSignHash(key, pad_ptr, digest, None, &mut sig_len, flags) }
            .map_err(|_| SealStoreError::AuthenticationFailed)?;
        let mut sig = vec![0u8; sig_len as usize];
        // SAFETY: produces signature into `sig`.
        unsafe { NCryptSignHash(key, pad_ptr, digest, Some(&mut sig), &mut sig_len, flags) }
            .map_err(|_| SealStoreError::AuthenticationFailed)?;
        sig.truncate(sig_len as usize);
        Ok(sig)
    }

    fn verify_digest_with_pinned_tpm_key(
        prov: &ProvGuard,
        pinned_base_name: &str,
        generation: u64,
        alg: SealAuthAlgorithm,
        pinned_pubhash: &[u8; 32],
        digest: &[u8; 32],
        signature: &[u8],
    ) -> Result<(), SealStoreError> {
        let auth_name = cng_auth_key_name(pinned_base_name, generation);
        let key_wide = to_wide_nul(&auth_name);
        let mut key = NCRYPT_KEY_HANDLE::default();
        // SAFETY: opens existing TPM-resident auth key by generation-bound name.
        unsafe {
            NCryptOpenKey(
                prov.0,
                &mut key,
                PCWSTR(key_wide.as_ptr()),
                CERT_KEY_SPEC(0),
                NCRYPT_SILENT_FLAG,
            )
        }
        .map_err(|_| SealStoreError::AuthenticationFailed)?;
        let guard = KeyGuard(key);

        // Verify the signing key's public key hash matches the pin bound inside `<base>.wrap`.
        let actual_pubhash = export_public_key_sha256(guard.0, alg)?;
        if !constant_time_eq(&actual_pubhash, pinned_pubhash) {
            return Err(SealStoreError::AuthenticationFailed);
        }

        let pkcs1 = BCRYPT_PKCS1_PADDING_INFO {
            pszAlgId: BCRYPT_SHA256_ALGORITHM,
        };
        let (pad_ptr, flags) = match alg {
            SealAuthAlgorithm::EcdsaP256 => (None, NCRYPT_FLAGS(0)),
            SealAuthAlgorithm::RsaPkcs1Sha256 => (
                Some((&pkcs1 as *const BCRYPT_PKCS1_PADDING_INFO).cast::<c_void>()),
                NCRYPT_PAD_PKCS1_FLAG,
            ),
        };
        // SAFETY: verifies signature using the pinned TPM-held auth key.
        unsafe { NCryptVerifySignature(guard.0, pad_ptr, digest, signature, flags) }
            .map_err(|_| SealStoreError::AuthenticationFailed)
    }

    /// Enumerate all TPM-resident auth keys matching `<base_name>.auth.g<N>`
    /// and return their `(generation, key_name)` pairs sorted ascending.
    /// Fails closed on ANY error other than exact `NTE_NO_MORE_ITEMS` or cap overflow.
    pub fn enumerate_tpm_auth_generations(
        base_name: &str,
    ) -> Result<Vec<(u64, String)>, SealStoreError> {
        let prov = open_tpm_provider()?;
        enumerate_tpm_auth_generations_in_prov(&prov, base_name)
    }

    fn enumerate_tpm_auth_generations_in_prov(
        prov: &ProvGuard,
        base_name: &str,
    ) -> Result<Vec<(u64, String)>, SealStoreError> {
        struct EnumStateGuard(*mut c_void);
        impl Drop for EnumStateGuard {
            fn drop(&mut self) {
                if !self.0.is_null() {
                    // SAFETY: `self.0` was allocated by `NCryptEnumKeys`.
                    unsafe {
                        let _ = NCryptFreeBuffer(self.0);
                    }
                }
            }
        }

        let mut state_guard = EnumStateGuard(ptr::null_mut());
        let mut results: Vec<(u64, String)> = Vec::new();
        let mut reached_end = false;

        // Bound enumeration to prevent unbounded loops; exceeding cap without
        // NTE_NO_MORE_ITEMS fails closed.
        for _ in 0..4096 {
            let mut key_name_ptr: *mut NCryptKeyName = ptr::null_mut();
            // SAFETY: `NCryptEnumKeys` allocates `key_name_ptr` and updates `state_guard.0`.
            let res = unsafe {
                NCryptEnumKeys(
                    prov.0,
                    PCWSTR::null(),
                    &mut key_name_ptr,
                    &mut state_guard.0,
                    NCRYPT_SILENT_FLAG,
                )
            };
            match res {
                Ok(()) => {
                    if key_name_ptr.is_null() {
                        return Err(SealStoreError::LockedOrUnreadable);
                    }
                    // SAFETY: `key_name_ptr` is valid until freed with `NCryptFreeBuffer`.
                    let name_opt = unsafe {
                        let psz = (*key_name_ptr).pszName;
                        if psz.is_null() {
                            None
                        } else {
                            psz.to_string().ok()
                        }
                    };
                    // SAFETY: `key_name_ptr` was allocated by `NCryptEnumKeys`.
                    unsafe {
                        let _ = NCryptFreeBuffer(key_name_ptr.cast::<c_void>());
                    }
                    if let Some(name) = name_opt {
                        if let Some(gen) = parse_cng_auth_key_generation(base_name, &name) {
                            results.push((gen, name));
                        }
                    }
                }
                Err(err) if err.code() == NTE_NO_MORE_ITEMS => {
                    reached_end = true;
                    break;
                }
                Err(_) => {
                    // Fail closed on any unexpected NCryptEnumKeys error (never treat as empty).
                    return Err(SealStoreError::LockedOrUnreadable);
                }
            }
        }
        if !reached_end {
            return Err(SealStoreError::LockedOrUnreadable);
        }
        results.sort_by_key(|(g, _)| *g);
        Ok(results)
    }

    /// Create an orphaned next-generation auth key in TPM PCP (test helper for
    /// crash-window simulation where `<base>.auth.g<N+1>` exists before the
    /// envelope file is written).
    pub fn create_tpm_auth_key_for_crash_window_test(
        pinned_base_name: &str,
        generation: u64,
    ) -> Result<(), SealStoreError> {
        let prov = open_tpm_provider()?;
        let auth_name = cng_auth_key_name(pinned_base_name, generation);
        let _ = create_tpm_auth_key(&prov, &auth_name, UserPresencePolicy::None)?;
        Ok(())
    }

    fn delete_tpm_key_in_prov(prov: &ProvGuard, key_name: &str) {
        let key_wide = to_wide_nul(key_name);
        let mut key = NCRYPT_KEY_HANDLE::default();
        // SAFETY: opens existing key to delete it from TPM PCP.
        if unsafe {
            NCryptOpenKey(
                prov.0,
                &mut key,
                PCWSTR(key_wide.as_ptr()),
                CERT_KEY_SPEC(0),
                NCRYPT_SILENT_FLAG,
            )
        }
        .is_ok()
        {
            // SAFETY: NCryptDeleteKey deletes and frees the handle on success.
            if unsafe { NCryptDeleteKey(key, 0) }.is_err() {
                let _ = unsafe { NCryptFreeObject(key.into()) };
            }
        }
    }

    /// Wrap `plaintext` using the TPM-backed RSA-2048 OAEP-SHA256 key `<base>.wrap`.
    pub fn cng_ksp_wrap_key(base_name: &str, plaintext: &[u8]) -> Result<Vec<u8>, SealStoreError> {
        let prov = open_tpm_provider()?;
        let wrap_name = cng_wrap_key_name(base_name);
        let key = open_or_create_tpm_wrap_key(&prov, &wrap_name)?;
        cng_ksp_wrap_with_key(key.0, plaintext)
    }

    fn cng_ksp_wrap_with_key(
        key: NCRYPT_KEY_HANDLE,
        plaintext: &[u8],
    ) -> Result<Vec<u8>, SealStoreError> {
        let padding = BCRYPT_OAEP_PADDING_INFO {
            pszAlgId: BCRYPT_SHA256_ALGORITHM,
            pbLabel: ptr::null_mut(),
            cbLabel: 0,
        };
        let mut out_len: u32 = 0;
        // SAFETY: queries ciphertext buffer size.
        unsafe {
            NCryptEncrypt(
                key,
                Some(plaintext),
                Some((&padding as *const BCRYPT_OAEP_PADDING_INFO).cast::<c_void>()),
                None,
                &mut out_len,
                NCRYPT_PAD_OAEP_FLAG,
            )
        }
        .map_err(|_| SealStoreError::ProviderUnavailable)?;
        let mut out = vec![0u8; out_len as usize];
        // SAFETY: writes RSA-OAEP ciphertext into `out`.
        unsafe {
            NCryptEncrypt(
                key,
                Some(plaintext),
                Some((&padding as *const BCRYPT_OAEP_PADDING_INFO).cast::<c_void>()),
                Some(&mut out),
                &mut out_len,
                NCRYPT_PAD_OAEP_FLAG,
            )
        }
        .map_err(|_| SealStoreError::ProviderUnavailable)?;
        out.truncate(out_len as usize);
        Ok(out)
    }

    /// Unwrap `ciphertext` using the TPM-backed RSA-2048 OAEP-SHA256 key `<base>.wrap`.
    pub fn cng_ksp_unwrap_key(
        base_name: &str,
        ciphertext: &[u8],
    ) -> Result<ZeroizingKey, SealStoreError> {
        let prov = open_tpm_provider()?;
        let wrap_name = cng_wrap_key_name(base_name);
        let key_wide = to_wide_nul(&wrap_name);
        let mut key = NCRYPT_KEY_HANDLE::default();
        // SAFETY: opens existing persisted wrapping key (never creates on read).
        unsafe {
            NCryptOpenKey(
                prov.0,
                &mut key,
                PCWSTR(key_wide.as_ptr()),
                CERT_KEY_SPEC(0),
                NCRYPT_SILENT_FLAG,
            )
        }
        .map_err(|_| SealStoreError::LockedOrUnreadable)?;
        let guard = KeyGuard(key);

        let padding = BCRYPT_OAEP_PADDING_INFO {
            pszAlgId: BCRYPT_SHA256_ALGORITHM,
            pbLabel: ptr::null_mut(),
            cbLabel: 0,
        };
        let mut out_len: u32 = 0;
        // SAFETY: queries plaintext buffer size.
        unsafe {
            NCryptDecrypt(
                guard.0,
                Some(ciphertext),
                Some((&padding as *const BCRYPT_OAEP_PADDING_INFO).cast::<c_void>()),
                None,
                &mut out_len,
                NCRYPT_PAD_OAEP_FLAG,
            )
        }
        .map_err(|_| SealStoreError::LockedOrUnreadable)?;
        let mut out = vec![0u8; out_len as usize];
        // SAFETY: decrypts into `out` and wraps immediately in `ZeroizingKey`.
        let res = unsafe {
            NCryptDecrypt(
                guard.0,
                Some(ciphertext),
                Some((&padding as *const BCRYPT_OAEP_PADDING_INFO).cast::<c_void>()),
                Some(&mut out),
                &mut out_len,
                NCRYPT_PAD_OAEP_FLAG,
            )
        };
        if res.is_err() {
            zeroize_bytes(&mut out);
            return Err(SealStoreError::LockedOrUnreadable);
        }
        out.truncate(out_len as usize);
        Ok(ZeroizingKey::new(out))
    }

    /// Delete the wrapping key and every generation-bound auth key under `base_name`
    /// from the TPM PCP (used on key rotation and test teardown).
    pub fn cng_ksp_delete_key_family(base_name: &str) -> Result<(), SealStoreError> {
        let prov = open_tpm_provider()?;
        let wrap_name = cng_wrap_key_name(base_name);
        delete_tpm_key_in_prov(&prov, &wrap_name);
        if let Ok(gens) = enumerate_tpm_auth_generations_in_prov(&prov, base_name) {
            for (_, name) in gens {
                delete_tpm_key_in_prov(&prov, &name);
            }
        }
        Ok(())
    }

    /// Protect `plaintext` with per-user DPAPI (`CRYPTPROTECT_UI_FORBIDDEN`,
    /// NEVER `CRYPTPROTECT_LOCAL_MACHINE`). Only permitted when no TPM exists.
    pub fn dpapi_protect_user_only(plaintext: &[u8]) -> Result<Vec<u8>, SealStoreError> {
        let mut copy = plaintext.to_vec();
        let input = CRYPT_INTEGER_BLOB {
            cbData: copy.len() as u32,
            pbData: if copy.is_empty() {
                ptr::null_mut()
            } else {
                copy.as_mut_ptr()
            },
        };
        let mut output = CRYPT_INTEGER_BLOB::default();
        // SAFETY: `input` points to `copy`; `output.pbData` is freed with LocalFree.
        let res = unsafe {
            CryptProtectData(
                &input,
                PCWSTR::null(),
                None,
                None,
                None,
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        };
        zeroize_bytes(&mut copy);
        res.map_err(|_| SealStoreError::ProviderUnavailable)?;
        let out = if output.pbData.is_null() || output.cbData == 0 {
            Vec::new()
        } else {
            // SAFETY: `output.pbData` is valid for `output.cbData` bytes until LocalFree.
            unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize) }.to_vec()
        };
        if !output.pbData.is_null() {
            // SAFETY: allocated by CryptProtectData.
            unsafe {
                let _ = LocalFree(Some(HLOCAL(output.pbData.cast::<c_void>())));
            }
        }
        Ok(out)
    }

    /// Unprotect a per-user DPAPI blob (`CRYPTPROTECT_UI_FORBIDDEN`) into a `ZeroizingKey`.
    pub fn dpapi_unprotect_user_only(ciphertext: &[u8]) -> Result<ZeroizingKey, SealStoreError> {
        let mut copy = ciphertext.to_vec();
        let input = CRYPT_INTEGER_BLOB {
            cbData: copy.len() as u32,
            pbData: if copy.is_empty() {
                ptr::null_mut()
            } else {
                copy.as_mut_ptr()
            },
        };
        let mut output = CRYPT_INTEGER_BLOB::default();
        // SAFETY: `input` points to `copy`; `output.pbData` is zeroed and freed with LocalFree.
        let res = unsafe {
            CryptUnprotectData(
                &input,
                None,
                None,
                None,
                None,
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        };
        res.map_err(|_| SealStoreError::LockedOrUnreadable)?;
        let out = if output.pbData.is_null() || output.cbData == 0 {
            Vec::new()
        } else {
            // SAFETY: `output.pbData` is valid for `output.cbData` bytes until LocalFree.
            let slice =
                unsafe { std::slice::from_raw_parts_mut(output.pbData, output.cbData as usize) };
            let v = slice.to_vec();
            zeroize_bytes(slice);
            v
        };
        if !output.pbData.is_null() {
            // SAFETY: allocated by CryptUnprotectData.
            unsafe {
                let _ = LocalFree(Some(HLOCAL(output.pbData.cast::<c_void>())));
            }
        }
        Ok(ZeroizingKey::new(out))
    }

    /// Write the independent permaban mirror beside `seal_store_path` under strict
    /// `D:P` NTFS ACL so bans survive main envelope auth/generation/crash failures.
    pub fn write_permaban_mirror_verified(
        seal_store_path: &Path,
        owner_sid: &str,
        last_good_permaban: &[String],
    ) -> Result<(), SealStoreError> {
        let mirror_path = permaban_mirror_path(seal_store_path);
        let record = PermabanMirrorRecord {
            version: PERMABAN_MIRROR_VERSION,
            last_good_permaban: last_good_permaban.to_vec(),
        };
        let bytes =
            serde_json::to_vec_pretty(&record).map_err(|_| SealStoreError::CorruptRecord)?;
        write_private_file_atomic(&mirror_path, &bytes, owner_sid)
            .map_err(|_| SealStoreError::UntrustedSealStore)
    }

    /// Read the independent permaban mirror beside `seal_store_path`, verifying
    /// strict `D:P` NTFS ACL and zero reparse points. Returns empty on absent or
    /// unreadable mirror (never widens posture).
    pub fn read_permaban_mirror_verified(seal_store_path: &Path, owner_sid: &str) -> Vec<String> {
        let mirror_path = permaban_mirror_path(seal_store_path);
        if !mirror_path.exists() {
            return Vec::new();
        }
        if let Some(parent) = mirror_path.parent() {
            if verify_path_no_reparse_and_owner_sddl(parent, owner_sid).is_err() {
                return Vec::new();
            }
        }
        if verify_path_no_reparse_and_owner_sddl(&mirror_path, owner_sid).is_err() {
            return Vec::new();
        }
        let Ok(meta) = fs::metadata(&mirror_path) else {
            return Vec::new();
        };
        if meta.len() as usize > MAX_SEAL_STORE_BYTES {
            return Vec::new();
        }
        let Ok(raw) = fs::read(&mirror_path) else {
            return Vec::new();
        };
        let Ok(record) = serde_json::from_slice::<PermabanMirrorRecord>(&raw) else {
            return Vec::new();
        };
        if record.version != PERMABAN_MIRROR_VERSION {
            return Vec::new();
        }
        record.last_good_permaban
    }

    fn read_existing_envelope_generation(path: &Path) -> Option<u64> {
        let raw = fs::read(path).ok()?;
        let env: SealKeyStoreEnvelope = serde_json::from_slice(&raw).ok()?;
        (env.generation >= 1).then_some(env.generation)
    }

    /// Wrap, pin auth public-key hash, TPM-sign, advance monotonic generation
    /// (`max(tpm_max_generation, envelope_generation) + 1`), persist permaban mirror,
    /// and atomically write the seal store under strict `D:P` NTFS ACL.
    ///
    /// Anti-downgrade rule: when TPM is available OR probing fails with a transient
    /// error, this function NEVER falls back to DPAPI (fails closed).
    pub fn write_seal_store_next_generation(
        path: &Path,
        owner_sid: &str,
        key_bytes: &[u8],
        last_good_permaban: Vec<String>,
        pinned_cng_base_name: &str,
        user_presence: UserPresencePolicy,
    ) -> Result<(SealKeyStoreEnvelope, SealKeyStrength), SealStoreError> {
        if key_bytes.len() != SEAL_KEY_LEN_BYTES {
            return Err(SealStoreError::CorruptRecord);
        }
        let kcv = compute_key_check_value(key_bytes)?;
        let existing_env_gen = read_existing_envelope_generation(path);

        match probe_tpm_provider() {
            TpmProbeResult::TransientError => {
                // Fail closed: never fall back to DPAPI on a transient TPM probe error.
                Err(SealStoreError::ProviderUnavailable)
            }
            TpmProbeResult::Available(prov) => {
                validate_write_policy(true, SealKeyStrength::CngKsp)?;
                let existing_tpm =
                    enumerate_tpm_auth_generations_in_prov(&prov, pinned_cng_base_name)?;
                let tpm_max = existing_tpm.last().map(|(g, _)| *g);
                let generation = compute_next_generation(tpm_max, existing_env_gen)?;

                // Persist permaban mirror FIRST so bans survive any crash before envelope write.
                write_permaban_mirror_verified(path, owner_sid, &last_good_permaban)?;

                let wrap_name = cng_wrap_key_name(pinned_cng_base_name);
                let wrap_key = open_or_create_tpm_wrap_key(&prov, &wrap_name)?;

                let auth_name = cng_auth_key_name(pinned_cng_base_name, generation);
                let (auth_key, auth_alg, effective_up) =
                    create_tpm_auth_key(&prov, &auth_name, user_presence)?;

                // Bind generation + auth public-key SHA-256 hash + seal key inside `<base>.wrap`.
                let auth_pubhash = export_public_key_sha256(auth_key.0, auth_alg)?;
                let wrapped_payload =
                    encode_cng_wrapped_payload(generation, &auth_pubhash, key_bytes)?;
                let wrapped = cng_ksp_wrap_with_key(wrap_key.0, wrapped_payload.as_bytes())?;

                let mut envelope = SealKeyStoreEnvelope {
                    version: SEAL_STORE_ENVELOPE_VERSION,
                    wrapping_mode: SealKeyStrength::CngKsp,
                    generation,
                    key_check_value: kcv,
                    last_good_permaban,
                    wrapped_key_b64: BASE64.encode(&wrapped),
                    cng_key_name: Some(pinned_cng_base_name.to_string()),
                    auth_key_algorithm: Some(auth_alg),
                    envelope_signature_b64: None,
                    user_presence_policy: effective_up,
                };

                let transcript =
                    canonical_seal_envelope_transcript(&envelope, Some(pinned_cng_base_name));
                let digest = sha256_bytes(&transcript);
                let sig = sign_digest_with_tpm_key(auth_key.0, auth_alg, &digest, effective_up)?;
                envelope.envelope_signature_b64 = Some(BASE64.encode(&sig));

                let bytes = serde_json::to_vec_pretty(&envelope)
                    .map_err(|_| SealStoreError::CorruptRecord)?;
                write_private_file_atomic(path, &bytes, owner_sid)
                    .map_err(|_| SealStoreError::UntrustedSealStore)?;

                // Delete superseded generation auth keys from TPM PCP.
                for (old_gen, old_name) in existing_tpm {
                    if old_gen < generation {
                        delete_tpm_key_in_prov(&prov, &old_name);
                    }
                }

                Ok((envelope, SealKeyStrength::CngKsp))
            }
            TpmProbeResult::Absent => {
                validate_write_policy(false, SealKeyStrength::DpapiFallback)?;
                let generation = compute_next_generation(None, existing_env_gen)?;
                write_permaban_mirror_verified(path, owner_sid, &last_good_permaban)?;
                let wrapped = dpapi_protect_user_only(key_bytes)?;
                let envelope = SealKeyStoreEnvelope {
                    version: SEAL_STORE_ENVELOPE_VERSION,
                    wrapping_mode: SealKeyStrength::DpapiFallback,
                    generation,
                    key_check_value: kcv,
                    last_good_permaban,
                    wrapped_key_b64: BASE64.encode(&wrapped),
                    cng_key_name: None,
                    auth_key_algorithm: None,
                    envelope_signature_b64: None,
                    user_presence_policy: UserPresencePolicy::None,
                };
                let bytes = serde_json::to_vec_pretty(&envelope)
                    .map_err(|_| SealStoreError::CorruptRecord)?;
                write_private_file_atomic(path, &bytes, owner_sid)
                    .map_err(|_| SealStoreError::UntrustedSealStore)?;
                Ok((envelope, SealKeyStrength::DpapiFallback))
            }
        }
    }

    /// Read and verify the seal store AND always return the independent mirrored
    /// permaban list (even when main envelope auth/generation fails).
    ///
    /// Strictly uses `pinned_cng_base_name` (refusing any envelope naming a
    /// different key family so a spoofed `cngKeyName` cannot bypass anti-replay).
    pub fn read_seal_store_verified_with_mirror(
        path: &Path,
        owner_sid: &str,
        pinned_cng_base_name: &str,
    ) -> SealStoreReadWithMirror {
        let mirror_bans = read_permaban_mirror_verified(path, owner_sid);
        let res = read_seal_store_inner(path, owner_sid, pinned_cng_base_name);
        let merged_bans = match &res {
            Ok((env, _, _, _)) => union_permabans(&env.last_good_permaban, &mirror_bans),
            Err(_) => mirror_bans,
        };
        SealStoreReadWithMirror {
            result: res,
            mirrored_permaban: merged_bans,
        }
    }

    fn read_seal_store_inner(
        path: &Path,
        owner_sid: &str,
        pinned_cng_base_name: &str,
    ) -> Result<
        (
            SealKeyStoreEnvelope,
            ZeroizingKey,
            SealKeyStrength,
            Option<u64>,
        ),
        SealStoreError,
    > {
        if let Some(parent) = path.parent() {
            verify_path_no_reparse_and_owner_sddl(parent, owner_sid)
                .map_err(|_| SealStoreError::UntrustedSealStore)?;
        }
        verify_path_no_reparse_and_owner_sddl(path, owner_sid)
            .map_err(|_| SealStoreError::UntrustedSealStore)?;
        let meta = fs::metadata(path).map_err(|_| SealStoreError::LockedOrUnreadable)?;
        if meta.len() as usize > MAX_SEAL_STORE_BYTES {
            return Err(SealStoreError::CorruptRecord);
        }
        let raw = fs::read(path).map_err(|_| SealStoreError::LockedOrUnreadable)?;
        let envelope: SealKeyStoreEnvelope =
            serde_json::from_slice(&raw).map_err(|_| SealStoreError::CorruptRecord)?;
        if envelope.version != SEAL_STORE_ENVELOPE_VERSION || envelope.generation == 0 {
            return Err(SealStoreError::CorruptRecord);
        }

        let wrapped = BASE64
            .decode(envelope.wrapped_key_b64.as_bytes())
            .map_err(|_| SealStoreError::CorruptRecord)?;

        match envelope.wrapping_mode {
            SealKeyStrength::CngKsp => {
                // Pin base key name strictly to caller constant; reject spoofed family name.
                if envelope.cng_key_name.as_deref() != Some(pinned_cng_base_name) {
                    return Err(SealStoreError::AuthenticationFailed);
                }
                let prov = open_tpm_provider()?;
                let alg = envelope
                    .auth_key_algorithm
                    .ok_or(SealStoreError::AuthenticationFailed)?;
                let sig_b64 = envelope
                    .envelope_signature_b64
                    .as_deref()
                    .ok_or(SealStoreError::AuthenticationFailed)?;
                let sig_bytes = BASE64
                    .decode(sig_b64.as_bytes())
                    .map_err(|_| SealStoreError::AuthenticationFailed)?;

                let existing = enumerate_tpm_auth_generations_in_prov(&prov, pinned_cng_base_name)?;
                let active_gen = existing.last().map(|(g, _)| *g);
                if let Some(max_gen) = active_gen {
                    if envelope.generation < max_gen {
                        return Err(SealStoreError::StaleGeneration);
                    }
                }

                // Unwrap `<base>.wrap` payload to extract (pinned_pubhash, seal_key) bound
                // to `envelope.generation`, then verify auth key pubhash pin AND TPM signature.
                let unwrapped_payload = cng_ksp_unwrap_key(pinned_cng_base_name, &wrapped)?;
                let (pinned_pubhash, key) =
                    decode_cng_wrapped_payload(unwrapped_payload.as_bytes(), envelope.generation)?;

                let transcript =
                    canonical_seal_envelope_transcript(&envelope, Some(pinned_cng_base_name));
                let digest = sha256_bytes(&transcript);
                verify_digest_with_pinned_tpm_key(
                    &prov,
                    pinned_cng_base_name,
                    envelope.generation,
                    alg,
                    &pinned_pubhash,
                    &digest,
                    &sig_bytes,
                )?;

                super::verify_key_check_value(key.as_bytes(), &envelope.key_check_value)?;
                Ok((envelope, key, SealKeyStrength::CngKsp, active_gen))
            }
            SealKeyStrength::DpapiFallback => match probe_tpm_provider() {
                TpmProbeResult::Available(_) => Err(SealStoreError::DowngradeRefused),
                TpmProbeResult::TransientError => Err(SealStoreError::ProviderUnavailable),
                TpmProbeResult::Absent => {
                    let key = dpapi_unprotect_user_only(&wrapped)?;
                    super::verify_key_check_value(key.as_bytes(), &envelope.key_check_value)?;
                    Ok((envelope, key, SealKeyStrength::DpapiFallback, None))
                }
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE_SID: &str = "S-1-5-21-3623811015-3361044348-30300820-1013";

    fn sample_key() -> [u8; 32] {
        let mut k = [0u8; 32];
        for (i, b) in k.iter_mut().enumerate() {
            *b = i as u8;
        }
        k
    }

    fn sample_envelope(generation: u64, wrapping_mode: SealKeyStrength) -> SealKeyStoreEnvelope {
        let key = sample_key();
        SealKeyStoreEnvelope {
            version: SEAL_STORE_ENVELOPE_VERSION,
            wrapping_mode,
            generation,
            key_check_value: compute_key_check_value(&key).expect("kcv"),
            last_good_permaban: vec!["path:c:\\windows\\system32\\consent.exe".to_string()],
            wrapped_key_b64: "AAAA".to_string(),
            cng_key_name: (wrapping_mode == SealKeyStrength::CngKsp)
                .then(|| DEFAULT_CNG_KEY_BASE_NAME.to_string()),
            auth_key_algorithm: (wrapping_mode == SealKeyStrength::CngKsp)
                .then_some(SealAuthAlgorithm::EcdsaP256),
            envelope_signature_b64: (wrapping_mode == SealKeyStrength::CngKsp)
                .then(|| "BBBB".to_string()),
            user_presence_policy: UserPresencePolicy::Required,
        }
    }

    #[test]
    fn key_check_value_matches_shared_daemon_settings_v2_golden() {
        let kcv = compute_key_check_value(&sample_key()).expect("kcv");
        assert_eq!(kcv, "b7gGU/j1HvS1YyqaxvFNzMMsDjkurKt+CsQDCjIbelc=");
        assert!(verify_key_check_value(&sample_key(), &kcv).is_ok());
    }

    #[test]
    fn computes_monotonic_next_generation_across_crash_window() {
        assert_eq!(compute_next_generation(None, None), Ok(1));
        assert_eq!(compute_next_generation(Some(1), Some(1)), Ok(2));
        // Crash window: TPM has g2 while envelope file still shows g1 -> next must be 3.
        assert_eq!(compute_next_generation(Some(2), Some(1)), Ok(3));
        assert_eq!(compute_next_generation(Some(1), Some(5)), Ok(6));
    }

    #[test]
    fn wrapped_payload_binds_generation_and_auth_pubhash() {
        let key = sample_key();
        let pubhash = sha256_bytes(b"test-auth-public-key");
        let encoded = encode_cng_wrapped_payload(3, &pubhash, &key).expect("encode");
        assert_eq!(encoded.as_bytes().len(), CNG_WRAPPED_PAYLOAD_LEN);
        let (decoded_pub, decoded_key) =
            decode_cng_wrapped_payload(encoded.as_bytes(), 3).expect("decode");
        assert_eq!(decoded_pub, pubhash);
        assert_eq!(decoded_key.as_bytes(), &key);
        // Transplanted generation fails closed.
        assert_eq!(
            decode_cng_wrapped_payload(encoded.as_bytes(), 4).err(),
            Some(SealStoreError::AuthenticationFailed)
        );
        // Raw 32-byte key without BXW2 header fails closed.
        assert_eq!(
            decode_cng_wrapped_payload(&key, 3).err(),
            Some(SealStoreError::AuthenticationFailed)
        );
    }

    #[test]
    fn length_prefixed_transcript_prevents_newline_collision() {
        let mut a = sample_envelope(1, SealKeyStrength::CngKsp);
        a.last_good_permaban = vec!["a\nb".to_string(), "c".to_string()];

        let mut b = sample_envelope(1, SealKeyStrength::CngKsp);
        b.last_good_permaban = vec!["a".to_string(), "b\nc".to_string()];

        let ta = canonical_seal_envelope_transcript(&a, Some(DEFAULT_CNG_KEY_BASE_NAME));
        let tb = canonical_seal_envelope_transcript(&b, Some(DEFAULT_CNG_KEY_BASE_NAME));
        assert_ne!(ta, tb);
        assert_ne!(sha256_bytes(&ta), sha256_bytes(&tb));
    }

    #[test]
    fn enforces_anti_downgrade_write_policy() {
        assert!(validate_write_policy(true, SealKeyStrength::CngKsp).is_ok());
        assert_eq!(
            validate_write_policy(true, SealKeyStrength::DpapiFallback),
            Err(SealStoreError::DowngradeRefused)
        );
        assert!(validate_write_policy(false, SealKeyStrength::DpapiFallback).is_ok());
        assert_eq!(
            validate_write_policy(false, SealKeyStrength::CngKsp),
            Err(SealStoreError::ProviderUnavailable)
        );
    }

    #[test]
    fn enforces_strict_dp_acl_and_rejects_reparse_points() {
        let ok_sddl = format!("O:{SAMPLE_SID}D:P(A;;FA;;;{SAMPLE_SID})");
        assert!(validate_seal_store_acl(&ok_sddl, SAMPLE_SID, false).is_ok());
        assert_eq!(
            validate_seal_store_acl(&ok_sddl, SAMPLE_SID, true),
            Err(SealStoreError::UntrustedSealStore)
        );
        let bad_pai = format!("O:{SAMPLE_SID}D:PAI(A;;FA;;;{SAMPLE_SID})");
        assert_eq!(
            validate_seal_store_acl(&bad_pai, SAMPLE_SID, false),
            Err(SealStoreError::UntrustedSealStore)
        );
    }

    #[test]
    fn refuses_unauthenticated_cng_dpapi_downgrade_stale_replay_and_preseed() {
        let key = ZeroizingKey::new(sample_key().to_vec());
        let env = sample_envelope(3, SealKeyStrength::CngKsp);

        assert_eq!(
            evaluate_seal_store_read(
                &env,
                &key,
                SealKeyStrength::CngKsp,
                true,
                Some(3),
                false,
                true
            ),
            Err(SealStoreError::AuthenticationFailed)
        );
        assert_eq!(
            evaluate_seal_store_read(
                &env,
                &key,
                SealKeyStrength::DpapiFallback,
                false,
                None,
                false,
                true
            ),
            Err(SealStoreError::CorruptRecord)
        );
        let dpapi_env = sample_envelope(1, SealKeyStrength::DpapiFallback);
        assert_eq!(
            evaluate_seal_store_read(
                &dpapi_env,
                &key,
                SealKeyStrength::DpapiFallback,
                true,
                None,
                false,
                true
            ),
            Err(SealStoreError::DowngradeRefused)
        );
        assert_eq!(
            evaluate_seal_store_read(
                &env,
                &key,
                SealKeyStrength::CngKsp,
                true,
                Some(4),
                true,
                true
            ),
            Err(SealStoreError::StaleGeneration)
        );
        assert_eq!(
            evaluate_seal_store_read(
                &env,
                &key,
                SealKeyStrength::CngKsp,
                true,
                Some(3),
                true,
                true
            ),
            Ok(SealStoreReadDecision::Active {
                strength: SealKeyStrength::CngKsp,
                generation: 3,
                last_good_permaban: env.last_good_permaban.clone(),
                user_presence_policy: UserPresencePolicy::Required,
            })
        );
        assert_eq!(
            evaluate_seal_store_read(
                &env,
                &key,
                SealKeyStrength::CngKsp,
                true,
                Some(3),
                true,
                false
            ),
            Ok(SealStoreReadDecision::PreSeededRefused {
                code: "pre-seeded-key-store",
                must_rotate_key: true,
                last_good_permaban: env.last_good_permaban.clone(),
            })
        );
    }

    #[test]
    fn parses_generation_bound_cng_auth_key_names_strictly() {
        assert_eq!(
            parse_cng_auth_key_generation("BrowxaiSealTest", "BrowxaiSealTest.auth.g7"),
            Some(7)
        );
        assert_eq!(
            parse_cng_auth_key_generation("BrowxaiSealTest", "BrowxaiSealTest.auth.g0"),
            None
        );
        assert_eq!(
            parse_cng_auth_key_generation("BrowxaiSealTest", "BrowxaiSealTest.wrap"),
            None
        );
        assert_eq!(
            parse_cng_auth_key_generation("BrowxaiSealTest", "Other.auth.g7"),
            None
        );
    }

    #[test]
    fn zeroizes_sensitive_key_buffer() {
        let mut key = sample_key();
        zeroize_bytes(&mut key);
        assert!(key.iter().all(|&b| b == 0));
    }
}
