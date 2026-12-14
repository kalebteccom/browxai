// The app's side of the operator channel as a pure state machine: one
// connection at a time, the handshake, and the prompts browxai sends, shown one
// at a time in arrival order. Time comes in with every input as milliseconds of
// a monotonic clock, so a test drives timeouts without waiting. The IO layer
// (status-operator-io.swift) feeds bytes in and carries the effects out.
//
// Failure is closed. Every request ends in an answer: the person's, or the
// request's refusal (`deny`, or `abort` for `await_human`) when the app cannot
// show it, the queue is full, or the prompt outlives its time. A request
// browxai gives up on (its `resolved` frame, or the connection dropping) is
// dismissed from the screen.

import Foundation

/// How long a connection may take from accept to `ready`, the same 5 seconds
/// browxai allows.
let operatorHandshakeTimeoutMs: UInt64 = 5_000
/// The longest any prompt stays up, whatever its frame asks. browxai's own
/// longest wait, an `await_human` at its 1 hour cap, fits.
let operatorPromptHardMaxMs: UInt64 = 60 * 60 * 1_000
/// How long after a prompt's own deadline the app waits before it refuses on
/// its own. browxai's `resolved` timeout frame normally arrives inside this
/// grace and dismisses the alert, so browxai reports that nobody answered in
/// time; the app's refusal at the end of the grace only covers a frame that
/// never comes.
let operatorPromptDeadlineGraceMs: UInt64 = 3_000

/// Which requests the app can put on screen. Anything else is refused at once.
/// The app shows `.everyKind`; a narrower set models a kind the app cannot
/// show, in the self-check.
struct OperatorPromptSupport: Equatable {
    let kinds: Set<OperatorPromptKind>
    /// Approval scopes the app shows. Nil shows every scope.
    let approvalScopes: Set<String>?
    /// An approval must name a macOS app by a well-formed bundle id, since the
    /// prompt is titled with that app.
    var requiresBundleApp = false

    static let everyKind = OperatorPromptSupport(kinds: Set(OperatorPromptKind.allCases), approvalScopes: nil)
    /// Only the person-only desktop app hold, on a named macOS app.
    static let desktopAppOpens = OperatorPromptSupport(
        kinds: [.approval], approvalScopes: ["native_desktop_app"], requiresBundleApp: true)

    func shows(_ request: OperatorRequest) -> Bool {
        guard kinds.contains(request.kind) else { return false }
        if request.kind == .approval && requiresBundleApp && !isValidBundleId(request.app) { return false }
        if request.kind == .approval, let scopes = approvalScopes { return scopes.contains(request.scope) }
        return true
    }
}

/// Why a prompt left the screen without the person answering it.
enum OperatorAbandonCause: String, Equatable {
    /// browxai cancelled it (`resolved` with `aborted`).
    case cancelled
    /// browxai's own timer ran out (`resolved` with `timeout`).
    case daemonTimeout = "daemon-timeout"
    /// browxai saw a sign-in finish and ended an `acknowledge` wait
    /// (`resolved` with `detected`). Any other kind reads it as `cancelled`.
    case detected
    /// The connection dropped.
    case disconnected
    /// The app's timer ran out, and the app sent the refusal.
    case serverTimeout = "server-timeout"
    /// The app is stopping, and sent the refusal.
    case shutdown
}

/// The cause for a `resolved` frame that withdraws a prompt on screen.
/// `timeout` is browxai's timer. `detected` counts only on an `acknowledge`,
/// the one kind browxai may end by detection, so a `detected` on any other
/// kind reads as `cancelled`. Any other outcome, known or not, is `cancelled`.
func operatorAbandonCause(outcome: String?, kind: OperatorPromptKind) -> OperatorAbandonCause {
    switch outcome {
    case "timeout": return .daemonTimeout
    case "detected" where kind == .acknowledge: return .detected
    default: return .cancelled
    }
}

