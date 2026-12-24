// Pure presentation model for the Browxai.app companion window. No AppKit.
//
// The window has a sidebar of panes. Each pane is built from the same StatusSnapshot
// the popover uses, and every control maps to an existing MenuRow.Action.

import Foundation

enum CompanionPane: Int, CaseIterable, Equatable {
    case overview
    case permissions
    case capabilities
    case approvals
    case sites
    case diagnostics
    case tools
    case mcpClients
    case settings
    case advanced

    /// The sidebar row and the window title. No pane repeats it in its content.
    var title: String {
        switch self {
        case .overview: return "Overview"
        case .permissions: return "Permissions"
        case .capabilities: return "Capabilities"
        case .approvals: return AppStrings.mainBundle.text("approvals.pane.title")
        case .sites: return AppStrings.mainBundle.text("sites.pane.title")
        case .diagnostics: return AppStrings.mainBundle.text("diagnostics.pane.title")
        case .tools: return AppStrings.mainBundle.text("tools.pane.title")
        case .mcpClients: return "MCP Clients"
        case .settings: return "Settings"
        case .advanced: return "Advanced"
        }
    }

    /// SF Symbol name for the sidebar row (macOS 11+).
    var symbolName: String {
        switch self {
        case .overview: return "gauge"
        case .permissions: return "hand.raised"
        case .capabilities: return "switch.2"
        case .approvals: return "checkmark.shield"
        case .sites: return "globe"
        case .diagnostics: return "doc.text.magnifyingglass"
        case .tools: return "wrench.and.screwdriver"
        case .mcpClients: return "link"
        case .settings: return "gearshape"
        case .advanced: return "list.bullet.rectangle"
        }
    }
}

struct CompanionDetail: Equatable {
    let label: String
    let value: String
    /// Optional copy action (the socket path).
    let action: MenuRow.Action
    let actionTitle: String?
}

struct CompanionButton: Equatable {
    let title: String
    let action: MenuRow.Action
    let enabled: Bool
}

struct CompanionOverview: Equatable {
    let popover: PopoverModel
    let details: [CompanionDetail]
    let buttons: [CompanionButton]
}

struct PermissionCard: Equatable {
    let title: String
    let blurb: String
    let state: PopoverRowState
    let stateText: String
    let buttons: [CompanionButton]
}

/// `updateHint` is `updateAvailableHint`: "Update available: 0.27.0" while a
/// newer version is offered. The Version row then names it and links to the
/// Updates section.
func buildCompanionOverview(
    _ snapshot: StatusSnapshot,
    pendingAction: PendingAction? = nil,
    feedback: ActionFeedback? = nil,
    homeDirectory: String = NSHomeDirectory(),
    updateHint: String? = nil,
    finishSetupLine: String? = nil
) -> CompanionOverview {
    let popover = buildPopoverModel(
        snapshot, pendingAction: pendingAction, feedback: feedback,
        updateHint: updateHint, finishSetupLine: finishSetupLine)
    let busy = pendingAction != nil

    let socket = abbreviateHomePath(snapshot.daemonSocketPath, homeDirectory: homeDirectory)
    let version = popover.footer.replacingOccurrences(of: "Version ", with: "")
    let details = [
        updateHint.map {
            CompanionDetail(label: "Version", value: "\(version). \($0)", action: .showUpdates, actionTitle: "Details")
        } ?? CompanionDetail(label: "Version", value: version, action: .none, actionTitle: nil),
        CompanionDetail(label: "Socket", value: socket, action: .copySocket, actionTitle: "Copy"),
    ]

    var buttons: [CompanionButton] = []
    if case .running = snapshot.daemon {
        buttons.append(
            CompanionButton(
                title: pendingAction == .daemonRestart ? "Restarting..." : "Restart service",
                action: .daemonRestart, enabled: !busy))
    }
    // The button a feedback line carries, such as Open Login Items after Start.
    if let title = popover.feedbackActionTitle {
        buttons.append(CompanionButton(title: title, action: popover.feedbackAction, enabled: true))
    }

    return CompanionOverview(popover: popover, details: details, buttons: buttons)
}

