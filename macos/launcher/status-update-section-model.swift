// Pure model for what the app shows about updates (RFC 0022 sections 4.3 and
// 4.8): the Settings pane's Updates section, the hint on the Overview "Version"
// row, the popover footer line, the welcome line, and the toggle write. No
// AppKit. status-companion.swift and status-popover.swift only render it.
//
// This version checks and tells. It downloads nothing and installs nothing, so
// no install action is built here, and the automatic-install toggle is shown
// off and disabled with its reason.

import Foundation

// MARK: - Copy

/// The Browxai menu's command and the Settings button read this one title (the
/// main menu is not localized yet). Every other string of the section comes from
/// the catalog (`updates.*`), through the `AppStrings` each function is handed.
let updateCheckButtonTitle = "Check for Updates..."
/// The welcome window's line (RFC 0022 Q1).
let onboardingUpdateCheckNote =
    "Browxai asks GitHub once a day whether a newer version exists and sends nothing about you. You can turn this off in Settings."

// MARK: - Input

/// Everything the Updates section is built from.
struct UpdateSectionInput: Equatable {
    /// This copy's `CFBundleShortVersionString`.
    var runningVersion: String
    /// The runner's last model; nil until it reported once.
    var model: UpdateModel?
    /// A check is queued or running and its model has not arrived yet.
    var checking: Bool = false
    /// A toggle write is on its way to the state file.
    var savingToggle: Bool = false
    var now: Date
    var timeZone: TimeZone = .current
}

/// The checks the runner started and has not finished, on the main thread. The
/// section's `checking` comes from here, so a model that was read before a check
/// started (a `refresh` queued ahead of "Check for Updates...") cannot end the
/// "Checking for updates..." line while that check still runs.
struct UpdateChecksInFlight: Equatable {
    /// "Check for Updates..." was pressed and its result has not arrived.
    var manual = false
    /// A due scheduled check said it is about to ask and has not returned.
    var scheduled = false

    var checking: Bool { manual || scheduled }
}

/// The phase the section shows: `checking` while the runner says a check is on
/// its way, the model's phase otherwise.
func updateDisplayPhase(_ input: UpdateSectionInput) -> UpdatePhase {
    if input.checking { return .checking }
    return input.model?.phase ?? .idle
}

/// Whether "Check for Updates..." can be pressed. False while a check, a
/// download, a verification or an install runs, true otherwise, with automatic
/// checks off and with a state file the app cannot use.
func updateCommandEnabled(_ phase: UpdatePhase) -> Bool {
    !updatePhaseIsBusy(phase)
}

// MARK: - Time

private let updateEnglishMonths = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]

/// The twelve month names of `strings`, or English when the catalog's list is not twelve.
func updateMonthNames(_ strings: AppStrings) -> [String] {
    let names = strings.text("updates.months").split(separator: ",", omittingEmptySubsequences: false).map(String.init)
    return names.count == 12 && names.allSatisfy({ !$0.isEmpty }) ? names : updateEnglishMonths
}

/// "14:02" for a time today, "5 Dec 14:02" for any other day, in `timeZone`.
func updateTimeText(_ date: Date, now: Date, timeZone: TimeZone, months: [String] = updateEnglishMonths) -> String {
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = timeZone
    let c = calendar.dateComponents([.year, .month, .day, .hour, .minute], from: date)
    let clock = String(format: "%02d:%02d", c.hour ?? 0, c.minute ?? 0)
    if calendar.isDate(date, inSameDayAs: now) { return clock }
    let month = months[max(0, min(months.count - 1, (c.month ?? 1) - 1))]
    return "\(c.day ?? 1) \(month) \(clock)"
}

/// "2026-12-10": the release date in `timeZone`, the same in every language.
func updateDateText(_ date: Date, timeZone: TimeZone) -> String {
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = timeZone
    let c = calendar.dateComponents([.year, .month, .day], from: date)
    return String(format: "%04d-%02d-%02d", c.year ?? 0, c.month ?? 1, c.day ?? 1)
}

// MARK: - Failures in words

/// What a failed check says happened and what the person can do. Neither holds a
/// code, a status number or an error name. `advice` is nil when the sentence is
/// enough.
struct UpdateFailureCopy: Equatable {
    let sentence: String
    let advice: String?
}