/// Why a connection ended before or after `ready`. Stable codes for the log.
enum OperatorCloseReason: String, Equatable {
    case peerRefused = "peer-refused"
    case handshakeTimeout = "handshake-timeout"
    case handshakeOutOfOrder = "handshake-out-of-order"
    case wrongVersion = "wrong-version"
    case badHello = "bad-hello"
    case pidMismatch = "pid-mismatch"
    case authFailed = "auth-failed"
    case oversizedFrame = "oversized-frame"
    case shutdown
}

enum OperatorServerEvent: Equatable {
    case connected
    case ready
    case closed(OperatorCloseReason)
    /// The peer left after the app's `welcome` and before `auth`. browxai does
    /// that when the app's proof does not match its token: a node process
    /// started with an older token. The launcher restarts it.
    case peerLeftAfterWelcome
    case peerLeft
    /// A request the app refused without showing it.
    case refused(id: String, code: String)
    /// The daemon rejected a `desktop-lists` frame with a stable error code
    /// (`self-app`, `built-in-ban`, `invalid-desktop-lists`). Never carries a bundle ID.
    case desktopListsRejected(code: String)
}

enum OperatorServerEffect: Equatable {
    /// One whole line for the socket.
    case send(Data)
    /// Drop the connection after anything already queued is sent.
    case close
    /// Put this request on screen. Only one is up at a time.
    case present(OperatorRequest)
    /// Take this request off the screen.
    case dismiss(id: String, cause: OperatorAbandonCause)
    /// A validated saved-allow desktop open notice from the daemon (RFC 0025 P6).
    case desktopOpenNotice(OperatorDesktopOpenNotice)
    case event(OperatorServerEvent)
}

private struct Queued {
    let request: OperatorRequest
    let deadline: UInt64
}

private enum Link {
    case none
    case awaitingHello(deadline: UInt64, peerPid: Int32?, nonce: String)
    case awaitingAuth(deadline: UInt64, helloNonce: String, nonce: String)
    case ready
}

/// The pure machine. Not thread-safe: the IO layer calls it from one queue.
struct OperatorServerMachine {
    let token: String
    let support: OperatorPromptSupport
    let hardMaxMs: UInt64
    /// Feature flags advertised in the `ready` frame (RFC 0025 P3/P5).
    let features: [String]

    private var link: Link = .none
    private var buffer = OperatorLineBuffer()
    private var active: Queued?
    private var queue: [Queued] = []
    /// Ids answered with something other than a refusal, for the one retry an
    /// `error` frame may ask for. Bounded.
    private var answered: [String: OperatorDecision] = [:]
    private var answeredOrder: [String] = []
    private static let answeredMemory = 64
    private static let desktopListsErrorCodes: Set<String> = [
        "self-app", "built-in-ban", "invalid-desktop-lists",
    ]
    /// True when the daemon rejected a `desktop-lists` update or a send was
    /// attempted while disconnected; cleared once a valid `desktop-lists` frame
    /// is sent on a ready connection.
    private(set) var desktopListsOutOfSync = false

    init(
        token: String,
        support: OperatorPromptSupport,
        hardMaxMs: UInt64 = operatorPromptHardMaxMs,
        features: [String] = [operatorDesktopPromptV2Feature]
    ) {
        self.token = token
        self.support = support
        self.hardMaxMs = hardMaxMs
        self.features = features
    }

    var hasConnection: Bool {
        if case .none = link { return false }
        return true
    }

    var isReady: Bool {
        if case .ready = link { return true }
        return false
    }

    var activeId: String? { active?.request.id }
    var queuedIds: [String] { queue.map(\.request.id) }

    /// The earliest moment `tick` has work to do, or nil.
    var nextDeadline: UInt64? {
        var times = queue.map(\.deadline)
        if let a = active { times.append(a.deadline) }
        switch link {
        case .awaitingHello(let d, _, _), .awaitingAuth(let d, _, _): times.append(d)
        default: break
        }
        return times.min()
    }

