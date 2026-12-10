// Local self-check for RFC 0023 Slice S6:
// - `daemon-effective.json` model (`status-effective-record-model.swift`):
//   source attribution (`file`, `launch-environment`, `default`, `fail-closed`,
//   `launcher`), `daemonPid` + `daemonStartedAtEpochMs`, deterministic sorted
//   JSON encoding, strict round-trip parsing, fail-closed value-free recording,
//   seal-failed handling, hard redaction invariant across EVERY `.secret` and
//   `.secretAdjacent` registry entry, URL/origin userinfo+query+fragment
//   stripping with `containsCredentials`, and default-deny redaction on invalid
//   values;
// - W1-W4 safe writer & hardened reader (`status-effective-record-io.swift`):
//   0600 mode, atomic replacement (including replacing planted symlinks and
//   hardlinks without touching victim targets), directory & untrusted-dir
//   refusal, and reader refusals for symlinks, hardlinks (`st_nlink > 1`),
//   FIFOs, and untrusted directories;
// - Read-only Advanced pane model (`status-advanced-model.swift`):
//   header metadata, PID staleness ("out of date"), hard-line rows
//   (`showReadOnly == true` shown, `false` omitted), H4/H5 warnings, strict
//   duplicate-key-checked `config.json` layer-only attribution (never replacing
//   effective-record values or falling back to raw clamp-free `config.json`),
//   honest app-environment vs unknown labeling when no effective record exists,
//   hard redaction, and pending-state detection with zero false positives.
// Not compiled into Browxai.app and not run in CI.

import Darwin
import Foundation

extension StatusModelCheck {
    static func checkEffectiveRecordAndAdvancedPane() {
        checkEffectiveRecordSourcesAndRoundTrip()
        checkEffectiveRecordFailClosedAndSeal()
        checkHardRedactionInvariantAcrossRegistry()
        checkUrlSanitizationAndDefaultDenyRedaction()
        checkAdvancedPaneRowsHardLinesAndStoreKeys()
        checkAdvancedPaneStalenessAndFallback()
        checkAdvancedPanePendingState()
        checkEffectiveRecordSafeIO()
    }

    static func checkEffectiveRecordSourcesAndRoundTrip() {
        let fixedNow = Date(timeIntervalSince1970: 1_765_242_000) // 2025-12-09T01:00:00Z
        let lastWrite = "2025-12-09T00:55:00Z"

        var settings = DaemonSettings(
            version: daemonSettingsVersionV2,
            capabilities: ["read", "navigation", "action", "human", "native-desktop"],
            desktopApp: "com.example.Notes",
            axTreeApps: ["com.example.Notes"],
            desktopAlwaysAllow: [
                DesktopAlwaysAllowEntry(id: "com.example.Notes", added: lastWrite, via: .settings, teamId: "ABCDE12345"),
            ],
            desktopPermaban: [
                DesktopPermabanEntry(id: "com.example.Blocked", added: lastWrite),
            ],
            settings: [
                "browser.headless": .bool(true),
                "desktop.humanIdleMs": .int(2500),
                "sites.allowedOrigins": .stringList(["https://example.com"]),
            ])
        settings.desktopListsGeneration = 1

        let handoff = DaemonSettingsHandoff.apply(settings, seal: .verified, mirroredPermaban: [])
        let inherited: [String: String] = [
            "BROWX_ENGINE": "firefox",
            "BROWX_DIAGNOSTICS_RETENTION_DAYS": "14",
            "BROWX_CONFIG_READONLY": "1",
            "BROWX_DESKTOP_HELPER_SOCKET": "/tmp/helper-override.sock",
        ]
        var env = applyDaemonSettingsHandoff(handoff, to: inherited)
        env["BROWX_SOCKET"] = "/tmp/browxai.sock"
        let opDecision = OperatorHandoffDecision.addChannel(
            socket: "/tmp/op.sock",
            token: "0123456789abcdef0123456789abcdef")
        let finalEnv = applyOperatorHandoff(opDecision, to: env)

        let record = buildDaemonEffectiveRecord(
            handoff: handoff,
            inheritedEnvironment: inherited,
            finalEnvironment: finalEnv,
            operatorHandoff: opDecision,
            socketFromInheritedEnv: false,
            settingsFilePath: daemonSettingsDisplayPath,
            settingsFileLastWrite: lastWrite,
            daemonPid: 4242,
            recordedAt: fixedNow)

        check(record.version == daemonEffectiveVersion, "s6 effective: record version is 1")
        check(record.daemonPid == 4242, "s6 effective: daemonPid preserved")
        check(record.daemonStartedAtEpochMs == 1_765_242_000_000, "s6 effective: daemonStartedAtEpochMs preserved")
        check(record.recordedAt == formatDesktopTimestamp(fixedNow), "s6 effective: recordedAt formatted UTC ISO-8601")
        check(record.settingsFile.path == daemonSettingsDisplayPath, "s6 effective: settingsFile path")
        check(record.settingsFile.version == 2, "s6 effective: settingsFile version is 2")
        check(record.settingsFile.lastWrite == lastWrite, "s6 effective: settingsFile lastWrite preserved")
        check(record.settingsFile.handoffStatus == .applied, "s6 effective: handoffStatus applied")
        check(record.settingsFile.failClosedCode == nil, "s6 effective: failClosedCode nil when applied")
        check(record.settingsFile.sealFailureCode == nil, "s6 effective: sealFailureCode nil when verified")

        let expectedRecordedCount = settingSpecs.filter(isRecordedInEffectiveFile).count
        check(
            record.entries.count == expectedRecordedCount,
            "s6 effective: covers all \(expectedRecordedCount) env-backed settable and hard-line specs, got \(record.entries.count)")

        // File-sourced entries
        check(record.entries["capabilities.enabled"]?.source == .file, "s6 effective: capabilities from file")
        check(
            record.entries["capabilities.enabled"]?.value
                == "read,navigation,action,human,native-desktop,operator-channel",
            "s6 effective: capabilities value includes operator-channel")
        check(record.entries["desktop.apps"]?.source == .file, "s6 effective: desktop.apps from file")
        check(record.entries["desktop.apps"]?.value == "com.example.Notes", "s6 effective: desktop.apps value")
        check(record.entries["desktop.permaban"]?.source == .file, "s6 effective: desktop.permaban from file")
        check(record.entries["desktop.permaban"]?.value == "com.example.Blocked", "s6 effective: desktop.permaban value")
        check(record.entries["desktop.defaultApp"]?.source == .file, "s6 effective: desktop.defaultApp from file")
        check(record.entries["desktop.defaultApp"]?.value == "com.example.Notes", "s6 effective: desktop.defaultApp value")
        check(record.entries["browser.headless"]?.source == .file, "s6 effective: browser.headless from file")
        check(record.entries["browser.headless"]?.value == "1", "s6 effective: browser.headless value 1")
        check(record.entries["desktop.humanIdleMs"]?.source == .file, "s6 effective: desktop.humanIdleMs from file")
        check(record.entries["desktop.humanIdleMs"]?.value == "2500", "s6 effective: desktop.humanIdleMs value 2500")
        check(record.entries["sites.allowedOrigins"]?.source == .file, "s6 effective: sites.allowedOrigins from file")
        check(
            record.entries["sites.allowedOrigins"]?.value == "https://example.com",
            "s6 effective: sites.allowedOrigins value")

        // Launch-environment-sourced entries
        check(record.entries["browser.engine"]?.source == .launchEnvironment, "s6 effective: browser.engine from launch-environment")
        check(record.entries["browser.engine"]?.value == "firefox", "s6 effective: browser.engine value")
        check(
            record.entries["diagnostics.retentionDays"]?.source == .launchEnvironment,
            "s6 effective: diagnostics.retentionDays from launch-environment")
        check(record.entries["diagnostics.retentionDays"]?.value == "14", "s6 effective: diagnostics.retentionDays value")
        check(
            record.entries["advanced.configReadonly"]?.source == .launchEnvironment,
            "s6 effective: H5 BROWX_CONFIG_READONLY from launch-environment")
        check(record.entries["advanced.configReadonly"]?.value == "1", "s6 effective: H5 value 1")
        check(
            record.entries["trust.desktopHelperSocket"]?.source == .launchEnvironment,
            "s6 effective: H4 helper socket from launch-environment")
        check(
            record.entries["trust.desktopHelperSocket"]?.value == "/tmp/helper-override.sock",
            "s6 effective: H4 helper socket value")

        // Default-sourced entries
        check(record.entries["browser.chromiumSandbox"]?.source == .default, "s6 effective: chromiumSandbox default")
        check(record.entries["browser.chromiumSandbox"]?.value == "auto", "s6 effective: chromiumSandbox default value")
        check(record.entries["browser.channel"]?.source == .default, "s6 effective: browser.channel default")
        check(record.entries["browser.channel"]?.value == nil, "s6 effective: browser.channel default nil")
        check(record.entries["attach.poolMax"]?.source == .default, "s6 effective: attach.poolMax default")
        check(record.entries["attach.poolMax"]?.value == "8", "s6 effective: attach.poolMax default 8")

        // Launcher-sourced hard-line entries (H1 & H2)
        check(record.entries["launcher.socket"]?.source == .launcher, "s6 effective: H2 socket from launcher")
        check(record.entries["launcher.socket"]?.value == "/tmp/browxai.sock", "s6 effective: H2 socket value")
        check(record.entries["launcher.operatorSocket"]?.source == .launcher, "s6 effective: H1 operatorSocket from launcher")
        check(record.entries["launcher.operatorSocket"]?.redacted == true, "s6 effective: H1 operatorSocket redacted")
        check(record.entries["launcher.operatorSocket"]?.isSet == true, "s6 effective: H1 operatorSocket isSet true")
        check(record.entries["launcher.operatorSocket"]?.value == nil, "s6 effective: H1 operatorSocket value nil")
        check(record.entries["launcher.operatorToken"]?.source == .launcher, "s6 effective: H1 operatorToken from launcher")
        check(record.entries["launcher.operatorToken"]?.redacted == true, "s6 effective: H1 operatorToken redacted")
        check(record.entries["launcher.operatorToken"]?.isSet == true, "s6 effective: H1 operatorToken isSet true")
        check(record.entries["launcher.operatorToken"]?.value == nil, "s6 effective: H1 operatorToken value nil")

        // Deterministic canonical JSON encoding and strict round-trip parse
        let encoded1 = encodeDaemonEffectiveRecord(record)
        let encoded2 = encodeDaemonEffectiveRecord(record)
        check(encoded1 == encoded2, "s6 effective: canonical JSON encoding is deterministic")
        let encodedText = String(decoding: encoded1, as: UTF8.self)
        check(!encodedText.contains("/tmp/op.sock"), "s6 effective: operator socket never leaks into JSON")
        check(!encodedText.contains("0123456789abcdef0123456789abcdef"), "s6 effective: operator token never leaks into JSON")
        let parsed = parseDaemonEffectiveRecord(encoded1)
        check(parsed == record, "s6 effective: parseDaemonEffectiveRecord round-trips cleanly")

        // Socket from inherited env + keychain-mirrored permaban on .noFile
        let noFileHandoff = DaemonSettingsHandoff.noFile(mirroredPermaban: ["com.example.MirroredBan"])
        let inherited2: [String: String] = ["BROWX_SOCKET": "/tmp/inherited.sock"]
        var env2 = applyDaemonSettingsHandoff(noFileHandoff, to: inherited2)
        env2["BROWX_SOCKET"] = "/tmp/inherited.sock"
        let finalEnv2 = applyOperatorHandoff(.withoutChannel(reason: "no-token"), to: env2)
        let record2 = buildDaemonEffectiveRecord(
            handoff: noFileHandoff,
            inheritedEnvironment: inherited2,
            finalEnvironment: finalEnv2,
            operatorHandoff: .withoutChannel(reason: "no-token"),
            socketFromInheritedEnv: true,
            daemonPid: 5151,
            recordedAt: fixedNow)
        check(record2.settingsFile.version == nil, "s6 effective: noFile has nil settingsFile version")
        check(record2.settingsFile.handoffStatus == .applied, "s6 effective: noFile handoffStatus applied")
        check(record2.entries["launcher.socket"]?.source == .launchEnvironment, "s6 effective: inherited BROWX_SOCKET recorded as launch-environment")
        check(record2.entries["desktop.permaban"]?.source == .launcher, "s6 effective: keychain mirrored permaban recorded as launcher")
        check(record2.entries["desktop.permaban"]?.value == "com.example.MirroredBan", "s6 effective: keychain mirrored permaban value")
        check(record2.entries["launcher.operatorSocket"]?.source == .default, "s6 effective: absent operatorSocket recorded as default")
        check(record2.entries["launcher.operatorSocket"]?.isSet == false, "s6 effective: absent operatorSocket isSet false")
        check(record2.entries["launcher.operatorToken"]?.isSet == false, "s6 effective: absent operatorToken isSet false")
    }

