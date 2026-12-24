// Pure model for the two writes the capability settings make (RFC 0020 sections
// 4, 5.2 and 6). No AppKit and no file access; status-capability-write-io.swift
// does the file work.
//
// - The app-owned settings file is written whole, in one fixed layout, and only
//   when `parseDaemonSettings` accepts the bytes and reads back the same
//   settings. The launcher runs the same parser, so the pane never writes a file
//   the launcher would refuse.
// - `config.json` gets one bounded repair: the names the saved `user.capabilities`
//   list leaves out, taken from the ceiling only, are added back, or the list is
//   removed. The edit is a splice of that one value in the file's own bytes, so
//   every other key, its order and its spacing stay as they were. `project` is
//   never written, and a file the daemon would refuse is never written.
// - The confirmation sheet names the file, the restart and the capability's own
//   warning text.

import Foundation

// MARK: - JSON text

/// A one-line JSON array of strings (`jsonStringLiteral` is in status-companion-model.swift).
func jsonStringArray(_ list: [String]) -> String {
    "[" + list.map(jsonStringLiteral).joined(separator: ", ") + "]"
}

// MARK: - The settings file

private func jsonAlwaysAllowArray(_ list: [DesktopAlwaysAllowEntry]) -> String {
    if list.isEmpty { return "[]" }
    let items = list.map { entry in
        let teamPart = entry.teamId.map { ", \"teamId\": \(jsonStringLiteral($0))" } ?? ""
        return "    { \"id\": \(jsonStringLiteral(entry.id)), \"added\": \(jsonStringLiteral(entry.added)), \"via\": \(jsonStringLiteral(entry.via.rawValue))\(teamPart) }"
    }
    return "[\n" + items.joined(separator: ",\n") + "\n  ]"
}

private func jsonPermabanArray(_ list: [DesktopPermabanEntry]) -> String {
    if list.isEmpty { return "[]" }
    let items = list.map { entry in
        "    { \"id\": \(jsonStringLiteral(entry.id)), \"added\": \(jsonStringLiteral(entry.added)) }"
    }
    return "[\n" + items.joined(separator: ",\n") + "\n  ]"
}

private func jsonSettingsObject(_ map: [String: SettingValue]) -> String {
    if map.isEmpty { return "{}" }
    let items = map.keys.sorted().map { key in
        "    \(jsonStringLiteral(key)): \(jsonEncodeSettingValue(map[key]!))"
    }
    return "{\n" + items.joined(separator: ",\n") + "\n  }"
}

/// Migrate a version 1 `DaemonSettings` to version 2 (RFC 0025 section 3.1).
/// Each v1 `desktopApps` entry becomes a `desktopAlwaysAllow` entry with
/// `via: .migrated` and `added: addedTimestamp`; legacy `desktopApps` is cleared.
/// High-reach migrated entries keep R7 behavior at launcher handoff until
/// confirmed in Settings with owner authentication.
func migrateDaemonSettingsToV2(_ settings: DaemonSettings, addedTimestamp: String) -> DaemonSettings {
    if settings.version == daemonSettingsVersionV2 && settings.desktopApps == nil {
        return settings
    }
    var out = settings
    out.version = daemonSettingsVersionV2
    if let legacy = settings.desktopApps {
        out.desktopAlwaysAllow = legacy.map { id in
            DesktopAlwaysAllowEntry(id: id, added: addedTimestamp, via: .migrated)
        }
        out.desktopApps = nil
    }
    return out
}

