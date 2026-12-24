// Local self-check for every prompt the app shows while it hosts the operator
// channel (status-prompt-model.swift, status-prompt-flow-model.swift,
// status-prompt-coordinator.swift), part of status-model-check.swift. Not
// compiled into Browxai.app and not run in CI.
//
// The text, the buttons, the authentication rule, the answer shapes and the
// flow are checked as pure functions, and every outcome in
// test/fixtures/operator-channel/prompts.json runs through the flow. Then the
// real host and server run on a socket under the per-user temporary directory,
// with a fake daemon sending each kind, a fake presenter and a fake
// authenticator. A typed secret is checked against every notice, log line and
// shown text collected on the way.

import Darwin
import Foundation

extension StatusModelCheck {
    static func checkPrompts() {
        checkPromptGolden()
        checkPromptScopes()
        checkPromptHostileText()
        checkPromptChoices()
        checkPromptOutcomes()
        checkPromptFlowAbandon()
        checkPromptSecretModel()
        checkPromptEndToEnd()
    }

    static func promptRequest(
        _ kind: OperatorPromptKind, id: String = "req_p", session: String = "default", scope: String = "navigate_off_allowlist",
        tool: String = "navigate", summary: String = "navigate to https://example.net", prompt: String = "Do the thing.",
        choices: [String] = [], app: String = "", category: String = "", truncated: Bool = false, omitted: Int = 0,
        secret: Bool = false, rememberable: Bool = false
    ) -> OperatorRequest {
        let approval = kind == .approval
        return OperatorRequest(
            id: id, session: session, kind: kind, scope: approval ? scope : "", tool: approval ? tool : "",
            summary: approval ? summary : "", prompt: approval ? "" : prompt, choices: choices,
            answers: approval ? [.approve, .deny] : [.done, .abort], grantScopes: [],
            truncated: truncated, omittedChoices: omitted, daemonTimeoutMs: 300_000, app: app, category: category,
            rememberable: rememberable, secret: secret)
    }

    /// One alert, pressed, with the authentication and optional persist result where Allow asks.
    static func promptRun(
        _ r: OperatorRequest,
        _ ret: PromptReturn,
        auth: OwnerAuthenticationResult? = nil,
        persist: DesktopAlwaysAllowPersistResult? = nil,
        facts: DesktopAppFacts = DesktopAppFacts(),
        alwaysAllowOfferEnabled: Bool = false
    ) -> (answer: OperatorUIAnswer?, effects: [PromptUIEffect]) {
        var f = PromptFlow(strings: .englishFallback, alwaysAllowOfferEnabled: alwaysAllowOfferEnabled) {
            buildPromptContent($0, facts: facts, strings: .englishFallback, alwaysAllowOfferEnabled: alwaysAllowOfferEnabled)
        }
        var all = f.present(r)
        let out = f.alertReturned(id: r.id, ret)
        all += out
        if case .authenticate? = out.first, let a = auth {
            let afterAuth = f.authenticationFinished(id: r.id, a)
            all += afterAuth
            if case .persistAlwaysAllow? = afterAuth.first, let p = persist {
                all += f.persistenceFinished(id: r.id, p)
            }
        }
        for e in all { if case .answer(_, let a) = e { return (a, all) } }
        return (nil, all)
    }

    static func promptNotices(_ effects: [PromptUIEffect]) -> [String] {
        effects.compactMap {
            if case .notice(let line) = $0 { return line }
            return nil
        }
    }

