// AppKit first-run wizard window for Browxai.app (RFC 0024 sections 2.3, 3, 8, 9; Slice S12).
// macOS 12 compatible, no SwiftUI.
//
// Driven strictly by `AppWizardViewModel` (`status-wizard-model.swift`) and
// `CommandLinkStepModel` (`status-command-link-model.swift`).
//
// Security boundaries:
// - The "Show an example" approval preview renders in its own standalone, read-only,
//   dismiss-only sheet (`AppWizardExampleSheetController`) with an "Example" badge.
//   Clicking any button in the example sheet only closes the preview; it sends nothing
//   over any channel, writes nothing to disk or keychain, and records nothing.
// - Closing the window without completing all required steps never marks setup complete.

import AppKit
import Foundation

private let wizardWindowSize = NSSize(width: 600, height: 540)
private let wizardWindowMinSize = NSSize(width: 540, height: 460)
private let wizardContentInset: CGFloat = 28

// MARK: - Standalone read-only / dismiss-only Example prompt sheet

/// Completely standalone preview sheet for "Show an example" on the Consent step.
/// Clicking Deny, Allow, Close example, or pressing Escape only dismisses this sheet:
/// zero channel IO, zero disk writes, zero keychain access, zero recorded state.
final class AppWizardExampleSheetController: NSWindowController {
    private var onDismiss: (() -> Void)?
    private weak var hostWindow: NSWindow?

    init(model: AppWizardExampleSheetModel) {
        let sheetSize = NSSize(width: 440, height: 320)
        let panel = NSPanel(
            contentRect: NSRect(origin: .zero, size: sheetSize),
            styleMask: [.titled],
            backing: .buffered,
            defer: false
        )
        panel.title = model.windowTitle
        panel.isReleasedWhenClosed = false
        super.init(window: panel)
        buildContent(in: panel, model: model, width: sheetSize.width - 48)
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) is not supported")
    }

    func present(on parent: NSWindow, onDismiss: @escaping () -> Void) {
        guard let sheet = window else {
            onDismiss()
            return
        }
        self.hostWindow = parent
        self.onDismiss = onDismiss
        parent.beginSheet(sheet) { [weak self] _ in
            guard let self = self else { return }
            let callback = self.onDismiss
            self.onDismiss = nil
            self.hostWindow = nil
            callback?()
        }
    }

    private func buildContent(in panel: NSPanel, model: AppWizardExampleSheetModel, width: CGFloat) {
        let root = NSView()
        let stack = NSStackView()
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 12
        stack.translatesAutoresizingMaskIntoConstraints = false

        // Prominent "Example" badge pill at top.
        let badgeContainer = NSView()
        badgeContainer.wantsLayer = true
        badgeContainer.layer?.cornerRadius = 5
        badgeContainer.layer?.backgroundColor = NSColor.controlAccentColor.withAlphaComponent(0.16).cgColor
        badgeContainer.translatesAutoresizingMaskIntoConstraints = false
        let badgeLabel = makeLabel(
            model.badge,
            font: .systemFont(ofSize: 11, weight: .semibold),
            color: .controlAccentColor
        )
        badgeLabel.translatesAutoresizingMaskIntoConstraints = false
        badgeContainer.addSubview(badgeLabel)
        NSLayoutConstraint.activate([
            badgeLabel.leadingAnchor.constraint(equalTo: badgeContainer.leadingAnchor, constant: 8),
            badgeLabel.trailingAnchor.constraint(equalTo: badgeContainer.trailingAnchor, constant: -8),
            badgeLabel.topAnchor.constraint(equalTo: badgeContainer.topAnchor, constant: 3),
            badgeLabel.bottomAnchor.constraint(equalTo: badgeContainer.bottomAnchor, constant: -3),
        ])

        let headerRow = NSStackView(views: [
            badgeContainer,
            makeLabel(model.note, font: .systemFont(ofSize: 11), color: .secondaryLabelColor, lines: 2),
        ])
        headerRow.orientation = .horizontal
        headerRow.alignment = .centerY
        headerRow.spacing = 8
        stack.addArrangedSubview(headerRow)

        let titleLabel = makeLabel(model.title, font: .systemFont(ofSize: 16, weight: .semibold), color: .labelColor, lines: 2)
        titleLabel.preferredMaxLayoutWidth = width
        titleLabel.translatesAutoresizingMaskIntoConstraints = false
        titleLabel.widthAnchor.constraint(equalToConstant: width).isActive = true
        stack.addArrangedSubview(titleLabel)

        let bodyCard = CardView()
        bodyCard.translatesAutoresizingMaskIntoConstraints = false
        let bodyLabel = makeLabel(model.body, font: .systemFont(ofSize: 12), color: .labelColor, lines: 20)
        bodyLabel.preferredMaxLayoutWidth = width - 24
        bodyLabel.translatesAutoresizingMaskIntoConstraints = false
        bodyCard.addSubview(bodyLabel)
        NSLayoutConstraint.activate([
            bodyLabel.leadingAnchor.constraint(equalTo: bodyCard.leadingAnchor, constant: 12),
            bodyLabel.trailingAnchor.constraint(equalTo: bodyCard.trailingAnchor, constant: -12),
            bodyLabel.topAnchor.constraint(equalTo: bodyCard.topAnchor, constant: 10),
            bodyLabel.bottomAnchor.constraint(equalTo: bodyCard.bottomAnchor, constant: -10),
            bodyCard.widthAnchor.constraint(equalToConstant: width),
        ])
        stack.addArrangedSubview(bodyCard)

        // Every sample button and Close only dismisses the preview sheet.
        let buttonRow = NSStackView()
        buttonRow.orientation = .horizontal
        buttonRow.alignment = .centerY
        buttonRow.spacing = 8
        buttonRow.translatesAutoresizingMaskIntoConstraints = false
        buttonRow.widthAnchor.constraint(equalToConstant: width).isActive = true

        let closeBtn = NSButton(title: model.dismissTitle, target: self, action: #selector(dismissClicked(_:)))
        closeBtn.bezelStyle = .rounded
        closeBtn.keyEquivalent = "\u{1b}"
        buttonRow.addArrangedSubview(closeBtn)

        let spacer = NSView()
        spacer.setContentHuggingPriority(NSLayoutConstraint.Priority(1), for: .horizontal)
        spacer.setContentCompressionResistancePriority(NSLayoutConstraint.Priority(1), for: .horizontal)
        buttonRow.addArrangedSubview(spacer)

        for (index, label) in model.sampleButtons.enumerated() {
            let b = NSButton(title: label, target: self, action: #selector(dismissClicked(_:)))
            b.bezelStyle = .rounded
            if index == 0 {
                b.keyEquivalent = "\r"
            }
            buttonRow.addArrangedSubview(b)
        }
        stack.addArrangedSubview(buttonRow)

        root.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: root.leadingAnchor, constant: 24),
            stack.trailingAnchor.constraint(equalTo: root.trailingAnchor, constant: -24),
            stack.topAnchor.constraint(equalTo: root.topAnchor, constant: 20),
            stack.bottomAnchor.constraint(equalTo: root.bottomAnchor, constant: -20),
        ])
        panel.contentView = root
        root.layoutSubtreeIfNeeded()
        let fitted = stack.fittingSize
        panel.setContentSize(NSSize(width: width + 48, height: max(240, fitted.height + 40)))
    }

    @objc private func dismissClicked(_ sender: Any?) {
        guard let sheet = window else { return }
        if let parent = hostWindow {
            parent.endSheet(sheet)
        } else {
            sheet.close()
        }
    }
}

