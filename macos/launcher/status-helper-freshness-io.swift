// The facts and actions `refreshStaleDesktopHelper` needs, read from the system:
// the pid behind the helper socket (LOCAL_PEERPID on a `hello` connection), its
// start time (sysctl) and executable path (proc_pidpath), the executable in this
// bundle and its file times, and the operator Stop and Start Helper actions from
// status-actions.swift.

import Darwin
import Foundation

private let procPidPathMax = 4 * 1024

/// When `pid` started, from the kernel.
func processStartDate(pid: pid_t) -> Date? {
    var info = kinfo_proc()
    var size = MemoryLayout<kinfo_proc>.stride
    var mib: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, pid]
    guard sysctl(&mib, u_int(mib.count), &info, &size, nil, 0) == 0, size > 0 else { return nil }
    let tv = info.kp_proc.p_starttime
    guard tv.tv_sec > 0 else { return nil }
    return Date(timeIntervalSince1970: TimeInterval(tv.tv_sec) + TimeInterval(tv.tv_usec) / 1_000_000)
}

/// The executable `pid` runs, as the kernel reports it, resolved.
func processExecutablePath(pid: pid_t) -> String? {
    var buffer = [CChar](repeating: 0, count: procPidPathMax)
    let length = proc_pidpath(pid, &buffer, UInt32(buffer.count))
    guard length > 0 else { return nil }
    let path = String(cString: buffer)
    return resolveRealPath(path) ?? path
}

/// The later of a file's modification and status change times.
func fileChangedDate(path: String) -> Date? {
    var st = stat()
    guard stat(path, &st) == 0 else { return nil }
    func date(_ ts: timespec) -> Date {
        Date(timeIntervalSince1970: TimeInterval(ts.tv_sec) + TimeInterval(ts.tv_nsec) / 1_000_000_000)
    }
    return max(date(st.st_mtimespec), date(st.st_ctimespec))
}

final class SystemDesktopHelperLifecycle: DesktopHelperLifecycleControl {
    private let appBundleURL: URL
    private let socketPath: String

    init(appBundleURL: URL, socketPath: String) {
        self.appBundleURL = appBundleURL
        self.socketPath = socketPath
    }

    func stopMarkerPresent() -> Bool {
        desktopHelperStopMarkerPresent(at: desktopHelperStopMarkerPath(socketPath: socketPath))
    }

    func runningHelper() -> DesktopHelperRunningFacts? {
        var peer: pid_t? = nil
        let call = sendDesktopHelperRPC(
            socketPath: socketPath,
            requestLine: "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"hello\",\"params\":{}}\n",
            timeoutSec: 1.0,
            onPeerPid: { peer = $0 }
        )
        switch call {
        case .notRunning:
            return nil
        case .failed, .response:
            guard let pid = peer else { return DesktopHelperRunningFacts(startedAt: nil, executablePath: nil) }
            return DesktopHelperRunningFacts(startedAt: processStartDate(pid: pid), executablePath: processExecutablePath(pid: pid))
        }
    }

    func bundledHelper() -> DesktopHelperBundleFacts {
        guard case .valid(let helperURL) = validateNestedDesktopHelperBundle(appBundleURL: appBundleURL),
            let executable = Bundle(url: helperURL)?.executableURL?.path
        else {
            return DesktopHelperBundleFacts(executablePath: nil, changedAt: nil)
        }
        let resolved = resolveRealPath(executable) ?? executable
        return DesktopHelperBundleFacts(executablePath: resolved, changedAt: fileChangedDate(path: resolved))
    }

    /// The app has no view into the helper's queue.
    func requestInFlight() -> Bool? { nil }

    func stop() -> Bool {
        performStopDesktopHelper(socketPath: socketPath) == desktopHelperStoppedLine
    }

    func start() -> String {
        performStartDesktopHelper(appBundleURL: appBundleURL, socketPath: socketPath)
    }
}
