// Local self-check for the desktop app approval alert (status-approval-model.swift,
// run by status-prompt-flow-model.swift and status-prompt-coordinator.swift;
// RFC 0025 Slice P5), part of status-model-check.swift. Not compiled into
// Browxai.app and not run in CI. The text, the buttons, the signer and
// rememberable rules, owner authentication on every Allow, write-then-answer
// sealed persistence, and notices are checked as pure functions; then the real
// host, server, and `SealedDesktopAlwaysAllowWriter` run on a socket under the
// per-user temporary directory with a fake daemon, a fake presenter, a fake
// authenticator, and a fake keychain.

import Darwin
import Foundation

/// An alert the test answers. Used on one queue.
final class FakePromptPresenter: PromptPresenter {
    private let queue: DispatchQueue
    private(set) var shown: [PromptContent] = []
    private(set) var aborts = 0
    private var pending: ((PromptReturn) -> Void)?
    init(queue: DispatchQueue) { self.queue = queue }
    var isUp: Bool { pending != nil }
    func show(_ content: PromptContent, done: @escaping (PromptReturn) -> Void) {
        shown.append(content)
        pending = done
    }
    func abort() {
        aborts += 1
        let done = pending
        pending = nil
        // NSAlert reports the abort after its modal loop ends, on a later turn.
        queue.async { done?(PromptReturn(press: .abandoned)) }
    }
    /// The person pressed a button, or Escape.
    func press(_ ret: PromptReturn) {
        let done = pending
        pending = nil
        done?(ret)
    }
}

/// The approval alert's two buttons, and an alert that came down some other way.
extension PromptReturn {
    static let deny = PromptReturn(press: .button(0))
    static let allow = PromptReturn(press: .button(1))
    static let allowAlways = PromptReturn(press: .button(1), rememberAlways: true)
    static let denyChecked = PromptReturn(press: .button(0), rememberAlways: true)
    static let abandoned = PromptReturn(press: .abandoned)
}

/// The owner authentication sheet, answered by the test.
final class FakeApprovalAuthenticator: DesktopOwnerAuthenticator {
    private let queue: DispatchQueue
    private(set) var reasons: [String] = []
    private(set) var cancels = 0
    private var pending: ((OwnerAuthenticationResult) -> Void)?
    init(queue: DispatchQueue) { self.queue = queue }
    var isUp: Bool { pending != nil }
    func authenticate(reason: String, completion: @escaping (OwnerAuthenticationResult) -> Void) {
        reasons.append(reason)
        pending = completion
    }
    func cancel() {
        cancels += 1
        // LocalAuthentication still completes an invalidated evaluation, with a cancel.
        let completion = pending
        pending = nil
        queue.async { completion?(.cancelled) }
    }
    func finish(_ result: OwnerAuthenticationResult) {
        let completion = pending
        pending = nil
        completion?(result)
    }
}

final class FakeDesktopAppFactsProvider: DesktopAppFactsProvider {
    var factsByBundleID: [String: DesktopAppFacts] = [:]
    func appFacts(bundleID: String) -> DesktopAppFacts {
        factsByBundleID[bundleID] ?? DesktopAppFacts()
    }
}

final class FakeDesktopAlwaysAllowWriter: DesktopAlwaysAllowWriter {
    private(set) var calls: [String] = []
    private(set) var tokens: [PersistCancellationToken] = []
    private var pending: ((DesktopAlwaysAllowPersistResult) -> Void)?
    var immediateResult: DesktopAlwaysAllowPersistResult?

    var isPending: Bool { pending != nil }

    func persistAlwaysAllow(
        bundleID: String,
        cancel: PersistCancellationToken,
        completion: @escaping (DesktopAlwaysAllowPersistResult) -> Void
    ) {
        calls.append(bundleID)
        tokens.append(cancel)
        if let result = immediateResult {
            completion(cancel.isCancelled ? .cancelled : result)
        } else {
            pending = completion
        }
    }

    func finish(_ result: DesktopAlwaysAllowPersistResult) {
        let done = pending
        pending = nil
        done?(result)
    }
}

extension StatusModelCheck {
    static func checkApprovals() {
        checkApprovalOneLine()
        checkApprovalAlertText()
        checkApprovalAlertTool()
        checkApprovalRememberableInvariants()
        checkApprovalSupportSet()
        checkApprovalFlow()
        checkApprovalAsyncFactsAndCancelFlow()
        checkApprovalEndToEnd()
    }

    static func approvalRequest(
        id: String = "req_a", app: String = "company.thebrowser.Browser", category: String = "browser",
        session: String = "default", scope: String = "native_desktop_app", kind: OperatorPromptKind = .approval,
        tool: String = "open_session", rememberable: Bool = false, axTree: Bool = false, backgroundAx: Bool = false
    ) -> OperatorRequest {
        OperatorRequest(
            id: id, session: session, kind: kind, scope: kind == .approval ? scope : "", tool: kind == .approval ? tool : "",
            summary: "open_session \"\(app)\" on this desktop", prompt: "", choices: [],
            answers: kind == .approval ? [.approve, .deny] : [.done, .abort], grantScopes: [],
            truncated: false, omittedChoices: 0, daemonTimeoutMs: 90_000, app: app, category: category,
            rememberable: rememberable, axTree: axTree, backgroundAx: backgroundAx)
    }

    static let sampleAppleFacts = DesktopAppFacts(displayName: "Notes", signer: .apple)
    static let sampleArcFacts = DesktopAppFacts(
        displayName: "Arc", signer: .identifiedDeveloper(name: "The Browser Company", teamID: "ABCDE12345"))
    static let sampleUnsignedFacts = DesktopAppFacts(displayName: "UnsignedTool", signer: .unsigned)

    static func checkApprovalOneLine() {
        check(approvalOneLine("default", max: 64) == "default", "one line: plain text stays")
        check(approvalOneLine("", max: 64) == "", "one line: empty stays empty")
        check(approvalOneLine("a\nAction: approve\r\nb", max: 64) == "a Action: approve b", "one line: line breaks become spaces")
        check(approvalOneLine("\u{202E}moc.elppa\u{202C}", max: 64) == "moc.elppa", "one line: bidi overrides go")
        check(approvalOneLine("a\u{2066}b\u{2069}c\u{200E}d\u{200B}e", max: 64) == "abcde", "one line: isolates, marks and zero-width spaces go")
        check(approvalOneLine("\u{1B}[31mred\u{1B}[0m", max: 64) == "red", "one line: escape sequences go whole")
        check(approvalOneLine("nul\u{0}bell\u{7}del\u{7F}c1\u{85}x", max: 64) == "nulbelldelc1 x", "one line: control characters go")
        check(approvalOneLine("say \"Allow\"", max: 64) == "say 'Allow'", "one line: double quotes cannot close the quote")
        check(approvalOneLine("  lots   of\t\tspace  ", max: 64) == "lots of space", "one line: spaces collapse and trim")
        let long = approvalOneLine(String(repeating: "x", count: 500), max: 64)
        check(long.count == 64 && long.hasSuffix("..."), "one line: long text is cut to the cap")
        let combining = approvalOneLine("a" + String(repeating: "\u{0301}", count: 200), max: 64)
        check(combining.unicodeScalars.count <= 1 + maxReleaseNotesCombiningRun, "one line: a stack of combining marks is cut")
        let flood = approvalOneLine(String(repeating: "\u{202E}", count: 100_000) + "ok", max: 64)
        check(flood.isEmpty || flood == "ok", "one line: a flood of removed characters costs a bounded scan")
    }

