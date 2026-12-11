// Local self-check for RFC 0025 Slice P6:
// - `desktop-app-usage.json` pure model (status-desktop-usage-model.swift)
// - Safe atomic usage file IO (`O_NOFOLLOW`, 0600, symlink refusal, size & entry caps)
//   and `DesktopOpenNoticeCoordinator` (status-desktop-usage-io.swift)
// - Passive notice sanitization & en/es localization (no raw bundle IDs or control chars)
// - `SealedDesktopAlwaysAllowWriter` `onListsWritten` live-update hook
//
// Part of status-model-check.swift. Not compiled into Browxai.app.

import Darwin
import Foundation

private final class UsageTestFactsProvider: DesktopAppFactsProvider {
    let byId: [String: DesktopAppFacts]
    init(_ byId: [String: DesktopAppFacts]) { self.byId = byId }
    func appFacts(bundleID: String) -> DesktopAppFacts {
        byId[bundleID.lowercased()] ?? DesktopAppFacts()
    }
}

extension StatusModelCheck {
    static func checkDesktopUsageAndNotices() {
        checkDesktopUsagePureModel()
        checkDesktopPassiveNotices()
        checkDesktopUsageSafeIO()
        checkDesktopOpenNoticeCoordinator()
        checkLiveDesktopListsFilteringAndSync()
        checkDesktopUsageWriteCoalescing()
    }

    static func checkDesktopUsagePureModel() {
        let baseDate = Date(timeIntervalSince1970: 1_765_200_000)
        guard let first = recordDesktopAppUse(nil, bundleID: "com.example.Notes", at: baseDate) else {
            check(false, "usage model: records valid bundle ID")
            return
        }
        check(first.version == desktopUsageVersion, "usage model: version is 1")
        check(first.apps.count == 1 && first.apps["com.example.notes"] == formatDesktopTimestamp(baseDate), "usage model: normalizes bundle ID to lowercase")

        // Round-trip encode -> parse.
        guard let encoded = encodeDesktopAppUsage(first),
            case .success(let reparsed) = parseDesktopAppUsage(encoded)
        else {
            check(false, "usage model: round-trip encode/parse")
            return
        }
        check(reparsed == first, "usage model: round-trip equality")

        // Rejects invalid, padded, control-char, Browxai self, and built-in banned IDs.
        for bad in [
            "",
            "not-a-bundle",
            " com.example.notes",
            "com.example.notes\n",
            "com.kalebtec.browxai",
            "com.kalebtec.browxai.desktop-helper",
            "com.apple.systempreferences",
            "com.apple.SecurityAgent",
        ] {
            check(recordDesktopAppUse(first, bundleID: bad, at: baseDate) == nil, "usage model: refuses \(bad.debugDescription)")
        }

        // Bounded entry cap (256): adding entry 257 evicts the oldest timestamp.
        var usage: DesktopAppUsage? = nil
        for i in 0..<desktopUsageMaxEntries {
            let t = Date(timeIntervalSince1970: 1_700_000_000 + Double(i * 60))
            usage = recordDesktopAppUse(usage, bundleID: "com.example.app\(i)", at: t)
        }
        check(usage?.apps.count == desktopUsageMaxEntries, "usage model: holds 256 entries")
        let newest = Date(timeIntervalSince1970: 1_800_000_000)
        let capped = recordDesktopAppUse(usage, bundleID: "com.example.newest", at: newest)
        check(capped?.apps.count == desktopUsageMaxEntries, "usage model: stays bounded at 256 entries")
        check(capped?.apps["com.example.app0"] == nil, "usage model: evicts oldest entry app0")
        check(capped?.apps["com.example.newest"] == formatDesktopTimestamp(newest), "usage model: retains newest entry")
        check(capped?.apps["com.example.app1"] != nil, "usage model: retains second-oldest entry app1")

        // Strict parse rejections: unknown key, wrong version, bad timestamp, built-in ban, >256 entries.
        check(
            parseDesktopAppUsage(Data("{\"version\":1,\"apps\":{},\"extra\":1}".utf8)) == .failure(.unknownKeys),
            "usage parse: rejects unknown top-level key")
        check(
            parseDesktopAppUsage(Data("{\"version\":2,\"apps\":{}}".utf8)) == .failure(.unsupportedVersion),
            "usage parse: rejects wrong version")
        check(
            parseDesktopAppUsage(Data("{\"version\":true,\"apps\":{}}".utf8)) == .failure(.unsupportedVersion),
            "usage parse: rejects boolean version")
        check(
            parseDesktopAppUsage(Data("{\"version\":1,\"apps\":{\"com.example.a\":\"not-a-date\"}}".utf8)) == .failure(.invalidEntry),
            "usage parse: rejects bad timestamp")
        check(
            parseDesktopAppUsage(Data("{\"version\":1,\"apps\":{\"com.kalebtec.browxai\":\"2026-12-08T10:00:00Z\"}}".utf8)) == .failure(.invalidEntry),
            "usage parse: rejects Browxai self")
        check(
            parseDesktopAppUsage(Data("{\"version\":1,\"apps\":{\"com.apple.systempreferences\":\"2026-12-08T10:00:00Z\"}}".utf8)) == .failure(.invalidEntry),
            "usage parse: rejects built-in ban")
        var overDict: [String: String] = [:]
        for i in 0...desktopUsageMaxEntries { overDict["com.example.o\(i)"] = "2026-12-08T10:00:00Z" }
        if let overData = try? JSONSerialization.data(withJSONObject: ["version": 1, "apps": overDict]) {
            check(parseDesktopAppUsage(overData) == .failure(.tooManyEntries), "usage parse: rejects >256 entries")
        }
    }