    static func checkEffectiveRecordFailClosedAndSeal() {
        let canaryRawFileContent = "CANARY-BAD-FILE-PAYLOAD-VALUE"
        let badJSON = Data("{\"version\": 2, \"settings\": {\"attach.cdpEndpoint\": \"\(canaryRawFileContent)\"}}".utf8)
        let badState = daemonSettingsState(.bytes(badJSON))
        let failHandoff = daemonSettingsHandoff(badState)

        let inherited: [String: String] = [
            "BROWX_CAPABILITIES": "read,eval,native-desktop",
            "BROWX_DISABLE_WEB_SECURITY": "1",
            "BROWX_CHROMIUM_SANDBOX": "on", // equal-or-stricter than default "auto" -> preserved!
            "BROWX_DESKTOP_HELPER_ALLOW_UNSIGNED_PEER": "1", // widening hard-line -> cleared!
            "BROWX_ENGINE": "webkit", // operational -> preserved!
        ]
        var env = applyDaemonSettingsHandoff(failHandoff, to: inherited)
        env["BROWX_SOCKET"] = "/tmp/browxai.sock"
        let finalEnv = applyOperatorHandoff(.withoutChannel(reason: "no-token"), to: env)

        let record = buildDaemonEffectiveRecord(
            handoff: failHandoff,
            inheritedEnvironment: inherited,
            finalEnvironment: finalEnv,
            operatorHandoff: .withoutChannel(reason: "no-token"),
            settingsFileLastWrite: "2025-12-09T01:00:00Z",
            daemonPid: 7001)

        check(record.settingsFile.handoffStatus == .failClosed, "s6 fail-closed: handoffStatus is fail-closed")
        check(
            record.settingsFile.failClosedCode == "invalid-setting-value:attach.cdpEndpoint:invalid-url",
            "s6 fail-closed: stable value-free failClosedCode, got \(record.settingsFile.failClosedCode ?? "nil")")
        check(record.entries["capabilities.enabled"]?.source == .failClosed, "s6 fail-closed: capabilities marked fail-closed")
        check(
            record.entries["capabilities.enabled"]?.value == defaultCapabilityNames.joined(separator: ","),
            "s6 fail-closed: capabilities reset to defaults")
        check(record.entries["browser.disableWebSecurity"]?.source == .failClosed, "s6 fail-closed: cleared widening entry marked fail-closed")
        check(record.entries["browser.disableWebSecurity"]?.value == "0", "s6 fail-closed: cleared widening entry back to default")
        check(record.entries["browser.chromiumSandbox"]?.source == .launchEnvironment, "s6 fail-closed: stricter inherited sandbox preserved")
        check(record.entries["browser.chromiumSandbox"]?.value == "on", "s6 fail-closed: stricter inherited sandbox value on")
        check(
            record.entries["trust.desktopHelperAllowUnsignedPeer"]?.source == .failClosed,
            "s6 fail-closed: cleared widening H4 entry marked fail-closed")
        check(record.entries["browser.engine"]?.source == .launchEnvironment, "s6 fail-closed: operational entry falls back to launch-environment")
        check(record.entries["browser.engine"]?.value == "webkit", "s6 fail-closed: operational entry value webkit")

        let jsonStr = String(decoding: encodeDaemonEffectiveRecord(record), as: UTF8.self)
        check(!jsonStr.contains(canaryRawFileContent), "s6 fail-closed: zero raw file content leaks into daemon-effective.json")

        let pane = buildAdvancedPane(AdvancedPaneInput(
            effectiveRecord: .valid(record),
            currentSettings: badState,
            currentSettingsLastWrite: "2025-12-09T01:00:00Z",
            launchEnvironment: inherited,
            storeConfig: nil,
            daemonState: .running(pid: 7001)))
        check(pane.header.handoffStatus == .failClosed, "s6 fail-closed: Advanced header reports fail-closed")
        check(pane.header.isStale == false, "s6 fail-closed: matching PID is not stale")
        check(
            pane.header.failClosedCode == "invalid-setting-value:attach.cdpEndpoint:invalid-url",
            "s6 fail-closed: Advanced header carries value-free code")
        check(
            !pane.header.handoffSummary.contains(canaryRawFileContent)
                && pane.notices.allSatisfy { !$0.contains(canaryRawFileContent) },
            "s6 fail-closed: Advanced header and notices leak zero raw file content")
        let capRow = pane.rows.first { $0.id == "capabilities.enabled" }
        check(capRow?.source == .failClosed && capRow?.sourceLabel == "fail-closed", "s6 fail-closed: capabilities row shows fail-closed")
        check(capRow?.isWarning == true, "s6 fail-closed: fail-closed row marked warning")

        // Fail-closed with stricter inherited BROWX_CAPABILITIES preserves the narrower
        // list and attributes it to launch-environment (never widening to defaults).
        let strictInherited: [String: String] = [
            "BROWX_CAPABILITIES": "read,navigation",
            "BROWX_WORKSPACE": "/tmp/custom-ws",
        ]
        var strictEnv = applyDaemonSettingsHandoff(failHandoff, to: strictInherited)
        strictEnv["BROWX_SOCKET"] = "/tmp/browxai.sock"
        let strictFinal = applyOperatorHandoff(.withoutChannel(reason: "no-token"), to: strictEnv)
        let strictRecord = buildDaemonEffectiveRecord(
            handoff: failHandoff,
            inheritedEnvironment: strictInherited,
            finalEnvironment: strictFinal,
            operatorHandoff: .withoutChannel(reason: "no-token"),
            daemonPid: 7002)
        check(
            strictRecord.entries["capabilities.enabled"]?.source == .launchEnvironment,
            "s6 fail-closed: stricter inherited capabilities attributed to launch-environment")
        check(
            strictRecord.entries["capabilities.enabled"]?.value == "read,navigation",
            "s6 fail-closed: stricter inherited capabilities value preserved")
        let strictPane = buildAdvancedPane(AdvancedPaneInput(
            effectiveRecord: .valid(strictRecord),
            currentSettings: badState,
            currentSettingsLastWrite: "2025-12-09T01:00:00Z",
            launchEnvironment: strictInherited,
            storeConfig: nil,
            daemonState: .running(pid: 7002)))
        let strictCapRow = strictPane.rows.first { $0.id == "capabilities.enabled" }
        check(
            strictCapRow?.source == .launchEnvironment && strictCapRow?.isWarning == false,
            "s6 fail-closed: stricter inherited capabilities row stays launch-environment without warning")

        // Seal-failed valid file drops widening settings while keeping operational ones
        let sealSettings = DaemonSettings(
            version: daemonSettingsVersionV2,
            desktopAlwaysAllow: [
                DesktopAlwaysAllowEntry(id: "com.example.Notes", added: "2025-12-09T01:00:00Z", via: .settings, teamId: "ABCDE12345"),
            ],
            settings: [
                "browser.headless": .bool(true),
                "browser.disableWebSecurity": .bool(true),
            ])
        let sealHandoff = DaemonSettingsHandoff.apply(
            sealSettings, seal: .failed(.sealMismatch), mirroredPermaban: [])
        let sealFinal = applyDaemonSettingsHandoff(sealHandoff, to: [:])
        let sealRecord = buildDaemonEffectiveRecord(
            handoff: sealHandoff,
            inheritedEnvironment: [:],
            finalEnvironment: sealFinal)
        check(sealRecord.settingsFile.handoffStatus == .applied, "s6 seal-failed: handoffStatus applied")
        check(sealRecord.settingsFile.sealFailureCode == "seal-mismatch", "s6 seal-failed: value-free sealFailureCode")
        check(sealRecord.entries["browser.headless"]?.source == .file, "s6 seal-failed: operational setting still from file")
        check(sealRecord.entries["browser.disableWebSecurity"]?.source == .failClosed, "s6 seal-failed: dropped widening setting marked fail-closed")
        check(sealRecord.entries["desktop.apps"]?.source == .failClosed, "s6 seal-failed: dropped file desktop allows marked fail-closed")
    }

