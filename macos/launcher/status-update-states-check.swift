// Local self-check for what the Updates section says after a check (RFC 0022
// section 4.8): an answer that makes no offer is read for what it is (up to
// date, already run, no download, unreadable), the 0.29.0 and 0.29.1 cases
// through the real decoder and the coordinator, an offer left in the state file
// by an older copy, the release date, and the same states in Spanish. Part of
// status-model-check.swift. Not compiled into Browxai.app and not run in CI.
// Nothing here reaches the network: checks run through `FakeUpdateTransport`.

import Foundation

extension StatusModelCheck {
    static func checkUpdateStates() {
        checkUpdateNoOfferReadings()
        checkUpdateVersionCases()
        checkUpdateHonestStates()
        checkUpdateStaleOffer()
        checkUpdateReleaseDate()
        checkUpdateSpanish()
    }

    /// A coordinator for `running`, a label and a clock, on a fresh home.
    static func statesCoordinator(
        _ tag: String, running: String, label: UpdateArchLabel? = .arm64, script: [Result<UpdateHTTPResponse, UpdateTransportFailure>],
        stateJSON: String? = nil
    ) -> (coordinator: UpdateCheckCoordinator, home: String) {
        let home = makeUpdateHome("states-" + tag)
        if let json = stateJSON { writeStateBytes(home, Data(json.utf8)) }
        let coordinator = UpdateCheckCoordinator(
            transport: FakeUpdateTransport(script), store: FileUpdateStateStore(home: home), runningVersion: running,
            ownLabel: label, launchedAt: fetchNow, clock: { fetchNow }, random: { 0 })
        return (coordinator, home)
    }

    static func statesInput(_ model: UpdateModel, running: String) -> UpdateSectionInput {
        UpdateSectionInput(runningVersion: running, model: model, now: fetchNow, timeZone: sectionUTC)
    }

    // MARK: - Readings

    static func checkUpdateNoOfferReadings() {
        let current = ["not-newer", "draft", "prerelease", "held", "skipped", "delay"]
        let ran = ["not-above-high-water"]
        let noDownload = [
            "no-asset", "no-checksum", "duplicate-asset", "asset-url", "checksum-url", "release-url", "asset-size",
            "checksum-size", "no-digest", "bad-digest", "bad-checksum-digest",
        ]
        let unreadable = [
            "invalid-json", "root-not-object", "missing-field", "wrong-type", "bad-time", "too-large", "too-many-assets",
            "tag-not-release", "running-unknown", "a-code-from-the-future", "",
        ]
        for code in current { check(updateNoOfferReading(code: code) == .current, "reading: \(code) is current") }
        for code in ran { check(updateNoOfferReading(code: code) == .alreadyRan, "reading: \(code) already ran") }
        for code in noDownload { check(updateNoOfferReading(code: code) == .noDownload, "reading: \(code) has no download") }
        for code in unreadable { check(updateNoOfferReading(code: code) == .unreadable, "reading: \(code.isEmpty ? "empty" : code) is unreadable") }

        // Every code `evaluateRelease` and the decoder can produce is read on purpose,
        // so none lands on the unreadable default by accident.
        let produced = [
            "draft", "prerelease", "tag-not-release", "no-asset", "duplicate-asset", "no-checksum", "asset-url", "checksum-url",
            "release-url", "asset-size", "checksum-size", "no-digest", "bad-digest", "bad-checksum-digest", "delay", "skipped",
            "not-newer", "not-above-high-water", "held", "prerelease", "running-unknown",
        ]
        let deliberate = Set(current + ran + noDownload + unreadable)
        for code in produced { check(deliberate.contains(code), "reading: \(code) is listed") }

        check(updateNoOfferFailureCode(.none(code: "not-newer")) == nil, "failure code: up to date is no failure")
        check(updateNoOfferFailureCode(.none(code: "not-above-high-water")) == nil, "failure code: already ran is no failure")
        check(updateNoOfferFailureCode(.none(code: "no-asset")) == "no-download", "failure code: no download")
        check(updateNoOfferFailureCode(.none(code: "wrong-type")) == "unreadable", "failure code: unreadable")
        check(updateNoOfferFailureCode(.none(code: "x")) == "unreadable", "failure code: an unknown code is a problem, never up to date")
        check(updatePhaseAfterCheck(.answered(.none(code: "no-asset"), notModified: false), verifiedVersion: nil) == .failed(code: "no-download"), "phase: no download fails")
        check(updatePhaseAfterCheck(.answered(.none(code: "invalid-json"), notModified: true), verifiedVersion: nil) == .failed(code: "unreadable"), "phase: unreadable fails, also on a 304")
        check(updatePhaseAfterCheck(.answered(.none(code: "not-above-high-water"), notModified: false), verifiedVersion: nil) == .idle, "phase: already ran is idle")

        let base = UpdateState()
        let failed = updateStateAfterCheck(
            base, outcome: .answered(.none(code: "no-asset"), notModified: false), cache: nil, runningVersion: "0.27.0", now: fetchNow)
        check(failed.lastCheck == UpdateLastCheck(at: fetchNow, result: .failed, failures: 1), "state: an unusable answer is a failed check")
        let again = updateStateAfterCheck(
            failed, outcome: .answered(.none(code: "no-asset"), notModified: true), cache: nil, runningVersion: "0.27.0", now: fetchNow)
        check(again.lastCheck?.failures == 2, "state: it backs off like a failure")
        let healed = updateStateAfterCheck(
            again, outcome: .answered(.none(code: "not-newer"), notModified: false), cache: nil, runningVersion: "0.27.0", now: fetchNow)
        check(healed.lastCheck == UpdateLastCheck(at: fetchNow, result: .upToDate, failures: 0), "state: a usable answer resets the count")
        let ranState = updateStateAfterCheck(
            base, outcome: .answered(.none(code: "not-above-high-water"), notModified: false), cache: nil, runningVersion: "0.27.0", now: fetchNow)
        check(ranState.lastCheck?.result == .upToDate && ranState.lastCheck?.failures == 0, "state: already ran is not a failure")
    }

