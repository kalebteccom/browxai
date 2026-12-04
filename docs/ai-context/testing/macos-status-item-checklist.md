# macOS Menu Bar App (status item, popover, companion window, welcome) Manual Checklist

Manual verification guide for the `Browxai.app` AppKit menu bar app: the status
item and its right-click menu (steps 1 to 6), the left-click popover (step 7), the
companion window and single-instance behavior (step 8), the MCP Clients and
Settings panes (step 9), the first-run welcome (step 10), the desktop helper
staying up, coming back and staying stopped (step 11) and the Capabilities
pane (step 12). All live GUI and
action behavior below is **unverified on a live desktop session** until run by
hand on macOS. CI cannot run macOS code. The pure presentation models are covered
by a local self-check (the command is in `macos/launcher/status-model-check.swift`),
and the views were only rendered offscreen in Light appearance, so Dark appearance
needs a person to look.

## What the app adds

When `Contents/MacOS/browxai-launcher` starts with no arguments (or only
LaunchServices `-psn_*` arguments) and non-TTY `stdin`, it launches an AppKit
accessory app (`NSApplication.ActivationPolicy.accessory`, no Dock icon, no
SwiftUI/WebKit, no deprecated `NSUserNotification`) with an `NSStatusItem` (the
Browxai mark as an 18 pt template image drawn from the brand geometry). Every CLI
subcommand (`run`, `cli`, `helper`, `login-item`, `version`, `--help`) and any
TTY invocation with no arguments keeps its exact previous behavior and exit
codes.

Refreshes and actions run off the main thread on a serial queue with hard
deadlines. Status refreshes once at launch, when a surface opens (right-click
menu, popover, companion window or welcome) and every 3 seconds while any of them
stays open. The timer stops itself once all are closed.

### Helper peer-auth boundary (`macos/desktop-helper/peer-auth.swift`)

- `.full` (`com.kalebtec.browxai.node` signed by the same Apple Team ID and
  same UID, or unsigned dev override): every helper method (`hello`,
  `requestPermissions`, `apps`, `windows`, `tree`, `find`, `frontmost`,
  `hitTest`, `humanIdleMs`, `captureWindow`, `pointer`, `keys`, `text`,
  `scroll`, `launch`, `quit`, `focusWindow`, `close`).
- `.launcherStatus` (`com.kalebtec.browxai` signed by the same Apple Team ID
  and same UID): strictly `hello`, `close`, and `requestPermissions` only;
  every other method refuses with `desktop-helper-peer-method-forbidden`.

## Manual test states and S2 actions (Mac, signed or unsigned build)

1. **Launch, icon, and CLI parity**
   - Run `open /path/to/Browxai.app` (or double-click in Finder).
   - Expected: the Browxai mark (two arcs and a slanted square) appears in the menu
     bar as a template icon, tinted dark on a light bar and light on a dark bar,
     with no clipping or blur on a Retina display, no Dock icon
     appears, and `Browxai` does not appear in Cmd+Tab.
   - Expected from Terminal: `Browxai.app/Contents/MacOS/browxai-launcher --version`
     prints `browxai <version> (macOS app, launcher 1)` and exits `0`; running
     with no args in a Terminal prints usage to stderr and exits `2`.
2. **Daemon actions (`Start`, `Stop`, `Restart`)**
   - When stopped (`Daemon: Stopped`): `Start Daemon` is shown (not `Stop` or
     `Restart`). Clicking it runs `/bin/launchctl kickstart gui/<uid>/<label>`,
     disables blocking rows with `Starting Daemon...`, and updates the status
     row to `Daemon: Running (PID <pid>)` plus `Status: Daemon started`.
   - When running (`Daemon: Running (PID <pid>)`): `Stop Daemon` and
     `Restart Daemon` are shown.
   - Clicking `Stop Daemon` runs `/bin/launchctl kill SIGTERM gui/<uid>/<label>`
     (not `bootout`): the daemon exits cleanly (`0`), `KeepAlive.SuccessfulExit`
     does not restart it, the Login Item remains `Enabled` (not unregistered),
     and the menu shows `Daemon: Stopped` + `Status: Daemon stopped`.
   - Clicking `Restart Daemon` stops via `kill SIGTERM`, waits up to 5 s for
     stopped, then runs `kickstart`, updating to a new PID and
     `Status: Daemon restarted`.
