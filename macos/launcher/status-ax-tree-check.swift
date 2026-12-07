// Local self-check for the web accessibility tree journal
// (macos/desktop-helper/ax-tree-journal.swift) and the password field rule
// (macos/desktop-helper/ax-secure-model.swift), part of status-model-check.swift.
// Not compiled into Browxai.app or the helper and not run in CI. The journal
// file checks write only inside a fresh 0700 temp directory.

import Darwin
import Foundation

extension StatusModelCheck {
    static let axTreeRepoRoot: URL = {
        let here = URL(fileURLWithPath: #filePath)
        return here.deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    }()

    static func checkAxTree() {
        checkAxSecureRule()
        checkAxSecureSources()
        checkAxTreeRules()
        checkAxTreeJournalFile()
    }

    // MARK: - Password fields

    static func checkAxSecureRule() {
        check(axLooksSecure(AxSecureMarkers(role: "AXTextField", subrole: "AXSecureTextField")), "secure: the secure subrole")
        check(axLooksSecure(AxSecureMarkers(subrole: "AXSecureTextField")), "secure: the subrole alone, whatever the role")
        check(
            axLooksSecure(AxSecureMarkers(role: "AXTextField", roleDescription: "secure text field")),
            "secure: a secure text field role description")
        check(
            axLooksSecure(AxSecureMarkers(role: "AXGroup", roleDescription: "Password")),
            "secure: a role description that says password, whatever the role")
        // A Chromium password input with the web tree on and no secure subrole
        // (spike X1 failing): any marker on a text field is enough.
        let chromium = AxSecureMarkers(role: "AXTextField", subrole: nil, roleDescription: "text field")
        var withDom = chromium
        withDom.domIdentifier = "login-password"
        check(axLooksSecure(withDom), "secure: a Chromium text field whose DOM id says password")
        var withId = chromium
        withId.identifier = "userPasswd"
        check(axLooksSecure(withId), "secure: an identifier with passwd")
        var withPlaceholder = chromium
        withPlaceholder.placeholder = "Enter PASSCODE"
        check(axLooksSecure(withPlaceholder), "secure: a placeholder with passcode, any case")
        var withTitle = chromium
        withTitle.title = "Password"
        check(axLooksSecure(withTitle), "secure: a label that says password")
        var withDescription = chromium
        withDescription.description = "pwd"
        check(axLooksSecure(withDescription), "secure: a description with pwd")
        for role in ["AXTextArea", "AXComboBox"] {
            var other = withTitle
            other.role = role
            check(axLooksSecure(other), "secure: the marker rule covers \(role)")
        }
        check(!axLooksSecure(chromium), "secure: a plain text field is not secure")
        check(
            !axLooksSecure(AxSecureMarkers(role: "AXButton", title: "Forgot password?")),
            "secure: a button that names a password stays readable")
        check(
            !axLooksSecure(AxSecureMarkers(role: "AXStaticText", description: "password rules")),
            "secure: static text that names a password stays readable")
        check(!axLooksSecure(AxSecureMarkers()), "secure: no attributes is not secure")
        check(!axLooksSecure(AxSecureMarkers(role: "AXTextField", title: "")), "secure: an empty label is no marker")

        // The walker's one value read: never for a secure element.
        for secure in [true, false] {
            var asked = false
            let shown = axNodeValue(secure: secure) {
                asked = true
                return "hunter2"
            }
            if secure {
                check(!asked && shown == "<secure>", "secure: a secure element's value is never read and shows <secure>")
            } else {
                check(asked && shown == "hunter2", "secure: any other element's value is read")
            }
        }
    }

    /// The sources keep the rule in place: the walker reads a value in exactly
    /// one place, through axNodeValue, with the shared secure rule; `setValue`
    /// refuses a secure element before it writes; keys and text check the
    /// focused element first. Paths resolve relative to `#filePath`.
    static func checkAxSecureSources() {
        func codeLines(_ relativePath: String) -> [String]? {
            let full = axTreeRepoRoot.appendingPathComponent(relativePath).path
            guard let text = try? String(contentsOfFile: full, encoding: .utf8) else { return nil }
            return text.components(separatedBy: "\n").filter {
                !$0.trimmingCharacters(in: .whitespaces).hasPrefix("//")
            }
        }
        guard let walker = codeLines("macos/desktop-helper/accessibility.swift"),
            let input = codeLines("macos/desktop-helper/input.swift")
        else {
            check(false, "secure sources: could not read macos/desktop-helper sources from \(axTreeRepoRoot.path)")
            return
        }
        let valueLines = walker.indices.filter { walker[$0].contains("kAXValueAttribute") }
        check(valueLines.count == 1, "secure sources: the walker names kAXValueAttribute once")
        if let only = valueLines.first, only > 0 {
            check(
                walker[only - 1].contains("axNodeValue(secure: secure)"),
                "secure sources: the walker reads a value only inside axNodeValue")
        }
        // A toggle's second AXValue read and its AXValueDescription read live in
        // axReadNodeValue, which takes the attribute from that one line. It is
        // defined once and called only there, and only it names the description.
        let readerLines = walker.indices.filter { walker[$0].contains("axReadNodeValue(") }
        check(
            readerLines.count == 2 && readerLines.contains { walker[$0].contains("private func axReadNodeValue(") }
                && readerLines.contains { valueLines.contains($0) },
            "secure sources: axReadNodeValue is called only on the kAXValueAttribute line")
        let walkerText = walker.joined(separator: "\n")
        let descriptionLines = walker.filter { $0.contains("kAXValueDescriptionAttribute") }
        if let start = walkerText.range(of: "private func axReadNodeValue("),
            let end = walkerText[start.upperBound...].range(of: "\n}\n")
        {
            let reader = walkerText[start.lowerBound..<end.upperBound]
            check(
                descriptionLines.count == 1 && reader.contains("kAXValueDescriptionAttribute"),
                "secure sources: AXValueDescription is read only inside axReadNodeValue")
        } else {
            check(false, "secure sources: axReadNodeValue is in the walker")
        }
        // The sampled toggles' attribute reads take their names only from
        // axToggleScalarAttributes, which leaves out the value and every text
        // attribute, and run only for samples, which are never secure.
        if let start = walkerText.range(of: "private func axProbeToggleGapSample("),
            let end = walkerText[start.upperBound...].range(of: "\n}\n")
        {
            let probe = walkerText[start.lowerBound..<end.upperBound]
            check(
                probe.contains("for name in axToggleScalarAttributes(names)")
                    && probe.components(separatedBy: "AXUIElementCopyAttributeValue(").count == 2
                    && probe.contains("AXUIElementCopyAttributeValue(element, name as CFString"),
                "secure sources: the toggle probe reads only the names axToggleScalarAttributes keeps")
        } else {
            check(false, "secure sources: the toggle probe is in the walker")
        }
        check(
            walker.contains { $0.contains("if checked == nil && !secure && toggle != nil {") },
            "secure sources: a secure element is never a toggle sample")
        check(
            walker.contains { $0.contains("let secure = axLooksSecure(") },
            "secure sources: the walker decides secure with axLooksSecure")
        check(
            input.contains { $0.contains("return axLooksSecure(") },
            "secure sources: isSecureElement uses the same rule")
        check(
            !input.contains { $0.contains("kAXValueAttribute") && $0.contains("Copy") },
            "secure sources: input.swift never reads a value")
        let joined = input.joined(separator: "\n")
        func order(_ first: String, _ second: String, in body: String) -> Bool {
            guard let a = body.range(of: first), let b = body.range(of: second) else { return false }
            return a.lowerBound < b.lowerBound
        }
        func body(of function: String) -> String {
            guard let start = joined.range(of: "func \(function)(") else { return "" }
            let rest = joined[start.lowerBound...]
            let end = rest.range(of: "\n}\n")?.upperBound ?? rest.endIndex
            return String(rest[..<end])
        }
        check(
            order("if isSecureElement(el)", "AXUIElementSetAttributeValue(el, kAXValueAttribute", in: body(of: "performSetValue")),
            "secure sources: setValue refuses a secure element before it writes")
        check(
            body(of: "performSetValue").contains("code: \"desktop-secure-field\""),
            "secure sources: the setValue refusal is desktop-secure-field")
        check(body(of: "performKeys").contains("try requireNotSecureInput("), "secure sources: keys check the focused element first")
        check(body(of: "performText").contains("try requireNotSecureInput("), "secure sources: text checks the focused element first")
        check(
            body(of: "requireNotSecureInput").contains("isSecureElement(focusedEl)"),
            "secure sources: the focused element check uses the shared rule")
    }

    // MARK: - Journal rules

    static func checkAxTreeRules() {
        let attr = axManualAccessibilityAttribute
        let enhanced = axEnhancedUserInterfaceAttribute
        check(attr == "AXManualAccessibility", "ax-tree: the manual attribute is AXManualAccessibility")
        check(enhanced == "AXEnhancedUserInterface", "ax-tree: the enhanced attribute is AXEnhancedUserInterface")
        check(attr != enhanced, "ax-tree: the two accessibility attributes are distinct")
        check(
            axTreeSupportedAttributes == Set([attr, enhanced]),
            "ax-tree: supported journal attributes are AXManualAccessibility and AXEnhancedUserInterface")
        check(desktopFeatureAxTree == "ax-tree", "ax-tree: wire feature for manual tree")
        check(desktopFeatureAxEnhanced == "ax-enhanced", "ax-tree: wire feature for enhanced mode")
        check(
            peerMayCall(role: .full, method: "axEnhancedEnable")
                && peerMayCall(role: .full, method: "axEnhancedRestore"),
            "ax-tree: full peer may call axEnhancedEnable and axEnhancedRestore")
        check(
            !peerMayCall(role: .launcherStatus, method: "axEnhancedEnable")
                && !peerMayCall(role: .launcherStatus, method: "axEnhancedRestore"),
            "ax-tree: launcher status peer cannot call axEnhancedEnable or axEnhancedRestore")
        check(
            axTreeJournalPath(socketPath: "/tmp/x/run/desktop-helper.sock") == "/tmp/x/run/ax-tree.journal",
            "ax-tree: the journal sits next to the socket")

        let off = AxTreeJournalEntry(pid: 10, startTime: 111, bundleId: "company.thebrowser.Browser", attribute: attr, prior: .off)
        let enhancedOff = AxTreeJournalEntry(pid: 10, startTime: 111, bundleId: "company.thebrowser.Browser", attribute: enhanced, prior: .off)
        let unknown = AxTreeJournalEntry(pid: 11, startTime: 222, bundleId: "com.google.Chrome", attribute: attr, prior: .unknown)

        // No overwrite: the first prior value wins, and the two attributes coexist independently.
        let first = axTreeJournalAdding([], off)
        check(first.added && first.entries == [off], "ax-tree: the first entry is added")
        let second = axTreeJournalAdding(first.entries, AxTreeJournalEntry(
            pid: 10, startTime: 111, bundleId: "company.thebrowser.Browser", attribute: attr, prior: .on))
        check(!second.added && second.entries == [off], "ax-tree: a second entry with the same key never overwrites")
        let withEnhanced = axTreeJournalAdding(first.entries, enhancedOff)
        check(
            withEnhanced.added && withEnhanced.entries == [off, enhancedOff],
            "ax-tree: AXEnhancedUserInterface for the same pid and start time is a separate key")
        let secondEnhanced = axTreeJournalAdding(withEnhanced.entries, AxTreeJournalEntry(
            pid: 10, startTime: 111, bundleId: "company.thebrowser.Browser", attribute: enhanced, prior: .unknown))
        check(
            !secondEnhanced.added && secondEnhanced.entries == [off, enhancedOff],
            "ax-tree: a second AXEnhancedUserInterface entry for the same process never overwrites its prior value")
        check(
            axTreeJournalRemoving(withEnhanced.entries, enhancedOff.key) == [off],
            "ax-tree: removing AXEnhancedUserInterface keeps AXManualAccessibility")
        check(
            axTreeJournalRemoving(withEnhanced.entries, off.key) == [enhancedOff],
            "ax-tree: removing AXManualAccessibility keeps AXEnhancedUserInterface")
        check(
            axTreeRestoreOrder(withEnhanced.entries, releasing: Set([off.key, enhancedOff.key]))
                == [enhancedOff.key, off.key],
            "ax-tree: restore order runs in reverse journal order (enhanced before manual)")
        let reused = axTreeJournalAdding(first.entries, AxTreeJournalEntry(
            pid: 10, startTime: 999, bundleId: "company.thebrowser.Browser", attribute: attr, prior: .on))
        check(reused.added && reused.entries.count == 2, "ax-tree: the same pid with another start time is another key")
        let both = axTreeJournalAdding(first.entries, unknown).entries
        check(axTreeJournalRemoving(both, off.key) == [unknown], "ax-tree: removing drops only that key")
        check(axTreeJournalRemoving(both, AxTreeKey(pid: 10, startTime: 112, attribute: attr)) == both, "ax-tree: removing needs the exact key")

        // The read before the set.
        check(axTreeFlagRead(readError: 0, value: true) == .value(true), "ax-tree: a true read")
        check(axTreeFlagRead(readError: 0, value: false) == .value(false), "ax-tree: a false read")
        check(axTreeFlagRead(readError: 0, value: nil) == .unreadable, "ax-tree: a value that is not a boolean is unreadable")
        check(axTreeFlagRead(readError: axErrorAttributeUnsupportedRaw, value: nil) == .unsupported, "ax-tree: attribute unsupported")
        for raw: Int32 in [-25204, -25212, -25211, -25200, -25201] {
            check(axTreeFlagRead(readError: raw, value: true) == .unreadable, "ax-tree: AXError \(raw) is unreadable")
        }

        // What an enable does.
        check(axTreeEnableStep(existing: nil, read: .value(true)) == .alreadyOn, "ax-tree: already on records nothing")
        check(axTreeEnableStep(existing: nil, read: .value(false)) == .record(.off), "ax-tree: off records false")
        // An unsupported read goes on to the write: an app can refuse the read
        // and still take the write.
        check(
            axTreeEnableStep(existing: nil, read: .unsupported) == .record(.unknown),
            "ax-tree: an unsupported read records unknown and writes")
        check(axTreeEnableStep(existing: nil, read: .unreadable) == .record(.unknown), "ax-tree: unreadable records unknown")
        for read: AxTreeFlagRead in [.value(true), .value(false), .unsupported, .unreadable] {
            check(axTreeEnableStep(existing: off, read: read) == .join, "ax-tree: a second enable joins the first (\(read))")
        }
        check(
            axTreeEnableAnswer(.record(.off), outcome: .set) == "set" && axTreeEnableAnswer(.record(.unknown), outcome: .set) == "set",
            "ax-tree: a recorded enable answers set")
        check(axTreeEnableAnswer(.join, outcome: .set) == "set", "ax-tree: a joined enable answers set, so its close restores")
        check(axTreeEnableAnswer(.alreadyOn, outcome: nil) == "already-on", "ax-tree: already-on")
        check(axTreeEnableAnswer(.skipVoiceOver, outcome: nil) == "voiceover-skipped", "ax-tree: VoiceOver skip answers voiceover-skipped")
        check(axTreeEnableAnswer(.record(.unknown), outcome: .unsupported) == "unsupported", "ax-tree: an unsupported write answers unsupported")

        // Tri-state VoiceOver signal parsing & combining (all 9 combinations).
        check(parseVoiceOverPreferenceValue(true) == .on, "ax-tree: pref Bool true -> on")
        check(parseVoiceOverPreferenceValue(false) == .off, "ax-tree: pref Bool false -> off")
        check(parseVoiceOverPreferenceValue(NSNumber(value: 1)) == .on, "ax-tree: pref NSNumber 1 -> on")
        check(parseVoiceOverPreferenceValue(NSNumber(value: 0)) == .off, "ax-tree: pref NSNumber 0 -> off")
        check(parseVoiceOverPreferenceValue(nil) == .unknown, "ax-tree: missing pref -> unknown")
        check(parseVoiceOverPreferenceValue("yes") == .unknown, "ax-tree: unexpected pref type -> unknown")
        check(
            isVoiceOverExecutablePath("/System/Library/CoreServices/VoiceOver.app/Contents/MacOS/VoiceOver"),
            "ax-tree: VoiceOver executable path matches")
        check(
            !isVoiceOverExecutablePath("/Applications/Arc.app/Contents/MacOS/Arc"),
            "ax-tree: non-VoiceOver executable path does not match")
        check(
            voiceOverProcessScanResult(foundVoiceOver: false, count: 64, capacity: 64, readAny: true) == .unknown,
            "ax-tree: full proc_listpids buffer (possible truncation) fails closed as unknown")
        check(
            voiceOverProcessScanResult(foundVoiceOver: false, count: 63, capacity: 64, readAny: true) == .off,
            "ax-tree: non-truncated proc_listpids scan with no match returns off")
        check(
            voiceOverProcessScanResult(foundVoiceOver: true, count: 64, capacity: 64, readAny: true) == .on,
            "ax-tree: found VoiceOver returns on even when buffer filled")
        check(
            voiceOverProcessScanResult(foundVoiceOver: false, count: 10, capacity: 64, readAny: false) == .unknown,
            "ax-tree: scan reading zero paths fails closed as unknown")
        check(combineVoiceOverSignals(preference: .on, process: .on) == .on, "ax-tree: vo (on, on) -> on")
        check(combineVoiceOverSignals(preference: .on, process: .off) == .on, "ax-tree: vo (on, off) -> on")
        check(combineVoiceOverSignals(preference: .on, process: .unknown) == .on, "ax-tree: vo (on, unknown) -> on")
        check(
            combineVoiceOverSignals(preference: .off, process: .on) == .on,
            "ax-tree: process says on while preference says off -> on")
        check(combineVoiceOverSignals(preference: .unknown, process: .on) == .on, "ax-tree: vo (unknown, on) -> on")
        check(combineVoiceOverSignals(preference: .off, process: .off) == .off, "ax-tree: vo (off, off) -> off")
        check(
            combineVoiceOverSignals(preference: .off, process: .unknown) == .unknown,
            "ax-tree: pref off with failed/truncated process scan fails closed as unknown")
        check(combineVoiceOverSignals(preference: .unknown, process: .off) == .off, "ax-tree: vo (unknown, off) -> off")
        check(
            combineVoiceOverSignals(preference: .unknown, process: .unknown) == .unknown,
            "ax-tree: pref failed and process unavailable -> unknown (fail closed)")

        // VoiceOver guard on enable: applies to AXEnhancedUserInterface only, fail-closed on .on and .unknown.
        check(
            axTreeEnableStep(existing: nil, read: .value(false), attribute: enhanced, voiceOver: .on) == .skipVoiceOver,
            "ax-tree: enhanced enable skipped when VoiceOver is on and prior read is false")
        check(
            axTreeEnableStep(existing: nil, read: .value(false), attribute: enhanced, voiceOver: .unknown) == .skipVoiceOver,
            "ax-tree: enhanced enable skipped when VoiceOver is unknown (fail closed)")
        check(
            axTreeEnableStep(existing: nil, read: .unsupported, attribute: enhanced, voiceOver: .on) == .skipVoiceOver,
            "ax-tree: enhanced enable skipped when VoiceOver is on and prior read is unsupported")
        check(
            axTreeEnableStep(existing: nil, read: .unreadable, attribute: enhanced, voiceOver: .unknown) == .skipVoiceOver,
            "ax-tree: enhanced enable skipped when VoiceOver is unknown and prior read is unreadable")
        check(
            axTreeEnableStep(existing: nil, read: .value(true), attribute: enhanced, voiceOver: .on) == .alreadyOn,
            "ax-tree: enhanced enable sees already-on when VoiceOver is on and read is true")
        check(
            axTreeEnableStep(existing: enhancedOff, read: .value(false), attribute: enhanced, voiceOver: .on) == .skipVoiceOver,
            "ax-tree: enhanced join skipped when VoiceOver turned on mid-session")
        check(
            axTreeEnableStep(existing: enhancedOff, read: .value(false), attribute: enhanced, voiceOver: .unknown) == .skipVoiceOver,
            "ax-tree: enhanced join skipped when VoiceOver state is unknown")
        check(
            axTreeEnableStep(existing: nil, read: .value(false), attribute: enhanced, voiceOver: .off) == .record(.off),
            "ax-tree: enhanced enable records false when VoiceOver is off")
        check(
            axTreeEnableStep(existing: nil, read: .value(false), attribute: attr, voiceOver: .on) == .record(.off),
            "ax-tree: manual tree enable still proceeds when VoiceOver is on")
        check(
            axTreeEnableStep(existing: nil, read: .value(false), attribute: attr, voiceOver: .unknown) == .record(.off),
            "ax-tree: manual tree enable still proceeds when VoiceOver is unknown")

        // The write decides unsupported, and only on a first enable.
        check(axTreeSetOutcome(step: .record(.unknown), setError: 0) == .set, "ax-tree: a write that succeeds is set")
        check(
            axTreeSetOutcome(step: .record(.off), setError: axErrorAttributeUnsupportedRaw) == .unsupported,
            "ax-tree: an unsupported write on a first enable is unsupported")
        check(
            axTreeSetOutcome(step: .join, setError: axErrorAttributeUnsupportedRaw) == .failed,
            "ax-tree: an unsupported write on a join fails and keeps the entry")
        for raw: Int32 in [-25200, -25201, -25202, -25204, -25211, -25212] {
            check(axTreeSetOutcome(step: .record(.unknown), setError: raw) == .failed, "ax-tree: write AXError \(raw) fails")
        }

        // Every read and write AXError together: only a refused write warns.
        let readCases: [(error: Int32, value: Bool?, name: String)] = [
            (0, true, "read true"), (0, false, "read false"), (0, nil, "read no boolean"),
            (axErrorAttributeUnsupportedRaw, nil, "read unsupported"), (-25204, nil, "read cannot complete"),
            (-25212, nil, "read no value"), (-25211, nil, "read API disabled"), (-25200, nil, "read failure"),
            (-25202, nil, "read invalid element"),
        ]
        let writeCases: [(error: Int32, name: String)] = [
            (0, "write ok"), (axErrorAttributeUnsupportedRaw, "write unsupported"), (-25204, "write cannot complete"),
            (-25200, "write failure"), (-25211, "write API disabled"), (-25201, "write illegal argument"),
        ]
        for r in readCases {
            for w in writeCases {
                let label = "ax-tree: \(r.name), \(w.name)"
                let step = axTreeEnableStep(existing: nil, read: axTreeFlagRead(readError: r.error, value: r.value))
                if r.error == 0 && r.value == true {
                    check(step == .alreadyOn, "\(label): already on, nothing written")
                    check(axTreeEnableAnswer(step, outcome: nil) == "already-on", "\(label): answers already-on")
                    continue
                }
                let prior: AxTreePrior = (r.error == 0 && r.value == false) ? .off : .unknown
                check(step == .record(prior), "\(label): records \(prior.rawValue)")
                let outcome = axTreeSetOutcome(step: step, setError: w.error)
                let expected: AxTreeSetOutcome =
                    w.error == 0 ? .set : (w.error == axErrorAttributeUnsupportedRaw ? .unsupported : .failed)
                check(outcome == expected, "\(label): the write decides")
                if outcome != .failed {
                    let answer = axTreeEnableAnswer(step, outcome: outcome)
                    check(
                        answer == (w.error == 0 ? "set" : "unsupported"),
                        "\(label): the warning comes only from a refused write")
                }
            }
        }
        // A read refused as unsupported with a write that works.
        let arc = axTreeEnableStep(existing: nil, read: axTreeFlagRead(readError: axErrorAttributeUnsupportedRaw, value: nil))
        check(
            axTreeEnableAnswer(arc, outcome: axTreeSetOutcome(step: arc, setError: 0)) == "set",
            "ax-tree: an unsupported read with a working write answers set and warns nothing")

        // The log line: attribute, AXError names and codes only.
        check(
            axTreeEnableDiagnostic(pid: 42, readError: axErrorAttributeUnsupportedRaw, setError: 0, answer: "set")
                == "pid 42 (AXManualAccessibility): enable read kAXErrorAttributeUnsupported (-25205), write kAXErrorSuccess (0), answer set",
            "ax-tree: the log names attribute and both AXErrors")
        check(
            axTreeEnableDiagnostic(
                pid: 42, attribute: enhanced, readError: 0, setError: 0, answer: "set")
                == "pid 42 (AXEnhancedUserInterface): enable read kAXErrorSuccess (0), write kAXErrorSuccess (0), answer set",
            "ax-tree: the log names AXEnhancedUserInterface when enabled")
        check(
            axTreeEnableDiagnostic(pid: 7, readError: nil, setError: -25204, answer: "failed")
                == "pid 7 (AXManualAccessibility): enable read not made, write kAXErrorCannotComplete (-25204), answer failed",
            "ax-tree: a join logs no read")
        check(
            axTreeEnableDiagnostic(pid: 7, attribute: enhanced, readError: 0, setError: nil, answer: "already-on")
                == "pid 7 (AXEnhancedUserInterface): enable read kAXErrorSuccess (0), write not made, answer already-on",
            "ax-tree: already-on logs no write")

        // What a restore writes.
        check(axTreeRestoreStep(.off) == .write(false), "ax-tree: restore writes false back")
        check(axTreeRestoreStep(.on) == .write(true), "ax-tree: restore writes true back")
        check(axTreeRestoreStep(.unknown) == .skipUnknown, "ax-tree: an unknown prior value is never written")

        // Replay keys: pid, start time, bundle id, tri-state VoiceOver guard, and dead/live unknown attributes.
        let live = AxTreeProcessFacts(startTime: 111, bundleId: "company.thebrowser.Browser")
        check(axTreeReplayStep(off, facts: live, denied: false) == .restore(false), "ax-tree: replay restores the same process")
        check(
            axTreeReplayStep(enhancedOff, facts: live, denied: false, voiceOver: .off) == .restore(false),
            "ax-tree: replay restores AXEnhancedUserInterface when VoiceOver is off")
        check(
            axTreeReplayStep(enhancedOff, facts: live, denied: false, voiceOver: .on) == .dropVoiceOver,
            "ax-tree: VoiceOver turning on mid-session skips AXEnhancedUserInterface restore and drops entry")
        check(
            axTreeReplayStep(enhancedOff, facts: live, denied: false, voiceOver: .unknown) == .keepVoiceOverUnknown,
            "ax-tree: VoiceOver unknown skips AXEnhancedUserInterface restore and keeps entry for next start")
        check(
            axTreeReplayStep(
                enhancedOff,
                facts: live,
                denied: false,
                voiceOver: combineVoiceOverSignals(preference: .off, process: .on)
            ) == .dropVoiceOver,
            "ax-tree: process-on with pref-off drops AXEnhancedUserInterface without writing false")
        check(
            axTreeReplayStep(
                enhancedOff,
                facts: live,
                denied: false,
                voiceOver: combineVoiceOverSignals(preference: .off, process: .unknown)
            ) == .keepVoiceOverUnknown,
            "ax-tree: pref-off with unknown process scan keeps AXEnhancedUserInterface without writing false")
        check(
            axTreeShouldRemoveEntry(after: .dropVoiceOver),
            "ax-tree: dropVoiceOver removes the AXEnhancedUserInterface journal entry without writing false")
        check(
            !axTreeShouldRemoveEntry(after: .keepVoiceOverUnknown),
            "ax-tree: keepVoiceOverUnknown retains the AXEnhancedUserInterface journal entry for retry without writing false")
        check(
            axTreeReplayStep(off, facts: live, denied: false, voiceOver: .on) == .restore(false),
            "ax-tree: VoiceOver turning on mid-session still restores AXManualAccessibility normally")
        check(
            axTreeReplayStep(off, facts: live, denied: false, voiceOver: .unknown) == .restore(false),
            "ax-tree: VoiceOver unknown still restores AXManualAccessibility normally")
        let futureAttr = AxTreeJournalEntry(pid: 10, startTime: 111, bundleId: "company.thebrowser.Browser", attribute: "AXFutureAccessibilityFlag", prior: .off)
        check(
            axTreeReplayStep(futureAttr, facts: live, denied: false) == .keepUnsupported,
            "ax-tree: replay preserves a live unsupported-attribute entry untouched")
        check(
            axTreeReplayStep(futureAttr, facts: nil, denied: false) == .dropGone,
            "ax-tree: replay prunes an unsupported-attribute entry when pid is dead")
        check(
            axTreeReplayStep(futureAttr, facts: AxTreeProcessFacts(startTime: 999, bundleId: live.bundleId), denied: false) == .dropGone,
            "ax-tree: replay prunes an unsupported-attribute entry when startTime differs")
        check(
            axTreeReplayStep(futureAttr, facts: AxTreeProcessFacts(startTime: 111, bundleId: "com.other.app"), denied: false) == .dropGone,
            "ax-tree: replay prunes an unsupported-attribute entry when bundleId differs")
        check(
            !axTreeShouldRemoveEntry(after: .keepUnsupported),
            "ax-tree: keepUnsupported never drops the live unknown-attribute entry from the journal")
        check(
            axTreeShouldRemoveEntry(after: .dropGone),
            "ax-tree: dropGone removes a dead unsupported-attribute entry without writing")
        check(
            axTreeRestoreOrder([off, futureAttr, enhancedOff], releasing: Set([off.key, futureAttr.key, enhancedOff.key]))
                == [enhancedOff.key, off.key],
            "ax-tree: restore order skips unknown-attribute entries and restores supported ones in reverse order")
        check(axTreeReplayStep(off, facts: nil, denied: false) == .dropGone, "ax-tree: replay drops a pid that is gone")
        check(
            axTreeReplayStep(off, facts: AxTreeProcessFacts(startTime: 112, bundleId: live.bundleId), denied: false) == .dropGone,
            "ax-tree: replay drops a reused pid (start time differs)")
        check(
            axTreeReplayStep(off, facts: AxTreeProcessFacts(startTime: 111, bundleId: "com.other.app"), denied: false) == .dropGone,
            "ax-tree: replay drops a pid that names another app")
        check(axTreeReplayStep(off, facts: live, denied: true) == .dropDenied, "ax-tree: replay never touches a protected pid")
        check(
            axTreeReplayStep(unknown, facts: AxTreeProcessFacts(startTime: 222, bundleId: "com.google.Chrome"), denied: false) == .dropUnknown,
            "ax-tree: replay skips an unknown prior value")

        // Exit budget scaling: 1.0 s base (covers 1 hung app with both flags), capped at 1.5 s.
        check(axTreeExitBudget(supportedEntryCount: 0) == 1.0, "ax-tree: exit budget base is 1.0 s")
        check(axTreeExitBudget(supportedEntryCount: 2) == 1.0, "ax-tree: exit budget for 2 entries is 1.0 s")
        check(axTreeExitBudget(supportedEntryCount: 4) == 1.0, "ax-tree: exit budget for 4 entries is 1.0 s")
        check(axTreeExitBudget(supportedEntryCount: 5) == 1.25, "ax-tree: exit budget scales to 1.25 s for 5 entries")
        check(axTreeExitBudget(supportedEntryCount: 6) == 1.5, "ax-tree: exit budget reaches 1.5 s cap at 6 entries")
        check(axTreeExitBudget(supportedEntryCount: 20) == 1.5, "ax-tree: exit budget stays capped at 1.5 s")

        // Owners: the last connection to let go restores, scoped per attribute.
        var owners = AxTreeOwners()
        owners.add(off.key, connection: 1)
        owners.add(enhancedOff.key, connection: 1)
        owners.add(off.key, connection: 2)
        owners.add(unknown.key, connection: 2)
        check(Set(owners.keys(ownedBy: 1)) == Set([off.key, enhancedOff.key]), "ax-tree: owners list what one connection holds across attributes")
        check(
            owners.keys(ownedBy: 1, pid: 10, attribute: attr) == [off.key],
            "ax-tree: attribute-scoped lookup returns only AXManualAccessibility")
        check(
            owners.keys(ownedBy: 1, pid: 10, attribute: enhanced) == [enhancedOff.key],
            "ax-tree: attribute-scoped lookup returns only AXEnhancedUserInterface")
        check(owners.remove(enhancedOff.key, connection: 1), "ax-tree: releasing enhanced drops only enhanced")
        check(owners.keys(ownedBy: 1) == [off.key], "ax-tree: releasing enhanced keeps manual owned")
        check(Set(owners.keys(ownedBy: 2)) == Set([off.key, unknown.key]), "ax-tree: a connection can hold several")
        check(!owners.remove(off.key, connection: 1), "ax-tree: the first of two owners leaving restores nothing")
        check(owners.remove(off.key, connection: 2), "ax-tree: the last owner leaving restores")
        check(owners.remove(off.key, connection: 2), "ax-tree: a key nobody holds counts as released")
        owners.drop(unknown.key)
        check(owners.keys(ownedBy: 2).isEmpty, "ax-tree: drop forgets every owner")

        // Encoding, version gating (v1 manual-only vs v2 enhanced/non-manual), and per-entry decode.
        check(axTreeJournalVersionFor([off, unknown]) == 1, "ax-tree: manual-only journal writes version 1")
        check(axTreeJournalVersionFor([off, enhancedOff]) == 2, "ax-tree: enhanced journal writes version 2")
        check(axTreeJournalVersionFor([futureAttr]) == 2, "ax-tree: non-manual journal writes version 2")
        guard let manualBody = encodeAxTreeJournal([off, unknown]),
            let manualText = String(data: manualBody, encoding: .utf8)
        else {
            check(false, "ax-tree: manual-only journal encodes")
            return
        }
        check(manualText.contains("\"version\":1"), "ax-tree: manual-only journal carries version 1")
        check(decodeAxTreeJournal(manualBody) == [off, unknown], "ax-tree: manual-only v1 journal round-trips")

        guard let body = encodeAxTreeJournal([off, enhancedOff, unknown]), let text = String(data: body, encoding: .utf8) else {
            check(false, "ax-tree: the v2 journal encodes")
            return
        }
        check(text.contains("\"prior\":\"false\"") && text.contains("\"prior\":\"unknown\""), "ax-tree: prior values are the strings false and unknown")
        check(
            text.contains("\"attribute\":\"AXManualAccessibility\"")
                && text.contains("\"attribute\":\"AXEnhancedUserInterface\""),
            "ax-tree: encoded journal carries both attribute keys")
        check(text.contains("\"version\":2"), "ax-tree: enhanced journal carries version 2 so older v1 helpers never misapply it")
        check(decodeAxTreeJournal(body) == [off, enhancedOff, unknown], "ax-tree: the v2 journal round-trips both attributes")

        // Per-entry decode: unsupported entries preserve raw JSON (extra fields + newer prior shape) verbatim,
        // and one malformed entry does not nil out valid entries in the same journal.
        let futureRawJSON =
            "{\"version\":2,\"entries\":["
            + "{\"attribute\":\"AXManualAccessibility\",\"bundleId\":\"company.thebrowser.Browser\",\"pid\":10,\"prior\":\"false\",\"startTime\":111},"
            + "{\"attribute\":\"AXFutureAccessibilityFlag\",\"bundleId\":\"company.thebrowser.Browser\",\"extraField\":42,\"nested\":{\"k\":\"v\"},\"pid\":10,\"prior\":{\"mode\":\"custom\"},\"startTime\":111},"
            + "{\"attribute\":\"AXManualAccessibility\",\"bundleId\":\"company.thebrowser.Browser\",\"pid\":12,\"prior\":\"maybe\",\"startTime\":333},"
            + "{\"attribute\":\"AXEnhancedUserInterface\",\"bundleId\":\"company.thebrowser.Browser\",\"pid\":10,\"prior\":\"false\",\"startTime\":111}"
            + "]}"
        guard let decodedFuture = decodeAxTreeJournal(Data(futureRawJSON.utf8)) else {
            check(false, "ax-tree: mixed journal with unknown-prior unsupported entry and one malformed entry still decodes")
            return
        }
        check(
            decodedFuture.count == 3,
            "ax-tree: decoded 2 valid managed entries + 1 preserved unsupported entry, skipping the 1 malformed entry")
        check(
            decodedFuture[0] == off && decodedFuture[2] == enhancedOff,
            "ax-tree: valid managed entries decoded intact alongside unsupported and malformed entries")
        check(
            decodedFuture[1].attribute == "AXFutureAccessibilityFlag" && decodedFuture[1].rawJSON != nil,
            "ax-tree: unsupported entry retains rawJSON")
        var remaining = decodedFuture
        for key in axTreeRestoreOrder(decodedFuture, releasing: Set(decodedFuture.map { $0.key })) {
            remaining = axTreeJournalRemoving(remaining, key)
        }
        check(remaining.count == 1 && remaining[0].attribute == "AXFutureAccessibilityFlag", "ax-tree: restoring valid entries leaves unsupported entry intact")
        if let reencoded = encodeAxTreeJournal(remaining), let reencodedText = String(data: reencoded, encoding: .utf8) {
            check(
                reencodedText.contains("\"version\":2")
                    && reencodedText.contains("\"extraField\":42")
                    && reencodedText.contains("\"nested\":{\"k\":\"v\"}")
                    && reencodedText.contains("\"prior\":{\"mode\":\"custom\"}"),
                "ax-tree: unsupported entry re-encodes verbatim with extra fields and unknown prior shape preserved")
        } else {
            check(false, "ax-tree: preserved unsupported entry re-encodes")
        }

        let legacyBody = Data(
            "{\"entries\":[{\"attribute\":\"AXManualAccessibility\",\"bundleId\":\"company.thebrowser.Browser\",\"pid\":10,\"prior\":\"false\",\"startTime\":111}],\"version\":1}".utf8
        )
        check(decodeAxTreeJournal(legacyBody) == [off], "ax-tree: an existing v1 journal with only AXManualAccessibility still decodes")
        check(decodeAxTreeJournal(Data("{\"version\":2.5,\"entries\":[]}".utf8)) == nil, "ax-tree: non-whole version 2.5 does not decode")
        check(decodeAxTreeJournal(Data("{\"version\":1.5,\"entries\":[]}".utf8)) == nil, "ax-tree: non-whole version 1.5 does not decode")
        check(decodeAxTreeJournal(Data("{\"version\":9223372036854775808,\"entries\":[]}".utf8)) == nil, "ax-tree: Int64 overflow version 2^63 does not trap and returns nil")
        check(decodeAxTreeJournal(Data("{\"version\":-9223372036854775809,\"entries\":[]}".utf8)) == nil, "ax-tree: negative overflow version does not trap and returns nil")
        check(
            decodeAxTreeJournal(Data("{\"version\":2,\"entries\":[{\"pid\":1,\"startTime\":9223372036854775808,\"bundleId\":\"a\",\"attribute\":\"AXManualAccessibility\",\"prior\":\"false\"}]}".utf8)) == nil,
            "ax-tree: Int64 overflow startTime does not trap and rejects entry")
        check(decodeAxTreeJournal(Data("{\"version\":true,\"entries\":[]}".utf8)) == nil, "ax-tree: boolean version true does not decode")
        check(decodeAxTreeJournal(Data("{\"version\":false,\"entries\":[]}".utf8)) == nil, "ax-tree: boolean version false does not decode")
        check(decodeAxTreeJournal(Data("{\"version\":3,\"entries\":[]}".utf8)) == nil, "ax-tree: version 3 does not decode")
        check(decodeAxTreeJournal(Data("{\"version\":0,\"entries\":[]}".utf8)) == nil, "ax-tree: version 0 does not decode")
        check(decodeAxTreeJournal(Data("not json".utf8)) == nil, "ax-tree: garbage does not decode")
        check(
            decodeAxTreeJournal(Data("{\"version\":1,\"entries\":[{\"pid\":1,\"startTime\":1,\"bundleId\":\"a\",\"attribute\":\"AXManualAccessibility\",\"prior\":\"maybe\"}]}".utf8)) == nil,
            "ax-tree: a journal with only an invalid prior entry does not decode")

        // Source checks: resolved via #filePath so they work from any working directory.
        let mainPath = axTreeRepoRoot.appendingPathComponent("macos/desktop-helper/main.swift").path
        let axTreePath = axTreeRepoRoot.appendingPathComponent("macos/desktop-helper/ax-tree.swift").path
        let journalPath = axTreeRepoRoot.appendingPathComponent("macos/desktop-helper/ax-tree-journal.swift").path
        if let mainSrc = try? String(contentsOfFile: mainPath, encoding: .utf8),
            let axTreeSrc = try? String(contentsOfFile: axTreePath, encoding: .utf8),
            let journalSrc = try? String(contentsOfFile: journalPath, encoding: .utf8)
        {
            check(
                mainSrc.contains("\"axEnhancedEnable\"") && mainSrc.contains("\"axEnhancedRestore\""),
                "ax-tree sources: main.swift dispatches and guards axEnhancedEnable and axEnhancedRestore")
            check(
                mainSrc.contains("features: [desktopFeatureAxTree, desktopFeatureAxEnhanced]"),
                "ax-tree sources: hello advertises both ax-tree and ax-enhanced")
            check(
                axTreeSrc.contains("writeFlag(app, attribute: entry.attribute, value)"),
                "ax-tree sources: restore writes each entry's own attribute")
            check(
                axTreeSrc.contains("axTreeOwners.keys(ownedBy: connection, pid: pid, attribute: attribute)"),
                "ax-tree sources: RPC restore is scoped to its own attribute")
            let journalCode = journalSrc.components(separatedBy: "\n")
                .filter { !$0.trimmingCharacters(in: .whitespaces).hasPrefix("//") }
                .joined(separator: "\n")
            let axTreeCodeLines = axTreeSrc.components(separatedBy: "\n")
                .filter { !$0.trimmingCharacters(in: .whitespaces).hasPrefix("//") }
            let axTreeCode = axTreeCodeLines.joined(separator: "\n")
            check(
                journalCode.contains("CFPreferencesAppSynchronize")
                    && journalCode.contains("CFPreferencesCopyAppValue")
                    && journalCode.contains("proc_listpids")
                    && journalCode.contains("proc_pidpath")
                    && journalCode.contains("guard count > 0, count < capacity else { return .unknown }")
                    && !journalCode.contains("String(cString: pathBuf)")
                    && !journalCode.contains("NSWorkspace")
                    && !axTreeCode.contains("NSWorkspace.shared.isVoiceOverEnabled"),
                "ax-tree sources: tri-state VoiceOver check combines synchronized CFPreferences and non-deprecated Darwin libproc without AppKit")
            let writeFlagCalls = axTreeCodeLines.filter {
                $0.contains("writeFlag(") && !$0.contains("private func writeFlag(")
            }
            check(
                writeFlagCalls.count == 2,
                "ax-tree sources: ax-tree.swift has exactly 2 writeFlag call sites (restoreEntryLocked and performAxAttributeEnable)")
            func axTreeBody(of function: String) -> String {
                guard let start = axTreeCode.range(of: "func \(function)(") else { return "" }
                let rest = axTreeCode[start.lowerBound...]
                let end = rest.range(of: "\n}\n")?.upperBound ?? rest.endIndex
                return String(rest[..<end])
            }
            func axTreeOrder(_ first: String, _ second: String, in body: String) -> Bool {
                guard let a = body.range(of: first), let b = body.range(of: second) else { return false }
                return a.lowerBound < b.lowerBound
            }
            let restoreBody = axTreeBody(of: "restoreEntryLocked")
            let enableBody = axTreeBody(of: "performAxAttributeEnable")
            check(
                axTreeOrder("voiceOverState(syncPrefs)", "writeFlag(", in: restoreBody),
                "ax-tree sources: restoreEntryLocked checks voiceOverState before writeFlag")
            check(
                axTreeOrder("voiceOverState(true)", "writeFlag(", in: enableBody),
                "ax-tree sources: performAxAttributeEnable checks voiceOverState before writeFlag")
        } else {
            check(false, "ax-tree sources: could not read macos/desktop-helper sources from \(axTreeRepoRoot.path)")
        }
    }

    // MARK: - Journal file

    static func checkAxTreeJournalFile() {
        var template = Array((NSTemporaryDirectory() + "browxai-ax-tree-check.XXXXXX").utf8CString)
        guard let made = mkdtemp(&template) else {
            check(false, "ax-tree file: a temp directory")
            return
        }
        let dir = String(cString: made)
        defer { try? FileManager.default.removeItem(atPath: dir) }
        _ = chmod(dir, 0o700)
        let path = axTreeJournalPath(socketPath: dir + "/desktop-helper.sock")
        let entry = AxTreeJournalEntry(pid: 42, startTime: 1, bundleId: "com.example.web", attribute: axManualAccessibilityAttribute, prior: .off)
        let enhancedEntry = AxTreeJournalEntry(pid: 42, startTime: 1, bundleId: "com.example.web", attribute: axEnhancedUserInterfaceAttribute, prior: .off)
        let futureRaw = Data(
            "{\"attribute\":\"AXFutureFlag\",\"bundleId\":\"com.example.web\",\"extra\":99,\"pid\":42,\"prior\":\"partial\",\"startTime\":1}".utf8
        )
        let futureEntry = AxTreeJournalEntry(
            pid: 42, startTime: 1, bundleId: "com.example.web", attribute: "AXFutureFlag", prior: .unknown, rawJSON: futureRaw)
        let other = AxTreeJournalEntry(pid: 43, startTime: 2, bundleId: "com.example.web", attribute: axManualAccessibilityAttribute, prior: .unknown)

        check(readAxTreeJournal(at: path) == .missing, "ax-tree file: no journal reads as missing")
        check(writeAxTreeJournal([entry], at: path) == nil, "ax-tree file: the first write succeeds")
        var st = stat()
        check(lstat(path, &st) == 0 && (st.st_mode & S_IFMT) == S_IFREG, "ax-tree file: the journal is a regular file")
        check((st.st_mode & 0o777) == 0o600, "ax-tree file: the journal is 0600")
        check(readAxTreeJournal(at: path) == .entries([entry]), "ax-tree file: the journal reads back")
        let inode = st.st_ino
        check(writeAxTreeJournal([entry, enhancedEntry, futureEntry, other], at: path) == nil, "ax-tree file: a second write with both attributes and an unknown attribute succeeds")
        check(lstat(path, &st) == 0 && st.st_ino != inode, "ax-tree file: a write replaces the file by rename")
        check(readAxTreeJournal(at: path) == .entries([entry, enhancedEntry, futureEntry, other]), "ax-tree file: the replacement reads back with raw JSON of unknown attribute preserved")
        let names = (try? FileManager.default.contentsOfDirectory(atPath: dir)) ?? []
        check(names == [axTreeJournalName], "ax-tree file: no temp file is left behind")

        check(writeAxTreeJournal([], at: path) == nil, "ax-tree file: an empty journal writes")
        check(readAxTreeJournal(at: path) == .missing, "ax-tree file: an empty journal is removed")
        check(writeAxTreeJournal([], at: path) == nil, "ax-tree file: removing a missing journal is fine")

        // Not this user's private file: unreadable, and a write replaces the
        // name, never what it points at.
        check(writeAxTreeJournal([entry], at: path) == nil, "ax-tree file: rewrite")
        _ = chmod(path, 0o644)
        if case .unreadable = readAxTreeJournal(at: path) {
            check(true, "ax-tree file: a journal readable by others is refused")
        } else {
            check(false, "ax-tree file: a journal readable by others is refused")
        }
        unlink(path)
        let target = dir + "/elsewhere"
        FileManager.default.createFile(atPath: target, contents: Data("keep".utf8), attributes: [.posixPermissions: 0o600])
        _ = symlink(target, path)
        if case .unreadable = readAxTreeJournal(at: path) {
            check(true, "ax-tree file: a symlinked journal is never followed on read")
        } else {
            check(false, "ax-tree file: a symlinked journal is never followed on read")
        }
        check(writeAxTreeJournal([entry], at: path) == nil, "ax-tree file: a write over a symlink succeeds")
        check(lstat(path, &st) == 0 && (st.st_mode & S_IFMT) == S_IFREG, "ax-tree file: the symlink is replaced by a file")
        check((try? String(contentsOfFile: target, encoding: .utf8)) == "keep", "ax-tree file: the symlink target is untouched")
        unlink(target)

        FileManager.default.createFile(atPath: path, contents: Data("{".utf8), attributes: [.posixPermissions: 0o600])
        _ = chmod(path, 0o600)
        if case .unreadable = readAxTreeJournal(at: path) {
            check(true, "ax-tree file: a corrupt journal is unreadable")
        } else {
            check(false, "ax-tree file: a corrupt journal is unreadable")
        }

        // A directory others can write to refuses both ways.
        _ = chmod(dir, 0o777)
        check(writeAxTreeJournal([entry], at: path) != nil, "ax-tree file: a shared directory refuses the write")
        if case .unreadable = readAxTreeJournal(at: path) {
            check(true, "ax-tree file: a shared directory refuses the read")
        } else {
            check(false, "ax-tree file: a shared directory refuses the read")
        }
        _ = chmod(dir, 0o700)
        let missingDir = dir + "/absent/ax-tree.journal"
        check(readAxTreeJournal(at: missingDir) == .missing, "ax-tree file: a missing directory reads as missing")
        check(writeAxTreeJournal([entry], at: missingDir) != nil, "ax-tree file: a missing directory refuses the write")
    }
}
