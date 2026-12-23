// Local self-check for the app hosting the operator channel
// (status-operator-host-model.swift, status-operator-host.swift), part of
// status-model-check.swift. Not compiled into Browxai.app and not run in CI.
// The host runs the real server on a real socket under the per-user temporary
// directory. Faked: the clock, the peer inspector, and the daemon control, so a
// restart is a counter and launchctl is never run.

import Darwin
import Foundation

/// A daemon that is running or not, and counts restarts.
final class OperatorFakeDaemonControl: OperatorDaemonControl {
    private let lock = NSLock()
    private var running: Bool
    private var count = 0
    init(running: Bool) { self.running = running }
    func setRunning(_ on: Bool) {
        lock.lock()
        running = on
        lock.unlock()
    }
    var restarts: Int {
        lock.lock()
        defer { lock.unlock() }
        return count
    }
    func isRunning() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return running
    }
    func restart() -> String {
        lock.lock()
        count += 1
        lock.unlock()
        return "Service restarted"
    }
}

extension StatusModelCheck {
    /// Poll for up to 3 seconds.
    static func eventually(_ condition: () -> Bool) -> Bool {
        for _ in 0..<600 {
            if condition() { return true }
            usleep(5_000)
        }
        return false
    }

    static func checkOperatorHost() {
        checkOperatorHostModel()
        checkOperatorRestartRules()
        checkApprovalsRows()
        guard let root = operatorTempRoot() else {
            check(false, "host: no per-user temp directory")
            return
        }
        defer { try? FileManager.default.removeItem(atPath: root) }
        checkOperatorLock(root: root)
        checkOperatorHostLifecycle(root: root)
    }

    static func checkOperatorHostModel() {
        check(operatorHostState(after: .ready, from: .waiting) == .ready, "host state: ready")
        for e in [OperatorServerEvent.peerLeft, .peerLeftAfterWelcome, .closed(.authFailed), .closed(.shutdown)] {
            check(operatorHostState(after: e, from: .ready) == .waiting, "host state: \(e) is not connected")
        }
        check(operatorHostState(after: .connected, from: .waiting) == .waiting, "host state: a connection before the handshake is not ready")
        check(operatorHostState(after: .refused(id: "x", code: "c"), from: .ready) == .ready, "host state: a refused prompt keeps the state")
        check(operatorHostState(after: .ready, from: .off(.unsigned)) == .off(.unsigned), "host state: off stays off")
        let titles: [(OperatorHostState, String)] = [
            (.ready, "Approvals: Ready"),
            (.waiting, "Approvals: Not connected"),
            (.off(.unsigned), "Approvals: Not connected (unsigned build)"),
            (.off(.anotherInstance), "Approvals: Not connected (another copy is running)"),
            (.off(.failed(code: "socket-failed")), "Approvals: Not connected (channel could not start)"),
        ]
        for (state, title) in titles {
            check(approvalsRowTitle(state) == title, "approvals row: \(title)")
            check(!title.contains("socket-failed") && title.count <= 60, "approvals row: short and names no code")
        }
    }

