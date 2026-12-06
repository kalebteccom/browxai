// The AppKit side of the approval alert: an app-modal NSAlert for the
// `ApprovalAlertPresenter` seam and the LaunchServices lookup for
// `ApprovalAppNames`. Thin on purpose; the text, the buttons and every decision
// come from status-approval-model.swift.
//
// The app is a menu-bar (accessory) app, so it activates itself before the
// alert goes up, or the alert would open behind the app that asked (a browser,
// say). Deny is the first button, so Return picks it, and a key monitor makes
// Escape pick it too. `abort` ends the modal session when the prompt is
// abandoned.

import AppKit
import Foundation

final class NSAlertApprovalPresenter: ApprovalAlertPresenter {
    private var showing = false
    private var abortRequested = false

    func show(_ content: ApprovalAlertContent, done: @escaping (ApprovalAlertReturn) -> Void) {
        abortRequested = false
        // On the next turn, so the caller's flow update finishes first.
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            if self.abortRequested {
                self.abortRequested = false
                done(.abandoned)
                return
            }
            let alert = NSAlert()
            alert.alertStyle = content.needsOwnerAuthentication ? .warning : .informational
            alert.messageText = content.title
            alert.informativeText = content.informative
            for title in content.buttons { alert.addButton(withTitle: title) }
            NSApp.activate(ignoringOtherApps: true)
            let escape = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { event in
                guard event.keyCode == 53 else { return event }
                NSApp.stopModal(withCode: .alertFirstButtonReturn)
                return nil
            }
            self.showing = true
            let response = alert.runModal()
            self.showing = false
            if let escape = escape { NSEvent.removeMonitor(escape) }
            done(approvalAlertReturn(modalResponseRaw: response.rawValue))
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
