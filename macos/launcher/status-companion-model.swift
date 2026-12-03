// Pure presentation model for the Browxai.app companion window. No AppKit.
//
// The window has a sidebar of panes. Each pane is built from the same StatusSnapshot
// the popover uses, and every control maps to an existing MenuRow.Action.

import Foundation

enum CompanionPane: Int, CaseIterable, Equatable {
    case overview
    case permissions

    var title: String {
        switch self {
        case .overview: return "Overview"
        case .permissions: return "Permissions"
        }
    }

    /// SF Symbol name for the sidebar row (macOS 11+).
    var symbolName: String {
        switch self {
        case .overview: return "gauge"
        case .permissions: return "hand.raised"
        }
    }
}

struct CompanionDetail: Equatable {
    let label: String
    let value: String
    /// Optional copy action (the socket path).
    let action: MenuRow.Action
    let actionTitle: String?
}

struct CompanionButton: Equatable {
    let title: String
    let action: MenuRow.Action
    let enabled: Bool
}

struct CompanionOverview: Equatable {
    let popover: PopoverModel
    let details: [CompanionDetail]
    let buttons: [CompanionButton]
}

struct PermissionCard: Equatable {
    let title: String
    let blurb: String
    let state: PopoverRowState
    let stateText: String
    let buttons: [CompanionButton]
}

func buildCompanionOverview(
    _ snapshot: StatusSnapshot,
    pendingAction: PendingAction? = nil,
    feedback: ActionFeedback? = nil,
    homeDirectory: String = NSHomeDirectory()
) -> CompanionOverview {
    let popover = buildPopoverModel(snapshot, pendingAction: pendingAction, feedback: feedback)
    let busy = pendingAction != nil

    let signature: String
    if let team = snapshot.teamID, !team.isEmpty {
        signature = "Signed by team \(team)"
    } else {
        signature = "Not signed"
    }
    let socket = abbreviateHomePath(snapshot.daemonSocketPath, homeDirectory: homeDirectory)
    let details = [
        CompanionDetail(
            label: "Version", value: popover.footer.replacingOccurrences(of: "Version ", with: ""),
            action: .none, actionTitle: nil),
        CompanionDetail(label: "Signature", value: signature, action: .none, actionTitle: nil),
        CompanionDetail(label: "Socket", value: socket, action: .copySocket, actionTitle: "Copy"),
    ]

    var buttons: [CompanionButton] = []
    if case .running = snapshot.daemon {
        buttons.append(
            CompanionButton(
                title: pendingAction == .daemonRestart ? "Restarting..." : "Restart service",
                action: .daemonRestart, enabled: !busy))
    }

    return CompanionOverview(popover: popover, details: details, buttons: buttons)
}

func buildPermissionCards(
    _ snapshot: StatusSnapshot,
    pendingAction: PendingAction? = nil
) -> [PermissionCard] {
    let busy = pendingAction != nil
    func card(
        title: String, blurb: String, granted: Bool?, settings: MenuRow.Action
    ) -> PermissionCard {
        switch granted {
        case .some(true):
            return PermissionCard(
                title: title, blurb: blurb, state: .ok, stateText: "Allowed",
                buttons: [CompanionButton(title: "Open Settings", action: settings, enabled: true)])
        case .some(false):
            let allow = pendingAction == .requestPermissions ? "Asking..." : "Allow"
            return PermissionCard(
                title: title, blurb: blurb, state: .warning, stateText: "Not allowed",
                buttons: [
                    CompanionButton(title: allow, action: .requestPermissions, enabled: !busy),
                    CompanionButton(title: "Open Settings", action: settings, enabled: true),
                ])
        case .none:
            return PermissionCard(
                title: title, blurb: blurb, state: .unknown,
                stateText: "Start the desktop helper to check this",
                buttons: [CompanionButton(title: "Open Settings", action: settings, enabled: true)])
        }
    }

    var accessibility: Bool?
    var screenRecording: Bool?
    if case .reachable(let summary) = snapshot.helper {
        accessibility = summary.accessibility
        screenRecording = summary.screenRecording
    }
    return [
        card(
            title: "Accessibility",
            blurb: "Lets Browxai read and control apps on this Mac.",
            granted: accessibility, settings: .openAccessibilitySettings),
        card(
            title: "Screen Recording",
            blurb: "Lets Browxai see what is on your screen.",
            granted: screenRecording, settings: .openScreenRecordingSettings),
    ]
}
