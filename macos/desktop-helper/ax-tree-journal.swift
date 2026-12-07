// The write-ahead journal for the Chromium web accessibility tree flag
// (`AXManualAccessibility`) and optional screen-reader accessibility mode
// (`AXEnhancedUserInterface`) (RFC 0021 section 4.3 and Q5), and the pure rules
// around it.
//
// `axTreeEnable` turns on `AXManualAccessibility` and `axEnhancedEnable` turns
// on `AXEnhancedUserInterface` on an app for a session. The helper writes what
// it found to the journal before it sets anything, so a helper killed with a
// flag on puts it back at its next start. Each entry is keyed by (pid, process
// start time, attribute) and is never overwritten: a second enable joins the
// first and keeps its prior value, and the two attributes are tracked
// independently in the same journal format. A prior value the helper could not
// read is `unknown`, and an unknown entry is never restored, because writing
// `false` could switch off VoiceOver or another assistive tool that turned the
// flag on (T12).
//
// The file is `ax-tree.journal` in the socket's 0700 directory, next to the
// Stop marker. Every write goes to a 0600 temp file opened O_CREAT, O_EXCL and
// O_NOFOLLOW relative to the checked directory descriptor, is fsynced, then
// renamed over the journal in the same directory. An empty journal is removed.
//
// Foundation and Darwin only, with lifecycle.swift, so the helper and the local
// self-check (macos/launcher/status-model-check.swift) both compile it. The
// Accessibility calls live in ax-tree.swift.

import Darwin
import Foundation

let axManualAccessibilityAttribute = "AXManualAccessibility"
let axEnhancedUserInterfaceAttribute = "AXEnhancedUserInterface"
let axTreeSupportedAttributes: Set<String> = [
    axManualAccessibilityAttribute,
    axEnhancedUserInterfaceAttribute,
]
let axTreeJournalName = "ax-tree.journal"
let axTreeJournalVersion = 1
/// The journal holds a handful of entries; anything larger is not ours.
let axTreeJournalMaxBytes = 1 << 20

/// The journal sits in the socket's own 0700 directory.
func axTreeJournalPath(socketPath: String) -> String {
    return (socketPath as NSString).deletingLastPathComponent + "/" + axTreeJournalName
}

/// The flag's value before the helper set it.
enum AxTreePrior: String, Codable, Equatable {
    case on = "true"
    case off = "false"
    case unknown
}

struct AxTreeKey: Hashable {
    let pid: Int32
    let startTime: Int64
    let attribute: String
}

struct AxTreeJournalEntry: Codable, Equatable {
    let pid: Int32
    /// The process start time in microseconds since 1970, from the kernel, so a
    /// reused pid never matches.
    let startTime: Int64
    let bundleId: String
    let attribute: String
    let prior: AxTreePrior

    var key: AxTreeKey { AxTreeKey(pid: pid, startTime: startTime, attribute: attribute) }
}

/// What the kernel and the workspace say about a live pid.
struct AxTreeProcessFacts: Equatable {
    let startTime: Int64
    let bundleId: String
}

// MARK: - Pure rules

/// Add `entry` unless one with its key is there. The first prior value wins.
func axTreeJournalAdding(_ entries: [AxTreeJournalEntry], _ entry: AxTreeJournalEntry) -> (
    entries: [AxTreeJournalEntry], added: Bool
) {
    if entries.contains(where: { $0.key == entry.key }) { return (entries, false) }
    return (entries + [entry], true)
}

func axTreeJournalRemoving(_ entries: [AxTreeJournalEntry], _ key: AxTreeKey) -> [AxTreeJournalEntry] {
    return entries.filter { $0.key != key }
}

/// The read of the flag before the helper touches it.
enum AxTreeFlagRead: Equatable {
    case value(Bool)
    /// `kAXErrorAttributeUnsupported` on the read. An app can refuse the read
    /// and still take the write, so this says nothing about the write.
    case unsupported
    /// Any other error, no value, or a value that is not a boolean.
    case unreadable
}

func axTreeFlagRead(readError: Int32, value: Bool?) -> AxTreeFlagRead {
    if readError == axErrorSuccessRaw { return value.map { .value($0) } ?? .unreadable }
    if readError == axErrorAttributeUnsupportedRaw { return .unsupported }
    return .unreadable
}

enum AxTreeEnableStep: Equatable {
    /// An entry for this process is there: keep its prior value, set the flag.
    case join
    /// The flag is on and browxai did not set it: record nothing, change nothing.
    case alreadyOn
    /// Record this prior value, then set the flag.
    case record(AxTreePrior)
}

/// Only a read of `true` stops the enable. A read that fails, unsupported
/// included, records `unknown` and goes on to the write, which decides
/// whether the app has the switch.
func axTreeEnableStep(existing: AxTreeJournalEntry?, read: AxTreeFlagRead) -> AxTreeEnableStep {
    if existing != nil { return .join }
    switch read {
    case .value(true): return .alreadyOn
    case .value(false): return .record(.off)
    case .unsupported, .unreadable: return .record(.unknown)
    }
}

