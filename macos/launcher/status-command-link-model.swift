// Pure model for the app's "Command line tool" step and PATH link rule
// (RFC 0024 sections 3, 6.3, and 9). Foundation only, no AppKit, no file or
// process access. All filesystem and login-shell probes live in
// status-command-link-io.swift.
//
// Parity with TypeScript (`src/setup/command-link.ts`):
// - Both sides run the same 20 golden cases in `test/fixtures/command-link/cases.json`
//   (L1 through L20), verified by `status-command-link-check.swift`.
// - Every eligibility reason, target kind, decision kind, and reason code matches
//   the TS model verbatim.
// - `command-link.json` uses a strict duplicate-key-checked parser and canonical
//   encoder so uninstall only removes links Browxai created.
// - Terminal snippets switch to the short `browxai` command when `command.onPath`
//   is true while GUI config files keep the absolute packaged wrapper path.

import Foundation

let commandLinkBinaryName = "browxai"
let commandLinkRecordFileName = "command-link.json"
let commandLinkRecordVersion = 1
/// Bounded read/write cap for `command-link.json` (16 KiB).
let commandLinkRecordMaxBytes = 16 * 1024
/// Exact export line shown when no safe PATH directory exists.
let commandLinkFallbackExportLine = #"export PATH="$HOME/.local/bin:$PATH""#
/// Post-replace hint for shells that cached the previous `browxai` path.
let commandLinkPostReplaceHint = AppStrings.englishFallback.text("wizard.command.post-replace-hint")
/// Note shown when the login-shell PATH probe failed and launchd PATH was used.
let commandLinkFallbackPathNote = AppStrings.englishFallback.text("wizard.command.fallback-path-note")

/// Temporary roots excluded from PATH link eligibility.
private let commandLinkTempRoots = [
    "/tmp",
    "/private/tmp",
    "/var/folders",
    "/private/var/folders",
]

/// Who owns a candidate PATH directory from the point of view of the current user.
enum CommandLinkDirOwner: String, CaseIterable, Equatable {
    case user
    case root
    case other
}

/// What an existing `<dir>/browxai` symlink points at.
enum CommandLinkTargetKind: String, CaseIterable, Equatable {
    case this
    case browxai
    case foreign
}

/// What currently sits at `<dir>/browxai`.
enum CommandAtEntry: Equatable {
    case none
    case link(target: String, targetExists: Bool, targetKind: CommandLinkTargetKind)
    case file
}

/// Facts gathered by a probe for one PATH entry. Owner, mode, and writability
/// describe the resolved directory after resolving symlinks.
struct PathEntryFacts: Equatable {
    /// The PATH entry as written.
    let entry: String
    let exists: Bool
    let isDirectory: Bool
    /// The real path of the directory with every symlink resolved.
    let resolved: String
    let owner: CommandLinkDirOwner
    /// Permission bits of the resolved directory, e.g. `0o755`.
    let mode: Int
    /// True when the user can create files in the directory without escalation.
    let writable: Bool
    /// True when an ancestor of `resolved` can be modified by another non-root user.
    /// A sticky ancestor whose child on the path is owned by this user or root does
    /// not count, because another user cannot rename or remove that child.
    let ancestorWritableByOther: Bool
    /// True when the directory is a Homebrew prefix `bin` directory.
    let homebrewBin: Bool
    let command: CommandAtEntry
}

struct CommandLinkInput: Equatable {
    /// Every PATH entry in PATH order.
    let entries: [PathEntryFacts]
    /// The real path of the user's home directory.
    let home: String
    /// The real path of the workspace, or nil when no workspace is set.
    /// Intentionally has no default so callers cannot silently drop the L19 exclusion.
    let workspace: String?
    /// The real path of the running app bundle, or nil when none applies.
    /// Intentionally has no default so callers cannot silently drop the app-bundle exclusion.
    let bundle: String?
    /// True when the Homebrew cask manages the `browxai` link.
    let caskManaged: Bool
}

