// Pure model for connecting Browxai to MCP clients that keep their servers in a JSON file
// (Claude Desktop and Cursor). No AppKit, no file or process access; the file work lives in
// status-mcp-json-io.swift and calls into this file.
//
// Safety rules this file encodes:
// - One entry, `mcpServers.browxai`, set to `{ "command": <launcher>, "args": ["bridge"] }` or
//   removed. Every other key and every other server is kept. The entry reaches the app's daemon
//   through `browxai bridge`; `{ "command": <launcher> }` alone is the older form that starts
//   its own server, and is offered an update.
// - A file that is not valid JSON, whose root is not an object, or whose `mcpServers` is not an
//   object is refused and left untouched.
// - JSON is re-serialized, so key order and spacing in the file can change. The caller writes a
//   backup first and the confirmation says so.

import Foundation

enum McpJsonClient: CaseIterable, Equatable {
    case claudeDesktop
    case cursor
    case antigravity

    var title: String {
        switch self {
        case .claudeDesktop: return "Claude Desktop"
        case .cursor: return "Cursor"
        case .antigravity: return "Antigravity"
        }
    }

    /// Application bundle names looked for in /Applications and ~/Applications.
    var appBundleNames: [String] {
        switch self {
        case .claudeDesktop: return ["Claude.app"]
        case .cursor: return ["Cursor.app"]
        case .antigravity: return ["Antigravity.app"]
        }
    }

    /// Config file path relative to the home directory.
    var configRelativePath: String {
        switch self {
        case .claudeDesktop: return "Library/Application Support/Claude/claude_desktop_config.json"
        case .cursor: return ".cursor/mcp.json"
        case .antigravity: return ".gemini/config/mcp_config.json"
        }
    }

    var configFileLabel: String { "~/" + configRelativePath }

    /// Home-relative paths whose presence shows the client is installed even without an app bundle
    /// (a command line tool, or a settings folder).
    var detectionMarkers: [String] {
        switch self {
        case .claudeDesktop, .cursor: return []
        case .antigravity: return [".gemini/antigravity-cli", ".gemini/antigravity", ".local/bin/agy"]
        }
    }

    /// True for a client whose card is left out entirely when it is not detected, instead of a
    /// "Not found" card.
    var omitWhenNotDetected: Bool { self == .antigravity }

    var restartHint: String {
        switch self {
        case .claudeDesktop: return "Quit and reopen Claude Desktop to load it."
        case .cursor: return "Restart Cursor to load it."
        case .antigravity: return "Restart Antigravity to load it."
        }
    }
}

enum McpJsonEditError: Error, Equatable {
    case invalidJSON
    case rootNotObject
    case serversNotObject
    case missingLauncher
    /// An add found a `browxai` entry that runs something else.
    case entryExists
}

/// Edit the config text for one operation. `existing == nil` means the file does not exist.
/// Returns the new file contents, or `nil` when nothing needs to change (an absent file on remove,
/// or no `browxai` entry to remove).
func transformMcpJsonConfig(
    existing: Data?, operation: McpOperation, wrapperPath: String?
) -> Result<Data?, McpJsonEditError> {
    var root: [String: Any]
    if let data = existing {
        guard let parsed = try? JSONSerialization.jsonObject(with: data) else {
            return .failure(.invalidJSON)
        }
        guard let object = parsed as? [String: Any] else { return .failure(.rootNotObject) }
        root = object
    } else {
        if operation == .remove { return .success(nil) }
        root = [:]
    }
    var servers: [String: Any]
    if let raw = root["mcpServers"] {
        guard let object = raw as? [String: Any] else { return .failure(.serversNotObject) }
        servers = object
    } else {
        servers = [:]
    }
    switch operation {
    case .remove:
        guard servers[mcpServerName] != nil else { return .success(nil) }
        servers.removeValue(forKey: mcpServerName)
    case .add, .update:
        guard let wrapper = wrapperPath, !wrapper.isEmpty else { return .failure(.missingLauncher) }
        // Already exactly this entry: leave the file alone, so it is not rewritten for nothing.
        if let current = servers[mcpServerName] as? [String: Any], current.count == 2,
            current["command"] as? String == wrapper, current["args"] as? [String] == mcpBridgeArguments
        {
            return .success(nil)
        }
        // The add confirmation does not say that anything is replaced.
        if operation == .add, servers[mcpServerName] != nil { return .failure(.entryExists) }
        servers[mcpServerName] = ["command": wrapper, "args": mcpBridgeArguments] as [String: Any]
    }
    root["mcpServers"] = servers
    guard
        let out = try? JSONSerialization.data(
            withJSONObject: root, options: [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes])
    else { return .failure(.invalidJSON) }
    return .success(out + Data("\n".utf8))
}

