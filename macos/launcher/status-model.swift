// Pure status-item logic for Browxai.app: launch-mode dispatch, launchctl argv
// builders and print parser, helper bundle validation, desktop helper JSON-RPC
// response parsers, and menu row model (S1 + S2).
//
// Foundation + Darwin POSIX stat/realpath only (no AppKit, no processes, no
// sockets) so this file compiles standalone with status-model-check.swift for
// local verification.

import Darwin
import Foundation

// MARK: - Fixed constants

let pinnedAppBundleID = "com.kalebtec.browxai"
let pinnedAgentLabel = "com.kalebtec.browxai.agent"
let pinnedAgentPlistName = "com.kalebtec.browxai.agent.plist"
let desktopHelperPathComponents = [
    "Contents",
    "Library",
    "LoginItems",
    "Browxai Desktop Helper.app",
]
let desktopHelperBundleRelativePath = desktopHelperPathComponents.joined(separator: "/")
let desktopHelperExpectedBundleID = "com.kalebtec.browxai.desktop-helper"
let accessibilitySettingsURLString =
    "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"
let screenRecordingSettingsURLString =
    "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"
let helperFeatureAxTree = "ax-tree"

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

// MARK: - Pinned launchctl label & argv builders

/// Only the fixed Browxai launchd agent label is permitted as a launchctl or
/// SMAppService target from the status bar UI.
func validateAgentLabel(_ label: String) -> String? {
    return label == pinnedAgentLabel ? pinnedAgentLabel : nil
}

/// Validate Info.plist `CFBundleIdentifier` against `pinnedAppBundleID` before
/// returning the pinned launchd agent label. Rejects tampered or missing values.
func validatedAgentLabel(forBundleID bundleID: String?) -> String? {
    guard bundleID == pinnedAppBundleID else { return nil }
    return pinnedAgentLabel
}

/// Fixed launchd service target for the current user's GUI domain.
/// Returns nil if `label` does not match `pinnedAgentLabel`.
func launchctlServiceTarget(uid: UInt32, label: String = pinnedAgentLabel) -> String? {
    guard let validLabel = validateAgentLabel(label) else { return nil }
    return "gui/\(uid)/\(validLabel)"
}

func launchctlPrintArgs(uid: UInt32, label: String = pinnedAgentLabel) -> [String]? {
    guard let target = launchctlServiceTarget(uid: uid, label: label) else { return nil }
    return ["print", target]
}

/// Start an already-registered agent without re-registering or killing an active instance.
func launchctlStartArgs(uid: UInt32, label: String = pinnedAgentLabel) -> [String]? {
    guard let target = launchctlServiceTarget(uid: uid, label: label) else { return nil }
    return ["kickstart", target]
}

/// Stop the running daemon cleanly via SIGTERM so `browxai serve` exits 0
/// (keeping KeepAlive.SuccessfulExit=false quiet AND keeping SMAppService registered).
func launchctlStopArgs(uid: UInt32, label: String = pinnedAgentLabel) -> [String]? {
    guard let target = launchctlServiceTarget(uid: uid, label: label) else { return nil }
    return ["kill", "SIGTERM", target]
}

// MARK: - Symlink-safe nested helper bundle validation

enum HelperBundleValidation: Equatable {
    case valid(URL)
    case invalid(String)
}

func resolveRealPath(_ path: String) -> String? {
    guard let resolved = path.withCString({ realpath($0, nil) }) else {
        return nil
    }
    defer { free(resolved) }
    return String(cString: resolved)
}

/// Check that `childPath` is strictly contained within `insideBasePath`, using
/// a trailing slash boundary so sibling directories sharing a prefix (such as
/// `/Applications/Browxai.app2/...`) never match `/Applications/Browxai.app`.
func isResolvedPathContained(childPath: String, insideBasePath: String) -> Bool {
    guard childPath.hasPrefix("/"), insideBasePath.hasPrefix("/") else {
        return false
    }
    let normalizedBase: String
    if insideBasePath == "/" {
        normalizedBase = "/"
    } else if insideBasePath.hasSuffix("/") {
        normalizedBase = String(insideBasePath.dropLast())
    } else {
        normalizedBase = insideBasePath
    }
    let requiredPrefix = normalizedBase == "/" ? "/" : normalizedBase + "/"
    return childPath.hasPrefix(requiredPrefix) && childPath.count > requiredPrefix.count
}

