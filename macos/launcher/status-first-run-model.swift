// The app's first-run state (RFC 0024 sections 2 and 7): the steps of the app wizard
// with their completion, and whether the app shows "Finish setting up Browxai" or
// something that needs attention. Pure: facts come in from the existing probes and
// the setup record from status-setup-record-io.swift. No AppKit.
//
// Rules:
// - Reality beats the record. A fact-backed step (service, clients, permissions,
//   command) is done when its facts say so, whatever the record holds, and open when
//   they say otherwise, even after `completedOnce`.
// - Person-only steps (consent) are done by the record, and a step the other surface
//   finished says so: "Done in the command line on 6 December".
// - Desktop permissions are a step only when desktop apps (`native-desktop`) are on.
// - Before `completedOnce`, an open step is "Not set up yet" in a neutral look, never
//   an error. Problems with no step (the approvals channel failing) keep their real
//   severity in both phases, so first-run softening hides no real failure.

import Foundation

/// Set by the welcome of an older app version. Read once, so that person is not asked to set up again.
let onboardingCompletedDefaultsKey = "com.kalebtec.browxai.onboarding.completed.v1"

/// The default capability set version this build shows in the consent step. A consent
/// recorded for an older set counts as missing, so a release that changes the set asks again.
let setupConsentDefaultsVersion = 1

/// Facts from reality. `nil` means not probed, which never counts as done or as a problem.
struct FirstRunFacts: Equatable {
    /// Background service, login item and desktop helper, from the existing probes.
    var snapshot: StatusSnapshot
    /// `service.answering`: the daemon socket answered an MCP `initialize`.
    var serviceAnswering: Bool? = nil
    /// `native-desktop` is in the capability set the daemon starts with.
    var desktopAppsEnabled = false
    /// `clients.connected`: ids of the clients whose entry names this install.
    var connectedClients: [String]? = nil
    /// `command.onPath`.
    var commandOnPath: Bool? = nil
    /// `approvals.channel`.
    var approvals: OperatorHostState = .waiting
    /// A daemon finished the channel's handshake since the app started.
    var approvalsEverReady = false
}

enum FirstRunPhase: Equatable {
    /// `completedOnce` is absent: open steps read as setup still to do.
    case firstRun
    /// Setup finished once: an open required step is a problem.
    case setUp
}

/// The status item's look.
enum FirstRunTone: Equatable {
    /// First run with nothing broken: no warning color.
    case neutral
    case normal
    case attention
}

struct FirstRunStep: Equatable {
    let id: SetupStepID
    let title: String
    let required: Bool
    let done: Bool
    let skipped: Bool
    /// The status line: "Done", "Done in the command line on 6 December", "Not set up yet".
    let label: String
    /// For consent, the recorded answer.
    var detail: String? = nil
    /// Finding codes behind an open step, shown under Details.
    var findingCodes: [String] = []
}

/// A finding shown at its registry severity.
struct FirstRunFinding: Equatable {
    let code: String
    let severity: DoctorFindingSeverity
    /// The step it maps to, or nil for a problem no step fixes.
    let step: SetupStepID?
}

struct FirstRunState: Equatable {
    let phase: FirstRunPhase
    /// The applicable steps in wizard order, Done excluded.
    let steps: [FirstRunStep]
    /// Every required step is done by facts or by the record.
    let requiredStepsDone: Bool
    /// Where the wizard resumes: the first step neither done nor skipped.
    let resumeStep: SetupStepID?
    /// "Finish setting up Browxai" in the first run, else nil (the popover keeps its headline).
    let headline: String?
    /// "Finish setup (step 3 of 5)" in the first run.
    let progressLine: String?
    /// "2 things need attention", or nil when nothing does.
    let attentionLine: String?
    let tone: FirstRunTone
    /// Findings shown at their real severity, worst first.
    let findings: [FirstRunFinding]
    /// The approvals row.
    let approvalsTitle: String
    /// Lines for the Details disclosure: finding codes and why a record was not used.
    let details: [String]
}

// MARK: - Facts read from the probes

/// `service.registered`. Nil when this macOS cannot say (no SMAppService) or the status is unreadable.
func firstRunServiceRegistered(_ state: LoginItemState) -> Bool? {
    switch state {
    case .enabled: return true
    case .requiresApproval, .notRegistered, .notFound: return false
    case .unsupportedMacOS12, .unknown: return nil
    }
}

