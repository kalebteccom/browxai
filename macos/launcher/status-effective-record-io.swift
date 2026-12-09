// Safe W1-W4 writer and W1-W2 reader for `daemon-effective.json` (RFC 0020
// section 6; RFC 0023 section 2.5), plus the off-main-thread reader for the
// read-only Advanced pane.
//
// Security rules for writing `daemon-effective.json`:
// - W1: the directory resolves inside the user's home directory and passes
//   `directoryChainIsTrusted`; only the app's own support directory is created
//   (one level, mode 0700). A symlinked directory is refused.
// - W2: if the target already exists, it must be a plain regular file owned by
//   the current user with `st_nlink == 1` (symlinks, non-regular files, other
//   owners, and hardlinks are all refused without touching the target).
// - W4: bytes are written to an atomic temp file `.daemon-effective.json.browxai-tmp-<hex>`
//   in the same directory (`O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC`,
//   mode 0600), verified with `fstat` and `fchmod(fd, 0o600)`, synced with `fsync`,
//   re-checked at target with `lstat` before `rename(2)`, and followed by directory
//   `fsync`.
// - Every refusal returns a short, value-free reason code so `main.swift` can log
//   it safely without crashing daemon launch or weakening fail-closed handoff.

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

private func effectiveRandomHex() -> String {
    var bytes = [UInt8](repeating: 0, count: 6)
    arc4random_buf(&bytes, bytes.count)
    return bytes.map { String(format: "%02x", $0) }.joined()
}

private func checkEffectiveTargetPath(_ realPath: String) -> String? {
    var st = stat()
    if lstat(realPath, &st) != 0 {
        return errno == ENOENT ? nil : "stat-failed"
    }
    let kind = st.st_mode & S_IFMT
    if kind == S_IFLNK { return "symlink" }
    if kind != S_IFREG { return "not-regular-file" }
    if st.st_uid != getuid() { return "other-owner" }
    if st.st_nlink > 1 { return "hardlink" }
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
/// safe writer at mode 0600. Refuses symlinks, hardlinks (`st_nlink > 1`),
/// non-regular targets, untrusted directories, and oversized payloads.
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

    if let problem = checkEffectiveTargetPath(realPath) {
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

    // Re-check the destination right before rename(2) to block TOCTOU swaps.
    if let problem = checkEffectiveTargetPath(realPath) {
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

// MARK: - Safe readers for the Advanced pane

/// Read and parse `daemon-effective.json` through the W1-W2 safe reader.
func readDaemonEffectiveRecord(home: String = NSHomeDirectory()) -> DaemonEffectiveRecordRead {
    let raw = readCapabilityFile(
        path: daemonEffectivePath(home: home),
        home: home,
        maxBytes: maxDaemonEffectiveBytes)
    switch raw {
    case .absent:
        return .absent
    case .unreadable(let why):
        return .unreadable(why)
    case .bytes(let data):
        guard let record = parseDaemonEffectiveRecord(data) else {
            return .malformed
        }
        return .valid(record)
    }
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
            kill(process.processIdentifier, SIGKILL)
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
        storeConfig: storeConfig)
}
