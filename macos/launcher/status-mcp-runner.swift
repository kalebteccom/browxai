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
        home: home, user: user, binaryDirectory: binaryDirectory)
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
            kill(process.processIdentifier, SIGKILL)
            _ = done.wait(timeout: .now() + 2)
        }
        return McpRunResult(exitCode: nil, timedOut: true)
    }
    return McpRunResult(exitCode: process.terminationStatus, timedOut: false)
}

/// Run one operation for one client and return the fixed result line. The tool path and the
/// launcher path are validated again here, so a caller cannot pass anything unchecked.
func performMcpOperation(
    client: McpClient, operation: McpOperation, appContents: URL,
    home: String = NSHomeDirectory(), user: String = NSUserName()
) -> String {
    guard let tool = findClientBinary(client, home: home) else {
        return "\(client.title) was not found on this Mac. Use the manual setup below."
    }
    let wrapper = resolvedPackagedWrapper(appContents: appContents)
    guard let steps = mcpArgvSteps(client: client, operation: operation, wrapperPath: wrapper) else {
        return "This build has no packaged launcher to connect. Use the manual setup below."
    }
    for (index, step) in steps.enumerated() {
        let result = runClientTool(
            binaryPath: tool.path, binaryDirectory: tool.directory, arguments: step, home: home,
            user: user)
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
