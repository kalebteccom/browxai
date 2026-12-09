// Local self-check for desktop app display name + code-signing classification
// and sealed Always-Allow persistence (status-desktop-app-facts-model.swift
// and status-desktop-app-facts-io.swift), part of status-model-check.swift.
// Not compiled into Browxai.app and not run in CI.

import Darwin
import Foundation

extension StatusModelCheck {
    static func checkDesktopAppFacts() {
        checkDesktopAppDisplayNameModel()
        checkDesktopAppSignerModel()
        checkPrepareAlwaysAllowModel()
        checkSealedAlwaysAllowWriterIO()
        checkAsyncDesktopAppFactsResolution()
        checkRealAppleSystemAppFacts()
    }

    static func checkDesktopAppDisplayNameModel() {
        check(
            desktopAppDisplayName(
                localizedInfo: ["CFBundleDisplayName": "Notas", "CFBundleName": "Notes"],
                info: ["CFBundleDisplayName": "Notes EN", "CFBundleName": "Fallback"]
            ) == "Notas",
            "app facts name: localized CFBundleDisplayName wins")
        check(
            desktopAppDisplayName(
                localizedInfo: ["CFBundleName": "Notas"],
                info: ["CFBundleDisplayName": "Notes EN"]
            ) == "Notas",
            "app facts name: localized CFBundleName beats unlocalized CFBundleDisplayName")
        check(
            desktopAppDisplayName(
                localizedInfo: nil,
                info: ["CFBundleDisplayName": "Notes EN", "CFBundleName": "NotesShort"]
            ) == "Notes EN",
            "app facts name: unlocalized CFBundleDisplayName beats CFBundleName")
        check(
            desktopAppDisplayName(
                localizedInfo: nil,
                info: ["CFBundleName": "NotesShort"]
            ) == "NotesShort",
            "app facts name: unlocalized CFBundleName used when display name absent")
        check(
            desktopAppDisplayName(
                localizedInfo: ["CFBundleDisplayName": "\u{202E}\u{200B}   "],
                info: ["CFBundleName": "RealApp"]
            ) == "RealApp",
            "app facts name: empty-after-sanitize candidate falls through")
        check(
            desktopAppDisplayName(localizedInfo: nil, info: ["CFBundleIdentifier": "com.example.Notes"]) == nil,
            "app facts name: NEVER falls back to CFBundleIdentifier")
        let longName = desktopAppDisplayName(
            localizedInfo: ["CFBundleDisplayName": String(repeating: "A", count: 200)],
            info: nil)
        check(
            longName != nil && longName!.count == approvalAppNameMaxChars && longName!.hasSuffix("..."),
            "app facts name: cut to approvalAppNameMaxChars")
    }

