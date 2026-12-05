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

let updateCheckButtonTitle = "Check for Updates..."
let updateAutoCheckTitle = "Check for updates automatically"
let updateAutoInstallTitle = "Install updates automatically"
let updateAutoCheckOnDetail = "Browxai asks GitHub once a day whether a newer version exists. It sends nothing about you."
let updateAutoCheckOffDetail = "Browxai makes no update request until you press Check for Updates..."
let updateAutoCheckLockedDetail = "Fix or remove the update state file to change this."
let updateAutoInstallDetail = "Not available yet. This version can check for updates but cannot install them."
let updateAvailableDetail = "This version cannot install updates. The release page has the download."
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

private let updateMonthNames = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]

/// "14:02" for a time today, "5 Dec 14:02" for any other day, in `timeZone`.
func updateTimeText(_ date: Date, now: Date, timeZone: TimeZone) -> String {
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = timeZone
    let c = calendar.dateComponents([.year, .month, .day, .hour, .minute], from: date)
    let clock = String(format: "%02d:%02d", c.hour ?? 0, c.minute ?? 0)
    if calendar.isDate(date, inSameDayAs: now) { return clock }
    let month = updateMonthNames[max(0, min(11, (c.month ?? 1) - 1))]
    return "\(c.day ?? 1) \(month) \(clock)"
}

// MARK: - Failure reasons

/// A failed check's code in words, for "The update check failed: <reason>.".
/// The codes are the stable ones from `UpdateCheckFailure.code`.
func updateFailureReason(_ code: String) -> String {
    switch code {
    case "offline", "timed-out": return "GitHub could not be reached"
    case "tls": return "the secure connection to GitHub was refused"
    case "redirect-refused": return "GitHub sent Browxai to an address it does not accept"
    case "too-large": return "the answer was larger than 1 MB"
    case "authentication-required": return "GitHub asked for a sign-in"
    case "bad-url": return "the request address was not https"
    case "unexpected-not-modified": return "GitHub's answer did not match the request"
    case "running-unknown": return "this copy's version could not be read"
    case "unknown-architecture": return "this copy's architecture could not be read"
    default: break
    }
    if code.hasPrefix("http-") { return "GitHub answered with status \(code.dropFirst(5))" }
    if code.hasPrefix("network-") { return "network error \(code.dropFirst(8))" }
    return "error \(code)"
}

// MARK: - Status line

/// The one line that says where updates stand. Exactly one string per state.
func updateStatusLine(_ input: UpdateSectionInput) -> String {
    let phase = updateDisplayPhase(input)
    let model = input.model
    let time = { (date: Date) in updateTimeText(date, now: input.now, timeZone: input.timeZone) }
    switch phase {
    case .checking:
        return "Checking for updates..."
    case .available(let v):
        return "Browxai \(v) is available."
    case .downloading(let v):
        return "Downloading \(v)..."
    case .verifying(let v):
        return "Verifying \(v)..."
    case .ready(let v):
        return "\(v) is ready to install."
    case .installing(let v):
        return "Installing \(v)..."
    case .failed(let code):
        let at = model?.lastReport?.at ?? model?.lastCheck?.at
        let last = at.map { " Last checked \(time($0))." } ?? ""
        if code == "rate-limited" {
            if case .rateLimited(let until)? = model?.lastReport?.outcome {
                return "GitHub asked Browxai to wait. The next check can run after \(time(until))."
            }
            return "GitHub asked Browxai to wait." + last
        }
        if code == "offline" || code == "timed-out" {
            return "Could not reach GitHub." + last
        }
        return "The update check failed: \(updateFailureReason(code))." + last
    case .idle:
        break
    }
    // Idle: a check in this process that found nothing, the last check on
    // record, or none yet.
    if let report = model?.lastReport, case .answered = report.outcome {
        return "Browxai \(input.runningVersion) is up to date. Last checked \(time(report.at))."
    }
    if let last = model?.lastCheck {
        switch last.result {
        case .upToDate, .notModified:
            return "Browxai \(input.runningVersion) is up to date. Last checked \(time(last.at))."
        case .available:
            return "The last check at \(time(last.at)) found a newer version. Check again to see it."
        case .failed:
            return "The last check at \(time(last.at)) got no answer."
        }
    }
    if model?.stateProblem != nil {
        return "Automatic checks are off because the update state file could not be used."
    }
    if model?.autoCheck == false {
        return "Automatic checks are off. Not checked yet."
    }
    return "Not checked yet. Browxai checks once a day."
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
func updateAvailableHint(_ model: UpdateModel?) -> String? {
    updateAvailableVersion(model).map { "Update available: \($0)" }
}

/// The page "Release notes" opens. Nil opens the list of every release
/// (`releaseNotesURLString`). A tag opens that release's pinned page, and only a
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
    let statusState: PopoverRowState
    let checkButton: CompanionButton
    /// The offered version, when there is one.
    let availableVersion: String?
    /// One short line under the version.
    let availableDetail: String?
    /// "Release notes" for the offered version's pinned page.
    let releaseNotes: CompanionButton?
    /// Always nil here: installing arrives with the download and install work.
    let installAction: CompanionButton?
    /// The state file problem, in full, when the file cannot be used.
    let problem: String?
    let autoCheck: UpdateToggle
    let autoInstall: UpdateToggle
}

