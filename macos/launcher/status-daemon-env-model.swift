// Pure model for the launcher handoff (RFC 0020 option B; RFC 0023 sections
// 2.3 and 2.4; RFC 0025 sections 3.4, 3.5 and 6): how `browxai-launcher run`
// turns the app-owned settings file and the keychain seal record into the
// daemon's environment. No file or Keychain access; main.swift reads both and
// calls in here.
//
// Rules this file encodes:
// - Top-level keys (`capabilities`, `desktopApps`/`desktopAlwaysAllow`,
//   `desktopPermaban`, `desktopApp`, `axTreeApps`) plus every settable
//   env-backed entry under version 2 `"settings"` are handed off from the
//   generated settings registry (`status-settings-registry.generated.swift`).
// - A registry setting set in the file replaces the inherited variable (RFC 0020 Q3);
//   a key left out passes the inherited variable on unchanged.
// - Desktop Permanent Allow and Permaban union the file's lists with the
//   inherited env lists (RFC 0025 section 3.5), so env lists keep working as
//   read-only seeds and a ban from either source wins.
// - BROWX_DESKTOP_APPS_SOURCE is ALWAYS stripped from the inherited environment
//   and populated strictly from verified file-sourced allows eligible for R4/R5.
//   High-reach migrated entries (`via: migrated`) and legacy v1 `desktopApps`
//   high-reach entries are omitted from BROWX_DESKTOP_APPS_SOURCE so they keep
//   R7 behavior (ask every open, box hidden) until confirmed in Settings.
// - SECURITY (RFC 0023 section 2.4 & RFC 0025 section 3.4):
//   * Whole file invalid or unreadable: default capabilities (or an inherited
//     BROWX_CAPABILITIES proven equal-or-stricter than the default set), every
//     posture-widening env variable cleared regardless of registry status when
//     its inherited value is wider than default or unparseable, while preserving
//     inherited values proven equal-or-stricter than the registry default (such
//     as stricter BROWX_CAPABILITIES, stricter BROWX_CONFIRM_REQUIRED, tighter
//     caps, higher idle pauses, BROWX_CHROMIUM_SANDBOX=on, origin restrictions,
//     and permabans).
//     `BROWX_DESKTOP_APP` and `_SOURCE` are cleared; inherited and keychain-mirrored
//     permabans STILL apply; operational entries fall back to inherited or default.
//   * Seal missing, malformed, mismatched, key missing, keychain locked/unreadable,
//     or unsealed v1 downgrade while a keychain key exists: zero file allows
//     (and file `desktopApp`/`axTreeApps`/`desktop.axEnhancedApps` plus every
//     widening, secret-adjacent, fail-closed, or gated `settings.*` entry are dropped),
//     while file bans, keychain-mirrored last-good bans, inherited env bans, purely
//     operational settings, and strictest narrowing values still apply.

import Foundation

let capabilitiesEnvKey = "BROWX_CAPABILITIES"
let desktopAppsEnvKey = "BROWX_DESKTOP_APPS"
let desktopAppsSourceEnvKey = "BROWX_DESKTOP_APPS_SOURCE"
let desktopAppsTeamsEnvKey = "BROWX_DESKTOP_APPS_TEAMS"
let desktopPermabanEnvKey = "BROWX_DESKTOP_PERMABAN"
let desktopAppEnvKey = "BROWX_DESKTOP_APP"
let desktopAxTreeAppsEnvKey = "BROWX_DESKTOP_AX_TREE_APPS"

/// Split a comma-separated env desktop list, preserving every non-empty trimmed
/// entry verbatim so an invalid inherited entry reaches the daemon and fails closed.
func splitEnvDesktopList(_ raw: String?) -> [String] {
    guard let raw = raw else { return [] }
    return raw.split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
}