    // MARK: Connection

    /// A peer that passed the peer checks. `nonce` is the app's fresh nonce for
    /// this handshake; `peerPid` is the kernel's word on who dialed.
    mutating func connect(now: UInt64, peerPid: Int32?, nonce: String) -> [OperatorServerEffect] {
        guard !hasConnection else { return [.close] }
        link = .awaitingHello(deadline: now + operatorHandshakeTimeoutMs, peerPid: peerPid, nonce: nonce)
        buffer = OperatorLineBuffer()
        return [.event(.connected)]
    }

    /// The peer closed its end, or the socket failed.
    mutating func disconnected(now: UInt64) -> [OperatorServerEffect] {
        guard hasConnection else { return [] }
        var out: [OperatorServerEffect] = []
        if case .awaitingAuth = link { out.append(.event(.peerLeftAfterWelcome)) } else { out.append(.event(.peerLeft)) }
        out += dropConnection(cause: .disconnected)
        return out
    }

    /// The app is stopping: every request still open gets its refusal, then the
    /// connection closes.
    mutating func shutdown(now: UInt64) -> [OperatorServerEffect] {
        guard hasConnection else { return [] }
        var out: [OperatorServerEffect] = []
        if let a = active {
            out += refusal(a.request)
            out.append(.dismiss(id: a.request.id, cause: .shutdown))
        }
        for q in queue { out += refusal(q.request) }
        active = nil
        queue = []
        out.append(.event(.closed(.shutdown)))
        out.append(.close)
        link = .none
        return out
    }

    private mutating func dropConnection(cause: OperatorAbandonCause) -> [OperatorServerEffect] {
        var out: [OperatorServerEffect] = []
        if let a = active { out.append(.dismiss(id: a.request.id, cause: cause)) }
        active = nil
        queue = []
        answered = [:]
        answeredOrder = []
        link = .none
        buffer = OperatorLineBuffer()
        return out
    }

    private mutating func close(_ reason: OperatorCloseReason) -> [OperatorServerEffect] {
        var out = dropConnection(cause: .disconnected)
        out.append(.event(.closed(reason)))
        out.append(.close)
        return out
    }

    // MARK: Bytes

    mutating func received(_ chunk: Data, now: UInt64) -> [OperatorServerEffect] {
        guard hasConnection else { return [] }
        var out = tick(now: now)
        guard hasConnection else { return out }
        switch buffer.append(chunk) {
        case .overflow:
            return out + close(.oversizedFrame)
        case .lines(let lines):
            for line in lines {
                out += handleLine(line, now: now)
                if !hasConnection { break }
            }
        }
        return out
    }