    static func checkDesktopPassiveNotices() {
        let en = AppStrings.fromTable(readStringsTable("macos/launcher/en.lproj/Localizable.strings"))
        let es = AppStrings.fromTable(readStringsTable("macos/launcher/es.lproj/Localizable.strings"))

        // R4 normal saved allow: no passive notice.
        let r4 = OperatorDesktopOpenNotice(app: "com.example.notes", via: .alwaysAllow)
        check(!desktopOpenNeedsPassiveNotice(r4), "passive notice: R4 normal app needs no passive notice")
        check(
            buildDesktopOpenPassiveNotice(r4, facts: DesktopAppFacts(displayName: "Notes"), strings: en) == nil,
            "passive notice: R4 returns nil")

        // R5 high-reach saved allow: localized passive notice in en and es.
        let r5 = OperatorDesktopOpenNotice(app: "company.thebrowser.Browser", via: .alwaysAllowHighReach)
        check(desktopOpenNeedsPassiveNotice(r5), "passive notice: R5 high-reach needs passive notice")
        let enLine = buildDesktopOpenPassiveNotice(r5, facts: DesktopAppFacts(displayName: "Arc"), strings: en) ?? ""
        let esLine = buildDesktopOpenPassiveNotice(r5, facts: DesktopAppFacts(displayName: "Arc"), strings: es) ?? ""
        check(enLine == "An AI agent opened Arc without asking (it is on your list).", "passive notice: English R5 copy")
        check(esLine == "Un agente de IA abrió Arc sin preguntar (está en tu lista).", "passive notice: Spanish R5 copy")

        // Defense in depth: high-reach bundle ID still shows passive notice even if via says always-allow.
        let spoofedVia = OperatorDesktopOpenNotice(app: "com.apple.Terminal", via: .alwaysAllow)
        check(desktopOpenNeedsPassiveNotice(spoofedVia), "passive notice: high-reach app triggers passive notice regardless of via")

        // Missing name, control chars, or bundle-id-shaped name NEVER expose raw bundle IDs or control chars.
        let missingName = buildDesktopOpenPassiveNotice(r5, facts: DesktopAppFacts(displayName: nil), strings: en) ?? ""
        check(
            missingName.contains("an unnamed app") && !missingName.contains("company.thebrowser.Browser"),
            "passive notice: nil displayName uses fallback and hides bundle ID")
        let bundleSpoof = buildDesktopOpenPassiveNotice(
            r5, facts: DesktopAppFacts(displayName: "company.thebrowser.Browser"), strings: en) ?? ""
        check(
            bundleSpoof.contains("an unnamed app") && !bundleSpoof.contains("company.thebrowser.Browser"),
            "passive notice: bundle-ID-shaped displayName falls back")
        let ctrlName = buildDesktopOpenPassiveNotice(
            r5, facts: DesktopAppFacts(displayName: "Arc\u{0007}\n\r\tBrowser"), strings: en) ?? ""
        check(
            !operatorHasControlChar(ctrlName) && ctrlName.contains("Arc Browser"),
            "passive notice: control chars stripped cleanly")

        // P8 structured passive notice payload: localized status-item feedback + notification content in en & es.
        if let enPayload = buildDesktopOpenPassiveNoticePayload(
            r5, facts: DesktopAppFacts(displayName: "Arc"), strings: en)
        {
            check(
                enPayload.appName == "Arc"
                    && enPayload.message == "An AI agent opened Arc without asking (it is on your list)."
                    && enPayload.actionTitle == "Open Settings"
                    && enPayload.notificationTitle == "Browxai"
                    && enPayload.notificationBody == enPayload.message
                    && enPayload.feedback == ActionFeedback(
                        message: enPayload.message,
                        actionTitle: "Open Settings",
                        action: .openDesktopAppsSettings),
                "passive notice P8: English payload carries status-item feedback and notification content")
        } else {
            check(false, "passive notice P8: English payload built")
        }
        if let esPayload = buildDesktopOpenPassiveNoticePayload(
            r5, facts: DesktopAppFacts(displayName: "Terminal"), strings: es)
        {
            check(
                esPayload.message == "Un agente de IA abrió Terminal sin preguntar (está en tu lista)."
                    && esPayload.actionTitle == "Abrir Ajustes"
                    && !esPayload.message.contains("com.apple.Terminal"),
                "passive notice P8: Spanish payload localized cleanly")
        } else {
            check(false, "passive notice P8: Spanish payload built")
        }
        check(
            buildDesktopOpenPassiveNoticePayload(r4, facts: DesktopAppFacts(displayName: "Notes"), strings: en) == nil,
            "passive notice P8: R4 normal open produces nil payload")
    }

