// Safe W1-W4 writer and hardened reader for `daemon-effective.json` (RFC 0020
// section 6; RFC 0023 section 2.5), plus the off-main-thread reader for the
// read-only Advanced pane.
//
// Security rules for writing `daemon-effective.json`:
// - W1: the directory resolves inside the user's home directory and passes
//   `directoryChainIsTrusted`; only the app's own support directory is created
//   (one level, mode 0700). A symlinked or group/world-writable directory is
//   refused.
// - W4: bytes are written to a new atomic temp file `.daemon-effective.json.browxai-tmp-<hex>`
//   in the same trusted directory (`O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC`,
//   mode 0600), verified with `fstat` (`S_IFREG`, `st_uid == getuid()`, `st_nlink == 1`)
//   and `fchmod(fd, 0o600)`, synced with `fsync`, and atomically swapped into place
//   via `rename(2)` followed by directory `fsync`.
// - Because `rename(2)` replaces only the directory entry and never writes through
//   a symlink or hardlink, the writer replaces any existing symlink, hardlink, or
//   foreign-owned file at `daemon-effective.json` so a planted file cannot sit in
//   the pane forever. Only an existing directory is refused (`is-directory`).
// - The reader (`readDaemonEffectiveRecord`) refuses symlinks, non-regular files,
//   hardlinks (`st_nlink > 1`), foreign owners (`st_uid != getuid()`), and untrusted
//   directories with distinct value-free reasons so the pane never trusts a planted
//   or linked record.

import Darwin
import Foundation

enum EffectiveRecordWriteResult: Equatable {
    case written
    case refused(code: String)
}

