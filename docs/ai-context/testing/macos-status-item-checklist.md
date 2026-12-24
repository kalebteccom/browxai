# macOS Menu Bar App (status item, popover, companion window, welcome) Manual Checklist

For the single ordered index of all macOS manual checks (steps 7 to 15, desktop helper, Arc window lock, and RFC 0019 S4 hardware checks), see [`macos-manual-checks.md`](macos-manual-checks.md).

Manual verification guide for the `Browxai.app` AppKit menu bar app: the status
item and its right-click menu (steps 1 to 6), the left-click popover (step 7), the
companion window and single-instance behavior (step 8), the MCP Clients and
Settings panes (step 9), the first-run welcome (step 10), the desktop helper
staying up, coming back and staying stopped (step 11), the Capabilities pane
(step 12), the launcher handoff, restart and bridge entries (step 13), the
desktop window focus human-first check and Accessibility fallbacks (step 14),
the update check's Updates section (step 15), its menu commands (step 16),
the release notes it shows (step 17), the approval alert for a high-reach
app open (step 18) and the alerts for every other prompt the daemon sends
(step 19).
All live GUI and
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
2. **Background service actions (`Start`, `Stop`, `Restart`)**
   - When stopped (`Background service: Stopped`): `Start service` is shown (not `Stop` or
     `Restart`). Clicking it reads the login agent's `SMAppService` status first
     (`status-start-agent-model.swift`). With the agent `Enabled` it runs
     `/bin/launchctl kickstart gui/<uid>/<label>`, disables blocking rows with
     `Starting service...`, and updates the status row to
     `Background service: Running (PID <pid>)` plus `Status: Browxai service started`.
   - **Fresh install, agent not registered.** On a clean user account with a
     fresh signed install, quit any copy, run `launchctl print gui/$(id -u)/com.kalebtec.browxai.agent`
     (expect "could not find service"), launch the app and click `Start` in the
     welcome's Set up step (repeat once with the popover switch and once with
     `Start service` in the right-click menu, unregistering in between with the
     `Start at login` switch and `Stop`). Expected: the line
     `Starting the Browxai service` appears while it runs, then
     `Browxai service started. Start at login is now on.`; the service row reads
     running; `Start at login` reads on; `launchctl print` shows the agent
     running; the same line shows under the checklist in the welcome.
   - **Approval denied.** Turn Browxai off in System Settings, General, Login
     Items & Extensions (or deny the prompt macOS shows on register), stop the
     service, then click `Start`. Expected: `macOS needs your approval: open Login Items`
     with an `Open Login Items` button in the popover, the welcome and the
     Overview; the button opens Login Items; no kickstart runs. Allow Browxai
     there and click `Start` again: the service starts.
   - **Unsigned build.** On an ad hoc build `Start` reports
     `macOS found no Browxai service to register in this copy of the app.`
     (or `macOS did not register the Browxai service.`), never a launchctl
     message or a path.
   - When running (`Background service: Running (PID <pid>)`): `Stop service` and
     `Restart service` are shown.
   - Clicking `Stop service` runs `/bin/launchctl kill SIGTERM gui/<uid>/<label>`
     (not `bootout`): the daemon exits cleanly (`0`), `KeepAlive.SuccessfulExit`
     does not restart it, `Start at login` stays on (not unregistered),
     and the menu shows `Background service: Stopped` + `Status: Service stopped`.
   - Clicking `Restart service` stops via `kill SIGTERM`, waits up to 5 s for
     stopped, then runs `kickstart`, updating to a new PID and
     `Status: Service restarted`.
3. **Start at login**
   - On macOS 13+ the menu has one `Start at login` row with a checkmark while it is on.
     - Unchecked: choosing it registers the agent (`SMAppService.agent.register()`) and the
       `Status:` line reads `Start at login is on`.
     - Checked: choosing it unregisters the agent (`SMAppService.agent.unregister()`) and the
       line reads `Start at login is off`. `Start` on an unregistered agent makes the same
       register call, so the row is checked afterwards. Turning it off after that makes the
       unchanged unregister call: record whether the running daemon keeps
       running (`launchctl print`) and compare with a build from before this
       change; the two must match.
     - Waiting for approval: a plain `Start at login: Needs your approval` line, then
       `Open Login Items` (`SMAppService.openSystemSettingsLoginItems()`) and
       `Turn off Start at login`.
   - On macOS 12: a plain `Start at login: Needs macOS 13 or later` line with no action.
   - Expected everywhere: the popover, Settings and the menu all say `Start at login`.
     `Login Items` appears only as the name of the System Settings page.
4. **Desktop Helper (`Start helper`, `Stop helper` + three states)**
   - **Cold start (helper not running):** nothing registers the
     `com.kalebtec.browxai.desktop-helper` launchd agent yet, so the helper
     runs only when started. Expected:
     - `Desktop helper: Not running`
     - `Start helper` row is visible and enabled (only shown in this state).
     - Clicking `Start helper` validates `Contents/Library/LoginItems/Browxai Desktop Helper.app`
       inside `Bundle.main` (exists, directory, `CFBundleIdentifier == com.kalebtec.browxai.desktop-helper`),
       removes the operator Stop marker `desktop-helper.stopped` next to the
       socket, launches it via `NSWorkspace.openApplication` with
       `arguments = ["serve", "--managed"]` and `activates = false` (equivalent to
       `open -g -a ... --args serve --managed`), and polls `desktop-helper.sock` up to 5 s.
   - **Running (any permission state):** `Stop helper` is shown, and the popover's
     Desktop helper row has a Stop button. Clicking it writes the Stop marker
     and polls until the socket stops answering (`Status: Helper stopped`).
   - **Running, permissions missing:** `Start helper` disappears; menu shows
     `Desktop helper: Running (permissions missing)`, `Accessibility: ...`,
     `Screen Recording: ...`, and an Allow row naming what is missing (`Allow Accessibility`,
     `Allow Screen Recording`, or `Allow Accessibility and Screen Recording`).
   - **Running, both permissions granted:** menu shows
     `Desktop helper: Running (v0.1.0)`, `Accessibility: Allowed`,
     `Screen Recording: Allowed`, and hides both `Start helper` and the Allow row.
