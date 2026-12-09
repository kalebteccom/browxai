// Pure presentation model for the Browxai.app status popover. No AppKit.
//
// Turns a StatusSnapshot plus the in-flight action and last feedback into friendly
// text, one health value for the icon badge, and the action each row exposes. Every
// action is an existing MenuRow.Action, so the popover adds no new capability.

import CoreGraphics
import Foundation

let statusPopoverWidth: CGFloat = 360
let statusPopoverHorizontalInset: CGFloat = 16
let statusPopoverFooterSpacing: CGFloat = 8
let statusPopoverCornerRadius: CGFloat = 12
let statusPopoverAnchorGap: CGFloat = 6
let statusPopoverScreenMargin: CGFloat = 8
let statusPopoverEscapeKeyCode: UInt16 = 53

/// Compute the screen frame for the borderless status menu panel anchored below
/// `anchorRect` (the status item button's screen rect), clamped inside `visibleFrame`.
func popoverPanelFrame(
    anchorRect: CGRect,
    panelSize: CGSize,
    visibleFrame: CGRect,
    gap: CGFloat = statusPopoverAnchorGap,
    edgeMargin: CGFloat = statusPopoverScreenMargin
) -> CGRect {
    let idealX = (anchorRect.midX - panelSize.width / 2).rounded()
    let minX = visibleFrame.minX + edgeMargin
    let maxX = visibleFrame.maxX - panelSize.width - edgeMargin
    let x: CGFloat
    if maxX >= minX {
        x = min(max(idealX, minX), maxX)
    } else {
        x = visibleFrame.minX
    }

    let topY = min(anchorRect.minY, visibleFrame.maxY) - gap
    let idealY = topY - panelSize.height
    let minY = visibleFrame.minY + edgeMargin
    let maxY = visibleFrame.maxY - panelSize.height
    let y: CGFloat
    if idealY >= minY {
        y = idealY
    } else if maxY >= minY {
        y = minY
    } else {
        y = maxY
    }

    return CGRect(x: x, y: y, width: panelSize.width, height: panelSize.height)
}

/// Resize an already-open panel while keeping its top edge anchored below the
/// menu bar and clamping its bounds inside `visibleFrame`.
func popoverResizedPanelFrame(
    currentFrame: CGRect,
    newSize: CGSize,
    visibleFrame: CGRect,
    edgeMargin: CGFloat = statusPopoverScreenMargin
) -> CGRect {
    let minX = visibleFrame.minX + edgeMargin
    let maxX = visibleFrame.maxX - newSize.width - edgeMargin
    let x: CGFloat
    if maxX >= minX {
        x = min(max(currentFrame.minX, minX), maxX)
    } else {
        x = visibleFrame.minX
    }

    let topY = min(currentFrame.maxY, visibleFrame.maxY)
    let idealY = topY - newSize.height
    let minY = visibleFrame.minY + edgeMargin
    let maxY = visibleFrame.maxY - newSize.height
    let y: CGFloat
    if idealY >= minY {
        y = idealY
    } else if maxY >= minY {
        y = minY
    } else {
        y = maxY
    }

    return CGRect(x: x, y: y, width: newSize.width, height: newSize.height)
}

/// Remaining horizontal space available for the version label in the panel footer.
func popoverFooterLabelAvailableWidth(
    panelWidth: CGFloat = statusPopoverWidth,
    horizontalInset: CGFloat = statusPopoverHorizontalInset,
    openButtonWidth: CGFloat,
    quitButtonWidth: CGFloat,
    spacing: CGFloat = statusPopoverFooterSpacing
) -> CGFloat {
    let innerWidth = panelWidth - horizontalInset * 2
    return max(0, innerWidth - openButtonWidth - quitButtonWidth - spacing * 2)
}

/// Pure decision for a global mouse-down event while the status menu panel is shown.
func shouldDismissPanelOnGlobalMouseDown(
    mouseLocation: CGPoint,
    panelFrame: CGRect,
    anchorFrame: CGRect?,
    modalActive: Bool
) -> Bool {
    if modalActive { return false }
    if panelFrame.contains(mouseLocation) { return false }
    if let anchor = anchorFrame, anchor.contains(mouseLocation) { return false }
    return true
}

enum PopoverLocalEventDecision: Equatable {
    case passThrough
    case dismissAndPassThrough
    case dismissAndConsume
}

/// Pure decision for a local mouse-down or key-down event while the status menu panel is shown.
func popoverLocalEventDecision(
    isKeyDown: Bool,
    keyCode: UInt16,
    isTargetPanelWindow: Bool,
    isTargetAnchorWindow: Bool,
    modalActive: Bool
) -> PopoverLocalEventDecision {
    if modalActive { return .passThrough }
    if isKeyDown {
        return keyCode == statusPopoverEscapeKeyCode ? .dismissAndConsume : .passThrough
    }
    if isTargetPanelWindow || isTargetAnchorWindow {
        return .passThrough
    }
    return .dismissAndPassThrough
}

/// Dismiss when another application becomes frontmost, never when Browxai itself activates.
func shouldDismissPanelOnActivatedApplication(activatedPID: Int32, ownPID: Int32) -> Bool {
    activatedPID != ownPID
}

/// Dismiss when another Browxai window (such as an approval alert or companion window) becomes key.
func shouldDismissPanelOnWindowDidBecomeKey(isPanelWindow: Bool) -> Bool {
    !isPanelWindow
}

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
    /// Localized footer action button labels (`popover.footer.open`, `popover.footer.quit`).
    var openButtonTitle: String = AppStrings.englishFallback.text("popover.footer.open")
    var quitButtonTitle: String = AppStrings.englishFallback.text("popover.footer.quit")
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
    finishSetupLine: String? = nil,
    strings: AppStrings = .mainBundle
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
        footer = strings.text(
            "popover.footer.version-with-node",
            ["version": snapshot.appVersion, "node": node])
    } else {
        footer = strings.text(
            "popover.footer.version",
            ["version": snapshot.appVersion])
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
        finishSetupLine: finishSetupLine,
        openButtonTitle: strings.text("popover.footer.open"),
        quitButtonTitle: strings.text("popover.footer.quit")
    )
}

/// Shown for the first moments after launch, before the first probe finishes.
func loadingPopoverModel(strings: AppStrings = .mainBundle) -> PopoverModel {
    PopoverModel(
        health: .stopped,
        headline: "Checking Browxai...",
        subline: "Reading status",
        serviceOn: false,
        serviceToggleAction: .none,
        serviceToggleEnabled: false,
        rows: [],
        feedback: nil,
        footer: "",
        openButtonTitle: strings.text("popover.footer.open"),
        quitButtonTitle: strings.text("popover.footer.quit")
    )
}
