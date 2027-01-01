// Pure model for the macOS Settings > Desktop Apps two-list section
// (RFC 0025 section 8, Slice P7). No AppKit, no file IO, no Keychain IO.
//
// SECURITY:
// - Two lists. The person sees them as "Apps that open without asking" (the
//   no-prompt list: `desktopAlwaysAllow` + read-only env `BROWX_DESKTOP_APPS`)
//   and "Blocked apps" (`desktopPermaban` + keychain mirror + read-only env
//   `BROWX_DESKTOP_PERMABAN`). Every other app is still allowed, but asks first.
// - Adding apps goes ONLY through a picker of verified installed bundles
//   (`InstalledAppCandidate`), NEVER a free-text identity input.
// - The no-prompt list picker refuses invalid IDs, built-in Permaban entries
//   (Browxai self family, System Settings, SecurityAgent, etc.), structural-only
//   developer-tools apps, and unsigned / ad-hoc / unverified apps
//   (`boundTeamId == nil`). Signed high-reach apps (browsers, terminals, password
//   managers) CAN be added, with a plain risk sentence in the confirm sheet.
// - Owner authentication gating (RFC 0025 section 1.3, 3.3 and 8):
//     * Adding to Permanent Allow -> REQUIRES owner authentication.
//     * Removing from Permaban -> REQUIRES owner authentication.
//     * Removing from Permanent Allow, Revoke all (file entries only), and
//       adding to Permaban -> narrow only, NO owner authentication.
//     * Making a listed app the default -> reaches no new app, NO owner
//       authentication (`desktop.defaultApp` has gate none in the registry).
// - Adding an app already on the OTHER list surfaces an explicit conflict state
//   and NEVER silently removes the conflicting entry.
// - Built-in bans appear as ONE summary line with no rows and no controls.
// - Last-used column formats date and time ONLY from `desktop-app-usage.json`;
//   never window titles.

import CryptoKit
import Foundation

// MARK: - Web accessibility tree constants (RFC 0020 §10)

/// Hidden default-off preference gating the "Read web pages" switch until
/// RFC 0021 spike X1 is recorded on Arc and Chrome (RFC 0020 §10.4, §10.9 S10).
let webAccessibilityTreeSwitchPreferenceKey = "webAccessibilityTreeSwitch"
let axTreeThreatModelURLString =
    "https://github.com/kalebteccom/browxai/blob/main/docs/threat-model.md#the-capability-set"

// MARK: - Inputs & Picker candidates

/// One installed macOS app discovered via Launch Services / NSWorkspace and
/// inspected through `inspectAppBundleFacts`.
struct InstalledAppCandidate: Equatable {
    let bundleId: String
    let displayName: String
    let bundlePath: String
    let signer: DesktopAppSigner
    let appCategoryType: String?
    let highReachCategory: String?

    init(
        bundleId: String,
        displayName: String,
        bundlePath: String,
        signer: DesktopAppSigner,
        appCategoryType: String? = nil,
        highReachCategory: String? = nil
    ) {
        self.bundleId = bundleId
        self.displayName = displayName
        self.bundlePath = bundlePath
        self.signer = signer
        self.appCategoryType = appCategoryType
        self.highReachCategory = highReachCategory ?? desktopHighReachCategory(bundleId, appCategoryType: appCategoryType)
    }
}

/// Snapshot of everything the Desktop Apps two-list section renders.
struct DesktopListsPaneInput: Equatable {
    var settingsFile: CapabilityFileRead
    var keychain: DesktopSealKeychainRead
    var usage: DesktopAppUsage?
    var inheritedAllows: [String]
    var inheritedBans: [String]
    /// Lowercased bundle ID -> inspected `DesktopAppFacts` (displayName, signer, icon path).
    var appFacts: [String: DesktopAppFacts]
    var liveChannelConnected: Bool
    var liveOutOfSync: Bool = false
    var allowSearch: String = ""
    var banSearch: String = ""
    var busy: Bool = false
    var lastNotice: String? = nil
    /// Enables selecting signed high-reach apps for Permanent Allow with no
    /// expiry (RFC 0025 Slice P8, confirmed by owner ruling 2026-12-07).
    var allowHighReach: Bool = true
    /// Inherited `BROWX_DESKTOP_AX_TREE_APPS` from the launch environment.
    var inheritedAxTree: [String] = []
    /// Last desktop helper probe state (checks `hello.features` for `"ax-tree"`).
    var helper: HelperProbeState = .notRunning
    /// True when the hidden `webAccessibilityTreeSwitch` preference is enabled.
    var axTreeSwitchEnabled: Bool = false
}

// MARK: - View model

enum DesktopSealBannerState: String, Equatable {
    case locked
    case tampered
    case keyMissing = "key-missing"
    case staleGeneration = "stale-generation"
    case unreadable
    case unsealedDowngrade = "unsealed-downgrade"
}

struct DesktopSealBanner: Equatable {
    let state: DesktopSealBannerState
    let title: String
    let body: String
    let buttonTitle: String
    let action: MenuRow.Action
}

struct DesktopAxTreeToggle: Equatable {
    let label: String
    let isOn: Bool
    let action: MenuRow.Action
    let enabled: Bool
    let detail: String?
    let attention: Bool
}

struct DesktopListsAllowRow: Equatable {
    let bundleId: String
    let displayName: String
    let iconPath: String?
    let signerLine: String?
    let recordedTeamId: String?
    let fromFile: Bool
    let fromEnv: Bool
    let envTag: String?
    let isConflicted: Bool
    let conflictTag: String?
    /// Shown for migrated / unbound file entries that ask until verified & re-bound.
    let needsVerifyTag: String?
    let lastUsedText: String
    /// Set for a high-reach app (browser, terminal, password manager, ...): the
    /// row says it has broad access so the person sees why it is on the list.
    let riskTag: String?
    /// Set for a high-reach entry that still asks every open: an environment entry
    /// or a migrated entry nobody confirmed in Settings yet (rows R7).
    let stillAsksTag: String?
    /// Set on the app a session opens when it names none, while the list has several.
    let defaultTag: String?
    /// Nil on the default app, a blocked app, an environment entry and an only entry.
    let makeDefaultButton: CompanionButton?
    let removeButton: CompanionButton?
    /// True when this file-listed app is also in `axTreeApps`.
    let axTree: Bool
    /// Nil on environment-only rows, or when the hidden preference is off and `axTree` is false.
    let axTreeToggle: DesktopAxTreeToggle?
}

struct DesktopListsBanRow: Equatable {
    let bundleId: String
    let displayName: String
    let iconPath: String?
    let fromFile: Bool
    let fromEnv: Bool
    let envTag: String?
    let removeButton: CompanionButton?
}

