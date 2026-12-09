// Local self-check for Settings > Desktop Apps two-list UI, installed-app
// picker filtering, owner-auth gating, sealed writes, and live desktop-lists
// sync (status-desktop-lists-pane-model.swift and status-desktop-lists-pane-io.swift,
// RFC 0025 section 8, Slice P7). Not compiled into Browxai.app and not run in CI.

import Darwin
import Foundation

extension StatusModelCheck {
    static func checkDesktopListsPane() {
        checkDesktopListsPaneViewModel()
        checkDesktopListsPickerFiltering()
        checkDesktopListsMutationsAndAuth()
        checkDesktopListsIOAndLiveSync()
    }

    static func checkDesktopListsPaneViewModel() {
        let fixedKey = Data(repeating: 0x33, count: desktopSealKeyBytes)
        let now = Date(timeIntervalSince1970: 1_796_724_120)
        let ts = formatDesktopTimestamp(now)
        let sealedSettings = sealDaemonSettings(
            DaemonSettings(
                version: daemonSettingsVersionV2,
                desktopAlwaysAllow: [
                    DesktopAlwaysAllowEntry(id: "com.apple.Notes", added: ts, via: .prompt, teamId: "apple"),
                    DesktopAlwaysAllowEntry(id: "com.example.Bank", added: ts, via: .settings, teamId: "ABCDE12345"),
                ],
                desktopPermaban: [
                    DesktopPermabanEntry(id: "COM.EXAMPLE.BANK", added: ts),
                ]),
            key: fixedKey, generation: 1)
        guard case .success(let settings) = sealedSettings,
            case .success(let fileBytes) = encodeDaemonSettings(settings)
        else {
            check(false, "lists pane: fixture encodes")
            return
        }
        let kc: DesktopSealKeychainRead = .present(
            DesktopSealKeychainRecord(key: fixedKey, generation: 1, lastGoodPermaban: ["COM.EXAMPLE.BANK"]))
        let facts: [String: DesktopAppFacts] = [
            "com.apple.notes": DesktopAppFacts(displayName: "Notes", signer: .apple, bundlePath: "/System/Applications/Notes.app"),
            "com.example.bank": DesktopAppFacts(
                displayName: "Bank", signer: .identifiedDeveloper(name: "Bank Inc.", teamID: "ABCDE12345"),
                bundlePath: "/Applications/Bank.app"),
            "com.example.envonly": DesktopAppFacts(displayName: "EnvTool", signer: .apple, bundlePath: "/Applications/EnvTool.app"),
            "com.example.envban": DesktopAppFacts(displayName: "EnvBanned", signer: .apple, bundlePath: "/Applications/EnvBanned.app"),
        ]
        let usage = DesktopAppUsage(apps: ["com.apple.notes": "2026-12-08T10:02:00Z"])
        let input = DesktopListsPaneInput(
            settingsFile: .bytes(fileBytes),
            keychain: kc,
            usage: usage,
            inheritedAllows: ["com.example.EnvOnly", "com.apple.Notes"],
            inheritedBans: ["com.example.EnvBan"],
            appFacts: facts,
            liveChannelConnected: true)
        let pane = buildDesktopListsPane(
            input, strings: .englishFallback, locale: Locale(identifier: "en_US_POSIX"),
            timeZone: TimeZone(secondsFromGMT: 0)!)

        check(pane.sealBanner == nil, "lists pane: verified seal shows no broken-seal banner")
        check(pane.liveNotice == nil, "lists pane: connected channel shows no live-later notice")
        check(pane.totalAllowCount == 3 && pane.removableFileAllowCount == 2, "lists pane: unions file + env allows")
        check(pane.allowRows[0].displayName == "Notes" && pane.allowRows[0].fromFile && pane.allowRows[0].fromEnv, "lists pane: Notes tagged both file and env")
        check(pane.allowRows[0].envTag == "From environment", "lists pane: envTag shown")
        check(pane.allowRows[0].lastUsedText.hasPrefix("Last used ") && !pane.allowRows[0].lastUsedText.contains("Never"), "lists pane: last-used date/time formatted")
        check(pane.allowRows[0].removeButton != nil, "lists pane: file+env allow has Remove button")
        check(pane.allowRows[1].displayName == "Bank" && pane.allowRows[1].isConflicted && pane.allowRows[1].conflictTag == "Blocked (overrides)", "lists pane: conflict tag shown when app on both lists")
        check(pane.allowRows[1].lastUsedText == "Not used yet", "lists pane: unused app shows Not used yet")
        check(pane.allowRows[2].displayName == "EnvTool" && !pane.allowRows[2].fromFile && pane.allowRows[2].fromEnv && pane.allowRows[2].removeButton == nil, "lists pane: env-only allow is non-removable")
        check(pane.revokeAllButton.enabled, "lists pane: Revoke all enabled when file entries exist")

        check(pane.totalBanCount == 2, "lists pane: unions file + env bans")
        check(pane.banRows[0].displayName == "Bank" && pane.banRows[0].removeButton != nil, "lists pane: file ban is removable")
        check(pane.banRows[1].displayName == "EnvBanned" && pane.banRows[1].envTag == "From environment" && pane.banRows[1].removeButton == nil, "lists pane: env-only ban is non-removable")
        check(pane.builtInBanSummary == "Browxai, System Settings, and Mac security dialogs are always blocked for safety.", "lists pane: single built-in ban summary line")

        // Search filter matches display name case-insensitively and never raw bundle ID.
        var searchInput = input
        searchInput.allowSearch = "not"
        searchInput.banSearch = "envb"
        let filtered = buildDesktopListsPane(searchInput, strings: .englishFallback)
        check(filtered.allowRows.map(\.displayName) == ["Notes"], "lists pane: allow search filters by display name")
        check(filtered.banRows.map(\.displayName) == ["EnvBanned"], "lists pane: ban search filters by display name")

        // Calm empty states when no entries exist.
        let emptyPane = buildDesktopListsPane(
            DesktopListsPaneInput(
                settingsFile: .absent, keychain: .missing, usage: nil,
                inheritedAllows: [], inheritedBans: [], appFacts: [:],
                liveChannelConnected: false),
            strings: .englishFallback)
        check(emptyPane.allowRows.isEmpty && !emptyPane.allowEmptyText.isEmpty, "lists pane: calm allow empty state")
        check(emptyPane.banRows.isEmpty && !emptyPane.banEmptyText.isEmpty, "lists pane: calm ban empty state")
        check(!emptyPane.revokeAllButton.enabled, "lists pane: Revoke all disabled when empty")
        check(emptyPane.liveNotice == "Saved. This change takes effect the next time Browxai starts.", "lists pane: disconnected channel shows live-later notice")

        // Seal broken banner states (.locked, .keyMissing, .tampered).
        var lockedInput = input
        lockedInput.keychain = .locked
        let lockedPane = buildDesktopListsPane(lockedInput, strings: .englishFallback)
        check(lockedPane.sealBanner?.state == .locked && lockedPane.removableFileAllowCount == 0, "lists pane: locked keychain shows seal banner and drops file allows")
        var missingKeyInput = input
        missingKeyInput.keychain = .missing
        let missingKeyPane = buildDesktopListsPane(missingKeyInput, strings: .englishFallback)
        check(missingKeyPane.sealBanner?.state == .keyMissing, "lists pane: missing key shows key-missing seal banner")
    }

