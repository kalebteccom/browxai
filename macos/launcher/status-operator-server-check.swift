// Local self-check for the operator channel's state machine
// (status-operator-server-model.swift), part of status-model-check.swift. Not
// compiled into Browxai.app and not run in CI. Time is the number each input
// carries, so every timeout here runs without waiting.

import Darwin
import Foundation

extension StatusModelCheck {
    static let opToken = "00112233445566778899aabbccddeeff"
    static let opHello = "1111111111111111aaaaaaaaaaaaaaaa"
    static let opNonce = "2222222222222222bbbbbbbbbbbbbbbb"

    static func opLine(_ fields: [String: Any]) -> Data {
        var object = fields
        if object["v"] == nil { object["v"] = 1 }
        var data = (try? JSONSerialization.data(withJSONObject: object, options: [])) ?? Data()
        data.append(0x0A)
        return data
    }

    /// The frames the machine sent, decoded.
    static func opSent(_ effects: [OperatorServerEffect]) -> [[String: Any]] {
        effects.compactMap {
            if case .send(let line) = $0 { return operatorFrameObject(line.dropLast()) }
            return nil
        }
    }

    static func opAnswers(_ effects: [OperatorServerEffect]) -> [String] {
        opSent(effects).filter { $0["type"] as? String == "answer" }.map { "\($0["id"] ?? "")=\($0["decision"] ?? "")" }
    }

    static func opPresented(_ effects: [OperatorServerEffect]) -> [String] {
        effects.compactMap {
            if case .present(let r) = $0 { return r.id }
            return nil
        }
    }

    static func opDismissed(_ effects: [OperatorServerEffect]) -> [String] {
        effects.compactMap {
            if case .dismiss(let id, let cause) = $0 { return "\(id):\(cause.rawValue)" }
            return nil
        }
    }

    static func opClosed(_ effects: [OperatorServerEffect]) -> OperatorCloseReason? {
        for e in effects { if case .event(.closed(let r)) = e { return r } }
        return nil
    }

    /// A machine past the handshake.
    static func opReadyMachine(support: OperatorPromptSupport = .everyKind, now: UInt64 = 0) -> OperatorServerMachine {
        var m = OperatorServerMachine(token: opToken, support: support)
        _ = m.connect(now: now, peerPid: 77, nonce: opNonce)
        _ = m.received(opLine(["type": "hello", "nonce": opHello, "pid": 77]), now: now)
        let proof = operatorHandshakeProof(token: opToken, role: .browxai, helloNonce: opHello, daemonNonce: opNonce)
        _ = m.received(opLine(["type": "auth", "proof": proof]), now: now)
        return m
    }

    static func opRequestFields(
        _ kind: OperatorPromptKind, id: String, session: String = "default", scope: String = "navigate_off_allowlist",
        grant: Bool = false, timeoutMs: Int = 300_000
    ) -> [String: Any] {
        var f: [String: Any] = ["type": "request", "id": id, "session": session, "createdAt": 1_000, "expiresAt": 1_000 + timeoutMs]
        if kind == .approval {
            f["kind"] = "approval"
            f["scope"] = scope
            f["tool"] = "navigate"
            f["summary"] = "go"
            f["untrusted"] = ["summary", "session"]
            f["answers"] = ["approve", "deny"]
            if grant { f["grantScopes"] = ["session", "workspace"] }
            // browxai always names the app on a desktop app open.
            if scope == "native_desktop_app" { f["app"] = "com.apple.Terminal" }
        } else {
            f["kind"] = "human"
            f["humanKind"] = kind.rawValue
            f["prompt"] = "p"
            if kind == .choose { f["choices"] = ["a", "b"] }
            f["untrusted"] = ["prompt", "session"]
            f["answers"] = ["done", "abort"]
        }
        return f
    }

    static func checkOperatorServerMachine() {
        checkOperatorSupportGolden()
        checkOperatorMachineHandshake()
        checkOperatorMachinePrompts()
        checkOperatorMachineTimeouts()
        checkOperatorMachineLimits()
        checkOperatorMachineMisc()
        checkOperatorResolvedGolden()
    }

