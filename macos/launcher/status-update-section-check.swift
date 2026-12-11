// Local self-check for the Updates section (status-update-section-model.swift),
// the Overview "Version" hint, the popover line, the welcome line and the
// "Check for updates automatically" toggle write through the coordinator. Part
// of status-model-check.swift. Not compiled into Browxai.app and not run in CI.
// Nothing here reaches the network: checks run through `FakeUpdateTransport`.

import Darwin
import Foundation

extension StatusModelCheck {
    static let sectionUTC = TimeZone(identifier: "UTC")!

    static func sectionModel(
        _ phase: UpdatePhase, autoCheck: Bool = true, report: UpdateCheckReport? = nil, problem: String? = nil,
        lastCheck: UpdateLastCheck? = nil
    ) -> UpdateModel {
        UpdateModel(
            phase: phase, autoCheck: autoCheck, lastReport: report, stateProblem: problem, nextCheck: nil,
            lastCheck: lastCheck)
    }

    static func sectionInput(_ model: UpdateModel?, checking: Bool = false, saving: Bool = false) -> UpdateSectionInput {
        UpdateSectionInput(
            runningVersion: "0.26.3", model: model, checking: checking, savingToggle: saving, now: fetchNow,
            timeZone: sectionUTC)
    }

    static func sectionReport(_ outcome: UpdateCheckOutcome, phase: UpdatePhase, at: String = "2026-12-05T11:02:00Z") -> UpdateCheckReport {
        UpdateCheckReport(manual: true, at: parseUpdateTimestamp(at)!, outcome: outcome, phase: phase, stateProblem: nil, save: nil)
    }

    /// The offer a manual check makes for 0.27.0 against a running 0.26.3.
    static func sectionOffer() -> UpdateOffer? {
        let decision = evaluateReleaseResponse(
            fakeReleaseBody("0.27.0"), context: fetchContext(running: "0.26.3", manual: true))
        if case .offer(let offer) = decision { return offer }
        return nil
    }

    static func checkUpdateSection() {
        checkUpdateSectionCommand()
        checkUpdateSectionStatusLines()
        checkUpdateSectionOffer()
        checkUpdateSectionToggles()
        checkUpdateSectionHints()
        checkUpdateSectionToggleWrite()
        checkUpdateSectionCopy()
        checkUpdateStates()
    }

    // MARK: - The command

    static func checkUpdateSectionCommand() {
        for kind in UpdatePhaseKind.allCases {
            let phase = samplePhase(kind)
            let busy = kind == .checking || kind == .downloading || kind == .verifying || kind == .installing
            check(updateCommandEnabled(phase) == !busy, "section: Check for Updates... enabled in \(kind) is \(!busy)")
            let section = buildUpdateSection(sectionInput(sectionModel(phase)))
            check(section.checkButton.enabled == !busy, "section: the button follows updateCommandEnabled in \(kind)")
            check(section.checkButton.title == "Check for Updates...", "section: button title in \(kind)")
            check(section.checkButton.action == .checkForUpdates, "section: button action in \(kind)")
        }
        // Automatic checks off, or a state file the app cannot use: a manual check still runs.
        check(buildUpdateSection(sectionInput(sectionModel(.idle, autoCheck: false))).checkButton.enabled, "section: button enabled with automatic checks off")
        check(buildUpdateSection(sectionInput(sectionModel(.idle, autoCheck: false, problem: "p"))).checkButton.enabled, "section: button enabled with a state file problem")
        check(buildUpdateSection(sectionInput(nil)).checkButton.enabled, "section: button enabled before the first model")
        // A check on its way, before its model arrives.
        check(updateDisplayPhase(sectionInput(sectionModel(.idle), checking: true)) == .checking, "section: a queued check shows as checking")
        check(!buildUpdateSection(sectionInput(sectionModel(.idle), checking: true)).checkButton.enabled, "section: button disabled while a check is queued")
        check(updateDisplayPhase(sectionInput(sectionModel(.available(version: "0.27.0")))) == .available(version: "0.27.0"), "section: the model's phase otherwise")
    }

