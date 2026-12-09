// Pure model for the launcher's effective settings record (`daemon-effective.json`,
// RFC 0023 sections 2.5 and 5.5). No AppKit and no file IO.
//
// At each daemon start, `browxai-launcher run` builds a `DaemonEffectiveRecord`
// directly from the settings handoff, inherited environment, final exec
// environment, and operator channel decision, then writes it beside
// `daemon-settings.json` through the W1-W4 safe writer at mode 0600
// (`status-effective-record-io.swift`).
//
// Security invariants:
// - The daemon never reads `daemon-effective.json` and no tool resolves to it.
// - Every registry entry whose `kind` contains `.secret` or `.secretAdjacent`
//   NEVER serializes or stores its value: it emits only `set: true|false` and
//   its `source`. This is enforced both in `buildDaemonEffectiveRecord` and
//   defensively again inside `encodeDaemonEffectiveRecord` and
//   `parseDaemonEffectiveRecord`.
// - `failClosedCode` and `sealFailureCode` hold only stable, value-free codes,
//   never raw file contents, paths, bundle ids, origins, or secrets.

import Foundation

let daemonEffectiveFileName = "daemon-effective.json"
/// Relative to the home directory, beside `daemon-settings.json`.
let daemonEffectiveRelativePath = "Library/Application Support/Browxai/" + daemonEffectiveFileName
let daemonEffectiveDisplayPath = "~/" + daemonEffectiveRelativePath
let daemonEffectiveVersion = 1
/// Bounded read/write size for `daemon-effective.json` (512 KiB).
let maxDaemonEffectiveBytes = 512 * 1024

func daemonEffectivePath(home: String) -> String {
    home + "/" + daemonEffectiveRelativePath
}

/// True when a registry entry carries a secret or secret-adjacent value whose
/// content must never appear in `daemon-effective.json` or the Advanced pane.
func isSecretOrAdjacent(_ spec: SettingSpec) -> Bool {
    spec.kind.contains(.secret) || spec.kind.contains(.secretAdjacent)
}

/// Source recorded per env-backed registry entry in `daemon-effective.json`.
enum EffectiveSettingSource: String, CaseIterable, Equatable {
    case file = "file"
    case launchEnvironment = "launch-environment"
    case `default` = "default"
    case failClosed = "fail-closed"
    case launcher = "launcher"
}

/// Handoff outcome of the last daemon start recorded in `daemon-effective.json`.
enum EffectiveHandoffStatus: String, CaseIterable, Equatable {
    case applied = "applied"
    case failClosed = "fail-closed"
}

/// Metadata about `daemon-settings.json` at the moment the daemon started.
struct EffectiveSettingsFileMetadata: Equatable {
    /// Display path (e.g. `~/Library/Application Support/Browxai/daemon-settings.json`).
    let path: String
    /// Settings file schema version (1 or 2) when valid, else nil.
    let version: Int?
    /// UTC ISO-8601 modification timestamp (`YYYY-MM-DDTHH:MM:SSZ`) of the settings file, or nil.
    let lastWrite: String?
    /// `applied` (valid file or no file) or `fail-closed` (invalid or unreadable file).
    let handoffStatus: EffectiveHandoffStatus
    /// Value-free reason code when `handoffStatus == .failClosed`, else nil.
    let failClosedCode: String?
    /// Value-free reason code when the desktop lists HMAC seal failed on a valid file, else nil.
    let sealFailureCode: String?
}

/// Effective value record for one env-backed registry id.
struct EffectiveSettingEntry: Equatable {
    let id: String
    let source: EffectiveSettingSource
    /// True for `.secret` and `.secretAdjacent` entries.
    let redacted: Bool
    /// Serialized effective env value for non-redacted entries (nil when unset or redacted).
    let value: String?
    /// Presence indicator for redacted entries (`true` when non-empty in final env, `false` otherwise).
    /// Nil for non-redacted entries.
    let isSet: Bool?
}

