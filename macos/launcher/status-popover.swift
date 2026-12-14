// AppKit view for the Browxai.app status popover (macOS 12 compatible, no SwiftUI).
//
// Renders a PopoverModel: header with the mark, headline and the background service
// switch, one row per component, an optional feedback line, and a footer. The view
// holds no state of its own; every refresh rebuilds the stack from the model.

import AppKit
import Foundation

/// Anything a row can hand to its controller when clicked or flipped.
protocol RowActionCarrying: AnyObject {
    var rowAction: MenuRow.Action { get }
}

final class ActionButton: NSButton, RowActionCarrying {
    var rowAction: MenuRow.Action = .none
}

final class ActionSwitch: NSSwitch, RowActionCarrying {
    var rowAction: MenuRow.Action = .none
}

func makeLabel(
    _ text: String, font: NSFont, color: NSColor, lines: Int = 1
) -> NSTextField {
    let field = NSTextField(wrappingLabelWithString: text)
    field.font = font
    field.textColor = color
    field.maximumNumberOfLines = lines
    field.lineBreakMode = lines > 1 ? .byWordWrapping : .byTruncatingTail
    field.isSelectable = false
    field.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
    return field
}

func popoverStateColor(_ state: PopoverRowState) -> NSColor {
    switch state {
    case .ok: return .systemGreen
    case .warning: return .systemOrange
    case .off: return .systemGray
    case .unknown: return NSColor.systemGray.withAlphaComponent(0.45)
    }
}

func popoverHealthTint(_ health: OverallHealth) -> NSColor {
    switch health {
    case .healthy: return .labelColor
    case .attention: return .systemOrange
    case .stopped: return .secondaryLabelColor
    }
}

func makeComponentRow(_ row: PopoverRow, width: CGFloat, target: AnyObject, action: Selector) -> NSView {
    let dot = NSView()
    dot.wantsLayer = true
    dot.layer?.cornerRadius = 4
    dot.layer?.backgroundColor = popoverStateColor(row.state).cgColor
    dot.translatesAutoresizingMaskIntoConstraints = false
    dot.widthAnchor.constraint(equalToConstant: 8).isActive = true
    dot.heightAnchor.constraint(equalToConstant: 8).isActive = true

    let title = makeLabel(row.title, font: .systemFont(ofSize: 13), color: .labelColor)
    let detail = makeLabel(
        row.detail, font: .systemFont(ofSize: 11), color: .secondaryLabelColor, lines: 2)
    let texts = NSStackView(views: [title, detail])
    texts.orientation = .vertical
    texts.alignment = .leading
    texts.spacing = 1

    let spacer = NSView()
    spacer.setContentHuggingPriority(NSLayoutConstraint.Priority(1), for: .horizontal)
    spacer.setContentCompressionResistancePriority(NSLayoutConstraint.Priority(1), for: .horizontal)
    var views: [NSView] = [dot, texts, spacer]
    if case .toggle(let isOn) = row.control {
        let toggle = ActionSwitch()
        toggle.rowAction = row.action
        toggle.state = isOn ? .on : .off
        toggle.isEnabled = row.actionEnabled
        toggle.target = target
        toggle.action = action
        toggle.setContentHuggingPriority(.required, for: .horizontal)
        views.append(toggle)
    } else if let actionTitle = row.actionTitle {
        let button = ActionButton(
            title: actionTitle, target: target, action: action)
        button.rowAction = row.action
        button.bezelStyle = .rounded
        button.controlSize = .small
        button.isEnabled = row.actionEnabled
        button.setContentHuggingPriority(.required, for: .horizontal)
        views.append(button)
    }
    let stack = NSStackView(views: views)
    stack.orientation = .horizontal
    stack.alignment = .centerY
    stack.spacing = 10
    stack.translatesAutoresizingMaskIntoConstraints = false
    stack.widthAnchor.constraint(equalToConstant: width).isActive = true
    return stack
}


