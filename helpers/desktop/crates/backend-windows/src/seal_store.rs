//! Authenticated TPM/CNG seal HMAC key store for Windows (RFC 0028 sections 4.3
//! and 12.1; RFC 0025 section 2.3).
//!
//! Provider and anti-downgrade policy:
//! - Primary: Windows CNG Key Storage Provider (`Microsoft Platform Crypto Provider`,
//!   hardware TPM-backed) labelled `"cng-ksp"`.
//!   * Wrapping key (`<base>.wrap`): non-exportable RSA-2048 OAEP-SHA256 key
//!     protecting confidentiality of the 256-bit HMAC seal key.
//!   * Authenticating key (`<base>.auth.g<generation>`): non-exportable TPM-backed
//!     signing key (ECDSA-P256, or RSA-2048 PKCS1-SHA256 fallback inside PCP)
//!     signing the canonical envelope transcript (`browxai-seal-store-envelope-v2`)
//!     so a same-user process with only the public wrapping key CANNOT plant a
//!     valid `"cng-ksp"` envelope.
//!   * Monotonic anti-replay generation: each new generation creates
//!     `<base>.auth.g<generation>` (requiring `generation > max_tpm_generation`)
//!     and deletes all older `<base>.auth.g<old>` keys from the TPM KSP. Replaying
//!     an older signed envelope pair fails closed both because its generation trails
//!     the TPM's active key generation AND because its signing key no longer exists.
//!   * User-presence policy (`UserPresencePolicy::Required`): configures
//!     `NCRYPT_UI_POLICY_PROPERTY` (`NCRYPT_UI_PROTECT_KEY_FLAG`) on the auth key
//!     before finalization when interactive owner presence is requested.
//! - Explicit weaker fallback: per-user DPAPI (`CryptProtectData` with
//!   `CRYPTPROTECT_UI_FORBIDDEN`, NEVER `CRYPTPROTECT_LOCAL_MACHINE`), explicitly
//!   labelled `"dpapi-fallback"`.
//!   * STRICT ANTI-DOWNGRADE: When a hardware TPM (`Microsoft Platform Crypto
//!     Provider`) is present on the host, the read path REFUSES any `"dpapi-fallback"`
//!     envelope (`dpapi-downgrade-refused`) and the write path NEVER silently falls
//!     back to DPAPI on a CNG error (fails closed instead).
//! - Unwrapped key material is held strictly in `ZeroizingKey`, volatile-zeroizing
//!   memory on every drop path.
//! - Strict protected owner-only NTFS DACL (`O:<sid>D:P(A;;FA;;;<sid>)` / `GA`)
//!   with zero reparse points; violations fail closed as `untrusted-seal-store`.
//! - Pre-seed rejection (RFC 0025 section 2.3): if `generation > 0` while no
//!   sealed settings file exists on disk yet, refuse with `pre-seeded-key-store`,
//!   drop all file desktop allows fail-closed, and require key rotation on the next
//!   owner-authenticated write.

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine as _;
use serde::{Deserialize, Serialize};

use crate::pipe::validate_user_only_fs_sddl;
use crate::sha256::sha256_bytes;

/// Maximum byte size of `desktop-lists.sealkey`.
pub const MAX_SEAL_STORE_BYTES: usize = 64 * 1024;

/// Required HMAC seal key length in bytes (256 bits).
pub const SEAL_KEY_LEN_BYTES: usize = 32;

/// Current authenticated envelope schema version.
pub const SEAL_STORE_ENVELOPE_VERSION: u32 = 2;

/// Domain separator for canonical authenticated seal-store envelope signatures.
pub const SEAL_ENVELOPE_DOMAIN_SEPARATOR: &str = "browxai-seal-store-envelope-v2";

/// Prefix for canonical key check values (matches `daemon-settings-v2.json` and Swift).
pub const SEAL_KCV_PREFIX: &str = "browxai-desktop-seal-kcv-v1:";

