// Pure model for when the app checks for an update (RFC 0022 section 4.1): first
// check 10 minutes after launch, then every 24 hours plus 0 to 60 minutes of
// jitter, 1 hour of backoff after a failure doubling to at most 24 hours, a
// manual check at most once a minute, and a 24 hour delay after the zip upload
// on a scheduled check only. Pure functions of the state, an injected clock and
// an injected random source, as runtime-schedule.ts is for the npm runtime; the
// backoff sequence and the jitter span match its `SCHEDULE`.

import Foundation

let firstUpdateCheckDelay: TimeInterval = 10 * 60
let updateCheckInterval: TimeInterval = 24 * 3600
let updateCheckJitter: TimeInterval = 3600
let updateBackoffFirst: TimeInterval = 3600
let updateBackoffMax: TimeInterval = 24 * 3600
/// RFC 0015 D8: the window a maintainer has to pull a bad release.
let updatePublishDelay: TimeInterval = 24 * 3600
let manualUpdateCheckMinInterval: TimeInterval = 60

/// A number in [0, 1). Tests pass a fixed one.
typealias UpdateRandom = () -> Double

private func clamp01(_ x: Double) -> Double {
    x.isFinite ? min(max(x, 0), 0.999_999) : 0
}

/// 0 to 60 minutes, whole seconds.
func updateJitter(_ random: UpdateRandom) -> TimeInterval {
    (clamp01(random()) * updateCheckJitter).rounded(.down)
}

/// The wait after `failures` failed checks in a row: 1 hour, doubling, at most 24 hours.
func updateBackoff(failures: Int) -> TimeInterval {
    guard failures > 0 else { return 0 }
    var wait = updateBackoffFirst
    for _ in 1..<min(failures, 32) { wait = min(wait * 2, updateBackoffMax) }
    return wait
}

/// When the next scheduled check is due, or nil when automatic checks are off.
/// Never sooner than 10 minutes after launch. A last check time ahead of `now`
/// (a clock moved back, an edited file) counts as `now`, so it cannot push checks
/// off for longer than one interval.
func nextScheduledUpdateCheck(
    autoCheck: Bool, launchedAt: Date, lastCheck: UpdateLastCheck?, now: Date, random: UpdateRandom
) -> Date? {
    guard autoCheck else { return nil }
    let earliest = launchedAt.addingTimeInterval(firstUpdateCheckDelay)
    guard let last = lastCheck else { return earliest }
    let base = min(last.at, now)
    let due: Date
    if last.result == .failed {
        due = base.addingTimeInterval(updateBackoff(failures: max(1, last.failures)))
    } else {
        due = base.addingTimeInterval(updateCheckInterval + updateJitter(random))
    }
    return max(due, earliest)
}

/// "Check for Updates..." runs at most once a minute. It runs with automatic checks off.
func manualUpdateCheckAllowed(now: Date, lastManualAt: Date?) -> Bool {
    guard let last = lastManualAt else { return true }
    return now.timeIntervalSince(last) >= manualUpdateCheckMinInterval || now < last
}

/// A scheduled check shows a version only once its zip has been up for 24 hours.
/// A manual check shows it at once. An upload time ahead of `now` is not elapsed.
func releaseDelayElapsed(createdAt: Date, now: Date, manual: Bool) -> Bool {
    manual || now.timeIntervalSince(createdAt) >= updatePublishDelay
}
