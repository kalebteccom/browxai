// Safe filesystem and login-shell I/O for the app's "Command line tool" step
// (RFC 0024 section 9). Pure decision rules live in status-command-link-model.swift.
//
// Security boundaries enforced here:
// - Login-shell PATH probe validates `$SHELL` against `/etc/shells` (and verifies
//   the executable is a non-group/world-writable regular file owned by the user or
//   root under a trusted directory chain), runs `<shell> -l -c 'printf %s "$PATH"'`
//   with NO interactive flags, null stdin/stderr, minimal stripped env, a bounded
//   64 KiB stdout cap, and a strict 3-second timeout (`SIGKILL` on timeout).
// - Directory writes walk every component from `/` via `lstat`, open the target
//   directory with `O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC`, re-check
//   `fstat` and `faccessat` on the opened descriptor, and perform every link
//   inspection and mutation strictly through `dirfd` (`fstatat`, `readlinkat`,
//   `symlinkat`, `renameat`, `unlinkat`). Never `sudo`, never regular file copy,
//   never overwrite a regular file or foreign symlink.
// - `command-link.json` is written beside `setup-record.json` via W1-W4 atomic
//   temp file (`O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC`, mode `0600`, `fstat`,
//   `fsync`, `rename`) and read through a hardened descriptor check refusing
//   symlinks, hardlinks (`st_nlink > 1`), wider modes, and untrusted directories.

import Darwin
import Foundation

let commandLinkMaxLoginPathBytes = 64 * 1024
let commandLinkDefaultShellTimeout: TimeInterval = 3.0
let commandLinkDefaultFallbackPath = "/usr/bin:/bin:/usr/sbin:/sbin"
private let commandLinkExpectedAppBundleID = "com.kalebtec.browxai"
private let commandLinkMaxEtcShellsBytes = 64 * 1024

// MARK: - Login-shell PATH probe

struct LoginShellPathProbe: Equatable {
    let pathValue: String
    /// True when the login-shell probe could not be used and launchd PATH was used instead.
    let usedFallbackPath: Bool
    /// Validated shell executable path used, or nil on fallback before exec.
    let shellUsed: String?
    /// Value-free reason code when `usedFallbackPath == true`, else nil.
    let fallbackReason: String?
}

private let commandLinkFallbackAllowedShells: Set<String> = [
    "/bin/zsh",
    "/bin/bash",
    "/bin/sh",
    "/usr/bin/zsh",
    "/usr/bin/bash",
    "/opt/homebrew/bin/zsh",
    "/opt/homebrew/bin/bash",
]

/// Read non-comment shell paths listed in `/etc/shells` (or a test override).
private func readAllowedShells(at path: String) -> Set<String>? {
    let fd = open(path, O_RDONLY | O_CLOEXEC)
    guard fd >= 0 else { return nil }
    defer { close(fd) }
    var st = stat()
    guard fstat(fd, &st) == 0, (st.st_mode & S_IFMT) == S_IFREG,
        st.st_size >= 0, Int(st.st_size) <= commandLinkMaxEtcShellsBytes
    else { return nil }
    var data = Data()
    var buf = [UInt8](repeating: 0, count: 4096)
    while true {
        let n = read(fd, &buf, buf.count)
        if n < 0 {
            if errno == EINTR { continue }
            return nil
        }
        if n == 0 { break }
        data.append(contentsOf: buf[0..<n])
        if data.count > commandLinkMaxEtcShellsBytes { return nil }
    }
    guard let text = String(data: data, encoding: .utf8) else { return nil }
    var shells = Set<String>()
    for rawLine in text.components(separatedBy: .newlines) {
        let line = rawLine.trimmingCharacters(in: .whitespacesAndNewlines)
        if line.isEmpty || line.hasPrefix("#") { continue }
        if isNormalizedAbsolutePath(line) {
            shells.insert(line)
        }
    }
    return shells
}

/// Validate a candidate login shell path before executing it. Returns the resolved
/// executable path when safe, or nil when untrusted.
func validateLoginShell(_ shellPath: String, etcShellsPath: String = "/etc/shells") -> String? {
    guard isNormalizedAbsolutePath(shellPath) else { return nil }
    guard let realShell = resolveRealPath(shellPath) else { return nil }

    if let listed = readAllowedShells(at: etcShellsPath) {
        guard listed.contains(shellPath) || listed.contains(realShell) else { return nil }
    } else {
        guard commandLinkFallbackAllowedShells.contains(shellPath)
            || commandLinkFallbackAllowedShells.contains(realShell)
        else { return nil }
    }

    var st = stat()
    guard stat(realShell, &st) == 0, (st.st_mode & S_IFMT) == S_IFREG else { return nil }
    let me = getuid()
    guard st.st_uid == me || st.st_uid == 0 else { return nil }
    guard (st.st_mode & mode_t(S_IWGRP | S_IWOTH)) == 0 else { return nil }
    guard access(realShell, X_OK) == 0 else { return nil }

    let realDir = (realShell as NSString).deletingLastPathComponent
    guard directoryChainIsTrusted(startingAt: realDir, leaf: .adminGroupWritable) else { return nil }
    let rawDir = (shellPath as NSString).deletingLastPathComponent
    guard let resolvedRawDir = resolveRealPath(rawDir),
        directoryChainIsTrusted(startingAt: resolvedRawDir, leaf: .adminGroupWritable)
    else { return nil }

    return realShell
}

