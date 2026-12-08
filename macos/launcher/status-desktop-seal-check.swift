// Local self-check for RFC 0025 Slice P4:
// - macOS built-in Permaban seed parity against test/fixtures/desktop-permabans/seed.json,
// - version 2 settings file parser, migration and HMAC-SHA-256 vectors against
//   test/fixtures/app-settings/daemon-settings-v2.json,
// - launcher handoff, seal failure, downgrade and ban-mirror rules against
//   test/fixtures/app-settings/daemon-settings-handoff.json,
// - keychain record codec and atomic sealed disk writes (`writeSealedDaemonSettings`)
//   against a temp home and an in-memory keychain seam.
// Not compiled into Browxai.app and not run in CI.

import Darwin
import Foundation

final class InMemoryDesktopSealKeychainStore: DesktopSealKeychainStore {
    var readState: DesktopSealKeychainRead
    var writeError: DesktopSealKeychainWriteError?
    var writes: [DesktopSealKeychainRecord] = []

    init(_ initial: DesktopSealKeychainRead = .missing) {
        self.readState = initial
    }

    func read() -> DesktopSealKeychainRead {
        readState
    }

    func write(_ record: DesktopSealKeychainRecord) -> Result<Void, DesktopSealKeychainWriteError> {
        if let err = writeError { return .failure(err) }
        writes.append(record)
        readState = .present(record)
        return .success(())
    }
}

extension StatusModelCheck {
    static func checkDesktopSealAndHandoff() {
        checkBuiltInPermabanSeedGolden()
        checkDesktopSettingsV2Golden()
        checkDesktopSettingsHandoffGolden()
        checkDesktopSealKeychainCodec()
        checkWriteSealedDaemonSettingsDisk()
    }

