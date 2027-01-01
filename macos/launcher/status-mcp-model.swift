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
// - The entry runs the app's wrapper with the fixed argument `bridge`, so the client reaches
//   the app's daemon through `browxai bridge` (src/cli/bridge.ts) and the daemon's ceiling
//   applies. An entry that runs the wrapper with no arguments is the older form: it starts a
//   separate stdio server per client, and the pane offers to update it.

import Foundation

let mcpServerName = "browxai"

/// Shown in place of the command for a `browxai` entry that has none, such as one with a `url`,
/// so the entry reads as somebody else's and is never offered as a first connect.
let mcpEntryWithoutCommand = "an entry with no command"

/// Searched after the system directories when a client tool runs, if nobody else can write there.
let mcpExtraToolDirectories = ["/opt/homebrew/bin", "/usr/local/bin"]

/// The arguments after the wrapper in every entry this app writes, the same entry
/// `browxai init` writes when it runs from the app (`bridgeEntry` in src/cli/init.ts).
let mcpBridgeArguments = ["bridge"]

/// What a configured `browxai` entry runs, as far as this app is concerned.
enum McpEntryForm: Equatable {
    /// This app's wrapper with `bridge`: the client uses the daemon.
    case bridge
    /// This app's wrapper with no arguments: an entry from before the bridge, which
    /// starts its own stdio server.
    case ownServer
    /// Anything else, shown as the command and its arguments.
    case other(String)
}

/// Classify a configured entry. `args` is nil when the entry has no `args` key.
/// `allowShortCommand` MUST be true ONLY for terminal-registered CLI clients
/// (Claude Code, Codex CLI) when `command.onPath` is true. GUI clients resolve
/// commands through launchd's PATH (which typically omits `~/.local/bin`), so
/// GUI configs MUST pass `allowShortCommand: false` and match `wrapperPath`
/// strictly.
func mcpEntryForm(
    command: String, args: [String]?, wrapperPath: String?, allowShortCommand: Bool = false
) -> McpEntryForm {
    let list = args ?? []
    let matchesInstall = (wrapperPath != nil && command == wrapperPath)
        || (allowShortCommand && command == mcpServerName)
    if matchesInstall {
        if list == mcpBridgeArguments { return .bridge }
        if list.isEmpty { return .ownServer }
    }
    return .other(([command] + list).joined(separator: " "))
}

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
    /// This app's wrapper with `bridge`.
    case connected
    /// This app's wrapper with no arguments: the older entry that starts its own server.
    case ownServer
    /// Configured, but running something else: another launcher, or other arguments.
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
    /// The `args` of the configured entry, nil when it has none.
    var configuredArgs: [String]? = nil
}

/// Status of a terminal-registered CLI client (`McpClient`: Claude Code or Codex).
/// Because these clients run in the user's terminal shell, bare `"browxai"` counts
/// as connected when `commandOnPath` is true.
func mcpClientStatus(
    _ detection: McpClientDetection, wrapperPath: String?, commandOnPath: Bool = false
) -> McpClientStatus {
    if detection.binaryPath == nil && detection.configuredCommand == nil {
        return .notInstalled
    }
    guard let configured = detection.configuredCommand else {
        return detection.binaryPath == nil ? .notInstalled : .notConnected
    }
    switch mcpEntryForm(
        command: configured, args: detection.configuredArgs, wrapperPath: wrapperPath,
        allowShortCommand: commandOnPath)
    {
    case .bridge: return .connected
    case .ownServer: return .ownServer
    case .other(let shown): return .differentPath(shown)
    }
}

// MARK: - Argv

