// Pure presentation and gated-write models for the Diagnostics and Tools panes
// (RFC 0023 sections 1.1-1.3, 2.1-2.6, 5.1 #12-#13, S9 Tools and S11 Diagnostics).
// No AppKit, no file IO, and no Keychain IO.
//
// Security invariants:
// - Driven directly from `settingSpecs` (`pane == .diagnostics`, `pane == .tools`).
// - Every retention value, tool profile, tool list mode, strict-extract flag,
//   and plugin name is validated strictly through `validateSettingValue`
//   (`status-settings-validator-model.swift`).
// - `prepareDiagnosticsToolsWrite` encodes the proposed version 2 settings bytes,
//   evaluates the STRICTEST of:
//     1. RFC 0023 S4 `evaluateSettingsBytesGate(beforeData: rawExpectedBytes, afterData: proposedAfterBytes)`,
//     2. RFC 0023 S4 `evaluateSettingsBytesGate(beforeData: sanitizedBaseBytes, afterData: proposedAfterBytes)`,
//     3. `evaluateSettingChange(spec:, before: effectiveValue, after: proposedValue)`,
//   blocking any unverified-seal raw-before-bytes gate bypass (notably for `tools.plugins`).
// - Restricts `authorizedSettingValues` strictly to the single modified setting
//   (never blessing tampered unrelated settings on disk) and binds owner auth
//   to the canonical SHA-256 `changeDigest`.
// - When an inherited launch-environment value fails strict validation, displays
//   the daemon's lenient normalization with an "Unusual format" tag when safe
//   and REFUSES non-reset edits fail-closed so an edit never silently drops it.
// - Respects `BROWX_CONFIG_READONLY` (disables edits and refuses writes fail-closed).

import Foundation

// MARK: - Canonical constants and daemon log path

/// Ordered tool profiles matching `TOOL_PROFILES` in `src/util/tool-profile.ts`.
let orderedToolProfiles: [String] = [
    "full",
    "core",
    "agy-compact",
]

/// Ordered tool list modes matching `TOOL_LIST_MODES` in `src/util/tool-list.ts`.
let orderedToolListModes: [String] = [
    "enabled",
    "all",
]

/// Relative path to the login agent's daemon log matching `redirectAgentLogs()` in `main.swift`.
let daemonLogRelativePath = "Library/Logs/Browxai/browxai.log"

/// Full path to the daemon log file under `home`.
func daemonLogPath(home: String = NSHomeDirectory()) -> String {
    let base = home.hasSuffix("/") ? String(home.dropLast()) : home
    return base + "/" + daemonLogRelativePath
}

/// Count enabled, valid npm package names declared in `<workspace>/plugins.json`
/// (array or object form). Returns nil when `data` is malformed JSON or not a
/// plugins declaration object.
func parseWorkspacePluginsJsonCount(_ data: Data) -> Int? {
    guard let raw = try? JSONSerialization.jsonObject(with: data, options: []),
        let root = raw as? [String: Any],
        let decl = root["plugins"]
    else {
        return nil
    }
    if let arr = decl as? [Any] {
        var seen = Set<String>()
        for item in arr {
            guard let name = item as? String, isValidNpmPackageName(name) else { continue }
            seen.insert(name)
        }
        return seen.count
    }
    if let obj = decl as? [String: Any] {
        var count = 0
        for (name, val) in obj {
            guard isValidNpmPackageName(name), let entry = val as? [String: Any] else { continue }
            if let enabled = entry["enabled"] as? Bool, !enabled { continue }
            count += 1
        }
        return count
    }
    return nil
}

// MARK: - Inherited environment parsing (strict + lenient daemon parity)

