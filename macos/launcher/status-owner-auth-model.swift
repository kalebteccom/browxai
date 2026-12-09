// Pure model for the settings-file gate and owner authentication (RFC 0023
// section 2.6; RFC 0025 section 3.3). No AppKit and no LocalAuthentication:
// the authenticator is injected, so status-model-check.swift drives the whole
// flow with a fake. status-owner-auth.swift holds the thin LAContext adapter.
//
// Replaces the RFC 0020 special cases (`humanGateCapabilitiesTurnedOn` and the
// section 10.3 web accessibility tree rule) with one pure registry-driven gate
// function over every settable entry in `settingSpecs`:
// - Compares effective `before` and `after` values in each entry's `widens`
//   direction (`add`, `remove`, `up`, `down`, `true`, `false`, `set`, `order`,
//   `none`), honoring `widensExceptions`, `emptyWidens`, `ownerValues`,
//   case-insensitive macOS bundle IDs, and RFC 0025 section 3.1 high-reach
//   migrated-to-confirmed promotions.
// - Takes the strictest required gate across all widening changes in a batch
//   (`owner > sheet > none`). Narrowing changes never require owner auth.
// - Fails closed to `.owner` with an `invalidCode` if `after` contains any
//   unknown, hard-line, top-level-smuggled, store-only, or invalid setting.
// - An absent or unparseable `before` file counts as registry defaults.
//
// Order for one change: the confirmation sheet, then authentication when the
// gate is `.owner`, then the write. A cancelled, failed or unavailable
// authentication writes nothing and says "Nothing was changed."

import Foundation

// MARK: - Authenticator protocol

/// What the system authentication sheet returned.
enum OwnerAuthenticationResult: Equatable {
    case authenticated
    /// The person cancelled the sheet, or the system or app cancelled it.
    case cancelled
    /// The sheet ran and the person did not authenticate.
    case failed
    /// The Mac could not ask: no login password set, or the policy cannot run.
    case unavailable
}

/// Non-forgeable, single-use, change-bound proof token minted ONLY when
/// `OwnerAuthenticator.authenticate` returns `.authenticated`.
///
/// SECURITY:
/// - `init` is `fileprivate` to this file, so no caller can synthesize a proof.
/// - Bound to `changeDigest` (canonical SHA-256 fingerprint of the prepared
///   operation, sorted target bundle IDs, and expected signer team IDs).
/// - `final class` with an `NSLock`-guarded `consumed` flag: calling `consume`
///   succeeds AT MOST ONCE and only when `expectedDigest == changeDigest`,
///   blocking replay and cross-change reuse.
final class OwnerAuthProof: Equatable {
    let reason: String
    let changeDigest: String
    private let lock = NSLock()
    private var consumed = false

    fileprivate init(reason: String, changeDigest: String) {
        self.reason = reason
        self.changeDigest = changeDigest
    }

    /// Atomically verify `expectedDigest` and consume this proof token.
    /// Returns true on the first matching call only; every subsequent call or
    /// mismatched digest returns false.
    func consume(expectedDigest: String) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        guard !consumed, !changeDigest.isEmpty, changeDigest == expectedDigest else {
            return false
        }
        consumed = true
        return true
    }

    var isConsumed: Bool {
        lock.lock()
        defer { lock.unlock() }
        return consumed
    }

    static func == (lhs: OwnerAuthProof, rhs: OwnerAuthProof) -> Bool {
        lhs === rhs
    }
}

/// Result of authenticating the Mac owner for a widening write that requires a
/// non-forgeable, single-use `OwnerAuthProof`.
enum OwnerAuthProofResult: Equatable {
    case authenticated(OwnerAuthProof)
    case cancelled
    case failed
    case unavailable
}

/// Run `authenticator.authenticate(reason:)` and mint a non-forgeable,
/// single-use `OwnerAuthProof` bound to `changeDigest` ONLY when the system
/// sheet reports `.authenticated`.
func authenticateForOwnerProof(
    authenticator: OwnerAuthenticator,
    reason: String,
    changeDigest: String,
    completion: @escaping (OwnerAuthProofResult) -> Void
) {
    var answered = false
    authenticator.authenticate(reason: reason) { result in
        guard !answered else { return }
        answered = true
        switch result {
        case .authenticated:
            completion(.authenticated(OwnerAuthProof(reason: reason, changeDigest: changeDigest)))
        case .cancelled:
            completion(.cancelled)
        case .failed:
            completion(.failed)
        case .unavailable:
            completion(.unavailable)
        }
    }
}

