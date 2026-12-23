// Local self-check for the Capabilities pane model and its io
// (status-capability-pane-model.swift, status-capability-pane-io.swift), part of
// status-model-check.swift. Not compiled into Browxai.app and not run in CI.

import Darwin
import Foundation

extension StatusModelCheck {
    static func checkCapabilityPane() {
        checkPaneInputs()
        checkPaneIncident()
        checkPaneDaemonStates()
        checkPaneRefusalStates()
        checkPaneToggleChanges()
        checkPaneDesktopChanges()
        checkPaneSuggestions()
        checkPaneWrites()
    }

    static let paneHome = "/Users/someone"

    static func paneFiles(
        settings: String? = nil, config: String? = nil, workspace: String? = "/Users/someone/.browxai",
        inherited: [String]? = nil, inheritedApps: [String]? = nil, readonly: Bool = false,
        live: LiveCapabilities = .known(["read", "navigation", "action", "human"])
    ) -> CapabilityPaneFiles {
        CapabilityPaneFiles(
            settings: settings.map { .bytes(Data($0.utf8)) } ?? .absent,
            workspace: workspace,
            config: workspace == nil ? nil : (config.map { .bytes(Data($0.utf8)) } ?? .absent),
            inheritedCapabilities: inherited, inheritedDesktopApps: inheritedApps,
            configReadonly: readonly, live: live)
    }

    static func paneText(_ pane: CapabilityPane) -> [String] {
        var out = pane.sources.map { $0.value } + pane.notices + pane.footer
        for group in pane.groups { out += [group.title, group.blurb] + group.rows.map { $0.detail } }
        out += [pane.saved.headline, pane.saved.detail, pane.desktop.intro] + pane.desktop.notes
        out += pane.desktop.rows.map { $0.detail }
        return out
    }

    static func allRows(_ pane: CapabilityPane) -> [CapabilityPaneRow] {
        pane.groups.flatMap { $0.rows }
    }

    static func prepared(_ result: Result<PreparedCapabilityChange, CapabilityPaneRefusal>) -> PreparedCapabilityChange? {
        if case .success(let p) = result { return p }
        return nil
    }

    static func refusal(_ result: Result<PreparedCapabilityChange, CapabilityPaneRefusal>) -> String? {
        if case .failure(let r) = result { return r.message }
        return nil
    }

    static func settingsWrite(_ p: PreparedCapabilityChange?) -> DaemonSettings? {
        if case .settingsFile(let s, _)? = p?.write { return s }
        if case .turnOn(_, _, let s?, _)? = p?.write { return s }
        return nil
    }

