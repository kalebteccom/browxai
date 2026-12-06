// Pure model for the approval alert the menu-bar app shows when a desktop
// session asks to open a named macOS app (the `native_desktop_app` hold, tool
// `open_session`). Every other prompt's text is in status-prompt-model.swift,
// and the flow that shows them all is status-prompt-flow-model.swift. No
// AppKit and no LocalAuthentication: the presenter and the authenticator are
// seams (status-prompt-coordinator.swift), so the self-check drives every path
// with fakes.
//
// What the alert says:
// - The title names the app by the name its installed bundle gives, looked up
//   from the trusted bundle id. The bundle id itself is on its own line.
// - The category from browxai's high-reach table, in plain words.
// - The action, fixed text: "open a desktop session on this app".
// - The agent's session name, on a line marked as unverified: cut to
//   `approvalSessionMaxChars`, with control, bidi and other format characters
//   removed by the release notes sanitizer.
// - Deny is the default button and Escape; Allow is the second. No "remember".
//
// Who decides: Allow on an app with a high-reach category asks for owner
// authentication (Touch ID, an Apple Watch or the login password) through the
// same gate the Capabilities pane uses. A cancelled, failed or unavailable
// authentication is a deny. An app with no category (an app that is not on the
// desktop apps list) is allowed by the button alone.
//
// Abandoned prompts: when browxai cancels, its 90 second wait or the app's own
// timer runs out, the daemon disconnects or the app quits, the alert or the
// authentication sheet goes away and nothing is sent for it. The status item
// records a one-line notice.

import Foundation

let approvalSessionMaxChars = 64
let approvalAppNameMaxChars = 60
let approvalAction = "open a desktop session on this app"
let approvalDenyButton = "Deny"
let approvalAllowButton = "Allow"

/// Untrusted text as one short line: the release notes sanitizer, then line
/// breaks and tabs become spaces, runs of spaces collapse, double quotes become
/// single ones (the line quotes the text), and the result is cut to `max`
/// characters with "..." at the end. A combining mark at the start, or after a
/// space or a quote, is dropped, so it cannot fuse with the label or the quote
/// the line puts around the text.
func approvalOneLine(_ raw: String, max: Int) -> String {
    let sanitized = sanitizeReleaseNotes(String(raw.unicodeScalars.prefix(4 * max + 64))).text
    var scalars = String.UnicodeScalarView()
    var previous: Unicode.Scalar?
    for s in sanitized.unicodeScalars {
        if approvalIsCombiningMark(s), previous.map({ " \n\t\"'".unicodeScalars.contains($0) }) ?? true { continue }
        let kept: Unicode.Scalar = s == "\"" ? "'" : s
        scalars.append(kept)
        previous = kept
    }
    let clean = String(scalars)
    var out = ""
    var lastSpace = false
    for ch in clean {
        if ch == "\n" || ch == "\t" || ch == " " {
            if !lastSpace && !out.isEmpty { out.append(" ") }
            lastSpace = true
            continue
        }
        lastSpace = false
        out.append(ch)
    }
    while out.hasSuffix(" ") { out.removeLast() }
    if out.count > max {
        out = String(out.prefix(max - 3))
        while out.hasSuffix(" ") { out.removeLast() }
        out += "..."
    }
    return out
}

private func approvalIsCombiningMark(_ s: Unicode.Scalar) -> Bool {
    switch s.properties.generalCategory {
    case .nonspacingMark, .enclosingMark, .spacingMark: return true
    default: return false
    }
}

/// Plain words for each category in browxai's high-reach table
/// (src/engine/adapters/desktop/desktop-high-reach.ts).
struct ApprovalCategoryWords: Equatable {
    /// "a web browser", after "<app> is".
    let what: String
    /// What a session on it can do, as a clause after "a session on it".
    let reach: String
}

let approvalHighReachCategories = [
    "terminal", "script-editor", "browser", "password-manager", "system-settings", "installer", "remote-access", "security",
]