    static func checkDesktopUsageSafeIO() {
        let fm = FileManager.default
        let tempRoot = fm.temporaryDirectory.appendingPathComponent(
            "browxai-usage-check-\(UUID().uuidString)", isDirectory: true)
        let fakeHome = tempRoot.appendingPathComponent("home", isDirectory: true)
        let appSupport = fakeHome.appendingPathComponent("Library/Application Support", isDirectory: true)
        do {
            try fm.createDirectory(at: appSupport, withIntermediateDirectories: true, attributes: nil)
        } catch {
            check(false, "usage IO: create temp home failed: \(error)")
            return
        }
        defer { try? fm.removeItem(at: tempRoot) }
        let home = fakeHome.path

        // 1. Creates Browxai dir (0700) and desktop-app-usage.json (0600), records timestamp.
        let t1 = Date(timeIntervalSince1970: 1_765_200_100)
        let w1 = writeDesktopAppUsage(recording: "com.example.Notes", at: t1, home: home)
        if case .written(let u1) = w1 {
            check(u1.apps == ["com.example.notes": formatDesktopTimestamp(t1)], "usage IO: first write records Notes")
        } else {
            check(false, "usage IO: first write failed: \(w1)")
        }

        let usageFile = desktopUsagePath(home: home)
        let usageDir = (usageFile as NSString).deletingLastPathComponent
        var dst = stat()
        check(lstat(usageDir, &dst) == 0 && (dst.st_mode & 0o777) == 0o700, "usage IO: directory mode is 0700")
        var fst = stat()
        check(lstat(usageFile, &fst) == 0 && (fst.st_mode & 0o777) == 0o600, "usage IO: file mode is 0600")
        check(readDesktopAppUsage(home: home)?.apps == ["com.example.notes": formatDesktopTimestamp(t1)], "usage IO: read back matches")

        // 2. Second write preserves first app and adds second app atomically.
        let t2 = Date(timeIntervalSince1970: 1_765_200_200)
        let w2 = writeDesktopAppUsage(recording: "com.example.Mail", at: t2, home: home)
        if case .written(let u2) = w2 {
            check(
                u2.apps == [
                    "com.example.notes": formatDesktopTimestamp(t1),
                    "com.example.mail": formatDesktopTimestamp(t2),
                ],
                "usage IO: second write merges with existing apps")
        } else {
            check(false, "usage IO: second write failed: \(w2)")
        }

        // 3. Corrupt JSON on regular user-owned file self-heals cleanly.
        try? Data("{not-json".utf8).write(to: URL(fileURLWithPath: usageFile))
        let t3 = Date(timeIntervalSince1970: 1_765_200_300)
        if case .written(let u3) = writeDesktopAppUsage(recording: "com.example.Calc", at: t3, home: home) {
            check(u3.apps == ["com.example.calc": formatDesktopTimestamp(t3)], "usage IO: corrupt regular file self-heals")
        } else {
            check(false, "usage IO: corrupt file recovery failed")
        }

        // 4. Oversized file (> 64 KiB) is refused untouched.
        let big = Data(repeating: 0x20, count: desktopUsageMaxBytes + 10)
        try? big.write(to: URL(fileURLWithPath: usageFile))
        check(
            writeDesktopAppUsage(recording: "com.example.Notes", at: t3, home: home) == .refused("unsafe-target"),
            "usage IO: oversized file refused untouched")
        check((try? Data(contentsOf: URL(fileURLWithPath: usageFile)))?.count == big.count, "usage IO: oversized file left intact")

        // 5. Symlink target is refused and never followed or overwritten.
        let outside = tempRoot.appendingPathComponent("victim.txt")
        let sentinel = Data("untouched".utf8)
        try? sentinel.write(to: outside)
        unlink(usageFile)
        try? fm.createSymbolicLink(atPath: usageFile, withDestinationPath: outside.path)
        check(
            writeDesktopAppUsage(recording: "com.example.Notes", at: t3, home: home) == .refused("unsafe-target"),
            "usage IO: symlink target refused")
        check((try? Data(contentsOf: outside)) == sentinel, "usage IO: symlink victim untouched")
        check(readDesktopAppUsage(home: home) == nil, "usage IO: symlink unreadable by reader")

        // 6. Symlink Browxai directory is refused.
        let symHome = tempRoot.appendingPathComponent("sym-home", isDirectory: true)
        let symSupport = symHome.appendingPathComponent("Library/Application Support", isDirectory: true)
        let outsideDir = tempRoot.appendingPathComponent("outside-dir", isDirectory: true)
        try? fm.createDirectory(at: symSupport, withIntermediateDirectories: true, attributes: nil)
        try? fm.createDirectory(at: outsideDir, withIntermediateDirectories: true, attributes: nil)
        try? fm.createSymbolicLink(
            atPath: symSupport.appendingPathComponent("Browxai").path,
            withDestinationPath: outsideDir.path)
        check(
            writeDesktopAppUsage(recording: "com.example.Notes", at: t3, home: symHome.path) == .refused("untrusted-directory"),
            "usage IO: symlink directory refused")
    }

