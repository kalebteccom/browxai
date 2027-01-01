// IO and pure controller helpers for the Browxai.app first-run wizard (RFC 0024 Slice S12).
// Foundation + Darwin only (no AppKit), so every helper compiles into both Browxai.app
// and `status-model-check.swift` for direct unit testing.
//
// Security boundaries enforced here:
// - Compare-before-write (`writeWizardDesktopAppsChecked`): re-reads on-disk
//   `daemon-settings.json` bytes immediately before writing and compares them against
//   the exact `expectedBeforeBytes` from RFC 0023 S4's `evaluateWizardDesktopAppsToggle`,
//   then routes through W1-W8 `replaceSettingsFile` (which checks `expected` again right
//   before `rename(2)`). Refuses fail-closed with a friendly retry message on any TOCTOU
//   mismatch or invalid settings bytes.
// - Two-step capability toggle (`prepareWizardDesktopAppsTwoStep` /
//   `executeWizardDesktopAppsTwoStep`): reuses the Capabilities pane's exact base-list
//   computation (`capabilityToggleNextList`: `file -> BROWX_CAPABILITIES -> defaults`),
//   reuses `prepareCapabilityChange` / `performCapabilityWriteSteps` for step (i)
//   `user.capabilities` in `config.json` + step (ii) compare-before-write on
//   `daemon-settings.json`, and verifies the resulting EFFECTIVE capability set after
//   writing before returning `.proceed`.
// - Standalone Example prompt model (`AppWizardExampleSheetModel`): built directly from
//   `buildWizardExamplePrompt`, carrying `badge` ("Example" / "Ejemplo"),
//   `sendsNothing == true`, and `recordsNothing == true`. Completely separate from the
//   live approval pipeline.
// - Restart desktop helper (`restartDesktopHelperWithSeams`): clears the Stop marker on
//   disk whenever an unmanaged helper refuses to stop, so no stale Stop marker blocks
//   future daemon launches.
// - Command-link probing and result wording use S13 (`probeLoginShellPath`,
//   `probeCommandLinkInput`, `decideCommandLink`, `buildCommandLinkStepModel`) and
//   surface `recordResult` failures cleanly without leaking internal paths.

import Darwin
import Foundation

// MARK: - Compare-before-write consent settings writer

/// Re-read on-disk `daemon-settings.json`, verify its bytes match `expectedBeforeBytes`
/// exactly (preventing TOCTOU races between RFC 0023 S4 gate evaluation and write),
/// validate `proposedAfterBytes` fail-closed, and write atomically through W1-W8
/// `replaceSettingsFile`.
///
/// Returns `.proceed(expectedBeforeBytes:proposedAfterBytes:)` on success (`.written` or
/// `.unchanged`), or `.failed(message:)` on any mismatch, invalid payload, or IO refusal.
func writeWizardDesktopAppsChecked(
    expectedBeforeBytes: Data?,
    proposedAfterBytes: Data?,
    home: String = NSHomeDirectory(),
    now: Date = Date(),
    strings: AppStrings = .englishFallback
) -> AppWizardConsentOutcome {
    guard let afterData = proposedAfterBytes else {
        return .failed(message: strings.text("wizard.consent.cannot-update"))
    }

    switch parseDaemonSettings(afterData) {
    case .failure:
        return .failed(message: strings.text("wizard.consent.cannot-check"))
    case .success(let parsed):
        guard parsed.settingDiagnostics.isEmpty else {
            return .failed(message: strings.text("wizard.consent.invalid-value"))
        }
    }

    let gateCheck = evaluateSettingsBytesGate(beforeData: expectedBeforeBytes, afterData: afterData)
    if gateCheck.invalidCode != nil {
        return .failed(message: strings.text("wizard.consent.cannot-update"))
    }

    let settingsPath = daemonSettingsPath(home: home)
    let changedRetryMessage = strings.text("wizard.consent.settings-changed")
    switch readCapabilityFile(path: settingsPath, home: home) {
    case .unreadable(let why):
        return .failed(message: "\(why) \(strings.text("wizard.consent.cancelled"))")
    case .absent:
        if expectedBeforeBytes != nil {
            return .failed(message: changedRetryMessage)
        }
    case .bytes(let currentBytes):
        if expectedBeforeBytes != currentBytes {
            return .failed(message: changedRetryMessage)
        }
    }

    let target = SettingsFileTarget(
        path: settingsPath,
        title: daemonSettingsTitle,
        mayCreateFile: true,
        mayCreateDirectory: true
    )
    let result = replaceSettingsFile(target, expected: expectedBeforeBytes, home: home, now: now) { _ in
        .success(afterData)
    }
    switch result {
    case .written, .unchanged:
        return .proceed(expectedBeforeBytes: expectedBeforeBytes, proposedAfterBytes: afterData)
    case .refused(let message):
        return .failed(message: message)
    }
}