/// Why one PATH entry cannot receive the link. Matches `IneligibleReason` in TS.
enum CommandLinkIneligibleReason: String, CaseIterable, Equatable {
    case emptyEntry = "empty-entry"
    case relativeEntry = "relative-entry"
    case missing = "missing"
    case notDirectory = "not-directory"
    case tempDirectory = "temp-directory"
    case appBundle = "app-bundle"
    case workspace = "workspace"
    case otherOwner = "other-owner"
    case worldWritable = "world-writable"
    case groupWritable = "group-writable"
    case ancestorWritable = "ancestor-writable"
    case notWritable = "not-writable"
}

enum CommandLinkEligibility: Equatable {
    case eligible
    case ineligible(CommandLinkIneligibleReason)

    var isEligible: Bool {
        if case .eligible = self { return true }
        return false
    }

    /// Verdict token used in `test/fixtures/command-link/cases.json`.
    var verdictString: String {
        switch self {
        case .eligible: return "eligible"
        case .ineligible(let reason): return reason.rawValue
        }
    }
}

struct CommandLinkEntryVerdict: Equatable {
    let entry: String
    let eligibility: CommandLinkEligibility
}

enum CommandLinkShadowReason: String, CaseIterable, Equatable {
    case shadowedByFile = "shadowed-by-file"
    case shadowedByForeignLink = "shadowed-by-foreign-link"
    case shadowedInUnsafeDirectory = "shadowed-in-unsafe-directory"
}

enum CommandLinkPlacementReason: String, CaseIterable, Equatable {
    case linkHomeDirectory = "link-home-directory"
    case linkPathDirectory = "link-path-directory"
    case linkHomebrewDirectory = "link-homebrew-directory"
}

/// Decision returned by `decideCommandLink`. Matches `CommandLinkDecision` in TS.
enum CommandLinkDecision: Equatable {
    case alreadyLinked(dir: String)
    case replace(dir: String, oldTarget: String)
    case shadowed(reason: CommandLinkShadowReason, dir: String)
    case caskManaged
    case link(reason: CommandLinkPlacementReason, dir: String)
    case noSafeDirectory(fallback: String, exportLine: String)

    var resultString: String {
        switch self {
        case .alreadyLinked: return "alreadyLinked"
        case .replace: return "replace"
        case .shadowed: return "shadowed"
        case .caskManaged: return "caskManaged"
        case .link: return "link"
        case .noSafeDirectory: return "noSafeDirectory"
        }
    }

    var reasonString: String {
        switch self {
        case .alreadyLinked: return "already-linked"
        case .replace: return "replace-browxai"
        case .shadowed(let reason, _): return reason.rawValue
        case .caskManaged: return "cask-managed"
        case .link(let reason, _): return reason.rawValue
        case .noSafeDirectory: return "no-safe-directory"
        }
    }

    var dir: String? {
        switch self {
        case .alreadyLinked(let dir),
            .replace(let dir, _),
            .shadowed(_, let dir),
            .link(_, let dir):
            return dir
        case .caskManaged, .noSafeDirectory:
            return nil
        }
    }

    var oldTarget: String? {
        if case .replace(_, let oldTarget) = self { return oldTarget }
        return nil
    }
}

struct CommandLinkOutcome: Equatable {
    let decision: CommandLinkDecision
    /// One verdict per PATH entry, in PATH order.
    let entries: [CommandLinkEntryVerdict]
}

// MARK: - Pure decision rule (mirrors src/setup/command-link.ts)

/// True when `path` equals `root` or sits inside `root`. Both are normalized absolute paths.
func commandLinkWithin(_ path: String, root: String) -> Bool {
    if root == "/" { return true }
    return path == root || path.hasPrefix(root + "/")
}

