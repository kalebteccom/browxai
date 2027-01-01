// browxai-desktop-helper: macOS desktop accessibility, capture, guarded input and
// lifecycle helper (RFC 0016).
//
// Compiled with plain swiftc (no Package.swift, no Xcode project) at macOS 14.0 target:
//   swiftc -O -target arm64-apple-macos14.0 \
//     protocol.swift peer-auth.swift accessibility.swift capture.swift ax-action-model.swift \
//     ax-read-model.swift ax-secure-model.swift input.swift lifecycle.swift serve-model.swift \
//     ax-tree-journal.swift ax-tree.swift human-idle-model.swift held-mouse-model.swift ax-path-model.swift \
//     ax-toggle-model.swift mouse-drag-model.swift key-layout-model.swift \
//     main.swift \
//     -o browxai-desktop-helper
//
// Serves JSON-line requests over a private Unix domain socket (mode 0600 inside a 0700 dir).
// Up to 8 clients at once, each read on its own thread; every request runs on
// the main thread, one at a time (serve-model.swift).
// Default socket: ~/Library/Application Support/Browxai/run/desktop-helper.sock
// With `--managed` (Browxai.app, launchd, the browxai daemon) it stays up and exits
// cleanly when the operator Stop marker appears; see lifecycle.swift. Run by hand
// without it, it exits cleanly after 5 minutes of idle time. Every way out, and
// every connection that ends, restores the web accessibility tree flags it set;
// a start replays the journal a killed helper left (ax-tree.swift).

import ApplicationServices
import CoreGraphics
import Darwin
import Foundation

let helperVersion = "0.1.0"
let maxSocketPathBytes = 103

private let lifecycleLock = NSLock()
private var activeSocketPath: String? = nil
private var listenFd: Int32 = -1
private var shouldStop = false
private var lastActivityAt = CFAbsoluteTimeGetCurrent()
private let activityLock = NSLock()

private func isStopping() -> Bool {
    lifecycleLock.lock()
    defer { lifecycleLock.unlock() }
    return shouldStop
}

private func markStopping() {
    lifecycleLock.lock()
    shouldStop = true
    lifecycleLock.unlock()
}

private func setActiveSocketPath(_ path: String?) {
    lifecycleLock.lock()
    activeSocketPath = path
    lifecycleLock.unlock()
}

private func setListenFd(_ fd: Int32) {
    lifecycleLock.lock()
    listenFd = fd
    lifecycleLock.unlock()
}

private func currentListenFd() -> Int32 {
    lifecycleLock.lock()
    defer { lifecycleLock.unlock() }
    return listenFd
}
/// Set for a managed helper: the Stop marker path checked before every input or
/// mutating request, so a Stop lands before the 1 s watch timer fires.
private var managedStopMarker: String? = nil
private let mutatingMethods: Set<String> = [
    "launch", "quit", "focusWindow", "act", "setValue", "pointer", "keys", "text", "scroll",
    "axTreeEnable", "axTreeRestore", "axEnhancedEnable", "axEnhancedRestore",
]

private func touchActivity() {
    activityLock.lock()
    lastActivityAt = CFAbsoluteTimeGetCurrent()
    activityLock.unlock()
}

private func idleDuration() -> TimeInterval {
    activityLock.lock()
    let elapsed = CFAbsoluteTimeGetCurrent() - lastActivityAt
    activityLock.unlock()
    return elapsed
}

private func stderrLog(_ message: String) {
    FileHandle.standardError.write(Data(("browxai-desktop-helper: " + message + "\n").utf8))
}

private func defaultSocketPath() -> String {
    return NSHomeDirectory() + "/Library/Application Support/Browxai/run/desktop-helper.sock"
}

private func expandTilde(_ path: String) -> String {
    if path == "~" { return NSHomeDirectory() }
    if path.hasPrefix("~/") { return NSHomeDirectory() + String(path.dropFirst(1)) }
    return path
}