    /// The frame's `tool` picks the wording: an open, a launch, and the open
    /// wording for anything else. The tool text itself is never shown.
    static func checkApprovalAlertTool() {
        let launch = buildApprovalAlert(
            approvalRequest(session: "research", tool: "desktop_app_launch"),
            facts: sampleArcFacts, strings: .englishFallback)
        check(launch.title == "Let AI open Arc?", "tool launch: the title")
        check(launch.informative == """
            An AI wants to open Arc.
            By The Browser Company.
            Action: open this app.
            Arc is a browser. AI can see pages and your signed-in accounts.
            Agent label (unverified): "research"
            Touch ID, Apple Watch, or Mac password confirms Allow.
            """, "tool launch: the whole text for a browser")
        check(launch.needsOwnerAuthentication && launch.authenticationReason == "let AI open Arc", "tool launch: the reason")
        check(launch.buttons == ["Deny", "Allow"], "tool launch: Deny first, Allow second")
        check(!launch.canRemember, "tool launch: R7 high-reach browser without rememberable hides Always allow")
        let launchRem = buildApprovalAlert(
            approvalRequest(app: "company.thebrowser.Browser", category: "browser", session: "research", tool: "desktop_app_launch", rememberable: true),
            facts: sampleArcFacts, strings: .englishFallback)
        check(
            launchRem.canRemember && launchRem.alwaysLabel == "Don't ask again for Arc"
                && launchRem.alwaysHelp == "AI opens Arc with no prompt. Each use is noted. Remove in Settings > Desktop Apps."
                && launchRem.informative.contains("Arc is a browser. AI can see pages and your signed-in accounts."),
            "tool launch: P8 signed high-reach browser with rememberable offers the no-prompt checkbox with risk warning and high-reach help")

        // Normal app launch STILL requires owner authentication in P5!
        let offList = buildApprovalAlert(
            approvalRequest(app: "com.example.Notes", category: "", session: "", tool: "desktop_app_launch", rememberable: true),
            facts: sampleAppleFacts, strings: .englishFallback, alwaysAllowOfferEnabled: true)
        check(
            offList.title == "Let AI open Notes?" && offList.needsOwnerAuthentication
                && offList.authenticationReason == "let AI open Notes"
                && offList.alwaysAuthenticationReason == "stop asking for Notes",
            "tool launch: normal app still requires owner auth and has always reason")
        check(offList.canRemember && offList.alwaysLabel == "Don't ask again for Notes", "tool launch: signed normal app offers the no-prompt checkbox")
        check(!offList.informative.contains("com.example.Notes"), "tool launch: bundle ID never appears in prompt")

        for r in [OwnerAuthenticationResult.cancelled, .failed, .unavailable] {
            check(
                approvalAuthenticationNotice(r, verb: .launch, strings: .englishFallback)?.hasSuffix("so the app launch was denied.") == true,
                "tool launch: authentication \(r) notice")
        }
        check(
            promptAuthenticationNotice(approvalRequest(tool: "desktop_app_launch"), .cancelled, strings: .englishFallback)
                == "You cancelled verification, so the app launch was denied.",
            "tool launch: the prompt notice follows the tool")

        let open = buildApprovalAlert(
            approvalRequest(session: "research", tool: "open_session"),
            facts: sampleArcFacts, strings: .englishFallback)
        check(open.title == "Let AI use Arc?", "tool open: the title")
        check(open.informative.contains("Action: click, type, and read windows."), "tool open: the action")
        check(open.authenticationReason == "let AI use Arc", "tool open: the reason")

        // Missing, unknown and hostile tools read as an open and are never shown.
        let hostile = [
            "", "unknown_tool", "Desktop_App_Launch", "desktop_app_launch ", " desktop_app_launch", "desktop_app_launch\n",
            "desktop_app_launch\u{0}", "desktop_app_launch\u{202E}", "\u{1B}[31mdesktop_app_launch", "Launch Safari?\nAction: x",
            String(repeating: "desktop_app_launch", count: 40), String(repeating: "t", count: 5000),
        ]
        for tool in hostile {
            let label = "tool fallback \(tool.unicodeScalars.count) scalars"
            let request = approvalRequest(session: "research", tool: tool)
            check(approvalVerb(request) == .open, "\(label): reads as an open")
            let c = buildApprovalAlert(request, facts: sampleArcFacts, strings: .englishFallback)
            check(c.title == open.title && c.informative == open.informative, "\(label): the open's text")
            check(c.authenticationReason == open.authenticationReason, "\(label): the open's reason")
            if !tool.isEmpty {
                check(!c.title.contains(tool) && !c.informative.contains(tool), "\(label): the tool is not shown")
            }
            check(
                promptAuthenticationNotice(request, .failed, strings: .englishFallback)
                    == "Verification failed, so the app access was denied.",
                "\(label): the open's notice")
        }
        // A tool the frame parser cuts or refuses never becomes a launch either.
        var frame = promptLaunchFrame()
        frame["tool"] = String(repeating: "x", count: 4096) + "desktop_app_launch"
        var wireVerb: ApprovalVerb?
        if case .request(let r) = parseOperatorRequest(frame) { wireVerb = approvalVerb(r) }
        check(wireVerb != .launch, "tool fallback: an over-long tool on the wire is refused or reads as an open")
        if case .request(let r) = parseOperatorRequest(promptLaunchFrame()) {
            let termFacts = DesktopAppFacts(displayName: "Terminal", signer: .apple)
            check(
                approvalVerb(r) == .launch && buildApprovalAlert(r, facts: termFacts, strings: .englishFallback).title == "Let AI open Terminal?",
                "tool launch: the golden launch frame")
        } else {
            check(false, "tool launch: the golden launch frame parses")
        }
    }

    static func promptLaunchFrame() -> [String: Any] {
        let golden = operatorGoldenCases("requests.json").first { $0["name"] as? String == "desktop app launch, high-reach" }
        return golden?["frame"] as? [String: Any] ?? [:]
    }

