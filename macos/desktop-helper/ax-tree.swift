// The Chromium web accessibility tree (`AXManualAccessibility`) and optional
// screen-reader accessibility mode (`AXEnhancedUserInterface`) for one session
// (RFC 0021 section 4 and Q5): `axTreeEnable`, `axTreeRestore`,
// `axEnhancedEnable`, `axEnhancedRestore`, and every restore the helper does
// on its own. The journal rules and the file live in ax-tree-journal.swift.
//
// Who restores, and when:
//   - `axTreeRestore` / `axEnhancedRestore` from the connection that enabled
//     each attribute (session close, or an open that failed after the enable);
//   - the connection ending (the daemon closed it or died): every flag it set;
//   - the operator Stop timer, SIGTERM and SIGINT, and the standalone idle
//     exit: every flag, within the scaled exit budget (1.0 s base, capped at
//     1.5 s), then the helper exits;
//   - the next start, from the journal, after a crash or kill -9.
// A flag is restored only when the last connection that enabled it lets go,
// only to a value the helper read, and only on the same process (pid, start
// time and bundle id). An entry whose prior value is unknown is dropped and
// the flag stays on until the app quits. `AXEnhancedUserInterface` is touched
// only when the daemon calls `axEnhancedEnable` for an opted-in app, and
// VoiceOver's running state is checked before every write so running VoiceOver
// never loses screen-reader mode. Entries for attributes this helper does not
// manage are preserved untouched in the journal.
//
// The state is shared by the serial queue (requests, connection ends) and the
// signal queue (Stop, SIGTERM), so one lock guards it. An enable holds it from
// its Stop check to its write, so a Stop restore that runs after the latch
// always sees the entry.

import AppKit
import ApplicationServices
import Darwin
import Foundation

private let axTreeLock = NSLock()
private var axTreeJournalFile: String? = nil
private var axTreeEntries: [AxTreeJournalEntry] = []
private var axTreeOwners = AxTreeOwners()
/// Injectable seam for checking tri-state VoiceOver status right before any
/// `AXEnhancedUserInterface` write. Bool parameter controls whether
/// `CFPreferencesAppSynchronize` runs (false on bounded exit paths).
var axTreeVoiceOverState: (Bool) -> VoiceOverState = { readVoiceOverState(synchronizePreferences: $0) }

private let axTreeJournalFailedCode = "desktop-ax-tree-journal-failed"

private func axTreeLog(_ message: String) {
    FileHandle.standardError.write(Data(("browxai-desktop-helper: ax-tree: " + message + "\n").utf8))
}

/// The kernel's start time for `pid` and its bundle id, or nil when either is missing.
func axTreeProcessFacts(pid: Int32) -> AxTreeProcessFacts? {
    var info = kinfo_proc()
    var size = MemoryLayout<kinfo_proc>.stride
    var mib: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, pid]
    guard sysctl(&mib, u_int(mib.count), &info, &size, nil, 0) == 0, size > 0 else { return nil }
    let tv = info.kp_proc.p_starttime
    guard tv.tv_sec > 0,
        let bundleId = NSRunningApplication(processIdentifier: pid)?.bundleIdentifier, !bundleId.isEmpty
    else { return nil }
    return AxTreeProcessFacts(startTime: Int64(tv.tv_sec) * 1_000_000 + Int64(tv.tv_usec), bundleId: bundleId)
}

/// The flag's read and the raw AXError of the read, for the log.
private func readFlag(_ app: AXUIElement, attribute: String) -> (read: AxTreeFlagRead, error: Int32) {
    var raw: CFTypeRef?
    let err = AXUIElementCopyAttributeValue(app, attribute as CFString, &raw)
    let value = (raw as? NSNumber)?.boolValue
    return (axTreeFlagRead(readError: err.rawValue, value: value), err.rawValue)
}

private func writeFlag(_ app: AXUIElement, attribute: String, _ value: Bool) -> AXError {
    return AXUIElementSetAttributeValue(
        app, attribute as CFString, value ? kCFBooleanTrue : kCFBooleanFalse)
}

/// Write the in-memory entries. Called with the lock held.
private func persistLocked() -> String? {
    guard let path = axTreeJournalFile else { return "the journal path is not set" }
    return writeAxTreeJournal(axTreeEntries, at: path)
}

private func voiceOverReason(_ state: VoiceOverState) -> String {
    return state == .on ? "VoiceOver is running" : "VoiceOver state is unknown"
}

