// Reading and writing the shared setup record (RFC 0024 section 2.4) from Browxai.app.
// Every file system call goes through `SetupRecordFileSystem`, so the self-check
// drives each rule with an in-memory fake as well as a real temp directory.
//
// The rules are the CLI's (src/setup/setup-record-file.ts) and RFC 0020's safe writer:
// - the record's directory is a real directory owned by this user, writable by nobody
//   else, under a trusted chain (`directoryChainVerdict`), created 0700 when missing;
// - the file is a regular file owned by this user, not a symlink, at most 64 KB, read
//   through the descriptor that was checked; a mode wider than 0600 is not read;
// - a write re-reads the record, changes only the fields it sets, puts the bytes in a
//   0600 temp file in the same directory, syncs it, and renames it over the record
//   only if the record still holds the bytes it read, merging again if not;
// - a malformed, invalid or too widely readable record is replaced after a 0600
//   backup, and only the newest three backups are kept. A symlink, another owner's
//   file, an oversized file or a newer version is never replaced.

import Darwin
import Foundation

/// Why a record on disk was not used. The app starts from facts only.
enum SetupRecordIgnored: String {
    case symlink
    case notRegular = "not-regular"
    case otherOwner = "other-owner"
    case tooLarge = "too-large"
    case unreadable
    case permissions
    case malformed
    case invalid
    case unsupportedVersion = "unsupported-version"
    case untrustedDirectory = "untrusted-directory"
}

enum SetupRecordRead: Equatable {
    case absent
    case ok(SetupRecord)
    case ignored(SetupRecordIgnored, detail: String)

    var record: SetupRecord? {
        if case .ok(let r) = self { return r }
        return nil
    }

    var ignoredReason: SetupRecordIgnored? {
        if case .ignored(let reason, _) = self { return reason }
        return nil
    }
}

enum SetupRecordWriteRefusal: Equatable {
    case ignored(SetupRecordIgnored)
    /// Another writer kept replacing the file while this one wrote.
    case changing
    case io
}

enum SetupRecordWriteResult: Equatable {
    case written(SetupRecord)
    /// Nothing on disk changed.
    case refused(SetupRecordWriteRefusal, detail: String)
}

// MARK: - The seam

enum SetupFileKind: Equatable {
    case regular, directory, symlink, other
}

struct SetupFileInfo: Equatable {
    let kind: SetupFileKind
    let uid: uid_t
}

enum SetupCheckedRead: Equatable {
    case absent
    case bytes(Data, mode: mode_t)
    case refused(SetupRecordIgnored, detail: String)
}

enum SetupCreateResult: Equatable {
    case created
    case exists
    case failed(String)
}

protocol SetupRecordFileSystem: AnyObject {
    var userID: uid_t { get }
    /// `lstat`: nil when nothing is at `path`.
    func info(atPath path: String) -> SetupFileInfo?
    /// The resolved directory and every one above it pass `directoryChainVerdict`.
    func directoryChainIsTrusted(_ path: String) -> Bool
    /// One `mkdir`. True when it made the directory or one was already there.
    func makeDirectory(_ path: String, mode: mode_t) -> Bool
    /// The file's bytes and mode through one checked descriptor (no symlink, a regular
    /// file, this user's, at most `maxBytes`).
    func readCheckedFile(_ path: String, maxBytes: Int) -> SetupCheckedRead
    /// Create a new file (`O_EXCL | O_NOFOLLOW`), write `data`, sync it.
    func createFile(_ path: String, data: Data, mode: mode_t) -> SetupCreateResult
    func rename(_ from: String, to: String) -> Bool
    func removeFile(_ path: String)
    func contentsOfDirectory(_ path: String) -> [String]
    func syncDirectory(_ path: String)
    /// A short random suffix for a temp file name.
    func randomSuffix() -> String
}

// MARK: - The reader

private let missingDirectory = "missing"

private func directoryProblem(_ dir: String, fs: SetupRecordFileSystem) -> String? {
    guard let info = fs.info(atPath: dir) else { return missingDirectory }
    if info.kind == .symlink { return "the folder is a symbolic link" }
    if info.kind != .directory { return "the folder is not a directory" }
    if info.uid != fs.userID { return "another user owns the folder" }
    if !fs.directoryChainIsTrusted(dir) { return "the folder or one above it can be changed by another user" }
    return nil
}

private enum RawRead {
    case file(Data, mode: mode_t)
    case none
    case refused(SetupRecordIgnored, String)
}

private func readRaw(_ path: String, fs: SetupRecordFileSystem) -> RawRead {
    switch directoryProblem((path as NSString).deletingLastPathComponent, fs: fs) {
    case missingDirectory?: return .none
    case let why?: return .refused(.untrustedDirectory, why)
    case nil: break
    }
    switch fs.readCheckedFile(path, maxBytes: setupRecordMaxBytes) {
    case .absent: return .none
    case .bytes(let data, let mode): return .file(data, mode: mode)
    case .refused(let reason, let detail): return .refused(reason, detail)
    }
}