/// The steps one operation runs, each a full argv after the tool path. Update is remove then add.
/// Returns nil for an add or update without a launcher path.
func mcpArgvSteps(client: McpClient, operation: McpOperation, wrapperPath: String?) -> [[String]]? {
    func add(_ wrapper: String) -> [String] {
        switch client {
        case .claudeCode:
            return ["mcp", "add", "--scope", "user", mcpServerName, "--", wrapper] + mcpBridgeArguments
        case .codex:
            return ["mcp", "add", mcpServerName, "--", wrapper] + mcpBridgeArguments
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
        // The Codex config is scanned, not parsed, so an entry in a form the scan misses can exist.
        + (client == .codex && operation == .add ? " If Codex already has a \"\(mcpServerName)\" entry, it may be replaced." : "")
        + mcpBridgeSentence(clientTitle: client.title, operation: operation)
    return (verb, body)
}

/// What a bridge entry means, for the add and update confirmations. Empty for a remove.
func mcpBridgeSentence(clientTitle: String, operation: McpOperation) -> String {
    switch operation {
    case .remove:
        return ""
    case .add:
        return "\n\nThe entry runs browxai bridge, so \(clientTitle) uses the Browxai service and the capabilities and desktop apps set in the Capabilities pane."
    case .update:
        return "\n\nThe new entry runs browxai bridge, so \(clientTitle) uses the Browxai service and the capabilities and desktop apps set in the Capabilities pane. "
            + "The old entry is replaced. If it ran browxai with no arguments, it started its own server, which ignores that pane. "
            + "Restart \(clientTitle) after the update so it reconnects. Sessions the old entry opened end."
    }
}

/// Fixed result line. Process output is never shown.
func mcpResultMessage(
    client: McpClient, operation: McpOperation, failedStep: Int?, stepCount: Int, exitCode: Int32?,
    timedOut: Bool
) -> String {
    if let failed = failedStep {
        let code = timedOut ? "timed out" : "exit code \(exitCode.map(String.init) ?? "unknown")"
        if operation == .update && failed == 1 && stepCount == 2 {
            if timedOut {
                return "Removed the old \(client.title) entry, but adding the new one timed out. It may still have been added, so check its status here before you try again."
            }
            return
                "Removed the old \(client.title) entry, but adding it again failed (\(code)). Click Connect to retry."
        }
        if timedOut {
            return "\(client.title) setup timed out. The change may still have been made, so check its status here before you try again."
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

/// The command of the `browxai` entry in a JSON config, or `mcpEntryWithoutCommand` when the entry
/// has none. Nil only when there is no entry.
func jsonConfiguredEntry(fromJSON data: Data) -> String? {
    if let command = claudeConfiguredCommand(fromJSON: data) { return command }
    guard let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
        let servers = root["mcpServers"] as? [String: Any], servers[mcpServerName] != nil
    else { return nil }
    return mcpEntryWithoutCommand
}

/// `mcpServers.browxai.args` from a JSON config. Nil when the entry or the key is absent. A
/// value that is not a list of strings comes back as one element holding a description, so it
/// never reads as "no arguments".
func jsonConfiguredArgs(fromJSON data: Data) -> [String]? {
    guard let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
        let servers = root["mcpServers"] as? [String: Any],
        let entry = servers[mcpServerName] as? [String: Any],
        let raw = entry["args"]
    else { return nil }
    guard let list = raw as? [Any], list.allSatisfy({ $0 is String && !($0 is NSNumber) }) else {
        return ["(args that are not a list of strings)"]
    }
    return list.compactMap { $0 as? String }
}

/// True for the `[mcp_servers.browxai]` header line, with a bare or quoted key.
private func isCodexServerHeader(_ line: String) -> Bool {
    // Keep only the header itself: drop a trailing comment after the closing bracket.
    let header = line.prefix { $0 != "]" }.appending("]")
        .replacingOccurrences(of: " ", with: "").replacingOccurrences(of: "\t", with: "")
    return header == "[mcp_servers.\(mcpServerName)]"
        || header == "[mcp_servers.\"\(mcpServerName)\"]"
        || header == "[mcp_servers.'\(mcpServerName)']"
}

/// The value of `key` in the `[mcp_servers.browxai]` table of a Codex config, as raw text. A
/// read-only line scan, not a TOML parser: it handles the table header (bare or quoted key) and
/// stops at the next table header.
private func codexTableValue(_ key: String, fromTOML text: String) -> String? {
    var inTable = false
    // components(separatedBy:) splits CRLF too; split(separator: "\n") would keep "\r\n" as one character.
    for rawLine in text.components(separatedBy: .newlines) {
        let line = rawLine.trimmingCharacters(in: .whitespacesAndNewlines)
        if line.hasPrefix("[") {
            inTable = isCodexServerHeader(line)
            continue
        }
        guard inTable, line.hasPrefix(key) else { continue }
        let afterKey = line.dropFirst(key.count).trimmingCharacters(in: .whitespaces)
        guard afterKey.hasPrefix("=") else { continue }
        return afterKey.dropFirst().trimmingCharacters(in: .whitespaces)
    }
    return nil
}

/// `command` of the `[mcp_servers.browxai]` table in a Codex config: a basic or literal string.
func codexConfiguredCommand(fromTOML text: String) -> String? {
    codexTableValue("command", fromTOML: text).flatMap(parseTomlString)
}

/// The command of the `[mcp_servers.browxai]` table, or `mcpEntryWithoutCommand` when the table has
/// none that can be read. Nil only when there is no such table.
func codexConfiguredEntry(fromTOML text: String) -> String? {
    if let command = codexConfiguredCommand(fromTOML: text) { return command }
    let hasTable = text.components(separatedBy: .newlines).contains {
        let line = $0.trimmingCharacters(in: .whitespacesAndNewlines)
        return line.hasPrefix("[") && isCodexServerHeader(line)
    }
    return hasTable ? mcpEntryWithoutCommand : nil
}

/// `args` of the `[mcp_servers.browxai]` table in a Codex config. Nil when the key is absent.
/// Only a one-line array of basic or literal strings is read; anything else comes back as one
/// element holding the raw text, so it never reads as "no arguments".
func codexConfiguredArgs(fromTOML text: String) -> [String]? {
    guard let raw = codexTableValue("args", fromTOML: text) else { return nil }
    return parseTomlStringArray(raw) ?? [raw]
}

/// `["a", 'b']` on one line, with an optional trailing comma and comment. Nil for anything else.
func parseTomlStringArray(_ value: String) -> [String]? {
    var chars = Array(value)
    guard chars.first == "[" else { return nil }
    chars.removeFirst()
    var out: [String] = []
    var i = 0
    func skipSpace() { while i < chars.count, chars[i] == " " || chars[i] == "\t" { i += 1 } }
    while true {
        skipSpace()
        guard i < chars.count else { return nil }
        if chars[i] == "]" { i += 1; break }
        let quote = chars[i]
        guard quote == "\"" || quote == "'" else { return nil }
        var item = ""
        i += 1
        var closed = false
        while i < chars.count {
            let ch = chars[i]
            if quote == "\"" && ch == "\\" {
                guard i + 1 < chars.count else { return nil }
                let next = chars[i + 1]
                switch next {
                case "\"", "\\": item.append(next)
                case "n": item.append("\n")
                case "t": item.append("\t")
                default: return nil
                }
                i += 2
                continue
            }
            if ch == quote { closed = true; i += 1; break }
            item.append(ch)
            i += 1
        }
        guard closed else { return nil }
        out.append(item)
        skipSpace()
        guard i < chars.count else { return nil }
        if chars[i] == "," { i += 1; continue }
        if chars[i] == "]" { i += 1; break }
        return nil
    }
    skipSpace()
    guard i == chars.count || chars[i] == "#" else { return nil }
    return out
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
func mcpChildEnvironment(
    home: String, user: String, binaryDirectory: String,
    extraDirectories: [String] = mcpExtraToolDirectories
) -> [String: String] {
    let path = [binaryDirectory, "/usr/bin", "/bin", "/usr/sbin", "/sbin"] + extraDirectories
    return [
        "HOME": home,
        "USER": user,
        "LOGNAME": user,
        "LANG": "en_US.UTF-8",
        "PATH": path.joined(separator: ":"),
    ]
}