    static func checkDesktopOpenNoticeCoordinator() {
        let fm = FileManager.default
        let tempRoot = fm.temporaryDirectory.appendingPathComponent(
            "browxai-notice-coord-\(UUID().uuidString)", isDirectory: true)
        let appSupport = tempRoot.appendingPathComponent("Library/Application Support", isDirectory: true)
        try? fm.createDirectory(at: appSupport, withIntermediateDirectories: true, attributes: nil)
        defer { try? fm.removeItem(at: tempRoot) }

        let en = AppStrings.fromTable(readStringsTable("macos/launcher/en.lproj/Localizable.strings"))
        let facts = UsageTestFactsProvider([
            "com.example.notes": DesktopAppFacts(displayName: "Notes", signer: .apple),
            "company.thebrowser.browser": DesktopAppFacts(
                displayName: "Arc", signer: .identifiedDeveloper(name: "The Browser Company", teamID: "ABCDE12345")),
        ])
        final class FakeUserNotifier: DesktopOpenUserNotifier {
            var posted: [DesktopOpenPassiveNotice] = []
            func postPassiveNotice(_ notice: DesktopOpenPassiveNotice) {
                posted.append(notice)
            }
        }
        let userNotifier = FakeUserNotifier()
        var passivePayloads: [DesktopOpenPassiveNotice] = []
        var notices: [String] = []
        var usageWrites = 0
        var clock = Date(timeIntervalSince1970: 1_765_201_000)
        let coord = DesktopOpenNoticeCoordinator(
            facts: facts,
            strings: en,
            now: { clock },
            home: tempRoot.path,
            minWriteInterval: 60,
            recordUsage: { bundleID, stamp in
                usageWrites += 1
                return writeDesktopAppUsage(recording: bundleID, at: stamp, home: tempRoot.path)
            },
            deliver: { $0() },
            notifier: userNotifier,
            onPassiveNotice: { passivePayloads.append($0) },
            onNotice: { notices.append($0) })

        // R4 normal open: records usage, emits NO passive notice and NO user notification.
        coord.handle(OperatorDesktopOpenNotice(app: "com.example.notes", via: .alwaysAllow))
        coord.drain()
        check(notices.isEmpty && passivePayloads.isEmpty && userNotifier.posted.isEmpty, "notice coordinator: R4 emits no passive notice or notification")
        check(
            readDesktopAppUsage(home: tempRoot.path)?.apps["com.example.notes"] == formatDesktopTimestamp(clock),
            "notice coordinator: R4 records usage timestamp")

        // R5 high-reach open repeated 3 times within 5 seconds:
        // Disk usage write coalesces to ONCE (within 60s), while BOTH status-item notice AND user notification fire ALL 3 TIMES!
        let firstArcStamp = clock
        let writesBeforeArc = usageWrites
        for offset in [0.0, 2.0, 5.0] {
            clock = firstArcStamp.addingTimeInterval(offset)
            coord.handle(OperatorDesktopOpenNotice(app: "company.thebrowser.Browser", via: .alwaysAllowHighReach))
        }
        coord.drain()
        check(usageWrites == writesBeforeArc + 1, "notice coordinator P8: 60s disk-write coalescing still limits disk writes")
        check(
            notices.count == 3 && passivePayloads.count == 3 && userNotifier.posted.count == 3,
            "notice coordinator P8: passive status line and macOS notification fire on EVERY R5 open (never suppressed by 60s coalescer)")
        check(
            userNotifier.posted.allSatisfy {
                $0.notificationBody == "An AI agent opened Arc without asking (it is on your list)."
                    && $0.actionTitle == "Open Settings"
                    && !$0.notificationBody.contains("company.thebrowser.Browser")
            },
            "notice coordinator P8: notifications carry sanitized display name and Open Settings action")
        check(
            readDesktopAppUsage(home: tempRoot.path)?.apps["company.thebrowser.browser"] == formatDesktopTimestamp(firstArcStamp),
            "notice coordinator: R5 records usage timestamp")

        // Built-in banned app is ignored completely.
        coord.handle(OperatorDesktopOpenNotice(app: "com.kalebtec.browxai", via: .alwaysAllowHighReach))
        coord.drain()
        check(notices.count == 3 && userNotifier.posted.count == 3, "notice coordinator: built-in banned app emits no notice or notification")
        check(
            readDesktopAppUsage(home: tempRoot.path)?.apps["com.kalebtec.browxai"] == nil,
            "notice coordinator: built-in banned app never written to usage file")

        // SealedDesktopAlwaysAllowWriter invokes onListsWritten only after verified sealed persistence.
        let kc = InMemoryDesktopSealKeychainStore(.missing)
        let fixedKey = Data(repeating: 0x42, count: desktopSealKeyBytes)
        let fixedDate = firstArcStamp
        var pushed: [OperatorDesktopLists] = []
        let writer = SealedDesktopAlwaysAllowWriter(
            keychain: kc,
            facts: facts,
            home: tempRoot.path,
            now: { fixedDate },
            generateKey: { fixedKey },
            onListsWritten: { pushed.append($0) },
            deliver: { $0() })
        check(
            writer.persistAlwaysAllowSync(bundleID: "com.example.Notes") == .saved,
            "sealed writer: persists Notes cleanly")
        check(
            pushed == [
                OperatorDesktopLists(
                    alwaysAllow: ["com.example.Notes"],
                    permaban: [],
                    alwaysAllowTeams: ["com.example.Notes": "apple"]),
            ],
            "sealed writer: emits OperatorDesktopLists after verified sealed write")
        // Unsigned app fails and must NOT emit onListsWritten.
        check(
            writer.persistAlwaysAllowSync(bundleID: "com.example.Unsigned") == .failed,
            "sealed writer: refuses unsigned app")
        check(pushed.count == 1, "sealed writer: failed write never emits desktop-lists")
    }

