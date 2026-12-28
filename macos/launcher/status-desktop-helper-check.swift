// Local self-check for the desktop helper's pure parts, part of
// status-model-check.swift. Not compiled into Browxai.app or the helper and not
// run in CI: the window list read rules (macos/desktop-helper/ax-read-model.swift)
// and serving several clients (macos/desktop-helper/serve-model.swift), with a
// fake serial queue, then with a real serial queue under many threads.

import AppKit
import Foundation

/// Holds submitted jobs until the test runs them.
final class FakeSerialWork: DesktopHelperSerialWork {
    private(set) var jobs: [() -> Void] = []
    func submit(_ job: @escaping () -> Void) { jobs.append(job) }
    func runNext() {
        guard !jobs.isEmpty else { return }
        jobs.removeFirst()()
    }
    func runAll() { while !jobs.isEmpty { runNext() } }
}

/// A real serial queue, for the many-threads case.
final class DispatchSerialWork: DesktopHelperSerialWork {
    private let queue = DispatchQueue(label: "status-model-check.serial-work")
    func submit(_ job: @escaping () -> Void) { queue.async(execute: job) }
}

extension StatusModelCheck {
    static func checkLaunchStarted() {
        func started(_ pid: Int32, _ before: Set<Int32>, _ at: Double?) -> Bool {
            launchStartedProcess(pid: pid, runningBefore: before, startedAt: at, openedAt: 1000)
        }
        check(started(7, [], 1000.5), "launch: a process begun after the open is started")
        check(started(7, [3], 1000), "launch: beside another instance, the new one is started")
        check(!started(7, [7], 1000.5), "launch: an instance already running is not started")
        check(!started(7, [], 999.9), "launch: a process older than the open is not started")
        check(!started(7, [], nil), "launch: an unknown start time is not started")
        check(processStartTime(pid: getpid()) != nil, "launch: the kernel start time reads")
    }

