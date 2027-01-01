// Pure model for the Capabilities pane of the companion window (RFC 0020
// sections 5 and 7). No AppKit and no file access. The pane reads what the S1
// readers and the daemon returned, offers only capabilities whose tier is
// `offeredInPane`, and turns each click into one prepared change: the S2
// confirmation sheet plus the writes, each carrying the bytes the pane showed, so
// the writer refuses a stale view. A switch that turns a capability on also adds
// it to a saved user list that leaves it out (status-capability-toggle-model.swift).
// A write that turns a human-gate capability on also needs owner authentication
// after the sheet (status-owner-auth-model.swift).
// status-capability-pane-io.swift does the reads, the daemon probe and the writes.

import Foundation

/// `browxai-launcher run` reads the settings file into the daemon's environment
/// (status-daemon-env-model.swift), so a confirmed change restarts a running
/// daemon to apply it.
let launcherAppliesDaemonSettings = true

let daemonSettingsDisplayPath = "~/" + daemonSettingsRelativePath

// MARK: - Inputs

/// Everything the pane shows, as read at one moment.
struct CapabilityPaneFiles: Equatable {
    /// The settings file as read, bytes included, for the stale view check.
    var settings: CapabilityFileRead
    /// The workspace `config.json` lives in. Nil when BROWX_WORKSPACE is relative.
    var workspace: String?
    /// `config.json` as read. Nil when the workspace is unknown.
    var config: CapabilityFileRead?
    /// BROWX_CAPABILITIES in the app's launch environment, the closest view of
    /// what the login agent inherits.
    var inheritedCapabilities: [String]?
    /// BROWX_CONFIG_READONLY in the same environment.
    var configReadonly: Bool
    var live: LiveCapabilities
}

/// `configReadonlyFromEnv()` in config-store.ts.
func configReadonlyFromEnvironment(_ environment: [String: String]) -> Bool {
    let value = environment["BROWX_CONFIG_READONLY"]?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    return value == "1" || value == "true"
}

/// How the pane names `config.json`: `~/.browxai/config.json` for the default workspace.
func configDisplayPath(workspace: String, home: String) -> String {
    abbreviateHomePath(workspace + "/config.json", homeDirectory: home)
}

/// The live set from the daemon state and the `browxai call get_config` output.
func liveCapabilities(daemon: DaemonState, getConfigOutput: Data?) -> LiveCapabilities {
    switch daemon {
    case .stopped: return .stopped
    case .unknown: return .unknown
    case .running:
        guard let data = getConfigOutput, let names = parseLiveCapabilities(data) else { return .unknown }
        return .known(Set(names))
    }
}

private func validSettings(_ files: CapabilityPaneFiles) -> DaemonSettings? {
    if case .valid(let settings) = daemonSettingsState(files.settings) { return settings }
    return nil
}

/// Why the settings file cannot be changed from the pane, or nil when it can.
func daemonSettingsBlockedReason(_ files: CapabilityPaneFiles) -> String? {
    switch daemonSettingsState(files.settings) {
    case .absent, .valid: return nil
    case .invalid(let error):
        return "The Browxai settings file cannot be used. \(error.message) The service starts with the default capabilities and no desktop app until you fix or remove \(daemonSettingsDisplayPath) and reload."
    case .unreadable(let why):
        return "The Browxai settings file was left alone. \(why) The service starts with the default capabilities and no desktop app until it can be read."
    }
}

func savedLists(_ files: CapabilityPaneFiles) -> SavedCapabilityLists {
    if let read = files.config, case .parsed(let lists) = savedConfigState(read) { return lists }
    return SavedCapabilityLists()
}

/// True when the launcher would fail closed on the settings file (section 9 Q4).
func daemonSettingsUnusable(_ files: CapabilityPaneFiles) -> Bool {
    if case .failClosed = daemonSettingsHandoff(daemonSettingsState(files.settings)) { return true }
    return false
}

func capabilityRowInputs(_ files: CapabilityPaneFiles, busy: Bool, configLabel: String) -> CapabilityRowInputs {
    CapabilityRowInputs(
        settingsFile: validSettings(files)?.capabilities, inherited: files.inheritedCapabilities,
        settingsFileUnusable: daemonSettingsUnusable(files),
        saved: savedLists(files), live: files.live, busy: busy, configLabel: configLabel)
}