    static func checkHardRedactionInvariantAcrossRegistry() {
        let sensitiveSpecs = settingSpecs.filter { isSecretOrAdjacent($0) && isRecordedInEffectiveFile($0) }
        check(sensitiveSpecs.count >= 14, "s6 redaction: found all \(sensitiveSpecs.count) env-backed secret and secret-adjacent specs")

        var canaries: [String] = []
        var inherited: [String: String] = [:]
        var finalEnv: [String: String] = [:]
        var fileSettingsMap: [String: SettingValue] = [:]

        for (idx, spec) in sensitiveSpecs.enumerated() {
            guard let envKey = spec.env else { continue }
            let canary = "CANARY-REDACT-CHECK-\(idx)-SENTINEL"
            canaries.append(canary)
            inherited[envKey] = canary
            finalEnv[envKey] = canary
            if spec.status == .settable {
                switch spec.type {
                case .string, .enum, .path, .url:
                    fileSettingsMap[spec.id] = .string(canary)
                case .nameList:
                    fileSettingsMap[spec.id] = .stringList([canary])
                case .map:
                    fileSettingsMap[spec.id] = .originMap(["acct-\(idx)": ["https://\(canary).example"]])
                default:
                    fileSettingsMap[spec.id] = .string(canary)
                }
            }
        }
        finalEnv["BROWX_SOCKET"] = "/tmp/browxai.sock"

        let opSocketCanary = "/tmp/CANARY-OP-SOCKET-SENTINEL.sock"
        let opTokenCanary = "CANARY-OP-TOKEN-SENTINEL-HEX-VALUE"
        canaries.append(opSocketCanary)
        canaries.append(opTokenCanary)
        finalEnv[operatorSocketEnvKey] = opSocketCanary
        finalEnv[operatorTokenEnvKey] = opTokenCanary

        let settings = DaemonSettings(version: daemonSettingsVersionV2, settings: fileSettingsMap)
        let handoff = DaemonSettingsHandoff.apply(settings, seal: .verified)
        let record = buildDaemonEffectiveRecord(
            handoff: handoff,
            inheritedEnvironment: inherited,
            finalEnvironment: finalEnv,
            operatorHandoff: .addChannel(socket: opSocketCanary, token: opTokenCanary))

        let encodedData = encodeDaemonEffectiveRecord(record)
        let encodedText = String(decoding: encodedData, as: UTF8.self)
        let parsedJSON = parseJSONValue(encodedData) as? [String: Any]
        let parsedEntries = parsedJSON?["entries"] as? [String: [String: Any]] ?? [:]

        for (idx, spec) in sensitiveSpecs.enumerated() {
            let entry = record.entries[spec.id]
            check(entry?.redacted == true, "s6 redaction: \(spec.id) redacted flag is true")
            check(entry?.value == nil, "s6 redaction: \(spec.id) struct value is nil")
            check(entry?.isSet == true, "s6 redaction: \(spec.id) isSet is true when present")
            let rawObj = parsedEntries[spec.id] ?? [:]
            check(rawObj["value"] == nil, "s6 redaction: \(spec.id) JSON omits value key")
            check(rawObj["set"] as? Bool == true, "s6 redaction: \(spec.id) JSON emits set: true")
            check(
                Set(rawObj.keys) == Set(["set", "source"]),
                "s6 redaction: \(spec.id) JSON holds ONLY set and source keys, got \(rawObj.keys.sorted())")
            let canary = canaries[idx]
            check(!encodedText.contains(canary), "s6 redaction: \(spec.id) canary absent from daemon-effective.json")
        }
        for canary in canaries {
            check(!encodedText.contains(canary), "s6 redaction: canary \(canary) absent from serialized JSON")
        }

        // Defense in depth: even a hand-constructed entry with redacted=false for a secret spec is still redacted by encoder!
        var tamperedEntries = record.entries
        let forcedCanary = "CANARY-FORCED-UNREDACTED-LEAK"
        tamperedEntries["credentials.captchaApiKey"] = EffectiveSettingEntry(
            id: "credentials.captchaApiKey",
            source: .launchEnvironment,
            redacted: false,
            value: forcedCanary,
            isSet: nil)
        let tamperedRecord = DaemonEffectiveRecord(
            version: record.version,
            daemonPid: record.daemonPid,
            daemonStartedAtEpochMs: record.daemonStartedAtEpochMs,
            recordedAt: record.recordedAt,
            settingsFile: record.settingsFile,
            entries: tamperedEntries)
        let tamperedText = String(decoding: encodeDaemonEffectiveRecord(tamperedRecord), as: UTF8.self)
        check(!tamperedText.contains(forcedCanary), "s6 redaction: encoder defensively redacts secret specs even if entry.redacted was false")

        // Verify Advanced pane NEVER exposes any canary in any row or notice (both with effective record and fallback without record)
        let paneWithRecord = buildAdvancedPane(AdvancedPaneInput(
            effectiveRecord: .valid(record),
            currentSettings: .valid(settings),
            currentSettingsLastWrite: nil,
            launchEnvironment: inherited,
            storeConfig: nil))
        let paneFallback = buildAdvancedPane(AdvancedPaneInput(
            effectiveRecord: .absent,
            currentSettings: .valid(settings),
            currentSettingsLastWrite: nil,
            launchEnvironment: inherited,
            storeConfig: nil))

        for (label, pane) in [("with-record", paneWithRecord), ("fallback", paneFallback)] {
            for spec in sensitiveSpecs where isShownInAdvancedPane(spec) {
                let row = pane.rows.first { $0.id == spec.id }
                check(row != nil, "s6 redaction (\(label)): \(spec.id) present in Advanced pane")
                check(row?.isRedacted == true, "s6 redaction (\(label)): \(spec.id) marked redacted")
                check(row?.displayValue == "set", "s6 redaction (\(label)): \(spec.id) shows strictly \"set\", got \(row?.displayValue ?? "nil")")
            }
            for row in pane.rows {
                for canary in canaries {
                    check(!row.displayValue.contains(canary), "s6 redaction (\(label)): no canary in \(row.id) displayValue")
                }
            }
            for notice in pane.notices {
                for canary in canaries {
                    check(!notice.contains(canary), "s6 redaction (\(label)): no canary in notices")
                }
            }
        }

        // Verify unset secret/secret-adjacent entries emit set: false and "not set"
        let emptyRecord = buildDaemonEffectiveRecord(
            handoff: .noFile(),
            inheritedEnvironment: [:],
            finalEnvironment: ["BROWX_SOCKET": "/tmp/browxai.sock"],
            operatorHandoff: .withoutChannel(reason: "no-token"))
        let emptyPane = buildAdvancedPane(AdvancedPaneInput(
            effectiveRecord: .valid(emptyRecord),
            currentSettings: .absent,
            currentSettingsLastWrite: nil,
            launchEnvironment: [:],
            storeConfig: nil))
        for spec in sensitiveSpecs {
            check(emptyRecord.entries[spec.id]?.isSet == false, "s6 redaction: unset \(spec.id) has isSet false")
            check(emptyRecord.entries[spec.id]?.value == nil, "s6 redaction: unset \(spec.id) has value nil")
            if isShownInAdvancedPane(spec) {
                let row = emptyPane.rows.first { $0.id == spec.id }
                check(row?.displayValue == "not set", "s6 redaction: unset \(spec.id) shows strictly \"not set\"")
            }
        }
    }