/// What the write of the flag came to.
enum AxTreeSetOutcome: Equatable {
    case set
    /// The write was refused with `kAXErrorAttributeUnsupported` on a first
    /// enable: the app has no switch. The entry is dropped and the session opens
    /// with a warning.
    case unsupported
    /// Any other error, or an unsupported write on a join: the entry stays for
    /// the restore and the open fails.
    case failed
}

func axTreeSetOutcome(step: AxTreeEnableStep, setError: Int32) -> AxTreeSetOutcome {
    if setError == axErrorSuccessRaw { return .set }
    if setError == axErrorAttributeUnsupportedRaw && step != .join { return .unsupported }
    return .failed
}

/// The wire answer: `set`, `already-on` or `unsupported`.
func axTreeEnableAnswer(_ step: AxTreeEnableStep, outcome: AxTreeSetOutcome?) -> String {
    if step == .alreadyOn { return "already-on" }
    return outcome == .unsupported ? "unsupported" : "set"
}

/// The log line for one enable: the pid, the attribute, and the AXError name
/// and code of the read and of the write, never a value or anything else read
/// from the app. A nil error is a call the helper did not make.
func axTreeEnableDiagnostic(
    pid: Int32,
    attribute: String = axManualAccessibilityAttribute,
    readError: Int32?,
    setError: Int32?,
    answer: String
) -> String {
    func describe(_ raw: Int32?) -> String {
        guard let raw = raw else { return "not made" }
        return "\(axErrorName(raw)) (\(raw))"
    }
    return "pid \(pid) (\(attribute)): enable read \(describe(readError)), write \(describe(setError)), answer \(answer)"
}

enum AxTreeRestoreStep: Equatable {
    case write(Bool)
    case skipUnknown
}

func axTreeRestoreStep(_ prior: AxTreePrior) -> AxTreeRestoreStep {
    switch prior {
    case .on: return .write(true)
    case .off: return .write(false)
    case .unknown: return .skipUnknown
    }
}

enum AxTreeReplayStep: Equatable {
    case restore(Bool)
    /// The prior value was never read: the flag stays until the app quits.
    case dropUnknown
    /// The pid is gone, or now names another process.
    case dropGone
    /// A protected process: never touched.
    case dropDenied
}

/// What the next helper start does with one journal entry. `facts` is nil when
/// the pid is not running.
func axTreeReplayStep(_ entry: AxTreeJournalEntry, facts: AxTreeProcessFacts?, denied: Bool) -> AxTreeReplayStep {
    guard axTreeSupportedAttributes.contains(entry.attribute) else { return .dropDenied }
    guard let facts = facts, facts.startTime == entry.startTime, facts.bundleId == entry.bundleId else {
        return .dropGone
    }
    if denied { return .dropDenied }
    switch axTreeRestoreStep(entry.prior) {
    case .write(let value): return .restore(value)
    case .skipUnknown: return .dropUnknown
    }
}

/// Keys to restore, in reverse journal order so an attribute enabled later
/// (such as AXEnhancedUserInterface) restores before one enabled earlier
/// (AXManualAccessibility).
func axTreeRestoreOrder(_ entries: [AxTreeJournalEntry], releasing keys: Set<AxTreeKey>) -> [AxTreeKey] {
    return entries.reversed().map { $0.key }.filter { keys.contains($0) }
}

/// Which connections turned the flag on for each entry. The flag is restored
/// only when the last of them restores or goes away, so one session closing
/// never pulls the tree out from under another.
struct AxTreeOwners: Equatable {
    private(set) var byKey: [AxTreeKey: Set<Int>] = [:]

    mutating func add(_ key: AxTreeKey, connection: Int) {
        byKey[key, default: []].insert(connection)
    }

    /// Remove `connection`; true when no owner is left.
    mutating func remove(_ key: AxTreeKey, connection: Int) -> Bool {
        guard var owners = byKey[key] else { return true }
        owners.remove(connection)
        if owners.isEmpty {
            byKey.removeValue(forKey: key)
            return true
        }
        byKey[key] = owners
        return false
    }

    func keys(ownedBy connection: Int) -> [AxTreeKey] {
        return byKey.filter { $0.value.contains(connection) }.map { $0.key }
    }

    func keys(ownedBy connection: Int, pid: Int32, attribute: String) -> [AxTreeKey] {
        return byKey.filter {
            $0.key.pid == pid && $0.key.attribute == attribute && $0.value.contains(connection)
        }.map { $0.key }
    }

    mutating func drop(_ key: AxTreeKey) {
        byKey.removeValue(forKey: key)
    }
}

// MARK: - Encoding