/// Put one entry's prior value back. True when the entry should be removed from
/// the journal (restored, unknown prior, VoiceOver running, or its process
/// gone); false keeps it untouched in memory and on disk (live unsupported
/// attribute, transient unknown VoiceOver state, or a failed AX write).
private func restoreEntryLocked(
    _ entry: AxTreeJournalEntry,
    callTimeout: Float?,
    initialVoiceOver: VoiceOverState,
    voiceOverState: (Bool) -> VoiceOverState
) -> Bool {
    let facts = axTreeProcessFacts(pid: entry.pid)
    let isSupported = axTreeSupportedAttributes.contains(entry.attribute)
    let denied = isSupported ? ((try? requireTargetNotDenied(pid: entry.pid)) == nil) : false
    let syncPrefs = (callTimeout == nil)
    let step = axTreeReplayStep(
        entry,
        facts: facts,
        denied: denied,
        voiceOver: entry.attribute == axEnhancedUserInterfaceAttribute ? initialVoiceOver : .off
    )
    switch step {
    case .keepUnsupported:
        return false
    case .dropGone, .dropDenied:
        return true
    case .dropUnknown:
        axTreeLog("pid \(entry.pid) (\(entry.bundleId)) \(entry.attribute): prior value unknown, left on until the app quits")
        return true
    case .dropVoiceOver:
        axTreeLog("pid \(entry.pid) (\(entry.bundleId)) \(entry.attribute): VoiceOver is running, skipping restore and dropping journal entry")
        return true
    case .keepVoiceOverUnknown:
        axTreeLog("pid \(entry.pid) (\(entry.bundleId)) \(entry.attribute): VoiceOver state is unknown, skipping restore and keeping journal entry for next start")
        return false
    case .restore(let value):
        // Re-check tri-state VoiceOver immediately before writing AXEnhancedUserInterface.
        if entry.attribute == axEnhancedUserInterfaceAttribute {
            let latestVo = voiceOverState(syncPrefs)
            if latestVo == .on {
                axTreeLog("pid \(entry.pid) (\(entry.bundleId)) \(entry.attribute): VoiceOver is running, skipping restore and dropping journal entry")
                return true
            }
            if latestVo == .unknown {
                axTreeLog("pid \(entry.pid) (\(entry.bundleId)) \(entry.attribute): VoiceOver state is unknown, skipping restore and keeping journal entry for next start")
                return false
            }
        }
        let app = appElement(for: entry.pid)
        if let timeout = callTimeout { AXUIElementSetMessagingTimeout(app, timeout) }
        let err = writeFlag(app, attribute: entry.attribute, value)
        let succeeded = (err == .success || err == .invalidUIElement)
        if !succeeded {
            axTreeLog(
                "pid \(entry.pid) (\(entry.bundleId)) \(entry.attribute): restore failed (\(axErrorName(err.rawValue)) (\(err.rawValue))), kept for the next start"
            )
        }
        return axTreeShouldRemoveEntry(after: step, writeSucceeded: succeeded)
    }
}

/// Restore `keys` whose last owner just let go, then save the journal.
/// Reads VoiceOver state once up front when any key is AXEnhancedUserInterface,
/// and keeps the fresh re-check immediately before each enhanced write.
/// Unsupported keys passed here (for replay / exit cleanup) are checked for
/// process liveness and pruned if dead/mismatched, or preserved verbatim if live.
private func restoreKeysLocked(
    _ keys: [AxTreeKey],
    callTimeout: Float?,
    deadline: Date? = nil,
    voiceOverState: (Bool) -> VoiceOverState = axTreeVoiceOverState
) {
    let syncPrefs = (callTimeout == nil)
    let hasEnhanced = keys.contains(where: { $0.attribute == axEnhancedUserInterfaceAttribute })
    let batchVoState: VoiceOverState = hasEnhanced ? voiceOverState(syncPrefs) : .off
    var changed = false
    for key in keys {
        if let deadline = deadline, Date() >= deadline { break }
        guard let entry = axTreeEntries.first(where: { $0.key == key }) else { continue }
        if axTreeSupportedAttributes.contains(entry.attribute) {
            axTreeOwners.drop(key)
        }
        if restoreEntryLocked(
            entry,
            callTimeout: callTimeout,
            initialVoiceOver: batchVoState,
            voiceOverState: voiceOverState
        ) {
            axTreeEntries = axTreeJournalRemoving(axTreeEntries, key)
            changed = true
        }
    }
    if changed, let problem = persistLocked() { axTreeLog("could not save the journal: \(problem)") }
}

