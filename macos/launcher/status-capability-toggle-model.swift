// Pure model for what a capability switch in the Capabilities pane really does.
// No AppKit and no file access.
//
// The daemon runs (saved list AND ceiling): the ceiling is the launcher's
// BROWX_CAPABILITIES, built from the settings file, and the saved list is the
// winning `capabilities` list in `config.json` (project over user), which can
// only narrow it (capabilitySources() in config-store.ts). A switch that wrote
// only the settings file left a capability off whenever `user.capabilities`
// left it out. So turning a capability on is two steps, in a fixed order:
//
//   (i)  config.json: when the winning list is `user.capabilities` and it leaves
//        the name out, add exactly that name (the S2 splice, addMissing for the
//        one name, against the bytes the pane showed). No file, or no
//        `user.capabilities` key, writes nothing: a missing list narrows nothing,
//        so none is ever created.
//   (ii) the settings file: make sure the ceiling holds the name.
//
// then the daemon restarts and the pane asks it for its live set. A case the
// pane cannot fix (a project list, BROWX_CONFIG_READONLY, a config.json it
// cannot read or parse) is refused before either write. Turning a capability off
// is step (ii) alone: a saved list that still names it is harmless.
// status-capability-toggle-io.swift runs the steps.

import Foundation

// MARK: - Saved list shadow

/// Why the pane cannot turn a capability on, known before anything is written.
enum CapabilityTurnOnBlock: Equatable {
    /// `project.capabilities` wins over the user list and leaves the name out.
    case projectList
    /// `user.capabilities` leaves the name out and BROWX_CONFIG_READONLY is set.
    case configReadonly
    /// The daemon will not start on this config.json.
    case malformed(ConfigShapeError)
    /// The file is a link, not a plain file, or could not be read safely.
    case unreadable(String)

    /// Stable code, for the self-check and the report.
    var code: String {
        switch self {
        case .projectList: return "saved-list-project"
        case .configReadonly: return "config-readonly"
        case .malformed: return "config-malformed"
        case .unreadable: return "config-unreadable"
        }
    }

    /// One or two sentences that name the file. `configLabel` is how the pane
    /// names config.json (`~/.browxai/config.json`).
    func sentence(configLabel: String) -> String {
        switch self {
        case .projectList:
            return "Browxai cannot turn it on here: project.capabilities in \(configLabel) leaves it out, and Browxai does not edit the project list."
        case .configReadonly:
            return "Browxai cannot turn it on here: user.capabilities in \(configLabel) leaves it out, and BROWX_CONFIG_READONLY is set."
        case .malformed:
            return "Browxai cannot turn it on here: \(configLabel) cannot be read, and the service will not start until it is fixed."
        case .unreadable(let why):
            return "Browxai cannot turn it on here: it cannot check \(configLabel). \(why)"
        }
    }
}

/// What `config.json` does to one capability the pane would turn on.
enum SavedListShadow: Equatable {
    /// Nothing there keeps it off: no file, no `capabilities` list, a winning list
    /// that holds it, or a relative BROWX_WORKSPACE the pane does not guess at.
    case clear
    /// The winning list is `user.capabilities` and leaves the name out. Step (i)
    /// adds it to the file whose bytes are `expected`.
    case userListOmits(workspace: String, expected: Data)
    case blocked(CapabilityTurnOnBlock)
}

/// Whether the saved list keeps `name` off, and whether the pane may fix it.
func savedListShadow(_ name: String, files: CapabilityPaneFiles) -> SavedListShadow {
    guard let workspace = files.workspace, let read = files.config else { return .clear }
    let data: Data
    switch read {
    case .absent: return .clear
    case .unreadable(let why): return .blocked(.unreadable(why))
    case .bytes(let bytes): data = bytes
    }
    let lists: SavedCapabilityLists
    switch parseSavedConfig(data) {
    case .failure(let error): return .blocked(.malformed(error))
    case .success(let parsed): lists = parsed
    }
    guard let winning = lists.winning, !winning.list.contains(name) else { return .clear }
    if winning.scope == "project" { return .blocked(.projectList) }
    if files.configReadonly { return .blocked(.configReadonly) }
    return .userListOmits(workspace: workspace, expected: data)
}