/// `service.running`. Nil when launchctl gave an answer this app does not know.
func firstRunServiceRunning(_ state: DaemonState) -> Bool? {
    switch state {
    case .running: return true
    case .stopped: return false
    case .unknown: return nil
    }
}

/// The findings behind the service step, in the order the doctor names them.
func firstRunServiceFindings(_ facts: FirstRunFacts) -> [String] {
    let registered = firstRunServiceRegistered(facts.snapshot.loginItem)
    let running = firstRunServiceRunning(facts.snapshot.daemon)
    var codes: [String] = []
    if facts.snapshot.loginItem == .requiresApproval {
        codes.append("service.needs-approval")
    } else if registered == false {
        codes.append("service.not-registered")
    }
    if registered != false, running == false { codes.append("service.not-running") }
    if running == true, facts.serviceAnswering == false { codes.append("service.not-answering") }
    return codes
}

/// The findings behind the permissions step. Only asked when desktop apps are on.
func firstRunPermissionFindings(_ helper: HelperProbeState) -> [String] {
    switch helper {
    case .notRunning, .unreachable:
        return ["helper.not-running"]
    case .reachable(let summary):
        var codes: [String] = summary.stopped ? ["helper.not-running"] : []
        if !summary.accessibility { codes.append("permission.accessibility-missing") }
        if !summary.screenRecording { codes.append("permission.screen-recording-missing") }
        return codes
    }
}

/// Problems no step fixes, from the approvals channel.
func firstRunApprovalsFinding(_ state: OperatorHostState) -> String? {
    switch state {
    case .off(.failed): return "approvals.channel-failed"
    case .off(.anotherInstance): return "approvals.another-copy"
    case .off(.unsigned): return "approvals.unsigned-build"
    case .waiting, .ready: return nil
    }
}

// MARK: - Labels

private func localizedMonthName(_ month: Int, strings: AppStrings) -> String {
    switch month {
    case 1: return strings.text("first-run.month.1")
    case 2: return strings.text("first-run.month.2")
    case 3: return strings.text("first-run.month.3")
    case 4: return strings.text("first-run.month.4")
    case 5: return strings.text("first-run.month.5")
    case 6: return strings.text("first-run.month.6")
    case 7: return strings.text("first-run.month.7")
    case 8: return strings.text("first-run.month.8")
    case 9: return strings.text("first-run.month.9")
    case 10: return strings.text("first-run.month.10")
    case 11: return strings.text("first-run.month.11")
    default: return strings.text("first-run.month.12")
    }
}

/// "6 December" for a record stamp, in `timeZone`. Nil for a stamp that is not one.
func setupStampDay(
    _ at: String,
    timeZone: TimeZone,
    strings: AppStrings = .englishFallback
) -> String? {
    guard isSetupStamp(at) else { return nil }
    let parts = at.dropLast().split(whereSeparator: { $0 == "-" || $0 == "T" || $0 == ":" }).compactMap { Int($0) }
    guard parts.count == 6 else { return nil }
    var utc = Calendar(identifier: .gregorian)
    utc.timeZone = TimeZone(identifier: "UTC") ?? timeZone
    guard
        let date = utc.date(
            from: DateComponents(
                year: parts[0], month: parts[1], day: parts[2], hour: parts[3], minute: parts[4], second: parts[5]))
    else { return nil }
    var local = Calendar(identifier: .gregorian)
    local.timeZone = timeZone
    let c = local.dateComponents([.day, .month], from: date)
    guard let day = c.day, let month = c.month, (1...12).contains(month) else { return nil }
    return strings.text(
        "first-run.date.day-month",
        ["day": String(day), "month": localizedMonthName(month, strings: strings)])
}

