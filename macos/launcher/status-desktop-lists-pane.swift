// AppKit sheets and installed-app discovery for Settings > Desktop Apps
// (RFC 0025 section 8, Slice P7). Thin: every validation, filtering, and
// owner-auth decision lives in status-desktop-lists-pane-model.swift.
//
// SECURITY:
// - Installed apps are discovered ONLY from real macOS `.app` bundles on disk
//   and running applications via NSWorkspace / Bundle + Security.framework
//   (`inspectAppBundleFacts`), NEVER via a free-text identity input field.

import AppKit
import Foundation

/// Discover installed macOS `.app` bundles from standard application directories
/// and running regular apps, inspecting each bundle's display name and code
/// signature via `inspectAppBundleFacts`. Call off the main thread.
func discoverInstalledMacosApps(home: String = NSHomeDirectory()) -> [InstalledAppCandidate] {
    let fm = FileManager.default
    let roots = [
        "/Applications",
        "/Applications/Utilities",
        "/System/Applications",
        "/System/Applications/Utilities",
        home + "/Applications",
    ]
    var urlsByLowerId: [String: (id: String, url: URL)] = [:]

    func consider(url: URL, knownId: String? = nil) {
        guard url.pathExtension.lowercased() == "app" else { return }
        guard let bundle = Bundle(url: url),
            let id = knownId ?? bundle.bundleIdentifier,
            isValidBundleId(id),
            !isBuiltInPermabanned(id)
        else { return }
        let lower = id.lowercased()
        if urlsByLowerId[lower] == nil {
            urlsByLowerId[lower] = (id, url)
        }
    }

    for root in roots {
        guard let entries = try? fm.contentsOfDirectory(
            at: URL(fileURLWithPath: root, isDirectory: true),
            includingPropertiesForKeys: nil,
            options: [.skipsHiddenFiles])
        else { continue }
        for entry in entries {
            consider(url: entry)
        }
    }
    for app in NSWorkspace.shared.runningApplications where app.activationPolicy == .regular {
        if let id = app.bundleIdentifier, let url = app.bundleURL {
            consider(url: url, knownId: id)
        }
    }

    var candidates: [InstalledAppCandidate] = []
    candidates.reserveCapacity(urlsByLowerId.count)
    for (_, pair) in urlsByLowerId {
        let facts = inspectAppBundleFacts(at: pair.url, expectedBundleID: pair.id)
        let name = approvalAppName(installedName: facts.displayName, strings: .mainBundle)
        candidates.append(InstalledAppCandidate(
            bundleId: pair.id,
            displayName: name,
            bundlePath: facts.bundlePath ?? pair.url.path,
            signer: facts.signer,
            appCategoryType: facts.appCategoryType))
    }
    candidates.sort { lhs, rhs in
        let cmp = lhs.displayName.localizedCaseInsensitiveCompare(rhs.displayName)
        if cmp != .orderedSame { return cmp == .orderedAscending }
        return lhs.bundleId.lowercased() < rhs.bundleId.lowercased()
    }
    return candidates
}

/// Show a modal installed-app picker (NSPopUpButton only, NEVER a free-text
/// field for bundle IDs). Returns the chosen candidate or nil if cancelled.
func promptForInstalledAppPicker(
    title: String,
    body: String,
    confirmLabel: String,
    cancelLabel: String,
    candidates: [InstalledAppCandidate],
    strings: AppStrings = .mainBundle
) -> InstalledAppCandidate? {
    let alert = NSAlert()
    alert.messageText = title
    alert.informativeText = body
    alert.addButton(withTitle: cancelLabel)
    guard !candidates.isEmpty else {
        alert.informativeText = strings.text("settings.desktopApps.pickerEmpty")
        NSApp.activate(ignoringOtherApps: true)
        _ = alert.runModal()
        return nil
    }
    alert.addButton(withTitle: confirmLabel)

    let width: CGFloat = 340
    let picker = NSPopUpButton(frame: NSRect(x: 0, y: 0, width: width, height: 28), pullsDown: false)
    for app in candidates {
        let signer = approvalSignerLine(app.signer, strings: strings)
        picker.addItem(withTitle: "\(app.displayName) (\(signer))")
    }
    alert.accessoryView = picker
    NSApp.activate(ignoringOtherApps: true)
    guard alert.runModal() == .alertSecondButtonReturn else { return nil }
    let idx = picker.indexOfSelectedItem
    guard idx >= 0 && idx < candidates.count else { return nil }
    return candidates[idx]
}

/// Show the localized confirmation sheet for one Settings > Desktop Apps change.
/// Cancel is always the first (default) button; returns true only on confirm.
func runDesktopListsConfirmation(_ prepared: PreparedDesktopListsChange) -> Bool {
    let alert = NSAlert()
    alert.alertStyle = prepared.warns ? .warning : .informational
    alert.messageText = prepared.confirmation.title
    alert.informativeText = prepared.confirmation.paragraphs.joined(separator: "\n\n")
    alert.addButton(withTitle: prepared.confirmation.cancelLabel)
    alert.addButton(withTitle: prepared.confirmation.confirmLabel)
    NSApp.activate(ignoringOtherApps: true)
    return alert.runModal() == .alertSecondButtonReturn
}
