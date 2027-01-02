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
        ensure_private_dir, write_private_file_atomic,
    };
    use browxai_desktop_backend_windows::pipe::server::current_user_sid;
    use browxai_desktop_backend_windows::seal_cli::{
        win32_cli::{dispatch_seal_command, failure_output, SealCliContext},
        SealMutateResponse, SealReadResponse, SealStatusResponse, SealSubcommand,
    };
    use browxai_desktop_backend_windows::seal_store::win32_seal::{
        cng_ksp_delete_key_family, cng_ksp_wrap_key, create_tpm_auth_key_for_crash_window_test,
        dpapi_protect_user_only, generate_seal_key_bytes, probe_cng_provider_by_name,
        probe_tpm_provider, probe_tpm_provider_available, read_permaban_mirror_verified,
        read_seal_store_verified_with_mirror, write_seal_store_next_generation, MirrorReadOutcome,
        TpmProbeResult,
    };
    use browxai_desktop_backend_windows::seal_store::{
        compute_key_check_value, evaluate_seal_store_read, permaban_mirror_path,
        validate_write_policy, PermabanMirrorRecord, SealKeyStoreEnvelope, SealKeyStrength,
        SealStoreError, SealStoreReadDecision, UserPresencePolicy, SEAL_STORE_ENVELOPE_VERSION,
    };

    fn require_live_tpm_or_skip(test_name: &str) -> bool {
        let state = match probe_tpm_provider() {
            TpmProbeResult::Available(_) => return true,
            TpmProbeResult::Absent(_) => "absent",
            TpmProbeResult::TransientError => "transient-error",
        };
        let required = std::env::var("BROWX_REQUIRE_LIVE_TPM").as_deref() == Ok("1")
            || std::env::var("BROWX_REQUIRE_LIVE_HARDWARE").as_deref() == Ok("1");
        if required {
            panic!(
                "{test_name}: hardware TPM provider unavailable on this host \
                 (probe state: {state}); BROWX_REQUIRE_LIVE_TPM=1 or \
                 BROWX_REQUIRE_LIVE_HARDWARE=1 requires live hardware TPM."
            );
        }
        eprintln!(
            "SKIPPED ({test_name}): TPM provider unavailable on this host \
             (probe state: {state}; set BROWX_REQUIRE_LIVE_TPM=1 to require hardware TPM)"
        );
        false
    }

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
    fn live_tpm_authenticated_seal_store_blocks_planting_replay_downgrade_spoofed_family_and_crash_window(
    ) {
        if !require_live_tpm_or_skip(
            "live_tpm_authenticated_seal_store_blocks_planting_replay_downgrade_spoofed_family_and_crash_window",
        ) {
            return;
        }
        let sid = current_user_sid().expect("current user SID");
        let suffix = unique_suffix();
        let dir = std::env::temp_dir().join(format!("browxai-seal-test-{suffix}"));
        let key_base = format!("BrowxaiSealTest_{suffix}");
        let _cleanup = Cleanup {
            dir: dir.clone(),
            key_base: key_base.clone(),
        };

        ensure_private_dir(&dir, &sid).expect("private dir");
        let store_path = dir.join("desktop-lists.sealkey");
        let bans = vec!["path:c:\\windows\\system32\\consent.exe".to_string()];

        let key1 = generate_seal_key_bytes().expect("generate key 1");
        let write1 = write_seal_store_next_generation(
            &store_path,
            &sid,
            key1.as_bytes(),
            bans.clone(),
            &key_base,
            UserPresencePolicy::None,
        )
        .expect("write generation 1");
        let env1 = write1.envelope;
        let strength1 = write1.strength;
        assert!(write1.superseded_key_delete_warnings.is_empty());
        assert_eq!(env1.generation, 1);

        let tpm_available = probe_tpm_provider_available();
        if tpm_available {
            assert_eq!(strength1, SealKeyStrength::CngKsp);
            assert!(env1.envelope_signature_b64.is_some());
            assert!(env1.auth_key_algorithm.is_some());
        } else {
            assert_eq!(strength1, SealKeyStrength::DpapiFallback);
        }

        // Round-trip verified read at generation 1.
        let read1 = read_seal_store_verified_with_mirror(&store_path, &sid, &key_base);
        assert_eq!(read1.mirrored_permaban, bans);
        let (read_env1, read_key1, read_strength1, tpm_gen1) = read1.result.expect("read gen 1");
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

        let mirror_path = permaban_mirror_path(&store_path);
        let saved_gen1_bytes = fs::read(&store_path).expect("save gen 1 bytes");
        let saved_gen1_mirror = fs::read(&mirror_path).expect("save gen 1 mirror");

        if tpm_available {
            // 1. Public-key planting attack: encrypt an attacker key under the public
            //    RSA wrapping key and plant an envelope -> AuthenticationFailed,
            //    AND mirrored bans STILL returned intact!
            let attacker_key = [0x99u8; 32];
            let attacker_wrapped = cng_ksp_wrap_key(&key_base, &attacker_key).expect("wrap");
            let mut planted = read_env1.clone();
            planted.key_check_value = compute_key_check_value(&attacker_key).expect("kcv");
            planted.wrapped_key_b64 = BASE64.encode(&attacker_wrapped);
            let planted_bytes = serde_json::to_vec_pretty(&planted).expect("json");
            write_private_file_atomic(&store_path, &planted_bytes, &sid).expect("plant");
            let planted_read = read_seal_store_verified_with_mirror(&store_path, &sid, &key_base);
            assert_eq!(
                planted_read.result.err(),
                Some(SealStoreError::AuthenticationFailed)
            );
            assert_eq!(planted_read.mirrored_permaban, bans);

            // 2. Spoofed cngKeyName attack: envelope pointing at a different key family
            //    fails closed against the caller's pinned base name.
            let mut spoofed_family = read_env1.clone();
            spoofed_family.cng_key_name = Some("AttackerOtherFamily".to_string());
            let spoofed_bytes = serde_json::to_vec_pretty(&spoofed_family).expect("json");
            write_private_file_atomic(&store_path, &spoofed_bytes, &sid).expect("spoof family");
            let spoofed_read = read_seal_store_verified_with_mirror(&store_path, &sid, &key_base);
            assert_eq!(
                spoofed_read.result.err(),
                Some(SealStoreError::AuthenticationFailed)
            );
            assert_eq!(spoofed_read.mirrored_permaban, bans);

            // 3. Crash-window simulation: restore gen 1 envelope, then create orphaned
            //    `<base>.auth.g2` in TPM before envelope write -> read fails closed as
            //    StaleGeneration WHILE preserving mirrored bans, and next write advances
            //    cleanly past tpm_max_generation (to generation 3!).
            write_private_file_atomic(&store_path, &saved_gen1_bytes, &sid).expect("restore gen1");
            create_tpm_auth_key_for_crash_window_test(&key_base, 2).expect("create orphaned g2");
            let crash_read = read_seal_store_verified_with_mirror(&store_path, &sid, &key_base);
            assert_eq!(
                crash_read.result.err(),
                Some(SealStoreError::StaleGeneration)
            );
            assert_eq!(crash_read.mirrored_permaban, bans);

            let key3 = generate_seal_key_bytes().expect("generate key 3");
            let write3 = write_seal_store_next_generation(
                &store_path,
                &sid,
                key3.as_bytes(),
                bans.clone(),
                &key_base,
                UserPresencePolicy::None,
            )
            .expect("write recovers cleanly past crash-window g2 to g3");
            let env3 = write3.envelope;
            let strength3 = write3.strength;
            assert!(write3.superseded_key_delete_warnings.is_empty());
            assert_eq!(strength3, SealKeyStrength::CngKsp);
            assert_eq!(env3.generation, 3);

            let read3 = read_seal_store_verified_with_mirror(&store_path, &sid, &key_base);
            assert_eq!(read3.mirrored_permaban, bans);
            let (read_env3, read_key3, _, _) = read3.result.expect("read gen 3");
            assert_eq!(read_env3.generation, 3);
            assert_eq!(read_key3.as_bytes(), key3.as_bytes());

            let saved_gen3_bytes = fs::read(&store_path).expect("save gen 3 bytes");
            let saved_gen3_mirror = fs::read(&mirror_path).expect("save gen 3 mirror");

            // 4. Anti-replay attack: restore genuinely TPM-signed gen 1 envelope -> StaleGeneration + bans preserved.
            write_private_file_atomic(&store_path, &saved_gen1_bytes, &sid).expect("replay gen1");
            let replay_read = read_seal_store_verified_with_mirror(&store_path, &sid, &key_base);
            assert_eq!(
                replay_read.result.err(),
                Some(SealStoreError::StaleGeneration)
            );
            assert_eq!(replay_read.mirrored_permaban, bans);

            // 5. Anti-downgrade attack: plant a valid DPAPI-fallback envelope on a TPM host.
            let dpapi_blob = dpapi_protect_user_only(key3.as_bytes()).expect("dpapi protect");
            let dpapi_env = SealKeyStoreEnvelope {
                version: SEAL_STORE_ENVELOPE_VERSION,
                wrapping_mode: SealKeyStrength::DpapiFallback,
                generation: 4,
                key_check_value: compute_key_check_value(key3.as_bytes()).expect("kcv"),
                last_good_permaban: bans.clone(),
                wrapped_key_b64: BASE64.encode(&dpapi_blob),
                cng_key_name: None,
                auth_key_algorithm: None,
                envelope_signature_b64: None,
                user_presence_policy: UserPresencePolicy::None,
            };
            let dpapi_bytes = serde_json::to_vec_pretty(&dpapi_env).expect("dpapi json");
            write_private_file_atomic(&store_path, &dpapi_bytes, &sid).expect("write dpapi");
            let downgrade_read = read_seal_store_verified_with_mirror(&store_path, &sid, &key_base);
            assert_eq!(
                downgrade_read.result.err(),
                Some(SealStoreError::DowngradeRefused)
            );
            assert_eq!(downgrade_read.mirrored_permaban, bans);

            // Restore clean gen 3 envelope before testing signed permaban mirror attacks.
            write_private_file_atomic(&store_path, &saved_gen3_bytes, &sid).expect("restore gen3");

            // 6. Delete mirror alongside existing seal file -> BOTH read and write fail closed,
            //    while fail-closed read still preserves the sorted union of bans from the envelope.
            fs::remove_file(&mirror_path).expect("delete mirror");
            let del_read = read_seal_store_verified_with_mirror(&store_path, &sid, &key_base);
            assert_eq!(
                del_read.result.err(),
                Some(SealStoreError::LockedOrUnreadable)
            );
            assert_eq!(del_read.mirrored_permaban, bans);
            assert_eq!(
                write_seal_store_next_generation(
                    &store_path,
                    &sid,
                    key3.as_bytes(),
                    Vec::new(),
                    &key_base,
                    UserPresencePolicy::None,
                )
                .err(),
                Some(SealStoreError::LockedOrUnreadable)
            );

            // 7. Truncate mirror to 0 bytes -> BOTH read and write fail closed; envelope bans preserved.
            write_private_file_atomic(&mirror_path, b"", &sid).expect("truncate mirror");
            let trunc_read = read_seal_store_verified_with_mirror(&store_path, &sid, &key_base);
            assert_eq!(trunc_read.result.err(), Some(SealStoreError::CorruptRecord));
            assert_eq!(trunc_read.mirrored_permaban, bans);
            assert_eq!(
                write_seal_store_next_generation(
                    &store_path,
                    &sid,
                    key3.as_bytes(),
                    Vec::new(),
                    &key_base,
                    UserPresencePolicy::None,
                )
                .err(),
                Some(SealStoreError::CorruptRecord)
            );

            // 8. Empty mirror (`lastGoodPermaban: []`) -> signature fails -> BOTH read and write
            //    fail closed; envelope bans still preserved in fail-closed union.
            let mut emptied_mirror: PermabanMirrorRecord =
                serde_json::from_slice(&saved_gen3_mirror).expect("parse gen3 mirror");
            emptied_mirror.last_good_permaban.clear();
            let emptied_bytes = serde_json::to_vec_pretty(&emptied_mirror).expect("json");
            write_private_file_atomic(&mirror_path, &emptied_bytes, &sid).expect("write emptied");
            let empty_read = read_seal_store_verified_with_mirror(&store_path, &sid, &key_base);
            assert_eq!(
                empty_read.result.err(),
                Some(SealStoreError::AuthenticationFailed)
            );
            assert_eq!(empty_read.mirrored_permaban, bans);
            assert_eq!(
                write_seal_store_next_generation(
                    &store_path,
                    &sid,
                    key3.as_bytes(),
                    Vec::new(),
                    &key_base,
                    UserPresencePolicy::None,
                )
                .err(),
                Some(SealStoreError::AuthenticationFailed)
            );

            // 9. Downgrade mirror (replay saved gen 1 mirror onto gen 3 store) -> BOTH read and
            //    write fail closed; union of parseable/verified bans preserved.
            write_private_file_atomic(&mirror_path, &saved_gen1_mirror, &sid)
                .expect("downgrade mirror");
            let dg_mirror_read = read_seal_store_verified_with_mirror(&store_path, &sid, &key_base);
            assert_eq!(
                dg_mirror_read.result.err(),
                Some(SealStoreError::StaleGeneration)
            );
            assert_eq!(dg_mirror_read.mirrored_permaban, bans);
            assert_eq!(
                write_seal_store_next_generation(
                    &store_path,
                    &sid,
                    key3.as_bytes(),
                    Vec::new(),
                    &key_base,
                    UserPresencePolicy::None,
                )
                .err(),
                Some(SealStoreError::StaleGeneration)
            );

            // Restore valid gen 3 mirror.
            write_private_file_atomic(&mirror_path, &saved_gen3_mirror, &sid)
                .expect("restore gen3 mirror");

            // 10. Tampered unsigned generation `999_999` + attacker-planted unverified ban
            //     in envelope:
            //     - Fail-closed read sees planted ban ONLY in `unverified_permaban` and
            //       `mirrored_permaban` (NOT `verified_permaban`).
            //     - Recovery write ignores `999_999` (advances cleanly to gen 4) AND unions
            //       ONLY `verified_permaban`, so the planted unverified ban is NEVER TPM-signed!
            let planted_ban = "path:c:\\windows\\system32\\planted-unverified.exe".to_string();
            let mut high_env = read_env3.clone();
            high_env.generation = 999_999;
            high_env.last_good_permaban.push(planted_ban.clone());
            let high_env_bytes = serde_json::to_vec_pretty(&high_env).expect("high env json");
            write_private_file_atomic(&store_path, &high_env_bytes, &sid).expect("write 999_999");
            let high_read = read_seal_store_verified_with_mirror(&store_path, &sid, &key_base);
            assert_eq!(
                high_read.result.err(),
                Some(SealStoreError::AuthenticationFailed)
            );
            assert_eq!(high_read.verified_permaban, bans);
            assert_eq!(high_read.unverified_permaban, vec![planted_ban.clone()]);
            assert_eq!(
                high_read.mirrored_permaban,
                vec![bans[0].clone(), planted_ban.clone()]
            );

            let key4 = generate_seal_key_bytes().expect("generate key 4");
            let new_ban = "path:c:\\windows\\system32\\cmd.exe".to_string();
            let write4 = write_seal_store_next_generation(
                &store_path,
                &sid,
                key4.as_bytes(),
                vec![new_ban.clone()],
                &key_base,
                UserPresencePolicy::None,
            )
            .expect("recovery write ignores unsigned 999_999 and advances cleanly to gen 4");
            let env4 = write4.envelope;
            let strength4 = write4.strength;
            assert!(write4.superseded_key_delete_warnings.is_empty());
            assert_eq!(strength4, SealKeyStrength::CngKsp);
            assert_eq!(env4.generation, 4);
            let expected_sorted = vec![new_ban.clone(), bans[0].clone()];
            assert_eq!(env4.last_good_permaban, expected_sorted);
            assert!(!env4.last_good_permaban.contains(&planted_ban));

            let read4 = read_seal_store_verified_with_mirror(&store_path, &sid, &key_base);
            let (read_env4, read_key4, _, _) = read4.result.expect("read gen 4");
            assert_eq!(read_env4.generation, 4);
            assert_eq!(read_key4.as_bytes(), key4.as_bytes());
            assert_eq!(read4.verified_permaban, expected_sorted);
            assert!(read4.unverified_permaban.is_empty());
            assert_eq!(read4.mirrored_permaban, expected_sorted);

            // 11. Delete BOTH desktop-lists.sealkey AND permaban mirror while TPM `<base>.auth.g4`
            //     exists -> NOT AbsentClean; BOTH read and write fail closed (cannot reset bans!).
            fs::remove_file(&store_path).expect("delete seal file");
            fs::remove_file(&mirror_path).expect("delete mirror file");
            assert_eq!(
                read_permaban_mirror_verified(&store_path, &sid, &key_base),
                MirrorReadOutcome::Failed(SealStoreError::LockedOrUnreadable)
            );
            let both_del_read = read_seal_store_verified_with_mirror(&store_path, &sid, &key_base);
            assert_eq!(
                both_del_read.result.err(),
                Some(SealStoreError::LockedOrUnreadable)
            );
            assert_eq!(
                write_seal_store_next_generation(
                    &store_path,
                    &sid,
                    key4.as_bytes(),
                    Vec::new(),
                    &key_base,
                    UserPresencePolicy::None,
                )
                .err(),
                Some(SealStoreError::LockedOrUnreadable)
            );
        }
    }

    #[test]
    fn seal_cli_fixed_commands_roundtrip_and_preseed_refusal_live() {
        if !require_live_tpm_or_skip("seal_cli_fixed_commands_roundtrip_and_preseed_refusal_live") {
            return;
        }

        let sid = current_user_sid().expect("current_user_sid");
        let suffix = unique_suffix();
        let dir = std::env::temp_dir().join(format!("browxai-seal-cli-test-{suffix}"));
        let key_base = format!("BrowxaiTestSealCli_{suffix}");
        let _cleanup = Cleanup {
            dir: dir.clone(),
            key_base: key_base.clone(),
        };
        ensure_private_dir(&dir, &sid).expect("private dir");

        let ctx = SealCliContext {
            state_dir: dir.clone(),
            owner_sid: sid.clone(),
            pinned_cng_base_name: key_base,
        };

        // 1. Fresh store: seal-status reports missing, ok=true; seal-read reports missing.
        let status0 = dispatch_seal_command(SealSubcommand::Status, b"{}", &ctx)
            .expect("seal-status initial");
        assert!(status0.exit_success);
        let status0_parsed: SealStatusResponse =
            serde_json::from_str(&status0.stdout_json).expect("parse status0");
        assert!(status0_parsed.ok);
        assert!(!status0_parsed.store_present);

        let read0 =
            dispatch_seal_command(SealSubcommand::Read, b"{}", &ctx).expect("seal-read initial");
        assert!(read0.exit_success);
        let read0_parsed: SealReadResponse =
            serde_json::from_str(&read0.stdout_json).expect("parse read0");
        assert_eq!(read0_parsed.status, "missing");
        assert!(read0_parsed.key_base64.is_none());

        // 2. seal-write creates gen 1 with fresh CSPRNG key and mirrored permaban.
        let write1_req = br#"{"version":1,"lastGoodPermaban":["path:c:\\windows\\system32\\notepad.exe"],"userPresence":"none"}"#;
        let write1 = dispatch_seal_command(SealSubcommand::Write, write1_req, &ctx)
            .expect("seal-write gen 1");
        assert!(write1.exit_success);
        let write1_parsed: SealMutateResponse =
            serde_json::from_str(&write1.stdout_json).expect("parse write1");
        assert!(write1_parsed.ok);
        assert_eq!(write1_parsed.generation, Some(1));
        assert!(write1_parsed.key_base64.is_some());

        // 3. Before daemon-settings.json exists: seal-read triggers evaluate_seal_store_read
        //    pre-seeded refusal (RFC 0025 section 2.3) with zero key emitted and bans preserved.
        let read_preseed =
            dispatch_seal_command(SealSubcommand::Read, b"{}", &ctx).expect("seal-read pre-seeded");
        assert!(read_preseed.exit_success);
        let preseed_parsed: SealReadResponse =
            serde_json::from_str(&read_preseed.stdout_json).expect("parse preseed");
        assert_eq!(preseed_parsed.status, "pre-seeded-refused");
        assert!(preseed_parsed.must_rotate_key);
        assert!(preseed_parsed.key_base64.is_none());
        assert_eq!(
            preseed_parsed.error_code.as_deref(),
            Some("pre-seeded-key-store")
        );
        assert_eq!(
            preseed_parsed.verified_permaban,
            vec!["path:c:\\windows\\system32\\notepad.exe".to_string()]
        );
        assert!(preseed_parsed.unverified_permaban.is_empty());

        // 3b. seal-write on a pre-seeded store (no sealed settings file) MUST also refuse
        //     and NEVER keep or return the pre-seeded key (RFC 0028 section 4.3).
        let write_preseed_req = br#"{"version":1,"lastGoodPermaban":[],"userPresence":"none"}"#;
        let write_preseed = dispatch_seal_command(SealSubcommand::Write, write_preseed_req, &ctx)
            .expect("seal-write pre-seeded");
        assert!(!write_preseed.exit_success);
        let write_preseed_parsed: SealMutateResponse =
            serde_json::from_str(&write_preseed.stdout_json).expect("parse write_preseed");
        assert!(!write_preseed_parsed.ok);
        assert!(write_preseed_parsed.must_rotate_key);
        assert!(write_preseed_parsed.key_base64.is_none());
        assert_eq!(
            write_preseed_parsed.error_code.as_deref(),
            Some("pre-seeded-key-store")
        );

        // 3c. An untrusted/inherited ACL on daemon-settings.json MUST fail closed with an error
        //     instead of treating the file as absent and falsely triggering pre-seeded rotation.
        let settings_bytes =
            br#"{"version":2,"desktopListsGeneration":1,"desktopListsSeal":"placeholder"}"#;
        {
            // Plain fs::write inherits the parent DACL (D:AI...) without protected D:P.
            fs::write(ctx.settings_file_path(), settings_bytes)
                .expect("write inherited-acl settings file");

            let read_bad_acl = dispatch_seal_command(SealSubcommand::Read, b"{}", &ctx)
                .expect("seal-read bad acl");
            assert!(!read_bad_acl.exit_success);
            let bad_acl_parsed: SealReadResponse =
                serde_json::from_str(&read_bad_acl.stdout_json).expect("parse bad acl");
            assert_eq!(bad_acl_parsed.status, "failed");
            assert!(!bad_acl_parsed.must_rotate_key);
            assert!(bad_acl_parsed.key_base64.is_none());
            assert_eq!(
                bad_acl_parsed.error_code.as_deref(),
                Some("untrusted-seal-store")
            );
            let _ = fs::remove_file(ctx.settings_file_path());
        }

        // 4. Write sealed v2 daemon-settings.json under private D:P ACL -> seal-read returns active.
        write_private_file_atomic(&ctx.settings_file_path(), settings_bytes, &sid)
            .expect("write settings file");
        let read_active =
            dispatch_seal_command(SealSubcommand::Read, b"{}", &ctx).expect("seal-read active");
        assert!(read_active.exit_success);
        let active_parsed: SealReadResponse =
            serde_json::from_str(&read_active.stdout_json).expect("parse active");
        assert_eq!(active_parsed.status, "active");
        assert_eq!(active_parsed.key_base64, write1_parsed.key_base64);
        assert_eq!(active_parsed.generation, Some(1));

        // 5. seal-rotate advances generation to 2 with a brand-new key while keeping bans.
        let rotate_req = br#"{"version":1,"lastGoodPermaban":[],"userPresence":"none"}"#;
        let rotate = dispatch_seal_command(SealSubcommand::Rotate, rotate_req, &ctx)
            .expect("seal-rotate gen 2");
        assert!(rotate.exit_success);
        let rotate_parsed: SealMutateResponse =
            serde_json::from_str(&rotate.stdout_json).expect("parse rotate");
        assert!(rotate_parsed.ok);
        assert_eq!(rotate_parsed.generation, Some(2));
        assert_ne!(rotate_parsed.key_base64, write1_parsed.key_base64);
        assert_eq!(
            rotate_parsed.last_good_permaban,
            vec!["path:c:\\windows\\system32\\notepad.exe".to_string()]
        );

        // 6. Legacy over-cap store (260 verified bans > 256 cap):
        //    - seal-read fails closed with cap-exceeded, zero key, and <= 64 KiB JSON.
        //    - seal-rotate adding a new 261st ban refuses with cap-exceeded.
        //    - seal-rotate with empty new additions repairs cleanly (gen 4) and preserves
        //      ALL 260 verified bans without dropping a single one!
        let legacy_bans: Vec<String> = (0..260)
            .map(|i| format!("path:c:\\legacy\\app{i:03}.exe"))
            .collect();
        let legacy_key = generate_seal_key_bytes().expect("generate legacy key");
        write_seal_store_next_generation(
            &ctx.seal_store_path(),
            &sid,
            legacy_key.as_bytes(),
            legacy_bans.clone(),
            &ctx.pinned_cng_base_name,
            UserPresencePolicy::None,
        )
        .expect("plant legacy over-cap verified store (gen 3)");

        let read_overcap =
            dispatch_seal_command(SealSubcommand::Read, b"{}", &ctx).expect("seal-read over-cap");
        assert!(!read_overcap.exit_success);
        assert!(read_overcap.stdout_json.len() <= 64 * 1024);
        let overcap_parsed: SealReadResponse =
            serde_json::from_str(&read_overcap.stdout_json).expect("parse overcap read");
        assert_eq!(overcap_parsed.status, "failed");
        assert!(overcap_parsed.key_base64.is_none());
        assert_eq!(overcap_parsed.error_code.as_deref(), Some("cap-exceeded"));

        let rotate_add_req =
            br#"{"version":1,"lastGoodPermaban":["path:c:\\new\\extra.exe"],"userPresence":"none"}"#;
        let rotate_add = dispatch_seal_command(SealSubcommand::Rotate, rotate_add_req, &ctx)
            .expect("seal-rotate add beyond cap");
        assert!(!rotate_add.exit_success);
        let rotate_add_parsed: SealMutateResponse =
            serde_json::from_str(&rotate_add.stdout_json).expect("parse rotate_add");
        assert!(!rotate_add_parsed.ok);
        assert!(rotate_add_parsed.key_base64.is_none());
        assert_eq!(
            rotate_add_parsed.error_code.as_deref(),
            Some("cap-exceeded")
        );

        let rotate_repair = dispatch_seal_command(SealSubcommand::Rotate, rotate_req, &ctx)
            .expect("seal-rotate repair legacy over-cap");
        assert!(rotate_repair.exit_success);
        let repair_parsed: SealMutateResponse =
            serde_json::from_str(&rotate_repair.stdout_json).expect("parse repair");
        assert!(repair_parsed.ok);
        assert_eq!(repair_parsed.generation, Some(4));
        assert!(repair_parsed.key_base64.is_some());
        // Original gen-1 notepad.exe + all 260 legacy bans = 261 verified bans preserved, zero dropped!
        assert_eq!(repair_parsed.last_good_permaban.len(), 261);
        for ban in &legacy_bans {
            assert!(repair_parsed.last_good_permaban.contains(ban));
        }
    }

    #[test]
    fn hosted_runner_safe_seal_store_fails_closed_when_tpm_provider_unavailable() {
        // Pure policy & unavailable-provider checks run on every Windows host (with or without TPM).
        assert_eq!(
            validate_write_policy(false, SealKeyStrength::CngKsp),
            Err(SealStoreError::ProviderUnavailable)
        );
        assert_eq!(
            validate_write_policy(true, SealKeyStrength::DpapiFallback),
            Err(SealStoreError::DowngradeRefused)
        );
        assert!(!matches!(
            probe_cng_provider_by_name("BrowxaiUnavailableCngProviderForTest"),
            TpmProbeResult::Available(_)
        ));

        for cmd in [
            SealSubcommand::Status,
            SealSubcommand::Read,
            SealSubcommand::Write,
            SealSubcommand::Rotate,
        ] {
            let out = failure_output(cmd, &SealStoreError::ProviderUnavailable);
            assert!(!out.exit_success);
            assert!(out.stdout_json.contains("seal-provider-unavailable"));
            assert!(!out.stdout_json.contains("keyBase64"));
        }

        let sid = current_user_sid().expect("current_user_sid");
        let suffix = unique_suffix();
        let dir = std::env::temp_dir().join(format!("browxai-seal-notpm-{suffix}"));
        let key_base = format!("BrowxaiNoTpmTest_{suffix}");
        let _cleanup = Cleanup {
            dir: dir.clone(),
            key_base: key_base.clone(),
        };
        ensure_private_dir(&dir, &sid).expect("private dir");
        let store_path = dir.join("desktop-lists.sealkey");
        let mirror_path = permaban_mirror_path(&store_path);
        let ctx = SealCliContext {
            state_dir: dir.clone(),
            owner_sid: sid.clone(),
            pinned_cng_base_name: key_base.clone(),
        };

        match probe_tpm_provider() {
            TpmProbeResult::TransientError => {
                // Hosted Windows runner without TPM 2.0: verify live fail-closed refusal
                // across write_seal_store_next_generation, seal-write, and seal-status.
                let key = generate_seal_key_bytes().expect("generate key");
                assert_eq!(
                    write_seal_store_next_generation(
                        &store_path,
                        &sid,
                        key.as_bytes(),
                        vec!["path:c:\\windows\\system32\\consent.exe".to_string()],
                        &key_base,
                        UserPresencePolicy::None,
                    ),
                    Err(SealStoreError::ProviderUnavailable)
                );
                assert!(!store_path.exists());
                assert!(!mirror_path.exists());

                let write_req = br#"{"version":1,"lastGoodPermaban":[],"userPresence":"none"}"#;
                let write_out = dispatch_seal_command(SealSubcommand::Write, write_req, &ctx)
                    .expect("seal-write refusal");
                assert!(!write_out.exit_success);
                let write_parsed: SealMutateResponse =
                    serde_json::from_str(&write_out.stdout_json).expect("parse write refusal");
                assert!(!write_parsed.ok);
                assert!(write_parsed.key_base64.is_none());
                assert_eq!(
                    write_parsed.error_code.as_deref(),
                    Some("seal-provider-unavailable")
                );

                let status_out = dispatch_seal_command(SealSubcommand::Status, b"{}", &ctx)
                    .expect("seal-status refusal");
                assert!(!status_out.exit_success);
                let status_parsed: SealStatusResponse =
                    serde_json::from_str(&status_out.stdout_json).expect("parse status refusal");
                assert!(!status_parsed.ok);
                assert!(!status_parsed.tpm_available);
                assert_eq!(status_parsed.tpm_probe_state, "transient-error");
                assert_eq!(
                    status_parsed.error_code.as_deref(),
                    Some("seal-provider-unavailable")
                );
            }
            TpmProbeResult::Absent(_) => {
                assert_eq!(
                    cng_ksp_wrap_key(&key_base, &[0x11u8; 32]),
                    Err(SealStoreError::ProviderUnavailable)
                );
                let status_out = dispatch_seal_command(SealSubcommand::Status, b"{}", &ctx)
                    .expect("seal-status absent");
                assert!(status_out.exit_success);
                let status_parsed: SealStatusResponse =
                    serde_json::from_str(&status_out.stdout_json).expect("parse status absent");
                assert!(status_parsed.ok);
                assert!(!status_parsed.tpm_available);
                assert_eq!(status_parsed.tpm_probe_state, "absent");
                assert!(!status_parsed.store_present);
            }
            TpmProbeResult::Available(_) => {
                assert!(probe_tpm_provider_available());
            }
        }
    }

    #[test]
    fn live_tpm_delete_both_seal_reset_family_smoke_isolated_prefix() {
        use browxai_desktop_backend_windows::seal_cli::{
            win32_cli::{dispatch_seal_command, SealCliContext},
            SealMutateResponse, SealResetFamilyResponse, SealStatusResponse, SealSubcommand,
        };
        use browxai_desktop_backend_windows::seal_store::win32_seal::enumerate_tpm_auth_generations;
        use browxai_desktop_backend_windows::seal_store::KeyAclPosture;

        if !require_live_tpm_or_skip("live_tpm_delete_both_seal_reset_family_smoke_isolated_prefix")
        {
            return;
        }

        let sid = current_user_sid().expect("current_user_sid");
        let suffix = unique_suffix();
        let dir = std::env::temp_dir().join(format!("browxai-seal-reset-smoke-{suffix}"));
        let key_base = format!("BrowxaiTestResetSmoke_{suffix}");
        let _cleanup = Cleanup {
            dir: dir.clone(),
            key_base: key_base.clone(),
        };
        ensure_private_dir(&dir, &sid).expect("private dir");
        let ctx = SealCliContext {
            state_dir: dir.clone(),
            owner_sid: sid.clone(),
            pinned_cng_base_name: key_base.clone(),
        };

        // 1. Seed gen 1 and rotate to gen 2 under the isolated test-only prefix.
        let write1_req = br#"{"version":1,"lastGoodPermaban":["path:c:\\windows\\system32\\consent.exe"],"userPresence":"none"}"#;
        let write1 = dispatch_seal_command(SealSubcommand::Write, write1_req, &ctx)
            .expect("seal-write gen 1");
        assert!(write1.exit_success);
        let write2 = dispatch_seal_command(SealSubcommand::Rotate, write1_req, &ctx)
            .expect("seal-rotate gen 2");
        assert!(write2.exit_success);
        let write2_parsed: SealMutateResponse =
            serde_json::from_str(&write2.stdout_json).expect("parse write2");
        assert_eq!(write2_parsed.generation, Some(2));

        // 2. While store & mirror exist, seal-reset-family MUST refuse seal-reset-not-required.
        let refuse_active =
            dispatch_seal_command(SealSubcommand::ResetFamily, br#"{"version":1}"#, &ctx)
                .expect("refuse active");
        assert!(!refuse_active.exit_success);
        let refuse_active_parsed: SealResetFamilyResponse =
            serde_json::from_str(&refuse_active.stdout_json).expect("parse refuse_active");
        assert!(!refuse_active_parsed.ok);
        assert_eq!(
            refuse_active_parsed.error_code.as_deref(),
            Some("seal-reset-not-required")
        );
        assert_eq!(refuse_active_parsed.deleted_key_count, 0);

        // 3. Delete BOTH desktop-lists.sealkey and permaban-mirror.json -> exact delete-both state.
        let store_path = ctx.seal_store_path();
        let mirror_path = permaban_mirror_path(&store_path);
        fs::remove_file(&store_path).expect("delete sealkey");
        fs::remove_file(&mirror_path).expect("delete mirror");

        // 4. seal-status reports exact delete-both state + honest unpackaged keyAclPosture.
        let status_db = dispatch_seal_command(SealSubcommand::Status, b"{}", &ctx)
            .expect("seal-status delete-both");
        assert!(!status_db.exit_success);
        let status_db_parsed: SealStatusResponse =
            serde_json::from_str(&status_db.stdout_json).expect("parse status_db");
        assert!(!status_db_parsed.ok);
        assert!(status_db_parsed.tpm_available);
        assert_eq!(status_db_parsed.tpm_probe_state, "available");
        assert!(!status_db_parsed.store_present);
        assert!(!status_db_parsed.mirror_present);
        assert!(status_db_parsed.tpm_auth_keys_present);
        assert_eq!(status_db_parsed.highest_auth_key_generation, Some(2));
        assert_eq!(
            status_db_parsed.key_acl_posture,
            KeyAclPosture::UnpackagedSameUser
        );

        // 5. Because headless CI/SSH creates non-interactive test keys with userPresence:"none"
        //    (lacking NCRYPT_UI_PROTECT_KEY_FLAG), live seal-reset-family MUST refuse fail-closed
        //    with seal-user-presence-required, uiProtectedKeySigned=false, and delete ZERO keys!
        //    (The full UI-protected uiProtectedKeySigned=true delete path is covered by unit tests
        //    through reset_seal_store_key_family_with_ops; Cleanup removes this test prefix.)
        let reset_refused =
            dispatch_seal_command(SealSubcommand::ResetFamily, br#"{"version":1}"#, &ctx)
                .expect("seal-reset-family unprotected key");
        assert!(
            !reset_refused.exit_success,
            "stdout={}",
            reset_refused.stdout_json
        );
        let reset_parsed: SealResetFamilyResponse =
            serde_json::from_str(&reset_refused.stdout_json).expect("parse reset_refused");
        assert!(!reset_parsed.ok);
        assert_eq!(reset_parsed.command, "seal-reset-family");
        assert!(!reset_parsed.ui_protected_key_signed);
        assert!(!reset_parsed.partial_reset);
        assert_eq!(reset_parsed.deleted_key_count, 0);
        assert_eq!(reset_parsed.challenged_generation, Some(2));
        assert_eq!(
            reset_parsed.key_acl_posture,
            KeyAclPosture::UnpackagedSameUser
        );
        assert_eq!(
            reset_parsed.error_code.as_deref(),
            Some("seal-user-presence-required")
        );

        // Confirm ZERO keys were deleted from TPM PCP!
        let remaining = enumerate_tpm_auth_generations(&key_base).expect("enum after refusal");
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].0, 2);
    }

    #[test]
    fn live_tpm_failed_mirror_write_keeps_the_stored_generation() {
        use std::os::windows::fs::OpenOptionsExt as _;

        use browxai_desktop_backend_windows::seal_store::win32_seal::enumerate_tpm_auth_generations;

        if !require_live_tpm_or_skip("live_tpm_failed_mirror_write_keeps_the_stored_generation") {
            return;
        }
        let sid = current_user_sid().expect("current user SID");
        let suffix = unique_suffix();
        let dir = std::env::temp_dir().join(format!("browxai-seal-mirror-{suffix}"));
        let key_base = format!("BrowxaiSealMirrorTest_{suffix}");
        let _cleanup = Cleanup {
            dir: dir.clone(),
            key_base: key_base.clone(),
        };
        ensure_private_dir(&dir, &sid).expect("private dir");
        let store_path = dir.join("desktop-lists.sealkey");
        let bans = vec!["path:c:\\windows\\system32\\consent.exe".to_string()];
        let key = generate_seal_key_bytes().expect("generate key");
        let write = || {
            write_seal_store_next_generation(
                &store_path,
                &sid,
                key.as_bytes(),
                bans.clone(),
                &key_base,
                UserPresencePolicy::None,
            )
        };
        let generations = || -> Vec<u64> {
            enumerate_tpm_auth_generations(&key_base)
                .expect("enumerate auth keys")
                .into_iter()
                .map(|(generation, _)| generation)
                .collect()
        };
        write().expect("write generation 1");
        assert_eq!(generations(), [1]);

        // Open without FILE_SHARE_DELETE: the mirror can be read and not replaced.
        let blocker = fs::OpenOptions::new()
            .read(true)
            .share_mode(0x1 | 0x2)
            .open(permaban_mirror_path(&store_path))
            .expect("hold the mirror open");
        assert_eq!(write().err(), Some(SealStoreError::UntrustedSealStore));
        assert_eq!(generations(), [1]);
        let read = read_seal_store_verified_with_mirror(&store_path, &sid, &key_base);
        let (envelope, read_key, _, _) = read.result.expect("generation 1 still reads");
        assert_eq!(envelope.generation, 1);
        assert_eq!(read_key.as_bytes(), key.as_bytes());

        drop(blocker);
        let second = write().expect("write generation 2");
        assert_eq!(second.envelope.generation, 2);
        assert_eq!(generations(), [2]);
    }

    #[test]
    fn live_seal_store_mutation_lock_serializes_concurrent_writers_and_reset() {
        use std::sync::{Arc, Barrier};
        use std::thread;

        use browxai_desktop_backend_windows::seal_store::win32_seal::acquire_seal_store_mutation_lock_with_timeout;

        let sid = current_user_sid().expect("current_user_sid");
        let suffix = unique_suffix();
        let dir = std::env::temp_dir().join(format!("browxai-seal-lock-test-{suffix}"));

        // Hold the per-state-directory private Win32 named mutex on Thread 1.
        let lock1 = acquire_seal_store_mutation_lock_with_timeout(&sid, &dir, 1_000)
            .expect("acquire initial lock");

        // Thread 2 attempting to acquire with a short timeout MUST fail closed with LockedOrUnreadable!
        let sid2 = sid.clone();
        let dir2 = dir.clone();
        let contended = thread::spawn(move || {
            acquire_seal_store_mutation_lock_with_timeout(&sid2, &dir2, 120).err()
        })
        .join()
        .expect("join contended thread");
        assert_eq!(contended, Some(SealStoreError::LockedOrUnreadable));

        // Thread 3 waits on a barrier then blocks until Thread 1 releases, proving strict serialization.
        let barrier = Arc::new(Barrier::new(2));
        let barrier_bg = Arc::clone(&barrier);
        let sid3 = sid.clone();
        let dir3 = dir.clone();
        let waiter = thread::spawn(move || {
            barrier_bg.wait();
            let _lock3 = acquire_seal_store_mutation_lock_with_timeout(&sid3, &dir3, 3_000)
                .expect("acquire after holder drops");
        });
        barrier.wait();
        thread::sleep(std::time::Duration::from_millis(80));
        drop(lock1);
        waiter.join().expect("waiter acquired cleanly after drop");
    }
}
