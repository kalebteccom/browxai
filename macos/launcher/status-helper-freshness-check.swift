// Local self-check for the stale desktop helper restart at app start
// (status-helper-freshness-model.swift), part of status-model-check.swift. Not
// compiled into Browxai.app and not run in CI. Every fact and both actions
// come from a fake; nothing touches a real helper.

import Foundation

/// The world as `refreshStaleDesktopHelper` sees it, with a log of the actions.
final class FakeDesktopHelperLifecycle: DesktopHelperLifecycleControl {
    /// One answer per `stopMarkerPresent` call; the last repeats.
    var markerReads: [Bool] = [false]
    var running: DesktopHelperRunningFacts?
    var bundled = DesktopHelperBundleFacts(executablePath: nil, changedAt: nil)
    var inFlight: Bool? = nil
    var stopTakes = true
    private(set) var calls: [String] = []
    private var markerIndex = 0

    func stopMarkerPresent() -> Bool {
        let value = markerReads[min(markerIndex, markerReads.count - 1)]
        markerIndex += 1
        return value
    }
    func runningHelper() -> DesktopHelperRunningFacts? { running }
    func bundledHelper() -> DesktopHelperBundleFacts { bundled }
    func requestInFlight() -> Bool? { inFlight }
    func stop() -> Bool {
        calls.append("stop")
        return stopTakes
    }
    func start() -> String {
        calls.append("start")
        return "Helper started (v0.1.0)"
    }
}