struct DesktopListsPane: Equatable {
    let sealBanner: DesktopSealBanner?
    let liveNotice: String?
    /// Notice for inherited `BROWX_DESKTOP_AX_TREE_APPS` (replaced vs passed through).
    let inheritedAxTreeNotice: String?
    let allowTitle: String
    let allowSubtitle: String
    /// Says every other app is still allowed but asks first, and blocked apps stay blocked.
    let allowRuleText: String
    let allowEmptyText: String
    let allowSearch: String
    let searchPlaceholder: String
    let searchNoMatchesText: String
    let allowRows: [DesktopListsAllowRow]
    let totalAllowCount: Int
    let removableFileAllowCount: Int
    let addAllowButton: CompanionButton
    let revokeAllButton: CompanionButton
    let banTitle: String
    let banSubtitle: String
    let banEmptyText: String
    let banSearch: String
    let banRows: [DesktopListsBanRow]
    let totalBanCount: Int
    let addBanButton: CompanionButton
    /// Built-in bans summary: ONE single line, no rows and no controls.
    let builtInBanSummary: String
}

// MARK: - Formatting helpers

/// Parse strict UTC ISO-8601 (`YYYY-MM-DDTHH:MM:SSZ`) into a `Date`.
func parseDesktopTimestamp(_ raw: String) -> Date? {
    guard isValidDesktopTimestamp(raw) else { return nil }
    let bytes = Array(raw.utf8)
    func num(_ start: Int, _ len: Int) -> Int {
        var acc = 0
        for i in start..<(start + len) {
            acc = acc * 10 + Int(bytes[i] - 0x30)
        }
        return acc
    }
    var comps = DateComponents()
    comps.calendar = Calendar(identifier: .gregorian)
    comps.timeZone = TimeZone(secondsFromGMT: 0)
    comps.year = num(0, 4)
    comps.month = num(5, 2)
    comps.day = num(8, 2)
    comps.hour = num(11, 2)
    comps.minute = num(14, 2)
    comps.second = num(17, 2)
    return comps.date
}

/// Format a last-used ISO-8601 UTC timestamp as date and time only (never
/// window titles), or nil if absent/invalid.
func formatDesktopLastUsedDate(
    _ isoStamp: String?,
    locale: Locale = Locale(identifier: "en_US_POSIX"),
    timeZone: TimeZone = .current
) -> String? {
    guard let raw = isoStamp, let date = parseDesktopTimestamp(raw) else { return nil }
    let formatter = DateFormatter()
    formatter.calendar = Calendar(identifier: .gregorian)
    formatter.locale = locale
    formatter.timeZone = timeZone
    formatter.dateStyle = .medium
    formatter.timeStyle = .short
    return formatter.string(from: date)
}

/// Safe display name for Settings rows: localized bundle display name cleaned
/// to one line, falling back to `prompt.appNameFallback` (never raw bundle ID
/// when a display name exists).
func settingsDesktopAppDisplayName(
    bundleId: String,
    facts: DesktopAppFacts?,
    strings: AppStrings = .mainBundle
) -> String {
    let cleaned = approvalOneLine(facts?.displayName ?? "", max: approvalAppNameMaxChars)
    if !cleaned.isEmpty && !sameBundleId(cleaned, bundleId) {
        return cleaned
    }
    return strings.text("prompt.appNameFallback")
}

private func sealBannerState(for reason: DesktopSealFailureReason) -> DesktopSealBannerState {
    switch reason {
    case .keychainLocked: return .locked
    case .keyMissing: return .keyMissing
    case .staleGeneration: return .staleGeneration
    case .keychainUnreadable: return .unreadable
    case .unsealedLegacyDowngrade: return .unsealedDowngrade
    case .sealMissing, .sealMalformed, .sealMismatch, .generationMissing: return .tampered
    }
}

/// Pure client-side search filter for Permanent Allow rows (display name only).
func filterDesktopAllowRows(_ rows: [DesktopListsAllowRow], query: String) -> [DesktopListsAllowRow] {
    let needle = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard !needle.isEmpty else { return rows }
    return rows.filter { $0.displayName.lowercased().contains(needle) }
}

/// Pure client-side search filter for Permaban rows (display name only).
func filterDesktopBanRows(_ rows: [DesktopListsBanRow], query: String) -> [DesktopListsBanRow] {
    let needle = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard !needle.isEmpty else { return rows }
    return rows.filter { $0.displayName.lowercased().contains(needle) }
}

private func localizedSpokenList(_ items: [String], locale: Locale) -> String {
    guard items.count > 1 else { return items.first ?? "" }
    let formatter = ListFormatter()
    formatter.locale = locale
    return formatter.string(from: items) ?? spokenList(items)
}

