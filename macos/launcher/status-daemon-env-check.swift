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
        "BROWX_WORKSPACE": "/Users/someone/ws",
        "BROWX_CONFIG_READONLY": "1",
        "BROWX_DESKTOP_QUIT_ON_CLOSE": "1",
    ]

    static func checkHandoffDecision() {
        check(daemonSettingsHandoff(.absent) == .noFile, "handoff: no file passes the environment on")
        check(daemonSettingsHandoff(.unreadable("x")) == .failClosed(code: "unreadable"), "handoff: unreadable fails closed")
        check(daemonSettingsHandoff(.invalid(.capabilityNotOffered("live-view"))) == .failClosed(code: "capability-not-offered"), "handoff: invalid fails closed with its code")
        check(daemonSettingsHandoff(.invalid(.invalidJSON)) == .failClosed(code: "invalid-json"), "handoff: invalid JSON fails closed")
        let ok = DaemonSettings(capabilities: ["read", "native-desktop"], desktopApps: ["com.example.A"], desktopApp: nil)
        check(daemonSettingsHandoff(.valid(ok)) == .apply(ok), "handoff: valid settings apply")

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

        check(daemonSettingsHandoffLogLine(.noFile) == nil && daemonSettingsHandoffLogLine(.apply(ok)) == nil, "handoff: nothing logged when the file is used or absent")
        let line = daemonSettingsHandoffLogLine(.failClosed(code: "self-app")) ?? ""
        check(line.contains("(self-app)") && line.contains("default capabilities and no desktop app") && line.contains("daemon-settings.json"), "handoff: the log line names the code, the file and the outcome")
        check(!line.contains("/Users/") && !line.contains("\u{2014}"), "handoff: the log line has no home path and no em dash")
    }

    static func checkHandoffEnvironment() {
        let base = handoffBase
        check(applyDaemonSettingsHandoff(.noFile, to: base) == base, "handoff env: no file changes nothing")

        let full = applyDaemonSettingsHandoff(.apply(DaemonSettings(
            capabilities: ["read", "navigation", "action", "human", "native-desktop"],
            desktopApps: ["com.example.A", "com.example.B"], desktopApp: "com.example.B")), to: base)
        check(full["BROWX_CAPABILITIES"] == "read,navigation,action,human,native-desktop", "handoff env: the file's capabilities replace the inherited ones")
        check(full["BROWX_DESKTOP_APPS"] == "com.example.A,com.example.B" && full["BROWX_DESKTOP_APP"] == "com.example.B", "handoff env: the file's apps and default replace the inherited ones")
        check(!(full["BROWX_CAPABILITIES"] ?? "").contains("self-approval"), "handoff env: an inherited capability the file's list leaves out does not survive it")
        var others = full
        var baseOthers = base
        for key in ["BROWX_CAPABILITIES", "BROWX_DESKTOP_APPS", "BROWX_DESKTOP_APP"] {
            others.removeValue(forKey: key)
            baseOthers.removeValue(forKey: key)
        }
        check(others == baseOthers, "handoff env: every other variable stays as it was")
        check(Set(full.keys).subtracting(base.keys).isEmpty, "handoff env: no variable is added beyond the three")

        let capsOnly = applyDaemonSettingsHandoff(.apply(DaemonSettings(capabilities: ["read", "eval"], desktopApps: nil, desktopApp: nil)), to: base)
        check(capsOnly["BROWX_CAPABILITIES"] == "read,eval" && capsOnly["BROWX_DESKTOP_APPS"] == base["BROWX_DESKTOP_APPS"] && capsOnly["BROWX_DESKTOP_APP"] == base["BROWX_DESKTOP_APP"], "handoff env: a file without apps leaves the inherited apps alone")

        let appsOnly = applyDaemonSettingsHandoff(.apply(DaemonSettings(capabilities: nil, desktopApps: ["com.example.A"], desktopApp: nil)), to: base)
        check(appsOnly["BROWX_CAPABILITIES"] == base["BROWX_CAPABILITIES"], "handoff env: a file without capabilities leaves the inherited list alone")
        check(appsOnly["BROWX_DESKTOP_APPS"] == "com.example.A" && appsOnly["BROWX_DESKTOP_APP"] == nil, "handoff env: the file's list drops an inherited default it does not name")

        let noApps = applyDaemonSettingsHandoff(.apply(DaemonSettings(capabilities: nil, desktopApps: [], desktopApp: nil)), to: base)
        check(noApps["BROWX_DESKTOP_APPS"] == nil && noApps["BROWX_DESKTOP_APP"] == nil, "handoff env: an empty list in the file clears both desktop variables")

        let closed = applyDaemonSettingsHandoff(.failClosed(code: "invalid-json"), to: base)
        check(closed["BROWX_CAPABILITIES"] == "read,navigation,action,human", "handoff env: fail closed starts the default set")
        check(closed["BROWX_DESKTOP_APPS"] == nil && closed["BROWX_DESKTOP_APP"] == nil, "handoff env: fail closed leaves no desktop app")
        check(closed["BROWX_WORKSPACE"] == base["BROWX_WORKSPACE"] && closed["BROWX_CONFIG_READONLY"] == "1" && closed["PATH"] == base["PATH"], "handoff env: fail closed keeps the other variables")
        let closedEmpty = applyDaemonSettingsHandoff(.failClosed(code: "unreadable"), to: ["PATH": "/usr/bin"])
        check(closedEmpty == ["PATH": "/usr/bin", "BROWX_CAPABILITIES": "read,navigation,action,human"], "handoff env: fail closed with nothing inherited")
        check(capabilitiesEnvKey == "BROWX_CAPABILITIES" && desktopAppsEnvKey == "BROWX_DESKTOP_APPS" && desktopAppEnvKey == "BROWX_DESKTOP_APP", "handoff env: the variable names the daemon reads")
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
                    check(env["BROWX_DESKTOP_APPS"] == (apps.isEmpty ? nil : apps.joined(separator: ",")), "handoff golden: \(name) passes its apps")
                }
            } else {
                check(handoff == .failClosed(code: c["error"] as? String ?? "?"), "handoff golden: \(name) fails closed with its code")
                check(caps == defaultCapabilityNames && env["BROWX_DESKTOP_APPS"] == nil, "handoff golden: \(name) starts the default set and no app")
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
        check(daemonSettingsHandoff(readDaemonSettings(home: home)) == .noFile, "handoff disk: no file")

        let settings = DaemonSettings(capabilities: ["read", "native-desktop"], desktopApps: ["com.example.A"], desktopApp: nil)
        if case .success(let data) = encodeDaemonSettings(settings) {
            fm.createFile(atPath: path, contents: data, attributes: [.posixPermissions: 0o600])
            check(daemonSettingsHandoff(readDaemonSettings(home: home)) == .apply(settings), "handoff disk: what the pane writes is what the launcher applies")
        } else {
            check(false, "handoff disk: encode")
        }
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
