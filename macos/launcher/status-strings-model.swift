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
    "wizard.example.window-title": "Example approval prompt",
    "wizard.example.badge": "Example",
    "wizard.example.note": "Example only. Nothing is sent or recorded.",
    "wizard.example.close": "Close example",
    "wizard.consent.settings-changed": "The Browxai settings file changed while you were reviewing this step. Nothing was changed. Try again.",
    "wizard.consent.cannot-update": "The Browxai settings file cannot be updated safely. Nothing was changed.",
    "wizard.consent.cannot-check": "The proposed Browxai settings could not be checked. Nothing was changed.",
    "wizard.consent.invalid-value": "The proposed Browxai settings contain an invalid value. Nothing was changed.",
    "wizard.consent.cancelled": "Nothing was changed.",
    "wizard.consent.desktop-still-off": "Desktop apps are still off for Browxai. Check your saved settings and try again.",
    "wizard.consent.desktop-still-on": "Desktop apps are still on for Browxai. Check your saved settings and try again.",
    "wizard.consent.confirm-on.title": "Turn on desktop apps?",
    "wizard.consent.confirm-on.body": "Agents connected to Browxai will be able to ask to read or control Mac apps you allow. Browxai still asks before opening an app, and the next step guides you through Accessibility and Screen Recording.",
    "wizard.consent.confirm-on.confirm": "Turn on",
    "wizard.consent.confirm-off.title": "Turn off desktop apps?",
    "wizard.consent.confirm-off.body": "Agents connected to Browxai will only drive browsers until you turn desktop apps back on.",
    "wizard.consent.confirm-off.confirm": "Turn off",
    "wizard.consent.confirm.cancel": "Cancel",
    "wizard.permissions.restart-unmanaged": "Browxai could not restart the desktop helper because it was started outside the app. Quit that copy, then start it from Browxai.",
    "wizard.permissions.stop-failed": "Could not stop the desktop helper right now. Try again.",
    "wizard.permissions.helper-not-running": "Desktop helper is not running yet. Start it first.",
    "wizard.permissions.request-failed": "Permission request failed: {reason}",
    "wizard.permissions.accessibility-allowed": "Accessibility allowed",
    "wizard.permissions.accessibility-prompted": "Prompt sent for Accessibility. Finish granting it in System Settings.",
    "wizard.permissions.screen-recording-allowed": "Screen Recording allowed",
    "wizard.permissions.screen-recording-prompted": "Prompt sent for Screen Recording. Finish granting it in System Settings.",
    "wizard.command.move-to-applications": "Move Browxai.app to Applications before installing the command line tool.",
    "wizard.command.signed-required": "Only the signed Browxai.app can install the command line tool.",
    "wizard.command.untrusted-app-folder": "Browxai.app is in a folder other users can change, so the command was not installed.",
    "wizard.command.cannot-install-copy": "This copy of Browxai.app cannot install the command line tool.",
    "wizard.command.install-failed": "The command line tool could not be installed.",
    "wizard.command.shadowed": "Another browxai already sits in that folder, so Browxai left it alone.",
    "wizard.command.folder-changed": "The target folder changed while installing. Try again.",
    "wizard.command.folder-unsafe": "That folder is not safe to write right now, so Browxai left it alone.",
    "wizard.command.folder-failed": "The command line tool could not be installed in that folder.",
    "wizard.command.installed": "Installed browxai {location}.",
    "wizard.command.replaced": "Replaced the old browxai link {location}. If an open terminal still runs the old copy, run hash -r.",
    "wizard.command.already-installed": "browxai is already installed {location}.",
    "wizard.command.paste-export-hint": "Paste the export line above in Terminal to use it right away.",
    "wizard.command.record-failed": "Browxai could not update its uninstall record, so automatic removal later may skip this link.",
    "wizard.command.replace-confirm.title": "Replace the old link?",
    "wizard.command.replace-confirm.body": "Browxai can replace the old link so it points to this app instead.",
    "wizard.command.replace-confirm.confirm": "Replace the old link",
    "wizard.command.installing": "Installing...",
    "approvals.pane.title": "Approvals",
    "approvals.pane.intro": "Choose which actions ask for your confirmation before an AI agent proceeds. Turning a check off lets agents act without asking.",
    "approvals.section.hooks": "CONFIRMATION CHECKS",
    "approvals.hook.navigate-off-allowlist.title": "Sites outside your allowed list",
    "approvals.hook.navigate-off-allowlist.desc": "Asks before navigating to a website that is not on your allowed list.",
    "approvals.hook.navigate-off-allowlist.off-risk": "Turning this off lets agents open websites outside your allowed list without asking.",
    "approvals.hook.byob-action.title": "Connected browser actions",
    "approvals.hook.byob-action.desc": "Asks before acting in a browser session you attached, where you may be signed in.",
    "approvals.hook.byob-action.off-risk": "Turning this off lets attached browser sessions act without asking you first.",
    "approvals.hook.native-device-app.title": "Phone apps off your list",
    "approvals.hook.native-device-app.desc": "Asks when an agent wants a phone app not on your allowed device apps list. When off, unlisted phone apps are refused with no prompt.",
    "approvals.hook.native-device-app.on-risk": "Turning this on changes unlisted phone apps from automatic refusal to an approval prompt.",
    "approvals.hook.native-desktop-app.title": "Mac apps off your list",
    "approvals.hook.native-desktop-app.desc": "Asks when an agent wants a Mac app not on your always allowed list. When off, unlisted or broad-access Mac apps are refused with no prompt.",
    "approvals.hook.native-desktop-app.on-risk": "Turning this on changes unlisted Mac apps from automatic refusal to an approval prompt.",
    "approvals.hook.native-secret-type.title": "Typing saved passwords",
    "approvals.hook.native-secret-type.desc": "Asks before filling a saved password into a field on your Mac or phone.",
    "approvals.hook.native-secret-type.off-risk": "Turning this off lets agents fill saved passwords without asking you first.",
    "approvals.hook.file-download.title": "File downloads (reserved)",
    "approvals.hook.file-download.desc": "Reserved confirmation check for file downloads. Turning it on or off has no effect until tools check it.",
    "approvals.hook.file-download.off-risk": "Turning this off removes the reserved file download confirmation check from your saved settings.",
    "approvals.hook.file-upload.title": "File uploads (reserved)",
    "approvals.hook.file-upload.desc": "Reserved confirmation check for file uploads. Turning it on or off has no effect until tools check it.",
    "approvals.hook.file-upload.off-risk": "Turning this off removes the reserved file upload confirmation check from your saved settings.",
    "approvals.error.last-hook": "At least one confirmation check must stay on. Nothing was changed.",
    "sites.pane.title": "Sites",
    "sites.pane.intro": "Control which websites and URL schemes agents may navigate to. Blocked origins always take priority over allowed origins.",
    "sites.allowed.title": "Allowed origins",
    "sites.allowed.desc": "Websites agents may open without asking. Empty means any origin is allowed unless blocked.",
    "sites.allowed.empty": "No allowed origins set. Agents may visit any site that is not blocked.",
    "sites.allowed.add-button": "Add origin...",
    "sites.allowed.add-title": "Add allowed origin",
    "sites.allowed.add-body": "Enter an origin with scheme and host, such as https://example.com. Paths, queries, and credentials are not allowed.",
    "sites.allowed.placeholder": "https://example.com",
    "sites.allowed.widen-risk": "Adding allowed origins lets agents navigate to more websites without asking.",
    "sites.allowed.empty-widen-risk": "Clearing the allowed origins list removes the allowlist restriction, so agents may navigate to any website that is not blocked.",
    "sites.blocked.title": "Blocked origins",
    "sites.blocked.desc": "Websites agents are never allowed to open. Blocked origins always beat allowed origins.",
    "sites.blocked.empty": "No blocked origins set.",
    "sites.blocked.add-button": "Block origin...",
    "sites.blocked.add-title": "Add blocked origin",
    "sites.blocked.add-body": "Enter an origin to block, such as https://example.com. Paths, queries, and credentials are not allowed.",
    "sites.blocked.widen-risk": "Removing a blocked origin lets agents navigate to that website again.",
    "sites.schemes.title": "Extra URL schemes",
    "sites.schemes.desc": "Extra URL schemes navigate may open beyond standard web schemes. Restricted schemes like file and javascript always stay refused.",
    "sites.schemes.empty": "No extra URL schemes set. Only standard web schemes are allowed.",
    "sites.schemes.add-button": "Add scheme...",
    "sites.schemes.add-title": "Add extra URL scheme",
    "sites.schemes.add-body": "Enter a lowercase URL scheme name, such as mailto or custom-app.",
    "sites.schemes.placeholder": "mailto",
    "sites.schemes.widen-risk": "Adding an extra URL scheme lets agents trigger links handled by external apps or protocols.",
    "sites.button.remove": "Remove",
    "sites.button.add": "Add",
    "sites.validation.invalid-origin": "Enter a valid origin like https://example.com with no path, query, fragment, or credentials.",
    "sites.validation.userinfo": "Origins cannot include credentials or userinfo.",
    "sites.validation.invalid-scheme": "Enter a lowercase scheme starting with a letter (letters, digits, +, -, or .).",
    "sites.validation.gated-scheme": "That URL scheme is restricted and cannot be added here.",
    "sites.validation.duplicate": "That entry is already on the list.",
    "sites.validation.too-many": "This list has reached the maximum number of entries.",
    "settings-write.source.file": "Browxai settings",
    "settings-write.source.env": "launch environment",
    "settings-write.source.default": "default",
    "settings-write.source.label": "Source: {source}",
    "settings-write.pending-restart": "Pending restart",
    "settings-write.reset.default": "Reset to default",
    "settings-write.reset.env-applies": "Reset (the launch environment value applies)",
    "settings-write.reload": "Reload",
    "settings-write.readonly.banner": "Read-only mode is active in the launch environment. Settings cannot be changed from this window.",
    "settings-write.readonly.refused": "Read-only mode is active in the launch environment. Nothing was changed.",
    "settings-write.file-unusable": "The Browxai settings file could not be read or parsed safely. Fix or remove it before editing here. Nothing was changed.",
    "settings-write.seal-warning": "The settings seal could not be verified. Saving a change here keeps only verified or newly confirmed entries.",
    "settings-write.invalid-inherited": "The launch environment value is not valid ({code}) and was not copied.",
    "settings-write.busy": "Another change is already in progress. Nothing was changed.",
    "settings-write.reading": "Browxai is still reading settings. Nothing was changed.",
    "settings-write.no-change": "Nothing was changed.",
    "settings-write.invalid-proposal": "The proposed settings change is not valid ({code}). Nothing was changed.",
    "settings-write.changed-on-disk": "The Browxai settings file changed while you were editing. Nothing was changed. Reload and try again.",
    "settings-write.auth-required": "Owner authentication is required before saving this change. Nothing was changed.",
    "settings-write.auth.cancelled": "Authentication was cancelled. Nothing was changed.",
    "settings-write.auth.failed": "Authentication did not succeed. Nothing was changed.",
    "settings-write.auth.unavailable": "This Mac could not ask for Touch ID or your login password. Nothing was changed.",
    "settings-write.sheet.title": "Save changes to {setting}?",
    "settings-write.sheet.reset-title": "Reset {setting}?",
    "settings-write.sheet.before": "Current value: {value}",
    "settings-write.sheet.after": "New value: {value}",
    "settings-write.sheet.empty-value": "(none)",
    "settings-write.sheet.restart-running": "Saving restarts the Browxai service to apply this change.",
    "settings-write.sheet.restart-stopped": "Saved changes apply the next time the Browxai service starts.",
    "settings-write.sheet.auth-note": "After you confirm, macOS asks for Touch ID, your Apple Watch, or your login password. Nothing is saved unless that succeeds.",
    "settings-write.sheet.reset-env-note": "Removing this setting from the file lets the launch environment value apply.",
    "settings-write.sheet.confirm": "Save",
    "settings-write.sheet.reset-confirm": "Reset",
    "settings-write.sheet.cancel": "Cancel",
    "settings-write.saved-restarted": "Saved. {restart}",
    "settings-write.saved-after-restart": "Saved. Applies after the Browxai service restarts.",
    "settings-write.unusual-format-tag": "Unusual format",
    "settings-write.unusual-inherited-notice": "The launch environment value uses an unusual format ({code}) and cannot be edited here safely. Remove or fix it in your launch environment.",
    "settings-write.unusual-inherited-refused": "The launch environment value uses an unusual format ({code}), so edits are disabled here to avoid overwriting it. Nothing was changed.",
    "settings-write.sheet.stripped-unverified.one": "This also removes {count} unverified setting from other panes.",
    "settings-write.sheet.stripped-unverified.other": "This also removes {count} unverified settings from other panes.",
    "settings-write.restart-refused": "Restart refused (unexpected service label).",
    "popover.footer.version-with-node": "Version {version} (Node {node})",
    "popover.footer.version": "Version {version}",
    "popover.footer.open": "Open Browxai",
    "popover.footer.quit": "Quit",
]
