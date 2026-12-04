// File reads, the daemon probe and the writes behind the Capabilities pane.
// Blocking: call every function here off the main thread.
//
// - The two files go through `readCapabilityFile` (W1, W2), bytes included, so
//   the pane can hand the writer exactly what it showed.
// - The live set comes from `browxai call get_config` on the daemon's socket,
//   run with the bundled node and a fixed argv, no shell, a minimal environment,
//   stdout capped and a hard timeout. Anything else counts as "could not ask".
// - Writes go through the S2 writers only.

import Darwin
import Foundation

/// Read both files and the environment the pane shows. `live` comes from `probeLiveCapabilities`.
func readCapabilityPaneFiles(
    environment: [String: String], home: String = NSHomeDirectory(), live: LiveCapabilities
) -> CapabilityPaneFiles {
    let settings = readCapabilityFile(path: daemonSettingsPath(home: home), home: home)
    let workspace = capabilityWorkspacePath(environment: environment, home: home)
    let config = workspace.map { readCapabilityFile(path: $0 + "/config.json", home: home) }
    return CapabilityPaneFiles(
        settings: settings, workspace: workspace, config: config,
        inheritedCapabilities: splitCapabilityList(environment["BROWX_CAPABILITIES"]),
        inheritedDesktopApps: splitDesktopAppList(environment["BROWX_DESKTOP_APPS"]),
        configReadonly: configReadonlyFromEnvironment(environment), live: live)
}

/// The argv after the node binary for one `get_config` call on `socketPath`.
func liveCapabilitiesProbeArguments(cliPath: String, socketPath: String) -> [String] {
    [cliPath, "call", "get_config", "--socket", socketPath, "--timeout", "4000"]
}

let maxGetConfigOutputBytes = 1_000_000

private final class OutputBox {
    var data = Data()
    var overflow = false
}

/// The live capability set of the daemon. Asks only while it runs.
func probeLiveCapabilities(
    daemon: DaemonState, nodePath: String, cliPath: String, socketPath: String,
    home: String = NSHomeDirectory(), timeout: TimeInterval = 6
) -> LiveCapabilities {
    guard case .running = daemon else { return liveCapabilities(daemon: daemon, getConfigOutput: nil) }
    guard access(nodePath, X_OK) == 0, access(cliPath, R_OK) == 0 else { return .unknown }
    let process = Process()
    process.executableURL = URL(fileURLWithPath: nodePath)
    process.arguments = liveCapabilitiesProbeArguments(cliPath: cliPath, socketPath: socketPath)
    process.environment = ["HOME": home, "PATH": "/usr/bin:/bin", "BROWX_SOCKET": socketPath]
    process.currentDirectoryURL = URL(fileURLWithPath: home)
    process.standardInput = FileHandle.nullDevice
    process.standardError = FileHandle.nullDevice
    let pipe = Pipe()
    process.standardOutput = pipe
    let done = DispatchSemaphore(value: 0)
    process.terminationHandler = { _ in done.signal() }
    do {
        try process.run()
    } catch {
        return .unknown
    }
    let box = OutputBox()
    let readDone = DispatchSemaphore(value: 0)
    let handle = pipe.fileHandleForReading
    DispatchQueue.global(qos: .utility).async {
        while true {
            let chunk = handle.availableData
            if chunk.isEmpty { break }
            if box.data.count + chunk.count > maxGetConfigOutputBytes {
                box.overflow = true
            } else if !box.overflow {
                box.data.append(chunk)
            }
        }
        // Release the pipe's descriptor now, not when the Pipe is deallocated.
        try? handle.close()
        readDone.signal()
    }
    if done.wait(timeout: .now() + timeout) == .timedOut {
        process.terminate()
        if done.wait(timeout: .now() + 2) == .timedOut {
            kill(process.processIdentifier, SIGKILL)
            _ = done.wait(timeout: .now() + 2)
        }
        return .unknown
    }
    guard readDone.wait(timeout: .now() + 2) == .success, !box.overflow else { return .unknown }
    return liveCapabilities(daemon: daemon, getConfigOutput: box.data)
}

/// The live set right after a restart: asks again, one second apart, while a
/// running daemon does not answer yet (`shouldRetryLiveProbe`).
func probeLiveCapabilitiesAfterRestart(
    daemon: DaemonState, nodePath: String, cliPath: String, socketPath: String,
    home: String = NSHomeDirectory()
) -> LiveCapabilities {
    var attempt = 0
    while true {
        let live = probeLiveCapabilities(
            daemon: daemon, nodePath: nodePath, cliPath: cliPath, socketPath: socketPath, home: home)
        guard shouldRetryLiveProbe(live, attempt: attempt) else { return live }
        attempt += 1
        Thread.sleep(forTimeInterval: 1)
    }
}

/// Run the write a confirmed change prepared.
func performCapabilityPaneWrite(
    _ write: CapabilityPaneWrite, home: String = NSHomeDirectory(), now: Date = Date()
) -> SettingsWriteResult {
    switch write {
    case .settingsFile(let settings, let expected):
        return writeDaemonSettings(settings, expected: expected, home: home, now: now)
    case .removeSavedList(let workspace, let ceiling, let configReadonly, let expected):
        return repairSavedCapabilities(
            workspace: workspace, ceiling: ceiling, mode: .removeList, configReadonly: configReadonly,
            expected: expected, home: home, now: now)
    }
}