/// Whether one PATH entry may take the link, and the first reason it cannot.
func commandLinkEntryEligibility(
    _ facts: PathEntryFacts,
    home: String,
    workspace: String? = nil,
    bundle: String? = nil
) -> CommandLinkEligibility {
    _ = home
    if facts.entry.isEmpty { return .ineligible(.emptyEntry) }
    if !facts.entry.hasPrefix("/") { return .ineligible(.relativeEntry) }
    if !facts.exists { return .ineligible(.missing) }
    if !facts.isDirectory { return .ineligible(.notDirectory) }
    let dir = facts.resolved
    if commandLinkTempRoots.contains(where: { commandLinkWithin(dir, root: $0) }) {
        return .ineligible(.tempDirectory)
    }
    if let bundle = bundle, !bundle.isEmpty, commandLinkWithin(dir, root: bundle) {
        return .ineligible(.appBundle)
    }
    if let workspace = workspace, !workspace.isEmpty, commandLinkWithin(dir, root: workspace) {
        return .ineligible(.workspace)
    }
    if facts.owner == .other { return .ineligible(.otherOwner) }
    if (facts.mode & 0o002) != 0 { return .ineligible(.worldWritable) }
    if (facts.mode & 0o020) != 0 { return .ineligible(.groupWritable) }
    if facts.ancestorWritableByOther { return .ineligible(.ancestorWritable) }
    if !facts.writable { return .ineligible(.notWritable) }
    return .eligible
}

private struct JudgedPathEntry {
    let facts: PathEntryFacts
    let eligibility: CommandLinkEligibility
}

/// Step 1: the first `browxai` on PATH settles the decision.
private func firstCommandDecision(_ judged: [JudgedPathEntry]) -> CommandLinkDecision? {
    for item in judged {
        let facts = item.facts
        if !facts.entry.hasPrefix("/") || !facts.exists || !facts.isDirectory { continue }
        let dir = facts.resolved
        switch facts.command {
        case .none:
            continue
        case .file:
            return .shadowed(reason: .shadowedByFile, dir: dir)
        case .link(let target, _, let targetKind):
            switch targetKind {
            case .this:
                return .alreadyLinked(dir: dir)
            case .foreign:
                return .shadowed(reason: .shadowedByForeignLink, dir: dir)
            case .browxai:
                if !item.eligibility.isEligible {
                    return .shadowed(reason: .shadowedInUnsafeDirectory, dir: dir)
                }
                return .replace(dir: dir, oldTarget: target)
            }
        }
    }
    return nil
}

/// Step 3: user-owned home directories first, then non-Homebrew directories,
/// Homebrew prefix directories last; PATH order within each group.
private func pickEligibleDirectory(_ judged: [JudgedPathEntry], home: String) -> CommandLinkDecision? {
    let eligible = judged.filter { $0.eligibility.isEligible }.map(\.facts)
    if let inHome = eligible.first(where: {
        $0.owner == .user && !$0.homebrewBin && commandLinkWithin($0.resolved, root: home)
    }) {
        return .link(reason: .linkHomeDirectory, dir: inHome.resolved)
    }
    if let other = eligible.first(where: { !$0.homebrewBin }) {
        return .link(reason: .linkPathDirectory, dir: other.resolved)
    }
    if let brew = eligible.first {
        return .link(reason: .linkHomebrewDirectory, dir: brew.resolved)
    }
    return nil
}

/// Decide where, and whether, to link `browxai` onto PATH.
func decideCommandLink(_ input: CommandLinkInput) -> CommandLinkOutcome {
    let judged = input.entries.map { facts in
        JudgedPathEntry(
            facts: facts,
            eligibility: commandLinkEntryEligibility(
                facts, home: input.home, workspace: input.workspace, bundle: input.bundle))
    }
    let decision: CommandLinkDecision
    if let existing = firstCommandDecision(judged) {
        decision = existing
    } else if input.caskManaged {
        decision = .caskManaged
    } else if let picked = pickEligibleDirectory(judged, home: input.home) {
        decision = picked
    } else {
        decision = .noSafeDirectory(
            fallback: "\(input.home)/.local/bin",
            exportLine: commandLinkFallbackExportLine)
    }
    return CommandLinkOutcome(
        decision: decision,
        entries: judged.map { CommandLinkEntryVerdict(entry: $0.facts.entry, eligibility: $0.eligibility) })
}

/// True when `browxai` resolves on PATH to this install (`command.onPath`).
func commandLinkIsOnPath(_ decision: CommandLinkDecision) -> Bool {
    if case .alreadyLinked = decision { return true }
    return false
}

/// True when another `browxai` shadows this install (`command.shadowed`).
func commandLinkIsShadowed(_ decision: CommandLinkDecision) -> Bool {
    if case .shadowed = decision { return true }
    return false
}