func buildPermissionCards(
    _ snapshot: StatusSnapshot,
    pendingAction: PendingAction? = nil
) -> [PermissionCard] {
    let busy = pendingAction != nil
    func card(
        title: String, blurb: String, granted: Bool?, settings: MenuRow.Action
    ) -> PermissionCard {
        switch granted {
        case .some(true):
            return PermissionCard(
                title: title, blurb: blurb, state: .ok, stateText: "Allowed",
                buttons: [CompanionButton(title: "Open Settings", action: settings, enabled: true)])
        case .some(false):
            let allow = pendingAction == .requestPermissions ? "Asking..." : "Allow"
            return PermissionCard(
                title: title, blurb: blurb, state: .warning, stateText: "Not allowed",
                buttons: [
                    CompanionButton(title: allow, action: .requestPermissions, enabled: !busy),
                    CompanionButton(title: "Open Settings", action: settings, enabled: true),
                ])
        case .none:
            return PermissionCard(
                title: title, blurb: blurb, state: .unknown,
                stateText: "Start the desktop helper to check this",
                buttons: [CompanionButton(title: "Open Settings", action: settings, enabled: true)])
        }
    }

    var accessibility: Bool?
    var screenRecording: Bool?
    if case .reachable(let summary) = snapshot.helper {
        accessibility = summary.accessibility
        screenRecording = summary.screenRecording
    }
    return [
        card(
            title: "Accessibility",
            blurb: "Lets Browxai read and control apps on this Mac.",
            granted: accessibility, settings: .openAccessibilitySettings),
        card(
            title: "Screen Recording",
            blurb: "Lets Browxai see what is on your screen.",
            granted: screenRecording, settings: .openScreenRecordingSettings),
    ]
}

// MARK: - MCP Clients pane

struct McpSnippet: Equatable {
    let title: String
    let subtitle: String
    let text: String
}

let releaseNotesURLString = "https://github.com/kalebteccom/browxai/releases"

/// JSON string literal (with quotes) for `value`, escaping quotes, backslashes and control characters.
func jsonStringLiteral(_ value: String) -> String {
    var out = "\""
    for scalar in value.unicodeScalars {
        switch scalar {
        case "\"": out += "\\\""
        case "\\": out += "\\\\"
        case "\n": out += "\\n"
        case "\r": out += "\\r"
        case "\t": out += "\\t"
        default:
            if scalar.value < 0x20 {
                out += String(format: "\\u%04x", scalar.value)
            } else {
                out.unicodeScalars.append(scalar)
            }
        }
    }
    return out + "\""
}

/// POSIX single-quote quoting: safe to paste into a shell for any path.
func shellQuote(_ value: String) -> String {
    "'" + value.replacingOccurrences(of: "'", with: "'\\''") + "'"
}

/// TOML basic string (with quotes) for `value`.
func tomlStringLiteral(_ value: String) -> String {
    var out = "\""
    for scalar in value.unicodeScalars {
        switch scalar {
        case "\"": out += "\\\""
        case "\\": out += "\\\\"
        case "\n": out += "\\n"
        case "\r": out += "\\r"
        case "\t": out += "\\t"
        default:
            if scalar.value < 0x20 {
                out += String(format: "\\u%04X", scalar.value)
            } else {
                out.unicodeScalars.append(scalar)
            }
        }
    }
    return out + "\""
}