/// Convenience wrapper writing an `AppWizardDesktopAppsProposal` via
/// `writeWizardDesktopAppsChecked`.
func writeWizardDesktopAppsProposal(
    _ proposal: AppWizardDesktopAppsProposal,
    home: String = NSHomeDirectory(),
    now: Date = Date(),
    strings: AppStrings = .englishFallback
) -> AppWizardConsentOutcome {
    guard proposal.decision.invalidCode == nil else {
        return .failed(message: strings.text("wizard.consent.cannot-update"))
    }
    return writeWizardDesktopAppsChecked(
        expectedBeforeBytes: proposal.expectedBeforeBytes,
        proposedAfterBytes: proposal.proposedAfterBytes,
        home: home,
        now: now,
        strings: strings
    )
}

// MARK: - Effective capability set & two-step toggle (reuses Capabilities pane rules)

/// Compute the effective capability set from `CapabilityPaneFiles`:
/// - When the daemon is running and its live set is known, returns the live set in table order.
/// - Otherwise computes the expected effective set (`capabilityCeiling` intersected with
///   the winning `config.json` saved list via `buildCapabilityRows`).
func wizardEffectiveCapabilities(from files: CapabilityPaneFiles, home: String = NSHomeDirectory()) -> [String] {
    if case .known(let liveSet) = files.live {
        let ordered = capabilityTierTable.map(\.name).filter { liveSet.contains($0) }
        let extra = liveSet.subtracting(Set(capabilityTierTable.map(\.name))).sorted()
        return ordered + extra
    }
    let configLabel = paneConfigLabel(files, home: home)
    let inputs = capabilityRowInputs(files, busy: false, configLabel: configLabel)
    return buildCapabilityRows(inputs).filter(\.expected).map(\.name)
}

func wizardEffectiveDesktopAppsEnabled(from files: CapabilityPaneFiles, home: String = NSHomeDirectory()) -> Bool {
    wizardEffectiveCapabilities(from: files, home: home).contains("native-desktop")
}

/// Plan for the wizard's `native-desktop` toggle, reusing both `prepareCapabilityChange`
/// (two-step `config.json` + `daemon-settings.json` rules) and `evaluateWizardDesktopAppsToggle`
/// (RFC 0023 S4 bytes gate carrying `expectedBeforeBytes` and `proposedAfterBytes`).
struct WizardDesktopAppsTwoStepPlan: Equatable {
    let enableDesktopApps: Bool
    /// Step (i) on `config.json` (nil when turning off).
    let savedListStep: SavedListStep?
    /// True when step (ii) writes `daemon-settings.json`.
    let needsSettingsWrite: Bool
    /// RFC 0023 S4 proposal carrying `expectedBeforeBytes` and `proposedAfterBytes`.
    let proposal: AppWizardDesktopAppsProposal
    /// Confirmation sheet / owner-auth gate requirements.
    let needsSheet: Bool
    let needsOwnerAuthentication: Bool
    let restartsDaemon: Bool
    /// Target metadata for reusing `capabilitySwitchWriteFailure` wording.
    let target: CapabilitySwitchTarget
}

