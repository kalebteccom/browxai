// The operator channel's wire rules, in Swift, for the app's side of the socket.
// browxai (the node daemon the launcher starts) dials the socket and speaks
// src/helper/operator-protocol.ts and src/helper/operator-frames.ts. In that
// protocol the side that owns the socket is called "daemon" and the side that
// dials is called "browxai". Browxai.app owns the socket here, so this file takes
// the "daemon" role in every proof.
//
// Pure: no socket, no file and no clock. The golden files under
// test/fixtures/operator-channel/ are read by this file's self-check and by
// test/architecture/operator-channel-golden.test.ts, so the two sides cannot
// drift without a failure.
//
// Nothing here returns the token, and no refusal text names a value that was
// wrong.

import CommonCrypto
import Foundation

// MARK: - Limits, the same numbers as the TypeScript side

let operatorProtocolVersion = 1
/// Feature flag advertised in the app's `ready` frame once RFC 0025 P5 prompt
/// owner authentication, signer verification, and write-then-answer are wired
/// (matches `DESKTOP_PROMPT_V2_FEATURE` in src/helper/operator-channel-remember.ts).
let operatorDesktopPromptV2Feature = "desktop-prompt-v2"
/// A line longer than this drops the connection (`MAX_FRAME_BYTES`).
let operatorMaxFrameBytes = 64 * 1024
/// Upper bound on one grant (`MAX_GRANT_TTL_SECONDS`).
let operatorMaxGrantTTLSeconds = 24 * 60 * 60
/// Shortest token browxai accepts (`MIN_TOKEN_LENGTH`).
let operatorMinTokenLength = 16
/// The longest `input` answer (`MAX_INPUT_CHARS`), in UTF-16 units as JavaScript counts.
let operatorMaxInputChars = 10_000
/// Pending requests in all (`MAX_PENDING`).
let operatorMaxPending = 32
/// Maximum entries per list in a `desktop-lists` frame (`MAX_DESKTOP_LIST_ENTRIES`).
let operatorMaxDesktopListEntries = 256
/// Maximum UTF-16 length of one app identity on the wire (`MAX_DESKTOP_ID_CHARS`).
let operatorMaxDesktopIdChars = 1_024

/// The approval scopes a page raises (`PAGE_SCOPES` in operator-frames.ts).
let operatorPageScopes: Set<String> = ["permission", "notification"]

/// Who a request is for, the way `classOf` in operator-frames.ts sorts it: an
/// approval a page raises is a page prompt, any other approval is a confirm
/// hook, and an `await_human` is human.
enum OperatorPromptClass: String, CaseIterable, Equatable {
    case hook, human, page
}

/// `CLASS_LIMIT` and `SESSION_LIMIT`.
func operatorClassLimit(_ cls: OperatorPromptClass) -> Int {
    switch cls {
    case .hook: return 12
    case .human: return 12
    case .page: return 8
    }
}

func operatorSessionLimit(_ cls: OperatorPromptClass) -> Int {
    switch cls {
    case .hook: return 8
    case .human: return 8
    case .page: return 4
    }
}

/// The confirm hooks a person answers on every call. An answer to one never
/// carries a grant, whatever the frame says.
let operatorPersonOnlyScopes: Set<String> = ["native_desktop_app", "native_device_app", "native_secret_type"]

// MARK: - Handshake proofs

enum OperatorProofRole: String {
    /// The socket owner: this app.
    case daemon
    /// The dialer: the node process.
    case browxai
}

func operatorHex(_ bytes: [UInt8]) -> String {
    let digits = Array("0123456789abcdef".utf8)
    var out = [UInt8]()
    out.reserveCapacity(bytes.count * 2)
    for b in bytes {
        out.append(digits[Int(b >> 4)])
        out.append(digits[Int(b & 0x0F)])
    }
    return String(decoding: out, as: UTF8.self)
}

private func lowerHexValue(_ c: UInt8) -> UInt8? {
    switch c {
    case 0x30...0x39: return c - 0x30
    case 0x61...0x66: return c - 0x61 + 10
    default: return nil
    }
}