/// Build the pure two-list view model for Settings > Desktop Apps.
func buildDesktopListsPane(
    _ input: DesktopListsPaneInput,
    strings: AppStrings = .mainBundle,
    locale: Locale = .current,
    timeZone: TimeZone = .current
) -> DesktopListsPane {
    let state = daemonSettingsState(input.settingsFile)
    let fileUnusable: Bool
    let settings: DaemonSettings?
    let seal: DesktopSealVerification
    switch state {
    case .absent:
        fileUnusable = false
        settings = nil
        seal = .noAllowsToSeal
    case .valid(let parsed):
        fileUnusable = false
        settings = parsed
        seal = verifyDesktopListsSeal(settings: parsed, keychain: input.keychain)
    case .invalid, .unreadable:
        fileUnusable = true
        settings = nil
        seal = .noAllowsToSeal
    }

    let sealBanner: DesktopSealBanner?
    if case .failed(let reason) = seal {
        sealBanner = DesktopSealBanner(
            state: sealBannerState(for: reason),
            title: strings.text("settings.desktopApps.sealBroken.title"),
            body: strings.text("settings.desktopApps.sealBroken.body"),
            buttonTitle: strings.text("settings.desktopApps.sealBroken.button"),
            action: .capabilitySetting(.reviewSealState))
    } else {
        sealBanner = nil
    }

    let liveNotice: String?
    if let explicit = input.lastNotice, !explicit.isEmpty {
        liveNotice = explicit
    } else if !input.liveChannelConnected || input.liveOutOfSync {
        liveNotice = strings.text("settings.desktopApps.liveLater")
    } else {
        liveNotice = nil
    }

    // Matches `applyDaemonSettingsHandoff` in status-daemon-env-model.swift:
    // the launcher replaces inherited `BROWX_DESKTOP_AX_TREE_APPS` only when
    // the settings file has an explicit `axTreeApps` key (including `[]`) and
    // the seal allows it; otherwise the inherited variable passes through verbatim.
    var seenInheritedAxTree = Set<String>()
    var inheritedAxTreeIds: [String] = []
    for id in input.inheritedAxTree where isValidBundleId(id) && !isBuiltInPermabanned(id) {
        if seenInheritedAxTree.insert(id.lowercased()).inserted {
            inheritedAxTreeIds.append(id)
        }
    }
    let inheritedAxTreeNotice: String?
    if inheritedAxTreeIds.isEmpty {
        inheritedAxTreeNotice = nil
    } else if seal.allowsFileDesktopAllows && settings?.axTreeApps != nil {
        inheritedAxTreeNotice = strings.text("settings.axTree.inherited.replaced")
    } else {
        let names = inheritedAxTreeIds.map { id in
            settingsDesktopAppDisplayName(
                bundleId: id, facts: input.appFacts[id.lowercased()], strings: strings)
        }
        inheritedAxTreeNotice = strings.text(
            "settings.axTree.inherited.passedThrough",
            ["apps": localizedSpokenList(names, locale: locale)])
    }

    let fileEntries: [DesktopAlwaysAllowEntry]
    if let s = settings, seal.allowsFileDesktopAllows {
        if let v2 = s.desktopAlwaysAllow {
            fileEntries = v2
        } else if let v1 = s.desktopApps {
            fileEntries = v1.map { DesktopAlwaysAllowEntry(id: $0, added: "", via: .migrated) }
        } else {
            fileEntries = []
        }
    } else {
        fileEntries = []
    }

    let envAllowIds = input.inheritedAllows.filter { isValidBundleId($0) && !isBuiltInPermabanned($0) }
    let envAllowLower = Set(envAllowIds.map { $0.lowercased() })

    let fileBanIds = (settings?.permabannedDesktopIds ?? []).filter {
        isValidBundleId($0) && !isBuiltInPermabanned($0)
    }
    let mirroredBanIds = input.keychain.mirroredPermaban.filter {
        isValidBundleId($0) && !isBuiltInPermabanned($0)
    }
    let envBanIds = input.inheritedBans.filter { isValidBundleId($0) && !isBuiltInPermabanned($0) }
    let fileBanLower = Set(fileBanIds.map { $0.lowercased() })
    let envBanLower = Set(envBanIds.map { $0.lowercased() })
    let allBanIds = unionDesktopLists(unionDesktopLists(fileBanIds, mirroredBanIds), envBanIds)
    let allBanLower = Set(allBanIds.map { $0.lowercased() })

    let canWrite = !input.busy && !fileUnusable

    // Build Permanent Allow rows (file entries + env-only entries).
    var allAllowRows: [DesktopListsAllowRow] = []
    var seenAllow = Set<String>()
    var fileEntryByLower: [String: DesktopAlwaysAllowEntry] = [:]
    for entry in fileEntries {
        fileEntryByLower[entry.id.lowercased()] = entry
    }
    let combinedAllowIds = unionDesktopLists(fileEntries.map(\.id), envAllowIds)
    for id in combinedAllowIds {
        let lower = id.lowercased()
        guard seenAllow.insert(lower).inserted else { continue }
        let fileEntry = fileEntryByLower[lower]
        let fromFile = fileEntry != nil
        let fromEnv = envAllowLower.contains(lower)
        let facts = input.appFacts[lower]
        let name = settingsDesktopAppDisplayName(bundleId: id, facts: facts, strings: strings)
        let isConflicted = allBanLower.contains(lower)
        let lastUsed: String
        if let formatted = formatDesktopLastUsedDate(
            input.usage?.apps[lower], locale: locale, timeZone: timeZone)
        {
            lastUsed = strings.text("settings.desktopApps.allow.lastUsed", ["date": formatted])
        } else {
            lastUsed = strings.text("settings.desktopApps.allow.lastUsedNever")
        }
        let signerLine: String?
        if let f = facts, f.signer != .unsigned {
            signerLine = approvalSignerLine(f.signer, strings: strings)
        } else if let team = fileEntry?.teamId {
            signerLine = team == desktopSignerApple
                ? strings.text("prompt.desktop.signer.apple")
                : nil
        } else {
            signerLine = nil
        }
        let removeBtn: CompanionButton? = fromFile
            ? CompanionButton(
                title: strings.text("settings.desktopApps.allow.remove.confirm"),
                action: .capabilitySetting(.removeAlwaysAllowApp(id)),
                enabled: canWrite)
            : nil
        let needsVerifyTag: String? = (fromFile && fileEntry?.teamId == nil)
            ? strings.text("settings.desktopApps.allow.needsVerifyTag")
            : nil
        // The daemon classifies from the built-in table only, so the row does too.
        let rowCategory = desktopHighReachCategory(id)
        let riskTag: String? = rowCategory.map {
            strings.text(
                "settings.desktopApps.allow.riskTag",
                ["riskClass": approvalCategoryLabel($0, strings: strings)])
        }
        // R7: an env-only high-reach entry and a migrated high-reach file entry still
        // prompt on every open until the person adds the app again in Settings.
        let migratedHighReach = fileEntry?.via == .migrated && rowCategory != nil
        let stillAsksTag: String? = (rowCategory != nil && (!fromFile || migratedHighReach))
            ? strings.text("settings.desktopApps.allow.stillAsksTag")
            : nil
        // With one app on the list a session has only that one to open, so there is nothing to choose.
        let isDefault = combinedAllowIds.count > 1
            && settings?.desktopApp.map { sameBundleId($0, id) } == true
        let canBeDefault = combinedAllowIds.count > 1 && !isDefault && fromFile && !isConflicted
        let axTree = fromFile
            && (settings?.axTreeApps?.contains(where: { sameBundleId($0, id) }) ?? false)
        let axTreeToggle: DesktopAxTreeToggle?
        if !fromFile {
            axTreeToggle = nil
        } else if axTree {
            axTreeToggle = DesktopAxTreeToggle(
                label: strings.text("settings.axTree.row.label"),
                isOn: true,
                action: .capabilitySetting(.setAxTreeApp(id, on: false)),
                enabled: canWrite,
                detail: strings.text("settings.axTree.row.onHint", ["appName": name]),
                attention: false)
        } else if !input.axTreeSwitchEnabled {
            axTreeToggle = nil
        } else if fileEntry?.teamId == nil {
            axTreeToggle = DesktopAxTreeToggle(
                label: strings.text("settings.axTree.row.label"),
                isOn: false,
                action: .capabilitySetting(.setAxTreeApp(id, on: true)),
                enabled: false,
                detail: strings.text("settings.desktopApps.refused.unsigned"),
                attention: true)
        } else {
            let toggleEnabled: Bool
            let detail: String?
            let attention: Bool
            switch input.helper {
            case .notRunning, .unreachable:
                toggleEnabled = false
                detail = strings.text("settings.axTree.disabled.notRunning")
                attention = true
            case .reachable(let summary):
                if summary.supportsAxTree {
                    toggleEnabled = canWrite && !isConflicted
                    detail = nil
                    attention = false
                } else {
                    toggleEnabled = false
                    detail = strings.text("settings.axTree.disabled.unsupported")
                    attention = true
                }
            }
            axTreeToggle = DesktopAxTreeToggle(
                label: strings.text("settings.axTree.row.label"),
                isOn: false,
                action: .capabilitySetting(.setAxTreeApp(id, on: true)),
                enabled: toggleEnabled,
                detail: detail,
                attention: attention)
        }
        allAllowRows.append(DesktopListsAllowRow(
            bundleId: id,
            displayName: name,
            iconPath: facts?.bundlePath,
            signerLine: signerLine,
            recordedTeamId: fileEntry?.teamId,
            fromFile: fromFile,
            fromEnv: fromEnv,
            envTag: fromEnv ? strings.text("settings.desktopApps.allow.envTag") : nil,
            isConflicted: isConflicted,
            conflictTag: isConflicted ? strings.text("settings.desktopApps.allow.conflictTag") : nil,
            needsVerifyTag: needsVerifyTag,
            lastUsedText: lastUsed,
            riskTag: riskTag,
            stillAsksTag: stillAsksTag,
            defaultTag: isDefault ? strings.text("settings.desktopApps.default.tag") : nil,
            makeDefaultButton: canBeDefault
                ? CompanionButton(
                    title: strings.text("settings.desktopApps.default.button"),
                    action: .capabilitySetting(.makeDefaultDesktopApp(id)),
                    enabled: canWrite)
                : nil,
            removeButton: removeBtn,
            axTree: axTree,
            axTreeToggle: axTreeToggle))
    }

    // Build Permaban rows (file + keychain mirror + env entries).
    var allBanRows: [DesktopListsBanRow] = []
    var seenBan = Set<String>()
    for id in allBanIds {
        let lower = id.lowercased()
        guard seenBan.insert(lower).inserted else { continue }
        let fromFile = fileBanLower.contains(lower)
        let fromEnv = envBanLower.contains(lower)
        let facts = input.appFacts[lower]
        let name = settingsDesktopAppDisplayName(bundleId: id, facts: facts, strings: strings)
        let removeBtn: CompanionButton? = fromFile
            ? CompanionButton(
                title: strings.text("settings.desktopApps.ban.remove.confirm"),
                action: .capabilitySetting(.removePermabanApp(id)),
                enabled: canWrite)
            : nil
        allBanRows.append(DesktopListsBanRow(
            bundleId: id,
            displayName: name,
            iconPath: facts?.bundlePath,
            fromFile: fromFile,
            fromEnv: fromEnv,
            envTag: fromEnv ? strings.text("settings.desktopApps.ban.envTag") : nil,
            removeButton: removeBtn))
    }

    let removableFileAllowCount = fileEntries.count
    let filteredAllows = filterDesktopAllowRows(allAllowRows, query: input.allowSearch)
    let filteredBans = filterDesktopBanRows(allBanRows, query: input.banSearch)

    return DesktopListsPane(
        sealBanner: sealBanner,
        liveNotice: liveNotice,
        inheritedAxTreeNotice: inheritedAxTreeNotice,
        allowTitle: strings.text("settings.desktopApps.allow.title"),
        allowSubtitle: strings.text("settings.desktopApps.allow.subtitle"),
        allowRuleText: strings.text("settings.desktopApps.allow.rule"),
        allowEmptyText: strings.text("settings.desktopApps.allow.empty"),
        allowSearch: input.allowSearch,
        searchPlaceholder: strings.text("settings.desktopApps.searchPlaceholder"),
        searchNoMatchesText: strings.text("settings.desktopApps.searchNoMatches"),
        allowRows: filteredAllows,
        totalAllowCount: allAllowRows.count,
        removableFileAllowCount: removableFileAllowCount,
        addAllowButton: CompanionButton(
            title: strings.text("settings.desktopApps.allow.add.confirm"),
            action: .capabilitySetting(.addAlwaysAllowApp),
            enabled: canWrite && removableFileAllowCount < maxDesktopListEntries),
        revokeAllButton: CompanionButton(
            title: strings.text("settings.desktopApps.allow.revokeAll.confirm"),
            action: .capabilitySetting(.revokeAllAlwaysAllowApps),
            enabled: canWrite && removableFileAllowCount > 0),
        banTitle: strings.text("settings.desktopApps.ban.title"),
        banSubtitle: strings.text("settings.desktopApps.ban.subtitle"),
        banEmptyText: strings.text("settings.desktopApps.ban.empty"),
        banSearch: input.banSearch,
        banRows: filteredBans,
        totalBanCount: allBanRows.count,
        addBanButton: CompanionButton(
            title: strings.text("settings.desktopApps.ban.add.confirm"),
            action: .capabilitySetting(.addPermabanApp),
            enabled: canWrite && fileBanIds.count < maxDesktopListEntries),
        builtInBanSummary: strings.text("settings.desktopApps.ban.builtInLine"))
}

