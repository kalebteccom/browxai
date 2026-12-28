// Local self-check for RFC 0025 Slice P4:
// - macOS built-in Permaban seed parity against test/fixtures/desktop-permabans/seed.json,
// - version 2 settings file parser, generation counter, migration, KCV and HMAC-SHA-256
//   vectors against test/fixtures/app-settings/daemon-settings-v2.json,
// - launcher handoff, replay/stale-generation, axTree/desktopApp tamper, ACL failure,
//   downgrade and ban-mirror rules against test/fixtures/app-settings/daemon-settings-handoff.json,
// - file-keychain ACL inspection pure model (`isKeychainACLListTrusted`) and keychain
//   record codec (KCV + generation),
// - atomic sealed disk writes (`writeSealedDaemonSettings`), backup replay rejection,
//   and untrusted-ACL pre-seed replacement with a fresh key.
// Not compiled into Browxai.app and not run in CI.

import Darwin
import Foundation

final class InMemoryDesktopSealKeychainStore: DesktopSealKeychainStore {
    var readState: DesktopSealKeychainRead
    var writeError: DesktopSealKeychainWriteError?
    var writes: [DesktopSealKeychainRecord] = []
    var replaceUntrustedCalls: [DesktopSealKeychainRecord] = []
    var deleteCalls = 0
    var deleteError: DesktopSealKeychainWriteError?
    /// Runs once, after the next successful write or replace.
    var afterNextWrite: (() -> Void)?

    init(_ initial: DesktopSealKeychainRead = .missing) {
        self.readState = initial
    }

    func read() -> DesktopSealKeychainRead {
        readState
    }

    func write(_ record: DesktopSealKeychainRecord) -> Result<Void, DesktopSealKeychainWriteError> {
        if let err = writeError { return .failure(err) }
        if case .unreadable(let code) = readState, code == desktopSealUntrustedACLCode {
            return .failure(.untrustedExistingACL)
        }
        writes.append(record)
        readState = .present(record)
        runAfterWrite()
        return .success(())
    }

    func replaceUntrusted(_ record: DesktopSealKeychainRecord) -> Result<Void, DesktopSealKeychainWriteError> {
        if let err = writeError { return .failure(err) }
        replaceUntrustedCalls.append(record)
        readState = .present(record)
        runAfterWrite()
        return .success(())
    }

    func delete() -> Result<Void, DesktopSealKeychainWriteError> {
        deleteCalls += 1
        if let err = deleteError { return .failure(err) }
        readState = .missing
        return .success(())
    }

    private func runAfterWrite() {
        let hook = afterNextWrite
        afterNextWrite = nil
        hook?()
    }
}