    static func checkUrlSanitizationAndDefaultDenyRedaction() {
        let urlAndOriginSpecs = settingSpecs.filter { isUrlOrOriginSpec($0) && isRecordedInEffectiveFile($0) }
        check(urlAndOriginSpecs.count >= 6, "s6 url-strip: found all \(urlAndOriginSpecs.count) URL and origin-list specs")

        func makeCanaryUrl(
            scheme: String, user: String, pass: String, rest: String, query: String, frag: String
        ) -> String {
            return [scheme, "://", user, ":", pass, "@", rest, "?", query, "#", frag].joined()
        }
        let wsCanaryUrl = makeCanaryUrl(
            scheme: "ws", user: "canaryUser", pass: "canaryPass",
            rest: "127.0.0.1:9222/json", query: "token=canaryQuery", frag: "canaryFrag")
        let httpsCanaryUrl = makeCanaryUrl(
            scheme: "https", user: "canaryUser", pass: "canaryTok",
            rest: "example.test:8443/path", query: "key=canaryQuery", frag: "canaryFrag")
        let originCanaryUrl = makeCanaryUrl(
            scheme: "https", user: "canaryUser", pass: "canaryTok",
            rest: "example.test:8443", query: "key=canaryQuery", frag: "canaryFrag")
        let forbiddenSubstrings = ["canaryUser", "canaryPass", "canaryTok", "canaryQuery", "canaryFrag"]

        // Run both canary URLs through EVERY URL/origin/endpoint-typed key in the generated registry.
        for (sampleName, sampleUrl) in [("ws-loopback", wsCanaryUrl), ("https-path", httpsCanaryUrl), ("https-origin", originCanaryUrl)] {
            var env: [String: String] = ["BROWX_SOCKET": "/tmp/browxai.sock"]
            for spec in urlAndOriginSpecs {
                if let envKey = spec.env {
                    env[envKey] = sampleUrl
                }
            }
            let record = buildDaemonEffectiveRecord(
                handoff: .noFile(),
                inheritedEnvironment: env,
                finalEnvironment: env,
                operatorHandoff: .withoutChannel(reason: "no-token"))
            let jsonBytes = encodeDaemonEffectiveRecord(record)
            let jsonText = String(decoding: jsonBytes, as: UTF8.self)
            check(parseDaemonEffectiveRecord(jsonBytes) == record, "s6 url-strip (\(sampleName)): round-trip parse")

            for bad in forbiddenSubstrings {
                check(!jsonText.contains(bad), "s6 url-strip (\(sampleName)): \(bad) never appears in daemon-effective.json")
            }

            let pane = buildAdvancedPane(AdvancedPaneInput(
                effectiveRecord: .valid(record),
                currentSettings: .absent,
                currentSettingsLastWrite: nil,
                launchEnvironment: env,
                storeConfig: nil))
            let fallbackPane = buildAdvancedPane(AdvancedPaneInput(
                effectiveRecord: .absent,
                currentSettings: .absent,
                currentSettingsLastWrite: nil,
                launchEnvironment: env,
                storeConfig: nil))

            for spec in urlAndOriginSpecs {
                let entry = record.entries[spec.id]
                if !isSecretOrAdjacent(spec) {
                    check(entry?.containsCredentials == true, "s6 url-strip (\(sampleName)): \(spec.id) sets containsCredentials=true")
                    let row = pane.rows.first { $0.id == spec.id }
                    check(row?.containsCredentials == true, "s6 url-strip (\(sampleName)): \(spec.id) pane row sets containsCredentials=true")
                    check(
                        row?.displayValue.contains("(contains credentials)") == true,
                        "s6 url-strip (\(sampleName)): \(spec.id) pane row notes credentials stripped, got \(row?.displayValue ?? "nil")")
                }
            }
            for (pLabel, p) in [("record", pane), ("fallback", fallbackPane)] {
                for row in p.rows {
                    for bad in forbiddenSubstrings {
                        check(!row.displayValue.contains(bad), "s6 url-strip (\(sampleName)/\(pLabel)): \(bad) absent from \(row.id)")
                    }
                }
                for notice in p.notices {
                    for bad in forbiddenSubstrings {
                        check(!notice.contains(bad), "s6 url-strip (\(sampleName)/\(pLabel)): \(bad) absent from notices")
                    }
                }
            }
        }

        // Verify exact sanitized output for specific URL / origin entries
        let exactEnv: [String: String] = [
            "BROWX_SOCKET": "/tmp/browxai.sock",
            "BROWX_ATTACH_CDP": wsCanaryUrl,
            "BROWX_ANDROID_TARGET_URL": httpsCanaryUrl,
            "BROWX_ALLOWED_ORIGINS": originCanaryUrl,
            "BROWX_BLOCKED_ORIGINS": httpsCanaryUrl, // has /path -> invalid origin after strip -> default-deny!
        ]
        let exactRecord = buildDaemonEffectiveRecord(
            handoff: .noFile(),
            inheritedEnvironment: exactEnv,
            finalEnvironment: exactEnv,
            operatorHandoff: .withoutChannel(reason: "no-token"))
        check(
            exactRecord.entries["attach.cdpEndpoint"]?.value == "ws://127.0.0.1:9222/json"
                && exactRecord.entries["attach.cdpEndpoint"]?.containsCredentials == true,
            "s6 url-strip: BROWX_ATTACH_CDP retains scheme+host+port+path only, got \(exactRecord.entries["attach.cdpEndpoint"]?.value ?? "nil")")
        check(
            exactRecord.entries["attach.androidTargetUrl"]?.value == "https://example.test:8443/path"
                && exactRecord.entries["attach.androidTargetUrl"]?.containsCredentials == true,
            "s6 url-strip: BROWX_ANDROID_TARGET_URL retains scheme+host+port+path only")
        check(
            exactRecord.entries["sites.allowedOrigins"]?.value == "https://example.test:8443"
                && exactRecord.entries["sites.allowedOrigins"]?.containsCredentials == true,
            "s6 url-strip: BROWX_ALLOWED_ORIGINS retains sanitized origin")
        check(
            exactRecord.entries["sites.blockedOrigins"]?.redacted == true
                && exactRecord.entries["sites.blockedOrigins"]?.value == nil
                && exactRecord.entries["sites.blockedOrigins"]?.isSet == true
                && exactRecord.entries["sites.blockedOrigins"]?.containsCredentials == true,
            "s6 url-strip: origin with path fails origin-list validator -> default-deny set:true + containsCredentials")

        // Default-deny on invalid values across non-URL types (never leak raw invalid strings!)
        let invalidCanaries = [
            "CANARY-INVALID-ENGINE",
            "CANARY-NOT-AN-INT",
            "CANARY-NOT-A-BOOL",
            "CANARY-UNKNOWN-CAP",
            "CANARY-NON-LOOPBACK-HOST",
        ]
        let invalidEnv: [String: String] = [
            "BROWX_SOCKET": "/tmp/browxai.sock",
            "BROWX_ENGINE": invalidCanaries[0],
            "BROWX_ATTACH_POOL_MAX": invalidCanaries[1],
            "BROWX_HEADLESS": invalidCanaries[2],
            "BROWX_CAPABILITIES": "read,\(invalidCanaries[3])",
            "BROWX_ATTACH_CDP": "https://evil.example/\(invalidCanaries[4])",
        ]
        let invalidRecord = buildDaemonEffectiveRecord(
            handoff: .noFile(),
            inheritedEnvironment: invalidEnv,
            finalEnvironment: invalidEnv,
            operatorHandoff: .withoutChannel(reason: "no-token"))
        let invalidData = encodeDaemonEffectiveRecord(invalidRecord)
        let invalidText = String(decoding: invalidData, as: UTF8.self)
        let invalidJSON = (parseJSONValue(invalidData) as? [String: Any])?["entries"] as? [String: [String: Any]] ?? [:]

        for bad in invalidCanaries {
            check(!invalidText.contains(bad), "s6 default-deny: invalid value \(bad) absent from daemon-effective.json")
        }
        for id in ["browser.engine", "attach.poolMax", "browser.headless", "capabilities.enabled", "attach.cdpEndpoint"] {
            let entry = invalidRecord.entries[id]
            check(entry?.redacted == true && entry?.value == nil && entry?.isSet == true, "s6 default-deny: \(id) redacted to set:true")
            check(invalidJSON[id]?["value"] == nil && invalidJSON[id]?["set"] as? Bool == true, "s6 default-deny: \(id) JSON omits value key")
        }
        let invalidPane = buildAdvancedPane(AdvancedPaneInput(
            effectiveRecord: .valid(invalidRecord),
            currentSettings: .absent,
            currentSettingsLastWrite: nil,
            launchEnvironment: invalidEnv,
            storeConfig: nil))
        for id in ["browser.engine", "attach.poolMax", "browser.headless", "capabilities.enabled", "attach.cdpEndpoint"] {
            let row = invalidPane.rows.first { $0.id == id }
            check(row?.displayValue == "set", "s6 default-deny: \(id) renders as \"set\" in Advanced pane, got \(row?.displayValue ?? "nil")")
        }
        for row in invalidPane.rows {
            for bad in invalidCanaries {
                check(!row.displayValue.contains(bad), "s6 default-deny: \(bad) absent from pane row \(row.id)")
            }
        }
    }

