// Pure status-item logic for Browxai.app: launch-mode dispatch, launchctl argv
// builders and print parser, helper bundle validation, desktop helper JSON-RPC
// response parsers, and menu row model (S1 + S2).
//
// Foundation only (no AppKit, no processes, no sockets) so this file compiles
// standalone with status-model-check.swift for local verification.

import Foundation

// MARK: - Fixed constants

let desktopHelperBundleRelativePath = "Contents/Library/LoginItems/Browxai Desktop Helper.app"
let desktopHelperExpectedBundleID = "com.kalebtec.browxai.desktop-helper"
let accessibilitySettingsURLString =
    "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"
let screenRecordingSettingsURLString =
    "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"

// MARK: - Launch-mode dispatch

enum LaunchMode: Equatable {
    /// No CLI arguments (or only LaunchServices `-psn_*` args) and stdin is not a TTY.
    case statusBarApp
    /// Explicit subcommand invocation (preserves existing CLI behavior and exit codes).
    case cliCommand(command: String, rest: [String])
    /// No arguments from an interactive terminal (prints usage and exits 2, as before).
    case usageError
}

/// Decide whether the launcher should start the menu bar UI or run a CLI command.
func decideLaunchMode(arguments: [String], stdinIsTTY: Bool) -> LaunchMode {
    if !stdinIsTTY {
        if arguments.isEmpty || arguments.allSatisfy({ $0.hasPrefix("-psn_") }) {
            return .statusBarApp
        }
    }
    guard let first = arguments.first else {
        return .usageError
    }
    return .cliCommand(command: first, rest: Array(arguments.dropFirst()))
}

// MARK: - Pure launchctl argv builders

/// Fixed launchd service target for the current user's GUI domain.
func launchctlServiceTarget(uid: UInt32, label: String) -> String {
    return "gui/\(uid)/\(label)"
}

func launchctlPrintArgs(uid: UInt32, label: String) -> [String] {
    return ["print", launchctlServiceTarget(uid: uid, label: label)]
}

/// Start an already-registered agent without re-registering or killing an active instance.
func launchctlStartArgs(uid: UInt32, label: String) -> [String] {
    return ["kickstart", launchctlServiceTarget(uid: uid, label: label)]
}

/// Stop the running daemon cleanly via SIGTERM so `browxai serve` exits 0
/// (keeping KeepAlive.SuccessfulExit=false quiet AND keeping SMAppService registered).
func launchctlStopArgs(uid: UInt32, label: String) -> [String] {
    return ["kill", "SIGTERM", launchctlServiceTarget(uid: uid, label: label)]
}

// MARK: - Pure nested helper bundle validation

enum HelperBundleValidation: Equatable {
    case valid(URL)
    case invalid(String)
}

/// Verify that the nested Desktop Helper `.app` exists inside `appBundleURL`,
/// is a directory, stays inside the app bundle path, and carries the expected
/// `CFBundleIdentifier` (`com.kalebtec.browxai.desktop-helper`).
func validateNestedDesktopHelperBundle(
    appBundleURL: URL,
    fileExists: (String) -> (exists: Bool, isDirectory: Bool),
    readBundleID: (String) -> String?
) -> HelperBundleValidation {
    let baseURL = appBundleURL.standardizedFileURL
    let basePath = baseURL.path.hasSuffix("/") ? baseURL.path : baseURL.path + "/"
    let helperURL = baseURL.appendingPathComponent(desktopHelperBundleRelativePath, isDirectory: true)
        .standardizedFileURL
    guard helperURL.path.hasPrefix(basePath) else {
        return .invalid("helper path escapes app bundle")
    }
    let check = fileExists(helperURL.path)
    guard check.exists, check.isDirectory else {
        return .invalid("desktop helper bundle missing inside app")
    }
    let plistPath = helperURL.appendingPathComponent("Contents/Info.plist").path
    guard let bundleID = readBundleID(plistPath), !bundleID.isEmpty else {
        return .invalid("desktop helper Info.plist missing CFBundleIdentifier")
    }
    guard bundleID == desktopHelperExpectedBundleID else {
        return .invalid("desktop helper bundle id mismatch (\(bundleID))")
    }
    return .valid(helperURL)
}