/// Asks the person at the Mac to authenticate as its owner (Touch ID, a paired
/// Apple Watch or the login password). `completion` runs once, on the main thread.
protocol OwnerAuthenticator {
    func authenticate(reason: String, completion: @escaping (OwnerAuthenticationResult) -> Void)
    /// Take down a sheet that is up. Its completion may still run, with
    /// `.cancelled`; a caller that cancelled ignores it.
    func cancel()
}

/// Alias used by the desktop prompt flow (RFC 0025 Slice P5).
typealias DesktopOwnerAuthenticator = OwnerAuthenticator

extension OwnerAuthenticator {
    func cancel() {}
}

// MARK: - Gate strength and pane labels

extension SettingGate {
    /// Strictness rank: `.owner` (2) > `.sheet` (1) > `.none` (0).
    var strength: Int {
        switch self {
        case .none: return 0
        case .sheet: return 1
        case .owner: return 2
        }
    }

    static func strictest(_ a: SettingGate, _ b: SettingGate) -> SettingGate {
        a.strength >= b.strength ? a : b
    }
}

/// Human-facing pane title used in batched owner authentication reasons
/// (RFC 0023 section 2.6).
func settingPaneDisplayName(_ pane: SettingPane) -> String {
    switch pane {
    case .overview: return "Overview"
    case .permissions: return "Permissions"
    case .capabilities: return "Capabilities"
    case .desktopApps: return "Desktop Apps"
    case .approvals: return "Approvals"
    case .sites: return "Sites"
    case .browser: return "Browser"
    case .attach: return "Attach"
    case .phones: return "Phones"
    case .credentials: return "Credentials"
    case .storage: return "Storage"
    case .diagnostics: return "Diagnostics"
    case .tools: return "Tools"
    case .mcpClients: return "MCP Clients"
    case .settings: return "Settings"
    case .advanced: return "Advanced"
    }
}

// MARK: - Pure registry-driven gate function (RFC 0023 section 2.6)

/// Result of comparing one setting's effective `before` and `after` values.
struct SettingChangeEvaluation: Equatable {
    let widens: Bool
    let gate: SettingGate
    /// Specific widening items that matched `spec.ownerValues` (in `after` order).
    let ownerItems: [String]
}

/// One widening setting change recorded in a `SettingsGateDecision`.
struct SettingsGateChange: Equatable {
    let id: String
    let pane: SettingPane?
    let gate: SettingGate
    let ownerItems: [String]
}

/// Gate decision for a whole settings file write (single key or batched Apply).
struct SettingsGateDecision: Equatable {
    /// Strongest gate required across all widening changes (`owner > sheet > none`).
    /// Fails closed to `.owner` whenever `invalidCode != nil`.
    let gate: SettingGate
    /// All widening changes in registry order.
    let wideningChanges: [SettingsGateChange]
    /// Stable refusal code when `after` failed structural/registry/value validation.
    let invalidCode: String?

    var needsOwnerAuthentication: Bool { gate == .owner }
    var needsSheet: Bool { gate == .sheet || gate == .owner }
    var ownerChanges: [SettingsGateChange] { wideningChanges.filter { $0.gate == .owner } }
    var ownerCapabilityNames: [String] {
        wideningChanges.first(where: { $0.id == "capabilities.enabled" })?.ownerItems ?? []
    }
}

private func upgradeGate(_ base: SettingGate, hitsOwnerValue: Bool) -> SettingGate {
    hitsOwnerValue ? .owner : base
}

private func settingOwnerStrings(_ spec: SettingSpec) -> [String] {
    spec.ownerValues.compactMap { token in
        if case .string(let s) = token { return s }
        return nil
    }
}

private func settingOwnerInts(_ spec: SettingSpec) -> [Int] {
    spec.ownerValues.compactMap { token in
        if case .int(let n) = token { return n }
        return nil
    }
}

