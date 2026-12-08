// The menu-bar app hosting the operator channel: the instance lock, a fresh
// token per app start, the server (status-operator-io.swift) on its own queue,
// prompts handed to the prompt alerts, and the daemon restart that hands a
// running daemon the new token. The rules are in status-operator-host-model.swift.
//
// Threads: `start`, `answer` and `stop` run on the main thread. The server reads
// and writes the socket on its own queue. Prompts, dismissals and state changes
// reach the owner through `deliver` (the main queue in the app), and a restart
// runs on its own queue because launchctl blocks for seconds.
//
// A restart closes every session the daemon has open. It goes through the same
// launchctl path and validated agent label as the menu's Restart Daemon.

import Darwin
import Foundation

/// Starts and checks the launchd daemon. The app's adapter uses launchctl with
/// the validated agent label; the self-check uses a fake.
protocol OperatorDaemonControl: AnyObject {
    func isRunning() -> Bool
    /// Blocking. Returns a line for the log.
    func restart() -> String
}

/// Who shows the prompts. Called through `deliver`, one call at a time.
protocol OperatorPromptSink: AnyObject {
    func present(_ request: OperatorRequest)
    func dismiss(id: String, cause: OperatorAbandonCause)
}

extension OperatorPaths {
    /// Held with flock for as long as one app owns the channel.
    var lock: String { directory + "/operator.lock" }
}

enum OperatorLockResult: Equatable {
    case acquired(fd: Int32)
    case heldElsewhere
    case failed
}

/// One owner at a time. The lock is the user's own regular file in the private
/// directory, taken without waiting, and released when the descriptor closes,
/// at `stop` or when the process ends.
func acquireOperatorLock(_ paths: OperatorPaths) -> OperatorLockResult {
    let fd = open(paths.lock, O_RDWR | O_CREAT | O_NOFOLLOW | O_CLOEXEC, 0o600)
    guard fd >= 0 else { return .failed }
    var st = stat()
    guard fstat(fd, &st) == 0, (st.st_mode & S_IFMT) == S_IFREG, st.st_uid == getuid() else {
        close(fd)
        return .failed
    }
    guard flock(fd, LOCK_EX | LOCK_NB) == 0 else {
        let busy = errno == EWOULDBLOCK
        close(fd)
        return busy ? .heldElsewhere : .failed
    }
    return .acquired(fd: fd)
}

final class OperatorHost {
    private let paths: OperatorPaths
    private let expectation: OperatorPeerExpectation
    private let inspector: OperatorPeerInspector
    private let daemon: OperatorDaemonControl
    private let clock: OperatorClock
    private let support: OperatorPromptSupport
    private let deliver: (@escaping () -> Void) -> Void
    private let restartQueue = DispatchQueue(label: "com.kalebtec.browxai.operator-restart", qos: .utility)
    private let stopLock = NSLock()
    private var stopped = false
    private var server: OperatorServer?
    private var lockFd: Int32 = -1
    /// Only on `restartQueue`.
    private var book = OperatorRestartBook()

    weak var sink: OperatorPromptSink?
    /// A saved-allow desktop open notice from the daemon, through `deliver`.
    var onDesktopOpenNotice: ((OperatorDesktopOpenNotice) -> Void)?
    /// Called through `deliver` on every handshake completion (`ready`),
    /// including reconnects, so the app can resend verified desktop lists.
    var onReady: (() -> Void)?
    /// The new state, through `deliver`.
    var onState: ((OperatorHostState) -> Void)?
    /// A line for the app's log, through `deliver`. Never the token, never a path.
    var onLog: ((String) -> Void)?
    /// Changed only through `deliver`.
    private(set) var state: OperatorHostState = .waiting

    init(
        paths: OperatorPaths, expectation: OperatorPeerExpectation, inspector: OperatorPeerInspector,
        daemon: OperatorDaemonControl, clock: OperatorClock = OperatorMonotonicClock(),
        support: OperatorPromptSupport = .everyKind,
        deliver: @escaping (@escaping () -> Void) -> Void = { DispatchQueue.main.async(execute: $0) }
    ) {
        self.paths = paths
        self.expectation = expectation
        self.inspector = inspector
        self.daemon = daemon
        self.clock = clock
        self.support = support
        self.deliver = deliver
    }