    static func checkDesktopAppSignerModel() {
        // Apple-signed app.
        let apple = classifyDesktopAppSigner(
            DesktopAppSignatureInputs(
                signatureValid: true, isAdHoc: false, isAppleSigned: true, isIdentifiedDeveloper: false))
        check(apple == .apple && apple.isRememberable, "signer: valid Apple app is rememberable")

        // Identified Developer with Organization.
        let devOrg = classifyDesktopAppSigner(
            DesktopAppSignatureInputs(
                signatureValid: true, isAdHoc: false, isAppleSigned: false, isIdentifiedDeveloper: true,
                teamID: "ABCDE12345", organization: "Acme Corp.",
                subjectSummary: "Developer ID Application: Acme Corp. (ABCDE12345)"))
        check(
            devOrg == .identifiedDeveloper(name: "Acme Corp.", teamID: "ABCDE12345") && devOrg.isRememberable,
            "signer: valid Developer ID app is rememberable")

        // Identified Developer falling back to cleaned subject summary.
        let devCN = classifyDesktopAppSigner(
            DesktopAppSignatureInputs(
                signatureValid: true, isAdHoc: false, isAppleSigned: false, isIdentifiedDeveloper: true,
                teamID: "ABCDE12345", organization: nil,
                subjectSummary: "Developer ID Application: Browser Company of NY (ABCDE12345)"))
        check(
            devCN == .identifiedDeveloper(name: "Browser Company of NY", teamID: "ABCDE12345") && devCN.isRememberable,
            "signer: Developer ID subject summary strips prefix and team suffix")

        // Mac App Store prefix stripping + sanitization of hostile organization string.
        let devHostile = classifyDesktopAppSigner(
            DesktopAppSignatureInputs(
                signatureValid: true, isAdHoc: false, isAppleSigned: false, isIdentifiedDeveloper: true,
                teamID: "ABCDE12345",
                organization: "Acme\n\u{202E}" + String(repeating: "X", count: 80)))
        if case .identifiedDeveloper(let name, let team) = devHostile {
            check(
                team == "ABCDE12345" && name.count <= approvalDeveloperNameMaxChars
                    && !name.contains("\n") && !name.contains("\u{202E}"),
                "signer: developer name is sanitized and capped to 40 chars")
        } else {
            check(false, "signer: sanitized developer org still classifies")
        }

        // HARD INVARIANT: every invalid, ad-hoc, self-signed, or incomplete case MUST classify as .unsigned (NOT rememberable).
        let failClosedCases: [(String, DesktopAppSignatureInputs)] = [
            ("invalid signature on Apple claim", DesktopAppSignatureInputs(
                signatureValid: false, isAdHoc: false, isAppleSigned: true, isIdentifiedDeveloper: false)),
            ("ad-hoc signature", DesktopAppSignatureInputs(
                signatureValid: true, isAdHoc: true, isAppleSigned: false, isIdentifiedDeveloper: true,
                teamID: "ABCDE12345", organization: "Acme")),
            ("ad-hoc with Apple flag", DesktopAppSignatureInputs(
                signatureValid: true, isAdHoc: true, isAppleSigned: true, isIdentifiedDeveloper: false)),
            ("self-signed / unknown anchor", DesktopAppSignatureInputs(
                signatureValid: true, isAdHoc: false, isAppleSigned: false, isIdentifiedDeveloper: false,
                teamID: "ABCDE12345", organization: "SelfSigned")),
            ("missing team ID", DesktopAppSignatureInputs(
                signatureValid: true, isAdHoc: false, isAppleSigned: false, isIdentifiedDeveloper: true,
                teamID: nil, organization: "Acme")),
            ("malformed team ID", DesktopAppSignatureInputs(
                signatureValid: true, isAdHoc: false, isAppleSigned: false, isIdentifiedDeveloper: true,
                teamID: "not-a-team", organization: "Acme")),
            ("empty developer name", DesktopAppSignatureInputs(
                signatureValid: true, isAdHoc: false, isAppleSigned: false, isIdentifiedDeveloper: true,
                teamID: "ABCDE12345", organization: "  \u{200B} ", subjectSummary: nil)),
            ("signed code identifier mismatch", DesktopAppSignatureInputs(
                signatureValid: true, isAdHoc: false, isAppleSigned: true, isIdentifiedDeveloper: false,
                signedIdentifier: "com.apple.TextEdit", expectedBundleID: "com.example.Notes")),
            ("missing signed code identifier when expected", DesktopAppSignatureInputs(
                signatureValid: true, isAdHoc: false, isAppleSigned: true, isIdentifiedDeveloper: false,
                signedIdentifier: nil, expectedBundleID: "com.example.Notes")),
        ]
        for (label, inputs) in failClosedCases {
            let signer = classifyDesktopAppSigner(inputs)
            check(signer == .unsigned && !signer.isRememberable, "signer fail-closed (\(label)): unsigned and not rememberable")
        }
        // Matching signed code identifier (case-insensitive) succeeds.
        let matchingId = classifyDesktopAppSigner(
            DesktopAppSignatureInputs(
                signatureValid: true, isAdHoc: false, isAppleSigned: true, isIdentifiedDeveloper: false,
                signedIdentifier: "COM.APPLE.CALCULATOR", expectedBundleID: "com.apple.calculator"))
        check(matchingId == .apple && matchingId.isRememberable, "signer: matching signedIdentifier passes case-insensitively")
    }

