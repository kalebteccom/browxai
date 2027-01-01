// Blocking read-only probes and shared low-level transport helpers for the
// Browxai.app menu bar status item (S1 + S2).
//
// Every probe runs off the main thread with a hard deadline so the menu bar
// never hangs. No shell is invoked: launchctl uses fixed argv, the helper probe
// speaks JSON-RPC 2.0 directly over AF_UNIX with POSIX socket safety checks,
// and signature/node info reads local metadata only.

import Darwin
import Foundation
import Security
import ServiceManagement

private let helperSocketFileName = "desktop-helper.sock"
private let maxHelperResponseBytes = 64 * 1024

// MARK: - Bounded /bin/launchctl runner

private let maxLaunchctlOutputBytes = 1_000_000

private func drainPipeNonBlocking(
    fd: Int32,
    into buffer: inout Data,
    limit: Int,
    scratch: inout [UInt8]
) -> (open: Bool, truncated: Bool) {
    var truncated = false
    while true {
        let n = scratch.withUnsafeMutableBytes { raw -> Int in
            guard let base = raw.baseAddress else { return -1 }
            return read(fd, base, raw.count)
        }
        if n > 0 {
            if buffer.count < limit {
                let take = min(n, limit - buffer.count)
                buffer.append(contentsOf: scratch[0..<take])
                if take < n { truncated = true }
            } else {
                truncated = true
            }
            continue
        }
        if n == 0 {
            return (false, truncated)
        }
        if errno == EINTR { continue }
        if errno == EAGAIN || errno == EWOULDBLOCK {
            return (true, truncated)
        }
        return (false, truncated)
    }
}

struct LaunchctlResult {
    let exitCode: Int32
    let stdout: String
    let stderr: String
    let timedOut: Bool
}

