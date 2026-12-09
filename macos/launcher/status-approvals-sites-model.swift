// Pure presentation and gated-write models for the Approvals and Sites panes
// (RFC 0023 sections 1.1, 2.1-2.6, 5.1, 5.3, 5.4, and Slice S7).
// No AppKit, no file IO, and no Keychain IO.
//
// Security invariants:
// - Driven directly from `settingSpecs` (`pane == .approvals`, `pane == .sites`).
// - Every origin, scheme, and confirm-hook list is validated strictly through
//   `validateSettingValue` (`status-settings-validator-model.swift`).
// - `prepareSettingsPaneWrite` encodes the proposed version 2 settings bytes,
//   evaluates RFC 0023 S4's `evaluateSettingsBytesGate(beforeData:afterData:)`,
//   carries `expectedBeforeBytes` and `proposedAfterBytes`, restricts
//   `authorizedSettingValues` strictly to the single modified setting (never
//   blessing tampered unrelated settings on disk), and binds owner auth to a
//   canonical SHA-256 `changeDigest`.
// - Never copies an inherited `BROWX_CONFIRM_REQUIRED` or Sites env value into
//   the settings file without running the S4 gate on the real before -> after diff.
// - Respects `BROWX_CONFIG_READONLY` (disables edits and refuses writes fail-closed).

import CryptoKit
import Foundation

// MARK: - Registry lookups and canonical confirm-hook order

/// Ordered confirm hooks matching `ALL_CONFIRM_HOOKS` in `src/util/capabilities.ts`.
let orderedConfirmHooks: [String] = [
    "navigate_off_allowlist",
    "byob_action",
    "native_device_app",
    "native_desktop_app",
    "native_secret_type",
    "file_download",
    "file_upload",
]

/// All settable registry specs assigned to `pane`, in registry order.
func settingSpecsForPane(_ pane: SettingPane) -> [SettingSpec] {
    settingSpecs.filter { $0.pane == pane && $0.status == .settable }
}

// MARK: - Shared pane input and source resolution

enum SettingsPaneSource: String, Equatable {
    case file
    case launchEnvironment
    case `default`
}

/// Snapshot of everything needed to render the Approvals and Sites panes and
/// prepare gated writes against `daemon-settings.json`.
struct SettingsPaneInput: Equatable {
    var settingsFile: CapabilityFileRead
    var keychain: DesktopSealKeychainRead = .missing
    var effectiveRecord: DaemonEffectiveRecordRead = .absent
    var environment: [String: String] = [:]
    var daemonState: DaemonState = .stopped
    var busy: Bool = false
    var lastNotice: String? = nil

    var configReadonly: Bool {
        configReadonlyFromEnvironment(environment)
    }
}

/// Resolved display/edit state for one list-valued registry setting.
private struct ResolvedListSettingState {
    let spec: SettingSpec
    let effectiveItems: [String]
    let source: SettingsPaneSource
    let isSetInFile: Bool
    let hasRawInheritedEnv: Bool
    let validInheritedItems: [String]?
    let invalidInheritedCode: String?
    let pendingRestart: Bool
}

private func defaultStringList(for spec: SettingSpec) -> [String] {
    if case .stringList(let list) = spec.defaultValue {
        return list
    }
    return []
}

private func parseInheritedStringList(
    spec: SettingSpec,
    environment: [String: String]
) -> (hasRaw: Bool, valid: [String]?, invalidCode: String?) {
    guard let envKey = spec.env,
        let raw = environment[envKey]?.trimmingCharacters(in: .whitespacesAndNewlines),
        !raw.isEmpty
    else {
        return (false, nil, nil)
    }
    let items = raw.split(separator: ",")
        .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
        .filter { !$0.isEmpty }
    guard let validator = spec.validator else {
        return (true, nil, "unknown-validator")
    }
    if let code = validateSettingValue(validator: validator, value: .stringList(items)) {
        return (true, nil, code)
    }
    return (true, items, nil)
}

private func inspectSettingsFileForPane(
    _ input: SettingsPaneInput
) -> (settings: DaemonSettings?, expectedBytes: Data?, seal: DesktopSealVerification, fileUnusable: Bool) {
    switch daemonSettingsState(input.settingsFile) {
    case .absent:
        return (nil, nil, .noAllowsToSeal, false)
    case .valid(let parsed):
        guard case .bytes(let data) = input.settingsFile else {
            return (nil, nil, .noAllowsToSeal, true)
        }
        let seal = verifyDesktopListsSeal(settings: parsed, keychain: input.keychain)
        return (parsed, data, seal, false)
    case .invalid, .unreadable:
        return (nil, nil, .noAllowsToSeal, true)
    }
}