/// Prune unsupported-attribute entries whose process has exited or no longer
/// matches startTime/bundleId, without making any AX IPC call.
private func pruneDeadUnsupportedEntriesLocked() {
    let unsupportedKeys = axTreeEntries
        .filter { !axTreeSupportedAttributes.contains($0.attribute) }
        .map { $0.key }
    guard !unsupportedKeys.isEmpty else { return }
    restoreKeysLocked(unsupportedKeys, callTimeout: nil)
}

private func performAxAttributeEnable(
    pid: Int32,
    attribute: String,
    connection: Int,
    voiceOverState: (Bool) -> VoiceOverState = axTreeVoiceOverState
) throws -> WireAxTreeEnable {
    try requireNotStopped()
    try requireTrusted()
    try requireTargetNotDenied(pid: pid)
    guard let facts = axTreeProcessFacts(pid: pid) else {
        throw HelperError(
            code: "desktop-app-not-running",
            message: "pid \(pid) is not a running application with a bundle id; \(attribute) was not changed."
        )
    }
    let app = appElement(for: pid)
    axTreeLock.lock()
    defer { axTreeLock.unlock() }
    try requireNotStopped()
    let key = AxTreeKey(pid: pid, startTime: facts.startTime, attribute: attribute)
    let existing = axTreeEntries.first(where: { $0.key == key })
    let flag = existing == nil ? readFlag(app, attribute: attribute) : nil
    let voState = attribute == axEnhancedUserInterfaceAttribute ? voiceOverState(true) : .off
    let step = axTreeEnableStep(
        existing: existing,
        read: flag?.read ?? .unreadable,
        attribute: attribute,
        voiceOver: voState
    )
    switch step {
    case .alreadyOn:
        let answer = axTreeEnableAnswer(step, outcome: nil)
        axTreeLog(axTreeEnableDiagnostic(
            pid: pid, attribute: attribute, readError: flag?.error, setError: nil, answer: answer))
        return WireAxTreeEnable(state: answer)
    case .skipVoiceOver:
        let answer = axTreeEnableAnswer(step, outcome: nil)
        axTreeLog(
            "pid \(pid) (\(attribute)): \(voiceOverReason(voState)), skipping enable ("
                + axTreeEnableDiagnostic(
                    pid: pid, attribute: attribute, readError: flag?.error, setError: nil, answer: answer)
                + ")"
        )
        return WireAxTreeEnable(state: answer)
    case .join:
        break
    case .record(let prior):
        let entry = AxTreeJournalEntry(
            pid: pid, startTime: facts.startTime, bundleId: facts.bundleId,
            attribute: attribute, prior: prior)
        let before = axTreeEntries
        axTreeEntries = axTreeJournalAdding(axTreeEntries, entry).entries
        // Write-ahead: nothing is set unless the journal holds the prior value.
        if let problem = persistLocked() {
            axTreeEntries = before
            throw HelperError(
                code: axTreeJournalFailedCode,
                message: "could not record the prior value for \(attribute) (\(problem)); the flag was not changed."
            )
        }
    }
    // Re-check tri-state VoiceOver immediately before writing AXEnhancedUserInterface.
    if attribute == axEnhancedUserInterfaceAttribute {
        let latestVo = voiceOverState(true)
        if latestVo != .off {
            if case .record = step {
                axTreeEntries = axTreeJournalRemoving(axTreeEntries, key)
                if let problem = persistLocked() { axTreeLog("could not save the journal: \(problem)") }
            }
            axTreeLog("pid \(pid) (\(attribute)): \(voiceOverReason(latestVo)) before write, skipping enable")
            return WireAxTreeEnable(state: "voiceover-skipped")
        }
    }
    axTreeOwners.add(key, connection: connection)
    let err = writeFlag(app, attribute: attribute, true)
    let outcome = axTreeSetOutcome(step: step, setError: err.rawValue)
    let answer = axTreeEnableAnswer(step, outcome: outcome)
    axTreeLog(axTreeEnableDiagnostic(
        pid: pid, attribute: attribute, readError: flag?.error, setError: err.rawValue,
        answer: outcome == .failed ? "failed" : answer))
    switch outcome {
    case .set:
        return WireAxTreeEnable(state: answer)
    case .unsupported:
        axTreeOwners.drop(key)
        axTreeEntries = axTreeJournalRemoving(axTreeEntries, key)
        if let problem = persistLocked() { axTreeLog("could not save the journal: \(problem)") }
        return WireAxTreeEnable(state: answer)
    case .failed:
        throw HelperError(
            code: desktopActionFailedCode,
            message: "setting \(attribute) failed (\(axErrorName(err.rawValue)) (\(err.rawValue))); the prior value stays recorded for the restore."
        )
    }
}