/// Primary CNG KSP provider name on Windows (TPM-backed).
pub const CNG_TPM_PROVIDER_NAME: &str = "Microsoft Platform Crypto Provider";

/// Default CNG KSP base name (`<base>.wrap` + `<base>.auth.g<gen>`).
pub const DEFAULT_CNG_KEY_BASE_NAME: &str = "BrowxaiDesktopListsSealV2";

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

/// User-presence policy applied to the CNG KSP signing key (RFC 0028 section 4.3).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum UserPresencePolicy {
    /// Require CNG UI key-protection policy (`NCRYPT_UI_PROTECT_KEY_FLAG`) on key writes.
    #[serde(rename = "required")]
    Required,
    /// Attempt UI protection when supported in an interactive context; fall back to
    /// TPM-bound non-exportable signing in non-interactive automated environments.
    #[serde(rename = "best-effort")]
    BestEffort,
    /// Non-interactive test/automation policy (never pops modal UI).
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

/// On-disk envelope persisted in `%LOCALAPPDATA%\Browxai\desktop-lists.sealkey`.
/// `wrapping_mode` is a routing hint only; authenticated strength comes strictly
/// from the verified cryptographic backend, and `"cng-ksp"` envelopes MUST pass
/// TPM-backed signature verification over `canonical_seal_envelope_transcript`
/// against `<cng_key_name>.auth.g<generation>` before decryption is attempted.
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
/// Matches `desktopSealKeyCheckValue` in macOS Swift and `daemon-settings-v2.json`.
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
    let mut diff = 0u8;
    for (a, b) in actual_raw.iter().zip(expected_raw.iter()) {
        diff |= a ^ b;
    }
    if diff == 0 {
        Ok(())
    } else {
        Err(SealStoreError::CorruptRecord)
    }
}

/// Canonical domain-separated transcript signed by the TPM-backed auth key
/// `<cng_key_name>.auth.g<generation>`. Covers every security-relevant field
/// of `SealKeyStoreEnvelope` so tampering with `generation`, `keyCheckValue`,
/// `wrappedKeyB64`, `lastGoodPermaban`, `wrappingMode`, `cngKeyName`,
/// `authKeyAlgorithm`, or `userPresencePolicy` invalidates the signature.
pub fn canonical_seal_envelope_transcript(envelope: &SealKeyStoreEnvelope) -> Vec<u8> {
    let mut out = String::new();
    out.push_str(SEAL_ENVELOPE_DOMAIN_SEPARATOR);
    out.push('\n');
    out.push_str(&format!("version:{}\n", envelope.version));
    out.push_str(&format!("mode:{}\n", envelope.wrapping_mode.as_str()));
    out.push_str(&format!(
        "cngKey:{}\n",
        envelope.cng_key_name.as_deref().unwrap_or("")
    ));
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
    out.push_str(&format!("kcv:{}\n", envelope.key_check_value));
    out.push_str(&format!("wrapped:{}\n", envelope.wrapped_key_b64));
    out.push_str(&format!("ban:{}\n", envelope.last_good_permaban.len()));
    for ban in &envelope.last_good_permaban {
        out.push_str(ban);
        out.push('\n');
    }
    out.into_bytes()
}

