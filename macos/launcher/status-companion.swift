// AppKit companion window for Browxai.app: a sidebar of panes next to a content area.
// macOS 12 compatible, no SwiftUI. The window renders models from
// status-companion-model.swift and reports button presses as MenuRow.Action.

import AppKit
import Foundation

private let companionWindowSize = NSSize(width: 720, height: 560)
private let companionSidebarWidth: CGFloat = 190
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

private final class SidebarButton: NSButton {
    var pane: CompanionPane = .overview
}

final class CompanionWindowController: NSWindowController {
    var onAction: ((MenuRow.Action) -> Void)?

    private let sidebarButtons: [SidebarButton]
    private let contentHost = NSView()
    private var selectedPane: CompanionPane = .overview
    private var lastOverview: CompanionOverview?
    private var lastCards: [PermissionCard] = []
    private var lastSnippets: [McpSnippet] = []
    private var lastSettings: CompanionSettings?

    var isShown: Bool { window?.isVisible ?? false }

    init() {
        var buttons: [SidebarButton] = []
        for pane in CompanionPane.allCases {
            let button = SidebarButton(title: "  " + pane.title, target: nil, action: nil)
            button.pane = pane
            if let image = NSImage(systemSymbolName: pane.symbolName, accessibilityDescription: pane.title) {
                button.image = image
                button.imagePosition = .imageLeading
            }
            button.alignment = .left
            button.isBordered = false
            button.font = .systemFont(ofSize: 13)
            button.wantsLayer = true
            button.layer?.cornerRadius = 6
            button.translatesAutoresizingMaskIntoConstraints = false
            button.heightAnchor.constraint(equalToConstant: 30).isActive = true
            buttons.append(button)
        }
        sidebarButtons = buttons

        let window = NSWindow(
            contentRect: NSRect(origin: .zero, size: companionWindowSize),
            styleMask: [.titled, .closable, .miniaturizable],
            backing: .buffered,
            defer: false
        )
        window.title = "Browxai"
        window.isReleasedWhenClosed = false
        window.center()
        super.init(window: window)
        buildLayout(in: window)
        for button in buttons {
            button.target = self
            button.action = #selector(sidebarClicked(_:))
        }
        updateSidebarSelection()
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) is not supported")
    }

    func present() {
        guard let window = window else { return }
        showWindow(nil)
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    func update(
        overview: CompanionOverview, cards: [PermissionCard],
        snippets: [McpSnippet], settings: CompanionSettings
    ) {
        lastOverview = overview
        lastCards = cards
        lastSnippets = snippets
        lastSettings = settings
        renderSelectedPane()
    }

    // MARK: - Layout

    private func buildLayout(in window: NSWindow) {
        let root = NSView(frame: NSRect(origin: .zero, size: companionWindowSize))

        let sidebar = NSVisualEffectView()
        sidebar.material = .sidebar
        sidebar.blendingMode = .behindWindow
        sidebar.state = .followsWindowActiveState
        sidebar.translatesAutoresizingMaskIntoConstraints = false

        let list = NSStackView(views: sidebarButtons)
        list.orientation = .vertical
        list.alignment = .leading
        list.spacing = 2
        list.translatesAutoresizingMaskIntoConstraints = false
        sidebar.addSubview(list)
        for button in sidebarButtons {
            button.widthAnchor.constraint(equalTo: list.widthAnchor).isActive = true
        }

        contentHost.translatesAutoresizingMaskIntoConstraints = false

        root.addSubview(sidebar)
        root.addSubview(contentHost)
        NSLayoutConstraint.activate([
            sidebar.leadingAnchor.constraint(equalTo: root.leadingAnchor),
            sidebar.topAnchor.constraint(equalTo: root.topAnchor),
            sidebar.bottomAnchor.constraint(equalTo: root.bottomAnchor),
            sidebar.widthAnchor.constraint(equalToConstant: companionSidebarWidth),
            list.leadingAnchor.constraint(equalTo: sidebar.leadingAnchor, constant: 10),
            list.trailingAnchor.constraint(equalTo: sidebar.trailingAnchor, constant: -10),
            list.topAnchor.constraint(equalTo: sidebar.topAnchor, constant: 18),
            contentHost.leadingAnchor.constraint(equalTo: sidebar.trailingAnchor),
            contentHost.trailingAnchor.constraint(equalTo: root.trailingAnchor),
            contentHost.topAnchor.constraint(equalTo: root.topAnchor),
            contentHost.bottomAnchor.constraint(equalTo: root.bottomAnchor),
        ])
        window.contentView = root
    }

    private func updateSidebarSelection() {
        for button in sidebarButtons {
            let selected = button.pane == selectedPane
            button.layer?.backgroundColor =
                selected ? NSColor.selectedContentBackgroundColor.withAlphaComponent(0.28).cgColor : nil
            button.contentTintColor = selected ? .labelColor : .secondaryLabelColor
        }
    }

    @objc private func sidebarClicked(_ sender: SidebarButton) {
        selectedPane = sender.pane
        updateSidebarSelection()
        renderSelectedPane()
    }

    @objc private func buttonClicked(_ sender: ActionButton) {
        onAction?(sender.rowAction)
    }

    @objc private func switchChanged(_ sender: NSSwitch) {
        guard let overview = lastOverview else { return }
        onAction?(overview.popover.serviceToggleAction)
    }

    // MARK: - Panes

    private func renderSelectedPane() {
        for sub in contentHost.subviews { sub.removeFromSuperview() }
        let stack = NSStackView()
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 14
        stack.translatesAutoresizingMaskIntoConstraints = false
        contentHost.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: contentHost.leadingAnchor, constant: companionContentInset),
            stack.trailingAnchor.constraint(equalTo: contentHost.trailingAnchor, constant: -companionContentInset),
            stack.topAnchor.constraint(equalTo: contentHost.topAnchor, constant: companionContentInset),
        ])
        let width = companionWindowSize.width - companionSidebarWidth - 2 * companionContentInset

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
        case .mcpClients:
            fillMcpClients(stack, lastSnippets, width: width)
        case .settings:
            if let settings = lastSettings { fillSettings(stack, settings, width: width) }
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

    private func button(_ model: CompanionButton) -> ActionButton {
        let b = ActionButton(title: model.title, target: self, action: #selector(buttonClicked(_:)))
        b.rowAction = model.action
        b.bezelStyle = .rounded
        b.isEnabled = model.enabled
        b.setContentHuggingPriority(.required, for: .horizontal)
        return b
    }

    private func fillOverview(_ stack: NSStackView, _ overview: CompanionOverview, width: CGFloat) {
        let model = overview.popover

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

        stack.addArrangedSubview(sectionTitle("COMPONENTS"))
        for row in model.rows {
            stack.addArrangedSubview(
                makeComponentRow(row, width: width, target: self, action: #selector(buttonClicked(_:))))
        }

        if let feedback = model.feedback {
            let label = makeLabel(
                feedback, font: .systemFont(ofSize: 12), color: .secondaryLabelColor, lines: 3)
            label.preferredMaxLayoutWidth = width
            stack.addArrangedSubview(label)
        }

        stack.addArrangedSubview(sectionTitle("DETAILS"))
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
            stack.addArrangedSubview(fixedWidth(row, width))
        }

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

    private func fillMcpClients(_ stack: NSStackView, _ snippets: [McpSnippet], width: CGFloat) {
        stack.addArrangedSubview(paneTitle("MCP Clients"))
        let intro = makeLabel(
            "Browxai never edits your client settings. Copy a snippet and paste it where your client keeps its MCP servers, then restart the client.",
            font: .systemFont(ofSize: 13), color: .secondaryLabelColor, lines: 3)
        intro.preferredMaxLayoutWidth = width
        stack.addArrangedSubview(fixedWidth(intro, width))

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
        if let row = settings.loginRow {
            stack.addArrangedSubview(
                makeComponentRow(row, width: width, target: self, action: #selector(buttonClicked(_:))))
        }
        stack.addArrangedSubview(sectionTitle("MORE"))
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
        if let feedback = lastOverview?.popover.feedback {
            let label = makeLabel(feedback, font: .systemFont(ofSize: 12), color: .secondaryLabelColor, lines: 2)
            label.preferredMaxLayoutWidth = width
            stack.addArrangedSubview(label)
        }
    }
}
