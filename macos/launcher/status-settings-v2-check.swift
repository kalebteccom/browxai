// Local self-check for RFC 0023 Slice S3:
// - all 36 named validators and env serializers against
//   test/fixtures/app-settings/settings-registry.json (parity with TS),
// - version 2 `"settings"` parser, `onInvalid` rules (`fail-closed`, `ignore`,
//   `strictest`), hard-line / top-level / store-only refusals, duplicate key
//   detection, v1 compatibility, and `encodeDaemonSettings` round-trip against
//   test/fixtures/app-settings/settings-v2-handoff.json,
// - registry-driven launcher handoff, whole-file fail-closed widening clearing,
//   seal interaction with `desktop.axEnhancedApps`, and value-free log lines,
// - defensive handoff re-checks on hand-constructed `DaemonSettings`.
// Not compiled into Browxai.app and not run in CI.

import Darwin
import Foundation

extension StatusModelCheck {
    static func checkSettingsV2AndHandoff() {
        checkAllRegistryValidatorsGolden()
        checkValidatorBoundaryCaps()
        checkPathCanonicalizationAndOriginStrictness()
        checkSettingsV2ParserGolden()
        checkSettingsV2HandoffGolden()
        checkDefensiveSettingsHandoff()
    }

    static func decodeExpectedSettingValue(_ raw: Any) -> SettingValue? {
        if isJSONBool(raw), let b = raw as? Bool {
            return .bool(b)
        }
        if let num = raw as? NSNumber {
            return .int(num.intValue)
        }
        if let s = raw as? String {
            return .string(s)
        }
        if let list = raw as? [String] {
            return .stringList(list)
        }
        if let dict = raw as? [String: [String]] {
            return .originMap(dict)
        }
        if let dict = raw as? [String: Any], dict.isEmpty {
            return .originMap([:])
        }
        return nil
    }

    static func decodeExpectedSettingsDict(_ raw: Any?) -> [String: SettingValue]? {
        guard let obj = raw as? [String: Any] else { return nil }
        var out: [String: SettingValue] = [:]
        for (k, v) in obj {
            guard let decoded = decodeExpectedSettingValue(v) else { return nil }
            out[k] = decoded
        }
        return out
    }

    static func decodeExpectedDiagnostics(_ raw: Any?) -> [SettingDiagnostic] {
        guard let list = raw as? [[String: Any]] else { return [] }
        return list.compactMap { item in
            guard let id = item["id"] as? String,
                let code = item["code"] as? String,
                let actionRaw = item["action"] as? String,
                let action = SettingDiagnosticAction(rawValue: actionRaw)
            else { return nil }
            return SettingDiagnostic(id: id, code: code, action: action)
        }
    }

    /// Run every single one of the 36 validator suites from settings-registry.json
    /// through Swift's `validateSettingJSONValue` and `serializeSettingValueForEnv`.
    static func checkAllRegistryValidatorsGolden() {
        let path = goldenDirectory + "/settings-registry.json"
        guard let data = FileManager.default.contents(atPath: path),
            let doc = parseJSONValue(data) as? [String: Any],
            let validators = doc["validators"] as? [String: [String: Any]]
        else {
            check(false, "s3 validators: validators object present in settings-registry.json")
            return
        }
        let usedByRegistry = Set(settingSpecs.compactMap(\.validator))
        check(Set(validators.keys) == usedByRegistry, "s3 validators: covers all \(usedByRegistry.count) registry validators")

        for name in validators.keys.sorted() {
            let suite = validators[name] ?? [:]
            let accepted = suite["accepted"] as? [[String: Any]] ?? []
            let refused = suite["refused"] as? [[String: Any]] ?? []
            check(!accepted.isEmpty && !refused.isEmpty, "s3 validators: \(name) has accepted and refused cases")

            for (idx, item) in accepted.enumerated() {
                guard let raw = item["value"] else {
                    check(false, "s3 validators: \(name) accepted[\(idx)] value present")
                    continue
                }
                switch validateSettingJSONValue(validator: name, raw: raw) {
                case .valid(let decoded):
                    if let expectedEnv = item["env"] as? String {
                        let actualEnv = serializeSettingValueForEnv(decoded)
                        check(
                            actualEnv == expectedEnv,
                            "s3 validators: \(name) accepted[\(idx)] env '\(actualEnv)' == '\(expectedEnv)'")
                    }
                    check(
                        validateSettingValue(validator: name, value: decoded) == nil,
                        "s3 validators: \(name) accepted[\(idx)] typed re-validation passes")
                case .invalid(let code):
                    check(false, "s3 validators: \(name) accepted[\(idx)] unexpectedly refused with \(code)")
                }
            }

            for (idx, item) in refused.enumerated() {
                guard let raw = item["value"], let wantCode = item["code"] as? String else {
                    check(false, "s3 validators: \(name) refused[\(idx)] value/code present")
                    continue
                }
                switch validateSettingJSONValue(validator: name, raw: raw) {
                case .valid:
                    check(false, "s3 validators: \(name) refused[\(idx)] unexpectedly accepted (wanted \(wantCode))")
                case .invalid(let gotCode):
                    check(
                        gotCode == wantCode,
                        "s3 validators: \(name) refused[\(idx)] code '\(gotCode)' == '\(wantCode)'")
                }
            }
        }
    }