    static func checkAdvancedPaneRowsHardLinesAndStoreKeys() {
        let inherited: [String: String] = [
            "BROWX_CONFIG_READONLY": "1",
            "BROWX_DESKTOP_HELPER_SOCKET": "/tmp/custom-helper.sock",
            "BROWX_ANDROID_PINCH_DEX_PATH": "/tmp/custom-pinch.dex",
        ]
        var finalEnv = applyDaemonSettingsHandoff(.noFile(), to: inherited)
        finalEnv["BROWX_SOCKET"] = "/tmp/browxai.sock"
        let record = buildDaemonEffectiveRecord(
            handoff: .noFile(),
            inheritedEnvironment: inherited,
            finalEnvironment: finalEnv,
            operatorHandoff: .withoutChannel(reason: "no-token"),
            daemonPid: 9001)

        // Simulated `config.json` (user + project layers) and `get_config` resolved output.
        let savedConfigJSON = Data("""
            {
              "user": {
                "actionTimeoutMs": 9000,
                "defaultDevice": "iPhone 15",
                "headless": true
              },
              "project": {
                "defaultViewport": { "width": 1440, "height": 900 },
                "toolProfile": "core"
              }
            }
            """.utf8)
        let getConfigJSON = Data("""
            {
              "isError": false,
              "data": {
                "scope": "resolved",
                "config": {
                  "actionTimeoutMs": 9000,
                  "defaultDevice": "iPhone 15",
                  "defaultViewport": { "width": 1440, "height": 900 },
                  "headless": true,
                  "toolProfile": "core"
                }
              }
            }
            """.utf8)
        let storeConfig = parseAdvancedStoreConfig(
            getConfigOutput: getConfigJSON, savedConfigData: savedConfigJSON)

        let pane = buildAdvancedPane(AdvancedPaneInput(
            effectiveRecord: .valid(record),
            currentSettings: .absent,
            currentSettingsLastWrite: nil,
            launchEnvironment: inherited,
            storeConfig: storeConfig,
            daemonState: .running(pid: 9001)))

        // Exact row count: all settable + all hard-line with showReadOnly == true
        let expectedSpecs = settingSpecs.filter(isShownInAdvancedPane)
        check(pane.rows.count == expectedSpecs.count, "s6 advanced: row count \(pane.rows.count) == \(expectedSpecs.count)")
        check(pane.rows.allSatisfy(\.isReadOnly), "s6 advanced: every row is strictly read-only in S6")

        // All 8 showReadOnly == true hard-line rows appear as hard-line
        let shownHardLines = settingSpecs.filter { $0.status == .hardLine && $0.hardLine?.showReadOnly == true }
        check(pane.hardLineRows.count == shownHardLines.count && shownHardLines.count == 8, "s6 advanced: all 8 showReadOnly hard-line rows appear")
        for spec in shownHardLines {
            let row = pane.rows.first { $0.id == spec.id }
            check(row != nil && row?.isHardLine == true, "s6 advanced: hard-line \(spec.id) appears with isHardLine true")
            check(row?.hardLineRule == spec.hardLine?.rule, "s6 advanced: hard-line \(spec.id) rule matches")
            check(!(row?.hardLineReason ?? "").isEmpty, "s6 advanced: hard-line \(spec.id) has reason")
        }

        // All 4 showReadOnly == false hard-line rows are strictly omitted
        let hiddenHardLines = settingSpecs.filter { $0.status == .hardLine && $0.hardLine?.showReadOnly == false }
        check(hiddenHardLines.count == 4, "s6 advanced: 4 showReadOnly==false hard-line specs exist")
        for spec in hiddenHardLines {
            check(!pane.rows.contains { $0.id == spec.id }, "s6 advanced: showReadOnly==false \(spec.id) is omitted")
        }
        check(!pane.rows.contains { $0.id == "launcher.operatorToken" }, "s6 advanced: operator token never appears in Advanced rows")

        // H4 and H5 warnings
        check(pane.configReadonly == true, "s6 advanced: configReadonly true when BROWX_CONFIG_READONLY=1")
        check(pane.rows.first { $0.id == "advanced.configReadonly" }?.isWarning == true, "s6 advanced: H5 row flagged warning when active")
        check(pane.rows.first { $0.id == "trust.desktopHelperSocket" }?.isWarning == true, "s6 advanced: H4 helper socket override flagged warning")
        check(pane.rows.first { $0.id == "trust.androidPinchDexPath" }?.isWarning == true, "s6 advanced: H4 dex override flagged warning")
        check(pane.rows.first { $0.id == "trust.desktopHelperAllowUnsignedPeer" }?.isWarning == false, "s6 advanced: unset H4 unsigned peer not warning")
        check(
            pane.notices.contains { $0.contains("BROWX_CONFIG_READONLY") },
            "s6 advanced: notice names BROWX_CONFIG_READONLY")
        check(
            pane.notices.contains { $0.contains("BROWX_DESKTOP_HELPER_SOCKET") && $0.contains("BROWX_ANDROID_PINCH_DEX_PATH") },
            "s6 advanced: H4 notice names active override vars")

        // Store-only and dual-layer config keys from `get_config` + `config.json`
        let timeoutRow = pane.rows.first { $0.id == "browser.actionTimeoutMs" }
        check(timeoutRow?.source == .savedConfigUser && timeoutRow?.sourceLabel == "saved config (user)", "s6 advanced: actionTimeoutMs from saved config (user)")
        check(timeoutRow?.displayValue == "9000", "s6 advanced: actionTimeoutMs value 9000")

        let deviceRow = pane.rows.first { $0.id == "browser.defaultDevice" }
        check(deviceRow?.source == .savedConfigUser && deviceRow?.displayValue == "iPhone 15", "s6 advanced: defaultDevice from user")

        let viewportRow = pane.rows.first { $0.id == "browser.defaultViewport" }
        check(viewportRow?.source == .savedConfigProject && viewportRow?.sourceLabel == "saved config (project)", "s6 advanced: defaultViewport from saved config (project)")
        check(viewportRow?.displayValue == "1440x900", "s6 advanced: defaultViewport formatted 1440x900")

        let headlessRow = pane.rows.first { $0.id == "browser.headless" }
        check(headlessRow?.source == .savedConfigUser && headlessRow?.displayValue == "true", "s6 advanced: dual-layer headless from user store")

        let profileRow = pane.rows.first { $0.id == "tools.toolProfile" }
        check(profileRow?.source == .savedConfigProject && profileRow?.displayValue == "core", "s6 advanced: dual-layer toolProfile from project store")

        // Review fix #3: when get_config is missing (daemon down / timeout / >1MB),
        // NEVER fall back to raw clamp-free config.json values and NEVER let config.json replace daemon-effective.json!
        let noGetConfigStore = parseAdvancedStoreConfig(getConfigOutput: nil, savedConfigData: savedConfigJSON)
        check(noGetConfigStore.hasGetConfig == false, "s6 store-no-fallback: hasGetConfig is false when get_config is nil")
        check(noGetConfigStore.keys["actionTimeoutMs"]?.resolvedDisplay == nil, "s6 store-no-fallback: raw config.json value never stored")
        check(noGetConfigStore.keys["actionTimeoutMs"]?.layer == .user, "s6 store-no-fallback: config.json still attributes user layer")

        let noGetConfigPane = buildAdvancedPane(AdvancedPaneInput(
            effectiveRecord: .valid(record),
            currentSettings: .absent,
            currentSettingsLastWrite: nil,
            launchEnvironment: inherited,
            storeConfig: noGetConfigStore,
            daemonState: .stopped))
        let timeoutNoGC = noGetConfigPane.rows.first { $0.id == "browser.actionTimeoutMs" }
        check(
            timeoutNoGC?.displayValue == "unknown" && timeoutNoGC?.source == .savedConfigUser,
            "s6 store-no-fallback: store-only key shows \"unknown\" when get_config missing, got \(timeoutNoGC?.displayValue ?? "nil")")
        let headlessNoGC = noGetConfigPane.rows.first { $0.id == "browser.headless" }
        check(
            headlessNoGC?.displayValue == "false" && headlessNoGC?.source == .default,
            "s6 store-no-fallback: config.json never replaces effective-record value when get_config missing")

        // Review fix #5: duplicate JSON object keys in config.json or get_config are strictly rejected!
        let dupConfigJSON = Data("{\"user\":{\"actionTimeoutMs\":1000,\"actionTimeoutMs\":9000}}".utf8)
        let dupStore = parseAdvancedStoreConfig(getConfigOutput: nil, savedConfigData: dupConfigJSON)
        check(dupStore.keys.isEmpty, "s6 strict-json: duplicate-key config.json is rejected")
        let dupGetConfig = Data("{\"isError\":false,\"data\":{\"scope\":\"resolved\",\"config\":{\"actionTimeoutMs\":1000,\"actionTimeoutMs\":9000}}}".utf8)
        let dupGCStore = parseAdvancedStoreConfig(getConfigOutput: dupGetConfig, savedConfigData: nil)
        check(dupGCStore.hasGetConfig == false && dupGCStore.keys.isEmpty, "s6 strict-json: duplicate-key get_config is rejected")

        // Verify all RFC 0023 section 5.5 + review source labels
        let strings = AdvancedPaneStrings.english
        check(strings.label(for: .settingsFile) == "settings file", "s6 labels: settings file")
        check(strings.label(for: .launchEnvironment) == "launch environment", "s6 labels: launch environment")
        check(strings.label(for: .default) == "default", "s6 labels: default")
        check(strings.label(for: .savedConfigUser) == "saved config (user)", "s6 labels: saved config (user)")
        check(strings.label(for: .savedConfigProject) == "saved config (project)", "s6 labels: saved config (project)")
        check(strings.label(for: .launcher) == "launcher", "s6 labels: launcher")
        check(strings.label(for: .failClosed) == "fail-closed", "s6 labels: fail-closed")
        check(
            strings.label(for: .appEnvironment) == "this app's environment (the service may differ)",
            "s6 labels: appEnvironment distinct from launch environment")
        check(strings.label(for: .unknown) == "unknown", "s6 labels: unknown")
    }