    /// Each `resolved` outcome browxai sends for the prompt on screen takes it
    /// down with its cause and notice (resolved.json).
    static func checkOperatorResolvedGolden() {
        let cases = operatorGoldenCases("resolved.json")
        check(cases.contains { $0["outcome"] as? String == "detected" && $0["cause"] as? String == "detected" }, "resolved: a detected case is present")
        for c in cases {
            let name = c["name"] as? String ?? "?"
            guard let kind = OperatorPromptKind(rawValue: c["kind"] as? String ?? ""),
                let cause = OperatorAbandonCause(rawValue: c["cause"] as? String ?? ""),
                let key = c["noticeKey"] as? String
            else {
                check(false, "resolved: \(name) reads")
                continue
            }
            var m = opReadyMachine()
            check(opPresented(m.received(opLine(opRequestFields(kind, id: "r")), now: 1)) == ["r"], "resolved: \(name) is shown")
            _ = m.received(opLine(opRequestFields(.confirm, id: "next")), now: 1)
            var frame: [String: Any] = ["type": "resolved", "id": "r", "by": "browxai"]
            if let outcome = c["outcome"] as? String { frame["outcome"] = outcome }
            let out = m.received(opLine(frame), now: 2)
            check(opDismissed(out) == ["r:\(cause.rawValue)"], "resolved: \(name) dismisses as \(cause.rawValue)")
            check(opPresented(out) == ["next"], "resolved: \(name) shows the next prompt")
            check(opSent(out).isEmpty, "resolved: \(name) sends nothing back")
            let strings = AppStrings.englishFallback
            check(strings.text(key) != key, "resolved: \(name) notice key \(key) is in the catalog")
            check(promptAbandonNotice(kind, cause, strings: strings) == strings.text(key), "resolved: \(name) notice is \(key)")
        }
    }

    /// Which golden requests each support set shows.
    static func checkOperatorSupportGolden() {
        for c in operatorGoldenCases("requests.json") {
            let name = c["name"] as? String ?? "?"
            guard let frame = c["frame"] as? [String: Any], let app = c["app"] as? [String: Any],
                case .request(let r) = parseOperatorRequest(frame)
            else {
                check(false, "support: \(name) parses")
                continue
            }
            check(OperatorPromptSupport.desktopAppOpens.shows(r) == app["shownWhenOnlyDesktopAppOpens"] as? Bool, "support: \(name) with desktop app opens only")
            check(OperatorPromptSupport.everyKind.shows(r), "support: \(name) with every kind")
        }
    }

