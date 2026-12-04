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

/// Any directory entry at the marker path counts as a Stop. A marker can only
/// keep the helper down, so an odd entry there fails toward stopped.
func desktopHelperStopMarkerPresent(at path: String) -> Bool {
    var st = stat()
    return lstat(path, &st) == 0
}

/// Write the Stop marker (mode 0600) and create its directory (mode 0700) when
/// missing. Returns nil on success, or why it could not.
func writeDesktopHelperStopMarker(at path: String) -> String? {
    let directory = (path as NSString).deletingLastPathComponent
    var dirStat = stat()
    if lstat(directory, &dirStat) != 0 {
        do {
            try FileManager.default.createDirectory(
                atPath: directory,
                withIntermediateDirectories: true,
                attributes: [.posixPermissions: 0o700]
            )
        } catch {
            return "could not create \(directory)"
        }
        guard lstat(directory, &dirStat) == 0 else { return "could not create \(directory)" }
    }
    guard (dirStat.st_mode & S_IFMT) == S_IFDIR, dirStat.st_uid == getuid() else {
        return "\(directory) is not a directory owned by this user"
    }
    let fd = open(path, O_WRONLY | O_CREAT | O_NOFOLLOW | O_CLOEXEC, 0o600)
    guard fd >= 0 else { return "could not write \(path): \(String(cString: strerror(errno)))" }
    let body = Array("stopped by the operator\n".utf8)
    _ = body.withUnsafeBufferPointer { write(fd, $0.baseAddress, $0.count) }
    close(fd)
    return nil
}

/// Remove the Stop marker. Nothing there is success. Refuses anything that is
/// not a regular file owned by this user, so a Start cannot delete other data.
func clearDesktopHelperStopMarker(at path: String) -> String? {
    var st = stat()
    guard lstat(path, &st) == 0 else { return nil }
    guard (st.st_mode & S_IFMT) == S_IFREG, st.st_uid == getuid() else {
        return "\(path) is not a regular file owned by this user"
    }
    guard unlink(path) == 0 else {
        return "could not remove \(path): \(String(cString: strerror(errno)))"
    }
    return nil
}
