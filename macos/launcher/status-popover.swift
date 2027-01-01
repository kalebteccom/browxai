// AppKit view for the Browxai.app status popover (macOS 12 compatible, no SwiftUI).
//
// Renders a PopoverModel: header with the mark, headline and the background service
// switch, one row per component, an optional feedback line, and a footer. The view
// holds no state of its own; a refresh rebuilds the stack when the model changed.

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

func popoverHealthTint(_ health: OverallHealth) -> NSColor {
    switch health {
    case .healthy: return .labelColor
    case .attention: return .systemOrange
    case .stopped: return .secondaryLabelColor
    }
}

// MARK: - Shared pieces
//
// The popover, the companion window and the setup wizard all draw from these, so a
// row, a card, a switch or a confirmation looks the same everywhere.

/// Space between a card's border and its rows, on each side.
let cardHorizontalInset: CGFloat = 14
private let rowGap: CGFloat = 10

/// Rounded bordered container. Colors resolve at draw time so Light and Dark follow the window.
/// A card never holds another card.
final class CardView: NSView {
    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        layer?.cornerRadius = 10
        layer?.borderWidth = 1
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }
    override func updateLayer() {
        layer?.borderColor = NSColor.separatorColor.cgColor
        layer?.backgroundColor = NSColor.controlBackgroundColor.cgColor
    }
    override var wantsUpdateLayer: Bool { true }
}

func fixedWidth(_ view: NSView, _ width: CGFloat) -> NSView {
    view.translatesAutoresizingMaskIntoConstraints = false
    view.widthAnchor.constraint(equalToConstant: width).isActive = true
    return view
}

func makeSpacer() -> NSView {
    let spacer = NSView()
    spacer.setContentHuggingPriority(NSLayoutConstraint.Priority(1), for: .horizontal)
    spacer.setContentCompressionResistancePriority(NSLayoutConstraint.Priority(1), for: .horizontal)
    return spacer
}

func makeHairline(width: CGFloat) -> NSView {
    let rule = NSBox()
    rule.boxType = .separator
    return fixedWidth(rule, width)
}

func makeSectionTitle(_ text: String) -> NSView {
    makeLabel(text, font: .systemFont(ofSize: 11, weight: .semibold), color: .secondaryLabelColor)
}

/// Text that wraps at `width` and takes that much room.
func makeWrappedLabel(
    _ text: String, size: CGFloat, color: NSColor = .secondaryLabelColor, width: CGFloat, lines: Int = 6
) -> NSView {
    let label = makeLabel(text, font: .systemFont(ofSize: size), color: color, lines: lines)
    label.preferredMaxLayoutWidth = width
    return fixedWidth(label, width)
}

func makeHorizontalRow(_ views: [NSView], spacing: CGFloat = 8) -> NSStackView {
    let row = NSStackView(views: views)
    row.orientation = .horizontal
    row.alignment = .centerY
    row.spacing = spacing
    return row
}

func makeActionButton(
    _ title: String, action: MenuRow.Action, enabled: Bool = true, small: Bool = true,
    target: AnyObject, selector: Selector
) -> ActionButton {
    let button = ActionButton(title: title, target: target, action: selector)
    button.rowAction = action
    button.bezelStyle = .rounded
    if small { button.controlSize = .small }
    button.isEnabled = enabled
    button.setContentHuggingPriority(.required, for: .horizontal)
    return button
}

func makeActionSwitch(
    _ title: String, isOn: Bool, action: MenuRow.Action, enabled: Bool,
    target: AnyObject, selector: Selector
) -> ActionSwitch {
    let control = ActionSwitch()
    control.state = isOn ? .on : .off
    control.isEnabled = enabled
    control.rowAction = action
    control.target = target
    control.action = selector
    control.setAccessibilityLabel(title)
    control.setContentHuggingPriority(.required, for: .horizontal)
    return control
}

/// Orange dot for the one state worth noticing. Working, off and unknown rows have none:
/// their detail line says it.
func makeAttentionDot() -> NSView {
    let dot = NSView()
    dot.wantsLayer = true
    dot.layer?.cornerRadius = 4
    dot.layer?.backgroundColor = NSColor.systemOrange.cgColor
    dot.translatesAutoresizingMaskIntoConstraints = false
    dot.widthAnchor.constraint(equalToConstant: 8).isActive = true
    dot.heightAnchor.constraint(equalToConstant: 8).isActive = true
    return dot
}

/// Buttons of one row, one under the other, so they never squeeze the text.
func makeControlColumn(_ views: [NSView]) -> NSView {
    let column = NSStackView(views: views)
    column.orientation = .vertical
    column.alignment = .trailing
    column.spacing = 6
    return column
}

