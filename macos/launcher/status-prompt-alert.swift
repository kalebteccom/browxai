// The AppKit side of the prompts: an app-modal NSAlert for the `PromptPresenter`
// seam, with a pop-up menu, a text field, or the desktop "Always allow"
// checkbox + help line under the text when the prompt needs one. Thin on
// purpose; the text, the buttons, the accessory and every decision come from
// status-prompt-model.swift and status-approval-model.swift.
//
// The app is a menu-bar (accessory) app, so it activates itself before the
// alert goes up, or the alert would open behind the app that asked (a browser,
// say). The first button is the default, so Return picks it. A key monitor
// turns Escape into the `.cancel` response, which the model maps per kind.
// The "Always allow" checkbox starts clear on every prompt and is never given
// initial key focus (RFC 0025 section 4).
// `abort` ends the modal session when the prompt is abandoned, whatever
// accessory is up.
//
// Typed input: the field's text is copied once, into the return, and the field
// is cleared before `done` runs. Nothing here logs it.

import AppKit
import Foundation

/// Draw Browxai's own application icon with the target app's icon composited as
/// a bottom-right badge (~45% of the icon width) so an untrusted app cannot
/// spoof Browxai's identity on the security prompt (RFC 0025 Slice P5).
func compositeDesktopAlertIcon(appIcon: NSImage?, targetIcon: NSImage) -> NSImage {
    let side: CGFloat = 64
    let canvasSize = NSSize(width: side, height: side)
    return NSImage(size: canvasSize, flipped: false) { rect in
        appIcon?.draw(
            in: rect, from: .zero, operation: .sourceOver, fraction: 1.0)
        let badgeSide = (side * 0.45).rounded()
        let badgeRect = NSRect(x: side - badgeSide, y: 0, width: badgeSide, height: badgeSide)
        targetIcon.draw(
            in: badgeRect, from: .zero, operation: .sourceOver, fraction: 1.0)
        return true
    }
}

/// A pop-up menu of choices under a placeholder. The button that sends the choice stays disabled
/// until the person picks one, so no answer goes out that nobody chose.
private final class ChoicePopUpButton: NSPopUpButton {
    private weak var sendButton: NSButton?

    init(width: CGFloat, placeholder: String, items: [String], sendButton: NSButton?) {
        self.sendButton = sendButton
        super.init(frame: NSRect(x: 0, y: 0, width: width, height: 26), pullsDown: false)
        autoenablesItems = false
        // Items go in one by one: `addItems(withTitles:)` merges equal titles.
        for title in [placeholder] + items { menu?.addItem(NSMenuItem(title: title, action: nil, keyEquivalent: "")) }
        item(at: 0)?.isEnabled = false
        selectItem(at: 0)
        target = self
        action = #selector(picked(_:))
        sendButton?.isEnabled = false
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }

    var pickedChoice: Int? { promptPickedChoice(menuIndex: indexOfSelectedItem) }

    @objc private func picked(_ sender: Any?) { sendButton?.isEnabled = pickedChoice != nil }
}

final class NSAlertPromptPresenter: PromptPresenter {
    private var showing = false
    private var abortRequested = false
    private let onBeforeShow: (() -> Void)?
    /// Wide enough for a 100-character choice in the pop-up menu or wrapped help text.
    private let accessoryWidth: CGFloat = 320

    init(onBeforeShow: (() -> Void)? = nil) {
        self.onBeforeShow = onBeforeShow
    }

