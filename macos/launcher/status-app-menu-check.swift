// Local self-check for the "Browxai" application menu model
// (status-app-menu-model.swift), the status item menu's "Check for Updates..."
// row, and the checks-in-flight flags that keep a `refresh` report from ending
// a running check's "Checking for updates..." line. Part of
// status-model-check.swift. Not compiled into Browxai.app and not run in CI.

import Foundation

extension StatusModelCheck {
    static func checkAppMenu() {
        checkAppMenuItems()
        checkAppMenuEnabled()
        checkStatusMenuUpdateRow()
        checkUpdateChecksInFlight()
    }

    // MARK: - The Browxai menu

    static func checkAppMenuItems() {
        let items = buildAppMenuItems()
        check(items.count == 7, "app menu: seven entries, got \(items.count)")
        check(
            items.map { $0.isSeparator ? "-" : $0.title }
                == ["About Browxai", "Check for Updates...", "-", "Hide Browxai", "Hide Others", "-", "Quit Browxai"],
            "app menu: order and titles, got \(items.map { $0.title })")
        check(items.first?.command == .about, "app menu: About Browxai first")
        check(items.count > 1 && items[1].command == .checkForUpdates, "app menu: Check for Updates... directly under About")
        check(items.count > 2 && items[2].isSeparator, "app menu: a separator after Check for Updates...")
        check(items.last?.command == .quit, "app menu: Quit Browxai last")
        check(
            items.map { $0.command } == [.about, .checkForUpdates, nil, .hide, .hideOthers, nil, .quit],
            "app menu: commands in order")

        // The key equivalents the menu had before About and Check for Updates... joined it.
        func keys(_ command: AppMenuCommand) -> (String, [AppMenuModifier])? {
            items.first { $0.command == command }.map { ($0.keyEquivalent, $0.modifiers) }
        }
        check(keys(.quit)?.0 == "q" && keys(.quit)?.1 == [.command], "app menu: Quit keeps Cmd+Q")
        check(keys(.hide)?.0 == "h" && keys(.hide)?.1 == [.command], "app menu: Hide Browxai keeps Cmd+H")
        check(
            keys(.hideOthers)?.0 == "h" && keys(.hideOthers)?.1 == [.command, .option],
            "app menu: Hide Others keeps Cmd+Option+H")
        check(keys(.about)?.0 == "" && keys(.about)?.1 == [], "app menu: About has no key equivalent")
        check(keys(.checkForUpdates)?.0 == "" && keys(.checkForUpdates)?.1 == [], "app menu: Check for Updates... has no key equivalent")
        let keyed = items.filter { !$0.keyEquivalent.isEmpty }.compactMap { $0.command }
        check(keyed == [.hide, .hideOthers, .quit], "app menu: only Quit and the two Hide items have keys")

        // Tags: one per command, never zero, and they lead back to the command.
        let tags = items.filter { !$0.isSeparator }.map { $0.tag }
        check(Set(tags).count == tags.count && !tags.contains(0), "app menu: distinct non-zero tags, got \(tags)")
        for item in items where !item.isSeparator {
            check(appMenuCommand(tag: item.tag) == item.command, "app menu: tag \(item.tag) names \(item.title)")
        }
        check(items.filter { $0.isSeparator }.allSatisfy { $0.tag == 0 }, "app menu: separators carry tag 0")
        check(appMenuCommand(tag: 0) == nil, "app menu: tag 0 is no command, so other items validate as on")
        check(Set(AppMenuCommand.allCases) == Set(items.compactMap { $0.command }), "app menu: every command has an item")

        // The same text as the Settings button.
        check(items[1].title == updateCheckButtonTitle, "app menu: same title as the Settings button")
        check(buildAppMenuItems(appName: "X").map { $0.title }.contains("About X"), "app menu: the name comes from the caller")
    }

    static func checkAppMenuEnabled() {
        for kind in UpdatePhaseKind.allCases {
            let phase = samplePhase(kind)
            let busy = kind == .checking || kind == .downloading || kind == .verifying || kind == .installing
            check(
                appMenuItemEnabled(.checkForUpdates, phase: phase) == !busy,
                "app menu: Check for Updates... enabled in \(kind) is \(!busy)")
            check(
                appMenuItemEnabled(.checkForUpdates, phase: phase) == updateCommandEnabled(phase),
                "app menu: follows the Settings button in \(kind)")
            for other in [AppMenuCommand.about, .hide, .hideOthers, .quit] {
                check(appMenuItemEnabled(other, phase: phase), "app menu: \(other) always on, \(kind)")
            }
        }
        // The title never changes with the phase: the model has no phase input for it.
        check(buildAppMenuItems()[1].title == "Check for Updates...", "app menu: fixed title")
        // A check queued before its model arrives disables it, like the button.
        let queued = updateDisplayPhase(sectionInput(sectionModel(.idle), checking: true))
        check(!appMenuItemEnabled(.checkForUpdates, phase: queued), "app menu: disabled while a check is queued")
        let off = updateDisplayPhase(sectionInput(sectionModel(.idle, autoCheck: false)))
        check(appMenuItemEnabled(.checkForUpdates, phase: off), "app menu: enabled with automatic checks off")
    }