    static func checkValidatorBoundaryCaps() {
        let exactStr = String(repeating: "a", count: maxSettingStringLength)
        let overStr = String(repeating: "a", count: maxSettingStringLength + 1)
        check(
            validateSettingJSONValue(validator: "non-empty-string", raw: exactStr) == .valid(.string(exactStr)),
            "s3 caps: 4096-char string accepted")
        check(
            validateSettingJSONValue(validator: "non-empty-string", raw: overStr) == .invalid(code: "string-too-long"),
            "s3 caps: 4097-char string refused")

        let exactList = (0..<maxSettingListItems).map { "k\($0)" }
        let overList = (0...maxSettingListItems).map { "k\($0)" }
        check(
            validateSettingJSONValue(validator: "non-empty-string-list", raw: exactList) == .valid(.stringList(exactList)),
            "s3 caps: 64 list items accepted")
        check(
            validateSettingJSONValue(validator: "non-empty-string-list", raw: overList) == .invalid(code: "too-many-items"),
            "s3 caps: 65 list items refused")

        var overMap: [String: [String]] = [:]
        for i in 0...maxSettingListItems {
            overMap["acct\(i)"] = ["https://app.example.com"]
        }
        check(
            validateSettingJSONValue(validator: "credential-origins-map", raw: overMap) == .invalid(code: "too-many-items"),
            "s3 caps: 65 credential map accounts refused")

        check(
            validateSettingJSONValue(validator: "loopback-url", raw: "http://user@127.0.0.1:9222")
                == .invalid(code: "url-userinfo-not-allowed"),
            "s3 caps: loopback URL userinfo refused")
        let withSecretParts = ["http://user", "pw"].joined(separator: ":") + "@127.0.0.1:9222"
        check(
            validateSettingJSONValue(validator: "loopback-url", raw: withSecretParts)
                == .invalid(code: "url-userinfo-not-allowed"),
            "s3 caps: loopback URL userinfo with separator refused")
        check(
            validateSettingJSONValue(validator: "non-loopback-http-url", raw: "https://user@phone.local:8100")
                == .invalid(code: "url-userinfo-not-allowed"),
            "s3 caps: non-loopback HTTP URL userinfo refused")
    }