/// Complete snapshot written to `daemon-effective.json` at daemon start.
struct DaemonEffectiveRecord: Equatable {
    let version: Int
    /// UTC ISO-8601 timestamp (`YYYY-MM-DDTHH:MM:SSZ`) when this record was built.
    let recordedAt: String
    let settingsFile: EffectiveSettingsFileMetadata
    /// Keyed by registry `id` for every env-backed `.settable` and `.hardLine` entry.
    let entries: [String: EffectiveSettingEntry]
}

/// Canonical env-serialized form of a registry entry's `defaultValue`, or nil when
/// the registry default is unset (`SettingDefault.none`).
func serializedDefault(for spec: SettingSpec) -> String? {
    switch spec.defaultValue {
    case .none:
        return nil
    case .bool(let b):
        return b ? "1" : "0"
    case .int(let n):
        return String(n)
    case .string(let s):
        return s
    case .stringList(let list):
        return list.isEmpty ? nil : list.joined(separator: ",")
    case .emptyMap:
        return nil
    }
}

/// True when `spec` is an env-backed entry recorded in `daemon-effective.json`.
func isRecordedInEffectiveFile(_ spec: SettingSpec) -> Bool {
    guard spec.env != nil else { return false }
    return spec.status == .settable || spec.status == .hardLine
}

private func nonEmptyEnvValue(_ env: [String: String], key: String) -> String? {
    guard let raw = env[key], !raw.isEmpty else { return nil }
    return raw
}

/// Determine the `EffectiveSettingSource` for a single env-backed registry spec.
private func effectiveSource(
    for spec: SettingSpec,
    envKey: String,
    handoff: DaemonSettingsHandoff,
    inheritedEnvironment: [String: String],
    finalEnvironment: [String: String],
    operatorHandoff: OperatorHandoffDecision?,
    socketFromInheritedEnv: Bool
) -> EffectiveSettingSource {
    let inheritedPresent = nonEmptyEnvValue(inheritedEnvironment, key: envKey) != nil
    let finalPresent = nonEmptyEnvValue(finalEnvironment, key: envKey) != nil

    // H1 and H2 launcher-owned hard lines.
    if spec.id == "launcher.socket" {
        if finalPresent {
            return socketFromInheritedEnv ? .launchEnvironment : .launcher
        }
        return .default
    }
    if spec.id == "launcher.operatorSocket" || spec.id == "launcher.operatorToken" {
        if case .addChannel = operatorHandoff, finalPresent {
            return .launcher
        }
        return finalPresent ? .launcher : .default
    }

    // Other hard lines (H3, H4, H5).
    if spec.status == .hardLine {
        if case .failClosed = handoff, spec.kind.contains(.widening), !finalPresent {
            return .failClosed
        }
        return finalPresent ? .launchEnvironment : .default
    }

    // Settable env-backed entries.
    switch handoff {
    case .noFile(let mirrored):
        if spec.fileKey == .desktopPermaban {
            if inheritedPresent { return .launchEnvironment }
            if !mirrored.isEmpty && finalPresent { return .launcher }
            return .default
        }
        if spec.fileKey == .capabilities {
            if inheritedPresent { return .launchEnvironment }
            if finalPresent { return .launcher }
            return .default
        }
        return finalPresent ? .launchEnvironment : .default

    case .failClosed(_, let mirrored):
        if spec.fileKey == .capabilities {
            return .failClosed
        }
        if spec.fileKey == .desktopApp {
            return .failClosed
        }
        if spec.fileKey == .desktopPermaban {
            if inheritedPresent { return .launchEnvironment }
            if !mirrored.isEmpty && finalPresent { return .launcher }
            return .default
        }
        if spec.kind.contains(.widening) {
            return finalPresent ? .launchEnvironment : .failClosed
        }
        return finalPresent ? .launchEnvironment : .default

    case .apply(let settings, let seal, let mirrored):
        if let fileKey = spec.fileKey {
            switch fileKey {
            case .capabilities:
                if settings.capabilities != nil { return .file }
                if inheritedPresent { return .launchEnvironment }
                if finalPresent { return .launcher }
                return .default
            case .desktopAlwaysAllow, .desktopApps:
                let fileHasAllows = settings.desktopAlwaysAllow != nil || settings.desktopApps != nil
                if fileHasAllows {
                    if seal.allowsFileDesktopAllows { return .file }
                    return finalPresent ? .launchEnvironment : .failClosed
                }
                return finalPresent ? .launchEnvironment : .default
            case .desktopPermaban:
                if settings.desktopPermaban != nil && !settings.permabannedDesktopIds.isEmpty {
                    return .file
                }
                if inheritedPresent { return .launchEnvironment }
                if !mirrored.isEmpty && finalPresent { return .launcher }
                return .default
            case .desktopApp:
                if settings.desktopApp != nil {
                    if seal.allowsFileDesktopAllows && finalPresent { return .file }
                    if !seal.allowsFileDesktopAllows {
                        return finalPresent ? .launchEnvironment : .failClosed
                    }
                    return .failClosed
                }
                return finalPresent ? .launchEnvironment : .default
            case .axTreeApps:
                if settings.axTreeApps != nil {
                    if seal.allowsFileDesktopAllows { return .file }
                    return finalPresent ? .launchEnvironment : .failClosed
                }
                return finalPresent ? .launchEnvironment : .default
            }
        }

        // Version 2 `"settings"` entry (`spec.fileKey == nil`).
        if let fileValue = settings.settings[spec.id] {
            let blockedBySeal =
                (settingRequiresVerifiedSeal(spec: spec, value: fileValue) && seal != .verified)
                || (spec.id == "desktop.axEnhancedApps" && seal != .verified)
            if blockedBySeal {
                return finalPresent ? .launchEnvironment : .failClosed
            }
            return .file
        }
        return finalPresent ? .launchEnvironment : .default
    }
}

