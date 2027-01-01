// File work for connecting Browxai to JSON-config MCP clients (Claude Desktop, Cursor).
//
// Detection is read-only. A change is one read-modify-write of one fixed file under the home
// directory, and every step fails closed:
// - the file's directory must already exist and pass the same trust checks as a client tool's
//   directory (owner is the user or root, never world writable, group writable only for admin);
// - an existing file must be a regular file owned by the user, not a symlink, at most 8 MB,
//   and is read through the descriptor that was checked;
// - a backup (mode 0600, created with O_EXCL and O_NOFOLLOW) is written before anything changes;
// - the new contents go to a temp file in the same directory (0600, O_EXCL, O_NOFOLLOW), are
//   synced, take the original file's mode, and replace the file with rename(2) only if the file
//   still holds the bytes that were read. A file that did not exist is created only if it still
//   does not. For an existing file, a save by the client between that last comparison and the
//   rename is overwritten;
// - only backups with this app's exact name pattern are ever deleted, and only beyond the newest 3.
// Nothing is created above the file's directory and no other path is written.

import Darwin
import Foundation

private func isDirectory(_ path: String) -> Bool {
    var st = stat()
    return stat(path, &st) == 0 && (st.st_mode & S_IFMT) == S_IFDIR
}

func mcpJsonConfigPath(_ client: McpJsonClient, home: String) -> String {
    "\(home)/\(client.configRelativePath)"
}

/// `applicationDirectories` defaults to /Applications and ~/Applications; tests pass their own so the
/// result does not depend on what is installed on the machine that runs them.
func detectMcpJsonClient(
    _ client: McpJsonClient, home: String, applicationDirectories: [String]? = nil
) -> McpJsonDetection {
    let path = mcpJsonConfigPath(client, home: home)
    let appDirs = applicationDirectories ?? ["/Applications", "\(home)/Applications"]
    let appInstalled =
        client.appBundleNames.contains { name in appDirs.contains { isDirectory("\($0)/\(name)") } }
        || client.detectionMarkers.contains { access("\(home)/\($0)", F_OK) == 0 }
    var st = stat()
    if lstat(path, &st) != 0 {
        return McpJsonDetection(client: client, installed: appInstalled, file: .absent)
    }
    guard let data = readMcpConfigFile(path: path, home: home) else {
        return McpJsonDetection(
            client: client, installed: true,
            file: .unreadable("The config file could not be read safely."))
    }
    return McpJsonDetection(client: client, installed: true, file: parseMcpJsonDetection(data))
}

func detectAllMcpJsonClients(home: String = NSHomeDirectory()) -> [McpJsonDetection] {
    McpJsonClient.allCases.map { detectMcpJsonClient($0, home: home) }
}

// MARK: - Writing

private enum WriteFailure: Error {
    case message(String)
}