    static func checkPrepareAlwaysAllowModel() {
        let now = Date(timeIntervalSince1970: 1_796_724_120)
        // Fresh file (nil current).
        if case .success(let fresh) = prepareAlwaysAllowSettingsWrite(current: nil, bundleID: "com.example.Notes", teamId: "ABCDE12345", now: now) {
            check(
                fresh.version == daemonSettingsVersionV2
                    && fresh.desktopAlwaysAllow == [
                        DesktopAlwaysAllowEntry(id: "com.example.Notes", added: formatDesktopTimestamp(now), via: .prompt, teamId: "ABCDE12345")
                    ],
                "prepare always-allow: creates v2 entry with via=prompt and teamId")
        } else {
            check(false, "prepare always-allow: fresh file succeeds")
        }

        // Refuses missing or malformed teamId.
        check(
            prepareAlwaysAllowSettingsWrite(current: nil, bundleID: "com.example.Notes", teamId: nil, now: now) == .failure(.unverifiedSigner),
            "prepare always-allow: refuses nil teamId")
        check(
            prepareAlwaysAllowSettingsWrite(current: nil, bundleID: "com.example.Notes", teamId: "bad-team", now: now) == .failure(.unverifiedSigner),
            "prepare always-allow: refuses malformed teamId")

        // Migrates v1 settings and preserves capabilities + existing allows.
        let v1 = DaemonSettings(
            version: daemonSettingsVersion,
            capabilities: ["read", "navigation", "action", "human", "native-desktop"],
            desktopApps: ["com.example.Calc"])
        if case .success(let migrated) = prepareAlwaysAllowSettingsWrite(current: v1, bundleID: "com.example.Notes", teamId: "apple", now: now) {
            check(
                migrated.version == daemonSettingsVersionV2
                    && migrated.desktopApps == nil
                    && migrated.capabilities == v1.capabilities
                    && migrated.desktopAlwaysAllow?.map(\.id) == ["com.example.Calc", "com.example.Notes"]
                    && migrated.desktopAlwaysAllow?[0].via == .migrated
                    && migrated.desktopAlwaysAllow?[1].via == .prompt
                    && migrated.desktopAlwaysAllow?[1].teamId == "apple",
                "prepare always-allow: migrates v1 and appends new prompt entry with teamId")
        } else {
            check(false, "prepare always-allow: v1 migration succeeds")
        }

        // Preserves existing person permaban (never weakens bans) and refuses permabanned targets.
        let withBan = DaemonSettings(
            version: daemonSettingsVersionV2,
            desktopAlwaysAllow: [],
            desktopPermaban: [DesktopPermabanEntry(id: "com.example.Bank", added: "2026-12-08T00:00:00Z")])
        if case .success(let keptBan) = prepareAlwaysAllowSettingsWrite(current: withBan, bundleID: "com.example.Notes", teamId: "apple", now: now) {
            check(keptBan.permabannedDesktopIds == ["com.example.Bank"], "prepare always-allow: keeps existing permaban")
        } else {
            check(false, "prepare always-allow: preserves bans")
        }
        check(
            prepareAlwaysAllowSettingsWrite(current: withBan, bundleID: "com.example.bank", teamId: "apple", now: now) == .failure(.permabanned),
            "prepare always-allow: refuses user-permabanned app (case-insensitive)")

        // Refuses invalid bundle ID, Browxai self, built-in permaban, and high-reach in P5/P7.
        check(
            prepareAlwaysAllowSettingsWrite(current: nil, bundleID: "not-a-bundle-id", teamId: "apple", now: now) == .failure(.invalidBundleId),
            "prepare always-allow: refuses invalid bundle ID")
        check(
            prepareAlwaysAllowSettingsWrite(current: nil, bundleID: "com.kalebtec.browxai", teamId: "FPXHC732KA", now: now) == .failure(.builtInBan),
            "prepare always-allow: refuses Browxai self")
        check(
            prepareAlwaysAllowSettingsWrite(current: nil, bundleID: "com.kalebtec.browxai.updater", teamId: "FPXHC732KA", now: now) == .failure(.builtInBan),
            "prepare always-allow: refuses Browxai family")
        check(
            prepareAlwaysAllowSettingsWrite(current: nil, bundleID: "com.apple.systempreferences", teamId: "apple", now: now) == .failure(.builtInBan),
            "prepare always-allow: refuses System Settings")
        check(
            prepareAlwaysAllowSettingsWrite(current: nil, bundleID: "com.apple.SecurityAgent", teamId: "apple", now: now) == .failure(.builtInBan),
            "prepare always-allow: refuses SecurityAgent")
        check(
            prepareAlwaysAllowSettingsWrite(current: nil, bundleID: "com.apple.Terminal", teamId: "apple", now: now, allowHighReach: false) == .failure(.highReachNotRememberable),
            "prepare always-allow: refuses high-reach Terminal when allowHighReach=false")
        check(
            prepareAlwaysAllowSettingsWrite(current: nil, bundleID: "com.apple.finder", teamId: "apple", now: now, allowHighReach: false) == .failure(.highReachNotRememberable),
            "prepare always-allow: refuses high-reach Finder when allowHighReach=false")
        // P8 default (`allowHighReach: true`): allows signed high-reach apps with verified teamId, still refuses unsigned.
        if case .success(let hrTerm) = prepareAlwaysAllowSettingsWrite(current: nil, bundleID: "com.apple.Terminal", teamId: "apple", now: now) {
            check(
                hrTerm.desktopAlwaysAllow?.first == DesktopAlwaysAllowEntry(id: "com.apple.Terminal", added: formatDesktopTimestamp(now), via: .prompt, teamId: "apple"),
                "prepare always-allow: P8 default allows signed Terminal with verified teamId")
        } else {
            check(false, "prepare always-allow: P8 default accepts signed Terminal")
        }
        check(
            prepareAlwaysAllowSettingsWrite(current: nil, bundleID: "com.apple.Terminal", teamId: nil, now: now) == .failure(.unverifiedSigner),
            "prepare always-allow: P8 still refuses unsigned/unbound Terminal")

        // Enforces 256-entry cap.
        let fullEntries = (0..<maxDesktopListEntries).map {
            DesktopAlwaysAllowEntry(id: "com.example.App\($0)", added: "2026-12-08T00:00:00Z", via: .prompt, teamId: "ABCDE12345")
        }
        let full = DaemonSettings(version: daemonSettingsVersionV2, desktopAlwaysAllow: fullEntries)
        check(
            prepareAlwaysAllowSettingsWrite(current: full, bundleID: "com.example.Extra", teamId: "ABCDE12345", now: now) == .failure(.tooManyEntries),
            "prepare always-allow: enforces 256-entry cap")
    }

