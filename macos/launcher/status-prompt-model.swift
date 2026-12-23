// Pure model for every prompt the menu-bar app shows while it hosts the
// operator channel: the approval hooks and page prompts (`approval`), and the
// four `await_human` kinds (`acknowledge`, `confirm`, `choose`, `input`). While
// the channel is on, the app is the daemon's only answer path, so each kind a
// person can be asked has an alert here. No AppKit: the presenter is a seam
// (status-prompt-coordinator.swift), and the self-check drives every path with
// a fake.
//
// What decides what:
// - Every person-facing string comes from the shared localized catalog
//   (macos/launcher/{en,es}.lproj/Localizable.strings via AppStrings).
// - The title and the lead line are fixed localized text per kind and scope.
//   Nothing the agent or a page wrote is in a title.
// - Trusted facts from browxai (tool, app, category) are shown on their own
//   lines. The summary, the prompt, the choices and the session name are
//   untrusted: each is cleaned by the release notes sanitizer, made one line,
//   cut to a cap at or under the TypeScript field cap, and quoted.
// - Buttons, and what Return and Escape do, are per kind. The first button is
//   the default (Return). Deny is first for every approval.
// - Owner authentication guards Allow on ALL person-only scopes: EVERY
//   `native_desktop_app` prompt (RFC 0025 section 1.3 & P5, normal and
//   high-reach, box clear or checked), `native_device_app`, and
//   `native_secret_type`. Every other approval is a plain one-shot answer.
// - No answer carries a grant. An Allow covers the one request on screen
//   (plus an optional sealed `remember: "saved" | "failed"` result when the
//   person checked "Always allow" on a rememberable, signed, non-high-reach
//   desktop app).
// - Typed input is a secret: it goes into the answer and nowhere else, never
//   into a notice, a log line or an error.

import Foundation

/// Shown caps, in characters. Each is at or under the field cap browxai
/// enforces (status-operator-protocol-model.swift), so a cut here only makes
/// the alert shorter.
let promptSummaryMaxChars = 500
let promptTextMaxChars = 1_000
let promptToolMaxChars = 64
let promptAppMaxChars = 200
/// A choice in the list and in the pop-up menu: the full TypeScript cap.
let promptChoiceMaxChars = operatorMaxChoiceChars
/// A choice on a button, so three of them fit the alert's width.
let promptChoiceButtonMaxChars = 40
/// Up to this many choices are buttons. More use a pop-up menu.
let promptMaxChoiceButtons = 3

/// What sits under the text.
enum PromptAccessory: Equatable {
    case none
    /// A pop-up menu with these items, numbered, under a placeholder. Nothing is picked until
    /// the person picks it.
    case choices([String])
    /// A text field. `secret` makes it a secure field that shows dots.
    case text(secret: Bool)
    /// Desktop "Always allow" checkbox (always clear by default, never initial
    /// key focus) paired with its help line (RFC 0025 section 4).
    case alwaysAllow(label: String, help: String)
}

/// What a button, or Escape, does.
enum PromptAction: Equatable {
    case deny
    case allow
    /// Acknowledge: the person did what was asked.
    case done
    /// Every human kind's Abort, Cancel and Escape.
    case abort
    /// Confirm: No or Yes.
    case confirm(Bool)
    /// Choose: the choice on this button.
    case pick(Int)
    /// Choose: the item selected in the pop-up menu.
    case pickSelected
    /// Input: the text in the field.
    case submitText
}

struct PromptContent: Equatable {
    let kind: OperatorPromptKind
    let title: String
    let informative: String
    /// The first is the default (Return).
    let buttons: [String]
    /// One per button.
    let actions: [PromptAction]
    /// What Escape does.
    let escape: PromptAction
    let accessory: PromptAccessory
    /// What the pop-up menu shows until a choice is picked.
    var choicePlaceholder: String = ""
    let needsOwnerAuthentication: Bool
    /// For the system sheet: "Browxai is trying to <reason>." Fixed/localized text only.
    let authenticationReason: String?
    /// Cleaned display name for desktop prompts (used in persist notices).
    var appName: String? = nil
    /// Resolved app bundle path for the alert icon in AppKit. Never shown in text.
    var iconPath: String? = nil
    /// True only when the desktop "Always allow" checkbox was offered and verified eligible.
    var canRemember: Bool = false
    /// Touch ID reason used when the person checked "Always allow" before pressing Allow.
    var alwaysAuthenticationReason: String? = nil
}