    static func checkOperatorMachineHandshake() {
        var m = OperatorServerMachine(token: opToken, support: .everyKind)
        check(m.connect(now: 0, peerPid: 77, nonce: opNonce) == [.event(.connected)], "machine: connect")
        check(m.connect(now: 0, peerPid: 78, nonce: opNonce) == [.close], "machine: a second connect is closed")
        let welcome = m.received(opLine(["type": "hello", "nonce": opHello, "browxai": "0.30.0", "pid": 77]), now: 10)
        let w = opSent(welcome).first ?? [:]
        check(w["type"] as? String == "welcome" && w["nonce"] as? String == opNonce, "machine: welcome carries the app nonce")
        check(
            w["proof"] as? String == operatorHandshakeProof(token: opToken, role: .daemon, helloNonce: opHello, daemonNonce: opNonce),
            "machine: welcome carries the daemon proof")
        check(!m.isReady, "machine: not ready before auth")
        let proof = operatorHandshakeProof(token: opToken, role: .browxai, helloNonce: opHello, daemonNonce: opNonce)
        let ready = m.received(opLine(["type": "auth", "proof": proof]), now: 20)
        let readyFrame = opSent(ready).first
        let readyFeatures = readyFrame?["features"] as? [String] ?? []
        check(
            readyFrame?["type"] as? String == "ready" && readyFeatures.contains(operatorDesktopPromptV2Feature)
                && ready.contains(.event(.ready)) && m.isReady,
            "machine: ready advertises desktop-prompt-v2 after a good proof")

        func closesWith(_ lines: [Data], _ reason: OperatorCloseReason, _ name: String, pid: Int32? = 77) {
            var x = OperatorServerMachine(token: opToken, support: .everyKind)
            _ = x.connect(now: 0, peerPid: pid, nonce: opNonce)
            var all: [OperatorServerEffect] = []
            for l in lines { all += x.received(l, now: 1) }
            check(opClosed(all) == reason && all.last == .close && !x.hasConnection, "machine: \(name)")
            check(!opSent(all).contains { $0["type"] as? String == "ready" }, "machine: \(name) never says ready")
        }
        let hello = opLine(["type": "hello", "nonce": opHello, "pid": 77])
        let wrongToken = operatorHandshakeProof(token: "ffeeddccbbaa99887766554433221100", role: .browxai, helloNonce: opHello, daemonNonce: opNonce)
        closesWith([hello, opLine(["type": "auth", "proof": wrongToken])], .authFailed, "a proof from another token")
        let daemonRole = operatorHandshakeProof(token: opToken, role: .daemon, helloNonce: opHello, daemonNonce: opNonce)
        closesWith([hello, opLine(["type": "auth", "proof": daemonRole])], .authFailed, "the daemon's own proof replayed")
        closesWith([hello, opLine(["type": "auth"])], .authFailed, "an auth with no proof")
        closesWith([opLine(["v": 2, "type": "hello", "nonce": opHello])], .wrongVersion, "a hello of version 2")
        closesWith([hello, opLine(["v": 2, "type": "auth", "proof": wrongToken])], .wrongVersion, "an auth of version 2")
        closesWith([opLine(["type": "request", "id": "x"])], .handshakeOutOfOrder, "a request before hello")
        closesWith([hello, hello], .handshakeOutOfOrder, "a second hello")
        closesWith([Data("{not json\n".utf8)], .handshakeOutOfOrder, "garbage before hello")
        closesWith([opLine(["type": "hello", "nonce": "short"])], .badHello, "a hello with a short nonce")
        closesWith([opLine(["type": "hello", "nonce": opHello, "pid": "77"])], .badHello, "a hello with a text pid")
        closesWith([opLine(["type": "hello", "nonce": opHello, "pid": 78])], .pidMismatch, "a hello whose pid is not the peer's")
        closesWith([Data(repeating: 0x20, count: operatorMaxFrameBytes + 1)], .oversizedFrame, "an oversized frame in the handshake")

        var noPid = OperatorServerMachine(token: opToken, support: .everyKind)
        _ = noPid.connect(now: 0, peerPid: nil, nonce: opNonce)
        check(!opSent(noPid.received(opLine(["type": "hello", "nonce": opHello, "pid": 5]), now: 1)).isEmpty, "machine: a hello pid is only compared when the kernel gave one")

        var slow = OperatorServerMachine(token: opToken, support: .everyKind)
        _ = slow.connect(now: 1_000, peerPid: 77, nonce: opNonce)
        check(slow.nextDeadline == 1_000 + operatorHandshakeTimeoutMs, "machine: the handshake deadline")
        check(slow.tick(now: 1_000 + operatorHandshakeTimeoutMs - 1).isEmpty, "machine: before the handshake deadline")
        check(opClosed(slow.tick(now: 1_000 + operatorHandshakeTimeoutMs)) == .handshakeTimeout, "machine: the handshake times out")

        var stale = OperatorServerMachine(token: opToken, support: .everyKind)
        _ = stale.connect(now: 0, peerPid: 77, nonce: opNonce)
        _ = stale.received(hello, now: 1)
        check(stale.disconnected(now: 2) == [.event(.peerLeftAfterWelcome)], "machine: a peer leaving after welcome")
        var early = OperatorServerMachine(token: opToken, support: .everyKind)
        _ = early.connect(now: 0, peerPid: 77, nonce: opNonce)
        check(early.disconnected(now: 2) == [.event(.peerLeft)], "machine: a peer leaving before hello")
        check(early.disconnected(now: 3).isEmpty, "machine: a second disconnect does nothing")
    }

