// Lifecycle rules shared by the desktop helper and the Browxai.app launcher:
// when the helper exits on idle, and the operator Stop marker that keeps it down.
//
// A helper started by Browxai.app, by launchd or by the browxai daemon gets
// `--managed`. A managed helper never exits on idle and honours the Stop marker:
// it does not start while the marker exists, and it exits cleanly (status 0) as
// soon as the marker appears. A clean exit is what the agent plist's
// KeepAlive/SuccessfulExit=false treats as "stay down", so a Stop is never
// restarted. Only the operator's Start in Browxai.app clears the marker.
//
// A helper run by hand without `--managed` keeps the 5 minute idle exit and
// ignores the marker.
//
// Foundation + Darwin only, so the helper (macOS 14 target), the launcher
// (macOS 12 target) and macos/launcher/status-model-check.swift all compile it.

import Darwin
import Foundation

/// Argument that marks a helper started by Browxai.app, launchd or the daemon.
let desktopHelperManagedFlag = "--managed"

/// Idle exit for a helper run by hand without `--managed`.
let desktopHelperStandaloneIdleTimeoutSeconds: TimeInterval = 300

/// File name of the operator Stop marker, next to `desktop-helper.sock`.
let desktopHelperStopMarkerName = "desktop-helper.stopped"

/// Whether a launch started `pid`: it was not running before the open, and the
/// kernel says it began no earlier than the open. An unknown start time is no.
/// Times are seconds since 1970.
func launchStartedProcess(
    pid: Int32, runningBefore: Set<Int32>, startedAt: Double?, openedAt: Double
) -> Bool {
    guard let startedAt = startedAt, !runningBefore.contains(pid) else { return false }
    return startedAt >= openedAt
}

/// The kernel's start time of `pid`, nil when it cannot be read.
func processStartTime(pid: Int32) -> Double? {
    var info = kinfo_proc()
    var size = MemoryLayout<kinfo_proc>.stride
    var mib: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, pid]
    guard sysctl(&mib, u_int(mib.count), &info, &size, nil, 0) == 0, size > 0 else { return nil }
    let started = info.kp_proc.p_un.__p_starttime
    return Double(started.tv_sec) + Double(started.tv_usec) / 1_000_000
}

enum DesktopHelperIdlePolicy: Equatable {
    case exitAfter(TimeInterval)
    case stayUp
}

/// A managed helper stays up. A standalone one exits after `idleTimeout`
/// (the `--idle-timeout` value, or 300 seconds).
func desktopHelperIdlePolicy(managed: Bool, idleTimeout: TimeInterval?) -> DesktopHelperIdlePolicy {
    if managed { return .stayUp }
    return .exitAfter(idleTimeout ?? desktopHelperStandaloneIdleTimeoutSeconds)
}

func desktopHelperShouldExitIdle(_ policy: DesktopHelperIdlePolicy, idleSeconds: TimeInterval) -> Bool {
    switch policy {
    case .stayUp: return false
    case .exitAfter(let limit): return idleSeconds >= limit
    }
}

/// The Stop marker sits in the socket's own 0700 directory.
func desktopHelperStopMarkerPath(socketPath: String) -> String {
    return (socketPath as NSString).deletingLastPathComponent + "/" + desktopHelperStopMarkerName
}

enum DesktopHelperStartDecision: Equatable {
    case serve
    case stayStopped
}

func desktopHelperStartDecision(managed: Bool, stopMarkerPresent: Bool) -> DesktopHelperStartDecision {
    return managed && stopMarkerPresent ? .stayStopped : .serve
}

/// Only a missing marker (ENOENT) means not stopped. Any entry there, or any
/// other lstat error (EACCES, EPERM, ELOOP, ENOTDIR), counts as a Stop: a marker
/// can only keep the helper down, so an unreadable path fails toward stopped.
func desktopHelperStopMarkerPresent(at path: String) -> Bool {
    var st = stat()
    if lstat(path, &st) == 0 { return true }
    return errno != ENOENT
}