// MARK: - Approvals

/// Plain words for each approval scope browxai can send. `title` asks the
/// question; `lead` says what is being held.
struct PromptScopeWords: Equatable {
    let title: String
    let lead: String
}

/// Every approval scope the TypeScript side sends: the confirm hooks in
/// src/policy/confirm.ts and src/policy/desktop-open-confirm.ts, and the two
/// page prompts in src/helper/operator-prompts.ts. `file_download` and
/// `file_upload` are reserved hooks that never ask.
let promptKnownApprovalScopes = [
    "navigate_off_allowlist", "byob_action", "native_device_app", "native_desktop_app", "native_secret_type",
    "permission", "notification",
]

func promptScopeWords(_ scope: String, strings: AppStrings = .mainBundle) -> PromptScopeWords {
    switch scope {
    case "navigate_off_allowlist":
        return PromptScopeWords(
            title: strings.text("prompt.scope.navigate_off_allowlist.title"),
            lead: strings.text("prompt.scope.navigate_off_allowlist.lead"))
    case "byob_action":
        return PromptScopeWords(
            title: strings.text("prompt.scope.byob_action.title"),
            lead: strings.text("prompt.scope.byob_action.lead"))
    case "native_device_app":
        return PromptScopeWords(
            title: strings.text("prompt.scope.native_device_app.title"),
            lead: strings.text("prompt.scope.native_device_app.lead"))
    case "native_desktop_app":
        return PromptScopeWords(
            title: strings.text("prompt.scope.native_desktop_app.title"),
            lead: strings.text("prompt.scope.native_desktop_app.lead"))
    case "native_secret_type":
        return PromptScopeWords(
            title: strings.text("prompt.scope.native_secret_type.title"),
            lead: strings.text("prompt.scope.native_secret_type.lead"))
    case "permission":
        return PromptScopeWords(
            title: strings.text("prompt.scope.permission.title"),
            lead: strings.text("prompt.scope.permission.lead"))
    case "notification":
        return PromptScopeWords(
            title: strings.text("prompt.scope.notification.title"),
            lead: strings.text("prompt.scope.notification.lead"))
    default:
        return PromptScopeWords(
            title: strings.text("prompt.scope.other.title"),
            lead: strings.text("prompt.scope.other.lead"))
    }
}

/// Whether Allow needs owner authentication. Read from the request, so no
/// content can skip it. RFC 0025 section 1.3 & P5: EVERY `native_desktop_app`
/// approval requires owner authentication on Allow.
func promptNeedsOwnerAuthentication(_ request: OperatorRequest) -> Bool {
    guard request.kind == .approval else { return false }
    switch request.scope {
    case "native_desktop_app", "native_device_app", "native_secret_type": return true
    default: return false
    }
}

/// The sheet's reason for each person-only scope, naming its action. macOS
/// prints it as "Browxai is trying to <reason>.", so each is a short lowercase
/// verb phrase with no full stop. Fixed localized text: no app id, summary or
/// other agent text reaches the system sheet. Nil for a scope with no owner
/// authentication. A named macOS app open has its own reason that names the
/// installed app (status-approval-model.swift).
func promptAuthenticationReason(scope: String, strings: AppStrings = .mainBundle) -> String? {
    switch scope {
    case "native_desktop_app": return strings.text("prompt.scope.authReason.native_desktop_app")
    case "native_device_app": return strings.text("prompt.scope.authReason.native_device_app")
    case "native_secret_type": return strings.text("prompt.scope.authReason.native_secret_type")
    default: return nil
    }
}