private func prepareSocketPath(_ path: String) -> Bool {
    guard path.hasPrefix("/") else {
        stderrLog("socket path must be absolute: \(path)")
        return false
    }
    guard path.utf8.count <= maxSocketPathBytes else {
        stderrLog("socket path exceeds macOS limit of \(maxSocketPathBytes) bytes: \(path)")
        return false
    }
    let directory = (path as NSString).deletingLastPathComponent
    var dirStat = stat()
    if lstat(directory, &dirStat) == 0 {
        guard (dirStat.st_mode & S_IFMT) == S_IFDIR else {
            stderrLog("socket parent is not a directory: \(directory)")
            return false
        }
        guard dirStat.st_uid == getuid() else {
            stderrLog("socket parent is not owned by current user: \(directory)")
            return false
        }
        if (dirStat.st_mode & 0o077) != 0 {
            if chmod(directory, 0o700) != 0 {
                stderrLog("could not tighten permissions on \(directory)")
                return false
            }
        }
    } else {
        do {
            try FileManager.default.createDirectory(
                atPath: directory,
                withIntermediateDirectories: true,
                attributes: [.posixPermissions: 0o700]
            )
        } catch {
            stderrLog("could not create \(directory): \(error.localizedDescription)")
            return false
        }
    }
    var sockStat = stat()
    if lstat(path, &sockStat) == 0 {
        guard (sockStat.st_mode & S_IFMT) == S_IFSOCK else {
            stderrLog("refusing to remove non-socket path: \(path)")
            return false
        }
        guard sockStat.st_uid == getuid() else {
            stderrLog("refusing to remove socket owned by another user: \(path)")
            return false
        }
        unlink(path)
    }
    return true
}

private func openListeningSocket(at path: String) -> Int32 {
    let prevMask = umask(0o077)
    defer { _ = umask(prevMask) }

    guard prepareSocketPath(path) else { return -1 }

    let fd = socket(AF_UNIX, SOCK_STREAM, 0)
    guard fd >= 0 else {
        stderrLog("socket() failed: \(String(cString: strerror(errno)))")
        return -1
    }

    var addr = sockaddr_un()
    addr.sun_family = sa_family_t(AF_UNIX)
    let bytes = Array(path.utf8CString)
    withUnsafeMutablePointer(to: &addr.sun_path) { ptr in
        ptr.withMemoryRebound(to: CChar.self, capacity: bytes.count) { dst in
            for i in 0..<bytes.count {
                dst[i] = bytes[i]
            }
        }
    }

    let addrLen = socklen_t(MemoryLayout<sockaddr_un>.size)
    let bound = withUnsafePointer(to: &addr) { ptr -> Int32 in
        ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sockPtr in
            bind(fd, sockPtr, addrLen)
        }
    }
    guard bound == 0 else {
        stderrLog("bind(\(path)) failed: \(String(cString: strerror(errno)))")
        close(fd)
        return -1
    }
    _ = chmod(path, 0o600)

    guard listen(fd, 8) == 0 else {
        stderrLog("listen() failed: \(String(cString: strerror(errno)))")
        close(fd)
        unlink(path)
        return -1
    }
    setActiveSocketPath(path)
    return fd
}

private func writeAll(fd: Int32, data: Data) -> Bool {
    return data.withUnsafeBytes { rawBuf in
        guard let base = rawBuf.baseAddress else { return true }
        var written = 0
        while written < data.count {
            let n = write(fd, base.advanced(by: written), data.count - written)
            if n <= 0 {
                if errno == EINTR { continue }
                return false
            }
            written += n
        }
        return true
    }
}

