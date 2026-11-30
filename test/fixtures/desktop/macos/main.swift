// Minimal macOS AppKit fixture for manual desktop helper verification (RFC 0016).
//
// Exposes known accessibilityIdentifier values, a secure password field, a
// checkbox, a text field, a status label, and a submit button.
//
// Build on macOS (plain swiftc, no Xcode project):
//   swiftc -O -target arm64-apple-macos14.0 test/fixtures/desktop/macos/main.swift \
//     -o /tmp/browxai-fixture-macos

import AppKit
import Foundation

final class FixtureDelegate: NSObject, NSApplicationDelegate {
    var window: NSWindow!
    var statusLabel: NSTextField!
    var nameField: NSTextField!
    var passwordField: NSSecureTextField!
    var rememberCheck: NSButton!

    func applicationDidFinishLaunching(_ notification: Notification) {
        let frame = NSRect(x: 200, y: 200, width: 420, height: 260)
        window = NSWindow(
            contentRect: frame,
            styleMask: [.titled, .closable, .resizable],
            backing: .buffered,
            defer: false
        )
        window.title = "Browxai macOS Fixture"
        window.setAccessibilityIdentifier("fixture-main-window")

        let content = NSView(frame: NSRect(x: 0, y: 0, width: 420, height: 260))

        nameField = NSTextField(frame: NSRect(x: 24, y: 196, width: 372, height: 28))
        nameField.placeholderString = "Account name"
        nameField.stringValue = "demo-user"
        nameField.setAccessibilityIdentifier("fixture-name-input")
        nameField.setAccessibilityLabel("Account name")
        content.addSubview(nameField)

        passwordField = NSSecureTextField(frame: NSRect(x: 24, y: 152, width: 372, height: 28))
        passwordField.placeholderString = "Password"
        passwordField.stringValue = "top-secret-fixture-value"
        passwordField.setAccessibilityIdentifier("fixture-password-input")
        passwordField.setAccessibilityLabel("Password")
        content.addSubview(passwordField)

        rememberCheck = NSButton(
            checkboxWithTitle: "Remember session",
            target: self,
            action: #selector(handleToggle)
        )
        rememberCheck.frame = NSRect(x: 24, y: 112, width: 200, height: 24)
        rememberCheck.setAccessibilityIdentifier("fixture-remember-checkbox")
        content.addSubview(rememberCheck)

        let submitButton = NSButton(
            title: "Save Changes",
            target: self,
            action: #selector(handleSubmit)
        )
        submitButton.frame = NSRect(x: 24, y: 66, width: 140, height: 32)
        submitButton.bezelStyle = .rounded
        submitButton.setAccessibilityIdentifier("fixture-submit-button")
        content.addSubview(submitButton)

        statusLabel = NSTextField(labelWithString: "Ready")
        statusLabel.frame = NSRect(x: 24, y: 24, width: 372, height: 24)
        statusLabel.setAccessibilityIdentifier("fixture-status-label")
        content.addSubview(statusLabel)

        window.contentView = content
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    @objc func handleToggle() {
        statusLabel.stringValue = rememberCheck.state == .on ? "Remember: on" : "Remember: off"
    }

    @objc func handleSubmit() {
        statusLabel.stringValue = "Saved \(nameField.stringValue)"
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        return true
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let delegate = FixtureDelegate()
app.delegate = delegate
app.run()
