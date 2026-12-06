// Pure model for every prompt the menu-bar app shows while it hosts the
// operator channel: the approval hooks and page prompts (`approval`), and the
// four `await_human` kinds (`acknowledge`, `confirm`, `choose`, `input`). While
// the channel is on, the app is the daemon's only answer path, so each kind a
// person can be asked has an alert here. No AppKit: the presenter is a seam
// (status-prompt-coordinator.swift), and the self-check drives every path with
// a fake.
//
// What decides what:
// - The title and the lead line are fixed text per kind and scope. Nothing the
//   agent or a page wrote is in a title.
// - Trusted facts from browxai (tool, app, category) are shown on their own
//   lines. The summary, the prompt, the choices and the session name are
//   untrusted: each is cleaned by the release notes sanitizer, made one line,
//   cut to a cap at or under the TypeScript field cap, and quoted.
// - Buttons, and what Return and Escape do, are per kind. The first button is
//   the default (Return). Deny is first for every approval.
// - Owner authentication guards Allow only on the person-only high-risk scopes:
//   `native_desktop_app` with a high-reach category, `native_device_app` and
//   `native_secret_type`. Every other approval is a plain one-shot answer.
// - No answer carries a grant. An Allow covers the one request on screen.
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
    /// A pop-up menu with these items, numbered, first selected.
    case choices([String])
    /// A text field. `secret` makes it a secure field that shows dots.
    case text(secret: Bool)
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
    let needsOwnerAuthentication: Bool
    /// For the system sheet: "Browxai is trying to <reason>." Fixed text only.
    let authenticationReason: String?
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

func promptScopeWords(_ scope: String) -> PromptScopeWords {
    switch scope {
    case "navigate_off_allowlist":
        return PromptScopeWords(
            title: "Allow a page off the allowed sites?",
            lead: "An agent wants to open a page that is not on the allowed-origins list.")
    case "byob_action":
        return PromptScopeWords(
            title: "Allow an action in your attached browser?",
            lead: "An agent wants to act in the browser you attached, where you may be signed in.")
    case "native_device_app":
        return PromptScopeWords(
            title: "Allow an app on your phone?",
            lead: "An agent wants to launch or install a phone app that Browxai sends to a person every time.")
    case "native_desktop_app":
        return PromptScopeWords(
            title: "Allow a desktop app?",
            lead: "An agent wants to reach a desktop app that Browxai sends to a person every time.")
    case "native_secret_type":
        return PromptScopeWords(
            title: "Allow a password fill?",
            lead: "An agent wants to type a stored secret into a password field. The secret is not shown here.")
    case "permission":
        return PromptScopeWords(title: "Allow a site permission?", lead: "A page asks for a browser permission.")
    case "notification":
        return PromptScopeWords(title: "Allow a page notification?", lead: "A page wants to show a notification.")
    default:
        return PromptScopeWords(title: "Allow an agent action?", lead: "Browxai holds this action until a person answers.")
    }
}

/// Whether Allow needs owner authentication. Read from the request, so no
/// content can skip it.
func promptNeedsOwnerAuthentication(_ request: OperatorRequest) -> Bool {
    guard request.kind == .approval else { return false }
    switch request.scope {
    case "native_desktop_app": return !request.category.isEmpty
    case "native_device_app", "native_secret_type": return true
    default: return false
    }
}

/// The sheet's reason for each person-only scope, naming its action. macOS
/// prints it as "Browxai is trying to <reason>.", so each is a short lowercase
/// verb phrase with no full stop. Fixed text: no app id, summary or other
/// agent text reaches the system sheet. Nil for a scope with no owner
/// authentication. A named macOS app open has its own reason that names the
/// installed app (status-approval-model.swift).
func promptAuthenticationReason(scope: String) -> String? {
    switch scope {
    case "native_desktop_app": return "let an agent open a high-reach desktop app"
    case "native_device_app": return "let an agent open an app on a connected phone"
    case "native_secret_type": return "let an agent type a stored secret into an app"
    default: return nil
    }
}

/// The sheet's reason for a request whose Allow needs the owner.
func promptAuthenticationReason(_ request: OperatorRequest) -> String? {
    guard promptNeedsOwnerAuthentication(request) else { return nil }
    return promptAuthenticationReason(scope: request.scope)
}

/// `Label: "text"` for untrusted text, or `Label: (none)` when nothing is left.
func promptQuoted(_ label: String, _ raw: String, max: Int) -> String {
    let text = approvalOneLine(raw, max: max)
    return "\(label): \(text.isEmpty ? "(none)" : "\"\(text)\"")"
}