/// Prepare the wizard's `native-desktop` toggle through the Capabilities pane's two-step
/// planner (`prepareCapabilityChange`) and RFC 0023 S4's `evaluateWizardDesktopAppsToggle`.
/// Refuses immediately (before any sheet, auth, or write) when `project.capabilities`,
/// `BROWX_CONFIG_READONLY`, malformed/unreadable `config.json`, or unusable
/// `daemon-settings.json` blocks the change.
func prepareWizardDesktopAppsTwoStep(
    files: CapabilityPaneFiles,
    enableDesktopApps: Bool,
    home: String = NSHomeDirectory(),
    strings: AppStrings = .englishFallback
) -> Result<WizardDesktopAppsTwoStepPlan, SettingsEditRefusal> {
    let prepared: PreparedCapabilityChange
    switch prepareCapabilityChange(
        .toggle("native-desktop", on: enableDesktopApps),
        files: files,
        busy: false,
        home: home
    ) {
    case .failure(let refusal):
        return .failure(SettingsEditRefusal(message: refusal.message))
    case .success(let p):
        prepared = p
    }

    let beforeBytes: Data?
    switch files.settings {
    case .absent:
        beforeBytes = nil
    case .bytes(let data):
        beforeBytes = data
    case .unreadable(let why):
        return .failure(SettingsEditRefusal(message: "\(why) \(strings.text("wizard.consent.cancelled"))"))
    }

    let proposal = evaluateWizardDesktopAppsToggle(
        currentSettingsData: beforeBytes,
        enableDesktopApps: enableDesktopApps,
        inheritedCapabilities: files.inheritedCapabilities
    )
    if proposal.decision.invalidCode != nil || proposal.proposedAfterBytes == nil {
        return .failure(SettingsEditRefusal(message: strings.text("wizard.consent.cannot-update")))
    }

    let savedListStep: SavedListStep?
    let needsSettingsWrite: Bool
    switch prepared.write {
    case .turnOn(_, let savedStep, let settings, _):
        savedListStep = savedStep
        needsSettingsWrite = (settings != nil)
    case .settingsFile:
        savedListStep = nil
        needsSettingsWrite = true
    case .removeSavedList:
        return .failure(SettingsEditRefusal(message: strings.text("wizard.consent.cannot-update")))
    }

    let needsSheet = proposal.decision.needsSheet || (enableDesktopApps && (savedListStep?.writes == true))
    let needsOwnerAuth = proposal.decision.needsOwnerAuthentication
    let target = prepared.target
        ?? CapabilitySwitchTarget(
            name: "native-desktop", on: enableDesktopApps, configLabel: paneConfigLabel(files, home: home))

    return .success(
        WizardDesktopAppsTwoStepPlan(
            enableDesktopApps: enableDesktopApps,
            savedListStep: savedListStep,
            needsSettingsWrite: needsSettingsWrite,
            proposal: proposal,
            needsSheet: needsSheet,
            needsOwnerAuthentication: needsOwnerAuth,
            restartsDaemon: prepared.restartsDaemon,
            target: target
        )
    )
}

/// Drive the gate (confirmation sheet + optional owner auth) for a prepared two-step
/// wizard desktop-apps toggle.
func runWizardDesktopAppsTwoStepGate(
    plan: WizardDesktopAppsTwoStepPlan,
    confirm: (AppWizardDesktopAppsProposal) -> Bool,
    authenticator: OwnerAuthenticator,
    strings: AppStrings = .englishFallback,
    authenticating: () -> Void = {},
    completion: @escaping (CapabilityChangeGateOutcome) -> Void
) {
    if plan.proposal.decision.invalidCode != nil || plan.proposal.proposedAfterBytes == nil {
        completion(.refused(strings.text("wizard.consent.cannot-update")))
        return
    }
    if plan.needsSheet {
        guard confirm(plan.proposal) else {
            completion(.cancelled)
            return
        }
    }
    guard plan.needsOwnerAuthentication else {
        completion(.proceed(authenticated: false))
        return
    }
    authenticating()
    var answered = false
    authenticator.authenticate(reason: settingsOwnerAuthenticationReason(plan.proposal.decision)) { result in
        guard !answered else { return }
        answered = true
        if let refusal = settingsOwnerAuthenticationRefusal(result, decision: plan.proposal.decision) {
            completion(.refused(refusal))
        } else {
            completion(.proceed(authenticated: true))
        }
    }
}

