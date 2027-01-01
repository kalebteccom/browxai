// Safe IO coordinator for the macOS Settings > Desktop Apps two-list section
// (RFC 0025 section 8, Slice P7). No AppKit: reads settings, keychain seal,
// usage timestamps, and installed app facts off the main thread, enforces a
// non-forgeable `OwnerAuthProof` token on every widening write, re-inspects
// newly added/re-bound app bundles immediately before sealing (TOCTOU defense),
// writes via P4's `writeSealedDaemonSettings`, and pushes live `desktop-lists`
// frames (including verified signer `teamId` bindings) to the connected daemon.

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
    helper: HelperProbeState = .notRunning,
    axTreeSwitchEnabled: Bool = false,
    home: String = NSHomeDirectory()
) -> DesktopListsPaneInput {
    let settingsFile = readCapabilityFile(path: daemonSettingsPath(home: home), home: home)
    let kcRead = keychain.read()
    let usage = readDesktopAppUsage(home: home)
    let inheritedAllows = splitEnvDesktopList(environment[desktopAppsEnvKey])
    let inheritedBans = splitEnvDesktopList(environment[desktopPermabanEnvKey])
    let inheritedAxTree = splitEnvDesktopList(environment[desktopAxTreeAppsEnvKey])

    var idsToInspect: [String] = inheritedAllows + inheritedBans + inheritedAxTree + kcRead.mirroredPermaban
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
        lastNotice: lastNotice,
        inheritedAxTree: inheritedAxTree,
        helper: helper,
        axTreeSwitchEnabled: axTreeSwitchEnabled)
}

/// Persist a confirmed (and when widening, owner-authenticated) Settings >
/// Desktop Apps change through P4's `writeSealedDaemonSettings`, then push the
/// verified live `desktop-lists` frame (including signer `alwaysAllowTeams`)
/// to the daemon.
///
/// SECURITY:
/// - Widening writes (`prepared.needsOwnerAuthentication` or non-empty
///   `authorizedAllowIds`) REQUIRE a non-forgeable `OwnerAuthProof` minted by
///   `authenticateForOwnerProof`. Calling with `authProof: nil` fails closed
///   without touching disk or Keychain.
/// - Every ID in `prepared.authorizedAllowIds` is re-inspected via `facts`
///   immediately before sealing (closing TOCTOU bundle swap / resigning /
///   high-reach category shifts between picker and Touch ID completion).
func performDesktopListsWrite(
    _ prepared: PreparedDesktopListsChange,
    authProof: OwnerAuthProof?,
    facts: DesktopAppFactsProvider,
    strings: AppStrings = .mainBundle,
    keychain: DesktopSealKeychainStore = LoginKeychainDesktopSealStore(),
    home: String = NSHomeDirectory(),
    now: Date = Date(),
    generateKey: () -> Data? = generateDesktopSealKey,
    sendLiveLists: (OperatorDesktopLists) -> Bool
) -> DesktopListsWriteOutcome {
    if prepared.needsOwnerAuthentication || !prepared.authorizedAllowIds.isEmpty || !prepared.authorizedAxTreeApps.isEmpty {
        guard let proof = authProof, proof.consume(expectedDigest: prepared.changeDigest) else {
            return .refused(strings.text("settings.desktopApps.authRequired"))
        }
    }
    // Write-time TOCTOU defense: re-inspect every newly authorized/re-bound
    // Permanent Allow bundle right before sealing.
    for bundleId in prepared.authorizedAllowIds {
        let liveFacts = facts.appFacts(bundleID: bundleId)
        let name = settingsDesktopAppDisplayName(bundleId: bundleId, facts: liveFacts, strings: strings)
        let entryTeam = prepared.nextSettings.desktopAlwaysAllow?
            .first(where: { sameBundleId($0.id, bundleId) })?.teamId
        guard isValidBundleId(bundleId),
            !isBuiltInPermabanned(bundleId),
            !isStructuralOnlyHighReachApp(bundleId, appCategoryType: liveFacts.appCategoryType),
            prepared.allowHighReach
                || desktopHighReachCategory(bundleId, appCategoryType: liveFacts.appCategoryType) == nil,
            liveFacts.signer.isRememberable,
            let liveTeam = liveFacts.signer.boundTeamId,
            let expectedTeam = entryTeam,
            liveTeam == expectedTeam
        else {
            return .refused(strings.text("settings.desktopApps.signerReverifyFailed", ["appName": name]))
        }
    }

    // Write-time TOCTOU defense: re-inspect every newly authorized `axTreeApps`
    // bundle right before sealing. Signed high-reach apps (for example browsers)
    // remain allowed because they are the primary target of `axTreeApps`.
    for bundleId in prepared.authorizedAxTreeApps {
        let liveFacts = facts.appFacts(bundleID: bundleId)
        let name = settingsDesktopAppDisplayName(bundleId: bundleId, facts: liveFacts, strings: strings)
        let entryTeam = prepared.nextSettings.desktopAlwaysAllow?
            .first(where: { sameBundleId($0.id, bundleId) })?.teamId
        guard isValidBundleId(bundleId),
            !isBuiltInPermabanned(bundleId),
            !isStructuralOnlyHighReachApp(bundleId, appCategoryType: liveFacts.appCategoryType),
            liveFacts.signer.isRememberable,
            let liveTeam = liveFacts.signer.boundTeamId,
            let expectedTeam = entryTeam,
            liveTeam == expectedTeam
        else {
            return .refused(strings.text("settings.desktopApps.signerReverifyFailed", ["appName": name]))
        }
    }

    let result = writeSealedDaemonSettings(
        prepared.nextSettings,
        expected: prepared.expected,
        authorizedAllowIds: prepared.authorizedAllowIds,
        authorizedDesktopApp: prepared.authorizedDesktopApp,
        authorizedAxTreeApps: prepared.authorizedAxTreeApps,
        keychain: keychain,
        home: home,
        now: now,
        generateKey: generateKey)
    switch result {
    case .refused(let message):
        // A refused write can still leave a new block in the keychain mirror, so
        // the running service gets it now.
        var fileBans: [String] = []
        if let bytes = prepared.expected, case .success(let file) = parseDaemonSettings(bytes) {
            fileBans = file.permabannedDesktopIds
        }
        let mirrored = keychain.read().mirroredPermaban
        let keptNewBan = prepared.nextSettings.permabannedDesktopIds.contains { id in
            !fileBans.contains { sameBundleId($0, id) } && mirrored.contains { sameBundleId($0, id) }
        }
        guard keptNewBan else { return .refused(message) }
        if let liveLists = readVerifiedLiveDesktopLists(home: home, keychain: keychain), sendLiveLists(liveLists) {
            return .refused(message)
        }
        return .refused(message + " " + strings.text("settings.desktopApps.blockNotLive"))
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