private func dispatchRequest(id: Int, method: String, params: [String: Any], caller: DesktopHelperCaller) -> Data {
    guard peerMayCall(role: caller.role, method: method) else {
        return encodeErr(
            id: id,
            code: "desktop-helper-peer-method-forbidden",
            message: "peer role is not allowed to call method '\(method)'"
        )
    }
    // G13: every mutating perform* calls requireNotStopped(), which this latch trips.
    if let marker = managedStopMarker, mutatingMethods.contains(method),
        desktopHelperStopMarkerPresent(at: marker)
    {
        triggerOperatorStop()
    }
    do {
        switch method {
        case "hello":
            let v = ProcessInfo.processInfo.operatingSystemVersion
            let osVer = "\(v.majorVersion).\(v.minorVersion).\(v.patchVersion)"
            let payload = WireHello(
                protocol: desktopProtocolVersion,
                helperVersion: helperVersion,
                platform: "macos",
                osVersion: osVer,
                permissions: WirePermissions(
                    accessibility: AXIsProcessTrusted(),
                    screenRecording: CGPreflightScreenCaptureAccess()
                ),
                stopped: isOperatorStopped(),
                features: [desktopFeatureAxTree, desktopFeatureAxEnhanced]
            )
            return encodeOk(id: id, result: payload)

        case "requestPermissions":
            let kind = try parseRequestPermissionsKind(params)
            let axTrusted: Bool
            let screenGranted: Bool
            switch kind {
            case nil:
                let promptOpts = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
                let promptedAx = AXIsProcessTrustedWithOptions(promptOpts)
                let promptedScreen = CGRequestScreenCaptureAccess()
                axTrusted = promptedAx || AXIsProcessTrusted()
                screenGranted = promptedScreen || CGPreflightScreenCaptureAccess()
            case .accessibility?:
                let promptOpts = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
                let promptedAx = AXIsProcessTrustedWithOptions(promptOpts)
                axTrusted = promptedAx || AXIsProcessTrusted()
                screenGranted = CGPreflightScreenCaptureAccess()
            case .screenRecording?:
                axTrusted = AXIsProcessTrusted()
                let promptedScreen = CGRequestScreenCaptureAccess()
                screenGranted = promptedScreen || CGPreflightScreenCaptureAccess()
            }
            let payload = WirePermissions(
                accessibility: axTrusted,
                screenRecording: screenGranted
            )
            return encodeOk(id: id, result: payload)

        case "apps":
            return encodeOk(id: id, result: listRunningApps())

        case "windows":
            let pid = Int32(try requireInt(params, "pid"))
            return encodeOk(id: id, result: try listWindows(pid: pid))

        case "tree":
            let pid = Int32(try requireInt(params, "pid"))
            let windowId = try requireString(params, "windowId")
            let budget = try parseBudget(params)
            return encodeOk(id: id, result: try readTree(pid: pid, windowId: windowId, budget: budget))

        case "find":
            guard let rawQuery = params["query"] as? [String: Any] else {
                throw HelperError(
                    code: "desktop-helper-protocol-error",
                    message: "missing 'query' parameter",
                    rpcCode: rpcErrorInvalidParams
                )
            }
            let pid = Int32(try requireInt(rawQuery, "pid"))
            let query = TreeQuery(
                pid: pid,
                windowId: optionalString(rawQuery, "windowId"),
                identifier: optionalString(rawQuery, "identifier"),
                role: optionalString(rawQuery, "role"),
                label: optionalString(rawQuery, "label")
            )
            return encodeOk(id: id, result: try findElements(query: query))

        case "frontmost":
            return encodeOk(id: id, result: readFrontmost())

        case "hitTest":
            guard let pt = params["point"] as? [String: Any] else {
                throw HelperError(
                    code: "desktop-helper-protocol-error",
                    message: "missing 'point' parameter",
                    rpcCode: rpcErrorInvalidParams
                )
            }
            let x = try requireDouble(pt, "x")
            let y = try requireDouble(pt, "y")
            return encodeOk(id: id, result: try hitTestPoint(x: x, y: y))

        case "humanIdleMs":
            return encodeOk(id: id, result: WireIdle(ms: readHumanIdleMs()))

        case "captureWindow":
            let windowId = try requireString(params, "windowId")
            return encodeOk(id: id, result: try captureWindowPng(windowId: windowId))

        case "launch":
            let identity = try requireString(params, "identity")
            return encodeOk(id: id, result: try performLaunch(identity: identity))

        case "quit":
            let identity = try requireString(params, "identity")
            let pid = params["pid"] == nil ? nil : Int32(try requireInt(params, "pid"))
            try performQuit(identity: identity, pid: pid)
            return encodeOkNull(id: id)

        case "focusWindow":
            let windowId = try requireString(params, "windowId")
            try performFocusWindow(windowId: windowId)
            return encodeOkNull(id: id)

        case "act":
            let path = try parseElementPath(params)
            let action = try requireString(params, "action")
            try performElementAction(path: path, action: action)
            return encodeOkNull(id: id)

        case "setValue":
            let path = try parseElementPath(params)
            let text = try requireString(params, "text")
            try performSetValue(path: path, text: text)
            return encodeOkNull(id: id)

        case "pointer":
            let target = try parseInputTarget(params)
            let event = try parsePointerEvent(params)
            try performPointer(target: target, event: event, connection: caller.connection)
            return encodeOkNull(id: id)

        case "keys":
            let target = try parseInputTarget(params)
            let chord = try parseKeyChord(params)
            try performKeys(target: target, chord: chord)
            return encodeOkNull(id: id)

        case "text":
            let target = try parseInputTarget(params)
            let text = try requireString(params, "text")
            return encodeOk(id: id, result: try performText(target: target, text: text))

        case "scroll":
            let target = try parseInputTarget(params)
            guard let at = params["at"] as? [String: Any] else {
                throw HelperError(
                    code: "desktop-helper-protocol-error",
                    message: "missing 'at' parameter",
                    rpcCode: rpcErrorInvalidParams
                )
            }
            let x = try requireDouble(at, "x")
            let y = try requireDouble(at, "y")
            let dx = try requireDouble(params, "dx")
            let dy = try requireDouble(params, "dy")
            try performScroll(target: target, x: x, y: y, dx: dx, dy: dy)
            return encodeOkNull(id: id)

        case "axTreeEnable":
            let pid = Int32(try requireInt(params, "pid"))
            return encodeOk(id: id, result: try performAxTreeEnable(pid: pid, connection: caller.connection))

        case "axTreeRestore":
            let pid = Int32(try requireInt(params, "pid"))
            try performAxTreeRestore(pid: pid, connection: caller.connection)
            return encodeOkNull(id: id)

        case "axEnhancedEnable":
            let pid = Int32(try requireInt(params, "pid"))
            return encodeOk(id: id, result: try performAxEnhancedEnable(pid: pid, connection: caller.connection))

        case "axEnhancedRestore":
            let pid = Int32(try requireInt(params, "pid"))
            try performAxEnhancedRestore(pid: pid, connection: caller.connection)
            return encodeOkNull(id: id)

        case "close":
            return encodeOkNull(id: id)

        default:
            return encodeErr(
                id: id,
                code: "desktop-helper-protocol-error",
                message: "unknown method '\(method)'",
                rpcCode: rpcErrorMethodNotFound
            )
        }
    } catch let err as HelperError {
        return encodeErr(
            id: id,
            code: err.code,
            message: err.message,
            rpcCode: err.rpcCode,
            sent: err.sent
        )
    } catch {
        return encodeErr(
            id: id,
            code: "desktop-helper-protocol-error",
            message: error.localizedDescription
        )
    }
}

