// Read-only detection of MCP clients for Browxai.app, and validation of the client tool a
// connect or remove would run. No file is written here and no process is started.
//
// Rules, each one a fail-closed refusal:
// - A config file is read only if it is a regular file (or a symlink whose realpath is a regular
//   file inside the home directory), owned by the current user, and at most `maxConfigBytes`.
// - A client tool is used only if its realpath is a regular executable owned by the current user
//   or root, not group or world writable, and its directory chain passes `directoryChainVerdict`.
//   The tool's own directory may also be writable by the `admin` group, because Homebrew installs
//   that way and any admin user could replace the tool anyway.

import Darwin
import Foundation

let maxMcpConfigBytes = 8 * 1024 * 1024
private let adminGroupID: gid_t = 80

/// Read a small config file under `home`. Nil when anything about it is off. The file is opened
/// without following a final symlink and checked with `fstat` on the open descriptor, so what is
/// checked is what is read.
func readMcpConfigFile(path: String, home: String, maxBytes: Int = maxMcpConfigBytes) -> Data? {
    var st = stat()
    guard lstat(path, &st) == 0 else { return nil }
    var target = path
    if (st.st_mode & S_IFMT) == S_IFLNK {
        guard let resolved = resolveRealPath(path),
            let realHome = resolveRealPath(home),
            isResolvedPathContained(childPath: resolved, insideBasePath: realHome)
        else { return nil }
        target = resolved
    }
    // O_NONBLOCK: a named pipe at this path must not hang the open; fstat refuses it below.
    let fd = open(target, O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK)
    guard fd >= 0 else { return nil }
    let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
    var opened = stat()
    guard fstat(fd, &opened) == 0, (opened.st_mode & S_IFMT) == S_IFREG, opened.st_uid == getuid(),
        opened.st_size >= 0, Int(opened.st_size) <= maxBytes
    else { return nil }
    guard let data = try? handle.read(upToCount: maxBytes + 1), data.count <= maxBytes else {
        return nil
    }
    return data
}

/// One directory of a chain, as `stat` reports it.
struct ChainDirectory: Equatable {
    let isDirectory: Bool
    let uid: uid_t
    let gid: gid_t
    let mode: mode_t
}

/// What the first directory of a chain, the one that holds the file, may be.
enum ChainLeafRule: Equatable {
    /// Writable by nobody but its owner, sticky or not. Every file the app reads or
    /// writes as its own (settings, the setup record, client configs) sits in one.
    case privateDirectory
    /// Also group-writable by `admin`, the way Homebrew installs its `bin`. Only for
    /// finding a client's command line tool.
    case adminGroupWritable
}

/// The chain rule, on `stat` results from the directory up to the root (`chain[0]`
/// is the directory itself). The same rule as `directoryChainIsTrusted` in
/// src/setup/setup-record-file.ts:
/// - every directory is a directory owned by `uid` or root;
/// - the directory itself is writable by nobody else (`leaf` widens this for a tool's `bin`);
/// - an ancestor writable by others is trusted only when it is sticky (`/tmp`) and the
///   directory below it on the path is owned by `uid` or root, since a sticky directory
///   lets no other writer rename or remove an entry it does not own; or when only its
///   group can write and the group is `admin`, as macOS keeps some system folders.
func directoryChainVerdict(_ chain: [ChainDirectory], uid: uid_t, leaf: ChainLeafRule = .privateDirectory) -> Bool {
    guard !chain.isEmpty else { return false }
    let ownedByMeOrRoot = { (owner: uid_t) in owner == uid || owner == 0 }
    let otherWrite = mode_t(S_IWGRP | S_IWOTH)
    for (index, dir) in chain.enumerated() {
        guard dir.isDirectory, ownedByMeOrRoot(dir.uid) else { return false }
        guard (dir.mode & otherWrite) != 0 else { continue }
        let adminOnly = (dir.mode & mode_t(S_IWOTH)) == 0 && dir.gid == adminGroupID
        if index == 0 {
            if leaf == .adminGroupWritable && adminOnly { continue }
            return false
        }
        let stickyOK = (dir.mode & mode_t(S_ISVTX)) != 0 && ownedByMeOrRoot(chain[index - 1].uid)
        if !stickyOK && !adminOnly { return false }
    }
    return true
}

/// `stat` of `path` and every directory above it, `path` first. Nil when one cannot be read.
func statDirectoryChain(startingAt path: String) -> [ChainDirectory]? {
    var chain: [ChainDirectory] = []
    var current = path
    while true {
        var st = stat()
        guard stat(current, &st) == 0 else { return nil }
        chain.append(ChainDirectory(
            isDirectory: (st.st_mode & S_IFMT) == S_IFDIR, uid: st.st_uid, gid: st.st_gid, mode: st.st_mode))
        if current == "/" { return chain }
        let parent = (current as NSString).deletingLastPathComponent
        current = parent.isEmpty ? "/" : parent
    }
}

/// True when `path` (a resolved directory) and every directory above it pass
/// `directoryChainVerdict`.
func directoryChainIsTrusted(startingAt path: String, leaf: ChainLeafRule = .privateDirectory) -> Bool {
    guard let chain = statDirectoryChain(startingAt: path) else { return false }
    return directoryChainVerdict(chain, uid: getuid(), leaf: leaf)
}

/// A validated client tool: the realpath of the program to run, and the real directory it was
/// found in, which goes first on the child's PATH (an nvm install keeps `node` in that directory
/// while the tool itself resolves into `lib/node_modules`).
struct ClientTool: Equatable {
    let path: String
    let directory: String
}