    static func checkPathCanonicalizationAndOriginStrictness() {
        // Strict origin-list checks (userinfo, path, trailing slash, query, fragment).
        let withSecretOrigin = ["https://user", "pw"].joined(separator: ":") + "@app.example.com"
        check(
            validateSettingJSONValue(validator: "origin-list", raw: ["https://user@app.example.com"])
                == .invalid(code: "url-userinfo-not-allowed"),
            "s3 origin: user@ refused")
        check(
            validateSettingJSONValue(validator: "origin-list", raw: [withSecretOrigin])
                == .invalid(code: "url-userinfo-not-allowed"),
            "s3 origin: userinfo with separator refused")
        for bad in [
            "https://app.example.com/foo",
            "https://app.example.com/",
            "https://app.example.com?a=1",
            "https://app.example.com?",
            "https://app.example.com#frag",
            "https://app.example.com#",
        ] {
            check(
                validateSettingJSONValue(validator: "origin-list", raw: [bad])
                    == .invalid(code: "invalid-origin"),
                "s3 origin: \(bad) refused")
        }

        // Lexical dot-dot canonicalization: returned value never contains `..`.
        check(
            validateSettingJSONValue(validator: "workspace-path", raw: "/tmp/sub/../browxai-work")
                == .valid(.string("/tmp/browxai-work")),
            "s3 path: absolute dot-dot normalized cleanly")
        check(
            validateSettingJSONValue(validator: "workspace-path", raw: "~/sub/../browxai-work")
                == .valid(.string("~/browxai-work")),
            "s3 path: tilde dot-dot normalized cleanly")
        check(
            validateSettingJSONValue(validator: "workspace-path", raw: "~/sub/../Library/Application Support/Browxai")
                == .invalid(code: "path-app-support"),
            "s3 path: tilde dot-dot into Application Support refused")
        check(
            validateSettingJSONValue(validator: "workspace-path", raw: "~/../other/work")
                == .invalid(code: "path-not-normalized"),
            "s3 path: tilde dot-dot escaping home refused")

        // macOS Firmlink and Volume mount aliases (constructed from segments).
        let firmlinkAppSupport = [
            "", "System", "Volumes", "Data", "Users", "alice", "Library", "Application Support", "Browxai",
        ].joined(separator: "/")
        let firmlinkHome = ["", "System", "Volumes", "Data", "Users", "alice"].joined(separator: "/")
        let volumeAppSupport = [
            "", "Volumes", "Macintosh HD", "Users", "alice", "Library", "Application Support", "Browxai", "run",
        ].joined(separator: "/")
        let volumeHome = ["", "Volumes", "Macintosh HD", "Users", "alice"].joined(separator: "/")
        check(
            validateSettingJSONValue(validator: "workspace-path", raw: firmlinkAppSupport)
                == .invalid(code: "path-app-support"),
            "s3 path: System/Volumes/Data App Support refused")
        check(
            validateSettingJSONValue(validator: "workspace-path", raw: firmlinkHome)
                == .invalid(code: "path-too-broad"),
            "s3 path: System/Volumes/Data home refused")
        check(
            validateSettingJSONValue(validator: "workspace-path", raw: volumeAppSupport)
                == .invalid(code: "path-app-support"),
            "s3 path: Volumes/Macintosh HD App Support refused")
        check(
            validateSettingJSONValue(validator: "workspace-path", raw: volumeHome)
                == .invalid(code: "path-too-broad"),
            "s3 path: Volumes/Macintosh HD home refused")
        check(
            validateSettingJSONValue(validator: "workspace-path", raw: "/root")
                == .invalid(code: "path-too-broad"),
            "s3 path: /root refused as path-too-broad")
        check(
            validateSettingJSONValue(validator: "workspace-path", raw: "/var/root")
                == .invalid(code: "path-too-broad"),
            "s3 path: /var/root refused as path-too-broad")
        check(
            validateSettingJSONValue(validator: "workspace-path", raw: "/root/Library/Application Support/Browxai")
                == .invalid(code: "path-app-support"),
            "s3 path: /root Application Support refused")
        check(
            validateSettingJSONValue(validator: "workspace-path", raw: "/home/alice/Library/Application Support/Browxai")
                == .invalid(code: "path-app-support"),
            "s3 path: /home/alice Application Support refused")
        check(
            validateSettingJSONValue(validator: "workspace-path", raw: "/var/root/Library/Application Support/Browxai")
                == .invalid(code: "path-app-support"),
            "s3 path: /var/root Application Support refused")
        check(
            validateSettingJSONValue(validator: "workspace-path", raw: "/root/browxai-work")
                == .valid(.string("/root/browxai-work")),
            "s3 path: /root/browxai-work accepted")

        // Real on-disk symlink (existing and nested non-existent leaf) targeting Application Support.
        let fm = FileManager.default
        let tmpDir = NSTemporaryDirectory() + "browxai-s3-sym-\(getpid())"
        try? fm.removeItem(atPath: tmpDir)
        try? fm.createDirectory(atPath: tmpDir, withIntermediateDirectories: true)
        defer { try? fm.removeItem(atPath: tmpDir) }
        let appSupportTarget = NSHomeDirectory() + "/Library/Application Support/Browxai"
        let linkPath = tmpDir + "/sneaky-app-support"
        symlink(appSupportTarget, linkPath)
        check(
            validateSettingJSONValue(validator: "workspace-path", raw: linkPath)
                == .invalid(code: "path-app-support"),
            "s3 path: real symlink into Application Support refused")
        check(
            validateSettingJSONValue(validator: "workspace-path", raw: linkPath + "/nested")
                == .invalid(code: "path-app-support"),
            "s3 path: nested path under symlink into Application Support refused")
        let safeDir = tmpDir + "/safe-work"
        try? fm.createDirectory(atPath: safeDir, withIntermediateDirectories: true)
        check(
            validateSettingJSONValue(validator: "workspace-path", raw: safeDir) == .valid(.string(safeDir)),
            "s3 path: safe on-disk directory accepted")

        // 17-hop dangling symlink chain must fail closed with path-not-normalized.
        let chainDir = tmpDir + "/chain"
        try? fm.createDirectory(atPath: chainDir, withIntermediateDirectories: true)
        for i in 0..<17 {
            let target = i == 16 ? "\(chainDir)/nonexistent-leaf" : "\(chainDir)/hop-\(i + 1)"
            symlink(target, "\(chainDir)/hop-\(i)")
        }
        check(
            validateSettingJSONValue(validator: "workspace-path", raw: "\(chainDir)/hop-0")
                == .invalid(code: "path-not-normalized"),
            "s3 path: 17-hop dangling symlink chain fails closed")

        // Symlink loop must fail closed with path-not-normalized.
        let loopA = tmpDir + "/loop-a"
        let loopB = tmpDir + "/loop-b"
        symlink(loopB, loopA)
        symlink(loopA, loopB)
        check(
            validateSettingJSONValue(validator: "workspace-path", raw: loopA)
                == .invalid(code: "path-not-normalized"),
            "s3 path: symlink loop fails closed")
    }