/// The sheet's reason for a request whose Allow needs the owner.
func promptAuthenticationReason(_ request: OperatorRequest, strings: AppStrings = .mainBundle) -> String? {
    guard promptNeedsOwnerAuthentication(request) else { return nil }
    return promptAuthenticationReason(scope: request.scope, strings: strings)
}

private func promptSessionLine(_ request: OperatorRequest, strings: AppStrings) -> String {
    let cleaned = approvalOneLine(request.session, max: approvalSessionMaxChars)
    let label = cleaned.isEmpty ? strings.text("prompt.generic.emptyValue") : cleaned
    return strings.text("prompt.agentNameLine", ["agentName": label])
}

/// The desktop app open alert (status-approval-model.swift), as prompt content.
func promptContent(fromApproval a: ApprovalAlertContent) -> PromptContent {
    let accessory: PromptAccessory
    if a.canRemember, let label = a.alwaysLabel, let help = a.alwaysHelp {
        accessory = .alwaysAllow(label: label, help: help)
    } else {
        accessory = .none
    }
    return PromptContent(
        kind: .approval, title: a.title, informative: a.informative, buttons: a.buttons, actions: [.deny, .allow],
        escape: .deny, accessory: accessory, needsOwnerAuthentication: a.needsOwnerAuthentication,
        authenticationReason: a.authenticationReason, appName: a.appName, iconPath: a.iconPath,
        canRemember: a.canRemember, alwaysAuthenticationReason: a.alwaysAuthenticationReason)
}

/// The line naming the app, or nil when the frame names none. A phone app open
/// says the app is on the phone; any other scope with an app uses the generic
/// app line.
func promptAppLine(_ request: OperatorRequest, strings: AppStrings = .mainBundle) -> String? {
    guard !request.app.isEmpty else { return nil }
    let cleanApp = approvalOneLine(request.app, max: promptAppMaxChars)
    let key = request.scope == "native_device_app" ? "prompt.generic.appPhoneLine" : "prompt.generic.appLine"
    return strings.text(key, ["appName": cleanApp])
}

func buildApprovalPrompt(_ request: OperatorRequest, strings: AppStrings = .mainBundle) -> PromptContent {
    let words = promptScopeWords(request.scope, strings: strings)
    let needsAuth = promptNeedsOwnerAuthentication(request)
    var lines = [words.lead, ""]
    if !promptKnownApprovalScopes.contains(request.scope) {
        lines.append(strings.text("prompt.generic.checkLine", ["check": approvalOneLine(request.scope, max: promptToolMaxChars)]))
    }
    lines.append(strings.text("prompt.generic.toolLine", ["tool": approvalOneLine(request.tool, max: promptToolMaxChars)]))
    if let line = promptAppLine(request, strings: strings) { lines.append(line) }
    if !request.category.isEmpty {
        lines.append(strings.text("prompt.generic.categoryLine", ["category": approvalCategoryLabel(request.category, strings: strings)]))
    }
    let cleanSummary = approvalOneLine(request.summary, max: promptSummaryMaxChars)
    let summaryText = cleanSummary.isEmpty ? strings.text("prompt.generic.emptyValue") : cleanSummary
    lines.append(strings.text("prompt.generic.requestLine", ["summary": summaryText]))
    lines.append(promptSessionLine(request, strings: strings))
    if request.truncated { lines.append(strings.text("prompt.generic.truncated")) }
    lines.append("")
    lines.append(strings.text("prompt.generic.onceOnly"))
    if needsAuth { lines.append(strings.text("prompt.authLine")) }
    return PromptContent(
        kind: .approval, title: words.title, informative: lines.joined(separator: "\n"),
        buttons: [strings.text("prompt.button.deny"), strings.text("prompt.button.allow")],
        actions: [.deny, .allow], escape: .deny, accessory: .none,
        needsOwnerAuthentication: needsAuth,
        authenticationReason: promptAuthenticationReason(request, strings: strings))
}