    static func checkAdvancedPaneStalenessAndFallback() {
        let record = buildDaemonEffectiveRecord(
            handoff: .noFile(),
            inheritedEnvironment: ["BROWX_ENGINE": "firefox"],
            finalEnvironment: ["BROWX_ENGINE": "firefox", "BROWX_SOCKET": "/tmp/browxai.sock"],
            operatorHandoff: .withoutChannel(reason: "no-token"),
            daemonPid: 1111)

        // 1. Matching PID -> NOT stale
        let freshPane = buildAdvancedPane(AdvancedPaneInput(
            effectiveRecord: .valid(record),
            currentSettings: .absent,
            currentSettingsLastWrite: nil,
            launchEnvironment: [:],
            storeConfig: nil,
            daemonState: .running(pid: 1111)))
        check(freshPane.header.isStale == false, "s6 stale: matching PID is not stale")
        check(!freshPane.header.handoffSummary.contains("out of date"), "s6 stale: fresh summary has no out of date")

        // 2. Mismatched PID (e.g. npm `browxai serve` or older record) -> STALE with clear notice!
        let stalePane = buildAdvancedPane(AdvancedPaneInput(
            effectiveRecord: .valid(record),
            currentSettings: .absent,
            currentSettingsLastWrite: nil,
            launchEnvironment: [:],
            storeConfig: nil,
            daemonState: .running(pid: 2222)))
        check(stalePane.header.isStale == true, "s6 stale: mismatched PID marks record stale")
        check(stalePane.header.daemonPid == 1111 && stalePane.header.runningDaemonPid == 2222, "s6 stale: header exposes both PIDs")
        check(stalePane.header.handoffSummary.contains("out of date"), "s6 stale: handoffSummary says out of date")
        check(
            stalePane.notices.contains { $0.contains("out of date") && $0.contains("2222") && $0.contains("1111") },
            "s6 stale: notice clearly flags out of date PIDs")

        // 3. Record missing daemonPid while daemon is running -> STALE
        let noPidRecord = buildDaemonEffectiveRecord(
            handoff: .noFile(),
            inheritedEnvironment: [:],
            finalEnvironment: ["BROWX_SOCKET": "/tmp/browxai.sock"],
            daemonPid: nil)
        let noPidPane = buildAdvancedPane(AdvancedPaneInput(
            effectiveRecord: .valid(noPidRecord),
            currentSettings: .absent,
            currentSettingsLastWrite: nil,
            launchEnvironment: [:],
            storeConfig: nil,
            daemonState: .running(pid: 3333)))
        check(noPidPane.header.isStale == true, "s6 stale: nil daemonPid while running marks record stale")

        // 4. Review fix #4: when daemon-effective.json is absent, app env is labeled
        //    "this app's environment (the service may differ)" (NEVER "launch environment"),
        //    and unset entries show "unknown".
        let absentRunningPane = buildAdvancedPane(AdvancedPaneInput(
            effectiveRecord: .absent,
            currentSettings: .absent,
            currentSettingsLastWrite: nil,
            launchEnvironment: ["BROWX_ENGINE": "firefox"],
            storeConfig: nil,
            daemonState: .running(pid: 4444)))
        check(absentRunningPane.header.isStale == true, "s6 fallback: absent record while daemon running marks stale")
        check(
            absentRunningPane.notices.contains { $0.contains("no effective settings record was found") },
            "s6 fallback: surfaces missing record while running")
        let engineFallback = absentRunningPane.rows.first { $0.id == "browser.engine" }
        check(
            engineFallback?.source == .appEnvironment
                && engineFallback?.sourceLabel == "this app's environment (the service may differ)"
                && engineFallback?.displayValue == "firefox",
            "s6 fallback: app env labeled distinctly, got \(engineFallback?.sourceLabel ?? "nil")")
        let unsetFallback = absentRunningPane.rows.first { $0.id == "attach.poolMax" }
        check(
            unsetFallback?.source == .unknown
                && unsetFallback?.sourceLabel == "unknown"
                && unsetFallback?.displayValue == "unknown",
            "s6 fallback: unset key shows unknown without effective record")

        // 5. Unreadable record surfaces clear notice in pane
        let unreadablePane = buildAdvancedPane(AdvancedPaneInput(
            effectiveRecord: .unreadable("The effective settings record is a hard link, so it was left alone."),
            currentSettings: .absent,
            currentSettingsLastWrite: nil,
            launchEnvironment: [:],
            storeConfig: nil,
            daemonState: .running(pid: 4444)))
        check(
            unreadablePane.notices.contains { $0.contains("hard link") },
            "s6 fallback: unreadable reason surfaces in pane notices")
    }