/// Bytes of a lower-case hex string, nil for anything else (upper case included).
func operatorHexBytes(_ s: String) -> [UInt8]? {
    let chars = Array(s.utf8)
    guard chars.count % 2 == 0 else { return nil }
    var out = [UInt8]()
    out.reserveCapacity(chars.count / 2)
    var i = 0
    while i < chars.count {
        guard let hi = lowerHexValue(chars[i]), let lo = lowerHexValue(chars[i + 1]) else { return nil }
        out.append(hi << 4 | lo)
        i += 2
    }
    return out
}

/// HMAC-SHA-256 keyed by the token over the version, the role and both nonces,
/// as `handshakeProof` builds it. Node keys a string HMAC with its UTF-8 bytes.
func operatorHandshakeProof(token: String, role: OperatorProofRole, helloNonce: String, daemonNonce: String) -> String {
    let key = Array(token.utf8)
    let message = Array("browxai-operator/\(operatorProtocolVersion)\n\(role.rawValue)\n\(helloNonce)\n\(daemonNonce)".utf8)
    var mac = [UInt8](repeating: 0, count: Int(CC_SHA256_DIGEST_LENGTH))
    CCHmac(CCHmacAlgorithm(kCCHmacAlgSHA256), key, key.count, message, message.count, &mac)
    return operatorHex(mac)
}

/// `proofMatches`: the presented value must be exactly 64 lower-case hex digits,
/// compared with the expected proof in constant time.
func operatorProofMatches(expectedHex: String, presented: Any?) -> Bool {
    guard let text = presented as? String, text.utf8.count == 64,
        let given = operatorHexBytes(text), let expected = operatorHexBytes(expectedHex),
        given.count == expected.count
    else { return false }
    var diff: UInt8 = 0
    for i in 0..<given.count { diff |= given[i] ^ expected[i] }
    return diff == 0
}

/// A nonce either side may send: hex, 16 to 128 characters. browxai sends 32.
func operatorNonceIsValid(_ value: Any?) -> Bool {
    guard let text = value as? String else { return false }
    let n = text.utf8.count
    return n >= 16 && n <= 128 && n % 2 == 0 && operatorHexBytes(text) != nil
}

// MARK: - JSON values the way JavaScript sees them

/// A JSON number that is not a boolean. JSONSerialization hands both back as
/// NSNumber, and `true !== 1` on the TypeScript side.
func operatorNumber(_ value: Any?) -> Double? {
    guard let n = value as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID() else { return nil }
    return n.doubleValue
}

func operatorBool(_ value: Any?) -> Bool? {
    guard let n = value as? NSNumber, CFGetTypeID(n) == CFBooleanGetTypeID() else { return nil }
    return n.boolValue
}

/// An integer-valued JSON number (`Number.isInteger`).
func operatorInteger(_ value: Any?) -> Int? {
    guard let d = operatorNumber(value), d.isFinite, d == d.rounded(), abs(d) < 9.0e15 else { return nil }
    return Int(d)
}

/// String length as JavaScript counts it, in UTF-16 code units.
func operatorJSLength(_ s: String) -> Int { s.utf16.count }

// MARK: - Framing

/// JSON lines. Bytes go in as they arrive; whole lines come out. A line, or an
/// unfinished line, longer than `operatorMaxFrameBytes` is an overflow, and the
/// connection drops. An unfinished line when the peer leaves is discarded.
struct OperatorLineBuffer {
    private(set) var pending = Data()

    enum Outcome: Equatable {
        case lines([Data])
        case overflow
    }

    mutating func append(_ chunk: Data) -> Outcome {
        pending.append(chunk)
        var lines: [Data] = []
        while let nl = pending.firstIndex(of: 0x0A) {
            let line = pending[pending.startIndex..<nl]
            if line.count > operatorMaxFrameBytes { return .overflow }
            lines.append(Data(line))
            pending = Data(pending[pending.index(after: nl)...])
        }
        if pending.count > operatorMaxFrameBytes { return .overflow }
        return .lines(lines)
    }
}