/// The bytes the pane writes for `settings`: keys in a fixed order, two-space
/// indent, a trailing newline. Refused with the parser's own error unless
/// `parseDaemonSettings` accepts the bytes and reads back the same settings.
func encodeDaemonSettings(_ settings: DaemonSettings) -> Result<Data, DaemonSettingsError> {
    let hasV2Fields =
        settings.desktopAlwaysAllow != nil || settings.desktopPermaban != nil
        || settings.desktopListsGeneration != nil || settings.desktopListsSeal != nil
        || !settings.settings.isEmpty
    let version = (settings.version == daemonSettingsVersionV2 || hasV2Fields)
        ? daemonSettingsVersionV2 : settings.version
    guard version == daemonSettingsVersion || version == daemonSettingsVersionV2 else {
        return .failure(.unsupportedVersion)
    }
    if settings.desktopApps != nil && (version == daemonSettingsVersionV2 || settings.desktopAlwaysAllow != nil) {
        return .failure(.invalidFile)
    }

    var members = ["  \"version\": \(version)"]
    if let list = settings.capabilities { members.append("  \"capabilities\": " + jsonStringArray(list)) }
    if version == daemonSettingsVersion {
        if let list = settings.desktopApps { members.append("  \"desktopApps\": " + jsonStringArray(list)) }
        if let app = settings.desktopApp { members.append("  \"desktopApp\": " + jsonStringLiteral(app)) }
        if let list = settings.axTreeApps { members.append("  \"axTreeApps\": " + jsonStringArray(list)) }
    } else {
        if let list = settings.desktopAlwaysAllow {
            members.append("  \"desktopAlwaysAllow\": " + jsonAlwaysAllowArray(list))
        }
        if let list = settings.desktopPermaban {
            members.append("  \"desktopPermaban\": " + jsonPermabanArray(list))
        }
        if let gen = settings.desktopListsGeneration {
            members.append("  \"desktopListsGeneration\": \(gen)")
        }
        if let seal = settings.desktopListsSeal {
            members.append("  \"desktopListsSeal\": " + jsonStringLiteral(seal))
        }
        if let app = settings.desktopApp { members.append("  \"desktopApp\": " + jsonStringLiteral(app)) }
        if let list = settings.axTreeApps { members.append("  \"axTreeApps\": " + jsonStringArray(list)) }
        if !settings.settings.isEmpty {
            members.append("  \"settings\": " + jsonSettingsObject(settings.settings))
        }
    }
    let data = Data(("{\n" + members.joined(separator: ",\n") + "\n}\n").utf8)
    var expected = settings
    expected.version = version
    expected.settingDiagnostics = []
    switch parseDaemonSettings(data) {
    case .failure(let error):
        return .failure(error)
    case .success(let back):
        // Cannot differ for valid settings this encoder serializes; also refuse if
        // any entry triggered onInvalid ignore/strictest during round-trip parse.
        return (back.settingDiagnostics.isEmpty && back == expected) ? .success(data) : .failure(.invalidJSON)
    }
}

// MARK: - Spans in JSON text

/// One member of a JSON object: its decoded key and the byte range of its key
/// and of its value.
struct JSONMemberSpan: Equatable {
    let key: String
    let keyStart: Int
    let valueStart: Int
    /// One past the value's last byte.
    let valueEnd: Int
}

/// Byte offsets inside text that already passed `isStrictJSON`. Every function
/// returns nil on anything unexpected, so a bug fails closed.
struct JSONSpanScanner {
    let bytes: [UInt8]

    func skipSpace(_ start: Int) -> Int {
        var i = start
        while i < bytes.count, [0x20, 0x09, 0x0A, 0x0D].contains(bytes[i]) { i += 1 }
        return i
    }

    /// `start` is at the opening quote; returns one past the closing quote.
    func stringEnd(_ start: Int) -> Int? {
        guard start < bytes.count, bytes[start] == 0x22 else { return nil }
        var i = start + 1
        while i < bytes.count {
            if bytes[i] == 0x5C { i += 2; continue }
            if bytes[i] == 0x22 { return i + 1 }
            i += 1
        }
        return nil
    }

