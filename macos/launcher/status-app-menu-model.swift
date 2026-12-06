// Pure model for the "Browxai" application menu at the top left of the screen
// (RFC 0022 R3, section 4.8) and the "Check for Updates..." row in the status
// item menu. No AppKit: status-bar.swift maps each command to its selector and
// target, and its `validateMenuItem` reads `appMenuItemEnabled` by tag.
//
// The main menu is built once, when the app first takes a Dock icon, so the
// enabled state is decided at validation time from the same update phase the
// Settings pane's button reads. The title never changes.

import Foundation

/// One command in the application menu. The raw value is the `NSMenuItem` tag,
/// so `validateMenuItem` can find the command without comparing titles. Zero is
/// left out: it is the tag of every item this model did not build.
enum AppMenuCommand: Int, CaseIterable, Equatable {
    case about = 1
    case checkForUpdates = 2
    case hide = 3
    case hideOthers = 4
    case quit = 5
}

enum AppMenuModifier: Equatable {
    case command
    case option
}

struct AppMenuItem: Equatable {
    /// Nil for a separator.
    let command: AppMenuCommand?
    let title: String
    let keyEquivalent: String
    let modifiers: [AppMenuModifier]

    var isSeparator: Bool { command == nil }
    var tag: Int { command?.rawValue ?? 0 }

    static let separator = AppMenuItem(command: nil, title: "", keyEquivalent: "", modifiers: [])
}

/// The "Browxai" menu, top to bottom: About, Check for Updates..., a separator,
/// Hide Browxai (Cmd+H), Hide Others (Cmd+Option+H), a separator, Quit Browxai
/// (Cmd+Q). Only Quit and the two Hide items have a key equivalent.
func buildAppMenuItems(appName: String = "Browxai") -> [AppMenuItem] {
    [
        AppMenuItem(command: .about, title: "About \(appName)", keyEquivalent: "", modifiers: []),
        AppMenuItem(command: .checkForUpdates, title: updateCheckButtonTitle, keyEquivalent: "", modifiers: []),
        .separator,
        AppMenuItem(command: .hide, title: "Hide \(appName)", keyEquivalent: "h", modifiers: [.command]),
        AppMenuItem(command: .hideOthers, title: "Hide Others", keyEquivalent: "h", modifiers: [.command, .option]),
        .separator,
        AppMenuItem(command: .quit, title: "Quit \(appName)", keyEquivalent: "q", modifiers: [.command]),
    ]
}

/// The command an `NSMenuItem` tag names, or nil for an item this model did not build.
func appMenuCommand(tag: Int) -> AppMenuCommand? {
    AppMenuCommand(rawValue: tag)
}

/// Whether the item can be chosen. "Check for Updates..." follows the Settings
/// button (`updateCommandEnabled`): off while a check, a download, a
/// verification or an install runs. Every other item is always on.
func appMenuItemEnabled(_ command: AppMenuCommand, phase: UpdatePhase) -> Bool {
    switch command {
    case .checkForUpdates: return updateCommandEnabled(phase)
    case .about, .hide, .hideOthers, .quit: return true
    }
}

/// The status item menu's "Check for Updates..." row. `buildStatusMenuRows`
/// puts it directly after the Version row, so the command is reachable while no
/// window is open and the app has no main menu.
func statusMenuUpdateRow(phase: UpdatePhase) -> MenuRow {
    MenuRow(
        title: updateCheckButtonTitle, enabled: updateCommandEnabled(phase), action: .checkForUpdates,
        separatorBefore: false)
}
