// Pure presentation model for the read-only Advanced pane (RFC 0023 sections
// 1.8, 2.5, 3 and 5.5). No AppKit and no file IO.
//
// Builds the Advanced pane header and rows from:
// - `daemon-effective.json` (what the daemon started with, including its PID),
// - optional resolved store-key values from `get_config` (with `<workspace>/config.json`
//   used strictly for `user`/`project` layer attribution, never raw value fallback),
// - the current `daemon-settings.json` on disk (to flag pending changes),
// - the running daemon state (for PID staleness detection), and
// - the app's own environment (clearly labeled when no effective record exists).
//
// Security invariants:
// - Informational only and strictly read-only in Slice S6 (no Import, Export,
//   or Adopt mutations); never an enforcement input.
// - Every `.secret`, `.secretAdjacent`, or default-denied invalid entry NEVER
//   displays any raw value: its `displayValue` is strictly `strings.secretSet`
//   ("set") or `strings.secretNotSet` ("not set"), plus `(contains credentials)`
//   when URL credentials/query/fragment were stripped.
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
    /// App process environment shown only when `daemon-effective.json` is unavailable.
    case appEnvironment
    /// Neither `daemon-effective.json` nor `get_config` supplied a resolved value.
    case unknown
}

/// Configurable display labels for the Advanced pane (defaulting to English).
struct AdvancedPaneStrings: Equatable {
    let secretSet: String
    let secretNotSet: String
    let containsCredentialsSuffix: String
    let emptyValue: String
    let noneValue: String
    let unknownValue: String
    let handoffApplied: String
    let handoffFailClosed: String
    let handoffOutOfDateSuffix: String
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
    let sourceAppEnvironment: String
    let sourceUnknown: String

    func label(for source: AdvancedRowSource) -> String {
        switch source {
        case .settingsFile: return sourceSettingsFile
        case .launchEnvironment: return sourceLaunchEnvironment
        case .default: return sourceDefault
        case .savedConfigUser: return sourceSavedConfigUser
        case .savedConfigProject: return sourceSavedConfigProject
        case .launcher: return sourceLauncher
        case .failClosed: return sourceFailClosed
        case .appEnvironment: return sourceAppEnvironment
        case .unknown: return sourceUnknown
        }
    }

    static let english = AdvancedPaneStrings(
        secretSet: "set",
        secretNotSet: "not set",
        containsCredentialsSuffix: " (contains credentials)",
        emptyValue: "(not set)",
        noneValue: "None",
        unknownValue: "unknown",
        handoffApplied: "Applied",
        handoffFailClosed: "Fail-closed",
        handoffOutOfDateSuffix: " (out of date)",
        handoffNotRecorded: "Not recorded yet (start the Browxai service to record effective settings)",
        handoffUnreadable: "Effective record could not be read safely",
        handoffMalformed: "Effective record is malformed",
        sourceSettingsFile: "settings file",
        sourceLaunchEnvironment: "launch environment",
        sourceDefault: "default",
        sourceSavedConfigUser: "saved config (user)",
        sourceSavedConfigProject: "saved config (project)",
        sourceLauncher: "launcher",
        sourceFailClosed: "fail-closed",
        sourceAppEnvironment: "this app's environment (the service may differ)",
        sourceUnknown: "unknown")
}

// MARK: - Store config snapshot (`get_config` + `config.json` layer attribution only)

enum AdvancedStoreLayer: String, Equatable {
    case user
    case project
}

struct AdvancedStoreKeyValue: Equatable {
    /// Formatted effective display value strictly from `get_config` resolved output.
    /// Always nil when `get_config` did not supply a resolved value.
    let resolvedDisplay: String?
    /// True iff `get_config` returned a valid resolved snapshot containing this key.
    let hasResolvedValue: Bool
    /// Which saved layer in `config.json` explicitly sets this key, if any.
    /// Used for layer attribution only; raw values from `config.json` are never shown.
    let layer: AdvancedStoreLayer?
}

struct AdvancedStoreConfig: Equatable {
    /// True iff a valid, non-error, non-truncated `get_config` resolved snapshot was parsed.
    var hasGetConfig: Bool = false
    /// Keyed by `SettingSpec.configKey`.
    var keys: [String: AdvancedStoreKeyValue] = [:]
}

