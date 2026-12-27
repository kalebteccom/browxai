// Local self-check for the operator channel's access rules and IO
// (status-operator-access-model.swift, status-operator-io.swift), part of
// status-model-check.swift. Not compiled into Browxai.app and not run in
// CI. Everything runs against real directories under the per-user temporary
// directory and a real Unix socket, with a fake daemon client written here that
// speaks the real handshake and real frames. Two seams are faked: the clock (so
// timeouts run without waiting) and the peer inspector (so another user, a path
// outside the bundle and a bad signature can be had without being them). The
// real inspector is checked against this process over a socket pair.

import Darwin
import Foundation

/// A clock the test moves by hand.
final class OperatorFakeClock: OperatorClock {
    private let lock = NSLock()
    private var value: UInt64 = 1_000_000
    func nowMs() -> UInt64 {
        lock.lock()
        defer { lock.unlock() }
        return value
    }
    func advance(_ ms: UInt64) {
        lock.lock()
        value += ms
        lock.unlock()
    }
}

/// Facts the test chooses, for the next connection.
final class OperatorFakeInspector: OperatorPeerInspector {
    private let lock = NSLock()
    private var next: OperatorPeerFacts
    init(_ facts: OperatorPeerFacts) { next = facts }
    func set(_ facts: OperatorPeerFacts) {
        lock.lock()
        next = facts
        lock.unlock()
    }
    func facts(fd: Int32) -> OperatorPeerFacts {
        lock.lock()
        defer { lock.unlock() }
        return next
    }
}

/// What the server told its owner, in order.
final class OperatorNoticeLog {
    private let lock = NSLock()
    private var items: [OperatorServerNotice] = []
    func add(_ n: OperatorServerNotice) {
        lock.lock()
        items.append(n)
        lock.unlock()
    }
    var all: [OperatorServerNotice] {
        lock.lock()
        defer { lock.unlock() }
        return items
    }
    /// Wait up to 3 seconds for a notice that matches.
    func wait(_ match: (OperatorServerNotice) -> Bool) -> Bool {
        for _ in 0..<600 {
            if all.contains(where: match) { return true }
            usleep(5_000)
        }
        return false
    }
}

/// The node side of the channel, as browxai's OperatorLink speaks it.
final class OperatorFakeDaemon {
    private(set) var fd: Int32
    private var buffer = Data()

    init?(path: String) {
        fd = socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { return nil }
        var one: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &one, socklen_t(MemoryLayout<Int32>.size))
        var tv = timeval(tv_sec: 3, tv_usec: 0)
        setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))
        var addr = sockaddr_un()
        addr.sun_family = sa_family_t(AF_UNIX)
        addr.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
        let bytes = Array(path.utf8)
        withUnsafeMutableBytes(of: &addr.sun_path) { raw in
            for (i, b) in bytes.enumerated() { raw[i] = b }
            raw[bytes.count] = 0
        }
        let ok = withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) }
        }
        guard ok == 0 else {
            close(fd)
            return nil
        }
    }

    deinit { hangUp() }

    /// Close this end, once.
    func hangUp() {
        if fd >= 0 { close(fd) }
        fd = -1
    }

    func sendRaw(_ data: Data) {
        _ = data.withUnsafeBytes { write(fd, $0.baseAddress!, data.count) }
    }

    func send(_ fields: [String: Any]) {
        var object = fields
        if object["v"] == nil { object["v"] = 1 }
        var data = (try? JSONSerialization.data(withJSONObject: object)) ?? Data()
        data.append(0x0A)
        sendRaw(data)
    }

    /// The next frame, or nil at end of stream or after 3 seconds.
    func frame() -> [String: Any]? {
        while true {
            if let nl = buffer.firstIndex(of: 0x0A) {
                let line = buffer[buffer.startIndex..<nl]
                buffer = Data(buffer[buffer.index(after: nl)...])
                return operatorFrameObject(Data(line))
            }
            var chunk = [UInt8](repeating: 0, count: 8192)
            let n = read(fd, &chunk, chunk.count)
            if n <= 0 { return nil }
            buffer.append(contentsOf: chunk[0..<n])
        }
    }

    /// True when the app closed the connection within 3 seconds.
    func closedByPeer() -> Bool {
        var chunk = [UInt8](repeating: 0, count: 8192)
        while true {
            let n = read(fd, &chunk, chunk.count)
            if n == 0 { return true }
            if n < 0 { return errno == ECONNRESET }
        }
    }

    /// The whole handshake. `token` is what this node was started with.
    @discardableResult
    func handshake(token: String, sendAuthAnyway: Bool = false) -> (welcomeOK: Bool, ready: Bool) {
        let hello = generateOperatorNonce() ?? ""
        send(["type": "hello", "nonce": hello, "browxai": "0.0.0-check", "pid": Int(getpid())])
        guard let w = frame(), w["type"] as? String == "welcome", let d = w["nonce"] as? String else { return (false, false) }
        let expected = operatorHandshakeProof(token: token, role: .daemon, helloNonce: hello, daemonNonce: d)
        let welcomeOK = operatorProofMatches(expectedHex: expected, presented: w["proof"])
        guard welcomeOK || sendAuthAnyway else { return (false, false) }
        send(["type": "auth", "proof": operatorHandshakeProof(token: token, role: .browxai, helloNonce: hello, daemonNonce: d)])
        return (welcomeOK, frame()?["type"] as? String == "ready")
    }

    func request(_ fields: [String: Any]) { send(fields) }
}

