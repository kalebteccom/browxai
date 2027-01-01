// Local standalone self-check for macos/launcher/status-model.swift, the status
// panel's layout (status-popover.swift, offscreen, never shown),
// macos/desktop-helper/peer-auth.swift (`peerMayCall`),
// macos/desktop-helper/lifecycle.swift (idle policy and operator Stop marker),
// macos/desktop-helper/ax-action-model.swift (action unsupported or failed), the window list
// read and serving several clients (macos/desktop-helper/ax-read-model.swift and
// serve-model.swift, in status-desktop-helper-check.swift), the web accessibility tree
// journal and the password field rule (macos/desktop-helper/ax-tree-journal.swift and
// ax-secure-model.swift, in status-ax-tree-check.swift), the human-first idle
// time, element path resolution and the checked state of a toggle with the
// tree result's JSON (human-idle-model.swift, ax-path-model.swift,
// ax-toggle-model.swift and protocol.swift, in
// status-desktop-input-check.swift), the stale helper restart at
// app start (status-helper-freshness-check.swift), Start on the background service with
// fake SMAppService and launchctl seams (status-start-agent-check.swift), the capability
// settings model (status-capability-check.swift, against test/fixtures/app-settings/),
// the owner authentication gate with a fake authenticator (status-owner-auth-check.swift),
// what a capability switch writes and reports, with a fake daemon (status-capability-toggle-check.swift),
// the update check models (status-update-check.swift, against test/fixtures/app-updates/),
// the download verification rules (status-update-verify-check.swift),
// the update check itself with a fake transport (status-update-fetch-check.swift),
// the Settings pane's Updates section (status-update-section-check.swift),
// the release notes it shows (status-update-notes-check.swift), their Markdown reader
// (status-update-markdown-check.swift), what it says after a check (status-update-states-check.swift),
// the Browxai application menu with its update command (status-app-menu-check.swift)
// and the app's side of the operator channel: the wire rules against
// test/fixtures/operator-channel/ (status-operator-protocol-check.swift), the state
// machine (status-operator-server-check.swift) and the socket, the files and the peer
// checks against a fake daemon on a real socket (status-operator-io-check.swift),
// the channel's handoff in `run` (status-operator-handoff-check.swift), the app
// hosting the channel with its restart rules (status-operator-host-check.swift),
// the desktop app approval alert, end to end with a fake daemon
// (status-approval-check.swift), and every other prompt kind and scope, against
// test/fixtures/operator-channel/prompts.json and end to end with a fake daemon
// (status-prompt-check.swift), and the generated doctor findings table against
// src/doctor/findings.json and test/fixtures/doctor/ (status-doctor-findings-check.swift),
// the generated settings registry table against src/settings/registry.json and
// test/fixtures/app-settings/settings-registry.json (status-settings-registry-check.swift),
// the shared setup record's reader, merge and writer against test/fixtures/setup-record/,
// a fake file system and a temp directory, with the directory chain rule
// (status-setup-record-check.swift), the first-run state (status-first-run-check.swift),
// the Health pane model, detectors, Overview summary and Copy report
// (status-health-check.swift), the app wizard model, navigation, drafts, titles from
// state, RFC 0023 S4 desktop apps gate, shared findingsFrom goldens and record merge
// checks (status-wizard-check.swift), and the "Command line tool" rule, descriptor-checked
// writer, `command-link.json`, login-shell PATH probe, and short-command snippets
// against test/fixtures/command-link/cases.json (status-command-link-check.swift).
// Not compiled into Browxai.app and not run in CI. `-lbsm` links
// audit_token_to_pid for the peer's audit token.
//
// Run on macOS:
//   swiftc -O -target arm64-apple-macos12.0 -parse-as-library -lbsm \
//     macos/launcher/status-model.swift macos/launcher/status-icon.swift \
//     macos/launcher/status-popover-model.swift macos/launcher/status-popover.swift \
//     macos/launcher/status-companion-model.swift \
//     macos/launcher/status-mcp-model.swift macos/launcher/status-mcp-config.swift \
//     macos/launcher/status-mcp-runner.swift macos/launcher/status-mcp-json-model.swift \
//     macos/launcher/status-mcp-json-io.swift macos/desktop-helper/peer-auth.swift \
//     macos/desktop-helper/lifecycle.swift macos/desktop-helper/ax-action-model.swift \
//     macos/desktop-helper/ax-read-model.swift macos/desktop-helper/serve-model.swift \
//     macos/launcher/status-desktop-helper-check.swift \
//     macos/desktop-helper/ax-secure-model.swift macos/desktop-helper/ax-tree-journal.swift \
//     macos/launcher/status-ax-tree-check.swift \
//     macos/desktop-helper/human-idle-model.swift macos/desktop-helper/held-mouse-model.swift \
//     macos/desktop-helper/ax-path-model.swift \
//     macos/desktop-helper/ax-toggle-model.swift macos/desktop-helper/protocol.swift \
//     macos/desktop-helper/mouse-drag-model.swift macos/desktop-helper/key-layout-model.swift \
//     macos/launcher/status-desktop-input-check.swift \
//     macos/launcher/status-helper-freshness-model.swift macos/launcher/status-helper-freshness-check.swift \
//     macos/launcher/status-start-agent-model.swift macos/launcher/status-start-agent-check.swift \
//     macos/launcher/status-capability-model.swift macos/launcher/status-capability-rows.swift \
//     macos/launcher/status-capability-io.swift macos/launcher/status-capability-check.swift \
//     macos/launcher/status-capability-write-model.swift macos/launcher/status-capability-write-io.swift \
//     macos/launcher/status-capability-write-check.swift \
//     macos/launcher/status-capability-pane-model.swift macos/launcher/status-capability-pane-io.swift \
//     macos/launcher/status-capability-pane-check.swift \
//     macos/launcher/status-capability-toggle-model.swift macos/launcher/status-capability-toggle-io.swift \
//     macos/launcher/status-capability-toggle-check.swift \
//     macos/launcher/status-desktop-seal-model.swift macos/launcher/status-desktop-seal-io.swift \
//     macos/launcher/status-desktop-seal-check.swift \
//     macos/launcher/status-daemon-env-model.swift macos/launcher/status-daemon-env-check.swift \
//     macos/launcher/status-effective-record-model.swift macos/launcher/status-effective-record-io.swift \
//     macos/launcher/status-advanced-model.swift macos/launcher/status-effective-advanced-check.swift \
//     macos/launcher/status-approvals-sites-model.swift macos/launcher/status-approvals-sites-io.swift \
//     macos/launcher/status-approvals-sites-check.swift \
//     macos/launcher/status-diagnostics-tools-model.swift macos/launcher/status-diagnostics-tools-check.swift \
//     macos/launcher/status-owner-auth-model.swift macos/launcher/status-owner-auth-check.swift \
//     macos/launcher/status-update-version-model.swift macos/launcher/status-update-release-model.swift \
//     macos/launcher/status-update-verify-model.swift macos/launcher/status-update-verify-check.swift \
//     macos/launcher/status-update-schedule-model.swift macos/launcher/status-update-state-model.swift \
//     macos/launcher/status-update-machine-model.swift macos/launcher/status-update-fetch-model.swift \
//     macos/launcher/status-update-scheduler-model.swift macos/launcher/status-update-state-io.swift \
//     macos/launcher/status-update-session-io.swift macos/launcher/status-update-coordinator.swift \
//     macos/launcher/status-update-check.swift macos/launcher/status-update-fetch-check.swift \
//     macos/launcher/status-update-markdown-model.swift macos/launcher/status-update-markdown-check.swift \
//     macos/launcher/status-update-notes-model.swift macos/launcher/status-update-notes-check.swift \
//     macos/launcher/status-update-states-check.swift \
//     macos/launcher/status-update-section-model.swift macos/launcher/status-update-section-check.swift \
//     macos/launcher/status-app-menu-model.swift macos/launcher/status-app-menu-check.swift \
//     macos/launcher/status-operator-protocol-model.swift macos/launcher/status-operator-server-model.swift \
//     macos/launcher/status-operator-access-model.swift macos/launcher/status-operator-io.swift \
//     macos/launcher/status-operator-protocol-check.swift macos/launcher/status-operator-server-check.swift \
//     macos/launcher/status-operator-io-check.swift \
//     macos/launcher/status-operator-handoff-model.swift macos/launcher/status-operator-handoff-io.swift \
//     macos/launcher/status-operator-handoff-check.swift \
//     macos/launcher/status-operator-host-model.swift macos/launcher/status-operator-host.swift \
//     macos/launcher/status-operator-host-check.swift \
//     macos/launcher/status-strings-model.swift \
//     macos/launcher/status-desktop-app-facts-model.swift macos/launcher/status-desktop-app-facts-io.swift \
//     macos/launcher/status-desktop-app-facts-check.swift \
//     macos/launcher/status-desktop-usage-model.swift macos/launcher/status-desktop-usage-io.swift \
//     macos/launcher/status-desktop-usage-check.swift \
//     macos/launcher/status-desktop-lists-pane-model.swift macos/launcher/status-desktop-lists-pane-io.swift \
//     macos/launcher/status-desktop-lists-pane-check.swift \
//     macos/launcher/status-approval-model.swift macos/launcher/status-prompt-model.swift \
//     macos/launcher/status-prompt-flow-model.swift macos/launcher/status-prompt-coordinator.swift \
//     macos/launcher/status-approval-check.swift macos/launcher/status-prompt-check.swift \
//     macos/launcher/status-doctor-findings.generated.swift macos/launcher/status-doctor-findings-check.swift \
//     macos/launcher/status-settings-registry.generated.swift macos/launcher/status-settings-registry-check.swift \
//     macos/launcher/status-settings-validator-model.swift macos/launcher/status-settings-v2-check.swift \
//     macos/launcher/status-strings-check.swift \
//     macos/launcher/status-setup-record-model.swift macos/launcher/status-setup-record-io.swift \
//     macos/launcher/status-setup-record-check.swift \
//     macos/launcher/status-command-link-model.swift macos/launcher/status-command-link-io.swift \
//     macos/launcher/status-command-link-check.swift \
//     macos/launcher/status-first-run-model.swift macos/launcher/status-first-run-check.swift \
//     macos/launcher/status-health-model.swift macos/launcher/status-health-check.swift \
//     macos/launcher/status-wizard-model.swift macos/launcher/status-wizard-io.swift \
//     macos/launcher/status-wizard-check.swift \
//     macos/launcher/status-model-check.swift \
//     -o /tmp/status-model-check && /tmp/status-model-check && rm -f /tmp/status-model-check

import AppKit
import Foundation

@main
enum StatusModelCheck {
    static var failures = 0
    static var checks = 0

    static func check(_ condition: Bool, _ message: String) {
        checks += 1
        if !condition {
            FileHandle.standardError.write(Data(("FAIL: " + message + "\n").utf8))
            failures += 1
        }
    }

    static func writePlist(at path: String, bundleID: String?) {
        let fm = FileManager.default
        let dir = (path as NSString).deletingLastPathComponent
        try? fm.createDirectory(atPath: dir, withIntermediateDirectories: true, attributes: nil)
        let body: String
        if let bundleID = bundleID {
            body = """
                <?xml version="1.0" encoding="UTF-8"?>
                <!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
                <plist version="1.0">
                <dict>
                  <key>CFBundleIdentifier</key>
                  <string>\(bundleID)</string>
                </dict>
                </plist>
                """
        } else {
            body = """
                <?xml version="1.0" encoding="UTF-8"?>
                <!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
                <plist version="1.0">
                <dict/>
                </plist>
                """
        }
        try? Data(body.utf8).write(to: URL(fileURLWithPath: path))
    }