/// Format one raw Foundation JSON value from `get_config` for display.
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

/// Parse resolved store-key values strictly from `browxai call get_config` output
/// and saved layer ownership strictly from `<workspace>/config.json`.
/// Both JSON inputs are parsed through the strict duplicate-key-checking decoder
/// (`hasDuplicateJSONObjectKeys` + `parseJSONValue`), never plain `JSONSerialization`.
/// Raw values from `config.json` are NEVER returned as effective values.
func parseAdvancedStoreConfig(
    getConfigOutput: Data?,
    savedConfigData: Data?
) -> AdvancedStoreConfig {
    let configSpecs = settingSpecs.filter { $0.configKey != nil && $0.status == .settable }
    let validConfigKeys = Set(configSpecs.compactMap(\.configKey))

    var layerByKey: [String: AdvancedStoreLayer] = [:]

    if let savedData = savedConfigData,
        !hasDuplicateJSONObjectKeys(savedData),
        let savedRoot = parseJSONValue(savedData) as? [String: Any]
    {
        for (scopeName, layer) in [("user", AdvancedStoreLayer.user), ("project", AdvancedStoreLayer.project)] {
            guard let scopeObj = savedRoot[scopeName] as? [String: Any] else { continue }
            for key in scopeObj.keys where validConfigKeys.contains(key) {
                layerByKey[key] = layer
            }
        }
    }

    var hasGetConfig = false
    var resolvedByKey: [String: String?] = [:]
    if let gcData = getConfigOutput,
        !hasDuplicateJSONObjectKeys(gcData),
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
            hasGetConfig = true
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
        let hasResolved = resolvedByKey.keys.contains(k)
        let resolvedDisplay = resolvedByKey[k] ?? nil
        if layer != nil || hasResolved {
            keys[k] = AdvancedStoreKeyValue(
                resolvedDisplay: resolvedDisplay,
                hasResolvedValue: hasResolved,
                layer: layer)
        }
    }
    return AdvancedStoreConfig(hasGetConfig: hasGetConfig, keys: keys)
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
    /// Inherited environment of the app process (labeled separately when no effective record exists).
    var launchEnvironment: [String: String]
    /// Optional resolved store keys from `get_config` + layer attribution from `config.json`.
    var storeConfig: AdvancedStoreConfig?
    /// Current daemon state used to detect PID staleness on `daemon-effective.json`.
    var daemonState: DaemonState = .unknown("not checked")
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
    let daemonPid: Int32?
    let runningDaemonPid: Int32?
    let isStale: Bool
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
    let containsCredentials: Bool
    let isWarning: Bool
    let pending: Bool
}

struct AdvancedPane: Equatable {
    let header: AdvancedPaneHeader
    let notices: [String]
    let rows: [AdvancedSettingRow]
    let configReadonly: Bool
    /// An action runs, so Reload waits.
    var busy = false

    var hardLineRows: [AdvancedSettingRow] {
        rows.filter(\.isHardLine)
    }

    var settableRows: [AdvancedSettingRow] {
        rows.filter { !$0.isHardLine }
    }