    func show(_ content: PromptContent, done: @escaping (PromptReturn) -> Void) {
        abortRequested = false
        // On the next turn, so the caller's flow update finishes first.
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            if self.abortRequested {
                self.abortRequested = false
                done(PromptReturn(press: .abandoned))
                return
            }
            let alert = NSAlert()
            alert.alertStyle = content.needsOwnerAuthentication ? .warning : .informational
            if let iconPath = content.iconPath, !iconPath.isEmpty {
                let targetIcon = NSWorkspace.shared.icon(forFile: iconPath)
                alert.icon = compositeDesktopAlertIcon(
                    appIcon: NSApp.applicationIconImage, targetIcon: targetIcon)
            } else {
                alert.icon = NSApp.applicationIconImage
            }
            alert.messageText = content.title
            alert.informativeText = content.informative
            let buttons = content.buttons.map { alert.addButton(withTitle: $0) }
            var popUp: ChoicePopUpButton?
            var field: NSTextField?
            var rememberBox: NSButton?
            switch content.accessory {
            case .none:
                break
            case .choices(let items):
                let menu = ChoicePopUpButton(
                    width: self.accessoryWidth, placeholder: content.choicePlaceholder, items: items,
                    sendButton: content.actions.firstIndex(of: .pickSelected).map { buttons[$0] })
                alert.accessoryView = menu
                popUp = menu
            case .text(let secret):
                let frame = NSRect(x: 0, y: 0, width: self.accessoryWidth, height: 24)
                let input = secret ? NSSecureTextField(frame: frame) : NSTextField(frame: frame)
                input.usesSingleLineMode = true
                input.cell?.isScrollable = true
                alert.accessoryView = input
                field = input
            case .alwaysAllow(let label, let help):
                let box = NSButton(checkboxWithTitle: label, target: nil, action: nil)
                box.state = .off
                box.translatesAutoresizingMaskIntoConstraints = false
                let helpLabel = NSTextField(wrappingLabelWithString: help)
                helpLabel.font = NSFont.systemFont(ofSize: NSFont.smallSystemFontSize)
                helpLabel.textColor = NSColor.secondaryLabelColor
                helpLabel.translatesAutoresizingMaskIntoConstraints = false
                let stack = NSStackView(views: [box, helpLabel])
                stack.orientation = .vertical
                stack.alignment = .leading
                stack.spacing = 4
                stack.translatesAutoresizingMaskIntoConstraints = false
                let container = NSView(frame: NSRect(x: 0, y: 0, width: self.accessoryWidth, height: 56))
                container.addSubview(stack)
                NSLayoutConstraint.activate([
                    stack.topAnchor.constraint(equalTo: container.topAnchor),
                    stack.leadingAnchor.constraint(equalTo: container.leadingAnchor),
                    stack.trailingAnchor.constraint(equalTo: container.trailingAnchor),
                    stack.bottomAnchor.constraint(equalTo: container.bottomAnchor),
                    container.widthAnchor.constraint(equalToConstant: self.accessoryWidth),
                ])
                container.layoutSubtreeIfNeeded()
                let fitted = stack.fittingSize
                container.setFrameSize(NSSize(width: self.accessoryWidth, height: max(44, fitted.height)))
                alert.accessoryView = container
                rememberBox = box
            }
            // RFC 0025 section 4: the "Always allow" checkbox is NEVER the
            // initial key focus. Only pop-up menus and text inputs take focus.
            if let first = popUp ?? field {
                alert.window.initialFirstResponder = first
            }
            self.onBeforeShow?()
            NSApp.activate(ignoringOtherApps: true)
            let escape = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { event in
                guard event.keyCode == 53 else { return event }
                NSApp.stopModal(withCode: .cancel)
                return nil
            }
            self.showing = true
            let response = alert.runModal()
            self.showing = false
            if let escape = escape { NSEvent.removeMonitor(escape) }
            let press = promptPress(modalResponseRaw: response.rawValue, buttonCount: content.buttons.count)
            var ret = PromptReturn(press: press)
            if case .button = press {
                ret.selected = popUp?.pickedChoice
                ret.text = field?.stringValue
                ret.rememberAlways = rememberBox?.state == .on
            }
            // Clear the field whatever the press, so the typed text is not left
            // in the window after the alert comes down.
            field?.stringValue = ""
            done(ret)
        }
    }

    func abort() {
        if showing {
            NSApp.abortModal()
        } else {
            abortRequested = true
        }
    }
}
