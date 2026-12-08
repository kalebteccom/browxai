// Pure model for the launcher handoff (RFC 0020 option B; RFC 0025 sections
// 3.4, 3.5 and 6): how `browxai-launcher run` turns the app-owned settings file
// and the keychain seal record into the daemon's environment. No file or
// Keychain access; main.swift reads both and calls in here.
//
// Rules this file encodes:
// - Only six variables change: BROWX_CAPABILITIES, BROWX_DESKTOP_APPS,
//   BROWX_DESKTOP_APPS_SOURCE, BROWX_DESKTOP_PERMABAN, BROWX_DESKTOP_APP and
//   BROWX_DESKTOP_AX_TREE_APPS. Everything else the launcher passes stays as it was.
// - Capabilities replace the inherited variable (RFC 0020 Q3).
// - Desktop Permanent Allow and Permaban union the file's lists with the
//   inherited env lists (RFC 0025 section 3.5), so env lists keep working as
//   read-only seeds and a ban from either source wins.
// - BROWX_DESKTOP_APPS_SOURCE is ALWAYS stripped from the inherited environment
//   and populated strictly from verified file-sourced allows eligible for R4/R5.
//   High-reach migrated entries (`via: migrated`) and legacy v1 `desktopApps`
//   high-reach entries are omitted from BROWX_DESKTOP_APPS_SOURCE so they keep
//   R7 behavior (ask every open, box hidden) until confirmed in Settings.
// - SECURITY (RFC 0025 section 3.4):
//   * Whole file invalid or unreadable: default capabilities, no desktop allows
//     (`BROWX_DESKTOP_APPS`, `_SOURCE`, `_APP`, `_AX_TREE_APPS` all cleared),
//     while inherited and keychain-mirrored permabans STILL apply.
//   * Seal missing, malformed, mismatched, key missing, keychain locked/unreadable,
//     or unsealed v1 downgrade while a keychain key exists: zero file allows
//     (and file `desktopApp`/`axTreeApps` are not applied), while file bans,
//     keychain-mirrored last-good bans, and inherited env bans ALL apply.

import Foundation

let capabilitiesEnvKey = "BROWX_CAPABILITIES"
let desktopAppsEnvKey = "BROWX_DESKTOP_APPS"
let desktopAppsSourceEnvKey = "BROWX_DESKTOP_APPS_SOURCE"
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
        return .failClosed(code: error.code, mirroredPermaban: mirrored)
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
                || settings.desktopListsGeneration != nil || settings.desktopListsSeal != nil)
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
        let seal = verifyDesktopListsSeal(settings: settings, keychain: keychain)
        return .apply(settings, seal: seal, mirroredPermaban: mirrored)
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

/// The daemon's environment after the handoff. `environment` is what the launcher
/// would pass without a settings file.
func applyDaemonSettingsHandoff(
    _ handoff: DaemonSettingsHandoff,
    to environment: [String: String]
) -> [String: String] {
    var out = environment
    // SECURITY: Never trust an inherited BROWX_DESKTOP_APPS_SOURCE; only the
    // launcher populates it from verified file-sourced allows.
    out.removeValue(forKey: desktopAppsSourceEnvKey)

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
        if seal.allowsFileDesktopAllows {
            let bannedLower = Set(effectiveBans.map { $0.lowercased() })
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
            if let app = settings.desktopApp, !bannedLower.contains(app.lowercased()) {
                out[desktopAppEnvKey] = app
            }
            if let treeApps = settings.axTreeApps {
                let unionLower = Set(unionApps.map { $0.lowercased() })
                let allowedTree = treeApps.filter {
                    let lower = $0.lowercased()
                    return unionLower.contains(lower) && !bannedLower.contains(lower)
                }
                if allowedTree.isEmpty {
                    out.removeValue(forKey: desktopAxTreeAppsEnvKey)
                } else {
                    out[desktopAxTreeAppsEnvKey] = allowedTree.joined(separator: ",")
                }
            }
        } else {
            // SECURITY (RFC 0025 section 3.4): Seal or generation check failed.
            // Drop all file allows (and file desktopApp/axTreeApps that depend on
            // them). Keep inherited env allows as env-only (no BROWX_DESKTOP_APPS_SOURCE),
            // and enforce file bans + keychain mirrored last-good bans + env bans above.
        }
    case .failClosed(_, let mirrored):
        out[capabilitiesEnvKey] = defaultCapabilityNames.joined(separator: ",")
        out.removeValue(forKey: desktopAppsEnvKey)
        out.removeValue(forKey: desktopAppEnvKey)
        out.removeValue(forKey: desktopAxTreeAppsEnvKey)
        // SECURITY (RFC 0025 section 3.4): Never clear inherited or keychain
        // mirrored permabans when the settings file fails closed.
        let effectiveBans = unionDesktopLists(mirrored, inheritedBans)
        if !effectiveBans.isEmpty {
            out[desktopPermabanEnvKey] = effectiveBans.joined(separator: ",")
        }
    }
    return out
}

/// The line the launcher writes to its log, or nil when nothing needs saying. It
/// names the reason code and the file, never a capability, bundle id, key or seal.
func daemonSettingsHandoffLogLine(_ handoff: DaemonSettingsHandoff) -> String? {
    switch handoff {
    case .noFile:
        return nil
    case .apply(_, let seal, _):
        if case .failed(let reason) = seal {
            return "the desktop app list seal in ~/\(daemonSettingsRelativePath) failed (\(reason.rawValue)). "
                + "File desktop app allows were dropped; blocked apps still apply."
        }
        return nil
    case .failClosed(let code, _):
        return "the settings file ~/\(daemonSettingsRelativePath) cannot be used (\(code)). "
            + "The daemon starts with the default capabilities and no desktop app until it is fixed."
    }
}