    static func checkSettingsV2ParserGolden() {
        let doc = golden("settings-v2-handoff.json")
        let parserCases = doc["parserCases"] as? [[String: Any]] ?? []
        check(parserCases.count >= 25, "s3 parser golden: cases populated")

        for c in parserCases {
            let name = c["name"] as? String ?? "?"
            let text = c["text"] as? String ?? ""
            let accepted = c["accepted"] as? Bool ?? false
            switch parseDaemonSettings(Data(text.utf8)) {
            case .success(let parsed):
                check(accepted, "s3 parser: \(name) should be refused")
                check(parsed.version == c["expectedVersion"] as? Int, "s3 parser: \(name) version")
                let expectedSettings = decodeExpectedSettingsDict(c["expectedSettings"]) ?? [:]
                check(parsed.settings == expectedSettings, "s3 parser: \(name) settings match")
                let expectedDiags = decodeExpectedDiagnostics(c["expectedDiagnostics"])
                check(parsed.settingDiagnostics == expectedDiags, "s3 parser: \(name) diagnostics match")
                if expectedDiags.isEmpty {
                    switch encodeDaemonSettings(parsed) {
                    case .success(let encoded):
                        check(
                            (try? parseDaemonSettings(encoded).get()) == parsed,
                            "s3 encode round-trip: \(name)")
                    case .failure(let err):
                        check(false, "s3 encode: \(name) failed with \(err.code)")
                    }
                }
            case .failure(let err):
                check(!accepted, "s3 parser: \(name) should be accepted, got \(err.code) (\(err.detail ?? "nil"))")
                check(err.code == c["error"] as? String, "s3 parser: \(name) code '\(err.code)'")
                check(err.detail == c["detail"] as? String, "s3 parser: \(name) detail '\(err.detail ?? "nil")'")
                check(
                    !err.message.isEmpty && !err.message.contains("\u{2013}") && !err.message.contains("\u{2014}"),
                    "s3 parser: \(name) message clean")
            }
        }
    }