/// A failed check's stable code (`UpdateCheckFailure.code`, or one of the two
/// codes a refused answer makes) in plain words.
func updateFailureCopy(_ code: String, strings: AppStrings = .englishFallback) -> UpdateFailureCopy {
    func copy(_ sentence: String, _ advice: String? = "updates.advice.release-page") -> UpdateFailureCopy {
        UpdateFailureCopy(sentence: strings.text(sentence), advice: advice.map { strings.text($0) })
    }
    switch code {
    case "offline", "timed-out": return copy("updates.failure.unreachable", "updates.advice.connection")
    case "tls": return copy("updates.failure.tls", "updates.advice.secure")
    case "redirect-refused": return copy("updates.failure.redirect")
    case "too-large": return copy("updates.failure.too-large")
    case "authentication-required": return copy("updates.failure.sign-in")
    case "bad-url", "unexpected-not-modified": return copy("updates.failure.mismatch", "updates.advice.retry")
    case "running-unknown": return copy("updates.failure.own-version")
    case "unknown-architecture": return copy("updates.failure.own-mac")
    case "no-download": return copy("updates.failure.no-download")
    case "unreadable": return copy("updates.failure.unreadable")
    default: break
    }
    if code.hasPrefix("http-"), let status = Int(code.dropFirst(5)) {
        switch status {
        case 500...599: return copy("updates.failure.server", "updates.advice.retry")
        case 404: return copy("updates.failure.not-found")
        case 403, 429: return copy("updates.failure.refused", "updates.advice.retry")
        default: return copy("updates.failure.unexpected")
        }
    }
    if code.hasPrefix("network-") { return copy("updates.failure.network", "updates.advice.connection") }
    return copy("updates.failure.generic", "updates.advice.retry")
}

// MARK: - Status line

private func updateLastCheckedSuffix(_ date: Date?, input: UpdateSectionInput, strings: AppStrings) -> String {
    guard let date = date else { return "" }
    let time = updateTimeText(date, now: input.now, timeZone: input.timeZone, months: updateMonthNames(strings))
    return " " + strings.text("updates.last-checked", ["time": time])
}

/// How the last check in this process read an answer that made no offer. Nil
/// when it made none, or the answer was an offer.
private func updateReportedNoOffer(_ model: UpdateModel?) -> UpdateNoOfferReading? {
    if case .answered(.none(let code), _)? = model?.lastReport?.outcome { return updateNoOfferReading(code: code) }
    return nil
}

/// The one line that says where updates stand. Exactly one string per state.
func updateStatusLine(_ input: UpdateSectionInput, strings: AppStrings = .englishFallback) -> String {
    let phase = updateDisplayPhase(input)
    let model = input.model
    let months = updateMonthNames(strings)
    let time = { (date: Date) in updateTimeText(date, now: input.now, timeZone: input.timeZone, months: months) }
    let version = { (v: String) in ["version": v] }
    switch phase {
    case .checking:
        return strings.text("updates.status.checking")
    case .available(let v):
        return strings.text("updates.status.available", version(v))
    case .downloading(let v):
        return strings.text("updates.status.downloading", version(v))
    case .verifying(let v):
        return strings.text("updates.status.verifying", version(v))
    case .ready(let v):
        return strings.text("updates.status.ready", version(v))
    case .installing(let v):
        return strings.text("updates.status.installing", version(v))
    case .failed(let code):
        let at = model?.lastReport?.at ?? model?.lastCheck?.at
        let last = updateLastCheckedSuffix(at, input: input, strings: strings)
        if code == "rate-limited" {
            if case .rateLimited(let until)? = model?.lastReport?.outcome {
                return strings.text("updates.status.rate-limited-until", ["time": time(until)])
            }
            return strings.text("updates.status.rate-limited") + last
        }
        return updateFailureCopy(code, strings: strings).sentence + last
    case .idle:
        break
    }
    // Idle: a check in this process that found nothing, the last check on
    // record, or none yet.
    let running = version(input.runningVersion)
    if let report = model?.lastReport, case .answered = report.outcome {
        let last = updateLastCheckedSuffix(report.at, input: input, strings: strings)
        if updateReportedNoOffer(model) == .alreadyRan {
            return strings.text("updates.status.already-ran", running) + last
        }
        return strings.text("updates.status.up-to-date", running) + last
    }
    if let last = model?.lastCheck {
        switch last.result {
        case .upToDate, .notModified:
            return strings.text("updates.status.up-to-date", running) + updateLastCheckedSuffix(last.at, input: input, strings: strings)
        case .available:
            // Read from the file: the version that ran then may not be the one that runs now.
            return strings.text("updates.status.stale-available", ["time": time(last.at)])
        case .failed:
            return strings.text("updates.status.last-failed", ["time": time(last.at)])
        }
    }
    if model?.stateProblem != nil { return strings.text("updates.status.state-problem") }
    if model?.autoCheck == false { return strings.text("updates.status.auto-off") }
    return strings.text("updates.status.not-checked")
}

