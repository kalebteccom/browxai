// The check driver (RFC 0022 section 4.1): reads the state, decides whether a
// check runs, makes the one request through the transport, moves the update
// phase, and saves the new state. Everything it touches is injected (transport,
// state store, clock, random source), so the self-check runs it with fakes and
// a temp directory. Not thread-safe: the launcher calls it on one serial queue.

import Foundation

/// What one check did, for the UI hook (S3 renders it).
struct UpdateCheckReport: Equatable {
    var manual: Bool
    var at: Date
    var outcome: UpdateCheckOutcome
    var phase: UpdatePhase
    /// The state file is invalid or unreadable: the check ran with the
    /// fail-closed state and nothing was written.
    var stateProblem: String?
    /// The write, when one was made.
    var save: SettingsWriteResult?
}

/// What the UI reads after any change.
struct UpdateModel: Equatable {
    var phase: UpdatePhase
    var autoCheck: Bool
    var lastReport: UpdateCheckReport?
    /// The state file problem from the last read, if any.
    var stateProblem: String?
    /// When the next scheduled check is due; nil with automatic checks off.
    var nextCheck: Date?
    /// The last check on record, from the state file or this process, whichever
    /// is later. The status line reads its time after a relaunch.
    var lastCheck: UpdateLastCheck? = nil
}

enum ManualUpdateResult: Equatable {
    case ran(UpdateCheckReport)
    case refused(ManualUpdateDecision)
}

final class UpdateCheckCoordinator {
    private let transport: UpdateTransport
    private let store: UpdateStateStore
    private let runningVersion: String
    private let ownLabel: UpdateArchLabel?
    private let launchedAt: Date
    private let clock: () -> Date
    private let random: UpdateRandom

    private(set) var phase: UpdatePhase = .idle
    private(set) var inFlight = false
    private(set) var lastManualAt: Date?
    /// The end of a rate-limit wait. In memory only: the state file has no key for it.
    private(set) var notBefore: Date?
    private(set) var cache: CachedReleaseAnswer?
    private(set) var lastReport: UpdateCheckReport?
    /// The version verified in staging (S6). Nil until then.
    var verifiedVersion: String?
    /// One jitter draw per completed check, so the due time stays put between checks.
    private var jitterSample: Double
    /// The last check this process made, whether or not the file took it.
    private var memoryLastCheck: UpdateLastCheck?

    init(
        transport: UpdateTransport, store: UpdateStateStore, runningVersion: String, ownLabel: UpdateArchLabel?,
        launchedAt: Date, clock: @escaping () -> Date = Date.init, random: @escaping UpdateRandom = { Double.random(in: 0..<1) }
    ) {
        self.transport = transport
        self.store = store
        self.runningVersion = runningVersion
        self.ownLabel = ownLabel
        self.launchedAt = launchedAt
        self.clock = clock
        self.random = random
        self.jitterSample = random()
    }

    /// The later of the file's last check and the one this process made. A write
    /// that was refused, or a check that never reached the file, still pushes
    /// the next scheduled check out, so a file the app cannot write never makes
    /// it ask again at once.
    private func lastCheck(_ state: UpdateState) -> UpdateLastCheck? {
        guard let memory = memoryLastCheck else { return state.lastCheck }
        guard let file = state.lastCheck else { return memory }
        return memory.at > file.at ? memory : file
    }

    /// The last check the schedule counts from. An offer read from the file was
    /// made by a copy that may have been an older version: after the person
    /// installs the newer one, "a newer version exists" is stale. Until this
    /// process has checked once, such a file counts as no check at all, so the
    /// first scheduled check runs 10 minutes after launch and replaces it.
    private func scheduleLastCheck(_ state: UpdateState) -> UpdateLastCheck? {
        if memoryLastCheck == nil, state.lastCheck?.result == .available { return nil }
        return lastCheck(state)
    }

    private func scheduleDecision(_ state: UpdateState, now: Date) -> ScheduledUpdateDecision {
        let sample = jitterSample
        let due = nextScheduledUpdateCheck(
            autoCheck: state.autoCheck, launchedAt: launchedAt, lastCheck: scheduleLastCheck(state), now: now,
            random: { sample })
        return scheduledUpdateDecision(
            autoCheck: state.autoCheck, due: due, notBefore: notBefore, inFlight: inFlight || updatePhaseIsBusy(phase), now: now)
    }