    static func checkOperatorMachinePrompts() {
        // Approve, deny and the human answers, one per kind.
        let cases: [(OperatorPromptKind, OperatorUIAnswer, String)] = [
            (.approval, OperatorUIAnswer(decision: .approve), "approve"),
            (.approval, OperatorUIAnswer(decision: .deny), "deny"),
            (.acknowledge, OperatorUIAnswer(decision: .done), "done"),
            (.acknowledge, OperatorUIAnswer(decision: .abort), "abort"),
            (.confirm, OperatorUIAnswer(decision: .done, value: .bool(false)), "done"),
            (.confirm, OperatorUIAnswer(decision: .abort), "abort"),
            (.choose, OperatorUIAnswer(decision: .done, value: .index(1)), "done"),
            (.choose, OperatorUIAnswer(decision: .abort), "abort"),
            (.input, OperatorUIAnswer(decision: .done, value: .text("123")), "done"),
            (.input, OperatorUIAnswer(decision: .abort), "abort"),
        ]
        for (kind, answer, expected) in cases {
            var m = opReadyMachine()
            let shown = m.received(opLine(opRequestFields(kind, id: "r1")), now: 5)
            check(opPresented(shown) == ["r1"], "machine: \(kind.rawValue) is presented")
            let out = m.answer(id: "r1", answer, now: 6)
            check(opAnswers(out) == ["r1=\(expected)"], "machine: \(kind.rawValue) \(expected) is sent")
            check(m.activeId == nil, "machine: \(kind.rawValue) leaves the screen after \(expected)")
            check(m.answer(id: "r1", answer, now: 7).isEmpty, "machine: \(kind.rawValue) a second answer is dropped")
        }

        // Serialized in arrival order.
        var m = opReadyMachine()
        check(opPresented(m.received(opLine(opRequestFields(.approval, id: "a", grant: true)), now: 1)) == ["a"], "queue: the first is shown")
        check(opPresented(m.received(opLine(opRequestFields(.confirm, id: "b")), now: 2)).isEmpty, "queue: the second waits")
        check(opPresented(m.received(opLine(opRequestFields(.input, id: "c")), now: 3)).isEmpty, "queue: the third waits")
        check(m.activeId == "a" && m.queuedIds == ["b", "c"], "queue: arrival order")
        check(m.answer(id: "b", OperatorUIAnswer(decision: .done, value: .bool(true)), now: 4).isEmpty, "queue: a queued prompt cannot be answered")
        let next = m.answer(id: "a", OperatorUIAnswer(decision: .approve, grant: OperatorGrant(scope: "workspace", ttlSeconds: 60)), now: 5)
        check(opPresented(next) == ["b"], "queue: answering shows the next")
        check(opSent(next).first?["grant"] != nil, "queue: a hook keeps its grant")
        let cancelled = m.received(opLine(["type": "resolved", "id": "b", "outcome": "aborted", "by": "browxai"]), now: 6)
        check(opDismissed(cancelled) == ["b:cancelled"] && opPresented(cancelled) == ["c"], "queue: a cancel dismisses and shows the next")
        check(m.received(opLine(["type": "resolved", "id": "a", "outcome": "approved", "by": "operator"]), now: 7).isEmpty, "queue: browxai's confirmation of an answer changes nothing")
        let daemonTimeout = m.received(opLine(["type": "resolved", "id": "c", "outcome": "timeout", "by": "timeout"]), now: 8)
        check(opDismissed(daemonTimeout) == ["c:daemon-timeout"] && m.activeId == nil, "queue: browxai's timeout dismisses")
        _ = m.received(opLine(opRequestFields(.confirm, id: "d")), now: 9)
        _ = m.received(opLine(opRequestFields(.confirm, id: "e")), now: 9)
        check(m.received(opLine(["type": "resolved", "id": "e", "outcome": "aborted", "by": "browxai"]), now: 10).isEmpty && m.queuedIds.isEmpty, "queue: a queued request leaves quietly")
        let drop = m.disconnected(now: 11)
        check(opDismissed(drop) == ["d:disconnected"] && !m.hasConnection, "queue: a disconnect dismisses the prompt on screen")

        // The grant never rides on a person-only scope.
        var p = opReadyMachine()
        _ = p.received(opLine(opRequestFields(.approval, id: "desk", scope: "native_desktop_app", grant: true)), now: 1)
        let deskOut = p.answer(id: "desk", OperatorUIAnswer(decision: .approve, grant: OperatorGrant(scope: "session", ttlSeconds: 60)), now: 2)
        check(opAnswers(deskOut) == ["desk=approve"] && opSent(deskOut).first?["grant"] == nil, "grant: dropped for native_desktop_app")
        _ = p.received(opLine(opRequestFields(.approval, id: "pg")), now: 3)
        let pageOut = p.answer(id: "pg", OperatorUIAnswer(decision: .approve, grant: OperatorGrant(scope: "session", ttlSeconds: 60)), now: 4)
        check(opSent(pageOut).first?["grant"] == nil, "grant: dropped where the frame offers none")

        // Unsupported kinds are refused at once, the rest shown.
        var d = opReadyMachine(support: .desktopAppOpens)
        let human = d.received(opLine(opRequestFields(.input, id: "h")), now: 1)
        check(opAnswers(human) == ["h=abort"] && opPresented(human).isEmpty, "support: await_human refused at once with abort")
        check(human.contains(.event(.refused(id: "h", code: "unsupported-kind"))), "support: the refusal is reported")
        let hookOut = d.received(opLine(opRequestFields(.approval, id: "n", grant: true)), now: 1)
        check(opAnswers(hookOut) == ["n=deny"], "support: another approval scope refused with deny")
        check(opPresented(d.received(opLine(opRequestFields(.approval, id: "k", scope: "native_desktop_app")), now: 1)) == ["k"], "support: a desktop app open is shown")
        var u = opReadyMachine()
        var unknown = opRequestFields(.approval, id: "u")
        unknown["kind"] = "form"
        let unk = u.received(opLine(unknown), now: 1)
        check(opAnswers(unk) == ["u=deny"] && unk.contains(.event(.refused(id: "u", code: "unknown-kind"))), "support: an unknown kind refused at once")
        var badHuman = opRequestFields(.confirm, id: "bh")
        badHuman["humanKind"] = "signature"
        check(opAnswers(u.received(opLine(badHuman), now: 1)) == ["bh=abort"], "support: an unknown human kind aborts at once")
    }

