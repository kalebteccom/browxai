// Rows for the capability settings the companion window shows (RFC 0020 section
// 5). Pure: built from what the two readers and the daemon returned, no AppKit.
//
// The daemon's start-time set follows config-store.ts:
//   ceiling  = the settings file's list, else BROWX_CAPABILITIES the launcher
//              inherited, else the default set. A settings file the launcher
//              cannot use gives the default set (fail closed).
//   saved    = project.capabilities when set, else user.capabilities when set
//   expected = (saved, else the ceiling), keeping only names in the ceiling
// A row says which of those inputs turned its capability off, and whether the
// running daemon still holds an older set.

import Foundation

/// The daemon's live set, as far as the app could learn it.
enum LiveCapabilities: Equatable {
    case stopped
    /// Running, but `get_config` failed or returned something unreadable.
    case unknown
    case known(Set<String>)
}

/// Whether a saved `capabilities` list holds a capability.
enum SavedListPresence: Equatable {
    case present
    case absent
    /// The scope sets no `capabilities` list.
    case noList
}

/// Where the ceiling came from, for the row text.
enum CeilingSource: Equatable {
    case settingsFile
    case inheritedEnv
    case defaults
    /// The settings file is invalid or unreadable, so the launcher starts the default set.
    case settingsFileUnusable
}

enum CapabilityReason: Equatable {
    case on
    case notRequested
    case narrowedBySavedUser
    case narrowedBySavedProject
    /// The live set differs from what the next start gives.
    case pendingRestart
    case daemonStopped
    /// Running, and the app could not read its live set.
    case daemonUnknown
}

struct CapabilityRow: Equatable {
    let name: String
    let tier: CapabilityTier
    let defaultOn: Bool
    /// In the ceiling the launcher passes.
    let requested: Bool
    /// Whether BROWX_CAPABILITIES inherited by the launcher holds it. Nil unless
    /// that inherited list differs from the settings file's list.
    let inheritedEnv: Bool?
    let savedUser: SavedListPresence
    let savedProject: SavedListPresence
    /// In the daemon's live set. Nil when the daemon is stopped or could not be asked.
    let live: Bool?
    /// What the daemon holds after its next start.
    let expected: Bool
    let reason: CapabilityReason
    let reasonText: String
    let toggleEnabled: Bool
}

struct CapabilityRowInputs {
    /// The settings file's `capabilities`, nil when it sets none.
    var settingsFile: [String]?
    /// BROWX_CAPABILITIES from the launcher's own environment, split on commas.
    var inherited: [String]?
    /// The settings file exists and the launcher cannot use it.
    var settingsFileUnusable: Bool = false
    var saved: SavedCapabilityLists
    var live: LiveCapabilities
    /// True while a write or a restart runs.
    var busy: Bool = false
    /// How the rows name config.json, without an absolute home path.
    var configLabel: String = "~/.browxai/config.json"
}

/// Split a BROWX_CAPABILITIES value the way `envLayer()` does. Nil for an unset or blank value.
func splitCapabilityList(_ raw: String?) -> [String]? {
    guard let raw = raw else { return nil }
    let parts = raw.split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
    return parts.isEmpty ? nil : parts
}

private func presence(_ list: [String]?, _ name: String) -> SavedListPresence {
    guard let list = list else { return .noList }
    return list.contains(name) ? .present : .absent
}

/// The ceiling and its source.
func capabilityCeiling(_ inputs: CapabilityRowInputs) -> (names: [String], source: CeilingSource) {
    if inputs.settingsFileUnusable { return (defaultCapabilityNames, .settingsFileUnusable) }
    if let file = inputs.settingsFile { return (file, .settingsFile) }
    if let env = inputs.inherited { return (env, .inheritedEnv) }
    return (defaultCapabilityNames, .defaults)
}

/// Shared base-list computation for toggling one capability (`file -> BROWX_CAPABILITIES -> defaults`).
/// Filters out non-pane capabilities and any inherited human-gate capability not already in the file,
/// applies `on` for `name`, and returns the result in canonical `capabilityTierTable` order.
/// Used by both `prepareCapabilityChange` (Capabilities pane) and `evaluateWizardDesktopAppsToggle` (App wizard).
func capabilityToggleNextList(
    name: String,
    on: Bool,
    settingsFile: [String]?,
    inherited: [String]?,
    settingsFileUnusable: Bool = false
) -> [String] {
    let inputs = CapabilityRowInputs(
        settingsFile: settingsFile,
        inherited: inherited,
        settingsFileUnusable: settingsFileUnusable,
        saved: SavedCapabilityLists(),
        live: .stopped
    )
    let (ceilingNames, _) = capabilityCeiling(inputs)
    let ceiling = Set(ceilingNames)
    let fileList = settingsFile ?? []
    func keeps(_ c: String) -> Bool {
        guard let t = capabilityTier(c), t.offeredInPane else { return false }
        return !t.turningOnNeedsOwnerAuthentication || fileList.contains(c)
    }
    var next = ceiling.filter(keeps)
    if on { next.insert(name) } else { next.remove(name) }
    return capabilityTierTable.map { $0.name }.filter { next.contains($0) }
}

