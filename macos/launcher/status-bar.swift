// AppKit-only accessory menu bar UI for Browxai.app (S1 read-only + S2 actions).
//
// Runs only when browxai-launcher is started with no CLI arguments (or only
// `-psn_*`) and non-TTY stdin. No SwiftUI, no WebKit, no deprecated
// NSUserNotification. No status timers while the menu is closed: refreshes on
// menuWillOpen and every 3 seconds while open; all probes and actions run off
// the main thread on a dedicated serial queue so the menu never blocks. The one
// timer that runs with everything closed is the update check's
// (status-update-runner.swift), on its own queue.

import AppKit
import Foundation
import UserNotifications

private let openMenuRefreshIntervalSec: TimeInterval = 3.0

/// Carries a capability change's report from the probe queue to the main thread.
private final class CapabilityReportBox {
    var report: CapabilityChangeReport?
}

final class StatusBarController: NSObject, NSApplicationDelegate, NSMenuDelegate, NSPopoverDelegate,
    NSMenuItemValidation
{
    private let layout: Layout
    private let probeQueue = DispatchQueue(
        label: "com.kalebtec.browxai.status-probe",
        qos: .userInitiated
    )

    private var statusItem: NSStatusItem?
    private let menu = NSMenu()
    private var refreshTimer: Timer?
    private var isMenuOpen = false
    private var isPopoverOpen = false
    private let popover = NSPopover()
    private let popoverController = StatusPopoverViewController()
    private var badgeLayer: CALayer?
    private let companion = CompanionWindowController()
    private let onboarding = OnboardingWindowController()
    private var showCompanionObserver: NSObjectProtocol?
    private var lastMcp: [McpClientDetection] = []
    private var lastMcpJson: [McpJsonDetection] = []
    private var isRefreshing = false
    private var pendingAction: PendingAction? = nil
    private var lastFeedback: ActionFeedback? = nil
    private var lastSnapshot: StatusSnapshot? = nil
    private var lastDaemonSocketPath: String
    /// What the Capabilities pane last read, and the daemon state it asked under.
    private var capabilityFiles: CapabilityPaneFiles?
    private var capabilityDaemon: DaemonState?
    private var isReadingCapabilities = false
    /// What the read-only Advanced pane last read, and the daemon state it asked under.
    private var advancedInput: AdvancedPaneInput?
    private var advancedDaemon: DaemonState?
    private var isReadingAdvanced = false
    /// How the last confirmed capability change ended, shown at the top of the pane.
    private var lastCapabilityReport: CapabilityChangeReport?
    /// Asks for Touch ID, an Apple Watch or the login password before a human-gate capability turns on.
    private let ownerAuthenticator: OwnerAuthenticator = LocalOwnerAuthenticator()
    private var companionPane: CompanionPane = .overview
    /// The update check timer, and the last model it reported. The Settings
    /// pane's Updates section, the Overview Version row and the popover read it.
    private var updateRunner: UpdateCheckRunner?
    private var updateModel: UpdateModel?
    /// A toggle write is on its way to the state file.
    private var updateSavingToggle = false
    /// The operator channel this app hosts for the daemon it starts, and the
    /// alerts that answer every prompt it sends (status-operator-host.swift).
    private var operatorHost: OperatorHost?
    private var approvals: PromptCoordinator?
    private var desktopOpenNotices: DesktopOpenNoticeCoordinator?
    private var desktopOpenNotifier: UserNotificationDesktopOpenNotifier?
    private var approvalsState: OperatorHostState?
    /// Settings > Desktop Apps two-list state (RFC 0025 Slice P7).
    private let desktopAppFacts = LaunchServicesDesktopAppFacts()
    private var desktopListsInput: DesktopListsPaneInput?
    private var allowSearchQuery = ""
    private var banSearchQuery = ""
    private var lastDesktopListsNotice: String?

    init(layout: Layout) {
        self.layout = layout
        self.lastDaemonSocketPath = resolveDaemonSocketDisplayPath()
        super.init()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        if let button = item.button {
            button.image = makeBrowxaiMarkTemplateImage(pointSize: 18)
            button.imagePosition = .imageOnly
            button.toolTip = "Browxai"
            button.target = self
            button.action = #selector(statusItemClicked(_:))
            button.sendAction(on: [.leftMouseUp, .rightMouseUp])
        }

        menu.autoenablesItems = false
        menu.delegate = self
        renderLoadingMenu()
        statusItem = item

        popoverController.onAction = { [weak self] action in self?.perform(action) }
        popover.behavior = .transient
        popover.animates = true
        popover.delegate = self
        popover.contentViewController = popoverController
        popoverController.update(loadingPopoverModel())

        companion.onAction = { [weak self] action in self?.perform(action) }
        companion.onWillClose = { [weak self] in self?.windowDidClose() }
        onboarding.onWillClose = { [weak self] in self?.windowDidClose() }
        companion.onSelectPane = { [weak self] pane in
            self?.companionPane = pane
            if pane == .mcpClients { self?.refreshMcp() }
            if pane == .capabilities { self?.refreshCapabilities() }
            if pane == .settings { self?.updateRunner?.refresh() }
            if pane == .advanced { self?.refreshAdvanced() }
        }
        companion.onAllowSearchChange = { [weak self] query in
            guard let self = self else { return }
            self.allowSearchQuery = query
            self.desktopListsInput?.allowSearch = query
            self.updateCompanion()
        }
        companion.onBanSearchChange = { [weak self] query in
            guard let self = self else { return }
            self.banSearchQuery = query
            self.desktopListsInput?.banSearch = query
            self.updateCompanion()
        }
        onboarding.onAction = { [weak self] action in self?.perform(action) }
        onboarding.onFinished = {
            UserDefaults.standard.set(true, forKey: onboardingCompletedDefaultsKey)
        }
        // A second launch asks this instance to show its window instead of adding a second icon.
        showCompanionObserver = DistributedNotificationCenter.default().addObserver(
            forName: showCompanionNotificationName, object: nil, queue: .main
        ) { [weak self] _ in self?.presentCompanion() }
        // Probe once at launch so the icon badge is right before the first click.
        triggerRefresh()
        refreshStaleHelperAtStart()
        let runner = UpdateCheckRunner(layout: layout)
        runner.onChange = { [weak self] model in
            guard let self = self else { return }
            self.updateModel = model
            self.renderCurrentState()
        }
        runner.onCheckStarted = { [weak self] in self?.renderCurrentState() }
        runner.onManualRefused = { [weak self] decision in
            guard let self = self, let line = updateRefusalMessage(decision, now: Date()) else { return }
            self.lastFeedback = ActionFeedback(message: line)
        }
        runner.start()
        updateRunner = runner
        startOperatorChannel()
        if shouldShowOnboarding(completedFlag: UserDefaults.standard.bool(forKey: onboardingCompletedDefaultsKey)) {
            presentOnboarding()
        }
    }

    /// Closing the companion window or the welcome only closes that window. The status item and the
    /// daemon keep running; Quit is the only way out.
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        false
    }

    func applicationWillTerminate(_ notification: Notification) {
        stopOpenTimer()
        updateRunner?.stop()
        // Denies a prompt that is open, then removes the socket and the token.
        operatorHost?.stop()
    }

    // MARK: - Operator channel and approvals

    /// Host the channel the daemon dials. This runs after the single-instance check in
    /// `runStatusBarApp`; the host's lock keeps a second copy away from this copy's socket
    /// and token. A fresh token per start means a daemon already running holds an older
    /// one, so the host restarts it, which closes its open sessions.
    private func startOperatorChannel() {
        let team = readOwnTeamID()
        let expectation = OperatorPeerExpectation(
            uid: getuid(), nodePath: resolveRealPath(layout.node) ?? layout.node, appTeam: team)
        let host = OperatorHost(
            paths: OperatorPaths.forHome(NSHomeDirectory()), expectation: expectation,
            inspector: OperatorSystemPeerInspector(expectation: expectation),
            daemon: LaunchdOperatorDaemonControl(label: validatedCurrentAgentLabel()))
        let appFacts = desktopAppFacts
        let coordinator = PromptCoordinator(
            presenter: NSAlertPromptPresenter(), authenticator: LocalOwnerAuthenticator(),
            facts: appFacts,
            persister: SealedDesktopAlwaysAllowWriter(
                facts: appFacts,
                onListsWritten: { [weak self, weak host] lists in
                    guard let host = host else { return }
                    if !host.sendDesktopLists(lists) {
                        NSLog("operator channel: desktop-lists not sent live; will sync on next ready")
                    }
                    DispatchQueue.main.async { [weak self] in
                        if self?.companionPane == .capabilities { self?.refreshCapabilities() }
                    }
                }),
            answer: { [weak host] id, answer in host?.answer(id: id, answer) },
            onNotice: { [weak self] line in
                self?.lastFeedback = ActionFeedback(message: line)
                self?.renderCurrentState()
            })
        let notifier = UserNotificationDesktopOpenNotifier(
            onOpenSettings: { [weak self] in self?.showDesktopAppsSettings() })
        desktopOpenNotifier = notifier
        let openNotices = DesktopOpenNoticeCoordinator(
            facts: appFacts,
            notifier: notifier,
            onPassiveNotice: { [weak self] payload in
                self?.lastFeedback = payload.feedback
                self?.renderCurrentState()
            },
            onNotice: { _ in })
        host.sink = coordinator
        host.onDesktopOpenNotice = { [weak openNotices] notice in openNotices?.handle(notice) }
        host.onReady = { [weak self, weak host] in
            guard let self = self else { return }
            self.probeQueue.async {
                guard let host = host else { return }
                let synced = syncVerifiedLiveDesktopLists { lists in host.sendDesktopLists(lists) }
                if !synced {
                    NSLog("operator channel: verified desktop-lists sync did not send on ready")
                }
            }
        }
        host.onState = { [weak self] state in
            self?.approvalsState = state
            self?.renderCurrentState()
        }
        host.onLog = { line in NSLog("%@", line) }
        operatorHost = host
        approvals = coordinator
        desktopOpenNotices = openNotices
        approvalsState = host.start()
    }

    // MARK: - NSMenuDelegate

    func menuWillOpen(_ menu: NSMenu) {
        isMenuOpen = true
        triggerRefresh()
        startOpenTimer()
    }

    func menuDidClose(_ menu: NSMenu) {
        isMenuOpen = false
        if !isPopoverOpen && !companion.isShown && !onboarding.isShown { stopOpenTimer() }
    }

    // MARK: - Status item click, popover, right-click menu

    @objc private func statusItemClicked(_ sender: Any?) {
        guard let event = NSApp.currentEvent, let button = statusItem?.button else { return }
        let isRightClick =
            event.type == .rightMouseUp || event.modifierFlags.contains(.control)
        if isRightClick {
            if popover.isShown { popover.performClose(nil) }
            statusItem?.menu = menu
            button.performClick(nil)
            // Remove the menu after tracking so left-click keeps opening the popover.
            DispatchQueue.main.async { [weak self] in self?.statusItem?.menu = nil }
            return
        }
        if popover.isShown {
            popover.performClose(nil)
            return
        }
        isPopoverOpen = true
        updatePopover()
        popover.show(relativeTo: button.bounds, of: button, preferredEdge: .minY)
        NSApp.activate(ignoringOtherApps: true)
        triggerRefresh()
        startOpenTimer()
    }

    func popoverDidClose(_ notification: Notification) {
        isPopoverOpen = false
        if !isMenuOpen && !companion.isShown && !onboarding.isShown { stopOpenTimer() }
    }

    // MARK: - Companion window

    @objc private func openCompanionWindow(_ sender: Any?) {
        presentCompanion()
    }

    // MARK: - Dock presence (Tailscale style)

    private var mainMenuInstalled = false

    /// A window is about to show: take a Dock icon and a Cmd+Tab entry, and a standard menu bar.
    private func enterDockMode() {
        installMainMenuIfNeeded()
        if NSApp.activationPolicy() != .regular { NSApp.setActivationPolicy(.regular) }
    }

    /// A window closed. With none left, go back to menu bar only and stop refreshing for it.
    /// Runs on the next turn so the closing window no longer counts as visible. A minimized window still
    /// counts: its Dock tile must stay reachable.
    private func windowDidClose() {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            let visible = [self.companion.window, self.onboarding.window]
                .compactMap { $0 }.filter { $0.isVisible || $0.isMiniaturized }.count
            if desiredDockPresence(visibleWindowCount: visible) == .menuBarOnly {
                if NSApp.activationPolicy() != .accessory { NSApp.setActivationPolicy(.accessory) }
            }
            if !self.isMenuOpen && !self.isPopoverOpen && visible == 0 { self.stopOpenTimer() }
        }
    }

    /// The minimal standard menu bar the app shows while it has a Dock icon: App (About, Check for
    /// Updates..., Hide, Quit, from `buildAppMenuItems`), Edit (Cut, Copy, Paste, Select All) and
    /// Window (Minimize, Close).
    private func installMainMenuIfNeeded() {
        guard !mainMenuInstalled else { return }
        mainMenuInstalled = true
        let name = "Browxai"
        let main = NSMenu()

        func item(_ title: String, _ action: Selector?, _ key: String, target: AnyObject? = nil,
            modifiers: NSEvent.ModifierFlags = [.command]) -> NSMenuItem {
            let i = NSMenuItem(title: title, action: action, keyEquivalent: key)
            i.keyEquivalentModifierMask = modifiers
            i.target = target
            return i
        }
        func submenu(_ title: String, _ items: [NSMenuItem]) -> NSMenuItem {
            let host = NSMenuItem(title: title, action: nil, keyEquivalent: "")
            let menu = NSMenu(title: title)
            items.forEach { menu.addItem($0) }
            host.submenu = menu
            return host
        }

        func appItem(_ model: AppMenuItem) -> NSMenuItem {
            guard let command = model.command else { return .separator() }
            let action: Selector
            var target: AnyObject? = nil
            switch command {
            case .about: action = #selector(NSApplication.orderFrontStandardAboutPanel(_:))
            case .checkForUpdates:
                action = #selector(checkForUpdatesFromMenu(_:))
                target = self
            case .hide: action = #selector(NSApplication.hide(_:))
            case .hideOthers: action = #selector(NSApplication.hideOtherApplications(_:))
            case .quit:
                action = #selector(quitApp(_:))
                target = self
            }
            var modifiers: NSEvent.ModifierFlags = []
            if model.modifiers.contains(.command) { modifiers.insert(.command) }
            if model.modifiers.contains(.option) { modifiers.insert(.option) }
            let i = item(model.title, action, model.keyEquivalent, target: target, modifiers: modifiers)
            i.tag = model.tag
            return i
        }

        main.addItem(submenu(name, buildAppMenuItems(appName: name).map(appItem)))
        main.addItem(submenu("Edit", [
            item("Cut", #selector(NSText.cut(_:)), "x"),
            item("Copy", #selector(NSText.copy(_:)), "c"),
            item("Paste", #selector(NSText.paste(_:)), "v"),
            item("Select All", #selector(NSText.selectAll(_:)), "a"),
        ]))
        let windowMenu = submenu("Window", [
            item("Minimize", #selector(NSWindow.performMiniaturize(_:)), "m"),
            item("Close", #selector(NSWindow.performClose(_:)), "w"),
        ])
        main.addItem(windowMenu)
        NSApp.mainMenu = main
        NSApp.windowsMenu = windowMenu.submenu
    }

    private func presentOnboarding() {
        if popover.isShown { popover.performClose(nil) }
        enterDockMode()
        updateOnboarding()
        onboarding.present()
        triggerRefresh()
        startOpenTimer()
    }

    private func updateOnboarding() {
        guard let snapshot = lastSnapshot else { return }
        onboarding.update(
            setup: buildOnboardingSetup(snapshot, pendingAction: pendingAction, feedback: lastFeedback),
            snippet: buildMcpSnippets(wrapperPath: packagedWrapperPath()).first)
    }

    private func presentCompanion() {
        if popover.isShown { popover.performClose(nil) }
        enterDockMode()
        updateCompanion()
        companion.present()
        refreshMcp()
        if companionPane == .capabilities { refreshCapabilities() }
        if companionPane == .advanced { refreshAdvanced() }
        triggerRefresh()
        startOpenTimer()
    }

    private func copyToClipboard(_ text: String) {
        let pasteboard = NSPasteboard.general
        pasteboard.clearContents()
        pasteboard.setString(text, forType: .string)
        lastFeedback = ActionFeedback(message: "Copied to the clipboard")
        renderCurrentState()
    }

    /// The list of every release, or one release's pinned page (`releaseNotesURL`).
    private func openReleaseNotes(tag: String?) {
        if let url = URL(string: releaseNotesURL(tag: tag)) { NSWorkspace.shared.open(url) }
    }

    // MARK: - Updates

    private var runningAppVersion: String {
        infoValue(layout, "CFBundleShortVersionString") ?? ""
    }

    private func updateSectionInput() -> UpdateSectionInput {
        UpdateSectionInput(
            runningVersion: runningAppVersion, model: updateModel, checking: updateRunner?.isChecking ?? false,
            savingToggle: updateSavingToggle, now: Date())
    }

    /// "Check for Updates...". Runs with automatic checks off too.
    private func checkForUpdates() {
        guard let runner = updateRunner, updateCommandEnabled(updateDisplayPhase(updateSectionInput())) else { return }
        lastFeedback = nil
        runner.checkNow()
    }

    private func showUpdates() {
        companion.select(.settings)
        presentCompanion()
    }

    private func showDesktopAppsSettings() {
        companion.select(.capabilities)
        presentCompanion()
    }

    /// "Check for Updates..." in the Browxai menu and in the status item menu: show the Settings
    /// pane, where the Updates section reports the result, and run the same manual check as its
    /// button, with the same once-a-minute limit and refusal lines. With no window open this
    /// enters Dock mode and installs the main menu.
    @objc private func checkForUpdatesFromMenu(_ sender: Any?) {
        showUpdates()
        checkForUpdates()
    }

    /// The main menu is built once, so "Check for Updates..." is enabled here, at the moment the
    /// menu opens or its key equivalent is looked up, from the same phase the Settings button reads.
    func validateMenuItem(_ menuItem: NSMenuItem) -> Bool {
        guard let command = appMenuCommand(tag: menuItem.tag) else { return true }
        return appMenuItemEnabled(command, phase: updateDisplayPhase(updateSectionInput()))
    }

    private func setUpdateAutoCheck(_ on: Bool) {
        guard let runner = updateRunner, !updateSavingToggle else { return }
        updateSavingToggle = true
        renderCurrentState()
        runner.setAutoCheck(on) { [weak self] result in
            guard let self = self else { return }
            self.updateSavingToggle = false
            self.lastFeedback = ActionFeedback(message: updateAutoCheckMessage(result, on: on))
            self.renderCurrentState()
        }
    }

    /// The packaged launcher inside the app bundle (realpath, regular executable), when this build has one.
    private func packagedWrapperPath() -> String? {
        resolvedPackagedWrapper(appContents: layout.contents)
    }

    // MARK: - MCP clients

    /// Re-read the client config files and tool locations off the main thread.
    private func refreshMcp() {
        probeQueue.async { [weak self] in
            let detections = detectAllMcpClients()
            let jsonDetections = detectAllMcpJsonClients()
            DispatchQueue.main.async {
                guard let self = self else { return }
                self.lastMcp = detections
                self.lastMcpJson = jsonDetections
                self.updateCompanion()
            }
        }
    }

    /// The same confirmation flow for a client that keeps its servers in a JSON file.
    private func confirmAndRunMcpJson(_ client: McpJsonClient, _ operation: McpOperation) {
        guard pendingAction == nil else { return }
        if operation != .remove && packagedWrapperPath() == nil {
            lastFeedback = ActionFeedback(
                message: "This build has no packaged launcher to connect. Use the manual setup.")
            renderCurrentState()
            return
        }
        let text = mcpJsonConfirmationText(client: client, operation: operation)
        let alert = NSAlert()
        alert.alertStyle = operation == .remove ? .warning : .informational
        alert.messageText = text.title
        alert.informativeText = text.body
        alert.addButton(withTitle: "Cancel")
        let confirm = alert.addButton(
            withTitle: operation == .add ? "Connect" : (operation == .update ? "Update" : "Remove"))
        if operation == .remove, #available(macOS 11.0, *) { confirm.hasDestructiveAction = true }
        NSApp.activate(ignoringOtherApps: true)
        guard alert.runModal() == .alertSecondButtonReturn else { return }
        let contents = layout.contents
        runAsyncAction(.mcpOperation, then: { [weak self] in self?.refreshMcp() }) {
            performMcpJsonOperation(client: client, operation: operation, appContents: contents)
        }
    }

    /// Ask first, naming the exact command and file, then run the client's own tool. Cancel is the
    /// default button. Nothing runs without this confirmation.
    private func confirmAndRunMcp(_ client: McpClient, _ operation: McpOperation) {
        guard pendingAction == nil else { return }
        guard let tool = findClientBinary(client, home: NSHomeDirectory()) else {
            lastFeedback = ActionFeedback(
                message: "\(client.title) was not found on this Mac. Use the manual setup.")
            renderCurrentState()
            return
        }
        let wrapper = packagedWrapperPath()
        guard let steps = mcpArgvSteps(client: client, operation: operation, wrapperPath: wrapper) else {
            lastFeedback = ActionFeedback(
                message: "This build has no packaged launcher to connect. Use the manual setup.")
            renderCurrentState()
            return
        }
        let text = mcpConfirmationText(
            client: client, operation: operation, binaryPath: tool.path, steps: steps)
        let alert = NSAlert()
        alert.alertStyle = operation == .remove ? .warning : .informational
        alert.messageText = text.title
        alert.informativeText = text.body
        alert.addButton(withTitle: "Cancel")
        let confirm = alert.addButton(
            withTitle: operation == .add ? "Connect" : (operation == .update ? "Update" : "Remove"))
        if operation == .remove, #available(macOS 11.0, *) { confirm.hasDestructiveAction = true }
        NSApp.activate(ignoringOtherApps: true)
        guard alert.runModal() == .alertSecondButtonReturn else { return }
        let contents = layout.contents
        runAsyncAction(.mcpOperation, then: { [weak self] in self?.refreshMcp() }) {
            performMcpOperation(client: client, operation: operation, appContents: contents)
        }
    }

    private func updateCompanion() {
        guard companion.isShown || lastSnapshot != nil else { return }
        guard let snapshot = lastSnapshot else { return }
        companion.update(
            overview: buildCompanionOverview(
                snapshot, pendingAction: pendingAction, feedback: lastFeedback,
                updateHint: updateAvailableHint(updateModel)),
            cards: buildPermissionCards(snapshot, pendingAction: pendingAction),
            snippets: buildMcpSnippets(wrapperPath: packagedWrapperPath()),
            mcpCards: buildMcpClientCards(
                detections: lastMcp, wrapperPath: packagedWrapperPath(), pendingAction: pendingAction)
                + buildMcpJsonClientCards(
                    detections: lastMcpJson, wrapperPath: packagedWrapperPath(), pendingAction: pendingAction),
            settings: buildCompanionSettings(
                snapshot, pendingAction: pendingAction,
                macOSVersion: ProcessInfo.processInfo.operatingSystemVersionString,
                updates: updateSectionInput()),
            capabilities: capabilityFiles.map {
                buildCapabilityPane($0, busy: pendingAction != nil, report: lastCapabilityReport)
            },
            desktopLists: desktopListsInput.map { input in
                var current = input
                current.allowSearch = allowSearchQuery
                current.banSearch = banSearchQuery
                current.busy = pendingAction != nil
                current.liveChannelConnected = (approvalsState == .ready)
                current.liveOutOfSync = operatorHost?.desktopListsOutOfSync ?? false
                current.lastNotice = lastDesktopListsNotice
                return buildDesktopListsPane(current)
            },
            advanced: advancedInput.map { buildAdvancedPane($0) })
    }

    // MARK: - Advanced pane (read-only)

    /// Re-read `daemon-effective.json`, current `daemon-settings.json`, and store config off the main thread.
    private func refreshAdvanced() {
        guard !isReadingAdvanced else { return }
        isReadingAdvanced = true
        let daemon = lastSnapshot?.daemon ?? .unknown("not checked yet")
        let socket = lastSnapshot?.daemonSocketPath ?? resolveDaemonSocketDisplayPath()
        let node = layout.node
        let cli = layout.cli
        let environment = ProcessInfo.processInfo.environment
        probeQueue.async { [weak self] in
            let input = readAdvancedPaneInput(
                daemon: daemon, nodePath: node, cliPath: cli, socketPath: socket,
                environment: environment)
            DispatchQueue.main.async {
                guard let self = self else { return }
                self.isReadingAdvanced = false
                self.advancedInput = input
                self.advancedDaemon = daemon
                self.updateCompanion()
            }
        }
    }

    // MARK: - Capabilities pane

    /// Re-read both settings files and ask the daemon for its live set, off the main thread.
    /// `afterRestart` asks again while a daemon that just restarted does not answer yet.
    private func refreshCapabilities(afterRestart: Bool = false) {
        guard !isReadingCapabilities else { return }
        isReadingCapabilities = true
        let daemon = lastSnapshot?.daemon ?? .unknown("not checked yet")
        let socket = lastSnapshot?.daemonSocketPath ?? resolveDaemonSocketDisplayPath()
        let node = layout.node
        let cli = layout.cli
        let facts = desktopAppFacts
        let liveConnected = (approvalsState == .ready)
        let liveOutOfSync = operatorHost?.desktopListsOutOfSync ?? false
        let allowSearch = allowSearchQuery
        let banSearch = banSearchQuery
        let lastNotice = lastDesktopListsNotice
        probeQueue.async { [weak self] in
            let live = afterRestart
                ? probeLiveCapabilitiesAfterRestart(daemon: daemon, nodePath: node, cliPath: cli, socketPath: socket)
                : probeLiveCapabilities(daemon: daemon, nodePath: node, cliPath: cli, socketPath: socket)
            let env = ProcessInfo.processInfo.environment
            let files = readCapabilityPaneFiles(environment: env, live: live)
            let listsInput = readDesktopListsPaneInput(
                environment: env,
                facts: facts,
                liveChannelConnected: liveConnected,
                liveOutOfSync: liveOutOfSync,
                allowSearch: allowSearch,
                banSearch: banSearch,
                lastNotice: lastNotice)
            DispatchQueue.main.async {
                guard let self = self else { return }
                self.isReadingCapabilities = false
                self.capabilityFiles = files
                self.desktopListsInput = listsInput
                self.capabilityDaemon = daemon
                self.updateCompanion()
            }
        }
    }

    private func handleCapabilityAction(_ action: CapabilityPaneAction) {
        switch action {
        case .reload:
            lastCapabilityReport = nil
            lastDesktopListsNotice = nil
            refreshCapabilities()
        case .toggle(let name, let on):
            confirmAndRunCapabilityChange(.toggle(name, on: on))
        case .removeSavedList:
            confirmAndRunCapabilityChange(.removeSavedList)
        case .addDesktopApp:
            guard pendingAction == nil else { return }
            var listed: [String] = []
            if let files = capabilityFiles, case .valid(let settings) = daemonSettingsState(files.settings) {
                listed = settings.desktopApps ?? []
            }
            let suggestions = desktopAppSuggestions(running: currentRunningApps(), listed: listed)
            guard let request = promptForDesktopApp(suggestions: suggestions) else { return }
            confirmAndRunCapabilityChange(request)
        case .removeDesktopApp(let id):
            confirmAndRunCapabilityChange(.removeDesktopApp(id))
        case .makeDefaultDesktopApp(let id):
            confirmAndRunCapabilityChange(.makeDefaultDesktopApp(id))
        case .addAlwaysAllowApp:
            pickAndRunDesktopListsAdd(isAllow: true)
        case .removeAlwaysAllowApp(let id):
            let facts = desktopListsInput?.appFacts[id.lowercased()]
            confirmAndRunDesktopListsMutation(.removeAllow(bundleId: id, facts: facts))
        case .revokeAllAlwaysAllowApps:
            confirmAndRunDesktopListsMutation(.revokeAllAllows)
        case .addPermabanApp:
            pickAndRunDesktopListsAdd(isAllow: false)
        case .removePermabanApp(let id):
            let facts = desktopListsInput?.appFacts[id.lowercased()]
            confirmAndRunDesktopListsMutation(.removeBan(bundleId: id, facts: facts))
        case .reviewSealState:
            lastDesktopListsNotice = nil
            refreshCapabilities()
        }
    }

    private func pickAndRunDesktopListsAdd(isAllow: Bool) {
        guard pendingAction == nil, let input = desktopListsInput else { return }
        let existingAllows: [String]
        let unboundAllows: [String]
        let existingBans: [String]
        if case .valid(let parsed) = daemonSettingsState(input.settingsFile) {
            existingAllows = parsed.allowedDesktopIds
            if let v2 = parsed.desktopAlwaysAllow {
                unboundAllows = v2.filter {
                    $0.teamId == nil || ($0.via == .migrated && desktopHighReachCategory($0.id) != nil)
                }.map(\.id)
            } else {
                unboundAllows = parsed.desktopApps ?? []
            }
            existingBans = parsed.permabannedDesktopIds
        } else {
            existingAllows = []
            unboundAllows = []
            existingBans = []
        }
        probeQueue.async { [weak self] in
            let installed = discoverInstalledMacosApps()
            let filtered = isAllow
                ? filterInstalledAppsForAllowPicker(
                    candidates: installed, existingFileAllows: existingAllows,
                    unboundFileAllows: unboundAllows, allowHighReach: input.allowHighReach)
                : filterInstalledAppsForBanPicker(
                    candidates: installed, existingFileBans: existingBans)
            DispatchQueue.main.async {
                guard let self = self, self.pendingAction == nil else { return }
                let strings = AppStrings.mainBundle
                let title = isAllow
                    ? strings.text("settings.desktopApps.allow.title")
                    : strings.text("settings.desktopApps.ban.title")
                let body = isAllow
                    ? strings.text("settings.desktopApps.allow.subtitle")
                    : strings.text("settings.desktopApps.ban.subtitle")
                let confirmLabel = isAllow
                    ? strings.text("settings.desktopApps.allow.add.confirm")
                    : strings.text("settings.desktopApps.ban.add.confirm")
                let cancelLabel = isAllow
                    ? strings.text("settings.desktopApps.allow.add.cancel")
                    : strings.text("settings.desktopApps.ban.add.cancel")
                guard let chosen = promptForInstalledAppPicker(
                    title: title, body: body, confirmLabel: confirmLabel, cancelLabel: cancelLabel,
                    candidates: filtered, strings: strings)
                else { return }
                self.confirmAndRunDesktopListsMutation(isAllow ? .addAllow(chosen) : .addBan(chosen))
            }
        }
    }

    private func confirmAndRunDesktopListsMutation(_ mutation: DesktopListsMutation) {
        guard pendingAction == nil else { return }
        let strings = AppStrings.mainBundle
        guard let input = desktopListsInput else {
            lastFeedback = ActionFeedback(message: strings.text("settings.desktopApps.reading"))
            renderCurrentState()
            return
        }
        switch prepareDesktopListsChange(mutation, input: input, strings: strings) {
        case .failure:
            lastFeedback = ActionFeedback(message: strings.text("settings.desktopApps.applyFailed"))
            renderCurrentState()
        case .success(let prepared):
            runDesktopListsChangeGate(
                prepared,
                confirm: runDesktopListsConfirmation,
                authenticator: ownerAuthenticator,
                strings: strings,
                authenticating: { [weak self] in
                    guard let self = self else { return }
                    self.pendingAction = .capabilityAuthentication
                    self.lastFeedback = nil
                    self.renderCurrentState()
                }
            ) { [weak self] outcome in
                guard let self = self else { return }
                if self.pendingAction == .capabilityAuthentication { self.pendingAction = nil }
                switch outcome {
                case .cancelled:
                    self.renderCurrentState()
                case .refused(let line):
                    self.lastFeedback = ActionFeedback(message: line)
                    self.renderCurrentState()
                case .proceed(let authProof):
                    self.runDesktopListsWrite(prepared, authProof: authProof)
                }
            }
        }
    }

    private func runDesktopListsWrite(_ prepared: PreparedDesktopListsChange, authProof: OwnerAuthProof?) {
        let host = operatorHost
        let facts = desktopAppFacts
        let strings = AppStrings.mainBundle
        var savedNotice: String? = nil
        runAsyncAction(.capabilityWrite, then: { [weak self] in
            self?.lastDesktopListsNotice = savedNotice
            self?.refreshCapabilities()
        }) {
            let outcome = performDesktopListsWrite(
                prepared, authProof: authProof, facts: facts, strings: strings
            ) { lists in
                host?.sendDesktopLists(lists) ?? false
            }
            switch outcome {
            case .refused(let message):
                return message
            case .saved(let liveSynced):
                if !liveSynced {
                    let later = strings.text("settings.desktopApps.liveLater")
                    savedNotice = later
                    return later
                }
                savedNotice = nil
                return strings.text("settings.desktopApps.saved")
            }
        }
    }

    /// Prepare from what the pane showed, confirm with the S2 sheet, authenticate
    /// the owner when the write turns a human-gate capability on, then write. A
    /// refusal is shown as it is and nothing is written. A cancelled sheet or a
    /// failed authentication re-renders so a flipped switch goes back. When the
    /// sheet named a restart and the write changed the file, the daemon restarts so
    /// the launcher hands it the new settings, and the pane asks it for its live set afterwards.
    private func confirmAndRunCapabilityChange(_ request: CapabilityChangeRequest) {
        guard pendingAction == nil else { return }
        guard let files = capabilityFiles else {
            lastFeedback = ActionFeedback(message: "Browxai is still reading the capability settings. Nothing was changed.")
            renderCurrentState()
            return
        }
        switch prepareCapabilityChange(request, files: files, busy: pendingAction != nil) {
        case .failure(let refusal):
            lastFeedback = ActionFeedback(message: refusal.message)
            renderCurrentState()
        case .success(let prepared):
            var label: String?
            if prepared.restartsDaemon {
                guard let validated = validatedCurrentAgentLabel() else {
                    refuseInvalidBundleID()
                    return
                }
                label = validated
            }
            runCapabilityChangeGate(
                prepared, confirm: runCapabilityConfirmation, authenticator: ownerAuthenticator,
                authenticating: { [weak self] in
                    guard let self = self else { return }
                    self.pendingAction = .capabilityAuthentication
                    self.lastFeedback = nil
                    self.renderCurrentState()
                }
            ) { [weak self] outcome in
                guard let self = self else { return }
                if self.pendingAction == .capabilityAuthentication { self.pendingAction = nil }
                switch outcome {
                case .cancelled:
                    self.renderCurrentState()
                case .refused(let line):
                    self.lastFeedback = ActionFeedback(message: line)
                    self.renderCurrentState()
                case .proceed:
                    self.runCapabilityWrite(prepared, label: label)
                }
            }
        }
    }

    /// The writes in their fixed order, the restart, and for a switch the live
    /// re-probe its line depends on (runConfirmedCapabilityChange).
    private func runCapabilityWrite(_ prepared: PreparedCapabilityChange, label: String?) {
        lastCapabilityReport = nil
        let box = CapabilityReportBox()
        let socket = lastSnapshot?.daemonSocketPath ?? resolveDaemonSocketDisplayPath()
        let node = layout.node
        let cli = layout.cli
        let environment = ProcessInfo.processInfo.environment
        runAsyncAction(.capabilityWrite, then: { [weak self] in
            self?.lastCapabilityReport = box.report
            self?.refreshCapabilities(afterRestart: prepared.restartsDaemon)
        }) {
            let report = runConfirmedCapabilityChange(
                prepared,
                restart: { label.map { performDaemonRestart(label: $0) } ?? "Restart refused (unexpected agent label)" },
                probeLive: {
                    let daemon = label.map { probeDaemonStatus(label: $0) } ?? .unknown("unexpected agent label")
                    return probeLiveCapabilitiesAfterRestart(daemon: daemon, nodePath: node, cliPath: cli, socketPath: socket)
                },
                reread: { live in readCapabilityPaneFiles(environment: environment, live: live) })
            box.report = report
            return report.line
        }
    }

    /// Double-clicking Browxai.app (or opening it from Spotlight) while it already runs.
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        presentCompanion()
        return true
    }

    private func updatePopover() {
        let model: PopoverModel
        if let snapshot = lastSnapshot {
            model = buildPopoverModel(
                snapshot, pendingAction: pendingAction, feedback: lastFeedback,
                updateHint: updateAvailableHint(updateModel))
        } else {
            model = loadingPopoverModel()
        }
        popoverController.update(model)
        if popover.isShown {
            popover.contentSize = popoverController.preferredContentSize
        }
        updateBadge(model.health)
    }

    /// Orange dot on the status item button while something needs attention. The mark itself
    /// stays a template image, so it keeps tinting for light and dark menu bars.
    private func updateBadge(_ health: OverallHealth) {
        guard let button = statusItem?.button else { return }
        button.wantsLayer = true
        guard let host = button.layer else { return }
        if health != .attention {
            badgeLayer?.removeFromSuperlayer()
            badgeLayer = nil
            return
        }
        let layer: CALayer
        if let existing = badgeLayer {
            layer = existing
        } else {
            layer = CALayer()
            layer.bounds = CGRect(x: 0, y: 0, width: 7, height: 7)
            layer.cornerRadius = 3.5
            layer.borderWidth = 1
            host.addSublayer(layer)
            badgeLayer = layer
        }
        layer.contentsScale = button.window?.backingScaleFactor ?? 2.0
        button.effectiveAppearance.performAsCurrentDrawingAppearance {
            layer.backgroundColor = NSColor.systemOrange.cgColor
            layer.borderColor = NSColor.black.withAlphaComponent(0.25).cgColor
        }
        layer.position = CGPoint(x: host.bounds.maxX - 6, y: host.bounds.maxY - 6)
    }

    private func perform(_ action: MenuRow.Action) {
        switch action {
        case .none: break
        case .daemonStart: startDaemon(nil)
        case .daemonStop: stopDaemon(nil)
        case .daemonRestart: restartDaemon(nil)
        case .loginItemRegister: enableLoginItem(nil)
        case .loginItemUnregister: disableLoginItem(nil)
        case .openLoginItemsSettings: openLoginItemsSettings(nil)
        case .startHelper: startDesktopHelper(nil)
        case .stopHelper: stopDesktopHelper(nil)
        case .requestPermissions: requestHelperPermissions(nil)
        case .openAccessibilitySettings: openAccessibilitySettings(nil)
        case .openScreenRecordingSettings: openScreenRecordingSettings(nil)
        case .copySocket: copySocketPath(nil)
        case .openCompanion: presentCompanion()
        case .copyText(let text): copyToClipboard(text)
        case .openReleaseNotes(let tag): openReleaseNotes(tag: tag)
        case .checkForUpdates: checkForUpdates()
        case .openDesktopAppsSettings: showDesktopAppsSettings()
        case .showUpdates: showUpdates()
        case .setUpdateAutoCheck(let on): setUpdateAutoCheck(on)
        case .showOnboarding: presentOnboarding()
        case .mcpOperation(let client, let operation): confirmAndRunMcp(client, operation)
        case .mcpJsonOperation(let client, let operation): confirmAndRunMcpJson(client, operation)
        case .capabilitySetting(let action): handleCapabilityAction(action)
        case .reloadAdvanced: refreshAdvanced()
        case .quit: quitApp(nil)
        }
    }

    // MARK: - Refresh lifecycle

    private func startOpenTimer() {
        stopOpenTimer()
        let timer = Timer(
            timeInterval: openMenuRefreshIntervalSec,
            repeats: true
        ) { [weak self] _ in
            guard let self = self else { return }
            guard self.isMenuOpen || self.isPopoverOpen || self.companion.isShown || self.onboarding.isShown else {
                self.stopOpenTimer()
                return
            }
            self.triggerRefresh()
        }
        // .common includes NSEventTrackingRunLoopMode so the timer fires while the menu is open.
        RunLoop.main.add(timer, forMode: .common)
        refreshTimer = timer
    }

    private func stopOpenTimer() {
        refreshTimer?.invalidate()
        refreshTimer = nil
    }

    private func triggerRefresh() {
        guard !isRefreshing, pendingAction == nil else { return }
        isRefreshing = true
        let layoutCopy = layout
        probeQueue.async { [weak self] in
            let snapshot = collectStatusSnapshot(layoutCopy)
            DispatchQueue.main.async {
                guard let self = self else { return }
                self.isRefreshing = false
                self.lastSnapshot = snapshot
                self.lastDaemonSocketPath = snapshot.daemonSocketPath
                self.renderCurrentState()
                // The daemon started, stopped or restarted under an open Capabilities or Advanced pane: ask again.
                if self.companion.isShown, self.companionPane == .capabilities, self.capabilityDaemon != snapshot.daemon {
                    self.refreshCapabilities()
                }
                if self.companion.isShown, self.companionPane == .advanced, self.advancedDaemon != snapshot.daemon {
                    self.refreshAdvanced()
                }
            }
        }
    }

    private func runAsyncAction(
        _ action: PendingAction, then: (() -> Void)? = nil, work: @escaping () -> String
    ) {
        runAsyncFeedbackAction(action, then: then) { ActionFeedback(message: work()) }
    }

    /// The same, for work whose line carries a button (Start's Open Login Items).
    private func runAsyncFeedbackAction(
        _ action: PendingAction, then: (() -> Void)? = nil, work: @escaping () -> ActionFeedback
    ) {
        guard pendingAction == nil else { return }
        pendingAction = action
        lastFeedback = nil
        renderCurrentState()
        let layoutCopy = layout
        probeQueue.async { [weak self] in
            let feedback = work()
            let snapshot = collectStatusSnapshot(layoutCopy)
            DispatchQueue.main.async {
                guard let self = self else { return }
                self.pendingAction = nil
                self.lastFeedback = feedback
                self.lastSnapshot = snapshot
                self.lastDaemonSocketPath = snapshot.daemonSocketPath
                self.renderCurrentState()
                then?()
            }
        }
    }

    // MARK: - Menu rendering

    private func renderCurrentState() {
        updatePopover()
        updateCompanion()
        updateOnboarding()
        guard let snapshot = lastSnapshot else {
            renderLoadingMenu()
            return
        }
        let rows = buildStatusMenuRows(
            snapshot,
            pendingAction: pendingAction,
            feedback: lastFeedback,
            updatePhase: updateDisplayPhase(updateSectionInput()),
            approvals: approvalsState
        )
        renderRows(rows)
    }

    private func renderLoadingMenu() {
        menu.removeAllItems()
        let loading = NSMenuItem(title: "Refreshing status...", action: nil, keyEquivalent: "")
        loading.isEnabled = false
        menu.addItem(loading)
        menu.addItem(.separator())
        let quit = NSMenuItem(
            title: "Quit Browxai",
            action: #selector(quitApp(_:)),
            keyEquivalent: "q"
        )
        quit.target = self
        quit.isEnabled = true
        menu.addItem(quit)
    }

    private func renderRows(_ rows: [MenuRow]) {
        menu.removeAllItems()
        for row in rows {
            if row.separatorBefore {
                menu.addItem(.separator())
            }
            let item: NSMenuItem
            switch row.action {
            case .none:
                item = NSMenuItem(title: row.title, action: nil, keyEquivalent: "")
            case .daemonStart:
                item = NSMenuItem(
                    title: row.title, action: #selector(startDaemon(_:)), keyEquivalent: "")
                item.target = self
            case .daemonStop:
                item = NSMenuItem(
                    title: row.title, action: #selector(stopDaemon(_:)), keyEquivalent: "")
                item.target = self
            case .daemonRestart:
                item = NSMenuItem(
                    title: row.title, action: #selector(restartDaemon(_:)), keyEquivalent: "")
                item.target = self
            case .loginItemRegister:
                item = NSMenuItem(
                    title: row.title, action: #selector(enableLoginItem(_:)), keyEquivalent: "")
                item.target = self
            case .loginItemUnregister:
                item = NSMenuItem(
                    title: row.title, action: #selector(disableLoginItem(_:)), keyEquivalent: "")
                item.target = self
            case .openLoginItemsSettings:
                item = NSMenuItem(
                    title: row.title,
                    action: #selector(openLoginItemsSettings(_:)),
                    keyEquivalent: ""
                )
                item.target = self
            case .startHelper:
                item = NSMenuItem(
                    title: row.title, action: #selector(startDesktopHelper(_:)), keyEquivalent: "")
                item.target = self
            case .stopHelper:
                item = NSMenuItem(
                    title: row.title, action: #selector(stopDesktopHelper(_:)), keyEquivalent: "")
                item.target = self
            case .requestPermissions:
                item = NSMenuItem(
                    title: row.title,
                    action: #selector(requestHelperPermissions(_:)),
                    keyEquivalent: ""
                )
                item.target = self
            case .openAccessibilitySettings:
                item = NSMenuItem(
                    title: row.title,
                    action: #selector(openAccessibilitySettings(_:)),
                    keyEquivalent: ""
                )
                item.target = self
            case .openScreenRecordingSettings:
                item = NSMenuItem(
                    title: row.title,
                    action: #selector(openScreenRecordingSettings(_:)),
                    keyEquivalent: ""
                )
                item.target = self
            case .copySocket:
                item = NSMenuItem(
                    title: row.title,
                    action: #selector(copySocketPath(_:)),
                    keyEquivalent: ""
                )
                item.target = self
                item.toolTip = lastDaemonSocketPath
            case .checkForUpdates:
                item = NSMenuItem(
                    title: row.title, action: #selector(checkForUpdatesFromMenu(_:)), keyEquivalent: "")
                item.target = self
            case .copyText, .openReleaseNotes, .showOnboarding, .mcpOperation, .mcpJsonOperation, .capabilitySetting,
                .openDesktopAppsSettings, .showUpdates, .setUpdateAutoCheck, .reloadAdvanced:
                item = NSMenuItem(title: row.title, action: nil, keyEquivalent: "")
            case .openCompanion:
                item = NSMenuItem(
                    title: row.title,
                    action: #selector(openCompanionWindow(_:)),
                    keyEquivalent: ""
                )
                item.target = self
            case .quit:
                item = NSMenuItem(
                    title: row.title,
                    action: #selector(quitApp(_:)),
                    keyEquivalent: "q"
                )
                item.target = self
            }
            item.isEnabled = row.enabled
            menu.addItem(item)
        }
    }

    // MARK: - Actions

    private func validatedCurrentAgentLabel() -> String? {
        return validatedAgentLabel(forBundleID: infoValue(layout, "CFBundleIdentifier"))
    }

    private func refuseInvalidBundleID() {
        lastFeedback = ActionFeedback(message: "Refused: unexpected CFBundleIdentifier in Info.plist")
        renderCurrentState()
    }

    @objc private func startDaemon(_ sender: Any?) {
        guard let label = validatedCurrentAgentLabel() else {
            refuseInvalidBundleID()
            return
        }
        // On a fresh install Start registers the agent first and shows
        // "Starting the Browxai service" while it does (status-start-agent-model.swift).
        let progress: (String) -> Void = { [weak self] line in
            DispatchQueue.main.async {
                guard let self = self, self.pendingAction == .daemonStart else { return }
                self.lastFeedback = ActionFeedback(message: line)
                self.renderCurrentState()
            }
        }
        runAsyncFeedbackAction(.daemonStart) { performDaemonStart(label: label, progress: progress) }
    }

    @objc private func stopDaemon(_ sender: Any?) {
        guard let label = validatedCurrentAgentLabel() else {
            refuseInvalidBundleID()
            return
        }
        runAsyncAction(.daemonStop) { performDaemonStop(label: label) }
    }

    @objc private func restartDaemon(_ sender: Any?) {
        guard let label = validatedCurrentAgentLabel() else {
            refuseInvalidBundleID()
            return
        }
        runAsyncAction(.daemonRestart) { performDaemonRestart(label: label) }
    }

    @objc private func enableLoginItem(_ sender: Any?) {
        guard let label = validatedCurrentAgentLabel() else {
            refuseInvalidBundleID()
            return
        }
        let plistName = label + ".plist"
        runAsyncAction(.loginItemRegister) { performLoginItemRegister(plistName: plistName) }
    }

    @objc private func disableLoginItem(_ sender: Any?) {
        guard let label = validatedCurrentAgentLabel() else {
            refuseInvalidBundleID()
            return
        }
        let plistName = label + ".plist"
        runAsyncAction(.loginItemUnregister) { performLoginItemUnregister(plistName: plistName) }
    }

    @objc private func openLoginItemsSettings(_ sender: Any?) {
        openLoginItemsSettingsOnMain()
    }

    /// A desktop helper left running from an older build (Browxai.app was
    /// replaced) is stopped and started again from this bundle. An operator
    /// Stop stays: with the Stop marker present nothing happens.
    private func refreshStaleHelperAtStart() {
        let control = SystemDesktopHelperLifecycle(
            appBundleURL: layout.contents.deletingLastPathComponent(),
            socketPath: resolveDesktopHelperSocketPath())
        probeQueue.async { [weak self] in
            guard let message = desktopHelperRefreshMessage(refreshStaleDesktopHelper(control)) else { return }
            DispatchQueue.main.async {
                guard let self = self else { return }
                self.lastFeedback = ActionFeedback(message: message)
                self.triggerRefresh()
            }
        }
    }

    @objc private func startDesktopHelper(_ sender: Any?) {
        let appBundleURL = layout.contents.deletingLastPathComponent()
        let socketPath = resolveDesktopHelperSocketPath()
        runAsyncAction(.startHelper) {
            performStartDesktopHelper(appBundleURL: appBundleURL, socketPath: socketPath)
        }
    }

    @objc private func stopDesktopHelper(_ sender: Any?) {
        let socketPath = resolveDesktopHelperSocketPath()
        runAsyncAction(.stopHelper) {
            performStopDesktopHelper(socketPath: socketPath)
        }
    }

    @objc private func requestHelperPermissions(_ sender: Any?) {
        let socketPath = resolveDesktopHelperSocketPath()
        runAsyncAction(.requestPermissions) {
            performRequestHelperPermissions(socketPath: socketPath)
        }
    }

    @objc private func openAccessibilitySettings(_ sender: Any?) {
        openSystemSettingsPaneOnMain(accessibilitySettingsURLString)
    }

    @objc private func openScreenRecordingSettings(_ sender: Any?) {
        openSystemSettingsPaneOnMain(screenRecordingSettingsURLString)
    }

    @objc private func copySocketPath(_ sender: Any?) {
        let pasteboard = NSPasteboard.general
        pasteboard.clearContents()
        pasteboard.setString(lastDaemonSocketPath, forType: .string)
        lastFeedback = ActionFeedback(message: "Copied daemon socket path")
        renderCurrentState()
    }

    @objc private func quitApp(_ sender: Any?) {
        stopOpenTimer()
        NSApp.terminate(nil)
    }
}

/// Passive macOS UserNotifications delivery for R5 high-reach saved-allow opens
/// (RFC 0025 section 1.4 Option D, Slice P8). No click required; silently no-ops
/// when notification permission is denied or when running outside an `.app` bundle.
final class UserNotificationDesktopOpenNotifier: NSObject, DesktopOpenUserNotifier,
    UNUserNotificationCenterDelegate
{
    private static let categoryIdentifier = "com.kalebtec.browxai.desktop-always-used"
    private static let openSettingsActionIdentifier = "open-desktop-apps-settings"
    private static let threadIdentifier = "com.kalebtec.browxai.desktop-always-used"

    private let onOpenSettings: () -> Void
    private var configuredCenter = false

    init(onOpenSettings: @escaping () -> Void) {
        self.onOpenSettings = onOpenSettings
        super.init()
    }

    private func activeNotificationCenter(actionTitle: String) -> UNUserNotificationCenter? {
        guard Bundle.main.bundleURL.pathExtension.lowercased() == "app",
            Bundle.main.bundleIdentifier != nil
        else { return nil }
        let center = UNUserNotificationCenter.current()
        if !configuredCenter {
            configuredCenter = true
            center.delegate = self
            let openAction = UNNotificationAction(
                identifier: Self.openSettingsActionIdentifier,
                title: actionTitle,
                options: [.foreground])
            let category = UNNotificationCategory(
                identifier: Self.categoryIdentifier,
                actions: [openAction],
                intentIdentifiers: [],
                options: [])
            center.setNotificationCategories([category])
        }
        return center
    }

    func postPassiveNotice(_ notice: DesktopOpenPassiveNotice) {
        guard let center = activeNotificationCenter(actionTitle: notice.actionTitle) else { return }
        func enqueue() {
            let content = UNMutableNotificationContent()
            content.title = notice.notificationTitle
            content.body = notice.notificationBody
            content.categoryIdentifier = Self.categoryIdentifier
            content.threadIdentifier = Self.threadIdentifier
            content.interruptionLevel = .passive
            let request = UNNotificationRequest(
                identifier: "browxai-desktop-always-used-\(UUID().uuidString)",
                content: content,
                trigger: nil)
            center.add(request) { _ in }
        }
        center.getNotificationSettings { settings in
            switch settings.authorizationStatus {
            case .authorized, .provisional:
                enqueue()
            case .notDetermined:
                center.requestAuthorization(options: [.alert, .provisional]) { granted, _ in
                    if granted { enqueue() }
                }
            default:
                break
            }
        }
    }

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        completionHandler([.banner, .list])
    }

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        if response.actionIdentifier == Self.openSettingsActionIdentifier
            || response.actionIdentifier == UNNotificationDefaultActionIdentifier
        {
            DispatchQueue.main.async { [weak self] in
                self?.onOpenSettings()
            }
        }
        completionHandler()
    }
}

/// The daemon restart the operator host asks for, on the same launchctl path and
/// validated agent label as Restart Daemon. Without a valid label nothing restarts.
final class LaunchdOperatorDaemonControl: OperatorDaemonControl {
    private let label: String?

    init(label: String?) { self.label = label }

    func isRunning() -> Bool {
        guard let label = label, case .running = probeDaemonStatus(label: label) else { return false }
        return true
    }

    func restart() -> String {
        guard let label = label else { return "Restart refused (unexpected agent label)" }
        return performDaemonRestart(label: label)
    }
}

let showCompanionNotificationName = Notification.Name("com.kalebtec.browxai.show-companion")

/// Another status bar instance of this app that is already running, if any.
func otherRunningStatusBarInstance() -> NSRunningApplication? {
    guard let bundleID = Bundle.main.bundleIdentifier else { return nil }
    let me = ProcessInfo.processInfo.processIdentifier
    return NSRunningApplication.runningApplications(withBundleIdentifier: bundleID).first { app in
        let policy: PeerActivationPolicy
        switch app.activationPolicy {
        case .regular: policy = .regular
        case .accessory: policy = .accessory
        default: policy = .prohibited
        }
        return isOtherStatusBarInstance(
            peerPid: app.processIdentifier, myPid: me, peerTerminated: app.isTerminated, peerPolicy: policy)
    }
}

func runStatusBarApp(_ layout: Layout) -> Never {
    if let other = otherRunningStatusBarInstance() {
        DistributedNotificationCenter.default().postNotificationName(
            showCompanionNotificationName, object: nil, userInfo: nil, deliverImmediately: true)
        other.activate(options: [])
        exit(0)
    }
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    let controller = StatusBarController(layout: layout)
    app.delegate = controller
    app.run()
    exit(0)
}
