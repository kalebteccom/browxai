// Blocking S2 actions for the Browxai.app menu bar status item.
//
// All blocking work runs off the main thread with hard deadlines, fixed argv
// (no shell), and zero deprecated notification APIs. Results return as plain
// strings rendered directly into the menu rows.

import AppKit
import Darwin
import Foundation
import ServiceManagement

// MARK: - Daemon Start / Stop / Restart

private func waitForDaemonState(
    label: String,
    wantRunning: Bool,
    deadlineSec: TimeInterval
) -> Bool {
    let deadline = CFAbsoluteTimeGetCurrent() + deadlineSec
    while CFAbsoluteTimeGetCurrent() < deadline {
        let state = probeDaemonStatus(label: label, timeoutSec: 1.0)
        switch state {
        case .running:
            if wantRunning { return true }
        case .stopped:
            if !wantRunning { return true }
        case .unknown:
            break
        }
        usleep(200_000)
    }
    return false
}

/// The system side of Start: SMAppService status and register, launchctl print and
/// kickstart on the pinned label. Nil for any other label. Errors go to the system log
/// with their detail; the app shows the plain line from `runStartAgent`.
func systemStartAgentSeams(
    label: String, progress: @escaping (String) -> Void
) -> StartAgentSeams? {
    guard let args = launchctlStartArgs(uid: getuid(), label: label) else { return nil }
    let plistName = label + ".plist"
    return StartAgentSeams(
        readRegistration: { probeLoginItemState(plistName: plistName) },
        isRunning: {
            if case .running = probeDaemonStatus(label: label, timeoutSec: 1.0) { return true }
            return false
        },
        register: {
            if let reason = registerLoginAgentService(plistName: plistName) {
                NSLog("Browxai Start: login agent register failed: %@", reason)
                return false
            }
            return true
        },
        kickstart: {
            let res = runLaunchctl(arguments: args, timeoutSec: 3.0)
            if res.timedOut { return .timedOut }
            if res.exitCode != 0 {
                let detail = res.stderr.trimmingCharacters(in: .whitespacesAndNewlines)
                NSLog("Browxai Start: launchctl kickstart exited %d: %@", res.exitCode, detail)
                return .failed
            }
            return .ok
        },
        waitUntilRunning: { waitForDaemonState(label: label, wantRunning: true, deadlineSec: 3.0) },
        progress: progress)
}

/// Start the background service. Registers the login agent first when nothing has
/// (a fresh install), the same call the Start at login switch makes, so Start at login
/// reads on afterwards. See status-start-agent-model.swift for each plan.
func performDaemonStart(
    label: String = pinnedAgentLabel, progress: @escaping (String) -> Void = { _ in }
) -> ActionFeedback {
    guard let seams = systemStartAgentSeams(label: label, progress: progress) else {
        return ActionFeedback(message: "Start refused (unexpected agent label). Reinstall Browxai or check Settings > Advanced.")
    }
    return runStartAgent(seams)
}

/// How long Stop and Restart wait for the daemon to exit. The same as ExitTimeOut in
/// macos/launchagent.plist.in, after which launchd kills it. A stop with no wedged
/// session ends the wait much sooner.
private let daemonStopWaitSec: TimeInterval = 40.0

func performDaemonStop(label: String = pinnedAgentLabel) -> String {
    guard let args = launchctlStopArgs(uid: getuid(), label: label) else {
        return "Stop refused (unexpected agent label). Reinstall Browxai or check Settings > Advanced."
    }
    let res = runLaunchctl(arguments: args, timeoutSec: 3.0)
    if res.timedOut { return "Stop service timed out" }
    if res.exitCode != 0 {
        let detail = res.stderr.trimmingCharacters(in: .whitespacesAndNewlines)
        return detail.isEmpty
            ? "Stop failed (launchctl exit \(res.exitCode))"
            : "Stop failed (\(detail))"
    }
    return waitForDaemonState(label: label, wantRunning: false, deadlineSec: daemonStopWaitSec)
        ? "Service stopped"
        : "Stop requested (service still exiting)"
}

func performDaemonRestart(label: String = pinnedAgentLabel) -> String {
    guard let stopArgs = launchctlStopArgs(uid: getuid(), label: label),
        let startArgs = launchctlStartArgs(uid: getuid(), label: label)
    else {
        return "Restart refused (unexpected agent label). Reinstall Browxai or check Settings > Advanced."
    }
    let stopRes = runLaunchctl(arguments: stopArgs, timeoutSec: 3.0)
    if stopRes.timedOut { return "Restart failed (stop timed out)" }
    if stopRes.exitCode != 0 {
        let detail = stopRes.stderr.trimmingCharacters(in: .whitespacesAndNewlines)
        return detail.isEmpty
            ? "Restart failed on stop (exit \(stopRes.exitCode))"
            : "Restart failed on stop (\(detail))"
    }
    guard waitForDaemonState(label: label, wantRunning: false, deadlineSec: daemonStopWaitSec) else {
        return "Restart aborted (service did not stop within \(Int(daemonStopWaitSec))s)"
    }
    let startRes = runLaunchctl(arguments: startArgs, timeoutSec: 3.0)
    if startRes.timedOut { return "Restart failed (start timed out)" }
    if startRes.exitCode != 0 {
        let detail = startRes.stderr.trimmingCharacters(in: .whitespacesAndNewlines)
        return detail.isEmpty
            ? "Restart failed on start (exit \(startRes.exitCode))"
            : "Restart failed on start (\(detail))"
    }
    return waitForDaemonState(label: label, wantRunning: true, deadlineSec: 3.0)
        ? "Service restarted"
        : "Service restart requested"
}