private func performAxAttributeRestore(pid: Int32, attribute: String, connection: Int) throws {
    try requireNotStopped()
    try requireTrusted()
    try requireTargetNotDenied(pid: pid)
    axTreeLock.lock()
    defer { axTreeLock.unlock() }
    let mine = axTreeOwners.keys(ownedBy: connection, pid: pid, attribute: attribute)
    let released = Set(mine.filter { axTreeOwners.remove($0, connection: connection) })
    restoreKeysLocked(axTreeRestoreOrder(axTreeEntries, releasing: released), callTimeout: nil)
}

/// `axTreeEnable { pid }` from connection `connection`.
func performAxTreeEnable(pid: Int32, connection: Int) throws -> WireAxTreeEnable {
    return try performAxAttributeEnable(pid: pid, attribute: axManualAccessibilityAttribute, connection: connection)
}

/// `axTreeRestore { pid }` from connection `connection`. Lets go of
/// `AXManualAccessibility` that `connection` enabled on `pid`; nothing recorded
/// is a no-op.
func performAxTreeRestore(pid: Int32, connection: Int) throws {
    try performAxAttributeRestore(pid: pid, attribute: axManualAccessibilityAttribute, connection: connection)
}

/// `axEnhancedEnable { pid }` from connection `connection`.
func performAxEnhancedEnable(pid: Int32, connection: Int) throws -> WireAxTreeEnable {
    return try performAxAttributeEnable(pid: pid, attribute: axEnhancedUserInterfaceAttribute, connection: connection)
}

/// `axEnhancedRestore { pid }` from connection `connection`. Lets go of
/// `AXEnhancedUserInterface` that `connection` enabled on `pid`; nothing
/// recorded is a no-op.
func performAxEnhancedRestore(pid: Int32, connection: Int) throws {
    try performAxAttributeRestore(pid: pid, attribute: axEnhancedUserInterfaceAttribute, connection: connection)
}

/// The connection ended: restore what only it held, in reverse journal order.
/// Runs on the serial queue.
func restoreAxTreeFlags(ownedBy connection: Int) {
    axTreeLock.lock()
    defer { axTreeLock.unlock() }
    let mine = axTreeOwners.keys(ownedBy: connection)
    let released = Set(mine.filter { axTreeOwners.remove($0, connection: connection) })
    restoreKeysLocked(axTreeRestoreOrder(axTreeEntries, releasing: released), callTimeout: nil)
}

/// Stop, SIGTERM, SIGINT and the idle exit: restore everything supported in
/// reverse journal order, bounded by `axTreeExitBudget` (1.0 s base, scaled up
/// to 1.5 s). What is left stays in the journal for the next start.
func restoreAllAxTreeFlags() {
    let start = Date()
    guard axTreeLock.lock(before: start.addingTimeInterval(axTreeExitBudgetSeconds)) else {
        axTreeLog("busy at exit; the journal covers the next start")
        return
    }
    defer { axTreeLock.unlock() }
    let keys = axTreeRestoreOrder(axTreeEntries, releasing: Set(axTreeEntries.map { $0.key }))
    let deadline = start.addingTimeInterval(axTreeExitBudget(supportedEntryCount: keys.count))
    restoreKeysLocked(keys, callTimeout: axTreeExitCallTimeoutSeconds, deadline: deadline)
    pruneDeadUnsupportedEntriesLocked()
}

/// At start, before any client: adopt the journal at `path` and restore what a
/// previous helper left on, in reverse journal order. Dead unsupported entries
/// are pruned without touching any app; live unsupported entries stay verbatim.
func replayAxTreeJournal(at path: String) {
    axTreeLock.lock()
    defer { axTreeLock.unlock() }
    axTreeJournalFile = path
    switch readAxTreeJournal(at: path) {
    case .missing:
        return
    case .unreadable(let why):
        axTreeLog("journal not replayed: \(why)")
        return
    case .entries(let entries):
        axTreeEntries = entries
        pruneDeadUnsupportedEntriesLocked()
        guard AXIsProcessTrusted() else {
            axTreeLog("no Accessibility permission; \(axTreeEntries.count) journal entries kept for the next start")
            return
        }
        restoreKeysLocked(
            axTreeRestoreOrder(axTreeEntries, releasing: Set(axTreeEntries.map { $0.key })),
            callTimeout: nil
        )
    }
}