private func isListSettingPendingRestart(
    spec: SettingSpec,
    effectiveItems: [String],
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
    let expectedSerialized = effectiveItems.joined(separator: ",")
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

private func resolveListSettingState(
    spec: SettingSpec,
    input: SettingsPaneInput,
    fileSettings: DaemonSettings?,
    seal: DesktopSealVerification
) -> ResolvedListSettingState {
    let inherited = parseInheritedStringList(spec: spec, environment: input.environment)
    let defaultItems = defaultStringList(for: spec)

    let fileList: [String]?
    if let parsed = fileSettings,
        case .stringList(let items) = parsed.settings[spec.id],
        seal == .verified
    {
        fileList = items
    } else {
        fileList = nil
    }

    let effectiveItems: [String]
    let source: SettingsPaneSource
    if let items = fileList {
        effectiveItems = items
        source = .file
    } else if let inheritedValid = inherited.valid {
        effectiveItems = inheritedValid
        source = .launchEnvironment
    } else {
        effectiveItems = defaultItems
        source = .default
    }

    let pending = isListSettingPendingRestart(
        spec: spec,
        effectiveItems: effectiveItems,
        source: source,
        effectiveRecord: input.effectiveRecord)

    return ResolvedListSettingState(
        spec: spec,
        effectiveItems: effectiveItems,
        source: source,
        isSetInFile: fileList != nil,
        hasRawInheritedEnv: inherited.hasRaw,
        validInheritedItems: inherited.valid,
        invalidInheritedCode: inherited.invalidCode,
        pendingRestart: pending)
}

func settingsPaneSourceText(_ source: SettingsPaneSource, strings: AppStrings = .mainBundle) -> String {
    switch source {
    case .file: return strings.text("settings-write.source.file")
    case .launchEnvironment: return strings.text("settings-write.source.env")
    case .default: return strings.text("settings-write.source.default")
    }
}

func settingsPaneResetTitle(hasInheritedEnv: Bool, strings: AppStrings = .mainBundle) -> String {
    hasInheritedEnv
        ? strings.text("settings-write.reset.env-applies")
        : strings.text("settings-write.reset.default")
}

// MARK: - Approvals pane model

struct ApprovalHookRow: Equatable {
    let hook: String
    let title: String
    let description: String
    let riskHint: String
    let isOn: Bool
    /// True for `widensExceptions` hooks (`native_device_app`, `native_desktop_app`)
    /// where turning the hook off is stricter and turning it on widens.
    let isStricterWhenAbsent: Bool
    let enabled: Bool
    let toggleAction: MenuRow.Action
}

struct ApprovalsPane: Equatable {
    let title: String
    let intro: String
    let sectionTitle: String
    let settingId: String
    let source: SettingsPaneSource
    let sourceLabel: String
    let pendingRestart: Bool
    let pendingLabel: String?
    let configReadonly: Bool
    let notices: [String]
    let rows: [ApprovalHookRow]
    let resetButton: CompanionButton?
    let reloadButton: CompanionButton
}

private func confirmHookCopy(
    hook: String,
    strings: AppStrings
) -> (title: String, description: String, riskHint: String) {
    switch hook {
    case "navigate_off_allowlist":
        return (
            strings.text("approvals.hook.navigate-off-allowlist.title"),
            strings.text("approvals.hook.navigate-off-allowlist.desc"),
            strings.text("approvals.hook.navigate-off-allowlist.off-risk")
        )
    case "byob_action":
        return (
            strings.text("approvals.hook.byob-action.title"),
            strings.text("approvals.hook.byob-action.desc"),
            strings.text("approvals.hook.byob-action.off-risk")
        )
    case "native_device_app":
        return (
            strings.text("approvals.hook.native-device-app.title"),
            strings.text("approvals.hook.native-device-app.desc"),
            strings.text("approvals.hook.native-device-app.on-risk")
        )
    case "native_desktop_app":
        return (
            strings.text("approvals.hook.native-desktop-app.title"),
            strings.text("approvals.hook.native-desktop-app.desc"),
            strings.text("approvals.hook.native-desktop-app.on-risk")
        )
    case "native_secret_type":
        return (
            strings.text("approvals.hook.native-secret-type.title"),
            strings.text("approvals.hook.native-secret-type.desc"),
            strings.text("approvals.hook.native-secret-type.off-risk")
        )
    case "file_download":
        return (
            strings.text("approvals.hook.file-download.title"),
            strings.text("approvals.hook.file-download.desc"),
            strings.text("approvals.hook.file-download.off-risk")
        )
    case "file_upload":
        return (
            strings.text("approvals.hook.file-upload.title"),
            strings.text("approvals.hook.file-upload.desc"),
            strings.text("approvals.hook.file-upload.off-risk")
        )
    default:
        return (hook, hook, hook)
    }
}

private func commonPaneNotices(
    input: SettingsPaneInput,
    fileUnusable: Bool,
    seal: DesktopSealVerification,
    strings: AppStrings
) -> [String] {
    var notices: [String] = []
    if input.configReadonly {
        notices.append(strings.text("settings-write.readonly.banner"))
    }
    if fileUnusable {
        notices.append(strings.text("settings-write.file-unusable"))
    } else if case .failed = seal {
        notices.append(strings.text("settings-write.seal-warning"))
    }
    if let last = input.lastNotice, !last.isEmpty {
        notices.append(last)
    }
    return notices
}

/// Build the pure view model for the Approvals pane (RFC 0023 section 5.1 #5).
func buildApprovalsPane(
    _ input: SettingsPaneInput,
    strings: AppStrings = .mainBundle
) -> ApprovalsPane {
    let specs = settingSpecsForPane(.approvals)
    let spec = specs.first ?? settingSpec(id: "approvals.confirmRequired")!
    let inspected = inspectSettingsFileForPane(input)
    let resolved = resolveListSettingState(
        spec: spec,
        input: input,
        fileSettings: inspected.settings,
        seal: inspected.seal)

    let activeSet = Set(resolved.effectiveItems)
    let exceptions = Set(spec.widensExceptions)
    let canEdit = !input.busy && !input.configReadonly && !inspected.fileUnusable

    var notices = commonPaneNotices(
        input: input, fileUnusable: inspected.fileUnusable, seal: inspected.seal, strings: strings)
    if let badCode = resolved.invalidInheritedCode {
        notices.append(strings.text("settings-write.invalid-inherited", ["code": badCode]))
    }

    let rows: [ApprovalHookRow] = orderedConfirmHooks.map { hook in
        let isOn = activeSet.contains(hook)
        let copy = confirmHookCopy(hook: hook, strings: strings)
        let isLastOn = isOn && activeSet.count <= 1
        return ApprovalHookRow(
            hook: hook,
            title: copy.title,
            description: copy.description,
            riskHint: copy.riskHint,
            isOn: isOn,
            isStricterWhenAbsent: exceptions.contains(hook),
            enabled: canEdit && !isLastOn,
            toggleAction: .approvalsSitesSetting(.toggleConfirmHook(hook, on: !isOn)))
    }

    let resetButton: CompanionButton? = resolved.isSetInFile
        ? CompanionButton(
            title: settingsPaneResetTitle(hasInheritedEnv: resolved.hasRawInheritedEnv, strings: strings),
            action: .approvalsSitesSetting(.resetSetting(spec.id)),
            enabled: canEdit)
        : nil

    let sourceText = settingsPaneSourceText(resolved.source, strings: strings)
    return ApprovalsPane(
        title: strings.text("approvals.pane.title"),
        intro: strings.text("approvals.pane.intro"),
        sectionTitle: strings.text("approvals.section.hooks"),
        settingId: spec.id,
        source: resolved.source,
        sourceLabel: strings.text("settings-write.source.label", ["source": sourceText]),
        pendingRestart: resolved.pendingRestart,
        pendingLabel: resolved.pendingRestart ? strings.text("settings-write.pending-restart") : nil,
        configReadonly: input.configReadonly,
        notices: notices,
        rows: rows,
        resetButton: resetButton,
        reloadButton: CompanionButton(
            title: strings.text("settings-write.reload"),
            action: .approvalsSitesSetting(.reloadApprovals),
            enabled: !input.busy))
}

// MARK: - Sites pane model

struct SitesItemRow: Equatable {
    let value: String
    let fromFile: Bool
    let removeButton: CompanionButton
}

struct SitesSectionModel: Equatable {
    let settingId: String
    let title: String
    let description: String
    let emptyText: String
    let source: SettingsPaneSource
    let sourceLabel: String
    let pendingRestart: Bool
    let pendingLabel: String?
    let invalidInheritedNotice: String?
    let rows: [SitesItemRow]
    let addButton: CompanionButton
    let resetButton: CompanionButton?
}

struct SitesPane: Equatable {
    let title: String
    let intro: String
    let configReadonly: Bool
    let notices: [String]
    let sections: [SitesSectionModel]
    let reloadButton: CompanionButton
}

private func sitesSectionCopy(
    spec: SettingSpec,
    strings: AppStrings
) -> (title: String, desc: String, empty: String, addButton: String) {
    switch spec.id {
    case "sites.allowedOrigins":
        return (
            strings.text("sites.allowed.title"),
            strings.text("sites.allowed.desc"),
            strings.text("sites.allowed.empty"),
            strings.text("sites.allowed.add-button")
        )
    case "sites.blockedOrigins":
        return (
            strings.text("sites.blocked.title"),
            strings.text("sites.blocked.desc"),
            strings.text("sites.blocked.empty"),
            strings.text("sites.blocked.add-button")
        )
    case "sites.extraSchemes":
        return (
            strings.text("sites.schemes.title"),
            strings.text("sites.schemes.desc"),
            strings.text("sites.schemes.empty"),
            strings.text("sites.schemes.add-button")
        )
    default:
        return (spec.title, spec.title, strings.text("settings-write.sheet.empty-value"), strings.text("sites.button.add"))
    }
}

/// Build the pure view model for the Sites pane (RFC 0023 section 5.1 #6).
func buildSitesPane(
    _ input: SettingsPaneInput,
    strings: AppStrings = .mainBundle
) -> SitesPane {
    let specs = settingSpecsForPane(.sites)
    let inspected = inspectSettingsFileForPane(input)
    let canEdit = !input.busy && !input.configReadonly && !inspected.fileUnusable
    let notices = commonPaneNotices(
        input: input, fileUnusable: inspected.fileUnusable, seal: inspected.seal, strings: strings)

    let sections: [SitesSectionModel] = specs.map { spec in
        let resolved = resolveListSettingState(
            spec: spec,
            input: input,
            fileSettings: inspected.settings,
            seal: inspected.seal)
        let copy = sitesSectionCopy(spec: spec, strings: strings)
        let sourceText = settingsPaneSourceText(resolved.source, strings: strings)
        let removeTitle = strings.text("sites.button.remove")
        let rows: [SitesItemRow] = resolved.effectiveItems.map { value in
            let removeAction: ApprovalsSitesAction = spec.id == "sites.extraSchemes"
                ? .removeExtraScheme(value)
                : .removeOrigin(settingId: spec.id, origin: value)
            return SitesItemRow(
                value: value,
                fromFile: resolved.isSetInFile,
                removeButton: CompanionButton(
                    title: removeTitle,
                    action: .approvalsSitesSetting(removeAction),
                    enabled: canEdit))
        }
        let addAction: ApprovalsSitesAction = spec.id == "sites.extraSchemes"
            ? .promptAddExtraScheme
            : .promptAddOrigin(settingId: spec.id)
        let resetBtn: CompanionButton? = resolved.isSetInFile
            ? CompanionButton(
                title: settingsPaneResetTitle(hasInheritedEnv: resolved.hasRawInheritedEnv, strings: strings),
                action: .approvalsSitesSetting(.resetSetting(spec.id)),
                enabled: canEdit)
            : nil
        let invalidNotice = resolved.invalidInheritedCode.map {
            strings.text("settings-write.invalid-inherited", ["code": $0])
        }
        return SitesSectionModel(
            settingId: spec.id,
            title: copy.title,
            description: copy.desc,
            emptyText: copy.empty,
            source: resolved.source,
            sourceLabel: strings.text("settings-write.source.label", ["source": sourceText]),
            pendingRestart: resolved.pendingRestart,
            pendingLabel: resolved.pendingRestart ? strings.text("settings-write.pending-restart") : nil,
            invalidInheritedNotice: invalidNotice,
            rows: rows,
            addButton: CompanionButton(
                title: copy.addButton,
                action: .approvalsSitesSetting(addAction),
                enabled: canEdit && resolved.effectiveItems.count < maxSettingListItems),
            resetButton: resetBtn)
    }

    return SitesPane(
        title: strings.text("sites.pane.title"),
        intro: strings.text("sites.pane.intro"),
        configReadonly: input.configReadonly,
        notices: notices,
        sections: sections,
        reloadButton: CompanionButton(
            title: strings.text("settings-write.reload"),
            action: .approvalsSitesSetting(.reloadSites),
            enabled: !input.busy))
}

// MARK: - Shared gated settings write preparation

enum SettingsPaneMutation: Equatable {
    case toggleConfirmHook(hook: String, enabled: Bool)
    case resetSetting(id: String)
    case addOrigin(settingId: String, origin: String)
    case removeOrigin(settingId: String, origin: String)
    case addExtraScheme(scheme: String)
    case removeExtraScheme(scheme: String)
}

enum SettingsPaneWriteRefusal: Error, Equatable {
    case busy
    case configReadonly
    case fileUnusable
    case unknownSetting(String)
    case validationFailed(code: String, message: String)
    case noChange
    case encodeFailed(DaemonSettingsError)
    case invalidProposal(code: String)

    func localizedMessage(strings: AppStrings = .mainBundle) -> String {
        switch self {
        case .busy:
            return strings.text("settings-write.busy")
        case .configReadonly:
            return strings.text("settings-write.readonly.refused")
        case .fileUnusable:
            return strings.text("settings-write.file-unusable")
        case .unknownSetting(let id):
            return strings.text("settings-write.invalid-proposal", ["code": id])
        case .validationFailed(_, let message):
            return message
        case .noChange:
            return strings.text("settings-write.no-change")
        case .encodeFailed(let err):
            return strings.text("settings-write.invalid-proposal", ["code": err.code])
        case .invalidProposal(let code):
            return strings.text("settings-write.invalid-proposal", ["code": code])
        }
    }
}

/// Prepared, validated, and S4-gated write to `daemon-settings.json` v2.
struct PreparedSettingsPaneWrite: Equatable {
    let settingId: String
    let pane: SettingPane
    let confirmation: CapabilityConfirmation
    let nextSettings: DaemonSettings
    let expectedBeforeBytes: Data?
    let proposedAfterBytes: Data
    /// Per-setting authorized values passed to `writeSealedDaemonSettings`.
    /// Carries ONLY the setting edited by this action (empty on reset), so
    /// tampered unrelated disk entries are never blessed.
    let authorizedSettingValues: [String: SettingValue]
    /// Raw RFC 0023 S4 bytes-gate decision on `expectedBeforeBytes -> proposedAfterBytes`.
    let decision: SettingsGateDecision
    /// Strictest gate combining the S4 bytes-gate decision and any inherited-env widening.
    let effectiveGate: SettingGate
    /// Canonical SHA-256 fingerprint binding a single-use `OwnerAuthProof` to this exact change.
    let changeDigest: String
    let authenticationReason: String?
    let warns: Bool
    let isReset: Bool

    var needsOwnerAuthentication: Bool { effectiveGate == .owner }
}

/// How one confirmed Approvals/Sites change ended before writing.
enum SettingsPaneGateOutcome: Equatable {
    case cancelled
    case refused(String)
    case proceed(OwnerAuthProof?)
}

/// Canonical SHA-256 hex digest binding a single-use `OwnerAuthProof` to the
/// exact setting ID, effective gate, expected before-bytes, and proposed after-bytes.
func settingsPaneChangeDigest(
    settingId: String,
    gate: SettingGate,
    expectedBeforeBytes: Data?,
    proposedAfterBytes: Data
) -> String {
    let beforeHash = SHA256.hash(data: expectedBeforeBytes ?? Data())
        .map { String(format: "%02x", $0) }.joined()
    let afterHash = SHA256.hash(data: proposedAfterBytes)
        .map { String(format: "%02x", $0) }.joined()
    let payload = [
        "browxai-settings-pane-write-v1",
        "id:\(settingId)",
        "gate:\(gate.rawValue)",
        "before:\(beforeHash)",
        "after:\(afterHash)",
    ].joined(separator: "\n") + "\n"
    return SHA256.hash(data: Data(payload.utf8))
        .map { String(format: "%02x", $0) }.joined()
}

private func validationMessage(
    specId: String,
    code: String,
    strings: AppStrings
) -> String {
    switch code {
    case "empty-list":
        if specId == "approvals.confirmRequired" {
            return strings.text("approvals.error.last-hook")
        }
        return strings.text("settings-write.invalid-proposal", ["code": code])
    case "url-userinfo-not-allowed":
        return strings.text("sites.validation.userinfo")
    case "invalid-origin":
        return strings.text("sites.validation.invalid-origin")
    case "invalid-scheme":
        return strings.text("sites.validation.invalid-scheme")
    case "capability-gated-scheme":
        return strings.text("sites.validation.gated-scheme")
    case "duplicate-item":
        return strings.text("sites.validation.duplicate")
    case "too-many-items":
        return strings.text("sites.validation.too-many")
    default:
        if specId == "sites.allowedOrigins" || specId == "sites.blockedOrigins" {
            return strings.text("sites.validation.invalid-origin")
        }
        if specId == "sites.extraSchemes" {
            return strings.text("sites.validation.invalid-scheme")
        }
        return strings.text("settings-write.invalid-proposal", ["code": code])
    }
}

private func localizedSettingDisplayTitle(spec: SettingSpec, strings: AppStrings) -> String {
    switch spec.id {
    case "approvals.confirmRequired":
        return strings.text("approvals.pane.title")
    case "sites.allowedOrigins":
        return strings.text("sites.allowed.title")
    case "sites.blockedOrigins":
        return strings.text("sites.blocked.title")
    case "sites.extraSchemes":
        return strings.text("sites.schemes.title")
    default:
        return spec.title
    }
}

private func formatListForConfirmation(_ items: [String], strings: AppStrings) -> String {
    items.isEmpty ? strings.text("settings-write.sheet.empty-value") : items.joined(separator: ", ")
}

private func wideningRiskParagraphs(
    spec: SettingSpec,
    beforeList: [String],
    afterList: [String],
    strings: AppStrings
) -> [String] {
    switch spec.id {
    case "approvals.confirmRequired":
        let beforeSet = Set(beforeList)
        let afterSet = Set(afterList)
        let exceptions = Set(spec.widensExceptions)
        var risks: [String] = []
        for hook in orderedConfirmHooks {
            let wasOn = beforeSet.contains(hook)
            let isOn = afterSet.contains(hook)
            let widened = exceptions.contains(hook) ? (!wasOn && isOn) : (wasOn && !isOn)
            if widened {
                risks.append(confirmHookCopy(hook: hook, strings: strings).riskHint)
            }
        }
        return risks
    case "sites.allowedOrigins":
        if !beforeList.isEmpty && afterList.isEmpty {
            return [strings.text("sites.allowed.empty-widen-risk")]
        }
        return [strings.text("sites.allowed.widen-risk")]
    case "sites.blockedOrigins":
        return [strings.text("sites.blocked.widen-risk")]
    case "sites.extraSchemes":
        return [strings.text("sites.schemes.widen-risk")]
    default:
        return []
    }
}

/// Prepare one Approvals or Sites mutation for confirmation, owner authentication
/// (when required by RFC 0023 S4), and sealed compare-before-write persistence.
func prepareSettingsPaneWrite(
    _ mutation: SettingsPaneMutation,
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
    case .toggleConfirmHook:
        settingId = "approvals.confirmRequired"
    case .resetSetting(let id):
        settingId = id
    case .addOrigin(let id, _), .removeOrigin(let id, _):
        settingId = id
    case .addExtraScheme, .removeExtraScheme:
        settingId = "sites.extraSchemes"
    }

    guard let spec = settingSpec(id: settingId),
        spec.status == .settable,
        let pane = spec.pane,
        pane == .approvals || pane == .sites,
        let validator = spec.validator
    else {
        return .failure(.unknownSetting(settingId))
    }

    if case .addOrigin = mutation,
        spec.id != "sites.allowedOrigins" && spec.id != "sites.blockedOrigins"
    {
        return .failure(.unknownSetting(settingId))
    }
    if case .removeOrigin = mutation,
        spec.id != "sites.allowedOrigins" && spec.id != "sites.blockedOrigins"
    {
        return .failure(.unknownSetting(settingId))
    }

    let resolved = resolveListSettingState(
        spec: spec,
        input: input,
        fileSettings: inspected.settings,
        seal: inspected.seal)

    let timestamp = formatDesktopTimestamp(now)
    let migratedBase: DaemonSettings
    if let existing = inspected.settings {
        let migrated = migrateDaemonSettingsToV2(existing, addedTimestamp: timestamp)
        if inspected.seal == .verified || !hasV2SealedDesktopFields(migrated) {
            migratedBase = migrated
        } else {
            // SECURITY: Strip unverified allows and widening settings from a tampered
            // or unsealed disk file so proposed bytes and saved settings never bless them.
            migratedBase = sanitizeDesktopAllowsForSealedWrite(
                migrated,
                verifiedPriorAllows: [:],
                verifiedPriorDesktopApp: nil,
                verifiedPriorAxTree: [],
                verifiedPriorSettings: [:])
        }
    } else {
        migratedBase = DaemonSettings(version: daemonSettingsVersionV2)
    }

    var nextSettings = migratedBase
    let authorizedValues: [String: SettingValue]
    let afterDisplayList: [String]
    let isReset: Bool

    switch mutation {
    case .toggleConfirmHook(let hook, let enabled):
        if let errCode = validateSettingValue(validator: validator, value: .stringList([hook])) {
            return .failure(.validationFailed(
                code: errCode,
                message: validationMessage(specId: spec.id, code: errCode, strings: strings)))
        }
        var nextList = resolved.effectiveItems
        if enabled {
            if nextList.contains(hook) {
                return .failure(.noChange)
            }
            nextList.append(hook)
        } else {
            guard nextList.contains(hook) else {
                return .failure(.noChange)
            }
            nextList.removeAll { $0 == hook }
        }
        // Keep canonical confirm-hook order for deterministic file output.
        let nextSet = Set(nextList)
        let orderedNext = orderedConfirmHooks.filter { nextSet.contains($0) }
        let value = SettingValue.stringList(orderedNext)
        if let errCode = validateSettingValue(validator: validator, value: value) {
            return .failure(.validationFailed(
                code: errCode,
                message: validationMessage(specId: spec.id, code: errCode, strings: strings)))
        }
        nextSettings.settings[spec.id] = value
        authorizedValues = [spec.id: value]
        afterDisplayList = orderedNext
        isReset = false

    case .addOrigin(_, let rawOrigin):
        let candidate = rawOrigin.trimmingCharacters(in: .whitespacesAndNewlines)
        if let singleErr = validateSettingValue(validator: validator, value: .stringList([candidate])) {
            return .failure(.validationFailed(
                code: singleErr,
                message: validationMessage(specId: spec.id, code: singleErr, strings: strings)))
        }
        let nextList = resolved.effectiveItems + [candidate]
        let value = SettingValue.stringList(nextList)
        if let listErr = validateSettingValue(validator: validator, value: value) {
            return .failure(.validationFailed(
                code: listErr,
                message: validationMessage(specId: spec.id, code: listErr, strings: strings)))
        }
        nextSettings.settings[spec.id] = value
        authorizedValues = [spec.id: value]
        afterDisplayList = nextList
        isReset = false

    case .removeOrigin(_, let origin):
        guard resolved.effectiveItems.contains(origin) else {
            return .failure(.noChange)
        }
        let nextList = resolved.effectiveItems.filter { $0 != origin }
        let value = SettingValue.stringList(nextList)
        if let listErr = validateSettingValue(validator: validator, value: value) {
            return .failure(.validationFailed(
                code: listErr,
                message: validationMessage(specId: spec.id, code: listErr, strings: strings)))
        }
        nextSettings.settings[spec.id] = value
        authorizedValues = [spec.id: value]
        afterDisplayList = nextList
        isReset = false

    case .addExtraScheme(let rawScheme):
        let candidate = rawScheme.trimmingCharacters(in: .whitespacesAndNewlines)
        if let singleErr = validateSettingValue(validator: validator, value: .stringList([candidate])) {
            return .failure(.validationFailed(
                code: singleErr,
                message: validationMessage(specId: spec.id, code: singleErr, strings: strings)))
        }
        let nextList = resolved.effectiveItems + [candidate]
        let value = SettingValue.stringList(nextList)
        if let listErr = validateSettingValue(validator: validator, value: value) {
            return .failure(.validationFailed(
                code: listErr,
                message: validationMessage(specId: spec.id, code: listErr, strings: strings)))
        }
        nextSettings.settings[spec.id] = value
        authorizedValues = [spec.id: value]
        afterDisplayList = nextList
        isReset = false

    case .removeExtraScheme(let scheme):
        guard resolved.effectiveItems.contains(scheme) else {
            return .failure(.noChange)
        }
        let nextList = resolved.effectiveItems.filter { $0 != scheme }
        let value = SettingValue.stringList(nextList)
        if let listErr = validateSettingValue(validator: validator, value: value) {
            return .failure(.validationFailed(
                code: listErr,
                message: validationMessage(specId: spec.id, code: listErr, strings: strings)))
        }
        nextSettings.settings[spec.id] = value
        authorizedValues = [spec.id: value]
        afterDisplayList = nextList
        isReset = false

    case .resetSetting:
        guard resolved.isSetInFile else {
            return .failure(.noChange)
        }
        nextSettings.settings.removeValue(forKey: spec.id)
        authorizedValues = [:]
        afterDisplayList = resolved.validInheritedItems ?? defaultStringList(for: spec)
        isReset = true
    }

    // Clear stale seal metadata on the unsealed proposal bytes (`writeSealedDaemonSettings`
    // computes the fresh v4 HMAC seal and increments generation on disk write).
    nextSettings.desktopListsGeneration = nil
    nextSettings.desktopListsSeal = nil

    let proposedAfterBytes: Data
    switch encodeDaemonSettings(nextSettings) {
    case .failure(let err):
        return .failure(.encodeFailed(err))
    case .success(let encoded):
        proposedAfterBytes = encoded
    }

    // Evaluate RFC 0023 S4 gate on the real before -> after file bytes.
    let fileDecision = evaluateSettingsBytesGate(
        beforeData: inspected.expectedBytes,
        afterData: proposedAfterBytes)
    if let invalidCode = fileDecision.invalidCode {
        return .failure(.invalidProposal(code: invalidCode))
    }

    // Also guard against loosening a stricter valid inherited env value when
    // copying it into the file on an explicit edit.
    var effectiveGate = fileDecision.gate
    var wideningChanges = fileDecision.wideningChanges
    if !isReset, resolved.source == .launchEnvironment,
        let inheritedItems = resolved.validInheritedItems,
        let newVal = nextSettings.settings[spec.id]
    {
        let inheritedEval = evaluateSettingChange(
            spec: spec,
            before: .stringList(inheritedItems),
            after: newVal)
        if inheritedEval.widens {
            effectiveGate = SettingGate.strictest(effectiveGate, inheritedEval.gate)
            if !wideningChanges.contains(where: { $0.id == spec.id }) {
                wideningChanges.append(SettingsGateChange(
                    id: spec.id, pane: spec.pane, gate: inheritedEval.gate, ownerItems: inheritedEval.ownerItems))
            }
        }
    }

    let effectiveDecision = SettingsGateDecision(
        gate: effectiveGate,
        wideningChanges: wideningChanges,
        invalidCode: nil)

    let settingTitle = localizedSettingDisplayTitle(spec: spec, strings: strings)
    let title = isReset
        ? strings.text("settings-write.sheet.reset-title", ["setting": settingTitle])
        : strings.text("settings-write.sheet.title", ["setting": settingTitle])

    var paragraphs: [String] = [
        strings.text("settings-write.sheet.before", [
            "value": formatListForConfirmation(resolved.effectiveItems, strings: strings),
        ]),
        strings.text("settings-write.sheet.after", [
            "value": formatListForConfirmation(afterDisplayList, strings: strings),
        ]),
    ]

    if effectiveGate != .none {
        let riskBefore: [String]
        let riskAfter: [String]
        if isReset {
            riskBefore = resolved.effectiveItems
            riskAfter = defaultStringList(for: spec)
        } else {
            // Compare against both the displayed effective list and the file's previous list
            // (default when unset in file) so inherited env adoption clearly states every risk.
            let fileBefore: [String]
            if let existing = inspected.settings,
                case .stringList(let list) = existing.settings[spec.id],
                inspected.seal == .verified
            {
                fileBefore = list
            } else {
                fileBefore = defaultStringList(for: spec)
            }
            riskBefore = fileBefore
            riskAfter = afterDisplayList
        }
        var risks = wideningRiskParagraphs(
            spec: spec, beforeList: riskBefore, afterList: riskAfter, strings: strings)
        if !isReset, resolved.source == .launchEnvironment {
            for r in wideningRiskParagraphs(
                spec: spec, beforeList: resolved.effectiveItems, afterList: afterDisplayList, strings: strings)
                where !risks.contains(r)
            {
                risks.append(r)
            }
        }
        paragraphs.append(contentsOf: risks)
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
        proposedAfterBytes: proposedAfterBytes)

    let authReason: String? = effectiveGate == .owner
        ? settingsOwnerAuthenticationReason(effectiveDecision)
        : nil

    return .success(PreparedSettingsPaneWrite(
        settingId: spec.id,
        pane: pane,
        confirmation: confirmation,
        nextSettings: nextSettings,
        expectedBeforeBytes: inspected.expectedBytes,
        proposedAfterBytes: proposedAfterBytes,
        authorizedSettingValues: authorizedValues,
        decision: fileDecision,
        effectiveGate: effectiveGate,
        changeDigest: digest,
        authenticationReason: authReason,
        warns: effectiveGate != .none,
        isReset: isReset))
}

