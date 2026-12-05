// Pure decisions for when a check runs (RFC 0022 section 4.1, Q1): the scheduled
// check, "Check for Updates...", and when the launcher's timer next wakes. The
// due time itself comes from `nextScheduledUpdateCheck` in
// status-update-schedule-model.swift; this file adds the check in flight, the
// rate-limit wait and the automatic checks toggle.

import Foundation

/// The longest the timer sleeps before it reads the state again. A Mac that slept
/// past a due time checks within this long of waking, and a toggle changed in the
/// state file takes effect within it. Reading the file is local; no request is made.
let maxUpdateTimerSleep: TimeInterval = 15 * 60

enum ScheduledUpdateDecision: Equatable {
    /// Automatic checks are off: no scheduled request at all.
    case off
    /// A check is running; never a second one beside it.
    case busy
    case wait(until: Date)
    case run
}

/// Whether the scheduled check runs now. `due` is `nextScheduledUpdateCheck`'s
/// answer, `notBefore` the end of a rate-limit wait.
func scheduledUpdateDecision(
    autoCheck: Bool, due: Date?, notBefore: Date?, inFlight: Bool, now: Date
) -> ScheduledUpdateDecision {
    guard autoCheck, let due = due else { return .off }
    if inFlight { return .busy }
    let at = max(due, notBefore ?? due)
    return now >= at ? .run : .wait(until: at)
}

enum ManualUpdateDecision: Equatable {
    case run
    case busy
    /// "Check for Updates..." ran less than a minute ago.
    case tooSoon(until: Date)
    /// GitHub named a reset time that has not passed.
    case rateLimited(until: Date)
}

/// Whether "Check for Updates..." runs now. It runs with automatic checks off.
/// A rate-limit wait holds it too, since GitHub would refuse it again.
func manualUpdateDecision(now: Date, lastManualAt: Date?, notBefore: Date?, inFlight: Bool) -> ManualUpdateDecision {
    if inFlight { return .busy }
    if let until = notBefore, now < until { return .rateLimited(until: until) }
    guard manualUpdateCheckAllowed(now: now, lastManualAt: lastManualAt) else {
        return .tooSoon(until: (lastManualAt ?? now).addingTimeInterval(manualUpdateCheckMinInterval))
    }
    return .run
}

/// When the timer wakes next: at the due time, but never later than
/// `maxUpdateTimerSleep` from now and never in the past.
func updateTimerFireDate(_ decision: ScheduledUpdateDecision, now: Date) -> Date {
    let cap = now.addingTimeInterval(maxUpdateTimerSleep)
    switch decision {
    case .wait(let until): return max(now, min(until, cap))
    case .run: return now
    case .off, .busy: return cap
    }
}
