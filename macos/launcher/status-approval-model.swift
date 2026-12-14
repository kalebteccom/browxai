// Pure model for the approval alert the menu-bar app shows when an agent asks
// to open a desktop session on a named macOS app, or to launch one from inside
// a session (the `native_desktop_app` hold, tool `open_session` or
// `desktop_app_launch`; RFC 0025 Slice P5). Every other prompt's text is in
// status-prompt-model.swift, and the flow that shows them all is
// status-prompt-flow-model.swift. No AppKit and no LocalAuthentication: the
// presenter, the authenticator, the app facts lookup, and the sealed settings
// writer are seams (status-prompt-coordinator.swift), so the self-check drives
// every path with fakes.
//
// What the alert says (RFC 0025 sections 4 and 5):
// - Every person-facing string comes from the shared localized catalog
//   (macos/launcher/{en,es}.lproj/Localizable.strings via AppStrings).
// - The title and body name the app by its localized bundle display name
//   (`CFBundleDisplayName` else `CFBundleName`), cleaned by `approvalOneLine`
//   and cut to `approvalAppNameMaxChars` (60). With neither, the fallback
//   slot (`prompt.appNameFallback`) is used. The bundle identifier is NEVER
//   shown in a prompt.
// - The verified code-signing line (`apple`, `identifiedDeveloper`, `unsigned`)
//   sits directly under the app line.
// - The action line follows `open_session` vs `desktop_app_launch`. Only the
//   exact tool `desktop_app_launch` reads as a launch; any other value reads as
//   an open, and the tool text itself is never shown.
// - Risk lines appear for any high-reach category (known or unknown), for any
//   unsigned/ad-hoc/invalid app, and for `axTree` / `backgroundAx` facts.
// - The agent's session label is marked unverified, sanitized, and cut to 64.
// - Deny is the default button and Escape; Allow is second.
// - "Always allow" checkbox is offered ONLY when:
//     1. The daemon sent `rememberable: true`,
//     2. The app is a valid non-permabanned macOS bundle ID,
//     3. The app is NOT high-reach (P5 keeps the box hidden on high-reach; P8
//        unlocks high-reach "Always allow" later), AND
//     4. The app has a cryptographically verified Apple or Identified Developer
//        signature (HARD INVARIANT: unsigned / ad-hoc / invalid / unverifiable
//        apps MUST NEVER be rememberable).
// - EVERY Allow on a desktop prompt (box clear or checked, normal or high-reach)
//   requires one owner authentication (`LAContext` `.deviceOwnerAuthentication`).
//   A cancelled, failed or unavailable authentication is a deny and writes nothing.

import Foundation

let approvalSessionMaxChars = 64
let approvalAppNameMaxChars = 60

/// Enables the "Always allow" checkbox on desktop prompts (RFC 0025 Slice P7).
let desktopAlwaysAllowOfferEnabled = true

/// Enables "Always allow" for signed high-reach desktop apps with no expiry
/// (RFC 0025 Slice P8, confirmed by owner ruling 2026-12-07).
let desktopHighReachAlwaysAllowEnabled = true

/// What the approval asks to do with the app, read from the frame's `tool`.
enum ApprovalVerb: Equatable {
    case open
    case launch
}

