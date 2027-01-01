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

/// Reads what a pane shows, on the probe queue, for the service state it is handed. The closure
/// it returns stores the result on the main thread.
private typealias PaneRead = (DaemonState, _ socketPath: String) -> () -> Void

final class StatusBarController: NSObject, NSApplicationDelegate, NSMenuDelegate,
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
    private let popoverPanel = StatusMenuPanelController()
    private var badgeLayer: CALayer?
    private let companion = CompanionWindowController()
    private let onboarding = AppWizardWindowController()
    private var showCompanionObserver: NSObjectProtocol?
    private var lastMcp: [McpClientDetection] = []
    private var lastMcpJson: [McpJsonDetection] = []
    private var isRefreshing = false
    private var pendingAction: PendingAction? = nil {
        didSet {
            guard pendingAction == nil, quitWaitsForAction else { return }
            quitWaitsForAction = false
            NSApp.reply(toApplicationShouldTerminate: true)
        }
    }
    /// Quit was asked for while an action that must finish was running.
    private var quitWaitsForAction = false
    private var lastFeedback: ActionFeedback? = nil
    private var lastSnapshot: StatusSnapshot? = nil
    /// The rows the open or last opened right-click menu holds. Nil for the loading menu.
    private var shownMenuRows: [MenuRow]? = nil
    private var lastDaemonSocketPath: String
    /// Shared setup record and App Wizard live state (RFC 0024 Slices S11-S13).
    private let setupRecordFS = DarwinSetupRecordFileSystem()
    private var setupRecord: SetupRecord? = nil
    private var wizardState = AppWizardSessionState()
    private var wizardPermissionTracker = AppWizardPermissionTracker()
    private var wizardServiceAnswering: Bool? = nil
    private var wizardCapabilitiesEffective: [String] = defaultCapabilityNames
    private var wizardSettingsData: Data? = nil
    private var wizardSettingsReadError: String? = nil
    private var wizardCommandLink: WizardCommandLinkSnapshot? = nil
    private var isProbingCommandLink = false
    private var approvalsEverReady = false
    private var isTerminating = false
    private var wizardClosedExplicitly = false
    /// What the Capabilities pane last read, and the daemon state it asked under.
    private var capabilityFiles: CapabilityPaneFiles?
    private var capabilityDaemon: DaemonState?
    private var isReadingCapabilities = false
    /// What the read-only Advanced pane last read, and the daemon state it asked under.
    private var advancedInput: AdvancedPaneInput?
    private var advancedDaemon: DaemonState?
    private var isReadingAdvanced = false
    /// What the Approvals and Sites panes last read, and the daemon state they asked under.
    private var settingsPaneInput: SettingsPaneInput?
    private var settingsPaneDaemon: DaemonState?
    private var isReadingSettingsPane = false
    private var lastApprovalsSitesNotice: String?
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

    deinit {
        popoverPanel.close()
        if let observer = showCompanionObserver {
            DistributedNotificationCenter.default().removeObserver(observer)
        }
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

        popoverPanel.onAction = { [weak self] action in self?.perform(action) }
        popoverPanel.onDidClose = { [weak self] in self?.popoverPanelDidClose() }
        popoverPanel.update(loadingPopoverModel())

        companion.onAction = { [weak self] action in self?.perform(action) }
        companion.onWillClose = { [weak self] in self?.windowDidClose() }
        companion.onSelectPane = { [weak self] pane in
            self?.companionPane = pane
            // A refusal belongs to the pane it happened in.
            self?.lastApprovalsSitesNotice = nil
            self?.updateCompanion()
            if pane == .mcpClients { self?.refreshMcp() }
            if pane == .capabilities { self?.refreshCapabilities() }
            if pane == .approvals || pane == .sites || pane == .diagnostics || pane == .tools {
                self?.refreshApprovalsSites()
            }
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
        onboarding.onMenuAction = { [weak self] action in self?.performWizardMenuAction(action) }
        onboarding.onSelectLanguage = { [weak self] choice in self?.handleWizardSelectLanguage(choice) }
        onboarding.onToggleDesktopAppsDraft = { [weak self] on in self?.handleWizardToggleDesktopAppsDraft(on) }
        onboarding.onShowExamplePrompt = { [weak self] in self?.handleWizardShowExamplePrompt() }
        onboarding.onDismissExamplePrompt = { [weak self] in self?.handleWizardDismissExamplePrompt() }
        onboarding.onPermissionAction = { [weak self] action in self?.handleWizardPermissionAction(action) }
        onboarding.onInstallCommandLink = { [weak self] in self?.handleWizardInstallCommandLink() }
        onboarding.onOpenItemAction = { [weak self] item in self?.handleWizardOpenItem(item) }
        onboarding.onBack = { [weak self] in self?.handleWizardBack() }
        onboarding.onNext = { [weak self] in self?.handleWizardNext() }
        onboarding.onSkip = { [weak self] in self?.handleWizardSkip() }
        onboarding.onFinishLater = { [weak self] in self?.handleWizardFinishLater() }
        onboarding.onReviewSetup = { [weak self] in self?.handleWizardReviewSetup() }
        onboarding.onWillClose = { [weak self] in self?.handleWizardWillClose() }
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
            guard let self = self, let line = updateRefusalMessage(decision, now: Date(), strings: self.currentAppStrings())
            else { return }
            self.lastFeedback = ActionFeedback(message: line)
        }
        runner.start()
        updateRunner = runner
        startOperatorChannel()
        evaluateLaunchAutoOpenWizard()
    }

    /// Closing the companion window or the welcome only closes that window. The status item and the
    /// daemon keep running; Quit is the only way out.
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        false
    }

    /// Quitting between the stop and the start of a restart would leave the service off, so Quit
    /// waits for the action that runs. `pendingAction` answers when it ends.
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        guard pendingAction?.holdsQuit == true else { return .terminateNow }
        quitWaitsForAction = true
        lastFeedback = ActionFeedback(message: "Browxai quits when the current change is done.")
        renderCurrentState()
        return .terminateLater
    }

    func applicationWillTerminate(_ notification: Notification) {
        isTerminating = true
        popoverPanel.close()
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
            presenter: NSAlertPromptPresenter(onBeforeShow: { [weak self] in
                self?.popoverPanel.close()
            }), authenticator: LocalOwnerAuthenticator(),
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
            // The service that just connected reads the saved lists.
            self.lastDesktopListsNotice = nil
            self.probeQueue.async {
                guard let host = host else { return }
                let synced = syncVerifiedLiveDesktopLists { lists in host.sendDesktopLists(lists) }
                if !synced {
                    NSLog("operator channel: verified desktop-lists sync did not send on ready")
                }
            }
        }
        host.onState = { [weak self] state in
            if state == .ready { self?.approvalsEverReady = true }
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
            if popoverPanel.isShown { popoverPanel.close() }
            statusItem?.menu = menu
            button.performClick(nil)
            // Remove the menu after tracking so left-click keeps opening the panel.
            DispatchQueue.main.async { [weak self] in self?.statusItem?.menu = nil }
            return
        }
        if popoverPanel.isShown {
            popoverPanel.close()
            return
        }
        isPopoverOpen = true
        updatePopover()
        popoverPanel.show(relativeTo: button)
        triggerRefresh()
        startOpenTimer()
    }

    private func popoverPanelDidClose() {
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

    // MARK: - First-run App Wizard (RFC 0024 Slices S11-S13)

    private func isApprovalPromptActive() -> Bool {
        guard let coordinator = approvals else { return false }
        return coordinator.phase != .idle
    }

    private func evaluateLaunchAutoOpenWizard() {
        let layoutCopy = layout
        let fs = setupRecordFS
        let legacyFlag = UserDefaults.standard.bool(forKey: onboardingCompletedDefaultsKey)
        let finishedLater = UserDefaults.standard.bool(forKey: appWizardFinishLaterDefaultsKey)
        probeQueue.async { [weak self] in
            let snapshot = collectStatusSnapshot(layoutCopy)
            let answering: Bool? = {
                if case .running = snapshot.daemon {
                    return probeDaemonSocketAnswering(socketPath: snapshot.daemonSocketPath)
                }
                return false
            }()
            let caps = readWizardEffectiveCapabilities(daemon: snapshot.daemon)
            let settingsRead = readWizardSettingsBytes()
            let recordPath = currentSetupRecordPath()
            var record = readSetupRecord(at: recordPath, fs: fs).record

            let firstRunFacts = FirstRunFacts(
                snapshot: snapshot,
                serviceAnswering: answering,
                desktopAppsEnabled: caps.contains("native-desktop"),
                connectedClients: nil,
                commandOnPath: nil,
                approvals: .waiting,
                approvalsEverReady: false
            )
            let migration = firstRunLegacyMigration(
                flagSet: legacyFlag, facts: firstRunFacts, record: record, now: Date())
            if let update = migration.update,
                case .written(let written) = writeSetupRecord(at: recordPath, update: update, now: Date(), fs: fs)
            {
                record = written
            }

            DispatchQueue.main.async {
                guard let self = self else { return }
                self.lastSnapshot = snapshot
                self.lastDaemonSocketPath = snapshot.daemonSocketPath
                self.wizardServiceAnswering = answering
                self.wizardCapabilitiesEffective = caps
                switch settingsRead {
                case .success(let data):
                    self.wizardSettingsData = data
                    self.wizardSettingsReadError = nil
                case .failure(let err):
                    self.wizardSettingsData = nil
                    self.wizardSettingsReadError = err.message
                }
                self.setupRecord = record
                self.renderCurrentState()

                if shouldAutoOpenAppWizard(
                    record: record,
                    finishedLaterLastRun: finishedLater,
                    legacyFlagOutcome: migration.outcome,
                    approvalPromptActive: self.isApprovalPromptActive()
                ) {
                    self.presentOnboarding(mode: .firstLaunch)
                }
            }
        }
    }

    private func currentAppStrings() -> AppStrings {
        AppStrings.forLocaleCode(setupRecord?.language?.value.rawValue)
    }

    private func buildWizardFacts(snapshot: StatusSnapshot, strings: AppStrings? = nil) -> AppWizardFacts {
        let activeStrings = strings ?? currentAppStrings()
        let wrapper = packagedWrapperPath()
        let clientFacts = collectWizardClientFacts(
            cliDetections: lastMcp, jsonDetections: lastMcpJson, wrapperPath: wrapper)
        let axGranted: Bool?
        let srGranted: Bool?
        switch snapshot.helper {
        case .reachable(let summary) where !summary.stopped:
            axGranted = summary.accessibility
            srGranted = summary.screenRecording
        default:
            axGranted = nil
            srGranted = nil
        }
        return AppWizardFacts(
            snapshot: snapshot,
            serviceAnswering: wizardServiceAnswering,
            capabilitiesEffective: wizardCapabilitiesEffective,
            connectedClients: clientFacts.connected,
            staleClients: clientFacts.stale,
            ownServerClients: clientFacts.ownServer,
            commandOnPath: wizardCommandLink?.commandOnPath,
            commandShadowed: wizardCommandLink?.commandShadowed,
            commandLinkedByCask: wizardCommandLink?.caskManaged ?? false,
            commandTargetDescription: wizardCommandLink?.localizedTargetDescription(strings: activeStrings),
            approvals: approvalsState ?? .waiting,
            approvalsEverReady: approvalsEverReady,
            screenRecordingNeedsRelaunch: wizardPermissionTracker.screenRecordingNeedsRelaunch(granted: srGranted),
            accessibilityDenied: wizardPermissionTracker.accessibilityDenied(granted: axGranted),
            screenRecordingDenied: wizardPermissionTracker.screenRecordingDenied(granted: srGranted),
            cliClientDetections: lastMcp,
            jsonClientDetections: lastMcpJson,
            wrapperPath: wrapper,
            launcherInstalled: mcpLauncher(appContents: layout.contents, home: NSHomeDirectory()).path != nil,
            currentSettingsData: wizardSettingsData,
            inheritedCapabilities: splitCapabilityList(ProcessInfo.processInfo.environment["BROWX_CAPABILITIES"])
        )
    }

    private func currentFinishSetupLine(snapshot: StatusSnapshot) -> String? {
        guard setupRecord?.completedOnce == nil else { return nil }
        let wrapper = packagedWrapperPath()
        let clientFacts = collectWizardClientFacts(
            cliDetections: lastMcp, jsonDetections: lastMcpJson, wrapperPath: wrapper)
        let firstRunFacts = FirstRunFacts(
            snapshot: snapshot,
            serviceAnswering: wizardServiceAnswering,
            desktopAppsEnabled: wizardCapabilitiesEffective.contains("native-desktop"),
            connectedClients: lastMcp.isEmpty && lastMcpJson.isEmpty ? nil : clientFacts.connected,
            commandOnPath: wizardCommandLink?.commandOnPath,
            approvals: approvalsState ?? .waiting,
            approvalsEverReady: approvalsEverReady
        )
        let state = buildFirstRunState(
            facts: firstRunFacts, record: setupRecord, strings: currentAppStrings())
        return state.progressLine
    }

    private func refreshCommandLink() {
        guard !isProbingCommandLink else { return }
        isProbingCommandLink = true
        let bundleURL = layout.contents.deletingLastPathComponent()
        let wrapper = packagedWrapperPath()
        let env = ProcessInfo.processInfo.environment
        let strings = currentAppStrings()
        probeQueue.async { [weak self] in
            let snap = probeWizardCommandLinkSnapshot(
                appBundleURL: bundleURL, wrapperPath: wrapper, environment: env, strings: strings)
            DispatchQueue.main.async {
                guard let self = self else { return }
                self.isProbingCommandLink = false
                self.wizardCommandLink = snap
                self.renderCurrentState()
            }
        }
    }

    private func presentOnboarding(mode: AppWizardOpenMode = .review) {
        if popoverPanel.isShown { popoverPanel.close() }
        enterDockMode()
        wizardClosedExplicitly = false
        // A result from before the wizard opened is not about any of its steps.
        if pendingAction == nil { lastFeedback = nil }
        let strings = currentAppStrings()
        if let snapshot = lastSnapshot {
            let facts = buildWizardFacts(snapshot: snapshot, strings: strings)
            wizardState = openAppWizard(facts: facts, record: setupRecord, mode: mode, strings: strings)
        } else {
            wizardState = AppWizardSessionState(currentStep: .welcome)
        }
        updateOnboarding()
        onboarding.present()
        refreshMcp()
        refreshCommandLink()
        triggerRefresh()
        startOpenTimer()
    }

    private func updateOnboarding() {
        guard let snapshot = lastSnapshot else { return }
        let strings = currentAppStrings()
        let facts = buildWizardFacts(snapshot: snapshot, strings: strings)
        wizardState = wizardRefreshStep(state: wizardState, facts: facts)
        wizardState.pendingAction = pendingAction
        // The last result shows on the step it happened on. Moving to another step clears it.
        switch wizardState.currentStep {
        case .service: wizardState.serviceFeedback = lastFeedback
        case .clients: wizardState.clientsFeedback = lastFeedback?.message
        case .permissions: wizardState.permissionsFeedback = lastFeedback?.message
        case .command:
            wizardState.commandFeedback = pendingAction == .commandLinkInstall
                ? strings.text("wizard.command.installing") : lastFeedback?.message
        case .welcome, .consent, .done: break
        }
        let vm = buildAppWizardViewModel(
            state: wizardState,
            facts: facts,
            record: setupRecord,
            strings: strings
        )
        let stepModel = wizardCommandLink?.localizedStepModel(strings: strings)
        onboarding.update(viewModel: vm, commandLinkStepModel: stepModel, strings: strings)
    }

    /// Save setup progress off the main thread. A write that fails is said on the open wizard, or
    /// in the result line when the wizard is closed.
    /// `whenDone` runs on the main queue once the write has ended, saved or refused.
    private func writeWizardRecord(_ update: SetupRecordUpdate, whenDone: @escaping () -> Void = {}) {
        let fs = setupRecordFS
        let path = currentSetupRecordPath()
        probeQueue.async { [weak self] in
            let result = writeSetupRecord(at: path, update: update, now: Date(), fs: fs)
            DispatchQueue.main.async {
                guard let self = self else { return }
                switch result {
                case .written(let written):
                    self.setupRecord = written
                    self.wizardState.recordFailure = nil
                case .refused:
                    let line = self.currentAppStrings().text("wizard.record.save-failed")
                    if self.onboarding.isShown {
                        self.wizardState.recordFailure = line
                    } else {
                        self.lastFeedback = ActionFeedback(message: line)
                    }
                }
                whenDone()
                self.renderCurrentState()
            }
        }
    }

    /// `endsAction` is for a transition that ends the pending action. The action stays pending
    /// until the setup record is written, so a Quit that waits for it does not lose the record.
    private func applyWizardTransition(_ transition: AppWizardTransition, endsAction: Bool = false) {
        if transition.state.currentStep != wizardState.currentStep && (pendingAction == nil || endsAction) {
            lastFeedback = nil
        }
        wizardState = transition.state
        if let finishLater = transition.effect.setFinishLaterFlag {
            UserDefaults.standard.set(finishLater, forKey: appWizardFinishLaterDefaultsKey)
        }
        if let update = transition.effect.recordUpdate {
            writeWizardRecord(update) { [weak self] in
                if endsAction { self?.pendingAction = nil }
            }
        } else if endsAction {
            pendingAction = nil
        }
        if transition.effect.shouldClose {
            wizardClosedExplicitly = true
            onboarding.window?.close()
        } else {
            if wizardState.currentStep == .clients { refreshMcp() }
            if wizardState.currentStep == .command { refreshCommandLink() }
            renderCurrentState()
        }
    }

    private func performWizardMenuAction(_ action: MenuRow.Action) {
        perform(action)
    }

    private func handleWizardSelectLanguage(_ choice: AppWizardLanguageChoice) {
        let t = wizardSelectLanguage(state: wizardState, choice: choice, at: setupStamp(Date()))
        applyWizardTransition(t)
    }

    private func handleWizardToggleDesktopAppsDraft(_ enabled: Bool) {
        let t = wizardSetDraftDesktopApps(state: wizardState, enabled: enabled, at: setupStamp(Date()))
        applyWizardTransition(t)
    }

    private func handleWizardShowExamplePrompt() {
        let t = wizardSetShowingExample(state: wizardState, showing: true)
        wizardState = t.state
        let model = buildWizardExampleSheetModel(strings: currentAppStrings())
        onboarding.presentExamplePromptSheet(model)
    }

    private func handleWizardDismissExamplePrompt() {
        let t = wizardSetShowingExample(state: wizardState, showing: false)
        wizardState = t.state
    }

    private func handleWizardPermissionAction(_ action: AppWizardPermissionAction) {
        switch action {
        case .startHelper:
            startDesktopHelper(nil)
        case .openSettings(let kind):
            wizardPermissionTracker.noteOpenedSettings(kind)
            switch kind {
            case .accessibility:
                openAccessibilitySettings(nil)
            case .screenRecording:
                openScreenRecordingSettings(nil)
            }
            updateOnboarding()
        case .request(let kind):
            let socketPath = resolveDesktopHelperSocketPath()
            let strings = currentAppStrings()
            var grantedNow = false
            runAsyncAction(.requestPermissions, then: { [weak self] in
                self?.wizardPermissionTracker.noteRequested(kind, grantedNow: grantedNow)
                self?.updateOnboarding()
            }) {
                let outcome = requestHelperPermissionsDetailed(socketPath: socketPath, kind: kind)
                switch outcome {
                case .ok(let perms):
                    grantedNow = (kind == .accessibility) ? perms.accessibility : perms.screenRecording
                    switch kind {
                    case .accessibility:
                        return perms.accessibility
                            ? strings.text("wizard.permissions.accessibility-allowed")
                            : strings.text("wizard.permissions.accessibility-prompted")
                    case .screenRecording:
                        return perms.screenRecording
                            ? strings.text("wizard.permissions.screen-recording-allowed")
                            : strings.text("wizard.permissions.screen-recording-prompted")
                    }
                case .notRunning:
                    return strings.text("wizard.permissions.helper-not-running")
                case .error(let reason):
                    return strings.text("wizard.permissions.request-failed", ["reason": reason])
                }
            }
        case .restartHelper:
            let appBundleURL = layout.contents.deletingLastPathComponent()
            let socketPath = resolveDesktopHelperSocketPath()
            let strings = currentAppStrings()
            runAsyncAction(.startHelper, then: { [weak self] in
                guard let self = self else { return }
                let srGranted: Bool = {
                    if case .reachable(let s)? = self.lastSnapshot?.helper, !s.stopped {
                        return s.screenRecording
                    }
                    return false
                }()
                self.wizardPermissionTracker.noteHelperRestarted(screenRecordingGrantedNow: srGranted)
                self.updateOnboarding()
            }) {
                performRestartDesktopHelper(
                    appBundleURL: appBundleURL, socketPath: socketPath, strings: strings)
            }
        }
    }

    private func handleWizardInstallCommandLink() {
        guard pendingAction == nil, let cmdSnap = wizardCommandLink else { return }
        let strings = currentAppStrings()
        let stepModel = cmdSnap.localizedStepModel(strings: strings)
        guard stepModel.canInstall else { return }
        if stepModel.needsReplaceConfirmation {
            let title = stepModel.confirmationTitle ?? strings.text("wizard.command.replace-confirm.title")
            let body = stepModel.confirmationBody ?? strings.text("wizard.command.replace-confirm.body")
            guard onboarding.runReplaceCommandLinkConfirmation(title: title, body: body, strings: strings) else {
                return
            }
        }

        let decision = cmdSnap.outcome.decision
        let bundleURL = layout.contents.deletingLastPathComponent()
        let home = NSHomeDirectory()
        var updatedSnap: WizardCommandLinkSnapshot? = nil
        runAsyncAction(.commandLinkInstall, then: { [weak self] in self?.wizardCommandLink = updatedSnap }) {
            func reprobe() {
                updatedSnap = probeWizardCommandLinkSnapshot(
                    appBundleURL: bundleURL,
                    wrapperPath: resolvedPackagedWrapper(appContents: bundleURL.appendingPathComponent("Contents")),
                    home: home,
                    strings: strings
                )
            }
            let installResult: CommandLinkInstallResult
            switch decision {
            case .link(_, let dir):
                installResult = installAppCommandLinkAndRecord(dir: dir, appBundleURL: bundleURL, home: home)
            case .replace(let dir, let oldTarget):
                installResult = installAppCommandLinkAndRecord(
                    dir: dir, replaceTarget: oldTarget, appBundleURL: bundleURL, home: home)
            case .noSafeDirectory:
                installResult = installAppFallbackCommandLinkAndRecord(appBundleURL: bundleURL, home: home)
            case .alreadyLinked, .caskManaged, .shadowed:
                // Nothing to install: the step's own text says where the command stands.
                reprobe()
                return ""
            }
            reprobe()
            return formatWizardCommandLinkInstallResult(
                installResult, decision: decision, home: home, strings: strings)
        }
    }

    private func handleWizardOpenItem(_ item: AppWizardOpenItem) {
        guard let snapshot = lastSnapshot else { return }
        let facts = buildWizardFacts(snapshot: snapshot)
        let t = wizardJumpToStep(state: wizardState, step: item.step, facts: facts, at: setupStamp(Date()))
        applyWizardTransition(t)
    }

    private func handleWizardBack() {
        guard let snapshot = lastSnapshot else { return }
        let facts = buildWizardFacts(snapshot: snapshot)
        let t = wizardGoBack(state: wizardState, facts: facts, record: setupRecord, at: setupStamp(Date()))
        applyWizardTransition(t)
    }

    private func handleWizardSkip() {
        guard let snapshot = lastSnapshot else { return }
        let facts = buildWizardFacts(snapshot: snapshot)
        let t = wizardSkipCurrentStep(state: wizardState, facts: facts, record: setupRecord, at: setupStamp(Date()))
        applyWizardTransition(t)
    }

    private func handleWizardFinishLater() {
        let t = wizardFinishLater(state: wizardState, at: setupStamp(Date()))
        applyWizardTransition(t)
    }

    private func handleWizardReviewSetup() {
        let t = wizardReviewSetup(state: wizardState, at: setupStamp(Date()))
        applyWizardTransition(t)
    }

    private func handleWizardNext() {
        guard let snapshot = lastSnapshot else { return }
        if wizardState.currentStep == .consent {
            handleWizardConsentContinue(snapshot: snapshot)
            return
        }
        let facts = buildWizardFacts(snapshot: snapshot)
        let t = wizardGoNext(state: wizardState, facts: facts, record: setupRecord, at: setupStamp(Date()))
        applyWizardTransition(t)
    }

    private func handleWizardConsentContinue(snapshot: StatusSnapshot) {
        guard pendingAction == nil else { return }
        let strings = currentAppStrings()
        let facts = buildWizardFacts(snapshot: snapshot, strings: strings)
        let desiredDesktop = appWizardConsentSwitchState(facts: facts, draft: wizardState.draft)

        // No change to effective `native-desktop`: record consent directly.
        if desiredDesktop == facts.effectiveDesktopAppsEnabled {
            let t = wizardConfirmConsent(
                state: wizardState,
                facts: facts,
                record: setupRecord,
                desktopApps: desiredDesktop,
                outcome: .proceed(),
                at: setupStamp(Date()),
                strings: strings
            )
            applyWizardTransition(t)
            return
        }

        // Turning `native-desktop` on or off: read fresh CapabilityPaneFiles (`config.json`,
        // `daemon-settings.json`, `BROWX_CAPABILITIES`, `BROWX_CONFIG_READONLY`, and live
        // daemon set) so the wizard shares the Capabilities pane's exact two-step rules +
        // RFC 0023 S4 bytes gate + compare-before-write + post-write effective verification.
        pendingAction = .capabilityWrite
        renderCurrentState()
        let layoutCopy = layout
        let daemon = snapshot.daemon
        let socket = snapshot.daemonSocketPath
        let env = ProcessInfo.processInfo.environment
        probeQueue.async { [weak self] in
            let live = probeLiveCapabilities(
                daemon: daemon, nodePath: layoutCopy.node, cliPath: layoutCopy.cli, socketPath: socket)
            let files = readCapabilityPaneFiles(environment: env, live: live)
            DispatchQueue.main.async {
                guard let self = self else { return }
                // Ending the action lets a waiting Quit go on, so no confirmation opens after it.
                let quitting = self.quitWaitsForAction
                self.pendingAction = nil
                if quitting { return }
                self.capabilityFiles = files
                self.wizardCapabilitiesEffective = wizardEffectiveCapabilities(from: files)
                switch files.settings {
                case .absent:
                    self.wizardSettingsData = nil
                    self.wizardSettingsReadError = nil
                case .bytes(let data):
                    self.wizardSettingsData = data
                    self.wizardSettingsReadError = nil
                case .unreadable(let why):
                    self.wizardSettingsData = nil
                    self.wizardSettingsReadError = why
                }
                let freshFacts = self.lastSnapshot.map { self.buildWizardFacts(snapshot: $0, strings: strings) } ?? facts
                if desiredDesktop == freshFacts.effectiveDesktopAppsEnabled {
                    let t = wizardConfirmConsent(
                        state: self.wizardState,
                        facts: freshFacts,
                        record: self.setupRecord,
                        desktopApps: desiredDesktop,
                        outcome: .proceed(),
                        at: setupStamp(Date()),
                        strings: strings
                    )
                    self.applyWizardTransition(t)
                    return
                }
                switch prepareWizardDesktopAppsTwoStep(
                    files: files, enableDesktopApps: desiredDesktop, strings: strings
                ) {
                case .failure(let refusal):
                    let t = wizardConfirmConsent(
                        state: self.wizardState,
                        facts: freshFacts,
                        record: self.setupRecord,
                        desktopApps: desiredDesktop,
                        outcome: .failed(message: refusal.message),
                        at: setupStamp(Date()),
                        strings: strings
                    )
                    self.applyWizardTransition(t)
                case .success(let plan):
                    runWizardDesktopAppsTwoStepGate(
                        plan: plan,
                        confirm: { [weak self] proposal in
                            self?.onboarding.runDesktopAppsConfirmation(proposal, strings: strings) ?? false
                        },
                        authenticator: self.ownerAuthenticator,
                        strings: strings,
                        authenticating: { [weak self] in
                            guard let self = self else { return }
                            self.pendingAction = .capabilityAuthentication
                            self.renderCurrentState()
                        }
                    ) { [weak self] gateOutcome in
                        guard let self = self else { return }
                        if self.pendingAction == .capabilityAuthentication { self.pendingAction = nil }
                        switch gateOutcome {
                        case .cancelled:
                            let currentFacts = self.lastSnapshot.map { self.buildWizardFacts(snapshot: $0, strings: strings) } ?? freshFacts
                            let t = wizardConfirmConsent(
                                state: self.wizardState,
                                facts: currentFacts,
                                record: self.setupRecord,
                                desktopApps: desiredDesktop,
                                outcome: .cancelled(message: strings.text("wizard.consent.cancelled")),
                                at: setupStamp(Date()),
                                strings: strings
                            )
                            self.applyWizardTransition(t)
                        case .refused(let message):
                            let currentFacts = self.lastSnapshot.map { self.buildWizardFacts(snapshot: $0, strings: strings) } ?? freshFacts
                            let t = wizardConfirmConsent(
                                state: self.wizardState,
                                facts: currentFacts,
                                record: self.setupRecord,
                                desktopApps: desiredDesktop,
                                outcome: .failed(message: message),
                                at: setupStamp(Date()),
                                strings: strings
                            )
                            self.applyWizardTransition(t)
                        case .proceed:
                            self.commitWizardDesktopAppsTwoStep(plan)
                        }
                    }
                }
            }
        }
    }

    private func commitWizardDesktopAppsTwoStep(_ plan: WizardDesktopAppsTwoStepPlan) {
        pendingAction = .capabilityWrite
        renderCurrentState()
        let layoutCopy = layout
        let validatedLabel = validatedCurrentAgentLabel()
        let env = ProcessInfo.processInfo.environment
        let strings = currentAppStrings()
        probeQueue.async { [weak self] in
            var didRestart = false
            var latestSnapshot: StatusSnapshot? = nil
            var latestFiles: CapabilityPaneFiles? = nil
            let outcome = executeWizardDesktopAppsTwoStep(
                plan: plan,
                strings: strings,
                restart: {
                    guard let label = validatedLabel, case .running = probeDaemonStatus(label: label) else {
                        return ""
                    }
                    didRestart = true
                    return performDaemonRestart(label: label)
                },
                reread: {
                    let snap = collectStatusSnapshot(layoutCopy)
                    latestSnapshot = snap
                    let live = didRestart
                        ? probeLiveCapabilitiesAfterRestart(
                            daemon: snap.daemon, nodePath: layoutCopy.node, cliPath: layoutCopy.cli,
                            socketPath: snap.daemonSocketPath)
                        : probeLiveCapabilities(
                            daemon: snap.daemon, nodePath: layoutCopy.node, cliPath: layoutCopy.cli,
                            socketPath: snap.daemonSocketPath)
                    let files = readCapabilityPaneFiles(environment: env, live: live)
                    latestFiles = files
                    return files
                }
            )
            let freshSnapshot = latestSnapshot ?? collectStatusSnapshot(layoutCopy)
            let freshFiles = latestFiles ?? readCapabilityPaneFiles(
                environment: env,
                live: probeLiveCapabilities(
                    daemon: freshSnapshot.daemon, nodePath: layoutCopy.node, cliPath: layoutCopy.cli,
                    socketPath: freshSnapshot.daemonSocketPath)
            )
            let freshAnswering: Bool? = {
                if case .running = freshSnapshot.daemon {
                    return probeDaemonSocketAnswering(socketPath: freshSnapshot.daemonSocketPath)
                }
                return false
            }()
            let freshCaps = wizardEffectiveCapabilities(from: freshFiles)
            DispatchQueue.main.async {
                guard let self = self else { return }
                self.lastSnapshot = freshSnapshot
                self.lastDaemonSocketPath = freshSnapshot.daemonSocketPath
                self.capabilityFiles = freshFiles
                self.wizardServiceAnswering = freshAnswering
                self.wizardCapabilitiesEffective = freshCaps
                switch freshFiles.settings {
                case .absent:
                    self.wizardSettingsData = nil
                    self.wizardSettingsReadError = nil
                case .bytes(let data):
                    self.wizardSettingsData = data
                    self.wizardSettingsReadError = nil
                case .unreadable(let why):
                    self.wizardSettingsData = nil
                    self.wizardSettingsReadError = why
                }
                let updatedFacts = self.buildWizardFacts(snapshot: freshSnapshot, strings: strings)
                let t = wizardConfirmConsent(
                    state: self.wizardState,
                    facts: updatedFacts,
                    record: self.setupRecord,
                    desktopApps: plan.enableDesktopApps,
                    outcome: outcome,
                    at: setupStamp(Date()),
                    strings: strings
                )
                self.applyWizardTransition(t, endsAction: true)
            }
        }
    }

    private func handleWizardWillClose() {
        // Closing the window without completing all required steps NEVER sets completedOnce.
        // Save the current app draft position so resume picks up here; if the app is quitting
        // mid-wizard without Finish later, keep `appWizardFinishLaterDefaultsKey` false (Q11).
        if !wizardClosedExplicitly && !isTerminating {
            let update = SetupRecordUpdate(
                by: .app,
                at: setupStamp(Date()),
                draft: .set(wizardState.draft.toSetupDraft(step: wizardState.currentStep))
            )
            writeWizardRecord(update)
        }
        wizardClosedExplicitly = false
        windowDidClose()
    }

    private func presentCompanion() {
        if popoverPanel.isShown { popoverPanel.close() }
        enterDockMode()
        updateCompanion()
        companion.present()
        refreshMcp()
        if companionPane == .capabilities { refreshCapabilities() }
        if companionPane == .approvals || companionPane == .sites || companionPane == .diagnostics || companionPane == .tools {
            refreshApprovalsSites()
        }
        if companionPane == .advanced { refreshAdvanced() }
        triggerRefresh()
        startOpenTimer()
    }

    private func copyToClipboard(_ text: String, copied: String? = nil) {
        let pasteboard = NSPasteboard.general
        pasteboard.clearContents()
        let strings = currentAppStrings()
        lastFeedback = ActionFeedback(
            message: pasteboard.setString(text, forType: .string)
                ? copied ?? strings.text("wizard.action.copied") : strings.text("wizard.action.copy-failed"))
        renderCurrentState()
    }

    /// The list of every release, or one release's pinned page (`releaseNotesURL`).
    private func openReleaseNotes(tag: String?) {
        let address = releaseNotesURL(tag: tag)
        reportOpen(URL(string: address).map { NSWorkspace.shared.open($0) } ?? false, "Couldn't open \(address)")
    }

    /// Say so when macOS could not open what a button points at.
    private func reportOpen(_ opened: Bool, _ failure: String) {
        guard !opened else { return }
        lastFeedback = ActionFeedback(message: failure)
        renderCurrentState()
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
            self.lastFeedback = ActionFeedback(
                message: updateAutoCheckMessage(result, on: on, strings: self.currentAppStrings()))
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
        let read = mcpRead()
        probeQueue.async { [weak self] in
            let store = read(.stopped, "")
            DispatchQueue.main.async {
                store()
                self?.updateCompanion()
                self?.updateOnboarding()
                self?.updatePopover()
            }
        }
    }

    /// The clients' configs. They do not depend on the service.
    private func mcpRead() -> PaneRead {
        { [weak self] _, _ in
            let detections = detectAllMcpClients()
            let jsonDetections = detectAllMcpJsonClients()
            return {
                self?.lastMcp = detections
                self?.lastMcpJson = jsonDetections
            }
        }
    }

    /// The same confirmation flow for a client that keeps its servers in a JSON file.
    private func confirmAndRunMcpJson(_ client: McpJsonClient, _ operation: McpOperation) {
        guard pendingAction == nil else { return }
        let contents = layout.contents
        var wrapper: String?
        if operation != .remove {
            let launcher = mcpLauncher(appContents: contents, home: NSHomeDirectory())
            if let why = mcpLauncherRefusal(launcher) {
                lastFeedback = ActionFeedback(message: why)
                renderCurrentState()
                return
            }
            wrapper = launcher.path
        }
        let text = mcpJsonConfirmationText(client: client, operation: operation, wrapperPath: wrapper)
        guard confirmMcpChange(title: text.title, body: text.body, operation: operation) else { return }
        runAsyncAction(.mcpJsonOperation(client, operation), rereads: [mcpRead()]) {
            performMcpJsonOperation(
                client: client, operation: operation, confirmedWrapper: wrapper, appContents: contents)
        }
    }

    /// Ask first, naming the exact command and file, then run the client's own tool. Cancel is the
    /// default button. Nothing runs without this confirmation.
    private func confirmAndRunMcp(_ client: McpClient, _ operation: McpOperation) {
        guard pendingAction == nil else { return }
        let contents = layout.contents
        let planned: McpPlannedRun
        switch planMcpOperation(client: client, operation: operation, appContents: contents) {
        case .refused(let why):
            lastFeedback = ActionFeedback(message: why)
            renderCurrentState()
            return
        case .ready(let run):
            planned = run
        }
        let text = mcpConfirmationText(
            client: client, operation: operation, binaryPath: planned.tool.path, steps: planned.steps)
        guard confirmMcpChange(title: text.title, body: text.body, operation: operation) else { return }
        runAsyncAction(.mcpOperation(client, operation), rereads: [mcpRead()]) {
            performMcpOperation(
                client: client, operation: operation, confirmed: planned, appContents: contents)
        }
    }

    private func confirmMcpChange(title: String, body: String, operation: McpOperation) -> Bool {
        if popoverPanel.isShown { popoverPanel.close() }
        let confirm = operation == .add ? "Connect" : (operation == .update ? "Update" : "Remove")
        return runChangeConfirmation(
            title: title, body: body, confirmLabel: confirm, cancelLabel: "Cancel",
            warns: operation == .remove, destructive: operation == .remove)
    }

    private func updateCompanion() {
        guard companion.isShown || lastSnapshot != nil else { return }
        guard let snapshot = lastSnapshot else { return }
        let feedback = visibleFeedback(lastFeedback, pendingAction: pendingAction)
        companion.update(
            overview: buildCompanionOverview(
                snapshot, pendingAction: pendingAction, feedback: feedback,
                updateHint: updateAvailableHint(updateModel, strings: currentAppStrings()),
                finishSetupLine: currentFinishSetupLine(snapshot: snapshot)),
            cards: buildPermissionCards(snapshot, pendingAction: pendingAction),
            snippets: buildMcpSnippets(
                wrapperPath: mcpLauncher(appContents: layout.contents, home: NSHomeDirectory()).path,
                commandOnPath: wizardCommandLink?.commandOnPath ?? false),
            mcpCards: buildMcpClientCards(
                detections: lastMcp, wrapperPath: packagedWrapperPath(), pendingAction: pendingAction)
                + buildMcpJsonClientCards(
                    detections: lastMcpJson, wrapperPath: packagedWrapperPath(), pendingAction: pendingAction),
            settings: buildCompanionSettings(
                snapshot, pendingAction: pendingAction,
                macOSVersion: ProcessInfo.processInfo.operatingSystemVersionString,
                updates: updateSectionInput(), strings: currentAppStrings()),
            capabilities: capabilityFiles.map {
                buildCapabilityPane($0, busy: pendingAction != nil, report: lastCapabilityReport)
            },
            desktopLists: currentDesktopListsPaneInput().map { buildDesktopListsPane($0) },
            approvals: settingsPaneInput.map { input in
                var current = input
                current.busy = pendingAction != nil
                current.daemonState = snapshot.daemon
                current.lastNotice = lastApprovalsSitesNotice
                return buildApprovalsPane(current, strings: .mainBundle)
            },
            sites: settingsPaneInput.map { input in
                var current = input
                current.busy = pendingAction != nil
                current.daemonState = snapshot.daemon
                current.lastNotice = lastApprovalsSitesNotice
                return buildSitesPane(current, strings: .mainBundle)
            },
            diagnostics: settingsPaneInput.map { input in
                var current = input
                current.busy = pendingAction != nil
                current.daemonState = snapshot.daemon
                current.lastNotice = lastApprovalsSitesNotice
                return buildDiagnosticsPane(current, strings: .mainBundle)
            },
            tools: settingsPaneInput.map { input in
                var current = input
                current.busy = pendingAction != nil
                current.daemonState = snapshot.daemon
                current.lastNotice = lastApprovalsSitesNotice
                return buildToolsPane(current, strings: .mainBundle)
            },
            advanced: advancedInput.map {
                var pane = buildAdvancedPane($0)
                pane.busy = pendingAction != nil
                return pane
            })
    }

    // MARK: - Approvals and Sites panes (RFC 0023 Slice S7)

    private func refreshApprovalsSites() {
        guard !isReadingSettingsPane else { return }
        isReadingSettingsPane = true
        refreshPane(settingsPaneRead()) { [weak self] in self?.isReadingSettingsPane = false }
    }

    private func settingsPaneRead() -> PaneRead {
        let environment = ProcessInfo.processInfo.environment
        return { [weak self] daemon, _ in
            let input = readSettingsPaneInput(environment: environment, daemonState: daemon)
            return {
                self?.settingsPaneInput = input
                self?.settingsPaneDaemon = daemon
            }
        }
    }

    /// Read a pane off the main thread for the service as last seen, then show it.
    private func refreshPane(_ read: @escaping PaneRead, done: @escaping () -> Void) {
        let daemon = lastSnapshot?.daemon ?? .unknown("not checked yet")
        let socket = lastSnapshot?.daemonSocketPath ?? resolveDaemonSocketDisplayPath()
        probeQueue.async { [weak self] in
            let store = read(daemon, socket)
            DispatchQueue.main.async {
                done()
                store()
                self?.updateCompanion()
            }
        }
    }

    /// A Reload button: the controls wait and the result line says when the read is done.
    private func reloadPane(_ read: @escaping PaneRead) {
        runAsyncAction(.reload, rereads: [read]) { "Settings reloaded" }
    }

    private func handleApprovalsSitesAction(_ action: ApprovalsSitesAction) {
        let strings = AppStrings.mainBundle
        switch action {
        case .reloadApprovals, .reloadSites:
            lastApprovalsSitesNotice = nil
            reloadPane(settingsPaneRead())
        case .toggleConfirmHook(let hook, let on):
            confirmAndRunSettingsPaneMutation(.toggleConfirmHook(hook: hook, enabled: on))
        case .resetSetting(let id):
            confirmAndRunSettingsPaneMutation(.resetSetting(id: id))
        case .promptAddOrigin(let settingId):
            guard pendingAction == nil else { return }
            let isAllowed = settingId == "sites.allowedOrigins"
            let title = isAllowed
                ? strings.text("sites.allowed.add-title")
                : strings.text("sites.blocked.add-title")
            let body = isAllowed
                ? strings.text("sites.allowed.add-body")
                : strings.text("sites.blocked.add-body")
            promptAndRunPaneWrite(
                title: title,
                body: body,
                placeholder: strings.text("sites.allowed.placeholder"),
                confirmLabel: strings.text("sites.button.add")
            ) { prepareSettingsPaneWrite(.addOrigin(settingId: settingId, origin: $0), input: $1, strings: strings) }
        case .removeOrigin(let settingId, let origin):
            confirmAndRunSettingsPaneMutation(.removeOrigin(settingId: settingId, origin: origin))
        case .promptAddExtraScheme:
            guard pendingAction == nil else { return }
            promptAndRunPaneWrite(
                title: strings.text("sites.schemes.add-title"),
                body: strings.text("sites.schemes.add-body"),
                placeholder: strings.text("sites.schemes.placeholder"),
                confirmLabel: strings.text("sites.button.add")
            ) { prepareSettingsPaneWrite(.addExtraScheme(scheme: $0), input: $1, strings: strings) }
        case .removeExtraScheme(let scheme):
            confirmAndRunSettingsPaneMutation(.removeExtraScheme(scheme: scheme))
        }
    }

    private func confirmAndRunSettingsPaneMutation(_ mutation: SettingsPaneMutation) {
        guard pendingAction == nil, let input = currentSettingsPaneInput() else { return }
        let prepared = prepareSettingsPaneWrite(mutation, input: input, strings: .mainBundle)
        confirmAndRunPreparedSettingsWrite(prepared, daemonState: input.daemonState)
    }

    /// What the panes last read, with the service's state now. Nil, and said so, before the first read.
    private func currentSettingsPaneInput() -> SettingsPaneInput? {
        guard var input = settingsPaneInput else {
            lastFeedback = ActionFeedback(message: AppStrings.mainBundle.text("settings-write.reading"))
            renderCurrentState()
            return nil
        }
        input.busy = pendingAction != nil
        if let daemon = lastSnapshot?.daemon { input.daemonState = daemon }
        return input
    }

    /// Ask for one value and write it. A value that is not valid comes back in the field with the
    /// reason, so nothing has to be typed again.
    private func promptAndRunPaneWrite(
        title: String, body: String, placeholder: String, initialValue: String = "", confirmLabel: String,
        prepare: (String, SettingsPaneInput) -> Result<PreparedSettingsPaneWrite, SettingsPaneWriteRefusal>
    ) {
        var value = initialValue
        var text = body
        while let raw = promptForTextEntry(
            title: title, body: text, placeholder: placeholder, initialValue: value, confirmLabel: confirmLabel,
            cancelLabel: AppStrings.mainBundle.text("settings-write.sheet.cancel"))
        {
            guard pendingAction == nil, let input = currentSettingsPaneInput() else { return }
            let prepared = prepare(raw, input)
            if case .failure(.validationFailed(_, let message)) = prepared {
                value = raw
                text = "\(message)\n\n\(body)"
                continue
            }
            confirmAndRunPreparedSettingsWrite(prepared, daemonState: input.daemonState)
            return
        }
    }

    // MARK: - Diagnostics and Tools panes (RFC 0023 S9 Tools, S11 Diagnostics)

    private func handleDiagnosticsToolsAction(_ action: DiagnosticsToolsAction) {
        let strings = AppStrings.mainBundle
        switch action {
        case .reloadDiagnostics, .reloadTools:
            lastApprovalsSitesNotice = nil
            reloadPane(settingsPaneRead())
        case .promptSetRetentionDays:
            guard pendingAction == nil else { return }
            let currentDays = settingsPaneInput.map {
                buildDiagnosticsPane($0, strings: strings).retention.currentDays
            } ?? 30
            promptAndRunPaneWrite(
                title: strings.text("diagnostics.retention.prompt-title"),
                body: strings.text("diagnostics.retention.prompt-body"),
                placeholder: strings.text("diagnostics.retention.placeholder"),
                initialValue: String(currentDays),
                confirmLabel: strings.text("settings-write.sheet.confirm")
            ) { prepareDiagnosticsToolsWrite(.setRetentionDays(rawText: $0), input: $1, strings: strings) }
        case .revealDaemonLog:
            switch resolveSafeDaemonLogRevealTarget() {
            case .file(let path):
                NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: path)])
            case .directory(let dirPath):
                NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: dirPath)])
            case .missing:
                lastFeedback = nil
                lastApprovalsSitesNotice = strings.text("diagnostics.log.missing")
                renderCurrentState()
            }
        case .copyDaemonLogPath:
            copyToClipboard(daemonLogPath(), copied: strings.text("diagnostics.log.copied"))
        case .selectToolProfile(let value):
            confirmAndRunDiagnosticsToolsMutation(.setToolProfile(value))
        case .selectToolList(let value):
            confirmAndRunDiagnosticsToolsMutation(.setToolList(value))
        case .toggleExtractStrict(let on):
            confirmAndRunDiagnosticsToolsMutation(.setExtractStrict(on))
        case .promptAddPlugin:
            guard pendingAction == nil else { return }
            promptAndRunPaneWrite(
                title: strings.text("tools.plugins.add-title"),
                body: strings.text("tools.plugins.add-body"),
                placeholder: strings.text("tools.plugins.placeholder"),
                confirmLabel: strings.text("tools.button.add")
            ) { prepareDiagnosticsToolsWrite(.addPlugin($0), input: $1, strings: strings) }
        case .removePlugin(let name):
            confirmAndRunDiagnosticsToolsMutation(.removePlugin(name))
        case .resetSetting(let id):
            confirmAndRunDiagnosticsToolsMutation(.resetSetting(id: id))
        }
    }

    private func confirmAndRunDiagnosticsToolsMutation(_ mutation: DiagnosticsToolsMutation) {
        guard pendingAction == nil, let input = currentSettingsPaneInput() else { return }
        let prepared = prepareDiagnosticsToolsWrite(mutation, input: input, strings: .mainBundle)
        confirmAndRunPreparedSettingsWrite(prepared, daemonState: input.daemonState)
    }

    private func confirmAndRunPreparedSettingsWrite(
        _ result: Result<PreparedSettingsPaneWrite, SettingsPaneWriteRefusal>,
        daemonState: DaemonState
    ) {
        let strings = AppStrings.mainBundle
        switch result {
        case .failure(let refusal):
            let message = refusal.localizedMessage(strings: strings)
            lastFeedback = nil
            lastApprovalsSitesNotice = message
            renderCurrentState()
        case .success(let prepared):
            lastApprovalsSitesNotice = nil
            let validatedLabel = validatedCurrentAgentLabel()
            if case .running = daemonState, validatedLabel == nil {
                refuseInvalidBundleID()
                return
            }
            runSettingsPaneWriteGate(
                prepared,
                confirm: { runChangeConfirmation($0.confirmation, warns: $0.warns) },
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
                    self.lastFeedback = nil
                    self.lastApprovalsSitesNotice = line
                    self.renderCurrentState()
                case .proceed(let authProof):
                    self.runSettingsPaneWrite(
                        prepared,
                        authProof: authProof,
                        daemonState: daemonState,
                        label: validatedLabel)
                }
            }
        }
    }

    private func runSettingsPaneWrite(
        _ prepared: PreparedSettingsPaneWrite,
        authProof: OwnerAuthProof?,
        daemonState: DaemonState,
        label: String?
    ) {
        let environment = ProcessInfo.processInfo.environment
        let strings = AppStrings.mainBundle
        var notice: String? = nil
        let rereads = [settingsPaneRead()] + (advancedInput == nil ? [] : [advancedRead()])
        runAsyncAction(
            .capabilityWrite, rereads: rereads, then: { [weak self] in self?.lastApprovalsSitesNotice = notice }
        ) {
            let outcome = performSettingsPaneWrite(
                prepared,
                authProof: authProof,
                environment: environment,
                daemonState: daemonState,
                strings: strings,
                restartDaemon: {
                    label.map { performDaemonRestart(label: $0) }
                        ?? strings.text("settings-write.restart-refused")
                })
            switch outcome {
            case .refused(let message):
                // The pane shows a refusal in full. Repeating it in the result line would say it twice.
                notice = message
                return ""
            case .saved(_, let message):
                return message
            }
        }
    }

    // MARK: - Advanced pane (read-only)

    /// Re-read `daemon-effective.json`, current `daemon-settings.json`, and store config off the main thread.
    private func refreshAdvanced() {
        guard !isReadingAdvanced else { return }
        isReadingAdvanced = true
        refreshPane(advancedRead()) { [weak self] in self?.isReadingAdvanced = false }
    }

    private func advancedRead() -> PaneRead {
        let node = layout.node
        let cli = layout.cli
        let environment = ProcessInfo.processInfo.environment
        return { [weak self] daemon, socket in
            let input = readAdvancedPaneInput(
                daemon: daemon, nodePath: node, cliPath: cli, socketPath: socket,
                environment: environment)
            return {
                self?.advancedInput = input
                self?.advancedDaemon = daemon
            }
        }
    }

    // MARK: - Capabilities pane

    /// Re-read both settings files and ask the daemon for its live set, off the main thread.
    private func refreshCapabilities() {
        guard !isReadingCapabilities else { return }
        isReadingCapabilities = true
        refreshPane(capabilitiesRead()) { [weak self] in self?.isReadingCapabilities = false }
    }

    private func currentDesktopListsPaneInput() -> DesktopListsPaneInput? {
        guard let input = desktopListsInput else { return nil }
        var current = input
        current.allowSearch = allowSearchQuery
        current.banSearch = banSearchQuery
        current.busy = pendingAction != nil
        current.liveChannelConnected = (approvalsState == .ready)
        current.liveOutOfSync = operatorHost?.desktopListsOutOfSync ?? false
        current.lastNotice = lastDesktopListsNotice
        current.helper = lastSnapshot?.helper ?? .notRunning
        current.axTreeSwitchEnabled = UserDefaults.standard.bool(
            forKey: webAccessibilityTreeSwitchPreferenceKey)
        return current
    }

    /// `afterRestart` asks again while a daemon that just restarted does not answer yet.
    private func capabilitiesRead(afterRestart: Bool = false) -> PaneRead {
        let node = layout.node
        let cli = layout.cli
        let facts = desktopAppFacts
        let liveConnected = (approvalsState == .ready)
        let liveOutOfSync = operatorHost?.desktopListsOutOfSync ?? false
        let allowSearch = allowSearchQuery
        let banSearch = banSearchQuery
        let lastNotice = lastDesktopListsNotice
        let helper = lastSnapshot?.helper ?? .notRunning
        let axTreeSwitch = UserDefaults.standard.bool(
            forKey: webAccessibilityTreeSwitchPreferenceKey)
        return { [weak self] daemon, socket in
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
                lastNotice: lastNotice,
                helper: helper,
                axTreeSwitchEnabled: axTreeSwitch)
            return {
                self?.capabilityFiles = files
                self?.desktopListsInput = listsInput
                self?.capabilityDaemon = daemon
            }
        }
    }

    private func handleCapabilityAction(_ action: CapabilityPaneAction) {
        switch action {
        case .reload:
            lastCapabilityReport = nil
            lastDesktopListsNotice = nil
            reloadPane(capabilitiesRead())
        case .toggle(let name, let on):
            confirmAndRunCapabilityChange(.toggle(name, on: on))
        case .removeSavedList:
            confirmAndRunCapabilityChange(.removeSavedList)
        case .makeDefaultDesktopApp(let id):
            // Not known to be stopped counts as running, as for a capability change.
            let restarts = lastSnapshot?.daemon != .stopped
            confirmAndRunDesktopListsMutation(
                .makeDefault(
                    bundleId: id, facts: desktopListsInput?.appFacts[id.lowercased()], restartsService: restarts))
        case .addAlwaysAllowApp:
            pickAndRunDesktopListsAdd(isAllow: true)
        case .removeAlwaysAllowApp(let id):
            let facts = desktopListsInput?.appFacts[id.lowercased()]
            let restarts = lastSnapshot?.daemon != .stopped
            confirmAndRunDesktopListsMutation(
                .removeAllow(bundleId: id, facts: facts, restartsService: restarts))
        case .revokeAllAlwaysAllowApps:
            let restarts = lastSnapshot?.daemon != .stopped
            confirmAndRunDesktopListsMutation(.revokeAllAllows(restartsService: restarts))
        case .addPermabanApp:
            pickAndRunDesktopListsAdd(isAllow: false)
        case .removePermabanApp(let id):
            let facts = desktopListsInput?.appFacts[id.lowercased()]
            confirmAndRunDesktopListsMutation(.removeBan(bundleId: id, facts: facts))
        case .reviewSealState:
            lastDesktopListsNotice = nil
            reloadPane(capabilitiesRead())
        case .setAxTreeApp(let id, let on):
            let restarts = lastSnapshot?.daemon != .stopped
            confirmAndRunDesktopListsMutation(
                .setAxTree(
                    bundleId: id,
                    on: on,
                    facts: desktopListsInput?.appFacts[id.lowercased()],
                    restartsService: restarts))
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
        // Reading every app's signature takes a while. The controls wait, so a second click
        // cannot queue a second picker.
        pendingAction = .listApps
        lastFeedback = nil
        renderCurrentState()
        probeQueue.async { [weak self] in
            let installed = discoverInstalledMacosApps()
            let filtered = isAllow
                ? filterInstalledAppsForAllowPicker(
                    candidates: installed, existingFileAllows: existingAllows,
                    unboundFileAllows: unboundAllows, allowHighReach: input.allowHighReach)
                : filterInstalledAppsForBanPicker(
                    candidates: installed, existingFileBans: existingBans)
            DispatchQueue.main.async {
                guard let self = self else { return }
                self.pendingAction = nil
                self.renderCurrentState()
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
        guard let input = currentDesktopListsPaneInput() else {
            lastFeedback = ActionFeedback(message: strings.text("settings.desktopApps.reading"))
            renderCurrentState()
            return
        }
        switch prepareDesktopListsChange(mutation, input: input, strings: strings) {
        case .failure(let refusal):
            lastFeedback = ActionFeedback(message: desktopListsRefusalMessage(refusal, strings: strings))
            renderCurrentState()
        case .success(let prepared):
            runDesktopListsChangeGate(
                prepared,
                confirm: {
                    runChangeConfirmation(
                        $0.confirmation,
                        warns: $0.warns,
                        learnMoreTitle: $0.learnMoreTitle,
                        learnMoreURL: $0.learnMoreURL)
                },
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
                    let label = self.validatedCurrentAgentLabel()
                    if prepared.restartsService && label == nil {
                        self.refuseInvalidBundleID()
                        return
                    }
                    self.runDesktopListsWrite(prepared, authProof: authProof, label: label)
                }
            }
        }
    }

    private func runDesktopListsWrite(
        _ prepared: PreparedDesktopListsChange, authProof: OwnerAuthProof?, label: String?
    ) {
        let host = operatorHost
        let facts = desktopAppFacts
        let strings = AppStrings.mainBundle
        var savedNotice: String? = nil
        runAsyncAction(
            .capabilityWrite, rereads: [capabilitiesRead(afterRestart: prepared.restartsService)],
            then: { [weak self] in self?.lastDesktopListsNotice = savedNotice }
        ) {
            let outcome = performDesktopListsWrite(
                prepared, authProof: authProof, facts: facts, strings: strings
            ) { lists in
                host?.sendDesktopLists(lists) ?? false
            }
            switch outcome {
            case .refused(let message):
                return message
            case .saved(let liveSynced):
                // The restarted service reads the lists and the default app from the file.
                if prepared.restartsService, let label = label {
                    return strings.text("settings-write.saved-restarted", ["restart": performDaemonRestart(label: label)])
                }
                // The pane keeps this line, so the result line says only that it was saved.
                if !liveSynced { savedNotice = strings.text("settings.desktopApps.liveLater") }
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
                prepared, confirm: { runChangeConfirmation($0.confirmation, warns: $0.warns) }, authenticator: ownerAuthenticator,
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
        runAsyncAction(
            .capabilityWrite, rereads: [capabilitiesRead(afterRestart: prepared.restartsDaemon)],
            then: { [weak self] in self?.lastCapabilityReport = box.report }
        ) {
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
        let strings = currentAppStrings()
        let model: PopoverModel
        if let snapshot = lastSnapshot {
            model = buildPopoverModel(
                snapshot, pendingAction: pendingAction,
                feedback: visibleFeedback(lastFeedback, pendingAction: pendingAction),
                updateHint: updateAvailableHint(updateModel, strings: strings),
                finishSetupLine: currentFinishSetupLine(snapshot: snapshot),
                strings: strings)
        } else {
            model = loadingPopoverModel(strings: strings)
        }
        popoverPanel.update(model)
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
        case .showOnboarding: presentOnboarding(mode: .review)
        case .resumeOnboarding: presentOnboarding(mode: .resume)
        case .mcpOperation(let client, let operation): confirmAndRunMcp(client, operation)
        case .mcpJsonOperation(let client, let operation): confirmAndRunMcpJson(client, operation)
        case .capabilitySetting(let action): handleCapabilityAction(action)
        case .approvalsSitesSetting(let action): handleApprovalsSitesAction(action)
        case .diagnosticsToolsSetting(let action): handleDiagnosticsToolsAction(action)
        case .reloadAdvanced: reloadPane(advancedRead())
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
        let fs = setupRecordFS
        let probeWizard = onboarding.isShown || setupRecord?.completedOnce == nil
        probeQueue.async { [weak self] in
            let snapshot = collectStatusSnapshot(layoutCopy)
            var answering: Bool? = nil
            var caps: [String]? = nil
            var settingsRead: Result<Data?, SettingsEditRefusal>? = nil
            var freshRecord: SetupRecord? = nil
            if probeWizard {
                if case .running = snapshot.daemon {
                    answering = probeDaemonSocketAnswering(socketPath: snapshot.daemonSocketPath)
                } else {
                    answering = false
                }
                caps = readWizardEffectiveCapabilities(daemon: snapshot.daemon)
                settingsRead = readWizardSettingsBytes()
                freshRecord = readSetupRecord(at: currentSetupRecordPath(), fs: fs).record
            }
            DispatchQueue.main.async {
                guard let self = self else { return }
                self.isRefreshing = false
                // The service started or stopped on its own since the last result, so a line such
                // as "Service stopped" is out of date.
                if self.pendingAction == nil, let before = self.lastSnapshot,
                    (before.daemon == .stopped) != (snapshot.daemon == .stopped)
                {
                    self.lastFeedback = nil
                }
                self.lastSnapshot = snapshot
                self.lastDaemonSocketPath = snapshot.daemonSocketPath
                if probeWizard {
                    self.wizardServiceAnswering = answering
                    if let caps = caps { self.wizardCapabilitiesEffective = caps }
                    if let settingsRead = settingsRead {
                        switch settingsRead {
                        case .success(let data):
                            self.wizardSettingsData = data
                            self.wizardSettingsReadError = nil
                        case .failure(let err):
                            self.wizardSettingsData = nil
                            self.wizardSettingsReadError = err.message
                        }
                    }
                    if let freshRecord = freshRecord { self.setupRecord = freshRecord }
                }
                self.renderCurrentState()
                // The daemon started, stopped or restarted under an open Capabilities or Advanced pane: ask again.
                if self.companion.isShown, self.companionPane == .capabilities, self.capabilityDaemon != snapshot.daemon {
                    self.refreshCapabilities()
                }
                if self.companion.isShown,
                    self.companionPane == .approvals || self.companionPane == .sites
                        || self.companionPane == .diagnostics || self.companionPane == .tools,
                    self.settingsPaneDaemon != snapshot.daemon
                {
                    self.refreshApprovalsSites()
                }
                if self.companion.isShown, self.companionPane == .advanced, self.advancedDaemon != snapshot.daemon {
                    self.refreshAdvanced()
                }
            }
        }
    }

    /// Run `work` off the main thread. `rereads` reads the panes the change shows in before the
    /// action ends, so no control comes back with its old value. `then` runs before the result shows.
    private func runAsyncAction(
        _ action: PendingAction, rereads: [PaneRead] = [], then: (() -> Void)? = nil, work: @escaping () -> String
    ) {
        runAsyncFeedbackAction(action, rereads: rereads, then: then) { ActionFeedback(message: work()) }
    }

    /// The same, for work whose line carries a button (Start's Open Login Items).
    private func runAsyncFeedbackAction(
        _ action: PendingAction, rereads: [PaneRead] = [], then: (() -> Void)? = nil,
        work: @escaping () -> ActionFeedback
    ) {
        guard pendingAction == nil else { return }
        pendingAction = action
        lastFeedback = nil
        renderCurrentState()
        let layoutCopy = layout
        probeQueue.async { [weak self] in
            let feedback = work()
            let snapshot = collectStatusSnapshot(layoutCopy)
            let answering: Bool? = {
                if case .running = snapshot.daemon {
                    return probeDaemonSocketAnswering(socketPath: snapshot.daemonSocketPath)
                }
                return false
            }()
            let caps = readWizardEffectiveCapabilities(daemon: snapshot.daemon)
            let stores = rereads.map { $0(snapshot.daemon, snapshot.daemonSocketPath) }
            DispatchQueue.main.async {
                guard let self = self else { return }
                self.pendingAction = nil
                self.lastFeedback = feedback
                self.lastSnapshot = snapshot
                self.lastDaemonSocketPath = snapshot.daemonSocketPath
                self.wizardServiceAnswering = answering
                self.wizardCapabilitiesEffective = caps
                stores.forEach { $0() }
                then?()
                self.renderCurrentState()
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
            feedback: visibleFeedback(lastFeedback, pendingAction: pendingAction),
            updatePhase: updateDisplayPhase(updateSectionInput()),
            approvals: approvalsState
        )
        // Rebuilding an unchanged menu while it is open would drop the highlighted row.
        guard rows != shownMenuRows else { return }
        shownMenuRows = rows
        renderRows(rows)
    }

    private func renderLoadingMenu() {
        shownMenuRows = nil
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
            case .copyText, .openReleaseNotes, .showOnboarding, .resumeOnboarding, .mcpOperation, .mcpJsonOperation,
                .capabilitySetting, .approvalsSitesSetting, .diagnosticsToolsSetting, .openDesktopAppsSettings, .showUpdates, .setUpdateAutoCheck, .reloadAdvanced:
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
            item.state = row.isChecked ? .on : .off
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
        reportOpen(
            openSystemSettingsPaneOnMain(accessibilitySettingsURLString),
            "Couldn't open System Settings. Open Privacy & Security, then Accessibility.")
    }

    @objc private func openScreenRecordingSettings(_ sender: Any?) {
        reportOpen(
            openSystemSettingsPaneOnMain(screenRecordingSettingsURLString),
            "Couldn't open System Settings. Open Privacy & Security, then Screen Recording.")
    }

    @objc private func copySocketPath(_ sender: Any?) {
        copyToClipboard(lastDaemonSocketPath, copied: "Copied socket path")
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
/// validated agent label as Restart service. Without a valid label nothing restarts.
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