private func handleLine(_ lineData: Data, caller: DesktopHelperCaller) -> DesktopHelperReply {
    guard let obj = try? JSONSerialization.jsonObject(with: lineData, options: []),
        let dict = obj as? [String: Any],
        (dict["jsonrpc"] as? String) == "2.0",
        let idNum = dict["id"] as? NSNumber,
        CFGetTypeID(idNum) != CFBooleanGetTypeID(),
        let method = dict["method"] as? String
    else {
        return DesktopHelperReply(
            response: encodeErr(
                id: 0,
                code: "desktop-helper-protocol-error",
                message: "malformed JSON-RPC 2.0 request",
                rpcCode: rpcErrorInvalidRequest
            ),
            closeAfter: false
        )
    }
    let id = idNum.intValue
    let params = (dict["params"] as? [String: Any]) ?? [:]
    let resp = dispatchRequest(id: id, method: method, params: params, caller: caller)
    return DesktopHelperReply(response: resp, closeAfter: method == "close")
}

/// The serial queue every request runs on: the main thread, which does
/// nothing else once the socket is open.
private final class MainThreadSerialWork: DesktopHelperSerialWork {
    private let condition = NSCondition()
    private var jobs: [() -> Void] = []

    func submit(_ job: @escaping () -> Void) {
        condition.lock()
        jobs.append(job)
        condition.signal()
        condition.unlock()
    }

    func runForever() -> Never {
        while true {
            condition.lock()
            while jobs.isEmpty { condition.wait() }
            let job = jobs.removeFirst()
            condition.unlock()
            job()
        }
    }
}