    private mutating func handleLine(_ line: Data, now: UInt64) -> [OperatorServerEffect] {
        let decoded = decodeOperatorFrame(line)
        switch link {
        case .none:
            return []
        case .awaitingHello(let deadline, let peerPid, let nonce):
            guard case .frame(let type) = decoded else { return close(decoded == .wrongVersion ? .wrongVersion : .handshakeOutOfOrder) }
            guard type == "hello", let f = operatorFrameObject(line) else { return close(.handshakeOutOfOrder) }
            guard operatorNonceIsValid(f["nonce"]), let hello = f["nonce"] as? String else { return close(.badHello) }
            if let claimed = f["pid"] {
                guard let pid = operatorInteger(claimed) else { return close(.badHello) }
                if let peerPid = peerPid, pid != Int(peerPid) { return close(.pidMismatch) }
            }
            let proof = operatorHandshakeProof(token: token, role: .daemon, helloNonce: hello, daemonNonce: nonce)
            guard let welcome = encodeOperatorFrame(["type": "welcome", "nonce": nonce, "proof": proof]) else {
                return close(.badHello)
            }
            link = .awaitingAuth(deadline: deadline, helloNonce: hello, nonce: nonce)
            return [.send(welcome)]
        case .awaitingAuth(_, let helloNonce, let nonce):
            guard case .frame(let type) = decoded else { return close(decoded == .wrongVersion ? .wrongVersion : .handshakeOutOfOrder) }
            guard type == "auth", let f = operatorFrameObject(line) else { return close(.handshakeOutOfOrder) }
            let expected = operatorHandshakeProof(token: token, role: .browxai, helloNonce: helloNonce, daemonNonce: nonce)
            guard operatorProofMatches(expectedHex: expected, presented: f["proof"]) else { return close(.authFailed) }
            link = .ready
            var readyFields: [String: Any] = ["type": "ready"]
            if !features.isEmpty { readyFields["features"] = features }
            guard let ready = encodeOperatorFrame(readyFields) else { return close(.authFailed) }
            return [.send(ready), .event(.ready)]
        case .ready:
            // After `ready`, a malformed or other-version line is ignored, as
            // browxai ignores one from the app.
            guard case .frame(let type) = decoded, let f = operatorFrameObject(line) else { return [] }
            switch type {
            case "request": return handleRequest(f, now: now)
            case "resolved": return handleResolved(f)
            case "error": return handleError(f)
            case "desktop-open-notice":
                guard let notice = parseOperatorDesktopOpenNotice(f) else { return [] }
                return [.desktopOpenNotice(notice)]
            // `view.started`, `view.stopped`, `frame` and the rest: the app never
            // sends `view.start`, so nothing of the live view is waiting here.
            default: return []
            }
        }
    }

    // MARK: Requests

    private func isOpen(_ id: String) -> Bool {
        active?.request.id == id || queue.contains { $0.request.id == id }
    }

    private func hasRoom(_ request: OperatorRequest) -> Bool {
        let open = (active.map { [$0] } ?? []) + queue
        let cls = request.promptClass
        let inClass = open.filter { $0.request.promptClass == cls }
        let inSession = inClass.filter { $0.request.session == request.session }
        return open.count < operatorMaxPending && inClass.count < operatorClassLimit(cls)
            && inSession.count < operatorSessionLimit(cls)
    }

    private mutating func handleRequest(_ f: [String: Any], now: UInt64) -> [OperatorServerEffect] {
        switch parseOperatorRequest(f) {
        case .ignore:
            return []
        case .refuse(let id, let decision, let code):
            if isOpen(id) { return [] }
            return refusalFrame(id: id, decision) + [.event(.refused(id: id, code: code))]
        case .request(let request):
            // browxai sends a request again only after a redial, which starts a
            // new connection. A repeat on this one changes nothing.
            if isOpen(request.id) { return [] }
            guard support.shows(request) else {
                return refusal(request) + [.event(.refused(id: request.id, code: "unsupported-kind"))]
            }
            guard hasRoom(request) else {
                return refusal(request) + [.event(.refused(id: request.id, code: "queue-full"))]
            }
            let deadline = now + min(request.daemonTimeoutMs, hardMaxMs) + operatorPromptDeadlineGraceMs
            queue.append(Queued(request: request, deadline: deadline))
            return promote()
        }
    }

    private mutating func promote() -> [OperatorServerEffect] {
        guard active == nil, !queue.isEmpty else { return [] }
        let next = queue.removeFirst()
        active = next
        return [.present(next.request)]
    }

    private func refusalFrame(id: String, _ decision: OperatorDecision) -> [OperatorServerEffect] {
        guard let line = encodeOperatorFrame(operatorAnswerFields(id: id, OperatorUIAnswer(decision: decision))) else { return [] }
        return [.send(line)]
    }

    private func refusal(_ request: OperatorRequest) -> [OperatorServerEffect] {
        refusalFrame(id: request.id, request.refusal)
    }