extension StatusModelCheck {
    static func operatorTempRoot() -> String? {
        var buf = [CChar](repeating: 0, count: 1024)
        guard confstr(_CS_DARWIN_USER_TEMP_DIR, &buf, buf.count) > 0 else { return nil }
        var template = Array((String(cString: buf) + "bxop-XXXXXX").utf8CString)
        guard let made = mkdtemp(&template) else { return nil }
        return String(cString: made)
    }

    static func modeOf(_ path: String) -> mode_t? {
        var st = stat()
        return lstat(path, &st) == 0 ? st.st_mode : nil
    }

    static func checkOperatorIO() {
        checkOperatorAccessRules()
        guard let root = operatorTempRoot() else {
            check(false, "operator io: no per-user temp directory")
            return
        }
        defer { try? FileManager.default.removeItem(atPath: root) }
        var texts: [String] = []
        let token = generateOperatorToken() ?? ""
        check(operatorTokenIsWellFormed(token), "token: generated well formed")
        check(generateOperatorToken() != token, "token: a second one differs")
        texts += checkOperatorFiles(root: root, token: token)
        texts += checkOperatorServer(root: root, token: token)
        checkOperatorRealInspector()
        checkOperatorPeerLookup()
        for t in texts {
            check(!t.contains(token), "token: absent from \(t.prefix(40))")
            check(!t.contains(root), "path: absent from \(t.prefix(40))")
        }
        check(texts.count > 20, "token: the texts checked are many")
    }

