// Pure plan and runner for Start on the background service, the login agent that
// runs `browxai serve`. No AppKit, no ServiceManagement, no processes: every fact and
// every system call arrives through StartAgentSeams, so status-start-agent-check.swift
// drives each branch with fakes.
//
// `launchctl kickstart` starts only a job launchd already knows. On a fresh install
// nothing has registered the agent, so kickstart alone has no service to start. Start
// reads the SMAppService status first and registers the agent when it is missing.
// Registering is the same SMAppService register call the Start at login switch makes
// (`registerLoginAgentService` in status-actions.swift), with the same bundled plist,
// so the agent runs with exactly the program, arguments and environment it had.
//
// Side effect, on purpose: a registered agent is what the Start at login switch shows
// as on. When Start registers the agent, Start at login is on afterwards, and the
// switch reads on at the next status probe (the one that ends the action). Turning
// Start at login off later is unchanged: the switch still makes the one SMAppService
// unregister call it made before, and nothing here adds a stop to it.

import Foundation

enum StartAgentPlan: Equatable {
    /// Registered and not running: ask launchd to start the job it knows.
    case kickstart
    /// Not registered, or the status could not be read: register, then start.
    case registerThenStart
    /// Registered but switched off in System Settings, Login Items. Only the person can allow it.
    case requiresApproval
    /// The service already runs. Nothing to do.
    case alreadyRunning
    /// No SMAppService on this macOS, so the app cannot register the agent. Start still
    /// tries kickstart for an agent loaded by hand with launchctl.
    case unavailableOnThisOS
}

/// What Start does, from the SMAppService status of the agent and whether launchd
/// reports it running. A running service wins over any registration state.
func startAgentPlan(_ registration: LoginItemState, serviceRunning: Bool) -> StartAgentPlan {
    if serviceRunning { return .alreadyRunning }
    switch registration {
    case .enabled:
        return .kickstart
    case .notRegistered, .notFound, .unknown:
        return .registerThenStart
    case .requiresApproval:
        return .requiresApproval
    case .unsupportedMacOS12:
        return .unavailableOnThisOS
    }
}

/// True for the one plan that turns Start at login on as a side effect.
func startAgentPlanRegistersLoginItem(_ plan: StartAgentPlan) -> Bool {
    plan == .registerThenStart
}

// MARK: - Lines the app shows

let startAgentRegisteringLine = "Starting the Browxai service"
let startAgentStartedLine = "Browxai service started"
let startAgentStartedLoginOnLine = "Browxai service started. Start at login is now on."
let startAgentStillStartingLine = "The Browxai service is starting"
let startAgentAlreadyRunningLine = "The Browxai service is already running"
let startAgentApprovalLine = "macOS needs your approval: open Login Items"
let startAgentApprovalButtonTitle = "Open Login Items"
let startAgentUnavailableLine = "Starting the Browxai service from the app needs macOS 13 or later."
let startAgentRegisterFailedLine = "macOS did not register the Browxai service."
let startAgentNotFoundLine = "macOS found no Browxai service to register in this copy of the app."
let startAgentKickFailedLine = "macOS did not start the Browxai service."
let startAgentKickTimedOutLine = "macOS did not answer the request to start the Browxai service."

let startAgentApprovalFeedback = ActionFeedback(
    message: startAgentApprovalLine,
    actionTitle: startAgentApprovalButtonTitle,
    action: .openLoginItemsSettings)

// MARK: - Seams and runner

enum StartAgentKickResult: Equatable {
    case ok
    case failed
    case timedOut
}

/// The system calls Start needs. The app's copy reads SMAppService and launchctl;
/// the self-check passes fakes.
struct StartAgentSeams {
    /// SMAppService status of the agent.
    var readRegistration: () -> LoginItemState
    /// launchd reports the agent running now.
    var isRunning: () -> Bool
    /// SMAppService register. True when the call returned without an error.
    var register: () -> Bool
    /// `launchctl kickstart` on the agent's gui target.
    var kickstart: () -> StartAgentKickResult
    /// Poll until launchd reports the agent running, with a deadline.
    var waitUntilRunning: () -> Bool
    /// A line to show while the action still runs.
    var progress: (String) -> Void
}

/// Run Start through `seams` and return the one line the app shows. Every failure
/// returns a line that names it; nothing is swallowed.
func runStartAgent(_ seams: StartAgentSeams) -> ActionFeedback {
    let plan = startAgentPlan(seams.readRegistration(), serviceRunning: seams.isRunning())
    switch plan {
    case .alreadyRunning:
        return ActionFeedback(message: startAgentAlreadyRunningLine)
    case .unavailableOnThisOS:
        return kickstartOrReport(seams, ActionFeedback(message: startAgentUnavailableLine))
    case .requiresApproval:
        return startAgentApprovalFeedback
    case .kickstart:
        return startRegisteredAgent(seams, registeredNow: false)
    case .registerThenStart:
        seams.progress(startAgentRegisteringLine)
        // The status after the call decides, so a register that reports an error for an
        // agent that is in fact registered still starts it. The app's seam logs the error.
        _ = seams.register()
        switch seams.readRegistration() {
        case .enabled:
            return startRegisteredAgent(seams, registeredNow: true)
        case .requiresApproval:
            return startAgentApprovalFeedback
        case .notFound:
            return kickstartOrReport(seams, ActionFeedback(message: startAgentNotFoundLine))
        case .notRegistered, .unknown, .unsupportedMacOS12:
            return kickstartOrReport(seams, ActionFeedback(message: startAgentRegisterFailedLine))
        }
    }
}

/// Last resort when SMAppService cannot hold the agent: a plain launchd agent loaded by
/// hand under the same label (the launcher's printed launchctl route) still starts with
/// kickstart, as Start did before. When that fails too, `failure` is the line.
private func kickstartOrReport(_ seams: StartAgentSeams, _ failure: ActionFeedback) -> ActionFeedback {
    if seams.kickstart() == .ok, seams.waitUntilRunning() {
        return ActionFeedback(message: startAgentStartedLine)
    }
    return failure
}

/// Kickstart a registered agent and wait for it. A fresh registration also gets the
/// wait when kickstart fails: RunAtLoad may have started the agent already.
private func startRegisteredAgent(_ seams: StartAgentSeams, registeredNow: Bool) -> ActionFeedback {
    let kick = seams.kickstart()
    if kick == .ok || registeredNow {
        if seams.waitUntilRunning() {
            return ActionFeedback(message: registeredNow ? startAgentStartedLoginOnLine : startAgentStartedLine)
        }
    }
    switch kick {
    case .ok:
        return ActionFeedback(message: startAgentStillStartingLine)
    case .failed:
        return ActionFeedback(message: startAgentKickFailedLine)
    case .timedOut:
        return ActionFeedback(message: startAgentKickTimedOutLine)
    }
}
