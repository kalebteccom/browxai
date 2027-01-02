//! Authenticated TPM/CNG seal HMAC key store for Windows (RFC 0028 sections 4.3
//! and 12.1; RFC 0025 section 2.3).
//!
//! Honest security boundary (RFC 0028 sections 4.3 and 12.1 item 4):
//! - Production runtime wiring: exposed via `browxai-desktop-helper` fixed narrow
//!   seal subcommands (`seal-read`, `seal-write`, `seal-rotate`, `seal-status`,
//!   and W3b2 `seal-reset-family`), never with caller-supplied paths or key names.
//! - On the TPM path only (`TpmProbeResult::Available`), this seal store and its
//!   defense-in-depth BXW2 wrap-payload binding stop file-write-only forgery (such
//!   as allowed text editors or agents holding file-write tools modifying
//!   `daemon-settings.json`, `desktop-lists.sealkey`, or the permaban mirror) and
//!   add hardware/machine binding via `Microsoft Platform Crypto Provider` (TPM 2.0
//!   CNG KSP).
//! - The monotonic generation counter is only as strong as same-user TPM key
//!   deletion, and the 4096-key `NCryptEnumKeys` enumeration cap is a known
//!   same-user denial-of-service vector. This is **NOT** a boundary against
//!   arbitrary same-user native code execution, whether packaged or unpackaged:
//!   `D:P(A;;GA;;;<user>)(A;;GA;;;<pkg>)` still grants `<user>` full access to
//!   every same-user process, a `runFullTrust` MSIX process is not an
//!   AppContainer, and PCP key blobs live in a user-writable profile directory.
//!   `msix-package-acl` means ONLY that the persisted CNG keys' actual DACLs
//!   name the MSIX package identity alongside the user SID (verified by reading
//!   `NCRYPT_SECURITY_DESCR_PROPERTY` on both wrap and active auth keys), NOT
//!   same-user process isolation (matching RFC 0025's macOS Keychain same-user
//!   residual). Unpackaged dev hosts report `unpackaged-same-user`, and absent
//!   or unreadable keys report `unknown`.
//!
//! Hardening controls enforced here:
//! - Base key family name is strictly pinned by the caller (`DEFAULT_CNG_KEY_BASE_NAME`
//!   in production); `envelope.cng_key_name` and `mirror.cng_key_name` are validated
//!   against that pin and never trusted to select an alternate key family.
//! - Defense-in-depth BXW2 wrap-payload binding: the SHA-256 digest of the active
//!   auth key's exported public key blob and the generation number are bound inside
//!   the `<base>.wrap` RSA-OAEP-SHA256 wrapped payload (`BXW2 || gen || pubhash || key`)
//!   (since `Microsoft Platform Crypto Provider` returns `NTE_NOT_SUPPORTED` for
//!   arbitrary custom persisted key properties), and verified in constant time
//!   alongside `NCryptVerifySignature`.
//! - User-presence policy (`NCRYPT_UI_PROTECT_KEY_FLAG`) is applied to the auth
//!   key used on write/sign/rotate (the widening-edit path) so launch-time reads
//!   (`NCryptVerifySignature` + wrap-key decrypt) do not prompt on every start.
//!   When `UserPresencePolicy::BestEffort` cannot apply UI policy, the envelope
//!   records `UserPresencePolicy::None` honestly. When an envelope claims
//!   `UserPresencePolicy::Required`, read verifies `NCRYPT_UI_POLICY_PROPERTY`
//!   on the auth key carries `NCRYPT_UI_PROTECT_KEY_FLAG`.
//! - Monotonic anti-replay generation (TPM path): `compute_next_generation` advances
//!   strictly from `max(tpm_max_generation, verified_signed_generation) + 1`, NEVER
//!   from an unsigned or unverified on-disk JSON `generation` field (so a file-only
//!   attacker writing `999_999` or `u64::MAX` into `desktop-lists.sealkey` cannot
//!   advance the counter or exhaust `MAX_PLAUSIBLE_GENERATION`), creates
//!   `<base>.auth.g<gen>`, and deletes superseded `<base>.auth.g<old>` keys from
//!   PCP. `NCryptEnumKeys` fails closed on any status other than exact
//!   `NTE_NO_MORE_ITEMS` (4096-key cap is a known same-user DoS).
//! - Signed, generation-bound permaban mirror (`permaban_mirror_path`, TPM path):
//!   On the TPM path (`TpmProbeResult::Available`), `lastGoodPermaban` is persisted
//!   under strict `D:P` NTFS ACL, signed by `<base>.auth.g<gen>` over a length-prefixed
//!   canonical transcript bound to `generation`, `pinned_cng_base_name`,
//!   `authPubkeySha256`, and sorted bans. Missing, truncated, emptied, tampered, or
//!   downgraded mirrors fail closed on read and write, deleting BOTH files while
//!   `<base>.auth.g*` TPM keys exist fails closed by design (never auto-resets;
//!   recovery in W3 is an owner-authenticated, user-present, UI-protected reset
//!   calling `reset_seal_store_key_family` -> challenge-sign ->
//!   `cng_ksp_delete_key_family`). Read results split `verified_permaban`
//!   and `unverified_permaban` alongside their union `mirrored_permaban`: runtime
//!   fail-closed enforcement uses `mirrored_permaban`, while writes union ONLY
//!   `verified_permaban` so an attacker-planted unverified ban can never be
//!   TPM-signed into permanence.
//! - DPAPI fallback path limitation (`TpmProbeResult::Absent`): on hosts genuinely
//!   lacking a TPM, the permaban mirror is unsigned, DPAPI generation numbers are
//!   unauthenticated (implausible generations above `MAX_PLAUSIBLE_GENERATION` are
//!   rejected as `CorruptRecord` and recover cleanly from local state), and this
//!   path cannot enforce TPM key-backed anti-downgrade or delete-both detection;
//!   it relies solely on owner-only NTFS `D:P` ACLs.
//! - Anti-downgrade: on a TPM-capable host, reads refuse `dpapi-fallback`
//!   (`dpapi-downgrade-refused`) and writes never fall back to DPAPI on a CNG or
//!   transient TPM probe error (`NTE_DEVICE_NOT_READY` and
//!   `TPM_E_PCP_DEVICE_NOT_READY` map to `TransientError`, failing closed).
//!   `NTE_DEVICE_NOT_READY` means absent only when TBS answers
//!   `TBS_E_TPM_NOT_FOUND` and no stored file may have been sealed by CNG.
//! - Length-prefixed canonical transcripts (`browxai-seal-store-envelope-v2` and
//!   `browxai-permaban-mirror-v2`) prevent newline ambiguity across variable fields.
//! - Unwrapped key material is held in `ZeroizingKey`, volatile-zeroized on drop.

use std::path::{Path, PathBuf};

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine as _;
use serde::{Deserialize, Serialize};

use crate::pipe::{is_valid_sid, validate_user_only_fs_sddl};
use crate::sha256::sha256_bytes;

/// Maximum byte size of `desktop-lists.sealkey` and its permaban mirror.
pub const MAX_SEAL_STORE_BYTES: usize = 64 * 1024;

/// Required HMAC seal key length in bytes (256 bits).
pub const SEAL_KEY_LEN_BYTES: usize = 32;

/// Current authenticated envelope schema version.
pub const SEAL_STORE_ENVELOPE_VERSION: u32 = 2;

/// Current permaban mirror schema version (signed + generation-bound).
pub const PERMABAN_MIRROR_VERSION: u32 = 2;

/// Domain separator for canonical length-prefixed seal-store envelope signatures.
pub const SEAL_ENVELOPE_DOMAIN_SEPARATOR: &str = "browxai-seal-store-envelope-v2";

/// Domain separator for canonical length-prefixed permaban mirror signatures.
pub const PERMABAN_MIRROR_DOMAIN_SEPARATOR: &str = "browxai-permaban-mirror-v2";

/// Upper bound on plausible monotonic generation values. Both read paths and
/// `compute_next_generation` reject generations outside `1..=MAX_PLAUSIBLE_GENERATION`
/// as `CorruptRecord`. On the TPM path, writes advance strictly from TPM keys and
/// signature-verified generations (never unsigned JSON), so a tampered file value
/// cannot advance or exhaust this cap.
pub const MAX_PLAUSIBLE_GENERATION: u64 = 1_000_000;

/// Upper bound on keys scanned by `NCryptEnumKeys` (documented known same-user DoS).
pub const MAX_TPM_KEY_ENUM_COUNT: usize = 4096;

/// Win32 HRESULTs that indicate a TPM / Platform Crypto Provider is genuinely absent
/// (never transient). Notably excludes `NTE_DEVICE_NOT_READY` (`0x80090030`) and
/// `TPM_E_PCP_DEVICE_NOT_READY` (`0x80280404`), which on their own MUST map to
/// `TransientError` and fail closed on write. See [`classify_tpm_open_failure`].
pub const fn is_tpm_absent_hresult(hresult: u32) -> bool {
    matches!(
        hresult,
        0x8009_0035 // NTE_DEVICE_NOT_FOUND
        | 0x8009_0013 // NTE_BAD_PROVIDER
        | 0x8009_0011 // NTE_NOT_FOUND
        | 0x8007_0490 // HRESULT_FROM_WIN32(ERROR_NOT_FOUND)
    )
}

/// Why a host counts as one without a TPM.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TpmAbsence {
    /// The CNG provider itself is missing, see [`is_tpm_absent_hresult`].
    ProviderMissing,
    /// The provider is not ready and TBS finds no TPM. A TPM switched off in firmware
    /// looks the same, so this does not hold for a store that CNG may have sealed.
    DeviceNotFound,
}

/// Classify a failed `NCryptOpenStorageProvider`. `None` is transient and fails closed.
/// `query_tbs` gives the result of `Tbsi_GetDeviceInfo`. It is asked only when the
/// provider is not ready, and only `TBS_E_TPM_NOT_FOUND` says that there is no TPM.
pub fn classify_tpm_open_failure(
    hresult: u32,
    query_tbs: impl FnOnce() -> u32,
) -> Option<TpmAbsence> {
    const NTE_DEVICE_NOT_READY: u32 = 0x8009_0030;
    const TBS_E_TPM_NOT_FOUND: u32 = 0x8028_400F;
    if is_tpm_absent_hresult(hresult) {
        return Some(TpmAbsence::ProviderMissing);
    }
    (hresult == NTE_DEVICE_NOT_READY && query_tbs() == TBS_E_TPM_NOT_FOUND)
        .then_some(TpmAbsence::DeviceNotFound)
}

/// Classify `NCryptOpenKey` / `NCryptVerifySignature` HRESULTs without flattening
/// transient TPM/CNG provider errors into `AuthenticationFailed`.
pub const fn classify_ncrypt_verify_error(hresult: u32) -> SealStoreError {
    match hresult {
        0x8009_0006 // NTE_BAD_SIGNATURE
        | 0x8009_000D // NTE_NO_KEY
        | 0x8009_0011 // NTE_NOT_FOUND
        | 0x8009_0016 // NTE_BAD_KEYSET
        | 0x8009_0027 // NTE_INVALID_PARAMETER
        => SealStoreError::AuthenticationFailed,
        _ => SealStoreError::ProviderUnavailable,
    }
}

/// Classify `NCryptGetProperty(NCRYPT_UI_POLICY_PROPERTY)` HRESULTs accurately:
/// - `NTE_NOT_FOUND` -> missing UI-protect policy (`UserPresenceRequired`).
/// - `NTE_BUFFER_TOO_SMALL` -> unexpected buffer size (`CorruptRecord`).
/// - Any other CNG/TPM error -> transient/provider error (`ProviderUnavailable`).
pub const fn classify_ui_policy_get_error(hresult: u32) -> SealStoreError {
    match hresult {
        0x8009_0011 => SealStoreError::UserPresenceRequired, // NTE_NOT_FOUND
        0x8009_0028 => SealStoreError::CorruptRecord,        // NTE_BUFFER_TOO_SMALL
        _ => SealStoreError::ProviderUnavailable,
    }
}

/// Classify `NCryptSignHash` HRESULTs so user-cancelled UI prompts and transient
/// TPM errors are distinguished cleanly from cryptographic signing failures.
pub const fn classify_ncrypt_sign_error(hresult: u32) -> SealStoreError {
    match hresult {
        0x8009_0036 // NTE_USER_CANCELLED
        | 0x8010_006E // SCARD_W_CANCELLED_BY_USER
        | 0x8007_04C7 // HRESULT_FROM_WIN32(ERROR_CANCELLED)
        => SealStoreError::UserPresenceRequired,
        0x8009_0030 // NTE_DEVICE_NOT_READY
        | 0x8028_0404 // TPM_E_PCP_DEVICE_NOT_READY
        => SealStoreError::ProviderUnavailable,
        _ => SealStoreError::AuthenticationFailed,
    }
}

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
///
/// Newly created TPM/CNG auth keys prefer [`SealAuthAlgorithm::EcdsaP384`]
/// (NIST P-384 paired with SHA-384) and fall back to
/// [`SealAuthAlgorithm::Rsa3072Pkcs1Sha256`] (RSA-3072 PKCS#1 v1.5 paired with
/// SHA-256), ahead of the Dec 31, 2027 P-256 / RSA-2048 disallow cutoff.
/// Legacy [`SealAuthAlgorithm::EcdsaP256`] and
/// [`SealAuthAlgorithm::RsaPkcs1Sha256`] (RSA-2048) remain accepted strictly
/// for backward-compatible verification and unsealing of existing sealed stores.
///
/// Crypto-agility note: RSA-3072 PKCS#1 v1.5 is retained as the fallback for
/// TPM 2.0 PCP compatibility without altering the envelope wire format or
/// introducing unverified RSA-PSS PCP flags. Future post-quantum ML-DSA
/// (FIPS 204) support should be added as a new enum variant together with
/// cross-platform verifier and wire-format updates once Windows CNG/PCP
/// hardware exposes it. Similarly, `<base>.wrap` prefers RSA-3072 and falls
/// back to RSA-2048 only when older TPM 2.0 hardware rejects 3072-bit creation;
/// the actual bit length is surfaced via `wrap_key_bits`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum SealAuthAlgorithm {
    #[serde(rename = "ecdsa-p384")]
    EcdsaP384,
    #[serde(rename = "rsa-3072-pkcs1-sha256")]
    Rsa3072Pkcs1Sha256,
    #[serde(rename = "ecdsa-p256")]
    EcdsaP256,
    #[serde(rename = "rsa-pkcs1-sha256")]
    RsaPkcs1Sha256,
}

/// Ordered preference for newly generated TPM/CNG signing keys.
/// Legacy P-256 and RSA-2048 are intentionally excluded from new keygen.
pub const DEFAULT_NEW_AUTH_ALGORITHMS: &[SealAuthAlgorithm] = &[
    SealAuthAlgorithm::EcdsaP384,
    SealAuthAlgorithm::Rsa3072Pkcs1Sha256,
];

/// Ordered preference for newly generated TPM/CNG `<base>.wrap` RSA key sizes.
/// Prefers RSA-3072 and falls back to RSA-2048 when older TPM 2.0 hardware
/// rejects 3072-bit RSA key creation (TPM 2.0 mandatory RSA size is 2048).
pub const WRAP_KEY_BIT_LENGTH_PREFERENCE: &[u32] = &[3072, 2048];

/// `BCRYPT_ECDSA_PUBLIC_P256_MAGIC` ("ECS1" little-endian).
const BCRYPT_ECDSA_PUBLIC_P256_MAGIC_VALUE: u32 = 0x3153_4345;
/// `BCRYPT_ECDSA_PUBLIC_P384_MAGIC` ("ECS3" little-endian).
const BCRYPT_ECDSA_PUBLIC_P384_MAGIC_VALUE: u32 = 0x3353_4345;
/// `BCRYPT_RSAPUBLIC_MAGIC` ("RSA1" little-endian).
const BCRYPT_RSAPUBLIC_MAGIC_VALUE: u32 = 0x3141_5352;

impl SealAuthAlgorithm {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::EcdsaP384 => "ecdsa-p384",
            Self::Rsa3072Pkcs1Sha256 => "rsa-3072-pkcs1-sha256",
            Self::EcdsaP256 => "ecdsa-p256",
            Self::RsaPkcs1Sha256 => "rsa-pkcs1-sha256",
        }
    }

    /// Strict parser rejecting unknown algorithm strings fail-closed.
    pub fn parse_str(s: &str) -> Option<Self> {
        match s {
            "ecdsa-p384" => Some(Self::EcdsaP384),
            "rsa-3072-pkcs1-sha256" => Some(Self::Rsa3072Pkcs1Sha256),
            "ecdsa-p256" => Some(Self::EcdsaP256),
            "rsa-pkcs1-sha256" => Some(Self::RsaPkcs1Sha256),
            _ => None,
        }
    }

    /// Returns `true` for legacy pre-P384/RSA-3072 algorithms retained strictly
    /// for backward-compatible verification of existing sealed blobs.
    pub const fn is_legacy(self) -> bool {
        matches!(self, Self::EcdsaP256 | Self::RsaPkcs1Sha256)
    }

    /// Required transcript digest length in bytes for this signing algorithm.
    pub const fn digest_len(self) -> usize {
        match self {
            Self::EcdsaP384 => 48,
            Self::Rsa3072Pkcs1Sha256 | Self::EcdsaP256 | Self::RsaPkcs1Sha256 => 32,
        }
    }

    /// Paired hash algorithm identifier (`"SHA384"` for P-384, `"SHA256"` otherwise).
    pub const fn hash_algorithm_name(self) -> &'static str {
        match self {
            Self::EcdsaP384 => "SHA384",
            Self::Rsa3072Pkcs1Sha256 | Self::EcdsaP256 | Self::RsaPkcs1Sha256 => "SHA256",
        }
    }

    /// Hash `message` with the exact digest algorithm paired with `self`
    /// (SHA-384 for ECDSA P-384, SHA-256 for RSA-3072 and legacy algorithms).
    pub fn hash_message(self, message: &[u8]) -> Vec<u8> {
        match self {
            Self::EcdsaP384 => sha384_bytes(message).to_vec(),
            Self::Rsa3072Pkcs1Sha256 | Self::EcdsaP256 | Self::RsaPkcs1Sha256 => {
                sha256_bytes(message).to_vec()
            }
        }
    }
}

/// Fail-closed check ensuring a precomputed digest matches the exact digest
/// length paired with `alg` (48 bytes for ECDSA P-384, 32 bytes for others).
pub const fn validate_transcript_digest_for_algorithm(
    alg: SealAuthAlgorithm,
    digest: &[u8],
) -> Result<(), SealStoreError> {
    if digest.len() == alg.digest_len() {
        Ok(())
    } else {
        Err(SealStoreError::AuthenticationFailed)
    }
}

/// Select the first supported algorithm from [`DEFAULT_NEW_AUTH_ALGORITHMS`]
/// (`EcdsaP384` first, then `Rsa3072Pkcs1Sha256` fallback).
/// Aborts immediately on `UntrustedSealStore` without retrying.
pub fn select_auth_key_algorithm<T, F>(
    mut try_create: F,
) -> Result<(T, SealAuthAlgorithm), SealStoreError>
where
    F: FnMut(SealAuthAlgorithm) -> Result<T, SealStoreError>,
{
    let mut last_err = SealStoreError::ProviderUnavailable;
    for &alg in DEFAULT_NEW_AUTH_ALGORITHMS {
        match try_create(alg) {
            Ok(value) => return Ok((value, alg)),
            Err(SealStoreError::UntrustedSealStore) => {
                return Err(SealStoreError::UntrustedSealStore);
            }
            Err(err) => {
                last_err = err;
            }
        }
    }
    Err(last_err)
}

/// Select the first supported RSA bit length for a newly created `<base>.wrap`
/// key from [`WRAP_KEY_BIT_LENGTH_PREFERENCE`] (`3072` first, then `2048`
/// fallback for TPM 2.0 compatibility). Aborts immediately on `UntrustedSealStore`.
pub fn select_wrap_key_bit_length<T, F>(mut try_create: F) -> Result<(T, u32), SealStoreError>
where
    F: FnMut(u32) -> Result<T, SealStoreError>,
{
    let mut last_err = SealStoreError::ProviderUnavailable;
    for &bits in WRAP_KEY_BIT_LENGTH_PREFERENCE {
        match try_create(bits) {
            Ok(value) => return Ok((value, bits)),
            Err(SealStoreError::UntrustedSealStore) => {
                return Err(SealStoreError::UntrustedSealStore);
            }
            Err(err) => {
                last_err = err;
            }
        }
    }
    Err(last_err)
}

/// Classify a persisted CNG key's exact [`SealAuthAlgorithm`] from its
/// `NCRYPT_ALGORITHM_PROPERTY` string and optional `NCRYPT_LENGTH_PROPERTY`
/// bit length. Never guesses an ambiguous `"ECDSA"` or `"RSA"` algorithm
/// without a matching bit length.
pub fn classify_tpm_key_algorithm(
    alg_name: Option<&str>,
    key_bits: Option<u32>,
) -> Option<SealAuthAlgorithm> {
    match alg_name? {
        "ECDSA_P384" => match key_bits {
            None | Some(384) => Some(SealAuthAlgorithm::EcdsaP384),
            Some(_) => None,
        },
        "ECDSA_P256" => match key_bits {
            None | Some(256) => Some(SealAuthAlgorithm::EcdsaP256),
            Some(_) => None,
        },
        "ECDSA" => match key_bits {
            Some(384) => Some(SealAuthAlgorithm::EcdsaP384),
            Some(256) => Some(SealAuthAlgorithm::EcdsaP256),
            _ => None,
        },
        "RSA" => match key_bits {
            Some(3072) => Some(SealAuthAlgorithm::Rsa3072Pkcs1Sha256),
            Some(2048) => Some(SealAuthAlgorithm::RsaPkcs1Sha256),
            _ => None,
        },
        _ => None,
    }
}

/// Classify a persisted CNG key's exact [`SealAuthAlgorithm`] from its exported
/// `BCRYPT_ECCKEY_BLOB` or `BCRYPT_RSAKEY_BLOB` header magic and size field.
pub fn classify_tpm_key_algorithm_from_blob(
    ecc_blob: Option<&[u8]>,
    rsa_blob: Option<&[u8]>,
) -> Option<SealAuthAlgorithm> {
    if let Some(blob) = ecc_blob {
        if blob.len() >= 8 {
            let magic = u32::from_le_bytes([blob[0], blob[1], blob[2], blob[3]]);
            let cb_key = u32::from_le_bytes([blob[4], blob[5], blob[6], blob[7]]);
            if magic == BCRYPT_ECDSA_PUBLIC_P384_MAGIC_VALUE && cb_key == 48 {
                return Some(SealAuthAlgorithm::EcdsaP384);
            }
            if magic == BCRYPT_ECDSA_PUBLIC_P256_MAGIC_VALUE && cb_key == 32 {
                return Some(SealAuthAlgorithm::EcdsaP256);
            }
        }
    }
    if let Some(blob) = rsa_blob {
        if blob.len() >= 8 {
            let magic = u32::from_le_bytes([blob[0], blob[1], blob[2], blob[3]]);
            let bit_len = u32::from_le_bytes([blob[4], blob[5], blob[6], blob[7]]);
            if magic == BCRYPT_RSAPUBLIC_MAGIC_VALUE {
                return match bit_len {
                    3072 => Some(SealAuthAlgorithm::Rsa3072Pkcs1Sha256),
                    2048 => Some(SealAuthAlgorithm::RsaPkcs1Sha256),
                    _ => None,
                };
            }
        }
    }
    None
}