/// Whether a confirmed change restarts the daemon: the launcher applies the
/// settings file, and the daemon is not known to be stopped. A stopped daemon
/// picks the change up when it starts.
func capabilityChangeRestartsDaemon(_ files: CapabilityPaneFiles) -> Bool {
    launcherAppliesDaemonSettings && files.live != .stopped
}

func paneConfigLabel(_ files: CapabilityPaneFiles, home: String) -> String {
    files.workspace.map { configDisplayPath(workspace: $0, home: home) } ?? "config.json"
}

/// Names in `ALL_CAPABILITIES` order.
private func tableOrdered(_ names: Set<String>) -> [String] {
    capabilityTierTable.map { $0.name }.filter { names.contains($0) }
}

// MARK: - Pane model

enum CapabilityPaneAction: Equatable {
    case toggle(String, on: Bool)
    case removeSavedList
    /// The two desktop app lists (RFC 0025 section 8).
    case makeDefaultDesktopApp(String)
    case addAlwaysAllowApp
    case removeAlwaysAllowApp(String)
    case revokeAllAlwaysAllowApps
    case addPermabanApp
    case removePermabanApp(String)
    case reviewSealState
    case setAxTreeApp(String, on: Bool)
    case reload
}

struct CapabilityPaneSource: Equatable {
    let label: String
    let value: String
}

struct CapabilityPaneToggle: Equatable {
    let isOn: Bool
    let action: MenuRow.Action
    let enabled: Bool
}

struct CapabilityPaneRow: Equatable {
    let name: String
    let state: PopoverRowState
    let detail: String
    /// Nil for a capability the pane never offers: the row has no switch.
    let toggle: CapabilityPaneToggle?
}

struct CapabilityPaneGroup: Equatable {
    let title: String
    let blurb: String
    let rows: [CapabilityPaneRow]
}

struct CapabilitySavedCard: Equatable {
    let state: PopoverRowState
    let headline: String
    let detail: String
    let button: CompanionButton?
}

struct CapabilityPane: Equatable {
    /// The last change's line, with its repair control. Nil before any change.
    var result: CapabilityPaneResult? = nil
    let sources: [CapabilityPaneSource]
    /// Warnings shown above the switches.
    let notices: [String]
    let groups: [CapabilityPaneGroup]
    let saved: CapabilitySavedCard
    /// Shown above the desktop app lists while they have no effect.
    let desktopNote: String?
    let footer: [String]
    let reload: CompanionButton
}

/// operator-channel is never in a ceiling the pane reads: `browxai-launcher run`
/// adds it for the daemon while this app is signed and hosting the channel. The
/// row says so and reads its state from the daemon's live set.
func appHostedChannelRow(_ row: CapabilityRow) -> CapabilityPaneRow {
    let state: PopoverRowState
    let detail: String
    switch row.live {
    case true?:
        state = .ok
        detail = "On: the Browxai app hands the service this channel at start, so a high-reach app open asks you. Approvals in the status menu says whether it is connected."
    case false?:
        state = .off
        detail = "Off for the running service. The Browxai app turns it on at the service's next start while the app is signed and running."
    case nil:
        state = .unknown
        detail = "The Browxai app turns it on at the service's start while the app is signed and running. Approvals in the status menu says whether it is connected."
    }
    return CapabilityPaneRow(name: row.name, state: state, detail: detail, toggle: nil)
}

private func rowState(_ reason: CapabilityReason) -> PopoverRowState {
    switch reason {
    case .on: return .ok
    case .notRequested: return .off
    case .narrowedBySavedUser, .narrowedBySavedProject, .pendingRestart: return .warning
    case .daemonStopped, .daemonUnknown: return .unknown
    }
}