5. **Permissions actions and System Settings links**
   - Clicking `Allow Accessibility and Screen Recording` sends JSON-RPC
     `requestPermissions` over the verified Unix socket to the helper (triggering
     macOS TCC prompts for `Browxai Desktop Helper.app`, harmless to click
     repeatedly) and reports the outcome in the `Status:` row.
   - `Open Accessibility settings` opens
     `x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility`.
   - `Open Screen Recording settings` opens
     `x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture`.
6. **Version, Signature, Socket Copy, Quit, and no idle polling**
   - `Version: <appVersion> (Node <nodeVersion>)`, `Signature: Team <TEAM_ID>`
     (or `Signature: unsigned`).
   - Clicking `Copy socket path (...)` copies the full expanded daemon socket
     path to the clipboard and shows `Status: Copied socket path`.
   - Clicking `Quit Browxai` exits the status bar process cleanly without
     stopping the launchd daemon.
   - Leaving the menu closed for 15 s performs zero background probe polling.

7. **Popover (left-click) and right-click menu**
   - Left-click the menu bar mark. Expected: a popover opens under the icon with a
     header (mark, headline, background service switch), rows for Desktop helper, Accessibility, Screen Recording and Start at login,
     and a footer with the version and Quit. Click the icon again or click
     elsewhere to close it.
   - Right-click (or Control-click) the mark. Expected: the full menu from steps
     1 to 6 opens. Left-click still opens the popover afterwards.
   - Flip the switch off then on. Expected: the daemon stops then starts, the
     switch settles to the real state, and a one-line result shows under the rows.
   - With Screen Recording or Accessibility not granted. Expected: an orange dot
     on the menu bar icon, the headline reads "Browxai needs attention", and the
     missing row has an orange dot after its title and an Allow button. Rows that work, are
     off or are unknown have no dot. The mark itself stays a template icon.
   - Look at the popover in Light and Dark appearance. Expected: readable text in
     both, no clipped rows, no truncated headline.

8. **Companion window and single instance**
   - In the popover click Open Browxai. Expected: a window titled Browxai opens in
     front with a sidebar. Overview shows the headline, uncut, with the service
     switch and Restart service (while the daemon runs) beside it, the four component rows, Version
     and Socket (Copy puts the full socket path on the clipboard). Permissions shows one
     card with an Accessibility row and a Screen Recording row, each with Allow (only when
     missing) and Open Settings.
   - Close the window, then double-click Browxai.app in Finder while it runs.
     Expected: the window comes back to the front and there is still exactly one
     menu bar icon. Run `open -n /path/to/Browxai.app`. Expected: the first
     instance shows its window and the new process exits, so no second icon.
   - With the window open, change a permission in System Settings. Expected: the row follows within a few seconds without reopening the window.
   - Check the window chrome. Expected: the traffic lights sit over a full-height
     translucent sidebar (a floating glass sidebar on macOS 26), the selected pane
     name shows in the title bar over the content, up and down arrow keys move
     the sidebar selection, the window resizes, remembers its size after a
     relaunch, and a tall pane scrolls instead of clipping.
   - Check the Overview layout. Expected: components and details in rounded
     grouped cards with thin separators, Start at login as a switch that turns
     the login item on and off, and after an action (for example Start helper)
     a one line result in a strip at the bottom edge. The strip's room is always there, so
     nothing above it moves when a result appears or goes. Hovering a cut line shows all of it.
   - Dock behavior. With no window open there is no Dock icon and Browxai is not in
     Cmd+Tab. Click Open Browxai. Expected: the Browxai icon appears in the Dock, the
     app shows in Cmd+Tab, and the menu bar shows Browxai, Edit and Window menus with
     Hide (Cmd+H), Quit (Cmd+Q), Copy, Paste, Select All, Minimize (Cmd+M) and Close
     (Cmd+W). Close the window with the red button, then again with Cmd+W. Expected:
     only the window closes, the status item stays, the daemon keeps running, and the
     Dock icon disappears. Open the app from Finder while the window is open.
     Expected: the window comes to the front and there is still one status item.
   - Go through every pane at the minimum and a wide window size. Expected: the pane
     name shows once, in the title bar; every row has the same title, text and control
     layout; no card holds another bordered box; and Reload sits beside the intro on
     Capabilities, Approvals, Sites, Diagnostics, Tools and Advanced. A setting at its
     default names no source.
   - Advanced opens on Changed settings. Show all settings expands the list, and Show
     changed settings folds it again.
   - Check Light and Dark appearance for readable text and no clipped rows.

9. **MCP Clients and Settings panes**
   - Open the companion window, choose MCP Clients. Expected: one card with a Claude Code row and a Codex row showing Connected, Not connected or
     Not found from your real config files (`~/.claude.json`,
     `~/.codex/config.toml`), and a collapsed Manual setup section (open when no
     client is installed).
   - Click Connect on Claude Code. Expected: a confirmation naming the exact
     `claude mcp add --scope user browxai -- <app>/Contents/Resources/bin/browxai bridge`
     command and `~/.claude.json`, a paragraph saying the entry runs browxai
     bridge and uses the Browxai service, with Cancel as the default button. Cancel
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
     there, the `browxai` entry holds the full path to the app's launcher and
     `"args": ["bridge"]`, a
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
   - Choose Settings. Expected: the Updates section first (step 15), then
     Set up again and the Start at login switch, All release notes (opens the GitHub releases page), Copy diagnostics
     (clipboard holds the version, macOS, signature, socket and component
     states, with no tokens) and Quit Browxai.
   - Close the window. Expected: no refresh activity afterwards.