// MARK: - Link target shape recognition

private let appWrapperSuffix = ".app/Contents/Resources/bin/browxai"
private let runtimeLauncherSuffix = "/.browxai-runtime/bin/browxai"
private let npmBinSuffix = "/node_modules/browxai/dist/cli.js"

private func trimTrailingSlashes(_ path: String) -> String {
    var out = path
    while out.count > 1 && out.hasSuffix("/") {
        out.removeLast()
    }
    return out
}

/// Extract the enclosing `.app` bundle path when `target` has the packaged app
/// wrapper shape (`.../*.app/Contents/Resources/bin/browxai`), else nil.
func browxaiAppBundlePath(forWrapperTarget target: String) -> String? {
    let suffix = "/Contents/Resources/bin/browxai"
    guard target.hasSuffix(suffix) else { return nil }
    let bundle = String(target.dropLast(suffix.count))
    guard bundle.hasPrefix("/"), bundle.hasSuffix(".app"), bundle.count > 5 else { return nil }
    return bundle
}

/// Whether a link target has the shape of a Browxai install: the app's bundled
/// wrapper, the runtime launcher, or the npm package's bin. Matches
/// `isBrowxaiLinkTarget` in `src/setup/command-link.ts`.
func isBrowxaiLinkTarget(_ target: String, runtimeDirs: [String] = []) -> Bool {
    if target.hasSuffix(appWrapperSuffix) { return true }
    if target.hasSuffix(runtimeLauncherSuffix) { return true }
    if target.hasSuffix(npmBinSuffix) { return true }
    return runtimeDirs.contains { dir in
        let clean = trimTrailingSlashes(dir)
        return !clean.isEmpty && target == "\(clean)/bin/browxai"
    }
}

// MARK: - Friendly wording and wizard step model

/// Describe a target directory in plain words with no internal path (RFC 0024 sections 3 & 7).
func commandLinkFriendlyDirectory(
    _ dir: String,
    home: String,
    homebrewBin: Bool = false,
    strings: AppStrings = .englishFallback
) -> String {
    if homebrewBin || dir == "/opt/homebrew/bin" {
        return strings.text("wizard.command.dir.homebrew")
    }
    if commandLinkWithin(dir, root: home) {
        return strings.text("wizard.command.dir.personal")
    }
    if dir == "/usr/local/bin" {
        return strings.text("wizard.command.dir.local")
    }
    return strings.text("wizard.command.dir.path")
}

/// Describe an older Browxai install target in plain words for the replace confirmation.
func commandLinkOldInstallLabel(
    _ oldTarget: String,
    strings: AppStrings = .englishFallback
) -> String {
    if oldTarget.hasSuffix(appWrapperSuffix) {
        return strings.text("wizard.command.old.app")
    }
    if oldTarget.hasSuffix(runtimeLauncherSuffix) {
        return strings.text("wizard.command.old.runtime")
    }
    if oldTarget.hasSuffix(npmBinSuffix) {
        return strings.text("wizard.command.old.npm")
    }
    return strings.text("wizard.command.old.fallback")
}

/// Pure presentation model for the app's "Command line tool" wizard step (RFC 0024 section 3).
struct CommandLinkStepModel: Equatable {
    let title: String
    let summary: String
    let detail: String?
    let primaryButtonTitle: String?
    let canInstall: Bool
    let isDone: Bool
    let skippedByCask: Bool
    let needsReplaceConfirmation: Bool
    let confirmationTitle: String?
    let confirmationBody: String?
    let postReplaceHint: String?
    let exportLine: String?
}