/// Order-preserving, case-insensitive union of two desktop app lists.
func unionDesktopLists(_ primary: [String], _ secondary: [String]) -> [String] {
    var out: [String] = []
    var seen = Set<String>()
    for entry in primary + secondary {
        let key = entry.lowercased()
        if seen.insert(key).inserted {
            out.append(entry)
        }
    }
    return out
}

/// What the launcher does with the settings file at one daemon start.
enum DaemonSettingsHandoff: Equatable {
    /// No file: the inherited environment passes on unchanged (except
    /// BROWX_DESKTOP_APPS_SOURCE is stripped and keychain mirrored bans apply).
    case noFile(mirroredPermaban: [String] = [])
    /// Valid file; `seal` determines whether file desktop allows are trusted or dropped.
    case apply(
        DaemonSettings,
        seal: DesktopSealVerification = .noAllowsToSeal,
        mirroredPermaban: [String] = []
    )
    /// Invalid or unreadable: start with the default capability set and no desktop
    /// allows. Inherited and keychain-mirrored permabans still apply.
    /// `code` is a stable reason for the log, never a value from the file.
    case failClosed(code: String, mirroredPermaban: [String] = [])
}

private func handoffFailureCode(for error: DaemonSettingsError) -> String {
    switch error {
    case .hardLineKey(let id):
        return "hard-line-key:\(id)"
    case .topLevelKeyInSettings(let id):
        return "top-level-key-in-settings:\(id)"
    case .storeOnlyKey(let id):
        return "store-only-key:\(id)"
    case .invalidSettingValue(let id, let reason):
        return "invalid-setting-value:\(id):\(reason)"
    default:
        return error.code
    }
}

