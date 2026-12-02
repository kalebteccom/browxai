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

        // 2. launchctl print parser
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

        // 3. Desktop helper hello parser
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

        // Numeric 0/1 must NOT bridge as Bool via NSNumber.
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
        let omittedStopped = Data(
            """
            {"jsonrpc":"2.0","id":1,"result":{"protocol":1,"helperVersion":"0.1.0","platform":"macos","osVersion":"26.5.0","permissions":{"accessibility":true,"screenRecording":true}}}
            """.utf8
        )
        check(
            parseHelperHelloResponse(omittedStopped)
                == .reachable(
                    HelperHelloSummary(
                        helperVersion: "0.1.0",
                        accessibility: true,
                        screenRecording: true,
                        stopped: false
                    )
                ),
            "omitted stopped field should default to false"
        )

        // 3b. Per-peer method allowlist in peer-auth.swift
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
            let expectedLauncher = (method == "hello" || method == "close")
            check(
                peerMayCall(role: .launcherStatus, method: method) == expectedLauncher,
                ".launcherStatus role access mismatch for \(method)"
            )
        }
        check(
            !peerMayCall(role: .launcherStatus, method: "unknownMethod"),
            ".launcherStatus must refuse unknown methods"
        )

        // 4. Row model (all three helper states: running+ready, running+permissions missing, not running)
        let readySnapshot = StatusSnapshot(
            daemon: .running(pid: 1234),
            loginItemSummary: "Enabled",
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
        check(readyRows.count == 9, "expected 9 menu rows, got \(readyRows.count)")
        check(readyRows[0].title == "Daemon: Running (PID 1234)", "row 0 daemon title")
        check(readyRows[1].title == "Login Item: Enabled", "row 1 login item title")
        check(readyRows[2].title == "Desktop Helper: Running (v0.1.0)", "row 2 helper ready title")
        check(readyRows[3].title == "Accessibility: Granted", "row 3 accessibility title")
        check(readyRows[4].title == "Screen Recording: Granted", "row 4 screen recording title")
        check(readyRows[5].title == "Version: 0.24.0 (Node 26.13.1)", "row 5 version title")
        check(readyRows[6].title == "Signature: Team FPXHC732KA", "row 6 signature title")
        check(
            readyRows[7].title
                == "Copy Socket Path (~/Library/Application Support/Browxai/run/browxai.sock)"
                && readyRows[7].enabled
                && readyRows[7].action == .copySocket,
            "row 7 copy socket row"
        )
        check(
            readyRows[8].title == "Quit Browxai" && readyRows[8].enabled
                && readyRows[8].action == .quit,
            "row 8 quit row"
        )

        let missingPermSnapshot = StatusSnapshot(
            daemon: .running(pid: 1234),
            loginItemSummary: "Enabled",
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
            daemonSocketPath: "/Users/alice/Library/Application Support/Browxai/run/browxai.sock"
        )
        let missingPermRows = buildStatusMenuRows(missingPermSnapshot, homeDirectory: "/Users/alice")
        check(
            missingPermRows[2].title == "Desktop Helper: Running (permissions missing)",
            "missing-permission helper title"
        )
        check(missingPermRows[3].title == "Accessibility: Granted", "missing-perm row 3")
        check(missingPermRows[4].title == "Screen Recording: Not granted", "missing-perm row 4")

        let unsignedSnapshot = StatusSnapshot(
            daemon: .stopped,
            loginItemSummary: "Not Registered",
            helper: .notRunning,
            appVersion: "0.24.0",
            nodeVersion: nil,
            teamID: nil,
            daemonSocketPath: "/tmp/browxai.sock"
        )
        let unsignedRows = buildStatusMenuRows(unsignedSnapshot, homeDirectory: "/Users/alice")
        check(unsignedRows[0].title == "Daemon: Stopped", "unsigned row 0")
        check(
            unsignedRows[2].title == "Desktop Helper: Not running (socket not active)",
            "unsigned row 2 not running"
        )
        check(
            unsignedRows[3].title == "Accessibility: Unknown (helper not running)",
            "unsigned row 3 must not read launcher permissions"
        )
        check(
            unsignedRows[4].title == "Screen Recording: Unknown (helper not running)",
            "unsigned row 4 must not read launcher permissions"
        )
        check(unsignedRows[5].title == "Version: 0.24.0", "unsigned row 5 without node version")
        check(unsignedRows[6].title == "Signature: unsigned", "unsigned row 6")

        if failures > 0 {
            FileHandle.standardError.write(Data(("status-model-check: \(failures) failure(s)\n").utf8))
            exit(1)
        }
        print("status-model-check: all assertions passed")
    }
}