/// Build the "Command line tool" step wording from a `CommandLinkOutcome`.
func buildCommandLinkStepModel(
    outcome: CommandLinkOutcome,
    home: String,
    usedFallbackPath: Bool = false,
    strings: AppStrings = .englishFallback
) -> CommandLinkStepModel {
    let stepTitle = strings.text("wizard.command.headline")
    let fallbackNote = usedFallbackPath ? " \(strings.text("wizard.command.fallback-path-note"))" : ""
    switch outcome.decision {
    case .alreadyLinked(let dir):
        let whereText = commandLinkFriendlyDirectory(
            dir, home: home,
            homebrewBin: outcome.entries.first { $0.entry == dir } != nil && dir == "/opt/homebrew/bin",
            strings: strings)
        return CommandLinkStepModel(
            title: stepTitle,
            summary: strings.text("wizard.command.step.already-linked", ["location": whereText]) + fallbackNote,
            detail: nil,
            primaryButtonTitle: nil,
            canInstall: false,
            isDone: true,
            skippedByCask: false,
            needsReplaceConfirmation: false,
            confirmationTitle: nil,
            confirmationBody: nil,
            postReplaceHint: nil,
            exportLine: nil)

    case .caskManaged:
        return CommandLinkStepModel(
            title: stepTitle,
            summary: strings.text("wizard.command.step.cask-managed"),
            detail: nil,
            primaryButtonTitle: nil,
            canInstall: false,
            isDone: true,
            skippedByCask: true,
            needsReplaceConfirmation: false,
            confirmationTitle: nil,
            confirmationBody: nil,
            postReplaceHint: nil,
            exportLine: nil)

    case .link(let reason, let dir):
        let whereText = commandLinkFriendlyDirectory(
            dir, home: home, homebrewBin: reason == .linkHomebrewDirectory, strings: strings)
        return CommandLinkStepModel(
            title: stepTitle,
            summary: strings.text("wizard.command.step.link", ["location": whereText]) + fallbackNote,
            detail: nil,
            primaryButtonTitle: strings.text("wizard.command.action.install"),
            canInstall: true,
            isDone: false,
            skippedByCask: false,
            needsReplaceConfirmation: false,
            confirmationTitle: nil,
            confirmationBody: nil,
            postReplaceHint: nil,
            exportLine: nil)

    case .replace(let dir, let oldTarget):
        let whereText = commandLinkFriendlyDirectory(
            dir, home: home, homebrewBin: dir == "/opt/homebrew/bin", strings: strings)
        let oldLabel = commandLinkOldInstallLabel(oldTarget, strings: strings)
        let postReplaceHint = strings.text("wizard.command.post-replace-hint")
        return CommandLinkStepModel(
            title: stepTitle,
            summary: strings.text(
                "wizard.command.step.replace",
                ["location": whereText, "oldInstall": oldLabel]) + fallbackNote,
            detail: postReplaceHint,
            primaryButtonTitle: strings.text("wizard.command.replace-confirm.confirm"),
            canInstall: true,
            isDone: false,
            skippedByCask: false,
            needsReplaceConfirmation: true,
            confirmationTitle: strings.text("wizard.command.replace-confirm.title"),
            confirmationBody: strings.text(
                "wizard.command.step.replace-confirm-body",
                ["location": whereText, "oldInstall": oldLabel, "hint": postReplaceHint]),
            postReplaceHint: postReplaceHint,
            exportLine: nil)

    case .shadowed(let reason, let dir):
        let whereText = commandLinkFriendlyDirectory(
            dir, home: home, homebrewBin: dir == "/opt/homebrew/bin", strings: strings)
        let summary: String
        switch reason {
        case .shadowedByFile:
            summary = strings.text("wizard.command.step.shadowed-file", ["location": whereText])
        case .shadowedByForeignLink:
            summary = strings.text("wizard.command.step.shadowed-foreign", ["location": whereText])
        case .shadowedInUnsafeDirectory:
            summary = strings.text("wizard.command.step.shadowed-unsafe", ["location": whereText])
        }
        return CommandLinkStepModel(
            title: stepTitle,
            summary: summary,
            detail: strings.text("wizard.command.step.shadowed-detail"),
            primaryButtonTitle: nil,
            canInstall: false,
            isDone: false,
            skippedByCask: false,
            needsReplaceConfirmation: false,
            confirmationTitle: nil,
            confirmationBody: nil,
            postReplaceHint: nil,
            exportLine: nil)

    case .noSafeDirectory(_, let exportLine):
        return CommandLinkStepModel(
            title: stepTitle,
            summary: strings.text("wizard.command.step.no-safe-dir") + fallbackNote,
            detail: strings.text("wizard.command.step.no-safe-dir-detail"),
            primaryButtonTitle: strings.text("wizard.command.action.install"),
            canInstall: true,
            isDone: false,
            skippedByCask: false,
            needsReplaceConfirmation: false,
            confirmationTitle: nil,
            confirmationBody: nil,
            postReplaceHint: nil,
            exportLine: exportLine)
    }
}

