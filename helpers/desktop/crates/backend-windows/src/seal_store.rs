//! Seal HMAC key store decision & fail-closed state machine for Windows
//! (RFC 0028 section 4.3 and section 12.1).
//!
//! Provider decision:
//! - Primary: Windows CNG Key Storage Provider (`Microsoft Platform Crypto Provider`,
//!   TPM-backed) labelled `"cng-ksp"`.
//! - Explicit weaker fallback: per-user DPAPI (`CryptProtectData` with
//!   `CRYPTPROTECT_UI_FORBIDDEN`, NEVER `CRYPTPROTECT_LOCAL_MACHINE`) when TPM/KSP
//!   is unavailable, explicitly labelled `"dpapi-fallback"`.
//!
//! Security invariants enforced on every read and write:
//! - Strict protected owner-only DACL `O:<sid>D:P(A;;GA;;;<sid>)` (or `FA` on NTFS
//!   read-back) with zero reparse points; violations fail closed as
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

/// On-disk envelope persisted in `%LOCALAPPDATA%\Browxai\desktop-lists.sealkey`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SealKeyStoreEnvelope {
    pub version: u32,
    pub strength: SealKeyStrength,
    pub generation: u64,
    pub key_check_value: String,
    pub last_good_permaban: Vec<String>,
    pub wrapped_key_b64: String,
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
/// exists on disk (RFC 0025 section 2.3 pre-seed rejection).
pub fn evaluate_seal_store_read(
    envelope: &SealKeyStoreEnvelope,
    unwrapped_key: &[u8],
    sealed_settings_file_exists: bool,
) -> Result<SealStoreReadDecision, SealStoreError> {
    if envelope.version != 1 {
        return Err(SealStoreError::CorruptRecord);
    }
    verify_key_check_value(unwrapped_key, &envelope.key_check_value)?;
    if envelope.generation > 0 && !sealed_settings_file_exists {
        return Ok(SealStoreReadDecision::PreSeededRefused {
            code: SealStoreError::PreSeededKeyStore.code(),
            must_rotate_key: true,
            last_good_permaban: envelope.last_good_permaban.clone(),
        });
    }
    Ok(SealStoreReadDecision::Active {
        strength: envelope.strength,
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
        CryptProtectData, CryptUnprotectData, NCryptFreeObject, NCryptOpenStorageProvider,
        CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB, NCRYPT_PROV_HANDLE,
    };

    use crate::endpoint::win32_fs::{
        verify_path_no_reparse_and_owner_sddl, write_private_file_atomic,
    };
    use crate::pipe::server::to_wide_nul;

    use super::{
        zeroize_bytes, SealKeyStoreEnvelope, SealKeyStrength, SealStoreError,
        CNG_TPM_PROVIDER_NAME, MAX_SEAL_STORE_BYTES,
    };

    /// Probe whether Windows CNG `Microsoft Platform Crypto Provider` (TPM KSP)
    /// can be opened on this host.
    pub fn probe_cng_ksp_available() -> bool {
        let wide = to_wide_nul(CNG_TPM_PROVIDER_NAME);
        let mut provider = NCRYPT_PROV_HANDLE::default();
        // SAFETY: `wide` is NUL-terminated UTF-16; `provider` is freed immediately on success.
        let res = unsafe { NCryptOpenStorageProvider(&mut provider, PCWSTR(wide.as_ptr()), 0) };
        if res.is_ok() && provider.0 != 0 {
            // SAFETY: valid handle returned by NCryptOpenStorageProvider.
            let _ = unsafe { NCryptFreeObject(provider.into()) };
            true
        } else {
            false
        }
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

    /// Unprotect a per-user DPAPI blob (`CRYPTPROTECT_UI_FORBIDDEN`).
    pub fn dpapi_unprotect_user_only(ciphertext: &[u8]) -> Result<Vec<u8>, SealStoreError> {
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
        Ok(out)
    }

    /// Persist a DPAPI-wrapped seal key envelope under strict owner-only `D:P` NTFS ACL.
    pub fn write_dpapi_seal_store_verified(
        path: &Path,
        owner_sid: &str,
        key_bytes: &[u8],
        generation: u64,
        last_good_permaban: Vec<String>,
    ) -> Result<SealKeyStoreEnvelope, SealStoreError> {
        let wrapped = dpapi_protect_user_only(key_bytes)?;
        let envelope = SealKeyStoreEnvelope {
            version: 1,
            strength: SealKeyStrength::DpapiFallback,
            generation,
            key_check_value: crate::sha256::sha256_hex(key_bytes),
            last_good_permaban,
            wrapped_key_b64: BASE64.encode(&wrapped),
        };
        let json = serde_json::to_vec(&envelope).map_err(|_| SealStoreError::CorruptRecord)?;
        write_private_file_atomic(path, &json, owner_sid)
            .map_err(|_| SealStoreError::UntrustedSealStore)?;
        Ok(envelope)
    }

    /// Read and unwrap a DPAPI seal store file after verifying parent + file
    /// carry strict owner-only `D:P` NTFS ACLs and zero reparse points.
    pub fn read_dpapi_seal_store_verified(
        path: &Path,
        owner_sid: &str,
    ) -> Result<(SealKeyStoreEnvelope, Vec<u8>), SealStoreError> {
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
        let key = dpapi_unprotect_user_only(&wrapped)?;
        Ok((envelope, key))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE_SID: &str = "S-1-5-21-3623811015-3361044348-30300820-1013";

    fn sample_key() -> [u8; 32] {
        [0x42u8; 32]
    }

    fn sample_envelope(generation: u64, strength: SealKeyStrength) -> SealKeyStoreEnvelope {
        let key = sample_key();
        SealKeyStoreEnvelope {
            version: 1,
            strength,
            generation,
            key_check_value: sha256_hex(&key),
            last_good_permaban: vec!["path:c:\\windows\\system32\\consent.exe".to_string()],
            wrapped_key_b64: "AAAA".to_string(),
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
    fn rejects_pre_seeded_key_store_when_generation_positive_and_settings_absent() {
        let key = sample_key();
        let env = sample_envelope(3, SealKeyStrength::CngKsp);

        // Sealed file exists -> active.
        assert_eq!(
            evaluate_seal_store_read(&env, &key, true),
            Ok(SealStoreReadDecision::Active {
                strength: SealKeyStrength::CngKsp,
                generation: 3,
                last_good_permaban: env.last_good_permaban.clone(),
            })
        );

        // Sealed file absent while generation > 0 -> pre-seeded refusal + rotate required.
        assert_eq!(
            evaluate_seal_store_read(&env, &key, false),
            Ok(SealStoreReadDecision::PreSeededRefused {
                code: "pre-seeded-key-store",
                must_rotate_key: true,
                last_good_permaban: env.last_good_permaban.clone(),
            })
        );

        // Wrong KCV -> corrupt record fail-closed.
        let mut wrong_key = key;
        wrong_key[0] ^= 0xff;
        assert_eq!(
            evaluate_seal_store_read(&env, &wrong_key, true),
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