    static func checkOperatorMachineTimeouts() {
        // The request's own timeout.
        var m = opReadyMachine(now: 100)
        _ = m.received(opLine(opRequestFields(.confirm, id: "t", timeoutMs: 120_000)), now: 100)
        check(operatorPromptDeadlineGraceMs == 3_000, "timeout: the grace is 3 seconds")
        check(m.nextDeadline == 123_100, "timeout: the request's own, plus the grace")
        check(m.tick(now: 120_100).isEmpty, "timeout: the frame's own deadline leaves it up")
        check(m.tick(now: 123_099).isEmpty, "timeout: not yet")
        let out = m.tick(now: 123_100)
        check(opAnswers(out) == ["t=abort"] && opDismissed(out) == ["t:server-timeout"], "timeout: refused and dismissed")
        check(m.nextDeadline == nil, "timeout: nothing left")

        // browxai's own timeout frame inside the grace: dismissed as its
        // timeout, and the app sends no refusal of its own.
        var g = opReadyMachine(now: 0)
        _ = g.received(opLine(opRequestFields(.approval, id: "g", timeoutMs: 90_000)), now: 0)
        check(g.tick(now: 90_000).isEmpty, "grace: nothing at the frame's deadline")
        let resolved = g.received(opLine(["type": "resolved", "id": "g", "outcome": "timeout", "by": "browxai"]), now: 91_000)
        check(opAnswers(resolved).isEmpty && opDismissed(resolved) == ["g:daemon-timeout"], "grace: browxai's timeout frame dismisses without a refusal")
        check(g.nextDeadline == nil && opAnswers(g.tick(now: 93_000)).isEmpty, "grace: nothing left for the app's timer")

        // Bounded by the hard maximum.
        var h = OperatorServerMachine(token: opToken, support: .everyKind, hardMaxMs: 10_000)
        _ = h.connect(now: 0, peerPid: 1, nonce: opNonce)
        _ = h.received(opLine(["type": "hello", "nonce": opHello]), now: 0)
        _ = h.received(opLine(["type": "auth", "proof": operatorHandshakeProof(token: opToken, role: .browxai, helloNonce: opHello, daemonNonce: opNonce)]), now: 0)
        _ = h.received(opLine(opRequestFields(.approval, id: "long", timeoutMs: 3_600_000)), now: 0)
        check(h.nextDeadline == 13_000, "timeout: capped at the hard maximum, plus the grace")
        check(opAnswers(h.tick(now: 13_000)) == ["long=deny"], "timeout: an approval is denied at the cap")
        check(operatorPromptHardMaxMs == 3_600_000, "timeout: the default cap is an hour")

        // Queued requests time out from their arrival, and the next one is shown.
        var q = opReadyMachine()
        _ = q.received(opLine(opRequestFields(.approval, id: "q1", timeoutMs: 50_000)), now: 0)
        _ = q.received(opLine(opRequestFields(.approval, id: "q2", timeoutMs: 10_000)), now: 0)
        _ = q.received(opLine(opRequestFields(.approval, id: "q3", timeoutMs: 90_000)), now: 0)
        let first = q.tick(now: 13_000)
        check(opAnswers(first) == ["q2=deny"] && opDismissed(first).isEmpty && q.activeId == "q1", "timeout: a queued request is refused without showing")
        let second = q.tick(now: 53_000)
        check(opAnswers(second) == ["q1=deny"] && opPresented(second) == ["q3"], "timeout: the next is shown after one times out")
        let late = q.received(opLine(["type": "ping"]), now: 95_000)
        check(opAnswers(late) == ["q3=deny"], "timeout: timers also run when bytes arrive")
    }

