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
// independently. A prior value the helper could not read is `unknown`, and an
// unknown entry is never restored, because writing `false` could switch off
// VoiceOver or another assistive tool that turned the flag on (T12). For
// `AXEnhancedUserInterface`, VoiceOver's running state is checked as a
// tri-state (`on`, `off`, `unknown`) before every write by combining
// `CFPreferencesAppSynchronize` + `CFPreferencesCopyAppValue` with a Darwin
// `proc_listpids`/`proc_pidpath` scan for VoiceOver: on `on` or `unknown`, an
// enable is skipped; on restore, `on` drops the entry without writing `false`,
// and `unknown` keeps the entry in the journal for retry without writing
// `false`.
//
// Journal format versions:
//   - version 1: legacy format carrying only `AXManualAccessibility` entries.
//   - version 2: written whenever any entry names `AXEnhancedUserInterface` or
//     any other non-manual attribute, so an older v1-only helper refuses to
//     decode it instead of replaying an enhanced entry onto
//     `AXManualAccessibility`. Downgrading to the v0.28.0 v1-only helper reads
//     a v2 journal as unreadable, and that helper's next journal save
//     overwrites the file, leaving any manual flags recorded in that v2 journal
//     on until the target app quits.
// Both v1 and v2 are decoded per entry at the JSON object level; entries whose
// attribute this helper does not manage retain their raw JSON verbatim while
// their process is still alive and matching, and are pruned once the process
// exits or its start time or bundle id no longer matches.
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
let axTreeJournalVersionV1 = 1
let axTreeJournalVersion = 2
/// The journal holds a handful of entries; anything larger is not ours.
let axTreeJournalMaxBytes = 1 << 20
/// Per-call Accessibility timeout for restores on the way out.
let axTreeExitCallTimeoutSeconds: Float = 0.25
/// Base exit budget for restoring flags on Stop, SIGTERM, SIGINT and idle exit.
let axTreeExitBudgetSeconds: TimeInterval = 1.0
/// Upper cap when scaling the exit restore budget with supported entry count.
let axTreeExitBudgetCapSeconds: TimeInterval = 1.5

/// Tri-state VoiceOver detection result. Both `.on` and `.unknown` block any
/// write to `AXEnhancedUserInterface` (fail closed).
enum VoiceOverState: Equatable {
    case on
    case off
    case unknown
}

let voiceOverExecutableSuffix = "/VoiceOver.app/Contents/MacOS/VoiceOver"

func isVoiceOverExecutablePath(_ path: String) -> Bool {
    return path.hasSuffix(voiceOverExecutableSuffix)
}

func parseVoiceOverPreferenceValue(_ raw: Any?) -> VoiceOverState {
    guard let raw = raw else { return .unknown }
    if let number = raw as? NSNumber {
        if CFGetTypeID(number) == CFBooleanGetTypeID() {
            return number.boolValue ? .on : .off
        }
        return number.intValue != 0 ? .on : .off
    }
    if let flag = raw as? Bool { return flag ? .on : .off }
    return .unknown
}

/// Combine the preference and process VoiceOver signals. Either signal seeing
/// VoiceOver on wins (`.on`). The live process scan is the only signal allowed
/// to say `.off`, so a failed or truncated process scan always fails closed as
/// `.unknown` even when the preference reads `false`.
func combineVoiceOverSignals(preference: VoiceOverState, process: VoiceOverState) -> VoiceOverState {
    if preference == .on || process == .on { return .on }
    if process == .unknown { return .unknown }
    return .off
}

/// Read VoiceOver's preference key via CoreFoundation (safe on the signal
/// dispatch queue without AppKit). `synchronize: false` avoids `cfprefsd` XPC
/// on the bounded exit path while the live process scan still guards `.off`.
func readVoiceOverPreferenceState(synchronize: Bool = true) -> VoiceOverState {
    if synchronize {
        _ = CFPreferencesAppSynchronize("com.apple.universalaccess" as CFString)
    }
    let raw = CFPreferencesCopyAppValue(
        "voiceOverOnOffKey" as CFString,
        "com.apple.universalaccess" as CFString
    )
    return parseVoiceOverPreferenceValue(raw)
}

/// Decide the non-match result of a `proc_listpids` scan. If the buffer filled
/// (`count >= capacity`), PIDs may have been truncated, so fail closed as
/// `.unknown`.
func voiceOverProcessScanResult(foundVoiceOver: Bool, count: Int, capacity: Int, readAny: Bool) -> VoiceOverState {
    if foundVoiceOver { return .on }
    guard count > 0, count < capacity, readAny else { return .unknown }
    return .off
}

