// Local self-check for Start on the background service (status-start-agent-model.swift),
// part of status-model-check.swift. Not compiled into Browxai.app and not run in CI.
// Every SMAppService and launchctl answer comes from a fake; nothing touches launchd.

import Foundation

/// The world as `runStartAgent` sees it, with a log of the calls.
final class FakeStartAgentWorld {
    /// One answer per `readRegistration` call; the last repeats.
    var registrations: [LoginItemState] = [.notRegistered]
    var running = false
    var registerReturns = true
    var kick: StartAgentKickResult = .ok
    var comesUp = true
    private(set) var calls: [String] = []
    private(set) var progressLines: [String] = []
    private var readIndex = 0

    var seams: StartAgentSeams {
        StartAgentSeams(
            readRegistration: { [unowned self] in
                let value = self.registrations[min(self.readIndex, self.registrations.count - 1)]
                self.readIndex += 1
                return value
            },
            isRunning: { [unowned self] in self.running },
            register: { [unowned self] in
                self.calls.append("register")
                return self.registerReturns
            },
            kickstart: { [unowned self] in
                self.calls.append("kickstart")
                return self.kick
            },
            waitUntilRunning: { [unowned self] in
                self.calls.append("wait")
                return self.comesUp
            },
            progress: { [unowned self] line in self.progressLines.append(line) })
    }
}