// MARK: - Start at login (macOS 13+)

/// The one SMAppService register call for the login agent. The Start at login switch
/// and Start both use it. Nil on success, the error text otherwise.
func registerLoginAgentService(plistName: String) -> String? {
    guard plistName == pinnedAgentPlistName else { return "unexpected plist" }
    guard #available(macOS 13.0, *) else { return "it needs macOS 13 or later" }
    do {
        try SMAppService.agent(plistName: plistName).register()
    } catch {
        return error.localizedDescription
    }
    return nil
}

func performLoginItemRegister(plistName: String = pinnedAgentPlistName) -> String {
    if let reason = registerLoginAgentService(plistName: plistName) {
        return "Could not turn on \(startAtLoginLabel): \(reason)"
    }
    switch probeLoginItemState(plistName: plistName) {
    case .enabled: return "\(startAtLoginLabel) is on"
    case .requiresApproval: return startAgentApprovalLine
    case let state: return "\(startAtLoginLabel): \(startAtLoginStatusText(state))"
    }
}

func performLoginItemUnregister(plistName: String = pinnedAgentPlistName) -> String {
    let failed = "Could not turn off \(startAtLoginLabel): "
    guard plistName == pinnedAgentPlistName else { return failed + "unexpected plist" }
    guard #available(macOS 13.0, *) else { return failed + "it needs macOS 13 or later" }
    do {
        try SMAppService.agent(plistName: plistName).unregister()
    } catch {
        return failed + error.localizedDescription
    }
    return "\(startAtLoginLabel) is off"
}

func openLoginItemsSettingsOnMain() {
    if #available(macOS 13.0, *) {
        SMAppService.openSystemSettingsLoginItems()
    }
}

// MARK: - Start Desktop Helper (strictly inside realpath-resolved app bundle)

/// Holds the LaunchServices completion error, written on a LaunchServices queue and read by the poll loop.
final class LaunchResultBox {
    private let lock = NSLock()
    private var stored: Error?
    var error: Error? {
        lock.lock()
        defer { lock.unlock() }
        return stored
    }
    func set(_ err: Error?) {
        lock.lock()
        stored = err
        lock.unlock()
    }
}

/// Launch the nested `Browxai Desktop Helper.app` strictly inside `appBundleURL`
/// (derived from the realpath-resolved `layout.contents.deletingLastPathComponent()`)
/// with `arguments = ["serve", "--managed"]`, `activates = false`, then poll
/// `desktop-helper.sock` up to `pollTimeoutSec`. Start is the operator's re-enable,
/// so it clears the Stop marker first.
func performStartDesktopHelper(
    appBundleURL: URL,
    socketPath: String,
    pollTimeoutSec: TimeInterval = 5.0
) -> String {
    let validation = validateNestedDesktopHelperBundle(appBundleURL: appBundleURL)

    let helperURL: URL
    switch validation {
    case .valid(let url):
        helperURL = url
    case .invalid(let reason):
        return "Cannot start helper: \(reason)"
    }

    if let reason = clearDesktopHelperStopMarker(at: desktopHelperStopMarkerPath(socketPath: socketPath)) {
        return "Cannot start helper: \(reason)"
    }

    let config = NSWorkspace.OpenConfiguration()
    config.arguments = ["serve", desktopHelperManagedFlag]
    config.activates = false
    config.createsNewApplicationInstance = false

    // The helper has no NSApplication run loop, so LaunchServices may never invoke the
    // completion handler even though the process started and bound the socket. The socket
    // answering `hello` is the success signal; the completion result only explains a failure.
    let launchResult = LaunchResultBox()
    NSWorkspace.shared.openApplication(at: helperURL, configuration: config) { _, err in
        launchResult.set(err)
    }

    let deadline = CFAbsoluteTimeGetCurrent() + pollTimeoutSec
    while CFAbsoluteTimeGetCurrent() < deadline {
        let probe = probeDesktopHelperHello(socketPath: socketPath, timeoutSec: 0.75)
        switch probe {
        case .reachable(let summary):
            if !summary.accessibility || !summary.screenRecording {
                return "Helper started (permissions missing)"
            }
            return "Helper started (v\(summary.helperVersion))"
        case .notRunning:
            if let err = launchResult.error {
                return "Start helper failed: \(err.localizedDescription)"
            }
            usleep(200_000)
        case .unreachable(let reason):
            return "Helper started but probe failed: \(reason)"
        }
    }
    return "Helper did not answer on socket within \(Int(pollTimeoutSec))s"
}