private func settingDefaultAsValue(_ def: SettingDefault) -> SettingValue? {
    switch def {
    case .none: return nil
    case .bool(let b): return .bool(b)
    case .int(let n): return .int(n)
    case .string(let s): return .string(s)
    case .stringList(let list): return .stringList(list)
    case .emptyMap: return .originMap([:])
    }
}

/// Classify whether changing `spec` from effective value `before` to `after`
/// widens posture and which gate (`.none`, `.sheet`, `.owner`) applies
/// (RFC 0023 sections 2.2 and 2.6).
func evaluateSettingChange(
    spec: SettingSpec,
    before: SettingValue?,
    after: SettingValue?
) -> SettingChangeEvaluation {
    if case .none = spec.widens, !spec.emptyWidens, spec.widensExceptions.isEmpty {
        return SettingChangeEvaluation(widens: false, gate: .none, ownerItems: [])
    }

    switch spec.widens {
    case .add, .remove:
        let isAdd: Bool
        if case .add = spec.widens { isAdd = true } else { isAdd = false }

        if spec.type == .map {
            let prev: [String: [String]]
            if case .originMap(let m)? = before { prev = m } else { prev = [:] }
            let next: [String: [String]]
            if case .originMap(let m)? = after { next = m } else { next = [:] }
            var widened = false
            if isAdd {
                for (acct, origins) in next {
                    let prevSet = Set(prev[acct] ?? [])
                    if origins.contains(where: { !prevSet.contains($0) }) {
                        widened = true
                        break
                    }
                }
            } else {
                for (acct, origins) in prev {
                    let nextSet = Set(next[acct] ?? [])
                    if origins.contains(where: { !nextSet.contains($0) }) {
                        widened = true
                        break
                    }
                }
            }
            return SettingChangeEvaluation(
                widens: widened, gate: widened ? spec.gate : .none, ownerItems: [])
        }

        let prevList: [String]
        if case .stringList(let list)? = before { prevList = list } else { prevList = [] }
        let nextList: [String]
        if case .stringList(let list)? = after { nextList = list } else { nextList = [] }

        if spec.emptyWidens {
            if prevList.isEmpty {
                return SettingChangeEvaluation(widens: false, gate: .none, ownerItems: [])
            }
            if nextList.isEmpty {
                return SettingChangeEvaluation(widens: true, gate: spec.gate, ownerItems: [])
            }
        }

        let keyOf: (String) -> String = spec.type == .bundleIdList ? { $0.lowercased() } : { $0 }
        let prevSet = Set(prevList.map(keyOf))
        let nextSet = Set(nextList.map(keyOf))
        let exceptions = Set(spec.widensExceptions.map(keyOf))
        var wideningItems: [String] = []
        var seenWidening = Set<String>()

        for item in nextList {
            let k = keyOf(item)
            if prevSet.contains(k) || seenWidening.contains(k) { continue }
            if (isAdd && !exceptions.contains(k)) || (!isAdd && exceptions.contains(k)) {
                seenWidening.insert(k)
                wideningItems.append(item)
            }
        }
        for item in prevList {
            let k = keyOf(item)
            if nextSet.contains(k) || seenWidening.contains(k) { continue }
            if (!isAdd && !exceptions.contains(k)) || (isAdd && exceptions.contains(k)) {
                seenWidening.insert(k)
                wideningItems.append(item)
            }
        }
        if wideningItems.isEmpty {
            return SettingChangeEvaluation(widens: false, gate: .none, ownerItems: [])
        }
        let ownerStrings = Set(settingOwnerStrings(spec).map(keyOf))
        let ownerItems = wideningItems.filter { ownerStrings.contains(keyOf($0)) }
        return SettingChangeEvaluation(
            widens: true,
            gate: upgradeGate(spec.gate, hitsOwnerValue: !ownerItems.isEmpty),
            ownerItems: ownerItems)

    case .up, .down:
        guard case .int(let prev)? = before, case .int(let next)? = after else {
            return SettingChangeEvaluation(widens: false, gate: .none, ownerItems: [])
        }
        let widened: Bool
        if case .up = spec.widens { widened = next > prev } else { widened = next < prev }
        if !widened {
            return SettingChangeEvaluation(widens: false, gate: .none, ownerItems: [])
        }
        let hitsOwner = settingOwnerInts(spec).contains(next)
        return SettingChangeEvaluation(
            widens: true, gate: upgradeGate(spec.gate, hitsOwnerValue: hitsOwner), ownerItems: [])

    case .boolTrue, .boolFalse:
        guard case .bool(let prev)? = before, case .bool(let next)? = after else {
            return SettingChangeEvaluation(widens: false, gate: .none, ownerItems: [])
        }
        let target: Bool
        if case .boolTrue = spec.widens { target = true } else { target = false }
        let widened = prev != next && next == target
        return SettingChangeEvaluation(
            widens: widened, gate: widened ? spec.gate : .none, ownerItems: [])

    case .set:
        guard let next = after, next != before else {
            return SettingChangeEvaluation(widens: false, gate: .none, ownerItems: [])
        }
        let hitsOwner: Bool
        switch next {
        case .string(let s):
            hitsOwner = settingOwnerStrings(spec).contains(s)
        case .int(let n):
            hitsOwner = settingOwnerInts(spec).contains(n)
        default:
            hitsOwner = false
        }
        return SettingChangeEvaluation(
            widens: true, gate: upgradeGate(spec.gate, hitsOwnerValue: hitsOwner), ownerItems: [])

    case .order(let order):
        guard case .string(let prev)? = before, case .string(let next)? = after,
            let fromIdx = order.firstIndex(of: prev),
            let toIdx = order.firstIndex(of: next),
            toIdx > fromIdx
        else {
            return SettingChangeEvaluation(widens: false, gate: .none, ownerItems: [])
        }
        let hitsOwner = settingOwnerStrings(spec).contains(next)
        return SettingChangeEvaluation(
            widens: true, gate: upgradeGate(spec.gate, hitsOwnerValue: hitsOwner), ownerItems: [])

    case .none:
        return SettingChangeEvaluation(widens: false, gate: .none, ownerItems: [])
    }
}

