// Local self-check for the Diagnostics and Tools panes (RFC 0023 S9 Tools,
// S11 Diagnostics), part of status-model-check.swift. Not compiled into
// Browxai.app and not run in CI.

import Foundation

private final class FakeDiagToolsSealKeychain: DesktopSealKeychainStore {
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

private final class FakeDiagToolsOwnerAuth: OwnerAuthenticator {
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
    static func checkDiagnosticsAndToolsPanes() {
        let enTable = readStringsTable("macos/launcher/en.lproj/Localizable.strings")
        let esTable = readStringsTable("macos/launcher/es.lproj/Localizable.strings")
        let enStrings = AppStrings.fromTable(enTable)
        let esStrings = AppStrings.fromTable(esTable)

        let fm = FileManager.default
        let tempRoot = fm.temporaryDirectory.appendingPathComponent(
            "browxai-diag-tools-check-\(UUID().uuidString)", isDirectory: true)
        try? fm.createDirectory(at: tempRoot, withIntermediateDirectories: true, attributes: nil)
        defer { try? fm.removeItem(at: tempRoot) }

        let home = tempRoot.path
        let appSupport = home + "/Library/Application Support/Browxai"
        try? fm.createDirectory(atPath: appSupport, withIntermediateDirectories: true, attributes: nil)
        let settingsPath = daemonSettingsPath(home: home)
        let fixedKey = Data(repeating: 0x6B, count: desktopSealKeyBytes)
        let fixedNow = Date(timeIntervalSince1970: 1_765_100_000)

        func mintProof(
            for prepared: PreparedSettingsPaneWrite,
            result: OwnerAuthenticationResult = .authenticated
        ) -> (SettingsPaneGateOutcome, FakeDiagToolsOwnerAuth) {
            let auth = FakeDiagToolsOwnerAuth()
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
        let diagSpecs = settingSpecsForPane(.diagnostics)
        let toolSpecs = settingSpecsForPane(.tools)
        check(
            diagSpecs.map(\.id) == ["diagnostics.retentionDays"],
            "diag/tools: diagnostics pane driven by settingSpecs")
        check(
            Set(toolSpecs.map(\.id)) == Set(["tools.plugins", "tools.extractStrict", "tools.toolList", "tools.toolProfile"]),
            "diag/tools: tools pane driven by settingSpecs")

        // 2. Default Diagnostics pane state
        let emptyInput = SettingsPaneInput(
            settingsFile: .absent,
            keychain: .missing,
            effectiveRecord: .absent,
            environment: [:],
            daemonState: .running(pid: 77))
        let defaultDiag = buildDiagnosticsPane(emptyInput, homeDirectory: home, strings: enStrings)
        check(defaultDiag.title == "Diagnostics", "diag: default title")
        check(defaultDiag.retention.currentDays == 30, "diag: default retention is 30 days")
        check(defaultDiag.retention.formattedValue == "30 days", "diag: formatted default retention")
        check(defaultDiag.retention.source == .default, "diag: default source")
        check(defaultDiag.retention.resetButton == nil, "diag: no reset button when unset")
        check(defaultDiag.retention.changeButton.enabled, "diag: change button enabled by default")
        check(defaultDiag.log.displayPath == "~/Library/Logs/Browxai/browxai.log", "diag: abbreviated log path")
        check(defaultDiag.log.fullPath == home + "/Library/Logs/Browxai/browxai.log", "diag: full log path")
        check(defaultDiag.log.revealButton.enabled && defaultDiag.log.copyButton.enabled, "diag: log buttons enabled")

        // Retention formatting in EN and ES
        check(formatRetentionDays(0, strings: enStrings) == "Keep all (0 days)", "diag: 0 days en")
        check(formatRetentionDays(1, strings: enStrings) == "1 day", "diag: 1 day en")
        check(formatRetentionDays(14, strings: enStrings) == "14 days", "diag: 14 days en")
        check(formatRetentionDays(0, strings: esStrings) == "Conservar todo (0 días)", "diag: 0 days es")
        check(formatRetentionDays(1, strings: esStrings) == "1 día", "diag: 1 day es")
        check(formatRetentionDays(14, strings: esStrings) == "14 días", "diag: 14 days es")

        // 3. Diagnostics retention validation
        for bad in ["", "   ", "-1", "7.5", "abc", "+10", "99999999999999999999"] {
            if case .failure(.validationFailed(let code, let msg)) = prepareDiagnosticsToolsWrite(
                .setRetentionDays(rawText: bad), input: emptyInput, strings: enStrings, now: fixedNow)
            {
                check(code == "invalid-non-negative-int" && !msg.isEmpty, "diag: rejects invalid retention '\(bad)'")
            } else {
                check(false, "diag: should reject invalid retention '\(bad)'")
            }
        }
        if case .failure(.noChange) = prepareDiagnosticsToolsWrite(
            .setRetentionDays(rawText: "30"), input: emptyInput, strings: enStrings, now: fixedNow)
        {
            check(true, "diag: unchanged retention 30 returns noChange")
        } else {
            check(false, "diag: unchanged retention 30 should return noChange")
        }

        // 4. Diagnostics retention operational write round-trip on disk + handoff
        let kc = FakeDiagToolsSealKeychain()
        var restartCount = 0
        if case .success(let prepRet) = prepareDiagnosticsToolsWrite(
            .setRetentionDays(rawText: " 14 "), input: emptyInput, strings: enStrings, now: fixedNow)
        {
            check(prepRet.effectiveGate == .none, "diag: retention change needs no widening gate")
            check(!prepRet.needsOwnerAuthentication, "diag: retention change needs no owner auth")
            check(!prepRet.warns, "diag: operational change does not warn")
            check(
                prepRet.authorizedSettingValues == ["diagnostics.retentionDays": .int(14)],
                "diag: authorized setting restricted to retentionDays")
            let outcome = performSettingsPaneWrite(
                prepRet,
                authProof: nil,
                environment: [:],
                daemonState: .running(pid: 77),
                strings: enStrings,
                keychain: kc,
                home: home,
                now: fixedNow,
                generateKey: { fixedKey },
                restartDaemon: {
                    restartCount += 1
                    return "Service restarted."
                })
            check(outcome == .saved(restarted: true, message: "Saved. Service restarted."), "diag: saved and restarted")
            check(restartCount == 1, "diag: restart called once")

            let readBack = readSettingsPaneInput(
                environment: [:], daemonState: .running(pid: 77), keychain: kc, home: home)
            let diagAfter = buildDiagnosticsPane(readBack, homeDirectory: home, strings: enStrings)
            check(diagAfter.retention.currentDays == 14, "diag: read-back shows 14 days")
            check(diagAfter.retention.source == .file, "diag: read-back source is file")
            check(diagAfter.retention.resetButton != nil, "diag: reset button offered when set in file")

            let handoffEnv = applyDaemonSettingsHandoff(
                daemonSettingsHandoff(daemonSettingsState(readBack.settingsFile), keychain: kc.read()),
                to: [:])
            check(
                handoffEnv["BROWX_DIAGNOSTICS_RETENTION_DAYS"] == "14",
                "diag: handoff serializes BROWX_DIAGNOSTICS_RETENTION_DAYS=14")

            // Reset retention back to default
            if case .success(let prepReset) = prepareDiagnosticsToolsWrite(
                .resetSetting(id: "diagnostics.retentionDays"), input: readBack, strings: enStrings, now: fixedNow)
            {
                check(prepReset.isReset && prepReset.authorizedSettingValues.isEmpty, "diag: reset clears authorized values")
                let resetOutcome = performSettingsPaneWrite(
                    prepReset, authProof: nil, environment: [:], daemonState: .stopped,
                    strings: enStrings, keychain: kc, home: home, now: fixedNow,
                    generateKey: { fixedKey }, restartDaemon: { "unexpected" })
                check(
                    resetOutcome == .saved(restarted: false, message: "Saved. Applies after the Browxai service restarts."),
                    "diag: reset saved while daemon stopped")
                let afterReset = readSettingsPaneInput(
                    environment: [:], daemonState: .stopped, keychain: kc, home: home)
                check(
                    buildDiagnosticsPane(afterReset, homeDirectory: home, strings: enStrings).retention.currentDays == 30,
                    "diag: after reset returns to default 30")
            } else {
                check(false, "diag: prepare reset should succeed")
            }
        } else {
            check(false, "diag: prepare retention 14 should succeed")
        }

        // 5. Default Tools pane state (EN and ES)
        let defaultToolsEn = buildToolsPane(emptyInput, strings: enStrings)
        let defaultToolsEs = buildToolsPane(emptyInput, strings: esStrings)
        check(defaultToolsEn.title == "Tools" && defaultToolsEs.title == "Herramientas", "tools: localized pane titles")
        check(defaultToolsEn.toolProfile.selectedValue == "full", "tools: default profile is full")
        check(defaultToolsEn.toolProfile.options.map(\.value) == ["full", "core", "agy-compact"], "tools: canonical profile order")
        check(defaultToolsEn.toolList.selectedValue == "enabled", "tools: default list mode is enabled")
        check(defaultToolsEn.toolList.options.map(\.value) == ["enabled", "all"], "tools: canonical list mode order")
        check(!defaultToolsEn.extractStrict.isOn, "tools: default extractStrict is off")
        check(defaultToolsEn.plugins.rows.isEmpty, "tools: default plugins list is empty")
        check(!defaultToolsEs.intro.contains("{") && !defaultToolsEn.intro.contains("{"), "tools: zero unfilled placeholders")
        check(defaultToolsEs.intro.contains("Configura"), "tools: es intro uses neutral tu register")
        check(
            defaultToolsEn.plugins.workspacePluginsNote.contains("plugins.json")
                && defaultToolsEs.plugins.workspacePluginsNote.contains("plugins.json"),
            "tools: workspace plugins.json note shown in en and es")

        // 6. Operational Tools writes round-trip on disk + handoff
        try? fm.removeItem(atPath: settingsPath)
        let kcTools = FakeDiagToolsSealKeychain()

        // 6a. toolProfile -> agy-compact
        let freshStart = readSettingsPaneInput(environment: [:], daemonState: .stopped, keychain: kcTools, home: home)
        if case .success(let prepProfile) = prepareDiagnosticsToolsWrite(
            .setToolProfile("agy-compact"), input: freshStart, strings: enStrings, now: fixedNow)
        {
            check(prepProfile.effectiveGate == .none, "tools: profile change needs no widening gate")
            let out = performSettingsPaneWrite(
                prepProfile, authProof: nil, environment: [:], daemonState: .stopped,
                strings: enStrings, keychain: kcTools, home: home, now: fixedNow,
                generateKey: { fixedKey }, restartDaemon: { "r" })
            check(out == .saved(restarted: false, message: "Saved. Applies after the Browxai service restarts."), "tools: profile saved")
        } else {
            check(false, "tools: prepare profile agy-compact should succeed")
        }

        // 6b. toolList -> all
        let afterProfile = readSettingsPaneInput(environment: [:], daemonState: .stopped, keychain: kcTools, home: home)
        if case .success(let prepList) = prepareDiagnosticsToolsWrite(
            .setToolList("all"), input: afterProfile, strings: enStrings, now: fixedNow)
        {
            check(prepList.effectiveGate == .none, "tools: toolList change needs no widening gate")
            let out = performSettingsPaneWrite(
                prepList, authProof: nil, environment: [:], daemonState: .stopped,
                strings: enStrings, keychain: kcTools, home: home, now: fixedNow,
                generateKey: { fixedKey }, restartDaemon: { "r" })
            check(out == .saved(restarted: false, message: "Saved. Applies after the Browxai service restarts."), "tools: toolList saved")
        } else {
            check(false, "tools: prepare toolList all should succeed")
        }

        // 6c. extractStrict -> true
        let afterList = readSettingsPaneInput(environment: [:], daemonState: .stopped, keychain: kcTools, home: home)
        if case .success(let prepStrict) = prepareDiagnosticsToolsWrite(
            .setExtractStrict(true), input: afterList, strings: enStrings, now: fixedNow)
        {
            check(prepStrict.effectiveGate == .none, "tools: extractStrict change needs no widening gate")
            let out = performSettingsPaneWrite(
                prepStrict, authProof: nil, environment: [:], daemonState: .stopped,
                strings: enStrings, keychain: kcTools, home: home, now: fixedNow,
                generateKey: { fixedKey }, restartDaemon: { "r" })
            check(out == .saved(restarted: false, message: "Saved. Applies after the Browxai service restarts."), "tools: extractStrict saved")
        } else {
            check(false, "tools: prepare extractStrict true should succeed")
        }

        // Verify all three operational settings coexist in file and handoff
        let afterOperational = readSettingsPaneInput(environment: [:], daemonState: .stopped, keychain: kcTools, home: home)
        let toolsView = buildToolsPane(afterOperational, strings: enStrings)
        check(toolsView.toolProfile.selectedValue == "agy-compact" && toolsView.toolProfile.source == .file, "tools: profile persisted")
        check(toolsView.toolList.selectedValue == "all" && toolsView.toolList.source == .file, "tools: list mode persisted")
        check(toolsView.extractStrict.isOn && toolsView.extractStrict.source == .file, "tools: extractStrict persisted")
        let opHandoffEnv = applyDaemonSettingsHandoff(
            daemonSettingsHandoff(daemonSettingsState(afterOperational.settingsFile), keychain: kcTools.read()),
            to: [:])
        check(opHandoffEnv["BROWX_TOOL_PROFILE"] == "agy-compact", "tools: handoff BROWX_TOOL_PROFILE")
        check(opHandoffEnv["BROWX_TOOL_LIST"] == "all", "tools: handoff BROWX_TOOL_LIST")
        check(opHandoffEnv["BROWX_EXTRACT_STRICT"] == "1", "tools: handoff BROWX_EXTRACT_STRICT")

        // 7. Widening tools.plugins add requires OwnerAuthProof + single-use enforcement
        if case .success(let prepAddPlugin) = prepareDiagnosticsToolsWrite(
            .addPlugin(" @acme/audit "), input: afterOperational, strings: enStrings, now: fixedNow)
        {
            check(prepAddPlugin.effectiveGate == .owner, "tools: adding plugin requires owner gate")
            check(prepAddPlugin.needsOwnerAuthentication, "tools: adding plugin needs owner auth")
            check(prepAddPlugin.warns, "tools: adding plugin warns in confirmation sheet")
            check(
                prepAddPlugin.authenticationReason == "change Tools in its settings file",
                "tools: owner auth reason matches S4")
            check(
                prepAddPlugin.confirmation.paragraphs.contains(where: { $0.contains("npm package") && $0.contains("Browxai service") }),
                "tools: confirmation sheet states npm package runs code in Browxai service")

            // Refuses nil proof
            let noProofOut = performSettingsPaneWrite(
                prepAddPlugin, authProof: nil, environment: [:], daemonState: .stopped,
                strings: enStrings, keychain: kcTools, home: home, now: fixedNow,
                generateKey: { fixedKey }, restartDaemon: { "r" })
            if case .refused(let msg) = noProofOut {
                check(msg.contains("Owner authentication"), "tools: nil proof refused fail-closed")
            } else {
                check(false, "tools: nil proof should be refused")
            }

            // Cancelled auth refuses cleanly
            let (cancelOutcome, _) = mintProof(for: prepAddPlugin, result: .cancelled)
            if case .refused(let msg) = cancelOutcome {
                check(msg.contains("Nothing was changed"), "tools: cancelled owner auth refuses")
            } else {
                check(false, "tools: cancelled owner auth should return refused")
            }

            // Valid proof succeeds once, then replay is refused
            let (okOutcome, authSpy) = mintProof(for: prepAddPlugin, result: .authenticated)
            check(authSpy.callCount == 1, "tools: authenticator called once")
            if case .proceed(let proof) = okOutcome, let minted = proof {
                let saveOut = performSettingsPaneWrite(
                    prepAddPlugin, authProof: minted, environment: [:], daemonState: .stopped,
                    strings: enStrings, keychain: kcTools, home: home, now: fixedNow,
                    generateKey: { fixedKey }, restartDaemon: { "r" })
                check(saveOut == .saved(restarted: false, message: "Saved. Applies after the Browxai service restarts."), "tools: plugin saved with proof")

                // Replay same proof fails closed
                let replayOut = performSettingsPaneWrite(
                    prepAddPlugin, authProof: minted, environment: [:], daemonState: .stopped,
                    strings: enStrings, keychain: kcTools, home: home, now: fixedNow,
                    generateKey: { fixedKey }, restartDaemon: { "r" })
                if case .refused = replayOut {
                    check(true, "tools: replayed OwnerAuthProof refused")
                } else {
                    check(false, "tools: replayed proof must be refused")
                }
            } else {
                check(false, "tools: expected proceed with proof")
            }
        } else {
            check(false, "tools: prepare addPlugin should succeed")
        }

        // Verify plugin persisted and round-trips through handoff, then narrowing remove needs no owner auth
        let afterPlugin = readSettingsPaneInput(environment: [:], daemonState: .stopped, keychain: kcTools, home: home)
        let toolsWithPlugin = buildToolsPane(afterPlugin, strings: enStrings)
        check(toolsWithPlugin.plugins.rows.map(\.name) == ["@acme/audit"], "tools: plugin displayed from file")
        let pluginHandoffEnv = applyDaemonSettingsHandoff(
            daemonSettingsHandoff(daemonSettingsState(afterPlugin.settingsFile), keychain: kcTools.read()),
            to: [:])
        check(
            pluginHandoffEnv["BROWX_PLUGINS"] == "@acme/audit",
            "tools: handoff BROWX_PLUGINS")

        // Duplicate plugin refused
        if case .failure(.validationFailed(let code, _)) = prepareDiagnosticsToolsWrite(
            .addPlugin("@acme/audit"), input: afterPlugin, strings: enStrings, now: fixedNow)
        {
            check(code == "duplicate-item", "tools: duplicate plugin refused")
        } else {
            check(false, "tools: duplicate plugin should fail validation")
        }

        // Traversal, absolute, backslash, URL/tarball, and invalid npm package names refused
        for badPlugin in [
            "",
            "   ",
            "a,b",
            "bad\u{07}name",
            "../../downloads/helper",
            "../../../../../../tmp/x",
            "/etc/passwd",
            "..\\..\\evil",
            "file:../local",
            "git+https://example.com/p.git",
            "https://example.com/pkg.tgz",
            "UpperCase",
            ".hidden",
            "_private",
            "@scope/a/b",
            "@scope/.bad",
            "@.bad/pkg",
        ] {
            if case .failure(.validationFailed(let code, _)) = prepareDiagnosticsToolsWrite(
                .addPlugin(badPlugin), input: afterPlugin, strings: enStrings, now: fixedNow)
            {
                check(code == "invalid-npm-package-name", "tools: invalid plugin '\(badPlugin)' refused with invalid-npm-package-name")
            } else {
                check(false, "tools: invalid plugin '\(badPlugin)' should be refused")
            }
        }

        // Removing plugin is narrowing (no owner auth)
        if case .success(let prepRem) = prepareDiagnosticsToolsWrite(
            .removePlugin("@acme/audit"), input: afterPlugin, strings: enStrings, now: fixedNow)
        {
            check(prepRem.effectiveGate == .none && !prepRem.needsOwnerAuthentication, "tools: removing plugin is narrowing")
            let remOut = performSettingsPaneWrite(
                prepRem, authProof: nil, environment: [:], daemonState: .stopped,
                strings: enStrings, keychain: kcTools, home: home, now: fixedNow,
                generateKey: { fixedKey }, restartDaemon: { "r" })
            check(remOut == .saved(restarted: false, message: "Saved. Applies after the Browxai service restarts."), "tools: plugin removed without owner auth")
        } else {
            check(false, "tools: prepare removePlugin should succeed")
        }

        // 8. BROWX_CONFIG_READONLY enforcement (direct env + fresh effective record)
        let roInput = SettingsPaneInput(
            settingsFile: afterPlugin.settingsFile,
            keychain: kcTools.read(),
            effectiveRecord: .absent,
            environment: ["BROWX_CONFIG_READONLY": "1"],
            daemonState: .running(pid: 77))
        let roDiag = buildDiagnosticsPane(roInput, homeDirectory: home, strings: enStrings)
        let roTools = buildToolsPane(roInput, strings: enStrings)
        check(roDiag.configReadonly && !roDiag.retention.changeButton.enabled, "diag: readonly disables edit")
        check(roDiag.notices.contains(where: { $0.contains("Read-only mode") }), "diag: readonly banner shown")
        check(
            roTools.configReadonly
                && !roTools.toolProfile.enabled
                && !roTools.toolList.enabled
                && !roTools.extractStrict.enabled
                && !roTools.plugins.addButton.enabled
                && roTools.plugins.rows.allSatisfy { !$0.removeButton.enabled },
            "tools: readonly disables every control")
        if case .failure(.configReadonly) = prepareDiagnosticsToolsWrite(
            .setToolProfile("core"), input: roInput, strings: enStrings, now: fixedNow)
        {
            check(true, "tools: readonly refuses prepare fail-closed")
        } else {
            check(false, "tools: readonly must refuse prepare")
        }

        // 9. Fresh PID-matched daemon-effective.json resolution & pending restart detection
        let freshRecordObj = DaemonEffectiveRecord(
            version: daemonEffectiveVersion,
            daemonPid: 555,
            daemonStartedAtEpochMs: 1_765_100_000_000,
            recordedAt: "2026-12-10T12:00:00Z",
            settingsFile: EffectiveSettingsFileMetadata(
                path: daemonSettingsDisplayPath,
                version: 2,
                lastWrite: "2026-12-10T11:59:00Z",
                handoffStatus: .applied,
                failClosedCode: nil,
                sealFailureCode: nil),
            entries: [
                "diagnostics.retentionDays": EffectiveSettingEntry(
                    id: "diagnostics.retentionDays",
                    source: .launchEnvironment, redacted: false, value: "21", isSet: nil),
                "tools.toolProfile": EffectiveSettingEntry(
                    id: "tools.toolProfile",
                    source: .launchEnvironment, redacted: false, value: "core", isSet: nil),
                "tools.extractStrict": EffectiveSettingEntry(
                    id: "tools.extractStrict",
                    source: .launchEnvironment, redacted: false, value: "1", isSet: nil),
                "advanced.configReadonly": EffectiveSettingEntry(
                    id: "advanced.configReadonly",
                    source: .launchEnvironment, redacted: false, value: "0", isSet: nil),
            ])
        let resolvedEnv = effectiveLaunchEnvironment(
            effectiveRecord: .valid(freshRecordObj),
            daemonState: .running(pid: 555),
            fallbackEnvironment: ["BROWX_DIAGNOSTICS_RETENTION_DAYS": "99"])
        check(
            resolvedEnv["BROWX_DIAGNOSTICS_RETENTION_DAYS"] == "21",
            "diag/tools: fresh PID-matched effective record beats fallback env")
        check(
            resolvedEnv["BROWX_TOOL_PROFILE"] == "core",
            "diag/tools: fresh PID-matched effective record populates BROWX_TOOL_PROFILE")

        let freshInput = SettingsPaneInput(
            settingsFile: .absent,
            keychain: .missing,
            effectiveRecord: .valid(freshRecordObj),
            environment: resolvedEnv,
            daemonState: .running(pid: 555))
        let freshDiag = buildDiagnosticsPane(freshInput, homeDirectory: home, strings: enStrings)
        let freshTools = buildToolsPane(freshInput, strings: enStrings)
        check(freshDiag.retention.currentDays == 21 && freshDiag.retention.source == .launchEnvironment, "diag: reads 21 from fresh effective record")
        check(!freshDiag.retention.pendingRestart, "diag: matches running daemon so not pending restart")
        check(freshTools.toolProfile.selectedValue == "core" && freshTools.toolProfile.source == .launchEnvironment, "tools: reads core from fresh effective record")
        check(freshTools.extractStrict.isOn && freshTools.extractStrict.source == .launchEnvironment, "tools: reads extractStrict=true from fresh effective record")

        // Stale PID falls back to fallbackEnvironment
        let staleEnv = effectiveLaunchEnvironment(
            effectiveRecord: .valid(freshRecordObj),
            daemonState: .running(pid: 999),
            fallbackEnvironment: ["BROWX_DIAGNOSTICS_RETENTION_DAYS": "99"])
        check(staleEnv["BROWX_DIAGNOSTICS_RETENTION_DAYS"] == "99", "diag/tools: stale PID falls back to fallback env")

        // 10. Lenient-vs-strict inherited env handling (display + fail-closed edit refusal)
        let unusualInput = SettingsPaneInput(
            settingsFile: .absent,
            keychain: .missing,
            effectiveRecord: .absent,
            environment: [
                "BROWX_DIAGNOSTICS_RETENTION_DAYS": "7.5",
                "BROWX_TOOL_PROFILE": "CORE",
                "BROWX_TOOL_LIST": "ALL",
                "BROWX_EXTRACT_STRICT": "true",
                "BROWX_PLUGINS": "acme-a, acme-a",
            ],
            daemonState: .stopped)
        let unusualDiag = buildDiagnosticsPane(unusualInput, homeDirectory: home, strings: enStrings)
        check(unusualDiag.retention.currentDays == 7, "diag: lenient display floors 7.5 to 7")
        check(unusualDiag.retention.unusualFormatTag == "Unusual format", "diag: unusual format tag shown")
        check(!unusualDiag.retention.changeButton.enabled, "diag: unusual env disables change button")
        if case .failure(.unusualInheritedEnv) = prepareDiagnosticsToolsWrite(
            .setRetentionDays(rawText: "10"), input: unusualInput, strings: enStrings, now: fixedNow)
        {
            check(true, "diag: unusual inherited env refuses edits fail-closed")
        } else {
            check(false, "diag: unusual inherited env must refuse edits")
        }

        let unusualTools = buildToolsPane(unusualInput, strings: enStrings)
        check(unusualTools.toolProfile.selectedValue == "core" && !unusualTools.toolProfile.enabled, "tools: uppercase CORE displays lenient core and disables edit")
        check(unusualTools.toolList.selectedValue == "all" && !unusualTools.toolList.enabled, "tools: uppercase ALL displays lenient all and disables edit")
        check(!unusualTools.extractStrict.isOn && !unusualTools.extractStrict.enabled, "tools: non-1 extractStrict displays false and disables edit")
        check(unusualTools.plugins.rows.map(\.name) == ["acme-a"] && !unusualTools.plugins.addButton.enabled, "tools: duplicate plugins displays deduplicated and disables edit")
        if case .failure(.unusualInheritedEnv) = prepareDiagnosticsToolsWrite(
            .addPlugin("acme-b"), input: unusualInput, strings: enStrings, now: fixedNow)
        {
            check(true, "tools: unusual inherited plugins refuses edits fail-closed")
        } else {
            check(false, "tools: unusual inherited plugins must refuse edits")
        }

        // 11. Seal-tampering protection: never bless tampered widening settings, never downgrade gate
        var tampered = DaemonSettings(version: daemonSettingsVersionV2)
        tampered.settings["tools.plugins"] = .stringList(["evil-plugin"])
        tampered.settings["browser.disableWebSecurity"] = .bool(true)
        tampered.settings["diagnostics.retentionDays"] = .int(45)
        if case .success(let tamperedBytes) = encodeDaemonSettings(tampered) {
            try? tamperedBytes.write(to: URL(fileURLWithPath: settingsPath))
            let kcTamper = FakeDiagToolsSealKeychain()
            let tamperInput = readSettingsPaneInput(
                environment: [:], daemonState: .stopped, keychain: kcTamper, home: home)

            // Tools pane hides unverified widening tools.plugins, shows seal warning
            let tamperTools = buildToolsPane(tamperInput, strings: enStrings)
            check(tamperTools.plugins.rows.isEmpty, "tools: unverified seal hides planted tools.plugins")
            check(tamperTools.notices.contains(where: { $0.contains("seal could not be verified") }), "tools: seal warning shown")

            // Diagnostics pane still reads purely operational retentionDays=45, and editing it
            // strips tampered widening settings from disk (never blesses them!)
            let tamperDiag = buildDiagnosticsPane(tamperInput, homeDirectory: home, strings: enStrings)
            check(tamperDiag.retention.currentDays == 45, "diag: purely operational setting readable despite broken seal")
            if case .success(let prepClean) = prepareDiagnosticsToolsWrite(
                .setRetentionDays(rawText: "10"), input: tamperInput, strings: enStrings, now: fixedNow)
            {
                check(prepClean.strippedUnverifiedOtherPaneCount == 2, "diag: notes 2 stripped unverified widening settings from other panes")
                let cleanOut = performSettingsPaneWrite(
                    prepClean, authProof: nil, environment: [:], daemonState: .stopped,
                    strings: enStrings, keychain: kcTamper, home: home, now: fixedNow,
                    generateKey: { fixedKey }, restartDaemon: { "r" })
                check(cleanOut == .saved(restarted: false, message: "Saved. Applies after the Browxai service restarts."), "diag: clean write succeeds")
                if case .valid(let saved) = readDaemonSettings(home: home) {
                    check(saved.settings["diagnostics.retentionDays"] == .int(10), "diag: saved authorized retentionDays=10")
                    check(saved.settings["tools.plugins"] == nil, "diag: tampered tools.plugins stripped and NOT blessed")
                    check(saved.settings["browser.disableWebSecurity"] == nil, "diag: tampered disableWebSecurity stripped and NOT blessed")
                } else {
                    check(false, "diag: saved file should parse cleanly")
                }
            } else {
                check(false, "diag: prepare clean write should succeed")
            }

            // Re-plant tampered tools.plugins and verify adding the same plugin STILL requires .owner gate
            try? tamperedBytes.write(to: URL(fileURLWithPath: settingsPath))
            let tamperInput2 = readSettingsPaneInput(
                environment: [:], daemonState: .stopped, keychain: FakeDiagToolsSealKeychain(), home: home)
            if case .success(let prepSamePlugin) = prepareDiagnosticsToolsWrite(
                .addPlugin("evil-plugin"), input: tamperInput2, strings: enStrings, now: fixedNow)
            {
                check(
                    prepSamePlugin.effectiveGate == .owner,
                    "tools: unverified-seal planted plugin CANNOT bypass owner gate")
            } else {
                check(false, "tools: prepare addPlugin over unverified seal should succeed with owner gate")
            }
        } else {
            check(false, "diag/tools: tampered fixture encoding should succeed")
        }

        // 12. Compare-before-write TOCTOU refusal
        try? fm.removeItem(atPath: settingsPath)
        let kcToctou = FakeDiagToolsSealKeychain()
        let toctouInput = readSettingsPaneInput(environment: [:], daemonState: .stopped, keychain: kcToctou, home: home)
        if case .success(let prepToctou) = prepareDiagnosticsToolsWrite(
            .setRetentionDays(rawText: "5"), input: toctouInput, strings: enStrings, now: fixedNow)
        {
            let driftedBytes = Data("{\"version\":2,\"settings\":{\"diagnostics.retentionDays\":9}}\n".utf8)
            try? driftedBytes.write(to: URL(fileURLWithPath: settingsPath))
            let toctouOut = performSettingsPaneWrite(
                prepToctou, authProof: nil, environment: [:], daemonState: .stopped,
                strings: enStrings, keychain: kcToctou, home: home, now: fixedNow,
                generateKey: { fixedKey }, restartDaemon: { "r" })
            if case .refused(let msg) = toctouOut {
                check(msg.contains("Nothing was changed"), "diag/tools: TOCTOU drift refused")
            } else {
                check(false, "diag/tools: TOCTOU drift must be refused")
            }
        } else {
            check(false, "diag/tools: prepare TOCTOU write should succeed")
        }

        // 13. Unusable/corrupt daemon-settings.json disables edits fail-closed
        try? Data("{not-json".utf8).write(to: URL(fileURLWithPath: settingsPath))
        let corruptInput = readSettingsPaneInput(environment: [:], daemonState: .stopped, keychain: FakeDiagToolsSealKeychain(), home: home)
        let corruptDiag = buildDiagnosticsPane(corruptInput, homeDirectory: home, strings: enStrings)
        let corruptTools = buildToolsPane(corruptInput, strings: enStrings)
        check(!corruptDiag.retention.changeButton.enabled, "diag: corrupt file disables change button")
        check(!corruptTools.toolProfile.enabled && !corruptTools.plugins.addButton.enabled, "tools: corrupt file disables edits")
        if case .failure(.fileUnusable) = prepareDiagnosticsToolsWrite(
            .setToolProfile("core"), input: corruptInput, strings: enStrings, now: fixedNow)
        {
            check(true, "tools: corrupt file refuses prepare fail-closed")
        } else {
            check(false, "tools: corrupt file must refuse prepare")
        }

        // 14. Symlink-safe Diagnostics Reveal target resolution
        let revealHome = tempRoot.appendingPathComponent("reveal-home", isDirectory: true).path
        let logsParent = revealHome + "/Library/Logs"
        let logsBrowxai = logsParent + "/Browxai"
        try? fm.createDirectory(atPath: logsParent, withIntermediateDirectories: true, attributes: nil)
        check(resolveSafeDaemonLogRevealTarget(home: revealHome) == .missing, "diag reveal: missing when dir absent")

        // Symlinked ~/Library/Logs/Browxai -> Fake.app MUST be refused (.missing)
        let fakeApp = revealHome + "/Fake.app"
        try? fm.createDirectory(atPath: fakeApp, withIntermediateDirectories: true, attributes: nil)
        try? fm.createSymbolicLink(atPath: logsBrowxai, withDestinationPath: fakeApp)
        check(
            resolveSafeDaemonLogRevealTarget(home: revealHome) == .missing,
            "diag reveal: symlinked log dir pointing to .app refused")
        try? fm.removeItem(atPath: logsBrowxai)

        // Plain non-symlink directory without browxai.log returns .directory
        try? fm.createDirectory(atPath: logsBrowxai, withIntermediateDirectories: true, attributes: nil)
        if case .directory(let dirResolved) = resolveSafeDaemonLogRevealTarget(home: revealHome) {
            check(dirResolved.hasSuffix("/Library/Logs/Browxai"), "diag reveal: real dir returns .directory")
        } else {
            check(false, "diag reveal: real dir should return .directory")
        }

        // Regular browxai.log returns .file
        let realLogFile = logsBrowxai + "/browxai.log"
        try? Data("started\n".utf8).write(to: URL(fileURLWithPath: realLogFile))
        if case .file(let fileResolved) = resolveSafeDaemonLogRevealTarget(home: revealHome) {
            check(fileResolved.hasSuffix("/Library/Logs/Browxai/browxai.log"), "diag reveal: regular log file returns .file")
        } else {
            check(false, "diag reveal: regular log file should return .file")
        }

        // 15. Workspace plugins.json count parsing + display note + inherited BROWX_PLUGINS attribution
        let wsArrayJson = Data("{\"plugins\":[\"acme-a\",\"@browxai/demo\",\"../../evil\",\"acme-a\"]}".utf8)
        check(parseWorkspacePluginsJsonCount(wsArrayJson) == 2, "tools: plugins.json array counts valid unique npm names")
        let wsObjJson = Data("{\"plugins\":{\"acme-a\":{\"enabled\":true},\"acme-off\":{\"enabled\":false},\"../../evil\":{\"enabled\":true}}}".utf8)
        check(parseWorkspacePluginsJsonCount(wsObjJson) == 1, "tools: plugins.json object counts enabled valid npm names")
        check(parseWorkspacePluginsJsonCount(Data("{bad".utf8)) == nil, "tools: malformed plugins.json returns nil")

        let wsOneInput = SettingsPaneInput(
            settingsFile: .absent,
            keychain: .missing,
            effectiveRecord: .absent,
            environment: ["BROWX_PLUGINS": "old-pkg"],
            daemonState: .stopped,
            workspacePluginsJsonCount: 1)
        let wsOneToolsEn = buildToolsPane(wsOneInput, strings: enStrings)
        let wsOneToolsEs = buildToolsPane(wsOneInput, strings: esStrings)
        check(
            wsOneToolsEn.plugins.workspacePluginsNote.contains("1 plugin declared in your workspace plugins.json"),
            "tools: singular workspace plugins.json count note (en)")
        check(
            wsOneToolsEs.plugins.workspacePluginsNote.contains("1 complemento declarado en el archivo plugins.json de tu espacio de trabajo"),
            "tools: singular workspace plugins.json count note (es tu)")

        // Inherited BROWX_PLUGINS entry carried into write is explicitly labeled in confirmation sheet
        if case .success(let prepCarryEn) = prepareDiagnosticsToolsWrite(
            .addPlugin("@acme/audit"), input: wsOneInput, strings: enStrings, now: fixedNow)
        {
            check(
                prepCarryEn.confirmation.paragraphs.contains(where: { $0.contains("old-pkg (from the launch environment)") }),
                "tools: confirmation sheet tags inherited BROWX_PLUGINS entry (en)")
            check(
                prepCarryEn.confirmation.paragraphs.contains(where: { $0.contains("Also saves old-pkg from the launch environment") }),
                "tools: confirmation sheet notes carried inherited entries (en)")
        } else {
            check(false, "tools: prepare carry inherited plugin (en) should succeed")
        }
        if case .success(let prepCarryEs) = prepareDiagnosticsToolsWrite(
            .addPlugin("@acme/audit"), input: wsOneInput, strings: esStrings, now: fixedNow)
        {
            check(
                prepCarryEs.confirmation.paragraphs.contains(where: { $0.contains("old-pkg (del entorno de inicio)") }),
                "tools: confirmation sheet tags inherited BROWX_PLUGINS entry (es)")
            check(
                prepCarryEs.confirmation.paragraphs.contains(where: { $0.contains("También guarda old-pkg del entorno de inicio") }),
                "tools: confirmation sheet notes carried inherited entries (es)")
        } else {
            check(false, "tools: prepare carry inherited plugin (es) should succeed")
        }

        // Invalid inherited BROWX_PLUGINS traversal string never displays as a valid plugin and blocks edits
        let badInheritedPluginInput = SettingsPaneInput(
            settingsFile: .absent,
            keychain: .missing,
            effectiveRecord: .absent,
            environment: ["BROWX_PLUGINS": "../../evil"],
            daemonState: .stopped)
        let badInheritedTools = buildToolsPane(badInheritedPluginInput, strings: enStrings)
        check(badInheritedTools.plugins.rows.isEmpty, "tools: traversal in inherited BROWX_PLUGINS never shown as plugin")
        check(!badInheritedTools.plugins.addButton.enabled, "tools: traversal in inherited BROWX_PLUGINS disables edits")
        check(badInheritedTools.plugins.invalidInheritedNotice != nil, "tools: traversal in inherited BROWX_PLUGINS shows notice")

        // 16. Exhaustive ASCII 0..127 and boundary tests for `isValidNpmPackageName`
        let allowedFirst = Set("abcdefghijklmnopqrstuvwxyz0123456789~-")
        let allowedLater = Set("abcdefghijklmnopqrstuvwxyz0123456789._~-")
        var asciiMismatches = 0
        for code in 0...127 {
            let ch = Character(UnicodeScalar(code)!)
            let wantFirst = allowedFirst.contains(ch)
            let wantLater = allowedLater.contains(ch)
            if isValidNpmPackageName("\(ch)a") != wantFirst { asciiMismatches += 1 }
            if isValidNpmPackageName("a\(ch)") != wantLater { asciiMismatches += 1 }
            if isValidNpmPackageName("@\(ch)a/pkg") != wantFirst { asciiMismatches += 1 }
            if isValidNpmPackageName("@a\(ch)/pkg") != wantLater { asciiMismatches += 1 }
            if isValidNpmPackageName("@scope/\(ch)a") != wantFirst { asciiMismatches += 1 }
            if isValidNpmPackageName("@scope/a\(ch)") != wantLater { asciiMismatches += 1 }
        }
        check(asciiMismatches == 0, "npm pkg validator: exact parity across all 128 ASCII code points")
        check(
            isValidNpmPackageName(String(repeating: "a", count: maxNpmPackageNameLength)),
            "npm pkg validator: accepts 214-char name")
        check(
            !isValidNpmPackageName(String(repeating: "a", count: maxNpmPackageNameLength + 1)),
            "npm pkg validator: refuses 215-char name")
        for badEdge in [
            "", "\\..", "..", ".", "_x", "Foo", "@scope/Foo", "a/b", "@a/b/c",
            "a:b", "file:x", "git+https://x",
        ] {
            check(!isValidNpmPackageName(badEdge), "npm pkg validator: refuses '\(badEdge)'")
        }
    }
}