enum OperatorFrameDecode: Equatable {
    case frame(type: String)
    /// Not JSON, not an object, or no string `type`.
    case malformed
    /// An object whose `v` is not this protocol's version.
    case wrongVersion
}

/// One line as an object. `decodeOperatorFrame` says what kind of line it was;
/// `operatorFrameObject` hands back the object for a `.frame`.
func operatorFrameObject(_ line: Data) -> [String: Any]? {
    guard let object = try? JSONSerialization.jsonObject(with: line, options: []),
        let dict = object as? [String: Any]
    else { return nil }
    return dict
}

func decodeOperatorFrame(_ line: Data) -> OperatorFrameDecode {
    guard let dict = operatorFrameObject(line) else { return .malformed }
    guard operatorNumber(dict["v"]) == Double(operatorProtocolVersion) else { return .wrongVersion }
    guard let type = dict["type"] as? String else { return .malformed }
    return .frame(type: type)
}

/// One outbound line: the fields plus `v`, as JSON, ending in `\n`. Nil when the
/// line would exceed the frame limit, so it never goes out.
func encodeOperatorFrame(_ fields: [String: Any]) -> Data? {
    var object = fields
    object["v"] = operatorProtocolVersion
    guard JSONSerialization.isValidJSONObject(object),
        var data = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys, .withoutEscapingSlashes])
    else { return nil }
    guard data.count <= operatorMaxFrameBytes else { return nil }
    data.append(0x0A)
    return data
}

// MARK: - Requests

/// Every request kind browxai sends. `approval` comes from a confirm hook or a
/// page prompt (`kind: "approval"`); the other four are `await_human`
/// (`kind: "human"`, by `humanKind`).
enum OperatorPromptKind: String, CaseIterable, Equatable {
    case approval, acknowledge, confirm, choose, input
}

enum OperatorDecision: String, CaseIterable, Equatable {
    case approve, deny, done, abort
}

/// Result of the app's sealed "Always allow" write on a rememberable desktop
/// prompt (RFC 0025 section 3.6; matches `OperatorRemember` in operator-protocol.ts).
enum OperatorRemember: String, CaseIterable, Equatable {
    case saved, failed
}

/// One request, as the app shows it. Every text field is untrusted: the agent or
/// a page wrote it, so a card renders it as data.
struct OperatorRequest: Equatable {
    let id: String
    let session: String
    let kind: OperatorPromptKind
    /// Approval only: the confirm hook or page policy name.
    let scope: String
    let tool: String
    let summary: String
    /// Human only.
    let prompt: String
    let choices: [String]
    /// The decisions the request accepts, from the frame.
    let answers: [OperatorDecision]
    /// The grant scopes the frame offers. Empty when no grant may ride.
    let grantScopes: [String]
    let truncated: Bool
    let omittedChoices: Int
    /// `expiresAt - createdAt`: how long browxai waits.
    let daemonTimeoutMs: UInt64
    /// Approval only: the app the prompt is about. For `native_desktop_app` the
    /// operator's own allowlist form; for `native_device_app` the bundle id or
    /// package name browxai resolved and checked for that shape. Empty when the
    /// frame has none, as from a browxai older than the field.
    var app: String = ""
    /// Approval only: the app's high-reach category from browxai's own table
    /// (`terminal`, `browser`, ...). Empty when the app is not on it.
    var category: String = ""
    /// Approval only: true when the daemon offers "Always allow" for this
    /// desktop prompt (RFC 0025 section 3.6). The app still hides it for
    /// unsigned, high-reach (in P5), or built-in-banned apps.
    var rememberable: Bool = false
    /// Approval only: true when the desktop session turns on web page reading
    /// (`BROWX_DESKTOP_AX_TREE_APPS`) for this app (RFC 0025 section 5.1).
    var axTree: Bool = false
    /// Approval only: true when background Accessibility input is enabled for
    /// this session (RFC 0025 section 5.1).
    var backgroundAx: Bool = false
    /// Input only: the frame asks for the typed text to be hidden, so the alert
    /// shows a secure field. A frame without the field, as from a browxai older
    /// than it, is false. The typed text is handled as a secret either way.
    var secret: Bool = false