/// The one row every surface uses: an optional icon, a title with its lines under it, and
/// controls at the end. The dot follows the title, so a state change moves no text.
/// `lines` gets the width the text may take.
func makeDetailRow(
    icon: NSView? = nil, title: String, titleLines: Int = 1, attention: Bool = false,
    controls: [NSView] = [], width: CGFloat, lines: (CGFloat) -> [NSView]
) -> NSView {
    let iconWidth = icon.map { $0.fittingSize.width + rowGap } ?? 0
    let controlWidth = controls.reduce(CGFloat(0)) { $0 + min($1.fittingSize.width, width / 2) + rowGap }
    let textWidth = max(120, width - iconWidth - controlWidth - rowGap)
    let titleWidth = attention ? textWidth - 14 : textWidth

    let name = makeLabel(
        title, font: .systemFont(ofSize: 13, weight: .medium), color: .labelColor, lines: titleLines)
    if titleLines > 1 { name.preferredMaxLayoutWidth = titleWidth }
    let texts = NSStackView(
        views: [attention ? makeHorizontalRow([name, makeAttentionDot()], spacing: 6) : name] + lines(textWidth))
    texts.orientation = .vertical
    texts.alignment = .leading
    texts.spacing = 2
    return fixedWidth(
        makeHorizontalRow([icon].compactMap { $0 } + [texts, makeSpacer()] + controls, spacing: rowGap), width)
}

func makeDetailRow(
    icon: NSView? = nil, title: String, titleLines: Int = 1, detail: String, attention: Bool = false,
    controls: [NSView] = [], width: CGFloat
) -> NSView {
    makeDetailRow(
        icon: icon, title: title, titleLines: titleLines, attention: attention, controls: controls, width: width
    ) { textWidth in
        guard !detail.isEmpty else { return [] }
        let label = makeLabel(detail, font: .systemFont(ofSize: 11), color: .secondaryLabelColor, lines: 6)
        label.preferredMaxLayoutWidth = textWidth
        return [label]
    }
}

/// A problem the person should read, with the same dot a row uses.
func makeNoticeRow(_ text: String, width: CGFloat) -> NSView {
    fixedWidth(
        makeHorizontalRow(
            [makeAttentionDot(), makeWrappedLabel(text, size: 12, color: .labelColor, width: width - 8 - rowGap)],
            spacing: rowGap),
        width)
}

/// Rows in one card with a hairline between them. `rows` gets the width inside the card.
func makeGroupedCard(width: CGFloat, separated: Bool = true, rows: (CGFloat) -> [NSView]) -> NSView {
    let innerWidth = width - 2 * cardHorizontalInset
    let card = CardView()
    let inner = NSStackView()
    inner.orientation = .vertical
    inner.alignment = .leading
    inner.spacing = 10
    inner.translatesAutoresizingMaskIntoConstraints = false
    for (index, row) in rows(innerWidth).enumerated() {
        if index > 0 && separated { inner.addArrangedSubview(makeHairline(width: innerWidth)) }
        inner.addArrangedSubview(row)
    }
    card.addSubview(inner)
    NSLayoutConstraint.activate([
        inner.leadingAnchor.constraint(equalTo: card.leadingAnchor, constant: cardHorizontalInset),
        inner.trailingAnchor.constraint(equalTo: card.trailingAnchor, constant: -cardHorizontalInset),
        inner.topAnchor.constraint(equalTo: card.topAnchor, constant: 10),
        inner.bottomAnchor.constraint(equalTo: card.bottomAnchor, constant: -10),
    ])
    return fixedWidth(card, width)
}

/// Text to paste elsewhere, with its Copy button.
func makeSnippetCard(
    title: String, detail: String, text: String, copyTitle: String, width: CGFloat,
    target: AnyObject, selector: Selector
) -> NSView {
    makeGroupedCard(width: width, separated: false) { innerWidth in
        let code = makeLabel(
            text, font: .monospacedSystemFont(ofSize: 11, weight: .regular), color: .labelColor, lines: 8)
        code.lineBreakMode = .byCharWrapping
        code.isSelectable = true
        code.preferredMaxLayoutWidth = innerWidth
        let copy = makeActionButton(copyTitle, action: .copyText(text), target: target, selector: selector)
        return [
            makeDetailRow(title: title, detail: detail, controls: [copy], width: innerWidth),
            fixedWidth(code, innerWidth),
        ]
    }
}

func makeComponentRow(_ row: PopoverRow, width: CGFloat, target: AnyObject, action: Selector) -> NSView {
    var controls: [NSView] = []
    if case .toggle(let isOn) = row.control {
        controls = [makeActionSwitch(
            row.title, isOn: isOn, action: row.action, enabled: row.actionEnabled, target: target, selector: action)]
    } else if let actionTitle = row.actionTitle {
        controls = [makeActionButton(
            actionTitle, action: row.action, enabled: row.actionEnabled, target: target, selector: action)]
    }
    return makeDetailRow(
        title: row.title, detail: row.detail, attention: row.state == .warning, controls: controls, width: width)
}

/// One AI tool: what Browxai found in its config, and the buttons that change it.
func makeMcpClientRow(_ card: McpClientCard, width: CGFloat, target: AnyObject, selector: Selector) -> NSView {
    let controls = card.buttons.map {
        makeActionButton($0.title, action: $0.action, enabled: $0.enabled, target: target, selector: selector)
    }
    return makeDetailRow(
        title: card.title, detail: "\(card.headline). \(card.detail)", attention: card.state == .warning,
        controls: controls, width: width)
}

