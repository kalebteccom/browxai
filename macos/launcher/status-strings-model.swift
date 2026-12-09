// Pure localized string lookup and single-pass `{name}` placeholder rendering
// for the macOS app's generated `.strings` catalogs
// (macos/launcher/{en,es}.lproj/Localizable.strings, RFC 0025 section 5.1).
//
// SECURITY: `renderAppString` substitutes `{placeholder}` in a single forward
// scan over the template, so an untrusted parameter value containing `{other}`
// is never re-interpolated.
//
// In Browxai.app, `AppStrings.mainBundle` reads macOS's localized bundle table
// (English or Spanish per the user's locale) and falls back to the pinned
// English table when running as a standalone binary without an `.lproj` bundle.
// `status-strings-check.swift` pins `promptStringsEnglishFallback` 1:1 to
// `macos/launcher/en.lproj/Localizable.strings`.

import Foundation

/// Single-pass `{name}` placeholder substitution over `template`.
/// Unknown placeholders remain intact; substituted values are never re-scanned.
func renderAppString(_ template: String, params: [String: String]) -> String {
    guard !params.isEmpty, template.contains("{") else { return template }
    var out = ""
    out.reserveCapacity(template.count + 32)
    var i = template.startIndex
    while i < template.endIndex {
        if template[i] == "{",
            let close = template[template.index(after: i)...].firstIndex(of: "}")
        {
            let name = String(template[template.index(after: i)..<close])
            if let value = params[name] {
                out.append(value)
                i = template.index(after: close)
                continue
            }
        }
        out.append(template[i])
        i = template.index(after: i)
    }
    return out
}

/// Injectable localized string catalog. Pure when backed by a dictionary; thin
/// bundle lookup when backed by `Bundle.main`.
struct AppStrings {
    private let lookup: (String) -> String

    init(_ lookup: @escaping (String) -> String) {
        self.lookup = lookup
    }

    /// Look up `key` and interpolate `params` in a single pass.
    func text(_ key: String, _ params: [String: String] = [:]) -> String {
        renderAppString(lookup(key), params: params)
    }

    /// Read from an explicit key-value table (used for English/Spanish checks).
    static func fromTable(_ table: [String: String]) -> AppStrings {
        AppStrings { key in
            table[key] ?? promptStringsEnglishFallback[key] ?? key
        }
    }

    /// Read from a bundle's `Localizable.strings` with English fallback.
    static func fromBundle(_ bundle: Bundle) -> AppStrings {
        let missingSentinel = "__BROWXAI_MISSING_STRING__"
        return AppStrings { key in
            let found = bundle.localizedString(forKey: key, value: missingSentinel, table: nil)
            if found != missingSentinel && found != key { return found }
            return promptStringsEnglishFallback[key] ?? key
        }
    }

    /// Standalone English catalog (pinned 1:1 to `en.lproj/Localizable.strings`).
    static let englishFallback = AppStrings.fromTable(promptStringsEnglishFallback)

    /// Default production catalog reading from `Bundle.main`.
    static let mainBundle = AppStrings.fromBundle(.main)
}