/// The block that keeps the pane from turning `name` on, or nil when it can.
func capabilityTurnOnBlock(_ name: String, files: CapabilityPaneFiles) -> CapabilityTurnOnBlock? {
    if case .blocked(let block) = savedListShadow(name, files: files) { return block }
    return nil
}

// MARK: - The two steps

/// Step (i) of turning a capability on.
enum SavedListStep: Equatable {
    /// config.json needs no change. It must still read as the pane showed it
    /// (`shown`), so a list added since cannot slip past. Nil `workspace`: the
    /// pane could not tell which file the daemon reads, and checks nothing.
    case keep(workspace: String?, shown: CapabilityFileRead?)
    /// Add `name` to `user.capabilities` with the S2 writer, in addMissing mode
    /// for that one name, against `expected`, the bytes the pane showed.
    case addName(workspace: String, configReadonly: Bool, expected: Data)
}

extension SavedListStep {
    var writes: Bool {
        if case .addName = self { return true }
        return false
    }
}

/// What a switch asked for, kept with the prepared change so the result line
/// can check the live set against it.
struct CapabilitySwitchTarget: Equatable {
    let name: String
    let on: Bool
    /// How the lines name config.json.
    let configLabel: String
}

/// The sheet paragraph for step (i). `alsoSettings` is true when step (ii)
/// writes the settings file too, whose own paragraph comes first.
func savedListStepParagraph(_ name: String, configLabel: String, alsoSettings: Bool) -> String {
    (alsoSettings ? "Browxai also adds" : "Browxai adds")
        + " \(name) to your saved list in \(configLabel), with a backup. Nothing else in that file changes."
}

// MARK: - What the steps did

/// The outcome of each step. Nil for a step that wrote nothing or did not run.
struct CapabilityWriteSteps: Equatable {
    /// Step (i), or the saved list removal.
    var savedList: SettingsWriteResult?
    /// Step (ii), or any other settings file write.
    var settings: SettingsWriteResult?
    /// Step (i) only checked config.json, which no longer read as shown.
    var savedListCheckFailed = false

    var refused: Bool {
        if case .refused? = savedList { return true }
        if case .refused? = settings { return true }
        return false
    }

    var wroteSomething: Bool {
        if case .written? = savedList { return true }
        if case .written? = settings { return true }
        return false
    }

    /// One result for callers that need one: the first refusal, else written
    /// when either file changed, else unchanged.
    var combined: SettingsWriteResult {
        if case .refused(let m)? = savedList { return .refused(m) }
        if case .refused(let m)? = settings { return .refused(m) }
        var hadBackup = false
        var written = false
        for result in [savedList, settings] {
            if case .written(let b)? = result {
                written = true
                hadBackup = hadBackup || b
            }
        }
        return written ? .written(hadBackup: hadBackup) : .unchanged
    }
}

/// The line the pane shows after a confirmed change, and whether it warns.
struct CapabilityChangeReport: Equatable {
    let line: String
    /// Shown orange: the change did not end as asked, or could not be checked.
    let warns: Bool
    /// The capability the line offers to turn on again (the repair control).
    var repair: String? = nil
}

private func withoutNothingChanged(_ message: String) -> String {
    message.replacingOccurrences(of: " Nothing was changed.", with: "")
}

/// The line for a switch whose writes did not all land. Nil when they did.
/// Nothing restarts after any of these.
func capabilitySwitchWriteFailure(_ target: CapabilitySwitchTarget, steps: CapabilityWriteSteps) -> CapabilityChangeReport? {
    let name = target.name
    let label = target.configLabel
    if case .refused(let message)? = steps.savedList {
        if steps.savedListCheckFailed {
            return CapabilityChangeReport(line: "\(name) stays off. \(message)", warns: true)
        }
        return CapabilityChangeReport(
            line: "\(name) stays off. Browxai could not add it to user.capabilities in \(label): \(message)", warns: true)
    }
    guard case .refused(let message)? = steps.settings else { return nil }
    if case .written? = steps.savedList {
        // The saved list holds the name now, but the ceiling still leaves it out,
        // so the set the daemon runs, now and at its next start, is unchanged.
        return CapabilityChangeReport(
            line: "\(name) stays off. Browxai added it to user.capabilities in \(label), but did not update the Browxai settings file. \(withoutNothingChanged(message)) The service was not restarted, and the capabilities it runs are unchanged.",
            warns: true)
    }
    return CapabilityChangeReport(line: "\(name) stays \(target.on ? "off" : "on"). \(message)", warns: true)
}