    private mutating func handleResolved(_ f: [String: Any]) -> [OperatorServerEffect] {
        guard let id = f["id"] as? String else { return [] }
        if answered.removeValue(forKey: id) != nil {
            answeredOrder.removeAll { $0 == id }
            return []
        }
        if let current = active, current.request.id == id {
            let cause = operatorAbandonCause(outcome: f["outcome"] as? String, kind: current.request.kind)
            active = nil
            return [.dismiss(id: id, cause: cause)] + promote()
        }
        queue.removeAll { $0.request.id == id }
        return []
    }

    /// browxai rejected an answer or `desktop-lists` frame the app sent.
    /// For an answer, the request is still open there, so it gets its refusal
    /// once. For `desktop-lists`, mark the live sets out of sync and emit a
    /// value-free event so the next verified change or reconnect resends.
    private mutating func handleError(_ f: [String: Any]) -> [OperatorServerEffect] {
        guard let code = f["code"] as? String else { return [] }
        if Self.desktopListsErrorCodes.contains(code) {
            desktopListsOutOfSync = true
            return [.event(.desktopListsRejected(code: code))]
        }
        guard let id = f["id"] as? String,
            code == "invalid-answer" || code == "grant-not-allowed",
            let sent = answered.removeValue(forKey: id)
        else { return [] }
        answeredOrder.removeAll { $0 == id }
        let decision: OperatorDecision = (sent == .approve || sent == .deny) ? .deny : .abort
        return refusalFrame(id: id, decision)
    }

    private mutating func remember(_ id: String, _ decision: OperatorDecision) {
        answered[id] = decision
        answeredOrder.append(id)
        while answeredOrder.count > Self.answeredMemory {
            answered.removeValue(forKey: answeredOrder.removeFirst())
        }
    }

    // MARK: The person and the clock

    /// The person answered the prompt on screen. An answer for anything else
    /// (a prompt already dismissed) is dropped.
    mutating func answer(id: String, _ answer: OperatorUIAnswer, now: UInt64) -> [OperatorServerEffect] {
        var out = tick(now: now)
        guard isReady, let a = active, a.request.id == id else { return out }
        let outgoing = operatorOutgoingAnswer(a.request, answer)
        active = nil
        if let line = encodeOperatorFrame(outgoing.fields) {
            out.append(.send(line))
            if outgoing.decision != a.request.refusal { remember(id, outgoing.decision) }
        } else {
            out += refusal(a.request)
        }
        return out + promote()
    }

    /// Push verified file-derived desktop allow and permaban lists to the
    /// connected daemon (`desktop-lists`, RFC 0025 section 3.5). Returns
    /// `sent: false` when the channel is not ready or the lists fail validation.
    mutating func sendDesktopLists(_ lists: OperatorDesktopLists) -> (sent: Bool, effects: [OperatorServerEffect]) {
        guard isReady,
            let fields = operatorDesktopListsFields(lists),
            let line = encodeOperatorFrame(fields)
        else {
            desktopListsOutOfSync = true
            return (false, [])
        }
        desktopListsOutOfSync = false
        return (true, [.send(line)])
    }

    /// Run the timers: the handshake deadline and every prompt's own, each
    /// prompt's with `operatorPromptDeadlineGraceMs` added.
    mutating func tick(now: UInt64) -> [OperatorServerEffect] {
        switch link {
        case .awaitingHello(let d, _, _), .awaitingAuth(let d, _, _):
            return now >= d ? close(.handshakeTimeout) : []
        case .none:
            return []
        case .ready:
            break
        }
        var out: [OperatorServerEffect] = []
        let expired = queue.filter { now >= $0.deadline }
        queue.removeAll { now >= $0.deadline }
        for q in expired { out += refusal(q.request) }
        while let a = active, now >= a.deadline {
            out += refusal(a.request)
            out.append(.dismiss(id: a.request.id, cause: .serverTimeout))
            active = nil
            out += promote()
        }
        return out
    }
}