private final class BoundedOutputBox {
    var data = Data()
    var overflow = false
}

/// Read the user's login-shell `PATH` safely with no interactive flags and a strict
/// timeout. Falls back to `environment["PATH"]` (launchd PATH) on any refusal,
/// non-zero exit, malformed output, or timeout.
func probeLoginShellPath(
    environment: [String: String] = ProcessInfo.processInfo.environment,
    home: String = NSHomeDirectory(),
    user: String = NSUserName(),
    etcShellsPath: String = "/etc/shells",
    timeout: TimeInterval = commandLinkDefaultShellTimeout
) -> LoginShellPathProbe {
    let fallbackPath: String = {
        if let raw = environment["PATH"], !raw.isEmpty { return raw }
        return commandLinkDefaultFallbackPath
    }()
    func fallback(_ reason: String, shell: String? = nil) -> LoginShellPathProbe {
        LoginShellPathProbe(
            pathValue: fallbackPath,
            usedFallbackPath: true,
            shellUsed: shell,
            fallbackReason: reason)
    }

    let candidateShell = environment["SHELL"] ?? "/bin/zsh"
    guard let validatedShell = validateLoginShell(candidateShell, etcShellsPath: etcShellsPath) else {
        return fallback("untrusted-shell")
    }

    let process = Process()
    process.executableURL = URL(fileURLWithPath: validatedShell)
    // Non-interactive login shell only (`-l -c`, never `-i`).
    process.arguments = ["-l", "-c", #"printf %s "$PATH""#]
    process.environment = [
        "HOME": home,
        "USER": user,
        "LOGNAME": user,
        "TERM": "dumb",
    ]
    if isNormalizedAbsolutePath(home) {
        process.currentDirectoryURL = URL(fileURLWithPath: home)
    }
    process.standardInput = FileHandle.nullDevice
    process.standardError = FileHandle.nullDevice

    let pipe = Pipe()
    process.standardOutput = pipe
    let done = DispatchSemaphore(value: 0)
    process.terminationHandler = { _ in done.signal() }

    do {
        try process.run()
    } catch {
        return fallback("spawn-failed", shell: validatedShell)
    }

    let box = BoundedOutputBox()
    let readDone = DispatchSemaphore(value: 0)
    let readHandle = pipe.fileHandleForReading
    let pid = process.processIdentifier
    DispatchQueue.global(qos: .utility).async {
        while true {
            let chunk = readHandle.availableData
            if chunk.isEmpty { break }
            if box.data.count + chunk.count > commandLinkMaxLoginPathBytes {
                box.overflow = true
                kill(pid, SIGKILL)
                break
            }
            box.data.append(chunk)
        }
        try? readHandle.close()
        readDone.signal()
    }

    if done.wait(timeout: .now() + timeout) == .timedOut {
        kill(pid, SIGKILL)
        _ = done.wait(timeout: .now() + 0.5)
        _ = readDone.wait(timeout: .now() + 0.5)
        return fallback("timeout", shell: validatedShell)
    }
    _ = readDone.wait(timeout: .now() + 0.5)

    if box.overflow {
        return fallback("output-too-large", shell: validatedShell)
    }
    guard process.terminationReason == .exit && process.terminationStatus == 0 else {
        return fallback("nonzero-exit", shell: validatedShell)
    }
    guard !box.data.isEmpty,
        let text = String(data: box.data, encoding: .utf8),
        !text.isEmpty
    else {
        return fallback("empty-output", shell: validatedShell)
    }
    if text.contains("\0") || text.contains("\n") || text.contains("\r") {
        return fallback("invalid-output", shell: validatedShell)
    }
    return LoginShellPathProbe(
        pathValue: text,
        usedFallbackPath: false,
        shellUsed: validatedShell,
        fallbackReason: nil)
}

// MARK: - Directory, ancestor, target, and cask probing

/// Return true when `bundlePath/Contents/Info.plist` is a regular file (no symlink
/// escape) whose `CFBundleIdentifier` equals `com.kalebtec.browxai`.
private func bundleHasBrowxaiIdentifier(at bundlePath: String) -> Bool {
    guard let realBundle = resolveRealPath(bundlePath) else { return false }
    let contentsDir = realBundle + "/Contents"
    var contentsStat = stat()
    guard lstat(contentsDir, &contentsStat) == 0, (contentsStat.st_mode & S_IFMT) == S_IFDIR else {
        return false
    }
    let plistPath = contentsDir + "/Info.plist"
    var st = stat()
    guard lstat(plistPath, &st) == 0, (st.st_mode & S_IFMT) == S_IFREG else { return false }
    let fd = open(plistPath, O_RDONLY | O_NOFOLLOW | O_CLOEXEC)
    guard fd >= 0 else { return false }
    defer { close(fd) }
    var opened = stat()
    guard fstat(fd, &opened) == 0, (opened.st_mode & S_IFMT) == S_IFREG,
        opened.st_size > 0, Int(opened.st_size) <= 256 * 1024
    else { return false }
    let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: false)
    guard let data = try? handle.read(upToCount: 256 * 1024 + 1), data.count <= 256 * 1024 else {
        return false
    }
    guard let plist = try? PropertyListSerialization.propertyList(
        from: data, options: [], format: nil) as? [String: Any],
        let bundleID = plist["CFBundleIdentifier"] as? String
    else { return false }
    return bundleID == commandLinkExpectedAppBundleID
}

