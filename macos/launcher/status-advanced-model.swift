// Pure presentation model for the read-only Advanced pane (RFC 0023 sections
// 1.8, 2.5, 3 and 5.5). No AppKit and no file IO.
//
// Builds the Advanced pane header and rows from:
// - `daemon-effective.json` (what the daemon started with),
// - optional store-key values from `get_config` and `<workspace>/config.json`,
// - the current `daemon-settings.json` on disk (to flag pending changes), and
// - the app's launch environment (fallback when no effective record exists yet).
//
// Security invariants:
// - Strictly read-only in Slice S6 (no Import, Export, or Adopt mutations).
// - Every `.secret` and `.secretAdjacent` entry NEVER displays any raw value:
//   its `displayValue` is strictly `strings.secretSet` ("set") or
//   `strings.secretNotSet` ("not set").
// - Every hard-line entry with `showReadOnly == false` (such as
//   `launcher.operatorToken` and Linux/Windows helper overrides) is omitted.

import Foundation

/// Source label shown for each row in the Advanced pane (RFC 0023 section 5.5).
enum AdvancedRowSource: String, CaseIterable, Equatable {
    case settingsFile
    case launchEnvironment
    case `default`
    case savedConfigUser
    case savedConfigProject
    case launcher
    case failClosed
}

/// Configurable display labels for the Advanced pane (defaulting to English).
struct AdvancedPaneStrings: Equatable {
    let secretSet: String
    let secretNotSet: String
    let emptyValue: String
    let noneValue: String
    let handoffApplied: String
    let handoffFailClosed: String
    let handoffNotRecorded: String
    let handoffUnreadable: String
    let handoffMalformed: String
    let sourceSettingsFile: String
    let sourceLaunchEnvironment: String
    let sourceDefault: String
    let sourceSavedConfigUser: String
    let sourceSavedConfigProject: String
    let sourceLauncher: String
    let sourceFailClosed: String

    func label(for source: AdvancedRowSource) -> String {
        switch source {
        case .settingsFile: return sourceSettingsFile
        case .launchEnvironment: return sourceLaunchEnvironment
        case .default: return sourceDefault
        case .savedConfigUser: return sourceSavedConfigUser
        case .savedConfigProject: return sourceSavedConfigProject
        case .launcher: return sourceLauncher
        case .failClosed: return sourceFailClosed
        }
    }

    static let english = AdvancedPaneStrings(
        secretSet: "set",
        secretNotSet: "not set",
        emptyValue: "(not set)",
        noneValue: "None",
        handoffApplied: "Applied",
        handoffFailClosed: "Fail-closed",
        handoffNotRecorded: "Not recorded yet (start the Browxai service to record effective settings)",
        handoffUnreadable: "Effective record could not be read safely",
        handoffMalformed: "Effective record is malformed",
        sourceSettingsFile: "settings file",
        sourceLaunchEnvironment: "launch environment",
        sourceDefault: "default",
        sourceSavedConfigUser: "saved config (user)",
        sourceSavedConfigProject: "saved config (project)",
        sourceLauncher: "launcher",
        sourceFailClosed: "fail-closed")
}

// MARK: - Store config snapshot (`get_config` + `config.json`)

enum AdvancedStoreLayer: String, Equatable {
    case user
    case project
}

struct AdvancedStoreKeyValue: Equatable {
    /// Formatted effective display value from `get_config` or `config.json` (nil when unset).
    let displayValue: String?
    /// Which saved layer in `config.json` explicitly sets this key, if any.
    let layer: AdvancedStoreLayer?
}

struct AdvancedStoreConfig: Equatable {
    /// Keyed by `SettingSpec.configKey`.
    var keys: [String: AdvancedStoreKeyValue] = [:]
}

