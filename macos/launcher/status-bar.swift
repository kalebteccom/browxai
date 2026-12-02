// AppKit-only accessory menu bar UI for Browxai.app (S1: read-only status rows).
//
// Runs only when browxai-launcher is started with no CLI arguments and non-TTY
// stdin. No SwiftUI, no WebKit, no background timers while the menu is closed.
// Refreshes on menuWillOpen and every 3 seconds while open; probes run on a
// dedicated serial background queue so the menu never blocks.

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
        guard !isRefreshing else { return }
        isRefreshing = true
        let layoutCopy = layout
        probeQueue.async { [weak self] in
            let snapshot = collectStatusSnapshot(layoutCopy)
            DispatchQueue.main.async {
                guard let self = self else { return }
                self.isRefreshing = false
                self.lastDaemonSocketPath = snapshot.daemonSocketPath
                self.renderRows(buildStatusMenuRows(snapshot))
            }
        }
    }

    // MARK: - Menu rendering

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

    @objc private func copySocketPath(_ sender: Any?) {
        let pasteboard = NSPasteboard.general
        pasteboard.clearContents()
        pasteboard.setString(lastDaemonSocketPath, forType: .string)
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
