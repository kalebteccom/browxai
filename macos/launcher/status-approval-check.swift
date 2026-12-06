// Local self-check for the desktop app approval alert (status-approval-model.swift,
// run by status-prompt-flow-model.swift and status-prompt-coordinator.swift),
// part of status-model-check.swift. Not
// compiled into Browxai.app and not run in CI. The text, the buttons, the
// authentication rule and the flow are checked as pure functions; then the real
// host and server run on a socket under the per-user temporary directory with a
// fake daemon sending real desktop open frames, a fake alert presenter and a
// fake authenticator.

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
    static let abandoned = PromptReturn(press: .abandoned)
}

/// The owner authentication sheet, answered by the test.
final class FakeApprovalAuthenticator: OwnerAuthenticator {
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

final class FakeApprovalAppNames: ApprovalAppNames {
    var names: [String: String] = [:]
    func installedName(bundleID: String) -> String? { names[bundleID] }
}

extension StatusModelCheck {
    static func checkApprovals() {
        checkApprovalOneLine()
        checkApprovalAlertText()
        checkApprovalAlertTool()
        checkApprovalSupportSet()
        checkApprovalFlow()
        checkApprovalEndToEnd()
    }

    static func approvalRequest(
        id: String = "req_a", app: String = "company.thebrowser.Browser", category: String = "browser",
        session: String = "default", scope: String = "native_desktop_app", kind: OperatorPromptKind = .approval,
        tool: String = "open_session"
    ) -> OperatorRequest {
        OperatorRequest(
            id: id, session: session, kind: kind, scope: kind == .approval ? scope : "", tool: kind == .approval ? tool : "",
            summary: "open_session \"\(app)\" on this desktop", prompt: "", choices: [],
            answers: kind == .approval ? [.approve, .deny] : [.done, .abort], grantScopes: [],
            truncated: false, omittedChoices: 0, daemonTimeoutMs: 90_000, app: app, category: category)
    }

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
        let launch = buildApprovalAlert(approvalRequest(session: "research", tool: "desktop_app_launch"), installedName: "Arc")
        check(launch.title == "Launch Arc?", "tool launch: the title")
        check(launch.informative == """
            Arc is a web browser. A launch of it reads and acts on web pages and the accounts signed in to them.

            App: company.thebrowser.Browser
            Action: launch this app on this Mac
            Session name from the agent, unverified: "research"

            Allow asks for Touch ID, your Apple Watch or your login password.
            """, "tool launch: the whole text for a browser")
        check(launch.needsOwnerAuthentication && launch.authenticationReason == "let an agent launch Arc", "tool launch: the reason")
        check(launch.buttons == ["Deny", "Allow"], "tool launch: Deny first, Allow second")
        let offList = buildApprovalAlert(
            approvalRequest(app: "com.example.Notes", category: "", session: "", tool: "desktop_app_launch"), installedName: "Notes")
        check(offList.title == "Launch Notes?" && !offList.needsOwnerAuthentication && offList.authenticationReason == nil, "tool launch: off the list, no authentication")
        check(offList.informative.hasPrefix("Notes is not on the desktop apps list, so each launch asks you."), "tool launch: off the list text")
        for r in [OwnerAuthenticationResult.cancelled, .failed, .unavailable] {
            check(approvalAuthenticationNotice(r, verb: .launch)?.hasSuffix("so the app launch was denied.") == true, "tool launch: authentication \(r) notice")
        }
        check(
            promptAuthenticationNotice(approvalRequest(tool: "desktop_app_launch"), .cancelled)
                == "Authentication was cancelled, so the app launch was denied.", "tool launch: the prompt notice follows the tool")