    var promptClass: OperatorPromptClass {
        kind == .approval ? (operatorPageScopes.contains(scope) ? .page : .hook) : .human
    }

    /// A grant rides only when the frame offers one and the scope is not one a
    /// person answers every time.
    var grantAllowed: Bool {
        kind == .approval && !grantScopes.isEmpty && !operatorPersonOnlyScopes.contains(scope)
    }

    /// What a refusal says: `deny` where the request takes it, else `abort`.
    var refusal: OperatorDecision { operatorRefusalDecision(answers: answers.map(\.rawValue), kind: kind.rawValue) }
}

/// The fail-closed answer for a request, read from its own `answers` list so a
/// kind the app does not know still gets an answer browxai accepts.
func operatorRefusalDecision(answers: [String], kind: String?) -> OperatorDecision {
    if answers.contains("deny") { return .deny }
    if answers.contains("abort") { return .abort }
    return kind == "human" ? .abort : .deny
}

enum OperatorRequestParse: Equatable {
    case request(OperatorRequest)
    /// The request has an id the app can answer, and the app refuses it at once.
    /// `code` is a stable reason for the log, never a value from the frame.
    case refuse(id: String, decision: OperatorDecision, code: String)
    /// No usable id: nothing can be answered, so the frame is ignored.
    case ignore
}

private let maxIdChars = 128
/// The field caps in operator-frames.ts, in UTF-16 units. A frame over any of
/// them is refused. The prompt alerts cut what they show to these or less.
let operatorMaxNameChars = 128
/// `MAX_APP_CHARS`: a Windows `path:` identity can be long.
let operatorMaxAppChars = 512
let operatorMaxSummaryChars = 1_000
let operatorMaxPromptChars = 2_000
/// `MAX_CHOICES`: browxai sends at most this many and counts the rest in `omittedChoices`.
let operatorMaxChoices = 32
let operatorMaxChoiceChars = 100

private func boundedString(_ value: Any?, max: Int, allowEmpty: Bool = false) -> String? {
    guard let s = value as? String else { return nil }
    let n = operatorJSLength(s)
    guard n <= max, allowEmpty || n > 0 else { return nil }
    return s
}