/// The line when config.json no longer reads as the pane showed it and step (i)
/// had nothing to write.
func savedListChangedMessage(configLabel: String) -> String {
    "\(configLabel) changed since the pane showed it. Nothing was changed. Reload and try again."
}

/// Why a capability is still off after a restart, from the files read again
/// afterwards: a clause that follows "is still off: ".
func capabilityStillOffReason(_ name: String, files: CapabilityPaneFiles, home: String) -> String {
    let label = paneConfigLabel(files, home: home)
    var inputs = capabilityRowInputs(files, busy: false, configLabel: label)
    inputs.live = .stopped
    let (_, source) = capabilityCeiling(inputs)
    guard let row = buildCapabilityRows(inputs).first(where: { $0.name == name }) else {
        return "the service does not report it after the restart"
    }
    switch row.reason {
    case .notRequested:
        switch source {
        case .settingsFile: return "the Browxai settings file does not turn it on"
        case .inheritedEnv: return "BROWX_CAPABILITIES in the launch environment leaves it out"
        case .defaults: return "it is off by default"
        case .settingsFileUnusable: return "the Browxai settings file cannot be used, so the service starts with the default set"
        }
    case .narrowedBySavedUser:
        return "your saved config (\(label), user.capabilities) leaves it out"
    case .narrowedBySavedProject:
        return "your saved config (\(label), project.capabilities) leaves it out"
    case .on, .pendingRestart, .daemonStopped, .daemonUnknown:
        return "the service does not report it after the restart"
    }
}

/// The line after the restart, from the live set the daemon reported then.
/// "N is on" and "N is off" only when the live set says so. `files` is what the
/// pane read after the restart.
func capabilitySwitchResult(
    _ target: CapabilitySwitchTarget, live: LiveCapabilities, files: CapabilityPaneFiles, home: String
) -> CapabilityChangeReport {
    let name = target.name
    switch live {
    case .known(let set):
        if set.contains(name) == target.on {
            return CapabilityChangeReport(line: "Saved. \(name) is \(target.on ? "on" : "off").", warns: false)
        }
        if target.on {
            return CapabilityChangeReport(
                line: "Saved, but \(name) is still off: \(capabilityStillOffReason(name, files: files, home: home)).",
                warns: true, repair: name)
        }
        return CapabilityChangeReport(
            line: "Saved, but \(name) is still on: the service still reports it after the restart.", warns: true)
    case .unknown:
        return CapabilityChangeReport(
            line: "Saved, but Browxai could not ask the service whether \(name) is \(target.on ? "on" : "off").", warns: true)
    case .stopped:
        return CapabilityChangeReport(line: "Saved, but the service is not running after the restart.", warns: true)
    }
}

// MARK: - The pane's result card

/// The last change's line at the top of the pane, with the repair control when
/// it offers one the pane can run now.
struct CapabilityPaneResult: Equatable {
    let state: PopoverRowState
    let line: String
    let button: CompanionButton?
}

/// The card for `report`. The "Turn on" button shows only while that
/// capability's own switch would turn it on and is enabled, so the two never
/// disagree.
func capabilityPaneResult(_ report: CapabilityChangeReport?, rows: [CapabilityPaneRow]) -> CapabilityPaneResult? {
    guard let report = report, !report.line.isEmpty else { return nil }
    var button: CompanionButton?
    if let name = report.repair, let toggle = rows.first(where: { $0.name == name })?.toggle,
        toggle.action == .capabilitySetting(.toggle(name, on: true)), toggle.enabled
    {
        button = CompanionButton(title: "Turn on", action: toggle.action, enabled: true)
    }
    return CapabilityPaneResult(state: report.warns ? .warning : .ok, line: report.line, button: button)
}