private func effectiveWriteAllBytes(_ fd: Int32, _ data: Data) -> Bool {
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

private func effectiveReadAllBytes(_ fd: Int32, maxBytes: Int) -> Data? {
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

private func effectiveRandomHex() -> String {
    var bytes = [UInt8](repeating: 0, count: 6)
    arc4random_buf(&bytes, bytes.count)
    return bytes.map { String(format: "%02x", $0) }.joined()
}

/// Check only whether the target path is a directory (`rename(2)` onto a
/// directory fails cleanly, whereas replacing a symlink, hardlink, or foreign
/// file at the directory entry is safe and prevents a planted record from
/// sticking in the pane).
private func checkEffectiveDestinationNotDirectory(_ realPath: String) -> String? {
    var st = stat()
    if lstat(realPath, &st) != 0 {
        return errno == ENOENT ? nil : "stat-failed"
    }
    if (st.st_mode & S_IFMT) == S_IFDIR {
        return "is-directory"
    }
    return nil
}

/// W1: resolve and verify the app support directory, creating it at 0700 if absent.
private func trustedEffectiveDirectory(for targetPath: String, home: String) -> String? {
    let directory = (targetPath as NSString).deletingLastPathComponent
    guard let realHome = resolveRealPath(home) else { return nil }

    var dirStat = stat()
    if lstat(directory, &dirStat) != 0 {
        guard errno == ENOENT else { return nil }
        let parent = (directory as NSString).deletingLastPathComponent
        guard let realParent = resolveRealPath(parent),
            isResolvedPathContained(childPath: realParent, insideBasePath: realHome),
            directoryChainIsTrusted(startingAt: realParent)
        else { return nil }
        let created = realParent + "/" + (directory as NSString).lastPathComponent
        if mkdir(created, 0o700) != 0 && errno != EEXIST { return nil }
        guard lstat(created, &dirStat) == 0 else { return nil }
    }

    guard (dirStat.st_mode & S_IFMT) == S_IFDIR, dirStat.st_uid == getuid() else {
        return nil
    }
    guard let realDirectory = resolveRealPath(directory),
        isResolvedPathContained(childPath: realDirectory, insideBasePath: realHome),
        directoryChainIsTrusted(startingAt: realDirectory)
    else { return nil }
    return realDirectory
}

/// Write `daemon-effective.json` beside `daemon-settings.json` through the W1-W4
/// safe writer at mode 0600. Atomically replaces any existing file, symlink, or
/// hardlink at the directory entry via `rename(2)` without following links or
/// writing through hardlinks; refuses directories, untrusted directories, and
/// oversized payloads.
func writeDaemonEffectiveRecord(
    _ record: DaemonEffectiveRecord,
    home: String = NSHomeDirectory()
) -> EffectiveRecordWriteResult {
    let data = encodeDaemonEffectiveRecord(record)
    guard data.count <= maxDaemonEffectiveBytes else {
        return .refused(code: "payload-too-large")
    }
    let targetPath = daemonEffectivePath(home: home)
    guard let realDirectory = trustedEffectiveDirectory(for: targetPath, home: home) else {
        return .refused(code: "untrusted-directory")
    }
    let realPath = realDirectory + "/" + daemonEffectiveFileName

    if let problem = checkEffectiveDestinationNotDirectory(realPath) {
        return .refused(code: problem)
    }

    var tempPath = ""
    var tfd: Int32 = -1
    for _ in 0..<6 {
        let candidate = realDirectory + "/" + settingsTempName(
            fileName: daemonEffectiveFileName, suffix: effectiveRandomHex())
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
    let written = tempValid && effectiveWriteAllBytes(tfd, data) && fsync(tfd) == 0
    close(tfd)
    guard written else {
        unlink(tempPath)
        return .refused(code: "write-failed")
    }

    if let problem = checkEffectiveDestinationNotDirectory(realPath) {
        unlink(tempPath)
        return .refused(code: problem)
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
    return .written
}

// MARK: - Hardened reader for the Advanced pane

/// Read and parse `daemon-effective.json` through strict W1-W2 checks plus
/// hardlink (`st_nlink > 1`), symlink, non-regular, and foreign-owner refusals.
func readDaemonEffectiveRecord(home: String = NSHomeDirectory()) -> DaemonEffectiveRecordRead {
    let path = daemonEffectivePath(home: home)
    let directory = (path as NSString).deletingLastPathComponent
    let name = (path as NSString).lastPathComponent

    var st = stat()
    if lstat(path, &st) != 0 {
        return (errno == ENOENT || errno == ENOTDIR)
            ? .absent
            : .unreadable("The effective settings record could not be checked.")
    }

    guard let realHome = resolveRealPath(home),
        let realDirectory = resolveRealPath(directory),
        isResolvedPathContained(childPath: realDirectory, insideBasePath: realHome)
    else {
        return .unreadable("The effective settings record is outside your home folder, so it was left alone.")
    }
    guard directoryChainIsTrusted(startingAt: realDirectory) else {
        return .unreadable("The folder that holds the effective settings record can be changed by other users, so it was left alone.")
    }

    let kind = st.st_mode & S_IFMT
    if kind == S_IFLNK {
        return .unreadable("The effective settings record is a symbolic link, so it was left alone.")
    }
    if kind != S_IFREG {
        return .unreadable("The effective settings record is not a plain file, so it was left alone.")
    }
    if st.st_uid != getuid() {
        return .unreadable("The effective settings record is owned by another user, so it was left alone.")
    }
    if st.st_nlink > 1 {
        return .unreadable("The effective settings record is a hard link, so it was left alone.")
    }
    if st.st_size < 0 || Int(st.st_size) > maxDaemonEffectiveBytes {
        return .unreadable("The effective settings record is too large to read safely, so it was left alone.")
    }

    let realPath = realDirectory + "/" + name
    let fd = open(realPath, O_RDONLY | O_NOFOLLOW | O_CLOEXEC)
    guard fd >= 0 else {
        return .unreadable("The effective settings record could not be opened safely.")
    }
    defer { close(fd) }

    var opened = stat()
    guard fstat(fd, &opened) == 0 else {
        return .unreadable("The effective settings record could not be checked after opening.")
    }
    if (opened.st_mode & S_IFMT) != S_IFREG {
        return .unreadable("The effective settings record is not a plain file, so it was left alone.")
    }
    if opened.st_uid != getuid() {
        return .unreadable("The effective settings record is owned by another user, so it was left alone.")
    }
    if opened.st_nlink > 1 {
        return .unreadable("The effective settings record is a hard link, so it was left alone.")
    }
    guard let data = effectiveReadAllBytes(fd, maxBytes: maxDaemonEffectiveBytes) else {
        return .unreadable("The effective settings record could not be read safely, so it was left alone.")
    }
    guard let record = parseDaemonEffectiveRecord(data) else {
        return .malformed
    }
    return .valid(record)
}

/// Safe UTC ISO-8601 modification timestamp of `daemon-settings.json`, or nil
/// when absent or outside a trusted regular file.
func readDaemonSettingsLastWrite(home: String = NSHomeDirectory()) -> String? {
    let path = daemonSettingsPath(home: home)
    let directory = (path as NSString).deletingLastPathComponent
    guard let realHome = resolveRealPath(home),
        let realDirectory = resolveRealPath(directory),
        isResolvedPathContained(childPath: realDirectory, insideBasePath: realHome),
        directoryChainIsTrusted(startingAt: realDirectory)
    else { return nil }
    let realPath = realDirectory + "/" + daemonSettingsFileName
    var st = stat()
    guard lstat(realPath, &st) == 0,
        (st.st_mode & S_IFMT) == S_IFREG,
        st.st_uid == getuid()
    else { return nil }
    return formatDesktopTimestamp(Date(timeIntervalSince1970: TimeInterval(st.st_mtimespec.tv_sec)))
}

private final class RawConfigOutputBox {
    var data = Data()
    var overflow = false
}

/// Run `browxai call get_config` against a running daemon socket with a bounded
/// output cap and timeout. Returns raw JSON output bytes, or nil if unavailable.
func probeRawGetConfig(
    daemon: DaemonState,
    nodePath: String,
    cliPath: String,
    socketPath: String,
    home: String = NSHomeDirectory(),
    timeout: TimeInterval = 6
) -> Data? {
    guard case .running = daemon else { return nil }
    guard access(nodePath, X_OK) == 0, access(cliPath, R_OK) == 0 else { return nil }
    let process = Process()
    process.executableURL = URL(fileURLWithPath: nodePath)
    process.arguments = liveCapabilitiesProbeArguments(cliPath: cliPath, socketPath: socketPath)
    process.environment = ["HOME": home, "PATH": "/usr/bin:/bin", "BROWX_SOCKET": socketPath]
    process.currentDirectoryURL = URL(fileURLWithPath: home)
    process.standardInput = FileHandle.nullDevice
    process.standardError = FileHandle.nullDevice
    let pipe = Pipe()
    process.standardOutput = pipe
    let done = DispatchSemaphore(value: 0)
    process.terminationHandler = { _ in done.signal() }
    do {
        try process.run()
    } catch {
        return nil
    }
    let box = RawConfigOutputBox()
    let readDone = DispatchSemaphore(value: 0)
    let handle = pipe.fileHandleForReading
    DispatchQueue.global(qos: .utility).async {
        while true {
            let chunk = handle.availableData
            if chunk.isEmpty { break }
            if box.data.count + chunk.count > maxGetConfigOutputBytes {
                box.overflow = true
            } else if !box.overflow {
                box.data.append(chunk)
            }
        }
        try? handle.close()
        readDone.signal()
    }
    if done.wait(timeout: .now() + timeout) == .timedOut {
        process.terminate()
        if done.wait(timeout: .now() + 2) == .timedOut {
            let pid = process.processIdentifier
            if pid > 0 {
                _ = kill(pid, SIGKILL)
            }
            _ = done.wait(timeout: .now() + 2)
        }
        return nil
    }
    guard readDone.wait(timeout: .now() + 2) == .success, !box.overflow, !box.data.isEmpty else {
        return nil
    }
    return box.data
}

/// Collect every input needed by `buildAdvancedPane` off the main thread.
func readAdvancedPaneInput(
    daemon: DaemonState,
    nodePath: String,
    cliPath: String,
    socketPath: String,
    environment: [String: String],
    home: String = NSHomeDirectory()
) -> AdvancedPaneInput {
    let effectiveRecord = readDaemonEffectiveRecord(home: home)
    let currentSettings = readDaemonSettings(home: home)
    let currentLastWrite = readDaemonSettingsLastWrite(home: home)

    var workspaceEnv = environment
    if case .valid(let record) = effectiveRecord,
        let wsEntry = record.entries["storage.workspace"],
        let wsValue = wsEntry.value, !wsValue.isEmpty
    {
        workspaceEnv["BROWX_WORKSPACE"] = wsValue
    }
    let workspace = capabilityWorkspacePath(environment: workspaceEnv, home: home)
    var savedConfigBytes: Data? = nil
    if let ws = workspace,
        case .bytes(let data) = readCapabilityFile(path: ws + "/config.json", home: home)
    {
        savedConfigBytes = data
    }
    let getConfigBytes = probeRawGetConfig(
        daemon: daemon,
        nodePath: nodePath,
        cliPath: cliPath,
        socketPath: socketPath,
        home: home)
    let storeConfig = parseAdvancedStoreConfig(
        getConfigOutput: getConfigBytes,
        savedConfigData: savedConfigBytes)

    return AdvancedPaneInput(
        effectiveRecord: effectiveRecord,
        currentSettings: currentSettings,
        currentSettingsLastWrite: currentLastWrite,
        launchEnvironment: environment,
        storeConfig: storeConfig,
        daemonState: daemon)
}