private final class AlertLearnMoreTarget: NSObject {
    private let url: URL

    init(url: URL) {
        self.url = url
    }

    @objc func openURL(_ sender: Any?) {
        NSWorkspace.shared.open(url)
    }
}

/// The confirmation every change goes through. Cancel is the first (default) button, so
/// Return changes nothing. True only for the confirm button.
func runChangeConfirmation(
    title: String, body: String, confirmLabel: String, cancelLabel: String,
    warns: Bool = false, destructive: Bool = false,
    learnMoreTitle: String? = nil, learnMoreURL: String? = nil
) -> Bool {
    let alert = NSAlert()
    alert.alertStyle = warns ? .warning : .informational
    alert.messageText = title
    alert.informativeText = body
    alert.addButton(withTitle: cancelLabel)
    let confirm = alert.addButton(withTitle: confirmLabel)
    confirm.hasDestructiveAction = destructive
    var learnMoreTarget: AlertLearnMoreTarget?
    if let linkTitle = learnMoreTitle, !linkTitle.isEmpty,
        let rawURL = learnMoreURL,
        let url = URL(string: rawURL),
        url.scheme?.lowercased() == "https",
        let host = url.host, !host.isEmpty
    {
        let target = AlertLearnMoreTarget(url: url)
        learnMoreTarget = target
        let link = NSButton(
            title: linkTitle, target: target, action: #selector(AlertLearnMoreTarget.openURL(_:)))
        link.isBordered = false
        link.font = .systemFont(ofSize: 12)
        link.contentTintColor = .linkColor
        link.alignment = .left
        link.setAccessibilityLabel(linkTitle)
        link.sizeToFit()
        alert.accessoryView = link
    }
    NSApp.activate(ignoringOtherApps: true)
    return withExtendedLifetime(learnMoreTarget) {
        alert.runModal() == .alertSecondButtonReturn
    }
}

func runChangeConfirmation(
    _ sheet: CapabilityConfirmation, warns: Bool,
    learnMoreTitle: String? = nil, learnMoreURL: String? = nil
) -> Bool {
    runChangeConfirmation(
        title: sheet.title, body: sheet.paragraphs.joined(separator: "\n\n"),
        confirmLabel: sheet.confirmLabel, cancelLabel: sheet.cancelLabel, warns: warns,
        learnMoreTitle: learnMoreTitle, learnMoreURL: learnMoreURL)
}

final class StatusPopoverViewController: NSViewController {
    var onAction: ((MenuRow.Action) -> Void)?

    private let root = NSStackView()
    private var currentModel: PopoverModel?
    /// A control was used, so it may show a state the model does not have.
    private var controlTouched = false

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
        // The refresh runs every few seconds. Rebuilding an unchanged panel would drop a press
        // in progress and the keyboard focus.
        guard controlTouched || model != currentModel else { return }
        controlTouched = false
        currentModel = model
        _ = view  // force loadView
        for v in root.arrangedSubviews {
            root.removeArrangedSubview(v)
            v.removeFromSuperview()
        }
        let inner = statusPopoverWidth - statusPopoverHorizontalInset * 2

        if let finishSetup = model.finishSetupLine, !finishSetup.isEmpty {
            root.addArrangedSubview(makeRow(finishSetupRow(finishSetup), width: inner))
            root.addArrangedSubview(makeHairline(width: inner))
        }
        root.addArrangedSubview(makeHeader(model, width: inner))
        root.addArrangedSubview(makeHairline(width: inner))
        for row in model.rows {
            root.addArrangedSubview(makeRow(row, width: inner))
        }
        if let feedback = model.feedback {
            root.addArrangedSubview(makeHairline(width: inner))
            let label = makeLabel(
                feedback, font: .systemFont(ofSize: 11), color: .secondaryLabelColor, lines: 3)
            label.preferredMaxLayoutWidth = inner
            root.addArrangedSubview(label)
            if let title = model.feedbackActionTitle {
                root.addArrangedSubview(makeActionButton(
                    title, action: model.feedbackAction, target: self, selector: #selector(rowButtonClicked(_:))))
            }
        }
        root.addArrangedSubview(makeHairline(width: inner))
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
        toggle.setAccessibilityLabel(browxaiServiceLabel)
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

        let open = makeActionButton(
            model.openButtonTitle, action: .openCompanion, target: self, selector: #selector(rowButtonClicked(_:)))
        let quit = makeActionButton(
            model.quitButtonTitle, action: .quit, target: self, selector: #selector(rowButtonClicked(_:)))
        for button in [open, quit] {
            button.setContentCompressionResistancePriority(.required, for: .horizontal)
        }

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
        run(model.serviceToggleAction)
    }

    @objc private func rowButtonClicked(_ sender: Any) {
        if let carrier = sender as? RowActionCarrying { run(carrier.rowAction) }
    }

    /// Run an action, then put a switch back when the action did not redraw the panel.
    private func run(_ action: MenuRow.Action) {
        controlTouched = true
        onAction?(action)
        if controlTouched, let model = currentModel { update(model) }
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