func daemonSettingsHandoff(
    _ state: DaemonSettingsState,
    keychain: DesktopSealKeychainRead = .missing
) -> DaemonSettingsHandoff {
    let mirrored = keychain.mirroredPermaban
    switch state {
    case .absent:
        return .noFile(mirroredPermaban: mirrored)
    case .unreadable:
        return .failClosed(code: "unreadable", mirroredPermaban: mirrored)
    case .invalid(let error):
        return .failClosed(code: handoffFailureCode(for: error), mirroredPermaban: mirrored)
    case .valid(let settings):
        // Parsed settings only hold offered names and valid ids. Checked again so
        // a future parser change cannot widen what the daemon receives.
        guard settings.version == daemonSettingsVersion || settings.version == daemonSettingsVersionV2 else {
            return .failClosed(code: "unsupported-version", mirroredPermaban: mirrored)
        }
        if settings.desktopApps != nil && settings.desktopAlwaysAllow != nil {
            return .failClosed(code: "invalid-file", mirroredPermaban: mirrored)
        }
        if settings.version == daemonSettingsVersionV2 && settings.desktopApps != nil {
            return .failClosed(code: "invalid-file", mirroredPermaban: mirrored)
        }
        if settings.version == daemonSettingsVersion
            && (settings.desktopAlwaysAllow != nil || settings.desktopPermaban != nil
                || settings.desktopListsGeneration != nil || settings.desktopListsSeal != nil
                || !settings.settings.isEmpty)
        {
            return .failClosed(code: "invalid-file", mirroredPermaban: mirrored)
        }
        if let caps = settings.capabilities,
            caps.isEmpty || caps.contains(where: { capabilityTier($0)?.offeredInPane != true })
        {
            return .failClosed(code: "capability-not-offered", mirroredPermaban: mirrored)
        }
        if let apps = settings.desktopApps,
            apps.count > maxDesktopApps || validateDesktopEntries(apps).contains(where: { $0 != .valid })
        {
            return .failClosed(code: "invalid-bundle-id", mirroredPermaban: mirrored)
        }
        if let allow = settings.desktopAlwaysAllow {
            let ids = allow.map(\.id)
            if allow.count > maxDesktopListEntries
                || validateDesktopEntries(ids).contains(where: { $0 != .valid })
                || allow.contains(where: { !isValidDesktopTimestamp($0.added) })
            {
                return .failClosed(code: "invalid-bundle-id", mirroredPermaban: mirrored)
            }
            if allow.contains(where: { entry in
                if let team = entry.teamId {
                    return !isValidDesktopSignerTeamId(team)
                }
                return entry.via == .prompt || entry.via == .settings
            }) {
                return .failClosed(code: "invalid-entry", mirroredPermaban: mirrored)
            }
        }
        if let ban = settings.desktopPermaban {
            let ids = ban.map(\.id)
            if ban.count > maxDesktopListEntries
                || validateDesktopEntries(ids).contains(where: { $0 != .valid })
                || ban.contains(where: { !isValidDesktopTimestamp($0.added) })
            {
                return .failClosed(code: "invalid-bundle-id", mirroredPermaban: mirrored)
            }
        }
        let allowedIds = settings.allowedDesktopIds
        let bannedIds = settings.permabannedDesktopIds
        if let app = settings.desktopApp {
            if !allowedIds.contains(where: { sameBundleId($0, app) })
                || bannedIds.contains(where: { sameBundleId($0, app) })
            {
                return .failClosed(code: "default-not-listed", mirroredPermaban: mirrored)
            }
        }
        if let treeApps = settings.axTreeApps {
            if validateDesktopEntries(treeApps).contains(where: { $0 != .valid }) {
                return .failClosed(code: "invalid-bundle-id", mirroredPermaban: mirrored)
            }
            if treeApps.contains(where: { entry in !allowedIds.contains(where: { sameBundleId($0, entry) }) }) {
                return .failClosed(code: "ax-tree-app-not-listed", mirroredPermaban: mirrored)
            }
        }

        // Defensively re-validate version 2 registry settings (RFC 0023 sections 2.3 and 2.4).
        var sanitized = settings
        for id in settings.settings.keys.sorted() {
            guard let spec = settingSpec(id: id) else {
                return .failClosed(code: "unknown-key", mirroredPermaban: mirrored)
            }
            if spec.status == .hardLine {
                return .failClosed(code: "hard-line-key:\(id)", mirroredPermaban: mirrored)
            }
            guard spec.status == .settable else {
                return .failClosed(code: "unknown-key", mirroredPermaban: mirrored)
            }
            if spec.fileKey != nil {
                return .failClosed(code: "top-level-key-in-settings:\(id)", mirroredPermaban: mirrored)
            }
            if spec.env == nil {
                return .failClosed(code: "store-only-key:\(id)", mirroredPermaban: mirrored)
            }
            guard let validator = spec.validator, let onInvalid = spec.onInvalid else {
                return .failClosed(code: "unknown-key", mirroredPermaban: mirrored)
            }
            let value = settings.settings[id]!
            if let reason = validateSettingValue(validator: validator, value: value) {
                switch onInvalid {
                case .failClosed:
                    return .failClosed(
                        code: "invalid-setting-value:\(id):\(reason)", mirroredPermaban: mirrored)
                case .ignore:
                    sanitized.settings.removeValue(forKey: id)
                    sanitized.settingDiagnostics.append(
                        SettingDiagnostic(id: id, code: reason, action: .ignored))
                case .strictest:
                    guard let strict = strictestSettingValue(for: spec) else {
                        return .failClosed(
                            code: "invalid-setting-value:\(id):\(reason)", mirroredPermaban: mirrored)
                    }
                    sanitized.settings[id] = strict
                    sanitized.settingDiagnostics.append(
                        SettingDiagnostic(id: id, code: reason, action: .strictest))
                }
            }
        }
        if case .stringList(let enhanced) = sanitized.settings["desktop.axEnhancedApps"] {
            let treeIds = sanitized.axTreeApps ?? []
            if enhanced.contains(where: { entry in
                !allowedIds.contains(where: { sameBundleId($0, entry) })
                    || !treeIds.contains(where: { sameBundleId($0, entry) })
            }) {
                return .failClosed(code: "ax-enhanced-app-not-listed", mirroredPermaban: mirrored)
            }
        }

        let seal = verifyDesktopListsSeal(settings: sanitized, keychain: keychain)
        return .apply(sanitized, seal: seal, mirroredPermaban: mirrored)
    }
}