func approvalCategoryWords(_ category: String) -> ApprovalCategoryWords {
    switch category {
    case "browser": return ApprovalCategoryWords(what: "a web browser", reach: "reads and acts on web pages and the accounts signed in to them")
    case "terminal": return ApprovalCategoryWords(what: "a terminal", reach: "runs commands as you")
    case "script-editor": return ApprovalCategoryWords(what: "a script editor", reach: "writes and runs scripts as you")
    case "password-manager": return ApprovalCategoryWords(what: "a password manager", reach: "reads your passwords and other secrets")
    case "system-settings": return ApprovalCategoryWords(what: "a system settings app", reach: "changes how this Mac is set up")
    case "installer": return ApprovalCategoryWords(what: "an installer", reach: "installs and removes software")
    case "remote-access": return ApprovalCategoryWords(what: "a remote access app", reach: "reaches other computers")
    case "security": return ApprovalCategoryWords(what: "a security tool", reach: "changes accounts and reads system logs")
    default:
        // A category this app does not know yet is still high reach.
        return ApprovalCategoryWords(what: "on Browxai's high-reach list", reach: "reaches far past the app itself")
    }
}

/// Whether Allow on this request needs owner authentication: any high-reach
/// category, known or not.
func approvalNeedsOwnerAuthentication(_ request: OperatorRequest) -> Bool {
    !request.category.isEmpty
}

/// Only a desktop app open on a named macOS app is ever shown.
func approvalIsShowable(_ request: OperatorRequest) -> Bool {
    request.kind == .approval && request.scope == "native_desktop_app" && isValidBundleId(request.app)
}

/// The app's display name: the installed bundle's name when there is one, else
/// the bundle id. Cleaned like any outside text.
func approvalAppName(bundleID: String, installedName: String?) -> String {
    let name = approvalOneLine(installedName ?? "", max: approvalAppNameMaxChars)
    return name.isEmpty ? bundleID : name
}

struct ApprovalAlertContent: Equatable {
    let title: String
    let informative: String
    /// First is the default and Escape.
    let buttons: [String]
    let needsOwnerAuthentication: Bool
    /// For the system sheet: "Browxai is trying to <reason>."
    let authenticationReason: String?
}

func buildApprovalAlert(_ request: OperatorRequest, installedName: String?) -> ApprovalAlertContent {
    let name = approvalAppName(bundleID: request.app, installedName: installedName)
    let needsAuth = approvalNeedsOwnerAuthentication(request)
    var lines: [String] = []
    if needsAuth {
        let words = approvalCategoryWords(request.category)
        lines.append("\(name) is \(words.what). A session on it \(words.reach).")
    } else {
        lines.append("\(name) is not on the desktop apps list, so each open asks you.")
    }
    lines.append("")
    lines.append("App: \(request.app)")
    lines.append("Action: \(approvalAction)")
    let session = approvalOneLine(request.session, max: approvalSessionMaxChars)
    lines.append("Session name from the agent, unverified: \(session.isEmpty ? "(none)" : "\"\(session)\"")")
    if needsAuth {
        lines.append("")
        lines.append("Allow asks for Touch ID, your Apple Watch or your login password.")
    }
    return ApprovalAlertContent(
        title: "Open a session on \(name)?",
        informative: lines.joined(separator: "\n"),
        buttons: [approvalDenyButton, approvalAllowButton],
        needsOwnerAuthentication: needsAuth,
        authenticationReason: needsAuth ? "let an agent open a session on \(name)" : nil)
}

/// The one-line notice for the status item when a prompt goes away unanswered.
/// Nil when the app is quitting.
func approvalAbandonNotice(_ cause: OperatorAbandonCause) -> String? {
    switch cause {
    case .daemonTimeout, .serverTimeout: return "An approval request expired."
    case .cancelled: return "An approval request was withdrawn."
    case .disconnected: return "An approval request ended when the daemon disconnected."
    case .shutdown: return nil
    }
}

func approvalAuthenticationNotice(_ result: OwnerAuthenticationResult) -> String? {
    switch result {
    case .authenticated: return nil
    case .cancelled: return "Authentication was cancelled, so the app open was denied."
    case .failed: return "Authentication did not succeed, so the app open was denied."
    case .unavailable: return "This Mac could not ask for Touch ID or your login password, so the app open was denied."
    }
}

// MARK: - The flow

