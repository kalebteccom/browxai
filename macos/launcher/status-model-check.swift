// Local standalone self-check for macos/launcher/status-model.swift and
// macos/desktop-helper/peer-auth.swift (`peerMayCall`).
// Not compiled into Browxai.app and not run in CI.
//
// Run on macOS:
//   swiftc -O -target arm64-apple-macos12.0 -parse-as-library \
//     macos/launcher/status-model.swift macos/desktop-helper/peer-auth.swift \
//     macos/launcher/status-model-check.swift \
//     -o /tmp/status-model-check && /tmp/status-model-check && rm -f /tmp/status-model-check

import Foundation

@main
enum StatusModelCheck {
    static var failures = 0

    static func check(_ condition: Bool, _ message: String) {
        if !condition {
            FileHandle.standardError.write(Data(("FAIL: " + message + "\n").utf8))
            failures += 1
        }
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

        // 2. Pure launchctl argv builders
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

        // 3. Pure nested helper bundle validation
        let appURL = URL(fileURLWithPath: "/Applications/Browxai.app", isDirectory: true)
        let expectedHelperPath =
            "/Applications/Browxai.app/Contents/Library/LoginItems/Browxai Desktop Helper.app"
        let validHelper = validateNestedDesktopHelperBundle(
            appBundleURL: appURL,
            fileExists: { path in (path == expectedHelperPath, true) },
            readBundleID: { plist in
                plist == expectedHelperPath + "/Contents/Info.plist"
                    ? "com.kalebtec.browxai.desktop-helper" : nil
            }
        )
        check(
            validHelper == .valid(URL(fileURLWithPath: expectedHelperPath, isDirectory: true)),
            "valid nested helper bundle should pass"
        )
        check(
            validateNestedDesktopHelperBundle(
                appBundleURL: appURL,
                fileExists: { _ in (false, false) },
                readBundleID: { _ in "com.kalebtec.browxai.desktop-helper" }
            ) == .invalid("desktop helper bundle missing inside app"),
            "missing helper bundle must fail"
        )
        check(
            validateNestedDesktopHelperBundle(
                appBundleURL: appURL,
                fileExists: { _ in (true, false) },
                readBundleID: { _ in "com.kalebtec.browxai.desktop-helper" }
            ) == .invalid("desktop helper bundle missing inside app"),
            "non-directory helper path must fail"
        )
        check(
            validateNestedDesktopHelperBundle(
                appBundleURL: appURL,
                fileExists: { _ in (true, true) },
                readBundleID: { _ in "com.evil.other" }
            ) == .invalid("desktop helper bundle id mismatch (com.evil.other)"),
            "wrong CFBundleIdentifier must fail"
        )
        check(
            validateNestedDesktopHelperBundle(
                appBundleURL: appURL,
                fileExists: { _ in (true, true) },
                readBundleID: { _ in nil }
            ) == .invalid("desktop helper Info.plist missing CFBundleIdentifier"),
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
        check(readyRows.contains { $0.action == .loginItemUnregister && $0.enabled }, "enabled login item shows Disable")
        check(!readyRows.contains { $0.action == .startHelper }, "running helper hides Start Helper")
        check(!readyRows.contains { $0.action == .requestPermissions }, "all-granted helper hides Request Permissions")
        check(readyRows.contains { $0.action == .openAccessibilitySettings }, "shows Open Accessibility Settings")
        check(readyRows.contains { $0.action == .openScreenRecordingSettings }, "shows Open Screen Recording Settings")

        // Pending action disables action rows and updates title
        let busyRows = buildStatusMenuRows(
            readySnapshot,
            pendingAction: .daemonRestart,
            feedback: ActionFeedback(message: "Daemon restarted"),
            homeDirectory: "/Users/alice"
        )
        check(
            busyRows.contains { $0.title == "Restarting Daemon..." && !$0.enabled },
            "pending restart disables row with progress title"
        )
        check(
            busyRows.contains { $0.title == "Stop Daemon" && !$0.enabled },
            "other blocking actions disabled while busy"
        )
        check(
            busyRows.contains { $0.title == "Status: Daemon restarted" && !$0.enabled },
            "inline feedback row displays last action result"
        )

        // Helper running + permissions missing shows Request Permissions, hides Start Helper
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
            "requiresApproval shows Open Login Items Settings"
        )
        check(
            missingPermRows.contains { $0.action == .requestPermissions && $0.enabled },
            "missing permissions shows Request Accessibility / Screen Recording"
        )
        check(!missingPermRows.contains { $0.action == .startHelper }, "running helper hides Start Helper")

        // Helper not running + macOS 12 shows Start Helper & launchctl hint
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
        check(coldRows.contains { $0.action == .startHelper && $0.enabled }, "not-running helper shows Start Helper")
        check(!coldRows.contains { $0.action == .requestPermissions }, "not-running helper hides Request Permissions")
        check(
            coldRows.contains { $0.title.contains("launchctl") && !$0.enabled },
            "macOS 12 login item shows launchctl hint"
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

        if failures > 0 {
            FileHandle.standardError.write(Data(("status-model-check: \(failures) failure(s)\n").utf8))
            exit(1)
        }
        print("status-model-check: all assertions passed")
    }
}