/// True when `target` is a recognised Browxai install target. For an existing `.app`
/// wrapper, also verifies `CFBundleIdentifier == com.kalebtec.browxai`.
func isRecognisedBrowxaiLinkTarget(
    _ target: String,
    targetExists: Bool,
    resolvedTarget: String? = nil,
    runtimeDirs: [String] = []
) -> Bool {
    if targetExists {
        let candidate = resolvedTarget ?? target
        if let bundle = browxaiAppBundlePath(forWrapperTarget: candidate)
            ?? browxaiAppBundlePath(forWrapperTarget: target)
        {
            return bundleHasBrowxaiIdentifier(at: bundle)
        }
    }
    return isBrowxaiLinkTarget(target, runtimeDirs: runtimeDirs)
}

private func ownerOfStat(_ st: stat, uid: uid_t) -> CommandLinkDirOwner {
    if st.st_uid == uid { return .user }
    if st.st_uid == 0 { return .root }
    return .other
}

/// True when any ancestor of `resolvedDir` can be modified by another non-root user.
/// Matches `ancestorWritableByOther` in `src/cli/doctor-command-link.ts`.
func isAncestorWritableByOther(resolvedDir: String, uid: uid_t = getuid()) -> Bool {
    var child = stat()
    guard stat(resolvedDir, &child) == 0 else { return true }
    var current = (resolvedDir as NSString).deletingLastPathComponent
    if current.isEmpty { current = "/" }
    let ownedByMeOrRoot = { (owner: uid_t) in owner == uid || owner == 0 }
    while true {
        var st = stat()
        guard stat(current, &st) == 0 else { return true }
        if !ownedByMeOrRoot(st.st_uid) { return true }
        if (st.st_mode & mode_t(S_IWGRP | S_IWOTH)) != 0 {
            let stickyOK = (st.st_mode & mode_t(S_ISVTX)) != 0 && ownedByMeOrRoot(child.st_uid)
            if !stickyOK { return true }
        }
        if current == "/" { return false }
        let parent = (current as NSString).deletingLastPathComponent
        let next = parent.isEmpty ? "/" : parent
        if next == current { return false }
        child = st
        current = next
    }
}

private func readSymlinkRaw(at path: String) -> String? {
    var buf = [CChar](repeating: 0, count: Int(PATH_MAX) + 1)
    let len = readlink(path, &buf, buf.count - 1)
    guard len > 0 else { return nil }
    buf[len] = 0
    return String(cString: buf)
}

private func readSymlinkAtRaw(dirfd: Int32, name: String) -> String? {
    var buf = [CChar](repeating: 0, count: Int(PATH_MAX) + 1)
    let len = readlinkat(dirfd, name, &buf, buf.count - 1)
    guard len > 0 else { return nil }
    buf[len] = 0
    return String(cString: buf)
}

/// Lexically normalize an absolute POSIX path without stripping `/private` or
/// querying the filesystem (unlike `NSString.standardizingPath`).
private func normalizePosixAbsolutePath(_ path: String) -> String {
    var stack: [Substring] = []
    for part in path.split(separator: "/", omittingEmptySubsequences: true) {
        if part == "." { continue }
        if part == ".." {
            if !stack.isEmpty { stack.removeLast() }
            continue
        }
        stack.append(part)
    }
    return "/" + stack.joined(separator: "/")
}

private func resolveLinkTargetAbsolute(dir: String, raw: String) -> String {
    if raw.hasPrefix("/") {
        return normalizePosixAbsolutePath(raw)
    }
    let joined = dir == "/" ? "/" + raw : dir + "/" + raw
    return normalizePosixAbsolutePath(joined)
}

private func probeCommandAt(
    dir: String,
    ownRealPaths: [String],
    runtimeDirs: [String]
) -> CommandAtEntry {
    let full = (dir as NSString).appendingPathComponent(commandLinkBinaryName)
    var st = stat()
    guard lstat(full, &st) == 0 else { return .none }
    guard (st.st_mode & S_IFMT) == S_IFLNK else { return .file }
    guard let raw = readSymlinkRaw(at: full) else { return .file }
    let absTarget = resolveLinkTargetAbsolute(dir: dir, raw: raw)

    var targetStat = stat()
    let targetExists = stat(full, &targetStat) == 0
    let targetReal = targetExists ? (resolveRealPath(full) ?? absTarget) : absTarget

    let kind: CommandLinkTargetKind
    if (targetExists && ownRealPaths.contains(targetReal)) || ownRealPaths.contains(absTarget) {
        kind = .this
    } else if isRecognisedBrowxaiLinkTarget(
        absTarget, targetExists: targetExists, resolvedTarget: targetReal, runtimeDirs: runtimeDirs)
    {
        kind = .browxai
    } else {
        kind = .foreign
    }
    return .link(target: absTarget, targetExists: targetExists, targetKind: kind)
}

