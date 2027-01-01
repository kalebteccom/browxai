// English desktop app permission prompt, Settings, notice, and agent refusal
// copy (RFC 0025 section 5). Spread into EN in catalog-en.ts so the CLI,
// daemon, and generated macOS .strings files share one catalog.

export const DESKTOP_EN = {
  // 1. Desktop App Permission Prompts
  "prompt.desktop.ask.open.title": "Let AI use {appName}?",
  "prompt.desktop.ask.launch.title": "Let AI open {appName}?",
  "prompt.desktop.ask.open.body": "An AI wants to use {appName}.",
  "prompt.desktop.ask.launch.body": "An AI wants to open {appName}.",
  "prompt.desktop.signer.apple": "Made by Apple.",
  "prompt.desktop.signer.identifiedDeveloper": "By {developerName}.",
  "prompt.desktop.signer.unsigned": "Unsigned app (unverified developer).",
  "prompt.desktop.actionLine.open": "Action: click, type, and read windows.",
  "prompt.desktop.actionLine.launch": "Action: open this app.",
  "prompt.desktop.risk.browser":
    "{appName} is a browser. AI can see pages and your signed-in accounts.",
  "prompt.desktop.risk.terminal":
    "{appName} is a terminal. AI can run commands and reach any file.",
  "prompt.desktop.risk.scriptEditor":
    "{appName} runs automations. AI can write and run scripts as you.",
  "prompt.desktop.risk.passwordManager":
    "{appName} holds secrets. AI could see your passwords and private keys.",
  "prompt.desktop.risk.systemTool":
    "{appName} is a system tool. AI can view activity or change Mac settings.",
  "prompt.desktop.risk.installer":
    "{appName} manages software. AI can install, update, or remove apps.",
  "prompt.desktop.risk.remoteAccess":
    "{appName} connects to other computers. AI could control those devices.",
  "prompt.desktop.risk.security":
    "{appName} is a security tool. AI can view logs or change Mac accounts.",
  "prompt.desktop.risk.fileManager":
    "{appName} accesses your files. AI can open, move, or delete files.",
  "prompt.desktop.risk.unsigned":
    "{appName} isn't signed. Only allow it if you trust where it came from.",
  "prompt.desktop.risk.unknown": "{appName} has broad access. AI may reach data outside this app.",
  "prompt.desktop.risk.axTree": "Can also read and act on web pages inside {appName}.",
  "prompt.desktop.risk.backgroundInput": "Can act inside {appName} in the background.",
  "prompt.agentNameLine": 'Agent label (unverified): "{agentName}"',
  "prompt.authLine": "Touch ID, Apple Watch, or Mac password confirms Allow.",
  "prompt.desktop.always.label": "Don't ask again for {appName}",
  "prompt.desktop.always.help":
    "Adds {appName} to Apps that open without asking. Remove it in {settingsPlace}.",
  "prompt.desktop.always.helpHighReach":
    "AI opens {appName} with no prompt. Each use is noted. Remove in {settingsPlace}.",
  "prompt.button.deny": "Deny",
  "prompt.button.allow": "Allow",
  "prompt.desktop.authReason.once.open": "let AI use {appName}",
  "prompt.desktop.authReason.once.launch": "let AI open {appName}",
  "prompt.desktop.authReason.always": "stop asking for {appName}",
  "prompt.appNameFallback": "an unnamed app",
  "prompt.desktop.category.browser": "a web browser",
  "prompt.desktop.category.terminal": "a terminal",
  "prompt.desktop.category.scriptEditor": "an automation app",
  "prompt.desktop.category.passwordManager": "a password manager",
  "prompt.desktop.category.systemTool": "a system tool",
  "prompt.desktop.category.installer": "a software installer",
  "prompt.desktop.category.remoteAccess": "a remote access app",
  "prompt.desktop.category.security": "a security tool",
  "prompt.desktop.category.fileManager": "a file manager",
  "prompt.desktop.category.unsigned": "an unsigned app",
  "prompt.desktop.category.unknown": "a broad-access app",

  // 2. Other Confirmation, Scope & Human Prompts
  "prompt.scope.navigate_off_allowlist.title": "Open a website outside your allowed sites?",
  "prompt.scope.navigate_off_allowlist.lead":
    "An AI agent wants to visit a website that isn't on your allowed sites list.",
  "prompt.scope.byob_action.title": "Allow an action in your browser?",
  "prompt.scope.byob_action.lead":
    "An AI agent wants to act in your connected browser, where you may be signed in.",
  "prompt.scope.native_device_app.title": "Allow an app on your phone?",
  "prompt.scope.native_device_app.lead":
    "An AI agent wants to open or install an app on your connected phone.",
  "prompt.scope.native_desktop_app.title": "Allow a desktop app?",
  "prompt.scope.native_desktop_app.lead": "An AI agent wants to use an app on your Mac.",
  "prompt.scope.native_secret_type.title": "Allow filling in a saved password?",
  "prompt.scope.native_secret_type.lead":
    "An AI agent wants to type a saved password into a field. The password stays hidden.",
  "prompt.scope.permission.title": "Allow a website permission?",
  "prompt.scope.permission.lead": "A website is asking for a browser permission.",
  "prompt.scope.notification.title": "Allow website notifications?",
  "prompt.scope.notification.lead": "A website wants to show notifications.",
  "prompt.scope.other.title": "Allow this AI action?",
  "prompt.scope.other.lead": "Browxai paused this action until you choose Allow or Deny.",
  "prompt.scope.authReason.native_desktop_app": "let an AI agent open a desktop app",
  "prompt.scope.authReason.native_device_app": "let an AI agent open an app on your phone",
  "prompt.scope.authReason.native_secret_type": "let an AI agent fill a saved password",
  "prompt.scope.authReason.fallback": "let an AI agent continue",
  "prompt.generic.onceOnly": "Allow applies only to this one request.",
  "prompt.generic.truncated": "Some text was shortened to fit here.",
  "prompt.generic.requestLine": 'Request (not verified): "{summary}"',
  "prompt.generic.toolLine": "Action requested: {tool}",
  "prompt.generic.checkLine": "Safety check: {check}",
  "prompt.generic.appPhoneLine": "Phone app: {appName}",
  "prompt.generic.appLine": "App: {appName}",
  "prompt.generic.categoryLine": "App type: {category}",
  "prompt.generic.emptyValue": "(none)",
  "prompt.human.acknowledge.title": "An AI agent is waiting for you",
  "prompt.human.acknowledge.lead": "Finish the step below, then click OK. Click Stop to cancel.",
  "prompt.human.confirm.title": "An AI agent has a yes or no question",
  "prompt.human.confirm.lead": "Your answer is sent back to the agent. Press Escape to cancel.",
  "prompt.human.choose.title": "An AI agent wants you to pick an option",
  "prompt.human.choose.lead": "Your choice is sent back to the agent. Click Cancel to skip.",
  "prompt.human.choose.placeholder": "Pick an option",
  "prompt.human.input.title": "An AI agent wants you to type an answer",
  "prompt.human.input.lead": "What you type is sent back to the agent. Click Cancel to skip.",
  "prompt.human.input.secretHint": "Your text stays hidden as you type.",
  "prompt.human.messageLine": 'Message from agent (not verified): "{message}"',
  "prompt.human.choicesHeading": "Options from agent (not verified):",
  "prompt.human.emptyChoice": "(empty)",
  "prompt.human.omittedChoices.one": "{count} more option wasn't shown.",
  "prompt.human.omittedChoices.other": "{count} more options weren't shown.",
  "prompt.human.button.ok": "OK",
  "prompt.human.button.abort": "Stop",
  "prompt.human.button.no": "No",
  "prompt.human.button.yes": "Yes",
  "prompt.human.button.cancel": "Cancel",
  "prompt.human.button.choose": "Choose",
  "prompt.human.inputTooLong":
    "Your answer was over {max} characters, so the question was cancelled.",
  "prompt.human.abandon.expired": "An agent's question timed out before it was answered.",
  "prompt.human.abandon.cancelled": "An agent cancelled its question.",
  "prompt.human.abandon.detected": "Sign-in was detected, so the agent's question closed.",
  "prompt.human.abandon.disconnected": "An agent's question closed because Browxai disconnected.",
  "prompt.auth.noun.open": "app access",
  "prompt.auth.noun.launch": "app launch",
  "prompt.auth.noun.request": "request",
  "prompt.auth.cancelled": "You cancelled verification, so the {noun} was denied.",
  "prompt.auth.failed": "Verification failed, so the {noun} was denied.",
  "prompt.auth.unavailable":
    "Your Mac couldn't check Touch ID or your password, so the {noun} was denied.",
  "prompt.abandon.expired": "An approval prompt timed out and was denied.",
  "prompt.abandon.cancelled": "An approval prompt was cancelled by the agent.",
  "prompt.abandon.disconnected": "An approval prompt closed because Browxai disconnected.",

  // 3. Settings: Apps that open without asking, Blocked apps, Feature & Web Page Reading Sheets
  "settings.desktopApps.settingsPlace": "Settings > Desktop Apps",
  "settings.desktopApps.allow.title": "Apps that open without asking",
  "settings.desktopApps.allow.subtitle": "Agents open these apps with no prompt and no Touch ID.",
  "settings.desktopApps.allow.rule":
    "Every other app is still allowed, but Browxai asks you first. Blocked apps stay blocked.",
  "settings.desktopApps.allow.empty":
    "No apps here yet. Browxai asks you before an agent opens any app. Add one you trust to skip that.",
  "settings.desktopApps.allow.riskTag": "Broad access: {riskClass}",
  "settings.desktopApps.allow.stillAsksTag": "Still asks each time",
  "settings.desktopApps.allow.envTag": "From environment",
  "settings.desktopApps.allow.lastUsed": "Last used {date}",
  "settings.desktopApps.allow.lastUsedNever": "Not used yet",
  "settings.desktopApps.allow.conflictTag": "Always blocked",
  "settings.desktopApps.allow.needsVerifyTag": "Asks until verified",
  "settings.desktopApps.allow.add.title": "Skip asking for {appName}?",
  "settings.desktopApps.allow.add.body":
    "Agents will open {appName} with no prompt. Every other app still asks.",
  "settings.desktopApps.allow.add.bodyHighReach":
    "{appName} is {riskClass}. Agents will open it with no prompt.",
  "settings.desktopApps.allow.add.riskLine":
    "Agents can control it and read what is on its screen, which can reach other apps and signed-in accounts.",
  "settings.desktopApps.allow.add.staysLine":
    "It stays on the list until you remove it. Each use shows a notice and is logged.",
  "settings.desktopApps.allow.add.conflictNote":
    "{appName} is blocked, so it stays blocked until you unblock it.",
  "settings.desktopApps.allow.add.authNote":
    "Next, confirm with Touch ID, your Apple Watch, or your Mac password.",
  "settings.desktopApps.allow.add.cancel": "Cancel",
  "settings.desktopApps.allow.add.confirm": "Add to list",
  "settings.desktopApps.allow.remove.title": "Remove {appName}?",
  "settings.desktopApps.allow.remove.body":
    "Browxai will ask before an agent opens {appName} again.",
  "settings.desktopApps.allow.remove.envStillActive":
    "{appName} is also set by your environment, so that rule stays active.",
  "settings.desktopApps.allow.remove.cancel": "Cancel",
  "settings.desktopApps.allow.remove.confirm": "Remove",
  "settings.desktopApps.allow.revokeAll.title": "Remove every app from this list?",
  "settings.desktopApps.allow.revokeAll.body.one":
    "This removes {count} app from the list. Browxai will ask before an agent opens it again.",
  "settings.desktopApps.allow.revokeAll.body.other":
    "This removes {count} apps from the list. Browxai will ask before an agent opens them again.",
  "settings.desktopApps.allow.revokeAll.cancel": "Cancel",
  "settings.desktopApps.allow.revokeAll.confirm": "Remove all",
  "settings.desktopApps.default.tag": "Default",
  "settings.desktopApps.default.title": "Make {appName} the default?",
  "settings.desktopApps.default.body": "When an agent names no app, Browxai opens {appName}.",
  "settings.desktopApps.default.restart":
    "Browxai saves this and restarts its service, which closes everything agents have open.",
  "settings.desktopApps.default.button": "Make default",
  "settings.desktopApps.default.confirm": "Make default",
  "settings.desktopApps.default.confirmRestart": "Make default and restart",
  "settings.desktopApps.default.cancel": "Cancel",
  "settings.desktopApps.ban.title": "Blocked apps",
  "settings.desktopApps.ban.subtitle":
    "AI agents can never open these apps, and Browxai won't ask you.",
  "settings.desktopApps.ban.empty":
    "No apps blocked yet. Add any app you never want AI agents to touch.",
  "settings.desktopApps.ban.envTag": "From environment",
  "settings.desktopApps.ban.builtInLine":
    "Browxai, System Settings, and Mac security dialogs are always blocked for safety.",
  "settings.desktopApps.ban.add.title": "Block {appName}?",
  "settings.desktopApps.ban.add.body":
    "AI agents won't be able to open {appName}, and Browxai won't prompt you for it.",
  "settings.desktopApps.ban.add.overridesAllow":
    "{appName} opens without asking today. Blocking it wins right away.",
  "settings.desktopApps.ban.add.cancel": "Cancel",
  "settings.desktopApps.ban.add.confirm": "Block app",
  "settings.desktopApps.ban.remove.title": "Unblock {appName}?",
  "settings.desktopApps.ban.remove.body":
    "AI agents can ask to use {appName} again. Browxai will still ask you first.",
  "settings.desktopApps.ban.remove.authNote":
    "Next, confirm with Touch ID, your Apple Watch, or your Mac password.",
  "settings.desktopApps.ban.remove.cancel": "Cancel",
  "settings.desktopApps.ban.remove.confirm": "Unblock",
  "settings.desktopApps.authReason.allowAdd": "stop asking for {appName}",
  "settings.desktopApps.authReason.banRemove": "unblock {appName}",
  "settings.desktopApps.authReason.confirmMigrated": "confirm {appName}",
  "settings.desktopApps.sealBroken.title": "Saved app permissions were paused",
  "settings.desktopApps.sealBroken.body":
    "Browxai couldn't verify your list of apps that open without asking. Blocked apps still apply.",
  "settings.desktopApps.sealBroken.button": "Review",
  "settings.desktopApps.liveLater": "Saved. This change takes effect the next time Browxai starts.",
  "settings.desktopApps.blockNotLive":
    "The running Browxai service has not received this block yet. It applies when the service next connects or starts.",
  "settings.desktopApps.searchPlaceholder": "Search",
  "settings.desktopApps.searchNoMatches": "No matching apps.",
  "settings.desktopApps.saved": "Saved.",
  "settings.desktopApps.reading":
    "Browxai is still reading desktop app permissions. Nothing was changed.",
  "settings.desktopApps.applyFailed":
    "Could not apply that desktop app change. Reload and try again.",
  "settings.desktopApps.authRequired": "Verification is required before saving this change.",
  "settings.desktopApps.signerReverifyFailed":
    "Could not verify {appName}'s app signature. Nothing was saved.",
  "settings.desktopApps.pickerEmpty": "No eligible installed apps found.",
  "settings.desktopApps.refused.unsigned":
    "Browxai can only add apps with a verified developer signature. Nothing was changed.",
  "settings.desktopApps.refused.duplicate": "That app is already on the list. Nothing was changed.",
  "settings.desktopApps.refused.devTool":
    "Developer tools keep asking each time, so this app can't be added. Nothing was changed.",
  "settings.desktopApps.refused.builtIn":
    "Browxai always blocks that app for safety, so it can't be added.",
  "settings.desktopApps.refused.full": "The list is full. Remove an app first.",
  "settings.desktopApps.refused.fileUnusable":
    "The settings file can't be used right now. Nothing was changed.",
  "settings.capability.turnOn.title": "Turn on {featureName}?",
  "settings.capability.turnOff.title": "Turn off {featureName}?",
  "settings.capability.tier.default":
    "On by default. Turning it off limits what connected AI agents can do.",
  "settings.capability.tier.standard":
    "Off by default. Connected agents gain the tools below inside Browxai's workspace.",
  "settings.capability.tier.highReach":
    "Broad access. Any connected agent can use this. Turn it off when you're done.",
  "settings.capability.tier.humanGate":
    "This skips a confirmation prompt that normally asks you first.",
  "settings.capability.saveRestart.none":
    "Browxai will save this setting and restart in the background.",
  "settings.capability.saveRestart.active.one":
    "Browxai will save this setting and restart. {count} active task will close.",
  "settings.capability.saveRestart.active.other":
    "Browxai will save this setting and restart. {count} active tasks will close.",
  "settings.capability.authNote":
    "Next, macOS asks for Touch ID, your Apple Watch, or your Mac password.",
  "settings.capability.authReason": "turn on {featureNames} in Settings",
  "settings.capability.auth.cancelled":
    "You cancelled verification, so {featureNames} stayed unchanged.",
  "settings.capability.auth.failed": "Verification failed, so {featureNames} stayed unchanged.",
  "settings.capability.auth.unavailable":
    "Touch ID and password checks are unavailable, so {featureNames} stayed unchanged.",
  "settings.capability.button.cancel": "Cancel",
  "settings.capability.button.turnOnRestart": "Turn on and restart",
  "settings.capability.button.turnOffRestart": "Turn off and restart",
  "settings.axTree.row.label": "Read web pages",
  "settings.axTree.row.onHint": "AI agents can read web pages shown inside {appName}.",
  "settings.axTree.sheet.title": "Read pages in {appName}?",
  "settings.axTree.sheet.offTitle": "Stop reading {appName}?",
  "settings.axTree.sheet.reach":
    "AI can read and act on any website open in {appName} without extra site checks.",
  "settings.axTree.sheet.caveat":
    "While active, other Mac accessibility apps can also read pages in {appName}.",
  "settings.axTree.sheet.passwordNote":
    "Password fields stay hidden only when {appName} marks them as password fields.",
  "settings.axTree.sheet.learnMore": "What this shares",
  "settings.axTree.authReason": "read pages in {appName}",
  "settings.axTree.disabled.notRunning": "Desktop controls aren't running right now.",
  "settings.axTree.disabled.unsupported":
    "This version of Browxai doesn't support reading web pages inside desktop apps.",
  "settings.axTree.button.turnOn": "Turn on",
  "settings.axTree.button.turnOff": "Turn off",
  "settings.axTree.inherited.replaced":
    "Your settings file replaces the launch environment's web-reading list.",
  "settings.axTree.inherited.passedThrough":
    "Reading web pages is set by the launch environment for {apps} (read-only).",

  // 4. Passive Notices
  "prompt.desktop.persistFailed":
    "Allowed {appName} once, but couldn't save it. Next time will ask.",
  "prompt.desktop.persistSaved": "{appName} now opens without asking.",
  "prompt.desktop.alwaysUsed": "An AI agent opened {appName} without asking (it is on your list).",
  "prompt.desktop.alwaysUsed.action": "Open Settings",

  // 5. Agent-Visible Refusal & Warning Text
  "agent.desktop.needsPerson":
    '"{identity}" requires live approval ({code}). Open the Browxai app to approve it, or configure it in the desktop apps environment setting.',
  "agent.desktop.self":
    '"{identity}" is Browxai itself, so {verb} was refused ({code}). Agents can never control Browxai\'s own windows.',
  "agent.desktop.highReach":
    '"{identity}" requires your direct approval before an agent can use it ({code}).',
  "agent.desktop.notAllowlisted":
    "That desktop app is not on the allowed desktop apps list, or the list is empty ({code}). Add it to the desktop apps list and restart.",
  "agent.desktop.permabanned":
    '"{identity}" is on the blocked apps list, so {verb} was refused without prompting ({code}).',
  "agent.desktop.persistFailed":
    '"{identity}" opened for this request, but it could not be added to the apps that open without asking. The next open will ask again.',
  "agent.desktop.promptBusy":
    'Another desktop app approval prompt is already waiting ({code}). Wait for it to finish before requesting "{identity}".',
  "agent.desktop.cooldown":
    'Requests for "{identity}" are paused for {minutes} minutes after three recent denials ({code}).',
  "agent.desktop.noTarget":
    "Multiple desktop apps are listed and no default app is configured ({code}). Specify which app to open or set a default app.",
} as const satisfies Readonly<Record<string, string>>;

/** Every desktop prompt, Settings, notice, and agent refusal key. */
export type DesktopMessageKey = keyof typeof DESKTOP_EN;