/// The line under the status line: what the person can do. Nil when the status
/// line says enough.
func updateStatusDetail(_ input: UpdateSectionInput, strings: AppStrings = .englishFallback) -> String? {
    let model = input.model
    switch updateDisplayPhase(input) {
    case .failed(let code):
        if code == "rate-limited" { return nil }
        return updateFailureCopy(code, strings: strings).advice
    case .idle:
        if let report = model?.lastReport, case .answered = report.outcome {
            return updateReportedNoOffer(model) == .alreadyRan ? strings.text("updates.advice.release-page") : nil
        }
        switch model?.lastCheck?.result {
        case .available?: return strings.text("updates.advice.check-again")
        case .failed?: return strings.text("updates.advice.retry")
        default: return nil
        }
    case .checking, .available, .downloading, .verifying, .ready, .installing:
        return nil
    }
}

/// "Open release page" for the list of every release, offered under a status
/// that sends the person to look for themselves: a check that failed, an answer
/// that could not be used, and a version that already ran. Nil otherwise.
func updateStatusPageButton(_ input: UpdateSectionInput, strings: AppStrings = .englishFallback) -> CompanionButton? {
    let model = input.model
    let wants: Bool
    switch updateDisplayPhase(input) {
    case .failed(let code): wants = code != "rate-limited"
    case .idle: wants = updateReportedNoOffer(model) == .alreadyRan
    case .checking, .available, .downloading, .verifying, .ready, .installing: wants = false
    }
    guard wants else { return nil }
    return CompanionButton(title: strings.text("updates.open-release-page"), action: .openReleaseNotes(tag: nil), enabled: true)
}

/// The dot beside the status line.
func updateStatusState(_ input: UpdateSectionInput) -> PopoverRowState {
    switch updateDisplayPhase(input) {
    // An offer is news, not a fault: the copy that runs is fine.
    case .available, .ready: return .ok
    case .failed: return .warning
    case .checking, .downloading, .verifying, .installing: return .unknown
    case .idle:
        if input.model?.stateProblem != nil { return .warning }
        if case .answered? = input.model?.lastReport?.outcome { return .ok }
        if let r = input.model?.lastCheck?.result, r == .upToDate || r == .notModified { return .ok }
        return .off
    }
}

// MARK: - The offer

/// The offer the current phase is about, when the last check made one and it
/// names the same version. Nil otherwise.
func currentUpdateOffer(_ model: UpdateModel?) -> UpdateOffer? {
    guard let model = model, let version = model.phase.version,
        case .answered(.offer(let offer), _)? = model.lastReport?.outcome, offer.version == version
    else { return nil }
    return offer
}

/// The version to name in the Overview hint and the popover footer, while one is
/// offered or further along (downloading, verified, installing).
func updateAvailableVersion(_ model: UpdateModel?) -> String? {
    model?.phase.version
}

/// "Update available: 0.27.0" for the Overview row and the popover footer.
func updateAvailableHint(_ model: UpdateModel?, strings: AppStrings = .englishFallback) -> String? {
    updateAvailableVersion(model).map { strings.text("updates.hint.available", ["version": $0]) }
}

/// The page "View on GitHub" and "All release notes" open. Nil opens the list of
/// every release (`releaseNotesURLString`). A tag opens that release's pinned page, and only a
/// tag the `latest` channel accepts (`vX.Y.Z`): anything else falls back to the
/// list, so no string from an answer ever becomes a URL.
func releaseNotesURL(tag: String?) -> String {
    guard let tag = tag, latestChannelTagVersion(tag) != nil else { return releaseNotesURLString }
    return pinnedReleasePageURLString(tag: tag)
}

// MARK: - The section

struct UpdateToggle: Equatable {
    let title: String
    let isOn: Bool
    let enabled: Bool
    let detail: String
    /// What flipping it asks for. `.none` for a toggle that cannot be flipped.
    let action: MenuRow.Action
}

struct UpdateSection: Equatable {
    let statusLine: String
    /// What the person can do about the status, when there is something.
    let statusDetail: String?
    let statusState: PopoverRowState
    let checkButton: CompanionButton
    /// "Open release page" under a status that sends the person to look for
    /// themselves; nil in every other state.
    let statusPageButton: CompanionButton?
    /// The offered version, when there is one.
    let availableVersion: String?
    /// "Released 2026-12-10.", when the offer carries the date.
    let availableReleased: String?
    /// What the person can do with the offer: where to download it. This
    /// version cannot install it.
    let availableDetail: String?
    /// The offered release's notes, drawn from Markdown blocks, and "Open release
    /// page" for its pinned page (status-update-notes-model.swift).
    let releaseNotes: UpdateReleaseNotes?
    /// Always nil here: installing arrives with the download and install work.
    let installAction: CompanionButton?
    /// The state file problem, in full, when the file cannot be used.
    let problem: String?
    let autoCheck: UpdateToggle
    let autoInstall: UpdateToggle
}