    // MARK: - Status line

    static func checkUpdateSectionStatusLines() {
        func line(_ model: UpdateModel?, checking: Bool = false) -> String {
            updateStatusLine(sectionInput(model, checking: checking))
        }
        let none = UpdateCheckOutcome.answered(.none(code: "not-newer"), notModified: false)
        let cases: [(String, UpdateModel?, Bool, String)] = [
            ("no model yet", nil, false, "Not checked yet. Browxai checks once a day."),
            ("never checked", sectionModel(.idle), false, "Not checked yet. Browxai checks once a day."),
            ("automatic checks off", sectionModel(.idle, autoCheck: false), false, "Automatic checks are off. Not checked yet."),
            ("state file problem", sectionModel(.idle, autoCheck: false, problem: "p"), false,
                "Automatic checks are off because the update state file could not be used."),
            ("checking", sectionModel(.checking), false, "Checking for updates..."),
            ("queued", sectionModel(.idle), true, "Checking for updates..."),
            ("up to date", sectionModel(.idle, report: sectionReport(none, phase: .idle)), false,
                "Browxai 0.26.3 is up to date. Last checked 11:02."),
            ("up to date, 304", sectionModel(.idle, report: sectionReport(.answered(.none(code: "not-newer"), notModified: true), phase: .idle)), false,
                "Browxai 0.26.3 is up to date. Last checked 11:02."),
            ("up to date yesterday", sectionModel(.idle, report: sectionReport(none, phase: .idle, at: "2026-12-04T09:05:00Z")), false,
                "Browxai 0.26.3 is up to date. Last checked 4 Dec 09:05."),
            ("file: up to date", sectionModel(.idle, lastCheck: UpdateLastCheck(at: parseUpdateTimestamp("2026-12-05T08:30:00Z")!, result: .upToDate, failures: 0)), false,
                "Browxai 0.26.3 is up to date. Last checked 08:30."),
            ("file: not modified", sectionModel(.idle, lastCheck: UpdateLastCheck(at: parseUpdateTimestamp("2026-12-05T08:30:00Z")!, result: .notModified, failures: 0)), false,
                "Browxai 0.26.3 is up to date. Last checked 08:30."),
            ("file: available", sectionModel(.idle, lastCheck: UpdateLastCheck(at: parseUpdateTimestamp("2026-12-05T08:30:00Z")!, result: .available, failures: 0)), false,
                "Not checked since Browxai started. The last check, at 08:30, found a newer version."),
            ("file: failed", sectionModel(.idle, lastCheck: UpdateLastCheck(at: parseUpdateTimestamp("2026-12-05T08:30:00Z")!, result: .failed, failures: 2)), false,
                "The last check, at 08:30, got no answer."),
            ("available", sectionModel(.available(version: "0.27.0")), false, "Browxai 0.27.0 is available."),
            ("downloading", sectionModel(.downloading(version: "0.27.0")), false, "Downloading 0.27.0..."),
            ("verifying", sectionModel(.verifying(version: "0.27.0")), false, "Verifying 0.27.0..."),
            ("ready", sectionModel(.ready(version: "0.27.0")), false, "0.27.0 is ready to install."),
            ("installing", sectionModel(.installing(version: "0.27.0")), false, "Installing 0.27.0..."),
            ("offline", sectionModel(.failed(code: "offline"), report: sectionReport(.failed(.transport(.offline)), phase: .failed(code: "offline"))), false,
                "Could not reach GitHub. Last checked 11:02."),
            ("timed out", sectionModel(.failed(code: "timed-out"), report: sectionReport(.failed(.transport(.timedOut)), phase: .failed(code: "timed-out"))), false,
                "Could not reach GitHub. Last checked 11:02."),
            ("offline, no report", sectionModel(.failed(code: "offline")), false, "Could not reach GitHub."),
            ("http 500", sectionModel(.failed(code: "http-500"), report: sectionReport(.failed(.status(500)), phase: .failed(code: "http-500"))), false,
                "GitHub had a problem and could not answer. Last checked 11:02."),
            ("tls", sectionModel(.failed(code: "tls"), report: sectionReport(.failed(.transport(.tls)), phase: .failed(code: "tls"))), false,
                "The secure connection to GitHub was refused. Last checked 11:02."),
            ("rate limited", sectionModel(.failed(code: "rate-limited"), report: sectionReport(.rateLimited(until: parseUpdateTimestamp("2026-12-05T13:00:00Z")!), phase: .failed(code: "rate-limited"))), false,
                "GitHub asked Browxai to wait. The next check can run after 13:00."),
            ("rate limited, no report", sectionModel(.failed(code: "rate-limited")), false, "GitHub asked Browxai to wait."),
        ]
        for (name, model, checking, expected) in cases {
            let got = line(model, checking: checking)
            check(got == expected, "status line: \(name), got \(got)")
        }

        let reasons: [(String, String, String?)] = [
            ("offline", "Could not reach GitHub.", "Check your internet connection, then try again."),
            ("timed-out", "Could not reach GitHub.", "Check your internet connection, then try again."),
            ("tls", "The secure connection to GitHub was refused.", "Check any VPN or proxy and your Mac's date and time, then try again."),
            ("redirect-refused", "GitHub sent Browxai to an address it does not accept.", "Open the release page to look for a newer version yourself."),
            ("too-large", "GitHub's answer was larger than Browxai accepts.", "Open the release page to look for a newer version yourself."),
            ("authentication-required", "GitHub asked for a sign-in, which Browxai does not do.", "Open the release page to look for a newer version yourself."),
            ("bad-url", "GitHub's answer did not match the request.", "Try again in a few minutes."),
            ("unexpected-not-modified", "GitHub's answer did not match the request.", "Try again in a few minutes."),
            ("running-unknown", "Browxai could not read its own version.", "Open the release page to look for a newer version yourself."),
            ("unknown-architecture", "Browxai could not tell which kind of Mac this is.", "Open the release page to look for a newer version yourself."),
            ("http-404", "GitHub could not find the latest release.", "Open the release page to look for a newer version yourself."),
            ("http-500", "GitHub had a problem and could not answer.", "Try again in a few minutes."),
            ("http-503", "GitHub had a problem and could not answer.", "Try again in a few minutes."),
            ("http-403", "GitHub refused the request.", "Try again in a few minutes."),
            ("http-418", "GitHub gave an answer Browxai does not understand.", "Open the release page to look for a newer version yourself."),
            ("network-7", "A network error stopped the check.", "Check your internet connection, then try again."),
            ("no-download", "A newer version of Browxai was released, but it has no download for this Mac that Browxai accepts.", "Open the release page to look for a newer version yourself."),
            ("unreadable", "GitHub's answer about the latest release could not be read.", "Open the release page to look for a newer version yourself."),
            ("something-new", "The update check did not finish.", "Try again in a few minutes."),
        ]
        for (code, sentence, advice) in reasons {
            let copy = updateFailureCopy(code)
            check(copy.sentence == sentence && copy.advice == advice, "status line: words for \(code), got \(copy)")
            // No code, status number or error name in what a person reads.
            check(!copy.sentence.contains(code) && !copy.sentence.unicodeScalars.contains { $0.properties.numericType != nil }, "status line: \(code) shows no raw code or number")
        }
        // Every transport failure code has words of its own.
        let failures: [UpdateTransportFailure] = [.offline, .timedOut, .tls, .redirectRefused, .tooLarge, .authenticationRequired, .badURL, .other(9)]
        for f in failures {
            check(updateFailureCopy(f.code).sentence != "The update check did not finish.", "status line: \(f.code) is named")
        }

        check(updateTimeText(fetchNow, now: fetchNow, timeZone: sectionUTC) == "12:00", "time: today is the clock only")
        check(updateTimeText(parseUpdateTimestamp("2026-01-31T23:59:00Z")!, now: fetchNow, timeZone: sectionUTC) == "31 Jan 23:59", "time: another day names it")
        let madrid = TimeZone(identifier: "Europe/Madrid")!
        check(updateTimeText(parseUpdateTimestamp("2026-12-05T11:02:00Z")!, now: fetchNow, timeZone: madrid) == "12:02", "time: in the Mac's time zone")

        // The dot beside the line.
        check(updateStatusState(sectionInput(sectionModel(.idle, report: sectionReport(none, phase: .idle)))) == .ok, "status dot: up to date is ok")
        check(updateStatusState(sectionInput(sectionModel(.available(version: "0.27.0")))) == .ok, "status dot: an offer is not a warning")
        check(updateStatusState(sectionInput(sectionModel(.failed(code: "offline")))) == .warning, "status dot: a failure is a warning")
        check(updateStatusState(sectionInput(sectionModel(.idle, problem: "p"))) == .warning, "status dot: a state file problem is a warning")
        check(updateStatusState(sectionInput(sectionModel(.checking))) == .unknown, "status dot: checking is neutral")
        check(updateStatusState(sectionInput(nil)) == .off, "status dot: not checked yet is off")
    }

