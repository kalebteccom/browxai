// The two writes the capability settings make (RFC 0020 section 6): the app-owned
// settings file, written whole, and the one `config.json` repair. Both go through
// `replaceSettingsFile`, the rules of status-mcp-json-io.swift applied to a
// caller-supplied edit:
//
// W1  the directory resolves inside the home directory and passes
//     `directoryChainIsTrusted`. Only the app's own support directory is ever
//     created, one level, at 0700; `~/.browxai` never is.
// W2  an existing file is a regular file (a symlink is refused), owned by the
//     user, at most `maxMcpConfigBytes`, read through the descriptor that was
//     checked (`O_NOFOLLOW`, `fstat`).
// W3  a backup at 0600 (`O_EXCL | O_NOFOLLOW`) before anything changes.
// W4  the new bytes go to `.<file>.browxai-tmp-<hex>` in the same directory
//     (`O_EXCL | O_NOFOLLOW`, 0600), are synced, and take the original file's
//     permission bits (`& 0o777`, so setuid, setgid and sticky never carry over).
// W5  the file must still hold the bytes the pane showed when it asked, both
//     when the edit starts and again just before `rename(2)`.
// W6  only backups named `<file>.browxai-bak-<stamp>` are pruned, beyond the newest 3.
// W7  no other path is written.
// W8  every failure leaves the file as it was and says "Nothing was changed."
//
// The workspace protection in src/util/workspace.ts refuses both name patterns
// next to `config.json` and `daemon-settings.json`, so an agent's path-taking
// tool cannot write a backup or a temp file.

import Darwin
import Foundation

enum SettingsWriteResult: Equatable {
    case written(hadBackup: Bool)
    case unchanged
    case refused(String)
}

/// Why an edit wrote nothing, in the words the pane shows.
struct SettingsEditRefusal: Error, Equatable {
    let message: String
}

/// Where a write may land and what it may create.
struct SettingsFileTarget {
    let path: String
    /// How messages name the file: "The Browxai settings file", "Your saved config".
    let title: String
    /// W12: false for `config.json`, which the pane never creates.
    let mayCreateFile: Bool
    /// True only for the app's support directory.
    let mayCreateDirectory: Bool
}