    static func checkOperatorMachineLimits() {
        // Per session: 4 page prompts.
        var m = opReadyMachine()
        for i in 0..<4 { _ = m.received(opLine(opRequestFields(.approval, id: "p\(i)", session: "s", scope: "permission")), now: 0) }
        let fifth = m.received(opLine(opRequestFields(.approval, id: "p4", session: "s", scope: "permission")), now: 0)
        check(opAnswers(fifth) == ["p4=deny"] && fifth.contains(.event(.refused(id: "p4", code: "queue-full"))), "limits: a fifth page prompt in one session")
        check(opAnswers(m.received(opLine(opRequestFields(.approval, id: "p5", session: "t", scope: "permission")), now: 0)).isEmpty, "limits: another session has room")
        // Per class: 8 page prompts.
        for i in 0..<3 { _ = m.received(opLine(opRequestFields(.approval, id: "x\(i)", session: "u\(i)", scope: "permission")), now: 0) }
        check(opAnswers(m.received(opLine(opRequestFields(.approval, id: "x9", session: "w", scope: "permission")), now: 0)) == ["x9=deny"], "limits: the ninth page prompt")
        check(opAnswers(m.received(opLine(opRequestFields(.approval, id: "hk", session: "w", grant: true)), now: 0)).isEmpty, "limits: a hook still has room")
        // Overall: 32.
        var all = opReadyMachine()
        var sent = 0
        for (cls, kind, grant) in [("h", OperatorPromptKind.approval, true), ("a", .acknowledge, false), ("p", .approval, false)] {
            let limit = cls == "p" ? 8 : 12
            for i in 0..<limit {
                _ = all.received(opLine(opRequestFields(kind, id: "\(cls)\(i)", session: "s\(i % 2)\(i)", scope: cls == "p" ? "permission" : "navigate_off_allowlist", grant: grant)), now: 0)
                sent += 1
            }
        }
        check(sent == operatorMaxPending && (all.queuedIds.count + 1) == operatorMaxPending, "limits: 32 open at once")
        check(opAnswers(all.received(opLine(opRequestFields(.input, id: "over", session: "z")), now: 0)) == ["over=abort"], "limits: the 33rd is refused")
        // A repeat id is ignored.
        check(all.received(opLine(opRequestFields(.approval, id: "h0", grant: true)), now: 0).isEmpty, "limits: a repeated id changes nothing")
    }