    static func checkSettingsV2HandoffGolden() {
        let doc = golden("settings-v2-handoff.json")
        let keyB64 = doc["testKeyBase64"] as? String ?? ""
        guard let testKey = decodeStrictBase64Bytes(keyB64, expectedLength: desktopSealKeyBytes) else {
            check(false, "s3 handoff golden: valid 32-byte test key")
            return
        }
        let cases = doc["handoffCases"] as? [[String: Any]] ?? []
        check(cases.count >= 12, "s3 handoff golden: cases populated")
        let defaultCapsCsv = defaultCapabilityNames.joined(separator: ",")
        let hasStricterFailClosedCaps = cases.contains { c in
            guard let outcome = c["expectedOutcome"] as? String, outcome.hasPrefix("failClosed:"),
                let expected = c["expectedEnv"] as? [String: String],
                let caps = expected["BROWX_CAPABILITIES"]
            else { return false }
            return !caps.isEmpty && caps != defaultCapsCsv
        }
        check(hasStricterFailClosedCaps, "s3 handoff golden: covers stricter inherited BROWX_CAPABILITIES on failClosed")

        for c in cases {
            let name = c["name"] as? String ?? "?"
            let fileState: DaemonSettingsState
            if let text = c["fileText"] as? String {
                fileState = daemonSettingsState(.bytes(Data(text.utf8)))
            } else {
                fileState = .absent
            }
            let kc = c["keychain"] as? [String: Any] ?? [:]
            let kcState = kc["state"] as? String ?? "missing"
            let keychain: DesktopSealKeychainRead
            switch kcState {
            case "present":
                let gen = UInt64((kc["generation"] as? Int) ?? 1)
                let lastBans = kc["lastGoodPermaban"] as? [String] ?? []
                keychain = .present(DesktopSealKeychainRecord(
                    key: testKey, generation: gen, lastGoodPermaban: lastBans))
            case "locked":
                keychain = .locked
            case "unreadable":
                keychain = .unreadable(kc["reason"] as? String ?? "unreadable")
            default:
                keychain = .missing
            }

            let handoff = daemonSettingsHandoff(fileState, keychain: keychain)
            let expectedOutcome = c["expectedOutcome"] as? String ?? ""
            switch handoff {
            case .noFile:
                check(expectedOutcome == "noFile", "s3 handoff outcome: \(name) expected \(expectedOutcome)")
            case .apply(_, let seal, _):
                check(expectedOutcome == "apply", "s3 handoff outcome: \(name) expected \(expectedOutcome)")
                if let expectedSeal = c["expectedSeal"] as? String {
                    check(sealDescription(seal) == expectedSeal, "s3 handoff seal: \(name) got \(sealDescription(seal))")
                }
            case .failClosed(let code, _):
                check(
                    expectedOutcome == "failClosed:\(code)",
                    "s3 handoff outcome: \(name) got failClosed:\(code), expected \(expectedOutcome)")
            }

            let inherited = c["inheritedEnv"] as? [String: String] ?? [:]
            let expectedEnv = c["expectedEnv"] as? [String: String] ?? [:]
            let actualEnv = applyDaemonSettingsHandoff(handoff, to: inherited)
            check(actualEnv == expectedEnv, "s3 handoff env: \(name)")

            let expectedLogLines = c["expectedLogLines"] as? [String] ?? []
            let actualLogLines = daemonSettingsHandoffLogLines(handoff)
            check(actualLogLines == expectedLogLines, "s3 handoff logs: \(name)")
            for line in actualLogLines {
                check(!line.contains("secret-bad-engine") && !line.contains("off-please") && !line.contains("10.0.0.99"),
                    "s3 handoff logs redact values: \(name)")
                check(!line.contains("\u{2013}") && !line.contains("\u{2014}"), "s3 handoff logs clean punctuation: \(name)")
            }
        }
    }