/// Derive the CNG wrapping key name for a base key identifier.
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
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{LocalFree, HLOCAL};
    use windows::Win32::Security::Cryptography::{
        BCryptGenRandom, CryptProtectData, CryptUnprotectData, NCryptCreatePersistedKey,
        NCryptDecrypt, NCryptDeleteKey, NCryptEncrypt, NCryptEnumKeys, NCryptFinalizeKey,
        NCryptFreeBuffer, NCryptFreeObject, NCryptKeyName, NCryptOpenKey,
        NCryptOpenStorageProvider, NCryptSetProperty, NCryptSignHash, NCryptVerifySignature,
        BCRYPT_ECDSA_P256_ALGORITHM, BCRYPT_OAEP_PADDING_INFO, BCRYPT_PKCS1_PADDING_INFO,
        BCRYPT_RSA_ALGORITHM, BCRYPT_SHA256_ALGORITHM, BCRYPT_USE_SYSTEM_PREFERRED_RNG,
        CERT_KEY_SPEC, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB, NCRYPT_ALLOW_DECRYPT_FLAG,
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
        compute_key_check_value, parse_cng_auth_key_generation, validate_write_policy,
        zeroize_bytes, SealAuthAlgorithm, SealKeyStoreEnvelope, SealKeyStrength, SealStoreError,
        UserPresencePolicy, ZeroizingKey, CNG_TPM_PROVIDER_NAME, MAX_SEAL_STORE_BYTES,
        SEAL_KEY_LEN_BYTES, SEAL_STORE_ENVELOPE_VERSION,
    };

    struct ProvGuard(NCRYPT_PROV_HANDLE);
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

    fn open_tpm_provider() -> Result<ProvGuard, SealStoreError> {
        let name = to_wide_nul(CNG_TPM_PROVIDER_NAME);
        let mut handle = NCRYPT_PROV_HANDLE::default();
        // SAFETY: `name` is NUL-terminated UTF-16; `handle` is freed by ProvGuard.
        unsafe { NCryptOpenStorageProvider(&mut handle, PCWSTR(name.as_ptr()), 0) }
            .map_err(|_| SealStoreError::ProviderUnavailable)?;
        Ok(ProvGuard(handle))
    }

    /// True when the hardware TPM CNG Key Storage Provider opens cleanly.
    pub fn probe_tpm_provider_available() -> bool {
        open_tpm_provider().is_ok()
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

    fn apply_user_presence_policy(
        key: NCRYPT_KEY_HANDLE,
        policy: UserPresencePolicy,
    ) -> Result<(), SealStoreError> {
        match policy {
            UserPresencePolicy::None => Ok(()),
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
                    (Ok(()), _) => Ok(()),
                    (Err(_), UserPresencePolicy::BestEffort) => Ok(()),
                    (Err(_), UserPresencePolicy::Required) => {
                        Err(SealStoreError::UserPresenceRequired)
                    }
                    (Err(_), UserPresencePolicy::None) => Ok(()),
                }
            }
        }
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

        let usage: u32 = NCRYPT_ALLOW_DECRYPT_FLAG;
        let _ = unsafe {
            NCryptSetProperty(
                guard.0.into(),
                NCRYPT_KEY_USAGE_PROPERTY,
                &usage.to_ne_bytes(),
                NCRYPT_FLAGS(0),
            )
        };
        let _ = set_non_exportable(guard.0);

        // SAFETY: finalizes the TPM-resident wrapping key.
        unsafe { NCryptFinalizeKey(guard.0, NCRYPT_FLAGS(0)) }
            .map_err(|_| SealStoreError::ProviderUnavailable)?;
        Ok(guard)
    }

    fn create_tpm_auth_key(
        prov: &ProvGuard,
        auth_name: &str,
        user_presence: UserPresencePolicy,
    ) -> Result<(KeyGuard, SealAuthAlgorithm), SealStoreError> {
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
            let usage: u32 = NCRYPT_ALLOW_SIGNING_FLAG;
            let _ = unsafe {
                NCryptSetProperty(
                    guard.0.into(),
                    NCRYPT_KEY_USAGE_PROPERTY,
                    &usage.to_ne_bytes(),
                    NCRYPT_FLAGS(0),
                )
            };
            let _ = set_non_exportable(guard.0);
            apply_user_presence_policy(guard.0, user_presence)?;
            let finalize_flags = if user_presence == UserPresencePolicy::Required {
                NCRYPT_FLAGS(0)
            } else {
                NCRYPT_SILENT_FLAG
            };
            // SAFETY: finalizes TPM-resident ECDSA-P256 signing key.
            if unsafe { NCryptFinalizeKey(guard.0, finalize_flags) }.is_ok() {
                return Ok((guard, SealAuthAlgorithm::EcdsaP256));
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
        let usage: u32 = NCRYPT_ALLOW_SIGNING_FLAG;
        let _ = unsafe {
            NCryptSetProperty(
                guard.0.into(),
                NCRYPT_KEY_USAGE_PROPERTY,
                &usage.to_ne_bytes(),
                NCRYPT_FLAGS(0),
            )
        };
        let _ = set_non_exportable(guard.0);
        apply_user_presence_policy(guard.0, user_presence)?;
        let finalize_flags = if user_presence == UserPresencePolicy::Required {
            NCRYPT_FLAGS(0)
        } else {
            NCRYPT_SILENT_FLAG
        };
        // SAFETY: finalizes TPM-resident RSA-2048 signing key.
        unsafe { NCryptFinalizeKey(guard.0, finalize_flags) }
            .map_err(|_| SealStoreError::ProviderUnavailable)?;
        Ok((guard, SealAuthAlgorithm::RsaPkcs1Sha256))
    }

    fn sign_digest_with_tpm_key(
        key: NCRYPT_KEY_HANDLE,
        alg: SealAuthAlgorithm,
        digest: &[u8; 32],
        user_presence: UserPresencePolicy,
    ) -> Result<Vec<u8>, SealStoreError> {
        let base_flags = if user_presence == UserPresencePolicy::Required {
            NCRYPT_FLAGS(0)
        } else {
            NCRYPT_SILENT_FLAG
        };
        let mut sig_len: u32 = 0;
        let mut pkcs1 = BCRYPT_PKCS1_PADDING_INFO {
            pszAlgId: BCRYPT_SHA256_ALGORITHM,
        };
        let (pad_ptr, flags) = match alg {
            SealAuthAlgorithm::EcdsaP256 => (None, base_flags),
            SealAuthAlgorithm::RsaPkcs1Sha256 => (
                Some((&mut pkcs1 as *mut BCRYPT_PKCS1_PADDING_INFO).cast::<c_void>()),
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

    fn verify_digest_with_tpm_key(
        prov: &ProvGuard,
        auth_name: &str,
        alg: SealAuthAlgorithm,
        digest: &[u8; 32],
        signature: &[u8],
    ) -> Result<(), SealStoreError> {
        let key_wide = to_wide_nul(auth_name);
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
        // SAFETY: verifies signature using the TPM-held auth key.
        unsafe { NCryptVerifySignature(guard.0, pad_ptr, digest, signature, flags) }
            .map_err(|_| SealStoreError::AuthenticationFailed)
    }

    /// Enumerate all TPM-resident auth keys matching `<base_name>.auth.g<N>`
    /// and return their `(generation, key_name)` pairs sorted ascending.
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
        let mut state: *mut c_void = ptr::null_mut();
        let mut results: Vec<(u64, String)> = Vec::new();
        // Bound enumeration to avoid unbounded loops on pathological KSP state.
        for _ in 0..4096 {
            let mut key_name_ptr: *mut NCryptKeyName = ptr::null_mut();
            // SAFETY: `NCryptEnumKeys` allocates `key_name_ptr` and updates `state`.
            let res = unsafe {
                NCryptEnumKeys(
                    prov.0,
                    PCWSTR::null(),
                    &mut key_name_ptr,
                    &mut state,
                    NCRYPT_SILENT_FLAG,
                )
            };
            if res.is_err() || key_name_ptr.is_null() {
                break;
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
        if !state.is_null() {
            // SAFETY: `state` was allocated by `NCryptEnumKeys`.
            unsafe {
                let _ = NCryptFreeBuffer(state);
            }
        }
        results.sort_by_key(|(g, _)| *g);
        Ok(results)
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
        let padding = BCRYPT_OAEP_PADDING_INFO {
            pszAlgId: BCRYPT_SHA256_ALGORITHM,
            pbLabel: ptr::null_mut(),
            cbLabel: 0,
        };
        let mut out_len: u32 = 0;
        // SAFETY: queries ciphertext buffer size.
        unsafe {
            NCryptEncrypt(
                key.0,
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
                key.0,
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

    /// Wrap, TPM-sign, advance monotonic generation, and persist a 32-byte seal key
    /// under strict `D:P` NTFS ACL.
    ///
    /// Anti-downgrade rule: when `probe_tpm_provider_available()` is true, this
    /// function NEVER falls back to DPAPI on any CNG error (fails closed).
    pub fn write_seal_store_verified(
        path: &Path,
        owner_sid: &str,
        key_bytes: &[u8],
        generation: u64,
        last_good_permaban: Vec<String>,
        cng_base_name: &str,
        user_presence: UserPresencePolicy,
    ) -> Result<(SealKeyStoreEnvelope, SealKeyStrength), SealStoreError> {
        if key_bytes.len() != SEAL_KEY_LEN_BYTES || generation == 0 {
            return Err(SealStoreError::CorruptRecord);
        }
        let kcv = compute_key_check_value(key_bytes)?;
        let tpm_available = probe_tpm_provider_available();

        if tpm_available {
            validate_write_policy(true, SealKeyStrength::CngKsp)?;
            let prov = open_tpm_provider()?;
            let existing = enumerate_tpm_auth_generations_in_prov(&prov, cng_base_name)?;
            if let Some((max_gen, _)) = existing.last() {
                if generation <= *max_gen {
                    return Err(SealStoreError::StaleGeneration);
                }
            }

            let wrapped = cng_ksp_wrap_key(cng_base_name, key_bytes)?;
            let auth_name = cng_auth_key_name(cng_base_name, generation);
            let (auth_key, auth_alg) = create_tpm_auth_key(&prov, &auth_name, user_presence)?;

            let mut envelope = SealKeyStoreEnvelope {
                version: SEAL_STORE_ENVELOPE_VERSION,
                wrapping_mode: SealKeyStrength::CngKsp,
                generation,
                key_check_value: kcv,
                last_good_permaban,
                wrapped_key_b64: BASE64.encode(&wrapped),
                cng_key_name: Some(cng_base_name.to_string()),
                auth_key_algorithm: Some(auth_alg),
                envelope_signature_b64: None,
                user_presence_policy: user_presence,
            };

            let transcript = canonical_seal_envelope_transcript(&envelope);
            let digest = sha256_bytes(&transcript);
            let sig = sign_digest_with_tpm_key(auth_key.0, auth_alg, &digest, user_presence)?;
            envelope.envelope_signature_b64 = Some(BASE64.encode(&sig));

            let bytes =
                serde_json::to_vec_pretty(&envelope).map_err(|_| SealStoreError::CorruptRecord)?;
            write_private_file_atomic(path, &bytes, owner_sid)
                .map_err(|_| SealStoreError::UntrustedSealStore)?;

            // Delete all superseded generation auth keys from TPM PCP so older
            // envelopes cannot replay.
            for (old_gen, old_name) in existing {
                if old_gen < generation {
                    delete_tpm_key_in_prov(&prov, &old_name);
                }
            }

            Ok((envelope, SealKeyStrength::CngKsp))
        } else {
            validate_write_policy(false, SealKeyStrength::DpapiFallback)?;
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
            let bytes =
                serde_json::to_vec_pretty(&envelope).map_err(|_| SealStoreError::CorruptRecord)?;
            write_private_file_atomic(path, &bytes, owner_sid)
                .map_err(|_| SealStoreError::UntrustedSealStore)?;
            Ok((envelope, SealKeyStrength::DpapiFallback))
        }
    }

    /// Read, verify NTFS `D:P` ACL + anti-downgrade + TPM generation monotonicity +
    /// TPM signature, and unwrap a persisted seal key store into a `ZeroizingKey`.
    pub fn read_seal_store_verified(
        path: &Path,
        owner_sid: &str,
        default_cng_base_name: &str,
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

        let tpm_available = probe_tpm_provider_available();
        let wrapped = BASE64
            .decode(envelope.wrapped_key_b64.as_bytes())
            .map_err(|_| SealStoreError::CorruptRecord)?;

        match envelope.wrapping_mode {
            SealKeyStrength::CngKsp => {
                if !tpm_available {
                    return Err(SealStoreError::ProviderUnavailable);
                }
                let base_name = envelope
                    .cng_key_name
                    .as_deref()
                    .unwrap_or(default_cng_base_name);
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

                let prov = open_tpm_provider()?;
                let existing = enumerate_tpm_auth_generations_in_prov(&prov, base_name)?;
                let active_gen = existing.last().map(|(g, _)| *g);
                if let Some(max_gen) = active_gen {
                    if envelope.generation < max_gen {
                        return Err(SealStoreError::StaleGeneration);
                    }
                }

                // Verify TPM-backed envelope signature BEFORE attempting NCryptDecrypt.
                let transcript = canonical_seal_envelope_transcript(&envelope);
                let digest = sha256_bytes(&transcript);
                let auth_name = cng_auth_key_name(base_name, envelope.generation);
                verify_digest_with_tpm_key(&prov, &auth_name, alg, &digest, &sig_bytes)?;

                // Strictly require real CNG KSP decryption; NEVER fall back to DPAPI.
                let key = cng_ksp_unwrap_key(base_name, &wrapped)?;
                super::verify_key_check_value(key.as_bytes(), &envelope.key_check_value)?;
                Ok((envelope, key, SealKeyStrength::CngKsp, active_gen))
            }
            SealKeyStrength::DpapiFallback => {
                // Anti-downgrade: strictly refuse DPAPI fallback on any TPM-capable host.
                if tpm_available {
                    return Err(SealStoreError::DowngradeRefused);
                }
                let key = dpapi_unprotect_user_only(&wrapped)?;
                super::verify_key_check_value(key.as_bytes(), &envelope.key_check_value)?;
                Ok((envelope, key, SealKeyStrength::DpapiFallback, None))
            }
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
        // Matches test/fixtures/app-settings/daemon-settings-v2.json testKeyBase64 / testKeyCheckValue.
        let kcv = compute_key_check_value(&sample_key()).expect("kcv");
        assert_eq!(kcv, "b7gGU/j1HvS1YyqaxvFNzMMsDjkurKt+CsQDCjIbelc=");
        assert!(verify_key_check_value(&sample_key(), &kcv).is_ok());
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

        // Unauthenticated / public-key-planted CNG envelope -> refused.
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

        // Tampered JSON claiming CngKsp when DPAPI actually decrypted -> refused.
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

        // DPAPI fallback envelope on a TPM-capable host -> anti-downgrade refused.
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

        // Replayed older signed envelope (gen 3 < TPM active gen 4) -> stale refused.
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

        // Authenticated + current generation + sealed file exists -> active.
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

        // Sealed file absent while generation > 0 -> pre-seeded refusal + rotate required.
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
    fn canonical_transcript_binds_every_security_field() {
        let e1 = sample_envelope(1, SealKeyStrength::CngKsp);
        let mut e2 = e1.clone();
        e2.generation = 2;
        assert_ne!(
            canonical_seal_envelope_transcript(&e1),
            canonical_seal_envelope_transcript(&e2)
        );
        let mut e3 = e1.clone();
        e3.last_good_permaban.clear();
        assert_ne!(
            canonical_seal_envelope_transcript(&e1),
            canonical_seal_envelope_transcript(&e3)
        );
        let mut e4 = e1.clone();
        e4.user_presence_policy = UserPresencePolicy::None;
        assert_ne!(
            canonical_seal_envelope_transcript(&e1),
            canonical_seal_envelope_transcript(&e4)
        );
    }

    #[test]
    fn zeroizes_sensitive_key_buffer() {
        let mut key = sample_key();
        zeroize_bytes(&mut key);
        assert!(key.iter().all(|&b| b == 0));
    }
}