// MARK: - Short-command terminal snippet helpers (RFC 0024 section 6.3)

/// Terminal command prefix for a `browxai` invocation: `"browxai"` when `commandOnPath`
/// is true, the quoted packaged wrapper path when available, else `"npx -y browxai"`.
func terminalCommandInvocation(wrapperPath: String?, commandOnPath: Bool) -> String {
    if commandOnPath {
        return commandLinkBinaryName
    }
    if let path = wrapperPath, !path.isEmpty {
        return shellQuote(path)
    }
    return "npx -y \(commandLinkBinaryName)"
}

/// Format a terminal snippet running a `browxai` subcommand (e.g. `["doctor"]`).
func terminalCommandSnippet(
    arguments: [String],
    wrapperPath: String?,
    commandOnPath: Bool
) -> String {
    let base = terminalCommandInvocation(wrapperPath: wrapperPath, commandOnPath: commandOnPath)
    guard !arguments.isEmpty else { return base }
    let renderedArgs = arguments.map { arg -> String in
        let plain = !arg.isEmpty && arg.unicodeScalars.allSatisfy {
            CharacterSet.alphanumerics.contains($0) || "-_./:".unicodeScalars.contains($0)
        }
        return plain ? arg : shellQuote(arg)
    }
    return base + " " + renderedArgs.joined(separator: " ")
}

/// Format a terminal `mcp add` snippet for a CLI client (`claude` or `codex`).
/// Uses the unquoted short form `browxai bridge` when `commandOnPath` is true, and
/// falls back to the shell-quoted absolute `wrapperPath` when false.
func formatTerminalMcpAddSnippet(
    prefix: String,
    wrapperPath: String,
    commandOnPath: Bool
) -> String {
    if commandOnPath {
        let args = mcpBridgeArguments.joined(separator: " ")
        return "\(prefix) -- \(commandLinkBinaryName) \(args)"
    }
    let shellArgs = mcpBridgeArguments.map(shellQuote).joined(separator: " ")
    return "\(prefix) -- \(shellQuote(wrapperPath)) \(shellArgs)"
}

// MARK: - command-link.json schema, strict parser, and canonical encoder

/// Who wrote `command-link.json`.
enum CommandLinkRecordWriter: String, CaseIterable, Equatable {
    case app
    case cli
}

/// Record stored in `~/Library/Application Support/Browxai/command-link.json`
/// beside `setup-record.json` so uninstall only removes links Browxai created.
struct CommandLinkRecord: Equatable {
    let version: Int
    /// Normalized absolute path of the created symlink, e.g. `/Users/ana/.local/bin/browxai`.
    let linkPath: String
    /// Normalized absolute target path the symlink points to.
    let target: String
    let createdBy: CommandLinkRecordWriter
    /// UTC ISO-8601 timestamp (`YYYY-MM-DDTHH:MM:SSZ`).
    let updatedAt: String

    init(
        version: Int = commandLinkRecordVersion,
        linkPath: String,
        target: String,
        createdBy: CommandLinkRecordWriter,
        updatedAt: String
    ) {
        self.version = version
        self.linkPath = linkPath
        self.target = target
        self.createdBy = createdBy
        self.updatedAt = updatedAt
    }
}

enum CommandLinkRecordCheck: Equatable {
    case ok(CommandLinkRecord)
    case malformed(String)
    case invalid(String)
    case unsupportedVersion(String)
}

func commandLinkRecordPath(home: String) -> String {
    (setupRecordDirectory(home: home) as NSString).appendingPathComponent(commandLinkRecordFileName)
}