/// Execute a confirmed two-step wizard desktop-apps toggle:
/// 1. Step (i): update or verify `config.json` via `performCapabilityWriteSteps`.
/// 2. Step (ii): if needed, write `daemon-settings.json` strictly through
///    `writeWizardDesktopAppsChecked(expectedBeforeBytes:proposedAfterBytes:)`.
/// 3. Restart the daemon when `plan.restartsDaemon` and anything changed.
/// 4. Re-read `CapabilityPaneFiles` and verify the resulting EFFECTIVE capability set
///    actually matches `plan.enableDesktopApps` before returning `.proceed`.
func executeWizardDesktopAppsTwoStep(
    plan: WizardDesktopAppsTwoStepPlan,
    home: String = NSHomeDirectory(),
    now: Date = Date(),
    strings: AppStrings = .englishFallback,
    restart: () -> String,
    reread: () -> CapabilityPaneFiles
) -> AppWizardConsentOutcome {
    var steps = CapabilityWriteSteps()

    // Step (i): `config.json` (`user.capabilities` addMissing or keep-check).
    if let savedStep = plan.savedListStep {
        let stepOne = performCapabilityWriteSteps(
            .turnOn("native-desktop", savedList: savedStep, settings: nil, expected: plan.proposal.expectedBeforeBytes),
            home: home,
            now: now
        )
        steps.savedList = stepOne.savedList
        steps.savedListCheckFailed = stepOne.savedListCheckFailed
        if let failure = capabilitySwitchWriteFailure(plan.target, steps: steps) {
            return .failed(message: failure.line)
        }
    }

    // Step (ii): `daemon-settings.json` compare-before-write.
    if plan.needsSettingsWrite {
        let settingsOutcome = writeWizardDesktopAppsChecked(
            expectedBeforeBytes: plan.proposal.expectedBeforeBytes,
            proposedAfterBytes: plan.proposal.proposedAfterBytes,
            home: home,
            now: now,
            strings: strings
        )
        switch settingsOutcome {
        case .proceed:
            steps.settings = .written(hadBackup: plan.proposal.expectedBeforeBytes != nil)
        case .failed(let message):
            steps.settings = .refused(message)
            if let failure = capabilitySwitchWriteFailure(plan.target, steps: steps) {
                return .failed(message: failure.line)
            }
            return .failed(message: message)
        case .cancelled(let message):
            return .cancelled(message: message)
        }
    }

    // Restart running daemon if any file changed so the new capabilities become effective.
    if plan.restartsDaemon && steps.wroteSomething {
        _ = restart()
    }

    // Re-read and verify the resulting EFFECTIVE capability set matches the requested state.
    let refreshed = reread()
    let effectiveOn = wizardEffectiveDesktopAppsEnabled(from: refreshed, home: home)
    if plan.enableDesktopApps && !effectiveOn {
        return .failed(message: strings.text("wizard.consent.desktop-still-off"))
    }
    if !plan.enableDesktopApps && effectiveOn {
        return .failed(message: strings.text("wizard.consent.desktop-still-on"))
    }

    return .proceed(
        expectedBeforeBytes: plan.proposal.expectedBeforeBytes,
        proposedAfterBytes: plan.proposal.proposedAfterBytes
    )
}