func buildCapabilityPane(
    _ files: CapabilityPaneFiles, busy: Bool, report: CapabilityChangeReport? = nil, home: String = NSHomeDirectory()
) -> CapabilityPane {
    let configLabel = paneConfigLabel(files, home: home)
    let blocked = daemonSettingsBlockedReason(files)
    let inputs = capabilityRowInputs(files, busy: busy || blocked != nil, configLabel: configLabel)
    let rows = buildCapabilityRows(inputs)
    let (ceilingNames, ceilingSource) = capabilityCeiling(inputs)
    let settings = validSettings(files)
    let savedState = files.config.map(savedConfigState)

    // Sources, one line each.
    var sources: [CapabilityPaneSource] = []
    switch ceilingSource {
    case .settingsFile: sources.append(CapabilityPaneSource(label: "Turned on by", value: "Browxai settings file, \(daemonSettingsDisplayPath)"))
    case .inheritedEnv: sources.append(CapabilityPaneSource(label: "Turned on by", value: "BROWX_CAPABILITIES in the launch environment"))
    case .defaults: sources.append(CapabilityPaneSource(label: "Turned on by", value: "The default set: read, navigation, action and human"))
    case .settingsFileUnusable:
        sources.append(CapabilityPaneSource(label: "Turned on by", value: "The default set, because the Browxai settings file cannot be used"))
    }
    let savedValue: String
    switch savedState {
    case nil: savedValue = "Unknown, because BROWX_WORKSPACE is a relative path"
    case .absent?: savedValue = "\(configLabel) does not exist"
    case .unreadable?: savedValue = "\(configLabel) was left alone"
    case .malformed?: savedValue = "\(configLabel) cannot be read"
    case .parsed(let lists)?:
        if lists.project != nil {
            savedValue = "\(configLabel), project.capabilities"
        } else if lists.user != nil {
            savedValue = "\(configLabel), user.capabilities"
        } else {
            savedValue = "\(configLabel) saves no capability list"
        }
    }
    sources.append(CapabilityPaneSource(label: "Saved list", value: savedValue))
    let liveValue: String
    switch files.live {
    case .stopped: liveValue = "The service is stopped"
    case .unknown: liveValue = "Browxai could not ask the service"
    case .known(let set):
        liveValue = set.isEmpty ? "The service reports no capability on" : "The service reports " + spokenList(tableOrdered(set) + set.subtracting(Set(capabilityTierTable.map { $0.name })).sorted())
    }
    sources.append(CapabilityPaneSource(label: "Running now", value: liveValue))

    // Notices.
    var notices: [String] = []
    if let blocked = blocked { notices.append(blocked + " The switches and the app lists are disabled until then.") }
    if blocked == nil, let env = files.inheritedCapabilities {
        if let fileList = settings?.capabilities {
            if Set(env) != Set(fileList) {
                notices.append("BROWX_CAPABILITIES in the launch environment differs from the settings file. The settings file wins. A launchctl setenv is the likely source.")
            }
        } else {
            notices.append("BROWX_CAPABILITIES in the launch environment decides what is on. Your first change here copies it into the settings file, which then wins.")
        }
    }
    if case .malformed? = savedState {
        notices.append("Your saved config (\(configLabel)) cannot be read, and the Browxai service will not start until it is fixed.")
    }

    // Capability groups. A switch shows the effective state, what the daemon
    // runs after its next start: in the ceiling and kept by the saved list. One
    // the saved list keeps off shows off, and turning it on runs both steps.
    func paneRow(_ row: CapabilityRow) -> CapabilityPaneRow {
        if row.name == operatorChannelCapability { return appHostedChannelRow(row) }
        guard row.tier.offeredInPane else {
            return CapabilityPaneRow(
                name: row.name, state: row.requested ? .ok : .off,
                detail: row.requested
                    ? "On: BROWX_CAPABILITIES in the launch environment sets it. Only the environment changes it."
                    : "Off. Only the environment can turn it on.",
                toggle: nil)
        }
        let isOn = row.expected
        let block = isOn ? nil : capabilityTurnOnBlock(row.name, files: files)
        return CapabilityPaneRow(
            name: row.name, state: rowState(row.reason),
            detail: row.reasonText + (block.map { " " + $0.sentence(configLabel: configLabel) } ?? ""),
            toggle: CapabilityPaneToggle(
                isOn: isOn, action: .capabilitySetting(.toggle(row.name, on: !isOn)),
                enabled: row.toggleEnabled && block == nil))
    }
    func group(_ title: String, _ blurb: String, _ tiers: [CapabilityTier]) -> CapabilityPaneGroup {
        CapabilityPaneGroup(title: title, blurb: blurb, rows: rows.filter { tiers.contains($0.tier) }.map(paneRow))
    }
    let groups = [
        group("On by default", capabilityTierCopy(.standardDefault) ?? "", [.standardDefault]),
        group("Off by default", capabilityTierCopy(.standard) ?? "", [.standard]),
        group("High reach", capabilityTierCopy(.highReach) ?? "", [.highReach]),
        group(
            "Asks you first",
            "These remove a check that asks you. Turning one on asks for Touch ID, your Apple Watch or your login password before Browxai saves it. Turning one off does not.",
            [.humanGate]),
        group(
            "Environment only",
            "Browxai never turns these on from this window. Each needs another setting in the environment.",
            [.needsSetup]),
    ]

    // The saved config card.
    let saved = savedCard(
        savedState, files: files, ceiling: ceilingNames, configLabel: configLabel, busy: busy)

    let nativeDesktopOn = rows.first { $0.name == "native-desktop" }?.requested == true
    let desktopNote = nativeDesktopOn ? nil : "These lists apply only while native-desktop is on."

    let footer = [
        "These switches limit every AI tool connected in MCP Clients. An entry from an older version of Browxai starts its own server and ignores them until you update it there.",
        "A saved list in \(configLabel) can only turn more off. A connected agent can change or clear that list with set_config and reset_config. It can't get past the switches here.",
        "Code running as you on this Mac, such as an agent with a shell, can edit these files too.",
    ]
    return CapabilityPane(
        result: capabilityPaneResult(report, rows: groups.flatMap { $0.rows }),
        sources: sources, notices: notices, groups: groups, saved: saved, desktopNote: desktopNote, footer: footer,
        reload: CompanionButton(title: "Reload", action: .capabilitySetting(.reload), enabled: !busy))
}