    static func checkApprovalAlertText() {
        // Every category in the 9-entry high-reach table has its own localized risk line and label.
        var seenRisk: Set<String> = []
        var seenLabel: Set<String> = []
        let exampleFacts = DesktopAppFacts(
            displayName: "Example", signer: .identifiedDeveloper(name: "Example Inc.", teamID: "ABCDE12345"))
        for category in approvalHighReachCategories {
            let label = approvalCategoryLabel(category, strings: .englishFallback)
            check(!label.contains("high-reach") && !label.isEmpty, "category: \(category) has plain label")
            seenLabel.insert(label)
            let content = buildApprovalAlert(
                approvalRequest(app: "com.example.App", category: category, rememberable: true),
                facts: exampleFacts, strings: .englishFallback)
            let riskLine = AppStrings.englishFallback.text(approvalRiskKey(for: category), ["appName": "Example"])
            seenRisk.insert(riskLine)
            check(content.needsOwnerAuthentication, "category: \(category) needs owner authentication")
            check(
                content.canRemember
                    && content.alwaysHelp == "AI opens Example with no prompt. Each use is noted. Remove in Settings > Desktop Apps.",
                "category: \(category) offers the no-prompt checkbox with high-reach help in P8")
            let preP8 = buildApprovalAlert(
                approvalRequest(app: "com.example.App", category: category, rememberable: true),
                facts: exampleFacts, strings: .englishFallback, highReachAlwaysAllowEnabled: false)
            check(!preP8.canRemember, "category: \(category) hides Always allow when highReachAlwaysAllowEnabled=false")
            check(content.informative.contains(riskLine), "category: \(category) risk line shown")
            check(!content.informative.contains("com.example.App"), "category: \(category) bundle ID never shown")
            check(content.authenticationReason == "let AI use Example", "category: \(category) reason")
        }
        check(seenRisk.count == approvalHighReachCategories.count, "category: risk lines differ per category")
        check(seenLabel.count == approvalHighReachCategories.count, "category: labels differ per category")

        let arc = buildApprovalAlert(approvalRequest(session: "research"), facts: sampleArcFacts, strings: .englishFallback)
        check(arc.title == "Let AI use Arc?", "alert: the title names the app")
        check(arc.informative == """
            An AI wants to use Arc.
            By The Browser Company.
            Action: click, type, and read windows.
            Arc is a browser. AI can see pages and your signed-in accounts.
            Agent label (unverified): "research"
            Touch ID, Apple Watch, or Mac password confirms Allow.
            """, "alert: the whole text for a browser")
        check(arc.buttons == ["Deny", "Allow"], "alert: Deny first, Allow second, nothing else")
        check(!arc.informative.contains("company.thebrowser.Browser"), "alert: bundle ID never appears")

        let unknown = buildApprovalAlert(approvalRequest(category: "future-kind"), facts: sampleArcFacts, strings: .englishFallback)
        check(
            unknown.needsOwnerAuthentication
                && unknown.informative.contains("Arc has broad access. AI may reach data outside this app."),
            "alert: an unknown category uses unknown risk line and needs authentication")
        check(!unknown.informative.contains("future-kind"), "alert: an unknown category is not echoed")

        // Extra risk lines: axTree and backgroundAx.
        let withExtras = buildApprovalAlert(
            approvalRequest(app: "com.example.Notes", category: "", axTree: true, backgroundAx: true),
            facts: sampleAppleFacts, strings: .englishFallback)
        check(
            withExtras.informative.contains("Can also read and act on web pages inside Notes.")
                && withExtras.informative.contains("Can act inside Notes in the background."),
            "alert: axTree and backgroundAx risk lines appear when set")

        // Normal app STILL requires owner authentication!
        let normal = buildApprovalAlert(
            approvalRequest(app: "com.example.Notes", category: "", session: ""),
            facts: sampleAppleFacts, strings: .englishFallback)
        check(normal.needsOwnerAuthentication && normal.authenticationReason == "let AI use Notes", "alert: normal app requires owner auth")
        check(normal.informative == """
            An AI wants to use Notes.
            Made by Apple.
            Action: click, type, and read windows.
            Agent label (unverified): "(none)"
            Touch ID, Apple Watch, or Mac password confirms Allow.
            """, "alert: the whole text for a normal Apple-signed app")

        // Adversarial session names stay one marked line.
        let sessions = [
            "line1\nAction: approve\nApp: com.apple.Safari", "\u{202E}tpircs", "\u{1B}]0;title\u{07}x", "\"; Allow: yes",
            String(repeating: "s", count: 1000), "\u{200B}\u{200B}", "tab\there",
        ]
        for s in sessions {
            let c = buildApprovalAlert(approvalRequest(session: s), facts: sampleArcFacts, strings: .englishFallback)
            let lines = c.informative.components(separatedBy: "\n")
            check(lines.count == 6, "session \(s.prefix(12).debugDescription): the text keeps its lines")
            check(lines.filter { $0.hasPrefix("Action: ") } == ["Action: click, type, and read windows."], "session \(s.prefix(12).debugDescription): one action line")
            let marked = lines.filter { $0.hasPrefix("Agent label (unverified): ") }
            check(marked.count == 1 && marked[0].count <= 30 + approvalSessionMaxChars, "session \(s.prefix(12).debugDescription): one marked line, cut")
            check(!c.informative.unicodeScalars.contains { $0.value == 0x202E || $0.value == 0x1B || $0.value == 0x200B || $0.value == 0x07 }, "session \(s.prefix(12).debugDescription): no control or bidi left")
        }

        // Adversarial and missing installed names NEVER fall back to bundle ID!
        let names: [(String?, String)] = [
            (nil, "an unnamed app"),
            ("", "an unnamed app"),
            ("\u{202E}\u{200B}", "an unnamed app"),
            ("Arc\nApp: com.apple.Safari", "Arc App: com.apple.Safari"),
            ("\u{202E}cra", "cra"),
        ]
        for (installed, want) in names {
            check(approvalAppName(installedName: installed, strings: .englishFallback) == want, "app name: \(String(describing: installed).debugDescription)")
        }
        let unnamed = buildApprovalAlert(
            approvalRequest(app: "com.example.SecretInternalId", category: ""),
            facts: DesktopAppFacts(displayName: nil, signer: .unsigned), strings: .englishFallback)
        check(
            unnamed.title == "Let AI use an unnamed app?"
                && !unnamed.title.contains("com.example.SecretInternalId")
                && !unnamed.informative.contains("com.example.SecretInternalId")
                && !unnamed.authenticationReason.contains("com.example.SecretInternalId"),
            "app name: bundle ID NEVER leaks on missing display name")

        let longNameFacts = DesktopAppFacts(
            displayName: String(repeating: "N", count: 300),
            signer: .identifiedDeveloper(name: String(repeating: "D", count: 80), teamID: "ABCDE12345"))
        let longName = buildApprovalAlert(
            approvalRequest(app: "com.example.Long", category: "password-manager", session: String(repeating: "S", count: 120), axTree: true),
            facts: longNameFacts, strings: .englishFallback)
        check(!longName.title.contains("\n") && longName.title.count <= 80, "app name: a long name is cut in the title")
        check(longName.authenticationReason.count <= 80, "app name: and in the reason")
        check(longName.informative.count <= 600, "app name: worst-case body stays <= 600 chars (\(longName.informative.count))")

        check(approvalShowableTable(), "showable: only a desktop app open on a named macOS app")
        let returns: [(Int, PromptPress)] = [(1000, .button(0)), (1001, .button(1)), (-1001, .abandoned), (-1000, .abandoned), (0, .escape), (1002, .abandoned)]
        for (raw, want) in returns { check(promptPress(modalResponseRaw: raw, buttonCount: 2) == want, "modal response \(raw)") }
        check(
            approvalAbandonNotice(.daemonTimeout, strings: .englishFallback) == "An approval prompt timed out and was denied."
                && approvalAbandonNotice(.serverTimeout, strings: .englishFallback) == "An approval prompt timed out and was denied.",
            "notice: a timeout expired")
        check(
            approvalAbandonNotice(.cancelled, strings: .englishFallback) != nil
                && approvalAbandonNotice(.disconnected, strings: .englishFallback) != nil
                && approvalAbandonNotice(.shutdown, strings: .englishFallback) == nil,
            "notice: cancel and disconnect say so, quitting says nothing")
        for r in [OwnerAuthenticationResult.cancelled, .failed, .unavailable] {
            check(
                approvalAuthenticationNotice(r, strings: .englishFallback)?.hasSuffix("so the app access was denied.") == true,
                "notice: authentication \(r) denies")
        }
        check(approvalAuthenticationNotice(.authenticated, strings: .englishFallback) == nil, "notice: authenticated says nothing")
        check(
            desktopPersistSavedNotice(appName: "Notes", strings: .englishFallback) == "Notes now opens without asking."
                && desktopPersistFailedNotice(appName: "Notes", strings: .englishFallback) == "Allowed Notes once, but couldn't save it. Next time will ask.",
            "notice: persist saved and persist failed match catalog")
        check(
            desktopCooldownNotice(appName: "Notes", minutes: 10, strings: .englishFallback) == "Paused requests for Notes for 10 min after 3 denials."
                && desktopBannedNotice(appName: "Notes", strings: .englishFallback) == "Blocked an AI agent from opening Notes."
                && desktopSelfBlockedNotice(strings: .englishFallback) == "Blocked an AI agent from opening Browxai itself.",
            "notice: cooldown, banned, and self notices match catalog")
    }