/// File-sourced allows eligible for R4/R5 (`BROWX_DESKTOP_APPS_SOURCE`).
/// High-reach entries migrated from v1 `desktopApps` (both `via: .migrated` and
/// legacy v1 `desktopApps`) are excluded so they keep R7 behavior until the
/// person confirms them in Settings with owner authentication (RFC 0025 section 3.1).
private func fileSourceAllowIds(for settings: DaemonSettings) -> [String] {
    if let entries = settings.desktopAlwaysAllow {
        return entries.compactMap { entry in
            if entry.via == .migrated && desktopHighReachCategory(entry.id) != nil {
                return nil
            }
            return entry.id
        }
    }
    if let legacy = settings.desktopApps {
        return legacy.filter { desktopHighReachCategory($0) == nil }
    }
    return []
}

/// Signer `teamId` pairs (`id=teamId`) for verified file-sourced allows eligible
/// for R4/R5 (`BROWX_DESKTOP_APPS_TEAMS`, RFC 0025 P7).
private func fileSourceAllowTeams(for settings: DaemonSettings) -> [(id: String, teamId: String)] {
    guard let entries = settings.desktopAlwaysAllow else { return [] }
    return entries.compactMap { entry in
        if entry.via == .migrated && desktopHighReachCategory(entry.id) != nil {
            return nil
        }
        guard let teamId = entry.teamId, isValidDesktopSignerTeamId(teamId) else {
            return nil
        }
        return (entry.id, teamId)
    }
}

/// Parse a strict non-negative decimal integer from an inherited env string.
private func parseStrictWholeEnvInt(_ raw: String) -> Int? {
    let trimmed = raw.trimmingCharacters(in: .whitespaces)
    guard !trimmed.isEmpty,
        trimmed.unicodeScalars.allSatisfy({ $0.value >= 0x30 && $0.value <= 0x39 }),
        let n = Int(trimmed), n >= 0
    else { return nil }
    return n
}

/// Order-preserving exact deduplication of string items.
private func dedupePreservingOrder(_ items: [String]) -> [String] {
    var seen = Set<String>()
    var out: [String] = []
    for item in items where seen.insert(item).inserted {
        out.append(item)
    }
    return out
}

