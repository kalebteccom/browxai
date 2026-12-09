// Safe IO coordinator for the macOS Settings > Desktop Apps two-list section
// (RFC 0025 section 8, Slice P7). No AppKit: reads settings, keychain seal,
// usage timestamps, and installed app facts off the main thread, writes via
// P4's `writeSealedDaemonSettings`, and pushes live `desktop-lists` frames
// (including verified signer `teamId` bindings) to the connected daemon.

import Foundation

enum DesktopListsWriteOutcome: Equatable {
    case saved(liveSynced: Bool)
    case refused(String)
}

/// Read all inputs needed to build `DesktopListsPane` off the main thread.
func readDesktopListsPaneInput(
    environment: [String: String],
    keychain: DesktopSealKeychainStore = LoginKeychainDesktopSealStore(),
    facts: DesktopAppFactsProvider,
    liveChannelConnected: Bool,
    liveOutOfSync: Bool = false,
    allowSearch: String = "",
    banSearch: String = "",
    busy: Bool = false,
    lastNotice: String? = nil,
    home: String = NSHomeDirectory()
) -> DesktopListsPaneInput {
    let settingsFile = readCapabilityFile(path: daemonSettingsPath(home: home), home: home)
    let kcRead = keychain.read()
    let usage = readDesktopAppUsage(home: home)
    let inheritedAllows = splitEnvDesktopList(environment[desktopAppsEnvKey])
    let inheritedBans = splitEnvDesktopList(environment[desktopPermabanEnvKey])

    var idsToInspect: [String] = inheritedAllows + inheritedBans + kcRead.mirroredPermaban
    if case .valid(let parsed) = daemonSettingsState(settingsFile) {
        idsToInspect += parsed.allowedDesktopIds
        idsToInspect += parsed.permabannedDesktopIds
    }
    var appFacts: [String: DesktopAppFacts] = [:]
    for id in idsToInspect where isValidBundleId(id) && !isBuiltInPermabanned(id) {
        let lower = id.lowercased()
        if appFacts[lower] == nil {
            appFacts[lower] = facts.appFacts(bundleID: id)
        }
    }

    return DesktopListsPaneInput(
        settingsFile: settingsFile,
        keychain: kcRead,
        usage: usage,
        inheritedAllows: inheritedAllows,
        inheritedBans: inheritedBans,
        appFacts: appFacts,
        liveChannelConnected: liveChannelConnected,
        liveOutOfSync: liveOutOfSync,
        allowSearch: allowSearch,
        banSearch: banSearch,
        busy: busy,
        lastNotice: lastNotice)
}

/// Persist a confirmed (and when widening, owner-authenticated) Settings >
/// Desktop Apps change through P4's `writeSealedDaemonSettings`, then push the
/// verified live `desktop-lists` frame (including signer `alwaysAllowTeams`)
/// to the daemon.
func performDesktopListsWrite(
    _ prepared: PreparedDesktopListsChange,
    keychain: DesktopSealKeychainStore = LoginKeychainDesktopSealStore(),
    home: String = NSHomeDirectory(),
    now: Date = Date(),
    generateKey: () -> Data? = generateDesktopSealKey,
    sendLiveLists: (OperatorDesktopLists) -> Bool
) -> DesktopListsWriteOutcome {
    let result = writeSealedDaemonSettings(
        prepared.nextSettings,
        expected: prepared.expected,
        authorizedAllowIds: prepared.authorizedAllowIds,
        keychain: keychain,
        home: home,
        now: now,
        generateKey: generateKey)
    switch result {
    case .refused(let message):
        return .refused(message)
    case .unchanged:
        return .saved(liveSynced: true)
    case .written:
        guard let liveLists = readVerifiedLiveDesktopLists(home: home, keychain: keychain) else {
            return .saved(liveSynced: false)
        }
        let synced = sendLiveLists(liveLists)
        return .saved(liveSynced: synced)
    }
}