/// Build the complete `DaemonEffectiveRecord` for one daemon start.
/// Pure function: takes the handoff result, inherited env, final env, and metadata.
func buildDaemonEffectiveRecord(
    handoff: DaemonSettingsHandoff,
    inheritedEnvironment: [String: String],
    finalEnvironment: [String: String],
    operatorHandoff: OperatorHandoffDecision? = nil,
    socketFromInheritedEnv: Bool = false,
    settingsFilePath: String = daemonSettingsDisplayPath,
    settingsFileLastWrite: String? = nil,
    recordedAt: Date = Date()
) -> DaemonEffectiveRecord {
    let settingsMeta: EffectiveSettingsFileMetadata
    switch handoff {
    case .noFile:
        settingsMeta = EffectiveSettingsFileMetadata(
            path: settingsFilePath,
            version: nil,
            lastWrite: nil,
            handoffStatus: .applied,
            failClosedCode: nil,
            sealFailureCode: nil)
    case .apply(let settings, let seal, _):
        var sealCode: String? = nil
        if case .failed(let reason) = seal {
            sealCode = reason.rawValue
        }
        settingsMeta = EffectiveSettingsFileMetadata(
            path: settingsFilePath,
            version: settings.version,
            lastWrite: settingsFileLastWrite,
            handoffStatus: .applied,
            failClosedCode: nil,
            sealFailureCode: sealCode)
    case .failClosed(let code, _):
        settingsMeta = EffectiveSettingsFileMetadata(
            path: settingsFilePath,
            version: nil,
            lastWrite: settingsFileLastWrite,
            handoffStatus: .failClosed,
            failClosedCode: code,
            sealFailureCode: nil)
    }

    var entries: [String: EffectiveSettingEntry] = [:]
    for spec in settingSpecs where isRecordedInEffectiveFile(spec) {
        guard let envKey = spec.env else { continue }
        let source = effectiveSource(
            for: spec,
            envKey: envKey,
            handoff: handoff,
            inheritedEnvironment: inheritedEnvironment,
            finalEnvironment: finalEnvironment,
            operatorHandoff: operatorHandoff,
            socketFromInheritedEnv: socketFromInheritedEnv)
        let redacted = isSecretOrAdjacent(spec)
        let finalValue = nonEmptyEnvValue(finalEnvironment, key: envKey)

        if redacted {
            // SECURITY: Never copy or store the value for secret or secret-adjacent entries.
            entries[spec.id] = EffectiveSettingEntry(
                id: spec.id,
                source: source,
                redacted: true,
                value: nil,
                isSet: finalValue != nil)
        } else {
            let effectiveVal: String?
            if let v = finalValue {
                effectiveVal = v
            } else if source == .file {
                // File explicitly cleared a list/map to empty (serialized env string is "").
                effectiveVal = serializedDefault(for: spec)
            } else {
                effectiveVal = serializedDefault(for: spec)
            }
            entries[spec.id] = EffectiveSettingEntry(
                id: spec.id,
                source: source,
                redacted: false,
                value: effectiveVal,
                isSet: nil)
        }
    }

    return DaemonEffectiveRecord(
        version: daemonEffectiveVersion,
        recordedAt: formatDesktopTimestamp(recordedAt),
        settingsFile: settingsMeta,
        entries: entries)
}

