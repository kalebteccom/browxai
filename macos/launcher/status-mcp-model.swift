// Pure model for connecting Browxai to MCP clients from Browxai.app. No AppKit, no file or
// process access. Everything that touches the disk or runs a program lives in
// status-mcp-config.swift and status-mcp-runner.swift and calls into this file.
//
// Safety rules this file encodes:
// - One server name, `browxai`, and a fixed argv per client and operation. Nothing the user
//   or the config files contain reaches an argv.
// - Claude Code is always addressed with `--scope user`, for remove as well as add, so a
//   project or local entry of the same name is never touched.
// - Detection reads config files. It never asks a client to health-check the server.

import Foundation

let mcpServerName = "browxai"

enum McpClient: CaseIterable, Equatable {
    case claudeCode
    case codex

    var title: String {
        switch self {
        case .claudeCode: return "Claude Code"
        case .codex: return "Codex"
        }
    }

    /// File name of the client's command line tool.
    var binaryName: String {
        switch self {
        case .claudeCode: return "claude"
        case .codex: return "codex"
        }
    }

    /// The file a connect or remove changes, as shown in the confirmation alert.
    var configFileLabel: String {
        switch self {
        case .claudeCode: return "~/.claude.json"
        case .codex: return "~/.codex/config.toml"
        }
    }

    var restartHint: String {
        "Restart \(title) to load it."
    }
}

enum McpOperation: Equatable {
    case add
    case update
    case remove
}

enum McpClientStatus: Equatable {
    case notInstalled
    case notConnected
    case connected
    /// Configured, but pointing at a different command than this app's launcher.
    case differentPath(String)
}

/// What one probe found for one client. Produced by the readers, consumed by the model.
struct McpClientDetection: Equatable {
    let client: McpClient
    /// Absolute, validated path of the client's command line tool, or nil when not installed.
    let binaryPath: String?
    /// The `command` of the configured `browxai` entry, or nil when there is none.
    let configuredCommand: String?
    /// Real directory the tool was found in (first on the child's PATH), or nil.
    var binaryDirectory: String? = nil
}

func mcpClientStatus(_ detection: McpClientDetection, wrapperPath: String?) -> McpClientStatus {
    if detection.binaryPath == nil && detection.configuredCommand == nil {
        return .notInstalled
    }
    guard let configured = detection.configuredCommand else {
        return detection.binaryPath == nil ? .notInstalled : .notConnected
    }
    if let wrapper = wrapperPath, configured == wrapper {
        return .connected
    }
    return .differentPath(configured)
}

// MARK: - Argv

/// The steps one operation runs, each a full argv after the tool path. Update is remove then add.
/// Returns nil for an add or update without a launcher path.
func mcpArgvSteps(client: McpClient, operation: McpOperation, wrapperPath: String?) -> [[String]]? {
    func add(_ wrapper: String) -> [String] {
        switch client {
        case .claudeCode:
            return ["mcp", "add", "--scope", "user", mcpServerName, "--", wrapper]
        case .codex:
            return ["mcp", "add", mcpServerName, "--", wrapper]
        }
    }
    let remove: [String]
    switch client {
    case .claudeCode: remove = ["mcp", "remove", "--scope", "user", mcpServerName]
    case .codex: remove = ["mcp", "remove", mcpServerName]
    }
    switch operation {
    case .remove:
        return [remove]
    case .add:
        guard let wrapper = wrapperPath, !wrapper.isEmpty else { return nil }
        return [add(wrapper)]
    case .update:
        guard let wrapper = wrapperPath, !wrapper.isEmpty else { return nil }
        return [remove, add(wrapper)]
    }
}

/// One line per command, exactly what will run, for the confirmation alert.
func mcpCommandLines(binaryPath: String, steps: [[String]]) -> [String] {
    steps.map { step in ([binaryPath] + step).map(displayQuoted).joined(separator: " ") }
}

private func displayQuoted(_ value: String) -> String {
    let safe = value.unicodeScalars.allSatisfy {
        CharacterSet.alphanumerics.contains($0) || "/._-:=@+".unicodeScalars.contains($0)
    }
    if safe && !value.isEmpty { return value }
    return "'" + value.replacingOccurrences(of: "'", with: "'\\''") + "'"
}

func mcpConfirmationText(
    client: McpClient, operation: McpOperation, binaryPath: String, steps: [[String]]
) -> (title: String, body: String) {
    let verb: String
    switch operation {
    case .add: verb = "Connect Browxai to \(client.title)?"
    case .update: verb = "Update the Browxai entry in \(client.title)?"
    case .remove: verb = "Remove Browxai from \(client.title)?"
    }
    let lines = mcpCommandLines(binaryPath: binaryPath, steps: steps).joined(separator: "\n")
    let body =
        "Browxai will run:\n\n\(lines)\n\nThis changes \(client.configFileLabel). "
        + "Entries other than \"\(mcpServerName)\" are left alone."
    return (verb, body)
}