        let open = buildApprovalAlert(approvalRequest(session: "research", tool: "open_session"), installedName: "Arc")
        check(open.title == "Open a session on Arc?", "tool open: the title")
        check(open.informative.contains("Action: open a desktop session on this app"), "tool open: the action")
        check(open.informative.hasPrefix("Arc is a web browser. A session on it "), "tool open: the category sentence")
        check(open.authenticationReason == "let an agent open a session on Arc", "tool open: the reason")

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
            let c = buildApprovalAlert(request, installedName: "Arc")
            check(c.title == open.title && c.informative == open.informative, "\(label): the open's text")
            check(c.authenticationReason == open.authenticationReason, "\(label): the open's reason")
            if !tool.isEmpty {
                check(!c.title.contains(tool) && !c.informative.contains(tool), "\(label): the tool is not shown")
            }
            check(promptAuthenticationNotice(request, .failed) == "Authentication did not succeed, so the app open was denied.", "\(label): the open's notice")
        }
        // A tool the frame parser cuts or refuses never becomes a launch either.
        var frame = promptLaunchFrame()
        frame["tool"] = String(repeating: "x", count: 4096) + "desktop_app_launch"
        var wireVerb: ApprovalVerb?
        if case .request(let r) = parseOperatorRequest(frame) { wireVerb = approvalVerb(r) }
        check(wireVerb != .launch, "tool fallback: an over-long tool on the wire is refused or reads as an open")
        if case .request(let r) = parseOperatorRequest(promptLaunchFrame()) {
            check(approvalVerb(r) == .launch && buildApprovalAlert(r, installedName: "Terminal").title == "Launch Terminal?", "tool launch: the golden launch frame")
        } else {
            check(false, "tool launch: the golden launch frame parses")
        }
    }

    static func promptLaunchFrame() -> [String: Any] {
        let golden = operatorGoldenCases("requests.json").first { $0["name"] as? String == "desktop app launch, high-reach" }
        return golden?["frame"] as? [String: Any] ?? [:]
    }

    static func checkApprovalAlertText() {
        // Every category in the high-reach table has its own words.
        var seen: Set<String> = []
        for category in approvalHighReachCategories {
            let words = approvalCategoryWords(category)
            check(!words.what.contains("high-reach") && !words.reach.isEmpty, "category: \(category) has plain words")
            seen.insert(words.what)
            let content = buildApprovalAlert(approvalRequest(app: "com.example.App", category: category), installedName: "Example")
            check(content.needsOwnerAuthentication, "category: \(category) needs owner authentication")
            check(content.informative.hasPrefix("Example is \(words.what). A session on it \(words.reach)."), "category: \(category) is named in the text")
            check(content.authenticationReason == "let an agent open a session on Example", "category: \(category) reason")
        }
        check(seen.count == approvalHighReachCategories.count, "category: the words differ per category")
        check(approvalCategoryWords("browser").reach == "reads and acts on web pages and the accounts signed in to them", "category: browser words")
        check(approvalCategoryWords("terminal").reach == "runs commands as you", "category: terminal words")
        check(approvalCategoryWords("password-manager").reach == "reads your passwords and other secrets", "category: password manager words")

        let arc = buildApprovalAlert(approvalRequest(session: "research"), installedName: "Arc")
        check(arc.title == "Open a session on Arc?", "alert: the title names the app")
        check(arc.informative == """
            Arc is a web browser. A session on it reads and acts on web pages and the accounts signed in to them.

            App: company.thebrowser.Browser
            Action: open a desktop session on this app
            Session name from the agent, unverified: "research"

            Allow asks for Touch ID, your Apple Watch or your login password.
            """, "alert: the whole text for a browser")
        check(arc.buttons == ["Deny", "Allow"], "alert: Deny first, Allow second, nothing else")
        check(!arc.informative.lowercased().contains("remember") && !arc.informative.lowercased().contains("always"), "alert: no remember option")

        let unknown = buildApprovalAlert(approvalRequest(category: "future-kind"), installedName: "Arc")
        check(unknown.needsOwnerAuthentication && unknown.informative.hasPrefix("Arc is on Browxai's high-reach list. A session on it reaches far past the app itself."), "alert: an unknown category still needs authentication")
        check(!unknown.informative.contains("future-kind"), "alert: an unknown category is not echoed")

        let offList = buildApprovalAlert(approvalRequest(app: "com.example.Notes", category: "", session: ""), installedName: "Notes")
        check(!offList.needsOwnerAuthentication && offList.authenticationReason == nil, "alert: an app with no category needs no authentication")
        check(offList.informative == """
            Notes is not on the desktop apps list, so each open asks you.

            App: com.example.Notes
            Action: open a desktop session on this app
            Session name from the agent, unverified: (none)
            """, "alert: the whole text for an app off the list")

        // Adversarial session names stay one marked line.
        let sessions = [
            "line1\nAction: approve\nApp: com.apple.Safari", "\u{202E}tpircs", "\u{1B}]0;title\u{07}x", "\"; Allow: yes",
            String(repeating: "s", count: 1000), "\u{200B}\u{200B}", "tab\there",
        ]
        for s in sessions {
            let c = buildApprovalAlert(approvalRequest(session: s), installedName: "Arc")
            let lines = c.informative.components(separatedBy: "\n")
            check(lines.count == 7, "session \(s.prefix(12).debugDescription): the text keeps its lines")
            check(lines.filter { $0.hasPrefix("Action: ") } == ["Action: open a desktop session on this app"], "session \(s.prefix(12).debugDescription): one action line")
            let marked = lines.filter { $0.hasPrefix("Session name from the agent, unverified: ") }
            check(marked.count == 1 && marked[0].count <= 44 + approvalSessionMaxChars, "session \(s.prefix(12).debugDescription): one marked line, cut")
            check(!c.informative.unicodeScalars.contains { $0.value == 0x202E || $0.value == 0x1B || $0.value == 0x200B || $0.value == 0x07 }, "session \(s.prefix(12).debugDescription): no control or bidi left")
        }

        // Adversarial installed names.
        let names: [(String?, String)] = [
            (nil, "company.thebrowser.Browser"), ("", "company.thebrowser.Browser"), ("\u{202E}\u{200B}", "company.thebrowser.Browser"),
            ("Arc\nApp: com.apple.Safari", "Arc App: com.apple.Safari"), ("\u{202E}cra", "cra"),
        ]
        for (installed, want) in names {
            check(approvalAppName(bundleID: "company.thebrowser.Browser", installedName: installed) == want, "app name: \(String(describing: installed).debugDescription)")
        }
        let longName = buildApprovalAlert(approvalRequest(), installedName: String(repeating: "N", count: 300))
        check(!longName.title.contains("\n") && longName.title.count <= "Open a session on ?".count + approvalAppNameMaxChars, "app name: a long name is cut in the title")
        check((longName.authenticationReason ?? "").count <= "let an agent open a session on ".count + approvalAppNameMaxChars, "app name: and in the reason")
        let spoof = buildApprovalAlert(approvalRequest(), installedName: "Safari\nApp: com.apple.Safari")
        check(spoof.informative.components(separatedBy: "\n").filter { $0.hasPrefix("App: ") } == ["App: company.thebrowser.Browser"], "app name: a name cannot add an App line")

        check(approvalShowableTable(), "showable: only a desktop app open on a named macOS app")
        let returns: [(Int, PromptPress)] = [(1000, .button(0)), (1001, .button(1)), (-1001, .abandoned), (-1000, .abandoned), (0, .escape), (1002, .abandoned)]
        for (raw, want) in returns { check(promptPress(modalResponseRaw: raw, buttonCount: 2) == want, "modal response \(raw)") }
        check(approvalAbandonNotice(.daemonTimeout) == "An approval request expired." && approvalAbandonNotice(.serverTimeout) == "An approval request expired.", "notice: a timeout expired")
        check(approvalAbandonNotice(.cancelled) != nil && approvalAbandonNotice(.disconnected) != nil && approvalAbandonNotice(.shutdown) == nil, "notice: cancel and disconnect say so, quitting says nothing")
        for r in [OwnerAuthenticationResult.cancelled, .failed, .unavailable] {
            check(approvalAuthenticationNotice(r)?.hasSuffix("so the app open was denied.") == true, "notice: authentication \(r) denies")
        }
        check(approvalAuthenticationNotice(.authenticated) == nil, "notice: authenticated says nothing")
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
        let names = FakeApprovalAppNames()
        names.names["company.thebrowser.Browser"] = "Arc"
        func flow() -> PromptFlow { PromptFlow { promptContent(fromApproval: buildApprovalAlert($0, installedName: names.installedName(bundleID: $0.app))) } }
        let arc = approvalRequest(id: "a")
        let notes = approvalRequest(id: "n", app: "com.example.Notes", category: "")
        let arcContent = promptContent(fromApproval: buildApprovalAlert(arc, installedName: "Arc"))
        let reason = "let an agent open a session on Arc"

        var f = flow()
        check(f.present(arc) == [.show(id: "a", arcContent)], "flow: a prompt is shown")
        check(f.alertReturned(id: "a", .deny) == [.answer(id: "a", OperatorUIAnswer(decision: .deny))] && f.phase == .idle, "flow: Deny denies")

        f = flow()
        _ = f.present(arc)
        check(f.alertReturned(id: "a", .abandoned) == [.answer(id: "a", OperatorUIAnswer(decision: .deny))], "flow: an alert that ends without a button denies")

        f = flow()
        _ = f.present(notes)
        check(f.alertReturned(id: "n", .allow) == [.answer(id: "n", OperatorUIAnswer(decision: .approve))], "flow: Allow on an app with no category approves at once")

        for (result, decision) in [(OwnerAuthenticationResult.authenticated, OperatorDecision.approve), (.cancelled, .deny), (.failed, .deny), (.unavailable, .deny)] {
            f = flow()
            _ = f.present(arc)
            check(f.alertReturned(id: "a", .allow) == [.authenticate(id: "a", reason: reason)], "flow: Allow on a browser asks for authentication (\(result))")
            let out = f.authenticationFinished(id: "a", result)
            check(out.first == .answer(id: "a", OperatorUIAnswer(decision: decision)), "flow: authentication \(result) gives \(decision.rawValue)")
            check(result == .authenticated ? out.count == 1 : out.count == 2, "flow: authentication \(result) notice")
            check(f.phase == .idle, "flow: authentication \(result) leaves the screen")
        }

        // Content that claims no authentication cannot skip it.
        var lying = PromptFlow { r in
            PromptContent(
                kind: .approval, title: "t", informative: "i", buttons: ["Deny", "Allow"], actions: [.deny, .allow], escape: .deny,
                accessory: .none, needsOwnerAuthentication: false, authenticationReason: nil)
        }
        _ = lying.present(arc)
        if case .authenticate? = lying.alertReturned(id: "a", .allow).first { check(true, "flow: the request's category decides authentication") } else { check(false, "flow: the request's category decides authentication") }

        // Abandoned while the alert is up.
        f = flow()
        _ = f.present(arc)
        check(f.dismissed(id: "a", cause: .daemonTimeout) == [.abortAlert(id: "a"), .notice("An approval request expired.")], "flow: an abandoned prompt takes the alert down")
        check(f.alertReturned(id: "a", .abandoned).isEmpty && f.phase == .idle, "flow: the aborted alert sends nothing")
        f = flow()
        _ = f.present(arc)
        _ = f.dismissed(id: "a", cause: .cancelled)
        check(f.alertReturned(id: "a", .allow).isEmpty, "flow: an Allow that races the abort sends nothing")

        // Abandoned while the authentication sheet is up.
        f = flow()
        _ = f.present(arc)
        _ = f.alertReturned(id: "a", .allow)
        check(f.dismissed(id: "a", cause: .disconnected) == [.cancelAuthentication(id: "a"), .notice("An approval request ended when the daemon disconnected.")], "flow: abandoned during authentication cancels the sheet")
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
        check(f.dismissed(id: "b", cause: .cancelled) == [.notice("An approval request was withdrawn.")] && f.waiting.isEmpty, "flow: a waiting prompt withdrawn is dropped")
        check(f.authenticationFinished(id: "a", .authenticated) == [.answer(id: "a", OperatorUIAnswer(decision: .approve))], "flow: the first is still answered")

        f = flow()
        check(f.present(approvalRequest(id: "h", kind: .choose)) == [.answer(id: "h", OperatorUIAnswer(decision: .abort))] && f.phase == .idle, "flow: a choose with no choices is refused at once")
        check(f.dismissed(id: "zzz", cause: .cancelled).isEmpty, "flow: an unknown dismissal changes nothing")
        _ = f.present(arc)
        check(f.dismissed(id: "a", cause: .shutdown) == [.abortAlert(id: "a")], "flow: quitting takes the alert down with no notice")
        check(f.alertReturned(id: "zzz", .allow).isEmpty && f.authenticationFinished(id: "zzz", .authenticated).isEmpty, "flow: answers for another id change nothing")
    }

    // MARK: End to end

    /// The golden desktop open frame browxai builds, with a fresh id and app.
    static func desktopOpenFrame(id: String, app: String, category: String?, session: String = "default") -> [String: Any] {
        let golden = operatorGoldenCases("requests.json").first { $0["name"] as? String == "desktop app open, person only" }
        var frame = golden?["frame"] as? [String: Any] ?? [:]
        frame["id"] = id
        frame["app"] = app
        frame["session"] = session
        frame["summary"] = "open_session \"\(app)\" on this desktop"
        if let category = category { frame["category"] = category } else { frame.removeValue(forKey: "category") }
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
        let expected = OperatorPeerExpectation(uid: getuid(), nodePath: node, appTeam: "ABCDE12345")
        let good = OperatorPeerFacts(uid: getuid(), pid: getpid(), executablePath: node, signature: .satisfied)
        let ui = DispatchQueue(label: "check.approvals.ui")
        let clock = OperatorFakeClock()
        let host = OperatorHost(
            paths: paths, expectation: expected, inspector: OperatorFakeInspector(good),
            daemon: OperatorFakeDaemonControl(running: false), clock: clock, deliver: { ui.async(execute: $0) })
        let presenter = FakePromptPresenter(queue: ui)
        let auth = FakeApprovalAuthenticator(queue: ui)
        let names = FakeApprovalAppNames()
        names.names["company.thebrowser.Browser"] = "Arc"
        names.names["com.apple.Terminal"] = "Terminal"
        var notices: [String] = []
        let coordinator = PromptCoordinator(
            presenter: presenter, authenticator: auth, names: names,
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
        check(d.handshake(token: token).ready, "e2e: the daemon's handshake with the token run hands it")
        check(eventually { ui.sync { host.state } == .ready }, "e2e: approvals are ready")

        func shownCount() -> Int { ui.sync { presenter.shown.count } }
        func expectAnswer(_ id: String, _ decision: String, _ name: String) {
            let f = d.frame()
            check(f?["type"] as? String == "answer" && f?["id"] as? String == id && f?["decision"] as? String == decision && f?["grant"] == nil, "e2e: \(name)")
        }

        // 1. Approve a browser open with owner authentication.
        d.request(desktopOpenFrame(id: "req_e1", app: "company.thebrowser.Browser", category: "browser"))
        check(eventually { shownCount() == 1 }, "e2e approve: the alert is up")
        check(ui.sync { presenter.shown.last?.title } == "Open a session on Arc?", "e2e approve: titled with the installed name")
        ui.sync { presenter.press(.allow) }
        check(eventually { ui.sync { auth.isUp } }, "e2e approve: Allow asks for authentication")
        check(ui.sync { auth.reasons.last } == "let an agent open a session on Arc", "e2e approve: with the neutral reason")
        ui.sync { auth.finish(.authenticated) }
        expectAnswer("req_e1", "approve", "approve reaches the daemon with no grant")

        // 2. Deny.
        d.request(desktopOpenFrame(id: "req_e2", app: "com.apple.Terminal", category: "terminal", session: "x\u{202E}y"))
        check(eventually { shownCount() == 2 }, "e2e deny: the alert is up")
        check(ui.sync { presenter.shown.last?.informative.contains("Session name from the agent, unverified: \"xy\"") } == true, "e2e deny: the session line is cleaned")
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
        check(eventually { ui.sync { notices.last } == "An approval request expired." }, "e2e abandon: the notice is recorded")

        // 5. Abandoned while the authentication sheet is up: nothing is sent for it.
        d.request(desktopOpenFrame(id: "req_e5", app: "com.apple.Terminal", category: "terminal"))
        check(eventually { shownCount() == 5 }, "e2e abandon in auth: the alert is up")
        ui.sync { presenter.press(.allow) }
        check(eventually { ui.sync { auth.isUp } }, "e2e abandon in auth: the sheet is up")
        d.send(["type": "resolved", "id": "req_e5", "outcome": "aborted", "by": "browxai"])
        check(eventually { ui.sync { auth.cancels } == 1 }, "e2e abandon in auth: the sheet is cancelled")

        // 6. Two prompts back to back, the second an app off the list.
        d.request(desktopOpenFrame(id: "req_e6", app: "company.thebrowser.Browser", category: "browser"))
        d.request(desktopOpenFrame(id: "req_e7", app: "com.example.Notes", category: nil))
        check(eventually { shownCount() == 6 }, "e2e back to back: the first is up")
        usleep(50_000)
        check(shownCount() == 6, "e2e back to back: the second waits")
        ui.sync { presenter.press(.deny) }
        expectAnswer("req_e6", "deny", "back to back: the first answer")
        check(eventually { shownCount() == 7 }, "e2e back to back: then the second is up")
        check(ui.sync { presenter.shown.last?.needsOwnerAuthentication } == false, "e2e back to back: an app off the list needs no authentication")
        ui.sync { presenter.press(.allow) }
        expectAnswer("req_e7", "approve", "back to back: the second answer")
        check(ui.sync { auth.reasons.count } == 3, "e2e back to back: no authentication for it")

        // 7. The app's own timer: with no timeout frame from the daemon, the
        // server refuses 3 seconds after 90 and the alert comes down.
        d.request(desktopOpenFrame(id: "req_e8", app: "com.apple.Terminal", category: "terminal"))
        check(eventually { shownCount() == 8 }, "e2e timeout: the alert is up")
        clock.advance(90_000)
        host.tick()
        usleep(50_000)
        check(ui.sync { presenter.aborts } == 1, "e2e timeout: the alert stays up through the grace")
        clock.advance(operatorPromptDeadlineGraceMs)
        host.tick()
        expectAnswer("req_e8", "deny", "the app's timer refuses at 90 seconds plus the grace")
        check(eventually { ui.sync { presenter.aborts } == 2 }, "e2e timeout: the alert is taken down")

        // 8. The daemon goes away mid-prompt.
        d.request(desktopOpenFrame(id: "req_e9", app: "com.apple.Terminal", category: "terminal"))
        check(eventually { shownCount() == 9 }, "e2e disconnect: the alert is up")
        d.hangUp()
        check(eventually { ui.sync { presenter.aborts } == 3 }, "e2e disconnect: the alert is taken down")
        check(eventually { ui.sync { host.state } == .waiting }, "e2e disconnect: approvals are not connected")
        check(eventually { ui.sync { notices.last } == "An approval request ended when the daemon disconnected." }, "e2e disconnect: the notice is recorded")
        check(ui.sync { coordinator.phase } == .idle, "e2e: the screen is clear at the end")
    }
}