    /// `start` is at the first byte of a value; returns one past its last byte.
    func valueEnd(_ start: Int) -> Int? {
        guard start < bytes.count else { return nil }
        switch bytes[start] {
        case 0x22:
            return stringEnd(start)
        case 0x7B, 0x5B:
            var depth = 0
            var i = start
            while i < bytes.count {
                switch bytes[i] {
                case 0x22:
                    guard let end = stringEnd(i) else { return nil }
                    i = end
                    continue
                case 0x7B, 0x5B:
                    depth += 1
                case 0x7D, 0x5D:
                    depth -= 1
                    if depth == 0 { return i + 1 }
                default:
                    break
                }
                i += 1
            }
            return nil
        default:
            var i = start
            while i < bytes.count, ![0x2C, 0x7D, 0x5D, 0x20, 0x09, 0x0A, 0x0D].contains(bytes[i]) { i += 1 }
            return i > start ? i : nil
        }
    }

    /// The members of the object whose `{` is at `start`, in file order.
    func members(objectAt start: Int) -> [JSONMemberSpan]? {
        guard start < bytes.count, bytes[start] == 0x7B else { return nil }
        var out: [JSONMemberSpan] = []
        var i = skipSpace(start + 1)
        guard i < bytes.count else { return nil }
        if bytes[i] == 0x7D { return out }
        while true {
            let keyStart = i
            guard let keyEnd = stringEnd(i),
                let key = try? JSONSerialization.jsonObject(
                    with: Data(bytes[keyStart..<keyEnd]), options: [.fragmentsAllowed]) as? String
            else { return nil }
            i = skipSpace(keyEnd)
            guard i < bytes.count, bytes[i] == 0x3A else { return nil }
            let valueStart = skipSpace(i + 1)
            guard let valueEnd = valueEnd(valueStart) else { return nil }
            out.append(JSONMemberSpan(key: key, keyStart: keyStart, valueStart: valueStart, valueEnd: valueEnd))
            i = skipSpace(valueEnd)
            guard i < bytes.count else { return nil }
            if bytes[i] == 0x7D { return out }
            guard bytes[i] == 0x2C else { return nil }
            i = skipSpace(i + 1)
        }
    }
}

// MARK: - The config.json repair

enum CapabilityRepairMode: Equatable {
    /// Add the ceiling names the saved list leaves out, after the names it holds.
    case addMissing
    /// Remove `user.capabilities`, so the saved config narrows nothing.
    case removeList
}

struct CapabilityRepairPlan: Equatable {
    let mode: CapabilityRepairMode
    /// Ceiling names the saved user list leaves out, in ceiling order. Each is on
    /// at the next start unless a project list narrows it.
    let added: [String]
    /// A `project.capabilities` list exists and wins over the user list, so the
    /// repair does not change the effective set.
    let projectListWins: Bool
    /// The whole new file.
    let data: Data
}

enum CapabilityRepairRefusal: Error, Equatable {
    /// W10: the daemon will not start on this file, so the pane writes nothing.
    case malformed(ConfigShapeError)
    /// W15: the daemon's environment sets BROWX_CONFIG_READONLY.
    case configReadonly
    /// No saved user list, or one that already holds every ceiling name.
    case nothingToRepair
    /// `user` or `user.capabilities` appears twice. JSON.parse takes the last;
    /// the pane does not guess which one a person meant.
    case duplicateKey(String)
    /// The ceiling names something that is not a capability.
    case unknownCeilingName(String)
    /// The edit did not come out as planned. Never expected; fails closed.
    case editFailed

    var code: String {
        switch self {
        case .malformed: return "malformed"
        case .configReadonly: return "config-readonly"
        case .nothingToRepair: return "nothing-to-repair"
        case .duplicateKey: return "duplicate-key"
        case .unknownCeilingName: return "unknown-ceiling-name"
        case .editFailed: return "edit-failed"
        }
    }