/// True iff an inherited env string for `spec` is valid and proven equal-or-stricter
/// than the registry default in `spec.widens` direction (RFC 0023 section 2.4).
/// Any value strictly wider than default, or unparseable/invalid, returns `false`
/// so whole-file `.failClosed` clears it back to the daemon's default.
func isInheritedValueEqualOrStricterThanDefault(spec: SettingSpec, rawEnvValue: String) -> Bool {
    if spec.emptyWidens {
        // SECURITY: Preserve ANY non-empty inherited allowlist on fail-closed
        // unconditionally (even with trailing slashes, paths, or >64 entries);
        // let the daemon's own parser enforce syntax so a broken settings file
        // can never lift an operator's origin allowlist.
        return !splitEnvDesktopList(rawEnvValue).isEmpty
    }

    switch spec.widens {
    case .add:
        guard case .stringList(let defaultList) = spec.defaultValue, !defaultList.isEmpty else {
            return false
        }
        let items = dedupePreservingOrder(splitEnvDesktopList(rawEnvValue))
        guard !items.isEmpty, let validator = spec.validator else { return false }
        guard case .valid = validateSettingJSONValue(validator: validator, raw: items) else {
            return false
        }
        let inheritedSet = Set(items)
        let defaultSet = Set(defaultList)
        let exceptions = Set(spec.widensExceptions)
        for item in inheritedSet where !exceptions.contains(item) {
            if !defaultSet.contains(item) { return false }
        }
        for item in defaultSet where exceptions.contains(item) {
            if !inheritedSet.contains(item) { return false }
        }
        return true
    case .remove:
        guard case .stringList(let defaultList) = spec.defaultValue else { return false }
        let items = splitEnvDesktopList(rawEnvValue)
        if defaultList.isEmpty {
            // SECURITY: Preserve ANY non-empty inherited blocklist / permaban
            // on fail-closed unconditionally so a broken settings file can never
            // clear an operator's blocklist (even with trailing slashes, paths,
            // or >64 entries accepted by the daemon's own parser).
            return !items.isEmpty
        }
        guard !items.isEmpty, let validator = spec.validator else { return false }
        guard case .valid = validateSettingJSONValue(validator: validator, raw: items) else {
            return false
        }
        let inheritedSet = Set(items)
        let defaultSet = Set(defaultList)
        let exceptions = Set(spec.widensExceptions)
        for hook in defaultSet where !exceptions.contains(hook) {
            if !inheritedSet.contains(hook) { return false }
        }
        for hook in inheritedSet where exceptions.contains(hook) {
            if !defaultSet.contains(hook) { return false }
        }
        return true
    case .up:
        guard case .int(let defVal) = spec.defaultValue,
            let n = parseStrictWholeEnvInt(rawEnvValue)
        else { return false }
        return n <= defVal
    case .down:
        guard case .int(let defVal) = spec.defaultValue,
            let n = parseStrictWholeEnvInt(rawEnvValue)
        else { return false }
        return n >= defVal
    case .order(let order):
        guard case .string(let defStr) = spec.defaultValue,
            let defIdx = order.firstIndex(of: defStr),
            let rawIdx = order.firstIndex(of: rawEnvValue.trimmingCharacters(in: .whitespaces))
        else { return false }
        return rawIdx <= defIdx
    case .boolTrue:
        let lower = rawEnvValue.trimmingCharacters(in: .whitespaces).lowercased()
        return lower == "0" || lower == "false"
    case .boolFalse:
        let lower = rawEnvValue.trimmingCharacters(in: .whitespaces).lowercased()
        return lower == "1" || lower == "true"
    case .set, .none:
        return false
    }
}

/// Deduplicated capability list when an inherited `BROWX_CAPABILITIES` value is
/// valid and equal-or-stricter than `defaultCapabilityNames`; nil when absent,
/// wider than default, or invalid (so `.failClosed` resets to defaults).
func preservedFailClosedCapabilities(inheritedRaw: String?) -> [String]? {
    guard let raw = inheritedRaw,
        let capSpec = settingSpec(id: "capabilities.enabled"),
        isInheritedValueEqualOrStricterThanDefault(spec: capSpec, rawEnvValue: raw)
    else { return nil }
    return dedupePreservingOrder(splitEnvDesktopList(raw))
}