/// Config snippets a user can paste into an MCP client. `wrapperPath` is the packaged launcher
/// inside the app bundle, or nil when it is not present. The app's snippets run `browxai bridge`,
/// the same entry the one-click connect writes, so the client uses the app's daemon. When
/// `commandOnPath` is true, terminal snippets use the short `browxai` name while GUI config
/// snippets keep the absolute packaged wrapper path (RFC 0024 sections 3 and 6.3).
func buildMcpSnippets(wrapperPath: String?, commandOnPath: Bool = false) -> [McpSnippet] {
    var snippets: [McpSnippet] = []
    if let path = wrapperPath {
        let args = mcpBridgeArguments.map(jsonStringLiteral).joined(separator: ", ")
        let tomlArgs = mcpBridgeArguments.map(tomlStringLiteral).joined(separator: ", ")
        snippets.append(
            McpSnippet(
                title: "Claude Desktop, Cursor and .mcp.json",
                subtitle: "Uses the launcher inside this app and the Browxai service, so nothing else needs installing.",
                text: """
                    {
                      "mcpServers": {
                        "browxai": { "command": \(jsonStringLiteral(path)), "args": [\(args)] }
                      }
                    }
                    """))
        snippets.append(
            McpSnippet(
                title: "Claude Code",
                subtitle: "Run this once in a terminal.",
                text: formatTerminalMcpAddSnippet(
                    prefix: "claude mcp add --scope user browxai",
                    wrapperPath: path,
                    commandOnPath: commandOnPath)))
        snippets.append(
            McpSnippet(
                title: "Codex (command)",
                subtitle: "Run this once in a terminal.",
                text: formatTerminalMcpAddSnippet(
                    prefix: "codex mcp add browxai",
                    wrapperPath: path,
                    commandOnPath: commandOnPath)))
        snippets.append(
            McpSnippet(
                title: "Codex (config file)",
                subtitle: "Add to ~/.codex/config.toml, then restart Codex.",
                text: "[mcp_servers.browxai]\ncommand = \(tomlStringLiteral(path))\nargs = [\(tomlArgs)]"))
    }
    snippets.append(
        McpSnippet(
            title: "Without the app (npx)",
            subtitle: "Needs Node on your PATH.",
            text: """
                {
                  "mcpServers": {
                    "browxai": { "command": "npx", "args": ["-y", "browxai"] }
                  }
                }
                """))
    snippets.append(
        McpSnippet(
            title: "Codex without the app (npx)",
            subtitle: "Add to ~/.codex/config.toml. Needs Node on your PATH.",
            text: "[mcp_servers.browxai]\ncommand = \"npx\"\nargs = [\"-y\", \"browxai\"]"))
    return snippets
}

// MARK: - Integrated clients (one-click connect)

func mcpConnectedDetail(_ configFileLabel: String) -> String {
    "Set up in \(configFileLabel)."
}

func mcpOwnServerDetail(_ clientTitle: String) -> String {
    "This entry is from an older version of Browxai. It starts a separate Browxai server for \(clientTitle), "
        + "which ignores the Capabilities pane. Update it to use the Browxai service, then restart \(clientTitle)."
}

/// The line under the MCP Clients cards.
let mcpClientsFooter =
    "Connected tools share the Browxai service, so the switches in Capabilities apply to them. "
    + "Restarting the service ends their open sessions, and they connect again when it is back."

struct McpClientButton: Equatable {
    let title: String
    let action: MenuRow.Action
    let enabled: Bool
}

struct McpClientCard: Equatable {
    /// Stable id: "cli-claude-code", "cli-codex", "json-claude-desktop", "json-cursor".
    let id: String
    let title: String
    let state: PopoverRowState
    let headline: String
    let detail: String
    let buttons: [McpClientButton]
}