/// Pinned English fallback for every prompt and notice slot read in Slice P5.
/// `status-strings-check.swift` verifies 1:1 equality with
/// `macos/launcher/en.lproj/Localizable.strings`.
let promptStringsEnglishFallback: [String: String] = [
    "prompt.desktop.ask.open.title": "Let AI use {appName}?",
    "prompt.desktop.ask.launch.title": "Let AI open {appName}?",
    "prompt.desktop.ask.open.body": "An AI wants to use {appName}.",
    "prompt.desktop.ask.launch.body": "An AI wants to open {appName}.",
    "prompt.desktop.signer.apple": "Made by Apple.",
    "prompt.desktop.signer.identifiedDeveloper": "By {developerName}.",
    "prompt.desktop.signer.unsigned": "Unsigned app (unverified developer).",
    "prompt.desktop.actionLine.open": "Action: click, type, and read windows.",
    "prompt.desktop.actionLine.launch": "Action: open this app.",
    "prompt.desktop.risk.browser": "{appName} is a browser. AI can see pages and your signed-in accounts.",
    "prompt.desktop.risk.terminal": "{appName} is a terminal. AI can run commands and reach any file.",
    "prompt.desktop.risk.scriptEditor": "{appName} runs automations. AI can write and run scripts as you.",
    "prompt.desktop.risk.passwordManager": "{appName} holds secrets. AI could see your passwords and private keys.",
    "prompt.desktop.risk.systemTool": "{appName} is a system tool. AI can view activity or change Mac settings.",
    "prompt.desktop.risk.installer": "{appName} manages software. AI can install, update, or remove apps.",
    "prompt.desktop.risk.remoteAccess": "{appName} connects to other computers. AI could control those devices.",
    "prompt.desktop.risk.security": "{appName} is a security tool. AI can view logs or change Mac accounts.",
    "prompt.desktop.risk.fileManager": "{appName} accesses your files. AI can open, move, or delete files.",
    "prompt.desktop.risk.unsigned": "{appName} isn't signed. Only allow it if you trust where it came from.",
    "prompt.desktop.risk.unknown": "{appName} has broad access. AI may reach data outside this app.",
    "prompt.desktop.risk.axTree": "Can also read and act on web pages inside {appName}.",
    "prompt.desktop.risk.backgroundInput": "Can act inside {appName} in the background.",
    "prompt.agentNameLine": "Agent label (unverified): \"{agentName}\"",
    "prompt.authLine": "Touch ID, Apple Watch, or Mac password confirms Allow.",
    "prompt.desktop.always.label": "Always allow {appName}",
    "prompt.desktop.always.help": "Skip future prompts for {appName}. Remove anytime in {settingsPlace}.",
    "prompt.desktop.always.helpHighReach": "AI can open {appName} without asking. Remove in {settingsPlace}. Notices on use.",
    "prompt.button.deny": "Deny",
    "prompt.button.allow": "Allow",
    "prompt.desktop.authReason.once.open": "let AI use {appName}",
    "prompt.desktop.authReason.once.launch": "let AI open {appName}",
    "prompt.desktop.authReason.always": "always allow {appName}",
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
    "prompt.scope.navigate_off_allowlist.title": "Open a website outside your allowed sites?",
    "prompt.scope.navigate_off_allowlist.lead": "An AI agent wants to visit a website that isn't on your allowed sites list.",
    "prompt.scope.byob_action.title": "Allow an action in your browser?",
    "prompt.scope.byob_action.lead": "An AI agent wants to act in your connected browser, where you may be signed in.",
    "prompt.scope.native_device_app.title": "Allow an app on your phone?",
    "prompt.scope.native_device_app.lead": "An AI agent wants to open or install an app on your connected phone.",
    "prompt.scope.native_desktop_app.title": "Allow a desktop app?",
    "prompt.scope.native_desktop_app.lead": "An AI agent wants to use an app on your Mac.",
    "prompt.scope.native_secret_type.title": "Allow filling in a saved password?",
    "prompt.scope.native_secret_type.lead": "An AI agent wants to type a saved password into a field. The password stays hidden.",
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
    "prompt.generic.requestLine": "Request (not verified): \"{summary}\"",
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
    "prompt.human.input.title": "An AI agent wants you to type an answer",
    "prompt.human.input.lead": "What you type is sent back to the agent. Click Cancel to skip.",
    "prompt.human.input.secretHint": "Your text stays hidden as you type.",
    "prompt.human.messageLine": "Message from agent (not verified): \"{message}\"",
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
    "prompt.human.inputTooLong": "Your answer was over {max} characters, so the question was cancelled.",
    "prompt.human.abandon.expired": "An agent's question timed out before it was answered.",
    "prompt.human.abandon.cancelled": "An agent cancelled its question.",
    "prompt.human.abandon.disconnected": "An agent's question closed because Browxai disconnected.",
    "prompt.auth.noun.open": "app access",
    "prompt.auth.noun.launch": "app launch",
    "prompt.auth.noun.request": "request",
    "prompt.auth.cancelled": "You cancelled verification, so the {noun} was denied.",
    "prompt.auth.failed": "Verification failed, so the {noun} was denied.",
    "prompt.auth.unavailable": "Your Mac couldn't check Touch ID or your password, so the {noun} was denied.",
    "prompt.abandon.expired": "An approval prompt timed out and was denied.",
    "prompt.abandon.cancelled": "An approval prompt was cancelled by the agent.",
    "prompt.abandon.disconnected": "An approval prompt closed because Browxai disconnected.",
    "prompt.desktop.persistFailed": "Allowed {appName} once, but couldn't save it. Next time will ask.",
    "prompt.desktop.persistSaved": "{appName} was added to Always Allowed Apps.",
    "prompt.desktop.alwaysUsed": "An AI agent opened {appName} using your Always Allowed setting.",
    "prompt.desktop.alwaysUsed.action": "Open Settings",
    "prompt.desktop.cooldown": "Paused requests for {appName} for {minutes} min after 3 denials.",
    "prompt.desktop.banned": "Blocked an AI agent from opening {appName}.",
    "prompt.desktop.self": "Blocked an AI agent from opening Browxai itself.",
    "settings.desktopApps.settingsPlace": "Settings > Desktop Apps",
    "settings.desktopApps.allow.title": "Always Allowed Apps",
    "settings.desktopApps.allow.subtitle": "AI agents can open these apps without asking or needing Touch ID.",
    "settings.desktopApps.allow.empty": "No apps here yet. Browxai will ask you each time an agent wants to use an app.",
    "settings.desktopApps.allow.row": "{appName} is always allowed.",
    "settings.desktopApps.allow.envTag": "From environment",
    "settings.desktopApps.allow.lastUsed": "Last used {date}",
    "settings.desktopApps.allow.lastUsedNever": "Not used yet",
    "settings.desktopApps.allow.conflictTag": "Always blocked",
    "settings.desktopApps.allow.needsVerifyTag": "Asks until verified",
    "settings.desktopApps.allow.add.title": "Always allow {appName}?",
    "settings.desktopApps.allow.add.body": "AI agents will be able to use {appName} anytime without asking you first.",
    "settings.desktopApps.allow.add.bodyHighReach": "{appName} is {riskClass}. Stays allowed until removed; notifies on use.",
    "settings.desktopApps.allow.add.conflictNote": "{appName} is currently blocked, so it stays blocked until you unblock it.",
    "settings.desktopApps.allow.add.authNote": "Next, confirm with Touch ID, your Apple Watch, or your Mac password.",
    "settings.desktopApps.allow.add.cancel": "Cancel",
    "settings.desktopApps.allow.add.confirm": "Always Allow",
    "settings.desktopApps.allow.remove.title": "Remove {appName}?",
    "settings.desktopApps.allow.remove.body": "Browxai will ask for your approval next time an agent wants to use {appName}.",
    "settings.desktopApps.allow.remove.envStillActive": "{appName} is also set by your environment, so that rule stays active.",
    "settings.desktopApps.allow.remove.cancel": "Cancel",
    "settings.desktopApps.allow.remove.confirm": "Remove",
    "settings.desktopApps.allow.revokeAll.title": "Remove all always allowed apps?",
    "settings.desktopApps.allow.revokeAll.body.one": "This removes {count} saved app. Browxai will ask before an agent opens it again.",
    "settings.desktopApps.allow.revokeAll.body.other": "This removes {count} saved apps. Browxai will ask before an agent opens them again.",
    "settings.desktopApps.allow.revokeAll.cancel": "Cancel",
    "settings.desktopApps.allow.revokeAll.confirm": "Remove All",
    "settings.desktopApps.ban.title": "Blocked Apps",
    "settings.desktopApps.ban.subtitle": "AI agents can never open these apps, and Browxai won't ask you.",
    "settings.desktopApps.ban.empty": "No apps blocked yet. Add any app you never want AI agents to touch.",
    "settings.desktopApps.ban.row": "{appName} is blocked for AI agents.",
    "settings.desktopApps.ban.envTag": "From environment",
    "settings.desktopApps.ban.builtInLine": "Browxai, System Settings, and Mac security dialogs are always blocked for safety.",
    "settings.desktopApps.ban.add.title": "Block {appName}?",
    "settings.desktopApps.ban.add.body": "AI agents won't be able to open {appName}, and Browxai won't prompt you for it.",
    "settings.desktopApps.ban.add.overridesAllow": "{appName} is on Always Allowed. Blocking it takes priority right away.",
    "settings.desktopApps.ban.add.cancel": "Cancel",
    "settings.desktopApps.ban.add.confirm": "Block App",
    "settings.desktopApps.ban.remove.title": "Unblock {appName}?",
    "settings.desktopApps.ban.remove.body": "AI agents can ask to use {appName} again. Browxai will still ask you first.",
    "settings.desktopApps.ban.remove.authNote": "Next, confirm with Touch ID, your Apple Watch, or your Mac password.",
    "settings.desktopApps.ban.remove.cancel": "Cancel",
    "settings.desktopApps.ban.remove.confirm": "Unblock",
    "settings.desktopApps.authReason.allowAdd": "always allow {appName}",
    "settings.desktopApps.authReason.banRemove": "unblock {appName}",
    "settings.desktopApps.sealBroken.title": "Saved app permissions were paused",
    "settings.desktopApps.sealBroken.body": "Browxai couldn't verify your saved Always Allowed list. Blocked apps still apply.",
    "settings.desktopApps.sealBroken.button": "Review",
    "settings.desktopApps.liveLater": "Saved. This change takes effect the next time Browxai starts.",
    "settings.desktopApps.searchPlaceholder": "Search",
    "settings.desktopApps.searchNoMatches": "No matching apps.",
    "settings.desktopApps.saved": "Saved.",
    "settings.desktopApps.reading": "Browxai is still reading desktop app permissions. Nothing was changed.",
    "settings.desktopApps.applyFailed": "Could not apply that desktop app change. Reload and try again.",
    "settings.desktopApps.authRequired": "Verification is required before saving this change.",
    "settings.desktopApps.signerReverifyFailed": "Could not verify {appName}'s app signature. Nothing was saved.",
    "settings.desktopApps.pickerEmpty": "No eligible installed apps found.",
]