    var message: String {
        switch self {
        case .malformed:
            return "The saved config cannot be read, and the Browxai service will not start until it is fixed. Nothing was changed."
        case .configReadonly:
            return "BROWX_CONFIG_READONLY is set for the service, so its saved config is left alone. Nothing was changed."
        case .nothingToRepair:
            return "The saved config leaves out no capability. Nothing was changed."
        case .duplicateKey(let key):
            return "\(key) appears twice in the saved config. Edit it by hand. Nothing was changed."
        case .unknownCeilingName(let name):
            return "\(name) is not a capability. Nothing was changed."
        case .editFailed:
            return "The saved config could not be edited safely. Nothing was changed."
        }
    }
}

/// The one member of `members` named `key`: nil when absent, refused when repeated.
private func soleMember(_ members: [JSONMemberSpan], _ key: String, path: String)
    -> Result<JSONMemberSpan?, CapabilityRepairRefusal>
{
    let hits = members.filter { $0.key == key }
    if hits.count > 1 { return .failure(.duplicateKey(path)) }
    return .success(hits.first)
}

/// `bytes` without member `index` of `members`, the object's `{` at `objectStart`
/// and its `}` at `objectEnd - 1`. The separator on one side goes with it.
private func removingMember(
    _ bytes: [UInt8], members: [JSONMemberSpan], index: Int, objectStart: Int, objectEnd: Int
) -> [UInt8] {
    if members.count == 1 {
        return Array(bytes[..<(objectStart + 1)]) + Array(bytes[(objectEnd - 1)...])
    }
    if index + 1 < members.count {
        return Array(bytes[..<members[index].keyStart]) + Array(bytes[members[index + 1].keyStart...])
    }
    return Array(bytes[..<members[index - 1].valueEnd]) + Array(bytes[members[index].valueEnd...])
}

/// The parsed file with `user.capabilities` taken out, for the W9 comparison.
private func withoutUserCapabilities(_ data: Data) -> NSDictionary? {
    guard var root = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { return nil }
    if var user = root["user"] as? [String: Any] {
        user.removeValue(forKey: "capabilities")
        root["user"] = user
    }
    return root as NSDictionary
}

/// Plan the repair of `saved` (the bytes of `config.json`) against `ceiling`
/// (the capability list the launcher passes). Only `user.capabilities` changes.
func planCapabilityRepair(
    saved: Data, ceiling: [String], mode: CapabilityRepairMode, configReadonly: Bool
) -> Result<CapabilityRepairPlan, CapabilityRepairRefusal> {
    if configReadonly { return .failure(.configReadonly) }
    let lists: SavedCapabilityLists
    switch parseSavedConfig(saved) {
    case .failure(let error): return .failure(.malformed(error))
    case .success(let parsed): lists = parsed
    }
    var ceilingNames: [String] = []
    for name in ceiling where !ceilingNames.contains(name) {
        guard capabilityTier(name) != nil else { return .failure(.unknownCeilingName(name)) }
        ceilingNames.append(name)
    }
    guard let userList = lists.user else { return .failure(.nothingToRepair) }
    let missing = ceilingNames.filter { !userList.contains($0) }
    if mode == .addMissing && missing.isEmpty { return .failure(.nothingToRepair) }

    let bytes = [UInt8](saved)
    let scanner = JSONSpanScanner(bytes: bytes)
    let rootStart = scanner.skipSpace(0)
    guard let rootMembers = scanner.members(objectAt: rootStart) else { return .failure(.editFailed) }
    let userMember: JSONMemberSpan
    switch soleMember(rootMembers, "user", path: "user") {
    case .failure(let refusal): return .failure(refusal)
    case .success(let found):
        guard let found = found else { return .failure(.editFailed) }
        userMember = found
    }
    guard let userMembers = scanner.members(objectAt: userMember.valueStart) else { return .failure(.editFailed) }
    let capsMember: JSONMemberSpan
    switch soleMember(userMembers, "capabilities", path: "user.capabilities") {
    case .failure(let refusal): return .failure(refusal)
    case .success(let found):
        guard let found = found else { return .failure(.editFailed) }
        capsMember = found
    }

    let newBytes: [UInt8]
    let expectedUser: [String]?
    switch mode {
    case .addMissing:
        expectedUser = userList + missing
        newBytes = Array(bytes[..<capsMember.valueStart]) + Array(jsonStringArray(userList + missing).utf8)
            + Array(bytes[capsMember.valueEnd...])
    case .removeList:
        expectedUser = nil
        guard let index = userMembers.firstIndex(of: capsMember) else { return .failure(.editFailed) }
        newBytes = removingMember(
            bytes, members: userMembers, index: index, objectStart: userMember.valueStart,
            objectEnd: userMember.valueEnd)
    }

    // W9 and W10 on the result: it passes the daemon's shape check, the user list
    // is what was planned, and everything else parses to what it was.
    let data = Data(newBytes)
    guard case .success(let after) = parseSavedConfig(data), after.user == expectedUser,
        after.project == lists.project,
        let before = withoutUserCapabilities(saved), let rest = withoutUserCapabilities(data),
        before.isEqual(rest)
    else { return .failure(.editFailed) }
    return .success(CapabilityRepairPlan(
        mode: mode, added: missing, projectListWins: lists.project != nil, data: data))
}