    // MARK: - An offer

    static func checkUpdateSectionOffer() {
        guard let offer = sectionOffer() else {
            check(false, "section: the fake release makes an offer")
            return
        }
        let phase = UpdatePhase.available(version: "0.27.0")
        let report = sectionReport(.answered(.offer(offer), notModified: false), phase: phase)
        let model = sectionModel(phase, report: report)
        let section = buildUpdateSection(sectionInput(model))
        check(currentUpdateOffer(model) == offer, "offer: the current offer is the report's")
        check(section.availableVersion == "0.27.0", "offer: the version is shown")
        check(section.availableDetail == "This version of Browxai can't install updates yet. Download 0.27.0 from the release page, then replace Browxai in Applications.", "offer: what to do, in a line")
        check(section.releaseNotes?.viewOnGitHub == CompanionButton(title: "Open release page", action: .openReleaseNotes(tag: "v0.27.0"), enabled: true), "offer: Open release page opens the pinned page")
        check(section.releaseNotes?.text == "Notes." && section.releaseNotes?.note == nil, "offer: the notes are shown as text")
        check(section.installAction == nil, "offer: no install action in this version")
        check(releaseNotesURL(tag: "v0.27.0") == "https://github.com/kalebteccom/browxai/releases/tag/v0.27.0", "offer: the tag's pinned page")
        check(releaseNotesURL(tag: offer.tag) == offer.htmlURL, "offer: the page is the offer's html_url")

        // Without an offer: no version, no notes, no install.
        let plain = buildUpdateSection(sectionInput(sectionModel(.idle, report: sectionReport(.answered(.none(code: "not-newer"), notModified: false), phase: .idle))))
        check(plain.availableVersion == nil && plain.availableDetail == nil && plain.releaseNotes == nil && plain.installAction == nil, "offer: none without an offer")

        // An html_url that is not the pinned page never becomes a link.
        var forged = offer
        forged.htmlURL = "https://example.invalid/releases/tag/v0.27.0"
        let forgedSection = buildUpdateSection(sectionInput(sectionModel(phase, report: sectionReport(.answered(.offer(forged), notModified: false), phase: phase))))
        check(forgedSection.availableVersion == "0.27.0" && forgedSection.releaseNotes?.viewOnGitHub == nil, "offer: a forged html_url gets no link")
        check(forgedSection.availableDetail == "This version of Browxai can't install updates yet. Download 0.27.0 from \(releaseNotesURLString), then replace Browxai in Applications.", "offer: with no button the page is shown as text")
        // A tag the latest channel refuses never becomes a link.
        var odd = offer
        odd.tag = "v0.27.0-next.1"
        odd.htmlURL = pinnedReleasePageURLString(tag: odd.tag)
        let oddSection = buildUpdateSection(sectionInput(sectionModel(phase, report: sectionReport(.answered(.offer(odd), notModified: false), phase: phase))))
        check(oddSection.releaseNotes?.viewOnGitHub == nil, "offer: a prerelease tag gets no link")
        // A report about another version than the phase: no offer, no link.
        let stale = sectionModel(.available(version: "0.28.0"), report: report)
        check(currentUpdateOffer(stale) == nil, "offer: a report for another version is not current")
        check(buildUpdateSection(sectionInput(stale)).releaseNotes == nil, "offer: no link for another version")
        check(buildUpdateSection(sectionInput(stale)).availableVersion == "0.28.0", "offer: the phase's version is still named")

        // The opener only ever builds the list or a pinned page.
        check(releaseNotesURL(tag: nil) == releaseNotesURLString, "release notes: no tag opens the list")
        for bad in ["v0.27.0-next.1", "0.27.0", "https://example.invalid", "v0.27.0/../../x", "v0.27", "", "v0.27.0?x=1", "v0.27.0#frag"] {
            check(releaseNotesURL(tag: bad) == releaseNotesURLString, "release notes: \(bad.isEmpty ? "empty" : bad) falls back to the list")
        }

        // Further along than available: the version stays named, still no install action here.
        for p in [UpdatePhase.downloading(version: "0.27.0"), .verifying(version: "0.27.0"), .ready(version: "0.27.0"), .installing(version: "0.27.0")] {
            let s = buildUpdateSection(sectionInput(sectionModel(p)))
            check(s.availableVersion == "0.27.0" && s.installAction == nil, "offer: \(p.kind) names the version and has no install action")
        }
    }

