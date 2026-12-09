// Safe sealed IO controller for the Approvals and Sites panes (RFC 0023 Slice S7).
// No AppKit: reads daemon-settings.json, the login-keychain seal record, and
// daemon-effective.json off the main thread; enforces BROWX_CONFIG_READONLY,
// single-use digest-bound OwnerAuthProof, exact compare-before-write TOCTOU
// refusal, and v4 HMAC-sealed persistence via `writeSealedDaemonSettings`.

import Foundation

/// Outcome of persisting a confirmed Approvals or Sites settings change.
enum SettingsPaneWriteOutcome: Equatable {
    case saved(restarted: Bool, message: String)
    case refused(String)
}

/// Read all inputs needed to render the Approvals and Sites panes off the main thread.
func readSettingsPaneInput(
    environment: [String: String],
    daemonState: DaemonState,
    keychain: DesktopSealKeychainStore = LoginKeychainDesktopSealStore(),
    busy: Bool = false,
    lastNotice: String? = nil,
    home: String = NSHomeDirectory()
) -> SettingsPaneInput {
    let settingsFile = readCapabilityFile(path: daemonSettingsPath(home: home), home: home)
    let kcRead = keychain.read()
    let effective = readDaemonEffectiveRecord(home: home)
    return SettingsPaneInput(
        settingsFile: settingsFile,
        keychain: kcRead,
        effectiveRecord: effective,
        environment: environment,
        daemonState: daemonState,
        busy: busy,
        lastNotice: lastNotice)
}

/// Persist a confirmed (and when widening to `.owner`, owner-authenticated)
/// Approvals or Sites change to `daemon-settings.json` v2 through
/// `writeSealedDaemonSettings`, then restart the daemon if running.
///
/// SECURITY:
/// - Refuses fail-closed whenever `BROWX_CONFIG_READONLY` is active.
/// - Re-verifies `evaluateSettingsBytesGate` on `expectedBeforeBytes -> proposedAfterBytes`.
/// - Enforces a single-use, digest-bound `OwnerAuthProof` whenever the required
///   gate is `.owner` (rejects nil, mismatched, or replayed proofs).
/// - Performs an explicit compare-before-write check against `expectedBeforeBytes`
///   immediately before writing, refusing with `"Nothing was changed."` on any TOCTOU drift.
/// - Passes only `prepared.authorizedSettingValues` to `writeSealedDaemonSettings`
///   so tampered unrelated `settings.*` entries on disk are never blessed or sealed.
func performSettingsPaneWrite(
    _ prepared: PreparedSettingsPaneWrite,
    authProof: OwnerAuthProof?,
    environment: [String: String],
    daemonState: DaemonState,
    strings: AppStrings = .mainBundle,
    keychain: DesktopSealKeychainStore = LoginKeychainDesktopSealStore(),
    home: String = NSHomeDirectory(),
    now: Date = Date(),
    generateKey: () -> Data? = generateDesktopSealKey,
    restartDaemon: () -> String
) -> SettingsPaneWriteOutcome {
    if configReadonlyFromEnvironment(environment) {
        return .refused(strings.text("settings-write.readonly.refused"))
    }
    if let invalidCode = prepared.decision.invalidCode {
        return .refused(strings.text("settings-write.invalid-proposal", ["code": invalidCode]))
    }

    let recheck = evaluateSettingsBytesGate(
        beforeData: prepared.expectedBeforeBytes,
        afterData: prepared.proposedAfterBytes)
    if let invalidCode = recheck.invalidCode {
        return .refused(strings.text("settings-write.invalid-proposal", ["code": invalidCode]))
    }

    let requiredGate = SettingGate.strictest(prepared.effectiveGate, recheck.gate)
    let expectedDigest = settingsPaneChangeDigest(
        settingId: prepared.settingId,
        gate: prepared.effectiveGate,
        expectedBeforeBytes: prepared.expectedBeforeBytes,
        proposedAfterBytes: prepared.proposedAfterBytes)
    guard expectedDigest == prepared.changeDigest else {
        return .refused(strings.text("settings-write.invalid-proposal", ["code": "digest-mismatch"]))
    }

    if requiredGate == .owner {
        guard let proof = authProof, proof.consume(expectedDigest: prepared.changeDigest) else {
            return .refused(strings.text("settings-write.auth-required"))
        }
    }

    // Compare-before-write TOCTOU guard: re-read daemon-settings.json immediately
    // before touching the keychain or writing to disk.
    let settingsPath = daemonSettingsPath(home: home)
    switch readCapabilityFile(path: settingsPath, home: home) {
    case .unreadable(let why):
        return .refused(why + " " + strings.text("settings-write.no-change"))
    case .absent:
        if prepared.expectedBeforeBytes != nil {
            return .refused(strings.text("settings-write.changed-on-disk"))
        }
    case .bytes(let currentBytes):
        if prepared.expectedBeforeBytes != currentBytes {
            return .refused(strings.text("settings-write.changed-on-disk"))
        }
    }

    let result = writeSealedDaemonSettings(
        prepared.nextSettings,
        expected: prepared.expectedBeforeBytes,
        authorizedSettings: prepared.authorizedSettingValues,
        keychain: keychain,
        home: home,
        now: now,
        generateKey: generateKey)

    switch result {
    case .refused(let message):
        return .refused(message)
    case .unchanged:
        return .saved(restarted: false, message: strings.text("settings-write.no-change"))
    case .written:
        if case .running = daemonState {
            let restartMsg = restartDaemon()
            return .saved(
                restarted: true,
                message: strings.text("settings-write.saved-restarted", ["restart": restartMsg]))
        }
        return .saved(
            restarted: false,
            message: strings.text("settings-write.saved-after-restart"))
    }
}
