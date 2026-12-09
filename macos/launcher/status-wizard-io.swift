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
// - Standalone Example prompt model (`AppWizardExampleSheetModel`): built directly from
//   `buildWizardExamplePrompt`, carrying `badge == "Example"`, `sendsNothing == true`,
//   and `recordsNothing == true`. Completely separate from the live approval pipeline.
// - Command-link probing and result wording use S13 (`probeLoginShellPath`,
//   `probeCommandLinkInput`, `decideCommandLink`, `buildCommandLinkStepModel`) and
//   surface `recordResult` failures cleanly without leaking internal paths.

import Darwin
import Foundation

let wizardSettingsChangedRetryMessage =
    "The Browxai settings file changed while you were reviewing this step. Nothing was changed. Try again."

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
    now: Date = Date()
) -> AppWizardConsentOutcome {
    guard let afterData = proposedAfterBytes else {
        return .failed(message: "The Browxai settings file cannot be updated safely. Nothing was changed.")
    }

    switch parseDaemonSettings(afterData) {
    case .failure:
        return .failed(message: "The proposed Browxai settings could not be checked. Nothing was changed.")
    case .success(let parsed):
        guard parsed.settingDiagnostics.isEmpty else {
            return .failed(message: "The proposed Browxai settings contain an invalid value. Nothing was changed.")
        }
    }

    let gateCheck = evaluateSettingsBytesGate(beforeData: expectedBeforeBytes, afterData: afterData)
    if gateCheck.invalidCode != nil {
        return .failed(message: "The Browxai settings file cannot be updated safely. Nothing was changed.")
    }

    let settingsPath = daemonSettingsPath(home: home)
    switch readCapabilityFile(path: settingsPath, home: home) {
    case .unreadable(let why):
        return .failed(message: "\(why) Nothing was changed.")
    case .absent:
        if expectedBeforeBytes != nil {
            return .failed(message: wizardSettingsChangedRetryMessage)
        }
    case .bytes(let currentBytes):
        if expectedBeforeBytes != currentBytes {
            return .failed(message: wizardSettingsChangedRetryMessage)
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
    now: Date = Date()
) -> AppWizardConsentOutcome {
    guard proposal.decision.invalidCode == nil else {
        return .failed(message: "The Browxai settings file cannot be updated safely. Nothing was changed.")
    }
    return writeWizardDesktopAppsChecked(
        expectedBeforeBytes: proposal.expectedBeforeBytes,
        proposedAfterBytes: proposal.proposedAfterBytes,
        home: home,
        now: now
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

func wizardDesktopAppsConfirmationCopy(_ proposal: AppWizardDesktopAppsProposal) -> WizardDesktopAppsConfirmCopy {
    if proposal.enableDesktopApps {
        return WizardDesktopAppsConfirmCopy(
            title: "Turn on desktop apps?",
            body:
                "Agents connected to Browxai will be able to ask to read or control Mac apps you allow. Browxai still asks before opening an app, and the next step guides you through Accessibility and Screen Recording.",
            confirmTitle: "Turn on",
            cancelTitle: "Cancel",
            warns: proposal.decision.needsOwnerAuthentication
        )
    }
    return WizardDesktopAppsConfirmCopy(
        title: "Turn off desktop apps?",
        body: "Agents connected to Browxai will only drive browsers until you turn desktop apps back on.",
        confirmTitle: "Turn off",
        cancelTitle: "Cancel",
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
        windowTitle: "Example approval prompt",
        badge: example.badge,
        title: example.content.title,
        body: example.content.informative,
        note: example.note,
        sampleButtons: example.content.buttons,
        dismissTitle: "Close example",
        sendsNothing: example.sendsNothing,
        recordsNothing: example.recordsNothing
    )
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

/// Read the effective capability set for `AppWizardFacts`:
/// 1. When the daemon is running and `daemon-effective.json` is valid, applied, and matches
///    the running PID (or has no PID mismatch), read `capabilities.enabled` from it.
/// 2. Otherwise fall back to `daemon-settings.json` (`capabilities`).
/// 3. Otherwise fall back to `defaultCapabilityNames`.
func readWizardEffectiveCapabilities(
    daemon: DaemonState,
    home: String = NSHomeDirectory()
) -> [String] {
    if case .running(let runningPid) = daemon,
        case .valid(let effective) = readDaemonEffectiveRecord(home: home),
        effective.settingsFile.handoffStatus == .applied,
        runningPid == nil || effective.daemonPid == nil || effective.daemonPid == runningPid,
        let rawCaps = effective.entries["capabilities.enabled"]?.value,
        let parsed = splitCapabilityList(rawCaps)
    {
        return parsed
    }
    if case .bytes(let data) = readCapabilityFile(path: daemonSettingsPath(home: home), home: home),
        case .success(let settings) = parseDaemonSettings(data),
        let caps = settings.capabilities
    {
        return caps
    }
    return defaultCapabilityNames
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
        case .differentPath(let configured):
            if !FileManager.default.fileExists(atPath: configured) {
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
        case .differentPath(let configured):
            if !FileManager.default.fileExists(atPath: configured) {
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
}

/// Probe login-shell PATH and compute S13's `CommandLinkOutcome` and `CommandLinkStepModel`.
func probeWizardCommandLinkSnapshot(
    appBundleURL: URL,
    wrapperPath: String?,
    home: String = NSHomeDirectory(),
    environment: [String: String] = ProcessInfo.processInfo.environment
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
        usedFallbackPath: pathProbe.usedFallbackPath
    )
    let targetDescription: String?
    switch outcome.decision {
    case .link(let reason, let dir):
        targetDescription = commandLinkFriendlyDirectory(
            dir, home: input.home, homebrewBin: reason == .linkHomebrewDirectory)
    case .replace(let dir, _):
        targetDescription = commandLinkFriendlyDirectory(
            dir, home: input.home, homebrewBin: dir == "/opt/homebrew/bin")
    case .alreadyLinked(let dir):
        targetDescription = commandLinkFriendlyDirectory(
            dir, home: input.home, homebrewBin: dir == "/opt/homebrew/bin")
    case .noSafeDirectory:
        targetDescription = "in your personal bin folder"
    case .caskManaged, .shadowed:
        targetDescription = nil
    }
    return WizardCommandLinkSnapshot(
        outcome: outcome,
        stepModel: stepModel,
        usedFallbackPath: pathProbe.usedFallbackPath,
        caskManaged: input.caskManaged,
        commandOnPath: commandLinkIsOnPath(outcome.decision),
        commandShadowed: commandLinkIsShadowed(outcome.decision),
        targetDescription: targetDescription
    )
}

/// Format a friendly, path-free result line for a `CommandLinkInstallResult` (S13 -> S12).
/// Surfaces `targetRefusal`, `linkResult` refusals, `recordResult` failures (never silent!),
/// and the `hash -r` hint when an older link was replaced.
func formatWizardCommandLinkInstallResult(
    _ result: CommandLinkInstallResult,
    decision: CommandLinkDecision,
    home: String = NSHomeDirectory()
) -> String {
    if let targetRefusal = result.targetRefusal {
        switch targetRefusal {
        case .notInstalledLocation:
            return "Move Browxai.app to Applications before installing the command line tool."
        case .signatureInvalid:
            return "Only the signed Browxai.app can install the command line tool."
        case .untrustedBundleChain:
            return "Browxai.app is in a folder other users can change, so the command was not installed."
        case .bundleIdentityMismatch, .wrapperMissingOrInvalid:
            return "This copy of Browxai.app cannot install the command line tool."
        }
    }
    guard let linkResult = result.linkResult else {
        return "The command line tool could not be installed."
    }
    switch linkResult {
    case .refused(let refusal, _):
        switch refusal {
        case .notALink, .foreignLink:
            return "Another browxai already sits in that folder, so Browxai left it alone."
        case .changedSinceDecision, .directoryChanged:
            return "The target folder changed while installing. Try again."
        case .notWritable, .otherOwner, .groupWritable, .worldWritable, .ancestorWritable, .symlinkInPath:
            return "That folder is not safe to write right now, so Browxai left it alone."
        case .relativePath, .missing, .notDirectory, .ioError:
            return "The command line tool could not be installed in that folder."
        }
    case .ok(let outcome, _):
        let whereText: String
        switch decision {
        case .link(let reason, let dir):
            whereText = commandLinkFriendlyDirectory(dir, home: home, homebrewBin: reason == .linkHomebrewDirectory)
        case .replace(let dir, _), .alreadyLinked(let dir):
            whereText = commandLinkFriendlyDirectory(dir, home: home, homebrewBin: dir == "/opt/homebrew/bin")
        case .noSafeDirectory:
            whereText = "in your personal bin folder"
        case .caskManaged, .shadowed:
            whereText = "on your PATH"
        }
        var base: String
        switch outcome {
        case .created:
            base = "Installed browxai \(whereText)."
        case .replaced:
            base = "Replaced the old browxai link \(whereText). \(commandLinkPostReplaceHint)"
        case .unchanged:
            base = "browxai is already installed \(whereText)."
        }
        if case .noSafeDirectory = decision {
            base += " Paste the export line above in Terminal to use it right away."
        }
        if result.linkSucceededButRecordFailed {
            base += " Browxai could not update its uninstall record, so automatic removal later may skip this link."
        }
        return base
    }
}