// MARK: - Picker filtering (no free-text identities)

/// Filter discovered installed apps for the **no-prompt list** picker:
/// excludes invalid IDs, built-in Permaban entries (Browxai self, System
/// Settings, SecurityAgent, etc.), unsigned/ad-hoc apps (`boundTeamId == nil`),
/// and apps already listed with a verified `teamId`. Signed high-reach apps (for
/// example a browser) are included by default (`allowHighReach: true`) and
/// excluded only when `allowHighReach` is explicitly false.
/// Entries listed in `unboundFileAllows` (migrated entries without a `teamId` or
/// migrated high-reach entries) remain selectable so the owner can verify and
/// bind them with Touch ID.
func filterInstalledAppsForAllowPicker(
    candidates: [InstalledAppCandidate],
    existingFileAllows: [String],
    unboundFileAllows: [String] = [],
    allowHighReach: Bool = true
) -> [InstalledAppCandidate] {
    let unboundLower = Set(unboundFileAllows.map { $0.lowercased() })
    let boundExistingLower = Set(existingFileAllows.map { $0.lowercased() }).subtracting(unboundLower)
    var seen = Set<String>()
    return candidates.filter { app in
        guard isValidBundleId(app.bundleId),
            !isBuiltInPermabanned(app.bundleId),
            !isStructuralOnlyHighReachApp(app.bundleId, appCategoryType: app.appCategoryType),
            app.signer.isRememberable,
            app.signer.boundTeamId != nil
        else { return false }
        if !allowHighReach
            && (app.highReachCategory != nil
                || desktopHighReachCategory(app.bundleId, appCategoryType: app.appCategoryType) != nil)
        {
            return false
        }
        let lower = app.bundleId.lowercased()
        guard !boundExistingLower.contains(lower), seen.insert(lower).inserted else { return false }
        return true
    }
}

/// Human-readable picker item label for one installed app candidate.
/// Never exposes bundle identifiers; surfaces the localized risk class beside
/// the verified signer line when the app is high-reach (RFC 0025 P8).
func desktopPickerItemTitle(_ app: InstalledAppCandidate, strings: AppStrings = .mainBundle) -> String {
    let signer = approvalSignerLine(app.signer, strings: strings)
    if let category = app.highReachCategory {
        let risk = approvalCategoryLabel(category, strings: strings)
        return "\(app.displayName) (\(risk), \(signer))"
    }
    return "\(app.displayName) (\(signer))"
}

/// Filter discovered installed apps for the **Permaban** picker:
/// excludes invalid IDs, built-in Permaban entries (already permanently blocked),
/// and apps already on the person's file Permaban list. Unsigned and high-reach
/// apps ARE allowed to be banned (narrowing only).
func filterInstalledAppsForBanPicker(
    candidates: [InstalledAppCandidate],
    existingFileBans: [String]
) -> [InstalledAppCandidate] {
    let existingLower = Set(existingFileBans.map { $0.lowercased() })
    var seen = Set<String>()
    return candidates.filter { app in
        guard isValidBundleId(app.bundleId), !isBuiltInPermabanned(app.bundleId) else { return false }
        let lower = app.bundleId.lowercased()
        guard !existingLower.contains(lower), seen.insert(lower).inserted else { return false }
        return true
    }
}

// MARK: - Mutations & owner-auth gating