// MARK: - launchctl print parser

enum DaemonState: Equatable {
    case running(pid: Int32?)
    case stopped
    case unknown(String)
}

/// Conservatively parse `launchctl print gui/<uid>/<label>` output.
/// Only top-level service lines (single leading tab) are inspected so nested
/// endpoint subsections (`\t\tstate = active`) never false-positive as running.
func parseLaunchctlPrint(exitCode: Int32, stdout: String, stderr: String) -> DaemonState {
    if exitCode != 0 {
        let combined = (stdout + "\n" + stderr).lowercased()
        if combined.contains("could not find service") || combined.contains("not found") {
            return .stopped
        }
        return .unknown("launchctl exit \(exitCode)")
    }

    var topLevelState: String?
    var topLevelPID: Int32?

    for rawLine in stdout.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline) {
        let line = String(rawLine)
        // Top-level fields in `launchctl print` carry exactly one leading tab.
        guard line.hasPrefix("\t"), !line.hasPrefix("\t\t") else { continue }
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        if trimmed.hasPrefix("state = ") {
            let value = String(trimmed.dropFirst("state = ".count))
                .trimmingCharacters(in: .whitespaces)
                .lowercased()
            if topLevelState == nil { topLevelState = value }
        } else if trimmed.hasPrefix("pid = ") {
            let value = String(trimmed.dropFirst("pid = ".count))
                .trimmingCharacters(in: .whitespaces)
            if topLevelPID == nil, let parsed = Int32(value), parsed > 0 {
                topLevelPID = parsed
            }
        }
    }

    guard let state = topLevelState else {
        return .unknown("unrecognized launchctl output")
    }
    if state == "running" {
        return .running(pid: topLevelPID)
    }
    if state == "not running" || state == "waiting" || state == "exited" || state == "stopped" {
        return .stopped
    }
    return .unknown(state)
}

// MARK: - Login item state

enum LoginItemState: Equatable {
    case enabled
    case requiresApproval
    case notRegistered
    case notFound
    case unsupportedMacOS12
    case unknown(String)

    var summary: String {
        switch self {
        case .enabled:
            return "Enabled"
        case .requiresApproval:
            return "Requires Approval (System Settings)"
        case .notRegistered:
            return "Not Registered"
        case .notFound:
            return "Not Found (needs signed app)"
        case .unsupportedMacOS12:
            return "macOS 13+ required (use launchctl)"
        case .unknown(let detail):
            return "Unknown (\(detail))"
        }
    }
}

// MARK: - Desktop helper JSON-RPC response parsers

struct HelperHelloSummary: Equatable {
    let helperVersion: String
    let accessibility: Bool
    let screenRecording: Bool
    let stopped: Bool
}

enum HelperProbeState: Equatable {
    case reachable(HelperHelloSummary)
    case notRunning
    case unreachable(String)
}

struct HelperPermissionsResult: Equatable {
    let accessibility: Bool
    let screenRecording: Bool
}

enum HelperPermissionsParseResult: Equatable {
    case ok(HelperPermissionsResult)
    case error(String)
}

private func extractStrictBool(_ dict: [String: Any], _ key: String) -> Bool? {
    guard let num = dict[key] as? NSNumber,
        CFGetTypeID(num) == CFBooleanGetTypeID()
    else {
        return nil
    }
    return num.boolValue
}

private func extractRPCError(_ dict: [String: Any]) -> String? {
    guard let errObj = dict["error"] as? [String: Any] else { return nil }
    if let errData = errObj["data"] as? [String: Any],
        let code = errData["code"] as? String, !code.isEmpty
    {
        return code
    }
    if let message = errObj["message"] as? String, !message.isEmpty {
        return message
    }
    return "helper RPC error"
}

