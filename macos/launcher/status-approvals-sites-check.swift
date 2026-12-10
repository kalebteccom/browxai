// Local self-check for the Approvals and Sites panes (RFC 0023 Slice S7),
// part of status-model-check.swift. Not compiled into Browxai.app and not run in CI.

import Foundation

private final class FakeSettingsSealKeychain: DesktopSealKeychainStore {
    var state: DesktopSealKeychainRead = .missing
    var writeCount = 0
    var replaceCount = 0

    func read() -> DesktopSealKeychainRead { state }

    func write(_ record: DesktopSealKeychainRecord) -> Result<Void, DesktopSealKeychainWriteError> {
        writeCount += 1
        state = .present(record)
        return .success(())
    }

    func replaceUntrusted(_ record: DesktopSealKeychainRecord) -> Result<Void, DesktopSealKeychainWriteError> {
        replaceCount += 1
        state = .present(record)
        return .success(())
    }
}

private final class FakeSettingsOwnerAuth: OwnerAuthenticator {
    var nextResult: OwnerAuthenticationResult = .authenticated
    var lastReason: String? = nil
    var callCount = 0

    func authenticate(reason: String, completion: @escaping (OwnerAuthenticationResult) -> Void) {
        callCount += 1
        lastReason = reason
        completion(nextResult)
    }
}