    static func checkLiveDesktopListsFilteringAndSync() {
        let stamp = "2026-12-08T10:00:00Z"

        // 1. liveDesktopAlwaysAllowIds excludes migrated high-reach and legacy v1 high-reach.
        let v2Mixed = DaemonSettings(
            version: daemonSettingsVersionV2,
            desktopAlwaysAllow: [
                DesktopAlwaysAllowEntry(id: "com.example.Notes", added: stamp, via: .prompt, teamId: "ABCDE12345"),
                DesktopAlwaysAllowEntry(id: "com.example.Mail", added: stamp, via: .migrated),
                DesktopAlwaysAllowEntry(id: "com.apple.Terminal", added: stamp, via: .migrated),
                DesktopAlwaysAllowEntry(id: "company.thebrowser.Browser", added: stamp, via: .prompt, teamId: "ABCDE12345"),
                DesktopAlwaysAllowEntry(id: "com.apple.finder", added: stamp, via: .settings, teamId: "apple"),
            ],
            desktopPermaban: [DesktopPermabanEntry(id: "com.example.Bank", added: stamp)])
        check(
            liveDesktopAlwaysAllowIds(for: v2Mixed) == [
                "com.example.Notes",
                "com.example.Mail",
                "company.thebrowser.Browser",
                "com.apple.finder",
            ],
            "live lists filter: excludes migrated high-reach Terminal, keeps normal migrated + explicit high-reach")

        let legacyV1 = DaemonSettings(
            version: daemonSettingsVersion,
            desktopApps: ["com.example.Notes", "com.apple.Terminal", "company.thebrowser.Browser"])
        check(
            liveDesktopAlwaysAllowIds(for: legacyV1) == ["com.example.Notes"],
            "live lists filter: legacy v1 desktopApps excludes high-reach apps")

        // 2. buildLiveDesktopListsPayload & reconnect sync on real temp directory + keychain.
        let fm = FileManager.default
        let tempRoot = fm.temporaryDirectory.appendingPathComponent(
            "browxai-sync-check-\(UUID().uuidString)", isDirectory: true)
        let appSupport = tempRoot.appendingPathComponent("Library/Application Support", isDirectory: true)
        try? fm.createDirectory(at: appSupport, withIntermediateDirectories: true, attributes: nil)
        defer { try? fm.removeItem(at: tempRoot) }

        let fixedKey = Data(repeating: 0x33, count: desktopSealKeyBytes)
        let kc = InMemoryDesktopSealKeychainStore(.missing)
        let now = Date(timeIntervalSince1970: 1_765_202_000)

        // Write a sealed v2 file containing normal Notes, migrated high-reach Terminal, and permaban Bank.
        let sealedWrite = writeSealedDaemonSettings(
            v2Mixed,
            expected: nil,
            authorizedAllowIds: [
                "com.example.Notes", "com.example.Mail", "com.apple.Terminal",
                "company.thebrowser.Browser", "com.apple.finder",
            ],
            keychain: kc,
            home: tempRoot.path,
            now: now,
            generateKey: { fixedKey })
        guard case .written = sealedWrite else {
            check(false, "reconnect sync: writeSealedDaemonSettings failed: \(sealedWrite)")
            return
        }

        // Verified file -> reconnect sync sends filtered allows (NO migrated Terminal!) + bans.
        var machine = opReadyMachine()
        var syncedLists: [OperatorDesktopLists] = []
        let okVerified = syncVerifiedLiveDesktopLists(home: tempRoot.path, keychain: kc) { lists in
            syncedLists.append(lists)
            return machine.sendDesktopLists(lists).sent
        }
        check(okVerified && syncedLists.count == 1, "reconnect sync: sends verified lists on ready")
        check(
            syncedLists.first?.alwaysAllow == [
                "com.example.Notes",
                "com.example.Mail",
                "company.thebrowser.Browser",
                "com.apple.finder",
            ],
            "reconnect sync: verified payload excludes migrated high-reach Terminal")
        check(
            syncedLists.first?.permaban == ["com.example.Bank"],
            "reconnect sync: verified payload includes permabans")

        // Tamper with the file on disk (broken seal) -> reconnect sync sends empty allows + bans (file + mirrored)!
        let settingsFile = daemonSettingsPath(home: tempRoot.path)
        if let raw = try? String(contentsOfFile: settingsFile, encoding: .utf8) {
            let tampered = raw.replacingOccurrences(of: "com.example.Notes", with: "com.example.Tampered")
            try? Data(tampered.utf8).write(to: URL(fileURLWithPath: settingsFile))
        }
        // Reconnect machine: drop and reconnect to ready.
        _ = machine.disconnected(now: 20)
        machine = opReadyMachine()
        var brokenSent: [OperatorDesktopLists] = []
        let okBroken = syncVerifiedLiveDesktopLists(home: tempRoot.path, keychain: kc) { lists in
            brokenSent.append(lists)
            return machine.sendDesktopLists(lists).sent
        }
        check(okBroken && brokenSent.count == 1, "reconnect sync: broken seal still syncs fail-closed")
        check(
            brokenSent.first == OperatorDesktopLists(alwaysAllow: [], permaban: ["com.example.Bank"]),
            "reconnect sync: broken seal sends empty allows and keeps bans")

        // Locked keychain -> empty allows + file bans.
        let lockedPayload = buildLiveDesktopListsPayload(
            settingsState: .valid(v2Mixed), keychain: .locked)
        check(
            lockedPayload == OperatorDesktopLists(alwaysAllow: [], permaban: ["com.example.Bank"]),
            "reconnect sync: locked keychain drops allows and keeps file bans")

        // Absent file with mirrored keychain bans -> empty allows + mirrored bans.
        let absentWithMirror = buildLiveDesktopListsPayload(
            settingsState: .absent,
            keychain: .present(DesktopSealKeychainRecord(
                key: fixedKey, generation: 2, lastGoodPermaban: ["com.example.Mirrored"])))
        check(
            absentWithMirror == OperatorDesktopLists(alwaysAllow: [], permaban: ["com.example.Mirrored"]),
            "reconnect sync: absent file preserves mirrored keychain bans")

        // Legacy unmigrated v1 file (no keychain key) -> nil (never pushes unverified allows).
        check(
            buildLiveDesktopListsPayload(settingsState: .valid(legacyV1), keychain: .missing) == nil,
            "reconnect sync: unmigrated v1 file returns nil")
    }