    /// Take the lock, write a fresh token, open the socket, and restart a daemon
    /// that is already running so it reads the new token. Fast file and socket
    /// work only; the restart is queued.
    @discardableResult
    func start() -> OperatorHostState {
        guard let team = expectation.appTeam, isAppleTeamID(team) else { return settle(.off(.unsigned)) }
        if case .failure(let e) = prepareOperatorDirectory(paths) { return settle(.off(.failed(code: e.code))) }
        switch acquireOperatorLock(paths) {
        case .heldElsewhere: return settle(.off(.anotherInstance))
        case .failed: return settle(.off(.failed(code: "lock-failed")))
        case .acquired(let fd): lockFd = fd
        }
        guard let token = generateOperatorToken() else { return fail(OperatorIOError.randomFailed.code) }
        if case .failure(let e) = writeOperatorToken(token, paths: paths) { return fail(e.code) }
        let server = OperatorServer(
            paths: paths, token: token, support: support, expectation: expectation, inspector: inspector,
            clock: clock, notify: { [weak self] notice in self?.handle(notice) })
        if case .failure(let e) = server.start() {
            removeOperatorFiles(paths)
            return fail(e.code)
        }
        self.server = server
        let started = settle(.waiting)
        scheduleRestart(.appStarted)
        return started
    }

    /// The person's answer to the prompt on screen. Never with a grant: an
    /// Allow from this app covers one request (plus an optional `remember`
    /// result on a rememberable desktop prompt after sealed persistence).
    func answer(id: String, _ answer: OperatorUIAnswer) {
        server?.answer(id: id, OperatorUIAnswer(decision: answer.decision, value: answer.value, remember: answer.remember))
    }

    /// Push verified file-derived desktop allow and permaban lists to the
    /// connected daemon. Returns true when sent live, false if disconnected.
    @discardableResult
    func sendDesktopLists(_ lists: OperatorDesktopLists) -> Bool {
        server?.sendDesktopLists(lists) ?? false
    }

    /// True when the daemon rejected a `desktop-lists` frame or a push happened
    /// while disconnected.
    var desktopListsOutOfSync: Bool {
        server?.desktopListsOutOfSync ?? false
    }

    /// Refuse what is open, remove the socket and the token, release the lock.
    /// No restart starts after this.
    func stop() {
        stopLock.lock()
        stopped = true
        stopLock.unlock()
        server?.stop()
        server = nil
        releaseLock()
    }

    /// Tests: wait for queued restart decisions.
    func drainRestarts() { restartQueue.sync {} }

    /// Tests with a fake clock: run the server's timers now.
    func tick() { server?.tick() }

    // MARK: Private

    private func fail(_ code: String) -> OperatorHostState {
        releaseLock()
        return settle(.off(.failed(code: code)))
    }

    private func releaseLock() {
        if lockFd >= 0 { close(lockFd) }
        lockFd = -1
    }

    private func settle(_ next: OperatorHostState) -> OperatorHostState {
        deliver { [weak self] in
            guard let self = self else { return }
            self.state = next
            self.onState?(next)
        }
        return next
    }

    /// On the server's queue.
    private func handle(_ notice: OperatorServerNotice) {
        switch notice {
        case .present(let request):
            deliver { [weak self] in self?.sink?.present(request) }
        case .dismiss(let id, let cause):
            deliver { [weak self] in self?.sink?.dismiss(id: id, cause: cause) }
        case .desktopOpenNotice(let notice):
            deliver { [weak self] in self?.onDesktopOpenNotice?(notice) }
        case .event(let event):
            if case .desktopListsRejected(let code) = event {
                log("operator channel: daemon rejected desktop-lists (\(code))")
            }
            deliver { [weak self] in
                guard let self = self else { return }
                let next = operatorHostState(after: event, from: self.state)
                if next != self.state {
                    self.state = next
                    self.onState?(next)
                }
                if event == .ready {
                    self.onReady?()
                }
            }
            scheduleRestart(.event(event))
        case .peerRefused(let why):
            log("operator channel: a connection was refused (\(why.rawValue))")
        case .secondConnectionRefused:
            log("operator channel: a second connection was refused")
        }
    }

    private func log(_ line: String) {
        deliver { [weak self] in self?.onLog?(line) }
    }

    private func scheduleRestart(_ trigger: OperatorRestartTrigger) {
        restartQueue.async { [weak self] in
            guard let self = self else { return }
            var probe = false
            switch trigger {
            case .appStarted: probe = true
            case .event(let e): probe = operatorEventCallsForRestart(e)
            }
            if probe && self.isStopped { return }
            let running = probe ? self.daemon.isRunning() : false
            let (decision, next) = operatorRestartDecision(
                trigger, daemonRunning: running, book: self.book, nowMs: self.clock.nowMs())
            self.book = next
            guard decision == .restart, !self.isStopped else {
                if case .skip(let reason) = decision, probe {
                    self.log("operator channel: no daemon restart (\(reason))")
                }
                return
            }
            // Closes every open session: the daemon holds a token this app did
            // not write, so its channel cannot connect until it restarts.
            let line = self.daemon.restart()
            self.log("operator channel: the daemon restarted to read the new token (\(line))")
        }
    }

    private var isStopped: Bool {
        stopLock.lock()
        defer { stopLock.unlock() }
        return stopped
    }
}