// MARK: - Confirmation

/// The first sentence of each static `CAPABILITY_WARNINGS` message in
/// src/util/capabilities.ts for a capability the pane offers, up to " Remove ".
/// Pinned by test/fixtures/app-settings/capability-warnings.json.
let capabilityWarningText: [String: String] = [
    "eval": "eval is on: eval_js and poll_eval run any script in the page.",
    "byob-attach": "byob-attach is on: the agent can attach to a browser or app you already run, with your real cookies and logins.",
    "network-body": "network-body is on: network_body returns full response bodies, which can hold tokens and personal data.",
    "secrets": "secrets is on: register_secret keeps values out of tool output and types the real value into the page, but screenshots are not masked.",
    "extensions": "extensions is on: extensions_install loads Chromium extensions that can read every page in the session.",
    "stealth": "stealth is on: sessions hide signs of automation from pages, which some sites forbid in their terms.",
    "device-emulation": "device-emulation is on: emulate_bluetooth, emulate_usb and emulate_hid make pages see devices that do not exist.",
    "canvas": "canvas is on: canvas_capture reads canvas pixels and gesture_chain sends scripted pointer input.",
    "replay": "replay is on: start_recording({replay}) writes a .browx file with page DOM, network and console, as sensitive as the session.",
    "native-device": "native-device is on: ios-app and android-app sessions can install apps, launch them and send OS-level input.",
    "native-desktop": "native-desktop is on: macos-app, windows-app and linux-app sessions read and act on the desktop apps you allow, with OS-level input.",
    "self-approval": "self-approval is on: approve_actions lets the agent approve the confirmation prompts that hold its own actions.",
    "human-gate-override": "human-gate-override is on: the agent can set permission, file-picker and notification policies to allow without asking you.",
]

/// The tier paragraph on the sheet for turning a capability on (section 5.2).
func capabilityTierCopy(_ tier: CapabilityTier) -> String? {
    switch tier {
    case .standardDefault:
        return "On by default. Turning one off narrows what every connected agent can do."
    case .standard:
        return "Off by default. Every agent connected to Browxai gains the tools it turns on."
    case .highReach:
        return "High reach. Any agent connected to Browxai can use this, including one following instructions it read on a web page. Turn it on for the work you are doing and off afterwards."
    case .humanGate:
        return "Removes a check that asks you. Any agent connected to Browxai can then act without that question, including one following instructions it read on a web page. Turn it on for the work you are doing and off afterwards."
    case .needsSetup:
        return nil
    }
}

enum CapabilitySettingsChange: Equatable {
    case turnOn(String)
    case turnOff(String)
    case repairSaved(CapabilityRepairPlan)
}

