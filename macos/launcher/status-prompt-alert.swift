// The AppKit side of the prompts: an app-modal NSAlert for the `PromptPresenter`
// seam, with a pop-up menu or a text field under the text when the prompt needs
// one, and the LaunchServices lookup for `ApprovalAppNames`. Thin on purpose;
// the text, the buttons, the accessory and every decision come from
// status-prompt-model.swift.
//
// The app is a menu-bar (accessory) app, so it activates itself before the
// alert goes up, or the alert would open behind the app that asked (a browser,
// say). The first button is the default, so Return picks it. A key monitor
// turns Escape into the `.cancel` response, which the model maps per kind.
// `abort` ends the modal session when the prompt is abandoned, whatever
// accessory is up.
//
// Typed input: the field's text is copied once, into the return, and the field
// is cleared before `done` runs. Nothing here logs it.

import AppKit
import Foundation

final class NSAlertPromptPresenter: PromptPresenter {
    private var showing = false
    private var abortRequested = false
    /// Wide enough for a 100-character choice in the pop-up menu.
    private let accessoryWidth: CGFloat = 320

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
            alert.messageText = content.title
            alert.informativeText = content.informative
            for title in content.buttons { alert.addButton(withTitle: title) }
            var popUp: NSPopUpButton?
            var field: NSTextField?
            switch content.accessory {
            case .none:
                break
            case .choices(let items):
                let menu = NSPopUpButton(frame: NSRect(x: 0, y: 0, width: self.accessoryWidth, height: 26), pullsDown: false)
                // Items go in one by one: `addItems(withTitles:)` merges equal titles.
                for title in items { menu.menu?.addItem(NSMenuItem(title: title, action: nil, keyEquivalent: "")) }
                menu.selectItem(at: 0)
                alert.accessoryView = menu
                popUp = menu
            case .text(let secret):
                let frame = NSRect(x: 0, y: 0, width: self.accessoryWidth, height: 24)
                let input = secret ? NSSecureTextField(frame: frame) : NSTextField(frame: frame)
                input.usesSingleLineMode = true
                input.cell?.isScrollable = true
                alert.accessoryView = input
                field = input
            }
            if let first = popUp ?? field {
                alert.window.initialFirstResponder = first
            }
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
                ret.selected = popUp?.indexOfSelectedItem
                ret.text = field?.stringValue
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

/// The installed app's own name for a bundle id: its display name, else its
/// bundle name, else the file name without `.app`.
final class LaunchServicesAppNames: ApprovalAppNames {
    func installedName(bundleID: String) -> String? {
        guard let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundleID) else { return nil }
        let info = Bundle(url: url)?.infoDictionary
        if let name = info?["CFBundleDisplayName"] as? String, !name.isEmpty { return name }
        if let name = info?["CFBundleName"] as? String, !name.isEmpty { return name }
        let file = url.deletingPathExtension().lastPathComponent
        return file.isEmpty ? nil : file
    }
}