/// Read a `request` frame. Anything the app cannot show as asked is refused
/// with the request's own refusal decision.
func parseOperatorRequest(_ f: [String: Any]) -> OperatorRequestParse {
    guard let id = boundedString(f["id"], max: maxIdChars),
        id.unicodeScalars.allSatisfy({ $0.value > 0x20 && $0.value < 0x7F })
    else { return .ignore }
    let kindText = f["kind"] as? String
    let answerTexts = (f["answers"] as? [Any])?.compactMap { $0 as? String } ?? []
    func refuse(_ code: String) -> OperatorRequestParse {
        .refuse(id: id, decision: operatorRefusalDecision(answers: answerTexts, kind: kindText), code: code)
    }
    guard kindText == "approval" || kindText == "human" else { return refuse("unknown-kind") }
    guard let session = boundedString(f["session"], max: operatorMaxNameChars, allowEmpty: true) else { return refuse("bad-session") }
    guard let created = operatorNumber(f["createdAt"]), let expires = operatorNumber(f["expiresAt"]),
        created.isFinite, expires.isFinite, expires > created, expires - created < 9.0e15
    else { return refuse("bad-timeout") }
    let timeout = UInt64((expires - created).rounded(.up))
    let answers = answerTexts.compactMap(OperatorDecision.init(rawValue:))
    guard answers.count == answerTexts.count, !answers.isEmpty else { return refuse("bad-answers") }
    let truncated = operatorBool(f["truncated"]) ?? false
    let omitted = operatorInteger(f["omittedChoices"]) ?? 0

    switch kindText {
    case "approval":
        guard answers == [.approve, .deny] else { return refuse("bad-answers") }
        guard let scope = boundedString(f["scope"], max: operatorMaxNameChars),
            let tool = boundedString(f["tool"], max: operatorMaxNameChars),
            let summary = boundedString(f["summary"], max: operatorMaxSummaryChars, allowEmpty: true)
        else { return refuse("bad-approval") }
        // `app` and `category` are optional. A frame that carries either in
        // another shape is refused, so nothing half-read reaches a prompt.
        var app = ""
        if let raw = f["app"] {
            guard let text = boundedString(raw, max: operatorMaxAppChars) else { return refuse("bad-app") }
            app = text
        }
        var category = ""
        if let raw = f["category"] {
            guard let text = boundedString(raw, max: operatorMaxNameChars) else { return refuse("bad-category") }
            category = text
        }
        var grantScopes: [String] = []
        if let raw = f["grantScopes"] {
            guard let list = raw as? [String], list.allSatisfy({ $0 == "session" || $0 == "workspace" }) else {
                return refuse("bad-grant-scopes")
            }
            grantScopes = list
        }
        var rememberable = false
        if let raw = f["rememberable"] {
            guard let flag = operatorBool(raw) else { return refuse("bad-rememberable") }
            rememberable = flag
        }
        var axTree = false
        if let raw = f["axTree"] {
            guard let flag = operatorBool(raw) else { return refuse("bad-ax-tree") }
            axTree = flag
        }
        var backgroundAx = false
        if let raw = f["backgroundAx"] {
            guard let flag = operatorBool(raw) else { return refuse("bad-background-ax") }
            backgroundAx = flag
        }
        return .request(OperatorRequest(
            id: id, session: session, kind: .approval, scope: scope, tool: tool, summary: summary,
            prompt: "", choices: [], answers: answers, grantScopes: grantScopes,
            truncated: truncated, omittedChoices: 0, daemonTimeoutMs: timeout, app: app, category: category,
            rememberable: rememberable, axTree: axTree, backgroundAx: backgroundAx))
    case "human":
        guard answers == [.done, .abort] else { return refuse("bad-answers") }
        guard let humanText = f["humanKind"] as? String, let kind = OperatorPromptKind(rawValue: humanText),
            kind != .approval
        else { return refuse("unknown-human-kind") }
        guard let prompt = boundedString(f["prompt"], max: operatorMaxPromptChars, allowEmpty: true) else { return refuse("bad-prompt") }
        var choices: [String] = []
        if let raw = f["choices"] {
            guard let list = raw as? [String], list.count <= operatorMaxChoices,
                list.allSatisfy({ operatorJSLength($0) <= operatorMaxChoiceChars })
            else { return refuse("bad-choices") }
            choices = list
        }
        if kind == .choose && choices.isEmpty { return refuse("no-choices") }
        // `secret` is optional. One in another shape is refused: read as false it
        // would put a secret in a plain field.
        var secret = false
        if let raw = f["secret"] {
            guard let flag = operatorBool(raw) else { return refuse("bad-secret") }
            secret = flag
        }
        return .request(OperatorRequest(
            id: id, session: session, kind: kind, scope: "", tool: "", summary: "",
            prompt: prompt, choices: choices, answers: answers, grantScopes: [],
            truncated: truncated, omittedChoices: max(0, omitted), daemonTimeoutMs: timeout,
            secret: kind == .input && secret))
    default:
        return refuse("unknown-kind")
    }
}

// MARK: - Answers

/// What a person said about the request on screen.
enum OperatorAnswerValue: Equatable {
    case none
    case bool(Bool)
    case index(Int)
    case text(String)
}

struct OperatorGrant: Equatable {
    let scope: String
    let ttlSeconds: Int
}

struct OperatorUIAnswer: Equatable {
    let decision: OperatorDecision
    var value: OperatorAnswerValue = .none
    var grant: OperatorGrant? = nil
    var remember: OperatorRemember? = nil
}

/// `AnswerRules` in operator-protocol.ts: what browxai will accept for one request.
struct OperatorAnswerRules: Equatable {
    let answers: [OperatorDecision]
    var humanKind: OperatorPromptKind? = nil
    var choiceCount: Int = 0
    var grantable: Bool = false
    var rememberable: Bool = false