/// Run `/bin/launchctl` with fixed arguments (no shell) and a hard deadline
/// with SIGTERM -> SIGKILL escalation. Reads stdout/stderr synchronously via
/// non-blocking `poll()` + bounded buffers so there are no unsynchronized
/// cross-thread reads or leaked reader tasks, and always closes read handles.
func runLaunchctl(arguments: [String], timeoutSec: TimeInterval = 2.0) -> LaunchctlResult {
    let proc = Process()
    proc.executableURL = URL(fileURLWithPath: "/bin/launchctl")
    proc.arguments = arguments
    let outPipe = Pipe()
    let errPipe = Pipe()
    let outHandle = outPipe.fileHandleForReading
    let errHandle = errPipe.fileHandleForReading
    defer {
        try? outHandle.close()
        try? errHandle.close()
    }
    proc.standardOutput = outPipe
    proc.standardError = errPipe

    let done = DispatchSemaphore(value: 0)
    proc.terminationHandler = { _ in
        done.signal()
    }

    do {
        try proc.run()
    } catch {
        return LaunchctlResult(
            exitCode: -1,
            stdout: "",
            stderr: "launchctl unavailable: \(error.localizedDescription)",
            timedOut: false
        )
    }

    let outFd = outHandle.fileDescriptor
    let errFd = errHandle.fileDescriptor
    for fd in [outFd, errFd] where fd >= 0 {
        let flags = fcntl(fd, F_GETFL, 0)
        if flags >= 0 {
            _ = fcntl(fd, F_SETFL, flags | O_NONBLOCK)
        }
    }

    let deadline = CFAbsoluteTimeGetCurrent() + timeoutSec
    var exitDrainDeadline: TimeInterval? = nil
    var exited = false
    var outOpen = outFd >= 0
    var errOpen = errFd >= 0
    var outData = Data()
    var errData = Data()
    var outTruncated = false
    var errTruncated = false
    var scratch = [UInt8](repeating: 0, count: 4096)

    while outOpen || errOpen {
        if !exited && done.wait(timeout: .now()) == .success {
            exited = true
            exitDrainDeadline = min(deadline, CFAbsoluteTimeGetCurrent() + 0.3)
        }
        let activeDeadline = exitDrainDeadline ?? deadline
        let remaining = activeDeadline - CFAbsoluteTimeGetCurrent()
        if remaining <= 0 { break }

        var pfds: [pollfd] = []
        if outOpen { pfds.append(pollfd(fd: outFd, events: Int16(POLLIN), revents: 0)) }
        if errOpen { pfds.append(pollfd(fd: errFd, events: Int16(POLLIN), revents: 0)) }

        let maxSliceMs: Double = exited ? remaining * 1000.0 : min(remaining * 1000.0, 50.0)
        let waitMs = Int32(max(1.0, min(maxSliceMs, Double(Int32.max))))
        let ready = pfds.withUnsafeMutableBufferPointer { buf in
            poll(buf.baseAddress, nfds_t(buf.count), waitMs)
        }
        if ready < 0 {
            if errno == EINTR { continue }
            break
        }
        if ready == 0 {
            continue
        }
        for pfd in pfds {
            let events = pfd.revents
            if (events & Int16(POLLNVAL)) != 0 {
                if pfd.fd == outFd { outOpen = false }
                if pfd.fd == errFd { errOpen = false }
                continue
            }
            if (events & Int16(POLLIN | POLLHUP | POLLERR)) != 0 {
                if pfd.fd == outFd {
                    let res = drainPipeNonBlocking(
                        fd: outFd, into: &outData, limit: maxLaunchctlOutputBytes, scratch: &scratch
                    )
                    outOpen = res.open
                    outTruncated = outTruncated || res.truncated
                } else if pfd.fd == errFd {
                    let res = drainPipeNonBlocking(
                        fd: errFd, into: &errData, limit: maxLaunchctlOutputBytes, scratch: &scratch
                    )
                    errOpen = res.open
                    errTruncated = errTruncated || res.truncated
                }
            }
        }
    }

    let waitResult: DispatchTimeoutResult
    if exited {
        waitResult = .success
    } else {
        let remaining = max(0.0, deadline - CFAbsoluteTimeGetCurrent())
        waitResult = done.wait(timeout: .now() + remaining)
    }
    if waitResult == .timedOut {
        proc.terminate()
        if done.wait(timeout: .now() + 0.3) == .timedOut {
            let pid = proc.processIdentifier
            if pid > 0 {
                _ = kill(pid, SIGKILL)
            }
            _ = done.wait(timeout: .now() + 0.2)
        }
        return LaunchctlResult(exitCode: -1, stdout: "", stderr: "launchctl timed out", timedOut: true)
    }

    if outOpen {
        let res = drainPipeNonBlocking(
            fd: outFd, into: &outData, limit: maxLaunchctlOutputBytes, scratch: &scratch
        )
        outTruncated = outTruncated || res.truncated
    }
    if errOpen {
        let res = drainPipeNonBlocking(
            fd: errFd, into: &errData, limit: maxLaunchctlOutputBytes, scratch: &scratch
        )
        errTruncated = errTruncated || res.truncated
    }

    let stdout = outTruncated
        ? String(decoding: outData, as: UTF8.self)
        : (String(data: outData, encoding: .utf8) ?? "")
    let stderr = errTruncated
        ? String(decoding: errData, as: UTF8.self)
        : (String(data: errData, encoding: .utf8) ?? "")
    return LaunchctlResult(
        exitCode: proc.terminationStatus,
        stdout: stdout,
        stderr: stderr,
        timedOut: false
    )
}

// MARK: - Daemon probe (`launchctl print`)

func probeDaemonStatus(label: String = pinnedAgentLabel, timeoutSec: TimeInterval = 1.5) -> DaemonState {
    guard let args = launchctlPrintArgs(uid: getuid(), label: label) else {
        return .unknown("unexpected agent label")
    }
    let res = runLaunchctl(arguments: args, timeoutSec: timeoutSec)
    if res.timedOut {
        return .unknown("launchctl timed out")
    }
    if res.exitCode == -1 {
        return .unknown("launchctl unavailable")
    }
    return parseLaunchctlPrint(exitCode: res.exitCode, stdout: res.stdout, stderr: res.stderr)
}

// MARK: - Login item status (SMAppService on macOS 13+)

