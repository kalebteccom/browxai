// How the desktop helper serves several clients at once, as plain parts the
// local self-check (macos/launcher/status-model-check.swift) drives with a fake
// serial queue: the connection cap, the request framing on one connection, the
// idle rule, and the router that puts every request on the one serial queue.
//
// The threads (main.swift): an acceptor polls the listening socket once a
// second, each admitted connection is read on its own thread, and every request
// runs on one serial queue, the main thread. The operator Stop latch, the window
// lock and every Accessibility and CGEvent call therefore stay single-threaded,
// as when the helper served one client at a time. A connection thread waits for
// its own request's reply and writes it on its own connection, so requests on
// one connection keep their order, and a client that sits idle holds only its
// own thread, never the queue.
//
// Foundation only, with peer-auth.swift and lifecycle.swift, so the helper
// (macOS 14 target) and the self-check (macOS 12 target) both compile it.

import Foundation

/// The most client connections served at once. One more is answered with
/// `desktop-helper-busy` and closed, so a peer cannot start threads without end.
let desktopHelperMaxClients = 8

/// The refusal a connection over the cap gets before it is closed.
let desktopHelperBusyCode = "desktop-helper-busy"

func desktopHelperBusyMessage(limit: Int = desktopHelperMaxClients) -> String {
    return "the desktop helper is already serving \(limit) connections; close one and retry."
}

/// A standalone helper exits on idle only while no client is connected: a
/// connected client that sits idle keeps it up, as when the accept loop blocked
/// on that client's reads.
func desktopHelperIdleExitDue(
    _ policy: DesktopHelperIdlePolicy,
    idleSeconds: TimeInterval,
    connectedClients: Int
) -> Bool {
    guard connectedClients == 0 else { return false }
    return desktopHelperShouldExitIdle(policy, idleSeconds: idleSeconds)
}

/// The connections being served. Called from the acceptor and the connection
/// threads, so it locks.
final class DesktopHelperClientTable {
    private let lock = NSLock()
    private let limit: Int
    private var active = Set<Int>()
    private var nextId = 1

    init(limit: Int = desktopHelperMaxClients) {
        self.limit = limit
    }

    /// A connection id, or nil when `limit` connections are already served.
    func admit() -> Int? {
        lock.lock()
        defer { lock.unlock() }
        guard active.count < limit else { return nil }
        let id = nextId
        nextId += 1
        active.insert(id)
        return id
    }

    func release(_ id: Int) {
        lock.lock()
        active.remove(id)
        lock.unlock()
    }

    var count: Int {
        lock.lock()
        defer { lock.unlock() }
        return active.count
    }
}

enum WireLineFramerOutput: Equatable {
    /// Complete, non-empty request lines, in order, without their newline.
    case lines([Data])
    /// The unread bytes passed the frame limit: answer once and close.
    case overflow
}

/// Splits one connection's bytes into request lines. The limit counts every
/// byte not yet taken as a line, checked as each chunk arrives, as before.
struct WireLineFramer {
    let maxBytes: Int
    private var buffer = Data()

    init(maxBytes: Int) {
        self.maxBytes = maxBytes
    }

    mutating func append(_ chunk: Data) -> WireLineFramerOutput {
        buffer.append(chunk)
        if buffer.count > maxBytes { return .overflow }
        var lines: [Data] = []
        while let newline = buffer.firstIndex(of: 0x0a) {
            let line = buffer.subdata(in: buffer.startIndex..<newline)
            buffer.removeSubrange(buffer.startIndex...newline)
            if !line.isEmpty { lines.append(line) }
        }
        return .lines(lines)
    }
}

/// Runs jobs one at a time, in the order they were submitted.
protocol DesktopHelperSerialWork: AnyObject {
    func submit(_ job: @escaping () -> Void)
}

/// The answer to one request line, and whether the connection closes after it.
struct DesktopHelperReply {
    let response: Data
    let closeAfter: Bool
}

/// The connection a request came in on: its peer role, and its id in the
/// client table, which the web tree restore keys on (ax-tree.swift).
struct DesktopHelperCaller: Equatable {
    let role: PeerRole
    let connection: Int
}

/// Puts each request on the serial queue and hands its reply back to the
/// connection that sent it. The request body (`execute`) only ever runs on the
/// queue.
final class DesktopHelperRequestRouter {
    private let work: DesktopHelperSerialWork
    private let execute: (Data, DesktopHelperCaller) -> DesktopHelperReply

    init(work: DesktopHelperSerialWork, execute: @escaping (Data, DesktopHelperCaller) -> DesktopHelperReply) {
        self.work = work
        self.execute = execute
    }

    func submit(line: Data, caller: DesktopHelperCaller, reply: @escaping (DesktopHelperReply) -> Void) {
        let execute = self.execute
        work.submit {
            reply(execute(line, caller))
        }
    }
}