3. **Login Item toggle and Settings**
   - On macOS 13+:
     - `Not Registered` shows `Enable Login Item` (`SMAppService.agent.register()`).
     - `Enabled` shows `Disable Login Item` (`SMAppService.agent.unregister()`).
     - `Requires Approval (System Settings)` shows `Open Login Items Settings`
       (`SMAppService.openSystemSettingsLoginItems()`) and `Disable Login Item`.
   - On macOS 12: hides the toggle and displays a read-only hint to run
     `browxai-launcher login-item register` in Terminal for the `launchctl` script.
4. **Desktop Helper (`Start Helper`, `Stop Helper` + three states)**
   - **Cold start (helper not running):** nothing registers the
     `com.kalebtec.browxai.desktop-helper` launchd agent yet, so the helper
     runs only when started. Expected:
     - `Desktop Helper: Not running (socket not active)`
     - `Start Helper` row is visible and enabled (only shown in this state).
     - Clicking `Start Helper` validates `Contents/Library/LoginItems/Browxai Desktop Helper.app`
       inside `Bundle.main` (exists, directory, `CFBundleIdentifier == com.kalebtec.browxai.desktop-helper`),
       removes the operator Stop marker `desktop-helper.stopped` next to the
       socket, launches it via `NSWorkspace.openApplication` with
       `arguments = ["serve", "--managed"]` and `activates = false` (equivalent to
       `open -g -a ... --args serve --managed`), and polls `desktop-helper.sock` up to 5 s.
   - **Running (any permission state):** `Stop Helper` is shown, and the popover's
     Desktop helper row has a Stop button. Clicking it writes the Stop marker
     and polls until the socket stops answering (`Status: Helper stopped`).
   - **Running, permissions missing:** `Start Helper` disappears; menu shows
     `Desktop Helper: Running (permissions missing)`, `Accessibility: ...`,
     `Screen Recording: ...`, and `Request Accessibility / Screen Recording`.
   - **Running, both permissions granted:** menu shows
     `Desktop Helper: Running (v0.1.0)`, `Accessibility: Granted`,
     `Screen Recording: Granted`, and hides both `Start Helper` and
     `Request Accessibility / Screen Recording`.
5. **Permissions actions and System Settings links**
   - Clicking `Request Accessibility / Screen Recording` sends JSON-RPC
     `requestPermissions` over the verified Unix socket to the helper (triggering
     macOS TCC prompts for `Browxai Desktop Helper.app`, harmless to click
     repeatedly) and reports the outcome in the `Status:` row.
   - `Open Accessibility Settings` opens
     `x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility`.
   - `Open Screen Recording Settings` opens
     `x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture`.
6. **Version, Signature, Socket Copy, Quit, and no idle polling**
   - `Version: <appVersion> (Node <nodeVersion>)`, `Signature: Team <TEAM_ID>`
     (or `Signature: unsigned`).
   - Clicking `Copy Socket Path (...)` copies the full expanded daemon socket
     path to the clipboard and shows `Status: Copied daemon socket path`.
   - Clicking `Quit Browxai` exits the status bar process cleanly without
     stopping the launchd daemon.
   - Leaving the menu closed for 15 s performs zero background probe polling.

7. **Popover (left-click) and right-click menu**
   - Left-click the menu bar mark. Expected: a popover opens under the icon with a
     header (mark, headline, background service switch), rows for Background
     service, Desktop helper, Accessibility, Screen Recording and Start at login,
     and a footer with the version and Quit. Click the icon again or click
     elsewhere to close it.
   - Right-click (or Control-click) the mark. Expected: the full menu from steps
     1 to 6 opens. Left-click still opens the popover afterwards.
   - Flip the switch off then on. Expected: the daemon stops then starts, the
     switch settles to the real state, and a one-line result shows under the rows.
   - With Screen Recording or Accessibility not granted. Expected: an orange dot
     on the menu bar icon, the headline reads "Browxai needs attention", and the
     missing row has an Allow button. The mark itself stays a template icon.
   - Look at the popover in Light and Dark appearance. Expected: readable text in
     both, no clipped rows, no truncated headline.