    /// The status menu row and the Capabilities pane's operator-channel row.
    static func checkApprovalsRows() {
        let snapshot = StatusSnapshot(
            daemon: .running(pid: 7), loginItem: .enabled, helper: .notRunning, appVersion: "1.0.0", nodeVersion: nil,
            teamID: "ABCDE12345", daemonSocketPath: "/Users/someone/Library/Application Support/Browxai/run/browxai.sock")
        let without = buildStatusMenuRows(snapshot, homeDirectory: "/Users/someone")
        check(!without.contains { $0.title.hasPrefix("Approvals:") }, "approvals menu: no row before the host reports")
        for state in [OperatorHostState.ready, .waiting, .off(.unsigned)] {
            let rows = buildStatusMenuRows(snapshot, homeDirectory: "/Users/someone", approvals: state)
            let at = rows.firstIndex { $0.title.hasPrefix("Approvals:") }
            check(rows.count == without.count + 1 && at != nil, "approvals menu: one row for \(state)")
            if let at = at {
                check(rows[at].title == approvalsRowTitle(state) && !rows[at].enabled && rows[at].action == .none, "approvals menu: \(state) is a plain line")
                check(rows[at - 1].action == .daemonRestart && !rows[at].separatorBefore, "approvals menu: \(state) sits under the daemon rows")
            }
        }
        check(buildStatusMenuRows(snapshot, homeDirectory: "/Users/someone", approvals: .off(.unsigned)).contains { $0.title == "Approvals: Not connected (unsigned build)" }, "approvals menu: an unsigned build says not connected")

        func channelRow(_ live: LiveCapabilities) -> CapabilityPaneRow? {
            let inputs = CapabilityRowInputs(settingsFile: nil, inherited: nil, saved: SavedCapabilityLists(), live: live)
            return buildCapabilityRows(inputs).first { $0.name == operatorChannelCapability }.map(appHostedChannelRow)
        }
        let on = channelRow(.known(Set(defaultCapabilityNames + [operatorChannelCapability])))
        check(on?.state == .ok && on?.toggle == nil && on?.detail.hasPrefix("On: the Browxai app hands the service this channel") == true, "pane: operator-channel on in the live set says on")
        let off = channelRow(.known(Set(defaultCapabilityNames)))
        check(off?.state == .off && off?.detail.hasPrefix("Off for the running service.") == true, "pane: operator-channel off in the live set says off")
        let stopped = channelRow(.stopped)
        check(stopped?.state == .unknown && stopped?.toggle == nil, "pane: operator-channel with no daemon is unknown")
        for row in [on, off, stopped].compactMap({ $0 }) {
            check(!row.detail.contains("Only the environment"), "pane: operator-channel does not claim only the environment turns it on")
        }
    }

    static func checkOperatorRestartRules() {
        let t0: UInt64 = 1_000_000
        var (d, b) = operatorRestartDecision(.appStarted, daemonRunning: true, book: OperatorRestartBook(), nowMs: t0)
        check(d == .restart && b.lastRestartMs == t0 && b.restartsSinceReady == 1, "restart: app start with a daemon running")
        (d, _) = operatorRestartDecision(.appStarted, daemonRunning: false, book: OperatorRestartBook(), nowMs: t0)
        check(d == .skip("no-daemon"), "restart: app start with no daemon")
        for e in [OperatorServerEvent.peerLeftAfterWelcome, .closed(.authFailed)] {
            (d, _) = operatorRestartDecision(.event(e), daemonRunning: true, book: OperatorRestartBook(), nowMs: t0)
            check(d == .restart, "restart: \(e) with a daemon running")
            (d, _) = operatorRestartDecision(.event(e), daemonRunning: false, book: OperatorRestartBook(), nowMs: t0)
            check(d == .skip("no-daemon"), "restart: \(e) with no daemon")
        }
        for e in [OperatorServerEvent.peerLeft, .connected, .closed(.handshakeTimeout), .closed(.peerRefused), .closed(.oversizedFrame), .refused(id: "r", code: "c")] {
            (d, _) = operatorRestartDecision(.event(e), daemonRunning: true, book: OperatorRestartBook(), nowMs: t0)
            check(d == .skip("not-a-token-mismatch"), "restart: \(e) never restarts")
        }
        // Once per interval, and three in a row at most without a ready.
        b = OperatorRestartBook()
        (d, b) = operatorRestartDecision(.appStarted, daemonRunning: true, book: b, nowMs: t0)
        (d, b) = operatorRestartDecision(.event(.peerLeftAfterWelcome), daemonRunning: true, book: b, nowMs: t0 + 1_000)
        check(d == .skip("restarted-recently"), "restart: not again within the interval")
        (d, b) = operatorRestartDecision(.event(.peerLeftAfterWelcome), daemonRunning: true, book: b, nowMs: t0 + operatorRestartMinIntervalMs)
        check(d == .restart && b.restartsSinceReady == 2, "restart: again after the interval")
        (d, b) = operatorRestartDecision(.event(.closed(.authFailed)), daemonRunning: true, book: b, nowMs: t0 + 2 * operatorRestartMinIntervalMs)
        check(d == .restart && b.restartsSinceReady == 3, "restart: a third")
        (d, b) = operatorRestartDecision(.event(.peerLeftAfterWelcome), daemonRunning: true, book: b, nowMs: t0 + 3 * operatorRestartMinIntervalMs)
        check(d == .skip("too-many-restarts"), "restart: no fourth without a ready")
        (d, b) = operatorRestartDecision(.event(.ready), daemonRunning: false, book: b, nowMs: t0 + 3 * operatorRestartMinIntervalMs)
        check(d == .skip("ready") && b.restartsSinceReady == 0, "restart: a ready resets the count")
        (d, b) = operatorRestartDecision(.event(.peerLeftAfterWelcome), daemonRunning: true, book: b, nowMs: t0 + 4 * operatorRestartMinIntervalMs)
        check(d == .restart, "restart: after a ready it may restart again")
    }

