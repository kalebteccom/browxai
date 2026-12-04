// Read-only detection of MCP clients for Browxai.app, and validation of the client tool a
// connect or remove would run. No file is written here and no process is started.
//
// Rules, each one a fail-closed refusal:
// - A config file is read only if it is a regular file (or a symlink whose realpath is a regular
//   file inside the home directory), owned by the current user, and at most `maxConfigBytes`.
// - A client tool is used only if its realpath is a regular executable owned by the current user
//   or root, not group or world writable, and no directory above it is world writable or owned by
//   someone else. A directory writable by the `admin` group is accepted, because Homebrew installs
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
    let fd = open(target, O_RDONLY | O_NOFOLLOW | O_CLOEXEC)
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

/// True when `path` and every directory above it pass the ownership and writability rules.
func directoryChainIsTrusted(startingAt path: String) -> Bool {
    var current = path
    while true {
        var st = stat()
        guard stat(current, &st) == 0, (st.st_mode & S_IFMT) == S_IFDIR else { return false }
        if st.st_uid != getuid() && st.st_uid != 0 { return false }
        if (st.st_mode & S_IWOTH) != 0 && (st.st_mode & S_ISVTX) == 0 { return false }
        if (st.st_mode & S_IWGRP) != 0 && st.st_gid != adminGroupID { return false }
        if current == "/" { return true }
        let parent = (current as NSString).deletingLastPathComponent
        current = parent.isEmpty ? "/" : parent
    }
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
    guard directoryChainIsTrusted(startingAt: (real as NSString).deletingLastPathComponent) else {
        return nil
    }
    let candidateDirectory = (candidate as NSString).deletingLastPathComponent
    guard let realDirectory = resolveRealPath(candidateDirectory),
        directoryChainIsTrusted(startingAt: realDirectory)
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
        command = data.flatMap { claudeConfiguredCommand(fromJSON: $0) }
        args = data.flatMap { jsonConfiguredArgs(fromJSON: $0) }
    case .codex:
        let text = readMcpConfigFile(path: "\(home)/.codex/config.toml", home: home)
            .flatMap { String(data: $0, encoding: .utf8) }
        command = text.flatMap { codexConfiguredCommand(fromTOML: $0) }
        args = text.flatMap { codexConfiguredArgs(fromTOML: $0) }
    }
    return McpClientDetection(
        client: client, binaryPath: tool?.path, configuredCommand: command, binaryDirectory: tool?.directory,
        configuredArgs: args)
}

func detectAllMcpClients(home: String = NSHomeDirectory()) -> [McpClientDetection] {
    McpClient.allCases.map { detectMcpClient($0, home: home) }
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