    /// The model for the UI, from a fresh read of the state file.
    func model() -> UpdateModel {
        let read = store.read()
        let state = effectiveUpdateState(read.file)
        let now = clock()
        var next: Date? = nil
        switch scheduleDecision(state, now: now) {
        case .wait(let until): next = until
        case .run: next = now
        case .busy, .off: next = nil
        }
        return UpdateModel(
            phase: phase, autoCheck: state.autoCheck, lastReport: lastReport,
            stateProblem: updateStateFileProblem(read.file), nextCheck: next, lastCheck: lastCheck(state))
    }

    /// The "Check for updates automatically" toggle. Writes `autoCheck` through
    /// the safe writer, and never over a file that reads as invalid or
    /// unreadable (`updateAutoCheckChange`).
    func setAutoCheck(_ on: Bool) -> UpdateAutoCheckResult {
        let read = store.read()
        switch updateAutoCheckChange(read.file, on: on) {
        case .refused(let message): return .refused(message)
        case .unchanged: return .saved(.unchanged)
        case .write(let state): return .saved(store.write(state, expected: read.bytes))
        }
    }

    /// The timer fired: run the scheduled check when it is due. Returns the report
    /// when a check ran, and when the timer should wake next.
    func scheduledTick() -> (report: UpdateCheckReport?, wake: Date) {
        let read = store.read()
        let now = clock()
        let decision = scheduleDecision(effectiveUpdateState(read.file), now: now)
        guard decision == .run else { return (nil, updateTimerFireDate(decision, now: now)) }
        let report = runCheck(read: read, manual: false)
        return (report, nextWake())
    }

    /// "Check for Updates...". Runs with automatic checks off and with an
    /// invalid or unreadable state file, which it reports and leaves alone.
    func manualCheck() -> ManualUpdateResult {
        let now = clock()
        let busy = inFlight || updatePhaseIsBusy(phase)
        let decision = manualUpdateDecision(now: now, lastManualAt: lastManualAt, notBefore: notBefore, inFlight: busy)
        guard decision == .run else { return .refused(decision) }
        lastManualAt = now
        return .ran(runCheck(read: store.read(), manual: true))
    }

    /// When the timer should wake, from a fresh read of the state.
    func nextWake() -> Date {
        let now = clock()
        return updateTimerFireDate(scheduleDecision(effectiveUpdateState(store.read().file), now: now), now: now)
    }

    private func runCheck(read: UpdateStateRead, manual: Bool) -> UpdateCheckReport {
        let state = effectiveUpdateState(read.file)
        let problem = updateStateFileProblem(read.file)
        let start = clock()
        if case .success(let moved) = moveUpdatePhase(phase, to: .checking) { phase = moved }
        inFlight = true
        defer { inFlight = false }

        let outcome: UpdateCheckOutcome
        if let label = ownLabel {
            let context = UpdateCheckContext(
                runningVersion: runningVersion, ownLabel: label, highWater: state.highWater,
                held: state.held.map { $0.version }, skipped: state.skipped, now: start, manual: manual)
            let result = runUpdateCheck(transport: transport, cached: cache, context: context)
            outcome = result.outcome
            cache = result.cache
        } else {
            outcome = .failed(.notStarted("unknown-architecture"))
        }

        let finished = clock()
        if case .rateLimited(let until) = outcome { notBefore = until } else if case .answered = outcome { notBefore = nil }
        let target = updatePhaseAfterCheck(outcome, verifiedVersion: verifiedVersion)
        if case .success(let moved) = moveUpdatePhase(phase, to: target) { phase = moved }

        var save: SettingsWriteResult? = nil
        let next = updateStateAfterCheck(state, outcome: outcome, cache: cache, runningVersion: runningVersion, now: finished)
        memoryLastCheck = next.lastCheck
        // A check that never started made no request and has nothing to record.
        var started = true
        if case .failed(.notStarted) = outcome { started = false }
        if started, case .saved(let result) = saveUpdateState(next, over: read, store: store) { save = result }
        jitterSample = random()
        let report = UpdateCheckReport(
            manual: manual, at: finished, outcome: outcome, phase: phase, stateProblem: problem, save: save)
        lastReport = report
        return report
    }
}