private func effectiveSettingValue(in settings: DaemonSettings, spec: SettingSpec) -> SettingValue? {
    if let fileKey = spec.fileKey {
        switch fileKey {
        case .capabilities:
            if let caps = settings.capabilities { return .stringList(caps) }
            return settingDefaultAsValue(spec.defaultValue)
        case .desktopAlwaysAllow, .desktopApps:
            if let allow = settings.desktopAlwaysAllow { return .stringList(allow.map(\.id)) }
            if let legacy = settings.desktopApps { return .stringList(legacy) }
            return settingDefaultAsValue(spec.defaultValue)
        case .desktopPermaban:
            if let ban = settings.desktopPermaban { return .stringList(ban.map(\.id)) }
            return settingDefaultAsValue(spec.defaultValue)
        case .desktopApp:
            if let app = settings.desktopApp { return .string(app) }
            return settingDefaultAsValue(spec.defaultValue)
        case .axTreeApps:
            if let tree = settings.axTreeApps { return .stringList(tree) }
            return settingDefaultAsValue(spec.defaultValue)
        }
    }
    if let explicit = settings.settings[spec.id] {
        return explicit
    }
    return settingDefaultAsValue(spec.defaultValue)
}

/// True when `after` promotes any high-reach desktop app from R7 (`via: .migrated`
/// or legacy v1 `desktopApps`) to confirmed Permanent Allow (`via: .settings` or
/// `via: .prompt`), which requires owner authentication (RFC 0025 section 3.1).
private func promotesMigratedHighReachAllow(before: DaemonSettings, after: DaemonSettings) -> Bool {
    guard let afterAllow = after.desktopAlwaysAllow else { return false }
    let beforeConfirmed = Set(
        (before.desktopAlwaysAllow ?? [])
            .filter { $0.via != .migrated }
            .map { $0.id.lowercased() }
    )
    for entry in afterAllow {
        if entry.via == .migrated { continue }
        if desktopHighReachCategory(entry.id) == nil { continue }
        if !beforeConfirmed.contains(entry.id.lowercased()) {
            return true
        }
    }
    return false
}