    static func checkDesktopListsPickerFiltering() {
        let candidates: [InstalledAppCandidate] = [
            InstalledAppCandidate(bundleId: "com.apple.Notes", displayName: "Notes", bundlePath: "/System/Applications/Notes.app", signer: .apple),
            InstalledAppCandidate(bundleId: "com.example.Acme", displayName: "Acme", bundlePath: "/Applications/Acme.app", signer: .identifiedDeveloper(name: "Acme", teamID: "ABCDE12345")),
            InstalledAppCandidate(bundleId: "com.example.Unsigned", displayName: "Unsigned", bundlePath: "/Applications/Unsigned.app", signer: .unsigned),
            InstalledAppCandidate(bundleId: "com.apple.Terminal", displayName: "Terminal", bundlePath: "/System/Applications/Utilities/Terminal.app", signer: .apple),
            InstalledAppCandidate(bundleId: "com.apple.finder", displayName: "Finder", bundlePath: "/System/Library/CoreServices/Finder.app", signer: .apple),
            InstalledAppCandidate(bundleId: "com.kalebtec.browxai", displayName: "Browxai", bundlePath: "/Applications/Browxai.app", signer: .identifiedDeveloper(name: "Kalebtec", teamID: "FPXHC732KA")),
            InstalledAppCandidate(bundleId: "com.apple.systempreferences", displayName: "System Settings", bundlePath: "/System/Applications/System Settings.app", signer: .apple),
            InstalledAppCandidate(bundleId: "com.apple.SecurityAgent", displayName: "SecurityAgent", bundlePath: "/System/Library/CoreServices/SecurityAgent.app", signer: .apple),
        ]

        // Allow picker: refuses Browxai, System Settings, SecurityAgent, high-reach Terminal/Finder (until P8), unsigned, and already-listed Notes.
        let allowChoices = filterInstalledAppsForAllowPicker(
            candidates: candidates, existingFileAllows: ["com.apple.Notes"], allowHighReach: false)
        check(allowChoices.map(\.bundleId) == ["com.example.Acme"], "picker allow: excludes self, built-in bans, high-reach, unsigned, and duplicates")

        // Ban picker: refuses Browxai, built-in bans, and already-banned apps; allows unsigned and high-reach.
        let banChoices = filterInstalledAppsForBanPicker(
            candidates: candidates, existingFileBans: ["com.example.Acme"])
        check(
            banChoices.map(\.bundleId) == ["com.apple.Notes", "com.example.Unsigned", "com.apple.Terminal", "com.apple.finder"],
            "picker ban: excludes self, built-in bans, and duplicates; permits unsigned and high-reach")
    }