/// Validate one candidate path as a client tool. Both the realpath of the tool and the real
/// directory of the candidate must pass the ownership and writability rules.
func validateClientBinary(at candidate: String) -> ClientTool? {
    guard let real = resolveRealPath(candidate) else { return nil }
    var st = stat()
    guard stat(real, &st) == 0, (st.st_mode & S_IFMT) == S_IFREG else { return nil }
    guard st.st_uid == getuid() || st.st_uid == 0 else { return nil }
    guard (st.st_mode & (S_IWGRP | S_IWOTH)) == 0 else { return nil }
    guard access(real, X_OK) == 0 else { return nil }
    guard directoryChainIsTrusted(startingAt: (real as NSString).deletingLastPathComponent, leaf: .adminGroupWritable) else {
        return nil
    }
    let candidateDirectory = (candidate as NSString).deletingLastPathComponent
    guard let realDirectory = resolveRealPath(candidateDirectory),
        directoryChainIsTrusted(startingAt: realDirectory, leaf: .adminGroupWritable)
    else { return nil }
    return ClientTool(path: real, directory: realDirectory)
}

/// Find the client's tool in the fixed directory list. The directory the user's shell found it in
/// does not matter; a nvm install is found through `~/.nvm/versions/node`.
func findClientBinary(_ client: McpClient, home: String) -> ClientTool? {
    let nvmRoot = "\(home)/.nvm/versions/node"
    let versions = (try? FileManager.default.contentsOfDirectory(atPath: nvmRoot)) ?? []
    for dir in clientBinaryDirectories(home: home, nodeVersionDirs: versions) {
        if let found = validateClientBinary(at: "\(dir)/\(client.binaryName)") { return found }
    }
    return nil
}

func detectMcpClient(_ client: McpClient, home: String) -> McpClientDetection {
    let tool = findClientBinary(client, home: home)
    let command: String?
    let args: [String]?
    switch client {
    case .claudeCode:
        let data = readMcpConfigFile(path: "\(home)/.claude.json", home: home)
        command = data.flatMap { jsonConfiguredEntry(fromJSON: $0) }
        args = data.flatMap { jsonConfiguredArgs(fromJSON: $0) }
    case .codex:
        let text = readMcpConfigFile(path: "\(home)/.codex/config.toml", home: home)
            .flatMap { String(data: $0, encoding: .utf8) }
        command = text.flatMap { codexConfiguredEntry(fromTOML: $0) }
        args = text.flatMap { codexConfiguredArgs(fromTOML: $0) }
    }
    return McpClientDetection(
        client: client, binaryPath: tool?.path, configuredCommand: command, binaryDirectory: tool?.directory,
        configuredArgs: args)
}

func detectAllMcpClients(home: String = NSHomeDirectory()) -> [McpClientDetection] {
    McpClient.allCases.map { detectMcpClient($0, home: home) }
}

/// The directories after the system ones on a client tool's PATH, without any that somebody
/// other than the user, root or an admin could write to.
func trustedExtraToolDirectories(_ candidates: [String] = mcpExtraToolDirectories) -> [String] {
    candidates.filter { candidate in
        guard let real = resolveRealPath(candidate) else { return false }
        return directoryChainIsTrusted(startingAt: real, leaf: .adminGroupWritable)
    }
}

/// The launcher path an entry may be written with, or why there is none.
enum McpLauncher: Equatable {
    case ready(String)
    case notPackaged
    case notInstalled
    /// Another user owns this copy, or can write to it or its folder.
    case untrustedFolder

    var path: String? {
        if case .ready(let path) = self { return path }
        return nil
    }
}

/// The launcher for an add or update. An entry outlives the click, so the path has to stay this
/// user's: only an app in /Applications or ~/Applications with a trusted directory chain counts.
/// In a shared folder or on a disk image, another user could later put a file at the same path.
/// The signature is not required, so a local build in an Applications folder can connect.
func mcpLauncher(
    appContents: URL, home: String, installedBundles: [String]? = nil
) -> McpLauncher {
    guard resolvedPackagedWrapper(appContents: appContents) != nil else { return .notPackaged }
    switch resolveInstalledAppCommandTarget(
        appBundleURL: appContents.deletingLastPathComponent(), home: home,
        allowedInstallBundles: installedBundles, requireCodeSignature: false)
    {
    case .valid(let wrapper, _):
        // A link in an Applications folder resolves to wherever the app really is.
        let folders = ["/Applications/", (resolveRealPath(home) ?? home) + "/Applications/"]
        guard installedBundles != nil || folders.contains(where: wrapper.hasPrefix) else { return .notInstalled }
        return .ready(wrapper)
    case .refused(.notInstalledLocation):
        return .notInstalled
    case .refused(.untrustedBundleChain):
        return .untrustedFolder
    case .refused:
        return .notPackaged
    }
}

/// The launcher path a client entry should point at: this app's own wrapper, as a realpath that
/// stays inside the app bundle. Nil when the wrapper is missing, not executable or escapes it.
func resolvedPackagedWrapper(appContents: URL) -> String? {
    let wrapper = appContents.appendingPathComponent("Resources/bin/browxai").path
    guard let realWrapper = resolveRealPath(wrapper),
        let realContents = resolveRealPath(appContents.path),
        isResolvedPathContained(childPath: realWrapper, insideBasePath: realContents),
        access(realWrapper, X_OK) == 0
    else { return nil }
    var st = stat()
    guard stat(realWrapper, &st) == 0, (st.st_mode & S_IFMT) == S_IFREG else { return nil }
    return realWrapper
}