private func savedCard(
    _ state: SavedConfigState?, files: CapabilityPaneFiles, ceiling: [String], configLabel: String, busy: Bool
) -> CapabilitySavedCard {
    switch state {
    case nil:
        return CapabilitySavedCard(
            state: .unknown, headline: "Saved config not found",
            detail: "BROWX_WORKSPACE is a relative path, so Browxai cannot tell which config.json the service reads.",
            button: nil)
    case .absent?:
        return CapabilitySavedCard(
            state: .ok, headline: "No saved config",
            detail: "No saved capability list turns anything off.", button: nil)
    case .unreadable(let why)?:
        return CapabilitySavedCard(state: .warning, headline: "Saved config left alone", detail: why, button: nil)
    case .malformed?:
        return CapabilitySavedCard(
            state: .warning, headline: "Saved config cannot be read",
            detail: "\(configLabel) is not a config the service accepts, and the service will not start until it is fixed. Browxai does not edit it.",
            button: nil)
    case .parsed(let lists)?:
        var parts: [String] = []
        var cardState: PopoverRowState = .ok
        let headline: String
        if let user = lists.user {
            let leftOut = ceiling.filter { !user.contains($0) }
            if leftOut.isEmpty {
                headline = "Your saved list narrows nothing today"
                parts.append("user.capabilities in \(configLabel) holds every capability turned on here. A capability you turn on later stays off unless the list holds it.")
            } else {
                cardState = .warning
                headline = "Your saved list narrows Browxai"
                parts.append("user.capabilities in \(configLabel) leaves out \(spokenList(leftOut)), so the service keeps \(leftOut.count == 1 ? "it" : "them") off even though \(leftOut.count == 1 ? "it is" : "they are") turned on here. (settings.saved-list-narrows)")
            }
        } else {
            headline = lists.project == nil ? "No saved capability list" : "A project list is saved"
            if lists.project == nil { parts.append("\(configLabel) saves no capability list, so it narrows nothing.") }
        }
        if let project = lists.project {
            cardState = .warning
            let leftOut = ceiling.filter { !project.contains($0) }
            let tail = leftOut.isEmpty ? "" : " It leaves out \(spokenList(leftOut))."
            parts.append("project.capabilities in the same file wins over the user list.\(tail) Browxai does not edit the project list.")
        }
        var button: CompanionButton?
        if lists.user != nil {
            if files.configReadonly {
                parts.append("BROWX_CONFIG_READONLY is set, so Browxai leaves the saved config alone.")
            }
            button = CompanionButton(
                title: "Remove saved list", action: .capabilitySetting(.removeSavedList),
                enabled: !busy && !files.configReadonly)
        }
        return CapabilitySavedCard(state: cardState, headline: headline, detail: parts.joined(separator: " "), button: button)
    }
}

