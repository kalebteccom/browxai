// AppKit companion window for Browxai.app: a native split view with a source-list sidebar of
// panes (NSSplitViewController, so it takes the system sidebar look on every macOS version)
// next to a scrolling content area, under a unified toolbar that shows the pane title.
// macOS 12 compatible, no SwiftUI. The window renders models from
// status-companion-model.swift and reports button presses as MenuRow.Action.

import AppKit
import Foundation

private let companionWindowSize = NSSize(width: 720, height: 560)
private let companionSidebarWidth: CGFloat = 200
private let companionContentInset: CGFloat = 28

/// Rounded bordered container. Colors resolve at draw time so Light and Dark follow the window.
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

/// Top-left origin container, so a stack pinned to the top grows downwards inside a scroll view.
final class FlippedView: NSView {
    override var isFlipped: Bool { true }
}

/// Detail side of the split view. Reports width changes so the pane can re-flow.
private final class CompanionContentController: NSViewController {
    let scroll = NSScrollView()
    let document = FlippedView()
    var onWidthChange: ((CGFloat) -> Void)?
    private var lastWidth: CGFloat = 0
    private let statusBar = NSView()
    private let statusLabel = NSTextField(labelWithString: "")
    private var statusHeight: NSLayoutConstraint?

    override func loadView() {
        let root = NSView()
        scroll.drawsBackground = false
        scroll.hasVerticalScroller = true
        scroll.autohidesScrollers = true
        scroll.borderType = .noBorder
        // The window draws under its toolbar (`.fullSizeContentView`). The scroll view starts at the
        // toolbar's bottom edge, the top of the safe area, so the pane title is never under the
        // toolbar. With the automatic content inset on, the scroll position and the inset could
        // disagree after a render (the pane re-renders every few seconds, and its height changes
        // when the notes or the status line change), and the first lines sat beneath the toolbar.
        scroll.automaticallyAdjustsContentInsets = false
        scroll.contentInsets = NSEdgeInsetsZero
        scroll.translatesAutoresizingMaskIntoConstraints = false
        document.translatesAutoresizingMaskIntoConstraints = false
        scroll.documentView = document
        let clip = scroll.contentView
        NSLayoutConstraint.activate([
            document.topAnchor.constraint(equalTo: clip.topAnchor),
            document.leadingAnchor.constraint(equalTo: clip.leadingAnchor),
            document.trailingAnchor.constraint(equalTo: clip.trailingAnchor),
        ])

        // Quiet result line at the bottom edge, hidden while empty.
        statusBar.translatesAutoresizingMaskIntoConstraints = false
        statusLabel.font = .systemFont(ofSize: 11)
        statusLabel.textColor = .secondaryLabelColor
        statusLabel.lineBreakMode = .byTruncatingTail
        statusLabel.translatesAutoresizingMaskIntoConstraints = false
        let rule = NSBox()
        rule.boxType = .separator
        rule.translatesAutoresizingMaskIntoConstraints = false
        statusBar.addSubview(rule)
        statusBar.addSubview(statusLabel)
        NSLayoutConstraint.activate([
            rule.topAnchor.constraint(equalTo: statusBar.topAnchor),
            rule.leadingAnchor.constraint(equalTo: statusBar.leadingAnchor),
            rule.trailingAnchor.constraint(equalTo: statusBar.trailingAnchor),
            statusLabel.leadingAnchor.constraint(equalTo: statusBar.leadingAnchor, constant: companionContentInset),
            statusLabel.trailingAnchor.constraint(equalTo: statusBar.trailingAnchor, constant: -companionContentInset),
            statusLabel.centerYAnchor.constraint(equalTo: statusBar.centerYAnchor),
        ])
        root.addSubview(scroll)
        root.addSubview(statusBar)
        let height = statusBar.heightAnchor.constraint(equalToConstant: 0)
        statusHeight = height
        NSLayoutConstraint.activate([
            scroll.topAnchor.constraint(equalTo: root.safeAreaLayoutGuide.topAnchor),
            scroll.leadingAnchor.constraint(equalTo: root.leadingAnchor),
            scroll.trailingAnchor.constraint(equalTo: root.trailingAnchor),
            scroll.bottomAnchor.constraint(equalTo: statusBar.topAnchor),
            statusBar.leadingAnchor.constraint(equalTo: root.leadingAnchor),
            statusBar.trailingAnchor.constraint(equalTo: root.trailingAnchor),
            statusBar.bottomAnchor.constraint(equalTo: root.bottomAnchor),
            height,
        ])
        statusBar.isHidden = true
        view = root
    }

    func setStatus(_ text: String?) {
        _ = view
        let shown = !(text ?? "").isEmpty
        statusLabel.stringValue = text ?? ""
        statusBar.isHidden = !shown
        statusHeight?.constant = shown ? 28 : 0
    }

    override func viewDidLayout() {
        super.viewDidLayout()
        let width = scroll.contentSize.width
        if abs(width - lastWidth) > 1 {
            lastWidth = width
            onWidthChange?(width)
        }
    }
}

/// Sidebar side of the split view: a source-list table of the panes.
private final class CompanionSidebarController: NSViewController, NSTableViewDataSource, NSTableViewDelegate {
    let table = NSTableView()
    var onSelect: ((CompanionPane) -> Void)?
    private var suppressCallback = false

    override func loadView() {
        let column = NSTableColumn(identifier: NSUserInterfaceItemIdentifier("pane"))
        column.resizingMask = .autoresizingMask
        table.addTableColumn(column)
        table.headerView = nil
        table.style = .sourceList
        table.backgroundColor = .clear
        table.rowSizeStyle = .default
        table.allowsEmptySelection = false
        table.dataSource = self
        table.delegate = self
        let scroll = NSScrollView()
        scroll.documentView = table
        scroll.drawsBackground = false
        scroll.hasVerticalScroller = false
        scroll.automaticallyAdjustsContentInsets = true
        view = scroll
    }

    func select(_ pane: CompanionPane) {
        _ = view
        suppressCallback = true
        table.selectRowIndexes(IndexSet(integer: pane.rawValue), byExtendingSelection: false)
        suppressCallback = false
    }

    func numberOfRows(in tableView: NSTableView) -> Int { CompanionPane.allCases.count }

    func tableView(_ tableView: NSTableView, viewFor tableColumn: NSTableColumn?, row: Int) -> NSView? {
        let pane = CompanionPane.allCases[row]
        let cell = NSTableCellView()
        let icon = NSImageView()
        icon.image = NSImage(systemSymbolName: pane.symbolName, accessibilityDescription: pane.title)
        icon.translatesAutoresizingMaskIntoConstraints = false
        let label = NSTextField(labelWithString: pane.title)
        label.font = .systemFont(ofSize: 13)
        label.translatesAutoresizingMaskIntoConstraints = false
        cell.addSubview(icon)
        cell.addSubview(label)
        cell.imageView = icon
        cell.textField = label
        NSLayoutConstraint.activate([
            icon.leadingAnchor.constraint(equalTo: cell.leadingAnchor, constant: 2),
            icon.centerYAnchor.constraint(equalTo: cell.centerYAnchor),
            icon.widthAnchor.constraint(equalToConstant: 18),
            label.leadingAnchor.constraint(equalTo: icon.trailingAnchor, constant: 6),
            label.trailingAnchor.constraint(lessThanOrEqualTo: cell.trailingAnchor, constant: -4),
            label.centerYAnchor.constraint(equalTo: cell.centerYAnchor),
        ])
        return cell
    }

    func tableViewSelectionDidChange(_ notification: Notification) {
        guard !suppressCallback, table.selectedRow >= 0,
            let pane = CompanionPane(rawValue: table.selectedRow)
        else { return }
        onSelect?(pane)
    }
}

final class CompanionWindowController: NSWindowController, NSWindowDelegate {
    var onAction: ((MenuRow.Action) -> Void)?
    var onWillClose: (() -> Void)?

    private let split = NSSplitViewController()
    private let sidebar = CompanionSidebarController()
    private let content = CompanionContentController()
    private var selectedPane: CompanionPane = .overview
    private var paneWidth: CGFloat = companionWindowSize.width - companionSidebarWidth
    private var lastOverview: CompanionOverview?
    private var lastCards: [PermissionCard] = []
    private var lastSnippets: [McpSnippet] = []
    private var lastMcpCards: [McpClientCard] = []
    private var manualExpanded: Bool?
    var onSelectPane: ((CompanionPane) -> Void)?
    var onAllowSearchChange: ((String) -> Void)?
    var onBanSearchChange: ((String) -> Void)?
    private var lastSettings: CompanionSettings?
    private var lastCapabilities: CapabilityPane?
    private var lastDesktopLists: DesktopListsPane?
    private var lastApprovals: ApprovalsPane?
    private var lastSites: SitesPane?
    private var lastDiagnostics: DiagnosticsPane?
    private var lastTools: ToolsPane?
    private var lastAdvanced: AdvancedPane?

    var isShown: Bool { window?.isVisible ?? false }