// MARK: - await_human

/// A choice as a pop-up item or a list line: numbered, so two choices that
/// clean to the same text stay apart, and NSPopUpButton never merges them.
func promptChoiceTitle(_ index: Int, _ raw: String, max: Int, strings: AppStrings = .mainBundle) -> String {
    let text = approvalOneLine(raw, max: max)
    return "\(index + 1). \(text.isEmpty ? strings.text("prompt.human.emptyChoice") : text)"
}

func buildHumanPrompt(_ request: OperatorRequest, strings: AppStrings = .mainBundle) -> PromptContent {
    var lines: [String] = []
    let title: String
    var buttons: [String]
    var actions: [PromptAction]
    var accessory = PromptAccessory.none
    switch request.kind {
    case .acknowledge:
        title = strings.text("prompt.human.acknowledge.title")
        lines.append(strings.text("prompt.human.acknowledge.lead"))
        buttons = [strings.text("prompt.human.button.ok"), strings.text("prompt.human.button.abort")]
        actions = [.done, .abort]
    case .confirm:
        title = strings.text("prompt.human.confirm.title")
        lines.append(strings.text("prompt.human.confirm.lead"))
        buttons = [strings.text("prompt.human.button.no"), strings.text("prompt.human.button.yes")]
        actions = [.confirm(false), .confirm(true)]
    case .choose:
        title = strings.text("prompt.human.choose.title")
        lines.append(strings.text("prompt.human.choose.lead"))
        let choices = Array(request.choices.prefix(operatorMaxChoices))
        if choices.count <= promptMaxChoiceButtons {
            buttons = [strings.text("prompt.human.button.cancel")]
                + choices.indices.map { promptChoiceTitle($0, choices[$0], max: promptChoiceButtonMaxChars, strings: strings) }
            actions = [.abort] + choices.indices.map { PromptAction.pick($0) }
        } else {
            buttons = [strings.text("prompt.human.button.cancel"), strings.text("prompt.human.button.choose")]
            actions = [.abort, .pickSelected]
            accessory = .choices(choices.indices.map { promptChoiceTitle($0, choices[$0], max: promptChoiceMaxChars, strings: strings) })
        }
    case .input, .approval:
        title = strings.text("prompt.human.input.title")
        lines.append(strings.text("prompt.human.input.lead"))
        if request.secret { lines.append(strings.text("prompt.human.input.secretHint")) }
        buttons = [strings.text("prompt.human.button.ok"), strings.text("prompt.human.button.cancel")]
        actions = [.submitText, .abort]
        accessory = .text(secret: request.secret)
    }
    lines.append("")
    let cleanPrompt = approvalOneLine(request.prompt, max: promptTextMaxChars)
    let messageText = cleanPrompt.isEmpty ? strings.text("prompt.generic.emptyValue") : cleanPrompt
    lines.append(strings.text("prompt.human.messageLine", ["message": messageText]))
    if request.kind == .choose && request.choices.count <= promptMaxChoiceButtons {
        // The buttons are cut short; the list shows each choice in full.
        lines.append(strings.text("prompt.human.choicesHeading"))
        for (i, c) in request.choices.enumerated() {
            lines.append(promptChoiceTitle(i, c, max: promptChoiceMaxChars, strings: strings))
        }
    }
    if request.omittedChoices > 0 {
        let omittedKey = request.omittedChoices == 1 ? "prompt.human.omittedChoices.one" : "prompt.human.omittedChoices.other"
        lines.append(strings.text(omittedKey, ["count": String(request.omittedChoices)]))
    }
    lines.append(promptSessionLine(request, strings: strings))
    if request.truncated { lines.append(strings.text("prompt.generic.truncated")) }
    return PromptContent(
        kind: request.kind, title: title, informative: lines.joined(separator: "\n"), buttons: buttons,
        actions: actions, escape: .abort, accessory: accessory,
        choicePlaceholder: strings.text("prompt.human.choose.placeholder"), needsOwnerAuthentication: false, authenticationReason: nil)
}