    static func checkPaneInputs() {
        check(configReadonlyFromEnvironment(["BROWX_CONFIG_READONLY": " TRUE "]) && configReadonlyFromEnvironment(["BROWX_CONFIG_READONLY": "1"]), "pane: BROWX_CONFIG_READONLY on")
        check(!configReadonlyFromEnvironment(["BROWX_CONFIG_READONLY": "0"]) && !configReadonlyFromEnvironment([:]), "pane: BROWX_CONFIG_READONLY off")
        check(splitDesktopAppList(" a.b , ,c.d ") == ["a.b", "c.d"] && splitDesktopAppList(" , ") == nil && splitDesktopAppList(nil) == nil, "pane: desktop list split")
        check(configDisplayPath(workspace: paneHome + "/.browxai", home: paneHome) == "~/.browxai/config.json", "pane: config named as ~/.browxai/config.json")
        check(configDisplayPath(workspace: "/srv/ws", home: paneHome) == "/srv/ws/config.json", "pane: a workspace outside home keeps its path")
        check(daemonSettingsDisplayPath == "~/Library/Application Support/Browxai/daemon-settings.json", "pane: settings file display path")

        let doc = Data(#"{"isError":false,"data":{"scope":"resolved","config":{"capabilities":["read","eval"]}},"images":[]}"#.utf8)
        check(liveCapabilities(daemon: .running(pid: 7), getConfigOutput: doc) == .known(["read", "eval"]), "pane: live set from get_config")
        check(liveCapabilities(daemon: .running(pid: 7), getConfigOutput: nil) == .unknown, "pane: no answer is unknown")
        check(liveCapabilities(daemon: .running(pid: 7), getConfigOutput: Data(#"{"isError":true,"text":"x","images":[]}"#.utf8)) == .unknown, "pane: an error answer is unknown")
        check(liveCapabilities(daemon: .stopped, getConfigOutput: doc) == .stopped, "pane: a stopped daemon is never asked")
        check(liveCapabilities(daemon: .unknown("x"), getConfigOutput: doc) == .unknown, "pane: unknown daemon state")
        check(liveCapabilitiesProbeArguments(cliPath: "/A/cli.js", socketPath: "/S/b.sock") == ["/A/cli.js", "call", "get_config", "--socket", "/S/b.sock", "--timeout", "4000"], "pane: probe argv is fixed")
        check(probeLiveCapabilities(daemon: .stopped, nodePath: "/nonexistent/node", cliPath: "/nonexistent/cli.js", socketPath: "/tmp/x.sock") == .stopped, "pane: probe skips a stopped daemon")
        check(probeLiveCapabilities(daemon: .running(pid: 1), nodePath: "/nonexistent/node", cliPath: "/nonexistent/cli.js", socketPath: "/tmp/x.sock") == .unknown, "pane: probe without node is unknown")

        check(daemonSettingsState(.absent) == .absent && savedConfigState(.absent) == .absent, "pane: absent files")
        check(daemonSettingsState(.bytes(Data("[]".utf8))) == .invalid(.rootNotObject), "pane: settings state from bytes")
        check(savedConfigState(.unreadable("x")) == .unreadable("x"), "pane: config state passes unreadable on")
    }

    /// The incident RFC 0020 starts from: the ceiling holds native-desktop and a
    /// saved user list leaves it out.
    static func checkPaneIncident() {
        let files = paneFiles(
            settings: #"{"version":1,"capabilities":["read","navigation","action","human","native-desktop"],"desktopApps":["company.thebrowser.Browser"]}"#,
            config: #"{"user":{"capabilities":["read","navigation","action","human"]}}"#)
        let pane = buildCapabilityPane(files, busy: false, home: paneHome)
        let rows = allRows(pane)
        check(rows.map { $0.name } .sorted() == capabilityTierTable.map { $0.name }.sorted(), "pane: one row per capability")
        check(rows.allSatisfy { ($0.toggle != nil) == (capabilityTier($0.name)?.offeredInPane == true) }, "pane: a switch only on offered capabilities")
        for name in ["credentials", "captcha", "native-secrets", "operator-channel", "live-view"] {
            check(rows.first { $0.name == name }?.toggle == nil, "pane: \(name) has no switch")
        }
        for name in ["self-approval", "human-gate-override"] {
            check(rows.first { $0.name == name }?.toggle == CapabilityPaneToggle(isOn: false, action: .capabilitySetting(.toggle(name, on: true)), enabled: true), "pane: \(name) has a switch")
        }
        check(pane.groups.map { $0.title } == ["On by default", "Off by default", "High reach", "Asks you first", "Environment only"], "pane: group titles")
        check(pane.groups[3].rows.map { $0.name } == ["self-approval", "human-gate-override"], "pane: the human-gate group holds the two capabilities that remove a check")
        check(pane.groups[3].blurb.contains("Touch ID, your Apple Watch or your login password") && pane.groups[3].blurb.contains("Turning one off does not."), "pane: human-gate group says what turning one on asks for")
        check(Set(pane.groups[4].rows.map { $0.name }) == Set(capabilityTierTable.filter { !$0.tier.offeredInPane }.map { $0.name }), "pane: env-only group holds exactly the tier never offered")
        check(!pane.groups[4].blurb.contains("self-approval") && !pane.groups[4].blurb.contains("human-gate-override"), "pane: env-only blurb no longer names the human-gate capabilities")
        check(pane.groups[2].blurb == capabilityTierCopy(.highReach), "pane: high-reach group carries the tier copy")
        check(pane.groups[4].rows.filter { $0.name != operatorChannelCapability }.allSatisfy { $0.detail == "Off. Only the environment can turn it on." && $0.state == .off }, "pane: env-only rows say so")
        // The app hands operator-channel to the daemon it starts, so its row says that.
        check(pane.groups[4].rows.first { $0.name == operatorChannelCapability }?.detail.contains("The Browxai app turns it on") == true, "pane: operator-channel names the app as its source")

        let nd = rows.first { $0.name == "native-desktop" }
        // The switch shows the effective state: off, next to the orange reason, and
        // flipping it turns the capability on in both files.
        check(nd?.state == .warning && nd?.toggle?.isOn == false && nd?.toggle?.enabled == true, "pane: native-desktop requested and narrowed shows its switch off")
        check(nd?.detail == "Off: your saved config (~/.browxai/config.json, user.capabilities) leaves it out.", "pane: narrowing reason names the file and key")
        check(nd?.toggle?.action == .capabilitySetting(.toggle("native-desktop", on: true)), "pane: the switch of a shadowed capability turns it on")
        check(rows.first { $0.name == "eval" }?.toggle == CapabilityPaneToggle(isOn: false, action: .capabilitySetting(.toggle("eval", on: true)), enabled: true), "pane: eval off, switch on asks to turn it on")
        check(rows.first { $0.name == "read" }?.state == .ok && rows.first { $0.name == "read" }?.detail == "On.", "pane: read on")

        check(pane.saved.state == .warning && pane.saved.headline == "Your saved list narrows Browxai", "pane: saved card warns")
        check(pane.saved.detail.contains("leaves out native-desktop, so the service keeps it off"), "pane: saved card names what the list leaves out")
        check(pane.saved.button == CompanionButton(title: "Remove saved list", action: .capabilitySetting(.removeSavedList), enabled: true), "pane: repair button removes the list")

        check(pane.sources == [
            CapabilityPaneSource(label: "Ceiling", value: "Browxai settings file, ~/Library/Application Support/Browxai/daemon-settings.json"),
            CapabilityPaneSource(label: "Saved", value: "~/.browxai/config.json, user.capabilities"),
            CapabilityPaneSource(label: "Live", value: "The service reports read, navigation, action and human"),
        ], "pane: sources name each input")
        check(pane.notices.isEmpty, "pane: no notice once the launcher applies the file")
        check(paneText(pane).allSatisfy { !$0.contains("does not pass") && !$0.contains("This build") }, "pane: no not-passed-yet copy left")
        check(pane.footer.first?.contains("through browxai bridge, so it applies to them") == true, "pane: footer says bridge entries follow the ceiling")
        check(pane.footer.first?.contains("An entry from an older version of Browxai starts its own server") == true, "pane: footer names the older entries")

        check(pane.desktop.rows.count == 1, "pane: one desktop app")
        check(pane.desktop.rows.first.map { $0.isDefault && $0.state == .warning && $0.detail == "Browser: every session open asks you first. Sessions open on it by default." } == true, "pane: a single app is the default, and Arc asks first")
        check(pane.desktop.rows.first?.buttons == [CompanionButton(title: "Remove", action: .capabilitySetting(.removeDesktopApp("company.thebrowser.Browser")), enabled: true)], "pane: single app offers Remove only")
        check(pane.desktop.notes.isEmpty, "pane: no desktop note while native-desktop is requested")
        check(pane.desktop.addButton.enabled && pane.reload.enabled, "pane: add and reload enabled")

        let text = paneText(pane)
        check(text.allSatisfy { !$0.contains(paneHome) }, "pane: no absolute home path in the copy")
        check(text.allSatisfy { !$0.contains("\u{2014}") }, "pane: no em dash")
        check(text.allSatisfy { !$0.contains("rather than") && !$0.contains("not just") }, "pane: copy rules")
    }

    static func checkPaneDaemonStates() {
        let unknown = buildCapabilityPane(paneFiles(live: .unknown), busy: false, home: paneHome)
        check(unknown.sources[0].value == "The default set: read, navigation, action and human", "pane: default ceiling")
        check(unknown.sources[1].value == "~/.browxai/config.json does not exist", "pane: no config")
        check(unknown.sources[2].value == "Browxai could not ask the service", "pane: live unknown source")
        check(allRows(unknown).first { $0.name == "read" }.map { $0.detail == "Browxai could not ask the service." && $0.state == .unknown } == true, "pane: daemonUnknown reason on a row")
        check(allRows(unknown).first { $0.name == "eval" }?.detail == "Off by default.", "pane: off by default")
        check(unknown.saved.headline == "No saved config" && unknown.saved.detail == "No saved capability list turns anything off." && unknown.saved.button == nil, "pane: no saved config, no button, no ceiling or filename")
        check(unknown.desktop.notes == ["These apps are reachable only while native-desktop is on.", "No apps added yet. Add one to let agents use it."], "pane: desktop notes")

        let stopped = buildCapabilityPane(paneFiles(live: .stopped), busy: false, home: paneHome)
        check(stopped.sources[2].value == "The service is stopped", "pane: stopped source")
        check(allRows(stopped).first { $0.name == "read" }?.detail == "The service is stopped. It turns this on when it starts.", "pane: daemonStopped reason")

        let pending = buildCapabilityPane(
            paneFiles(settings: #"{"version":1,"capabilities":["read","navigation","action","human","eval"]}"#), busy: false, home: paneHome)
        check(allRows(pending).first { $0.name == "eval" }.map { $0.detail == "Off now. On after the service restarts." && $0.state == .warning } == true, "pane: pending restart shown")

        let busy = buildCapabilityPane(
            paneFiles(settings: #"{"version":1,"desktopApps":["com.example.A","com.example.B"],"desktopApp":"com.example.A"}"#,
                config: #"{"user":{"capabilities":["read"]}}"#), busy: true, home: paneHome)
        check(allRows(busy).compactMap { $0.toggle }.allSatisfy { !$0.enabled }, "pane: busy disables every switch")
        check(!busy.desktop.addButton.enabled && !busy.reload.enabled && busy.saved.button?.enabled == false, "pane: busy disables the buttons")
        check(busy.desktop.rows.flatMap { $0.buttons }.allSatisfy { !$0.enabled }, "pane: busy disables app buttons")
        check(busy.desktop.rows[1].buttons.map { $0.title } == ["Make default", "Remove"] && busy.desktop.rows[0].buttons.map { $0.title } == ["Remove"], "pane: Make default only on a non-default app")

        let many = buildCapabilityPane(paneFiles(live: .known(["read", "zzz"])), busy: false, home: paneHome)
        check(many.sources[2].value == "The service reports read and zzz", "pane: unknown live names still shown")
        check(buildCapabilityPane(paneFiles(live: .known([])), busy: false, home: paneHome).sources[2].value == "The service reports no capability on", "pane: empty live set")
    }

    static func checkPaneRefusalStates() {
        // A settings file the launcher would refuse.
        let invalid = paneFiles(settings: #"{"version":1,"capabilities":["read","live-view"]}"#)
        let ipane = buildCapabilityPane(invalid, busy: false, home: paneHome)
        check(ipane.notices.contains { $0.hasPrefix("The Browxai settings file cannot be used. live-view is set in the environment only") }, "pane: invalid settings named")
        check(!daemonSettingsUnusable(paneFiles(settings: #"{"version":1,"capabilities":["read","self-approval"]}"#)), "pane: a settings file with a human-gate capability is usable")
        check(allRows(ipane).compactMap { $0.toggle }.allSatisfy { !$0.enabled } && !ipane.desktop.addButton.enabled, "pane: invalid settings disable writes")
        check(refusal(prepareCapabilityChange(.toggle("eval", on: true), files: invalid, home: paneHome))?.hasSuffix("Nothing was changed.") == true, "pane: invalid settings refuse a toggle")
        let unreadable = CapabilityPaneFiles(settings: .unreadable("The file is a link or not a plain file, so it was left alone."), workspace: nil, config: nil, inheritedCapabilities: nil, inheritedDesktopApps: nil, configReadonly: false, live: .stopped)
        check(refusal(prepareCapabilityChange(.addDesktopApp("com.example.A", name: nil, makeDefault: false), files: unreadable, home: paneHome)) == "The Browxai settings file was left alone. The file is a link or not a plain file, so it was left alone. The service starts with the default capabilities and no desktop app until it can be read. Nothing was changed.", "pane: unreadable settings refuse")

        // The launcher fails closed on such a file (Q4), and the pane shows that state.
        let ivFiles = paneFiles(
            settings: #"{"version":1,"capabilities":["read","operator-channel"],"desktopApps":["com.example.A"]}"#,
            inherited: ["read", "navigation", "action", "human", "eval"], inheritedApps: ["com.example.Z"])
        let ivPane = buildCapabilityPane(ivFiles, busy: false, home: paneHome)
        check(daemonSettingsUnusable(ivFiles) && !daemonSettingsUnusable(paneFiles()), "pane: unusable settings detected")
        check(ivPane.sources[0].value == "The default set, because the Browxai settings file cannot be used", "pane: fail-closed ceiling named")
        check(allRows(ivPane).first { $0.name == "eval" }?.toggle?.isOn == false, "pane: an inherited capability is off while the file fails closed")
        check(allRows(ivPane).first { $0.name == "eval" }?.detail == "Off: the Browxai settings file cannot be used, so the service starts with the default set.", "pane: fail-closed reason on a row")
        check(allRows(buildCapabilityPane(paneFiles(settings: "{", live: .known(["read", "navigation", "action", "human", "eval"])), busy: false, home: paneHome)).first { $0.name == "eval" }?.detail == "On now. Off after the service restarts.", "pane: a daemon started before the file broke shows the pending change")
        check(allRows(buildCapabilityPane(paneFiles(settings: "{", live: .stopped), busy: false, home: paneHome)).first { $0.name == "eval" }?.detail == "Off: the Browxai settings file cannot be used, so the service starts with the default set.", "pane: fail-closed reason text")
        check(ivPane.notices.first?.contains("The service starts with the default capabilities and no desktop app") == true, "pane: notice says what the daemon starts with")
        check(!ivPane.notices.contains { $0.hasPrefix("BROWX_CAPABILITIES in the launch environment") }, "pane: no inherited-ceiling notice while the file fails closed")
        check(ivPane.desktop.notes.contains("The service reaches no desktop app while the settings file cannot be used.") && !ivPane.desktop.notes.contains { $0.hasPrefix("BROWX_DESKTOP_APPS") }, "pane: desktop note while the file fails closed")

        // BROWX_CONFIG_READONLY.
        let ro = paneFiles(config: #"{"user":{"capabilities":["read"]}}"#, readonly: true)
        let ropane = buildCapabilityPane(ro, busy: false, home: paneHome)
        check(ropane.saved.button?.enabled == false && ropane.saved.detail.contains("BROWX_CONFIG_READONLY is set"), "pane: readonly disables the repair and says why")
        check(refusal(prepareCapabilityChange(.removeSavedList, files: ro, home: paneHome)) == CapabilityRepairRefusal.configReadonly.message, "pane: readonly refuses the repair")

        // Inherited environment.
        let envOnly = buildCapabilityPane(paneFiles(inherited: ["read", "eval"]), busy: false, home: paneHome)
        check(envOnly.sources[0].value == "BROWX_CAPABILITIES in the launch environment" && envOnly.notices.contains { $0.hasPrefix("BROWX_CAPABILITIES in the launch environment sets the ceiling.") }, "pane: inherited ceiling named")
        let differs = buildCapabilityPane(paneFiles(settings: #"{"version":1,"capabilities":["read"]}"#, inherited: ["read", "eval"]), busy: false, home: paneHome)
        check(differs.notices.contains { $0.contains("differs from the settings file. The settings file wins. A launchctl setenv is the likely source.") }, "pane: inherited list differs")
        check(!buildCapabilityPane(paneFiles(settings: #"{"version":1,"capabilities":["read"]}"#, inherited: ["read"]), busy: false, home: paneHome).notices.contains { $0.contains("differs") }, "pane: same inherited list, no notice")
        let envApps = buildCapabilityPane(paneFiles(inheritedApps: ["com.example.A", "com.example.B"]), busy: false, home: paneHome)
        check(envApps.desktop.notes.contains { $0.hasPrefix("BROWX_DESKTOP_APPS in the launch environment lists 2 apps.") }, "pane: inherited app list named")
        let envLiveView = buildCapabilityPane(paneFiles(inherited: ["read", "live-view", "self-approval"]), busy: false, home: paneHome)
        check(allRows(envLiveView).first { $0.name == "live-view" }.map { $0.state == .ok && $0.toggle == nil && $0.detail.hasPrefix("On: BROWX_CAPABILITIES") } == true, "pane: env-only capability shown read-only when the environment sets it")
        check(allRows(envLiveView).first { $0.name == "self-approval" }?.toggle.map { $0.isOn && $0.action == .capabilitySetting(.toggle("self-approval", on: false)) } == true, "pane: a human-gate capability from the environment shows its switch on, and the switch turns it off")

        // Project list wins; malformed config; unknown workspace.
        let project = buildCapabilityPane(paneFiles(config: #"{"user":{"capabilities":["read"]},"project":{"capabilities":["read","navigation"]}}"#), busy: false, home: paneHome)
        check(project.saved.state == .warning && project.saved.detail.contains("project.capabilities in the same file wins over the user list. It leaves out action and human. Browxai does not edit the project list."), "pane: project list wins")
        check(project.sources[1].value == "~/.browxai/config.json, project.capabilities", "pane: project source")
        check(allRows(project).first { $0.name == "action" }?.detail == "On now. Off after the service restarts. Browxai cannot turn it on here: project.capabilities in ~/.browxai/config.json leaves it out, and Browxai does not edit the project list.", "pane: live set still holds what the project list drops, and the switch says why it cannot turn it on")
        check(allRows(project).first { $0.name == "action" }?.toggle.map { !$0.isOn && !$0.enabled } == true, "pane: a project-shadowed switch shows off and is disabled")
        let projectStopped = buildCapabilityPane(paneFiles(config: #"{"project":{"capabilities":["read"]}}"#, live: .stopped), busy: false, home: paneHome)
        check(allRows(projectStopped).first { $0.name == "action" }?.detail.contains("project.capabilities") == true, "pane: project narrowing reason")
        let projectOnly = buildCapabilityPane(paneFiles(config: #"{"project":{"capabilities":["read"]}}"#), busy: false, home: paneHome)
        check(projectOnly.saved.button == nil && projectOnly.saved.headline == "A project list is saved", "pane: no button without a user list")
        let malformed = buildCapabilityPane(paneFiles(config: #"{"user":{"capabilities":"read"}}"#), busy: false, home: paneHome)
        check(malformed.saved.headline == "Saved config cannot be read" && malformed.saved.button == nil, "pane: malformed config card")
        check(malformed.notices.contains("Your saved config (~/.browxai/config.json) cannot be read, and the Browxai service will not start until it is fixed."), "pane: malformed config notice")
        check(refusal(prepareCapabilityChange(.removeSavedList, files: paneFiles(config: #"{"user":{"capabilities":"read"}}"#), home: paneHome)) == CapabilityRepairRefusal.malformed(.listNotStrings("user.capabilities")).message, "pane: malformed config refuses the repair")
        let noWs = paneFiles(workspace: nil)
        check(buildCapabilityPane(noWs, busy: false, home: paneHome).saved.headline == "Saved config not found", "pane: relative workspace")
        check(refusal(prepareCapabilityChange(.removeSavedList, files: noWs, home: paneHome))?.contains("relative path") == true, "pane: relative workspace refuses the repair")
        check(refusal(prepareCapabilityChange(.removeSavedList, files: paneFiles(), home: paneHome)) == "~/.browxai/config.json does not exist, so there is no saved list to remove. Nothing was changed.", "pane: no config refuses the repair")
        let narrowsNothing = buildCapabilityPane(paneFiles(config: #"{"user":{"capabilities":["read","navigation","action","human"]}}"#), busy: false, home: paneHome)
        check(narrowsNothing.saved.state == .ok && narrowsNothing.saved.headline == "Your saved list narrows nothing today" && narrowsNothing.saved.button != nil, "pane: a list that narrows nothing today can still be removed")

        check(refusal(prepareCapabilityChange(.toggle("eval", on: true), files: paneFiles(), busy: true, home: paneHome)) == "Another change is still running. Nothing was changed.", "pane: busy refuses")
    }

    static func checkPaneToggleChanges() {
        // Not offered: never writable from the pane.
        for name in ["credentials", "captcha", "native-secrets", "operator-channel", "live-view"] {
            for on in [true, false] {
                check(refusal(prepareCapabilityChange(.toggle(name, on: on), files: paneFiles(), home: paneHome))?.hasPrefix("\(name) is set in the environment only.") == true, "pane: \(name) refused (\(on))")
            }
        }
        check(refusal(prepareCapabilityChange(.toggle("nope", on: true), files: paneFiles(), home: paneHome)) == "nope is not a capability. Nothing was changed.", "pane: unknown name refused")

        // High reach on a running daemon: risk copy, then the restart.
        check(launcherAppliesDaemonSettings, "pane: the launcher applies the settings file")
        guard let nd = prepared(prepareCapabilityChange(.toggle("native-desktop", on: true), files: paneFiles(), home: paneHome)) else {
            check(false, "pane: native-desktop turn on prepared")
            return
        }
        check(nd.warns, "pane: high reach warns")
        check(nd.restartsDaemon, "pane: a running daemon restarts after the change")
        check(nd.write == .turnOn(
            "native-desktop", savedList: .keep(workspace: paneHome + "/.browxai", shown: .absent),
            settings: DaemonSettings(capabilities: ["read", "navigation", "action", "human", "native-desktop"], desktopApps: nil, desktopApp: nil),
            expected: nil), "pane: writes defaults plus native-desktop, no file yet, and keeps an absent config.json absent")
        check(nd.target == CapabilitySwitchTarget(name: "native-desktop", on: true, configLabel: "~/.browxai/config.json"), "pane: the switch target rides with the change")
        check(nd.confirmation.title == "Turn on native-desktop?" && nd.confirmation.confirmLabel == "Turn on and restart" && nd.confirmation.cancelLabel == "Cancel", "pane: sheet title and labels name the restart")
        check(nd.confirmation.paragraphs.count == 3, "pane: three paragraphs")
        check(nd.confirmation.paragraphs[0] == capabilityWarningText["native-desktop"] && nd.confirmation.paragraphs[1] == capabilityTierCopy(.highReach), "pane: warning and tier copy")
        check(nd.confirmation.paragraphs[2] == "Browxai saves this in its settings file (~/Library/Application Support/Browxai/daemon-settings.json, with a backup) and restarts the Browxai service. Open sessions will close.", "pane: save sentence with the restart")
        check(nd.confirmation.paragraphs.allSatisfy { !$0.contains("\u{2014}") && !$0.contains("does not pass") }, "pane: no em dash, no not-passed-yet notice")

        // A stopped daemon picks the change up when it starts: no restart.
        guard let ndStopped = prepared(prepareCapabilityChange(.toggle("native-desktop", on: true), files: paneFiles(live: .stopped), home: paneHome)) else {
            check(false, "pane: native-desktop turn on prepared with the daemon stopped")
            return
        }
        check(!ndStopped.restartsDaemon && ndStopped.confirmation.confirmLabel == "Turn on", "pane: stopped daemon, no restart on the button")
        check(ndStopped.confirmation.paragraphs.last == "Browxai saves this in its settings file (~/Library/Application Support/Browxai/daemon-settings.json, with a backup). The Browxai service applies it the next time it starts. Open sessions stay open until then.", "pane: stopped daemon, next-start sentence")
        check(capabilityChangeRestartsDaemon(paneFiles(live: .unknown)) && capabilityChangeRestartsDaemon(paneFiles()) && !capabilityChangeRestartsDaemon(paneFiles(live: .stopped)), "pane: restart unless the daemon is known to be stopped")

        check(prepared(prepareCapabilityChange(.toggle("clipboard", on: true), files: paneFiles(), home: paneHome))?.warns == false, "pane: standard tier does not warn")
        check(prepared(prepareCapabilityChange(.toggle("eval", on: true), files: paneFiles(), home: paneHome))?.warns == true, "pane: eval warns")
        let off = prepared(prepareCapabilityChange(.toggle("human", on: false), files: paneFiles(), home: paneHome))
        check(off?.warns == false && off?.confirmation.title == "Turn off human?" && off?.confirmation.confirmLabel == "Turn off and restart", "pane: turn off sheet")
        check(settingsWrite(off)?.capabilities == ["read", "navigation", "action"], "pane: turn off writes the rest")

        let existing = #"{"version":1,"capabilities":["read"],"desktopApps":["com.example.A"]}"#
        check(refusal(prepareCapabilityChange(.toggle("read", on: false), files: paneFiles(settings: existing), home: paneHome)) == "The Browxai settings file turns every capability off. Nothing was changed.", "pane: cannot turn the last one off")
        check(refusal(prepareCapabilityChange(.toggle("read", on: true), files: paneFiles(settings: existing), home: paneHome)) == "read is already on in the ceiling. Nothing was changed.", "pane: already on")
        check(refusal(prepareCapabilityChange(.toggle("eval", on: false), files: paneFiles(settings: existing), home: paneHome)) == "eval is already off in the ceiling. Nothing was changed.", "pane: already off")
        let keep = prepared(prepareCapabilityChange(.toggle("eval", on: true), files: paneFiles(settings: existing), home: paneHome))
        check(keep?.write == .turnOn(
            "eval", savedList: .keep(workspace: paneHome + "/.browxai", shown: .absent),
            settings: DaemonSettings(capabilities: ["read", "eval"], desktopApps: ["com.example.A"], desktopApp: nil),
            expected: Data(existing.utf8)), "pane: keeps the app list and carries the bytes it showed")

        // From the inherited environment: env-only and unknown names drop, and an
        // inherited human-gate name is not copied in by another switch. The sheet says so.
        let env = prepared(prepareCapabilityChange(.toggle("eval", on: true), files: paneFiles(inherited: ["read", "human-gate-override", "self-approval", "live-view", "typo"]), home: paneHome))
        check(settingsWrite(env)?.capabilities == ["read", "eval"], "pane: env-only, unknown and inherited human-gate names never reach the file through another switch")
        check(env?.confirmation.paragraphs.contains("The settings file replaces BROWX_CAPABILITIES from the launch environment.") == true, "pane: sheet says the file replaces the env list")
        check(env?.confirmation.paragraphs.contains("The settings file holds only capabilities this window offers, so live-view and typo stay off.") == true, "pane: sheet names what stays off")
        check(env?.confirmation.paragraphs.contains("The settings file takes self-approval and human-gate-override only from their own switches, which ask you to authenticate, so they stay off.") == true, "pane: sheet names the human-gate capabilities that stay off")
        check(env.map { !evaluateCapabilityWriteGate($0.write).needsOwnerAuthentication } == true, "pane: that write needs no authentication")
        let envOne = prepared(prepareCapabilityChange(.toggle("eval", on: true), files: paneFiles(inherited: ["read", "self-approval"]), home: paneHome))
        check(envOne?.confirmation.paragraphs.contains("The settings file takes self-approval only from its own switch, which asks you to authenticate, so it stays off.") == true, "pane: sheet names one human-gate capability that stays off")

        // A saved user list that leaves the name out gets the name added, and the
        // sheet says so. A project list that does is refused before any write.
        let narrowed = prepared(prepareCapabilityChange(.toggle("native-desktop", on: true), files: paneFiles(config: #"{"user":{"capabilities":["read"]}}"#), home: paneHome))
        check(narrowed?.confirmation.paragraphs.contains("Browxai also adds native-desktop to your saved list in ~/.browxai/config.json, with a backup. Nothing else in that file changes.") == true, "pane: sheet names the saved list step")
        check(narrowed?.confirmation.paragraphs.contains { $0.contains("stays off until") } == false, "pane: sheet no longer says the saved list keeps it off")
        check(refusal(prepareCapabilityChange(.toggle("eval", on: true), files: paneFiles(config: #"{"user":{"capabilities":["read"]},"project":{"capabilities":["read"]}}"#), home: paneHome)) == "eval stays off. Browxai cannot turn it on here: project.capabilities in ~/.browxai/config.json leaves it out, and Browxai does not edit the project list. Nothing was changed.", "pane: project narrowing refused before any write")

        // The saved list repair is the removeList mode.
        let repairFiles = paneFiles(
            settings: #"{"version":1,"capabilities":["read","navigation","action","human","native-desktop"]}"#,
            config: #"{"user":{"capabilities":["read"],"headless":true}}"#)
        guard let repair = prepared(prepareCapabilityChange(.removeSavedList, files: repairFiles, home: paneHome)) else {
            check(false, "pane: repair prepared")
            return
        }
        check(repair.write == .removeSavedList(
            workspace: paneHome + "/.browxai", ceiling: ["read", "navigation", "action", "human", "native-desktop"],
            configReadonly: false, expected: Data(#"{"user":{"capabilities":["read"],"headless":true}}"#.utf8)), "pane: repair removes the list with the bytes it showed")
        check(repair.confirmation.title == "Remove your saved capability list?" && repair.confirmation.confirmLabel == "Remove list and restart" && !repair.warns && repair.restartsDaemon, "pane: repair sheet restarts a running daemon")
        check(repair.confirmation.paragraphs.last == "Browxai restarts the Browxai service so it applies the change now. Open sessions will close.", "pane: repair sheet says the daemon restarts")
        check(repair.confirmation.paragraphs.first == "Browxai removes user.capabilities from ~/.browxai/config.json, with a backup. No other setting changes, and the saved config no longer narrows the capabilities Browxai turns on.", "pane: repair sheet names the file and key")

        // S2 sheet with a restart stays as it was.
        check(capabilityConfirmation(.turnOn("eval"), openSessions: 2)?.confirmLabel == "Turn on and restart", "pane: S2 restart label unchanged by default")
        check(daemonSettingsSaveSentence(restartsDaemon: true, openSessions: 1).hasSuffix("and restarts the Browxai service. 1 open session will close."), "pane: restart sentence")
    }

    static func checkPaneDesktopChanges() {
        let one = #"{"version":1,"capabilities":["read","native-desktop"],"desktopApps":["com.example.A"]}"#
        let files = paneFiles(settings: one)
        func add(_ id: String, name: String? = nil, makeDefault: Bool = false, files f: CapabilityPaneFiles? = nil) -> Result<PreparedCapabilityChange, CapabilityPaneRefusal> {
            prepareCapabilityChange(.addDesktopApp(id, name: name, makeDefault: makeDefault), files: f ?? files, home: paneHome)
        }
        check(refusal(add("   ")) == "Type a bundle id, such as com.example.App, or pick a running app. Nothing was changed.", "desktop: empty entry")
        check(refusal(add("not a bundle")) == "not a bundle is not a bundle id. Nothing was changed.", "desktop: not a bundle id")
        check(refusal(add("single")) == "single is not a bundle id. Nothing was changed.", "desktop: one label is not a bundle id")
        check(refusal(add("com.kalebtec.browxai")) == "Browxai cannot control itself. Nothing was changed.", "desktop: the app itself refused")
        check(refusal(add("COM.KALEBTEC.BROWXAI.DESKTOP-HELPER")) == "Browxai cannot control itself. Nothing was changed.", "desktop: the helper refused without regard to case")
        check(refusal(add("COM.EXAMPLE.a")) == "COM.EXAMPLE.a is listed twice. Nothing was changed.", "desktop: duplicate without regard to case")

        let second = prepared(add(" com.example.B ", name: "Bee"))
        check(settingsWrite(second) == DaemonSettings(capabilities: ["read", "native-desktop"], desktopApps: ["com.example.A", "com.example.B"], desktopApp: "com.example.A"), "desktop: trimmed, and the one app that was the default stays it")
        check(second?.confirmation.title == "Allow agents to read and act on Bee?" && second?.confirmation.confirmLabel == "Allow and restart" && second?.warns == false && second?.restartsDaemon == true, "desktop: add sheet")
        check(second?.confirmation.paragraphs.contains { $0.hasSuffix("and restarts the Browxai service. Open sessions will close.") } == true, "desktop: add sheet names the restart")
        check(second?.confirmation.paragraphs.last == "After you confirm, macOS asks for Touch ID, your Apple Watch or your login password. Browxai saves nothing unless that succeeds.", "desktop: add sheet names owner authentication last")
        check(second?.confirmation.paragraphs.first == "Sessions on Bee (com.example.B) can click, type and read its windows while it is in front.", "desktop: add sheet says what it allows")
        check(second?.confirmation.paragraphs.contains("Sessions that name no app keep opening on com.example.A.") == true, "desktop: sheet names the kept default")
        check(second?.confirmation.paragraphs.contains { $0.contains("reachable only while native-desktop") } == false, "desktop: no capability note while native-desktop is requested")
        let asDefault = prepared(add("com.example.B", makeDefault: true))
        check(settingsWrite(asDefault)?.desktopApp == "com.example.B" && asDefault?.confirmation.paragraphs.contains("Sessions that name no app open on com.example.B.") == true, "desktop: make the new app the default")

        let chrome = prepared(add("com.google.Chrome"))
        check(chrome?.warns == true && chrome?.confirmation.paragraphs.contains("Browser: every session open asks you first.") == true, "desktop: high-reach app carries the risk copy")
        check(chrome?.confirmation.paragraphs.contains { $0.hasPrefix("High reach.") } == true, "desktop: high-reach paragraph")

        let fresh = prepared(add("com.example.A", files: paneFiles(inheritedApps: ["com.example.Z"])))
        check(settingsWrite(fresh) == DaemonSettings(capabilities: nil, desktopApps: ["com.example.A"], desktopApp: nil), "desktop: first app into a new file")
        check(fresh?.confirmation.paragraphs.contains("The settings file list replaces BROWX_DESKTOP_APPS from the launch environment.") == true, "desktop: sheet says the env list is replaced")
        check(fresh?.confirmation.paragraphs.contains("These apps are reachable only while native-desktop is on.") == true, "desktop: sheet says native-desktop is off")

        let full = "{\"version\":1,\"desktopApps\":[" + (0..<maxDesktopApps).map { "\"com.example.a\($0)\"" }.joined(separator: ",") + "],\"desktopApp\":\"com.example.a0\"}"
        check(refusal(add("com.example.more", files: paneFiles(settings: full))) == "65 apps are listed, and at most 64 are allowed. Nothing was changed.", "desktop: at most 64 apps")
        check(!buildCapabilityPane(paneFiles(settings: full), busy: false, home: paneHome).desktop.addButton.enabled, "desktop: add disabled at the limit")

        // Remove and default.
        let two = paneFiles(settings: #"{"version":1,"desktopApps":["com.example.A","com.example.B","com.example.C"],"desktopApp":"com.example.A"}"#)
        check(refusal(prepareCapabilityChange(.removeDesktopApp("com.example.A"), files: two, home: paneHome)) == "com.example.A is the default app. Make another app the default first. Nothing was changed.", "desktop: default removal refused while two remain")
        let removeB = prepared(prepareCapabilityChange(.removeDesktopApp("COM.EXAMPLE.B"), files: two, home: paneHome))
        check(settingsWrite(removeB) == DaemonSettings(capabilities: nil, desktopApps: ["com.example.A", "com.example.C"], desktopApp: "com.example.A"), "desktop: remove without regard to case")
        check(removeB?.confirmation.title == "Stop agents from using com.example.B?" && removeB?.confirmation.confirmLabel == "Remove and restart", "desktop: remove sheet")
        check(refusal(prepareCapabilityChange(.removeDesktopApp("com.example.Q"), files: two, home: paneHome)) == "com.example.Q is not on the list. Nothing was changed.", "desktop: remove unlisted")
        let pair = paneFiles(settings: #"{"version":1,"desktopApps":["com.example.A","com.example.B"],"desktopApp":"com.example.A"}"#)
        let removeDefault = prepared(prepareCapabilityChange(.removeDesktopApp("com.example.A"), files: pair, home: paneHome))
        check(settingsWrite(removeDefault) == DaemonSettings(capabilities: nil, desktopApps: ["com.example.B"], desktopApp: "com.example.B"), "desktop: removing the default leaves the only app as default")
        let removeLast = prepared(prepareCapabilityChange(.removeDesktopApp("com.example.A"), files: files, home: paneHome))
        check(settingsWrite(removeLast)?.desktopApps == [] && removeLast?.confirmation.paragraphs.contains("No app is left on the list, so no desktop session can open.") == true, "desktop: remove the last app")
        let makeB = prepared(prepareCapabilityChange(.makeDefaultDesktopApp("com.example.b"), files: two, home: paneHome))
        check(settingsWrite(makeB)?.desktopApp == "com.example.B" && makeB?.confirmation.title == "Open sessions on com.example.B by default?", "desktop: make default uses the listed spelling")
        check(makeB?.confirmation.confirmLabel == "Make default and restart" && makeB?.confirmation.paragraphs.count == 2, "desktop: make default sheet names the restart")
        check(refusal(prepareCapabilityChange(.makeDefaultDesktopApp("com.example.A"), files: two, home: paneHome)) == "com.example.A is already the default app. Nothing was changed.", "desktop: already default")
        check(refusal(prepareCapabilityChange(.makeDefaultDesktopApp("com.example.Q"), files: two, home: paneHome)) == "com.example.Q is not on the list. Nothing was changed.", "desktop: default unlisted")

        let highReachRow = buildCapabilityPane(paneFiles(settings: #"{"version":1,"desktopApps":["com.apple.Terminal","com.example.A"],"desktopApp":"com.example.A"}"#), busy: false, home: paneHome).desktop.rows
        check(highReachRow.first.map { $0.state == .warning && $0.detail == "Terminal: every session open asks you first." && !$0.isDefault } == true, "desktop: high-reach row")
        check(highReachRow.last.map { $0.isDefault && $0.detail.hasSuffix("Sessions open on it by default.") } == true, "desktop: explicit default row")
    }

    static func checkPaneSuggestions() {
        let running = [
            RunningAppInfo(bundleId: "com.example.Zed", name: "zed"),
            RunningAppInfo(bundleId: "com.kalebtec.browxai", name: "Browxai"),
            RunningAppInfo(bundleId: "com.example.Arc", name: "Arc"),
            RunningAppInfo(bundleId: "bad id", name: "Bad"),
            RunningAppInfo(bundleId: "COM.EXAMPLE.ARC", name: "Arc copy"),
            RunningAppInfo(bundleId: "com.example.listed", name: "Listed"),
            RunningAppInfo(bundleId: "com.example.Beta", name: "Arc"),
        ]
        let out = desktopAppSuggestions(running: running, listed: ["COM.example.Listed"])
        check(out.map { $0.bundleId } == ["com.example.Arc", "com.example.Beta", "com.example.Zed"], "suggestions: valid, not Browxai, not listed, one per id, by name, got \(out.map { $0.bundleId })")
    }

    static func checkPaneWrites() {
        let fm = FileManager.default
        guard let home = makeTempHome("pane-write") else {
            check(false, "pane write: temp home")
            return
        }
        defer { try? fm.removeItem(atPath: home) }
        try? fm.createDirectory(atPath: home + "/Library/Application Support", withIntermediateDirectories: true)
        try? fm.createDirectory(atPath: home + "/.browxai", withIntermediateDirectories: true)
        chmod(home, 0o700)
        chmod(home + "/.browxai", 0o700)
        let t0 = Date(timeIntervalSince1970: 1_800_000_000)
        let env = ["BROWX_CAPABILITIES": "read,navigation,action,human"]

        // First change: no file yet.
        var files = readCapabilityPaneFiles(environment: env, home: home, live: .stopped)
        check(files.settings == .absent && files.config == .absent && files.inheritedCapabilities == ["read", "navigation", "action", "human"], "pane write: read with no files")
        guard let first = prepared(prepareCapabilityChange(.toggle("native-desktop", on: true), files: files, home: home)) else {
            check(false, "pane write: first prepared")
            return
        }
        let firstResult = performCapabilityPaneWrite(first.write, home: home, now: t0)
        check(firstResult == .written(hadBackup: false), "pane write: first write, got \(firstResult)")
        check(!first.restartsDaemon, "pane write: a stopped daemon is not restarted")
        check(!capabilityWriteNeedsRestart(firstResult, prepared: first), "pane write: no restart for a stopped daemon")
        check(capabilityWriteMessage(firstResult, write: first.write) == "Saved. The Browxai service applies it the next time it starts.", "pane write: message for a stopped daemon")
        let restarting = PreparedCapabilityChange(confirmation: first.confirmation, write: first.write, warns: false, restartsDaemon: true)
        check(capabilityWriteNeedsRestart(firstResult, prepared: restarting), "pane write: a written change restarts")
        check(!capabilityWriteNeedsRestart(.unchanged, prepared: restarting) && !capabilityWriteNeedsRestart(.refused("x"), prepared: restarting), "pane write: nothing written, no restart")
        check(capabilityWriteMessage(firstResult, write: first.write, restartLine: "Service restarted") == "Saved. Service restarted. The pane shows what the service reports now.", "pane write: message after a restart")
        check(capabilityWriteMessage(firstResult, write: first.write, restartLine: "Restart failed (stop timed out)") == "Saved. Restart failed (stop timed out). The change stays saved. The Browxai service applies it the next time it starts.", "pane write: restart failure shown as it is")
        check(daemonRestartedLine == "Service restarted", "pane write: the success line performDaemonRestart returns")
        check(shouldRetryLiveProbe(.unknown, attempt: 0) && shouldRetryLiveProbe(.unknown, attempt: 3) && !shouldRetryLiveProbe(.unknown, attempt: 4), "pane write: the live probe retries a bounded number of times")
        check(!shouldRetryLiveProbe(.known(["read"]), attempt: 0) && !shouldRetryLiveProbe(.stopped, attempt: 0), "pane write: the live probe stops on an answer or a stopped daemon")
        check(probeLiveCapabilitiesAfterRestart(daemon: .stopped, nodePath: "/nonexistent/node", cliPath: "/nonexistent/cli.js", socketPath: "/tmp/x.sock") == .stopped, "pane write: post-restart probe of a stopped daemon returns at once")
        check(readDaemonSettings(home: home) == .valid(DaemonSettings(capabilities: ["read", "navigation", "action", "human", "native-desktop"], desktopApps: nil, desktopApp: nil)), "pane write: file holds the new ceiling")

        // Stale view: the pane still shows "no file".
        let stale = performCapabilityPaneWrite(first.write, home: home, now: t0)
        check(stale == .refused("The Browxai settings file changed while it was being edited. Nothing was changed. Reload and try again."), "pane write: stale view refused, got \(stale)")
        check(capabilityWriteMessage(stale, write: first.write).hasPrefix("The Browxai settings file changed"), "pane write: refusal shown as it is")

        // Reload, add an app, then change the file under the pane.
        files = readCapabilityPaneFiles(environment: env, home: home, live: .stopped)
        guard let addApp = prepared(prepareCapabilityChange(.addDesktopApp("com.example.A", name: nil, makeDefault: false), files: files, home: home)) else {
            check(false, "pane write: add prepared")
            return
        }
        _ = writeDaemonSettings(DaemonSettings(capabilities: ["read"], desktopApps: nil, desktopApp: nil), expected: fm.contents(atPath: daemonSettingsPath(home: home)), home: home, now: t0.addingTimeInterval(60))
        let changedUnder = performCapabilityPaneWrite(addApp.write, home: home, now: t0.addingTimeInterval(120))
        check(changedUnder == .refused("The Browxai settings file changed while it was being edited. Nothing was changed. Reload and try again."), "pane write: change under the pane refused")
        check(readDaemonSettings(home: home) == .valid(DaemonSettings(capabilities: ["read"], desktopApps: nil, desktopApp: nil)), "pane write: the other writer's file is kept")
        files = readCapabilityPaneFiles(environment: env, home: home, live: .stopped)
        if let again = prepared(prepareCapabilityChange(.addDesktopApp("com.example.A", name: nil, makeDefault: false), files: files, home: home)) {
            check(performCapabilityPaneWrite(again.write, home: home, now: t0.addingTimeInterval(180)) == .written(hadBackup: true), "pane write: after reload the add lands")
            check(readDaemonSettings(home: home) == .valid(DaemonSettings(capabilities: ["read"], desktopApps: ["com.example.A"], desktopApp: nil)), "pane write: app saved")
        } else {
            check(false, "pane write: add after reload prepared")
        }

        // The saved list repair: removeList, only that key changes.
        let config = Data("{\n  \"user\": { \"headless\": true, \"capabilities\": [\"read\"] },\n  \"other\": 1\n}\n".utf8)
        try? config.write(to: URL(fileURLWithPath: home + "/.browxai/config.json"))
        chmod(home + "/.browxai/config.json", 0o600)
        files = readCapabilityPaneFiles(environment: env, home: home, live: .stopped)
        guard let repair = prepared(prepareCapabilityChange(.removeSavedList, files: files, home: home)) else {
            check(false, "pane write: repair prepared")
            return
        }
        let repaired = performCapabilityPaneWrite(repair.write, home: home, now: t0)
        check(repaired == .written(hadBackup: true), "pane write: repair written, got \(repaired)")
        check(String(decoding: fm.contents(atPath: home + "/.browxai/config.json") ?? Data(), as: UTF8.self) == "{\n  \"user\": { \"headless\": true },\n  \"other\": 1\n}\n", "pane write: only user.capabilities removed")
        check(capabilityWriteMessage(repaired, write: repair.write) == "Removed user.capabilities. Every Browxai server that reads the file applies it at its next start.", "pane write: repair message")
        check(performCapabilityPaneWrite(repair.write, home: home, now: t0) == .refused("Your saved config changed while it was being edited. Nothing was changed. Reload and try again."), "pane write: repeated repair is a stale view")
        check(capabilityWriteMessage(.unchanged, write: repair.write) == "Nothing needed to change.", "pane write: unchanged message")

        // BROWX_CONFIG_READONLY from the environment blocks the repair.
        try? config.write(to: URL(fileURLWithPath: home + "/.browxai/config.json"))
        let roFiles = readCapabilityPaneFiles(environment: ["BROWX_CONFIG_READONLY": "1"], home: home, live: .stopped)
        check(roFiles.configReadonly && refusal(prepareCapabilityChange(.removeSavedList, files: roFiles, home: home)) == CapabilityRepairRefusal.configReadonly.message, "pane write: readonly from the environment")
        let wsFiles = readCapabilityPaneFiles(environment: ["BROWX_WORKSPACE": "relative/ws"], home: home, live: .stopped)
        check(wsFiles.workspace == nil && wsFiles.config == nil, "pane write: relative workspace is not guessed")
    }
}