    init(
        answers: [OperatorDecision],
        humanKind: OperatorPromptKind? = nil,
        choiceCount: Int = 0,
        grantable: Bool = false,
        rememberable: Bool = false
    ) {
        self.answers = answers
        self.humanKind = humanKind
        self.choiceCount = choiceCount
        self.grantable = grantable
        self.rememberable = rememberable
    }

    /// The rules browxai holds for `request`, with the app's grant policy on top.
    init(request: OperatorRequest) {
        answers = request.answers
        humanKind = request.kind == .approval ? nil : request.kind
        choiceCount = request.choices.count
        grantable = request.grantAllowed
        rememberable = request.kind == .approval && request.scope == "native_desktop_app" && request.rememberable
    }
}

enum OperatorAnswerCheck: Equatable {
    case ok(decision: OperatorDecision, hasValue: Bool, grant: OperatorGrant?, remember: OperatorRemember? = nil)
    case invalid(code: String)
}

/// `checkAnswer`, on the frame the app is about to send. The app sends only an
/// answer that passes, so browxai never leaves a request pending over an answer
/// it rejects.
func operatorCheckAnswer(_ rules: OperatorAnswerRules, frame: [String: Any]) -> OperatorAnswerCheck {
    guard let text = frame["decision"] as? String, let decision = OperatorDecision(rawValue: text),
        rules.answers.contains(decision)
    else { return .invalid(code: "invalid-answer") }
    let value = frame["value"]
    let valueOK: Bool
    if decision != .done || rules.humanKind == nil || rules.humanKind == .acknowledge {
        valueOK = value == nil
    } else {
        switch rules.humanKind {
        case .confirm?: valueOK = operatorBool(value) != nil
        case .choose?:
            if let i = operatorInteger(value) { valueOK = i >= 0 && i < rules.choiceCount } else { valueOK = false }
        default:
            if let s = value as? String { valueOK = operatorJSLength(s) <= operatorMaxInputChars } else { valueOK = false }
        }
    }
    guard valueOK else { return .invalid(code: "invalid-answer") }
    // RFC 0025 section 3.6: reject `remember` on a deny, on a request that did
    // not offer `rememberable`, and on any value outside `"saved" | "failed"`.
    var remember: OperatorRemember? = nil
    if let rawRemember = frame["remember"] {
        guard decision == .approve, rules.rememberable,
            let rememberText = rawRemember as? String,
            let parsed = OperatorRemember(rawValue: rememberText)
        else { return .invalid(code: "invalid-answer") }
        remember = parsed
    }
    guard let rawGrant = frame["grant"] else {
        return .ok(decision: decision, hasValue: value != nil, grant: nil, remember: remember)
    }
    guard decision == .approve, rules.grantable else { return .invalid(code: "grant-not-allowed") }
    guard let g = rawGrant as? [String: Any], let scope = g["scope"] as? String,
        scope == "session" || scope == "workspace",
        let ttl = operatorInteger(g["ttlSeconds"]), ttl >= 1, ttl <= operatorMaxGrantTTLSeconds
    else { return .invalid(code: "invalid-answer") }
    return .ok(decision: decision, hasValue: value != nil, grant: OperatorGrant(scope: scope, ttlSeconds: ttl), remember: remember)
}

/// The `answer` frame fields for a person's answer.
func operatorAnswerFields(id: String, _ answer: OperatorUIAnswer) -> [String: Any] {
    var fields: [String: Any] = ["type": "answer", "id": id, "decision": answer.decision.rawValue]
    switch answer.value {
    case .none: break
    case .bool(let b): fields["value"] = b
    case .index(let i): fields["value"] = i
    case .text(let s): fields["value"] = s
    }
    if let g = answer.grant { fields["grant"] = ["scope": g.scope, "ttlSeconds": g.ttlSeconds] }
    if let r = answer.remember { fields["remember"] = r.rawValue }
    return fields
}