/// Drive a prepared Approvals/Sites change through its confirmation sheet and,
/// when `effectiveGate == .owner`, `LAContext` owner authentication minting a
/// single-use, digest-bound `OwnerAuthProof`.
func runSettingsPaneWriteGate(
    _ prepared: PreparedSettingsPaneWrite,
    confirm: (PreparedSettingsPaneWrite) -> Bool,
    authenticator: OwnerAuthenticator,
    strings: AppStrings = .mainBundle,
    authenticating: () -> Void = {},
    completion: @escaping (SettingsPaneGateOutcome) -> Void
) {
    if let invalidCode = prepared.decision.invalidCode {
        completion(.refused(strings.text("settings-write.invalid-proposal", ["code": invalidCode])))
        return
    }
    guard confirm(prepared) else {
        completion(.cancelled)
        return
    }
    guard prepared.needsOwnerAuthentication else {
        completion(.proceed(nil))
        return
    }
    let reason = prepared.authenticationReason
        ?? settingsOwnerAuthenticationReason(prepared.decision)
    authenticating()
    authenticateForOwnerProof(
        authenticator: authenticator,
        reason: reason,
        changeDigest: prepared.changeDigest
    ) { result in
        switch result {
        case .authenticated(let proof):
            completion(.proceed(proof))
        case .cancelled:
            completion(.refused(strings.text("settings-write.auth.cancelled")))
        case .failed:
            completion(.refused(strings.text("settings-write.auth.failed")))
        case .unavailable:
            completion(.refused(strings.text("settings-write.auth.unavailable")))
        }
    }
}