/// Minimal FIPS 180-4 SHA-384 digest helper (zero external dependencies),
/// paired strictly with ECDSA P-384 transcript signing and verification.
pub fn sha384_bytes(data: &[u8]) -> [u8; 48] {
    const K: [u64; 80] = [
        0x428a_2f98_d728_ae22,
        0x7137_4491_23ef_65cd,
        0xb5c0_fbcf_ec4d_3b2f,
        0xe9b5_dba5_8189_dbbc,
        0x3956_c25b_f348_b538,
        0x59f1_11f1_b605_d019,
        0x923f_82a4_af19_4f9b,
        0xab1c_5ed5_da6d_8118,
        0xd807_aa98_a303_0242,
        0x1283_5b01_4570_6fbe,
        0x2431_85be_4ee4_b28c,
        0x550c_7dc3_d5ff_b4e2,
        0x72be_5d74_f27b_896f,
        0x80de_b1fe_3b16_96b1,
        0x9bdc_06a7_25c7_1235,
        0xc19b_f174_cf69_2694,
        0xe49b_69c1_9ef1_4ad2,
        0xefbe_4786_384f_25e3,
        0x0fc1_9dc6_8b8c_d5b5,
        0x240c_a1cc_77ac_9c65,
        0x2de9_2c6f_592b_0275,
        0x4a74_84aa_6ea6_e483,
        0x5cb0_a9dc_bd41_fbd4,
        0x76f9_88da_8311_53b5,
        0x983e_5152_ee66_dfab,
        0xa831_c66d_2db4_3210,
        0xb003_27c8_98fb_213f,
        0xbf59_7fc7_beef_0ee4,
        0xc6e0_0bf3_3da8_8fc2,
        0xd5a7_9147_930a_a725,
        0x06ca_6351_e003_826f,
        0x1429_2967_0a0e_6e70,
        0x27b7_0a85_46d2_2ffc,
        0x2e1b_2138_5c26_c926,
        0x4d2c_6dfc_5ac4_2aed,
        0x5338_0d13_9d95_b3df,
        0x650a_7354_8baf_63de,
        0x766a_0abb_3c77_b2a8,
        0x81c2_c92e_47ed_aee6,
        0x9272_2c85_1482_353b,
        0xa2bf_e8a1_4cf1_0364,
        0xa81a_664b_bc42_3001,
        0xc24b_8b70_d0f8_9791,
        0xc76c_51a3_0654_be30,
        0xd192_e819_d6ef_5218,
        0xd699_0624_5565_a910,
        0xf40e_3585_5771_202a,
        0x106a_a070_32bb_d1b8,
        0x19a4_c116_b8d2_d0c8,
        0x1e37_6c08_5141_ab53,
        0x2748_774c_df8e_eb99,
        0x34b0_bcb5_e19b_48a8,
        0x391c_0cb3_c5c9_5a63,
        0x4ed8_aa4a_e341_8acb,
        0x5b9c_ca4f_7763_e373,
        0x682e_6ff3_d6b2_b8a3,
        0x748f_82ee_5def_b2fc,
        0x78a5_636f_4317_2f60,
        0x84c8_7814_a1f0_ab72,
        0x8cc7_0208_1a64_39ec,
        0x90be_fffa_2363_1e28,
        0xa450_6ceb_de82_bde9,
        0xbef9_a3f7_b2c6_7915,
        0xc671_78f2_e372_532b,
        0xca27_3ece_ea26_619c,
        0xd186_b8c7_21c0_c207,
        0xeada_7dd6_cde0_eb1e,
        0xf57d_4f7f_ee6e_d178,
        0x06f0_67aa_7217_6fba,
        0x0a63_7dc5_a2c8_98a6,
        0x113f_9804_bef9_0dae,
        0x1b71_0b35_131c_471b,
        0x28db_77f5_2304_7d84,
        0x32ca_ab7b_40c7_2493,
        0x3c9e_be0a_15c9_bebc,
        0x431d_67c4_9c10_0d4c,
        0x4cc5_d4be_cb3e_42b6,
        0x597f_299c_fc65_7e2a,
        0x5fcb_6fab_3ad6_faec,
        0x6c44_198c_4a47_5817,
    ];
    let mut state: [u64; 8] = [
        0xcbbb_9d5d_c105_9ed8,
        0x629a_292a_367c_d507,
        0x9159_015a_3070_dd17,
        0x152f_ecd8_f70e_5939,
        0x6733_2667_ffc0_0b31,
        0x8eb4_4a87_6858_1511,
        0xdb0c_2e0d_64f9_8fa7,
        0x47b5_481d_befa_4fa4,
    ];
    let compress = |st: &mut [u64; 8], block: &[u8; 128]| {
        let mut w = [0u64; 80];
        for (i, chunk) in block.as_chunks::<8>().0.iter().enumerate() {
            w[i] = u64::from_be_bytes(*chunk);
        }
        for i in 16..80 {
            let s0 = w[i - 15].rotate_right(1) ^ w[i - 15].rotate_right(8) ^ (w[i - 15] >> 7);
            let s1 = w[i - 2].rotate_right(19) ^ w[i - 2].rotate_right(61) ^ (w[i - 2] >> 6);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = *st;
        for i in 0..80 {
            let s1 = e.rotate_right(14) ^ e.rotate_right(18) ^ e.rotate_right(41);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = h
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(28) ^ a.rotate_right(34) ^ a.rotate_right(39);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            h = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }
        st[0] = st[0].wrapping_add(a);
        st[1] = st[1].wrapping_add(b);
        st[2] = st[2].wrapping_add(c);
        st[3] = st[3].wrapping_add(d);
        st[4] = st[4].wrapping_add(e);
        st[5] = st[5].wrapping_add(f);
        st[6] = st[6].wrapping_add(g);
        st[7] = st[7].wrapping_add(h);
    };

    let bit_len = (data.len() as u128).wrapping_mul(8);
    let (blocks, rem) = data.as_chunks::<128>();
    for block in blocks {
        compress(&mut state, block);
    }
    let mut pad = [0u8; 256];
    pad[..rem.len()].copy_from_slice(rem);
    pad[rem.len()] = 0x80;
    let padded_len = if rem.len() < 112 { 128 } else { 256 };
    pad[padded_len - 16..padded_len].copy_from_slice(&bit_len.to_be_bytes());
    let first: [u8; 128] = pad[..128].try_into().expect("first padded block");
    compress(&mut state, &first);
    if padded_len == 256 {
        let second: [u8; 128] = pad[128..256].try_into().expect("second padded block");
        compress(&mut state, &second);
    }
    let mut out = [0u8; 48];
    for (i, word) in state.iter().take(6).enumerate() {
        out[i * 8..i * 8 + 8].copy_from_slice(&word.to_be_bytes());
    }
    out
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

/// Active CNG key ACL posture reported by `seal-status` and `seal-reset-family`.
///
/// Honest posture semantics (RFC 0028 section 4.3, W3b2):
/// - `msix-package-acl`: BOTH the persisted `<base>.wrap` and active `<base>.auth.g<n>`
///   CNG keys exist and their actual `NCRYPT_SECURITY_DESCR_PROPERTY` DACLs name the
///   MSIX package-identity SID alongside the user SID. This does NOT establish a
///   same-user native-code isolation boundary (`<user>` still has `GA` and a
///   `runFullTrust` MSIX process is not an AppContainer).
/// - `unpackaged-same-user`: unpackaged process OR persisted keys whose actual DACLs
///   do not include the package-identity SID (for example keys created prior to W3b2).
/// - `unknown`: persisted keys do not yet exist or their DACLs could not be read.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
pub enum KeyAclPosture {
    #[serde(rename = "msix-package-acl")]
    MsixPackageAcl,
    #[serde(rename = "unpackaged-same-user")]
    UnpackagedSameUser,
    #[default]
    #[serde(rename = "unknown")]
    Unknown,
}

impl KeyAclPosture {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::MsixPackageAcl => "msix-package-acl",
            Self::UnpackagedSameUser => "unpackaged-same-user",
            Self::Unknown => "unknown",
        }
    }
}

/// Classify honest [`KeyAclPosture`] from the process's MSIX package SID (if any)
/// combined with actual `NCRYPT_SECURITY_DESCR_PROPERTY` DACL inspection results
/// on BOTH `<base>.wrap` and the active `<base>.auth.g<n>` key.
/// Never reports `MsixPackageAcl` solely from process identity.
pub const fn classify_key_acl_posture_from_key_dacl(
    process_package_sid: Option<&str>,
    wrap_dacl_has_pkg_sid: Option<bool>,
    auth_dacl_has_pkg_sid: Option<bool>,
) -> KeyAclPosture {
    if process_package_sid.is_none() {
        return KeyAclPosture::UnpackagedSameUser;
    }
    match (wrap_dacl_has_pkg_sid, auth_dacl_has_pkg_sid) {
        (Some(true), Some(true)) => KeyAclPosture::MsixPackageAcl,
        (Some(false), _) | (_, Some(false)) => KeyAclPosture::UnpackagedSameUser,
        _ => KeyAclPosture::Unknown,
    }
}

/// Apply the MSIX package-identity CNG key security descriptor SDDL through an
/// injectable property-setter seam so `NCryptSetProperty` failures map fail-closed
/// to `SealStoreError::ProviderUnavailable` and are unit-tested on every OS.
pub fn apply_cng_key_acl_with_setter<F>(
    owner_sid: &str,
    package_sid: Option<&str>,
    mut set_sddl: F,
) -> Result<KeyAclPosture, SealStoreError>
where
    F: FnMut(&str) -> Result<(), SealStoreError>,
{
    let Some(pkg_sid) = package_sid else {
        if !is_valid_sid(owner_sid) {
            return Err(SealStoreError::UntrustedSealStore);
        }
        return Ok(KeyAclPosture::UnpackagedSameUser);
    };
    let (sddl, posture) = build_cng_key_acl_sddl(owner_sid, Some(pkg_sid))?;
    set_sddl(&sddl)?;
    Ok(posture)
}

/// Verified Windows MSIX package identity metadata resolved for the current process.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PackageIdentityInfo {
    pub package_full_name: String,
    pub package_family_name: String,
    pub package_sid: String,
}

/// Validate that `sid` is a well-formed Windows AppContainer / MSIX package family
/// SID (`S-1-15-2-<sub-authorities>`) with strictly numeric sub-authorities.
pub fn is_valid_package_sid(sid: &str) -> bool {
    let Some(rest) = sid.strip_prefix("S-1-15-2-") else {
        return false;
    };
    if rest.is_empty() || sid.len() > 184 {
        return false;
    }
    let parts: Vec<&str> = rest.split('-').collect();
    if parts.is_empty() || parts.len() > 16 {
        return false;
    }
    parts
        .iter()
        .all(|p| !p.is_empty() && p.len() <= 10 && p.bytes().all(|b| b.is_ascii_digit()))
}

/// Build the protected CNG key security descriptor SDDL for `NCRYPT_SECURITY_DESCR_PROPERTY`:
/// - When running packaged with a valid MSIX package-identity SID, binds the key DACL
///   to both the current user owner SID (required by PCP) and the package-identity SID,
///   returning `KeyAclPosture::MsixPackageAcl`.
/// - When running unpackaged (`package_sid == None`), returns a user-only protected
///   SDDL and honest `KeyAclPosture::UnpackagedSameUser`.
///
/// Refuses any invalid or SDDL-injection SID fail-closed with `UntrustedSealStore`.
pub fn build_cng_key_acl_sddl(
    owner_sid: &str,
    package_sid: Option<&str>,
) -> Result<(String, KeyAclPosture), SealStoreError> {
    if !is_valid_sid(owner_sid) {
        return Err(SealStoreError::UntrustedSealStore);
    }
    match package_sid {
        Some(pkg_sid) => {
            if !is_valid_package_sid(pkg_sid) {
                return Err(SealStoreError::UntrustedSealStore);
            }
            Ok((
                format!("O:{owner_sid}D:P(A;;GA;;;{owner_sid})(A;;GA;;;{pkg_sid})"),
                KeyAclPosture::MsixPackageAcl,
            ))
        }
        None => Ok((
            format!("O:{owner_sid}D:P(A;;GA;;;{owner_sid})"),
            KeyAclPosture::UnpackagedSameUser,
        )),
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
    ResetNotRequired,
    PartialReset,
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
            Self::ResetNotRequired => "seal-reset-not-required",
            Self::PartialReset => "seal-reset-partial",
        }
    }
}

/// Observed TPM state returned by [`SealResetOps::probe_tpm_auth_keys`] during
/// delete-both-only key-family reset verification.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ResetTpmProbe {
    /// TPM PCP opened cleanly; holds `(generation, key_name)` entries for `<base>.auth.g*`.
    Available(Vec<(u64, String)>),
    /// TPM hardware is genuinely absent (DPAPI-only host; no TPM key family to reset).
    Absent,
    /// TPM provider or key enumeration failed transiently -> fail closed without deleting keys.
    Unavailable,
}

/// Structured outcome of a successful delete-both-only TPM key-family reset.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SealResetOutcome {
    pub deleted_key_count: usize,
    pub challenged_generation: u64,
    /// `true` when the challenge signature verified from the highest-generation
    /// auth key whose CNG `NCRYPT_UI_POLICY_PROPERTY` carries
    /// `NCRYPT_UI_PROTECT_KEY_FLAG`, invoked without `NCRYPT_SILENT_FLAG`.
    /// This does NOT directly prove an interactive OS dialog was rendered (a
    /// CNG provider could satisfy it silently, and same-user native code can
    /// invoke CNG directly).
    pub ui_protected_key_signed: bool,
    pub key_acl_posture: KeyAclPosture,
}

/// Structured fail-closed error from [`reset_seal_store_key_family_with_ops`],
/// preserving the real `deleted_key_count` and `partial_reset` state if deletion
/// failed mid-way so the UI can tell the user to retry.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SealResetFailure {
    pub error: SealStoreError,
    pub deleted_key_count: usize,
    pub challenged_generation: Option<u64>,
    /// `true` if challenge-sign succeeded against a verified UI-protected key
    /// without `NCRYPT_SILENT_FLAG` prior to the failure.
    pub ui_protected_key_signed: bool,
    pub partial_reset: bool,
    pub key_acl_posture: KeyAclPosture,
}