enum DesktopListsMutation: Equatable {
    case addAllow(InstalledAppCandidate)
    case removeAllow(bundleId: String, facts: DesktopAppFacts?, restartsService: Bool)
    case revokeAllAllows(restartsService: Bool)
    case addBan(InstalledAppCandidate)
    case removeBan(bundleId: String, facts: DesktopAppFacts?)
    /// The service reads the default app only when it starts, so `restartsService` says
    /// whether saving restarts it.
    case makeDefault(bundleId: String, facts: DesktopAppFacts?, restartsService: Bool)
    /// Per-app web accessibility tree switch (RFC 0020 §10). Turning on requires
    /// owner authentication and a helper advertising `ax-tree`; turning off does not.
    case setAxTree(bundleId: String, on: Bool, facts: DesktopAppFacts?, restartsService: Bool)
}

enum DesktopListsChangeRefusal: Error, Equatable {
    case busy
    case fileUnusable
    case invalidBundleId
    case builtInBan
    case highReachNotAllowed
    case unsignedNotAllowed
    case duplicate
    case notListed
    case nothingToRevoke
    case tooManyEntries
    case axTreeNotEnabled
    case axTreeHelperNotRunning
    case axTreeHelperUnsupported
    case encodeFailed(DaemonSettingsError)
}

/// The plain sentence for a refused Settings > Desktop Apps change. A refusal
/// that the person can fix names its reason; a stale-state refusal falls back to
/// the reload line.
func desktopListsRefusalMessage(
    _ refusal: DesktopListsChangeRefusal,
    strings: AppStrings = .mainBundle
) -> String {
    switch refusal {
    case .unsignedNotAllowed: return strings.text("settings.desktopApps.refused.unsigned")
    case .duplicate: return strings.text("settings.desktopApps.refused.duplicate")
    case .highReachNotAllowed: return strings.text("settings.desktopApps.refused.devTool")
    case .builtInBan: return strings.text("settings.desktopApps.refused.builtIn")
    case .tooManyEntries: return strings.text("settings.desktopApps.refused.full")
    case .fileUnusable: return strings.text("settings.desktopApps.refused.fileUnusable")
    case .axTreeHelperNotRunning: return strings.text("settings.axTree.disabled.notRunning")
    case .axTreeHelperUnsupported: return strings.text("settings.axTree.disabled.unsupported")
    case .busy, .invalidBundleId, .notListed, .nothingToRevoke, .axTreeNotEnabled, .encodeFailed:
        return strings.text("settings.desktopApps.applyFailed")
    }
}

struct PreparedDesktopListsChange: Equatable {
    let confirmation: CapabilityConfirmation
    let nextSettings: DaemonSettings
    let expected: Data?
    /// Explicitly authorized bundle IDs for `writeSealedDaemonSettings`.
    let authorizedAllowIds: Set<String>
    /// Canonical SHA-256 fingerprint binding `OwnerAuthProof` to this exact
    /// mutation (operation + sorted target bundle IDs + expected team IDs).
    let changeDigest: String
    /// True only when high-reach Always-allow (Slice P8) was explicitly allowed.
    let allowHighReach: Bool
    /// True ONLY for widening mutations: adding to Permanent Allow and removing
    /// from Permaban (RFC 0025 sections 1.3, 3.3 and 8).
    let needsOwnerAuthentication: Bool
    /// Localized Touch ID reason when `needsOwnerAuthentication` is true.
    let authenticationReason: String?
    let warns: Bool
    /// The default app this change sets. The sealed writer keeps no other new default.
    var authorizedDesktopApp: String? = nil
    var restartsService: Bool = false
    /// Explicitly authorized `axTreeApps` entries for `writeSealedDaemonSettings`.
    var authorizedAxTreeApps: Set<String> = []
    /// Optional non-dismissing "What this shares" link rendered on the confirmation alert.
    var learnMoreTitle: String? = nil
    var learnMoreURL: String? = nil
}

/// Canonical SHA-256 hex digest over a Settings > Desktop Apps change's
/// operation, sorted target bundle IDs, and expected signer team IDs.
func desktopListsChangeDigest(
    operation: String,
    targetIds: [String],
    expectedTeams: [String: String] = [:]
) -> String {
    let sortedIds = targetIds.map { $0.lowercased() }.sorted()
    let sortedTeams = expectedTeams.keys
        .sorted { $0.lowercased() < $1.lowercased() }
        .map { "\($0.lowercased())=\(expectedTeams[$0] ?? "")" }
    let payload = [
        "browxai-desktop-lists-auth-v1",
        "op:\(operation)",
        "ids:\(sortedIds.joined(separator: ","))",
        "teams:\(sortedTeams.joined(separator: ","))",
    ].joined(separator: "\n") + "\n"
    let digest = SHA256.hash(data: Data(payload.utf8))
    return digest.map { String(format: "%02x", $0) }.joined()
}

/// How one confirmed Settings > Desktop Apps change ended before the write.
enum DesktopListsChangeGateOutcome: Equatable {
    case cancelled
    case refused(String)
    /// Carries a non-forgeable `OwnerAuthProof` when widening (non-nil iff
    /// `prepared.needsOwnerAuthentication` succeeded); nil only for narrowing writes.
    case proceed(OwnerAuthProof?)
}

private func currentWritableSettings(
    _ input: DesktopListsPaneInput
) -> Result<(DaemonSettings?, Data?), DesktopListsChangeRefusal> {
    switch daemonSettingsState(input.settingsFile) {
    case .absent:
        return .success((nil, nil))
    case .valid(let parsed):
        if case .bytes(let data) = input.settingsFile {
            return .success((parsed, data))
        }
        return .failure(.fileUnusable)
    case .invalid, .unreadable:
        return .failure(.fileUnusable)
    }
}

/// True when removing `removedLower` alters a field the daemon reads only at
/// process start (`desktopApp`, `axTreeApps`, or `desktop.axEnhancedApps`).
private func removedAffectsRestartState(_ settings: DaemonSettings, removedLower: Set<String>) -> Bool {
    if let def = settings.desktopApp, removedLower.contains(def.lowercased()) {
        return true
    }
    if let tree = settings.axTreeApps, tree.contains(where: { removedLower.contains($0.lowercased()) }) {
        return true
    }
    if case .stringList(let enhanced) = settings.settings["desktop.axEnhancedApps"],
        enhanced.contains(where: { removedLower.contains($0.lowercased()) })
    {
        return true
    }
    return false
}

/// Remove references to `removedLower` from `desktopApp`, `axTreeApps`, and
/// `desktop.axEnhancedApps` so the encoded settings file always remains valid.
/// When `preserveEmptyAxTree` is true and an existing `axTreeApps` list becomes
/// empty, writes `[]` so `applyDaemonSettingsHandoff` explicitly clears any
/// inherited `BROWX_DESKTOP_AX_TREE_APPS`.
private func pruneDependentDesktopFields(
    _ settings: inout DaemonSettings,
    removedLower: Set<String>,
    preserveEmptyAxTree: Bool = false
) {
    if let def = settings.desktopApp, removedLower.contains(def.lowercased()) {
        settings.desktopApp = nil
    }
    if let tree = settings.axTreeApps {
        let kept = tree.filter { !removedLower.contains($0.lowercased()) }
        settings.axTreeApps = kept.isEmpty ? (preserveEmptyAxTree ? [] : nil) : kept
    }
    if case .stringList(let enhanced) = settings.settings["desktop.axEnhancedApps"] {
        let kept = enhanced.filter { !removedLower.contains($0.lowercased()) }
        if kept.isEmpty {
            settings.settings.removeValue(forKey: "desktop.axEnhancedApps")
        } else {
            settings.settings["desktop.axEnhancedApps"] = .stringList(kept)
        }
    }
}

