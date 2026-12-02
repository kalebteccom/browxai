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

func performDaemonStart(label: String) -> String {
    let res = runLaunchctl(arguments: launchctlStartArgs(uid: getuid(), label: label), timeoutSec: 3.0)
    if res.timedOut { return "Start daemon timed out" }
    if res.exitCode != 0 {
        let detail = res.stderr.trimmingCharacters(in: .whitespacesAndNewlines)
        return detail.isEmpty
            ? "Start failed (launchctl exit \(res.exitCode))"
            : "Start failed (\(detail))"
    }
    return waitForDaemonState(label: label, wantRunning: true, deadlineSec: 3.0)
        ? "Daemon started"
        : "Start requested (waiting for daemon)"
}

func performDaemonStop(label: String) -> String {
    let res = runLaunchctl(arguments: launchctlStopArgs(uid: getuid(), label: label), timeoutSec: 3.0)
    if res.timedOut { return "Stop daemon timed out" }
    if res.exitCode != 0 {
        let detail = res.stderr.trimmingCharacters(in: .whitespacesAndNewlines)
        return detail.isEmpty
            ? "Stop failed (launchctl exit \(res.exitCode))"
            : "Stop failed (\(detail))"
    }
    return waitForDaemonState(label: label, wantRunning: false, deadlineSec: 5.0)
        ? "Daemon stopped"
        : "Stop requested (daemon still exiting)"
}

func performDaemonRestart(label: String) -> String {
    let stopRes = runLaunchctl(
        arguments: launchctlStopArgs(uid: getuid(), label: label), timeoutSec: 3.0)
    if stopRes.timedOut { return "Restart failed (stop timed out)" }
    if stopRes.exitCode != 0 {
        let detail = stopRes.stderr.trimmingCharacters(in: .whitespacesAndNewlines)
        return detail.isEmpty
            ? "Restart failed on stop (exit \(stopRes.exitCode))"
            : "Restart failed on stop (\(detail))"
    }
    guard waitForDaemonState(label: label, wantRunning: false, deadlineSec: 5.0) else {
        return "Restart aborted (daemon did not stop within 5s)"
    }
    let startRes = runLaunchctl(
        arguments: launchctlStartArgs(uid: getuid(), label: label), timeoutSec: 3.0)
    if startRes.timedOut { return "Restart failed (start timed out)" }
    if startRes.exitCode != 0 {
        let detail = startRes.stderr.trimmingCharacters(in: .whitespacesAndNewlines)
        return detail.isEmpty
            ? "Restart failed on start (exit \(startRes.exitCode))"
            : "Restart failed on start (\(detail))"
    }
    return waitForDaemonState(label: label, wantRunning: true, deadlineSec: 3.0)
        ? "Daemon restarted"
        : "Daemon restart requested"
}

// MARK: - Login Item Register / Unregister (macOS 13+)

func performLoginItemRegister(plistName: String) -> String {
    guard #available(macOS 13.0, *) else {
        return "macOS 13+ required; run 'browxai-launcher login-item register' in Terminal"
    }
    let service = SMAppService.agent(plistName: plistName)
    do {
        try service.register()
    } catch {
        return "Login item register failed: \(error.localizedDescription)"
    }
    return "Login item: \(probeLoginItemState(plistName: plistName).summary)"
}

func performLoginItemUnregister(plistName: String) -> String {
    guard #available(macOS 13.0, *) else {
        return "macOS 13+ required; unload via launchctl bootout in Terminal"
    }
    let service = SMAppService.agent(plistName: plistName)
    do {
        try service.unregister()
    } catch {
        return "Login item unregister failed: \(error.localizedDescription)"
    }
    return "Login item disabled"
}

func openLoginItemsSettingsOnMain() {
    if #available(macOS 13.0, *) {
        SMAppService.openSystemSettingsLoginItems()
    }
}

// MARK: - Start Desktop Helper (strictly from Bundle.main)

private func readPlistString(at path: String, key: String) -> String? {
    guard let data = FileManager.default.contents(atPath: path),
        let obj = try? PropertyListSerialization.propertyList(from: data, options: [], format: nil),
        let dict = obj as? [String: Any]
    else { return nil }
    return dict[key] as? String
}

/// Launch the nested `Browxai Desktop Helper.app` inside `Bundle.main` with
/// `arguments = ["serve"]`, `activates = false` (same as `open -g -a ... --args serve`),
/// then poll `desktop-helper.sock` up to `pollTimeoutSec`.
func performStartDesktopHelper(socketPath: String, pollTimeoutSec: TimeInterval = 5.0) -> String {
    let validation = validateNestedDesktopHelperBundle(
        appBundleURL: Bundle.main.bundleURL,
        fileExists: { path in
            var isDir: ObjCBool = false
            let exists = FileManager.default.fileExists(atPath: path, isDirectory: &isDir)
            return (exists, isDir.boolValue)
        },
        readBundleID: { plistPath in
            readPlistString(at: plistPath, key: "CFBundleIdentifier")
        }
    )

    let helperURL: URL
    switch validation {
    case .valid(let url):
        helperURL = url
    case .invalid(let reason):
        return "Cannot start helper: \(reason)"
    }

    let config = NSWorkspace.OpenConfiguration()
    config.arguments = ["serve"]
    config.activates = false
    config.createsNewApplicationInstance = false

    let launchSem = DispatchSemaphore(value: 0)
    var launchError: Error?
    NSWorkspace.shared.openApplication(at: helperURL, configuration: config) { _, err in
        launchError = err
        launchSem.signal()
    }

    if launchSem.wait(timeout: .now() + 5.0) == .timedOut {
        return "Start helper timed out waiting for LaunchServices"
    }
    if let err = launchError {
        return "Start helper failed: \(err.localizedDescription)"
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
            usleep(200_000)
        case .unreachable(let reason):
            return "Helper started but probe failed: \(reason)"
        }
    }
    return "Helper did not answer on socket within \(Int(pollTimeoutSec))s"
}

// MARK: - Permissions request & System Settings panes

func performRequestHelperPermissions(socketPath: String, timeoutSec: TimeInterval = 2.0) -> String {
    let call = sendDesktopHelperRPC(
        socketPath: socketPath,
        requestLine: "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"requestPermissions\",\"params\":{}}\n",
        timeoutSec: timeoutSec
    )
    switch call {
    case .notRunning:
        return "Helper is not running (start helper first)"
    case .failed(let reason):
        return "Permission request failed: \(reason)"
    case .response(let data):
        switch parseHelperPermissionsResponse(data) {
        case .ok(let perms):
            if perms.accessibility && perms.screenRecording {
                return "Accessibility and Screen Recording granted"
            }
            return "Prompt sent (finish granting in System Settings)"
        case .error(let reason):
            return "Permission request error: \(reason)"
        }
    }
}

func openSystemSettingsPaneOnMain(_ urlString: String) {
    guard let url = URL(string: urlString) else { return }
    _ = NSWorkspace.shared.open(url)
}