// MARK: - Detection

enum McpJsonFileState: Equatable {
    case absent
    /// `configuredArgs` is nil when the entry has no `args` key.
    case present(configuredCommand: String?, configuredArgs: [String]? = nil)
    /// The `browxai` entry exists but is switched off (`disabled: true`).
    case disabled(configuredCommand: String?)
    case unreadable(String)
}

struct McpJsonDetection: Equatable {
    let client: McpJsonClient
    let installed: Bool
    let file: McpJsonFileState
}

enum McpJsonStatus: Equatable {
    case notInstalled
    case unreadable(String)
    case notConnected
    case connected
    /// The older entry that runs this app's wrapper with no arguments.
    case ownServer
    case differentPath(String)
    /// The entry is there but switched off, so the client does not run it.
    case disabled
}

/// Status of a GUI JSON-configured MCP client (Claude Desktop, Cursor, Antigravity).
/// GUI clients launch servers through launchd's PATH (which typically omits user bin
/// folders such as `~/.local/bin`), so bare `"browxai"` NEVER counts as `.connected`
/// even when `commandOnPath` is true: GUI configs must match `wrapperPath` strictly.
func mcpJsonStatus(
    _ detection: McpJsonDetection, wrapperPath: String?, commandOnPath: Bool = false
) -> McpJsonStatus {
    _ = commandOnPath
    switch detection.file {
    case .unreadable(let reason):
        return .unreadable(reason)
    case .absent:
        return detection.installed ? .notConnected : .notInstalled
    case .disabled:
        return .disabled
    case .present(let command, let args):
        guard let configured = command else { return .notConnected }
        switch mcpEntryForm(
            command: configured, args: args, wrapperPath: wrapperPath, allowShortCommand: false)
        {
        case .bridge: return .connected
        case .ownServer: return .ownServer
        case .other(let shown): return .differentPath(shown)
        }
    }
}

/// The config text as parsed for detection: the `browxai` command, or why it cannot be read.
func parseMcpJsonDetection(_ data: Data) -> McpJsonFileState {
    guard let parsed = try? JSONSerialization.jsonObject(with: data) else {
        return .unreadable("The file is not valid JSON.")
    }
    guard let root = parsed as? [String: Any] else {
        return .unreadable("The file does not hold a JSON object.")
    }
    if let servers = root["mcpServers"], !(servers is [String: Any]) {
        return .unreadable("mcpServers is not an object.")
    }
    let command = claudeConfiguredCommand(fromJSON: data)
    if let servers = (parsed as? [String: Any])?["mcpServers"] as? [String: Any],
        let entry = servers[mcpServerName] as? [String: Any], entry["disabled"] as? Bool == true
    {
        return .disabled(configuredCommand: command)
    }
    return .present(configuredCommand: jsonConfiguredEntry(fromJSON: data), configuredArgs: jsonConfiguredArgs(fromJSON: data))
}

// MARK: - Confirmation and result text