/// How the alert came down.
enum ApprovalAlertReturn: Equatable {
    case deny
    case allow
    /// The app took it down (`abortAlert`), or it ended in a way that is not a
    /// button. Counts as deny unless the flow asked for it.
    case abandoned
}

/// `NSApplication.ModalResponse` raw values: the first button is 1000 and the
/// second 1001. Everything else (abort, stop, Escape handled elsewhere) is
/// not an Allow.
func approvalAlertReturn(modalResponseRaw raw: Int) -> ApprovalAlertReturn {
    switch raw {
    case 1000: return .deny
    case 1001: return .allow
    default: return .abandoned
    }
}

enum ApprovalUIEffect: Equatable {
    case show(id: String, ApprovalAlertContent)
    /// Take the alert for `id` down. The presenter still reports its return.
    case abortAlert(id: String)
    case authenticate(id: String, reason: String)
    case cancelAuthentication(id: String)
    case answer(id: String, OperatorDecision)
    case notice(String)
}

/// One prompt on screen at a time, with what waits behind it. The server sends
/// the next prompt only after the last one is answered or dismissed, so the
/// queue here only holds a prompt that arrived while an alert was coming down.
struct ApprovalFlow {
    enum Phase: Equatable {
        case idle
        /// The content is what the person sees, so Allow acts on exactly that.
        case alert(OperatorRequest, ApprovalAlertContent)
        /// The alert was told to come down; its return is still to arrive.
        case closing(id: String)
        case authenticating(OperatorRequest)
    }

    private(set) var phase: Phase = .idle
    private(set) var waiting: [OperatorRequest] = []
    let content: (OperatorRequest) -> ApprovalAlertContent

    init(content: @escaping (OperatorRequest) -> ApprovalAlertContent) {
        self.content = content
    }

    mutating func present(_ request: OperatorRequest) -> [ApprovalUIEffect] {
        guard approvalIsShowable(request) else { return [.answer(id: request.id, request.refusal)] }
        guard phase == .idle else {
            waiting.append(request)
            return []
        }
        let shown = content(request)
        phase = .alert(request, shown)
        return [.show(id: request.id, shown)]
    }

    mutating func dismissed(id: String, cause: OperatorAbandonCause) -> [ApprovalUIEffect] {
        let notice = approvalAbandonNotice(cause).map { [ApprovalUIEffect.notice($0)] } ?? []
        switch phase {
        case .alert(let r, _) where r.id == id:
            phase = .closing(id: id)
            return [.abortAlert(id: id)] + notice
        case .authenticating(let r) where r.id == id:
            phase = .idle
            return [.cancelAuthentication(id: id)] + notice + promote()
        default:
            guard waiting.contains(where: { $0.id == id }) else { return [] }
            waiting.removeAll { $0.id == id }
            return notice
        }
    }

    mutating func alertReturned(id: String, _ choice: ApprovalAlertReturn) -> [ApprovalUIEffect] {
        switch phase {
        case .closing(let closing) where closing == id:
            phase = .idle
            return promote()
        case .alert(let r, let shown) where r.id == id:
            if choice == .allow {
                // Read from the request as well, so no content can skip the check.
                if shown.needsOwnerAuthentication || approvalNeedsOwnerAuthentication(r) {
                    let reason = shown.authenticationReason ?? "let an agent open a session on \(r.app)"
                    phase = .authenticating(r)
                    return [.authenticate(id: id, reason: reason)]
                }
                phase = .idle
                return [.answer(id: id, .approve)] + promote()
            }
            phase = .idle
            return [.answer(id: id, .deny)] + promote()
        default:
            return []
        }
    }

    mutating func authenticationFinished(id: String, _ result: OwnerAuthenticationResult) -> [ApprovalUIEffect] {
        guard case .authenticating(let r) = phase, r.id == id else { return [] }
        phase = .idle
        if result == .authenticated { return [.answer(id: id, .approve)] + promote() }
        let notice = approvalAuthenticationNotice(result).map { [ApprovalUIEffect.notice($0)] } ?? []
        return [.answer(id: id, .deny)] + notice + promote()
    }

    private mutating func promote() -> [ApprovalUIEffect] {
        guard phase == .idle, !waiting.isEmpty else { return [] }
        return present(waiting.removeFirst())
    }
}