/// The status line of a done step seen from `surface`. A step the other surface
/// finished names it; a fact-backed step (no stamp) is "Done", since the fact is the evidence.
func setupDoneLabel(
    _ stamp: SetupStamp?,
    viewedFrom surface: SetupSurface,
    timeZone: TimeZone,
    strings: AppStrings = .englishFallback
) -> String {
    guard let stamp = stamp, setupDraftSurface(of: stamp.by) != surface else {
        return strings.text("first-run.status.done")
    }
    switch stamp.by {
    case .cli:
        guard let day = setupStampDay(stamp.at, timeZone: timeZone, strings: strings) else {
            return strings.text("first-run.status.done-in-cli")
        }
        return strings.text("first-run.status.done-in-cli-on", ["date": day])
    case .app, .appLegacy:
        return strings.text("first-run.status.done-in-app")
    }
}

let firstRunHeadline = AppStrings.englishFallback.text("first-run.headline")
let firstRunNotSetUpLabel = AppStrings.englishFallback.text("first-run.status.not-set-up")
let firstRunSkippedLabel = AppStrings.englishFallback.text("first-run.status.skipped")
let firstRunNeedsAttentionLabel = AppStrings.englishFallback.text("first-run.status.needs-attention")
let firstRunApprovalsBeforeStart = AppStrings.englishFallback.text("first-run.approvals.before-start")

/// The approvals row. Before any daemon connected, waiting is expected, not a fault.
func firstRunApprovalsTitle(
    _ state: OperatorHostState,
    everReady: Bool,
    strings: AppStrings = .englishFallback
) -> String {
    if state == .waiting && !everReady { return strings.text("first-run.approvals.before-start") }
    return approvalsRowTitle(state)
}

/// A client card with no entry for this install: neutral "Not added yet" until setup
/// has completed once, then the usual warning.
func firstRunUnconnectedClientCard(
    _ phase: FirstRunPhase,
    strings: AppStrings = .englishFallback
) -> (headline: String, state: PopoverRowState) {
    phase == .firstRun
        ? (strings.text("first-run.client.not-added"), .off)
        : (strings.text("first-run.client.not-connected"), .warning)
}

func attentionCountLine(_ count: Int, strings: AppStrings = .englishFallback) -> String? {
    switch count {
    case 0: return nil
    case 1: return strings.text("doctor.attention.one", ["count": "1"])
    default: return strings.text("doctor.attention.other", ["count": String(count)])
    }
}

// MARK: - The state

private struct StepPlan {
    let id: SetupStepID
    let title: String
    let required: Bool
    let factsDone: Bool?
    let codes: [String]
}

private func severity(of code: String) -> DoctorFindingSeverity {
    doctorFindingSpecs.first { $0.code == code }?.severity ?? .attention
}

private func rank(_ s: DoctorFindingSeverity) -> Int {
    switch s {
    case .blocking: return 0
    case .attention: return 1
    case .info: return 2
    }
}

