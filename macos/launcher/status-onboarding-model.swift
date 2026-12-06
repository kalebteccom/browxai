// Pure model for the Browxai.app first-run welcome. No AppKit.
//
// Three steps: Welcome, Set up (live checklist) and Done (connect a client). Every
// button maps to an existing MenuRow.Action. Whether the welcome has been seen is one
// UserDefaults flag owned by the caller.

import Foundation

let onboardingCompletedDefaultsKey = "com.kalebtec.browxai.onboarding.completed.v1"

enum OnboardingStep: Int, CaseIterable, Equatable {
    case welcome
    case setup
    case done

    var next: OnboardingStep? { OnboardingStep(rawValue: rawValue + 1) }
    var previous: OnboardingStep? { OnboardingStep(rawValue: rawValue - 1) }

    var title: String {
        switch self {
        case .welcome: return "Welcome to Browxai"
        case .setup: return "Set up Browxai"
        case .done: return "You're all set"
        }
    }

    /// "1 of 3" style position for the footer.
    var position: String { "\(rawValue + 1) of \(OnboardingStep.allCases.count)" }
}

func shouldShowOnboarding(completedFlag: Bool) -> Bool {
    !completedFlag
}

struct OnboardingSetup: Equatable {
    let rows: [PopoverRow]
    /// Background service running, helper answering, Accessibility and Screen Recording allowed.
    let requiredReady: Bool
    let summary: String
    /// The last action's line, so a Start that fails shows why on this page too.
    var feedback: String? = nil
    var feedbackActionTitle: String? = nil
    var feedbackAction: MenuRow.Action = .none
}

func buildOnboardingSetup(
    _ snapshot: StatusSnapshot,
    pendingAction: PendingAction? = nil,
    feedback: ActionFeedback? = nil
) -> OnboardingSetup {
    let busy = pendingAction != nil
    let popover = buildPopoverModel(snapshot, pendingAction: pendingAction, feedback: feedback)
    var rows = popover.rows

    // The service row has no button in the popover (the header switch does that job).
    if let index = rows.firstIndex(where: { $0.title == "Background service" }) {
        let row = rows[index]
        switch snapshot.daemon {
        case .running:
            break
        case .stopped, .unknown:
            let title = pendingAction == .daemonStart ? "Starting..." : "Start"
            rows[index] = PopoverRow(
                title: row.title, detail: row.detail, state: row.state,
                actionTitle: title, action: .daemonStart, actionEnabled: !busy)
        }
    }

    var ready = false
    if case .running = snapshot.daemon, case .reachable(let summary) = snapshot.helper {
        ready = !summary.stopped && summary.accessibility && summary.screenRecording
    }

    let summary: String
    if ready {
        summary = "Everything Browxai needs is on."
    } else {
        switch snapshot.daemon {
        case .running:
            summary = "Turn on what's marked orange. This page updates as you go."
        case .stopped, .unknown:
            summary = "Start the background service first."
        }
    }
    return OnboardingSetup(
        rows: rows, requiredReady: ready, summary: summary, feedback: popover.feedback,
        feedbackActionTitle: popover.feedbackActionTitle, feedbackAction: popover.feedbackAction)
}

/// Label for the primary button on a step.
func onboardingPrimaryTitle(_ step: OnboardingStep, setup: OnboardingSetup?) -> String {
    switch step {
    case .welcome: return "Get started"
    case .setup: return (setup?.requiredReady ?? false) ? "Continue" : "Continue anyway"
    case .done: return "Finish"
    }
}