private func hasUnsafeToolsDisplayControlChar(_ s: String) -> Bool {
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

private func isStrictNonNegativeIntDigits(_ s: String) -> Bool {
    !s.isEmpty && s.unicodeScalars.allSatisfy { $0.value >= 0x30 && $0.value <= 0x39 }
}

private struct ResolvedScalarOrListSetting {
    let spec: SettingSpec
    let effectiveValue: SettingValue
    let source: SettingsPaneSource
    let isSetInFile: Bool
    let hasRawInheritedEnv: Bool
    let validInheritedValue: SettingValue?
    let invalidInheritedCode: String?
    let hasUnusualInheritedFormat: Bool
    let pendingRestart: Bool

    var blocksEditsDueToInheritedEnv: Bool {
        !isSetInFile && hasRawInheritedEnv && invalidInheritedCode != nil
    }
}

private struct InheritedValueResolution {
    let hasRaw: Bool
    let strictValid: SettingValue?
    let lenientDisplay: SettingValue?
    let invalidCode: String?
}

private func defaultSettingValue(for spec: SettingSpec) -> SettingValue {
    switch spec.defaultValue {
    case .bool(let b): return .bool(b)
    case .int(let n): return .int(n)
    case .string(let s): return .string(s)
    case .stringList(let list): return .stringList(list)
    case .emptyMap: return .originMap([:])
    case .none: return .string("")
    }
}

private func resolveRawInheritedEnvString(
    spec: SettingSpec,
    input: SettingsPaneInput
) -> (raw: String?, forcedInvalidCode: String?) {
    guard let envKey = spec.env else { return (nil, nil) }

    let freshRecord = isEffectiveRecordFreshForRunningDaemon(
        input.effectiveRecord, daemonState: input.daemonState)
    let fallbackTrimmed = input.environment[envKey]?.trimmingCharacters(in: .whitespacesAndNewlines)
    let nonEmptyFallback = (fallbackTrimmed?.isEmpty == false) ? fallbackTrimmed : nil

    if freshRecord, case .valid(let record) = input.effectiveRecord, let entry = record.entries[spec.id] {
        switch entry.source {
        case .launchEnvironment:
            if entry.redacted && entry.isSet == true {
                let code = entry.containsCredentials ? "url-userinfo-not-allowed" : "unusual-inherited-format"
                return (nonEmptyFallback, code)
            }
            if entry.containsCredentials {
                return (entry.value ?? nonEmptyFallback, "url-userinfo-not-allowed")
            }
            if let val = entry.value?.trimmingCharacters(in: .whitespacesAndNewlines), !val.isEmpty {
                return (val, nil)
            }
            return (nil, nil)
        case .default:
            return (nil, nil)
        case .file, .failClosed, .launcher:
            return (nonEmptyFallback, nil)
        }
    }
    return (nonEmptyFallback, nil)
}

private func parseLenientInheritedValue(spec: SettingSpec, raw: String) -> SettingValue? {
    switch spec.id {
    case "diagnostics.retentionDays":
        // Mirrors `resolveRetentionDays` in `src/util/diagnostics.ts`:
        // `Number(raw)` finite and >= 0 -> `Math.floor(parsed)`.
        guard !hasUnsafeToolsDisplayControlChar(raw),
            let d = Double(raw), d.isFinite, d >= 0, d <= Double(maxSafeSettingInt)
        else { return nil }
        return .int(Int(floor(d)))
    case "tools.toolProfile":
        // Mirrors `parseToolProfile` in `src/util/tool-profile.ts`: lowercased match.
        let lower = raw.lowercased()
        return orderedToolProfiles.contains(lower) ? .string(lower) : nil
    case "tools.toolList":
        // Mirrors `parseToolList` in `src/util/tool-list.ts`: lowercased match.
        let lower = raw.lowercased()
        return orderedToolListModes.contains(lower) ? .string(lower) : nil
    case "tools.extractStrict":
        // Mirrors `process.env.BROWX_EXTRACT_STRICT === "1"` in `src/page/extract.ts`:
        // any non-"1" string evaluates to false in the daemon.
        return .bool(raw == "1")
    case "tools.plugins":
        // Mirrors `list(env.BROWX_PLUGINS?.trim())` in `src/util/config-store.ts`,
        // restricted strictly to valid npm package names (no traversal/URLs).
        let parts = raw.split(separator: ",")
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        guard !parts.isEmpty else { return nil }
        var out: [String] = []
        var seen = Set<String>()
        for part in parts {
            guard isValidNpmPackageName(part) else {
                return nil
            }
            if seen.insert(part).inserted {
                out.append(part)
            }
        }
        return .stringList(out)
    default:
        return nil
    }
}

private func parseInheritedValue(
    spec: SettingSpec,
    input: SettingsPaneInput
) -> InheritedValueResolution {
    let rawPair = resolveRawInheritedEnvString(spec: spec, input: input)
    if let forced = rawPair.forcedInvalidCode {
        let lenient = rawPair.raw.flatMap { parseLenientInheritedValue(spec: spec, raw: $0) }
        return InheritedValueResolution(
            hasRaw: true, strictValid: nil, lenientDisplay: lenient, invalidCode: forced)
    }
    guard let raw = rawPair.raw, !raw.isEmpty else {
        return InheritedValueResolution(
            hasRaw: false, strictValid: nil, lenientDisplay: nil, invalidCode: nil)
    }
    guard let validator = spec.validator else {
        return InheritedValueResolution(
            hasRaw: true, strictValid: nil, lenientDisplay: nil, invalidCode: "unknown-validator")
    }

    switch spec.type {
    case .int:
        if isStrictNonNegativeIntDigits(raw), let n = Int(raw) {
            let val = SettingValue.int(n)
            if validateSettingValue(validator: validator, value: val) == nil {
                return InheritedValueResolution(
                    hasRaw: true, strictValid: val, lenientDisplay: nil, invalidCode: nil)
            }
        }
        let lenient = parseLenientInheritedValue(spec: spec, raw: raw)
        return InheritedValueResolution(
            hasRaw: true, strictValid: nil, lenientDisplay: lenient, invalidCode: "invalid-non-negative-int")

    case .enum:
        let val = SettingValue.string(raw)
        if let code = validateSettingValue(validator: validator, value: val) {
            let lenient = parseLenientInheritedValue(spec: spec, raw: raw)
            return InheritedValueResolution(
                hasRaw: true, strictValid: nil, lenientDisplay: lenient, invalidCode: code)
        }
        return InheritedValueResolution(
            hasRaw: true, strictValid: val, lenientDisplay: nil, invalidCode: nil)

    case .bool:
        if raw == "1" {
            return InheritedValueResolution(
                hasRaw: true, strictValid: .bool(true), lenientDisplay: nil, invalidCode: nil)
        }
        if raw == "0" {
            return InheritedValueResolution(
                hasRaw: true, strictValid: .bool(false), lenientDisplay: nil, invalidCode: nil)
        }
        let lenient = parseLenientInheritedValue(spec: spec, raw: raw)
        return InheritedValueResolution(
            hasRaw: true, strictValid: nil, lenientDisplay: lenient, invalidCode: "not-a-boolean")

    case .list:
        let items = raw.split(separator: ",")
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        let val = SettingValue.stringList(items)
        if let code = validateSettingValue(validator: validator, value: val) {
            let lenient = parseLenientInheritedValue(spec: spec, raw: raw)
            return InheritedValueResolution(
                hasRaw: true, strictValid: nil, lenientDisplay: lenient, invalidCode: code)
        }
        return InheritedValueResolution(
            hasRaw: true, strictValid: val, lenientDisplay: nil, invalidCode: nil)

    default:
        return InheritedValueResolution(
            hasRaw: true, strictValid: nil, lenientDisplay: nil, invalidCode: "unknown-validator")
    }
}

private func isSettingValuePendingRestart(
    spec: SettingSpec,
    effectiveValue: SettingValue,
    source: SettingsPaneSource,
    effectiveRecord: DaemonEffectiveRecordRead
) -> Bool {
    guard case .valid(let record) = effectiveRecord,
        let entry = record.entries[spec.id]
    else {
        return false
    }
    if record.settingsFile.handoffStatus == .failClosed {
        return source == .file || entry.source == .failClosed
    }
    if entry.redacted {
        return source == .file
    }
    let expectedSerialized = serializeSettingValueForEnv(effectiveValue)
    let recordedSerialized = entry.value ?? ""
    if expectedSerialized != recordedSerialized {
        return true
    }
    let expectedSource: EffectiveSettingSource
    switch source {
    case .file: expectedSource = .file
    case .launchEnvironment: expectedSource = .launchEnvironment
    case .default: expectedSource = .default
    }
    return entry.source == .file && expectedSource != .file && recordedSerialized != expectedSerialized
}

private func resolveSettingState(
    spec: SettingSpec,
    input: SettingsPaneInput,
    fileSettings: DaemonSettings?,
    seal: DesktopSealVerification
) -> ResolvedScalarOrListSetting {
    let inherited = parseInheritedValue(spec: spec, input: input)
    let defaultVal = defaultSettingValue(for: spec)

    let fileValue: SettingValue?
    if let parsed = fileSettings, let rawVal = parsed.settings[spec.id] {
        // Widening settings (such as `tools.plugins`) require a verified seal;
        // purely operational settings remain readable per RFC 0023 section 2.4.
        if settingRequiresVerifiedSeal(spec: spec, value: rawVal) {
            fileValue = (seal == .verified) ? rawVal : nil
        } else {
            fileValue = rawVal
        }
    } else {
        fileValue = nil
    }

    let effectiveValue: SettingValue
    let source: SettingsPaneSource
    let hasUnusualFormat: Bool
    if let fv = fileValue {
        effectiveValue = fv
        source = .file
        hasUnusualFormat = false
    } else if let iv = inherited.strictValid {
        effectiveValue = iv
        source = .launchEnvironment
        hasUnusualFormat = false
    } else if let lenient = inherited.lenientDisplay {
        effectiveValue = lenient
        source = .launchEnvironment
        hasUnusualFormat = true
    } else {
        effectiveValue = defaultVal
        source = .default
        hasUnusualFormat = false
    }

    let pending = isSettingValuePendingRestart(
        spec: spec,
        effectiveValue: effectiveValue,
        source: source,
        effectiveRecord: input.effectiveRecord)

    return ResolvedScalarOrListSetting(
        spec: spec,
        effectiveValue: effectiveValue,
        source: source,
        isSetInFile: fileValue != nil,
        hasRawInheritedEnv: inherited.hasRaw,
        validInheritedValue: inherited.strictValid,
        invalidInheritedCode: inherited.invalidCode,
        hasUnusualInheritedFormat: hasUnusualFormat,
        pendingRestart: pending)
}

private func inheritedEnvNoticeForResolved(
    _ resolved: ResolvedScalarOrListSetting,
    strings: AppStrings
) -> String? {
    guard let badCode = resolved.invalidInheritedCode else { return nil }
    if resolved.hasUnusualInheritedFormat {
        return strings.text("settings-write.unusual-inherited-notice", ["code": badCode])
    }
    return strings.text("settings-write.invalid-inherited", ["code": badCode])
}

// MARK: - Formatting helpers (localized)

func formatRetentionDays(_ days: Int, strings: AppStrings = .mainBundle) -> String {
    if days == 0 {
        return strings.text("diagnostics.retention.keep-all")
    }
    if days == 1 {
        return strings.text("diagnostics.retention.days.one", ["count": "1"])
    }
    return strings.text("diagnostics.retention.days.other", ["count": String(days)])
}

func toolProfileOptionTitle(_ profile: String, strings: AppStrings = .mainBundle) -> String {
    switch profile {
    case "full": return strings.text("tools.profile.option.full")
    case "core": return strings.text("tools.profile.option.core")
    case "agy-compact": return strings.text("tools.profile.option.agy-compact")
    default: return profile
    }
}

func toolListModeOptionTitle(_ mode: String, strings: AppStrings = .mainBundle) -> String {
    switch mode {
    case "enabled": return strings.text("tools.list.option.enabled")
    case "all": return strings.text("tools.list.option.all")
    default: return mode
    }
}

private func formatSettingValueForSheet(
    spec: SettingSpec,
    value: SettingValue,
    strings: AppStrings
) -> String {
    switch (spec.id, value) {
    case ("diagnostics.retentionDays", .int(let days)):
        return formatRetentionDays(days, strings: strings)
    case ("tools.toolProfile", .string(let profile)):
        return toolProfileOptionTitle(profile, strings: strings)
    case ("tools.toolList", .string(let mode)):
        return toolListModeOptionTitle(mode, strings: strings)
    case ("tools.extractStrict", .bool(let on)):
        return on
            ? strings.text("tools.extract-strict.value.on")
            : strings.text("tools.extract-strict.value.off")
    case ("tools.plugins", .stringList(let items)):
        return items.isEmpty ? strings.text("settings-write.sheet.empty-value") : items.joined(separator: ", ")
    default:
        let s = serializeSettingValueForEnv(value)
        return s.isEmpty ? strings.text("settings-write.sheet.empty-value") : s
    }
}

private func localizedDiagnosticsToolsTitle(spec: SettingSpec, strings: AppStrings) -> String {
    switch spec.id {
    case "diagnostics.retentionDays":
        return strings.text("diagnostics.retention.title")
    case "tools.toolProfile":
        return strings.text("tools.profile.title")
    case "tools.toolList":
        return strings.text("tools.list.title")
    case "tools.extractStrict":
        return strings.text("tools.extract-strict.title")
    case "tools.plugins":
        return strings.text("tools.plugins.title")
    default:
        return spec.title
    }
}

// MARK: - Diagnostics pane model (RFC 0023 section 5.1 #12)

struct DiagnosticsRetentionSection: Equatable {
    let settingId: String
    let title: String
    let description: String
    let currentDays: Int
    let formattedValue: String
    let source: SettingsPaneSource
    let sourceLabel: String
    let unusualFormatTag: String?
    let pendingRestart: Bool
    let pendingLabel: String?
    let invalidInheritedNotice: String?
    let changeButton: CompanionButton
    let resetButton: CompanionButton?
}

struct DiagnosticsLogSection: Equatable {
    let sectionTitle: String
    let title: String
    let description: String
    let displayPath: String
    let fullPath: String
    let revealButton: CompanionButton
    let copyButton: CompanionButton
}

struct DiagnosticsPane: Equatable {
    let title: String
    let intro: String
    let configReadonly: Bool
    let notices: [String]
    let retention: DiagnosticsRetentionSection
    let log: DiagnosticsLogSection
    let reloadButton: CompanionButton
}

/// Build the pure view model for the Diagnostics pane (RFC 0023 section 5.1 #12).
func buildDiagnosticsPane(
    _ input: SettingsPaneInput,
    homeDirectory: String = NSHomeDirectory(),
    strings: AppStrings = .mainBundle
) -> DiagnosticsPane {
    let spec = settingSpec(id: "diagnostics.retentionDays")!
    let inspected = inspectSettingsFileForPane(input)
    let resolved = resolveSettingState(
        spec: spec,
        input: input,
        fileSettings: inspected.settings,
        seal: inspected.seal)

    let baseCanEdit = !input.busy && !input.configReadonly && !inspected.fileUnusable
    let canEditRetention = baseCanEdit && !resolved.blocksEditsDueToInheritedEnv
    let notices = commonPaneNotices(
        input: input, fileUnusable: inspected.fileUnusable, seal: inspected.seal, strings: strings)

    let days: Int
    if case .int(let n) = resolved.effectiveValue {
        days = n
    } else {
        days = 30
    }

    let sourceText = settingsPaneSourceText(resolved.source, strings: strings)
    let resetBtn: CompanionButton? = resolved.isSetInFile
        ? CompanionButton(
            title: settingsPaneResetTitle(hasInheritedEnv: resolved.hasRawInheritedEnv, strings: strings),
            action: .diagnosticsToolsSetting(.resetSetting(spec.id)),
            enabled: baseCanEdit)
        : nil

    let retention = DiagnosticsRetentionSection(
        settingId: spec.id,
        title: strings.text("diagnostics.retention.title"),
        description: strings.text("diagnostics.retention.desc"),
        currentDays: days,
        formattedValue: formatRetentionDays(days, strings: strings),
        source: resolved.source,
        sourceLabel: strings.text("settings-write.source.label", ["source": sourceText]),
        unusualFormatTag: resolved.hasUnusualInheritedFormat
            ? strings.text("settings-write.unusual-format-tag") : nil,
        pendingRestart: resolved.pendingRestart,
        pendingLabel: resolved.pendingRestart ? strings.text("settings-write.pending-restart") : nil,
        invalidInheritedNotice: inheritedEnvNoticeForResolved(resolved, strings: strings),
        changeButton: CompanionButton(
            title: strings.text("diagnostics.retention.change-button"),
            action: .diagnosticsToolsSetting(.promptSetRetentionDays),
            enabled: canEditRetention),
        resetButton: resetBtn)

    let fullLogPath = daemonLogPath(home: homeDirectory)
    let displayLogPath = abbreviateHomePath(fullLogPath, homeDirectory: homeDirectory)
    let log = DiagnosticsLogSection(
        sectionTitle: strings.text("diagnostics.log.section"),
        title: strings.text("diagnostics.log.title"),
        description: strings.text("diagnostics.log.desc"),
        displayPath: displayLogPath,
        fullPath: fullLogPath,
        revealButton: CompanionButton(
            title: strings.text("diagnostics.log.reveal-button"),
            action: .diagnosticsToolsSetting(.revealDaemonLog),
            enabled: true),
        copyButton: CompanionButton(
            title: strings.text("diagnostics.log.copy-button"),
            action: .diagnosticsToolsSetting(.copyDaemonLogPath),
            enabled: true))

    return DiagnosticsPane(
        title: strings.text("diagnostics.pane.title"),
        intro: strings.text("diagnostics.pane.intro"),
        configReadonly: input.configReadonly,
        notices: notices,
        retention: retention,
        log: log,
        reloadButton: CompanionButton(
            title: strings.text("settings-write.reload"),
            action: .diagnosticsToolsSetting(.reloadDiagnostics),
            enabled: !input.busy))
}

// MARK: - Tools pane model (RFC 0023 section 5.1 #13)

struct ToolsPickerOption: Equatable {
    let value: String
    let title: String
    let action: MenuRow.Action
}

struct ToolsPickerRow: Equatable {
    let settingId: String
    let title: String
    let description: String
    let selectedValue: String
    let options: [ToolsPickerOption]
    let source: SettingsPaneSource
    let sourceLabel: String
    let unusualFormatTag: String?
    let pendingRestart: Bool
    let pendingLabel: String?
    let invalidInheritedNotice: String?
    let enabled: Bool
    let resetButton: CompanionButton?
}

struct ToolsSwitchRow: Equatable {
    let settingId: String
    let title: String
    let description: String
    let isOn: Bool
    let source: SettingsPaneSource
    let sourceLabel: String
    let unusualFormatTag: String?
    let pendingRestart: Bool
    let pendingLabel: String?
    let invalidInheritedNotice: String?
    let enabled: Bool
    let toggleAction: MenuRow.Action
    let resetButton: CompanionButton?
}

struct ToolsPluginItemRow: Equatable {
    let name: String
    let fromFile: Bool
    let removeButton: CompanionButton
}

struct ToolsPluginsSection: Equatable {
    let settingId: String
    let title: String
    let description: String
    let workspacePluginsNote: String
    let emptyText: String
    let source: SettingsPaneSource
    let sourceLabel: String
    let unusualFormatTag: String?
    let pendingRestart: Bool
    let pendingLabel: String?
    let invalidInheritedNotice: String?
    let rows: [ToolsPluginItemRow]
    let addButton: CompanionButton
    let resetButton: CompanionButton?
}

struct ToolsPane: Equatable {
    let title: String
    let intro: String
    let listingSectionTitle: String
    let behaviorSectionTitle: String
    let configReadonly: Bool
    let notices: [String]
    let toolProfile: ToolsPickerRow
    let toolList: ToolsPickerRow
    let extractStrict: ToolsSwitchRow
    let plugins: ToolsPluginsSection
    let reloadButton: CompanionButton
}

/// Build the pure view model for the Tools pane (RFC 0023 section 5.1 #13).
func buildToolsPane(
    _ input: SettingsPaneInput,
    strings: AppStrings = .mainBundle
) -> ToolsPane {
    let inspected = inspectSettingsFileForPane(input)
    let baseCanEdit = !input.busy && !input.configReadonly && !inspected.fileUnusable
    let notices = commonPaneNotices(
        input: input, fileUnusable: inspected.fileUnusable, seal: inspected.seal, strings: strings)

    // 1. tools.toolProfile
    let profileSpec = settingSpec(id: "tools.toolProfile")!
    let profileResolved = resolveSettingState(
        spec: profileSpec, input: input, fileSettings: inspected.settings, seal: inspected.seal)
    let selectedProfile: String
    if case .string(let s) = profileResolved.effectiveValue { selectedProfile = s } else { selectedProfile = "full" }
    let profileRow = ToolsPickerRow(
        settingId: profileSpec.id,
        title: strings.text("tools.profile.title"),
        description: strings.text("tools.profile.desc"),
        selectedValue: selectedProfile,
        options: orderedToolProfiles.map { value in
            ToolsPickerOption(
                value: value,
                title: toolProfileOptionTitle(value, strings: strings),
                action: .diagnosticsToolsSetting(.selectToolProfile(value)))
        },
        source: profileResolved.source,
        sourceLabel: strings.text(
            "settings-write.source.label",
            ["source": settingsPaneSourceText(profileResolved.source, strings: strings)]),
        unusualFormatTag: profileResolved.hasUnusualInheritedFormat
            ? strings.text("settings-write.unusual-format-tag") : nil,
        pendingRestart: profileResolved.pendingRestart,
        pendingLabel: profileResolved.pendingRestart ? strings.text("settings-write.pending-restart") : nil,
        invalidInheritedNotice: inheritedEnvNoticeForResolved(profileResolved, strings: strings),
        enabled: baseCanEdit && !profileResolved.blocksEditsDueToInheritedEnv,
        resetButton: profileResolved.isSetInFile
            ? CompanionButton(
                title: settingsPaneResetTitle(
                    hasInheritedEnv: profileResolved.hasRawInheritedEnv, strings: strings),
                action: .diagnosticsToolsSetting(.resetSetting(profileSpec.id)),
                enabled: baseCanEdit)
            : nil)

    // 2. tools.toolList
    let listSpec = settingSpec(id: "tools.toolList")!
    let listResolved = resolveSettingState(
        spec: listSpec, input: input, fileSettings: inspected.settings, seal: inspected.seal)
    let selectedList: String
    if case .string(let s) = listResolved.effectiveValue { selectedList = s } else { selectedList = "enabled" }
    let listRow = ToolsPickerRow(
        settingId: listSpec.id,
        title: strings.text("tools.list.title"),
        description: strings.text("tools.list.desc"),
        selectedValue: selectedList,
        options: orderedToolListModes.map { value in
            ToolsPickerOption(
                value: value,
                title: toolListModeOptionTitle(value, strings: strings),
                action: .diagnosticsToolsSetting(.selectToolList(value)))
        },
        source: listResolved.source,
        sourceLabel: strings.text(
            "settings-write.source.label",
            ["source": settingsPaneSourceText(listResolved.source, strings: strings)]),
        unusualFormatTag: listResolved.hasUnusualInheritedFormat
            ? strings.text("settings-write.unusual-format-tag") : nil,
        pendingRestart: listResolved.pendingRestart,
        pendingLabel: listResolved.pendingRestart ? strings.text("settings-write.pending-restart") : nil,
        invalidInheritedNotice: inheritedEnvNoticeForResolved(listResolved, strings: strings),
        enabled: baseCanEdit && !listResolved.blocksEditsDueToInheritedEnv,
        resetButton: listResolved.isSetInFile
            ? CompanionButton(
                title: settingsPaneResetTitle(
                    hasInheritedEnv: listResolved.hasRawInheritedEnv, strings: strings),
                action: .diagnosticsToolsSetting(.resetSetting(listSpec.id)),
                enabled: baseCanEdit)
            : nil)

    // 3. tools.extractStrict
    let strictSpec = settingSpec(id: "tools.extractStrict")!
    let strictResolved = resolveSettingState(
        spec: strictSpec, input: input, fileSettings: inspected.settings, seal: inspected.seal)
    let strictOn: Bool
    if case .bool(let b) = strictResolved.effectiveValue { strictOn = b } else { strictOn = false }
    let strictRow = ToolsSwitchRow(
        settingId: strictSpec.id,
        title: strings.text("tools.extract-strict.title"),
        description: strings.text("tools.extract-strict.desc"),
        isOn: strictOn,
        source: strictResolved.source,
        sourceLabel: strings.text(
            "settings-write.source.label",
            ["source": settingsPaneSourceText(strictResolved.source, strings: strings)]),
        unusualFormatTag: strictResolved.hasUnusualInheritedFormat
            ? strings.text("settings-write.unusual-format-tag") : nil,
        pendingRestart: strictResolved.pendingRestart,
        pendingLabel: strictResolved.pendingRestart ? strings.text("settings-write.pending-restart") : nil,
        invalidInheritedNotice: inheritedEnvNoticeForResolved(strictResolved, strings: strings),
        enabled: baseCanEdit && !strictResolved.blocksEditsDueToInheritedEnv,
        toggleAction: .diagnosticsToolsSetting(.toggleExtractStrict(on: !strictOn)),
        resetButton: strictResolved.isSetInFile
            ? CompanionButton(
                title: settingsPaneResetTitle(
                    hasInheritedEnv: strictResolved.hasRawInheritedEnv, strings: strings),
                action: .diagnosticsToolsSetting(.resetSetting(strictSpec.id)),
                enabled: baseCanEdit)
            : nil)

    // 4. tools.plugins
    let pluginsSpec = settingSpec(id: "tools.plugins")!
    let pluginsResolved = resolveSettingState(
        spec: pluginsSpec, input: input, fileSettings: inspected.settings, seal: inspected.seal)
    let pluginItems: [String]
    if case .stringList(let list) = pluginsResolved.effectiveValue { pluginItems = list } else { pluginItems = [] }
    let canEditPlugins = baseCanEdit && !pluginsResolved.blocksEditsDueToInheritedEnv
    let removeTitle = strings.text("tools.button.remove")
    let pluginRows: [ToolsPluginItemRow] = pluginItems.map { name in
        ToolsPluginItemRow(
            name: name,
            fromFile: pluginsResolved.isSetInFile,
            removeButton: CompanionButton(
                title: removeTitle,
                action: .diagnosticsToolsSetting(.removePlugin(name)),
                enabled: canEditPlugins))
    }
    let workspacePluginsNote: String
    if let count = input.workspacePluginsJsonCount, count > 0 {
        let key = count == 1 ? "tools.plugins.workspace-note.one" : "tools.plugins.workspace-note.other"
        workspacePluginsNote = strings.text(key, ["count": String(count)])
    } else {
        workspacePluginsNote = strings.text("tools.plugins.workspace-note.generic")
    }
    let pluginsSection = ToolsPluginsSection(
        settingId: pluginsSpec.id,
        title: strings.text("tools.plugins.title"),
        description: strings.text("tools.plugins.desc"),
        workspacePluginsNote: workspacePluginsNote,
        emptyText: strings.text("tools.plugins.empty"),
        source: pluginsResolved.source,
        sourceLabel: strings.text(
            "settings-write.source.label",
            ["source": settingsPaneSourceText(pluginsResolved.source, strings: strings)]),
        unusualFormatTag: pluginsResolved.hasUnusualInheritedFormat
            ? strings.text("settings-write.unusual-format-tag") : nil,
        pendingRestart: pluginsResolved.pendingRestart,
        pendingLabel: pluginsResolved.pendingRestart ? strings.text("settings-write.pending-restart") : nil,
        invalidInheritedNotice: inheritedEnvNoticeForResolved(pluginsResolved, strings: strings),
        rows: pluginRows,
        addButton: CompanionButton(
            title: strings.text("tools.plugins.add-button"),
            action: .diagnosticsToolsSetting(.promptAddPlugin),
            enabled: canEditPlugins && pluginItems.count < maxSettingListItems),
        resetButton: pluginsResolved.isSetInFile
            ? CompanionButton(
                title: settingsPaneResetTitle(
                    hasInheritedEnv: pluginsResolved.hasRawInheritedEnv, strings: strings),
                action: .diagnosticsToolsSetting(.resetSetting(pluginsSpec.id)),
                enabled: baseCanEdit)
            : nil)

    return ToolsPane(
        title: strings.text("tools.pane.title"),
        intro: strings.text("tools.pane.intro"),
        listingSectionTitle: strings.text("tools.section.listing"),
        behaviorSectionTitle: strings.text("tools.section.behavior"),
        configReadonly: input.configReadonly,
        notices: notices,
        toolProfile: profileRow,
        toolList: listRow,
        extractStrict: strictRow,
        plugins: pluginsSection,
        reloadButton: CompanionButton(
            title: strings.text("settings-write.reload"),
            action: .diagnosticsToolsSetting(.reloadTools),
            enabled: !input.busy))
}

// MARK: - Gated write preparation for Diagnostics and Tools

enum DiagnosticsToolsMutation: Equatable {
    case setRetentionDays(rawText: String)
    case setToolProfile(String)
    case setToolList(String)
    case setExtractStrict(Bool)
    case addPlugin(String)
    case removePlugin(String)
    case resetSetting(id: String)
}

private func diagnosticsToolsValidationMessage(
    specId: String,
    code: String,
    strings: AppStrings
) -> String {
    if specId == "diagnostics.retentionDays" {
        return strings.text("diagnostics.retention.validation-invalid")
    }
    if specId == "tools.plugins" {
        switch code {
        case "duplicate-item":
            return strings.text("tools.validation.duplicate")
        case "too-many-items":
            return strings.text("tools.validation.too-many")
        default:
            return strings.text("tools.validation.invalid-plugin")
        }
    }
    return strings.text("settings-write.invalid-proposal", ["code": code])
}

/// Prepare one Diagnostics or Tools setting mutation for confirmation, owner
/// authentication (when required by RFC 0023 S4, such as adding to `tools.plugins`),
/// and sealed compare-before-write persistence through `performSettingsPaneWrite`.
func prepareDiagnosticsToolsWrite(
    _ mutation: DiagnosticsToolsMutation,
    input: SettingsPaneInput,
    strings: AppStrings = .mainBundle,
    now: Date = Date()
) -> Result<PreparedSettingsPaneWrite, SettingsPaneWriteRefusal> {
    if input.busy { return .failure(.busy) }
    if input.configReadonly { return .failure(.configReadonly) }

    let inspected = inspectSettingsFileForPane(input)
    if inspected.fileUnusable { return .failure(.fileUnusable) }

    let settingId: String
    switch mutation {
    case .setRetentionDays:
        settingId = "diagnostics.retentionDays"
    case .setToolProfile:
        settingId = "tools.toolProfile"
    case .setToolList:
        settingId = "tools.toolList"
    case .setExtractStrict:
        settingId = "tools.extractStrict"
    case .addPlugin, .removePlugin:
        settingId = "tools.plugins"
    case .resetSetting(let id):
        settingId = id
    }

    guard let spec = settingSpec(id: settingId),
        spec.status == .settable,
        let pane = spec.pane,
        pane == .diagnostics || pane == .tools,
        let validator = spec.validator
    else {
        return .failure(.unknownSetting(settingId))
    }

    let resolved = resolveSettingState(
        spec: spec,
        input: input,
        fileSettings: inspected.settings,
        seal: inspected.seal)

    let isResetMutation: Bool
    if case .resetSetting = mutation { isResetMutation = true } else { isResetMutation = false }

    if !isResetMutation, resolved.blocksEditsDueToInheritedEnv, let badCode = resolved.invalidInheritedCode {
        return .failure(.unusualInheritedEnv(code: badCode))
    }

    let timestamp = formatDesktopTimestamp(now)
    var strippedOtherPaneCount = 0
    let migratedBase: DaemonSettings
    if let existing = inspected.settings {
        let migrated = migrateDaemonSettingsToV2(existing, addedTimestamp: timestamp)
        if inspected.seal == .verified || !hasV2SealedDesktopFields(migrated) {
            migratedBase = migrated
        } else {
            // SECURITY: Strip unverified allows and widening settings from a tampered
            // or unsealed disk file so proposed bytes and saved settings never bless them.
            let cleaned = sanitizeDesktopAllowsForSealedWrite(
                migrated,
                verifiedPriorAllows: [:],
                verifiedPriorDesktopApp: nil,
                verifiedPriorAxTree: [],
                verifiedPriorSettings: [:])
            strippedOtherPaneCount = migrated.settings.keys.filter { key in
                settingSpec(id: key)?.pane != spec.pane && cleaned.settings[key] == nil
            }.count
            migratedBase = cleaned
        }
    } else {
        migratedBase = DaemonSettings(version: daemonSettingsVersionV2)
    }

    var sanitizedBaseline = migratedBase
    sanitizedBaseline.desktopListsGeneration = nil
    sanitizedBaseline.desktopListsSeal = nil
    let sanitizedBaseBytes: Data?
    if inspected.settings != nil {
        switch encodeDaemonSettings(sanitizedBaseline) {
        case .failure(let err):
            return .failure(.encodeFailed(err))
        case .success(let encoded):
            sanitizedBaseBytes = encoded
        }
    } else {
        sanitizedBaseBytes = nil
    }

    var nextSettings = migratedBase
    let authorizedValues: [String: SettingValue]
    let afterDisplayValue: SettingValue
    let isReset: Bool

    switch mutation {
    case .setRetentionDays(let rawText):
        let trimmed = rawText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard isStrictNonNegativeIntDigits(trimmed), let parsed = Int(trimmed) else {
            return .failure(.validationFailed(
                code: "invalid-non-negative-int",
                message: diagnosticsToolsValidationMessage(
                    specId: spec.id, code: "invalid-non-negative-int", strings: strings)))
        }
        let value = SettingValue.int(parsed)
        if let errCode = validateSettingValue(validator: validator, value: value) {
            return .failure(.validationFailed(
                code: errCode,
                message: diagnosticsToolsValidationMessage(
                    specId: spec.id, code: errCode, strings: strings)))
        }
        if resolved.effectiveValue == value {
            return .failure(.noChange)
        }
        nextSettings.settings[spec.id] = value
        authorizedValues = [spec.id: value]
        afterDisplayValue = value
        isReset = false

    case .setToolProfile(let rawProfile):
        let candidate = rawProfile.trimmingCharacters(in: .whitespacesAndNewlines)
        let value = SettingValue.string(candidate)
        if let errCode = validateSettingValue(validator: validator, value: value) {
            return .failure(.validationFailed(
                code: errCode,
                message: diagnosticsToolsValidationMessage(
                    specId: spec.id, code: errCode, strings: strings)))
        }
        if resolved.effectiveValue == value {
            return .failure(.noChange)
        }
        nextSettings.settings[spec.id] = value
        authorizedValues = [spec.id: value]
        afterDisplayValue = value
        isReset = false

    case .setToolList(let rawMode):
        let candidate = rawMode.trimmingCharacters(in: .whitespacesAndNewlines)
        let value = SettingValue.string(candidate)
        if let errCode = validateSettingValue(validator: validator, value: value) {
            return .failure(.validationFailed(
                code: errCode,
                message: diagnosticsToolsValidationMessage(
                    specId: spec.id, code: errCode, strings: strings)))
        }
        if resolved.effectiveValue == value {
            return .failure(.noChange)
        }
        nextSettings.settings[spec.id] = value
        authorizedValues = [spec.id: value]
        afterDisplayValue = value
        isReset = false

    case .setExtractStrict(let enabled):
        let value = SettingValue.bool(enabled)
        if let errCode = validateSettingValue(validator: validator, value: value) {
            return .failure(.validationFailed(
                code: errCode,
                message: diagnosticsToolsValidationMessage(
                    specId: spec.id, code: errCode, strings: strings)))
        }
        if resolved.effectiveValue == value {
            return .failure(.noChange)
        }
        nextSettings.settings[spec.id] = value
        authorizedValues = [spec.id: value]
        afterDisplayValue = value
        isReset = false

    case .addPlugin(let rawPlugin):
        let candidate = rawPlugin.trimmingCharacters(in: .whitespacesAndNewlines)
        if let singleErr = validateSettingValue(validator: validator, value: .stringList([candidate])) {
            return .failure(.validationFailed(
                code: singleErr,
                message: diagnosticsToolsValidationMessage(
                    specId: spec.id, code: singleErr, strings: strings)))
        }
        let currentItems: [String]
        if case .stringList(let list) = resolved.effectiveValue { currentItems = list } else { currentItems = [] }
        let nextList = currentItems + [candidate]
        let value = SettingValue.stringList(nextList)
        if let listErr = validateSettingValue(validator: validator, value: value) {
            return .failure(.validationFailed(
                code: listErr,
                message: diagnosticsToolsValidationMessage(
                    specId: spec.id, code: listErr, strings: strings)))
        }
        nextSettings.settings[spec.id] = value
        authorizedValues = [spec.id: value]
        afterDisplayValue = value
        isReset = false

    case .removePlugin(let name):
        let currentItems: [String]
        if case .stringList(let list) = resolved.effectiveValue { currentItems = list } else { currentItems = [] }
        guard currentItems.contains(name) else {
            return .failure(.noChange)
        }
        let nextList = currentItems.filter { $0 != name }
        let value = SettingValue.stringList(nextList)
        if let listErr = validateSettingValue(validator: validator, value: value) {
            return .failure(.validationFailed(
                code: listErr,
                message: diagnosticsToolsValidationMessage(
                    specId: spec.id, code: listErr, strings: strings)))
        }
        nextSettings.settings[spec.id] = value
        authorizedValues = [spec.id: value]
        afterDisplayValue = value
        isReset = false

    case .resetSetting:
        guard resolved.isSetInFile else {
            return .failure(.noChange)
        }
        nextSettings.settings.removeValue(forKey: spec.id)
        authorizedValues = [:]
        afterDisplayValue = resolved.validInheritedValue ?? defaultSettingValue(for: spec)
        isReset = true
    }

    nextSettings.desktopListsGeneration = nil
    nextSettings.desktopListsSeal = nil

    let proposedAfterBytes: Data
    switch encodeDaemonSettings(nextSettings) {
    case .failure(let err):
        return .failure(.encodeFailed(err))
    case .success(let encoded):
        proposedAfterBytes = encoded
    }

    // SECURITY: Evaluate ALL THREE gates and take the STRICTEST (`owner > sheet > none`),
    // matching S7 so an unverified/unsealed/stale-seal planted file can never downgrade
    // a widening write (such as adding a plugin to `tools.plugins`).
    let rawFileDecision = evaluateSettingsBytesGate(
        beforeData: inspected.expectedBytes,
        afterData: proposedAfterBytes)
    if let invalidCode = rawFileDecision.invalidCode {
        return .failure(.invalidProposal(code: invalidCode))
    }

    let sanitizedDecision = evaluateSettingsBytesGate(
        beforeData: sanitizedBaseBytes,
        afterData: proposedAfterBytes)
    if let invalidCode = sanitizedDecision.invalidCode {
        return .failure(.invalidProposal(code: invalidCode))
    }

    var effectiveGate = SettingGate.strictest(rawFileDecision.gate, sanitizedDecision.gate)
    var wideningChanges = mergeWideningChanges(
        rawFileDecision.wideningChanges, sanitizedDecision.wideningChanges)

    let afterEffectiveVal: SettingValue =
        isReset
        ? defaultSettingValue(for: spec)
        : (nextSettings.settings[spec.id] ?? defaultSettingValue(for: spec))
    let effectiveEval = evaluateSettingChange(
        spec: spec,
        before: resolved.effectiveValue,
        after: afterEffectiveVal)
    if effectiveEval.widens {
        effectiveGate = SettingGate.strictest(effectiveGate, effectiveEval.gate)
        wideningChanges = mergeWideningChanges(
            wideningChanges,
            [SettingsGateChange(
                id: spec.id, pane: spec.pane, gate: effectiveEval.gate, ownerItems: effectiveEval.ownerItems)])
    }

    let combinedDecision = SettingsGateDecision(
        gate: effectiveGate,
        wideningChanges: wideningChanges,
        invalidCode: nil)

    let settingTitle = localizedDiagnosticsToolsTitle(spec: spec, strings: strings)
    let title = isReset
        ? strings.text("settings-write.sheet.reset-title", ["setting": settingTitle])
        : strings.text("settings-write.sheet.title", ["setting": settingTitle])

    let inheritedPluginSet: Set<String>
    if spec.id == "tools.plugins", !isReset, !resolved.isSetInFile,
        case .stringList(let inheritedItems) = resolved.validInheritedValue,
        !inheritedItems.isEmpty
    {
        inheritedPluginSet = Set(inheritedItems)
    } else {
        inheritedPluginSet = []
    }

    func formatSheetValue(_ val: SettingValue) -> String {
        if spec.id == "tools.plugins", !inheritedPluginSet.isEmpty, case .stringList(let items) = val {
            if items.isEmpty { return strings.text("settings-write.sheet.empty-value") }
            return items.map { item in
                inheritedPluginSet.contains(item)
                    ? strings.text("tools.plugins.inherited-item-tag", ["name": item])
                    : item
            }.joined(separator: ", ")
        }
        return formatSettingValueForSheet(spec: spec, value: val, strings: strings)
    }

    var paragraphs: [String] = [
        strings.text("settings-write.sheet.before", [
            "value": formatSheetValue(resolved.effectiveValue),
        ]),
        strings.text("settings-write.sheet.after", [
            "value": formatSheetValue(afterDisplayValue),
        ]),
    ]

    if !inheritedPluginSet.isEmpty, case .stringList(let afterItems) = afterDisplayValue {
        let carried = afterItems.filter { inheritedPluginSet.contains($0) }
        if !carried.isEmpty {
            paragraphs.append(strings.text("tools.plugins.inherited-carried-note", [
                "items": carried.joined(separator: ", "),
            ]))
        }
    }

    if effectiveGate != .none && spec.id == "tools.plugins" {
        paragraphs.append(strings.text("tools.plugins.widen-risk"))
    }

    if strippedOtherPaneCount > 0 {
        let strippedKey = strippedOtherPaneCount == 1
            ? "settings-write.sheet.stripped-unverified.one"
            : "settings-write.sheet.stripped-unverified.other"
        paragraphs.append(strings.text(strippedKey, ["count": String(strippedOtherPaneCount)]))
    }

    if isReset && resolved.hasRawInheritedEnv {
        paragraphs.append(strings.text("settings-write.sheet.reset-env-note"))
    }

    let daemonRunning: Bool
    if case .running = input.daemonState { daemonRunning = true } else { daemonRunning = false }
    paragraphs.append(
        daemonRunning
            ? strings.text("settings-write.sheet.restart-running")
            : strings.text("settings-write.sheet.restart-stopped"))

    if effectiveGate == .owner {
        paragraphs.append(strings.text("settings-write.sheet.auth-note"))
    }

    let confirmation = CapabilityConfirmation(
        title: title,
        paragraphs: paragraphs,
        confirmLabel: isReset
            ? strings.text("settings-write.sheet.reset-confirm")
            : strings.text("settings-write.sheet.confirm"),
        cancelLabel: strings.text("settings-write.sheet.cancel"))

    let digest = settingsPaneChangeDigest(
        settingId: spec.id,
        gate: effectiveGate,
        expectedBeforeBytes: inspected.expectedBytes,
        sanitizedBeforeBytes: sanitizedBaseBytes,
        proposedAfterBytes: proposedAfterBytes)

    let authReason: String? = effectiveGate == .owner
        ? settingsOwnerAuthenticationReason(combinedDecision)
        : nil

    return .success(PreparedSettingsPaneWrite(
        settingId: spec.id,
        pane: pane,
        confirmation: confirmation,
        nextSettings: nextSettings,
        expectedBeforeBytes: inspected.expectedBytes,
        sanitizedBeforeBytes: sanitizedBaseBytes,
        proposedAfterBytes: proposedAfterBytes,
        authorizedSettingValues: authorizedValues,
        decision: combinedDecision,
        effectiveGate: effectiveGate,
        changeDigest: digest,
        authenticationReason: authReason,
        strippedUnverifiedOtherPaneCount: strippedOtherPaneCount,
        warns: effectiveGate != .none,
        isReset: isReset))
}