/// True when `path` is absolute, normalized (no `.`/`..` segments, no repeated or
/// trailing slashes), and contains no ASCII control characters or NUL.
func isNormalizedAbsolutePath(_ path: String) -> Bool {
    guard path.hasPrefix("/"), path.count > 1, !path.hasSuffix("/") else { return false }
    guard !path.contains("//") else { return false }
    for scalar in path.unicodeScalars {
        if scalar.value < 0x20 || scalar.value == 0x7F { return false }
    }
    let parts = path.split(separator: "/")
    guard !parts.isEmpty else { return false }
    for part in parts {
        if part == "." || part == ".." { return false }
    }
    return true
}

private let commandLinkRecordAllowedKeys: Set<String> = [
    "version",
    "linkPath",
    "target",
    "createdBy",
    "updatedAt",
]

/// Strictly parse `command-link.json` bytes with duplicate-key rejection, BOM rejection,
/// strict integer checking, closed key set, and path/timestamp validation.
func parseCommandLinkRecord(_ data: Data) -> CommandLinkRecordCheck {
    guard data.count <= commandLinkRecordMaxBytes else {
        return .invalid("command-link record exceeds \(commandLinkRecordMaxBytes) bytes")
    }
    // Reject UTF-8 BOM (EF BB BF).
    if data.count >= 3 && data[data.startIndex] == 0xEF && data[data.startIndex + 1] == 0xBB
        && data[data.startIndex + 2] == 0xBF
    {
        return .malformed("UTF-8 BOM is not allowed")
    }
    if hasDuplicateJSONObjectKeys(data) {
        return .malformed("duplicate object key")
    }
    guard let parsed = parseJSONValue(data) else {
        return .malformed("not valid JSON")
    }
    guard let root = parsed as? [String: Any] else {
        return .invalid("root is not an object")
    }
    for key in root.keys where !commandLinkRecordAllowedKeys.contains(key) {
        return .invalid("unknown field \"\(key)\"")
    }
    guard let rawVersion = root["version"] as? NSNumber, !isJSONBool(rawVersion) else {
        return .invalid("version is not a whole number")
    }
    let dv = rawVersion.doubleValue
    guard dv.isFinite, dv == floor(dv), abs(dv) <= 9_007_199_254_740_991.0 else {
        return .invalid("version is not a whole number")
    }
    let version = Int(dv)
    if version > commandLinkRecordVersion {
        return .unsupportedVersion(
            "version \(version) is newer than this build reads (\(commandLinkRecordVersion))")
    }
    guard version == commandLinkRecordVersion else {
        return .invalid("version must be \(commandLinkRecordVersion)")
    }
    guard let linkPath = root["linkPath"].flatMap(jsonString),
        isNormalizedAbsolutePath(linkPath),
        (linkPath as NSString).lastPathComponent == commandLinkBinaryName
    else {
        return .invalid("linkPath must be a normalized absolute path ending in /\(commandLinkBinaryName)")
    }
    guard let target = root["target"].flatMap(jsonString),
        isNormalizedAbsolutePath(target)
    else {
        return .invalid("target must be a normalized absolute path")
    }
    guard let createdByRaw = root["createdBy"].flatMap(jsonString),
        let createdBy = CommandLinkRecordWriter(rawValue: createdByRaw)
    else {
        return .invalid("createdBy must be app or cli")
    }
    guard let updatedAt = root["updatedAt"].flatMap(jsonString), isSetupStamp(updatedAt) else {
        return .invalid("updatedAt must be a UTC ISO-8601 second timestamp")
    }
    return .ok(
        CommandLinkRecord(
            version: version,
            linkPath: linkPath,
            target: target,
            createdBy: createdBy,
            updatedAt: updatedAt))
}

/// Deterministic canonical JSON encoding of `CommandLinkRecord` in fixed schema order.
func encodeCommandLinkRecord(_ record: CommandLinkRecord) -> Data {
    let lines = [
        "{",
        "  \"version\": \(record.version),",
        "  \"linkPath\": \(jsonStringLiteral(record.linkPath)),",
        "  \"target\": \(jsonStringLiteral(record.target)),",
        "  \"createdBy\": \(jsonStringLiteral(record.createdBy.rawValue)),",
        "  \"updatedAt\": \(jsonStringLiteral(record.updatedAt))",
        "}",
    ]
    return Data((lines.joined(separator: "\n") + "\n").utf8)
}
