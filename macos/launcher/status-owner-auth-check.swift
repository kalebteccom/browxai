// Local self-check for the registry-driven settings gate and owner authentication
// (status-owner-auth-model.swift), part of status-model-check.swift. Not compiled
// into Browxai.app and not run in CI. A fake authenticator stands in for
// LAContext, so nothing here asks a person.

import Darwin
import Foundation

/// Records each request and answers with a scripted result, at once or when told to.
final class FakeOwnerAuthenticator: OwnerAuthenticator {
    var result: OwnerAuthenticationResult
    var deferred: Bool
    /// Answer twice, to show the gate takes the first answer only.
    var answerTwice = false
    /// Runs when the gate asks, before the answer.
    var onAsk: (() -> Void)?
    private(set) var reasons: [String] = []
    private var pending: ((OwnerAuthenticationResult) -> Void)?

    init(_ result: OwnerAuthenticationResult, deferred: Bool = false) {
        self.result = result
        self.deferred = deferred
    }

    func authenticate(reason: String, completion: @escaping (OwnerAuthenticationResult) -> Void) {
        reasons.append(reason)
        onAsk?()
        if deferred {
            pending = completion
            return
        }
        completion(result)
        if answerTwice { completion(.authenticated) }
    }

    func answer() {
        pending?(result)
        pending = nil
    }
}

extension StatusModelCheck {
    static func checkOwnerAuthentication() {
        checkOwnerAuthReason()
        checkOwnerAuthNeeds()
        checkSettingsGateGoldens()
        checkOwnerAuthSheets()
        checkOwnerAuthGate()
        checkOwnerAuthWrites()
    }

    static func checkOwnerAuthReason() {
        for name in ["self-approval", "human-gate-override"] {
            let reason = ownerAuthenticationReason([name])
            check(reason == "turn on \(name) in its settings file", "auth reason: \(name) named plainly, got \(reason)")
            // macOS prints "Browxai is trying to <reason>.", so: a lowercase verb
            // phrase, no closing full stop, short, and no claim or pressure.
            check(reason.first?.isLowercase == true && !reason.hasSuffix(".") && reason.count <= 80, "auth reason: \(name) fits the system sentence")
            let lowered = reason.lowercased()
            for word in ["secure", "security", "verify", "required", "must", "please", "!", "\u{2013}", "\u{2014}", "apple", "touch id", "password", "browxai"] {
                check(!lowered.contains(word), "auth reason: \(name) has no \"\(word)\"")
            }
        }
        check(ownerAuthenticationReason(["self-approval", "human-gate-override"]) == "turn on self-approval and human-gate-override in its settings file", "auth reason: two names")

        check(ownerAuthenticationRefusal(.authenticated, names: ["self-approval"]) == nil, "auth line: none on success")
        check(ownerAuthenticationRefusal(.cancelled, names: ["self-approval"]) == "Authentication was cancelled, so self-approval stays off. Nothing was changed.", "auth line: cancelled")
        check(ownerAuthenticationRefusal(.failed, names: ["human-gate-override"]) == "Authentication did not succeed, so human-gate-override stays off. Nothing was changed.", "auth line: failed")
        check(ownerAuthenticationRefusal(.unavailable, names: ["self-approval"]) == "This Mac could not ask for Touch ID or your login password, so self-approval stays off. Nothing was changed.", "auth line: unavailable")
        check(ownerAuthenticationRefusal(.failed, names: ["self-approval", "human-gate-override"])?.contains("self-approval and human-gate-override stay off") == true, "auth line: two names")
        for result in [OwnerAuthenticationResult.cancelled, .failed, .unavailable] {
            let line = ownerAuthenticationRefusal(result, names: ["self-approval"]) ?? ""
            check(line.hasSuffix("Nothing was changed.") && !line.contains("\u{2014}"), "auth line: \(result) says nothing changed")
        }
    }

