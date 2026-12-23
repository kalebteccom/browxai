// The English CLI catalog (RFC 0024 section 6.4). Flat, stable keys; named
// placeholders only. English is the fallback for every other language, so every
// key starts here. `catalog-es.ts` must hold the same keys with the same
// placeholders; the type and test/architecture/i18n-catalog-lint.test.ts both
// check it.
//
// Key families:
//   ui.*         the output layer's own words (banner tagline, status words)
//   doctor.*     finding titles and bodies named by src/doctor/findings.json,
//                its `doctor.fix.*` instructions, and the doctor's summary lines
//   menu.*       the no-argument menu
//   setup.*      the setup wizard
//   prompt.*     CLI answer hints plus desktop app, scope, and human prompts
//   updates.*    the app Settings pane's Updates section: check states, advice and release notes
//   settings.*   desktop app Settings lists, capability, and web page sheets
//   agent.*      agent-visible desktop refusal and warning text
//   errors.*     first-run error texts
//   init.*       `browxai init` lines
//   runtime.*    `browxai runtime install` lines
//   detail.*     labelled paths, printed only with --verbose
//   installer.*  the Linux installer's lines, kept in step with this catalog
//
// Keys no code reads yet are listed in src/i18n/catalog-pending.json with the
// slice that will read them.

import { DESKTOP_EN } from "./catalog-desktop-en.js";