let promptAuthenticationLine = "Allow asks for Touch ID, your Apple Watch or your login password."
let promptTruncatedLine = "Browxai cut some of this text to fit."

private func promptSessionLine(_ request: OperatorRequest) -> String {
    promptQuoted("Session name from the agent, unverified", request.session, max: approvalSessionMaxChars)
}

/// The desktop app open alert (status-approval-model.swift), as prompt content.
func promptContent(fromApproval a: ApprovalAlertContent) -> PromptContent {
    PromptContent(
        kind: .approval, title: a.title, informative: a.informative, buttons: a.buttons, actions: [.deny, .allow],
        escape: .deny, accessory: .none, needsOwnerAuthentication: a.needsOwnerAuthentication,
        authenticationReason: a.authenticationReason)
}

/// The line naming the app, or nil when the frame names none. A phone app open
/// says the app is on the phone; any other scope with an app says `App:`.
func promptAppLine(_ request: OperatorRequest) -> String? {
    guard !request.app.isEmpty else { return nil }
    let label = request.scope == "native_device_app" ? "App on the phone" : "App"
    return "\(label): \(approvalOneLine(request.app, max: promptAppMaxChars))"
}

func buildApprovalPrompt(_ request: OperatorRequest) -> PromptContent {
    let words = promptScopeWords(request.scope)
    let needsAuth = promptNeedsOwnerAuthentication(request)
    var lines = [words.lead, ""]
    if !promptKnownApprovalScopes.contains(request.scope) {
        lines.append("Check: \(approvalOneLine(request.scope, max: promptToolMaxChars))")
    }
    lines.append("Tool: \(approvalOneLine(request.tool, max: promptToolMaxChars))")
    if let line = promptAppLine(request) { lines.append(line) }
    if !request.category.isEmpty { lines.append("Category: \(approvalCategoryWords(request.category).what)") }
    lines.append(promptQuoted("Request, unverified", request.summary, max: promptSummaryMaxChars))
    lines.append(promptSessionLine(request))
    if request.truncated { lines.append(promptTruncatedLine) }
    lines.append("")
    lines.append("Allow covers this one request.")
    if needsAuth { lines.append(promptAuthenticationLine) }
    return PromptContent(
        kind: .approval, title: words.title, informative: lines.joined(separator: "\n"),
        buttons: [approvalDenyButton, approvalAllowButton], actions: [.deny, .allow], escape: .deny,
        accessory: .none, needsOwnerAuthentication: needsAuth, authenticationReason: promptAuthenticationReason(request))
}

// MARK: - await_human

/// A choice as a pop-up item or a list line: numbered, so two choices that
/// clean to the same text stay apart, and NSPopUpButton never merges them.
func promptChoiceTitle(_ index: Int, _ raw: String, max: Int) -> String {
    let text = approvalOneLine(raw, max: max)
    return "\(index + 1). \(text.isEmpty ? "(empty)" : text)"
}

let promptOKButton = "OK"
let promptAbortButton = "Abort"
let promptNoButton = "No"
let promptYesButton = "Yes"
let promptCancelButton = "Cancel"
let promptChooseButton = "Choose"