/// Check running current-user processes via Darwin libproc (no AppKit, no XPC,
/// safe on the signal dispatch queue). Returns `.on` when VoiceOver is running,
/// `.off` when the scan succeeds completely with no VoiceOver process, or
/// `.unknown` when the process list cannot be read or the buffer filled.
func readVoiceOverProcessState() -> VoiceOverState {
    let estimatedBytes = proc_listpids(UInt32(PROC_UID_ONLY), getuid(), nil, 0)
    guard estimatedBytes > 0 else { return .unknown }
    let capacity = Int(estimatedBytes) / MemoryLayout<pid_t>.stride + 32
    var pids = [pid_t](repeating: 0, count: capacity)
    let actualBytes = proc_listpids(
        UInt32(PROC_UID_ONLY),
        getuid(),
        &pids,
        Int32(capacity * MemoryLayout<pid_t>.stride)
    )
    guard actualBytes > 0 else { return .unknown }
    let count = Int(actualBytes) / MemoryLayout<pid_t>.stride
    guard count > 0, count < capacity else { return .unknown }
    var pathBuf = [CChar](repeating: 0, count: Int(MAXPATHLEN) * 4)
    var readAny = false
    for i in 0..<count {
        let pid = pids[i]
        guard pid > 0 else { continue }
        let len = proc_pidpath(pid, &pathBuf, UInt32(pathBuf.count))
        if len > 0 {
            readAny = true
            let path = pathBuf.withUnsafeBufferPointer { buf -> String in
                let bytes = UnsafeRawBufferPointer(start: buf.baseAddress, count: Int(len))
                return String(decoding: bytes, as: UTF8.self)
            }
            if isVoiceOverExecutablePath(path) { return .on }
        }
    }
    return voiceOverProcessScanResult(foundVoiceOver: false, count: count, capacity: capacity, readAny: readAny)
}

/// Tri-state VoiceOver check combining preferences and live process inspection.
func readVoiceOverState(synchronizePreferences: Bool = true) -> VoiceOverState {
    return combineVoiceOverSignals(
        preference: readVoiceOverPreferenceState(synchronize: synchronizePreferences),
        process: readVoiceOverProcessState()
    )
}

/// Exit restore budget on Stop, SIGTERM, SIGINT and idle exit. One hung app
/// holding both AXManualAccessibility and AXEnhancedUserInterface can consume
/// two 0.25 s timeouts (0.5 s), so the base budget is 1.0 s and scales with
/// supported entry count up to 1.5 s to avoid starving other apps.
func axTreeExitBudget(supportedEntryCount: Int) -> TimeInterval {
    let scaled = Double(max(0, supportedEntryCount)) * Double(axTreeExitCallTimeoutSeconds)
    return min(axTreeExitBudgetCapSeconds, max(axTreeExitBudgetSeconds, scaled))
}

/// Write version 1 when every entry is AXManualAccessibility with no preserved
/// raw JSON, and version 2 whenever any entry names AXEnhancedUserInterface or
/// another attribute so an older v1-only helper never misapplies a non-manual
/// entry onto AXManualAccessibility.
func axTreeJournalVersionFor(_ entries: [AxTreeJournalEntry]) -> Int {
    return entries.allSatisfy { $0.attribute == axManualAccessibilityAttribute && $0.rawJSON == nil }
        ? axTreeJournalVersionV1
        : axTreeJournalVersion
}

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

struct AxTreeJournalEntry: Equatable {
    let pid: Int32
    /// The process start time in microseconds since 1970, from the kernel, so a
    /// reused pid never matches.
    let startTime: Int64
    let bundleId: String
    let attribute: String
    let prior: AxTreePrior
    /// Original canonical JSON bytes for an unsupported-attribute entry written
    /// by a newer helper, preserved verbatim on re-save without dropping extra
    /// fields or newer `prior` shapes. Nil for managed entries.
    let rawJSON: Data?

    init(
        pid: Int32,
        startTime: Int64,
        bundleId: String,
        attribute: String,
        prior: AxTreePrior,
        rawJSON: Data? = nil
    ) {
        self.pid = pid
        self.startTime = startTime
        self.bundleId = bundleId
        self.attribute = attribute
        self.prior = prior
        self.rawJSON = rawJSON
    }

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
    /// VoiceOver is running: skip AXEnhancedUserInterface without recording or writing.
    case skipVoiceOver
    /// Record this prior value, then set the flag.
    case record(AxTreePrior)
}