    // MARK: - Toggles

    static func checkUpdateSectionToggles() {
        let on = buildUpdateSection(sectionInput(sectionModel(.idle, autoCheck: true)))
        check(on.autoCheck.title == "Check for updates automatically", "toggle: title")
        check(on.autoCheck.isOn && on.autoCheck.enabled, "toggle: on and enabled")
        check(on.autoCheck.action == .setUpdateAutoCheck(false), "toggle: flipping on asks for off")
        check(on.autoCheck.detail == "Browxai asks GitHub once a day whether a newer version exists. It sends nothing about you. A new version shows up a day after its release, or at once when you press Check for Updates...", "toggle: on detail")
        let off = buildUpdateSection(sectionInput(sectionModel(.idle, autoCheck: false)))
        check(!off.autoCheck.isOn && off.autoCheck.enabled, "toggle: off and enabled")
        check(off.autoCheck.action == .setUpdateAutoCheck(true), "toggle: flipping off asks for on")
        check(off.autoCheck.detail == "Browxai makes no update request until you press Check for Updates...", "toggle: off detail")
        let problem = buildUpdateSection(sectionInput(sectionModel(.idle, autoCheck: false, problem: "The update state file could not be used.")))
        check(!problem.autoCheck.isOn && !problem.autoCheck.enabled && problem.autoCheck.action == .none, "toggle: a state file problem locks it off")
        check(problem.autoCheck.detail == "Fix or remove the update state file to change this.", "toggle: locked detail")
        check(problem.problem == "The update state file could not be used.", "toggle: the problem is shown in full")
        check(on.problem == nil, "toggle: no problem row with a good file")
        let saving = buildUpdateSection(sectionInput(sectionModel(.idle), saving: true))
        check(!saving.autoCheck.enabled && saving.autoCheck.action == .none, "toggle: disabled while a write is on its way")
        let early = buildUpdateSection(sectionInput(nil))
        check(!early.autoCheck.enabled, "toggle: disabled before the first model")
        // A check running does not lock the toggle: the write waits on the same queue.
        check(buildUpdateSection(sectionInput(sectionModel(.checking))).autoCheck.enabled, "toggle: enabled while a check runs")

        for s in [on, off, problem, saving, early] {
            check(s.autoInstall.title == "Install updates automatically", "auto install: title")
            check(!s.autoInstall.isOn && !s.autoInstall.enabled && s.autoInstall.action == .none, "auto install: off and disabled")
            check(s.autoInstall.detail == "Not available yet. This version of Browxai can check for updates but can't install them.", "auto install: the reason")
        }
    }