func buildHumanPrompt(_ request: OperatorRequest) -> PromptContent {
    var lines: [String] = []
    let title: String
    var buttons: [String]
    var actions: [PromptAction]
    var accessory = PromptAccessory.none
    switch request.kind {
    case .acknowledge:
        title = "An agent is waiting for you"
        lines.append("Do what the agent asks, then click OK. Abort stops the agent's wait.")
        buttons = [promptOKButton, promptAbortButton]
        actions = [.done, .abort]
    case .confirm:
        title = "An agent asks a yes or no question"
        lines.append("Your answer goes back to the agent. Escape aborts the question.")
        buttons = [promptNoButton, promptYesButton]
        actions = [.confirm(false), .confirm(true)]
    case .choose:
        title = "An agent asks you to pick one"
        lines.append("Your pick goes back to the agent. Cancel aborts the question.")
        let choices = Array(request.choices.prefix(operatorMaxChoices))
        if choices.count <= promptMaxChoiceButtons {
            buttons = [promptCancelButton] + choices.indices.map { promptChoiceTitle($0, choices[$0], max: promptChoiceButtonMaxChars) }
            actions = [.abort] + choices.indices.map { PromptAction.pick($0) }
        } else {
            buttons = [promptCancelButton, promptChooseButton]
            actions = [.abort, .pickSelected]
            accessory = .choices(choices.indices.map { promptChoiceTitle($0, choices[$0], max: promptChoiceMaxChars) })
        }
    case .input, .approval:
        title = "An agent asks you to type an answer"
        lines.append("What you type goes back to the agent. Cancel aborts the question.")
        if request.secret { lines.append("The text is hidden as you type.") }
        buttons = [promptOKButton, promptCancelButton]
        actions = [.submitText, .abort]
        accessory = .text(secret: request.secret)
    }
    lines.append("")
    lines.append(promptQuoted("Message from the agent, unverified", request.prompt, max: promptTextMaxChars))
    if request.kind == .choose && request.choices.count <= promptMaxChoiceButtons {
        // The buttons are cut short; the list shows each choice in full.
        lines.append("Choices, unverified:")
        for (i, c) in request.choices.enumerated() { lines.append(promptChoiceTitle(i, c, max: promptChoiceMaxChars)) }
    }
    if request.omittedChoices > 0 {
        lines.append("Browxai left out \(request.omittedChoices) more choice\(request.omittedChoices == 1 ? "" : "s").")
    }
    lines.append(promptSessionLine(request))
    if request.truncated { lines.append(promptTruncatedLine) }
    return PromptContent(
        kind: request.kind, title: title, informative: lines.joined(separator: "\n"), buttons: buttons,
        actions: actions, escape: .abort, accessory: accessory, needsOwnerAuthentication: false, authenticationReason: nil)
}

/// The alert for any request. A desktop app open on a named macOS app keeps the
/// alert that names the installed app.
func buildPromptContent(_ request: OperatorRequest, installedName: String?) -> PromptContent {
    guard request.kind == .approval else { return buildHumanPrompt(request) }
    if approvalIsShowable(request) { return promptContent(fromApproval: buildApprovalAlert(request, installedName: installedName)) }
    return buildApprovalPrompt(request)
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

/// What the presenter reports. `selected` and `text` are read from the
/// accessory only for a button press.
struct PromptReturn: Equatable {
    let press: PromptPress
    var selected: Int? = nil
    var text: String? = nil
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
    case authenticate(reason: String)
}

let promptInputTooLongNotice = "The typed answer was over \(operatorMaxInputChars) characters, so the question was aborted."

/// What the app sends for how the alert came down. Anything that does not fit
/// the kind is the request's refusal. Never a grant.
func promptOutcome(_ request: OperatorRequest, _ content: PromptContent, _ ret: PromptReturn) -> PromptOutcome {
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
    func done(_ value: OperatorAnswerValue) -> PromptOutcome { .answer(OperatorUIAnswer(decision: .done, value: value), notice: nil) }
    switch (request.kind, action) {
    case (.approval, .deny):
        return .answer(OperatorUIAnswer(decision: .deny), notice: nil)
    case (.approval, .allow):
        if content.needsOwnerAuthentication || promptNeedsOwnerAuthentication(request) {
            let reason = content.authenticationReason ?? promptAuthenticationReason(request) ?? "let an agent go ahead"
            return .authenticate(reason: reason)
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
            return .answer(OperatorUIAnswer(decision: .abort), notice: promptInputTooLongNotice)
        }
        return done(.text(text))
    default:
        return refusal
    }
}

// MARK: - Notices

/// The one-line notice when a prompt goes away unanswered. Nil when the app is
/// quitting.
func promptAbandonNotice(_ kind: OperatorPromptKind, _ cause: OperatorAbandonCause) -> String? {
    if kind == .approval { return approvalAbandonNotice(cause) }
    switch cause {
    case .daemonTimeout, .serverTimeout: return "A question from an agent expired."
    case .cancelled: return "A question from an agent was withdrawn."
    case .disconnected: return "A question from an agent ended when the daemon disconnected."
    case .shutdown: return nil
    }
}

func promptAuthenticationNotice(_ request: OperatorRequest, _ result: OwnerAuthenticationResult) -> String? {
    if approvalIsShowable(request) { return approvalAuthenticationNotice(result, verb: approvalVerb(request)) }
    switch result {
    case .authenticated: return nil
    case .cancelled: return "Authentication was cancelled, so the request was denied."
    case .failed: return "Authentication did not succeed, so the request was denied."
    case .unavailable: return "This Mac could not ask for Touch ID or your login password, so the request was denied."
    }
}