// MARK: - Canonical deterministic JSON encoding and strict parsing

private func jsonOptionalString(_ value: String?) -> String {
    guard let s = value else { return "null" }
    return jsonStringLiteral(s)
}

private func jsonOptionalInt(_ value: Int?) -> String {
    guard let n = value else { return "null" }
    return String(n)
}

/// Deterministic canonical JSON encoding of `DaemonEffectiveRecord` with sorted keys.
/// Enforces redaction defensively: any entry whose registry spec is `.secret` or
/// `.secretAdjacent` (or whose `redacted` flag is true) emits ONLY `set` and `source`.
func encodeDaemonEffectiveRecord(_ record: DaemonEffectiveRecord) -> Data {
    var lines: [String] = ["{"]

    // 1. "entries" (sorted by registry id)
    let sortedIds = record.entries.keys.sorted()
    if sortedIds.isEmpty {
        lines.append("  \"entries\": {},")
    } else {
        lines.append("  \"entries\": {")
        for (idx, id) in sortedIds.enumerated() {
            let entry = record.entries[id]!
            let specRedacted = settingSpec(id: id).map(isSecretOrAdjacent) ?? false
            let mustRedact = entry.redacted || specRedacted
            let comma = idx + 1 < sortedIds.count ? "," : ""
            if mustRedact {
                let isSet = entry.isSet ?? (entry.value != nil && !(entry.value?.isEmpty ?? true))
                lines.append(
                    "    \(jsonStringLiteral(id)): { \"set\": \(isSet ? "true" : "false"), \"source\": \(jsonStringLiteral(entry.source.rawValue)) }\(comma)"
                )
            } else {
                lines.append(
                    "    \(jsonStringLiteral(id)): { \"source\": \(jsonStringLiteral(entry.source.rawValue)), \"value\": \(jsonOptionalString(entry.value)) }\(comma)"
                )
            }
        }
        lines.append("  },")
    }

    // 2. "recordedAt"
    lines.append("  \"recordedAt\": \(jsonStringLiteral(record.recordedAt)),")

    // 3. "settingsFile" (sorted keys)
    let meta = record.settingsFile
    lines.append("  \"settingsFile\": {")
    lines.append("    \"failClosedCode\": \(jsonOptionalString(meta.failClosedCode)),")
    lines.append("    \"handoffStatus\": \(jsonStringLiteral(meta.handoffStatus.rawValue)),")
    lines.append("    \"lastWrite\": \(jsonOptionalString(meta.lastWrite)),")
    lines.append("    \"path\": \(jsonStringLiteral(meta.path)),")
    lines.append("    \"sealFailureCode\": \(jsonOptionalString(meta.sealFailureCode)),")
    lines.append("    \"version\": \(jsonOptionalInt(meta.version))")
    lines.append("  },")

    // 4. "version"
    lines.append("  \"version\": \(record.version)")
    lines.append("}")
    return Data((lines.joined(separator: "\n") + "\n").utf8)
}