/// The fields the app sends for a person's answer to `request`: a grant the
/// request may not carry is dropped, and an answer browxai would reject becomes
/// the request's refusal.
func operatorOutgoingAnswer(_ request: OperatorRequest, _ answer: OperatorUIAnswer) -> (fields: [String: Any], decision: OperatorDecision) {
    var sent = answer
    if !request.grantAllowed || sent.decision != .approve { sent.grant = nil }
    let fields = operatorAnswerFields(id: request.id, sent)
    switch operatorCheckAnswer(OperatorAnswerRules(request: request), frame: fields) {
    case .ok: return (fields, sent.decision)
    case .invalid:
        let refusal = request.refusal
        return (operatorAnswerFields(id: request.id, OperatorUIAnswer(decision: refusal)), refusal)
    }
}

// MARK: - Desktop live sets and open notices (RFC 0025 Slice P6)

/// File-derived desktop allow and permaban lists sent by the app to the daemon
/// after each verified sealed write (`desktop-lists`, RFC 0025 section 3.5 & P7).
struct OperatorDesktopLists: Equatable {
    let alwaysAllow: [String]
    let permaban: [String]
    /// Optional signer `teamId` bindings (`id -> "apple" | [A-Z0-9]{10}`) for
    /// entries in `alwaysAllow` so the daemon re-verifies signers on R4 opens.
    let alwaysAllowTeams: [String: String]

    init(
        alwaysAllow: [String],
        permaban: [String],
        alwaysAllowTeams: [String: String] = [:]
    ) {
        self.alwaysAllow = alwaysAllow
        self.permaban = permaban
        self.alwaysAllowTeams = alwaysAllowTeams
    }
}

/// How a saved Permanent Allow permitted an open or launch (rows R4 and R5).
enum OperatorDesktopOpenVia: String, CaseIterable, Equatable {
    case alwaysAllow = "always-allow"
    case alwaysAllowHighReach = "always-allow-high-reach"
}

/// Notification sent by the daemon on every R4 or R5 saved-allow open
/// (`desktop-open-notice`, RFC 0025 section 3.5).
struct OperatorDesktopOpenNotice: Equatable {
    let app: String
    let via: OperatorDesktopOpenVia
}

enum OperatorDesktopListsCheck: Equatable {
    case ok(OperatorDesktopLists)
    case invalid(code: String)
}

private let operatorDesktopListsAllowedKeys: Set<String> = [
    "v", "type", "alwaysAllow", "permaban", "alwaysAllowTeams",
]
private let operatorDesktopOpenNoticeAllowedKeys: Set<String> = ["v", "type", "app", "via"]

/// True when `s` contains any ASCII control character (0x00-0x1f or 0x7f).
func operatorHasControlChar(_ s: String) -> Bool {
    s.unicodeScalars.contains { $0.value < 0x20 || $0.value == 0x7F }
}

private enum DesktopIdListCheck {
    case ok([String])
    case invalid(String)
}

private func operatorCheckDesktopIdList(_ raw: Any?) -> DesktopIdListCheck {
    guard let array = raw as? [Any], array.count <= operatorMaxDesktopListEntries else {
        return .invalid("invalid-desktop-lists")
    }
    var out: [String] = []
    out.reserveCapacity(array.count)
    var seen = Set<String>()
    for item in array {
        guard let s = item as? String,
            !s.isEmpty,
            operatorJSLength(s) <= operatorMaxDesktopIdChars,
            !operatorHasControlChar(s),
            s.trimmingCharacters(in: .whitespacesAndNewlines) == s,
            isValidBundleId(s)
        else { return .invalid("invalid-desktop-lists") }
        if isBuiltInPermabanned(s) {
            return .invalid(isBrowxaiSelfBundleId(s) ? "self-app" : "built-in-ban")
        }
        let key = s.lowercased()
        guard seen.insert(key).inserted else { return .invalid("invalid-desktop-lists") }
        out.append(s)
    }
    return .ok(out)
}