/// Format one raw Foundation JSON value from `get_config` or `config.json` for display.
private func formatStoreJSONValue(_ raw: Any) -> String? {
    if raw is NSNull { return nil }
    if isJSONBool(raw), let b = raw as? Bool {
        return b ? "true" : "false"
    }
    if let num = raw as? NSNumber {
        let d = num.doubleValue
        if d.isFinite && d == floor(d) {
            return String(num.int64Value)
        }
        return num.stringValue
    }
    if let s = raw as? String {
        return s.isEmpty ? nil : s
    }
    if let arr = raw as? [Any] {
        let strings = arr.compactMap { item -> String? in
            if isJSONBool(item) || item is NSNumber { return nil }
            return item as? String
        }
        guard strings.count == arr.count else { return nil }
        return strings.isEmpty ? nil : strings.joined(separator: ", ")
    }
    if let dict = raw as? [String: Any],
        let w = dict["width"] as? NSNumber, !isJSONBool(w),
        let h = dict["height"] as? NSNumber, !isJSONBool(h)
    {
        return "\(w.intValue)x\(h.intValue)"
    }
    return nil
}

/// Parse resolved store-key values from `browxai call get_config` output and
/// saved layer ownership from `<workspace>/config.json`. Pure.
func parseAdvancedStoreConfig(
    getConfigOutput: Data?,
    savedConfigData: Data?
) -> AdvancedStoreConfig {
    let configSpecs = settingSpecs.filter { $0.configKey != nil && $0.status == .settable }
    let validConfigKeys = Set(configSpecs.compactMap(\.configKey))

    var layerByKey: [String: AdvancedStoreLayer] = [:]
    var layerValueByKey: [String: String?] = [:]

    if let savedData = savedConfigData,
        let savedRoot = parseJSONValue(savedData) as? [String: Any]
    {
        for (scopeName, layer) in [("user", AdvancedStoreLayer.user), ("project", AdvancedStoreLayer.project)] {
            guard let scopeObj = savedRoot[scopeName] as? [String: Any] else { continue }
            for (k, v) in scopeObj where validConfigKeys.contains(k) {
                layerByKey[k] = layer
                layerValueByKey[k] = formatStoreJSONValue(v)
            }
        }
    }

    var resolvedByKey: [String: String?] = [:]
    if let gcData = getConfigOutput,
        let root = parseJSONValue(gcData) as? [String: Any]
    {
        let isError: Bool
        if let err = root["isError"] {
            isError = !(isJSONBool(err) && (err as? Bool) == false)
        } else {
            isError = false
        }
        if !isError, root["truncated"] == nil,
            let body = root["data"] as? [String: Any],
            let scope = body["scope"].flatMap(jsonString), scope == "resolved",
            let config = body["config"] as? [String: Any]
        {
            for k in validConfigKeys {
                if let rawVal = config[k] {
                    resolvedByKey[k] = formatStoreJSONValue(rawVal)
                }
            }
        }
    }

    var keys: [String: AdvancedStoreKeyValue] = [:]
    for k in validConfigKeys {
        let layer = layerByKey[k]
        let display: String?
        if let fromGetConfig = resolvedByKey[k] {
            display = fromGetConfig
        } else if let fromSaved = layerValueByKey[k] {
            display = fromSaved
        } else {
            display = nil
        }
        if layer != nil || display != nil {
            keys[k] = AdvancedStoreKeyValue(displayValue: display, layer: layer)
        }
    }
    return AdvancedStoreConfig(keys: keys)
}

// MARK: - Advanced pane model

/// Read status of `daemon-effective.json` fed into `buildAdvancedPane`.
enum DaemonEffectiveRecordRead: Equatable {
    case absent
    case unreadable(String)
    case malformed
    case valid(DaemonEffectiveRecord)
}

/// Everything `buildAdvancedPane` needs to render the read-only Advanced pane.
struct AdvancedPaneInput: Equatable {
    var effectiveRecord: DaemonEffectiveRecordRead
    var currentSettings: DaemonSettingsState
    var currentSettingsLastWrite: String?
    /// Inherited environment of the app process (fallback & pending comparison).
    var launchEnvironment: [String: String]
    /// Optional resolved store keys from `get_config` + `config.json`.
    var storeConfig: AdvancedStoreConfig?
}

struct AdvancedPaneHeader: Equatable {
    let settingsFilePath: String
    let settingsVersion: String
    let lastWrite: String
    let handoffStatus: EffectiveHandoffStatus?
    let failClosedCode: String?
    let sealFailureCode: String?
    let handoffSummary: String
    let recordedAt: String?
    let pendingCount: Int
}