func probeLoginItemState(plistName: String = pinnedAgentPlistName) -> LoginItemState {
    guard plistName == pinnedAgentPlistName else {
        return .unknown("unexpected agent plist")
    }
    guard #available(macOS 13.0, *) else {
        return .unsupportedMacOS12
    }
    let service = SMAppService.agent(plistName: plistName)
    switch service.status {
    case .enabled:
        return .enabled
    case .requiresApproval:
        return .requiresApproval
    case .notRegistered:
        return .notRegistered
    case .notFound:
        return .notFound
    @unknown default:
        return .unknown("status \(service.status.rawValue)")
    }
}

// MARK: - Shared POSIX AF_UNIX JSON-RPC helper client

func resolveDesktopHelperSocketPath() -> String {
    if let raw = ProcessInfo.processInfo.environment["BROWX_DESKTOP_HELPER_SOCKET"],
        !raw.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    {
        return expandTilde(raw.trimmingCharacters(in: .whitespacesAndNewlines))
    }
    return NSHomeDirectory() + "/Library/Application Support/\(appSupportDirName)/run/\(helperSocketFileName)"
}

private func waitForSocketReady(fd: Int32, events: Int16, deadline: TimeInterval) -> Bool {
    var pfd = pollfd(fd: fd, events: events, revents: 0)
    while true {
        let remaining = deadline - CFAbsoluteTimeGetCurrent()
        if remaining <= 0 { return false }
        let remainingMs = Int32(max(1.0, remaining * 1000.0))
        pfd.revents = 0
        let rc = poll(&pfd, 1, remainingMs)
        if rc > 0 { return (pfd.revents & (events | Int16(POLLHUP) | Int16(POLLERR))) != 0 }
        if rc == 0 { return false }
        if errno == EINTR { continue }
        return false
    }
}

enum HelperSocketCallResult {
    case response(Data)
    case notRunning
    case failed(String)
}