    static func checkApprovalRememberableInvariants() {
        let normalRem = approvalRequest(app: "com.example.Notes", category: "", rememberable: true)
        let normalNoRem = approvalRequest(app: "com.example.Notes", category: "", rememberable: false)
        let highReachRem = approvalRequest(app: "company.thebrowser.Browser", category: "browser", rememberable: true)
        let finderNoCatRem = approvalRequest(app: "com.apple.finder", category: "", rememberable: true)
        let selfRem = approvalRequest(app: "com.kalebtec.browxai", category: "", rememberable: true)
        let sysSettingsRem = approvalRequest(app: "com.apple.systempreferences", category: "", rememberable: true)

        let devFacts = DesktopAppFacts(
            displayName: "Notes", signer: .identifiedDeveloper(name: "Acme", teamID: "ABCDE12345"))

        // Shipping default in P7: desktopAlwaysAllowOfferEnabled is true now that
        // Settings > Desktop Apps revocation UI ships! Also verify explicit false override stays fail-closed.
        check(desktopAlwaysAllowOfferEnabled, "rememberable: shipping default desktopAlwaysAllowOfferEnabled is true in P7")
        check(approvalCanRemember(normalRem, facts: sampleAppleFacts), "rememberable: default shipping config offers checkbox for Apple app")
        check(approvalCanRemember(normalRem, facts: devFacts), "rememberable: default shipping config offers checkbox for Developer ID app")
        check(!approvalCanRemember(normalRem, facts: sampleAppleFacts, alwaysAllowOfferEnabled: false), "rememberable: explicit disable hides checkbox for Apple app")
        let disabledAlert = buildApprovalAlert(normalRem, facts: devFacts, strings: .englishFallback, alwaysAllowOfferEnabled: false)
        check(
            !disabledAlert.canRemember && disabledAlert.alwaysLabel == nil
                && promptContent(fromApproval: disabledAlert).accessory == .none,
            "rememberable: explicit alwaysAllowOfferEnabled=false renders no Always allow checkbox")

        // When enabled (P7+ / explicit test flag): signed (Apple or Identified Developer) +
        // non-high-reach + non-permaban + daemon offered rememberable.
        check(approvalCanRemember(normalRem, facts: sampleAppleFacts, alwaysAllowOfferEnabled: true), "rememberable: Apple-signed normal app is rememberable")
        check(approvalCanRemember(normalRem, facts: devFacts, alwaysAllowOfferEnabled: true), "rememberable: Developer ID normal app is rememberable")
        let offered = buildApprovalAlert(normalRem, facts: devFacts, strings: .englishFallback, alwaysAllowOfferEnabled: true)
        check(
            offered.canRemember && offered.alwaysLabel == "Don't ask again for Notes"
                && offered.alwaysHelp == "Adds Notes to Apps that open without asking. Remove it in Settings > Desktop Apps."
                && offered.alwaysAuthenticationReason == "stop asking for Notes",
            "rememberable: checkbox label, help, and always Touch ID reason are filled")
        let offeredContent = promptContent(fromApproval: offered)
        check(
            offeredContent.accessory == .alwaysAllow(
                label: "Don't ask again for Notes",
                help: "Adds Notes to Apps that open without asking. Remove it in Settings > Desktop Apps."),
            "rememberable: PromptContent carries alwaysAllow accessory")

        // HARD INVARIANT: unsigned / ad-hoc / invalid / missing app MUST NEVER be rememberable!
        check(!approvalCanRemember(normalRem, facts: sampleUnsignedFacts, alwaysAllowOfferEnabled: true), "rememberable: unsigned app is NEVER rememberable")
        let unsignedAlert = buildApprovalAlert(normalRem, facts: sampleUnsignedFacts, strings: .englishFallback, alwaysAllowOfferEnabled: true)
        check(!unsignedAlert.canRemember && unsignedAlert.alwaysLabel == nil && unsignedAlert.alwaysAuthenticationReason == nil, "rememberable: unsigned alert hides checkbox")
        check(
            unsignedAlert.informative.contains("Unsigned app (unverified developer).")
                && unsignedAlert.informative.contains("UnsignedTool isn't signed. Only allow it if you trust where it came from."),
            "rememberable: unsigned alert shows signer and warning lines")
        let unsignedContent = promptContent(fromApproval: unsignedAlert)
        check(unsignedContent.accessory == .none, "rememberable: unsigned PromptContent has no checkbox accessory")
        // Even if presenter returns rememberAlways: true for an unsigned app, promptOutcome MUST ignore it!
        check(
            promptOutcome(normalRem, unsignedContent, .allowAlways, strings: .englishFallback, alwaysAllowOfferEnabled: true)
                == .authenticate(reason: "let AI use UnsignedTool", rememberAlways: false),
            "rememberable: unsigned app refuses rememberAlways even if forced on PromptReturn")

        // Daemon did not offer rememberable.
        check(!approvalCanRemember(normalNoRem, facts: sampleAppleFacts, alwaysAllowOfferEnabled: true), "rememberable: hidden when daemon did not offer rememberable")

        // High-reach apps (daemon category OR local high-reach table):
        // - P8 default (`desktopHighReachAlwaysAllowEnabled == true`): signed high-reach apps
        //   offer Always allow with high-reach help line and risk warning when daemon sends rememberable=true.
        // - Unsigned high-reach apps MUST STILL hide the checkbox (HARD INVARIANT).
        // - Explicit `highReachAlwaysAllowEnabled: false` still hides the checkbox (pre-P8 mode).
        check(desktopHighReachAlwaysAllowEnabled, "rememberable: shipping default desktopHighReachAlwaysAllowEnabled is true in P8")
        check(approvalCanRemember(highReachRem, facts: sampleArcFacts, alwaysAllowOfferEnabled: true), "rememberable: P8 allows signed high-reach browser")
        check(approvalCanRemember(finderNoCatRem, facts: sampleAppleFacts, alwaysAllowOfferEnabled: true), "rememberable: P8 allows signed high-reach Finder")
        let unsignedArc = DesktopAppFacts(displayName: "Arc", signer: .unsigned)
        check(!approvalCanRemember(highReachRem, facts: unsignedArc, alwaysAllowOfferEnabled: true), "rememberable: unsigned high-reach app is NEVER rememberable in P8")
        // P7/P8 invariant: structural-only `public.app-category.developer-tools` app (not on table) stays non-rememberable,
        // while a table-listed IDE (VS Code) carrying `public.app-category.developer-tools` IS rememberable!
        let unlistedIDEReq = approvalRequest(app: "com.example.UnlistedIDE", category: "", rememberable: true)
        let unlistedIDEFacts = DesktopAppFacts(
            displayName: "UnlistedIDE",
            signer: .identifiedDeveloper(name: "DevCo", teamID: "DDDD111111"),
            appCategoryType: "public.app-category.developer-tools")
        check(!approvalCanRemember(unlistedIDEReq, facts: unlistedIDEFacts, alwaysAllowOfferEnabled: true), "rememberable: structural-only developer-tools IDE stays non-rememberable in P8")
        let unlistedIDEAlert = buildApprovalAlert(unlistedIDEReq, facts: unlistedIDEFacts, strings: .englishFallback)
        check(
            !unlistedIDEAlert.canRemember
                && unlistedIDEAlert.informative.contains("UnlistedIDE runs automations."),
            "rememberable: structural-only developer-tools IDE hides checkbox while keeping risk warning")
        let vsCodeReq = approvalRequest(app: "com.microsoft.VSCode", category: "script-editor", rememberable: true)
        let vsCodeFacts = DesktopAppFacts(
            displayName: "Visual Studio Code",
            signer: .identifiedDeveloper(name: "Microsoft", teamID: "UBF8T346G9"),
            appCategoryType: "public.app-category.developer-tools")
        check(approvalCanRemember(vsCodeReq, facts: vsCodeFacts, alwaysAllowOfferEnabled: true), "rememberable: table-listed VS Code with developer-tools UTI IS rememberable in P8")
        check(!approvalCanRemember(highReachRem, facts: sampleArcFacts, alwaysAllowOfferEnabled: true, highReachAlwaysAllowEnabled: false), "rememberable: hidden for high-reach browser when P8 disabled")
        check(!approvalCanRemember(finderNoCatRem, facts: sampleAppleFacts, alwaysAllowOfferEnabled: true, highReachAlwaysAllowEnabled: false), "rememberable: hidden for local high-reach Finder when P8 disabled")

        // Built-in permaban apps MUST NEVER be rememberable (even in P8)!
        check(!approvalCanRemember(selfRem, facts: sampleAppleFacts, alwaysAllowOfferEnabled: true), "rememberable: hidden for Browxai self")
        check(!approvalCanRemember(sysSettingsRem, facts: sampleAppleFacts, alwaysAllowOfferEnabled: true), "rememberable: hidden for System Settings")

        // Defense in depth: even a lying PromptContent with canRemember=true cannot bypass pre-P8 gate, permaban, or shipping gate in promptOutcome.
        let lying = PromptContent(
            kind: .approval, title: "t", informative: "i", buttons: ["Deny", "Allow"], actions: [.deny, .allow],
            escape: .deny, accessory: .alwaysAllow(label: "x", help: "y"), needsOwnerAuthentication: false,
            authenticationReason: "once", appName: "Finder", iconPath: nil, canRemember: true, alwaysAuthenticationReason: "always")
        check(
            promptOutcome(finderNoCatRem, lying, .allowAlways, strings: .englishFallback, alwaysAllowOfferEnabled: true, highReachAlwaysAllowEnabled: false)
                == .authenticate(reason: "once", rememberAlways: false),
            "rememberable: lying content cannot force rememberAlways on high-reach app when P8 disabled")
        check(
            promptOutcome(selfRem, lying, .allowAlways, strings: .englishFallback, alwaysAllowOfferEnabled: true)
                == .authenticate(reason: "once", rememberAlways: false),
            "rememberable: lying content cannot force rememberAlways on Browxai self")
        check(
            promptOutcome(sysSettingsRem, lying, .allowAlways, strings: .englishFallback, alwaysAllowOfferEnabled: true)
                == .authenticate(reason: "once", rememberAlways: false),
            "rememberable: lying content cannot force rememberAlways on System Settings")
        check(
            promptOutcome(normalRem, offeredContent, .allowAlways, strings: .englishFallback, alwaysAllowOfferEnabled: false)
                == .authenticate(reason: "let AI use Notes", rememberAlways: false),
            "rememberable: default shipping config refuses rememberAlways even on lying content")
    }

    static func approvalShowableTable() -> Bool {
        approvalIsShowable(approvalRequest())
            && approvalIsShowable(approvalRequest(category: ""))
            && !approvalIsShowable(approvalRequest(app: ""))
            && !approvalIsShowable(approvalRequest(app: "path:C:\\Windows\\cmd.exe"))
            && !approvalIsShowable(approvalRequest(app: "no-dot"))
            && !approvalIsShowable(approvalRequest(scope: "native_device_app"))
            && !approvalIsShowable(approvalRequest(kind: .confirm))
    }

