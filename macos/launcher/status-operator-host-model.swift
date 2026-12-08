// Pure model for the menu-bar app hosting the operator channel: what state the
// channel is in for the status item, and when the daemon is restarted so it
// picks up this app's token. status-operator-host.swift does the IO.
//
// A restart closes every session the daemon has open. It happens only when the
// daemon holds a token this app did not write: at app start with a daemon
// already running (`operatorStartPlan`), and when the connected daemon fails
// the handshake (`operatorEventCallsForRestart`). A failing daemon cannot make
// the app restart it in a loop: at most one restart per
// `operatorRestartMinIntervalMs`, and at most `operatorRestartsWithoutReady`
// in a row with no `ready` in between.

import Foundation

/// Why the app does not host the channel at all.
enum OperatorHostOff: Equatable {
    /// An ad hoc or unsigned app refuses every peer, so it hosts nothing.
    case unsigned
    /// Another copy of the app holds the channel's lock. This copy touches
    /// neither its socket nor its token.
    case anotherInstance
    /// The directory, the token file or the socket could not be made. `code`
    /// is an `OperatorIOError` code.
    case failed(code: String)
}

enum OperatorHostState: Equatable {
    case off(OperatorHostOff)
    /// Listening, and no daemon has finished the handshake.
    case waiting
    /// A daemon finished the handshake: the app answers every prompt it sends.
    case ready
}

/// The state after one server event.
func operatorHostState(after event: OperatorServerEvent, from state: OperatorHostState) -> OperatorHostState {
    if case .off = state { return state }
    switch event {
    case .ready: return .ready
    case .closed, .peerLeft, .peerLeftAfterWelcome: return .waiting
    case .connected, .refused, .desktopListsRejected: return state
    }
}

/// The status item row. Kept to one short line.
func approvalsRowTitle(_ state: OperatorHostState) -> String {
    switch state {
    case .ready: return "Approvals: Ready"
    case .waiting: return "Approvals: Not connected"
    case .off(.unsigned): return "Approvals: Not connected (unsigned build)"
    case .off(.anotherInstance): return "Approvals: Not connected (another copy is running)"
    case .off(.failed): return "Approvals: Not connected (channel could not start)"
    }
}

// MARK: - Restart on rotation

let operatorRestartMinIntervalMs: UInt64 = 30_000
let operatorRestartsWithoutReady = 3

enum OperatorRestartTrigger: Equatable {
    /// The app just started its channel with a fresh token.
    case appStarted
    case event(OperatorServerEvent)
}

/// What the app remembers between restarts.
struct OperatorRestartBook: Equatable {
    var lastRestartMs: UInt64?
    var restartsSinceReady = 0
}

enum OperatorRestartDecision: Equatable {
    case restart
    /// A stable reason for the log.
    case skip(String)
}

/// Whether to restart the daemon now, and the book after the decision.
func operatorRestartDecision(
    _ trigger: OperatorRestartTrigger, daemonRunning: Bool, book: OperatorRestartBook, nowMs: UInt64
) -> (OperatorRestartDecision, OperatorRestartBook) {
    var next = book
    switch trigger {
    case .appStarted:
        guard operatorStartPlan(daemonRunning: daemonRunning).contains(.restartDaemon) else { return (.skip("no-daemon"), next) }
    case .event(let event):
        if event == .ready {
            next.restartsSinceReady = 0
            return (.skip("ready"), next)
        }
        guard operatorEventCallsForRestart(event) else { return (.skip("not-a-token-mismatch"), next) }
        guard daemonRunning else { return (.skip("no-daemon"), next) }
    }
    if let last = book.lastRestartMs, nowMs < last + operatorRestartMinIntervalMs { return (.skip("restarted-recently"), next) }
    guard book.restartsSinceReady < operatorRestartsWithoutReady else { return (.skip("too-many-restarts"), next) }
    next.lastRestartMs = nowMs
    next.restartsSinceReady += 1
    return (.restart, next)
}