/// Verify POSIX socket/parent safety (`checkPosixSocketSafety` parity), connect to
/// the helper socket, send one JSON-RPC 2.0 line, and read one response line within `timeoutSec`.
/// `onPeerPid` gets the kernel's pid for the process that accepted the
/// connection (LOCAL_PEERPID), when it can be read.
func sendDesktopHelperRPC(
    socketPath: String,
    requestLine: String,
    timeoutSec: TimeInterval = 1.0,
    onPeerPid: ((pid_t) -> Void)? = nil
) -> HelperSocketCallResult {
    guard socketPath.hasPrefix("/") else {
        return .failed("socket path is not safe: path is not absolute")
    }
    guard socketPath.utf8.count <= maxSocketPathBytes else {
        return .failed("socket path is not safe: path exceeds \(maxSocketPathBytes) bytes")
    }

    let uid = getuid()
    let parentDir = (socketPath as NSString).deletingLastPathComponent
    var parentStat = stat()
    if lstat(parentDir, &parentStat) != 0 {
        return errno == ENOENT
            ? .notRunning
            : .failed("socket path is not safe: cannot stat parent directory")
    }
    guard (parentStat.st_mode & S_IFMT) == S_IFDIR else {
        return .failed("socket path is not safe: parent is not a plain directory")
    }
    guard parentStat.st_uid == uid else {
        return .failed("socket path is not safe: parent directory owned by another user")
    }
    guard (parentStat.st_mode & 0o077) == 0 else {
        return .failed("socket path is not safe: parent directory accessible to group or others")
    }

    var st = stat()
    if lstat(socketPath, &st) != 0 {
        return errno == ENOENT
            ? .notRunning
            : .failed("socket path is not safe: cannot stat socket")
    }
    guard (st.st_mode & S_IFMT) == S_IFSOCK else {
        return .failed("socket path is not safe: path is not a socket")
    }
    guard st.st_uid == uid else {
        return .failed("socket path is not safe: socket owned by another user")
    }
    guard (st.st_mode & 0o077) == 0 else {
        return .failed("socket path is not safe: socket accessible to group or others")
    }

    let fd = socket(AF_UNIX, SOCK_STREAM, 0)
    guard fd >= 0 else {
        return .failed("socket create failed")
    }
    defer { close(fd) }

    var noSigPipe: Int32 = 1
    _ = setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &noSigPipe, socklen_t(MemoryLayout<Int32>.size))

    let flags = fcntl(fd, F_GETFL, 0)
    if flags >= 0 {
        _ = fcntl(fd, F_SETFL, flags | O_NONBLOCK)
    }

    let deadline = CFAbsoluteTimeGetCurrent() + timeoutSec

    var addr = sockaddr_un()
    addr.sun_family = sa_family_t(AF_UNIX)
    let pathBytes = Array(socketPath.utf8CString)
    withUnsafeMutablePointer(to: &addr.sun_path) { ptr in
        ptr.withMemoryRebound(to: CChar.self, capacity: pathBytes.count) { dst in
            for i in 0..<pathBytes.count {
                dst[i] = pathBytes[i]
            }
        }
    }

    let addrLen = socklen_t(MemoryLayout<sockaddr_un>.size)
    let connectRC = withUnsafePointer(to: &addr) { ptr -> Int32 in
        ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sockPtr in
            connect(fd, sockPtr, addrLen)
        }
    }
    if connectRC != 0 {
        let err = errno
        if err == EINPROGRESS {
            guard waitForSocketReady(fd: fd, events: Int16(POLLOUT), deadline: deadline) else {
                return .failed("connect timed out")
            }
            var soErr: Int32 = 0
            var soLen = socklen_t(MemoryLayout<Int32>.size)
            _ = getsockopt(fd, SOL_SOCKET, SO_ERROR, &soErr, &soLen)
            if soErr != 0 {
                return (soErr == ECONNREFUSED || soErr == ENOENT)
                    ? .notRunning : .failed("connect error \(soErr)")
            }
        } else if err == ECONNREFUSED || err == ENOENT {
            return .notRunning
        } else {
            return .failed("connect error \(err)")
        }
    }

    if let onPeerPid = onPeerPid {
        var peerPid: pid_t = 0
        var pidLen = socklen_t(MemoryLayout<pid_t>.size)
        if getsockopt(fd, SOL_LOCAL, LOCAL_PEERPID, &peerPid, &pidLen) == 0, peerPid > 0 {
            onPeerPid(peerPid)
        }
    }

    let request = Data(requestLine.utf8)
    var sent = 0
    while sent < request.count {
        guard waitForSocketReady(fd: fd, events: Int16(POLLOUT), deadline: deadline) else {
            return .failed("write timed out")
        }
        let n = request.withUnsafeBytes { raw -> Int in
            guard let base = raw.baseAddress else { return 0 }
            return write(fd, base.advanced(by: sent), request.count - sent)
        }
        if n > 0 {
            sent += n
        } else if n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR) {
            continue
        } else {
            return .failed("peer closed on write")
        }
    }

    var response = Data()
    var chunk = [UInt8](repeating: 0, count: 4096)
    while true {
        guard waitForSocketReady(fd: fd, events: Int16(POLLIN), deadline: deadline) else {
            return .failed("helper timed out")
        }
        let n = read(fd, &chunk, chunk.count)
        if n > 0 {
            let nlIndex = chunk[0..<n].firstIndex(of: 0x0a)
            let takeCount = nlIndex ?? n
            if response.count + takeCount > maxHelperResponseBytes {
                return .failed("helper response too large")
            }
            response.append(contentsOf: chunk[0..<takeCount])
            if nlIndex != nil {
                break
            }
        } else if n == 0 {
            if response.isEmpty {
                return .failed("peer rejected or closed")
            }
            break
        } else if errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR {
            continue
        } else {
            return .failed("read error \(errno)")
        }
    }

    return .response(response)
}

func probeDesktopHelperHello(socketPath: String, timeoutSec: TimeInterval = 1.0) -> HelperProbeState {
    let call = sendDesktopHelperRPC(
        socketPath: socketPath,
        requestLine: "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"hello\",\"params\":{}}\n",
        timeoutSec: timeoutSec
    )
    switch call {
    case .notRunning:
        return .notRunning
    case .failed(let reason):
        return .unreachable(reason)
    case .response(let data):
        return parseHelperHelloResponse(data)
    }
}

