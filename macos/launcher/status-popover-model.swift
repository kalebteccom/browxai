// Pure presentation model for the Browxai.app status popover. No AppKit.
//
// Turns a StatusSnapshot plus the in-flight action and last feedback into friendly
// text, one health value for the icon badge, and the action each row exposes. Every
// action is an existing MenuRow.Action, so the popover adds no new capability.

import Foundation

enum OverallHealth: Equatable {
    /// Daemon running and the helper has what it needs (or the helper is not part of the picture).
    case healthy
    /// Something the user can fix: helper not running, a permission missing, login item needs approval.
    case attention
    /// Daemon stopped.
    case stopped
}

enum PopoverRowState: Equatable {
    case ok
    case warning
    case off
    case unknown
}

enum PopoverRowControl: Equatable {
    case button
    /// A switch showing `isOn`. Flipping it runs `PopoverRow.action`, which is the action
    /// that moves to the opposite state.
    case toggle(isOn: Bool)
}

struct PopoverRow: Equatable {
    let title: String
    let detail: String
    let state: PopoverRowState
    let actionTitle: String?
    let action: MenuRow.Action
    let actionEnabled: Bool
    var control: PopoverRowControl = .button
}

struct PopoverModel: Equatable {
    let health: OverallHealth
    let headline: String
    let subline: String
    /// Position of the master switch (the background service).
    let serviceOn: Bool
    /// Action the master switch triggers when flipped: start when off, stop when on.
    let serviceToggleAction: MenuRow.Action
    let serviceToggleEnabled: Bool
    let rows: [PopoverRow]
    let feedback: String?
    let footer: String
    /// "Update available: 0.27.0" above the footer while a newer version is offered.
    var updateHint: String? = nil
    /// A button under the feedback line, from `ActionFeedback.actionTitle`.
    var feedbackActionTitle: String? = nil
    var feedbackAction: MenuRow.Action = .none
    /// "Finish setup (step 3 of 5)" row at the top of the popover and Overview until setup completes.
    var finishSetupLine: String? = nil
}

func overallHealth(for snapshot: StatusSnapshot) -> OverallHealth {
    switch snapshot.daemon {
    case .stopped:
        return .stopped
    case .unknown:
        return .attention
    case .running:
        break
    }
    switch snapshot.helper {
    case .reachable(let summary):
        if summary.stopped || !summary.accessibility || !summary.screenRecording {
            return .attention
        }
    case .notRunning, .unreachable:
        return .attention
    }
    if snapshot.loginItem == .requiresApproval {
        return .attention
    }
    return .healthy
}