8. **Companion window and single instance**
   - In the popover click Open Browxai. Expected: a window titled Browxai opens in
     front with a sidebar (Overview, Permissions). Overview shows the headline,
     the service switch, the five component rows, Version and Socket (no signature row)
     (Copy puts the full socket path on the clipboard) and Restart service while
     the daemon runs. Permissions shows an Accessibility card and a Screen
     Recording card with Allow (only when missing) and Open Settings.
   - Close the window, then double-click Browxai.app in Finder while it runs.
     Expected: the window comes back to the front and there is still exactly one
     menu bar icon. Run `open -n /path/to/Browxai.app`. Expected: the first
     instance shows its window and the new process exits, so no second icon.
   - With the window open, change a permission in System Settings. Expected: the
     card state follows within a few seconds without reopening the window.
   - Check the window chrome. Expected: the traffic lights sit over a full-height
     translucent sidebar (a floating glass sidebar on macOS 26), the selected pane
     name shows in the title bar over the content, up and down arrow keys move
     the sidebar selection, the window resizes, remembers its size after a
     relaunch, and a tall pane scrolls instead of clipping.
   - Check the Overview layout. Expected: components and details in rounded
     grouped cards with thin separators, Start at login as a switch that turns
     the login item on and off, and after an action (for example Start helper)
     a one line result in a strip at the bottom edge that disappears on the next
     refresh without an action.
   - Dock behavior. With no window open there is no Dock icon and Browxai is not in
     Cmd+Tab. Click Open Browxai. Expected: the Browxai icon appears in the Dock, the
     app shows in Cmd+Tab, and the menu bar shows Browxai, Edit and Window menus with
     Hide (Cmd+H), Quit (Cmd+Q), Copy, Paste, Select All, Minimize (Cmd+M) and Close
     (Cmd+W). Close the window with the red button, then again with Cmd+W. Expected:
     only the window closes, the status item stays, the daemon keeps running, and the
     Dock icon disappears. Open the app from Finder while the window is open.
     Expected: the window comes to the front and there is still one status item.
   - Check Light and Dark appearance for readable text and no clipped rows.

9. **MCP Clients and Settings panes**
   - Open the companion window, choose MCP Clients. Expected: a Connect group
     with a Claude Code row and a Codex row showing Connected, Not connected or
     Not found from your real config files (`~/.claude.json`,
     `~/.codex/config.toml`), and a collapsed Manual setup section (open when no
     client is installed).
   - Click Connect on Claude Code. Expected: a confirmation naming the exact
     `claude mcp add --scope user browxai -- <app>/Contents/Resources/bin/browxai`
     command and `~/.claude.json`, with Cancel as the default button. Cancel
     changes nothing. Confirm. Expected: "Connected to Claude Code. Restart
     Claude Code to load it.", the row turns Connected, and `claude mcp list`
     shows browxai. Repeat for Codex (`codex mcp list`). Remove each. Expected:
     the entry disappears and no other server in either config changed. Codex is
     under an nvm directory on some Macs, so check that case too.
   - Claude Desktop and Cursor rows. With Claude Desktop installed, click Connect.
     Expected: a confirmation naming
     `~/Library/Application Support/Claude/claude_desktop_config.json` and the
     backup, then "Connected to Claude Desktop. Quit and reopen Claude Desktop
     to load it." Check the file: the other servers and settings are still
     there, the `browxai` entry holds the full path to the app's launcher, a
     `claude_desktop_config.json.browxai-bak-<date>` file with mode 600 sits
     next to it, and Claude Desktop lists the server after a restart. Remove it
     and check the entry is gone. Repeat for Cursor (`~/.cursor/mcp.json`).
     Put garbage in the file and click Connect: Expected: the row says the
     config can't be changed and the file is untouched.
   - Antigravity row. With Antigravity (the app, the `agy` tool or its settings
     folder) on the Mac, the pane shows an Antigravity row; on a Mac without it
     there is no Antigravity row at all. With an existing `browxai` entry that runs
     `node` with args, the row says it connects to a different launcher: Update
     shows a confirmation naming `~/.gemini/config/mcp_config.json`, writes a
     `mcp_config.json.browxai-bak-<date>` file next to it, keeps every other
     server, and replaces the entry with the launcher only. An entry with
     `"disabled": true` shows as switched off with Enable and Remove.
   - Move the app to a path with a space and Connect again. Expected: the row
     says Connected to a different launcher until you click Update.
   - Expand Manual setup. Expected: six snippets (launcher JSON, Claude Code
     command, Codex command, Codex config file, npx JSON, Codex npx) and a Copy
     button on each.
     Paste the first into a text editor. Expected: valid JSON whose `command` is
     the full path to `Browxai.app/Contents/Resources/bin/browxai`. Run the
     Claude Code line in a terminal. Expected: it registers the server with no
     quoting problems, also from a copy of the app at a path with a space.
   - Choose Settings. Expected: Start at login with its Turn on or Turn off
     button, Release notes (opens the GitHub releases page), Copy diagnostics
     (clipboard holds the version, macOS, signature, socket and component
     states, with no tokens) and Quit Browxai.
   - Close the window. Expected: no refresh activity afterwards.