/// Probe whether the running daemon answers an MCP `initialize` handshake on its Unix socket.
func probeDaemonSocketAnswering(socketPath: String, timeoutSec: TimeInterval = 1.5) -> Bool {
    let requestLine =
        "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"initialize\",\"params\":{\"protocolVersion\":\"2024-11-05\",\"capabilities\":{},\"clientInfo\":{\"name\":\"browxai-app-probe\",\"version\":\"1.0\"}}}\n"
    let call = sendDesktopHelperRPC(
        socketPath: socketPath,
        requestLine: requestLine,
        timeoutSec: timeoutSec
    )
    switch call {
    case .response(let data):
        return parseDaemonInitializeResponse(data)
    case .notRunning, .failed:
        return false
    }
}

// MARK: - Code signature & local bundle metadata

func readOwnTeamID() -> String? {
    var selfCode: SecCode?
    guard SecCodeCopySelf([], &selfCode) == errSecSuccess, let code = selfCode else {
        return nil
    }
    var staticCode: SecStaticCode?
    guard SecCodeCopyStaticCode(code, [], &staticCode) == errSecSuccess, let sCode = staticCode else {
        return nil
    }
    var infoCF: CFDictionary?
    let flags = SecCSFlags(rawValue: kSecCSSigningInformation)
    guard SecCodeCopySigningInformation(sCode, flags, &infoCF) == errSecSuccess,
        let info = infoCF as? [String: Any]
    else {
        return nil
    }
    guard let team = info[kSecCodeInfoTeamIdentifier as String] as? String, !team.isEmpty else {
        return nil
    }
    return team
}

func readBundledNodeVersion(_ layout: Layout) -> String? {
    let noticesPath = layout.contents.appendingPathComponent("Resources/THIRD_PARTY_NOTICES.md").path
    guard let text = try? String(contentsOfFile: noticesPath, encoding: .utf8) else {
        return nil
    }
    for rawLine in text.split(whereSeparator: \.isNewline) {
        let line = rawLine.trimmingCharacters(in: .whitespaces)
        if line.hasPrefix("- Node.js v") {
            let after = line.dropFirst("- Node.js v".count)
            let version = after.prefix { $0.isNumber || $0 == "." }
            if !version.isEmpty { return String(version) }
        }
    }
    return nil
}

func resolveDaemonSocketDisplayPath() -> String {
    if let fromEnv = ProcessInfo.processInfo.environment["BROWX_SOCKET"],
        !fromEnv.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    {
        return expandTilde(fromEnv.trimmingCharacters(in: .whitespacesAndNewlines))
    }
    return defaultSocketPath()
}

func collectStatusSnapshot(_ layout: Layout) -> StatusSnapshot {
    let bundleID = infoValue(layout, "CFBundleIdentifier")
    let appVersion = infoValue(layout, "CFBundleShortVersionString") ?? "unknown"

    let daemon: DaemonState
    let loginItem: LoginItemState
    if let agentLabel = validatedAgentLabel(forBundleID: bundleID) {
        daemon = probeDaemonStatus(label: agentLabel)
        loginItem = probeLoginItemState(plistName: agentLabel + ".plist")
    } else {
        let actual = bundleID ?? "missing"
        daemon = .unknown("unexpected bundle id (\(actual))")
        loginItem = .unknown("unexpected bundle id (\(actual))")
    }
    let helperSocket = resolveDesktopHelperSocketPath()
    let helper = probeDesktopHelperHello(socketPath: helperSocket)
    let nodeVersion = readBundledNodeVersion(layout)
    let teamID = readOwnTeamID()
    let daemonSocket = resolveDaemonSocketDisplayPath()

    return StatusSnapshot(
        daemon: daemon,
        loginItem: loginItem,
        helper: helper,
        appVersion: appVersion,
        nodeVersion: nodeVersion,
        teamID: teamID,
        daemonSocketPath: daemonSocket
    )
}