/// Only a read of `true` stops a normal enable. For `AXEnhancedUserInterface`,
/// VoiceOver being `.on` or `.unknown` also stops the enable so browxai never
/// touches or records a false prior while VoiceOver is running or unreadable.
/// A read that fails, unsupported included, records `unknown` and goes on to
/// the write, which decides whether the app has the switch.
func axTreeEnableStep(
    existing: AxTreeJournalEntry?,
    read: AxTreeFlagRead,
    attribute: String = axManualAccessibilityAttribute,
    voiceOver: VoiceOverState = .off
) -> AxTreeEnableStep {
    if attribute == axEnhancedUserInterfaceAttribute && voiceOver != .off {
        if existing == nil && read == .value(true) { return .alreadyOn }
        return .skipVoiceOver
    }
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

/// The wire answer: `set`, `already-on`, `unsupported` or `voiceover-skipped`.
func axTreeEnableAnswer(_ step: AxTreeEnableStep, outcome: AxTreeSetOutcome?) -> String {
    if step == .alreadyOn { return "already-on" }
    if step == .skipVoiceOver { return "voiceover-skipped" }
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
    /// VoiceOver is currently running: drop AXEnhancedUserInterface without
    /// writing false so screen-reader mode is not turned off under VoiceOver.
    case dropVoiceOver
    /// VoiceOver state could not be determined: keep AXEnhancedUserInterface in
    /// the journal without writing false so a later start can retry once the
    /// check succeeds.
    case keepVoiceOverUnknown
    /// The pid is gone, or now names another process.
    case dropGone
    /// A protected process: never touched.
    case dropDenied
    /// An entry whose attribute this helper does not manage: keep untouched in
    /// the journal, never write and never drop.
    case keepUnsupported
}

/// What a restore or startup replay does with one journal entry. `facts` is nil
/// when the pid is not running. Liveness and process identity are checked before
/// `.keepUnsupported`, so dead or mismatched unsupported entries are pruned
/// cleanly while live ones stay preserved verbatim.
func axTreeReplayStep(
    _ entry: AxTreeJournalEntry,
    facts: AxTreeProcessFacts?,
    denied: Bool,
    voiceOver: VoiceOverState = .off
) -> AxTreeReplayStep {
    guard let facts = facts, facts.startTime == entry.startTime, facts.bundleId == entry.bundleId else {
        return .dropGone
    }
    guard axTreeSupportedAttributes.contains(entry.attribute) else { return .keepUnsupported }
    if denied { return .dropDenied }
    if entry.attribute == axEnhancedUserInterfaceAttribute {
        if voiceOver == .on { return .dropVoiceOver }
        if voiceOver == .unknown { return .keepVoiceOverUnknown }
    }
    switch axTreeRestoreStep(entry.prior) {
    case .write(let value): return .restore(value)
    case .skipUnknown: return .dropUnknown
    }
}

/// Keys to restore, in reverse journal order so an attribute enabled later
/// (such as AXEnhancedUserInterface) restores before one enabled earlier
/// (AXManualAccessibility). Entries with unsupported attributes are never
/// selected for restore and stay untouched in the journal.
func axTreeRestoreOrder(_ entries: [AxTreeJournalEntry], releasing keys: Set<AxTreeKey>) -> [AxTreeKey] {
    return entries.reversed().map { $0.key }.filter {
        keys.contains($0) && axTreeSupportedAttributes.contains($0.attribute)
    }
}

/// Whether `step` removes `entry` from the journal after handling it.
/// `writeSucceeded` is used only when `step` is `.restore`.
func axTreeShouldRemoveEntry(after step: AxTreeReplayStep, writeSucceeded: Bool = false) -> Bool {
    switch step {
    case .dropGone, .dropDenied, .dropUnknown, .dropVoiceOver:
        return true
    case .keepUnsupported, .keepVoiceOverUnknown:
        return false
    case .restore:
        return writeSucceeded
    }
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

/// Maximum exact integer representable in IEEE-754 Double (`2^53 - 1`).
/// Avoids `Double(Int.max)` rounding up to `2^63` and trapping `Int(d)` /
/// `Int64(d)` on huge JSON numbers such as `9223372036854775808`.
private let maxExactDoubleInt: Double = 9_007_199_254_740_991.0

private func exactWholeInt(_ value: Any?) -> Int? {
    guard let num = value as? NSNumber, CFGetTypeID(num) != CFBooleanGetTypeID() else { return nil }
    let d = num.doubleValue
    guard d.isFinite, d.truncatingRemainder(dividingBy: 1) == 0,
        d >= -maxExactDoubleInt, d <= maxExactDoubleInt
    else { return nil }
    return Int(d)
}

private func exactWholeInt32(_ value: Any?) -> Int32? {
    guard let n = exactWholeInt(value), n >= Int(Int32.min), n <= Int(Int32.max) else { return nil }
    return Int32(n)
}

private func exactWholeInt64(_ value: Any?) -> Int64? {
    guard let num = value as? NSNumber, CFGetTypeID(num) != CFBooleanGetTypeID() else { return nil }
    let d = num.doubleValue
    guard d.isFinite, d.truncatingRemainder(dividingBy: 1) == 0,
        d >= -maxExactDoubleInt, d <= maxExactDoubleInt
    else { return nil }
    return Int64(d)
}

func encodeAxTreeJournal(_ entries: [AxTreeJournalEntry]) -> Data? {
    var rawEntries: [Any] = []
    rawEntries.reserveCapacity(entries.count)
    for entry in entries {
        if let rawJSON = entry.rawJSON,
            let obj = try? JSONSerialization.jsonObject(with: rawJSON, options: []) as? [String: Any]
        {
            rawEntries.append(obj)
        } else {
            rawEntries.append([
                "pid": Int(entry.pid),
                "startTime": entry.startTime,
                "bundleId": entry.bundleId,
                "attribute": entry.attribute,
                "prior": entry.prior.rawValue,
            ])
        }
    }
    let payload: [String: Any] = [
        "version": axTreeJournalVersionFor(entries),
        "entries": rawEntries,
    ]
    return try? JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys])
}