extension StatusModelCheck {
    static func checkHelperFreshness() {
        let t0 = Date(timeIntervalSince1970: 1_800_000_000)
        let path = "/Applications/Browxai.app/Contents/Library/LoginItems/Browxai Desktop Helper.app/Contents/MacOS/browxai-desktop-helper"
        func fresh(
            start: Date? = t0, changed: Date? = t0.addingTimeInterval(-3600),
            running: String? = path, bundled: String? = path, inFlight: Bool? = nil
        ) -> DesktopHelperFreshness {
            desktopHelperFreshness(
                processStartedAt: start, executableChangedAt: changed,
                processExecutablePath: running, bundleExecutablePath: bundled, requestInFlight: inFlight)
        }

        // The decision table.
        check(fresh() == .fresh, "freshness: started after the binary changed is fresh")
        check(fresh(changed: t0.addingTimeInterval(60)) == .stale(.binaryNewer), "freshness: a process older than the binary is stale")
        check(fresh(changed: t0) == .fresh, "freshness: the same instant is fresh")
        check(fresh(changed: t0.addingTimeInterval(0.4)) == .fresh, "freshness: the same second is fresh")
        check(fresh(changed: t0.addingTimeInterval(0.999)) == .fresh, "freshness: just under the tolerance is fresh")
        check(fresh(changed: t0.addingTimeInterval(1.0)) == .stale(.binaryNewer), "freshness: a full second later is stale")
        check(desktopHelperFreshnessToleranceSeconds == 1.0, "freshness: the tolerance is one second")
        check(fresh(start: nil) == .unknown(.missingFacts), "freshness: no process start time is unknown")
        check(fresh(changed: nil) == .unknown(.missingFacts), "freshness: no file time is unknown")
        check(fresh(running: nil) == .unknown(.missingFacts), "freshness: no process path is unknown")
        check(fresh(bundled: nil) == .unknown(.missingFacts), "freshness: no bundle path is unknown")
        check(fresh(start: nil, changed: nil, running: nil, bundled: nil) == .unknown(.missingFacts), "freshness: no facts is unknown")
        check(fresh(running: "/Users/a/.Trash/Browxai.app/Contents/MacOS/x") == .stale(.pathChanged), "freshness: a changed path is stale")
        check(fresh(start: nil, changed: nil, running: "/old/x", bundled: path) == .stale(.pathChanged), "freshness: a changed path decides without times")
        check(fresh(running: "/old/x", bundled: nil) == .unknown(.missingFacts), "freshness: no bundle path cannot show a change")
        check(fresh(running: "/a/b/../b/helper", bundled: "/a/b/helper") == .fresh, "freshness: the same path written two ways is fresh")
        check(fresh(changed: t0.addingTimeInterval(60), inFlight: true) == .unknown(.requestInFlight), "freshness: stale with a request running waits")
        check(fresh(running: "/old/x", inFlight: true) == .unknown(.requestInFlight), "freshness: a changed path with a request running waits")
        check(fresh(inFlight: true) == .fresh, "freshness: fresh with a request running is fresh")
        check(fresh(changed: t0.addingTimeInterval(60), inFlight: false) == .stale(.binaryNewer), "freshness: stale with nothing running")

        // App start with a fake world.
        func world(changedAfter seconds: TimeInterval) -> FakeDesktopHelperLifecycle {
            let w = FakeDesktopHelperLifecycle()
            w.running = DesktopHelperRunningFacts(startedAt: t0, executablePath: path)
            w.bundled = DesktopHelperBundleFacts(executablePath: path, changedAt: t0.addingTimeInterval(seconds))
            return w
        }

        let staleWorld = world(changedAfter: 60)
        let restarted = refreshStaleDesktopHelper(staleWorld)
        check(restarted == .restarted(.binaryNewer, start: "Helper started (v0.1.0)"), "app start: a stale helper is restarted")
        check(staleWorld.calls == ["stop", "start"], "app start: stopped, then started")
        check(desktopHelperRefreshMessage(restarted)?.hasPrefix("Restarted the desktop helper left from an older build") == true, "app start: the status line says so")

        let stopped = world(changedAfter: 60)
        stopped.markerReads = [true]
        check(refreshStaleDesktopHelper(stopped) == .leftStopped && stopped.calls.isEmpty, "app start: the Stop marker keeps a stale helper alone")
        check(desktopHelperRefreshMessage(.leftStopped) == nil, "app start: nothing to say after an operator Stop")

        let stoppedMidway = world(changedAfter: 60)
        stoppedMidway.markerReads = [false, true]
        check(refreshStaleDesktopHelper(stoppedMidway) == .leftStopped && stoppedMidway.calls.isEmpty, "app start: a Stop while the facts are read is kept")

        let stoppedNotRunning = FakeDesktopHelperLifecycle()
        stoppedNotRunning.markerReads = [true]
        check(refreshStaleDesktopHelper(stoppedNotRunning) == .leftStopped && stoppedNotRunning.calls.isEmpty, "app start: a stopped helper is not started")

        let none = FakeDesktopHelperLifecycle()
        check(refreshStaleDesktopHelper(none) == .notRunning && none.calls.isEmpty, "app start: no helper, nothing is started")

        let current = world(changedAfter: -3600)
        check(refreshStaleDesktopHelper(current) == .fresh && current.calls.isEmpty, "app start: a fresh helper is left alone")

        let sameSecond = world(changedAfter: 0.5)
        check(refreshStaleDesktopHelper(sameSecond) == .fresh && sameSecond.calls.isEmpty, "app start: a helper started in the same second is left alone")

        let unread = world(changedAfter: 60)
        unread.running = DesktopHelperRunningFacts(startedAt: nil, executablePath: nil)
        check(refreshStaleDesktopHelper(unread) == .unknown(.missingFacts) && unread.calls.isEmpty, "app start: missing facts change nothing")

        let moved = world(changedAfter: -3600)
        moved.running = DesktopHelperRunningFacts(startedAt: t0, executablePath: "/Users/a/.Trash/Browxai.app/x")
        check(refreshStaleDesktopHelper(moved) == .restarted(.pathChanged, start: "Helper started (v0.1.0)"), "app start: a helper from another path is restarted")

        let busy = world(changedAfter: 60)
        busy.inFlight = true
        check(refreshStaleDesktopHelper(busy) == .unknown(.requestInFlight) && busy.calls.isEmpty, "app start: a helper with a request running is left alone")

        let stubborn = world(changedAfter: 60)
        stubborn.stopTakes = false
        let timedOut = refreshStaleDesktopHelper(stubborn)
        check(timedOut == .stopTimedOut(.binaryNewer, start: "Helper started (v0.1.0)"), "app start: a stop that does not take is reported")
        check(stubborn.calls == ["stop", "start"], "app start: Start still runs, so the Stop marker the stop wrote is cleared")
        check(desktopHelperRefreshMessage(timedOut)?.contains("did not stop in time") == true, "app start: the status line says the stop did not take")
    }
}