    static func checkDesktopListsMutationsAndAuth() {
        let fixedKey = Data(repeating: 0x55, count: desktopSealKeyBytes)
        let now = Date(timeIntervalSince1970: 1_796_724_120)
        let ts = formatDesktopTimestamp(now)
        let baseSettings = DaemonSettings(
            version: daemonSettingsVersionV2,
            desktopApp: "com.apple.Notes",
            axTreeApps: ["com.apple.Notes"],
            desktopAlwaysAllow: [
                DesktopAlwaysAllowEntry(id: "com.apple.Notes", added: ts, via: .prompt, teamId: "apple"),
            ],
            desktopPermaban: [
                DesktopPermabanEntry(id: "com.example.Bank", added: ts),
            ])
        guard case .success(let sealed) = sealDaemonSettings(baseSettings, key: fixedKey, generation: 1),
            case .success(let bytes) = encodeDaemonSettings(sealed)
        else {
            check(false, "lists mutations: fixture encodes")
            return
        }
        let kc: DesktopSealKeychainRead = .present(
            DesktopSealKeychainRecord(key: fixedKey, generation: 1, lastGoodPermaban: ["com.example.Bank"]))
        let input = DesktopListsPaneInput(
            settingsFile: .bytes(bytes), keychain: kc, usage: nil,
            inheritedAllows: ["com.apple.Notes"], inheritedBans: [],
            appFacts: [:], liveChannelConnected: true)

        // 1. Add to Permanent Allow: REQUIRES owner auth, captures teamId, refuses unsigned & high-reach.
        let acme = InstalledAppCandidate(
            bundleId: "com.example.Acme", displayName: "Acme", bundlePath: "/Applications/Acme.app",
            signer: .identifiedDeveloper(name: "Acme", teamID: "ABCDE12345"))
        if case .success(let prep) = prepareDesktopListsChange(.addAllow(acme), input: input, strings: .englishFallback, now: now) {
            check(prep.needsOwnerAuthentication && prep.authenticationReason == "always allow Acme", "mutation addAllow: requires owner auth")
            check(prep.authorizedAllowIds == ["com.example.Acme"], "mutation addAllow: authorizes exact bundleId")
            let added = prep.nextSettings.desktopAlwaysAllow?.last
            check(added?.via == .settings && added?.teamId == "ABCDE12345", "mutation addAllow: records via=settings and teamId")
        } else {
            check(false, "mutation addAllow: succeeds for signed normal app")
        }

        // Conflict: adding Bank (already permabanned) shows conflictNote and NEVER removes the ban!
        let bank = InstalledAppCandidate(
            bundleId: "com.example.Bank", displayName: "Bank", bundlePath: "/Applications/Bank.app",
            signer: .identifiedDeveloper(name: "Bank", teamID: "BBBBB11111"))
        if case .success(let prepConflict) = prepareDesktopListsChange(.addAllow(bank), input: input, strings: .englishFallback, now: now) {
            check(
                prepConflict.confirmation.paragraphs.contains { $0.contains("currently blocked") },
                "mutation addAllow conflict: shows conflict note")
            check(
                prepConflict.nextSettings.permabannedDesktopIds == ["com.example.Bank"],
                "mutation addAllow conflict: never silently removes ban")
        } else {
            check(false, "mutation addAllow conflict: prepares with conflict warning")
        }

        // Refuses unsigned, high-reach, and built-in ban for Permanent Allow.
        let unsignedApp = InstalledAppCandidate(
            bundleId: "com.example.Unsigned", displayName: "Unsigned", bundlePath: "/Applications/U.app", signer: .unsigned)
        let terminal = InstalledAppCandidate(
            bundleId: "com.apple.Terminal", displayName: "Terminal", bundlePath: "/System/Applications/Utilities/Terminal.app", signer: .apple)
        let sysSettings = InstalledAppCandidate(
            bundleId: "com.apple.systempreferences", displayName: "System Settings", bundlePath: "/System/Applications/System Settings.app", signer: .apple)
        check(prepareDesktopListsChange(.addAllow(unsignedApp), input: input, strings: .englishFallback) == .failure(.unsignedNotAllowed), "mutation addAllow: refuses unsigned")
        check(prepareDesktopListsChange(.addAllow(terminal), input: input, strings: .englishFallback) == .failure(.highReachNotAllowed), "mutation addAllow: refuses high-reach until P8")
        check(prepareDesktopListsChange(.addAllow(sysSettings), input: input, strings: .englishFallback) == .failure(.builtInBan), "mutation addAllow: refuses built-in ban")

        // 2. Remove from Permanent Allow: NO owner auth, notes envStillActive, prunes dependent desktopApp/axTreeApps.
        if case .success(let prepRem) = prepareDesktopListsChange(
            .removeAllow(bundleId: "com.apple.Notes", facts: DesktopAppFacts(displayName: "Notes", signer: .apple)),
            input: input, strings: .englishFallback, now: now)
        {
            check(!prepRem.needsOwnerAuthentication, "mutation removeAllow: requires NO owner auth")
            check(prepRem.nextSettings.desktopAlwaysAllow?.isEmpty == true, "mutation removeAllow: removes entry")
            check(prepRem.nextSettings.desktopApp == nil && prepRem.nextSettings.axTreeApps == nil, "mutation removeAllow: prunes dependent default and axTree")
            check(prepRem.confirmation.paragraphs.contains { $0.contains("also set by your environment") }, "mutation removeAllow: warns when env allow stays active")
        } else {
            check(false, "mutation removeAllow: succeeds")
        }

        // 3. Revoke all: NO owner auth, clears file entries only.
        if case .success(let prepRevoke) = prepareDesktopListsChange(.revokeAllAllows, input: input, strings: .englishFallback, now: now) {
            check(!prepRevoke.needsOwnerAuthentication, "mutation revokeAll: requires NO owner auth")
            check(prepRevoke.nextSettings.desktopAlwaysAllow == [], "mutation revokeAll: clears file allows")
            check(prepRevoke.nextSettings.permabannedDesktopIds == ["com.example.Bank"], "mutation revokeAll: preserves bans")
        } else {
            check(false, "mutation revokeAll: succeeds")
        }

        // 4. Add to Permaban: NO owner auth, notes overridesAllow when app is allowed, clears desktopApp if banned.
        let notesCand = InstalledAppCandidate(
            bundleId: "com.apple.Notes", displayName: "Notes", bundlePath: "/System/Applications/Notes.app", signer: .apple)
        if case .success(let prepBan) = prepareDesktopListsChange(.addBan(notesCand), input: input, strings: .englishFallback, now: now) {
            check(!prepBan.needsOwnerAuthentication, "mutation addBan: requires NO owner auth")
            check(prepBan.confirmation.paragraphs.contains { $0.contains("Always Allowed") }, "mutation addBan: shows overridesAllow conflict note")
            check(prepBan.nextSettings.desktopApp == nil, "mutation addBan: clears default app if newly banned")
            check(prepBan.nextSettings.allowedDesktopIds == ["com.apple.Notes"], "mutation addBan: keeps allow list entry (Permaban wins in R3)")
        } else {
            check(false, "mutation addBan: succeeds")
        }

        // 5. Remove from Permaban: REQUIRES owner auth!
        if case .success(let prepUnban) = prepareDesktopListsChange(
            .removeBan(bundleId: "com.example.Bank", facts: DesktopAppFacts(displayName: "Bank", signer: .apple)),
            input: input, strings: .englishFallback, now: now)
        {
            check(prepUnban.needsOwnerAuthentication && prepUnban.authenticationReason == "unblock Bank", "mutation removeBan: requires owner auth")
            check(prepUnban.nextSettings.desktopPermaban == [], "mutation removeBan: removes ban")
        } else {
            check(false, "mutation removeBan: succeeds")
        }

        // Gate check: cancelled / failed / unavailable auth MUST refuse and never proceed.
        let queue = DispatchQueue(label: "test.p7.auth")
        if case .success(let prepAdd) = prepareDesktopListsChange(.addAllow(acme), input: input, strings: .englishFallback, now: now) {
            for authOutcome in [OwnerAuthenticationResult.cancelled, .failed, .unavailable] {
                let auth = FakeApprovalAuthenticator(queue: queue)
                var gateResult: CapabilityChangeGateOutcome?
                runDesktopListsChangeGate(prepAdd, confirm: { _ in true }, authenticator: auth, strings: .englishFallback) {
                    gateResult = $0
                }
                check(auth.reasons == ["always allow Acme"], "gate (\(authOutcome)): calls authenticator with localized reason")
                auth.finish(authOutcome)
                if case .refused = gateResult {
                    check(true, "gate (\(authOutcome)): refuses without writing")
                } else {
                    check(false, "gate (\(authOutcome)): must refuse, got \(String(describing: gateResult))")
                }
            }
            // Authenticated succeeds.
            let authOk = FakeApprovalAuthenticator(queue: queue)
            var okResult: CapabilityChangeGateOutcome?
            runDesktopListsChangeGate(prepAdd, confirm: { _ in true }, authenticator: authOk, strings: .englishFallback) {
                okResult = $0
            }
            authOk.finish(.authenticated)
            check(okResult == .proceed(authenticated: true), "gate (authenticated): proceeds")
        }
    }