    static func checkDesktopUsageWriteCoalescing() {
        // 1. Pure coalescer checks.
        let t0 = Date(timeIntervalSince1970: 1_765_205_000)
        var coalescer = DesktopUsageWriteCoalescer(minInterval: desktopUsageWriteIntervalSeconds)
        check(coalescer.recordAndShouldFlush(bundleID: "com.example.Notes", at: t0), "coalescer: first open flushes")
        // Rapid opens within 60s coalesce to 0 additional disk writes while updating in-memory map immediately.
        let t10 = t0.addingTimeInterval(10)
        let t59 = t0.addingTimeInterval(59)
        check(!coalescer.recordAndShouldFlush(bundleID: "COM.EXAMPLE.NOTES", at: t10), "coalescer: +10s same app (different case) coalesced")
        check(!coalescer.recordAndShouldFlush(bundleID: "com.example.Notes", at: t59), "coalescer: +59s same app coalesced")
        check(
            coalescer.usage.apps["com.example.notes"] == formatDesktopTimestamp(t59),
            "coalescer: in-memory usage updates immediately to +59s")
        // Different app writes immediately!
        let t20 = t0.addingTimeInterval(20)
        check(coalescer.recordAndShouldFlush(bundleID: "com.example.Mail", at: t20), "coalescer: different app flushes immediately")
        // Same app at >= 60s flushes again!
        let t60 = t0.addingTimeInterval(60)
        check(coalescer.recordAndShouldFlush(bundleID: "com.example.Notes", at: t60), "coalescer: +60s same app flushes to disk")
        check(
            coalescer.usage.apps["com.example.notes"] == formatDesktopTimestamp(t60),
            "coalescer: in-memory usage updated to +60s")
        // Invalid/banned ID never flushes.
        check(!coalescer.recordAndShouldFlush(bundleID: "com.kalebtec.browxai", at: t60), "coalescer: refuses Browxai self")

        // 2. Coordinator IO throttling test with injected clock and disk-write counter.
        let fm = FileManager.default
        let tempRoot = fm.temporaryDirectory.appendingPathComponent(
            "browxai-coalesce-io-\(UUID().uuidString)", isDirectory: true)
        let appSupport = tempRoot.appendingPathComponent("Library/Application Support", isDirectory: true)
        try? fm.createDirectory(at: appSupport, withIntermediateDirectories: true, attributes: nil)
        defer { try? fm.removeItem(at: tempRoot) }

        var clock = t0
        var diskWrites: [(String, Date)] = []
        let facts = UsageTestFactsProvider([
            "com.example.notes": DesktopAppFacts(displayName: "Notes", signer: .apple),
            "com.example.mail": DesktopAppFacts(displayName: "Mail", signer: .apple),
        ])
        let coord = DesktopOpenNoticeCoordinator(
            facts: facts,
            now: { clock },
            home: tempRoot.path,
            minWriteInterval: 60,
            recordUsage: { id, stamp in
                diskWrites.append((id, stamp))
                return writeDesktopAppUsage(recording: id, at: stamp, home: tempRoot.path)
            },
            deliver: { $0() },
            onNotice: { _ in })

        // Rapid opens of Notes within 60s coalesce to 1 disk write; Mail writes immediately.
        coord.handle(OperatorDesktopOpenNotice(app: "com.example.notes", via: .alwaysAllow))
        coord.drain()
        clock = t0.addingTimeInterval(5)
        coord.handle(OperatorDesktopOpenNotice(app: "com.example.notes", via: .alwaysAllow))
        coord.drain()
        clock = t0.addingTimeInterval(30)
        coord.handle(OperatorDesktopOpenNotice(app: "com.example.notes", via: .alwaysAllow))
        coord.drain()
        check(diskWrites.count == 1, "usage coordinator: 3 rapid opens within 60s coalesce to 1 disk write")
        check(
            coord.snapshotUsage().apps["com.example.notes"] == formatDesktopTimestamp(t0.addingTimeInterval(30)),
            "usage coordinator: in-memory usage tracks latest open at +30s")

        // Open of a different app (Mail) at +40s writes immediately -> 2 disk writes total.
        clock = t0.addingTimeInterval(40)
        coord.handle(OperatorDesktopOpenNotice(app: "com.example.mail", via: .alwaysAllow))
        coord.drain()
        check(diskWrites.count == 2, "usage coordinator: different app writes immediately")

        // Another open of Notes at +59s still coalesces (still 2 disk writes, in-memory updates to +59s).
        clock = t0.addingTimeInterval(59)
        coord.handle(OperatorDesktopOpenNotice(app: "com.example.notes", via: .alwaysAllow))
        coord.drain()
        check(diskWrites.count == 2, "usage coordinator: +59s repeat still coalesced")
        check(
            coord.snapshotUsage().apps["com.example.notes"] == formatDesktopTimestamp(t0.addingTimeInterval(59)),
            "usage coordinator: in-memory usage tracks +59s")

        // Open of Notes at +60s flushes to disk -> 3 disk writes total, on-disk file updated!
        clock = t0.addingTimeInterval(60)
        coord.handle(OperatorDesktopOpenNotice(app: "com.example.notes", via: .alwaysAllow))
        coord.drain()
        check(diskWrites.count == 3, "usage coordinator: open at >= 60s flushes to disk")
        check(
            readDesktopAppUsage(home: tempRoot.path)?.apps["com.example.notes"] == formatDesktopTimestamp(t0.addingTimeInterval(60)),
            "usage coordinator: on-disk usage file reflects flushed +60s timestamp")
    }
}