/// The daemon's environment after the handoff. `environment` is what the launcher
/// would pass without a settings file.
func applyDaemonSettingsHandoff(
    _ handoff: DaemonSettingsHandoff,
    to environment: [String: String]
) -> [String: String] {
    var out = environment
    // SECURITY: Never trust an inherited BROWX_DESKTOP_APPS_SOURCE or
    // BROWX_DESKTOP_APPS_TEAMS; only the launcher populates them from verified
    // file-sourced allows.
    out.removeValue(forKey: desktopAppsSourceEnvKey)
    out.removeValue(forKey: desktopAppsTeamsEnvKey)

    let inheritedApps = splitEnvDesktopList(environment[desktopAppsEnvKey])
    let inheritedBans = splitEnvDesktopList(environment[desktopPermabanEnvKey])

    switch handoff {
    case .noFile(let mirrored):
        let bans = unionDesktopLists(mirrored, inheritedBans)
        if !bans.isEmpty {
            out[desktopPermabanEnvKey] = bans.joined(separator: ",")
        }
    case .apply(let settings, let seal, let mirrored):
        if let caps = settings.capabilities {
            out[capabilitiesEnvKey] = caps.joined(separator: ",")
        }
        let fileBans = settings.permabannedDesktopIds
        // SECURITY: Always union keychain-mirrored last-good bans into
        // effectiveBans (even on `.verified`) so a replayed file or crash before
        // mirror sync can never drop a person's ban. On a legitimate ban removal,
        // `writeSealedDaemonSettings` updates the keychain mirror after verified write.
        let effectiveBans = unionDesktopLists(unionDesktopLists(fileBans, mirrored), inheritedBans)
        if effectiveBans.isEmpty {
            out.removeValue(forKey: desktopPermabanEnvKey)
        } else {
            out[desktopPermabanEnvKey] = effectiveBans.joined(separator: ",")
        }
        let bannedLower = Set(effectiveBans.map { $0.lowercased() })
        var effectiveAxTreeLower = Set<String>()
        if seal.allowsFileDesktopAllows {
            // SECURITY: Subtract effective bans (including keychain-mirrored bans)
            // from file-sourced allows so a mirrored ban never enters BROWX_DESKTOP_APPS
            // or BROWX_DESKTOP_APPS_SOURCE from the settings file.
            let fileAllows = settings.allowedDesktopIds.filter { !bannedLower.contains($0.lowercased()) }
            let sourceAllows = fileSourceAllowIds(for: settings).filter { !bannedLower.contains($0.lowercased()) }
            let unionApps = unionDesktopLists(fileAllows, inheritedApps)
            if unionApps.isEmpty {
                out.removeValue(forKey: desktopAppsEnvKey)
            } else {
                out[desktopAppsEnvKey] = unionApps.joined(separator: ",")
            }
            if !sourceAllows.isEmpty {
                out[desktopAppsSourceEnvKey] = sourceAllows.joined(separator: ",")
            }
            let teamPairs = fileSourceAllowTeams(for: settings)
                .filter { !bannedLower.contains($0.id.lowercased()) }
                .map { "\($0.id)=\($0.teamId)" }
            if !teamPairs.isEmpty {
                out[desktopAppsTeamsEnvKey] = teamPairs.joined(separator: ",")
            }
            if let app = settings.desktopApp, !bannedLower.contains(app.lowercased()) {
                out[desktopAppEnvKey] = app
            }
            if let treeApps = settings.axTreeApps {
                let unionLower = Set(unionApps.map { $0.lowercased() })
                let allowedTree = treeApps.filter {
                    let lower = $0.lowercased()
                    return unionLower.contains(lower) && !bannedLower.contains(lower)
                }
                effectiveAxTreeLower = Set(allowedTree.map { $0.lowercased() })
                if allowedTree.isEmpty {
                    out.removeValue(forKey: desktopAxTreeAppsEnvKey)
                } else {
                    out[desktopAxTreeAppsEnvKey] = allowedTree.joined(separator: ",")
                }
            }
        } else {
            // SECURITY (RFC 0025 section 3.4): Seal or generation check failed.
            // Drop all file allows (and file desktopApp/axTreeApps/axEnhancedApps that
            // depend on them). Keep inherited env allows as env-only (no
            // BROWX_DESKTOP_APPS_SOURCE), and enforce file bans + keychain mirrored
            // last-good bans + env bans above.
        }

        // Registry-driven handoff for version 2 `"settings"` entries (RFC 0023 section 2.3).
        // SECURITY: Every widening, secret-adjacent, fail-closed, or gated setting
        // requires a `.verified` HMAC seal (`browxai-desktop-lists-seal-v4`); purely
        // operational settings and strictest narrowing values still apply if the seal fails.
        for id in settings.settings.keys.sorted() {
            guard let spec = settingSpec(id: id),
                spec.status == .settable,
                spec.fileKey == nil,
                let env = spec.env,
                let value = settings.settings[id]
            else { continue }
            if settingRequiresVerifiedSeal(spec: spec, value: value) && seal != .verified {
                continue
            }
            if id == "desktop.axEnhancedApps" {
                guard seal == .verified else { continue }
                if case .stringList(let enhanced) = value {
                    let allowedEnhanced = enhanced.filter { entry in
                        let lower = entry.lowercased()
                        return effectiveAxTreeLower.contains(lower) && !bannedLower.contains(lower)
                    }
                    if allowedEnhanced.isEmpty {
                        out.removeValue(forKey: env)
                    } else {
                        out[env] = allowedEnhanced.joined(separator: ",")
                    }
                }
                continue
            }
            let serialized = serializeSettingValueForEnv(value)
            if serialized.isEmpty {
                out.removeValue(forKey: env)
            } else {
                out[env] = serialized
            }
        }
    case .failClosed(_, let mirrored):
        // SECURITY (RFC 0023 section 2.4): Never widen an inherited BROWX_CAPABILITIES
        // proven equal-or-stricter than the default set; reset to defaults when absent,
        // wider than default, or invalid.
        if let preservedCaps = preservedFailClosedCapabilities(inheritedRaw: out[capabilitiesEnvKey]) {
            out[capabilitiesEnvKey] = preservedCaps.joined(separator: ",")
        } else {
            out[capabilitiesEnvKey] = defaultCapabilityNames.joined(separator: ",")
        }
        out.removeValue(forKey: desktopAppEnvKey)
        // SECURITY (RFC 0023 section 2.4): Drop every posture-widening entry regardless
        // of status when its inherited value is wider than the registry default or
        // unparseable, while preserving inherited values proven equal-or-stricter than
        // default so a broken settings file can never loosen operator restrictions.
        for spec in settingSpecs where spec.kind.contains(.widening) {
            guard let env = spec.env else { continue }
            if env == capabilitiesEnvKey || env == desktopPermabanEnvKey { continue }
            if let rawInherited = out[env],
                isInheritedValueEqualOrStricterThanDefault(spec: spec, rawEnvValue: rawInherited)
            {
                continue
            }
            out.removeValue(forKey: env)
        }
        // SECURITY (RFC 0025 section 3.4): Never clear inherited or keychain
        // mirrored permabans when the settings file fails closed.
        let effectiveBans = unionDesktopLists(mirrored, inheritedBans)
        if !effectiveBans.isEmpty {
            out[desktopPermabanEnvKey] = effectiveBans.joined(separator: ",")
        }
    }
    return out
}