    init() {
        let sidebarItem = NSSplitViewItem(sidebarWithViewController: sidebar)
        sidebarItem.minimumThickness = companionSidebarWidth
        sidebarItem.maximumThickness = 260
        sidebarItem.canCollapse = false
        let contentItem = NSSplitViewItem(viewController: content)
        contentItem.minimumThickness = 420
        split.addSplitViewItem(sidebarItem)
        split.addSplitViewItem(contentItem)

        let window = NSWindow(
            contentRect: NSRect(origin: .zero, size: companionWindowSize),
            styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
            backing: .buffered,
            defer: false
        )
        window.contentViewController = split
        window.setContentSize(companionWindowSize)
        window.minSize = NSSize(width: 640, height: 420)
        window.title = selectedPane.title
        window.isReleasedWhenClosed = false
        // An empty unified toolbar gives the content side a native title bar that shows the pane title.
        let toolbar = NSToolbar(identifier: NSToolbar.Identifier("BrowxaiCompanion"))
        toolbar.showsBaselineSeparator = false
        window.toolbar = toolbar
        window.toolbarStyle = .unified
        if !window.setFrameUsingName("BrowxaiCompanion") { window.center() }
        window.setFrameAutosaveName("BrowxaiCompanion")
        super.init(window: window)
        window.delegate = self

        sidebar.onSelect = { [weak self] pane in self?.select(pane) }
        content.onWidthChange = { [weak self] width in
            guard let self = self else { return }
            self.paneWidth = width
            self.renderSelectedPane()
        }
        sidebar.select(selectedPane)
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) is not supported")
    }

    func windowWillClose(_ notification: Notification) {
        onWillClose?()
    }

    func present() {
        guard let window = window else { return }
        showWindow(nil)
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    func select(_ pane: CompanionPane) {
        selectedPane = pane
        window?.title = pane.title
        sidebar.select(pane)
        renderSelectedPane()
        onSelectPane?(pane)
    }

    /// Flips the Manual setup section. The triangle and the label both call this, so a click on
    /// either one works and the two never disagree.
    @objc private func manualToggled(_ sender: Any?) {
        let anyInstalled = lastMcpCards.contains { $0.state != .off }
        manualExpanded = !(manualExpanded ?? !anyInstalled)
        renderSelectedPane()
    }

    func update(
        overview: CompanionOverview, cards: [PermissionCard],
        snippets: [McpSnippet], mcpCards: [McpClientCard], settings: CompanionSettings,
        capabilities: CapabilityPane?,
        desktopLists: DesktopListsPane? = nil,
        approvals: ApprovalsPane? = nil,
        sites: SitesPane? = nil,
        diagnostics: DiagnosticsPane? = nil,
        tools: ToolsPane? = nil,
        advanced: AdvancedPane? = nil
    ) {
        lastOverview = overview
        lastCards = cards
        lastSnippets = snippets
        lastMcpCards = mcpCards
        lastSettings = settings
        lastCapabilities = capabilities
        lastDesktopLists = desktopLists
        lastApprovals = approvals
        lastSites = sites
        lastDiagnostics = diagnostics
        lastTools = tools
        lastAdvanced = advanced
        content.setStatus(overview.popover.feedback)
        renderSelectedPane()
    }

    @objc private func allowSearchChanged(_ sender: NSSearchField) {
        onAllowSearchChange?(sender.stringValue)
    }

    @objc private func banSearchChanged(_ sender: NSSearchField) {
        onBanSearchChange?(sender.stringValue)
    }

    @objc private func buttonClicked(_ sender: Any) {
        if let carrier = sender as? RowActionCarrying { onAction?(carrier.rowAction) }
    }

    /// A capability or update switch: report the change it asks for. The controller
    /// confirms or writes, and the next render puts the switch back if nothing changed.
    @objc private func capabilitySwitchChanged(_ sender: Any) {
        if let carrier = sender as? RowActionCarrying { onAction?(carrier.rowAction) }
    }

    @objc private func popUpChanged(_ sender: Any) {
        guard let popup = sender as? ActionPopUpButton else { return }
        let idx = popup.indexOfSelectedItem
        guard idx >= 0 && idx < popup.optionActions.count else { return }
        onAction?(popup.optionActions[idx])
    }

    @objc private func switchChanged(_ sender: NSSwitch) {
        guard let overview = lastOverview else { return }
        onAction?(overview.popover.serviceToggleAction)
    }

    // MARK: - Panes

    private func renderSelectedPane() {
        let doc = content.document
        for sub in doc.subviews { sub.removeFromSuperview() }
        let stack = NSStackView()
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 14
        stack.translatesAutoresizingMaskIntoConstraints = false
        doc.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: doc.leadingAnchor, constant: companionContentInset),
            stack.topAnchor.constraint(equalTo: doc.topAnchor, constant: 12),
            stack.bottomAnchor.constraint(equalTo: doc.bottomAnchor, constant: -companionContentInset),
        ])
        let width = max(360, paneWidth - 2 * companionContentInset)

        switch selectedPane {
        case .overview:
            guard let overview = lastOverview else {
                stack.addArrangedSubview(
                    makeLabel("Checking Browxai...", font: .systemFont(ofSize: 15), color: .secondaryLabelColor))
                return
            }
            fillOverview(stack, overview, width: width)
        case .permissions:
            fillPermissions(stack, lastCards, width: width)
        case .capabilities:
            guard let pane = lastCapabilities else {
                stack.addArrangedSubview(
                    makeLabel("Reading capability settings...", font: .systemFont(ofSize: 15), color: .secondaryLabelColor))
                return
            }
            fillCapabilities(stack, pane, width: width)
        case .approvals:
            guard let pane = lastApprovals else {
                stack.addArrangedSubview(
                    makeLabel(AppStrings.mainBundle.text("settings-write.reading"), font: .systemFont(ofSize: 15), color: .secondaryLabelColor))
                return
            }
            fillApprovals(stack, pane, width: width)
        case .sites:
            guard let pane = lastSites else {
                stack.addArrangedSubview(
                    makeLabel(AppStrings.mainBundle.text("settings-write.reading"), font: .systemFont(ofSize: 15), color: .secondaryLabelColor))
                return
            }
            fillSites(stack, pane, width: width)
        case .diagnostics:
            guard let pane = lastDiagnostics else {
                stack.addArrangedSubview(
                    makeLabel(AppStrings.mainBundle.text("settings-write.reading"), font: .systemFont(ofSize: 15), color: .secondaryLabelColor))
                return
            }
            fillDiagnostics(stack, pane, width: width)
        case .tools:
            guard let pane = lastTools else {
                stack.addArrangedSubview(
                    makeLabel(AppStrings.mainBundle.text("settings-write.reading"), font: .systemFont(ofSize: 15), color: .secondaryLabelColor))
                return
            }
            fillTools(stack, pane, width: width)
        case .mcpClients:
            fillMcpClients(stack, lastMcpCards, lastSnippets, width: width)
        case .settings:
            if let settings = lastSettings { fillSettings(stack, settings, width: width) }
        case .advanced:
            guard let advanced = lastAdvanced else {
                stack.addArrangedSubview(
                    makeLabel("Reading effective settings...", font: .systemFont(ofSize: 15), color: .secondaryLabelColor))
                return
            }
            fillAdvanced(stack, advanced, width: width)
        }
    }

    private func fixedWidth(_ view: NSView, _ width: CGFloat) -> NSView {
        view.translatesAutoresizingMaskIntoConstraints = false
        view.widthAnchor.constraint(equalToConstant: width).isActive = true
        return view
    }

    private func spacerView() -> NSView {
        let spacer = NSView()
        spacer.setContentHuggingPriority(NSLayoutConstraint.Priority(1), for: .horizontal)
        spacer.setContentCompressionResistancePriority(NSLayoutConstraint.Priority(1), for: .horizontal)
        return spacer
    }

    private func sectionTitle(_ text: String) -> NSView {
        makeLabel(text, font: .systemFont(ofSize: 11, weight: .semibold), color: .secondaryLabelColor)
    }

    /// Short facts about one item, side by side with a gap. A fact that does not fit starts a
    /// new line, so nothing is joined with separator characters or cut.
    private func metadataFlow(_ labels: [NSTextField], width: CGFloat, trailing: Bool = false) -> NSView {
        let gap: CGFloat = 14
        let lines = NSStackView()
        lines.orientation = .vertical
        lines.alignment = trailing ? .trailing : .leading
        lines.spacing = 1
        var line: [NSView] = []
        var used: CGFloat = 0
        func endLine() {
            guard !line.isEmpty else { return }
            let row = NSStackView(views: line)
            row.orientation = .horizontal
            row.alignment = .firstBaseline
            row.spacing = gap
            lines.addArrangedSubview(row)
            line = []
            used = 0
        }
        for label in labels {
            // 4 points cover the text field's own side padding.
            let needed = ceil(label.attributedStringValue.size().width) + 4
            if !line.isEmpty && used + gap + needed > width { endLine() }
            if needed > width {
                label.maximumNumberOfLines = 2
                label.lineBreakMode = .byWordWrapping
                label.preferredMaxLayoutWidth = width
            }
            used += (line.isEmpty ? 0 : gap) + needed
            line.append(label)
        }
        endLine()
        lines.translatesAutoresizingMaskIntoConstraints = false
        lines.widthAnchor.constraint(lessThanOrEqualToConstant: width).isActive = true
        return lines
    }

    private func button(_ model: CompanionButton) -> ActionButton {
        let b = ActionButton(title: model.title, target: self, action: #selector(buttonClicked(_:)))
        b.rowAction = model.action
        b.bezelStyle = .rounded
        b.isEnabled = model.enabled
        b.setContentHuggingPriority(.required, for: .horizontal)
        return b
    }

    /// Inset grouped card: `rows` stacked with hairline separators between them.
    private func groupedCard(_ rows: [NSView], width: CGFloat) -> NSView {
        let card = CardView()
        let inner = NSStackView()
        inner.orientation = .vertical
        inner.alignment = .leading
        inner.spacing = 10
        inner.translatesAutoresizingMaskIntoConstraints = false
        for (index, row) in rows.enumerated() {
            if index > 0 {
                let rule = NSBox()
                rule.boxType = .separator
                rule.translatesAutoresizingMaskIntoConstraints = false
                inner.addArrangedSubview(rule)
                rule.widthAnchor.constraint(equalToConstant: width - 28).isActive = true
            }
            inner.addArrangedSubview(row)
        }
        card.addSubview(inner)
        NSLayoutConstraint.activate([
            inner.leadingAnchor.constraint(equalTo: card.leadingAnchor, constant: 14),
            inner.trailingAnchor.constraint(equalTo: card.trailingAnchor, constant: -14),
            inner.topAnchor.constraint(equalTo: card.topAnchor, constant: 10),
            inner.bottomAnchor.constraint(equalTo: card.bottomAnchor, constant: -10),
        ])
        return fixedWidth(card, width)
    }

    private func fillOverview(_ stack: NSStackView, _ overview: CompanionOverview, width: CGFloat) {
        let model = overview.popover
        let rowWidth = width - 28

        if let finishSetup = model.finishSetupLine, !finishSetup.isEmpty {
            let setupRow = PopoverRow(
                title: finishSetup,
                detail: "Pick up where you left off in Browxai setup.",
                state: .off,
                actionTitle: "Continue",
                action: .resumeOnboarding,
                actionEnabled: true
            )
            stack.addArrangedSubview(
                groupedCard(
                    [makeComponentRow(setupRow, width: rowWidth, target: self, action: #selector(buttonClicked(_:)))],
                    width: width))
        }

        let mark = NSImageView(image: makeBrowxaiMarkTemplateImage(pointSize: 44))
        mark.contentTintColor = popoverHealthTint(model.health)
        mark.translatesAutoresizingMaskIntoConstraints = false
        mark.widthAnchor.constraint(equalToConstant: 44).isActive = true
        mark.heightAnchor.constraint(equalToConstant: 44).isActive = true
        let headline = makeLabel(
            model.headline, font: .systemFont(ofSize: 20, weight: .semibold), color: .labelColor)
        let subline = makeLabel(
            model.subline, font: .systemFont(ofSize: 13), color: .secondaryLabelColor, lines: 2)
        let texts = NSStackView(views: [headline, subline])
        texts.orientation = .vertical
        texts.alignment = .leading
        texts.spacing = 2
        let toggle = NSSwitch()
        toggle.state = model.serviceOn ? .on : .off
        toggle.isEnabled = model.serviceToggleEnabled
        toggle.target = self
        toggle.action = #selector(switchChanged(_:))
        let header = NSStackView(views: [mark, texts, spacerView(), toggle])
        header.orientation = .horizontal
        header.alignment = .centerY
        header.spacing = 14
        stack.addArrangedSubview(fixedWidth(header, width))

        stack.addArrangedSubview(sectionTitle("Components"))
        stack.addArrangedSubview(
            groupedCard(
                model.rows.map {
                    makeComponentRow($0, width: rowWidth, target: self, action: #selector(buttonClicked(_:)))
                }, width: width))

        stack.addArrangedSubview(sectionTitle("Details"))
        var detailRows: [NSView] = []
        for detail in overview.details {
            let label = makeLabel(detail.label, font: .systemFont(ofSize: 12), color: .secondaryLabelColor)
            label.setContentHuggingPriority(.required, for: .horizontal)
            label.translatesAutoresizingMaskIntoConstraints = false
            label.widthAnchor.constraint(equalToConstant: 70).isActive = true
            let value = makeLabel(detail.value, font: .systemFont(ofSize: 12), color: .labelColor)
            value.lineBreakMode = .byTruncatingMiddle
            var views: [NSView] = [label, value, spacerView()]
            if let title = detail.actionTitle {
                let copy = button(CompanionButton(title: title, action: detail.action, enabled: true))
                copy.controlSize = .small
                views.append(copy)
            }
            let row = NSStackView(views: views)
            row.orientation = .horizontal
            row.alignment = .centerY
            row.spacing = 8
            detailRows.append(fixedWidth(row, rowWidth))
        }
        stack.addArrangedSubview(groupedCard(detailRows, width: width))

        if !overview.buttons.isEmpty {
            let row = NSStackView(views: overview.buttons.map { button($0) })
            row.orientation = .horizontal
            row.spacing = 8
            stack.addArrangedSubview(row)
        }
    }

    private func fillPermissions(_ stack: NSStackView, _ cards: [PermissionCard], width: CGFloat) {
        stack.addArrangedSubview(
            makeLabel("Permissions", font: .systemFont(ofSize: 20, weight: .semibold), color: .labelColor))
        let intro = makeLabel(
            "macOS asks the Browxai desktop helper for these. Browxai only uses them when you connect an AI tool.",
            font: .systemFont(ofSize: 13), color: .secondaryLabelColor, lines: 3)
        intro.preferredMaxLayoutWidth = width
        stack.addArrangedSubview(fixedWidth(intro, width))

        for card in cards {
            let box = CardView()
            let dot = NSView()
            dot.wantsLayer = true
            dot.layer?.cornerRadius = 4
            dot.layer?.backgroundColor = popoverStateColor(card.state).cgColor
            dot.translatesAutoresizingMaskIntoConstraints = false
            dot.widthAnchor.constraint(equalToConstant: 8).isActive = true
            dot.heightAnchor.constraint(equalToConstant: 8).isActive = true

            let title = makeLabel(card.title, font: .systemFont(ofSize: 14, weight: .medium), color: .labelColor)
            let blurb = makeLabel(card.blurb, font: .systemFont(ofSize: 12), color: .secondaryLabelColor, lines: 2)
            let state = makeLabel(card.stateText, font: .systemFont(ofSize: 12), color: .labelColor)
            let texts = NSStackView(views: [title, blurb, state])
            texts.orientation = .vertical
            texts.alignment = .leading
            texts.spacing = 3

            let buttons = NSStackView(views: card.buttons.map { button($0) })
            buttons.orientation = .vertical
            buttons.alignment = .trailing
            buttons.spacing = 6

            let row = NSStackView(views: [dot, texts, spacerView(), buttons])
            row.orientation = .horizontal
            row.alignment = .centerY
            row.spacing = 12
            row.translatesAutoresizingMaskIntoConstraints = false
            box.addSubview(row)
            NSLayoutConstraint.activate([
                row.leadingAnchor.constraint(equalTo: box.leadingAnchor, constant: 14),
                row.trailingAnchor.constraint(equalTo: box.trailingAnchor, constant: -14),
                row.topAnchor.constraint(equalTo: box.topAnchor, constant: 12),
                row.bottomAnchor.constraint(equalTo: box.bottomAnchor, constant: -12),
            ])
            stack.addArrangedSubview(fixedWidth(box, width))
        }
    }

    private func paneTitle(_ text: String) -> NSView {
        makeLabel(text, font: .systemFont(ofSize: 20, weight: .semibold), color: .labelColor)
    }

    private func mcpClientRow(_ card: McpClientCard, width: CGFloat) -> NSView {
        let dot = NSView()
        dot.wantsLayer = true
        dot.layer?.cornerRadius = 4
        dot.layer?.backgroundColor = popoverStateColor(card.state).cgColor
        dot.translatesAutoresizingMaskIntoConstraints = false
        dot.widthAnchor.constraint(equalToConstant: 8).isActive = true
        dot.heightAnchor.constraint(equalToConstant: 8).isActive = true
        let title = makeLabel(card.title, font: .systemFont(ofSize: 13, weight: .medium), color: .labelColor)
        let headline = makeLabel(card.headline, font: .systemFont(ofSize: 12), color: .labelColor)
        let detail = makeLabel(card.detail, font: .systemFont(ofSize: 11), color: .secondaryLabelColor, lines: 3)
        let texts = NSStackView(views: [title, headline, detail])
        texts.orientation = .vertical
        texts.alignment = .leading
        texts.spacing = 1
        var views: [NSView] = [dot, texts, spacerView()]
        for model in card.buttons {
            let b = ActionButton(title: model.title, target: self, action: #selector(buttonClicked(_:)))
            b.rowAction = model.action
            b.bezelStyle = .rounded
            b.controlSize = .small
            b.isEnabled = model.enabled
            b.setContentHuggingPriority(.required, for: .horizontal)
            views.append(b)
        }
        let row = NSStackView(views: views)
        row.orientation = .horizontal
        row.alignment = .centerY
        row.spacing = 10
        return fixedWidth(row, width)
    }

    private func fillMcpClients(
        _ stack: NSStackView, _ cards: [McpClientCard], _ snippets: [McpSnippet], width: CGFloat
    ) {
        stack.addArrangedSubview(paneTitle("MCP Clients"))
        let intro = makeLabel(
            "Connect Browxai to your AI tools in one click. Nothing changes until you confirm, and only the browxai entry is touched.",
            font: .systemFont(ofSize: 13), color: .secondaryLabelColor, lines: 3)
        intro.preferredMaxLayoutWidth = width
        stack.addArrangedSubview(fixedWidth(intro, width))

        stack.addArrangedSubview(sectionTitle("Connect"))
        stack.addArrangedSubview(
            groupedCard(cards.map { mcpClientRow($0, width: width - 28) }, width: width))
        let footer = makeLabel(mcpClientsFooter, font: .systemFont(ofSize: 11), color: .secondaryLabelColor, lines: 4)
        footer.preferredMaxLayoutWidth = width
        stack.addArrangedSubview(fixedWidth(footer, width))

        // Manual setup: open by default only when no client was found.
        let anyInstalled = cards.contains { $0.state != .off }
        let expanded = manualExpanded ?? !anyInstalled
        let toggle = NSButton(title: "", target: self, action: #selector(manualToggled(_:)))
        toggle.setButtonType(.pushOnPushOff)
        toggle.bezelStyle = .disclosure
        toggle.state = expanded ? .on : .off
        let toggleLabel = NSButton(title: "Manual setup", target: self, action: #selector(manualToggled(_:)))
        toggleLabel.isBordered = false
        toggleLabel.font = .systemFont(ofSize: 11, weight: .semibold)
        toggleLabel.contentTintColor = .secondaryLabelColor
        let toggleRow = NSStackView(views: [toggle, toggleLabel])
        toggleRow.orientation = .horizontal
        toggleRow.spacing = 2
        stack.addArrangedSubview(toggleRow)
        guard expanded else { return }

        let note = makeLabel(
            "Copy a snippet and paste it where your client keeps its MCP servers, then restart the client.",
            font: .systemFont(ofSize: 12), color: .secondaryLabelColor, lines: 3)
        note.preferredMaxLayoutWidth = width
        stack.addArrangedSubview(fixedWidth(note, width))
        for snippet in snippets {
            let title = makeLabel(snippet.title, font: .systemFont(ofSize: 13, weight: .medium), color: .labelColor)
            let subtitle = makeLabel(
                snippet.subtitle, font: .systemFont(ofSize: 11), color: .secondaryLabelColor, lines: 2)
            let texts = NSStackView(views: [title, subtitle])
            texts.orientation = .vertical
            texts.alignment = .leading
            texts.spacing = 1
            let copy = button(CompanionButton(title: "Copy", action: .copyText(snippet.text), enabled: true))
            copy.controlSize = .small
            let header = NSStackView(views: [texts, spacerView(), copy])
            header.orientation = .horizontal
            header.alignment = .centerY
            stack.addArrangedSubview(fixedWidth(header, width))

            let code = makeLabel(
                snippet.text, font: .monospacedSystemFont(ofSize: 11, weight: .regular),
                color: .labelColor, lines: 8)
            code.lineBreakMode = .byCharWrapping
            code.isSelectable = true
            code.preferredMaxLayoutWidth = width - 24
            let card = CardView()
            code.translatesAutoresizingMaskIntoConstraints = false
            card.addSubview(code)
            NSLayoutConstraint.activate([
                code.leadingAnchor.constraint(equalTo: card.leadingAnchor, constant: 12),
                code.trailingAnchor.constraint(equalTo: card.trailingAnchor, constant: -12),
                code.topAnchor.constraint(equalTo: card.topAnchor, constant: 10),
                code.bottomAnchor.constraint(equalTo: card.bottomAnchor, constant: -10),
            ])
            stack.addArrangedSubview(fixedWidth(card, width))
        }
    }

    private func fillSettings(_ stack: NSStackView, _ settings: CompanionSettings, width: CGFloat) {
        stack.addArrangedSubview(paneTitle("Settings"))
        if let updates = settings.updates {
            stack.addArrangedSubview(sectionTitle("Updates"))
            stack.addArrangedSubview(groupedCard(
                makeUpdateSectionRows(
                    updates, width: width - 28, target: self, buttonAction: #selector(buttonClicked(_:)),
                    switchAction: #selector(capabilitySwitchChanged(_:))),
                width: width))
            stack.addArrangedSubview(sectionTitle("General"))
        }
        if let row = settings.loginRow {
            stack.addArrangedSubview(
                groupedCard(
                    [makeComponentRow(row, width: width - 28, target: self, action: #selector(buttonClicked(_:)))],
                    width: width))
        }
        stack.addArrangedSubview(sectionTitle("More"))
        let chunks = stride(from: 0, to: settings.buttons.count, by: 2).map {
            Array(settings.buttons[$0..<min($0 + 2, settings.buttons.count)])
        }
        for chunk in chunks {
            let row = NSStackView(views: chunk.map { button($0) })
            row.orientation = .horizontal
            row.spacing = 8
            stack.addArrangedSubview(row)
        }
        let note = makeLabel(
            "Copy diagnostics puts versions and component states on the clipboard for a bug report. It holds no page content and no tokens.",
            font: .systemFont(ofSize: 11), color: .secondaryLabelColor, lines: 3)
        note.preferredMaxLayoutWidth = width
        stack.addArrangedSubview(fixedWidth(note, width))
    }

    // MARK: - Capabilities pane

    private func stateDot(_ state: PopoverRowState) -> NSView {
        let dot = NSView()
        dot.wantsLayer = true
        dot.layer?.cornerRadius = 4
        dot.layer?.backgroundColor = popoverStateColor(state).cgColor
        dot.translatesAutoresizingMaskIntoConstraints = false
        dot.widthAnchor.constraint(equalToConstant: 8).isActive = true
        dot.heightAnchor.constraint(equalToConstant: 8).isActive = true
        return dot
    }

    private func wrapped(_ text: String, size: CGFloat, color: NSColor, width: CGFloat, lines: Int = 6) -> NSTextField {
        let label = makeLabel(text, font: .systemFont(ofSize: size), color: color, lines: lines)
        label.preferredMaxLayoutWidth = width
        return label
    }

    /// Dot, title and detail on the left; `trailing` controls on the right.
    private func capabilityRow(
        state: PopoverRowState, title: String, detail: String, trailing: [NSView], width: CGFloat
    ) -> NSView {
        let textWidth = max(160, width - 30 - CGFloat(trailing.count) * 110)
        let name = makeLabel(title, font: .systemFont(ofSize: 13, weight: .medium), color: .labelColor)
        let info = wrapped(detail, size: 11, color: .secondaryLabelColor, width: textWidth)
        let texts = NSStackView(views: [name, info])
        texts.orientation = .vertical
        texts.alignment = .leading
        texts.spacing = 1
        let row = NSStackView(views: [stateDot(state), texts, spacerView()] + trailing)
        row.orientation = .horizontal
        row.alignment = .centerY
        row.spacing = 10
        return fixedWidth(row, width)
    }

    private func smallButton(_ model: CompanionButton) -> ActionButton {
        let b = button(model)
        b.controlSize = .small
        return b
    }

    private func fillCapabilities(_ stack: NSStackView, _ pane: CapabilityPane, width: CGFloat) {
        let rowWidth = width - 28
        stack.addArrangedSubview(paneTitle("Capabilities"))
        stack.addArrangedSubview(fixedWidth(wrapped(
            "Choose what agents connected to Browxai can do and which desktop apps they can reach. Every change asks you first and keeps a backup of the file it edits.",
            size: 13, color: .secondaryLabelColor, width: width, lines: 3), width))

        if let result = pane.result {
            stack.addArrangedSubview(groupedCard([
                capabilityRow(
                    state: result.state, title: "Last change", detail: result.line,
                    trailing: result.button.map { [smallButton($0)] } ?? [], width: rowWidth),
            ], width: width))
        }

        var sourceRows: [NSView] = []
        for source in pane.sources {
            let label = makeLabel(source.label, font: .systemFont(ofSize: 12), color: .secondaryLabelColor)
            label.translatesAutoresizingMaskIntoConstraints = false
            label.widthAnchor.constraint(equalToConstant: 60).isActive = true
            let value = wrapped(source.value, size: 12, color: .labelColor, width: rowWidth - 70, lines: 3)
            let row = NSStackView(views: [label, value, spacerView()])
            row.orientation = .horizontal
            row.alignment = .firstBaseline
            row.spacing = 8
            sourceRows.append(fixedWidth(row, rowWidth))
        }
        stack.addArrangedSubview(groupedCard(sourceRows, width: width))

        if !pane.notices.isEmpty {
            stack.addArrangedSubview(groupedCard(pane.notices.map { notice in
                let row = NSStackView(views: [stateDot(.warning), wrapped(notice, size: 12, color: .labelColor, width: rowWidth - 20)])
                row.orientation = .horizontal
                row.alignment = .centerY
                row.spacing = 10
                return fixedWidth(row, rowWidth)
            }, width: width))
        }

        for group in pane.groups {
            stack.addArrangedSubview(sectionTitle(group.title))
            stack.addArrangedSubview(fixedWidth(wrapped(group.blurb, size: 11, color: .secondaryLabelColor, width: width, lines: 4), width))
            stack.addArrangedSubview(groupedCard(group.rows.map { model in
                var trailing: [NSView] = []
                if let toggle = model.toggle {
                    let control = ActionSwitch()
                    control.state = toggle.isOn ? .on : .off
                    control.isEnabled = toggle.enabled
                    control.rowAction = toggle.action
                    control.target = self
                    control.action = #selector(capabilitySwitchChanged(_:))
                    control.setAccessibilityLabel(model.name)
                    trailing.append(control)
                }
                return capabilityRow(state: model.state, title: model.name, detail: model.detail, trailing: trailing, width: rowWidth)
            }, width: width))
        }

        stack.addArrangedSubview(sectionTitle("Saved config"))
        let saved = pane.saved
        stack.addArrangedSubview(groupedCard([
            capabilityRow(
                state: saved.state, title: saved.headline, detail: saved.detail,
                trailing: saved.button.map { [smallButton($0)] } ?? [], width: rowWidth),
        ], width: width))

        stack.addArrangedSubview(sectionTitle("Desktop apps"))
        if let lists = lastDesktopLists {
            fillDesktopLists(stack, lists, reload: pane.reload, width: width)
        } else {
            let desktop = pane.desktop
            stack.addArrangedSubview(fixedWidth(wrapped(desktop.intro, size: 11, color: .secondaryLabelColor, width: width, lines: 3), width))
            for note in desktop.notes {
                stack.addArrangedSubview(fixedWidth(wrapped(note, size: 12, color: .labelColor, width: width, lines: 3), width))
            }
            if !desktop.rows.isEmpty {
                stack.addArrangedSubview(groupedCard(desktop.rows.map { row in
                    capabilityRow(
                        state: row.state, title: row.bundleId, detail: row.detail,
                        trailing: row.buttons.map { smallButton($0) }, width: rowWidth)
                }, width: width))
            }
            let actions = NSStackView(views: [button(desktop.addButton), button(pane.reload)])
            actions.orientation = .horizontal
            actions.spacing = 8
            stack.addArrangedSubview(actions)
        }

        for line in pane.footer {
            stack.addArrangedSubview(fixedWidth(wrapped(line, size: 11, color: .secondaryLabelColor, width: width, lines: 4), width))
        }
    }

    private func desktopAppIconView(path: String?) -> NSImageView {
        let iconView = NSImageView()
        let img: NSImage
        if let p = path, !p.isEmpty {
            img = NSWorkspace.shared.icon(forFile: p)
        } else {
            img = NSImage(systemSymbolName: "app", accessibilityDescription: nil) ?? NSImage()
        }
        img.size = NSSize(width: 24, height: 24)
        iconView.image = img
        iconView.translatesAutoresizingMaskIntoConstraints = false
        iconView.widthAnchor.constraint(equalToConstant: 24).isActive = true
        iconView.heightAnchor.constraint(equalToConstant: 24).isActive = true
        return iconView
    }

    private func desktopListSearchField(
        value: String, placeholder: String, action: Selector, width: CGFloat
    ) -> NSSearchField {
        let field = NSSearchField()
        field.stringValue = value
        field.placeholderString = placeholder
        field.sendsWholeSearchString = true
        field.target = self
        field.action = action
        field.translatesAutoresizingMaskIntoConstraints = false
        field.widthAnchor.constraint(equalToConstant: min(220, width)).isActive = true
        return field
    }

    private func desktopListsRowView(
        iconPath: String?,
        title: String,
        facts: [String],
        trailing: [NSView],
        width: CGFloat
    ) -> NSView {
        let textWidth = max(140, width - 44 - CGFloat(trailing.count) * 90)
        let titleLabel = makeLabel(title, font: .systemFont(ofSize: 13, weight: .medium), color: .labelColor)
        var textViews: [NSView] = [titleLabel]
        let factLabels = facts.filter { !$0.isEmpty }.map {
            makeLabel($0, font: .systemFont(ofSize: 11), color: .secondaryLabelColor)
        }
        if !factLabels.isEmpty { textViews.append(metadataFlow(factLabels, width: textWidth)) }
        let texts = NSStackView(views: textViews)
        texts.orientation = .vertical
        texts.alignment = .leading
        texts.spacing = 1
        let row = NSStackView(views: [desktopAppIconView(path: iconPath), texts, spacerView()] + trailing)
        row.orientation = .horizontal
        row.alignment = .centerY
        row.spacing = 10
        return fixedWidth(row, width)
    }

    private func fillDesktopLists(
        _ stack: NSStackView,
        _ lists: DesktopListsPane,
        reload: CompanionButton,
        width: CGFloat
    ) {
        let rowWidth = width - 28

        if let banner = lists.sealBanner {
            let reviewBtn = smallButton(
                CompanionButton(title: banner.buttonTitle, action: banner.action, enabled: true))
            stack.addArrangedSubview(groupedCard([
                capabilityRow(
                    state: .warning, title: banner.title, detail: banner.body,
                    trailing: [reviewBtn], width: rowWidth),
            ], width: width))
        }

        if let notice = lists.liveNotice {
            let row = NSStackView(views: [
                stateDot(.warning),
                wrapped(notice, size: 12, color: .labelColor, width: rowWidth - 20, lines: 3),
            ])
            row.orientation = .horizontal
            row.alignment = .centerY
            row.spacing = 10
            stack.addArrangedSubview(groupedCard([fixedWidth(row, rowWidth)], width: width))
        }

        // Permanent Allow list
        let allowHeader = NSStackView(views: [
            makeLabel(lists.allowTitle, font: .systemFont(ofSize: 13, weight: .semibold), color: .labelColor),
            spacerView(),
            desktopListSearchField(
                value: lists.allowSearch, placeholder: lists.searchPlaceholder,
                action: #selector(allowSearchChanged(_:)), width: width),
        ])
        allowHeader.orientation = .horizontal
        allowHeader.alignment = .centerY
        stack.addArrangedSubview(fixedWidth(allowHeader, width))
        stack.addArrangedSubview(fixedWidth(
            wrapped(lists.allowSubtitle, size: 11, color: .secondaryLabelColor, width: width, lines: 3), width))
        stack.addArrangedSubview(fixedWidth(
            wrapped(lists.allowRuleText, size: 11, color: .secondaryLabelColor, width: width, lines: 3), width))

        if lists.allowRows.isEmpty {
            let emptyText = lists.totalAllowCount == 0
                ? lists.allowEmptyText
                : lists.searchNoMatchesText
            stack.addArrangedSubview(groupedCard([
                fixedWidth(wrapped(emptyText, size: 12, color: .secondaryLabelColor, width: rowWidth, lines: 3), rowWidth),
            ], width: width))
        } else {
            stack.addArrangedSubview(groupedCard(lists.allowRows.map { row in
                var meta: [String] = []
                if let signer = row.signerLine { meta.append(signer) }
                if let riskTag = row.riskTag { meta.append(riskTag) }
                if let stillAsksTag = row.stillAsksTag { meta.append(stillAsksTag) }
                if let envTag = row.envTag { meta.append(envTag) }
                if let conflictTag = row.conflictTag { meta.append(conflictTag) }
                if let needsVerifyTag = row.needsVerifyTag { meta.append(needsVerifyTag) }
                meta.append(row.lastUsedText)
                return desktopListsRowView(
                    iconPath: row.iconPath,
                    title: row.displayName,
                    facts: meta,
                    trailing: row.removeButton.map { [smallButton($0)] } ?? [],
                    width: rowWidth)
            }, width: width))
        }

        let allowActions = NSStackView(views: [
            button(lists.addAllowButton),
            button(lists.revokeAllButton),
            button(reload),
        ])
        allowActions.orientation = .horizontal
        allowActions.spacing = 8
        stack.addArrangedSubview(allowActions)

        // Permaban list
        let banHeader = NSStackView(views: [
            makeLabel(lists.banTitle, font: .systemFont(ofSize: 13, weight: .semibold), color: .labelColor),
            spacerView(),
            desktopListSearchField(
                value: lists.banSearch, placeholder: lists.searchPlaceholder,
                action: #selector(banSearchChanged(_:)), width: width),
        ])
        banHeader.orientation = .horizontal
        banHeader.alignment = .centerY
        stack.addArrangedSubview(fixedWidth(banHeader, width))
        stack.addArrangedSubview(fixedWidth(
            wrapped(lists.banSubtitle, size: 11, color: .secondaryLabelColor, width: width, lines: 3), width))

        if lists.banRows.isEmpty {
            let emptyText = lists.totalBanCount == 0
                ? lists.banEmptyText
                : lists.searchNoMatchesText
            stack.addArrangedSubview(groupedCard([
                fixedWidth(wrapped(emptyText, size: 12, color: .secondaryLabelColor, width: rowWidth, lines: 3), rowWidth),
            ], width: width))
        } else {
            stack.addArrangedSubview(groupedCard(lists.banRows.map { row in
                var meta: [String] = [row.detail]
                if let envTag = row.envTag { meta.append(envTag) }
                return desktopListsRowView(
                    iconPath: row.iconPath,
                    title: row.displayName,
                    facts: meta,
                    trailing: row.removeButton.map { [smallButton($0)] } ?? [],
                    width: rowWidth)
            }, width: width))
        }

        let banActions = NSStackView(views: [button(lists.addBanButton)])
        banActions.orientation = .horizontal
        banActions.spacing = 8
        stack.addArrangedSubview(banActions)

        // Built-in bans: ONE summary line with no rows and no controls (RFC 0025 section 8).
        stack.addArrangedSubview(fixedWidth(
            wrapped(lists.builtInBanSummary, size: 11, color: .secondaryLabelColor, width: width, lines: 3), width))
    }

    // MARK: - Advanced pane (read-only, RFC 0023 section 5.5)

    private func advancedMetaRow(label: String, value: String, width: CGFloat) -> NSView {
        let key = makeLabel(label, font: .systemFont(ofSize: 12), color: .secondaryLabelColor)
        key.translatesAutoresizingMaskIntoConstraints = false
        key.widthAnchor.constraint(equalToConstant: 96).isActive = true
        let val = wrapped(value, size: 12, color: .labelColor, width: max(140, width - 106), lines: 3)
        let row = NSStackView(views: [key, val, spacerView()])
        row.orientation = .horizontal
        row.alignment = .firstBaseline
        row.spacing = 8
        return fixedWidth(row, width)
    }

    private func advancedSettingRowView(_ model: AdvancedSettingRow, width: CGFloat) -> NSView {
        let dotState: PopoverRowState
        if model.isWarning || model.pending || model.containsCredentials {
            dotState = .warning
        } else if model.source == .unknown || model.source == .appEnvironment {
            dotState = .unknown
        } else if model.source == .default {
            dotState = .off
        } else {
            dotState = .ok
        }

        var tags: [String] = [model.sourceLabel]
        if model.hardLineRule != nil {
            tags.append("read-only")
        }
        if model.containsCredentials {
            tags.append("contains credentials")
        }
        if model.pending {
            tags.append("pending restart")
        }

        let name = makeLabel(model.title, font: .systemFont(ofSize: 13, weight: .medium), color: .labelColor)
        let keyName = model.envName ?? model.configKey ?? model.id
        let keyLabel = makeLabel(
            keyName, font: .monospacedSystemFont(ofSize: 10, weight: .regular), color: .secondaryLabelColor)
        let tagLabels = tags.map { makeLabel($0, font: .systemFont(ofSize: 10), color: .secondaryLabelColor) }
        let subtitle = metadataFlow([keyLabel] + tagLabels, width: max(140, width - 160))

        var leftViews: [NSView] = [name, subtitle]
        if let reason = model.hardLineReason, model.isHardLine {
            let reasonLabel = wrapped(reason, size: 11, color: .secondaryLabelColor, width: max(140, width - 160), lines: 2)
            leftViews.append(reasonLabel)
        }
        let texts = NSStackView(views: leftViews)
        texts.orientation = .vertical
        texts.alignment = .leading
        texts.spacing = 2

        let valueLabel = makeLabel(
            model.displayValue,
            font: .monospacedSystemFont(ofSize: 11, weight: .regular),
            color: model.isWarning ? .systemOrange : .labelColor,
            lines: 2)
        valueLabel.alignment = .right
        valueLabel.lineBreakMode = .byTruncatingMiddle
        valueLabel.preferredMaxLayoutWidth = 140
        valueLabel.setContentHuggingPriority(.required, for: .horizontal)

        let row = NSStackView(views: [stateDot(dotState), texts, spacerView(), valueLabel])
        row.orientation = .horizontal
        row.alignment = .centerY
        row.spacing = 10
        return fixedWidth(row, width)
    }

    private func fillAdvanced(_ stack: NSStackView, _ pane: AdvancedPane, width: CGFloat) {
        let rowWidth = width - 28
        stack.addArrangedSubview(paneTitle("Advanced"))
        stack.addArrangedSubview(fixedWidth(wrapped(
            "Read-only view of the effective settings the Browxai service started with, plus saved config overrides. Secret and secret-adjacent settings show only whether they are set.",
            size: 13, color: .secondaryLabelColor, width: width, lines: 3), width))

        let header = pane.header
        var metaRows: [NSView] = [
            advancedMetaRow(label: "Settings file", value: header.settingsFilePath, width: rowWidth),
            advancedMetaRow(label: "Version", value: header.settingsVersion, width: rowWidth),
            advancedMetaRow(label: "Last write", value: header.lastWrite, width: rowWidth),
            advancedMetaRow(label: "Last handoff", value: header.handoffSummary, width: rowWidth),
        ]
        if let recordedAt = header.recordedAt {
            let pidNote = header.daemonPid.map { " (PID \($0))" } ?? ""
            metaRows.append(advancedMetaRow(label: "Recorded", value: recordedAt + pidNote, width: rowWidth))
        }
        if header.isStale {
            let liveNote = header.runningDaemonPid.map { "Running service PID \($0) differs from recorded start." }
                ?? "Record does not match the running service."
            metaRows.append(advancedMetaRow(label: "Status", value: "Out of date. " + liveNote, width: rowWidth))
        }
        if header.pendingCount > 0 {
            let plural = header.pendingCount == 1 ? "1 setting differs from what the service started with." : "\(header.pendingCount) settings differ from what the service started with."
            metaRows.append(advancedMetaRow(label: "Pending", value: plural + " Restart the service to apply.", width: rowWidth))
        }
        stack.addArrangedSubview(groupedCard(metaRows, width: width))

        let reloadRow = NSStackView(views: [
            button(CompanionButton(title: "Reload", action: .reloadAdvanced, enabled: true)),
        ])
        reloadRow.orientation = .horizontal
        reloadRow.spacing = 8
        stack.addArrangedSubview(reloadRow)

        if !pane.notices.isEmpty {
            stack.addArrangedSubview(groupedCard(pane.notices.map { notice in
                let row = NSStackView(views: [stateDot(.warning), wrapped(notice, size: 12, color: .labelColor, width: rowWidth - 20)])
                row.orientation = .horizontal
                row.alignment = .centerY
                row.spacing = 10
                return fixedWidth(row, rowWidth)
            }, width: width))
        }

        let hardLines = pane.hardLineRows
        if !hardLines.isEmpty {
            stack.addArrangedSubview(sectionTitle("Read-only settings"))
            stack.addArrangedSubview(
                groupedCard(hardLines.map { advancedSettingRowView($0, width: rowWidth) }, width: width))
        }

        let settable = pane.settableRows
        if !settable.isEmpty {
            stack.addArrangedSubview(sectionTitle("Effective settings"))
            stack.addArrangedSubview(
                groupedCard(settable.map { advancedSettingRowView($0, width: rowWidth) }, width: width))
        }
    }

    // MARK: - Approvals and Sites panes (RFC 0023 Slice S7)

    private func settingsPaneNoticesCard(_ notices: [String], width: CGFloat) -> NSView {
        let rowWidth = width - 28
        return groupedCard(notices.map { notice in
            let row = NSStackView(views: [
                stateDot(.warning),
                wrapped(notice, size: 12, color: .labelColor, width: rowWidth - 20, lines: 4),
            ])
            row.orientation = .horizontal
            row.alignment = .centerY
            row.spacing = 10
            return fixedWidth(row, rowWidth)
        }, width: width)
    }

    private func fillApprovals(_ stack: NSStackView, _ pane: ApprovalsPane, width: CGFloat) {
        let rowWidth = width - 28
        stack.addArrangedSubview(paneTitle(pane.title))
        stack.addArrangedSubview(fixedWidth(
            wrapped(pane.intro, size: 13, color: .secondaryLabelColor, width: width, lines: 4), width))

        if !pane.notices.isEmpty {
            stack.addArrangedSubview(settingsPaneNoticesCard(pane.notices, width: width))
        }

        let metaLine = settingFacts(
            sourceLabel: pane.sourceLabel, unusualFormatTag: pane.unusualFormatTag,
            pendingRestart: pane.pendingRestart, pendingLabel: pane.pendingLabel,
            width: rowWidth * 0.6, trailing: false)
        var headerViews: [NSView] = [metaLine, spacerView()]
        if let resetBtn = pane.resetButton {
            headerViews.append(smallButton(resetBtn))
        }
        headerViews.append(smallButton(pane.reloadButton))
        let headerRow = NSStackView(views: headerViews)
        headerRow.orientation = .horizontal
        headerRow.alignment = .centerY
        headerRow.spacing = 8
        stack.addArrangedSubview(groupedCard([fixedWidth(headerRow, rowWidth)], width: width))

        stack.addArrangedSubview(sectionTitle(pane.sectionTitle))
        stack.addArrangedSubview(groupedCard(pane.rows.map { model in
            let control = ActionSwitch()
            control.state = model.isOn ? .on : .off
            control.isEnabled = model.enabled
            control.rowAction = model.toggleAction
            control.target = self
            control.action = #selector(capabilitySwitchChanged(_:))
            control.setAccessibilityLabel(model.title)
            let detail = "\(model.description) \(model.riskHint)"
            let dotState: PopoverRowState = model.isOn ? .ok : (model.isStricterWhenAbsent ? .ok : .warning)
            return capabilityRow(
                state: dotState,
                title: model.title,
                detail: detail,
                trailing: [control],
                width: rowWidth)
        }, width: width))
    }

    private func fillSites(_ stack: NSStackView, _ pane: SitesPane, width: CGFloat) {
        let rowWidth = width - 28
        stack.addArrangedSubview(paneTitle(pane.title))
        stack.addArrangedSubview(fixedWidth(
            wrapped(pane.intro, size: 13, color: .secondaryLabelColor, width: width, lines: 4), width))

        if !pane.notices.isEmpty {
            stack.addArrangedSubview(settingsPaneNoticesCard(pane.notices, width: width))
        }

        let topActions = NSStackView(views: [button(pane.reloadButton)])
        topActions.orientation = .horizontal
        topActions.spacing = 8
        stack.addArrangedSubview(topActions)

        for section in pane.sections {
            let headerRow = NSStackView(views: [
                makeLabel(section.title, font: .systemFont(ofSize: 13, weight: .semibold), color: .labelColor),
                spacerView(),
                settingFacts(
                    sourceLabel: section.sourceLabel, unusualFormatTag: section.unusualFormatTag,
                    pendingRestart: section.pendingRestart, pendingLabel: section.pendingLabel,
                    width: width * 0.6),
            ])
            headerRow.orientation = .horizontal
            headerRow.alignment = .centerY
            headerRow.spacing = 8
            stack.addArrangedSubview(fixedWidth(headerRow, width))

            stack.addArrangedSubview(fixedWidth(
                wrapped(section.description, size: 11, color: .secondaryLabelColor, width: width, lines: 3), width))

            if let invalidNotice = section.invalidInheritedNotice {
                stack.addArrangedSubview(settingsPaneNoticesCard([invalidNotice], width: width))
            }

            if section.rows.isEmpty {
                stack.addArrangedSubview(groupedCard([
                    fixedWidth(wrapped(section.emptyText, size: 12, color: .secondaryLabelColor, width: rowWidth, lines: 3), rowWidth),
                ], width: width))
            } else {
                stack.addArrangedSubview(groupedCard(section.rows.map { item in
                    let valLabel = makeLabel(
                        item.value,
                        font: .monospacedSystemFont(ofSize: 12, weight: .regular),
                        color: .labelColor,
                        lines: 2)
                    valLabel.lineBreakMode = .byTruncatingMiddle
                    valLabel.preferredMaxLayoutWidth = max(140, rowWidth - 110)
                    let row = NSStackView(views: [valLabel, spacerView(), smallButton(item.removeButton)])
                    row.orientation = .horizontal
                    row.alignment = .centerY
                    row.spacing = 8
                    return fixedWidth(row, rowWidth)
                }, width: width))
            }

            var buttons: [NSView] = [button(section.addButton)]
            if let resetBtn = section.resetButton {
                buttons.append(button(resetBtn))
            }
            let actionRow = NSStackView(views: buttons)
            actionRow.orientation = .horizontal
            actionRow.spacing = 8
            stack.addArrangedSubview(actionRow)
        }
    }

    // MARK: - Diagnostics and Tools panes (RFC 0023 S9 Tools, S11 Diagnostics)

    /// Where a setting's value comes from, plus its unusual-format and pending-restart notes.
    private func settingFacts(
        sourceLabel: String,
        unusualFormatTag: String?,
        pendingRestart: Bool,
        pendingLabel: String?,
        width: CGFloat,
        trailing: Bool = true
    ) -> NSView {
        let color: NSColor =
            (pendingRestart || unusualFormatTag != nil) ? .systemOrange : .secondaryLabelColor
        let labels = [sourceLabel, unusualFormatTag, pendingLabel].compactMap { $0 }.map {
            makeLabel($0, font: .systemFont(ofSize: 11), color: color)
        }
        return metadataFlow(labels, width: width, trailing: trailing)
    }

    private func fillDiagnostics(_ stack: NSStackView, _ pane: DiagnosticsPane, width: CGFloat) {
        let rowWidth = width - 28
        stack.addArrangedSubview(paneTitle(pane.title))
        stack.addArrangedSubview(fixedWidth(
            wrapped(pane.intro, size: 13, color: .secondaryLabelColor, width: width, lines: 4), width))

        if !pane.notices.isEmpty {
            stack.addArrangedSubview(settingsPaneNoticesCard(pane.notices, width: width))
        }

        let topActions = NSStackView(views: [button(pane.reloadButton)])
        topActions.orientation = .horizontal
        topActions.spacing = 8
        stack.addArrangedSubview(topActions)

        let ret = pane.retention
        let retHeader = NSStackView(views: [
            makeLabel(ret.title, font: .systemFont(ofSize: 13, weight: .semibold), color: .labelColor),
            spacerView(),
            settingFacts(
                sourceLabel: ret.sourceLabel,
                unusualFormatTag: ret.unusualFormatTag,
                pendingRestart: ret.pendingRestart,
                pendingLabel: ret.pendingLabel, width: width * 0.6),
        ])
        retHeader.orientation = .horizontal
        retHeader.alignment = .centerY
        retHeader.spacing = 8
        stack.addArrangedSubview(fixedWidth(retHeader, width))

        stack.addArrangedSubview(fixedWidth(
            wrapped(ret.description, size: 11, color: .secondaryLabelColor, width: width, lines: 3), width))

        if let invalidNotice = ret.invalidInheritedNotice {
            stack.addArrangedSubview(settingsPaneNoticesCard([invalidNotice], width: width))
        }

        var retTrailing: [NSView] = [smallButton(ret.changeButton)]
        if let resetBtn = ret.resetButton {
            retTrailing.append(smallButton(resetBtn))
        }
        let valueLabel = makeLabel(
            ret.formattedValue,
            font: .systemFont(ofSize: 13, weight: .medium),
            color: .labelColor)
        let retRow = NSStackView(views: [valueLabel, spacerView()] + retTrailing)
        retRow.orientation = .horizontal
        retRow.alignment = .centerY
        retRow.spacing = 8
        stack.addArrangedSubview(groupedCard([fixedWidth(retRow, rowWidth)], width: width))

        let log = pane.log
        stack.addArrangedSubview(sectionTitle(log.sectionTitle))
        stack.addArrangedSubview(fixedWidth(
            wrapped(log.description, size: 11, color: .secondaryLabelColor, width: width, lines: 3), width))

        let pathLabel = makeLabel(
            log.displayPath,
            font: .monospacedSystemFont(ofSize: 12, weight: .regular),
            color: .labelColor,
            lines: 2)
        pathLabel.lineBreakMode = .byTruncatingMiddle
        pathLabel.preferredMaxLayoutWidth = max(140, rowWidth - 180)
        let logRow = NSStackView(views: [
            pathLabel,
            spacerView(),
            smallButton(log.copyButton),
            smallButton(log.revealButton),
        ])
        logRow.orientation = .horizontal
        logRow.alignment = .centerY
        logRow.spacing = 8
        stack.addArrangedSubview(groupedCard([fixedWidth(logRow, rowWidth)], width: width))
    }

    private func toolsPickerCard(_ row: ToolsPickerRow, width: CGFloat) -> NSView {
        let rowWidth = width - 28
        let popup = ActionPopUpButton(frame: .zero, pullsDown: false)
        popup.optionActions = row.options.map(\.action)
        for opt in row.options {
            popup.addItem(withTitle: opt.title)
        }
        if let idx = row.options.firstIndex(where: { $0.value == row.selectedValue }) {
            popup.selectItem(at: idx)
        }
        popup.isEnabled = row.enabled
        popup.target = self
        popup.action = #selector(popUpChanged(_:))
        popup.setAccessibilityLabel(row.title)
        popup.setContentHuggingPriority(.required, for: .horizontal)

        var trailing: [NSView] = [popup]
        if let resetBtn = row.resetButton {
            trailing.append(smallButton(resetBtn))
        }
        let topRow = NSStackView(views: [
            makeLabel(row.title, font: .systemFont(ofSize: 13, weight: .medium), color: .labelColor),
            spacerView(),
        ] + trailing)
        topRow.orientation = .horizontal
        topRow.alignment = .centerY
        topRow.spacing = 8

        let metaRow = NSStackView(views: [
            wrapped(row.description, size: 11, color: .secondaryLabelColor, width: max(180, rowWidth - 160), lines: 3),
            spacerView(),
            settingFacts(
                sourceLabel: row.sourceLabel,
                unusualFormatTag: row.unusualFormatTag,
                pendingRestart: row.pendingRestart,
                pendingLabel: row.pendingLabel, width: 150),
        ])
        metaRow.orientation = .horizontal
        metaRow.alignment = .top
        metaRow.spacing = 8

        var rows: [NSView] = [fixedWidth(topRow, rowWidth), fixedWidth(metaRow, rowWidth)]
        if let invalidNotice = row.invalidInheritedNotice {
            let noticeRow = NSStackView(views: [
                stateDot(.warning),
                wrapped(invalidNotice, size: 11, color: .labelColor, width: rowWidth - 20, lines: 3),
            ])
            noticeRow.orientation = .horizontal
            noticeRow.alignment = .centerY
            noticeRow.spacing = 8
            rows.append(fixedWidth(noticeRow, rowWidth))
        }
        return groupedCard(rows, width: width)
    }

    private func fillTools(_ stack: NSStackView, _ pane: ToolsPane, width: CGFloat) {
        let rowWidth = width - 28
        stack.addArrangedSubview(paneTitle(pane.title))
        stack.addArrangedSubview(fixedWidth(
            wrapped(pane.intro, size: 13, color: .secondaryLabelColor, width: width, lines: 4), width))

        if !pane.notices.isEmpty {
            stack.addArrangedSubview(settingsPaneNoticesCard(pane.notices, width: width))
        }

        let topActions = NSStackView(views: [button(pane.reloadButton)])
        topActions.orientation = .horizontal
        topActions.spacing = 8
        stack.addArrangedSubview(topActions)

        stack.addArrangedSubview(sectionTitle(pane.listingSectionTitle))
        stack.addArrangedSubview(toolsPickerCard(pane.toolProfile, width: width))
        stack.addArrangedSubview(toolsPickerCard(pane.toolList, width: width))

        stack.addArrangedSubview(sectionTitle(pane.behaviorSectionTitle))
        let strict = pane.extractStrict
        let strictSwitch = ActionSwitch()
        strictSwitch.state = strict.isOn ? .on : .off
        strictSwitch.isEnabled = strict.enabled
        strictSwitch.rowAction = strict.toggleAction
        strictSwitch.target = self
        strictSwitch.action = #selector(capabilitySwitchChanged(_:))
        strictSwitch.setAccessibilityLabel(strict.title)
        var strictTrailing: [NSView] = [strictSwitch]
        if let resetBtn = strict.resetButton {
            strictTrailing.append(smallButton(resetBtn))
        }
        let strictTop = NSStackView(views: [
            makeLabel(strict.title, font: .systemFont(ofSize: 13, weight: .medium), color: .labelColor),
            spacerView(),
        ] + strictTrailing)
        strictTop.orientation = .horizontal
        strictTop.alignment = .centerY
        strictTop.spacing = 8
        let strictMeta = NSStackView(views: [
            wrapped(strict.description, size: 11, color: .secondaryLabelColor, width: max(180, rowWidth - 160), lines: 3),
            spacerView(),
            settingFacts(
                sourceLabel: strict.sourceLabel,
                unusualFormatTag: strict.unusualFormatTag,
                pendingRestart: strict.pendingRestart,
                pendingLabel: strict.pendingLabel, width: 150),
        ])
        strictMeta.orientation = .horizontal
        strictMeta.alignment = .top
        strictMeta.spacing = 8
        var strictRows: [NSView] = [fixedWidth(strictTop, rowWidth), fixedWidth(strictMeta, rowWidth)]
        if let invalidNotice = strict.invalidInheritedNotice {
            let noticeRow = NSStackView(views: [
                stateDot(.warning),
                wrapped(invalidNotice, size: 11, color: .labelColor, width: rowWidth - 20, lines: 3),
            ])
            noticeRow.orientation = .horizontal
            noticeRow.alignment = .centerY
            noticeRow.spacing = 8
            strictRows.append(fixedWidth(noticeRow, rowWidth))
        }
        stack.addArrangedSubview(groupedCard(strictRows, width: width))

        let plugins = pane.plugins
        let pluginsHeader = NSStackView(views: [
            makeLabel(plugins.title, font: .systemFont(ofSize: 13, weight: .semibold), color: .labelColor),
            spacerView(),
            settingFacts(
                sourceLabel: plugins.sourceLabel,
                unusualFormatTag: plugins.unusualFormatTag,
                pendingRestart: plugins.pendingRestart,
                pendingLabel: plugins.pendingLabel, width: width * 0.6),
        ])
        pluginsHeader.orientation = .horizontal
        pluginsHeader.alignment = .centerY
        pluginsHeader.spacing = 8
        stack.addArrangedSubview(fixedWidth(pluginsHeader, width))

        stack.addArrangedSubview(fixedWidth(
            wrapped(plugins.description, size: 11, color: .secondaryLabelColor, width: width, lines: 3), width))
        stack.addArrangedSubview(fixedWidth(
            wrapped(plugins.workspacePluginsNote, size: 11, color: .secondaryLabelColor, width: width, lines: 3), width))

        if let invalidNotice = plugins.invalidInheritedNotice {
            stack.addArrangedSubview(settingsPaneNoticesCard([invalidNotice], width: width))
        }

        if plugins.rows.isEmpty {
            stack.addArrangedSubview(groupedCard([
                fixedWidth(wrapped(plugins.emptyText, size: 12, color: .secondaryLabelColor, width: rowWidth, lines: 3), rowWidth),
            ], width: width))
        } else {
            stack.addArrangedSubview(groupedCard(plugins.rows.map { item in
                let nameLabel = makeLabel(
                    item.name,
                    font: .monospacedSystemFont(ofSize: 12, weight: .regular),
                    color: .labelColor,
                    lines: 2)
                nameLabel.lineBreakMode = .byTruncatingMiddle
                nameLabel.preferredMaxLayoutWidth = max(140, rowWidth - 110)
                let row = NSStackView(views: [nameLabel, spacerView(), smallButton(item.removeButton)])
                row.orientation = .horizontal
                row.alignment = .centerY
                row.spacing = 8
                return fixedWidth(row, rowWidth)
            }, width: width))
        }

        var pluginButtons: [NSView] = [button(plugins.addButton)]
        if let resetBtn = plugins.resetButton {
            pluginButtons.append(button(resetBtn))
        }
        let pluginActionRow = NSStackView(views: pluginButtons)
        pluginActionRow.orientation = .horizontal
        pluginActionRow.spacing = 8
        stack.addArrangedSubview(pluginActionRow)
    }
}

private final class ActionPopUpButton: NSPopUpButton {
    var optionActions: [MenuRow.Action] = []
}

/// Show the localized confirmation sheet for one Approvals or Sites change.
/// Cancel is always the first (default) button; returns true only on confirm.
func runSettingsPaneConfirmation(_ prepared: PreparedSettingsPaneWrite) -> Bool {
    let alert = NSAlert()
    alert.alertStyle = prepared.warns ? .warning : .informational
    alert.messageText = prepared.confirmation.title
    alert.informativeText = prepared.confirmation.paragraphs.joined(separator: "\n\n")
    alert.addButton(withTitle: prepared.confirmation.cancelLabel)
    alert.addButton(withTitle: prepared.confirmation.confirmLabel)
    NSApp.activate(ignoringOtherApps: true)
    return alert.runModal() == .alertSecondButtonReturn
}

/// Show a localized text-entry modal for adding an origin or extra URL scheme in Sites.
/// Returns the entered string when confirmed, or nil when cancelled.
func promptForSitesEntry(
    title: String,
    body: String,
    placeholder: String,
    initialValue: String = "",
    confirmLabel: String,
    cancelLabel: String
) -> String? {
    let alert = NSAlert()
    alert.messageText = title
    alert.informativeText = body
    alert.addButton(withTitle: cancelLabel)
    alert.addButton(withTitle: confirmLabel)
    let field = NSTextField(frame: NSRect(x: 0, y: 0, width: 320, height: 24))
    field.placeholderString = placeholder
    field.stringValue = initialValue
    alert.accessoryView = field
    NSApp.activate(ignoringOtherApps: true)
    guard alert.runModal() == .alertSecondButtonReturn else { return nil }
    return field.stringValue
}
