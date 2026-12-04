// AppKit pieces of the Capabilities pane that are not the window: the
// confirmation sheet, the sheet that asks which desktop app to add, and the
// running apps list for its picker. Thin: the text and every decision come from
// status-capability-pane-model.swift.

import AppKit
import Foundation

/// Show the S2 confirmation. Cancel is the first button; true only for the confirm
/// button. Owner authentication, when the change needs it, comes after this sheet.
func runCapabilityConfirmation(_ prepared: PreparedCapabilityChange) -> Bool {
    let alert = NSAlert()
    alert.alertStyle = prepared.warns ? .warning : .informational
    alert.messageText = prepared.confirmation.title
    alert.informativeText = prepared.confirmation.paragraphs.joined(separator: "\n\n")
    alert.addButton(withTitle: prepared.confirmation.cancelLabel)
    alert.addButton(withTitle: prepared.confirmation.confirmLabel)
    NSApp.activate(ignoringOtherApps: true)
    return alert.runModal() == .alertSecondButtonReturn
}

/// Regular apps running now, from NSWorkspace. Apps without a bundle id are left out.
func currentRunningApps() -> [RunningAppInfo] {
    NSWorkspace.shared.runningApplications.compactMap { app in
        guard app.activationPolicy == .regular, let id = app.bundleIdentifier else { return nil }
        return RunningAppInfo(bundleId: id, name: app.localizedName ?? id)
    }
}

/// Ask which app to add: a running app from the picker, or a typed bundle id.
/// Nil when the person cancels. The answer is checked by `prepareCapabilityChange`.
func promptForDesktopApp(suggestions: [RunningAppInfo]) -> CapabilityChangeRequest? {
    let alert = NSAlert()
    alert.messageText = "Add a desktop app"
    alert.informativeText = "Pick a running app, or type its bundle id. Browxai asks you to confirm before it saves anything."
    alert.addButton(withTitle: "Cancel")
    alert.addButton(withTitle: "Continue")

    let width: CGFloat = 320
    let container = NSView(frame: NSRect(x: 0, y: 0, width: width, height: 92))
    let picker = NSPopUpButton(frame: NSRect(x: 0, y: 64, width: width, height: 26), pullsDown: false)
    picker.addItem(withTitle: suggestions.isEmpty ? "No other app is running" : "Type a bundle id below")
    for app in suggestions { picker.addItem(withTitle: "\(app.name) (\(app.bundleId))") }
    let field = NSTextField(frame: NSRect(x: 0, y: 34, width: width, height: 22))
    field.placeholderString = "com.example.App"
    let makeDefault = NSButton(checkboxWithTitle: "Open sessions on this app by default", target: nil, action: nil)
    makeDefault.frame = NSRect(x: 0, y: 4, width: width, height: 20)
    container.addSubview(picker)
    container.addSubview(field)
    container.addSubview(makeDefault)
    alert.accessoryView = container
    NSApp.activate(ignoringOtherApps: true)
    guard alert.runModal() == .alertSecondButtonReturn else { return nil }

    let index = picker.indexOfSelectedItem
    let wantsDefault = makeDefault.state == .on
    if index > 0, index - 1 < suggestions.count {
        let app = suggestions[index - 1]
        return .addDesktopApp(app.bundleId, name: app.name, makeDefault: wantsDefault)
    }
    return .addDesktopApp(field.stringValue, name: nil, makeDefault: wantsDefault)
}