// MARK: - Changes

enum CapabilityChangeRequest: Equatable {
    case toggle(String, on: Bool)
    case removeSavedList
}

/// The writes a confirmed change makes. `expected` is what the pane read and
/// showed, so the writer refuses when the file changed since.
enum CapabilityPaneWrite: Equatable {
    case settingsFile(DaemonSettings, expected: Data?)
    case removeSavedList(workspace: String, ceiling: [String], configReadonly: Bool, expected: Data)
    /// A switch turning `name` on: step (i) `savedList`, then step (ii) the
    /// settings file. `settings` is nil when the ceiling already holds the name,
    /// so step (ii) has nothing to write.
    case turnOn(String, savedList: SavedListStep, settings: DaemonSettings?, expected: Data?)
}

struct PreparedCapabilityChange: Equatable {
    let confirmation: CapabilityConfirmation
    let write: CapabilityPaneWrite
    /// The sheet carries risk copy: show it as a warning.
    let warns: Bool
    /// After a successful write the app restarts the daemon, and the sheet says so.
    var restartsDaemon: Bool = false
    /// Set for a capability switch: the result line checks the live set against it.
    var target: CapabilitySwitchTarget? = nil
}

struct CapabilityPaneRefusal: Error, Equatable {
    let message: String
}

private func refuse(_ message: String) -> Result<PreparedCapabilityChange, CapabilityPaneRefusal> {
    .failure(CapabilityPaneRefusal(message: message))
}

/// The settings file as the pane showed it, with its bytes.
private func currentSettings(_ files: CapabilityPaneFiles) -> Result<(DaemonSettings, Data?), CapabilityPaneRefusal> {
    if let blocked = daemonSettingsBlockedReason(files) {
        return .failure(CapabilityPaneRefusal(message: blocked + " Nothing was changed."))
    }
    switch files.settings {
    case .bytes(let data):
        guard let settings = validSettings(files) else { return .failure(CapabilityPaneRefusal(message: "The Browxai settings file cannot be used. Nothing was changed.")) }
        return .success((settings, data))
    default:
        return .success((DaemonSettings(), nil))
    }
}

private func settingsChange(
    _ settings: DaemonSettings, expected: Data?, confirmation: CapabilityConfirmation, warns: Bool, restarts: Bool
) -> Result<PreparedCapabilityChange, CapabilityPaneRefusal> {
    // The writer encodes again; this refuses early with the parser's own words.
    if case .failure(let error) = encodeDaemonSettings(settings) { return refuse(error.message + " Nothing was changed.") }
    let write = CapabilityPaneWrite.settingsFile(settings, expected: expected)
    return .success(PreparedCapabilityChange(
        confirmation: withOwnerAuthenticationNote(confirmation, write: write), write: write, warns: warns,
        restartsDaemon: restarts))
}

/// The sheet with the authentication paragraph added when the registry gate
/// requires owner authentication.
private func withOwnerAuthenticationNote(_ sheet: CapabilityConfirmation, write: CapabilityPaneWrite) -> CapabilityConfirmation {
    let decision = evaluateCapabilityWriteGate(write)
    guard let note = settingsOwnerAuthenticationSheetParagraph(decision) else { return sheet }
    return CapabilityConfirmation(
        title: sheet.title, paragraphs: sheet.paragraphs + [note],
        confirmLabel: sheet.confirmLabel, cancelLabel: sheet.cancelLabel)
}