export const EN = {
  "ui.banner.tagline": "Drives web pages and native apps for AI agents.",
  "ui.status.ok": "ok",
  "ui.status.warn": "warn",
  "ui.status.fail": "fail",
  "ui.next": "next:",

  "doctor.install.node-too-old.title": "Node is too old",
  "doctor.install.node-too-old.body": "browxai needs Node 22 or later.",
  "doctor.install.incomplete.title": "The install is incomplete",
  "doctor.install.incomplete.body": "Some browxai files are missing, so it can't start.",
  "doctor.install.app-signature-invalid.title": "Browxai isn't signed as expected",
  "doctor.install.app-signature-invalid.body":
    "This copy of Browxai failed its signature check. Download it again from the official page.",
  "doctor.install.app-not-in-applications.title": "Browxai isn't in Applications",
  "doctor.install.app-not-in-applications.body":
    "Browxai is running from a download or temporary folder. Move it to Applications so it keeps working after a restart.",
  "doctor.command.not-on-path.title": "browxai isn't on your PATH",
  "doctor.command.not-on-path.body":
    "Typing browxai in a new terminal won't find this install yet.",
  "doctor.command.shadowed.title": "Another browxai comes first",
  "doctor.command.shadowed.body":
    "Typing browxai runs a different install, so this one never starts.",
  "doctor.service.not-registered.title": "The background service is off",
  "doctor.service.not-registered.body":
    "Browxai's background service isn't turned on, so your AI tools can't reach it.",
  "doctor.service.needs-approval.title": "The background service needs your approval",
  "doctor.service.needs-approval.body": "macOS is waiting for you to allow Browxai in Login Items.",
  "doctor.service.not-running.title": "The background service isn't running",
  "doctor.service.not-running.body": "The service is turned on but has stopped.",
  "doctor.service.not-answering.title": "The background service isn't responding",
  "doctor.service.not-answering.body": "The service is running but didn't answer within 5 seconds.",
  "doctor.helper.not-running.title": "The desktop helper isn't running",
  "doctor.helper.not-running.body":
    "Desktop apps are on, but the helper that drives them doesn't respond.",
  "doctor.permission.accessibility-missing.title": "Accessibility permission is missing",
  "doctor.permission.accessibility-missing.body":
    "Browxai Desktop Helper needs Accessibility to use desktop apps for you.",
  "doctor.permission.screen-recording-missing.title": "Screen Recording permission is missing",
  "doctor.permission.screen-recording-missing.body":
    "Browxai Desktop Helper needs Screen Recording to see desktop apps.",
  "doctor.permission.screen-recording-relaunch.title": "Screen Recording needs a restart",
  "doctor.permission.screen-recording-relaunch.body":
    "You allowed Screen Recording. The helper sees it after it restarts.",
  "doctor.approvals.channel-failed.title": "Approvals aren't available",
  "doctor.approvals.channel-failed.body":
    "Browxai couldn't open the channel it uses to ask you before an action.",
  "doctor.approvals.another-copy.title": "Another copy of Browxai is running",
  "doctor.approvals.another-copy.body":
    "Only one copy can ask you for approvals. Quit the other one.",
  "doctor.approvals.unsigned-build.title": "This copy can't ask for approvals",
  "doctor.approvals.unsigned-build.body":
    "Approvals need the signed Browxai app, and this copy isn't signed.",
  "doctor.approvals.token-unreadable.title": "Approvals can't start",
  "doctor.approvals.token-unreadable.body":
    "A file approvals depend on is missing or has the wrong permissions. Restarting Browxai creates it again.",
  "doctor.owner-auth.unavailable.title": "Touch ID and password checks are unavailable",
  "doctor.owner-auth.unavailable.body":
    "This computer can't confirm it's you, so answers that need Touch ID or your password won't work. Set a login password.",
  "doctor.client.none-connected.title": "No AI tool connected yet",
  "doctor.client.none-connected.body": "Connect one so it can use browxai.",
  "doctor.client.entry-stale.title": "An AI tool's entry is out of date",
  "doctor.client.entry-stale.body":
    "One of your AI tools points at a browxai that no longer exists.",
  "doctor.client.entry-own-server.title": "An AI tool starts its own browxai",
  "doctor.client.entry-own-server.body":
    "Switch it to the Browxai service so it uses the app's settings and approvals.",
  "doctor.consent.pending.title": "Review what agents may do",
  "doctor.consent.pending.body": "Confirm which actions agents can take with browxai.",
  "doctor.settings.file-invalid.title": "Settings couldn't be read",
  "doctor.settings.file-invalid.body":
    "Browxai started with safe defaults because its settings file isn't valid.",
  "doctor.settings.saved-list-narrows.title": "A saved list turns capabilities off",
  "doctor.settings.saved-list-narrows.body":
    "A saved capability list is narrower than your setup allows, so some capabilities stay off.",
  "doctor.browser.unavailable.title": "No browser found",
  "doctor.browser.unavailable.body": "browxai needs Chrome or its own Chromium to open pages.",
  "doctor.workspace.not-writable.title": "The workspace isn't writable",
  "doctor.workspace.not-writable.body": "browxai can't save files in its workspace folder.",
  "doctor.desktop.no-apps-listed.title": "No apps added yet",
  "doctor.desktop.no-apps-listed.body": "Add one to let agents use it.",
  "doctor.desktop.linux-atspi-off.title": "Desktop accessibility is off",
  "doctor.desktop.linux-atspi-off.body":
    "browxai drives Linux desktop apps through AT-SPI2, and this session doesn't offer it.",
  "doctor.credentials.provider-missing.title": "Password manager tool not found",
  "doctor.credentials.provider-missing.body":
    "Credentials are on, but the password manager's command line tool isn't installed.",
  "doctor.windows.long-paths-disabled.title": "Windows long paths are off",
  "doctor.windows.long-paths-disabled.body":
    "The workspace path is long or deep, and Windows LongPathsEnabled is off, so nested files can fail to save.",
  "doctor.windows.powershell-policy.title": "PowerShell blocks the browxai script",
  "doctor.windows.powershell-policy.body":
    "The PowerShell execution policy blocks the browxai.ps1 launcher that npm installs.",
  "doctor.windows.path-shim-missing.title": "browxai.cmd isn't on your PATH",
  "doctor.windows.path-shim-missing.body":
    "No folder on your PATH holds browxai.cmd, so the browxai command won't run in a new terminal.",
  "doctor.windows.not-interactive-session.title": "This session can't drive desktop apps",
  "doctor.windows.not-interactive-session.body":
    "This process runs over SSH, as a Windows service or in session 0, where windows-app can't reach the desktop.",
  "doctor.windows.onedrive-workspace.title": "The workspace is inside OneDrive",
  "doctor.windows.onedrive-workspace.body":
    "OneDrive sync can lock browser profile and state files, and it uploads session data to the cloud.",
  "doctor.windows.defender-quarantine-hint.title": "Windows Security may block the desktop helper",
  "doctor.windows.defender-quarantine-hint.body":
    "The Windows desktop helper is missing, blocked, or an unsigned development copy.",

  "doctor.fix.install-node": "Install Node 22 or later from nodejs.org, then run browxai again.",
  "doctor.fix.reinstall": "Install browxai again the same way you installed it the first time.",
  "doctor.fix.move-to-applications":
    "Quit Browxai, drag it into Applications, then open it from there.",
  "doctor.fix.command-shadowed":
    "Remove or rename the other browxai, or move this install's folder earlier on your PATH. Run browxai doctor --verbose to see which one runs.",
  "doctor.fix.open-app-advanced": "Open Browxai, then Settings, Advanced, to repair it.",
  "doctor.fix.reset-saved-list":
    "Ask your AI tool to run reset_config, or remove the saved capability list, then restart browxai.",
  "doctor.fix.install-chrome":
    "Install Google Chrome from google.com/chrome, then run browxai doctor again.",
  "doctor.fix.workspace-writable":
    "Make the workspace folder writable, or pick another one. Run browxai doctor --verbose to see where it is.",
  "doctor.fix.add-desktop-app":
    "Add the app to the desktop apps list. The desktop apps guide shows how.",
  "doctor.fix.enable-atspi":
    "Install at-spi2-core and dbus-daemon, and start the session accessibility bus.",
  "doctor.fix.install-credentials-provider":
    "Install the {provider} command line tool, or turn credentials off.",
  "doctor.fix.windows-enable-long-paths":
    "Turn on LongPathsEnabled in the Windows FileSystem settings, or move the workspace to a shorter folder.",
  "doctor.fix.windows-powershell-policy":
    "Run Set-ExecutionPolicy -Scope CurrentUser RemoteSigned in PowerShell, or run browxai.cmd.",
  "doctor.fix.windows-add-path-shim":
    "Add the npm global folder to your user PATH in Windows Environment Variables, then open a new terminal.",
  "doctor.fix.windows-interactive-session":
    "Run browxai from an unlocked console or Remote Desktop session to use windows-app.",
  "doctor.fix.windows-move-workspace-off-onedrive":
    "Move the browxai workspace and browser profile to a local folder outside OneDrive.",
  "doctor.fix.windows-defender-quarantine":
    "Check Protection history in Windows Security for a quarantined helper, or install a signed release helper.",

  "doctor.lead.not-set-up": "browxai isn't set up yet. Run {command}.",
  "doctor.first-run.row": "Not set up yet",
  "doctor.all-good": "All good.",
  "doctor.attention.one": "{count} thing needs attention",
  "doctor.attention.other": "{count} things need attention",
  "doctor.fix-run.confirm": "Fix this now?",
  "doctor.fix-run.done": "Fixed",
  "doctor.fix-run.failed": "Couldn't fix it. Run browxai doctor --verbose for details.",
  "doctor.fix-run.no-terminal": "Run browxai doctor --fix in a terminal, or pass a finding code.",
  "doctor.fix-run.unknown-code": "Unknown finding code: {code}.",
  "doctor.fix-run.not-needed": "Nothing to fix for {code}.",
  "doctor.fix-run.not-auto": "This finding can't be fixed automatically. Next: {fix}",
  "doctor.fix-run.nothing": "No fixable findings on this machine.",
  "doctor.fix-run.skipped": "Skipped.",
  "doctor.fix-run.confirm-write": "Update the entry for {client}?",
  "doctor.fix-run.confirm-replace": "Replace the existing browxai link with this install?",
  "doctor.fix-run.export-path": "Add this line to your shell to run browxai by name: {line}",
  "doctor.fix-run.hash-refresh":
    "Run hash -r in open shells so they pick up the updated browxai command.",
  "doctor.fix-run.confirm-required":
    "This fix updates a file and needs confirmation in a terminal.",
  "doctor.fix-run.file-changed":
    "The config file changed while confirming, so nothing was written. Run browxai doctor --fix again.",

  "menu.setup": "Set up browxai",
  "menu.check": "Check this machine",
  "menu.serve": "Start the MCP server here",
  "menu.help": "Help",
  "menu.quit": "Quit",
  "menu.choose": "Choose an option. Enter picks {default}.",
  "menu.setup-unavailable":
    "Guided setup isn't in this version of browxai yet. Run browxai doctor to check this machine.",

  "prompt.yes-no.default-yes": "[Y/n]",
  "prompt.yes-no.default-no": "[y/N]",
  "prompt.yes-letter": "y",
  "prompt.no-letter": "n",

  "setup.nav.hint": "Enter takes the default, b goes back, q leaves.",
  "setup.step.done": "Done",
  "setup.step.skip": "Skip for now",
  "setup.step.done-in-cli": "Done in the command line on {date}",
  "setup.step.done-in-app": "Done in the Browxai app",
  "setup.step.retry-or-skip":
    "Press Enter to check again, s to skip for now, b to go back, q to leave.",
  "setup.paused": "Setup paused. Run {command} to continue.",
  "setup.resumed": "Picked up at step {step}. Steps 1 to {last} are done.",
  "setup.no-terminal": "Run {command} in a terminal, or add --yes.",
  "setup.record.write-failed": "Could not save setup progress. Continuing without saving.",
  "setup.welcome.language": "Language: English. Change it with --lang es.",
  "setup.device.title": "Personal computer or server",
  "setup.device.question": "Is this your own computer, or a server or VM?",
  "setup.device.personal": "Personal computer",
  "setup.device.server": "Server or VM",
  "setup.app-offer.title": "Install the Mac app",
  "setup.app-offer.why":
    "The Browxai app runs browxai in the background and asks you before some actions.",
  "setup.app-offer.open": "Open Browxai to finish setting up.",
  "setup.app-offer.install-confirm": "Install Browxai with Homebrew?",
  "setup.app-offer.install-failed":
    "Homebrew install didn't finish. Continuing in the command line.",
  "setup.app-offer.download-confirm": "Open the Browxai download page?",
  "setup.app-offer.download": "Opening the download page.",
  "setup.app-offer.continue-cli": "Continue in the command line",
  "setup.service.title": "Background server",
  "setup.service.started": "The background server is running",
  "setup.service.start-confirm": "Start the background server now?",
  "setup.service.needs-approval":
    "Allow Browxai in System Settings, Login Items, then press Enter.",
  "setup.command.title": "Command on your PATH",
  "setup.command.ok": "browxai runs in this terminal",
  "setup.command.paste": "Paste this line into this terminal: {line}",
  "setup.command.profile-offer": "Add it to your shell profile too?",
  "setup.command.profile-added": "Added the PATH line to your shell profile.",
  "setup.command.replace-confirm": "Replace the older browxai install with this one?",
  "setup.command.shadowed": "Another browxai comes first on your PATH. Nothing was changed.",
  "setup.command.installer-hint":
    "For a permanent server install, inspect the official Linux installer at {url} or see {docs}.",
  "setup.browser.title": "Browser",
  "setup.browser.found": "Chrome is installed",
  "setup.browser.missing": "Chrome isn't installed",
  "setup.browser.missing-next": "install Chrome, then press Enter",
  "setup.clients.title": "Connect your AI tools",
  "setup.clients.pick": "Type the numbers of the tools to connect, separated by spaces.",
  "setup.clients.none-found": "No AI tools found yet.",
  "setup.clients.write-confirm": "Write these entries?",
  "setup.clients.show-changes": "Show changes?",
  "setup.clients.connected": "{client} is connected",
  "setup.consent.title": "What agents may do",
  "setup.consent.defaults":
    "By default, agents can read pages, navigate, click and type, and ask you for help.",
  "setup.consent.confirm": "Continue with these defaults?",
  "setup.consent.widen": "To allow more, see the capabilities guide.",
  "setup.consent.confirmations": "Actions that need your confirmation keep asking you here.",
  "setup.permissions.title": "Desktop permissions",
  "setup.permissions.macos-terminal":
    "Allow your terminal in System Settings, Privacy and Security, for Accessibility and Screen Recording.",
  "setup.permissions.macos-app": "The Browxai app keeps these permissions across updates.",
  "setup.check.title": "Check",
  "setup.check.ok": "Everything looks ready.",
  "setup.done.title": "Done",
  "setup.done.all-set": "You're all set.",
  "setup.done.almost": "Almost there. Still open:",
  "setup.done.next": "Try next:",

  "errors.not-running": "Browxai isn't running yet. Open Browxai to finish setting it up.",
  "errors.app-not-running":
    "Browxai isn't running. Open Browxai and start the background service. ({code})",
  "errors.bridge.no-daemon": "No browxai server answered. Start one with {command}. ({code})",
  "errors.shell.no-socket":
    "No browxai server is connected. Start one with browxai serve --socket <path>, then pass --socket <path>. ({code})",
  "errors.shell.using-app-socket": "Using the Browxai app service.",
  "errors.shell.socket-missing":
    "No browxai server is listening there. Start one with {command}. ({code})",
  "errors.shell.socket-refused":
    "The browxai server stopped answering there. Start it again with {command}. ({code})",
  "errors.shell.connect-failed":
    "Could not connect to the browxai server. Run browxai doctor to check it. ({code})",
  "errors.socket.unsafe":
    "Refused to connect to the browxai server because its socket failed the safety check. Run browxai doctor --verbose for details. ({code})",
  "errors.tools.no-socket":
    "No server connected, so this lists every tool in this install. Pass --socket <path> to ask a running server.",
  "errors.tools.local-fallback": "Showing every tool in this install.",

  "doctor.path-hidden": "(path shown with --verbose)",
  "doctor.macos-app.no-daemon":
    "The Browxai service doesn't answer, so an AI tool set up with browxai bridge has no server. Open Browxai and start the service, or run browxai doctor --verbose to see how to check it.",
  "doctor.summary.connect": "To add browxai to Claude Code: claude mcp add browxai -- {command}",
  "doctor.summary.other-client":
    "For another client, run {init} or see {url}. Every row: browxai doctor --verbose.",
  "init.entries.short":
    "browxai on your PATH is this install, so the entries run it by name. Claude Desktop and Cursor don't see your PATH, so their entries name it by its full path.",
  "init.entries.launcher":
    "browxai runs from a runtime, so the entries name its launcher. They start the version current names and follow browxai runtime update with no edit.",
  "init.entries.npx-cache":
    "The snippet points inside the npx cache, which npm can delete. Run npm install -g browxai, then run browxai init again so the entry stays put.",
  "runtime.install.start": "setting up the runtime",
  "runtime.install.no-npm":
    "This Node has no npm next to it. Install Node with npm, then run this again.",
  "runtime.install.entries":
    "Client entries name the runtime's launcher, so they follow updates with no edit.",
  "runtime.link.already": "{link} already runs this runtime's launcher",
  "runtime.link.created": "created {dir}",
  "runtime.link.linked": "linked {link} to this runtime's launcher",
  "runtime.link.failed":
    "no link was made at {link} ({code}). Run browxai runtime install --verbose to see the launcher's full path.",
  "runtime.link.exists":
    "{link} exists and isn't this runtime's link, so it was left alone and no link was made. Remove it and run install --link again.",
  "runtime.link.not-on-path": "{dir} isn't on your PATH. Add it to run browxai by name.",
  "runtime.link.shadowed":
    "another browxai comes earlier on your PATH, so a shell runs it. Client entries name the launcher by its full path and are not affected.",
  "detail.install": "This install: {path}",
  "detail.launcher": "Launcher: {path}",
  "detail.node": "Node: {path}",
  "detail.runtime": "Runtime folder: {path}",
  "detail.location": "Location: {path}",

  "installer.unsupported":
    "Browxai installs on Linux for x64 and arm64. This machine is something else.",
  "installer.macos":
    "On a Mac, install the Browxai app, or run brew install --cask kalebteccom/tap/browxai.",
  "installer.ci": "This installer is for people at a terminal. In CI, install the npm package.",
  "installer.already-installed": "browxai {version} is already installed.",
  "installer.checksum-mismatch": "The download doesn't match its SHA-256. Nothing was installed.",
  "installer.provenance-verified": "Provenance verified",
  "installer.provenance-unchecked":
    "Provenance not checked: no verifier is installed. Only the SHA-256 matched.",
  "installer.path-line": "Add this line to your shell profile: {line}",
  "installer.step.check": "Check this machine",
  "installer.step.download": "Download browxai {version}",
  "installer.step.verify": "Verify the download",
  "installer.step.install": "Install browxai",
  "installer.step.link": "Command on your PATH",
  "installer.bad-version": "Version must look like 1.2.3.",
  "installer.bad-option": "Unknown option: {option}",
  "installer.no-home": "HOME must be an absolute directory.",
  "installer.home-not-owned": "HOME must be an existing directory owned by you.",
  "installer.root": "Do not run this installer as root. In a container, install with npm instead.",
  "installer.unsafe-path": "Install paths contain characters the installer refuses for safety.",
  "installer.install-dir-unsafe":
    "The install directory or a parent directory is not safely owned by you. Nothing was installed.",
  "installer.no-downloader": "Need curl to download browxai.",
  "installer.no-sha256-tool":
    "Need sha256sum or shasum to verify the download. Nothing was installed.",
  "installer.download-failed": "Could not download {name}.",
  "installer.untrusted-host": "Download redirected to an unlisted address. Nothing was installed.",
  "installer.checksum-ok": "SHA-256 matched",
  "installer.checksum-unpinned":
    "No embedded SHA-256 is set in this script. The checksum comes from the same release page and is not independently pinned.",
  "installer.checksum-version-unpinned":
    "Installing a chosen version: the checksum comes from the same release page and is not independently pinned.",
  "installer.provenance-unauthenticated":
    "Provenance not checked: could not confirm gh sign-in. Only the SHA-256 matched.",
  "installer.provenance-gh-too-old": "gh is too old to check provenance. Only the SHA-256 matched.",
  "installer.provenance-gh-too-old-stop":
    "gh is too old to check provenance and no embedded SHA-256 is pinned. Nothing was installed.",
  "installer.provenance-failed": "Provenance verification failed. Nothing was installed.",
  "installer.archive-unsafe": "The archive holds an unsafe path. Nothing was installed.",
  "installer.archive-invalid":
    "The downloaded archive could not be unpacked. Nothing was installed.",
  "installer.node-missing": "browxai needs Node 22 or later. Install Node 22 first.",
  "installer.node-library-atomic":
    "The bundled Node needs libatomic.so.1, which this machine lacks. Install libatomic1 on Debian or Ubuntu, or libatomic on Fedora or RHEL, then run this installer again. Nothing was installed.",
  "installer.node-library-missing":
    "The bundled Node needs the system library {library}, which this machine lacks. Install the package that provides it, then run this installer again. Nothing was installed.",
  "installer.node-wont-start":
    "The bundled Node does not start on this machine. It needs a glibc based Linux (glibc 2.28 or later), so Alpine is not supported. Nothing was installed.",
  "installer.existing-non-browxai":
    "A path browxai needs already exists and was not created by browxai. Nothing was changed.",
  "installer.installed": "Installed browxai {version} in {dir}",
  "installer.upgraded": "Upgraded browxai from {old} to {version} in {dir}",
  "installer.link-ok": "Linked browxai in {dir}",
  "installer.link-already": "browxai is already linked in {dir}",
  "installer.link-replaced": "Updated the browxai link in {dir}",
  "installer.link-hash-hint": "Run hash -r if this shell cached the older browxai.",
  "installer.link-shadowed": "Another browxai already exists in {dir}. Nothing was overwritten.",
  "installer.link-dir-unsafe":
    "The command link directory is not safely writable. Nothing was installed.",
  "installer.link-failed-installed":
    "Installed browxai {version} in {dir}, but could not create the command link.",
  "installer.link-none": "No safe writable directory was found on PATH.",
  "installer.profile-offer": "Append this line to {file}?",
  "installer.profile-added": "Added the PATH line to {file}",
  "installer.dry-run.note": "Dry run: nothing was downloaded or written.",
  "installer.dry-run.plan": "Would install browxai {version} into {dir}",
  "installer.dry-run.upgrade": "Would upgrade browxai from {old} to {version} in {dir}",
  "installer.dry-run.link": "Would link browxai into {dir}",
  "installer.dry-run.replace": "Would replace the existing browxai link in {dir}",
  "installer.next-step": "Run {command}",

  "wizard.example.window-title": "Example approval prompt",
  "wizard.example.badge": "Example",
  "wizard.example.note": "Example only. Nothing is sent or recorded.",
  "wizard.example.close": "Close example",
  "wizard.consent.settings-changed":
    "The Browxai settings file changed while you were reviewing this step. Nothing was changed. Try again.",
  "wizard.consent.cannot-update":
    "The Browxai settings file cannot be updated safely. Nothing was changed.",
  "wizard.consent.cannot-check":
    "The proposed Browxai settings could not be checked. Nothing was changed.",
  "wizard.consent.invalid-value":
    "The proposed Browxai settings contain an invalid value. Nothing was changed.",
  "wizard.consent.cancelled": "Nothing was changed.",
  "wizard.consent.desktop-still-off":
    "Desktop apps are still off for Browxai. Check your saved settings and try again.",
  "wizard.consent.desktop-still-on":
    "Desktop apps are still on for Browxai. Check your saved settings and try again.",
  "wizard.consent.confirm-on.title": "Turn on desktop apps?",
  "wizard.consent.confirm-on.body":
    "Agents connected to Browxai will be able to ask to read or control Mac apps you allow. Browxai still asks before opening an app, and the next step guides you through Accessibility and Screen Recording.",
  "wizard.consent.confirm-on.confirm": "Turn on",
  "wizard.consent.confirm-off.title": "Turn off desktop apps?",
  "wizard.consent.confirm-off.body":
    "Agents connected to Browxai will only drive browsers until you turn desktop apps back on.",
  "wizard.consent.confirm-off.confirm": "Turn off",
  "wizard.consent.confirm.cancel": "Cancel",
  "wizard.permissions.restart-unmanaged":
    "Browxai could not restart the desktop helper because it was started outside the app. Quit that copy, then start it from Browxai.",
  "wizard.permissions.stop-failed": "Could not stop the desktop helper right now. Try again.",
  "wizard.permissions.helper-not-running": "Desktop helper is not running yet. Start it first.",
  "wizard.permissions.request-failed": "Permission request failed: {reason}",
  "wizard.permissions.accessibility-allowed": "Accessibility allowed",
  "wizard.permissions.accessibility-prompted":
    "Prompt sent for Accessibility. Finish granting it in System Settings.",
  "wizard.permissions.screen-recording-allowed": "Screen Recording allowed",
  "wizard.permissions.screen-recording-prompted":
    "Prompt sent for Screen Recording. Finish granting it in System Settings.",
  "wizard.command.move-to-applications":
    "Move Browxai.app to Applications before installing the command line tool.",
  "wizard.command.signed-required":
    "Only the signed Browxai.app can install the command line tool.",
  "wizard.command.untrusted-app-folder":
    "Browxai.app is in a folder other users can change, so the command was not installed.",
  "wizard.command.cannot-install-copy":
    "This copy of Browxai.app cannot install the command line tool.",
  "wizard.command.install-failed": "The command line tool could not be installed.",
  "wizard.command.shadowed":
    "Another browxai already sits in that folder, so Browxai left it alone.",
  "wizard.command.folder-changed": "The target folder changed while installing. Try again.",
  "wizard.command.folder-unsafe":
    "That folder is not safe to write right now, so Browxai left it alone.",
  "wizard.command.folder-failed": "The command line tool could not be installed in that folder.",
  "wizard.command.installed": "Installed browxai {location}.",
  "wizard.command.replaced":
    "Replaced the old browxai link {location}. If an open terminal still runs the old copy, run hash -r.",
  "wizard.command.already-installed": "browxai is already installed {location}.",
  "wizard.command.paste-export-hint":
    "Paste the export line above in Terminal to use it right away.",
  "wizard.command.record-failed":
    "Browxai could not update its uninstall record, so automatic removal later may skip this link.",
  "wizard.command.replace-confirm.title": "Replace the old link?",
  "wizard.command.replace-confirm.body":
    "Browxai can replace the old link so it points to this app instead.",
  "wizard.command.replace-confirm.confirm": "Replace the old link",
  "wizard.command.installing": "Installing...",

  // App wizard step chrome, badges, navigation, and resume banner (RFC 0024 S16)
  "wizard.window.title": "Set up Browxai",
  "wizard.loading": "Checking Browxai...",
  "wizard.badge.optional": "Optional",
  "wizard.action.copy": "Copy",
  "wizard.action.copied": "Copied to the clipboard",
  "wizard.step.welcome": "Welcome",
  "wizard.step.service": "Background service",
  "wizard.step.clients": "Connect your AI tool",
  "wizard.step.consent": "What agents may do",
  "wizard.step.permissions": "Desktop permissions",
  "wizard.step.command": "Command line tool",
  "wizard.step.done": "Done",
  "wizard.language.system": "Follow system",
  "wizard.language.english": "English",
  "wizard.language.spanish": "Español",
  "wizard.welcome.title": "Welcome to Browxai",
  "wizard.welcome.summary":
    "Browxai lets your AI tools use a browser, and with permission, the apps on this Mac.",
  "wizard.welcome.update-card-title": "Automatic update checks",
  "wizard.welcome.update-disclosure":
    "Browxai asks GitHub once a day whether a newer version exists and sends nothing about you. You can turn this off in Settings.",
  "wizard.welcome.language-label": "Language",
  "wizard.service.card-title": "Browxai service",
  "wizard.service.status.running": "Running",
  "wizard.service.detail.running": "The background service is running and ready for your AI tools.",
  "wizard.service.status.needs-approval": "Needs your approval",
  "wizard.service.detail.needs-approval":
    "macOS asks you to allow Browxai in Login Items so the background service can start.",
  "wizard.service.action.open-login-items": "Open Login Items",
  "wizard.service.status.not-responding": "Not responding",
  "wizard.service.detail.not-responding":
    "The background service is running but did not answer yet.",
  "wizard.service.action.restart": "Restart",
  "wizard.service.action.restarting": "Restarting...",
  "wizard.service.status.not-running": "Not running",
  "wizard.service.status.starting": "Starting...",
  "wizard.service.detail.not-running":
    "Start the background service so your AI tools can connect to Browxai.",
  "wizard.service.action.start": "Start",
  "wizard.service.polling-note": "Checking automatically until the service is ready.",
  "wizard.clients.intro":
    "Connect Browxai to an AI tool installed on this Mac, or copy a command below. Nothing changes until you confirm.",
  "wizard.clients.terminal-commands": "Terminal commands",
  "wizard.clients.snippet.run-once": "Run this once in Terminal.",
  "wizard.consent.defaults-title": "Browser automation (on by default)",
  "wizard.consent.defaults-summary":
    "By default, agents can read pages, navigate, click and type, and ask you for help.",
  "wizard.consent.desktop-title": "Desktop apps",
  "wizard.consent.desktop-subtitle":
    "Let agents read and control Mac apps you allow. Turning this on asks you to confirm and opens Desktop permissions next.",
  "wizard.consent.approvals-title": "Approvals",
  "wizard.consent.approvals-line-1":
    "Browxai asks you before an agent opens a desktop app or takes a sensitive action.",
  "wizard.consent.approvals-line-2":
    "Some answers and settings ask for Touch ID, Apple Watch, or your Mac password.",
  "wizard.consent.show-example": "Show an example",
  "wizard.consent.save-failed": "The settings change could not be saved. Nothing was changed.",
  "wizard.example.sample-session": "Example assistant",
  "wizard.example.sample-summary": "Open Notes to read your meeting checklist",
  "wizard.example.sample-app": "Notes",
  "wizard.permissions.summary":
    'macOS prompts name "Browxai Desktop Helper". Allow each permission below.',
  "wizard.permissions.helper-note": 'The macOS prompt names "Browxai Desktop Helper".',
  "wizard.permissions.accessibility": "Accessibility",
  "wizard.permissions.screen-recording": "Screen Recording",
  "wizard.permissions.status.helper-not-running": "Helper not running",
  "wizard.permissions.action.start-helper": "Start helper",
  "wizard.permissions.status.allowed": "Allowed",
  "wizard.permissions.status.needs-relaunch": "Needs helper restart",
  "wizard.permissions.relaunch-hint":
    "You allowed Screen Recording. Restart Browxai Desktop Helper so it takes effect.",
  "wizard.permissions.action.restart-helper": "Restart helper",
  "wizard.permissions.status.denied": "Not allowed",
  "wizard.permissions.action.open-settings": "Open Settings",
  "wizard.permissions.status.not-asked": "Not allowed yet",
  "wizard.permissions.action.allow": "Allow",
  "wizard.permissions.action.asking": "Asking...",
  "wizard.permissions.screen-recording-denied-note":
    "If you already allowed Screen Recording in System Settings, restart Browxai Desktop Helper.",
  "wizard.permissions.polling-note":
    "This page updates automatically as you allow each permission.",
  "wizard.command.headline": "Use browxai in Terminal",
  "wizard.command.status.shadowed": "Another browxai comes first on your PATH.",
  "wizard.command.status.linked": "browxai runs in Terminal.",
  "wizard.command.status.not-linked": "Not installed yet.",
  "wizard.command.action.install": "Install",
  "wizard.command.dir.homebrew": "in your Homebrew folder",
  "wizard.command.dir.personal": "in your personal bin folder",
  "wizard.command.dir.local": "in your local bin folder",
  "wizard.command.dir.path": "in a folder on your PATH",
  "wizard.command.dir.on-path": "on your PATH",
  "wizard.command.old.app": "an older copy of Browxai.app",
  "wizard.command.old.runtime": "the Browxai command line runtime",
  "wizard.command.old.npm": "an npm install of browxai",
  "wizard.command.old.fallback": "another Browxai install",
  "wizard.command.post-replace-hint": "If an open terminal still runs the old copy, run hash -r.",
  "wizard.command.fallback-path-note": "This applies to new terminals.",
  "wizard.command.step.already-linked": "browxai is ready to run in Terminal ({location}).",
  "wizard.command.step.cask-managed": "Homebrew manages the browxai command for this install.",
  "wizard.command.step.link": "Adds the browxai command {location}.",
  "wizard.command.step.replace":
    "Replaces the browxai link {location} that points to {oldInstall}.",
  "wizard.command.step.replace-confirm-body":
    "The browxai link {location} currently points to {oldInstall}. Browxai can replace the old link so it points to this app instead. {hint}",
  "wizard.command.step.shadowed-file":
    "Another browxai file sits {location}, so Browxai left it alone.",
  "wizard.command.step.shadowed-foreign":
    "Another tool's browxai link sits {location}, so Browxai left it alone.",
  "wizard.command.step.shadowed-unsafe":
    "Another browxai sits {location}, which Browxai cannot change safely.",
  "wizard.command.step.shadowed-detail":
    "Remove or move that entry before installing the command line tool.",
  "wizard.command.step.no-safe-dir":
    "No folder on your PATH is safe to write. Install puts browxai in your personal bin folder.",
  "wizard.command.step.no-safe-dir-detail":
    "Paste this line in Terminal to run browxai right away.",
  "wizard.done.title.all-set": "You're all set",
  "wizard.done.title.almost-there": "Almost there",
  "wizard.done.subtitle.all-set": "Browxai is ready for your AI tools.",
  "wizard.done.subtitle.almost-there": "Finish the open items below to complete setup.",
  "wizard.done.open-item-body": "Finish this step to complete setup.",
  "wizard.done.open-item-action": "Go to {step}",
  "wizard.done.open-item-fix": "Fix",
  "wizard.done.review-setup": "Review setup",
  "wizard.done.finish": "Finish",
  "wizard.done.close": "Close",
  "wizard.footer.position": "Step {step} of {total}",
  "wizard.footer.back": "Back",
  "wizard.footer.get-started": "Get started",
  "wizard.footer.continue": "Continue",
  "wizard.footer.skip": "Skip for now",
  "wizard.footer.finish-later": "Finish later",
  "wizard.resume.banner": "Picked up at step {step}. Steps 1 to {last} are done.",

  // First-run state and popover labels (macOS app)
  "first-run.headline": "Finish setting up Browxai",
  "first-run.status.done": "Done",
  "first-run.status.done-in-cli": "Done in the command line",
  "first-run.status.done-in-cli-on": "Done in the command line on {date}",
  "first-run.status.done-in-app": "Done in the Browxai app",
  "first-run.status.not-set-up": "Not set up yet",
  "first-run.status.skipped": "Skipped for now",
  "first-run.status.needs-attention": "Needs attention",
  "first-run.approvals.before-start": "Approvals: ready when Browxai starts",
  "first-run.client.not-added": "Not added yet",
  "first-run.client.not-connected": "Not connected",
  "first-run.consent.desktop-on": "Desktop apps on",
  "first-run.consent.desktop-off": "Desktop apps off",
  "first-run.progress.step": "Finish setup (step {step} of {total})",
  "first-run.progress.plain": "Finish setup",
  "first-run.date.day-month": "{day} {month}",
  "first-run.month.1": "January",
  "first-run.month.2": "February",
  "first-run.month.3": "March",
  "first-run.month.4": "April",
  "first-run.month.5": "May",
  "first-run.month.6": "June",
  "first-run.month.7": "July",
  "first-run.month.8": "August",
  "first-run.month.9": "September",
  "first-run.month.10": "October",
  "first-run.month.11": "November",
  "first-run.month.12": "December",

  // Health pane and fix action labels (macOS app)
  "health.finding.fallback.title": "Browxai needs attention",
  "health.finding.fallback.body": "Check Details for the finding code.",
  "health.overview.finish-setup": "Finish setting up",
  "health.overview.all-good": "All good",
  "health.detail.code": "Code: {code}",
  "health.fix.download-app": "Download Browxai",
  "health.fix.move-to-applications": "Move to Applications",
  "health.fix.install-command-line-tool": "Install command line tool",
  "health.fix.show-command-installs": "Show command installs",
  "health.fix.service-turn-on": "Turn on",
  "health.fix.open-login-items": "Open Login Items",
  "health.fix.service-start": "Start",
  "health.fix.service-restart": "Restart",
  "health.fix.helper-start": "Start helper",
  "health.fix.helper-restart": "Restart helper",
  "health.fix.request-accessibility": "Allow",
  "health.fix.request-screen-recording": "Allow",
  "health.fix.app-restart": "Restart Browxai",
  "health.fix.show-other-copy": "Show other copy",
  "health.fix.open-touch-id-settings": "Open Touch ID and Password",
  "health.fix.connect-client": "Connect your AI tool",
  "health.fix.repair-client-entry": "Repair entry",
  "health.fix.use-service-entry": "Use the Browxai service",
  "health.fix.review-consent": "Review what agents may do",
  "health.fix.open-advanced": "Open Advanced",
  "health.fix.repair-saved-list": "Repair",
  "health.fix.open-chrome-download": "Install Chrome",
  "health.fix.open-storage": "Open Storage",
  "health.fix.open-desktop-apps": "Add an app",
  "health.fix.open-credentials": "Open Credentials",

  "approvals.pane.title": "Approvals",
  "approvals.pane.intro":
    "Choose which actions ask for your confirmation before an AI agent proceeds. Turning a check off lets agents act without asking.",
  "approvals.section.hooks": "Confirmation checks",
  "approvals.hook.navigate-off-allowlist.title": "Sites outside your allowed list",
  "approvals.hook.navigate-off-allowlist.desc":
    "Asks before navigating to a website that is not on your allowed list.",
  "approvals.hook.navigate-off-allowlist.off-risk":
    "Turning this off lets agents open websites outside your allowed list without asking.",
  "approvals.hook.byob-action.title": "Connected browser actions",
  "approvals.hook.byob-action.desc":
    "Asks before acting in a browser session you attached, where you may be signed in.",
  "approvals.hook.byob-action.off-risk":
    "Turning this off lets attached browser sessions act without asking you first.",
  "approvals.hook.native-device-app.title": "Phone apps off your list",
  "approvals.hook.native-device-app.desc":
    "Asks when an agent wants a phone app not on your allowed device apps list. When off, unlisted phone apps are refused with no prompt.",
  "approvals.hook.native-device-app.on-risk":
    "Turning this on changes unlisted phone apps from automatic refusal to an approval prompt.",
  "approvals.hook.native-desktop-app.title": "Mac apps that need your OK",
  "approvals.hook.native-desktop-app.desc":
    "Asks when an agent wants a Mac app that is not on your list of apps that open without asking. When off, those apps are refused with no prompt.",
  "approvals.hook.native-desktop-app.on-risk":
    "Turning this on changes Mac apps not on your list from automatic refusal to an approval prompt.",
  "approvals.hook.native-secret-type.title": "Typing saved passwords",
  "approvals.hook.native-secret-type.desc":
    "Asks before filling a saved password into a field on your Mac or phone.",
  "approvals.hook.native-secret-type.off-risk":
    "Turning this off lets agents fill saved passwords without asking you first.",
  "approvals.hook.file-download.title": "File downloads (reserved)",
  "approvals.hook.file-download.desc":
    "Reserved confirmation check for file downloads. Turning it on or off has no effect until tools check it.",
  "approvals.hook.file-download.off-risk":
    "Turning this off removes the reserved file download confirmation check from your saved settings.",
  "approvals.hook.file-upload.title": "File uploads (reserved)",
  "approvals.hook.file-upload.desc":
    "Reserved confirmation check for file uploads. Turning it on or off has no effect until tools check it.",
  "approvals.hook.file-upload.off-risk":
    "Turning this off removes the reserved file upload confirmation check from your saved settings.",
  "approvals.error.last-hook": "At least one confirmation check must stay on. Nothing was changed.",

  "sites.pane.title": "Sites",
  "sites.pane.intro":
    "Control which websites and URL schemes agents may navigate to. Blocked origins always take priority over allowed origins.",
  "sites.allowed.title": "Allowed origins",
  "sites.allowed.desc":
    "Websites agents may open without asking. Empty means any origin is allowed unless blocked.",
  "sites.allowed.empty": "No allowed origins set. Agents may visit any site that is not blocked.",
  "sites.allowed.add-button": "Add origin...",
  "sites.allowed.add-title": "Add allowed origin",
  "sites.allowed.add-body":
    "Enter an origin with scheme and host, such as https://example.com. Paths, queries, and credentials are not allowed.",
  "sites.allowed.placeholder": "https://example.com",
  "sites.allowed.widen-risk":
    "Adding allowed origins lets agents navigate to more websites without asking.",
  "sites.allowed.empty-widen-risk":
    "Clearing the allowed origins list removes the allowlist restriction, so agents may navigate to any website that is not blocked.",
  "sites.blocked.title": "Blocked origins",
  "sites.blocked.desc":
    "Websites agents are never allowed to open. Blocked origins always beat allowed origins.",
  "sites.blocked.empty": "No blocked origins set.",
  "sites.blocked.add-button": "Block origin...",
  "sites.blocked.add-title": "Add blocked origin",
  "sites.blocked.add-body":
    "Enter an origin to block, such as https://example.com. Paths, queries, and credentials are not allowed.",
  "sites.blocked.widen-risk":
    "Removing a blocked origin lets agents navigate to that website again.",
  "sites.schemes.title": "Extra URL schemes",
  "sites.schemes.desc":
    "Extra URL schemes navigate may open beyond standard web schemes. Restricted schemes like file and javascript always stay refused.",
  "sites.schemes.empty": "No extra URL schemes set. Only standard web schemes are allowed.",
  "sites.schemes.add-button": "Add scheme...",
  "sites.schemes.add-title": "Add extra URL scheme",
  "sites.schemes.add-body": "Enter a lowercase URL scheme name, such as mailto or custom-app.",
  "sites.schemes.placeholder": "mailto",
  "sites.schemes.widen-risk":
    "Adding an extra URL scheme lets agents trigger links handled by external apps or protocols.",
  "sites.button.remove": "Remove",
  "sites.button.add": "Add",
  "sites.validation.invalid-origin":
    "Enter a valid origin like https://example.com with no path, query, fragment, or credentials.",
  "sites.validation.userinfo": "Origins cannot include credentials or userinfo.",
  "sites.validation.invalid-scheme":
    "Enter a lowercase scheme starting with a letter (letters, digits, +, -, or .).",
  "sites.validation.gated-scheme": "That URL scheme is restricted and cannot be added here.",
  "sites.validation.duplicate": "That entry is already on the list.",
  "sites.validation.too-many": "This list has reached the maximum number of entries.",

  "diagnostics.pane.title": "Diagnostics",
  "diagnostics.pane.intro":
    "Manage how long session diagnostic logs are kept and open the Browxai service log file.",
  "diagnostics.retention.title": "Diagnostics retention",
  "diagnostics.retention.desc":
    "Days that diagnostic JSONL session folders are kept before cleanup. Use 0 to keep all diagnostic files.",
  "diagnostics.retention.keep-all": "Keep all (0 days)",
  "diagnostics.retention.days.one": "{count} day",
  "diagnostics.retention.days.other": "{count} days",
  "diagnostics.retention.change-button": "Change...",
  "diagnostics.retention.prompt-title": "Set diagnostics retention",
  "diagnostics.retention.prompt-body":
    "Enter the number of days to keep diagnostic session folders, or 0 to keep all files.",
  "diagnostics.retention.placeholder": "30",
  "diagnostics.retention.validation-invalid": "Enter a whole number of days (0 or higher).",
  "diagnostics.log.section": "Service log",
  "diagnostics.log.title": "Service log file",
  "diagnostics.log.desc":
    "Read-only path where the Browxai background service writes its log output.",
  "diagnostics.log.reveal-button": "Reveal in Finder",
  "diagnostics.log.copy-button": "Copy path",
  "diagnostics.log.copied": "Service log path copied.",
  "diagnostics.log.missing": "The service log file has not been created yet.",

  "tools.pane.title": "Tools",
  "tools.pane.intro":
    "Configure which tools MCP clients see, strict schema validation for extract, and enabled plugins.",
  "tools.section.listing": "Tool listing",
  "tools.profile.title": "Tool profile",
  "tools.profile.desc":
    "Choose how many tools are listed to MCP clients. Tools outside the profile stay callable by name.",
  "tools.profile.option.full": "Full (all tools)",
  "tools.profile.option.core": "Core (essential set + catalog)",
  "tools.profile.option.agy-compact": "Compact (short descriptions)",
  "tools.list.title": "Tool list mode",
  "tools.list.desc":
    "Choose whether to list only runnable tools or every registered tool, including disabled ones.",
  "tools.list.option.enabled": "Enabled tools only",
  "tools.list.option.all": "All registered tools",
  "tools.section.behavior": "Behavior",
  "tools.extract-strict.title": "Strict extract hint keys",
  "tools.extract-strict.desc": "Turn unknown extract source hint key warnings into refusals.",
  "tools.extract-strict.value.on": "On",
  "tools.extract-strict.value.off": "Off",
  "tools.plugins.title": "Enabled plugins",
  "tools.plugins.desc":
    "npm package names that saved configuration may load at service startup. Plugins run code inside the Browxai service.",
  "tools.plugins.empty": "No plugins enabled.",
  "tools.plugins.add-button": "Add plugin...",
  "tools.plugins.add-title": "Add enabled plugin",
  "tools.plugins.add-body":
    "Enter a lowercase npm package name to allow at startup, such as @acme/audit or acme-audit. Paths, URLs, and traversal segments are refused.",
  "tools.plugins.placeholder": "@acme/audit",
  "tools.plugins.widen-risk":
    "Each entry is an npm package whose code runs inside the Browxai service when the service starts.",
  "tools.plugins.workspace-note.generic":
    "Plugins declared in your workspace plugins.json file also load at service startup.",
  "tools.plugins.workspace-note.one":
    "{count} plugin declared in your workspace plugins.json file also loads at service startup.",
  "tools.plugins.workspace-note.other":
    "{count} plugins declared in your workspace plugins.json file also load at service startup.",
  "tools.plugins.inherited-item-tag": "{name} (from the launch environment)",
  "tools.plugins.inherited-carried-note":
    "Also saves {items} from the launch environment into Browxai settings.",
  "tools.button.add": "Add",
  "tools.button.remove": "Remove",
  "tools.validation.invalid-plugin":
    "Enter a valid lowercase npm package name, such as acme-audit or @acme/audit. Paths, URLs, and traversal segments are not allowed.",
  "tools.validation.duplicate": "That plugin is already on the list.",
  "tools.validation.too-many": "This list has reached the maximum number of entries.",

  "settings-write.source.file": "Browxai settings",
  "settings-write.source.env": "launch environment",
  "settings-write.source.default": "default",
  "settings-write.source.label": "Source: {source}",
  "settings-write.pending-restart": "Pending restart",
  "settings-write.reset.default": "Reset to default",
  "settings-write.reset.env-applies": "Reset (the launch environment value applies)",
  "settings-write.reload": "Reload",
  "settings-write.readonly.banner":
    "Read-only mode is active in the launch environment. Settings cannot be changed from this window.",
  "settings-write.readonly.refused":
    "Read-only mode is active in the launch environment. Nothing was changed.",
  "settings-write.file-unusable":
    "The Browxai settings file could not be read or parsed safely. Fix or remove it before editing here. Nothing was changed.",
  "settings-write.seal-warning":
    "The settings seal could not be verified. Saving a change here keeps only verified or newly confirmed entries.",
  "settings-write.invalid-inherited":
    "The launch environment value is not valid ({code}) and was not copied.",
  "settings-write.busy": "Another change is already in progress. Nothing was changed.",
  "settings-write.reading": "Browxai is still reading settings. Nothing was changed.",
  "settings-write.no-change": "Nothing was changed.",
  "settings-write.invalid-proposal":
    "The proposed settings change is not valid ({code}). Nothing was changed.",
  "settings-write.changed-on-disk":
    "The Browxai settings file changed while you were editing. Nothing was changed. Reload and try again.",
  "settings-write.auth-required":
    "Owner authentication is required before saving this change. Nothing was changed.",
  "settings-write.auth.cancelled": "Authentication was cancelled. Nothing was changed.",
  "settings-write.auth.failed": "Authentication did not succeed. Nothing was changed.",
  "settings-write.auth.unavailable":
    "This Mac could not ask for Touch ID or your login password. Nothing was changed.",
  "settings-write.sheet.title": "Save changes to {setting}?",
  "settings-write.sheet.reset-title": "Reset {setting}?",
  "settings-write.sheet.before": "Current value: {value}",
  "settings-write.sheet.after": "New value: {value}",
  "settings-write.sheet.empty-value": "(none)",
  "settings-write.sheet.restart-running":
    "Saving restarts the Browxai service to apply this change.",
  "settings-write.sheet.restart-stopped":
    "Saved changes apply the next time the Browxai service starts.",
  "settings-write.sheet.auth-note":
    "After you confirm, macOS asks for Touch ID, your Apple Watch, or your login password. Nothing is saved unless that succeeds.",
  "settings-write.sheet.reset-env-note":
    "Removing this setting from the file lets the launch environment value apply.",
  "settings-write.sheet.confirm": "Save",
  "settings-write.sheet.reset-confirm": "Reset",
  "settings-write.sheet.cancel": "Cancel",
  "settings-write.saved-restarted": "Saved. {restart}",
  "settings-write.saved-after-restart": "Saved. Applies after the Browxai service restarts.",
  "settings-write.unusual-format-tag": "Unusual format",
  "settings-write.unusual-inherited-notice":
    "The launch environment value uses an unusual format ({code}) and cannot be edited here safely. Remove or fix it in your launch environment.",
  "settings-write.unusual-inherited-refused":
    "The launch environment value uses an unusual format ({code}), so edits are disabled here to avoid overwriting it. Nothing was changed.",
  "settings-write.sheet.stripped-unverified.one":
    "This also removes {count} unverified setting from other panes.",
  "settings-write.sheet.stripped-unverified.other":
    "This also removes {count} unverified settings from other panes.",
  "settings-write.restart-refused": "Restart refused (unexpected service label).",

  // Status bar popover footer (macOS app)
  "popover.footer.version-with-node": "Version {version} (Node {node})",
  "popover.footer.version": "Version {version}",
  "popover.footer.open": "Open Browxai",
  "popover.footer.quit": "Quit",

  // Windows tray, flyout, and modal prompts
  "tray.app-name": "Browxai",
  "tray.status.checking": "Checking Browxai...",
  "tray.status.reading": "Reading status",
  "tray.status.running": "Running",
  "tray.status.running-subline": "Ready for your AI tools",
  "tray.status.stopped": "Stopped",
  "tray.status.stopped-subline": "Turn it on to connect AI tools",
  "tray.status.stopped-error": "Stopped (error)",
  "tray.status.stopped-error-subline": "The background service exited unexpectedly",
  "tray.status.finish-setup": "Finish setting up Browxai",
  "tray.status.finish-setup-subline": "Complete setup to connect your AI tools",
  "tray.status.unreadable": "Couldn't read Browxai status",
  "tray.status.unreadable-subline": "Try turning it off and on again",
  "tray.status.needs-attention": "Browxai needs attention",
  "tray.status.seal-paused": "Saved app permissions were paused",
  "tray.status.helper-unanswered": "The desktop helper isn't answering",
  "tray.status.helper-paused": "The desktop helper is paused",
  "tray.status.startup-disabled": "Start at logon is disabled in Windows Settings",
  "tray.status.review-health": "Open Browxai to review health",
  "tray.action.finish-setup": "Finish setup (step {step} of {total})",
  "tray.action.stop": "Stop",
  "tray.action.stopping": "Stopping...",
  "tray.action.start-service": "Start Service",
  "tray.action.stop-service": "Stop Service",
  "tray.action.stop-helper": "Stop Desktop Helper",
  "tray.action.quit-app": "Quit Browxai",
  "tray.action.open-startup-settings": "Open Startup Settings",
  "tray.action.open-wizard": "Set up again",
  "tray.row.service": "Background service",
  "tray.row.helper": "Desktop helper",
  "tray.row.startup": "Start at logon",
  "tray.row.detail.running-pid": "Running (PID {pid})",
  "tray.row.detail.running-version": "Running (v{version})",
  "tray.row.detail.paused": "Paused",
  "tray.row.detail.off": "Off",
  "tray.row.detail.on": "On",
  "tray.row.detail.not-answering": "Not answering",
  "tray.row.detail.error": "Error",
  "tray.row.detail.unknown": "Unknown",
  "tray.row.detail.error-detail": "Error ({detail})",
  "tray.row.detail.unknown-detail": "Unknown ({detail})",
  "tray.startup.disabled-by-user": "Disabled in Windows Startup Settings",
  "tray.startup.disabled-by-policy": "Your administrator turned this off",
  "tray.startup.enabled-by-policy": "On (managed by your administrator)",
  "tray.startup.unavailable": "Unavailable in this environment",
  "tray.startup.unpackaged-on": "On (scheduled logon task)",
  "tray.startup.unpackaged-off": "Off (unpackaged mode)",
  "tray.startup.scheduler-unavailable": "Task Scheduler unavailable",
  "tray.startup.auth-required":
    "Confirm it is you with Windows Hello or your password to turn this on.",
  "tray.startup.invalid-path":
    "Browxai couldn't confirm its app location to enable Start at logon.",
  "tray.startup.opt-in-required": "Turn on Start at logon from Browxai settings to confirm.",
  "tray.startup.enable-in-settings": "Turn Browxai back on in Windows Startup Settings.",
  "tray.feedback.helper-stopped": "Desktop helper stopped.",
  "tray.feedback.service-start-failed": "Couldn't start the Browxai service. Try again.",
  "tray.feedback.channel-rejected": "A background connection was blocked for your safety.",
  "tray.feedback.setup-record-corrupt":
    "Saved setup record couldn't be read. Open Set up again to repair it.",
  "tray.a11y.service-toggle": "Toggle Browxai background service",
  "tray.a11y.toggle-on": "On",
  "tray.a11y.toggle-off": "Off",
  "windows.prompt.approval-window-title": "Browxai approval",
  "windows.prompt.waiting-verification": "Waiting for Windows Hello or your Windows password...",
  "windows.prompt.auth-line": "Windows Hello or your Windows password confirms Allow.",
  "windows.prompt.signer.signed-by": "Signed by {publisher}",
  "windows.prompt.signer.unsigned": "Unsigned",
  "windows.prompt.signer.revoked": "This app's signature was revoked.",
  "windows.prompt.signer.revocation-incomplete": "Signature could not be fully checked",
  "windows.prompt.signer.not-checked": "Signature not checked",
  "windows.prompt.always-high-reach-help":
    "This permanently lets AI open {appName} on every future request without asking. You will see a notice on each use, and you can remove it in Settings > Desktop Apps.",
  "windows.prompt.a11y.choices": "Available choices",
  "windows.prompt.a11y.plain-input": "Your answer",
  "windows.prompt.a11y.secret-input": "Hidden answer",
  "windows.toast.pending-title": "Browxai needs your decision",
  "windows.toast.pending-fallback": "Approval requested",
  "windows.toast.opened-title": "Browxai opened an app",
  "windows.toast.opened-body":
    "An AI agent opened {appName} without asking, as saved in Desktop Apps.",

  // Windows Companion Settings window (W3c1)
  "windows.settings.window-title": "Browxai Settings",
  "windows.settings.search.placeholder": "Search settings",
  "windows.settings.search.no-results": "No matching settings",
  "windows.settings.readonly.title": "Read-only mode",
  "windows.settings.readonly.banner":
    "Read-only mode is set by {envVar} in your launch environment. You can inspect settings, but changes are disabled.",
  "windows.settings.pending.summary.one": "{count} unsaved change",
  "windows.settings.pending.summary.other": "{count} unsaved changes",
  "windows.settings.button.apply": "Apply changes",
  "windows.settings.button.discard": "Discard",
  "windows.settings.pane.overview": "Overview",
  "windows.settings.pane.health": "Health",
  "windows.settings.pane.capabilities": "Capabilities",
  "windows.settings.pane.desktop-apps": "Desktop Apps",
  "windows.settings.pane.browser": "Browser",
  "windows.settings.pane.attach": "Attach",
  "windows.settings.pane.phones": "Phones",
  "windows.settings.pane.credentials": "Credentials",
  "windows.settings.pane.storage": "Storage",
  "windows.settings.pane.diagnostics": "Diagnostics",
  "windows.settings.pane.tools": "Tools",
  "windows.settings.pane.mcp-clients": "MCP Clients",
  "windows.settings.pane.general": "General",
  "windows.settings.pane.advanced": "Advanced",
  "windows.settings.unsaved.title": "Discard unsaved changes?",
  "windows.settings.unsaved.body": "You have unsaved changes. Continuing will discard them.",
  "windows.settings.unsaved.confirm": "Discard changes",
  "windows.settings.unsaved.stay": "Keep editing",
  "windows.settings.saved.live": "Saved. Changes are active now.",
  "windows.settings.saved.restarted":
    "Saved. Browxai restarted its background service to apply these changes.",
  "windows.settings.saved.restart-needed":
    "Saved. Start or restart the Browxai background service to apply these changes.",
  "windows.settings.apply.title": "Apply settings changes?",
  "windows.settings.apply.subtitle.one": "Review {count} pending change before saving.",
  "windows.settings.apply.subtitle.other": "Review {count} pending changes before saving.",
  "windows.settings.apply.diff-row": "{before} -> {after}",
  "windows.settings.apply.section-widening": "Changes that grant broader access",
  "windows.settings.apply.section-other": "Other changes",
  "windows.settings.apply.item-added": "Add: {item}",
  "windows.settings.apply.item-removed": "Remove: {item}",
  "windows.settings.apply.high-reach-tag": "Broad access",
  "windows.settings.apply.owner-auth-note":
    "Windows Hello or your Windows password will confirm this change.",
  "windows.settings.apply.restart-daemon":
    "Saving restarts the Browxai background service to apply these changes.",
  "windows.settings.apply.restart-session":
    "These changes apply to new sessions without restarting the service.",
  "windows.settings.apply.auth-reason": "save Browxai settings changes",
  "windows.settings.apply.auth-unavailable":
    "Windows Hello and password verification are unavailable. Nothing was saved.",
  "windows.settings.apply.confirm": "Save changes",
  "windows.settings.widen.allow-app-one": "Lets AI agents open {appName} without asking each time.",
  "windows.settings.widen.allow-app-many":
    "Lets AI agents open {count} added apps without asking each time.",
  "windows.settings.widen.unblock-app-one":
    "Remove {appName} from Blocked Apps so AI agents can ask to open it again.",
  "windows.settings.widen.unblock-app-many":
    "Remove apps from Blocked Apps so AI agents can ask to open them again.",
  "windows.settings.widen.ax-tree":
    "Let AI agents read web pages displayed inside the selected desktop apps.",
  "windows.settings.widen.approvals":
    "Change which actions pause to ask for your confirmation before proceeding.",
  "windows.settings.widen.capabilities": "Enable additional capabilities for connected AI agents.",
  "windows.settings.widen.web-security":
    "Turn off browser same-origin checks, which reduces isolation between websites.",
  "windows.settings.widen.sandbox": "Weaken or turn off the browser OS sandbox.",
  "windows.settings.widen.sites": "Allow AI agents to reach additional websites or link schemes.",
  "windows.settings.widen.desktop-limits":
    "Raise desktop automation limits or shorten the human-first idle pause.",
  "windows.settings.widen.generic-setting": "Widen access controlled by {setting}.",
  "windows.settings.tpm-reset.title": "Reset saved app protection?",
  "windows.settings.tpm-reset.body":
    "Your saved security protection files are missing while older security keys are still stored on this PC. Resetting removes those old keys and clears your list of apps that open without asking so Browxai can create fresh protection on your next save.",
  "windows.settings.tpm-reset.bans-note":
    "Blocked apps on disk, from your launch environment, or built into Browxai stay enforced until you save them again.",
  "windows.settings.tpm-reset.auth-note":
    "Windows Hello or your Windows password and the OS security prompt will confirm this reset.",
  "windows.settings.tpm-reset.auth-reason": "reset Browxai saved app protection",
  "windows.settings.tpm-reset.confirm": "Reset protection",
  "windows.settings.tpm-reset.wait-hint": "Wait a moment before confirming.",
  "windows.settings.tpm-reset.working": "Resetting saved app protection...",
  "windows.settings.tpm-reset.success":
    "Saved app protection was reset. Your next save creates fresh protection.",
  "windows.settings.tpm-reset.partial": "Protection was only partly reset. Try resetting again.",
  "windows.settings.tpm-reset.indeterminate":
    "Reset timed out and may have changed protection keys. Reload status and try again.",
  "windows.settings.tpm-reset.failed":
    "Could not reset saved app protection. Reload and try again.",
  "windows.settings.tpm-reset.not-eligible":
    "A reset is not needed right now. Reload to check the current status.",
  "windows.settings.tpm-reset.banner-title": "Saved app protection needs recovery",
  "windows.settings.tpm-reset.banner-body":
    "Saved protection files are missing while older keys remain on this PC. Reset protection to save permissions again.",
  "windows.settings.tpm-reset.open-button": "Reset protection...",
  "windows.settings.seal.plain-healthy": "Protected by your PC's security chip.",
  "windows.settings.seal.plain-degraded":
    "Using basic Windows protection because a hardware security chip is unavailable.",
  "windows.settings.seal.plain-needs-reset":
    "Saved permission protection needs recovery before new permissions can be saved.",
  "windows.settings.seal.plain-locked": "Saved permission protection is locked right now.",
  "windows.settings.seal.plain-unavailable":
    "Saved permission protection could not be verified right now.",
  "windows.settings.seal.always-allow-hidden-banner":
    "Saving apps to open without asking is hidden on approval prompts until your PC's security protection is healthy. You can still approve requests one at a time.",
  "windows.settings.fallback.banner":
    "Browxai could not verify your saved settings right now, so editing is disabled to prevent overwriting your file. Start the background service and reload.",
  "windows.settings.technical-details": "Technical details",
  "windows.settings.picker.title-allow": "Add app to open without asking",
  "windows.settings.picker.title-ban": "Block a desktop app",
  "windows.settings.picker.search-placeholder": "Filter installed apps",
  "windows.settings.picker.loading": "Scanning installed Windows apps...",
  "windows.settings.picker.load-error": "Could not read the list of installed apps. Try again.",
  "windows.settings.picker.truncated":
    "Showing the first {count} installed apps. Filter to narrow results.",
  "windows.settings.picker.badge-allowed": "Opens without asking",
  "windows.settings.picker.badge-banned": "Blocked",
  "windows.settings.picker.badge-high-reach": "Broad access",
  "windows.settings.picker.high-reach-warning":
    "{appName} is {category}. Adding it here lets AI agents open it without asking each time and gives broad access on your PC, with a notice on use.",
  "windows.settings.picker.select-confirm": "Select app",
  "windows.settings.desktop.allow-subtitle":
    "AI agents can open these apps without asking or needing Windows Hello. Any other app not blocked is still allowed and asks for your approval each time an agent tries to open it.",
  "windows.settings.desktop.add-allow": "Add app...",
  "windows.settings.desktop.revoke-all": "Remove all",
  "windows.settings.desktop.add-ban": "Block app...",
  "windows.settings.desktop.builtin-line":
    "Browxai, Windows Settings, and Windows security dialogs are always blocked for safety.",
  "windows.settings.desktop.unverified-ban-tag": "Unverified on disk",
  "windows.settings.desktop.default-app-title": "Default desktop app",
  "windows.settings.desktop.default-app-none": "None selected",
  "windows.settings.desktop.ax-tree-title": "Read web pages inside apps",
  "windows.settings.desktop.ax-tree-desc":
    "Allow reading web pages inside selected apps that open without asking.",
  "windows.settings.desktop.behavior-title": "Behavior and limits",
  "windows.settings.desktop.quit-on-close": "Quit launched app when session closes",
  "windows.settings.desktop.idle-pause": "Human-first idle pause (ms)",
  "windows.settings.desktop.limits-expander": "Rate and snapshot limits",
  "windows.settings.desktop.max-inputs-sec": "Max inputs per second",
  "windows.settings.desktop.max-inputs": "Max inputs per session",
  "windows.settings.desktop.max-launches": "Max launches per session",
  "windows.settings.desktop.max-focus": "Max focus calls per session",
  "windows.settings.desktop.max-nodes": "Tree max nodes",
  "windows.settings.desktop.max-snapshot-ms": "Tree snapshot deadline (ms)",
  "windows.settings.desktop.seal-title": "Saved permissions protection",
  "windows.settings.desktop.seal-summary": "Protection: {strength}, access control: {acl}",
  "windows.settings.desktop.out-of-sync":
    "Saved app lists could not be pushed live yet. Restart the service or wait for reconnect to apply.",
  "windows.settings.desktop.persist-warning":
    "Settings were saved, but Windows could not tighten file permissions afterward. Check your folder access and save again.",
  "windows.settings.desktop.rollback-warning":
    "Windows could not protect the saved file, so Browxai restored your previous backup. Check folder permissions and try again.",
  "windows.settings.approvals.desktop-title": "Windows apps off your list",
  "windows.settings.approvals.desktop-desc":
    "Asks when an agent wants a Windows app not set to open without asking. When off, apps outside that list are refused with no prompt.",
  "windows.settings.approvals.desktop-on-risk":
    "Turning this on changes unlisted Windows apps from automatic refusal to an approval prompt.",
  "windows.settings.approvals.secret-desc":
    "Asks before filling a saved password into a field on your PC or phone.",
  "windows.settings.approvals.reverse-badge": "On asks; off refuses",
  "windows.settings.approvals.standard-badge": "On asks before acting",
  "windows.settings.advanced.intro":
    "Inspect effective runtime values, manage launch environment overrides, and import or export shareable settings.",
  "windows.settings.advanced.meta-title": "Settings file and protection status",
  "windows.settings.advanced.meta-summary":
    "Status: {status}, version: {version}, protection: {strength}, access control: {acl}",
  "windows.settings.advanced.meta-path": "File: {path}",
  "windows.settings.advanced.meta-last-write": "Last saved: {timestamp}",
  "windows.settings.advanced.meta-unavailable":
    "Effective runtime data is not available yet. Start the Browxai service to inspect it.",
  "windows.settings.advanced.table-title": "Effective settings",
  "windows.settings.advanced.filter-placeholder": "Filter effective settings",
  "windows.settings.advanced.override-tag": "Launch environment override",
  "windows.settings.advanced.ps-unset-hint":
    "PowerShell: {command} (restart the Browxai background service afterward)",
  "windows.settings.advanced.machine-env-hint":
    "This override is set system-wide for this PC. Remove it in System properties, Environment variables, then restart the Browxai background service.",
  "windows.settings.advanced.adopt": "Adopt",
  "windows.settings.advanced.adopt-all": "Adopt all",
  "windows.settings.advanced.adopt-none": "No adoptable launch environment overrides found.",
  "windows.settings.advanced.adopt-staged.one":
    "Staged {count} setting from launch environment. Review and apply to save.",
  "windows.settings.advanced.adopt-staged.other":
    "Staged {count} settings from launch environment. Review and apply to save.",
  "windows.settings.advanced.transfer-title": "Import and export",
  "windows.settings.advanced.transfer-desc":
    "Exports omit secrets, private entries, and machine seal data. Imports refuse non-exportable and read-only keys.",
  "windows.settings.advanced.export-button": "Export settings...",
  "windows.settings.advanced.import-button": "Import settings...",
  "windows.settings.advanced.export-ok":
    "Exported settings to {file}. Omitted {count} private entries.",
  "windows.settings.advanced.import-staged":
    "Loaded settings from {file}. Review and apply to save.",
  "windows.settings.advanced.value-set": "set",
  "windows.settings.advanced.value-not-set": "not set",
  "windows.settings.err.seal-locked":
    "Your PC's security store is locked. Unlock Windows and try again.",
  "windows.settings.err.seal-unreadable":
    "Browxai could not verify saved permission protection. Start the background service, reload, and try again.",
  "windows.settings.err.seal-degraded":
    "Apps that open without asking cannot be saved while basic Windows protection is active. Check your PC's security chip and try again.",
  "windows.settings.err.seal-needs-reset":
    "Saved permission protection needs recovery before saving. Use Reset protection and try again.",
  "windows.settings.err.seal-stale":
    "Your saved settings are out of sync with this PC's security protection. Reload and save again from Settings.",
  "windows.settings.err.user-presence":
    "Windows did not confirm your presence at the security prompt. Try again and complete verification.",
  "windows.settings.err.security-chip-unavailable":
    "Your PC's security chip is not responding right now. Reload and try again later.",
  "windows.settings.err.file-safety":
    "Browxai refused to read or replace the file because its folder permissions or links failed the safety check.",
  "windows.settings.err.import-invalid":
    "That file is not a valid Browxai settings export. Choose a valid export file and try again.",
  "windows.settings.err.import-restricted":
    "That file includes restricted or private settings that cannot be imported. Remove them and try again.",
  "windows.settings.err.invalid-value":
    "One or more values are not valid. Check your entries and try again.",
  "windows.settings.err.export-failed":
    "Could not write the export file. Choose another folder you can write to and try again.",
  "windows.settings.err.file-io":
    "Could not read or save the settings file right now. Check disk access and try again.",
  "windows.settings.err.generic":
    "Something went wrong while completing that action. Reload and try again.",
  "windows.settings.widen.plugins":
    "Load additional plugin packages into the Browxai background service.",
  "windows.settings.widen.storage":
    "Change the workspace or browser extensions folder that Browxai reads and writes.",
  "windows.settings.widen.credentials":
    "Change how Browxai accesses saved passwords, secret names, or captcha solvers.",
  "windows.settings.widen.attach":
    "Allow Browxai to attach to an existing browser session or Android WebView.",
  "windows.settings.widen.phones":
    "Allow Browxai to control additional Android devices, apps, links, or higher input limits.",
  "windows.settings.err.mcp-toml-invalid":
    "The Codex configuration file has invalid or unsupported syntax. Fix the file before connecting Browxai.",
  "windows.settings.err.mcp-launcher-invalid":
    "Browxai refused to write the client entry because the Browxai app program must be a verified local executable.",
  "windows.settings.err.config-path-missing":
    "Could not locate the user configuration folder for this PC.",
  "windows.settings.err.nothing-to-repair":
    "No saved capability restriction needs repair in your user config file.",
  "windows.settings.err.repair-failed":
    "Could not update the user config file. Check the file format and try again.",
  "windows.settings.err.invalid-url": "Enter a valid URL using the required scheme and host.",
  "windows.settings.err.invalid-number": "Enter a valid whole number within the supported range.",
  "windows.settings.storage.err-overlap-state":
    "The workspace folder cannot overlap Browxai's own application data folder. Pick a separate folder.",
  "windows.settings.storage.err-overlap-profile":
    "The workspace folder cannot be your entire user profile folder or a parent folder. Pick a dedicated subfolder.",
  "windows.settings.storage.err-invalid-path":
    "Enter an absolute local folder path with no shortcuts, wildcards, or relative segments.",
  "windows.settings.diagnostics.err-log-missing":
    "The Browxai log folder or log file does not exist yet. Start the service first.",
  "windows.settings.diagnostics.err-log-refused":
    "Browxai refused to open that log location because it did not pass folder safety checks.",
  "windows.settings.diagnostics.err-explorer-failed":
    "Windows Explorer could not be opened for the log folder right now.",
  "windows.settings.tools.err-invalid-plugin":
    "Enter a valid lowercase npm package name such as @scope/plugin or plugin-name.",
  "windows.settings.general.err-startup-failed":
    "Could not update Start at logon. Check Windows Startup Apps and try again.",
  "windows.settings.common.save-now": "Save now",
  "windows.settings.common.add-placeholder": "Enter a value to add",
  "windows.settings.common.list-empty": "No entries set.",
  "windows.settings.common.default-option": "Default",
  "windows.settings.common.loading": "Loading...",
  "windows.settings.overview.intro":
    "See live status for the Browxai background service, desktop helper, approval channel, and pending edits.",
  "windows.settings.overview.service-label": "Background service",
  "windows.settings.overview.helper-label": "Desktop helper",
  "windows.settings.overview.channel-label": "Approval channel",
  "windows.settings.overview.channel-connected": "Connected and authenticated",
  "windows.settings.overview.channel-waiting": "Waiting for service connection",
  "windows.settings.overview.channel-off": "Inactive",
  "windows.settings.overview.pending-label": "Pending changes",
  "windows.settings.overview.pending-none": "No unsaved changes",
  "windows.settings.overview.version-label": "App version",
  "windows.settings.overview.quick-actions": "Quick actions",
  "windows.settings.overview.open-health": "Open Health",
  "windows.settings.overview.open-desktop": "Open Desktop Apps",
  "windows.settings.health.intro":
    "Review local health checks for your PC and copy a private-data-free report for troubleshooting.",
  "windows.settings.health.all-clear": "All local health checks look good.",
  "windows.settings.health.fallback-notice":
    "Saved settings could not be verified right now. Start the background service and refresh before relying on these checks.",
  "windows.settings.health.refresh": "Refresh checks",
  "windows.settings.health.copy-report": "Copy redacted report",
  "windows.settings.health.copy-note":
    "Redacted reports contain only versions, statuses, and check codes. No tokens, paths, sites, or app names are included.",
  "windows.settings.health.copied": "Redacted health report copied to clipboard.",
  "windows.settings.health.severity-blocking": "Blocking",
  "windows.settings.health.severity-attention": "Attention",
  "windows.settings.health.severity-info": "Info",
  "windows.settings.health.fix-open-pane": "Open {pane}",
  "windows.settings.health.fix-start-service": "Start service",
  "windows.settings.capabilities.intro":
    "Choose what connected AI tools are allowed to do. Broad-access and approval-gate options ask for confirmation before saving.",
  "windows.settings.capabilities.tier-default": "On by default",
  "windows.settings.capabilities.tier-standard": "Standard access",
  "windows.settings.capabilities.tier-high-reach": "Broad access",
  "windows.settings.capabilities.tier-human-gate": "High impact: turning on requires sign-in",
  "windows.settings.cap.read.title": "Read web pages",
  "windows.settings.cap.read.desc":
    "Allows AI tools to read text, layout, and screenshots of open browser pages.",
  "windows.settings.cap.navigation.title": "Navigate between pages",
  "windows.settings.cap.navigation.desc":
    "Allows AI tools to open URLs, switch tabs, and move back or forward in the browser.",
  "windows.settings.cap.action.title": "Click, type, and interact",
  "windows.settings.cap.action.desc":
    "Allows AI tools to click buttons, fill forms, scroll, and press keys inside web pages.",
  "windows.settings.cap.human.title": "Ask you for help",
  "windows.settings.cap.human.desc":
    "Allows AI tools to pause and ask you to complete a sign-in or manual step in the browser.",
  "windows.settings.cap.eval.title": "Run scripts in web pages",
  "windows.settings.cap.eval.desc":
    "Allows AI tools to run JavaScript directly inside open web pages, which can read or change anything on those pages.",
  "windows.settings.cap.byob-attach.title": "Attach to your browser",
  "windows.settings.cap.byob-attach.desc":
    "Allows AI tools to attach to a browser or app you already run, with your real cookies and logins.",
  "windows.settings.cap.file-io.title": "Download and upload files",
  "windows.settings.cap.file-io.desc":
    "Allows AI tools to save downloaded files and upload files from your Browxai workspace folder.",
  "windows.settings.cap.network-body.title": "Read network traffic bodies",
  "windows.settings.cap.network-body.desc":
    "Allows AI tools to inspect full web request and response payloads, which may include private account data.",
  "windows.settings.cap.clipboard.title": "Read and write the clipboard",
  "windows.settings.cap.clipboard.desc":
    "Allows AI tools to copy text to and paste text from the Windows clipboard.",
  "windows.settings.cap.secrets.title": "Use masked session values",
  "windows.settings.cap.secrets.desc":
    "Allows AI tools to keep registered secrets out of tool output and type real values into pages, but screenshots are not masked.",
  "windows.settings.cap.extensions.title": "Load browser extensions",
  "windows.settings.cap.extensions.desc":
    "Allows AI tools to launch browser sessions with unpacked extensions from your configured extensions folder.",
  "windows.settings.cap.stealth.title": "Reduce automation signals",
  "windows.settings.cap.stealth.desc":
    "Adjusts browser launch flags to reduce common automated-browser detection signals.",
  "windows.settings.cap.device-emulation.title": "Simulate phones and screens",
  "windows.settings.cap.device-emulation.desc":
    "Allows AI tools to emulate mobile screen sizes, touch input, geolocation, and locale in the browser.",
  "windows.settings.cap.diagnostics.title": "Record troubleshooting logs",
  "windows.settings.cap.diagnostics.desc":
    "Allows AI tools to record structured call traces and notes inside your workspace for debugging.",
  "windows.settings.cap.canvas.title": "Inspect canvas drawings",
  "windows.settings.cap.canvas.desc":
    "Allows AI tools to capture and compare HTML canvas snapshots and coordinate mappings.",
  "windows.settings.cap.replay.title": "Record session replays",
  "windows.settings.cap.replay.desc":
    "Allows AI tools to record and export interactive browser session replays to your workspace.",
  "windows.settings.cap.native-device.title": "Control connected phones",
  "windows.settings.cap.native-device.desc":
    "Allows AI tools to open apps and send taps or typing to connected Android devices.",
  "windows.settings.cap.native-desktop.title": "Control Windows apps",
  "windows.settings.cap.native-desktop.desc":
    "Allows AI tools to read windows and send real mouse or keyboard input to desktop apps you allow.",
  "windows.settings.cap.self-approval.title": "Approve its own confirmation prompts",
  "windows.settings.cap.self-approval.desc":
    "Allows the agent to approve the confirmation prompts that hold its own actions without waiting for you.",
  "windows.settings.cap.human-gate-override.title": "Override permission and picker policies",
  "windows.settings.cap.human-gate-override.desc":
    "Allows the agent to set permission, file-picker, and notification policies to allow without asking you.",
  "windows.settings.capabilities.repair-title": "Saved user config capability list",
  "windows.settings.capabilities.repair-desc":
    "An older saved user config list can narrow the saved capabilities above. You can add missing entries from your saved settings or remove the saved list.",
  "windows.settings.capabilities.repair-add-missing": "Add missing capabilities",
  "windows.settings.capabilities.repair-remove-list": "Remove saved list",
  "windows.settings.capabilities.repair-status-none":
    "No saved user capability list is narrowing your settings.",
  "windows.settings.capabilities.repair-status-present":
    "Saved user config currently lists {count} capabilities.",
  "windows.settings.capabilities.repair-status-project":
    "A project config capability list is also present and takes priority for that project.",
  "windows.settings.capabilities.repair-done": "Updated the saved user config capability list.",
  "windows.settings.capabilities.repair-confirm-add-title":
    "Add missing capabilities to user config?",
  "windows.settings.capabilities.repair-confirm-add-body":
    "Browxai will update user.capabilities in {path} to include: {items}. Every server reading that file will apply it on next start.",
  "windows.settings.capabilities.repair-confirm-remove-title": "Remove saved capability list?",
  "windows.settings.capabilities.repair-confirm-remove-body":
    "Browxai will remove user.capabilities from {path}, which restores: {items}. Every server reading that file will apply it on next start.",
  "windows.settings.capabilities.repair-confirm-remove-empty-body":
    "Browxai will remove user.capabilities from {path}. Every server reading that file will apply it on next start.",
  "windows.settings.capabilities.repair-confirm-auth-note":
    "Because this restores an approval-gate capability, Windows Hello or your Windows password will confirm this change.",
  "windows.settings.capabilities.repair-confirm-button": "Update config",
  "windows.settings.capabilities.repair-auth-reason": "update saved Browxai capability settings",
  "windows.settings.browser.intro":
    "Configure the browser engine, channels, isolation options, selectors, and per-session defaults.",
  "windows.settings.browser.core-section": "Engine and launch options",
  "windows.settings.browser.security-section": "Browser isolation and security",
  "windows.settings.browser.engine-chromium": "Chromium",
  "windows.settings.browser.engine-firefox": "Firefox",
  "windows.settings.browser.engine-webkit": "WebKit",
  "windows.settings.browser.engine-electron": "Electron app",
  "windows.settings.browser.ff-channel-moz": "Mozilla Firefox",
  "windows.settings.browser.sandbox-auto": "Automatic (recommended)",
  "windows.settings.browser.sandbox-on": "Always on",
  "windows.settings.browser.sandbox-off": "Off (not recommended)",
  "windows.settings.browser.sandbox-warning":
    "Turning off browser process isolation removes OS sandboxing for web pages and requires Windows Hello or password confirmation.",
  "windows.settings.browser.web-security-warning":
    "Disabling web security turns off browser same-origin protections and requires Windows Hello or password confirmation.",
  "windows.settings.browser.test-attrs-desc":
    "HTML attribute names (such as data-testid) preferred when identifying page elements.",
  "windows.settings.browser.overlays-desc":
    "CSS selectors for cookie banners or floating overlays to hide during page snapshots.",
  "windows.settings.browser.session-section": "Session defaults (saved immediately)",
  "windows.settings.browser.session-note":
    "Saved immediately for the next browser session, separate from the service settings above. No service restart is needed.",
  "windows.settings.browser.viewport-width": "Default viewport width (px)",
  "windows.settings.browser.viewport-height": "Default viewport height (px)",
  "windows.settings.browser.session-saved":
    "Saved session default. It takes effect on the next browser session.",
  "windows.settings.attach.intro":
    "Configure connecting to an existing browser window, connection reuse limits, and Android WebView targets.",
  "windows.settings.attach.cdp-section": "Browser attach endpoint",
  "windows.settings.attach.pool-section": "Connection reuse and timeouts",
  "windows.settings.attach.android-section": "Android attach targets",
  "windows.settings.attach.claim-risk":
    "Taking over existing tabs lets AI agents interact with pages already open in that browser.",
  "windows.settings.phones.intro":
    "Configure mobile device automation settings and per-session safety limits.",
  "windows.settings.phones.ios-title": "iPhone and iOS simulators (macOS only)",
  "windows.settings.phones.ios-macos-only":
    "iPhone and iOS simulator automation requires macOS and Xcode, so iOS options are not available on Windows.",
  "windows.settings.phones.android-title": "Android devices (USB or wireless debugging)",
  "windows.settings.phones.android-risk":
    "Adding Android devices, apps, or link schemes expands what AI agents can control on connected phones.",
  "windows.settings.phones.android-allowlist-desc":
    "Physical Android device serial numbers allowed for automation sessions.",
  "windows.settings.phones.android-apps-desc":
    "Android app package names that AI agents are allowed to launch or control.",
  "windows.settings.phones.android-schemes-desc":
    "Deep-link URL schemes that AI agents are allowed to open on connected Android devices.",
  "windows.settings.phones.limits-expander": "Android per-session safety limits",
  "windows.settings.credentials.intro":
    "Configure password manager tools, site mappings, captcha helpers, and saved secret names.",
  "windows.settings.credentials.vault-section": "Password manager and site mapping",
  "windows.settings.credentials.binaries-section": "Provider command paths",
  "windows.settings.credentials.captcha-section": "Captcha solver",
  "windows.settings.credentials.secrets-section": "Saved secret status",
  "windows.settings.credentials.secrets-presence-note":
    "Shows whether your authenticator seeds and captcha key are set or not set. Secret values are never displayed or edited here.",
  "windows.settings.credentials.native-names-desc":
    "Names of saved secrets that Browxai may fill into password fields when requested.",
  "windows.settings.credentials.origins-hint":
    "One entry per line as account=https://example.com (separate multiple origins with spaces).",
  "windows.settings.credentials.origins-placeholder": "account=https://example.com",
  "windows.settings.credentials.masked-risk":
    "Turning off masked input allows typing saved secrets into non-password text fields.",
  "windows.settings.credentials.provider-risk":
    "Changing password manager or captcha providers grants access to external credential tools.",
  "windows.settings.credentials.provider-none": "None",
  "windows.settings.credentials.provider-oathtool": "Oathtool (TOTP codes)",
  "windows.settings.credentials.provider-1password": "1Password CLI",
  "windows.settings.credentials.provider-bitwarden": "Bitwarden CLI",
  "windows.settings.credentials.provider-lastpass": "LastPass CLI",
  "windows.settings.credentials.captcha-2captcha": "2Captcha",
  "windows.settings.credentials.captcha-capmonster": "CapMonster",
  "windows.settings.credentials.value-unknown": "unknown (start service to check)",
  "windows.settings.credentials.status-format": "{name}: {status}",
  "windows.settings.storage.intro":
    "Choose where Browxai stores workspace files, default browser profiles, and browser extensions.",
  "windows.settings.storage.workspace-risk":
    "Changing the workspace folder changes which local directory AI agents can read and write.",
  "windows.settings.storage.workspace-hint":
    "Must be a dedicated local folder that does not overlap Browxai data or your entire user profile folder.",
  "windows.settings.storage.extensions-risk":
    "Changing the extensions directory loads browser extensions from a different local folder.",
  "windows.settings.storage.profile-hint":
    "Optional profile name or absolute path to a dedicated browser profile directory.",
  "windows.settings.storage.err-setting-failed": "{setting}: {reason}",
  "windows.settings.diagnostics.intro":
    "Manage log retention and open Browxai's local log folder in Windows Explorer.",
  "windows.settings.diagnostics.retention-hint":
    "Days to keep diagnostic logs, from 0 to 3650 (default 30; 0 disables automatic cleanup).",
  "windows.settings.diagnostics.log-section": "Background service logs",
  "windows.settings.diagnostics.log-path-label": "Log location: {path}",
  "windows.settings.diagnostics.open-explorer": "Open in Explorer",
  "windows.settings.diagnostics.open-explorer-help":
    "Opens Windows Explorer to Browxai's verified local log folder without running any files.",
  "windows.settings.diagnostics.explorer-opened": "Opened Browxai logs in Windows Explorer.",
  "windows.settings.tools.intro":
    "Control which MCP tools are exposed, strict extraction mode, and enabled npm plugins.",
  "windows.settings.tools.profile-section": "Tool exposure and extraction",
  "windows.settings.tools.list-all": "All tools",
  "windows.settings.tools.list-enabled": "Only enabled capabilities",
  "windows.settings.tools.profile-full": "Full tool set",
  "windows.settings.tools.profile-core": "Core tools only",
  "windows.settings.tools.profile-agy-compact": "Antigravity compact profile",
  "windows.settings.tools.plugins-section": "Plugins (npm package names)",
  "windows.settings.tools.plugins-hint":
    "Each entry must be an npm package name, such as @scope/plugin or plugin-name.",
  "windows.settings.tools.plugins-risk":
    "Adding plugins loads third-party npm packages into the Browxai service and requires Windows Hello or password confirmation.",
  "windows.settings.tools.plugins-info-title": "Workspace and environment plugin notes",
  "windows.settings.tools.plugins-json-readable":
    "Workspace plugins.json file detected with {count} configured entries (read-only info).",
  "windows.settings.tools.plugins-json-unreadable":
    "Workspace plugins.json file detected, but it could not be read.",
  "windows.settings.tools.plugins-env-note": "Inherited from launch environment: {items}",
  "windows.settings.mcp.intro":
    "Connect or remove Browxai's local bridge in your Windows AI clients. Only connection status, config file path, and recommended tool profiles are shown here.",
  "windows.settings.mcp.refresh": "Refresh clients",
  "windows.settings.mcp.empty": "No supported Windows AI clients were detected on this PC.",
  "windows.settings.mcp.connect": "Connect",
  "windows.settings.mcp.update": "Update bridge",
  "windows.settings.mcp.remove": "Remove",
  "windows.settings.mcp.status-connected": "Connected",
  "windows.settings.mcp.status-not-connected": "Not connected",
  "windows.settings.mcp.status-not-installed": "Client not detected",
  "windows.settings.mcp.status-own-server": "Uses standalone server (update recommended)",
  "windows.settings.mcp.status-different-path": "Points to another Browxai path",
  "windows.settings.mcp.status-disabled": "Disabled in client config",
  "windows.settings.mcp.status-unreadable": "Config file unreadable or malformed",
  "windows.settings.mcp.profile-tip": "Recommended tool profile: {profile}",
  "windows.settings.mcp.action-updated": "Updated {client} configuration.",
  "windows.settings.mcp.action-removed": "Removed Browxai from {client}.",
  "windows.settings.mcp.action-updated-refresh-failed":
    "Updated {client} configuration, but could not refresh the status list right now. Click Refresh clients to check.",
  "windows.settings.mcp.action-removed-refresh-failed":
    "Removed Browxai from {client}, but could not refresh the status list right now. Click Refresh clients to check.",
  "windows.settings.mcp.action-no-change": "No changes were needed for {client}.",
  "windows.settings.mcp.config-path": "Config file: {path}",
  "windows.settings.general.intro":
    "Manage Windows sign-in startup, display language, and app status.",
  "windows.settings.general.startup-title": "Start at logon",
  "windows.settings.general.startup-desc":
    "Start Browxai automatically when you sign in to Windows.",
  "windows.settings.general.startup-readonly-note":
    "This setting controls Windows sign-in startup directly and stays available even when Browxai config is in read-only mode.",
  "windows.settings.general.startup-consent-title": "Enable Start at logon?",
  "windows.settings.general.startup-consent-body":
    "Because this is a standalone copy, Browxai will register a standard-user Task Scheduler logon entry for your account. You can remove it here anytime without administrator access.",
  "windows.settings.general.startup-consent-confirm": "Confirm and enable",
  "windows.settings.general.startup-open-windows": "Open Windows Startup Apps",
  "windows.settings.general.language-title": "Display language",
  "windows.settings.general.language-desc":
    "Switch the Browxai Settings display language immediately for this session.",
  "windows.settings.general.language-en": "English",
  "windows.settings.general.language-es": "Spanish (Español)",
  "windows.settings.general.setup-title": "Set up again",
  "windows.settings.general.setup-desc":
    "Walk through the guided Browxai setup again to review the service, AI tools, capabilities, and command line tool.",
  "windows.settings.general.setup-button": "Set up again",
  "windows.settings.general.command-title": "Command line tool",
  "windows.settings.general.command-desc": "Manage the browxai command for new terminal windows.",
  "windows.settings.general.updates-title": "Updates",
  "windows.settings.general.updates-desc":
    "Microsoft Store installs update automatically through the Store. Standalone copies stay on the version you installed.",
  "windows.settings.title.capabilities-enabled": "Capabilities",
  "windows.settings.title.approvals-confirm-required": "Confirmation checks",
  "windows.settings.title.sites-allowed-origins": "Allowed sites",
  "windows.settings.title.sites-blocked-origins": "Blocked sites",
  "windows.settings.title.sites-extra-schemes": "Extra URL schemes",
  "windows.settings.title.browser-disable-web-security": "Disable web security",
  "windows.settings.title.browser-chromium-sandbox": "Chromium OS sandbox",
  "windows.settings.title.tools-plugins": "Enabled plugins",
  "windows.settings.title.advanced-config-readonly": "Read-only config mode",
  "windows.settings.title.browser-engine": "Default browser engine",
  "windows.settings.title.browser-channel": "Chromium channel",
  "windows.settings.title.browser-firefox-channel": "Firefox channel",
  "windows.settings.title.browser-headless": "Headless browser sessions",
  "windows.settings.title.browser-automation-switch": "Restore automation flag",
  "windows.settings.title.browser-test-attributes": "Test ID attributes",
  "windows.settings.title.browser-hide-overlay-selectors": "Hide overlay selectors",
  "windows.settings.title.browser-action-timeout-ms": "Action timeout (ms)",
  "windows.settings.title.browser-default-device": "Default device preset",
  "windows.settings.title.browser-default-viewport": "Default viewport",
  "windows.settings.title.tools-extract-strict": "Strict extract hint keys",
  "windows.settings.title.tools-tool-list": "Tool list mode",
  "windows.settings.title.tools-tool-profile": "Tool profile",
  "windows.settings.title.storage-workspace": "Workspace folder",
  "windows.settings.title.storage-default-profile": "Default browser profile folder",
  "windows.settings.title.storage-extensions-dir": "Extra extensions folder",
  "windows.settings.title.diagnostics-retention-days": "Diagnostics retention (days)",
  "windows.settings.title.attach-cdp-endpoint": "Local browser attach endpoint",
  "windows.settings.title.attach-claim-existing": "Claim existing tabs on attach",
  "windows.settings.title.attach-pool-max": "Attach pool limit",
  "windows.settings.title.attach-lease-ttl-ms": "Attach lease timeout (ms)",
  "windows.settings.title.desktop-apps": "Apps that open without asking",
  "windows.settings.title.desktop-permaban": "Blocked desktop apps",
  "windows.settings.title.desktop-default-app": "Default desktop app",
  "windows.settings.title.desktop-ax-tree-apps": "Read web pages inside desktop apps",
  "windows.settings.title.desktop-ax-enhanced-apps": "Enhanced accessibility mode apps",
  "windows.settings.title.desktop-quit-on-close": "Quit launched app on close",
  "windows.settings.title.desktop-human-idle-ms": "Human-first idle pause (ms)",
  "windows.settings.title.desktop-max-inputs-per-second": "Max desktop inputs per second",
  "windows.settings.title.desktop-max-inputs": "Max desktop inputs per session",
  "windows.settings.title.desktop-max-launches": "Max desktop launches per session",
  "windows.settings.title.desktop-max-focus": "Max desktop focus calls per session",
  "windows.settings.title.desktop-max-nodes": "Desktop tree max nodes",
  "windows.settings.title.desktop-max-snapshot-ms": "Desktop tree snapshot deadline (ms)",
  "windows.settings.title.phones-ios-target": "iOS target mode",
  "windows.settings.title.phones-ios-device": "iOS device",
  "windows.settings.title.phones-ios-app-id": "iOS app ID",
  "windows.settings.title.phones-ios-app-path": "iOS app path",
  "windows.settings.title.phones-ios-wda-url": "iOS WebDriverAgent URL",
  "windows.settings.title.phones-ios-device-allowlist": "Allowed iOS devices",
  "windows.settings.title.phones-ios-device-apps": "Allowed iOS device apps",
  "windows.settings.title.phones-ios-device-url-schemes": "Allowed iOS deep link schemes",
  "windows.settings.title.phones-ios-device-max-installs": "Max iOS installs per session",
  "windows.settings.title.phones-ios-device-max-launches": "Max iOS launches per session",
  "windows.settings.title.phones-ios-device-max-deep-links": "Max iOS deep links per session",
  "windows.settings.title.phones-ios-device-max-inputs": "Max iOS inputs per session",
  "windows.settings.title.phones-ios-device-max-inputs-per-second": "Max iOS inputs per second",
  "windows.settings.title.phones-android-app-serial": "Android device serial",
  "windows.settings.title.attach-android-serial": "Android Chrome attach serial",
  "windows.settings.title.phones-android-device-allowlist": "Allowed Android devices",
  "windows.settings.title.phones-android-device-apps": "Allowed Android device apps",
  "windows.settings.title.phones-android-app-id": "Android app package",
  "windows.settings.title.phones-android-device-url-schemes": "Allowed Android deep link schemes",
  "windows.settings.title.phones-android-device-max-installs": "Max Android installs per session",
  "windows.settings.title.phones-android-device-max-launches": "Max Android launches per session",
  "windows.settings.title.phones-android-device-max-deep-links":
    "Max Android deep links per session",
  "windows.settings.title.phones-android-device-max-inputs": "Max Android inputs per session",
  "windows.settings.title.phones-android-device-max-inputs-per-second":
    "Max Android inputs per second",
  "windows.settings.title.attach-android-webview-app": "Android WebView package",
  "windows.settings.title.attach-android-target-id": "Android target ID",
  "windows.settings.title.attach-android-target-url": "Android target URL",
  "windows.settings.title.credentials-require-masked-input": "Require masked password input",
  "windows.settings.title.credentials-provider": "Password manager provider",
  "windows.settings.title.credentials-origins": "Credential account sites",
  "windows.settings.title.credentials-oathtool-bin": "Oathtool command path",
  "windows.settings.title.credentials-one-password-bin": "1Password command path",
  "windows.settings.title.credentials-bitwarden-bin": "Bitwarden command path",
  "windows.settings.title.credentials-lastpass-bin": "LastPass command path",
  "windows.settings.title.credentials-captcha-provider": "Captcha provider",
  "windows.settings.title.credentials-captcha-api-base": "Captcha API base URL",
  "windows.settings.title.credentials-captcha-poll-ms": "Captcha poll interval (ms)",
  "windows.settings.title.credentials-captcha-timeout-ms": "Captcha timeout (ms)",
  "windows.settings.title.credentials-native-secret-names": "Saved secret names",
  "windows.settings.title.credentials-oathtool-seeds": "Oathtool codes",
  "windows.settings.title.credentials-captcha-api-key": "Captcha API key",
  "windows.settings.title.launcher-socket": "Background service socket",
  "windows.settings.title.launcher-operator-socket": "Approval channel socket",
  "windows.settings.title.launcher-operator-token": "Approval channel secret",
  "windows.settings.title.trust-desktop-helper-socket": "Desktop helper socket override",
  "windows.settings.title.trust-desktop-helper-path": "Desktop helper program override",
  "windows.settings.title.trust-desktop-helper-dir": "Desktop helper folder override",
  "windows.settings.title.trust-desktop-helper-pipe": "Desktop helper pipe override",
  "windows.settings.title.trust-desktop-helper-allow-unsigned-peer":
    "Allow unsigned desktop helper connection",
  "windows.settings.title.trust-android-pinch-dex-path": "Android helper package override",

  // Windows First-Run Experience Wizard (RFC 0024 / RFC 0028 W4)
  "windows.wizard.window-title-review": "Set up again",
  "windows.wizard.load-error.title": "Couldn't check Browxai",
  "windows.wizard.load-error.body":
    "Browxai couldn't read its current setup state. Try again, or close this window and reopen it from the tray.",
  "windows.wizard.load-error.retry": "Try again",
  "windows.wizard.write-error":
    "Couldn't save your setup progress. Nothing moved forward. Try again.",
  "windows.wizard.write-retry": "Retry",
  "windows.wizard.record.corrupt-notice":
    "Your saved setup record couldn't be read. Continuing will back it up and repair it.",
  "windows.wizard.record.newer-version-notice":
    "Your setup record was saved by a newer version of Browxai and will not be overwritten.",
  "windows.wizard.welcome.summary":
    "Browxai lets your AI tools use a browser, and with your permission, the apps on this Windows PC.",
  "windows.wizard.welcome.updates-title": "Updates",
  "windows.wizard.welcome.updates-note":
    "Microsoft Store installs receive updates automatically. Standalone copies stay on the version you installed.",
  "windows.wizard.service.startup-note":
    "Optional: turn on Start at logon so Browxai is ready when you sign in to Windows.",
  "windows.wizard.service.next-disabled-hint":
    "Start the background service to continue, or choose Skip for now.",
  "windows.wizard.clients.intro":
    "Connect Browxai to an AI tool installed on this PC. Nothing changes until you choose Connect.",
  "windows.wizard.clients.status-not-found": "Not found",
  "windows.wizard.clients.terminal-fallback-title": "Connect from a terminal instead",
  "windows.wizard.clients.terminal-fallback-body":
    "If your AI tool isn't detected here, install it first or run this command once in PowerShell:",
  "windows.wizard.clients.disabled-readonly":
    "Connect is disabled because Browxai configuration is locked in read-only mode.",
  "windows.wizard.clients.disabled-no-launcher":
    "Connect is unavailable because the bundled browxai launcher was not found in this copy of Browxai.",
  "windows.wizard.consent.desktop-subtitle":
    "Let agents ask to read and control Windows apps you allow. Turning this on asks for Windows Hello or your Windows password.",
  "windows.wizard.consent.applies-on-continue": "Your choice applies when you choose Continue.",
  "windows.wizard.consent.approvals-line-2":
    "Some answers and settings ask for Windows Hello or your Windows password.",
  "windows.wizard.consent.confirm-on-body":
    "Agents connected to Browxai will be able to ask to read or control Windows apps you allow. Browxai still asks before opening an app.",
  "windows.wizard.consent.auth-reason": "confirm turning on Windows desktop apps for Browxai",
  "windows.wizard.example.sample-app": "Notepad",
  "windows.wizard.example.sample-session": "Example assistant",
  "windows.wizard.example.sample-summary": "Open Notepad to read your meeting checklist",
  "windows.wizard.example.title": "Let AI open {appName}?",
  "windows.wizard.example.identity": "notepad.exe (Signed by Example Publisher)",
  "windows.wizard.example.body":
    "Requested by {session}: {summary}. On a real request, Windows Hello or your Windows password confirms Allow.",
  "windows.wizard.example.feedback-allow":
    "Example only: you pressed Allow. No request was approved and nothing was saved.",
  "windows.wizard.example.feedback-deny":
    "Example only: you pressed Deny. No request was sent and nothing was saved.",
  "windows.wizard.command.headline": "Use browxai in PowerShell or Command Prompt",
  "windows.wizard.command.status-alias": "browxai is ready to run in new terminal windows.",
  "windows.wizard.command.status-user-bin":
    "browxai is ready to run in new terminal windows from your personal Browxai folder.",
  "windows.wizard.command.needs-repair":
    "The browxai command needs repair because it points to an older copy of Browxai.",
  "windows.wizard.command.can-install":
    "Adds the browxai command to your personal Browxai folder and makes the browxai command available in new terminals.",
  "windows.wizard.command.installed":
    "Installed browxai in your personal Browxai folder. Open a new terminal window to use it.",
  "windows.wizard.command.repaired":
    "Repaired the browxai command for this copy of Browxai. Open a new terminal window to use it.",
  "windows.wizard.command.removed":
    "Removed the browxai command from your personal Browxai folder.",
  "windows.wizard.command.remove-failed":
    "Couldn't remove the browxai command right now. Try again.",
  "windows.wizard.command.action-repair": "Repair",
  "windows.wizard.command.action-remove": "Remove",
  "windows.wizard.command.unavailable":
    "The bundled browxai launcher was not found in this copy of Browxai. Reinstall Browxai or check your installation folder, then try again.",
  "windows.wizard.command.shadowed-summary":
    "Another browxai command already takes priority in your terminal, so Browxai left it alone.",
  "windows.wizard.command.rollback-incomplete":
    "Couldn't finish updating your terminal command list, and Browxai couldn't clean up the command file. A browxai command file may still remain in your personal Browxai folder.",
  "windows.wizard.command.remove-partial":
    "Removed Browxai from your terminal command list, but couldn't delete the command file in your personal Browxai folder. Try removing it again.",
  "windows.wizard.command.machine-path-unreadable":
    "Couldn't read the system command list, so Browxai couldn't check whether another browxai command takes priority.",
  "windows.wizard.command.path-length-warning":
    "Installed browxai, but your combined command list is over 2,048 characters. Some older tools may not find commands near the end.",
  "windows.wizard.command.path-too-long":
    "Couldn't add browxai because your combined command list would exceed the Windows 32,767-character limit.",

  // updates.*: the Settings pane's Updates section (the check, its notes and its messages).
  "updates.check-button": "Check for Updates...",
  "updates.open-release-page": "Open release page",
  "updates.hint.available": "Update available: {version}",
  "updates.auto-check.title": "Check for updates automatically",
  "updates.auto-check.on-detail":
    "Browxai asks GitHub once a day whether a newer version exists. It sends nothing about you. A new version shows up a day after its release, or at once when you press Check for Updates...",
  "updates.auto-check.off-detail":
    "Browxai makes no update request until you press Check for Updates...",
  "updates.auto-check.locked-detail": "Fix or remove the update state file to change this.",
  "updates.auto-install.title": "Install updates automatically",
  "updates.auto-install.detail":
    "Not available yet. This version of Browxai can check for updates but can't install them.",
  "updates.available.detail":
    "This version of Browxai can't install updates yet. Download {version} from the release page, then replace Browxai in Applications.",
  "updates.available.detail-url":
    "This version of Browxai can't install updates yet. Download {version} from {url}, then replace Browxai in Applications.",
  "updates.available.released": "Released {date}.",
  "updates.status.checking": "Checking for updates...",
  "updates.status.available": "Browxai {version} is available.",
  "updates.status.downloading": "Downloading {version}...",
  "updates.status.verifying": "Verifying {version}...",
  "updates.status.ready": "{version} is ready to install.",
  "updates.status.installing": "Installing {version}...",
  "updates.last-checked": "Last checked {time}.",
  "updates.status.up-to-date": "Browxai {version} is up to date.",
  "updates.status.stale-available":
    "Not checked since Browxai started. The last check, at {time}, found a newer version.",
  "updates.status.last-failed": "The last check, at {time}, got no answer.",
  "updates.status.state-problem":
    "Automatic checks are off because the update state file could not be used.",
  "updates.status.auto-off": "Automatic checks are off. Not checked yet.",
  "updates.status.not-checked": "Not checked yet. Browxai checks once a day.",
  "updates.status.already-ran":
    "A newer version than {version} has already run on this Mac, so Browxai does not offer it again.",
  "updates.status.rate-limited-until":
    "GitHub asked Browxai to wait. The next check can run after {time}.",
  "updates.status.rate-limited": "GitHub asked Browxai to wait.",
  "updates.failure.unreachable": "Could not reach GitHub.",
  "updates.failure.tls": "The secure connection to GitHub was refused.",
  "updates.failure.redirect": "GitHub sent Browxai to an address it does not accept.",
  "updates.failure.too-large": "GitHub's answer was larger than Browxai accepts.",
  "updates.failure.sign-in": "GitHub asked for a sign-in, which Browxai does not do.",
  "updates.failure.mismatch": "GitHub's answer did not match the request.",
  "updates.failure.server": "GitHub had a problem and could not answer.",
  "updates.failure.not-found": "GitHub could not find the latest release.",
  "updates.failure.refused": "GitHub refused the request.",
  "updates.failure.unexpected": "GitHub gave an answer Browxai does not understand.",
  "updates.failure.network": "A network error stopped the check.",
  "updates.failure.own-version": "Browxai could not read its own version.",
  "updates.failure.own-mac": "Browxai could not tell which kind of Mac this is.",
  "updates.failure.no-download":
    "A newer version of Browxai was released, but it has no download for this Mac that Browxai accepts.",
  "updates.failure.unreadable": "GitHub's answer about the latest release could not be read.",
  "updates.failure.generic": "The update check did not finish.",
  "updates.advice.connection": "Check your internet connection, then try again.",
  "updates.advice.secure": "Check any VPN or proxy and your Mac's date and time, then try again.",
  "updates.advice.retry": "Try again in a few minutes.",
  "updates.advice.release-page": "Open the release page to look for a newer version yourself.",
  "updates.advice.check-again": "Press Check for Updates... to see where things stand now.",
  "updates.refusal.busy": "A check is already running.",
  "updates.refusal.too-soon": "Browxai checked less than a minute ago. Try again after {time}.",
  "updates.refusal.rate-limited": "GitHub asked Browxai to wait. Try again after {time}.",
  "updates.toggle.on": "Automatic update checks are on.",
  "updates.toggle.off":
    "Automatic update checks are off. Browxai makes no update request until you check by hand.",
  "updates.notes.empty": "This release has no notes.",
  "updates.notes.unreadable": "Browxai cannot show these notes.",
  "updates.notes.truncated": "Browxai shortened these notes.",
  "updates.notes.full-hint": "The release page has all of them.",
  "updates.notes.accessibility": "Release notes for Browxai {version}",
  "updates.months": "Jan,Feb,Mar,Apr,May,Jun,Jul,Aug,Sep,Oct,Nov,Dec",

  "prompt.human.control.region": "Browxai prompt",
  "prompt.human.control.brand": "From Browxai. Only you can answer this.",
  "prompt.human.control.title.acknowledge": "An AI is waiting for you",
  "prompt.human.control.title.confirm": "An AI needs a yes or no",
  "prompt.human.control.title.choose": "An AI needs you to choose",
  "prompt.human.control.title.input": "An AI needs an answer",
  "prompt.human.control.button.done": "Done",
  "prompt.human.control.button.cancel": "Cancel",
  "prompt.human.control.button.yes": "Yes",
  "prompt.human.control.button.no": "No",
  "prompt.human.control.button.ok": "Send answer",
  "prompt.human.control.choice": "Choice",
  "prompt.human.control.field": "Your answer",
  "prompt.human.control.notice.input":
    "This page can see what you type here. Don't type a password.",
  "prompt.human.control.notice.secret":
    "This answer is secret, so there is no field here. In DevTools, pick the {world} console context and call {call}.",
  "prompt.human.control.click-again": "That click didn't count. Click again.",
  "prompt.human.control.sent": "Sent.",
  "prompt.human.control.cue": "Check phrase: {cue}",
  "prompt.human.control.inert":
    "A dialog on the page blocks these buttons. Close it, or answer in DevTools.",
  "prompt.human.control.button.not-yet": "Not yet",
  "prompt.human.control.countdown": "Sign-in detected, continuing in {seconds} s",

  ...DESKTOP_EN,
} as const satisfies Readonly<Record<string, string>>;

/** Every key the CLI catalogs carry. */
export type MessageKey = keyof typeof EN;