    // MARK: - The status item row

    static func appMenuSnapshot() -> StatusSnapshot {
        StatusSnapshot(
            daemon: .running(pid: 1234), loginItem: .enabled,
            helper: .reachable(HelperHelloSummary(helperVersion: "0.1.0", accessibility: true, screenRecording: true, stopped: false)),
            appVersion: "0.26.3", nodeVersion: "26.13.1", teamID: "FPXHC732KA",
            daemonSocketPath: "/Users/alice/Library/Application Support/Browxai/run/browxai.sock")
    }

    static func checkStatusMenuUpdateRow() {
        let snapshots: [(String, StatusSnapshot)] = [
            ("running", appMenuSnapshot()),
            ("cold", StatusSnapshot(
                daemon: .stopped, loginItem: .unsupportedMacOS12, helper: .notRunning, appVersion: "0.26.3",
                nodeVersion: nil, teamID: nil, daemonSocketPath: "/tmp/browxai.sock")),
        ]
        for (name, snapshot) in snapshots {
            for kind in UpdatePhaseKind.allCases {
                let phase = samplePhase(kind)
                let busy = kind == .checking || kind == .downloading || kind == .verifying || kind == .installing
                let rows = buildStatusMenuRows(
                    snapshot, feedback: ActionFeedback(message: "Copied"), updatePhase: phase, homeDirectory: "/Users/alice")
                let updates = rows.enumerated().filter { $0.element.action == .checkForUpdates }
                check(updates.count == 1, "status menu \(name): one Check for Updates... row in \(kind)")
                guard let index = updates.first?.offset, index > 0 else { continue }
                let row = rows[index]
                check(rows[index - 1].title.hasPrefix("Version: "), "status menu \(name): the row sits right after Version in \(kind)")
                check(row.title == "Check for Updates...", "status menu \(name): title in \(kind)")
                check(row.enabled == !busy, "status menu \(name): enabled in \(kind) is \(!busy)")
                check(!row.separatorBefore, "status menu \(name): no separator between Version and the row in \(kind)")
                check(row == statusMenuUpdateRow(phase: phase), "status menu \(name): the model's row in \(kind)")
                check(index + 1 < rows.count && rows[index + 1].title.hasPrefix("Signature: "), "status menu \(name): Signature follows in \(kind)")
                check(rows.last?.action == .quit && rows.last?.title == "Quit Browxai", "status menu \(name): Quit Browxai stays last in \(kind)")
            }
        }
        // The default is idle, so the row is there and enabled with no update input.
        let plain = buildStatusMenuRows(appMenuSnapshot(), homeDirectory: "/Users/alice")
        check(plain.contains { $0.action == .checkForUpdates && $0.enabled }, "status menu: enabled row by default")
        // A pending daemon action does not disable the update command: it runs on its own queue.
        let busyDaemon = buildStatusMenuRows(appMenuSnapshot(), pendingAction: .daemonRestart, homeDirectory: "/Users/alice")
        check(busyDaemon.contains { $0.action == .checkForUpdates && $0.enabled }, "status menu: enabled while a daemon action runs")
    }

    // MARK: - A refresh during a manual check

    static func checkUpdateChecksInFlight() {
        var flight = UpdateChecksInFlight()
        check(!flight.checking, "in flight: nothing at start")
        // The menu command opens Settings, which queues a refresh, then presses Check for Updates...
        flight.manual = true
        let refreshed = sectionModel(.idle)
        func input() -> UpdateSectionInput { sectionInput(refreshed, checking: flight.checking) }
        // The refresh's model arrives while the manual check still runs.
        check(updateDisplayPhase(input()) == .checking, "in flight: a refresh report keeps the phase at checking")
        check(updateStatusLine(input()) == "Checking for updates...", "in flight: a refresh report keeps the line")
        check(!buildUpdateSection(input()).checkButton.enabled, "in flight: button stays disabled")
        check(!appMenuItemEnabled(.checkForUpdates, phase: updateDisplayPhase(input())), "in flight: menu item stays disabled")
        check(
            !statusMenuUpdateRow(phase: updateDisplayPhase(input())).enabled, "in flight: status row stays disabled")
        // A scheduled check starts and the manual one returns first.
        flight.scheduled = true
        flight.manual = false
        check(flight.checking, "in flight: a scheduled check still running keeps checking")
        flight.scheduled = false
        check(!flight.checking, "in flight: nothing once both returned")
        check(updateDisplayPhase(input()) == .idle, "in flight: the model's phase once the check returned")
        check(appMenuItemEnabled(.checkForUpdates, phase: updateDisplayPhase(input())), "in flight: menu item on again")
    }
}
