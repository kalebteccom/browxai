//! Live Windows 11 hardware TPM 2.0 / CNG KSP seal store integration tests
//! (RFC 0028 sections 4.3 and 12.1; RFC 0025 section 2.3).

#[cfg(windows)]
mod live_seal_tests {
    use std::fs;
    use std::path::PathBuf;
    use std::time::{SystemTime, UNIX_EPOCH};

    use base64::engine::general_purpose::STANDARD as BASE64;
    use base64::Engine as _;
    use browxai_desktop_backend_windows::endpoint::win32_fs::{
        ensure_private_dir_chain, write_private_file_atomic,
    };
    use browxai_desktop_backend_windows::pipe::server::current_process_user_sid;
    use browxai_desktop_backend_windows::seal_store::win32_seal::{
        cng_ksp_delete_key_family, cng_ksp_wrap_key, dpapi_protect_user_only,
        generate_seal_key_bytes, probe_tpm_provider_available, read_seal_store_verified,
        write_seal_store_verified,
    };
    use browxai_desktop_backend_windows::seal_store::{
        compute_key_check_value, evaluate_seal_store_read, SealKeyStoreEnvelope, SealKeyStrength,
        SealStoreError, SealStoreReadDecision, UserPresencePolicy, SEAL_STORE_ENVELOPE_VERSION,
    };

    struct Cleanup {
        dir: PathBuf,
        key_base: String,
    }

    impl Drop for Cleanup {
        fn drop(&mut self) {
            let _ = cng_ksp_delete_key_family(&self.key_base);
            let _ = fs::remove_dir_all(&self.dir);
        }
    }

    fn unique_suffix() -> String {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("time")
            .as_nanos();
        format!("{}-{nanos}", std::process::id())
    }

    #[test]
    fn live_tpm_authenticated_seal_store_blocks_planting_replay_downgrade_and_preseed() {
        let sid = current_process_user_sid().expect("current user SID");
        let suffix = unique_suffix();
        let dir = std::env::temp_dir().join(format!("browxai-seal-test-{suffix}"));
        let key_base = format!("BrowxaiSealTest_{suffix}");
        let _cleanup = Cleanup {
            dir: dir.clone(),
            key_base: key_base.clone(),
        };

        ensure_private_dir_chain(&dir, &sid).expect("private dir chain");
        let store_path = dir.join("desktop-lists.sealkey");
        let bans = vec!["path:c:\\windows\\system32\\consent.exe".to_string()];

        let key1 = generate_seal_key_bytes().expect("generate key 1");
        let (env1, strength1) = write_seal_store_verified(
            &store_path,
            &sid,
            key1.as_bytes(),
            1,
            bans.clone(),
            &key_base,
            UserPresencePolicy::None,
        )
        .expect("write generation 1");

        let tpm_available = probe_tpm_provider_available();
        if tpm_available {
            assert_eq!(strength1, SealKeyStrength::CngKsp);
            assert!(env1.envelope_signature_b64.is_some());
            assert!(env1.auth_key_algorithm.is_some());
        } else {
            assert_eq!(strength1, SealKeyStrength::DpapiFallback);
        }

        // Round-trip verified read at generation 1.
        let (read_env1, read_key1, read_strength1, tpm_gen1) =
            read_seal_store_verified(&store_path, &sid, &key_base).expect("read gen 1");
        assert_eq!(read_strength1, strength1);
        assert_eq!(read_key1.as_bytes(), key1.as_bytes());
        assert_eq!(read_env1.generation, 1);

        // RFC 0025 section 2.3 pre-seed refusal when sealed settings file is absent.
        let preseed = evaluate_seal_store_read(
            &read_env1,
            &read_key1,
            read_strength1,
            tpm_available,
            tpm_gen1,
            read_strength1 == SealKeyStrength::CngKsp,
            false,
        )
        .expect("evaluate pre-seed");
        assert_eq!(
            preseed,
            SealStoreReadDecision::PreSeededRefused {
                code: "pre-seeded-key-store",
                must_rotate_key: true,
                last_good_permaban: bans.clone(),
            }
        );

        let saved_gen1_bytes = fs::read(&store_path).expect("save gen 1 bytes");

        if tpm_available {
            // 1. Public-key planting attack: encrypt an attacker key under the public
            //    RSA wrapping key and plant an unauthenticated / signature-mismatched envelope.
            let attacker_key = [0x99u8; 32];
            let attacker_wrapped = cng_ksp_wrap_key(&key_base, &attacker_key).expect("wrap");
            let mut planted = read_env1.clone();
            planted.key_check_value = compute_key_check_value(&attacker_key).expect("kcv");
            planted.wrapped_key_b64 = BASE64.encode(&attacker_wrapped);
            let planted_bytes = serde_json::to_vec_pretty(&planted).expect("json");
            write_private_file_atomic(&store_path, &planted_bytes, &sid).expect("plant");
            assert_eq!(
                read_seal_store_verified(&store_path, &sid, &key_base).err(),
                Some(SealStoreError::AuthenticationFailed)
            );

            // Restore gen 1 and advance cleanly to generation 2 (deleting .auth.g1 in TPM).
            write_private_file_atomic(&store_path, &saved_gen1_bytes, &sid).expect("restore gen1");
            let key2 = generate_seal_key_bytes().expect("generate key 2");
            let (_, strength2) = write_seal_store_verified(
                &store_path,
                &sid,
                key2.as_bytes(),
                2,
                bans.clone(),
                &key_base,
                UserPresencePolicy::None,
            )
            .expect("write generation 2");
            assert_eq!(strength2, SealKeyStrength::CngKsp);

            // Writing a non-monotonic generation (<= 2) fails closed.
            assert_eq!(
                write_seal_store_verified(
                    &store_path,
                    &sid,
                    key2.as_bytes(),
                    2,
                    bans.clone(),
                    &key_base,
                    UserPresencePolicy::None,
                )
                .err(),
                Some(SealStoreError::StaleGeneration)
            );

            // 2. Anti-replay attack: restore the genuinely TPM-signed generation 1 envelope.
            write_private_file_atomic(&store_path, &saved_gen1_bytes, &sid).expect("replay gen1");
            assert_eq!(
                read_seal_store_verified(&store_path, &sid, &key_base).err(),
                Some(SealStoreError::StaleGeneration)
            );

            // 3. Anti-downgrade attack: plant a valid DPAPI-fallback envelope on a TPM host.
            let dpapi_blob = dpapi_protect_user_only(key2.as_bytes()).expect("dpapi protect");
            let dpapi_env = SealKeyStoreEnvelope {
                version: SEAL_STORE_ENVELOPE_VERSION,
                wrapping_mode: SealKeyStrength::DpapiFallback,
                generation: 3,
                key_check_value: compute_key_check_value(key2.as_bytes()).expect("kcv"),
                last_good_permaban: bans,
                wrapped_key_b64: BASE64.encode(&dpapi_blob),
                cng_key_name: None,
                auth_key_algorithm: None,
                envelope_signature_b64: None,
                user_presence_policy: UserPresencePolicy::None,
            };
            let dpapi_bytes = serde_json::to_vec_pretty(&dpapi_env).expect("dpapi json");
            write_private_file_atomic(&store_path, &dpapi_bytes, &sid).expect("write dpapi");
            assert_eq!(
                read_seal_store_verified(&store_path, &sid, &key_base).err(),
                Some(SealStoreError::DowngradeRefused)
            );
        }
    }
}
