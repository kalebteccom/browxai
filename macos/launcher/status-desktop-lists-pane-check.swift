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
        checkDesktopListsArcNoPromptEntry()
        checkDesktopListsNaming()
        checkDesktopListsDefaultApp()
        checkDesktopListsAxTreeSwitch()
    }

    /// "Make default": which rows offer it, what the sheet says, and that the sealed file keeps it.
    static func checkDesktopListsDefaultApp() {
        let fm = FileManager.default
        guard let home = makeTempHome("lists-default") else {
            check(false, "default app: temp home")
            return
        }
        defer { try? fm.removeItem(atPath: home) }
        chmod(home, 0o700)
        try? fm.createDirectory(
            atPath: home + "/Library/Application Support/Browxai", withIntermediateDirectories: true,
            attributes: [.posixPermissions: 0o700])
        let key = Data(repeating: 0x44, count: desktopSealKeyBytes)
        let now = Date(timeIntervalSince1970: 1_796_724_120)
        let ts = formatDesktopTimestamp(now)
        func entry(_ id: String) -> DesktopAlwaysAllowEntry {
            DesktopAlwaysAllowEntry(id: id, added: ts, via: .settings, teamId: "ABCDE12345")
        }
        func settings(_ ids: [String], app: String?, bans: [String] = []) -> DaemonSettings {
            DaemonSettings(
                version: daemonSettingsVersionV2, desktopApp: app, desktopAlwaysAllow: ids.map(entry),
                desktopPermaban: bans.map { DesktopPermabanEntry(id: $0, added: ts) })
        }
        let a = "com.example.A", b = "com.example.B", c = "com.example.C"
        let kc = InMemoryDesktopSealKeychainStore(
            .present(DesktopSealKeychainRecord(key: key, generation: 1, lastGoodPermaban: [])))
        func bytes(_ value: DaemonSettings) -> Data? {
            guard case .success(let sealed) = sealDaemonSettings(value, key: key, generation: 1),
                case .success(let data) = encodeDaemonSettings(sealed)
            else { return nil }
            return data
        }
        func input(_ value: DaemonSettings, env: [String] = []) -> DesktopListsPaneInput {
            DesktopListsPaneInput(
                settingsFile: bytes(value).map { .bytes($0) } ?? .absent, keychain: kc.read(), usage: nil,
                inheritedAllows: env, inheritedBans: [],
                appFacts: [b.lowercased(): DesktopAppFacts(displayName: "Bee", signer: .apple)],
                liveChannelConnected: true)
        }

        let two = input(settings([a, b], app: a))
        let rows = buildDesktopListsPane(two, strings: .englishFallback).allowRows
        check(rows.map(\.defaultTag) == ["Default", nil], "default app: only the default row has the tag")
        check(
            rows.map(\.makeDefaultButton) == [nil, CompanionButton(
                title: "Make default", action: .capabilitySetting(.makeDefaultDesktopApp(b)), enabled: true)],
            "default app: only another app offers Make default")
        let single = buildDesktopListsPane(input(settings([a], app: a)), strings: .englishFallback).allowRows
        check(single.allSatisfy { $0.defaultTag == nil && $0.makeDefaultButton == nil }, "default app: nothing to choose with one app")
        let mixed = buildDesktopListsPane(input(settings([a, b], app: nil, bans: [b]), env: [c]), strings: .englishFallback).allowRows
        check(
            mixed.filter { $0.makeDefaultButton != nil }.map(\.bundleId) == [a],
            "default app: a blocked app and an environment entry don't offer it")
        var busy = two
        busy.busy = true
        check(
            buildDesktopListsPane(busy, strings: .englishFallback).allowRows[1].makeDefaultButton?.enabled == false,
            "default app: disabled while a change runs")

        func prepare(_ id: String, restarts: Bool = true) -> Result<PreparedDesktopListsChange, DesktopListsChangeRefusal> {
            prepareDesktopListsChange(
                .makeDefault(bundleId: id, facts: two.appFacts[id.lowercased()], restartsService: restarts),
                input: two, strings: .englishFallback, now: now)
        }
        check(prepare(a) == .failure(.duplicate), "default app: already the default")
        check(prepare(c) == .failure(.notListed), "default app: not on the list")
        guard case .success(let change) = prepare("COM.EXAMPLE.b"), case .success(let later) = prepare(b, restarts: false) else {
            check(false, "default app: prepares")
            return
        }
        check(
            change.confirmation == CapabilityConfirmation(
                title: "Make Bee the default?",
                paragraphs: [
                    "When an agent names no app, Browxai opens Bee.",
                    "Browxai saves this and restarts its service, which closes everything agents have open.",
                ], confirmLabel: "Make default and restart", cancelLabel: "Cancel"),
            "default app: the sheet names the app and the restart")
        check(
            !later.restartsService && later.confirmation.confirmLabel == "Make default"
                && later.confirmation.paragraphs.last == "Saved changes apply the next time the Browxai service starts.",
            "default app: a stopped service applies it at its next start")
        check(
            change.nextSettings.desktopApp == b && change.authorizedDesktopApp == b && !change.needsOwnerAuthentication,
            "default app: uses the listed spelling and needs no owner authentication")

        guard let data = bytes(settings([a, b], app: a)) else {
            check(false, "default app: fixture encodes")
            return
        }
        fm.createFile(atPath: daemonSettingsPath(home: home), contents: data, attributes: [.posixPermissions: 0o600])
        let outcome = performDesktopListsWrite(
            change, authProof: nil, facts: FakeDesktopAppFactsProvider(), strings: .englishFallback, keychain: kc,
            home: home, now: now, generateKey: { key }, sendLiveLists: { _ in true })
        check(outcome == .saved(liveSynced: true), "default app: saved, got \(outcome)")
        if case .valid(let written) = readDaemonSettings(home: home) {
            check(written.desktopApp == b && written.allowedDesktopIds == [a, b], "default app: the file holds the new default and both apps")
            check(
                verifyDesktopListsSeal(settings: written, keychain: kc.read()) == .verified,
                "default app: the seal still verifies")
        } else {
            check(false, "default app: the written file reads back")
        }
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
        check(pane.allowRows[1].displayName == "Bank" && pane.allowRows[1].isConflicted && pane.allowRows[1].conflictTag == "Always blocked", "lists pane: conflict tag shown when app on both lists")
        check(pane.allowRows[1].lastUsedText == "Not used yet", "lists pane: unused app shows Not used yet")
        check(pane.searchPlaceholder == "Search" && pane.searchNoMatchesText == "No matching apps.", "lists pane: localized search strings")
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
            InstalledAppCandidate(bundleId: "com.mitchellh.ghostty", displayName: "Ghostty", bundlePath: "/Applications/Ghostty.app", signer: .identifiedDeveloper(name: "Ghostty", teamID: "GGGG111111")),
            InstalledAppCandidate(bundleId: "com.microsoft.VSCode", displayName: "VS Code", bundlePath: "/Applications/Visual Studio Code.app", signer: .identifiedDeveloper(name: "Microsoft", teamID: "UBF8T346G9")),
            InstalledAppCandidate(
                bundleId: "com.example.UnlistedIDE", displayName: "UnlistedIDE", bundlePath: "/Applications/UnlistedIDE.app",
                signer: .identifiedDeveloper(name: "DevCo", teamID: "DDDD111111"),
                appCategoryType: "public.app-category.developer-tools"),
            InstalledAppCandidate(
                bundleId: "com.example.CalcUtil", displayName: "CalcUtil", bundlePath: "/Applications/CalcUtil.app",
                signer: .identifiedDeveloper(name: "UtilCo", teamID: "UUUU111111"),
                appCategoryType: "public.app-category.utilities"),
        ]

        // Allow picker: refuses Browxai, System Settings, SecurityAgent, high-reach (Terminal/Finder/Ghostty/VSCode + structural developer-tools),
        // unsigned, and bound duplicates; ALLOWS non-high-reach utilities and re-binding migrated unbound Notes!
        let allowChoices = filterInstalledAppsForAllowPicker(
            candidates: candidates, existingFileAllows: ["com.apple.Notes"], allowHighReach: false)
        check(
            allowChoices.map(\.bundleId) == ["com.example.Acme", "com.example.CalcUtil"],
            "picker allow: excludes self, built-in bans, high-reach table & developer-tools category, unsigned, and bound duplicates; allows utilities")

        let rebindChoices = filterInstalledAppsForAllowPicker(
            candidates: candidates, existingFileAllows: ["com.apple.Notes"], unboundFileAllows: ["com.apple.Notes"], allowHighReach: false)
        check(
            rebindChoices.map(\.bundleId) == ["com.apple.Notes", "com.example.Acme", "com.example.CalcUtil"],
            "picker allow: permits re-binding migrated unbound entry")

        // P8 default (`allowHighReach: true`): includes signed table-listed high-reach apps
        // while STILL excluding Browxai self, System Settings, SecurityAgent, structural-only
        // developer-tools IDEs, unsigned apps, and bound duplicates!
        let p8AllowChoices = filterInstalledAppsForAllowPicker(
            candidates: candidates, existingFileAllows: ["com.apple.Notes"])
        check(
            p8AllowChoices.map(\.bundleId) == [
                "com.example.Acme", "com.apple.Terminal", "com.apple.finder",
                "com.mitchellh.ghostty", "com.microsoft.VSCode", "com.example.CalcUtil",
            ],
            "picker allow P8: includes signed table-listed high-reach apps, still excludes self, built-in bans, structural-only developer-tools, unsigned, and bound duplicates")
        let termLabel = desktopPickerItemTitle(candidates[3], strings: .englishFallback)
        check(
            termLabel == "Terminal (a terminal, Made by Apple.)" && !termLabel.contains("com.apple.Terminal"),
            "picker allow P8: high-reach picker title names risk class and signer without bundle ID")

        // Ban picker: refuses Browxai, built-in bans, and already-banned apps; allows unsigned and high-reach.
        let banChoices = filterInstalledAppsForBanPicker(
            candidates: candidates, existingFileBans: ["com.example.Acme"])
        check(
            banChoices.map(\.bundleId) == [
                "com.apple.Notes", "com.example.Unsigned", "com.apple.Terminal", "com.apple.finder",
                "com.mitchellh.ghostty", "com.microsoft.VSCode", "com.example.UnlistedIDE", "com.example.CalcUtil",
            ],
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
            check(prep.needsOwnerAuthentication && prep.authenticationReason == "stop asking for Acme", "mutation addAllow: requires owner auth")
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
                prepConflict.confirmation.paragraphs.contains { $0.contains("is blocked, so it stays blocked") },
                "mutation addAllow conflict: shows conflict note")
            check(
                prepConflict.nextSettings.permabannedDesktopIds == ["com.example.Bank"],
                "mutation addAllow conflict: never silently removes ban")
        } else {
            check(false, "mutation addAllow conflict: prepares with conflict warning")
        }

        // Refuses unsigned, high-reach (table + structural developer-tools), and built-in ban for Permanent Allow.
        let unsignedApp = InstalledAppCandidate(
            bundleId: "com.example.Unsigned", displayName: "Unsigned", bundlePath: "/Applications/U.app", signer: .unsigned)
        let terminal = InstalledAppCandidate(
            bundleId: "com.apple.Terminal", displayName: "Terminal", bundlePath: "/System/Applications/Utilities/Terminal.app", signer: .apple)
        let unlistedIDE = InstalledAppCandidate(
            bundleId: "com.example.UnlistedIDE", displayName: "UnlistedIDE", bundlePath: "/Applications/UnlistedIDE.app",
            signer: .identifiedDeveloper(name: "Dev", teamID: "DDDD111111"),
            appCategoryType: "public.app-category.developer-tools")
        let sysSettings = InstalledAppCandidate(
            bundleId: "com.apple.systempreferences", displayName: "System Settings", bundlePath: "/System/Applications/System Settings.app", signer: .apple)
        check(prepareDesktopListsChange(.addAllow(unsignedApp), input: input, strings: .englishFallback) == .failure(.unsignedNotAllowed), "mutation addAllow: refuses unsigned")
        check(prepareDesktopListsChange(.addAllow(sysSettings), input: input, strings: .englishFallback) == .failure(.builtInBan), "mutation addAllow: refuses built-in ban")
        // Pre-P8 explicit disable still refuses high-reach apps.
        var preP8Input = input
        preP8Input.allowHighReach = false
        check(prepareDesktopListsChange(.addAllow(terminal), input: preP8Input, strings: .englishFallback) == .failure(.highReachNotAllowed), "mutation addAllow: refuses high-reach when allowHighReach=false")
        check(prepareDesktopListsChange(.addAllow(unlistedIDE), input: preP8Input, strings: .englishFallback) == .failure(.highReachNotAllowed), "mutation addAllow: refuses structural developer-tools when allowHighReach=false")
        // P8 default (`allowHighReach == true`): allows signed table-listed high-reach apps with warning sheet + owner auth + teamId binding,
        // while STILL refusing structural-only developer-tools apps (`UnlistedIDE`)!
        if case .success(let prepTerm) = prepareDesktopListsChange(.addAllow(terminal), input: input, strings: .englishFallback, now: now) {
            check(
                prepTerm.needsOwnerAuthentication && prepTerm.warns && prepTerm.allowHighReach
                    && prepTerm.authenticationReason == "stop asking for Terminal"
                    && prepTerm.confirmation.paragraphs.first == "Terminal is a terminal. Agents will open it with no prompt."
                    && prepTerm.nextSettings.desktopAlwaysAllow?.last == DesktopAlwaysAllowEntry(id: "com.apple.Terminal", added: ts, via: .settings, teamId: "apple"),
                "mutation addAllow P8: prepares signed table-listed Terminal with warning, owner auth, and verified teamId")
        } else {
            check(false, "mutation addAllow P8: succeeds for signed table-listed Terminal")
        }
        let vsCode = InstalledAppCandidate(
            bundleId: "com.microsoft.VSCode", displayName: "Visual Studio Code",
            bundlePath: "/Applications/Visual Studio Code.app",
            signer: .identifiedDeveloper(name: "Microsoft", teamID: "UBF8T346G9"),
            appCategoryType: "public.app-category.developer-tools")
        if case .success(let prepVSCode) = prepareDesktopListsChange(.addAllow(vsCode), input: input, strings: .englishFallback, now: now) {
            check(
                prepVSCode.needsOwnerAuthentication && prepVSCode.warns && prepVSCode.allowHighReach
                    && prepVSCode.confirmation.paragraphs.first?.contains("an automation app") == true
                    && prepVSCode.nextSettings.desktopAlwaysAllow?.last?.teamId == "UBF8T346G9",
                "mutation addAllow P8: prepares signed table-listed VS Code (even with developer-tools UTI) with warning and teamId")
        } else {
            check(false, "mutation addAllow P8: succeeds for signed table-listed VS Code")
        }
        check(
            prepareDesktopListsChange(.addAllow(unlistedIDE), input: input, strings: .englishFallback, now: now) == .failure(.highReachNotAllowed),
            "mutation addAllow P8: refuses structural-only developer-tools IDE")

        // Re-binding a migrated (unbound, teamId == nil) entry succeeds with owner auth and binds verified teamId!
        let migratedSettings = DaemonSettings(
            version: daemonSettingsVersionV2,
            desktopAlwaysAllow: [DesktopAlwaysAllowEntry(id: "com.example.Legacy", added: ts, via: .migrated, teamId: nil)])
        if case .success(let sealedMig) = sealDaemonSettings(migratedSettings, key: fixedKey, generation: 1),
            case .success(let migBytes) = encodeDaemonSettings(sealedMig)
        {
            let migInput = DesktopListsPaneInput(
                settingsFile: .bytes(migBytes),
                keychain: .present(DesktopSealKeychainRecord(key: fixedKey, generation: 1, lastGoodPermaban: [])),
                usage: nil, inheritedAllows: [], inheritedBans: [], appFacts: [:], liveChannelConnected: true)
            let migPane = buildDesktopListsPane(migInput, strings: .englishFallback)
            check(migPane.allowRows.first?.needsVerifyTag == "Asks until verified", "lists pane: migrated unbound entry shows Asks until verified")
            let legacyCand = InstalledAppCandidate(
                bundleId: "com.example.Legacy", displayName: "Legacy", bundlePath: "/Applications/Legacy.app",
                signer: .identifiedDeveloper(name: "Legacy Co", teamID: "LLLLL12345"))
            if case .success(let prepRebind) = prepareDesktopListsChange(.addAllow(legacyCand), input: migInput, strings: .englishFallback, now: now) {
                check(
                    prepRebind.needsOwnerAuthentication
                        && prepRebind.authorizedAllowIds == ["com.example.Legacy"]
                        && prepRebind.nextSettings.desktopAlwaysAllow?.count == 1
                        && prepRebind.nextSettings.desktopAlwaysAllow?.first?.teamId == "LLLLL12345"
                        && prepRebind.nextSettings.desktopAlwaysAllow?.first?.via == .settings,
                    "mutation addAllow rebind: upgrades migrated unbound entry in place with verified teamId")
            } else {
                check(false, "mutation addAllow rebind: succeeds for migrated unbound entry")
            }
        }

        // 2. Remove from Permanent Allow: NO owner auth, notes envStillActive, prunes dependent desktopApp/axTreeApps.
        if case .success(let prepRem) = prepareDesktopListsChange(
            .removeAllow(bundleId: "com.apple.Notes", facts: DesktopAppFacts(displayName: "Notes", signer: .apple), restartsService: false),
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
        if case .success(let prepRevoke) = prepareDesktopListsChange(.revokeAllAllows(restartsService: false), input: input, strings: .englishFallback, now: now) {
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
            check(prepBan.confirmation.paragraphs.contains { $0.contains("opens without asking") }, "mutation addBan: shows overridesAllow conflict note")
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
                var gateResult: DesktopListsChangeGateOutcome?
                runDesktopListsChangeGate(prepAdd, confirm: { _ in true }, authenticator: auth, strings: .englishFallback) {
                    gateResult = $0
                }
                check(auth.reasons == ["stop asking for Acme"], "gate (\(authOutcome)): calls authenticator with localized reason")
                auth.finish(authOutcome)
                if case .refused = gateResult {
                    check(true, "gate (\(authOutcome)): refuses without writing")
                } else {
                    check(false, "gate (\(authOutcome)): must refuse, got \(String(describing: gateResult))")
                }
            }
            // Authenticated succeeds with non-nil OwnerAuthProof.
            let authOk = FakeApprovalAuthenticator(queue: queue)
            var okResult: DesktopListsChangeGateOutcome?
            runDesktopListsChangeGate(prepAdd, confirm: { _ in true }, authenticator: authOk, strings: .englishFallback) {
                okResult = $0
            }
            authOk.finish(.authenticated)
            if case .proceed(let proof) = okResult, proof != nil {
                check(true, "gate (authenticated): mints non-forgeable OwnerAuthProof")
            } else {
                check(false, "gate (authenticated): must return non-nil OwnerAuthProof")
            }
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
        let queue = DispatchQueue(label: "test.p7.io.auth")

        func mintProof(_ prep: PreparedDesktopListsChange) -> OwnerAuthProof? {
            let auth = FakeApprovalAuthenticator(queue: queue)
            var out: DesktopListsChangeGateOutcome?
            runDesktopListsChangeGate(prep, confirm: { _ in true }, authenticator: auth, strings: .englishFallback) {
                out = $0
            }
            if prep.needsOwnerAuthentication { auth.finish(.authenticated) }
            if case .proceed(let proof) = out { return proof }
            return nil
        }

        // Step 1: Add Acme to Permanent Allow.
        let input0 = readDesktopListsPaneInput(
            environment: [:], keychain: kc, facts: fakeFacts, liveChannelConnected: true, home: basePath)
        let acme = InstalledAppCandidate(
            bundleId: "com.example.Acme", displayName: "Acme", bundlePath: "/Applications/Acme.app",
            signer: .identifiedDeveloper(name: "Acme", teamID: "ABCDE12345"))
        guard case .success(let prepAdd) = prepareDesktopListsChange(.addAllow(acme), input: input0, strings: .englishFallback, now: now) else {
            check(false, "lists IO: prepare addAllow")
            return
        }
        // 1a. Missing OwnerAuthProof MUST fail closed without touching disk or keychain!
        let missingProofOutcome = performDesktopListsWrite(
            prepAdd, authProof: nil, facts: fakeFacts, strings: .englishFallback,
            keychain: kc, home: basePath, now: now, generateKey: { fixedKey },
            sendLiveLists: { _ in true })
        check(
            missingProofOutcome == .refused("Verification is required before saving this change.")
                && readDaemonSettings(home: basePath) == .absent
                && kc.writes.isEmpty,
            "lists IO: widening addAllow without OwnerAuthProof fails closed and writes nothing")

        // 1b. Write-time TOCTOU bundle swap (swapped to unsigned or wrong team or developer-tools) MUST fail closed!
        fakeFacts.factsByBundleID["com.example.Acme"] = DesktopAppFacts(
            displayName: "Acme", signer: .unsigned, bundlePath: "/Applications/Acme.app")
        let toctouUnsigned = performDesktopListsWrite(
            prepAdd, authProof: mintProof(prepAdd), facts: fakeFacts, strings: .englishFallback,
            keychain: kc, home: basePath, now: now, generateKey: { fixedKey },
            sendLiveLists: { _ in true })
        check(
            toctouUnsigned == .refused("Could not verify Acme's app signature. Nothing was saved.")
                && readDaemonSettings(home: basePath) == .absent,
            "lists IO: write-time TOCTOU unsigned bundle swap fails closed")

        fakeFacts.factsByBundleID["com.example.Acme"] = DesktopAppFacts(
            displayName: "Acme", signer: .identifiedDeveloper(name: "Acme", teamID: "ABCDE12345"),
            bundlePath: "/Applications/Acme.app", appCategoryType: "public.app-category.developer-tools")
        let toctouDevTools = performDesktopListsWrite(
            prepAdd, authProof: mintProof(prepAdd), facts: fakeFacts, strings: .englishFallback,
            keychain: kc, home: basePath, now: now, generateKey: { fixedKey },
            sendLiveLists: { _ in true })
        check(
            toctouDevTools == .refused("Could not verify Acme's app signature. Nothing was saved.")
                && readDaemonSettings(home: basePath) == .absent,
            "lists IO: write-time TOCTOU developer-tools category fails closed")

        // 1c. Proof minted for a DIFFERENT change (digest mismatch) MUST fail closed!
        let otherApp = InstalledAppCandidate(
            bundleId: "com.example.Other", displayName: "Other", bundlePath: "/Applications/Other.app",
            signer: .identifiedDeveloper(name: "Other", teamID: "ZZZZZ99999"))
        if case .success(let prepOther) = prepareDesktopListsChange(.addAllow(otherApp), input: input0, strings: .englishFallback, now: now) {
            let wrongDigestProof = mintProof(prepOther)
            fakeFacts.factsByBundleID["com.example.Acme"] = DesktopAppFacts(
                displayName: "Acme", signer: .identifiedDeveloper(name: "Acme", teamID: "ABCDE12345"),
                bundlePath: "/Applications/Acme.app")
            let mismatched = performDesktopListsWrite(
                prepAdd, authProof: wrongDigestProof, facts: fakeFacts, strings: .englishFallback,
                keychain: kc, home: basePath, now: now, generateKey: { fixedKey },
                sendLiveLists: { _ in true })
            check(
                mismatched == .refused("Verification is required before saving this change.")
                    && readDaemonSettings(home: basePath) == .absent,
                "lists IO: OwnerAuthProof bound to another change digest fails closed")
        }

        // Restore valid signed normal Acme facts -> succeeds with fresh proof, and REPLAYING the consumed proof fails closed!
        fakeFacts.factsByBundleID["com.example.Acme"] = DesktopAppFacts(
            displayName: "Acme", signer: .identifiedDeveloper(name: "Acme", teamID: "ABCDE12345"),
            bundlePath: "/Applications/Acme.app")
        let singleUseProof = mintProof(prepAdd)
        var pushed: [OperatorDesktopLists] = []
        let outcome1 = performDesktopListsWrite(
            prepAdd, authProof: singleUseProof, facts: fakeFacts, strings: .englishFallback,
            keychain: kc, home: basePath, now: now, generateKey: { fixedKey },
            sendLiveLists: { lists in pushed.append(lists); return true })
        check(outcome1 == .saved(liveSynced: true), "lists IO: addAllow writes and syncs live")
        check(singleUseProof?.isConsumed == true, "lists IO: OwnerAuthProof marked consumed after use")
        let replayOutcome = performDesktopListsWrite(
            prepAdd, authProof: singleUseProof, facts: fakeFacts, strings: .englishFallback,
            keychain: kc, home: basePath, now: now, generateKey: { fixedKey },
            sendLiveLists: { _ in true })
        check(
            replayOutcome == .refused("Verification is required before saving this change."),
            "lists IO: replaying a consumed OwnerAuthProof fails closed")
        check(
            pushed.last == OperatorDesktopLists(
                alwaysAllow: ["com.example.Acme"],
                permaban: [],
                alwaysAllowTeams: ["com.example.Acme": "ABCDE12345"]),
            "lists IO: live desktop-lists carries verified alwaysAllowTeams")

        // Step 2: Add Bank to Permaban (narrowing -> authProof: nil allowed) while channel is down -> liveSynced == false!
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
            prepBan, authProof: nil, facts: fakeFacts, strings: .englishFallback,
            keychain: kc, home: basePath, now: now, generateKey: { fixedKey },
            sendLiveLists: { _ in false })
        check(outcome2 == .saved(liveSynced: false), "lists IO: reports liveSynced=false when channel down")
        check(kc.read().mirroredPermaban == ["com.example.Bank"], "lists IO: ban mirrored in keychain")

        // Step 2b: a refused ban write still sends the ban to the running service, and says
        // so when it cannot.
        let inputMail = readDesktopListsPaneInput(
            environment: [:], keychain: kc, facts: fakeFacts, liveChannelConnected: true, home: basePath)
        let mail = InstalledAppCandidate(
            bundleId: "com.example.Mail", displayName: "Mail", bundlePath: "/Applications/Mail.app",
            signer: .unsigned)
        if case .success(let prepMail) = prepareDesktopListsChange(.addBan(mail), input: inputMail, strings: .englishFallback, now: now) {
            let supportDir = (daemonSettingsPath(home: basePath) as NSString).deletingLastPathComponent
            let notLive = AppStrings.englishFallback.text("settings.desktopApps.blockNotLive")
            for live in [true, false] {
                var sent: [OperatorDesktopLists] = []
                chmod(supportDir, 0o500)
                let refused = performDesktopListsWrite(
                    prepMail, authProof: nil, facts: fakeFacts, strings: .englishFallback,
                    keychain: kc, home: basePath, now: now, generateKey: { fixedKey },
                    sendLiveLists: { lists in sent.append(lists); return live })
                chmod(supportDir, 0o700)
                check(sent.last?.permaban.contains("com.example.Mail") == true, "lists IO: refused ban write sends the ban")
                if case .refused(let why) = refused {
                    check(why.contains(notLive) == !live, "lists IO: refused ban message matches the live send, live \(live)")
                } else {
                    check(false, "lists IO: ban write into a read-only folder is refused")
                }
            }
        } else {
            check(false, "lists IO: prepare second addBan")
        }

        // Step 3: Remove Bank from Permaban (widening -> requires OwnerAuthProof!).
        let input2 = readDesktopListsPaneInput(
            environment: [:], keychain: kc, facts: fakeFacts, liveChannelConnected: true, home: basePath)
        guard case .success(let prepUnban) = prepareDesktopListsChange(
            .removeBan(bundleId: "com.example.Bank", facts: nil), input: input2, strings: .englishFallback, now: now)
        else {
            check(false, "lists IO: prepare removeBan")
            return
        }
        // The refused Mail ban above stays in the keychain mirror until the next save that
        // succeeds, so both bans are mirrored here.
        let keychainBeforeUnban = kc.read()
        let fileBeforeUnban = readCapabilityFile(path: daemonSettingsPath(home: basePath), home: basePath)
        check(
            keychainBeforeUnban.mirroredPermaban == ["com.example.Bank", "com.example.Mail"],
            "lists IO: refused ban stays mirrored next to the saved one")
        var unbanNoProofSends = 0
        let unbanNoProof = performDesktopListsWrite(
            prepUnban, authProof: nil, facts: fakeFacts, strings: .englishFallback,
            keychain: kc, home: basePath, now: now, generateKey: { fixedKey },
            sendLiveLists: { _ in unbanNoProofSends += 1; return true })
        check(
            unbanNoProof == .refused("Verification is required before saving this change.")
                && kc.read() == keychainBeforeUnban
                && readCapabilityFile(path: daemonSettingsPath(home: basePath), home: basePath) == fileBeforeUnban
                && unbanNoProofSends == 0,
            "lists IO: removeBan without OwnerAuthProof fails closed")
        let outcome3 = performDesktopListsWrite(
            prepUnban, authProof: mintProof(prepUnban), facts: fakeFacts, strings: .englishFallback,
            keychain: kc, home: basePath, now: now, generateKey: { fixedKey },
            sendLiveLists: { lists in pushed.append(lists); return true })
        check(outcome3 == .saved(liveSynced: true), "lists IO: removeBan writes and syncs live")
        check(kc.read().mirroredPermaban.isEmpty, "lists IO: removeBan syncs keychain ban mirror")
        check(pushed.last?.permaban.isEmpty == true, "lists IO: live desktop-lists drops removed ban")

        // Step 4: Revoke all (narrowing -> authProof: nil allowed) clears file allows while leaving env allows untouched!
        let input3 = readDesktopListsPaneInput(
            environment: [desktopAppsEnvKey: "com.example.EnvOnly"], keychain: kc, facts: fakeFacts,
            liveChannelConnected: true, home: basePath)
        guard case .success(let prepRevoke) = prepareDesktopListsChange(.revokeAllAllows(restartsService: false), input: input3, strings: .englishFallback, now: now) else {
            check(false, "lists IO: prepare revokeAll")
            return
        }
        let outcome4 = performDesktopListsWrite(
            prepRevoke, authProof: nil, facts: fakeFacts, strings: .englishFallback,
            keychain: kc, home: basePath, now: now, generateKey: { fixedKey },
            sendLiveLists: { lists in pushed.append(lists); return true })
        check(outcome4 == .saved(liveSynced: true), "lists IO: revokeAll writes and syncs live")
        check(
            pushed.last == OperatorDesktopLists(alwaysAllow: [], permaban: [], alwaysAllowTeams: [:]),
            "lists IO: revokeAll pushes empty file allows and empty teams")
    }

    /// A high-reach app (Arc, a browser) goes onto the no-prompt list from Settings:
    /// picker offers it, the sheet says the plain risk, one owner authentication bound
    /// to this exact change signs it, the entry records via settings with the signer
    /// team, and the live frame carries it. Replays and TOCTOU swaps still fail closed.
    static func checkDesktopListsArcNoPromptEntry() {
        let fm = FileManager.default
        guard let basePath = makeTempHome("p7-lists-arc") else {
            check(false, "arc: temp home")
            return
        }
        defer { try? fm.removeItem(atPath: basePath) }
        chmod(basePath, 0o700)
        try? fm.createDirectory(
            atPath: basePath + "/Library/Application Support",
            withIntermediateDirectories: true,
            attributes: [.posixPermissions: 0o700])

        let arcId = "company.thebrowser.Browser"
        let arcSigner = DesktopAppSigner.identifiedDeveloper(name: "The Browser Company", teamID: "ARCDE12345")
        let now = Date(timeIntervalSince1970: 1_796_724_120)
        let fixedKey = Data(repeating: 0x77, count: desktopSealKeyBytes)
        let kc = InMemoryDesktopSealKeychainStore(.missing)
        let fakeFacts = FakeDesktopAppFactsProvider()
        fakeFacts.factsByBundleID[arcId] = DesktopAppFacts(
            displayName: "Arc", signer: arcSigner, bundlePath: "/Applications/Arc.app")
        let queue = DispatchQueue(label: "test.p7.arc.auth")
        let arc = InstalledAppCandidate(
            bundleId: arcId, displayName: "Arc", bundlePath: "/Applications/Arc.app", signer: arcSigner)

        check(arc.highReachCategory == "browser", "arc: classified as a browser (high-reach)")
        check(
            filterInstalledAppsForAllowPicker(candidates: [arc], existingFileAllows: []).map(\.bundleId) == [arcId],
            "arc: the no-prompt list picker offers Arc by default")
        check(
            desktopPickerItemTitle(arc, strings: .englishFallback) == "Arc (a web browser, By The Browser Company.)",
            "arc: picker title names the risk class and signer, no bundle id")

        let input0 = readDesktopListsPaneInput(
            environment: [:], keychain: kc, facts: fakeFacts, liveChannelConnected: true, home: basePath)
        guard case .success(let prep) = prepareDesktopListsChange(.addAllow(arc), input: input0, strings: .englishFallback, now: now)
        else {
            check(false, "arc: addAllow prepares from Settings")
            return
        }
        check(prep.needsOwnerAuthentication && prep.warns && prep.allowHighReach, "arc: widening, warns, owner authentication required")
        check(prep.authorizedAllowIds == [arcId], "arc: authorizes exactly Arc")
        check(
            prep.changeDigest == desktopListsChangeDigest(
                operation: "addAllow", targetIds: [arcId], expectedTeams: [arcId: "ARCDE12345"]),
            "arc: owner authentication is bound to this exact change")
        check(
            prep.confirmation.paragraphs == [
                "Arc is a web browser. Agents will open it with no prompt.",
                "Agents can control it and read what is on its screen, which can reach other apps and signed-in accounts.",
                "It stays on the list until you remove it. Each use shows a notice and is logged.",
                "Next, confirm with Touch ID, your Apple Watch, or your Mac password.",
            ] && prep.confirmation.title == "Skip asking for Arc?"
                && prep.confirmation.confirmLabel == "Add to list",
            "arc: confirm sheet states the plain risk before authentication")
        let entry = prep.nextSettings.desktopAlwaysAllow?.last
        check(
            entry?.id == arcId && entry?.via == .settings && entry?.teamId == "ARCDE12345",
            "arc: entry is recorded via settings with the verified signer team")

        func mintProof(_ prepared: PreparedDesktopListsChange) -> OwnerAuthProof? {
            let auth = FakeApprovalAuthenticator(queue: queue)
            var out: DesktopListsChangeGateOutcome?
            runDesktopListsChangeGate(prepared, confirm: { _ in true }, authenticator: auth, strings: .englishFallback) {
                out = $0
            }
            check(auth.reasons == ["stop asking for Arc"], "arc: Touch ID reason names the change")
            auth.finish(.authenticated)
            if case .proceed(let proof) = out { return proof }
            return nil
        }

        // No proof writes nothing.
        let noProof = performDesktopListsWrite(
            prep, authProof: nil, facts: fakeFacts, strings: .englishFallback,
            keychain: kc, home: basePath, now: now, generateKey: { fixedKey }, sendLiveLists: { _ in true })
        check(
            noProof == .refused("Verification is required before saving this change.")
                && readDaemonSettings(home: basePath) == .absent,
            "arc: no owner proof writes nothing")

        // A bundle swapped to a different signer between the picker and the write is refused.
        fakeFacts.factsByBundleID[arcId] = DesktopAppFacts(
            displayName: "Arc", signer: .identifiedDeveloper(name: "Other", teamID: "OTHER12345"),
            bundlePath: "/Applications/Arc.app")
        let swapped = performDesktopListsWrite(
            prep, authProof: mintProof(prep), facts: fakeFacts, strings: .englishFallback,
            keychain: kc, home: basePath, now: now, generateKey: { fixedKey }, sendLiveLists: { _ in true })
        check(
            swapped == .refused("Could not verify Arc's app signature. Nothing was saved.")
                && readDaemonSettings(home: basePath) == .absent,
            "arc: signer swapped before the write is refused")
        fakeFacts.factsByBundleID[arcId] = DesktopAppFacts(
            displayName: "Arc", signer: arcSigner, bundlePath: "/Applications/Arc.app")

        let proof = mintProof(prep)
        var pushed: [OperatorDesktopLists] = []
        let saved = performDesktopListsWrite(
            prep, authProof: proof, facts: fakeFacts, strings: .englishFallback,
            keychain: kc, home: basePath, now: now, generateKey: { fixedKey },
            sendLiveLists: { lists in pushed.append(lists); return true })
        check(saved == .saved(liveSynced: true) && proof?.isConsumed == true, "arc: saved with one single-use proof")
        check(
            pushed.last == OperatorDesktopLists(
                alwaysAllow: [arcId], permaban: [], alwaysAllowTeams: [arcId: "ARCDE12345"]),
            "arc: live frame carries Arc and its signer team so the daemon allows it as a saved high-reach app")
        let replay = performDesktopListsWrite(
            prep, authProof: proof, facts: fakeFacts, strings: .englishFallback,
            keychain: kc, home: basePath, now: now, generateKey: { fixedKey }, sendLiveLists: { _ in true })
        check(replay == .refused("Verification is required before saving this change."), "arc: a used proof cannot be replayed")

        // The pane shows it with its risk and no "still asks" tag; the same app from the environment only still asks.
        let input1 = readDesktopListsPaneInput(
            environment: [:], keychain: kc, facts: fakeFacts, liveChannelConnected: true, home: basePath)
        let pane = buildDesktopListsPane(input1, strings: .englishFallback)
        check(
            pane.allowRows.count == 1 && pane.allowRows[0].displayName == "Arc"
                && pane.allowRows[0].riskTag == "Broad access: a web browser"
                && pane.allowRows[0].stillAsksTag == nil && pane.allowRows[0].removeButton != nil,
            "arc: pane row shows the risk class, no still-asks tag, and Remove")
        let envOnly = readDesktopListsPaneInput(
            environment: [desktopAppsEnvKey: arcId], keychain: InMemoryDesktopSealKeychainStore(.missing), facts: fakeFacts,
            liveChannelConnected: true, home: basePath + "/none")
        let envPane = buildDesktopListsPane(envOnly, strings: .englishFallback)
        check(
            envPane.allowRows.count == 1 && envPane.allowRows[0].fromEnv && !envPane.allowRows[0].fromFile
                && envPane.allowRows[0].stillAsksTag == "Still asks each time",
            "arc: environment-only high-reach row says it still asks each time")

        // Adding it twice is a duplicate; a person's block on the same app still shows and still wins.
        check(
            prepareDesktopListsChange(.addAllow(arc), input: input1, strings: .englishFallback, now: now) == .failure(.duplicate),
            "arc: adding it twice is a duplicate")
        var bannedInput = input1
        bannedInput.inheritedBans = [arcId]
        if case .success(let removal) = prepareDesktopListsChange(
            .removeAllow(bundleId: arcId, facts: nil, restartsService: false), input: bannedInput, strings: .englishFallback, now: now)
        {
            check(!removal.needsOwnerAuthentication, "arc: removing from the list narrows, no owner authentication")
        } else {
            check(false, "arc: removeAllow prepares")
        }
        check(
            buildDesktopListsPane(bannedInput, strings: .englishFallback).allowRows.first?.isConflicted == true,
            "arc: a blocked app on the list shows the conflict and the block still wins")
    }

    /// The pane says what the list is for, in plain words, in both languages.
    static func checkDesktopListsNaming() {
        let input = DesktopListsPaneInput(
            settingsFile: .absent, keychain: .missing, usage: nil,
            inheritedAllows: [], inheritedBans: [], appFacts: [:], liveChannelConnected: true)
        let en = buildDesktopListsPane(input, strings: .englishFallback)
        check(en.allowTitle == "Apps that open without asking", "naming: English list title")
        check(en.allowSubtitle == "Agents open these apps with no prompt and no Touch ID.", "naming: English subtitle")
        check(
            en.allowRuleText == "Every other app is still allowed, but Browxai asks you first. Blocked apps stay blocked.",
            "naming: English rule line says other apps ask and blocked apps stay blocked")
        check(en.addAllowButton.title == "Add to list", "naming: English add button")
        let table = readStringsTable("macos/launcher/es.lproj/Localizable.strings")
        let es = buildDesktopListsPane(input, strings: AppStrings.fromTable(table))
        check(es.allowTitle == "Apps que se abren sin preguntar", "naming: Spanish list title")
        check(
            es.allowRuleText.contains("también están permitidas") && es.allowRuleText.contains("siguen bloqueadas"),
            "naming: Spanish rule line")
        let everyText = [en.allowTitle, en.allowSubtitle, en.allowRuleText, en.allowEmptyText, en.addAllowButton.title,
            es.allowTitle, es.allowSubtitle, es.allowRuleText, es.allowEmptyText, es.addAllowButton.title]
        check(
            !everyText.contains { $0.lowercased().contains("always allow") || $0.lowercased().contains("siempre permitida") },
            "naming: no pane text calls the list always allowed")
        let refusals: [DesktopListsChangeRefusal] = [
            .unsignedNotAllowed, .duplicate, .highReachNotAllowed, .builtInBan, .tooManyEntries, .fileUnusable,
        ]
        let messages = Set(refusals.map { desktopListsRefusalMessage($0, strings: .englishFallback) })
        check(messages.count == refusals.count, "naming: each fixable refusal has its own plain sentence")
        check(
            desktopListsRefusalMessage(.busy, strings: .englishFallback)
                == "Could not apply that desktop app change. Reload and try again.",
            "naming: stale-state refusal keeps the reload line")
    }

    /// RFC 0020 §10 (slices S7 & S8): per-app web accessibility tree switch,
    /// preference gate, helper capability check, owner-auth gating, seal
    /// integrity, inherited notice, and Spanish localization.
    static func checkDesktopListsAxTreeSwitch() {
        let fm = FileManager.default
        guard let home = makeTempHome("lists-ax-tree") else {
            check(false, "ax-tree: temp home")
            return
        }
        defer { try? fm.removeItem(atPath: home) }
        chmod(home, 0o700)
        try? fm.createDirectory(
            atPath: home + "/Library/Application Support/Browxai",
            withIntermediateDirectories: true,
            attributes: [.posixPermissions: 0o700])

        let key = Data(repeating: 0x55, count: desktopSealKeyBytes)
        let now = Date(timeIntervalSince1970: 1_796_724_120)
        let ts = formatDesktopTimestamp(now)
        let arcId = "company.thebrowser.Browser"
        let notesId = "com.apple.Notes"
        let envId = "com.example.EnvBrowser"
        let helperWithAxTree: HelperProbeState = .reachable(
            HelperHelloSummary(
                helperVersion: "0.2.0", accessibility: true, screenRecording: true,
                stopped: false, features: [helperFeatureAxTree]))
        let helperWithoutAxTree: HelperProbeState = .reachable(
            HelperHelloSummary(
                helperVersion: "0.1.0", accessibility: true, screenRecording: true,
                stopped: false, features: []))

        let fakeFacts = FakeDesktopAppFactsProvider()
        fakeFacts.factsByBundleID[arcId] = DesktopAppFacts(
            displayName: "Arc",
            signer: .identifiedDeveloper(name: "The Browser Company", teamID: "ARCDE12345"),
            bundlePath: "/Applications/Arc.app")
        fakeFacts.factsByBundleID[notesId] = DesktopAppFacts(
            displayName: "Notes", signer: .apple, bundlePath: "/System/Applications/Notes.app")
        fakeFacts.factsByBundleID[envId] = DesktopAppFacts(
            displayName: "EnvBrowser",
            signer: .identifiedDeveloper(name: "Env Co", teamID: "ENVDE12345"),
            bundlePath: "/Applications/EnvBrowser.app")
        let factsMap: [String: DesktopAppFacts] = [
            arcId.lowercased(): fakeFacts.factsByBundleID[arcId]!,
            notesId.lowercased(): fakeFacts.factsByBundleID[notesId]!,
            envId.lowercased(): fakeFacts.factsByBundleID[envId]!,
        ]

        func sealedData(_ value: DaemonSettings, gen: UInt64 = 1) -> Data? {
            guard case .success(let sealed) = sealDaemonSettings(value, key: key, generation: gen),
                case .success(let data) = encodeDaemonSettings(sealed)
            else { return nil }
            return data
        }

        func makeKC(gen: UInt64 = 1, bans: [String] = []) -> InMemoryDesktopSealKeychainStore {
            InMemoryDesktopSealKeychainStore(
                .present(DesktopSealKeychainRecord(key: key, generation: gen, lastGoodPermaban: bans)))
        }

        let baseSettings = DaemonSettings(
            version: daemonSettingsVersionV2,
            desktopAlwaysAllow: [
                DesktopAlwaysAllowEntry(id: arcId, added: ts, via: .settings, teamId: "ARCDE12345"),
                DesktopAlwaysAllowEntry(id: notesId, added: ts, via: .settings, teamId: desktopSignerApple),
            ])
        guard let baseBytes = sealedData(baseSettings) else {
            check(false, "ax-tree: base fixture encodes")
            return
        }
        let withTreeSettings = DaemonSettings(
            version: daemonSettingsVersionV2,
            axTreeApps: [arcId],
            desktopAlwaysAllow: baseSettings.desktopAlwaysAllow,
            settings: ["desktop.axEnhancedApps": .stringList([arcId])])
        guard let treeBytes = sealedData(withTreeSettings) else {
            check(false, "ax-tree: tree fixture encodes")
            return
        }
        let baseKC = makeKC()

        // 1. Visibility & helper gating.
        let prefOff = DesktopListsPaneInput(
            settingsFile: .bytes(baseBytes), keychain: baseKC.read(), usage: nil,
            inheritedAllows: [envId], inheritedBans: [], appFacts: factsMap,
            liveChannelConnected: true, helper: helperWithAxTree, axTreeSwitchEnabled: false)
        let prefOffPane = buildDesktopListsPane(prefOff, strings: .englishFallback)
        check(
            prefOffPane.allowRows.allSatisfy { !$0.axTree && $0.axTreeToggle == nil },
            "ax-tree: switch is hidden when pref is off and entry is off")

        let prefOffAlreadyOn = DesktopListsPaneInput(
            settingsFile: .bytes(treeBytes), keychain: baseKC.read(), usage: nil,
            inheritedAllows: [envId], inheritedBans: [], appFacts: factsMap,
            liveChannelConnected: true, helper: .notRunning, axTreeSwitchEnabled: false)
        let alreadyOnRows = buildDesktopListsPane(prefOffAlreadyOn, strings: .englishFallback).allowRows
        let arcOnRow = alreadyOnRows.first { $0.bundleId == arcId }
        let arcToggle = arcOnRow?.axTreeToggle
        let arcToggleOn = arcToggle?.isOn == true && arcToggle?.enabled == true && arcToggle?.attention == false
        let arcToggleAction = arcToggle?.action == .capabilitySetting(.setAxTreeApp(arcId, on: false))
        let arcToggleDetail = arcToggle?.detail == "AI agents can read web pages shown inside Arc."
        check(
            arcOnRow?.axTree == true && arcToggleOn && arcToggleAction && arcToggleDetail,
            "ax-tree: already-on entry stays visible and enabled to turn off even when pref off and helper stopped")
        check(
            alreadyOnRows.first { $0.bundleId == envId }?.axTreeToggle == nil
                && alreadyOnRows.first { $0.bundleId == envId }?.axTree == false,
            "ax-tree: env-only row never shows ax-tree toggle")

        var unsupportedOn = prefOffAlreadyOn
        unsupportedOn.helper = helperWithoutAxTree
        check(
            buildDesktopListsPane(unsupportedOn, strings: .englishFallback)
                .allowRows.first { $0.bundleId == arcId }?.axTreeToggle?.enabled == true,
            "ax-tree: already-on entry stays enabled even when helper lacks ax-tree")

        let prefOnNotRunning = DesktopListsPaneInput(
            settingsFile: .bytes(baseBytes), keychain: baseKC.read(), usage: nil,
            inheritedAllows: [envId], inheritedBans: [], appFacts: factsMap,
            liveChannelConnected: true, helper: .notRunning, axTreeSwitchEnabled: true)
        let notRunningArc = buildDesktopListsPane(prefOnNotRunning, strings: .englishFallback)
            .allowRows.first { $0.bundleId == arcId }
        check(
            notRunningArc?.axTreeToggle?.enabled == false
                && notRunningArc?.axTreeToggle?.attention == true
                && notRunningArc?.axTreeToggle?.detail == "Desktop controls aren't running right now.",
            "ax-tree: disabled with notRunning reason when helper is not running")
        check(
            buildDesktopListsPane(prefOnNotRunning, strings: .englishFallback)
                .allowRows.first { $0.bundleId == envId }?.axTreeToggle == nil,
            "ax-tree: env-only row hides toggle even when pref is on")

        var prefOnUnreachable = prefOnNotRunning
        prefOnUnreachable.helper = .unreachable("timeout")
        check(
            buildDesktopListsPane(prefOnUnreachable, strings: .englishFallback)
                .allowRows.first { $0.bundleId == arcId }?.axTreeToggle?.detail
                == "Desktop controls aren't running right now.",
            "ax-tree: disabled with notRunning reason when helper is unreachable")

        var prefOnUnsupported = prefOnNotRunning
        prefOnUnsupported.helper = helperWithoutAxTree
        let unsupportedArc = buildDesktopListsPane(prefOnUnsupported, strings: .englishFallback)
            .allowRows.first { $0.bundleId == arcId }
        check(
            unsupportedArc?.axTreeToggle?.enabled == false
                && unsupportedArc?.axTreeToggle?.attention == true
                && unsupportedArc?.axTreeToggle?.detail
                    == "This version of Browxai doesn't support reading web pages inside desktop apps.",
            "ax-tree: disabled with unsupported reason when helper lacks ax-tree")

        var prefOnReady = prefOnNotRunning
        prefOnReady.helper = helperWithAxTree
        let readyArc = buildDesktopListsPane(prefOnReady, strings: .englishFallback)
            .allowRows.first { $0.bundleId == arcId }
        check(
            readyArc?.axTreeToggle?.enabled == true
                && readyArc?.axTreeToggle?.isOn == false
                && readyArc?.axTreeToggle?.detail == nil
                && readyArc?.axTreeToggle?.attention == false
                && readyArc?.axTreeToggle?.action == .capabilitySetting(.setAxTreeApp(arcId, on: true)),
            "ax-tree: enabled when pref on and helper advertises ax-tree")

        // 2. Inherited BROWX_DESKTOP_AX_TREE_APPS notice (never copied into file).
        var withInheritedNoFileTree = prefOnReady
        withInheritedNoFileTree.inheritedAxTree = [envId]
        let passedNotice = buildDesktopListsPane(withInheritedNoFileTree, strings: .englishFallback).inheritedAxTreeNotice
        check(
            passedNotice == "Reading web pages is set by the launch environment for EnvBrowser (read-only).",
            "ax-tree: inherited notice reports pass-through when file omits axTreeApps")

        var withInheritedFileTree = prefOffAlreadyOn
        withInheritedFileTree.inheritedAxTree = [envId]
        let replacedNotice = buildDesktopListsPane(withInheritedFileTree, strings: .englishFallback).inheritedAxTreeNotice
        check(
            replacedNotice == "Your settings file replaces the launch environment's web-reading list.",
            "ax-tree: inherited notice reports replaced when file sets axTreeApps")

        // 3. Prepare turning ON: requires auth, sets authorizedAxTreeApps, learn-more link, sheet copy.
        guard case .success(let turnOn) = prepareDesktopListsChange(
            .setAxTree(bundleId: arcId, on: true, facts: factsMap[arcId.lowercased()], restartsService: true),
            input: withInheritedNoFileTree, strings: .englishFallback, now: now)
        else {
            check(false, "ax-tree: prepare turn on")
            return
        }
        check(
            turnOn.needsOwnerAuthentication
                && turnOn.warns
                && turnOn.authorizedAxTreeApps == [arcId]
                && turnOn.authenticationReason == "read pages in Arc"
                && turnOn.learnMoreTitle == "What this shares"
                && turnOn.learnMoreURL == axTreeThreatModelURLString
                && turnOn.nextSettings.axTreeApps == [arcId]
                && turnOn.restartsService,
            "ax-tree: turn on requires auth, sets authorizedAxTreeApps and learnMore, and never copies inherited env")
        check(
            turnOn.confirmation.title == "Read pages in Arc?"
                && turnOn.confirmation.confirmLabel == "Turn on and restart"
                && turnOn.confirmation.paragraphs.contains("AI can read and act on any website open in Arc without extra site checks.")
                && turnOn.confirmation.paragraphs.contains("While active, other Mac accessibility apps can also read pages in Arc.")
                && turnOn.confirmation.paragraphs.contains("Password fields stay hidden only when Arc marks them as password fields.")
                && turnOn.confirmation.paragraphs.contains("Next, macOS asks for Touch ID, your Apple Watch, or your Mac password."),
            "ax-tree: turn on sheet carries app name, reach, caveat, passwordNote and authNote")

        if case .success(let turnOnStopped) = prepareDesktopListsChange(
            .setAxTree(bundleId: arcId, on: true, facts: factsMap[arcId.lowercased()], restartsService: false),
            input: prefOnReady, strings: .englishFallback, now: now)
        {
            check(
                turnOnStopped.confirmation.confirmLabel == "Turn on"
                    && turnOnStopped.confirmation.paragraphs.last
                        == "Saved changes apply the next time the Browxai service starts.",
                "ax-tree: stopped service turn on uses non-restart copy")
        } else {
            check(false, "ax-tree: prepare turn on (stopped)")
        }

        // Cancelled / failed / unavailable auth writes nothing.
        let authQueue = DispatchQueue(label: "test.axtree.auth")
        for authResult in [OwnerAuthenticationResult.cancelled, .failed, .unavailable] {
            let auth = FakeApprovalAuthenticator(queue: authQueue)
            var outcome: DesktopListsChangeGateOutcome?
            runDesktopListsChangeGate(turnOn, confirm: { _ in true }, authenticator: auth, strings: .englishFallback) {
                outcome = $0
            }
            auth.finish(authResult)
            if case .refused = outcome {
                check(true, "ax-tree: \(authResult) auth refuses")
            } else {
                check(false, "ax-tree: \(authResult) auth must refuse, got \(String(describing: outcome))")
            }
        }

        // 4. performDesktopListsWrite for turn ON (nil/wrong-digest/replayed refused, valid succeeds).
        let settingsPath = daemonSettingsPath(home: home)
        fm.createFile(atPath: settingsPath, contents: baseBytes, attributes: [.posixPermissions: 0o600])
        let kc = makeKC()
        func mintProof(_ prep: PreparedDesktopListsChange) -> OwnerAuthProof? {
            let auth = FakeApprovalAuthenticator(queue: authQueue)
            var out: DesktopListsChangeGateOutcome?
            runDesktopListsChangeGate(prep, confirm: { _ in true }, authenticator: auth, strings: .englishFallback) {
                out = $0
            }
            if prep.needsOwnerAuthentication { auth.finish(.authenticated) }
            if case .proceed(let proof) = out { return proof }
            return nil
        }

        check(
            performDesktopListsWrite(
                turnOn, authProof: nil, facts: fakeFacts, strings: .englishFallback,
                keychain: kc, home: home, now: now, generateKey: { key }, sendLiveLists: { _ in true })
                == .refused("Verification is required before saving this change."),
            "ax-tree: turn on refuses nil auth proof")

        if case .success(let wrongPrep) = prepareDesktopListsChange(
            .setAxTree(bundleId: notesId, on: true, facts: factsMap[notesId.lowercased()], restartsService: true),
            input: prefOnReady, strings: .englishFallback, now: now)
        {
            check(
                performDesktopListsWrite(
                    turnOn, authProof: mintProof(wrongPrep), facts: fakeFacts, strings: .englishFallback,
                    keychain: kc, home: home, now: now, generateKey: { key }, sendLiveLists: { _ in true })
                    == .refused("Verification is required before saving this change."),
                "ax-tree: turn on refuses wrong-digest auth proof")
        } else {
            check(false, "ax-tree: prepare wrong digest target")
        }

        let validProof = mintProof(turnOn)
        let saveOn = performDesktopListsWrite(
            turnOn, authProof: validProof, facts: fakeFacts, strings: .englishFallback,
            keychain: kc, home: home, now: now, generateKey: { key }, sendLiveLists: { _ in true })
        check(saveOn == .saved(liveSynced: true), "ax-tree: turn on saves with valid proof, got \(saveOn)")
        check(
            performDesktopListsWrite(
                turnOn, authProof: validProof, facts: fakeFacts, strings: .englishFallback,
                keychain: kc, home: home, now: now, generateKey: { key }, sendLiveLists: { _ in true })
                == .refused("Verification is required before saving this change."),
            "ax-tree: turn on refuses replayed proof")

        if case .valid(let writtenOn) = readDaemonSettings(home: home) {
            check(
                writtenOn.axTreeApps == [arcId]
                    && verifyDesktopListsSeal(settings: writtenOn, keychain: kc.read()) == .verified,
                "ax-tree: persisted file holds axTreeApps and passes seal verification")
        } else {
            check(false, "ax-tree: persisted turn-on file reads back")
        }

        // 5. Turn OFF: NO owner auth, omits axTreeApps and drops desktop.axEnhancedApps, narrow sheet.
        guard let onDiskBytes = fm.contents(atPath: settingsPath) else {
            check(false, "ax-tree: read on-disk bytes after turn on")
            return
        }
        let offInput = DesktopListsPaneInput(
            settingsFile: .bytes(onDiskBytes), keychain: kc.read(), usage: nil,
            inheritedAllows: [], inheritedBans: [], appFacts: factsMap,
            liveChannelConnected: true, helper: .notRunning, axTreeSwitchEnabled: false)
        guard case .success(let turnOff) = prepareDesktopListsChange(
            .setAxTree(bundleId: arcId, on: false, facts: factsMap[arcId.lowercased()], restartsService: true),
            input: offInput, strings: .englishFallback, now: now)
        else {
            check(false, "ax-tree: prepare turn off")
            return
        }
        check(
            !turnOff.needsOwnerAuthentication
                && !turnOff.warns
                && turnOff.authorizedAxTreeApps.isEmpty
                && turnOff.learnMoreURL == nil
                && turnOff.learnMoreTitle == nil
                && turnOff.nextSettings.axTreeApps == nil
                && turnOff.confirmation.title == "Stop reading Arc?"
                && turnOff.confirmation.confirmLabel == "Turn off and restart"
                && turnOff.confirmation.paragraphs.count == 1,
            "ax-tree: turn off requires no auth, omits axTreeApps when empty, and strips warning copy")
        let saveOff = performDesktopListsWrite(
            turnOff, authProof: nil, facts: fakeFacts, strings: .englishFallback,
            keychain: kc, home: home, now: now, generateKey: { key }, sendLiveLists: { _ in true })
        check(saveOff == .saved(liveSynced: true), "ax-tree: turn off saves with nil proof")
        if let offRaw = fm.contents(atPath: settingsPath),
            let offText = String(data: offRaw, encoding: .utf8),
            case .valid(let writtenOff) = readDaemonSettings(home: home)
        {
            check(
                writtenOff.axTreeApps == nil
                    && !offText.contains("\"axTreeApps\"")
                    && verifyDesktopListsSeal(settings: writtenOff, keychain: kc.read()) == .verified,
                "ax-tree: persisted turn-off file omits axTreeApps key and verifies seal")
        } else {
            check(false, "ax-tree: persisted turn-off file reads back")
        }

        // Turning off also prunes desktop.axEnhancedApps so the file stays valid.
        if case .success(let enhancedOff) = prepareDesktopListsChange(
            .setAxTree(bundleId: arcId, on: false, facts: factsMap[arcId.lowercased()], restartsService: false),
            input: prefOffAlreadyOn, strings: .englishFallback, now: now)
        {
            check(
                enhancedOff.nextSettings.axTreeApps == nil
                    && enhancedOff.nextSettings.settings["desktop.axEnhancedApps"] == nil
                    && enhancedOff.confirmation.confirmLabel == "Turn off",
                "ax-tree: turn off prunes desktop.axEnhancedApps and uses stopped confirm label")
        } else {
            check(false, "ax-tree: prepare turn off with axEnhancedApps")
        }

        // 6. Other actions never ask for auth for axTreeApps; removeAllow/revokeAll restart only when affected and preserve [] over inherited env.
        if case .success(let removeWithTree) = prepareDesktopListsChange(
            .removeAllow(bundleId: arcId, facts: factsMap[arcId.lowercased()], restartsService: true),
            input: prefOffAlreadyOn, strings: .englishFallback, now: now)
        {
            check(
                !removeWithTree.needsOwnerAuthentication
                    && removeWithTree.restartsService
                    && removeWithTree.confirmation.paragraphs.contains("Saving restarts the Browxai service to apply this change.")
                    && removeWithTree.nextSettings.axTreeApps == nil
                    && removeWithTree.nextSettings.settings["desktop.axEnhancedApps"] == nil,
                "ax-tree: removeAllow drops axTreeApps and axEnhancedApps, requests restart, and requires no auth")
        } else {
            check(false, "ax-tree: removeAllow with axTreeApps")
        }
        if case .success(let removeWithoutTree) = prepareDesktopListsChange(
            .removeAllow(bundleId: notesId, facts: factsMap[notesId.lowercased()], restartsService: true),
            input: prefOffAlreadyOn, strings: .englishFallback, now: now)
        {
            check(
                !removeWithoutTree.needsOwnerAuthentication
                    && !removeWithoutTree.restartsService
                    && removeWithoutTree.nextSettings.axTreeApps == [arcId],
                "ax-tree: removeAllow on unrelated app does not restart and preserves axTreeApps")
        } else {
            check(false, "ax-tree: removeAllow without axTreeApps")
        }
        func handoffEnvAfterSeal(_ settings: DaemonSettings) -> [String: String]? {
            guard case .success(let sealed) = sealDaemonSettings(settings, key: key, generation: 2) else {
                return nil
            }
            let kc2 = makeKC(gen: 2)
            return applyDaemonSettingsHandoff(
                daemonSettingsHandoff(.valid(sealed), keychain: kc2.read()),
                to: [desktopAxTreeAppsEnvKey: envId])
        }
        var withInheritedOnTree = prefOffAlreadyOn
        withInheritedOnTree.inheritedAxTree = [envId]
        if case .success(let offWithEnv) = prepareDesktopListsChange(
            .setAxTree(bundleId: arcId, on: false, facts: factsMap[arcId.lowercased()], restartsService: true),
            input: withInheritedOnTree, strings: .englishFallback, now: now),
            let envOut = handoffEnvAfterSeal(offWithEnv.nextSettings)
        {
            check(
                offWithEnv.nextSettings.axTreeApps == [] && envOut[desktopAxTreeAppsEnvKey] == nil,
                "ax-tree: turn off with inherited env writes empty axTreeApps and handoff clears inherited env")
        } else {
            check(false, "ax-tree: prepare turn off with inherited env")
        }
        if case .success(let removeWithEnv) = prepareDesktopListsChange(
            .removeAllow(bundleId: arcId, facts: factsMap[arcId.lowercased()], restartsService: true),
            input: withInheritedOnTree, strings: .englishFallback, now: now),
            let envOut = handoffEnvAfterSeal(removeWithEnv.nextSettings)
        {
            check(
                removeWithEnv.restartsService
                    && removeWithEnv.nextSettings.axTreeApps == []
                    && envOut[desktopAxTreeAppsEnvKey] == nil,
                "ax-tree: removeAllow with inherited env writes empty axTreeApps, restarts, and clears inherited env")
        } else {
            check(false, "ax-tree: prepare removeAllow with inherited env")
        }
        if case .success(let revokeWithEnv) = prepareDesktopListsChange(
            .revokeAllAllows(restartsService: true),
            input: withInheritedOnTree, strings: .englishFallback, now: now),
            let envOut = handoffEnvAfterSeal(revokeWithEnv.nextSettings)
        {
            check(
                !revokeWithEnv.needsOwnerAuthentication
                    && revokeWithEnv.restartsService
                    && revokeWithEnv.nextSettings.axTreeApps == []
                    && envOut[desktopAxTreeAppsEnvKey] == nil,
                "ax-tree: revokeAll with inherited env writes empty axTreeApps, restarts, and clears inherited env")
        } else {
            check(false, "ax-tree: prepare revokeAll with inherited env")
        }
        if case .success(let revokeUnrelated) = prepareDesktopListsChange(
            .revokeAllAllows(restartsService: true),
            input: prefOnReady, strings: .englishFallback, now: now)
        {
            check(!revokeUnrelated.restartsService, "ax-tree: revokeAll without default/axTree/enhanced does not restart")
        } else {
            check(false, "ax-tree: prepare revokeAll without restart state")
        }
        if case .success(let makeDef) = prepareDesktopListsChange(
            .makeDefault(bundleId: notesId, facts: factsMap[notesId.lowercased()], restartsService: true),
            input: prefOffAlreadyOn, strings: .englishFallback, now: now)
        {
            check(
                !makeDef.needsOwnerAuthentication && makeDef.nextSettings.axTreeApps == [arcId],
                "ax-tree: makeDefault preserves axTreeApps without auth")
        } else {
            check(false, "ax-tree: makeDefault with axTreeApps")
        }

        // 7. Refusals: pref off, unbound entry, broken seal, permabanned, helper not running/unsupported, unlisted, duplicate.
        check(
            prepareDesktopListsChange(
                .setAxTree(bundleId: arcId, on: true, facts: nil, restartsService: true),
                input: prefOff, strings: .englishFallback, now: now) == .failure(.axTreeNotEnabled),
            "ax-tree: refuses turning on when hidden pref is off")
        let unboundSettings = DaemonSettings(
            version: daemonSettingsVersionV2,
            desktopAlwaysAllow: [DesktopAlwaysAllowEntry(id: notesId, added: ts, via: .migrated, teamId: nil)])
        if let unboundBytes = sealedData(unboundSettings) {
            let unboundInput = DesktopListsPaneInput(
                settingsFile: .bytes(unboundBytes), keychain: baseKC.read(), usage: nil,
                inheritedAllows: [], inheritedBans: [], appFacts: factsMap,
                liveChannelConnected: true, helper: helperWithAxTree, axTreeSwitchEnabled: true)
            let unboundRow = buildDesktopListsPane(unboundInput, strings: .englishFallback)
                .allowRows.first { $0.bundleId == notesId }
            check(
                unboundRow?.axTreeToggle?.enabled == false
                    && unboundRow?.axTreeToggle?.attention == true
                    && unboundRow?.axTreeToggle?.detail == "Browxai can only add apps with a verified developer signature. Nothing was changed.",
                "ax-tree: pane disables toggle for unbound entry without teamId")
            check(
                prepareDesktopListsChange(
                    .setAxTree(bundleId: notesId, on: true, facts: nil, restartsService: true),
                    input: unboundInput, strings: .englishFallback, now: now) == .failure(.unsignedNotAllowed),
                "ax-tree: refuses turning on for unbound entry without teamId")
        } else {
            check(false, "ax-tree: unbound fixture encodes")
        }
        var lockedWithTree = withInheritedFileTree
        lockedWithTree.keychain = .locked
        check(
            buildDesktopListsPane(lockedWithTree, strings: .englishFallback).inheritedAxTreeNotice
                == "Reading web pages is set by the launch environment for EnvBrowser (read-only).",
            "ax-tree: locked keychain with file axTreeApps falls back to passedThrough notice")
        var brokenSealInput = prefOnReady
        brokenSealInput.keychain = .locked
        check(
            prepareDesktopListsChange(
                .setAxTree(bundleId: arcId, on: true, facts: nil, restartsService: true),
                input: brokenSealInput, strings: .englishFallback, now: now) == .failure(.fileUnusable),
            "ax-tree: refuses when seal is locked/broken")
        var bannedInput = prefOnReady
        bannedInput.inheritedBans = [arcId]
        check(
            prepareDesktopListsChange(
                .setAxTree(bundleId: arcId, on: true, facts: nil, restartsService: true),
                input: bannedInput, strings: .englishFallback, now: now) == .failure(.notListed),
            "ax-tree: refuses permabanned app")
        check(
            prepareDesktopListsChange(
                .setAxTree(bundleId: arcId, on: true, facts: nil, restartsService: true),
                input: prefOnNotRunning, strings: .englishFallback, now: now) == .failure(.axTreeHelperNotRunning),
            "ax-tree: refuses when helper not running")
        check(
            prepareDesktopListsChange(
                .setAxTree(bundleId: arcId, on: true, facts: nil, restartsService: true),
                input: prefOnUnsupported, strings: .englishFallback, now: now) == .failure(.axTreeHelperUnsupported),
            "ax-tree: refuses when helper lacks ax-tree")
        check(
            prepareDesktopListsChange(
                .setAxTree(bundleId: envId, on: true, facts: nil, restartsService: true),
                input: prefOnReady, strings: .englishFallback, now: now) == .failure(.notListed),
            "ax-tree: refuses env-only/unlisted app")
        var dupInput = prefOffAlreadyOn
        dupInput.helper = helperWithAxTree
        dupInput.axTreeSwitchEnabled = true
        check(
            prepareDesktopListsChange(
                .setAxTree(bundleId: arcId, on: true, facts: nil, restartsService: true),
                input: dupInput, strings: .englishFallback, now: now) == .failure(.duplicate),
            "ax-tree: refuses turning on twice")

        // 7b. Write-time TOCTOU defense for authorizedAxTreeApps (unsigned, wrong team, structural dev-tool).
        fm.createFile(atPath: settingsPath, contents: baseBytes, attributes: [.posixPermissions: 0o600])
        let toctouKC = makeKC()
        let badFactsCases: [(String, DesktopAppFacts)] = [
            ("unsigned", DesktopAppFacts(displayName: "Arc", signer: .unsigned, bundlePath: "/Applications/Arc.app")),
            ("wrong team", DesktopAppFacts(
                displayName: "Arc",
                signer: .identifiedDeveloper(name: "Impostor", teamID: "WRONG99999"),
                bundlePath: "/Applications/Arc.app")),
        ]
        for (label, swappedFacts) in badFactsCases {
            fakeFacts.factsByBundleID[arcId] = swappedFacts
            let toctouOut = performDesktopListsWrite(
                turnOn, authProof: mintProof(turnOn), facts: fakeFacts, strings: .englishFallback,
                keychain: toctouKC, home: home, now: now, generateKey: { key }, sendLiveLists: { _ in true })
            check(
                toctouOut == .refused("Could not verify Arc's app signature. Nothing was saved.")
                    && fm.contents(atPath: settingsPath) == baseBytes,
                "ax-tree: TOCTOU refuses \(label) swap without writing")
        }
        fakeFacts.factsByBundleID[arcId] = factsMap[arcId.lowercased()]!
        if case .success(let turnOnNotes) = prepareDesktopListsChange(
            .setAxTree(bundleId: notesId, on: true, facts: factsMap[notesId.lowercased()], restartsService: true),
            input: prefOnReady, strings: .englishFallback, now: now)
        {
            fakeFacts.factsByBundleID[notesId] = DesktopAppFacts(
                displayName: "Notes", signer: .apple, bundlePath: "/System/Applications/Notes.app",
                appCategoryType: "public.app-category.developer-tools")
            let devToolOut = performDesktopListsWrite(
                turnOnNotes, authProof: mintProof(turnOnNotes), facts: fakeFacts, strings: .englishFallback,
                keychain: toctouKC, home: home, now: now, generateKey: { key }, sendLiveLists: { _ in true })
            check(
                devToolOut == .refused("Could not verify Notes's app signature. Nothing was saved.")
                    && fm.contents(atPath: settingsPath) == baseBytes,
                "ax-tree: TOCTOU refuses structural dev-tool swap without writing")
            fakeFacts.factsByBundleID[notesId] = factsMap[notesId.lowercased()]!
        } else {
            check(false, "ax-tree: prepare turn on Notes for TOCTOU dev-tool check")
        }

        // 8. Spanish localization renders every settings.axTree.* key with no leftover placeholders,
        // and inheritedAxTreeNotice filters invalid/banned IDs, dedupes case-insensitively, and uses Spanish ListFormatter.
        let esTable = readStringsTable("macos/launcher/es.lproj/Localizable.strings")
        let esStrings = AppStrings.fromTable(esTable)
        let axKeys = esTable.keys.filter { $0.hasPrefix("settings.axTree.") }.sorted()
        check(axKeys.count >= 15, "ax-tree: Spanish table holds all settings.axTree.* keys")
        for k in axKeys {
            let rendered = esStrings.text(k, ["appName": "Arc", "apps": "Arc"])
            check(
                !rendered.isEmpty && !rendered.contains("{") && !rendered.contains("}"),
                "ax-tree: Spanish key \(k) renders cleanly")
        }
        var esInheritedInput = prefOnReady
        esInheritedInput.inheritedAxTree = [arcId, "bad id", "com.kalebtec.browxai", envId, envId.uppercased()]
        let esNotice = buildDesktopListsPane(
            esInheritedInput, strings: esStrings, locale: Locale(identifier: "es")).inheritedAxTreeNotice
        check(
            esNotice?.contains("Arc y EnvBrowser") == true
                && esNotice?.contains(arcId) == false
                && esNotice?.contains(envId) == false,
            "ax-tree: Spanish inherited notice uses localized list formatting and filters invalid/banned/duplicate IDs")
    }
}
