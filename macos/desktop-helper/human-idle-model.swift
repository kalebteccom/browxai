// Whether the newest HID event the helper sees is the person's or one the
// helper posted itself (RFC 0016 G8, the human-first pause).
//
// The helper reads the age of the newest mouse and keyboard event from the HID
// system state. Events the helper posts with `CGEvent.post` and `postToPid`
// can reset that age too, so a click followed by a key chord less than
// BROWX_DESKTOP_HUMAN_IDLE_MS apart refused with `desktop-human-active`: the
// helper read its own click as a person.
//
// The rule. The helper records the time of every event it posts. At each read
// the newest HID event's time is `now - idle`. When that time lies within
// `toleranceMs` (100 ms by default) of one of the helper's own posts, the event
// is the helper's, and the person's idle time is the age of the newest event
// the helper ever saw that was not its own. Any other event is the person's,
// and its age is the answer, as before.
//
// What the tolerance means. A person's event that lands within 100 ms of one of
// the helper's own posts is counted as the helper's. Every input check runs
// again immediately before each posted event, so a person who starts using the
// mouse or keyboard mid-action is still seen by the next check; only an event
// inside one of those 100 ms windows goes uncounted, and the person's next
// event outside them pauses the session. A person who moved the mouse just
// before a post is seen by the check that runs before that post.
//
// Fails closed: a negative or unreadable idle time, or a helper event with no
// earlier reading of the person, answers the raw HID age.
//
// No framework imports and no clock of its own: input.swift passes the times
// in, so the local self-check (macos/launcher/status-model-check.swift) drives
// every case with a fake clock.

/// How close, in milliseconds, an HID event must be to one of the helper's own
/// posts to count as the helper's.
let syntheticEventToleranceMs: Double = 100

/// How many of its own posts the helper remembers. Older ones drop off; an HID
/// event that only an older post explains reads as the person's, which fails
/// closed.
let syntheticPostMemory = 256

/// One read of the person's idle time.
struct HumanIdleReading: Equatable {
    /// The person's idle time in milliseconds.
    let idleMs: Int
    /// The newest HID event was one of the helper's own posts.
    let newestWasSynthetic: Bool
}

/// The helper's own posts and the newest event it saw from the person, on one
/// monotonic clock in milliseconds.
struct HumanIdleLedger: Equatable {
    private(set) var postsMs: [Double] = []
    private(set) var lastHumanMs: Double? = nil
    let toleranceMs: Double
    let memory: Int

    init(toleranceMs: Double = syntheticEventToleranceMs, memory: Int = syntheticPostMemory) {
        self.toleranceMs = max(0, toleranceMs)
        self.memory = max(1, memory)
    }

    /// The helper posted an event (or a down/up pair) at `atMs`.
    mutating func recordPost(atMs: Double) {
        guard atMs.isFinite else { return }
        postsMs.append(atMs)
        if postsMs.count > memory { postsMs.removeFirst(postsMs.count - memory) }
    }

    /// Whether an HID event at `eventMs` is one of the helper's own posts. A
    /// post later than `nowMs` plus the tolerance (a clock that went back)
    /// explains nothing.
    func isSynthetic(eventMs: Double, nowMs: Double) -> Bool {
        return postsMs.contains { post in
            post <= nowMs + toleranceMs && abs(eventMs - post) <= toleranceMs
        }
    }

    /// The person's idle time, given the raw HID age `observedIdleMs` read at `nowMs`.
    mutating func read(nowMs: Double, observedIdleMs: Int) -> HumanIdleReading {
        guard observedIdleMs >= 0, nowMs.isFinite else {
            return HumanIdleReading(idleMs: 0, newestWasSynthetic: false)
        }
        let eventMs = nowMs - Double(observedIdleMs)
        if !isSynthetic(eventMs: eventMs, nowMs: nowMs) {
            lastHumanMs = max(lastHumanMs ?? eventMs, eventMs)
            return HumanIdleReading(idleMs: observedIdleMs, newestWasSynthetic: false)
        }
        guard let human = lastHumanMs else {
            return HumanIdleReading(idleMs: observedIdleMs, newestWasSynthetic: true)
        }
        // Never less than the raw age: a remembered event later than now (a
        // clock that went back) gives the raw age, which is the helper's own
        // recent post and pauses.
        let sinceHuman = nowMs - human
        let idle = sinceHuman.isFinite ? max(observedIdleMs, Int(sinceHuman)) : observedIdleMs
        return HumanIdleReading(idleMs: idle, newestWasSynthetic: true)
    }
}

/// The numbers behind a `desktop-human-active` refusal, so a live run shows
/// whether the helper's own event or the person's tripped it.
func humanIdleDiagnostic(reading: HumanIdleReading, hidIdleMs: Int) -> String {
    let whose = reading.newestWasSynthetic ? "one of the helper's own events" : "not one of the helper's own events"
    return "Newest mouse or keyboard event: \(hidIdleMs) ms ago, \(whose) (tolerance \(Int(syntheticEventToleranceMs)) ms)."
}