/// Plain-language confirmation sheet text when RFC 0023 S4 requires a sheet before
/// changing `native-desktop` on the Consent step.
struct WizardDesktopAppsConfirmCopy: Equatable {
    let title: String
    let body: String
    let confirmTitle: String
    let cancelTitle: String
    let warns: Bool
}

func wizardDesktopAppsConfirmationCopy(
    _ proposal: AppWizardDesktopAppsProposal,
    strings: AppStrings = .englishFallback
) -> WizardDesktopAppsConfirmCopy {
    if proposal.enableDesktopApps {
        return WizardDesktopAppsConfirmCopy(
            title: strings.text("wizard.consent.confirm-on.title"),
            body: strings.text("wizard.consent.confirm-on.body"),
            confirmTitle: strings.text("wizard.consent.confirm-on.confirm"),
            cancelTitle: strings.text("wizard.consent.confirm.cancel"),
            warns: proposal.decision.needsOwnerAuthentication
        )
    }
    return WizardDesktopAppsConfirmCopy(
        title: strings.text("wizard.consent.confirm-off.title"),
        body: strings.text("wizard.consent.confirm-off.body"),
        confirmTitle: strings.text("wizard.consent.confirm-off.confirm"),
        cancelTitle: strings.text("wizard.consent.confirm.cancel"),
        warns: false
    )
}

// MARK: - Standalone read-only / dismiss-only Example prompt model

/// Presentation model for the standalone "Show an example" approval preview sheet.
/// Clicking any button only dismisses the sheet; it sends nothing over the operator
/// channel, writes nothing to disk or keychain, and records nothing.
struct AppWizardExampleSheetModel: Equatable {
    let windowTitle: String
    let badge: String
    let title: String
    let body: String
    let note: String
    let sampleButtons: [String]
    let dismissTitle: String
    let sendsNothing: Bool
    let recordsNothing: Bool
}

func buildWizardExampleSheetModel(strings: AppStrings = .englishFallback) -> AppWizardExampleSheetModel {
    let example = buildWizardExamplePrompt(strings: strings)
    return AppWizardExampleSheetModel(
        windowTitle: strings.text("wizard.example.window-title"),
        badge: example.badge,
        title: example.content.title,
        body: example.content.informative,
        note: example.note,
        sampleButtons: example.content.buttons,
        dismissTitle: strings.text("wizard.example.close"),
        sendsNothing: example.sendsNothing,
        recordsNothing: example.recordsNothing
    )
}

// MARK: - Desktop helper restart seam (clears Stop marker if unmanaged helper stays up)

/// Restart the desktop helper safely without leaving a stale Stop marker on disk if the
/// running helper was started unmanaged (outside `--managed`).
func restartDesktopHelperWithSeams(
    stopMarkerPath: String,
    writeStopMarker: (String) -> String?,
    clearStopMarker: (String) -> String?,
    waitForStop: () -> Bool,
    startHelper: () -> String,
    strings: AppStrings = .englishFallback
) -> String {
    if writeStopMarker(stopMarkerPath) != nil {
        return strings.text("wizard.permissions.stop-failed")
    }
    guard waitForStop() else {
        // Unmanaged helper did not exit: clear the Stop marker immediately so a future
        // daemon launch is never blocked by a stale Stop marker.
        _ = clearStopMarker(stopMarkerPath)
        return strings.text("wizard.permissions.restart-unmanaged")
    }
    return startHelper()
}

// MARK: - Per-permission request & Screen Recording relaunch state tracker

/// Tracks per-permission prompt attempts during an open wizard session so unasked rows
/// offer `Allow`, denied rows offer `Open Settings`, and Screen Recording surfaces the
/// relaunch hint + `Restart helper` after the user visits System Settings.
struct AppWizardPermissionTracker: Equatable {
    var accessibilityAsked: Bool = false
    var screenRecordingAsked: Bool = false
    var screenRecordingOpenedSettings: Bool = false