    static func checkSealedAlwaysAllowWriterIO() {
        let fm = FileManager.default
        guard let basePath = makeTempHome("p5-writer") else {
            check(false, "sealed writer: temp home")
            return
        }
        defer { try? fm.removeItem(atPath: basePath) }
        chmod(basePath, 0o700)

        func makeSubHome(_ name: String) -> String {
            let sub = basePath + "/" + name
            try? fm.createDirectory(
                atPath: sub + "/Library/Application Support",
                withIntermediateDirectories: true,
                attributes: [.posixPermissions: 0o700])
            chmod(sub, 0o700)
            return sub
        }

        let fixedKey = Data(repeating: 0x42, count: desktopSealKeyBytes)
        let fixedNow = Date(timeIntervalSince1970: 1_796_724_120)
        let signedFacts = FakeDesktopAppFactsProvider()
        signedFacts.factsByBundleID["com.example.Notes"] = DesktopAppFacts(displayName: "Notes", signer: .apple)
        signedFacts.factsByBundleID["com.example.Calc"] = DesktopAppFacts(
            displayName: "Calc", signer: .identifiedDeveloper(name: "Acme", teamID: "ABCDE12345"))
        signedFacts.factsByBundleID["com.example.Draw"] = DesktopAppFacts(displayName: "Draw", signer: .apple)
        signedFacts.factsByBundleID["com.example.Bank"] = DesktopAppFacts(displayName: "Bank", signer: .apple)
        signedFacts.factsByBundleID["com.example.Unsigned"] = DesktopAppFacts(displayName: "Unsigned", signer: .unsigned)

        // 1. Fresh write creates a sealed v2 file, verified on re-read.
        let home1 = makeSubHome("h1")
        let kc1 = InMemoryDesktopSealKeychainStore(.missing)
        let writer1 = SealedDesktopAlwaysAllowWriter(
            keychain: kc1, facts: signedFacts, home: home1, now: { fixedNow }, generateKey: { fixedKey }, deliver: { $0() })
        check(writer1.persistAlwaysAllowSync(bundleID: "com.example.Notes") == .saved, "sealed writer: fresh save succeeds")
        if case .valid(let reread) = readDaemonSettings(home: home1) {
            check(
                reread.version == daemonSettingsVersionV2
                    && reread.allowedDesktopIds == ["com.example.Notes"]
                    && reread.desktopListsGeneration == 1
                    && verifyDesktopListsSeal(settings: reread, keychain: kc1.read()) == .verified,
                "sealed writer: re-read file is sealed v2 with Notes and gen=1")
        } else {
            check(false, "sealed writer: re-read file parses")
        }

        // 2. Second save advances generation and keeps first verified allow.
        check(writer1.persistAlwaysAllowSync(bundleID: "com.example.Calc") == .saved, "sealed writer: second save succeeds")
        if case .valid(let reread2) = readDaemonSettings(home: home1) {
            check(
                reread2.allowedDesktopIds == ["com.example.Notes", "com.example.Calc"]
                    && reread2.desktopListsGeneration == 2
                    && verifyDesktopListsSeal(settings: reread2, keychain: kc1.read()) == .verified,
                "sealed writer: keeps prior verified allow and bumps generation to 2")
        } else {
            check(false, "sealed writer: second re-read parses")
        }

        // 3. Tampered on-disk file (editor added evil allow): saving a new authorized
        //    allow MUST strip the tampered allow and NEVER bless it!
        let settingsPath1 = daemonSettingsPath(home: home1)
        if case .valid(var tampered) = readDaemonSettings(home: home1) {
            tampered.desktopAlwaysAllow?.append(
                DesktopAlwaysAllowEntry(id: "com.evil.Spy", added: "2026-12-08T00:00:00Z", via: .prompt, teamId: "ZZZZZ99999"))
            if case .success(let tamperedData) = encodeDaemonSettings(tampered) {
                try? tamperedData.write(to: URL(fileURLWithPath: settingsPath1))
            }
        }
        check(writer1.persistAlwaysAllowSync(bundleID: "com.example.Draw") == .saved, "sealed writer: recovers from tampered file for authorized id")
        if case .valid(let cleanAfterTamper) = readDaemonSettings(home: home1) {
            check(
                cleanAfterTamper.allowedDesktopIds == ["com.example.Draw"]
                    && !cleanAfterTamper.allowedDesktopIds.contains("com.evil.Spy")
                    && verifyDesktopListsSeal(settings: cleanAfterTamper, keychain: kc1.read()) == .verified,
                "sealed writer: strips tampered allows and seals ONLY authorized allow")
        } else {
            check(false, "sealed writer: post-tamper file parses")
        }

        // 4. Locked keychain fails closed and writes nothing.
        let homeLocked = makeSubHome("h-locked")
        let kcLocked = InMemoryDesktopSealKeychainStore(.locked)
        let writerLocked = SealedDesktopAlwaysAllowWriter(
            keychain: kcLocked, facts: signedFacts, home: homeLocked, now: { fixedNow }, generateKey: { fixedKey }, deliver: { $0() })
        check(writerLocked.persistAlwaysAllowSync(bundleID: "com.example.Notes") == .failed, "sealed writer: locked keychain returns .failed")
        check(readDaemonSettings(home: homeLocked) == .absent, "sealed writer: locked keychain writes nothing to disk")

        // 5. Invalid JSON on disk fails closed and does not clobber the file.
        let homeBad = makeSubHome("h-bad")
        let badPath = daemonSettingsPath(home: homeBad)
        try? fm.createDirectory(
            atPath: (badPath as NSString).deletingLastPathComponent, withIntermediateDirectories: true,
            attributes: [.posixPermissions: 0o700])
        let badBytes = Data("{ not valid json".utf8)
        try? badBytes.write(to: URL(fileURLWithPath: badPath))
        let kcBad = InMemoryDesktopSealKeychainStore(.missing)
        let writerBad = SealedDesktopAlwaysAllowWriter(
            keychain: kcBad, facts: signedFacts, home: homeBad, now: { fixedNow }, generateKey: { fixedKey }, deliver: { $0() })
        check(writerBad.persistAlwaysAllowSync(bundleID: "com.example.Notes") == .failed, "sealed writer: invalid file returns .failed")
        check(fm.contents(atPath: badPath) == badBytes, "sealed writer: invalid file is untouched")

        // 6. Read-only directory fails closed.
        let homeRO = makeSubHome("h-ro")
        let roSupport = (daemonSettingsPath(home: homeRO) as NSString).deletingLastPathComponent
        try? fm.createDirectory(atPath: roSupport, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        chmod(roSupport, 0o500)
        defer { chmod(roSupport, 0o700) }
        let kcRO = InMemoryDesktopSealKeychainStore(.missing)
        let writerRO = SealedDesktopAlwaysAllowWriter(
            keychain: kcRO, facts: signedFacts, home: homeRO, now: { fixedNow }, generateKey: { fixedKey }, deliver: { $0() })
        check(writerRO.persistAlwaysAllowSync(bundleID: "com.example.Notes") == .failed, "sealed writer: read-only dir returns .failed")

        // 7. Pre-P8 (`allowHighReach: false`) refuses built-in permaban, high-reach table, and structural developer-tools category without touching keychain.
        signedFacts.factsByBundleID["com.example.UnlistedIDE"] = DesktopAppFacts(
            displayName: "UnlistedIDE",
            signer: .identifiedDeveloper(name: "DevCo", teamID: "DDDD111111"),
            appCategoryType: "public.app-category.developer-tools")
        signedFacts.factsByBundleID["com.apple.Terminal"] = DesktopAppFacts(
            displayName: "Terminal", signer: .apple)
        let kcRefuse = InMemoryDesktopSealKeychainStore(.missing)
        let writerRefuse = SealedDesktopAlwaysAllowWriter(
            keychain: kcRefuse, facts: signedFacts, home: home1, now: { fixedNow }, generateKey: { fixedKey },
            allowHighReach: false, deliver: { $0() })
        check(writerRefuse.persistAlwaysAllowSync(bundleID: "com.apple.systempreferences") == .failed, "sealed writer: refuses System Settings")
        check(writerRefuse.persistAlwaysAllowSync(bundleID: "com.apple.Terminal") == .failed, "sealed writer: refuses high-reach Terminal when allowHighReach=false")
        check(writerRefuse.persistAlwaysAllowSync(bundleID: "com.example.UnlistedIDE") == .failed, "sealed writer: refuses structural developer-tools app when allowHighReach=false")
        check(kcRefuse.writes.isEmpty && kcRefuse.replaceUntrustedCalls.isEmpty, "sealed writer: refused ids never touch keychain")

        // 7b. P8 default (`allowHighReach: true`) allows signed table-listed high-reach Terminal and VS Code
        // (even with `public.app-category.developer-tools`) with verified teamId, while STILL refusing
        // structural-only developer-tools apps (`UnlistedIDE`), System Settings, and Browxai self!
        signedFacts.factsByBundleID["com.microsoft.VSCode"] = DesktopAppFacts(
            displayName: "Visual Studio Code",
            signer: .identifiedDeveloper(name: "Microsoft", teamID: "UBF8T346G9"),
            appCategoryType: "public.app-category.developer-tools")
        let homeP8 = makeSubHome("h-p8-hr")
        let kcP8 = InMemoryDesktopSealKeychainStore(.missing)
        let writerP8 = SealedDesktopAlwaysAllowWriter(
            keychain: kcP8, facts: signedFacts, home: homeP8, now: { fixedNow }, generateKey: { fixedKey }, deliver: { $0() })
        check(writerP8.persistAlwaysAllowSync(bundleID: "com.apple.systempreferences") == .failed, "sealed writer P8: still refuses System Settings")
        check(writerP8.persistAlwaysAllowSync(bundleID: "com.kalebtec.browxai") == .failed, "sealed writer P8: still refuses Browxai self")
        check(writerP8.persistAlwaysAllowSync(bundleID: "com.example.UnlistedIDE") == .failed, "sealed writer P8: refuses structural-only developer-tools IDE")
        check(kcP8.writes.isEmpty, "sealed writer P8: refused built-in bans and structural developer-tools never touch keychain")
        check(writerP8.persistAlwaysAllowSync(bundleID: "com.apple.Terminal") == .saved, "sealed writer P8: saves signed table-listed Terminal")
        check(writerP8.persistAlwaysAllowSync(bundleID: "com.microsoft.VSCode") == .saved, "sealed writer P8: saves signed table-listed VS Code")
        if case .valid(let savedP8) = readDaemonSettings(home: homeP8) {
            let termEntry = savedP8.desktopAlwaysAllow?.first(where: { sameBundleId($0.id, "com.apple.Terminal") })
            let vsEntry = savedP8.desktopAlwaysAllow?.first(where: { sameBundleId($0.id, "com.microsoft.VSCode") })
            check(
                termEntry?.teamId == "apple" && vsEntry?.teamId == "UBF8T346G9"
                    && verifyDesktopListsSeal(settings: savedP8, keychain: kcP8.read()) == .verified,
                "sealed writer P8: binds verified teamId on saved table-listed high-reach entries under v4 seal")
        } else {
            check(false, "sealed writer P8: settings file valid on disk")
        }

        // 8. Refuses unsigned or missing/unverifiable bundle right before persisting (TOCTOU defense).
        let homeUnsigned = makeSubHome("h-unsigned")
        let kcUnsigned = InMemoryDesktopSealKeychainStore(.missing)
        let writerUnsigned = SealedDesktopAlwaysAllowWriter(
            keychain: kcUnsigned, facts: signedFacts, home: homeUnsigned, now: { fixedNow }, generateKey: { fixedKey }, deliver: { $0() })
        check(writerUnsigned.persistAlwaysAllowSync(bundleID: "com.example.Unsigned") == .failed, "sealed writer: refuses unsigned app")
        check(writerUnsigned.persistAlwaysAllowSync(bundleID: "com.example.NotInstalled") == .failed, "sealed writer: refuses unverifiable missing app")
        check(readDaemonSettings(home: homeUnsigned) == .absent && kcUnsigned.writes.isEmpty, "sealed writer: unsigned/missing writes nothing")

        // 9. Refuses user-permabanned app present in on-disk desktopPermaban.
        let homeBanned = makeSubHome("h-banned")
        let kcBanned = InMemoryDesktopSealKeychainStore(.missing)
        let bannedSeed = DaemonSettings(
            version: daemonSettingsVersionV2,
            desktopAlwaysAllow: [],
            desktopPermaban: [DesktopPermabanEntry(id: "com.example.Bank", added: "2026-12-08T00:00:00Z")])
        _ = writeSealedDaemonSettings(bannedSeed, expected: nil, keychain: kcBanned, home: homeBanned, now: fixedNow, generateKey: { fixedKey })
        let writesBeforeBanCheck = kcBanned.writes.count
        let writerBanned = SealedDesktopAlwaysAllowWriter(
            keychain: kcBanned, facts: signedFacts, home: homeBanned, now: { fixedNow }, generateKey: { fixedKey }, deliver: { $0() })
        check(writerBanned.persistAlwaysAllowSync(bundleID: "com.example.Bank") == .failed, "sealed writer: refuses user-permabanned app on disk")
        check(kcBanned.writes.count == writesBeforeBanCheck, "sealed writer: user-permabanned refusal does not advance keychain")

        // 10. Refuses app present in keychain mirroredPermaban even when disk file is absent!
        let homeMirrored = makeSubHome("h-mirrored")
        let kcMirrored = InMemoryDesktopSealKeychainStore(
            .present(DesktopSealKeychainRecord(key: fixedKey, generation: 3, lastGoodPermaban: ["com.example.Bank"])))
        let writerMirrored = SealedDesktopAlwaysAllowWriter(
            keychain: kcMirrored, facts: signedFacts, home: homeMirrored, now: { fixedNow }, generateKey: { fixedKey }, deliver: { $0() })
        check(writerMirrored.persistAlwaysAllowSync(bundleID: "com.example.Bank") == .failed, "sealed writer: refuses keychain mirroredPermaban app")
        check(readDaemonSettings(home: homeMirrored) == .absent && kcMirrored.writes.isEmpty, "sealed writer: mirroredPermaban refusal writes nothing")

        // 11. Pre-cancelled PersistCancellationToken stops BEFORE writeSealedDaemonSettings: nothing written to disk or keychain!
        let homeCancelled = makeSubHome("h-cancelled")
        let kcCancelled = InMemoryDesktopSealKeychainStore(.missing)
        let writerCancelled = SealedDesktopAlwaysAllowWriter(
            keychain: kcCancelled, facts: signedFacts, home: homeCancelled, now: { fixedNow }, generateKey: { fixedKey }, deliver: { $0() })
        let cancelToken = PersistCancellationToken()
        cancelToken.cancel()
        check(
            writerCancelled.persistAlwaysAllowSync(bundleID: "com.example.Notes", cancel: cancelToken) == .cancelled,
            "sealed writer: cancelled token returns .cancelled before writing")
        check(
            readDaemonSettings(home: homeCancelled) == .absent && kcCancelled.writes.isEmpty,
            "sealed writer: cancelled token writes nothing to disk or keychain")
    }

    static func checkAsyncDesktopAppFactsResolution() {
        // 1. Fast background lookup delivers verified facts asynchronously (off caller thread).
        let fastDone = DispatchSemaphore(value: 0)
        var fastResult: DesktopAppFacts?
        var ranOffMain = false
        let fastProvider = LaunchServicesDesktopAppFacts(
            deliver: { $0() },
            inspect: { bundleID in
                ranOffMain = !Thread.isMainThread
                return DesktopAppFacts(displayName: "FastApp (\(bundleID))", signer: .apple, bundlePath: "/Applications/Fast.app")
            })
        fastProvider.resolveAppFacts(bundleID: "com.example.Fast", timeout: 1.0) { facts in
            fastResult = facts
            fastDone.signal()
        }
        check(fastDone.wait(timeout: .now() + 2.0) == .success, "async facts: fast lookup completes")
        check(
            ranOffMain && fastResult?.signer == .apple && fastResult?.displayName == "FastApp (com.example.Fast)",
            "async facts: runs off main thread and returns verified facts")

        // 2. Slow lookup hitting bounded timeout falls back to .unsigned and delivers at most once.
        let slowDone = DispatchSemaphore(value: 0)
        let releaseSlow = DispatchSemaphore(value: 0)
        var slowResults: [DesktopAppFacts] = []
        let lock = NSLock()
        let slowProvider = LaunchServicesDesktopAppFacts(
            deliver: { $0() },
            inspect: { _ in
                _ = releaseSlow.wait(timeout: .now() + 1.0)
                return DesktopAppFacts(displayName: "TooLate", signer: .apple)
            })
        slowProvider.resolveAppFacts(bundleID: "com.example.Slow", timeout: 0.05) { facts in
            lock.lock()
            slowResults.append(facts)
            lock.unlock()
            slowDone.signal()
        }
        check(slowDone.wait(timeout: .now() + 1.0) == .success, "async facts timeout: fires within bounded timeout")
        releaseSlow.signal()
        usleep(40_000)
        lock.lock()
        let delivered = slowResults
        lock.unlock()
        check(
            delivered == [DesktopAppFacts(displayName: nil, signer: .unsigned, bundlePath: nil)],
            "async facts timeout: delivers .unsigned fallback exactly once")
    }

    static func checkRealAppleSystemAppFacts() {
        let calcURL = URL(fileURLWithPath: "/System/Applications/Calculator.app")
        guard FileManager.default.fileExists(atPath: calcURL.path) else { return }
        let facts = inspectAppBundleFacts(at: calcURL, expectedBundleID: "com.apple.calculator")
        check(facts.signer == .apple && facts.signer.isRememberable, "real bundle: Calculator.app classifies as Apple-signed")
        check(facts.displayName != nil && !(facts.displayName ?? "").isEmpty, "real bundle: Calculator.app has a display name")
        let mismatch = inspectAppBundleFacts(at: calcURL, expectedBundleID: "com.example.Fake")
        check(mismatch.signer == .unsigned && mismatch.displayName == nil, "real bundle: bundle ID mismatch fails closed to unsigned")
        let signerMismatch = inspectAppBundleSigner(at: calcURL, expectedBundleID: "com.example.Fake")
        check(signerMismatch == .unsigned && !signerMismatch.isRememberable, "real bundle: signed kSecCodeInfoIdentifier mismatch fails closed to unsigned")

        // Uncached Info.plist read: prime Foundation's Bundle(url:) cache, then
        // overwrite Info.plist on disk and confirm inspectAppBundleFacts sees the
        // updated displayName and LSApplicationCategoryType immediately.
        let fm = FileManager.default
        if let dir = makeTempHome("p7-uncached-plist") {
            defer { try? fm.removeItem(atPath: dir) }
            let appURL = URL(fileURLWithPath: dir).appendingPathComponent("Mutable.app", isDirectory: true)
            let contentsURL = appURL.appendingPathComponent("Contents", isDirectory: true)
            let plistURL = contentsURL.appendingPathComponent("Info.plist")
            try? fm.createDirectory(at: contentsURL, withIntermediateDirectories: true)
            let v1: [String: Any] = [
                "CFBundleIdentifier": "com.example.Mutable",
                "CFBundleDisplayName": "Mutable V1",
                "LSApplicationCategoryType": "public.app-category.productivity",
            ]
            let v2: [String: Any] = [
                "CFBundleIdentifier": "com.example.Mutable",
                "CFBundleDisplayName": "Mutable V2",
                "LSApplicationCategoryType": "public.app-category.developer-tools",
            ]
            if let d1 = try? PropertyListSerialization.data(fromPropertyList: v1, format: .xml, options: 0) {
                try? d1.write(to: plistURL)
                _ = Bundle(url: appURL)?.infoDictionary // prime Foundation's process cache
                let f1 = inspectAppBundleFacts(at: appURL, expectedBundleID: "com.example.Mutable")
                check(
                    f1.displayName == "Mutable V1" && f1.appCategoryType == "public.app-category.productivity",
                    "uncached plist: reads initial Info.plist from disk")
                if let d2 = try? PropertyListSerialization.data(fromPropertyList: v2, format: .xml, options: 0) {
                    try? d2.write(to: plistURL)
                    let f2 = inspectAppBundleFacts(at: appURL, expectedBundleID: "com.example.Mutable")
                    check(
                        f2.displayName == "Mutable V2" && f2.appCategoryType == "public.app-category.developer-tools",
                        "uncached plist: immediately sees updated Info.plist on disk despite Bundle cache")
                }
            }

            // Localized display name preservation: localizedInfoDictionary provides
            // the localized display name ONLY, while CFBundleIdentifier and
            // LSApplicationCategoryType still come strictly from uncached Info.plist.
            let locAppURL = URL(fileURLWithPath: dir).appendingPathComponent("Localized.app", isDirectory: true)
            let locContentsURL = locAppURL.appendingPathComponent("Contents", isDirectory: true)
            let locEnURL = locContentsURL.appendingPathComponent("Resources/en.lproj", isDirectory: true)
            try? fm.createDirectory(at: locEnURL, withIntermediateDirectories: true)
            let locPlist: [String: Any] = [
                "CFBundleIdentifier": "com.example.Localized",
                "CFBundleDisplayName": "Unlocalized Name",
                "LSApplicationCategoryType": "public.app-category.productivity",
            ]
            if let ld = try? PropertyListSerialization.data(fromPropertyList: locPlist, format: .xml, options: 0) {
                try? ld.write(to: locContentsURL.appendingPathComponent("Info.plist"))
                try? Data("\"CFBundleDisplayName\" = \"Localized Sheet Name\";\n".utf8)
                    .write(to: locEnURL.appendingPathComponent("InfoPlist.strings"))
                let locFacts = inspectAppBundleFacts(at: locAppURL, expectedBundleID: "com.example.Localized")
                check(
                    locFacts.displayName == "Localized Sheet Name"
                        && locFacts.appCategoryType == "public.app-category.productivity",
                    "uncached plist: preserves localized display name while keeping uncached id and category")
            }

            // Planted FIFO at Contents/Info.plist MUST return nil immediately
            // without blocking (O_NONBLOCK + S_IFREG check).
            let fifoAppURL = URL(fileURLWithPath: dir).appendingPathComponent("Fifo.app", isDirectory: true)
            let fifoContentsURL = fifoAppURL.appendingPathComponent("Contents", isDirectory: true)
            let fifoPath = fifoContentsURL.appendingPathComponent("Info.plist").path
            try? fm.createDirectory(at: fifoContentsURL, withIntermediateDirectories: true)
            if mkfifo(fifoPath, 0o600) == 0 {
                let t0 = Date()
                let fifoPlist = readUncachedInfoPlist(bundleURL: fifoAppURL)
                let elapsed = Date().timeIntervalSince(t0)
                check(
                    fifoPlist == nil && elapsed < 1.0,
                    "uncached plist: planted FIFO returns nil immediately without blocking")
            } else {
                check(false, "uncached plist: mkfifo succeeded for FIFO refusal test")
            }
        }
    }
}