private func defaultHomebrewBinDirs() -> Set<String> {
    var dirs: Set<String> = ["/opt/homebrew/bin"]
    var st = stat()
    if lstat("/usr/local/Homebrew", &st) == 0 && (st.st_mode & S_IFMT) == S_IFDIR {
        dirs.insert("/usr/local/bin")
    }
    return dirs
}

/// True when a Homebrew cask installation directory for `browxai` exists.
func detectHomebrewCaskManaged(
    caskroomRoots: [String] = ["/opt/homebrew/Caskroom/browxai", "/usr/local/Caskroom/browxai"]
) -> Bool {
    for root in caskroomRoots {
        var st = stat()
        if lstat(root, &st) == 0 && (st.st_mode & S_IFMT) == S_IFDIR {
            return true
        }
    }
    return false
}

/// Probe every entry of `pathValue` into a `CommandLinkInput` ready for `decideCommandLink`.
func probeCommandLinkInput(
    pathValue: String,
    home: String,
    ownRealPaths: [String],
    workspace: String? = nil,
    bundle: String? = nil,
    caskManaged: Bool? = nil,
    runtimeDirs: [String] = [],
    homebrewBins: Set<String>? = nil
) -> CommandLinkInput {
    let me = getuid()
    let brewDirs = homebrewBins ?? defaultHomebrewBinDirs()
    let rawEntries = pathValue.split(separator: ":", omittingEmptySubsequences: false).map(String.init)
    let realHome = resolveRealPath(home) ?? home
    let realWorkspace = workspace.map { resolveRealPath($0) ?? $0 }
    let realBundle = bundle.map { resolveRealPath($0) ?? $0 }

    let entries: [PathEntryFacts] = rawEntries.map { entry in
        if entry.isEmpty || !entry.hasPrefix("/") {
            return PathEntryFacts(
                entry: entry, exists: false, isDirectory: false, resolved: entry,
                owner: .other, mode: 0, writable: false, ancestorWritableByOther: false,
                homebrewBin: false, command: .none)
        }
        var st = stat()
        guard stat(entry, &st) == 0 else {
            return PathEntryFacts(
                entry: entry, exists: false, isDirectory: false, resolved: entry,
                owner: .other, mode: 0, writable: false, ancestorWritableByOther: false,
                homebrewBin: brewDirs.contains(entry), command: .none)
        }
        let resolved = resolveRealPath(entry) ?? entry
        guard (st.st_mode & S_IFMT) == S_IFDIR else {
            return PathEntryFacts(
                entry: entry, exists: true, isDirectory: false, resolved: resolved,
                owner: ownerOfStat(st, uid: me), mode: Int(st.st_mode & 0o777),
                writable: false, ancestorWritableByOther: false,
                homebrewBin: false, command: .none)
        }
        return PathEntryFacts(
            entry: entry,
            exists: true,
            isDirectory: true,
            resolved: resolved,
            owner: ownerOfStat(st, uid: me),
            mode: Int(st.st_mode & 0o777),
            writable: access(resolved, W_OK) == 0,
            ancestorWritableByOther: isAncestorWritableByOther(resolvedDir: resolved, uid: me),
            homebrewBin: brewDirs.contains(resolved) || brewDirs.contains(entry),
            command: probeCommandAt(dir: resolved, ownRealPaths: ownRealPaths, runtimeDirs: runtimeDirs))
    }

    return CommandLinkInput(
        entries: entries,
        home: realHome,
        workspace: realWorkspace,
        bundle: realBundle,
        caskManaged: caskManaged ?? detectHomebrewCaskManaged())
}

// MARK: - Descriptor-checked symlink writer (RFC 0024 section 9)

struct CommandLinkWriteRequest: Equatable {
    /// Real normalized path of the target directory chosen by `decideCommandLink`.
    let dir: String
    /// Absolute normalized path the symlink points to.
    let target: String
    /// For `replace`: exact target observed by `decideCommandLink`.
    var replaceTarget: String? = nil
    /// Additional runtime directories recognized as Browxai installs.
    var runtimeDirs: [String] = []
}

enum CommandLinkWriteOutcome: String, Equatable {
    case created
    case replaced
    case unchanged
}

/// Refusal codes matching `CommandLinkRefusal` in `src/setup/command-link-write.ts`.
enum CommandLinkWriteRefusal: String, Error, Equatable {
    case relativePath = "relative-path"
    case missing = "missing"
    case notDirectory = "not-directory"
    case symlinkInPath = "symlink-in-path"
    case otherOwner = "other-owner"
    case groupWritable = "group-writable"
    case worldWritable = "world-writable"
    case ancestorWritable = "ancestor-writable"
    case notWritable = "not-writable"
    case directoryChanged = "directory-changed"
    case notALink = "not-a-link"
    case foreignLink = "foreign-link"
    case changedSinceDecision = "changed-since-decision"
    case ioError = "io-error"
}

