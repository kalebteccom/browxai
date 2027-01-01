// The operator channel's IO: the private directory, the token file, the
// listening socket, the peer checks and the one connection, all on a background
// queue so the main thread never waits on the socket. The rules are in
// status-operator-access-model.swift (P1 to P5, T1 to T5) and the protocol in
// status-operator-server-model.swift; this file only reads facts and moves
// bytes. Three seams make it testable: the clock, the peer inspector and the
// notice callback.
//
// No message here names the token, and none names a path.

import Darwin
import Foundation
import Security

struct OperatorIOError: Error, Equatable {
    /// Stable, for the log.
    let code: String
    /// For the person. Never a path, never the token.
    let message: String

    static let pathTooLong = OperatorIOError(
        code: "path-too-long", message: "The operator channel's socket path is too long for macOS, so the channel is off.")
    static let unsafeDirectory = OperatorIOError(
        code: "unsafe-directory",
        message: "The operator channel's folder is a link, belongs to another user, or sits in a folder other users can change, so the channel is off.")
    static let socketPathOccupied = OperatorIOError(
        code: "socket-path-occupied",
        message: "Something other than the app's own socket is where the operator channel's socket goes, so the channel is off.")
    static let socketFailed = OperatorIOError(code: "socket-failed", message: "The operator channel's socket could not be opened, so the channel is off.")
    static let randomFailed = OperatorIOError(code: "random-failed", message: "No secure random bytes were available, so the operator channel is off.")
    static let tokenWriteFailed = OperatorIOError(code: "token-write-failed", message: "The operator channel's token file could not be written, so the channel is off.")
    static let tokenUnreadable = OperatorIOError(
        code: "token-unreadable", message: "The operator channel's token file is missing or not safe to read, so the service starts without the channel.")
}

// MARK: - Random (T1)

private func secureRandomHex(_ count: Int) -> String? {
    var bytes = [UInt8](repeating: 0, count: count)
    guard SecRandomCopyBytes(kSecRandomDefault, count, &bytes) == errSecSuccess else { return nil }
    return operatorHex(bytes)
}

/// T1: a fresh 128-bit token as 32 lower-case hex digits.
func generateOperatorToken() -> String? { secureRandomHex(operatorTokenBytes) }

/// The app's handshake nonce, one per connection.
func generateOperatorNonce() -> String? { secureRandomHex(16) }

// MARK: - The private directory (T2)

private func lstatOf(_ path: String) -> stat? {
    var st = stat()
    return lstat(path, &st) == 0 ? st : nil
}

/// T2: make or check the private directory. Creates the application support
/// folder and the directory itself, one level each, at 0700, only below a
/// trusted chain. An existing directory of the user's own is brought back to
/// 0700; a link or another user's directory refuses.
func prepareOperatorDirectory(_ paths: OperatorPaths) -> Result<Void, OperatorIOError> {
    guard paths.socketPathFits else { return .failure(.pathTooLong) }
    let directory = paths.directory
    let parent = (directory as NSString).deletingLastPathComponent
    if lstatOf(parent) == nil {
        let grand = (parent as NSString).deletingLastPathComponent
        guard let realGrand = resolveRealPath(grand), directoryChainIsTrusted(startingAt: realGrand),
            mkdir(parent, 0o700) == 0 || errno == EEXIST
        else { return .failure(.unsafeDirectory) }
    }
    guard let parentInfo = lstatOf(parent), (parentInfo.st_mode & S_IFMT) == S_IFDIR,
        let realParent = resolveRealPath(parent), directoryChainIsTrusted(startingAt: realParent)
    else { return .failure(.unsafeDirectory) }
    if lstatOf(directory) == nil, mkdir(directory, 0o700) != 0, errno != EEXIST {
        return .failure(.unsafeDirectory)
    }
    guard let info = lstatOf(directory), (info.st_mode & S_IFMT) == S_IFDIR, info.st_uid == getuid() else {
        return .failure(.unsafeDirectory)
    }
    if info.st_mode & 0o7777 != 0o700, chmod(directory, 0o700) != 0 { return .failure(.unsafeDirectory) }
    guard let after = lstatOf(directory), (after.st_mode & S_IFMT) == S_IFDIR, after.st_mode & 0o7777 == 0o700,
        after.st_uid == getuid(), let realDirectory = resolveRealPath(directory),
        realDirectory == realParent + "/" + (directory as NSString).lastPathComponent
    else { return .failure(.unsafeDirectory) }
    return .success(())
}

// MARK: - The token file (T3)