    static func checkOperatorMachineMisc() {
        var m = opReadyMachine()
        check(m.received(Data("{broken\n".utf8), now: 0).isEmpty && m.isReady, "ready: a malformed line is ignored")
        check(m.received(opLine(["v": 2, "type": "request", "id": "v2"]), now: 0).isEmpty && m.isReady, "ready: another version is ignored")
        check(m.received(opLine(["type": "view.started", "session": "s"]), now: 0).isEmpty, "ready: view.started is ignored")
        check(m.received(opLine(["type": "view.stopped", "session": "s", "reason": "daemon"]), now: 0).isEmpty, "ready: view.stopped is ignored")
        check(m.received(opLine(["type": "frame", "session": "s", "seq": 1]), now: 0).isEmpty, "ready: a view frame is ignored")
        check(m.received(opLine(["type": "error", "code": "view-disabled"]), now: 0).isEmpty, "ready: a view error is ignored")
        check(m.received(opLine(["type": "hello", "nonce": opHello]), now: 0).isEmpty, "ready: a late hello is ignored")
        var noId = opRequestFields(.approval, id: "x")
        noId.removeValue(forKey: "id")
        check(m.received(opLine(noId), now: 0).isEmpty, "ready: a request with no id is ignored")
        var badTime = opRequestFields(.approval, id: "bt")
        badTime["expiresAt"] = 0
        check(opAnswers(m.received(opLine(badTime), now: 0)) == ["bt=deny"], "ready: a request with no usable timeout is refused")
        let oversized = m.received(Data(repeating: 0x20, count: operatorMaxFrameBytes + 1), now: 0)
        check(opClosed(oversized) == .oversizedFrame && !m.hasConnection, "ready: an oversized frame drops the connection")

        // An error frame for an answer the app sent gets the refusal once.
        var e = opReadyMachine()
        _ = e.received(opLine(opRequestFields(.approval, id: "r", grant: true)), now: 0)
        _ = e.answer(id: "r", OperatorUIAnswer(decision: .approve), now: 1)
        check(opAnswers(e.received(opLine(["type": "error", "id": "r", "code": "invalid-answer"]), now: 2)) == ["r=deny"], "error: a rejected approve becomes a deny")
        check(e.received(opLine(["type": "error", "id": "r", "code": "invalid-answer"]), now: 3).isEmpty, "error: only once")
        check(e.received(opLine(["type": "error", "id": "zz", "code": "invalid-answer"]), now: 3).isEmpty, "error: unknown ids are ignored")

        // Shutdown refuses everything open.
        var s = opReadyMachine()
        _ = s.received(opLine(opRequestFields(.approval, id: "s1")), now: 0)
        _ = s.received(opLine(opRequestFields(.choose, id: "s2")), now: 0)
        let down = s.shutdown(now: 1)
        check(opAnswers(down) == ["s1=deny", "s2=abort"] && opDismissed(down) == ["s1:shutdown"], "shutdown: everything open is refused")
        check(opClosed(down) == .shutdown && down.last == .close && !s.hasConnection, "shutdown: the connection closes")
        check(s.received(opLine(opRequestFields(.approval, id: "s3")), now: 2).isEmpty, "shutdown: nothing is read after")

        // RFC 0025 Slice P6: outbound `desktop-lists`, rejection handling, and inbound `desktop-open-notice`.
        var disconnected = OperatorServerMachine(token: opToken, support: .everyKind)
        check(!disconnected.desktopListsOutOfSync, "desktop-lists: starts in sync")
        let notReadySend = disconnected.sendDesktopLists(
            OperatorDesktopLists(alwaysAllow: ["com.example.notes"], permaban: []))
        check(!notReadySend.sent && notReadySend.effects.isEmpty && disconnected.desktopListsOutOfSync, "desktop-lists: returns sent=false and marks out-of-sync when disconnected")

        var live = opReadyMachine()
        let okSend = live.sendDesktopLists(
            OperatorDesktopLists(alwaysAllow: ["com.example.notes"], permaban: ["com.example.bank"]))
        check(okSend.sent && opSent(okSend.effects).count == 1 && !live.desktopListsOutOfSync, "desktop-lists: valid lists sent when ready and clears out-of-sync")
        if let sentFrame = opSent(okSend.effects).first {
            check(
                sentFrame["type"] as? String == "desktop-lists"
                    && sentFrame["alwaysAllow"] as? [String] == ["com.example.notes"]
                    && sentFrame["permaban"] as? [String] == ["com.example.bank"],
                "desktop-lists: encoded wire payload matches")
        }
        let selfSend = live.sendDesktopLists(
            OperatorDesktopLists(alwaysAllow: ["com.kalebtec.browxai"], permaban: []))
        check(!selfSend.sent && selfSend.effects.isEmpty && live.desktopListsOutOfSync, "desktop-lists: Browxai self refused and never sent")
        let builtInSend = live.sendDesktopLists(
            OperatorDesktopLists(alwaysAllow: ["com.apple.systempreferences"], permaban: []))
        check(!builtInSend.sent && builtInSend.effects.isEmpty && live.desktopListsOutOfSync, "desktop-lists: built-in ban refused and never sent")

        // Daemon `error` replies for desktop-lists mark desktopListsOutOfSync and emit value-free event.
        for code in ["self-app", "built-in-ban", "invalid-desktop-lists"] {
            let resync = live.sendDesktopLists(
                OperatorDesktopLists(alwaysAllow: ["com.example.notes"], permaban: []))
            check(resync.sent && !live.desktopListsOutOfSync, "desktop-lists: valid resend clears out-of-sync before \(code)")
            let errEffects = live.received(opLine(["type": "error", "code": code]), now: 9)
            check(
                errEffects == [.event(.desktopListsRejected(code: code))] && live.desktopListsOutOfSync,
                "desktop-lists: daemon error \(code) emits desktopListsRejected and marks out-of-sync")
            check(
                operatorHostState(after: .desktopListsRejected(code: code), from: .ready) == .ready,
                "desktop-lists: rejection keeps host state ready")
        }
        let afterErrorResend = live.sendDesktopLists(
            OperatorDesktopLists(alwaysAllow: ["com.example.notes"], permaban: []))
        check(afterErrorResend.sent && !live.desktopListsOutOfSync, "desktop-lists: next valid send clears desktopListsOutOfSync")

        let r4Effects = live.received(
            opLine(["type": "desktop-open-notice", "app": "com.example.notes", "via": "always-allow"]),
            now: 10)
        check(
            r4Effects == [.desktopOpenNotice(OperatorDesktopOpenNotice(app: "com.example.notes", via: .alwaysAllow))],
            "desktop-open-notice: valid R4 frame emits desktopOpenNotice effect")
        let r5Effects = live.received(
            opLine(["type": "desktop-open-notice", "app": "company.thebrowser.Browser", "via": "always-allow-high-reach"]),
            now: 11)
        check(
            r5Effects == [.desktopOpenNotice(OperatorDesktopOpenNotice(app: "company.thebrowser.Browser", via: .alwaysAllowHighReach))],
            "desktop-open-notice: valid R5 frame emits desktopOpenNotice effect")
        check(
            live.received(
                opLine(["type": "desktop-open-notice", "app": "com.example.notes", "via": "always-allow", "title": "secret"]),
                now: 12).isEmpty,
            "desktop-open-notice: extra key ignored")
        check(
            live.received(
                opLine(["type": "desktop-open-notice", "app": "com.apple.systempreferences", "via": "always-allow"]),
                now: 13).isEmpty,
            "desktop-open-notice: built-in banned app ignored")
        check(
            live.received(
                opLine(["type": "desktop-open-notice", "app": "com.example.notes\u{0007}", "via": "always-allow"]),
                now: 14).isEmpty,
            "desktop-open-notice: control char ignored")

        // Pre-handshake desktop-open-notice closes connection as out-of-order.
        var preAuth = OperatorServerMachine(token: opToken, support: .everyKind)
        _ = preAuth.connect(now: 0, peerPid: 77, nonce: opNonce)
        let preNotice = preAuth.received(
            opLine(["type": "desktop-open-notice", "app": "com.example.notes", "via": "always-allow"]),
            now: 1)
        check(opClosed(preNotice) == .handshakeOutOfOrder && !preAuth.hasConnection, "desktop-open-notice: pre-auth closes connection")
    }
}