/// All lines the launcher writes to its log for one handoff. Each line names only
/// stable codes and static registry ids, never a capability, bundle id, key, seal,
/// path, origin, or user value (RFC 0023 section 2.4).
func daemonSettingsHandoffLogLines(_ handoff: DaemonSettingsHandoff) -> [String] {
    switch handoff {
    case .noFile:
        return []
    case .apply(let settings, let seal, _):
        var lines: [String] = []
        if case .failed(let reason) = seal {
            lines.append(
                "the settings seal in ~/\(daemonSettingsRelativePath) failed (\(reason.rawValue)). "
                    + "File desktop app allows and widening settings were dropped; blocked apps still apply.")
        }
        for diag in settings.settingDiagnostics {
            switch diag.action {
            case .ignored:
                lines.append("setting-ignored \(diag.id) \(diag.code)")
            case .strictest:
                lines.append("setting-strictest \(diag.id) \(diag.code)")
            }
        }
        return lines
    case .failClosed(let code, _):
        return [
            "the settings file ~/\(daemonSettingsRelativePath) cannot be used (\(code)). "
                + "The daemon starts with the default capabilities and no desktop app until it is fixed."
        ]
    }
}

/// The line the launcher writes to its log, or nil when nothing needs saying. It
/// names the reason code and the file, never a capability, bundle id, key or seal.
func daemonSettingsHandoffLogLine(_ handoff: DaemonSettingsHandoff) -> String? {
    let lines = daemonSettingsHandoffLogLines(handoff)
    return lines.isEmpty ? nil : lines.joined(separator: "\n")
}