/// Turn one click into a confirmation and a write, or a refusal that says why
/// nothing will change. Never writes.
func prepareCapabilityChange(
    _ request: CapabilityChangeRequest, files: CapabilityPaneFiles, busy: Bool = false, home: String = NSHomeDirectory()
) -> Result<PreparedCapabilityChange, CapabilityPaneRefusal> {
    if busy { return refuse("Another change is still running. Nothing was changed.") }
    let configLabel = paneConfigLabel(files, home: home)
    let inputs = capabilityRowInputs(files, busy: false, configLabel: configLabel)
    let (ceilingNames, _) = capabilityCeiling(inputs)
    let restarts = capabilityChangeRestartsDaemon(files)

    switch request {
    case .toggle(let name, let on):
        guard let tier = capabilityTier(name) else { return refuse("\(name) is not a capability. Nothing was changed.") }
        guard tier.offeredInPane else {
            return refuse("\(name) is set in the environment only. Browxai does not change it from this window. Nothing was changed.")
        }
        let settings: DaemonSettings
        let expected: Data?
        switch currentSettings(files) {
        case .failure(let refusal): return .failure(refusal)
        case .success(let pair): (settings, expected) = pair
        }
        let ceiling = Set(ceilingNames)
        let target = CapabilitySwitchTarget(name: name, on: on, configLabel: configLabel)
        // Turning on: refuse before either write when the saved list keeps the
        // name off and the pane cannot change that list.
        let shadow: SavedListShadow = on ? savedListShadow(name, files: files) : .clear
        if case .blocked(let block) = shadow {
            return refuse("\(name) stays off. " + block.sentence(configLabel: configLabel) + " Nothing was changed.")
        }
        var savedStep = SavedListStep.keep(workspace: files.workspace, shown: files.config)
        if case .userListOmits(let workspace, let data) = shadow {
            // The writer plans again from the bytes on disk. This refuses early,
            // in its own words, a file it would refuse then.
            if case .failure(let refusal) = planCapabilityRepair(
                saved: data, ceiling: [name], mode: .addMissing, configReadonly: files.configReadonly)
            {
                return refuse("\(name) stays off. Browxai could not add it to user.capabilities in \(configLabel): " + refusal.message)
            }
            savedStep = .addName(workspace: workspace, configReadonly: files.configReadonly, expected: data)
        }
        // Step (ii) writes only when the ceiling does not match the switch yet.
        let settingsChanges = on != ceiling.contains(name)
        if !settingsChanges && !savedStep.writes {
            return refuse("\(name) is already \(on ? "on" : "off"). Nothing was changed.")
        }
        // A human-gate capability reaches the file only through its own switch,
        // which asks the owner to authenticate. One the ceiling inherited from the
        // launch environment is not copied in by another change.
        let fileList = settings.capabilities ?? []
        func keeps(_ c: String) -> Bool {
            guard let t = capabilityTier(c), t.offeredInPane else { return false }
            return !t.turningOnNeedsOwnerAuthentication || fileList.contains(c)
        }
        let nextList = capabilityToggleNextList(
            name: name,
            on: on,
            settingsFile: settings.capabilities,
            inherited: files.inheritedCapabilities,
            settingsFileUnusable: daemonSettingsUnusable(files)
        )
        if settingsChanges && nextList.isEmpty {
            return refuse(DaemonSettingsError.emptyCapabilities.message + " Nothing was changed.")
        }
        var updated = settings
        updated.capabilities = nextList
        guard let base = capabilityConfirmation(
            on ? .turnOn(name) : .turnOff(name), openSessions: nil, configDisplayPath: configLabel, restartsDaemon: restarts)
        else { return refuse("\(name) is set in the environment only. Nothing was changed.") }
        var paragraphs = base.paragraphs
        if settingsChanges {
            let dropped = tableOrdered(ceiling.filter { capabilityTier($0)?.offeredInPane != true })
                + ceiling.filter { capabilityTier($0) == nil }.sorted()
            let gateDropped = tableOrdered(ceiling.filter {
                $0 != name && capabilityTier($0)?.offeredInPane == true && !keeps($0)
            })
            if settings.capabilities == nil, files.inheritedCapabilities != nil {
                paragraphs.append("The settings file replaces BROWX_CAPABILITIES from the launch environment.")
            }
            if !dropped.isEmpty {
                paragraphs.append("The settings file holds only capabilities this window offers, so \(spokenList(dropped)) \(dropped.count == 1 ? "stays" : "stay") off.")
            }
            if !gateDropped.isEmpty {
                let one = gateDropped.count == 1
                paragraphs.append("The settings file takes \(spokenList(gateDropped)) only from \(one ? "its own switch, which asks" : "their own switches, which ask") you to authenticate, so \(one ? "it stays" : "they stay") off.")
            }
            if savedStep.writes {
                paragraphs.append(savedListStepParagraph(name, configLabel: configLabel, alsoSettings: true))
            }
        } else {
            // Only the saved list changes, so its paragraph replaces the settings file's.
            paragraphs.removeLast()
            paragraphs.append(savedListStepParagraph(name, configLabel: configLabel, alsoSettings: false))
            paragraphs.append(restarts
                ? "Browxai restarts the Browxai service so it applies the change now. " + openSessionsSentence(nil)
                : "The Browxai service applies it the next time it starts. Open sessions stay open until then.")
        }
        let sheet = CapabilityConfirmation(
            title: base.title, paragraphs: paragraphs, confirmLabel: base.confirmLabel, cancelLabel: base.cancelLabel)
        let warns = on && (tier == .highReach || tier == .humanGate)
        guard on else {
            // Turning off is step (ii) alone. A saved list that still names it is harmless.
            return settingsChange(updated, expected: expected, confirmation: sheet, warns: warns, restarts: restarts)
                .map { change in
                    var change = change
                    change.target = target
                    return change
                }
        }
        if settingsChanges, case .failure(let error) = encodeDaemonSettings(updated) {
            return refuse(error.message + " Nothing was changed.")
        }
        let write = CapabilityPaneWrite.turnOn(
            name, savedList: savedStep, settings: settingsChanges ? updated : nil, expected: expected)
        return .success(PreparedCapabilityChange(
            confirmation: withOwnerAuthenticationNote(sheet, write: write), write: write, warns: warns,
            restartsDaemon: restarts, target: target))

    case .removeSavedList:
        guard let workspace = files.workspace, let read = files.config else {
            return refuse("Browxai cannot tell which config.json the service reads, because BROWX_WORKSPACE is a relative path. Nothing was changed.")
        }
        guard case .bytes(let data) = read else {
            if case .unreadable(let why) = read { return refuse(why + " Nothing was changed.") }
            return refuse("\(configLabel) does not exist, so there is no saved list to remove. Nothing was changed.")
        }
        let ceiling = ceilingNames.filter { capabilityTier($0) != nil }
        switch planCapabilityRepair(saved: data, ceiling: ceiling, mode: .removeList, configReadonly: files.configReadonly) {
        case .failure(let refusal):
            return refuse(refusal.message)
        case .success(let plan):
            guard let sheet = capabilityConfirmation(
                .repairSaved(plan), openSessions: nil, configDisplayPath: configLabel, restartsDaemon: restarts)
            else {
                return refuse(CapabilityRepairRefusal.editFailed.message)
            }
            let write = CapabilityPaneWrite.removeSavedList(
                workspace: workspace, ceiling: ceiling, configReadonly: files.configReadonly, expected: data)
            return .success(PreparedCapabilityChange(
                confirmation: withOwnerAuthenticationNote(sheet, write: write), write: write,
                warns: evaluateCapabilityWriteGate(write).needsOwnerAuthentication, restartsDaemon: restarts))
        }
    }
}