/// Parse one JSON-RPC 2.0 response line returned by the desktop helper's `hello` method.
func parseHelperHelloResponse(_ data: Data) -> HelperProbeState {
    guard !data.isEmpty else {
        return .unreachable("empty response")
    }
    guard let object = try? JSONSerialization.jsonObject(with: data, options: []),
        let dict = object as? [String: Any]
    else {
        return .unreachable("invalid JSON response")
    }
    if let err = extractRPCError(dict) {
        return .unreachable(err)
    }
    guard let result = dict["result"] as? [String: Any],
        let proto = result["protocol"] as? NSNumber,
        CFGetTypeID(proto) != CFBooleanGetTypeID(),
        proto.intValue == 1,
        let helperVersion = result["helperVersion"] as? String,
        !helperVersion.isEmpty,
        let perms = result["permissions"] as? [String: Any],
        let accessibility = extractStrictBool(perms, "accessibility"),
        let screenRecording = extractStrictBool(perms, "screenRecording")
    else {
        return .unreachable("unexpected hello payload")
    }
    let stopped: Bool
    if result["stopped"] == nil {
        stopped = false
    } else if let parsedStopped = extractStrictBool(result, "stopped") {
        stopped = parsedStopped
    } else {
        return .unreachable("unexpected hello payload")
    }
    return .reachable(
        HelperHelloSummary(
            helperVersion: helperVersion,
            accessibility: accessibility,
            screenRecording: screenRecording,
            stopped: stopped
        )
    )
}

/// Parse one JSON-RPC 2.0 response line returned by `requestPermissions`.
func parseHelperPermissionsResponse(_ data: Data) -> HelperPermissionsParseResult {
    guard !data.isEmpty else { return .error("empty response") }
    guard let object = try? JSONSerialization.jsonObject(with: data, options: []),
        let dict = object as? [String: Any]
    else {
        return .error("invalid JSON response")
    }
    if let err = extractRPCError(dict) {
        return .error(err)
    }
    guard let result = dict["result"] as? [String: Any],
        let accessibility = extractStrictBool(result, "accessibility"),
        let screenRecording = extractStrictBool(result, "screenRecording")
    else {
        return .error("unexpected permissions payload")
    }
    return .ok(
        HelperPermissionsResult(
            accessibility: accessibility,
            screenRecording: screenRecording
        )
    )
}

// MARK: - Menu row model (S1 + S2)

enum PendingAction: Equatable {
    case daemonStart
    case daemonStop
    case daemonRestart
    case loginItemRegister
    case loginItemUnregister
    case startHelper
    case requestPermissions
}

struct ActionFeedback: Equatable {
    let message: String
}

struct StatusSnapshot: Equatable {
    let daemon: DaemonState
    let loginItem: LoginItemState
    let helper: HelperProbeState
    let appVersion: String
    let nodeVersion: String?
    let teamID: String?
    let daemonSocketPath: String
}

struct MenuRow: Equatable {
    enum Action: Equatable {
        case none
        case daemonStart
        case daemonStop
        case daemonRestart
        case loginItemRegister
        case loginItemUnregister
        case openLoginItemsSettings
        case startHelper
        case requestPermissions
        case openAccessibilitySettings
        case openScreenRecordingSettings
        case copySocket
        case quit
    }

    let title: String
    let enabled: Bool
    let action: Action
    let separatorBefore: Bool
}

/// Shorten a home-directory prefix to `~/` for readable menu display while keeping
/// the full path intact for clipboard copy.
func abbreviateHomePath(_ path: String, homeDirectory: String) -> String {
    guard !homeDirectory.isEmpty else { return path }
    let prefix = homeDirectory.hasSuffix("/") ? homeDirectory : homeDirectory + "/"
    if path.hasPrefix(prefix) {
        return "~/" + String(path.dropFirst(prefix.count))
    }
    return path
}