/// Derive a deterministic per-user, per-state-directory Win32 named mutex name
/// (`Local\BrowxaiSealStore_<sha256_16hex>`) used to serialize concurrent
/// `seal-write`, `seal-rotate`, and `seal-reset-family` mutations across
/// processes and threads without writing extra lock files to disk.
pub fn seal_store_mutex_name(owner_sid: &str, state_dir: &Path) -> Result<String, SealStoreError> {
    if !is_valid_sid(owner_sid) {
        return Err(SealStoreError::UntrustedSealStore);
    }
    let normalized_dir = state_dir
        .to_string_lossy()
        .trim()
        .trim_end_matches(['\\', '/'])
        .to_ascii_lowercase();
    if normalized_dir.is_empty() {
        return Err(SealStoreError::UntrustedSealStore);
    }
    let preimage = format!("browxai-seal-store-mutex-v1\0{owner_sid}\0{normalized_dir}");
    let digest = sha256_bytes(preimage.as_bytes());
    let mut hex = String::with_capacity(16);
    for byte in &digest[..8] {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    Ok(format!("Local\\BrowxaiSealStore_{hex}"))
}

/// Injectable operations seam for [`reset_seal_store_key_family_with_ops`] so
/// fail-closed delete-both preconditions, `ProviderUnavailable` refusal,
/// UI-protected challenge signing (`NCRYPT_UI_PROTECT_KEY_FLAG`), post-prompt
/// file re-checks, exact probed-key deletion order, and partial-failure retry
/// convergence are unit-tested on every OS AND wired to live TPM PCP on Windows.
pub trait SealResetOps {
    /// Verify the Browxai state directory carries strict `D:P` owner-only ACL
    /// and zero reparse points.
    fn verify_state_dir(&mut self) -> Result<(), SealStoreError>;

    /// Return `(sealkey_file_present, permaban_mirror_file_present)`.
    /// Any I/O error other than `NotFound` MUST fail closed.
    fn check_files_present(&mut self) -> Result<(bool, bool), SealStoreError>;

    /// Probe TPM PCP and enumerate `<pinned_base>.auth.g*` keys.
    fn probe_tpm_auth_keys(&mut self, pinned_base: &str) -> ResetTpmProbe;

    /// Generate a fresh 32-byte CSPRNG challenge for user-presence proof.
    fn generate_challenge(&mut self) -> Result<[u8; 32], SealStoreError>;

    /// Sign and verify `challenge` using the highest-generation
    /// `<pinned_base>.auth.g<generation>` key strictly requiring
    /// `NCRYPT_UI_PROTECT_KEY_FLAG` without `NCRYPT_SILENT_FLAG`.
    /// Returns `Ok(true)` ONLY when the signature verified from a key whose CNG
    /// UI policy includes `NCRYPT_UI_PROTECT_KEY_FLAG` signed without
    /// `NCRYPT_SILENT_FLAG`. Any key lacking UI protection MUST fail closed
    /// with `Err(SealStoreError::UserPresenceRequired)`.
    fn sign_challenge_with_auth_key(
        &mut self,
        pinned_base: &str,
        generation: u64,
        challenge: &[u8; 32],
    ) -> Result<bool, SealStoreError>;

    /// Delete ONLY the exact `key_names` in the caller's exact order, stopping
    /// immediately at the first deletion error (NO fresh TPM enumeration before
    /// delete, so newer generations created during the signing step are never
    /// deleted unchallenged).
    /// Returns `Ok(deleted_count)` on complete success or `Err((err, deleted_so_far))`
    /// on failure so partial deletions are reported honestly.
    fn delete_exact_keys(&mut self, key_names: &[String])
        -> Result<usize, (SealStoreError, usize)>;

    /// Active CNG key ACL posture verified from actual persisted key DACLs.
    fn key_acl_posture(&self) -> KeyAclPosture;
}

/// Hardened delete-both-only TPM key-family reset (RFC 0028 section 4.3, W3b2 S7).
///
/// Enforced invariants (NEVER auto-invoked on read or write):
/// 1. Verifies state directory `D:P` ACL and zero reparse points.
/// 2. Refuses fail-closed with `ProviderUnavailable` (`seal-provider-unavailable`)
///    on any transient TPM provider or key-enumeration error so transient errors
///    NEVER delete keys.
/// 3. Refuses with `ResetNotRequired` (`seal-reset-not-required`) unless the exact
///    state is BOTH `desktop-lists.sealkey` and `permaban_mirror` absent while at
///    least one `<pinned_base>.auth.g*` key exists in TPM PCP.
/// 4. Generates a fresh 32-byte CSPRNG challenge and signs it with the highest-generation
///    `<pinned_base>.auth.g<n>` key strictly requiring `NCRYPT_UI_PROTECT_KEY_FLAG`
///    without `NCRYPT_SILENT_FLAG` (`ui_protected_key_signed == true`). Keys lacking
///    UI protection or cancelled operations fail closed with `UserPresenceRequired`
///    and delete ZERO keys.
/// 5. Re-checks state directory and `check_files_present` AFTER challenge-sign
///    succeeds and BEFORE deleting: if either file was recreated while signing was
///    in progress, aborts with `ResetNotRequired` and deletes ZERO keys.
/// 6. Deletes ONLY the exact pre-prompt probed keys in strict retry-convergent order,
///    stopping at the first error:
///    - lower-generation `<pinned_base>.auth.g<k>` keys ascending,
///    - `<pinned_base>.wrap`,
///    - highest-generation `<pinned_base>.auth.g<highest>` strictly LAST.
///
///    Keeping the highest-generation UI-protected auth key last guarantees that any
///    lower-auth or wrap-key deletion failure leaves the highest auth key intact for
///    a full UI-protected retry with zero stranded wrap keys. Partial failures return
///    `SealStoreError::PartialReset` (`seal-reset-partial`) with real `deleted_key_count`.
pub fn reset_seal_store_key_family_with_ops(
    pinned_base: &str,
    ops: &mut impl SealResetOps,
) -> Result<SealResetOutcome, SealResetFailure> {
    let posture = ops.key_acl_posture();
    let fail = |error: SealStoreError,
                deleted_key_count: usize,
                challenged_generation: Option<u64>,
                ui_protected_key_signed: bool,
                partial_reset: bool| SealResetFailure {
        error,
        deleted_key_count,
        challenged_generation,
        ui_protected_key_signed,
        partial_reset,
        key_acl_posture: posture,
    };

    if pinned_base.is_empty() || pinned_base.trim() != pinned_base {
        return Err(fail(
            SealStoreError::UntrustedSealStore,
            0,
            None,
            false,
            false,
        ));
    }
    if let Err(err) = ops.verify_state_dir() {
        return Err(fail(err, 0, None, false, false));
    }
    let (sealkey_present, mirror_present) = match ops.check_files_present() {
        Ok(v) => v,
        Err(err) => return Err(fail(err, 0, None, false, false)),
    };
    let mut auth_keys = match ops.probe_tpm_auth_keys(pinned_base) {
        ResetTpmProbe::Unavailable => {
            return Err(fail(
                SealStoreError::ProviderUnavailable,
                0,
                None,
                false,
                false,
            ))
        }
        ResetTpmProbe::Absent => {
            return Err(fail(
                SealStoreError::ResetNotRequired,
                0,
                None,
                false,
                false,
            ))
        }
        ResetTpmProbe::Available(keys) => keys,
    };
    if sealkey_present || mirror_present || auth_keys.is_empty() {
        return Err(fail(
            SealStoreError::ResetNotRequired,
            0,
            None,
            false,
            false,
        ));
    }

    // Sort ascending so lower auth keys delete first and the highest-generation
    // UI-protected auth key is always deleted strictly LAST (after `<base>.wrap`).
    auth_keys.sort_by_key(|(g, _)| *g);
    let &(highest_gen, _) = match auth_keys.last() {
        Some(pair) => pair,
        None => {
            return Err(fail(
                SealStoreError::ResetNotRequired,
                0,
                None,
                false,
                false,
            ))
        }
    };
    let mut challenge = match ops.generate_challenge() {
        Ok(c) => c,
        Err(err) => return Err(fail(err, 0, Some(highest_gen), false, false)),
    };
    let sign_res = ops.sign_challenge_with_auth_key(pinned_base, highest_gen, &challenge);
    zeroize_bytes(&mut challenge);
    let ui_protected_key_signed = match sign_res {
        Ok(true) => true,
        Ok(false) => {
            return Err(fail(
                SealStoreError::UserPresenceRequired,
                0,
                Some(highest_gen),
                false,
                false,
            ))
        }
        Err(err) => return Err(fail(err, 0, Some(highest_gen), false, false)),
    };

    // Re-verify state dir and file absence AFTER challenge signing completes
    // so files recreated during signing abort with ZERO keys deleted.
    if let Err(err) = ops.verify_state_dir() {
        return Err(fail(
            err,
            0,
            Some(highest_gen),
            ui_protected_key_signed,
            false,
        ));
    }
    let (post_sealkey_present, post_mirror_present) = match ops.check_files_present() {
        Ok(v) => v,
        Err(err) => {
            return Err(fail(
                err,
                0,
                Some(highest_gen),
                ui_protected_key_signed,
                false,
            ))
        }
    };
    if post_sealkey_present || post_mirror_present {
        return Err(fail(
            SealStoreError::ResetNotRequired,
            0,
            Some(highest_gen),
            ui_protected_key_signed,
            false,
        ));
    }

    // Strict retry-convergent deletion order (never re-enumerates TPM PCP):
    // 1. Lower-generation auth keys (ascending)
    // 2. `<pinned_base>.wrap`
    // 3. Highest-generation UI-protected auth key LAST
    // Stopping at the first error guarantees that any mid-list auth failure or
    // wrap-key failure leaves the highest UI-protected auth key intact for retry.
    let mut keys_to_delete = Vec::with_capacity(auth_keys.len() + 1);
    if auth_keys.len() > 1 {
        for (_, key_name) in &auth_keys[..auth_keys.len() - 1] {
            keys_to_delete.push(key_name.clone());
        }
    }
    keys_to_delete.push(cng_wrap_key_name(pinned_base));
    if let Some((_, highest_name)) = auth_keys.last() {
        keys_to_delete.push(highest_name.clone());
    }

    match ops.delete_exact_keys(&keys_to_delete) {
        Ok(0) => Err(fail(
            SealStoreError::ProviderUnavailable,
            0,
            Some(highest_gen),
            ui_protected_key_signed,
            false,
        )),
        Ok(deleted_key_count) => Ok(SealResetOutcome {
            deleted_key_count,
            challenged_generation: highest_gen,
            ui_protected_key_signed,
            key_acl_posture: posture,
        }),
        Err((err, deleted_so_far)) => {
            if deleted_so_far > 0 {
                Err(fail(
                    SealStoreError::PartialReset,
                    deleted_so_far,
                    Some(highest_gen),
                    ui_protected_key_signed,
                    true,
                ))
            } else {
                Err(fail(
                    err,
                    0,
                    Some(highest_gen),
                    ui_protected_key_signed,
                    false,
                ))
            }
        }
    }
}

/// Both files of one seal generation, signed and encoded, before either is written.
pub struct SignedSealPair {
    pub mirror_bytes: Vec<u8>,
    pub envelope_bytes: Vec<u8>,
    pub envelope: SealKeyStoreEnvelope,
}

/// The steps of writing one seal generation, for [`commit_seal_files`].
pub trait SealCommitOps {
    /// Sign and encode both records. Writes nothing.
    fn sign_pair(&mut self) -> Result<SignedSealPair, SealStoreError>;
    fn write_mirror(&mut self, bytes: &[u8]) -> Result<(), SealStoreError>;
    /// False only when the mirror on disk is absent or known to be of another
    /// generation. A replace can succeed and its read-back check still fail.
    fn mirror_may_name_new_key(&mut self) -> bool;
    fn write_envelope(&mut self, bytes: &[u8]) -> Result<(), SealStoreError>;
    /// The same question as `mirror_may_name_new_key`, for the envelope.
    fn envelope_may_name_new_key(&mut self) -> bool;
    /// Put back the mirror that `write_mirror` replaced, when there was one. Best effort.
    fn restore_mirror(&mut self);
    /// Delete the auth key created for this generation, and no other.
    fn delete_new_key(&mut self);
}

/// Sign both records, then write the mirror and the envelope. A failure that
/// leaves no file naming the new auth key deletes it: a key newer than the stored
/// envelope makes every read of that envelope fail as stale.
///
/// When the envelope write fails, the mirror of the stored generation is put back
/// first, so a crash in between leaves a mirror and an envelope that match. A ban
/// that was only in the failed write is gone with it, which the error reports.
pub fn commit_seal_files(
    ops: &mut impl SealCommitOps,
) -> Result<SealKeyStoreEnvelope, SealStoreError> {
    let signed = match ops.sign_pair() {
        Ok(signed) => signed,
        Err(err) => {
            ops.delete_new_key();
            return Err(err);
        }
    };
    if let Err(err) = ops.write_mirror(&signed.mirror_bytes) {
        if !ops.mirror_may_name_new_key() {
            ops.delete_new_key();
        }
        return Err(err);
    }
    if let Err(err) = ops.write_envelope(&signed.envelope_bytes) {
        if !ops.envelope_may_name_new_key() {
            ops.restore_mirror();
            if !ops.mirror_may_name_new_key() {
                ops.delete_new_key();
            }
        }
        return Err(err);
    }
    Ok(signed.envelope)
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

/// Signed, generation-bound permaban mirror stored beside `desktop-lists.sealkey`
/// under strict `D:P` NTFS ACL. Bans only narrow posture; signing and generation
/// binding prevent a file-only attacker from deleting, truncating, emptying, or
/// downgrading the mirror to erase bans.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PermabanMirrorRecord {
    pub version: u32,
    pub generation: u64,
    pub last_good_permaban: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cng_key_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auth_key_algorithm: Option<SealAuthAlgorithm>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auth_pubkey_sha256_b64: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mirror_signature_b64: Option<String>,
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
///
/// W2 caller rule:
/// - Enforce `mirrored_permaban` (`verified_permaban` U `unverified_permaban`) on
///   runtime fail-closed reads so tampering with one file never drops bans.
/// - Pass ONLY `verified_permaban` (never `unverified_permaban`) as prior bans to
///   subsequent writes so an attacker-planted ban in an unverified file can never
///   be TPM-signed into permanence.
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
    /// Bans backed by a cryptographically verified signature (verified mirror
    /// and/or verified envelope). Safe to persist across writes.
    pub verified_permaban: Vec<String>,
    /// Additional parseable bans extracted from an ACL-checked unverified/tampered
    /// file (excluding entries already in `verified_permaban`). Runtime fail-closed
    /// enforcement only; NEVER feed into signed writes.
    pub unverified_permaban: Vec<String>,
    /// Sorted deduplicated union of `verified_permaban` and `unverified_permaban`
    /// for fail-closed runtime ban enforcement.
    pub mirrored_permaban: Vec<String>,
}

/// Outcome of writing a new seal store generation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SealStoreWriteOutcome {
    pub envelope: SealKeyStoreEnvelope,
    pub strength: SealKeyStrength,
    /// Value-free warnings emitted if deleting one or more superseded
    /// `<base>.auth.g<k>` keys (`k < envelope.generation`) failed after commit.
    /// Subsequent writes retry deleting every `<base>.auth.g<k>` with `k < current_gen`.
    pub superseded_key_delete_warnings: Vec<String>,
    /// RSA modulus bit length reported for the persisted `<base>.wrap` key
    /// (`Some(3072)` or `Some(2048)` on the TPM CNG path, including TPM 2.0
    /// RSA-2048 fallback; `None` on DPAPI fallback or if the PCP omits
    /// `NCRYPT_LENGTH_PROPERTY` on an existing key).
    pub wrap_key_bits: Option<u32>,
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

/// True unless `raw` is a seal envelope written without CNG.
pub fn envelope_may_be_cng_sealed(raw: &[u8]) -> bool {
    let envelope = serde_json::from_slice::<SealKeyStoreEnvelope>(raw).ok();
    envelope.is_none_or(|envelope| {
        envelope.wrapping_mode != SealKeyStrength::DpapiFallback
            || envelope.cng_key_name.is_some()
            || envelope.envelope_signature_b64.is_some()
    })
}

/// True unless `raw` is a permaban mirror written without CNG.
pub fn mirror_may_be_cng_sealed(raw: &[u8]) -> bool {
    let mirror = serde_json::from_slice::<PermabanMirrorRecord>(raw).ok();
    mirror
        .is_none_or(|mirror| mirror.cng_key_name.is_some() || mirror.mirror_signature_b64.is_some())
}

/// Validate whether an untrusted on-disk generation falls within the plausible range
/// `1..=MAX_PLAUSIBLE_GENERATION`. Returns `None` for 0 or implausible values (such
/// as a tampered `u64::MAX`) so recovery writes are never permanently overflow-bricked.
pub const fn plausible_generation(generation: u64) -> Option<u64> {
    if generation >= 1 && generation <= MAX_PLAUSIBLE_GENERATION {
        Some(generation)
    } else {
        None
    }
}

/// Compute the strictly monotonic next generation from trusted sources ONLY:
/// `max(tpm_max_generation, verified_signed_generation) + 1`.
/// Callers MUST NEVER pass an unsigned or unverified file `generation` here.
pub fn compute_next_generation(
    tpm_max_generation: Option<u64>,
    verified_signed_generation: Option<u64>,
) -> Result<u64, SealStoreError> {
    let tpm_floor = match tpm_max_generation {
        None => 0,
        Some(g) => plausible_generation(g).ok_or(SealStoreError::CorruptRecord)?,
    };
    let verified_floor = match verified_signed_generation {
        None => 0,
        Some(g) => plausible_generation(g).ok_or(SealStoreError::CorruptRecord)?,
    };
    let next = tpm_floor
        .max(verified_floor)
        .checked_add(1)
        .ok_or(SealStoreError::CorruptRecord)?;
    if next > MAX_PLAUSIBLE_GENERATION {
        return Err(SealStoreError::CorruptRecord);
    }
    Ok(next)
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

/// Canonical domain-separated, length-prefixed transcript signed by `<pinned_base>.auth.g<generation>`
/// for `<store>.permaban-mirror.json`. Sorts the permaban list canonically and
/// length-prefixes every variable field (`cngKey`, `authPubkeySha256`, and each ban).
pub fn canonical_permaban_mirror_transcript(
    record: &PermabanMirrorRecord,
    pinned_cng_base_name: Option<&str>,
) -> Vec<u8> {
    let mut out = String::new();
    out.push_str(PERMABAN_MIRROR_DOMAIN_SEPARATOR);
    out.push('\n');
    out.push_str(&format!("version:{}\n", record.version));
    out.push_str(&format!("gen:{}\n", record.generation));
    let cng_key = pinned_cng_base_name
        .or(record.cng_key_name.as_deref())
        .unwrap_or("");
    push_length_prefixed(&mut out, "cngKey", cng_key);
    out.push_str(&format!(
        "authAlg:{}\n",
        record
            .auth_key_algorithm
            .map(SealAuthAlgorithm::as_str)
            .unwrap_or("none")
    ));
    push_length_prefixed(
        &mut out,
        "authPubkeySha256",
        record.auth_pubkey_sha256_b64.as_deref().unwrap_or(""),
    );
    let mut sorted_bans = record.last_good_permaban.clone();
    sorted_bans.sort_by(|a, b| {
        a.to_ascii_lowercase()
            .cmp(&b.to_ascii_lowercase())
            .then_with(|| a.cmp(b))
    });
    out.push_str(&format!("banCount:{}\n", sorted_bans.len()));
    for ban in &sorted_bans {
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
    if rest.is_empty() || rest.starts_with('0') || !rest.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let gen = rest.parse::<u64>().ok()?;
    (gen >= 1).then_some(gen)
}

/// Case-insensitive deduplicated, canonically sorted union across one or more
/// permaban lists. Used on every fail-closed read so parseable/verified bans from
/// both envelope and mirror are always preserved (bans only narrow posture).
pub fn sorted_union_permabans(lists: &[&[String]]) -> Vec<String> {
    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for list in lists {
        for item in *list {
            if seen.insert(item.to_ascii_lowercase()) {
                out.push(item.clone());
            }
        }
    }
    out.sort_by(|a, b| {
        a.to_ascii_lowercase()
            .cmp(&b.to_ascii_lowercase())
            .then_with(|| a.cmp(b))
    });
    out
}

/// Partition verified bans and additional parseable unverified bans into
/// `(verified_permaban, unverified_permaban, mirrored_permaban)`.
/// Ensures `unverified_permaban` contains ONLY entries absent from
/// `verified_permaban` (case-insensitively), and `mirrored_permaban` is the
/// sorted deduplicated union of both.
pub fn partition_verified_and_unverified_permabans(
    verified: &[String],
    parseable_unverified: &[String],
) -> (Vec<String>, Vec<String>, Vec<String>) {
    let verified_sorted = sorted_union_permabans(&[verified]);
    let verified_lower: std::collections::HashSet<String> = verified_sorted
        .iter()
        .map(|s| s.to_ascii_lowercase())
        .collect();
    let unverified_only: Vec<String> = sorted_union_permabans(&[parseable_unverified])
        .into_iter()
        .filter(|s| !verified_lower.contains(&s.to_ascii_lowercase()))
        .collect();
    let mirrored_union = sorted_union_permabans(&[&verified_sorted, &unverified_only]);
    (verified_sorted, unverified_only, mirrored_union)
}

/// Compute the next generation on the unsigned DPAPI fallback path (`TpmProbeResult::Absent`):
/// - Rejects any implausible unsigned mirror generation (`0` or `> MAX_PLAUSIBLE_GENERATION`)
///   on read as `CorruptRecord`.
/// - On recovery write after a corrupt/implausible unsigned mirror, advances cleanly from
///   local plausible envelope state (or `1` if absent/corrupt). DPAPI generation numbers
///   are unauthenticated.
pub fn compute_dpapi_recovery_generation(
    plausible_mirror_gen: Option<u64>,
    local_envelope_gen: Option<u64>,
) -> Result<u64, SealStoreError> {
    let floor = plausible_mirror_gen
        .and_then(plausible_generation)
        .or_else(|| local_envelope_gen.and_then(plausible_generation))
        .unwrap_or(0);
    let next = floor.checked_add(1).ok_or(SealStoreError::CorruptRecord)?;
    if next > MAX_PLAUSIBLE_GENERATION {
        return Err(SealStoreError::CorruptRecord);
    }
    Ok(next)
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
    if envelope.generation == 0 || envelope.generation > MAX_PLAUSIBLE_GENERATION {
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
    use std::io::ErrorKind;
    use std::path::Path;
    use std::ptr;

    use base64::engine::general_purpose::STANDARD as BASE64;
    use base64::Engine as _;
    use serde::de::DeserializeOwned;
    use windows::core::{BOOL, HRESULT, PCSTR, PCWSTR, PWSTR};
    use windows::Win32::Foundation::{
        CloseHandle, FreeLibrary, LocalFree, APPMODEL_ERROR_NO_PACKAGE, ERROR_INSUFFICIENT_BUFFER,
        ERROR_SUCCESS, HANDLE, HLOCAL, HMODULE, NTE_BAD_KEYSET, NTE_NOT_FOUND, NTE_NO_KEY,
        NTE_NO_MORE_ITEMS, WAIT_ABANDONED, WAIT_OBJECT_0,
    };
    use windows::Win32::Security::Authorization::{
        ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
        ConvertStringSidToSidW, SDDL_REVISION_1,
    };
    use windows::Win32::Security::Cryptography::{
        BCryptGenRandom, CryptProtectData, CryptUnprotectData, NCryptCreatePersistedKey,
        NCryptDecrypt, NCryptDeleteKey, NCryptEncrypt, NCryptEnumKeys, NCryptExportKey,
        NCryptFinalizeKey, NCryptFreeBuffer, NCryptFreeObject, NCryptGetProperty, NCryptKeyName,
        NCryptOpenKey, NCryptOpenStorageProvider, NCryptSetProperty, NCryptSignHash,
        NCryptVerifySignature, BCRYPT_ECCPUBLIC_BLOB, BCRYPT_ECDSA_P384_ALGORITHM,
        BCRYPT_OAEP_PADDING_INFO, BCRYPT_PKCS1_PADDING_INFO, BCRYPT_RSAPUBLIC_BLOB,
        BCRYPT_RSA_ALGORITHM, BCRYPT_SHA256_ALGORITHM, BCRYPT_USE_SYSTEM_PREFERRED_RNG,
        CERT_KEY_SPEC, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB, NCRYPT_ALGORITHM_PROPERTY,
        NCRYPT_ALLOW_DECRYPT_FLAG, NCRYPT_ALLOW_SIGNING_FLAG, NCRYPT_EXPORT_POLICY_PROPERTY,
        NCRYPT_FLAGS, NCRYPT_KEY_HANDLE, NCRYPT_KEY_USAGE_PROPERTY, NCRYPT_LENGTH_PROPERTY,
        NCRYPT_PAD_OAEP_FLAG, NCRYPT_PAD_PKCS1_FLAG, NCRYPT_PROV_HANDLE,
        NCRYPT_SECURITY_DESCR_PROPERTY, NCRYPT_SILENT_FLAG, NCRYPT_UI_POLICY,
        NCRYPT_UI_POLICY_PROPERTY, NCRYPT_UI_PROTECT_KEY_FLAG,
    };
    use windows::Win32::Security::{
        AclSizeInformation, EqualSid, FreeSid, GetAce, GetAclInformation, GetLengthSid,
        GetSecurityDescriptorDacl, GetTokenInformation, IsValidAcl, IsValidSecurityDescriptor,
        IsValidSid, TokenAppContainerSid, ACCESS_ALLOWED_ACE, ACE_HEADER, ACL,
        ACL_SIZE_INFORMATION, DACL_SECURITY_INFORMATION, INHERIT_ONLY_ACE,
        OBJECT_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR, PSID, SECURITY_ATTRIBUTES,
        SECURITY_DESCRIPTOR_RELATIVE, TOKEN_APPCONTAINER_INFORMATION, TOKEN_QUERY,
    };
    use windows::Win32::Storage::Packaging::Appx::{
        GetCurrentPackageFamilyName, GetCurrentPackageFullName,
    };
    use windows::Win32::System::LibraryLoader::{
        GetProcAddress, LoadLibraryExW, LOAD_LIBRARY_SEARCH_SYSTEM32,
    };
    use windows::Win32::System::Threading::{
        CreateMutexW, GetCurrentProcess, OpenProcessToken, ReleaseMutex, WaitForSingleObject,
    };
    use windows::Win32::System::TpmBaseServices::{Tbsi_GetDeviceInfo, TPM_DEVICE_INFO};

    use crate::endpoint::win32_fs::{
        read_private_file_bounded_no_reparse as endpoint_read_bounded_no_reparse,
        verify_path_no_reparse_and_owner_sddl, write_private_file_atomic, BoundedReadError,
    };
    use crate::pipe::server::to_wide_nul;
    use crate::sha256::sha256_bytes;

    use super::{
        apply_cng_key_acl_with_setter, canonical_permaban_mirror_transcript,
        canonical_seal_envelope_transcript, classify_key_acl_posture_from_key_dacl,
        classify_ncrypt_sign_error, classify_ncrypt_verify_error, classify_tpm_key_algorithm,
        classify_tpm_key_algorithm_from_blob, classify_tpm_open_failure,
        classify_ui_policy_get_error, cng_auth_key_name, cng_wrap_key_name, commit_seal_files,
        compute_dpapi_recovery_generation, compute_key_check_value, compute_next_generation,
        constant_time_eq, decode_cng_wrapped_payload, encode_cng_wrapped_payload,
        envelope_may_be_cng_sealed, is_valid_package_sid, mirror_may_be_cng_sealed,
        parse_cng_auth_key_generation, partition_verified_and_unverified_permabans,
        permaban_mirror_path, plausible_generation, reset_seal_store_key_family_with_ops,
        seal_store_mutex_name, select_auth_key_algorithm, select_wrap_key_bit_length,
        sorted_union_permabans, validate_transcript_digest_for_algorithm, validate_write_policy,
        zeroize_bytes, KeyAclPosture, PackageIdentityInfo, PermabanMirrorRecord, ResetTpmProbe,
        SealAuthAlgorithm, SealCommitOps, SealKeyStoreEnvelope, SealKeyStrength, SealResetFailure,
        SealResetOps, SealResetOutcome, SealStoreError, SealStoreReadWithMirror,
        SealStoreWriteOutcome, SignedSealPair, TpmAbsence, UserPresencePolicy, ZeroizingKey,
        CNG_TPM_PROVIDER_NAME, MAX_PLAUSIBLE_GENERATION, MAX_SEAL_STORE_BYTES,
        MAX_TPM_KEY_ENUM_COUNT, PERMABAN_MIRROR_VERSION, SEAL_KEY_LEN_BYTES,
        SEAL_STORE_ENVELOPE_VERSION,
    };

    /// Distinguished outcome of probing the hardware TPM CNG provider so writes
    /// only fall back to DPAPI when TPM hardware is genuinely absent, NEVER on a
    /// transient provider or permission error.
    pub enum TpmProbeResult {
        Available(ProvGuard),
        Absent(TpmAbsence),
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

    /// The result of asking TPM Base Services for the TPM of this host.
    fn query_tbs_device_info() -> u32 {
        let mut info = TPM_DEVICE_INFO::default();
        // SAFETY: `info` is writable for the size passed with it.
        unsafe {
            Tbsi_GetDeviceInfo(
                std::mem::size_of::<TPM_DEVICE_INFO>() as u32,
                ptr::from_mut(&mut info).cast(),
            )
        }
    }

    /// Probe a named CNG Key Storage Provider, separating genuine absence from
    /// transient/unexpected errors so writes fail closed on probe failure.
    pub fn probe_cng_provider_by_name(provider_name: &str) -> TpmProbeResult {
        let name = to_wide_nul(provider_name);
        let mut handle = NCRYPT_PROV_HANDLE::default();
        // SAFETY: `name` is NUL-terminated UTF-16; `handle` is owned by ProvGuard.
        match unsafe { NCryptOpenStorageProvider(&mut handle, PCWSTR(name.as_ptr()), 0) } {
            Ok(()) => TpmProbeResult::Available(ProvGuard(handle)),
            Err(err) => classify_tpm_open_failure(err.code().0 as u32, query_tbs_device_info)
                .map_or(TpmProbeResult::TransientError, TpmProbeResult::Absent),
        }
    }

    /// `probe` for the store at `seal_store_path`. A TPM that TBS does not find counts as
    /// absent only when no file there may have been sealed by CNG. Otherwise the TPM may
    /// be switched off, and the store must not move to DPAPI.
    pub(crate) fn probe_for_store(
        probe: fn() -> TpmProbeResult,
        seal_store_path: &Path,
        owner_sid: &str,
    ) -> TpmProbeResult {
        match probe() {
            TpmProbeResult::Absent(TpmAbsence::DeviceNotFound)
                if store_may_be_cng_sealed(seal_store_path, owner_sid) =>
            {
                TpmProbeResult::TransientError
            }
            other => other,
        }
    }

    /// True when the envelope or its mirror may have been sealed by CNG, which a file
    /// that cannot be read or parsed may be.
    fn store_may_be_cng_sealed(seal_store_path: &Path, owner_sid: &str) -> bool {
        let may_be =
            |path: &Path, cng_sealed: fn(&[u8]) -> bool| match endpoint_read_bounded_no_reparse(
                path,
                owner_sid,
                MAX_SEAL_STORE_BYTES,
            ) {
                Ok(raw) => cng_sealed(&raw),
                Err(BoundedReadError::NotFound) => false,
                Err(_) => true,
            };
        may_be(seal_store_path, envelope_may_be_cng_sealed)
            || may_be(
                &permaban_mirror_path(seal_store_path),
                mirror_may_be_cng_sealed,
            )
    }

    /// Probe the hardware TPM CNG Key Storage Provider, separating genuine absence
    /// from transient/unexpected errors so writes fail closed on probe failure.
    pub fn probe_tpm_provider() -> TpmProbeResult {
        probe_cng_provider_by_name(CNG_TPM_PROVIDER_NAME)
    }

    fn open_tpm_provider() -> Result<ProvGuard, SealStoreError> {
        match probe_tpm_provider() {
            TpmProbeResult::Available(prov) => Ok(prov),
            TpmProbeResult::Absent(_) | TpmProbeResult::TransientError => {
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

    fn export_public_key_blob(
        key: NCRYPT_KEY_HANDLE,
        blob_type: windows::core::PCWSTR,
    ) -> Result<Vec<u8>, SealStoreError> {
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
        Ok(blob)
    }

    fn export_public_key_sha256(
        key: NCRYPT_KEY_HANDLE,
        alg: SealAuthAlgorithm,
    ) -> Result<[u8; 32], SealStoreError> {
        let blob_type = match alg {
            SealAuthAlgorithm::EcdsaP384 | SealAuthAlgorithm::EcdsaP256 => BCRYPT_ECCPUBLIC_BLOB,
            SealAuthAlgorithm::Rsa3072Pkcs1Sha256 | SealAuthAlgorithm::RsaPkcs1Sha256 => {
                BCRYPT_RSAPUBLIC_BLOB
            }
        };
        let blob = export_public_key_blob(key, blob_type)?;
        Ok(sha256_bytes(&blob))
    }

    fn open_or_create_tpm_wrap_key(
        prov: &ProvGuard,
        wrap_name: &str,
        owner_sid: Option<&str>,
    ) -> Result<(KeyGuard, Option<u32>), SealStoreError> {
        let key_wide = to_wide_nul(wrap_name);
        let mut key = NCRYPT_KEY_HANDLE::default();
        // SAFETY: attempts to open existing persisted wrapping key (2048-bit or 3072-bit).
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
            let guard = KeyGuard(key);
            let bits = query_tpm_key_bits(guard.0);
            return Ok((guard, bits));
        }

        // Prefer RSA-3072 OAEP wrapping key; fall back to RSA-2048 if older TPM 2.0
        // hardware rejects 3072-bit key creation. Surface the selected bit length
        // to callers so RSA-2048 fallback is never silently hidden.
        let (guard, bits) = select_wrap_key_bit_length(|key_bits| {
            let mut candidate = NCRYPT_KEY_HANDLE::default();
            // SAFETY: creates a new non-exportable RSA OAEP wrapping key in TPM PCP.
            unsafe {
                NCryptCreatePersistedKey(
                    prov.0,
                    &mut candidate,
                    BCRYPT_RSA_ALGORITHM,
                    PCWSTR(key_wide.as_ptr()),
                    CERT_KEY_SPEC(0),
                    NCRYPT_FLAGS(0),
                )
            }
            .map_err(|_| SealStoreError::ProviderUnavailable)?;
            let guard = KeyGuard(candidate);

            // SAFETY: sets RSA modulus bit length prior to finalization.
            unsafe {
                NCryptSetProperty(
                    guard.0.into(),
                    NCRYPT_LENGTH_PROPERTY,
                    &key_bits.to_ne_bytes(),
                    NCRYPT_FLAGS(0),
                )
            }
            .map_err(|_| SealStoreError::ProviderUnavailable)?;

            set_key_usage(guard.0, NCRYPT_ALLOW_DECRYPT_FLAG)?;
            set_non_exportable(guard.0)?;
            if let Some(sid) = owner_sid {
                let _ = apply_msix_key_acl_if_packaged(guard.0, sid)?;
            }

            // SAFETY: finalizes the TPM-resident wrapping key.
            unsafe { NCryptFinalizeKey(guard.0, NCRYPT_FLAGS(0)) }
                .map_err(|_| SealStoreError::ProviderUnavailable)?;
            Ok(guard)
        })?;
        Ok((guard, Some(bits)))
    }

    fn create_tpm_auth_key(
        prov: &ProvGuard,
        auth_name: &str,
        user_presence: UserPresencePolicy,
        owner_sid: Option<&str>,
    ) -> Result<(KeyGuard, SealAuthAlgorithm, UserPresencePolicy), SealStoreError> {
        let key_wide = to_wide_nul(auth_name);

        // Prefer TPM-native ECDSA-P384 (paired with SHA-384), falling back to
        // RSA-3072 (paired with SHA-256). Legacy P-256 and RSA-2048 are never
        // selected for newly generated auth keys.
        let ((guard, effective_up), alg) = select_auth_key_algorithm(|candidate_alg| {
            let mut handle = NCRYPT_KEY_HANDLE::default();
            let cng_alg = match candidate_alg {
                SealAuthAlgorithm::EcdsaP384 => BCRYPT_ECDSA_P384_ALGORITHM,
                SealAuthAlgorithm::Rsa3072Pkcs1Sha256 => BCRYPT_RSA_ALGORITHM,
                SealAuthAlgorithm::EcdsaP256 | SealAuthAlgorithm::RsaPkcs1Sha256 => {
                    return Err(SealStoreError::ProviderUnavailable);
                }
            };
            // SAFETY: creates a non-exportable signing key inside TPM PCP.
            unsafe {
                NCryptCreatePersistedKey(
                    prov.0,
                    &mut handle,
                    cng_alg,
                    PCWSTR(key_wide.as_ptr()),
                    CERT_KEY_SPEC(0),
                    NCRYPT_FLAGS(0),
                )
            }
            .map_err(|_| SealStoreError::ProviderUnavailable)?;
            let guard = KeyGuard(handle);

            if candidate_alg == SealAuthAlgorithm::Rsa3072Pkcs1Sha256 {
                let key_bits: u32 = 3072;
                // SAFETY: sets RSA modulus bit length to 3072 prior to finalization.
                unsafe {
                    NCryptSetProperty(
                        guard.0.into(),
                        NCRYPT_LENGTH_PROPERTY,
                        &key_bits.to_ne_bytes(),
                        NCRYPT_FLAGS(0),
                    )
                }
                .map_err(|_| SealStoreError::ProviderUnavailable)?;
            }

            set_key_usage(guard.0, NCRYPT_ALLOW_SIGNING_FLAG)?;
            set_non_exportable(guard.0)?;
            if let Some(sid) = owner_sid {
                let _ = apply_msix_key_acl_if_packaged(guard.0, sid)?;
            }
            let effective_up = apply_user_presence_policy(guard.0, user_presence)?;
            let finalize_flags = if effective_up == UserPresencePolicy::Required {
                NCRYPT_FLAGS(0)
            } else {
                NCRYPT_SILENT_FLAG
            };
            // SAFETY: finalizes TPM-resident signing key.
            unsafe { NCryptFinalizeKey(guard.0, finalize_flags) }
                .map_err(|_| SealStoreError::ProviderUnavailable)?;
            Ok((guard, effective_up))
        })?;
        Ok((guard, alg, effective_up))
    }

    fn sign_digest_with_tpm_key(
        key: NCRYPT_KEY_HANDLE,
        alg: SealAuthAlgorithm,
        digest: &[u8],
        effective_user_presence: UserPresencePolicy,
    ) -> Result<Vec<u8>, SealStoreError> {
        validate_transcript_digest_for_algorithm(alg, digest)?;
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
            SealAuthAlgorithm::EcdsaP384 | SealAuthAlgorithm::EcdsaP256 => (None, base_flags),
            SealAuthAlgorithm::Rsa3072Pkcs1Sha256 | SealAuthAlgorithm::RsaPkcs1Sha256 => (
                Some((&pkcs1 as *const BCRYPT_PKCS1_PADDING_INFO).cast::<c_void>()),
                NCRYPT_FLAGS(base_flags.0 | NCRYPT_PAD_PKCS1_FLAG.0),
            ),
        };
        // SAFETY: queries required signature buffer size.
        unsafe { NCryptSignHash(key, pad_ptr, digest, None, &mut sig_len, flags) }
            .map_err(|err| classify_ncrypt_sign_error(err.code().0 as u32))?;
        let mut sig = vec![0u8; sig_len as usize];
        // SAFETY: produces signature into `sig`.
        unsafe { NCryptSignHash(key, pad_ptr, digest, Some(&mut sig), &mut sig_len, flags) }
            .map_err(|err| classify_ncrypt_sign_error(err.code().0 as u32))?;
        sig.truncate(sig_len as usize);
        Ok(sig)
    }

    struct HandleGuard(HANDLE);
    impl Drop for HandleGuard {
        fn drop(&mut self) {
            if !self.0.is_invalid() {
                // SAFETY: `self.0` was opened by OpenProcessToken.
                let _ = unsafe { CloseHandle(self.0) };
            }
        }
    }

    struct ModuleGuard(HMODULE);
    impl Drop for ModuleGuard {
        fn drop(&mut self) {
            if !self.0.is_invalid() {
                // SAFETY: `self.0` was loaded by LoadLibraryExW.
                let _ = unsafe { FreeLibrary(self.0) };
            }
        }
    }

    struct LocalSdGuard(PSECURITY_DESCRIPTOR);
    impl Drop for LocalSdGuard {
        fn drop(&mut self) {
            if !self.0 .0.is_null() {
                // SAFETY: allocated by ConvertStringSecurityDescriptorToSecurityDescriptorW.
                let _ = unsafe { LocalFree(Some(HLOCAL(self.0 .0))) };
            }
        }
    }

    fn sid_to_string_owned(sid: PSID) -> Option<String> {
        if sid.is_invalid() {
            return None;
        }
        let mut wide = PWSTR::null();
        // SAFETY: `ConvertSidToStringSidW` allocates `wide` freed via `LocalFree`.
        if unsafe { ConvertSidToStringSidW(sid, &mut wide) }.is_err() || wide.is_null() {
            return None;
        }
        let parsed = unsafe { wide.to_string() }.ok();
        // SAFETY: `wide.0` was allocated by ConvertSidToStringSidW.
        let _ = unsafe { LocalFree(Some(HLOCAL(wide.0.cast::<c_void>()))) };
        parsed
    }

    fn query_current_package_string(
        query_fn: unsafe fn(*mut u32, Option<PWSTR>) -> windows::Win32::Foundation::WIN32_ERROR,
    ) -> Option<String> {
        let mut len: u32 = 0;
        // SAFETY: length query passes None buffer with len = 0.
        let first = unsafe { query_fn(&mut len, None) };
        if first == APPMODEL_ERROR_NO_PACKAGE || first != ERROR_INSUFFICIENT_BUFFER || len == 0 {
            return None;
        }
        let mut buf = vec![0u16; len as usize];
        // SAFETY: `buf` has space for `len` UTF-16 code units.
        let second = unsafe { query_fn(&mut len, Some(PWSTR(buf.as_mut_ptr()))) };
        if second != ERROR_SUCCESS {
            return None;
        }
        let nul_pos = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        let s = String::from_utf16(&buf[..nul_pos]).ok()?;
        let trimmed = s.trim();
        (!trimmed.is_empty()).then(|| trimmed.to_string())
    }

    fn query_token_app_container_sid() -> Option<String> {
        let mut token = HANDLE::default();
        // SAFETY: queries current process token with TOKEN_QUERY only.
        unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) }.ok()?;
        let guard = HandleGuard(token);
        let mut needed: u32 = 0;
        let _ = unsafe { GetTokenInformation(guard.0, TokenAppContainerSid, None, 0, &mut needed) };
        if needed < std::mem::size_of::<TOKEN_APPCONTAINER_INFORMATION>() as u32 || needed > 4096 {
            return None;
        }
        let mut aligned = vec![0usize; (needed as usize).div_ceil(std::mem::size_of::<usize>())];
        let mut written: u32 = 0;
        // SAFETY: `aligned` is usize-aligned and sized for `needed` bytes.
        unsafe {
            GetTokenInformation(
                guard.0,
                TokenAppContainerSid,
                Some(aligned.as_mut_ptr().cast::<c_void>()),
                needed,
                &mut written,
            )
        }
        .ok()?;
        if (written as usize) < std::mem::size_of::<TOKEN_APPCONTAINER_INFORMATION>() {
            return None;
        }
        // SAFETY: `aligned` holds a valid TOKEN_APPCONTAINER_INFORMATION structure.
        let info = unsafe { &*(aligned.as_ptr().cast::<TOKEN_APPCONTAINER_INFORMATION>()) };
        sid_to_string_owned(info.TokenAppContainer)
    }

    fn derive_package_family_sid(package_family_name: &str) -> Option<String> {
        let dll = to_wide_nul("userenv.dll");
        // SAFETY: loads system DLL strictly from System32 to avoid search-order hijacking.
        let module =
            unsafe { LoadLibraryExW(PCWSTR(dll.as_ptr()), None, LOAD_LIBRARY_SEARCH_SYSTEM32) }
                .ok()?;
        let _mod_guard = ModuleGuard(module);
        // SAFETY: resolves standard userenv export by ASCII NUL-terminated name.
        let proc = unsafe {
            GetProcAddress(
                module,
                PCSTR(
                    c"DeriveAppContainerSidFromAppContainerName"
                        .as_ptr()
                        .cast::<u8>(),
                ),
            )
        }?;
        type DeriveFn = unsafe extern "system" fn(PCWSTR, *mut PSID) -> HRESULT;
        // SAFETY: signature matches Win32 DeriveAppContainerSidFromAppContainerName.
        let derive_fn: DeriveFn = unsafe { std::mem::transmute(proc) };
        let pfn_wide = to_wide_nul(package_family_name);
        let mut sid = PSID::default();
        // SAFETY: `pfn_wide` is NUL-terminated UTF-16; returned SID is freed via FreeSid.
        let hr = unsafe { derive_fn(PCWSTR(pfn_wide.as_ptr()), &mut sid) };
        if hr.is_err() || sid.is_invalid() {
            return None;
        }
        let sid_str = sid_to_string_owned(sid);
        // SAFETY: `sid` was allocated by DeriveAppContainerSidFromAppContainerName.
        let _ = unsafe { FreeSid(sid) };
        sid_str
    }

    /// Detect whether the current process runs under a verified Windows MSIX
    /// package identity (`GetCurrentPackageFullName`, `GetCurrentPackageFamilyName`,
    /// and token AppContainer SID or derived package-family SID). Returns `None`
    /// cleanly on unpackaged dev hosts (`APPMODEL_ERROR_NO_PACKAGE`).
    pub fn detect_msix_package_identity() -> Option<PackageIdentityInfo> {
        let full_name = query_current_package_string(GetCurrentPackageFullName)?;
        let family_name = query_current_package_string(GetCurrentPackageFamilyName)?;
        let package_sid =
            query_token_app_container_sid().or_else(|| derive_package_family_sid(&family_name))?;
        if !is_valid_package_sid(&package_sid) {
            return None;
        }
        Some(PackageIdentityInfo {
            package_full_name: full_name,
            package_family_name: family_name,
            package_sid,
        })
    }

    struct LocalSidGuard(PSID);
    impl Drop for LocalSidGuard {
        fn drop(&mut self) {
            if !self.0.is_invalid() {
                // SAFETY: allocated by ConvertStringSidToSidW.
                let _ = unsafe { LocalFree(Some(HLOCAL(self.0 .0))) };
            }
        }
    }

    const ACCESS_ALLOWED_ACE_TYPE_VALUE: u8 = 0;

    /// Inspect an open CNG key's actual persisted `NCRYPT_SECURITY_DESCR_PROPERTY`
    /// DACL and return `Some(true)` if an `ACCESS_ALLOWED_ACE` names `expected_sid`,
    /// `Some(false)` if the DACL is readable and does NOT name `expected_sid`, or
    /// `None` if the key security descriptor cannot be queried.
    fn key_dacl_contains_sid(key: NCRYPT_KEY_HANDLE, expected_sid: &str) -> Option<bool> {
        let sid_wide = to_wide_nul(expected_sid);
        let mut target_sid = PSID::default();
        // SAFETY: converts validated SID string to binary SID freed by LocalSidGuard.
        unsafe { ConvertStringSidToSidW(PCWSTR(sid_wide.as_ptr()), &mut target_sid) }.ok()?;
        let target_guard = LocalSidGuard(target_sid);
        if target_guard.0.is_invalid() {
            return None;
        }

        let mut needed: u32 = 0;
        // SAFETY: queries required byte length for NCRYPT_SECURITY_DESCR_PROPERTY DACL.
        unsafe {
            NCryptGetProperty(
                key.into(),
                NCRYPT_SECURITY_DESCR_PROPERTY,
                None,
                &mut needed,
                DACL_SECURITY_INFORMATION,
            )
        }
        .ok()?;
        if needed == 0 || needed > 16 * 1024 {
            return None;
        }
        let mut aligned = vec![0usize; (needed as usize).div_ceil(std::mem::size_of::<usize>())];
        let byte_len = aligned.len() * std::mem::size_of::<usize>();
        let mut written: u32 = 0;
        // SAFETY: `aligned` is usize-aligned and valid writable memory for `byte_len` bytes.
        let bytes =
            unsafe { std::slice::from_raw_parts_mut(aligned.as_mut_ptr().cast::<u8>(), byte_len) };
        // SAFETY: reads key's actual DACL security descriptor into `aligned`.
        unsafe {
            NCryptGetProperty(
                key.into(),
                NCRYPT_SECURITY_DESCR_PROPERTY,
                Some(bytes),
                &mut written,
                DACL_SECURITY_INFORMATION,
            )
        }
        .ok()?;
        if (written as usize) < std::mem::size_of::<SECURITY_DESCRIPTOR_RELATIVE>() {
            return None;
        }

        let sd = PSECURITY_DESCRIPTOR(aligned.as_mut_ptr().cast::<c_void>());
        // SAFETY: `sd` points to at least `size_of::<SECURITY_DESCRIPTOR_RELATIVE>()` bytes returned by NCryptGetProperty.
        if !unsafe { IsValidSecurityDescriptor(sd) }.as_bool() {
            return None;
        }
        let mut dacl_present = BOOL(0);
        let mut dacl_ptr: *mut ACL = ptr::null_mut();
        let mut dacl_defaulted = BOOL(0);
        // SAFETY: `sd` points to a self-relative SECURITY_DESCRIPTOR returned by NCryptGetProperty.
        unsafe {
            GetSecurityDescriptorDacl(sd, &mut dacl_present, &mut dacl_ptr, &mut dacl_defaulted)
        }
        .ok()?;
        if !dacl_present.as_bool() || dacl_ptr.is_null() {
            return Some(false);
        }
        // SAFETY: `dacl_ptr` is non-null inside validated `sd`.
        if !unsafe { IsValidAcl(dacl_ptr) }.as_bool() {
            return None;
        }

        let mut size_info = ACL_SIZE_INFORMATION::default();
        // SAFETY: `dacl_ptr` is a valid ACL inside `aligned`.
        unsafe {
            GetAclInformation(
                dacl_ptr,
                (&mut size_info as *mut ACL_SIZE_INFORMATION).cast::<c_void>(),
                std::mem::size_of::<ACL_SIZE_INFORMATION>() as u32,
                AclSizeInformation,
            )
        }
        .ok()?;

        let sid_offset = std::mem::offset_of!(ACCESS_ALLOWED_ACE, SidStart);
        for idx in 0..size_info.AceCount {
            let mut ace_ptr: *mut c_void = ptr::null_mut();
            // SAFETY: `idx < size_info.AceCount` within valid `dacl_ptr`.
            if unsafe { GetAce(dacl_ptr, idx, &mut ace_ptr) }.is_err() || ace_ptr.is_null() {
                return None;
            }
            // SAFETY: every ACE starts with `ACE_HEADER`.
            let header = unsafe { &*(ace_ptr.cast::<ACE_HEADER>()) };
            if header.AceType != ACCESS_ALLOWED_ACE_TYPE_VALUE {
                continue;
            }
            if (u32::from(header.AceFlags) & INHERIT_ONLY_ACE.0) != 0 {
                continue;
            }
            if (header.AceSize as usize) < std::mem::size_of::<ACCESS_ALLOWED_ACE>() {
                return None;
            }
            // SAFETY: `AceType == ACCESS_ALLOWED_ACE_TYPE` and `AceSize >= size_of::<ACCESS_ALLOWED_ACE>()`.
            let allowed_ace = unsafe { &*(ace_ptr.cast::<ACCESS_ALLOWED_ACE>()) };
            if allowed_ace.Mask == 0 {
                continue;
            }
            let ace_sid = PSID(
                (&allowed_ace.SidStart as *const u32)
                    .cast::<c_void>()
                    .cast_mut(),
            );
            // SAFETY: `ace_sid` points to the trustee SID inside the ACE.
            if !unsafe { IsValidSid(ace_sid) }.as_bool() {
                return None;
            }
            let trustee_len = unsafe { GetLengthSid(ace_sid) } as usize;
            if (header.AceSize as usize) < sid_offset.saturating_add(trustee_len) {
                return None;
            }
            // SAFETY: both `ace_sid` and `target_guard.0` passed `IsValidSid`.
            if unsafe { EqualSid(ace_sid, target_guard.0) }.is_ok() {
                return Some(true);
            }
        }
        Some(false)
    }

    fn open_tpm_key_silent_optional(prov: &ProvGuard, key_name: &str) -> Option<KeyGuard> {
        let key_wide = to_wide_nul(key_name);
        let mut key = NCRYPT_KEY_HANDLE::default();
        // SAFETY: opens existing persisted key silently strictly for DACL inspection.
        unsafe {
            NCryptOpenKey(
                prov.0,
                &mut key,
                PCWSTR(key_wide.as_ptr()),
                CERT_KEY_SPEC(0),
                NCRYPT_SILENT_FLAG,
            )
        }
        .ok()?;
        Some(KeyGuard(key))
    }

    /// Report the active CNG key ACL posture honestly by inspecting the ACTUAL
    /// persisted `<pinned_cng_base_name>.wrap` and active `<pinned_cng_base_name>.auth.g<n>`
    /// keys' `NCRYPT_SECURITY_DESCR_PROPERTY` DACLs:
    /// - Returns `MsixPackageAcl` ONLY when running packaged AND BOTH keys exist AND
    ///   BOTH keys' actual DACLs carry the MSIX package-identity SID (note: this means
    ///   only that the key ACL names the package identity, NOT same-user isolation).
    /// - Returns `UnpackagedSameUser` when unpackaged OR when existing keys do not
    ///   carry the package-identity SID (for example legacy keys created before W3b2).
    /// - Returns `Unknown` when packaged but keys are absent or DACLs are unreadable.
    pub fn detect_key_acl_posture_for_family(pinned_cng_base_name: &str) -> KeyAclPosture {
        let Some(pkg) = detect_msix_package_identity() else {
            return KeyAclPosture::UnpackagedSameUser;
        };
        let Ok(prov) = open_tpm_provider() else {
            return KeyAclPosture::Unknown;
        };
        let wrap_name = cng_wrap_key_name(pinned_cng_base_name);
        let wrap_has_pkg = open_tpm_key_silent_optional(&prov, &wrap_name)
            .and_then(|k| key_dacl_contains_sid(k.0, &pkg.package_sid));
        let auth_has_pkg = enumerate_tpm_auth_generations_in_prov(&prov, pinned_cng_base_name)
            .ok()
            .and_then(|gens| gens.into_iter().last())
            .and_then(|(_, auth_name)| open_tpm_key_silent_optional(&prov, &auth_name))
            .and_then(|k| key_dacl_contains_sid(k.0, &pkg.package_sid));
        classify_key_acl_posture_from_key_dacl(Some(&pkg.package_sid), wrap_has_pkg, auth_has_pkg)
    }

    /// Query the persisted `<pinned_cng_base_name>.wrap` RSA modulus bit length
    /// (for example `Some(3072)` or `Some(2048)` on TPM 2.0 fallback) without
    /// creating a key. Returns `None` if the TPM provider or wrapping key cannot
    /// be opened or omits `NCRYPT_LENGTH_PROPERTY`.
    pub fn detect_wrap_key_bits_for_family(pinned_cng_base_name: &str) -> Option<u32> {
        let prov = open_tpm_provider().ok()?;
        let wrap_name = cng_wrap_key_name(pinned_cng_base_name);
        let key = open_tpm_key_silent_optional(&prov, &wrap_name)?;
        query_tpm_key_bits(key.0)
    }

    /// When running packaged with MSIX package identity, apply the protected CNG
    /// key security descriptor (`NCRYPT_SECURITY_DESCR_PROPERTY`) naming both the
    /// user owner SID (required by PCP) and the package-identity SID before
    /// `NCryptFinalizeKey`. Fails closed (`ProviderUnavailable`) if `NCryptSetProperty`
    /// fails. Unpackaged dev hosts keep the standard user-only PCP ACL cleanly.
    fn apply_msix_key_acl_if_packaged(
        key: NCRYPT_KEY_HANDLE,
        owner_sid: &str,
    ) -> Result<KeyAclPosture, SealStoreError> {
        let pkg = detect_msix_package_identity();
        apply_cng_key_acl_with_setter(
            owner_sid,
            pkg.as_ref().map(|p| p.package_sid.as_str()),
            |sddl| {
                let sddl_wide = to_wide_nul(sddl);
                let mut sd = PSECURITY_DESCRIPTOR(ptr::null_mut());
                let mut sd_len: u32 = 0;
                // SAFETY: converts validated SDDL to a self-relative binary security descriptor.
                unsafe {
                    ConvertStringSecurityDescriptorToSecurityDescriptorW(
                        PCWSTR(sddl_wide.as_ptr()),
                        SDDL_REVISION_1,
                        &mut sd,
                        Some(&mut sd_len),
                    )
                }
                .map_err(|_| SealStoreError::UntrustedSealStore)?;
                let sd_guard = LocalSdGuard(sd);
                if sd_guard.0 .0.is_null() || sd_len == 0 || sd_len > 16 * 1024 {
                    return Err(SealStoreError::UntrustedSealStore);
                }
                // SAFETY: `sd_guard.0.0` is valid for `sd_len` bytes until `sd_guard` drops.
                let sd_bytes = unsafe {
                    std::slice::from_raw_parts(sd_guard.0 .0.cast::<u8>(), sd_len as usize)
                };
                // SAFETY: sets the DACL security descriptor on the unfinalized CNG key.
                // Do NOT OR in `PROTECTED_DACL_SECURITY_INFORMATION` (0x8000_0000),
                // which collides with `NCRYPT_PERSIST_FLAG` in `NCryptSetProperty`.
                unsafe {
                    NCryptSetProperty(
                        key.into(),
                        NCRYPT_SECURITY_DESCR_PROPERTY,
                        sd_bytes,
                        NCRYPT_FLAGS(DACL_SECURITY_INFORMATION.0),
                    )
                }
                .map_err(|_| SealStoreError::ProviderUnavailable)
            },
        )
    }

    fn query_tpm_key_bits(key: NCRYPT_KEY_HANDLE) -> Option<u32> {
        let mut bits_buf = [0u8; 4];
        let mut written: u32 = 0;
        // SAFETY: reads 4-byte NCRYPT_LENGTH_PROPERTY into `bits_buf`.
        let res = unsafe {
            NCryptGetProperty(
                key.into(),
                NCRYPT_LENGTH_PROPERTY,
                Some(&mut bits_buf),
                &mut written,
                OBJECT_SECURITY_INFORMATION(0),
            )
        };
        if res.is_ok() && written == 4 {
            Some(u32::from_ne_bytes(bits_buf))
        } else {
            None
        }
    }

    fn query_tpm_key_algorithm(
        key: NCRYPT_KEY_HANDLE,
    ) -> Result<SealAuthAlgorithm, SealStoreError> {
        let mut buf = vec![0u8; 128];
        let mut written: u32 = 0;
        // SAFETY: reads UTF-16 NUL-terminated NCRYPT_ALGORITHM_PROPERTY into `buf`.
        let prop_res = unsafe {
            NCryptGetProperty(
                key.into(),
                NCRYPT_ALGORITHM_PROPERTY,
                Some(&mut buf),
                &mut written,
                OBJECT_SECURITY_INFORMATION(0),
            )
        };
        let key_bits = query_tpm_key_bits(key);
        if prop_res.is_ok() {
            let byte_len = (written as usize).min(buf.len());
            if byte_len >= 2 && byte_len.is_multiple_of(2) {
                let u16s: Vec<u16> = buf[..byte_len]
                    .as_chunks::<2>()
                    .0
                    .iter()
                    .map(|c| u16::from_le_bytes(*c))
                    .collect();
                let nul_pos = u16s.iter().position(|&c| c == 0).unwrap_or(u16s.len());
                if let Ok(alg) = String::from_utf16(&u16s[..nul_pos]) {
                    if let Some(resolved) = classify_tpm_key_algorithm(Some(alg.as_str()), key_bits)
                    {
                        return Ok(resolved);
                    }
                }
            }
        }
        // Fallback: inspect exported public-key blob header magic and exact curve/modulus size
        // (handles PCP drivers that omit NCRYPT_ALGORITHM_PROPERTY or NCRYPT_LENGTH_PROPERTY).
        let ecc_blob = export_public_key_blob(key, BCRYPT_ECCPUBLIC_BLOB).ok();
        let rsa_blob = if ecc_blob.is_none() {
            export_public_key_blob(key, BCRYPT_RSAPUBLIC_BLOB).ok()
        } else {
            None
        };
        classify_tpm_key_algorithm_from_blob(ecc_blob.as_deref(), rsa_blob.as_deref())
            .ok_or(SealStoreError::AuthenticationFailed)
    }

    /// Default bounded wait timeout when acquiring the per-state-directory
    /// cross-process seal-store mutation mutex.
    pub const DEFAULT_SEAL_STORE_LOCK_TIMEOUT_MS: u32 = 10_000;

    /// RAII guard for the per-user, per-state-directory Win32 named mutex
    /// (`Local\BrowxaiSealStore_<sha256_16hex>`, `O:<sid>D:P(A;;GA;;;<sid>)`)
    /// serializing concurrent `seal-write`, `seal-rotate`, and `seal-reset-family`
    /// mutations across processes and threads.
    pub struct SealStoreMutationLock {
        handle: HANDLE,
    }

    impl Drop for SealStoreMutationLock {
        fn drop(&mut self) {
            if !self.handle.is_invalid() {
                // SAFETY: `self.handle` is owned by this guard after WaitForSingleObject succeeded.
                let _ = unsafe { ReleaseMutex(self.handle) };
                let _ = unsafe { CloseHandle(self.handle) };
            }
        }
    }

    /// Acquire the per-user, per-state-directory Win32 named mutex using the
    /// default bounded timeout (`DEFAULT_SEAL_STORE_LOCK_TIMEOUT_MS`).
    pub fn acquire_seal_store_mutation_lock(
        owner_sid: &str,
        state_dir: &Path,
    ) -> Result<SealStoreMutationLock, SealStoreError> {
        acquire_seal_store_mutation_lock_with_timeout(
            owner_sid,
            state_dir,
            DEFAULT_SEAL_STORE_LOCK_TIMEOUT_MS,
        )
    }

    /// Acquire the per-user, per-state-directory Win32 named mutex with an
    /// explicit millisecond timeout, failing closed with `LockedOrUnreadable`
    /// on contention timeout or mutex creation failure.
    pub fn acquire_seal_store_mutation_lock_with_timeout(
        owner_sid: &str,
        state_dir: &Path,
        timeout_ms: u32,
    ) -> Result<SealStoreMutationLock, SealStoreError> {
        let mutex_name = seal_store_mutex_name(owner_sid, state_dir)?;
        let (sddl, _) = super::build_cng_key_acl_sddl(owner_sid, None)?;
        let sddl_wide = to_wide_nul(&sddl);
        let mut sd = PSECURITY_DESCRIPTOR(ptr::null_mut());
        // SAFETY: converts validated user-only SDDL to binary SD freed by LocalSdGuard.
        unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                PCWSTR(sddl_wide.as_ptr()),
                SDDL_REVISION_1,
                &mut sd,
                None,
            )
        }
        .map_err(|_| SealStoreError::UntrustedSealStore)?;
        let sd_guard = LocalSdGuard(sd);

        let sa = SECURITY_ATTRIBUTES {
            nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: sd_guard.0 .0,
            bInheritHandle: BOOL(0),
        };
        let name_wide = to_wide_nul(&mutex_name);
        // SAFETY: creates or opens the session-local private-DACL named mutex.
        let handle = unsafe { CreateMutexW(Some(&sa), false, PCWSTR(name_wide.as_ptr())) }
            .map_err(|_| SealStoreError::LockedOrUnreadable)?;
        if handle.is_invalid() {
            return Err(SealStoreError::LockedOrUnreadable);
        }

        // SAFETY: bounded wait on valid mutex handle; WAIT_ABANDONED recovers cleanly from a crashed holder.
        let wait = unsafe { WaitForSingleObject(handle, timeout_ms) };
        if wait == WAIT_OBJECT_0 || wait == WAIT_ABANDONED {
            Ok(SealStoreMutationLock { handle })
        } else {
            // SAFETY: mutex not acquired; close handle without releasing.
            let _ = unsafe { CloseHandle(handle) };
            Err(SealStoreError::LockedOrUnreadable)
        }
    }

    /// Sign and verify a fresh 32-byte CSPRNG challenge with the highest-generation
    /// `<base_name>.auth.g<generation>` key in TPM PCP before key-family deletion.
    ///
    /// Fail-closed user-presence requirement:
    /// - Strictly requires `NCRYPT_UI_PROTECT_KEY_FLAG` on the highest auth key
    ///   (`verify_ui_protect_policy_on_key`). If the key lacks UI protection, refuses
    ///   immediately with `SealStoreError::UserPresenceRequired` and deletes ZERO keys.
    /// - Always signs WITHOUT `NCRYPT_SILENT_FLAG` (`UserPresencePolicy::Required`).
    /// - Returns `Ok(true)` (`ui_protected_key_signed = true`) ONLY after the
    ///   signature verifies from that UI-protected key. This records CNG policy +
    ///   non-silent invocation, NOT direct proof that an interactive OS UI dialog
    ///   was rendered (a provider could satisfy it silently, and same-user native
    ///   code can invoke CNG directly).
    /// - `NCRYPT_WINDOW_HANDLE_PROPERTY` note: `seal-reset-family` accepts zero CLI
    ///   args, so any CNG UI prompt appears unparented while W3c `TpmResetDialog`
    ///   parents Windows Hello (`WindowsOwnerAuthenticator`). In Session 0 or
    ///   headless contexts without interactive desktop access, CNG `NCryptSignHash`
    ///   without `NCRYPT_SILENT_FLAG` fails fast (e.g. `NTE_SILENT_CONTEXT` /
    ///   `ERROR_ACCESS_DENIED`) and deletes zero keys; interactive UI-protected
    ///   key prompting is verified in W3d manual QA.
    fn sign_and_verify_reset_challenge_in_prov(
        prov: &ProvGuard,
        base_name: &str,
        generation: u64,
        challenge: &[u8; 32],
    ) -> Result<bool, SealStoreError> {
        let auth_name = cng_auth_key_name(base_name, generation);
        let key_wide = to_wide_nul(&auth_name);
        let mut key = NCRYPT_KEY_HANDLE::default();
        // SAFETY: opens the highest-generation auth key without NCRYPT_SILENT_FLAG
        // so UI-protected keys enforce OS user consent on NCryptSignHash.
        unsafe {
            NCryptOpenKey(
                prov.0,
                &mut key,
                PCWSTR(key_wide.as_ptr()),
                CERT_KEY_SPEC(0),
                NCRYPT_FLAGS(0),
            )
        }
        .map_err(|err| classify_ncrypt_verify_error(err.code().0 as u32))?;
        let guard = KeyGuard(key);

        let alg = query_tpm_key_algorithm(guard.0)?;
        // Fail closed unless the key actually carries NCRYPT_UI_PROTECT_KEY_FLAG:
        // never silently sign/delete without an OS user-presence consent prompt!
        verify_ui_protect_policy_on_key(guard.0)?;

        let mut challenge_digest = alg.hash_message(challenge);
        let sig = sign_digest_with_tpm_key(
            guard.0,
            alg,
            &challenge_digest,
            UserPresencePolicy::Required,
        );
        let sig = match sig {
            Ok(s) => s,
            Err(err) => {
                zeroize_bytes(&mut challenge_digest);
                return Err(err);
            }
        };

        let pkcs1 = BCRYPT_PKCS1_PADDING_INFO {
            pszAlgId: BCRYPT_SHA256_ALGORITHM,
        };
        let (pad_ptr, verify_flags) = match alg {
            SealAuthAlgorithm::EcdsaP384 | SealAuthAlgorithm::EcdsaP256 => (None, NCRYPT_FLAGS(0)),
            SealAuthAlgorithm::Rsa3072Pkcs1Sha256 | SealAuthAlgorithm::RsaPkcs1Sha256 => (
                Some((&pkcs1 as *const BCRYPT_PKCS1_PADDING_INFO).cast::<c_void>()),
                NCRYPT_PAD_PKCS1_FLAG,
            ),
        };
        // SAFETY: verifies that the TPM-resident auth key genuinely signed the fresh challenge digest.
        let verify_res = unsafe {
            NCryptVerifySignature(guard.0, pad_ptr, &challenge_digest, &sig, verify_flags)
        };
        zeroize_bytes(&mut challenge_digest);
        verify_res.map_err(|err| classify_ncrypt_verify_error(err.code().0 as u32))?;
        Ok(true)
    }

    /// Verify that a TPM auth key actually carries `NCRYPT_UI_PROTECT_KEY_FLAG`
    /// in its `NCRYPT_UI_POLICY_PROPERTY` when an envelope claims `UserPresencePolicy::Required`.
    /// Accurately distinguishes `NTE_NOT_FOUND` (missing UI protection ->
    /// `UserPresenceRequired`) from unexpected buffer sizes (`CorruptRecord`) and
    /// transient provider errors (`ProviderUnavailable`).
    fn verify_ui_protect_policy_on_key(key: NCRYPT_KEY_HANDLE) -> Result<(), SealStoreError> {
        let mut aligned = vec![0usize; 64];
        let byte_len = aligned.len() * std::mem::size_of::<usize>();
        let mut written: u32 = 0;
        // SAFETY: `aligned` is usize-aligned (satisfies NCRYPT_UI_POLICY alignment)
        // and valid writable memory for `byte_len` bytes.
        let bytes =
            unsafe { std::slice::from_raw_parts_mut(aligned.as_mut_ptr().cast::<u8>(), byte_len) };
        // SAFETY: reads NCRYPT_UI_POLICY_PROPERTY; returns NTE_NOT_FOUND when unset.
        unsafe {
            NCryptGetProperty(
                key.into(),
                NCRYPT_UI_POLICY_PROPERTY,
                Some(bytes),
                &mut written,
                OBJECT_SECURITY_INFORMATION(0),
            )
        }
        .map_err(|err| classify_ui_policy_get_error(err.code().0 as u32))?;
        if (written as usize) < std::mem::size_of::<NCRYPT_UI_POLICY>() {
            return Err(SealStoreError::CorruptRecord);
        }
        // SAFETY: `aligned` is aligned to usize and holds at least size_of::<NCRYPT_UI_POLICY>().
        let policy = unsafe { &*(aligned.as_ptr().cast::<NCRYPT_UI_POLICY>()) };
        if (policy.dwFlags & NCRYPT_UI_PROTECT_KEY_FLAG) == 0 {
            return Err(SealStoreError::UserPresenceRequired);
        }
        Ok(())
    }

    struct PinnedAuthKeySpec<'a> {
        base_name: &'a str,
        generation: u64,
        alg: SealAuthAlgorithm,
        pubhash: &'a [u8; 32],
        require_ui_protect: bool,
    }

    fn verify_digest_with_pinned_tpm_key(
        prov: &ProvGuard,
        spec: &PinnedAuthKeySpec<'_>,
        digest: &[u8],
        signature: &[u8],
    ) -> Result<(), SealStoreError> {
        validate_transcript_digest_for_algorithm(spec.alg, digest)?;
        let auth_name = cng_auth_key_name(spec.base_name, spec.generation);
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
        .map_err(|err| classify_ncrypt_verify_error(err.code().0 as u32))?;
        let guard = KeyGuard(key);

        // Enforce exact algorithm match (prevents algorithm-confusion across key sizes).
        let actual_alg = query_tpm_key_algorithm(guard.0)?;
        if actual_alg != spec.alg {
            return Err(SealStoreError::AuthenticationFailed);
        }

        // Verify the signing key's public key hash matches the pin bound inside `<base>.wrap`.
        let actual_pubhash = export_public_key_sha256(guard.0, spec.alg)?;
        if !constant_time_eq(&actual_pubhash, spec.pubhash) {
            return Err(SealStoreError::AuthenticationFailed);
        }

        if spec.require_ui_protect {
            verify_ui_protect_policy_on_key(guard.0)?;
        }

        let pkcs1 = BCRYPT_PKCS1_PADDING_INFO {
            pszAlgId: BCRYPT_SHA256_ALGORITHM,
        };
        let (pad_ptr, flags) = match spec.alg {
            SealAuthAlgorithm::EcdsaP384 | SealAuthAlgorithm::EcdsaP256 => (None, NCRYPT_FLAGS(0)),
            SealAuthAlgorithm::Rsa3072Pkcs1Sha256 | SealAuthAlgorithm::RsaPkcs1Sha256 => (
                Some((&pkcs1 as *const BCRYPT_PKCS1_PADDING_INFO).cast::<c_void>()),
                NCRYPT_PAD_PKCS1_FLAG,
            ),
        };
        // SAFETY: verifies signature using the pinned TPM-held auth key.
        unsafe { NCryptVerifySignature(guard.0, pad_ptr, digest, signature, flags) }
            .map_err(|err| classify_ncrypt_verify_error(err.code().0 as u32))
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

        // Bound enumeration to prevent unbounded loops; exceeding MAX_TPM_KEY_ENUM_COUNT
        // without NTE_NO_MORE_ITEMS fails closed (documented known same-user DoS).
        for _ in 0..MAX_TPM_KEY_ENUM_COUNT {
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
        let _ = create_tpm_auth_key(&prov, &auth_name, UserPresencePolicy::None, None)?;
        Ok(())
    }

    /// Open a private seal-store or mirror file ONCE with `FILE_FLAG_OPEN_REPARSE_POINT`,
    /// verify owner-only `D:P` NTFS ACL on parent and file, reject any reparse point on
    /// the open handle, size-check the open handle, and read strictly with `.take(MAX + 1)`.
    fn read_private_file_bounded_no_reparse(
        path: &Path,
        owner_sid: &str,
    ) -> Result<Vec<u8>, SealStoreError> {
        endpoint_read_bounded_no_reparse(path, owner_sid, MAX_SEAL_STORE_BYTES).map_err(|err| {
            match err {
                BoundedReadError::Untrusted => SealStoreError::UntrustedSealStore,
                BoundedReadError::Empty | BoundedReadError::TooLarge => {
                    SealStoreError::CorruptRecord
                }
                BoundedReadError::NotFound | BoundedReadError::Io => {
                    SealStoreError::LockedOrUnreadable
                }
            }
        })
    }

    /// Hardened best-effort extraction of parseable unverified bans from the envelope
    /// and mirror files: single open with `FILE_FLAG_OPEN_REPARSE_POINT`, owner-only
    /// `D:P` ACL verification, open-handle size check, and `.take(MAX + 1)` bounded read.
    fn extract_parseable_bans_from_files_hardened(
        seal_store_path: &Path,
        owner_sid: &str,
    ) -> Vec<String> {
        let mut env_bans = Vec::new();
        if let Ok(raw) = read_private_file_bounded_no_reparse(seal_store_path, owner_sid) {
            if let Ok(env) = serde_json::from_slice::<SealKeyStoreEnvelope>(&raw) {
                env_bans = env.last_good_permaban;
            }
        }
        let mut mirror_bans = Vec::new();
        let mirror_path = permaban_mirror_path(seal_store_path);
        if let Ok(raw) = read_private_file_bounded_no_reparse(&mirror_path, owner_sid) {
            if let Ok(rec) = serde_json::from_slice::<PermabanMirrorRecord>(&raw) {
                mirror_bans = rec.last_good_permaban;
            }
        }
        sorted_union_permabans(&[&env_bans, &mirror_bans])
    }

    fn delete_tpm_key_in_prov(prov: &ProvGuard, key_name: &str) -> Result<bool, SealStoreError> {
        let key_wide = to_wide_nul(key_name);
        let mut key = NCRYPT_KEY_HANDLE::default();
        // SAFETY: opens existing key to delete it from TPM PCP.
        match unsafe {
            NCryptOpenKey(
                prov.0,
                &mut key,
                PCWSTR(key_wide.as_ptr()),
                CERT_KEY_SPEC(0),
                NCRYPT_SILENT_FLAG,
            )
        } {
            Ok(()) => {
                // SAFETY: NCryptDeleteKey deletes and frees the handle on success.
                if unsafe { NCryptDeleteKey(key, 0) }.is_err() {
                    let _ = unsafe { NCryptFreeObject(key.into()) };
                    return Err(SealStoreError::ProviderUnavailable);
                }
                Ok(true)
            }
            Err(err)
                if err.code() == NTE_BAD_KEYSET
                    || err.code() == NTE_NO_KEY
                    || err.code() == NTE_NOT_FOUND =>
            {
                Ok(false)
            }
            Err(_) => Err(SealStoreError::ProviderUnavailable),
        }
    }

    /// Wrap `plaintext` using the TPM-backed RSA-3072 OAEP-SHA256 key `<base>.wrap`
    /// (falling back to RSA-2048 on older TPM 2.0 hardware that rejects 3072-bit creation).
    pub fn cng_ksp_wrap_key(base_name: &str, plaintext: &[u8]) -> Result<Vec<u8>, SealStoreError> {
        let prov = open_tpm_provider()?;
        let wrap_name = cng_wrap_key_name(base_name);
        let (key, _wrap_key_bits) = open_or_create_tpm_wrap_key(&prov, &wrap_name, None)?;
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

    /// Unwrap `ciphertext` using the TPM-backed RSA-3072 (or legacy RSA-2048) OAEP-SHA256
    /// key `<base>.wrap`.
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
    /// from the TPM PCP (used by the W3 owner-authenticated, user-present reset flow,
    /// explicit key-family reset, and test teardown). Returns the count of deleted
    /// keys and fails closed (`Err`) if key enumeration or any key deletion fails.
    pub fn cng_ksp_delete_key_family_counted(base_name: &str) -> Result<usize, SealStoreError> {
        let prov = open_tpm_provider()?;
        let gens = enumerate_tpm_auth_generations_in_prov(&prov, base_name)?;
        let mut first_err: Option<SealStoreError> = None;
        let mut deleted_count = 0usize;
        let wrap_name = cng_wrap_key_name(base_name);
        match delete_tpm_key_in_prov(&prov, &wrap_name) {
            Ok(true) => deleted_count += 1,
            Ok(false) => {}
            Err(err) => first_err = Some(err),
        }
        for (_, name) in gens {
            match delete_tpm_key_in_prov(&prov, &name) {
                Ok(true) => deleted_count += 1,
                Ok(false) => {}
                Err(err) => {
                    if first_err.is_none() {
                        first_err = Some(err);
                    }
                }
            }
        }
        match first_err {
            Some(err) => Err(err),
            None => Ok(deleted_count),
        }
    }

    /// Delete the wrapping key and every generation-bound auth key under `base_name`
    /// from the TPM PCP (used by the W3 owner-authenticated, user-present reset flow,
    /// explicit key-family reset, and test teardown). Fails closed (`Err`) if key
    /// enumeration or any key deletion fails.
    pub fn cng_ksp_delete_key_family(base_name: &str) -> Result<(), SealStoreError> {
        cng_ksp_delete_key_family_counted(base_name).map(|_| ())
    }

    /// Delete ONLY the exact `key_names` in caller order (NO re-enumeration),
    /// stopping immediately at the FIRST error so any lower-auth or wrap-key
    /// deletion failure leaves the highest-generation UI-protected auth key intact
    /// for a full UI-protected retry. Returns `Ok(deleted_count)` on full success
    /// or `Err((err, deleted_so_far))` on failure so partial deletions are reported.
    fn delete_exact_tpm_keys(key_names: &[String]) -> Result<usize, (SealStoreError, usize)> {
        let prov = open_tpm_provider().map_err(|err| (err, 0))?;
        let mut deleted_count = 0usize;
        for name in key_names {
            match delete_tpm_key_in_prov(&prov, name) {
                Ok(true) => deleted_count += 1,
                Ok(false) => {}
                Err(err) => return Err((err, deleted_count)),
            }
        }
        Ok(deleted_count)
    }

    struct Win32SealResetOps<'a> {
        seal_store_path: &'a Path,
        owner_sid: &'a str,
        posture: KeyAclPosture,
    }

    impl SealResetOps for Win32SealResetOps<'_> {
        fn verify_state_dir(&mut self) -> Result<(), SealStoreError> {
            let Some(parent) = self.seal_store_path.parent() else {
                return Err(SealStoreError::UntrustedSealStore);
            };
            match fs::symlink_metadata(parent) {
                Ok(_) => verify_path_no_reparse_and_owner_sddl(parent, self.owner_sid)
                    .map_err(|_| SealStoreError::UntrustedSealStore),
                Err(err) if err.kind() == ErrorKind::NotFound => Ok(()),
                Err(_) => Err(SealStoreError::UntrustedSealStore),
            }
        }

        fn check_files_present(&mut self) -> Result<(bool, bool), SealStoreError> {
            let mirror_path = permaban_mirror_path(self.seal_store_path);
            let sealkey_present = match fs::symlink_metadata(self.seal_store_path) {
                Ok(_) => true,
                Err(err) if err.kind() == ErrorKind::NotFound => false,
                Err(_) => return Err(SealStoreError::LockedOrUnreadable),
            };
            let mirror_present = match fs::symlink_metadata(&mirror_path) {
                Ok(_) => true,
                Err(err) if err.kind() == ErrorKind::NotFound => false,
                Err(_) => return Err(SealStoreError::LockedOrUnreadable),
            };
            Ok((sealkey_present, mirror_present))
        }

        fn probe_tpm_auth_keys(&mut self, pinned_base: &str) -> ResetTpmProbe {
            match probe_for_store(probe_tpm_provider, self.seal_store_path, self.owner_sid) {
                TpmProbeResult::TransientError => ResetTpmProbe::Unavailable,
                TpmProbeResult::Absent(_) => ResetTpmProbe::Absent,
                TpmProbeResult::Available(prov) => {
                    match enumerate_tpm_auth_generations_in_prov(&prov, pinned_base) {
                        Ok(gens) => ResetTpmProbe::Available(gens),
                        Err(_) => ResetTpmProbe::Unavailable,
                    }
                }
            }
        }

        fn generate_challenge(&mut self) -> Result<[u8; 32], SealStoreError> {
            let mut buf = [0u8; 32];
            // SAFETY: fills 32-byte challenge from Windows system preferred CSPRNG.
            unsafe { BCryptGenRandom(None, &mut buf, BCRYPT_USE_SYSTEM_PREFERRED_RNG) }
                .ok()
                .map_err(|_| SealStoreError::ProviderUnavailable)?;
            Ok(buf)
        }

        fn sign_challenge_with_auth_key(
            &mut self,
            pinned_base: &str,
            generation: u64,
            challenge: &[u8; 32],
        ) -> Result<bool, SealStoreError> {
            let prov = open_tpm_provider()?;
            sign_and_verify_reset_challenge_in_prov(&prov, pinned_base, generation, challenge)
        }

        fn delete_exact_keys(
            &mut self,
            key_names: &[String],
        ) -> Result<usize, (SealStoreError, usize)> {
            delete_exact_tpm_keys(key_names)
        }

        fn key_acl_posture(&self) -> KeyAclPosture {
            self.posture
        }
    }

    /// Execute the hardened delete-both-only TPM key-family reset against live
    /// Windows state and TPM PCP (RFC 0028 section 4.3, W3b2 S7).
    /// NEVER auto-invoked on read or write.
    pub fn reset_seal_store_key_family(
        seal_store_path: &Path,
        owner_sid: &str,
        pinned_cng_base_name: &str,
    ) -> Result<SealResetOutcome, SealResetFailure> {
        let mut ops = Win32SealResetOps {
            seal_store_path,
            owner_sid,
            posture: detect_key_acl_posture_for_family(pinned_cng_base_name),
        };
        reset_seal_store_key_family_with_ops(pinned_cng_base_name, &mut ops)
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

    /// Result of reading and verifying `<store>.permaban-mirror.json`.
    #[derive(Debug, Clone, PartialEq, Eq)]
    pub enum MirrorReadOutcome {
        /// Neither the main seal file nor the mirror file exists (fresh install).
        AbsentClean,
        /// Mirror verified cleanly at `generation >= tpm_max_generation`.
        Verified { generation: u64, bans: Vec<String> },
        /// Mirror signature verified under still-present `<base>.auth.g<generation>`,
        /// but `generation < tpm_max_generation` (crash window between keygen and write).
        /// Callers MUST fail closed (`StaleGeneration`) on read while retaining `bans`.
        StaleButSignatureVerified { generation: u64, bans: Vec<String> },
        /// Mirror is missing alongside an existing sealed file, truncated, corrupt,
        /// ACL-violated, tampered, or downgraded -> fail closed.
        Failed(SealStoreError),
    }

    /// One TPM write: the files of `generation` and the auth key made for it.
    struct TpmSealCommit<'a> {
        prov: &'a ProvGuard,
        path: &'a Path,
        owner_sid: &'a str,
        pinned_cng_base_name: &'a str,
        generation: u64,
        key_bytes: &'a [u8],
        key_check_value: String,
        permaban: Vec<String>,
        wrap_key: &'a KeyGuard,
        /// Created by this write. `None` once it is deleted.
        auth_key: Option<KeyGuard>,
        auth_alg: SealAuthAlgorithm,
        user_presence: UserPresencePolicy,
        /// The mirror this write replaced. `None` when there was none to read.
        previous_mirror: Option<Vec<u8>>,
    }

    impl TpmSealCommit<'_> {
        /// False only when the file is absent or parses as a record of another generation.
        fn may_be_of_this_generation<T: DeserializeOwned>(
            &self,
            path: &Path,
            generation_of: impl FnOnce(&T) -> u64,
        ) -> bool {
            if matches!(fs::symlink_metadata(path), Err(err) if err.kind() == ErrorKind::NotFound) {
                return false;
            }
            read_private_file_bounded_no_reparse(path, self.owner_sid)
                .ok()
                .and_then(|raw| serde_json::from_slice::<T>(&raw).ok())
                .is_none_or(|record| generation_of(&record) == self.generation)
        }
    }

    impl SealCommitOps for TpmSealCommit<'_> {
        fn sign_pair(&mut self) -> Result<SignedSealPair, SealStoreError> {
            let auth_key = self
                .auth_key
                .as_ref()
                .ok_or(SealStoreError::ProviderUnavailable)?;
            let base = self.pinned_cng_base_name;
            let sign = |transcript: &[u8]| {
                let digest = self.auth_alg.hash_message(transcript);
                sign_digest_with_tpm_key(auth_key.0, self.auth_alg, &digest, self.user_presence)
                    .map(|sig| BASE64.encode(sig))
            };

            // Bind generation + auth public-key SHA-256 hash + seal key inside `<base>.wrap`.
            let auth_pubhash = export_public_key_sha256(auth_key.0, self.auth_alg)?;
            let wrapped_payload =
                encode_cng_wrapped_payload(self.generation, &auth_pubhash, self.key_bytes)?;
            let wrapped = cng_ksp_wrap_with_key(self.wrap_key.0, wrapped_payload.as_bytes())?;

            let mut mirror = PermabanMirrorRecord {
                version: PERMABAN_MIRROR_VERSION,
                generation: self.generation,
                last_good_permaban: self.permaban.clone(),
                cng_key_name: Some(base.to_string()),
                auth_key_algorithm: Some(self.auth_alg),
                auth_pubkey_sha256_b64: Some(BASE64.encode(auth_pubhash)),
                mirror_signature_b64: None,
            };
            mirror.mirror_signature_b64 = Some(sign(&canonical_permaban_mirror_transcript(
                &mirror,
                Some(base),
            ))?);

            let mut envelope = SealKeyStoreEnvelope {
                version: SEAL_STORE_ENVELOPE_VERSION,
                wrapping_mode: SealKeyStrength::CngKsp,
                generation: self.generation,
                key_check_value: self.key_check_value.clone(),
                last_good_permaban: self.permaban.clone(),
                wrapped_key_b64: BASE64.encode(&wrapped),
                cng_key_name: Some(base.to_string()),
                auth_key_algorithm: Some(self.auth_alg),
                envelope_signature_b64: None,
                user_presence_policy: self.user_presence,
            };
            envelope.envelope_signature_b64 = Some(sign(&canonical_seal_envelope_transcript(
                &envelope,
                Some(base),
            ))?);

            Ok(SignedSealPair {
                mirror_bytes: seal_file_bytes(&mirror)?,
                envelope_bytes: seal_file_bytes(&envelope)?,
                envelope,
            })
        }

        fn write_mirror(&mut self, bytes: &[u8]) -> Result<(), SealStoreError> {
            let mirror_path = permaban_mirror_path(self.path);
            self.previous_mirror =
                read_private_file_bounded_no_reparse(&mirror_path, self.owner_sid).ok();
            write_private_file_atomic(&mirror_path, bytes, self.owner_sid)
                .map_err(|_| SealStoreError::UntrustedSealStore)
        }

        fn mirror_may_name_new_key(&mut self) -> bool {
            self.may_be_of_this_generation(
                &permaban_mirror_path(self.path),
                |record: &PermabanMirrorRecord| record.generation,
            )
        }

        fn write_envelope(&mut self, bytes: &[u8]) -> Result<(), SealStoreError> {
            write_private_file_atomic(self.path, bytes, self.owner_sid)
                .map_err(|_| SealStoreError::UntrustedSealStore)
        }

        fn envelope_may_name_new_key(&mut self) -> bool {
            self.may_be_of_this_generation(self.path, |envelope: &SealKeyStoreEnvelope| {
                envelope.generation
            })
        }

        fn restore_mirror(&mut self) {
            if let Some(bytes) = self.previous_mirror.take() {
                let mirror_path = permaban_mirror_path(self.path);
                let _ = write_private_file_atomic(&mirror_path, &bytes, self.owner_sid);
            }
        }

        fn delete_new_key(&mut self) {
            // Close this process's handle first, then delete by name.
            if self.auth_key.take().is_some() {
                let name = cng_auth_key_name(self.pinned_cng_base_name, self.generation);
                let _ = delete_tpm_key_in_prov(self.prov, &name);
            }
        }
    }

    fn seal_file_bytes<T: serde::Serialize>(record: &T) -> Result<Vec<u8>, SealStoreError> {
        let bytes = serde_json::to_vec_pretty(record).map_err(|_| SealStoreError::CorruptRecord)?;
        if bytes.len() > MAX_SEAL_STORE_BYTES {
            return Err(SealStoreError::CorruptRecord);
        }
        Ok(bytes)
    }

    fn write_permaban_mirror_record(
        seal_store_path: &Path,
        owner_sid: &str,
        record: &PermabanMirrorRecord,
    ) -> Result<(), SealStoreError> {
        let mirror_path = permaban_mirror_path(seal_store_path);
        let bytes = seal_file_bytes(record)?;
        write_private_file_atomic(&mirror_path, &bytes, owner_sid)
            .map_err(|_| SealStoreError::UntrustedSealStore)
    }

    /// Read and cryptographically verify `<store>.permaban-mirror.json`.
    /// - Returns `AbsentClean` ONLY when both files are absent AND (on TPM hosts)
    ///   zero `<base>.auth.g*` TPM keys exist for `pinned_cng_base_name`.
    /// - Deleting BOTH files while `<base>.auth.g*` TPM keys exist fails closed
    ///   (`LockedOrUnreadable`), preventing a file-only attacker from resetting bans.
    /// - Missing mirror alongside an existing sealed file, truncated, corrupt,
    ///   emptied, tampered, or downgraded mirrors fail closed.
    /// - Propagates transient provider errors (`ProviderUnavailable`) without
    ///   flattening them to `AuthenticationFailed` or `StaleGeneration`.
    pub fn read_permaban_mirror_verified(
        seal_store_path: &Path,
        owner_sid: &str,
        pinned_cng_base_name: &str,
    ) -> MirrorReadOutcome {
        read_permaban_mirror_verified_with_probe(
            seal_store_path,
            owner_sid,
            pinned_cng_base_name,
            probe_tpm_provider,
        )
    }

    pub(crate) fn read_permaban_mirror_verified_with_probe(
        seal_store_path: &Path,
        owner_sid: &str,
        pinned_cng_base_name: &str,
        probe: fn() -> TpmProbeResult,
    ) -> MirrorReadOutcome {
        let mirror_path = permaban_mirror_path(seal_store_path);
        let seal_exists = seal_store_path.exists();
        if !mirror_path.exists() {
            if seal_exists {
                return MirrorReadOutcome::Failed(SealStoreError::LockedOrUnreadable);
            }
            // Both files are absent: return AbsentClean ONLY when the TPM has no
            // existing `<pinned_cng_base_name>.auth.g*` keys.
            return match probe_for_store(probe, seal_store_path, owner_sid) {
                TpmProbeResult::TransientError => {
                    MirrorReadOutcome::Failed(SealStoreError::ProviderUnavailable)
                }
                TpmProbeResult::Available(prov) => {
                    match enumerate_tpm_auth_generations_in_prov(&prov, pinned_cng_base_name) {
                        Ok(gens) if gens.is_empty() => MirrorReadOutcome::AbsentClean,
                        Ok(_) => MirrorReadOutcome::Failed(SealStoreError::LockedOrUnreadable),
                        Err(err) => MirrorReadOutcome::Failed(err),
                    }
                }
                // DPAPI-only host has no TPM keys to detect delete-both.
                TpmProbeResult::Absent(_) => MirrorReadOutcome::AbsentClean,
            };
        }
        let raw = match read_private_file_bounded_no_reparse(&mirror_path, owner_sid) {
            Ok(bytes) => bytes,
            Err(err) => return MirrorReadOutcome::Failed(err),
        };
        let Ok(record) = serde_json::from_slice::<PermabanMirrorRecord>(&raw) else {
            return MirrorReadOutcome::Failed(SealStoreError::CorruptRecord);
        };
        if record.version != PERMABAN_MIRROR_VERSION
            || plausible_generation(record.generation).is_none()
        {
            return MirrorReadOutcome::Failed(SealStoreError::CorruptRecord);
        }

        match probe_for_store(probe, seal_store_path, owner_sid) {
            TpmProbeResult::TransientError => {
                MirrorReadOutcome::Failed(SealStoreError::ProviderUnavailable)
            }
            TpmProbeResult::Available(prov) => {
                if record.cng_key_name.as_deref() != Some(pinned_cng_base_name) {
                    return MirrorReadOutcome::Failed(SealStoreError::AuthenticationFailed);
                }
                let Some(alg) = record.auth_key_algorithm else {
                    return MirrorReadOutcome::Failed(SealStoreError::AuthenticationFailed);
                };
                let Some(pubhash_b64) = record.auth_pubkey_sha256_b64.as_deref() else {
                    return MirrorReadOutcome::Failed(SealStoreError::AuthenticationFailed);
                };
                let Ok(pubhash_vec) = BASE64.decode(pubhash_b64.as_bytes()) else {
                    return MirrorReadOutcome::Failed(SealStoreError::AuthenticationFailed);
                };
                let Ok(pinned_pubhash) = <[u8; 32]>::try_from(pubhash_vec.as_slice()) else {
                    return MirrorReadOutcome::Failed(SealStoreError::AuthenticationFailed);
                };
                let Some(sig_b64) = record.mirror_signature_b64.as_deref() else {
                    return MirrorReadOutcome::Failed(SealStoreError::AuthenticationFailed);
                };
                let Ok(sig_bytes) = BASE64.decode(sig_b64.as_bytes()) else {
                    return MirrorReadOutcome::Failed(SealStoreError::AuthenticationFailed);
                };

                let existing =
                    match enumerate_tpm_auth_generations_in_prov(&prov, pinned_cng_base_name) {
                        Ok(v) => v,
                        Err(err) => return MirrorReadOutcome::Failed(err),
                    };
                let tpm_max = existing.last().map(|(g, _)| *g);

                let transcript =
                    canonical_permaban_mirror_transcript(&record, Some(pinned_cng_base_name));
                let digest = alg.hash_message(&transcript);
                let verify_res = verify_digest_with_pinned_tpm_key(
                    &prov,
                    &PinnedAuthKeySpec {
                        base_name: pinned_cng_base_name,
                        generation: record.generation,
                        alg,
                        pubhash: &pinned_pubhash,
                        require_ui_protect: false,
                    },
                    &digest,
                    &sig_bytes,
                );
                // Propagate transient provider errors directly without flattening.
                if let Err(SealStoreError::ProviderUnavailable) = verify_res {
                    return MirrorReadOutcome::Failed(SealStoreError::ProviderUnavailable);
                }

                if let Some(max_g) = tpm_max {
                    if record.generation < max_g {
                        return match verify_res {
                            Ok(()) => MirrorReadOutcome::StaleButSignatureVerified {
                                generation: record.generation,
                                bans: record.last_good_permaban,
                            },
                            Err(_) => MirrorReadOutcome::Failed(SealStoreError::StaleGeneration),
                        };
                    }
                }
                if let Err(err) = verify_res {
                    return MirrorReadOutcome::Failed(err);
                }
                MirrorReadOutcome::Verified {
                    generation: record.generation,
                    bans: record.last_good_permaban,
                }
            }
            TpmProbeResult::Absent(_) => MirrorReadOutcome::Verified {
                generation: record.generation,
                bans: record.last_good_permaban,
            },
        }
    }

    /// Cryptographically verify that an on-disk main envelope carries a valid TPM
    /// signature and BXW2 payload at `expected_gen` (used strictly for crash-window
    /// recovery so unsigned file fields are never trusted).
    fn verify_envelope_signed_at_generation(
        prov: &ProvGuard,
        path: &Path,
        owner_sid: &str,
        pinned_cng_base_name: &str,
        expected_gen: u64,
    ) -> Result<(), SealStoreError> {
        let raw = read_private_file_bounded_no_reparse(path, owner_sid)?;
        let envelope: SealKeyStoreEnvelope =
            serde_json::from_slice(&raw).map_err(|_| SealStoreError::CorruptRecord)?;
        if envelope.version != SEAL_STORE_ENVELOPE_VERSION
            || envelope.wrapping_mode != SealKeyStrength::CngKsp
            || envelope.generation != expected_gen
            || envelope.cng_key_name.as_deref() != Some(pinned_cng_base_name)
        {
            return Err(SealStoreError::StaleGeneration);
        }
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
        let wrapped = BASE64
            .decode(envelope.wrapped_key_b64.as_bytes())
            .map_err(|_| SealStoreError::CorruptRecord)?;
        let unwrapped = cng_ksp_unwrap_key(pinned_cng_base_name, &wrapped)?;
        let (pinned_pubhash, _) = decode_cng_wrapped_payload(unwrapped.as_bytes(), expected_gen)?;
        let transcript = canonical_seal_envelope_transcript(&envelope, Some(pinned_cng_base_name));
        let digest = alg.hash_message(&transcript);
        verify_digest_with_pinned_tpm_key(
            prov,
            &PinnedAuthKeySpec {
                base_name: pinned_cng_base_name,
                generation: expected_gen,
                alg,
                pubhash: &pinned_pubhash,
                require_ui_protect: false,
            },
            &digest,
            &sig_bytes,
        )
    }

    /// Wrap, bind auth public-key hash in BXW2 payload, TPM-sign BOTH the
    /// generation-bound permaban mirror and seal envelope, advance monotonic
    /// generation strictly from trusted sources (`max(tpm_max_generation,
    /// verified_signed_generation) + 1`, NEVER an unsigned JSON field), union
    /// prior verified mirror bans with `last_good_permaban`, and atomically
    /// write both files under strict `D:P` NTFS ACL.
    ///
    /// Fail-closed rules:
    /// - Deleting BOTH files while TPM `<base>.auth.g*` keys exist fails closed
    ///   (refuses silent ban reset).
    /// - Missing, truncated, emptied, tampered, or downgraded mirror alongside an
    ///   existing seal file fails closed instead of dropping bans.
    /// - Both records are signed before either file is written. A failure before the
    ///   envelope is in place puts the previous mirror back and deletes the auth key
    ///   made for this write, so the stored generation stays readable.
    /// - When TPM is available OR probing fails with a transient error
    ///   (including `TPM_E_PCP_DEVICE_NOT_READY`, and `NTE_DEVICE_NOT_READY` unless
    ///   TBS finds no TPM), NEVER falls back to DPAPI.
    pub fn write_seal_store_next_generation(
        path: &Path,
        owner_sid: &str,
        key_bytes: &[u8],
        last_good_permaban: Vec<String>,
        pinned_cng_base_name: &str,
        user_presence: UserPresencePolicy,
    ) -> Result<SealStoreWriteOutcome, SealStoreError> {
        write_seal_store_next_generation_with_probe(
            path,
            owner_sid,
            key_bytes,
            last_good_permaban,
            pinned_cng_base_name,
            user_presence,
            probe_tpm_provider,
        )
    }

    pub(crate) fn write_seal_store_next_generation_with_probe(
        path: &Path,
        owner_sid: &str,
        key_bytes: &[u8],
        last_good_permaban: Vec<String>,
        pinned_cng_base_name: &str,
        user_presence: UserPresencePolicy,
        probe: fn() -> TpmProbeResult,
    ) -> Result<SealStoreWriteOutcome, SealStoreError> {
        if key_bytes.len() != SEAL_KEY_LEN_BYTES {
            return Err(SealStoreError::CorruptRecord);
        }
        let kcv = compute_key_check_value(key_bytes)?;

        // Verify any prior mirror BEFORE writing so a deleted-both, tampered,
        // truncated, emptied, or downgraded mirror fails closed instead of dropping bans.
        let mirror_outcome =
            read_permaban_mirror_verified_with_probe(path, owner_sid, pinned_cng_base_name, probe);

        match probe_for_store(probe, path, owner_sid) {
            TpmProbeResult::TransientError => {
                // Fail closed: never fall back to DPAPI on a transient TPM probe error.
                Err(SealStoreError::ProviderUnavailable)
            }
            TpmProbeResult::Available(prov) => {
                validate_write_policy(true, SealKeyStrength::CngKsp)?;
                let existing_tpm =
                    enumerate_tpm_auth_generations_in_prov(&prov, pinned_cng_base_name)?;
                let tpm_max = existing_tpm.last().map(|(g, _)| *g);

                let (verified_mirror_gen, prior_mirror_bans) = match mirror_outcome {
                    MirrorReadOutcome::AbsentClean => {
                        if tpm_max.is_some() {
                            return Err(SealStoreError::LockedOrUnreadable);
                        }
                        (None, Vec::new())
                    }
                    MirrorReadOutcome::Verified { generation, bans } => (Some(generation), bans),
                    MirrorReadOutcome::StaleButSignatureVerified {
                        generation: m_gen,
                        bans,
                    } => {
                        // Crash-window recovery requires the main envelope on disk to be
                        // cryptographically signed at `m_gen` (never trusts unsigned JSON).
                        verify_envelope_signed_at_generation(
                            &prov,
                            path,
                            owner_sid,
                            pinned_cng_base_name,
                            m_gen,
                        )?;
                        (Some(m_gen), bans)
                    }
                    MirrorReadOutcome::Failed(err) => return Err(err),
                };

                // Compute next generation strictly from TPM keys + signature-verified
                // mirror generation (never from any unsigned/unverified JSON field).
                let generation = compute_next_generation(tpm_max, verified_mirror_gen)?;
                let merged_permaban =
                    sorted_union_permabans(&[&prior_mirror_bans, &last_good_permaban]);

                let wrap_name = cng_wrap_key_name(pinned_cng_base_name);
                let (wrap_key, wrap_key_bits) =
                    open_or_create_tpm_wrap_key(&prov, &wrap_name, Some(owner_sid))?;

                let auth_name = cng_auth_key_name(pinned_cng_base_name, generation);
                let (auth_key, auth_alg, effective_up) =
                    create_tpm_auth_key(&prov, &auth_name, user_presence, Some(owner_sid))?;

                let envelope = commit_seal_files(&mut TpmSealCommit {
                    prov: &prov,
                    path,
                    owner_sid,
                    pinned_cng_base_name,
                    generation,
                    key_bytes,
                    key_check_value: kcv,
                    permaban: merged_permaban,
                    wrap_key: &wrap_key,
                    auth_key: Some(auth_key),
                    auth_alg,
                    user_presence: effective_up,
                    previous_mirror: None,
                })?;

                // Retry deleting EVERY superseded `<base>.auth.g<k>` with `k < generation`
                // (including any previously left-behind keys), surfacing any failure as a
                // value-free warning code instead of ignoring it silently.
                let mut warnings = Vec::new();
                let post_tpm = enumerate_tpm_auth_generations_in_prov(&prov, pinned_cng_base_name)
                    .unwrap_or(existing_tpm);
                for (old_gen, old_name) in post_tpm {
                    if old_gen < generation && delete_tpm_key_in_prov(&prov, &old_name).is_err() {
                        warnings.push(format!("superseded-key-delete-failed:g{old_gen}"));
                    }
                }

                Ok(SealStoreWriteOutcome {
                    envelope,
                    strength: SealKeyStrength::CngKsp,
                    superseded_key_delete_warnings: warnings,
                    wrap_key_bits,
                })
            }
            TpmProbeResult::Absent(_) => {
                validate_write_policy(false, SealKeyStrength::DpapiFallback)?;
                let (plausible_mirror_gen, prior_mirror_bans) = match mirror_outcome {
                    MirrorReadOutcome::AbsentClean => (None, Vec::new()),
                    MirrorReadOutcome::Verified { generation, bans } => (Some(generation), bans),
                    MirrorReadOutcome::StaleButSignatureVerified { generation, bans } => {
                        (Some(generation), bans)
                    }
                    // On the unsigned DPAPI path, recover cleanly from an implausible or
                    // corrupt unsigned mirror generation while preserving ACL-verified bans.
                    MirrorReadOutcome::Failed(SealStoreError::CorruptRecord) => (
                        None,
                        extract_parseable_bans_from_files_hardened(path, owner_sid),
                    ),
                    MirrorReadOutcome::Failed(err) => return Err(err),
                };
                let local_env_gen = read_private_file_bounded_no_reparse(path, owner_sid)
                    .ok()
                    .and_then(|raw| serde_json::from_slice::<SealKeyStoreEnvelope>(&raw).ok())
                    .and_then(|env| plausible_generation(env.generation));
                let generation =
                    compute_dpapi_recovery_generation(plausible_mirror_gen, local_env_gen)?;
                let merged_permaban =
                    sorted_union_permabans(&[&prior_mirror_bans, &last_good_permaban]);
                let mirror = PermabanMirrorRecord {
                    version: PERMABAN_MIRROR_VERSION,
                    generation,
                    last_good_permaban: merged_permaban.clone(),
                    cng_key_name: None,
                    auth_key_algorithm: None,
                    auth_pubkey_sha256_b64: None,
                    mirror_signature_b64: None,
                };
                write_permaban_mirror_record(path, owner_sid, &mirror)?;
                let wrapped = dpapi_protect_user_only(key_bytes)?;
                let envelope = SealKeyStoreEnvelope {
                    version: SEAL_STORE_ENVELOPE_VERSION,
                    wrapping_mode: SealKeyStrength::DpapiFallback,
                    generation,
                    key_check_value: kcv,
                    last_good_permaban: merged_permaban,
                    wrapped_key_b64: BASE64.encode(&wrapped),
                    cng_key_name: None,
                    auth_key_algorithm: None,
                    envelope_signature_b64: None,
                    user_presence_policy: UserPresencePolicy::None,
                };
                let bytes = seal_file_bytes(&envelope)?;
                write_private_file_atomic(path, &bytes, owner_sid)
                    .map_err(|_| SealStoreError::UntrustedSealStore)?;
                Ok(SealStoreWriteOutcome {
                    envelope,
                    strength: SealKeyStrength::DpapiFallback,
                    superseded_key_delete_warnings: Vec::new(),
                    wrap_key_bits: None,
                })
            }
        }
    }

    /// Read and verify BOTH the seal store envelope AND its signed, generation-bound
    /// permaban mirror.
    /// - Splits `verified_permaban` (cryptographically verified only; safe to feed into
    ///   subsequent writes) from `unverified_permaban` (ACL-checked parseable entries
    ///   from a tampered/unverified file; NEVER feed into writes) alongside their sorted
    ///   union `mirrored_permaban` for fail-closed runtime enforcement.
    /// - Deleting BOTH files while TPM `<base>.auth.g*` keys exist fails closed
    ///   (`LockedOrUnreadable`), never `AbsentClean`.
    pub fn read_seal_store_verified_with_mirror(
        path: &Path,
        owner_sid: &str,
        pinned_cng_base_name: &str,
    ) -> SealStoreReadWithMirror {
        read_seal_store_verified_with_mirror_with_probe(
            path,
            owner_sid,
            pinned_cng_base_name,
            probe_tpm_provider,
        )
    }

    pub(crate) fn read_seal_store_verified_with_mirror_with_probe(
        path: &Path,
        owner_sid: &str,
        pinned_cng_base_name: &str,
        probe: fn() -> TpmProbeResult,
    ) -> SealStoreReadWithMirror {
        let mirror_outcome =
            read_permaban_mirror_verified_with_probe(path, owner_sid, pinned_cng_base_name, probe);
        let env_res =
            read_seal_store_inner_with_probe(path, owner_sid, pinned_cng_base_name, probe);
        let parseable_file_bans = extract_parseable_bans_from_files_hardened(path, owner_sid);
        let verified_env_bans: &[String] = match &env_res {
            Ok((env, _, _, _)) => &env.last_good_permaban,
            Err(_) => &[],
        };
        match mirror_outcome {
            MirrorReadOutcome::Verified { bans, .. } => {
                let verified_combined = sorted_union_permabans(&[verified_env_bans, &bans]);
                let unverified_input: &[String] = if env_res.is_ok() {
                    &[]
                } else {
                    &parseable_file_bans
                };
                let (verified_permaban, unverified_permaban, mirrored_permaban) =
                    partition_verified_and_unverified_permabans(
                        &verified_combined,
                        unverified_input,
                    );
                SealStoreReadWithMirror {
                    result: env_res,
                    verified_permaban,
                    unverified_permaban,
                    mirrored_permaban,
                }
            }
            MirrorReadOutcome::StaleButSignatureVerified { bans, .. } => {
                let verified_combined = sorted_union_permabans(&[verified_env_bans, &bans]);
                let (verified_permaban, unverified_permaban, mirrored_permaban) =
                    partition_verified_and_unverified_permabans(
                        &verified_combined,
                        &parseable_file_bans,
                    );
                let err = env_res.err().unwrap_or(SealStoreError::StaleGeneration);
                SealStoreReadWithMirror {
                    result: Err(err),
                    verified_permaban,
                    unverified_permaban,
                    mirrored_permaban,
                }
            }
            MirrorReadOutcome::Failed(mirror_err) => {
                let (verified_permaban, unverified_permaban, mirrored_permaban) =
                    partition_verified_and_unverified_permabans(
                        verified_env_bans,
                        &parseable_file_bans,
                    );
                SealStoreReadWithMirror {
                    result: Err(mirror_err),
                    verified_permaban,
                    unverified_permaban,
                    mirrored_permaban,
                }
            }
            MirrorReadOutcome::AbsentClean => {
                let (verified_permaban, unverified_permaban, mirrored_permaban) =
                    partition_verified_and_unverified_permabans(
                        verified_env_bans,
                        &parseable_file_bans,
                    );
                SealStoreReadWithMirror {
                    result: env_res,
                    verified_permaban,
                    unverified_permaban,
                    mirrored_permaban,
                }
            }
        }
    }

    fn read_seal_store_inner_with_probe(
        path: &Path,
        owner_sid: &str,
        pinned_cng_base_name: &str,
        probe: fn() -> TpmProbeResult,
    ) -> Result<
        (
            SealKeyStoreEnvelope,
            ZeroizingKey,
            SealKeyStrength,
            Option<u64>,
        ),
        SealStoreError,
    > {
        let raw = read_private_file_bounded_no_reparse(path, owner_sid)?;
        let envelope: SealKeyStoreEnvelope =
            serde_json::from_slice(&raw).map_err(|_| SealStoreError::CorruptRecord)?;
        if envelope.version != SEAL_STORE_ENVELOPE_VERSION
            || envelope.generation == 0
            || envelope.generation > MAX_PLAUSIBLE_GENERATION
        {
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
                let prov = match probe_for_store(probe, path, owner_sid) {
                    TpmProbeResult::Available(p) => p,
                    TpmProbeResult::Absent(_) | TpmProbeResult::TransientError => {
                        return Err(SealStoreError::ProviderUnavailable);
                    }
                };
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
                let digest = alg.hash_message(&transcript);
                verify_digest_with_pinned_tpm_key(
                    &prov,
                    &PinnedAuthKeySpec {
                        base_name: pinned_cng_base_name,
                        generation: envelope.generation,
                        alg,
                        pubhash: &pinned_pubhash,
                        require_ui_protect: envelope.user_presence_policy
                            == UserPresencePolicy::Required,
                    },
                    &digest,
                    &sig_bytes,
                )?;

                super::verify_key_check_value(key.as_bytes(), &envelope.key_check_value)?;
                Ok((envelope, key, SealKeyStrength::CngKsp, active_gen))
            }
            SealKeyStrength::DpapiFallback => match probe_for_store(probe, path, owner_sid) {
                TpmProbeResult::Available(_) => Err(SealStoreError::DowngradeRefused),
                TpmProbeResult::TransientError => Err(SealStoreError::ProviderUnavailable),
                TpmProbeResult::Absent(_) => {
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

    /// A store at generation 1 while generation 2 is written. `fail_at` names the
    /// step that fails; `lands` says a failing file write still replaced the file.
    struct FakeCommit {
        fail_at: &'static str,
        lands: bool,
        can_restore: bool,
        newest_key: u64,
        mirror: u64,
        envelope: u64,
    }

    impl FakeCommit {
        fn step(&self, name: &str) -> Result<(), SealStoreError> {
            if self.fail_at == name {
                return Err(SealStoreError::UserPresenceRequired);
            }
            Ok(())
        }
    }

    impl SealCommitOps for FakeCommit {
        fn sign_pair(&mut self) -> Result<SignedSealPair, SealStoreError> {
            self.step("sign")?;
            Ok(SignedSealPair {
                mirror_bytes: Vec::new(),
                envelope_bytes: Vec::new(),
                envelope: sample_envelope(2, SealKeyStrength::CngKsp),
            })
        }
        fn write_mirror(&mut self, _: &[u8]) -> Result<(), SealStoreError> {
            let outcome = self.step("mirror");
            if outcome.is_ok() || self.lands {
                self.mirror = 2;
            }
            outcome
        }
        fn mirror_may_name_new_key(&mut self) -> bool {
            self.mirror == 2
        }
        fn write_envelope(&mut self, _: &[u8]) -> Result<(), SealStoreError> {
            let outcome = self.step("envelope");
            if outcome.is_ok() || self.lands {
                self.envelope = 2;
            }
            outcome
        }
        fn envelope_may_name_new_key(&mut self) -> bool {
            self.envelope == 2
        }
        fn restore_mirror(&mut self) {
            assert_eq!(
                self.newest_key, 2,
                "the mirror goes back before the key goes"
            );
            if self.can_restore {
                self.mirror = 1;
            }
        }
        fn delete_new_key(&mut self) {
            self.newest_key = 1;
        }
    }

    #[test]
    fn a_failed_seal_write_deletes_its_key_only_when_no_file_names_it() {
        // (failing step, the failing write lands, mirror can go back, key, mirror, envelope)
        let cases = [
            ("sign", false, true, 1, 1, 1),
            ("mirror", false, true, 1, 1, 1),
            ("mirror", true, true, 2, 2, 1),
            ("envelope", false, true, 1, 1, 1),
            ("envelope", false, false, 2, 2, 1),
            ("envelope", true, true, 2, 2, 2),
            ("nothing", false, true, 2, 2, 2),
        ];
        for (fail_at, lands, can_restore, key, mirror, envelope) in cases {
            let mut store = FakeCommit {
                fail_at,
                lands,
                can_restore,
                newest_key: 2,
                mirror: 1,
                envelope: 1,
            };
            let outcome = commit_seal_files(&mut store);
            assert_eq!(outcome.is_ok(), fail_at == "nothing", "{fail_at}");
            assert_eq!(
                (store.newest_key, store.mirror, store.envelope),
                (key, mirror, envelope),
                "{fail_at} {lands} {can_restore}"
            );
        }
    }

    #[test]
    fn computes_monotonic_next_generation_strictly_from_verified_sources() {
        assert_eq!(compute_next_generation(None, None), Ok(1));
        assert_eq!(compute_next_generation(Some(1), Some(1)), Ok(2));
        // Crash window: TPM has g2 while verified mirror shows g1 -> next must be 3.
        assert_eq!(compute_next_generation(Some(2), Some(1)), Ok(3));
        assert_eq!(compute_next_generation(Some(1), Some(5)), Ok(6));
        // Implausible verified generation rejects as CorruptRecord; unsigned file
        // generations (such as 999_999 or u64::MAX) are never passed here.
        assert_eq!(
            compute_next_generation(Some(2), Some(u64::MAX)),
            Err(SealStoreError::CorruptRecord)
        );
        assert_eq!(
            compute_next_generation(Some(MAX_PLAUSIBLE_GENERATION), None),
            Err(SealStoreError::CorruptRecord)
        );
    }

    #[test]
    fn error_classifiers_propagate_transient_and_buffer_size_errors_accurately() {
        assert_eq!(
            classify_ncrypt_verify_error(0x8009_0006),
            SealStoreError::AuthenticationFailed
        ); // NTE_BAD_SIGNATURE
        assert_eq!(
            classify_ncrypt_verify_error(0x8009_0011),
            SealStoreError::AuthenticationFailed
        ); // NTE_NOT_FOUND
        assert_eq!(
            classify_ncrypt_verify_error(0x8009_0030),
            SealStoreError::ProviderUnavailable
        ); // NTE_DEVICE_NOT_READY
        assert_eq!(
            classify_ncrypt_verify_error(0x8028_0404),
            SealStoreError::ProviderUnavailable
        ); // TPM_E_PCP_DEVICE_NOT_READY

        assert_eq!(
            classify_ui_policy_get_error(0x8009_0011),
            SealStoreError::UserPresenceRequired
        ); // NTE_NOT_FOUND
        assert_eq!(
            classify_ui_policy_get_error(0x8009_0028),
            SealStoreError::CorruptRecord
        ); // NTE_BUFFER_TOO_SMALL
        assert_eq!(
            classify_ui_policy_get_error(0x8009_0030),
            SealStoreError::ProviderUnavailable
        ); // NTE_DEVICE_NOT_READY
    }

    #[test]
    fn sorted_union_permabans_dedups_case_insensitively_and_sorts() {
        let a = vec!["z.exe".to_string(), "A.exe".to_string()];
        let b = vec!["a.exe".to_string(), "m.exe".to_string()];
        assert_eq!(
            sorted_union_permabans(&[&a, &b]),
            vec![
                "A.exe".to_string(),
                "m.exe".to_string(),
                "z.exe".to_string()
            ]
        );
    }

    #[test]
    fn partition_verified_and_unverified_permabans_separates_planted_bans() {
        let verified = vec!["consent.exe".to_string()];
        let parseable = vec![
            "CONSENT.EXE".to_string(),
            "planted-unverified.exe".to_string(),
        ];
        let (v, u, m) = partition_verified_and_unverified_permabans(&verified, &parseable);
        assert_eq!(v, vec!["consent.exe".to_string()]);
        assert_eq!(u, vec!["planted-unverified.exe".to_string()]);
        assert_eq!(
            m,
            vec![
                "consent.exe".to_string(),
                "planted-unverified.exe".to_string()
            ]
        );
    }

    #[test]
    fn dpapi_path_rejects_implausible_generation_and_recovers_from_local_state() {
        assert_eq!(plausible_generation(MAX_PLAUSIBLE_GENERATION + 1), None);
        assert_eq!(plausible_generation(u64::MAX), None);
        assert_eq!(
            compute_dpapi_recovery_generation(Some(u64::MAX), Some(3)),
            Ok(4)
        );
        assert_eq!(
            compute_dpapi_recovery_generation(Some(MAX_PLAUSIBLE_GENERATION + 1), None),
            Ok(1)
        );
        assert_eq!(
            compute_dpapi_recovery_generation(None, Some(u64::MAX)),
            Ok(1)
        );
    }

    #[test]
    fn tpm_device_not_ready_codes_map_to_transient_not_absent() {
        // Genuine absence codes -> Absent (allow DPAPI fallback).
        assert!(is_tpm_absent_hresult(0x8009_0035)); // NTE_DEVICE_NOT_FOUND
        assert!(is_tpm_absent_hresult(0x8009_0013)); // NTE_BAD_PROVIDER
        assert!(is_tpm_absent_hresult(0x8009_0011)); // NTE_NOT_FOUND
        assert!(is_tpm_absent_hresult(0x8007_0490)); // ERROR_NOT_FOUND
                                                     // Not-ready codes MUST NOT be treated as absent (fail closed as TransientError).
        assert!(!is_tpm_absent_hresult(0x8009_0030)); // NTE_DEVICE_NOT_READY
        assert!(!is_tpm_absent_hresult(0x8028_0404)); // TPM_E_PCP_DEVICE_NOT_READY
    }

    #[test]
    fn a_provider_that_is_not_ready_is_absent_only_when_tbs_finds_no_tpm() {
        const NOT_READY: u32 = 0x8009_0030;
        for (tbs, expected) in [
            (0x8028_400F, Some(TpmAbsence::DeviceNotFound)), // TBS_E_TPM_NOT_FOUND
            (0, None),                                       // the TPM is there
            (0x8028_4001, None),                             // TBS_E_INTERNAL_ERROR
            (0x8028_4002, None),                             // TBS_E_BAD_PARAMETER
            (0x8028_4006, None),                             // TBS_E_IOERROR
            (0x8028_4008, None),                             // TBS_E_SERVICE_NOT_RUNNING
            (0x8028_400B, None),                             // TBS_E_SERVICE_START_PENDING
            (0x8028_4010, None),                             // TBS_E_SERVICE_DISABLED
            (0x8007_0005, None),                             // E_ACCESSDENIED
        ] {
            assert_eq!(
                classify_tpm_open_failure(NOT_READY, || tbs),
                expected,
                "{tbs:#x}"
            );
        }
        // TBS is not asked about any other failure.
        for (hresult, expected) in [
            (0x8009_0035, Some(TpmAbsence::ProviderMissing)), // NTE_DEVICE_NOT_FOUND
            (0x8009_0013, Some(TpmAbsence::ProviderMissing)), // NTE_BAD_PROVIDER
            (0x8028_0404, None),                              // TPM_E_PCP_DEVICE_NOT_READY
            (0x8009_0020, None),                              // NTE_FAIL
        ] {
            let classified = classify_tpm_open_failure(hresult, || panic!("asked TBS"));
            assert_eq!(classified, expected, "{hresult:#x}");
        }
    }

    fn sample_mirror(cng_key_name: Option<&str>) -> PermabanMirrorRecord {
        PermabanMirrorRecord {
            version: PERMABAN_MIRROR_VERSION,
            generation: 2,
            last_good_permaban: Vec::new(),
            cng_key_name: cng_key_name.map(str::to_string),
            auth_key_algorithm: None,
            auth_pubkey_sha256_b64: None,
            mirror_signature_b64: None,
        }
    }

    #[test]
    fn only_files_written_without_cng_are_not_taken_for_cng_sealed() {
        let envelope = |mode| serde_json::to_vec(&sample_envelope(2, mode)).expect("json");
        assert!(!envelope_may_be_cng_sealed(&envelope(
            SealKeyStrength::DpapiFallback
        )));
        assert!(envelope_may_be_cng_sealed(&envelope(
            SealKeyStrength::CngKsp
        )));
        let mirror = |name| serde_json::to_vec(&sample_mirror(name)).expect("json");
        assert!(!mirror_may_be_cng_sealed(&mirror(None)));
        assert!(mirror_may_be_cng_sealed(&mirror(Some("Base"))));
        for raw in [b"".as_slice(), b"{}", b"{\"version\":2"] {
            assert!(envelope_may_be_cng_sealed(raw));
            assert!(mirror_may_be_cng_sealed(raw));
        }
    }

    #[cfg(windows)]
    #[test]
    fn a_store_that_cng_may_have_sealed_does_not_move_to_dpapi() {
        use std::time::{SystemTime, UNIX_EPOCH};

        use crate::endpoint::win32_fs::{ensure_private_dir, write_private_file_atomic};
        use crate::pipe::server::current_user_sid;

        fn no_tpm_found() -> win32_seal::TpmProbeResult {
            win32_seal::TpmProbeResult::Absent(TpmAbsence::DeviceNotFound)
        }

        const BASE: &str = "BrowxaiNoTpmFoundTest";
        let sid = current_user_sid().expect("current_user_sid");
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("time")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "browxai-seal-no-tpm-found-{}-{nanos}",
            std::process::id()
        ));
        ensure_private_dir(&dir, &sid).expect("private dir");
        let store_path = dir.join("desktop-lists.sealkey");
        let mirror_path = permaban_mirror_path(&store_path);
        let write = || {
            win32_seal::write_seal_store_next_generation_with_probe(
                &store_path,
                &sid,
                &sample_key(),
                Vec::new(),
                BASE,
                UserPresencePolicy::None,
                no_tpm_found,
            )
        };
        let read = || {
            win32_seal::read_seal_store_verified_with_mirror_with_probe(
                &store_path,
                &sid,
                BASE,
                no_tpm_found,
            )
            .result
            .map(|(envelope, _, strength, _)| (envelope.generation, strength))
        };

        // A fresh store, and then one that DPAPI sealed.
        for generation in [1, 2] {
            let written = write().expect("DPAPI write");
            assert_eq!(written.strength, SealKeyStrength::DpapiFallback);
            assert_eq!(read(), Ok((generation, SealKeyStrength::DpapiFallback)));
        }

        let cng_envelope = serde_json::to_vec(&sample_envelope(2, SealKeyStrength::CngKsp));
        let cng_mirror = serde_json::to_vec(&sample_mirror(Some(BASE)));
        for (path, planted) in [
            (&store_path, cng_envelope.expect("json")),
            (&store_path, b"{}".to_vec()),
            (&mirror_path, cng_mirror.expect("json")),
        ] {
            let dpapi = std::fs::read(path).expect("read DPAPI file");
            write_private_file_atomic(path, &planted, &sid).expect("plant");
            assert_eq!(write().err(), Some(SealStoreError::ProviderUnavailable));
            assert_eq!(read(), Err(SealStoreError::ProviderUnavailable));
            assert_eq!(std::fs::read(path).expect("read planted file"), planted);
            write_private_file_atomic(path, &dpapi, &sid).expect("put back");
        }
        assert_eq!(read(), Ok((2, SealKeyStrength::DpapiFallback)));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn permaban_mirror_transcript_sorts_canonically_and_prevents_newline_collision() {
        let m1 = PermabanMirrorRecord {
            version: PERMABAN_MIRROR_VERSION,
            generation: 2,
            last_good_permaban: vec!["b.exe".to_string(), "a.exe".to_string()],
            cng_key_name: Some(DEFAULT_CNG_KEY_BASE_NAME.to_string()),
            auth_key_algorithm: Some(SealAuthAlgorithm::EcdsaP256),
            auth_pubkey_sha256_b64: Some("AAAA".to_string()),
            mirror_signature_b64: None,
        };
        let mut m2 = m1.clone();
        m2.last_good_permaban = vec!["a.exe".to_string(), "b.exe".to_string()];
        assert_eq!(
            canonical_permaban_mirror_transcript(&m1, Some(DEFAULT_CNG_KEY_BASE_NAME)),
            canonical_permaban_mirror_transcript(&m2, Some(DEFAULT_CNG_KEY_BASE_NAME)),
        );

        let mut c1 = m1.clone();
        c1.last_good_permaban = vec!["a\nb".to_string(), "c".to_string()];
        let mut c2 = m1.clone();
        c2.last_good_permaban = vec!["a".to_string(), "b\nc".to_string()];
        assert_ne!(
            canonical_permaban_mirror_transcript(&c1, Some(DEFAULT_CNG_KEY_BASE_NAME)),
            canonical_permaban_mirror_transcript(&c2, Some(DEFAULT_CNG_KEY_BASE_NAME)),
        );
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
            parse_cng_auth_key_generation("BrowxaiSealTest", "BrowxaiSealTest.auth.g05"),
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

    #[cfg(windows)]
    #[test]
    fn win32_seal_store_fails_closed_when_tpm_probe_returns_transient_error() {
        use std::time::{SystemTime, UNIX_EPOCH};

        use crate::endpoint::win32_fs::ensure_private_dir;
        use crate::pipe::server::current_user_sid;

        fn simulated_transient_probe() -> win32_seal::TpmProbeResult {
            win32_seal::TpmProbeResult::TransientError
        }

        // Probing a nonexistent CNG provider name must never report Available.
        assert!(!matches!(
            win32_seal::probe_cng_provider_by_name("BrowxaiNonExistentCngProvider"),
            win32_seal::TpmProbeResult::Available(_)
        ));

        let sid = current_user_sid().expect("current_user_sid");
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("time")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "browxai-seal-transient-{}-{nanos}",
            std::process::id()
        ));
        ensure_private_dir(&dir, &sid).expect("private dir");
        let store_path = dir.join("desktop-lists.sealkey");
        let mirror_path = permaban_mirror_path(&store_path);
        let key = sample_key();

        assert_eq!(
            win32_seal::write_seal_store_next_generation_with_probe(
                &store_path,
                &sid,
                &key,
                vec!["path:c:\\windows\\system32\\consent.exe".to_string()],
                "BrowxaiTransientTest",
                UserPresencePolicy::None,
                simulated_transient_probe,
            ),
            Err(SealStoreError::ProviderUnavailable)
        );
        assert!(!store_path.exists());
        assert!(!mirror_path.exists());

        assert_eq!(
            win32_seal::read_permaban_mirror_verified_with_probe(
                &store_path,
                &sid,
                "BrowxaiTransientTest",
                simulated_transient_probe,
            ),
            win32_seal::MirrorReadOutcome::Failed(SealStoreError::ProviderUnavailable)
        );
        let read = win32_seal::read_seal_store_verified_with_mirror_with_probe(
            &store_path,
            &sid,
            "BrowxaiTransientTest",
            simulated_transient_probe,
        );
        assert_eq!(read.result.err(), Some(SealStoreError::ProviderUnavailable));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn builds_msix_package_identity_and_unpackaged_cng_key_acl_sddl_safely() {
        const SAMPLE_PKG_SID: &str =
            "S-1-15-2-3623811015-3361044348-30300820-1013-222222222-333333333-444444444";

        let (pkg_sddl, pkg_posture) =
            build_cng_key_acl_sddl(SAMPLE_SID, Some(SAMPLE_PKG_SID)).expect("packaged sddl");
        assert_eq!(pkg_posture, KeyAclPosture::MsixPackageAcl);
        assert_eq!(
            pkg_sddl,
            format!("O:{SAMPLE_SID}D:P(A;;GA;;;{SAMPLE_SID})(A;;GA;;;{SAMPLE_PKG_SID})")
        );

        let (unpkg_sddl, unpkg_posture) =
            build_cng_key_acl_sddl(SAMPLE_SID, None).expect("unpackaged sddl");
        assert_eq!(unpkg_posture, KeyAclPosture::UnpackagedSameUser);
        assert_eq!(
            unpkg_sddl,
            format!("O:{SAMPLE_SID}D:P(A;;GA;;;{SAMPLE_SID})")
        );

        // Reject non-package SIDs or SDDL injection strings fail-closed.
        assert_eq!(
            build_cng_key_acl_sddl(SAMPLE_SID, Some(SAMPLE_SID)).err(),
            Some(SealStoreError::UntrustedSealStore)
        );
        assert_eq!(
            build_cng_key_acl_sddl(SAMPLE_SID, Some("S-1-15-2-1)(A;;GA;;;WD")).err(),
            Some(SealStoreError::UntrustedSealStore)
        );
        assert_eq!(
            build_cng_key_acl_sddl("S-1-5-21-1)(A;;GA;;;WD", None).err(),
            Some(SealStoreError::UntrustedSealStore)
        );
        assert!(!is_valid_package_sid(""));
        assert!(!is_valid_package_sid("S-1-15-2-"));
        assert!(!is_valid_package_sid("S-1-15-2-abc"));

        // Actual key DACL classification: NEVER claims MsixPackageAcl solely from process identity!
        assert_eq!(
            classify_key_acl_posture_from_key_dacl(None, Some(true), Some(true)),
            KeyAclPosture::UnpackagedSameUser
        );
        assert_eq!(
            classify_key_acl_posture_from_key_dacl(Some(SAMPLE_PKG_SID), Some(true), Some(true)),
            KeyAclPosture::MsixPackageAcl
        );
        // Legacy keys missing package SID on wrap or auth key -> UnpackagedSameUser!
        assert_eq!(
            classify_key_acl_posture_from_key_dacl(Some(SAMPLE_PKG_SID), Some(false), Some(true)),
            KeyAclPosture::UnpackagedSameUser
        );
        assert_eq!(
            classify_key_acl_posture_from_key_dacl(Some(SAMPLE_PKG_SID), Some(true), Some(false)),
            KeyAclPosture::UnpackagedSameUser
        );
        // Absent or unreadable keys when packaged -> Unknown (never falsely MsixPackageAcl!).
        assert_eq!(
            classify_key_acl_posture_from_key_dacl(Some(SAMPLE_PKG_SID), None, None),
            KeyAclPosture::Unknown
        );
        assert_eq!(
            classify_key_acl_posture_from_key_dacl(Some(SAMPLE_PKG_SID), Some(true), None),
            KeyAclPosture::Unknown
        );

        // Injected NCryptSetProperty failure maps fail-closed to ProviderUnavailable.
        let mut setter_called = false;
        let set_err = apply_cng_key_acl_with_setter(SAMPLE_SID, Some(SAMPLE_PKG_SID), |sddl| {
            setter_called = true;
            assert!(sddl.contains(SAMPLE_PKG_SID));
            Err(SealStoreError::ProviderUnavailable)
        });
        assert!(setter_called);
        assert_eq!(set_err, Err(SealStoreError::ProviderUnavailable));
    }

    #[test]
    fn classifies_ncrypt_sign_errors_accurately() {
        assert_eq!(
            classify_ncrypt_sign_error(0x8009_0036),
            SealStoreError::UserPresenceRequired
        ); // NTE_USER_CANCELLED
        assert_eq!(
            classify_ncrypt_sign_error(0x8010_006E),
            SealStoreError::UserPresenceRequired
        ); // SCARD_W_CANCELLED_BY_USER
        assert_eq!(
            classify_ncrypt_sign_error(0x8007_04C7),
            SealStoreError::UserPresenceRequired
        ); // ERROR_CANCELLED
        assert_eq!(
            classify_ncrypt_sign_error(0x8009_0030),
            SealStoreError::ProviderUnavailable
        ); // NTE_DEVICE_NOT_READY
        assert_eq!(
            classify_ncrypt_sign_error(0x8028_0404),
            SealStoreError::ProviderUnavailable
        ); // TPM_E_PCP_DEVICE_NOT_READY
        assert_eq!(
            classify_ncrypt_sign_error(0x8009_0006),
            SealStoreError::AuthenticationFailed
        );
    }

    struct MockSealResetOps {
        state_dir_ok: Result<(), SealStoreError>,
        files_present: Result<(bool, bool), SealStoreError>,
        post_sign_files_present: Option<Result<(bool, bool), SealStoreError>>,
        tpm_probe: ResetTpmProbe,
        sign_result: Result<bool, SealStoreError>,
        delete_result: Result<usize, (SealStoreError, usize)>,
        posture: KeyAclPosture,
        trace: Vec<String>,
        check_files_calls: usize,
        signed_generation: Option<u64>,
        deleted_keys: Option<Vec<String>>,
    }

    impl MockSealResetOps {
        fn delete_both_ready() -> Self {
            Self {
                state_dir_ok: Ok(()),
                files_present: Ok((false, false)),
                post_sign_files_present: None,
                tpm_probe: ResetTpmProbe::Available(vec![
                    (2, format!("{DEFAULT_CNG_KEY_BASE_NAME}.auth.g2")),
                    (5, format!("{DEFAULT_CNG_KEY_BASE_NAME}.auth.g5")),
                    (3, format!("{DEFAULT_CNG_KEY_BASE_NAME}.auth.g3")),
                ]),
                sign_result: Ok(true),
                delete_result: Ok(4),
                posture: KeyAclPosture::UnpackagedSameUser,
                trace: Vec::new(),
                check_files_calls: 0,
                signed_generation: None,
                deleted_keys: None,
            }
        }
    }

    impl SealResetOps for MockSealResetOps {
        fn verify_state_dir(&mut self) -> Result<(), SealStoreError> {
            self.trace.push("verify_state_dir".to_string());
            self.state_dir_ok.clone()
        }

        fn check_files_present(&mut self) -> Result<(bool, bool), SealStoreError> {
            self.check_files_calls += 1;
            self.trace
                .push(format!("check_files_present#{}", self.check_files_calls));
            if self.check_files_calls >= 2 {
                if let Some(ref post) = self.post_sign_files_present {
                    return post.clone();
                }
            }
            self.files_present.clone()
        }

        fn probe_tpm_auth_keys(&mut self, pinned_base: &str) -> ResetTpmProbe {
            self.trace.push(format!("probe:{pinned_base}"));
            self.tpm_probe.clone()
        }

        fn generate_challenge(&mut self) -> Result<[u8; 32], SealStoreError> {
            self.trace.push("generate_challenge".to_string());
            Ok([0xA5u8; 32])
        }

        fn sign_challenge_with_auth_key(
            &mut self,
            pinned_base: &str,
            generation: u64,
            challenge: &[u8; 32],
        ) -> Result<bool, SealStoreError> {
            assert_eq!(challenge.len(), 32);
            self.signed_generation = Some(generation);
            self.trace.push(format!("sign:{pinned_base}:g{generation}"));
            self.sign_result.clone()
        }

        fn delete_exact_keys(
            &mut self,
            key_names: &[String],
        ) -> Result<usize, (SealStoreError, usize)> {
            self.deleted_keys = Some(key_names.to_vec());
            self.trace.push(format!("delete_exact:{}", key_names.len()));
            self.delete_result.clone()
        }

        fn key_acl_posture(&self) -> KeyAclPosture {
            self.posture
        }
    }

    #[test]
    fn reset_key_family_refuses_non_delete_both_and_provider_unavailable_without_deleting() {
        // 1. sealkey present -> ResetNotRequired, zero sign/delete.
        let mut ops = MockSealResetOps::delete_both_ready();
        ops.files_present = Ok((true, false));
        let err = reset_seal_store_key_family_with_ops(DEFAULT_CNG_KEY_BASE_NAME, &mut ops)
            .expect_err("must refuse");
        assert_eq!(err.error, SealStoreError::ResetNotRequired);
        assert_eq!(err.deleted_key_count, 0);
        assert!(!err.ui_protected_key_signed);
        assert!(ops.signed_generation.is_none());
        assert!(ops.deleted_keys.is_none());

        // 2. mirror present -> ResetNotRequired, zero sign/delete.
        let mut ops = MockSealResetOps::delete_both_ready();
        ops.files_present = Ok((false, true));
        let err = reset_seal_store_key_family_with_ops(DEFAULT_CNG_KEY_BASE_NAME, &mut ops)
            .expect_err("must refuse");
        assert_eq!(err.error, SealStoreError::ResetNotRequired);
        assert!(ops.deleted_keys.is_none());

        // 3. both absent with 0 TPM auth keys -> ResetNotRequired, zero sign/delete.
        let mut ops = MockSealResetOps::delete_both_ready();
        ops.tpm_probe = ResetTpmProbe::Available(Vec::new());
        let err = reset_seal_store_key_family_with_ops(DEFAULT_CNG_KEY_BASE_NAME, &mut ops)
            .expect_err("must refuse");
        assert_eq!(err.error, SealStoreError::ResetNotRequired);
        assert!(ops.deleted_keys.is_none());

        // 4. TPM absent (DPAPI-only host) -> ResetNotRequired, zero sign/delete.
        let mut ops = MockSealResetOps::delete_both_ready();
        ops.tpm_probe = ResetTpmProbe::Absent;
        let err = reset_seal_store_key_family_with_ops(DEFAULT_CNG_KEY_BASE_NAME, &mut ops)
            .expect_err("must refuse");
        assert_eq!(err.error, SealStoreError::ResetNotRequired);
        assert!(ops.deleted_keys.is_none());

        // 5. ProviderUnavailable / transient TPM error -> ProviderUnavailable, NEVER deletes!
        let mut ops = MockSealResetOps::delete_both_ready();
        ops.tpm_probe = ResetTpmProbe::Unavailable;
        let err = reset_seal_store_key_family_with_ops(DEFAULT_CNG_KEY_BASE_NAME, &mut ops)
            .expect_err("must refuse");
        assert_eq!(err.error, SealStoreError::ProviderUnavailable);
        assert!(ops.signed_generation.is_none());
        assert!(ops.deleted_keys.is_none());

        // 6. Untrusted state directory ACL/reparse -> UntrustedSealStore before probing TPM.
        let mut ops = MockSealResetOps::delete_both_ready();
        ops.state_dir_ok = Err(SealStoreError::UntrustedSealStore);
        let err = reset_seal_store_key_family_with_ops(DEFAULT_CNG_KEY_BASE_NAME, &mut ops)
            .expect_err("must refuse");
        assert_eq!(err.error, SealStoreError::UntrustedSealStore);
        assert_eq!(ops.trace, vec!["verify_state_dir"]);
    }

    #[test]
    fn derives_deterministic_private_seal_store_mutex_names_per_sid_and_state_dir() {
        let m1 = seal_store_mutex_name(
            SAMPLE_SID,
            Path::new(r"C:\Users\Test\AppData\Local\Browxai"),
        )
        .expect("mutex 1");
        let m2 = seal_store_mutex_name(
            SAMPLE_SID,
            Path::new(r"c:\users\test\appdata\local\browxai\"),
        )
        .expect("mutex 2");
        assert_eq!(m1, m2);
        assert!(m1.starts_with("Local\\BrowxaiSealStore_"));
        assert_eq!(m1.len(), "Local\\BrowxaiSealStore_".len() + 16);

        let m_other_dir =
            seal_store_mutex_name(SAMPLE_SID, Path::new(r"C:\Temp\OtherDir")).expect("other dir");
        assert_ne!(m1, m_other_dir);
        assert_eq!(
            seal_store_mutex_name("not-a-sid", Path::new(r"C:\Temp")).err(),
            Some(SealStoreError::UntrustedSealStore)
        );
    }

    #[test]
    fn reset_key_family_requires_ui_key_rechecks_files_deletes_wrap_before_highest_and_converges_on_retry(
    ) {
        // 1. Key lacking NCRYPT_UI_PROTECT_KEY_FLAG / cancelled op aborts with ZERO deletes.
        let mut cancelled = MockSealResetOps::delete_both_ready();
        cancelled.sign_result = Err(SealStoreError::UserPresenceRequired);
        let err = reset_seal_store_key_family_with_ops(DEFAULT_CNG_KEY_BASE_NAME, &mut cancelled)
            .expect_err("must refuse");
        assert_eq!(err.error, SealStoreError::UserPresenceRequired);
        assert!(!err.ui_protected_key_signed);
        assert_eq!(err.deleted_key_count, 0);
        assert_eq!(cancelled.signed_generation, Some(5));
        assert!(cancelled.deleted_keys.is_none());

        // 1b. Signer claiming Ok(false) (no UI-protected key signature) also refuses fail-closed!
        let mut no_prompt = MockSealResetOps::delete_both_ready();
        no_prompt.sign_result = Ok(false);
        let err = reset_seal_store_key_family_with_ops(DEFAULT_CNG_KEY_BASE_NAME, &mut no_prompt)
            .expect_err("must refuse when UI-protected key not signed");
        assert_eq!(err.error, SealStoreError::UserPresenceRequired);
        assert!(!err.ui_protected_key_signed);
        assert!(no_prompt.deleted_keys.is_none());

        // 2. File recreated during challenge-sign -> post-sign re-check aborts with
        //    ResetNotRequired and ZERO keys deleted!
        let mut recreated = MockSealResetOps::delete_both_ready();
        recreated.post_sign_files_present = Some(Ok((true, false)));
        let err = reset_seal_store_key_family_with_ops(DEFAULT_CNG_KEY_BASE_NAME, &mut recreated)
            .expect_err("recreated sealkey must abort before delete");
        assert_eq!(err.error, SealStoreError::ResetNotRequired);
        assert!(err.ui_protected_key_signed);
        assert_eq!(err.deleted_key_count, 0);
        assert!(recreated.deleted_keys.is_none());
        assert_eq!(recreated.check_files_calls, 2);

        // 3. Exact delete order: lower auth keys ascending (g2, g3) -> wrap -> highest auth key (g5) LAST!
        //    Also verifies a newer generation g6 created during signing is NEVER deleted unchallenged!
        let mut ok_ops = MockSealResetOps::delete_both_ready();
        ok_ops.posture = KeyAclPosture::MsixPackageAcl;
        let outcome = reset_seal_store_key_family_with_ops(DEFAULT_CNG_KEY_BASE_NAME, &mut ok_ops)
            .expect("delete-both reset succeeds");
        assert_eq!(
            outcome,
            SealResetOutcome {
                deleted_key_count: 4,
                challenged_generation: 5,
                ui_protected_key_signed: true,
                key_acl_posture: KeyAclPosture::MsixPackageAcl,
            }
        );
        let deleted = ok_ops.deleted_keys.expect("deleted exact keys");
        assert_eq!(
            deleted,
            vec![
                format!("{DEFAULT_CNG_KEY_BASE_NAME}.auth.g2"),
                format!("{DEFAULT_CNG_KEY_BASE_NAME}.auth.g3"),
                format!("{DEFAULT_CNG_KEY_BASE_NAME}.wrap"),
                format!("{DEFAULT_CNG_KEY_BASE_NAME}.auth.g5"),
            ]
        );
        assert!(!deleted.contains(&format!("{DEFAULT_CNG_KEY_BASE_NAME}.auth.g6")));
        assert_eq!(
            ok_ops.trace,
            vec![
                "verify_state_dir".to_string(),
                "check_files_present#1".to_string(),
                format!("probe:{DEFAULT_CNG_KEY_BASE_NAME}"),
                "generate_challenge".to_string(),
                format!("sign:{DEFAULT_CNG_KEY_BASE_NAME}:g5"),
                "verify_state_dir".to_string(),
                "check_files_present#2".to_string(),
                "delete_exact:4".to_string(),
            ]
        );
    }

    struct StatefulRetryResetOps {
        remaining_keys: Vec<String>,
        fail_once_on: Option<String>,
        attempts: Vec<Vec<String>>,
    }

    impl StatefulRetryResetOps {
        fn new(fail_once_on: Option<String>) -> Self {
            Self {
                remaining_keys: vec![
                    format!("{DEFAULT_CNG_KEY_BASE_NAME}.wrap"),
                    format!("{DEFAULT_CNG_KEY_BASE_NAME}.auth.g2"),
                    format!("{DEFAULT_CNG_KEY_BASE_NAME}.auth.g3"),
                    format!("{DEFAULT_CNG_KEY_BASE_NAME}.auth.g5"),
                ],
                fail_once_on,
                attempts: Vec::new(),
            }
        }
    }

    impl SealResetOps for StatefulRetryResetOps {
        fn verify_state_dir(&mut self) -> Result<(), SealStoreError> {
            Ok(())
        }
        fn check_files_present(&mut self) -> Result<(bool, bool), SealStoreError> {
            Ok((false, false))
        }
        fn probe_tpm_auth_keys(&mut self, pinned_base: &str) -> ResetTpmProbe {
            let mut gens: Vec<(u64, String)> = self
                .remaining_keys
                .iter()
                .filter_map(|k| {
                    parse_cng_auth_key_generation(pinned_base, k).map(|g| (g, k.clone()))
                })
                .collect();
            gens.sort_by_key(|(g, _)| *g);
            ResetTpmProbe::Available(gens)
        }
        fn generate_challenge(&mut self) -> Result<[u8; 32], SealStoreError> {
            Ok([0x77u8; 32])
        }
        fn sign_challenge_with_auth_key(
            &mut self,
            pinned_base: &str,
            generation: u64,
            _challenge: &[u8; 32],
        ) -> Result<bool, SealStoreError> {
            let expected = cng_auth_key_name(pinned_base, generation);
            assert!(
                self.remaining_keys.contains(&expected),
                "highest UI-protected auth key {expected} must remain intact for retry"
            );
            Ok(true)
        }
        fn delete_exact_keys(
            &mut self,
            key_names: &[String],
        ) -> Result<usize, (SealStoreError, usize)> {
            let mut attempted = Vec::new();
            let mut deleted = 0usize;
            for name in key_names {
                attempted.push(name.clone());
                if self.fail_once_on.as_deref() == Some(name.as_str()) {
                    self.fail_once_on = None;
                    self.attempts.push(attempted);
                    return Err((SealStoreError::ProviderUnavailable, deleted));
                }
                if let Some(pos) = self.remaining_keys.iter().position(|k| k == name) {
                    self.remaining_keys.remove(pos);
                    deleted += 1;
                }
            }
            self.attempts.push(attempted);
            Ok(deleted)
        }
        fn key_acl_posture(&self) -> KeyAclPosture {
            KeyAclPosture::UnpackagedSameUser
        }
    }

    #[test]
    fn partial_delete_stops_at_first_error_and_retries_converge_for_auth_wrap_and_highest() {
        // Case A: Mid-list auth delete failure on g3 -> g2 deleted, stops immediately BEFORE wrap/g5,
        //         returns PartialReset(deleted=1), and retry signs g5 and deletes remaining 3 keys!
        let mut mid_auth =
            StatefulRetryResetOps::new(Some(format!("{DEFAULT_CNG_KEY_BASE_NAME}.auth.g3")));
        let err = reset_seal_store_key_family_with_ops(DEFAULT_CNG_KEY_BASE_NAME, &mut mid_auth)
            .expect_err("mid-list auth failure");
        assert_eq!(err.error, SealStoreError::PartialReset);
        assert!(err.partial_reset);
        assert!(err.ui_protected_key_signed);
        assert_eq!(err.deleted_key_count, 1);
        assert_eq!(
            mid_auth.attempts[0],
            vec![
                format!("{DEFAULT_CNG_KEY_BASE_NAME}.auth.g2"),
                format!("{DEFAULT_CNG_KEY_BASE_NAME}.auth.g3"),
            ]
        );
        let retry = reset_seal_store_key_family_with_ops(DEFAULT_CNG_KEY_BASE_NAME, &mut mid_auth)
            .expect("retry converges cleanly");
        assert_eq!(retry.deleted_key_count, 3);
        assert_eq!(retry.challenged_generation, 5);
        assert!(retry.ui_protected_key_signed);
        assert!(mid_auth.remaining_keys.is_empty());

        // Case B: Wrap-key delete failure -> g2 & g3 deleted, stops BEFORE g5 (g5 still alive!),
        //         returns PartialReset(deleted=2), and retry signs g5 and deletes wrap + g5!
        let mut wrap_fail =
            StatefulRetryResetOps::new(Some(format!("{DEFAULT_CNG_KEY_BASE_NAME}.wrap")));
        let err = reset_seal_store_key_family_with_ops(DEFAULT_CNG_KEY_BASE_NAME, &mut wrap_fail)
            .expect_err("wrap failure");
        assert_eq!(err.error, SealStoreError::PartialReset);
        assert!(err.partial_reset);
        assert_eq!(err.deleted_key_count, 2);
        assert!(wrap_fail
            .remaining_keys
            .contains(&format!("{DEFAULT_CNG_KEY_BASE_NAME}.auth.g5")));
        let retry = reset_seal_store_key_family_with_ops(DEFAULT_CNG_KEY_BASE_NAME, &mut wrap_fail)
            .expect("wrap retry converges cleanly");
        assert_eq!(retry.deleted_key_count, 2);
        assert_eq!(retry.challenged_generation, 5);
        assert!(wrap_fail.remaining_keys.is_empty());

        // Case C: Final highest-gen g5 delete failure -> g2, g3, wrap deleted (deleted=3),
        //         g5 still alive, and retry signs g5 and finishes cleanly with 0 remaining keys!
        let mut highest_fail =
            StatefulRetryResetOps::new(Some(format!("{DEFAULT_CNG_KEY_BASE_NAME}.auth.g5")));
        let err =
            reset_seal_store_key_family_with_ops(DEFAULT_CNG_KEY_BASE_NAME, &mut highest_fail)
                .expect_err("highest auth failure");
        assert_eq!(err.error, SealStoreError::PartialReset);
        assert!(err.partial_reset);
        assert_eq!(err.deleted_key_count, 3);
        let retry =
            reset_seal_store_key_family_with_ops(DEFAULT_CNG_KEY_BASE_NAME, &mut highest_fail)
                .expect("highest retry converges cleanly");
        assert_eq!(retry.deleted_key_count, 1);
        assert_eq!(retry.challenged_generation, 5);
        assert!(highest_fail.remaining_keys.is_empty());
    }

    #[test]
    fn sha384_matches_nist_fips_180_4_vectors() {
        let hex = |bytes: &[u8]| crate::sha256::encode_lower_hex(bytes);
        assert_eq!(
            hex(&sha384_bytes(b"")),
            "38b060a751ac96384cd9327eb1b1e36a21fdb71114be07434c0cc7bf63f6e1da274edebfe76f65fbd51ad2f14898b95b"
        );
        assert_eq!(
            hex(&sha384_bytes(b"abc")),
            "cb00753f45a35e8bb5a03d699ac65007272c32ab0eded1631a8b605a43ff5bed8086072ba1e7cc2358baeca134c825a7"
        );
        assert_eq!(
            hex(&sha384_bytes(
                b"abcdefghbcdefghicdefghijdefghijkefghijklfghijklmghijklmnhijklmnoijklmnopjklmnopqklmnopqrlmnopqrsmnopqrstnopqrstu"
            )),
            "09330c33f71147e83d192fc782cd1b4753111b173b3b05d22fa08086e3b0f712fcc7c71a557e2db966c3e9fa91746039"
        );
    }

    #[test]
    fn new_auth_keygen_defaults_to_p384_with_rsa3072_fallback_and_never_legacy() {
        // Default first attempt is EcdsaP384.
        let mut attempts = Vec::new();
        let (picked, alg) = select_auth_key_algorithm(|a| {
            attempts.push(a);
            Ok("p384-handle")
        })
        .expect("select p384");
        assert_eq!(picked, "p384-handle");
        assert_eq!(alg, SealAuthAlgorithm::EcdsaP384);
        assert_eq!(attempts, vec![SealAuthAlgorithm::EcdsaP384]);
        assert!(!alg.is_legacy());
        assert_eq!(alg.hash_algorithm_name(), "SHA384");
        assert_eq!(alg.digest_len(), 48);

        // When P-384 fails, falls back strictly to RSA-3072 (never P-256 or RSA-2048).
        let mut attempts = Vec::new();
        let (picked, alg) = select_auth_key_algorithm(|a| {
            attempts.push(a);
            if a == SealAuthAlgorithm::EcdsaP384 {
                Err(SealStoreError::ProviderUnavailable)
            } else {
                Ok("rsa3072-handle")
            }
        })
        .expect("select rsa3072");
        assert_eq!(picked, "rsa3072-handle");
        assert_eq!(alg, SealAuthAlgorithm::Rsa3072Pkcs1Sha256);
        assert_eq!(
            attempts,
            vec![
                SealAuthAlgorithm::EcdsaP384,
                SealAuthAlgorithm::Rsa3072Pkcs1Sha256
            ]
        );
        assert!(!alg.is_legacy());
        assert_eq!(alg.hash_algorithm_name(), "SHA256");
        assert_eq!(alg.digest_len(), 32);

        // When both P-384 and RSA-3072 fail, fails closed without downgrading to legacy.
        let mut attempts = Vec::new();
        let err = select_auth_key_algorithm::<(), _>(|a| {
            attempts.push(a);
            Err(SealStoreError::ProviderUnavailable)
        })
        .expect_err("must fail closed");
        assert_eq!(err, SealStoreError::ProviderUnavailable);
        assert!(!attempts.contains(&SealAuthAlgorithm::EcdsaP256));
        assert!(!attempts.contains(&SealAuthAlgorithm::RsaPkcs1Sha256));

        // UntrustedSealStore aborts immediately without retrying RSA-3072.
        let mut attempts = Vec::new();
        let err = select_auth_key_algorithm::<(), _>(|a| {
            attempts.push(a);
            Err(SealStoreError::UntrustedSealStore)
        })
        .expect_err("must abort");
        assert_eq!(err, SealStoreError::UntrustedSealStore);
        assert_eq!(attempts, vec![SealAuthAlgorithm::EcdsaP384]);
    }

    #[test]
    fn wrap_key_keygen_prefers_rsa3072_with_rsa2048_tpm_fallback() {
        let mut tried = Vec::new();
        let (_, bits) = select_wrap_key_bit_length(|b| {
            tried.push(b);
            Ok(())
        })
        .expect("select 3072");
        assert_eq!(bits, 3072);
        assert_eq!(tried, vec![3072]);

        let mut tried = Vec::new();
        let (_, bits) = select_wrap_key_bit_length(|b| {
            tried.push(b);
            if b == 3072 {
                Err(SealStoreError::ProviderUnavailable)
            } else {
                Ok(())
            }
        })
        .expect("fallback 2048");
        assert_eq!(bits, 2048);
        assert_eq!(tried, vec![3072, 2048]);
    }

    #[test]
    fn preserves_legacy_deserialization_binds_digest_length_and_rejects_unknown_algorithms() {
        // Legacy envelope and permaban mirror still deserialize cleanly and pair with SHA-256.
        for (wire, expected, expected_len, expected_legacy) in [
            ("ecdsa-p384", SealAuthAlgorithm::EcdsaP384, 48, false),
            (
                "rsa-3072-pkcs1-sha256",
                SealAuthAlgorithm::Rsa3072Pkcs1Sha256,
                32,
                false,
            ),
            ("ecdsa-p256", SealAuthAlgorithm::EcdsaP256, 32, true),
            (
                "rsa-pkcs1-sha256",
                SealAuthAlgorithm::RsaPkcs1Sha256,
                32,
                true,
            ),
        ] {
            assert_eq!(SealAuthAlgorithm::parse_str(wire), Some(expected));
            assert_eq!(expected.as_str(), wire);
            assert_eq!(expected.is_legacy(), expected_legacy);
            assert_eq!(expected.digest_len(), expected_len);
            assert_eq!(expected.hash_message(b"payload").len(), expected_len);

            let mut env = sample_envelope(1, SealKeyStrength::CngKsp);
            env.auth_key_algorithm = Some(expected);
            let json = serde_json::to_string(&env).expect("serialize envelope");
            assert!(json.contains(&format!("\"authKeyAlgorithm\":\"{wire}\"")));
            let roundtrip: SealKeyStoreEnvelope =
                serde_json::from_str(&json).expect("deserialize envelope");
            assert_eq!(roundtrip.auth_key_algorithm, Some(expected));

            let transcript =
                canonical_seal_envelope_transcript(&roundtrip, Some(DEFAULT_CNG_KEY_BASE_NAME));
            let text = String::from_utf8(transcript).expect("utf8 transcript");
            assert!(text.contains(&format!("authAlg:{wire}\n")));

            let mirror = PermabanMirrorRecord {
                version: PERMABAN_MIRROR_VERSION,
                generation: 1,
                last_good_permaban: vec!["consent.exe".to_string()],
                cng_key_name: Some(DEFAULT_CNG_KEY_BASE_NAME.to_string()),
                auth_key_algorithm: Some(expected),
                auth_pubkey_sha256_b64: Some("AAAA".to_string()),
                mirror_signature_b64: Some("BBBB".to_string()),
            };
            let mirror_json = serde_json::to_string(&mirror).expect("serialize mirror");
            let mirror_rt: PermabanMirrorRecord =
                serde_json::from_str(&mirror_json).expect("deserialize mirror");
            assert_eq!(mirror_rt.auth_key_algorithm, Some(expected));
        }

        // Mismatched algorithm / digest lengths fail closed.
        assert_eq!(
            validate_transcript_digest_for_algorithm(SealAuthAlgorithm::EcdsaP384, &[0u8; 32]),
            Err(SealStoreError::AuthenticationFailed)
        );
        assert!(
            validate_transcript_digest_for_algorithm(SealAuthAlgorithm::EcdsaP384, &[0u8; 48])
                .is_ok()
        );
        assert_eq!(
            validate_transcript_digest_for_algorithm(SealAuthAlgorithm::EcdsaP256, &[0u8; 48]),
            Err(SealStoreError::AuthenticationFailed)
        );
        assert_eq!(
            validate_transcript_digest_for_algorithm(
                SealAuthAlgorithm::Rsa3072Pkcs1Sha256,
                &[0u8; 48]
            ),
            Err(SealStoreError::AuthenticationFailed)
        );

        // Unknown algorithm strings fail closed in both parser and serde JSON.
        for bad in ["ecdsa-p192", "rsa-1024", "sha1", "none", "ECDSA-P384"] {
            assert_eq!(SealAuthAlgorithm::parse_str(bad), None);
            let mut env = sample_envelope(1, SealKeyStrength::CngKsp);
            env.auth_key_algorithm = Some(SealAuthAlgorithm::EcdsaP384);
            let json = serde_json::to_string(&env)
                .expect("serialize")
                .replace("\"ecdsa-p384\"", &format!("\"{bad}\""));
            assert!(serde_json::from_str::<SealKeyStoreEnvelope>(&json).is_err());
        }
    }

    #[test]
    fn classifies_tpm_key_algorithms_strictly_by_name_bits_and_public_blob() {
        assert_eq!(
            classify_tpm_key_algorithm(Some("ECDSA_P384"), None),
            Some(SealAuthAlgorithm::EcdsaP384)
        );
        assert_eq!(
            classify_tpm_key_algorithm(Some("ECDSA_P384"), Some(384)),
            Some(SealAuthAlgorithm::EcdsaP384)
        );
        assert_eq!(
            classify_tpm_key_algorithm(Some("ECDSA_P384"), Some(256)),
            None
        );
        assert_eq!(
            classify_tpm_key_algorithm(Some("ECDSA_P256"), Some(256)),
            Some(SealAuthAlgorithm::EcdsaP256)
        );
        assert_eq!(
            classify_tpm_key_algorithm(Some("ECDSA"), Some(384)),
            Some(SealAuthAlgorithm::EcdsaP384)
        );
        assert_eq!(
            classify_tpm_key_algorithm(Some("ECDSA"), Some(256)),
            Some(SealAuthAlgorithm::EcdsaP256)
        );
        // Ambiguous "ECDSA" or "RSA" without bit length fails closed.
        assert_eq!(classify_tpm_key_algorithm(Some("ECDSA"), None), None);
        assert_eq!(classify_tpm_key_algorithm(Some("RSA"), None), None);
        assert_eq!(
            classify_tpm_key_algorithm(Some("RSA"), Some(3072)),
            Some(SealAuthAlgorithm::Rsa3072Pkcs1Sha256)
        );
        assert_eq!(
            classify_tpm_key_algorithm(Some("RSA"), Some(2048)),
            Some(SealAuthAlgorithm::RsaPkcs1Sha256)
        );
        assert_eq!(classify_tpm_key_algorithm(Some("RSA"), Some(1024)), None);

        let mut p384_blob = Vec::new();
        p384_blob.extend_from_slice(&BCRYPT_ECDSA_PUBLIC_P384_MAGIC_VALUE.to_le_bytes());
        p384_blob.extend_from_slice(&48u32.to_le_bytes());
        assert_eq!(
            classify_tpm_key_algorithm_from_blob(Some(&p384_blob), None),
            Some(SealAuthAlgorithm::EcdsaP384)
        );

        let mut p256_blob = Vec::new();
        p256_blob.extend_from_slice(&BCRYPT_ECDSA_PUBLIC_P256_MAGIC_VALUE.to_le_bytes());
        p256_blob.extend_from_slice(&32u32.to_le_bytes());
        assert_eq!(
            classify_tpm_key_algorithm_from_blob(Some(&p256_blob), None),
            Some(SealAuthAlgorithm::EcdsaP256)
        );

        let mut rsa3072_blob = Vec::new();
        rsa3072_blob.extend_from_slice(&BCRYPT_RSAPUBLIC_MAGIC_VALUE.to_le_bytes());
        rsa3072_blob.extend_from_slice(&3072u32.to_le_bytes());
        assert_eq!(
            classify_tpm_key_algorithm_from_blob(None, Some(&rsa3072_blob)),
            Some(SealAuthAlgorithm::Rsa3072Pkcs1Sha256)
        );

        let mut rsa2048_blob = Vec::new();
        rsa2048_blob.extend_from_slice(&BCRYPT_RSAPUBLIC_MAGIC_VALUE.to_le_bytes());
        rsa2048_blob.extend_from_slice(&2048u32.to_le_bytes());
        assert_eq!(
            classify_tpm_key_algorithm_from_blob(None, Some(&rsa2048_blob)),
            Some(SealAuthAlgorithm::RsaPkcs1Sha256)
        );

        // Mismatched magic/size fails closed.
        let mut bad_blob = Vec::new();
        bad_blob.extend_from_slice(&BCRYPT_ECDSA_PUBLIC_P384_MAGIC_VALUE.to_le_bytes());
        bad_blob.extend_from_slice(&32u32.to_le_bytes());
        assert_eq!(
            classify_tpm_key_algorithm_from_blob(Some(&bad_blob), None),
            None
        );
    }
}