    static func checkDesktopHelperReads() {
        checkLaunchStarted()
        check(desktopAxErrorCode == "desktop-ax-error", "ax read: the refusal code")
        let named: [(AXError, String)] = [
            (.success, "kAXErrorSuccess"),
            (.failure, "kAXErrorFailure"),
            (.illegalArgument, "kAXErrorIllegalArgument"),
            (.invalidUIElement, "kAXErrorInvalidUIElement"),
            (.invalidUIElementObserver, "kAXErrorInvalidUIElementObserver"),
            (.cannotComplete, "kAXErrorCannotComplete"),
            (.attributeUnsupported, "kAXErrorAttributeUnsupported"),
            (.actionUnsupported, "kAXErrorActionUnsupported"),
            (.notificationUnsupported, "kAXErrorNotificationUnsupported"),
            (.notImplemented, "kAXErrorNotImplemented"),
            (.notificationAlreadyRegistered, "kAXErrorNotificationAlreadyRegistered"),
            (.notificationNotRegistered, "kAXErrorNotificationNotRegistered"),
            (.apiDisabled, "kAXErrorAPIDisabled"),
            (.noValue, "kAXErrorNoValue"),
            (.parameterizedAttributeUnsupported, "kAXErrorParameterizedAttributeUnsupported"),
            (.notEnoughPrecision, "kAXErrorNotEnoughPrecision"),
        ]
        for (err, name) in named {
            check(axErrorName(err.rawValue) == name, "ax read: \(name) is named from its raw value")
        }
        check(axErrorName(-1) == "AXError(-1)", "ax read: an unknown error keeps its number")

        // The window list: only a successful read of a list is a list.
        check(axWindowListOutcome(readError: 0, isElementList: true) == .list, "ax read: a read list is a list, empty or not")
        check(
            axWindowListOutcome(readError: 0, isElementList: false) == .axError(name: axUnexpectedValueName),
            "ax read: a value that is not a list refuses")
        let refused: [AXError] = [
            .cannotComplete, .apiDisabled, .notImplemented, .attributeUnsupported, .invalidUIElement,
            .illegalArgument, .failure, .noValue,
        ]
        for err in refused {
            for isList in [true, false] {
                check(
                    axWindowListOutcome(readError: err.rawValue, isElementList: isList)
                        == .axError(name: axErrorName(err.rawValue)),
                    "ax read: \(axErrorName(err.rawValue)) refuses (list \(isList))")
            }
        }

        // The focused and main windows join the list (a floating window the
        // AXWindows list leaves out, such as Little Arc).
        struct W: Equatable {
            let ax: String
            let cg: [UInt32]
        }
        let same: (W, W) -> Bool = { $0.ax == $1.ax || axSameSingleCandidate($0.cg, $1.cg) }
        let ok = AXError.success.rawValue
        let main1 = W(ax: "main", cg: [11])
        let other2 = W(ax: "other", cg: [12])
        let floating = W(ax: "little", cg: [13])
        func union(_ listed: [W]?, _ err: Int32, _ extras: [W]) -> [W]? {
            if case .windows(let w) = axWindowUnion(listed: listed, windowsError: err, extras: extras, isSame: same) { return w }
            return nil
        }
        func unionError(_ listed: [W]?, _ err: Int32, _ extras: [W]) -> String? {
            if case .axError(let name) = axWindowUnion(listed: listed, windowsError: err, extras: extras, isSame: same) { return name }
            return nil
        }
        check(union([main1, other2], ok, [floating]) == [main1, other2, floating], "window union: a focused window outside the list is added after it")
        check(union([main1, other2], ok, [other2]) == [main1, other2], "window union: a focused window already listed is not repeated")
        check(union([main1], ok, [W(ax: "same-cg", cg: [11])]) == [main1], "window union: one window server window is one window")
        check(union([main1], ok, [W(ax: "two-cg", cg: [11, 12])]).map { $0.count } == 2, "window union: an ambiguous candidate list is not a match")
        check(union([main1], ok, [floating, floating]) == [main1, floating], "window union: focused and main the same window is added once")
        check(union([main1], ok, [floating, other2]) == [main1, floating, other2], "window union: focused and main both added when both are left out")
        check(
            union(nil, AXError.cannotComplete.rawValue, [floating]) == [floating],
            "window union: the list read failed, the focused window read: list it, no refusal")
        check(
            unionError(nil, AXError.cannotComplete.rawValue, []) == "kAXErrorCannotComplete",
            "window union: both reads failed: refuse with the list's error")
        check(
            unionError(nil, ok, []) == axUnexpectedValueName,
            "window union: a list value of the wrong type and no focused window refuses")
        check(union([], ok, []) == [], "window union: no windows and no focused window is an empty list")
        check(axSameSingleCandidate([5], [5, 5]), "window union: one candidate named twice is still one")
        check(!axSameSingleCandidate([], []), "window union: no candidates is no match")

        // The single retry after a failed multiple read.
        check(!axShouldRetrySingly(multipleReadError: AXError.success.rawValue), "ax read: a successful multiple read is not retried")
        for err in [AXError.cannotComplete, .failure, .illegalArgument, .attributeUnsupported, .noValue] {
            check(axShouldRetrySingly(multipleReadError: err.rawValue), "ax read: \(axErrorName(err.rawValue)) retries one attribute at a time")
        }
        check(
            axContinueSingleRetries(lastError: AXError.cannotComplete.rawValue, elapsedSeconds: 0.01, timeoutSeconds: 2),
            "ax read: a quick cannot-complete keeps retrying")
        check(
            !axContinueSingleRetries(lastError: AXError.cannotComplete.rawValue, elapsedSeconds: 1.9, timeoutSeconds: 2),
            "ax read: a cannot-complete at the timeout stops the retries")
        check(
            axContinueSingleRetries(lastError: AXError.attributeUnsupported.rawValue, elapsedSeconds: 5, timeoutSeconds: 2),
            "ax read: a slow unsupported attribute keeps retrying")

        // The refusal text: the pid and the error name, nothing read from the app.
        let message = desktopAxErrorMessage(pid: 4242, errorName: "kAXErrorCannotComplete")
        check(
            message
                == "Accessibility could not read the windows of pid 4242 (kAXErrorCannotComplete). "
                + "The app may be busy, or may not expose its windows to Accessibility. "
                + "Retry; if it keeps failing, restart the desktop helper (Stop helper, then Start helper in Browxai.app).",
            "ax read: the refusal text")
    }