extension StatusModelCheck {
    static func checkStartAgent() {
        // The plan, one case per branch and per registration state.
        check(startAgentPlan(.enabled, serviceRunning: false) == .kickstart, "start plan: registered, stopped -> kickstart")
        check(
            startAgentPlan(.notRegistered, serviceRunning: false) == .registerThenStart,
            "start plan: not registered -> register then start")
        check(
            startAgentPlan(.notFound, serviceRunning: false) == .registerThenStart,
            "start plan: not found -> register then start")
        check(
            startAgentPlan(.unknown("status 9"), serviceRunning: false) == .registerThenStart,
            "start plan: unreadable status -> register then start")
        check(
            startAgentPlan(.requiresApproval, serviceRunning: false) == .requiresApproval,
            "start plan: needs approval -> requires approval")
        check(
            startAgentPlan(.unsupportedMacOS12, serviceRunning: false) == .unavailableOnThisOS,
            "start plan: macOS 12 -> unavailable on this OS")
        for state: LoginItemState in [
            .enabled, .notRegistered, .notFound, .requiresApproval, .unsupportedMacOS12, .unknown("x"),
        ] {
            check(
                startAgentPlan(state, serviceRunning: true) == .alreadyRunning,
                "start plan: running wins over \(state.summary)")
        }
        check(startAgentPlanRegistersLoginItem(.registerThenStart), "start plan: register then start turns Start at login on")
        for plan: StartAgentPlan in [.kickstart, .requiresApproval, .alreadyRunning, .unavailableOnThisOS] {
            check(!startAgentPlanRegistersLoginItem(plan), "start plan: \(plan) leaves Start at login alone")
        }

        // Fresh install: register, the status turns enabled, kickstart, the service comes up.
        let fresh = FakeStartAgentWorld()
        fresh.registrations = [.notRegistered, .enabled]
        let freshOut = runStartAgent(fresh.seams)
        check(fresh.calls == ["register", "kickstart", "wait"], "start run: fresh install registers, then starts")
        check(fresh.progressLines == [startAgentRegisteringLine], "start run: fresh install shows the starting line")
        check(freshOut.message == startAgentStartedLoginOnLine, "start run: fresh install says Start at login is on")
        check(freshOut.actionTitle == nil, "start run: fresh install success has no button")

        // RunAtLoad started it already, so kickstart fails, yet the service is up.
        let raced = FakeStartAgentWorld()
        raced.registrations = [.notRegistered, .enabled]
        raced.kick = .failed
        check(
            runStartAgent(raced.seams).message == startAgentStartedLoginOnLine,
            "start run: a fresh registration that is up counts even when kickstart fails")

        // Register reports an error but the agent is registered: still starts.
        let already = FakeStartAgentWorld()
        already.registrations = [.notRegistered, .enabled]
        already.registerReturns = false
        check(
            runStartAgent(already.seams).message == startAgentStartedLoginOnLine,
            "start run: the status after register decides")

        // Fresh registration that never comes up: kickstart's failure is named.
        let down = FakeStartAgentWorld()
        down.registrations = [.notRegistered, .enabled]
        down.kick = .failed
        down.comesUp = false
        check(runStartAgent(down.seams).message == startAgentKickFailedLine, "start run: registered but not started is named")

        // Register lands on approval: the approval line with its button.
        let approval = FakeStartAgentWorld()
        approval.registrations = [.notRegistered, .requiresApproval]
        let approvalOut = runStartAgent(approval.seams)
        check(approvalOut == startAgentApprovalFeedback, "start run: register that needs approval says so")
        check(approvalOut.actionTitle == "Open Login Items", "start run: approval offers Open Login Items")
        check(approvalOut.action == .openLoginItemsSettings, "start run: the button opens Login Items")
        check(approval.calls == ["register"], "start run: approval does not kickstart")

        // Register fails, nothing loaded by hand either: one plain sentence.
        let refused = FakeStartAgentWorld()
        refused.registrations = [.notRegistered, .notRegistered]
        refused.registerReturns = false
        refused.kick = .failed
        let refusedOut = runStartAgent(refused.seams)
        check(refusedOut.message == startAgentRegisterFailedLine, "start run: a failed register is named")
        check(refused.calls == ["register", "kickstart"], "start run: a failed register tries a hand-loaded agent once")

        // Register fails, but an agent loaded by hand with launchctl starts.
        let byHand = FakeStartAgentWorld()
        byHand.registrations = [.notRegistered, .notRegistered]
        byHand.registerReturns = false
        check(runStartAgent(byHand.seams).message == startAgentStartedLine, "start run: a hand-loaded agent still starts")

        // An unsigned copy: no plist SMAppService can find.
        let unsigned = FakeStartAgentWorld()
        unsigned.registrations = [.notFound, .notFound]
        unsigned.registerReturns = false
        unsigned.kick = .failed
        check(runStartAgent(unsigned.seams).message == startAgentNotFoundLine, "start run: not found after register is named")

        // Registered and stopped: kickstart only, no register.
        let registered = FakeStartAgentWorld()
        registered.registrations = [.enabled]
        check(runStartAgent(registered.seams).message == startAgentStartedLine, "start run: registered agent starts")
        check(registered.calls == ["kickstart", "wait"], "start run: registered agent is not registered again")
        check(registered.progressLines.isEmpty, "start run: kickstart shows no registering line")

        let slow = FakeStartAgentWorld()
        slow.registrations = [.enabled]
        slow.comesUp = false
        check(runStartAgent(slow.seams).message == startAgentStillStartingLine, "start run: slow start says it is starting")

        let kickFail = FakeStartAgentWorld()
        kickFail.registrations = [.enabled]
        kickFail.kick = .failed
        check(runStartAgent(kickFail.seams).message == startAgentKickFailedLine, "start run: kickstart failure is named")
        check(kickFail.calls == ["kickstart"], "start run: a failed kickstart on a registered agent does not wait")

        let kickSlow = FakeStartAgentWorld()
        kickSlow.registrations = [.enabled]
        kickSlow.kick = .timedOut
        check(runStartAgent(kickSlow.seams).message == startAgentKickTimedOutLine, "start run: kickstart timeout is named")

        // Needs approval before Start: no register, no kickstart.
        let needs = FakeStartAgentWorld()
        needs.registrations = [.requiresApproval]
        check(runStartAgent(needs.seams) == startAgentApprovalFeedback, "start run: approval needed up front")
        check(needs.calls.isEmpty, "start run: approval needed up front calls nothing")

        // Already running: nothing at all.
        let up = FakeStartAgentWorld()
        up.registrations = [.enabled]
        up.running = true
        check(runStartAgent(up.seams).message == startAgentAlreadyRunningLine, "start run: already running says so")
        check(up.calls.isEmpty, "start run: already running calls nothing")

        // macOS 12: no register; kickstart for a hand-loaded agent, else the OS line.
        let old = FakeStartAgentWorld()
        old.registrations = [.unsupportedMacOS12]
        old.kick = .failed
        check(runStartAgent(old.seams).message == startAgentUnavailableLine, "start run: macOS 12 says what it needs")
        check(old.calls == ["kickstart"], "start run: macOS 12 never registers")

        // No line carries a path, an em dash or a raw launchctl word.
        let lines = [
            startAgentRegisteringLine, startAgentStartedLine, startAgentStartedLoginOnLine,
            startAgentStillStartingLine, startAgentAlreadyRunningLine, startAgentApprovalLine,
            startAgentUnavailableLine, startAgentRegisterFailedLine, startAgentNotFoundLine,
            startAgentKickFailedLine, startAgentKickTimedOutLine,
        ]
        for line in lines {
            check(!line.contains("/") && !line.contains("\u{2014}"), "start line has no path or em dash: \(line)")
            check(!line.lowercased().contains("launchctl"), "start line names no internal tool: \(line)")
        }

        // The approval button reaches every surface that shows the line.
        let snap = StatusSnapshot(
            daemon: .stopped, loginItem: .requiresApproval, helper: .notRunning, appVersion: "0.27.0",
            nodeVersion: nil, teamID: nil, daemonSocketPath: "/tmp/browxai.sock")
        let pop = buildPopoverModel(snap, feedback: startAgentApprovalFeedback)
        check(pop.feedback == startAgentApprovalLine, "start popover: the approval line shows")
        check(pop.feedbackActionTitle == "Open Login Items", "start popover: the approval button shows")
        check(pop.feedbackAction == .openLoginItemsSettings, "start popover: the button opens Login Items")
        let plain = buildPopoverModel(snap, feedback: ActionFeedback(message: "Copied"))
        check(plain.feedbackActionTitle == nil && plain.feedbackAction == .none, "start popover: a plain line has no button")
        let onb = buildOnboardingSetup(snap, feedback: startAgentApprovalFeedback)
        check(onb.feedback == startAgentApprovalLine, "start welcome: the setup step shows the line")
        check(onb.feedbackAction == .openLoginItemsSettings, "start welcome: the setup step offers Open Login Items")
        check(buildOnboardingSetup(snap).feedback == nil, "start welcome: no feedback, no line")
        let overview = buildCompanionOverview(snap, feedback: startAgentApprovalFeedback)
        check(
            overview.buttons.contains { $0.title == "Open Login Items" && $0.action == .openLoginItemsSettings },
            "start overview: the approval button shows")
        check(buildCompanionOverview(snap).buttons.isEmpty, "start overview: no feedback, no extra button")

        // After Start registers the agent, the next probe reads enabled and the switch is on.
        let after = StatusSnapshot(
            daemon: .running(pid: 42), loginItem: .enabled, helper: .notRunning, appVersion: "0.27.0",
            nodeVersion: nil, teamID: nil, daemonSocketPath: "/tmp/browxai.sock")
        let login = buildPopoverModel(after, feedback: ActionFeedback(message: startAgentStartedLoginOnLine))
            .rows.first { $0.title == "Start at login" }
        check(login?.control == .toggle(isOn: true), "start popover: Start at login reads on after Start registers")
        check(login?.action == .loginItemUnregister, "start popover: turning it off is the unchanged unregister")
    }
}
