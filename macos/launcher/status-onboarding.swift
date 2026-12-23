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
private let wizardWindowMinSize = NSSize(width: 600, height: 460)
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

        stack.addArrangedSubview(makeGroupedCard(width: width) { inner in
            [makeWrappedLabel(model.body, size: 12, color: .labelColor, width: inner, lines: 20)]
        })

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

        buttonRow.addArrangedSubview(makeSpacer())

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
    /// A control was used, so it may show a state the view model does not have.
    private var controlTouched = false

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
        // The refresh runs every few seconds. Rebuilding an unchanged step would close the
        // language menu and drop a press in progress and the keyboard focus.
        let title = strings.text("wizard.window.title")
        let changed = self.viewModel != viewModel || self.commandLinkStepModel != commandLinkStepModel
            || window?.title != title
        self.viewModel = viewModel
        self.commandLinkStepModel = commandLinkStepModel
        self.strings = strings
        window?.title = title
        if isShown && (changed || controlTouched) {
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
        return runChangeConfirmation(
            title: copy.title, body: copy.body, confirmLabel: copy.confirmTitle, cancelLabel: copy.cancelTitle,
            warns: copy.warns)
    }

    /// Present the "Replace the old link?" confirmation dialog for S13 `.replace`.
    /// Cancel is the first (default) button; returns true only when the user confirms.
    func runReplaceCommandLinkConfirmation(
        title: String,
        body: String,
        strings overrideStrings: AppStrings? = nil
    ) -> Bool {
        let activeStrings = overrideStrings ?? self.strings
        return runChangeConfirmation(
            title: title, body: body, confirmLabel: activeStrings.text("wizard.command.replace-confirm.confirm"),
            cancelLabel: activeStrings.text("wizard.consent.confirm.cancel"))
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
        controlTouched = false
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
                makeWrappedLabel(strings.text("wizard.loading"), size: 13, width: contentWidth))
            return
        }

        if let resumeNotice = vm.resumeNotice, !resumeNotice.isEmpty {
            stack.addArrangedSubview(makeWrappedLabel(resumeNotice, size: 12, width: contentWidth))
        }

        if let failure = vm.recordFailure {
            stack.addArrangedSubview(makeNoticeRow(failure, width: contentWidth))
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
            footer.addArrangedSubview(plainButton(f.finishLaterTitle, #selector(finishLaterClicked(_:))))
        }
        footer.addArrangedSubview(makeSpacer())
        if f.canSkip { footer.addArrangedSubview(plainButton(f.skipTitle, #selector(skipClicked(_:)))) }
        if f.canGoBack { footer.addArrangedSubview(plainButton(f.backTitle, #selector(backClicked(_:)))) }
        let next = plainButton(f.nextTitle, #selector(nextClicked(_:)))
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

        // Language picker writing `language` to setup-record.json.
        languageOptions = w.languageOptions
        let languageTitle = strings.text("wizard.welcome.language-label")
        let popUp = NSPopUpButton(frame: .zero, pullsDown: false)
        for option in w.languageOptions {
            popUp.addItem(withTitle: option.label(strings: strings))
        }
        if let idx = w.languageOptions.firstIndex(of: w.selectedLanguage) {
            popUp.selectItem(at: idx)
        }
        popUp.target = self
        popUp.action = #selector(languageChanged(_:))
        popUp.setAccessibilityLabel(languageTitle)
        popUp.setContentHuggingPriority(.required, for: .horizontal)

        stack.addArrangedSubview(makeGroupedCard(width: width) { inner in
            [
                // Update-check disclosure (RFC 0022 Q1).
                makeDetailRow(
                    title: strings.text("wizard.welcome.update-card-title"), detail: w.updateDisclosure, width: inner),
                makeDetailRow(title: languageTitle, detail: "", controls: [popUp], width: inner),
            ]
        })
    }

    private func fillService(_ stack: NSStackView, _ s: AppWizardServiceContent, width: CGFloat) {
        stack.addArrangedSubview(heading(s.title))
        if let detail = s.detail {
            stack.addArrangedSubview(paragraph(detail, width: width))
        }

        stack.addArrangedSubview(makeGroupedCard(width: width) { inner in
            [makeDetailRow(
                title: strings.text("wizard.service.card-title"), detail: s.statusLabel,
                attention: s.state == .warning,
                controls: s.actionTitle.map { [menuButton($0, action: s.action, enabled: s.actionEnabled)] } ?? [],
                width: inner)]
        })

        if s.needsPolling {
            stack.addArrangedSubview(
                makeWrappedLabel(strings.text("wizard.service.polling-note"), size: 11, width: width))
        }

        if let feedback = s.feedback {
            addFeedback(stack, feedback, width: width)
            if let btnTitle = s.feedbackActionTitle, s.feedbackAction != .none, s.feedbackAction != s.action {
                stack.addArrangedSubview(menuButton(btnTitle, action: s.feedbackAction))
            }
        }
    }

    private func fillClients(_ stack: NSStackView, _ c: AppWizardClientsContent, width: CGFloat) {
        stack.addArrangedSubview(stepHeaderWithOptional(c.title, optional: c.optional))
        stack.addArrangedSubview(paragraph(strings.text("wizard.clients.intro"), width: width))

        if !c.cards.isEmpty {
            stack.addArrangedSubview(makeGroupedCard(width: width) { inner in
                c.cards.map {
                    makeMcpClientRow($0, width: inner, target: self, selector: #selector(menuActionClicked(_:)))
                }
            })
        }
        addFeedback(stack, c.feedback, width: width)

        if !c.terminalSnippets.isEmpty {
            stack.addArrangedSubview(makeSectionTitle(strings.text("wizard.clients.terminal-commands")))
            for snippet in c.terminalSnippets {
                stack.addArrangedSubview(snippetCard(title: snippet.title, text: snippet.text, width: width))
            }
        }
    }

    private func fillConsent(_ stack: NSStackView, _ c: AppWizardConsentContent, width: CGFloat) {
        stack.addArrangedSubview(heading(c.title))
        if let recorded = c.recordedStatusLabel {
            stack.addArrangedSubview(makeWrappedLabel(recorded, size: 12, width: width))
        }

        // Desktop apps switch (native-desktop, routed through RFC 0023 S4 gate on Continue).
        let desktopTitle = strings.text("wizard.consent.desktop-title")
        let desktop = NSSwitch()
        desktop.state = c.desktopAppsEnabled ? .on : .off
        desktop.isEnabled = !c.isSaving
        desktop.target = self
        desktop.action = #selector(desktopAppsSwitchChanged(_:))
        desktop.setAccessibilityLabel(desktopTitle)
        desktop.setContentHuggingPriority(.required, for: .horizontal)

        stack.addArrangedSubview(makeGroupedCard(width: width) { inner in
            [
                makeDetailRow(
                    title: strings.text("wizard.consent.defaults-title"), detail: c.defaultsSummary, width: inner),
                makeDetailRow(
                    title: desktopTitle, detail: strings.text("wizard.consent.desktop-subtitle"),
                    controls: [desktop], width: inner),
                makeDetailRow(
                    title: strings.text("wizard.consent.approvals-title"),
                    detail: c.approvalsSummaryLines.joined(separator: " "),
                    controls: [plainButton(
                        strings.text("wizard.consent.show-example"), #selector(showExampleClicked(_:)), small: true)],
                    width: inner),
            ]
        })
        if c.isSaving {
            addFeedback(stack, c.feedback, width: width)
        } else if let feedback = c.feedback, !feedback.isEmpty {
            stack.addArrangedSubview(makeNoticeRow(feedback, width: width))
        }
    }

    private func fillPermissions(_ stack: NSStackView, _ p: AppWizardPermissionsContent, width: CGFloat) {
        stack.addArrangedSubview(heading(p.title))
        stack.addArrangedSubview(paragraph(p.helperPromptSummary, width: width))

        stack.addArrangedSubview(makeGroupedCard(width: width) { inner in
            p.rows.map { row in
                let recording = row.kind == .screenRecording
                var controls: [NSView] = []
                if let actionTitle = row.actionTitle, let action = row.action {
                    controls.append(permissionButton(actionTitle, action: action, enabled: row.actionEnabled))
                }
                // Secondary actions for Screen Recording so the user can always reach
                // Open Settings or Restart helper without getting stuck.
                if recording && row.status == .needsRelaunch {
                    controls.append(permissionButton(
                        strings.text("wizard.permissions.action.open-settings"),
                        action: .openSettings(.screenRecording), enabled: true))
                } else if recording && row.status == .denied {
                    controls.append(permissionButton(
                        strings.text("wizard.permissions.action.restart-helper"),
                        action: .restartHelper, enabled: row.actionEnabled))
                }
                let hint = row.relaunchHint ?? (recording && row.status == .denied
                    ? strings.text("wizard.permissions.screen-recording-denied-note") : nil)
                return makeDetailRow(
                    title: row.title, attention: row.status != .granted,
                    controls: controls.isEmpty ? [] : [makeControlColumn(controls)], width: inner
                ) { textWidth in
                    [row.statusLabel, hint].compactMap { $0 }.map { makeWrappedLabel($0, size: 11, width: textWidth) }
                }
            }
        })

        addFeedback(stack, p.feedback, width: width)
        if p.needsPolling {
            stack.addArrangedSubview(
                makeWrappedLabel(strings.text("wizard.permissions.polling-note"), size: 11, width: width))
        }
    }

    private func fillCommand(
        _ stack: NSStackView,
        _ c: AppWizardCommandContent,
        stepModel: CommandLinkStepModel?,
        width: CGFloat
    ) {
        stack.addArrangedSubview(stepHeaderWithOptional(c.title, optional: c.optional))

        let summary: String
        if let stepModel = stepModel {
            summary = stepModel.summary
        } else if let target = c.targetDescription {
            summary = strings.text("wizard.command.step.link", ["location": target])
        } else {
            summary = c.statusLabel
        }
        let done = stepModel?.isDone == true || c.status == .linked
        let canInstall = (stepModel?.canInstall ?? (c.actionTitle != nil)) && c.actionEnabled
        let install = (stepModel?.primaryButtonTitle ?? c.actionTitle).map { title -> NSButton in
            let button = plainButton(title, #selector(installCommandLinkClicked(_:)), small: true)
            button.isEnabled = canInstall
            return button
        }

        stack.addArrangedSubview(makeGroupedCard(width: width) { inner in
            [makeDetailRow(
                title: stepModel?.title ?? c.headline, attention: !done && c.status == .shadowed,
                controls: [install].compactMap { $0 }, width: inner
            ) { textWidth in
                [summary, stepModel?.detail].compactMap { $0 }.filter { !$0.isEmpty }
                    .map { makeWrappedLabel($0, size: 11, width: textWidth) }
            }]
        })

        if let exportLine = stepModel?.exportLine {
            stack.addArrangedSubview(
                snippetCard(title: strings.text("wizard.clients.snippet.run-once"), text: exportLine, width: width))
        }
        addFeedback(stack, c.resultMessage, width: width)
    }

    private func fillDone(_ stack: NSStackView, _ d: AppWizardDoneContent, width: CGFloat) {
        stack.addArrangedSubview(heading(d.title))
        stack.addArrangedSubview(paragraph(d.subtitle, width: width))

        if !d.openItems.isEmpty {
            stack.addArrangedSubview(makeGroupedCard(width: width) { inner in
                d.openItems.map { item in
                    let btn = WizardOpenItemButton(
                        title: item.actionTitle, target: self, action: #selector(openItemClicked(_:)))
                    btn.openItem = item
                    style(btn, small: true)
                    return makeDetailRow(
                        title: item.title, detail: item.body, attention: true, controls: [btn], width: inner)
                }
            })
        }

        stack.addArrangedSubview(makeHorizontalRow([
            plainButton(d.reviewSetupTitle, #selector(reviewSetupClicked(_:))),
            menuButton(strings.text("popover.footer.open"), action: .openCompanion, small: false),
        ]))
    }

    // MARK: - Pieces the steps share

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
        let row = makeHorizontalRow([heading(title), badge])
        row.alignment = .lastBaseline
        return row
    }

    private func paragraph(_ text: String, width: CGFloat) -> NSView {
        makeWrappedLabel(text, size: 13, width: width)
    }

    private func addFeedback(_ stack: NSStackView, _ text: String?, width: CGFloat) {
        guard let text = text, !text.isEmpty else { return }
        stack.addArrangedSubview(makeWrappedLabel(text, size: 12, width: width))
    }

    private func snippetCard(title: String, text: String, width: CGFloat) -> NSView {
        makeSnippetCard(
            title: title, detail: "", text: text, copyTitle: strings.text("wizard.action.copy"), width: width,
            target: self, selector: #selector(menuActionClicked(_:)))
    }

    private func style(_ button: NSButton, small: Bool) {
        button.bezelStyle = .rounded
        if small { button.controlSize = .small }
        button.setContentHuggingPriority(.required, for: .horizontal)
    }

    private func plainButton(_ title: String, _ action: Selector, small: Bool = false) -> NSButton {
        let button = NSButton(title: title, target: self, action: action)
        style(button, small: small)
        return button
    }

    private func menuButton(
        _ title: String, action: MenuRow.Action, enabled: Bool = true, small: Bool = true
    ) -> NSButton {
        makeActionButton(
            title, action: action, enabled: enabled, small: small, target: self,
            selector: #selector(menuActionClicked(_:)))
    }

    private func permissionButton(_ title: String, action: AppWizardPermissionAction, enabled: Bool) -> NSButton {
        let button = WizardPermissionButton(title: title, target: self, action: #selector(permissionButtonClicked(_:)))
        button.permissionAction = action
        button.isEnabled = enabled
        style(button, small: true)
        return button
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
        run { onSelectLanguage?(languageOptions[idx]) }
    }

    @objc private func desktopAppsSwitchChanged(_ sender: NSSwitch) {
        run { onToggleDesktopAppsDraft?(sender.state == .on) }
    }

    /// Run a change, then put the control back when the change did not redraw the step.
    private func run(_ change: () -> Void) {
        controlTouched = true
        change()
        if controlTouched { render() }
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
