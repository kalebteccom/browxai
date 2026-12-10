// Local self-check for the launcher handoff (status-daemon-env-model.swift), part
// of status-model-check.swift. Not compiled into Browxai.app and not run in CI.

import Darwin
import Foundation

extension StatusModelCheck {
    static func checkDaemonEnvHandoff() {
        checkHandoffDecision()
        checkHandoffEnvironment()
        checkHandoffGolden()
        checkHandoffFromDisk()
    }

    static let handoffBase: [String: String] = [
        "PATH": "/usr/bin:/bin",
        "HOME": "/Users/someone",
        "LANG": "en_US.UTF-8",
        "BROWX_CAPABILITIES": "read,navigation,action,human,self-approval",
        "BROWX_DESKTOP_APPS": "com.example.Z,com.example.Y",
        "BROWX_DESKTOP_APP": "com.example.Y",
        "BROWX_DESKTOP_AX_TREE_APPS": "com.example.Y",
        "BROWX_WORKSPACE": "/Users/someone/ws",
        "BROWX_CONFIG_READONLY": "1",
        "BROWX_DESKTOP_QUIT_ON_CLOSE": "1",
    ]

    static func checkHandoffDecision() {
        check(daemonSettingsHandoff(.absent) == .noFile(), "handoff: no file passes the environment on")
        check(daemonSettingsHandoff(.unreadable("x")) == .failClosed(code: "unreadable"), "handoff: unreadable fails closed")
        check(daemonSettingsHandoff(.invalid(.capabilityNotOffered("live-view"))) == .failClosed(code: "capability-not-offered"), "handoff: invalid fails closed with its code")
        check(daemonSettingsHandoff(.invalid(.invalidJSON)) == .failClosed(code: "invalid-json"), "handoff: invalid JSON fails closed")
        let ok = DaemonSettings(capabilities: ["read", "native-desktop"], desktopApps: ["com.example.A"], desktopApp: nil)
        check(daemonSettingsHandoff(.valid(ok)) == .apply(ok, seal: .legacyUnmigratedV1), "handoff: valid settings apply")

        // Settings that never come out of the parser are refused again here.
        for name in ["operator-channel", "live-view", "credentials", "captcha", "native-secrets", "nope"] {
            let bad = DaemonSettings(capabilities: ["read", name], desktopApps: nil, desktopApp: nil)
            check(daemonSettingsHandoff(.valid(bad)) == .failClosed(code: "capability-not-offered"), "handoff: \(name) never reaches the daemon")
        }
        // The pane writes a human-gate capability only after owner authentication,
        // so the launcher passes it through.
        for name in ["self-approval", "human-gate-override"] {
            let gate = DaemonSettings(capabilities: ["read", name], desktopApps: nil, desktopApp: nil)
            check(daemonSettingsHandoff(.valid(gate)) == .apply(gate), "handoff: \(name) passes through")
            check(applyDaemonSettingsHandoff(.apply(gate), to: [:])["BROWX_CAPABILITIES"] == "read,\(name)", "handoff env: \(name) reaches BROWX_CAPABILITIES")
        }
        let mixed = DaemonSettings(capabilities: ["read", "self-approval", "live-view"], desktopApps: nil, desktopApp: nil)
        check(daemonSettingsHandoff(.valid(mixed)) == .failClosed(code: "capability-not-offered"), "handoff: a human-gate name does not carry a needs-setup name through")
        check(daemonSettingsHandoff(.valid(DaemonSettings(capabilities: [], desktopApps: nil, desktopApp: nil))) == .failClosed(code: "capability-not-offered"), "handoff: an empty list fails closed")
        check(daemonSettingsHandoff(.valid(DaemonSettings(capabilities: nil, desktopApps: ["bad id"], desktopApp: nil))) == .failClosed(code: "invalid-bundle-id"), "handoff: a bad bundle id fails closed")
        check(daemonSettingsHandoff(.valid(DaemonSettings(capabilities: nil, desktopApps: ["com.kalebtec.browxai"], desktopApp: nil))) == .failClosed(code: "invalid-bundle-id"), "handoff: the app itself fails closed")
        check(daemonSettingsHandoff(.valid(DaemonSettings(capabilities: nil, desktopApps: ["com.example.A", "COM.EXAMPLE.A"], desktopApp: nil))) == .failClosed(code: "invalid-bundle-id"), "handoff: a duplicate fails closed")
        check(daemonSettingsHandoff(.valid(DaemonSettings(capabilities: nil, desktopApps: ["com.example.A"], desktopApp: "com.example.B"))) == .failClosed(code: "default-not-listed"), "handoff: a default off the list fails closed")
        check(daemonSettingsHandoff(.valid(DaemonSettings(capabilities: nil, desktopApps: nil, desktopApp: "com.example.B"))) == .failClosed(code: "default-not-listed"), "handoff: a default without a list fails closed")
        check(daemonSettingsHandoff(.invalid(.axTreeAppNotListed("com.example.B"))) == .failClosed(code: "ax-tree-app-not-listed"), "handoff: invalid axTreeApps fails closed with its code")
        let withTree = DaemonSettings(capabilities: nil, desktopApps: ["com.example.A"], desktopApp: nil, axTreeApps: ["COM.EXAMPLE.A"])
        check(daemonSettingsHandoff(.valid(withTree)) == .apply(withTree, seal: .legacyUnmigratedV1), "handoff: axTreeApps on the list applies without regard to case")
        let emptyTree = DaemonSettings(capabilities: nil, desktopApps: ["com.example.A"], desktopApp: nil, axTreeApps: [])
        check(daemonSettingsHandoff(.valid(emptyTree)) == .apply(emptyTree, seal: .legacyUnmigratedV1), "handoff: empty axTreeApps applies")
        check(daemonSettingsHandoff(.valid(DaemonSettings(capabilities: nil, desktopApps: ["com.example.A"], desktopApp: nil, axTreeApps: ["com.example.B"]))) == .failClosed(code: "ax-tree-app-not-listed"), "handoff: axTreeApps off the list fails closed")
        check(daemonSettingsHandoff(.valid(DaemonSettings(capabilities: nil, desktopApps: nil, desktopApp: nil, axTreeApps: ["com.example.A"]))) == .failClosed(code: "ax-tree-app-not-listed"), "handoff: axTreeApps without a list fails closed")
        check(daemonSettingsHandoff(.valid(DaemonSettings(capabilities: nil, desktopApps: ["com.example.A"], desktopApp: nil, axTreeApps: ["bad id"]))) == .failClosed(code: "invalid-bundle-id"), "handoff: a bad axTreeApps bundle id fails closed")
        check(daemonSettingsHandoff(.valid(DaemonSettings(capabilities: nil, desktopApps: ["com.example.A"], desktopApp: nil, axTreeApps: ["com.kalebtec.browxai"]))) == .failClosed(code: "invalid-bundle-id"), "handoff: self app in axTreeApps fails closed")
        check(daemonSettingsHandoff(.valid(DaemonSettings(capabilities: nil, desktopApps: ["com.example.A"], desktopApp: nil, axTreeApps: ["com.example.A", "COM.EXAMPLE.A"]))) == .failClosed(code: "invalid-bundle-id"), "handoff: duplicate axTreeApps fails closed")

        check(daemonSettingsHandoffLogLine(.noFile()) == nil && daemonSettingsHandoffLogLine(.apply(ok)) == nil, "handoff: nothing logged when the file is used or absent")
        let line = daemonSettingsHandoffLogLine(.failClosed(code: "self-app")) ?? ""
        check(line.contains("(self-app)") && line.contains("default capabilities and no desktop app") && line.contains("daemon-settings.json"), "handoff: the log line names the code, the file and the outcome")
        check(!line.contains("/Users/") && !line.contains("\u{2014}"), "handoff: the log line has no home path and no em dash")
    }