    mutating func noteRequested(_ kind: AppWizardPermissionKind, grantedNow: Bool) {
        switch kind {
        case .accessibility:
            accessibilityAsked = !grantedNow
        case .screenRecording:
            screenRecordingAsked = !grantedNow
        }
    }

    mutating func noteOpenedSettings(_ kind: AppWizardPermissionKind) {
        switch kind {
        case .accessibility:
            accessibilityAsked = true
        case .screenRecording:
            screenRecordingAsked = true
            screenRecordingOpenedSettings = true
        }
    }

    mutating func noteHelperRestarted(screenRecordingGrantedNow: Bool) {
        if screenRecordingGrantedNow {
            screenRecordingAsked = false
            screenRecordingOpenedSettings = false
        } else {
            // The helper restarted and still does not hold Screen Recording;
            // return to the Open Settings action so the user can toggle it on.
            screenRecordingOpenedSettings = false
            screenRecordingAsked = true
        }
    }

    func accessibilityDenied(granted: Bool?) -> Bool {
        granted == false && accessibilityAsked
    }

    func screenRecordingNeedsRelaunch(granted: Bool?) -> Bool {
        granted == false && screenRecordingOpenedSettings
    }

    func screenRecordingDenied(granted: Bool?) -> Bool {
        granted == false && screenRecordingAsked && !screenRecordingNeedsRelaunch(granted: granted)
    }
}

// MARK: - Live facts readers (capabilities, settings bytes, connected clients, command link)

/// Read raw bytes of `daemon-settings.json` for RFC 0023 S4 gate evaluation.
/// Returns `nil` when the file is absent. When unreadable, returns `.failure` so the
/// wizard fails closed instead of pretending the file is absent.
func readWizardSettingsBytes(home: String = NSHomeDirectory()) -> Result<Data?, SettingsEditRefusal> {
    switch readCapabilityFile(path: daemonSettingsPath(home: home), home: home) {
    case .absent:
        return .success(nil)
    case .bytes(let data):
        return .success(data)
    case .unreadable(let why):
        return .failure(SettingsEditRefusal(message: why))
    }
}

/// Read the effective capability set for `AppWizardFacts`, honoring `daemon-settings.json`,
/// inherited `BROWX_CAPABILITIES`, `config.json` (`user.capabilities` / `project.capabilities`),
/// and `daemon-effective.json` / live daemon set when running.
func readWizardEffectiveCapabilities(
    daemon: DaemonState,
    environment: [String: String] = ProcessInfo.processInfo.environment,
    home: String = NSHomeDirectory(),
    live: LiveCapabilities? = nil
) -> [String] {
    let resolvedLive: LiveCapabilities
    if let live = live {
        resolvedLive = live
    } else if case .running(let runningPid) = daemon,
        case .valid(let effective) = readDaemonEffectiveRecord(home: home),
        effective.settingsFile.handoffStatus == .applied,
        runningPid == nil || effective.daemonPid == nil || effective.daemonPid == runningPid,
        let rawCaps = effective.entries["capabilities.enabled"]?.value,
        let parsed = splitCapabilityList(rawCaps)
    {
        // Intersect daemon-effective ceiling with any active saved config list so
        // `user.capabilities` / `project.capabilities` narrowing is never hidden.
        let files = readCapabilityPaneFiles(environment: environment, home: home, live: .stopped)
        let saved = savedLists(files).winning
        if let winning = saved {
            return parsed.filter { winning.list.contains($0) }
        }
        return parsed
    } else {
        resolvedLive = (daemon == .stopped) ? .stopped : .unknown
    }
    let files = readCapabilityPaneFiles(environment: environment, home: home, live: resolvedLive)
    return wizardEffectiveCapabilities(from: files, home: home)
}

/// True when an entry's command is an absolute path with no file there. A bare command name, or an
/// entry with no command, says nothing about a missing file.
func configuredCommandIsGone(_ command: String?) -> Bool {
    guard let command = command, command.hasPrefix("/") else { return false }
    return !FileManager.default.fileExists(atPath: command)
}