/// The exact tool `desktop_app_launch` is a launch. Anything else falls back to
/// the open wording, the stricter-sounding of the two.
func approvalVerb(_ request: OperatorRequest) -> ApprovalVerb {
    request.tool == "desktop_app_launch" ? .launch : .open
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

/// All nine high-reach categories in browxai's table
/// (src/engine/adapters/desktop/desktop-high-reach.ts, RFC 0025 section 2.2).
let approvalHighReachCategories = [
    "terminal", "script-editor", "browser", "password-manager", "system-settings",
    "installer", "remote-access", "security", "file-manager",
]

/// Catalog risk-line key for one high-reach category name. Unknown categories
/// map to `prompt.desktop.risk.unknown` and are never echoed verbatim.
func approvalRiskKey(for category: String) -> String {
    switch category {
    case "browser": return "prompt.desktop.risk.browser"
    case "terminal": return "prompt.desktop.risk.terminal"
    case "script-editor": return "prompt.desktop.risk.scriptEditor"
    case "password-manager": return "prompt.desktop.risk.passwordManager"
    case "system-settings": return "prompt.desktop.risk.systemTool"
    case "installer": return "prompt.desktop.risk.installer"
    case "remote-access": return "prompt.desktop.risk.remoteAccess"
    case "security": return "prompt.desktop.risk.security"
    case "file-manager": return "prompt.desktop.risk.fileManager"
    case "unsigned": return "prompt.desktop.risk.unsigned"
    default: return "prompt.desktop.risk.unknown"
    }
}

/// Catalog short-label key for one category name (used in generic prompts and
/// Settings descriptions).
func approvalCategoryLabelKey(for category: String) -> String {
    switch category {
    case "browser": return "prompt.desktop.category.browser"
    case "terminal": return "prompt.desktop.category.terminal"
    case "script-editor": return "prompt.desktop.category.scriptEditor"
    case "password-manager": return "prompt.desktop.category.passwordManager"
    case "system-settings": return "prompt.desktop.category.systemTool"
    case "installer": return "prompt.desktop.category.installer"
    case "remote-access": return "prompt.desktop.category.remoteAccess"
    case "security": return "prompt.desktop.category.security"
    case "file-manager": return "prompt.desktop.category.fileManager"
    case "unsigned": return "prompt.desktop.category.unsigned"
    default: return "prompt.desktop.category.unknown"
    }
}

/// Localized short category label (e.g. "a web browser" / "un navegador web").
func approvalCategoryLabel(_ category: String, strings: AppStrings = .mainBundle) -> String {
    strings.text(approvalCategoryLabelKey(for: category))
}

/// Whether Allow on this desktop request needs owner authentication.
/// RFC 0025 section 1.3 & Q1: EVERY desktop app prompt requires owner
/// authentication on Allow (both Allow Once and Always Allow, normal and
/// high-reach).
func approvalNeedsOwnerAuthentication(_ request: OperatorRequest) -> Bool {
    request.kind == .approval && request.scope == "native_desktop_app"
}

/// Only a desktop app open/launch on a named macOS app uses the dedicated
/// desktop approval alert.
func approvalIsShowable(_ request: OperatorRequest) -> Bool {
    request.kind == .approval && request.scope == "native_desktop_app" && isValidBundleId(request.app)
}

/// Whether this desktop prompt may offer the "Always allow" checkbox and
/// accept `rememberAlways == true` (RFC 0025 sections 1.1, 1.3, 4, 10.2 & Q9).
///
/// SECURITY:
/// - Requires `alwaysAllowOfferEnabled == true`.
/// - Requires `request.rememberable == true` from the daemon (keeps R7 env-listed
///   high-reach apps and cooldown prompts non-rememberable).
/// - Refuses built-in Permaban entries (Browxai family, System Settings, etc.).
/// - Offers the checkbox for signed high-reach apps when
///   `highReachAlwaysAllowEnabled == true` (Slice P8, default true); hides it
///   when false (pre-P8 check mode).
/// - HARD INVARIANT: unsigned / ad-hoc / invalid / unverifiable apps MUST
///   NEVER be rememberable (`facts.signer.isRememberable` and `boundTeamId` required).
func approvalCanRemember(
    _ request: OperatorRequest,
    facts: DesktopAppFacts,
    alwaysAllowOfferEnabled: Bool = desktopAlwaysAllowOfferEnabled,
    highReachAlwaysAllowEnabled: Bool = desktopHighReachAlwaysAllowEnabled
) -> Bool {
    guard alwaysAllowOfferEnabled else { return false }
    guard approvalIsShowable(request) else { return false }
    guard request.rememberable else { return false }
    guard !isBuiltInPermabanned(request.app) else { return false }
    // P7/P8 invariant: structural-only `public.app-category.developer-tools` apps
    // (not on the built-in high-reach table) stay strictly non-rememberable.
    guard !isStructuralOnlyHighReachApp(request.app, appCategoryType: facts.appCategoryType) else {
        return false
    }
    if !highReachAlwaysAllowEnabled {
        guard request.category.isEmpty,
            desktopHighReachCategory(request.app, appCategoryType: facts.appCategoryType) == nil
        else { return false }
    }
    guard facts.signer.isRememberable else { return false }
    guard facts.signer.boundTeamId != nil else { return false }
    return true
}

/// The app's display name for a desktop prompt: the cleaned localized bundle
/// name cut to `approvalAppNameMaxChars`, or `prompt.appNameFallback` when
/// absent. NEVER falls back to the bundle identifier (RFC 0025 section 4).
func approvalAppName(installedName: String?, strings: AppStrings = .mainBundle) -> String {
    let cleaned = approvalOneLine(installedName ?? "", max: approvalAppNameMaxChars)
    return cleaned.isEmpty ? strings.text("prompt.appNameFallback") : cleaned
}

/// Localized signer line for the verified `DesktopAppSigner`.
func approvalSignerLine(_ signer: DesktopAppSigner, strings: AppStrings = .mainBundle) -> String {
    switch signer {
    case .apple:
        return strings.text("prompt.desktop.signer.apple")
    case .identifiedDeveloper(let name, _):
        let cleanName = approvalOneLine(name, max: approvalDeveloperNameMaxChars)
        if cleanName.isEmpty {
            return strings.text("prompt.desktop.signer.unsigned")
        }
        return strings.text("prompt.desktop.signer.identifiedDeveloper", ["developerName": cleanName])
    case .unsigned:
        return strings.text("prompt.desktop.signer.unsigned")
    }
}

/// Localized Touch ID reason when the "Always allow" checkbox is clear.
func approvalOnceAuthReason(verb: ApprovalVerb, appName: String, strings: AppStrings = .mainBundle) -> String {
    let key = verb == .launch ? "prompt.desktop.authReason.once.launch" : "prompt.desktop.authReason.once.open"
    return strings.text(key, ["appName": appName])
}

/// Localized Touch ID reason when the "Always allow" checkbox is checked.
func approvalAlwaysAuthReason(appName: String, strings: AppStrings = .mainBundle) -> String {
    strings.text("prompt.desktop.authReason.always", ["appName": appName])
}

struct ApprovalAlertContent: Equatable {
    let appName: String
    let iconPath: String?
    let title: String
    let informative: String
    /// First is Deny (default and Escape); second is Allow.
    let buttons: [String]
    let needsOwnerAuthentication: Bool
    /// Touch ID reason for Allow Once (box clear).
    let authenticationReason: String
    /// True only when the "Always allow" checkbox may be offered and checked.
    let canRemember: Bool
    /// Checkbox label when `canRemember` is true.
    let alwaysLabel: String?
    /// Checkbox help line when `canRemember` is true.
    let alwaysHelp: String?
    /// Touch ID reason for Always Allow (box checked) when `canRemember` is true.
    let alwaysAuthenticationReason: String?
}

/// Build the localized desktop app approval alert from the daemon's facts and
/// the locally inspected bundle facts (`DesktopAppFacts`).
func buildApprovalAlert(
    _ request: OperatorRequest,
    facts: DesktopAppFacts,
    strings: AppStrings = .mainBundle,
    alwaysAllowOfferEnabled: Bool = desktopAlwaysAllowOfferEnabled,
    highReachAlwaysAllowEnabled: Bool = desktopHighReachAlwaysAllowEnabled
) -> ApprovalAlertContent {
    let name = approvalAppName(installedName: facts.displayName, strings: strings)
    let verb = approvalVerb(request)
    let titleKey = verb == .launch ? "prompt.desktop.ask.launch.title" : "prompt.desktop.ask.open.title"
    let bodyKey = verb == .launch ? "prompt.desktop.ask.launch.body" : "prompt.desktop.ask.open.body"
    let actionKey = verb == .launch ? "prompt.desktop.actionLine.launch" : "prompt.desktop.actionLine.open"

    // Effective category: prefer daemon fact, fall back to local high-reach table
    // and structural LSApplicationCategoryType rule for defense in depth.
    let effectiveCategory = !request.category.isEmpty
        ? request.category
        : (desktopHighReachCategory(request.app, appCategoryType: facts.appCategoryType) ?? "")

    var lines: [String] = [
        strings.text(bodyKey, ["appName": name]),
        approvalSignerLine(facts.signer, strings: strings),
        strings.text(actionKey),
    ]
    if !effectiveCategory.isEmpty {
        lines.append(strings.text(approvalRiskKey(for: effectiveCategory), ["appName": name]))
    }
    if !facts.signer.isRememberable {
        lines.append(strings.text("prompt.desktop.risk.unsigned", ["appName": name]))
    }
    if request.axTree {
        lines.append(strings.text("prompt.desktop.risk.axTree", ["appName": name]))
    }
    if request.backgroundAx {
        lines.append(strings.text("prompt.desktop.risk.backgroundInput", ["appName": name]))
    }

    let cleanedSession = approvalOneLine(request.session, max: approvalSessionMaxChars)
    let agentLabel = cleanedSession.isEmpty ? strings.text("prompt.generic.emptyValue") : cleanedSession
    lines.append(strings.text("prompt.agentNameLine", ["agentName": agentLabel]))
    lines.append(strings.text("prompt.authLine"))

    let canRemember = approvalCanRemember(
        request, facts: facts, alwaysAllowOfferEnabled: alwaysAllowOfferEnabled,
        highReachAlwaysAllowEnabled: highReachAlwaysAllowEnabled)
    let isHighReach = !effectiveCategory.isEmpty
    let settingsPlace = strings.text("settings.desktopApps.settingsPlace")
    let alwaysLabel = canRemember ? strings.text("prompt.desktop.always.label", ["appName": name]) : nil
    let alwaysHelpKey = isHighReach ? "prompt.desktop.always.helpHighReach" : "prompt.desktop.always.help"
    let alwaysHelp = canRemember
        ? strings.text(alwaysHelpKey, ["appName": name, "settingsPlace": settingsPlace])
        : nil
    let onceReason = approvalOnceAuthReason(verb: verb, appName: name, strings: strings)
    let alwaysReason = canRemember ? approvalAlwaysAuthReason(appName: name, strings: strings) : nil

    return ApprovalAlertContent(
        appName: name,
        iconPath: facts.bundlePath,
        title: strings.text(titleKey, ["appName": name]),
        informative: lines.joined(separator: "\n"),
        buttons: [strings.text("prompt.button.deny"), strings.text("prompt.button.allow")],
        needsOwnerAuthentication: true,
        authenticationReason: onceReason,
        canRemember: canRemember,
        alwaysLabel: alwaysLabel,
        alwaysHelp: alwaysHelp,
        alwaysAuthenticationReason: alwaysReason)
}

// MARK: - Localized desktop notices

/// The one-line notice for the status item when a prompt goes away unanswered.
/// Nil when the app is quitting.
func approvalAbandonNotice(_ cause: OperatorAbandonCause, strings: AppStrings = .mainBundle) -> String? {
    switch cause {
    case .daemonTimeout, .serverTimeout: return strings.text("prompt.abandon.expired")
    // browxai never ends an approval by detection; read one as a cancel.
    case .cancelled, .detected: return strings.text("prompt.abandon.cancelled")
    case .disconnected: return strings.text("prompt.abandon.disconnected")
    case .shutdown: return nil
    }
}

func approvalAuthenticationNotice(
    _ result: OwnerAuthenticationResult,
    verb: ApprovalVerb = .open,
    strings: AppStrings = .mainBundle
) -> String? {
    let nounKey = verb == .launch ? "prompt.auth.noun.launch" : "prompt.auth.noun.open"
    let noun = strings.text(nounKey)
    switch result {
    case .authenticated: return nil
    case .cancelled: return strings.text("prompt.auth.cancelled", ["noun": noun])
    case .failed: return strings.text("prompt.auth.failed", ["noun": noun])
    case .unavailable: return strings.text("prompt.auth.unavailable", ["noun": noun])
    }
}

func desktopPersistSavedNotice(appName: String, strings: AppStrings = .mainBundle) -> String {
    strings.text("prompt.desktop.persistSaved", ["appName": appName])
}

func desktopPersistFailedNotice(appName: String, strings: AppStrings = .mainBundle) -> String {
    strings.text("prompt.desktop.persistFailed", ["appName": appName])
}

func desktopCooldownNotice(appName: String, minutes: Int, strings: AppStrings = .mainBundle) -> String {
    strings.text("prompt.desktop.cooldown", ["appName": appName, "minutes": String(minutes)])
}

func desktopBannedNotice(appName: String, strings: AppStrings = .mainBundle) -> String {
    strings.text("prompt.desktop.banned", ["appName": appName])
}

func desktopSelfBlockedNotice(strings: AppStrings = .mainBundle) -> String {
    strings.text("prompt.desktop.self")
}