    static func checkHandoffEnvironment() {
        let base = handoffBase
        check(applyDaemonSettingsHandoff(.noFile(), to: base) == base, "handoff env: no file changes nothing")

        // RFC 0025 section 3.5: BROWX_DESKTOP_APPS unions file allows with inherited env allows,
        // and BROWX_DESKTOP_APPS_SOURCE names only the file-sourced allows.
        let full = applyDaemonSettingsHandoff(.apply(DaemonSettings(
            capabilities: ["read", "navigation", "action", "human", "native-desktop"],
            desktopApps: ["com.example.A", "com.example.B"], desktopApp: "com.example.B",
            axTreeApps: ["com.example.A"]), seal: .legacyUnmigratedV1), to: base)
        check(full["BROWX_CAPABILITIES"] == "read,navigation,action,human,native-desktop", "handoff env: the file's capabilities replace the inherited ones")
        check(full["BROWX_DESKTOP_APPS"] == "com.example.A,com.example.B,com.example.Z,com.example.Y", "handoff env: file apps union with inherited apps")
        check(full["BROWX_DESKTOP_APPS_SOURCE"] == "com.example.A,com.example.B", "handoff env: source lists only file-sourced allows")
        check(full["BROWX_DESKTOP_APP"] == "com.example.B" && full["BROWX_DESKTOP_AX_TREE_APPS"] == "com.example.A", "handoff env: the file's default and axTreeApps replace the inherited ones")
        check(!(full["BROWX_CAPABILITIES"] ?? "").contains("self-approval"), "handoff env: an inherited capability the file's list leaves out does not survive it")
        var others = full
        var baseOthers = base
        for key in ["BROWX_CAPABILITIES", "BROWX_DESKTOP_APPS", "BROWX_DESKTOP_APPS_SOURCE", "BROWX_DESKTOP_PERMABAN", "BROWX_DESKTOP_APP", "BROWX_DESKTOP_AX_TREE_APPS"] {
            others.removeValue(forKey: key)
            baseOthers.removeValue(forKey: key)
        }
        check(others == baseOthers, "handoff env: every other variable stays as it was")
        check(Set(full.keys).subtracting(base.keys) == Set(["BROWX_DESKTOP_APPS_SOURCE"]), "handoff env: only the documented handoff variables are added")

        let capsOnly = applyDaemonSettingsHandoff(.apply(DaemonSettings(capabilities: ["read", "eval"], desktopApps: nil, desktopApp: nil)), to: base)
        check(capsOnly["BROWX_CAPABILITIES"] == "read,eval" && capsOnly["BROWX_DESKTOP_APPS"] == base["BROWX_DESKTOP_APPS"] && capsOnly["BROWX_DESKTOP_APP"] == base["BROWX_DESKTOP_APP"] && capsOnly["BROWX_DESKTOP_AX_TREE_APPS"] == base["BROWX_DESKTOP_AX_TREE_APPS"] && capsOnly["BROWX_DESKTOP_APPS_SOURCE"] == nil, "handoff env: a file without apps leaves the inherited desktop variables alone")

        let appsOnly = applyDaemonSettingsHandoff(.apply(DaemonSettings(capabilities: nil, desktopApps: ["com.example.A"], desktopApp: nil), seal: .legacyUnmigratedV1), to: base)
        check(appsOnly["BROWX_CAPABILITIES"] == base["BROWX_CAPABILITIES"], "handoff env: a file without capabilities leaves the inherited list alone")
        check(appsOnly["BROWX_DESKTOP_APPS"] == "com.example.A,com.example.Z,com.example.Y" && appsOnly["BROWX_DESKTOP_APPS_SOURCE"] == "com.example.A", "handoff env: file list unions with inherited env")

        let emptyTreeWithApps = applyDaemonSettingsHandoff(.apply(DaemonSettings(capabilities: nil, desktopApps: ["com.example.A"], desktopApp: nil, axTreeApps: []), seal: .legacyUnmigratedV1), to: base)
        check(emptyTreeWithApps["BROWX_DESKTOP_APPS"] == "com.example.A,com.example.Z,com.example.Y" && emptyTreeWithApps["BROWX_DESKTOP_AX_TREE_APPS"] == nil, "handoff env: an empty axTreeApps list removes inherited BROWX_DESKTOP_AX_TREE_APPS")

        let emptyTreeOnly = applyDaemonSettingsHandoff(.apply(DaemonSettings(capabilities: nil, desktopApps: nil, desktopApp: nil, axTreeApps: [])), to: base)
        check(emptyTreeOnly["BROWX_DESKTOP_APPS"] == base["BROWX_DESKTOP_APPS"] && emptyTreeOnly["BROWX_DESKTOP_APP"] == base["BROWX_DESKTOP_APP"] && emptyTreeOnly["BROWX_DESKTOP_AX_TREE_APPS"] == nil, "handoff env: an empty axTreeApps list without desktopApps clears only BROWX_DESKTOP_AX_TREE_APPS")

        let noApps = applyDaemonSettingsHandoff(.apply(DaemonSettings(capabilities: nil, desktopApps: [], desktopApp: nil)), to: base)
        check(noApps["BROWX_DESKTOP_APPS"] == base["BROWX_DESKTOP_APPS"] && noApps["BROWX_DESKTOP_APPS_SOURCE"] == nil, "handoff env: empty file allow list keeps inherited env apps as env-only")

        let closed = applyDaemonSettingsHandoff(.failClosed(code: "invalid-json"), to: base)
        check(closed["BROWX_CAPABILITIES"] == "read,navigation,action,human", "handoff env: fail closed starts the default set")
        check(closed["BROWX_DESKTOP_APPS"] == nil && closed["BROWX_DESKTOP_APPS_SOURCE"] == nil && closed["BROWX_DESKTOP_APP"] == nil && closed["BROWX_DESKTOP_AX_TREE_APPS"] == nil, "handoff env: fail closed leaves no desktop allows or axTreeApps")
        // RFC 0023 section 2.4: widening variables (such as BROWX_WORKSPACE) are cleared on
        // whole-file fail-closed, while narrowing and operational variables stay intact.
        check(closed["BROWX_WORKSPACE"] == nil && closed["BROWX_CONFIG_READONLY"] == "1" && closed["BROWX_DESKTOP_QUIT_ON_CLOSE"] == "1" && closed["PATH"] == base["PATH"], "handoff env: fail closed clears widening vars and keeps operational/narrowing vars")

        // RFC 0023 section 2.4 stricter-preserved invariant: inherited widening variables
        // proven equal-or-stricter than the registry default MUST survive whole-file fail-closed,
        // while wider or invalid values are cleared back to default.
        let stricterBase: [String: String] = [
            "PATH": "/usr/bin:/bin",
            "BROWX_CONFIRM_REQUIRED": "navigate_off_allowlist,byob_action,file_download",
            "BROWX_CHROMIUM_SANDBOX": "on",
            "BROWX_DESKTOP_HUMAN_IDLE_MS": "3000",
            "BROWX_DESKTOP_MAX_INPUTS": "500",
            "BROWX_DESKTOP_MAX_LAUNCHES": "5",
            "BROWX_DESKTOP_MAX_FOCUS": "999",
            "BROWX_DESKTOP_MAX_INPUTS_PER_SECOND": "not-a-number",
            "BROWX_DISABLE_WEB_SECURITY": "1",
        ]
        let closedStrict = applyDaemonSettingsHandoff(.failClosed(code: "invalid-json"), to: stricterBase)
        check(closedStrict["BROWX_CONFIRM_REQUIRED"] == "navigate_off_allowlist,byob_action,file_download", "handoff env: fail closed keeps stricter BROWX_CONFIRM_REQUIRED")
        check(closedStrict["BROWX_CHROMIUM_SANDBOX"] == "on", "handoff env: fail closed keeps BROWX_CHROMIUM_SANDBOX=on")
        check(closedStrict["BROWX_DESKTOP_HUMAN_IDLE_MS"] == "3000", "handoff env: fail closed keeps higher BROWX_DESKTOP_HUMAN_IDLE_MS")
        check(closedStrict["BROWX_DESKTOP_MAX_INPUTS"] == "500" && closedStrict["BROWX_DESKTOP_MAX_LAUNCHES"] == "5", "handoff env: fail closed keeps tighter desktop caps")
        check(closedStrict["BROWX_DESKTOP_MAX_FOCUS"] == nil && closedStrict["BROWX_DESKTOP_MAX_INPUTS_PER_SECOND"] == nil && closedStrict["BROWX_DISABLE_WEB_SECURITY"] == nil, "handoff env: fail closed clears wider and invalid caps/flags")

        let widerBase: [String: String] = [
            "PATH": "/usr/bin:/bin",
            "BROWX_CONFIRM_REQUIRED": "byob_action",
            "BROWX_CHROMIUM_SANDBOX": "off",
            "BROWX_DESKTOP_HUMAN_IDLE_MS": "500",
        ]
        let closedWider = applyDaemonSettingsHandoff(.failClosed(code: "invalid-json"), to: widerBase)
        check(closedWider["BROWX_CONFIRM_REQUIRED"] == nil && closedWider["BROWX_CHROMIUM_SANDBOX"] == nil && closedWider["BROWX_DESKTOP_HUMAN_IDLE_MS"] == nil, "handoff env: fail closed clears wider confirm hooks, sandbox=off, and lower idle pause")

        // Round-2 Finding 1: non-empty inherited origin allowlists/blocklists survive
        // whole-file fail-closed unconditionally (including trailing slashes, paths, and >64 items).
        let slashAndPathBlock = "https://bank.example.com/,https://x.com/login"
        let sixtyFiveBlocks = (0..<65).map { "https://blocked-\($0).example.com" }.joined(separator: ",")
        let blockPathEnv: [String: String] = [
            "PATH": "/usr/bin:/bin",
            "BROWX_BLOCKED_ORIGINS": slashAndPathBlock,
            "BROWX_ALLOWED_ORIGINS": "https://safe.example.com/",
        ]
        let closedBlockPath = applyDaemonSettingsHandoff(.failClosed(code: "invalid-json"), to: blockPathEnv)
        check(closedBlockPath["BROWX_BLOCKED_ORIGINS"] == slashAndPathBlock, "handoff env: fail closed keeps blocklist with trailing slash and path")
        check(closedBlockPath["BROWX_ALLOWED_ORIGINS"] == "https://safe.example.com/", "handoff env: fail closed keeps allowlist with trailing slash")
        let block65Env: [String: String] = [
            "PATH": "/usr/bin:/bin",
            "BROWX_BLOCKED_ORIGINS": sixtyFiveBlocks,
        ]
        let closedBlock65 = applyDaemonSettingsHandoff(.failClosed(code: "invalid-json"), to: block65Env)
        check(closedBlock65["BROWX_BLOCKED_ORIGINS"] == sixtyFiveBlocks, "handoff env: fail closed keeps 65-entry blocklist")
        let closedEmpty = applyDaemonSettingsHandoff(.failClosed(code: "unreadable"), to: ["PATH": "/usr/bin"])
        check(closedEmpty == ["PATH": "/usr/bin", "BROWX_CAPABILITIES": "read,navigation,action,human"], "handoff env: fail closed with nothing inherited")

        // Stricter-or-equal inherited BROWX_CAPABILITIES MUST survive whole-file fail-closed
        // so a broken settings file never widens a restricted environment; wider, retired,
        // blank, or invalid values reset to the default set.
        let strictCapsCases: [(inherited: String, expected: String, label: String)] = [
            ("read", "read", "single default cap preserved"),
            ("read,navigation", "read,navigation", "strict subset preserved"),
            ("navigation,read", "navigation,read", "reordered subset preserved"),
            (" read , read ", "read", "duplicate default cap deduplicated and never widened"),
            ("read,navigation,action,human", "read,navigation,action,human", "equal default set preserved"),
            ("read,eval", "read,navigation,action,human", "widening cap resets to defaults"),
            ("read,operator-channel", "read,navigation,action,human", "hard-line cap resets to defaults"),
            ("read,unstable", "read,navigation,action,human", "retired cap resets to defaults"),
            ("read,not-a-capability", "read,navigation,action,human", "invalid cap resets to defaults"),
            ("   ", "read,navigation,action,human", "blank cap list resets to defaults"),
        ]
        for tc in strictCapsCases {
            let env = applyDaemonSettingsHandoff(
                .failClosed(code: "invalid-json"),
                to: ["PATH": "/usr/bin", "BROWX_CAPABILITIES": tc.inherited]
            )
            check(
                env["BROWX_CAPABILITIES"] == tc.expected,
                "handoff env: fail closed caps (\(tc.label)) got \(env["BROWX_CAPABILITIES"] ?? "nil"), expected \(tc.expected)"
            )
        }
        check(capabilitiesEnvKey == "BROWX_CAPABILITIES" && desktopAppsEnvKey == "BROWX_DESKTOP_APPS" && desktopAppsSourceEnvKey == "BROWX_DESKTOP_APPS_SOURCE" && desktopPermabanEnvKey == "BROWX_DESKTOP_PERMABAN" && desktopAppEnvKey == "BROWX_DESKTOP_APP" && desktopAxTreeAppsEnvKey == "BROWX_DESKTOP_AX_TREE_APPS", "handoff env: the variable names the daemon reads")
    }