private let serialWork = MainThreadSerialWork()
private let requestRouter = DesktopHelperRequestRouter(work: serialWork, execute: handleLine)
private let clientTable = DesktopHelperClientTable()

/// Run one request on the serial queue and wait for its reply. Called on the
/// connection's own thread.
private func performOnSerialWork(_ line: Data, caller: DesktopHelperCaller) -> DesktopHelperReply {
    let done = DispatchSemaphore(value: 0)
    var reply: DesktopHelperReply? = nil
    requestRouter.submit(line: line, caller: caller) { result in
        reply = result
        done.signal()
    }
    done.wait()
    return reply!
}

/// One client connection, on its own thread: peer check, then read, frame,
/// run each request on the serial queue and write its reply, in order.
private func serveClient(fd: Int32, connectionId: Int, teamID: String?, allowUnsignedPeer: Bool) {
    defer {
        close(fd)
        // Whatever this connection turned on and did not restore goes back now,
        // after any request of it still on the queue.
        serialWork.submit { restoreAxTreeFlags(ownedBy: connectionId) }
        serialWork.submit { disconnectHeldMouseButtons(ownedBy: connectionId) }
        clientTable.release(connectionId)
        touchActivity()
    }
    guard let role = authorizePeer(fd: fd, teamID: teamID, allowUnsignedPeer: allowUnsignedPeer) else {
        return
    }
    let caller = DesktopHelperCaller(role: role, connection: connectionId)
    var framer = WireLineFramer(maxBytes: maxWireLineBytes)
    var readBuf = [UInt8](repeating: 0, count: 8192)
    while !isStopping() {
        let n = read(fd, &readBuf, readBuf.count)
        if n < 0 {
            if errno == EINTR { continue }
            return
        }
        if n == 0 { return }
        touchActivity()
        switch framer.append(Data(readBuf[0..<n])) {
        case .overflow:
            _ = writeAll(
                fd: fd,
                data: encodeErr(
                    id: 0,
                    code: "desktop-helper-protocol-error",
                    message: "request frame exceeded \(maxWireLineBytes) bytes"
                )
            )
            return
        case .lines(let lines):
            for line in lines {
                let reply = performOnSerialWork(line, caller: caller)
                if !writeAll(fd: fd, data: reply.response) { return }
                if reply.closeAfter { return }
            }
        }
    }
}

private func cleanupSocket() {
    let fdToClose: Int32
    let pathToUnlink: String?
    lifecycleLock.lock()
    fdToClose = listenFd
    listenFd = -1
    pathToUnlink = activeSocketPath
    activeSocketPath = nil
    lifecycleLock.unlock()

    if fdToClose >= 0 {
        close(fdToClose)
    }
    if let path = pathToUnlink {
        unlink(path)
    }
}

// MARK: - CLI entry point

var socketPathArg: String? = nil
var idleTimeoutArg: TimeInterval? = nil
var managed = false
var cliArgs = Array(CommandLine.arguments.dropFirst())
var i = 0
while i < cliArgs.count {
    let arg = cliArgs[i]
    switch arg {
    case "serve":
        i += 1
    case "--version", "-v", "version":
        print("browxai-desktop-helper \(helperVersion)")
        exit(0)
    case "--socket":
        guard i + 1 < cliArgs.count else {
            stderrLog("--socket requires a path")
            exit(2)
        }
        socketPathArg = cliArgs[i + 1]
        i += 2
    case "--idle-timeout":
        guard i + 1 < cliArgs.count, let secs = Double(cliArgs[i + 1]), secs > 0 else {
            stderrLog("--idle-timeout requires a positive number of seconds")
            exit(2)
        }
        idleTimeoutArg = secs
        i += 2
    case desktopHelperManagedFlag:
        managed = true
        i += 1
    default:
        stderrLog("unknown argument: \(arg)")
        exit(2)
    }
}