/// The alert for any request. A desktop app open on a named macOS app uses the
/// dedicated desktop alert with verified app name and code-signing facts.
func buildPromptContent(
    _ request: OperatorRequest,
    facts: DesktopAppFacts = DesktopAppFacts(),
    strings: AppStrings = .mainBundle,
    alwaysAllowOfferEnabled: Bool = desktopAlwaysAllowOfferEnabled,
    highReachAlwaysAllowEnabled: Bool = desktopHighReachAlwaysAllowEnabled
) -> PromptContent {
    guard request.kind == .approval else { return buildHumanPrompt(request, strings: strings) }
    if approvalIsShowable(request) {
        return promptContent(
            fromApproval: buildApprovalAlert(
                request, facts: facts, strings: strings,
                alwaysAllowOfferEnabled: alwaysAllowOfferEnabled,
                highReachAlwaysAllowEnabled: highReachAlwaysAllowEnabled))
    }
    return buildApprovalPrompt(request, strings: strings)
}

/// Whether the app puts the request on screen. A choose needs 1 to 32 choices;
/// the parser already refuses anything else, and this holds it here too.
func promptIsShowable(_ request: OperatorRequest) -> Bool {
    if request.kind == .choose { return !request.choices.isEmpty && request.choices.count <= operatorMaxChoices }
    return true
}

// MARK: - How the alert came down

enum PromptPress: Equatable {
    /// The button at this index, 0 being the first.
    case button(Int)
    case escape
    /// The app took it down (`abortModal`), or it ended some other way.
    case abandoned
}

/// The choice behind a pop-up menu row. Row 0 is the placeholder, so it is no choice.
func promptPickedChoice(menuIndex: Int) -> Int? {
    menuIndex > 0 ? menuIndex - 1 : nil
}

/// What the presenter reports. `selected`, `text`, and `rememberAlways` are
/// read from the accessory only for a button press.
struct PromptReturn: Equatable {
    let press: PromptPress
    var selected: Int? = nil
    var text: String? = nil
    var rememberAlways: Bool = false
}

/// `NSApplication.ModalResponse` raw values: the first button is 1000, the
/// next 1001 and so on. Escape stops the modal session with `.cancel` (0).
/// Everything else, `abortModal` (-1001) included, is abandoned.
func promptPress(modalResponseRaw raw: Int, buttonCount: Int) -> PromptPress {
    if raw >= 1000 && raw < 1000 + buttonCount { return .button(raw - 1000) }
    if raw == 0 { return .escape }
    return .abandoned
}

enum PromptOutcome: Equatable {
    case answer(OperatorUIAnswer, notice: String?)
    case authenticate(reason: String, rememberAlways: Bool)
}

func promptInputTooLongNotice(strings: AppStrings = .mainBundle) -> String {
    strings.text("prompt.human.inputTooLong", ["max": String(operatorMaxInputChars)])
}