    /// Every case in the settings golden: an accepted file hands over exactly what it
    /// says, a refused one fails closed, and no case passes a capability the pane never offers.
    static func checkHandoffGolden() {
        let cases = golden("daemon-settings.json")["cases"] as? [[String: Any]] ?? []
        check(cases.count >= 30, "handoff golden: cases are populated")
        let offered = Set(capabilityTierTable.filter { $0.tier.offeredInPane }.map { $0.name })
        for c in cases {
            let name = c["name"] as? String ?? "?"
            let accepted = c["accepted"] as? Bool ?? false
            let handoff = daemonSettingsHandoff(daemonSettingsState(.bytes(caseBytes(c))))
            let env = applyDaemonSettingsHandoff(handoff, to: handoffBase)
            let caps = (env["BROWX_CAPABILITIES"] ?? "").split(separator: ",").map(String.init)
            if accepted {
                guard case .apply = handoff else {
                    check(false, "handoff golden: \(name) applies")
                    continue
                }
                if let want = c["capabilities"] as? [String] {
                    check(caps == want, "handoff golden: \(name) passes its capabilities")
                    check(Set(caps).isSubset(of: offered), "handoff golden: \(name) passes only offered capabilities")
                }
                if let apps = c["desktopApps"] as? [String] {
                    let expectedUnion = unionDesktopLists(apps, splitEnvDesktopList(handoffBase["BROWX_DESKTOP_APPS"]))
                    check(env["BROWX_DESKTOP_APPS"] == (expectedUnion.isEmpty ? nil : expectedUnion.joined(separator: ",")), "handoff golden: \(name) unions its apps")
                }
                if let treeApps = c["axTreeApps"] as? [String] {
                    check(env["BROWX_DESKTOP_AX_TREE_APPS"] == (treeApps.isEmpty ? nil : treeApps.joined(separator: ",")), "handoff golden: \(name) passes its axTreeApps")
                } else {
                    check(env["BROWX_DESKTOP_AX_TREE_APPS"] == handoffBase["BROWX_DESKTOP_AX_TREE_APPS"], "handoff golden: \(name) keeps inherited axTreeApps")
                }
            } else {
                check(handoff == .failClosed(code: c["error"] as? String ?? "?"), "handoff golden: \(name) fails closed with its code")
                check(caps == defaultCapabilityNames && env["BROWX_DESKTOP_APPS"] == nil && env["BROWX_DESKTOP_APP"] == nil && env["BROWX_DESKTOP_AX_TREE_APPS"] == nil, "handoff golden: \(name) starts the default set and no app")
            }
        }
    }