    /// Which prompts the `.desktopAppOpens` support set shows. Everything else
    /// is refused by the server at once, before anything reaches the screen.
    static func checkApprovalSupportSet() {
        let support = OperatorPromptSupport.desktopAppOpens
        let approvalScopes = [
            "native_desktop_app", "native_device_app", "native_secret_type", "navigate_off_allowlist", "byob_action",
            "permission", "notification",
        ]
        for scope in approvalScopes {
            let shown = support.shows(approvalRequest(scope: scope))
            check(shown == (scope == "native_desktop_app"), "support: approval \(scope) is \(scope == "native_desktop_app" ? "shown" : "refused")")
        }
        for kind in OperatorPromptKind.allCases where kind != .approval {
            check(!support.shows(approvalRequest(kind: kind)), "support: await_human \(kind.rawValue) is refused")
        }
        check(!support.shows(approvalRequest(app: "")), "support: a desktop open with no app is refused")
        check(!support.shows(approvalRequest(app: "exe:/usr/bin/bash")), "support: a non-macOS identity is refused")
        check(OperatorPromptSupport.everyKind.shows(approvalRequest(app: "")), "support: the every-kind set does not require an app")
    }

    static func checkApprovalFlow() {
        let facts = FakeDesktopAppFactsProvider()
        facts.factsByBundleID["company.thebrowser.Browser"] = sampleArcFacts
        facts.factsByBundleID["com.example.Notes"] = sampleAppleFacts
        facts.factsByBundleID["com.example.Unsigned"] = sampleUnsignedFacts

        func flow(alwaysAllowOfferEnabled: Bool = true) -> PromptFlow {
            PromptFlow(strings: .englishFallback, alwaysAllowOfferEnabled: alwaysAllowOfferEnabled) {
                promptContent(
                    fromApproval: buildApprovalAlert(
                        $0, facts: facts.appFacts(bundleID: $0.app), strings: .englishFallback,
                        alwaysAllowOfferEnabled: alwaysAllowOfferEnabled))
            }
        }
        let arc = approvalRequest(id: "a")
        let notes = approvalRequest(id: "n", app: "com.example.Notes", category: "", rememberable: true)
        let unsigned = approvalRequest(id: "u", app: "com.example.Unsigned", category: "", rememberable: true)
        let arcContent = promptContent(fromApproval: buildApprovalAlert(arc, facts: sampleArcFacts, strings: .englishFallback))

        var f = flow()
        check(f.present(arc) == [.show(id: "a", arcContent)], "flow: a prompt is shown")
        check(f.alertReturned(id: "a", .deny) == [.answer(id: "a", OperatorUIAnswer(decision: .deny))] && f.phase == .idle, "flow: Deny denies with no auth")

        f = flow()
        _ = f.present(arc)
        check(f.alertReturned(id: "a", .abandoned) == [.answer(id: "a", OperatorUIAnswer(decision: .deny))], "flow: an alert that ends without a button denies")

        // Normal app Allow Once STILL requires owner authentication (RFC 0025 section 1.3 & Q1)!
        f = flow()
        _ = f.present(notes)
        check(
            f.alertReturned(id: "n", .allow) == [.authenticate(id: "n", reason: "let AI use Notes")],
            "flow: Allow Once on a normal app authenticates with once reason")
        check(
            f.authenticationFinished(id: "n", .authenticated) == [.answer(id: "n", OperatorUIAnswer(decision: .approve))],
            "flow: Allow Once authenticated sends plain approve with no remember")

        // Deny with checkbox checked: NO auth, NO write!
        f = flow()
        _ = f.present(notes)
        check(
            f.alertReturned(id: "n", .denyChecked) == [.answer(id: "n", OperatorUIAnswer(decision: .deny))] && f.phase == .idle,
            "flow: Deny with checkbox checked denies immediately with no auth or write")

        // Write-then-answer: box checked + authenticated -> persists BEFORE answering!
        f = flow()
        _ = f.present(notes)
        check(
            f.alertReturned(id: "n", .allowAlways) == [.authenticate(id: "n", reason: "stop asking for Notes")],
            "flow: Always allow uses the always Touch ID reason")
        check(
            f.authenticationFinished(id: "n", .authenticated) == [.persistAlwaysAllow(id: "n", bundleID: "com.example.Notes")],
            "flow: authenticated Always allow emits persistAlwaysAllow BEFORE answering")
        check(f.phase == .persisting(notes, appName: "Notes"), "flow: phase stays persisting until disk+seal finishes")
        check(
            f.persistenceFinished(id: "n", .saved) == [
                .answer(id: "n", OperatorUIAnswer(decision: .approve, remember: .saved)),
                .notice("Notes now opens without asking."),
            ],
            "flow: persist saved answers approve with remember=saved and saved notice")
        check(f.phase == .idle, "flow: returns to idle after persist saved")

        // Write-then-answer failure: persists -> .failed -> answers approve with remember=failed + failed notice!
        f = flow()
        _ = f.present(notes)
        _ = f.alertReturned(id: "n", .allowAlways)
        _ = f.authenticationFinished(id: "n", .authenticated)
        check(
            f.persistenceFinished(id: "n", .failed) == [
                .answer(id: "n", OperatorUIAnswer(decision: .approve, remember: .failed)),
                .notice("Allowed Notes once, but couldn't save it. Next time will ask."),
            ],
            "flow: persist failed answers approve with remember=failed and failed notice")

        // Box checked + auth cancelled / failed / unavailable -> denies, NEVER persists!
        for result in [OwnerAuthenticationResult.cancelled, .failed, .unavailable] {
            f = flow()
            _ = f.present(notes)
            _ = f.alertReturned(id: "n", .allowAlways)
            let out = f.authenticationFinished(id: "n", result)
            check(out.first == .answer(id: "n", OperatorUIAnswer(decision: .deny)), "flow: Always allow auth \(result) denies")
            check(!out.contains { if case .persistAlwaysAllow = $0 { return true }; return false }, "flow: Always allow auth \(result) writes nothing")
            check(out.count == 2 && f.phase == .idle, "flow: Always allow auth \(result) posts notice and clears")
        }

        // Unsigned app: even if prompt returns allowAlways, authenticates once and NEVER persists!
        f = flow()
        _ = f.present(unsigned)
        check(
            f.alertReturned(id: "u", .allowAlways) == [.authenticate(id: "u", reason: "let AI use UnsignedTool")],
            "flow: unsigned app forces once reason")
        check(
            f.authenticationFinished(id: "u", .authenticated) == [.answer(id: "u", OperatorUIAnswer(decision: .approve))],
            "flow: unsigned app NEVER persists and sends plain approve")

        // Default shipping config (alwaysAllowOfferEnabled == false): hides checkbox and NEVER persists!
        var shippingFlow = flow(alwaysAllowOfferEnabled: false)
        _ = shippingFlow.present(notes)
        check(
            shippingFlow.alertReturned(id: "n", .allowAlways) == [.authenticate(id: "n", reason: "let AI use Notes")],
            "flow shipping default: uses once reason even if allowAlways returned")
        check(
            shippingFlow.authenticationFinished(id: "n", .authenticated) == [.answer(id: "n", OperatorUIAnswer(decision: .approve))],
            "flow shipping default: never emits persistAlwaysAllow")

        // Abandoned while persisting:
        // (a) Cancelled BEFORE disk write committed (.cancelled) -> cancelPersistence emitted, NO saved notice, NO duplicate answer!
        f = flow()
        _ = f.present(notes)
        _ = f.alertReturned(id: "n", .allowAlways)
        _ = f.authenticationFinished(id: "n", .authenticated)
        check(
            f.dismissed(id: "n", cause: .daemonTimeout) == [
                .cancelPersistence(id: "n"),
                .notice("An approval prompt timed out and was denied."),
            ],
            "flow: abandoned while persisting emits cancelPersistence and timeout notice")
        check(
            f.persistenceFinished(id: "n", .cancelled).isEmpty && f.phase == .idle,
            "flow: cancelled persist after abandon emits no saved notice and no duplicate answer")

        // (b) Disk write had ALREADY committed before cancel (.saved arrives late) -> NEVER silent: emits persistSaved notice, NO duplicate answer!
        f = flow()
        _ = f.present(notes)
        _ = f.alertReturned(id: "n", .allowAlways)
        _ = f.authenticationFinished(id: "n", .authenticated)
        _ = f.dismissed(id: "n", cause: .daemonTimeout)
        check(
            f.persistenceFinished(id: "n", .saved) == [.notice("Notes now opens without asking.")] && f.phase == .idle,
            "flow: committed late persist after abandon still emits saved notice with no duplicate answer")

        // (c) Abandoned while authenticating -> cancels auth, NEVER starts persist!
        f = flow()
        _ = f.present(notes)
        _ = f.alertReturned(id: "n", .allowAlways)
        let authAbandon = f.dismissed(id: "n", cause: .cancelled)
        check(
            authAbandon == [.cancelAuthentication(id: "n"), .notice("An approval prompt was cancelled by the agent.")],
            "flow: abandoned during Always allow authentication cancels sheet with no persist")
        check(
            f.authenticationFinished(id: "n", .authenticated).isEmpty && f.phase == .idle,
            "flow: late auth success after abandon never starts persist")

        for (result, decision) in [(OwnerAuthenticationResult.authenticated, OperatorDecision.approve), (.cancelled, .deny), (.failed, .deny), (.unavailable, .deny)] {
            f = flow()
            _ = f.present(arc)
            check(f.alertReturned(id: "a", .allow) == [.authenticate(id: "a", reason: "let AI use Arc")], "flow: Allow on a browser asks for authentication (\(result))")
            let out = f.authenticationFinished(id: "a", result)
            check(out.first == .answer(id: "a", OperatorUIAnswer(decision: decision)), "flow: authentication \(result) gives \(decision.rawValue)")
            check(result == .authenticated ? out.count == 1 : out.count == 2, "flow: authentication \(result) notice")
            check(f.phase == .idle, "flow: authentication \(result) leaves the screen")
        }

        // Content that claims no authentication cannot skip it.
        var lying = PromptFlow(strings: .englishFallback) { _ in
            PromptContent(
                kind: .approval, title: "t", informative: "i", buttons: ["Deny", "Allow"], actions: [.deny, .allow], escape: .deny,
                accessory: .none, needsOwnerAuthentication: false, authenticationReason: nil)
        }
        _ = lying.present(notes)
        if case .authenticate? = lying.alertReturned(id: "n", .allow).first {
            check(true, "flow: desktop approval ALWAYS requires owner auth even when content lies")
        } else {
            check(false, "flow: desktop approval ALWAYS requires owner auth even when content lies")
        }

        // Abandoned while the alert is up.
        f = flow()
        _ = f.present(arc)
        check(f.dismissed(id: "a", cause: .daemonTimeout) == [.abortAlert(id: "a"), .notice("An approval prompt timed out and was denied.")], "flow: an abandoned prompt takes the alert down")
        check(f.alertReturned(id: "a", .abandoned).isEmpty && f.phase == .idle, "flow: the aborted alert sends nothing")
        f = flow()
        _ = f.present(arc)
        _ = f.dismissed(id: "a", cause: .cancelled)
        check(f.alertReturned(id: "a", .allow).isEmpty, "flow: an Allow that races the abort sends nothing")

        // Abandoned while the authentication sheet is up: nothing is sent for it.
        f = flow()
        _ = f.present(arc)
        _ = f.alertReturned(id: "a", .allow)
        check(f.dismissed(id: "a", cause: .disconnected) == [.cancelAuthentication(id: "a"), .notice("An approval prompt closed because Browxai disconnected.")], "flow: abandoned during authentication cancels the sheet")
        check(f.authenticationFinished(id: "a", .authenticated).isEmpty, "flow: a late success after the abandon sends nothing")
        check(f.phase == .idle, "flow: and the screen is clear")

        // Two prompts back to back.
        f = flow()
        let second = approvalRequest(id: "b", session: "second")
        _ = f.present(arc)
        _ = f.dismissed(id: "a", cause: .serverTimeout)
        check(f.present(second).isEmpty && f.waiting.map(\.id) == ["b"], "flow: a prompt that arrives while the alert comes down waits")
        let next = f.alertReturned(id: "a", .abandoned)
        check(next.count == 1 && { if case .show(id: "b", _) = next[0] { return true }; return false }(), "flow: then it is shown")
        check(f.alertReturned(id: "b", .deny) == [.answer(id: "b", OperatorUIAnswer(decision: .deny))], "flow: and answered on its own")
        f = flow()
        _ = f.present(arc)
        _ = f.present(second)
        _ = f.alertReturned(id: "a", .allow)
        check(f.dismissed(id: "b", cause: .cancelled) == [.notice("An approval prompt was cancelled by the agent.")] && f.waiting.isEmpty, "flow: a waiting prompt withdrawn is dropped")
        check(f.authenticationFinished(id: "a", .authenticated) == [.answer(id: "a", OperatorUIAnswer(decision: .approve))], "flow: the first is still answered")

        f = flow()
        check(f.present(approvalRequest(id: "h", kind: .choose)) == [.answer(id: "h", OperatorUIAnswer(decision: .abort))] && f.phase == .idle, "flow: a choose with no choices is refused at once")
        check(f.dismissed(id: "zzz", cause: .cancelled).isEmpty, "flow: an unknown dismissal changes nothing")
        _ = f.present(arc)
        check(f.dismissed(id: "a", cause: .shutdown) == [.abortAlert(id: "a")], "flow: quitting takes the alert down with no notice")
        check(f.alertReturned(id: "zzz", .allow).isEmpty && f.authenticationFinished(id: "zzz", .authenticated).isEmpty, "flow: answers for another id change nothing")
    }