10. **First-run welcome**
    - Reset with `defaults delete com.kalebtec.browxai com.kalebtec.browxai.onboarding.completed.v1`
      (use the bundle id from the app's Info.plist if it differs), then launch
      Browxai.app. Expected: a Welcome window opens with the Browxai app icon, a
      short intro, the line "Browxai asks GitHub once a day whether a newer
      version exists and sends nothing about you. You can turn this off in
      Settings." and Skip and Get started buttons.
    - Get started. Expected: a checklist for the background service, desktop
      helper, Accessibility, Screen Recording and start at login, with Start,
      Allow and Turn on buttons where something is missing. Grant Screen Recording
      in System Settings. Expected: the row's dot goes away within a few seconds
      without leaving the window, and the primary button reads Continue.
    - Continue. Expected: a config snippet with Copy snippet and Open Browxai, and
      a Finish button. Finish closes the window.
    - Relaunch the app. Expected: no welcome window. Companion window, Settings,
      Set up again. Expected: the welcome opens again at step 1.
    - Close the welcome with the window close button halfway through. Expected:
      it does not come back on the next launch.

11. **Desktop helper stays up, comes back, stays stopped**
    Needs a signed `Browxai.app` built from this branch, `native-desktop` on and
    `BROWX_DESKTOP_APPS` set (for example `com.apple.finder`). `RUN` below is
    `~/Library/Application Support/Browxai/run`.
    - Start the helper from the menu (`Start helper`). Leave it alone for 6
      minutes (longer than the old 5 minute idle exit). Expected:
      `pgrep -fl browxai-desktop-helper` still lists it, with `--managed` in its
      arguments, and the menu still reads `Desktop helper: Running`.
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
    - Click `Stop helper`. Expected: `Status: Helper stopped`, the menu reads
      `Not running`, `ls -l "$RUN/desktop-helper.stopped"` shows a mode 600
      file, and `pgrep` lists no helper.
    - With the Stop in place, `open_session` on `macos-app`. Expected: it refuses
      with `desktop-stopped-by-operator`, and `pgrep` still lists no helper.
      Wait 30 s and check again: still none.
    - Log out and back in (or restart the Mac), then check `pgrep` again.
      Expected: no helper, and the session open still refuses.
    - Click `Start helper`. Expected: the marker is gone, the helper answers,
      and `open_session` on `macos-app` opens.
    - Restart the helper: `Stop helper`, then `Start helper`. Expected: a new
      helper pid, and `browxai desktop permissions` answers at once.
    - List windows on a running app. With TextEdit open with two windows,
      open a `macos-app` session on it and call `desktop_window_list`.
      Expected: both windows, one with `focused: true`. On Arc with Little Arc
      open next to a main window, `desktop_window_list` lists Little Arc too,
      and `desktop_app_list` shows Arc with `frontmost: true` while Arc is in
      front. An app whose windows Accessibility cannot read refuses with
      `desktop-ax-error` naming the AXError and the pid, never an empty list.
    - Two clients at once. Keep a `macos-app` session open from one MCP
      client and, while it sits idle, run `browxai desktop permissions` in
      Terminal. Expected: the command answers within a second or two; before
      this change it timed out while the session was connected.
    - A helper from an older build. With the helper running, replace
      `Browxai.app` with a newer build (or `touch` the helper executable inside
      the bundle) and relaunch `Browxai.app`. Expected: within a few seconds
      the menu's `Status:` line reads "Restarted the desktop helper left from
      an older build: ..." and `pgrep -fl browxai-desktop-helper` lists a new
      pid started after the replace. Relaunch again: no restart.
    - Stop stays stopped. Click `Stop helper`, replace the app or `touch` the
      helper executable again, relaunch `Browxai.app`. Expected: no helper
      starts, `desktop-helper.stopped` is still there, and the `Status:` line
      says nothing about a restart.
    - Standalone helper: run
      `".../Browxai Desktop Helper.app/Contents/MacOS/browxai-desktop-helper" serve --socket /tmp/dh.sock --idle-timeout 20`
      from Terminal. Expected: it exits on its own after about 20 s with
      `idle timeout reached, exiting`.
    - Only if the launchd agent gets registered later: `launchctl print
gui/$(id -u)/com.kalebtec.browxai.desktop-helper` shows `--managed`,
      `kill -9` on the helper brings it back after about 10 s, and `Stop helper`
      leaves it down (state `not running`, last exit code 0).

12. **Capabilities pane**
    These steps check what the pane shows and writes. Step 13 checks that the
    daemon picks the change up. Before you start, copy `~/.browxai/config.json`,
    `~/Library/Application Support/Browxai/daemon-settings.json` (if present)
    and the MCP client configs somewhere safe, and restore them at the end.
    - Open the companion window. Choose Capabilities.
      Expected: "Checking Browxai..." for at most a few seconds, then
      the pane: a sources card (Turned on by, Saved list, Running now), no notice about the
      launcher, five groups (On by default, Off by default, High reach,
      Asks you first, Environment only), Saved config, Apps that open without asking, Blocked apps and
      three footer lines, the first saying the switches limit every tool connected in MCP Clients.
    - With the daemon running, Running now lists the daemon's capabilities (compare with
      `browxai call get_config`). Stop the daemon from the popover. Expected:
      within a few seconds Running now says the service is stopped and the rows say
      "The service is stopped. It turns this on when it starts." Start it again.
      Expected: Running now lists the set again. With the daemon running but the socket
      path broken (for example `launchctl setenv BROWX_SOCKET /tmp/none.sock`
      and relaunch the app), Expected: "Browxai could not ask the service."
      Undo the setenv afterwards.
    - Environment only rows (credentials, captcha, native-secrets,
      operator-channel, live-view) have no switch. Asks you first holds
      self-approval and human-gate-override, each with a switch.
    - Owner authentication, ON. Stop the daemon first. Turn on self-approval.
      Expected: a warning-style sheet with the self-approval warning, the
      paragraph that starts "Removes a check that asks you.", the save paragraph
      and a last paragraph saying macOS asks for Touch ID, your Apple Watch or
      your login password next. Confirm. Expected: the macOS authentication
      sheet reads "Browxai is trying to turn on self-approval in its settings
      file." and offers Touch ID (or the password on a Mac without it). While it
      is up, the pane's switches are disabled. Authenticate. Expected: "Saved."
      at the bottom and the file holds self-approval.
    - Owner authentication, cancel. Note the file's bytes (`shasum` it). Turn on
      human-gate-override, confirm the sheet, then Cancel the macOS
      authentication sheet. Expected: "Authentication was cancelled, so
      human-gate-override stays off. Nothing was changed.", the switch goes back
      to off, and the file's `shasum` and its backups are unchanged.
    - Owner authentication, OFF. Turn self-approval off. Expected: the standard
      "Turn off self-approval?" sheet, no macOS authentication sheet after you
      confirm, and the file no longer holds self-approval.
    - Owner authentication, other switches. With self-approval on in the file,
      turn on clipboard. Expected: no authentication sheet, and the file keeps
      self-approval. With `launchctl setenv BROWX_CAPABILITIES read,navigation,action,human,self-approval`
      and no settings file, relaunch the app and turn on clipboard. Expected:
      the sheet says self-approval stays off because the file takes it only from
      its own switch, no authentication sheet, and the file has no
      self-approval. Undo the setenv.
    - Stop the daemon first. Turn on clipboard. Expected: a sheet titled "Turn
      on clipboard?" with the off by default tier copy, a paragraph naming
      `~/Library/Application Support/Browxai/daemon-settings.json` and saying
      the daemon applies it the next time it starts, and Cancel and Turn on.
      Cancel. Expected: the switch goes back to off and no file appears. Repeat
      and confirm. Expected: "Saved. The Browxai service applies it the next time
      it starts." at the bottom, the daemon stays stopped, and the file exists
      at mode 600 in a 700 folder and holds the four defaults plus clipboard.
      Start the daemon again.
    - Turn on native-desktop. Expected: a warning-style sheet with the
      native-desktop warning and the High reach paragraph. Confirm. Expected: a
      backup `daemon-settings.json.browxai-bak-<date>` at mode 600 next to it.
    - Stale view. With the pane open, edit `daemon-settings.json` by hand (for
      example drop clipboard), then flip a switch without clicking Reload and
      confirm. Expected: "The Browxai settings file changed while it was being
      edited. Nothing was changed. Reload and try again." and your hand edit is
      kept. Click Reload. Expected: the pane shows your edit.
    - Put `"live-view"` into the file's capabilities by hand and Reload.
      Expected: a notice naming the problem and saying the daemon starts with
      the default capabilities and no desktop app, Turned on by reads "The default
      set, because the Browxai settings file cannot be used", and every switch and app list button is disabled. Restore the file.
    - Saved list. Write `{"user":{"capabilities":["read","navigation","action","human"]},"headless":false}`
      into `~/.browxai/config.json` with native-desktop on in the settings file,
      and Reload. Expected: the native-desktop row is orange and says
      "Off: your saved config (~/.browxai/config.json, user.capabilities) leaves
      it out.", and the Saved config card says the list leaves out native-desktop
      with a Remove saved list button. Click it. Expected: a sheet titled "Remove
      your saved capability list?" naming `~/.browxai/config.json`, a last
      paragraph saying Browxai restarts the daemon so it applies the change now,
      and Remove list and restart. Confirm. Expected: the file keeps `headless`
      and every other key, only `user.capabilities` is gone, a backup sits next
      to it, the daemon restarts, and native-desktop's switch is on with no dot.
    - Stale saved list, switch on. With the daemon running, write the same
      `{"user":{"capabilities":["read","navigation","action","human"]},"headless":false}`
      into `~/.browxai/config.json` with native-desktop on in the settings
      file, and Reload. Expected: the native-desktop switch shows off next to
      the orange "Off: your saved config (~/.browxai/config.json,
      user.capabilities) leaves it out.", never a blue switch beside that line.
      Turn it on. Expected: one sheet whose saved list paragraph reads
      "Browxai adds native-desktop to your saved list in ~/.browxai/config.json,
      with a backup. Nothing else in that file changes.", then a restart
      paragraph. Confirm, and run no CLI command. Expected: `user.capabilities`
      ends with `"native-desktop"`, `headless` and every other byte are as they
      were, a backup sits next to the file, the daemon restarts, the status line
      at the bottom edge reads "Saved.
      native-desktop is on.", the orange line is gone, `browxai call
