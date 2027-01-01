// Runs a client's own command line tool to connect or remove the Browxai entry.
//
// Explicit-click only: the caller shows a confirmation that names the exact command first.
// Fixed argv from status-mcp-model.swift, no shell, absolute tool path from
// findClientBinary, a minimal environment, stdin, stdout and stderr on /dev/null so no output
// can be captured or shown, and a hard timeout. Blocking: call it off the main thread.

import Darwin
import Foundation

struct McpRunResult: Equatable {
    let exitCode: Int32?
    let timedOut: Bool
    var succeeded: Bool { !timedOut && exitCode == 0 }
}

/// Run `binaryPath` with `arguments` and wait; `binaryDirectory` leads the child's PATH. `terminate` then `SIGKILL` after the timeout.
func runClientTool(
    binaryPath: String, binaryDirectory: String, arguments: [String], home: String, user: String,
    timeout: TimeInterval = 15
) -> McpRunResult {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: binaryPath)
    process.arguments = arguments
    process.environment = mcpChildEnvironment(
        home: home, user: user, binaryDirectory: binaryDirectory,
        extraDirectories: trustedExtraToolDirectories())
    process.currentDirectoryURL = URL(fileURLWithPath: home)
    process.standardInput = FileHandle.nullDevice
    process.standardOutput = FileHandle.nullDevice
    process.standardError = FileHandle.nullDevice
    let done = DispatchSemaphore(value: 0)
    process.terminationHandler = { _ in done.signal() }
    do {
        try process.run()
    } catch {
        return McpRunResult(exitCode: nil, timedOut: false)
    }
    if done.wait(timeout: .now() + timeout) == .timedOut {
        process.terminate()
        if done.wait(timeout: .now() + 2) == .timedOut {
            let pid = process.processIdentifier
            if pid > 0 {
                _ = kill(pid, SIGKILL)
            }
            _ = done.wait(timeout: .now() + 2)
        }
        return McpRunResult(exitCode: nil, timedOut: true)
    }
    return McpRunResult(exitCode: process.terminationStatus, timedOut: false)
}

/// What one operation will run: the validated tool and the full argv of every step. The
/// confirmation alert is built from it, and the same value has to hold when it runs.
struct McpPlannedRun: Equatable {
    let tool: ClientTool
    let steps: [[String]]
}

enum McpPlan: Equatable {
    case ready(McpPlannedRun)
    case refused(String)
}

func mcpLauncherRefusal(_ launcher: McpLauncher) -> String? {
    switch launcher {
    case .ready: return nil
    case .notPackaged: return "This build has no packaged launcher to connect. Use the manual setup below."
    case .notInstalled: return "Move Browxai to your Applications folder and open it from there, then try again."
    case .untrustedFolder:
        return "This copy of Browxai belongs to another user or is in a folder others can change. Put your own copy in the Applications folder inside your home folder and open it from there, then try again."
    }
}

func planMcpOperation(
    client: McpClient, operation: McpOperation, appContents: URL,
    home: String = NSHomeDirectory(), installedBundles: [String]? = nil
) -> McpPlan {
    guard let tool = findClientBinary(client, home: home) else {
        return .refused("\(client.title) was not found on this Mac. Use the manual setup below.")
    }
    var wrapper: String?
    if operation != .remove {
        let launcher = mcpLauncher(appContents: appContents, home: home, installedBundles: installedBundles)
        if let why = mcpLauncherRefusal(launcher) { return .refused(why) }
        wrapper = launcher.path
    }
    guard let steps = mcpArgvSteps(client: client, operation: operation, wrapperPath: wrapper) else {
        return .refused("This build has no packaged launcher to connect. Use the manual setup below.")
    }
    return .ready(McpPlannedRun(tool: tool, steps: steps))
}

/// Run the operation the person confirmed and return the fixed result line. The tool and the
/// launcher are looked up and validated again here, and nothing runs if either one is no longer
/// what the alert named.
func performMcpOperation(
    client: McpClient, operation: McpOperation, confirmed: McpPlannedRun, appContents: URL,
    home: String = NSHomeDirectory(), user: String = NSUserName(), installedBundles: [String]? = nil
) -> String {
    switch planMcpOperation(
        client: client, operation: operation, appContents: appContents, home: home,
        installedBundles: installedBundles)
    {
    case .refused(let why):
        return why
    case .ready(let current):
        guard current == confirmed else {
            return "The command for \(client.title) changed after you confirmed it. Nothing was changed. Try again."
        }
    }
    let steps = confirmed.steps
    for (index, step) in steps.enumerated() {
        let result = runClientTool(
            binaryPath: confirmed.tool.path, binaryDirectory: confirmed.tool.directory,
            arguments: step, home: home, user: user)
        if !result.succeeded {
            return mcpResultMessage(
                client: client, operation: operation, failedStep: index, stepCount: steps.count,
                exitCode: result.exitCode, timedOut: result.timedOut)
        }
    }
    return mcpResultMessage(
        client: client, operation: operation, failedStep: nil, stepCount: steps.count, exitCode: 0,
        timedOut: false)
}
