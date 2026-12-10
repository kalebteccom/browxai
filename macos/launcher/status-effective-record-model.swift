// Pure model for the launcher's effective settings record (`daemon-effective.json`,
// RFC 0023 sections 2.5 and 5.5). No AppKit and no file IO.
//
// At each daemon start, `browxai-launcher run` builds a `DaemonEffectiveRecord`
// directly from the settings handoff, inherited environment, final exec
// environment, launcher PID, and operator channel decision, then writes it
// beside `daemon-settings.json` through the W1-W4 safe writer at mode 0600
// (`status-effective-record-io.swift`).
//
// Security invariants:
// - `daemon-effective.json` is strictly informational and NEVER an enforcement
//   input. The daemon never reads it and no tool resolves to it.
// - Every registry entry whose `kind` contains `.secret` or `.secretAdjacent`
//   NEVER serializes or stores its value: it emits only `set: true|false` and
//   its `source`. This is enforced in `buildDaemonEffectiveRecord`,
//   `encodeDaemonEffectiveRecord`, and `parseDaemonEffectiveRecord`.
// - Every URL / origin-list / endpoint value strips userinfo (`user:pass@`),
//   query (`?...`), and fragment (`#...`) before recording (keeping only
//   scheme + host[:port] + path) and sets `containsCredentials: true` when any
//   of those components were stripped.
// - Default-deny on invalid values: any env/setting value that fails its
//   registry entry's strict validator (or cannot be safely parsed/sanitized)
//   is NEVER recorded verbatim; it emits only `set: true` (no `value` key).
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

/// True when a registry entry holds a URL, endpoint, or origin list whose
/// userinfo, query, and fragment must be stripped before display or recording.
func isUrlOrOriginSpec(_ spec: SettingSpec) -> Bool {
    spec.type == .url || spec.type == .originList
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
    /// True for `.secret`, `.secretAdjacent`, or default-denied invalid values
    /// where only `set: true|false` is recorded (never a raw value).
    let redacted: Bool
    /// Serialized (and URL-sanitized) effective env value for validated non-redacted
    /// entries. Always nil when `redacted == true`.
    let value: String?
    /// Presence indicator for redacted / default-denied entries (`true` when non-empty
    /// in final env, `false` otherwise). Nil for non-redacted entries.
    let isSet: Bool?
    /// True when userinfo (`user:pass@`), query (`?...`), or fragment (`#...`) was
    /// stripped from a URL / origin-list / endpoint value before recording.
    let containsCredentials: Bool

    init(
        id: String,
        source: EffectiveSettingSource,
        redacted: Bool,
        value: String?,
        isSet: Bool?,
        containsCredentials: Bool = false
    ) {
        self.id = id
        self.source = source
        self.redacted = redacted
        self.value = redacted ? nil : value
        self.isSet = redacted ? (isSet ?? false) : nil
        self.containsCredentials = containsCredentials
    }
}