/// Summarize connected, stale, and own-server MCP client IDs from live detections.
func collectWizardClientFacts(
    cliDetections: [McpClientDetection],
    jsonDetections: [McpJsonDetection],
    wrapperPath: String?
) -> (connected: [String], stale: [String], ownServer: [String]) {
    var connected: [String] = []
    var stale: [String] = []
    var ownServer: [String] = []

    for det in cliDetections {
        let id = det.client.binaryName
        switch mcpClientStatus(det, wrapperPath: wrapperPath) {
        case .connected:
            connected.append(id)
        case .ownServer:
            ownServer.append(id)
        case .differentPath:
            if configuredCommandIsGone(det.configuredCommand) {
                stale.append(id)
            }
        case .notInstalled, .notConnected:
            break
        }
    }

    for det in jsonDetections {
        let id: String
        switch det.client {
        case .claudeDesktop: id = "claude-desktop"
        case .cursor: id = "cursor"
        case .antigravity: id = "antigravity"
        }
        switch mcpJsonStatus(det, wrapperPath: wrapperPath) {
        case .connected:
            connected.append(id)
        case .ownServer:
            ownServer.append(id)
        case .differentPath:
            if case .present(let command, _) = det.file, configuredCommandIsGone(command) {
                stale.append(id)
            }
        case .notInstalled, .notConnected, .disabled, .unreadable:
            break
        }
    }

    return (connected, stale, ownServer)
}

/// Complete S13 command-link probe snapshot used by the app wizard's Command line tool step.
struct WizardCommandLinkSnapshot: Equatable {
    let outcome: CommandLinkOutcome
    let stepModel: CommandLinkStepModel
    let usedFallbackPath: Bool
    let caskManaged: Bool
    let commandOnPath: Bool
    let commandShadowed: Bool
    let targetDescription: String?
    let home: String

    func localizedStepModel(strings: AppStrings) -> CommandLinkStepModel {
        buildCommandLinkStepModel(
            outcome: outcome,
            home: home,
            usedFallbackPath: usedFallbackPath,
            strings: strings
        )
    }

    func localizedTargetDescription(strings: AppStrings) -> String? {
        wizardCommandLinkTargetDescription(outcome.decision, home: home, strings: strings)
    }
}

private func wizardCommandLinkTargetDescription(
    _ decision: CommandLinkDecision,
    home: String,
    strings: AppStrings
) -> String? {
    switch decision {
    case .link(let reason, let dir):
        return commandLinkFriendlyDirectory(
            dir, home: home, homebrewBin: reason == .linkHomebrewDirectory, strings: strings)
    case .replace(let dir, _):
        return commandLinkFriendlyDirectory(
            dir, home: home, homebrewBin: dir == "/opt/homebrew/bin", strings: strings)
    case .alreadyLinked(let dir):
        return commandLinkFriendlyDirectory(
            dir, home: home, homebrewBin: dir == "/opt/homebrew/bin", strings: strings)
    case .noSafeDirectory:
        return strings.text("wizard.command.dir.personal")
    case .caskManaged, .shadowed:
        return nil
    }
}

