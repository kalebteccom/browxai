// Whether the desktop helper that answers the socket runs the binary in this
// app bundle, and what Browxai.app does at start when it does not.
//
// Replacing Browxai.app leaves the helper from the old build running: launchd
// and the daemon only start a helper when none answers. That helper keeps the
// old code until it exits. At start the app compares the running helper with
// the one on disk and, when it is stale, stops it through the operator Stop
// path and starts it through Start Helper, the same two actions the menu runs.
// An operator Stop is never undone here: with the Stop marker present nothing
// is started or stopped.
//
// Pure: the facts and the two actions come in through `DesktopHelperLifecycleControl`,
// so the self-check (status-helper-freshness-check.swift) drives every branch
// with a fake.

import Foundation

/// A file change less than this long after the process started counts as the
/// same moment: the app that just replaced the bundle and then started the
/// helper is not told to restart it. Process start and file times come from
/// different clocks and rounding, so a strict comparison would flap.
let desktopHelperFreshnessToleranceSeconds: TimeInterval = 1.0

enum DesktopHelperStaleReason: String, Equatable {
    /// The process runs an executable at another path (the old bundle, moved
    /// or trashed).
    case pathChanged = "path-changed"
    /// The executable on disk changed after the process started.
    case binaryNewer = "binary-newer"
}

enum DesktopHelperUnknownReason: String, Equatable {
    /// A fact needed to decide could not be read.
    case missingFacts = "missing-facts"
    /// Stale, but a request is running; restarting now would cut it off.
    case requestInFlight = "request-in-flight"
}

enum DesktopHelperFreshness: Equatable {
    case fresh
    case stale(DesktopHelperStaleReason)
    case unknown(DesktopHelperUnknownReason)
}

/// `processStartedAt`: when the process serving the socket started.
/// `executableChangedAt`: the later of the executable's modification and status
/// change times (a copy can keep the archive's modification time; the status
/// change time is always the install). `processExecutablePath` is what the
/// process reports, `bundleExecutablePath` the executable in this bundle, both
/// resolved. `requestInFlight` is nil when the caller cannot know.
func desktopHelperFreshness(
    processStartedAt: Date?,
    executableChangedAt: Date?,
    processExecutablePath: String?,
    bundleExecutablePath: String?,
    requestInFlight: Bool?
) -> DesktopHelperFreshness {
    var stale: DesktopHelperStaleReason? = nil
    var missing = false
    if let running = processExecutablePath, let bundled = bundleExecutablePath {
        if (running as NSString).standardizingPath != (bundled as NSString).standardizingPath {
            stale = .pathChanged
        }
    } else {
        missing = true
    }
    if stale == nil {
        if let started = processStartedAt, let changed = executableChangedAt {
            if changed.timeIntervalSince(started) >= desktopHelperFreshnessToleranceSeconds {
                stale = .binaryNewer
            }
        } else {
            missing = true
        }
    }
    if let reason = stale {
        return requestInFlight == true ? .unknown(.requestInFlight) : .stale(reason)
    }
    return missing ? .unknown(.missingFacts) : .fresh
}

/// The process answering the socket.
struct DesktopHelperRunningFacts: Equatable {
    let startedAt: Date?
    let executablePath: String?
}

/// The helper executable in this app bundle.
struct DesktopHelperBundleFacts: Equatable {
    let executablePath: String?
    let changedAt: Date?
}

/// What app start needs from the world. The app's implementation is
/// `SystemDesktopHelperLifecycle` (status-helper-freshness-io.swift).
protocol DesktopHelperLifecycleControl {
    /// The operator Stop marker exists (or cannot be read: fails toward stopped).
    func stopMarkerPresent() -> Bool
    /// The process serving the socket, or nil when no helper answers.
    func runningHelper() -> DesktopHelperRunningFacts?
    func bundledHelper() -> DesktopHelperBundleFacts
    /// Whether a request is running in the helper; nil when that cannot be known.
    func requestInFlight() -> Bool?
    /// Stop through the operator Stop path. True once the helper no longer answers.
    func stop() -> Bool
    /// Start through the Start Helper path (which clears the Stop marker).
    func start() -> String
}

enum DesktopHelperRefreshOutcome: Equatable {
    /// The operator stopped the helper; it stays stopped.
    case leftStopped
    /// No helper answers. Nothing is started: the daemon starts one on demand.
    case notRunning
    case fresh
    case unknown(DesktopHelperUnknownReason)
    /// Stopped and started again. `start` is the Start Helper result line.
    case restarted(DesktopHelperStaleReason, start: String)
    /// Stale, and the stop did not take within its wait. Started again anyway,
    /// which clears the Stop marker the stop wrote.
    case stopTimedOut(DesktopHelperStaleReason, start: String)
}

/// Run once at app start (an install ends with the new app starting, so this
/// also covers an install).
func refreshStaleDesktopHelper(_ control: DesktopHelperLifecycleControl) -> DesktopHelperRefreshOutcome {
    if control.stopMarkerPresent() { return .leftStopped }
    guard let running = control.runningHelper() else { return .notRunning }
    let bundled = control.bundledHelper()
    let freshness = desktopHelperFreshness(
        processStartedAt: running.startedAt,
        executableChangedAt: bundled.changedAt,
        processExecutablePath: running.executablePath,
        bundleExecutablePath: bundled.executablePath,
        requestInFlight: control.requestInFlight()
    )
    switch freshness {
    case .fresh:
        return .fresh
    case .unknown(let reason):
        return .unknown(reason)
    case .stale(let reason):
        // The operator may have pressed Stop while the facts were read.
        if control.stopMarkerPresent() { return .leftStopped }
        let stopped = control.stop()
        let line = control.start()
        return stopped ? .restarted(reason, start: line) : .stopTimedOut(reason, start: line)
    }
}

/// The status line for an outcome worth showing, or nil.
func desktopHelperRefreshMessage(_ outcome: DesktopHelperRefreshOutcome) -> String? {
    switch outcome {
    case .restarted(_, let start):
        return "Restarted the desktop helper left from an older build: \(start)"
    case .stopTimedOut(_, let start):
        return "The desktop helper from an older build did not stop in time: \(start)"
    case .leftStopped, .notRunning, .fresh, .unknown:
        return nil
    }
}