func buildUpdateSection(_ input: UpdateSectionInput) -> UpdateSection {
    let phase = updateDisplayPhase(input)
    let model = input.model
    let offer = currentUpdateOffer(model)
    let version = phase.version

    var notes: CompanionButton? = nil
    if let offer = offer, offer.htmlURL == pinnedReleasePageURLString(tag: offer.tag),
        latestChannelTagVersion(offer.tag) != nil
    {
        notes = CompanionButton(title: "Release notes", action: .openReleaseNotes(tag: offer.tag), enabled: true)
    }

    let problem = model?.stateProblem
    let autoOn = model?.autoCheck ?? false
    let autoDetail: String
    if problem != nil {
        autoDetail = updateAutoCheckLockedDetail
    } else {
        autoDetail = autoOn ? updateAutoCheckOnDetail : updateAutoCheckOffDetail
    }
    let canWrite = model != nil && problem == nil && !input.savingToggle
    return UpdateSection(
        statusLine: updateStatusLine(input),
        statusState: updateStatusState(input),
        checkButton: CompanionButton(
            title: updateCheckButtonTitle, action: .checkForUpdates, enabled: updateCommandEnabled(phase)),
        availableVersion: version,
        availableDetail: version == nil ? nil : updateAvailableDetail,
        releaseNotes: version == nil ? nil : notes,
        installAction: nil,
        problem: problem,
        autoCheck: UpdateToggle(
            title: updateAutoCheckTitle, isOn: autoOn, enabled: canWrite, detail: autoDetail,
            action: canWrite ? .setUpdateAutoCheck(!autoOn) : .none),
        autoInstall: UpdateToggle(
            title: updateAutoInstallTitle, isOn: false, enabled: false, detail: updateAutoInstallDetail, action: .none))
}

// MARK: - Messages

/// The line for a refused "Check for Updates...".
func updateRefusalMessage(_ decision: ManualUpdateDecision, now: Date, timeZone: TimeZone = .current) -> String? {
    switch decision {
    case .run: return nil
    case .busy: return "A check is already running."
    case .tooSoon(let until):
        return "Browxai checked less than a minute ago. Try again after \(updateTimeText(until, now: now, timeZone: timeZone))."
    case .rateLimited(let until):
        return "GitHub asked Browxai to wait. Try again after \(updateTimeText(until, now: now, timeZone: timeZone))."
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
func updateAutoCheckMessage(_ result: UpdateAutoCheckResult, on: Bool) -> String {
    switch result {
    case .refused(let message), .saved(.refused(let message)):
        return message
    case .saved(.written), .saved(.unchanged):
        return on
            ? "Automatic update checks are on."
            : "Automatic update checks are off. Browxai makes no update request until you check by hand."
    }
}