private func writeAll(_ fd: Int32, _ bytes: [UInt8]) -> Bool {
    var offset = 0
    while offset < bytes.count {
        let n = bytes.withUnsafeBytes { write(fd, $0.baseAddress! + offset, bytes.count - offset) }
        if n < 0 {
            if errno == EINTR { continue }
            return false
        }
        offset += n
    }
    return true
}

/// T3: write the token to a new 0600 file in the private directory and rename it
/// into place, so a reader never sees half a token. Call after
/// `prepareOperatorDirectory`.
func writeOperatorToken(_ token: String, paths: OperatorPaths) -> Result<Void, OperatorIOError> {
    guard operatorTokenIsWellFormed(token), let suffix = generateOperatorNonce() else { return .failure(.tokenWriteFailed) }
    if let existing = lstatOf(paths.token), (existing.st_mode & S_IFMT) != S_IFREG || existing.st_uid != getuid() {
        return .failure(.tokenWriteFailed)
    }
    let temp = paths.directory + "/." + operatorTokenFileName + ".tmp-" + suffix
    let fd = open(temp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
    guard fd >= 0 else { return .failure(.tokenWriteFailed) }
    let ok = fchmod(fd, 0o600) == 0 && writeAll(fd, Array(token.utf8)) && fsync(fd) == 0
    close(fd)
    guard ok, rename(temp, paths.token) == 0 else {
        unlink(temp)
        return .failure(.tokenWriteFailed)
    }
    return .success(())
}

/// What the launcher `run` command reads before it execs node: the user's own
/// regular 0600 file, no link, holding a well-formed token and nothing else.
func readOperatorToken(paths: OperatorPaths) -> Result<String, OperatorIOError> {
    guard let st = lstatOf(paths.token), (st.st_mode & S_IFMT) == S_IFREG, st.st_uid == getuid(),
        st.st_mode & 0o7777 == 0o600, st.st_size == off_t(operatorTokenBytes * 2)
    else { return .failure(.tokenUnreadable) }
    let fd = open(paths.token, O_RDONLY | O_NOFOLLOW | O_CLOEXEC)
    guard fd >= 0 else { return .failure(.tokenUnreadable) }
    defer { close(fd) }
    var opened = stat()
    var buffer = [UInt8](repeating: 0, count: operatorTokenBytes * 2 + 1)
    guard fstat(fd, &opened) == 0, (opened.st_mode & S_IFMT) == S_IFREG, opened.st_uid == getuid(),
        opened.st_mode & 0o7777 == 0o600
    else { return .failure(.tokenUnreadable) }
    let n = read(fd, &buffer, buffer.count)
    guard n == operatorTokenBytes * 2 else { return .failure(.tokenUnreadable) }
    let token = String(decoding: buffer[0..<n], as: UTF8.self)
    return operatorTokenIsWellFormed(token) ? .success(token) : .failure(.tokenUnreadable)
}

/// Remove the socket and the token file when they are the user's own socket and
/// regular file. Anything else is left alone.
func removeOperatorFiles(_ paths: OperatorPaths) {
    if let st = lstatOf(paths.socket), (st.st_mode & S_IFMT) == S_IFSOCK, st.st_uid == getuid() { unlink(paths.socket) }
    if let st = lstatOf(paths.token), (st.st_mode & S_IFMT) == S_IFREG, st.st_uid == getuid() { unlink(paths.token) }
}

// MARK: - The listening socket (T4)

private func withSocketAddress<T>(_ path: String, _ body: (UnsafePointer<sockaddr>, socklen_t) -> T) -> T? {
    var addr = sockaddr_un()
    let bytes = Array(path.utf8)
    guard bytes.count < MemoryLayout.size(ofValue: addr.sun_path) else { return nil }
    addr.sun_family = sa_family_t(AF_UNIX)
    addr.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
    withUnsafeMutableBytes(of: &addr.sun_path) { raw in
        for (i, b) in bytes.enumerated() { raw[i] = b }
        raw[bytes.count] = 0
    }
    return withUnsafePointer(to: &addr) {
        $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { body($0, socklen_t(MemoryLayout<sockaddr_un>.size)) }
    }
}

private func setCloseOnExec(_ fd: Int32) { _ = fcntl(fd, F_SETFD, FD_CLOEXEC) }

private func setNonBlocking(_ fd: Int32) -> Bool {
    let flags = fcntl(fd, F_GETFL)
    return flags >= 0 && fcntl(fd, F_SETFL, flags | O_NONBLOCK) == 0
}

/// T4: a fresh socket at mode 0600. A stale entry at the path is unlinked only
/// when it is a socket the user owns. The directory is 0700, so nobody else can
/// reach the socket in the moment between `bind` and `chmod`.
func openOperatorListener(_ paths: OperatorPaths) -> Result<Int32, OperatorIOError> {
    guard paths.socketPathFits else { return .failure(.pathTooLong) }
    if let st = lstatOf(paths.socket) {
        guard (st.st_mode & S_IFMT) == S_IFSOCK, st.st_uid == getuid() else { return .failure(.socketPathOccupied) }
        guard unlink(paths.socket) == 0 else { return .failure(.socketPathOccupied) }
    } else if errno != ENOENT {
        return .failure(.socketPathOccupied)
    }
    let fd = socket(AF_UNIX, SOCK_STREAM, 0)
    guard fd >= 0 else { return .failure(.socketFailed) }
    setCloseOnExec(fd)
    let bound = withSocketAddress(paths.socket) { bind(fd, $0, $1) } ?? -1
    guard bound == 0, chmod(paths.socket, 0o600) == 0, listen(fd, 8) == 0, setNonBlocking(fd) else {
        close(fd)
        if bound == 0 { unlink(paths.socket) }
        return .failure(.socketFailed)
    }
    return .success(fd)
}

// MARK: - Seams

protocol OperatorClock: AnyObject {
    /// Milliseconds of a clock that never goes back.
    func nowMs() -> UInt64
}

final class OperatorMonotonicClock: OperatorClock {
    func nowMs() -> UInt64 { DispatchTime.now().uptimeNanoseconds / 1_000_000 }
}

protocol OperatorPeerInspector {
    func facts(fd: Int32) -> OperatorPeerFacts
}

/// The real calls: getpeereid, then the peer's audit token (LOCAL_PEERTOKEN)
/// with proc_pidpath_audittoken and the code signature of the process that
/// token names. On a macOS without that option, LOCAL_PEERPID with
/// proc_pidpath and the code signature at the pid (`operatorPeerLookup`).
struct OperatorSystemPeerInspector: OperatorPeerInspector {
    let expectation: OperatorPeerExpectation

    func facts(fd: Int32) -> OperatorPeerFacts {
        var euid: uid_t = 0
        var egid: gid_t = 0
        let uid: UInt32? = getpeereid(fd, &euid, &egid) == 0 ? euid : nil
        var token = audit_token_t()
        var tokenLen = socklen_t(MemoryLayout<audit_token_t>.size)
        let rc = getsockopt(fd, SOL_LOCAL, LOCAL_PEERTOKEN, &token, &tokenLen)
        let tokenErrno: Int32? = rc == 0 ? (tokenLen == socklen_t(MemoryLayout<audit_token_t>.size) ? nil : EIO) : errno
        let lookup = operatorPeerLookup(peerTokenErrno: tokenErrno)
        var buffer = [CChar](repeating: 0, count: 4 * Int(MAXPATHLEN))
        let pid: pid_t
        let n: Int32
        switch lookup {
        case .unavailable:
            return OperatorPeerFacts(uid: uid, pid: nil, executablePath: nil, signature: .unchecked, lookup: lookup)
        case .auditToken:
            pid = audit_token_to_pid(token)
            guard pid > 0 else {
                return OperatorPeerFacts(uid: uid, pid: nil, executablePath: nil, signature: .unchecked, lookup: lookup)
            }
            // Fails when the token's process has exited, even if its pid was reused.
            n = proc_pidpath_audittoken(&token, &buffer, UInt32(buffer.count))
        case .pidFallback:
            var peerPid: pid_t = 0
            var len = socklen_t(MemoryLayout<pid_t>.size)
            guard getsockopt(fd, SOL_LOCAL, LOCAL_PEERPID, &peerPid, &len) == 0, peerPid > 0 else {
                return OperatorPeerFacts(uid: uid, pid: nil, executablePath: nil, signature: .unchecked, lookup: lookup)
            }
            pid = peerPid
            n = proc_pidpath(pid, &buffer, UInt32(buffer.count))
        }
        let path = n > 0 ? resolveRealPath(String(cString: buffer)) : nil
        var signature = OperatorPeerSignature.unchecked
        if let path = path, path == expectation.nodePath, let team = expectation.appTeam, isAppleTeamID(team) {
            let requirement = operatorDaemonRequirement(team: team)
            let ok = lookup == .auditToken
                ? Self.processSatisfies(auditToken: token, requirement: requirement)
                : Self.processSatisfies(pid: pid, requirement: requirement)
            signature = ok ? .satisfied : .notSatisfied
        }
        return OperatorPeerFacts(uid: uid, pid: pid, executablePath: path, signature: signature, lookup: lookup)
    }

    static func processSatisfies(pid: pid_t, requirement text: String) -> Bool {
        guestSatisfies([kSecGuestAttributePid as String: NSNumber(value: pid)] as CFDictionary, requirement: text)
    }

    static func processSatisfies(auditToken: audit_token_t, requirement text: String) -> Bool {
        var token = auditToken
        let data = Data(bytes: &token, count: MemoryLayout<audit_token_t>.size)
        return guestSatisfies([kSecGuestAttributeAudit as String: data as CFData] as CFDictionary, requirement: text)
    }

    private static func guestSatisfies(_ attributes: CFDictionary, requirement text: String) -> Bool {
        var code: SecCode?
        guard SecCodeCopyGuestWithAttributes(nil, attributes, [], &code) == errSecSuccess, let code = code else { return false }
        var requirement: SecRequirement?
        guard SecRequirementCreateWithString(text as CFString, [], &requirement) == errSecSuccess,
            let requirement = requirement
        else { return false }
        return SecCodeCheckValidity(code, [], requirement) == errSecSuccess
    }
}

/// What the server tells its owner, on the server's queue. S3 hops to the main
/// thread to show or dismiss the alert.
enum OperatorServerNotice: Equatable {
    case present(OperatorRequest)
    case dismiss(id: String, cause: OperatorAbandonCause)
    case desktopOpenNotice(OperatorDesktopOpenNotice)
    case event(OperatorServerEvent)
    case peerRefused(OperatorPeerRefusal)
    case secondConnectionRefused
}

// MARK: - The server

final class OperatorServer {
    private let paths: OperatorPaths
    private let inspector: OperatorPeerInspector
    private let expectation: OperatorPeerExpectation
    private let clock: OperatorClock
    private let notify: (OperatorServerNotice) -> Void
    private let queue = DispatchQueue(label: "com.kalebtec.browxai.operator-server")
    private var machine: OperatorServerMachine
    private var listenSource: DispatchSourceRead?
    private var connection: Int32 = -1
    private var readSource: DispatchSourceRead?
    private var outbox = Data()
    private var closeWhenFlushed = false
    private var flushScheduled = false
    private var timer: DispatchSourceTimer?
    private static let maxOutbox = 1 << 20

    init(
        paths: OperatorPaths, token: String, support: OperatorPromptSupport,
        expectation: OperatorPeerExpectation, inspector: OperatorPeerInspector,
        clock: OperatorClock = OperatorMonotonicClock(), hardMaxMs: UInt64 = operatorPromptHardMaxMs,
        notify: @escaping (OperatorServerNotice) -> Void
    ) {
        self.paths = paths
        self.inspector = inspector
        self.expectation = expectation
        self.clock = clock
        self.notify = notify
        machine = OperatorServerMachine(token: token, support: support, hardMaxMs: hardMaxMs)
    }

    /// Make the directory and the socket and start accepting. The token file is
    /// written separately (`writeOperatorToken`), before the daemon is started.
    func start() -> Result<Void, OperatorIOError> {
        if case .failure(let e) = prepareOperatorDirectory(paths) { return .failure(e) }
        let fd: Int32
        switch openOperatorListener(paths) {
        case .failure(let e): return .failure(e)
        case .success(let opened): fd = opened
        }
        queue.sync {
            let source = DispatchSource.makeReadSource(fileDescriptor: fd, queue: queue)
            source.setEventHandler { [weak self] in self?.acceptAll(fd) }
            source.setCancelHandler { close(fd) }
            listenSource = source
            source.resume()
            let t = DispatchSource.makeTimerSource(queue: queue)
            t.setEventHandler { [weak self] in self?.runTimers() }
            t.schedule(deadline: .distantFuture)
            timer = t
            t.resume()
        }
        return .success(())
    }

    /// The person's answer to the prompt on screen.
    func answer(id: String, _ answer: OperatorUIAnswer) {
        queue.async { [self] in apply(machine.answer(id: id, answer, now: clock.nowMs())) }
    }

    /// Push verified file-derived desktop allow and permaban lists to the
    /// connected daemon. Returns true when queued onto a ready connection.
    @discardableResult
    func sendDesktopLists(_ lists: OperatorDesktopLists) -> Bool {
        queue.sync {
            let result = machine.sendDesktopLists(lists)
            if !result.effects.isEmpty { apply(result.effects) }
            return result.sent
        }
    }

    /// True when the daemon rejected a `desktop-lists` frame or a push failed
    /// while disconnected.
    var desktopListsOutOfSync: Bool {
        queue.sync { machine.desktopListsOutOfSync }
    }

    /// Run the timers now. The real clock schedules this itself; a test with a
    /// fake clock calls it after moving the clock.
    func tick() {
        queue.sync { runTimers() }
    }

    /// Wait for the queue to finish what it has.
    func drain() { queue.sync {} }

    /// Refuse what is open, close the connection and the listener, and remove
    /// the socket and the token file.
    func stop() {
        queue.sync {
            apply(machine.shutdown(now: clock.nowMs()))
            flush()
            closeConnection()
            listenSource?.cancel()
            listenSource = nil
            timer?.cancel()
            timer = nil
        }
        removeOperatorFiles(paths)
    }

    // MARK: On the queue

    private func runTimers() { apply(machine.tick(now: clock.nowMs())) }

    private func acceptAll(_ listener: Int32) {
        while true {
            let fd = accept(listener, nil, nil)
            if fd < 0 {
                if errno == EINTR { continue }
                return
            }
            setCloseOnExec(fd)
            var one: Int32 = 1
            setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &one, socklen_t(MemoryLayout<Int32>.size))
            if machine.hasConnection {
                close(fd)
                notify(.secondConnectionRefused)
                continue
            }
            switch operatorPeerVerdict(inspector.facts(fd: fd), expected: expectation) {
            case .refuse(let why):
                close(fd)
                notify(.peerRefused(why))
            case .accept(let pid):
                guard setNonBlocking(fd), let nonce = generateOperatorNonce() else {
                    close(fd)
                    continue
                }
                adopt(fd)
                apply(machine.connect(now: clock.nowMs(), peerPid: pid, nonce: nonce))
            }
        }
    }

    private func adopt(_ fd: Int32) {
        connection = fd
        outbox = Data()
        closeWhenFlushed = false
        let source = DispatchSource.makeReadSource(fileDescriptor: fd, queue: queue)
        source.setEventHandler { [weak self] in self?.readAvailable(fd) }
        source.setCancelHandler { close(fd) }
        readSource = source
        source.resume()
    }

    private func readAvailable(_ fd: Int32) {
        guard fd == connection else { return }
        var buffer = [UInt8](repeating: 0, count: 16 * 1024)
        while fd == connection {
            let n = read(fd, &buffer, buffer.count)
            if n > 0 {
                apply(machine.received(Data(buffer[0..<n]), now: clock.nowMs()))
                continue
            }
            if n < 0 && (errno == EINTR) { continue }
            if n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK) { return }
            // End of stream or a socket error: the peer is gone.
            peerGone()
            return
        }
    }

    private func apply(_ effects: [OperatorServerEffect]) {
        for effect in effects {
            switch effect {
            case .send(let line):
                guard connection >= 0 else { continue }
                outbox.append(line)
                if outbox.count > Self.maxOutbox {
                    peerGone()
                    return
                }
            case .close:
                closeWhenFlushed = true
            case .present(let request):
                notify(.present(request))
            case .dismiss(let id, let cause):
                notify(.dismiss(id: id, cause: cause))
            case .desktopOpenNotice(let notice):
                notify(.desktopOpenNotice(notice))
            case .event(let event):
                notify(.event(event))
            }
        }
        flush()
        reschedule()
    }

    private func flush() {
        while connection >= 0 && !outbox.isEmpty {
            let n = outbox.withUnsafeBytes { write(connection, $0.baseAddress!, outbox.count) }
            if n > 0 {
                outbox.removeFirst(n)
                continue
            }
            if n < 0 && errno == EINTR { continue }
            if n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK) {
                if !flushScheduled {
                    flushScheduled = true
                    queue.asyncAfter(deadline: .now() + .milliseconds(5)) { [weak self] in
                        guard let self = self else { return }
                        self.flushScheduled = false
                        self.flush()
                    }
                }
                return
            }
            peerGone()
            return
        }
        if closeWhenFlushed { closeConnection() }
    }

    /// Close first, so the effects of the drop write nothing to a dead socket.
    private func peerGone() {
        let effects = machine.disconnected(now: clock.nowMs())
        closeConnection()
        apply(effects)
    }

    private func closeConnection() {
        guard connection >= 0 else { return }
        connection = -1
        outbox = Data()
        closeWhenFlushed = false
        readSource?.cancel()
        readSource = nil
    }

    private func reschedule() {
        guard let timer = timer else { return }
        guard let deadline = machine.nextDeadline else {
            timer.schedule(deadline: .distantFuture)
            return
        }
        let now = clock.nowMs()
        let wait = deadline > now ? deadline - now : 0
        timer.schedule(deadline: .now() + .milliseconds(Int(min(wait, UInt64(Int32.max)))))
    }
}