    static func permabanSeedJSON() -> [String: Any] {
        let here = URL(fileURLWithPath: #filePath)
        let root = here.deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let path = root.appendingPathComponent("test/fixtures/desktop-permabans/seed.json").path
        guard let data = FileManager.default.contents(atPath: path),
            let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        else {
            check(false, "permaban seed: cannot read \(path)")
            return [:]
        }
        return obj
    }

    static func checkBuiltInPermabanSeedGolden() {
        let seed = permabanSeedJSON()
        let entries = (seed["entries"] as? [String: Any])?["macos"] as? [[String: Any]] ?? []
        check(entries.count == desktopBuiltInPermabanMacos.count, "permaban seed: macOS entry count matches")
        for (idx, item) in entries.enumerated() where idx < desktopBuiltInPermabanMacos.count {
            let swift = desktopBuiltInPermabanMacos[idx]
            check(swift.key == item["key"] as? String, "permaban seed: entry \(idx) key")
            check(swift.family == item["family"] as? Bool, "permaban seed: entry \(idx) family")
            check(swift.isSelf == item["self"] as? Bool, "permaban seed: entry \(idx) self")
            check(swift.name == item["name"] as? String, "permaban seed: entry \(idx) name")
        }
        let refuses = (seed["refuses"] as? [[String: Any]] ?? []).filter { ($0["platform"] as? String) == "macos" }
        check(refuses.count >= 15, "permaban seed: macOS refuses populated")
        for item in refuses {
            let id = item["identity"] as? String ?? ""
            let code = item["code"] as? String ?? ""
            let match = builtInPermabanMatch(id)
            check(match != nil, "permaban seed: refuses \(id)")
            if code == "desktop-app-self" {
                check(isBrowxaiSelfBundleId(id) && match?.isSelf == true, "permaban seed: \(id) is self")
            } else {
                check(!isBrowxaiSelfBundleId(id) && isBuiltInPermabanned(id), "permaban seed: \(id) is built-in ban")
            }
        }
        let nearMisses = (seed["nearMisses"] as? [[String: Any]] ?? []).filter { ($0["platform"] as? String) == "macos" }
        check(nearMisses.count >= 10, "permaban seed: macOS nearMisses populated")
        for item in nearMisses {
            let id = item["identity"] as? String ?? ""
            check(!isBuiltInPermabanned(id), "permaban seed: near miss \(id) is not banned")
        }
    }

    static func parseAllowArrayJSON(_ raw: Any?) -> [DesktopAlwaysAllowEntry]? {
        guard let list = raw as? [[String: Any]] else { return nil }
        return list.compactMap { obj in
            guard let id = obj["id"] as? String,
                let added = obj["added"] as? String,
                let viaRaw = obj["via"] as? String,
                let via = DesktopAllowVia(rawValue: viaRaw)
            else { return nil }
            return DesktopAlwaysAllowEntry(id: id, added: added, via: via)
        }
    }

    static func parseBanArrayJSON(_ raw: Any?) -> [DesktopPermabanEntry]? {
        guard let list = raw as? [[String: Any]] else { return nil }
        return list.compactMap { obj in
            guard let id = obj["id"] as? String, let added = obj["added"] as? String else { return nil }
            return DesktopPermabanEntry(id: id, added: added)
        }
    }

    static func checkDesktopSettingsV2Golden() {
        let doc = golden("daemon-settings-v2.json")
        check(doc["version"] as? Int == daemonSettingsVersionV2, "v2 golden: version matches")
        check(doc["maxDesktopListEntries"] as? Int == maxDesktopListEntries, "v2 golden: list cap matches")
        check(doc["maxDesktopIdLength"] as? Int == maxDesktopIdLength, "v2 golden: id length cap matches")
        check(doc["domainSeparator"] as? String == desktopSealDomainSeparator, "v2 golden: domain separator matches")

        let keyB64 = doc["testKeyBase64"] as? String ?? ""
        guard let testKey = decodeStrictBase64Bytes(keyB64, expectedLength: desktopSealKeyBytes) else {
            check(false, "v2 golden: valid 32-byte test key")
            return
        }

        // 1. Canonical payload & HMAC-SHA-256 vectors.
        let vectors = doc["sealVectors"] as? [[String: Any]] ?? []
        check(vectors.count >= 6, "v2 golden: seal vectors populated")
        for vec in vectors {
            let name = vec["name"] as? String ?? "?"
            let allow = parseAllowArrayJSON(vec["desktopAlwaysAllow"])
            let ban = parseBanArrayJSON(vec["desktopPermaban"])
            let payload = canonicalDesktopListsPayload(allow: allow, ban: ban)
            check(String(decoding: payload, as: UTF8.self) == vec["canonical"] as? String, "v2 seal canonical: \(name)")
            let tag = computeDesktopListsSeal(allow: allow, ban: ban, key: testKey)
            check(tag == vec["seal"] as? String, "v2 seal HMAC: \(name)")
        }

        // 2. Parser cases (accepted + refused).
        let parserCases = doc["parserCases"] as? [[String: Any]] ?? []
        check(parserCases.count >= 25, "v2 golden: parser cases populated")
        for c in parserCases {
            let name = c["name"] as? String ?? "?"
            let data = Data((c["text"] as? String ?? "").utf8)
            switch parseDaemonSettings(data) {
            case .success(let parsed):
                check(c["accepted"] as? Bool == true, "v2 parser: \(name) should be refused")
                check(parsed.version == c["version"] as? Int, "v2 parser: \(name) version")
                check(parsed.capabilities == c["capabilities"] as? [String], "v2 parser: \(name) capabilities")
                check(parsed.desktopAlwaysAllow == parseAllowArrayJSON(c["desktopAlwaysAllow"]), "v2 parser: \(name) allow")
                check(parsed.desktopPermaban == parseBanArrayJSON(c["desktopPermaban"]), "v2 parser: \(name) ban")
                check(parsed.desktopListsSeal == c["desktopListsSeal"] as? String, "v2 parser: \(name) seal")
                check(parsed.desktopApp == c["desktopApp"] as? String, "v2 parser: \(name) desktopApp")
                check(parsed.axTreeApps == c["axTreeApps"] as? [String], "v2 parser: \(name) axTreeApps")
                // Round-trip encode check.
                switch encodeDaemonSettings(parsed) {
                case .success(let encoded):
                    check((try? parseDaemonSettings(encoded).get()) == parsed, "v2 encode round-trip: \(name)")
                case .failure(let err):
                    check(false, "v2 encode: \(name) failed with \(err.code)")
                }
            case .failure(let err):
                check(c["accepted"] as? Bool == false, "v2 parser: \(name) should be accepted, got \(err.code)")
                check(err.code == c["error"] as? String, "v2 parser: \(name) code \(err.code)")
                check(err.detail == c["detail"] as? String, "v2 parser: \(name) detail \(err.detail ?? "nil")")
                check(!err.message.isEmpty && !err.message.contains("\u{2013}") && !err.message.contains("\u{2014}"), "v2 parser: \(name) message")
            }
        }

        // 3. Entry cap (256 accepted, 257 refused) & id length cap (1024 accepted, 1025 refused).
        let exact256 = (0..<maxDesktopListEntries).map {
            DesktopAlwaysAllowEntry(id: "com.example.app\($0)", added: "2026-12-08T10:00:00Z", via: .prompt)
        }
        let s256 = DaemonSettings(version: daemonSettingsVersionV2, desktopAlwaysAllow: exact256)
        check((try? encodeDaemonSettings(s256).get()) != nil, "v2 caps: 256 allow entries accepted")
        let over257 = exact256 + [DesktopAlwaysAllowEntry(id: "com.example.app256", added: "2026-12-08T10:00:00Z", via: .prompt)]
        let s257 = DaemonSettings(version: daemonSettingsVersionV2, desktopAlwaysAllow: over257)
        check(encodeDaemonSettings(s257) == .failure(.tooManyApps(257)), "v2 caps: 257 allow entries refused")

        let maxId = "com." + String(repeating: "a", count: maxDesktopIdLength - 4)
        let overId = "com." + String(repeating: "a", count: maxDesktopIdLength - 3)
        check(maxId.count == maxDesktopIdLength && isValidBundleId(maxId), "v2 caps: 1024-char bundle id accepted")
        check(overId.count == maxDesktopIdLength + 1 && !isValidBundleId(overId), "v2 caps: 1025-char bundle id refused")

        // 4. Migration cases.
        let migrationCases = doc["migrationCases"] as? [[String: Any]] ?? []
        check(migrationCases.count >= 3, "v2 golden: migration cases populated")
        for c in migrationCases {
            let name = c["name"] as? String ?? "?"
            let v1Text = c["v1Text"] as? String ?? ""
            let ts = c["addedTimestamp"] as? String ?? ""
            guard case .success(let v1) = parseDaemonSettings(Data(v1Text.utf8)) else {
                check(false, "v2 migration: \(name) parses as v1")
                continue
            }
            let migrated = migrateDaemonSettingsToV2(v1, addedTimestamp: ts)
            check(migrated.version == daemonSettingsVersionV2 && migrated.desktopApps == nil, "v2 migration: \(name) upgrades version and clears desktopApps")
            check(migrated.desktopAlwaysAllow == parseAllowArrayJSON(c["expectedAlwaysAllow"]), "v2 migration: \(name) desktopAlwaysAllow")
            check(migrated.desktopApp == c["expectedDesktopApp"] as? String, "v2 migration: \(name) desktopApp")
            check(migrated.axTreeApps == c["expectedAxTreeApps"] as? [String], "v2 migration: \(name) axTreeApps")
            if let expectedSeal = c["expectedSeal"] as? String {
                guard case .success(let sealed) = sealDaemonSettings(migrated, key: testKey) else {
                    check(false, "v2 migration: \(name) seals")
                    continue
                }
                check(sealed.desktopListsSeal == expectedSeal, "v2 migration: \(name) seal matches")
            }
            // Idempotency: migrating an already-v2 record preserves original entries.
            check(migrateDaemonSettingsToV2(migrated, addedTimestamp: "2027-01-01T00:00:00Z") == migrated, "v2 migration: \(name) is idempotent")
        }
    }

    static func sealDescription(_ seal: DesktopSealVerification) -> String {
        switch seal {
        case .verified: return "verified"
        case .noAllowsToSeal: return "noAllowsToSeal"
        case .legacyUnmigratedV1: return "legacyUnmigratedV1"
        case .failed(let reason): return "failed:\(reason.rawValue)"
        }
    }

    static func checkDesktopSettingsHandoffGolden() {
        let doc = golden("daemon-settings-handoff.json")
        let keyB64 = doc["testKeyBase64"] as? String ?? ""
        guard let testKey = decodeStrictBase64Bytes(keyB64, expectedLength: desktopSealKeyBytes) else {
            check(false, "handoff v2 golden: valid 32-byte test key")
            return
        }
        let cases = doc["cases"] as? [[String: Any]] ?? []
        check(cases.count >= 15, "handoff v2 golden: cases populated")

        for c in cases {
            let name = c["name"] as? String ?? "?"
            let fileState: DaemonSettingsState
            if let text = c["fileText"] as? String {
                fileState = daemonSettingsState(.bytes(Data(text.utf8)))
            } else {
                fileState = .absent
            }
            let kcObj = c["keychain"] as? [String: Any] ?? [:]
            let kcState: DesktopSealKeychainRead
            switch kcObj["state"] as? String {
            case "present":
                let bans = kcObj["lastGoodPermaban"] as? [String] ?? []
                kcState = .present(DesktopSealKeychainRecord(key: testKey, lastGoodPermaban: bans))
            case "locked":
                kcState = .locked
            case "unreadable":
                kcState = .unreadable("error")
            default:
                kcState = .missing
            }

            let handoff = daemonSettingsHandoff(fileState, keychain: kcState)
            let expectedOutcome = c["expectedOutcome"] as? String ?? ""
            switch handoff {
            case .noFile:
                check(expectedOutcome == "noFile", "handoff v2: \(name) outcome noFile")
                check(daemonSettingsHandoffLogLine(handoff) == nil, "handoff v2: \(name) no log line")
            case .apply(_, let seal, _):
                check(expectedOutcome == "apply", "handoff v2: \(name) outcome apply")
                check(sealDescription(seal) == c["expectedSeal"] as? String, "handoff v2: \(name) seal \(sealDescription(seal))")
                if case .failed(let reason) = seal {
                    let line = daemonSettingsHandoffLogLine(handoff) ?? ""
                    check(line.contains("(\(reason.rawValue))") && line.contains("daemon-settings.json"), "handoff v2: \(name) seal failure log line")
                    check(!line.contains("/Users/") && !line.contains("\u{2013}") && !line.contains("\u{2014}"), "handoff v2: \(name) clean log line")
                } else {
                    check(daemonSettingsHandoffLogLine(handoff) == nil, "handoff v2: \(name) no log line on valid seal")
                }
            case .failClosed(let code, _):
                check(expectedOutcome == "failClosed:\(code)", "handoff v2: \(name) outcome failClosed:\(code)")
            }

            let inherited = c["inheritedEnv"] as? [String: String] ?? [:]
            let expectedEnv = c["expectedEnv"] as? [String: String] ?? [:]
            let actualEnv = applyDaemonSettingsHandoff(handoff, to: inherited)
            check(actualEnv == expectedEnv, "handoff v2 env: \(name) got \(actualEnv), expected \(expectedEnv)")
        }
    }

    static func checkDesktopSealKeychainCodec() {
        let key = Data(0..<32)
        let record = DesktopSealKeychainRecord(key: key, lastGoodPermaban: ["com.example.bank"])
        guard let encoded = encodeDesktopSealKeychainRecord(record) else {
            check(false, "keychain codec: encodes valid record")
            return
        }
        check(parseDesktopSealKeychainRecord(encoded) == record, "keychain codec: round-trips valid record")
        check(encodeDesktopSealKeychainRecord(DesktopSealKeychainRecord(key: Data(0..<16), lastGoodPermaban: [])) == nil, "keychain codec: rejects short key")
        check(encodeDesktopSealKeychainRecord(DesktopSealKeychainRecord(key: key, lastGoodPermaban: ["com.apple.SecurityAgent"])) == nil, "keychain codec: rejects built-in ban")
        check(parseDesktopSealKeychainRecord(Data("{\"version\":2,\"key\":\"AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=\",\"lastGoodPermaban\":[]}".utf8)) == nil, "keychain codec: rejects wrong version")
        check(parseDesktopSealKeychainRecord(Data("{\"version\":1,\"key\":\"AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=\",\"lastGoodPermaban\":[],\"extra\":1}".utf8)) == nil, "keychain codec: rejects unknown key")
        check(decodeStrictBase64Bytes("AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=\n", expectedLength: 32) == nil, "keychain codec: rejects trailing newline in base64")
        check(constantTimeEqual(Data([1, 2, 3]), Data([1, 2, 3])) && !constantTimeEqual(Data([1, 2, 3]), Data([1, 2, 4])), "keychain codec: constantTimeEqual")
    }

    static func checkWriteSealedDaemonSettingsDisk() {
        let fm = FileManager.default
        guard let home = makeTempHome("seal-write") else {
            check(false, "seal disk: temp home")
            return
        }
        defer { try? fm.removeItem(atPath: home) }
        chmod(home, 0o700)
        try? fm.createDirectory(atPath: home + "/Library/Application Support", withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])

        let fixedKey = Data(0..<32)
        let t0 = Date(timeIntervalSince1970: 1_796_731_200) // 2026-12-08T12:00:00Z
        let path = daemonSettingsPath(home: home)

        // 1. First write migrates v1 desktopApps -> v2 sealed desktopAlwaysAllow (via: migrated), mode 0600.
        let v1 = DaemonSettings(
            capabilities: ["read", "navigation", "action", "human", "native-desktop"],
            desktopApps: ["com.example.notes", "com.apple.Safari"],
            desktopApp: "com.example.notes",
            axTreeApps: ["com.apple.Safari"])
        let store = InMemoryDesktopSealKeychainStore(.missing)
        let res1 = writeSealedDaemonSettings(v1, expected: nil, keychain: store, home: home, now: t0, generateKey: { fixedKey })
        check(res1 == .written(hadBackup: false), "seal disk: first sealed write succeeds")
        var st = stat()
        check(lstat(path, &st) == 0 && (st.st_mode & 0o777) == 0o600, "seal disk: settings file mode is 0600")
        check(store.writes.count == 1 && store.writes[0].key == fixedKey && store.writes[0].lastGoodPermaban == [], "seal disk: keychain initialized with key")
        let handoff1 = daemonSettingsHandoff(readDaemonSettings(home: home), keychain: store.read())
        if case .apply(let read1, let seal1, _) = handoff1 {
            check(seal1 == .verified, "seal disk: written file verifies seal")
            check(read1.version == 2 && read1.desktopApps == nil, "seal disk: migrated to v2")
            check(read1.desktopAlwaysAllow?.map(\.via) == [.migrated, .migrated], "seal disk: entries marked migrated")
            let env1 = applyDaemonSettingsHandoff(handoff1, to: [:])
            check(env1["BROWX_DESKTOP_APPS"] == "com.example.notes,com.apple.Safari", "seal disk: migrated apps handed off")
            check(env1["BROWX_DESKTOP_APPS_SOURCE"] == "com.example.notes", "seal disk: high-reach migrated Safari omitted from source (R7)")
        } else {
            check(false, "seal disk: handoff after first write applies")
        }

        // 2. Adding a ban mirrors it into the keychain and creates a backup.
        let bytes1 = fm.contents(atPath: path)
        guard case .valid(var updated) = readDaemonSettings(home: home) else {
            check(false, "seal disk: re-read valid")
            return
        }
        updated.desktopPermaban = [DesktopPermabanEntry(id: "com.example.bank", added: "2026-12-08T12:05:00Z")]
        let res2 = writeSealedDaemonSettings(updated, expected: bytes1, keychain: store, home: home, now: t0.addingTimeInterval(300), generateKey: { fixedKey })
        check(res2 == .written(hadBackup: true), "seal disk: second sealed write backs up and succeeds")
        check(store.read().mirroredPermaban == ["com.example.bank"], "seal disk: ban mirrored in keychain")

        // 3. Stale expected bytes refused; nothing changes.
        let stale = writeSealedDaemonSettings(updated, expected: bytes1, keychain: store, home: home, now: t0, generateKey: { fixedKey })
        if case .refused(let why) = stale {
            check(why.contains("Nothing was changed."), "seal disk: stale view refused")
        } else {
            check(false, "seal disk: stale view must refuse")
        }

        // 4. Tampering with the file on disk (removing the ban and adding an app) fails the seal,
        //    drops file allows, and restores the ban from the keychain mirror!
        let bytes2 = fm.contents(atPath: path)!
        let tamperedText = String(decoding: bytes2, as: UTF8.self)
            .replacingOccurrences(of: "com.example.notes", with: "com.example.evil")
            .replacingOccurrences(of: "com.example.bank", with: "com.example.otherban")
        try? Data(tamperedText.utf8).write(to: URL(fileURLWithPath: path))
        let tamperedHandoff = daemonSettingsHandoff(readDaemonSettings(home: home), keychain: store.read())
        if case .apply(_, let sealT, _) = tamperedHandoff {
            check(sealT == .failed(.sealMismatch), "seal disk: edited bytes trigger sealMismatch")
            let envT = applyDaemonSettingsHandoff(tamperedHandoff, to: [:])
            check(envT["BROWX_DESKTOP_APPS"] == nil && envT["BROWX_DESKTOP_APPS_SOURCE"] == nil, "seal disk: edited file drops all allows")
            check(envT["BROWX_DESKTOP_PERMABAN"] == "com.example.otherban,com.example.bank", "seal disk: file ban and keychain mirrored ban both enforced")
        } else {
            check(false, "seal disk: tampered file should yield apply with failed seal")
        }

        // 5. Locked keychain refuses sealed write and leaves disk untouched.
        let lockedStore = InMemoryDesktopSealKeychainStore(.locked)
        let lockedWrite = writeSealedDaemonSettings(updated, expected: Data(tamperedText.utf8), keychain: lockedStore, home: home, now: t0, generateKey: { fixedKey })
        if case .refused(let why) = lockedWrite {
            check(why.contains("locked") && why.contains("Nothing was changed."), "seal disk: locked keychain refuses write")
        } else {
            check(false, "seal disk: locked keychain must refuse write")
        }

        // 6. Symlink at daemon-settings.json refused (O_NOFOLLOW).
        try? fm.removeItem(atPath: path)
        let decoy = home + "/decoy.json"
        fm.createFile(atPath: decoy, contents: Data("{}".utf8), attributes: [.posixPermissions: 0o600])
        symlink(decoy, path)
        let symlinkWrite = writeSealedDaemonSettings(updated, expected: nil, keychain: store, home: home, now: t0, generateKey: { fixedKey })
        if case .refused(let why) = symlinkWrite {
            check(why.contains("link") && why.contains("Nothing was changed."), "seal disk: symlink refused on write")
        } else {
            check(false, "seal disk: symlink must be refused")
        }
        try? fm.removeItem(atPath: path)

        // 7. Removing a ban after valid write syncs keychain mirror only after verified write.
        var unbanned = updated
        unbanned.desktopPermaban = []
        let res3 = writeSealedDaemonSettings(unbanned, expected: nil, keychain: store, home: home, now: t0.addingTimeInterval(600), generateKey: { fixedKey })
        check(res3 == .written(hadBackup: false), "seal disk: unban write succeeds")
        check(store.read().mirroredPermaban == [], "seal disk: keychain mirror updated after verified unban write")
    }
}