/// Fixed result line. Process output is never shown.
func mcpResultMessage(
    client: McpClient, operation: McpOperation, failedStep: Int?, stepCount: Int, exitCode: Int32?,
    timedOut: Bool
) -> String {
    if let failed = failedStep {
        let code = timedOut ? "timed out" : "exit code \(exitCode.map(String.init) ?? "unknown")"
        if operation == .update && failed == 1 && stepCount == 2 {
            return
                "Removed the old \(client.title) entry, but adding it again failed (\(code)). Click Connect to retry."
        }
        return "\(client.title) setup failed (\(code)). Nothing else was changed."
    }
    switch operation {
    case .add: return "Connected to \(client.title). \(client.restartHint)"
    case .update: return "Updated \(client.title). \(client.restartHint)"
    case .remove: return "Removed from \(client.title). \(client.restartHint)"
    }
}

// MARK: - Config readers (pure parts)

/// `mcpServers.browxai.command` from the Claude Code user config. Nil for anything unexpected.
func claudeConfiguredCommand(fromJSON data: Data) -> String? {
    guard let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
        let servers = root["mcpServers"] as? [String: Any],
        let entry = servers[mcpServerName] as? [String: Any],
        let command = entry["command"] as? String, !command.isEmpty
    else { return nil }
    return command
}

/// `command` of the `[mcp_servers.browxai]` table in a Codex config. A read-only line scan,
/// not a TOML parser: it handles the table header (bare or quoted key), stops at the next
/// table header, and reads a basic or literal string value.
func codexConfiguredCommand(fromTOML text: String) -> String? {
    var inTable = false
    // components(separatedBy:) splits CRLF too; split(separator: "\n") would keep "\r\n" as one character.
    for rawLine in text.components(separatedBy: .newlines) {
        let line = rawLine.trimmingCharacters(in: .whitespacesAndNewlines)
        if line.hasPrefix("[") {
            // Keep only the header itself: drop a trailing comment after the closing bracket.
            let header = line.prefix { $0 != "]" }.appending("]")
                .replacingOccurrences(of: " ", with: "").replacingOccurrences(of: "\t", with: "")
            inTable =
                header == "[mcp_servers.\(mcpServerName)]"
                || header == "[mcp_servers.\"\(mcpServerName)\"]"
                || header == "[mcp_servers.'\(mcpServerName)']"
            continue
        }
        guard inTable, line.hasPrefix("command") else { continue }
        let afterKey = line.dropFirst("command".count).trimmingCharacters(in: .whitespaces)
        guard afterKey.hasPrefix("=") else { continue }
        let value = afterKey.dropFirst().trimmingCharacters(in: .whitespaces)
        return parseTomlString(value)
    }
    return nil
}

private func parseTomlString(_ value: String) -> String? {
    guard let quote = value.first, quote == "\"" || quote == "'" else { return nil }
    var out = ""
    var escaped = false
    for ch in value.dropFirst() {
        if quote == "\"" {
            if escaped {
                switch ch {
                case "n": out.append("\n")
                case "t": out.append("\t")
                default: out.append(ch)
                }
                escaped = false
                continue
            }
            if ch == "\\" { escaped = true; continue }
        }
        if ch == quote { return out.isEmpty ? nil : out }
        out.append(ch)
    }
    return nil
}

// MARK: - Locating a client tool (pure parts)

/// Numeric semver comparison for names like `v26.5.0`, so v26.5.0 sorts above v9.0.0.
func nodeVersionPrecedes(_ a: String, _ b: String) -> Bool {
    func parts(_ s: String) -> [Int] {
        s.trimmingCharacters(in: CharacterSet(charactersIn: "vV"))
            .split(separator: ".").map { Int($0) ?? 0 }
    }
    let pa = parts(a)
    let pb = parts(b)
    for i in 0..<max(pa.count, pb.count) {
        let x = i < pa.count ? pa[i] : 0
        let y = i < pb.count ? pb[i] : 0
        if x != y { return x < y }
    }
    return false
}

/// Directories searched for a client tool, in order. `nodeVersionDirs` are the names found under
/// `~/.nvm/versions/node`; the newest comes first.
func clientBinaryDirectories(home: String, nodeVersionDirs: [String]) -> [String] {
    let nvm = nodeVersionDirs
        .filter { $0.hasPrefix("v") && !$0.contains("/") && !$0.contains("..") }
        .sorted { nodeVersionPrecedes($1, $0) }
        .map { "\(home)/.nvm/versions/node/\($0)/bin" }
    return [
        "\(home)/.local/bin",
        "\(home)/.claude/local",
        "\(home)/.bun/bin",
        "\(home)/.volta/bin",
        "\(home)/.npm-global/bin",
        "/opt/homebrew/bin",
        "/usr/local/bin",
    ] + nvm
}

/// Environment for a client tool child process. Nothing from this process leaks through.
/// `binaryDirectory` comes first on PATH so a script with an `env node` shebang finds the node
/// that sits next to it (the nvm layout).
func mcpChildEnvironment(home: String, user: String, binaryDirectory: String) -> [String: String] {
    [
        "HOME": home,
        "USER": user,
        "LOGNAME": user,
        "LANG": "en_US.UTF-8",
        "PATH": "\(binaryDirectory):/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin",
    ]
}