struct AdvancedSettingRow: Equatable {
    let id: String
    let title: String
    let envName: String?
    let configKey: String?
    let displayValue: String
    let source: AdvancedRowSource
    let sourceLabel: String
    let isHardLine: Bool
    let hardLineRule: SettingHardLineRule?
    let hardLineReason: String?
    let isReadOnly: Bool
    let isRedacted: Bool
    let isWarning: Bool
    let pending: Bool
}

struct AdvancedPane: Equatable {
    let header: AdvancedPaneHeader
    let notices: [String]
    let rows: [AdvancedSettingRow]
    let configReadonly: Bool

    var hardLineRows: [AdvancedSettingRow] {
        rows.filter(\.isHardLine)
    }

    var settableRows: [AdvancedSettingRow] {
        rows.filter { !$0.isHardLine }
    }
}

/// True for every registry entry displayed in the Advanced pane (RFC 0023 section 5.5):
/// every `settable` entry and every `hard-line` entry with `showReadOnly == true`.
func isShownInAdvancedPane(_ spec: SettingSpec) -> Bool {
    if spec.status == .settable { return true }
    if spec.status == .hardLine, spec.hardLine?.showReadOnly == true { return true }
    return false
}

// MARK: - Formatting and pending comparison helpers

private func mapEffectiveSource(_ source: EffectiveSettingSource) -> AdvancedRowSource {
    switch source {
    case .file: return .settingsFile
    case .launchEnvironment: return .launchEnvironment
    case .default: return .default
    case .failClosed: return .failClosed
    case .launcher: return .launcher
    }
}

private func formatNonSecretEnvValue(
    _ raw: String?,
    spec: SettingSpec,
    strings: AdvancedPaneStrings
) -> String {
    guard let raw = raw, !raw.isEmpty else {
        return strings.emptyValue
    }
    if spec.type == .bool {
        let lower = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if lower == "1" || lower == "true" { return "true" }
        if lower == "0" || lower == "false" { return "false" }
    }
    return raw
}

private func formatNonSecretDefault(_ spec: SettingSpec, strings: AdvancedPaneStrings) -> String {
    switch spec.defaultValue {
    case .none:
        return strings.emptyValue
    case .bool(let b):
        return b ? "true" : "false"
    case .int(let n):
        return String(n)
    case .string(let s):
        return s.isEmpty ? strings.emptyValue : s
    case .stringList(let list):
        return list.isEmpty ? strings.emptyValue : list.joined(separator: ",")
    case .emptyMap:
        return strings.emptyValue
    }
}

private func isTruthyBoolString(_ raw: String?) -> Bool {
    guard let lower = raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() else {
        return false
    }
    return lower == "1" || lower == "true"
}

private func nonEmptyString(_ raw: String?) -> String? {
    guard let s = raw, !s.isEmpty else { return nil }
    return s
}

/// Extract what `settings` (a valid `DaemonSettings`) explicitly specifies for `spec`,
/// in env-serialized form, or nil when `settings` leaves `spec` unset.
private func currentFileSerializedValue(for spec: SettingSpec, in settings: DaemonSettings) -> String? {
    if let fileKey = spec.fileKey {
        switch fileKey {
        case .capabilities:
            return settings.capabilities.map { $0.joined(separator: ",") }
        case .desktopAlwaysAllow, .desktopApps:
            if settings.desktopAlwaysAllow != nil || settings.desktopApps != nil {
                return settings.allowedDesktopIds.joined(separator: ",")
            }
            return nil
        case .desktopPermaban:
            if settings.desktopPermaban != nil {
                return settings.permabannedDesktopIds.joined(separator: ",")
            }
            return nil
        case .desktopApp:
            return settings.desktopApp
        case .axTreeApps:
            return settings.axTreeApps.map { $0.joined(separator: ",") }
        }
    }
    return settings.settings[spec.id].map(serializeSettingValueForEnv)
}

/// Strip launcher-managed capabilities (`operator-channel`, `live-view`) from a
/// comma-separated capability list so an active operator channel never triggers
/// a false-positive pending marker on `capabilities.enabled`.
private func stripLauncherCapabilities(_ csv: String?) -> [String] {
    guard let csv = csv, !csv.isEmpty else { return [] }
    return csv
        .split(separator: ",")
        .map { $0.trimmingCharacters(in: .whitespaces) }
        .filter { !$0.isEmpty && $0 != operatorChannelCapability && $0 != liveViewCapability }
}