enum CommandLinkWriteResult: Equatable {
    case ok(outcome: CommandLinkWriteOutcome, path: String)
    case refused(refusal: CommandLinkWriteRefusal, path: String)
}

private func checkTargetDirectoryStat(_ st: stat, uid: uid_t) -> CommandLinkWriteRefusal? {
    guard (st.st_mode & S_IFMT) == S_IFDIR else { return .notDirectory }
    guard st.st_uid == uid || st.st_uid == 0 else { return .otherOwner }
    if (st.st_mode & mode_t(S_IWOTH)) != 0 { return .worldWritable }
    if (st.st_mode & mode_t(S_IWGRP)) != 0 { return .groupWritable }
    return nil
}

private func sameDirectoryStat(_ a: stat, _ b: stat) -> Bool {
    a.st_dev == b.st_dev && a.st_ino == b.st_ino && a.st_uid == b.st_uid && a.st_mode == b.st_mode
}

/// Walk `/` down to `dir` via `lstat` on every component without following symlinks.
private func walkSafeCommandDirectoryChain(_ dir: String, uid: uid_t) -> Result<stat, CommandLinkWriteRefusal> {
    var chain: [String] = []
    var current = dir
    while true {
        chain.append(current)
        if current == "/" { break }
        let parent = (current as NSString).deletingLastPathComponent
        current = parent.isEmpty ? "/" : parent
    }
    chain.reverse()

    var stats: [stat] = []
    stats.reserveCapacity(chain.count)
    for component in chain {
        var st = stat()
        if lstat(component, &st) != 0 {
            return .failure(errno == ENOENT ? .missing : .ioError)
        }
        let kind = st.st_mode & S_IFMT
        if kind == S_IFLNK { return .failure(.symlinkInPath) }
        if kind != S_IFDIR { return .failure(.notDirectory) }
        stats.append(st)
    }
    guard let own = stats.popLast() else { return .failure(.missing) }
    let ownedByMeOrRoot = { (owner: uid_t) in owner == uid || owner == 0 }
    for (idx, st) in stats.enumerated() {
        guard ownedByMeOrRoot(st.st_uid) else { return .failure(.ancestorWritable) }
        if (st.st_mode & mode_t(S_IWGRP | S_IWOTH)) == 0 { continue }
        let child = idx + 1 < stats.count ? stats[idx + 1] : own
        let stickyOK = (st.st_mode & mode_t(S_ISVTX)) != 0 && ownedByMeOrRoot(child.st_uid)
        if !stickyOK { return .failure(.ancestorWritable) }
    }
    if let refusal = checkTargetDirectoryStat(own, uid: uid) {
        return .failure(refusal)
    }
    return .success(own)
}

private func commandLinkRandomHex() -> String {
    var bytes = [UInt8](repeating: 0, count: 6)
    arc4random_buf(&bytes, bytes.count)
    return bytes.map { String(format: "%02x", $0) }.joined()
}

