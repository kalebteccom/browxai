// Local self-check for pure parts of the desktop helper, part of
// status-model-check.swift. Not compiled into Browxai.app or the helper and not
// run in CI: the human-first idle time with the helper's own events left out
// (macos/desktop-helper/human-idle-model.swift).

import Foundation

extension StatusModelCheck {
    static func checkDesktopInputModels() {
        checkHumanIdleLedger()
    }

    // MARK: - Human first

    static func checkHumanIdleLedger() {
        check(syntheticEventToleranceMs == 100, "human idle: the default tolerance is 100 ms")

        // No posts yet: the HID age is the person's.
        var fresh = HumanIdleLedger()
        check(fresh.read(nowMs: 10_000, observedIdleMs: 30) == HumanIdleReading(idleMs: 30, newestWasSynthetic: false),
              "human idle: with no posts a recent event is the person's")
        check(fresh.read(nowMs: 10_000, observedIdleMs: 5_000).idleMs == 5_000, "human idle: with no posts the age is passed through")

        // A post, then an immediate post: a click then a key chord.
        var ledger = HumanIdleLedger()
        _ = ledger.read(nowMs: 100_000, observedIdleMs: 60_000)  // person last active at 40,000
        ledger.recordPost(atMs: 100_010)
        let afterClick = ledger.read(nowMs: 100_200, observedIdleMs: 185)  // HID event at 100,015
        check(afterClick.newestWasSynthetic, "human idle: the helper's click is its own")
        check(afterClick.idleMs == 60_200, "human idle: the person's idle time runs on from their last event")
        ledger.recordPost(atMs: 100_210)
        let afterChord = ledger.read(nowMs: 100_215, observedIdleMs: 3)
        check(afterChord.newestWasSynthetic && afterChord.idleMs == 60_215, "human idle: post then immediate post never trips itself")

        // A key chord posted to a pid that does not reset the HID age: the
        // newest event is still the earlier click, which a recorded post explains.
        var toPid = HumanIdleLedger()
        _ = toPid.read(nowMs: 0, observedIdleMs: 9_000)
        toPid.recordPost(atMs: 50)
        toPid.recordPost(atMs: 400)
        let older = toPid.read(nowMs: 450, observedIdleMs: 395)  // event at 55
        check(older.newestWasSynthetic && older.idleMs >= 1_500, "human idle: an earlier recorded post explains an older HID event")

        // A person's event between two posts pauses.
        var between = HumanIdleLedger()
        _ = between.read(nowMs: 1_000, observedIdleMs: 20_000)
        between.recordPost(atMs: 1_000)
        let human = between.read(nowMs: 1_600, observedIdleMs: 200)  // event at 1,400, 400 ms after the post
        check(!human.newestWasSynthetic && human.idleMs == 200, "human idle: an event between two posts is the person's")
        between.recordPost(atMs: 1_700)
        let afterNext = between.read(nowMs: 1_750, observedIdleMs: 48)  // the second post
        check(afterNext.newestWasSynthetic && afterNext.idleMs == 350,
              "human idle: the person's event stays remembered once the helper posts again")
        check(afterNext.idleMs < 1_500, "human idle: so the next input still pauses")

        // A person's event just before a post: the check before the post sees it.
        var before = HumanIdleLedger()
        _ = before.read(nowMs: 5_000, observedIdleMs: 30_000)
        let prePost = before.read(nowMs: 5_300, observedIdleMs: 250)  // event at 5,050
        check(!prePost.newestWasSynthetic && prePost.idleMs == 250, "human idle: an event before a post is the person's")
        before.recordPost(atMs: 5_400)
        let postRead = before.read(nowMs: 5_420, observedIdleMs: 15)
        check(postRead.newestWasSynthetic && postRead.idleMs == 370,
              "human idle: after the post the person's earlier event still counts")
        // More than the tolerance before a post is the person's even when no check ran.
        var early = HumanIdleLedger()
        _ = early.read(nowMs: 0, observedIdleMs: 50_000)
        early.recordPost(atMs: 2_000)
        let early150 = early.read(nowMs: 2_050, observedIdleMs: 200)  // event at 1,850
        check(!early150.newestWasSynthetic && early150.idleMs == 200, "human idle: 150 ms before a post is outside the tolerance")

        // The tolerance edges.
        var edge = HumanIdleLedger()
        _ = edge.read(nowMs: 0, observedIdleMs: 50_000)
        edge.recordPost(atMs: 1_000)
        check(edge.isSynthetic(eventMs: 1_100, nowMs: 1_200), "human idle: exactly the tolerance after a post is the helper's")
        check(!edge.isSynthetic(eventMs: 1_101, nowMs: 1_200), "human idle: just past the tolerance is the person's")
        check(edge.isSynthetic(eventMs: 900, nowMs: 1_200), "human idle: exactly the tolerance before a post is the helper's")
        check(!edge.isSynthetic(eventMs: 899, nowMs: 1_200), "human idle: just before the tolerance is the person's")
        var zero = HumanIdleLedger(toleranceMs: 0)
        _ = zero.read(nowMs: 0, observedIdleMs: 50_000)
        zero.recordPost(atMs: 1_000)
        check(zero.isSynthetic(eventMs: 1_000, nowMs: 1_000) && !zero.isSynthetic(eventMs: 1_001, nowMs: 1_001),
              "human idle: a zero tolerance matches only the post's own time")

        // Clock edge cases.
        var clock = HumanIdleLedger()
        check(clock.read(nowMs: 1_000, observedIdleMs: -1).idleMs == 0, "human idle: a negative HID age fails closed")
        check(clock.read(nowMs: .nan, observedIdleMs: 9_000).idleMs == 0, "human idle: an unreadable clock fails closed")
        clock.recordPost(atMs: 5_000)  // a post later than now: the clock went back
        let back = clock.read(nowMs: 2_000, observedIdleMs: 10)
        check(!back.newestWasSynthetic && back.idleMs == 10, "human idle: a post in the future explains nothing")
        var noHuman = HumanIdleLedger()
        noHuman.recordPost(atMs: 1_000)
        let unknownHuman = noHuman.read(nowMs: 1_020, observedIdleMs: 15)
        check(unknownHuman.newestWasSynthetic && unknownHuman.idleMs == 15,
              "human idle: a helper event with no earlier reading of the person answers the raw age")
        var future = HumanIdleLedger()
        _ = future.read(nowMs: 3_000, observedIdleMs: 0)  // person at 3,000
        future.recordPost(atMs: 1_000)
        let rewound = future.read(nowMs: 1_050, observedIdleMs: 40)  // clock went back; event at 1,010
        check(rewound.idleMs == 40, "human idle: a remembered event later than now gives the raw age")
        var ledgerNaN = HumanIdleLedger()
        ledgerNaN.recordPost(atMs: .infinity)
        check(ledgerNaN.postsMs.isEmpty, "human idle: a post at a time that is not finite is not recorded")

        // The refusal's numbers.
        check(
            humanIdleDiagnostic(reading: HumanIdleReading(idleMs: 200, newestWasSynthetic: false), hidIdleMs: 200)
                == "Newest mouse or keyboard event: 200 ms ago, not one of the helper's own events (tolerance 100 ms).",
            "human idle: the refusal says the newest event was the person's")
        check(
            humanIdleDiagnostic(reading: HumanIdleReading(idleMs: 350, newestWasSynthetic: true), hidIdleMs: 48)
                .contains("48 ms ago, one of the helper's own events"),
            "human idle: the refusal says the newest event was the helper's")

        // Memory is bounded and keeps the newest posts.
        var bounded = HumanIdleLedger(memory: 4)
        for t in 0..<10 { bounded.recordPost(atMs: Double(t * 1_000)) }
        check(bounded.postsMs == [6_000, 7_000, 8_000, 9_000], "human idle: memory keeps the newest posts")
        _ = bounded.read(nowMs: 9_000, observedIdleMs: 60_000)
        let evicted = bounded.read(nowMs: 9_500, observedIdleMs: 8_500)  // event at 1,000, forgotten
        check(!evicted.newestWasSynthetic, "human idle: an event only a forgotten post explains reads as the person's")
    }
}
