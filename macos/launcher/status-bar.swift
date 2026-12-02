// AppKit-only accessory menu bar UI for Browxai.app (S1 read-only + S2 actions).
//
// Runs only when browxai-launcher is started with no CLI arguments (or only
// `-psn_*`) and non-TTY stdin. No SwiftUI, no WebKit, no deprecated
// NSUserNotification, no timers while the menu is closed. Refreshes on
// menuWillOpen and every 3 seconds while open; all probes and actions run off
// the main thread on a dedicated serial queue so the menu never blocks.

import AppKit
import Foundation

private let openMenuRefreshIntervalSec: TimeInterval = 3.0

final class StatusBarController: NSObject, NSApplicationDelegate, NSMenuDelegate {
    private let layout: Layout
    private let probeQueue = DispatchQueue(
        label: "com.kalebtec.browxai.status-probe",
        qos: .userInitiated
    )

    private var statusItem: NSStatusItem?
    private let menu = NSMenu()
    private var refreshTimer: Timer?
    private var isMenuOpen = false
    private var isRefreshing = false
    private var pendingAction: PendingAction? = nil
    private var lastFeedback: ActionFeedback? = nil
    private var lastSnapshot: StatusSnapshot? = nil
    private var lastDaemonSocketPath: String

    init(layout: Layout) {
        self.layout = layout
        self.lastDaemonSocketPath = resolveDaemonSocketDisplayPath()
        super.init()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        if let button = item.button {
            if let symbol = NSImage(
                systemSymbolName: "network",
                accessibilityDescription: "Browxai"
            ) {
                symbol.isTemplate = true
                button.image = symbol
            } else {
                button.title = "Browxai"
            }
            button.toolTip = "Browxai"
        }

        menu.autoenablesItems = false
        menu.delegate = self
        renderLoadingMenu()
        item.menu = menu
        statusItem = item
    }

    func applicationWillTerminate(_ notification: Notification) {
        stopOpenTimer()
    }

    // MARK: - NSMenuDelegate

    func menuWillOpen(_ menu: NSMenu) {
        isMenuOpen = true
        triggerRefresh()
        startOpenTimer()
    }

    func menuDidClose(_ menu: NSMenu) {
        isMenuOpen = false
        stopOpenTimer()
    }

    // MARK: - Refresh lifecycle

    private func startOpenTimer() {
        stopOpenTimer()
        let timer = Timer(
            timeInterval: openMenuRefreshIntervalSec,
            repeats: true
        ) { [weak self] _ in
            guard let self = self, self.isMenuOpen else { return }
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
            }
        }
    }

    private func runAsyncAction(_ action: PendingAction, work: @escaping () -> String) {
        guard pendingAction == nil else { return }
        pendingAction = action
        lastFeedback = nil
        renderCurrentState()
        let layoutCopy = layout
        probeQueue.async { [weak self] in
            let message = work()
            let snapshot = collectStatusSnapshot(layoutCopy)
            DispatchQueue.main.async {
                guard let self = self else { return }
                self.pendingAction = nil
                self.lastFeedback = ActionFeedback(message: message)
                self.lastSnapshot = snapshot
                self.lastDaemonSocketPath = snapshot.daemonSocketPath
                self.renderCurrentState()
            }
        }
    }

    // MARK: - Menu rendering

    private func renderCurrentState() {
        guard let snapshot = lastSnapshot else {
            renderLoadingMenu()
            return
        }
        let rows = buildStatusMenuRows(
            snapshot,
            pendingAction: pendingAction,
            feedback: lastFeedback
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
        runAsyncAction(.daemonStart) { performDaemonStart(label: label) }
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

    @objc private func startDesktopHelper(_ sender: Any?) {
        let appBundleURL = layout.contents.deletingLastPathComponent()
        let socketPath = resolveDesktopHelperSocketPath()
        runAsyncAction(.startHelper) {
            performStartDesktopHelper(appBundleURL: appBundleURL, socketPath: socketPath)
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

func runStatusBarApp(_ layout: Layout) -> Never {
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    let controller = StatusBarController(layout: layout)
    app.delegate = controller
    app.run()
    exit(0)
}