/// Prepare one Settings > Desktop Apps change, enforcing every RFC 0025
/// security invariant and owner-auth rule before any sheet or write runs.
func prepareDesktopListsChange(
    _ mutation: DesktopListsMutation,
    input: DesktopListsPaneInput,
    strings: AppStrings = .mainBundle,
    now: Date = Date()
) -> Result<PreparedDesktopListsChange, DesktopListsChangeRefusal> {
    if input.busy { return .failure(.busy) }
    let current: DaemonSettings?
    let expected: Data?
    switch currentWritableSettings(input) {
    case .failure(let err): return .failure(err)
    case .success(let pair): (current, expected) = pair
    }

    let timestamp = formatDesktopTimestamp(now)
    let migrated = current.map { migrateDaemonSettingsToV2($0, addedTimestamp: timestamp) }
        ?? DaemonSettings(version: daemonSettingsVersionV2)
    let currentAllows = migrated.desktopAlwaysAllow ?? []
    let currentBans = migrated.desktopPermaban ?? []
    let envAllowsLower = Set(input.inheritedAllows.map { $0.lowercased() })
    let effectiveBansLower = Set(
        unionDesktopLists(
            unionDesktopLists(currentBans.map(\.id), input.keychain.mirroredPermaban),
            input.inheritedBans
        ).map { $0.lowercased() })
    let effectiveAllowsLower = Set(
        unionDesktopLists(currentAllows.map(\.id), input.inheritedAllows).map { $0.lowercased() })

    switch mutation {
    case .addAllow(let app):
        guard isValidBundleId(app.bundleId) else { return .failure(.invalidBundleId) }
        guard !isBuiltInPermabanned(app.bundleId) else { return .failure(.builtInBan) }
        // P7/P8 invariant: structural-only developer-tools apps (not on the built-in
        // high-reach table) stay non-rememberable in Settings > Desktop Apps.
        if isStructuralOnlyHighReachApp(app.bundleId, appCategoryType: app.appCategoryType) {
            return .failure(.highReachNotAllowed)
        }
        let highReach = app.highReachCategory ?? desktopHighReachCategory(app.bundleId, appCategoryType: app.appCategoryType)
        if !input.allowHighReach && highReach != nil {
            return .failure(.highReachNotAllowed)
        }
        guard app.signer.isRememberable, let teamId = app.signer.boundTeamId else {
            return .failure(.unsignedNotAllowed)
        }
        let existingIdx = currentAllows.firstIndex(where: { sameBundleId($0.id, app.bundleId) })
        if let idx = existingIdx {
            // Entries that already hold a verified signer teamId are duplicates,
            // except migrated high-reach entries which stay R7 until explicitly
            // confirmed with owner authentication in Settings (RFC 0025 section 3.1).
            let existing = currentAllows[idx]
            let isMigratedHighReach = existing.via == .migrated && highReach != nil
            if existing.teamId != nil && !isMigratedHighReach {
                return .failure(.duplicate)
            }
        } else if currentAllows.count >= maxDesktopListEntries {
            return .failure(.tooManyEntries)
        }
        var next = migrated
        let updatedEntry = DesktopAlwaysAllowEntry(id: app.bundleId, added: timestamp, via: .settings, teamId: teamId)
        if let idx = existingIdx {
            var replaced = currentAllows
            replaced[idx] = updatedEntry
            next.desktopAlwaysAllow = replaced
        } else {
            next.desktopAlwaysAllow = currentAllows + [updatedEntry]
        }
        if case .failure(let err) = encodeDaemonSettings(next) {
            return .failure(.encodeFailed(err))
        }
        let name = approvalAppName(installedName: app.displayName, strings: strings)
        var paragraphs: [String] = []
        if let category = highReach {
            // High-reach: the plain risk sentence the owner reads before the
            // owner authentication that signs this exact change.
            paragraphs.append(strings.text(
                "settings.desktopApps.allow.add.bodyHighReach",
                ["appName": name, "riskClass": approvalCategoryLabel(category, strings: strings)]))
            paragraphs.append(strings.text("settings.desktopApps.allow.add.riskLine"))
            paragraphs.append(strings.text("settings.desktopApps.allow.add.staysLine"))
        } else {
            paragraphs.append(strings.text("settings.desktopApps.allow.add.body", ["appName": name]))
        }
        let conflicted = effectiveBansLower.contains(app.bundleId.lowercased())
        if conflicted {
            paragraphs.append(strings.text("settings.desktopApps.allow.add.conflictNote", ["appName": name]))
        }
        paragraphs.append(strings.text("settings.desktopApps.allow.add.authNote"))
        let sheet = CapabilityConfirmation(
            title: strings.text("settings.desktopApps.allow.add.title", ["appName": name]),
            paragraphs: paragraphs,
            confirmLabel: strings.text("settings.desktopApps.allow.add.confirm"),
            cancelLabel: strings.text("settings.desktopApps.allow.add.cancel"))
        return .success(PreparedDesktopListsChange(
            confirmation: sheet,
            nextSettings: next,
            expected: expected,
            authorizedAllowIds: [app.bundleId],
            changeDigest: desktopListsChangeDigest(
                operation: "addAllow",
                targetIds: [app.bundleId],
                expectedTeams: [app.bundleId: teamId]),
            allowHighReach: input.allowHighReach && highReach != nil,
            needsOwnerAuthentication: true,
            authenticationReason: strings.text("settings.desktopApps.authReason.allowAdd", ["appName": name]),
            warns: highReach != nil || conflicted))

    case .removeAllow(let bundleId, let facts, let restartsService):
        guard currentAllows.contains(where: { sameBundleId($0.id, bundleId) }) else {
            return .failure(.notListed)
        }
        let removedLower: Set<String> = [bundleId.lowercased()]
        let shouldRestart = restartsService && removedAffectsRestartState(migrated, removedLower: removedLower)
        var next = migrated
        next.desktopAlwaysAllow = currentAllows.filter { !sameBundleId($0.id, bundleId) }
        pruneDependentDesktopFields(
            &next, removedLower: removedLower, preserveEmptyAxTree: !input.inheritedAxTree.isEmpty)
        if case .failure(let err) = encodeDaemonSettings(next) {
            return .failure(.encodeFailed(err))
        }
        let name = settingsDesktopAppDisplayName(bundleId: bundleId, facts: facts, strings: strings)
        var paragraphs = [strings.text("settings.desktopApps.allow.remove.body", ["appName": name])]
        if envAllowsLower.contains(bundleId.lowercased()) {
            paragraphs.append(strings.text("settings.desktopApps.allow.remove.envStillActive", ["appName": name]))
        }
        if shouldRestart {
            paragraphs.append(strings.text("settings-write.sheet.restart-running"))
        }
        let sheet = CapabilityConfirmation(
            title: strings.text("settings.desktopApps.allow.remove.title", ["appName": name]),
            paragraphs: paragraphs,
            confirmLabel: strings.text("settings.desktopApps.allow.remove.confirm"),
            cancelLabel: strings.text("settings.desktopApps.allow.remove.cancel"))
        return .success(PreparedDesktopListsChange(
            confirmation: sheet,
            nextSettings: next,
            expected: expected,
            authorizedAllowIds: [],
            changeDigest: desktopListsChangeDigest(operation: "removeAllow", targetIds: [bundleId]),
            allowHighReach: false,
            needsOwnerAuthentication: false,
            authenticationReason: nil,
            warns: false,
            restartsService: shouldRestart))

    case .revokeAllAllows(let restartsService):
        guard !currentAllows.isEmpty else { return .failure(.nothingToRevoke) }
        let count = currentAllows.count
        var next = migrated
        let removedLower = Set(currentAllows.map { $0.id.lowercased() })
        let shouldRestart = restartsService && removedAffectsRestartState(migrated, removedLower: removedLower)
        next.desktopAlwaysAllow = []
        pruneDependentDesktopFields(
            &next, removedLower: removedLower, preserveEmptyAxTree: !input.inheritedAxTree.isEmpty)
        if case .failure(let err) = encodeDaemonSettings(next) {
            return .failure(.encodeFailed(err))
        }
        let bodyKey = count == 1
            ? "settings.desktopApps.allow.revokeAll.body.one"
            : "settings.desktopApps.allow.revokeAll.body.other"
        var paragraphs = [strings.text(bodyKey, ["count": String(count)])]
        if shouldRestart {
            paragraphs.append(strings.text("settings-write.sheet.restart-running"))
        }
        let sheet = CapabilityConfirmation(
            title: strings.text("settings.desktopApps.allow.revokeAll.title"),
            paragraphs: paragraphs,
            confirmLabel: strings.text("settings.desktopApps.allow.revokeAll.confirm"),
            cancelLabel: strings.text("settings.desktopApps.allow.revokeAll.cancel"))
        return .success(PreparedDesktopListsChange(
            confirmation: sheet,
            nextSettings: next,
            expected: expected,
            authorizedAllowIds: [],
            changeDigest: desktopListsChangeDigest(
                operation: "revokeAllAllows", targetIds: currentAllows.map(\.id)),
            allowHighReach: false,
            needsOwnerAuthentication: false,
            authenticationReason: nil,
            warns: false,
            restartsService: shouldRestart))

    case .addBan(let app):
        guard isValidBundleId(app.bundleId) else { return .failure(.invalidBundleId) }
        guard !isBuiltInPermabanned(app.bundleId) else { return .failure(.builtInBan) }
        if currentBans.contains(where: { sameBundleId($0.id, app.bundleId) }) {
            return .failure(.duplicate)
        }
        guard currentBans.count < maxDesktopListEntries else {
            return .failure(.tooManyEntries)
        }
        var next = migrated
        next.desktopPermaban = currentBans + [DesktopPermabanEntry(id: app.bundleId, added: timestamp)]
        // Clear desktopApp if it pointed to the newly banned app so parseDaemonSettings accepts it.
        if let def = next.desktopApp, sameBundleId(def, app.bundleId) {
            next.desktopApp = nil
        }
        if case .failure(let err) = encodeDaemonSettings(next) {
            return .failure(.encodeFailed(err))
        }
        let name = approvalAppName(installedName: app.displayName, strings: strings)
        var paragraphs = [strings.text("settings.desktopApps.ban.add.body", ["appName": name])]
        let overridesAllow = effectiveAllowsLower.contains(app.bundleId.lowercased())
        if overridesAllow {
            paragraphs.append(strings.text("settings.desktopApps.ban.add.overridesAllow", ["appName": name]))
        }
        let sheet = CapabilityConfirmation(
            title: strings.text("settings.desktopApps.ban.add.title", ["appName": name]),
            paragraphs: paragraphs,
            confirmLabel: strings.text("settings.desktopApps.ban.add.confirm"),
            cancelLabel: strings.text("settings.desktopApps.ban.add.cancel"))
        return .success(PreparedDesktopListsChange(
            confirmation: sheet,
            nextSettings: next,
            expected: expected,
            authorizedAllowIds: [],
            changeDigest: desktopListsChangeDigest(operation: "addBan", targetIds: [app.bundleId]),
            allowHighReach: false,
            needsOwnerAuthentication: false,
            authenticationReason: nil,
            warns: false))

    case .removeBan(let bundleId, let facts):
        guard currentBans.contains(where: { sameBundleId($0.id, bundleId) }) else {
            return .failure(.notListed)
        }
        var next = migrated
        next.desktopPermaban = currentBans.filter { !sameBundleId($0.id, bundleId) }
        if case .failure(let err) = encodeDaemonSettings(next) {
            return .failure(.encodeFailed(err))
        }
        let name = settingsDesktopAppDisplayName(bundleId: bundleId, facts: facts, strings: strings)
        let paragraphs = [
            strings.text("settings.desktopApps.ban.remove.body", ["appName": name]),
            strings.text("settings.desktopApps.ban.remove.authNote"),
        ]
        let sheet = CapabilityConfirmation(
            title: strings.text("settings.desktopApps.ban.remove.title", ["appName": name]),
            paragraphs: paragraphs,
            confirmLabel: strings.text("settings.desktopApps.ban.remove.confirm"),
            cancelLabel: strings.text("settings.desktopApps.ban.remove.cancel"))
        return .success(PreparedDesktopListsChange(
            confirmation: sheet,
            nextSettings: next,
            expected: expected,
            authorizedAllowIds: [],
            changeDigest: desktopListsChangeDigest(operation: "removeBan", targetIds: [bundleId]),
            allowHighReach: false,
            needsOwnerAuthentication: true,
            authenticationReason: strings.text("settings.desktopApps.authReason.banRemove", ["appName": name]),
            warns: true))

    case .makeDefault(let bundleId, let facts, let restartsService):
        guard let listed = currentAllows.first(where: { sameBundleId($0.id, bundleId) })?.id else {
            return .failure(.notListed)
        }
        guard !effectiveBansLower.contains(listed.lowercased()) else { return .failure(.notListed) }
        if let current = migrated.desktopApp, sameBundleId(current, listed) { return .failure(.duplicate) }
        var next = migrated
        next.desktopApp = listed
        if case .failure(let err) = encodeDaemonSettings(next) {
            return .failure(.encodeFailed(err))
        }
        let name = settingsDesktopAppDisplayName(bundleId: listed, facts: facts, strings: strings)
        let sheet = CapabilityConfirmation(
            title: strings.text("settings.desktopApps.default.title", ["appName": name]),
            paragraphs: [
                strings.text("settings.desktopApps.default.body", ["appName": name]),
                restartsService
                    ? strings.text("settings.desktopApps.default.restart")
                    : strings.text("settings-write.sheet.restart-stopped"),
            ],
            confirmLabel: restartsService
                ? strings.text("settings.desktopApps.default.confirmRestart")
                : strings.text("settings.desktopApps.default.confirm"),
            cancelLabel: strings.text("settings.desktopApps.default.cancel"))
        return .success(PreparedDesktopListsChange(
            confirmation: sheet,
            nextSettings: next,
            expected: expected,
            authorizedAllowIds: [],
            changeDigest: desktopListsChangeDigest(operation: "makeDefault", targetIds: [listed]),
            allowHighReach: false,
            needsOwnerAuthentication: false,
            authenticationReason: nil,
            warns: false,
            authorizedDesktopApp: listed,
            restartsService: restartsService))

    case .setAxTree(let bundleId, let on, let facts, let restartsService):
        guard current.map({
            verifyDesktopListsSeal(settings: $0, keychain: input.keychain).allowsFileDesktopAllows
        }) ?? true else {
            return .failure(.fileUnusable)
        }
        guard let listedEntry = currentAllows.first(where: { sameBundleId($0.id, bundleId) }) else {
            return .failure(.notListed)
        }
        let listed = listedEntry.id
        let existingTree = migrated.axTreeApps ?? []
        let name = settingsDesktopAppDisplayName(bundleId: listed, facts: facts, strings: strings)
        var next = migrated
        if on {
            guard input.axTreeSwitchEnabled else {
                return .failure(.axTreeNotEnabled)
            }
            guard let expectedTeam = listedEntry.teamId else {
                return .failure(.unsignedNotAllowed)
            }
            guard !effectiveBansLower.contains(listed.lowercased()) else {
                return .failure(.notListed)
            }
            switch input.helper {
            case .notRunning, .unreachable:
                return .failure(.axTreeHelperNotRunning)
            case .reachable(let summary):
                guard summary.supportsAxTree else {
                    return .failure(.axTreeHelperUnsupported)
                }
            }
            guard !existingTree.contains(where: { sameBundleId($0, listed) }) else {
                return .failure(.duplicate)
            }
            next.axTreeApps = existingTree + [listed]
            if case .failure(let err) = encodeDaemonSettings(next) {
                return .failure(.encodeFailed(err))
            }
            let sheet = CapabilityConfirmation(
                title: strings.text("settings.axTree.sheet.title", ["appName": name]),
                paragraphs: [
                    strings.text("settings.axTree.sheet.reach", ["appName": name]),
                    strings.text("settings.axTree.sheet.caveat", ["appName": name]),
                    strings.text("settings.axTree.sheet.passwordNote", ["appName": name]),
                    strings.text("settings.capability.authNote"),
                    restartsService
                        ? strings.text("settings.desktopApps.default.restart")
                        : strings.text("settings-write.sheet.restart-stopped"),
                ],
                confirmLabel: restartsService
                    ? strings.text("settings.capability.button.turnOnRestart")
                    : strings.text("settings.axTree.button.turnOn"),
                cancelLabel: strings.text("settings.capability.button.cancel"))
            return .success(PreparedDesktopListsChange(
                confirmation: sheet,
                nextSettings: next,
                expected: expected,
                authorizedAllowIds: [],
                changeDigest: desktopListsChangeDigest(
                    operation: "axTreeOn",
                    targetIds: [listed],
                    expectedTeams: [listed: expectedTeam]),
                allowHighReach: false,
                needsOwnerAuthentication: true,
                authenticationReason: strings.text("settings.axTree.authReason", ["appName": name]),
                warns: true,
                restartsService: restartsService,
                authorizedAxTreeApps: [listed],
                learnMoreTitle: strings.text("settings.axTree.sheet.learnMore"),
                learnMoreURL: axTreeThreatModelURLString))
        } else {
            guard existingTree.contains(where: { sameBundleId($0, listed) }) else {
                return .failure(.notListed)
            }
            let remaining = existingTree.filter { !sameBundleId($0, listed) }
            next.axTreeApps = remaining.isEmpty ? (input.inheritedAxTree.isEmpty ? nil : []) : remaining
            if case .stringList(let enhanced) = next.settings["desktop.axEnhancedApps"] {
                let kept = enhanced.filter { !sameBundleId($0, listed) }
                if kept.isEmpty {
                    next.settings.removeValue(forKey: "desktop.axEnhancedApps")
                } else {
                    next.settings["desktop.axEnhancedApps"] = .stringList(kept)
                }
            }
            if case .failure(let err) = encodeDaemonSettings(next) {
                return .failure(.encodeFailed(err))
            }
            let sheet = CapabilityConfirmation(
                title: strings.text("settings.axTree.sheet.offTitle", ["appName": name]),
                paragraphs: [
                    restartsService
                        ? strings.text("settings.desktopApps.default.restart")
                        : strings.text("settings-write.sheet.restart-stopped"),
                ],
                confirmLabel: restartsService
                    ? strings.text("settings.capability.button.turnOffRestart")
                    : strings.text("settings.axTree.button.turnOff"),
                cancelLabel: strings.text("settings.capability.button.cancel"))
            return .success(PreparedDesktopListsChange(
                confirmation: sheet,
                nextSettings: next,
                expected: expected,
                authorizedAllowIds: [],
                changeDigest: desktopListsChangeDigest(operation: "axTreeOff", targetIds: [listed]),
                allowHighReach: false,
                needsOwnerAuthentication: false,
                authenticationReason: nil,
                warns: false,
                restartsService: restartsService))
        }
    }
}