    static func checkDesktopListsIOAndLiveSync() {
        let fm = FileManager.default
        guard let basePath = makeTempHome("p7-lists-io") else {
            check(false, "lists IO: temp home")
            return
        }
        defer { try? fm.removeItem(atPath: basePath) }
        chmod(basePath, 0o700)
        try? fm.createDirectory(
            atPath: basePath + "/Library/Application Support",
            withIntermediateDirectories: true,
            attributes: [.posixPermissions: 0o700])

        let fixedKey = Data(repeating: 0x66, count: desktopSealKeyBytes)
        let now = Date(timeIntervalSince1970: 1_796_724_120)
        let kc = InMemoryDesktopSealKeychainStore(.missing)
        let fakeFacts = FakeDesktopAppFactsProvider()
        fakeFacts.factsByBundleID["com.example.Acme"] = DesktopAppFacts(
            displayName: "Acme", signer: .identifiedDeveloper(name: "Acme", teamID: "ABCDE12345"),
            bundlePath: "/Applications/Acme.app")

        // Step 1: Add Acme to Permanent Allow -> writes sealed file with teamId + pushes live desktop-lists with alwaysAllowTeams!
        let input0 = readDesktopListsPaneInput(
            environment: [:], keychain: kc, facts: fakeFacts, liveChannelConnected: true, home: basePath)
        let acme = InstalledAppCandidate(
            bundleId: "com.example.Acme", displayName: "Acme", bundlePath: "/Applications/Acme.app",
            signer: .identifiedDeveloper(name: "Acme", teamID: "ABCDE12345"))
        guard case .success(let prepAdd) = prepareDesktopListsChange(.addAllow(acme), input: input0, strings: .englishFallback, now: now) else {
            check(false, "lists IO: prepare addAllow")
            return
        }
        var pushed: [OperatorDesktopLists] = []
        let outcome1 = performDesktopListsWrite(
            prepAdd, keychain: kc, home: basePath, now: now, generateKey: { fixedKey },
            sendLiveLists: { lists in pushed.append(lists); return true })
        check(outcome1 == .saved(liveSynced: true), "lists IO: addAllow writes and syncs live")
        check(
            pushed.last == OperatorDesktopLists(
                alwaysAllow: ["com.example.Acme"],
                permaban: [],
                alwaysAllowTeams: ["com.example.Acme": "ABCDE12345"]),
            "lists IO: live desktop-lists carries verified alwaysAllowTeams")

        // Step 2: Add Bank to Permaban while channel is down -> liveSynced == false!
        let input1 = readDesktopListsPaneInput(
            environment: [:], keychain: kc, facts: fakeFacts, liveChannelConnected: false, home: basePath)
        let bank = InstalledAppCandidate(
            bundleId: "com.example.Bank", displayName: "Bank", bundlePath: "/Applications/Bank.app",
            signer: .unsigned)
        guard case .success(let prepBan) = prepareDesktopListsChange(.addBan(bank), input: input1, strings: .englishFallback, now: now) else {
            check(false, "lists IO: prepare addBan")
            return
        }
        let outcome2 = performDesktopListsWrite(
            prepBan, keychain: kc, home: basePath, now: now, generateKey: { fixedKey },
            sendLiveLists: { _ in false })
        check(outcome2 == .saved(liveSynced: false), "lists IO: reports liveSynced=false when channel down")
        check(kc.read().mirroredPermaban == ["com.example.Bank"], "lists IO: ban mirrored in keychain")

        // Step 3: Remove Bank from Permaban -> updates file, updates keychain mirror, pushes live desktop-lists!
        let input2 = readDesktopListsPaneInput(
            environment: [:], keychain: kc, facts: fakeFacts, liveChannelConnected: true, home: basePath)
        guard case .success(let prepUnban) = prepareDesktopListsChange(
            .removeBan(bundleId: "com.example.Bank", facts: nil), input: input2, strings: .englishFallback, now: now)
        else {
            check(false, "lists IO: prepare removeBan")
            return
        }
        let outcome3 = performDesktopListsWrite(
            prepUnban, keychain: kc, home: basePath, now: now, generateKey: { fixedKey },
            sendLiveLists: { lists in pushed.append(lists); return true })
        check(outcome3 == .saved(liveSynced: true), "lists IO: removeBan writes and syncs live")
        check(kc.read().mirroredPermaban.isEmpty, "lists IO: removeBan syncs keychain ban mirror")
        check(pushed.last?.permaban.isEmpty == true, "lists IO: live desktop-lists drops removed ban")

        // Step 4: Revoke all -> clears file allows while leaving env allows untouched!
        let input3 = readDesktopListsPaneInput(
            environment: [desktopAppsEnvKey: "com.example.EnvOnly"], keychain: kc, facts: fakeFacts,
            liveChannelConnected: true, home: basePath)
        guard case .success(let prepRevoke) = prepareDesktopListsChange(.revokeAllAllows, input: input3, strings: .englishFallback, now: now) else {
            check(false, "lists IO: prepare revokeAll")
            return
        }
        let outcome4 = performDesktopListsWrite(
            prepRevoke, keychain: kc, home: basePath, now: now, generateKey: { fixedKey },
            sendLiveLists: { lists in pushed.append(lists); return true })
        check(outcome4 == .saved(liveSynced: true), "lists IO: revokeAll writes and syncs live")
        check(
            pushed.last == OperatorDesktopLists(alwaysAllow: [], permaban: [], alwaysAllowTeams: [:]),
            "lists IO: revokeAll pushes empty file allows and empty teams")
    }
}