/// Decode a v1 or v2 journal per entry at the JSON object level.
/// - Requires `"version"` to be exact whole integer `1` or `2` (rejects
///   booleans like `true` and non-whole numbers like `2.5`).
/// - Supported attributes (`AXManualAccessibility`, `AXEnhancedUserInterface`)
///   decode into typed entries.
/// - Unsupported attributes retain their original raw JSON object verbatim
///   (preserving extra fields and any newer `prior` shape).
/// - A single malformed or unknown-prior entry does not fail the whole file:
///   valid managed entries and preserved unsupported entries are still returned.
///   Returns nil only when the container itself is invalid or a non-empty array
///   contains zero usable entries.
func decodeAxTreeJournal(_ data: Data) -> [AxTreeJournalEntry]? {
    guard let raw = try? JSONSerialization.jsonObject(with: data, options: []),
        let dict = raw as? [String: Any],
        let version = exactWholeInt(dict["version"]),
        version == axTreeJournalVersionV1 || version == axTreeJournalVersion,
        let rawEntries = dict["entries"] as? [Any]
    else { return nil }
    if rawEntries.isEmpty { return [] }
    var entries: [AxTreeJournalEntry] = []
    entries.reserveCapacity(rawEntries.count)
    for item in rawEntries {
        guard let obj = item as? [String: Any],
            let pid = exactWholeInt32(obj["pid"]),
            let startTime = exactWholeInt64(obj["startTime"]),
            let bundleId = obj["bundleId"] as? String,
            let attribute = obj["attribute"] as? String, !attribute.isEmpty
        else { continue }
        if axTreeSupportedAttributes.contains(attribute) {
            guard let priorRaw = obj["prior"] as? String,
                let prior = AxTreePrior(rawValue: priorRaw)
            else { continue }
            entries.append(
                AxTreeJournalEntry(
                    pid: pid,
                    startTime: startTime,
                    bundleId: bundleId,
                    attribute: attribute,
                    prior: prior
                )
            )
        } else {
            guard let rawData = try? JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys]) else {
                continue
            }
            let parsedPrior = (obj["prior"] as? String).flatMap(AxTreePrior.init(rawValue:)) ?? .unknown
            entries.append(
                AxTreeJournalEntry(
                    pid: pid,
                    startTime: startTime,
                    bundleId: bundleId,
                    attribute: attribute,
                    prior: parsedPrior,
                    rawJSON: rawData
                )
            )
        }
    }
    return entries.isEmpty ? nil : entries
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