/// Drive a prepared Settings > Desktop Apps change through its confirmation
/// sheet and, when `needsOwnerAuthentication` is true, owner authentication
/// (`LAContext` `.deviceOwnerAuthentication`) returning a non-forgeable,
/// single-use `OwnerAuthProof` bound to `prepared.changeDigest`. Cancelled,
/// failed, or unavailable authentication writes nothing.
func runDesktopListsChangeGate(
    _ prepared: PreparedDesktopListsChange,
    confirm: (PreparedDesktopListsChange) -> Bool,
    authenticator: OwnerAuthenticator,
    strings: AppStrings = .mainBundle,
    authenticating: () -> Void = {},
    completion: @escaping (DesktopListsChangeGateOutcome) -> Void
) {
    guard confirm(prepared) else {
        completion(.cancelled)
        return
    }
    guard prepared.needsOwnerAuthentication else {
        completion(.proceed(nil))
        return
    }
    let reason = prepared.authenticationReason
        ?? strings.text("prompt.scope.authReason.fallback")
    authenticating()
    authenticateForOwnerProof(
        authenticator: authenticator,
        reason: reason,
        changeDigest: prepared.changeDigest
    ) { result in
        let noun = strings.text("prompt.auth.noun.request")
        switch result {
        case .authenticated(let proof):
            completion(.proceed(proof))
        case .cancelled:
            completion(.refused(strings.text("prompt.auth.cancelled", ["noun": noun])))
        case .failed:
            completion(.refused(strings.text("prompt.auth.failed", ["noun": noun])))
        case .unavailable:
            completion(.refused(strings.text("prompt.auth.unavailable", ["noun": noun])))
        }
    }
}