private func lstatFileType(_ path: String) -> mode_t? {
    var st = stat()
    guard lstat(path, &st) == 0 else { return nil }
    return st.st_mode & S_IFMT
}

private func readBundleIdentifierFromPlist(_ path: String) -> String? {
    guard let data = FileManager.default.contents(atPath: path),
        let obj = try? PropertyListSerialization.propertyList(
            from: data, options: [], format: nil),
        let dict = obj as? [String: Any]
    else { return nil }
    return dict["CFBundleIdentifier"] as? String
}

/// Verify that the nested Desktop Helper `.app` exists inside `appBundleURL`,
/// contains no symlinks along `Contents/Library/LoginItems/Browxai Desktop Helper.app`
/// (or its `Contents/Info.plist`), resolves via `realpath(3)` strictly inside the
/// resolved app bundle root (`resolvedBase + "/"`), and carries the expected
/// `CFBundleIdentifier` (`com.kalebtec.browxai.desktop-helper`).
/// Returns the symlink-resolved helper bundle URL on success.
func validateNestedDesktopHelperBundle(
    appBundleURL: URL,
    readBundleID: ((String) -> String?)? = nil
) -> HelperBundleValidation {
    guard let resolvedBase = resolveRealPath(appBundleURL.path) else {
        return .invalid("app bundle path cannot be resolved")
    }
    guard lstatFileType(resolvedBase) == S_IFDIR else {
        return .invalid("app bundle is not a directory")
    }

    var currentURL = URL(fileURLWithPath: resolvedBase, isDirectory: true)
    for component in desktopHelperPathComponents {
        currentURL = currentURL.appendingPathComponent(component, isDirectory: true)
        guard let mode = lstatFileType(currentURL.path) else {
            return .invalid("desktop helper bundle missing inside app")
        }
        if mode == S_IFLNK {
            return .invalid("desktop helper path contains symlink (\(component))")
        }
        guard mode == S_IFDIR else {
            return .invalid("desktop helper bundle missing inside app")
        }
    }

    guard let resolvedHelper = resolveRealPath(currentURL.path) else {
        return .invalid("desktop helper path cannot be resolved")
    }
    guard isResolvedPathContained(childPath: resolvedHelper, insideBasePath: resolvedBase) else {
        return .invalid("helper path escapes app bundle")
    }
    // `realpath(3)` already returns a canonical, symlink-free path; do not call
    // `.standardizedFileURL`, which rewrites `/private/var` back to the `/var` symlink.
    let resolvedHelperURL = URL(fileURLWithPath: resolvedHelper, isDirectory: true)

    let helperContentsURL = resolvedHelperURL.appendingPathComponent("Contents", isDirectory: true)
    guard let helperContentsMode = lstatFileType(helperContentsURL.path) else {
        return .invalid("desktop helper Info.plist missing")
    }
    if helperContentsMode == S_IFLNK {
        return .invalid("desktop helper path contains symlink (Contents)")
    }
    guard helperContentsMode == S_IFDIR else {
        return .invalid("desktop helper Info.plist missing")
    }

    let plistURL = helperContentsURL.appendingPathComponent("Info.plist", isDirectory: false)
    guard let plistMode = lstatFileType(plistURL.path) else {
        return .invalid("desktop helper Info.plist missing")
    }
    if plistMode == S_IFLNK {
        return .invalid("desktop helper path contains symlink (Info.plist)")
    }
    guard plistMode == S_IFREG else {
        return .invalid("desktop helper Info.plist missing")
    }
    guard let resolvedPlist = resolveRealPath(plistURL.path),
        isResolvedPathContained(childPath: resolvedPlist, insideBasePath: resolvedHelper)
    else {
        return .invalid("desktop helper Info.plist escapes helper bundle")
    }

    let reader = readBundleID ?? readBundleIdentifierFromPlist
    guard let bundleID = reader(resolvedPlist), !bundleID.isEmpty else {
        return .invalid("desktop helper Info.plist missing CFBundleIdentifier")
    }
    guard bundleID == desktopHelperExpectedBundleID else {
        return .invalid("desktop helper bundle id mismatch (\(bundleID))")
    }
    return .valid(resolvedHelperURL)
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

// MARK: - Login item state

enum LoginItemState: Equatable {
    case enabled
    case requiresApproval
    case notRegistered
    case notFound
    case unsupportedMacOS12
    case unknown(String)
}

/// The one name for launching the service at login, on every surface.
let startAtLoginLabel = "Start at login"

func startAtLoginStatusText(_ state: LoginItemState) -> String {
    switch state {
    case .enabled: return "On"
    case .requiresApproval: return "Needs your approval"
    case .notRegistered: return "Off"
    case .notFound: return "Needs the signed app"
    case .unsupportedMacOS12: return "Needs macOS 13 or later"
    case .unknown(let detail): return "Unknown (\(detail))"
    }
}

/// Running with its PID, stopped, or why the state is not known, for the menu and diagnostics.
func serviceStatusText(_ state: DaemonState) -> String {
    switch state {
    case .running(let pid): return pid.map { "Running (PID \($0))" } ?? "Running"
    case .stopped: return "Stopped"
    case .unknown(let detail): return "Unknown (\(detail))"
    }
}

// MARK: - Desktop helper JSON-RPC response parsers

struct HelperHelloSummary: Equatable {
    let helperVersion: String
    let accessibility: Bool
    let screenRecording: Bool
    let stopped: Bool
    let features: [String]

    init(
        helperVersion: String,
        accessibility: Bool,
        screenRecording: Bool,
        stopped: Bool,
        features: [String] = []
    ) {
        self.helperVersion = helperVersion
        self.accessibility = accessibility
        self.screenRecording = screenRecording
        self.stopped = stopped
        self.features = features
    }

    var supportsAxTree: Bool {
        features.contains(helperFeatureAxTree)
    }
}

enum HelperProbeState: Equatable {
    case reachable(HelperHelloSummary)
    case notRunning
    case unreachable(String)
}

struct HelperPermissionsResult: Equatable {
    let accessibility: Bool
    let screenRecording: Bool
}

enum HelperPermissionsParseResult: Equatable {
    case ok(HelperPermissionsResult)
    case error(String)
}

private func extractStrictBool(_ dict: [String: Any], _ key: String) -> Bool? {
    guard let num = dict[key] as? NSNumber,
        CFGetTypeID(num) == CFBooleanGetTypeID()
    else {
        return nil
    }
    return num.boolValue
}

private func extractRPCError(_ dict: [String: Any]) -> String? {
    guard let errObj = dict["error"] as? [String: Any] else { return nil }
    if let errData = errObj["data"] as? [String: Any],
        let code = errData["code"] as? String, !code.isEmpty
    {
        return code
    }
    if let message = errObj["message"] as? String, !message.isEmpty {
        return message
    }
    return "helper RPC error"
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
    if let err = extractRPCError(dict) {
        return .unreachable(err)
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
    let features: [String]
    if result["features"] == nil {
        features = []
    } else if let rawFeatures = result["features"] as? [Any] {
        var parsedFeatures: [String] = []
        parsedFeatures.reserveCapacity(rawFeatures.count)
        for item in rawFeatures {
            guard let name = item as? String else {
                return .unreachable("unexpected hello payload")
            }
            parsedFeatures.append(name)
        }
        features = parsedFeatures
    } else {
        return .unreachable("unexpected hello payload")
    }
    return .reachable(
        HelperHelloSummary(
            helperVersion: helperVersion,
            accessibility: accessibility,
            screenRecording: screenRecording,
            stopped: stopped,
            features: features
        )
    )
}

/// Parse one JSON-RPC 2.0 response line returned by `requestPermissions`.
func parseHelperPermissionsResponse(_ data: Data) -> HelperPermissionsParseResult {
    guard !data.isEmpty else { return .error("empty response") }
    guard let object = try? JSONSerialization.jsonObject(with: data, options: []),
        let dict = object as? [String: Any]
    else {
        return .error("invalid JSON response")
    }
    if let err = extractRPCError(dict) {
        return .error(err)
    }
    guard let result = dict["result"] as? [String: Any],
        let accessibility = extractStrictBool(result, "accessibility"),
        let screenRecording = extractStrictBool(result, "screenRecording")
    else {
        return .error("unexpected permissions payload")
    }
    return .ok(
        HelperPermissionsResult(
            accessibility: accessibility,
            screenRecording: screenRecording
        )
    )
}

/// Build the JSON-RPC 2.0 request line for `requestPermissions`.
/// `kind` is strictly allowlisted to `"accessibility"`, `"screenRecording"`, or `nil` (both).
func helperRequestPermissionsLine(kind: String? = nil) -> String? {
    if let kind = kind {
        guard kind == "accessibility" || kind == "screenRecording" else { return nil }
        return "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"requestPermissions\",\"params\":{\"kind\":\"\(kind)\"}}\n"
    }
    return "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"requestPermissions\",\"params\":{}}\n"
}

/// Parse one JSON-RPC 2.0 response line returned by an MCP `initialize` probe on the daemon socket.
func parseDaemonInitializeResponse(_ data: Data) -> Bool {
    guard !data.isEmpty,
        let object = try? JSONSerialization.jsonObject(with: data, options: []),
        let dict = object as? [String: Any],
        dict["error"] == nil,
        dict["result"] as? [String: Any] != nil
    else {
        return false
    }
    return true
}

// MARK: - Menu row model (S1 + S2)

enum PendingAction: Equatable {
    case daemonStart
    case daemonStop
    case daemonRestart
    case loginItemRegister
    case loginItemUnregister
    case startHelper
    case stopHelper
    case requestPermissions
    /// One client's config is being changed. Only that client's card says so.
    case mcpOperation(McpClient, McpOperation)
    case mcpJsonOperation(McpJsonClient, McpOperation)
    /// A confirmed write from the Capabilities pane.
    case capabilityWrite
    /// The system authentication sheet is up for a Capabilities pane change.
    case capabilityAuthentication
    /// Reading the installed apps for the app picker.
    case listApps
    /// The wizard's "Command line tool" step is linking the command.
    case commandLinkInstall
    /// A Reload button: the pane's files and the service's answer are being read again.
    case reload

    /// True while quitting would leave the service stopped or a change half made.
    var holdsQuit: Bool {
        switch self {
        case .daemonRestart, .capabilityWrite, .mcpOperation, .mcpJsonOperation, .commandLinkInstall: return true
        default: return false
        }
    }

    /// The result line's text until the action has a result.
    var progressLine: String {
        switch self {
        case .daemonStart: return "Starting the Browxai service..."
        case .daemonStop: return "Stopping the Browxai service..."
        case .daemonRestart: return "Restarting the Browxai service..."
        case .loginItemRegister: return "Turning on \(startAtLoginLabel)..."
        case .loginItemUnregister: return "Turning off \(startAtLoginLabel)..."
        case .startHelper: return "Starting the desktop helper..."
        case .stopHelper: return "Stopping the desktop helper..."
        case .requestPermissions: return "Asking macOS for permission..."
        case .mcpOperation(let client, _): return "Changing the \(client.title) config..."
        case .mcpJsonOperation(let client, _): return "Changing the \(client.title) config..."
        case .capabilityWrite: return "Saving the change..."
        case .capabilityAuthentication: return "Waiting for you to authenticate..."
        case .listApps: return "Looking for installed apps..."
        case .commandLinkInstall: return "Installing the browxai command..."
        case .reload: return "Reading the settings again..."
        }
    }
}

/// The result line every surface shows: the last result, or what is running now.
func visibleFeedback(_ feedback: ActionFeedback?, pendingAction: PendingAction?) -> ActionFeedback? {
    if let feedback = feedback, !feedback.message.isEmpty { return feedback }
    return pendingAction.map { ActionFeedback(message: $0.progressLine) }
}

struct ActionFeedback: Equatable {
    let message: String
    /// A button next to the line, such as Open Login Items. Nil for a plain line.
    var actionTitle: String? = nil
    var action: MenuRow.Action = .none
}

struct StatusSnapshot: Equatable {
    let daemon: DaemonState
    let loginItem: LoginItemState
    let helper: HelperProbeState
    let appVersion: String
    let nodeVersion: String?
    let teamID: String?
    let daemonSocketPath: String
}

/// Actions emitted by controls in the Approvals and Sites panes (RFC 0023 Slice S7).
enum ApprovalsSitesAction: Equatable {
    case reloadApprovals
    case toggleConfirmHook(String, on: Bool)
    case resetSetting(String)
    case reloadSites
    case promptAddOrigin(settingId: String)
    case removeOrigin(settingId: String, origin: String)
    case promptAddExtraScheme
    case removeExtraScheme(String)
}

/// Actions emitted by controls in the Diagnostics and Tools panes (RFC 0023 S9 Tools, S11 Diagnostics).
enum DiagnosticsToolsAction: Equatable {
    case reloadDiagnostics
    case promptSetRetentionDays
    case revealDaemonLog
    case copyDaemonLogPath
    case reloadTools
    case selectToolProfile(String)
    case selectToolList(String)
    case toggleExtractStrict(on: Bool)
    case promptAddPlugin
    case removePlugin(String)
    case resetSetting(String)
}

struct MenuRow: Equatable {
    enum Action: Equatable {
        case none
        case daemonStart
        case daemonStop
        case daemonRestart
        case loginItemRegister
        case loginItemUnregister
        case openLoginItemsSettings
        case startHelper
        /// Operator Stop: write the Stop marker; a managed helper exits cleanly and stays down.
        case stopHelper
        case requestPermissions
        case openAccessibilitySettings
        case openScreenRecordingSettings
        case copySocket
        case openCompanion
        /// Copy fixed text the app built itself (config snippets, diagnostics).
        case copyText(String)
        /// Open release notes in the default browser: the list of every release
        /// with no tag, one release's pinned page with a tag (`releaseNotesURL`).
        case openReleaseNotes(tag: String?)
        /// "Check for Updates...": run the update check now.
        case checkForUpdates
        /// Show the companion window on the Capabilities / Desktop Apps pane.
        case openDesktopAppsSettings
        /// Show the companion window on the Settings pane, where the Updates section is.
        case showUpdates
        /// The "Check for updates automatically" toggle, asking for this value.
        case setUpdateAutoCheck(Bool)
        /// Show the first-run wizard from step 1 ("Set up again").
        case showOnboarding
        /// Resume the first-run wizard at the first open step ("Finish setup").
        case resumeOnboarding
        /// Connect, update or remove the Browxai entry in an MCP client, after a confirmation.
        case mcpOperation(McpClient, McpOperation)
        /// The same for a client that keeps its servers in a JSON file (Claude Desktop, Cursor).
        case mcpJsonOperation(McpJsonClient, McpOperation)
        /// A control in the Capabilities pane. Every change asks first.
        case capabilitySetting(CapabilityPaneAction)
        /// A control in the Approvals or Sites pane (RFC 0023 Slice S7). Every change asks first.
        case approvalsSitesSetting(ApprovalsSitesAction)
        /// A control in the Diagnostics or Tools pane (RFC 0023 S9 Tools, S11 Diagnostics). Every write asks first.
        case diagnosticsToolsSetting(DiagnosticsToolsAction)
        /// Re-read the read-only Advanced pane (effective record, settings file, store config).
        case reloadAdvanced
        case quit
    }

    let title: String
    let enabled: Bool
    let action: Action
    let separatorBefore: Bool
    /// A checkmark before the title, for a row that turns one setting on and off.
    var isChecked: Bool = false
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
    pendingAction: PendingAction? = nil,
    feedback: ActionFeedback? = nil,
    updatePhase: UpdatePhase = .idle,
    homeDirectory: String = NSHomeDirectory(),
    approvals: OperatorHostState? = nil
) -> [MenuRow] {
    var rows: [MenuRow] = []
    let busy = pendingAction != nil

    // 1. Daemon status & actions
    rows.append(
        MenuRow(
            title: "Background service: \(serviceStatusText(snapshot.daemon))", enabled: false, action: .none,
            separatorBefore: false))

    switch snapshot.daemon {
    case .running:
        let stopTitle = pendingAction == .daemonStop ? "Stopping service..." : "Stop service"
        let restartTitle =
            pendingAction == .daemonRestart ? "Restarting service..." : "Restart service"
        rows.append(
            MenuRow(title: stopTitle, enabled: !busy, action: .daemonStop, separatorBefore: false))
        rows.append(
            MenuRow(
                title: restartTitle, enabled: !busy, action: .daemonRestart, separatorBefore: false)
        )
    case .stopped:
        let startTitle = pendingAction == .daemonStart ? "Starting service..." : "Start service"
        rows.append(
            MenuRow(title: startTitle, enabled: !busy, action: .daemonStart, separatorBefore: false)
        )
    case .unknown:
        let startTitle = pendingAction == .daemonStart ? "Starting service..." : "Start service"
        let stopTitle = pendingAction == .daemonStop ? "Stopping service..." : "Stop service"
        rows.append(
            MenuRow(title: startTitle, enabled: !busy, action: .daemonStart, separatorBefore: false)
        )
        rows.append(
            MenuRow(title: stopTitle, enabled: !busy, action: .daemonStop, separatorBefore: false))
    }
    // Whether a high-reach app open can be approved: the operator channel this
    // app hosts, as its server last reported it.
    if let approvals = approvals {
        rows.append(MenuRow(title: approvalsRowTitle(approvals), enabled: false, action: .none, separatorBefore: false))
    }

    // 2. Start at login: one checkable row. An approval macOS still waits for gets a line of its own.
    let loginStatus = "\(startAtLoginLabel): \(startAtLoginStatusText(snapshot.loginItem))"
    switch snapshot.loginItem {
    case .enabled, .notRegistered:
        let isOn = snapshot.loginItem == .enabled
        let title: String
        switch pendingAction {
        case .loginItemRegister: title = "Turning on \(startAtLoginLabel)..."
        case .loginItemUnregister: title = "Turning off \(startAtLoginLabel)..."
        default: title = startAtLoginLabel
        }
        rows.append(
            MenuRow(
                title: title, enabled: !busy, action: isOn ? .loginItemUnregister : .loginItemRegister,
                separatorBefore: true, isChecked: isOn))
    case .requiresApproval:
        rows.append(MenuRow(title: loginStatus, enabled: false, action: .none, separatorBefore: true))
        rows.append(
            MenuRow(
                title: startAgentApprovalButtonTitle, enabled: true, action: .openLoginItemsSettings,
                separatorBefore: false))
        rows.append(
            MenuRow(
                title: pendingAction == .loginItemUnregister
                    ? "Turning off \(startAtLoginLabel)..." : "Turn off \(startAtLoginLabel)",
                enabled: !busy, action: .loginItemUnregister, separatorBefore: false))
    case .unsupportedMacOS12, .notFound, .unknown:
        rows.append(MenuRow(title: loginStatus, enabled: false, action: .none, separatorBefore: true))
    }

    // 3. Desktop helper and permissions
    let helperTitle: String
    let axTitle: String
    let srTitle: String
    var showStartHelper = false
    var showStopHelper = false
    var missingPermissions: [String] = []
    switch snapshot.helper {
    case .reachable(let summary):
        showStopHelper = true
        if summary.stopped {
            helperTitle = "Desktop helper: Running (v\(summary.helperVersion), paused)"
        } else if !summary.accessibility || !summary.screenRecording {
            helperTitle = "Desktop helper: Running (permissions missing)"
        } else {
            helperTitle = "Desktop helper: Running (v\(summary.helperVersion))"
        }
        axTitle = "Accessibility: " + (summary.accessibility ? "Allowed" : "Not allowed")
        srTitle = "Screen Recording: " + (summary.screenRecording ? "Allowed" : "Not allowed")
        if !summary.accessibility { missingPermissions.append("Accessibility") }
        if !summary.screenRecording { missingPermissions.append("Screen Recording") }
    case .notRunning:
        helperTitle = "Desktop helper: Not running"
        axTitle = "Accessibility: Unknown (helper not running)"
        srTitle = "Screen Recording: Unknown (helper not running)"
        showStartHelper = true
    case .unreachable(let reason):
        helperTitle = "Desktop helper: Not answering (\(reason))"
        axTitle = "Accessibility: Unknown (helper not answering)"
        srTitle = "Screen Recording: Unknown (helper not answering)"
    }

    rows.append(MenuRow(title: helperTitle, enabled: false, action: .none, separatorBefore: true))
    if showStartHelper {
        let startHelperTitle =
            pendingAction == .startHelper ? "Starting helper..." : "Start helper"
        rows.append(
            MenuRow(
                title: startHelperTitle,
                enabled: !busy,
                action: .startHelper,
                separatorBefore: false
            )
        )
    }
    if showStopHelper {
        let stopHelperTitle =
            pendingAction == .stopHelper ? "Stopping helper..." : "Stop helper"
        rows.append(
            MenuRow(
                title: stopHelperTitle,
                enabled: !busy,
                action: .stopHelper,
                separatorBefore: false
            )
        )
    }
    rows.append(MenuRow(title: axTitle, enabled: false, action: .none, separatorBefore: false))
    rows.append(MenuRow(title: srTitle, enabled: false, action: .none, separatorBefore: false))
    if !missingPermissions.isEmpty {
        let reqTitle =
            pendingAction == .requestPermissions
            ? "Asking..." : "Allow \(missingPermissions.joined(separator: " and "))"
        rows.append(
            MenuRow(
                title: reqTitle,
                enabled: !busy,
                action: .requestPermissions,
                separatorBefore: false
            )
        )
    }
    rows.append(
        MenuRow(
            title: "Open Accessibility settings",
            enabled: true,
            action: .openAccessibilitySettings,
            separatorBefore: false
        )
    )
    rows.append(
        MenuRow(
            title: "Open Screen Recording settings",
            enabled: true,
            action: .openScreenRecordingSettings,
            separatorBefore: false
        )
    )

    // Optional inline feedback row (replaces deprecated NSUserNotification)
    if let feedback = feedback, !feedback.message.isEmpty {
        rows.append(
            MenuRow(
                title: "Status: \(feedback.message)",
                enabled: false,
                action: .none,
                separatorBefore: true
            )
        )
    }

    // 4. Version, Check for Updates..., Signature, Socket, Quit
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

    rows.append(MenuRow(title: versionTitle, enabled: false, action: .none, separatorBefore: true))
    // With no window open the app has no main menu, so the update command lives here too.
    rows.append(statusMenuUpdateRow(phase: updatePhase))
    rows.append(
        MenuRow(title: signatureTitle, enabled: false, action: .none, separatorBefore: false))
    rows.append(
        MenuRow(
            title: "Copy socket path (\(displaySocket))",
            enabled: true,
            action: .copySocket,
            separatorBefore: false
        )
    )
    rows.append(MenuRow(title: "Quit Browxai", enabled: true, action: .quit, separatorBefore: true))

    return rows
}

// MARK: - Dock presence and single instance (pure)

/// How the app shows itself. The menu bar item is always there. While a window is open the app also
/// takes a Dock icon and a Cmd+Tab entry (activation policy regular), like Tailscale. With no window
/// it goes back to menu bar only (accessory), so closing a window never stops the app or the daemon.
enum DockPresence: Equatable {
    case menuBarOnly
    case dockAndMenuBar
}

func desiredDockPresence(visibleWindowCount: Int) -> DockPresence {
    visibleWindowCount > 0 ? .dockAndMenuBar : .menuBarOnly
}

/// Activation policy of another process, as the single-instance check needs it.
enum PeerActivationPolicy: Equatable {
    case regular
    case accessory
    case prohibited
}

/// True when `peer` is another running copy of this app's status bar UI. A copy with a window open is
/// `regular`, one without is `accessory`; the daemon and CLI processes of the same bundle are
/// `prohibited` and never match, so they do not block a launch.
func isOtherStatusBarInstance(
    peerPid: Int32, myPid: Int32, peerTerminated: Bool, peerPolicy: PeerActivationPolicy
) -> Bool {
    guard peerPid != myPid, !peerTerminated else { return false }
    return peerPolicy == .accessory || peerPolicy == .regular
}