/// Validate a proposed `after` `DaemonSettings` before computing its gate.
/// Returns `nil` when valid, or a stable refusal code on any structural,
/// registry, cross-field, or value error so invalid writes always fail closed.
private func validateAfterSettingsForGate(_ settings: DaemonSettings) -> String? {
    guard settings.version == daemonSettingsVersion || settings.version == daemonSettingsVersionV2 else {
        return "unsupported-version"
    }
    if settings.desktopApps != nil && settings.desktopAlwaysAllow != nil {
        return "invalid-file"
    }
    if settings.version == daemonSettingsVersionV2 && settings.desktopApps != nil {
        return "invalid-file"
    }
    if settings.version == daemonSettingsVersion
        && (settings.desktopAlwaysAllow != nil || settings.desktopPermaban != nil
            || settings.desktopListsGeneration != nil || settings.desktopListsSeal != nil
            || !settings.settings.isEmpty)
    {
        return "invalid-file"
    }
    if !settings.settingDiagnostics.isEmpty {
        return "invalid-setting-value"
    }
    if let caps = settings.capabilities {
        if caps.isEmpty { return "empty-capabilities" }
        var seen = Set<String>()
        for name in caps {
            if retiredCapabilityNames.contains(name) { return "retired-capability" }
            guard let tier = capabilityTier(name) else { return "unknown-capability" }
            if !tier.offeredInPane { return "capability-not-offered" }
            if !seen.insert(name).inserted { return "duplicate-capability" }
        }
    }
    if let apps = settings.desktopApps {
        if apps.count > maxDesktopApps { return "too-many-apps" }
        if validateDesktopEntries(apps).contains(where: { $0 != .valid }) {
            return "invalid-bundle-id"
        }
    }
    if let allow = settings.desktopAlwaysAllow {
        if allow.count > maxDesktopListEntries { return "too-many-apps" }
        if validateDesktopEntries(allow.map(\.id)).contains(where: { $0 != .valid }) {
            return "invalid-bundle-id"
        }
        if allow.contains(where: {
            !isValidDesktopTimestamp($0.added)
                || ($0.teamId != nil && !isValidDesktopSignerTeamId($0.teamId!))
                || (($0.via == .prompt || $0.via == .settings) && $0.teamId == nil)
        }) {
            return "invalid-entry"
        }
    }
    if let ban = settings.desktopPermaban {
        if ban.count > maxDesktopListEntries { return "too-many-apps" }
        if validateDesktopEntries(ban.map(\.id)).contains(where: { $0 != .valid }) {
            return "invalid-bundle-id"
        }
        if ban.contains(where: { !isValidDesktopTimestamp($0.added) }) {
            return "invalid-entry"
        }
    }
    if let gen = settings.desktopListsGeneration, gen < 1 || gen > maxDesktopListsGeneration {
        return "invalid-entry"
    }
    let allowedIds = settings.allowedDesktopIds
    let bannedIds = settings.permabannedDesktopIds
    if let app = settings.desktopApp {
        if !isValidBundleId(app) || isBuiltInPermabanned(app) { return "invalid-bundle-id" }
        if !allowedIds.contains(where: { sameBundleId($0, app) })
            || bannedIds.contains(where: { sameBundleId($0, app) })
        {
            return "default-not-listed"
        }
    } else if settings.version == daemonSettingsVersion && (settings.desktopApps?.count ?? 0) > 1 {
        return "no-default-app"
    }
    if let tree = settings.axTreeApps {
        if validateDesktopEntries(tree).contains(where: { $0 != .valid }) {
            return "invalid-bundle-id"
        }
        if tree.contains(where: { entry in !allowedIds.contains(where: { sameBundleId($0, entry) }) }) {
            return "ax-tree-app-not-listed"
        }
    }
    for id in settings.settings.keys.sorted() {
        guard let spec = settingSpec(id: id) else { return "unknown-key" }
        if spec.status == .hardLine { return "hard-line-key" }
        guard spec.status == .settable else { return "unknown-key" }
        if spec.fileKey != nil { return "top-level-key-in-settings" }
        if spec.env == nil { return "store-only-key" }
        guard let validator = spec.validator else { return "unknown-key" }
        if validateSettingValue(validator: validator, value: settings.settings[id]!) != nil {
            return "invalid-setting-value"
        }
    }
    if case .stringList(let enhanced) = settings.settings["desktop.axEnhancedApps"] {
        let treeIds = settings.axTreeApps ?? []
        if enhanced.contains(where: { entry in
            !allowedIds.contains(where: { sameBundleId($0, entry) })
                || !treeIds.contains(where: { sameBundleId($0, entry) })
        }) {
            return "ax-enhanced-app-not-listed"
        }
    }
    return nil
}