    static func checkOwnerAuthNeeds() {
        let none = Data(#"{"version":1,"capabilities":["read"]}"#.utf8)
        let withGate = Data(#"{"version":1,"capabilities":["read","self-approval"]}"#.utf8)
        func decision(_ caps: [String]?, _ expected: Data?) -> SettingsGateDecision {
            evaluateSettingsWriteGate(
                after: DaemonSettings(capabilities: caps, desktopApps: nil, desktopApp: nil), expected: expected)
        }
        check(decision(["read", "self-approval"], none).gate == .owner && decision(["read", "self-approval"], none).ownerCapabilityNames == ["self-approval"], "auth needs: turning self-approval on")
        check(decision(["read", "self-approval"], nil).gate == .owner && decision(["read", "self-approval"], nil).ownerCapabilityNames == ["self-approval"], "auth needs: on into a new file")
        check(decision(["read", "self-approval"], Data("{".utf8)).gate == .owner && decision(["read", "self-approval"], Data("{".utf8)).ownerCapabilityNames == ["self-approval"], "auth needs: an unreadable old file counts as defaults")
        check(decision(["read", "self-approval"], withGate).gate == .none, "auth needs: already on")
        check(decision(["read"], withGate).gate == .none, "auth needs: turning it off")
        check(decision(["read", "eval", "self-approval"], withGate).gate == .sheet && !decision(["read", "eval", "self-approval"], withGate).needsOwnerAuthentication, "auth needs: another switch with self-approval kept needs sheet only")
        check(decision(["read", "self-approval", "human-gate-override"], withGate).gate == .owner && decision(["read", "self-approval", "human-gate-override"], withGate).ownerCapabilityNames == ["human-gate-override"], "auth needs: only the new one")
        check(decision(nil, withGate).gate == .sheet && !decision(nil, withGate).needsOwnerAuthentication, "auth needs: resetting narrowed capabilities back to default widens with sheet only")
        check(decision(["read", "native-desktop"], none).gate == .sheet && !decision(["read", "native-desktop"], none).needsOwnerAuthentication, "auth needs: native-desktop needs sheet, not owner")

        // Replacing RFC 0020 section 10.3 tree rule via the registry gate.
        let withApp = Data(#"{"version":2,"desktopAlwaysAllow":[{"id":"company.thebrowser.Browser","added":"2026-12-08T10:00:00Z","via":"settings"}]}"#.utf8)
        let withTree = DaemonSettings(
            version: daemonSettingsVersionV2,
            axTreeApps: ["company.thebrowser.Browser"],
            desktopAlwaysAllow: [DesktopAlwaysAllowEntry(id: "company.thebrowser.Browser", added: "2026-12-08T10:00:00Z", via: .settings)])
        let treeOn = evaluateSettingsWriteGate(after: withTree, expected: withApp)
        check(treeOn.gate == .owner && treeOn.wideningChanges.map(\.id) == ["desktop.axTreeApps"], "auth needs: turning on axTreeApps requires owner auth")
        let treeData = (try? encodeDaemonSettings(withTree).get()) ?? Data()
        let treeOff = evaluateSettingsWriteGate(
            after: DaemonSettings(
                version: daemonSettingsVersionV2,
                axTreeApps: [],
                desktopAlwaysAllow: [DesktopAlwaysAllowEntry(id: "company.thebrowser.Browser", added: "2026-12-08T10:00:00Z", via: .settings)]),
            expected: treeData)
        check(treeOff.gate == .none, "auth needs: turning off axTreeApps narrows with no gate")

        // Hand-constructed invalid DaemonSettings fails closed to owner + invalidCode.
        let unknownKey = DaemonSettings(
            version: daemonSettingsVersionV2,
            settings: ["unknown.bogus": .bool(true)])
        let unknownDecision = evaluateSettingsWriteGate(after: unknownKey, expected: nil)
        check(unknownDecision.gate == .owner && unknownDecision.invalidCode == "unknown-key", "auth needs: unknown setting fails closed")

        let hardLineKey = DaemonSettings(
            version: daemonSettingsVersionV2,
            settings: ["advanced.configReadonly": .bool(false)])
        let hardLineDecision = evaluateSettingsWriteGate(after: hardLineKey, expected: nil)
        check(hardLineDecision.gate == .owner && hardLineDecision.invalidCode == "hard-line-key", "auth needs: hard-line setting fails closed")

        let ceiling = ["read", "navigation", "action", "human", "self-approval"]
        check(humanGateCapabilitiesReleased(ceiling: ceiling, saved: Data(#"{"user":{"capabilities":["read"]}}"#.utf8)) == ["self-approval"], "auth needs: removing a saved list releases a human-gate capability")
        check(humanGateCapabilitiesReleased(ceiling: ceiling, saved: Data(#"{"user":{"capabilities":["read","self-approval"]}}"#.utf8)).isEmpty, "auth needs: the saved list already holds it")
        check(humanGateCapabilitiesReleased(ceiling: ceiling, saved: Data(#"{"user":{"capabilities":["read"]},"project":{"capabilities":["read"]}}"#.utf8)).isEmpty, "auth needs: a project list wins, so nothing is released")
        check(humanGateCapabilitiesReleased(ceiling: ["read", "eval"], saved: Data(#"{"user":{"capabilities":["read"]}}"#.utf8)).isEmpty, "auth needs: no human-gate name in the ceiling")
    }

    /// Run every case from the shared TS+Swift golden file `test/fixtures/app-settings/settings-gate.json`.
    static func checkSettingsGateGoldens() {
        let doc = golden("settings-gate.json")
        check(doc["version"] as? Int == 1, "s4 gate golden: version is 1")
        let cases = doc["cases"] as? [[String: Any]] ?? []
        check(cases.count >= 50, "s4 gate golden: at least 50 cases populated, got \(cases.count)")

        let bannedWords = ["secure", "security", "verify", "required", "must", "please", "!", "\u{2013}", "\u{2014}", "apple", "touch id", "password", "browxai"]

        for c in cases {
            let name = c["name"] as? String ?? "?"
            let beforeText = c["before"] as? String
            let afterText = c["after"] as? String ?? ""
            let expectedGateRaw = c["expectedGate"] as? String ?? ""
            let expectedIds = c["expectedWideningIds"] as? [String] ?? []
            let expectedInvalid = c["expectedInvalid"] as? Bool ?? false
            let expectedReason = c["expectedReason"] as? String

            let decision = evaluateSettingsBytesGate(
                beforeData: beforeText.map { Data($0.utf8) },
                afterData: Data(afterText.utf8))

            check(
                decision.gate.rawValue == expectedGateRaw,
                "s4 gate golden: \(name) gate got \(decision.gate.rawValue), expected \(expectedGateRaw)")
            check(
                decision.wideningChanges.map(\.id) == expectedIds,
                "s4 gate golden: \(name) widening ids got \(decision.wideningChanges.map(\.id)), expected \(expectedIds)")
            check(
                (decision.invalidCode != nil) == expectedInvalid,
                "s4 gate golden: \(name) invalid got \(decision.invalidCode ?? "nil"), expected \(expectedInvalid)")

            if decision.needsOwnerAuthentication {
                let reason = settingsOwnerAuthenticationReason(decision)
                check(
                    reason == expectedReason,
                    "s4 gate golden: \(name) reason got '\(reason)', expected '\(expectedReason ?? "nil")'")
                check(
                    reason.first?.isLowercase == true && !reason.hasSuffix(".") && reason.count <= 80,
                    "s4 gate golden: \(name) reason fits macOS sentence: '\(reason)'")
                let lower = reason.lowercased()
                for word in bannedWords {
                    check(!lower.contains(word), "s4 gate golden: \(name) reason has no \"\(word)\"")
                }
            } else {
                check(expectedReason == nil, "s4 gate golden: \(name) non-owner gate expects nil reason")
            }
        }
    }

    static func checkOwnerAuthSheets() {
        // Turning one on: offered, warns, risk copy, and the sheet says what comes next.
        let fileSettings = #"{"version":1,"capabilities":["read","navigation","action","human"]}"#
        guard let on = prepared(prepareCapabilityChange(.toggle("self-approval", on: true), files: paneFiles(settings: fileSettings), home: paneHome)) else {
            check(false, "auth sheet: self-approval turn on prepared")
            return
        }
        check(on.write == .turnOn(
            "self-approval", savedList: .keep(workspace: paneHome + "/.browxai", shown: .absent),
            settings: DaemonSettings(capabilities: ["read", "navigation", "action", "human", "self-approval"], desktopApps: nil, desktopApp: nil),
            expected: Data(fileSettings.utf8)), "auth sheet: writes the ceiling plus self-approval with the bytes it showed")
        check(on.warns && on.confirmation.title == "Turn on self-approval?" && on.confirmation.confirmLabel == "Turn on and restart", "auth sheet: title, label and warning style")
        check(on.confirmation.paragraphs.first == capabilityWarningText["self-approval"] && on.confirmation.paragraphs.contains(capabilityTierCopy(.humanGate) ?? "?"), "auth sheet: warning text and tier copy")
        check(on.confirmation.paragraphs.last == "After you confirm, macOS asks for Touch ID, your Apple Watch or your login password. Browxai saves nothing unless that succeeds.", "auth sheet: names the authentication step last")
        check(evaluateCapabilityWriteGate(on.write).ownerCapabilityNames == ["self-approval"], "auth sheet: the write needs authentication")
        check(on.confirmation.paragraphs.allSatisfy { !$0.contains("\u{2014}") && !$0.contains("rather than") && !$0.contains("not just") }, "auth sheet: copy rules")

        let hgo = prepared(prepareCapabilityChange(.toggle("human-gate-override", on: true), files: paneFiles(), home: paneHome))
        check(hgo.map { evaluateCapabilityWriteGate($0.write).ownerCapabilityNames } == ["human-gate-override"] && hgo?.warns == true, "auth sheet: human-gate-override into a new file needs authentication")

        // Turning one off: standard sheet, no authentication.
        let gateFile = #"{"version":1,"capabilities":["read","self-approval"]}"#
        guard let off = prepared(prepareCapabilityChange(.toggle("self-approval", on: false), files: paneFiles(settings: gateFile), home: paneHome)) else {
            check(false, "auth sheet: self-approval turn off prepared")
            return
        }
        check(settingsWrite(off)?.capabilities == ["read"] && !off.warns && off.confirmation.title == "Turn off self-approval?", "auth sheet: turn off writes the rest")
        check(!evaluateCapabilityWriteGate(off.write).needsOwnerAuthentication && !off.confirmation.paragraphs.contains { $0.contains("Touch ID") }, "auth sheet: turning it off needs no authentication")

        // Another switch keeps an authenticated human-gate name without asking again.
        let other = prepared(prepareCapabilityChange(.toggle("eval", on: true), files: paneFiles(settings: gateFile), home: paneHome))
        check(settingsWrite(other)?.capabilities == ["read", "eval", "self-approval"], "auth sheet: another switch keeps self-approval")
        check(other.map { evaluateCapabilityWriteGate($0.write).gate == .sheet } == true && other?.confirmation.paragraphs.contains { $0.contains("Touch ID") } == false, "auth sheet: and needs sheet only, not owner authentication")

        // Adding a desktop app widens desktop.apps (RFC 0025 section 3.3: gate owner);
        // removing one or changing the default needs no owner authentication.
        let addApp = prepared(prepareCapabilityChange(.addDesktopApp("com.example.A", name: nil, makeDefault: false), files: paneFiles(settings: gateFile), home: paneHome))
        check(addApp.map { evaluateCapabilityWriteGate($0.write).gate == .owner } == true, "auth sheet: adding a desktop app requires owner authentication")
        check(addApp?.confirmation.paragraphs.last?.hasPrefix("After you confirm, macOS asks for Touch ID") == true, "auth sheet: adding a desktop app notes owner authentication")
        let withApps = #"{"version":1,"capabilities":["read","self-approval"],"desktopApps":["com.example.A","com.example.B"],"desktopApp":"com.example.A"}"#
        let rmApp = prepared(prepareCapabilityChange(.removeDesktopApp("com.example.B"), files: paneFiles(settings: withApps), home: paneHome))
        check(rmApp.map { evaluateCapabilityWriteGate($0.write).gate == .none } == true && rmApp?.confirmation.paragraphs.contains { $0.contains("Touch ID") } == false, "auth sheet: removing a desktop app narrows with no owner auth")
        let defaultApp = prepared(prepareCapabilityChange(.makeDefaultDesktopApp("com.example.B"), files: paneFiles(settings: withApps), home: paneHome))
        check(defaultApp.map { evaluateCapabilityWriteGate($0.write).gate == .none } == true && defaultApp?.confirmation.paragraphs.contains { $0.contains("Touch ID") } == false, "auth sheet: changing default desktop app needs no owner auth")

        // Removing a saved list that held a human-gate capability off asks too.
        let release = prepared(prepareCapabilityChange(.removeSavedList, files: paneFiles(settings: gateFile, config: #"{"user":{"capabilities":["read"]}}"#), home: paneHome))
        check(release.map { evaluateCapabilityWriteGate($0.write).ownerCapabilityNames } == ["self-approval"] && release?.warns == true, "auth sheet: a saved list removal that releases self-approval needs authentication")
        check(release?.confirmation.paragraphs.last?.hasPrefix("After you confirm, macOS asks for Touch ID") == true, "auth sheet: and says so")
        let plain = prepared(prepareCapabilityChange(.removeSavedList, files: paneFiles(config: #"{"user":{"capabilities":["read"]}}"#), home: paneHome))
        check(plain.map { !evaluateCapabilityWriteGate($0.write).needsOwnerAuthentication && !$0.warns } == true, "auth sheet: a plain saved list removal needs none")

        // A needs-setup capability stays unoffered.
        check(refusal(prepareCapabilityChange(.toggle("live-view", on: true), files: paneFiles(settings: gateFile), home: paneHome)) == "live-view is set in the environment only. Browxai does not change it from this window. Nothing was changed.", "auth sheet: live-view refused")
    }

    /// The order: sheet, then authentication, then the write, which runs only on `.proceed`.
    static func checkOwnerAuthGate() {
        let gateOn = prepared(prepareCapabilityChange(.toggle("self-approval", on: true), files: paneFiles(), home: paneHome))
        let gateOff = prepared(prepareCapabilityChange(.toggle("self-approval", on: false), files: paneFiles(settings: #"{"version":1,"capabilities":["read","self-approval"]}"#), home: paneHome))
        let plainOn = prepared(prepareCapabilityChange(.toggle("eval", on: true), files: paneFiles(), home: paneHome))
        guard let on = gateOn, let off = gateOff, let plain = plainOn else {
            check(false, "auth gate: changes prepared")
            return
        }

        func run(
            _ p: PreparedCapabilityChange, confirm: Bool, auth: FakeOwnerAuthenticator
        ) -> (steps: [String], outcome: CapabilityChangeGateOutcome?, writes: Int) {
            var steps: [String] = []
            var outcome: CapabilityChangeGateOutcome?
            var writes = 0
            auth.onAsk = { steps.append("auth") }
            runCapabilityChangeGate(
                p, confirm: { _ in steps.append("confirm"); return confirm }, authenticator: auth,
                authenticating: { steps.append("authenticating") }
            ) { o in
                steps.append("done")
                outcome = o
                if case .proceed = o { writes += 1 }
            }
            return (steps, outcome, writes)
        }

        let ok = FakeOwnerAuthenticator(.authenticated)
        let r1 = run(on, confirm: true, auth: ok)
        check(r1.steps == ["confirm", "authenticating", "auth", "done"] && r1.outcome == .proceed(authenticated: true) && r1.writes == 1, "auth gate: ON confirms, then authenticates, then writes, got \(r1.steps)")
        check(ok.reasons == ["turn on self-approval in its settings file"], "auth gate: the reason the sheet shows")

        for result in [OwnerAuthenticationResult.cancelled, .failed, .unavailable] {
            let auth = FakeOwnerAuthenticator(result)
            let r = run(on, confirm: true, auth: auth)
            check(r.writes == 0 && r.outcome == .refused(ownerAuthenticationRefusal(result, names: ["self-approval"]) ?? "?"), "auth gate: \(result) writes nothing and says why")
        }

        let never = FakeOwnerAuthenticator(.authenticated)
        let r2 = run(on, confirm: false, auth: never)
        check(r2.outcome == .cancelled && r2.writes == 0 && never.reasons.isEmpty, "auth gate: a cancelled sheet never asks for authentication")

        let offAuth = FakeOwnerAuthenticator(.failed)
        let r3 = run(off, confirm: true, auth: offAuth)
        check(r3.outcome == .proceed(authenticated: false) && r3.writes == 1 && offAuth.reasons.isEmpty && !r3.steps.contains("authenticating"), "auth gate: OFF skips authentication")
        let plainAuth = FakeOwnerAuthenticator(.failed)
        let r4 = run(plain, confirm: true, auth: plainAuth)
        check(r4.outcome == .proceed(authenticated: false) && plainAuth.reasons.isEmpty, "auth gate: a non-human-gate switch skips authentication")
        check(run(plain, confirm: false, auth: FakeOwnerAuthenticator(.authenticated)).outcome == .cancelled, "auth gate: a cancelled sheet on any switch writes nothing")

        // Nothing is decided until the system sheet answers.
        let slow = FakeOwnerAuthenticator(.authenticated, deferred: true)
        var slowOutcome: CapabilityChangeGateOutcome?
        runCapabilityChangeGate(on, confirm: { _ in true }, authenticator: slow) { slowOutcome = $0 }
        check(slowOutcome == nil && slow.reasons.count == 1, "auth gate: waits for the answer")
        slow.answer()
        check(slowOutcome == .proceed(authenticated: true), "auth gate: proceeds on the answer")

        // A second answer is ignored.
        let twice = FakeOwnerAuthenticator(.cancelled)
        twice.answerTwice = true
        var answers: [CapabilityChangeGateOutcome] = []
        runCapabilityChangeGate(on, confirm: { _ in true }, authenticator: twice) { answers.append($0) }
        check(answers.count == 1 && answers.first.map { if case .refused = $0 { return true } else { return false } } == true, "auth gate: the first answer counts, a later success does not write")

        // A prepared change built by hand still asks: the need comes from the write.
        let handBuilt = PreparedCapabilityChange(
            confirmation: CapabilityConfirmation(title: "x", paragraphs: [], confirmLabel: "OK", cancelLabel: "Cancel"),
            write: .settingsFile(DaemonSettings(capabilities: ["read", "human-gate-override"], desktopApps: nil, desktopApp: nil), expected: nil),
            warns: false)
        let handAuth = FakeOwnerAuthenticator(.cancelled)
        check(run(handBuilt, confirm: true, auth: handAuth).writes == 0 && handAuth.reasons == ["turn on human-gate-override in its settings file"], "auth gate: a hand-built change cannot skip authentication")

        // A hand-built v2 widening write (e.g. tools.plugins) asks with the pane reason.
        let pluginWrite = PreparedCapabilityChange(
            confirmation: CapabilityConfirmation(title: "x", paragraphs: [], confirmLabel: "OK", cancelLabel: "Cancel"),
            write: .settingsFile(DaemonSettings(version: daemonSettingsVersionV2, settings: ["tools.plugins": .stringList(["acme-audit"])]), expected: nil),
            warns: true)
        let pluginAuth = FakeOwnerAuthenticator(.cancelled)
        let pr = run(pluginWrite, confirm: true, auth: pluginAuth)
        check(pr.writes == 0 && pr.outcome == .refused("Authentication was cancelled. Nothing was changed.") && pluginAuth.reasons == ["change Tools in its settings file"], "auth gate: v2 owner-gated setting authenticates with pane reason")

        // A hand-built invalid/unknown setting write refuses fail-closed before confirmation or auth.
        let bogusWrite = PreparedCapabilityChange(
            confirmation: CapabilityConfirmation(title: "x", paragraphs: [], confirmLabel: "OK", cancelLabel: "Cancel"),
            write: .settingsFile(DaemonSettings(version: daemonSettingsVersionV2, settings: ["unknown.bogus": .bool(true)]), expected: nil),
            warns: false)
        let bogusAuth = FakeOwnerAuthenticator(.authenticated)
        let br = run(bogusWrite, confirm: true, auth: bogusAuth)
        check(br.writes == 0 && br.outcome == .refused("The Browxai settings change is not valid. Nothing was changed.") && bogusAuth.reasons.isEmpty, "auth gate: invalid/unknown setting fails closed before writing")
    }

    /// The gate and the real writer together, against a throwaway home.
    static func checkOwnerAuthWrites() {
        let fm = FileManager.default
        guard let home = makeTempHome("owner-auth") else {
            check(false, "auth write: temp home")
            return
        }
        defer { try? fm.removeItem(atPath: home) }
        try? fm.createDirectory(atPath: home + "/Library/Application Support", withIntermediateDirectories: true)
        chmod(home, 0o700)
        let t0 = Date(timeIntervalSince1970: 1_800_000_000)
        let path = daemonSettingsPath(home: home)
        let start = DaemonSettings(capabilities: ["read", "navigation", "action", "human"], desktopApps: nil, desktopApp: nil)
        check(writeDaemonSettings(start, expected: nil, home: home, now: t0) == .written(hadBackup: false), "auth write: seed file")
        let seeded = fm.contents(atPath: path)

        func attempt(_ request: CapabilityChangeRequest, _ result: OwnerAuthenticationResult) -> SettingsWriteResult? {
            let files = readCapabilityPaneFiles(environment: [:], home: home, live: .stopped)
            guard let p = prepared(prepareCapabilityChange(request, files: files, home: home)) else { return nil }
            var written: SettingsWriteResult?
            runCapabilityChangeGate(p, confirm: { _ in true }, authenticator: FakeOwnerAuthenticator(result)) { outcome in
                if case .proceed = outcome { written = performCapabilityPaneWrite(p.write, home: home, now: t0) }
            }
            return written
        }

        for result in [OwnerAuthenticationResult.cancelled, .failed, .unavailable] {
            check(attempt(.toggle("self-approval", on: true), result) == nil, "auth write: \(result) reaches no writer")
            check(fm.contents(atPath: path) == seeded, "auth write: \(result) leaves the file byte for byte")
        }
        check(attempt(.toggle("self-approval", on: true), .authenticated) == .written(hadBackup: true), "auth write: authenticated ON writes")
        check(readDaemonSettings(home: home) == .valid(DaemonSettings(capabilities: ["read", "navigation", "action", "human", "self-approval"], desktopApps: nil, desktopApp: nil)), "auth write: the file holds self-approval")
        check(daemonSettingsHandoff(readDaemonSettings(home: home)) == .apply(DaemonSettings(capabilities: ["read", "navigation", "action", "human", "self-approval"], desktopApps: nil, desktopApp: nil)), "auth write: the launcher hands it to the daemon")
        check(attempt(.toggle("self-approval", on: false), .failed) == .written(hadBackup: true), "auth write: OFF writes without authentication")
        check(readDaemonSettings(home: home) == .valid(start), "auth write: the file is back to the defaults")

        // A capability the pane does not offer cannot be written, by the pane or by
        // a write built by hand.
        let before = fm.contents(atPath: path)
        check(attempt(.toggle("operator-channel", on: true), .authenticated) == nil, "auth write: operator-channel is never prepared")
        let forced = performCapabilityPaneWrite(.settingsFile(DaemonSettings(capabilities: ["read", "live-view"], desktopApps: nil, desktopApp: nil), expected: before), home: home, now: t0)
        check(forced == .refused("live-view is set in the environment only, never in the Browxai settings file. Nothing was changed."), "auth write: the writer refuses live-view, got \(forced)")
        check(fm.contents(atPath: path) == before, "auth write: the file is unchanged after the refusal")
    }
}