    /// The read the launcher does at start, against a throwaway home.
    static func checkHandoffFromDisk() {
        let fm = FileManager.default
        guard let home = makeTempHome("handoff") else {
            check(false, "handoff disk: temp home")
            return
        }
        defer { try? fm.removeItem(atPath: home) }
        chmod(home, 0o700)
        let dir = home + "/Library/Application Support/Browxai"
        try? fm.createDirectory(atPath: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let path = daemonSettingsPath(home: home)
        check(daemonSettingsHandoff(readDaemonSettings(home: home)) == .noFile(), "handoff disk: no file")

        let settings = DaemonSettings(capabilities: ["read", "native-desktop"], desktopApps: ["com.example.A"], desktopApp: nil, axTreeApps: ["com.example.A"])
        if case .success(let data) = encodeDaemonSettings(settings) {
            fm.createFile(atPath: path, contents: data, attributes: [.posixPermissions: 0o600])
            check(daemonSettingsHandoff(readDaemonSettings(home: home)) == .apply(settings, seal: .legacyUnmigratedV1), "handoff disk: what the pane writes is what the launcher applies")
        } else {
            check(false, "handoff disk: encode")
        }
        try? fm.removeItem(atPath: path)
        fm.createFile(atPath: path, contents: Data(#"{"version":1,"desktopApps":["com.example.A"],"axTreeApps":["com.example.B"]}"#.utf8), attributes: [.posixPermissions: 0o600])
        check(daemonSettingsHandoff(readDaemonSettings(home: home)) == .failClosed(code: "ax-tree-app-not-listed"), "handoff disk: a hand-edited axTreeApps off desktopApps fails closed")
        try? fm.removeItem(atPath: path)
        fm.createFile(atPath: path, contents: Data(#"{"version":1,"capabilities":["read","native-secrets"]}"#.utf8), attributes: [.posixPermissions: 0o600])
        check(daemonSettingsHandoff(readDaemonSettings(home: home)) == .failClosed(code: "capability-not-offered"), "handoff disk: a hand-edited env-only capability fails closed")
        try? fm.removeItem(atPath: path)
        fm.createFile(atPath: path, contents: Data(#"{"version":1,"capabilities":["read","human-gate-override"]}"#.utf8), attributes: [.posixPermissions: 0o600])
        check(daemonSettingsHandoff(readDaemonSettings(home: home)) == .apply(DaemonSettings(capabilities: ["read", "human-gate-override"], desktopApps: nil, desktopApp: nil)), "handoff disk: a human-gate capability in the file applies")
        try? fm.removeItem(atPath: path)
        let target = home + "/elsewhere.json"
        fm.createFile(atPath: target, contents: Data(#"{"version":1}"#.utf8), attributes: [.posixPermissions: 0o600])
        symlink(target, path)
        check(daemonSettingsHandoff(readDaemonSettings(home: home)) == .failClosed(code: "unreadable"), "handoff disk: a symlinked file fails closed")
        try? fm.removeItem(atPath: path)
        fm.createFile(atPath: path, contents: Data(#"{"version":1}"#.utf8), attributes: [.posixPermissions: 0o600])
        chmod(dir, 0o777)
        check(daemonSettingsHandoff(readDaemonSettings(home: home)) == .failClosed(code: "unreadable"), "handoff disk: a folder others can write fails closed")
        chmod(dir, 0o700)
    }
}