    static func checkOperatorLock(root: String) {
        let paths = OperatorPaths(directory: root + "/l/operator")
        _ = prepareOperatorDirectory(paths)
        let first = acquireOperatorLock(paths)
        guard case .acquired(let fd) = first else {
            check(false, "lock: the first owner gets it")
            return
        }
        check(modeOf(paths.lock).map { $0 & 0o7777 } == 0o600, "lock: the lock file is 0600")
        check(acquireOperatorLock(paths) == .heldElsewhere, "lock: a second owner is refused")
        close(fd)
        if case .acquired(let again) = acquireOperatorLock(paths) {
            check(true, "lock: free again once released")
            close(again)
        } else {
            check(false, "lock: free again once released")
        }
        unlink(paths.lock)
        symlink(root + "/elsewhere-lock", paths.lock)
        check(acquireOperatorLock(paths) == .failed, "lock: a link is not followed")
        unlink(paths.lock)
    }

    static func checkOperatorHostLifecycle(root: String) {
        let node = "/Applications/Browxai.app/Contents/Resources/node/bin/node"
        let team = "ABCDE12345"
        let good = OperatorPeerFacts(uid: getuid(), pid: getpid(), executablePath: node, signature: .satisfied)
        let ui = DispatchQueue(label: "check.operator-host.ui")
        let deliver: (@escaping () -> Void) -> Void = { ui.async(execute: $0) }
        func stateOf(_ host: OperatorHost) -> OperatorHostState { ui.sync { host.state } }

        // An unsigned app hosts nothing and makes no file.
        let unsignedPaths = OperatorPaths(directory: root + "/u/operator")
        let unsignedExp = OperatorPeerExpectation(uid: getuid(), nodePath: node, appTeam: nil)
        let unsignedDaemon = OperatorFakeDaemonControl(running: true)
        let unsigned = OperatorHost(
            paths: unsignedPaths, expectation: unsignedExp, inspector: OperatorFakeInspector(good), daemon: unsignedDaemon,
            clock: OperatorFakeClock(), deliver: deliver)
        check(unsigned.start() == .off(.unsigned), "host: an unsigned app is off")
        unsigned.drainRestarts()
        check(modeOf(unsignedPaths.directory) == nil, "host: an unsigned app makes no directory")
        check(unsignedDaemon.restarts == 0, "host: an unsigned app restarts nothing")
        unsigned.stop()

        // A signed app with a daemon already running.
        let paths = OperatorPaths(directory: root + "/h/operator")
        let expected = OperatorPeerExpectation(uid: getuid(), nodePath: node, appTeam: team)
        let clock = OperatorFakeClock()
        let daemon = OperatorFakeDaemonControl(running: true)
        let host = OperatorHost(
            paths: paths, expectation: expected, inspector: OperatorFakeInspector(good), daemon: daemon, clock: clock,
            deliver: deliver)
        var states: [OperatorHostState] = []
        ui.sync { host.onState = { states.append($0) } }
        check(host.start() == .waiting, "host: a signed app listens")
        check(eventually { daemon.restarts == 1 }, "host: a daemon already running is restarted once at start")
        guard case .success(let token) = readOperatorToken(paths: paths) else {
            check(false, "host: the token file is readable the way run reads it")
            host.stop()
            return
        }
        let handoff = readOperatorHandoffFacts(paths)
        check(operatorHandoffDecision(token: handoff.token, socket: handoff.socket, appTeam: team, paths: paths) == .addChannel(socket: paths.socket, token: token), "host: run would hand the daemon this channel")

        // A second copy never touches the first one's socket or token.
        let secondDaemon = OperatorFakeDaemonControl(running: true)
        let second = OperatorHost(
            paths: paths, expectation: expected, inspector: OperatorFakeInspector(good), daemon: secondDaemon, clock: clock,
            deliver: deliver)
        var socketBefore = stat()
        lstat(paths.socket, &socketBefore)
        check(second.start() == .off(.anotherInstance), "host: a second copy is off")
        second.drainRestarts()
        second.stop()
        var socketAfter = stat()
        lstat(paths.socket, &socketAfter)
        check(socketAfter.st_ino == socketBefore.st_ino && socketAfter.st_ino != 0, "host: the second copy left the socket alone")
        if case .success(let still) = readOperatorToken(paths: paths) { check(still == token, "host: the second copy left the token alone") } else { check(false, "host: the second copy left the token alone") }
        check(secondDaemon.restarts == 0, "host: the second copy restarts nothing")

        // The daemon the restart started connects with the new token.
        if let d = OperatorFakeDaemon(path: paths.socket) {
            check(d.handshake(token: token).ready, "host: the new token's handshake reaches ready")
            check(eventually { stateOf(host) == .ready }, "host: the state is ready")
            check(approvalsRowTitle(stateOf(host)) == "Approvals: Ready", "host: the row says ready")
            d.hangUp()
            check(eventually { stateOf(host) == .waiting }, "host: a disconnect is not connected")
        } else {
            check(false, "host: the socket accepts")
        }

        // A daemon with an older token, inside the restart interval: no restart yet.
        let older = generateOperatorToken() ?? ""
        if let d = OperatorFakeDaemon(path: paths.socket) {
            _ = d.handshake(token: older)
            d.hangUp()
        }
        usleep(100_000)
        host.drainRestarts()
        check(daemon.restarts == 1, "host: an older token right after a restart waits out the interval")
        clock.advance(operatorRestartMinIntervalMs)
        if let d = OperatorFakeDaemon(path: paths.socket) {
            _ = d.handshake(token: older)
            d.hangUp()
        }
        check(eventually { daemon.restarts == 2 }, "host: an older token restarts the daemon")
        // With no daemon running, nothing restarts.
        daemon.setRunning(false)
        clock.advance(operatorRestartMinIntervalMs)
        if let d = OperatorFakeDaemon(path: paths.socket) {
            _ = d.handshake(token: older, sendAuthAnyway: true)
            d.hangUp()
        }
        usleep(100_000)
        host.drainRestarts()
        check(daemon.restarts == 2, "host: no daemon running, no restart")

        // Quit: files gone, and nothing restarts afterwards.
        daemon.setRunning(true)
        host.stop()
        check(modeOf(paths.socket) == nil && modeOf(paths.token) == nil, "host: stop removes the socket and the token")
        host.drainRestarts()
        check(daemon.restarts == 2, "host: no restart after stop")
        ui.sync {}
        check(states.first == .waiting && states.contains(.ready), "host: the owner saw waiting then ready")

        // A new start writes a new token.
        let again = OperatorHost(
            paths: paths, expectation: expected, inspector: OperatorFakeInspector(good), daemon: OperatorFakeDaemonControl(running: false),
            clock: clock, deliver: deliver)
        check(again.start() == .waiting, "host: a second start after a quit listens")
        if case .success(let rotated) = readOperatorToken(paths: paths) { check(rotated != token, "host: every start rotates the token") } else { check(false, "host: every start rotates the token") }
        again.stop()
    }
}