/// Whether the app restarts the daemon after this write result.
func capabilityWriteNeedsRestart(_ result: SettingsWriteResult, prepared: PreparedCapabilityChange) -> Bool {
    if case .written = result { return prepared.restartsDaemon }
    return false
}

/// `performDaemonRestart()` reports success with exactly this line.
let daemonRestartedLine = "Service restarted"

/// The result line after a write, in the pane's words. `restartLine` is what
/// `performDaemonRestart()` returned when a restart followed the write. It is
/// shown as it is (section 7).
func capabilityWriteMessage(
    _ result: SettingsWriteResult, write: CapabilityPaneWrite, restartLine: String? = nil
) -> String {
    switch result {
    case .refused(let message):
        return message
    case .unchanged:
        return "Nothing needed to change."
    case .written:
        let saved: String
        let later: String
        switch write {
        case .settingsFile, .turnOn:
            saved = "Saved."
            later = "The Browxai service applies it the next time it starts."
        case .removeSavedList:
            saved = "Removed user.capabilities."
            later = "Every Browxai server that reads the file applies it at its next start."
        }
        guard let line = restartLine else { return saved + " " + later }
        if line == daemonRestartedLine {
            return saved + " \(line). The pane shows what the service reports now."
        }
        return saved + " \(line). The change stays saved. " + later
    }
}

/// Whether to ask the daemon for its live set again right after a restart. A
/// daemon that launchd reports as running may not answer on its socket yet.
func shouldRetryLiveProbe(_ live: LiveCapabilities, attempt: Int, maxAttempts: Int = 5) -> Bool {
    guard attempt + 1 < maxAttempts else { return false }
    if case .unknown = live { return true }
    return false
}