/// Create or atomically replace `<dir>/browxai` through a descriptor-checked directory
/// handle (`O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC`) using `*at` syscalls.
func writeCommandLink(_ req: CommandLinkWriteRequest) -> CommandLinkWriteResult {
    let linkPath = (req.dir as NSString).appendingPathComponent(commandLinkBinaryName)
    guard isNormalizedAbsolutePath(req.dir), isNormalizedAbsolutePath(req.target) else {
        return .refused(refusal: .relativePath, path: linkPath)
    }
    let me = getuid()
    let walked: stat
    switch walkSafeCommandDirectoryChain(req.dir, uid: me) {
    case .success(let st): walked = st
    case .failure(let refusal): return .refused(refusal: refusal, path: linkPath)
    }

    let dirfd = open(req.dir, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
    guard dirfd >= 0 else {
        switch errno {
        case ELOOP: return .refused(refusal: .symlinkInPath, path: linkPath)
        case ENOTDIR: return .refused(refusal: .notDirectory, path: linkPath)
        case ENOENT: return .refused(refusal: .missing, path: linkPath)
        case EACCES, EPERM: return .refused(refusal: .notWritable, path: linkPath)
        default: return .refused(refusal: .ioError, path: linkPath)
        }
    }
    defer { close(dirfd) }

    var fdStat = stat()
    guard fstat(dirfd, &fdStat) == 0 else {
        return .refused(refusal: .ioError, path: linkPath)
    }
    guard sameDirectoryStat(fdStat, walked) else {
        return .refused(refusal: .directoryChanged, path: linkPath)
    }
    if let refusal = checkTargetDirectoryStat(fdStat, uid: me) {
        return .refused(refusal: refusal, path: linkPath)
    }
    // Check writable without escalation via the open directory descriptor.
    let ownerBitWritable = (me == 0) || (fdStat.st_uid == me && (fdStat.st_mode & mode_t(S_IWUSR)) != 0)
    guard ownerBitWritable, faccessat(dirfd, ".", W_OK, 0) == 0 else {
        return .refused(refusal: .notWritable, path: linkPath)
    }

    var entryStat = stat()
    let statRc = fstatat(dirfd, commandLinkBinaryName, &entryStat, AT_SYMLINK_NOFOLLOW)
    if statRc != 0 {
        guard errno == ENOENT else {
            return .refused(refusal: .ioError, path: linkPath)
        }
        if req.replaceTarget != nil {
            return .refused(refusal: .changedSinceDecision, path: linkPath)
        }
        if symlinkat(req.target, dirfd, commandLinkBinaryName) != 0 {
            switch errno {
            case EEXIST: return .refused(refusal: .changedSinceDecision, path: linkPath)
            case EACCES, EPERM: return .refused(refusal: .notWritable, path: linkPath)
            default: return .refused(refusal: .ioError, path: linkPath)
            }
        }
        fsync(dirfd)
        return .ok(outcome: .created, path: linkPath)
    }

    // Existing entry must still be a symlink (never overwrite a regular file or directory).
    guard (entryStat.st_mode & S_IFMT) == S_IFLNK else {
        return .refused(refusal: .notALink, path: linkPath)
    }
    guard let rawTarget = readSymlinkAtRaw(dirfd: dirfd, name: commandLinkBinaryName) else {
        return .refused(refusal: .ioError, path: linkPath)
    }
    let current = resolveLinkTargetAbsolute(dir: req.dir, raw: rawTarget)
    if current == req.target {
        return .ok(outcome: .unchanged, path: linkPath)
    }

    var currentTargetStat = stat()
    let currentExists = stat(current, &currentTargetStat) == 0
    let currentResolved = currentExists ? (resolveRealPath(current) ?? current) : current
    guard isRecognisedBrowxaiLinkTarget(
        current, targetExists: currentExists, resolvedTarget: currentResolved, runtimeDirs: req.runtimeDirs)
    else {
        return .refused(refusal: .foreignLink, path: linkPath)
    }
    guard let expectedOld = req.replaceTarget, current == expectedOld else {
        return .refused(refusal: .changedSinceDecision, path: linkPath)
    }

    // Atomic replace through dirfd: symlinkat temp name, re-verify target entry, renameat.
    var tempName = ""
    var createdTemp = false
    for _ in 0..<6 {
        let candidate = ".\(commandLinkBinaryName)-link-tmp-\(commandLinkRandomHex())"
        if symlinkat(req.target, dirfd, candidate) == 0 {
            tempName = candidate
            createdTemp = true
            break
        }
        if errno == EEXIST { continue }
        if errno == EACCES || errno == EPERM {
            return .refused(refusal: .notWritable, path: linkPath)
        }
        return .refused(refusal: .ioError, path: linkPath)
    }
    guard createdTemp else {
        return .refused(refusal: .ioError, path: linkPath)
    }

    var recheckStat = stat()
    guard fstatat(dirfd, commandLinkBinaryName, &recheckStat, AT_SYMLINK_NOFOLLOW) == 0,
        (recheckStat.st_mode & S_IFMT) == S_IFLNK,
        recheckStat.st_dev == entryStat.st_dev,
        recheckStat.st_ino == entryStat.st_ino
    else {
        unlinkat(dirfd, tempName, 0)
        return .refused(refusal: .changedSinceDecision, path: linkPath)
    }

    if renameat(dirfd, tempName, dirfd, commandLinkBinaryName) != 0 {
        let err = errno
        unlinkat(dirfd, tempName, 0)
        if err == EACCES || err == EPERM {
            return .refused(refusal: .notWritable, path: linkPath)
        }
        return .refused(refusal: .ioError, path: linkPath)
    }
    fsync(dirfd)
    return .ok(outcome: .replaced, path: linkPath)
}

/// Safely ensure `~/.local/bin` exists (mode `0755`, refusing any symlink escape or
/// unsafe ownership) and write the fallback command link there. Only call when the
/// user explicitly triggers fallback installation after `.noSafeDirectory`.
func writeFallbackCommandLink(
    home: String = NSHomeDirectory(),
    target: String,
    runtimeDirs: [String] = []
) -> CommandLinkWriteResult {
    let fallbackBin = (home as NSString).appendingPathComponent(".local/bin")
    let linkPath = (fallbackBin as NSString).appendingPathComponent(commandLinkBinaryName)
    let me = getuid()
    guard let realHome = resolveRealPath(home),
        isNormalizedAbsolutePath(realHome)
    else {
        return .refused(refusal: .missing, path: linkPath)
    }
    var homeStat = stat()
    guard lstat(realHome, &homeStat) == 0,
        (homeStat.st_mode & S_IFMT) == S_IFDIR,
        homeStat.st_uid == me
    else {
        return .refused(refusal: .otherOwner, path: linkPath)
    }
    if case .failure(let refusal) = walkSafeCommandDirectoryChain(realHome, uid: me) {
        return .refused(refusal: refusal, path: linkPath)
    }

    let localDir = realHome + "/.local"
    let binDir = localDir + "/bin"
    for dir in [localDir, binDir] {
        var st = stat()
        if lstat(dir, &st) != 0 {
            guard errno == ENOENT else {
                return .refused(refusal: .ioError, path: linkPath)
            }
            guard mkdir(dir, 0o755) == 0 || errno == EEXIST else {
                return .refused(refusal: (errno == EACCES || errno == EPERM) ? .notWritable : .ioError, path: linkPath)
            }
            guard lstat(dir, &st) == 0 else {
                return .refused(refusal: .ioError, path: linkPath)
            }
            if (st.st_mode & S_IFMT) == S_IFDIR && st.st_uid == me {
                _ = chmod(dir, 0o755)
                guard lstat(dir, &st) == 0 else {
                    return .refused(refusal: .ioError, path: linkPath)
                }
            }
        }
        let kind = st.st_mode & S_IFMT
        if kind == S_IFLNK { return .refused(refusal: .symlinkInPath, path: linkPath) }
        if kind != S_IFDIR { return .refused(refusal: .notDirectory, path: linkPath) }
        if let refusal = checkTargetDirectoryStat(st, uid: me) {
            return .refused(refusal: refusal, path: linkPath)
        }
    }

    return writeCommandLink(
        CommandLinkWriteRequest(dir: binDir, target: target, replaceTarget: nil, runtimeDirs: runtimeDirs))
}

// MARK: - command-link.json W1-W4 safe reader and writer

enum CommandLinkRecordWriteResult: Equatable {
    case written(CommandLinkRecord)
    case refused(code: String)
}

enum CommandLinkRecordReadRefusal: String, Equatable {
    case untrustedDirectory = "untrusted-directory"
    case symlink = "symlink"
    case notRegular = "not-regular"
    case otherOwner = "other-owner"
    case hardlink = "hardlink"
    case tooLarge = "too-large"
    case permissions = "permissions"
    case unreadable = "unreadable"
    case malformed = "malformed"
    case invalid = "invalid"
    case unsupportedVersion = "unsupported-version"
}

enum CommandLinkRecordRead: Equatable {
    case absent
    case ok(CommandLinkRecord)
    case refused(CommandLinkRecordReadRefusal)
}

private func commandLinkWriteAllBytes(_ fd: Int32, _ data: Data) -> Bool {
    var offset = 0
    return data.withUnsafeBytes { (raw: UnsafeRawBufferPointer) -> Bool in
        guard let base = raw.baseAddress else { return true }
        while offset < data.count {
            let n = write(fd, base + offset, data.count - offset)
            if n < 0 {
                if errno == EINTR { continue }
                return false
            }
            offset += n
        }
        return true
    }
}

private func commandLinkReadAllBytes(_ fd: Int32, maxBytes: Int) -> Data? {
    var out = Data()
    var buffer = [UInt8](repeating: 0, count: 8 * 1024)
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

/// W1: resolve and verify `~/Library/Application Support/Browxai`, creating missing
/// components under `home` at mode `0700` when absent.
private func trustedCommandLinkRecordDirectory(home: String) -> String? {
    let directory = setupRecordDirectory(home: home)
    guard let realHome = resolveRealPath(home) else { return nil }

    var missing: [String] = []
    var cursor = directory
    var probe = stat()
    while lstat(cursor, &probe) != 0 {
        guard errno == ENOENT, cursor != "/", !cursor.isEmpty else { return nil }
        missing.append(cursor)
        cursor = (cursor as NSString).deletingLastPathComponent
    }
    if !missing.isEmpty {
        guard (probe.st_mode & S_IFMT) == S_IFDIR,
            probe.st_uid == getuid(),
            let realBase = resolveRealPath(cursor),
            (realBase == realHome || isResolvedPathContained(childPath: realBase, insideBasePath: realHome)),
            directoryChainIsTrusted(startingAt: realBase)
        else { return nil }
        for path in missing.reversed() {
            if mkdir(path, 0o700) != 0 && errno != EEXIST { return nil }
        }
    }

    var dirStat = stat()
    guard lstat(directory, &dirStat) == 0,
        (dirStat.st_mode & S_IFMT) == S_IFDIR,
        dirStat.st_uid == getuid()
    else { return nil }
    guard let realDirectory = resolveRealPath(directory),
        isResolvedPathContained(childPath: realDirectory, insideBasePath: realHome),
        directoryChainIsTrusted(startingAt: realDirectory)
    else { return nil }
    return realDirectory
}

/// Write `command-link.json` beside `setup-record.json` via W1-W4 safe atomic write
/// at mode `0600`.
func writeCommandLinkRecord(
    _ record: CommandLinkRecord,
    home: String = NSHomeDirectory()
) -> CommandLinkRecordWriteResult {
    let data = encodeCommandLinkRecord(record)
    guard data.count <= commandLinkRecordMaxBytes else {
        return .refused(code: "payload-too-large")
    }
    guard case .ok(let checked) = parseCommandLinkRecord(data), checked == record else {
        return .refused(code: "invalid-record")
    }
    guard let realDirectory = trustedCommandLinkRecordDirectory(home: home) else {
        return .refused(code: "untrusted-directory")
    }
    let realPath = realDirectory + "/" + commandLinkRecordFileName

    var dstStat = stat()
    if lstat(realPath, &dstStat) == 0 {
        if (dstStat.st_mode & S_IFMT) == S_IFDIR {
            return .refused(code: "is-directory")
        }
    } else if errno != ENOENT {
        return .refused(code: "stat-failed")
    }

    var tempPath = ""
    var tfd: Int32 = -1
    for _ in 0..<6 {
        let candidate = realDirectory + "/" + settingsTempName(
            fileName: commandLinkRecordFileName, suffix: commandLinkRandomHex())
        let fd = open(candidate, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
        if fd >= 0 {
            tempPath = candidate
            tfd = fd
            break
        }
        if errno == EEXIST { continue }
        return .refused(code: "temp-create-failed")
    }
    guard tfd >= 0 else { return .refused(code: "temp-create-failed") }

    var tempStat = stat()
    let tempValid =
        fstat(tfd, &tempStat) == 0
        && (tempStat.st_mode & S_IFMT) == S_IFREG
        && tempStat.st_uid == getuid()
        && tempStat.st_nlink == 1
        && fchmod(tfd, 0o600) == 0
    let written = tempValid && commandLinkWriteAllBytes(tfd, data) && fsync(tfd) == 0
    close(tfd)
    guard written else {
        unlink(tempPath)
        return .refused(code: "write-failed")
    }

    var dstRecheck = stat()
    if lstat(realPath, &dstRecheck) == 0 && (dstRecheck.st_mode & S_IFMT) == S_IFDIR {
        unlink(tempPath)
        return .refused(code: "is-directory")
    }

    guard rename(tempPath, realPath) == 0 else {
        unlink(tempPath)
        return .refused(code: "rename-failed")
    }

    let dfd = open(realDirectory, O_RDONLY | O_DIRECTORY | O_CLOEXEC)
    if dfd >= 0 {
        fsync(dfd)
        close(dfd)
    }
    return .written(record)
}

/// Read and strictly parse `command-link.json`, refusing symlinks, hardlinks
/// (`st_nlink > 1`), non-regular files, foreign owners, modes wider than `0600`,
/// oversized files, and untrusted directories.
func readCommandLinkRecord(home: String = NSHomeDirectory()) -> CommandLinkRecordRead {
    let path = commandLinkRecordPath(home: home)
    let directory = (path as NSString).deletingLastPathComponent
    let name = (path as NSString).lastPathComponent

    var st = stat()
    if lstat(path, &st) != 0 {
        return (errno == ENOENT || errno == ENOTDIR) ? .absent : .refused(.unreadable)
    }

    guard let realHome = resolveRealPath(home),
        let realDirectory = resolveRealPath(directory),
        isResolvedPathContained(childPath: realDirectory, insideBasePath: realHome),
        directoryChainIsTrusted(startingAt: realDirectory)
    else {
        return .refused(.untrustedDirectory)
    }

    let kind = st.st_mode & S_IFMT
    if kind == S_IFLNK { return .refused(.symlink) }
    if kind != S_IFREG { return .refused(.notRegular) }
    if st.st_uid != getuid() { return .refused(.otherOwner) }
    if st.st_nlink > 1 { return .refused(.hardlink) }
    if st.st_size < 0 || Int(st.st_size) > commandLinkRecordMaxBytes { return .refused(.tooLarge) }

    let realPath = realDirectory + "/" + name
    let fd = open(realPath, O_RDONLY | O_NOFOLLOW | O_CLOEXEC)
    guard fd >= 0 else {
        return errno == ELOOP ? .refused(.symlink) : .refused(.unreadable)
    }
    defer { close(fd) }

    var opened = stat()
    guard fstat(fd, &opened) == 0 else { return .refused(.unreadable) }
    if (opened.st_mode & S_IFMT) != S_IFREG { return .refused(.notRegular) }
    if opened.st_uid != getuid() { return .refused(.otherOwner) }
    if opened.st_nlink > 1 { return .refused(.hardlink) }
    if (opened.st_mode & 0o077) != 0 { return .refused(.permissions) }
    if opened.st_size < 0 || Int(opened.st_size) > commandLinkRecordMaxBytes {
        return .refused(.tooLarge)
    }

    guard let data = commandLinkReadAllBytes(fd, maxBytes: commandLinkRecordMaxBytes) else {
        return .refused(.unreadable)
    }
    switch parseCommandLinkRecord(data) {
    case .ok(let record): return .ok(record)
    case .malformed: return .refused(.malformed)
    case .invalid: return .refused(.invalid)
    case .unsupportedVersion: return .refused(.unsupportedVersion)
    }
}

struct CommandLinkInstallResult: Equatable {
    let linkResult: CommandLinkWriteResult
    let recordResult: CommandLinkRecordWriteResult?
}

/// Write or replace the symlink and, on success, record it in `command-link.json`.
func installCommandLinkAndRecord(
    request: CommandLinkWriteRequest,
    home: String = NSHomeDirectory(),
    now: Date = Date()
) -> CommandLinkInstallResult {
    let linkResult = writeCommandLink(request)
    guard case .ok(_, let path) = linkResult else {
        return CommandLinkInstallResult(linkResult: linkResult, recordResult: nil)
    }
    let record = CommandLinkRecord(
        linkPath: path,
        target: request.target,
        createdBy: .app,
        updatedAt: setupStamp(now))
    let recordResult = writeCommandLinkRecord(record, home: home)
    return CommandLinkInstallResult(linkResult: linkResult, recordResult: recordResult)
}
