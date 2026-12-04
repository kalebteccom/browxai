// Read-only access to the two files the capability settings read (RFC 0020
// section 6, rules W1 and W2). Nothing here writes, creates a directory or
// starts a process.
//
// A file is read only when its directory resolves inside the home directory and
// passes `directoryChainIsTrusted`, and the file itself is a regular file (a
// symlink is refused), owned by the user, at most `maxMcpConfigBytes`, opened
// without following a link and checked again on the open descriptor.

import Darwin
import Foundation

enum CapabilityFileRead: Equatable {
    case absent
    case unreadable(String)
    case bytes(Data)
}

private func readAllBytes(_ fd: Int32, maxBytes: Int) -> Data? {
    var out = Data()
    var buffer = [UInt8](repeating: 0, count: 64 * 1024)
    while true {
        let n = read(fd, &buffer, buffer.count)
        if n < 0 {
            if errno == EINTR { continue }
            return nil
        }
        if n == 0 { return out }
        out.append(contentsOf: buffer[0..<n])
        if out.count > maxBytes { return nil }
    }
}

/// Read one settings file under the W1 and W2 rules.
func readCapabilityFile(path: String, home: String, maxBytes: Int = maxMcpConfigBytes) -> CapabilityFileRead {
    let directory = (path as NSString).deletingLastPathComponent
    let name = (path as NSString).lastPathComponent
    var st = stat()
    if lstat(path, &st) != 0 {
        return errno == ENOENT || errno == ENOTDIR ? .absent : .unreadable("The file could not be checked.")
    }
    guard let realDirectory = resolveRealPath(directory), let realHome = resolveRealPath(home),
        isResolvedPathContained(childPath: realDirectory, insideBasePath: realHome)
    else { return .unreadable("The file is outside your home folder, so it was left alone.") }
    guard directoryChainIsTrusted(startingAt: realDirectory) else {
        return .unreadable("The folder that holds the file can be changed by other users, so it was left alone.")
    }
    guard (st.st_mode & S_IFMT) == S_IFREG else {
        return .unreadable("The file is a link or not a plain file, so it was left alone.")
    }
    guard st.st_uid == getuid(), st.st_size >= 0, Int(st.st_size) <= maxBytes else {
        return .unreadable("The file could not be read safely, so it was left alone.")
    }
    let fd = open(realDirectory + "/" + name, O_RDONLY | O_NOFOLLOW | O_CLOEXEC)
    guard fd >= 0 else { return .unreadable("The file could not be opened.") }
    defer { close(fd) }
    var opened = stat()
    guard fstat(fd, &opened) == 0, (opened.st_mode & S_IFMT) == S_IFREG, opened.st_uid == getuid(),
        let data = readAllBytes(fd, maxBytes: maxBytes)
    else { return .unreadable("The file could not be read safely, so it was left alone.") }
    return .bytes(data)
}

// MARK: - The settings file

enum DaemonSettingsState: Equatable {
    /// No file: the launcher passes on only what it inherited.
    case absent
    case unreadable(String)
    case invalid(DaemonSettingsError)
    case valid(DaemonSettings)
}

func daemonSettingsPath(home: String) -> String {
    home + "/" + daemonSettingsRelativePath
}

/// The state of the settings file from what `readCapabilityFile` returned. Pure.
func daemonSettingsState(_ read: CapabilityFileRead) -> DaemonSettingsState {
    switch read {
    case .absent: return .absent
    case .unreadable(let why): return .unreadable(why)
    case .bytes(let data):
        switch parseDaemonSettings(data) {
        case .success(let settings): return .valid(settings)
        case .failure(let error): return .invalid(error)
        }
    }
}

func readDaemonSettings(home: String = NSHomeDirectory()) -> DaemonSettingsState {
    daemonSettingsState(readCapabilityFile(path: daemonSettingsPath(home: home), home: home))
}

// MARK: - The workspace config.json

enum SavedConfigState: Equatable {
    /// No config.json: nothing narrows the ceiling.
    case absent
    case unreadable(String)
    /// The daemon will not start on this file.
    case malformed(ConfigShapeError)
    case parsed(SavedCapabilityLists)
}

/// The workspace root `resolveWorkspace()` picks: BROWX_WORKSPACE with a leading
/// `~` expanded, else `~/.browxai`. A relative BROWX_WORKSPACE depends on the
/// daemon's working directory, so it is not guessed at here.
func capabilityWorkspacePath(environment: [String: String], home: String) -> String? {
    guard let raw = environment["BROWX_WORKSPACE"]?.trimmingCharacters(in: .whitespacesAndNewlines),
        !raw.isEmpty
    else { return home + "/.browxai" }
    if raw == "~" { return home }
    if raw.hasPrefix("~/") { return home + String(raw.dropFirst(1)) }
    return raw.hasPrefix("/") ? raw : nil
}

/// The state of `config.json` from what `readCapabilityFile` returned. Pure.
func savedConfigState(_ read: CapabilityFileRead) -> SavedConfigState {
    switch read {
    case .absent: return .absent
    case .unreadable(let why): return .unreadable(why)
    case .bytes(let data):
        switch parseSavedConfig(data) {
        case .success(let lists): return .parsed(lists)
        case .failure(let error): return .malformed(error)
        }
    }
}

func readSavedConfig(workspace: String, home: String = NSHomeDirectory()) -> SavedConfigState {
    savedConfigState(readCapabilityFile(path: workspace + "/config.json", home: home))
}