func buildStatusMenuRows(
    _ snapshot: StatusSnapshot,
    pendingAction: PendingAction? = nil,
    feedback: ActionFeedback? = nil,
    homeDirectory: String = NSHomeDirectory()
) -> [MenuRow] {
    var rows: [MenuRow] = []
    let busy = pendingAction != nil

    // 1. Daemon status & actions
    let daemonTitle: String
    switch snapshot.daemon {
    case .running(let pid):
        daemonTitle = pid != nil ? "Daemon: Running (PID \(pid!))" : "Daemon: Running"
    case .stopped:
        daemonTitle = "Daemon: Stopped"
    case .unknown(let detail):
        daemonTitle = "Daemon: Unknown (\(detail))"
    }
    rows.append(MenuRow(title: daemonTitle, enabled: false, action: .none, separatorBefore: false))

    switch snapshot.daemon {
    case .running:
        let stopTitle = pendingAction == .daemonStop ? "Stopping Daemon..." : "Stop Daemon"
        let restartTitle =
            pendingAction == .daemonRestart ? "Restarting Daemon..." : "Restart Daemon"
        rows.append(
            MenuRow(title: stopTitle, enabled: !busy, action: .daemonStop, separatorBefore: false))
        rows.append(
            MenuRow(
                title: restartTitle, enabled: !busy, action: .daemonRestart, separatorBefore: false)
        )
    case .stopped:
        let startTitle = pendingAction == .daemonStart ? "Starting Daemon..." : "Start Daemon"
        rows.append(
            MenuRow(title: startTitle, enabled: !busy, action: .daemonStart, separatorBefore: false)
        )
    case .unknown:
        let startTitle = pendingAction == .daemonStart ? "Starting Daemon..." : "Start Daemon"
        let stopTitle = pendingAction == .daemonStop ? "Stopping Daemon..." : "Stop Daemon"
        rows.append(
            MenuRow(title: startTitle, enabled: !busy, action: .daemonStart, separatorBefore: false)
        )
        rows.append(
            MenuRow(title: stopTitle, enabled: !busy, action: .daemonStop, separatorBefore: false))
    }

    // 2. Login Item status & actions
    rows.append(
        MenuRow(
            title: "Login Item: \(snapshot.loginItem.summary)",
            enabled: false,
            action: .none,
            separatorBefore: true
        )
    )
    switch snapshot.loginItem {
    case .enabled:
        let title =
            pendingAction == .loginItemUnregister
            ? "Disabling Login Item..." : "Disable Login Item"
        rows.append(
            MenuRow(
                title: title, enabled: !busy, action: .loginItemUnregister, separatorBefore: false))
    case .notRegistered:
        let title =
            pendingAction == .loginItemRegister ? "Enabling Login Item..." : "Enable Login Item"
        rows.append(
            MenuRow(
                title: title, enabled: !busy, action: .loginItemRegister, separatorBefore: false))
    case .requiresApproval:
        rows.append(
            MenuRow(
                title: "Open Login Items Settings",
                enabled: true,
                action: .openLoginItemsSettings,
                separatorBefore: false
            )
        )
        let title =
            pendingAction == .loginItemUnregister
            ? "Disabling Login Item..." : "Disable Login Item"
        rows.append(
            MenuRow(
                title: title, enabled: !busy, action: .loginItemUnregister, separatorBefore: false))
    case .unsupportedMacOS12:
        rows.append(
            MenuRow(
                title: "Hint: run 'browxai-launcher login-item register' for launchctl setup",
                enabled: false,
                action: .none,
                separatorBefore: false
            )
        )
    case .notFound, .unknown:
        break
    }

    // 3. Desktop Helper & Permissions
    let helperTitle: String
    let axTitle: String
    let srTitle: String
    var showStartHelper = false
    var showRequestPermissions = false
    switch snapshot.helper {
    case .reachable(let summary):
        if summary.stopped {
            helperTitle = "Desktop Helper: Running (v\(summary.helperVersion), paused)"
        } else if !summary.accessibility || !summary.screenRecording {
            helperTitle = "Desktop Helper: Running (permissions missing)"
        } else {
            helperTitle = "Desktop Helper: Running (v\(summary.helperVersion))"
        }
        axTitle = "Accessibility: " + (summary.accessibility ? "Granted" : "Not granted")
        srTitle = "Screen Recording: " + (summary.screenRecording ? "Granted" : "Not granted")
        showRequestPermissions = !summary.accessibility || !summary.screenRecording
    case .notRunning:
        helperTitle = "Desktop Helper: Not running (socket not active)"
        axTitle = "Accessibility: Unknown (helper not running)"
        srTitle = "Screen Recording: Unknown (helper not running)"
        showStartHelper = true
    case .unreachable(let reason):
        helperTitle = "Desktop Helper: Unreachable (\(reason))"
        axTitle = "Accessibility: Unknown (helper unreachable)"
        srTitle = "Screen Recording: Unknown (helper unreachable)"
    }

    rows.append(MenuRow(title: helperTitle, enabled: false, action: .none, separatorBefore: true))
    if showStartHelper {
        let startHelperTitle =
            pendingAction == .startHelper ? "Starting Helper..." : "Start Helper"
        rows.append(
            MenuRow(
                title: startHelperTitle,
                enabled: !busy,
                action: .startHelper,
                separatorBefore: false
            )
        )
    }
    rows.append(MenuRow(title: axTitle, enabled: false, action: .none, separatorBefore: false))
    rows.append(MenuRow(title: srTitle, enabled: false, action: .none, separatorBefore: false))
    if showRequestPermissions {
        let reqTitle =
            pendingAction == .requestPermissions
            ? "Requesting Permissions..." : "Request Accessibility / Screen Recording"
        rows.append(
            MenuRow(
                title: reqTitle,
                enabled: !busy,
                action: .requestPermissions,
                separatorBefore: false
            )
        )
    }
    rows.append(
        MenuRow(
            title: "Open Accessibility Settings",
            enabled: true,
            action: .openAccessibilitySettings,
            separatorBefore: false
        )
    )
    rows.append(
        MenuRow(
            title: "Open Screen Recording Settings",
            enabled: true,
            action: .openScreenRecordingSettings,
            separatorBefore: false
        )
    )

    // Optional inline feedback row (replaces deprecated NSUserNotification)
    if let feedback = feedback, !feedback.message.isEmpty {
        rows.append(
            MenuRow(
                title: "Status: \(feedback.message)",
                enabled: false,
                action: .none,
                separatorBefore: true
            )
        )
    }

    // 4. Version, Signature, Socket, Quit
    let versionTitle: String
    if let nodeVer = snapshot.nodeVersion, !nodeVer.isEmpty {
        versionTitle = "Version: \(snapshot.appVersion) (Node \(nodeVer))"
    } else {
        versionTitle = "Version: \(snapshot.appVersion)"
    }
    let signatureTitle: String
    if let team = snapshot.teamID, !team.isEmpty {
        signatureTitle = "Signature: Team \(team)"
    } else {
        signatureTitle = "Signature: unsigned"
    }
    let displaySocket = abbreviateHomePath(snapshot.daemonSocketPath, homeDirectory: homeDirectory)

    rows.append(MenuRow(title: versionTitle, enabled: false, action: .none, separatorBefore: true))
    rows.append(
        MenuRow(title: signatureTitle, enabled: false, action: .none, separatorBefore: false))
    rows.append(
        MenuRow(
            title: "Copy Socket Path (\(displaySocket))",
            enabled: true,
            action: .copySocket,
            separatorBefore: false
        )
    )
    rows.append(MenuRow(title: "Quit Browxai", enabled: true, action: .quit, separatorBefore: true))

    return rows
}