private func isSettingPending(
    spec: SettingSpec,
    effectiveRecord: DaemonEffectiveRecord,
    effectiveEntry: EffectiveSettingEntry,
    currentSettings: DaemonSettingsState,
    launchEnvironment: [String: String]
) -> Bool {
    // Hard-line and store-only keys are never edited via `daemon-settings.json`.
    guard spec.status == .settable, let envKey = spec.env else { return false }

    let inheritedVal = nonEmptyString(launchEnvironment[envKey])
    let inheritedPresent = inheritedVal != nil
    let defaultVal = serializedDefault(for: spec)

    switch currentSettings {
    case .absent:
        if effectiveRecord.settingsFile.handoffStatus == .failClosed {
            return effectiveEntry.source == .failClosed
        }
        guard effectiveEntry.source == .file else { return false }
        if isSecretOrAdjacent(spec) {
            return (effectiveEntry.isSet ?? false) != inheritedPresent
        }
        if spec.fileKey == .capabilities {
            let eff = stripLauncherCapabilities(effectiveEntry.value)
            let expected = stripLauncherCapabilities(inheritedVal ?? defaultVal)
            return eff != expected
        }
        let expected = inheritedVal ?? defaultVal ?? ""
        return (effectiveEntry.value ?? "") != expected

    case .invalid, .unreadable:
        if effectiveRecord.settingsFile.handoffStatus == .failClosed {
            return false
        }
        if effectiveEntry.source == .file {
            return true
        }
        if spec.fileKey == .capabilities {
            let eff = stripLauncherCapabilities(effectiveEntry.value)
            return eff != defaultCapabilityNames
        }
        if spec.fileKey == .desktopApp {
            return effectiveEntry.value != nil
        }
        if spec.kind.contains(.widening) && spec.fileKey != .desktopPermaban {
            if let raw = inheritedVal, isInheritedValueEqualOrStricterThanDefault(spec: spec, rawEnvValue: raw) {
                return false
            }
            if isSecretOrAdjacent(spec) {
                return effectiveEntry.isSet == true
            }
            return (effectiveEntry.value ?? "") != (defaultVal ?? "")
        }
        return false

    case .valid(let settings):
        let fileVal = currentFileSerializedValue(for: spec, in: settings)

        if effectiveRecord.settingsFile.handoffStatus == .failClosed {
            if fileVal != nil { return true }
            return effectiveEntry.source == .failClosed
        }

        if isSecretOrAdjacent(spec) {
            let expectedSource: EffectiveSettingSource
            let expectedSet: Bool
            if let fv = fileVal {
                expectedSource = .file
                expectedSet = !fv.isEmpty
            } else if inheritedPresent {
                expectedSource = .launchEnvironment
                expectedSet = true
            } else {
                expectedSource = .default
                expectedSet = false
            }
            return effectiveEntry.source != expectedSource || (effectiveEntry.isSet ?? false) != expectedSet
        }

        if spec.fileKey == .capabilities {
            let eff = stripLauncherCapabilities(effectiveEntry.value)
            let expected = stripLauncherCapabilities(fileVal ?? inheritedVal ?? defaultVal)
            return eff != expected
        }

        if spec.fileKey == .desktopAlwaysAllow || spec.fileKey == .desktopApps {
            let inheritedApps = splitEnvDesktopList(inheritedVal)
            let fileBans = settings.permabannedDesktopIds
            let inheritedBans = splitEnvDesktopList(launchEnvironment[desktopPermabanEnvKey])
            let bannedLower = Set(unionDesktopLists(fileBans, inheritedBans).map { $0.lowercased() })
            let fileAllows = settings.allowedDesktopIds.filter { !bannedLower.contains($0.lowercased()) }
            let expected = unionDesktopLists(fileAllows, inheritedApps).joined(separator: ",")
            return (effectiveEntry.value ?? "") != expected
        }

        if spec.fileKey == .desktopPermaban {
            let inheritedBans = splitEnvDesktopList(inheritedVal)
            let fileBans = settings.permabannedDesktopIds
            if fileBans.isEmpty && effectiveEntry.source == .launcher {
                return false
            }
            let expected = unionDesktopLists(fileBans, inheritedBans).joined(separator: ",")
            return (effectiveEntry.value ?? "") != expected
        }

        if let fv = fileVal {
            let expected = fv.isEmpty ? (defaultVal ?? "") : fv
            return (effectiveEntry.value ?? "") != expected
        }

        if effectiveEntry.source == .file {
            let expected = inheritedVal ?? defaultVal ?? ""
            return (effectiveEntry.value ?? "") != expected
        }

        return false
    }
}