private func parseOptionalJSONString(_ raw: Any?) -> (ok: Bool, value: String?) {
    guard let raw = raw else { return (true, nil) }
    if raw is NSNull { return (true, nil) }
    guard let s = jsonString(raw) else { return (false, nil) }
    return (true, s)
}

private func parseOptionalJSONInt(_ raw: Any?) -> (ok: Bool, value: Int?) {
    guard let raw = raw else { return (true, nil) }
    if raw is NSNull { return (true, nil) }
    guard let num = raw as? NSNumber, !isJSONBool(num) else { return (false, nil) }
    let d = num.doubleValue
    guard d.isFinite, d == floor(d) else { return (false, nil) }
    return (true, Int(d))
}

/// Strictly parse `daemon-effective.json` bytes back into a `DaemonEffectiveRecord`.
/// Returns nil on malformed JSON, unsupported version, or invalid field types.
func parseDaemonEffectiveRecord(_ data: Data) -> DaemonEffectiveRecord? {
    guard data.count <= maxDaemonEffectiveBytes,
        !hasDuplicateJSONObjectKeys(data),
        let root = parseJSONValue(data) as? [String: Any]
    else { return nil }

    let versionCheck = parseOptionalJSONInt(root["version"])
    guard versionCheck.ok, let version = versionCheck.value, version == daemonEffectiveVersion else {
        return nil
    }
    guard let recordedAt = root["recordedAt"].flatMap(jsonString), !recordedAt.isEmpty else {
        return nil
    }
    guard let metaObj = root["settingsFile"] as? [String: Any],
        let metaPath = metaObj["path"].flatMap(jsonString), !metaPath.isEmpty,
        let handoffRaw = metaObj["handoffStatus"].flatMap(jsonString),
        let handoffStatus = EffectiveHandoffStatus(rawValue: handoffRaw)
    else { return nil }

    let metaVersion = parseOptionalJSONInt(metaObj["version"])
    let metaLastWrite = parseOptionalJSONString(metaObj["lastWrite"])
    let metaFailCode = parseOptionalJSONString(metaObj["failClosedCode"])
    let metaSealCode = parseOptionalJSONString(metaObj["sealFailureCode"])
    guard metaVersion.ok, metaLastWrite.ok, metaFailCode.ok, metaSealCode.ok else { return nil }

    let meta = EffectiveSettingsFileMetadata(
        path: metaPath,
        version: metaVersion.value,
        lastWrite: metaLastWrite.value,
        handoffStatus: handoffStatus,
        failClosedCode: metaFailCode.value,
        sealFailureCode: metaSealCode.value)

    guard let rawEntries = root["entries"] as? [String: Any] else { return nil }
    var entries: [String: EffectiveSettingEntry] = [:]
    for (id, rawEntry) in rawEntries {
        guard let obj = rawEntry as? [String: Any],
            let sourceRaw = obj["source"].flatMap(jsonString),
            let source = EffectiveSettingSource(rawValue: sourceRaw)
        else { return nil }

        let specRedacted = settingSpec(id: id).map(isSecretOrAdjacent) ?? false
        if specRedacted || obj["set"] != nil {
            guard let setRaw = obj["set"], isJSONBool(setRaw), let isSet = setRaw as? Bool else {
                return nil
            }
            // SECURITY: Ignore any unexpected "value" key on redacted entries.
            entries[id] = EffectiveSettingEntry(
                id: id, source: source, redacted: true, value: nil, isSet: isSet)
        } else {
            let valCheck = parseOptionalJSONString(obj["value"])
            guard valCheck.ok else { return nil }
            entries[id] = EffectiveSettingEntry(
                id: id, source: source, redacted: false, value: valCheck.value, isSet: nil)
        }
    }

    return DaemonEffectiveRecord(
        version: version,
        recordedAt: recordedAt,
        settingsFile: meta,
        entries: entries)
}