private struct AxTreeJournalFile: Codable {
    let version: Int
    let entries: [AxTreeJournalEntry]
}

func encodeAxTreeJournal(_ entries: [AxTreeJournalEntry]) -> Data? {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys]
    return try? encoder.encode(AxTreeJournalFile(version: axTreeJournalVersion, entries: entries))
}

/// Nil for a body that is not this version's journal or names an attribute
/// this helper does not manage.
func decodeAxTreeJournal(_ data: Data) -> [AxTreeJournalEntry]? {
    guard let file = try? JSONDecoder().decode(AxTreeJournalFile.self, from: data),
        file.version == axTreeJournalVersion,
        file.entries.allSatisfy({ axTreeSupportedAttributes.contains($0.attribute) })
    else { return nil }
    return file.entries
}

// MARK: - File IO

enum AxTreeJournalRead: Equatable {
    case missing
    case entries([AxTreeJournalEntry])
    case unreadable(String)
}

private func writeAllBytes(_ fd: Int32, _ data: Data) -> Bool {
    return data.withUnsafeBytes { raw -> Bool in
        guard let base = raw.baseAddress else { return true }
        var written = 0
        while written < data.count {
            let n = write(fd, base.advanced(by: written), data.count - written)
            if n < 0 && errno == EINTR { continue }
            if n <= 0 { return false }
            written += n
        }
        return true
    }
}

/// Replace the journal with `entries`, atomically. Returns nil on success, or why not.
func writeAxTreeJournal(_ entries: [AxTreeJournalEntry], at path: String) -> String? {
    let directory = (path as NSString).deletingLastPathComponent
    let name = (path as NSString).lastPathComponent
    let (dirFd, dirProblem) = openPrivateHelperDirectory(directory, missingIsOk: false)
    if let dirProblem = dirProblem { return dirProblem }
    defer { close(dirFd) }
    if entries.isEmpty {
        guard unlinkat(dirFd, name, 0) == 0 || errno == ENOENT else {
            return "could not remove \(path): \(String(cString: strerror(errno)))"
        }
        return nil
    }
    guard let body = encodeAxTreeJournal(entries) else { return "could not encode the journal" }
    let temp = ".\(name).\(getpid()).\(UUID().uuidString).tmp"
    let fd = openat(dirFd, temp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
    guard fd >= 0 else { return "could not create a temp file in \(directory): \(String(cString: strerror(errno)))" }
    var problem: String? = nil
    if fchmod(fd, 0o600) != 0 {
        problem = "could not set mode 0600 on the journal"
    } else if !writeAllBytes(fd, body) {
        problem = "could not write the journal: short write"
    } else if fsync(fd) != 0 {
        problem = "could not fsync the journal: \(String(cString: strerror(errno)))"
    }
    close(fd)
    if problem == nil, renameat(dirFd, temp, dirFd, name) != 0 {
        problem = "could not rename the journal into place: \(String(cString: strerror(errno)))"
    }
    if let problem = problem {
        unlinkat(dirFd, temp, 0)
        return problem
    }
    _ = fsync(dirFd)
    return nil
}

/// Read the journal. Anything at the path that is not this user's private
/// regular file, or a body that does not decode, is unreadable.
func readAxTreeJournal(at path: String) -> AxTreeJournalRead {
    let directory = (path as NSString).deletingLastPathComponent
    let name = (path as NSString).lastPathComponent
    let (dirFd, dirProblem) = openPrivateHelperDirectory(directory, missingIsOk: true)
    if let dirProblem = dirProblem { return .unreadable(dirProblem) }
    if dirFd < 0 { return .missing }
    defer { close(dirFd) }
    let fd = openat(dirFd, name, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
    guard fd >= 0 else {
        if errno == ENOENT { return .missing }
        return .unreadable("could not open \(path): \(String(cString: strerror(errno)))")
    }
    defer { close(fd) }
    var st = stat()
    guard fstat(fd, &st) == 0, (st.st_mode & S_IFMT) == S_IFREG, st.st_uid == getuid(), (st.st_mode & 0o077) == 0
    else {
        return .unreadable("\(path) is not a private regular file owned by this user")
    }
    guard st.st_size <= off_t(axTreeJournalMaxBytes) else { return .unreadable("\(path) is too large") }
    var data = Data()
    var buffer = [UInt8](repeating: 0, count: 8192)
    while true {
        let n = read(fd, &buffer, buffer.count)
        if n < 0 && errno == EINTR { continue }
        if n < 0 { return .unreadable("could not read \(path): \(String(cString: strerror(errno)))") }
        if n == 0 { break }
        data.append(contentsOf: buffer[0..<n])
        if data.count > axTreeJournalMaxBytes { return .unreadable("\(path) is too large") }
    }
    guard let entries = decodeAxTreeJournal(data) else { return .unreadable("\(path) does not decode") }
    return .entries(entries)
}