private func writeAllBytes(_ fd: Int32, _ data: Data) -> Bool {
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

private func randomHex() -> String {
    var bytes = [UInt8](repeating: 0, count: 4)
    arc4random_buf(&bytes, bytes.count)
    return bytes.map { String(format: "%02x", $0) }.joined()
}

/// The temp file name `replaceSettingsFile` uses for `fileName`.
func settingsTempName(fileName: String, suffix: String) -> String {
    "." + fileName + ".browxai-tmp-" + suffix
}

private enum FileState {
    case absent
    case present(Data, mode: mode_t)
    case unsafe(String)
}

/// W2: the file's bytes and permission bits through one checked descriptor.
private func readCheckedFile(_ path: String, title: String) -> FileState {
    var st = stat()
    if lstat(path, &st) != 0 {
        return errno == ENOENT ? .absent : .unsafe("\(title) could not be checked. Nothing was changed.")
    }
    guard (st.st_mode & S_IFMT) == S_IFREG else {
        return .unsafe("\(title) is a link or not a plain file, so it was left alone. Nothing was changed.")
    }
    guard st.st_uid == getuid(), st.st_size >= 0, Int(st.st_size) <= maxMcpConfigBytes else {
        return .unsafe("\(title) could not be read safely, so it was left alone. Nothing was changed.")
    }
    let fd = open(path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC)
    guard fd >= 0 else { return .unsafe("\(title) could not be opened. Nothing was changed.") }
    defer { close(fd) }
    var opened = stat()
    guard fstat(fd, &opened) == 0, (opened.st_mode & S_IFMT) == S_IFREG, opened.st_uid == getuid(),
        let data = readAllBytes(fd, maxBytes: maxMcpConfigBytes)
    else { return .unsafe("\(title) could not be read safely, so it was left alone. Nothing was changed.") }
    return .present(data, mode: opened.st_mode & 0o777)
}

private func isDirectoryPath(_ path: String) -> Bool {
    var st = stat()
    return lstat(path, &st) == 0 && (st.st_mode & S_IFMT) == S_IFDIR
}

/// W1: the real directory the file lives in, created first when the target allows it.
private func trustedDirectory(for target: SettingsFileTarget, home: String) -> String? {
    let directory = (target.path as NSString).deletingLastPathComponent
    guard let realHome = resolveRealPath(home) else { return nil }
    if target.mayCreateDirectory && !isDirectoryPath(directory) {
        let parent = (directory as NSString).deletingLastPathComponent
        guard let realParent = resolveRealPath(parent),
            isResolvedPathContained(childPath: realParent, insideBasePath: realHome),
            directoryChainIsTrusted(startingAt: realParent)
        else { return nil }
        let created = realParent + "/" + (directory as NSString).lastPathComponent
        if mkdir(created, 0o700) != 0 && errno != EEXIST { return nil }
    }
    guard let realDirectory = resolveRealPath(directory), isDirectoryPath(realDirectory),
        isResolvedPathContained(childPath: realDirectory, insideBasePath: realHome),
        directoryChainIsTrusted(startingAt: realDirectory)
    else { return nil }
    return realDirectory
}

/// Replace one settings file with what `edit` makes of its current bytes (nil
/// when there is no file). `expected` is what the pane read and showed: nil
/// for "no file". `edit` returns nil for "nothing to change".
func replaceSettingsFile(
    _ target: SettingsFileTarget, expected: Data?, home: String = NSHomeDirectory(), now: Date = Date(),
    edit: (Data?) -> Result<Data?, SettingsEditRefusal>
) -> SettingsWriteResult {
    let title = target.title
    let changedMessage = "\(title) changed while it was being edited. Nothing was changed. Reload and try again."
    guard let realDirectory = trustedDirectory(for: target, home: home) else {
        return .refused("The folder that holds \(title.lowercased()) is missing, outside your home folder or can be changed by other users. Nothing was changed.")
    }
    let fileName = (target.path as NSString).lastPathComponent
    let realPath = realDirectory + "/" + fileName

    var original: Data?
    var originalMode: mode_t = 0o600
    switch readCheckedFile(realPath, title: title) {
    case .unsafe(let why): return .refused(why)
    case .absent:
        guard target.mayCreateFile else { return .refused("\(title) does not exist, so there is nothing to change. Nothing was changed.") }
    case .present(let data, let mode):
        original = data
        originalMode = mode
    }
    guard original == expected else { return .refused(changedMessage) }

    let newData: Data
    switch edit(original) {
    case .failure(let refusal): return .refused(refusal.message)
    case .success(let maybe):
        guard let data = maybe, data != original else { return .unchanged }
        newData = data
    }

    // W3: the backup first, so a later failure never costs the person the file.
    var hadBackup = false
    if let bytes = original {
        var created = false
        for attempt in 0..<6 {
            let backupPath = realDirectory + "/" + mcpJsonBackupName(fileName: fileName, date: now, attempt: attempt)
            let fd = open(backupPath, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
            if fd < 0 {
                if errno == EEXIST { continue }
                break
            }
            let ok = writeAllBytes(fd, bytes) && fsync(fd) == 0
            close(fd)
            if !ok {
                unlink(backupPath)
                break
            }
            created = true
            break
        }
        guard created else { return .refused("A backup of \(title.lowercased()) could not be written, so it was left alone. Nothing was changed.") }
        hadBackup = true
    }

    // W4: a synced temp file in the same directory.
    let failed = SettingsWriteResult.refused("\(title) could not be updated. Nothing was changed.")
    let tempPath = realDirectory + "/" + settingsTempName(fileName: fileName, suffix: randomHex())
    let tfd = open(tempPath, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
    guard tfd >= 0 else { return failed }
    let written = writeAllBytes(tfd, newData) && fsync(tfd) == 0 && fchmod(tfd, originalMode) == 0
    close(tfd)
    guard written else {
        unlink(tempPath)
        return failed
    }

    // W5: fail closed unless the file still holds the bytes the edit was based on.
    let current: Data?
    switch readCheckedFile(realPath, title: title) {
    case .absent: current = nil
    case .present(let data, _): current = data
    case .unsafe:
        unlink(tempPath)
        return .refused(changedMessage)
    }
    guard current == original else {
        unlink(tempPath)
        return .refused(changedMessage)
    }
    guard rename(tempPath, realPath) == 0 else {
        unlink(tempPath)
        return failed
    }
    let dfd = open(realDirectory, O_RDONLY | O_DIRECTORY | O_CLOEXEC)
    if dfd >= 0 {
        fsync(dfd)
        close(dfd)
    }

    // W6: keep only the newest backups this app wrote for this file.
    if let names = try? FileManager.default.contentsOfDirectory(atPath: realDirectory) {
        for name in mcpJsonBackupsToPrune(names: names, fileName: fileName) {
            let path = realDirectory + "/" + name
            var bst = stat()
            if lstat(path, &bst) == 0, (bst.st_mode & S_IFMT) == S_IFREG, bst.st_uid == getuid() {
                unlink(path)
            }
        }
    }
    return .written(hadBackup: hadBackup)
}

// MARK: - The two writes

let daemonSettingsTitle = "The Browxai settings file"
let savedConfigTitle = "Your saved config"

/// Write the settings file whole. Only bytes `parseDaemonSettings` accepts are
/// written (`encodeDaemonSettings`); `expected` is the file as the pane read it.
func writeDaemonSettings(
    _ settings: DaemonSettings, expected: Data?, home: String = NSHomeDirectory(), now: Date = Date()
) -> SettingsWriteResult {
    let data: Data
    switch encodeDaemonSettings(settings) {
    case .failure(let error): return .refused(error.message + " Nothing was changed.")
    case .success(let encoded): data = encoded
    }
    let target = SettingsFileTarget(
        path: daemonSettingsPath(home: home), title: daemonSettingsTitle,
        mayCreateFile: true, mayCreateDirectory: true)
    return replaceSettingsFile(target, expected: expected, home: home, now: now) { _ in .success(data) }
}

/// The one `config.json` write: add back what the saved user list leaves out, or
/// remove that list (`planCapabilityRepair`). The plan is made again from the
/// bytes on disk, which must equal `expected`, the bytes the pane planned from.
func repairSavedCapabilities(
    workspace: String, ceiling: [String], mode: CapabilityRepairMode, configReadonly: Bool,
    expected: Data, home: String = NSHomeDirectory(), now: Date = Date()
) -> SettingsWriteResult {
    let target = SettingsFileTarget(
        path: workspace + "/config.json", title: savedConfigTitle,
        mayCreateFile: false, mayCreateDirectory: false)
    return replaceSettingsFile(target, expected: expected, home: home, now: now) { current in
        guard let current = current else { return .failure(SettingsEditRefusal(message: CapabilityRepairRefusal.nothingToRepair.message)) }
        switch planCapabilityRepair(saved: current, ceiling: ceiling, mode: mode, configReadonly: configReadonly) {
        case .failure(let refusal): return .failure(SettingsEditRefusal(message: refusal.message))
        case .success(let plan): return .success(plan.data)
        }
    }
}