/// Evaluate the required gate for writing `after` over `before` across every
/// settable entry in the settings registry (RFC 0023 section 2.6).
/// Fails closed to `.owner` if `after` is invalid or names any unknown or
/// hard-line setting.
func evaluateSettingsGate(before: DaemonSettings, after: DaemonSettings) -> SettingsGateDecision {
    if let code = validateAfterSettingsForGate(after) {
        return SettingsGateDecision(gate: .owner, wideningChanges: [], invalidCode: code)
    }

    var gate: SettingGate = .none
    var wideningChanges: [SettingsGateChange] = []

    for spec in settingSpecs {
        guard spec.status == .settable, spec.fileKey != nil || spec.env != nil else { continue }
        let prev = effectiveSettingValue(in: before, spec: spec)
        let next = effectiveSettingValue(in: after, spec: spec)
        var evalResult = evaluateSettingChange(spec: spec, before: prev, after: next)

        if spec.id == "desktop.apps" && !evalResult.widens
            && promotesMigratedHighReachAllow(before: before, after: after)
        {
            evalResult = SettingChangeEvaluation(widens: true, gate: spec.gate, ownerItems: [])
        }

        if evalResult.widens {
            wideningChanges.append(SettingsGateChange(
                id: spec.id, pane: spec.pane, gate: evalResult.gate, ownerItems: evalResult.ownerItems))
            gate = SettingGate.strictest(gate, evalResult.gate)
        }
    }

    return SettingsGateDecision(gate: gate, wideningChanges: wideningChanges, invalidCode: nil)
}

/// Evaluate the required gate for writing `after` against the raw `expected` bytes
/// the pane read. An absent or unparseable `expected` file counts as registry
/// defaults (RFC 0023 section 2.6).
func evaluateSettingsWriteGate(after: DaemonSettings, expected: Data?) -> SettingsGateDecision {
    let before: DaemonSettings
    if let data = expected, case .success(let parsed) = parseDaemonSettings(data) {
        before = parsed
    } else {
        before = DaemonSettings(version: daemonSettingsVersionV2)
    }
    return evaluateSettingsGate(before: before, after: after)
}

/// Evaluate the required gate directly from raw `beforeData` and `afterData`
/// JSON bytes (used by shared gate goldens and import checks). Invalid `afterData`
/// always fails closed to `.owner`.
func evaluateSettingsBytesGate(beforeData: Data?, afterData: Data) -> SettingsGateDecision {
    switch parseDaemonSettings(afterData) {
    case .failure(let error):
        return SettingsGateDecision(gate: .owner, wideningChanges: [], invalidCode: error.code)
    case .success(let after):
        if !after.settingDiagnostics.isEmpty {
            return SettingsGateDecision(
                gate: .owner, wideningChanges: [], invalidCode: "invalid-setting-value")
        }
        return evaluateSettingsWriteGate(after: after, expected: beforeData)
    }
}

// MARK: - Capability pane write gating

private func ownerCapabilityNamesFromRegistry() -> Set<String> {
    guard let spec = settingSpec(id: "capabilities.enabled") else { return [] }
    return Set(settingOwnerStrings(spec))
}

/// Owner-gated capabilities a saved list removal lets through: the ceiling holds
/// them and `user.capabilities` leaves them out. A project list wins over the
/// user list, so with one set the removal turns nothing on.
func humanGateCapabilitiesReleased(ceiling: [String], saved: Data) -> [String] {
    guard case .success(let lists) = parseSavedConfig(saved), lists.project == nil, let user = lists.user else {
        return []
    }
    let ownerCaps = ownerCapabilityNamesFromRegistry()
    return ceiling.filter { ownerCaps.contains($0) && !user.contains($0) }
}