    static func checkOperatorAccessRules() {
        let home = "/Users/someone"
        let paths = OperatorPaths.forHome(home)
        check(paths.directory == "/Users/someone/Library/Application Support/Browxai/operator", "paths: directory")
        check(paths.socket.hasSuffix("/operator/operator.sock") && paths.token.hasSuffix("/operator/operator.token"), "paths: file names")
        check(paths.socketPathFits, "paths: a usual home fits")
        check(!OperatorPaths.forHome("/Users/" + String(repeating: "n", count: 60)).socketPathFits, "paths: a very long home does not fit")
        check(!OperatorPaths(directory: "relative/dir").socketPathFits, "paths: a relative directory does not fit")

        check(operatorTokenBytes * 2 >= operatorMinTokenLength, "token: long enough for browxai")
        check(operatorTokenIsWellFormed(String(repeating: "a1", count: 16)), "token: 32 lower hex")
        check(!operatorTokenIsWellFormed(String(repeating: "A1", count: 16)), "token: upper case refused")
        check(!operatorTokenIsWellFormed(String(repeating: "a", count: 31)), "token: short refused")
        check(!operatorTokenIsWellFormed(String(repeating: "a", count: 34)), "token: long refused")

        check(operatorStartPlan(daemonRunning: false) == [.writeFreshToken, .replaceSocket], "rotation: no daemon yet")
        check(operatorStartPlan(daemonRunning: true) == [.writeFreshToken, .replaceSocket, .restartDaemon], "rotation: a running daemon restarts")
        check(operatorEventCallsForRestart(.peerLeftAfterWelcome), "rotation: a peer leaving after welcome holds another token")
        check(operatorEventCallsForRestart(.closed(.authFailed)), "rotation: a failed auth proof holds another token")
        check(!operatorEventCallsForRestart(.peerLeft) && !operatorEventCallsForRestart(.closed(.handshakeTimeout)), "rotation: other closes do not restart")

        let team = "ABCDE12345"
        let node = "/Applications/Browxai.app/Contents/Resources/node/bin/node"
        let expected = OperatorPeerExpectation(uid: 501, nodePath: node, appTeam: team)
        let good = OperatorPeerFacts(uid: 501, pid: 42, executablePath: node, signature: .satisfied)
        check(operatorPeerVerdict(good, expected: expected) == .accept(pid: 42), "peer: the bundled node is accepted")
        let table: [(OperatorPeerFacts, OperatorPeerExpectation, OperatorPeerRefusal, String)] = [
            (OperatorPeerFacts(uid: nil, pid: 42, executablePath: node, signature: .satisfied), expected, .uidUnreadable, "no uid"),
            (OperatorPeerFacts(uid: 502, pid: 42, executablePath: node, signature: .satisfied), expected, .otherUser, "another user"),
            (OperatorPeerFacts(uid: 501, pid: nil, executablePath: node, signature: .satisfied), expected, .pidUnreadable, "no pid"),
            (OperatorPeerFacts(uid: 501, pid: 0, executablePath: node, signature: .satisfied), expected, .pidUnreadable, "pid zero"),
            (OperatorPeerFacts(uid: 501, pid: 42, executablePath: nil, signature: .satisfied), expected, .pathUnreadable, "no path"),
            (OperatorPeerFacts(uid: 501, pid: 42, executablePath: "/usr/local/bin/node", signature: .satisfied), expected, .notBundledNode, "a node outside the bundle"),
            (OperatorPeerFacts(uid: 501, pid: 42, executablePath: node + "2", signature: .satisfied), expected, .notBundledNode, "a sibling path"),
            (good, OperatorPeerExpectation(uid: 501, nodePath: node, appTeam: nil), .appUnsigned, "an unsigned app"),
            (good, OperatorPeerExpectation(uid: 501, nodePath: node, appTeam: "not-a-team"), .appUnsigned, "a malformed team"),
            (OperatorPeerFacts(uid: 501, pid: 42, executablePath: node, signature: .notSatisfied), expected, .signatureMismatch, "a wrong signature"),
            (OperatorPeerFacts(uid: 501, pid: 42, executablePath: node, signature: .unchecked), expected, .signatureMismatch, "an unchecked signature"),
        ]
        for (facts, exp, refusal, name) in table {
            check(operatorPeerVerdict(facts, expected: exp) == .refuse(refusal), "peer: \(name) is refused")
        }
        check(operatorDaemonRequirement(team: team).hasPrefix("identifier \"com.kalebtec.browxai.node\" and anchor apple generic"), "peer: requirement names the node identifier")
        check(operatorDaemonRequirement(team: team).hasSuffix("certificate leaf[subject.OU] = ABCDE12345"), "peer: requirement pins the team")
    }