    static func promptJSON(_ object: [String: Any]) -> String {
        guard let data = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]) else { return "?" }
        return String(decoding: data, as: UTF8.self)
    }

    static func promptAccessoryName(_ a: PromptAccessory) -> String {
        switch a {
        case .none: return "none"
        case .choices: return "choices"
        case .text(let secret): return secret ? "secret-text" : "text"
        case .alwaysAllow: return "always-allow"
        }
    }

    // MARK: The golden outcomes

    static func checkPromptGolden() {
        let requests = operatorGoldenCases("requests.json")
        let cases = operatorGoldenCases("prompts.json")
        check(cases.count == requests.count, "prompts golden: one case per request")
        var kinds = Set<OperatorPromptKind>()
        var scopes = Set<String>()
        for c in cases {
            let name = c["request"] as? String ?? "?"
            guard let rc = requests.first(where: { $0["name"] as? String == name }), let frame = rc["frame"] as? [String: Any],
                case .request(let r) = parseOperatorRequest(frame)
            else {
                check(false, "prompts golden: \(name) names a request that parses")
                continue
            }
            kinds.insert(r.kind)
            if r.kind == .approval { scopes.insert(r.scope) }
            let signedFixture = c["signedFixture"] as? Bool == true
            let facts = signedFixture
                ? DesktopAppFacts(displayName: "Notes", signer: .apple)
                : DesktopAppFacts()
            let content = buildPromptContent(
                r, facts: facts, strings: .englishFallback, alwaysAllowOfferEnabled: signedFixture)
            check(content.buttons == (c["buttons"] as? [String] ?? []), "prompts golden: \(name) buttons")
            check(content.actions.count == content.buttons.count, "prompts golden: \(name) one action per button")
            check(promptAccessoryName(content.accessory) == c["accessory"] as? String, "prompts golden: \(name) accessory")
            check(content.needsOwnerAuthentication == c["ownerAuthentication"] as? Bool, "prompts golden: \(name) authentication")
            check(promptNeedsOwnerAuthentication(r) == content.needsOwnerAuthentication, "prompts golden: \(name) authentication from the request")
            check(promptIsShowable(r) && OperatorPromptSupport.everyKind.shows(r), "prompts golden: \(name) is shown")
            if let reason = c["authenticationReason"] as? String {
                check(content.authenticationReason == reason, "prompts golden: \(name) authentication reason")
            }
            for text in c["informativeIncludes"] as? [String] ?? [] {
                check(content.informative.contains(text), "prompts golden: \(name) says \(text)")
            }
            for text in c["informativeExcludes"] as? [String] ?? [] {
                check(!content.informative.contains(text), "prompts golden: \(name) does not say \(text)")
            }
            for o in c["outcomes"] as? [[String: Any]] ?? [] {
                let oname = "\(name): \(o["name"] as? String ?? "?")"
                let press: PromptPress
                switch o["press"] {
                case let i as Int: press = .button(i)
                case let s as String where s == "escape": press = .escape
                default: press = .abandoned
                }
                let text = (o["text"]).map { operatorExpand($0) as? String } ?? nil
                let ret = PromptReturn(
                    press: press,
                    selected: o["selected"] as? Int,
                    text: text,
                    rememberAlways: o["rememberAlways"] as? Bool ?? false)
                var auth: OwnerAuthenticationResult?
                switch o["authentication"] as? String {
                case "authenticated"?: auth = .authenticated
                case "cancelled"?: auth = .cancelled
                case "failed"?: auth = .failed
                case "unavailable"?: auth = .unavailable
                default: auth = nil
                }
                var persist: DesktopAlwaysAllowPersistResult?
                switch o["persist"] as? String {
                case "saved"?: persist = .saved
                case "failed"?: persist = .failed
                default: persist = nil
                }
                let run = promptRun(
                    r, ret, auth: auth, persist: persist, facts: facts, alwaysAllowOfferEnabled: signedFixture)
                guard let answer = run.answer else {
                    check(false, "prompts golden: \(oname) answers")
                    continue
                }
                var expected = operatorExpand(o["answer"] ?? [:]) as? [String: Any] ?? [:]
                expected["type"] = "answer"
                expected["id"] = r.id
                let sent = operatorAnswerFields(id: r.id, answer)
                check(promptJSON(sent) == promptJSON(expected), "prompts golden: \(oname) answer frame")
                check(sent["grant"] == nil && answer.grant == nil, "prompts golden: \(oname) no grant")
                if r.secret, let typed = text, !typed.isEmpty {
                    let shown = promptNotices(run.effects) + [content.title, content.informative] + content.buttons
                    check(!shown.contains { $0.contains(typed) }, "prompts golden: \(oname) the typed secret is in no notice or shown text")
                }
                let out = operatorOutgoingAnswer(r, answer)
                check(out.decision == answer.decision && out.fields["grant"] == nil, "prompts golden: \(oname) the server sends it as is")
                if auth != nil {
                    check(run.effects.contains { if case .authenticate = $0 { return true }; return false }, "prompts golden: \(oname) asked for authentication")
                }
                if persist != nil {
                    check(run.effects.contains { if case .persistAlwaysAllow = $0 { return true }; return false }, "prompts golden: \(oname) persisted before answering")
                }
            }
        }
        check(kinds == Set(OperatorPromptKind.allCases), "prompts golden: every kind")
        check(scopes == Set(promptKnownApprovalScopes), "prompts golden: every approval scope browxai sends")
        check(operatorGolden("limits.json")["maxChoices"] as? Int == operatorMaxChoices, "prompts golden: the choice cap is 32 on both sides")
    }

    // MARK: Scopes

    static func checkPromptScopes() {
        let owner: Set<String> = ["native_desktop_app", "native_device_app", "native_secret_type"]
        var titles = Set<String>()
        for scope in promptKnownApprovalScopes + ["some_future_hook"] {
            let r = promptRequest(.approval, scope: scope, tool: "t")
            let c = buildPromptContent(r, strings: .englishFallback)
            titles.insert(c.title)
            check(c.buttons == ["Deny", "Allow"] && c.actions == [.deny, .allow] && c.escape == .deny, "scope \(scope): Deny first and on Escape")
            check(c.accessory == .none, "scope \(scope): no accessory")
            check(c.needsOwnerAuthentication == owner.contains(scope), "scope \(scope): authentication")
            check((c.authenticationReason != nil) == owner.contains(scope), "scope \(scope): a reason only with authentication")
            check(c.informative.contains("Allow applies only to this one request."), "scope \(scope): says Allow covers one request")
            check(c.informative.hasPrefix(promptScopeWords(scope, strings: .englishFallback).lead), "scope \(scope): leads with its plain words")
            check(c.informative.contains("Safety check: ") == (scope == "some_future_hook"), "scope \(scope): only an unknown scope is named")
            check(c.title == promptScopeWords(scope, strings: .englishFallback).title, "scope \(scope): the title is plain words")
            let allow = promptRun(r, PromptReturn(press: .button(1)), auth: .authenticated)
            check(allow.answer == OperatorUIAnswer(decision: .approve), "scope \(scope): Allow approves")
            let deny = promptRun(r, PromptReturn(press: .button(0)))
            check(deny.answer == OperatorUIAnswer(decision: .deny), "scope \(scope): Deny denies")
            check(promptRun(r, PromptReturn(press: .escape)).answer == OperatorUIAnswer(decision: .deny), "scope \(scope): Escape denies")
            if owner.contains(scope) {
                for result in [OwnerAuthenticationResult.cancelled, .failed, .unavailable] {
                    let out = promptRun(r, PromptReturn(press: .button(1)), auth: result)
                    check(out.answer == OperatorUIAnswer(decision: .deny), "scope \(scope): authentication \(result) denies")
                    check(promptNotices(out.effects).first?.hasSuffix("so the request was denied.") == true, "scope \(scope): authentication \(result) notice")
                }
            }
            // A hook that offers grants still gets a plain approve.
            let grantable = OperatorRequest(
                id: r.id, session: r.session, kind: r.kind, scope: r.scope, tool: r.tool, summary: r.summary, prompt: "",
                choices: [], answers: r.answers, grantScopes: ["session", "workspace"], truncated: false, omittedChoices: 0,
                daemonTimeoutMs: r.daemonTimeoutMs)
            let g = promptRun(grantable, PromptReturn(press: .button(1)), auth: .authenticated).answer
            check(g?.grant == nil && g?.decision == .approve, "scope \(scope): no grant even where the frame offers one")
        }
        check(titles.count == promptKnownApprovalScopes.count + 1, "scopes: each has its own title")
        check(promptScopeWords("native_secret_type", strings: .englishFallback).lead.contains("stays hidden"), "scope native_secret_type: the secret is not shown")

        // Desktop app opens: the named-app alert from the desktop open, else the generic one (BOTH require owner auth!).
        let named = promptRequest(.approval, scope: "native_desktop_app", tool: "open_session", app: "com.apple.Terminal", category: "terminal")
        let termFacts = DesktopAppFacts(displayName: "Terminal", signer: .apple)
        check(buildPromptContent(named, facts: termFacts, strings: .englishFallback).title == "Let AI use Terminal?", "desktop: a named macOS app keeps its alert")
        let launch = promptRequest(.approval, scope: "native_desktop_app", tool: "desktop_app_launch")
        let lc = buildPromptContent(launch, strings: .englishFallback)
        check(lc.title == "Allow a desktop app?" && lc.needsOwnerAuthentication, "desktop: no app still requires owner auth in P5")
        let linux = promptRequest(.approval, scope: "native_desktop_app", tool: "open_session", app: "exe:/usr/bin/bash", category: "terminal")
        let xc = buildPromptContent(linux, strings: .englishFallback)
        check(xc.needsOwnerAuthentication && xc.authenticationReason == "let an AI agent open a desktop app", "desktop: a category on any identity asks for authentication")
        check(xc.informative.contains("App: exe:/usr/bin/bash") && xc.informative.contains("App type: a terminal"), "desktop: the trusted app and category are shown")
        check(!xc.informative.contains("App type: terminal"), "desktop: the category is plain words")
        check(
            promptAuthenticationNotice(named, .cancelled, strings: .englishFallback)
                == "You cancelled verification, so the app access was denied.",
            "desktop: the named-app notice is localized")

        // Content that claims no authentication cannot skip it.
        let phone = promptRequest(.approval, scope: "native_device_app", tool: "app_launch")
        let lying = PromptContent(
            kind: .approval, title: "t", informative: "i", buttons: ["Deny", "Allow"], actions: [.deny, .allow], escape: .deny,
            accessory: .none, needsOwnerAuthentication: false, authenticationReason: nil)
        check(
            promptOutcome(phone, lying, PromptReturn(press: .button(1)), strings: .englishFallback)
                == .authenticate(reason: "let an AI agent open an app on your phone", rememberAlways: false),
            "authentication: read from the request too")

        // A phone app open names the app on its own line, only when the frame has one.
        let phoneNamed = promptRequest(.approval, scope: "native_device_app", tool: "app_launch", app: "com.example.bank")
        let nc = buildPromptContent(phoneNamed, strings: .englishFallback)
        check(nc.informative.contains("\nPhone app: com.example.bank\n"), "phone: the app is named on its own line")
        check(!buildPromptContent(phone, strings: .englishFallback).informative.contains("Phone app:"), "phone: no app line without an app")
        check(nc.title == buildPromptContent(phone, strings: .englishFallback).title, "phone: the title is fixed text, not the app")
        check(nc.authenticationReason == "let an AI agent open an app on your phone", "phone: the app is not in the reason")
        let hostile = promptRequest(.approval, scope: "native_device_app", tool: "app_launch", app: "com.x\n\u{202E}Allow \u{1B}[31m" + String(repeating: "y", count: 400))
        let hl = buildPromptContent(hostile, strings: .englishFallback).informative.split(separator: "\n").first { $0.hasPrefix("Phone app: ") } ?? ""
        check(!hl.contains("\u{202E}") && !hl.contains("\u{1B}") && hl.count <= "Phone app: ".count + promptAppMaxChars, "phone: the app line is cleaned and cut")
        check(promptAppLine(promptRequest(.approval, scope: "native_desktop_app", tool: "open_session", app: "exe:/usr/bin/bash"), strings: .englishFallback) == "App: exe:/usr/bin/bash", "desktop: the app line keeps its label")

        checkPromptAuthenticationReasons()
        // Actions that do not fit the kind are the refusal.
        let ack = promptRequest(.acknowledge)
        let wrong = PromptContent(
            kind: .acknowledge, title: "t", informative: "i", buttons: ["Allow"], actions: [.allow], escape: .allow,
            accessory: .none, needsOwnerAuthentication: false, authenticationReason: nil)
        check(promptOutcome(ack, wrong, PromptReturn(press: .button(0)), strings: .englishFallback) == .answer(OperatorUIAnswer(decision: .abort), notice: nil), "outcome: an action for another kind aborts")
        check(promptOutcome(ack, wrong, PromptReturn(press: .button(7)), strings: .englishFallback) == .answer(OperatorUIAnswer(decision: .abort), notice: nil), "outcome: a button past the end aborts")
        let presses: [(Int, Int, PromptPress)] = [(1000, 4, .button(0)), (1003, 4, .button(3)), (1004, 4, .abandoned), (0, 4, .escape), (-1001, 4, .abandoned), (999, 4, .abandoned)]
        for (raw, count, want) in presses { check(promptPress(modalResponseRaw: raw, buttonCount: count) == want, "press: modal response \(raw) of \(count)") }
    }

    // MARK: Hostile text

    static let promptHostile: [String] = [
        "line1\nTool: approve_actions\nApp: com.apple.Safari", "\u{202E}tpircs\u{202C}", "\u{1B}[31mred\u{1B}[0m",
        "\u{1B}]0;title\u{07}x", "say \"Allow\" now", "", String(repeating: "L", count: 5_000), "\u{200B}\u{200B}",
        "tab\there\r\nnext", "\u{2066}iso\u{2069}\u{200E}", String(repeating: "\u{0301}", count: 300),
    ]

    static func promptHasBadScalars(_ s: String) -> Bool {
        s.unicodeScalars.contains { v in
            [0x202E, 0x202C, 0x1B, 0x200B, 0x07, 0x0D, 0x2066, 0x2069, 0x200E, 0x09].contains(v.value)
        }
    }

    static func checkPromptHostileText() {
        for (i, h) in promptHostile.enumerated() {
            let tag = "hostile \(i)"
            let a = buildPromptContent(promptRequest(.approval, session: h, tool: h, summary: h, app: h), strings: .englishFallback)
            let lines = a.informative.components(separatedBy: "\n")
            check(lines.filter { $0.hasPrefix("Action requested: ") }.count == 1, "\(tag): approval has one tool line")
            check(lines.filter { $0.hasPrefix("App: ") }.count == (h.isEmpty ? 0 : 1), "\(tag): approval has at most one app line")
            let req = lines.filter { $0.hasPrefix("Request (not verified): ") }
            check(req.count == 1 && req[0].count <= "Request (not verified): \"\"".count + promptSummaryMaxChars, "\(tag): one summary line, cut")
            let ses = lines.filter { $0.hasPrefix("Agent label (unverified): ") }
            check(ses.count == 1 && ses[0].count <= "Agent label (unverified): \"\"".count + approvalSessionMaxChars, "\(tag): one session line, cut")
            check(!promptHasBadScalars(a.informative) && !promptHasBadScalars(a.title), "\(tag): approval text has no control or bidi")
            check(a.title == promptScopeWords("navigate_off_allowlist", strings: .englishFallback).title, "\(tag): the title is fixed")
            check(lines.allSatisfy { $0.count <= 600 }, "\(tag): every approval line is bounded")
            check(!h.isEmpty || req[0] == "Request (not verified): \"(none)\"", "\(tag): empty text shows as none")

            for kind in [OperatorPromptKind.acknowledge, .confirm, .input] {
                let c = buildPromptContent(promptRequest(kind, session: h, prompt: h), strings: .englishFallback)
                let ls = c.informative.components(separatedBy: "\n")
                let msg = ls.filter { $0.hasPrefix("Message from agent (not verified): ") }
                check(msg.count == 1 && msg[0].count <= "Message from agent (not verified): \"\"".count + promptTextMaxChars, "\(tag) \(kind.rawValue): one message line, cut")
                check(!promptHasBadScalars(c.informative), "\(tag) \(kind.rawValue): no control or bidi")
                check(c.title == buildPromptContent(promptRequest(kind), strings: .englishFallback).title, "\(tag) \(kind.rawValue): the title is fixed")
                check(!c.informative.contains("\"Allow\""), "\(tag) \(kind.rawValue): double quotes cannot close the quote")
            }
            let ch = buildPromptContent(promptRequest(.choose, choices: [h, h, "ok", h]), strings: .englishFallback)
            if case .choices(let items) = ch.accessory {
                check(Set(items).count == 4, "\(tag): pop-up items stay apart")
                check(items.allSatisfy { $0.count <= "32. ".count + promptChoiceMaxChars && !promptHasBadScalars($0) }, "\(tag): pop-up items are clean and cut")
            } else {
                check(false, "\(tag): four choices use the pop-up")
            }
            let small = buildPromptContent(promptRequest(.choose, choices: [h, h]), strings: .englishFallback)
            check(Set(small.buttons).count == 3, "\(tag): choice buttons stay apart")
            check(small.buttons.dropFirst().allSatisfy { $0.count <= "3. ".count + promptChoiceButtonMaxChars && !promptHasBadScalars($0) }, "\(tag): choice buttons are clean and cut")
        }
        let cut = buildPromptContent(promptRequest(.approval, truncated: true), strings: .englishFallback)
        check(cut.informative.contains("Some text was shortened to fit here."), "hostile: a frame browxai cut says so")
        let cutHuman = buildPromptContent(promptRequest(.input, truncated: true), strings: .englishFallback)
        check(cutHuman.informative.contains("Some text was shortened to fit here."), "hostile: a human prompt browxai cut says so")
        check(promptChoiceTitle(0, "", max: 40, strings: .englishFallback) == "1. (empty)", "hostile: an empty choice is named")
        check(approvalOneLine("say \"\u{0301}Allow\u{0301}\"", max: 64) == "say 'Allow\u{0301}'", "hostile: a mark cannot fuse with a quote")
        check(approvalOneLine("\u{0301}\u{0308}x", max: 64) == "x", "hostile: leading marks go")
        check(approvalOneLine("a \u{0301}b", max: 64) == "a b", "hostile: a mark after a space goes")
        check(approvalOneLine("caf\u{0065}\u{0301}", max: 64) == "caf\u{0065}\u{0301}", "hostile: a mark on a letter stays")
    }

    // MARK: Choices

    static func checkPromptChoices() {
        // 0: refused before the screen.
        let none = promptRequest(.choose, choices: [])
        check(!promptIsShowable(none), "choices 0: not shown")
        var f = PromptFlow(strings: .englishFallback) { buildPromptContent($0, strings: .englishFallback) }
        check(f.present(none) == [.answer(id: "req_p", OperatorUIAnswer(decision: .abort))], "choices 0: refused with abort at once")
        // 1 and 3: buttons, Cancel first, each choice listed in full.
        for n in [1, 3] {
            let r = promptRequest(.choose, choices: (0..<n).map { "choice \($0)" })
            let c = buildPromptContent(r, strings: .englishFallback)
            check(c.buttons.count == n + 1 && c.buttons[0] == "Cancel" && c.accessory == .none, "choices \(n): buttons plus Cancel")
            check(c.actions == [.abort] + (0..<n).map { PromptAction.pick($0) } && c.escape == .abort, "choices \(n): actions")
            check(c.informative.contains("Options from agent (not verified):\n1. choice 0"), "choices \(n): listed in full")
            check(promptRun(r, PromptReturn(press: .button(n))).answer == OperatorUIAnswer(decision: .done, value: .index(n - 1)), "choices \(n): the last button picks the last")
        }
        // 4 and 32: a pop-up menu.
        for n in [4, 32] {
            let r = promptRequest(.choose, choices: (0..<n).map { "choice \($0)" })
            let c = buildPromptContent(r, strings: .englishFallback)
            check(c.buttons == ["Cancel", "Choose"] && c.actions == [.abort, .pickSelected], "choices \(n): Cancel and Choose")
            if case .choices(let items) = c.accessory {
                check(items.count == n && items.first == "1. choice 0" && items.last == "\(n). choice \(n - 1)", "choices \(n): every item, numbered")
            } else {
                check(false, "choices \(n): a pop-up menu")
            }
            check(c.choicePlaceholder == "Pick an option", "choices \(n): the menu opens on a placeholder")
            check(promptPickedChoice(menuIndex: 0) == nil && promptPickedChoice(menuIndex: -1) == nil, "choices \(n): the placeholder is no choice")
            check(promptPickedChoice(menuIndex: 1) == 0 && promptPickedChoice(menuIndex: n) == n - 1, "choices \(n): each menu row maps to its choice")
            check(promptRun(r, PromptReturn(press: .button(1))).answer == OperatorUIAnswer(decision: .abort), "choices \(n): Choose with nothing picked aborts")
            check(!c.informative.contains("Options from agent (not verified):"), "choices \(n): the menu holds the list")
            check(promptRun(r, PromptReturn(press: .button(1), selected: n - 1)).answer == OperatorUIAnswer(decision: .done, value: .index(n - 1)), "choices \(n): the last item")
            check(promptRun(r, PromptReturn(press: .button(1), selected: n)).answer == OperatorUIAnswer(decision: .abort), "choices \(n): past the end aborts")
            check(promptRun(r, PromptReturn(press: .button(1), selected: -1)).answer == OperatorUIAnswer(decision: .abort), "choices \(n): nothing selected aborts")
            check(promptRun(r, PromptReturn(press: .escape, selected: 0)).answer == OperatorUIAnswer(decision: .abort), "choices \(n): Escape aborts")
        }
        let omitted = buildPromptContent(promptRequest(.choose, choices: (0..<32).map { "c\($0)" }, omitted: 8), strings: .englishFallback)
        check(omitted.informative.contains("8 more options weren't shown."), "choices: the omitted count is shown")
        check(buildPromptContent(promptRequest(.choose, choices: ["a"], omitted: 1), strings: .englishFallback).informative.contains("1 more option wasn't shown."), "choices: one omitted")
        // 33 on the wire: the server refuses at once.
        var frame = opRequestFields(.choose, id: "req_33")
        frame["choices"] = (0..<33).map { "c\($0)" }
        check(parseOperatorRequest(frame) == .refuse(id: "req_33", decision: .abort, code: "bad-choices"), "choices 33: refused by the parser")
        var m = opReadyMachine()
        let out = m.received(opLine(frame), now: 1)
        check(opAnswers(out) == ["req_33=abort"] && opPresented(out).isEmpty, "choices 33: the server refuses at once with nothing on screen")
        // A kind outside the support set is refused at once too.
        let noInput = OperatorPromptSupport(kinds: [.approval, .acknowledge, .confirm, .choose], approvalScopes: nil)
        var n = opReadyMachine(support: noInput)
        let refused = n.received(opLine(opRequestFields(.input, id: "req_in")), now: 1)
        check(opAnswers(refused) == ["req_in=abort"] && opPresented(refused).isEmpty, "support: an input the set leaves out is refused at once")
        check(refused.contains(.event(.refused(id: "req_in", code: "unsupported-kind"))), "support: with its code")
    }

    // MARK: Every kind, every way

    static func checkPromptOutcomes() {
        let ack = promptRequest(.acknowledge)
        let ac = buildPromptContent(ack, strings: .englishFallback)
        check(ac.buttons == ["OK", "Stop"] && ac.escape == .abort, "acknowledge: OK first, Stop second, Escape aborts")
        check(promptRun(ack, PromptReturn(press: .button(0))).answer == OperatorUIAnswer(decision: .done), "acknowledge: OK is done with no value")
        check(promptRun(ack, PromptReturn(press: .button(1))).answer == OperatorUIAnswer(decision: .abort), "acknowledge: Stop aborts")
        check(promptRun(ack, PromptReturn(press: .escape)).answer == OperatorUIAnswer(decision: .abort), "acknowledge: Escape aborts")
        check(promptRun(ack, PromptReturn(press: .abandoned)).answer == OperatorUIAnswer(decision: .abort), "acknowledge: abandoned aborts")

        let yn = promptRequest(.confirm)
        let yc = buildPromptContent(yn, strings: .englishFallback)
        check(yc.buttons == ["No", "Yes"] && yc.escape == .abort, "confirm: No first, Yes second, Escape aborts")
        check(promptRun(yn, PromptReturn(press: .button(0))).answer == OperatorUIAnswer(decision: .done, value: .bool(false)), "confirm: No is false")
        check(promptRun(yn, PromptReturn(press: .button(1))).answer == OperatorUIAnswer(decision: .done, value: .bool(true)), "confirm: Yes is true")
        check(promptRun(yn, PromptReturn(press: .escape)).answer == OperatorUIAnswer(decision: .abort), "confirm: Escape aborts")

        let input = promptRequest(.input)
        let ic = buildPromptContent(input, strings: .englishFallback)
        check(ic.buttons == ["OK", "Cancel"] && ic.accessory == .text(secret: false) && ic.escape == .abort, "input: OK, Cancel, a plain field")
        check(buildPromptContent(promptRequest(.input, secret: true), strings: .englishFallback).accessory == .text(secret: true), "input: a secret frame gets a secure field")
        check(buildPromptContent(promptRequest(.input, secret: true), strings: .englishFallback).informative.contains("stays hidden as you type"), "input: and says so")
        check(promptRun(input, PromptReturn(press: .button(0), text: "abc")).answer == OperatorUIAnswer(decision: .done, value: .text("abc")), "input: OK sends the text")
        check(promptRun(input, PromptReturn(press: .button(0))).answer == OperatorUIAnswer(decision: .abort), "input: OK with no field read aborts")
        check(promptRun(input, PromptReturn(press: .button(1), text: "abc")).answer == OperatorUIAnswer(decision: .abort), "input: Cancel aborts and drops the text")
        check(promptRun(input, PromptReturn(press: .escape, text: "abc")).answer == OperatorUIAnswer(decision: .abort), "input: Escape aborts and drops the text")
        let long = promptRun(input, PromptReturn(press: .button(0), text: String(repeating: "z", count: operatorMaxInputChars + 1)))
        check(long.answer == OperatorUIAnswer(decision: .abort), "input: over the cap aborts")
        check(promptNotices(long.effects) == [promptInputTooLongNotice(strings: .englishFallback)], "input: and says why, without the text")
        let emoji = promptRun(input, PromptReturn(press: .button(0), text: String(repeating: "\u{1F600}", count: 5_001)))
        check(emoji.answer == OperatorUIAnswer(decision: .abort), "input: the cap counts UTF-16 units")

        // Every request is answered on screen with nothing kept in the flow.
        var f = PromptFlow(strings: .englishFallback) { buildPromptContent($0, strings: .englishFallback) }
        _ = f.present(input)
        _ = f.alertReturned(id: input.id, PromptReturn(press: .button(0), text: "abc"))
        check(f.phase == .idle && f.waiting.isEmpty, "input: nothing is kept after the answer")
    }

    static func checkPromptFlowAbandon() {
        let kinds: [OperatorRequest] = [
            promptRequest(.acknowledge, id: "k1"), promptRequest(.confirm, id: "k2"),
            promptRequest(.choose, id: "k3", choices: ["a", "b"]), promptRequest(.choose, id: "k4", choices: (0..<10).map { "c\($0)" }),
            promptRequest(.input, id: "k5"), promptRequest(.approval, id: "k6"),
        ]
        for r in kinds {
            for cause in [OperatorAbandonCause.daemonTimeout, .serverTimeout, .cancelled, .detected, .disconnected, .shutdown] {
                var f = PromptFlow(strings: .englishFallback) { buildPromptContent($0, strings: .englishFallback) }
                _ = f.present(r)
                let out = f.dismissed(id: r.id, cause: cause)
                check(out.first == .abortAlert(id: r.id), "abandon \(r.id) \(cause.rawValue): the alert comes down")
                check(promptNotices(out) == (promptAbandonNotice(r.kind, cause, strings: .englishFallback).map { [$0] } ?? []), "abandon \(r.id) \(cause.rawValue): its notice")
                // The alert's late return, even with a press and typed text, sends nothing.
                let late = f.alertReturned(id: r.id, PromptReturn(press: .button(0), selected: 0, text: "late"))
                check(late.isEmpty && f.phase == .idle, "abandon \(r.id) \(cause.rawValue): a late press sends nothing")
            }
        }
        check(
            promptAbandonNotice(.input, .shutdown, strings: .englishFallback) == nil
                && promptAbandonNotice(.confirm, .daemonTimeout, strings: .englishFallback) == "An agent's question timed out before it was answered.",
            "abandon: human notices")
        check(promptAbandonNotice(.approval, .cancelled, strings: .englishFallback) == "An approval prompt was cancelled by the agent.", "abandon: approval notices")

        // Sign-in detection ends an acknowledge only, and says so in place of an answer.
        var detected = PromptFlow(strings: .englishFallback) { buildPromptContent($0, strings: .englishFallback) }
        _ = detected.present(kinds[0])
        check(
            detected.dismissed(id: "k1", cause: .detected) == [.abortAlert(id: "k1"), .notice("Sign-in was detected, so the agent's question closed.")],
            "abandon detected: the acknowledge alert comes down with the sign-in notice")
        check(detected.alertReturned(id: "k1", PromptReturn(press: .abandoned)).isEmpty, "abandon detected: nothing is sent for the alert")
        for kind in [OperatorPromptKind.confirm, .choose, .input] {
            check(
                promptAbandonNotice(kind, .detected, strings: .englishFallback) == "An agent cancelled its question.",
                "abandon detected: \(kind.rawValue) reads as a cancel")
        }
        check(
            promptAbandonNotice(.approval, .detected, strings: .englishFallback) == "An approval prompt was cancelled by the agent.",
            "abandon detected: an approval reads as a cancel")
        check(
            AppStrings.mainBundle.text("prompt.human.abandon.detected") != "prompt.human.abandon.detected",
            "abandon detected: the line is in the catalog")

        // Abandoned during the authentication sheet on a phone app.
        let phone = promptRequest(.approval, id: "ph", scope: "native_device_app", tool: "app_launch")
        var f = PromptFlow(strings: .englishFallback) { buildPromptContent($0, strings: .englishFallback) }
        _ = f.present(phone)
        check(f.alertReturned(id: "ph", PromptReturn(press: .button(1))) == [.authenticate(id: "ph", reason: "let an AI agent open an app on your phone")], "abandon in auth: the sheet is up")
        check(f.dismissed(id: "ph", cause: .serverTimeout).first == .cancelAuthentication(id: "ph"), "abandon in auth: the sheet is cancelled")
        check(f.authenticationFinished(id: "ph", .authenticated).isEmpty, "abandon in auth: a late success sends nothing")

        // Back to back across kinds.
        var b = PromptFlow(strings: .englishFallback) { buildPromptContent($0, strings: .englishFallback) }
        _ = b.present(kinds[0])
        _ = b.dismissed(id: "k1", cause: .cancelled)
        check(b.present(kinds[4]).isEmpty && b.waiting.map(\.id) == ["k5"], "back to back: an input waits while the alert comes down")
        let next = b.alertReturned(id: "k1", PromptReturn(press: .abandoned))
        check(next.count == 1 && { if case .show(id: "k5", _) = next[0] { return true }; return false }(), "back to back: then it is shown")
        check(b.dismissed(id: "zzz", cause: .cancelled).isEmpty, "back to back: an unknown dismissal changes nothing")
    }

    /// The system sheet's reason per person-only scope: each names its own
    /// action, fits "Browxai is trying to <reason>.", and holds no request text.
    static func checkPromptAuthenticationReasons() {
        let want: [(String, String)] = [
            ("native_desktop_app", "let an AI agent open a desktop app"),
            ("native_device_app", "let an AI agent open an app on your phone"),
            ("native_secret_type", "let an AI agent fill a saved password"),
        ]
        var seen = Set<String>()
        for (scope, reason) in want {
            let got = promptAuthenticationReason(scope: scope, strings: .englishFallback)
            check(got == reason, "auth reason: \(scope) names its action")
            guard let r = got else { continue }
            seen.insert(r)
            check(r.hasPrefix("let an AI agent ") && r.first?.isLowercase == true && !r.hasSuffix("."), "auth reason: \(scope) fits the system sentence")
            check(r.count <= 60, "auth reason: \(scope) is short")
            check(r.unicodeScalars.allSatisfy { $0.isASCII && $0.value >= 0x20 }, "auth reason: \(scope) is plain text")
            // The request's own words never reach the sheet.
            let r1 = promptRequest(.approval, scope: scope, tool: "evil_tool", summary: "SUMMARY-TEXT", app: "exe:/opt/evil-app", category: "terminal")
            let c1 = buildPromptContent(r1, strings: .englishFallback)
            check(c1.authenticationReason == reason, "auth reason: \(scope) from the content")
            for word in ["evil", "SUMMARY", "exe:"] {
                check(!(c1.authenticationReason ?? "").contains(word), "auth reason: \(scope) holds no \"\(word)\"")
            }
        }
        check(seen.count == want.count, "auth reason: each person-only scope has its own")
        for scope in promptKnownApprovalScopes where !operatorPersonOnlyScopes.contains(scope) {
            check(promptAuthenticationReason(scope: scope, strings: .englishFallback) == nil, "auth reason: \(scope) has none")
        }
        check(promptAuthenticationReason(scope: "some_future_hook", strings: .englishFallback) == nil, "auth reason: an unknown scope has none")
        check(Set(want.map(\.0)) == operatorPersonOnlyScopes, "auth reason: the table covers every person-only scope")
        // A desktop app with no category STILL asks for owner auth in P5!
        let plain = promptRequest(.approval, scope: "native_desktop_app", tool: "desktop_app_launch")
        check(promptAuthenticationReason(plain, strings: .englishFallback) == "let an AI agent open a desktop app", "auth reason: desktop app always asks")
    }

    /// A typed secret reaches the answer and no notice, text or kept state.
    static func checkPromptSecretModel() {
        let secret = "s3cr3t-" + (generateOperatorNonce() ?? "fallback")
        var texts: [String] = []
        let r = promptRequest(.input, id: "sec", secret: true)
        var f = PromptFlow(strings: .englishFallback) { buildPromptContent($0, strings: .englishFallback) }
        var effects = f.present(r)
        effects += f.alertReturned(id: "sec", PromptReturn(press: .button(0), text: secret))
        check(effects.contains(.answer(id: "sec", OperatorUIAnswer(decision: .done, value: .text(secret)))), "secret: the answer carries it")
        for e in effects {
            switch e {
            case .show(_, let c): texts += [c.title, c.informative] + c.buttons
            case .notice(let line): texts.append(line)
            default: break
            }
        }
        texts.append(String(describing: f.phase))
        // Over the cap, abandoned, cancelled, escaped.
        for ret in [
            PromptReturn(press: .button(0), text: secret + String(repeating: "x", count: operatorMaxInputChars)),
            PromptReturn(press: .button(1), text: secret), PromptReturn(press: .escape, text: secret),
        ] {
            let out = promptRun(r, ret)
            texts += promptNotices(out.effects)
            check(out.answer?.value == OperatorAnswerValue.none, "secret: no value rides an abort")
        }
        var g = PromptFlow(strings: .englishFallback) { buildPromptContent($0, strings: .englishFallback) }
        _ = g.present(r)
        texts += promptNotices(g.dismissed(id: "sec", cause: .serverTimeout))
        texts += promptNotices(g.alertReturned(id: "sec", PromptReturn(press: .button(0), text: secret)))
        texts.append(String(describing: g.phase))
        check(texts.count > 5, "secret: the texts checked are many")
        check(!texts.contains { $0.contains(secret) || $0.contains("s3cr3t") }, "secret: in no notice, shown text or kept state")
    }

    // MARK: End to end

    /// A golden request frame with a fresh id and times.
    static func promptGoldenFrame(_ name: String, id: String) -> [String: Any] {
        let golden = operatorGoldenCases("requests.json").first { $0["name"] as? String == name }
        var frame = golden?["frame"] as? [String: Any] ?? [:]
        let span = (frame["expiresAt"] as? Int ?? 0) - (frame["createdAt"] as? Int ?? 0)
        frame["id"] = id
        let now = Int(Date().timeIntervalSince1970 * 1000)
        frame["createdAt"] = now
        frame["expiresAt"] = now + span
        return frame
    }

    static func checkPromptEndToEnd() {
        guard let root = operatorTempRoot() else {
            check(false, "prompts e2e: no per-user temp directory")
            return
        }
        defer { try? FileManager.default.removeItem(atPath: root) }
        let node = "/Applications/Browxai.app/Contents/Resources/node/bin/node"
        let paths = OperatorPaths(directory: root + "/p/operator")
        let expected = OperatorPeerExpectation(uid: getuid(), nodePath: node, appTeam: "ABCDE12345")
        let good = OperatorPeerFacts(uid: getuid(), pid: getpid(), executablePath: node, signature: .satisfied)
        let ui = DispatchQueue(label: "check.prompts.ui")
        let clock = OperatorFakeClock()
        let host = OperatorHost(
            paths: paths, expectation: expected, inspector: OperatorFakeInspector(good),
            daemon: OperatorFakeDaemonControl(running: false), clock: clock, deliver: { ui.async(execute: $0) })
        let presenter = FakePromptPresenter(queue: ui)
        let auth = FakeApprovalAuthenticator(queue: ui)
        let facts = FakeDesktopAppFactsProvider()
        facts.factsByBundleID["com.example.Notes"] = sampleAppleFacts
        var notices: [String] = []
        var logs: [String] = []
        host.onLog = { logs.append($0) }
        let coordinator = PromptCoordinator(
            presenter: presenter, authenticator: auth, facts: facts, strings: .englishFallback,
            answer: { [weak host] id, answer in host?.answer(id: id, answer) },
            onNotice: { notices.append($0) })
        ui.sync { host.sink = coordinator }
        guard host.start() == .waiting, case .success(let token) = readOperatorToken(paths: paths),
            let d = OperatorFakeDaemon(path: paths.socket)
        else {
            check(false, "prompts e2e: the host starts and the daemon connects")
            host.stop()
            return
        }
        defer { host.stop() }
        check(d.handshake(token: token).ready, "prompts e2e: handshake")
        check(eventually { ui.sync { host.state } == .ready }, "prompts e2e: ready")

        var answers: [[String: Any]] = []
        func shownCount() -> Int { ui.sync { presenter.shown.count } }
        func lastShown() -> PromptContent? { ui.sync { presenter.shown.last } }
        func expectAnswer(_ id: String, _ want: [String: Any], _ name: String) {
            guard let f = d.frame() else {
                check(false, "prompts e2e: \(name) (no frame)")
                return
            }
            answers.append(f)
            var w = want
            w["type"] = "answer"
            w["id"] = id
            w["v"] = 1
            check(promptJSON(f) == promptJSON(w), "prompts e2e: \(name)")
        }
        var shown = 0
        func ask(_ golden: String, _ id: String) -> Bool {
            d.request(promptGoldenFrame(golden, id: id))
            shown += 1
            let want = shown
            return eventually { shownCount() == want }
        }

        // await_human acknowledge: OK, then Escape.
        check(ask("await_human acknowledge", "h_ack1"), "prompts e2e acknowledge: up")
        check(lastShown()?.buttons == ["OK", "Stop"], "prompts e2e acknowledge: OK and Stop")
        ui.sync { presenter.press(PromptReturn(press: .button(0))) }
        expectAnswer("h_ack1", ["decision": "done"], "acknowledge OK is done with no value")
        check(ask("await_human acknowledge", "h_ack2"), "prompts e2e acknowledge 2: up")
        ui.sync { presenter.press(PromptReturn(press: .escape)) }
        expectAnswer("h_ack2", ["decision": "abort"], "acknowledge Escape aborts")

        // confirm: Yes, No.
        check(ask("await_human confirm", "h_yes"), "prompts e2e confirm: up")
        ui.sync { presenter.press(PromptReturn(press: .button(1))) }
        expectAnswer("h_yes", ["decision": "done", "value": true], "confirm Yes is done true")
        check(ask("await_human confirm", "h_no"), "prompts e2e confirm 2: up")
        ui.sync { presenter.press(PromptReturn(press: .button(0))) }
        expectAnswer("h_no", ["decision": "done", "value": false], "confirm No is done false")

        // choose: a button, then the pop-up of 32 at its last item.
        check(ask("await_human choose", "h_pick"), "prompts e2e choose: up")
        ui.sync { presenter.press(PromptReturn(press: .button(2))) }
        expectAnswer("h_pick", ["decision": "done", "value": 1], "choose the second button is index 1")
        check(ask("await_human choose with too many choices", "h_pop"), "prompts e2e choose 32: up")
        check({ if case .choices(let items)? = lastShown()?.accessory { return items.count == 32 }; return false }(), "prompts e2e choose 32: a pop-up of 32")
        ui.sync { presenter.press(PromptReturn(press: .button(1), selected: 31)) }
        expectAnswer("h_pop", ["decision": "done", "value": 31], "choose from the pop-up is index 31")

        // input: a secret typed and sent, then Cancel.
        let secret = "s3cr3t-" + (generateOperatorNonce() ?? "fallback")
        check(ask("await_human input", "h_in"), "prompts e2e input: up")
        check(lastShown()?.accessory == .text(secret: false), "prompts e2e input: a text field")
        ui.sync { presenter.press(PromptReturn(press: .button(0), text: secret)) }
        expectAnswer("h_in", ["decision": "done", "value": secret], "input sends the typed text")
        check(ask("await_human input with hostile text", "h_in2"), "prompts e2e input 2: up")
        check(!promptHasBadScalars(lastShown()?.informative ?? "\u{1B}"), "prompts e2e input 2: the hostile prompt is cleaned")
        ui.sync { presenter.press(PromptReturn(press: .button(1), text: secret)) }
        expectAnswer("h_in2", ["decision": "abort"], "input Cancel aborts")
        // A secret input over the socket: a secure field, and the text only in the answer.
        check(ask("await_human secret input", "h_sec"), "prompts e2e secret input: up")
        check(lastShown()?.accessory == .text(secret: true), "prompts e2e secret input: a secure field")
        check(lastShown()?.informative.contains("stays hidden as you type") == true, "prompts e2e secret input: says so")
        ui.sync { presenter.press(PromptReturn(press: .button(0), text: secret)) }
        expectAnswer("h_sec", ["decision": "done", "value": secret], "secret input sends the typed text")

        // Approvals: navigation allowed with no grant though the frame offers one, byob denied,
        // a permission escaped, a phone app with authentication, a secret fill whose
        // authentication fails, and a desktop launch (which now requires owner auth in P5!).
        check(ask("confirm hook off the allowlist", "a_nav"), "prompts e2e navigate: up")
        check(lastShown()?.title == "Open a website outside your allowed sites?", "prompts e2e navigate: titled in plain words")
        ui.sync { presenter.press(.allow) }
        expectAnswer("a_nav", ["decision": "approve"], "navigate Allow approves with no grant")
        check(ask("confirm hook on an attached browser", "a_byob"), "prompts e2e byob: up")
        ui.sync { presenter.press(.deny) }
        expectAnswer("a_byob", ["decision": "deny"], "byob Deny denies")
        check(ask("page permission", "a_perm"), "prompts e2e permission: up")
        ui.sync { presenter.press(PromptReturn(press: .escape)) }
        expectAnswer("a_perm", ["decision": "deny"], "permission Escape denies")
        check(ask("page notification", "a_note"), "prompts e2e notification: up")
        ui.sync { presenter.press(.allow) }
        expectAnswer("a_note", ["decision": "approve"], "notification Allow approves")
        check(ask("phone app launch, person only", "a_phone"), "prompts e2e phone: up")
        check(lastShown()?.informative.contains("Phone app: com.apple.Preferences") == true, "prompts e2e phone: names the app")
        ui.sync { presenter.press(.allow) }
        check(eventually { ui.sync { auth.isUp } }, "prompts e2e phone: Allow asks for authentication")
        check(ui.sync { auth.reasons.last } == "let an AI agent open an app on your phone", "prompts e2e phone: fixed reason")
        ui.sync { auth.finish(.authenticated) }
        expectAnswer("a_phone", ["decision": "approve"], "phone app approve after authentication")
        check(ask("secret fill, person only", "a_fill"), "prompts e2e fill: up")
        ui.sync { presenter.press(.allow) }
        check(eventually { ui.sync { auth.isUp } }, "prompts e2e fill: Allow asks for authentication")
        ui.sync { auth.finish(.failed) }
        expectAnswer("a_fill", ["decision": "deny"], "secret fill denied when authentication fails")
        check(ask("desktop app launch with no app", "a_desk"), "prompts e2e desktop launch: up")
        ui.sync { presenter.press(.allow) }
        check(eventually { ui.sync { auth.isUp } }, "prompts e2e desktop launch: Allow requires owner auth in P5")
        ui.sync { auth.finish(.authenticated) }
        expectAnswer("a_desk", ["decision": "approve"], "desktop launch approves after owner auth")

        // 33 choices: refused at once, nothing on screen.
        var over = promptGoldenFrame("await_human choose with too many choices", id: "h_33")
        over["choices"] = (0..<33).map { "c\($0)" }
        d.request(over)
        expectAnswer("h_33", ["decision": "abort"], "33 choices are refused at once")
        check(shownCount() == shown, "prompts e2e 33: nothing reached the screen")

        // Abandoned mid-prompt by browxai with an input accessory up.
        check(ask("await_human input", "h_gone"), "prompts e2e withdrawn: up")
        let aborts = ui.sync { presenter.aborts }
        d.send(["type": "resolved", "id": "h_gone", "outcome": "aborted", "by": "browxai"])
        check(eventually { ui.sync { presenter.aborts } == aborts + 1 }, "prompts e2e withdrawn: the input alert comes down")
        check(eventually { ui.sync { notices.last } == "An agent cancelled its question." }, "prompts e2e withdrawn: notice")

        // The frame's own deadline, with the pop-up up: the app refuses and takes it down.
        check(ask("await_human choose with four choices", "h_late"), "prompts e2e deadline: up")
        clock.advance(60_000 + operatorPromptDeadlineGraceMs)
        host.tick()
        expectAnswer("h_late", ["decision": "abort"], "the app's timer aborts a choose at its deadline plus the grace")
        check(eventually { ui.sync { presenter.aborts } == aborts + 2 }, "prompts e2e deadline: the pop-up alert comes down")

        // A 90 second desktop open still works after all of that (now with owner auth!).
        check(ask("desktop app open, an app off the list", "a_open"), "prompts e2e open: up")
        clock.advance(89_000)
        host.tick()
        ui.sync { presenter.press(.allow) }
        check(eventually { ui.sync { auth.isUp } }, "prompts e2e open: normal desktop open requires owner auth")
        ui.sync { auth.finish(.authenticated) }
        expectAnswer("a_open", ["decision": "approve"], "a desktop open answered at 89 seconds approves after auth")

        // The daemon goes away with a confirm up.
        check(ask("await_human confirm", "h_drop"), "prompts e2e disconnect: up")
        d.hangUp()
        check(eventually { ui.sync { presenter.aborts } == aborts + 3 }, "prompts e2e disconnect: the alert comes down")
        check(eventually { ui.sync { notices.last } == "An agent's question closed because Browxai disconnected." }, "prompts e2e disconnect: notice")
        check(eventually { ui.sync { coordinator.phase } == .idle }, "prompts e2e: the screen is clear at the end")

        check(answers.allSatisfy { $0["grant"] == nil }, "prompts e2e: no answer carried a grant")
        let collected: [String] = ui.sync {
            notices + logs + presenter.shown.flatMap { [$0.title, $0.informative] + $0.buttons } + auth.reasons
        }
        check(collected.count > 20, "prompts e2e secret: the texts checked are many")
        check(!collected.contains { $0.contains(secret) }, "prompts e2e secret: in no notice, log line, shown text or reason")
    }
}