func buildCapabilityRows(_ inputs: CapabilityRowInputs) -> [CapabilityRow] {
    let (ceilingList, source) = capabilityCeiling(inputs)
    let ceiling = Set(ceilingList)
    let winning = inputs.saved.winning
    let inheritedDiffers: Bool = {
        guard let env = inputs.inherited, let file = inputs.settingsFile else { return false }
        return Set(env) != Set(file)
    }()

    return capabilityTierTable.map { entry in
        let name = entry.name
        let requested = ceiling.contains(name)
        let expected = requested && (winning.map { $0.list.contains(name) } ?? true)

        let offCause: CapabilityReason? = {
            if !requested { return .notRequested }
            guard let w = winning, !w.list.contains(name) else { return nil }
            return w.scope == "project" ? .narrowedBySavedProject : .narrowedBySavedUser
        }()

        var live: Bool?
        let reason: CapabilityReason
        switch inputs.live {
        case .known(let set):
            live = set.contains(name)
            reason = set.contains(name) != expected ? .pendingRestart : (offCause ?? .on)
        case .stopped:
            reason = offCause ?? .daemonStopped
        case .unknown:
            reason = offCause ?? .daemonUnknown
        }

        return CapabilityRow(
            name: name,
            tier: entry.tier,
            defaultOn: defaultCapabilityNames.contains(name),
            requested: requested,
            inheritedEnv: inheritedDiffers ? inputs.inherited?.contains(name) : nil,
            savedUser: presence(inputs.saved.user, name),
            savedProject: presence(inputs.saved.project, name),
            live: live,
            expected: expected,
            reason: reason,
            reasonText: capabilityReasonText(
                reason, expected: expected, source: source, configLabel: inputs.configLabel),
            toggleEnabled: entry.tier.offeredInPane && !inputs.busy
        )
    }
}

/// One sentence naming the source of a row's state.
func capabilityReasonText(
    _ reason: CapabilityReason, expected: Bool, source: CeilingSource, configLabel: String
) -> String {
    switch reason {
    case .on:
        return "On."
    case .notRequested:
        switch source {
        case .settingsFile: return "Off: the Browxai settings file does not turn it on."
        case .inheritedEnv: return "Off: BROWX_CAPABILITIES in the launch environment leaves it out."
        case .defaults: return "Off by default."
        case .settingsFileUnusable: return "Off: the Browxai settings file cannot be used, so the service starts with the default set."
        }
    case .narrowedBySavedUser:
        return "Off: your saved config (\(configLabel), user.capabilities) leaves it out."
    case .narrowedBySavedProject:
        return "Off: your saved config (\(configLabel), project.capabilities) leaves it out. The project list wins over the user list."
    case .pendingRestart:
        return expected ? "Off now. On after the service restarts." : "On now. Off after the service restarts."
    case .daemonStopped:
        return "The service is stopped. It turns this on when it starts."
    case .daemonUnknown:
        return "Browxai could not ask the service."
    }
}

// MARK: - Desktop apps

/// What a session open on a listed app gets, from the table in desktop-app-policy.ts.
enum DesktopEntryVerdict: Equatable {
    case allow
    case confirmEveryOpen(category: String)
    case refuse
}

func desktopEntryVerdict(_ bundleId: String) -> DesktopEntryVerdict {
    if isBuiltInPermabanned(bundleId) { return .refuse }
    if let category = desktopHighReachCategory(bundleId) { return .confirmEveryOpen(category: category) }
    return .allow
}

func desktopEntryVerdictText(_ verdict: DesktopEntryVerdict) -> String {
    switch verdict {
    case .allow:
        return "Opens with no prompt."
    case .confirmEveryOpen(let category):
        let label = category.replacingOccurrences(of: "-", with: " ")
        return "\(label.prefix(1).uppercased())\(label.dropFirst()): every session open asks you first."
    case .refuse:
        return "Browxai cannot control itself."
    }
}