/// Combine facts with the record (nil when absent or ignored; `ignored` says why).
func buildFirstRunState(
    facts: FirstRunFacts, record: SetupRecord?, ignored: SetupRecordIgnored? = nil,
    defaultsVersion: Int = setupConsentDefaultsVersion, timeZone: TimeZone = .current,
    strings: AppStrings = .englishFallback
) -> FirstRunState {
    let phase: FirstRunPhase = record?.completedOnce == nil ? .firstRun : .setUp
    let serviceCodes = firstRunServiceFindings(facts)
    let serviceDone = firstRunServiceRunning(facts.snapshot.daemon) == true && serviceCodes.isEmpty
    let clients = facts.connectedClients
    var plans = [
        StepPlan(
            id: .welcome, title: strings.text("wizard.step.welcome"), required: false, factsDone: true, codes: []),
        StepPlan(
            id: .service, title: strings.text("wizard.step.service"), required: true, factsDone: serviceDone,
            codes: serviceCodes),
        StepPlan(
            id: .clients, title: strings.text("wizard.step.clients"), required: false,
            factsDone: clients.map { !$0.isEmpty },
            codes: clients?.isEmpty == true ? ["client.none-connected"] : []),
        StepPlan(id: .consent, title: strings.text("wizard.step.consent"), required: true, factsDone: nil, codes: []),
    ]
    if facts.desktopAppsEnabled {
        let codes = firstRunPermissionFindings(facts.snapshot.helper)
        plans.append(
            StepPlan(
                id: .permissions, title: strings.text("wizard.step.permissions"), required: true,
                factsDone: codes.isEmpty, codes: codes))
    }
    plans.append(
        StepPlan(
            id: .command, title: strings.text("wizard.step.command"), required: false, factsDone: facts.commandOnPath,
            codes: facts.commandOnPath == false ? ["command.not-on-path"] : []))

    var steps: [FirstRunStep] = []
    var findings: [FirstRunFinding] = []
    for plan in plans {
        let state = setupStepState(plan.id, record: record, defaultsVersion: defaultsVersion, factsDone: plan.factsDone)
        var codes = plan.codes
        if plan.id == .consent && !state.done { codes = ["consent.pending"] }
        let label: String
        if state.done {
            label = setupDoneLabel(state.doneBy, viewedFrom: .app, timeZone: timeZone, strings: strings)
        } else if state.skipped {
            label = strings.text("first-run.status.skipped")
        } else if phase == .setUp && plan.required {
            label = strings.text("first-run.status.needs-attention")
        } else {
            label = strings.text("first-run.status.not-set-up")
        }
        var detail: String? = nil
        if plan.id == .consent, let consent = effectiveSetupConsent(record, defaultsVersion: defaultsVersion) {
            detail = consent.desktopApps
                ? strings.text("first-run.consent.desktop-on")
                : strings.text("first-run.consent.desktop-off")
        }
        steps.append(
            FirstRunStep(
                id: plan.id, title: plan.title, required: plan.required, done: state.done, skipped: state.skipped,
                label: label, detail: detail, findingCodes: state.done ? [] : codes))
        // After setup, an open required step is a problem at the registry's severity.
        if phase == .setUp && plan.required && !state.done {
            findings += codes.map { FirstRunFinding(code: $0, severity: severity(of: $0), step: plan.id) }
        }
    }
    if let code = firstRunApprovalsFinding(facts.approvals) {
        findings.append(FirstRunFinding(code: code, severity: severity(of: code), step: nil))
    }
    findings = findings.enumerated().sorted {
        (rank($0.element.severity), $0.offset) < (rank($1.element.severity), $1.offset)
    }.map(\.element)

    let requiredDone = steps.allSatisfy { !$0.required || $0.done }
    let resume = steps.first { !$0.done && !$0.skipped }
    let counted = findings.filter { $0.severity != .info }.count
    let tone: FirstRunTone = counted > 0 ? .attention : (phase == .firstRun ? .neutral : .normal)
    var progress: String? = nil
    if phase == .firstRun {
        if let resume = resume, let index = steps.firstIndex(of: resume) {
            progress = strings.text(
                "first-run.progress.step",
                ["step": String(index + 1), "total": String(steps.count)])
        } else {
            progress = strings.text("first-run.progress.plain")
        }
    }
    var details = steps.flatMap { step in step.findingCodes.map { "\(step.id.rawValue): \($0)" } }
    details += findings.filter { $0.step == nil }.map { "\($0.code) (\($0.severity.rawValue))" }
    if let ignored = ignored { details.append("setup record not used: \(ignored.rawValue)") }
    return FirstRunState(
        phase: phase, steps: steps, requiredStepsDone: requiredDone, resumeStep: resume?.id,
        headline: phase == .firstRun ? strings.text("first-run.headline") : nil, progressLine: progress,
        attentionLine: attentionCountLine(counted, strings: strings), tone: tone, findings: findings,
        approvalsTitle: firstRunApprovalsTitle(facts.approvals, everReady: facts.approvalsEverReady, strings: strings),
        details: details)
}

// MARK: - The old completion flag

/// What the first launch of a build with the record does with the old `UserDefaults`
/// flag, and the update to write when the outcome is `writeCompleted`. The old welcome
/// had no consent step, so only the required steps facts decide count here.
func firstRunLegacyMigration(
    flagSet: Bool, facts: FirstRunFacts, record: SetupRecord?, now: Date
) -> (outcome: SetupLegacyFlagOutcome, update: SetupRecordUpdate?) {
    let state = buildFirstRunState(facts: facts, record: record)
    let factStepsDone = state.steps.allSatisfy { !$0.required || $0.id == .consent || $0.done }
    let outcome = setupLegacyFlagOutcome(flagSet: flagSet, requiredStepsDone: factStepsDone, record: record)
    return (outcome, outcome == .writeCompleted ? setupLegacyCompletionUpdate(at: setupStamp(now)) : nil)
}