/// The registry-driven gate decision for one `CapabilityPaneWrite`. Derived
/// from the write itself, so a prepared change cannot skip the check by leaving
/// a flag out.
func evaluateCapabilityWriteGate(_ write: CapabilityPaneWrite) -> SettingsGateDecision {
    switch write {
    case .settingsFile(let settings, let expected):
        return evaluateSettingsWriteGate(after: settings, expected: expected)
    case .removeSavedList(_, let ceiling, _, let expected):
        let released = humanGateCapabilitiesReleased(ceiling: ceiling, saved: expected)
        if released.isEmpty {
            return SettingsGateDecision(gate: .none, wideningChanges: [], invalidCode: nil)
        }
        return SettingsGateDecision(
            gate: .owner,
            wideningChanges: [
                SettingsGateChange(
                    id: "capabilities.enabled", pane: .capabilities, gate: .owner, ownerItems: released)
            ],
            invalidCode: nil)
    case .turnOn(let name, let savedList, let settings, let expected):
        // Either step can widen an owner-gated capability: the settings file
        // adds it to the ceiling, or the saved list stops leaving it out.
        var decision = settings.map { evaluateSettingsWriteGate(after: $0, expected: expected) }
            ?? SettingsGateDecision(gate: .none, wideningChanges: [], invalidCode: nil)
        if decision.invalidCode != nil { return decision }
        if savedList.writes, ownerCapabilityNamesFromRegistry().contains(name) {
            var changes = decision.wideningChanges
            if let idx = changes.firstIndex(where: { $0.id == "capabilities.enabled" }) {
                let existing = changes[idx]
                let items = existing.ownerItems.contains(name) ? existing.ownerItems : existing.ownerItems + [name]
                changes[idx] = SettingsGateChange(
                    id: existing.id, pane: existing.pane, gate: .owner, ownerItems: items)
            } else {
                changes.insert(
                    SettingsGateChange(
                        id: "capabilities.enabled", pane: .capabilities, gate: .owner, ownerItems: [name]),
                    at: 0)
            }
            decision = SettingsGateDecision(
                gate: SettingGate.strictest(decision.gate, .owner),
                wideningChanges: changes,
                invalidCode: nil)
        }
        return decision
    }
}

// MARK: - Owner authentication copy

/// The reason the system sheet shows for turning on owner-gated capabilities.
/// macOS prints it as "Browxai is trying to <reason>.", so it is a lowercase
/// verb phrase with no closing full stop.
func ownerAuthenticationReason(_ names: [String]) -> String {
    "turn on \(spokenList(names)) in its settings file"
}

private func singleOwnerCapabilityNames(_ decision: SettingsGateDecision) -> [String]? {
    guard decision.invalidCode == nil else { return nil }
    let owners = decision.ownerChanges
    if owners.count == 1, owners[0].id == "capabilities.enabled", !owners[0].ownerItems.isEmpty {
        return owners[0].ownerItems
    }
    return nil
}

/// The reason the system sheet shows for one owner-gated `SettingsGateDecision`
/// (RFC 0023 section 2.6). Names up to three setting areas and a count:
/// e.g. "change Approvals, Sites and 2 more settings in its settings file".
func settingsOwnerAuthenticationReason(_ decision: SettingsGateDecision) -> String {
    if decision.invalidCode != nil {
        return "change settings in its settings file"
    }
    if let capNames = singleOwnerCapabilityNames(decision) {
        return ownerAuthenticationReason(capNames)
    }
    let owners = decision.ownerChanges
    var uniquePanes: [String] = []
    for change in owners {
        let label = change.pane.map(settingPaneDisplayName) ?? "Settings"
        if !uniquePanes.contains(label) {
            uniquePanes.append(label)
        }
    }
    if uniquePanes.isEmpty {
        return "change settings in its settings file"
    }
    if uniquePanes.count <= 3 {
        return "change \(spokenList(uniquePanes)) in its settings file"
    }
    let firstTwo = Set([uniquePanes[0], uniquePanes[1]])
    let remaining = owners.filter { change in
        let label = change.pane.map(settingPaneDisplayName) ?? "Settings"
        return !firstTwo.contains(label)
    }.count
    return "change \(uniquePanes[0]), \(uniquePanes[1]) and \(remaining) more settings in its settings file"
}

