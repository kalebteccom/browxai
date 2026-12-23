// Local self-check for the capability settings writers
// (status-capability-write-model.swift and status-capability-write-io.swift),
// part of status-model-check.swift. Not compiled into Browxai.app and not run in CI.
//
// The golden files config-json-repair.json, daemon-settings-write.json and
// capability-warnings.json are the ones test/architecture/app-settings-golden.test.ts
// holds to the daemon's own parsers, so a file the app writes is one the daemon reads.

import Darwin
import Foundation

extension StatusModelCheck {
    static func checkCapabilityWrites() {
        checkJSONText()
        checkDaemonSettingsWriteGolden()
        checkRepairGolden()
        checkWarningGolden()
        checkConfirmations()
        checkSettingsFileWrites()
        checkRepairWrites()
    }

    static func nullableStrings(_ value: Any?) -> [String]? {
        value as? [String]
    }

    static func checkJSONText() {
        check(jsonStringLiteral("a\"b\\c\n\u{01}é") == "\"a\\\"b\\\\c\\n\\u0001é\"", "write: string literal escapes")
        check(jsonStringArray([]) == "[]" && jsonStringArray(["a", "b"]) == "[\"a\", \"b\"]", "write: string array")
        let scanner = JSONSpanScanner(bytes: Array(#"{"a" : [1,"]",{"b":"}"}] , "c":true}"#.utf8))
        let members = scanner.members(objectAt: 0) ?? []
        check(members.map { $0.key } == ["a", "c"], "write: scanner finds the members")
        check(members.first.map { scanner.bytes[$0.valueStart] == 0x5B && scanner.bytes[$0.valueEnd - 1] == 0x5D } == true, "write: scanner value span")
        check(JSONSpanScanner(bytes: Array("{".utf8)).members(objectAt: 0) == nil, "write: scanner fails closed on a cut object")
        check(spokenList(["a"]) == "a" && spokenList(["a", "b", "c"]) == "a, b and c", "write: spoken list")
    }

    static func checkDaemonSettingsWriteGolden() {
        let cases = golden("daemon-settings-write.json")["cases"] as? [[String: Any]] ?? []
        check(cases.count >= 15, "settings write golden: has cases")
        for c in cases {
            let name = c["name"] as? String ?? "?"
            let s = c["settings"] as? [String: Any] ?? [:]
            let settings = DaemonSettings(
                capabilities: nullableStrings(s["capabilities"]), desktopApps: nullableStrings(s["desktopApps"]),
                desktopApp: s["desktopApp"] as? String, axTreeApps: nullableStrings(s["axTreeApps"]))
            let result = encodeDaemonSettings(settings)
            if c["accepted"] as? Bool == true {
                guard case .success(let data) = result else {
                    check(false, "settings write golden: \(name) encodes")
                    continue
                }
                check(data == Data((c["text"] as? String ?? "").utf8), "settings write golden: \(name) bytes")
                check((try? parseDaemonSettings(data).get()) == settings, "settings write golden: \(name) reads back")
            } else {
                guard case .failure(let error) = result else {
                    check(false, "settings write golden: \(name) refused")
                    continue
                }
                check(error.code == c["error"] as? String, "settings write golden: \(name) code \(error.code)")
                check(error.detail == c["detail"] as? String, "settings write golden: \(name) detail")
            }
        }
    }

    static func repairMode(_ raw: Any?) -> CapabilityRepairMode {
        (raw as? String) == "removeList" ? .removeList : .addMissing
    }

    static func checkRepairGolden() {
        let cases = golden("config-json-repair.json")["cases"] as? [[String: Any]] ?? []
        check(cases.count >= 15, "repair golden: has cases")
        for c in cases {
            let name = c["name"] as? String ?? "?"
            let result = planCapabilityRepair(
                saved: caseBytes(c), ceiling: c["ceiling"] as? [String] ?? [], mode: repairMode(c["mode"]),
                configReadonly: c["configReadonly"] as? Bool ?? false)
            if c["accepted"] as? Bool == true {
                guard case .success(let plan) = result else {
                    check(false, "repair golden: \(name) is planned, got \(result)")
                    continue
                }
                let expected = Data((c["expected"] as? String ?? "").utf8)
                check(plan.data == expected, "repair golden: \(name) bytes, got \(String(decoding: plan.data, as: UTF8.self))")
                check(plan.added == (c["added"] as? [String] ?? []), "repair golden: \(name) added")
                check(plan.projectListWins == (c["projectListWins"] as? Bool ?? false), "repair golden: \(name) project wins")
                check((try? parseSavedConfig(plan.data).get())?.user == nullableStrings(c["user"]), "repair golden: \(name) user list")
            } else {
                guard case .failure(let refusal) = result else {
                    check(false, "repair golden: \(name) refused")
                    continue
                }
                check(refusal.code == c["error"] as? String, "repair golden: \(name) code \(refusal.code)")
                check(refusal.message.hasSuffix("Nothing was changed."), "repair golden: \(name) message")
            }
        }
    }

    static func checkWarningGolden() {
        let warnings = golden("capability-warnings.json")["warnings"] as? [String: String] ?? [:]
        check(!warnings.isEmpty && warnings == capabilityWarningText, "warnings: Swift copy matches the golden")
        for (name, _) in capabilityWarningText {
            check(capabilityTier(name)?.offeredInPane == true, "warnings: \(name) is offered")
        }
    }

    static func checkConfirmations() {
        guard let on = capabilityConfirmation(.turnOn("native-desktop"), openSessions: 2) else {
            check(false, "confirm: native-desktop sheet")
            return
        }
        check(on.title == "Turn on native-desktop?" && on.confirmLabel == "Turn on and restart", "confirm: turn on title and label")
        check(on.paragraphs.count == 3 && on.paragraphs[0] == capabilityWarningText["native-desktop"], "confirm: warning text first")
        check(on.paragraphs[1].hasPrefix("High reach."), "confirm: high-reach tier copy")
        check(on.paragraphs[2] == "Browxai saves this in its settings file (~/Library/Application Support/Browxai/daemon-settings.json, with a backup) and restarts the Browxai service. 2 open sessions will close.", "confirm: names the file and the restart")
        let off = capabilityConfirmation(.turnOff("eval"), openSessions: nil)
        check(off?.title == "Turn off eval?" && off?.paragraphs.count == 1 && off?.paragraphs.first?.hasSuffix("Open sessions will close.") == true, "confirm: turn off has no tier copy")
        check(capabilityConfirmation(.turnOn("clipboard"), openSessions: 0)?.paragraphs.count == 2, "confirm: no warning row, standard copy")
        check(capabilityConfirmation(.turnOn("read"), openSessions: 1)?.paragraphs == ["Browxai saves this in its settings file (~/Library/Application Support/Browxai/daemon-settings.json, with a backup) and restarts the Browxai service. 1 open session will close."], "confirm: a default capability")
        check(capabilityConfirmation(.turnOn("live-view"), openSessions: 0) == nil && capabilityConfirmation(.turnOff("credentials"), openSessions: 0) == nil && capabilityConfirmation(.turnOff("nope"), openSessions: 0) == nil, "confirm: nothing for a capability the pane does not offer")
        let gateOn = capabilityConfirmation(.turnOn("self-approval"), openSessions: 0)
        check(gateOn?.paragraphs.count == 3 && gateOn?.paragraphs[0] == capabilityWarningText["self-approval"] && gateOn?.paragraphs[1] == capabilityTierCopy(.humanGate), "confirm: a human-gate capability carries its warning and the tier copy")
        check(capabilityTierCopy(.humanGate)?.hasPrefix("Removes a check that asks you.") == true && capabilityTierCopy(.needsSetup) == nil, "confirm: human-gate tier copy, none for needs-setup")
        check(capabilityConfirmation(.turnOff("human-gate-override"), openSessions: 0)?.paragraphs.count == 1, "confirm: turning a human-gate capability off has no tier copy")
        check(openSessionsSentence(0) == "No session is open.", "confirm: no session")

        if case .success(let plan) = planCapabilityRepair(saved: Data(#"{"user":{"capabilities":["read"]},"project":{"capabilities":["read"]}}"#.utf8), ceiling: ["read", "eval", "native-desktop"], mode: .addMissing, configReadonly: false),
            let sheet = capabilityConfirmation(.repairSaved(plan), openSessions: nil, restartsDaemon: false)
        {
            check(sheet.paragraphs[0] == "Browxai adds eval and native-desktop to user.capabilities in ~/.browxai/config.json, with a backup. No other setting changes.", "confirm: repair names the names and the file")
            check(sheet.paragraphs.count == 3 && sheet.paragraphs[2].hasPrefix("project.capabilities"), "confirm: repair says the project list wins")
            check(sheet.confirmLabel == "Add back", "confirm: repair without a restart keeps its label")
        } else {
            check(false, "confirm: repair plan")
        }
        if case .success(let plan) = planCapabilityRepair(saved: Data(#"{"user":{"capabilities":["read"]}}"#.utf8), ceiling: ["read"], mode: .removeList, configReadonly: false) {
            let sheet = capabilityConfirmation(.repairSaved(plan), openSessions: nil, configDisplayPath: "~/ws/config.json", restartsDaemon: false)
            check(sheet?.title == "Remove your saved capability list?" && sheet?.paragraphs.count == 2 && sheet?.paragraphs[0].contains("~/ws/config.json") == true, "confirm: remove list")
            let restarting = capabilityConfirmation(.repairSaved(plan), openSessions: 1, configDisplayPath: "~/ws/config.json")
            check(restarting?.confirmLabel == "Remove list and restart", "confirm: repair with a restart names it on the button")
            check(restarting?.paragraphs.count == 3 && restarting?.paragraphs.last == "Browxai restarts the Browxai service so it applies the change now. 1 open session will close.", "confirm: repair with a restart says so")
        } else {
            check(false, "confirm: remove plan")
        }
        let all = CapabilityTier.allCases.compactMap(capabilityTierCopy) + Array(capabilityWarningText.values) + [on.paragraphs.joined()]
        check(all.allSatisfy { !$0.contains("\u{2014}") }, "confirm: no em dash")
    }

    static func makeTempHome(_ label: String) -> String? {
        let base = NSTemporaryDirectory() + "browxai-\(label)-\(getpid())"
        try? FileManager.default.removeItem(atPath: base)
        try? FileManager.default.createDirectory(atPath: base, withIntermediateDirectories: true)
        return resolveRealPath(base)
    }

    static func fileMode(_ path: String) -> mode_t? {
        var st = stat()
        return lstat(path, &st) == 0 ? st.st_mode & 0o7777 : nil
    }

    static func backups(_ directory: String, _ fileName: String) -> [String] {
        ((try? FileManager.default.contentsOfDirectory(atPath: directory)) ?? [])
            .filter { isMcpJsonBackupName($0, fileName: fileName) }.sorted()
    }

    static func checkSettingsFileWrites() {
        let fm = FileManager.default
        guard let home = makeTempHome("settings-write") else {
            check(false, "settings write: temp home")
            return
        }
        defer { try? fm.removeItem(atPath: home) }
        let path = daemonSettingsPath(home: home)
        let dir = (path as NSString).deletingLastPathComponent
        let t0 = Date(timeIntervalSince1970: 1_800_000_000)

        // No Library/Application Support: the writer creates one level only.
        if case .refused(let why) = writeDaemonSettings(DaemonSettings(), expected: nil, home: home, now: t0) {
            check(why.hasSuffix("Nothing was changed.") && !fm.fileExists(atPath: dir), "settings write: no parent folder, nothing created")
        } else {
            check(false, "settings write: no parent folder refused")
        }
        try? fm.createDirectory(atPath: home + "/Library/Application Support", withIntermediateDirectories: true)
        chmod(home, 0o700)

        let first = DaemonSettings(capabilities: ["read", "native-desktop"], desktopApps: ["company.thebrowser.Browser"], desktopApp: nil)
        check(writeDaemonSettings(first, expected: nil, home: home, now: t0) == .written(hadBackup: false), "settings write: first write")
        check(fileMode(dir) == 0o700, "settings write: support folder at 0700")
        check(fileMode(path) == 0o600, "settings write: file at 0600")
        check(readDaemonSettings(home: home) == .valid(first), "settings write: reads back")
        let firstBytes = fm.contents(atPath: path)
        check(((try? fm.contentsOfDirectory(atPath: dir)) ?? []) == [daemonSettingsFileName], "settings write: no temp or backup left")

        check(writeDaemonSettings(first, expected: firstBytes, home: home, now: t0) == .unchanged, "settings write: same settings change nothing")
        check(writeDaemonSettings(DaemonSettings(), expected: nil, home: home, now: t0) == .refused("The Browxai settings file changed while it was being edited. Nothing was changed. Reload and try again."), "settings write: stale view refused")

        let second = DaemonSettings(capabilities: ["read"], desktopApps: nil, desktopApp: nil)
        chmod(path, 0o4640)
        check(writeDaemonSettings(second, expected: firstBytes, home: home, now: t0) == .written(hadBackup: true), "settings write: second write backs up")
        check(fileMode(path) == 0o640, "settings write: keeps permission bits, drops setuid")
        let made = backups(dir, daemonSettingsFileName)
        check(made.count == 1 && fm.contents(atPath: dir + "/" + (made.first ?? "")) == firstBytes, "settings write: backup holds the old bytes")
        check(made.first.map { fileMode(dir + "/" + $0) == 0o600 } == true, "settings write: backup at 0600")

        // Invalid settings never reach the disk.
        let before = fm.contents(atPath: path)
        let bad = writeDaemonSettings(DaemonSettings(capabilities: ["read", "credentials"], desktopApps: nil, desktopApp: nil), expected: before, home: home, now: t0)
        check(bad == .refused("credentials is set in the environment only, never in the Browxai settings file. Nothing was changed."), "settings write: refused value, got \(bad)")
        check(fm.contents(atPath: path) == before && backups(dir, daemonSettingsFileName).count == 1, "settings write: refused value leaves the file")

        // Backups beyond the newest three are pruned, ours only.
        try? Data("x".utf8).write(to: URL(fileURLWithPath: dir + "/" + daemonSettingsFileName + ".browxai-bak-notours"))
        var expectedBytes = before
        for step in 1...4 {
            let s = DaemonSettings(capabilities: step % 2 == 0 ? ["read"] : ["read", "eval"], desktopApps: nil, desktopApp: nil)
            _ = writeDaemonSettings(s, expected: expectedBytes, home: home, now: t0.addingTimeInterval(Double(step) * 60))
            expectedBytes = fm.contents(atPath: path)
        }
        check(backups(dir, daemonSettingsFileName).count == 3, "settings write: three backups kept")
        check(fm.fileExists(atPath: dir + "/" + daemonSettingsFileName + ".browxai-bak-notours"), "settings write: a foreign name is never pruned")

        // A symlink in place of the file is refused and its target left alone.
        let elsewhere = home + "/elsewhere.json"
        try? Data(#"{"version":1}"#.utf8).write(to: URL(fileURLWithPath: elsewhere))
        try? fm.removeItem(atPath: path)
        symlink(elsewhere, path)
        let linked = writeDaemonSettings(second, expected: nil, home: home, now: t0)
        check(linked == .refused("The Browxai settings file is a link or not a plain file, so it was left alone. Nothing was changed."), "settings write: symlink refused, got \(linked)")
        check(fm.contents(atPath: elsewhere) == Data(#"{"version":1}"#.utf8), "settings write: link target untouched")
        try? fm.removeItem(atPath: path)

        // A folder other users can change is refused.
        chmod(dir, 0o777)
        if case .refused(let why) = writeDaemonSettings(second, expected: nil, home: home, now: t0) {
            check(why.contains("other users"), "settings write: world-writable folder refused")
        } else {
            check(false, "settings write: world-writable folder refused")
        }
        chmod(dir, 0o700)

        check(settingsTempName(fileName: "config.json", suffix: "0a1b2c3d") == ".config.json.browxai-tmp-0a1b2c3d", "settings write: temp name the workspace protection covers")
    }

    static func checkRepairWrites() {
        let fm = FileManager.default
        guard let home = makeTempHome("repair-write") else {
            check(false, "repair write: temp home")
            return
        }
        defer { try? fm.removeItem(atPath: home) }
        let workspace = home + "/.browxai"
        let path = workspace + "/config.json"
        let t0 = Date(timeIntervalSince1970: 1_800_000_000)
        let ceiling = ["read", "navigation", "action", "human", "native-desktop"]
        func repair(_ mode: CapabilityRepairMode, expected: Data, readonly: Bool = false) -> SettingsWriteResult {
            repairSavedCapabilities(workspace: workspace, ceiling: ceiling, mode: mode, configReadonly: readonly, expected: expected, home: home, now: t0)
        }

        if case .refused = repair(.addMissing, expected: Data()) {
            check(!fm.fileExists(atPath: workspace), "repair write: never creates the workspace")
        } else {
            check(false, "repair write: no workspace refused")
        }
        try? fm.createDirectory(atPath: workspace, withIntermediateDirectories: true)
        chmod(workspace, 0o700)
        check(repair(.addMissing, expected: Data()) == .refused("Your saved config does not exist, so there is nothing to change. Nothing was changed."), "repair write: never creates config.json")
        check(!fm.fileExists(atPath: path), "repair write: still no config.json")

        let saved = Data("{\n  \"user\": { \"capabilities\": [\"read\", \"navigation\", \"action\", \"human\"], \"x\": 1 },\n  \"later\": true\n}\n".utf8)
        try? saved.write(to: URL(fileURLWithPath: path))
        chmod(path, 0o644)
        check(repair(.addMissing, expected: saved, readonly: true) == .refused(CapabilityRepairRefusal.configReadonly.message), "repair write: BROWX_CONFIG_READONLY")
        check(repair(.addMissing, expected: Data("{}".utf8)) == .refused("Your saved config changed while it was being edited. Nothing was changed. Reload and try again."), "repair write: stale view refused")
        check(fm.contents(atPath: path) == saved && backups(workspace, "config.json").isEmpty, "repair write: refusals leave the file and make no backup")

        check(repair(.addMissing, expected: saved) == .written(hadBackup: true), "repair write: adds back")
        let after = fm.contents(atPath: path) ?? Data()
        check(String(decoding: after, as: UTF8.self) == "{\n  \"user\": { \"capabilities\": [\"read\", \"navigation\", \"action\", \"human\", \"native-desktop\"], \"x\": 1 },\n  \"later\": true\n}\n", "repair write: only the list changed")
        check(fileMode(path) == 0o644, "repair write: keeps the file's mode")
        let made = backups(workspace, "config.json")
        check(made.count == 1 && fm.contents(atPath: workspace + "/" + (made.first ?? "")) == saved, "repair write: backup of the old file")
        check(((try? fm.contentsOfDirectory(atPath: workspace)) ?? []).filter { $0.contains("browxai-tmp") }.isEmpty, "repair write: no temp file left")

        check(repair(.removeList, expected: after) == .written(hadBackup: true), "repair write: removes the list")
        check(String(decoding: fm.contents(atPath: path) ?? Data(), as: UTF8.self) == "{\n  \"user\": { \"x\": 1 },\n  \"later\": true\n}\n", "repair write: list removed, rest kept")

        let broken = Data(#"{"user":{"capabilities":"read"}}"#.utf8)
        try? broken.write(to: URL(fileURLWithPath: path))
        check(repair(.addMissing, expected: broken) == .refused(CapabilityRepairRefusal.malformed(.listNotStrings("user.capabilities")).message), "repair write: malformed refused")
        check(fm.contents(atPath: path) == broken, "repair write: malformed file left alone")
    }
}
