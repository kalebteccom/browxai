// Pure status-item logic for Browxai.app: launch-mode dispatch, launchctl print
// parser, desktop helper `hello` response parser, and menu row model.
//
// Foundation only (no AppKit, no processes, no sockets) so this file compiles
// standalone with status-model-check.swift for local verification.

import Foundation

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

// MARK: - Desktop helper `hello` response parser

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

private func extractStrictBool(_ dict: [String: Any], _ key: String) -> Bool? {
    guard let num = dict[key] as? NSNumber,
        CFGetTypeID(num) == CFBooleanGetTypeID()
    else {
        return nil
    }
    return num.boolValue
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
    if let errObj = dict["error"] as? [String: Any] {
        if let errData = errObj["data"] as? [String: Any],
            let code = errData["code"] as? String, !code.isEmpty
        {
            return .unreachable(code)
        }
        if let message = errObj["message"] as? String, !message.isEmpty {
            return .unreachable(message)
        }
        return .unreachable("helper RPC error")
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

// MARK: - Menu row model

struct StatusSnapshot: Equatable {
    let daemon: DaemonState
    let loginItemSummary: String
    let helper: HelperProbeState
    let appVersion: String
    let nodeVersion: String?
    let teamID: String?
    let daemonSocketPath: String
}

struct MenuRow: Equatable {
    enum Action: Equatable {
        case none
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
    homeDirectory: String = NSHomeDirectory()
) -> [MenuRow] {
    let daemonTitle: String
    switch snapshot.daemon {
    case .running(let pid):
        if let pid = pid {
            daemonTitle = "Daemon: Running (PID \(pid))"
        } else {
            daemonTitle = "Daemon: Running"
        }
    case .stopped:
        daemonTitle = "Daemon: Stopped"
    case .unknown(let detail):
        daemonTitle = "Daemon: Unknown (\(detail))"
    }

    let helperTitle: String
    let axTitle: String
    let srTitle: String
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
    case .notRunning:
        helperTitle = "Desktop Helper: Not running (socket not active)"
        axTitle = "Accessibility: Unknown (helper not running)"
        srTitle = "Screen Recording: Unknown (helper not running)"
    case .unreachable(let reason):
        helperTitle = "Desktop Helper: Unreachable (\(reason))"
        axTitle = "Accessibility: Unknown (helper unreachable)"
        srTitle = "Screen Recording: Unknown (helper unreachable)"
    }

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

    return [
        MenuRow(title: daemonTitle, enabled: false, action: .none, separatorBefore: false),
        MenuRow(
            title: "Login Item: \(snapshot.loginItemSummary)",
            enabled: false,
            action: .none,
            separatorBefore: false
        ),
        MenuRow(title: helperTitle, enabled: false, action: .none, separatorBefore: true),
        MenuRow(title: axTitle, enabled: false, action: .none, separatorBefore: false),
        MenuRow(title: srTitle, enabled: false, action: .none, separatorBefore: false),
        MenuRow(title: versionTitle, enabled: false, action: .none, separatorBefore: true),
        MenuRow(title: signatureTitle, enabled: false, action: .none, separatorBefore: false),
        MenuRow(
            title: "Copy Socket Path (\(displaySocket))",
            enabled: true,
            action: .copySocket,
            separatorBefore: false
        ),
        MenuRow(title: "Quit Browxai", enabled: true, action: .quit, separatorBefore: true),
    ]
}
