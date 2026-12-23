// Local self-check for the capability settings model (status-capability-*.swift),
// part of status-model-check.swift. Not compiled into Browxai.app and not run in CI.
//
// The golden files under test/fixtures/app-settings/ are the same ones the
// TypeScript unit test reads, so the Swift copies of the capability table, the
// bundle id rule, the high-reach list, the config.json shape check and the
// get_config document are held to what the daemon does.

import Darwin
import Foundation

extension StatusModelCheck {
    static let goldenDirectory: String = {
        let here = URL(fileURLWithPath: #filePath)
        let root = here.deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        return root.appendingPathComponent("test/fixtures/app-settings").path
    }()

    static func golden(_ name: String) -> [String: Any] {
        let path = goldenDirectory + "/" + name
        guard let data = FileManager.default.contents(atPath: path),
            let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        else {
            check(false, "golden: cannot read \(path)")
            return [:]
        }
        return object
    }

    /// A golden case's bytes: its `text`, after a UTF-8 byte order mark when `bom` is
    /// set (a JSON reader drops a mark inside a string, so it cannot live in `text`).
    static func caseBytes(_ c: [String: Any]) -> Data {
        var data = Data()
        if c["bom"] as? Bool == true { data.append(contentsOf: [0xEF, 0xBB, 0xBF]) }
        data.append(contentsOf: Array((c["text"] as? String ?? "").utf8))
        return data
    }

    static func checkCapabilitySettings() {
        checkCapabilityGoldens()
        checkConfigShapeGolden()
        checkDaemonSettingsGolden()
        checkNotOfferedCapabilities()
        checkLiveCapabilitiesGolden()
        checkStrictJSON()
        checkCapabilityRows()
        checkDesktopEntries()
        checkCapabilityFileReads()
        checkCapabilityWrites()
        checkCapabilityPane()
    }

    static func checkCapabilityGoldens() {
        let caps = golden("capabilities.json")
        check((caps["all"] as? [String]) == capabilityTierTable.map { $0.name }, "capabilities: table order matches ALL_CAPABILITIES")
        check((caps["defaults"] as? [String]) == defaultCapabilityNames, "capabilities: defaults match")
        check((caps["retired"] as? [String]) == retiredCapabilityNames, "capabilities: retired names match")
        let tiers = caps["tiers"] as? [String: [String]] ?? [:]
        check(Set(tiers.keys) == Set(CapabilityTier.allCases.map { $0.rawValue }), "capabilities: one golden tier per Swift tier")
        for tier in CapabilityTier.allCases {
            let swift = capabilityTierTable.filter { $0.tier == tier }.map { $0.name }
            check(Set(tiers[tier.rawValue] ?? []) == Set(swift), "capabilities: tier \(tier.rawValue) matches")
        }
        check(CapabilityTier.humanGate.offeredInPane && !CapabilityTier.needsSetup.offeredInPane && CapabilityTier.highReach.offeredInPane, "capabilities: human-gate tier offered, needs-setup tier not")
        check(CapabilityTier.allCases.filter { $0.turningOnNeedsOwnerAuthentication } == [.humanGate], "capabilities: only the human-gate tier needs owner authentication to turn on")
        check((caps["offeredInPane"] as? [String]) == capabilityTierTable.filter { $0.tier.offeredInPane }.map { $0.name }, "capabilities: offered list matches the golden")
        check((caps["authenticateToTurnOn"] as? [String]) == capabilityTierTable.filter { $0.tier.turningOnNeedsOwnerAuthentication }.map { $0.name }, "capabilities: authenticate-to-turn-on list matches the golden")

        let ids = golden("bundle-ids.json")
        check((ids["self"] as? [String]) == browxaiSelfBundleIds, "bundle ids: self ids match desktop-app-policy.ts")
        let valid = ids["valid"] as? [String] ?? []
        let invalid = ids["invalid"] as? [String] ?? []
        check(valid.count >= 8 && invalid.count >= 10, "bundle ids: golden lists are populated")
        for id in valid { check(isValidBundleId(id), "bundle ids: \(id) is valid") }
        for id in invalid { check(!isValidBundleId(id), "bundle ids: \(id) is invalid") }

        let reach = golden("high-reach-macos.json")
        check(Set(reach.keys) == Set(desktopHighReachMacos.map { $0.category }), "high reach: categories match")
        for row in desktopHighReachMacos {
            check((reach[row.category] as? [String]) == row.ids, "high reach: \(row.category) ids match")
        }
    }

    static func checkConfigShapeGolden() {
        let shapes = golden("config-json-shapes.json")
        check((shapes["listKeys"] as? [String]) == configListKeys, "config shapes: list keys match")
        let modes = shapes["modes"] as? [String: [String]] ?? [:]
        check(modes.count == configModeKeys.count, "config shapes: mode keys match")
        for (key, values) in configModeKeys { check(modes[key] == values, "config shapes: \(key) modes match") }
        let cases = shapes["cases"] as? [[String: Any]] ?? []
        check(cases.count >= 30, "config shapes: golden cases are populated")
        for c in cases {
            let name = c["name"] as? String ?? "?"
            let result = parseSavedConfig(caseBytes(c))
            switch result {
            case .success(let lists):
                check(c["accepted"] as? Bool == true, "config shapes: \(name) should be refused")
                check(lists.user == c["user"] as? [String], "config shapes: \(name) user list")
                check(lists.project == c["project"] as? [String], "config shapes: \(name) project list")
            case .failure(let error):
                check(c["accepted"] as? Bool == false, "config shapes: \(name) should be accepted, got \(error.code)")
                check(error.code == c["error"] as? String, "config shapes: \(name) code \(error.code)")
                check(error.location == c["where"] as? String, "config shapes: \(name) location \(error.location ?? "nil")")
            }
        }
    }

    static func checkDaemonSettingsGolden() {
        let settings = golden("daemon-settings.json")
        check(settings["maxDesktopApps"] as? Int == maxDesktopApps, "daemon settings: app cap matches")
        check(settings["version"] as? Int == daemonSettingsVersion, "daemon settings: version matches")
        let cases = settings["cases"] as? [[String: Any]] ?? []
        check(cases.count >= 30, "daemon settings: golden cases are populated")
        for c in cases {
            let name = c["name"] as? String ?? "?"
            switch parseDaemonSettings(caseBytes(c)) {
            case .success(let parsed):
                check(c["accepted"] as? Bool == true, "daemon settings: \(name) should be refused")
                check(parsed.capabilities == c["capabilities"] as? [String], "daemon settings: \(name) capabilities")
                check(parsed.desktopApps == c["desktopApps"] as? [String], "daemon settings: \(name) apps")
                check(parsed.desktopApp == c["desktopApp"] as? String, "daemon settings: \(name) default app")
                check(parsed.axTreeApps == c["axTreeApps"] as? [String], "daemon settings: \(name) axTreeApps")
            case .failure(let error):
                check(c["accepted"] as? Bool == false, "daemon settings: \(name) should be accepted, got \(error.code)")
                check(error.code == c["error"] as? String, "daemon settings: \(name) code \(error.code)")
                check(error.detail == c["detail"] as? String, "daemon settings: \(name) detail \(error.detail ?? "nil")")
                check(!error.message.isEmpty && !error.message.contains("\u{2013}") && !error.message.contains("\u{2014}"), "daemon settings: \(name) message")
            }
        }
    }

    static func checkNotOfferedCapabilities() {
        let notOffered = capabilityTierTable.filter { !$0.tier.offeredInPane }.map { $0.name }
        check(notOffered == ["captcha", "credentials", "native-secrets", "operator-channel", "live-view"], "daemon settings: the five needs-setup capabilities are never offered")
        for name in notOffered {
            let text = #"{"version":1,"capabilities":["read","\#(name)"]}"#
            check(parseDaemonSettings(Data(text.utf8)) == .failure(.capabilityNotOffered(name)), "daemon settings: \(name) refused as not offered")
        }
        for name in ["self-approval", "human-gate-override"] {
            let text = #"{"version":1,"capabilities":["read","\#(name)"]}"#
            check(parseDaemonSettings(Data(text.utf8)) == .success(DaemonSettings(capabilities: ["read", name], desktopApps: nil, desktopApp: nil)), "daemon settings: \(name) accepted")
        }
    }

    static func checkLiveCapabilitiesGolden() {
        let cases = golden("get-config-call.json")["cases"] as? [[String: Any]] ?? []
        check(cases.count >= 6, "get_config: golden cases are populated")
        for c in cases {
            let name = c["name"] as? String ?? "?"
            guard let doc = c["document"], let data = try? JSONSerialization.data(withJSONObject: doc) else {
                check(false, "get_config: \(name) document")
                continue
            }
            check(parseLiveCapabilities(data) == c["live"] as? [String], "get_config: \(name)")
        }
        check(parseLiveCapabilities(Data("not json".utf8)) == nil, "get_config: plain text is unknown")
    }

    static func checkStrictJSON() {
        let good = ["{}", " [1, -0.5e+3, true, false, null] ", #"{"a":"é\n\"","b":[{}]}"#, "0", #""x""#]
        for text in good { check(isStrictJSON(Data(text.utf8)), "strict json: accepts \(text)") }
        let bad = [
            "", "{,}", "[1,]", #"{"a":1,}"#, "01", "1.", ".5", "+1", "[1 2]", "{'a':1}", "NaN",
            #""\x""#, #""\u12""#, "\"a\tb\"", "{} {}", "/* c */{}", "tru",
        ]
        for text in bad { check(!isStrictJSON(Data(text.utf8)), "strict json: refuses \(text)") }
        let deep = String(repeating: "[", count: 300) + String(repeating: "]", count: 300)
        check(!isStrictJSON(Data(deep.utf8)), "strict json: refuses nesting past the cap")
        let shallow = String(repeating: "[", count: 200) + String(repeating: "]", count: 200)
        check(isStrictJSON(Data(shallow.utf8)), "strict json: accepts nesting under the cap")
    }

    static func checkCapabilityRows() {
        let defaults = Set(defaultCapabilityNames)
        func row(_ rows: [CapabilityRow], _ name: String) -> CapabilityRow? { rows.first { $0.name == name } }

        // The incident: the environment turns native-desktop on, a saved user list leaves it out.
        let incident = buildCapabilityRows(CapabilityRowInputs(
            settingsFile: nil, inherited: splitCapabilityList("read, navigation,action,human,native-desktop"),
            saved: SavedCapabilityLists(user: defaultCapabilityNames, project: nil), live: .known(defaults)))
        check(incident.map { $0.name } == capabilityTierTable.map { $0.name }, "rows: one per capability, in order")
        let nd = row(incident, "native-desktop")
        check(nd?.requested == true && nd?.expected == false && nd?.live == false, "rows: incident state")
        check(nd?.reason == .narrowedBySavedUser && nd?.savedUser == .absent && nd?.savedProject == .noList, "rows: incident reason is the saved user list")
        check(nd?.reasonText == "Off: your saved config (~/.browxai/config.json, user.capabilities) leaves it out.", "rows: incident text names the file and key")
        check(nd?.inheritedEnv == nil, "rows: no inherited column without a settings file")
        check(row(incident, "read")?.reason == .on && row(incident, "read")?.reasonText == "On.", "rows: a live default is on")
        check(row(incident, "eval")?.reason == .notRequested && row(incident, "eval")?.reasonText == "Off: BROWX_CAPABILITIES in the launch environment leaves it out.", "rows: eval off by the inherited list")

        // The settings file asks for native-desktop; the daemon has not restarted yet.
        let pending = buildCapabilityRows(CapabilityRowInputs(
            settingsFile: defaultCapabilityNames + ["native-desktop"], inherited: ["read", "eval"],
            saved: SavedCapabilityLists(), live: .known(defaults.union(["eval"]))))
        check(row(pending, "native-desktop")?.reason == .pendingRestart && row(pending, "native-desktop")?.reasonText == "Off now. On after the service restarts.", "rows: turned on, waiting for a restart")
        check(row(pending, "eval")?.reason == .pendingRestart && row(pending, "eval")?.reasonText == "On now. Off after the service restarts.", "rows: turned off, waiting for a restart")
        check(row(pending, "eval")?.inheritedEnv == true && row(pending, "read")?.inheritedEnv == true && row(pending, "action")?.inheritedEnv == false, "rows: inherited column when it differs from the file")
        check(row(pending, "canvas")?.reasonText == "Off: the Browxai settings file does not turn it on.", "rows: off by the settings file")

        // The project list wins over the user list.
        let project = buildCapabilityRows(CapabilityRowInputs(
            settingsFile: nil, inherited: nil,
            saved: SavedCapabilityLists(user: defaultCapabilityNames, project: ["read"]), live: .stopped))
        check(row(project, "action")?.reason == .narrowedBySavedProject && row(project, "action")?.reasonText.contains("project.capabilities") == true, "rows: project list narrows")
        check(row(project, "action")?.savedUser == .present && row(project, "action")?.savedProject == .absent, "rows: both saved lists shown")
        check(row(project, "read")?.reason == .daemonStopped && row(project, "read")?.live == nil, "rows: stopped daemon")
        check(row(project, "eval")?.reasonText == "Off by default.", "rows: off by default with nothing set")

        // An empty saved list turns everything off.
        let empty = buildCapabilityRows(CapabilityRowInputs(
            settingsFile: nil, inherited: nil, saved: SavedCapabilityLists(user: [], project: nil), live: .unknown))
        check(row(empty, "read")?.reason == .narrowedBySavedUser && row(empty, "read")?.expected == false, "rows: empty saved list")
        let unknown = buildCapabilityRows(CapabilityRowInputs(
            settingsFile: nil, inherited: nil, saved: SavedCapabilityLists(), live: .unknown))
        check(row(unknown, "read")?.reason == .daemonUnknown && row(unknown, "read")?.reasonText == "Browxai could not ask the service.", "rows: daemon could not be asked")

        // Toggles.
        check(row(incident, "self-approval")?.toggleEnabled == true && row(incident, "human-gate-override")?.toggleEnabled == true, "rows: human-gate capabilities have a toggle")
        check(row(incident, "credentials")?.toggleEnabled == false && row(incident, "live-view")?.toggleEnabled == false, "rows: needs-setup capabilities have no toggle")
        check(row(incident, "native-desktop")?.toggleEnabled == true && row(incident, "read")?.toggleEnabled == true, "rows: offered tiers have a toggle")
        var busyInputs = CapabilityRowInputs(settingsFile: nil, inherited: nil, saved: SavedCapabilityLists(), live: .stopped)
        busyInputs.busy = true
        check(buildCapabilityRows(busyInputs).allSatisfy { !$0.toggleEnabled }, "rows: busy disables every toggle")
        check(incident.allSatisfy { !$0.reasonText.contains("\u{2014}") }, "rows: no em dash in row text")

        check(splitCapabilityList(nil) == nil && splitCapabilityList(" , ") == nil, "rows: blank BROWX_CAPABILITIES is unset")
        check(SavedCapabilityLists(user: ["a"], project: ["b"]).winning?.scope == "project", "rows: project wins")
    }

    static func checkDesktopEntries() {
        check(validateDesktopEntries(["com.example.mail", "mail", "COM.EXAMPLE.MAIL", "com.kalebtec.browxai", "com.apple.Terminal"]) == [.valid, .notBundleId, .duplicate, .selfApp, .valid], "desktop: entry validation")
        check(desktopEntryVerdict("com.apple.Terminal") == .confirmEveryOpen(category: "terminal"), "desktop: terminal asks")
        check(desktopEntryVerdictText(desktopEntryVerdict("COM.GOOGLE.CHROME")) == "Browser: every session open asks you first.", "desktop: browser text")
        check(desktopEntryVerdictText(desktopEntryVerdict("com.apple.keychainaccess")) == "Password manager: every session open asks you first.", "desktop: category label")
        check(desktopEntryVerdictText(desktopEntryVerdict("company.thebrowser.Browser")) == "Browser: every session open asks you first.", "desktop: Arc is a browser")
        check(desktopEntryVerdictText(desktopEntryVerdict("com.example.mail")) == "Opens with no prompt.", "desktop: unlisted app opens")
        check(desktopEntryVerdict("com.kalebtec.browxai.desktop-helper") == .refuse && desktopEntryVerdictText(.refuse) == "Browxai cannot control itself.", "desktop: Browxai refused")
        check(desktopEntryVerdict("com.kalebtec.browxai.fixture-macos") == .refuse, "desktop: Browxai family refused")
        check(desktopEntryVerdict("com.kalebtec.fixture-macos") == .allow, "desktop: non-family fixture allowed")
        check(desktopEntryVerdict("com.apple.systempreferences") == .refuse, "desktop: built-in permaban refused")
    }

    static func checkCapabilityFileReads() {
        let fm = FileManager.default
        let base = NSTemporaryDirectory() + "browxai-capability-check-\(getpid())"
        try? fm.removeItem(atPath: base)
        try? fm.createDirectory(atPath: base, withIntermediateDirectories: true)
        defer { try? fm.removeItem(atPath: base) }
        guard let home = resolveRealPath(base) else {
            check(false, "capability io: temp home")
            return
        }
        func write(_ path: String, _ text: String) {
            try? fm.createDirectory(atPath: (path as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
            try? Data(text.utf8).write(to: URL(fileURLWithPath: path))
        }

        check(readDaemonSettings(home: home) == .absent, "capability io: no settings file")
        let settingsPath = daemonSettingsPath(home: home)
        check(settingsPath.hasSuffix("/Library/Application Support/Browxai/daemon-settings.json"), "capability io: settings path")
        write(settingsPath, #"{"version":1,"capabilities":["read","native-desktop"],"desktopApps":["com.example.mail"]}"#)
        check(readDaemonSettings(home: home) == .valid(DaemonSettings(capabilities: ["read", "native-desktop"], desktopApps: ["com.example.mail"], desktopApp: nil)), "capability io: valid settings file")
        write(settingsPath, #"{"version":1,"desktopApps":["com.kalebtec.browxai"]}"#)
        check(readDaemonSettings(home: home) == .invalid(.selfApp("com.kalebtec.browxai")), "capability io: invalid settings file")

        try? fm.removeItem(atPath: settingsPath)
        let elsewhere = home + "/elsewhere.json"
        write(elsewhere, #"{"version":1}"#)
        symlink(elsewhere, settingsPath)
        if case .unreadable(let why) = readDaemonSettings(home: home) {
            check(why.contains("link"), "capability io: symlink refused, got \(why)")
        } else {
            check(false, "capability io: symlink refused")
        }
        try? fm.removeItem(atPath: settingsPath)

        let workspace = capabilityWorkspacePath(environment: [:], home: home) ?? ""
        check(workspace == home + "/.browxai", "capability io: default workspace")
        check(capabilityWorkspacePath(environment: ["BROWX_WORKSPACE": "~/ws"], home: "/Users/a") == "/Users/a/ws", "capability io: tilde workspace")
        check(capabilityWorkspacePath(environment: ["BROWX_WORKSPACE": "rel/ws"], home: "/Users/a") == nil, "capability io: relative workspace not guessed")
        check(readSavedConfig(workspace: workspace, home: home) == .absent, "capability io: no config.json")
        write(workspace + "/config.json", #"{"user":{"capabilities":["read"]},"extra":1}"#)
        check(readSavedConfig(workspace: workspace, home: home) == .parsed(SavedCapabilityLists(user: ["read"], project: nil)), "capability io: config.json read")
        write(workspace + "/config.json", #"{"user":{"capabilities":"read"}}"#)
        check(readSavedConfig(workspace: workspace, home: home) == .malformed(.listNotStrings("user.capabilities")), "capability io: malformed config.json")
        chmod(workspace, 0o777)
        if case .unreadable(let why) = readSavedConfig(workspace: workspace, home: home) {
            check(why.contains("other users"), "capability io: world-writable folder refused, got \(why)")
        } else {
            check(false, "capability io: world-writable folder refused")
        }
        chmod(workspace, 0o700)
        let outside = NSTemporaryDirectory() + "browxai-capability-outside-\(getpid())"
        try? fm.createDirectory(atPath: outside, withIntermediateDirectories: true)
        defer { try? fm.removeItem(atPath: outside) }
        write(outside + "/config.json", "{}")
        if case .unreadable(let why) = readSavedConfig(workspace: outside, home: home) {
            check(why.contains("outside your home"), "capability io: workspace outside home refused, got \(why)")
        } else {
            check(false, "capability io: workspace outside home refused")
        }
    }
}