    // MARK: - Overview, popover, settings

    static func checkUpdateSectionHints() {
        let snap = StatusSnapshot(
            daemon: .running(pid: 7), loginItem: .enabled,
            helper: .reachable(HelperHelloSummary(helperVersion: "0.1.0", accessibility: true, screenRecording: true, stopped: false)),
            appVersion: "0.26.3", nodeVersion: "26.0.0", teamID: nil, daemonSocketPath: "/tmp/browxai.sock")
        check(updateAvailableHint(nil) == nil, "hint: none without a model")
        for kind in UpdatePhaseKind.allCases {
            let hasVersion = kind != .idle && kind != .checking && kind != .failed
            let hint = updateAvailableHint(sectionModel(samplePhase(kind, version: "0.27.0")))
            check((hint != nil) == hasVersion, "hint: \(kind) \(hasVersion ? "names" : "names no") version")
        }
        let hint = updateAvailableHint(sectionModel(.available(version: "0.27.0")))
        check(hint == "Update available: 0.27.0", "hint: wording")

        let plain = buildCompanionOverview(snap, homeDirectory: "/Users/t")
        check(plain.details[0] == CompanionDetail(label: "Version", value: "0.26.3 (Node 26.0.0)", action: .none, actionTitle: nil), "overview: Version row without an offer")
        check(plain.popover.updateHint == nil, "popover: no update line without an offer")
        let offered = buildCompanionOverview(snap, homeDirectory: "/Users/t", updateHint: hint)
        check(offered.details[0].label == "Version", "overview: still the Version row")
        check(offered.details[0].value == "0.26.3 (Node 26.0.0). Update available: 0.27.0", "overview: Version row names the update")
        check(offered.details[0].action == .showUpdates && offered.details[0].actionTitle == "Details", "overview: Details opens the Updates section")
        check(offered.details.count == plain.details.count, "overview: no extra row")
        check(offered.popover.updateHint == "Update available: 0.27.0", "popover: the footer line")
        check(offered.popover.footer == "Version 0.26.3 (Node 26.0.0)", "popover: the footer itself is unchanged")
        check(buildPopoverModel(snap, updateHint: hint).updateHint == hint, "popover: the hint passes through")
        check(!buildDiagnostics(snap, macOSVersion: "14", homeDirectory: "/Users/t").contains("Update available"), "diagnostics: no update line")

        let input = sectionInput(sectionModel(.available(version: "0.27.0")))
        let settings = buildCompanionSettings(snap, macOSVersion: "14", homeDirectory: "/Users/t", updates: input)
        check(settings.updates == buildUpdateSection(input), "settings: the Updates section is the model's")
        check(settings.buttons.map { $0.title } == ["Set up again", "All release notes", "Copy diagnostics", "Quit Browxai"], "settings: the other buttons stay")
        check(settings.buttons[1].action == .openReleaseNotes(tag: nil), "settings: All release notes opens the list")
    }