// MARK: - Tagged control helpers for wizard callbacks

private final class WizardPermissionButton: NSButton {
    var permissionAction: AppWizardPermissionAction?
}

private final class WizardOpenItemButton: NSButton {
    var openItem: AppWizardOpenItem?
}

// MARK: - Main App Wizard Window Controller

final class AppWizardWindowController: NSWindowController, NSWindowDelegate {
    // Domain / navigation callbacks wired by StatusBarController.
    var onMenuAction: ((MenuRow.Action) -> Void)?
    var onSelectLanguage: ((AppWizardLanguageChoice) -> Void)?
    var onToggleDesktopAppsDraft: ((Bool) -> Void)?
    var onShowExamplePrompt: (() -> Void)?
    var onDismissExamplePrompt: (() -> Void)?
    var onPermissionAction: ((AppWizardPermissionAction) -> Void)?
    var onInstallCommandLink: (() -> Void)?
    var onOpenItemAction: ((AppWizardOpenItem) -> Void)?
    var onBack: (() -> Void)?
    var onNext: (() -> Void)?
    var onSkip: (() -> Void)?
    var onFinishLater: (() -> Void)?
    var onReviewSetup: (() -> Void)?
    var onWillClose: (() -> Void)?

    private let scroll = NSScrollView()
    private let scrollDocument = FlippedView()
    private let footer = NSStackView()
    private var viewModel: AppWizardViewModel?
    private var commandLinkStepModel: CommandLinkStepModel?
    private var strings: AppStrings = .mainBundle
    private var languageOptions: [AppWizardLanguageChoice] = AppWizardLanguageChoice.allCases
    private var exampleSheetController: AppWizardExampleSheetController?

    var isShown: Bool { window?.isVisible ?? false }

