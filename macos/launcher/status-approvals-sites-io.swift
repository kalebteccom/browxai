// Safe sealed IO controller for the Approvals and Sites panes (RFC 0023 Slice S7).
// No AppKit: reads daemon-settings.json, the login-keychain seal record, and
// daemon-effective.json off the main thread; resolves inherited environment
// values from a fresh PID-matched daemon-effective.json before falling back to
// the app process environment; enforces BROWX_CONFIG_READONLY, single-use
// digest-bound OwnerAuthProof, exact compare-before-write TOCTOU refusal, and
// v4 HMAC-sealed persistence via `writeSealedDaemonSettings`.

import Darwin
import Foundation

/// Safe reveal target for the daemon log file without ever following symlinks
/// or launching an application bundle.
enum DaemonLogRevealTarget: Equatable {
    case file(String)
    case directory(String)
    case missing
}

/// Resolve a symlink-safe Finder reveal target for the daemon log file.
/// Returns `.file` for a regular non-symlink log file inside `home`, `.directory`
/// for a real non-symlink plain directory (never a `.app` bundle) inside `home`,
/// or `.missing` otherwise.
func resolveSafeDaemonLogRevealTarget(home: String = NSHomeDirectory()) -> DaemonLogRevealTarget {
    guard let realHome = resolveRealPath(home) else { return .missing }
    let logPath = daemonLogPath(home: home)
    var st = stat()
    if lstat(logPath, &st) == 0,
        (st.st_mode & S_IFMT) == S_IFREG,
        let realLog = resolveRealPath(logPath),
        isResolvedPathContained(childPath: realLog, insideBasePath: realHome)
    {
        return .file(realLog)
    }
    let parentPath = (logPath as NSString).deletingLastPathComponent
    var pst = stat()
    if lstat(parentPath, &pst) == 0,
        (pst.st_mode & S_IFMT) == S_IFDIR,
        !parentPath.lowercased().hasSuffix(".app"),
        let realParent = resolveRealPath(parentPath),
        !realParent.lowercased().hasSuffix(".app"),
        isResolvedPathContained(childPath: realParent, insideBasePath: realHome)
    {
        return .directory(realParent)
    }
    return .missing
}

/// Outcome of persisting a confirmed Approvals or Sites settings change.
enum SettingsPaneWriteOutcome: Equatable {
    case saved(restarted: Bool, message: String)
    case refused(String)
}

/// Read all inputs needed to render the Approvals and Sites panes off the main thread.
/// Resolves inherited environment values from a fresh PID-matched
/// `daemon-effective.json` record first, falling back to `environment`
/// (`ProcessInfo.processInfo.environment`) only when no fresh record is available.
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
    let resolvedEnv = effectiveLaunchEnvironment(
        effectiveRecord: effective,
        daemonState: daemonState,
        fallbackEnvironment: environment)
    let workspacePluginsCount: Int?
    if let ws = capabilityWorkspacePath(environment: resolvedEnv, home: home),
        case .bytes(let pluginsData) = readCapabilityFile(path: ws + "/plugins.json", home: home)
    {
        workspacePluginsCount = parseWorkspacePluginsJsonCount(pluginsData)
    } else {
        workspacePluginsCount = nil
    }
    return SettingsPaneInput(
        settingsFile: settingsFile,
        keychain: kcRead,
        effectiveRecord: effective,
        environment: resolvedEnv,
        daemonState: daemonState,
        busy: busy,
        lastNotice: lastNotice,
        workspacePluginsJsonCount: workspacePluginsCount)
}

/// Persist a confirmed (and when widening to `.owner`, owner-authenticated)
/// Approvals or Sites change to `daemon-settings.json` v2 through
/// `writeSealedDaemonSettings`, then restart the daemon if running.
///
/// SECURITY:
/// - Refuses fail-closed whenever `BROWX_CONFIG_READONLY` is active in either
///   `environment` or a fresh PID-matched `daemon-effective.json`.
/// - Re-verifies `evaluateSettingsBytesGate` on BOTH `expectedBeforeBytes` and
///   `sanitizedBeforeBytes` against `proposedAfterBytes` (taking the strictest).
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
    let liveEffective = readDaemonEffectiveRecord(home: home)
    let effectiveEnv = effectiveLaunchEnvironment(
        effectiveRecord: liveEffective,
        daemonState: daemonState,
        fallbackEnvironment: environment)
    if configReadonlyFromEnvironment(environment) || configReadonlyFromEnvironment(effectiveEnv) {
        return .refused(strings.text("settings-write.readonly.refused"))
    }
    if let invalidCode = prepared.decision.invalidCode {
        return .refused(strings.text("settings-write.invalid-proposal", ["code": invalidCode]))
    }

    let rawRecheck = evaluateSettingsBytesGate(
        beforeData: prepared.expectedBeforeBytes,
        afterData: prepared.proposedAfterBytes)
    if let invalidCode = rawRecheck.invalidCode {
        return .refused(strings.text("settings-write.invalid-proposal", ["code": invalidCode]))
    }
    let sanitizedRecheck = evaluateSettingsBytesGate(
        beforeData: prepared.sanitizedBeforeBytes,
        afterData: prepared.proposedAfterBytes)
    if let invalidCode = sanitizedRecheck.invalidCode {
        return .refused(strings.text("settings-write.invalid-proposal", ["code": invalidCode]))
    }

    let requiredGate = SettingGate.strictest(
        prepared.effectiveGate,
        SettingGate.strictest(rawRecheck.gate, sanitizedRecheck.gate))
    let expectedDigest = settingsPaneChangeDigest(
        settingId: prepared.settingId,
        gate: prepared.effectiveGate,
        expectedBeforeBytes: prepared.expectedBeforeBytes,
        sanitizedBeforeBytes: prepared.sanitizedBeforeBytes,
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
    case .unreadable:
        return .refused(strings.text("settings-write.file-unusable"))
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