func buildPopoverModel(
    _ snapshot: StatusSnapshot,
    pendingAction: PendingAction? = nil,
    feedback: ActionFeedback? = nil,
    updateHint: String? = nil,
    finishSetupLine: String? = nil
) -> PopoverModel {
    let busy = pendingAction != nil
    let health = overallHealth(for: snapshot)

    // Headline and subline
    let headline: String
    let subline: String
    switch health {
    case .healthy:
        headline = "Browxai is running"
        subline = "Ready for your AI tools"
    case .stopped:
        headline = "Browxai is stopped"
        subline = "Turn it on to connect AI tools"
    case .attention:
        switch snapshot.daemon {
        case .unknown:
            headline = "Couldn't read Browxai status"
            subline = "Try turning it off and on again"
        default:
            headline = "Browxai needs attention"
            switch snapshot.helper {
            case .notRunning:
                subline = "The desktop helper isn't running"
            case .unreachable:
                subline = "The desktop helper isn't answering"
            case .reachable(let summary):
                if summary.stopped {
                    subline = "The desktop helper is paused"
                } else if !summary.accessibility && !summary.screenRecording {
                    subline = "Accessibility and Screen Recording are off"
                } else if !summary.accessibility {
                    subline = "Accessibility is off"
                } else if !summary.screenRecording {
                    subline = "Screen Recording is off"
                } else {
                    subline = "Login item needs approval"
                }
            }
        }
    }

    // Master switch
    var serviceOn = false
    if case .running = snapshot.daemon { serviceOn = true }
    let toggleAction: MenuRow.Action = serviceOn ? .daemonStop : .daemonStart

    var rows: [PopoverRow] = []

    // Background service
    let serviceDetail: String
    let serviceState: PopoverRowState
    switch snapshot.daemon {
    case .running(let pid):
        serviceDetail = pid.map { "Running (process \($0))" } ?? "Running"
        serviceState = .ok
    case .stopped:
        serviceDetail = "Stopped"
        serviceState = .off
    case .unknown(let detail):
        serviceDetail = "Unknown (\(detail))"
        serviceState = .unknown
    }
    rows.append(
        PopoverRow(
            title: "Background service", detail: serviceDetail, state: serviceState,
            actionTitle: nil, action: .none, actionEnabled: false))

    // Desktop helper and permissions
    switch snapshot.helper {
    case .reachable(let summary):
        let stopTitle = pendingAction == .stopHelper ? "Stopping..." : "Stop"
        rows.append(
            PopoverRow(
                title: "Desktop helper",
                detail: summary.stopped
                    ? "Paused (v\(summary.helperVersion))" : "Running (v\(summary.helperVersion))",
                state: summary.stopped ? .warning : .ok,
                actionTitle: stopTitle, action: .stopHelper, actionEnabled: !busy))
        let missing = !summary.accessibility || !summary.screenRecording
        let allowTitle = pendingAction == .requestPermissions ? "Asking..." : "Allow"
        rows.append(
            PopoverRow(
                title: "Accessibility",
                detail: summary.accessibility ? "Allowed" : "Not allowed",
                state: summary.accessibility ? .ok : .warning,
                actionTitle: summary.accessibility ? nil : allowTitle,
                action: summary.accessibility ? .none : .requestPermissions,
                actionEnabled: !busy && missing))
        rows.append(
            PopoverRow(
                title: "Screen Recording",
                detail: summary.screenRecording ? "Allowed" : "Not allowed",
                state: summary.screenRecording ? .ok : .warning,
                actionTitle: summary.screenRecording ? nil : allowTitle,
                action: summary.screenRecording ? .none : .requestPermissions,
                actionEnabled: !busy && missing))
    case .notRunning:
        let startTitle = pendingAction == .startHelper ? "Starting..." : "Start"
        rows.append(
            PopoverRow(
                title: "Desktop helper", detail: "Not running", state: .warning,
                actionTitle: startTitle, action: .startHelper, actionEnabled: !busy))
        rows.append(
            PopoverRow(
                title: "Accessibility", detail: "Needs the helper", state: .unknown,
                actionTitle: nil, action: .none, actionEnabled: false))
        rows.append(
            PopoverRow(
                title: "Screen Recording", detail: "Needs the helper", state: .unknown,
                actionTitle: nil, action: .none, actionEnabled: false))
    case .unreachable(let reason):
        rows.append(
            PopoverRow(
                title: "Desktop helper", detail: "Not answering (\(reason))", state: .warning,
                actionTitle: nil, action: .none, actionEnabled: false))
        rows.append(
            PopoverRow(
                title: "Accessibility", detail: "Unknown", state: .unknown,
                actionTitle: nil, action: .none, actionEnabled: false))
        rows.append(
            PopoverRow(
                title: "Screen Recording", detail: "Unknown", state: .unknown,
                actionTitle: nil, action: .none, actionEnabled: false))
    }

    // Start at login
    switch snapshot.loginItem {
    case .enabled:
        rows.append(
            PopoverRow(
                title: "Start at login", detail: "On", state: .ok,
                actionTitle: nil, action: .loginItemUnregister, actionEnabled: !busy,
                control: .toggle(isOn: true)))
    case .notRegistered:
        rows.append(
            PopoverRow(
                title: "Start at login", detail: "Off", state: .off,
                actionTitle: nil, action: .loginItemRegister, actionEnabled: !busy,
                control: .toggle(isOn: false)))
    case .requiresApproval:
        rows.append(
            PopoverRow(
                title: "Start at login", detail: "Needs your approval", state: .warning,
                actionTitle: "Open Settings", action: .openLoginItemsSettings, actionEnabled: true))
    case .unsupportedMacOS12:
        rows.append(
            PopoverRow(
                title: "Start at login", detail: "Needs macOS 13 or later", state: .unknown,
                actionTitle: nil, action: .none, actionEnabled: false))
    case .notFound:
        rows.append(
            PopoverRow(
                title: "Start at login", detail: "Needs the signed app", state: .unknown,
                actionTitle: nil, action: .none, actionEnabled: false))
    case .unknown(let detail):
        rows.append(
            PopoverRow(
                title: "Start at login", detail: "Unknown (\(detail))", state: .unknown,
                actionTitle: nil, action: .none, actionEnabled: false))
    }

    let footer: String
    if let node = snapshot.nodeVersion, !node.isEmpty {
        footer = "Version \(snapshot.appVersion) (Node \(node))"
    } else {
        footer = "Version \(snapshot.appVersion)"
    }

    let feedbackText = feedback.flatMap { $0.message.isEmpty ? nil : $0.message }
    let feedbackButton = feedbackText == nil ? nil : feedback?.actionTitle

    return PopoverModel(
        health: health,
        headline: headline,
        subline: subline,
        serviceOn: serviceOn,
        serviceToggleAction: toggleAction,
        serviceToggleEnabled: !busy,
        rows: rows,
        feedback: feedbackText,
        footer: footer,
        updateHint: updateHint,
        feedbackActionTitle: feedbackButton,
        feedbackAction: feedbackButton == nil ? .none : feedback?.action ?? .none,
        finishSetupLine: finishSetupLine
    )
}

/// Shown for the first moments after launch, before the first probe finishes.
func loadingPopoverModel() -> PopoverModel {
    PopoverModel(
        health: .stopped,
        headline: "Checking Browxai...",
        subline: "Reading status",
        serviceOn: false,
        serviceToggleAction: .none,
        serviceToggleEnabled: false,
        rows: [],
        feedback: nil,
        footer: ""
    )
}