10. **First-run welcome**
    - Reset with `defaults delete com.kalebtec.browxai com.kalebtec.browxai.onboarding.completed.v1`
      (use the bundle id from the app's Info.plist if it differs), then launch
      Browxai.app. Expected: a Welcome window opens with the Browxai app icon, a
      short intro and Skip and Get started buttons.
    - Get started. Expected: a checklist for the background service, desktop
      helper, Accessibility, Screen Recording and start at login, with Start,
      Allow and Turn on buttons where something is missing. Grant Screen Recording
      in System Settings. Expected: the row turns green within a few seconds
      without leaving the window, and the primary button reads Continue.
    - Continue. Expected: a config snippet with Copy snippet and Open Browxai, and
      a Finish button. Finish closes the window.
    - Relaunch the app. Expected: no welcome window. Companion window, Settings,
      Show welcome. Expected: the welcome opens again at step 1.
    - Close the welcome with the window close button halfway through. Expected:
      it does not come back on the next launch.

11. **Desktop helper stays up, comes back, stays stopped**
    Needs a signed `Browxai.app` built from this branch, `native-desktop` on and
    `BROWX_DESKTOP_APPS` set (for example `com.apple.finder`). `RUN` below is
    `~/Library/Application Support/Browxai/run`.
    - Start the helper from the menu (`Start Helper`). Leave it alone for 6
      minutes (longer than the old 5 minute idle exit). Expected:
      `pgrep -fl browxai-desktop-helper` still lists it, with `--managed` in its
      arguments, and the menu still reads `Desktop Helper: Running`.
    - Kill it hard: `pkill -9 -f browxai-desktop-helper`. Expected: the menu
      shows `Not running` within a few seconds, and `RUN/desktop-helper.sock` is
      gone or refuses (`nc -U "$RUN/desktop-helper.sock" </dev/null` fails).
    - From an MCP client on the app's daemon, `open_session` with
      `engine: "macos-app"`. Expected: the session opens within about 8 s,
      `pgrep -fl browxai-desktop-helper` lists a new pid, and the Accessibility
      and Screen Recording grants still apply (no new TCC prompt). Close the
      session.
    - Kill it again and at once open two `macos-app` sessions from two
      clients. Expected: exactly one new helper pid.
    - Click `Stop Helper`. Expected: `Status: Helper stopped`, the menu reads
      `Not running`, `ls -l "$RUN/desktop-helper.stopped"` shows a mode 600
      file, and `pgrep` lists no helper.
    - With the Stop in place, `open_session` on `macos-app`. Expected: it refuses
      with `desktop-stopped-by-operator`, and `pgrep` still lists no helper.
      Wait 30 s and check again: still none.
    - Log out and back in (or restart the Mac), then check `pgrep` again.
      Expected: no helper, and the session open still refuses.
    - Click `Start Helper`. Expected: the marker is gone, the helper answers,
      and `open_session` on `macos-app` opens.
    - Standalone helper: run
      `".../Browxai Desktop Helper.app/Contents/MacOS/browxai-desktop-helper" serve --socket /tmp/dh.sock --idle-timeout 20`
      from Terminal. Expected: it exits on its own after about 20 s with
      `idle timeout reached, exiting`.
    - Only if the launchd agent gets registered later: `launchctl print
gui/$(id -u)/com.kalebtec.browxai.desktop-helper` shows `--managed`,
      `kill -9` on the helper brings it back after about 10 s, and `Stop Helper`
      leaves it down (state `not running`, last exit code 0).

12. **Capabilities pane**
    This build does not pass the settings file to the daemon yet, so these steps
    check what the pane shows and writes, never a change in the daemon's live set.
    Before you start, copy `~/.browxai/config.json` and
    `~/Library/Application Support/Browxai/daemon-settings.json` (if present)
    somewhere safe, and restore them at the end.
    - Open the companion window. Expected: the sidebar reads Overview,
      Permissions, Capabilities, MCP Clients, Settings. Choose Capabilities.
      Expected: "Reading capability settings..." for at most a few seconds, then
      the pane: a sources card (Ceiling, Saved, Live), an orange notice saying
      this build does not pass the settings file to the daemon yet, four groups
      (On by default, Off by default, High reach, Environment only), Saved
      config, Desktop apps, Add app..., Reload and three footer lines.
    - With the daemon running, Live lists the daemon's capabilities (compare with
      `browxai call get_config`). Stop the daemon from the popover. Expected:
      within a few seconds Live says the daemon is stopped and the rows say
      "The daemon is stopped. It turns this on when it starts." Start it again.
      Expected: Live lists the set again. With the daemon running but the socket
      path broken (for example `launchctl setenv BROWX_SOCKET /tmp/none.sock`
      and relaunch the app), Expected: "Browxai could not ask the daemon."
      Undo the setenv afterwards.
    - Environment only rows (self-approval, human-gate-override, credentials,
      captcha, native-secrets, operator-channel, live-view) have no switch.
    - Turn on clipboard. Expected: a sheet titled "Turn on clipboard?" with the
      off by default tier copy, a paragraph naming
      `~/Library/Application Support/Browxai/daemon-settings.json` and saying
      the daemon applies it the next time it starts, the this-build notice, and
      Cancel and Turn on. Cancel. Expected: the switch goes back to off and no
      file appears. Repeat and confirm. Expected: "Saved. This build does not
      pass the settings file to the daemon yet." at the bottom, the file exists
      at mode 600 in a 700 folder and holds the four defaults plus clipboard.
    - Turn on native-desktop. Expected: a warning-style sheet with the
      native-desktop warning and the High reach paragraph. Confirm. Expected: a
      backup `daemon-settings.json.browxai-bak-<date>` at mode 600 next to it.
    - Stale view. With the pane open, edit `daemon-settings.json` by hand (for
      example drop clipboard), then flip a switch without clicking Reload and
      confirm. Expected: "The Browxai settings file changed while it was being
      edited. Nothing was changed. Reload and try again." and your hand edit is
      kept. Click Reload. Expected: the pane shows your edit.
    - Put `"self-approval"` into the file's capabilities by hand and Reload.
      Expected: a notice naming the problem and every switch, Add app... and the
      app buttons disabled. Restore the file.
    - Saved list. Write `{"user":{"capabilities":["read","navigation","action","human"]},"headless":false}`
      into `~/.browxai/config.json` with native-desktop on in the settings file,
      and Reload. Expected: the native-desktop row is orange and says
      "Off: your saved config (~/.browxai/config.json, user.capabilities) leaves
      it out.", and the Saved config card says the list leaves out native-desktop
      with a Remove saved list button. Click it. Expected: a sheet titled "Remove
      your saved capability list?" naming `~/.browxai/config.json`. Confirm.
      Expected: the file keeps `headless` and every other key, only
      `user.capabilities` is gone, and a backup sits next to it.
    - Add a `project.capabilities` list by hand and Reload. Expected: the card
      says the project list wins and Browxai does not edit it. Relaunch the app
      with `launchctl setenv BROWX_CONFIG_READONLY 1` set. Expected: Remove
      saved list is disabled and the card says why. Undo the setenv.
    - Desktop apps. Click Add app.... Expected: a sheet with a picker of running
      apps (Browxai itself is not in it) and a bundle id field. Pick an app and
      Continue. Expected: "Allow agents to read and act on <name>?" naming the
      app and its bundle id. Confirm. Expected: the row shows "Opens with no
      prompt. Sessions open on it by default." Add `com.apple.Terminal` by
      typing it. Expected: a warning sheet saying every session open asks you
      first, and a paragraph saying sessions keep opening on the first app.
      Type `com.kalebtec.browxai` and `not a bundle`. Expected: "Browxai cannot
      control itself." and "not a bundle is not a bundle id.", nothing written.
      Remove the default app while two others remain. Expected: refused with
      "Make another app the default first." Use Make default, then Remove.
    - Light and Dark appearance: readable text, no clipped rows, switches and
      buttons line up at the window's minimum width (640 pt) and when wider.
    - Close the window. Expected: no further `node ... call get_config` process
      in Activity Monitor.

## Unverified in S2

- Live GUI launch and interactive menu clicks (`Start`/`Stop`/`Restart` daemon,
  `Enable`/`Disable` login item, `Start Helper`, `Request Accessibility / Screen Recording`,
  System Settings deep links) on a signed, notarized `Browxai.app`.
- Live `requestPermissions` call from signed `browxai-launcher`
  (`.launcherStatus`) to signed `browxai-desktop-helper`.
- Live confirmation that `launchctl kill SIGTERM` keeps the `SMAppService`
  login item registered and stopped without a `KeepAlive` restart loop.
- macOS 12 runtime fallback behavior (compiled at `-target arm64-apple-macos12.0`
  and `-target x86_64-apple-macos12.0` only).
- All of step 11: the `--managed` helper staying up, the daemon's on-demand
  start through LaunchServices and its TCC identity, the Stop marker exit, and
  launchd `KeepAlive` on the helper agent (which nothing registers yet).