func buildMcpClientCards(
    detections: [McpClientDetection], wrapperPath: String?, pendingAction: PendingAction?
) -> [McpClientCard] {
    let busy = pendingAction != nil
    return McpClient.allCases.map { client in
        let detection =
            detections.first { $0.client == client }
            ?? McpClientDetection(client: client, binaryPath: nil, configuredCommand: nil)
        let canWrite = detection.binaryPath != nil
        let canAdd = canWrite && wrapperPath != nil && !busy
        func button(_ title: String, _ op: McpOperation, enabled: Bool) -> McpClientButton {
            McpClientButton(title: title, action: .mcpOperation(client, op), enabled: enabled)
        }
        func running(_ op: McpOperation) -> Bool { pendingAction == .mcpOperation(client, op) }
        switch mcpClientStatus(detection, wrapperPath: wrapperPath) {
        case .notInstalled:
            return McpClientCard(
                id: "cli-" + client.binaryName, title: client.title, state: .off, headline: "Not found",
                detail: "Use the manual setup below.",
                buttons: [])
        case .notConnected:
            let detail =
                wrapperPath == nil
                ? "This build has no packaged launcher. Use the manual setup below."
                : "Adds Browxai to \(client.configFileLabel)."
            return McpClientCard(
                id: "cli-" + client.binaryName, title: client.title, state: .unknown, headline: "Not connected", detail: detail,
                buttons: [button(running(.add) ? "Connecting..." : "Connect", .add, enabled: canAdd)])
        case .connected:
            return McpClientCard(
                id: "cli-" + client.binaryName, title: client.title, state: .ok, headline: "Connected",
                detail: mcpConnectedDetail(client.configFileLabel),
                buttons: [button(running(.remove) ? "Removing..." : "Remove", .remove, enabled: canWrite && !busy)])
        case .ownServer:
            return McpClientCard(
                id: "cli-" + client.binaryName, title: client.title, state: .warning, headline: "Runs its own server",
                detail: mcpOwnServerDetail(client.title),
                buttons: [
                    button(running(.update) ? "Updating..." : "Update", .update, enabled: canAdd),
                    button(running(.remove) ? "Removing..." : "Remove", .remove, enabled: canWrite && !busy),
                ])
        case .differentPath(let path):
            return McpClientCard(
                id: "cli-" + client.binaryName, title: client.title, state: .warning, headline: "Connected to a different launcher",
                detail: "Currently points at \(path).",
                buttons: [
                    button(running(.update) ? "Updating..." : "Update", .update, enabled: canAdd),
                    button(running(.remove) ? "Removing..." : "Remove", .remove, enabled: canWrite && !busy),
                ])
        }
    }
}

/// Cards for the clients that keep their servers in a JSON file (Claude Desktop, Cursor).
func buildMcpJsonClientCards(
    detections: [McpJsonDetection], wrapperPath: String?, pendingAction: PendingAction?
) -> [McpClientCard] {
    let busy = pendingAction != nil
    return McpJsonClient.allCases.compactMap { client -> McpClientCard? in
        let detection =
            detections.first { $0.client == client }
            ?? McpJsonDetection(client: client, installed: false, file: .absent)
        let id: String
        switch client {
        case .claudeDesktop: id = "json-claude-desktop"
        case .cursor: id = "json-cursor"
        case .antigravity: id = "json-antigravity"
        }
        let canAdd = wrapperPath != nil && !busy
        func button(_ title: String, _ op: McpOperation, enabled: Bool) -> McpClientButton {
            McpClientButton(title: title, action: .mcpJsonOperation(client, op), enabled: enabled)
        }
        func running(_ op: McpOperation) -> Bool { pendingAction == .mcpJsonOperation(client, op) }
        switch mcpJsonStatus(detection, wrapperPath: wrapperPath) {
        case .notInstalled:
            // A client that is only offered when it is detected gets no "Not found" card at all.
            if client.omitWhenNotDetected { return nil }
            return McpClientCard(
                id: id, title: client.title, state: .off, headline: "Not found",
                detail: "Use the manual setup below.", buttons: [])
        case .disabled:
            return McpClientCard(
                id: id, title: client.title, state: .warning, headline: "Switched off",
                detail: "The browxai entry in \(client.configFileLabel) is disabled, so \(client.title) does not run it.",
                buttons: [
                    button(running(.update) ? "Enabling..." : "Enable", .update, enabled: canAdd),
                    button(running(.remove) ? "Removing..." : "Remove", .remove, enabled: !busy),
                ])
        case .unreadable(let reason):
            return McpClientCard(
                id: id, title: client.title, state: .warning, headline: "Config can't be changed",
                detail: "\(reason) Use the manual setup below.", buttons: [])
        case .notConnected:
            let detail =
                wrapperPath == nil
                ? "This build has no packaged launcher. Use the manual setup below."
                : "Adds Browxai to \(client.configFileLabel). A backup is saved first."
            return McpClientCard(
                id: id, title: client.title, state: .unknown, headline: "Not connected", detail: detail,
                buttons: [button(running(.add) ? "Connecting..." : "Connect", .add, enabled: canAdd)])
        case .connected:
            return McpClientCard(
                id: id, title: client.title, state: .ok, headline: "Connected",
                detail: mcpConnectedDetail(client.configFileLabel),
                buttons: [button(running(.remove) ? "Removing..." : "Remove", .remove, enabled: !busy)])
        case .ownServer:
            return McpClientCard(
                id: id, title: client.title, state: .warning, headline: "Runs its own server",
                detail: mcpOwnServerDetail(client.title) + " A backup is saved first.",
                buttons: [
                    button(running(.update) ? "Updating..." : "Update", .update, enabled: canAdd),
                    button(running(.remove) ? "Removing..." : "Remove", .remove, enabled: !busy),
                ])
        case .differentPath(let path):
            return McpClientCard(
                id: id, title: client.title, state: .warning, headline: "Connected to a different launcher",
                detail: "Currently points at \(path).",
                buttons: [
                    button(running(.update) ? "Updating..." : "Update", .update, enabled: canAdd),
                    button(running(.remove) ? "Removing..." : "Remove", .remove, enabled: !busy),
                ])
        }
    }
}