/// Open the socket's directory (where the Stop marker and the web tree journal
/// live) without following a final symlink and check it is a directory owned by
/// this user and not writable by group or others. Returns
/// the descriptor, or why not. With `missingIsOk`, ENOENT gives (-1, nil).
func openPrivateHelperDirectory(_ directory: String, missingIsOk: Bool) -> (Int32, String?) {
    let dirFd = open(directory, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
    guard dirFd >= 0 else {
        if missingIsOk && errno == ENOENT { return (-1, nil) }
        return (-1, "could not open \(directory): \(String(cString: strerror(errno)))")
    }
    var dirStat = stat()
    guard fstat(dirFd, &dirStat) == 0,
        (dirStat.st_mode & S_IFMT) == S_IFDIR,
        dirStat.st_uid == getuid(),
        (dirStat.st_mode & 0o022) == 0
    else {
        close(dirFd)
        return (-1, "\(directory) is not a private directory owned by this user")
    }
    return (dirFd, nil)
}

/// Write the Stop marker (mode 0600) and create its directory (mode 0700) when
/// missing. The file is opened relative to a checked directory descriptor with
/// O_NOFOLLOW and O_NONBLOCK, so a symlink or a FIFO at the marker path refuses at
/// once and a directory swapped in after the check is never written into.
/// Returns nil on success, or why it could not.
func writeDesktopHelperStopMarker(at path: String) -> String? {
    let directory = (path as NSString).deletingLastPathComponent
    let name = (path as NSString).lastPathComponent
    var probe = stat()
    if lstat(directory, &probe) != 0 && errno == ENOENT {
        do {
            try FileManager.default.createDirectory(
                atPath: directory,
                withIntermediateDirectories: true,
                attributes: [.posixPermissions: 0o700]
            )
        } catch {
            return "could not create \(directory)"
        }
    }
    let (dirFd, dirProblem) = openPrivateHelperDirectory(directory, missingIsOk: false)
    if let dirProblem = dirProblem { return dirProblem }
    defer { close(dirFd) }
    let fd = openat(dirFd, name, O_WRONLY | O_CREAT | O_TRUNC | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC, 0o600)
    guard fd >= 0 else { return "could not write \(path): \(String(cString: strerror(errno)))" }
    defer { close(fd) }
    var fileStat = stat()
    guard fstat(fd, &fileStat) == 0, (fileStat.st_mode & S_IFMT) == S_IFREG, fileStat.st_uid == getuid() else {
        return "\(path) is not a regular file owned by this user"
    }
    guard fchmod(fd, 0o600) == 0 else {
        return "could not set mode 0600 on \(path): \(String(cString: strerror(errno)))"
    }
    let body = Array("stopped by the operator\n".utf8)
    let written = body.withUnsafeBufferPointer { write(fd, $0.baseAddress, $0.count) }
    guard written == body.count else { return "could not write \(path): short write" }
    return nil
}

/// Remove the Stop marker. Nothing there (or no directory) is success. Works
/// relative to a checked directory descriptor and refuses anything that is not a
/// regular file owned by this user, so a Start cannot delete other data.
func clearDesktopHelperStopMarker(at path: String) -> String? {
    let directory = (path as NSString).deletingLastPathComponent
    let name = (path as NSString).lastPathComponent
    let (dirFd, dirProblem) = openPrivateHelperDirectory(directory, missingIsOk: true)
    if let dirProblem = dirProblem { return dirProblem }
    if dirFd < 0 { return nil }
    defer { close(dirFd) }
    var st = stat()
    guard fstatat(dirFd, name, &st, AT_SYMLINK_NOFOLLOW) == 0 else {
        if errno == ENOENT { return nil }
        return "could not read \(path): \(String(cString: strerror(errno)))"
    }
    guard (st.st_mode & S_IFMT) == S_IFREG, st.st_uid == getuid() else {
        return "\(path) is not a regular file owned by this user"
    }
    guard unlinkat(dirFd, name, 0) == 0 else {
        return "could not remove \(path): \(String(cString: strerror(errno)))"
    }
    return nil
}