    // MARK: - The 0.29.0 and 0.29.1 cases

    static func checkUpdateVersionCases() {
        let body = fakeReleaseBody("0.29.1")
        func decision(_ running: String, label: UpdateArchLabel = .arm64, highWater: String? = nil, manual: Bool = true) -> UpdateDecision {
            let context = UpdateCheckContext(
                runningVersion: running, ownLabel: label, highWater: highWater, held: [], skipped: nil, now: fetchNow, manual: manual)
            return evaluateReleaseResponse(body, context: context)
        }
        func offered(_ d: UpdateDecision) -> String? { if case .offer(let o) = d { return o.version }; return nil }
        check(offered(decision("0.29.0")) == "0.29.1", "versions: 0.29.0 is offered 0.29.1")
        check(decision("0.29.1") == .none(code: "not-newer"), "versions: 0.29.1 is up to date on 0.29.1")
        check(decision("0.29.2") == .none(code: "not-newer"), "versions: a newer copy than the latest is up to date")
        check(offered(decision("0.29.1-rc.1")) == "0.29.1", "versions: a prerelease of 0.29.1 is offered 0.29.1")
        check(offered(decision("0.28.0")) == "0.29.1", "versions: an older minor is offered 0.29.1")
        check(decision("0.30.0-beta.1") == .none(code: "not-newer"), "versions: a later prerelease is not offered 0.29.1")
        check(offered(decision("0.29.0", manual: false)) == "0.29.1", "versions: a scheduled check offers a release whose zip is days old")
        check(decision("0.29.0", highWater: "0.29.1") == .none(code: "not-above-high-water"), "versions: 0.29.0 after 0.29.1 ran is not offered 0.29.1")
        check(decision("0.29.0", label: .universal) == .none(code: "no-asset"), "versions: a universal copy has no zip of its label in this release")
        check(offered(decision("0.29.0", label: .x64)) == nil, "versions: a copy with an x64 label finds no x64 zip in the arm64-only fake")
    }

    // MARK: - States through the coordinator