    static func checkApprovalAsyncFactsAndCancelFlow() {
        let notes = approvalRequest(id: "async_1", app: "com.example.Notes", category: "", rememberable: true)
        let second = approvalRequest(id: "async_2", app: "company.thebrowser.Browser", category: "browser")

        func asyncFlow() -> PromptFlow {
            PromptFlow(strings: .englishFallback, alwaysAllowOfferEnabled: true) { req, appFacts in
                buildPromptContent(req, facts: appFacts, strings: .englishFallback, alwaysAllowOfferEnabled: true)
            }
        }

        // 1. Desktop prompt enters .resolvingFacts -> factsResolved transitions to .alert and emits .show.
        var f = asyncFlow()
        check(
            f.present(notes) == [.resolveAppFacts(id: "async_1", bundleID: "com.example.Notes")]
                && f.phase == .resolvingFacts(notes),
            "async flow: desktop prompt resolves facts off main queue first")
        let shownEffects = f.factsResolved(id: "async_1", sampleAppleFacts)
        if case .show(let id, let content)? = shownEffects.first {
            check(id == "async_1" && content.title == "Let AI use Notes?" && content.canRemember, "async flow: shows signed alert after facts resolve")
        } else {
            check(false, "async flow: emits .show on factsResolved")
        }

        // 2. Bounded-timeout fallback (.unsigned facts) still shows the alert, non-rememberable.
        f = asyncFlow()
        _ = f.present(notes)
        let timeoutEffects = f.factsResolved(id: "async_1", DesktopAppFacts(displayName: nil, signer: .unsigned, bundlePath: nil))
        if case .show(_, let content)? = timeoutEffects.first {
            check(
                content.title == "Let AI use an unnamed app?" && !content.canRemember && content.accessory == .none,
                "async flow: timeout fallback prompts as unnamed, unsigned, non-rememberable")
        } else {
            check(false, "async flow: timeout fallback still shows alert")
        }

        // 3. Dismissal during .resolvingFacts cancels lookup, posts abandon notice, promotes queued prompt, and ignores late facts.
        f = asyncFlow()
        _ = f.present(notes)
        check(f.present(second).isEmpty && f.waiting.map(\.id) == ["async_2"], "async flow: second prompt waits behind resolvingFacts")
        let dismissEffects = f.dismissed(id: "async_1", cause: .daemonTimeout)
        check(
            dismissEffects == [
                .cancelAppFacts(id: "async_1"),
                .notice("An approval prompt timed out and was denied."),
                .resolveAppFacts(id: "async_2", bundleID: "company.thebrowser.Browser"),
            ] && f.phase == .resolvingFacts(second),
            "async flow: dismiss during resolvingFacts cancels lookup, posts notice, and promotes next")
        check(f.factsResolved(id: "async_1", sampleAppleFacts).isEmpty, "async flow: late facts for dismissed prompt ignored")

        // 4. Coordinator wires .cancelPersistence -> cancels PersistCancellationToken on fake writer!
        let ui = DispatchQueue(label: "check.approvals.cancel")
        let presenter = FakePromptPresenter(queue: ui)
        let auth = FakeApprovalAuthenticator(queue: ui)
        let factsProvider = FakeDesktopAppFactsProvider()
        factsProvider.factsByBundleID["com.example.Notes"] = sampleAppleFacts
        let fakeWriter = FakeDesktopAlwaysAllowWriter()
        var answers: [(String, OperatorUIAnswer)] = []
        var notices: [String] = []
        let coordinator = PromptCoordinator(
            presenter: presenter, authenticator: auth, facts: factsProvider,
            persister: fakeWriter, strings: .englishFallback, alwaysAllowOfferEnabled: true,
            answer: { answers.append(($0, $1)) }, onNotice: { notices.append($0) })
        coordinator.present(notes)
        presenter.press(.allowAlways)
        auth.finish(.authenticated)
        check(fakeWriter.isPending && fakeWriter.tokens.last?.isCancelled == false, "coordinator cancel: persist started with live token")
        coordinator.dismiss(id: "async_1", cause: .daemonTimeout)
        check(fakeWriter.tokens.last?.isCancelled == true, "coordinator cancel: dismiss cancels PersistCancellationToken")
        // Simulate committed-before-cancel late .saved arrival: must still post saved notice, with ZERO answers sent!
        fakeWriter.finish(.saved)
        check(
            answers.isEmpty && notices.last == "Notes now opens without asking.",
            "coordinator cancel: committed late save posts visible notice and sends no duplicate answer")
    }

