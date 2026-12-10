//! Seal HMAC key store for Windows (RFC 0028 section 4.3 and section 12.1).
//!
//! Provider decision:
//! - Primary: Windows CNG Key Storage Provider (`Microsoft Platform Crypto Provider`,
//!   TPM-backed RSA-2048 OAEP-SHA256 wrapping key) labelled `"cng-ksp"`.
//! - Explicit weaker fallback: per-user DPAPI (`CryptProtectData` with
//!   `CRYPTPROTECT_UI_FORBIDDEN`, NEVER `CRYPTPROTECT_LOCAL_MACHINE`) when TPM/KSP
//!   is unavailable, explicitly labelled `"dpapi-fallback"`.
//!
//! Security invariants enforced on every read and write:
//! - Reported `SealKeyStrength` is NEVER trusted from JSON metadata: it is
//!   derived strictly from which cryptographic backend actually decrypted the
//!   wrapped blob (tampering a DPAPI envelope's `wrappingMode` to `"cng-ksp"`
//!   fails `NCryptDecrypt` and cannot spoof CNG KSP).
//! - Unwrapped key material is wrapped in `ZeroizingKey`, zeroizing memory on
//!   every drop path.
//! - Strict protected owner-only DACL `O:<sid>D:P(A;;GA;;;<sid>)` (or `FA` on
//!   NTFS read-back) with zero reparse points; violations fail closed as
//!   `untrusted-seal-store` and block every settings write.
//! - Pre-seed rejection (RFC 0025 section 2.3): if `generation > 0` while no
//!   sealed settings file exists on disk yet, refuse with `pre-seeded-key-store`,
//!   drop all file desktop allows fail-closed, and require rotation to a fresh
//!   256-bit HMAC key on the next owner-authenticated write.

use serde::{Deserialize, Serialize};

use crate::pipe::validate_user_only_fs_sddl;
use crate::sha256::sha256_hex;

/// Maximum byte size of `desktop-lists.sealkey`.
pub const MAX_SEAL_STORE_BYTES: usize = 64 * 1024;

/// Required HMAC seal key length in bytes (256 bits).
pub const SEAL_KEY_LEN_BYTES: usize = 32;

/// Primary CNG KSP provider name on Windows (TPM-backed).
pub const CNG_TPM_PROVIDER_NAME: &str = "Microsoft Platform Crypto Provider";

/// Default CNG KSP persisted wrapping key name.
pub const DEFAULT_CNG_WRAP_KEY_NAME: &str = "BrowxaiDesktopListsSealWrapKeyV1";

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

/// Stable, value-free error codes returned when the seal key store fails closed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SealStoreError {
    UntrustedSealStore,
    PreSeededKeyStore,
    CorruptRecord,
    LockedOrUnreadable,
    ProviderUnavailable,
}

impl SealStoreError {
    pub const fn code(&self) -> &'static str {
        match self {
            Self::UntrustedSealStore => "untrusted-seal-store",
            Self::PreSeededKeyStore => "pre-seeded-key-store",
            Self::CorruptRecord => "corrupt-seal-store",
            Self::LockedOrUnreadable => "locked-seal-store",
            Self::ProviderUnavailable => "seal-provider-unavailable",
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
/// from the cryptographic decryption path that succeeded.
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
}

/// Outcome of evaluating a seal key store read against disk state.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SealStoreReadDecision {
    Active {
        strength: SealKeyStrength,
        generation: u64,
        last_good_permaban: Vec<String>,
    },
    PreSeededRefused {
        code: &'static str,
        must_rotate_key: bool,
        last_good_permaban: Vec<String>,
    },
}