get_config` lists native-desktop, and a macos-app session opens on an
      allowed app.
    - OFF round trip. Turn native-desktop off and confirm. Expected: no
      authentication sheet, "Saved. native-desktop is off.", the settings file
      drops it and `config.json` still lists it. Turn it on again. Expected: the
      sheet has no saved list paragraph, `config.json` is unchanged, and "Saved.
      native-desktop is on.".
    - Human gate past a saved list. With self-approval in the settings file and
      left out of `user.capabilities`, turn self-approval on. Expected: one
      sheet, one macOS authentication sheet, then "Saved. self-approval is
      on.". Cancel the authentication on a second try. Expected: neither file
      changes.
    - If a change lands and the daemon still lacks the capability after the
      restart, Expected: an orange "Saved, but <name> is still off: <reason>."
      with a Turn on button, never "Saved. <name> is on.".
    - Add a `project.capabilities` list by hand and Reload. Expected: the card
      says the project list wins and Browxai does not edit it, and the switch of
      a capability the project list leaves out is off and disabled, its row
      naming project.capabilities in `~/.browxai/config.json`. Relaunch the app
      with `launchctl setenv BROWX_CONFIG_READONLY 1` set. Expected: Remove
      saved list is disabled and the card says why, and the switch of a
      capability the user list leaves out is off and disabled, its row naming
      BROWX_CONFIG_READONLY. `shasum` both files before and after: unchanged.
      Undo the setenv.
    - Desktop apps. Under Apps that open without asking, click Add to list.
      Expected: a picker of installed apps with no text field, and Browxai itself is
      not in it. Pick an app and confirm with Touch ID. Expected: the row shows its
      icon, name and signer. Add a browser. Expected: a warning sheet that names the
      risk. Turn native-desktop off. Expected: a line saying the lists apply only
      while native-desktop is on.
    - Default app. With two apps on the list and the daemon running, click Make
      default on one. Expected: "Make <name> the default?", a line saying the service
      restarts and everything agents have open closes, Make default and restart, and no
      Touch ID. Confirm. Expected: the daemon's pid changes, the row reads Default and
      loses the button, the other row offers it,
      `ps eww <daemon pid> | tr ' ' '\n' | grep BROWX_DESKTOP_APP=` names the app, and
      no "Saved app permissions were paused" card appears. A `macos-app` session that
      names no app opens on it. With one app on the list no row has the button or
      the word Default. Stop the daemon and change the default again. Expected: the sheet
      says the change applies at the next start and the daemon stays stopped.
    - Remove the default app. Expected: it leaves the list and no other app becomes
      the default by itself.
    - Blocked apps. Click Block app and pick one. Expected: no Touch ID. Unblock it.
      Expected: Touch ID.
    - Light and Dark appearance: readable text, no clipped rows, switches and
      buttons line up at the window's minimum width (640 pt) and when wider.
    - Close the window. Expected: no further `node ... call get_config` process
      in Activity Monitor, and `lsof -p <app pid> | grep -c PIPE` does not grow
      across several Reload clicks.

13. **Launcher handoff, restart and bridge entries**
    The launcher reads the settings file at every daemon start. A change in the
    pane restarts a running daemon. Use the same backups as step 12.
    - Restart. With the daemon running, turn on clipboard. Expected: a sheet
      whose save paragraph ends "and restarts the Browxai service. Open sessions
      will close." and a Turn on and restart button. Open a session from a
      connected client first, then confirm. Expected: the popover shows the
      daemon restarting, then "Saved. Service restarted. The pane shows what the
      service reports now." The daemon's pid changed (popover or
      `launchctl print gui/$(id -u)/com.kalebtec.browxai.agent`), and the open
      session is gone.
    - Effective state. Within about ten seconds of the restart, Running now lists clipboard and the clipboard row reads "On." with no pending restart.
      `browxai call get_config` in a terminal shows the same set.
      `ps eww <daemon pid> | tr ' ' '\n' | grep BROWX_` shows
      `BROWX_CAPABILITIES` with the file's list and no other new `BROWX_*`
      variable.
    - Desktop apps. Add an app to the list that opens without asking and restart the
      service. Expected: `BROWX_DESKTOP_APPS` in the daemon's environment holds it, and
      a `macos-app` session on it opens when native-desktop is on. Remove it and restart.
      Expected: the variable is gone.
    - Precedence. `launchctl setenv BROWX_CAPABILITIES read,navigation,action,human,eval`,
      restart the daemon from the popover, and Reload. Expected: a notice that
      the launch environment differs from the settings file and the file wins,
      and Running now does not list eval. Undo the setenv.
    - Fail closed. Write `{"version":1,"capabilities":["read","operator-channel"]}`
      into the settings file and restart the daemon from the popover. Expected:
      `~/Library/Logs/Browxai/browxai.log` has a line saying the settings file
      cannot be used (capability-not-offered) and the daemon starts with the
      default capabilities and no desktop app. Running now lists read, navigation,
      action and human, `BROWX_DESKTOP_APPS` is absent from the daemon's
      environment, and the pane shows the notice from step 12. Make the file a
      symlink to a valid copy and restart. Expected: the same fail-closed start.
      Restore the file.
    - Restart failure (optional, hard to provoke). Open a sheet while the
      daemon runs, then `launchctl bootout gui/$(id -u)/com.kalebtec.browxai.agent`
      in a terminal before you confirm. Expected: "Saved." followed by the
      restart result line as it is, then "The change stays saved." Register the
      login item again from the popover.
    - Bridge entry reconnect. In MCP Clients, a client connected with an older
      build shows "Runs its own server" with Update and Remove (set one up by
      hand with `claude mcp add --scope user browxai -- <app>/Contents/Resources/bin/browxai`).
      Click Update. Expected: a confirmation listing the remove and the add
      with `bridge`, and a paragraph saying the old entry is replaced and to
      restart the client. Confirm, restart the client. Expected: the row reads
      Connected, the client lists browxai's tools, `ps` shows `cli.js bridge`
      under the client and no `cli.js` without arguments, and a capability
      turned on in the pane is live for that client. Repeat for Codex, Claude
      Desktop and Cursor (JSON entries keep a backup).
    - Reconnect after a restart. With a bridged client connected, change a
      capability in the pane. Expected: the client's next call after the
      restart works without restarting the client, with any open session gone.
      The daemon declares no `tools.listChanged` and the bridge sends no
      `notifications/tools/list_changed`, so a tool the change newly lists
      (with the default `toolList: enabled`) shows up in the client only after
      it lists tools again, usually on its own restart. Note what each client
      does.
    - Light and Dark appearance for the MCP Clients footer line and the
      Runs its own server row.

14. **Desktop window focus waits for the person, and Accessibility fallbacks**
    Needs a signed `Browxai.app` built from this branch, `native-desktop` on,
    `com.apple.TextEdit` on `BROWX_DESKTOP_APPS`, the default
    `BROWX_DESKTOP_HUMAN_IDLE_MS` (1500), and two TextEdit windows open
    (`Untitled` and `Untitled 2`). From an MCP client on the app's daemon, open
    a `macos-app` session on TextEdit, call `desktop_window_list`, and, with
    your hands off the mouse and keyboard, `desktop_window_focus` with
    `window: { title: "Untitled" }`. Expected: `ok: true`.
    - Focus while typing. Click into another app (Notes or a terminal) and
      keep typing without pauses. While you type, have the agent call
      `desktop_window_focus` with `window: { title: "Untitled 2" }` (ask it
      to wait a few seconds first, so the call lands mid-typing). Expected:
      `ok: false` with `code: "desktop-human-active"`, no TextEdit window
      comes forward, and every key you typed stays in the other app.
    - The lock did not move. Click the `Untitled` window yourself so TextEdit
      is in front with `Untitled` key, wait 2 s without touching anything,
      and have the agent call `press` with `key: "a"`. Expected: `ok: true`
      and an `a` in `Untitled`. A lock that had moved to `Untitled 2` would
      refuse with `desktop-target-window-not-frontmost`.
    - Focus after the pause. Stop typing, keep your hands off the mouse and
      keyboard for 2 s, and have the agent call the same
      `desktop_window_focus`. Expected: `ok: true`, `Untitled 2` comes to the
      front with the key focus.
    - Accessibility first, pointer only when the element has no action. With
      TextEdit in front and you idle, have the agent `click` a toolbar or
      format-bar button found by `snapshot`. Expected: `ok: true` and the
      mouse cursor does not move (an `AXPress`). Then `click` a static text
      element with no actions, if `snapshot` shows one. Expected: `ok: true`
      and the cursor jumps to the element's centre (the pointer fallback ran
      after `desktop-action-unsupported`).

15. **Updates section, Overview hint and popover line**
    Needs a `Browxai.app` built from this branch. `STATE` below is
    `~/Library/Application Support/Browxai/update-state.json`. Back it up first
    if it exists. A check needs `api.github.com`; a release newer than the
    running copy, with a zip for its architecture, shows the offer. To see the
    offer against the current release, build the app with a lower version in
    `package.json` (for example `0.0.1`).
    - Fresh state. Quit Browxai, move `STATE` aside, launch, open the companion
      window, choose Settings. Expected: an Updates section above General with
      a status line "Not checked yet. Browxai checks once a day.", a Check for
      Updates... button, "Check for updates automatically" switched on and
      enabled, and "Install updates automatically" switched off and disabled
      with "Not available yet. This version of Browxai can check for updates but
      can't install them." No request is made in the first 10 minutes (check with
      `nettop -p <app pid>` or a proxy).
    - Check for Updates.... Expected: the line reads "Checking for updates..."
      and the button is disabled until the answer arrives. Up to date: "Browxai
      X is up to date. Last checked HH:MM." with no dot. `STATE` now
      exists, mode 600 in a 700 folder, with `lastCheck` and `highWater`.
    - Press it again within a minute. Expected: nothing is sent, and the bottom
      line reads "Browxai checked less than a minute ago. Try again after
      HH:MM."
    - Offer (lower-version build). Expected: "Browxai 0.27.0 is available.", a row naming the version, "Released YYYY-MM-DD.", "This version of Browxai
      can't install updates yet. Download <version> from the release page, then
      replace Browxai in Applications." and an Open release page button that opens
      `https://github.com/kalebteccom/browxai/releases/tag/v<version>` in the
      browser. There is no install button. Step 17 covers the notes under it. The Overview Version row reads
      "<version> (Node <node>). Update available: <new version>" with a Details
      button that opens Settings. The popover shows "Update available: <new
      version>" above its footer; clicking it opens Settings. Copy
      diagnostics holds no update line.
    - All release notes, under General. Expected: opens
      `https://github.com/kalebteccom/browxai/releases`.
    - Offline. Turn Wi-Fi off and press Check for Updates.... Expected: "Could
      not reach GitHub. Last checked HH:MM." with an orange dot, the line
      "Check your internet connection, then try again." and an Open release page
      button (the list of every release), no alert, no badge on the menu bar
      icon. Turn Wi-Fi on and check again: the line goes back to up to date or
      available.
    - A copy built as a universal app (the `build-app.sh` default) against a
      release that has only the arm64 and x64 zips. Expected: "A newer version
      of Browxai was released, but it has no download for this Mac that Browxai
      accepts." with an orange dot and Open release page, never "up to date".
    - After an upgrade. Check for Updates... on an older copy until it offers a
      version, quit, install that version by hand and launch it. Expected: the
      line reads "Not checked since Browxai started. The last check, at HH:MM,
      found a newer version." until the first scheduled check, 10 minutes after
      launch, or a press of Check for Updates..., then "Browxai <version> is up
      to date."
    - Toggle off. Switch "Check for updates automatically" off. Expected: the
      bottom line reads "Automatic update checks are off. Browxai makes no
      update request until you check by hand.", `STATE` holds `"autoCheck":