// MARK: - Stop Desktop Helper (operator Stop)

/// The result line of a Stop that took: the socket no longer answers.
let desktopHelperStoppedLine = "Helper stopped"

/// Write the Stop marker next to `desktop-helper.sock`, then wait up to
/// `pollTimeoutSec` for the socket to go quiet. A managed helper sees the marker
/// within a second, refuses input and exits 0, so launchd does not restart it and
/// the daemon does not start it again until Start clears the marker.
func performStopDesktopHelper(socketPath: String, pollTimeoutSec: TimeInterval = 5.0) -> String {
    if let reason = writeDesktopHelperStopMarker(at: desktopHelperStopMarkerPath(socketPath: socketPath)) {
        return "Stop helper failed: \(reason)"
    }
    let deadline = CFAbsoluteTimeGetCurrent() + pollTimeoutSec
    while CFAbsoluteTimeGetCurrent() < deadline {
        if case .notRunning = probeDesktopHelperHello(socketPath: socketPath, timeoutSec: 0.75) {
            return desktopHelperStoppedLine
        }
        usleep(200_000)
    }
    return "Stop recorded (helper still answering; it was not started with --managed)"
}

/// Stop and restart the nested desktop helper so newly granted Screen Recording takes effect.
/// If the running helper was started outside `--managed` and does not stop, clears the Stop
/// marker before returning so future daemon launches are not blocked by a stale Stop marker.
func performRestartDesktopHelper(
    appBundleURL: URL,
    socketPath: String,
    pollTimeoutSec: TimeInterval = 5.0,
    strings: AppStrings = .mainBundle
) -> String {
    let markerPath = desktopHelperStopMarkerPath(socketPath: socketPath)
    return restartDesktopHelperWithSeams(
        stopMarkerPath: markerPath,
        writeStopMarker: { writeDesktopHelperStopMarker(at: $0) },
        clearStopMarker: { clearDesktopHelperStopMarker(at: $0) },
        waitForStop: {
            let deadline = CFAbsoluteTimeGetCurrent() + pollTimeoutSec
            while CFAbsoluteTimeGetCurrent() < deadline {
                if case .notRunning = probeDesktopHelperHello(socketPath: socketPath, timeoutSec: 0.75) {
                    return true
                }
                usleep(200_000)
            }
            return false
        },
        startHelper: {
            performStartDesktopHelper(
                appBundleURL: appBundleURL,
                socketPath: socketPath,
                pollTimeoutSec: pollTimeoutSec
            )
        },
        strings: strings
    )
}

// MARK: - Permissions request & System Settings panes

enum HelperPermissionRequestOutcome: Equatable {
    case ok(HelperPermissionsResult)
    case notRunning
    case error(String)
}

/// Send `requestPermissions` with an optional strictly allowlisted `kind` (`accessibility` or
/// `screenRecording`), returning the parsed permission flags so the wizard can update per-row state.
func requestHelperPermissionsDetailed(
    socketPath: String,
    kind: AppWizardPermissionKind? = nil,
    timeoutSec: TimeInterval = 2.0
) -> HelperPermissionRequestOutcome {
    guard let requestLine = helperRequestPermissionsLine(kind: kind?.rawValue) else {
        return .error("invalid permission kind")
    }
    let call = sendDesktopHelperRPC(
        socketPath: socketPath,
        requestLine: requestLine,
        timeoutSec: timeoutSec
    )
    switch call {
    case .notRunning:
        return .notRunning
    case .failed(let reason):
        return .error(reason)
    case .response(let data):
        switch parseHelperPermissionsResponse(data) {
        case .ok(let perms):
            return .ok(perms)
        case .error(let reason):
            return .error(reason)
        }
    }
}

func performRequestHelperPermissions(
    socketPath: String,
    kind: AppWizardPermissionKind? = nil,
    timeoutSec: TimeInterval = 2.0,
    strings: AppStrings = .mainBundle
) -> String {
    switch requestHelperPermissionsDetailed(socketPath: socketPath, kind: kind, timeoutSec: timeoutSec) {
    case .notRunning:
        return strings.text("wizard.permissions.helper-not-running")
    case .error(let reason):
        return strings.text("wizard.permissions.request-failed", ["reason": reason])
    case .ok(let perms):
        switch kind {
        case .accessibility?:
            return perms.accessibility
                ? strings.text("wizard.permissions.accessibility-allowed")
                : strings.text("wizard.permissions.accessibility-prompted")
        case .screenRecording?:
            return perms.screenRecording
                ? strings.text("wizard.permissions.screen-recording-allowed")
                : strings.text("wizard.permissions.screen-recording-prompted")
        case nil:
            if perms.accessibility && perms.screenRecording {
                return "Accessibility and Screen Recording are allowed"
            }
            return "Prompt sent (finish granting in System Settings)"
        }
    }
}

func openSystemSettingsPaneOnMain(_ urlString: String) -> Bool {
    guard let url = URL(string: urlString) else { return false }
    return NSWorkspace.shared.open(url)
}