    /// Hand-constructed `DaemonSettings` passed directly to `daemonSettingsHandoff`
    /// must enforce the same registry and security boundaries as the parser.
    static func checkDefensiveSettingsHandoff() {
        let v1WithSettings = DaemonSettings(
            version: daemonSettingsVersion, settings: ["browser.headless": .bool(true)])
        check(
            daemonSettingsHandoff(.valid(v1WithSettings)) == .failClosed(code: "invalid-file"),
            "s3 defensive: v1 with settings fails closed")

        let hardLine = DaemonSettings(
            version: daemonSettingsVersionV2, settings: ["advanced.configReadonly": .bool(false)])
        check(
            daemonSettingsHandoff(.valid(hardLine)) == .failClosed(code: "hard-line-key:advanced.configReadonly"),
            "s3 defensive: hard-line key fails closed")

        let topLevelSmuggle = DaemonSettings(
            version: daemonSettingsVersionV2, settings: ["desktop.apps": .stringList(["com.example.evil"])])
        check(
            daemonSettingsHandoff(.valid(topLevelSmuggle)) == .failClosed(code: "top-level-key-in-settings:desktop.apps"),
            "s3 defensive: top-level key smuggled in settings fails closed")

        let storeOnly = DaemonSettings(
            version: daemonSettingsVersionV2, settings: ["browser.actionTimeoutMs": .int(5000)])
        check(
            daemonSettingsHandoff(.valid(storeOnly)) == .failClosed(code: "store-only-key:browser.actionTimeoutMs"),
            "s3 defensive: store-only key in settings fails closed")

        let badFailClosed = DaemonSettings(
            version: daemonSettingsVersionV2, settings: ["desktop.humanIdleMs": .int(-10)])
        check(
            daemonSettingsHandoff(.valid(badFailClosed))
                == .failClosed(code: "invalid-setting-value:desktop.humanIdleMs:invalid-non-negative-int"),
            "s3 defensive: invalid fail-closed value fails closed")

        let badIgnore = DaemonSettings(
            version: daemonSettingsVersionV2,
            settings: ["attach.poolMax": .int(0), "browser.headless": .bool(true)])
        if case .apply(let sanitized, _, _) = daemonSettingsHandoff(.valid(badIgnore)) {
            check(
                sanitized.settings == ["browser.headless": .bool(true)]
                    && sanitized.settingDiagnostics == [
                        SettingDiagnostic(id: "attach.poolMax", code: "invalid-positive-int", action: .ignored)
                    ],
                "s3 defensive: invalid ignore value dropped with diagnostic")
        } else {
            check(false, "s3 defensive: invalid ignore value applies with drop")
        }

        let badStrictest = DaemonSettings(
            version: daemonSettingsVersionV2,
            settings: ["credentials.requireMaskedInput": .string("off")])
        if case .apply(let sanitized, _, _) = daemonSettingsHandoff(.valid(badStrictest)) {
            check(
                sanitized.settings == ["credentials.requireMaskedInput": .bool(true)]
                    && sanitized.settingDiagnostics == [
                        SettingDiagnostic(
                            id: "credentials.requireMaskedInput", code: "not-a-boolean", action: .strictest)
                    ],
                "s3 defensive: invalid strictest value coerced to true")
        } else {
            check(false, "s3 defensive: invalid strictest value applies with coercion")
        }

        let badEnhanced = DaemonSettings(
            version: daemonSettingsVersionV2,
            desktopAlwaysAllow: [
                DesktopAlwaysAllowEntry(id: "com.example.notes", added: "2026-12-08T10:02:00Z", via: .prompt, teamId: "ABCDE12345")
            ],
            settings: ["desktop.axEnhancedApps": .stringList(["com.example.notes"])])
        check(
            daemonSettingsHandoff(.valid(badEnhanced)) == .failClosed(code: "ax-enhanced-app-not-listed"),
            "s3 defensive: axEnhancedApps missing from axTreeApps fails closed")
    }
}