func buildUpdateSection(_ input: UpdateSectionInput, strings: AppStrings = .englishFallback) -> UpdateSection {
    let phase = updateDisplayPhase(input)
    let model = input.model
    let version = phase.version
    let offer = currentUpdateOffer(model)
    let notes = buildUpdateReleaseNotes(offer, strings: strings)

    let problem = model?.stateProblem
    let autoOn = model?.autoCheck ?? false
    let autoDetail: String
    if problem != nil {
        autoDetail = strings.text("updates.auto-check.locked-detail")
    } else {
        autoDetail = strings.text(autoOn ? "updates.auto-check.on-detail" : "updates.auto-check.off-detail")
    }
    let canWrite = model != nil && problem == nil && !input.savingToggle

    // Where to download: the pinned page when the offer has a button for it,
    // the list of every release as text when it does not.
    var availableDetail: String? = nil
    if let v = version {
        availableDetail = notes?.viewOnGitHub != nil
            ? strings.text("updates.available.detail", ["version": v])
            : strings.text("updates.available.detail-url", ["version": v, "url": releaseNotesURLString])
    }
    let released = offer?.publishedAt.map {
        strings.text("updates.available.released", ["date": updateDateText($0, timeZone: input.timeZone)])
    }
    return UpdateSection(
        statusLine: updateStatusLine(input, strings: strings),
        statusDetail: updateStatusDetail(input, strings: strings),
        statusState: updateStatusState(input),
        checkButton: CompanionButton(
            title: strings.text("updates.check-button"), action: .checkForUpdates, enabled: updateCommandEnabled(phase)),
        statusPageButton: updateStatusPageButton(input, strings: strings),
        availableVersion: version,
        availableReleased: version == nil ? nil : released,
        availableDetail: availableDetail,
        releaseNotes: version == nil ? nil : notes,
        installAction: nil,
        problem: problem,
        autoCheck: UpdateToggle(
            title: strings.text("updates.auto-check.title"), isOn: autoOn, enabled: canWrite, detail: autoDetail,
            action: canWrite ? .setUpdateAutoCheck(!autoOn) : .none),
        autoInstall: UpdateToggle(
            title: strings.text("updates.auto-install.title"), isOn: false, enabled: false,
            detail: strings.text("updates.auto-install.detail"), action: .none))
}

// MARK: - Messages

/// The line for a refused "Check for Updates...".
func updateRefusalMessage(
    _ decision: ManualUpdateDecision, now: Date, timeZone: TimeZone = .current, strings: AppStrings = .englishFallback
) -> String? {
    let time = { (date: Date) in
        updateTimeText(date, now: now, timeZone: timeZone, months: updateMonthNames(strings))
    }
    switch decision {
    case .run: return nil
    case .busy: return strings.text("updates.refusal.busy")
    case .tooSoon(let until): return strings.text("updates.refusal.too-soon", ["time": time(until)])
    case .rateLimited(let until): return strings.text("updates.refusal.rate-limited", ["time": time(until)])
    }
}

// MARK: - The toggle write

enum UpdateAutoCheckChange: Equatable {
    case write(UpdateState)
    case unchanged
    /// The file is invalid or unreadable: it is left alone.
    case refused(String)
}

enum UpdateAutoCheckResult: Equatable {
    case saved(SettingsWriteResult)
    case refused(String)
}

let updateAutoCheckRefusal = "\(updateStateTitle) could not be used, so it was left alone. Nothing was changed."

/// What the toggle writes: the state on disk with `autoCheck` set and nothing
/// else changed. A missing file is created with the defaults. A file the app
/// cannot use is never written (`effectiveUpdateState`).
func updateAutoCheckChange(_ file: UpdateStateFile, on: Bool) -> UpdateAutoCheckChange {
    switch file {
    case .invalid, .unreadable:
        return .refused(updateAutoCheckRefusal)
    case .absent:
        var state = UpdateState()
        state.autoCheck = on
        return .write(state)
    case .valid(let current):
        if current.autoCheck == on { return .unchanged }
        var state = current
        state.autoCheck = on
        return .write(state)
    }
}

/// The feedback line after the toggle.
func updateAutoCheckMessage(_ result: UpdateAutoCheckResult, on: Bool, strings: AppStrings = .englishFallback) -> String {
    switch result {
    case .refused(let message), .saved(.refused(let message)):
        return message
    case .saved(.written), .saved(.unchanged):
        return strings.text(on ? "updates.toggle.on" : "updates.toggle.off")
    }
}