    static func checkDesktopHelperServe() {
        // The connection cap.
        check(desktopHelperMaxClients == 8, "serve: the cap is 8 connections")
        check(desktopHelperBusyCode == "desktop-helper-busy", "serve: the busy refusal code")
        check(desktopHelperBusyMessage().contains("8 connections"), "serve: the busy text names the cap")
        let table = DesktopHelperClientTable()
        var ids: [Int] = []
        for _ in 0..<8 { if let id = table.admit() { ids.append(id) } }
        check(ids.count == 8 && Set(ids).count == 8, "serve: 8 connections are admitted with distinct ids")
        check(table.count == 8, "serve: 8 are counted")
        check(table.admit() == nil, "serve: a ninth is refused")
        check(table.admit() == nil && table.count == 8, "serve: a tenth is refused and nothing is counted")
        table.release(ids[3])
        check(table.count == 7, "serve: a closed connection frees a place")
        let again = table.admit()
        check(again != nil && !ids.contains(again!), "serve: the freed place takes a new connection with a new id")
        check(table.admit() == nil, "serve: full again")
        table.release(ids[3])
        check(table.count == 8, "serve: releasing an id twice changes nothing")
        let small = DesktopHelperClientTable(limit: 1)
        check(small.admit() != nil && small.admit() == nil, "serve: the limit is the table's own")

        // The idle rule: no idle exit while a client is connected.
        check(desktopHelperIdleExitDue(.exitAfter(300), idleSeconds: 400, connectedClients: 0), "serve: idle with no client exits")
        check(!desktopHelperIdleExitDue(.exitAfter(300), idleSeconds: 400, connectedClients: 1), "serve: an idle connected client keeps it up")
        check(!desktopHelperIdleExitDue(.exitAfter(300), idleSeconds: 299, connectedClients: 0), "serve: below the limit stays")
        check(!desktopHelperIdleExitDue(.stayUp, idleSeconds: 1e9, connectedClients: 0), "serve: a managed helper never exits on idle")

        // Framing on one connection.
        var framer = WireLineFramer(maxBytes: 16)
        check(framer.append(Data("a\nbb\n".utf8)) == .lines([Data("a".utf8), Data("bb".utf8)]), "serve: two lines in one chunk")
        check(framer.append(Data("cc".utf8)) == .lines([]), "serve: a partial line waits")
        check(framer.append(Data("c\n\n".utf8)) == .lines([Data("ccc".utf8)]), "serve: a line across chunks, an empty line skipped")
        var exact = WireLineFramer(maxBytes: 4)
        check(exact.append(Data("abc\n".utf8)) == .lines([Data("abc".utf8)]), "serve: a frame at the limit passes")
        var over = WireLineFramer(maxBytes: 4)
        check(over.append(Data("abc".utf8)) == .lines([]), "serve: below the limit waits")
        check(over.append(Data("de".utf8)) == .overflow, "serve: unread bytes past the limit overflow")

        // The router with a fake serial queue: nothing runs until the queue
        // runs it, requests run in arrival order across connections, and each
        // reply goes back to the connection that asked.
        let fake = FakeSerialWork()
        var executed: [String] = []
        let router = DesktopHelperRequestRouter(work: fake) { line, caller in
            let text = String(decoding: line, as: UTF8.self)
            executed.append(text + (caller.role == .full ? "" : "@launcher") + "#\(caller.connection)")
            return DesktopHelperReply(response: Data(("re:" + text).utf8), closeAfter: text == "close")
        }
        var repliesA: [String] = []
        var repliesB: [String] = []
        var closesA: [Bool] = []
        router.submit(line: Data("a1".utf8), caller: DesktopHelperCaller(role: .full, connection: 1)) {
            repliesA.append(String(decoding: $0.response, as: UTF8.self))
            closesA.append($0.closeAfter)
        }
        router.submit(line: Data("b1".utf8), caller: DesktopHelperCaller(role: .launcherStatus, connection: 2)) { repliesB.append(String(decoding: $0.response, as: UTF8.self)) }
        check(executed.isEmpty && fake.jobs.count == 2, "serve: requests wait for the serial queue")
        fake.runNext()
        check(executed == ["a1#1"] && repliesA == ["re:a1"] && repliesB.isEmpty, "serve: the first request runs and answers its own connection")
        router.submit(line: Data("close".utf8), caller: DesktopHelperCaller(role: .full, connection: 1)) {
            repliesA.append(String(decoding: $0.response, as: UTF8.self))
            closesA.append($0.closeAfter)
        }
        fake.runAll()
        check(executed == ["a1#1", "b1@launcher#2", "close#1"], "serve: arrival order across connections, each with its own role and connection id")
        check(repliesA == ["re:a1", "re:close"] && repliesB == ["re:b1"], "serve: each reply goes to its own connection")
        check(closesA == [false, true], "serve: close ends only the connection that sent it")

        // A connection that sits idle submits nothing, so it never holds the
        // queue: another connection is answered at once.
        let idleTable = DesktopHelperClientTable()
        let idleClient = idleTable.admit()
        let busyClient = idleTable.admit()
        var answered = false
        router.submit(line: Data("permissions".utf8), caller: DesktopHelperCaller(role: .full, connection: 3)) { _ in answered = true }
        fake.runNext()
        check(idleClient != nil && busyClient != nil && answered && fake.jobs.isEmpty, "serve: a second client is answered while the first sits idle")

        // A real serial queue under 8 connection threads: one request body at a
        // time, every request answered, each connection's order kept.
        let lock = NSLock()
        var running = 0
        var maxRunning = 0
        var total = 0
        let realRouter = DesktopHelperRequestRouter(work: DispatchSerialWork()) { line, _ in
            lock.lock()
            running += 1
            maxRunning = max(maxRunning, running)
            lock.unlock()
            usleep(200)
            lock.lock()
            running -= 1
            total += 1
            lock.unlock()
            return DesktopHelperReply(response: line, closeAfter: false)
        }
        let group = DispatchGroup()
        var orderKept = [Bool](repeating: false, count: desktopHelperMaxClients)
        for client in 0..<desktopHelperMaxClients {
            group.enter()
            Thread {
                var got: [String] = []
                for n in 0..<25 {
                    let done = DispatchSemaphore(value: 0)
                    realRouter.submit(line: Data("\(client)-\(n)".utf8), caller: DesktopHelperCaller(role: .full, connection: client + 1)) { reply in
                        got.append(String(decoding: reply.response, as: UTF8.self))
                        done.signal()
                    }
                    done.wait()
                }
                lock.lock()
                orderKept[client] = got == (0..<25).map { "\(client)-\($0)" }
                lock.unlock()
                group.leave()
            }.start()
        }
        let finished = group.wait(timeout: .now() + 30) == .success
        lock.lock()
        let snapshot = (maxRunning, total, orderKept)
        lock.unlock()
        check(finished, "serve threads: every connection finished")
        check(snapshot.0 == 1, "serve threads: one request body at a time")
        check(snapshot.1 == desktopHelperMaxClients * 25, "serve threads: every request ran once")
        check(snapshot.2.allSatisfy { $0 }, "serve threads: each connection got its replies in order")

        // Strict allowlist for requestPermissions(kind:) (RFC 0024 Slice S12).
        check(
            launcherStatusAllowedMethods == ["hello", "close", "requestPermissions"],
            "peer auth: launcherStatusAllowedMethods stays strictly hello, close, requestPermissions")
        check(
            (try? parseRequestPermissionsKind([:])) == .some(nil),
            "requestPermissions kind: omitted key returns nil (request both)")
        check(
            (try? parseRequestPermissionsKind(["kind": "accessibility"])) == .some(.accessibility),
            "requestPermissions kind: accepts accessibility")
        check(
            (try? parseRequestPermissionsKind(["kind": "screenRecording"])) == .some(.screenRecording),
            "requestPermissions kind: accepts screenRecording")

        let invalidKindPayloads: [[String: Any]] = [
            ["kind": ""],
            ["kind": "both"],
            ["kind": "Accessibility"],
            ["kind": "screen-recording"],
            ["kind": "camera"],
            ["kind": NSNull()],
            ["kind": 1],
            ["kind": true],
            ["kind": ["accessibility"]],
            ["kind": ["value": "accessibility"]],
        ]
        for (idx, payload) in invalidKindPayloads.enumerated() {
            do {
                _ = try parseRequestPermissionsKind(payload)
                check(false, "requestPermissions kind: invalid payload #\(idx) must throw invalid params")
            } catch let err as HelperError {
                check(
                    err.rpcCode == rpcErrorInvalidParams && err.code == "desktop-helper-protocol-error",
                    "requestPermissions kind: invalid payload #\(idx) throws rpcErrorInvalidParams (-32602)")
            } catch {
                check(false, "requestPermissions kind: invalid payload #\(idx) threw unexpected error type")
            }
        }
    }
}