/// Strictly validate a `desktop-lists` frame for macOS: exact keys, version 1,
/// bounded lists (<= 256), valid macOS bundle IDs (<= 1024 chars, no control
/// chars or padding), no duplicates within a list, and no built-in Permaban
/// seed or Browxai self-family entry in either list.
func operatorCheckDesktopLists(_ frame: [String: Any]) -> OperatorDesktopListsCheck {
    guard Set(frame.keys).isSubset(of: operatorDesktopListsAllowedKeys) else {
        return .invalid(code: "invalid-desktop-lists")
    }
    if let v = frame["v"], operatorNumber(v) != Double(operatorProtocolVersion) {
        return .invalid(code: "invalid-desktop-lists")
    }
    guard frame["type"] as? String == "desktop-lists" else {
        return .invalid(code: "invalid-desktop-lists")
    }
    let allow: [String]
    switch operatorCheckDesktopIdList(frame["alwaysAllow"]) {
    case .invalid(let code): return .invalid(code: code)
    case .ok(let list): allow = list
    }
    let ban: [String]
    switch operatorCheckDesktopIdList(frame["permaban"]) {
    case .invalid(let code): return .invalid(code: code)
    case .ok(let list): ban = list
    }
    var teams: [String: String] = [:]
    if let rawTeams = frame["alwaysAllowTeams"] {
        guard let dict = rawTeams as? [String: Any], dict.count <= operatorMaxDesktopListEntries else {
            return .invalid(code: "invalid-desktop-lists")
        }
        let allowLower = Set(allow.map { $0.lowercased() })
        var seenTeamKeys = Set<String>()
        for (rawId, rawTeam) in dict {
            guard !rawId.isEmpty,
                operatorJSLength(rawId) <= operatorMaxDesktopIdChars,
                !operatorHasControlChar(rawId),
                rawId.trimmingCharacters(in: .whitespacesAndNewlines) == rawId,
                isValidBundleId(rawId)
            else { return .invalid(code: "invalid-desktop-lists") }
            if isBuiltInPermabanned(rawId) {
                return .invalid(code: isBrowxaiSelfBundleId(rawId) ? "self-app" : "built-in-ban")
            }
            let lower = rawId.lowercased()
            guard allowLower.contains(lower),
                seenTeamKeys.insert(lower).inserted,
                let team = rawTeam as? String,
                isValidDesktopSignerTeamId(team)
            else { return .invalid(code: "invalid-desktop-lists") }
            teams[rawId] = team
        }
    }
    return .ok(OperatorDesktopLists(alwaysAllow: allow, permaban: ban, alwaysAllowTeams: teams))
}

/// Build validated `desktop-lists` wire fields, or nil if `lists` fails validation
/// so an invalid frame never leaves the app.
func operatorDesktopListsFields(_ lists: OperatorDesktopLists) -> [String: Any]? {
    var fields: [String: Any] = [
        "type": "desktop-lists",
        "alwaysAllow": lists.alwaysAllow,
        "permaban": lists.permaban,
    ]
    if !lists.alwaysAllowTeams.isEmpty {
        fields["alwaysAllowTeams"] = lists.alwaysAllowTeams
    }
    guard case .ok = operatorCheckDesktopLists(fields) else { return nil }
    return fields
}

/// Strictly parse and validate an inbound `desktop-open-notice` frame on macOS.
/// Rejects unknown keys, wrong version/type, control chars, padding, invalid
/// bundle IDs, built-in permabanned apps, and unknown `via` values.
func parseOperatorDesktopOpenNotice(_ frame: [String: Any]) -> OperatorDesktopOpenNotice? {
    guard Set(frame.keys).isSubset(of: operatorDesktopOpenNoticeAllowedKeys) else { return nil }
    if let v = frame["v"], operatorNumber(v) != Double(operatorProtocolVersion) { return nil }
    guard frame["type"] as? String == "desktop-open-notice" else { return nil }
    guard let app = frame["app"] as? String,
        !app.isEmpty,
        operatorJSLength(app) <= operatorMaxDesktopIdChars,
        !operatorHasControlChar(app),
        app.trimmingCharacters(in: .whitespacesAndNewlines) == app,
        isValidBundleId(app),
        !isBuiltInPermabanned(app)
    else { return nil }
    guard let rawVia = frame["via"] as? String,
        let via = OperatorDesktopOpenVia(rawValue: rawVia)
    else { return nil }
    return OperatorDesktopOpenNotice(app: app, via: via)
}