false` and every other key unchanged, and a `.browxai-bak-` backup sits
      next to it. Leave the app running past the next due time (or set the
      clock forward) and confirm no request goes out. Check for Updates...
      still runs a check.
    - Toggle on. Expected: "Automatic update checks are on." and `"autoCheck":
true` in `STATE`.
    - Invalid state file. Quit, write `{"version":1,"autoCheck":"yes"}` to
      `STATE`, run `shasum` on it, launch and open Settings. Expected: the
      status line reads "Automatic checks are off because the update state
      file could not be used.", an orange row gives the full reason
      (`wrong-type (autoCheck)`), the automatic-check switch is off and
      disabled with "Fix or remove the update state file to change this.",
      and Check for Updates... still works. After a check, `shasum` is
      unchanged.
    - Rate limit (optional, needs a proxy that answers 403 with
      `x-ratelimit-remaining: 0` and a reset time). Expected: "GitHub asked
      Browxai to wait. The next check can run after HH:MM." and a press before
      then reads "GitHub asked Browxai to wait. Try again after HH:MM."
    - Light and Dark appearance for the Updates section at the 640 pt minimum
      window width, and VoiceOver names both switches by their titles.
    - Restore `STATE` from the backup.

16. **Check for Updates... in the Browxai menu and the status item menu**
    Needs a `Browxai.app` built from this branch and `api.github.com`
    reachable.
    - Browxai menu. Open the companion window so the app has a Dock icon, then
      open the Browxai menu at the top left of the screen. Expected, top to
      bottom: About Browxai, Check for Updates..., a separator, Hide Browxai
      (Cmd+H), Hide Others (Cmd+Option+H), a separator, Quit Browxai (Cmd+Q).
      Edit and Window are unchanged.
    - About Browxai. Expected: the standard About panel with the app icon, the
      name and the version from `Info.plist`.
    - Check for Updates... from the Browxai menu, with the window on another
      pane (Overview). Expected: the window switches to Settings, the Updates
      line reads "Checking for updates..." until the answer arrives, then the
      same result the Settings button gives. The line does not go back to the
      earlier result before the answer arrives.
    - Disabled during a check. Open the Browxai menu while "Checking for
      updates..." shows (on a slow link, or with Network Link Conditioner).
      Expected: Check for Updates... is greyed out with the same title, and
      enabled again once the line changes.
    - Within a minute. Choose Check for Updates... from the menu again.
      Expected: Settings shows, nothing is sent, and the line "Browxai checked
      less than a minute ago. Try again after HH:MM." appears, as for the
      button.
    - Status item menu with no window open. Close every Browxai window (the
      Dock icon goes away), right-click the menu bar mark. Expected: Check for
      Updates... sits directly under the Version row and above Signature, and
      Quit Browxai stays last. Choose it. Expected: the companion window opens
      on Settings with the check running, the Dock icon and the Browxai menu
      appear, and the Browxai menu has the items above.
    - Status item row during a check. Right-click the mark while "Checking for
      updates..." shows. Expected: the row is greyed out.
    - Hide and Quit. With the window open, Cmd+H hides Browxai,
      Cmd+Option+H hides other apps, and Cmd+Q quits the status bar app without
      stopping the daemon.

17. **Release notes in the Updates section**
    Needs a `Browxai.app` built from this branch with a lower version in
    `package.json` (for example `0.0.1`), so a check offers the latest release.
    The adversarial bullets need a local proxy (mitmproxy or similar, its CA
    trusted for the test) that rewrites the `body` of
    `https://api.github.com/repos/kalebteccom/browxai/releases/latest`.
    - Offer. Open Settings and press Check for Updates.... Expected: under the
      "Browxai <version>" row, a scrolling area about 180 pt tall, with no border of its own, shows the
      release's notes drawn from their Markdown: headings larger and bold,
      `-` bullets as bullets, `**bold**` bold, `code` in a monospaced font, with
      none of the marks (`##`, `**`, backticks) left. A `[text](url)` link reads
      "text (url)" as plain text, and an HTML tag such as `<b>x</b>` shows as
      typed. No image or HTML renders. The row's button reads Open release page;
      there is no Release notes button in the section.
    - Read only. Click in the box and type. Expected: nothing changes. Select a
      line and press Cmd+C. Expected: the text is on the clipboard.
    - Links. Click a URL and a `[text](url)` link inside the notes, and hover
      them. Expected: nothing opens, the pointer stays a text cursor and no link
      tooltip shows.
      Right-click the URL without selecting it. Expected: no Open Link item.
    - Scroll and refresh. Scroll halfway, select a word, and wait 10 seconds
      (the window refreshes every 3). Expected: the scroll position and the
      selection stay.
    - Open release page. Expected: the browser opens
      `https://github.com/kalebteccom/browxai/releases/tag/v<version>`.
      All release notes under General opens
      `https://github.com/kalebteccom/browxai/releases`.
    - Adversarial body (proxy). Serve a body with `\u001b[31mred\u001b[0m`, a
      right-to-left override (`\u202e`) inside a word, a NUL, CRLF line ends,
      one line of 5,000 `x` and then 2,000 short lines. Expected: "red" in the
      normal color with no `[31m`, the word in its typed order, no visible
      control glyphs, the long line ending in `...`, at most 1,000 lines, and
      "Browxai shortened these notes. The release page has all of them." under
      the box.
    - Empty body (proxy, `"body": null` or `""`). Expected: no box, and the
      line "This release has no notes." with Open release page still there.
    - Light and Dark appearance, the 640 pt minimum window width, and VoiceOver
      reading the box as "Release notes for Browxai <version>".