    static func checkAdvancedPanePendingState() {
        let initialSettings = DaemonSettings(
            version: daemonSettingsVersionV2,
            capabilities: ["read", "navigation", "action", "human", "eval"],
            desktopAlwaysAllow: [
                DesktopAlwaysAllowEntry(id: "com.example.Notes", added: "2025-12-09T01:00:00Z", via: .settings, teamId: "ABCDE12345"),
            ],
            desktopPermaban: [
                DesktopPermabanEntry(id: "com.example.Ban", added: "2025-12-09T01:00:00Z"),
            ],
            settings: [
                "browser.headless": .bool(true),
                "desktop.humanIdleMs": .int(2000),
                "credentials.provider": .string("1password"),
            ])
        let handoff = DaemonSettingsHandoff.apply(initialSettings, seal: .verified)
        var env = applyDaemonSettingsHandoff(handoff, to: [:])
        env["BROWX_SOCKET"] = "/tmp/browxai.sock"
        // Launcher adds operator-channel to BROWX_CAPABILITIES at start.
        let finalEnv = applyOperatorHandoff(
            .addChannel(socket: "/tmp/op.sock", token: "0123456789abcdef0123456789abcdef"),
            to: env)
        let record = buildDaemonEffectiveRecord(
            handoff: handoff,
            inheritedEnvironment: [:],
            finalEnvironment: finalEnv,
            operatorHandoff: .addChannel(socket: "/tmp/op.sock", token: "0123456789abcdef0123456789abcdef"))

        // 1. Identical current file -> ZERO pending rows (no false positives, even with operator-channel!)
        let unchangedPane = buildAdvancedPane(AdvancedPaneInput(
            effectiveRecord: .valid(record),
            currentSettings: .valid(initialSettings),
            currentSettingsLastWrite: nil,
            launchEnvironment: [:],
            storeConfig: nil))
        let unexpectedPending = unchangedPane.rows.filter(\.pending).map(\.id)
        check(
            unchangedPane.header.pendingCount == 0 && unexpectedPending.isEmpty,
            "s6 pending: unchanged file has 0 pending rows, got \(unexpectedPending)")

        // 2. Edit browser.headless, remove desktop.humanIdleMs, add attach.poolMax, and remove credentials.provider
        var editedSettings = initialSettings
        editedSettings.settings["browser.headless"] = .bool(false)
        editedSettings.settings.removeValue(forKey: "desktop.humanIdleMs")
        editedSettings.settings["attach.poolMax"] = .int(12)
        editedSettings.settings.removeValue(forKey: "credentials.provider")
        let editedPane = buildAdvancedPane(AdvancedPaneInput(
            effectiveRecord: .valid(record),
            currentSettings: .valid(editedSettings),
            currentSettingsLastWrite: nil,
            launchEnvironment: [:],
            storeConfig: nil))
        let pendingIds = Set(editedPane.rows.filter(\.pending).map(\.id))
        let expectedPending = Set(["browser.headless", "desktop.humanIdleMs", "attach.poolMax", "credentials.provider"])
        check(
            pendingIds == expectedPending && editedPane.header.pendingCount == expectedPending.count,
            "s6 pending: flags only modified entries, got \(pendingIds.sorted())")

        // 3. Edit capabilities.enabled -> flags capabilities.enabled as pending
        var capEdited = initialSettings
        capEdited.capabilities = ["read", "navigation", "action", "human"]
        let capPane = buildAdvancedPane(AdvancedPaneInput(
            effectiveRecord: .valid(record),
            currentSettings: .valid(capEdited),
            currentSettingsLastWrite: nil,
            launchEnvironment: [:],
            storeConfig: nil))
        check(
            capPane.rows.first { $0.id == "capabilities.enabled" }?.pending == true
                && capPane.header.pendingCount == 1,
            "s6 pending: capabilities change detected accurately")

        // 4. Setting a key explicitly to its exact existing default value causes NO false positive
        var defaultSet = initialSettings
        defaultSet.settings["attach.poolMax"] = .int(8) // registry default is 8
        let defaultSetPane = buildAdvancedPane(AdvancedPaneInput(
            effectiveRecord: .valid(record),
            currentSettings: .valid(defaultSet),
            currentSettingsLastWrite: nil,
            launchEnvironment: [:],
            storeConfig: nil))
        check(
            defaultSetPane.rows.first { $0.id == "attach.poolMax" }?.pending == false,
            "s6 pending: setting key to its unchanged effective default does not false-positive")

        // 5. Deleting daemon-settings.json flags all file-sourced entries whose fallback differs
        let deletedPane = buildAdvancedPane(AdvancedPaneInput(
            effectiveRecord: .valid(record),
            currentSettings: .absent,
            currentSettingsLastWrite: nil,
            launchEnvironment: [:],
            storeConfig: nil))
        check(
            deletedPane.rows.first { $0.id == "browser.headless" }?.pending == true
                && deletedPane.rows.first { $0.id == "capabilities.enabled" }?.pending == true
                && deletedPane.rows.first { $0.id == "credentials.provider" }?.pending == true
                && deletedPane.rows.first { $0.id == "browser.engine" }?.pending == false,
            "s6 pending: deleted settings file flags changed file entries without flagging defaults")
    }