    // MARK: - The toggle write

    static func checkUpdateSectionToggleWrite() {
        // The pure decision.
        check(updateAutoCheckChange(.absent, on: false) == .write(UpdateState(autoCheck: false)), "toggle write: a missing file gets the defaults and the value")
        check(updateAutoCheckChange(.absent, on: true) == .write(UpdateState(autoCheck: true)), "toggle write: a missing file gets on too")
        let current = UpdateState(
            autoCheck: true, autoInstall: false, highWater: "0.26.3",
            lastCheck: UpdateLastCheck(at: fetchNow, result: .upToDate, failures: 0), etag: "\"e1\"",
            held: [HeldUpdate(version: "0.26.4", reason: .launch)], skipped: "0.26.5")
        var expected = current
        expected.autoCheck = false
        check(updateAutoCheckChange(.valid(current), on: false) == .write(expected), "toggle write: only autoCheck changes")
        check(updateAutoCheckChange(.valid(current), on: true) == .unchanged, "toggle write: the same value writes nothing")
        check(updateAutoCheckChange(.invalid(.invalidJSON), on: true) == .refused(updateAutoCheckRefusal), "toggle write: an invalid file is left alone")
        check(updateAutoCheckChange(.unreadable("x"), on: false) == .refused(updateAutoCheckRefusal), "toggle write: an unreadable file is left alone")

        check(updateAutoCheckMessage(.saved(.written(hadBackup: false)), on: true) == "Automatic update checks are on.", "toggle message: on")
        check(updateAutoCheckMessage(.saved(.unchanged), on: false) == "Automatic update checks are off. Browxai makes no update request until you check by hand.", "toggle message: off")
        check(updateAutoCheckMessage(.refused("r"), on: true) == "r", "toggle message: a refusal as it is")
        check(updateAutoCheckMessage(.saved(.refused("w")), on: true) == "w", "toggle message: a writer refusal as it is")

        // Through the coordinator and the real state file in a temp home.
        let fm = FileManager.default
        var homes: [String] = []
        defer { for h in homes { try? fm.removeItem(atPath: h) } }

        let home = makeUpdateHome("toggle-absent")
        homes.append(home)
        let clock = Clock(fetchNow)
        let transport = FakeUpdateTransport()
        let c = makeCoordinator(transport, home: home, clock: clock)
        check(c.model().autoCheck, "toggle io: a first run has automatic checks on")
        let off = c.setAutoCheck(false)
        if case .saved(.written) = off {} else { check(false, "toggle io: off is written, got \(off)") }
        let written = stateBytes(home).map(parseUpdateState)
        if case .success(let s)? = written {
            check(!s.autoCheck && !s.autoInstall && s.highWater == nil && s.lastCheck == nil, "toggle io: the new file holds autoCheck off and defaults")
        } else {
            check(false, "toggle io: the new file parses")
        }
        check(!c.model().autoCheck && c.model().nextCheck == nil, "toggle io: the model reads it off, nothing scheduled")
        clock.now = fetchNow.addingTimeInterval(3 * 24 * 3600)
        check(c.scheduledTick().report == nil && transport.sent.isEmpty, "toggle io: automatic checks off makes no request")
        check(c.setAutoCheck(false) == .saved(.unchanged), "toggle io: off again writes nothing")
        let on = c.setAutoCheck(true)
        if case .saved(.written) = on {} else { check(false, "toggle io: on is written, got \(on)") }
        check(c.model().autoCheck && c.model().nextCheck != nil, "toggle io: on schedules a check")

        // A valid file keeps everything but the toggle.
        let home2 = makeUpdateHome("toggle-valid")
        homes.append(home2)
        writeStateBytes(home2, encodeUpdateState(current))
        let c2 = makeCoordinator(FakeUpdateTransport(), home: home2, clock: Clock(fetchNow))
        _ = c2.setAutoCheck(false)
        if case .success(let s)? = stateBytes(home2).map(parseUpdateState) {
            check(s == expected, "toggle io: the rest of the file is kept")
        } else {
            check(false, "toggle io: the edited file parses")
        }

        // An invalid file is never written over, and the model says why.
        let home3 = makeUpdateHome("toggle-invalid")
        homes.append(home3)
        let bad = Data(#"{"version":1,"autoCheck":"yes","highWater":"0.30.0"}"#.utf8)
        writeStateBytes(home3, bad)
        let c3 = makeCoordinator(FakeUpdateTransport(), home: home3, clock: Clock(fetchNow))
        check(c3.setAutoCheck(true) == .refused(updateAutoCheckRefusal), "toggle io: an invalid file refuses the toggle")
        check(stateBytes(home3) == bad, "toggle io: the invalid file is byte for byte the same")
        let m3 = c3.model()
        check(!m3.autoCheck && m3.stateProblem != nil, "toggle io: the model reports the problem and automatic checks off")
        let s3 = buildUpdateSection(sectionInput(m3))
        check(!s3.autoCheck.enabled && s3.problem == m3.stateProblem, "toggle io: the section locks the toggle and shows the problem")
        check(s3.checkButton.enabled, "toggle io: Check for Updates... still works")

        // The model carries the last check on record after a check.
        let home4 = makeUpdateHome("toggle-last")
        homes.append(home4)
        let t4 = FakeUpdateTransport([ok(fakeReleaseBody("0.27.0"))])
        let c4 = makeCoordinator(t4, home: home4, clock: Clock(fetchNow))
        _ = c4.manualCheck()
        let m4 = c4.model()
        check(m4.lastCheck?.result == .upToDate && m4.lastCheck?.at == fetchNow, "model: the last check is on record")
        let line4 = updateStatusLine(UpdateSectionInput(runningVersion: "0.27.0", model: m4, now: fetchNow, timeZone: sectionUTC))
        check(line4 == "Browxai 0.27.0 is up to date. Last checked 12:00.", "model: the status line after a real check, got \(line4)")
    }

    // MARK: - Copy

    static func checkUpdateSectionCopy() {
        let until = fetchNow.addingTimeInterval(45)
        check(updateRefusalMessage(.run, now: fetchNow, timeZone: sectionUTC) == nil, "refusal: none when it runs")
        check(updateRefusalMessage(.busy, now: fetchNow, timeZone: sectionUTC) == "A check is already running.", "refusal: busy")
        check(updateRefusalMessage(.tooSoon(until: until), now: fetchNow, timeZone: sectionUTC) == "Browxai checked less than a minute ago. Try again after 12:00.", "refusal: too soon")
        check(updateRefusalMessage(.rateLimited(until: fetchNow.addingTimeInterval(3600)), now: fetchNow, timeZone: sectionUTC) == "GitHub asked Browxai to wait. Try again after 13:00.", "refusal: rate limited")

        check(onboardingUpdateCheckNote.contains("once a day") && onboardingUpdateCheckNote.contains("nothing about you") && onboardingUpdateCheckNote.contains("Settings"), "welcome: the update line says what, how often and where to turn it off")

        let section = buildUpdateSection(sectionInput(sectionModel(.idle)))
        var texts = [
            updateCheckButtonTitle, section.autoCheck.title, section.autoInstall.title, section.autoCheck.detail,
            section.autoInstall.detail, onboardingUpdateCheckNote, updateAutoCheckRefusal,
        ]
        for kind in UpdatePhaseKind.allCases {
            texts.append(updateStatusLine(sectionInput(sectionModel(samplePhase(kind)))))
        }
        for code in ["offline", "tls", "http-500", "rate-limited", "no-download", "unreadable"] {
            texts.append(updateStatusLine(sectionInput(sectionModel(.failed(code: code)))))
            texts.append(contentsOf: [updateFailureCopy(code).sentence, updateFailureCopy(code).advice ?? ""])
        }
        let pressure = ["\u{2014}", "rather than", "not just", "now!", "urgent", "important", "recommended", "should update", "out of date", "outdated"]
        for text in texts {
            let lower = text.lowercased()
            check(!pressure.contains { lower.contains($0) }, "copy: neutral, no em dash: \(text)")
        }
    }
}
