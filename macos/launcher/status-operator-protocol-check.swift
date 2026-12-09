// Local self-check for the operator channel's wire rules
// (status-operator-protocol-model.swift),
// part of status-model-check.swift. Not compiled into Browxai.app and not run in CI.
//
// The golden files under test/fixtures/operator-channel/ are the ones
// test/architecture/operator-channel-golden.test.ts holds to the TypeScript side.

import Darwin
import Foundation

extension StatusModelCheck {
    static let operatorGoldenDirectory: String = {
        let here = URL(fileURLWithPath: #filePath)
        let root = here.deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        return root.appendingPathComponent("test/fixtures/operator-channel").path
    }()

    static func operatorGolden(_ name: String) -> [String: Any] {
        let path = operatorGoldenDirectory + "/" + name
        guard let data = FileManager.default.contents(atPath: path),
            let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        else {
            check(false, "operator golden: cannot read \(name)")
            return [:]
        }
        return object
    }

    static func operatorGoldenCases(_ name: String) -> [[String: Any]] {
        operatorGolden(name)["cases"] as? [[String: Any]] ?? []
    }

    /// Expand golden shorthands:
    /// - `{ "$repeat": s, "times": n, "$prefix"?: p }` -> `(p ?? "") + String(repeating: s, count: n)`
    /// - `{ "$seq": prefix, "count": n }` -> `[prefix + "0", ..., prefix + "\(n - 1)"]`
    static func operatorExpand(_ value: Any) -> Any {
        if let list = value as? [Any] { return list.map(operatorExpand) }
        guard let dict = value as? [String: Any] else { return value }
        if let s = dict["$repeat"] as? String, let n = dict["times"] as? Int {
            let prefix = dict["$prefix"] as? String ?? ""
            return prefix + String(repeating: s, count: n)
        }
        if let prefix = dict["$seq"] as? String, let n = dict["count"] as? Int {
            return (0..<n).map { "\(prefix)\($0)" }
        }
        return dict.mapValues(operatorExpand)
    }

    static func checkOperatorProtocol() {
        checkOperatorLimitsGolden()
        checkOperatorHandshakeGolden()
        checkOperatorRequestsGolden()
        checkOperatorAnswersGolden()
        checkOperatorWireGolden()
        checkOperatorDesktopListsGolden()
        checkOperatorDesktopOpenNoticeGolden()
        checkOperatorFraming()
        checkOperatorOutgoingAnswers()
    }

    static func checkOperatorLimitsGolden() {
        let g = operatorGolden("limits.json")
        check(g["version"] as? Int == operatorProtocolVersion, "operator limits: version")
        check(g["maxFrameBytes"] as? Int == operatorMaxFrameBytes, "operator limits: frame bytes")
        check(g["maxGrantTtlSeconds"] as? Int == operatorMaxGrantTTLSeconds, "operator limits: grant ttl")
        check(g["minTokenLength"] as? Int == operatorMinTokenLength, "operator limits: token length")
        check(g["maxInputChars"] as? Int == operatorMaxInputChars, "operator limits: input chars")
        check(g["maxPending"] as? Int == operatorMaxPending, "operator limits: pending")
        check(g["maxDesktopListEntries"] as? Int == operatorMaxDesktopListEntries, "operator limits: desktop list entries")
        check(g["maxDesktopIdChars"] as? Int == operatorMaxDesktopIdChars, "operator limits: desktop id chars")
        let cls = g["classLimit"] as? [String: Int] ?? [:]
        let ses = g["sessionLimit"] as? [String: Int] ?? [:]
        for c in OperatorPromptClass.allCases {
            check(cls[c.rawValue] == operatorClassLimit(c), "operator limits: class \(c.rawValue)")
            check(ses[c.rawValue] == operatorSessionLimit(c), "operator limits: session \(c.rawValue)")
        }
        check(Set(g["personOnlyScopes"] as? [String] ?? []) == operatorPersonOnlyScopes, "operator limits: person-only scopes")
    }

    static func checkOperatorHandshakeGolden() {
        let g = operatorGolden("handshake.json")
        let token = g["token"] as? String ?? ""
        let h = g["helloNonce"] as? String ?? ""
        let d = g["daemonNonce"] as? String ?? ""
        let proofs = g["proofs"] as? [String: String] ?? [:]
        check(operatorHandshakeProof(token: token, role: .daemon, helloNonce: h, daemonNonce: d) == proofs["daemon"], "operator handshake: daemon proof")
        check(operatorHandshakeProof(token: token, role: .browxai, helloNonce: h, daemonNonce: d) == proofs["browxai"], "operator handshake: browxai proof")
        let matches = g["matches"] as? [[String: Any]] ?? []
        check(matches.count > 5, "operator handshake: match cases present")
        for m in matches {
            let presented: Any? = m["presented"] is NSNull ? nil : m["presented"]
            check(
                operatorProofMatches(expectedHex: m["expected"] as? String ?? "", presented: presented) == (m["matches"] as? Bool),
                "operator handshake: \(m["name"] ?? "")")
        }
        check(operatorNonceIsValid(h) && operatorNonceIsValid(d), "operator handshake: fixture nonces are valid")
        check(!operatorNonceIsValid("abc") && !operatorNonceIsValid(String(repeating: "a", count: 130)), "operator handshake: short and long nonces")
        check(!operatorNonceIsValid("A1B2C3D4E5F60718"), "operator handshake: upper-case nonce")
        check(!operatorNonceIsValid(12), "operator handshake: numeric nonce")
    }

    static func checkOperatorRequestsGolden() {
        let cases = operatorGoldenCases("requests.json")
        check(cases.count > 10, "operator requests: cases present")
        var kinds = Set<OperatorPromptKind>()
        for c in cases {
            let name = c["name"] as? String ?? "?"
            guard let frame = c["frame"] as? [String: Any], let app = c["app"] as? [String: Any],
                case .request(let r) = parseOperatorRequest(frame)
            else {
                check(false, "operator requests: \(name) parses")
                continue
            }
            kinds.insert(r.kind)
            check(r.id == c["id"] as? String, "operator requests: \(name) id")
            check(r.kind.rawValue == app["kind"] as? String, "operator requests: \(name) kind")
            check(r.promptClass.rawValue == c["class"] as? String, "operator requests: \(name) class")
            check(r.grantAllowed == app["grantAllowed"] as? Bool, "operator requests: \(name) grant")
            check(r.refusal.rawValue == app["refusal"] as? String, "operator requests: \(name) refusal")
            check(r.daemonTimeoutMs == UInt64(app["daemonTimeoutMs"] as? Int ?? -1), "operator requests: \(name) timeout")
            check(r.truncated == (frame["truncated"] as? Bool ?? false), "operator requests: \(name) truncated flag")
            check(r.secret == (frame["secret"] as? Bool ?? false), "operator requests: \(name) secret flag")
            if r.kind == .approval {
                check(r.summary == frame["summary"] as? String, "operator requests: \(name) summary")
                check(r.app == (frame["app"] as? String ?? ""), "operator requests: \(name) app")
                check(r.rememberable == (frame["rememberable"] as? Bool ?? false), "operator requests: \(name) rememberable flag")
            } else {
                check(r.prompt == frame["prompt"] as? String, "operator requests: \(name) prompt")
                check(r.choices == (frame["choices"] as? [String] ?? []), "operator requests: \(name) choices")
            }
        }
        check(kinds == Set(OperatorPromptKind.allCases), "operator requests: the fixtures cover every kind")
    }

    static func checkOperatorAnswersGolden() {
        let cases = operatorGoldenCases("answers.json")
        check(cases.count > 30, "operator answers: cases present")
        for c in cases {
            let name = c["name"] as? String ?? "?"
            let r = c["rules"] as? [String: Any] ?? [:]
            let rules = OperatorAnswerRules(
                answers: (r["answers"] as? [String] ?? []).compactMap(OperatorDecision.init(rawValue:)),
                humanKind: (r["humanKind"] as? String).flatMap(OperatorPromptKind.init(rawValue:)),
                choiceCount: r["choiceCount"] as? Int ?? 0,
                grantable: r["grantable"] is String,
                rememberable: r["rememberable"] as? Bool ?? false)
            let frame = operatorExpand(c["frame"] ?? [:]) as? [String: Any] ?? [:]
            let expect = operatorExpand(c["expect"] ?? [:]) as? [String: Any] ?? [:]
            let got = operatorCheckAnswer(rules, frame: frame)
            if expect["ok"] as? Bool == true {
                var expectedGrant: OperatorGrant?
                if let g = expect["grant"] as? [String: Any] {
                    expectedGrant = OperatorGrant(scope: g["scope"] as? String ?? "", ttlSeconds: g["ttlSeconds"] as? Int ?? 0)
                }
                let expectedRemember = (expect["remember"] as? String).flatMap(OperatorRemember.init(rawValue:))
                let decision = OperatorDecision(rawValue: expect["decision"] as? String ?? "") ?? .deny
                check(
                    got == .ok(decision: decision, hasValue: expect["value"] != nil, grant: expectedGrant, remember: expectedRemember),
                    "operator answers: \(name)")
            } else {
                check(got == .invalid(code: expect["code"] as? String ?? ""), "operator answers: \(name)")
            }
        }
    }

    static func checkOperatorWireGolden() {
        let cases = operatorGoldenCases("wire.json")
        check(cases.count > 10, "operator wire: cases present")
        for c in cases {
            let name = c["name"] as? String ?? "?"
            let frame = c["frame"] as? [String: Any] ?? [:]
            let expect = c["expect"] as? [String: Any] ?? [:]
            let got = parseOperatorRequest(frame)
            switch expect["parse"] as? String {
            case "request":
                guard case .request(let r) = got else {
                    check(false, "operator wire: \(name) is read")
                    continue
                }
                check(r.kind.rawValue == expect["kind"] as? String, "operator wire: \(name) kind")
                if let grant = expect["grantAllowed"] as? Bool { check(r.grantAllowed == grant, "operator wire: \(name) grant") }
                if let secret = expect["secret"] as? Bool { check(r.secret == secret, "operator wire: \(name) secret") }
                if let app = expect["app"] as? String { check(r.app == app, "operator wire: \(name) app") }
                if let rem = expect["rememberable"] as? Bool { check(r.rememberable == rem, "operator wire: \(name) rememberable") }
            case "refuse":
                let decision = OperatorDecision(rawValue: expect["decision"] as? String ?? "") ?? .approve
                check(
                    got == .refuse(id: frame["id"] as? String ?? "", decision: decision, code: expect["code"] as? String ?? ""),
                    "operator wire: \(name) is refused")
            default:
                check(got == .ignore, "operator wire: \(name) is ignored")
            }
        }
    }

    static func checkOperatorDesktopListsGolden() {
        let cases = operatorGoldenCases("desktop-lists.json")
        check(cases.count > 20, "operator desktop-lists: cases present")
        for c in cases {
            let name = c["name"] as? String ?? "?"
            let frame = operatorExpand(c["frame"] ?? [:]) as? [String: Any] ?? [:]
            let expect = c["macos"] as? [String: Any] ?? [:]
            let got = operatorCheckDesktopLists(frame)
            if expect["ok"] as? Bool == true {
                if case .ok(let lists) = got {
                    let rebuilt = operatorDesktopListsFields(lists)
                    check(rebuilt != nil, "operator desktop-lists: \(name) rebuilds cleanly")
                } else {
                    check(false, "operator desktop-lists: \(name) expected ok, got \(got)")
                }
            } else {
                let code = expect["code"] as? String ?? ""
                check(got == .invalid(code: code), "operator desktop-lists: \(name) expected invalid(\(code)), got \(got)")
            }
        }
    }

    static func checkOperatorDesktopOpenNoticeGolden() {
        let cases = operatorGoldenCases("desktop-open-notice.json")
        check(cases.count > 10, "operator desktop-open-notice: cases present")
        for c in cases {
            let name = c["name"] as? String ?? "?"
            let frame = operatorExpand(c["frame"] ?? [:]) as? [String: Any] ?? [:]
            let expectOk = c["macosOk"] as? Bool ?? false
            let parsed = parseOperatorDesktopOpenNotice(frame)
            check((parsed != nil) == expectOk, "operator desktop-open-notice: \(name)")
            if let notice = parsed {
                check(notice.app == frame["app"] as? String, "operator desktop-open-notice: \(name) app")
                check(notice.via.rawValue == frame["via"] as? String, "operator desktop-open-notice: \(name) via")
            }
        }
    }

    static func checkOperatorFraming() {
        var buffer = OperatorLineBuffer()
        check(buffer.append(Data("{\"a\":1}\n{\"b\"".utf8)) == .lines([Data("{\"a\":1}".utf8)]), "framing: one whole line out")
        check(buffer.append(Data(":2}\n".utf8)) == .lines([Data("{\"b\":2}".utf8)]), "framing: a line split across reads")
        check(buffer.append(Data()) == .lines([]), "framing: nothing in, nothing out")
        var big = OperatorLineBuffer()
        check(big.append(Data(repeating: 0x61, count: operatorMaxFrameBytes)) == .lines([]), "framing: a frame at the limit waits")
        check(big.append(Data([0x0A])) == .lines([Data(repeating: 0x61, count: operatorMaxFrameBytes)]), "framing: a line at the limit passes")
        var over = OperatorLineBuffer()
        check(over.append(Data(repeating: 0x61, count: operatorMaxFrameBytes + 1)) == .overflow, "framing: an unfinished line over the limit")
        var overLine = OperatorLineBuffer()
        check(overLine.append(Data(repeating: 0x61, count: operatorMaxFrameBytes + 1) + Data([0x0A])) == .overflow, "framing: a whole line over the limit")

        check(decodeOperatorFrame(Data("{\"v\":1,\"type\":\"hello\"}".utf8)) == .frame(type: "hello"), "decode: hello")
        check(decodeOperatorFrame(Data("{\"v\":1.0,\"type\":\"x\"}".utf8)) == .frame(type: "x"), "decode: 1.0 is 1")
        check(decodeOperatorFrame(Data("{\"v\":2,\"type\":\"hello\"}".utf8)) == .wrongVersion, "decode: version 2")
        check(decodeOperatorFrame(Data("{\"v\":true,\"type\":\"hello\"}".utf8)) == .wrongVersion, "decode: true is not 1")
        check(decodeOperatorFrame(Data("{\"v\":\"1\",\"type\":\"hello\"}".utf8)) == .wrongVersion, "decode: text 1 is not 1")
        check(decodeOperatorFrame(Data("{\"type\":\"hello\"}".utf8)) == .wrongVersion, "decode: no version")
        check(decodeOperatorFrame(Data("{\"v\":1}".utf8)) == .malformed, "decode: no type")
        check(decodeOperatorFrame(Data("[1]".utf8)) == .malformed, "decode: an array")
        check(decodeOperatorFrame(Data("{\"v\":1,\"type\":\"hel".utf8)) == .malformed, "decode: a truncated frame")
        check(decodeOperatorFrame(Data("not json".utf8)) == .malformed, "decode: not JSON")

        let line = encodeOperatorFrame(["type": "welcome", "nonce": "ab", "proof": "cd"]) ?? Data()
        check(line.last == 0x0A && line.filter { $0 == 0x0A }.count == 1, "encode: one line")
        let back = operatorFrameObject(line.dropLast()) ?? [:]
        check(back["v"] as? Int == 1 && back["type"] as? String == "welcome" && back["nonce"] as? String == "ab", "encode: round trip with v")
        check(encodeOperatorFrame(["type": "x", "s": String(repeating: "a", count: operatorMaxFrameBytes)]) == nil, "encode: an oversized frame is not sent")
        check(String(decoding: encodeOperatorFrame(["type": "a/b"]) ?? Data(), as: UTF8.self).contains("a/b"), "encode: slashes are not escaped")
    }

    static func operatorTestRequest(
        _ kind: OperatorPromptKind, id: String = "req_t", session: String = "default", scope: String = "navigate_off_allowlist",
        grantScopes: [String] = [], choices: [String] = [], timeoutMs: UInt64 = 300_000
    ) -> OperatorRequest {
        OperatorRequest(
            id: id, session: session, kind: kind, scope: kind == .approval ? scope : "", tool: kind == .approval ? "navigate" : "",
            summary: kind == .approval ? "s" : "", prompt: kind == .approval ? "" : "p", choices: choices,
            answers: kind == .approval ? [.approve, .deny] : [.done, .abort], grantScopes: grantScopes,
            truncated: false, omittedChoices: 0, daemonTimeoutMs: timeoutMs)
    }

    static func checkOperatorOutgoingAnswers() {
        let hook = operatorTestRequest(.approval, grantScopes: ["session", "workspace"])
        let desk = operatorTestRequest(.approval, scope: "native_desktop_app", grantScopes: ["session", "workspace"])
        let grant = OperatorGrant(scope: "session", ttlSeconds: 900)
        let withGrant = operatorOutgoingAnswer(hook, OperatorUIAnswer(decision: .approve, grant: grant))
        check(withGrant.decision == .approve && withGrant.fields["grant"] != nil, "outgoing: a hook keeps its grant")
        let deskOut = operatorOutgoingAnswer(desk, OperatorUIAnswer(decision: .approve, grant: grant))
        check(deskOut.decision == .approve && deskOut.fields["grant"] == nil, "outgoing: a desktop app open drops the grant")
        let denyOut = operatorOutgoingAnswer(hook, OperatorUIAnswer(decision: .deny, grant: grant))
        check(denyOut.decision == .deny && denyOut.fields["grant"] == nil, "outgoing: a deny drops the grant")
        let wide = operatorOutgoingAnswer(hook, OperatorUIAnswer(decision: .approve, grant: OperatorGrant(scope: "global", ttlSeconds: 60)))
        check(wide.decision == .deny && wide.fields["grant"] == nil, "outgoing: a global grant becomes the refusal")
        let choose = operatorTestRequest(.choose, choices: ["a", "b"])
        check(operatorOutgoingAnswer(choose, OperatorUIAnswer(decision: .done, value: .index(1))).decision == .done, "outgoing: a choice in range")
        check(operatorOutgoingAnswer(choose, OperatorUIAnswer(decision: .done, value: .index(2))).decision == .abort, "outgoing: a choice out of range aborts")
        check(operatorOutgoingAnswer(choose, OperatorUIAnswer(decision: .approve)).decision == .abort, "outgoing: approve on a human request aborts")
        let confirm = operatorTestRequest(.confirm)
        check(operatorOutgoingAnswer(confirm, OperatorUIAnswer(decision: .done, value: .bool(true))).fields["value"] as? Bool == true, "outgoing: confirm value")
        check(operatorOutgoingAnswer(confirm, OperatorUIAnswer(decision: .done)).decision == .abort, "outgoing: confirm without a value aborts")
        let input = operatorTestRequest(.input)
        check(operatorOutgoingAnswer(input, OperatorUIAnswer(decision: .done, value: .text(String(repeating: "z", count: 10_001)))).decision == .abort, "outgoing: an overlong input aborts")
        let ack = operatorTestRequest(.acknowledge)
        check(operatorOutgoingAnswer(ack, OperatorUIAnswer(decision: .done)).decision == .done, "outgoing: acknowledge done")
        check(operatorOutgoingAnswer(ack, OperatorUIAnswer(decision: .done, value: .text("x"))).decision == .abort, "outgoing: acknowledge with a value aborts")
        // RFC 0025 section 3.6: remember rides only on rememberable native_desktop_app approve.
        var remDesk = operatorTestRequest(.approval, scope: "native_desktop_app")
        remDesk.rememberable = true
        let remSaved = operatorOutgoingAnswer(remDesk, OperatorUIAnswer(decision: .approve, remember: .saved))
        check(remSaved.decision == .approve && remSaved.fields["remember"] as? String == "saved", "outgoing: rememberable approve keeps remember=saved")
        let remFailed = operatorOutgoingAnswer(remDesk, OperatorUIAnswer(decision: .approve, remember: .failed))
        check(remFailed.decision == .approve && remFailed.fields["remember"] as? String == "failed", "outgoing: rememberable approve keeps remember=failed")
        let remOnDeny = operatorOutgoingAnswer(remDesk, OperatorUIAnswer(decision: .deny, remember: .saved))
        check(remOnDeny.decision == .deny && remOnDeny.fields["remember"] == nil, "outgoing: remember on deny fails closed to plain deny")
        let remNotOffered = operatorOutgoingAnswer(desk, OperatorUIAnswer(decision: .approve, remember: .saved))
        check(remNotOffered.decision == .deny && remNotOffered.fields["remember"] == nil, "outgoing: remember on non-rememberable request fails closed to deny")
    }
}