    static func checkEffectiveRecordSafeIO() {
        let fm = FileManager.default
        let tempRoot = NSTemporaryDirectory() + "browxai-s6-io-\(UUID().uuidString)"
        let home = tempRoot + "/home"
        let supportParent = home + "/Library/Application Support"
        let supportDir = supportParent + "/Browxai"
        defer { try? fm.removeItem(atPath: tempRoot) }

        // Ensure parent dirs exist with safe 0700 permissions
        try? fm.createDirectory(
            atPath: supportParent, withIntermediateDirectories: true,
            attributes: [.posixPermissions: 0o700])
        chmod(tempRoot, 0o700)
        chmod(home, 0o700)
        chmod(home + "/Library", 0o700)
        chmod(supportParent, 0o700)

        let record1 = buildDaemonEffectiveRecord(
            handoff: .noFile(),
            inheritedEnvironment: ["BROWX_ENGINE": "firefox"],
            finalEnvironment: ["BROWX_ENGINE": "firefox", "BROWX_SOCKET": "/tmp/s1.sock"],
            operatorHandoff: .withoutChannel(reason: "no-token"),
            daemonPid: 1001,
            recordedAt: Date(timeIntervalSince1970: 1_765_242_000))

        // 1. Fresh write creates Browxai dir (0700) and daemon-effective.json (0600)
        check(readDaemonEffectiveRecord(home: home) == .absent, "s6 io: absent before first write")
        check(writeDaemonEffectiveRecord(record1, home: home) == .written, "s6 io: fresh write succeeds")

        let effectivePath = daemonEffectivePath(home: home)
        var st = stat()
        check(lstat(effectivePath, &st) == 0, "s6 io: written file exists")
        check((st.st_mode & S_IFMT) == S_IFREG, "s6 io: written file is regular")
        check((st.st_mode & 0o777) == 0o600, "s6 io: written file has mode 0600, got \(String(st.st_mode & 0o777, radix: 8))")
        check(st.st_nlink == 1, "s6 io: written file has st_nlink == 1")

        var dirStat = stat()
        check(lstat(supportDir, &dirStat) == 0 && (dirStat.st_mode & 0o777) == 0o700, "s6 io: created support dir has mode 0700")

        let entriesInDir = (try? fm.contentsOfDirectory(atPath: supportDir)) ?? []
        check(
            entriesInDir == [daemonEffectiveFileName],
            "s6 io: no leftover temp files in support dir, got \(entriesInDir)")
        check(readDaemonEffectiveRecord(home: home) == .valid(record1), "s6 io: readDaemonEffectiveRecord round-trips record1")

        // 2. Atomic replacement over existing regular file
        let record2 = buildDaemonEffectiveRecord(
            handoff: .noFile(),
            inheritedEnvironment: ["BROWX_ENGINE": "webkit"],
            finalEnvironment: ["BROWX_ENGINE": "webkit", "BROWX_SOCKET": "/tmp/s2.sock"],
            operatorHandoff: .withoutChannel(reason: "no-token"),
            daemonPid: 1002,
            recordedAt: Date(timeIntervalSince1970: 1_765_242_060))
        check(writeDaemonEffectiveRecord(record2, home: home) == .written, "s6 io: atomic overwrite succeeds")
        check(readDaemonEffectiveRecord(home: home) == .valid(record2), "s6 io: overwritten content matches record2")
        var st2 = stat()
        check(lstat(effectivePath, &st2) == 0 && (st2.st_mode & 0o777) == 0o600, "s6 io: overwritten file keeps mode 0600")

        // 3. Planted symlink: reader refuses it, writer atomically replaces the directory entry
        //    via rename(2) WITHOUT touching the symlink target!
        try? fm.removeItem(atPath: effectivePath)
        let victimPath = home + "/victim.txt"
        let victimContent = Data("DO-NOT-OVERWRITE".utf8)
        fm.createFile(atPath: victimPath, contents: victimContent, attributes: [.posixPermissions: 0o600])
        try? fm.createSymbolicLink(atPath: effectivePath, withDestinationPath: victimPath)
        if case .unreadable(let why) = readDaemonEffectiveRecord(home: home) {
            check(why.contains("symbolic link"), "s6 io: reader refuses symlink with distinct reason")
        } else {
            check(false, "s6 io: reader should refuse symlink")
        }
        check(
            writeDaemonEffectiveRecord(record1, home: home) == .written,
            "s6 io: writer replaces planted symlink atomically via rename(2)")
        check(
            (try? Data(contentsOf: URL(fileURLWithPath: victimPath))) == victimContent,
            "s6 io: symlink victim remains completely untouched")
        var afterSymlink = stat()
        check(
            lstat(effectivePath, &afterSymlink) == 0
                && (afterSymlink.st_mode & S_IFMT) == S_IFREG
                && afterSymlink.st_nlink == 1
                && (afterSymlink.st_mode & 0o777) == 0o600,
            "s6 io: replaced symlink is now a 0600 regular file with st_nlink == 1")
        check(readDaemonEffectiveRecord(home: home) == .valid(record1), "s6 io: reader accepts newly replaced record")

        // 4. Planted hardlink (st_nlink > 1): reader refuses it, writer atomically replaces
        //    the directory entry via rename(2) WITHOUT modifying the linked victim file!
        try? fm.removeItem(atPath: effectivePath)
        check(link(victimPath, effectivePath) == 0, "s6 io: test hardlink created")
        if case .unreadable(let why) = readDaemonEffectiveRecord(home: home) {
            check(why.contains("hard link"), "s6 io: reader refuses hardlink (st_nlink > 1) with distinct reason")
        } else {
            check(false, "s6 io: reader should refuse hardlink")
        }
        check(
            writeDaemonEffectiveRecord(record2, home: home) == .written,
            "s6 io: writer replaces planted hardlink atomically via rename(2)")
        check(
            (try? Data(contentsOf: URL(fileURLWithPath: victimPath))) == victimContent,
            "s6 io: hardlink victim remains completely untouched")
        var afterHardlink = stat()
        check(
            lstat(effectivePath, &afterHardlink) == 0
                && (afterHardlink.st_mode & S_IFMT) == S_IFREG
                && afterHardlink.st_nlink == 1
                && (afterHardlink.st_mode & 0o777) == 0o600,
            "s6 io: replaced hardlink is now a 0600 regular file with st_nlink == 1")
        check(readDaemonEffectiveRecord(home: home) == .valid(record2), "s6 io: reader accepts newly replaced record after hardlink")

        // 5. FIFO: reader refuses non-regular file; directory: writer refuses is-directory
        try? fm.removeItem(atPath: effectivePath)
        check(mkfifo(effectivePath, 0o600) == 0, "s6 io: test FIFO created")
        if case .unreadable(let why) = readDaemonEffectiveRecord(home: home) {
            check(why.contains("not a plain file"), "s6 io: reader refuses FIFO")
        } else {
            check(false, "s6 io: reader should refuse FIFO")
        }
        try? fm.removeItem(atPath: effectivePath)

        try? fm.createDirectory(atPath: effectivePath, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        check(
            writeDaemonEffectiveRecord(record1, home: home) == .refused(code: "is-directory"),
            "s6 io: writer refuses directory at target path")
        try? fm.removeItem(atPath: effectivePath)

        // 6. Refuses group-writable untrusted support directory (both writer and reader)
        chmod(supportDir, 0o770)
        check(
            writeDaemonEffectiveRecord(record1, home: home) == .refused(code: "untrusted-directory"),
            "s6 io: writer refuses group-writable support directory")
        chmod(supportDir, 0o700)

        // 7. readDaemonSettingsLastWrite checks
        check(readDaemonSettingsLastWrite(home: home) == nil, "s6 io: settings lastWrite nil when absent")
        let settingsPath = daemonSettingsPath(home: home)
        fm.createFile(atPath: settingsPath, contents: Data("{\"version\":2}".utf8), attributes: [.posixPermissions: 0o600])
        let ts = readDaemonSettingsLastWrite(home: home)
        check(ts != nil && isValidDesktopTimestamp(ts!), "s6 io: settings lastWrite returns strict UTC ISO-8601 timestamp")
        try? fm.removeItem(atPath: settingsPath)
        try? fm.createSymbolicLink(atPath: settingsPath, withDestinationPath: victimPath)
        check(readDaemonSettingsLastWrite(home: home) == nil, "s6 io: settings lastWrite refuses symlink")
    }
}