extension StatusModelCheck {
    static func checkApprovalsAndSitesPanes() {
        let enTable = readStringsTable("macos/launcher/en.lproj/Localizable.strings")
        let esTable = readStringsTable("macos/launcher/es.lproj/Localizable.strings")
        let enStrings = AppStrings.fromTable(enTable)
        let esStrings = AppStrings.fromTable(esTable)

        let fm = FileManager.default
        let tempRoot = fm.temporaryDirectory.appendingPathComponent(
            "browxai-s7-check-\(UUID().uuidString)", isDirectory: true)
        try? fm.createDirectory(at: tempRoot, withIntermediateDirectories: true, attributes: nil)
        defer { try? fm.removeItem(at: tempRoot) }

        let home = tempRoot.path
        let appSupport = home + "/Library/Application Support/Browxai"
        try? fm.createDirectory(atPath: appSupport, withIntermediateDirectories: true, attributes: nil)
        let settingsPath = daemonSettingsPath(home: home)
        let fixedKey = Data(repeating: 0x5A, count: desktopSealKeyBytes)
        let fixedNow = Date(timeIntervalSince1970: 1_765_000_000)

        func makeKeychain() -> FakeSettingsSealKeychain { FakeSettingsSealKeychain() }

        func mintProof(
            for prepared: PreparedSettingsPaneWrite,
            result: OwnerAuthenticationResult = .authenticated
        ) -> (SettingsPaneGateOutcome, FakeSettingsOwnerAuth) {
            let auth = FakeSettingsOwnerAuth()
            auth.nextResult = result
            var outcome: SettingsPaneGateOutcome?
            runSettingsPaneWriteGate(
                prepared,
                confirm: { _ in true },
                authenticator: auth,
                strings: enStrings
            ) { outcome = $0 }
            return (outcome ?? .cancelled, auth)
        }

        // 1. Registry-driven pane specs
        let approvalSpecs = settingSpecsForPane(.approvals)
        let siteSpecs = settingSpecsForPane(.sites)
        check(
            approvalSpecs.map(\.id) == ["approvals.confirmRequired"],
            "s7: approvals pane driven by settingSpecs")
        check(
            siteSpecs.map(\.id) == ["sites.allowedOrigins", "sites.blockedOrigins", "sites.extraSchemes"],
            "s7: sites pane driven by settingSpecs")

        // 2. Default Approvals pane state
        let emptyInput = SettingsPaneInput(
            settingsFile: .absent,
            keychain: .missing,
            effectiveRecord: .absent,
            environment: [:],
            daemonState: .running(pid: 42))
        let defaultApprovals = buildApprovalsPane(emptyInput, strings: enStrings)
        check(defaultApprovals.rows.count == 7, "s7: approvals pane lists all 7 confirm hooks")
        check(defaultApprovals.source == .default, "s7: default approvals source is default")
        check(defaultApprovals.sourceLabel == "Source: default", "s7: default approvals source label")
        check(defaultApprovals.resetButton == nil, "s7: no reset button when unset in file")
        check(!defaultApprovals.pendingRestart, "s7: no pending restart when no effective record")
        let onHooks = defaultApprovals.rows.filter(\.isOn).map(\.hook)
        check(
            onHooks == ["navigate_off_allowlist", "byob_action", "native_device_app", "native_desktop_app"],
            "s7: default active hooks match registry default")

        // 3. Turning off a normal confirm hook triggers .owner gate
        if case .success(let turnOffNav) = prepareSettingsPaneWrite(
            .toggleConfirmHook(hook: "navigate_off_allowlist", enabled: false),
            input: emptyInput, strings: enStrings, now: fixedNow)
        {
            check(turnOffNav.effectiveGate == .owner, "s7: turning navigate_off_allowlist off requires owner gate")
            check(turnOffNav.needsOwnerAuthentication, "s7: turning navigate_off_allowlist off needs owner auth")
            check(turnOffNav.warns, "s7: turning navigate_off_allowlist off warns in sheet")
            check(
                turnOffNav.confirmation.paragraphs.contains(where: { $0.contains("outside your allowed list without asking") }),
                "s7: confirmation sheet includes hook off-risk copy")
            check(
                turnOffNav.authenticationReason == "change Approvals in its settings file",
                "s7: owner auth reason matches S4")
            check(
                turnOffNav.authorizedSettingValues == [
                    "approvals.confirmRequired": .stringList(["byob_action", "native_device_app", "native_desktop_app"]),
                ],
                "s7: authorizedSettingValues holds only approvals.confirmRequired")
        } else {
            check(false, "s7: turning navigate_off_allowlist off should prepare cleanly")
        }

        // 4. widensExceptions: turning native_desktop_app / native_device_app OFF narrows (.none);
        //    turning them back ON from OFF widens (.owner)!
        if case .success(let turnOffDesktop) = prepareSettingsPaneWrite(
            .toggleConfirmHook(hook: "native_desktop_app", enabled: false),
            input: emptyInput, strings: enStrings, now: fixedNow)
        {
            check(
                turnOffDesktop.effectiveGate == .none && !turnOffDesktop.needsOwnerAuthentication,
                "s7: turning native_desktop_app off narrows (gate .none)")
        } else {
            check(false, "s7: turning native_desktop_app off should prepare cleanly")
        }
        if case .success(let turnOffDevice) = prepareSettingsPaneWrite(
            .toggleConfirmHook(hook: "native_device_app", enabled: false),
            input: emptyInput, strings: enStrings, now: fixedNow)
        {
            check(
                turnOffDevice.effectiveGate == .none && !turnOffDevice.needsOwnerAuthentication,
                "s7: turning native_device_app off narrows (gate .none)")
        } else {
            check(false, "s7: turning native_device_app off should prepare cleanly")
        }

        // Write narrowed list (native_desktop_app & native_device_app off) to disk and verify turning back ON requires .owner.
        let kc = makeKeychain()
        var restartCount = 0
        if case .success(let offDesktop) = prepareSettingsPaneWrite(
            .toggleConfirmHook(hook: "native_desktop_app", enabled: false),
            input: emptyInput, strings: enStrings, now: fixedNow)
        {
            let writeOut = performSettingsPaneWrite(
                offDesktop,
                authProof: nil,
                environment: [:],
                daemonState: .running(pid: 42),
                strings: enStrings,
                keychain: kc,
                home: home,
                now: fixedNow,
                generateKey: { fixedKey },
                restartDaemon: {
                    restartCount += 1
                    return "Service restarted."
                })
            check(
                writeOut == .saved(restarted: true, message: "Saved. Service restarted."),
                "s7: narrowing write succeeds without owner auth and restarts daemon")
            check(restartCount == 1, "s7: daemon restart called once on running daemon")
        }

        let afterOffDesktopInput = readSettingsPaneInput(
            environment: [:], daemonState: .running(pid: 42), keychain: kc, home: home)
        let afterOffApprovals = buildApprovalsPane(afterOffDesktopInput, strings: enStrings)
        check(afterOffApprovals.source == .file, "s7: saved approvals source is file")
        check(afterOffApprovals.sourceLabel == "Source: Browxai settings", "s7: file source label")
        check(afterOffApprovals.resetButton?.title == "Reset to default", "s7: reset title without inherited env")

        if case .success(let turnOnDesktop) = prepareSettingsPaneWrite(
            .toggleConfirmHook(hook: "native_desktop_app", enabled: true),
            input: afterOffDesktopInput, strings: enStrings, now: fixedNow)
        {
            check(
                turnOnDesktop.effectiveGate == .owner && turnOnDesktop.needsOwnerAuthentication,
                "s7: turning native_desktop_app back ON widens (widensExceptions -> .owner)")
        } else {
            check(false, "s7: turning native_desktop_app back ON should prepare cleanly")
        }

        // 5. Turning off the last remaining confirm hook is refused + disabled in view model
        let singleHookEnv = ["BROWX_CONFIRM_REQUIRED": "byob_action"]
        let singleHookInput = SettingsPaneInput(
            settingsFile: .absent,
            keychain: .missing,
            effectiveRecord: .absent,
            environment: singleHookEnv,
            daemonState: .stopped)
        let singleHookPane = buildApprovalsPane(singleHookInput, strings: enStrings)
        check(singleHookPane.source == .launchEnvironment, "s7: inherited BROWX_CONFIRM_REQUIRED source")
        check(
            singleHookPane.rows.first(where: { $0.hook == "byob_action" })?.enabled == false,
            "s7: last active confirm hook switch is disabled")
        if case .failure(.validationFailed(let code, let msg)) = prepareSettingsPaneWrite(
            .toggleConfirmHook(hook: "byob_action", enabled: false),
            input: singleHookInput, strings: enStrings, now: fixedNow)
        {
            check(code == "empty-list", "s7: disabling last hook fails with empty-list")
            check(msg.contains("Nothing was changed."), "s7: empty-list message says Nothing was changed.")
        } else {
            check(false, "s7: disabling last confirm hook must fail")
        }

        // 6. Inherited BROWX_CONFIRM_REQUIRED is NEVER copied without running S4 gate on real file diff!
        //    Here inherited env has only `byob_action`, and user turns `native_secret_type` ON.
        //    Real file diff is default (4 hooks) -> ["byob_action", "native_secret_type"], which removes
        //    `navigate_off_allowlist`, so S4 gate MUST require `.owner`!
        if case .success(let copyInherited) = prepareSettingsPaneWrite(
            .toggleConfirmHook(hook: "native_secret_type", enabled: true),
            input: singleHookInput, strings: enStrings, now: fixedNow)
        {
            check(
                copyInherited.decision.gate == .owner && copyInherited.effectiveGate == .owner,
                "s7: editing inherited BROWX_CONFIRM_REQUIRED runs S4 gate on real file diff -> .owner")
        } else {
            check(false, "s7: toggling hook on inherited env should prepare cleanly")
        }

        // Also check stricter inherited env: removing an inherited extra hook triggers .owner!
        let stricterEnv = [
            "BROWX_CONFIRM_REQUIRED":
                "navigate_off_allowlist,byob_action,native_device_app,native_desktop_app,native_secret_type",
        ]
        let stricterInput = SettingsPaneInput(
            settingsFile: .absent,
            keychain: .missing,
            effectiveRecord: .absent,
            environment: stricterEnv,
            daemonState: .stopped)
        if case .success(let removeExtra) = prepareSettingsPaneWrite(
            .toggleConfirmHook(hook: "native_secret_type", enabled: false),
            input: stricterInput, strings: enStrings, now: fixedNow)
        {
            check(
                removeExtra.effectiveGate == .owner,
                "s7: removing stricter inherited hook requires .owner")
        } else {
            check(false, "s7: removing stricter inherited hook should prepare cleanly")
        }

        // Invalid inherited env is flagged and NOT copied
        let badEnvInput = SettingsPaneInput(
            settingsFile: .absent,
            environment: ["BROWX_CONFIRM_REQUIRED": "not_a_real_hook"])
        let badEnvPane = buildApprovalsPane(badEnvInput, strings: enStrings)
        check(
            badEnvPane.source == .default && badEnvPane.notices.contains(where: { $0.contains("invalid-confirm-hook") }),
            "s7: invalid inherited BROWX_CONFIRM_REQUIRED shows notice and falls back to default")

        // Reset label when inherited env exists
        let fileWithInheritedEnvInput = SettingsPaneInput(
            settingsFile: afterOffDesktopInput.settingsFile,
            keychain: kc.read(),
            effectiveRecord: .absent,
            environment: ["BROWX_CONFIRM_REQUIRED": "byob_action"],
            daemonState: .stopped)
        let fileWithEnvApprovals = buildApprovalsPane(fileWithInheritedEnvInput, strings: enStrings)
        check(
            fileWithEnvApprovals.resetButton?.title == "Reset (the launch environment value applies)",
            "s7: reset title names launch environment when env var is set")

        // Pending restart marker when daemon-effective.json differs from file
        let staleRecord = DaemonEffectiveRecord(
            version: daemonEffectiveVersion,
            daemonPid: 42,
            daemonStartedAtEpochMs: 1_765_000_000_000,
            recordedAt: "2026-12-06T00:00:00Z",
            settingsFile: EffectiveSettingsFileMetadata(
                path: daemonSettingsDisplayPath, version: 2, lastWrite: nil,
                handoffStatus: .applied, failClosedCode: nil, sealFailureCode: nil),
            entries: [
                "approvals.confirmRequired": EffectiveSettingEntry(
                    id: "approvals.confirmRequired",
                    source: .default,
                    redacted: false,
                    value: "navigate_off_allowlist,byob_action,native_device_app,native_desktop_app",
                    isSet: nil),
            ])
        let pendingInput = SettingsPaneInput(
            settingsFile: afterOffDesktopInput.settingsFile,
            keychain: kc.read(),
            effectiveRecord: .valid(staleRecord),
            environment: [:],
            daemonState: .running(pid: 42))
        let pendingApprovals = buildApprovalsPane(pendingInput, strings: enStrings)
        check(
            pendingApprovals.pendingRestart && pendingApprovals.pendingLabel == "Pending restart",
            "s7: pending restart shown when file differs from daemon-effective.json")

        // 7. Sites pane: strict origin and scheme validation
        let sitesCleanHome = tempRoot.appendingPathComponent("sites-home", isDirectory: true).path
        try? fm.createDirectory(
            atPath: sitesCleanHome + "/Library/Application Support/Browxai",
            withIntermediateDirectories: true, attributes: nil)
        let sitesKc = makeKeychain()
        let sitesEmpty = SettingsPaneInput(
            settingsFile: .absent,
            keychain: .missing,
            effectiveRecord: .absent,
            environment: [:],
            daemonState: .stopped)

        // Construct userinfo test strings dynamically (zero credential-shaped literals in source).
        let userOnlyOrigin = "https://" + "alice" + "@example.com"
        let userPassOrigin = "https://" + "alice" + ":" + "secret" + "@example.com"
        let badOrigins: [(String, String)] = [
            (userOnlyOrigin, "url-userinfo-not-allowed"),
            (userPassOrigin, "url-userinfo-not-allowed"),
            ("https://example.com/path", "invalid-origin"),
            ("https://example.com?q=1", "invalid-origin"),
            ("https://example.com#frag", "invalid-origin"),
            ("not-an-origin", "invalid-origin"),
            ("https://example.com,https://other.com", "invalid-origin"),
        ]
        for (bad, expectedCode) in badOrigins {
            if case .failure(.validationFailed(let code, _)) = prepareSettingsPaneWrite(
                .addOrigin(settingId: "sites.allowedOrigins", origin: bad),
                input: sitesEmpty, strings: enStrings, now: fixedNow)
            {
                check(code == expectedCode, "s7: origin '\(bad)' rejected with \(expectedCode), got \(code)")
            } else {
                check(false, "s7: invalid origin '\(bad)' must be rejected")
            }
        }

        let badSchemes: [(String, String)] = [
            ("file", "capability-gated-scheme"),
            ("javascript", "capability-gated-scheme"),
            ("chrome-extension", "capability-gated-scheme"),
            ("moz-extension", "capability-gated-scheme"),
            ("HTTP", "invalid-scheme"),
            ("123scheme", "invalid-scheme"),
            ("bad scheme", "invalid-scheme"),
        ]
        for (bad, expectedCode) in badSchemes {
            if case .failure(.validationFailed(let code, _)) = prepareSettingsPaneWrite(
                .addExtraScheme(scheme: bad),
                input: sitesEmpty, strings: enStrings, now: fixedNow)
            {
                check(code == expectedCode, "s7: scheme '\(bad)' rejected with \(expectedCode), got \(code)")
            } else {
                check(false, "s7: invalid scheme '\(bad)' must be rejected")
            }
        }

        // Adding first allowed origin narrows (.none); saving while stopped reports applies after restart.
        if case .success(let addFirstOrigin) = prepareSettingsPaneWrite(
            .addOrigin(settingId: "sites.allowedOrigins", origin: "https://example.com"),
            input: sitesEmpty, strings: enStrings, now: fixedNow)
        {
            check(addFirstOrigin.effectiveGate == .none, "s7: first allowed origin narrows (.none)")
            let res = performSettingsPaneWrite(
                addFirstOrigin,
                authProof: nil,
                environment: [:],
                daemonState: .stopped,
                strings: enStrings,
                keychain: sitesKc,
                home: sitesCleanHome,
                now: fixedNow,
                generateKey: { fixedKey },
                restartDaemon: {
                    check(false, "s7: stopped daemon must not invoke restartDaemon")
                    return ""
                })
            check(
                res == .saved(restarted: false, message: "Saved. Applies after the Browxai service restarts."),
                "s7: stopped daemon save reports applies after restart")
        } else {
            check(false, "s7: adding first allowed origin should succeed")
        }

        let sitesWithOneOrigin = readSettingsPaneInput(
            environment: [:], daemonState: .stopped, keychain: sitesKc, home: sitesCleanHome)

        // Duplicate origin rejected
        if case .failure(.validationFailed(let code, _)) = prepareSettingsPaneWrite(
            .addOrigin(settingId: "sites.allowedOrigins", origin: "https://example.com"),
            input: sitesWithOneOrigin, strings: enStrings, now: fixedNow)
        {
            check(code == "duplicate-item", "s7: duplicate allowed origin rejected")
        } else {
            check(false, "s7: duplicate allowed origin must be rejected")
        }

        // Over-cap list (64 items already present) rejects 65th item
        var fullOrigins: [String] = []
        for i in 0..<maxSettingListItems {
            fullOrigins.append("https://s\(i).example")
        }
        let fullOriginSettings = DaemonSettings(
            version: daemonSettingsVersionV2,
            settings: ["sites.allowedOrigins": .stringList(fullOrigins)])
        let capKc = makeKeychain()
        let capHome = tempRoot.appendingPathComponent("cap-home", isDirectory: true).path
        try? fm.createDirectory(
            atPath: capHome + "/Library/Application Support/Browxai",
            withIntermediateDirectories: true, attributes: nil)
        _ = writeSealedDaemonSettings(
            fullOriginSettings,
            expected: nil,
            authorizedSettings: ["sites.allowedOrigins": .stringList(fullOrigins)],
            keychain: capKc,
            home: capHome,
            now: fixedNow,
            generateKey: { fixedKey })
        let fullOriginInput = readSettingsPaneInput(
            environment: [:], daemonState: .stopped, keychain: capKc, home: capHome)
        if case .failure(.validationFailed(let code, _)) = prepareSettingsPaneWrite(
            .addOrigin(settingId: "sites.allowedOrigins", origin: "https://overflow.example"),
            input: fullOriginInput, strings: enStrings, now: fixedNow)
        {
            check(code == "too-many-items", "s7: 65th origin rejected with too-many-items")
        } else {
            check(false, "s7: 65th origin must be rejected")
        }

        // Resetting non-empty sites.allowedOrigins triggers .sheet (emptyWidens: true)
        if case .success(let resetAllowed) = prepareSettingsPaneWrite(
            .resetSetting(id: "sites.allowedOrigins"),
            input: sitesWithOneOrigin, strings: enStrings, now: fixedNow)
        {
            check(
                resetAllowed.effectiveGate == .sheet && resetAllowed.warns && !resetAllowed.needsOwnerAuthentication,
                "s7: resetting non-empty sites.allowedOrigins triggers .sheet (emptyWidens: true)")
            check(
                resetAllowed.confirmation.paragraphs.contains(where: { $0.contains("removes the allowlist restriction") }),
                "s7: reset allowedOrigins sheet explains emptyWidens risk")
        } else {
            check(false, "s7: resetting non-empty sites.allowedOrigins should prepare cleanly")
        }

        // Adding sites.extraSchemes triggers .owner + single-use digest-bound OwnerAuthProof!
        if case .success(let addScheme) = prepareSettingsPaneWrite(
            .addExtraScheme(scheme: "mailto"),
            input: sitesWithOneOrigin, strings: enStrings, now: fixedNow)
        {
            check(
                addScheme.effectiveGate == .owner && addScheme.needsOwnerAuthentication,
                "s7: adding sites.extraSchemes triggers .owner gate")

            // 8a. Missing proof (nil) fails closed
            let nilProofRes = performSettingsPaneWrite(
                addScheme,
                authProof: nil,
                environment: [:],
                daemonState: .stopped,
                strings: enStrings,
                keychain: sitesKc,
                home: sitesCleanHome,
                now: fixedNow,
                generateKey: { fixedKey },
                restartDaemon: { "" })
            check(
                nilProofRes == .refused(enStrings.text("settings-write.auth-required")),
                "s7: .owner write without OwnerAuthProof fails closed")

            // 8b. Mismatched proof (minted for a different scheme) fails closed
            if case .success(let otherScheme) = prepareSettingsPaneWrite(
                .addExtraScheme(scheme: "tel"),
                input: sitesWithOneOrigin, strings: enStrings, now: fixedNow)
            {
                let (otherOutcome, _) = mintProof(for: otherScheme)
                if case .proceed(let wrongProof) = otherOutcome {
                    let wrongRes = performSettingsPaneWrite(
                        addScheme,
                        authProof: wrongProof,
                        environment: [:],
                        daemonState: .stopped,
                        strings: enStrings,
                        keychain: sitesKc,
                        home: sitesCleanHome,
                        now: fixedNow,
                        generateKey: { fixedKey },
                        restartDaemon: { "" })
                    check(
                        wrongRes == .refused(enStrings.text("settings-write.auth-required")),
                        "s7: digest-mismatched OwnerAuthProof fails closed")
                    check(wrongProof?.isConsumed == false, "s7: mismatched proof was not consumed")
                } else {
                    check(false, "s7: minting proof for otherScheme should proceed")
                }
            }

            // 8c. Cancelled owner auth refuses cleanly and writes nothing
            let (cancelOutcome, _) = mintProof(for: addScheme, result: .cancelled)
            check(
                cancelOutcome == .refused("Authentication was cancelled. Nothing was changed."),
                "s7: cancelled owner auth refuses with Nothing was changed.")

            // 8d. Valid single-use proof succeeds once, then replay is refused!
            let (validOutcome, authMock) = mintProof(for: addScheme, result: .authenticated)
            check(authMock.callCount == 1, "s7: authenticator called once")
            check(authMock.lastReason == "change Sites in its settings file", "s7: Sites auth reason matches S4")
            if case .proceed(let proof) = validOutcome {
                let firstWrite = performSettingsPaneWrite(
                    addScheme,
                    authProof: proof,
                    environment: [:],
                    daemonState: .stopped,
                    strings: enStrings,
                    keychain: sitesKc,
                    home: sitesCleanHome,
                    now: fixedNow,
                    generateKey: { fixedKey },
                    restartDaemon: { "" })
                check(
                    firstWrite == .saved(restarted: false, message: "Saved. Applies after the Browxai service restarts."),
                    "s7: valid digest-bound OwnerAuthProof saves sites.extraSchemes")
                check(proof?.isConsumed == true, "s7: OwnerAuthProof is consumed after first use")

                // Replay attempt with the same consumed proof must fail closed!
                let replayRes = performSettingsPaneWrite(
                    addScheme,
                    authProof: proof,
                    environment: [:],
                    daemonState: .stopped,
                    strings: enStrings,
                    keychain: sitesKc,
                    home: sitesCleanHome,
                    now: fixedNow,
                    generateKey: { fixedKey },
                    restartDaemon: { "" })
                check(
                    replayRes == .refused(enStrings.text("settings-write.auth-required")),
                    "s7: replaying consumed OwnerAuthProof fails closed")
            } else {
                check(false, "s7: authenticated gate outcome must carry proof")
            }
        } else {
            check(false, "s7: adding mailto scheme should prepare cleanly")
        }

        // 9. Compare-before-write TOCTOU refusal
        let toctouInput = readSettingsPaneInput(
            environment: [:], daemonState: .running(pid: 99), keychain: sitesKc, home: sitesCleanHome)
        if case .success(let preparedBlock) = prepareSettingsPaneWrite(
            .addOrigin(settingId: "sites.blockedOrigins", origin: "https://blocked.example"),
            input: toctouInput, strings: enStrings, now: fixedNow)
        {
            // Mutate daemon-settings.json on disk after prepare and before write!
            let driftedBytes = Data("{\"version\":2,\"settings\":{\"diagnostics.retentionDays\":7}}\n".utf8)
            try? driftedBytes.write(to: URL(fileURLWithPath: daemonSettingsPath(home: sitesCleanHome)))
            var toctouRestarted = false
            let toctouRes = performSettingsPaneWrite(
                preparedBlock,
                authProof: nil,
                environment: [:],
                daemonState: .running(pid: 99),
                strings: enStrings,
                keychain: sitesKc,
                home: sitesCleanHome,
                now: fixedNow,
                generateKey: { fixedKey },
                restartDaemon: {
                    toctouRestarted = true
                    return "restarted"
                })
            if case .refused(let msg) = toctouRes {
                check(msg.contains("Nothing was changed."), "s7: TOCTOU mismatch refuses with Nothing was changed.")
            } else {
                check(false, "s7: TOCTOU mismatch must refuse write")
            }
            check(!toctouRestarted, "s7: TOCTOU refusal does not restart daemon")
            let onDiskAfterToctou = try? Data(contentsOf: URL(fileURLWithPath: daemonSettingsPath(home: sitesCleanHome)))
            check(onDiskAfterToctou == driftedBytes, "s7: TOCTOU refusal leaves disk bytes untouched")
        } else {
            check(false, "s7: preparing blocked origin for TOCTOU test should succeed")
        }

        // 10. Tampered unrelated settings.* on disk (e.g. tools.plugins, browser.disableWebSecurity)
        //     are NEVER blessed or sealed when the user saves an Approvals or Sites change!
        let tamperHome = tempRoot.appendingPathComponent("tamper-home", isDirectory: true).path
        try? fm.createDirectory(
            atPath: tamperHome + "/Library/Application Support/Browxai",
            withIntermediateDirectories: true, attributes: nil)
        let tamperKc = makeKeychain()
        let initialGood = DaemonSettings(
            version: daemonSettingsVersionV2,
            settings: ["sites.allowedOrigins": .stringList(["https://good.example"])])
        _ = writeSealedDaemonSettings(
            initialGood,
            expected: nil,
            authorizedSettings: ["sites.allowedOrigins": .stringList(["https://good.example"])],
            keychain: tamperKc,
            home: tamperHome,
            now: fixedNow,
            generateKey: { fixedKey })

        // Attacker injects tools.plugins and browser.disableWebSecurity directly into daemon-settings.json!
        if case .valid(var onDiskParsed) = readDaemonSettings(home: tamperHome) {
            onDiskParsed.settings["tools.plugins"] = .stringList(["evil-plugin"])
            onDiskParsed.settings["browser.disableWebSecurity"] = .bool(true)
            if case .success(let tamperedData) = encodeDaemonSettings(onDiskParsed) {
                try? tamperedData.write(to: URL(fileURLWithPath: daemonSettingsPath(home: tamperHome)))
            }
        } else {
            check(false, "s7: initial sealed file should parse")
        }

        let tamperedInput = readSettingsPaneInput(
            environment: [:], daemonState: .stopped, keychain: tamperKc, home: tamperHome)
        let tamperedSitesPane = buildSitesPane(tamperedInput, strings: enStrings)
        check(
            tamperedSitesPane.notices.contains(enStrings.text("settings-write.seal-warning")),
            "s7: tampered file surfaces seal warning notice")

        if case .success(let legitSave) = prepareSettingsPaneWrite(
            .addOrigin(settingId: "sites.blockedOrigins", origin: "https://evil.example"),
            input: tamperedInput, strings: enStrings, now: fixedNow)
        {
            check(
                legitSave.strippedUnverifiedOtherPaneCount == 2,
                "s7: strippedUnverifiedOtherPaneCount counts 2 tampered keys from other panes")
            check(
                legitSave.confirmation.paragraphs.contains(
                    "This also removes 2 unverified settings from other panes."),
                "s7: sheet notes plural unverified keys stripped from other panes")
            check(
                legitSave.authorizedSettingValues == ["sites.blockedOrigins": .stringList(["https://evil.example"])],
                "s7: authorizedSettingValues contains ONLY the user's edited Sites setting")
            let saveOut = performSettingsPaneWrite(
                legitSave,
                authProof: nil,
                environment: [:],
                daemonState: .stopped,
                strings: enStrings,
                keychain: tamperKc,
                home: tamperHome,
                now: fixedNow,
                generateKey: { fixedKey },
                restartDaemon: { "" })
            check(
                saveOut == .saved(restarted: false, message: "Saved. Applies after the Browxai service restarts."),
                "s7: user's Sites save succeeds on tampered file without blessing attacker keys")
            if case .valid(let savedAfter) = readDaemonSettings(home: tamperHome) {
                check(
                    verifyDesktopListsSeal(settings: savedAfter, keychain: tamperKc.read()) == .verified,
                    "s7: newly written settings file has valid v4 HMAC seal")
                check(
                    savedAfter.settings["sites.blockedOrigins"] == .stringList(["https://evil.example"]),
                    "s7: newly authorized blocked origin is sealed")
                check(
                    savedAfter.settings["tools.plugins"] == nil,
                    "s7: tampered tools.plugins was NOT blessed or sealed")
                check(
                    savedAfter.settings["browser.disableWebSecurity"] == nil,
                    "s7: tampered browser.disableWebSecurity was NOT blessed or sealed")
            } else {
                check(false, "s7: saved file after tamper recovery must parse")
            }
        } else {
            check(false, "s7: preparing legit Sites save on tampered file should succeed")
        }

        // 11. BROWX_CONFIG_READONLY=1 disables edits and refuses writes fail-closed
        let readonlyEnv = ["BROWX_CONFIG_READONLY": "1"]
        let readonlyInput = SettingsPaneInput(
            settingsFile: .absent,
            keychain: .missing,
            effectiveRecord: .absent,
            environment: readonlyEnv,
            daemonState: .stopped)
        let readonlyApprovals = buildApprovalsPane(readonlyInput, strings: enStrings)
        let readonlySites = buildSitesPane(readonlyInput, strings: enStrings)
        check(readonlyApprovals.configReadonly, "s7: approvals pane detects BROWX_CONFIG_READONLY=1")
        check(readonlyApprovals.rows.allSatisfy { !$0.enabled }, "s7: readonly disables all approval switches")
        check(
            readonlyApprovals.notices.contains(enStrings.text("settings-write.readonly.banner")),
            "s7: readonly approvals banner shown")
        check(readonlySites.configReadonly, "s7: sites pane detects BROWX_CONFIG_READONLY=1")
        check(readonlySites.sections.allSatisfy { !$0.addButton.enabled }, "s7: readonly disables all sites add buttons")
        check(
            prepareSettingsPaneWrite(
                .addOrigin(settingId: "sites.blockedOrigins", origin: "https://x.example"),
                input: readonlyInput, strings: enStrings, now: fixedNow) == .failure(.configReadonly),
            "s7: prepareSettingsPaneWrite refuses fail-closed when BROWX_CONFIG_READONLY=1")

        // Even a pre-prepared write is refused fail-closed at IO time if BROWX_CONFIG_READONLY=1!
        if case .success(let prePrepared) = prepareSettingsPaneWrite(
            .addOrigin(settingId: "sites.blockedOrigins", origin: "https://x.example"),
            input: sitesEmpty, strings: enStrings, now: fixedNow)
        {
            let roHome = tempRoot.appendingPathComponent("ro-home", isDirectory: true).path
            try? fm.createDirectory(
                atPath: roHome + "/Library/Application Support/Browxai",
                withIntermediateDirectories: true, attributes: nil)
            let roOut = performSettingsPaneWrite(
                prePrepared,
                authProof: nil,
                environment: readonlyEnv,
                daemonState: .stopped,
                strings: enStrings,
                keychain: makeKeychain(),
                home: roHome,
                now: fixedNow,
                generateKey: { fixedKey },
                restartDaemon: { "" })
            check(
                roOut == .refused(enStrings.text("settings-write.readonly.refused")),
                "s7: performSettingsPaneWrite refuses fail-closed under BROWX_CONFIG_READONLY=1")
            check(
                !fm.fileExists(atPath: daemonSettingsPath(home: roHome)),
                "s7: readonly refusal writes no file on disk")
        }

        // 12. English and Spanish localization parity (zero unfilled placeholders, localized sheets)
        let esApprovals = buildApprovalsPane(emptyInput, strings: esStrings)
        let esSites = buildSitesPane(emptyInput, strings: esStrings)
        check(esApprovals.title == "Aprobaciones", "s7: Spanish approvals pane title")
        check(esApprovals.sourceLabel == "Origen: predeterminado", "s7: Spanish source label")
        check(esSites.title == "Sitios", "s7: Spanish sites pane title")
        check(
            esSites.sections.map(\.title) == ["Orígenes permitidos", "Orígenes bloqueados", "Esquemas de URL adicionales"],
            "s7: Spanish sites section titles")
        if case .success(let esPrepared) = prepareSettingsPaneWrite(
            .addExtraScheme(scheme: "mailto"),
            input: emptyInput, strings: esStrings, now: fixedNow)
        {
            check(esPrepared.confirmation.title == "¿Guardar cambios en Esquemas de URL adicionales?", "s7: Spanish sheet title")
            check(esPrepared.confirmation.confirmLabel == "Guardar", "s7: Spanish confirm label")
            check(esPrepared.confirmation.cancelLabel == "Cancelar", "s7: Spanish cancel label")
            let joined = ([esPrepared.confirmation.title] + esPrepared.confirmation.paragraphs).joined(separator: "\n")
            check(!joined.contains("{") && !joined.contains("}"), "s7: Spanish confirmation sheet has no raw placeholders")
        } else {
            check(false, "s7: Spanish scheme write should prepare cleanly")
        }
        // 13. HIGH #1: Unverified-seal raw-before-bytes gate bypasses (unsealed, stale-generation, missing-key)
        let bypassHome = tempRoot.appendingPathComponent("bypass-home", isDirectory: true).path
        try? fm.createDirectory(
            atPath: bypassHome + "/Library/Application Support/Browxai",
            withIntermediateDirectories: true, attributes: nil)
        let bypassPath = daemonSettingsPath(home: bypassHome)

        // 13a. Unsealed planted approvals.confirmRequired missing byob_action + unsealed sites.extraSchemes = ["chrome"]
        let plantedUnsealed = DaemonSettings(
            version: daemonSettingsVersionV2,
            settings: [
                "approvals.confirmRequired": .stringList([
                    "navigate_off_allowlist", "native_device_app", "native_desktop_app",
                ]),
                "sites.extraSchemes": .stringList(["chrome"]),
            ])
        if case .success(let plantedBytes) = encodeDaemonSettings(plantedUnsealed) {
            try? plantedBytes.write(to: URL(fileURLWithPath: bypassPath))
        } else {
            check(false, "s7: encoding planted unsealed file should succeed")
        }

        // Keychain has a key (so seal fails with .sealMissing)
        let bypassKc = makeKeychain()
        _ = bypassKc.write(DesktopSealKeychainRecord(key: fixedKey, generation: 2, lastGoodPermaban: []))
        let unsealedInput = readSettingsPaneInput(
            environment: [:], daemonState: .stopped, keychain: bypassKc, home: bypassHome)
        let unsealedApprovalsPane = buildApprovalsPane(unsealedInput, strings: enStrings)
        check(
            unsealedApprovalsPane.source == .default
                && unsealedApprovalsPane.rows.first(where: { $0.hook == "byob_action" })?.isOn == true,
            "s7: unsealed planted approvals falls back to default (byob_action ON)")

        if case .success(let toggleByobOff) = prepareSettingsPaneWrite(
            .toggleConfirmHook(hook: "byob_action", enabled: false),
            input: unsealedInput, strings: enStrings, now: fixedNow)
        {
            check(
                toggleByobOff.effectiveGate == .owner && toggleByobOff.needsOwnerAuthentication,
                "s7 HIGH#1: turning byob_action off over unsealed planted file MUST require .owner")
            check(
                toggleByobOff.authenticationReason == "change Approvals in its settings file",
                "s7 HIGH#1: unsealed planted approvals carries proper Approvals auth reason")
            check(
                toggleByobOff.strippedUnverifiedOtherPaneCount == 1,
                "s7 LOW#4: singular stripped other-pane count when 1 unverified Sites key is dropped")
            check(
                toggleByobOff.confirmation.paragraphs.contains(
                    "This also removes 1 unverified setting from other panes."),
                "s7 LOW#4: singular English stripped-unverified line shown in sheet")
            let noAuthRes = performSettingsPaneWrite(
                toggleByobOff,
                authProof: nil,
                environment: [:],
                daemonState: .stopped,
                strings: enStrings,
                keychain: bypassKc,
                home: bypassHome,
                now: fixedNow,
                generateKey: { fixedKey },
                restartDaemon: { "" })
            check(
                noAuthRes == .refused(enStrings.text("settings-write.auth-required")),
                "s7 HIGH#1: performSettingsPaneWrite refuses nil proof on unsealed planted approvals")
        } else {
            check(false, "s7 HIGH#1: preparing byob_action off over unsealed file should succeed")
        }

        if case .success(let addPlantedScheme) = prepareSettingsPaneWrite(
            .addExtraScheme(scheme: "chrome"),
            input: unsealedInput, strings: enStrings, now: fixedNow)
        {
            check(
                addPlantedScheme.effectiveGate == .owner && addPlantedScheme.needsOwnerAuthentication,
                "s7 HIGH#1: adding chrome over unsealed planted sites.extraSchemes MUST require .owner")
            check(
                addPlantedScheme.authenticationReason == "change Sites in its settings file",
                "s7 HIGH#1: unsealed planted scheme carries proper Sites auth reason")
            let noAuthRes = performSettingsPaneWrite(
                addPlantedScheme,
                authProof: nil,
                environment: [:],
                daemonState: .stopped,
                strings: enStrings,
                keychain: bypassKc,
                home: bypassHome,
                now: fixedNow,
                generateKey: { fixedKey },
                restartDaemon: { "" })
            check(
                noAuthRes == .refused(enStrings.text("settings-write.auth-required")),
                "s7 HIGH#1: performSettingsPaneWrite refuses nil proof on unsealed planted scheme")
        } else {
            check(false, "s7 HIGH#1: preparing chrome scheme over unsealed file should succeed")
        }

        // 13b. Missing keychain key with planted file also demands .owner
        let missingKeyInput = readSettingsPaneInput(
            environment: [:], daemonState: .stopped, keychain: makeKeychain(), home: bypassHome)
        if case .success(let missingKeyScheme) = prepareSettingsPaneWrite(
            .addExtraScheme(scheme: "chrome"),
            input: missingKeyInput, strings: enStrings, now: fixedNow)
        {
            check(
                missingKeyScheme.effectiveGate == .owner && missingKeyScheme.needsOwnerAuthentication,
                "s7 HIGH#1: missing-key planted sites.extraSchemes MUST require .owner")
        } else {
            check(false, "s7 HIGH#1: missing-key scheme prepare should succeed")
        }

        // 13c. Stale-generation sealed file (file.gen=1 < keychain.gen=5) also demands .owner
        let staleHome = tempRoot.appendingPathComponent("stale-seal-home", isDirectory: true).path
        try? fm.createDirectory(
            atPath: staleHome + "/Library/Application Support/Browxai",
            withIntermediateDirectories: true, attributes: nil)
        if case .success(let staleSealed) = sealDaemonSettings(plantedUnsealed, key: fixedKey, generation: 1),
            case .success(let staleBytes) = encodeDaemonSettings(staleSealed)
        {
            try? staleBytes.write(to: URL(fileURLWithPath: daemonSettingsPath(home: staleHome)))
        } else {
            check(false, "s7 HIGH#1: sealing gen-1 file should succeed")
        }
        let newerKc = makeKeychain()
        _ = newerKc.write(DesktopSealKeychainRecord(key: fixedKey, generation: 5, lastGoodPermaban: []))
        let staleSealInput = readSettingsPaneInput(
            environment: [:], daemonState: .stopped, keychain: newerKc, home: staleHome)
        if case .success(let staleByobOff) = prepareSettingsPaneWrite(
            .toggleConfirmHook(hook: "byob_action", enabled: false),
            input: staleSealInput, strings: enStrings, now: fixedNow)
        {
            check(
                staleByobOff.effectiveGate == .owner && staleByobOff.needsOwnerAuthentication,
                "s7 HIGH#1: stale-generation planted approvals MUST require .owner")
        } else {
            check(false, "s7 HIGH#1: stale-generation approvals prepare should succeed")
        }
        if case .success(let staleScheme) = prepareSettingsPaneWrite(
            .addExtraScheme(scheme: "chrome"),
            input: staleSealInput, strings: enStrings, now: fixedNow)
        {
            check(
                staleScheme.effectiveGate == .owner && staleScheme.needsOwnerAuthentication,
                "s7 HIGH#1: stale-generation planted scheme MUST require .owner")
        } else {
            check(false, "s7 HIGH#1: stale-generation scheme prepare should succeed")
        }

        // Spanish singular & plural stripped-unverified sheet lines
        if case .success(let esSingularStripped) = prepareSettingsPaneWrite(
            .toggleConfirmHook(hook: "byob_action", enabled: false),
            input: unsealedInput, strings: esStrings, now: fixedNow)
        {
            check(
                esSingularStripped.confirmation.paragraphs.contains(
                    "Esto también quita 1 ajuste no verificado de otros paneles."),
                "s7 LOW#4: singular Spanish stripped-unverified line shown in sheet")
        }
        if case .success(let esPluralStripped) = prepareSettingsPaneWrite(
            .addOrigin(settingId: "sites.blockedOrigins", origin: "https://evil.example"),
            input: tamperedInput, strings: esStrings, now: fixedNow)
        {
            check(
                esPluralStripped.confirmation.paragraphs.contains(
                    "Esto también quita 2 ajustes no verificados de otros paneles."),
                "s7 LOW#4: plural Spanish stripped-unverified line shown in sheet")
        }

        // 14. HIGH #2: Lenient daemon env values (trailing slash, path, uppercase/colon scheme,
        //     duplicates, >64 items) display normalized daemon view with "Unusual format" tag
        //     and REFUSE edits fail-closed so they are never silently overwritten!
        // 14a. Trailing slash on blocked origins
        let trailingSlashInput = SettingsPaneInput(
            settingsFile: .absent,
            environment: ["BROWX_BLOCKED_ORIGINS": "https://ads.example.com/,https://evil.test"])
        let trailingSlashPane = buildSitesPane(trailingSlashInput, strings: enStrings)
        let blockedSec = trailingSlashPane.sections.first(where: { $0.settingId == "sites.blockedOrigins" })
        check(
            blockedSec?.source == .launchEnvironment
                && blockedSec?.rows.map(\.value) == ["https://ads.example.com", "https://evil.test"],
            "s7 HIGH#2: trailing-slash blocked env displays daemon-normalized origins")
        check(
            blockedSec?.unusualFormatTag == "Unusual format" && blockedSec?.addButton.enabled == false,
            "s7 HIGH#2: trailing-slash blocked env shows Unusual format tag and disables edits")
        check(
            prepareSettingsPaneWrite(
                .addOrigin(settingId: "sites.blockedOrigins", origin: "https://tracker.test"),
                input: trailingSlashInput, strings: enStrings, now: fixedNow)
                == .failure(.unusualInheritedEnv(code: "invalid-origin")),
            "s7 HIGH#2: adding origin over trailing-slash env refuses fail-closed")

        // 14b. Path on allowed origins
        let pathOriginInput = SettingsPaneInput(
            settingsFile: .absent,
            environment: ["BROWX_ALLOWED_ORIGINS": "https://x.com/login"])
        let pathOriginPane = buildSitesPane(pathOriginInput, strings: enStrings)
        let allowedSec = pathOriginPane.sections.first(where: { $0.settingId == "sites.allowedOrigins" })
        check(
            allowedSec?.source == .launchEnvironment
                && allowedSec?.rows.map(\.value) == ["https://x.com"]
                && allowedSec?.unusualFormatTag == "Unusual format"
                && allowedSec?.addButton.enabled == false,
            "s7 HIGH#2: path origin env displays normalized host with Unusual format tag and disables edits")
        check(
            prepareSettingsPaneWrite(
                .addOrigin(settingId: "sites.allowedOrigins", origin: "https://y.com"),
                input: pathOriginInput, strings: enStrings, now: fixedNow)
                == .failure(.unusualInheritedEnv(code: "invalid-origin")),
            "s7 HIGH#2: adding origin over path-origin env refuses fail-closed")

        // 14c. Uppercase / colon scheme
        let colonSchemeInput = SettingsPaneInput(
            settingsFile: .absent,
            environment: ["BROWX_NAVIGATE_EXTRA_SCHEMES": "Chrome,chrome:"])
        let colonSchemePane = buildSitesPane(colonSchemeInput, strings: enStrings)
        let schemeSec = colonSchemePane.sections.first(where: { $0.settingId == "sites.extraSchemes" })
        check(
            schemeSec?.source == .launchEnvironment
                && schemeSec?.rows.map(\.value) == ["chrome"]
                && schemeSec?.unusualFormatTag == "Unusual format"
                && schemeSec?.addButton.enabled == false,
            "s7 HIGH#2: uppercase/colon scheme env displays normalized chrome with Unusual format tag")
        check(
            prepareSettingsPaneWrite(
                .addExtraScheme(scheme: "mailto"),
                input: colonSchemeInput, strings: enStrings, now: fixedNow)
                == .failure(.unusualInheritedEnv(code: "invalid-scheme")),
            "s7 HIGH#2: adding scheme over uppercase/colon env refuses fail-closed")

        // 14d. Duplicate confirm hooks
        let dupHooksInput = SettingsPaneInput(
            settingsFile: .absent,
            environment: ["BROWX_CONFIRM_REQUIRED": "byob_action,byob_action"])
        let dupHooksPane = buildApprovalsPane(dupHooksInput, strings: enStrings)
        check(
            dupHooksPane.source == .launchEnvironment
                && dupHooksPane.unusualFormatTag == "Unusual format"
                && dupHooksPane.rows.allSatisfy { !$0.enabled }
                && dupHooksPane.rows.first(where: { $0.hook == "byob_action" })?.isOn == true,
            "s7 HIGH#2: duplicate confirm hooks env displays deduplicated state and disables switches")
        check(
            prepareSettingsPaneWrite(
                .toggleConfirmHook(hook: "native_secret_type", enabled: true),
                input: dupHooksInput, strings: enStrings, now: fixedNow)
                == .failure(.unusualInheritedEnv(code: "duplicate-item")),
            "s7 HIGH#2: toggling hook over duplicate env refuses fail-closed")

        // 14e. 65 entries (> 64 cap)
        let sixtyFiveOrigins = (0..<65).map { "https://o\($0).example" }.joined(separator: ",")
        let overCapInput = SettingsPaneInput(
            settingsFile: .absent,
            environment: ["BROWX_BLOCKED_ORIGINS": sixtyFiveOrigins])
        let overCapPane = buildSitesPane(overCapInput, strings: enStrings)
        let overCapSec = overCapPane.sections.first(where: { $0.settingId == "sites.blockedOrigins" })
        check(
            overCapSec?.source == .launchEnvironment
                && overCapSec?.rows.count == 65
                && overCapSec?.unusualFormatTag == "Unusual format"
                && overCapSec?.addButton.enabled == false,
            "s7 HIGH#2: 65-entry env displays all 65 origins with Unusual format tag and disables edits")
        check(
            prepareSettingsPaneWrite(
                .addOrigin(settingId: "sites.blockedOrigins", origin: "https://extra.example"),
                input: overCapInput, strings: enStrings, now: fixedNow)
                == .failure(.unusualInheritedEnv(code: "too-many-items")),
            "s7 HIGH#2: editing over 65-entry env refuses fail-closed")

        // 14f. Reset STILL allowed when file explicitly sets the key alongside an unusual env var
        let resetUnusualHome = tempRoot.appendingPathComponent("reset-unusual-home", isDirectory: true).path
        try? fm.createDirectory(
            atPath: resetUnusualHome + "/Library/Application Support/Browxai",
            withIntermediateDirectories: true, attributes: nil)
        let resetUnusualKc = makeKeychain()
        let resetUnusualSettings = DaemonSettings(
            version: daemonSettingsVersionV2,
            settings: ["sites.allowedOrigins": .stringList(["https://example.com"])])
        _ = writeSealedDaemonSettings(
            resetUnusualSettings,
            expected: nil,
            authorizedSettings: ["sites.allowedOrigins": .stringList(["https://example.com"])],
            keychain: resetUnusualKc,
            home: resetUnusualHome,
            now: fixedNow,
            generateKey: { fixedKey })
        let fileWithUnusualEnv = readSettingsPaneInput(
            environment: ["BROWX_ALLOWED_ORIGINS": "https://x.com/login"],
            daemonState: .stopped,
            keychain: resetUnusualKc,
            home: resetUnusualHome)
        if case .success(let resetOverUnusual) = prepareSettingsPaneWrite(
            .resetSetting(id: "sites.allowedOrigins"),
            input: fileWithUnusualEnv, strings: enStrings, now: fixedNow)
        {
            check(resetOverUnusual.isReset && resetOverUnusual.effectiveGate == .sheet,
                "s7 HIGH#2: Reset remains allowed when file sets key alongside unusual inherited env")
        } else {
            check(false, "s7 HIGH#2: Reset over unusual inherited env must remain allowed")
        }

        // 15. MED #3: Fresh PID-matched daemon-effective.json preferred over app environment
        let freshDaemonRecord = DaemonEffectiveRecord(
            version: daemonEffectiveVersion,
            daemonPid: 777,
            daemonStartedAtEpochMs: 1_765_000_000_000,
            recordedAt: "2026-12-06T00:00:00Z",
            settingsFile: EffectiveSettingsFileMetadata(
                path: daemonSettingsDisplayPath, version: nil, lastWrite: nil,
                handoffStatus: .applied, failClosedCode: nil, sealFailureCode: nil),
            entries: [
                "sites.blockedOrigins": EffectiveSettingEntry(
                    id: "sites.blockedOrigins",
                    source: .launchEnvironment,
                    redacted: false,
                    value: "https://from-daemon.example",
                    isSet: nil),
                "advanced.configReadonly": EffectiveSettingEntry(
                    id: "advanced.configReadonly",
                    source: .launchEnvironment,
                    redacted: false,
                    value: "1",
                    isSet: nil),
            ])
        let freshHome = tempRoot.appendingPathComponent("fresh-eff-home", isDirectory: true).path
        try? fm.createDirectory(
            atPath: freshHome + "/Library/Application Support/Browxai",
            withIntermediateDirectories: true, attributes: nil)
        check(
            writeDaemonEffectiveRecord(freshDaemonRecord, home: freshHome) == .written,
            "s7 MED#3: wrote fresh daemon-effective.json")
        let freshRead = readSettingsPaneInput(
            environment: [:], daemonState: .running(pid: 777), keychain: makeKeychain(), home: freshHome)
        let freshSites = buildSitesPane(freshRead, strings: enStrings)
        check(
            freshSites.sections.first(where: { $0.settingId == "sites.blockedOrigins" })?.rows.map(\.value)
                == ["https://from-daemon.example"],
            "s7 MED#3: fresh PID-matched daemon-effective.json supplies launch env even when app env is empty")
        check(
            freshSites.configReadonly,
            "s7 MED#3: fresh PID-matched daemon-effective.json enforces BROWX_CONFIG_READONLY=1")

        // Stale PID record falls back to app process environment
        let stalePidRead = readSettingsPaneInput(
            environment: ["BROWX_BLOCKED_ORIGINS": "https://from-app.example"],
            daemonState: .running(pid: 888),
            keychain: makeKeychain(),
            home: freshHome)
        let stalePidSites = buildSitesPane(stalePidRead, strings: enStrings)
        check(
            stalePidSites.sections.first(where: { $0.settingId == "sites.blockedOrigins" })?.rows.map(\.value)
                == ["https://from-app.example"] && !stalePidSites.configReadonly,
            "s7 MED#3: stale PID daemon-effective.json falls back to app process environment")

        let _ = settingsPath
    }
}