/// Probe login-shell PATH and compute S13's `CommandLinkOutcome` and `CommandLinkStepModel`.
func probeWizardCommandLinkSnapshot(
    appBundleURL: URL,
    wrapperPath: String?,
    home: String = NSHomeDirectory(),
    environment: [String: String] = ProcessInfo.processInfo.environment,
    strings: AppStrings = .englishFallback
) -> WizardCommandLinkSnapshot {
    let pathProbe = probeLoginShellPath(environment: environment, home: home)
    var ownPaths: [String] = []
    if let wrapper = wrapperPath, !wrapper.isEmpty {
        ownPaths.append(wrapper)
        if let real = resolveRealPath(wrapper), !ownPaths.contains(real) {
            ownPaths.append(real)
        }
    }
    let workspace = capabilityWorkspacePath(environment: environment, home: home)
    let input = probeCommandLinkInput(
        pathValue: pathProbe.pathValue,
        home: home,
        ownRealPaths: ownPaths,
        workspace: workspace,
        bundle: appBundleURL.path
    )
    let outcome = decideCommandLink(input)
    let stepModel = buildCommandLinkStepModel(
        outcome: outcome,
        home: input.home,
        usedFallbackPath: pathProbe.usedFallbackPath,
        strings: strings
    )
    let targetDescription = wizardCommandLinkTargetDescription(
        outcome.decision, home: input.home, strings: strings)
    return WizardCommandLinkSnapshot(
        outcome: outcome,
        stepModel: stepModel,
        usedFallbackPath: pathProbe.usedFallbackPath,
        caskManaged: input.caskManaged,
        commandOnPath: commandLinkIsOnPath(outcome.decision),
        commandShadowed: commandLinkIsShadowed(outcome.decision),
        targetDescription: targetDescription,
        home: input.home
    )
}

/// Format a friendly, localized, path-free result line for a `CommandLinkInstallResult` (S13 -> S12).
/// Surfaces `targetRefusal`, `linkResult` refusals, `recordResult` failures (never silent!),
/// and the `hash -r` hint when an older link was replaced.
func formatWizardCommandLinkInstallResult(
    _ result: CommandLinkInstallResult,
    decision: CommandLinkDecision,
    home: String = NSHomeDirectory(),
    strings: AppStrings = .englishFallback
) -> String {
    if let targetRefusal = result.targetRefusal {
        switch targetRefusal {
        case .notInstalledLocation:
            return strings.text("wizard.command.move-to-applications")
        case .signatureInvalid:
            return strings.text("wizard.command.signed-required")
        case .untrustedBundleChain:
            return strings.text("wizard.command.untrusted-app-folder")
        case .bundleIdentityMismatch, .wrapperMissingOrInvalid:
            return strings.text("wizard.command.cannot-install-copy")
        }
    }
    guard let linkResult = result.linkResult else {
        return strings.text("wizard.command.install-failed")
    }
    switch linkResult {
    case .refused(let refusal, _):
        switch refusal {
        case .notALink, .foreignLink:
            return strings.text("wizard.command.shadowed")
        case .changedSinceDecision, .directoryChanged:
            return strings.text("wizard.command.folder-changed")
        case .notWritable, .otherOwner, .groupWritable, .worldWritable, .ancestorWritable, .symlinkInPath:
            return strings.text("wizard.command.folder-unsafe")
        case .relativePath, .missing, .notDirectory, .ioError:
            return strings.text("wizard.command.folder-failed")
        }
    case .ok(let outcome, _):
        let whereText: String
        switch decision {
        case .link(let reason, let dir):
            whereText = commandLinkFriendlyDirectory(
                dir, home: home, homebrewBin: reason == .linkHomebrewDirectory, strings: strings)
        case .replace(let dir, _), .alreadyLinked(let dir):
            whereText = commandLinkFriendlyDirectory(
                dir, home: home, homebrewBin: dir == "/opt/homebrew/bin", strings: strings)
        case .noSafeDirectory:
            whereText = strings.text("wizard.command.dir.personal")
        case .caskManaged, .shadowed:
            whereText = strings.text("wizard.command.dir.on-path")
        }
        var base: String
        switch outcome {
        case .created:
            base = strings.text("wizard.command.installed", ["location": whereText])
        case .replaced:
            base = strings.text("wizard.command.replaced", ["location": whereText])
        case .unchanged:
            base = strings.text("wizard.command.already-installed", ["location": whereText])
        }
        if case .noSafeDirectory = decision {
            base += " " + strings.text("wizard.command.paste-export-hint")
        }
        if result.linkSucceededButRecordFailed {
            base += " " + strings.text("wizard.command.record-failed")
        }
        return base
    }
}