    /// Settings with a value from somewhere, or one that needs attention. The pane opens on these.
    var changedSettableRows: [AdvancedSettingRow] {
        settableRows.filter {
            ($0.source != .default && $0.source != .unknown) || $0.isWarning || $0.pending || $0.containsCredentials
        }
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
        if isSecretOrAdjacent(spec) || effectiveEntry.redacted {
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
            let expected = preservedFailClosedCapabilities(inheritedRaw: inheritedVal) ?? defaultCapabilityNames
            return eff != expected
        }
        if spec.fileKey == .desktopApp {
            return effectiveEntry.value != nil
        }
        if spec.kind.contains(.widening) && spec.fileKey != .desktopPermaban {
            if let raw = inheritedVal, isInheritedValueEqualOrStricterThanDefault(spec: spec, rawEnvValue: raw) {
                return false
            }
            if isSecretOrAdjacent(spec) || effectiveEntry.redacted {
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

        if isSecretOrAdjacent(spec) || effectiveEntry.redacted {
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
            let expected: String
            if fv.isEmpty {
                expected = defaultVal ?? ""
            } else if isUrlOrOriginSpec(spec),
                case .allowed(let safeVal, _) = sanitizeAndValidateEffectiveValue(spec: spec, raw: fv)
            {
                expected = safeVal
            } else {
                expected = fv
            }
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
    let runningPid: Int32?
    let daemonIsRunning: Bool
    if case .running(let pid) = input.daemonState {
        runningPid = pid
        daemonIsRunning = true
    } else {
        runningPid = nil
        daemonIsRunning = false
    }

    let effectiveRecord: DaemonEffectiveRecord?
    let isStale: Bool
    let handoffSummary: String
    switch input.effectiveRecord {
    case .valid(let record):
        effectiveRecord = record
        if let livePid = runningPid {
            isStale = (record.daemonPid == nil || record.daemonPid != livePid)
        } else {
            isStale = false
        }
        let baseSummary: String
        switch record.settingsFile.handoffStatus {
        case .applied:
            if let sealCode = record.settingsFile.sealFailureCode {
                baseSummary = "\(strings.handoffApplied) (seal failed: \(sealCode))"
            } else {
                baseSummary = strings.handoffApplied
            }
        case .failClosed:
            let code = record.settingsFile.failClosedCode ?? "unknown"
            baseSummary = "\(strings.handoffFailClosed) (\(code))"
        }
        handoffSummary = isStale ? baseSummary + strings.handoffOutOfDateSuffix : baseSummary
    case .absent:
        effectiveRecord = nil
        isStale = daemonIsRunning
        handoffSummary = daemonIsRunning
            ? strings.handoffNotRecorded + strings.handoffOutOfDateSuffix
            : strings.handoffNotRecorded
    case .unreadable:
        effectiveRecord = nil
        isStale = daemonIsRunning
        handoffSummary = strings.handoffUnreadable
    case .malformed:
        effectiveRecord = nil
        isStale = daemonIsRunning
        handoffSummary = strings.handoffMalformed
    }

    let hasGetConfig = input.storeConfig?.hasGetConfig == true
    var rows: [AdvancedSettingRow] = []
    var activeH4Overrides: [String] = []
    var configReadonlyActive = false

    for spec in settingSpecs where isShownInAdvancedPane(spec) {
        let specRedacted = isSecretOrAdjacent(spec)
        let isHardLine = spec.status == .hardLine
        let effectiveEntry = effectiveRecord?.entries[spec.id]
        let inheritedVal = spec.env.flatMap { nonEmptyString(input.launchEnvironment[$0]) }
        let storeVal = spec.configKey.flatMap { input.storeConfig?.keys[$0] }

        var source: AdvancedRowSource
        var displayValue: String
        var isRowRedacted = specRedacted
        var containsCredentials = false
        var rawEffectiveForWarning: String? = nil

        if spec.env != nil {
            if let entry = effectiveEntry {
                source = mapEffectiveSource(entry.source)
                containsCredentials = entry.containsCredentials
                if specRedacted || entry.redacted {
                    isRowRedacted = true
                    // SECURITY: Never expose any value for secret, secret-adjacent, or default-denied entries.
                    let base = (entry.isSet == true) ? strings.secretSet : strings.secretNotSet
                    displayValue = containsCredentials ? base + strings.containsCredentialsSuffix : base
                } else {
                    rawEffectiveForWarning = entry.value
                    let base = formatNonSecretEnvValue(entry.value, spec: spec, strings: strings)
                    displayValue = containsCredentials ? base + strings.containsCredentialsSuffix : base
                }

                // Store-layer narrowing/override ONLY from live `get_config` resolved output
                // (never from raw clamp-free `config.json` values).
                if !isRowRedacted, hasGetConfig, let store = storeVal,
                    let layer = store.layer, store.hasResolvedValue
                {
                    let storeDisplay = store.resolvedDisplay ?? strings.emptyValue
                    if source == .default || storeDisplay != displayValue {
                        source = layer == .project ? .savedConfigProject : .savedConfigUser
                        displayValue = storeDisplay
                    }
                }
            } else {
                // No `daemon-effective.json` record available.
                // Prefer live `get_config` resolved output for `configKey` entries when present;
                // otherwise show this app process's own environment clearly labeled as distinct
                // from the LaunchAgent service, or "unknown" when unset.
                if !specRedacted, hasGetConfig, let store = storeVal, store.hasResolvedValue {
                    if let layer = store.layer {
                        source = layer == .project ? .savedConfigProject : .savedConfigUser
                    } else {
                        source = .default
                    }
                    displayValue = store.resolvedDisplay ?? formatNonSecretDefault(spec, strings: strings)
                    rawEffectiveForWarning = store.resolvedDisplay
                } else if let rawAppEnv = inheritedVal {
                    source = .appEnvironment
                    if specRedacted {
                        displayValue = strings.secretSet
                    } else {
                        switch sanitizeAndValidateEffectiveValue(spec: spec, raw: rawAppEnv) {
                        case .allowed(let safeVal, let hasCreds):
                            containsCredentials = hasCreds
                            rawEffectiveForWarning = safeVal
                            let base = formatNonSecretEnvValue(safeVal, spec: spec, strings: strings)
                            displayValue = hasCreds ? base + strings.containsCredentialsSuffix : base
                        case .denied(let hasCreds):
                            isRowRedacted = true
                            containsCredentials = hasCreds
                            displayValue = hasCreds
                                ? strings.secretSet + strings.containsCredentialsSuffix
                                : strings.secretSet
                        }
                    }
                } else {
                    source = .unknown
                    displayValue = strings.unknownValue
                }
            }
        } else {
            // Store-only settable key (`actionTimeoutMs`, `defaultDevice`, `defaultViewport`).
            // Effective value comes ONLY from `get_config` resolved output; `config.json`
            // provides layer attribution only. Show "unknown" when `get_config` is unavailable.
            if hasGetConfig {
                if let store = storeVal, let layer = store.layer {
                    source = layer == .project ? .savedConfigProject : .savedConfigUser
                } else {
                    source = .default
                }
                if specRedacted {
                    displayValue = (storeVal?.resolvedDisplay != nil) ? strings.secretSet : strings.secretNotSet
                } else if let store = storeVal, store.hasResolvedValue {
                    displayValue = store.resolvedDisplay ?? strings.emptyValue
                } else {
                    displayValue = formatNonSecretDefault(spec, strings: strings)
                }
            } else {
                if let store = storeVal, let layer = store.layer {
                    source = layer == .project ? .savedConfigProject : .savedConfigUser
                } else {
                    source = .unknown
                }
                displayValue = strings.unknownValue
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
                active =
                    (rawEffectiveForWarning != nil && !(rawEffectiveForWarning?.isEmpty ?? true))
                    || (isRowRedacted && effectiveEntry?.isSet == true)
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
                isRedacted: isRowRedacted,
                containsCredentials: containsCredentials,
                isWarning: isWarning,
                pending: pending))
    }

    let pendingCount = rows.filter(\.pending).count

    var notices: [String] = []
    if let record = effectiveRecord {
        if isStale, let livePid = runningPid {
            let recordedPidText = record.daemonPid.map(String.init) ?? "unknown"
            notices.append(
                "This effective settings record is out of date: the running service (PID \(livePid)) does not match the recorded launcher start (PID \(recordedPidText)). Restart the Browxai service to refresh it.")
        }
        if record.settingsFile.handoffStatus == .failClosed {
            let code = record.settingsFile.failClosedCode ?? "unknown"
            notices.append(
                "The last service start failed closed on the settings file (\(code)). Widening settings were reset to safe defaults.")
        } else if let sealCode = record.settingsFile.sealFailureCode {
            notices.append(
                "The settings seal failed at the last service start (\(sealCode)). File desktop allows and widening settings were dropped.")
        }
    } else {
        switch input.effectiveRecord {
        case .absent:
            if daemonIsRunning {
                notices.append(
                    "The Browxai service is running, but no effective settings record was found (it may have been started outside the app launcher or the launcher could not write the record). Restart the service to refresh it.")
            } else {
                notices.append(
                    "No effective settings record was found yet. Start or restart the Browxai service to record what the service runs with.")
            }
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
        daemonPid: effectiveRecord?.daemonPid,
        runningDaemonPid: runningPid,
        isStale: isStale,
        pendingCount: pendingCount)

    return AdvancedPane(
        header: header,
        notices: notices,
        rows: rows,
        configReadonly: configReadonlyActive)
}