    init(strings: AppStrings = .mainBundle) {
        self.strings = strings
        let window = NSWindow(
            contentRect: NSRect(origin: .zero, size: wizardWindowSize),
            styleMask: [.titled, .closable, .resizable],
            backing: .buffered,
            defer: false
        )
        window.title = strings.text("wizard.window.title")
        window.minSize = wizardWindowMinSize
        window.isReleasedWhenClosed = false
        window.center()
        super.init(window: window)
        window.delegate = self
        buildLayout(in: window)
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) is not supported")
    }

    func present() {
        guard let window = window else { return }
        render()
        showWindow(nil)
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    func update(
        viewModel: AppWizardViewModel,
        commandLinkStepModel: CommandLinkStepModel?,
        strings: AppStrings = .mainBundle
    ) {
        self.viewModel = viewModel
        self.commandLinkStepModel = commandLinkStepModel
        self.strings = strings
        window?.title = strings.text("wizard.window.title")
        if isShown {
            render()
        }
    }

    /// Show the completely standalone, read-only / dismiss-only Example approval prompt sheet.
    func presentExamplePromptSheet(_ model: AppWizardExampleSheetModel) {
        guard let hostWindow = window, exampleSheetController == nil else { return }
        let sheet = AppWizardExampleSheetController(model: model)
        exampleSheetController = sheet
        sheet.present(on: hostWindow) { [weak self] in
            self?.exampleSheetController = nil
            self?.onDismissExamplePrompt?()
        }
    }

    /// Present the RFC 0023 S4 confirmation dialog for turning `native-desktop` on or off.
    /// Cancel is the first (default) button; returns true only when the user confirms.
    func runDesktopAppsConfirmation(
        _ proposal: AppWizardDesktopAppsProposal,
        strings overrideStrings: AppStrings? = nil
    ) -> Bool {
        let activeStrings = overrideStrings ?? self.strings
        let copy = wizardDesktopAppsConfirmationCopy(proposal, strings: activeStrings)
        let alert = NSAlert()
        alert.alertStyle = copy.warns ? .warning : .informational
        alert.messageText = copy.title
        alert.informativeText = copy.body
        alert.addButton(withTitle: copy.cancelTitle)
        alert.addButton(withTitle: copy.confirmTitle)
        NSApp.activate(ignoringOtherApps: true)
        return alert.runModal() == .alertSecondButtonReturn
    }

    /// Present the "Replace the old link?" confirmation dialog for S13 `.replace`.
    /// Cancel is the first (default) button; returns true only when the user confirms.
    func runReplaceCommandLinkConfirmation(
        title: String,
        body: String,
        strings overrideStrings: AppStrings? = nil
    ) -> Bool {
        let activeStrings = overrideStrings ?? self.strings
        let alert = NSAlert()
        alert.alertStyle = .informational
        alert.messageText = title
        alert.informativeText = body
        alert.addButton(withTitle: activeStrings.text("wizard.consent.confirm.cancel"))
        alert.addButton(withTitle: activeStrings.text("wizard.command.replace-confirm.confirm"))
        NSApp.activate(ignoringOtherApps: true)
        return alert.runModal() == .alertSecondButtonReturn
    }

    func windowWillClose(_ notification: Notification) {
        onWillClose?()
    }

    func windowDidResize(_ notification: Notification) {
        if isShown { render() }
    }

    // MARK: - Layout

    private func buildLayout(in window: NSWindow) {
        let root = NSView(frame: NSRect(origin: .zero, size: wizardWindowSize))

        scroll.drawsBackground = false
        scroll.hasVerticalScroller = true
        scroll.autohidesScrollers = true
        scroll.borderType = .noBorder
        scroll.translatesAutoresizingMaskIntoConstraints = false
        scrollDocument.translatesAutoresizingMaskIntoConstraints = false
        scroll.documentView = scrollDocument
        let clip = scroll.contentView
        NSLayoutConstraint.activate([
            scrollDocument.topAnchor.constraint(equalTo: clip.topAnchor),
            scrollDocument.leadingAnchor.constraint(equalTo: clip.leadingAnchor),
            scrollDocument.trailingAnchor.constraint(equalTo: clip.trailingAnchor),
        ])

        let rule = NSBox()
        rule.boxType = .separator
        rule.translatesAutoresizingMaskIntoConstraints = false

        footer.orientation = .horizontal
        footer.alignment = .centerY
        footer.spacing = 8
        footer.translatesAutoresizingMaskIntoConstraints = false

        root.addSubview(scroll)
        root.addSubview(rule)
        root.addSubview(footer)
        NSLayoutConstraint.activate([
            scroll.leadingAnchor.constraint(equalTo: root.leadingAnchor),
            scroll.trailingAnchor.constraint(equalTo: root.trailingAnchor),
            scroll.topAnchor.constraint(equalTo: root.topAnchor),
            scroll.bottomAnchor.constraint(equalTo: rule.topAnchor),
            rule.leadingAnchor.constraint(equalTo: root.leadingAnchor),
            rule.trailingAnchor.constraint(equalTo: root.trailingAnchor),
            rule.bottomAnchor.constraint(equalTo: footer.topAnchor, constant: -12),
            footer.leadingAnchor.constraint(equalTo: root.leadingAnchor, constant: wizardContentInset),
            footer.trailingAnchor.constraint(equalTo: root.trailingAnchor, constant: -wizardContentInset),
            footer.bottomAnchor.constraint(equalTo: root.bottomAnchor, constant: -14),
        ])
        window.contentView = root
    }

    private func render() {
        for sub in scrollDocument.subviews { sub.removeFromSuperview() }
        for sub in footer.arrangedSubviews {
            footer.removeArrangedSubview(sub)
            sub.removeFromSuperview()
        }

        let contentWidth = max(420, (window?.contentLayoutRect.width ?? wizardWindowSize.width) - 2 * wizardContentInset)

        let stack = NSStackView()
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 14
        stack.translatesAutoresizingMaskIntoConstraints = false
        scrollDocument.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: scrollDocument.leadingAnchor, constant: wizardContentInset),
            stack.trailingAnchor.constraint(equalTo: scrollDocument.trailingAnchor, constant: -wizardContentInset),
            stack.topAnchor.constraint(equalTo: scrollDocument.topAnchor, constant: 22),
            stack.bottomAnchor.constraint(equalTo: scrollDocument.bottomAnchor, constant: -22),
        ])

        guard let vm = viewModel else {
            stack.addArrangedSubview(
                makeLabel(strings.text("wizard.loading"), font: .systemFont(ofSize: 15), color: .secondaryLabelColor))
            return
        }

        if let resumeNotice = vm.resumeNotice, !resumeNotice.isEmpty {
            stack.addArrangedSubview(makeNoticeBanner(resumeNotice, width: contentWidth))
        }

        switch vm.content {
        case .welcome(let w):
            fillWelcome(stack, w, width: contentWidth)
        case .service(let s):
            fillService(stack, s, width: contentWidth)
        case .clients(let c):
            fillClients(stack, c, width: contentWidth)
        case .consent(let c):
            fillConsent(stack, c, width: contentWidth)
        case .permissions(let p):
            fillPermissions(stack, p, width: contentWidth)
        case .command(let c):
            fillCommand(stack, c, stepModel: commandLinkStepModel, width: contentWidth)
        case .done(let d):
            fillDone(stack, d, width: contentWidth)
        }

        renderFooter(vm.footer)
    }

    private func renderFooter(_ f: AppWizardFooter) {
        let pos = makeLabel(f.positionText, font: .systemFont(ofSize: 11), color: .tertiaryLabelColor)
        footer.addArrangedSubview(pos)

        if f.canFinishLater {
            let later = NSButton(title: f.finishLaterTitle, target: self, action: #selector(finishLaterClicked(_:)))
            later.bezelStyle = .rounded
            later.controlSize = .small
            footer.addArrangedSubview(later)
        }

        footer.addArrangedSubview(spacerView())

        if f.canSkip {
            let skip = NSButton(title: f.skipTitle, target: self, action: #selector(skipClicked(_:)))
            skip.bezelStyle = .rounded
            footer.addArrangedSubview(skip)
        }
        if f.canGoBack {
            let back = NSButton(title: f.backTitle, target: self, action: #selector(backClicked(_:)))
            back.bezelStyle = .rounded
            footer.addArrangedSubview(back)
        }
        let next = NSButton(title: f.nextTitle, target: self, action: #selector(nextClicked(_:)))
        next.bezelStyle = .rounded
        next.keyEquivalent = "\r"
        next.isEnabled = f.canGoNext
        footer.addArrangedSubview(next)
    }

    // MARK: - Step renderers

    private func fillWelcome(_ stack: NSStackView, _ w: AppWizardWelcomeContent, width: CGFloat) {
        let icon = NSImageView(
            image: Bundle.main.image(forResource: "AppIcon") ?? makeBrowxaiMarkTemplateImage(pointSize: 72))
        icon.imageScaling = .scaleProportionallyUpOrDown
        icon.translatesAutoresizingMaskIntoConstraints = false
        icon.widthAnchor.constraint(equalToConstant: 72).isActive = true
        icon.heightAnchor.constraint(equalToConstant: 72).isActive = true
        stack.addArrangedSubview(icon)

        stack.addArrangedSubview(heading(w.title))
        stack.addArrangedSubview(paragraph(w.summary, width: width))

        // Update-check disclosure (RFC 0022 Q1).
        let updateCard = makeCard(width: width) { inner, innerWidth in
            let title = makeLabel(
                strings.text("wizard.welcome.update-card-title"),
                font: .systemFont(ofSize: 12, weight: .medium),
                color: .labelColor
            )
            let body = wrappedLabel(w.updateDisclosure, size: 12, color: .secondaryLabelColor, width: innerWidth)
            inner.addArrangedSubview(title)
            inner.addArrangedSubview(body)
        }
        stack.addArrangedSubview(updateCard)

        // Language picker writing `language` to setup-record.json.
        languageOptions = w.languageOptions
        let langCard = makeCard(width: width) { inner, innerWidth in
            let label = makeLabel(
                strings.text("wizard.welcome.language-label"),
                font: .systemFont(ofSize: 13, weight: .medium),
                color: .labelColor
            )
            let popUp = NSPopUpButton(frame: .zero, pullsDown: false)
            for option in w.languageOptions {
                popUp.addItem(withTitle: option.label(strings: strings))
            }
            if let idx = w.languageOptions.firstIndex(of: w.selectedLanguage) {
                popUp.selectItem(at: idx)
            }
            popUp.target = self
            popUp.action = #selector(languageChanged(_:))
            popUp.setContentHuggingPriority(.required, for: .horizontal)
            let row = NSStackView(views: [label, spacerView(), popUp])
            row.orientation = .horizontal
            row.alignment = .centerY
            row.spacing = 10
            inner.addArrangedSubview(fixedWidth(row, innerWidth))
        }
        stack.addArrangedSubview(langCard)
    }

    private func fillService(_ stack: NSStackView, _ s: AppWizardServiceContent, width: CGFloat) {
        stack.addArrangedSubview(heading(s.title))
        if let detail = s.detail {
            stack.addArrangedSubview(paragraph(detail, width: width))
        }

        let serviceCard = makeCard(width: width) { inner, innerWidth in
            let title = makeLabel(
                strings.text("wizard.service.card-title"),
                font: .systemFont(ofSize: 13, weight: .medium),
                color: .labelColor
            )
            let status = makeLabel(s.statusLabel, font: .systemFont(ofSize: 12), color: .secondaryLabelColor, lines: 2)
            let texts = NSStackView(views: [title, status])
            texts.orientation = .vertical
            texts.alignment = .leading
            texts.spacing = 2
            var rowViews: [NSView] = [stateDot(s.state), texts, spacerView()]
            if let actionTitle = s.actionTitle {
                let b = ActionButton(title: actionTitle, target: self, action: #selector(menuActionClicked(_:)))
                b.rowAction = s.action
                b.bezelStyle = .rounded
                b.isEnabled = s.actionEnabled
                b.setContentHuggingPriority(.required, for: .horizontal)
                rowViews.append(b)
            }
            let row = NSStackView(views: rowViews)
            row.orientation = .horizontal
            row.alignment = .centerY
            row.spacing = 10
            inner.addArrangedSubview(fixedWidth(row, innerWidth))
        }
        stack.addArrangedSubview(serviceCard)

        if s.needsPolling {
            stack.addArrangedSubview(
                wrappedLabel(
                    strings.text("wizard.service.polling-note"),
                    size: 11,
                    color: .secondaryLabelColor,
                    width: width
                ))
        }

        if let feedback = s.feedback {
            stack.addArrangedSubview(wrappedLabel(feedback, size: 12, color: .secondaryLabelColor, width: width))
            if let btnTitle = s.feedbackActionTitle, s.feedbackAction != .none, s.feedbackAction != s.action {
                let b = ActionButton(title: btnTitle, target: self, action: #selector(menuActionClicked(_:)))
                b.rowAction = s.feedbackAction
                b.bezelStyle = .rounded
                stack.addArrangedSubview(b)
            }
        }
    }

    private func fillClients(_ stack: NSStackView, _ c: AppWizardClientsContent, width: CGFloat) {
        stack.addArrangedSubview(stepHeaderWithOptional(c.title, optional: c.optional))
        stack.addArrangedSubview(paragraph(strings.text("wizard.clients.intro"), width: width))

        if !c.cards.isEmpty {
            let cardsBox = makeGroupedCard(width: width, rows: c.cards.map { card in
                { innerWidth in self.makeClientCardRow(card, width: innerWidth) }
            })
            stack.addArrangedSubview(cardsBox)
        }

        if let feedback = c.feedback, !feedback.isEmpty {
            stack.addArrangedSubview(wrappedLabel(feedback, size: 12, color: .secondaryLabelColor, width: width))
        }

        if !c.terminalSnippets.isEmpty {
            stack.addArrangedSubview(sectionTitle(strings.text("wizard.clients.terminal-commands")))
            for snippet in c.terminalSnippets {
                let snippetCard = makeCard(width: width) { inner, innerWidth in
                    let title = makeLabel(snippet.title, font: .systemFont(ofSize: 12, weight: .medium), color: .labelColor)
                    let copyBtn = ActionButton(
                        title: strings.text("wizard.action.copy"),
                        target: self,
                        action: #selector(menuActionClicked(_:))
                    )
                    copyBtn.rowAction = .copyText(snippet.text)
                    copyBtn.bezelStyle = .rounded
                    copyBtn.controlSize = .small
                    copyBtn.setContentHuggingPriority(.required, for: .horizontal)
                    let header = NSStackView(views: [title, spacerView(), copyBtn])
                    header.orientation = .horizontal
                    header.alignment = .centerY
                    inner.addArrangedSubview(fixedWidth(header, innerWidth))

                    let code = makeLabel(
                        snippet.text,
                        font: .monospacedSystemFont(ofSize: 11, weight: .regular),
                        color: .labelColor,
                        lines: 4
                    )
                    code.lineBreakMode = .byCharWrapping
                    code.isSelectable = true
                    code.preferredMaxLayoutWidth = innerWidth
                    inner.addArrangedSubview(fixedWidth(code, innerWidth))
                }
                stack.addArrangedSubview(snippetCard)
            }
        }
    }

    private func fillConsent(_ stack: NSStackView, _ c: AppWizardConsentContent, width: CGFloat) {
        stack.addArrangedSubview(heading(c.title))
        if let recorded = c.recordedStatusLabel {
            stack.addArrangedSubview(
                wrappedLabel(recorded, size: 12, color: .secondaryLabelColor, width: width))
        }

        // Default capabilities in plain words.
        let defaultsCard = makeCard(width: width) { inner, innerWidth in
            inner.addArrangedSubview(
                makeLabel(
                    strings.text("wizard.consent.defaults-title"),
                    font: .systemFont(ofSize: 13, weight: .medium),
                    color: .labelColor
                ))
            inner.addArrangedSubview(wrappedLabel(c.defaultsSummary, size: 12, color: .secondaryLabelColor, width: innerWidth))
        }
        stack.addArrangedSubview(defaultsCard)

        // Desktop apps switch (native-desktop, routed through RFC 0023 S4 gate on Continue).
        let desktopCard = makeCard(width: width) { inner, innerWidth in
            let desktopTitle = strings.text("wizard.consent.desktop-title")
            let title = makeLabel(desktopTitle, font: .systemFont(ofSize: 13, weight: .medium), color: .labelColor)
            let subtitle = wrappedLabel(
                strings.text("wizard.consent.desktop-subtitle"),
                size: 12,
                color: .secondaryLabelColor,
                width: innerWidth - 60
            )
            let texts = NSStackView(views: [title, subtitle])
            texts.orientation = .vertical
            texts.alignment = .leading
            texts.spacing = 2
            let toggle = NSSwitch()
            toggle.state = c.desktopAppsEnabled ? .on : .off
            toggle.target = self
            toggle.action = #selector(desktopAppsSwitchChanged(_:))
            toggle.setAccessibilityLabel(desktopTitle)
            toggle.setContentHuggingPriority(.required, for: .horizontal)
            let row = NSStackView(views: [texts, spacerView(), toggle])
            row.orientation = .horizontal
            row.alignment = .centerY
            row.spacing = 12
            inner.addArrangedSubview(fixedWidth(row, innerWidth))
        }
        stack.addArrangedSubview(desktopCard)

        // Approvals summary + isolated "Show an example" button.
        let approvalsCard = makeCard(width: width) { inner, innerWidth in
            inner.addArrangedSubview(
                makeLabel(
                    strings.text("wizard.consent.approvals-title"),
                    font: .systemFont(ofSize: 13, weight: .medium),
                    color: .labelColor
                ))
            for line in c.approvalsSummaryLines {
                inner.addArrangedSubview(wrappedLabel(line, size: 12, color: .secondaryLabelColor, width: innerWidth))
            }
            let exampleBtn = NSButton(
                title: strings.text("wizard.consent.show-example"),
                target: self,
                action: #selector(showExampleClicked(_:))
            )
            exampleBtn.bezelStyle = .rounded
            exampleBtn.controlSize = .small
            inner.addArrangedSubview(exampleBtn)
        }
        stack.addArrangedSubview(approvalsCard)

        if let feedback = c.feedback, !feedback.isEmpty {
            stack.addArrangedSubview(wrappedLabel(feedback, size: 12, color: .systemOrange, width: width))
        }
    }

    private func fillPermissions(_ stack: NSStackView, _ p: AppWizardPermissionsContent, width: CGFloat) {
        stack.addArrangedSubview(heading(p.title))
        stack.addArrangedSubview(paragraph(p.helperPromptSummary, width: width))

        for row in p.rows {
            let rowDotState: PopoverRowState = (row.status == .granted) ? .ok : .warning
            let card = makeCard(width: width) { inner, innerWidth in
                let title = makeLabel(row.title, font: .systemFont(ofSize: 13, weight: .medium), color: .labelColor)
                let status = makeLabel(row.statusLabel, font: .systemFont(ofSize: 12), color: .secondaryLabelColor)
                let helperNote = wrappedLabel(row.helperPromptNote, size: 11, color: .secondaryLabelColor, width: innerWidth - 140)
                let texts = NSStackView(views: [title, status, helperNote])
                texts.orientation = .vertical
                texts.alignment = .leading
                texts.spacing = 2

                var trailingViews: [NSView] = []
                if let actionTitle = row.actionTitle, let permAction = row.action {
                    let b = WizardPermissionButton(
                        title: actionTitle, target: self, action: #selector(permissionButtonClicked(_:)))
                    b.permissionAction = permAction
                    b.bezelStyle = .rounded
                    b.isEnabled = row.actionEnabled
                    b.setContentHuggingPriority(.required, for: .horizontal)
                    trailingViews.append(b)
                }
                // Secondary actions for Screen Recording so the user can always reach
                // Open Settings or Restart helper without getting stuck.
                if row.kind == .screenRecording && row.status == .needsRelaunch {
                    let openBtn = WizardPermissionButton(
                        title: strings.text("wizard.permissions.action.open-settings"),
                        target: self,
                        action: #selector(permissionButtonClicked(_:))
                    )
                    openBtn.permissionAction = .openSettings(.screenRecording)
                    openBtn.bezelStyle = .rounded
                    openBtn.controlSize = .small
                    openBtn.setContentHuggingPriority(.required, for: .horizontal)
                    trailingViews.append(openBtn)
                } else if row.kind == .screenRecording && row.status == .denied {
                    let restartBtn = WizardPermissionButton(
                        title: strings.text("wizard.permissions.action.restart-helper"),
                        target: self,
                        action: #selector(permissionButtonClicked(_:))
                    )
                    restartBtn.permissionAction = .restartHelper
                    restartBtn.bezelStyle = .rounded
                    restartBtn.controlSize = .small
                    restartBtn.isEnabled = row.actionEnabled
                    restartBtn.setContentHuggingPriority(.required, for: .horizontal)
                    trailingViews.append(restartBtn)
                }

                let buttonStack = NSStackView(views: trailingViews)
                buttonStack.orientation = .vertical
                buttonStack.alignment = .trailing
                buttonStack.spacing = 6

                let topRow = NSStackView(views: [stateDot(rowDotState), texts, spacerView(), buttonStack])
                topRow.orientation = .horizontal
                topRow.alignment = .centerY
                topRow.spacing = 10
                inner.addArrangedSubview(fixedWidth(topRow, innerWidth))

                if let hint = row.relaunchHint {
                    let hintLabel = wrappedLabel(hint, size: 12, color: .systemOrange, width: innerWidth)
                    inner.addArrangedSubview(hintLabel)
                } else if row.kind == .screenRecording && row.status == .denied {
                    let note = wrappedLabel(
                        strings.text("wizard.permissions.screen-recording-denied-note"),
                        size: 11,
                        color: .secondaryLabelColor,
                        width: innerWidth
                    )
                    inner.addArrangedSubview(note)
                }
            }
            stack.addArrangedSubview(card)
        }

        if p.needsPolling {
            stack.addArrangedSubview(
                wrappedLabel(
                    strings.text("wizard.permissions.polling-note"),
                    size: 11,
                    color: .secondaryLabelColor,
                    width: width
                ))
        }
    }

    private func fillCommand(
        _ stack: NSStackView,
        _ c: AppWizardCommandContent,
        stepModel: CommandLinkStepModel?,
        width: CGFloat
    ) {
        stack.addArrangedSubview(stepHeaderWithOptional(c.title, optional: c.optional))

        let headline = stepModel?.title ?? c.headline
        let summary: String
        if let stepModel = stepModel {
            summary = stepModel.summary
        } else if let target = c.targetDescription {
            summary = strings.text("wizard.command.step.link", ["location": target])
        } else {
            summary = c.statusLabel
        }
        let dotState: PopoverRowState = (stepModel?.isDone == true || c.status == .linked)
            ? .ok
            : (c.status == .shadowed ? .warning : .off)
        let actionTitle = stepModel?.primaryButtonTitle ?? c.actionTitle
        let canInstall = (stepModel?.canInstall ?? (c.actionTitle != nil)) && c.actionEnabled

        let card = makeCard(width: width) { inner, innerWidth in
            let title = makeLabel(headline, font: .systemFont(ofSize: 13, weight: .medium), color: .labelColor)
            let body = wrappedLabel(summary, size: 12, color: .secondaryLabelColor, width: innerWidth - 130)
            let texts = NSStackView(views: [title, body])
            texts.orientation = .vertical
            texts.alignment = .leading
            texts.spacing = 2

            var rowViews: [NSView] = [stateDot(dotState), texts, spacerView()]
            if let btnTitle = actionTitle {
                let installBtn = NSButton(
                    title: btnTitle, target: self, action: #selector(installCommandLinkClicked(_:)))
                installBtn.bezelStyle = .rounded
                installBtn.isEnabled = canInstall
                installBtn.setContentHuggingPriority(.required, for: .horizontal)
                rowViews.append(installBtn)
            }
            let row = NSStackView(views: rowViews)
            row.orientation = .horizontal
            row.alignment = .centerY
            row.spacing = 10
            inner.addArrangedSubview(fixedWidth(row, innerWidth))

            if let detail = stepModel?.detail, !detail.isEmpty {
                inner.addArrangedSubview(wrappedLabel(detail, size: 11, color: .secondaryLabelColor, width: innerWidth))
            }
        }
        stack.addArrangedSubview(card)

        if let exportLine = stepModel?.exportLine {
            let exportCard = makeCard(width: width) { inner, innerWidth in
                let code = makeLabel(
                    exportLine,
                    font: .monospacedSystemFont(ofSize: 11, weight: .regular),
                    color: .labelColor,
                    lines: 2
                )
                code.isSelectable = true
                let copyBtn = ActionButton(
                    title: strings.text("wizard.action.copy"),
                    target: self,
                    action: #selector(menuActionClicked(_:))
                )
                copyBtn.rowAction = .copyText(exportLine)
                copyBtn.bezelStyle = .rounded
                copyBtn.controlSize = .small
                copyBtn.setContentHuggingPriority(.required, for: .horizontal)
                let row = NSStackView(views: [code, spacerView(), copyBtn])
                row.orientation = .horizontal
                row.alignment = .centerY
                row.spacing = 8
                inner.addArrangedSubview(fixedWidth(row, innerWidth))
            }
            stack.addArrangedSubview(exportCard)
        }

        if let result = c.resultMessage, !result.isEmpty {
            stack.addArrangedSubview(wrappedLabel(result, size: 12, color: .secondaryLabelColor, width: width))
        }
    }

    private func fillDone(_ stack: NSStackView, _ d: AppWizardDoneContent, width: CGFloat) {
        stack.addArrangedSubview(heading(d.title))
        stack.addArrangedSubview(paragraph(d.subtitle, width: width))

        if !d.openItems.isEmpty {
            let openCard = makeGroupedCard(width: width, rows: d.openItems.map { item in
                { innerWidth in
                    let title = makeLabel(item.title, font: .systemFont(ofSize: 13, weight: .medium), color: .labelColor)
                    let body = self.wrappedLabel(item.body, size: 12, color: .secondaryLabelColor, width: innerWidth - 140)
                    let texts = NSStackView(views: [title, body])
                    texts.orientation = .vertical
                    texts.alignment = .leading
                    texts.spacing = 2
                    let btn = WizardOpenItemButton(
                        title: item.actionTitle, target: self, action: #selector(self.openItemClicked(_:)))
                    btn.openItem = item
                    btn.bezelStyle = .rounded
                    btn.controlSize = .small
                    btn.setContentHuggingPriority(.required, for: .horizontal)
                    let row = NSStackView(views: [self.stateDot(.warning), texts, self.spacerView(), btn])
                    row.orientation = .horizontal
                    row.alignment = .centerY
                    row.spacing = 10
                    return self.fixedWidth(row, innerWidth)
                }
            })
            stack.addArrangedSubview(openCard)
        }

        let reviewBtn = NSButton(
            title: d.reviewSetupTitle, target: self, action: #selector(reviewSetupClicked(_:)))
        reviewBtn.bezelStyle = .rounded
        let openCompanionBtn = ActionButton(
            title: strings.text("popover.footer.open"), target: self, action: #selector(menuActionClicked(_:)))
        openCompanionBtn.rowAction = .openCompanion
        openCompanionBtn.bezelStyle = .rounded
        let actions = NSStackView(views: [reviewBtn, openCompanionBtn])
        actions.orientation = .horizontal
        actions.spacing = 8
        stack.addArrangedSubview(actions)
    }

    // MARK: - Shared visual helpers

    private func heading(_ text: String) -> NSView {
        makeLabel(text, font: .systemFont(ofSize: 22, weight: .semibold), color: .labelColor, lines: 2)
    }

    private func stepHeaderWithOptional(_ title: String, optional: Bool) -> NSView {
        guard optional else { return heading(title) }
        let badge = makeLabel(
            strings.text("wizard.badge.optional"),
            font: .systemFont(ofSize: 11, weight: .medium),
            color: .secondaryLabelColor
        )
        let row = NSStackView(views: [heading(title), badge])
        row.orientation = .horizontal
        row.alignment = .lastBaseline
        row.spacing = 8
        return row
    }

    private func paragraph(_ text: String, width: CGFloat) -> NSView {
        wrappedLabel(text, size: 13, color: .secondaryLabelColor, width: width)
    }

    private func sectionTitle(_ text: String) -> NSView {
        makeLabel(text, font: .systemFont(ofSize: 11, weight: .semibold), color: .secondaryLabelColor)
    }

    private func wrappedLabel(_ text: String, size: CGFloat, color: NSColor, width: CGFloat, lines: Int = 6) -> NSView {
        let label = makeLabel(text, font: .systemFont(ofSize: size), color: color, lines: lines)
        label.preferredMaxLayoutWidth = width
        return fixedWidth(label, width)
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

    private func makeNoticeBanner(_ text: String, width: CGFloat) -> NSView {
        makeCard(width: width) { inner, innerWidth in
            inner.addArrangedSubview(wrappedLabel(text, size: 12, color: .labelColor, width: innerWidth, lines: 3))
        }
    }

    private func makeCard(width: CGFloat, build: (NSStackView, CGFloat) -> Void) -> NSView {
        let card = CardView()
        let inner = NSStackView()
        inner.orientation = .vertical
        inner.alignment = .leading
        inner.spacing = 8
        inner.translatesAutoresizingMaskIntoConstraints = false
        let innerWidth = width - 28
        build(inner, innerWidth)
        card.addSubview(inner)
        NSLayoutConstraint.activate([
            inner.leadingAnchor.constraint(equalTo: card.leadingAnchor, constant: 14),
            inner.trailingAnchor.constraint(equalTo: card.trailingAnchor, constant: -14),
            inner.topAnchor.constraint(equalTo: card.topAnchor, constant: 10),
            inner.bottomAnchor.constraint(equalTo: card.bottomAnchor, constant: -10),
        ])
        return fixedWidth(card, width)
    }

    private func makeGroupedCard(width: CGFloat, rows: [(CGFloat) -> NSView]) -> NSView {
        let card = CardView()
        let inner = NSStackView()
        inner.orientation = .vertical
        inner.alignment = .leading
        inner.spacing = 10
        inner.translatesAutoresizingMaskIntoConstraints = false
        let innerWidth = width - 28
        for (index, makeRow) in rows.enumerated() {
            if index > 0 {
                let rule = NSBox()
                rule.boxType = .separator
                rule.translatesAutoresizingMaskIntoConstraints = false
                inner.addArrangedSubview(rule)
                rule.widthAnchor.constraint(equalToConstant: innerWidth).isActive = true
            }
            inner.addArrangedSubview(makeRow(innerWidth))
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

    private func makeClientCardRow(_ card: McpClientCard, width: CGFloat) -> NSView {
        let title = makeLabel(card.title, font: .systemFont(ofSize: 13, weight: .medium), color: .labelColor)
        let headline = makeLabel(card.headline, font: .systemFont(ofSize: 12), color: .labelColor)
        let detail = makeLabel(card.detail, font: .systemFont(ofSize: 11), color: .secondaryLabelColor, lines: 3)
        let texts = NSStackView(views: [title, headline, detail])
        texts.orientation = .vertical
        texts.alignment = .leading
        texts.spacing = 1
        var views: [NSView] = [stateDot(card.state), texts, spacerView()]
        for model in card.buttons {
            let b = ActionButton(title: model.title, target: self, action: #selector(menuActionClicked(_:)))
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

    // MARK: - Control targets

    @objc private func menuActionClicked(_ sender: Any) {
        if let carrier = sender as? RowActionCarrying {
            onMenuAction?(carrier.rowAction)
        }
    }

    @objc private func languageChanged(_ sender: NSPopUpButton) {
        let idx = sender.indexOfSelectedItem
        guard idx >= 0, idx < languageOptions.count else { return }
        onSelectLanguage?(languageOptions[idx])
    }

    @objc private func desktopAppsSwitchChanged(_ sender: NSSwitch) {
        onToggleDesktopAppsDraft?(sender.state == .on)
    }

    @objc private func showExampleClicked(_ sender: Any?) {
        onShowExamplePrompt?()
    }

    @objc private func permissionButtonClicked(_ sender: Any) {
        if let btn = sender as? WizardPermissionButton, let action = btn.permissionAction {
            onPermissionAction?(action)
        }
    }

    @objc private func installCommandLinkClicked(_ sender: Any?) {
        onInstallCommandLink?()
    }

    @objc private func openItemClicked(_ sender: Any) {
        if let btn = sender as? WizardOpenItemButton, let item = btn.openItem {
            onOpenItemAction?(item)
        }
    }

    @objc private func backClicked(_ sender: Any?) {
        onBack?()
    }

    @objc private func nextClicked(_ sender: Any?) {
        onNext?()
    }

    @objc private func skipClicked(_ sender: Any?) {
        onSkip?()
    }

    @objc private func finishLaterClicked(_ sender: Any?) {
        onFinishLater?()
    }

    @objc private func reviewSetupClicked(_ sender: Any?) {
        onReviewSetup?()
    }
}