extension StatusModelCheck {
    static func checkDesktopSealAndHandoff() {
        checkBuiltInPermabanSeedGolden()
        checkDesktopSettingsV2Golden()
        checkDesktopSettingsHandoffGolden()
        checkDesktopSealKeychainCodecAndACL()
        checkWriteSealedDaemonSettingsDisk()
        checkRefusedSealedSettingsWrite()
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
            let teamId = obj["teamId"] as? String
            return DesktopAlwaysAllowEntry(id: id, added: added, via: via, teamId: teamId)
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
        check(doc["kcvPrefix"] as? String == desktopSealKCVPrefix, "v2 golden: KCV prefix matches")

        let keyB64 = doc["testKeyBase64"] as? String ?? ""
        guard let testKey = decodeStrictBase64Bytes(keyB64, expectedLength: desktopSealKeyBytes) else {
            check(false, "v2 golden: valid 32-byte test key")
            return
        }
        check(desktopSealKeyCheckValue(key: testKey) == doc["testKeyCheckValue"] as? String, "v2 golden: testKeyCheckValue matches")

        // 1. Canonical payload & HMAC-SHA-256 vectors.
        let vectors = doc["sealVectors"] as? [[String: Any]] ?? []
        check(vectors.count >= 8, "v2 golden: seal vectors populated")
        for vec in vectors {
            let name = vec["name"] as? String ?? "?"
            let gen = UInt64((vec["generation"] as? Int) ?? 0)
            let allow = parseAllowArrayJSON(vec["desktopAlwaysAllow"])
            let ban = parseBanArrayJSON(vec["desktopPermaban"])
            let desktopApp = vec["desktopApp"] as? String
            let axTreeApps = vec["axTreeApps"] as? [String]
            let settingsMap = decodeExpectedSettingsDict(vec["settings"])
            let payload = canonicalDesktopListsPayload(
                generation: gen, allow: allow, ban: ban, desktopApp: desktopApp,
                axTreeApps: axTreeApps, settings: settingsMap)
            check(String(decoding: payload, as: UTF8.self) == vec["canonical"] as? String, "v2 seal canonical: \(name)")
            let tag = computeDesktopListsSeal(
                generation: gen, allow: allow, ban: ban, desktopApp: desktopApp,
                axTreeApps: axTreeApps, settings: settingsMap, key: testKey)
            check(tag == vec["seal"] as? String, "v2 seal HMAC: \(name)")
        }

        // 2. Parser cases (accepted + refused).
        let parserCases = doc["parserCases"] as? [[String: Any]] ?? []
        check(parserCases.count >= 30, "v2 golden: parser cases populated")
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
                let expectedGen = (c["desktopListsGeneration"] as? Int).map { UInt64($0) }
                check(parsed.desktopListsGeneration == expectedGen, "v2 parser: \(name) generation")
                check(parsed.desktopListsSeal == c["desktopListsSeal"] as? String, "v2 parser: \(name) seal")
                check(parsed.desktopApp == c["desktopApp"] as? String, "v2 parser: \(name) desktopApp")
                check(parsed.axTreeApps == c["axTreeApps"] as? [String], "v2 parser: \(name) axTreeApps")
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
            DesktopAlwaysAllowEntry(id: "com.example.app\($0)", added: "2026-12-08T10:00:00Z", via: .prompt, teamId: "ABCDE12345")
        }
        let s256 = DaemonSettings(version: daemonSettingsVersionV2, desktopAlwaysAllow: exact256)
        check((try? encodeDaemonSettings(s256).get()) != nil, "v2 caps: 256 allow entries accepted")
        let over257 = exact256 + [DesktopAlwaysAllowEntry(id: "com.example.app256", added: "2026-12-08T10:00:00Z", via: .prompt, teamId: "ABCDE12345")]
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
            let gen = UInt64((c["generation"] as? Int) ?? 1)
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
                guard case .success(let sealed) = sealDaemonSettings(migrated, key: testKey, generation: gen) else {
                    check(false, "v2 migration: \(name) seals")
                    continue
                }
                check(sealed.desktopListsGeneration == gen, "v2 migration: \(name) generation matches")
                check(sealed.desktopListsSeal == expectedSeal, "v2 migration: \(name) seal matches")
            }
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
        check(cases.count >= 20, "handoff v2 golden: cases populated")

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
                let gen = UInt64((kcObj["generation"] as? Int) ?? 1)
                kcState = .present(DesktopSealKeychainRecord(key: testKey, generation: gen, lastGoodPermaban: bans))
            case "locked":
                kcState = .locked
            case "unreadable":
                kcState = .unreadable((kcObj["reason"] as? String) ?? "error")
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

    static func checkDesktopSealKeychainCodecAndACL() {
        let key = Data(0..<32)
        let record = DesktopSealKeychainRecord(key: key, generation: 5, lastGoodPermaban: ["com.example.bank"])
        guard let encoded = encodeDesktopSealKeychainRecord(record) else {
            check(false, "keychain codec: encodes valid record")
            return
        }
        check(parseDesktopSealKeychainRecord(encoded) == record, "keychain codec: round-trips valid record")
        check(encodeDesktopSealKeychainRecord(DesktopSealKeychainRecord(key: Data(0..<16), generation: 1, lastGoodPermaban: [])) == nil, "keychain codec: rejects short key")
        check(encodeDesktopSealKeychainRecord(DesktopSealKeychainRecord(key: key, generation: 0, lastGoodPermaban: [])) == nil, "keychain codec: rejects generation 0")
        check(encodeDesktopSealKeychainRecord(DesktopSealKeychainRecord(key: key, generation: 1, lastGoodPermaban: ["com.apple.SecurityAgent"])) == nil, "keychain codec: rejects built-in ban")

        // Tampered keyCheckValue is refused.
        let badKCV = String(decoding: encoded, as: UTF8.self)
            .replacingOccurrences(of: record.keyCheckValue!, with: String(repeating: "A", count: 43) + "=")
        check(parseDesktopSealKeychainRecord(Data(badKCV.utf8)) == nil, "keychain codec: rejects mismatched keyCheckValue")
        check(parseDesktopSealKeychainRecord(Data("{\"version\":2,\"key\":\"AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=\",\"keyCheckValue\":\"b7gGU/j1HvS1YyqaxvFNzMMsDjkurKt+CsQDCjIbelc=\",\"generation\":1,\"lastGoodPermaban\":[]}".utf8)) == nil, "keychain codec: rejects wrong version")
        check(parseDesktopSealKeychainRecord(Data("{\"version\":1,\"key\":\"AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=\",\"keyCheckValue\":\"b7gGU/j1HvS1YyqaxvFNzMMsDjkurKt+CsQDCjIbelc=\",\"generation\":1,\"lastGoodPermaban\":[],\"extra\":1}".utf8)) == nil, "keychain codec: rejects unknown key")
        check(decodeStrictBase64Bytes("AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=\n", expectedLength: 32) == nil, "keychain codec: rejects trailing newline in base64")
        check(constantTimeEqual(Data([1, 2, 3]), Data([1, 2, 3])) && !constantTimeEqual(Data([1, 2, 3]), Data([1, 2, 4])), "keychain codec: constantTimeEqual")

        // Keychain ACL inspection pure model (`isKeychainACLListTrusted`).
        let selfBlob = Data("browxai-dr-self".utf8)
        let foreignBlob = Data("foreign-attacker-app".utf8)
        let normalMacOSACLs: [KeychainACLEntry] = [
            KeychainACLEntry(authorizations: ["ACLAuthorizationEncrypt"], trustedApplications: nil, promptSelectorRaw: 0),
            KeychainACLEntry(authorizations: ["ACLAuthorizationChangeACL"], trustedApplications: [], promptSelectorRaw: 0),
            KeychainACLEntry(authorizations: ["ACLAuthorizationDecrypt", "ACLAuthorizationExportClear"], trustedApplications: [selfBlob], promptSelectorRaw: 0),
        ]
        check(isKeychainACLListTrusted(normalMacOSACLs, expectedSelfAppData: selfBlob), "keychain ACL: accepts standard self-only SecAccess ACLs")

        let wildcardDecrypt = [
            KeychainACLEntry(authorizations: ["ACLAuthorizationDecrypt"], trustedApplications: nil, promptSelectorRaw: 0),
        ]
        check(!isKeychainACLListTrusted(wildcardDecrypt, expectedSelfAppData: selfBlob), "keychain ACL: rejects wildcard nil trustedApplications")

        let emptyDecrypt = [
            KeychainACLEntry(authorizations: ["ACLAuthorizationDecrypt"], trustedApplications: [], promptSelectorRaw: 0),
        ]
        check(!isKeychainACLListTrusted(emptyDecrypt, expectedSelfAppData: selfBlob), "keychain ACL: rejects empty trustedApplications on decrypt")

        let foreignDecrypt = [
            KeychainACLEntry(authorizations: ["ACLAuthorizationDecrypt"], trustedApplications: [selfBlob, foreignBlob], promptSelectorRaw: 0),
        ]
        check(!isKeychainACLListTrusted(foreignDecrypt, expectedSelfAppData: selfBlob), "keychain ACL: rejects foreign app alongside self on decrypt")

        let badPromptSelector = [
            KeychainACLEntry(authorizations: ["ACLAuthorizationDecrypt"], trustedApplications: [selfBlob], promptSelectorRaw: 0x10),
        ]
        check(!isKeychainACLListTrusted(badPromptSelector, expectedSelfAppData: selfBlob), "keychain ACL: rejects non-zero promptSelector flags")

        let foreignChangeACL = [
            KeychainACLEntry(authorizations: ["ACLAuthorizationChangeACL"], trustedApplications: [foreignBlob], promptSelectorRaw: 0),
            KeychainACLEntry(authorizations: ["ACLAuthorizationDecrypt"], trustedApplications: [selfBlob], promptSelectorRaw: 0),
        ]
        check(!isKeychainACLListTrusted(foreignChangeACL, expectedSelfAppData: selfBlob), "keychain ACL: rejects foreign app on ChangeACL")

        let wildcardChangeACL = [
            KeychainACLEntry(authorizations: ["ACLAuthorizationChangeACL"], trustedApplications: nil, promptSelectorRaw: 0),
            KeychainACLEntry(authorizations: ["ACLAuthorizationDecrypt"], trustedApplications: [selfBlob], promptSelectorRaw: 0),
        ]
        check(!isKeychainACLListTrusted(wildcardChangeACL, expectedSelfAppData: selfBlob), "keychain ACL: rejects wildcard nil on ChangeACL")

        let missingDecrypt = [
            KeychainACLEntry(authorizations: ["ACLAuthorizationEncrypt"], trustedApplications: nil, promptSelectorRaw: 0),
        ]
        check(!isKeychainACLListTrusted(missingDecrypt, expectedSelfAppData: selfBlob), "keychain ACL: rejects ACL list with no decrypt entry")

        // Login-keychain candidate path pinning (pure model + isolated temp home).
        let candidates = loginKeychainCandidatePaths(home: "/tmp/example-home/")
        check(
            candidates == [
                "/tmp/example-home/Library/Keychains/login.keychain-db",
                "/tmp/example-home/Library/Keychains/login.keychain",
            ],
            "login keychain: candidate paths prefer login.keychain-db then login.keychain")

        if let fakeHome = makeTempHome("kc-pin") {
            defer { try? FileManager.default.removeItem(atPath: fakeHome) }
            let pinnedStore = LoginKeychainDesktopSealStore(
                service: "com.kalebtec.browxai.test-pin", account: "test-pin", home: fakeHome)
            if case .unreadable(let why) = pinnedStore.read() {
                check(why.hasPrefix("login-keychain-unavailable-"), "login keychain: missing file in fake home fails closed without touching default keychain")
            } else {
                check(false, "login keychain: missing file must return unreadable")
            }
            let kcDir = fakeHome + "/Library/Keychains"
            try? FileManager.default.createDirectory(atPath: kcDir, withIntermediateDirectories: true)
            let decoyKc = fakeHome + "/decoy.keychain-db"
            FileManager.default.createFile(atPath: decoyKc, contents: Data(), attributes: [.posixPermissions: 0o600])
            symlink(decoyKc, kcDir + "/login.keychain-db")
            if case .unreadable(let why) = pinnedStore.read() {
                check(why.hasPrefix("login-keychain-unavailable-"), "login keychain: symlink login.keychain-db refused")
            } else {
                check(false, "login keychain: symlink must fail closed")
            }
        }

        // Pure model: sanitizeDesktopAllowsForSealedWrite preserves verified entries
        // (including their verified `via`) and strips unverified entries.
        let verifiedPrior: [String: DesktopAlwaysAllowEntry] = [
            "com.example.notes": DesktopAlwaysAllowEntry(id: "com.example.notes", added: "2026-12-08T10:00:00Z", via: .migrated),
        ]
        let candidateSettings = DaemonSettings(
            version: daemonSettingsVersionV2,
            desktopApp: "com.example.evil",
            axTreeApps: ["com.example.notes", "com.example.evil"],
            desktopAlwaysAllow: [
                DesktopAlwaysAllowEntry(id: "com.example.notes", added: "2026-12-08T12:00:00Z", via: .prompt, teamId: "ABCDE12345"),
                DesktopAlwaysAllowEntry(id: "com.example.evil", added: "2026-12-08T12:00:00Z", via: .prompt, teamId: "ZZZZZ99999"),
                DesktopAlwaysAllowEntry(id: "com.example.new", added: "2026-12-08T12:00:00Z", via: .prompt, teamId: "ABCDE12345"),
            ])
        let sanitized = sanitizeDesktopAllowsForSealedWrite(
            candidateSettings,
            verifiedPriorAllows: verifiedPrior,
            verifiedPriorDesktopApp: "com.example.notes",
            verifiedPriorAxTree: ["com.example.notes"],
            authorizedAllowIds: ["com.example.new"])
        check(
            sanitized.desktopAlwaysAllow == [
                DesktopAlwaysAllowEntry(id: "com.example.notes", added: "2026-12-08T10:00:00Z", via: .migrated),
                DesktopAlwaysAllowEntry(id: "com.example.new", added: "2026-12-08T12:00:00Z", via: .prompt, teamId: "ABCDE12345"),
            ],
            "sanitize allows: keeps verified entry unchanged, keeps authorized new entry, strips unverified evil entry")
        check(sanitized.desktopApp == nil, "sanitize allows: strips unauthorized desktopApp")
        check(sanitized.axTreeApps == ["com.example.notes"], "sanitize allows: keeps only verified axTreeApps")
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
        let freshKey = Data(32..<64)
        let thirdKey = Data(64..<96)
        let t0 = Date(timeIntervalSince1970: 1_796_731_200) // 2026-12-08T12:00:00Z
        let path = daemonSettingsPath(home: home)
        let supportDir = (path as NSString).deletingLastPathComponent
        try? fm.createDirectory(atPath: supportDir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])

        // 1. First sealed write migrates an on-disk legacy v1 `desktopApps` file -> v2 sealed
        //    `desktopAlwaysAllow` (gen 1, mode 0600, via: migrated).
        let v1 = DaemonSettings(
            capabilities: ["read", "navigation", "action", "human", "native-desktop"],
            desktopApps: ["com.example.notes", "com.apple.Safari"],
            desktopApp: "com.example.notes",
            axTreeApps: ["com.apple.Safari"])
        guard case .success(let v1Bytes) = encodeDaemonSettings(v1) else {
            check(false, "seal disk: encode v1 seed")
            return
        }
        fm.createFile(atPath: path, contents: v1Bytes, attributes: [.posixPermissions: 0o600])
        let store = InMemoryDesktopSealKeychainStore(.missing)
        let res1 = writeSealedDaemonSettings(v1, expected: v1Bytes, keychain: store, home: home, now: t0, generateKey: { fixedKey })
        check(res1 == .written(hadBackup: true), "seal disk: first sealed write migrates v1 and succeeds")
        var st = stat()
        check(lstat(path, &st) == 0 && (st.st_mode & 0o777) == 0o600, "seal disk: settings file mode is 0600")
        check(store.writes.count == 1 && store.writes[0].key == fixedKey && store.writes[0].generation == 1 && store.writes[0].lastGoodPermaban == [], "seal disk: keychain initialized at generation 1")
        let handoff1 = daemonSettingsHandoff(readDaemonSettings(home: home), keychain: store.read())
        if case .apply(let read1, let seal1, _) = handoff1 {
            check(seal1 == .verified, "seal disk: written file verifies seal")
            check(read1.version == 2 && read1.desktopApps == nil && read1.desktopListsGeneration == 1, "seal disk: migrated to v2 gen 1")
            check(read1.desktopAlwaysAllow?.map(\.via) == [.migrated, .migrated], "seal disk: entries marked migrated")
            let env1 = applyDaemonSettingsHandoff(handoff1, to: [:])
            check(env1["BROWX_DESKTOP_APPS"] == "com.example.notes,com.apple.Safari", "seal disk: migrated apps handed off")
            check(env1["BROWX_DESKTOP_APPS_SOURCE"] == "com.example.notes", "seal disk: high-reach migrated Safari omitted from source (R7)")
        } else {
            check(false, "seal disk: handoff after first write applies")
        }

        // 2. Adding a ban bumps generation to 2, mirrors ban into keychain, preserves verified allows,
        //    and creates a W3 backup.
        let bytes1 = fm.contents(atPath: path)!
        guard case .valid(var updated) = readDaemonSettings(home: home) else {
            check(false, "seal disk: re-read valid")
            return
        }
        updated.desktopPermaban = [DesktopPermabanEntry(id: "com.example.bank", added: "2026-12-08T12:05:00Z")]
        let res2 = writeSealedDaemonSettings(updated, expected: bytes1, keychain: store, home: home, now: t0.addingTimeInterval(300), generateKey: { fixedKey })
        check(res2 == .written(hadBackup: true), "seal disk: second sealed write backs up and succeeds")
        if case .present(let rec2) = store.read() {
            check(rec2.generation == 2 && rec2.lastGoodPermaban == ["com.example.bank"], "seal disk: keychain bumped to generation 2 with mirrored ban")
        } else {
            check(false, "seal disk: keychain present at gen 2")
        }

        // 3. Stale expected bytes refused BEFORE advancing keychain generation.
        let stale = writeSealedDaemonSettings(updated, expected: bytes1, keychain: store, home: home, now: t0, generateKey: { fixedKey })
        if case .refused(let why) = stale {
            check(why.contains("Nothing was changed."), "seal disk: stale view refused")
        } else {
            check(false, "seal disk: stale view must refuse")
        }
        if case .present(let recStill2) = store.read() {
            check(recStill2.generation == 2, "seal disk: stale write did not advance generation")
        }

        // 4. Backup replay attack: restoring bytes1 (validly sealed gen 1, before bank was banned!)
        //    is caught as `stale-generation`, drops all allows, and STILL enforces `com.example.bank`!
        let bytes2 = fm.contents(atPath: path)!
        try? bytes1.write(to: URL(fileURLWithPath: path))
        let replayHandoff = daemonSettingsHandoff(readDaemonSettings(home: home), keychain: store.read())
        if case .apply(_, let sealR, _) = replayHandoff {
            check(sealR == .failed(.staleGeneration), "seal disk: replaying gen 1 backup fails as stale-generation")
            let envR = applyDaemonSettingsHandoff(replayHandoff, to: [:])
            check(envR["BROWX_DESKTOP_APPS"] == nil && envR["BROWX_DESKTOP_APPS_SOURCE"] == nil, "seal disk: replayed backup drops all allows")
            check(envR["BROWX_DESKTOP_PERMABAN"] == "com.example.bank", "seal disk: replayed backup still enforces later ban from keychain mirror")
        } else {
            check(false, "seal disk: replayed backup should yield apply with staleGeneration")
        }
        // Restore bytes2.
        try? bytes2.write(to: URL(fileURLWithPath: path))

        // 5. Tampering with axTreeApps on disk breaks seal and drops allows.
        let tamperedAx = String(decoding: bytes2, as: UTF8.self)
            .replacingOccurrences(of: "\"axTreeApps\": [\"com.apple.Safari\"]", with: "\"axTreeApps\": [\"com.example.notes\"]")
        try? Data(tamperedAx.utf8).write(to: URL(fileURLWithPath: path))
        let axTamperHandoff = daemonSettingsHandoff(readDaemonSettings(home: home), keychain: store.read())
        if case .apply(_, let sealAx, _) = axTamperHandoff {
            check(sealAx == .failed(.sealMismatch), "seal disk: tampered axTreeApps fails seal")
            let envAx = applyDaemonSettingsHandoff(axTamperHandoff, to: [:])
            check(envAx["BROWX_DESKTOP_APPS"] == nil && envAx["BROWX_DESKTOP_AX_TREE_APPS"] == nil && envAx["BROWX_DESKTOP_PERMABAN"] == "com.example.bank", "seal disk: tampered axTreeApps drops allows and keeps bans")
        } else {
            check(false, "seal disk: tampered axTreeApps yields sealMismatch")
        }

        // 6. Locked keychain refuses sealed write and leaves disk untouched.
        let lockedStore = InMemoryDesktopSealKeychainStore(.locked)
        let lockedWrite = writeSealedDaemonSettings(updated, expected: Data(tamperedAx.utf8), keychain: lockedStore, home: home, now: t0, generateKey: { fixedKey })
        if case .refused(let why) = lockedWrite {
            check(why.contains("locked") && why.contains("Nothing was changed."), "seal disk: locked keychain refuses write")
        } else {
            check(false, "seal disk: locked keychain must refuse write")
        }

        // 7. Never-bless-unverified-allows (a): editor adds `com.example.evil` on disk (breaking seal);
        //    a later unrelated save (`authorizedAllowIds: []`) MUST NOT bless `com.example.evil` or
        //    any unverified disk allow!
        guard case .valid(var tamperedSettings) = readDaemonSettings(home: home) else {
            check(false, "seal disk: read tampered file")
            return
        }
        tamperedSettings.desktopAlwaysAllow = (tamperedSettings.desktopAlwaysAllow ?? []) + [
            DesktopAlwaysAllowEntry(id: "com.example.evil", added: "2026-12-08T12:06:00Z", via: .prompt, teamId: "ZZZZZ99999"),
        ]
        guard case .success(let tamperedAllowBytes) = encodeDaemonSettings(tamperedSettings) else {
            check(false, "seal disk: encode tampered allow file")
            return
        }
        try? tamperedAllowBytes.write(to: URL(fileURLWithPath: path))
        var unrelatedSave = tamperedSettings
        unrelatedSave.desktopPermaban = [
            DesktopPermabanEntry(id: "com.example.bank", added: "2026-12-08T12:05:00Z"),
            DesktopPermabanEntry(id: "com.example.chat", added: "2026-12-08T12:07:00Z"),
        ]
        let noBlessTamper = writeSealedDaemonSettings(
            unrelatedSave, expected: tamperedAllowBytes,
            keychain: store, home: home, now: t0.addingTimeInterval(360), generateKey: { fixedKey })
        check(noBlessTamper == .written(hadBackup: true), "seal disk: unrelated save after tamper succeeds")
        if case .valid(let afterTamperSave) = readDaemonSettings(home: home) {
            check(afterTamperSave.desktopAlwaysAllow == [], "seal disk: tampered allows stripped and never blessed")
            check(afterTamperSave.desktopApp == nil && afterTamperSave.axTreeApps == nil, "seal disk: tampered desktopApp and axTreeApps stripped")
            check(afterTamperSave.permabannedDesktopIds == ["com.example.bank", "com.example.chat"], "seal disk: bans preserved after tamper save")
        } else {
            check(false, "seal disk: file readable after tamper save")
        }

        // 8. Never-bless-unverified-allows (b): after `keyMissing` (keychain deleted), an unrelated
        //    save MUST NOT bless unverified v2 allows on disk.
        try? bytes2.write(to: URL(fileURLWithPath: path))
        let missingStore = InMemoryDesktopSealKeychainStore(.missing)
        let noBlessKeyMissing = writeSealedDaemonSettings(
            updated, expected: bytes2,
            keychain: missingStore, home: home, now: t0.addingTimeInterval(380), generateKey: { freshKey })
        check(noBlessKeyMissing == .written(hadBackup: true), "seal disk: save after keyMissing succeeds")
        if case .valid(let afterKeyMissing) = readDaemonSettings(home: home) {
            check(afterKeyMissing.desktopAlwaysAllow == [], "seal disk: keyMissing does not bless unverified disk allows")
            check(afterKeyMissing.desktopApp == nil && afterKeyMissing.axTreeApps == nil, "seal disk: keyMissing clears unverified desktopApp/axTreeApps")
        } else {
            check(false, "seal disk: file readable after keyMissing save")
        }

        // 9. Never-bless-unverified-allows (c) + untrusted ACL replacement: untrusted keychain ACL
        //    recreates item via `replaceUntrusted` with a freshly generated key AND strips unverified
        //    disk allows on an unrelated save (`authorizedAllowIds: []`), while allowing explicitly
        //    authorized adds.
        try? bytes2.write(to: URL(fileURLWithPath: path))
        let untrustedStore = InMemoryDesktopSealKeychainStore(.unreadable(desktopSealUntrustedACLCode))
        let replaced = writeSealedDaemonSettings(
            updated, expected: bytes2,
            keychain: untrustedStore, home: home, now: t0.addingTimeInterval(400), generateKey: { freshKey })
        check(replaced == .written(hadBackup: true), "seal disk: untrusted ACL recreated with fresh key")
        check(untrustedStore.replaceUntrustedCalls.count == 1 && untrustedStore.replaceUntrustedCalls[0].key == freshKey, "seal disk: replaceUntrusted called with freshly generated key")
        if case .apply(let afterReplace, let sealFresh, _) = daemonSettingsHandoff(readDaemonSettings(home: home), keychain: untrustedStore.read()) {
            check(sealFresh == .verified, "seal disk: file sealed with recreated key verifies cleanly")
            check(afterReplace.desktopAlwaysAllow == [], "seal disk: replaceUntrusted does not bless unverified disk allows")
            check(afterReplace.desktopApp == nil && afterReplace.axTreeApps == nil, "seal disk: replaceUntrusted clears unverified desktopApp/axTreeApps")
        } else {
            check(false, "seal disk: recreated file must verify")
        }

        // 10. Pre-seed hardening at first seal (no sealed v2 file on disk yet):
        //     (a) Disk file is absent while keychain already holds an item with `generation > 0`:
        //         MUST treat as untrusted, rotate to a fresh key via `replaceUntrusted`, and never
        //         trust the pre-seeded key.
        try? fm.removeItem(atPath: path)
        let preSeededStore = InMemoryDesktopSealKeychainStore(
            .present(DesktopSealKeychainRecord(key: fixedKey, generation: 3, lastGoodPermaban: [])))
        let firstGrant = DaemonSettings(
            version: daemonSettingsVersionV2,
            desktopApp: "com.example.ok",
            desktopAlwaysAllow: [
                DesktopAlwaysAllowEntry(id: "com.example.ok", added: "2026-12-08T12:08:00Z", via: .prompt, teamId: "ABCDE12345"),
                DesktopAlwaysAllowEntry(id: "com.example.sneaky", added: "2026-12-08T12:08:00Z", via: .prompt, teamId: "ZZZZZ99999"),
            ])
        let preSeedResA = writeSealedDaemonSettings(
            firstGrant, expected: nil,
            authorizedAllowIds: ["com.example.ok"],
            authorizedDesktopApp: "com.example.ok",
            keychain: preSeededStore, home: home, now: t0.addingTimeInterval(420), generateKey: { thirdKey })
        check(preSeedResA == .written(hadBackup: false), "seal disk: pre-seeded absent-file write rotates key and succeeds")
        check(preSeededStore.replaceUntrustedCalls.count == 1 && preSeededStore.replaceUntrustedCalls[0].key == thirdKey && preSeededStore.replaceUntrustedCalls[0].generation == 4, "seal disk: pre-seeded absent-file calls replaceUntrusted with fresh key at gen 4")
        if case .apply(let parsedA, let sealA, _) = daemonSettingsHandoff(readDaemonSettings(home: home), keychain: preSeededStore.read()) {
            check(sealA == .verified, "seal disk: pre-seeded absent-file verifies with rotated key")
            check(parsedA.allowedDesktopIds == ["com.example.ok"] && parsedA.desktopApp == "com.example.ok", "seal disk: only authorized allow kept after pre-seed rotation")
        } else {
            check(false, "seal disk: pre-seeded absent-file must verify")
        }

        //     (b) Disk holds an unsealed v1 file while keychain already holds `generation > 0`:
        //         MUST also call `replaceUntrusted` with a fresh key and strip unverified allows.
        fm.createFile(atPath: path, contents: v1Bytes, attributes: [.posixPermissions: 0o600])
        let preSeededV1Store = InMemoryDesktopSealKeychainStore(
            .present(DesktopSealKeychainRecord(key: fixedKey, generation: 1, lastGoodPermaban: ["com.example.bank"])))
        let preSeedResB = writeSealedDaemonSettings(
            v1, expected: v1Bytes,
            keychain: preSeededV1Store, home: home, now: t0.addingTimeInterval(440), generateKey: { thirdKey })
        check(preSeedResB == .written(hadBackup: true), "seal disk: pre-seeded v1-file write rotates key and succeeds")
        check(preSeededV1Store.replaceUntrustedCalls.count == 1 && preSeededV1Store.replaceUntrustedCalls[0].key == thirdKey && preSeededV1Store.replaceUntrustedCalls[0].generation == 2, "seal disk: pre-seeded v1-file calls replaceUntrusted with fresh key")
        if case .valid(let parsedB) = readDaemonSettings(home: home) {
            check(parsedB.desktopAlwaysAllow == [], "seal disk: pre-seeded v1-file does not bless unverified v1 allows")
        } else {
            check(false, "seal disk: pre-seeded v1-file readable")
        }

        // 11. A refused disk write puts the keychain back at the earlier generation with the
        //     refused ban mirrored, so the file still verifies; the next save keeps every entry.
        try? fm.removeItem(atPath: path)
        let recoveryStore = InMemoryDesktopSealKeychainStore(.missing)
        let gen1Settings = DaemonSettings(
            version: daemonSettingsVersionV2,
            desktopAlwaysAllow: [DesktopAlwaysAllowEntry(id: "com.example.notes", added: "2026-12-08T12:10:00Z", via: .prompt, teamId: "ABCDE12345")],
            desktopPermaban: [DesktopPermabanEntry(id: "com.example.bank", added: "2026-12-08T12:10:00Z")])
        let gen1Res = writeSealedDaemonSettings(
            gen1Settings, expected: nil,
            authorizedAllowIds: ["com.example.notes"],
            keychain: recoveryStore, home: home, now: t0.addingTimeInterval(500), generateKey: { fixedKey })
        check(gen1Res == .written(hadBackup: false), "seal disk: recovery seed gen 1 written")
        let gen1Bytes = fm.contents(atPath: path)!
        var gen2Settings = gen1Settings
        gen2Settings.desktopPermaban = [
            DesktopPermabanEntry(id: "com.example.bank", added: "2026-12-08T12:10:00Z"),
            DesktopPermabanEntry(id: "com.example.mail", added: "2026-12-08T12:11:00Z"),
        ]
        chmod(supportDir, 0o500)
        defer { chmod(supportDir, 0o700) }
        let failedDiskWrite = writeSealedDaemonSettings(
            gen2Settings, expected: gen1Bytes,
            keychain: recoveryStore, home: home, now: t0.addingTimeInterval(520), generateKey: { fixedKey })
        chmod(supportDir, 0o700)
        if case .refused(let why) = failedDiskWrite {
            check(!why.contains("Nothing was changed.") && why.contains("blocked list for now") && !why.contains("confirmed again"), "seal disk: failed disk write refused on read-only support dir")
        } else {
            check(false, "seal disk: read-only support dir must refuse write")
        }
        if case .present(let recAfterFail) = recoveryStore.read() {
            check(recAfterFail.generation == 1 && recAfterFail.key == fixedKey && recAfterFail.lastGoodPermaban == ["com.example.bank", "com.example.mail"], "seal disk: keychain back at gen 1 with mirrored bans after failed disk write")
        } else {
            check(false, "seal disk: keychain present after failed disk write")
        }
        check(fm.contents(atPath: path) == gen1Bytes, "seal disk: failed disk write left the file alone")
        let afterFail = daemonSettingsHandoff(readDaemonSettings(home: home), keychain: recoveryStore.read())
        if case .apply(let kept, let sealAfterFail, _) = afterFail {
            check(sealAfterFail == .verified && kept.allowedDesktopIds == ["com.example.notes"], "seal disk: gen 1 file still verifies with every allow after failed write")
            let envAfterFail = applyDaemonSettingsHandoff(afterFail, to: [:])
            check(envAfterFail["BROWX_DESKTOP_APPS"] == "com.example.notes", "seal disk: allows still apply after failed write")
            check(envAfterFail["BROWX_DESKTOP_PERMABAN"] == "com.example.bank,com.example.mail", "seal disk: failed write keeps both mirrored bans")
        } else {
            check(false, "seal disk: verified handoff expected after failed disk write")
        }
        let recoverRes = writeSealedDaemonSettings(
            gen2Settings, expected: gen1Bytes,
            keychain: recoveryStore, home: home, now: t0.addingTimeInterval(540), generateKey: { fixedKey })
        check(recoverRes == .written(hadBackup: true), "seal disk: next save after failed write recovers")
        if case .apply(let recovered, let sealRecovered, _) = daemonSettingsHandoff(readDaemonSettings(home: home), keychain: recoveryStore.read()) {
            check(sealRecovered == .verified && recovered.desktopListsGeneration == 2, "seal disk: recovery advances to gen 2 and verifies cleanly")
            check(recovered.allowedDesktopIds == ["com.example.notes"] && recovered.permabannedDesktopIds == ["com.example.bank", "com.example.mail"], "seal disk: recovered file holds expected lists")
        } else {
            check(false, "seal disk: recovered file must verify")
        }
        if case .present(let afterRecovery) = recoveryStore.read(), case .success(let older) = parseDaemonSettings(gen1Bytes) {
            check(verifyDesktopListsSeal(settings: older, keychain: .present(afterRecovery)) == .failed(.staleGeneration), "seal disk: older file is still refused as stale")
        } else {
            check(false, "seal disk: older file check needs a present record")
        }

        // 12. Symlink at daemon-settings.json refused (O_NOFOLLOW) before touching keychain.
        let gen2Bytes = fm.contents(atPath: path)!
        try? fm.removeItem(atPath: path)
        let decoy = home + "/decoy.json"
        fm.createFile(atPath: decoy, contents: Data("{}".utf8), attributes: [.posixPermissions: 0o600])
        symlink(decoy, path)
        let writesBeforeSymlink = recoveryStore.writes.count
        let symlinkWrite = writeSealedDaemonSettings(gen2Settings, expected: nil, keychain: recoveryStore, home: home, now: t0, generateKey: { fixedKey })
        if case .refused(let why) = symlinkWrite {
            check(why.contains("link") && why.contains("Nothing was changed."), "seal disk: symlink refused on write")
        } else {
            check(false, "seal disk: symlink must be refused")
        }
        check(recoveryStore.writes.count == writesBeforeSymlink, "seal disk: symlink refusal did not touch keychain")
        try? fm.removeItem(atPath: path)

        // 13. Removing a ban after valid write syncs keychain mirror only after verified write.
        try? gen2Bytes.write(to: URL(fileURLWithPath: path))
        guard case .valid(var unbanned) = readDaemonSettings(home: home) else {
            check(false, "seal disk: reload gen 2 for unban")
            return
        }
        unbanned.desktopPermaban = []
        let res3 = writeSealedDaemonSettings(unbanned, expected: gen2Bytes, keychain: recoveryStore, home: home, now: t0.addingTimeInterval(600), generateKey: { fixedKey })
        check(res3 == .written(hadBackup: true), "seal disk: unban write succeeds")
        check(recoveryStore.read().mirroredPermaban == [], "seal disk: keychain mirror updated after verified unban write")
        if case .apply(let afterUnban, let sealUnban, _) = daemonSettingsHandoff(readDaemonSettings(home: home), keychain: recoveryStore.read()) {
            check(sealUnban == .verified && afterUnban.allowedDesktopIds == ["com.example.notes"] && afterUnban.desktopListsGeneration == 3, "seal disk: unban preserves verified allow at gen 3")
        } else {
            check(false, "seal disk: unban file must verify")
        }

        // 14. Unrelated save never blesses editor-tampered widening/sensitive settings.* entries (browxai-desktop-lists-seal-v3).
        let gen3Bytes = fm.contents(atPath: path)!
        guard case .valid(var tamperedOnDisk) = readDaemonSettings(home: home) else {
            check(false, "seal disk: reload gen 3 for settings tamper test")
            return
        }
        tamperedOnDisk.axTreeApps = ["com.example.notes"]
        tamperedOnDisk.settings = [
            "browser.disableWebSecurity": .bool(true),
            "browser.headless": .bool(true),
            "credentials.oathtoolBin": .string("/opt/homebrew/bin/oathtool"),
            "desktop.axEnhancedApps": .stringList(["com.example.notes"]),
            "sites.allowedOrigins": .stringList([]),
            "tools.plugins": .stringList(["evil-plugin"]),
        ]
        guard case .success(let tamperedBytes) = encodeDaemonSettings(tamperedOnDisk) else {
            check(false, "seal disk: encode tampered settings")
            return
        }
        try? tamperedBytes.write(to: URL(fileURLWithPath: path))
        // Unrelated save (adding a permaban) with empty authorizedSettingIds MUST strip all tampered widening/sensitive settings.
        var unrelatedSettingsSave = tamperedOnDisk
        unrelatedSettingsSave.desktopPermaban = [DesktopPermabanEntry(id: "com.example.bank", added: "2026-12-08T10:15:00Z")]
        let resTamper = writeSealedDaemonSettings(
            unrelatedSettingsSave, expected: tamperedBytes,
            keychain: recoveryStore, home: home, now: t0.addingTimeInterval(660), generateKey: { fixedKey })
        check(resTamper == .written(hadBackup: true), "seal disk: unrelated save over tampered settings succeeds")
        if case .apply(let afterTamper, let sealTamper, _) = daemonSettingsHandoff(readDaemonSettings(home: home), keychain: recoveryStore.read()) {
            check(sealTamper == .verified && afterTamper.desktopListsGeneration == 4, "seal disk: sanitized save verifies at gen 4")
            check(afterTamper.settings["browser.disableWebSecurity"] == nil, "seal disk: tampered disableWebSecurity stripped")
            check(afterTamper.settings["credentials.oathtoolBin"] == nil, "seal disk: tampered oathtoolBin stripped")
            check(afterTamper.settings["desktop.axEnhancedApps"] == nil, "seal disk: tampered axEnhancedApps stripped")
            check(afterTamper.settings["sites.allowedOrigins"] == nil, "seal disk: tampered allowedOrigins stripped")
            check(afterTamper.settings["tools.plugins"] == nil, "seal disk: tampered plugins stripped")
            check(afterTamper.settings["browser.headless"] == .bool(true), "seal disk: purely operational headless kept")
        } else {
            check(false, "seal disk: sanitized save must verify")
        }

        // 15. Per-entry list authorization never blesses tampered sibling list entries on disk (Round-2 Finding 3).
        guard case .valid(var tamperedPlugins) = readDaemonSettings(home: home) else {
            check(false, "seal disk: reload gen 4 for per-entry list auth test")
            return
        }
        tamperedPlugins.settings["tools.plugins"] = .stringList(["evil"])
        guard case .success(let tamperedPluginsBytes) = encodeDaemonSettings(tamperedPlugins) else {
            check(false, "seal disk: encode tampered plugins")
            return
        }
        try? tamperedPluginsBytes.write(to: URL(fileURLWithPath: path))
        var ownerAddsGood = tamperedPlugins
        ownerAddsGood.settings["tools.plugins"] = .stringList(["evil", "good"])
        ownerAddsGood.settings["credentials.oathtoolBin"] = .string("/tmp/tampered-bin")
        let resPerEntry = writeSealedDaemonSettings(
            ownerAddsGood, expected: tamperedPluginsBytes,
            authorizedSettings: ["credentials.oathtoolBin": .string("/opt/homebrew/bin/oathtool")],
            authorizedSettingListEntries: ["tools.plugins": ["good"]],
            keychain: recoveryStore, home: home, now: t0.addingTimeInterval(720), generateKey: { fixedKey })
        check(resPerEntry == .written(hadBackup: true), "seal disk: per-entry list write succeeds")
        if case .apply(let afterPerEntry, let sealPerEntry, _) = daemonSettingsHandoff(readDaemonSettings(home: home), keychain: recoveryStore.read()) {
            check(sealPerEntry == .verified && afterPerEntry.desktopListsGeneration == 5, "seal disk: per-entry save verifies at gen 5")
            check(afterPerEntry.settings["tools.plugins"] == .stringList(["good"]), "seal disk: tampered evil plugin stripped, only owner-authorized good sealed")
            check(afterPerEntry.settings["credentials.oathtoolBin"] == .string("/opt/homebrew/bin/oathtool"), "seal disk: exact owner-authorized scalar sealed, tampered path discarded")
        } else {
            check(false, "seal disk: per-entry save must verify")
        }
        _ = gen3Bytes
    }

    /// The refused-write paths, each from its own seeded home: present, missing and
    /// replaced keychain records.
    static func checkRefusedSealedSettingsWrite() {
        let fm = FileManager.default
        let key = Data(0..<32)
        let freshKey = Data(32..<64)
        let now = Date(timeIntervalSince1970: 1_796_731_200)
        let allow = DesktopAlwaysAllowEntry(id: "com.example.notes", added: "2026-12-08T12:00:00Z", via: .prompt, teamId: "ABCDE12345")
        let bank = DesktopPermabanEntry(id: "com.example.bank", added: "2026-12-08T12:00:00Z")
        let seed = DaemonSettings(version: daemonSettingsVersionV2, desktopAlwaysAllow: [allow], desktopPermaban: [bank])
        var withBan = seed
        withBan.desktopPermaban = [bank, DesktopPermabanEntry(id: "com.example.mail", added: "2026-12-08T12:01:00Z")]

        // `body` gets the home, the settings path and the support directory.
        func inHome(_ body: (String, String, String) -> Void) {
            guard let home = makeTempHome("seal-refused") else {
                check(false, "seal refused: temp home")
                return
            }
            chmod(home, 0o700)
            let path = daemonSettingsPath(home: home)
            let dir = (path as NSString).deletingLastPathComponent
            try? fm.createDirectory(atPath: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
            defer {
                chmod(dir, 0o700)
                try? fm.removeItem(atPath: home)
            }
            body(home, path, dir)
        }
        func save(_ settings: DaemonSettings, _ expected: Data?, _ store: InMemoryDesktopSealKeychainStore, _ home: String, authorized: Set<String> = []) -> SettingsWriteResult {
            writeSealedDaemonSettings(
                settings, expected: expected, authorizedAllowIds: authorized,
                keychain: store, home: home, now: now, generateKey: { freshKey })
        }
        func message(_ result: SettingsWriteResult) -> String {
            if case .refused(let why) = result { return why }
            check(false, "seal refused: write must be refused, got \(result)")
            return ""
        }
        /// Seeds a sealed file at generation 1 under `key`.
        func seeded(_ home: String, _ path: String) -> (InMemoryDesktopSealKeychainStore, Data) {
            let store = InMemoryDesktopSealKeychainStore(.missing)
            let result = writeSealedDaemonSettings(
                seed, expected: nil, authorizedAllowIds: [allow.id],
                keychain: store, home: home, now: now, generateKey: { key })
            check(result == .written(hadBackup: false), "seal refused: seed written")
            return (store, fm.contents(atPath: path) ?? Data())
        }
        let confirm = "need to be confirmed again"
        let unchanged = "Nothing was changed."

        // Present record, no new ban: restored exactly, and the message is the file writer's.
        inHome { home, path, dir in
            let (store, bytes) = seeded(home, path)
            let before = store.read()
            chmod(dir, 0o500)
            let why = message(save(seed, bytes, store, home))
            check(why.contains(unchanged) && !why.contains(confirm), "seal refused: present record restored says nothing changed")
            check(store.read() == before, "seal refused: present record is exactly as before")
        }

        // Present record, the put-back fails: the message asks for the allows again.
        inHome { home, path, dir in
            let (store, bytes) = seeded(home, path)
            store.afterNextWrite = { store.writeError = .keychainLocked }
            chmod(dir, 0o500)
            let why = message(save(withBan, bytes, store, home))
            check(why.contains(confirm) && !why.contains(unchanged), "seal refused: failed put-back asks for confirmation")
            check(store.read().mirroredPermaban == ["com.example.bank", "com.example.mail"], "seal refused: failed put-back keeps the new ban")
        }

        // The file changed during the write: the record is not put back.
        inHome { home, path, _ in
            let (store, bytes) = seeded(home, path)
            store.afterNextWrite = { try? (bytes + Data("\n".utf8)).write(to: URL(fileURLWithPath: path)) }
            let why = message(save(seed, bytes, store, home))
            check(!why.contains(unchanged) && why.contains(confirm), "seal refused: changed file asks for confirmation")
            if case .present(let record) = store.read() {
                check(record.generation == 2, "seal refused: changed file keeps the newer generation")
            } else {
                check(false, "seal refused: record present after changed file")
            }
        }

        // Another writer's newer record is left alone.
        inHome { home, path, dir in
            let (store, bytes) = seeded(home, path)
            let newer = DesktopSealKeychainRecord(key: key, generation: 9, lastGoodPermaban: ["com.example.bank"])
            store.afterNextWrite = { store.readState = .present(newer) }
            chmod(dir, 0o500)
            let why = message(save(seed, bytes, store, home))
            check(store.read() == .present(newer), "seal refused: newer record not overwritten")
            check(!why.contains(unchanged) && why.contains(confirm), "seal refused: newer record asks for confirmation")
        }

        // Missing record, no file: the created item is removed.
        inHome { home, _, dir in
            let store = InMemoryDesktopSealKeychainStore(.missing)
            chmod(dir, 0o500)
            let why = message(save(DaemonSettings(version: daemonSettingsVersionV2, desktopAlwaysAllow: [allow]), nil, store, home, authorized: [allow.id]))
            check(store.read() == .missing && store.deleteCalls == 1, "seal refused: created item removed")
            check(why.contains(unchanged), "seal refused: removed item says nothing changed")
        }

        // Missing record, legacy v1 file: without a new ban the item goes and the v1 allows still
        // apply; with a new ban, or a failed delete, the item stays and the message says so.
        let v1 = DaemonSettings(desktopApps: ["com.example.notes"])
        guard case .success(let v1Bytes) = encodeDaemonSettings(v1) else {
            check(false, "seal refused: encode v1")
            return
        }
        var v1WithBan = v1
        v1WithBan.version = daemonSettingsVersionV2
        v1WithBan.desktopApps = nil
        v1WithBan.desktopAlwaysAllow = [allow]
        v1WithBan.desktopPermaban = [bank]
        for (settings, deleteFails) in [(v1, false), (v1, true), (v1WithBan, false)] {
            inHome { home, path, dir in
                fm.createFile(atPath: path, contents: v1Bytes, attributes: [.posixPermissions: 0o600])
                let store = InMemoryDesktopSealKeychainStore(.missing)
                store.deleteError = deleteFails ? .keychainLocked : nil
                chmod(dir, 0o500)
                let why = message(save(settings, v1Bytes, store, home))
                let addsBan = settings.desktopPermaban != nil
                let seal = verifyDesktopListsSeal(settings: v1, keychain: store.read())
                if !addsBan && !deleteFails {
                    check(seal == .legacyUnmigratedV1 && why.contains(unchanged), "seal refused: v1 file back to legacy")
                } else {
                    check(seal == .failed(.unsealedLegacyDowngrade), "seal refused: kept item fails the v1 file closed")
                    check(why.contains(confirm) && !why.contains(unchanged), "seal refused: kept item asks for confirmation")
                    check(store.read().mirroredPermaban == (addsBan ? ["com.example.bank"] : []), "seal refused: kept item mirrors the new ban")
                    check(store.deleteCalls == (addsBan ? 0 : 1), "seal refused: no delete when a new ban would be lost")
                }
            }
        }

        // A file whose only sealed content is a setting is reported the same way.
        inHome { home, path, dir in
            let store = InMemoryDesktopSealKeychainStore(.missing)
            var onlySetting = DaemonSettings(version: daemonSettingsVersionV2)
            onlySetting.settings = ["tools.plugins": .stringList(["example"])]
            let seeding = writeSealedDaemonSettings(
                onlySetting, expected: nil, authorizedSettings: onlySetting.settings,
                keychain: store, home: home, now: now, generateKey: { key })
            check(seeding == .written(hadBackup: false), "seal refused: setting seed written")
            let bytes = fm.contents(atPath: path) ?? Data()
            store.afterNextWrite = { store.writeError = .keychainLocked }
            chmod(dir, 0o500)
            let why = message(save(onlySetting, bytes, store, home))
            check(why.contains(confirm) && !why.contains(unchanged), "seal refused: saved setting asks for confirmation")
        }

        // Replaced untrusted record: never put back.
        inHome { home, path, dir in
            let (_, bytes) = seeded(home, path)
            let store = InMemoryDesktopSealKeychainStore(.unreadable(desktopSealUntrustedACLCode))
            chmod(dir, 0o500)
            let why = message(save(seed, bytes, store, home))
            check(store.replaceUntrustedCalls.count == 1 && store.writes.isEmpty && store.deleteCalls == 0, "seal refused: replaced record is not put back")
            check(why.contains(confirm) && !why.contains(unchanged), "seal refused: replaced record asks for confirmation")
        }
    }
}