    static func checkUpdateHonestStates() {
        var homes: [String] = []
        defer { for h in homes { try? FileManager.default.removeItem(atPath: h) } }

        // 0.29.0 sees 0.29.1.
        let a = statesCoordinator("offer", running: "0.29.0", script: [ok(fakeReleaseBody("0.29.1"))])
        homes.append(a.home)
        _ = a.coordinator.manualCheck()
        let aModel = a.coordinator.model()
        let aSection = buildUpdateSection(statesInput(aModel, running: "0.29.0"))
        check(aModel.phase == .available(version: "0.29.1"), "states: 0.29.0 is offered 0.29.1")
        check(aSection.statusLine == "Browxai 0.29.1 is available.", "states: the line says so")
        check(aSection.availableDetail == "This version of Browxai can't install updates yet. Download 0.29.1 from the release page, then replace Browxai in Applications.", "states: it says what to do")
        check(aSection.releaseNotes?.viewOnGitHub?.title == "Open release page" && aSection.statusPageButton == nil, "states: one button to the release page")

        // 0.29.1 is up to date.
        let b = statesCoordinator("current", running: "0.29.1", script: [ok(fakeReleaseBody("0.29.1"))])
        homes.append(b.home)
        _ = b.coordinator.manualCheck()
        let bSection = buildUpdateSection(statesInput(b.coordinator.model(), running: "0.29.1"))
        check(bSection.statusLine == "Browxai 0.29.1 is up to date. Last checked 12:00.", "states: 0.29.1 is up to date, with the version, got \(bSection.statusLine)")
        check(bSection.statusDetail == nil && bSection.statusPageButton == nil && bSection.availableVersion == nil, "states: nothing else to say")
        check(bSection.statusState == .ok, "states: a green dot")

        // No download for this copy: not "up to date".
        let c = statesCoordinator("nodownload", running: "0.29.0", label: .universal, script: [ok(fakeReleaseBody("0.29.1"))])
        homes.append(c.home)
        _ = c.coordinator.manualCheck()
        let cModel = c.coordinator.model()
        let cSection = buildUpdateSection(statesInput(cModel, running: "0.29.0"))
        check(cModel.phase == .failed(code: "no-download"), "states: no download is a failed check")
        check(cSection.statusLine == "A newer version of Browxai was released, but it has no download for this Mac that Browxai accepts. Last checked 12:00.", "states: no download is said plainly, got \(cSection.statusLine)")
        check(cSection.statusDetail == "Open the release page to look for a newer version yourself.", "states: and what to do")
        check(cSection.statusPageButton == CompanionButton(title: "Open release page", action: .openReleaseNotes(tag: nil), enabled: true), "states: the release page opens the list")
        check(cSection.statusState == .warning, "states: a warning dot")
        check(cModel.lastCheck?.result == .failed && cModel.lastCheck?.failures == 1, "states: the file records a failed check")

        // An answer that is not a release.
        let d = statesCoordinator("junk", running: "0.29.0", script: [ok(Data("{\"nope\":1}".utf8))])
        homes.append(d.home)
        _ = d.coordinator.manualCheck()
        let dSection = buildUpdateSection(statesInput(d.coordinator.model(), running: "0.29.0"))
        check(dSection.statusLine == "GitHub's answer about the latest release could not be read. Last checked 12:00.", "states: an unreadable answer is not up to date, got \(dSection.statusLine)")
        check(dSection.statusPageButton != nil, "states: and offers the release page")

        // A newer version already ran on this Mac.
        let e = statesCoordinator(
            "ran", running: "0.29.0", script: [ok(fakeReleaseBody("0.29.1"))],
            stateJSON: #"{"version":1,"autoCheck":true,"autoInstall":false,"highWater":"0.29.1"}"#)
        homes.append(e.home)
        _ = e.coordinator.manualCheck()
        let eModel = e.coordinator.model()
        let eSection = buildUpdateSection(statesInput(eModel, running: "0.29.0"))
        check(eSection.statusLine == "A newer version than 0.29.0 has already run on this Mac, so Browxai does not offer it again. Last checked 12:00.", "states: the high-water case says so, got \(eSection.statusLine)")
        check(eSection.statusDetail == "Open the release page to look for a newer version yourself." && eSection.statusPageButton != nil, "states: and points at the release page")
        check(eModel.lastCheck?.result == .upToDate, "states: the file does not call it a failure")

        // Offline, with what to do.
        let f = statesCoordinator("offline", running: "0.29.0", script: [.failure(.offline)])
        homes.append(f.home)
        _ = f.coordinator.manualCheck()
        let fSection = buildUpdateSection(statesInput(f.coordinator.model(), running: "0.29.0"))
        check(fSection.statusLine == "Could not reach GitHub. Last checked 12:00.", "states: offline")
        check(fSection.statusDetail == "Check your internet connection, then try again." && fSection.statusPageButton != nil, "states: offline says what to do")

        // Rate limited: the wait, no raw status.
        let g = statesCoordinator("limited", running: "0.29.0", script: [answer(403, ["x-ratelimit-remaining": "0", "x-ratelimit-reset": "1796472000"])])
        homes.append(g.home)
        _ = g.coordinator.manualCheck()
        let gSection = buildUpdateSection(statesInput(g.coordinator.model(), running: "0.29.0"))
        check(gSection.statusLine.hasPrefix("GitHub asked Browxai to wait. The next check can run after"), "states: rate limited says to wait, got \(gSection.statusLine)")
        check(gSection.statusDetail == nil && gSection.statusPageButton == nil, "states: and has nothing else to press")

        // Server trouble, with no status number.
        let h = statesCoordinator("server", running: "0.29.0", script: [answer(503)])
        homes.append(h.home)
        _ = h.coordinator.manualCheck()
        let hSection = buildUpdateSection(statesInput(h.coordinator.model(), running: "0.29.0"))
        check(hSection.statusLine == "GitHub had a problem and could not answer. Last checked 12:00." && !hSection.statusLine.contains("503"), "states: a 503 is words, got \(hSection.statusLine)")
        check(hSection.statusDetail == "Try again in a few minutes.", "states: with the advice for it")

        // While it checks.
        let checking = buildUpdateSection(UpdateSectionInput(runningVersion: "0.29.0", model: aModel, checking: true, now: fetchNow, timeZone: sectionUTC))
        check(checking.statusLine == "Checking for updates..." && !checking.checkButton.enabled && checking.statusDetail == nil, "states: checking")
    }

    // MARK: - An offer an older copy left in the file

    static func checkUpdateStaleOffer() {
        var homes: [String] = []
        defer { for h in homes { try? FileManager.default.removeItem(atPath: h) } }
        let hourAgo = formatUpdateTimestamp(fetchNow.addingTimeInterval(-3600))
        func state(_ result: String) -> String {
            #"{"version":1,"autoCheck":true,"autoInstall":false,"highWater":"0.29.0","lastCheck":{"at":""# + hourAgo
                + #"","result":""# + result + #"","failures":0}}"#
        }

        // A copy that was offered 0.29.1 an hour ago is now 0.29.1: the line must not say a newer version exists.
        let stale = statesCoordinator("stale", running: "0.29.1", script: [ok(fakeReleaseBody("0.29.1"))], stateJSON: state("available"))
        homes.append(stale.home)
        let model = stale.coordinator.model()
        let section = buildUpdateSection(statesInput(model, running: "0.29.1"))
        check(section.statusLine == "Not checked since Browxai started. The last check, at 11:00, found a newer version.", "stale: the line says it is from before this start, got \(section.statusLine)")
        check(section.statusDetail == "Press Check for Updates... to see where things stand now.", "stale: and what to press")
        check(model.nextCheck == fetchNow.addingTimeInterval(firstUpdateCheckDelay), "stale: the first check runs 10 minutes after launch, not a day after the old one")
        // An up to date file keeps its day.
        let fresh = statesCoordinator("fresh", running: "0.29.1", script: [], stateJSON: state("up-to-date"))
        homes.append(fresh.home)
        check(fresh.coordinator.model().nextCheck == fetchNow.addingTimeInterval(-3600 + updateCheckInterval), "stale: an up to date file keeps its day")
        // After one check in this process the schedule counts from it.
        let after = statesCoordinator("after", running: "0.29.1", script: [ok(fakeReleaseBody("0.29.1"))], stateJSON: state("available"))
        homes.append(after.home)
        _ = after.coordinator.manualCheck()
        let afterModel = after.coordinator.model()
        check(afterModel.nextCheck == fetchNow.addingTimeInterval(updateCheckInterval), "stale: after a check the next one is a day out")
        check(buildUpdateSection(statesInput(afterModel, running: "0.29.1")).statusLine == "Browxai 0.29.1 is up to date. Last checked 12:00.", "stale: the check replaces the old line")
        // Automatic checks off: nothing is scheduled, and the line still says it is old.
        let off = statesCoordinator(
            "off", running: "0.29.1", script: [],
            stateJSON: state("available").replacingOccurrences(of: "\"autoCheck\":true", with: "\"autoCheck\":false"))
        homes.append(off.home)
        check(off.coordinator.model().nextCheck == nil, "stale: with automatic checks off nothing is scheduled")
    }

    // MARK: - The date

    static func checkUpdateReleaseDate() {
        let a = statesCoordinator("date", running: "0.26.3", script: [ok(fakeReleaseBody("0.27.0"))])
        defer { try? FileManager.default.removeItem(atPath: a.home) }
        _ = a.coordinator.manualCheck()
        let section = buildUpdateSection(statesInput(a.coordinator.model(), running: "0.26.3"))
        check(section.availableReleased == "Released 2026-12-01.", "date: the offer shows its release date, got \(String(describing: section.availableReleased))")
        check(updateDateText(parseUpdateTimestamp("2026-12-31T23:30:00Z")!, timeZone: sectionUTC) == "2026-12-31", "date: UTC")
        check(updateDateText(parseUpdateTimestamp("2026-12-31T23:30:00Z")!, timeZone: TimeZone(identifier: "Europe/Madrid")!) == "2027-01-01", "date: in the Mac's time zone")
        check(buildUpdateSection(statesInput(sectionModel(.idle), running: "0.26.3")).availableReleased == nil, "date: none without an offer")
    }

    // MARK: - Spanish

    static func checkUpdateSpanish() {
        let en = readStringsTable("macos/launcher/en.lproj/Localizable.strings")
        let es = readStringsTable("macos/launcher/es.lproj/Localizable.strings")
        let strings = AppStrings.fromTable(es)
        func line(_ model: UpdateModel?, checking: Bool = false) -> String {
            updateStatusLine(sectionInput(model, checking: checking), strings: strings)
        }
        let none = UpdateCheckOutcome.answered(.none(code: "not-newer"), notModified: false)
        check(line(sectionModel(.idle, report: sectionReport(none, phase: .idle))) == "Browxai 0.26.3 está al día. Última comprobación: 11:02.", "es: up to date")
        check(line(sectionModel(.idle, report: sectionReport(none, phase: .idle, at: "2026-12-04T09:05:00Z"))) == "Browxai 0.26.3 está al día. Última comprobación: 4 dic 09:05.", "es: another day names the month in Spanish")
        check(line(sectionModel(.checking)) == "Buscando actualizaciones...", "es: checking")
        check(line(sectionModel(.available(version: "0.27.0"))) == "Browxai 0.27.0 está disponible.", "es: available")
        check(line(sectionModel(.failed(code: "offline"), report: sectionReport(.failed(.transport(.offline)), phase: .failed(code: "offline")))) == "No se pudo conectar con GitHub. Última comprobación: 11:02.", "es: offline")
        check(line(sectionModel(.failed(code: "no-download"))) == "Se publicó una versión más reciente de Browxai, pero no tiene una descarga para este Mac que Browxai acepte.", "es: no download")
        let section = buildUpdateSection(sectionInput(sectionModel(.idle)), strings: strings)
        check(section.checkButton.title == "Buscar actualizaciones...", "es: the button")
        check(section.autoCheck.title == "Buscar actualizaciones automáticamente" && section.autoInstall.title == "Instalar actualizaciones automáticamente", "es: the toggles")
        check(updateRefusalMessage(.busy, now: fetchNow, strings: strings) == "Ya hay una comprobación en curso.", "es: a refused check")
        check(updateAutoCheckMessage(.saved(.unchanged), on: true, strings: strings) == "La búsqueda automática de actualizaciones está activada.", "es: the toggle message")
        check(updateAvailableHint(sectionModel(.available(version: "0.27.0")), strings: strings) == "Actualización disponible: 0.27.0", "es: the Overview hint")

        // An offer in Spanish, with a note and the page button.
        if let offer = sectionOffer() {
            let phase = UpdatePhase.available(version: "0.27.0")
            let report = sectionReport(.answered(.offer(offer), notModified: false), phase: phase)
            let offerSection = buildUpdateSection(sectionInput(sectionModel(phase, report: report)), strings: strings)
            check(offerSection.availableDetail == "Esta versión de Browxai todavía no puede instalar actualizaciones. Descarga la versión 0.27.0 desde la página de la versión y sustituye Browxai en Aplicaciones.", "es: what to do with an offer")
            check(offerSection.availableReleased == "Publicada el 2026-12-01.", "es: the release date")
            check(offerSection.releaseNotes?.viewOnGitHub?.title == "Abrir página de la versión", "es: the page button")
            check(offerSection.releaseNotes?.accessibilityLabel == "Notas de la versión de Browxai 0.27.0", "es: the notes label")
        } else {
            check(false, "es: the fake release makes an offer")
        }

        // The catalogs: every updates.* key in both, the same placeholders, the English fallback pinned, and tú.
        let keys = en.keys.filter { $0.hasPrefix("updates.") }.sorted()
        check(keys.count >= 50, "es: the Updates section has its keys, got \(keys.count)")
        for key in keys {
            check(es[key] != nil, "es: has \(key)")
            check(promptStringsEnglishFallback[key] == en[key], "es: the English fallback pins \(key)")
        }
        let usted = ["Pulse ", "Haga ", "Revise ", "Descargue ", "Abra ", "Vuelva ", "Arregle ", "Elimine ", " su "]
        for key in keys {
            let value = es[key] ?? ""
            check(!usted.contains { value.contains($0) }, "es: \(key) addresses tú, not usted")
            check(!value.contains("\u{2014}") && !value.contains("\u{2013}"), "es: \(key) has no dash character")
        }
        check(updateMonthNames(strings).count == 12 && updateMonthNames(strings)[11] == "dic", "es: twelve months")
        check(updateMonthNames(AppStrings.fromTable(["updates.months": "a,b"])) == ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"], "es: a bad month list falls back to English")
    }
}