// MARK: - Settings pane

struct CompanionSettings: Equatable {
    /// The Updates section, at the top of the pane (RFC 0022 section 4.8).
    let updates: UpdateSection?
    /// The Start at login row from the popover model, if present.
    let loginRow: PopoverRow?
    let buttons: [CompanionButton]
    let diagnostics: String
}

/// Plain-text summary a person can paste into a bug report. No tokens, no page content.
func buildDiagnostics(
    _ snapshot: StatusSnapshot,
    macOSVersion: String,
    homeDirectory: String = NSHomeDirectory()
) -> String {
    let overview = buildCompanionOverview(snapshot, homeDirectory: homeDirectory)
    var lines = ["Browxai \(overview.popover.footer.replacingOccurrences(of: "Version ", with: ""))"]
    lines.append("macOS \(macOSVersion)")
    for detail in overview.details where detail.label != "Version" {
        lines.append("\(detail.label): \(detail.value)")
    }
    lines.append("Background service: \(serviceStatusText(snapshot.daemon))")
    for row in overview.popover.rows {
        lines.append("\(row.title): \(row.detail)")
    }
    return lines.joined(separator: "\n")
}

func buildCompanionSettings(
    _ snapshot: StatusSnapshot,
    pendingAction: PendingAction? = nil,
    macOSVersion: String,
    homeDirectory: String = NSHomeDirectory(),
    updates: UpdateSectionInput? = nil,
    strings: AppStrings = .englishFallback
) -> CompanionSettings {
    let popover = buildPopoverModel(snapshot, pendingAction: pendingAction)
    let diagnostics = buildDiagnostics(snapshot, macOSVersion: macOSVersion, homeDirectory: homeDirectory)
    return CompanionSettings(
        updates: updates.map { buildUpdateSection($0, strings: strings) },
        loginRow: popover.rows.first { $0.title == startAtLoginLabel },
        buttons: [
            CompanionButton(title: "Set up again", action: .showOnboarding, enabled: true),
            // "All release notes": the Updates section shows one version's notes and "View on GitHub".
            CompanionButton(title: "All release notes", action: .openReleaseNotes(tag: nil), enabled: true),
            CompanionButton(title: "Copy diagnostics", action: .copyText(diagnostics), enabled: true),
            CompanionButton(title: "Quit Browxai", action: .quit, enabled: true),
        ],
        diagnostics: diagnostics)
}