/// Parse checked bytes into a record, or say why it is not used.
func decodeSetupRecord(_ data: Data, mode: mode_t) -> SetupRecordRead {
    if (mode & 0o077) != 0 {
        return .ignored(.permissions, detail: "the file mode is \(String(mode & 0o777, radix: 8)), not 600")
    }
    guard let raw = parseSetupJSON(data) else { return .ignored(.malformed, detail: "the file is not JSON") }
    switch checkSetupRecord(raw) {
    case .ok(let record): return .ok(record)
    case .invalid(let detail): return .ignored(.invalid, detail: detail)
    case .unsupportedVersion(let detail): return .ignored(.unsupportedVersion, detail: detail)
    }
}

/// Read the record at `path`. A missing file or folder is `absent`; a file that fails
/// any check is `ignored` with the reason. Never throws and never writes.
func readSetupRecord(at path: String, fs: SetupRecordFileSystem) -> SetupRecordRead {
    switch readRaw(path, fs: fs) {
    case .none: return .absent
    case .refused(let reason, let detail): return .ignored(reason, detail: detail)
    case .file(let data, let mode): return decodeSetupRecord(data, mode: mode)
    }
}

// MARK: - The writer

private let setupRecordWriteAttempts = 3

/// Create the record's directory and any missing one above it at 0700, then check it.
private func ensureDirectory(_ dir: String, fs: SetupRecordFileSystem) -> SetupRecordWriteResult? {
    var missing: [String] = []
    var current = dir
    while fs.info(atPath: current) == nil, current != "/", !current.isEmpty {
        missing.append(current)
        current = (current as NSString).deletingLastPathComponent
    }
    for path in missing.reversed() where !fs.makeDirectory(path, mode: 0o700) {
        return .refused(.io, detail: "the folder could not be created")
    }
    switch directoryProblem(dir, fs: fs) {
    case missingDirectory?: return .refused(.io, detail: "the folder could not be created")
    case let why?: return .refused(.ignored(.untrustedDirectory), detail: why)
    case nil: return nil
    }
}

/// Copy the bytes being replaced to a new 0600 backup, then prune old backups.
private func backUp(_ path: String, bytes: Data, now: Date, fs: SetupRecordFileSystem) -> SetupRecordWriteResult? {
    let dir = (path as NSString).deletingLastPathComponent
    let file = (path as NSString).lastPathComponent
    var written = false
    for attempt in 0..<10 where !written {
        let name = mcpJsonBackupName(fileName: file, date: now, attempt: attempt)
        switch fs.createFile((dir as NSString).appendingPathComponent(name), data: bytes, mode: 0o600) {
        case .created: written = true
        case .exists: continue
        case .failed(let why): return .refused(.io, detail: "the backup could not be made (\(why))")
        }
    }
    guard written else { return .refused(.io, detail: "no free backup name") }
    for old in mcpJsonBackupsToPrune(names: fs.contentsOfDirectory(dir), fileName: file, keep: setupRecordBackupsKept) {
        let oldPath = (dir as NSString).appendingPathComponent(old)
        if let info = fs.info(atPath: oldPath), info.kind == .regular, info.uid == fs.userID { fs.removeFile(oldPath) }
    }
    return nil
}

/// Apply `update` to the record at `path` and write it. Returns the record as written,
/// or the refusal, with the file as it was.
func writeSetupRecord(
    at path: String, update: SetupRecordUpdate, now: Date = Date(), fs: SetupRecordFileSystem
) -> SetupRecordWriteResult {
    let dir = (path as NSString).deletingLastPathComponent
    let file = (path as NSString).lastPathComponent
    if let refused = ensureDirectory(dir, fs: fs) { return refused }
    for _ in 0..<setupRecordWriteAttempts {
        let before: Data?
        let base: SetupRecord?
        switch readRaw(path, fs: fs) {
        case .refused(let reason, let detail): return .refused(.ignored(reason), detail: detail)
        case .none:
            before = nil
            base = nil
        case .file(let data, let mode):
            before = data
            switch decodeSetupRecord(data, mode: mode) {
            case .ok(let record): base = record
            case .ignored(.unsupportedVersion, let detail): return .refused(.ignored(.unsupportedVersion), detail: detail)
            default: base = nil
            }
        }
        let merged = mergeSetupRecord(base, update)
        let data = encodeSetupRecord(merged)
        guard let reparsed = parseSetupJSON(data), case .ok(let checked) = checkSetupRecord(reparsed), checked == merged else {
            return .refused(.ignored(.invalid), detail: "the update does not fit the record's schema")
        }
        guard data.count <= setupRecordMaxBytes else {
            return .refused(.ignored(.tooLarge), detail: "the new record is over 64 KB")
        }
        if let bytes = before, base == nil, let refused = backUp(path, bytes: bytes, now: now, fs: fs) { return refused }
        let temp = (dir as NSString).appendingPathComponent(settingsTempName(fileName: file, suffix: fs.randomSuffix()))
        guard fs.createFile(temp, data: data, mode: 0o600) == .created else {
            return .refused(.io, detail: "the new record could not be written")
        }
        // Another writer replaced the file since it was read: merge again on top of it.
        let again: Data?
        switch readRaw(path, fs: fs) {
        case .file(let d, _): again = d
        case .none: again = nil
        case .refused:
            fs.removeFile(temp)
            continue
        }
        guard again == before else {
            fs.removeFile(temp)
            continue
        }
        guard fs.rename(temp, to: path) else {
            fs.removeFile(temp)
            return .refused(.io, detail: "the record could not be replaced")
        }
        fs.syncDirectory(dir)
        return .written(merged)
    }
    return .refused(.changing, detail: "the record kept changing while it was written")
}