/// Complete snapshot written to `daemon-effective.json` at daemon start.
struct DaemonEffectiveRecord: Equatable {
    let version: Int
    /// PID of the launcher/daemon process (`getpid()` before `execve`, which preserves PID).
    let daemonPid: Int32?
    /// Milliseconds since Unix epoch when the daemon launch record was created.
    let daemonStartedAtEpochMs: Int64?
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

// MARK: - URL/endpoint sanitization and default-deny validation

private func hasUnsafeControlScalar(_ s: String) -> Bool {
    for scalar in s.unicodeScalars {
        let c = scalar.value
        if c <= 0x1F || c == 0x7F || (c >= 0x80 && c <= 0x9F) { return true }
        if c == 0x2028 || c == 0x2029 { return true }
        if c == 0x061C || c == 0x200E || c == 0x200F
            || (c >= 0x202A && c <= 0x202E)
            || (c >= 0x2066 && c <= 0x2069)
            || (c >= 0x200B && c <= 0x200D)
            || c == 0xFEFF
        {
            return true
        }
    }
    return false
}

private func isAsciiScheme(_ s: String) -> Bool {
    let scalars = Array(s.unicodeScalars)
    guard let first = scalars.first else { return false }
    let fv = first.value
    guard (fv >= 0x41 && fv <= 0x5A) || (fv >= 0x61 && fv <= 0x7A) else { return false }
    for sc in scalars.dropFirst() {
        let v = sc.value
        let ok =
            (v >= 0x41 && v <= 0x5A) || (v >= 0x61 && v <= 0x7A)
            || (v >= 0x30 && v <= 0x39) || v == 0x2B || v == 0x2D || v == 0x2E
        if !ok { return false }
    }
    return true
}

/// Strip userinfo (`user:pass@`), query (`?...`), and fragment (`#...`) from a
/// single URL/endpoint/origin string, retaining only `scheme://host[:port][path]`.
/// Returns nil if the input is not a cleanly parseable URL with a non-empty host.
func sanitizeEffectiveUrlString(_ raw: String) -> (sanitized: String, strippedSensitive: Bool)? {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty, trimmed.utf16.count <= maxSettingStringLength,
        !hasUnsafeControlScalar(trimmed),
        !trimmed.contains("\\"),
        let sep = trimmed.range(of: "://")
    else { return nil }

    let scheme = String(trimmed[..<sep.lowerBound])
    guard isAsciiScheme(scheme) else { return nil }

    var rest = String(trimmed[sep.upperBound...])
    var stripped = false

    // Strip fragment `#...` first, then query `?...`.
    if let hashIdx = rest.firstIndex(of: "#") {
        stripped = true
        rest = String(rest[..<hashIdx])
    }
    if let qIdx = rest.firstIndex(of: "?") {
        stripped = true
        rest = String(rest[..<qIdx])
    }

    let authority: String
    let path: String
    if let slashIdx = rest.firstIndex(of: "/") {
        authority = String(rest[..<slashIdx])
        path = String(rest[slashIdx...])
    } else {
        authority = rest
        path = ""
    }

    let hostPort: String
    if let atIdx = authority.lastIndex(of: "@") {
        stripped = true
        hostPort = String(authority[authority.index(after: atIdx)...])
    } else {
        hostPort = authority
    }

    guard !hostPort.isEmpty,
        !hostPort.unicodeScalars.contains(where: { CharacterSet.whitespacesAndNewlines.contains($0) }),
        !hostPort.contains("@")
    else { return nil }

    // Reject path containing whitespace.
    guard !path.unicodeScalars.contains(where: { CharacterSet.whitespacesAndNewlines.contains($0) })
    else { return nil }

    return (sanitized: "\(scheme.lowercased())://\(hostPort)\(path)", strippedSensitive: stripped)
}

/// Result of sanitizing and validating a single non-secret env value under default-deny.
enum SanitizedEffectiveValue: Equatable {
    case allowed(value: String, containsCredentials: Bool)
    /// Value failed strict validation or URL parsing: emit only `set: true`, never raw text.
    case denied(containsCredentials: Bool)
}

private func parseStrictWholeEnvIntForEffective(_ raw: String) -> Int? {
    let trimmed = raw.trimmingCharacters(in: .whitespaces)
    guard !trimmed.isEmpty,
        trimmed.unicodeScalars.allSatisfy({ $0.value >= 0x30 && $0.value <= 0x39 }),
        let n = Int(trimmed), n >= 0
    else { return nil }
    return n
}

private func effectiveValidatorName(for spec: SettingSpec) -> String? {
    if let v = spec.validator { return v }
    // Hard-line non-secret path/bool entries without an explicit registry validator name.
    if spec.status == .hardLine {
        if spec.type == .path { return "absolute-path" }
        if spec.type == .bool { return "bool-flag" }
    }
    return nil
}

/// Validate a non-secret env string against its registry spec's strict validator.
private func isValidEffectiveEnvString(spec: SettingSpec, raw: String) -> Bool {
    guard !hasUnsafeControlScalar(raw), raw.utf16.count <= maxSettingStringLength else {
        return false
    }

    // Special case: `capabilities.enabled` may legally include launcher-added
    // `operator-channel` / `live-view` alongside settable capabilities.
    if spec.id == "capabilities.enabled" {
        let items = raw.split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
        guard !items.isEmpty, items.count <= capabilityTierTable.count else { return false }
        let known = Set(capabilityTierTable.map(\.name))
        var seen = Set<String>()
        for item in items {
            guard known.contains(item), seen.insert(item).inserted else { return false }
        }
        return true
    }

    guard let validator = effectiveValidatorName(for: spec) else {
        return false
    }

    let rawJSON: Any
    switch spec.type {
    case .bool:
        let lower = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if lower == "1" || lower == "true" {
            rawJSON = NSNumber(value: true)
        } else if lower == "0" || lower == "false" {
            rawJSON = NSNumber(value: false)
        } else {
            return false
        }
    case .int:
        guard let n = parseStrictWholeEnvIntForEffective(raw) else { return false }
        rawJSON = NSNumber(value: n)
    case .string, .enum, .path, .url:
        rawJSON = raw
    case .list, .bundleIdList, .originList, .schemeList, .nameList:
        let items = raw.split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
        rawJSON = items
    case .map:
        return false
    }

    if case .valid = validateSettingJSONValue(validator: validator, raw: rawJSON) {
        return true
    }
    return false
}

/// Sanitize and validate one non-secret effective env value.
/// - For URL / origin-list / endpoint types: strips userinfo, query, and fragment first,
///   then validates the sanitized form strictly. If parsing or validation fails, returns
///   `.denied(containsCredentials: stripped)`.
/// - For all other non-secret types: validates strictly against the registry validator;
///   any invalid value returns `.denied(containsCredentials: false)`.
func sanitizeAndValidateEffectiveValue(spec: SettingSpec, raw: String) -> SanitizedEffectiveValue {
    if isUrlOrOriginSpec(spec) {
        if spec.type == .originList {
            let parts = raw.split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
            guard !parts.isEmpty else { return .denied(containsCredentials: false) }
            var sanitizedParts: [String] = []
            var anyStripped = false
            for part in parts {
                guard let cleaned = sanitizeEffectiveUrlString(part) else {
                    return .denied(containsCredentials: anyStripped || part.contains("@") || part.contains("?"))
                }
                if cleaned.strippedSensitive { anyStripped = true }
                sanitizedParts.append(cleaned.sanitized)
            }
            let joined = sanitizedParts.joined(separator: ",")
            if isValidEffectiveEnvString(spec: spec, raw: joined) {
                return .allowed(value: joined, containsCredentials: anyStripped)
            }
            return .denied(containsCredentials: anyStripped)
        } else {
            guard let cleaned = sanitizeEffectiveUrlString(raw) else {
                return .denied(containsCredentials: raw.contains("@") || raw.contains("?"))
            }
            if isValidEffectiveEnvString(spec: spec, raw: cleaned.sanitized) {
                return .allowed(value: cleaned.sanitized, containsCredentials: cleaned.strippedSensitive)
            }
            return .denied(containsCredentials: cleaned.strippedSensitive)
        }
    }

    if isValidEffectiveEnvString(spec: spec, raw: raw) {
        return .allowed(value: raw, containsCredentials: false)
    }
    return .denied(containsCredentials: false)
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
            if preservedFailClosedCapabilities(inheritedRaw: inheritedEnvironment[envKey]) != nil {
                return .launchEnvironment
            }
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
/// Pure function: takes the handoff result, inherited env, final env, PID, and metadata.
func buildDaemonEffectiveRecord(
    handoff: DaemonSettingsHandoff,
    inheritedEnvironment: [String: String],
    finalEnvironment: [String: String],
    operatorHandoff: OperatorHandoffDecision? = nil,
    socketFromInheritedEnv: Bool = false,
    settingsFilePath: String = daemonSettingsDisplayPath,
    settingsFileLastWrite: String? = nil,
    daemonPid: Int32? = nil,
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
        let finalValue = nonEmptyEnvValue(finalEnvironment, key: envKey)

        if isSecretOrAdjacent(spec) {
            // SECURITY: Never copy or store the value for secret or secret-adjacent entries.
            entries[spec.id] = EffectiveSettingEntry(
                id: spec.id,
                source: source,
                redacted: true,
                value: nil,
                isSet: finalValue != nil,
                containsCredentials: false)
        } else if let raw = finalValue {
            switch sanitizeAndValidateEffectiveValue(spec: spec, raw: raw) {
            case .allowed(let safeVal, let hasCreds):
                entries[spec.id] = EffectiveSettingEntry(
                    id: spec.id,
                    source: source,
                    redacted: false,
                    value: safeVal,
                    isSet: nil,
                    containsCredentials: hasCreds)
            case .denied(let hasCreds):
                // SECURITY (default-deny): invalid or unsanitizable values never store raw text.
                entries[spec.id] = EffectiveSettingEntry(
                    id: spec.id,
                    source: source,
                    redacted: true,
                    value: nil,
                    isSet: true,
                    containsCredentials: hasCreds)
            }
        } else {
            entries[spec.id] = EffectiveSettingEntry(
                id: spec.id,
                source: source,
                redacted: false,
                value: serializedDefault(for: spec),
                isSet: nil,
                containsCredentials: false)
        }
    }

    let epochMs = Int64((recordedAt.timeIntervalSince1970 * 1000.0).rounded())
    return DaemonEffectiveRecord(
        version: daemonEffectiveVersion,
        daemonPid: daemonPid,
        daemonStartedAtEpochMs: epochMs,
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

private func jsonOptionalInt64(_ value: Int64?) -> String {
    guard let n = value else { return "null" }
    return String(n)
}

/// Deterministic canonical JSON encoding of `DaemonEffectiveRecord` with sorted keys.
/// Enforces redaction defensively: any entry whose registry spec is `.secret` or
/// `.secretAdjacent`, or whose `redacted` flag is true, emits ONLY `set` and `source`
/// (plus `containsCredentials: true` when applicable), never `value`.
func encodeDaemonEffectiveRecord(_ record: DaemonEffectiveRecord) -> Data {
    var lines: [String] = ["{"]

    // 1. "daemonPid"
    lines.append("  \"daemonPid\": \(jsonOptionalInt(record.daemonPid.map(Int.init))),")

    // 2. "daemonStartedAtEpochMs"
    lines.append("  \"daemonStartedAtEpochMs\": \(jsonOptionalInt64(record.daemonStartedAtEpochMs)),")

    // 3. "entries" (sorted by registry id)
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
            var fields: [String] = []
            if entry.containsCredentials {
                fields.append("\"containsCredentials\": true")
            }
            if mustRedact {
                let isSet = entry.isSet ?? (entry.value != nil && !(entry.value?.isEmpty ?? true))
                fields.append("\"set\": \(isSet ? "true" : "false")")
                fields.append("\"source\": \(jsonStringLiteral(entry.source.rawValue))")
            } else {
                fields.append("\"source\": \(jsonStringLiteral(entry.source.rawValue))")
                fields.append("\"value\": \(jsonOptionalString(entry.value))")
            }
            lines.append("    \(jsonStringLiteral(id)): { \(fields.joined(separator: ", ")) }\(comma)")
        }
        lines.append("  },")
    }

    // 4. "recordedAt"
    lines.append("  \"recordedAt\": \(jsonStringLiteral(record.recordedAt)),")

    // 5. "settingsFile" (sorted keys)
    let meta = record.settingsFile
    lines.append("  \"settingsFile\": {")
    lines.append("    \"failClosedCode\": \(jsonOptionalString(meta.failClosedCode)),")
    lines.append("    \"handoffStatus\": \(jsonStringLiteral(meta.handoffStatus.rawValue)),")
    lines.append("    \"lastWrite\": \(jsonOptionalString(meta.lastWrite)),")
    lines.append("    \"path\": \(jsonStringLiteral(meta.path)),")
    lines.append("    \"sealFailureCode\": \(jsonOptionalString(meta.sealFailureCode)),")
    lines.append("    \"version\": \(jsonOptionalInt(meta.version))")
    lines.append("  },")

    // 6. "version"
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

private func parseOptionalJSONInt64(_ raw: Any?) -> (ok: Bool, value: Int64?) {
    guard let raw = raw else { return (true, nil) }
    if raw is NSNull { return (true, nil) }
    guard let num = raw as? NSNumber, !isJSONBool(num) else { return (false, nil) }
    let d = num.doubleValue
    guard d.isFinite, d == floor(d), abs(d) <= Double(maxSafeSettingInt) else { return (false, nil) }
    return (true, Int64(d))
}

/// Strictly parse `daemon-effective.json` bytes back into a `DaemonEffectiveRecord`.
/// Returns nil on malformed JSON, duplicate object keys, unsupported version, or invalid types.
func parseDaemonEffectiveRecord(_ data: Data) -> DaemonEffectiveRecord? {
    guard data.count <= maxDaemonEffectiveBytes,
        !hasDuplicateJSONObjectKeys(data),
        let root = parseJSONValue(data) as? [String: Any]
    else { return nil }

    let versionCheck = parseOptionalJSONInt(root["version"])
    guard versionCheck.ok, let version = versionCheck.value, version == daemonEffectiveVersion else {
        return nil
    }
    let pidCheck = parseOptionalJSONInt(root["daemonPid"])
    guard pidCheck.ok else { return nil }
    let daemonPid: Int32?
    if let p = pidCheck.value {
        guard p > 0 && p <= Int(Int32.max) else { return nil }
        daemonPid = Int32(p)
    } else {
        daemonPid = nil
    }
    let startedCheck = parseOptionalJSONInt64(root["daemonStartedAtEpochMs"])
    guard startedCheck.ok else { return nil }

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

        let containsCredentials: Bool
        if let rawCreds = obj["containsCredentials"] {
            guard isJSONBool(rawCreds), let b = rawCreds as? Bool else { return nil }
            containsCredentials = b
        } else {
            containsCredentials = false
        }

        let specRedacted = settingSpec(id: id).map(isSecretOrAdjacent) ?? false
        if specRedacted || obj["set"] != nil {
            guard let setRaw = obj["set"], isJSONBool(setRaw), let isSet = setRaw as? Bool else {
                return nil
            }
            // SECURITY: Ignore any unexpected "value" key on redacted entries.
            entries[id] = EffectiveSettingEntry(
                id: id, source: source, redacted: true, value: nil, isSet: isSet,
                containsCredentials: containsCredentials)
        } else {
            let valCheck = parseOptionalJSONString(obj["value"])
            guard valCheck.ok else { return nil }
            entries[id] = EffectiveSettingEntry(
                id: id, source: source, redacted: false, value: valCheck.value, isSet: nil,
                containsCredentials: containsCredentials)
        }
    }

    return DaemonEffectiveRecord(
        version: version,
        daemonPid: daemonPid,
        daemonStartedAtEpochMs: startedCheck.value,
        recordedAt: recordedAt,
        settingsFile: meta,
        entries: entries)
}
