# macOS Menu Bar Status Item (S1) Manual Checklist

Manual verification guide for the `Browxai.app` AppKit menu bar status item
(S1: read-only status rows). All runtime UI behavior below is **unverified on a
live desktop session** until run by hand on macOS.

## What S1 adds

When `Contents/MacOS/browxai-launcher` starts with no arguments (or only
LaunchServices `-psn_*` arguments) and non-TTY `stdin`, it launches an AppKit
accessory app (`NSApplication.ActivationPolicy.accessory`, no Dock icon, no
SwiftUI/WebKit) with an `NSStatusItem` (SF Symbol `network` template image,
falling back to text `Browxai`). Every CLI subcommand (`run`, `cli`, `helper`,
`login-item`, `version`, `--help`) and any TTY invocation with no arguments
keeps its exact previous behavior and exit codes.

Refreshes run off the main thread on `menuWillOpen` and every 3 seconds while
the menu stays open (no timer runs while the menu is closed).

`macos/desktop-helper/peer-auth.swift` admits `com.kalebtec.browxai` alongside
`com.kalebtec.browxai.node` under the same Apple Team ID and same UID, scoping
the launcher to the `.launcherStatus` role (`hello` and `close` only; every
other method refuses with `desktop-helper-peer-method-forbidden` in S1).

## Manual test states (Mac, signed or unsigned build)

1. **Launch and icon**
   - Run `open /path/to/Browxai.app` (or double-click in Finder).
   - Expected: a `network` template icon appears in the macOS menu bar, no Dock
     icon appears, and `Browxai` does not appear in Cmd+Tab.
   - Expected when run from Terminal: `Browxai.app/Contents/MacOS/browxai-launcher --version`
     prints `browxai <version> (macOS app, launcher 1)` and exits `0`; running
     with no args in a Terminal prints usage to stderr and exits `2`.
2. **Daemon row**
   - Before starting the login agent: shows `Daemon: Stopped`.
   - After `browxai-launcher login-item register` and `start`: shows
     `Daemon: Running (PID <pid>)`.
3. **Login Item row**
   - On macOS 13+: reflects `SMAppService.agent` status (`Enabled`,
     `Requires Approval (System Settings)`, `Not Registered`, or
     `Not Found (needs signed app)`).
   - On macOS 12: shows `Login Item: macOS 13+ required (use launchctl)`.
4. **Desktop Helper and permission rows (three states)**
   - **Cold start (helper not running):** `com.kalebtec.browxai.desktop-helper`
     ships with `RunAtLoad = false`, so on a fresh install the socket is absent.
     Expected:
     - `Desktop Helper: Not running (socket not active)`
     - `Accessibility: Unknown (helper not running)`
     - `Screen Recording: Unknown (helper not running)`
   - **Helper running, permissions missing:** start the nested helper via
     `open -g -a "/path/to/Browxai.app/Contents/Library/LoginItems/Browxai Desktop Helper.app" --args serve`
     before granting Accessibility and Screen Recording. Expected:
     - `Desktop Helper: Running (permissions missing)`
     - `Accessibility: Not granted` (or `Granted`)
     - `Screen Recording: Not granted` (or `Granted`)
     - Note: these two rows reflect the helper's `hello` response, never the
       launcher's own TCC state.
   - **Helper running, both permissions granted:** after granting both in
     System Settings -> Privacy & Security and reopening the menu:
     - `Desktop Helper: Running (v0.1.0)`
     - `Accessibility: Granted`
     - `Screen Recording: Granted`
   - **Unsigned build note:** an unsigned helper rejects unsigned peers unless
     started with `BROWX_DESKTOP_HELPER_ALLOW_UNSIGNED_PEER=1`, in which case
     the row shows `Desktop Helper: Unreachable (peer rejected or closed)`.
5. **Version, Signature, Socket Copy, and Quit**
   - `Version: <appVersion> (Node <nodeVersion>)` matches the bundle.
   - `Signature: Team <TEAM_ID>` on a signed build, or `Signature: unsigned` on
     an unsigned/ad-hoc build.
   - Clicking `Copy Socket Path (...)` places the full expanded daemon socket
     path on the clipboard (`pbpaste` confirms).
   - Clicking `Quit Browxai` exits the status bar process cleanly without
     stopping the launchd daemon.
6. **No idle polling**
   - Leave the menu closed for 15 seconds and check Activity Monitor or
     `sample`: zero probe executions should occur while the menu is closed.

## Planned S2 design note: "Start Helper" action

Not implemented in S1. In S2, add a clickable `Start Helper` action when the
helper is not running:

- Launch ONLY the nested helper bundle resolved strictly from the running app's
  `Layout` (`Contents/Library/LoginItems/Browxai Desktop Helper.app`), never
  from environment variables or CLI arguments.
- Use `NSWorkspace.shared.openApplication(at:configuration:)` with
  `configuration.arguments = ["serve"]` and `configuration.activates = false`
  (equivalent to `open -g -a ".../Browxai Desktop Helper.app" --args serve`).
- Poll `~/Library/Application Support/Browxai/run/desktop-helper.sock` with a
  bounded deadline (e.g. 5 seconds) using the same `hello` probe before offering
  or invoking `requestPermissions`.

## Unverified in S1

- Live GUI launch via Finder / `open Browxai.app` (not launched on this Mac so
  the active desktop session is untouched).
- Live `hello` handshake between a Developer ID signed `browxai-launcher`
  (`com.kalebtec.browxai`) and signed `browxai-desktop-helper`
  (`com.kalebtec.browxai.desktop-helper`) under the same Team ID.
- macOS 12 runtime fallback behavior (verified only via `-target arm64-apple-macos12.0`
  and `-target x86_64-apple-macos12.0` compilation with `#available(macOS 13.0, *)`).
- Visual appearance of the `network` SF Symbol template icon in Light/Dark menu
  bar modes.