    static func main() {
        // 1. Dispatch decision (table cases including LaunchServices `-psn_*`)
        check(
            decideLaunchMode(arguments: [], stdinIsTTY: false) == .statusBarApp,
            "no args + non-TTY stdin should launch status bar app"
        )
        check(
            decideLaunchMode(arguments: ["-psn_0_12345"], stdinIsTTY: false) == .statusBarApp,
            "LaunchServices -psn_ only + non-TTY stdin should launch status bar app"
        )
        check(
            decideLaunchMode(arguments: ["-psn_0_1", "--version"], stdinIsTTY: false)
                == .cliCommand(command: "-psn_0_1", rest: ["--version"]),
            "mixed -psn_ and CLI flag must NOT launch status bar app"
        )
        check(
            decideLaunchMode(arguments: ["run"], stdinIsTTY: false)
                == .cliCommand(command: "run", rest: []),
            "run subcommand with non-TTY stdin must dispatch to CLI"
        )
        check(
            decideLaunchMode(arguments: [], stdinIsTTY: true) == .usageError,
            "no args + TTY stdin must NOT launch status bar app (returns usageError)"
        )
        check(
            decideLaunchMode(arguments: ["-psn_0_12345"], stdinIsTTY: true)
                == .cliCommand(command: "-psn_0_12345", rest: []),
            "-psn_ with TTY stdin must NOT launch status bar app"
        )
        check(
            decideLaunchMode(arguments: ["version"], stdinIsTTY: false)
                == .cliCommand(command: "version", rest: []),
            "explicit subcommand with non-TTY stdin must still run CLI"
        )
        check(
            decideLaunchMode(arguments: ["run", "--socket", "/tmp/a.sock"], stdinIsTTY: false)
                == .cliCommand(command: "run", rest: ["--socket", "/tmp/a.sock"]),
            "run subcommand must pass remaining args verbatim"
        )
        check(
            decideLaunchMode(arguments: ["--help"], stdinIsTTY: true)
                == .cliCommand(command: "--help", rest: []),
            "--help must dispatch to CLI"
        )

        // 2. Pinned launchctl label validation & argv builders
        check(
            validateAgentLabel("com.kalebtec.browxai.agent") == "com.kalebtec.browxai.agent",
            "pinned agent label should validate"
        )
        check(
            validateAgentLabel("com.apple.Finder") == nil,
            "unexpected agent label must be rejected"
        )
        check(
            validateAgentLabel("com.kalebtec.browxai.agent.extra") == nil,
            "suffixed agent label must be rejected"
        )
        check(
            validateAgentLabel("") == nil,
            "empty agent label must be rejected"
        )
        check(
            validatedAgentLabel(forBundleID: "com.kalebtec.browxai") == "com.kalebtec.browxai.agent",
            "expected bundle ID must map to pinned agent label"
        )
        check(
            validatedAgentLabel(forBundleID: "com.evil.spoof") == nil,
            "tampered CFBundleIdentifier must be rejected"
        )
        check(
            validatedAgentLabel(forBundleID: nil) == nil,
            "missing CFBundleIdentifier must be rejected"
        )
        check(
            launchctlPrintArgs(uid: 501, label: "com.kalebtec.browxai.agent")
                == ["print", "gui/501/com.kalebtec.browxai.agent"],
            "launchctlPrintArgs exact argv"
        )
        check(
            launchctlStartArgs(uid: 501, label: "com.kalebtec.browxai.agent")
                == ["kickstart", "gui/501/com.kalebtec.browxai.agent"],
            "launchctlStartArgs exact argv"
        )
        check(
            launchctlStopArgs(uid: 501, label: "com.kalebtec.browxai.agent")
                == ["kill", "SIGTERM", "gui/501/com.kalebtec.browxai.agent"],
            "launchctlStopArgs must use kill SIGTERM (never bootout)"
        )
        check(
            launchctlPrintArgs(uid: 501, label: "com.apple.Finder") == nil,
            "launchctlPrintArgs must reject unexpected label"
        )
        check(
            launchctlStartArgs(uid: 501, label: "com.apple.Finder") == nil,
            "launchctlStartArgs must reject unexpected label"
        )
        check(
            launchctlStopArgs(uid: 501, label: "com.apple.Finder") == nil,
            "launchctlStopArgs must reject unexpected label"
        )
        check(
            launchctlServiceTarget(uid: 501, label: "com.kalebtec.browxai.agent2") == nil,
            "launchctlServiceTarget must reject prefix-matching unexpected label"
        )

        // 3. Symlink-safe nested helper bundle validation (real temp directory tree)
        check(
            isResolvedPathContained(
                childPath: "/Applications/Browxai.app/Contents/Library/LoginItems/Browxai Desktop Helper.app",
                insideBasePath: "/Applications/Browxai.app"
            ),
            "path strictly inside base with slash boundary should be contained"
        )
        check(
            !isResolvedPathContained(
                childPath: "/Applications/Browxai.app2/Contents/Library/LoginItems/Browxai Desktop Helper.app",
                insideBasePath: "/Applications/Browxai.app"
            ),
            "sibling directory sharing prefix (/Browxai.app2) must NOT match /Browxai.app"
        )
        check(
            !isResolvedPathContained(
                childPath: "/Applications/Browxai.app",
                insideBasePath: "/Applications/Browxai.app"
            ),
            "base directory itself must not count as strictly contained child"
        )

        let fm = FileManager.default
        let tempRoot = fm.temporaryDirectory.appendingPathComponent(
            "browxai-status-check-\(UUID().uuidString)", isDirectory: true)
        do {
            try fm.createDirectory(at: tempRoot, withIntermediateDirectories: true, attributes: nil)
        } catch {
            check(false, "failed to create temp test dir: \(error)")
        }
        defer { try? fm.removeItem(at: tempRoot) }

        // 3a. Normal valid bundle
        let validApp = tempRoot.appendingPathComponent("valid/Browxai.app", isDirectory: true)
        let validHelper = validApp.appendingPathComponent(
            desktopHelperBundleRelativePath, isDirectory: true)
        writePlist(
            at: validHelper.appendingPathComponent("Contents/Info.plist").path,
            bundleID: desktopHelperExpectedBundleID
        )
        let expectedResolvedHelperPath = resolveRealPath(validHelper.path) ?? ""
        check(!expectedResolvedHelperPath.isEmpty, "valid helper realpath should resolve")
        let validResult = validateNestedDesktopHelperBundle(appBundleURL: validApp)
        check(
            validResult == .valid(URL(fileURLWithPath: expectedResolvedHelperPath, isDirectory: true)),
            "valid nested helper bundle should return resolved helper URL"
        )

        // 3b. Symlinked helper bundle pointing outside
        let outsideHelper = tempRoot.appendingPathComponent("outside/Evil.app", isDirectory: true)
        writePlist(
            at: outsideHelper.appendingPathComponent("Contents/Info.plist").path,
            bundleID: desktopHelperExpectedBundleID
        )
        let symHelperApp = tempRoot.appendingPathComponent("sym-helper/Browxai.app", isDirectory: true)
        let symHelperLoginItems = symHelperApp.appendingPathComponent(
            "Contents/Library/LoginItems", isDirectory: true)
        try? fm.createDirectory(
            at: symHelperLoginItems, withIntermediateDirectories: true, attributes: nil)
        let symHelperLink = symHelperLoginItems.appendingPathComponent("Browxai Desktop Helper.app")
        try? fm.createSymbolicLink(atPath: symHelperLink.path, withDestinationPath: outsideHelper.path)
        if case .invalid(let reason) = validateNestedDesktopHelperBundle(appBundleURL: symHelperApp) {
            check(reason.contains("symlink"), "symlinked helper bundle should report symlink rejection")
        } else {
            check(false, "symlinked helper bundle pointing outside must be rejected")
        }

        // 3c. Symlinked LoginItems directory pointing outside
        let outsideLoginItems = tempRoot.appendingPathComponent(
            "outside-loginitems", isDirectory: true)
        writePlist(
            at: outsideLoginItems.appendingPathComponent(
                "Browxai Desktop Helper.app/Contents/Info.plist"
            ).path,
            bundleID: desktopHelperExpectedBundleID
        )
        let symLoginApp = tempRoot.appendingPathComponent(
            "sym-loginitems/Browxai.app", isDirectory: true)
        let symLoginLibrary = symLoginApp.appendingPathComponent("Contents/Library", isDirectory: true)
        try? fm.createDirectory(
            at: symLoginLibrary, withIntermediateDirectories: true, attributes: nil)
        try? fm.createSymbolicLink(
            atPath: symLoginLibrary.appendingPathComponent("LoginItems").path,
            withDestinationPath: outsideLoginItems.path
        )
        if case .invalid(let reason) = validateNestedDesktopHelperBundle(appBundleURL: symLoginApp) {
            check(
                reason.contains("symlink"),
                "symlinked LoginItems directory should report symlink rejection"
            )
        } else {
            check(false, "symlinked LoginItems directory must be rejected")
        }

        // 3d. Symlinked Library directory pointing outside
        let outsideLibrary = tempRoot.appendingPathComponent("outside-library", isDirectory: true)
        writePlist(
            at: outsideLibrary.appendingPathComponent(
                "LoginItems/Browxai Desktop Helper.app/Contents/Info.plist"
            ).path,
            bundleID: desktopHelperExpectedBundleID
        )
        let symLibApp = tempRoot.appendingPathComponent("sym-library/Browxai.app", isDirectory: true)
        let symLibContents = symLibApp.appendingPathComponent("Contents", isDirectory: true)
        try? fm.createDirectory(
            at: symLibContents, withIntermediateDirectories: true, attributes: nil)
        try? fm.createSymbolicLink(
            atPath: symLibContents.appendingPathComponent("Library").path,
            withDestinationPath: outsideLibrary.path
        )
        if case .invalid(let reason) = validateNestedDesktopHelperBundle(appBundleURL: symLibApp) {
            check(
                reason.contains("symlink"),
                "symlinked Library directory should report symlink rejection"
            )
        } else {
            check(false, "symlinked Library directory must be rejected")
        }

        // 3e. Sibling directory sharing the exact bundle path prefix (/Browxai.app vs /Browxai.app2)
        let prefixApp = tempRoot.appendingPathComponent("prefix/Browxai.app", isDirectory: true)
        let siblingApp = tempRoot.appendingPathComponent("prefix/Browxai.app2", isDirectory: true)
        let siblingHelper = siblingApp.appendingPathComponent(
            desktopHelperBundleRelativePath, isDirectory: true)
        writePlist(
            at: siblingHelper.appendingPathComponent("Contents/Info.plist").path,
            bundleID: desktopHelperExpectedBundleID
        )
        let prefixLoginItems = prefixApp.appendingPathComponent(
            "Contents/Library/LoginItems", isDirectory: true)
        try? fm.createDirectory(
            at: prefixLoginItems, withIntermediateDirectories: true, attributes: nil)
        try? fm.createSymbolicLink(
            atPath: prefixLoginItems.appendingPathComponent("Browxai Desktop Helper.app").path,
            withDestinationPath: siblingHelper.path
        )
        if let resolvedPrefixApp = resolveRealPath(prefixApp.path),
            let resolvedSiblingHelper = resolveRealPath(siblingHelper.path)
        {
            check(
                !isResolvedPathContained(
                    childPath: resolvedSiblingHelper, insideBasePath: resolvedPrefixApp),
                "real sibling /Browxai.app2 helper must fail trailing-slash containment against /Browxai.app"
            )
        } else {
            check(false, "prefix/sibling temp directories should resolve")
        }
        if case .invalid = validateNestedDesktopHelperBundle(appBundleURL: prefixApp) {
            // rejected as expected
        } else {
            check(false, "helper escaping into sibling prefix dir Browxai.app2 must be rejected")
        }

        // 3f. Symlinked Info.plist inside helper bundle
        let symPlistApp = tempRoot.appendingPathComponent("sym-plist/Browxai.app", isDirectory: true)
        let symPlistHelperContents = symPlistApp.appendingPathComponent(
            desktopHelperBundleRelativePath + "/Contents", isDirectory: true)
        try? fm.createDirectory(
            at: symPlistHelperContents, withIntermediateDirectories: true, attributes: nil)
        try? fm.createSymbolicLink(
            atPath: symPlistHelperContents.appendingPathComponent("Info.plist").path,
            withDestinationPath: outsideHelper.appendingPathComponent("Contents/Info.plist").path
        )
        if case .invalid(let reason) = validateNestedDesktopHelperBundle(appBundleURL: symPlistApp) {
            check(
                reason.contains("symlink"),
                "symlinked helper Info.plist should report symlink rejection"
            )
        } else {
            check(false, "symlinked helper Info.plist must be rejected")
        }

        // 3g. Missing helper bundle
        let missingApp = tempRoot.appendingPathComponent("missing/Browxai.app", isDirectory: true)
        try? fm.createDirectory(
            at: missingApp.appendingPathComponent("Contents/Library/LoginItems", isDirectory: true),
            withIntermediateDirectories: true,
            attributes: nil
        )
        check(
            validateNestedDesktopHelperBundle(appBundleURL: missingApp)
                == .invalid("desktop helper bundle missing inside app"),
            "missing helper bundle must fail"
        )

        // 3h. Non-directory helper path (regular file)
        let fileHelperApp = tempRoot.appendingPathComponent("file-helper/Browxai.app", isDirectory: true)
        let fileHelperLoginItems = fileHelperApp.appendingPathComponent(
            "Contents/Library/LoginItems", isDirectory: true)
        try? fm.createDirectory(
            at: fileHelperLoginItems, withIntermediateDirectories: true, attributes: nil)
        try? Data("not a bundle".utf8).write(
            to: fileHelperLoginItems.appendingPathComponent("Browxai Desktop Helper.app"))
        check(
            validateNestedDesktopHelperBundle(appBundleURL: fileHelperApp)
                == .invalid("desktop helper bundle missing inside app"),
            "non-directory helper path must fail"
        )

        // 3i. Wrong CFBundleIdentifier
        let wrongIDApp = tempRoot.appendingPathComponent("wrong-id/Browxai.app", isDirectory: true)
        writePlist(
            at: wrongIDApp.appendingPathComponent(
                desktopHelperBundleRelativePath + "/Contents/Info.plist"
            ).path,
            bundleID: "com.evil.other"
        )
        check(
            validateNestedDesktopHelperBundle(appBundleURL: wrongIDApp)
                == .invalid("desktop helper bundle id mismatch (com.evil.other)"),
            "wrong CFBundleIdentifier must fail"
        )

        // 3j. Missing CFBundleIdentifier
        let missingIDApp = tempRoot.appendingPathComponent("missing-id/Browxai.app", isDirectory: true)
        writePlist(
            at: missingIDApp.appendingPathComponent(
                desktopHelperBundleRelativePath + "/Contents/Info.plist"
            ).path,
            bundleID: nil
        )
        check(
            validateNestedDesktopHelperBundle(appBundleURL: missingIDApp)
                == .invalid("desktop helper Info.plist missing CFBundleIdentifier"),
            "missing Info.plist CFBundleIdentifier must fail"
        )

        // 4. launchctl print parser
        let runningSample = """
            gui/501/com.kalebtec.browxai.agent = {
            \tactive count = 1
            \tstate = running
            \tprogram = /Applications/Browxai.app/Contents/MacOS/browxai-launcher
            \tpid = 4242
            \t\tstate = active
            }
            """
        check(
            parseLaunchctlPrint(exitCode: 0, stdout: runningSample, stderr: "")
                == .running(pid: 4242),
            "running launchctl print should parse PID 4242"
        )

        let stoppedNestedActive = """
            gui/501/com.kalebtec.browxai.agent = {
            \tactive count = 0
            \tstate = not running
            \t\tstate = running
            \t\tpid = 9999
            }
            """
        check(
            parseLaunchctlPrint(exitCode: 0, stdout: stoppedNestedActive, stderr: "") == .stopped,
            "nested subsection state/pid must not override top-level not running"
        )

        check(
            parseLaunchctlPrint(
                exitCode: 113,
                stdout: "",
                stderr: "Could not find service \"com.kalebtec.browxai.agent\" in domain for user gui: 501"
            ) == .stopped,
            "service not found must report stopped"
        )

        check(
            parseLaunchctlPrint(exitCode: 5, stdout: "", stderr: "permission denied")
                == .unknown("launchctl exit 5"),
            "unexpected launchctl exit code must report unknown"
        )

        // 5. Desktop helper hello & requestPermissions parsers (strict booleans)
        let okHello = Data(
            """
            {"jsonrpc":"2.0","id":1,"result":{"protocol":1,"helperVersion":"0.1.0","platform":"macos","osVersion":"26.5.0","permissions":{"accessibility":true,"screenRecording":false},"stopped":false}}
            """.utf8
        )
        check(
            parseHelperHelloResponse(okHello)
                == .reachable(
                    HelperHelloSummary(
                        helperVersion: "0.1.0",
                        accessibility: true,
                        screenRecording: false,
                        stopped: false
                    )
                ),
            "valid hello response should parse permissions accurately"
        )

        let rpcErr = Data(
            """
            {"jsonrpc":"2.0","id":1,"error":{"code":-32000,"message":"refused","data":{"code":"desktop-stopped-by-operator"}}}
            """.utf8
        )
        check(
            parseHelperHelloResponse(rpcErr) == .unreachable("desktop-stopped-by-operator"),
            "RPC error should surface error code"
        )
        check(
            parseHelperHelloResponse(Data("not json".utf8)) == .unreachable("invalid JSON response"),
            "malformed JSON should return unreachable"
        )
        check(
            parseHelperHelloResponse(Data()) == .unreachable("empty response"),
            "empty data should return unreachable"
        )

        let numericAx = Data(
            """
            {"jsonrpc":"2.0","id":1,"result":{"protocol":1,"helperVersion":"0.1.0","platform":"macos","osVersion":"26.5.0","permissions":{"accessibility":1,"screenRecording":false},"stopped":false}}
            """.utf8
        )
        check(
            parseHelperHelloResponse(numericAx) == .unreachable("unexpected hello payload"),
            "numeric accessibility 1 must be rejected as non-boolean"
        )
        let numericSr = Data(
            """
            {"jsonrpc":"2.0","id":1,"result":{"protocol":1,"helperVersion":"0.1.0","platform":"macos","osVersion":"26.5.0","permissions":{"accessibility":true,"screenRecording":0},"stopped":false}}
            """.utf8
        )
        check(
            parseHelperHelloResponse(numericSr) == .unreachable("unexpected hello payload"),
            "numeric screenRecording 0 must be rejected as non-boolean"
        )
        let numericStopped = Data(
            """
            {"jsonrpc":"2.0","id":1,"result":{"protocol":1,"helperVersion":"0.1.0","platform":"macos","osVersion":"26.5.0","permissions":{"accessibility":true,"screenRecording":true},"stopped":1}}
            """.utf8
        )
        check(
            parseHelperHelloResponse(numericStopped) == .unreachable("unexpected hello payload"),
            "numeric stopped 1 must be rejected as non-boolean"
        )

        let featuresHello = Data(
            """
            {"jsonrpc":"2.0","id":1,"result":{"protocol":1,"helperVersion":"0.2.0","platform":"macos","osVersion":"26.5.0","permissions":{"accessibility":true,"screenRecording":true},"stopped":false,"features":["ax-tree","other"]}}
            """.utf8
        )
        let parsedFeatures = parseHelperHelloResponse(featuresHello)
        check(
            parsedFeatures
                == .reachable(
                    HelperHelloSummary(
                        helperVersion: "0.2.0",
                        accessibility: true,
                        screenRecording: true,
                        stopped: false,
                        features: ["ax-tree", "other"]
                    )
                ),
            "hello features array should parse accurately"
        )
        if case .reachable(let summary) = parsedFeatures {
            check(summary.supportsAxTree, "supportsAxTree should be true when ax-tree feature is present")
        } else {
            check(false, "hello features response should be reachable")
        }

        let emptyFeaturesHello = Data(
            """
            {"jsonrpc":"2.0","id":1,"result":{"protocol":1,"helperVersion":"0.2.0","platform":"macos","osVersion":"26.5.0","permissions":{"accessibility":true,"screenRecording":true},"stopped":false,"features":[]}}
            """.utf8
        )
        if case .reachable(let emptySummary) = parseHelperHelloResponse(emptyFeaturesHello) {
            check(emptySummary.features.isEmpty && !emptySummary.supportsAxTree, "empty hello features should mean unsupported")
        } else {
            check(false, "empty hello features should be reachable")
        }
        check(
            !HelperHelloSummary(helperVersion: "0.1.0", accessibility: true, screenRecording: true, stopped: false).supportsAxTree,
            "absent hello features should default to empty and unsupported"
        )

        for badFeaturesJSON in [
            "{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"protocol\":1,\"helperVersion\":\"0.2.0\",\"permissions\":{\"accessibility\":true,\"screenRecording\":true},\"stopped\":false,\"features\":null}}",
            "{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"protocol\":1,\"helperVersion\":\"0.2.0\",\"permissions\":{\"accessibility\":true,\"screenRecording\":true},\"stopped\":false,\"features\":\"ax-tree\"}}",
            "{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"protocol\":1,\"helperVersion\":\"0.2.0\",\"permissions\":{\"accessibility\":true,\"screenRecording\":true},\"stopped\":false,\"features\":42}}",
            "{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"protocol\":1,\"helperVersion\":\"0.2.0\",\"permissions\":{\"accessibility\":true,\"screenRecording\":true},\"stopped\":false,\"features\":[\"ax-tree\",1]}}",
            "{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"protocol\":1,\"helperVersion\":\"0.2.0\",\"permissions\":{\"accessibility\":true,\"screenRecording\":true},\"stopped\":false,\"features\":[true]}}",
            "{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"protocol\":1,\"helperVersion\":\"0.2.0\",\"permissions\":{\"accessibility\":true,\"screenRecording\":true},\"stopped\":false,\"features\":[{}]}}",
        ] {
            check(
                parseHelperHelloResponse(Data(badFeaturesJSON.utf8)) == .unreachable("unexpected hello payload"),
                "invalid hello features payload must be rejected"
            )
        }

        let okPerms = Data(
            """
            {"jsonrpc":"2.0","id":1,"result":{"accessibility":true,"screenRecording":false}}
            """.utf8
        )
        check(
            parseHelperPermissionsResponse(okPerms)
                == .ok(HelperPermissionsResult(accessibility: true, screenRecording: false)),
            "valid requestPermissions response should parse"
        )
        let numPerms = Data(
            """
            {"jsonrpc":"2.0","id":1,"result":{"accessibility":1,"screenRecording":0}}
            """.utf8
        )
        check(
            parseHelperPermissionsResponse(numPerms) == .error("unexpected permissions payload"),
            "numeric requestPermissions values must be rejected"
        )

        // 6. Per-peer method allowlist in peer-auth.swift (S2: hello, close, requestPermissions ONLY)
        let allHelperMethods = [
            "hello", "requestPermissions", "apps", "windows", "tree", "find",
            "frontmost", "hitTest", "humanIdleMs", "captureWindow", "pointer",
            "keys", "text", "scroll", "launch", "quit", "focusWindow", "close",
        ]
        for method in allHelperMethods {
            check(
                peerMayCall(role: .full, method: method),
                ".full role must retain access to \(method)"
            )
            let expectedLauncher =
                (method == "hello" || method == "close" || method == "requestPermissions")
            check(
                peerMayCall(role: .launcherStatus, method: method) == expectedLauncher,
                ".launcherStatus role access mismatch for \(method)"
            )
        }
        check(
            !peerMayCall(role: .launcherStatus, method: "unknownMethod"),
            ".launcherStatus must refuse unknown methods"
        )

        // 7. Row model across S2 states
        let readySnapshot = StatusSnapshot(
            daemon: .running(pid: 1234),
            loginItem: .enabled,
            helper: .reachable(
                HelperHelloSummary(
                    helperVersion: "0.1.0",
                    accessibility: true,
                    screenRecording: true,
                    stopped: false
                )
            ),
            appVersion: "0.24.0",
            nodeVersion: "26.13.1",
            teamID: "FPXHC732KA",
            daemonSocketPath: "/Users/alice/Library/Application Support/Browxai/run/browxai.sock"
        )
        let readyRows = buildStatusMenuRows(readySnapshot, homeDirectory: "/Users/alice")
        check(readyRows.contains { $0.action == .daemonStop && $0.enabled }, "running daemon shows Stop")
        check(readyRows.contains { $0.action == .daemonRestart && $0.enabled }, "running daemon shows Restart")
        check(!readyRows.contains { $0.action == .daemonStart }, "running daemon hides Start")
        check(readyRows.contains { $0.action == .loginItemUnregister && $0.enabled }, "enabled login item can be turned off")
        let loginRow = readyRows.first { $0.action == .loginItemUnregister }
        check(loginRow?.title == "Start at login" && loginRow?.isChecked == true, "menu: Start at login is one checked row")
        check(readyRows.filter { $0.title.contains("Start at login") }.count == 1, "menu: Start at login shows once")
        check(readyRows.allSatisfy { !$0.title.lowercased().contains("login item") }, "menu: one name for Start at login")
        check(
            buildStatusMenuRows(readySnapshot, pendingAction: .loginItemUnregister, homeDirectory: "/Users/alice")
                .contains { $0.title == "Turning off Start at login..." && !$0.enabled },
            "menu: pending Start at login shows a disabled progress title")
        check(!readyRows.contains { $0.action == .startHelper }, "running helper hides Start helper")
        check(readyRows.contains { $0.action == .stopHelper && $0.enabled }, "running helper shows Stop helper")
        check(
            buildStatusMenuRows(readySnapshot, pendingAction: .stopHelper, homeDirectory: "/Users/alice")
                .contains { $0.title == "Stopping helper..." && !$0.enabled },
            "pending Stop helper shows a disabled progress title")
        check(!readyRows.contains { $0.action == .requestPermissions }, "all-granted helper hides Request Permissions")
        check(readyRows.contains { $0.action == .openAccessibilitySettings }, "shows Open Accessibility Settings")
        check(readyRows.contains { $0.action == .openScreenRecordingSettings }, "shows Open Screen Recording Settings")

        // Pending action disables action rows and updates title
        let busyRows = buildStatusMenuRows(
            readySnapshot,
            pendingAction: .daemonRestart,
            feedback: ActionFeedback(message: "Service restarted"),
            homeDirectory: "/Users/alice"
        )
        check(
            busyRows.contains { $0.title == "Restarting service..." && !$0.enabled },
            "pending restart disables row with progress title"
        )
        check(
            busyRows.contains { $0.title == "Stop service" && !$0.enabled },
            "other blocking actions disabled while busy"
        )
        check(
            busyRows.contains { $0.title == "Status: Service restarted" && !$0.enabled },
            "inline feedback row displays last action result"
        )

        // Helper running + permissions missing shows Request Permissions, hides Start helper
        let missingPermSnapshot = StatusSnapshot(
            daemon: .stopped,
            loginItem: .requiresApproval,
            helper: .reachable(
                HelperHelloSummary(
                    helperVersion: "0.1.0",
                    accessibility: true,
                    screenRecording: false,
                    stopped: false
                )
            ),
            appVersion: "0.24.0",
            nodeVersion: "26.13.1",
            teamID: "FPXHC732KA",
            daemonSocketPath: "/tmp/browxai.sock"
        )
        let missingPermRows = buildStatusMenuRows(missingPermSnapshot, homeDirectory: "/Users/alice")
        check(missingPermRows.contains { $0.action == .daemonStart && $0.enabled }, "stopped daemon shows Start")
        check(!missingPermRows.contains { $0.action == .daemonStop }, "stopped daemon hides Stop")
        check(
            missingPermRows.contains { $0.action == .openLoginItemsSettings && $0.enabled },
            "requiresApproval shows Open Login Items"
        )
        check(missingPermRows.contains { $0.title == "Start at login: Needs your approval" }, "menu: approval state names Start at login")
        check(missingPermRows.contains { $0.title == "Turn off Start at login" && $0.enabled }, "menu: an unapproved agent can still be turned off")
        check(
            missingPermRows.contains { $0.title == "Allow Screen Recording" && $0.action == .requestPermissions && $0.enabled },
            "missing permissions names the one to allow"
        )
        check(!missingPermRows.contains { $0.action == .startHelper }, "running helper hides Start helper")

        // Helper not running + macOS 12 shows Start helper & no dead launchctl hint
        let coldStartMac12 = StatusSnapshot(
            daemon: .stopped,
            loginItem: .unsupportedMacOS12,
            helper: .notRunning,
            appVersion: "0.24.0",
            nodeVersion: nil,
            teamID: nil,
            daemonSocketPath: "/tmp/browxai.sock"
        )
        let coldRows = buildStatusMenuRows(coldStartMac12, homeDirectory: "/Users/alice")
        check(coldRows.contains { $0.action == .startHelper && $0.enabled }, "not-running helper shows Start helper")
        check(!coldRows.contains { $0.action == .stopHelper }, "not-running helper hides Stop helper")
        check(!coldRows.contains { $0.action == .requestPermissions }, "not-running helper hides Request Permissions")
        check(
            !coldRows.contains { $0.title.contains("launchctl") },
            "macOS 12 login item omits dead launchctl hint"
        )
        check(
            !coldRows.contains { $0.action == .loginItemRegister || $0.action == .loginItemUnregister },
            "macOS 12 hides SMAppService toggle"
        )

        // Fixed Settings URL constants sanity
        check(
            accessibilitySettingsURLString
                == "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
            "accessibility settings URL constant"
        )
        check(
            screenRecordingSettingsURLString
                == "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
            "screen recording settings URL constant"
        )

        // Menu bar mark icon (macos/launcher/status-icon.swift)
        let arcCenters = BrowxaiMarkGeometry.arcs.map { BrowxaiMarkGeometry.center(of: $0) }
        check(
            abs(arcCenters[0].x - 48.07) < 0.1 && abs(arcCenters[0].y - 48.07) < 0.1,
            "mark arc 1 center is near (48.07, 48.07)"
        )
        check(
            abs(arcCenters[1].x - 47.93) < 0.1 && abs(arcCenters[1].y - 47.93) < 0.1,
            "mark arc 2 center is near (47.93, 47.93)"
        )
        let markImage = makeBrowxaiMarkTemplateImage(pointSize: 18)
        check(markImage.isTemplate, "mark icon must be a template image")
        check(markImage.size == NSSize(width: 18, height: 18), "mark icon is 18x18 points")
        let markRep = NSBitmapImageRep(
            bitmapDataPlanes: nil, pixelsWide: 36, pixelsHigh: 36, bitsPerSample: 8,
            samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB,
            bytesPerRow: 0, bitsPerPixel: 0
        )
        // Set the point size before the context exists so the context draws at 2x.
        markRep?.size = NSSize(width: 18, height: 18)
        if let rep = markRep, let ctx = NSGraphicsContext(bitmapImageRep: rep) {
            NSGraphicsContext.saveGraphicsState()
            NSGraphicsContext.current = ctx
            markImage.draw(in: NSRect(x: 0, y: 0, width: 18, height: 18))
            NSGraphicsContext.restoreGraphicsState()
            var inked = 0
            for y in 0..<36 {
                for x in 0..<36 where (rep.colorAt(x: x, y: y)?.alphaComponent ?? 0) > 0.5 { inked += 1 }
            }
            let coverage = Double(inked) / Double(36 * 36)
            check(coverage > 0.12 && coverage < 0.6, "mark icon ink coverage in range, got \(coverage)")
            check((rep.colorAt(x: 18, y: 18)?.alphaComponent ?? 0) > 0.9, "mark quad center is opaque")
            check((rep.colorAt(x: 0, y: 0)?.alphaComponent ?? 1) < 0.05, "mark top-left corner is transparent")
            check((rep.colorAt(x: 35, y: 0)?.alphaComponent ?? 1) < 0.05, "mark top-right corner is transparent")
            check((rep.colorAt(x: 0, y: 35)?.alphaComponent ?? 1) < 0.05, "mark bottom-left corner is transparent")
            check((rep.colorAt(x: 35, y: 35)?.alphaComponent ?? 1) < 0.05, "mark bottom-right corner is transparent")
        } else {
            check(false, "could not create bitmap context for the mark icon")
        }

        // Status popover model (macos/launcher/status-popover-model.swift)
        func popSnap(
            daemon: DaemonState = .running(pid: 7),
            login: LoginItemState = .enabled,
            helper: HelperProbeState = .reachable(
                HelperHelloSummary(
                    helperVersion: "0.1.0", accessibility: true, screenRecording: true, stopped: false)
            )
        ) -> StatusSnapshot {
            StatusSnapshot(
                daemon: daemon, loginItem: login, helper: helper, appVersion: "1.2.3",
                nodeVersion: "26.0.0", teamID: nil, daemonSocketPath: "/tmp/browxai.sock")
        }
        let popHealthy = buildPopoverModel(popSnap())
        check(popHealthy.health == .healthy, "popover: running with grants is healthy")
        check(popHealthy.serviceOn && popHealthy.serviceToggleAction == .daemonStop, "popover: healthy switch is on and stops")
        check(popHealthy.headline == "Browxai is running", "popover: healthy headline")
        check(popHealthy.footer == "Version 1.2.3 (Node 26.0.0)", "popover: footer shows app and node version")
        check(
            popHealthy.rows.map { $0.title }
                == ["Desktop helper", "Accessibility", "Screen Recording", "Start at login"],
            "popover: row order, with the service in the header only")
        check(popHealthy.rows.filter { $0.action != .none }.map { $0.action } == [.stopHelper, .loginItemUnregister],
            "popover: healthy offers the helper Stop and the login item toggle")
        check(
            buildPopoverModel(popSnap(), pendingAction: .stopHelper).rows.first { $0.title == "Desktop helper" }?.actionTitle
                == "Stopping...",
            "popover: pending helper Stop title")

        let popMissing = buildPopoverModel(
            popSnap(helper: .reachable(
                HelperHelloSummary(helperVersion: "0.1.0", accessibility: true, screenRecording: false, stopped: false))))
        check(popMissing.health == .attention, "popover: missing Screen Recording needs attention")
        check(popMissing.subline == "Screen Recording is off", "popover: missing Screen Recording subline")
        check(
            popMissing.rows.first { $0.title == "Screen Recording" }?.action == .requestPermissions,
            "popover: missing Screen Recording row requests permissions")
        check(
            popMissing.rows.first { $0.title == "Accessibility" }?.action == MenuRow.Action.none,
            "popover: granted Accessibility row has no action")

        let popStopped = buildPopoverModel(popSnap(daemon: .stopped, login: .notRegistered, helper: .notRunning))
        check(popStopped.health == .stopped, "popover: stopped daemon is stopped")
        check(!popStopped.serviceOn && popStopped.serviceToggleAction == .daemonStart, "popover: stopped switch is off and starts")
        check(popStopped.rows.first { $0.title == "Desktop helper" }?.action == .startHelper, "popover: helper row offers Start")
        check(popStopped.rows.first { $0.title == "Start at login" }?.action == .loginItemRegister, "popover: login item offers Turn on")

        check(
            popHealthy.rows.first { $0.title == "Start at login" }?.control == .toggle(isOn: true),
            "popover: enabled login item renders as an on switch")
        check(
            popStopped.rows.first { $0.title == "Start at login" }?.control == .toggle(isOn: false),
            "popover: unregistered login item renders as an off switch")
        check(
            buildPopoverModel(popSnap(login: .requiresApproval)).rows.last?.control == .button,
            "popover: login item needing approval keeps its button")
        check(
            popHealthy.rows.first { $0.title == "Accessibility" }?.control == .button,
            "popover: other rows default to a button control")
        check(buildPopoverModel(popSnap(daemon: .unknown("x"))).health == .attention, "popover: unknown daemon needs attention")
        check(
            buildPopoverModel(popSnap(login: .requiresApproval)).rows.last?.action == .openLoginItemsSettings,
            "popover: login item approval opens Settings")
        check(buildPopoverModel(popSnap(login: .requiresApproval)).health == .attention, "popover: login approval needs attention")

        let popBusy = buildPopoverModel(
            popSnap(helper: .notRunning), pendingAction: .startHelper, feedback: ActionFeedback(message: ""))
        check(!popBusy.serviceToggleEnabled, "popover: switch disabled while an action runs")
        check(popBusy.rows.first { $0.title == "Desktop helper" }?.actionTitle == "Starting...", "popover: pending helper title")
        check(popBusy.rows.allSatisfy { !$0.actionEnabled || $0.action == .openLoginItemsSettings }, "popover: buttons disabled while busy")
        let popStarting = buildPopoverModel(
            popSnap(daemon: .stopped, login: .notRegistered, helper: .notRunning), pendingAction: .daemonStart)
        check(popStarting.serviceOn && !popStarting.serviceToggleEnabled, "popover: the switch stays on, disabled, while the service starts")
        let popStopping = buildPopoverModel(popSnap(), pendingAction: .daemonStop)
        check(!popStopping.serviceOn && popStopping.serviceToggleAction == .daemonStop, "popover: the switch stays off while the service stops")
        let popLoginOn = buildPopoverModel(popSnap(login: .notRegistered), pendingAction: .loginItemRegister)
            .rows.first { $0.title == "Start at login" }
        check(
            popLoginOn?.control == .toggle(isOn: true) && popLoginOn?.detail == "Turning on..." && popLoginOn?.actionEnabled == false,
            "popover: Start at login says it is turning on")
        check(visibleFeedback(nil, pendingAction: nil) == nil, "feedback: nothing to say when idle")
        check(
            visibleFeedback(ActionFeedback(message: ""), pendingAction: .capabilityWrite)?.message == "Saving the change...",
            "feedback: a running action says what it does")
        check(
            visibleFeedback(ActionFeedback(message: "Saved"), pendingAction: .capabilityWrite)?.message == "Saved",
            "feedback: a reported line wins over the progress line")
        check(
            PendingAction.daemonRestart.holdsQuit && PendingAction.capabilityWrite.holdsQuit
                && !PendingAction.reload.holdsQuit && !PendingAction.capabilityAuthentication.holdsQuit,
            "quit: waits for a restart and a write only")
        check(popBusy.feedback == nil, "popover: empty feedback is dropped")
        check(
            buildPopoverModel(popSnap(), feedback: ActionFeedback(message: "Copied")).feedback == "Copied",
            "popover: feedback passes through")

        // Status menu panel geometry, clamping, top-anchored resizing, dismissal, and footer fit
        let primaryVisible = CGRect(x: 0, y: 0, width: 1440, height: 875)
        let panelSize = CGSize(width: statusPopoverWidth, height: 300)

        // Normal placement centered under status item with exact gap below menu bar
        let normalFrame = popoverPanelFrame(
            anchorRect: CGRect(x: 1100, y: 875, width: 28, height: 25),
            panelSize: panelSize,
            visibleFrame: primaryVisible,
            gap: 6
        )
        check(normalFrame == CGRect(x: 934, y: 569, width: 360, height: 300),
            "panel frame: normal centers under anchor with 6pt gap, got \(normalFrame)")
        check(normalFrame.maxY == primaryVisible.maxY - 6,
            "panel frame: top edge sits exactly gap below menu bar")

        // Right-edge clamp (status item near rightmost edge of screen)
        let rightEdgeFrame = popoverPanelFrame(
            anchorRect: CGRect(x: 1404, y: 875, width: 28, height: 25),
            panelSize: panelSize,
            visibleFrame: primaryVisible,
            gap: 6
        )
        check(rightEdgeFrame.maxX == primaryVisible.maxX - statusPopoverScreenMargin,
            "panel frame: right-edge clamps to visibleFrame.maxX - margin, got \(rightEdgeFrame)")
        check(rightEdgeFrame.minX == 1440 - 360 - 8,
            "panel frame: right-edge minX matches expected clamp")
        check(rightEdgeFrame.maxY == 869,
            "panel frame: right-edge keeps top edge below menu bar")

        // Left-edge clamp (status item near leftmost edge of screen)
        let leftEdgeFrame = popoverPanelFrame(
            anchorRect: CGRect(x: 12, y: 875, width: 28, height: 25),
            panelSize: panelSize,
            visibleFrame: primaryVisible,
            gap: 6
        )
        check(leftEdgeFrame.minX == primaryVisible.minX + statusPopoverScreenMargin,
            "panel frame: left-edge clamps to visibleFrame.minX + margin, got \(leftEdgeFrame)")
        check(leftEdgeFrame.maxY == 869,
            "panel frame: left-edge keeps top edge below menu bar")

        // Second monitor with negative X coordinates (normal, right clamp, left clamp)
        let leftMonitor = CGRect(x: -1920, y: 0, width: 1920, height: 1055)
        let negNormal = popoverPanelFrame(
            anchorRect: CGRect(x: -500, y: 1055, width: 28, height: 25),
            panelSize: panelSize,
            visibleFrame: leftMonitor,
            gap: 6
        )
        check(negNormal == CGRect(x: -666, y: 749, width: 360, height: 300),
            "panel frame: negative-X monitor centers cleanly, got \(negNormal)")

        let negRightClamp = popoverPanelFrame(
            anchorRect: CGRect(x: -40, y: 1055, width: 28, height: 25),
            panelSize: panelSize,
            visibleFrame: leftMonitor,
            gap: 6
        )
        check(negRightClamp.maxX == -statusPopoverScreenMargin && negRightClamp.minX == -368,
            "panel frame: negative-X monitor right-edge clamps cleanly, got \(negRightClamp)")

        let negLeftClamp = popoverPanelFrame(
            anchorRect: CGRect(x: -1910, y: 1055, width: 28, height: 25),
            panelSize: panelSize,
            visibleFrame: leftMonitor,
            gap: 6
        )
        check(negLeftClamp.minX == -1920 + statusPopoverScreenMargin,
            "panel frame: negative-X monitor left-edge clamps cleanly, got \(negLeftClamp)")

        // Anchor higher than visibleFrame.maxY (e.g. notch / tall menu bar) never overlaps menu bar
        let highAnchorFrame = popoverPanelFrame(
            anchorRect: CGRect(x: 900, y: 900, width: 28, height: 38),
            panelSize: panelSize,
            visibleFrame: primaryVisible,
            gap: 6
        )
        check(highAnchorFrame.maxY == primaryVisible.maxY - 6,
            "panel frame: anchor above visibleFrame.maxY still anchors below visibleFrame.maxY")

        // Short screen never pushes panel top into the menu bar
        let shortVisible = CGRect(x: 0, y: 0, width: 1280, height: 310)
        let shortFrame = popoverPanelFrame(
            anchorRect: CGRect(x: 800, y: 310, width: 28, height: 25),
            panelSize: CGSize(width: 360, height: 300),
            visibleFrame: shortVisible,
            gap: 6
        )
        check(shortFrame.maxY <= shortVisible.maxY && shortFrame.minY >= shortVisible.minY,
            "panel frame: short screen clamps without crossing menu bar, got \(shortFrame)")

        // Ultra-narrow screen where panel is wider than visibleFrame keeps leading edge on screen
        let narrowVisible = CGRect(x: 100, y: 0, width: 320, height: 800)
        let narrowFrame = popoverPanelFrame(
            anchorRect: CGRect(x: 200, y: 800, width: 28, height: 25),
            panelSize: panelSize,
            visibleFrame: narrowVisible,
            gap: 6
        )
        check(narrowFrame.minX == narrowVisible.minX,
            "panel frame: ultra-narrow screen aligns leading edge to visibleFrame.minX")

        // Top-anchored resizing (feedback banner appears and disappears without jumping upward)
        let grownFrame = popoverResizedPanelFrame(
            currentFrame: normalFrame,
            newSize: CGSize(width: statusPopoverWidth, height: 365),
            visibleFrame: primaryVisible
        )
        check(grownFrame.maxY == normalFrame.maxY && grownFrame.minY == normalFrame.minY - 65,
            "panel resize: growing height expands downward and keeps top edge anchored, got \(grownFrame)")
        let shrunkFrame = popoverResizedPanelFrame(
            currentFrame: grownFrame,
            newSize: CGSize(width: statusPopoverWidth, height: 280),
            visibleFrame: primaryVisible
        )
        check(shrunkFrame.maxY == normalFrame.maxY && shrunkFrame.height == 280,
            "panel resize: shrinking height keeps top edge anchored, got \(shrunkFrame)")

        // The real panel (macos/launcher/status-popover.swift), built offscreen and never
        // ordered front: after each update and a layout pass the window, its background,
        // the content view and the row stack all share one height, so no row sits above
        // the panel's top edge.
        _ = NSApplication.shared
        let panelController = StatusMenuPanelController()
        if let panelWindow = NSApp.windows.first(where: { $0 is NSPanel && $0.accessibilityLabel() == "Browxai" }),
            let panelBackground = panelWindow.contentView,
            let panelContent = panelBackground.subviews.first,
            let panelStack = panelContent.subviews.first
        {
            let fullPanelModel = buildPopoverModel(
                popSnap(), strings: .englishFallback)
            let tallPanelModel = buildPopoverModel(
                popSnap(), feedback: ActionFeedback(message: "Helper stopped. It restarts when an agent needs it."),
                updateHint: "Update available: 9.9.9", finishSetupLine: "Finish setup (step 3 of 5)",
                strings: .englishFallback)
            let steps: [(String, PopoverModel)] = [
                ("loading", loadingPopoverModel(strings: .englishFallback)),
                ("all rows after loading", fullPanelModel),
                ("more rows", tallPanelModel),
                ("fewer rows", fullPanelModel),
                ("back to loading", loadingPopoverModel(strings: .englishFallback)),
                ("all rows again", fullPanelModel),
            ]
            for (name, model) in steps {
                panelController.update(model)
                panelWindow.layoutIfNeeded()
                let stackHeight = panelStack.frame.height
                check(stackHeight > 0 && stackHeight == panelStack.fittingSize.height,
                    "panel layout (\(name)): row stack keeps its fitting height, got \(panelStack.frame)")
                check(panelWindow.frame.height == stackHeight && panelBackground.frame.height == stackHeight
                        && panelContent.frame == panelBackground.bounds,
                    "panel layout (\(name)): window \(panelWindow.frame.height), background \(panelBackground.frame), content \(panelContent.frame) match the rows \(stackHeight)")
                check(panelStack.frame.maxY == panelBackground.bounds.maxY && panelStack.frame.minY == 0,
                    "panel layout (\(name)): no row above the top edge, stack \(panelStack.frame) in \(panelBackground.bounds)")
            }
        } else {
            check(false, "panel layout: the status panel window was not created")
        }
        _ = panelController

        // Dismissal state-machine rules (global mouse-down, local events, app activation, key window)
        let anchorBox = CGRect(x: 1100, y: 875, width: 28, height: 25)
        check(
            shouldDismissPanelOnGlobalMouseDown(
                mouseLocation: CGPoint(x: 200, y: 400), panelFrame: normalFrame,
                anchorFrame: anchorBox, modalActive: false),
            "panel dismiss: global click outside dismisses")
        check(
            shouldDismissPanelOnGlobalMouseDown(
                mouseLocation: CGPoint(x: 1200, y: 885), panelFrame: normalFrame,
                anchorFrame: anchorBox, modalActive: false),
            "panel dismiss: global click on another menu bar item dismisses")
        check(
            !shouldDismissPanelOnGlobalMouseDown(
                mouseLocation: CGPoint(x: 1000, y: 700), panelFrame: normalFrame,
                anchorFrame: anchorBox, modalActive: false),
            "panel dismiss: global click inside panel frame does not dismiss")
        check(
            !shouldDismissPanelOnGlobalMouseDown(
                mouseLocation: CGPoint(x: 1110, y: 885), panelFrame: normalFrame,
                anchorFrame: anchorBox, modalActive: false),
            "panel dismiss: global click on own status bar button lets toggle close once")
        check(
            !shouldDismissPanelOnGlobalMouseDown(
                mouseLocation: CGPoint(x: 200, y: 400), panelFrame: normalFrame,
                anchorFrame: anchorBox, modalActive: true),
            "panel dismiss: global click never interferes while modal alert is active")
        check(
            shouldDismissPanelOnGlobalMouseDown(
                mouseLocation: CGPoint(x: 10, y: 10), panelFrame: normalFrame,
                anchorFrame: nil, modalActive: false),
            "panel dismiss: global click with nil anchor frame dismisses")

        check(
            popoverLocalEventDecision(
                isKeyDown: true, keyCode: statusPopoverEscapeKeyCode,
                isTargetPanelWindow: true, isTargetAnchorWindow: false, modalActive: false)
                == .dismissAndConsume,
            "panel dismiss: local Escape closes panel and consumes key event")
        check(
            popoverLocalEventDecision(
                isKeyDown: true, keyCode: 36,
                isTargetPanelWindow: true, isTargetAnchorWindow: false, modalActive: false)
                == .passThrough,
            "panel dismiss: local non-Escape key passes through")
        check(
            popoverLocalEventDecision(
                isKeyDown: true, keyCode: statusPopoverEscapeKeyCode,
                isTargetPanelWindow: false, isTargetAnchorWindow: false, modalActive: true)
                == .passThrough,
            "panel dismiss: local Escape passes through to active modal alert")
        check(
            popoverLocalEventDecision(
                isKeyDown: false, keyCode: 0,
                isTargetPanelWindow: true, isTargetAnchorWindow: false, modalActive: false)
                == .passThrough,
            "panel dismiss: local click inside panel passes through")
        check(
            popoverLocalEventDecision(
                isKeyDown: false, keyCode: 0,
                isTargetPanelWindow: false, isTargetAnchorWindow: true, modalActive: false)
                == .passThrough,
            "panel dismiss: local click on status bar anchor window passes through without double-toggle")
        check(
            popoverLocalEventDecision(
                isKeyDown: false, keyCode: 0,
                isTargetPanelWindow: false, isTargetAnchorWindow: false, modalActive: false)
                == .dismissAndPassThrough,
            "panel dismiss: local click on another Browxai window dismisses panel and passes click through")
        check(
            popoverLocalEventDecision(
                isKeyDown: false, keyCode: 0,
                isTargetPanelWindow: false, isTargetAnchorWindow: false, modalActive: true)
                == .passThrough,
            "panel dismiss: local click during active modal alert never interferes with alert")

        check(
            shouldDismissPanelOnActivatedApplication(activatedPID: 999, ownPID: 100),
            "panel dismiss: activating another app dismisses")
        check(
            !shouldDismissPanelOnActivatedApplication(activatedPID: 100, ownPID: 100),
            "panel dismiss: activating Browxai itself does not dismiss")
        check(
            shouldDismissPanelOnWindowDidBecomeKey(isPanelWindow: false),
            "panel dismiss: another Browxai window or alert becoming key dismisses panel")
        check(
            !shouldDismissPanelOnWindowDidBecomeKey(isPanelWindow: true),
            "panel dismiss: panel itself becoming key does not dismiss")

        // Footer localization and non-truncation layout check (English & Spanish)
        let popEnStrings = AppStrings.fromTable(readStringsTable("macos/launcher/en.lproj/Localizable.strings"))
        let popEsStrings = AppStrings.fromTable(readStringsTable("macos/launcher/es.lproj/Localizable.strings"))
        let popEnModel = buildPopoverModel(popSnap(), strings: popEnStrings)
        let popEsModel = buildPopoverModel(popSnap(), strings: popEsStrings)
        check(popEnModel.footer == "Version 1.2.3 (Node 26.0.0)", "popover footer (EN): version with node from catalog")
        check(popEsModel.footer == "Versión 1.2.3 (Node 26.0.0)", "popover footer (ES): version with node from catalog")
        check(popEnModel.openButtonTitle == "Open Browxai" && popEnModel.quitButtonTitle == "Quit", "popover footer (EN): button titles from catalog")
        check(popEsModel.openButtonTitle == "Abrir Browxai" && popEsModel.quitButtonTitle == "Salir", "popover footer (ES): button titles from catalog")
        let popNoNodeSnap = StatusSnapshot(
            daemon: .running(pid: 1),
            loginItem: .notRegistered,
            helper: .notRunning,
            appVersion: "0.29.1",
            nodeVersion: nil,
            teamID: nil,
            daemonSocketPath: "/tmp/s.sock"
        )
        check(buildPopoverModel(popNoNodeSnap, strings: popEnStrings).footer == "Version 0.29.1", "popover footer (EN): version without node")
        check(buildPopoverModel(popNoNodeSnap, strings: popEsStrings).footer == "Versión 0.29.1", "popover footer (ES): version without node")
        let popLoadingEs = loadingPopoverModel(strings: popEsStrings)
        check(popLoadingEs.openButtonTitle == "Abrir Browxai" && popLoadingEs.quitButtonTitle == "Salir", "popover loading (ES): button titles from catalog")

        let footerFont = NSFont.systemFont(ofSize: 11)
        func smallButtonWidth(_ title: String) -> CGFloat {
            let btn = NSButton(title: title, target: nil, action: nil)
            btn.bezelStyle = .rounded
            btn.controlSize = .small
            return ceil(btn.fittingSize.width)
        }
        let enFooterAvail = popoverFooterLabelAvailableWidth(
            openButtonWidth: smallButtonWidth(popEnModel.openButtonTitle),
            quitButtonWidth: smallButtonWidth(popEnModel.quitButtonTitle)
        )
        let esFooterAvail = popoverFooterLabelAvailableWidth(
            openButtonWidth: smallButtonWidth(popEsModel.openButtonTitle),
            quitButtonWidth: smallButtonWidth(popEsModel.quitButtonTitle)
        )
        for (appVer, nodeVer) in [("0.28.0", "26.13.1"), ("0.28.1", "22.14.0"), ("10.28.1", "26.13.1")] {
            let snap = StatusSnapshot(
                daemon: .running(pid: 1),
                loginItem: .notRegistered,
                helper: .notRunning,
                appVersion: appVer,
                nodeVersion: nodeVer,
                teamID: nil,
                daemonSocketPath: "/tmp/s.sock"
            )
            let enSample = buildPopoverModel(snap, strings: popEnStrings).footer
            let esSample = buildPopoverModel(snap, strings: popEsStrings).footer
            let enNeeded = ceil((enSample as NSString).size(withAttributes: [.font: footerFont]).width)
            let esNeeded = ceil((esSample as NSString).size(withAttributes: [.font: footerFont]).width)
            check(
                enNeeded <= enFooterAvail,
                "popover footer (EN): '\(enSample)' (\(enNeeded)pt) fits in \(enFooterAvail)pt without truncation")
            check(
                esNeeded <= esFooterAvail,
                "popover footer (ES): '\(esSample)' (\(esNeeded)pt) fits in \(esFooterAvail)pt without truncation")
        }

        // Companion window model (macos/launcher/status-companion-model.swift)
        let compSnap = popSnap(helper: .reachable(
            HelperHelloSummary(helperVersion: "0.1.0", accessibility: true, screenRecording: false, stopped: false)))
        let compOverview = buildCompanionOverview(compSnap, homeDirectory: "/Users/tester")
        check(compOverview.popover.health == .attention, "companion: overview reuses the popover health")
        check(compOverview.details.map { $0.label } == ["Version", "Socket"], "companion: detail rows (no signature row)")
        check(compOverview.details[0].value == "1.2.3 (Node 26.0.0)", "companion: version detail")
        check(compOverview.details[1].action == .copySocket, "companion: socket detail copies")
        check(compOverview.buttons.map { $0.action } == [.daemonRestart], "companion: running offers Restart")
        check(
            buildCompanionOverview(popSnap(daemon: .stopped, helper: .notRunning)).buttons.isEmpty,
            "companion: stopped offers no Restart")
        check(
            !buildCompanionOverview(compSnap, pendingAction: .daemonRestart).buttons[0].enabled,
            "companion: Restart disabled while busy")
        let cards = buildPermissionCards(compSnap)
        check(cards.map { $0.title } == ["Accessibility", "Screen Recording"], "companion: permission cards")
        check(cards[0].state == .ok && cards[0].buttons.map { $0.action } == [.openAccessibilitySettings],
            "companion: granted Accessibility only opens Settings")
        check(cards[1].state == .warning && cards[1].buttons.map { $0.action } == [.requestPermissions, .openScreenRecordingSettings],
            "companion: missing Screen Recording offers Allow and Settings")
        let unknownCards = buildPermissionCards(popSnap(helper: .notRunning))
        check(unknownCards.allSatisfy { $0.state == .unknown }, "companion: helper down makes permission state unknown")
        check(
            !buildPermissionCards(compSnap, pendingAction: .requestPermissions)[1].buttons[0].enabled,
            "companion: Allow disabled while busy")

        // MCP Clients and Settings panes (macos/launcher/status-companion-model.swift)
        check(
            CompanionPane.allCases.map { $0.title } == ["Overview", "Permissions", "Capabilities", "Approvals", "Sites", "Diagnostics", "Tools", "MCP Clients", "Settings", "Advanced"],
            "companion: ten sidebar panes including Approvals, Sites, Diagnostics, Tools, and Advanced")
        check(jsonStringLiteral("a/b") == "\"a/b\"", "json literal: plain path")
        check(jsonStringLiteral("a\"b\\c") == "\"a\\\"b\\\\c\"", "json literal: quote and backslash")
        check(jsonStringLiteral("a\nb") == "\"a\\nb\"", "json literal: newline")
        check(jsonStringLiteral("a\u{1}b") == "\"a\\u0001b\"", "json literal: control character")
        check(shellQuote("/Applications/Browxai.app/x") == "'/Applications/Browxai.app/x'", "shell quote: plain path")
        check(shellQuote("/My Apps/it's") == "'/My Apps/it'\\''s'", "shell quote: space and apostrophe")
        let appSnippets = buildMcpSnippets(wrapperPath: "/Applications/Browxai.app/Contents/Resources/bin/browxai")
        check(appSnippets.count == 6, "mcp snippets: app launcher JSON, Claude Code, Codex command, Codex TOML, npx JSON, Codex npx")
        check(
            appSnippets[0].text.contains("\"command\": \"/Applications/Browxai.app/Contents/Resources/bin/browxai\""),
            "mcp snippets: JSON uses the packaged launcher")
        check(
            appSnippets[1].text == "claude mcp add --scope user browxai -- '/Applications/Browxai.app/Contents/Resources/bin/browxai' 'bridge'",
            "mcp snippets: Claude Code command")
        check(buildMcpSnippets(wrapperPath: nil).count == 2, "mcp snippets: only the two npx entries without a packaged launcher")
        if let json = try? JSONSerialization.jsonObject(with: Data(appSnippets[0].text.utf8)) as? [String: Any],
            let servers = json["mcpServers"] as? [String: Any]
        {
            check(servers["browxai"] != nil, "mcp snippets: JSON parses and names browxai")
            check(jsonConfiguredArgs(fromJSON: Data(appSnippets[0].text.utf8)) == ["bridge"], "mcp snippets: JSON runs the bridge")
        } else {
            check(false, "mcp snippets: JSON snippet must parse")
        }
        let tricky = buildMcpSnippets(wrapperPath: "/Users/a b/\"q\"/browxai")[0].text
        check(
            (try? JSONSerialization.jsonObject(with: Data(tricky.utf8))) != nil,
            "mcp snippets: JSON still parses for a path with a space and quotes")

        let settingsModel = buildCompanionSettings(compSnap, macOSVersion: "Version 14.5 (Build X)", homeDirectory: "/Users/tester")
        check(settingsModel.loginRow?.title == "Start at login", "settings: login row present")
        check(
            settingsModel.buttons.map { $0.title } == ["Set up again", "All release notes", "Copy diagnostics", "Quit Browxai"],
            "settings: buttons")
        check(settingsModel.buttons[1].action == .openReleaseNotes(tag: nil), "settings: all release notes opens the list")
        check(settingsModel.updates == nil, "settings: no Updates section without an update input")
        check(settingsModel.buttons[2].action == .copyText(settingsModel.diagnostics), "settings: diagnostics copy payload")
        check(settingsModel.diagnostics.hasPrefix("Browxai 1.2.3 (Node 26.0.0)\nmacOS Version 14.5 (Build X)"), "diagnostics: header lines")
        check(settingsModel.diagnostics.contains("Screen Recording: Not allowed"), "diagnostics: permission state")
        check(settingsModel.diagnostics.contains("Background service: Running (PID "), "diagnostics: service state")
        check(settingsModel.diagnostics.contains("Socket: /tmp/browxai.sock"), "diagnostics: socket line")
        check(releaseNotesURLString.hasPrefix("https://"), "release notes URL is https")

        check(onboardingCompletedDefaultsKey.hasPrefix("com.kalebtec.browxai."), "onboarding: defaults key namespace")

        // MCP client integration (status-mcp-model.swift, status-mcp-config.swift, status-mcp-runner.swift)
        let w = "/Applications/Browxai.app/Contents/Resources/bin/browxai"
        check(
            mcpArgvSteps(client: .claudeCode, operation: .add, wrapperPath: w)
                == [["mcp", "add", "--scope", "user", "browxai", "--", w, "bridge"]], "mcp argv: claude add")
        check(
            mcpArgvSteps(client: .claudeCode, operation: .remove, wrapperPath: nil)
                == [["mcp", "remove", "--scope", "user", "browxai"]], "mcp argv: claude remove pins user scope")
        check(
            mcpArgvSteps(client: .codex, operation: .add, wrapperPath: w) == [["mcp", "add", "browxai", "--", w, "bridge"]],
            "mcp argv: codex add")
        check(
            mcpArgvSteps(client: .claudeCode, operation: .update, wrapperPath: w)?.last?.suffix(2) == [w, "bridge"],
            "mcp argv: update ends with the bridge entry")
        check(
            mcpArgvSteps(client: .codex, operation: .remove, wrapperPath: nil) == [["mcp", "remove", "browxai"]],
            "mcp argv: codex remove")
        check(
            mcpArgvSteps(client: .codex, operation: .update, wrapperPath: w)?.count == 2
                && mcpArgvSteps(client: .codex, operation: .update, wrapperPath: w)?[0] == ["mcp", "remove", "browxai"],
            "mcp argv: update is remove then add")
        check(mcpArgvSteps(client: .claudeCode, operation: .add, wrapperPath: nil) == nil, "mcp argv: add needs a launcher")
        check(mcpArgvSteps(client: .codex, operation: .update, wrapperPath: "") == nil, "mcp argv: update needs a launcher")
        let confirm = mcpConfirmationText(
            client: .claudeCode, operation: .add, binaryPath: "/Users/a b/.local/bin/claude",
            steps: mcpArgvSteps(client: .claudeCode, operation: .add, wrapperPath: w)!)
        check(confirm.title == "Connect Browxai to Claude Code?", "mcp confirm: title")
        check(
            confirm.body.contains("'/Users/a b/.local/bin/claude' mcp add --scope user browxai -- " + w + " bridge")
                && confirm.body.contains("~/.claude.json"),
            "mcp confirm: exact command and file")
        check(confirm.body.contains("The entry runs browxai bridge, so Claude Code uses the Browxai service"), "mcp confirm: add names the bridge")
        let updConfirm = mcpConfirmationText(
            client: .codex, operation: .update, binaryPath: "/b/codex",
            steps: mcpArgvSteps(client: .codex, operation: .update, wrapperPath: w)!)
        check(updConfirm.body.contains("The new entry runs browxai bridge") && updConfirm.body.contains("Restart Codex after the update so it reconnects."), "mcp confirm: update names the bridge and the reconnect")
        check(updConfirm.body.contains("started its own server, which ignores that pane"), "mcp confirm: update explains the old form")
        let rmConfirm = mcpConfirmationText(
            client: .codex, operation: .remove, binaryPath: "/b/codex",
            steps: mcpArgvSteps(client: .codex, operation: .remove, wrapperPath: nil)!)
        check(!rmConfirm.body.contains("bridge"), "mcp confirm: remove does not mention the bridge")
        check(!(confirm.body + updConfirm.body).contains("\u{2014}"), "mcp confirm: no em dash")
        check(
            mcpResultMessage(client: .codex, operation: .update, failedStep: 1, stepCount: 2, exitCode: 3, timedOut: false)
                .contains("adding it again failed (exit code 3)"),
            "mcp result: failed re-add after remove")
        check(
            mcpResultMessage(client: .codex, operation: .add, failedStep: 0, stepCount: 1, exitCode: nil, timedOut: true)
                .contains("timed out"),
            "mcp result: timeout")
        check(
            mcpResultMessage(client: .claudeCode, operation: .add, failedStep: nil, stepCount: 1, exitCode: 0, timedOut: false)
                == "Connected to Claude Code. Restart Claude Code to load it.",
            "mcp result: success line")

        check(
            claudeConfiguredCommand(fromJSON: Data(#"{"mcpServers":{"browxai":{"command":"/x/browxai","args":[]}}}"#.utf8)) == "/x/browxai",
            "claude config: reads the browxai command")
        check(claudeConfiguredCommand(fromJSON: Data(#"{"mcpServers":{"other":{"command":"/y"}}}"#.utf8)) == nil, "claude config: other servers only")
        check(claudeConfiguredCommand(fromJSON: Data("not json".utf8)) == nil, "claude config: malformed")
        check(claudeConfiguredCommand(fromJSON: Data("[1,2]".utf8)) == nil, "claude config: non-object root")
        check(claudeConfiguredCommand(fromJSON: Data(#"{"mcpServers":{"browxai":{"url":"https://x"}}}"#.utf8)) == nil, "claude config: no command")
        check(
            codexConfiguredCommand(fromTOML: "model = \"x\"\n[mcp_servers.browxai]\ncommand = \"/x/browxai\"\nargs = []\n") == "/x/browxai",
            "codex config: bare table")
        check(
            codexConfiguredCommand(fromTOML: "[mcp_servers.\"browxai\"]\n  command   =   '/lit/browxai'\n") == "/lit/browxai",
            "codex config: quoted key and literal string")
        check(
            codexConfiguredCommand(fromTOML: "[mcp_servers.other]\ncommand = \"/y\"\n[mcp_servers.browxai]\nenv = {}\n") == nil,
            "codex config: command of another table is not matched")
        check(
            codexConfiguredCommand(fromTOML: "[mcp_servers.browxai]\n[mcp_servers.other]\ncommand = \"/y\"\n") == nil,
            "codex config: scan stops at the next table")
        check(
            codexConfiguredCommand(fromTOML: "[mcp_servers.browxai]\ncommand = \"/a\\\\b \\\"q\\\"\"\n") == "/a\\b \"q\"",
            "codex config: basic string escapes")
        check(codexConfiguredCommand(fromTOML: "[mcp_servers.browxai]\ncommand = unquoted\n") == nil, "codex config: unquoted value refused")
        check(codexConfiguredCommand(fromTOML: "") == nil, "codex config: empty file")

        // Bridge entries: the args readers and the entry form.
        check(jsonConfiguredArgs(fromJSON: Data(#"{"mcpServers":{"browxai":{"command":"/x","args":["bridge"]}}}"#.utf8)) == ["bridge"], "json args: reads the list")
        check(jsonConfiguredArgs(fromJSON: Data(#"{"mcpServers":{"browxai":{"command":"/x"}}}"#.utf8)) == nil, "json args: absent key is nil")
        check(jsonConfiguredArgs(fromJSON: Data(#"{"mcpServers":{"browxai":{"command":"/x","args":[]}}}"#.utf8)) == [], "json args: empty list")
        check(jsonConfiguredArgs(fromJSON: Data(#"{"mcpServers":{"browxai":{"command":"/x","args":"bridge"}}}"#.utf8))?.count == 1 && jsonConfiguredArgs(fromJSON: Data(#"{"mcpServers":{"browxai":{"command":"/x","args":"bridge"}}}"#.utf8)) != ["bridge"], "json args: a string is not read as a list")
        check(jsonConfiguredArgs(fromJSON: Data(#"{"mcpServers":{"browxai":{"command":"/x","args":[1]}}}"#.utf8))?.isEmpty == false, "json args: a number is never read as no arguments")
        check(codexConfiguredArgs(fromTOML: "[mcp_servers.browxai]\ncommand = \"/x\"\nargs = [\"bridge\"]\n") == ["bridge"], "codex args: one-line array")
        check(codexConfiguredArgs(fromTOML: "[mcp_servers.browxai]\nargs = [ 'bridge', ]  # note\n") == ["bridge"], "codex args: literal string, trailing comma and comment")
        check(codexConfiguredArgs(fromTOML: "[mcp_servers.browxai]\ncommand = \"/x\"\n") == nil, "codex args: absent key is nil")
        check(codexConfiguredArgs(fromTOML: "[mcp_servers.browxai]\nargs = []\n") == [], "codex args: empty array")
        check(codexConfiguredArgs(fromTOML: "[mcp_servers.other]\nargs = [\"x\"]\n[mcp_servers.browxai]\ncommand = \"/x\"\n") == nil, "codex args: another table's args are not matched")
        check(codexConfiguredArgs(fromTOML: "[mcp_servers.browxai]\nargs = [\n  \"bridge\",\n]\n") == ["["], "codex args: a multi-line array comes back raw, never as no arguments")
        check(parseTomlStringArray("[\"a\\\"b\", 'c']") == ["a\"b", "c"] && parseTomlStringArray("[\"a\" \"b\"]") == nil && parseTomlStringArray("[\"a\"] x") == nil, "toml array: escapes, separators, trailing text")
        check(mcpEntryForm(command: w, args: ["bridge"], wrapperPath: w) == .bridge, "entry form: bridge")
        check(mcpEntryForm(command: w, args: nil, wrapperPath: w) == .ownServer && mcpEntryForm(command: w, args: [], wrapperPath: w) == .ownServer, "entry form: no args is the older form")
        check(mcpEntryForm(command: w, args: ["bridge", "--socket", "/tmp/s"], wrapperPath: w) == .other(w + " bridge --socket /tmp/s"), "entry form: other arguments are shown")
        check(mcpEntryForm(command: "/old", args: ["bridge"], wrapperPath: w) == .other("/old bridge"), "entry form: another launcher")
        check(mcpEntryForm(command: w, args: ["bridge"], wrapperPath: nil) == .other(w + " bridge"), "entry form: no packaged launcher")
        check(mcpBridgeArguments == ["bridge"], "entry form: the init entry's arguments")

        check(nodeVersionPrecedes("v9.0.0", "v26.5.0") && !nodeVersionPrecedes("v26.5.0", "v9.0.0"), "semver: numeric not lexicographic")
        check(nodeVersionPrecedes("v22.1.0", "v22.10.0"), "semver: minor numeric")
        let dirs = clientBinaryDirectories(home: "/Users/t", nodeVersionDirs: ["v9.0.0", "v26.5.0", "../evil", "v20.1.0/x", "notes"])
        check(dirs.suffix(2) == ["/Users/t/.nvm/versions/node/v26.5.0/bin", "/Users/t/.nvm/versions/node/v9.0.0/bin"], "client dirs: nvm newest first, bad names dropped")
        check(dirs.first == "/Users/t/.local/bin", "client dirs: fixed list first")
        let env = mcpChildEnvironment(home: "/Users/t", user: "t", binaryDirectory: "/n/bin")
        check(Set(env.keys) == ["HOME", "USER", "LOGNAME", "LANG", "PATH"], "child env: only the five fixed keys")
        check(env["PATH"]?.hasPrefix("/n/bin:/usr/bin") == true, "child env: tool directory first on PATH")

        let none = McpClientDetection(client: .codex, binaryPath: nil, configuredCommand: nil)
        check(mcpClientStatus(none, wrapperPath: w) == .notInstalled, "mcp status: not installed")
        check(mcpClientStatus(McpClientDetection(client: .codex, binaryPath: "/b", configuredCommand: nil), wrapperPath: w) == .notConnected, "mcp status: not connected")
        check(mcpClientStatus(McpClientDetection(client: .codex, binaryPath: "/b", configuredCommand: w, configuredArgs: ["bridge"]), wrapperPath: w) == .connected, "mcp status: connected")
        check(mcpClientStatus(McpClientDetection(client: .codex, binaryPath: "/b", configuredCommand: w), wrapperPath: w) == .ownServer, "mcp status: wrapper with no args is the older form")
        check(mcpClientStatus(McpClientDetection(client: .codex, binaryPath: nil, configuredCommand: w, configuredArgs: []), wrapperPath: w) == .ownServer, "mcp status: older form without the tool")
        check(mcpClientStatus(McpClientDetection(client: .codex, binaryPath: "/b", configuredCommand: "/old"), wrapperPath: w) == .differentPath("/old"), "mcp status: different path")

        // File readers, validators and the runner against a throwaway home.
        let mfm = FileManager.default
        let mcpHome = NSTemporaryDirectory() + "mcpcheck-\(UUID().uuidString)"
        let realMcpHome = (try? { try mfm.createDirectory(atPath: mcpHome, withIntermediateDirectories: true); return resolveRealPath(mcpHome) ?? mcpHome }()) ?? mcpHome
        defer { try? mfm.removeItem(atPath: mcpHome) }
        func write(_ path: String, _ text: String, mode: mode_t = 0o644) {
            try? mfm.createDirectory(atPath: (path as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
            mfm.createFile(atPath: path, contents: Data(text.utf8))
            chmod(path, mode)
        }
        write(realMcpHome + "/.claude.json", #"{"mcpServers":{"browxai":{"command":"/x"}}}"#)
        check(readMcpConfigFile(path: realMcpHome + "/.claude.json", home: realMcpHome) != nil, "reader: normal file")
        check(readMcpConfigFile(path: realMcpHome + "/missing.json", home: realMcpHome) == nil, "reader: missing file")
        check(readMcpConfigFile(path: realMcpHome + "/.claude.json", home: realMcpHome, maxBytes: 5) == nil, "reader: oversize refused")
        check(readMcpConfigFile(path: realMcpHome, home: realMcpHome) == nil, "reader: directory refused")
        symlink(realMcpHome + "/.claude.json", realMcpHome + "/inside.json")
        check(readMcpConfigFile(path: realMcpHome + "/inside.json", home: realMcpHome) != nil, "reader: symlink inside home allowed")
        let outside = NSTemporaryDirectory() + "mcpoutside2-\(UUID().uuidString).json"
        write(outside, "{}")
        defer { try? mfm.removeItem(atPath: outside) }
        symlink(outside, realMcpHome + "/escape.json")
        check(readMcpConfigFile(path: realMcpHome + "/escape.json", home: realMcpHome) == nil, "reader: symlink leaving home refused")

        write(realMcpHome + "/bin/ok", "#!/bin/sh\nexit 0\n", mode: 0o755)
        check(validateClientBinary(at: realMcpHome + "/bin/ok")?.directory == resolveRealPath(realMcpHome + "/bin"), "binary: 0755 user file accepted")
        write(realMcpHome + "/bin/groupw", "#!/bin/sh\n", mode: 0o775)
        check(validateClientBinary(at: realMcpHome + "/bin/groupw") == nil, "binary: group writable refused")
        write(realMcpHome + "/bin/worldw", "#!/bin/sh\n", mode: 0o757)
        check(validateClientBinary(at: realMcpHome + "/bin/worldw") == nil, "binary: world writable refused")
        write(realMcpHome + "/bin/noexec", "x", mode: 0o644)
        check(validateClientBinary(at: realMcpHome + "/bin/noexec") == nil, "binary: not executable refused")
        check(validateClientBinary(at: realMcpHome + "/bin/absent") == nil, "binary: missing refused")
        write(realMcpHome + "/open/tool", "#!/bin/sh\n", mode: 0o755)
        chmod(realMcpHome + "/open", 0o777)
        check(validateClientBinary(at: realMcpHome + "/open/tool") == nil, "binary: world writable parent directory refused")
        chmod(realMcpHome + "/open", 0o755)

        check(runClientTool(binaryPath: "/usr/bin/true", binaryDirectory: "/usr/bin", arguments: [], home: realMcpHome, user: NSUserName()) == McpRunResult(exitCode: 0, timedOut: false), "runner: success")
        check(runClientTool(binaryPath: "/usr/bin/false", binaryDirectory: "/usr/bin", arguments: [], home: realMcpHome, user: NSUserName()).exitCode == 1, "runner: exit code")
        check(runClientTool(binaryPath: "/bin/sleep", binaryDirectory: "/bin", arguments: ["30"], home: realMcpHome, user: NSUserName(), timeout: 1).timedOut, "runner: timeout kills the child")
        check(runClientTool(binaryPath: realMcpHome + "/bin/absent", binaryDirectory: realMcpHome + "/bin", arguments: [], home: realMcpHome, user: NSUserName()).exitCode == nil, "runner: missing tool")

        // End to end with a stand-in client tool that records its argv and environment.
        write(realMcpHome + "/.local/bin/claude", "#!/bin/sh\necho \"$@\" >> \"$HOME/argv.txt\"\nenv | sort > \"$HOME/env.txt\"\nif [ \"$FAIL_ADD\" = 1 ]; then exit 3; fi\nexit 0\n", mode: 0o755)
        let appContents = URL(fileURLWithPath: realMcpHome + "/Fake.app/Contents")
        write(realMcpHome + "/Fake.app/Contents/Resources/bin/browxai", "#!/bin/sh\n", mode: 0o755)
        let fakeWrapper = resolveRealPath(realMcpHome + "/Fake.app/Contents/Resources/bin/browxai") ?? ""
        check(resolvedPackagedWrapper(appContents: appContents) == fakeWrapper, "wrapper: resolved inside the bundle")
        // The stand-in app counts as installed, and each run confirms the plan it was just shown.
        writePlist(at: realMcpHome + "/Fake.app/Contents/Info.plist", bundleID: "com.kalebtec.browxai")
        let installed = [realMcpHome + "/Fake.app"]
        func runMcp(client: McpClient, operation: McpOperation, appContents: URL, home: String, user: String) -> String {
            switch planMcpOperation(client: client, operation: operation, appContents: appContents, home: home, installedBundles: installed) {
            case .refused(let why): return why
            case .ready(let run):
                return performMcpOperation(client: client, operation: operation, confirmed: run, appContents: appContents, home: home, user: user, installedBundles: installed)
            }
        }
        func runMcpJson(client: McpJsonClient, operation: McpOperation, appContents: URL, home: String, now: Date = Date()) -> String {
            let launcher = mcpLauncher(appContents: appContents, home: home, installedBundles: installed)
            return performMcpJsonOperation(client: client, operation: operation, confirmedWrapper: launcher.path, appContents: appContents, home: home, now: now, installedBundles: installed)
        }
        check(resolvedPackagedWrapper(appContents: URL(fileURLWithPath: realMcpHome + "/NoApp/Contents")) == nil, "wrapper: missing bundle")
        let msg = runMcp(client: .claudeCode, operation: .add, appContents: appContents, home: realMcpHome, user: NSUserName())
        check(msg == "Connected to Claude Code. Restart Claude Code to load it.", "e2e: add success line, got \(msg)")
        let argv = (try? String(contentsOfFile: realMcpHome + "/argv.txt", encoding: .utf8)) ?? ""
        check(argv == "mcp add --scope user browxai -- \(fakeWrapper) bridge\n", "e2e: exact argv, got \(argv)")
        let childEnv = (try? String(contentsOfFile: realMcpHome + "/env.txt", encoding: .utf8)) ?? ""
        check(!childEnv.contains("SECRET_TOKEN") && childEnv.contains("HOME=" + realMcpHome), "e2e: minimal child environment")
        let msg2 = runMcp(client: .codex, operation: .add, appContents: appContents, home: realMcpHome, user: NSUserName())
        check(msg2.contains("not found on this Mac"), "e2e: client without a tool says so")
        let noWrapper = runMcp(client: .claudeCode, operation: .add, appContents: URL(fileURLWithPath: realMcpHome + "/NoApp/Contents"), home: realMcpHome, user: NSUserName())
        check(noWrapper.contains("no packaged launcher"), "e2e: no launcher refuses add")
        let removeMsg = runMcp(client: .claudeCode, operation: .remove, appContents: URL(fileURLWithPath: realMcpHome + "/NoApp/Contents"), home: realMcpHome, user: NSUserName())
        check(removeMsg == "Removed from Claude Code. Restart Claude Code to load it.", "e2e: remove works without a launcher")

        // An app outside the Applications folders is never written into an entry.
        check(mcpLauncher(appContents: appContents, home: realMcpHome, installedBundles: installed) == .ready(fakeWrapper), "launcher: installed app accepted")
        check(mcpLauncher(appContents: appContents, home: realMcpHome) == .notInstalled, "launcher: app outside Applications refused")
        check(mcpLauncher(appContents: URL(fileURLWithPath: realMcpHome + "/NoApp/Contents"), home: realMcpHome) == .notPackaged, "launcher: missing bundle")
        chmod(realMcpHome + "/Fake.app", 0o777)
        check(mcpLauncher(appContents: appContents, home: realMcpHome, installedBundles: installed) == .untrustedFolder, "launcher: world-writable app refused")
        chmod(realMcpHome + "/Fake.app", 0o755)
        let argvBefore = (try? String(contentsOfFile: realMcpHome + "/argv.txt", encoding: .utf8)) ?? ""
        let outsideMsg = performMcpOperation(client: .claudeCode, operation: .add, confirmed: McpPlannedRun(tool: ClientTool(path: "/x", directory: "/"), steps: []), appContents: appContents, home: realMcpHome)
        check(outsideMsg.contains("to the Applications folder"), "e2e: app outside Applications refused, got \(outsideMsg)")
        // What runs is what the alert named, or nothing.
        let otherTool = McpPlannedRun(
            tool: ClientTool(path: "/opt/homebrew/bin/claude", directory: "/opt/homebrew/bin"),
            steps: mcpArgvSteps(client: .claudeCode, operation: .add, wrapperPath: fakeWrapper)!)
        let changedMsg = performMcpOperation(client: .claudeCode, operation: .add, confirmed: otherTool, appContents: appContents, home: realMcpHome, installedBundles: installed)
        check(changedMsg.contains("changed after you confirmed it"), "e2e: a different tool than confirmed refused, got \(changedMsg)")
        check((try? String(contentsOfFile: realMcpHome + "/argv.txt", encoding: .utf8)) == argvBefore, "e2e: a refused run starts no tool")
        write(realMcpHome + "/extra-ok/node", "x", mode: 0o755)
        write(realMcpHome + "/extra-open/node", "x", mode: 0o755)
        chmod(realMcpHome + "/extra-open", 0o777)
        check(trustedExtraToolDirectories([realMcpHome + "/extra-ok", realMcpHome + "/extra-open", realMcpHome + "/extra-missing"]) == [realMcpHome + "/extra-ok"], "child PATH: untrusted and missing directories dropped")
        check(mcpChildEnvironment(home: "/h", user: "u", binaryDirectory: "/b", extraDirectories: [])["PATH"] == "/b:/usr/bin:/bin:/usr/sbin:/sbin", "child PATH: no extra directories")
        mkfifo(realMcpHome + "/pipe.json", 0o600)
        check(readMcpConfigFile(path: realMcpHome + "/pipe.json", home: realMcpHome) == nil, "reader: named pipe refused without blocking")
        check(
            mcpResultMessage(client: .claudeCode, operation: .add, failedStep: 0, stepCount: 1, exitCode: nil, timedOut: true).contains("may still have been made"),
            "mcp result: a timeout does not claim nothing changed")
        check(
            mcpResultMessage(client: .codex, operation: .update, failedStep: 1, stepCount: 2, exitCode: nil, timedOut: true).contains("may still have been added"),
            "mcp result: a timed-out re-add does not claim it failed")
        check(!configuredCommandIsGone(mcpEntryWithoutCommand) && !configuredCommandIsGone("npx") && !configuredCommandIsGone(nil), "stale client: only an absolute path can be gone")
        check(configuredCommandIsGone(realMcpHome + "/gone/browxai") && !configuredCommandIsGone(fakeWrapper), "stale client: a missing file is gone, a present one is not")
        // An entry with no command is somebody's entry, not a missing one.
        check(jsonConfiguredEntry(fromJSON: Data(#"{"mcpServers":{"browxai":{"url":"https://x"}}}"#.utf8)) == mcpEntryWithoutCommand, "json entry: url entry reported")
        check(jsonConfiguredEntry(fromJSON: Data(#"{"mcpServers":{"other":{"url":"https://x"}}}"#.utf8)) == nil, "json entry: none")
        check(codexConfiguredEntry(fromTOML: "[mcp_servers.browxai]\nurl = \"https://x\"\n") == mcpEntryWithoutCommand, "codex entry: url entry reported")
        check(codexConfiguredEntry(fromTOML: "[mcp_servers.other]\nurl = \"https://x\"\n") == nil, "codex entry: none")

        // Review follow-ups: CRLF, header comments, single-quoted key, wrapper must be a file, nvm layout.
        check(
            codexConfiguredCommand(fromTOML: "[mcp_servers.browxai] # mine\r\ncommand = \"/crlf/browxai\"\r\n") == "/crlf/browxai",
            "codex config: CRLF lines and a header comment")
        check(
            codexConfiguredCommand(fromTOML: "[mcp_servers.'browxai']\ncommand = \"/sq\"\n") == "/sq",
            "codex config: single-quoted table key")
        mfm.createFile(atPath: realMcpHome + "/DirApp.txt", contents: nil)
        try? mfm.createDirectory(atPath: realMcpHome + "/DirApp/Contents/Resources/bin/browxai", withIntermediateDirectories: true)
        check(resolvedPackagedWrapper(appContents: URL(fileURLWithPath: realMcpHome + "/DirApp/Contents")) == nil, "wrapper: a directory is refused")

        let nvmBin = realMcpHome + "/.nvm/versions/node/v26.5.0/bin"
        write(nvmBin + "/node", "#!/bin/sh\n", mode: 0o755)
        write(realMcpHome + "/.nvm/versions/node/v26.5.0/lib/node_modules/pkg/bin/codex.js", "#!/bin/sh\necho \"$PATH\" > \"$HOME/nvm-path.txt\"\nexit 0\n", mode: 0o755)
        symlink("../lib/node_modules/pkg/bin/codex.js", nvmBin + "/codex")
        let nvmTool = findClientBinary(.codex, home: realMcpHome)
        check(nvmTool?.path.hasSuffix("/lib/node_modules/pkg/bin/codex.js") == true, "nvm: tool resolves into lib/node_modules")
        check(nvmTool?.directory == resolveRealPath(nvmBin), "nvm: PATH directory is the bin dir holding node")
        let nvmMsg = runMcp(client: .codex, operation: .remove, appContents: appContents, home: realMcpHome, user: NSUserName())
        check(nvmMsg == "Removed from Codex. Restart Codex to load it.", "nvm: run succeeds, got \(nvmMsg)")
        let nvmPath = (try? String(contentsOfFile: realMcpHome + "/nvm-path.txt", encoding: .utf8)) ?? ""
        check(nvmPath.hasPrefix((resolveRealPath(nvmBin) ?? "?") + ":/usr/bin"), "nvm: child PATH leads with the bin dir, got \(nvmPath)")

        // Integrated client cards (status-companion-model.swift)
        check(appSnippets[3].text == "[mcp_servers.browxai]\ncommand = \"/Applications/Browxai.app/Contents/Resources/bin/browxai\"\nargs = [\"bridge\"]", "codex snippet: TOML block")
        check(appSnippets[2].text == "codex mcp add browxai -- '/Applications/Browxai.app/Contents/Resources/bin/browxai' 'bridge'", "codex snippet: command")
        check(tomlStringLiteral("a\"b\\c") == "\"a\\\"b\\\\c\"", "toml literal: quote and backslash")
        check(codexConfiguredCommand(fromTOML: appSnippets[3].text) == "/Applications/Browxai.app/Contents/Resources/bin/browxai", "codex snippet round-trips through the reader")
        check(codexConfiguredArgs(fromTOML: appSnippets[3].text) == ["bridge"], "codex snippet args round-trip through the reader")
        let cardW = "/Applications/Browxai.app/Contents/Resources/bin/browxai"
        let cards0 = buildMcpClientCards(
            detections: [
                McpClientDetection(client: .claudeCode, binaryPath: "/b/claude", configuredCommand: nil),
                McpClientDetection(client: .codex, binaryPath: "/b/codex", configuredCommand: "/old/browxai"),
            ], wrapperPath: cardW, pendingAction: nil)
        check(cards0.map { $0.id } == ["cli-claude", "cli-codex"], "mcp cards: one per client in order")
        check(cards0[0].headline == "Not connected" && cards0[0].buttons == [McpClientButton(title: "Connect", action: .mcpOperation(.claudeCode, .add), enabled: true)], "mcp cards: Connect offered")
        check(cards0[1].buttons.map { $0.action } == [.mcpOperation(.codex, .update), .mcpOperation(.codex, .remove)], "mcp cards: Update and Remove for another launcher")
        let cards1 = buildMcpClientCards(
            detections: [McpClientDetection(client: .claudeCode, binaryPath: "/b/claude", configuredCommand: cardW, configuredArgs: ["bridge"])],
            wrapperPath: cardW, pendingAction: nil)
        check(cards1[0].headline == "Connected" && cards1[0].buttons.map { $0.title } == ["Remove"], "mcp cards: connected offers Remove")
        check(cards1[0].detail == "Set up in \(McpClient.claudeCode.configFileLabel).", "mcp cards: connected names the config file")
        check(cards1[1].headline == "Not found" && cards1[1].buttons.isEmpty, "mcp cards: missing client has no button")
        let cardsOld = buildMcpClientCards(
            detections: [McpClientDetection(client: .claudeCode, binaryPath: "/b/claude", configuredCommand: cardW)],
            wrapperPath: cardW, pendingAction: nil)
        check(cardsOld[0].headline == "Runs its own server" && cardsOld[0].state == .warning, "mcp cards: the older entry is recognized")
        check(cardsOld[0].buttons.map { $0.action } == [.mcpOperation(.claudeCode, .update), .mcpOperation(.claudeCode, .remove)], "mcp cards: the older entry is offered Update")
        check(cardsOld[0].detail.contains("ignores the Capabilities pane") && cardsOld[0].detail.contains("restart Claude Code"), "mcp cards: the older entry says why and what next")
        let cardsBusy = buildMcpClientCards(
            detections: [McpClientDetection(client: .claudeCode, binaryPath: "/b/claude", configuredCommand: nil)],
            wrapperPath: cardW, pendingAction: .mcpOperation(.claudeCode, .add))
        check(cardsBusy[0].buttons[0].enabled == false && cardsBusy[0].buttons[0].title == "Connecting...", "mcp cards: disabled while an operation runs")
        let cardsRemoving = buildMcpClientCards(
            detections: [
                McpClientDetection(client: .claudeCode, binaryPath: "/b/claude", configuredCommand: nil),
                McpClientDetection(client: .codex, binaryPath: "/b/codex", configuredCommand: "/other/browxai"),
            ], wrapperPath: cardW, pendingAction: .mcpOperation(.codex, .remove))
        check(cardsRemoving[0].buttons.map { $0.title } == ["Connect"], "mcp cards: another client's operation is not shown here")
        check(cardsRemoving[1].buttons.map { $0.title } == ["Update", "Removing..."], "mcp cards: only the pressed button shows progress")
        check((cardsRemoving[0].buttons + cardsRemoving[1].buttons).allSatisfy { !$0.enabled }, "mcp cards: every button waits for the operation")
        let cardsNoWrapper = buildMcpClientCards(
            detections: [McpClientDetection(client: .claudeCode, binaryPath: "/b/claude", configuredCommand: nil)],
            wrapperPath: nil, pendingAction: nil)
        check(cardsNoWrapper[0].buttons[0].enabled == false && cardsNoWrapper[0].detail.contains("no packaged launcher"), "mcp cards: no launcher disables Connect")

        // JSON-config clients: Claude Desktop and Cursor (status-mcp-json-model.swift, status-mcp-json-io.swift)
        func jsonObject(_ data: Data?) -> [String: Any]? {
            data.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
        }
        let jw = "/Applications/Browxai.app/Contents/Resources/bin/browxai"
        if case .success(let created) = transformMcpJsonConfig(existing: nil, operation: .add, wrapperPath: jw) {
            let obj = jsonObject(created)
            let entry = (obj?["mcpServers"] as? [String: Any])?["browxai"] as? [String: Any]
            check(entry?.count == 2 && entry?["command"] as? String == jw && entry?["args"] as? [String] == ["bridge"], "json edit: absent file gets a bridge entry")
            check(created.map { String(decoding: $0, as: UTF8.self).hasSuffix("}\n") } == true, "json edit: output ends with a newline")
            check(created.map { String(decoding: $0, as: UTF8.self).contains("\"/Applications/Browxai.app/") } == true, "json edit: slashes are not escaped")
        } else { check(false, "json edit: add to an absent file must succeed") }
        check(transformMcpJsonConfig(existing: nil, operation: .remove, wrapperPath: nil) == .success(nil), "json edit: remove on an absent file is a no-op")
        let richJSON = Data(#"{"globalShortcut":"Ctrl+Space","n":7,"on":true,"list":[1,"a",null],"mcpServers":{"other":{"command":"/o","args":["-x"],"env":{"K":"v"}},"browxai":{"command":"/old","args":["z"]}}}"#.utf8)
        if case .success(let updated) = transformMcpJsonConfig(existing: richJSON, operation: .update, wrapperPath: jw), let obj = jsonObject(updated) {
            check(obj["globalShortcut"] as? String == "Ctrl+Space" && obj["n"] as? Int == 7 && obj["on"] as? Bool == true && (obj["list"] as? [Any])?.count == 3, "json edit: unrelated keys are kept")
            let servers = obj["mcpServers"] as? [String: Any]
            check((servers?["other"] as? [String: Any])?["command"] as? String == "/o" && ((servers?["other"] as? [String: Any])?["env"] as? [String: String]) == ["K": "v"], "json edit: other servers are kept whole")
            let entry = servers?["browxai"] as? [String: Any]
            check(entry?.count == 2 && entry?["command"] as? String == jw && entry?["args"] as? [String] == ["bridge"], "json edit: the browxai entry is replaced by the bridge entry")
        } else { check(false, "json edit: update of a rich file must succeed") }
        let oldForm = Data(#"{"mcpServers":{"browxai":{"command":"/Applications/Browxai.app/Contents/Resources/bin/browxai"}}}"#.utf8)
        if case .success(let migrated) = transformMcpJsonConfig(existing: oldForm, operation: .update, wrapperPath: jw) {
            check(migrated != nil && migrated.map { jsonConfiguredArgs(fromJSON: $0) } == ["bridge"], "json edit: the older entry is rewritten as a bridge entry")
        } else { check(false, "json edit: update of the older entry must succeed") }
        let bridgeForm = Data(#"{"mcpServers":{"browxai":{"command":"/Applications/Browxai.app/Contents/Resources/bin/browxai","args":["bridge"]}}}"#.utf8)
        check(transformMcpJsonConfig(existing: bridgeForm, operation: .update, wrapperPath: jw) == .success(nil), "json edit: a bridge entry is left alone")
        if case .success(let removed) = transformMcpJsonConfig(existing: richJSON, operation: .remove, wrapperPath: nil), let obj = jsonObject(removed) {
            let servers = obj["mcpServers"] as? [String: Any]
            check(servers?["browxai"] == nil && servers?["other"] != nil, "json edit: remove drops only browxai")
        } else { check(false, "json edit: remove of a rich file must succeed") }
        check(transformMcpJsonConfig(existing: Data(#"{"mcpServers":{"other":{"command":"/o"}}}"#.utf8), operation: .remove, wrapperPath: nil) == .success(nil), "json edit: remove with no browxai entry is a no-op")
        check(transformMcpJsonConfig(existing: Data("not json".utf8), operation: .add, wrapperPath: jw) == .failure(.invalidJSON), "json edit: invalid JSON refused")
        check(transformMcpJsonConfig(existing: Data(), operation: .add, wrapperPath: jw) == .failure(.invalidJSON), "json edit: empty file refused")
        check(transformMcpJsonConfig(existing: Data("[1]".utf8), operation: .add, wrapperPath: jw) == .failure(.rootNotObject), "json edit: array root refused")
        check(transformMcpJsonConfig(existing: Data(#"{"mcpServers":[]}"#.utf8), operation: .add, wrapperPath: jw) == .failure(.serversNotObject), "json edit: mcpServers array refused")
        check(transformMcpJsonConfig(existing: Data("{}".utf8), operation: .add, wrapperPath: nil) == .failure(.missingLauncher), "json edit: add without a launcher refused")
        check(transformMcpJsonConfig(existing: Data("{}".utf8), operation: .add, wrapperPath: "") == .failure(.missingLauncher), "json edit: add with an empty launcher refused")

        let urlEntry = Data(#"{"mcpServers":{"browxai":{"url":"https://x"}}}"#.utf8)
        check(transformMcpJsonConfig(existing: urlEntry, operation: .add, wrapperPath: jw) == .failure(.entryExists), "json edit: add never replaces another entry")
        check(transformMcpJsonConfig(existing: bridgeForm, operation: .add, wrapperPath: jw) == .success(nil), "json edit: add of the same entry is a no-op")
        check(parseMcpJsonDetection(urlEntry) == .present(configuredCommand: mcpEntryWithoutCommand), "json detect: url entry is an entry")
        check(mcpJsonConfirmationText(client: .cursor, operation: .add, wrapperPath: jw).body.contains("Cursor will run:\n\n" + jw + " bridge"), "json confirm: names the launcher")

        check(mcpJsonBackupName(fileName: "a.json", date: Date(timeIntervalSince1970: 0)) == "a.json.browxai-bak-19700101-000000", "backup name: UTC stamp")
        check(mcpJsonBackupName(fileName: "a.json", date: Date(timeIntervalSince1970: 0), attempt: 2) == "a.json.browxai-bak-19700101-000000-2", "backup name: attempt suffix")
        check(isMcpJsonBackupName("a.json.browxai-bak-19700101-000000", fileName: "a.json") && isMcpJsonBackupName("a.json.browxai-bak-19700101-000000-3", fileName: "a.json"), "backup match: own names")
        for bad in ["a.json", "a.json.bak", "a.json.browxai-bak-", "a.json.browxai-bak-foo", "a.json.browxai-bak-19700101-00000", "a.json.browxai-bak-19700101-000000-x", "b.json.browxai-bak-19700101-000000", "a.json.browxai-bak-19700101-000000-1-2"] {
            check(!isMcpJsonBackupName(bad, fileName: "a.json"), "backup match: refuses \(bad)")
        }
        let nameList = (1...5).map { "a.json.browxai-bak-2026120\($0)-000000" } + ["a.json", "a.json.bak", "other.json.browxai-bak-20260101-000000"]
        check(mcpJsonBackupsToPrune(names: nameList, fileName: "a.json") == ["a.json.browxai-bak-20261201-000000", "a.json.browxai-bak-20261202-000000"], "backup prune: oldest beyond three, ours only")
        check(mcpJsonBackupsToPrune(names: Array(nameList.prefix(3)), fileName: "a.json").isEmpty, "backup prune: three or fewer keeps all")

        let jDet = { (installed: Bool, file: McpJsonFileState) in McpJsonDetection(client: .cursor, installed: installed, file: file) }
        check(mcpJsonStatus(jDet(false, .absent), wrapperPath: jw) == .notInstalled, "json status: not installed")
        check(mcpJsonStatus(jDet(true, .absent), wrapperPath: jw) == .notConnected, "json status: installed without a file")
        check(mcpJsonStatus(jDet(true, .present(configuredCommand: nil)), wrapperPath: jw) == .notConnected, "json status: file without an entry")
        check(mcpJsonStatus(jDet(true, .present(configuredCommand: jw, configuredArgs: ["bridge"])), wrapperPath: jw) == .connected, "json status: connected")
        check(mcpJsonStatus(jDet(true, .present(configuredCommand: jw)), wrapperPath: jw) == .ownServer, "json status: the older entry")
        check(mcpJsonStatus(jDet(true, .present(configuredCommand: jw, configuredArgs: ["-x"])), wrapperPath: jw) == .differentPath(jw + " -x"), "json status: other arguments")
        check(parseMcpJsonDetection(bridgeForm) == .present(configuredCommand: jw, configuredArgs: ["bridge"]), "json detect: reads the args")
        let jUpd = mcpJsonConfirmationText(client: .cursor, operation: .update, wrapperPath: nil)
        check(jUpd.body.contains("The new entry runs browxai bridge") && jUpd.body.contains("Restart Cursor after the update"), "json confirm: update names the bridge")
        check(mcpJsonStatus(jDet(true, .present(configuredCommand: "/old")), wrapperPath: jw) == .differentPath("/old"), "json status: different launcher")
        check(mcpJsonStatus(jDet(true, .unreadable("x")), wrapperPath: jw) == .unreadable("x"), "json status: unreadable")
        check(parseMcpJsonDetection(Data("nope".utf8)) == .unreadable("The file is not valid JSON."), "json detect: malformed")
        check(parseMcpJsonDetection(Data(#"{"mcpServers":{"browxai":{"command":"/x"}}}"#.utf8)) == .present(configuredCommand: "/x"), "json detect: reads the command")
        check(parseMcpJsonDetection(Data(#"{"mcpServers":3}"#.utf8)) == .unreadable("mcpServers is not an object."), "json detect: bad mcpServers")
        let jConfirm = mcpJsonConfirmationText(client: .claudeDesktop, operation: .add, wrapperPath: nil)
        check(jConfirm.title == "Connect Browxai to Claude Desktop?" && jConfirm.body.contains("~/Library/Application Support/Claude/claude_desktop_config.json") && jConfirm.body.contains("backup"), "json confirm: names the file and the backup")

        // File work against a throwaway home.
        let jhome = (resolveRealPath(realMcpHome) ?? realMcpHome) + "/jhome"
        try? mfm.createDirectory(atPath: jhome, withIntermediateDirectories: true)
        let cfgDir = jhome + "/Library/Application Support/Claude"
        let cfg = cfgDir + "/claude_desktop_config.json"
        let noDirMsg = runMcpJson(client: .claudeDesktop, operation: .add, appContents: appContents, home: jhome)
        check(noDirMsg.contains("Open Claude Desktop once") && !mfm.fileExists(atPath: cfgDir), "json io: missing folder refused and not created, got \(noDirMsg)")
        try? mfm.createDirectory(atPath: cfgDir, withIntermediateDirectories: true)
        check(detectMcpJsonClient(.claudeDesktop, home: jhome).file == .absent, "json io: absent file detected")
        let createMsg = runMcpJson(client: .claudeDesktop, operation: .add, appContents: appContents, home: jhome)
        check(createMsg == "Connected to Claude Desktop. Quit and reopen Claude Desktop to load it.", "json io: create, got \(createMsg)")
        var cst = stat()
        check(stat(cfg, &cst) == 0 && (cst.st_mode & 0o777) == 0o600, "json io: new file is 0600")
        check(detectMcpJsonClient(.claudeDesktop, home: jhome).file == .present(configuredCommand: fakeWrapper, configuredArgs: ["bridge"]), "json io: detects the written bridge entry")
        check(mcpJsonStatus(detectMcpJsonClient(.claudeDesktop, home: jhome), wrapperPath: fakeWrapper) == .connected, "json io: the written entry counts as connected")
        check(((try? mfm.contentsOfDirectory(atPath: cfgDir)) ?? []).sorted() == ["claude_desktop_config.json"], "json io: no backup or temp file for a new file")

        let original = #"{"globalShortcut":"Ctrl+Space","mcpServers":{"other":{"command":"/o"},"browxai":{"command":"/old"}}}"#
        write(cfg, original, mode: 0o644)
        let updMsg = runMcpJson(client: .claudeDesktop, operation: .update, appContents: appContents, home: jhome, now: Date(timeIntervalSince1970: 1_000_000))
        check(updMsg.hasPrefix("Updated Claude Desktop.") && updMsg.contains("backup"), "json io: update with backup, got \(updMsg)")
        let after = ((try? Data(contentsOf: URL(fileURLWithPath: cfg))).flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] })
        check(after?["globalShortcut"] as? String == "Ctrl+Space" && ((after?["mcpServers"] as? [String: Any])?["other"] as? [String: String]) == ["command": "/o"], "json io: unrelated data kept")
        check(stat(cfg, &cst) == 0 && (cst.st_mode & 0o777) == 0o644, "json io: original mode preserved")
        let bakName = mcpJsonBackupName(fileName: "claude_desktop_config.json", date: Date(timeIntervalSince1970: 1_000_000))
        check((try? String(contentsOfFile: cfgDir + "/" + bakName, encoding: .utf8)) == original, "json io: backup holds the exact original bytes")
        check(stat(cfgDir + "/" + bakName, &cst) == 0 && (cst.st_mode & 0o777) == 0o600, "json io: backup is 0600")
        check(((try? mfm.contentsOfDirectory(atPath: cfgDir)) ?? []).allSatisfy { !$0.contains("browxai-tmp") }, "json io: no temp file left behind")
        for i in 1...5 { _ = runMcpJson(client: .claudeDesktop, operation: .remove, appContents: appContents, home: jhome, now: Date(timeIntervalSince1970: 1_000_000 + Double(i) * 10)); _ = runMcpJson(client: .claudeDesktop, operation: .add, appContents: appContents, home: jhome, now: Date(timeIntervalSince1970: 1_000_005 + Double(i) * 10)) }
        let baks = ((try? mfm.contentsOfDirectory(atPath: cfgDir)) ?? []).filter { isMcpJsonBackupName($0, fileName: "claude_desktop_config.json") }
        check(baks.count == 3, "json io: only the newest three backups stay, got \(baks.count)")
        let sameMsg = runMcpJson(client: .claudeDesktop, operation: .update, appContents: appContents, home: jhome, now: Date(timeIntervalSince1970: 2_000_000))
        check(sameMsg == "Claude Desktop already points at this app.", "json io: unchanged config is a no-op, got \(sameMsg)")
        let rmMsg = runMcpJson(client: .claudeDesktop, operation: .remove, appContents: appContents, home: jhome, now: Date(timeIntervalSince1970: 2_000_010))
        check(rmMsg.hasPrefix("Removed from Claude Desktop."), "json io: remove, got \(rmMsg)")
        check(detectMcpJsonClient(.claudeDesktop, home: jhome).file == .present(configuredCommand: nil), "json io: entry gone after remove")

        write(cfg, "{ not json", mode: 0o644)
        let badMsg = runMcpJson(client: .claudeDesktop, operation: .add, appContents: appContents, home: jhome, now: Date(timeIntervalSince1970: 3_000_000))
        check(badMsg.contains("not valid JSON") && (try? String(contentsOfFile: cfg, encoding: .utf8)) == "{ not json", "json io: malformed config untouched, got \(badMsg)")
        check(!((try? mfm.contentsOfDirectory(atPath: cfgDir)) ?? []).contains { $0.contains("3000000") || $0.contains("browxai-tmp") }, "json io: malformed config leaves no backup or temp file")
        check(detectMcpJsonClient(.claudeDesktop, home: jhome).file == .unreadable("The file is not valid JSON."), "json io: malformed config detected")

        try? mfm.removeItem(atPath: cfg)
        let linkTarget = jhome + "/real-config.json"
        write(linkTarget, "{}", mode: 0o644)
        symlink(linkTarget, cfg)
        let linkMsg = runMcpJson(client: .claudeDesktop, operation: .add, appContents: appContents, home: jhome)
        var lst = stat()
        check(linkMsg.contains("link") && lstat(cfg, &lst) == 0 && (lst.st_mode & S_IFMT) == S_IFLNK && (try? String(contentsOfFile: linkTarget, encoding: .utf8)) == "{}", "json io: symlinked config refused and untouched, got \(linkMsg)")
        try? mfm.removeItem(atPath: cfg)
        chmod(cfgDir, 0o777)
        let openMsg = runMcpJson(client: .claudeDesktop, operation: .add, appContents: appContents, home: jhome)
        check(openMsg.contains("Open Claude Desktop once") && !mfm.fileExists(atPath: cfg), "json io: world-writable folder refused, got \(openMsg)")
        chmod(cfgDir, 0o755)

        // Review follow-up: special mode bits are not carried over.
        write(cfg, original, mode: 0o644)
        chmod(cfg, 0o2644)
        _ = runMcpJson(client: .claudeDesktop, operation: .update, appContents: appContents, home: jhome, now: Date(timeIntervalSince1970: 4_000_000))
        check(stat(cfg, &cst) == 0 && (cst.st_mode & 0o7777) == 0o644, "json io: setgid bit is not carried onto the new file")
        try? mfm.removeItem(atPath: cfg)

        let cursorDir = jhome + "/.cursor"
        try? mfm.createDirectory(atPath: cursorDir, withIntermediateDirectories: true)
        let cursorMsg = runMcpJson(client: .cursor, operation: .add, appContents: appContents, home: jhome)
        check(cursorMsg == "Connected to Cursor. Restart Cursor to load it." && detectMcpJsonClient(.cursor, home: jhome).file == .present(configuredCommand: fakeWrapper, configuredArgs: ["bridge"]), "json io: Cursor path, got \(cursorMsg)")
        try? mfm.removeItem(atPath: cursorDir + "/mcp.json")
        let movedMsg = performMcpJsonOperation(client: .cursor, operation: .add, confirmedWrapper: "/Applications/Browxai.app/Contents/Resources/bin/browxai", appContents: appContents, home: jhome, installedBundles: installed)
        check(movedMsg.contains("changed after you confirmed it") && !mfm.fileExists(atPath: cursorDir + "/mcp.json"), "json io: a different launcher than confirmed refused, got \(movedMsg)")
        let noWrapperMsg = runMcpJson(client: .cursor, operation: .add, appContents: URL(fileURLWithPath: realMcpHome + "/NoApp/Contents"), home: jhome)
        check(noWrapperMsg.contains("no packaged launcher"), "json io: add without a launcher refused")

        // JSON client cards (status-companion-model.swift)
        let jcards = buildMcpJsonClientCards(
            detections: [
                McpJsonDetection(client: .claudeDesktop, installed: true, file: .present(configuredCommand: nil)),
                McpJsonDetection(client: .cursor, installed: true, file: .present(configuredCommand: "/old/browxai")),
            ], wrapperPath: cardW, pendingAction: nil)
        check(jcards.map { $0.id } == ["json-claude-desktop", "json-cursor"], "json cards: ids in order")
        check(jcards[0].buttons == [McpClientButton(title: "Connect", action: .mcpJsonOperation(.claudeDesktop, .add), enabled: true)] && jcards[0].detail.contains("backup"), "json cards: Connect with a backup note")
        check(jcards[1].buttons.map { $0.action } == [.mcpJsonOperation(.cursor, .update), .mcpJsonOperation(.cursor, .remove)], "json cards: Update and Remove for another launcher")
        let jcardsOld = buildMcpJsonClientCards(
            detections: [McpJsonDetection(client: .claudeDesktop, installed: true, file: .present(configuredCommand: cardW))],
            wrapperPath: cardW, pendingAction: nil)
        check(jcardsOld[0].headline == "Runs its own server" && jcardsOld[0].buttons.map { $0.action } == [.mcpJsonOperation(.claudeDesktop, .update), .mcpJsonOperation(.claudeDesktop, .remove)], "json cards: the older entry is offered Update")
        check(jcardsOld[0].detail.contains("backup"), "json cards: the update names the backup")
        check(mcpClientsFooter.contains("switches in Capabilities") && mcpClientsFooter.contains("ends their open sessions") && !mcpClientsFooter.contains("\u{2014}"), "mcp footer: names the switches and the restart, no em dash")
        let jcardsOther = buildMcpJsonClientCards(
            detections: [
                McpJsonDetection(client: .claudeDesktop, installed: true, file: .unreadable("The file is not valid JSON.")),
                McpJsonDetection(client: .cursor, installed: false, file: .absent),
            ], wrapperPath: cardW, pendingAction: nil)
        check(jcardsOther[0].headline == "Config can't be changed" && jcardsOther[0].buttons.isEmpty && jcardsOther[0].detail.contains("not valid JSON"), "json cards: unreadable config offers nothing to click")
        check(jcardsOther[1].headline == "Not found" && jcardsOther[1].buttons.isEmpty, "json cards: missing client")
        let jcardsBusy = buildMcpJsonClientCards(detections: [McpJsonDetection(client: .cursor, installed: true, file: .absent)], wrapperPath: cardW, pendingAction: .mcpJsonOperation(.cursor, .add))
        check(jcardsBusy[1].buttons[0].title == "Connecting..." && jcardsBusy[1].buttons[0].enabled == false, "json cards: disabled while an operation runs")
        check(buildMcpJsonClientCards(detections: [McpJsonDetection(client: .cursor, installed: true, file: .absent)], wrapperPath: nil, pendingAction: nil)[1].buttons[0].enabled == false, "json cards: no launcher disables Connect")

        // Accessibility action outcome (macos/desktop-helper/ax-action-model.swift)
        check(axErrorActionUnsupportedRaw == AXError.actionUnsupported.rawValue, "ax: action-unsupported raw value matches AXError")
        check(axErrorAttributeUnsupportedRaw == AXError.attributeUnsupported.rawValue, "ax: attribute-unsupported raw value matches AXError")
        check(axErrorSuccessRaw == AXError.success.rawValue, "ax: success raw value matches AXError")
        check(axActionSupport(actionNames: ["AXPress", "AXShowMenu"], action: "AXPress") == .supported, "ax: listed action is supported")
        check(axActionSupport(actionNames: ["AXShowMenu"], action: "AXPress") == .missing, "ax: unlisted action is missing")
        check(axActionSupport(actionNames: [], action: "AXPress") == .missing, "ax: empty action list is missing")
        check(axActionSupport(actionNames: nil, action: "AXPress") == .unknown, "ax: unreadable action list is unknown")
        check(axSettableSupport(readError: 0, settable: true) == .supported, "ax: settable value is supported")
        check(axSettableSupport(readError: 0, settable: false) == .missing, "ax: read-only value is missing")
        check(axSettableSupport(readError: AXError.attributeUnsupported.rawValue, settable: false) == .missing, "ax: no value attribute is missing")
        check(axSettableSupport(readError: AXError.cannotComplete.rawValue, settable: false) == .unknown, "ax: busy app settable read is unknown")
        check(axActionRefusalCode(support: .missing, callError: nil) == "desktop-action-unsupported", "ax: missing route, no call, unsupported")
        check(axActionRefusalCode(support: .supported, callError: AXError.cannotComplete.rawValue) == "desktop-action-failed", "ax: busy app is failed")
        check(axActionRefusalCode(support: .unknown, callError: AXError.cannotComplete.rawValue) == "desktop-action-failed", "ax: busy app with unknown list is failed")
        check(axActionRefusalCode(support: .supported, callError: AXError.failure.rawValue) == "desktop-action-failed", "ax: generic failure is failed")
        check(axActionRefusalCode(support: .supported, callError: AXError.invalidUIElement.rawValue) == "desktop-action-failed", "ax: element gone is failed")
        check(axActionRefusalCode(support: .supported, callError: AXError.illegalArgument.rawValue) == "desktop-action-failed", "ax: illegal argument is failed")
        check(axActionRefusalCode(support: .unknown, callError: AXError.actionUnsupported.rawValue) == "desktop-action-unsupported", "ax: action-unsupported call result is unsupported")
        check(axActionRefusalCode(support: .unknown, callError: AXError.attributeUnsupported.rawValue) == "desktop-action-unsupported", "ax: attribute-unsupported call result is unsupported")
        check(axActionRefusalCode(support: .supported, callError: nil) == "desktop-action-failed", "ax: no call result defaults to failed")

        // Desktop helper lifecycle (macos/desktop-helper/lifecycle.swift)
        check(desktopHelperManagedFlag == "--managed", "lifecycle: managed flag spelling")
        check(desktopHelperIdlePolicy(managed: true, idleTimeout: nil) == .stayUp, "lifecycle: managed helper stays up")
        check(desktopHelperIdlePolicy(managed: true, idleTimeout: 30) == .stayUp, "lifecycle: managed ignores --idle-timeout")
        check(desktopHelperIdlePolicy(managed: false, idleTimeout: nil) == .exitAfter(300), "lifecycle: standalone keeps 300 s")
        check(desktopHelperIdlePolicy(managed: false, idleTimeout: 42) == .exitAfter(42), "lifecycle: standalone takes --idle-timeout")
        check(!desktopHelperShouldExitIdle(.stayUp, idleSeconds: 1e9), "lifecycle: stayUp never exits on idle")
        check(!desktopHelperShouldExitIdle(.exitAfter(300), idleSeconds: 299.9), "lifecycle: below the limit stays")
        check(desktopHelperShouldExitIdle(.exitAfter(300), idleSeconds: 300), "lifecycle: at the limit exits")
        check(
            desktopHelperStopMarkerPath(socketPath: "/Users/a/Library/Application Support/Browxai/run/desktop-helper.sock")
                == "/Users/a/Library/Application Support/Browxai/run/desktop-helper.stopped",
            "lifecycle: marker sits next to the socket")
        check(desktopHelperStartDecision(managed: true, stopMarkerPresent: true) == .stayStopped, "lifecycle: managed + marker stays stopped")
        check(desktopHelperStartDecision(managed: true, stopMarkerPresent: false) == .serve, "lifecycle: managed without marker serves")
        check(desktopHelperStartDecision(managed: false, stopMarkerPresent: true) == .serve, "lifecycle: standalone ignores marker")

        let lifeRoot = FileManager.default.temporaryDirectory
            .appendingPathComponent("status-model-check-lifecycle-\(getpid())", isDirectory: true)
        try? FileManager.default.removeItem(at: lifeRoot)
        let runDir = lifeRoot.appendingPathComponent("run", isDirectory: true).path
        let marker = desktopHelperStopMarkerPath(socketPath: runDir + "/desktop-helper.sock")
        check(!desktopHelperStopMarkerPresent(at: marker), "lifecycle: no marker before Stop")
        check(writeDesktopHelperStopMarker(at: marker) == nil, "lifecycle: Stop writes the marker")
        check(desktopHelperStopMarkerPresent(at: marker), "lifecycle: marker present after Stop")
        var markerStat = stat()
        check(lstat(marker, &markerStat) == 0 && (markerStat.st_mode & 0o777) == 0o600, "lifecycle: marker mode 0600")
        var runStat = stat()
        check(lstat(runDir, &runStat) == 0 && (runStat.st_mode & 0o777) == 0o700, "lifecycle: Stop creates run dir 0700")
        check(writeDesktopHelperStopMarker(at: marker) == nil, "lifecycle: a second Stop is fine")
        check(clearDesktopHelperStopMarker(at: marker) == nil, "lifecycle: Start clears the marker")
        check(!desktopHelperStopMarkerPresent(at: marker), "lifecycle: marker gone after Start")
        check(clearDesktopHelperStopMarker(at: marker) == nil, "lifecycle: Start with no marker is fine")
        try? FileManager.default.createDirectory(atPath: marker, withIntermediateDirectories: true, attributes: nil)
        check(clearDesktopHelperStopMarker(at: marker) != nil, "lifecycle: Start refuses to delete a directory at the marker path")
        check(desktopHelperStopMarkerPresent(at: marker), "lifecycle: an odd entry at the marker path still counts as stopped")
        let realDir = lifeRoot.appendingPathComponent("real", isDirectory: true).path
        let linkDir = lifeRoot.appendingPathComponent("link").path
        try? FileManager.default.createDirectory(atPath: realDir, withIntermediateDirectories: true, attributes: nil)
        try? FileManager.default.createSymbolicLink(atPath: linkDir, withDestinationPath: realDir)
        check(
            writeDesktopHelperStopMarker(at: linkDir + "/" + desktopHelperStopMarkerName) != nil,
            "lifecycle: Stop refuses a symlinked run dir")

        // Fail closed: only ENOENT means not stopped.
        let plainFile = lifeRoot.appendingPathComponent("plain").path
        FileManager.default.createFile(atPath: plainFile, contents: Data("x".utf8))
        check(desktopHelperStopMarkerPresent(at: plainFile + "/" + desktopHelperStopMarkerName), "lifecycle: ENOTDIR counts as stopped")
        let loopLink = lifeRoot.appendingPathComponent("loop").path
        try? FileManager.default.createSymbolicLink(atPath: loopLink, withDestinationPath: loopLink)
        check(desktopHelperStopMarkerPresent(at: loopLink + "/" + desktopHelperStopMarkerName), "lifecycle: ELOOP counts as stopped")
        let lockedDir = lifeRoot.appendingPathComponent("locked", isDirectory: true).path
        try? FileManager.default.createDirectory(atPath: lockedDir, withIntermediateDirectories: true, attributes: nil)
        chmod(lockedDir, 0o000)
        if getuid() != 0 {
            check(desktopHelperStopMarkerPresent(at: lockedDir + "/" + desktopHelperStopMarkerName), "lifecycle: EACCES counts as stopped")
        }
        chmod(lockedDir, 0o700)
        check(!desktopHelperStopMarkerPresent(at: lockedDir + "/" + desktopHelperStopMarkerName), "lifecycle: ENOENT alone means not stopped")
        check(clearDesktopHelperStopMarker(at: lifeRoot.path + "/absent-dir/" + desktopHelperStopMarkerName) == nil, "lifecycle: Start with no run dir is fine")

        // FIFO, symlink, loose directory, truncation.
        let fifoDir = lifeRoot.appendingPathComponent("fifo", isDirectory: true).path
        try? FileManager.default.createDirectory(atPath: fifoDir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let fifoMarker = fifoDir + "/" + desktopHelperStopMarkerName
        check(mkfifo(fifoMarker, 0o600) == 0, "lifecycle: test FIFO created")
        check(writeDesktopHelperStopMarker(at: fifoMarker) != nil, "lifecycle: Stop refuses a FIFO at the marker path without hanging")
        check(clearDesktopHelperStopMarker(at: fifoMarker) != nil, "lifecycle: Start refuses to delete a FIFO")
        let linkMarkerDir = lifeRoot.appendingPathComponent("linkmarker", isDirectory: true).path
        try? FileManager.default.createDirectory(atPath: linkMarkerDir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let victim = lifeRoot.appendingPathComponent("victim").path
        FileManager.default.createFile(atPath: victim, contents: Data("keep".utf8))
        let linkMarker = linkMarkerDir + "/" + desktopHelperStopMarkerName
        try? FileManager.default.createSymbolicLink(atPath: linkMarker, withDestinationPath: victim)
        check(writeDesktopHelperStopMarker(at: linkMarker) != nil, "lifecycle: Stop refuses a symlink at the marker path")
        check((try? String(contentsOfFile: victim, encoding: .utf8)) == "keep", "lifecycle: the symlink target is untouched")
        check(clearDesktopHelperStopMarker(at: linkMarker) != nil, "lifecycle: Start refuses to delete a symlink")
        let looseDir = lifeRoot.appendingPathComponent("loose", isDirectory: true).path
        try? FileManager.default.createDirectory(atPath: looseDir, withIntermediateDirectories: true, attributes: nil)
        chmod(looseDir, 0o770)
        check(writeDesktopHelperStopMarker(at: looseDir + "/" + desktopHelperStopMarkerName) != nil, "lifecycle: Stop refuses a group-writable run dir")
        let truncDir = lifeRoot.appendingPathComponent("trunc", isDirectory: true).path
        try? FileManager.default.createDirectory(atPath: truncDir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let truncMarker = truncDir + "/" + desktopHelperStopMarkerName
        FileManager.default.createFile(
            atPath: truncMarker, contents: Data(String(repeating: "z", count: 200).utf8), attributes: [.posixPermissions: 0o644])
        check(writeDesktopHelperStopMarker(at: truncMarker) == nil, "lifecycle: Stop over an existing marker succeeds")
        check(
            (try? String(contentsOfFile: truncMarker, encoding: .utf8)) == "stopped by the operator\n",
            "lifecycle: Stop truncates the old marker")
        var truncStat = stat()
        check(lstat(truncMarker, &truncStat) == 0 && (truncStat.st_mode & 0o777) == 0o600, "lifecycle: Stop resets the marker to 0600")
        try? FileManager.default.removeItem(at: lifeRoot)

        let agentPlistPath = axTreeRepoRoot.appendingPathComponent("macos/desktop-helper/agent.plist.in").path
        if let plist = try? String(contentsOfFile: agentPlistPath, encoding: .utf8) {
            check(plist.contains("<string>\(desktopHelperManagedFlag)</string>"), "agent plist: passes --managed")
            check(
                plist.contains("<key>SuccessfulExit</key>\n    <false/>"),
                "agent plist: KeepAlive restarts only on a non-clean exit")
            check(plist.contains("<key>ThrottleInterval</key>\n  <integer>10</integer>"), "agent plist: 10 s throttle")
        } else {
            check(false, "agent plist: could not read \(agentPlistPath)")
        }

        // Dock presence and single instance (status-model.swift)
        check(desiredDockPresence(visibleWindowCount: 0) == .menuBarOnly, "dock: no window means menu bar only")
        check(desiredDockPresence(visibleWindowCount: 1) == .dockAndMenuBar, "dock: one window takes a Dock icon")
        check(desiredDockPresence(visibleWindowCount: 2) == .dockAndMenuBar, "dock: two windows keep the Dock icon")
        check(isOtherStatusBarInstance(peerPid: 10, myPid: 20, peerTerminated: false, peerPolicy: .accessory), "instance: accessory copy matches")
        check(isOtherStatusBarInstance(peerPid: 10, myPid: 20, peerTerminated: false, peerPolicy: .regular), "instance: regular copy (window open) matches")
        check(!isOtherStatusBarInstance(peerPid: 10, myPid: 20, peerTerminated: false, peerPolicy: .prohibited), "instance: daemon and CLI processes do not match")
        check(!isOtherStatusBarInstance(peerPid: 20, myPid: 20, peerTerminated: false, peerPolicy: .accessory), "instance: never matches itself")
        check(!isOtherStatusBarInstance(peerPid: 10, myPid: 20, peerTerminated: true, peerPolicy: .regular), "instance: a terminated copy does not match")

        // Antigravity (status-mcp-json-model.swift, status-mcp-json-io.swift, status-companion-model.swift)
        check(McpJsonClient.antigravity.title == "Antigravity" && McpJsonClient.antigravity.configRelativePath == ".gemini/config/mcp_config.json", "antigravity: title and config path")
        check(McpJsonClient.antigravity.configFileLabel == "~/.gemini/config/mcp_config.json", "antigravity: config label")
        check(McpJsonClient.antigravity.restartHint == "Restart Antigravity to load it.", "antigravity: restart hint")
        check(McpJsonClient.antigravity.omitWhenNotDetected && !McpJsonClient.claudeDesktop.omitWhenNotDetected && !McpJsonClient.cursor.omitWhenNotDetected, "antigravity: only it is omitted when not detected")
        check(Set(McpJsonClient.antigravity.detectionMarkers) == [".gemini/antigravity-cli", ".gemini/antigravity", ".local/bin/agy"], "antigravity: detection markers")
        let disabledJSON = Data(#"{"mcpServers":{"other":{"command":"/o"},"browxai":{"command":"node","args":["x"],"env":{"K":"v"},"disabled":true}}}"#.utf8)
        check(parseMcpJsonDetection(disabledJSON) == .disabled(configuredCommand: "node"), "antigravity: disabled entry parses as disabled")
        let enabledJSON = Data(#"{"mcpServers":{"browxai":{"command":"node","args":["x"],"env":{"K":"v"},"disabled":false}}}"#.utf8)
        check(parseMcpJsonDetection(enabledJSON) == .present(configuredCommand: "node", configuredArgs: ["x"]), "antigravity: disabled false parses as present")
        check(mcpJsonStatus(McpJsonDetection(client: .antigravity, installed: true, file: .disabled(configuredCommand: "node")), wrapperPath: jw) == .disabled, "antigravity: disabled status")
        let agyCards = buildMcpJsonClientCards(
            detections: [McpJsonDetection(client: .antigravity, installed: true, file: .present(configuredCommand: "node"))],
            wrapperPath: cardW, pendingAction: nil)
        check(agyCards.map { $0.id } == ["json-claude-desktop", "json-cursor", "json-antigravity"], "antigravity: card shown when detected, after the other two, got \(agyCards.map { $0.id })")
        let agyOnly = agyCards.filter { $0.id == "json-antigravity" }.first
        check(agyOnly?.headline == "Connected to a different launcher" && agyOnly?.buttons.map { $0.action } == [.mcpJsonOperation(.antigravity, .update), .mcpJsonOperation(.antigravity, .remove)], "antigravity: a node entry shows as a different launcher with Update and Remove")
        let agyDisabledCard = buildMcpJsonClientCards(
            detections: [McpJsonDetection(client: .antigravity, installed: true, file: .disabled(configuredCommand: "node"))],
            wrapperPath: cardW, pendingAction: nil).first { $0.id == "json-antigravity" }
        check(agyDisabledCard?.headline == "Switched off" && agyDisabledCard?.buttons.map { $0.title } == ["Enable", "Remove"], "antigravity: disabled entry offers Enable and Remove")
        let agyNotDetected = buildMcpJsonClientCards(
            detections: [McpJsonDetection(client: .antigravity, installed: false, file: .absent)],
            wrapperPath: cardW, pendingAction: nil)
        check(!agyNotDetected.contains { $0.id == "json-antigravity" }, "antigravity: no card at all when not detected")
        check(agyNotDetected.contains { $0.id == "json-claude-desktop" && $0.headline == "Not found" }, "claude desktop still shows Not found")
        let agyConfirm = mcpJsonConfirmationText(client: .antigravity, operation: .update, wrapperPath: nil)
        check(agyConfirm.body.contains("~/.gemini/config/mcp_config.json") && agyConfirm.body.contains("backup"), "antigravity: confirmation names the file and the backup")
        check(agyConfirm.body.contains("custom args or env") && agyConfirm.body.contains("backup keeps the previous copy"), "antigravity: update confirmation warns that args and env are replaced")
        check(!mcpJsonConfirmationText(client: .antigravity, operation: .add, wrapperPath: nil).body.contains("custom args"), "antigravity: add confirmation has no args warning")

        // Antigravity detection and edits against a throwaway home.
        let ahome = (resolveRealPath(realMcpHome) ?? realMcpHome) + "/ahome"
        try? mfm.createDirectory(atPath: ahome, withIntermediateDirectories: true)
        check(!detectMcpJsonClient(.antigravity, home: ahome, applicationDirectories: []).installed, "antigravity detect: empty home is not installed")
        try? mfm.createDirectory(atPath: ahome + "/.gemini/antigravity-cli", withIntermediateDirectories: true)
        check(detectMcpJsonClient(.antigravity, home: ahome, applicationDirectories: []).installed, "antigravity detect: the cli folder marks it installed")
        try? mfm.removeItem(atPath: ahome + "/.gemini/antigravity-cli")
        write(ahome + "/.local/bin/agy", "#!/bin/sh\n", mode: 0o755)
        check(detectMcpJsonClient(.antigravity, home: ahome, applicationDirectories: []).installed, "antigravity detect: the agy tool marks it installed")
        try? mfm.removeItem(atPath: ahome + "/.local/bin/agy")
        check(!detectMcpJsonClient(.antigravity, home: ahome, applicationDirectories: []).installed, "antigravity detect: markers gone means not installed again")
        let agyConfig = ahome + "/.gemini/config/mcp_config.json"
        write(agyConfig, #"{"mcpServers":{"other":{"command":"/o"},"browxai":{"command":"node","args":["x"],"env":{"K":"v"},"disabled":true}}}"#, mode: 0o600)
        check(detectMcpJsonClient(.antigravity, home: ahome, applicationDirectories: []).installed, "antigravity detect: an existing config marks it installed")
        check(detectMcpJsonClient(.antigravity, home: ahome, applicationDirectories: []).file == .disabled(configuredCommand: "node"), "antigravity detect: reads the disabled entry")
        let agyMsg = runMcpJson(client: .antigravity, operation: .update, appContents: appContents, home: ahome, now: Date(timeIntervalSince1970: 5_000_000))
        check(agyMsg == "Updated Antigravity. Restart Antigravity to load it. A backup is next to the file.", "antigravity edit: update, got \(agyMsg)")
        let agyAfter = (try? Data(contentsOf: URL(fileURLWithPath: agyConfig))).flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
        let agyServers = agyAfter?["mcpServers"] as? [String: Any]
        let agyEntry = agyServers?["browxai"] as? [String: Any]
        check(agyEntry?.count == 2 && agyEntry?["command"] as? String == fakeWrapper && agyEntry?["args"] as? [String] == ["bridge"] && (agyServers?["other"] as? [String: String]) == ["command": "/o"], "antigravity edit: entry replaced with the bridge entry, other server kept")
        check(detectMcpJsonClient(.antigravity, home: ahome, applicationDirectories: []).file == .present(configuredCommand: fakeWrapper, configuredArgs: ["bridge"]), "antigravity edit: no longer disabled")
        let agyRm = runMcpJson(client: .antigravity, operation: .remove, appContents: appContents, home: ahome, now: Date(timeIntervalSince1970: 5_000_010))
        check(agyRm.hasPrefix("Removed from Antigravity."), "antigravity edit: remove, got \(agyRm)")

        // Capability and desktop app settings (status-capability-check.swift)
        checkCapabilitySettings()
        // The window list read and serving several clients (status-desktop-helper-check.swift)
        checkDesktopHelperReads()
        checkDesktopHelperServe()
        // The web accessibility tree journal and password fields (status-ax-tree-check.swift)
        checkAxTree()
        // Human-first idle time, element paths and toggle state (status-desktop-input-check.swift)
        checkDesktopInputModels()
        // A helper left from an older build at app start (status-helper-freshness-check.swift)
        checkHelperFreshness()
        // Start registers the login agent when nothing has (status-start-agent-check.swift)
        checkStartAgent()
        // The launcher handoff of the settings file (status-daemon-env-check.swift)
        checkDaemonEnvHandoff()
        // Desktop permissions v2, HMAC seal, migration and handoff goldens (status-desktop-seal-check.swift)
        checkDesktopSealAndHandoff()
        // Owner authentication before a human-gate capability turns on (status-owner-auth-check.swift)
        checkOwnerAuthentication()
        // Shared RFC 0023 S4 settings-gate goldens (test/fixtures/app-settings/settings-gate.json)
        checkSettingsGateGoldens()
        // A capability switch changes the effective set (status-capability-toggle-check.swift)
        checkCapabilityToggle()
        // The update check models (status-update-check.swift)
        checkUpdateModels()
        // The update check with a fake transport, the state file and the scheduler (status-update-fetch-check.swift)
        checkUpdateFetch()
        // The Updates section, the Overview hint, the popover line and the toggle write (status-update-section-check.swift)
        checkUpdateSection()
        // The release notes in the Updates section and View on GitHub (status-update-notes-check.swift)
        checkUpdateReleaseNotes()
        checkUpdateMarkdown()
        // The Browxai menu, the status item row and the checks in flight (status-app-menu-check.swift)
        checkAppMenu()
        // The operator channel's wire rules and golden files (status-operator-protocol-check.swift)
        checkOperatorProtocol()
        // The operator channel's state machine (status-operator-server-check.swift)
        checkOperatorServerMachine()
        // The operator channel on a real socket with a fake daemon (status-operator-io-check.swift)
        checkOperatorIO()
        // What `run` hands the daemon from the app's token and socket (status-operator-handoff-check.swift)
        checkOperatorHandoff()
        // The app hosting the channel: lock, rotation, restarts (status-operator-host-check.swift)
        checkOperatorHost()
        // Installed app display name, code-signer facts, and sealed Always-Allow writer (status-desktop-app-facts-check.swift)
        checkDesktopAppFacts()
        // Desktop app usage file and saved-allow open notices (status-desktop-usage-check.swift)
        checkDesktopUsageAndNotices()
        // Settings > Desktop Apps two-list pane, picker, owner-auth gating, and live sync (status-desktop-lists-pane-check.swift)
        checkDesktopListsPane()
        // The approval alert and its flow, end to end (status-approval-check.swift)
        checkApprovals()
        // Every prompt kind and scope, against prompts.json and end to end (status-prompt-check.swift)
        checkPrompts()
        // The generated doctor findings table against its JSON source and goldens (status-doctor-findings-check.swift)
        checkDoctorFindings()
        // The generated settings registry table against its JSON source and goldens (status-settings-registry-check.swift)
        checkSettingsRegistry()
        // Version 2 registry-driven parser, validators, onInvalid rules and handoff goldens (status-settings-v2-check.swift)
        checkSettingsV2AndHandoff()
        // Effective settings record (daemon-effective.json), safe W1-W4 IO, and read-only Advanced pane (status-effective-advanced-check.swift)
        checkEffectiveRecordAndAdvancedPane()
        // The generated macOS .strings catalogs (status-strings-check.swift)
        checkAppStrings()
        // The setup record: goldens, the JSON reader, the writer and the chain rule (status-setup-record-check.swift)
        checkSetupRecordSide()
        // The first-run state from facts and the record (status-first-run-check.swift)
        checkFirstRun()
        // The Health pane model, shared fact goldens, Overview summary and Copy report (status-health-check.swift)
        checkHealthModel()
        // The app wizard model, shared findingsFrom + merge goldens, drafts, navigation and S4 gate (status-wizard-check.swift)
        checkWizardModel()
        // The "Command line tool" rule (S5 goldens), safe writer, command-link.json, login-shell PATH, and short snippets (status-command-link-check.swift)
        checkCommandLink()
        // Approvals and Sites panes, gated writes, single-use OwnerAuthProof, TOCTOU, tamper protection, readonly, en/es (status-approvals-sites-check.swift)
        checkApprovalsAndSitesPanes()
        checkDiagnosticsAndToolsPanes()

        if failures > 0 {
            FileHandle.standardError.write(Data(("status-model-check: \(failures) of \(checks) failed\n").utf8))
            exit(1)
        }
        print("status-model-check: all \(checks) assertions passed")
    }

    /// Run every case from the shared TS+Swift gate golden file
    /// (`test/fixtures/app-settings/settings-gate.json`), resolved relative to
    /// `#filePath` so `status-model-check` executes all shared RFC 0023 S4
    /// gate goldens from any working directory.
    static func checkSettingsGateGoldens() {
        let repoRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let path = repoRoot.appendingPathComponent("test/fixtures/app-settings/settings-gate.json").path
        guard let data = FileManager.default.contents(atPath: path),
            let doc = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        else {
            check(false, "s4 gate golden: cannot read \(path)")
            return
        }
        check(doc["version"] as? Int == 1, "s4 gate golden: version is 1")
        let cases = doc["cases"] as? [[String: Any]] ?? []
        check(cases.count >= 100, "s4 gate golden: at least 100 cases populated, got \(cases.count)")

        let bannedWords = [
            "secure", "security", "verify", "required", "must", "please", "!",
            "\u{2013}", "\u{2014}", "apple", "touch id", "password", "browxai",
        ]

        for c in cases {
            let name = c["name"] as? String ?? "?"
            let beforeText = c["before"] as? String
            let afterText = c["after"] as? String ?? ""
            let expectedGateRaw = c["expectedGate"] as? String ?? ""
            let expectedIds = c["expectedWideningIds"] as? [String] ?? []
            let expectedInvalid = c["expectedInvalid"] as? Bool ?? false
            let expectedReason = c["expectedReason"] as? String

            let decision = evaluateSettingsBytesGate(
                beforeData: beforeText.map { Data($0.utf8) },
                afterData: Data(afterText.utf8))

            check(
                decision.gate.rawValue == expectedGateRaw,
                "s4 gate golden: \(name) gate got \(decision.gate.rawValue), expected \(expectedGateRaw)")
            check(
                decision.wideningChanges.map(\.id) == expectedIds,
                "s4 gate golden: \(name) widening ids got \(decision.wideningChanges.map(\.id)), expected \(expectedIds)")
            check(
                (decision.invalidCode != nil) == expectedInvalid,
                "s4 gate golden: \(name) invalid got \(decision.invalidCode ?? "nil"), expected \(expectedInvalid)")

            if decision.needsOwnerAuthentication {
                let reason = settingsOwnerAuthenticationReason(decision)
                check(
                    reason == expectedReason,
                    "s4 gate golden: \(name) reason got '\(reason)', expected '\(expectedReason ?? "nil")'")
                check(
                    reason.first?.isLowercase == true && !reason.hasSuffix(".") && reason.count <= 80,
                    "s4 gate golden: \(name) reason fits macOS sentence: '\(reason)'")
                let lower = reason.lowercased()
                for word in bannedWords {
                    check(!lower.contains(word), "s4 gate golden: \(name) reason has no \"\(word)\"")
                }
            } else {
                check(expectedReason == nil, "s4 gate golden: \(name) non-owner gate expects nil reason")
            }
        }
    }
}