/// `wrapperPath` is the launcher an add or update writes, shown so the person sees what the client will run.
func mcpJsonConfirmationText(
    client: McpJsonClient, operation: McpOperation, wrapperPath: String?
) -> (title: String, body: String) {
    let title: String
    let action: String
    switch operation {
    case .add:
        title = "Connect Browxai to \(client.title)?"
        action = "add a \"\(mcpServerName)\" entry to"
    case .update:
        title = "Update the Browxai entry in \(client.title)?"
        action = "update the \"\(mcpServerName)\" entry in"
    case .remove:
        title = "Remove Browxai from \(client.title)?"
        action = "remove the \"\(mcpServerName)\" entry from"
    }
    var body =
        "Browxai will \(action) \(client.configFileLabel). A backup of the file is saved next to it first. "
        + "Other servers and settings are kept, but the file is rewritten, so key order and spacing may change."
    if operation == .update {
        body += " Any custom args or env on the existing browxai entry are replaced; the backup keeps the previous copy."
    }
    if operation != .remove, let wrapper = wrapperPath {
        let line = mcpCommandLines(binaryPath: wrapper, steps: [mcpBridgeArguments]).joined(separator: "\n")
        body += "\n\n\(client.title) will run:\n\n\(line)"
    }
    body += mcpBridgeSentence(clientTitle: client.title, operation: operation)
    return (title, body)
}

func mcpJsonEditErrorMessage(_ error: McpJsonEditError, client: McpJsonClient) -> String {
    switch error {
    case .invalidJSON:
        return "\(client.title)'s config is not valid JSON, so it was left alone. Use the manual setup below."
    case .rootNotObject:
        return "\(client.title)'s config does not hold a JSON object, so it was left alone. Use the manual setup below."
    case .serversNotObject:
        return "\(client.title)'s mcpServers is not an object, so the file was left alone. Use the manual setup below."
    case .missingLauncher:
        return "This build has no packaged launcher to connect. Use the manual setup below."
    case .entryExists:
        return "\(client.title) already has a different Browxai entry, so it was left alone. Use Update to replace it."
    }
}

func mcpJsonSuccessMessage(client: McpJsonClient, operation: McpOperation, changed: Bool, hadBackup: Bool) -> String {
    if !changed {
        return operation == .remove
            ? "\(client.title) already has no Browxai entry."
            : "\(client.title) already points at this app."
    }
    let backup = hadBackup ? " A backup is next to the file." : ""
    switch operation {
    case .add: return "Connected to \(client.title). \(client.restartHint)\(backup)"
    case .update: return "Updated \(client.title). \(client.restartHint)\(backup)"
    case .remove: return "Removed from \(client.title). \(client.restartHint)\(backup)"
    }
}

// MARK: - Backup names

let mcpJsonBackupInfix = ".browxai-bak-"
let mcpJsonBackupsKept = 3

/// `<file>.browxai-bak-YYYYMMDD-HHMMSS`, with `-N` appended for the Nth attempt after the first.
func mcpJsonBackupName(fileName: String, date: Date, attempt: Int = 0) -> String {
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = TimeZone(identifier: "UTC") ?? .current
    let c = calendar.dateComponents([.year, .month, .day, .hour, .minute, .second], from: date)
    let stamp = String(
        format: "%04d%02d%02d-%02d%02d%02d", c.year ?? 0, c.month ?? 0, c.day ?? 0, c.hour ?? 0,
        c.minute ?? 0, c.second ?? 0)
    return fileName + mcpJsonBackupInfix + stamp + (attempt > 0 ? "-\(attempt)" : "")
}

/// True only for names this app creates for `fileName`.
func isMcpJsonBackupName(_ name: String, fileName: String) -> Bool {
    let prefix = fileName + mcpJsonBackupInfix
    guard name.hasPrefix(prefix) else { return false }
    let rest = name.dropFirst(prefix.count)
    let parts = rest.split(separator: "-", omittingEmptySubsequences: false)
    guard parts.count == 2 || parts.count == 3 else { return false }
    guard parts[0].count == 8, parts[1].count == 6,
        parts[0].allSatisfy({ $0.isASCII && $0.isNumber }),
        parts[1].allSatisfy({ $0.isASCII && $0.isNumber })
    else { return false }
    if parts.count == 3 { return !parts[2].isEmpty && parts[2].allSatisfy { $0.isASCII && $0.isNumber } }
    return true
}

/// Names to delete so that at most `keep` of our backups remain. Oldest first by name.
func mcpJsonBackupsToPrune(names: [String], fileName: String, keep: Int = mcpJsonBackupsKept) -> [String] {
    let ours = names.filter { isMcpJsonBackupName($0, fileName: fileName) }.sorted()
    guard ours.count > keep else { return [] }
    return Array(ours.prefix(ours.count - keep))
}
