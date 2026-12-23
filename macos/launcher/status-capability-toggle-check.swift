// Local self-check for what a capability switch really does
// (status-capability-toggle-model.swift, status-capability-toggle-io.swift), part
// of status-model-check.swift. Not compiled into Browxai.app and not run in CI.
// The writers are the real ones, against a throwaway home; the daemon restart,
// the live probe and owner authentication are fakes.

import Darwin
import Foundation

extension StatusModelCheck {
    static func checkCapabilityToggle() {
        checkToggleShadow()
        checkTogglePlans()
        checkToggleSwitchState()
        checkToggleCopy()
        checkToggleRuns()
    }

    static let toggleDefaults = ["read", "navigation", "action", "human"]

    // MARK: - Shadow detection

    static func checkToggleShadow() {
        let ws = paneHome + "/.browxai"
        let omits = #"{"user":{"capabilities":["read"]}}"#
        check(savedListShadow("eval", files: paneFiles(config: omits)) == .userListOmits(workspace: ws, expected: Data(omits.utf8)), "shadow: a user list that leaves the name out")
        check(savedListShadow("read", files: paneFiles(config: omits)) == .clear, "shadow: a user list that holds the name")
        check(savedListShadow("eval", files: paneFiles(config: #"{"user":{"headless":true}}"#)) == .clear, "shadow: no capabilities key narrows nothing")
        check(savedListShadow("eval", files: paneFiles(config: "{}")) == .clear, "shadow: no user section narrows nothing")
        check(savedListShadow("eval", files: paneFiles()) == .clear, "shadow: no config.json narrows nothing")
        check(savedListShadow("eval", files: paneFiles(workspace: nil)) == .clear, "shadow: a relative workspace is not guessed at")
        check(savedListShadow("eval", files: paneFiles(config: #"{"project":{"capabilities":["read"]}}"#)) == .blocked(.projectList), "shadow: a winning project list that leaves the name out")
        check(savedListShadow("eval", files: paneFiles(config: #"{"user":{"capabilities":["read"]},"project":{"capabilities":["read","eval"]}}"#)) == .clear, "shadow: a winning project list that holds the name")
        check(savedListShadow("eval", files: paneFiles(config: #"{"user":{"capabilities":"read"}}"#)) == .blocked(.malformed(.listNotStrings("user.capabilities"))), "shadow: malformed")
        check(savedListShadow("eval", files: paneFiles(config: "{")) == .blocked(.malformed(.invalidJSON)), "shadow: not JSON")
        check(savedListShadow("eval", files: paneFiles(config: omits, readonly: true)) == .blocked(.configReadonly), "shadow: readonly with a list that leaves the name out")
        check(savedListShadow("eval", files: paneFiles(config: #"{"user":{"headless":true}}"#, readonly: true)) == .clear, "shadow: readonly with no list blocks nothing")
        check(savedListShadow("read", files: paneFiles(config: omits, readonly: true)) == .clear, "shadow: readonly with a list that holds the name blocks nothing")
        var link = paneFiles()
        link.config = .unreadable("The file is a link or not a plain file, so it was left alone.")
        check(savedListShadow("eval", files: link) == .blocked(.unreadable("The file is a link or not a plain file, so it was left alone.")), "shadow: a symlinked config.json")
        check(capabilityTurnOnBlock("eval", files: paneFiles(config: omits)) == nil && capabilityTurnOnBlock("eval", files: link) != nil, "shadow: only a block blocks")

        check(CapabilityTurnOnBlock.projectList.code == "saved-list-project" && CapabilityTurnOnBlock.configReadonly.code == "config-readonly"
            && CapabilityTurnOnBlock.malformed(.invalidJSON).code == "config-malformed" && CapabilityTurnOnBlock.unreadable("x").code == "config-unreadable", "shadow: block codes")
    }

    // MARK: - The ON and OFF plans

    static func checkTogglePlans() {
        let ws = paneHome + "/.browxai"
        let settings = #"{"version":1,"capabilities":["read","navigation","action","human","native-desktop"]}"#
        let stale = #"{"user":{"capabilities":["read","navigation","action","human"]}}"#

        // Stale list, the ceiling holds the name: step (i) only.
        guard let shadowed = prepared(prepareCapabilityChange(.toggle("native-desktop", on: true), files: paneFiles(settings: settings, config: stale), home: paneHome)) else {
            check(false, "plan: shadowed ON prepared")
            return
        }
        check(shadowed.write == .turnOn(
            "native-desktop", savedList: .addName(workspace: ws, configReadonly: false, expected: Data(stale.utf8)),
            settings: nil, expected: Data(settings.utf8)), "plan: shadowed ON adds the name to the saved list and leaves the settings file alone")
        check(shadowed.confirmation.title == "Turn on native-desktop?" && shadowed.confirmation.confirmLabel == "Turn on and restart" && shadowed.warns && shadowed.restartsDaemon, "plan: shadowed ON sheet")
        check(shadowed.confirmation.paragraphs == [
            capabilityWarningText["native-desktop"] ?? "?",
            capabilityTierCopy(.highReach) ?? "?",
            "Browxai adds native-desktop to your saved list in ~/.browxai/config.json, with a backup. Nothing else in that file changes.",
            "Browxai restarts the Browxai service so it applies the change now. Open sessions will close.",
        ], "plan: shadowed ON sheet names the saved list in place of the settings file, got \(shadowed.confirmation.paragraphs)")
        check(!evaluateCapabilityWriteGate(shadowed.write).needsOwnerAuthentication, "plan: a high-reach name needs no authentication")

        // Not in the ceiling and left out of the list: both steps.
        guard let both = prepared(prepareCapabilityChange(.toggle("eval", on: true), files: paneFiles(settings: settings, config: stale), home: paneHome)) else {
            check(false, "plan: two-step ON prepared")
            return
        }
        check(both.write == .turnOn(
            "eval", savedList: .addName(workspace: ws, configReadonly: false, expected: Data(stale.utf8)),
            settings: DaemonSettings(capabilities: ["read", "navigation", "action", "human", "eval", "native-desktop"], desktopApps: nil, desktopApp: nil),
            expected: Data(settings.utf8)), "plan: two-step ON")
        check(both.confirmation.paragraphs.last == "Browxai also adds eval to your saved list in ~/.browxai/config.json, with a backup. Nothing else in that file changes.", "plan: the sheet adds the saved list line")
        check(both.confirmation.paragraphs.contains(daemonSettingsSaveSentence(restartsDaemon: true, openSessions: nil)), "plan: and keeps the settings file line")

        // No list, no file: step (i) writes nothing and creates nothing.
        let noKey = #"{"user":{"headless":true}}"#
        let plain = prepared(prepareCapabilityChange(.toggle("eval", on: true), files: paneFiles(settings: settings, config: noKey), home: paneHome))
        check(plain?.write == .turnOn(
            "eval", savedList: .keep(workspace: ws, shown: .bytes(Data(noKey.utf8))),
            settings: DaemonSettings(capabilities: ["read", "navigation", "action", "human", "eval", "native-desktop"], desktopApps: nil, desktopApp: nil),
            expected: Data(settings.utf8)), "plan: no capabilities key, step (i) only checks the file")
        check(plain?.confirmation.paragraphs.contains { $0.contains("saved list") } == false, "plan: and the sheet says nothing about a saved list")
        check(prepared(prepareCapabilityChange(.toggle("eval", on: true), files: paneFiles(settings: settings), home: paneHome))?.write == .turnOn(
            "eval", savedList: .keep(workspace: ws, shown: .absent),
            settings: DaemonSettings(capabilities: ["read", "navigation", "action", "human", "eval", "native-desktop"], desktopApps: nil, desktopApp: nil),
            expected: Data(settings.utf8)), "plan: no config.json, step (i) checks it is still absent")
        check(refusal(prepareCapabilityChange(.toggle("native-desktop", on: true), files: paneFiles(settings: settings, config: noKey), home: paneHome)) == "native-desktop is already on in the ceiling. Nothing was changed.", "plan: on in both files is already on")

        // Refused before either write.
        func refused(_ name: String, _ files: CapabilityPaneFiles) -> String? {
            refusal(prepareCapabilityChange(.toggle(name, on: true), files: files, home: paneHome))
        }
        check(refused("eval", paneFiles(settings: settings, config: stale, readonly: true)) == "eval stays off. Browxai cannot turn it on here: user.capabilities in ~/.browxai/config.json leaves it out, and BROWX_CONFIG_READONLY is set. Nothing was changed.", "plan: readonly refuses")
        check(refused("native-desktop", paneFiles(settings: settings, config: #"{"project":{"capabilities":["read"]}}"#)) == "native-desktop stays off. Browxai cannot turn it on here: project.capabilities in ~/.browxai/config.json leaves it out, and Browxai does not edit the project list. Nothing was changed.", "plan: project scope refuses")
        check(refused("eval", paneFiles(settings: settings, config: #"{"user":{"capabilities":"read"}}"#)) == "eval stays off. Browxai cannot turn it on here: ~/.browxai/config.json cannot be read, and the service will not start until it is fixed. Nothing was changed.", "plan: malformed refuses")
        var link = paneFiles(settings: settings)
        link.config = .unreadable("The file is a link or not a plain file, so it was left alone.")
        check(refused("eval", link) == "eval stays off. Browxai cannot turn it on here: it cannot check ~/.browxai/config.json. The file is a link or not a plain file, so it was left alone. Nothing was changed.", "plan: a symlinked config.json refuses")
        check(refused("eval", paneFiles(settings: settings, config: #"{"user":{"capabilities":["read"]},"user":{"capabilities":["read"]}}"#)) == "eval stays off. Browxai could not add it to user.capabilities in ~/.browxai/config.json: user appears twice in the saved config. Edit it by hand. Nothing was changed.", "plan: a file the splice writer refuses is refused up front")
        check(refused("eval", paneFiles(settings: settings, config: #"{"user":{"capabilities":["read","eval"]}}"#, readonly: true)) == nil, "plan: readonly does not block a name the list holds")

        // OFF: the settings file alone, with no authentication, even with a list.
        guard let off = prepared(prepareCapabilityChange(.toggle("native-desktop", on: false), files: paneFiles(settings: settings, config: #"{"user":{"capabilities":["read","native-desktop"]}}"#), home: paneHome)) else {
            check(false, "plan: OFF prepared")
            return
        }
        check(off.write == .settingsFile(DaemonSettings(capabilities: toggleDefaults, desktopApps: nil, desktopApp: nil), expected: Data(settings.utf8)), "plan: OFF writes only the settings file")
        check(off.target == CapabilitySwitchTarget(name: "native-desktop", on: false, configLabel: "~/.browxai/config.json") && !evaluateCapabilityWriteGate(off.write).needsOwnerAuthentication, "plan: OFF carries its target and needs no authentication")
        check(prepared(prepareCapabilityChange(.toggle("native-desktop", on: false), files: paneFiles(settings: settings, config: #"{"project":{"capabilities":["read"]}}"#, readonly: true), home: paneHome)) != nil, "plan: OFF is never blocked by config.json")

        // A human-gate capability the saved list keeps off: one authentication.
        let gate = #"{"version":1,"capabilities":["read","self-approval"]}"#
        guard let gateOn = prepared(prepareCapabilityChange(.toggle("self-approval", on: true), files: paneFiles(settings: gate, config: #"{"user":{"capabilities":["read"]}}"#), home: paneHome)) else {
            check(false, "plan: human-gate shadowed ON prepared")
            return
        }
        check(evaluateCapabilityWriteGate(gateOn.write).ownerCapabilityNames == ["self-approval"], "plan: the saved list step on a human-gate name needs authentication")
        check(gateOn.confirmation.paragraphs.last == ownerAuthenticationSheetParagraph(["self-approval"]), "plan: the sheet names the authentication last")
        guard let gateBoth = prepared(prepareCapabilityChange(.toggle("human-gate-override", on: true), files: paneFiles(settings: gate, config: #"{"user":{"capabilities":["read"]}}"#), home: paneHome)) else {
            check(false, "plan: human-gate two-step ON prepared")
            return
        }
        check(evaluateCapabilityWriteGate(gateBoth.write).ownerCapabilityNames == ["human-gate-override"], "plan: both steps on a human-gate name ask once for it")

        // The write order, on the real writers: step (i) refusing stops step (ii).
        let fm = FileManager.default
        guard let home = toggleHome("plan-order") else { return }
        defer { try? fm.removeItem(atPath: home) }
        let settingsBytes = Data(settings.utf8)
        writeFile(daemonSettingsPath(home: home), settingsBytes)
        writeFile(home + "/.browxai/config.json", Data(stale.utf8))
        let order = CapabilityPaneWrite.turnOn(
            "eval", savedList: .addName(workspace: home + "/.browxai", configReadonly: false, expected: Data("{}".utf8)),
            settings: DaemonSettings(capabilities: toggleDefaults + ["eval"], desktopApps: nil, desktopApp: nil), expected: settingsBytes)
        let steps = performCapabilityWriteSteps(order, home: home)
        check(steps.savedList == .refused("Your saved config changed while it was being edited. Nothing was changed. Reload and try again.") && steps.settings == nil, "plan: step (ii) does not run after step (i) refuses, got \(steps)")
        check(fm.contents(atPath: daemonSettingsPath(home: home)) == settingsBytes, "plan: the settings file is untouched")
    }

    // MARK: - Switch state

    static func checkToggleSwitchState() {
        let settings = #"{"version":1,"capabilities":["read","navigation","action","human","native-desktop","eval"]}"#
        let files = paneFiles(settings: settings, config: #"{"user":{"capabilities":["read","navigation","action","human","eval"]}}"#, live: .known(["read", "navigation", "action", "human", "eval"]))
        let rows = allRows(buildCapabilityPane(files, busy: false, home: paneHome))
        let nd = rows.first { $0.name == "native-desktop" }
        check(nd?.toggle == CapabilityPaneToggle(isOn: false, action: .capabilitySetting(.toggle("native-desktop", on: true)), enabled: true), "switch: in the ceiling, left out of the saved list, shows off and turns on")
        check(nd?.state == .warning, "switch: with the orange dot")
        check(rows.first { $0.name == "eval" }?.toggle?.isOn == true && rows.first { $0.name == "eval" }?.toggle?.action == .capabilitySetting(.toggle("eval", on: false)), "switch: on in both shows on")
        check(rows.first { $0.name == "clipboard" }?.toggle?.isOn == false && rows.first { $0.name == "clipboard" }?.toggle?.enabled == true, "switch: off in the ceiling shows off")
        let onAndWarning = rows.filter { $0.toggle?.isOn == true && $0.state == .warning && $0.detail.hasPrefix("Off:") }
        check(onAndWarning.isEmpty, "switch: never on next to an Off reason")

        let ro = allRows(buildCapabilityPane(paneFiles(settings: settings, config: #"{"user":{"capabilities":["read"]}}"#, readonly: true), busy: false, home: paneHome))
        check(ro.first { $0.name == "native-desktop" }.map { $0.toggle?.isOn == false && $0.toggle?.enabled == false && $0.detail.hasSuffix("Browxai cannot turn it on here: user.capabilities in ~/.browxai/config.json leaves it out, and BROWX_CONFIG_READONLY is set.") } == true, "switch: readonly disables it and says why")
        check(ro.first { $0.name == "read" }?.toggle.map { $0.isOn && $0.enabled } == true, "switch: readonly leaves an on switch able to turn off")
        let mal = allRows(buildCapabilityPane(paneFiles(settings: settings, config: "{"), busy: false, home: paneHome))
        check(mal.filter { $0.toggle?.isOn == false }.allSatisfy { $0.toggle?.enabled == false && $0.detail.contains("cannot be read") }, "switch: a malformed config.json disables every off switch")

        // The result card and its repair control.
        let report = CapabilityChangeReport(line: "Saved, but native-desktop is still off: x.", warns: true, repair: "native-desktop")
        let card = buildCapabilityPane(files, busy: false, report: report, home: paneHome).result
        check(card == CapabilityPaneResult(state: .warning, line: "Saved, but native-desktop is still off: x.", button: CompanionButton(title: "Turn on", action: .capabilitySetting(.toggle("native-desktop", on: true)), enabled: true)), "switch: the orange line offers Turn on, got \(String(describing: card))")
        check(buildCapabilityPane(files, busy: true, report: report, home: paneHome).result?.button == nil, "switch: no repair while busy")
        check(buildCapabilityPane(paneFiles(settings: settings, config: #"{"project":{"capabilities":["read"]}}"#), busy: false, report: report, home: paneHome).result?.button == nil, "switch: no repair the pane cannot run")
        check(buildCapabilityPane(files, busy: false, report: CapabilityChangeReport(line: "Saved. eval is on.", warns: false), home: paneHome).result == CapabilityPaneResult(state: .ok, line: "Saved. eval is on.", button: nil), "switch: a plain result card")
        check(buildCapabilityPane(files, busy: false, home: paneHome).result == nil, "switch: no card before a change")
        check(buildCapabilityPane(files, busy: false, home: paneHome).saved.button?.title == "Remove saved list", "switch: Remove saved list stays a separate action")
    }

    // MARK: - Golden copy

    static func checkToggleCopy() {
        let target = CapabilitySwitchTarget(name: "eval", on: true, configLabel: "~/.browxai/config.json")
        let offTarget = CapabilitySwitchTarget(name: "eval", on: false, configLabel: "~/.browxai/config.json")
        let changed = "Your saved config changed while it was being edited. Nothing was changed. Reload and try again."
        let settingsChanged = "The Browxai settings file changed while it was being edited. Nothing was changed. Reload and try again."
        check(capabilitySwitchWriteFailure(target, steps: CapabilityWriteSteps(savedList: .refused(changed), settings: nil)) == CapabilityChangeReport(
            line: "eval stays off. Browxai could not add it to user.capabilities in ~/.browxai/config.json: Your saved config changed while it was being edited. Nothing was changed. Reload and try again.", warns: true), "copy: step (i) refused")
        check(capabilitySwitchWriteFailure(target, steps: CapabilityWriteSteps(savedList: .written(hadBackup: true), settings: .refused(settingsChanged))) == CapabilityChangeReport(
            line: "eval stays off. Browxai added it to user.capabilities in ~/.browxai/config.json, but did not update the Browxai settings file. The Browxai settings file changed while it was being edited. Reload and try again. The service was not restarted, and the capabilities it runs are unchanged.", warns: true), "copy: step (ii) refused after step (i)")
        check(capabilitySwitchWriteFailure(target, steps: CapabilityWriteSteps(savedList: nil, settings: .refused(settingsChanged))) == CapabilityChangeReport(
            line: "eval stays off. The Browxai settings file changed while it was being edited. Nothing was changed. Reload and try again.", warns: true), "copy: step (ii) refused alone")
        check(capabilitySwitchWriteFailure(offTarget, steps: CapabilityWriteSteps(savedList: nil, settings: .refused(settingsChanged)))?.line.hasPrefix("eval stays on. ") == true, "copy: OFF refused")
        check(capabilitySwitchWriteFailure(target, steps: CapabilityWriteSteps(savedList: .written(hadBackup: true), settings: .written(hadBackup: true))) == nil, "copy: no failure line when both land")
        check(savedListChangedMessage(configLabel: "~/.browxai/config.json") == "~/.browxai/config.json changed since the pane showed it. Nothing was changed. Reload and try again.", "copy: config changed since shown")
        check(capabilitySwitchWriteFailure(target, steps: CapabilityWriteSteps(savedList: .refused(savedListChangedMessage(configLabel: "~/.browxai/config.json")), settings: nil, savedListCheckFailed: true)) == CapabilityChangeReport(
            line: "eval stays off. ~/.browxai/config.json changed since the pane showed it. Nothing was changed. Reload and try again.", warns: true), "copy: config.json changed when step (i) had nothing to write")

        let settings = #"{"version":1,"capabilities":["read","navigation","action","human","eval"]}"#
        let after = paneFiles(settings: settings, config: #"{"user":{"capabilities":["read","navigation","action","human","eval"]}}"#)
        func result(_ t: CapabilitySwitchTarget, _ live: LiveCapabilities, _ files: CapabilityPaneFiles = after) -> CapabilityChangeReport {
            capabilitySwitchResult(t, live: live, files: files, home: paneHome)
        }
        check(result(target, .known(["read", "eval"])) == CapabilityChangeReport(line: "Saved. eval is on.", warns: false), "copy: ON confirmed by the live set")
        check(result(target, .known(["read"])) == CapabilityChangeReport(line: "Saved, but eval is still off: the service does not report it after the restart.", warns: true, repair: "eval"), "copy: ON missing from the live set")
        check(result(target, .known(["read"]), paneFiles(settings: settings, config: #"{"user":{"capabilities":["read"]}}"#)).line == "Saved, but eval is still off: your saved config (~/.browxai/config.json, user.capabilities) leaves it out.", "copy: ON still narrowed by the user list")
        check(result(target, .known(["read"]), paneFiles(settings: settings, config: #"{"project":{"capabilities":["read"]}}"#)).line == "Saved, but eval is still off: your saved config (~/.browxai/config.json, project.capabilities) leaves it out.", "copy: ON narrowed by the project list")
        check(result(target, .known(["read"]), paneFiles(settings: #"{"version":1,"capabilities":["read"]}"#)).line == "Saved, but eval is still off: the Browxai settings file does not turn it on.", "copy: ON left out of the settings file")
        check(result(target, .known(["read"]), paneFiles()).line == "Saved, but eval is still off: it is off by default.", "copy: ON with no settings file")
        check(result(target, .known(["read"]), paneFiles(inherited: ["read"])).line == "Saved, but eval is still off: BROWX_CAPABILITIES in the launch environment leaves it out.", "copy: ON left out of the environment")
        check(result(target, .known(["read"]), paneFiles(settings: "{")).line == "Saved, but eval is still off: the Browxai settings file cannot be used, so the service starts with the default set.", "copy: ON with an unusable settings file")
        check(result(target, .unknown) == CapabilityChangeReport(line: "Saved, but Browxai could not ask the service whether eval is on.", warns: true), "copy: ON unknown")
        check(result(target, .stopped) == CapabilityChangeReport(line: "Saved, but the service is not running after the restart.", warns: true), "copy: ON stopped")
        check(result(offTarget, .known(["read"])) == CapabilityChangeReport(line: "Saved. eval is off.", warns: false), "copy: OFF confirmed by the live set")
        check(result(offTarget, .known(["read", "eval"])) == CapabilityChangeReport(line: "Saved, but eval is still on: the service still reports it after the restart.", warns: true), "copy: OFF still in the live set")
        check(result(offTarget, .unknown).line == "Saved, but Browxai could not ask the service whether eval is off.", "copy: OFF unknown")

        let lines = [
            CapabilityTurnOnBlock.projectList, .configReadonly, .malformed(.invalidJSON), .unreadable("The file could not be opened."),
        ].map { $0.sentence(configLabel: "~/.browxai/config.json") }
            + [savedListStepParagraph("eval", configLabel: "~/.browxai/config.json", alsoSettings: true), savedListStepParagraph("eval", configLabel: "~/.browxai/config.json", alsoSettings: false)]
            + [result(target, .known(["read"])).line, result(offTarget, .known(["read", "eval"])).line]
        for line in lines {
            check(!line.contains("\u{2014}") && !line.contains("rather than") && !line.contains("not just") && !line.contains("instead of"), "copy: rules hold for \(line)")
        }
    }

    // MARK: - End to end against a temp home

    static func toggleHome(_ label: String) -> String? {
        let fm = FileManager.default
        guard let home = makeTempHome("toggle-" + label) else {
            check(false, "toggle: temp home \(label)")
            return nil
        }
        try? fm.createDirectory(atPath: home + "/Library/Application Support/Browxai", withIntermediateDirectories: true)
        try? fm.createDirectory(atPath: home + "/.browxai", withIntermediateDirectories: true)
        for dir in [home, home + "/Library", home + "/Library/Application Support", home + "/Library/Application Support/Browxai", home + "/.browxai"] {
            chmod(dir, 0o700)
        }
        return home
    }

    static func writeFile(_ path: String, _ data: Data) {
        try? data.write(to: URL(fileURLWithPath: path))
        chmod(path, 0o600)
    }

    /// A fake daemon: the restart is counted, and the live set is whatever the
    /// launcher would hand it from the files now (saved list AND ceiling), unless
    /// a test scripts another answer.
    final class FakeDaemon {
        let home: String
        var restarts = 0
        var restartLine = "Service restarted"
        var scripted: LiveCapabilities?
        var probes = 0

        init(home: String) { self.home = home }

        func files(_ live: LiveCapabilities) -> CapabilityPaneFiles {
            readCapabilityPaneFiles(environment: [:], home: home, live: live)
        }

        func live() -> LiveCapabilities {
            probes += 1
            if let s = scripted { return s }
            let rows = buildCapabilityRows(capabilityRowInputs(files(.stopped), busy: false, configLabel: "config.json"))
            return .known(Set(rows.filter { $0.expected }.map { $0.name }))
        }

        func run(_ prepared: PreparedCapabilityChange) -> CapabilityChangeReport {
            runConfirmedCapabilityChange(
                prepared, home: home,
                restart: { self.restarts += 1; return self.restartLine },
                probeLive: { self.live() },
                reread: { self.files($0) })
        }
    }

    static func checkToggleRuns() {
        let fm = FileManager.default
        guard let home = toggleHome("runs") else { return }
        defer { try? fm.removeItem(atPath: home) }
        let settingsPath = daemonSettingsPath(home: home)
        let configPath = home + "/.browxai/config.json"
        let label = abbreviateHomePath(configPath, homeDirectory: home)
        let daemon = FakeDaemon(home: home)
        let running = LiveCapabilities.known(Set(toggleDefaults))
        func readFiles() -> CapabilityPaneFiles { readCapabilityPaneFiles(environment: [:], home: home, live: running) }
        func toggle(_ name: String, _ on: Bool) -> PreparedCapabilityChange? {
            prepared(prepareCapabilityChange(.toggle(name, on: on), files: readFiles(), home: home))
        }
        func backups(_ dir: String) -> [String] {
            ((try? fm.contentsOfDirectory(atPath: dir)) ?? []).filter { $0.contains(".browxai-bak-") }
        }
        func settingsCaps() -> [String]? {
            if case .valid(let s) = readDaemonSettings(home: home) { return s.capabilities }
            return nil
        }

        // 1. ON from a stale list: eval ends in both files, and every other byte of
        //    config.json is as it was.
        let head = "{\n  \"user\": {\n    \"headless\": true,\n    \"capabilities\": "
        let tail = ",\n    \"testAttributes\": [\"data-qa\"]\n  },\n  \"x-unknown\": {\"keep\": [1, 2.50, \"\\u00e9\"]}\n}\n"
        let staleConfig = Data((head + "[\n      \"read\", \"navigation\", \"action\", \"human\"\n    ]" + tail).utf8)
        writeFile(settingsPath, Data(#"{"version":1,"capabilities":["read","navigation","action","human"]}"#.utf8))
        writeFile(configPath, staleConfig)
        guard let staleOn = toggle("eval", true) else {
            check(false, "run: stale ON prepared")
            return
        }
        check(staleOn.restartsDaemon, "run: a running daemon restarts")
        let r1 = daemon.run(staleOn)
        check(r1 == CapabilityChangeReport(line: "Saved. eval is on.", warns: false), "run: stale ON ends with eval on, got \(r1)")
        check(String(decoding: fm.contents(atPath: configPath) ?? Data(), as: UTF8.self) == head + "[\"read\", \"navigation\", \"action\", \"human\", \"eval\"]" + tail, "run: config.json gains exactly eval, every other byte kept")
        check(settingsCaps() == toggleDefaults + ["eval"], "run: the settings file holds eval")
        check(daemon.restarts == 1 && daemon.probes == 1, "run: one restart, one live probe")
        check(backups(home + "/.browxai").count == 1, "run: one backup of config.json")

        // 2. OFF then ON: OFF writes only the settings file, the saved list keeps eval.
        let configAfterOn = fm.contents(atPath: configPath)
        guard let off = toggle("eval", false) else {
            check(false, "run: OFF prepared")
            return
        }
        check(daemon.run(off) == CapabilityChangeReport(line: "Saved. eval is off.", warns: false), "run: OFF follows the live set")
        check(fm.contents(atPath: configPath) == configAfterOn && settingsCaps() == toggleDefaults, "run: OFF leaves config.json alone")
        guard let onAgain = toggle("eval", true) else {
            check(false, "run: ON again prepared")
            return
        }
        if case .turnOn(_, let step, let settings, _) = onAgain.write {
            check(!step.writes && settings != nil, "run: ON again needs only the settings file")
        } else {
            check(false, "run: ON again is a turnOn write")
        }
        check(daemon.run(onAgain).line == "Saved. eval is on." && fm.contents(atPath: configPath) == configAfterOn, "run: ON again writes only the settings file")

        // 3. A capability in the ceiling and shadowed: the switch is off, ON runs step (i) only.
        writeFile(configPath, Data(#"{"user":{"capabilities":["read","navigation","action","human"]}}"#.utf8))
        check(allRows(buildCapabilityPane(readFiles(), busy: false, home: home)).first { $0.name == "eval" }?.toggle?.isOn == false, "run: shadowed eval shows its switch off")
        let settingsBefore = fm.contents(atPath: settingsPath)
        guard let shadowOn = toggle("eval", true) else {
            check(false, "run: shadowed ON prepared")
            return
        }
        check(daemon.run(shadowOn).line == "Saved. eval is on.", "run: shadowed ON is on")
        check(fm.contents(atPath: settingsPath) == settingsBefore, "run: the settings file is unchanged when it held eval")
        check(String(decoding: fm.contents(atPath: configPath) ?? Data(), as: UTF8.self) == #"{"user":{"capabilities":["read", "navigation", "action", "human", "eval"]}}"#, "run: the saved list gains eval")

        // 4. No user.capabilities key: nothing written to config.json, no list created.
        let noKey = Data("{\n  \"user\": { \"headless\": true }\n}\n".utf8)
        writeFile(configPath, noKey)
        let bakBefore = backups(home + "/.browxai")
        guard let noKeyOn = toggle("clipboard", true) else {
            check(false, "run: no-key ON prepared")
            return
        }
        check(daemon.run(noKeyOn).line == "Saved. clipboard is on.", "run: no-key ON is on")
        check(fm.contents(atPath: configPath) == noKey && backups(home + "/.browxai") == bakBefore, "run: no-key ON never touches config.json")
        check(settingsCaps()?.contains("clipboard") == true, "run: and the settings file holds clipboard")

        // 5. No config.json at all: it stays absent.
        try? fm.removeItem(atPath: configPath)
        guard let absentOn = toggle("stealth", true) else {
            check(false, "run: absent ON prepared")
            return
        }
        check(daemon.run(absentOn).line == "Saved. stealth is on.", "run: absent ON is on")
        check(!fm.fileExists(atPath: configPath), "run: config.json is never created")

        // 6. BROWX_CONFIG_READONLY: refused, nothing written.
        let narrow = Data(#"{"user":{"capabilities":["read"]}}"#.utf8)
        writeFile(configPath, narrow)
        let settingsSnap = fm.contents(atPath: settingsPath)
        let roFiles = readCapabilityPaneFiles(environment: ["BROWX_CONFIG_READONLY": "1"], home: home, live: running)
        check(refusal(prepareCapabilityChange(.toggle("canvas", on: true), files: roFiles, home: home))?.contains("BROWX_CONFIG_READONLY is set. Nothing was changed.") == true, "run: readonly refused")
        let roForced = performCapabilityWriteSteps(.turnOn(
            "canvas", savedList: .addName(workspace: home + "/.browxai", configReadonly: true, expected: narrow),
            settings: DaemonSettings(capabilities: ["read", "canvas"], desktopApps: nil, desktopApp: nil), expected: settingsSnap), home: home)
        check(roForced.savedList == .refused(CapabilityRepairRefusal.configReadonly.message) && roForced.settings == nil, "run: a readonly write built by hand stops at step (i)")
        check(fm.contents(atPath: configPath) == narrow && fm.contents(atPath: settingsPath) == settingsSnap, "run: readonly wrote nothing")

        // 7. Project scope: refused, nothing written.
        let project = Data(#"{"user":{"capabilities":["read","canvas"]},"project":{"capabilities":["read"]}}"#.utf8)
        writeFile(configPath, project)
        check(refusal(prepareCapabilityChange(.toggle("canvas", on: true), files: readFiles(), home: home)) == "canvas stays off. Browxai cannot turn it on here: project.capabilities in \(label) leaves it out, and Browxai does not edit the project list. Nothing was changed.", "run: project scope refused")
        check(fm.contents(atPath: configPath) == project && fm.contents(atPath: settingsPath) == settingsSnap, "run: project scope wrote nothing")

        // 8. Step (ii) fails after step (i): the effective set is unchanged, and the line says so.
        writeFile(configPath, narrow)
        let restartsBefore = daemon.restarts
        guard let twoStep = toggle("canvas", true) else {
            check(false, "run: two-step ON prepared")
            return
        }
        let otherSettings = Data(#"{"version":1,"capabilities":["read","navigation"]}"#.utf8)
        writeFile(settingsPath, otherSettings)
        let r8 = daemon.run(twoStep)
        check(r8 == CapabilityChangeReport(
            line: "canvas stays off. Browxai added it to user.capabilities in \(label), but did not update the Browxai settings file. The Browxai settings file changed while it was being edited. Reload and try again. The service was not restarted, and the capabilities it runs are unchanged.",
            warns: true), "run: step (ii) failure named, got \(r8.line)")
        check(!r8.line.hasPrefix("Saved") && daemon.restarts == restartsBefore, "run: no Saved, no restart")
        check(String(decoding: fm.contents(atPath: configPath) ?? Data(), as: UTF8.self) == #"{"user":{"capabilities":["read", "canvas"]}}"# && fm.contents(atPath: settingsPath) == otherSettings, "run: step (i) landed, the other writer's settings file kept")
        check(buildCapabilityRows(capabilityRowInputs(daemon.files(.stopped), busy: false, configLabel: "x")).first { $0.name == "canvas" }?.expected == false, "run: canvas stays off in the effective set")

        // 9. Step (i) fails: nothing is written at all.
        writeFile(settingsPath, Data(#"{"version":1,"capabilities":["read","navigation","action","human"]}"#.utf8))
        writeFile(configPath, narrow)
        guard let failFirst = toggle("canvas", true) else {
            check(false, "run: step (i) failure prepared")
            return
        }
        let underneath = Data(#"{"user":{"capabilities":["read","navigation"]}}"#.utf8)
        writeFile(configPath, underneath)
        let s9 = fm.contents(atPath: settingsPath)
        let r9 = daemon.run(failFirst)
        check(r9.line == "canvas stays off. Browxai could not add it to user.capabilities in \(label): Your saved config changed while it was being edited. Nothing was changed. Reload and try again." && r9.warns, "run: step (i) failure named, got \(r9.line)")
        check(fm.contents(atPath: configPath) == underneath && fm.contents(atPath: settingsPath) == s9 && daemon.restarts == restartsBefore, "run: step (i) failure writes nothing and restarts nothing")

        // 9b. A list added since the pane showed none: refused, nothing written.
        try? fm.removeItem(atPath: configPath)
        guard let appeared = toggle("canvas", true) else {
            check(false, "run: appeared prepared")
            return
        }
        writeFile(configPath, narrow)
        let r9b = daemon.run(appeared)
        check(r9b == CapabilityChangeReport(line: "canvas stays off. \(label) changed since the pane showed it. Nothing was changed. Reload and try again.", warns: true), "run: a config.json that appeared is refused, got \(r9b.line)")
        check(fm.contents(atPath: settingsPath) == s9 && fm.contents(atPath: configPath) == narrow, "run: and nothing was written")

        // 9c. A config.json replaced by a symlink after the pane read it.
        writeFile(configPath, narrow)
        guard let linkOn = toggle("canvas", true) else {
            check(false, "run: link prepared")
            return
        }
        let realConfig = home + "/.browxai/real-config.json"
        writeFile(realConfig, narrow)
        try? fm.removeItem(atPath: configPath)
        try? fm.createSymbolicLink(atPath: configPath, withDestinationPath: realConfig)
        let r9c = daemon.run(linkOn)
        check(r9c.line.hasPrefix("canvas stays off. Browxai could not add it to user.capabilities in \(label): ") && r9c.line.hasSuffix("Nothing was changed."), "run: a symlink is refused at step (i), got \(r9c.line)")
        check(fm.contents(atPath: realConfig) == narrow && fm.contents(atPath: settingsPath) == s9, "run: and nothing was written")
        try? fm.removeItem(atPath: configPath)
        try? fm.removeItem(atPath: realConfig)
        check(refusal(prepareCapabilityChange(.toggle("canvas", on: true), files: { () -> CapabilityPaneFiles in
            try? fm.createSymbolicLink(atPath: configPath, withDestinationPath: "/dev/null")
            defer { try? fm.removeItem(atPath: configPath) }
            return readFiles()
        }(), home: home))?.contains("it cannot check \(label). The file is a link or not a plain file, so it was left alone. Nothing was changed.") == true, "run: a symlink shown in the pane is refused up front")

        // 10. Authentication cancelled: nothing written.
        writeFile(settingsPath, Data(#"{"version":1,"capabilities":["read","self-approval"]}"#.utf8))
        writeFile(configPath, narrow)
        let s10 = fm.contents(atPath: settingsPath)
        guard let gateOn = toggle("self-approval", true) else {
            check(false, "run: human-gate ON prepared")
            return
        }
        for result in [OwnerAuthenticationResult.cancelled, .failed, .unavailable] {
            var report: CapabilityChangeReport?
            var outcome: CapabilityChangeGateOutcome?
            let auth = FakeOwnerAuthenticator(result)
            runCapabilityChangeGate(gateOn, confirm: { _ in true }, authenticator: auth) { o in
                outcome = o
                if case .proceed = o { report = daemon.run(gateOn) }
            }
            check(report == nil && outcome == .refused(ownerAuthenticationRefusal(result, names: ["self-approval"]) ?? "?") && auth.reasons.count == 1, "run: \(result) authentication runs no step")
            check(fm.contents(atPath: configPath) == narrow && fm.contents(atPath: settingsPath) == s10, "run: \(result) leaves both files byte for byte")
        }
        var authed: CapabilityChangeReport?
        let ok = FakeOwnerAuthenticator(.authenticated)
        runCapabilityChangeGate(gateOn, confirm: { _ in true }, authenticator: ok) { o in
            if case .proceed = o { authed = daemon.run(gateOn) }
        }
        check(ok.reasons == ["turn on self-approval in its settings file"] && authed?.line == "Saved. self-approval is on.", "run: one authentication, then self-approval is on")

        // 11. The line follows the live set: missing after the restart is orange.
        writeFile(settingsPath, Data(#"{"version":1,"capabilities":["read","navigation","action","human"]}"#.utf8))
        writeFile(configPath, Data(#"{"user":{"capabilities":["read"]}}"#.utf8))
        guard let liveOn = toggle("diagnostics", true) else {
            check(false, "run: live ON prepared")
            return
        }
        daemon.scripted = .known(Set(toggleDefaults))
        let r11 = daemon.run(liveOn)
        check(r11 == CapabilityChangeReport(line: "Saved, but diagnostics is still off: the service does not report it after the restart.", warns: true, repair: "diagnostics"), "run: missing from the live set is orange, got \(r11)")
        check(!r11.line.hasPrefix("Saved. "), "run: never a plain Saved. when the live set lacks it")
        daemon.scripted = .unknown
        writeFile(configPath, Data(#"{"user":{"capabilities":["read"]}}"#.utf8))
        if let unknownOn = toggle("replay", true) {
            check(daemon.run(unknownOn).line == "Saved, but Browxai could not ask the service whether replay is on.", "run: an unknown live set is orange")
        } else {
            check(false, "run: unknown ON prepared")
        }
        daemon.scripted = nil
        daemon.restartLine = "Restart failed (stop timed out)"
        writeFile(configPath, Data(#"{"user":{"capabilities":["read"]}}"#.utf8))
        if let failRestart = toggle("device-emulation", true) {
            let probes = daemon.probes
            let r = daemon.run(failRestart)
            check(r == CapabilityChangeReport(line: "Saved. Restart failed (stop timed out). The change stays saved. The Browxai service applies it the next time it starts.", warns: true) && daemon.probes == probes, "run: a failed restart is shown as it is, with no probe")
        } else {
            check(false, "run: restart failure prepared")
        }
        daemon.restartLine = "Service restarted"

        // 12. A stopped daemon is not restarted or probed.
        writeFile(configPath, Data(#"{"user":{"capabilities":["read"]}}"#.utf8))
        if let stoppedOn = prepared(prepareCapabilityChange(.toggle("file-io", on: true), files: readCapabilityPaneFiles(environment: [:], home: home, live: .stopped), home: home)) {
            let before = (daemon.restarts, daemon.probes)
            check(daemon.run(stoppedOn) == CapabilityChangeReport(line: "Saved. The Browxai service applies it the next time it starts.", warns: false) && daemon.restarts == before.0 && daemon.probes == before.1, "run: a stopped daemon is left stopped")
            check(String(decoding: fm.contents(atPath: configPath) ?? Data(), as: UTF8.self) == #"{"user":{"capabilities":["read", "file-io"]}}"#, "run: and both files hold file-io")
        } else {
            check(false, "run: stopped ON prepared")
        }

        // 13. Other changes keep their lines through the same runner.
        writeFile(configPath, Data(#"{"user":{"capabilities":["read"]}}"#.utf8))
        if let remove = prepared(prepareCapabilityChange(.removeSavedList, files: readFiles(), home: home)) {
            check(daemon.run(remove) == CapabilityChangeReport(line: "Removed user.capabilities. Service restarted. The pane shows what the service reports now.", warns: false), "run: Remove saved list keeps its line")
            check(String(decoding: fm.contents(atPath: configPath) ?? Data(), as: UTF8.self) == #"{"user":{}}"#, "run: and removes the list")
        } else {
            check(false, "run: remove prepared")
        }
    }
}
