// Local self-check for the app's first-run state (status-first-run-model.swift), part
// of status-model-check.swift. Not compiled into Browxai.app and not run in CI.

import Foundation

extension StatusModelCheck {
    static func firstRunSnapshot(
        daemon: DaemonState = .running(pid: 42), loginItem: LoginItemState = .enabled,
        helper: HelperProbeState = .reachable(HelperHelloSummary(helperVersion: "1", accessibility: true, screenRecording: true, stopped: false))
    ) -> StatusSnapshot {
        StatusSnapshot(
            daemon: daemon, loginItem: loginItem, helper: helper, appVersion: "0.0.0", nodeVersion: nil, teamID: nil,
            daemonSocketPath: "/tmp/browx.sock")
    }

    static func checkFirstRun() {
        let utc = TimeZone(identifier: "UTC")!
        let at = "2026-12-06T10:00:00Z"
        let consentApp = SetupRecord(consent: SetupConsent(defaultsVersion: 1, desktopApps: false, stamp: SetupStamp(by: .app, at: at)))
        let consentCLI = SetupRecord(consent: SetupConsent(defaultsVersion: 1, desktopApps: true, stamp: SetupStamp(by: .cli, at: at)))
        func ids(_ s: FirstRunState) -> [SetupStepID] { s.steps.map(\.id) }
        func step(_ s: FirstRunState, _ id: SetupStepID) -> FirstRunStep? { s.steps.first { $0.id == id } }

        // A fresh install: nothing registered, nothing recorded, the channel waiting.
        let fresh = FirstRunFacts(
            snapshot: firstRunSnapshot(daemon: .stopped, loginItem: .notRegistered, helper: .notRunning),
            connectedClients: [], commandOnPath: false)
        let s0 = buildFirstRunState(facts: fresh, record: nil, timeZone: utc)
        check(s0.phase == .firstRun && s0.headline == "Finish setting up Browxai", "first run: a fresh install shows Finish setting up")
        check(s0.tone == .neutral && s0.attentionLine == nil && s0.findings.isEmpty, "first run: a fresh install shows no error and no warning color")
        check(ids(s0) == [.welcome, .service, .clients, .consent, .command], "first run: desktop apps off leaves the permissions step out")
        check(s0.steps.filter { $0.id != .welcome }.allSatisfy { $0.label == "Not set up yet" && !$0.done }, "first run: every open step reads Not set up yet")
        check(s0.resumeStep == .service && s0.progressLine == "Finish setup (step 2 of 5)", "first run: resumes at the service, step 2 of 5, got \(String(describing: s0.progressLine))")
        check(step(s0, .service)?.findingCodes == ["service.not-registered"], "first run: Details name the service code")
        check(step(s0, .clients)?.findingCodes == ["client.none-connected"] && step(s0, .consent)?.findingCodes == ["consent.pending"], "first run: Details name the client and consent codes")
        check(s0.approvalsTitle == "Approvals: ready when Browxai starts", "first run: approvals waiting before any daemon reads as expected")
        check(!s0.requiredStepsDone, "first run: required steps open")
        check(s0.details.contains("service: service.not-registered") && !s0.details.contains { $0.contains("/") }, "first run: Details hold codes and no path")

        // Service approval pending: still the first-run voice, with the right code.
        let approval = buildFirstRunState(
            facts: FirstRunFacts(snapshot: firstRunSnapshot(daemon: .stopped, loginItem: .requiresApproval, helper: .notRunning)), record: nil)
        check(step(approval, .service)?.findingCodes == ["service.needs-approval"] && approval.tone == .neutral, "first run: needs approval is a step to do, not an error")

        // Desktop apps on: the permissions step applies and is required.
        var desk = fresh
        desk.desktopAppsEnabled = true
        let s1 = buildFirstRunState(facts: desk, record: nil)
        check(ids(s1) == [.welcome, .service, .clients, .consent, .permissions, .command], "permissions: a step when desktop apps are on")
        check(step(s1, .permissions)?.required == true && step(s1, .permissions)?.findingCodes == ["helper.not-running"], "permissions: required, the helper code under Details")
        desk.snapshot = firstRunSnapshot(helper: .reachable(HelperHelloSummary(helperVersion: "1", accessibility: false, screenRecording: true, stopped: false)))
        check(step(buildFirstRunState(facts: desk, record: nil), .permissions)?.findingCodes == ["permission.accessibility-missing"], "permissions: Accessibility missing")
        desk.snapshot = firstRunSnapshot(helper: .reachable(HelperHelloSummary(helperVersion: "1", accessibility: true, screenRecording: false, stopped: false)))
        check(step(buildFirstRunState(facts: desk, record: nil), .permissions)?.findingCodes == ["permission.screen-recording-missing"], "permissions: Screen Recording missing")
        // Desktop apps off: missing permissions never block, whatever the helper says.
        var browserOnly = FirstRunFacts(
            snapshot: firstRunSnapshot(helper: .reachable(HelperHelloSummary(helperVersion: "1", accessibility: false, screenRecording: false, stopped: false))),
            connectedClients: ["claude-desktop"], commandOnPath: true)
        browserOnly.approvals = .ready
        let s2 = buildFirstRunState(facts: browserOnly, record: consentApp, timeZone: utc)
        check(s2.requiredStepsDone && step(s2, .permissions) == nil, "permissions: not required when desktop apps are off")

        // Everything done but not yet completed once: still first run, at the Done screen.
        check(s2.phase == .firstRun && s2.resumeStep == nil && s2.progressLine == "Finish setup" && s2.tone == .neutral, "first run: all done, waiting for Done")
        check(s2.steps.allSatisfy { $0.done && $0.label == "Done" }, "first run: steps done in this app read Done")
        check(step(s2, .consent)?.detail == "Desktop apps off", "consent: shows the recorded answer")
        check(s2.approvalsTitle == "Approvals: Ready", "approvals: ready once connected")

        // Steps finished on the other surface say where and when.
        let s3 = buildFirstRunState(facts: browserOnly, record: consentCLI, timeZone: utc)
        check(step(s3, .consent)?.label == "Done in the command line on 6 December" && step(s3, .consent)?.detail == "Desktop apps on", "labels: consent done in the command line, got \(String(describing: step(s3, .consent)?.label))")
        check(step(s3, .service)?.label == "Done", "labels: a fact-backed step is Done, whatever wrote the record")
        check(setupDoneLabel(SetupStamp(by: .app, at: at), viewedFrom: .cli, timeZone: utc) == "Done in the Browxai app", "labels: the CLI names the app")
        check(setupDoneLabel(SetupStamp(by: .appLegacy, at: at), viewedFrom: .cli, timeZone: utc) == "Done in the Browxai app", "labels: the legacy migration is the app's")
        check(setupDoneLabel(SetupStamp(by: .appLegacy, at: at), viewedFrom: .app, timeZone: utc) == "Done", "labels: the app's own answer is Done")
        check(setupDoneLabel(SetupStamp(by: .cli, at: at), viewedFrom: .cli, timeZone: utc) == "Done", "labels: the CLI's own answer is Done")
        check(setupDoneLabel(nil, viewedFrom: .app, timeZone: utc) == "Done", "labels: no stamp is Done")
        check(setupStampDay("2026-12-31T23:30:00Z", timeZone: TimeZone(identifier: "Europe/Madrid")!) == "1 January", "labels: the day is the local day")
        check(setupStampDay("2026-12-06T10:00:00Z", timeZone: TimeZone(identifier: "America/Los_Angeles")!) == "6 December", "labels: the local day west of UTC")
        check(setupStampDay("not a stamp", timeZone: utc) == nil, "labels: no day for a bad stamp")

        // An older consent counts as missing; a skipped optional step stays skipped until done.
        let s4 = buildFirstRunState(facts: browserOnly, record: consentApp, defaultsVersion: 2)
        check(step(s4, .consent)?.done == false && step(s4, .consent)?.label == "Not set up yet" && s4.resumeStep == .consent, "consent: an older default set asks again")
        var skippedRecord = consentApp
        skippedRecord.skipped = [.clients: SetupStamp(by: .cli, at: at), .command: SetupStamp(by: .app, at: at)]
        var noClients = browserOnly
        noClients.connectedClients = []
        let s5 = buildFirstRunState(facts: noClients, record: skippedRecord)
        check(step(s5, .clients)?.skipped == true && step(s5, .clients)?.label == "Skipped for now", "skip: a skipped step reads Skipped for now")
        check(step(s5, .command)?.done == true && step(s5, .command)?.skipped == false, "skip: a skipped step whose facts turn true is done")
        check(s5.resumeStep == nil, "skip: resume passes over skipped steps")

        // Reality beats the record: after completedOnce, a stopped service needs attention.
        var completed = consentApp
        completed.completedOnce = SetupStamp(by: .app, at: at)
        var stopped = browserOnly
        stopped.snapshot = firstRunSnapshot(daemon: .stopped)
        let s6 = buildFirstRunState(facts: stopped, record: completed)
        check(s6.phase == .setUp && s6.headline == nil && s6.progressLine == nil, "set up: no first-run headline after completedOnce")
        check(step(s6, .service)?.done == false && step(s6, .service)?.label == "Needs attention", "set up: facts reopen a step after completedOnce")
        check(s6.findings == [FirstRunFinding(code: "service.not-running", severity: .blocking, step: .service)], "set up: the stopped service is a blocking finding")
        check(s6.tone == .attention && s6.attentionLine == "1 thing needs attention", "set up: one thing needs attention")
        let s7 = buildFirstRunState(facts: browserOnly, record: completed)
        check(s7.tone == .normal && s7.findings.isEmpty && s7.attentionLine == nil, "set up: all good is the normal look")
        // An optional step left open after setup is no problem here; the Health pane lists it.
        check(buildFirstRunState(facts: noClients, record: completed).tone == .normal, "set up: an optional open step does not warn")
        // An older consent after setup is an info finding: shown, not counted.
        let s8 = buildFirstRunState(facts: browserOnly, record: completed, defaultsVersion: 2)
        check(s8.findings.map(\.code) == ["consent.pending"] && s8.findings.first?.severity == .info && s8.tone == .normal, "set up: a new default set is info, not a warning")
        // Answering checks: running but silent is its own code.
        var silent = browserOnly
        silent.serviceAnswering = false
        check(step(buildFirstRunState(facts: silent, record: completed), .service)?.findingCodes == ["service.not-answering"], "set up: a silent service")
        // macOS 12 has no SMAppService: a running service is done.
        var mac12 = browserOnly
        mac12.snapshot = firstRunSnapshot(loginItem: .unsupportedMacOS12)
        check(step(buildFirstRunState(facts: mac12, record: completed), .service)?.done == true, "set up: macOS 12 with the service running")
        mac12.snapshot = firstRunSnapshot(daemon: .stopped, loginItem: .unsupportedMacOS12)
        check(step(buildFirstRunState(facts: mac12, record: completed), .service)?.findingCodes == ["service.not-running"], "set up: macOS 12 with the service stopped")

        // Problems no step fixes keep their real severity, even on first run.
        var failed = fresh
        failed.approvals = .off(.failed(code: "socket"))
        let s9 = buildFirstRunState(facts: failed, record: nil)
        check(s9.phase == .firstRun && s9.tone == .attention && s9.attentionLine == "1 thing needs attention", "real failure: the channel failing shows on first run")
        check(s9.findings == [FirstRunFinding(code: "approvals.channel-failed", severity: .attention, step: nil)], "real failure: the channel code")
        check(s9.approvalsTitle == "Approvals: Not connected (channel could not start)", "real failure: the approvals row keeps its reason")
        var unsigned = fresh
        unsigned.approvals = .off(.unsigned)
        let s10 = buildFirstRunState(facts: unsigned, record: nil)
        check(s10.findings.map(\.code) == ["approvals.unsigned-build"] && s10.tone == .neutral, "real failure: an unsigned build is info")
        var another = browserOnly
        another.approvals = .off(.anotherInstance)
        another.snapshot = firstRunSnapshot(daemon: .stopped)
        let s11 = buildFirstRunState(facts: another, record: completed)
        check(s11.findings.map(\.code) == ["service.not-running", "approvals.another-copy"] && s11.attentionLine == "2 things need attention", "set up: worst first, both counted")
        var waitedBefore = browserOnly
        waitedBefore.approvals = .waiting
        waitedBefore.approvalsEverReady = true
        check(buildFirstRunState(facts: waitedBefore, record: completed).approvalsTitle == "Approvals: Not connected", "approvals: a channel that was ready and dropped says so")

        // Every code the model raises is in the registry, mapped to the same step.
        let raised = [s0, approval, s1, s6, s8, s9, s10, s11].flatMap { $0.steps.flatMap { step in step.findingCodes.map { (step.id.rawValue, $0) } } }
        for (stepID, code) in raised {
            let spec = doctorFindingSpecs.first { $0.code == code }
            check(spec != nil && spec?.step == stepID, "registry: \(code) maps to the \(stepID) step")
        }
        for code in ["approvals.channel-failed", "approvals.another-copy", "approvals.unsigned-build"] {
            check(doctorFindingSpecs.first { $0.code == code }?.step == nil, "registry: \(code) has no step")
        }

        // A record ignored for a reason shows the reason under Details only.
        let s12 = buildFirstRunState(facts: fresh, record: nil, ignored: .unsupportedVersion)
        check(s12.details.last == "setup record not used: unsupported-version" && s12.headline == "Finish setting up Browxai", "ignored record: starts from facts, the reason under Details")

        // Client cards: neutral before setup completes once.
        check(firstRunUnconnectedClientCard(.firstRun) == ("Not added yet", .off), "client card: Not added yet on first run")
        check(firstRunUnconnectedClientCard(.setUp) == ("Not connected", .warning), "client card: Not connected after setup")

        // The old completion flag.
        let now = Date(timeIntervalSince1970: 1_796_558_400)
        let m1 = firstRunLegacyMigration(flagSet: true, facts: browserOnly, record: nil, now: now)
        check(m1.outcome == .writeCompleted && m1.update == setupLegacyCompletionUpdate(at: "2026-12-06T12:00:00Z"), "legacy: flag set and facts done writes completedOnce, consent not needed")
        let m2 = firstRunLegacyMigration(flagSet: true, facts: stopped, record: nil, now: now)
        check(m2.outcome == .finishRow && m2.update == nil, "legacy: flag set with the service stopped shows the row")
        var deskMissing = browserOnly
        deskMissing.desktopAppsEnabled = true
        deskMissing.snapshot = firstRunSnapshot(helper: .notRunning)
        check(firstRunLegacyMigration(flagSet: true, facts: deskMissing, record: nil, now: now).outcome == .finishRow, "legacy: desktop apps on and the helper down shows the row")
        check(firstRunLegacyMigration(flagSet: false, facts: browserOnly, record: nil, now: now).outcome == SetupLegacyFlagOutcome.none, "legacy: no flag, nothing")
        check(firstRunLegacyMigration(flagSet: true, facts: browserOnly, record: completed, now: now).outcome == SetupLegacyFlagOutcome.none, "legacy: already completed, nothing")
    }
}