18. **Approvals: a high-reach app open approved in the app**
    Needs a `Browxai.app` signed with the Developer ID team, built from this
    branch, the login agent registered, `native-desktop` on in Capabilities,
    `company.thebrowser.Browser` (Arc) on the list of apps that open without asking, the desktop
    helper running with its grants, and an MCP client on the app's daemon.
    `OP` below is `~/Library/Application Support/Browxai/operator`.
    - Launch with a daemon running. Note the daemon PID in the menu, quit the
      app, launch it again. Expected: the menu shows a new daemon PID within
      about 5 seconds (the app restarted it to hand over the new token), and
      a row `Approvals: Ready` under the daemon rows. `ls -l OP` shows
      `operator.sock` (`srw-------`), `operator.token` (`-rw-------`, 32
      bytes) and `operator.lock`, the folder at `drwx------`.
      `ps eww <daemon pid> | tr ' ' '\n' | grep BROWX_` shows
      `operator-channel` in `BROWX_CAPABILITIES` and both
      `BROWX_OPERATOR_SOCKET` and `BROWX_OPERATOR_TOKEN`; the token matches
      the file. `launchctl print gui/$(id -u)/com.kalebtec.browxai.agent`
      shows neither variable. The log (`~/Library/Logs/Browxai/browxai.log`)
      has "the operator channel is on" and no token.
    - Approve with Touch ID. With Arc in front, have the agent call
      `open_session({ engine: "macos-app", app: "company.thebrowser.Browser" })`.
      Expected: Browxai comes forward and an alert titled "Open a session on
      Arc?" opens in front of Arc, reading "Arc is a web browser. A session on
      it reads and acts on web pages and the accounts signed in to them.", then
      `App: company.thebrowser.Browser`, `Action: open a desktop session on
this app`, and the session name on the "unverified" line. Deny is the
      blue default button; Allow is second; there is no remember checkbox.
      Click Allow. Expected: the system sheet reads "Browxai is trying to let
      an agent open a session on Arc." Authenticate with Touch ID. Expected:
      the session opens.
    - Deny. Repeat and click Deny, and once more and press Escape. Expected:
      `open_session` refuses with `desktop-app-needs-person` and a reason that
      the operator denied it. Repeat, click Allow, then Cancel on the Touch ID
      sheet. Expected: the same refusal, and the menu's `Status:` line says
      authentication was cancelled.
    - Time out. Repeat and leave the alert alone. Expected: at 90 seconds the
      alert closes by itself, `open_session` refuses with the no-answer
      reason ("nobody answered the prompt ... within 90 seconds", never "the
      operator denied"), and the menu's `Status:` line reads "An approval
      request expired." The app keeps the alert up for 3 seconds past the
      frame's deadline so browxai's own timeout arrives first; with the
      daemon stopped mid-prompt (`kill -STOP <daemon pid>`, then `kill -CONT`)
      the app closes it by itself about 93 seconds in.
    - Kill the daemon during a prompt. Repeat, and while the alert is up run
      `kill -9 <daemon pid>`. Expected: the alert closes by itself, the menu
      reads `Approvals: Not connected` and then `Approvals: Ready` once launchd
      starts the daemon again, and the `Status:` line says the request ended
      when the daemon disconnected.
    - Kill the daemon during the Touch ID sheet. Click Allow, and while the
      sheet is up kill the daemon. Expected: the sheet closes by itself and
      nothing opens.
    - Other prompts. From the client, call `await_human` on a browser session.
      Expected: an alert in Browxai (step 19), never a DevTools wait.
    - A second copy. Run `open -n /path/to/Browxai.app`. Expected: the first
      copy's window comes forward, the second exits, and `shasum
OP/operator.token` and `stat -f %i OP/operator.sock` are unchanged.
    - Quit. Quit Browxai with the daemon running. Expected: `OP` holds only
      `operator.lock`, the daemon keeps running, and a high-reach open now
      waits 90 seconds and refuses (no one to ask).
    - Standalone npm server. In Terminal, with no Browxai app variables, run
      a `browxai serve` from npm with `native-desktop` and Arc listed and open
      the same session. Expected: it refuses at once with
      `desktop-app-needs-person`, word for word as before.
    - Unsigned build. Build with `scripts/macos/build-app.sh` without signing
      (ad hoc), launch it. Expected: the menu reads `Approvals: Not connected
(unsigned build)`, `OP` has no token and no socket, the daemon log says
      it starts without the operator channel (`app-unsigned`), and a
      high-reach open refuses with `desktop-app-needs-person`.
    - Capabilities pane. Open Capabilities with the channel on. Expected: the
      `operator-channel` row under Environment only says the app
      hands the daemon this channel, with no switch.

19. **Approvals: every other prompt answered in the app**
    Same setup as step 18, plus a managed `chromium` session (`default`) the
    agent opened with `BROWX_ALLOWED_ORIGINS=https://example.com` and
    `navigate_off_allowlist` in `BROWX_CONFIRM_REQUIRED` (the default list).
    Keep DevTools closed: nothing here is answered there.
    - Log in with a person. Navigate the session to a login page, then have the
      agent call `await_human` with `kind: "acknowledge"` and the prompt
      "Log in, then click OK.". Expected: Browxai comes forward with "An agent
      is waiting for you", the prompt on a quoted "unverified" line, OK as the
      blue default and Abort second. Log in in the browser, click OK.
      Expected: the tool returns `value: null` and `timedOut: false`.
    - A 2FA code. Have the agent call `await_human` with `kind: "input"` and
      the prompt "Type the code from your phone.". Expected: "An agent asks
      you to type an answer", a text field with the cursor in it, OK and
      Cancel. Type `4711` and press Return. Expected: the tool returns
      `"4711"`, and neither `grep -c 4711 ~/Library/Logs/Browxai/*.log` nor
      the menu's `Status:` line shows it. Repeat and press Escape with text
      typed. Expected: the tool returns the `operator-aborted` error and no
      value.
    - Confirm and choose. Call `await_human` with `kind: "confirm"`, then
      `kind: "choose"` with 3 choices, then with 10. Expected: No is the
      default and Yes returns `true`; three numbered buttons after Cancel,
      each choice listed in full in the text; ten choices in a numbered pop-up
      menu that starts on `Pick an option`, with Cancel (default) and Choose.
      Choose is disabled until an option is picked and returns its index.
      Escape aborts each.
    - An off-allowlist navigation. Have the agent `navigate` to
      `https://example.org/`. Expected: "Allow a page off the allowed
      sites?", `Tool: navigate`, the URL (no query) on the "unverified"
      line, "Allow covers this one request.", Deny the default, and no
      Touch ID on Allow. Allow: the page loads. Navigate to
      `https://example.net/` and press Escape: the tool refuses with
      `human-declined`. Navigate to `https://example.org/` again: it asks
      again (no grant was made).
    - Page prompts. With `set_permission_policy` at `mode: "ask-human"`, load
      a page that asks for the camera with `getUserMedia`. Expected: "Allow a
      site permission?" with the origin. Deny keeps the camera off.
    - Time out an `await_human`. Call it with `timeoutMs: 20000` and leave the
      alert alone. Expected: at 20 seconds it closes by itself, the tool
      reports it timed out, and the `Status:` line reads "A question from an
      agent expired."
    - A desktop open still works. Repeat step 18's Approve with Touch ID, then
      one more open left for about 85 seconds before Allow. Expected: both
      sessions open.
    - Hostile text. Have the agent call `await_human` with `kind: "confirm"`
      and a prompt holding a U+202E right-to-left override, a line break and
      `Tool: approve_actions`. Expected: one quoted line, no reversed text,
      no extra `Tool:` line, and the title unchanged.

## Unverified in S2

- Live GUI launch and interactive menu clicks (`Start`/`Stop`/`Restart` daemon,
  `Start at login`, `Start helper`, `Allow Accessibility and Screen Recording`,
  System Settings deep links) on a signed, notarized `Browxai.app`.
- Live `requestPermissions` call from signed `browxai-launcher`
  (`.launcherStatus`) to signed `browxai-desktop-helper`.
- Live confirmation that `launchctl kill SIGTERM` keeps the `SMAppService`
  login item registered and stopped without a `KeepAlive` restart loop.
- Step 2's fresh-install `Start`: that `SMAppService.register()` on a clean
  account loads and starts the agent, that the following `kickstart` and the
  status probe see it, the approval-denied path, and what unregister does to a
  running daemon. The plan and every branch pass the local self-check with
  fake seams only.
- macOS 12 runtime fallback behavior (compiled at `-target arm64-apple-macos12.0`
  and `-target x86_64-apple-macos12.0` only).
- All of step 11: the `--managed` helper staying up, the daemon's on-demand
  start through LaunchServices and its TCC identity, the Stop marker exit, and
  launchd `KeepAlive` on the helper agent (which nothing registers yet).
- All of step 14: the helper's human-first refusal before a window raise, and
  which TextEdit controls list `AXPress` (the helper builds and the pure
  classification passes the local self-check; neither has run on a Mac).
- All of step 15: the Updates section, the Overview hint and the popover line
  on screen, a real request to GitHub, offline behavior and the toggle write
  through the app. The status line, button, toggle and hint models and the
  toggle write against a temp home pass the local self-check; the views and
  the runner have only been type-checked.
- All of step 17: the release notes box on screen, its scrolling, selection
  and copy, that a URL inside it opens nothing, that its scroll position
  survives a refresh, and Open release page opening the browser. The
  sanitizing, the caps, the empty and shortened notes and the button rule
  pass the local self-check; the view has only been type-checked.
- All of step 18: the app hosting the operator channel on a signed build. The
  bundled node passing the Developer ID requirement, the path the audit token
  gives for node after `execve` under launchd, `LOCAL_PEERTOKEN` on a real
  peer, the alert in front of Arc, Touch ID on Allow, the daemon restart on a
  token change and the full `open_session` round trip have not run. The
  handoff decision, the restart rules, the alert text and flow, and the host
  with a fake daemon on a real socket pass the local self-check; the NSAlert
  presenter and the LaunchServices name lookup have only been type-checked.
- All of step 19: every other prompt kind on screen. The pop-up menu and the
  text field in an NSAlert, Return and Escape with each, `initialFirstResponder`,
  `abortModal` with an accessory up, and the field cleared after a read have
  not run. The text, buttons, answers, sanitizing, authentication rule and the
  flow for every kind and scope, and the host with a fake daemon sending each
  kind on a real socket, pass the local self-check; the presenter has only been
  type-checked.