/// The paragraph the confirmation sheet adds when a capability write needs authentication.
func ownerAuthenticationSheetParagraph(_ names: [String]) -> String {
    "After you confirm, macOS asks for Touch ID, your Apple Watch or your login password. Browxai saves nothing unless that succeeds."
        + (names.count == 1 ? "" : " It covers \(spokenList(names)).")
}

/// The paragraph the confirmation sheet adds when a write needs owner authentication.
/// Nil when owner authentication is not required.
func settingsOwnerAuthenticationSheetParagraph(_ decision: SettingsGateDecision) -> String? {
    guard decision.needsOwnerAuthentication else { return nil }
    if let capNames = singleOwnerCapabilityNames(decision) {
        return ownerAuthenticationSheetParagraph(capNames)
    }
    return "After you confirm, macOS asks for Touch ID, your Apple Watch or your login password. Browxai saves nothing unless that succeeds."
}

/// The line the pane shows when authentication did not succeed for capability names. Nil for success.
func ownerAuthenticationRefusal(_ result: OwnerAuthenticationResult, names: [String]) -> String? {
    let what = spokenList(names)
    let stays = names.count == 1 ? "stays" : "stay"
    switch result {
    case .authenticated:
        return nil
    case .cancelled:
        return "Authentication was cancelled, so \(what) \(stays) off. Nothing was changed."
    case .failed:
        return "Authentication did not succeed, so \(what) \(stays) off. Nothing was changed."
    case .unavailable:
        return "This Mac could not ask for Touch ID or your login password, so \(what) \(stays) off. Nothing was changed."
    }
}

/// The line the pane shows when authentication did not succeed for a general settings write. Nil for success.
func settingsOwnerAuthenticationRefusal(
    _ result: OwnerAuthenticationResult,
    decision: SettingsGateDecision
) -> String? {
    if let capNames = singleOwnerCapabilityNames(decision) {
        return ownerAuthenticationRefusal(result, names: capNames)
    }
    switch result {
    case .authenticated:
        return nil
    case .cancelled:
        return "Authentication was cancelled. Nothing was changed."
    case .failed:
        return "Authentication did not succeed. Nothing was changed."
    case .unavailable:
        return "This Mac could not ask for Touch ID or your login password. Nothing was changed."
    }
}

// MARK: - Gate driver

/// How one confirmed change ended before the write.
enum CapabilityChangeGateOutcome: Equatable {
    /// The person cancelled the confirmation sheet. Nothing was written.
    case cancelled
    /// Authentication did not succeed (or the write was invalid). Nothing was written; the line says why.
    case refused(String)
    /// Write now. `authenticated` is true when the owner authenticated for it.
    case proceed(authenticated: Bool)
}

/// Drive one prepared change through the confirmation sheet and, when the
/// registry gate is `.owner`, owner authentication. `completion` runs once.
/// The caller writes only on `.proceed`. `authenticating` runs just before
/// the system sheet opens, so the pane can show it is waiting.
func runCapabilityChangeGate(
    _ prepared: PreparedCapabilityChange,
    confirm: (PreparedCapabilityChange) -> Bool,
    authenticator: OwnerAuthenticator,
    authenticating: () -> Void = {},
    completion: @escaping (CapabilityChangeGateOutcome) -> Void
) {
    let decision = evaluateCapabilityWriteGate(prepared.write)
    if decision.invalidCode != nil {
        completion(.refused("The Browxai settings change is not valid. Nothing was changed."))
        return
    }
    guard confirm(prepared) else {
        completion(.cancelled)
        return
    }
    guard decision.needsOwnerAuthentication else {
        completion(.proceed(authenticated: false))
        return
    }
    authenticating()
    var answered = false
    authenticator.authenticate(reason: settingsOwnerAuthenticationReason(decision)) { result in
        guard !answered else { return }
        answered = true
        if let refusal = settingsOwnerAuthenticationRefusal(result, decision: decision) {
            completion(.refused(refusal))
        } else {
            completion(.proceed(authenticated: true))
        }
    }
}