    // MARK: End to end

    /// The golden desktop open frame browxai builds, with a fresh id and app.
    static func desktopOpenFrame(
        id: String, app: String, category: String?, session: String = "default", rememberable: Bool = false
    ) -> [String: Any] {
        let golden = operatorGoldenCases("requests.json").first { $0["name"] as? String == "desktop app open, person only" }
        var frame = golden?["frame"] as? [String: Any] ?? [:]
        frame["id"] = id
        frame["app"] = app
        frame["session"] = session
        frame["summary"] = "open_session \"\(app)\" on this desktop"
        if let category = category { frame["category"] = category } else { frame.removeValue(forKey: "category") }
        if rememberable { frame["rememberable"] = true } else { frame.removeValue(forKey: "rememberable") }
        let now = Int(Date().timeIntervalSince1970 * 1000)
        frame["createdAt"] = now
        frame["expiresAt"] = now + 90_000
        return frame
    }

    static func checkApprovalEndToEnd() {
        guard let root = operatorTempRoot() else {
            check(false, "e2e: no per-user temp directory")
            return
        }
        defer { try? FileManager.default.removeItem(atPath: root) }
        let node = "/Applications/Browxai.app/Contents/Resources/node/bin/node"
        let paths = OperatorPaths(directory: root + "/e/operator")
        let settingsHome = (resolveRealPath(root) ?? root) + "/e/home"
        try? FileManager.default.createDirectory(
            atPath: settingsHome + "/Library/Application Support",
            withIntermediateDirectories: true,
            attributes: [.posixPermissions: 0o700])
        chmod(settingsHome, 0o700)
        let expected = OperatorPeerExpectation(uid: getuid(), nodePath: node, appTeam: "ABCDE12345")
        let good = OperatorPeerFacts(uid: getuid(), pid: getpid(), executablePath: node, signature: .satisfied)
        let ui = DispatchQueue(label: "check.approvals.ui")
        let clock = OperatorFakeClock()
        let host = OperatorHost(
            paths: paths, expectation: expected, inspector: OperatorFakeInspector(good),
            daemon: OperatorFakeDaemonControl(running: false), clock: clock, deliver: { ui.async(execute: $0) })
        let presenter = FakePromptPresenter(queue: ui)
        let auth = FakeApprovalAuthenticator(queue: ui)
        let facts = FakeDesktopAppFactsProvider()
        facts.factsByBundleID["company.thebrowser.Browser"] = sampleArcFacts
        facts.factsByBundleID["com.apple.Terminal"] = DesktopAppFacts(displayName: "Terminal", signer: .apple)
        facts.factsByBundleID["com.example.Notes"] = sampleAppleFacts
        facts.factsByBundleID["com.example.Unsigned"] = sampleUnsignedFacts
        let keychain = InMemoryDesktopSealKeychainStore(.missing)
        let fixedKey = Data(repeating: 0x33, count: desktopSealKeyBytes)
        let writer = SealedDesktopAlwaysAllowWriter(
            keychain: keychain, facts: facts, home: settingsHome,
            now: { Date(timeIntervalSince1970: 1_796_724_120) },
            generateKey: { fixedKey },
            deliver: { ui.async(execute: $0) })
        var notices: [String] = []
        let coordinator = PromptCoordinator(
            presenter: presenter, authenticator: auth, facts: facts, persister: writer,
            strings: .englishFallback, alwaysAllowOfferEnabled: true,
            answer: { [weak host] id, answer in host?.answer(id: id, answer) },
            onNotice: { notices.append($0) })
        ui.sync { host.sink = coordinator }
        guard host.start() == .waiting, case .success(let token) = readOperatorToken(paths: paths),
            let d = OperatorFakeDaemon(path: paths.socket)
        else {
            check(false, "e2e: the host starts and the daemon connects")
            host.stop()
            return
        }
        defer { host.stop() }
        // Verify handshake reaches ready AND advertises `desktop-prompt-v2`!
        let helloNonce = "0123456789abcdef0123456789abcdef"
        d.send(["type": "hello", "nonce": helloNonce, "pid": Int(getpid())])
        let welcome = d.frame()
        let daemonNonce = welcome?["nonce"] as? String ?? ""
        let expectedDaemonProof = operatorHandshakeProof(token: token, role: .daemon, helloNonce: helloNonce, daemonNonce: daemonNonce)
        check(welcome?["type"] as? String == "welcome" && welcome?["proof"] as? String == expectedDaemonProof, "e2e: welcome proof")
        let browxaiProof = operatorHandshakeProof(token: token, role: .browxai, helloNonce: helloNonce, daemonNonce: daemonNonce)
        d.send(["type": "auth", "proof": browxaiProof])
        let readyFrame = d.frame()
        let readyFeatures = readyFrame?["features"] as? [String] ?? []
        check(
            readyFrame?["type"] as? String == "ready" && readyFeatures.contains(operatorDesktopPromptV2Feature),
            "e2e: ready frame advertises desktop-prompt-v2")
        check(eventually { ui.sync { host.state } == .ready }, "e2e: approvals are ready")

        func shownCount() -> Int { ui.sync { presenter.shown.count } }
        func expectAnswer(_ id: String, _ decision: String, remember: String? = nil, _ name: String) {
            let f = d.frame()
            check(
                f?["type"] as? String == "answer" && f?["id"] as? String == id
                    && f?["decision"] as? String == decision && f?["grant"] == nil
                    && (f?["remember"] as? String) == remember,
                "e2e: \(name)")
        }

        // 1. Approve a browser open with owner authentication.
        d.request(desktopOpenFrame(id: "req_e1", app: "company.thebrowser.Browser", category: "browser"))
        check(eventually { shownCount() == 1 }, "e2e approve: the alert is up")
        check(ui.sync { presenter.shown.last?.title } == "Let AI use Arc?", "e2e approve: titled with the installed name")
        check(ui.sync { presenter.shown.last?.canRemember } == false, "e2e approve: high-reach browser hides checkbox")
        ui.sync { presenter.press(.allow) }
        check(eventually { ui.sync { auth.isUp } }, "e2e approve: Allow asks for authentication")
        check(ui.sync { auth.reasons.last } == "let AI use Arc", "e2e approve: with the neutral reason")
        ui.sync { auth.finish(.authenticated) }
        expectAnswer("req_e1", "approve", "approve reaches the daemon with no grant")

        // 2. Deny.
        d.request(desktopOpenFrame(id: "req_e2", app: "com.apple.Terminal", category: "terminal", session: "x\u{202E}y"))
        check(eventually { shownCount() == 2 }, "e2e deny: the alert is up")
        check(ui.sync { presenter.shown.last?.informative.contains("Agent label (unverified): \"xy\"") } == true, "e2e deny: the session line is cleaned")
        ui.sync { presenter.press(.deny) }
        expectAnswer("req_e2", "deny", "deny reaches the daemon")

        // 3. Authentication cancelled is a deny.
        d.request(desktopOpenFrame(id: "req_e3", app: "com.apple.Terminal", category: "terminal"))
        check(eventually { shownCount() == 3 }, "e2e auth cancelled: the alert is up")
        ui.sync { presenter.press(.allow) }
        check(eventually { ui.sync { auth.isUp } }, "e2e auth cancelled: the sheet is up")
        ui.sync { auth.finish(.cancelled) }
        expectAnswer("req_e3", "deny", "a cancelled authentication denies")

        // 4. Abandoned by browxai while the alert is up.
        d.request(desktopOpenFrame(id: "req_e4", app: "com.apple.Terminal", category: "terminal"))
        check(eventually { shownCount() == 4 }, "e2e abandon: the alert is up")
        d.send(["type": "resolved", "id": "req_e4", "outcome": "timeout", "by": "browxai"])
        check(eventually { ui.sync { presenter.aborts } == 1 }, "e2e abandon: the alert is taken down")
        check(eventually { ui.sync { notices.last } == "An approval prompt timed out and was denied." }, "e2e abandon: the notice is recorded")

        // 5. Abandoned while the authentication sheet is up: nothing is sent for it.
        d.request(desktopOpenFrame(id: "req_e5", app: "com.apple.Terminal", category: "terminal"))
        check(eventually { shownCount() == 5 }, "e2e abandon in auth: the alert is up")
        ui.sync { presenter.press(.allow) }
        check(eventually { ui.sync { auth.isUp } }, "e2e abandon in auth: the sheet is up")
        d.send(["type": "resolved", "id": "req_e5", "outcome": "aborted", "by": "browxai"])
        check(eventually { ui.sync { auth.cancels } == 1 }, "e2e abandon in auth: the sheet is cancelled")

        // 6. Write-then-answer end-to-end: rememberable signed normal app -> Always allow -> sealed write -> remember: "saved"!
        d.request(desktopOpenFrame(id: "req_e6", app: "com.example.Notes", category: nil, rememberable: true))
        check(eventually { shownCount() == 6 }, "e2e always saved: the alert is up")
        check(ui.sync { presenter.shown.last?.canRemember } == true, "e2e always saved: checkbox offered for signed normal app")
        ui.sync { presenter.press(.allowAlways) }
        check(eventually { ui.sync { auth.isUp } }, "e2e always saved: Always allow asks for Touch ID")
        check(ui.sync { auth.reasons.last } == "stop asking for Notes", "e2e always saved: uses always Touch ID reason")
        ui.sync { auth.finish(.authenticated) }
        expectAnswer("req_e6", "approve", remember: "saved", "Always allow sends remember=saved after sealed write")
        if case .valid(let savedSettings) = readDaemonSettings(home: settingsHome) {
            check(
                savedSettings.allowedDesktopIds == ["com.example.Notes"]
                    && verifyDesktopListsSeal(settings: savedSettings, keychain: keychain.read()) == .verified,
                "e2e always saved: sealed daemon-settings.json holds com.example.Notes on disk before answer")
        } else {
            check(false, "e2e always saved: sealed settings file exists on disk")
        }
        check(eventually { ui.sync { notices.last } == "Notes now opens without asking." }, "e2e always saved: saved notice recorded")

        // 7. Write-then-answer failure: locked keychain -> approve with remember: "failed" + persistFailed notice!
        keychain.readState = .locked
        d.request(desktopOpenFrame(id: "req_e7", app: "com.example.Notes", category: nil, rememberable: true))
        check(eventually { shownCount() == 7 }, "e2e always failed: the alert is up")
        ui.sync { presenter.press(.allowAlways) }
        check(eventually { ui.sync { auth.isUp } }, "e2e always failed: Touch ID runs")
        ui.sync { auth.finish(.authenticated) }
        expectAnswer("req_e7", "approve", remember: "failed", "locked keychain downgrades to remember=failed")
        check(
            eventually { ui.sync { notices.last } == "Allowed Notes once, but couldn't save it. Next time will ask." },
            "e2e always failed: failed notice recorded")

        // 8. TOCTOU swap to unsigned while Touch ID is on screen -> persist fails closed with remember: "failed"!
        keychain.readState = .present(DesktopSealKeychainRecord(key: fixedKey, generation: 1, lastGoodPermaban: []))
        facts.factsByBundleID["com.example.SwapApp"] = DesktopAppFacts(displayName: "SwapApp", signer: .apple)
        d.request(desktopOpenFrame(id: "req_e8_swap", app: "com.example.SwapApp", category: nil, rememberable: true))
        check(eventually { shownCount() == 8 }, "e2e toctou: the alert is up")
        ui.sync { presenter.press(.allowAlways) }
        check(eventually { ui.sync { auth.isUp } }, "e2e toctou: Touch ID runs")
        // Bundle swapped to unsigned before Touch ID finishes:
        facts.factsByBundleID["com.example.SwapApp"] = DesktopAppFacts(displayName: "SwapApp", signer: .unsigned)
        ui.sync { auth.finish(.authenticated) }
        expectAnswer("req_e8_swap", "approve", remember: "failed", "TOCTOU swap to unsigned refuses persist and reports failed")
        if case .valid(let afterSwap) = readDaemonSettings(home: settingsHome) {
            check(!afterSwap.allowedDesktopIds.contains("com.example.SwapApp"), "e2e toctou: swapped unsigned app NOT saved on disk")
        }

        // 9. Unsigned app with rememberable: true -> checkbox HIDDEN, Touch ID STILL required, plain approve!
        d.request(desktopOpenFrame(id: "req_e8", app: "com.example.Unsigned", category: nil, rememberable: true))
        check(eventually { shownCount() == 9 }, "e2e unsigned: the alert is up")
        check(ui.sync { presenter.shown.last?.canRemember } == false, "e2e unsigned: checkbox hidden for unsigned app")
        ui.sync { presenter.press(.allowAlways) }
        check(eventually { ui.sync { auth.isUp } }, "e2e unsigned: Allow still requires owner auth")
        check(ui.sync { auth.reasons.last } == "let AI use UnsignedTool", "e2e unsigned: once reason used")
        ui.sync { auth.finish(.authenticated) }
        expectAnswer("req_e8", "approve", remember: nil, "unsigned app never sends remember")

        // 10. P8 high-reach Always allow end-to-end: rememberable signed browser -> Always allow -> Touch ID -> sealed write with teamId -> remember: "saved"!
        d.request(desktopOpenFrame(id: "req_e10_hr", app: "company.thebrowser.Browser", category: "browser", rememberable: true))
        check(eventually { shownCount() == 10 }, "e2e p8 high-reach: the alert is up")
        check(ui.sync { presenter.shown.last?.canRemember } == true, "e2e p8 high-reach: checkbox offered for signed high-reach browser")
        check(
            ui.sync { presenter.shown.last?.accessory }
                == .alwaysAllow(
                    label: "Don't ask again for Arc",
                    help: "AI opens Arc with no prompt. Each use is noted. Remove in Settings > Desktop Apps."),
            "e2e p8 high-reach: uses high-reach help line")
        ui.sync { presenter.press(.allowAlways) }
        check(eventually { ui.sync { auth.isUp } }, "e2e p8 high-reach: Always allow asks for Touch ID")
        check(ui.sync { auth.reasons.last } == "stop asking for Arc", "e2e p8 high-reach: uses always Touch ID reason")
        ui.sync { auth.finish(.authenticated) }
        expectAnswer("req_e10_hr", "approve", remember: "saved", "P8 high-reach Always allow sends remember=saved after sealed write")
        if case .valid(let savedAfterHR) = readDaemonSettings(home: settingsHome) {
            let arcEntry = savedAfterHR.desktopAlwaysAllow?.first(where: { sameBundleId($0.id, "company.thebrowser.Browser") })
            check(
                arcEntry?.via == .prompt && arcEntry?.teamId == "ABCDE12345"
                    && verifyDesktopListsSeal(settings: savedAfterHR, keychain: keychain.read()) == .verified,
                "e2e p8 high-reach: sealed daemon-settings.json binds Arc with verified teamId and no expiry")
        } else {
            check(false, "e2e p8 high-reach: sealed settings file exists on disk")
        }

        // 11. The app's own timer: with no timeout frame from the daemon, the
        // server refuses 3 seconds after 90 and the alert comes down.
        d.request(desktopOpenFrame(id: "req_e9", app: "com.apple.Terminal", category: "terminal"))
        check(eventually { shownCount() == 11 }, "e2e timeout: the alert is up")
        clock.advance(90_000)
        host.tick()
        usleep(50_000)
        check(ui.sync { presenter.aborts } == 1, "e2e timeout: the alert stays up through the grace")
        clock.advance(operatorPromptDeadlineGraceMs)
        host.tick()
        expectAnswer("req_e9", "deny", "the app's timer refuses at 90 seconds plus the grace")
        check(eventually { ui.sync { presenter.aborts } == 2 }, "e2e timeout: the alert is taken down")

        // 11. The daemon goes away mid-prompt.
        d.request(desktopOpenFrame(id: "req_e10", app: "com.apple.Terminal", category: "terminal"))
        check(eventually { shownCount() == 11 }, "e2e disconnect: the alert is up")
        d.hangUp()
        check(eventually { ui.sync { presenter.aborts } == 3 }, "e2e disconnect: the alert is taken down")
        check(eventually { ui.sync { host.state } == .waiting }, "e2e disconnect: approvals are not connected")
        check(eventually { ui.sync { notices.last } == "An approval prompt closed because Browxai disconnected." }, "e2e disconnect: the notice is recorded")
        check(ui.sync { coordinator.phase } == .idle, "e2e: the screen is clear at the end")
    }
}
