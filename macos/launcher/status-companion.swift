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
        // when the notes change), and the first lines sat beneath the toolbar.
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

        // Quiet result line at the bottom edge. Its room is always there, so a result moves nothing.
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
        NSLayoutConstraint.activate([
            scroll.topAnchor.constraint(equalTo: root.safeAreaLayoutGuide.topAnchor),
            scroll.leadingAnchor.constraint(equalTo: root.leadingAnchor),
            scroll.trailingAnchor.constraint(equalTo: root.trailingAnchor),
            scroll.bottomAnchor.constraint(equalTo: statusBar.topAnchor),
            statusBar.leadingAnchor.constraint(equalTo: root.leadingAnchor),
            statusBar.trailingAnchor.constraint(equalTo: root.trailingAnchor),
            statusBar.bottomAnchor.constraint(equalTo: root.bottomAnchor),
            statusBar.heightAnchor.constraint(equalToConstant: 28),
        ])
        statusBar.isHidden = true
        view = root
    }

    func setStatus(_ text: String?) {
        _ = view
        statusLabel.stringValue = text ?? ""
        statusLabel.toolTip = text
        statusBar.isHidden = (text ?? "").isEmpty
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
    private var advancedExpanded = false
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
    /// A control was used, so it may show a state the models do not have.
    private var controlTouched = false
    private var isRendering = false
    /// Kept across renders, so typed text, the caret and the focus survive a refresh.
    private lazy var allowSearchField = makeSearchField(action: #selector(allowSearchChanged(_:)))
    private lazy var banSearchField = makeSearchField(action: #selector(banSearchChanged(_:)))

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
        // The refresh runs every few seconds. Rebuilding an unchanged pane would close an open
        // pop-up menu and drop a press in progress, a text selection and the keyboard focus.
        let changed: Bool
        switch selectedPane {
        case .overview: changed = lastOverview != overview
        case .permissions: changed = lastOverview == nil || lastCards != cards
        case .capabilities: changed = lastCapabilities != capabilities || lastDesktopLists != desktopLists
        case .approvals: changed = lastApprovals != approvals
        case .sites: changed = lastSites != sites
        case .diagnostics: changed = lastDiagnostics != diagnostics
        case .tools: changed = lastTools != tools
        case .mcpClients: changed = lastOverview == nil || lastMcpCards != mcpCards || lastSnippets != snippets
        case .settings: changed = lastSettings != settings
        case .advanced: changed = lastAdvanced != advanced
        }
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
        if changed || controlTouched { renderSelectedPane() }
    }

    @objc private func allowSearchChanged(_ sender: NSSearchField) {
        // Taking the field out of the pane ends its editing, which can send its action again.
        if !isRendering { onAllowSearchChange?(sender.stringValue) }
    }

    @objc private func banSearchChanged(_ sender: NSSearchField) {
        if !isRendering { onBanSearchChange?(sender.stringValue) }
    }

    /// A button or a switch. A switch reports the change it asks for: the controller confirms
    /// or writes, and the render after it puts the switch back if nothing changed.
    @objc private func controlUsed(_ sender: Any) {
        if let carrier = sender as? RowActionCarrying { run(carrier.rowAction) }
    }

    private func run(_ action: MenuRow.Action) {
        controlTouched = true
        onAction?(action)
        if controlTouched { renderSelectedPane() }
    }

    @objc private func advancedToggled(_ sender: Any?) {
        advancedExpanded.toggle()
        renderSelectedPane()
    }

    @objc private func popUpChanged(_ sender: Any) {
        guard let popup = sender as? ActionPopUpButton else { return }
        let idx = popup.indexOfSelectedItem
        guard idx >= 0 && idx < popup.optionActions.count else { return }
        // Choosing the value that is already set asks for nothing.
        guard idx != popup.shownIndex else { return }
        run(popup.optionActions[idx])
    }

    // MARK: - Panes

    private func renderSelectedPane() {
        let fields = [allowSearchField, banSearchField]
        let editing = fields.first { $0.currentEditor() != nil }
        let editor = editing?.currentEditor() as? NSTextView
        // A character is being composed (Japanese, an accent). Rebuilding would lose it, and the
        // next refresh draws the pane.
        if let editor = editor, editor.hasMarkedText(), selectedPane == .capabilities {
            controlTouched = true
            return
        }
        let caret = editor?.selectedRange()
        controlTouched = false
        isRendering = true
        defer {
            isRendering = false
            if let field = editing, field.window != nil {
                field.window?.makeFirstResponder(field)
                if let caret = caret { field.currentEditor()?.selectedRange = caret }
            }
        }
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

        // Every pane waits for its first read with the same line.
        func fill<Pane>(_ pane: Pane?, _ draw: (NSStackView, Pane, CGFloat) -> Void) {
            guard let pane = pane else {
                stack.addArrangedSubview(
                    makeWrappedLabel(AppStrings.mainBundle.text("wizard.loading"), size: 13, width: width))
                return
            }
            draw(stack, pane, width)
        }

        switch selectedPane {
        case .overview: fill(lastOverview, fillOverview)
        case .permissions: fill(lastOverview.map { _ in lastCards }, fillPermissions)
        case .capabilities: fill(lastCapabilities, fillCapabilities)
        case .approvals: fill(lastApprovals, fillApprovals)
        case .sites: fill(lastSites, fillSites)
        case .diagnostics: fill(lastDiagnostics, fillDiagnostics)
        case .tools: fill(lastTools, fillTools)
        case .mcpClients: fill(lastOverview.map { _ in lastMcpCards }, fillMcpClients)
        case .settings: fill(lastSettings, fillSettings)
        case .advanced: fill(lastAdvanced, fillAdvanced)
        }
    }

    // MARK: - Pieces the panes share

    /// Short facts about one item, side by side with a gap. A fact that does not fit starts a
    /// new line, so nothing is joined with separator characters or cut.
    private func metadataFlow(_ labels: [NSTextField], width: CGFloat) -> NSView {
        let gap: CGFloat = 14
        let lines = NSStackView()
        lines.orientation = .vertical
        lines.alignment = .leading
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

    private func fact(_ text: String, warns: Bool = false) -> NSTextField {
        makeLabel(text, font: .systemFont(ofSize: 11), color: warns ? .systemOrange : .secondaryLabelColor)
    }

    /// Where a setting's value comes from, with its unusual-format and pending-restart notes.
    /// Empty for a setting at its default with nothing pending.
    private func settingFacts(
        source: SettingsPaneSource, sourceLabel: String, unusualFormatTag: String?, pendingLabel: String?
    ) -> [NSTextField] {
        (source == .default ? [] : [fact(sourceLabel)])
            + [unusualFormatTag, pendingLabel].compactMap { $0 }.map { fact($0, warns: true) }
    }

    private func button(_ model: CompanionButton, small: Bool = true) -> ActionButton {
        makeActionButton(
            model.title, action: model.action, enabled: model.enabled, small: small,
            target: self, selector: #selector(controlUsed(_:)))
    }

    private func toggle(_ title: String, isOn: Bool, action: MenuRow.Action, enabled: Bool) -> ActionSwitch {
        makeActionSwitch(
            title, isOn: isOn, action: action, enabled: enabled, target: self, selector: #selector(controlUsed(_:)))
    }

    private func buttonRow(_ models: [CompanionButton]) -> NSView {
        makeHorizontalRow(models.map { button($0, small: false) })
    }

    /// What the pane is for, with its Reload button beside it.
    private func addIntro(_ stack: NSStackView, _ text: String, reload: CompanionButton? = nil, width: CGFloat) {
        let control = reload.map { button($0) }
        let textWidth = width - (control.map { $0.fittingSize.width + 14 } ?? 0)
        let row = makeHorizontalRow(
            [makeWrappedLabel(text, size: 13, width: textWidth)] + [control].compactMap { $0 }, spacing: 14)
        row.alignment = .top
        stack.addArrangedSubview(fixedWidth(row, width))
    }

    private func addNotices(_ stack: NSStackView, _ notices: [String], width: CGFloat) {
        guard !notices.isEmpty else { return }
        stack.addArrangedSubview(makeGroupedCard(width: width) { inner in
            notices.map { makeNoticeRow($0, width: inner) }
        })
    }

    /// Title, text and facts of a list, close to the card that follows.
    private func addSectionHeader(
        _ stack: NSStackView, _ title: String, text: String = "", facts: [NSTextField] = [],
        control: NSView? = nil, width: CGFloat
    ) {
        var views: [NSView] = [makeSectionTitle(title)]
        if let control = control {
            views = [fixedWidth(makeHorizontalRow([makeSectionTitle(title), makeSpacer(), control]), width)]
        }
        if !text.isEmpty { views.append(makeWrappedLabel(text, size: 11, width: width)) }
        if !facts.isEmpty { views.append(metadataFlow(facts, width: width)) }
        let header = NSStackView(views: views)
        header.orientation = .vertical
        header.alignment = .leading
        header.spacing = 3
        if let last = stack.arrangedSubviews.last { stack.setCustomSpacing(22, after: last) }
        stack.addArrangedSubview(header)
        stack.setCustomSpacing(8, after: header)
    }

    /// One card of removable values, or the line that says there are none.
    private func addValueList(
        _ stack: NSStackView, _ rows: [(value: String, remove: CompanionButton)], emptyText: String, width: CGFloat
    ) {
        stack.addArrangedSubview(makeGroupedCard(width: width) { inner in
            guard !rows.isEmpty else { return [makeWrappedLabel(emptyText, size: 12, width: inner)] }
            return rows.map { machineTextRow($0.value, controls: [button($0.remove)], width: inner) }
        })
    }

    /// A path, an origin or a package name with its controls.
    private func machineTextRow(_ text: String, controls: [NSView], width: CGFloat) -> NSView {
        let label = makeLabel(
            text, font: .monospacedSystemFont(ofSize: 12, weight: .regular), color: .labelColor, lines: 2)
        label.lineBreakMode = .byTruncatingMiddle
        label.toolTip = text
        label.preferredMaxLayoutWidth = max(120, width - controls.reduce(CGFloat(0)) { $0 + $1.fittingSize.width + 8 } - 8)
        return fixedWidth(makeHorizontalRow([label, makeSpacer()] + controls), width)
    }

    private func labelledValueRow(_ label: String, _ value: String, controls: [NSView] = [], width: CGFloat) -> NSView {
        let labelWidth: CGFloat = 92
        let key = makeLabel(label, font: .systemFont(ofSize: 12), color: .secondaryLabelColor)
        let used = controls.reduce(labelWidth + 16) { $0 + $1.fittingSize.width + 8 }
        let text = makeWrappedLabel(value, size: 12, color: .labelColor, width: max(120, width - used), lines: 3)
        let row = makeHorizontalRow([fixedWidth(key, labelWidth), text, makeSpacer()] + controls)
        row.alignment = .firstBaseline
        return fixedWidth(row, width)
    }

    /// One setting: title, what it does and where its value comes from, with its control and Reset.
    private func settingRow(
        title: String, description: String, facts: [NSTextField], notice: String? = nil,
        control: NSView, reset: CompanionButton?, width: CGFloat
    ) -> NSView {
        let controls = [control] + (reset.map { [button($0)] } ?? [])
        return makeDetailRow(title: title, controls: [makeControlColumn(controls)], width: width) { textWidth in
            var lines: [NSView] = [makeWrappedLabel(description, size: 11, width: textWidth)]
            if !facts.isEmpty { lines.append(metadataFlow(facts, width: textWidth)) }
            if let notice = notice { lines.append(makeNoticeRow(notice, width: textWidth)) }
            return lines
        }
    }

    // MARK: - Overview and Permissions

    private func fillOverview(_ stack: NSStackView, _ overview: CompanionOverview, width: CGFloat) {
        let model = overview.popover

        if let line = model.finishSetupLine, !line.isEmpty {
            stack.addArrangedSubview(makeGroupedCard(width: width) { inner in
                [makeComponentRow(finishSetupRow(line), width: inner, target: self, action: #selector(controlUsed(_:)))]
            })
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
        // Restart and the button a result line carries sit under the switch they belong to, so
        // the headline keeps its room at the default window width.
        let service = toggle(
            browxaiServiceLabel, isOn: model.serviceOn, action: model.serviceToggleAction,
            enabled: model.serviceToggleEnabled)
        let header = makeHorizontalRow(
            [mark, texts, makeSpacer(), makeControlColumn([service] + overview.buttons.map { button($0) })], spacing: 14)
        stack.addArrangedSubview(fixedWidth(header, width))

        addSectionHeader(stack, "Components", width: width)
        stack.addArrangedSubview(makeGroupedCard(width: width) { inner in
            model.rows.map {
                makeComponentRow($0, width: inner, target: self, action: #selector(controlUsed(_:)))
            }
        })

        addSectionHeader(stack, "Details", width: width)
        stack.addArrangedSubview(makeGroupedCard(width: width) { inner in
            overview.details.map { detail in
                let controls = detail.actionTitle.map {
                    [button(CompanionButton(title: $0, action: detail.action, enabled: true))]
                } ?? []
                return labelledValueRow(detail.label, detail.value, controls: controls, width: inner)
            }
        })
    }

    private func fillPermissions(_ stack: NSStackView, _ cards: [PermissionCard], width: CGFloat) {
        addIntro(stack, "macOS asks for these on behalf of the Browxai desktop helper.", width: width)
        stack.addArrangedSubview(makeGroupedCard(width: width) { inner in
            cards.map { card in
                makeDetailRow(
                    title: card.title, detail: "\(card.stateText). \(card.blurb)", attention: card.state == .warning,
                    controls: [makeControlColumn(card.buttons.map { button($0) })], width: inner)
            }
        })
    }

    // MARK: - MCP Clients

    private func fillMcpClients(_ stack: NSStackView, _ cards: [McpClientCard], width: CGFloat) {
        addIntro(
            stack, "Connect Browxai to your AI tools. Browxai asks before it changes a config, and changes only its own entry.",
            width: width)
        stack.addArrangedSubview(makeGroupedCard(width: width) { inner in
            cards.map { makeMcpClientRow($0, width: inner, target: self, selector: #selector(controlUsed(_:))) }
        })
        stack.addArrangedSubview(makeWrappedLabel(mcpClientsFooter, size: 11, width: width))

        // Manual setup: open by default only when no client was found.
        let expanded = manualExpanded ?? !cards.contains { $0.state != .off }
        stack.addArrangedSubview(disclosure("Manual setup", expanded: expanded, action: #selector(manualToggled(_:))))
        guard expanded else { return }
        for snippet in lastSnippets {
            stack.addArrangedSubview(makeSnippetCard(
                title: snippet.title, detail: snippet.subtitle, text: snippet.text,
                copyTitle: AppStrings.mainBundle.text("wizard.action.copy"), width: width,
                target: self, selector: #selector(controlUsed(_:))))
        }
    }

    /// A triangle and its label. Both take the click, so the two never disagree.
    private func disclosure(_ title: String, expanded: Bool, action: Selector) -> NSView {
        let triangle = NSButton(title: "", target: self, action: action)
        triangle.setButtonType(.pushOnPushOff)
        triangle.bezelStyle = .disclosure
        triangle.state = expanded ? .on : .off
        triangle.setAccessibilityLabel(title)
        let label = NSButton(title: title, target: self, action: action)
        label.isBordered = false
        label.font = .systemFont(ofSize: 11, weight: .semibold)
        label.contentTintColor = .secondaryLabelColor
        return makeHorizontalRow([triangle, label], spacing: 2)
    }

    // MARK: - Settings

    private func fillSettings(_ stack: NSStackView, _ settings: CompanionSettings, width: CGFloat) {
        if let updates = settings.updates {
            addSectionHeader(stack, "Updates", width: width)
            stack.addArrangedSubview(makeGroupedCard(width: width) { inner in
                makeUpdateSectionRows(updates, width: inner, target: self, selector: #selector(controlUsed(_:)))
            })
        }
        addSectionHeader(stack, "General", width: width)
        if let row = settings.loginRow {
            stack.addArrangedSubview(makeGroupedCard(width: width) { inner in
                [makeComponentRow(row, width: inner, target: self, action: #selector(controlUsed(_:)))]
            })
        }
        for start in stride(from: 0, to: settings.buttons.count, by: 2) {
            let row = NSStackView(views: settings.buttons[start..<min(start + 2, settings.buttons.count)].map { model in
                let b = button(model, small: false)
                if case .copyText = model.action {
                    b.toolTip = "Copies versions and component states for a bug report. It holds no page content and no tokens."
                }
                return b
            })
            row.orientation = .horizontal
            row.spacing = 8
            stack.addArrangedSubview(row)
        }
    }

    // MARK: - Capabilities

    private func fillCapabilities(_ stack: NSStackView, _ pane: CapabilityPane, width: CGFloat) {
        addIntro(
            stack, "Choose what agents connected to Browxai can do and which desktop apps they can reach. Every change asks you first.",
            reload: pane.reload, width: width)

        // The line at the bottom edge reports a change that worked. One that needs a next step stays here.
        if let result = pane.result, result.state == .warning {
            stack.addArrangedSubview(makeGroupedCard(width: width) { inner in
                [makeDetailRow(
                    title: "Last change", detail: result.line, attention: true,
                    controls: result.button.map { [button($0)] } ?? [], width: inner)]
            })
        }
        addNotices(stack, pane.notices, width: width)
        stack.addArrangedSubview(makeGroupedCard(width: width) { inner in
            pane.sources.map { labelledValueRow($0.label, $0.value, width: inner) }
        })

        for group in pane.groups {
            addSectionHeader(stack, group.title, text: group.blurb, width: width)
            stack.addArrangedSubview(makeGroupedCard(width: width) { inner in
                group.rows.map { row in
                    makeDetailRow(
                        title: row.name, detail: row.detail, attention: row.state == .warning,
                        controls: row.toggle.map {
                            [toggle(row.name, isOn: $0.isOn, action: $0.action, enabled: $0.enabled)]
                        } ?? [],
                        width: inner)
                }
            })
        }

        addSectionHeader(stack, "Saved config", width: width)
        let saved = pane.saved
        stack.addArrangedSubview(makeGroupedCard(width: width) { inner in
            [makeDetailRow(
                title: saved.headline, detail: saved.detail, attention: saved.state == .warning,
                controls: saved.button.map { [button($0)] } ?? [], width: inner)]
        })

        if let lists = lastDesktopLists { fillDesktopLists(stack, lists, note: pane.desktopNote, width: width) }

        let footer = pane.footer.map { makeWrappedLabel($0, size: 11, width: width) }
        for line in footer { stack.addArrangedSubview(line) }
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

    /// Filters as the person types.
    private func makeSearchField(action: Selector) -> NSSearchField {
        let field = NSSearchField()
        field.sendsSearchStringImmediately = true
        field.controlSize = .small
        field.target = self
        field.action = action
        field.translatesAutoresizingMaskIntoConstraints = false
        field.widthAnchor.constraint(equalToConstant: 180).isActive = true
        return field
    }

    private func searchField(_ field: NSSearchField, value: String, placeholder: String, label: String) -> NSSearchField {
        if field.stringValue != value { field.stringValue = value }
        field.placeholderString = placeholder
        field.setAccessibilityLabel("\(placeholder): \(label)")
        return field
    }

    private func desktopAppRow(
        iconPath: String?, name: String, facts: [NSTextField], controls: [CompanionButton], width: CGFloat
    ) -> NSView {
        makeDetailRow(
            icon: desktopAppIconView(path: iconPath), title: name, controls: controls.map { button($0) }, width: width
        ) { textWidth in
            facts.isEmpty ? [] : [metadataFlow(facts, width: textWidth)]
        }
    }

    private func fillDesktopLists(_ stack: NSStackView, _ lists: DesktopListsPane, note: String?, width: CGFloat) {
        // Search only helps once there is something to search.
        addSectionHeader(
            stack, lists.allowTitle, text: "\(lists.allowSubtitle) \(lists.allowRuleText)",
            control: lists.totalAllowCount == 0 ? nil : searchField(
                allowSearchField, value: lists.allowSearch, placeholder: lists.searchPlaceholder,
                label: lists.allowTitle),
            width: width)
        if let banner = lists.sealBanner {
            stack.addArrangedSubview(makeGroupedCard(width: width) { inner in
                [makeDetailRow(
                    title: banner.title, detail: banner.body, attention: true,
                    controls: [button(CompanionButton(title: banner.buttonTitle, action: banner.action, enabled: true))],
                    width: inner)]
            })
        }
        addNotices(stack, [lists.liveNotice, lists.inheritedAxTreeNotice, note].compactMap { $0 }, width: width)
        stack.addArrangedSubview(makeGroupedCard(width: width) { inner in
            guard !lists.allowRows.isEmpty else {
                let text = lists.totalAllowCount == 0 ? lists.allowEmptyText : lists.searchNoMatchesText
                return [makeWrappedLabel(text, size: 12, width: inner)]
            }
            return lists.allowRows.map { row in
                let plain = [row.defaultTag, row.signerLine, row.riskTag, row.envTag, row.lastUsedText]
                let warnings = [row.stillAsksTag, row.conflictTag, row.needsVerifyTag]
                let appRow = desktopAppRow(
                    iconPath: row.iconPath, name: row.displayName,
                    facts: warnings.compactMap { $0 }.map { fact($0, warns: true) } + plain.compactMap { $0 }.map { fact($0) },
                    controls: [row.makeDefaultButton, row.removeButton].compactMap { $0 }, width: inner)
                guard let axTree = row.axTreeToggle else { return appRow }
                let sw = toggle(
                    "\(axTree.label): \(row.displayName)",
                    isOn: axTree.isOn,
                    action: axTree.action,
                    enabled: axTree.enabled)
                if let detail = axTree.detail, !detail.isEmpty {
                    sw.setAccessibilityHelp(detail)
                }
                let labelView = makeLabel(
                    axTree.label, font: .systemFont(ofSize: 12), color: .labelColor)
                let labelGroup: NSView = axTree.attention
                    ? makeHorizontalRow([labelView, makeAttentionDot()], spacing: 6)
                    : labelView
                let textViews: [NSView]
                if let detail = axTree.detail, !detail.isEmpty {
                    let detailWidth = max(120, inner - 34 - sw.fittingSize.width - 30)
                    textViews = [
                        labelGroup,
                        makeWrappedLabel(
                            detail, size: 11,
                            color: axTree.attention ? .systemOrange : .secondaryLabelColor,
                            width: detailWidth, lines: 3),
                    ]
                } else {
                    textViews = [labelGroup]
                }
                let textStack = NSStackView(views: textViews)
                textStack.orientation = .vertical
                textStack.alignment = .leading
                textStack.spacing = 2
                let indent = NSView()
                indent.translatesAutoresizingMaskIntoConstraints = false
                indent.widthAnchor.constraint(equalToConstant: 34).isActive = true
                let subRow = fixedWidth(
                    makeHorizontalRow([indent, textStack, makeSpacer(), sw], spacing: 10), inner)
                let container = NSStackView(views: [appRow, subRow])
                container.orientation = .vertical
                container.alignment = .leading
                container.spacing = 6
                return fixedWidth(container, inner)
            }
        })
        stack.addArrangedSubview(buttonRow([lists.addAllowButton, lists.revokeAllButton]))

        addSectionHeader(
            stack, lists.banTitle, text: "\(lists.banSubtitle) \(lists.builtInBanSummary)",
            control: lists.totalBanCount == 0 ? nil : searchField(
                banSearchField, value: lists.banSearch, placeholder: lists.searchPlaceholder,
                label: lists.banTitle),
            width: width)
        stack.addArrangedSubview(makeGroupedCard(width: width) { inner in
            guard !lists.banRows.isEmpty else {
                let text = lists.totalBanCount == 0 ? lists.banEmptyText : lists.searchNoMatchesText
                return [makeWrappedLabel(text, size: 12, width: inner)]
            }
            return lists.banRows.map { row in
                desktopAppRow(
                    iconPath: row.iconPath, name: row.displayName, facts: [row.envTag].compactMap { $0 }.map { fact($0) },
                    controls: [row.removeButton].compactMap { $0 }, width: inner)
            }
        })
        stack.addArrangedSubview(buttonRow([lists.addBanButton]))
    }

    // MARK: - Advanced pane (read-only, RFC 0023 section 5.5)

    private func advancedSettingRow(_ model: AdvancedSettingRow, width: CGFloat) -> NSView {
        let value = makeLabel(
            model.displayValue, font: .monospacedSystemFont(ofSize: 11, weight: .regular),
            color: model.isWarning ? .systemOrange : .labelColor)
        value.lineBreakMode = .byTruncatingMiddle
        value.toolTip = model.displayValue
        value.translatesAutoresizingMaskIntoConstraints = false
        value.widthAnchor.constraint(lessThanOrEqualToConstant: 180).isActive = true

        let key = makeLabel(
            model.envName ?? model.configKey ?? model.id,
            font: .monospacedSystemFont(ofSize: 10, weight: .regular), color: .secondaryLabelColor)
        let facts = [key]
            + (model.source == .default ? [] : [fact(model.sourceLabel)])
            + (model.pending ? [fact("pending restart", warns: true)] : [])
        return makeDetailRow(
            title: model.title, attention: model.isWarning || model.pending || model.containsCredentials,
            controls: [value], width: width
        ) { textWidth in
            var lines: [NSView] = [metadataFlow(facts, width: textWidth)]
            if model.isHardLine, let reason = model.hardLineReason {
                lines.append(makeWrappedLabel(reason, size: 11, width: textWidth, lines: 3))
            }
            return lines
        }
    }

    private func fillAdvanced(_ stack: NSStackView, _ pane: AdvancedPane, width: CGFloat) {
        addIntro(
            stack, "The settings the Browxai service started with, plus saved config overrides. You can't change them here. Secret settings show only whether they are set.",
            reload: CompanionButton(title: "Reload", action: .reloadAdvanced, enabled: !pane.busy), width: width)
        addNotices(stack, pane.notices, width: width)

        let header = pane.header
        var facts = [
            ("Settings file", header.settingsFilePath), ("Version", header.settingsVersion),
            ("Last write", header.lastWrite), ("Last start", header.handoffSummary),
        ]
        if let recordedAt = header.recordedAt { facts.append(("Recorded", recordedAt)) }
        if header.pendingCount > 0 {
            let count = header.pendingCount == 1 ? "1 setting differs" : "\(header.pendingCount) settings differ"
            facts.append(("Pending", count + " from what the service started with. Restart the service to apply."))
        }
        stack.addArrangedSubview(makeGroupedCard(width: width) { inner in
            facts.map { labelledValueRow($0.0, $0.1, width: inner) }
        })

        if !pane.hardLineRows.isEmpty {
            addSectionHeader(stack, "Set in the environment only", width: width)
            stack.addArrangedSubview(makeGroupedCard(width: width) { inner in
                pane.hardLineRows.map { advancedSettingRow($0, width: inner) }
            })
        }

        // The full list runs to dozens of rows, so it opens with the ones that are not at their default.
        let changed = pane.changedSettableRows
        let shown = advancedExpanded ? pane.settableRows : changed
        guard !pane.settableRows.isEmpty else { return }
        addSectionHeader(stack, advancedExpanded ? "All settings" : "Changed settings", width: width)
        stack.addArrangedSubview(makeGroupedCard(width: width) { inner in
            shown.isEmpty
                ? [makeWrappedLabel("Every setting is at its default.", size: 12, width: inner)]
                : shown.map { advancedSettingRow($0, width: inner) }
        })
        if changed.count < pane.settableRows.count {
            let title = advancedExpanded ? "Show changed settings" : "Show all \(pane.settableRows.count) settings"
            let more = NSButton(title: title, target: self, action: #selector(advancedToggled(_:)))
            more.bezelStyle = .rounded
            stack.addArrangedSubview(more)
        }
    }

    // MARK: - Approvals and Sites panes (RFC 0023 Slice S7)

    private func fillApprovals(_ stack: NSStackView, _ pane: ApprovalsPane, width: CGFloat) {
        addIntro(stack, pane.intro, reload: pane.reloadButton, width: width)
        addNotices(stack, pane.notices, width: width)
        addSectionHeader(
            stack, pane.sectionTitle,
            facts: settingFacts(
                source: pane.source, sourceLabel: pane.sourceLabel, unusualFormatTag: pane.unusualFormatTag,
                pendingLabel: pane.pendingLabel),
            control: pane.resetButton.map { button($0) }, width: width)
        stack.addArrangedSubview(makeGroupedCard(width: width) { inner in
            pane.rows.map { row in
                makeDetailRow(
                    title: row.title, detail: "\(row.description) \(row.riskHint)",
                    attention: !row.isOn && !row.isStricterWhenAbsent,
                    controls: [toggle(row.title, isOn: row.isOn, action: row.toggleAction, enabled: row.enabled)],
                    width: inner)
            }
        })
    }

    private func fillSites(_ stack: NSStackView, _ pane: SitesPane, width: CGFloat) {
        addIntro(stack, pane.intro, reload: pane.reloadButton, width: width)
        addNotices(stack, pane.notices, width: width)
        for section in pane.sections {
            addSectionHeader(
                stack, section.title, text: section.description,
                facts: settingFacts(
                    source: section.source, sourceLabel: section.sourceLabel,
                    unusualFormatTag: section.unusualFormatTag, pendingLabel: section.pendingLabel),
                width: width)
            addNotices(stack, [section.invalidInheritedNotice].compactMap { $0 }, width: width)
            addValueList(
                stack, section.rows.map { ($0.value, $0.removeButton) }, emptyText: section.emptyText, width: width)
            stack.addArrangedSubview(buttonRow([section.addButton, section.resetButton].compactMap { $0 }))
        }
    }

    // MARK: - Diagnostics and Tools panes (RFC 0023 S9 Tools, S11 Diagnostics)

    private func fillDiagnostics(_ stack: NSStackView, _ pane: DiagnosticsPane, width: CGFloat) {
        addIntro(stack, pane.intro, reload: pane.reloadButton, width: width)
        addNotices(stack, pane.notices, width: width)

        let ret = pane.retention
        addSectionHeader(
            stack, ret.title, text: ret.description,
            facts: settingFacts(
                source: ret.source, sourceLabel: ret.sourceLabel, unusualFormatTag: ret.unusualFormatTag,
                pendingLabel: ret.pendingLabel),
            width: width)
        addNotices(stack, [ret.invalidInheritedNotice].compactMap { $0 }, width: width)
        stack.addArrangedSubview(makeGroupedCard(width: width) { inner in
            [makeDetailRow(
                title: ret.formattedValue, detail: "",
                controls: [ret.resetButton, ret.changeButton].compactMap { $0 }.map { button($0) }, width: inner)]
        })

        let log = pane.log
        addSectionHeader(stack, log.sectionTitle, width: width)
        stack.addArrangedSubview(makeGroupedCard(width: width) { inner in
            [machineTextRow(
                log.displayPath, controls: [button(log.copyButton), button(log.revealButton)], width: inner)]
        })
    }

    private func toolsPickerRow(_ row: ToolsPickerRow, width: CGFloat) -> NSView {
        let popup = ActionPopUpButton(frame: .zero, pullsDown: false)
        popup.optionActions = row.options.map(\.action)
        for opt in row.options { popup.addItem(withTitle: opt.title) }
        if let idx = row.options.firstIndex(where: { $0.value == row.selectedValue }) {
            popup.selectItem(at: idx)
            popup.shownIndex = idx
        }
        popup.isEnabled = row.enabled
        popup.target = self
        popup.action = #selector(popUpChanged(_:))
        popup.setAccessibilityLabel(row.title)
        popup.setContentHuggingPriority(.required, for: .horizontal)
        return settingRow(
            title: row.title, description: row.description,
            facts: settingFacts(
                source: row.source, sourceLabel: row.sourceLabel, unusualFormatTag: row.unusualFormatTag,
                pendingLabel: row.pendingLabel),
            notice: row.invalidInheritedNotice, control: popup, reset: row.resetButton, width: width)
    }

    private func fillTools(_ stack: NSStackView, _ pane: ToolsPane, width: CGFloat) {
        addIntro(stack, pane.intro, reload: pane.reloadButton, width: width)
        addNotices(stack, pane.notices, width: width)

        addSectionHeader(stack, pane.listingSectionTitle, width: width)
        stack.addArrangedSubview(makeGroupedCard(width: width) { inner in
            [toolsPickerRow(pane.toolProfile, width: inner), toolsPickerRow(pane.toolList, width: inner)]
        })

        addSectionHeader(stack, pane.behaviorSectionTitle, width: width)
        let strict = pane.extractStrict
        stack.addArrangedSubview(makeGroupedCard(width: width) { inner in
            [settingRow(
                title: strict.title, description: strict.description,
                facts: settingFacts(
                    source: strict.source, sourceLabel: strict.sourceLabel,
                    unusualFormatTag: strict.unusualFormatTag, pendingLabel: strict.pendingLabel),
                notice: strict.invalidInheritedNotice,
                control: toggle(strict.title, isOn: strict.isOn, action: strict.toggleAction, enabled: strict.enabled),
                reset: strict.resetButton, width: inner)]
        })

        let plugins = pane.plugins
        addSectionHeader(
            stack, plugins.title, text: "\(plugins.description) \(plugins.workspacePluginsNote)",
            facts: settingFacts(
                source: plugins.source, sourceLabel: plugins.sourceLabel, unusualFormatTag: plugins.unusualFormatTag,
                pendingLabel: plugins.pendingLabel),
            width: width)
        addNotices(stack, [plugins.invalidInheritedNotice].compactMap { $0 }, width: width)
        addValueList(
            stack, plugins.rows.map { ($0.name, $0.removeButton) }, emptyText: plugins.emptyText, width: width)
        stack.addArrangedSubview(buttonRow([plugins.addButton, plugins.resetButton].compactMap { $0 }))
    }
}

private final class ActionPopUpButton: NSPopUpButton {
    var optionActions: [MenuRow.Action] = []
    /// The option the setting holds, -1 when its value is none of them.
    var shownIndex = -1
}

/// Ask for one value: an origin, a URL scheme, a plugin name or a number of days.
/// Returns the entered string when confirmed, or nil when cancelled. Return adds the text:
/// every caller asks for confirmation before it writes.
func promptForTextEntry(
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
    let cancel = alert.addButton(withTitle: cancelLabel)
    let confirm = alert.addButton(withTitle: confirmLabel)
    cancel.keyEquivalent = "\u{1b}"
    confirm.keyEquivalent = "\r"
    let field = NSTextField(frame: NSRect(x: 0, y: 0, width: 320, height: 24))
    field.placeholderString = placeholder
    field.stringValue = initialValue
    field.setAccessibilityLabel(title)
    alert.accessoryView = field
    alert.window.initialFirstResponder = field
    NSApp.activate(ignoringOtherApps: true)
    guard alert.runModal() == .alertSecondButtonReturn else { return nil }
    return field.stringValue
}
