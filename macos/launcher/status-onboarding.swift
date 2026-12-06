// AppKit first-run welcome for Browxai.app (macOS 12 compatible, no SwiftUI).
// Renders the steps from status-onboarding-model.swift and reports domain buttons as
// MenuRow.Action. Dismissing the window in any way reports `onFinished`.

import AppKit
import Foundation

private let onboardingSize = NSSize(width: 540, height: 460)
private let onboardingInset: CGFloat = 32

final class OnboardingWindowController: NSWindowController, NSWindowDelegate {
    var onAction: ((MenuRow.Action) -> Void)?
    var onFinished: (() -> Void)?
    var onWillClose: (() -> Void)?

    private let body = NSView()
    private let footer = NSStackView()
    private var step: OnboardingStep = .welcome
    private var setup: OnboardingSetup?
    private var snippet: McpSnippet?
    private var finishedReported = false

    var isShown: Bool { window?.isVisible ?? false }

    init() {
        let window = NSWindow(
            contentRect: NSRect(origin: .zero, size: onboardingSize),
            styleMask: [.titled, .closable],
            backing: .buffered,
            defer: false
        )
        window.title = "Welcome"
        window.isReleasedWhenClosed = false
        window.center()
        super.init(window: window)
        window.delegate = self
        buildLayout(in: window)
        render()
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) is not supported")
    }

    func present(startingAt start: OnboardingStep = .welcome) {
        guard let window = window else { return }
        step = start
        finishedReported = false
        render()
        showWindow(nil)
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    func update(setup: OnboardingSetup, snippet: McpSnippet?) {
        self.setup = setup
        self.snippet = snippet
        if isShown { render() }
    }

    func windowWillClose(_ notification: Notification) {
        reportFinished()
        onWillClose?()
    }

    private func reportFinished() {
        guard !finishedReported else { return }
        finishedReported = true
        onFinished?()
    }

    // MARK: - Layout

    private func buildLayout(in window: NSWindow) {
        let root = NSView(frame: NSRect(origin: .zero, size: onboardingSize))
        body.translatesAutoresizingMaskIntoConstraints = false
        footer.orientation = .horizontal
        footer.alignment = .centerY
        footer.spacing = 8
        footer.translatesAutoresizingMaskIntoConstraints = false
        let rule = NSBox()
        rule.boxType = .separator
        rule.translatesAutoresizingMaskIntoConstraints = false
        root.addSubview(body)
        root.addSubview(rule)
        root.addSubview(footer)
        NSLayoutConstraint.activate([
            body.leadingAnchor.constraint(equalTo: root.leadingAnchor, constant: onboardingInset),
            body.trailingAnchor.constraint(equalTo: root.trailingAnchor, constant: -onboardingInset),
            body.topAnchor.constraint(equalTo: root.topAnchor, constant: onboardingInset),
            body.bottomAnchor.constraint(equalTo: rule.topAnchor, constant: -16),
            rule.leadingAnchor.constraint(equalTo: root.leadingAnchor),
            rule.trailingAnchor.constraint(equalTo: root.trailingAnchor),
            rule.bottomAnchor.constraint(equalTo: footer.topAnchor, constant: -12),
            footer.leadingAnchor.constraint(equalTo: root.leadingAnchor, constant: onboardingInset),
            footer.trailingAnchor.constraint(equalTo: root.trailingAnchor, constant: -onboardingInset),
            footer.bottomAnchor.constraint(equalTo: root.bottomAnchor, constant: -16),
        ])
        window.contentView = root
    }

    private func spacerView() -> NSView {
        let spacer = NSView()
        spacer.setContentHuggingPriority(NSLayoutConstraint.Priority(1), for: .horizontal)
        spacer.setContentCompressionResistancePriority(NSLayoutConstraint.Priority(1), for: .horizontal)
        return spacer
    }

    private func footerButton(_ title: String, key: String = "", primary: Bool = false, action: Selector)
        -> NSButton
    {
        let b = NSButton(title: title, target: self, action: action)
        b.bezelStyle = .rounded
        b.keyEquivalent = key
        if primary { b.keyEquivalent = "\r" }
        return b
    }

    private func render() {
        for v in body.subviews { v.removeFromSuperview() }
        for v in footer.arrangedSubviews {
            footer.removeArrangedSubview(v)
            v.removeFromSuperview()
        }

        let stack = NSStackView()
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 14
        stack.translatesAutoresizingMaskIntoConstraints = false
        body.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: body.leadingAnchor),
            stack.trailingAnchor.constraint(equalTo: body.trailingAnchor),
            stack.topAnchor.constraint(equalTo: body.topAnchor),
        ])
        let width = onboardingSize.width - 2 * onboardingInset

        switch step {
        case .welcome: fillWelcome(stack, width: width)
        case .setup: fillSetup(stack, width: width)
        case .done: fillDone(stack, width: width)
        }

        // Footer: position, Skip, Back, primary
        let position = makeLabel(step.position, font: .systemFont(ofSize: 11), color: .tertiaryLabelColor)
        footer.addArrangedSubview(position)
        footer.addArrangedSubview(spacerView())
        if step != .done {
            footer.addArrangedSubview(footerButton("Skip", action: #selector(skipClicked)))
        }
        if step.previous != nil {
            footer.addArrangedSubview(footerButton("Back", action: #selector(backClicked)))
        }
        footer.addArrangedSubview(
            footerButton(onboardingPrimaryTitle(step, setup: setup), primary: true, action: #selector(nextClicked)))
    }

    private func fixedWidth(_ view: NSView, _ width: CGFloat) -> NSView {
        view.translatesAutoresizingMaskIntoConstraints = false
        view.widthAnchor.constraint(equalToConstant: width).isActive = true
        return view
    }

    private func heading(_ text: String) -> NSView {
        makeLabel(text, font: .systemFont(ofSize: 24, weight: .semibold), color: .labelColor)
    }

    private func paragraph(_ text: String, width: CGFloat) -> NSView {
        let label = makeLabel(text, font: .systemFont(ofSize: 14), color: .secondaryLabelColor, lines: 6)
        label.preferredMaxLayoutWidth = width
        return fixedWidth(label, width)
    }

    // MARK: - Steps

    private func fillWelcome(_ stack: NSStackView, width: CGFloat) {
        let icon = NSImageView(image: Bundle.main.image(forResource: "AppIcon") ?? makeBrowxaiMarkTemplateImage(pointSize: 96))
        icon.imageScaling = .scaleProportionallyUpOrDown
        icon.translatesAutoresizingMaskIntoConstraints = false
        icon.widthAnchor.constraint(equalToConstant: 96).isActive = true
        icon.heightAnchor.constraint(equalToConstant: 96).isActive = true
        stack.addArrangedSubview(icon)
        stack.addArrangedSubview(heading(step.title))
        stack.addArrangedSubview(
            paragraph(
                "Browxai lets your AI tools use a browser, and with permission, the apps on this Mac. It runs quietly in your menu bar.",
                width: width))
        stack.addArrangedSubview(
            paragraph(
                "Setup takes a minute: start the background service and allow two macOS permissions. You can skip it and come back from Settings.",
                width: width))
        let note = makeLabel(onboardingUpdateCheckNote, font: .systemFont(ofSize: 12), color: .secondaryLabelColor, lines: 3)
        note.preferredMaxLayoutWidth = width
        stack.addArrangedSubview(fixedWidth(note, width))
    }

    private func fillSetup(_ stack: NSStackView, width: CGFloat) {
        stack.addArrangedSubview(heading(step.title))
        guard let setup = setup else {
            stack.addArrangedSubview(
                makeLabel("Checking Browxai...", font: .systemFont(ofSize: 14), color: .secondaryLabelColor))
            return
        }
        stack.addArrangedSubview(paragraph(setup.summary, width: width))
        for row in setup.rows {
            stack.addArrangedSubview(
                makeComponentRow(row, width: width, target: self, action: #selector(rowClicked(_:))))
        }
        if let feedback = setup.feedback {
            let label = makeLabel(feedback, font: .systemFont(ofSize: 12), color: .secondaryLabelColor, lines: 3)
            label.preferredMaxLayoutWidth = width
            stack.addArrangedSubview(fixedWidth(label, width))
            if let title = setup.feedbackActionTitle {
                let button = ActionButton(title: title, target: self, action: #selector(rowClicked(_:)))
                button.rowAction = setup.feedbackAction
                button.bezelStyle = .rounded
                stack.addArrangedSubview(button)
            }
        }
    }

    private func fillDone(_ stack: NSStackView, width: CGFloat) {
        stack.addArrangedSubview(heading(step.title))
        stack.addArrangedSubview(
            paragraph(
                "Add Browxai to your AI tool with this snippet, then restart the tool. More options live in Open Browxai under MCP Clients.",
                width: width))
        if let snippet = snippet {
            let code = makeLabel(
                snippet.text, font: .monospacedSystemFont(ofSize: 11, weight: .regular), color: .labelColor, lines: 8)
            code.lineBreakMode = .byCharWrapping
            code.isSelectable = true
            code.preferredMaxLayoutWidth = width - 24
            code.translatesAutoresizingMaskIntoConstraints = false
            let card = CardView()
            card.addSubview(code)
            NSLayoutConstraint.activate([
                code.leadingAnchor.constraint(equalTo: card.leadingAnchor, constant: 12),
                code.trailingAnchor.constraint(equalTo: card.trailingAnchor, constant: -12),
                code.topAnchor.constraint(equalTo: card.topAnchor, constant: 10),
                code.bottomAnchor.constraint(equalTo: card.bottomAnchor, constant: -10),
            ])
            stack.addArrangedSubview(fixedWidth(card, width))

            let copy = ActionButton(title: "Copy snippet", target: self, action: #selector(rowClicked(_:)))
            copy.rowAction = .copyText(snippet.text)
            copy.bezelStyle = .rounded
            let open = ActionButton(title: "Open Browxai", target: self, action: #selector(rowClicked(_:)))
            open.rowAction = .openCompanion
            open.bezelStyle = .rounded
            let buttons = NSStackView(views: [copy, open])
            buttons.orientation = .horizontal
            buttons.spacing = 8
            stack.addArrangedSubview(buttons)
        }
    }

    // MARK: - Actions

    @objc private func rowClicked(_ sender: Any) {
        if let carrier = sender as? RowActionCarrying { onAction?(carrier.rowAction) }
    }

    @objc private func nextClicked() {
        if let next = step.next {
            step = next
            render()
        } else {
            window?.close()
        }
    }

    @objc private func backClicked() {
        if let previous = step.previous {
            step = previous
            render()
        }
    }

    @objc private func skipClicked() {
        window?.close()
    }
}
