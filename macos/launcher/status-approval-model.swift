// Pure model for the approval alert the menu-bar app shows when an agent asks
// to open a desktop session on a named macOS app, or to launch one from inside
// a session (the `native_desktop_app` hold, tool `open_session` or
// `desktop_app_launch`). Every other prompt's text is in status-prompt-model.swift,
// and the flow that shows them all is status-prompt-flow-model.swift. No
// AppKit and no LocalAuthentication: the presenter and the authenticator are
// seams (status-prompt-coordinator.swift), so the self-check drives every path
// with fakes.
//
// What the alert says:
// - The title names the app by the name its installed bundle gives, looked up
//   from the trusted bundle id. The bundle id itself is on its own line.
// - The category from browxai's high-reach table, in plain words.
// - The action, fixed text per tool: "open a desktop session on this app", or
//   "launch this app on this Mac" for `desktop_app_launch`. The title, the
//   category sentence, the authentication reason and the notices follow the
//   same split. Only the exact tool `desktop_app_launch` reads as a launch; any
//   other value, missing, unknown, long or with control characters, reads as a
//   session open, and the tool text itself is never shown.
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
let approvalLaunchAction = "launch this app on this Mac"
let approvalDenyButton = "Deny"
let approvalAllowButton = "Allow"

/// What the approval asks to do with the app, read from the frame's `tool`.
enum ApprovalVerb: Equatable {
    case open
    case launch
}

/// The exact tool `desktop_app_launch` is a launch. Anything else falls back to
/// the session open wording, the stricter-sounding of the two.
func approvalVerb(_ request: OperatorRequest) -> ApprovalVerb {
    request.tool == "desktop_app_launch" ? .launch : .open
}

/// The fixed words for one verb. `name` is the cleaned app name.
struct ApprovalVerbWords: Equatable {
    let verb: ApprovalVerb

    var action: String { verb == .launch ? approvalLaunchAction : approvalAction }
    /// Before the category's reach clause: "A session on it runs commands as you."
    var subject: String { verb == .launch ? "A launch of it" : "A session on it" }
    /// In "so each open asks you".
    var each: String { verb == .launch ? "launch" : "open" }
    /// In "so the app open was denied".
    var noticeNoun: String { verb == .launch ? "app launch" : "app open" }

    func title(_ name: String) -> String {
        verb == .launch ? "Launch \(name)?" : "Open a session on \(name)?"
    }

    /// For the system sheet: "Browxai is trying to <reason>."
    func reason(_ name: String) -> String {
        verb == .launch ? "let an agent launch \(name)" : "let an agent open a session on \(name)"
    }
}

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
    let verb = ApprovalVerbWords(verb: approvalVerb(request))
    var lines: [String] = []
    if needsAuth {
        let words = approvalCategoryWords(request.category)
        lines.append("\(name) is \(words.what). \(verb.subject) \(words.reach).")
    } else {
        lines.append("\(name) is not on the desktop apps list, so each \(verb.each) asks you.")
    }
    lines.append("")
    lines.append("App: \(request.app)")
    lines.append("Action: \(verb.action)")
    let session = approvalOneLine(request.session, max: approvalSessionMaxChars)
    lines.append("Session name from the agent, unverified: \(session.isEmpty ? "(none)" : "\"\(session)\"")")
    if needsAuth {
        lines.append("")
        lines.append("Allow asks for Touch ID, your Apple Watch or your login password.")
    }
    return ApprovalAlertContent(
        title: verb.title(name),
        informative: lines.joined(separator: "\n"),
        buttons: [approvalDenyButton, approvalAllowButton],
        needsOwnerAuthentication: needsAuth,
        authenticationReason: needsAuth ? verb.reason(name) : nil)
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

func approvalAuthenticationNotice(_ result: OwnerAuthenticationResult, verb: ApprovalVerb = .open) -> String? {
    let noun = ApprovalVerbWords(verb: verb).noticeNoun
    switch result {
    case .authenticated: return nil
    case .cancelled: return "Authentication was cancelled, so the \(noun) was denied."
    case .failed: return "Authentication did not succeed, so the \(noun) was denied."
    case .unavailable: return "This Mac could not ask for Touch ID or your login password, so the \(noun) was denied."
    }
}