private func writeAll(_ fd: Int32, _ data: Data) -> Bool {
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

private func readAll(_ fd: Int32, maxBytes: Int) -> Data? {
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

/// Create a new file that did not exist, never following a symlink at the last component.
private func createExclusive(_ path: String, mode: mode_t) -> Int32 {
    open(path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, mode)
}

private func randomSuffix() -> String {
    var bytes = [UInt8](repeating: 0, count: 4)
    arc4random_buf(&bytes, bytes.count)
    return bytes.map { String(format: "%02x", $0) }.joined()
}

/// Apply one operation to one client's JSON config. Returns the fixed result line.
/// `confirmedWrapper` is the launcher the confirmation named; an add or update refuses any other.
func performMcpJsonOperation(
    client: McpJsonClient, operation: McpOperation, confirmedWrapper: String?, appContents: URL,
    home: String = NSHomeDirectory(), now: Date = Date(), installedBundles: [String]? = nil
) -> String {
    var wrapper: String?
    if operation != .remove {
        let launcher = mcpLauncher(appContents: appContents, home: home, installedBundles: installedBundles)
        if let why = mcpLauncherRefusal(launcher) { return why }
        guard launcher.path == confirmedWrapper else {
            return "The launcher for \(client.title) changed after you confirmed it. Nothing was changed. Try again."
        }
        wrapper = launcher.path
    }
    do {
        let outcome = try applyMcpJsonOperation(
            client: client, operation: operation, wrapperPath: wrapper, home: home, now: now)
        return mcpJsonSuccessMessage(
            client: client, operation: operation, changed: outcome.changed, hadBackup: outcome.hadBackup)
    } catch WriteFailure.message(let text) {
        return text
    } catch {
        return "\(client.title) could not be updated. Nothing was changed."
    }
}

private struct WriteOutcome {
    let changed: Bool
    let hadBackup: Bool
}

private func applyMcpJsonOperation(
    client: McpJsonClient, operation: McpOperation, wrapperPath: String?, home: String, now: Date
) throws -> WriteOutcome {
    let fail = { (text: String) -> WriteFailure in WriteFailure.message(text) }
    let path = mcpJsonConfigPath(client, home: home)
    let directory = (path as NSString).deletingLastPathComponent
    let fileName = (path as NSString).lastPathComponent

    // The directory must exist already (the app has to have run once) and stay inside the home.
    guard isDirectory(directory), let realDirectory = resolveRealPath(directory),
        let realHome = resolveRealPath(home),
        isResolvedPathContained(childPath: realDirectory, insideBasePath: realHome),
        directoryChainIsTrusted(startingAt: realDirectory)
    else {
        throw fail("Open \(client.title) once so it creates its settings folder, then try again.")
    }
    let realPath = realDirectory + "/" + fileName

    // Existing file: checked and read through one descriptor.
    var original: Data?
    var originalMode: mode_t = 0o600
    var st = stat()
    if lstat(realPath, &st) == 0 {
        guard (st.st_mode & S_IFMT) == S_IFREG else {
            throw fail("\(client.title)'s config is a link or not a plain file, so it was left alone. Use the manual setup below.")
        }
        guard st.st_uid == getuid(), st.st_size >= 0, Int(st.st_size) <= maxMcpConfigBytes else {
            throw fail("\(client.title)'s config could not be read safely, so it was left alone.")
        }
        let fd = open(realPath, O_RDONLY | O_NOFOLLOW | O_CLOEXEC)
        guard fd >= 0 else { throw fail("\(client.title)'s config could not be opened. Nothing was changed.") }
        defer { close(fd) }
        var opened = stat()
        guard fstat(fd, &opened) == 0, (opened.st_mode & S_IFMT) == S_IFREG, opened.st_uid == getuid(),
            let data = readAll(fd, maxBytes: maxMcpConfigBytes)
        else { throw fail("\(client.title)'s config could not be read safely, so it was left alone.") }
        original = data
        // Permission bits only: setuid, setgid and sticky never carry over to the replacement.
        originalMode = opened.st_mode & 0o777
    } else if errno != ENOENT {
        throw fail("\(client.title)'s config could not be checked. Nothing was changed.")
    }

    let transformed = transformMcpJsonConfig(existing: original, operation: operation, wrapperPath: wrapperPath)
    let newData: Data
    switch transformed {
    case .failure(let error):
        throw fail(mcpJsonEditErrorMessage(error, client: client))
    case .success(let maybe):
        guard let data = maybe else { return WriteOutcome(changed: false, hadBackup: false) }
        newData = data
    }

    // Backup first, so a failure later never costs the user their file.
    var hadBackup = false
    if let bytes = original {
        var created = false
        for attempt in 0..<6 {
            let backupPath = realDirectory + "/" + mcpJsonBackupName(fileName: fileName, date: now, attempt: attempt)
            let fd = createExclusive(backupPath, mode: 0o600)
            if fd < 0 {
                if errno == EEXIST { continue }
                throw fail("A backup of \(client.title)'s config could not be written, so it was left alone.")
            }
            let ok = writeAll(fd, bytes) && fsync(fd) == 0
            close(fd)
            if !ok {
                unlink(backupPath)
                throw fail("A backup of \(client.title)'s config could not be written, so it was left alone.")
            }
            created = true
            break
        }
        guard created else { throw fail("A backup of \(client.title)'s config could not be written, so it was left alone.") }
        hadBackup = true
    }

    // Temp file in the same directory, then rename over the original.
    let tempPath = realDirectory + "/." + fileName + ".browxai-tmp-" + randomSuffix()
    let tfd = createExclusive(tempPath, mode: 0o600)
    guard tfd >= 0 else { throw fail("\(client.title)'s config could not be updated. Nothing was changed.") }
    var tempOpen = true
    func cleanup() {
        if tempOpen { close(tfd); tempOpen = false }
        unlink(tempPath)
    }
    guard writeAll(tfd, newData), fsync(tfd) == 0, fchmod(tfd, originalMode) == 0 else {
        cleanup()
        throw fail("\(client.title)'s config could not be updated. Nothing was changed.")
    }
    close(tfd)
    tempOpen = false

    // Refuse if the file changed while we worked. Anything unexpected fails closed.
    let changedMessage =
        "\(client.title)'s config changed while it was being updated. Nothing was changed. Try again."
    var now2 = stat()
    var current: Data?
    if lstat(realPath, &now2) == 0 {
        guard (now2.st_mode & S_IFMT) == S_IFREG else {
            unlink(tempPath)
            throw fail(changedMessage)
        }
        let fd = open(realPath, O_RDONLY | O_NOFOLLOW | O_CLOEXEC)
        guard fd >= 0 else {
            unlink(tempPath)
            throw fail(changedMessage)
        }
        var recheck = stat()
        guard fstat(fd, &recheck) == 0, (recheck.st_mode & S_IFMT) == S_IFREG,
            recheck.st_uid == getuid(), let data = readAll(fd, maxBytes: maxMcpConfigBytes)
        else {
            close(fd)
            unlink(tempPath)
            throw fail(changedMessage)
        }
        close(fd)
        current = data
    } else if errno != ENOENT {
        unlink(tempPath)
        throw fail(changedMessage)
    }
    guard current == original else {
        unlink(tempPath)
        throw fail(changedMessage)
    }
    // A file that was absent must still be absent: there is no backup to fall back on.
    let moved = original == nil
        ? renamex_np(tempPath, realPath, UInt32(RENAME_EXCL)) : rename(tempPath, realPath)
    guard moved == 0 else {
        let appeared = original == nil && errno == EEXIST
        unlink(tempPath)
        if appeared { throw fail(changedMessage) }
        throw fail("\(client.title)'s config could not be updated. Nothing was changed.")
    }
    let dfd = open(realDirectory, O_RDONLY | O_DIRECTORY | O_CLOEXEC)
    if dfd >= 0 {
        fsync(dfd)
        close(dfd)
    }

    // Keep only the newest backups this app wrote.
    if let names = try? FileManager.default.contentsOfDirectory(atPath: realDirectory) {
        for name in mcpJsonBackupsToPrune(names: names, fileName: fileName) {
            let target = realDirectory + "/" + name
            var bst = stat()
            if lstat(target, &bst) == 0, (bst.st_mode & S_IFMT) == S_IFREG, bst.st_uid == getuid() {
                unlink(target)
            }
        }
    }
    return WriteOutcome(changed: true, hadBackup: hadBackup)
}