// MARK: - The real file system

final class DarwinSetupRecordFileSystem: SetupRecordFileSystem {
    var userID: uid_t { getuid() }

    func info(atPath path: String) -> SetupFileInfo? {
        var st = stat()
        guard lstat(path, &st) == 0 else { return nil }
        let kind: SetupFileKind
        switch st.st_mode & S_IFMT {
        case S_IFREG: kind = .regular
        case S_IFDIR: kind = .directory
        case S_IFLNK: kind = .symlink
        default: kind = .other
        }
        return SetupFileInfo(kind: kind, uid: st.st_uid)
    }

    func directoryChainIsTrusted(_ path: String) -> Bool {
        guard let real = resolveRealPath(path) else { return false }
        return launcherDirectoryChainIsTrusted(real)
    }

    func makeDirectory(_ path: String, mode: mode_t) -> Bool {
        mkdir(path, mode) == 0 || errno == EEXIST
    }

    func readCheckedFile(_ path: String, maxBytes: Int) -> SetupCheckedRead {
        var st = stat()
        if lstat(path, &st) != 0 {
            return errno == ENOENT ? .absent : .refused(.unreadable, detail: "it could not be checked (errno \(errno))")
        }
        if (st.st_mode & S_IFMT) == S_IFLNK { return .refused(.symlink, detail: "it is a symbolic link") }
        if (st.st_mode & S_IFMT) != S_IFREG { return .refused(.notRegular, detail: "it is not a regular file") }
        let fd = open(path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC)
        guard fd >= 0 else {
            return errno == ELOOP
                ? .refused(.symlink, detail: "it is a symbolic link")
                : .refused(.unreadable, detail: "it could not be opened (errno \(errno))")
        }
        defer { close(fd) }
        var opened = stat()
        guard fstat(fd, &opened) == 0 else { return .refused(.unreadable, detail: "it could not be checked") }
        if (opened.st_mode & S_IFMT) != S_IFREG { return .refused(.notRegular, detail: "it is not a regular file") }
        if opened.st_nlink > 1 { return .refused(.notRegular, detail: "it has multiple hard links") }
        if opened.st_uid != getuid() { return .refused(.otherOwner, detail: "another user owns it") }
        if opened.st_size > maxBytes { return .refused(.tooLarge, detail: "it is larger than \(maxBytes) bytes") }
        var out = Data()
        var buffer = [UInt8](repeating: 0, count: 16 * 1024)
        while true {
            let n = read(fd, &buffer, buffer.count)
            if n < 0 {
                if errno == EINTR { continue }
                return .refused(.unreadable, detail: "it could not be read")
            }
            if n == 0 { break }
            out.append(contentsOf: buffer[0..<n])
            if out.count > maxBytes { return .refused(.tooLarge, detail: "it is larger than \(maxBytes) bytes") }
        }
        return .bytes(out, mode: opened.st_mode & 0o7777)
    }

    func createFile(_ path: String, data: Data, mode: mode_t) -> SetupCreateResult {
        let fd = open(path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, mode)
        if fd < 0 { return errno == EEXIST ? .exists : .failed("errno \(errno)") }
        var offset = 0
        let ok = data.withUnsafeBytes { (raw: UnsafeRawBufferPointer) -> Bool in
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
        let synced = ok && fchmod(fd, mode) == 0 && fsync(fd) == 0
        close(fd)
        if !synced {
            unlink(path)
            return .failed("the bytes could not be written")
        }
        return .created
    }

    func rename(_ from: String, to: String) -> Bool {
        Darwin.rename(from, to) == 0
    }

    func removeFile(_ path: String) {
        unlink(path)
    }

    func contentsOfDirectory(_ path: String) -> [String] {
        (try? FileManager.default.contentsOfDirectory(atPath: path)) ?? []
    }

    func syncDirectory(_ path: String) {
        let fd = open(path, O_RDONLY | O_DIRECTORY | O_CLOEXEC)
        guard fd >= 0 else { return }
        fsync(fd)
        close(fd)
    }

    func randomSuffix() -> String {
        var bytes = [UInt8](repeating: 0, count: 4)
        arc4random_buf(&bytes, bytes.count)
        return bytes.map { String(format: "%02x", $0) }.joined()
    }
}

/// The launcher's chain check, under a name the method above does not shadow.
private func launcherDirectoryChainIsTrusted(_ path: String) -> Bool {
    directoryChainIsTrusted(startingAt: path)
}

/// The record's path for this user.
func currentSetupRecordPath() -> String {
    setupRecordPath(home: NSHomeDirectory())
}