    /// Directory, token file and socket files. Returns every text it produced.
    static func checkOperatorFiles(root: String, token: String) -> [String] {
        var texts: [String] = []
        func note(_ r: Result<Void, OperatorIOError>) -> OperatorIOError? {
            if case .failure(let e) = r {
                texts += [e.code, e.message]
                return e
            }
            return nil
        }
        let paths = OperatorPaths(directory: root + "/a/operator")
        check(paths.socketPathFits, "files: the temp socket path fits")
        check(note(prepareOperatorDirectory(paths)) == nil, "files: a fresh directory is made")
        check(modeOf(paths.directory).map { $0 & 0o7777 } == 0o700, "files: the directory is 0700")
        check(modeOf(root + "/a").map { $0 & 0o7777 } == 0o700, "files: the parent made is 0700")
        chmod(paths.directory, 0o755)
        check(note(prepareOperatorDirectory(paths)) == nil && modeOf(paths.directory).map { $0 & 0o7777 } == 0o700, "files: a widened directory of ours goes back to 0700")

        check(note(writeOperatorToken(token, paths: paths)) == nil, "files: token written")
        let tokenMode = modeOf(paths.token)
        check(tokenMode.map { $0 & S_IFMT } == S_IFREG && tokenMode.map { $0 & 0o7777 } == 0o600, "files: token file mode 0600")
        check((try? String(contentsOfFile: paths.token, encoding: .utf8)) == token, "files: token file holds the token alone")
        if case .success(let read) = readOperatorToken(paths: paths) { check(read == token, "files: token read back") } else { check(false, "files: token read back") }
        let leftovers = (try? FileManager.default.contentsOfDirectory(atPath: paths.directory)) ?? []
        check(leftovers == [operatorTokenFileName], "files: no temp file is left")
        let second = generateOperatorToken() ?? ""
        check(note(writeOperatorToken(second, paths: paths)) == nil, "files: a new token replaces the old")
        if case .success(let read) = readOperatorToken(paths: paths) { check(read == second, "files: the new token is read") } else { check(false, "files: the new token is read") }
        check(note(writeOperatorToken("short", paths: paths)) == .tokenWriteFailed, "files: a malformed token is not written")
        chmod(paths.token, 0o644)
        if case .failure(let e) = readOperatorToken(paths: paths) { texts += [e.code, e.message]; check(e == .tokenUnreadable, "files: a 0644 token file is refused") } else { check(false, "files: a 0644 token file is refused") }
        chmod(paths.token, 0o600)
        unlink(paths.token)
        let elsewhere = root + "/elsewhere-token"
        FileManager.default.createFile(atPath: elsewhere, contents: Data(second.utf8), attributes: [.posixPermissions: 0o600])
        symlink(elsewhere, paths.token)
        if case .failure(let e) = readOperatorToken(paths: paths) { texts += [e.code, e.message]; check(e == .tokenUnreadable, "files: a linked token file is refused") } else { check(false, "files: a linked token file is refused") }
        check(note(writeOperatorToken(second, paths: paths)) == .tokenWriteFailed, "files: a token is not written over a link")
        unlink(paths.token)
        if case .failure(let e) = readOperatorToken(paths: paths) { texts += [e.code, e.message]; check(e == .tokenUnreadable, "files: a missing token file is refused") } else { check(false, "files: a missing token file is refused") }

        // Unsafe directories.
        let real = root + "/real"
        mkdir(real, 0o700)
        mkdir(root + "/b", 0o700)
        symlink(real, root + "/b/operator")
        check(note(prepareOperatorDirectory(OperatorPaths(directory: root + "/b/operator"))) == .unsafeDirectory, "unsafe: a linked directory is refused")
        mkdir(root + "/open", 0o700)
        chmod(root + "/open", 0o777)
        check(note(prepareOperatorDirectory(OperatorPaths(directory: root + "/open/operator"))) == .unsafeDirectory, "unsafe: a world-writable parent is refused")
        check(modeOf(root + "/open/operator") == nil, "unsafe: nothing is made below it")
        chmod(root + "/open", 0o700)
        mkdir(root + "/c", 0o700)
        FileManager.default.createFile(atPath: root + "/c/operator", contents: Data(), attributes: nil)
        check(note(prepareOperatorDirectory(OperatorPaths(directory: root + "/c/operator"))) == .unsafeDirectory, "unsafe: a file where the directory goes is refused")
        let long = OperatorPaths(directory: root + "/" + String(repeating: "d", count: 80))
        check(note(prepareOperatorDirectory(long)) == .pathTooLong, "unsafe: a socket path too long for sun_path")

        // Stale socket cleanup and an occupied path.
        let stalePaths = OperatorPaths(directory: root + "/s/operator")
        _ = prepareOperatorDirectory(stalePaths)
        let staleFd = socket(AF_UNIX, SOCK_STREAM, 0)
        var addr = sockaddr_un()
        addr.sun_family = sa_family_t(AF_UNIX)
        let bytes = Array(stalePaths.socket.utf8)
        withUnsafeMutableBytes(of: &addr.sun_path) { raw in
            for (i, b) in bytes.enumerated() { raw[i] = b }
        }
        _ = withUnsafePointer(to: &addr) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(staleFd, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) } }
        close(staleFd)
        check(modeOf(stalePaths.socket).map { $0 & S_IFMT } == S_IFSOCK, "stale: a dead socket is left behind")
        switch openOperatorListener(stalePaths) {
        case .success(let fd):
            check(modeOf(stalePaths.socket).map { $0 & 0o7777 } == 0o600, "stale: the new socket is 0600")
            check(OperatorFakeDaemon(path: stalePaths.socket) != nil, "stale: the new socket accepts")
            close(fd)
        case .failure(let e):
            texts += [e.code, e.message]
            check(false, "stale: a dead socket of ours is replaced")
        }
        unlink(stalePaths.socket)
        FileManager.default.createFile(atPath: stalePaths.socket, contents: Data("keep".utf8), attributes: nil)
        if case .failure(let e) = openOperatorListener(stalePaths) {
            texts += [e.code, e.message]
            check(e == .socketPathOccupied, "stale: a regular file at the socket path refuses")
        } else {
            check(false, "stale: a regular file at the socket path refuses")
        }
        check((try? String(contentsOfFile: stalePaths.socket, encoding: .utf8)) == "keep", "stale: the regular file is left alone")
        unlink(stalePaths.socket)
        symlink(real, stalePaths.socket)
        if case .failure(let e) = openOperatorListener(stalePaths) { check(e == .socketPathOccupied, "stale: a link at the socket path refuses") } else { check(false, "stale: a link at the socket path refuses") }
        unlink(stalePaths.socket)
        return texts
    }

    static func notices(_ log: OperatorNoticeLog) -> [String] { log.all.map { "\($0)" } }

    /// The server on a real socket, with the fake daemon on the other end.
    static func checkOperatorServer(root: String, token: String) -> [String] {
        let paths = OperatorPaths(directory: root + "/srv/operator")
        let node = "/Applications/Browxai.app/Contents/Resources/node/bin/node"
        let expected = OperatorPeerExpectation(uid: getuid(), nodePath: node, appTeam: "ABCDE12345")
        let good = OperatorPeerFacts(uid: getuid(), pid: getpid(), executablePath: node, signature: .satisfied)
        let inspector = OperatorFakeInspector(good)
        let clock = OperatorFakeClock()
        let log = OperatorNoticeLog()
        let server = OperatorServer(
            paths: paths, token: token, support: .everyKind, expectation: expected, inspector: inspector, clock: clock,
            notify: { log.add($0) })
        guard case .success = server.start() else {
            check(false, "server: starts")
            return []
        }
        _ = writeOperatorToken(token, paths: paths)
        let sockMode = modeOf(paths.socket)
        check(sockMode.map { $0 & S_IFMT } == S_IFSOCK && sockMode.map { $0 & 0o7777 } == 0o600, "server: the socket is 0600")

        // A good handshake.
        guard let d = OperatorFakeDaemon(path: paths.socket) else {
            check(false, "server: accepts a connection")
            server.stop()
            return notices(log)
        }
        let hs = d.handshake(token: token)
        check(hs.welcomeOK && hs.ready, "server: a good handshake reaches ready")
        check(log.wait { $0 == .event(.ready) }, "server: ready is reported")

        // A second connection while one is up.
        if let second = OperatorFakeDaemon(path: paths.socket) {
            check(second.closedByPeer(), "server: a second connection is closed at once")
            check(log.wait { $0 == .secondConnectionRefused }, "server: the second connection is reported")
        } else {
            check(false, "server: a second connection reaches accept")
        }

        // Every kind approved, denied, abandoned and timed out.
        let approve: [OperatorPromptKind: (OperatorUIAnswer, String)] = [
            .approval: (OperatorUIAnswer(decision: .approve), "approve"),
            .acknowledge: (OperatorUIAnswer(decision: .done), "done"),
            .confirm: (OperatorUIAnswer(decision: .done, value: .bool(true)), "done"),
            .choose: (OperatorUIAnswer(decision: .done, value: .index(0)), "done"),
            .input: (OperatorUIAnswer(decision: .done, value: .text("42")), "done"),
        ]
        var n = 0
        for kind in OperatorPromptKind.allCases {
            let refusal = kind == .approval ? "deny" : "abort"
            for outcome in ["approved", "denied", "abandoned", "timed out"] {
                n += 1
                let id = "req_\(kind.rawValue)_\(n)"
                d.request(opRequestFields(kind, id: id, timeoutMs: 60_000))
                let shown = log.wait {
                    if case .present(let r) = $0 { return r.id == id }
                    return false
                }
                check(shown, "server: \(kind.rawValue) \(outcome) is presented")
                switch outcome {
                case "approved":
                    let (answer, decision) = approve[kind]!
                    server.answer(id: id, answer)
                    let f = d.frame()
                    check(f?["id"] as? String == id && f?["decision"] as? String == decision, "server: \(kind.rawValue) approved reaches the daemon")
                case "denied":
                    server.answer(id: id, OperatorUIAnswer(decision: kind == .approval ? .deny : .abort))
                    let f = d.frame()
                    check(f?["id"] as? String == id && f?["decision"] as? String == refusal, "server: \(kind.rawValue) denied reaches the daemon")
                case "abandoned":
                    d.send(["type": "resolved", "id": id, "outcome": "aborted", "by": "browxai"])
                    check(log.wait { $0 == .dismiss(id: id, cause: .cancelled) }, "server: \(kind.rawValue) abandoned is dismissed")
                default:
                    clock.advance(60_000 + operatorPromptDeadlineGraceMs)
                    server.tick()
                    let f = d.frame()
                    check(f?["id"] as? String == id && f?["decision"] as? String == refusal, "server: \(kind.rawValue) timed out is refused")
                    check(log.wait { $0 == .dismiss(id: id, cause: .serverTimeout) }, "server: \(kind.rawValue) timed out is dismissed")
                }
            }
        }

        // An unknown kind and a full queue are refused at once, before any clock moves.
        var unknown = opRequestFields(.approval, id: "req_unknown")
        unknown["kind"] = "form"
        d.request(unknown)
        let refused = d.frame()
        check(refused?["id"] as? String == "req_unknown" && refused?["decision"] as? String == "deny", "server: an unknown kind is refused at once")
        for i in 0..<4 { d.request(opRequestFields(.approval, id: "req_page_\(i)", session: "busy", scope: "permission")) }
        d.request(opRequestFields(.approval, id: "req_page_4", session: "busy", scope: "permission"))
        let overflow = d.frame()
        check(overflow?["id"] as? String == "req_page_4" && overflow?["decision"] as? String == "deny", "server: queue overflow is refused at once")
        check(log.wait { $0 == .event(.refused(id: "req_page_4", code: "queue-full")) }, "server: the overflow is reported")

        // A truncated line mid-session is ignored, the connection stays.
        d.sendRaw(Data("{\"v\":1,\"type\":\"requ\n".utf8))
        d.send(["type": "resolved", "id": "req_page_0", "outcome": "aborted", "by": "browxai"])
        check(log.wait { $0 == .dismiss(id: "req_page_0", cause: .cancelled) }, "server: a truncated line is skipped and the next one read")
        check(log.wait {
            if case .present(let r) = $0 { return r.id == "req_page_1" }
            return false
        }, "server: the queue moves on")

        // The daemon drops mid-prompt.
        d.hangUp()
        check(log.wait { $0 == .dismiss(id: "req_page_1", cause: .disconnected) }, "server: a disconnect dismisses the prompt on screen")
        check(log.wait { $0 == .event(.peerLeft) }, "server: the disconnect is reported")

        func expectClosed(_ name: String, _ reason: OperatorCloseReason, _ body: (OperatorFakeDaemon) -> Void) {
            guard let c = OperatorFakeDaemon(path: paths.socket) else {
                check(false, "server: \(name) connects")
                return
            }
            body(c)
            check(c.closedByPeer(), "server: \(name) is closed")
            check(log.wait { $0 == .event(.closed(reason)) }, "server: \(name) is reported")
        }
        let wrong = generateOperatorToken() ?? ""
        expectClosed("a wrong token", .authFailed) { c in
            let r = c.handshake(token: wrong, sendAuthAnyway: true)
            check(!r.welcomeOK && !r.ready, "server: a wrong token fails both proofs")
        }
        expectClosed("a wrong version", .wrongVersion) { c in c.send(["v": 2, "type": "hello", "nonce": generateOperatorNonce() ?? ""]) }
        expectClosed("an oversized frame", .oversizedFrame) { c in
            c.handshake(token: token)
            c.sendRaw(Data(repeating: 0x61, count: operatorMaxFrameBytes + 2))
        }
        expectClosed("a silent peer", .handshakeTimeout) { _ in
            usleep(50_000)
            clock.advance(operatorHandshakeTimeoutMs)
            server.tick()
        }
        // A node with an older token leaves after the welcome, as browxai does.
        if let c = OperatorFakeDaemon(path: paths.socket) {
            _ = c.handshake(token: wrong)
            c.hangUp()
            check(log.wait { $0 == .event(.peerLeftAfterWelcome) }, "server: a peer leaving after welcome is reported")
        }
        // A truncated frame and a drop, then a clean connection.
        if let c = OperatorFakeDaemon(path: paths.socket) {
            c.sendRaw(Data("{\"v\":1,\"type\":\"hel".utf8))
            c.hangUp()
        }
        usleep(50_000)
        if let c = OperatorFakeDaemon(path: paths.socket) {
            check(c.handshake(token: token).ready, "server: a truncated frame and a drop leave the server ready for the next")
            c.hangUp()
        }
        usleep(50_000)

        // The peer seams.
        let refusals: [(OperatorPeerFacts, OperatorPeerRefusal, String)] = [
            (OperatorPeerFacts(uid: getuid() + 1, pid: getpid(), executablePath: node, signature: .satisfied), .otherUser, "another user"),
            (OperatorPeerFacts(uid: getuid(), pid: getpid(), executablePath: "/opt/homebrew/bin/node", signature: .unchecked), .notBundledNode, "a node outside the bundle"),
            (OperatorPeerFacts(uid: getuid(), pid: getpid(), executablePath: node, signature: .notSatisfied), .signatureMismatch, "an unsigned node"),
            (OperatorPeerFacts(uid: getuid(), pid: nil, executablePath: nil, signature: .unchecked), .pidUnreadable, "no pid"),
        ]
        for (facts, refusal, name) in refusals {
            inspector.set(facts)
            if let c = OperatorFakeDaemon(path: paths.socket) {
                check(c.closedByPeer(), "peer: \(name) is closed before any frame")
                check(log.wait { $0 == .peerRefused(refusal) }, "peer: \(name) is reported as \(refusal.rawValue)")
            } else {
                check(false, "peer: \(name) connects")
            }
        }
        inspector.set(good)

        // Stop refuses what is open and removes the files.
        if let c = OperatorFakeDaemon(path: paths.socket) {
            c.handshake(token: token)
            c.request(opRequestFields(.approval, id: "req_last", scope: "native_desktop_app"))
            _ = log.wait {
                if case .present(let r) = $0 { return r.id == "req_last" }
                return false
            }
            server.stop()
            let f = c.frame()
            check(f?["id"] as? String == "req_last" && f?["decision"] as? String == "deny", "stop: the open prompt is denied")
            check(c.closedByPeer(), "stop: the connection closes")
            check(log.wait { $0 == .dismiss(id: "req_last", cause: .shutdown) }, "stop: the prompt is dismissed")
        } else {
            server.stop()
            check(false, "stop: a last connection")
        }
        check(modeOf(paths.socket) == nil && modeOf(paths.token) == nil, "stop: the socket and the token file are gone")
        check(OperatorFakeDaemon(path: paths.socket) == nil, "stop: nothing listens")

        // A server that shows only desktop app opens refuses await_human at once.
        let deskLog = OperatorNoticeLog()
        let desk = OperatorServer(
            paths: paths, token: token, support: .desktopAppOpens, expectation: expected, inspector: inspector, clock: clock,
            notify: { deskLog.add($0) })
        if case .success = desk.start(), let c = OperatorFakeDaemon(path: paths.socket) {
            c.handshake(token: token)
            c.request(opRequestFields(.confirm, id: "req_h"))
            let f = c.frame()
            check(f?["id"] as? String == "req_h" && f?["decision"] as? String == "abort", "support: await_human is refused at once")
            c.request(opRequestFields(.approval, id: "req_d", scope: "native_desktop_app", grant: true))
            check(deskLog.wait {
                if case .present(let r) = $0 { return r.id == "req_d" && !r.grantAllowed }
                return false
            }, "support: a desktop app open is shown, with no grant")
            desk.answer(id: "req_d", OperatorUIAnswer(decision: .approve, grant: OperatorGrant(scope: "workspace", ttlSeconds: 600)))
            let a = c.frame()
            check(a?["decision"] as? String == "approve" && a?["grant"] == nil, "support: the approve goes out without the grant")
        } else {
            check(false, "support: the desktop-only server starts")
        }
        desk.stop()
        return notices(log) + notices(deskLog)
    }

    /// The real inspector, on a socket pair with this process at both ends.
    static func checkOperatorRealInspector() {
        var pair: [Int32] = [-1, -1]
        guard socketpair(AF_UNIX, SOCK_STREAM, 0, &pair) == 0 else {
            check(false, "real peer: socket pair")
            return
        }
        defer {
            close(pair[0])
            close(pair[1])
        }
        let me = Bundle.main.executablePath.flatMap(resolveRealPath) ?? ""
        let unsigned = OperatorSystemPeerInspector(expectation: OperatorPeerExpectation(uid: getuid(), nodePath: me, appTeam: nil))
        let facts = unsigned.facts(fd: pair[0])
        check(facts.uid == getuid(), "real peer: the uid is this user")
        check(facts.pid == getpid(), "real peer: the pid is this process")
        check(facts.executablePath == me && !me.isEmpty, "real peer: the path is this executable")
        check(facts.signature == .unchecked, "real peer: no team, no signature check")
        check(operatorPeerVerdict(facts, expected: unsigned.expectation) == .refuse(.appUnsigned), "real peer: an unsigned app refuses")
        let teamed = OperatorSystemPeerInspector(expectation: OperatorPeerExpectation(uid: getuid(), nodePath: me, appTeam: "ABCDE12345"))
        let signed = teamed.facts(fd: pair[0])
        check(signed.signature == .notSatisfied, "real peer: this process does not satisfy the node requirement")
        check(operatorPeerVerdict(signed, expected: teamed.expectation) == .refuse(.signatureMismatch), "real peer: so it is refused")
        let elsewhere = OperatorSystemPeerInspector(expectation: OperatorPeerExpectation(uid: getuid(), nodePath: "/nowhere/node", appTeam: "ABCDE12345"))
        let moved = elsewhere.facts(fd: pair[0])
        check(moved.signature == .unchecked && operatorPeerVerdict(moved, expected: elsewhere.expectation) == .refuse(.notBundledNode), "real peer: another path is refused before the signature")
        check(!OperatorSystemPeerInspector.processSatisfies(pid: getpid(), requirement: "this is not a requirement"), "real peer: a requirement that does not parse never passes")
        let notSocket = unsigned.facts(fd: -1)
        check(notSocket.uid == nil && notSocket.pid == nil, "real peer: a bad descriptor gives no facts")
        check(notSocket.lookup == .unavailable, "real peer: a bad descriptor has no lookup")

        // The audit token seam. This macOS knows LOCAL_PEERTOKEN, so the real
        // inspector reads pid, path and signature from the token.
        check(facts.lookup == .auditToken, "real peer: the audit token is used")
        var token = audit_token_t()
        var len = socklen_t(MemoryLayout<audit_token_t>.size)
        check(getsockopt(pair[0], SOL_LOCAL, LOCAL_PEERTOKEN, &token, &len) == 0 && audit_token_to_pid(token) == getpid(), "real peer: the token names this process")
        check(!OperatorSystemPeerInspector.processSatisfies(auditToken: token, requirement: operatorDaemonRequirement(team: "ABCDE12345")), "real peer: by token, this process does not satisfy the node requirement")
        check(OperatorSystemPeerInspector.processSatisfies(auditToken: token, requirement: "anchor apple") == OperatorSystemPeerInspector.processSatisfies(pid: getpid(), requirement: "anchor apple"), "real peer: the token and the pid name the same code")
        check(!OperatorSystemPeerInspector.processSatisfies(auditToken: audit_token_t(), requirement: "anchor apple"), "real peer: an empty token never passes")
        var stale = token
        stale.val.5 = 0
        check(!OperatorSystemPeerInspector.processSatisfies(auditToken: stale, requirement: "anchor apple"), "real peer: a token with no pid never passes")
    }

    /// Which lookup each getsockopt(LOCAL_PEERTOKEN) result leads to.
    static func checkOperatorPeerLookup() {
        check(operatorPeerLookup(peerTokenErrno: nil) == .auditToken, "lookup: the token when the call succeeds")
        check(operatorPeerLookup(peerTokenErrno: ENOPROTOOPT) == .pidFallback, "lookup: an unknown option falls back to the pid")
        check(operatorPeerLookup(peerTokenErrno: EOPNOTSUPP) == .pidFallback, "lookup: an unsupported option falls back to the pid")
        for (e, name) in [(EBADF, "EBADF"), (ENOTSOCK, "ENOTSOCK"), (EINVAL, "EINVAL"), (ENOTCONN, "ENOTCONN"), (EIO, "a short token")] {
            check(operatorPeerLookup(peerTokenErrno: e) == .unavailable, "lookup: \(name) refuses the peer")
        }
        let node = "/Applications/Browxai.app/Contents/Resources/node/bin/node"
        let expected = OperatorPeerExpectation(uid: 501, nodePath: node, appTeam: "ABCDE12345")
        let viaPid = OperatorPeerFacts(uid: 501, pid: 42, executablePath: node, signature: .satisfied, lookup: .pidFallback)
        check(operatorPeerVerdict(viaPid, expected: expected) == .accept(pid: 42), "lookup: the pid fallback holds to the same checks")
        let none = OperatorPeerFacts(uid: 501, pid: nil, executablePath: nil, signature: .unchecked, lookup: .unavailable)
        check(operatorPeerVerdict(none, expected: expected) == .refuse(.pidUnreadable), "lookup: no lookup is refused")
    }
}