/// What the app sends for how the alert came down. Anything that does not fit
/// the kind is the request's refusal. Never a grant.
func promptOutcome(
    _ request: OperatorRequest,
    _ content: PromptContent,
    _ ret: PromptReturn,
    strings: AppStrings = .mainBundle,
    alwaysAllowOfferEnabled: Bool = desktopAlwaysAllowOfferEnabled,
    highReachAlwaysAllowEnabled: Bool = desktopHighReachAlwaysAllowEnabled
) -> PromptOutcome {
    let refusal = PromptOutcome.answer(OperatorUIAnswer(decision: request.refusal), notice: nil)
    let action: PromptAction
    switch ret.press {
    case .button(let i):
        guard i >= 0 && i < content.actions.count else { return refusal }
        action = content.actions[i]
    case .escape:
        action = content.escape
    case .abandoned:
        return refusal
    }
    func done(_ value: OperatorAnswerValue) -> PromptOutcome {
        .answer(OperatorUIAnswer(decision: .done, value: value), notice: nil)
    }
    switch (request.kind, action) {
    case (.approval, .deny):
        return .answer(OperatorUIAnswer(decision: .deny), notice: nil)
    case (.approval, .allow):
        if content.needsOwnerAuthentication || promptNeedsOwnerAuthentication(request) {
            // SECURITY: Defense in depth. Even if a caller/presenter sets
            // `rememberAlways: true`, refuse to treat it as rememberable unless
            // the content allowed it, the daemon offered it, the app is a valid
            // non-permabanned macOS bundle, high-reach is allowed when applicable,
            // and signer checks passed.
            let highReachAllowed = highReachAlwaysAllowEnabled
                || (request.category.isEmpty && desktopHighReachCategory(request.app) == nil)
            let remember = alwaysAllowOfferEnabled
                && ret.rememberAlways
                && content.canRemember
                && request.rememberable
                && approvalIsShowable(request)
                && highReachAllowed
                && !isBuiltInPermabanned(request.app)
            let fallbackReason = strings.text("prompt.scope.authReason.fallback")
            if remember {
                let reason = content.alwaysAuthenticationReason
                    ?? content.authenticationReason
                    ?? promptAuthenticationReason(request, strings: strings)
                    ?? fallbackReason
                return .authenticate(reason: reason, rememberAlways: true)
            }
            let reason = content.authenticationReason
                ?? promptAuthenticationReason(request, strings: strings)
                ?? fallbackReason
            return .authenticate(reason: reason, rememberAlways: false)
        }
        return .answer(OperatorUIAnswer(decision: .approve), notice: nil)
    case (.acknowledge, .done):
        return .answer(OperatorUIAnswer(decision: .done), notice: nil)
    case (.confirm, .confirm(let yes)):
        return done(.bool(yes))
    case (.choose, .pick(let i)):
        return i >= 0 && i < request.choices.count ? done(.index(i)) : refusal
    case (.choose, .pickSelected):
        guard let i = ret.selected, i >= 0 && i < request.choices.count else { return refusal }
        return done(.index(i))
    case (.input, .submitText):
        guard let text = ret.text else { return refusal }
        guard operatorJSLength(text) <= operatorMaxInputChars else {
            return .answer(OperatorUIAnswer(decision: .abort), notice: promptInputTooLongNotice(strings: strings))
        }
        return done(.text(text))
    default:
        return refusal
    }
}

// MARK: - Notices

/// The one-line notice when a prompt goes away unanswered. Nil when the app is
/// quitting.
func promptAbandonNotice(
    _ kind: OperatorPromptKind,
    _ cause: OperatorAbandonCause,
    strings: AppStrings = .mainBundle
) -> String? {
    if kind == .approval { return approvalAbandonNotice(cause, strings: strings) }
    switch cause {
    case .daemonTimeout, .serverTimeout: return strings.text("prompt.human.abandon.expired")
    case .cancelled: return strings.text("prompt.human.abandon.cancelled")
    case .detected:
        return strings.text(kind == .acknowledge ? "prompt.human.abandon.detected" : "prompt.human.abandon.cancelled")
    case .disconnected: return strings.text("prompt.human.abandon.disconnected")
    case .shutdown: return nil
    }
}

func promptAuthenticationNotice(
    _ request: OperatorRequest,
    _ result: OwnerAuthenticationResult,
    strings: AppStrings = .mainBundle
) -> String? {
    if approvalIsShowable(request) {
        return approvalAuthenticationNotice(result, verb: approvalVerb(request), strings: strings)
    }
    let noun = strings.text("prompt.auth.noun.request")
    switch result {
    case .authenticated: return nil
    case .cancelled: return strings.text("prompt.auth.cancelled", ["noun": noun])
    case .failed: return strings.text("prompt.auth.failed", ["noun": noun])
    case .unavailable: return strings.text("prompt.auth.unavailable", ["noun": noun])
    }
}