let env = ProcessInfo.processInfo.environment
let chosenSocket = expandTilde(
    socketPathArg
        ?? env["BROWX_DESKTOP_HELPER_SOCKET"].flatMap { $0.isEmpty ? nil : $0 }
        ?? defaultSocketPath()
)
let allowUnsigned = unsignedPeerOverride(env: env)
let idlePolicy = desktopHelperIdlePolicy(managed: managed, idleTimeout: idleTimeoutArg)
let stopMarker = desktopHelperStopMarkerPath(socketPath: chosenSocket)
if desktopHelperStartDecision(managed: managed, stopMarkerPresent: desktopHelperStopMarkerPresent(at: stopMarker))
    == .stayStopped
{
    // A clean exit, so launchd's KeepAlive(SuccessfulExit=false) leaves it down.
    stderrLog("stopped by the operator (\(stopMarker) exists); start it from Browxai.app")
    exit(0)
}
let selfTeam = ownTeamIdentifier()

signal(SIGPIPE, SIG_IGN)
let sigQueue = DispatchQueue(label: "com.kalebtec.browxai.desktop-helper.signals")
let termSrc = DispatchSource.makeSignalSource(signal: SIGTERM, queue: sigQueue)
let intSrc = DispatchSource.makeSignalSource(signal: SIGINT, queue: sigQueue)
signal(SIGTERM, SIG_IGN)
signal(SIGINT, SIG_IGN)
for src in [termSrc, intSrc] {
    src.setEventHandler {
        markStopping()
        triggerOperatorStop()
        restoreAllAxTreeFlags()
        cleanupSocket()
        exit(0)
    }
    src.resume()
}

// A managed helper watches for the operator Stop marker on its own timer, so a
// Stop lands within a second even while a long request holds the serial queue.
// G13: refuse input first, then exit cleanly.
var stopMarkerWatch: DispatchSourceTimer? = nil
if managed {
    managedStopMarker = stopMarker
    let watch = DispatchSource.makeTimerSource(queue: sigQueue)
    watch.schedule(deadline: .now() + 1, repeating: 1)
    watch.setEventHandler {
        guard desktopHelperStopMarkerPresent(at: stopMarker) else { return }
        triggerOperatorStop()
        stderrLog("operator Stop (\(stopMarker)), exiting")
        markStopping()
        restoreAllAxTreeFlags()
        cleanupSocket()
        exit(0)
    }
    watch.resume()
    stopMarkerWatch = watch
}

let openedListenFd = openListeningSocket(at: chosenSocket)
guard openedListenFd >= 0 else {
    exit(1)
}
setListenFd(openedListenFd)
// The socket's directory now exists and is private: put back any web tree
// flag a killed helper left on, before the first client.
replayAxTreeJournal(at: axTreeJournalPath(socketPath: chosenSocket))

touchActivity()

/// Leave through the serial queue, after the request that is running.
private func exitAfterRunningWork() {
    serialWork.submit {
        restoreAllAxTreeFlags()
        cleanupSocket()
        exit(0)
    }
}

// The acceptor polls accept() with a 1-second timeout so a standalone helper's
// idle timer exits cleanly once no client is connected.
let acceptor = Thread {
    while !isStopping() {
        let fd = currentListenFd()
        guard fd >= 0 else { break }
        var pfd = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
        let ready = poll(&pfd, 1, 1000)
        if ready < 0 {
            if errno == EINTR { continue }
            break
        }
        if ready == 0 {
            if desktopHelperIdleExitDue(idlePolicy, idleSeconds: idleDuration(), connectedClients: clientTable.count) {
                stderrLog("idle timeout reached, exiting")
                break
            }
            continue
        }
        let clientFd = accept(fd, nil, nil)
        if clientFd < 0 { continue }
        touchActivity()
        guard let connectionId = clientTable.admit() else {
            _ = writeAll(
                fd: clientFd,
                data: encodeErr(id: 0, code: desktopHelperBusyCode, message: desktopHelperBusyMessage())
            )
            close(clientFd)
            continue
        }
        let connection = Thread {
            serveClient(fd: clientFd, connectionId: connectionId, teamID: selfTeam, allowUnsignedPeer: allowUnsigned)
        }
        connection.name = "desktop-helper.client.\(connectionId)"
        connection.start()
    }
    exitAfterRunningWork()
}
acceptor.name = "desktop-helper.acceptor"
acceptor.start()

serialWork.runForever()