/// Build the complete read-only `AdvancedPane` model.
func buildAdvancedPane(
    _ input: AdvancedPaneInput,
    strings: AdvancedPaneStrings = .english
) -> AdvancedPane {
    let effectiveRecord: DaemonEffectiveRecord?
    let handoffSummary: String
    switch input.effectiveRecord {
    case .valid(let record):
        effectiveRecord = record
        switch record.settingsFile.handoffStatus {
        case .applied:
            if let sealCode = record.settingsFile.sealFailureCode {
                handoffSummary = "\(strings.handoffApplied) (seal failed: \(sealCode))"
            } else {
                handoffSummary = strings.handoffApplied
            }
        case .failClosed:
            let code = record.settingsFile.failClosedCode ?? "unknown"
            handoffSummary = "\(strings.handoffFailClosed) (\(code))"
        }
    case .absent:
        effectiveRecord = nil
        handoffSummary = strings.handoffNotRecorded
    case .unreadable:
        effectiveRecord = nil
        handoffSummary = strings.handoffUnreadable
    case .malformed:
        effectiveRecord = nil
        handoffSummary = strings.handoffMalformed
    }

    var rows: [AdvancedSettingRow] = []
    var activeH4Overrides: [String] = []
    var configReadonlyActive = false

    for spec in settingSpecs where isShownInAdvancedPane(spec) {
        let redacted = isSecretOrAdjacent(spec)
        let isHardLine = spec.status == .hardLine
        let effectiveEntry = effectiveRecord?.entries[spec.id]
        let inheritedVal = spec.env.flatMap { nonEmptyString(input.launchEnvironment[$0]) }
        let storeVal = spec.configKey.flatMap { input.storeConfig?.keys[$0] }

        var source: AdvancedRowSource
        var displayValue: String
        var rawEffectiveForWarning: String? = nil

        if let envKey = spec.env {
            if let entry = effectiveEntry {
                source = mapEffectiveSource(entry.source)
                if redacted {
                    // SECURITY: Never expose any value for secret or secret-adjacent entries.
                    displayValue = (entry.isSet == true) ? strings.secretSet : strings.secretNotSet
                } else {
                    rawEffectiveForWarning = entry.value
                    displayValue = formatNonSecretEnvValue(entry.value, spec: spec, strings: strings)
                }
            } else {
                // Fallback when daemon-effective.json is not available yet.
                if inheritedVal != nil {
                    source = .launchEnvironment
                    if redacted {
                        displayValue = strings.secretSet
                    } else {
                        rawEffectiveForWarning = inheritedVal
                        displayValue = formatNonSecretEnvValue(inheritedVal, spec: spec, strings: strings)
                    }
                } else {
                    source = .default
                    if redacted {
                        displayValue = strings.secretNotSet
                    } else {
                        rawEffectiveForWarning = serializedDefault(for: spec)
                        displayValue = formatNonSecretDefault(spec, strings: strings)
                    }
                }
            }

            // Store-layer override (e.g. `config.json` user/project narrowing a configKey).
            if !redacted, let store = storeVal, let layer = store.layer,
                let storeDisplay = store.displayValue
            {
                let storeDiffersFromEnv = storeDisplay != displayValue
                if source == .default || storeDiffersFromEnv {
                    source = layer == .project ? .savedConfigProject : .savedConfigUser
                    displayValue = storeDisplay
                }
            }
            _ = envKey
        } else {
            // Store-only settable key (`actionTimeoutMs`, `defaultDevice`, `defaultViewport`).
            if let store = storeVal {
                if let layer = store.layer {
                    source = layer == .project ? .savedConfigProject : .savedConfigUser
                } else {
                    source = .default
                }
                if redacted {
                    displayValue = store.displayValue != nil ? strings.secretSet : strings.secretNotSet
                } else {
                    displayValue = store.displayValue ?? formatNonSecretDefault(spec, strings: strings)
                }
            } else {
                source = .default
                displayValue = redacted ? strings.secretNotSet : formatNonSecretDefault(spec, strings: strings)
            }
        }

        // H4 and H5 warnings.
        var isWarning = (source == .failClosed)
        if spec.hardLine?.rule == .h5 {
            if isTruthyBoolString(rawEffectiveForWarning) {
                configReadonlyActive = true
                isWarning = true
            }
        } else if spec.hardLine?.rule == .h4 {
            let active: Bool
            if spec.type == .bool {
                active = isTruthyBoolString(rawEffectiveForWarning)
            } else {
                active = rawEffectiveForWarning != nil && !(rawEffectiveForWarning?.isEmpty ?? true)
            }
            if active {
                isWarning = true
                if let envName = spec.env {
                    activeH4Overrides.append(envName)
                }
            }
        }

        let pending: Bool
        if let record = effectiveRecord, let entry = effectiveEntry {
            pending = isSettingPending(
                spec: spec,
                effectiveRecord: record,
                effectiveEntry: entry,
                currentSettings: input.currentSettings,
                launchEnvironment: input.launchEnvironment)
        } else {
            pending = false
        }

        rows.append(
            AdvancedSettingRow(
                id: spec.id,
                title: spec.title,
                envName: spec.env,
                configKey: spec.configKey,
                displayValue: displayValue,
                source: source,
                sourceLabel: strings.label(for: source),
                isHardLine: isHardLine,
                hardLineRule: spec.hardLine?.rule,
                hardLineReason: spec.hardLine?.reason,
                isReadOnly: true,
                isRedacted: redacted,
                isWarning: isWarning,
                pending: pending))
    }

    let pendingCount = rows.filter(\.pending).count

    var notices: [String] = []
    if let record = effectiveRecord {
        if record.settingsFile.handoffStatus == .failClosed {
            let code = record.settingsFile.failClosedCode ?? "unknown"
            notices.append(
                "The last daemon start failed closed on the settings file (\(code)). Widening settings were reset to safe defaults.")
        } else if let sealCode = record.settingsFile.sealFailureCode {
            notices.append(
                "The settings seal failed at the last daemon start (\(sealCode)). File desktop allows and widening settings were dropped.")
        }
    } else {
        switch input.effectiveRecord {
        case .absent:
            notices.append(
                "No effective settings record was found yet. Start or restart the Browxai service to record what the daemon runs with.")
        case .unreadable(let why):
            notices.append("The effective settings record was left alone. \(why)")
        case .malformed:
            notices.append(
                "The effective settings record could not be parsed. Restart the Browxai service to rewrite it.")
        case .valid:
            break
        }
    }
    if configReadonlyActive {
        notices.append(
            "Read-only config store is active (BROWX_CONFIG_READONLY). Saved config edits are locked by the launch environment.")
    }
    if !activeH4Overrides.isEmpty {
        let names = activeH4Overrides.joined(separator: ", ")
        notices.append(
            "Trust override active in launch environment: \(names). These overrides are read-only and cannot be changed from Browxai.")
    }

    let settingsPath = effectiveRecord?.settingsFile.path ?? daemonSettingsDisplayPath
    let settingsVersion: String
    if let v = effectiveRecord?.settingsFile.version {
        settingsVersion = String(v)
    } else if effectiveRecord == nil, case .valid(let current) = input.currentSettings {
        settingsVersion = String(current.version)
    } else {
        settingsVersion = strings.noneValue
    }
    let lastWrite =
        effectiveRecord?.settingsFile.lastWrite
        ?? input.currentSettingsLastWrite
        ?? strings.noneValue

    let header = AdvancedPaneHeader(
        settingsFilePath: settingsPath,
        settingsVersion: settingsVersion,
        lastWrite: lastWrite,
        handoffStatus: effectiveRecord?.settingsFile.handoffStatus,
        failClosedCode: effectiveRecord?.settingsFile.failClosedCode,
        sealFailureCode: effectiveRecord?.settingsFile.sealFailureCode,
        handoffSummary: handoffSummary,
        recordedAt: effectiveRecord?.recordedAt,
        pendingCount: pendingCount)

    return AdvancedPane(
        header: header,
        notices: notices,
        rows: rows,
        configReadonly: configReadonlyActive)
}