struct CapabilityConfirmation: Equatable {
    let title: String
    let paragraphs: [String]
    let confirmLabel: String
    let cancelLabel: String
}

/// "a", "a and b", "a, b and c".
func spokenList(_ items: [String]) -> String {
    guard items.count > 1 else { return items.first ?? "" }
    return items.dropLast().joined(separator: ", ") + " and " + items[items.count - 1]
}

func openSessionsSentence(_ count: Int?) -> String {
    switch count {
    case nil: return "Open sessions will close."
    case 0?: return "No session is open."
    case 1?: return "1 open session will close."
    case let n?: return "\(n) open sessions will close."
    }
}

/// The paragraph that names the settings file. With `restartsDaemon` false the
/// app saves and leaves the daemon running, so the change waits for its next start.
func daemonSettingsSaveSentence(restartsDaemon: Bool, openSessions: Int?) -> String {
    let saved = "Browxai saves this in its settings file (~/" + daemonSettingsRelativePath + ", with a backup)"
    if restartsDaemon {
        return saved + " and restarts the Browxai service. " + openSessionsSentence(openSessions)
    }
    return saved + ". The Browxai service applies it the next time it starts. Open sessions stay open until then."
}

/// The sheet for one change. Nil for a capability the pane does not offer.
/// `configDisplayPath` is how the sheet names `config.json` (`~/.browxai/config.json`).
func capabilityConfirmation(
    _ change: CapabilitySettingsChange, openSessions: Int?, configDisplayPath: String = "~/.browxai/config.json",
    restartsDaemon: Bool = true
) -> CapabilityConfirmation? {
    let settingsLine = daemonSettingsSaveSentence(restartsDaemon: restartsDaemon, openSessions: openSessions)
    let andRestart = restartsDaemon ? " and restart" : ""
    switch change {
    case .turnOn(let name), .turnOff(let name):
        guard let tier = capabilityTier(name), tier.offeredInPane else { return nil }
        if case .turnOff = change {
            return CapabilityConfirmation(
                title: "Turn off \(name)?", paragraphs: [settingsLine],
                confirmLabel: "Turn off" + andRestart, cancelLabel: "Cancel")
        }
        var paragraphs: [String] = []
        if let warning = capabilityWarningText[name] { paragraphs.append(warning) }
        if tier != .standardDefault, let copy = capabilityTierCopy(tier) { paragraphs.append(copy) }
        paragraphs.append(settingsLine)
        return CapabilityConfirmation(
            title: "Turn on \(name)?", paragraphs: paragraphs,
            confirmLabel: "Turn on" + andRestart, cancelLabel: "Cancel")
    case .repairSaved(let plan):
        var paragraphs: [String]
        let title: String
        let label: String
        switch plan.mode {
        case .addMissing:
            title = "Add back what your saved config leaves out?"
            label = "Add back"
            paragraphs = [
                "Browxai adds \(spokenList(plan.added)) to user.capabilities in \(configDisplayPath), with a backup. No other setting changes."
            ]
        case .removeList:
            title = "Remove your saved capability list?"
            label = "Remove list"
            paragraphs = [
                "Browxai removes user.capabilities from \(configDisplayPath), with a backup. No other setting changes, and the saved config no longer narrows the capabilities Browxai turns on."
            ]
        }
        paragraphs.append("Every Browxai server that reads this file applies the change at its next start.")
        if plan.projectListWins {
            paragraphs.append("project.capabilities in the same file wins over the user list, so this changes nothing until that list goes.")
        }
        if restartsDaemon {
            paragraphs.append("Browxai restarts the Browxai service so it applies the change now. " + openSessionsSentence(openSessions))
        }
        return CapabilityConfirmation(
            title: title, paragraphs: paragraphs, confirmLabel: label + andRestart, cancelLabel: "Cancel")
    }
}