final class StatusPopoverViewController: NSViewController {
    var onAction: ((MenuRow.Action) -> Void)?

    private let root = NSStackView()
    private var currentModel: PopoverModel?

    override func loadView() {
        let container = NSView(frame: NSRect(x: 0, y: 0, width: statusPopoverWidth, height: 200))
        root.orientation = .vertical
        root.alignment = .leading
        root.spacing = 10
        root.edgeInsets = NSEdgeInsets(
            top: 14, left: statusPopoverHorizontalInset, bottom: 12, right: statusPopoverHorizontalInset)
        root.translatesAutoresizingMaskIntoConstraints = false
        container.addSubview(root)
        NSLayoutConstraint.activate([
            root.topAnchor.constraint(equalTo: container.topAnchor),
            root.bottomAnchor.constraint(equalTo: container.bottomAnchor),
            root.leadingAnchor.constraint(equalTo: container.leadingAnchor),
            root.trailingAnchor.constraint(equalTo: container.trailingAnchor),
            container.widthAnchor.constraint(equalToConstant: statusPopoverWidth),
        ])
        view = container
    }

    func update(_ model: PopoverModel) {
        currentModel = model
        _ = view  // force loadView
        for v in root.arrangedSubviews {
            root.removeArrangedSubview(v)
            v.removeFromSuperview()
        }
        let inner = statusPopoverWidth - statusPopoverHorizontalInset * 2

        if let finishSetup = model.finishSetupLine, !finishSetup.isEmpty {
            let setupRow = PopoverRow(
                title: finishSetup,
                detail: "Pick up where you left off",
                state: .off,
                actionTitle: "Continue",
                action: .resumeOnboarding,
                actionEnabled: true
            )
            root.addArrangedSubview(makeRow(setupRow, width: inner))
            root.addArrangedSubview(makeSeparator(width: inner))
        }
        root.addArrangedSubview(makeHeader(model, width: inner))
        root.addArrangedSubview(makeSeparator(width: inner))
        for row in model.rows {
            root.addArrangedSubview(makeRow(row, width: inner))
        }
        if let feedback = model.feedback {
            root.addArrangedSubview(makeSeparator(width: inner))
            let label = makeLabel(
                feedback, font: .systemFont(ofSize: 11), color: .secondaryLabelColor, lines: 3)
            label.preferredMaxLayoutWidth = inner
            root.addArrangedSubview(label)
            if let title = model.feedbackActionTitle {
                let button = ActionButton(title: title, target: self, action: #selector(rowButtonClicked(_:)))
                button.rowAction = model.feedbackAction
                button.bezelStyle = .rounded
                button.controlSize = .small
                root.addArrangedSubview(button)
            }
        }
        root.addArrangedSubview(makeSeparator(width: inner))
        if let hint = model.updateHint {
            // A plain link-style line: it opens the Updates section and installs nothing.
            let link = ActionButton(title: hint, target: self, action: #selector(rowButtonClicked(_:)))
            link.rowAction = .showUpdates
            link.isBordered = false
            link.font = .systemFont(ofSize: 11)
            link.contentTintColor = .secondaryLabelColor
            link.setAccessibilityLabel("\(hint). Show the Updates section")
            root.addArrangedSubview(link)
        }
        root.addArrangedSubview(makeFooter(model, width: inner))

        // Only report the size. The panel controller resizes the window, and the view
        // follows through its autoresizing mask. Setting the view's own frame here, while
        // it sits in the panel at the old height, makes AppKit record the height change
        // as a negative top margin in the view's autoresizing constraints. Every layout
        // pass then shrinks the window back to its old height and pushes the top of the
        // content above the panel's top edge, where it is clipped.
        let height = ceil(root.fittingSize.height)
        preferredContentSize = NSSize(width: statusPopoverWidth, height: height)
    }

    // MARK: - Pieces

    private func makeSeparator(width: CGFloat) -> NSView {
        let box = NSBox()
        box.boxType = .separator
        box.translatesAutoresizingMaskIntoConstraints = false
        box.widthAnchor.constraint(equalToConstant: width).isActive = true
        return box
    }

    private func makeHeader(_ model: PopoverModel, width: CGFloat) -> NSView {
        let mark = NSImageView(image: makeBrowxaiMarkTemplateImage(pointSize: 30))
        mark.contentTintColor = popoverHealthTint(model.health)
        mark.translatesAutoresizingMaskIntoConstraints = false
        mark.widthAnchor.constraint(equalToConstant: 30).isActive = true
        mark.heightAnchor.constraint(equalToConstant: 30).isActive = true

        let headline = makeLabel(
            model.headline, font: .systemFont(ofSize: 14, weight: .semibold), color: .labelColor)
        let subline = makeLabel(
            model.subline, font: .systemFont(ofSize: 12), color: .secondaryLabelColor, lines: 2)
        let texts = NSStackView(views: [headline, subline])
        texts.orientation = .vertical
        texts.alignment = .leading
        texts.spacing = 2

        let toggle = NSSwitch()
        toggle.state = model.serviceOn ? .on : .off
        toggle.isEnabled = model.serviceToggleEnabled
        toggle.target = self
        toggle.action = #selector(serviceSwitchChanged(_:))
        toggle.setContentHuggingPriority(.required, for: .horizontal)

        let row = NSStackView(views: [mark, texts, toggle])
        row.orientation = .horizontal
        row.alignment = .centerY
        row.spacing = 10
        row.translatesAutoresizingMaskIntoConstraints = false
        row.widthAnchor.constraint(equalToConstant: width).isActive = true
        return row
    }

    private func makeRow(_ row: PopoverRow, width: CGFloat) -> NSView {
        makeComponentRow(row, width: width, target: self, action: #selector(rowButtonClicked(_:)))
    }

    private func makeFooter(_ model: PopoverModel, width: CGFloat) -> NSView {
        let version = makeLabel(
            model.footer, font: .systemFont(ofSize: 11), color: .tertiaryLabelColor)
        version.toolTip = model.footer.isEmpty ? nil : model.footer
        version.cell?.truncatesLastVisibleLine = true
        version.setContentHuggingPriority(NSLayoutConstraint.Priority(1), for: .horizontal)
        version.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

        let open = ActionButton(
            title: model.openButtonTitle, target: self, action: #selector(rowButtonClicked(_:)))
        open.rowAction = .openCompanion
        open.bezelStyle = .rounded
        open.controlSize = .small
        open.setContentHuggingPriority(.required, for: .horizontal)
        open.setContentCompressionResistancePriority(.required, for: .horizontal)

        let quit = ActionButton(
            title: model.quitButtonTitle, target: self, action: #selector(rowButtonClicked(_:)))
        quit.rowAction = .quit
        quit.bezelStyle = .rounded
        quit.controlSize = .small
        quit.setContentHuggingPriority(.required, for: .horizontal)
        quit.setContentCompressionResistancePriority(.required, for: .horizontal)

        let stack = NSStackView(views: [version, open, quit])
        stack.orientation = .horizontal
        stack.alignment = .centerY
        stack.spacing = statusPopoverFooterSpacing
        stack.translatesAutoresizingMaskIntoConstraints = false
        stack.widthAnchor.constraint(equalToConstant: width).isActive = true
        return stack
    }

    // MARK: - Actions

    @objc private func serviceSwitchChanged(_ sender: NSSwitch) {
        guard let model = currentModel else { return }
        onAction?(model.serviceToggleAction)
    }

    @objc private func rowButtonClicked(_ sender: Any) {
        if let carrier = sender as? RowActionCarrying { onAction?(carrier.rowAction) }
    }
}

/// Borderless menu bar panel that can become key (for Escape and keyboard navigation)
/// without becoming the main window.
private final class StatusMenuPanel: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }
}

/// Native `.menu` frosted glass backdrop with rounded corners and a dynamic 1px
/// separator border that tracks Light Mode and Dark Mode automatically.
private final class StatusPanelBackgroundView: NSVisualEffectView {
    override var wantsUpdateLayer: Bool { true }

    override func updateLayer() {
        super.updateLayer()
        applyAppearanceBorder()
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        applyAppearanceBorder()
    }

    func applyAppearanceBorder() {
        guard let layer = layer else { return }
        effectiveAppearance.performAsCurrentDrawingAppearance {
            layer.borderColor = NSColor.separatorColor.cgColor
        }
    }
}

private func makeRoundedPanelMaskImage(cornerRadius: CGFloat) -> NSImage {
    let edge = cornerRadius * 2 + 2
    let size = NSSize(width: edge, height: edge)
    let image = NSImage(size: size, flipped: false) { rect in
        NSColor.black.setFill()
        NSBezierPath(roundedRect: rect, xRadius: cornerRadius, yRadius: cornerRadius).fill()
        return true
    }
    image.capInsets = NSEdgeInsets(
        top: cornerRadius, left: cornerRadius, bottom: cornerRadius, right: cornerRadius)
    image.resizingMode = .stretch
    return image
}

/// Owns the borderless `.menu`-material status bar panel, its anchoring/resizing
/// geometry, and its click-outside/focus dismissal monitors and observers.
///
/// Security and privacy: the global monitor watches mouse-down events only (no
/// global key monitoring, no CGEventTap, no Input Monitoring permission) and
/// logs zero event contents. Escape is handled exclusively via the local monitor.
/// The panel runs at `.floating` level so modal approval alerts (`.modalPanel`)
/// and system dialogs always sit above it.
final class StatusMenuPanelController {
    var onAction: ((MenuRow.Action) -> Void)? {
        get { contentViewController.onAction }
        set { contentViewController.onAction = newValue }
    }
    var onDidClose: (() -> Void)?
    private(set) var isShown = false

    private let panel: StatusMenuPanel
    private let backgroundView: StatusPanelBackgroundView
    private let contentViewController = StatusPopoverViewController()
    private weak var anchorButton: NSStatusBarButton?
    private var globalMouseMonitor: Any?
    private var localEventMonitor: Any?
    private var notificationObservers: [NSObjectProtocol] = []
    private var workspaceObservers: [NSObjectProtocol] = []

    init() {
        let initialRect = NSRect(x: 0, y: 0, width: statusPopoverWidth, height: 200)
        // `.nonactivatingPanel` lets the panel pair with `.fullScreenAuxiliary` so it
        // can float over full-screen spaces without switching spaces, while `show()`
        // explicitly activates the accessory app and makes the panel key so the local
        // `.keyDown` monitor receives Escape without global key monitoring or Input
        // Monitoring permission, and `didResignActiveNotification` dismisses on focus loss.
        panel = StatusMenuPanel(
            contentRect: initialRect,
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: true
        )
        // `.floating` (3) sits above normal app windows (0) and strictly below
        // `.modalPanel` (8), approval alerts, Touch ID prompts, and system menus.
        panel.level = .floating
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .transient, .ignoresCycle]
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.isMovable = false
        panel.hidesOnDeactivate = false
        panel.setAccessibilityRole(.popover)
        panel.setAccessibilityLabel("Browxai")

        backgroundView = StatusPanelBackgroundView(frame: initialRect)
        backgroundView.material = .menu
        backgroundView.blendingMode = .behindWindow
        backgroundView.state = .active
        backgroundView.maskImage = makeRoundedPanelMaskImage(cornerRadius: statusPopoverCornerRadius)
        backgroundView.wantsLayer = true
        backgroundView.layer?.cornerRadius = statusPopoverCornerRadius
        backgroundView.layer?.masksToBounds = true
        backgroundView.layer?.borderWidth = 1
        backgroundView.autoresizingMask = [.width, .height]
        backgroundView.applyAppearanceBorder()

        let contentView = contentViewController.view
        contentView.frame = backgroundView.bounds
        contentView.autoresizingMask = [.width, .height]
        backgroundView.addSubview(contentView)
        panel.contentView = backgroundView
    }

    deinit {
        removeDismissalMonitors()
    }

    func update(_ model: PopoverModel) {
        contentViewController.update(model)
        applyCurrentContentSize()
    }

    func show(relativeTo button: NSStatusBarButton) {
        anchorButton = button
        let size = currentPanelSize()
        let frame = computeAnchoredFrame(for: button, size: size)
        panel.setFrame(frame, display: true)
        syncSubviewFrames(to: frame.size)
        backgroundView.applyAppearanceBorder()
        isShown = true
        // Activate explicitly before making the panel key: as an `.accessory` app,
        // local `.keyDown` events (Escape) only reach this app while active, and
        // `NSApplication.didResignActiveNotification` only fires once active.
        NSApp.activate(ignoringOtherApps: true)
        panel.makeKeyAndOrderFront(nil)
        panel.invalidateShadow()
        installDismissalMonitors()
    }

    /// Idempotent close: tears down all monitors and observers, hides the panel,
    /// and notifies `onDidClose` once per open session.
    func close() {
        removeDismissalMonitors()
        panel.orderOut(nil)
        anchorButton = nil
        guard isShown else { return }
        isShown = false
        onDidClose?()
    }

    // MARK: - Sizing and positioning

    private func currentPanelSize() -> CGSize {
        let preferred = contentViewController.preferredContentSize
        return CGSize(
            width: max(statusPopoverWidth, preferred.width),
            height: max(1, preferred.height)
        )
    }

    private func anchorScreenFrame(for button: NSStatusBarButton) -> CGRect? {
        guard let window = button.window else { return nil }
        let inWindow = button.convert(button.bounds, to: nil)
        return window.convertToScreen(inWindow)
    }

    private func computeAnchoredFrame(for button: NSStatusBarButton, size: CGSize) -> CGRect {
        let visibleFrame =
            button.window?.screen?.visibleFrame
            ?? NSScreen.main?.visibleFrame
            ?? CGRect(x: 0, y: 0, width: 1440, height: 900)
        let anchorRect =
            anchorScreenFrame(for: button)
            ?? CGRect(x: visibleFrame.maxX - 32, y: visibleFrame.maxY, width: 24, height: 24)
        return popoverPanelFrame(
            anchorRect: anchorRect,
            panelSize: size,
            visibleFrame: visibleFrame
        )
    }

    private func applyCurrentContentSize() {
        let size = currentPanelSize()
        guard isShown else {
            panel.setContentSize(size)
            syncSubviewFrames(to: size)
            return
        }
        let nextFrame: CGRect
        if let button = anchorButton, button.window != nil {
            nextFrame = computeAnchoredFrame(for: button, size: size)
        } else {
            let visibleFrame =
                panel.screen?.visibleFrame
                ?? NSScreen.main?.visibleFrame
                ?? CGRect(x: 0, y: 0, width: 1440, height: 900)
            nextFrame = popoverResizedPanelFrame(
                currentFrame: panel.frame,
                newSize: size,
                visibleFrame: visibleFrame
            )
        }
        panel.setFrame(nextFrame, display: true)
        syncSubviewFrames(to: nextFrame.size)
        panel.invalidateShadow()
    }

    private func syncSubviewFrames(to size: CGSize) {
        let bounds = NSRect(origin: .zero, size: size)
        backgroundView.frame = bounds
        contentViewController.view.frame = bounds
    }

    // MARK: - Monitors and observers

    private func installDismissalMonitors() {
        removeDismissalMonitors()

        // Global monitor: mouse-down ONLY (no key events, no CGEventTap, no Input Monitoring).
        globalMouseMonitor = NSEvent.addGlobalMonitorForEvents(
            matching: [.leftMouseDown, .rightMouseDown, .otherMouseDown]
        ) { [weak self] _ in
            guard let self = self, self.isShown else { return }
            let anchorFrame = self.anchorButton.flatMap { self.anchorScreenFrame(for: $0) }
            if shouldDismissPanelOnGlobalMouseDown(
                mouseLocation: NSEvent.mouseLocation,
                panelFrame: self.panel.frame,
                anchorFrame: anchorFrame,
                modalActive: NSApp.modalWindow != nil
            ) {
                self.close()
            }
        }

        // Local monitor: Escape key and clicks inside other Browxai windows.
        localEventMonitor = NSEvent.addLocalMonitorForEvents(
            matching: [.leftMouseDown, .rightMouseDown, .keyDown]
        ) { [weak self] event in
            guard let self = self, self.isShown else { return event }
            let isKeyDown = event.type == .keyDown
            let keyCode: UInt16 = isKeyDown ? event.keyCode : 0
            let decision = popoverLocalEventDecision(
                isKeyDown: isKeyDown,
                keyCode: keyCode,
                isTargetPanelWindow: event.window === self.panel,
                isTargetAnchorWindow: self.anchorButton?.window != nil
                    && event.window === self.anchorButton?.window,
                modalActive: NSApp.modalWindow != nil
            )
            switch decision {
            case .passThrough:
                return event
            case .dismissAndPassThrough:
                self.close()
                return event
            case .dismissAndConsume:
                self.close()
                return nil
            }
        }

        let center = NotificationCenter.default
        notificationObservers.append(
            center.addObserver(
                forName: NSApplication.didResignActiveNotification,
                object: NSApp,
                queue: .main
            ) { [weak self] _ in
                self?.close()
            }
        )
        notificationObservers.append(
            center.addObserver(
                forName: NSWindow.didBecomeKeyNotification,
                object: nil,
                queue: .main
            ) { [weak self] note in
                guard let self = self, self.isShown else { return }
                let becameKey = note.object as? NSWindow
                if shouldDismissPanelOnWindowDidBecomeKey(isPanelWindow: becameKey === self.panel) {
                    self.close()
                }
            }
        )

        let workspaceCenter = NSWorkspace.shared.notificationCenter
        let ownPID = ProcessInfo.processInfo.processIdentifier
        workspaceObservers.append(
            workspaceCenter.addObserver(
                forName: NSWorkspace.didActivateApplicationNotification,
                object: nil,
                queue: .main
            ) { [weak self] note in
                guard let self = self, self.isShown else { return }
                guard let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication else {
                    return
                }
                if shouldDismissPanelOnActivatedApplication(
                    activatedPID: app.processIdentifier,
                    ownPID: ownPID
                ) {
                    self.close()
                }
            }
        )
        workspaceObservers.append(
            workspaceCenter.addObserver(
                forName: NSWorkspace.activeSpaceDidChangeNotification,
                object: nil,
                queue: .main
            ) { [weak self] _ in
                self?.close()
            }
        )
    }

    private func removeDismissalMonitors() {
        if let monitor = globalMouseMonitor {
            NSEvent.removeMonitor(monitor)
            globalMouseMonitor = nil
        }
        if let monitor = localEventMonitor {
            NSEvent.removeMonitor(monitor)
            localEventMonitor = nil
        }
        let center = NotificationCenter.default
        for observer in notificationObservers {
            center.removeObserver(observer)
        }
        notificationObservers.removeAll()
        let workspaceCenter = NSWorkspace.shared.notificationCenter
        for observer in workspaceObservers {
            workspaceCenter.removeObserver(observer)
        }
        workspaceObservers.removeAll()
    }
}