/// Choose the seal key strength from hardware CNG KSP availability.
pub const fn select_seal_key_strength(cng_ksp_available: bool) -> SealKeyStrength {
    if cng_ksp_available {
        SealKeyStrength::CngKsp
    } else {
        SealKeyStrength::DpapiFallback
    }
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

/// Verify an unwrapped 256-bit key against its persisted SHA-256 `keyCheckValue`.
pub fn verify_key_check_value(
    key_bytes: &[u8],
    expected_kcv_hex: &str,
) -> Result<(), SealStoreError> {
    if key_bytes.len() != SEAL_KEY_LEN_BYTES {
        return Err(SealStoreError::CorruptRecord);
    }
    if expected_kcv_hex.len() != 64
        || !expected_kcv_hex
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return Err(SealStoreError::CorruptRecord);
    }
    let actual = sha256_hex(key_bytes);
    let mut diff = 0u8;
    for (a, b) in actual
        .as_bytes()
        .iter()
        .zip(expected_kcv_hex.as_bytes().iter())
    {
        diff |= a ^ b;
    }
    if diff == 0 {
        Ok(())
    } else {
        Err(SealStoreError::CorruptRecord)
    }
}

/// Evaluate a parsed seal store envelope against whether a sealed settings file
/// exists on disk (RFC 0025 section 2.3 pre-seed rejection), using ONLY the
/// cryptographically verified `actual_strength` (never trusting JSON metadata).
pub fn evaluate_seal_store_read(
    envelope: &SealKeyStoreEnvelope,
    unwrapped_key: &ZeroizingKey,
    actual_strength: SealKeyStrength,
    sealed_settings_file_exists: bool,
) -> Result<SealStoreReadDecision, SealStoreError> {
    if envelope.version != 1 {
        return Err(SealStoreError::CorruptRecord);
    }
    if envelope.wrapping_mode != actual_strength {
        return Err(SealStoreError::CorruptRecord);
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
        NCryptDecrypt, NCryptDeleteKey, NCryptEncrypt, NCryptFinalizeKey, NCryptFreeObject,
        NCryptOpenKey, NCryptOpenStorageProvider, NCryptSetProperty, BCRYPT_OAEP_PADDING_INFO,
        BCRYPT_RSA_ALGORITHM, BCRYPT_SHA256_ALGORITHM, BCRYPT_USE_SYSTEM_PREFERRED_RNG,
        CERT_KEY_SPEC, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB, NCRYPT_FLAGS,
        NCRYPT_KEY_HANDLE, NCRYPT_LENGTH_PROPERTY, NCRYPT_PAD_OAEP_FLAG, NCRYPT_PROV_HANDLE,
    };

    use crate::endpoint::win32_fs::{
        verify_path_no_reparse_and_owner_sddl, write_private_file_atomic,
    };
    use crate::pipe::server::to_wide_nul;

    use super::{
        zeroize_bytes, SealKeyStoreEnvelope, SealKeyStrength, SealStoreError, ZeroizingKey,
        CNG_TPM_PROVIDER_NAME, MAX_SEAL_STORE_BYTES, SEAL_KEY_LEN_BYTES,
    };

    struct ProvGuard(NCRYPT_PROV_HANDLE);
    impl Drop for ProvGuard {
        fn drop(&mut self) {
            if self.0 .0 != 0 {
                // SAFETY: valid CNG provider handle.
                let _ = unsafe { NCryptFreeObject(self.0.into()) };
            }
        }
    }

    struct KeyGuard(NCRYPT_KEY_HANDLE);
    impl Drop for KeyGuard {
        fn drop(&mut self) {
            if self.0 .0 != 0 {
                // SAFETY: valid CNG key handle.
                let _ = unsafe { NCryptFreeObject(self.0.into()) };
            }
        }
    }

    fn open_tpm_provider() -> Result<ProvGuard, SealStoreError> {
        let wide = to_wide_nul(CNG_TPM_PROVIDER_NAME);
        let mut prov = NCRYPT_PROV_HANDLE::default();
        // SAFETY: `wide` is NUL-terminated UTF-16; owned by ProvGuard.
        unsafe { NCryptOpenStorageProvider(&mut prov, PCWSTR(wide.as_ptr()), 0) }
            .map_err(|_| SealStoreError::ProviderUnavailable)?;
        if prov.0 == 0 {
            return Err(SealStoreError::ProviderUnavailable);
        }
        Ok(ProvGuard(prov))
    }

    /// Probe whether Windows CNG `Microsoft Platform Crypto Provider` (TPM KSP)
    /// can be opened on this host.
    pub fn probe_cng_ksp_available() -> bool {
        open_tpm_provider().is_ok()
    }

    fn open_or_create_cng_wrap_key(
        prov: NCRYPT_PROV_HANDLE,
        key_name: &str,
        create_if_missing: bool,
    ) -> Result<KeyGuard, SealStoreError> {
        let key_wide = to_wide_nul(key_name);
        let mut key = NCRYPT_KEY_HANDLE::default();
        // SAFETY: attempts to open an existing persisted non-exportable RSA key in TPM KSP.
        if unsafe {
            NCryptOpenKey(
                prov,
                &mut key,
                PCWSTR(key_wide.as_ptr()),
                CERT_KEY_SPEC(0),
                NCRYPT_FLAGS(0),
            )
        }
        .is_ok()
            && key.0 != 0
        {
            return Ok(KeyGuard(key));
        }
        if !create_if_missing {
            return Err(SealStoreError::LockedOrUnreadable);
        }
        // SAFETY: creates a non-exportable 2048-bit RSA wrapping key in Microsoft Platform Crypto Provider.
        unsafe {
            NCryptCreatePersistedKey(
                prov,
                &mut key,
                BCRYPT_RSA_ALGORITHM,
                PCWSTR(key_wide.as_ptr()),
                CERT_KEY_SPEC(0),
                NCRYPT_FLAGS(0),
            )
        }
        .map_err(|_| SealStoreError::ProviderUnavailable)?;
        let guard = KeyGuard(key);
        let bits: u32 = 2048;
        // SAFETY: sets key length property to 2048 bits before finalizing.
        unsafe {
            NCryptSetProperty(
                guard.0.into(),
                NCRYPT_LENGTH_PROPERTY,
                &bits.to_ne_bytes(),
                NCRYPT_FLAGS(0),
            )
        }
        .map_err(|_| SealStoreError::ProviderUnavailable)?;
        // SAFETY: finalizes the persisted TPM KSP wrapping key.
        unsafe { NCryptFinalizeKey(guard.0, NCRYPT_FLAGS(0)) }
            .map_err(|_| SealStoreError::ProviderUnavailable)?;
        Ok(guard)
    }

    /// Wrap a 32-byte seal key via `Microsoft Platform Crypto Provider` RSA-OAEP-SHA256.
    pub fn cng_ksp_wrap_key(key_name: &str, plaintext: &[u8]) -> Result<Vec<u8>, SealStoreError> {
        let prov = open_tpm_provider()?;
        let wrap_key = open_or_create_cng_wrap_key(prov.0, key_name, true)?;
        let padding = BCRYPT_OAEP_PADDING_INFO {
            pszAlgId: BCRYPT_SHA256_ALGORITHM,
            pbLabel: ptr::null_mut(),
            cbLabel: 0,
        };
        let mut needed: u32 = 0;
        // SAFETY: size query for OAEP-SHA256 RSA encryption on TPM KSP key.
        unsafe {
            NCryptEncrypt(
                wrap_key.0,
                Some(plaintext),
                Some((&padding as *const BCRYPT_OAEP_PADDING_INFO).cast::<c_void>()),
                None,
                &mut needed,
                NCRYPT_PAD_OAEP_FLAG,
            )
        }
        .map_err(|_| SealStoreError::ProviderUnavailable)?;
        let mut out = vec![0u8; needed as usize];
        let mut written: u32 = 0;
        // SAFETY: encrypts `plaintext` into `out` using TPM KSP OAEP-SHA256.
        unsafe {
            NCryptEncrypt(
                wrap_key.0,
                Some(plaintext),
                Some((&padding as *const BCRYPT_OAEP_PADDING_INFO).cast::<c_void>()),
                Some(&mut out),
                &mut written,
                NCRYPT_PAD_OAEP_FLAG,
            )
        }
        .map_err(|_| SealStoreError::ProviderUnavailable)?;
        out.truncate(written as usize);
        Ok(out)
    }

    /// Unwrap a CNG KSP RSA-OAEP-SHA256 ciphertext into a `ZeroizingKey`.
    pub fn cng_ksp_unwrap_key(
        key_name: &str,
        ciphertext: &[u8],
    ) -> Result<ZeroizingKey, SealStoreError> {
        let prov = open_tpm_provider()?;
        let wrap_key = open_or_create_cng_wrap_key(prov.0, key_name, false)?;
        let padding = BCRYPT_OAEP_PADDING_INFO {
            pszAlgId: BCRYPT_SHA256_ALGORITHM,
            pbLabel: ptr::null_mut(),
            cbLabel: 0,
        };
        let mut needed: u32 = 0;
        // SAFETY: size query for OAEP-SHA256 RSA decryption on TPM KSP key.
        unsafe {
            NCryptDecrypt(
                wrap_key.0,
                Some(ciphertext),
                Some((&padding as *const BCRYPT_OAEP_PADDING_INFO).cast::<c_void>()),
                None,
                &mut needed,
                NCRYPT_PAD_OAEP_FLAG,
            )
        }
        .map_err(|_| SealStoreError::LockedOrUnreadable)?;
        let mut out = vec![0u8; needed as usize];
        let mut written: u32 = 0;
        // SAFETY: decrypts into `out` which is wrapped immediately in ZeroizingKey.
        let res = unsafe {
            NCryptDecrypt(
                wrap_key.0,
                Some(ciphertext),
                Some((&padding as *const BCRYPT_OAEP_PADDING_INFO).cast::<c_void>()),
                Some(&mut out),
                &mut written,
                NCRYPT_PAD_OAEP_FLAG,
            )
        };
        if res.is_err() {
            zeroize_bytes(&mut out);
            return Err(SealStoreError::LockedOrUnreadable);
        }
        out.truncate(written as usize);
        Ok(ZeroizingKey::new(out))
    }

    /// Delete a persisted CNG KSP wrapping key (used in test cleanup and rotation teardown).
    pub fn cng_ksp_delete_key(key_name: &str) -> Result<(), SealStoreError> {
        let prov = open_tpm_provider()?;
        let key_wide = to_wide_nul(key_name);
        let mut key = NCRYPT_KEY_HANDLE::default();
        // SAFETY: opens existing key to delete it.
        unsafe {
            NCryptOpenKey(
                prov.0,
                &mut key,
                PCWSTR(key_wide.as_ptr()),
                CERT_KEY_SPEC(0),
                NCRYPT_FLAGS(0),
            )
        }
        .map_err(|_| SealStoreError::LockedOrUnreadable)?;
        // SAFETY: NCryptDeleteKey deletes and frees the key handle on success.
        let res = unsafe { NCryptDeleteKey(key, 0) };
        if res.is_err() {
            let _ = unsafe { NCryptFreeObject(key.into()) };
            return Err(SealStoreError::ProviderUnavailable);
        }
        Ok(())
    }

    /// Protect `plaintext` with per-user DPAPI (`CRYPTPROTECT_UI_FORBIDDEN`,
    /// NEVER `CRYPTPROTECT_LOCAL_MACHINE`).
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
        // SAFETY: `input` points to valid `copy` slice; `output.pbData` is freed with LocalFree.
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

    /// Wrap and persist a 32-byte seal key using CNG KSP primary (with explicit
    /// DPAPI fallback only when CNG KSP is unavailable) under strict `D:P` NTFS ACL.
    pub fn write_seal_store_verified(
        path: &Path,
        owner_sid: &str,
        key_bytes: &[u8],
        generation: u64,
        last_good_permaban: Vec<String>,
        cng_key_name: &str,
    ) -> Result<(SealKeyStoreEnvelope, SealKeyStrength), SealStoreError> {
        if key_bytes.len() != SEAL_KEY_LEN_BYTES {
            return Err(SealStoreError::CorruptRecord);
        }
        let (wrapped, actual_strength, recorded_key_name) =
            match cng_ksp_wrap_key(cng_key_name, key_bytes) {
                Ok(blob) => (
                    blob,
                    SealKeyStrength::CngKsp,
                    Some(cng_key_name.to_string()),
                ),
                Err(_) => (
                    dpapi_protect_user_only(key_bytes)?,
                    SealKeyStrength::DpapiFallback,
                    None,
                ),
            };
        let envelope = SealKeyStoreEnvelope {
            version: 1,
            wrapping_mode: actual_strength,
            generation,
            key_check_value: crate::sha256::sha256_hex(key_bytes),
            last_good_permaban,
            wrapped_key_b64: BASE64.encode(&wrapped),
            cng_key_name: recorded_key_name,
        };
        let json = serde_json::to_vec(&envelope).map_err(|_| SealStoreError::CorruptRecord)?;
        write_private_file_atomic(path, &json, owner_sid)
            .map_err(|_| SealStoreError::UntrustedSealStore)?;
        Ok((envelope, actual_strength))
    }

    /// Generate a fresh 256-bit HMAC seal key via `BCryptGenRandom`, advance
    /// `generation`, and persist via CNG KSP primary / DPAPI fallback.
    pub fn rotate_seal_store_verified(
        path: &Path,
        owner_sid: &str,
        previous_generation: u64,
        last_good_permaban: Vec<String>,
        cng_key_name: &str,
    ) -> Result<(SealKeyStoreEnvelope, ZeroizingKey, SealKeyStrength), SealStoreError> {
        let mut raw = vec![0u8; SEAL_KEY_LEN_BYTES];
        // SAFETY: fills 32 bytes from Windows system-preferred CSPRNG.
        unsafe { BCryptGenRandom(None, &mut raw, BCRYPT_USE_SYSTEM_PREFERRED_RNG) }
            .ok()
            .map_err(|_| SealStoreError::ProviderUnavailable)?;
        let key = ZeroizingKey::new(raw);
        let next_gen = previous_generation.saturating_add(1).max(1);
        let (env, strength) = write_seal_store_verified(
            path,
            owner_sid,
            key.as_bytes(),
            next_gen,
            last_good_permaban,
            cng_key_name,
        )?;
        Ok((env, key, strength))
    }

    /// Persist a DPAPI-wrapped seal key envelope explicitly (used for fallback tests).
    pub fn write_dpapi_seal_store_verified(
        path: &Path,
        owner_sid: &str,
        key_bytes: &[u8],
        generation: u64,
        last_good_permaban: Vec<String>,
    ) -> Result<SealKeyStoreEnvelope, SealStoreError> {
        if key_bytes.len() != SEAL_KEY_LEN_BYTES {
            return Err(SealStoreError::CorruptRecord);
        }
        let wrapped = dpapi_protect_user_only(key_bytes)?;
        let envelope = SealKeyStoreEnvelope {
            version: 1,
            wrapping_mode: SealKeyStrength::DpapiFallback,
            generation,
            key_check_value: crate::sha256::sha256_hex(key_bytes),
            last_good_permaban,
            wrapped_key_b64: BASE64.encode(&wrapped),
            cng_key_name: None,
        };
        let json = serde_json::to_vec(&envelope).map_err(|_| SealStoreError::CorruptRecord)?;
        write_private_file_atomic(path, &json, owner_sid)
            .map_err(|_| SealStoreError::UntrustedSealStore)?;
        Ok(envelope)
    }

    /// Read and unwrap a seal store file after verifying parent + file carry
    /// strict owner-only `D:P` NTFS ACLs and zero reparse points.
    /// Reported `SealKeyStrength` comes strictly from the decryption backend
    /// that succeeded (a DPAPI blob cannot spoof `"cng-ksp"`).
    pub fn read_seal_store_verified(
        path: &Path,
        owner_sid: &str,
        default_cng_key_name: &str,
    ) -> Result<(SealKeyStoreEnvelope, ZeroizingKey, SealKeyStrength), SealStoreError> {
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
        let wrapped = BASE64
            .decode(envelope.wrapped_key_b64.as_bytes())
            .map_err(|_| SealStoreError::CorruptRecord)?;

        let (key, actual_strength) = match envelope.wrapping_mode {
            SealKeyStrength::CngKsp => {
                let name = envelope
                    .cng_key_name
                    .as_deref()
                    .unwrap_or(default_cng_key_name);
                // Strictly require real CNG KSP decryption; NEVER fall back to DPAPI here.
                let k = cng_ksp_unwrap_key(name, &wrapped)?;
                (k, SealKeyStrength::CngKsp)
            }
            SealKeyStrength::DpapiFallback => {
                let k = dpapi_unprotect_user_only(&wrapped)?;
                (k, SealKeyStrength::DpapiFallback)
            }
        };
        Ok((envelope, key, actual_strength))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE_SID: &str = "S-1-5-21-3623811015-3361044348-30300820-1013";

    fn sample_key() -> [u8; 32] {
        [0x42u8; 32]
    }

    fn sample_envelope(generation: u64, wrapping_mode: SealKeyStrength) -> SealKeyStoreEnvelope {
        let key = sample_key();
        SealKeyStoreEnvelope {
            version: 1,
            wrapping_mode,
            generation,
            key_check_value: sha256_hex(&key),
            last_good_permaban: vec!["path:c:\\windows\\system32\\consent.exe".to_string()],
            wrapped_key_b64: "AAAA".to_string(),
            cng_key_name: None,
        }
    }

    #[test]
    fn selects_cng_ksp_primary_and_labelled_dpapi_fallback() {
        assert_eq!(select_seal_key_strength(true), SealKeyStrength::CngKsp);
        assert_eq!(select_seal_key_strength(true).as_str(), "cng-ksp");
        assert_eq!(
            select_seal_key_strength(false),
            SealKeyStrength::DpapiFallback
        );
        assert_eq!(select_seal_key_strength(false).as_str(), "dpapi-fallback");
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
    fn rejects_spoofed_strength_and_pre_seeded_key_store() {
        let key = ZeroizingKey::new(sample_key().to_vec());
        let env = sample_envelope(3, SealKeyStrength::CngKsp);

        // Tampered JSON claiming CngKsp when DPAPI actually decrypted -> refused.
        assert_eq!(
            evaluate_seal_store_read(&env, &key, SealKeyStrength::DpapiFallback, true),
            Err(SealStoreError::CorruptRecord)
        );

        // Sealed file exists + matching actual strength -> active.
        assert_eq!(
            evaluate_seal_store_read(&env, &key, SealKeyStrength::CngKsp, true),
            Ok(SealStoreReadDecision::Active {
                strength: SealKeyStrength::CngKsp,
                generation: 3,
                last_good_permaban: env.last_good_permaban.clone(),
            })
        );

        // Sealed file absent while generation > 0 -> pre-seeded refusal + rotate required.
        assert_eq!(
            evaluate_seal_store_read(&env, &key, SealKeyStrength::CngKsp, false),
            Ok(SealStoreReadDecision::PreSeededRefused {
                code: "pre-seeded-key-store",
                must_rotate_key: true,
                last_good_permaban: env.last_good_permaban.clone(),
            })
        );

        // Wrong KCV -> corrupt record fail-closed.
        let mut wrong = sample_key();
        wrong[0] ^= 0xff;
        let wrong_key = ZeroizingKey::new(wrong.to_vec());
        assert_eq!(
            evaluate_seal_store_read(&env, &wrong_key, SealKeyStrength::CngKsp, true),
            Err(SealStoreError::CorruptRecord)
        );
    }

    #[test]
    fn zeroizes_sensitive_key_buffer() {
        let mut key = sample_key();
        zeroize_bytes(&mut key);
        assert!(key.iter().all(|&b| b == 0));
    }
}
