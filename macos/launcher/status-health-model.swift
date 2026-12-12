// Pure model for the Browxai.app Health pane, Overview summary line, Copy report,
// and the Swift detector evaluation matching src/doctor/findings-from.ts
// (RFC 0024 sections 2, 5, 7 and 10). Foundation only, no AppKit, no IO.
//
// Rules:
// - An absent fact (`nil`) means not probed, never false, so unprobed checks raise
//   nothing.
// - `doctorFindingsFrom(facts:surface:)` evaluates the exact 36 detectors from
//   `src/doctor/findings-from.ts` against `doctorFindingSpecs` from
//   `status-doctor-findings.generated.swift`.
// - Before `completedOnce` (`FirstRunPhase.firstRun`), step-mapped findings soften
//   to a neutral setup state and Overview says "Finish setting up". Findings with
//   no step keep their real severity in both phases, so first-run softening never
//   hides a real failure.
// - Copy report emits only finding codes, severities, sanitized environment fields,
//   and sanitized scalar/count facts: never file paths, user names, titles, app
//   names, origins, or tokens.

import Foundation

// MARK: - Equatable conformance for generated finding specs

extension DoctorFindingSpec: Equatable {
    static func == (lhs: DoctorFindingSpec, rhs: DoctorFindingSpec) -> Bool {
        lhs.code == rhs.code
            && lhs.area == rhs.area
            && lhs.severity == rhs.severity
            && lhs.detect == rhs.detect
            && lhs.step == rhs.step
            && lhs.surfaces == rhs.surfaces
            && lhs.platforms == rhs.platforms
            && lhs.appFix == rhs.appFix
            && lhs.cliFix == rhs.cliFix
            && lhs.titleKey == rhs.titleKey
            && lhs.bodyKey == rhs.bodyKey
            && lhs.details == rhs.details
    }
}

// MARK: - Facts and detectors (mirrors src/doctor/findings-from.ts)

enum DoctorInstallKind: String, CaseIterable, Equatable {
    case npm, runtime, app
}

enum DoctorScreenRecordingFact: String, CaseIterable, Equatable {
    case held
    case missing
    case needsRelaunch = "needs-relaunch"
}

enum DoctorApprovalsChannelFact: String, CaseIterable, Equatable {
    case ready
    case waiting
    case offFailed = "off-failed"
    case offAnotherInstance = "off-another-instance"
    case offUnsigned = "off-unsigned"
}

/// Every fact a doctor detector reads. Field names mirror `DoctorFacts` in
/// `src/doctor/findings-from.ts`. `nil` means not probed.
struct DoctorFacts: Equatable {
    var platform: DoctorFindingPlatform = .macos
    var installKind: DoctorInstallKind? = nil
    var nodeMajor: Int? = nil
    var installCliBuilt: Bool? = nil
    var appInstalled: Bool? = nil
    var appSignatureValid: Bool? = nil
    var appInApplications: Bool? = nil
    var commandOnPath: Bool? = nil
    var commandShadowed: Bool? = nil
    var serviceRegistered: Bool? = nil
    var serviceNeedsApproval: Bool? = nil
    var serviceRunning: Bool? = nil
    var serviceAnswering: Bool? = nil
    var capabilitiesEffective: [String]? = nil
    var helperRunning: Bool? = nil
    var permissionAccessibility: Bool? = nil
    var permissionScreenRecording: DoctorScreenRecordingFact? = nil
    var approvalsChannel: DoctorApprovalsChannelFact? = nil
    var approvalsTokenValid: Bool? = nil
    var ownerAuthAvailable: Bool? = nil
    var clientsConnected: [String]? = nil
    var clientsStale: [String]? = nil
    var clientsOwnServer: [String]? = nil
    var consentRecordedVersion: Int? = nil
    var consentCurrentVersion: Int? = nil
    var settingsFailedClosed: Bool? = nil
    var settingsSavedListNarrows: Bool? = nil
    var browserAvailable: Bool? = nil
    var workspaceWritable: Bool? = nil
    var desktopAppsListed: Int? = nil
    var desktopAtspiReachable: Bool? = nil
    var credentialsProviderFound: Bool? = nil
    var windowsLongPathsEnabled: Bool? = nil
    var windowsWorkspacePathLong: Bool? = nil
    var windowsPowershellBlocksScripts: Bool? = nil
    var windowsPathShimOnPath: Bool? = nil
    var windowsInteractiveSession: Bool? = nil
    var windowsOnedriveWorkspace: Bool? = nil
    var windowsDefenderQuarantineHint: Bool? = nil
}

/// The closed set of 36 detector ids implemented by `evaluateDoctorDetector`.
let doctorDetectorIDs: Set<String> = [
    "node-below-22",
    "cli-build-missing",
    "app-signature-invalid",
    "app-outside-applications",
    "command-not-on-path",
    "command-shadowed",
    "service-not-registered",
    "service-needs-approval",
    "service-not-running",
    "service-not-answering",
    "helper-not-running",
    "accessibility-missing",
    "screen-recording-missing",
    "screen-recording-needs-relaunch",
    "approvals-channel-failed",
    "approvals-another-instance",
    "approvals-unsigned",
    "approvals-token-invalid",
    "owner-auth-unavailable",
    "clients-none",
    "client-entry-stale",
    "client-entry-own-server",
    "consent-missing-or-old",
    "settings-failed-closed",
    "saved-list-narrows",
    "browser-unavailable",
    "workspace-not-writable",
    "desktop-no-apps",
    "atspi-unreachable",
    "credentials-provider-missing",
    "windows-long-paths-disabled",
    "windows-powershell-policy-restricted",
    "windows-path-shim-missing",
    "windows-not-interactive-session",
    "windows-onedrive-workspace",
    "windows-defender-quarantine-hint",
]

private func hasEffectiveCapability(_ facts: DoctorFacts, _ capability: String) -> Bool {
    facts.capabilitiesEffective?.contains(capability) ?? false
}

private func isDesktopCapabilityOn(_ facts: DoctorFacts) -> Bool {
    hasEffectiveCapability(facts, "native-desktop")
}

private func isNonEmptyList(_ list: [String]?) -> Bool {
    guard let list = list else { return false }
    return !list.isEmpty
}

private func isConsentPending(_ facts: DoctorFacts) -> Bool {
    guard let current = facts.consentCurrentVersion else { return false }
    guard let recorded = facts.consentRecordedVersion else { return true }
    return recorded < current
}

/// Evaluate one detector id from `src/doctor/findings.json` against `facts`.
func evaluateDoctorDetector(_ detectorID: String, facts f: DoctorFacts) -> Bool {
    switch detectorID {
    case "node-below-22":
        guard let kind = f.installKind, kind != .app, let major = f.nodeMajor else { return false }
        return major < 22
    case "cli-build-missing":
        return f.installCliBuilt == false
    case "app-signature-invalid":
        return f.appInstalled == true && f.appSignatureValid == false
    case "app-outside-applications":
        return f.appInstalled == true && f.appInApplications == false
    case "command-not-on-path":
        return f.commandOnPath == false && f.commandShadowed != true
    case "command-shadowed":
        return f.commandShadowed == true
    case "service-not-registered":
        return f.serviceRegistered == false && f.serviceNeedsApproval != true
    case "service-needs-approval":
        return f.serviceNeedsApproval == true
    case "service-not-running":
        return f.serviceRegistered == true && f.serviceRunning == false
    case "service-not-answering":
        return f.serviceRunning == true && f.serviceAnswering == false
    case "helper-not-running":
        return isDesktopCapabilityOn(f) && f.helperRunning == false
    case "accessibility-missing":
        return isDesktopCapabilityOn(f) && f.permissionAccessibility == false
    case "screen-recording-missing":
        return isDesktopCapabilityOn(f) && f.permissionScreenRecording == .missing
    case "screen-recording-needs-relaunch":
        return isDesktopCapabilityOn(f) && f.permissionScreenRecording == .needsRelaunch
    case "approvals-channel-failed":
        return f.approvalsChannel == .offFailed
    case "approvals-another-instance":
        return f.approvalsChannel == .offAnotherInstance
    case "approvals-unsigned":
        return f.approvalsChannel == .offUnsigned
    case "approvals-token-invalid":
        return f.approvalsTokenValid == false
    case "owner-auth-unavailable":
        return f.ownerAuthAvailable == false
    case "clients-none":
        return f.clientsConnected != nil && !isNonEmptyList(f.clientsConnected)
    case "client-entry-stale":
        return isNonEmptyList(f.clientsStale)
    case "client-entry-own-server":
        return f.appInstalled == true && isNonEmptyList(f.clientsOwnServer)
    case "consent-missing-or-old":
        return isConsentPending(f)
    case "settings-failed-closed":
        return f.settingsFailedClosed == true
    case "saved-list-narrows":
        return f.settingsSavedListNarrows == true
    case "browser-unavailable":
        return f.browserAvailable == false
    case "workspace-not-writable":
        return f.workspaceWritable == false
    case "desktop-no-apps":
        return isDesktopCapabilityOn(f) && f.desktopAppsListed == 0
    case "atspi-unreachable":
        return isDesktopCapabilityOn(f) && f.desktopAtspiReachable == false
    case "credentials-provider-missing":
        return hasEffectiveCapability(f, "credentials") && f.credentialsProviderFound == false
    case "windows-long-paths-disabled":
        return f.windowsLongPathsEnabled == false && f.windowsWorkspacePathLong == true
    case "windows-powershell-policy-restricted":
        return f.windowsPowershellBlocksScripts == true
    case "windows-path-shim-missing":
        return f.windowsPathShimOnPath == false
    case "windows-not-interactive-session":
        return isDesktopCapabilityOn(f) && f.windowsInteractiveSession == false
    case "windows-onedrive-workspace":
        return f.windowsOnedriveWorkspace == true
    case "windows-defender-quarantine-hint":
        return f.windowsDefenderQuarantineHint == true
    default:
        return false
    }
}

/// The findings `facts` raise on one surface, in registry order. Matches
/// `findingsFrom` in `src/doctor/findings-from.ts`.
func doctorFindingsFrom(
    facts: DoctorFacts,
    surface: DoctorFindingSurface,
    specs: [DoctorFindingSpec] = doctorFindingSpecs
) -> [DoctorFindingSpec] {
    specs.filter { spec in
        spec.surfaces.contains(surface)
            && spec.platforms.contains(facts.platform)
            && evaluateDoctorDetector(spec.detect, facts: facts)
    }
}

// MARK: - Mapping app probes into DoctorFacts

/// Additional facts the Health pane can probe beyond `StatusSnapshot` and `FirstRunFacts`.
/// Every optional field defaults to `nil` (not probed), so unprobed checks stay silent.
struct HealthExtraFacts: Equatable {
    var installCliBuilt: Bool? = nil
    var appSignatureValid: Bool? = nil
    var appInApplications: Bool? = nil
    var commandShadowed: Bool? = nil
    /// Effective capabilities when known; when `nil`, derived from `firstRunFacts.desktopAppsEnabled`.
    var capabilitiesEffective: [String]? = nil
    /// Set when Screen Recording was granted in System Settings while the running helper still reports it missing.
    var screenRecordingNeedsRelaunch: Bool = false
    var approvalsTokenValid: Bool? = nil
    var ownerAuthAvailable: Bool? = nil
    var staleClients: [String]? = nil
    var ownServerClients: [String]? = nil
    var settingsFailedClosed: Bool? = nil
    var settingsSavedListNarrows: Bool? = nil
    var browserAvailable: Bool? = nil
    var workspaceWritable: Bool? = nil
    var desktopAppsListed: Int? = nil
    var credentialsProviderFound: Bool? = nil
}

func doctorApprovalsChannelFact(_ state: OperatorHostState) -> DoctorApprovalsChannelFact {
    switch state {
    case .ready: return .ready
    case .waiting: return .waiting
    case .off(.failed): return .offFailed
    case .off(.anotherInstance): return .offAnotherInstance
    case .off(.unsigned): return .offUnsigned
    }
}

/// Build `DoctorFacts` for the macOS app from `FirstRunFacts` (which holds `StatusSnapshot`),
/// optional `SetupRecord`, optional `FirstRunState`, and extra Health probes.
func doctorFactsFrom(
    firstRunFacts: FirstRunFacts,
    firstRunState: FirstRunState? = nil,
    record: SetupRecord? = nil,
    extra: HealthExtraFacts = HealthExtraFacts(),
    defaultsVersion: Int? = setupConsentDefaultsVersion
) -> DoctorFacts {
    let snapshot = firstRunFacts.snapshot
    let registered = firstRunServiceRegistered(snapshot.loginItem)
    let needsApproval: Bool?
    if snapshot.loginItem == .requiresApproval {
        needsApproval = true
    } else if registered != nil {
        needsApproval = false
    } else {
        needsApproval = nil
    }

    let capabilities = extra.capabilitiesEffective ?? (firstRunFacts.desktopAppsEnabled ? ["native-desktop"] : [])

    let helperRunning: Bool
    let accessibility: Bool?
    let screenRecording: DoctorScreenRecordingFact?
    switch snapshot.helper {
    case .notRunning, .unreachable:
        helperRunning = false
        accessibility = nil
        screenRecording = nil
    case .reachable(let summary):
        helperRunning = !summary.stopped
        accessibility = summary.accessibility
        if summary.screenRecording {
            screenRecording = .held
        } else {
            screenRecording = extra.screenRecordingNeedsRelaunch ? .needsRelaunch : .missing
        }
    }

    let consentStepDone = firstRunState?.steps.first(where: { $0.id == .consent })?.done == true
    let recordedConsent: Int?
    if let consent = record?.consent {
        recordedConsent = consent.defaultsVersion
    } else if consentStepDone, let current = defaultsVersion {
        recordedConsent = current
    } else {
        recordedConsent = nil
    }

    return DoctorFacts(
        platform: .macos,
        installKind: .app,
        nodeMajor: nil,
        installCliBuilt: extra.installCliBuilt,
        appInstalled: true,
        appSignatureValid: extra.appSignatureValid,
        appInApplications: extra.appInApplications,
        commandOnPath: firstRunFacts.commandOnPath,
        commandShadowed: extra.commandShadowed,
        serviceRegistered: registered,
        serviceNeedsApproval: needsApproval,
        serviceRunning: firstRunServiceRunning(snapshot.daemon),
        serviceAnswering: firstRunFacts.serviceAnswering,
        capabilitiesEffective: capabilities,
        helperRunning: helperRunning,
        permissionAccessibility: accessibility,
        permissionScreenRecording: screenRecording,
        approvalsChannel: doctorApprovalsChannelFact(firstRunFacts.approvals),
        approvalsTokenValid: extra.approvalsTokenValid,
        ownerAuthAvailable: extra.ownerAuthAvailable,
        clientsConnected: firstRunFacts.connectedClients,
        clientsStale: extra.staleClients,
        clientsOwnServer: extra.ownServerClients,
        consentRecordedVersion: recordedConsent,
        consentCurrentVersion: defaultsVersion,
        settingsFailedClosed: extra.settingsFailedClosed,
        settingsSavedListNarrows: extra.settingsSavedListNarrows,
        browserAvailable: extra.browserAvailable,
        workspaceWritable: extra.workspaceWritable,
        desktopAppsListed: extra.desktopAppsListed,
        desktopAtspiReachable: nil,
        credentialsProviderFound: extra.credentialsProviderFound
    )
}

// MARK: - Health finding copy and fix button labels

struct HealthFindingCopy: Equatable {
    let title: String
    let body: String
}

/// Localized titles and one-line bodies read from `doctorFindingSpecs` (`doctor.*` keys in
/// `Localizable.strings`, generated from `src/i18n/catalog-{en,es}.ts`).
func healthFindingCopy(for code: String, strings: AppStrings = .englishFallback) -> HealthFindingCopy {
    if let spec = doctorFindingSpecs.first(where: { $0.code == code }) {
        return HealthFindingCopy(
            title: strings.text(spec.titleKey),
            body: strings.text(spec.bodyKey))
    }
    return HealthFindingCopy(
        title: strings.text("health.finding.fallback.title"),
        body: strings.text("health.finding.fallback.body"))
}

/// Localized button title for each closed app fix action in `DoctorAppFixAction`.
func healthAppFixTitle(_ action: DoctorAppFixAction, strings: AppStrings = .englishFallback) -> String {
    switch action {
    case .downloadApp: return strings.text("health.fix.download-app")
    case .moveToApplications: return strings.text("health.fix.move-to-applications")
    case .installCommandLineTool: return strings.text("health.fix.install-command-line-tool")
    case .showCommandInstalls: return strings.text("health.fix.show-command-installs")
    case .serviceTurnOn: return strings.text("health.fix.service-turn-on")
    case .openLoginItems: return strings.text("health.fix.open-login-items")
    case .serviceStart: return strings.text("health.fix.service-start")
    case .serviceRestart: return strings.text("health.fix.service-restart")
    case .helperStart: return strings.text("health.fix.helper-start")
    case .helperRestart: return strings.text("health.fix.helper-restart")
    case .requestAccessibility: return strings.text("health.fix.request-accessibility")
    case .requestScreenRecording: return strings.text("health.fix.request-screen-recording")
    case .appRestart: return strings.text("health.fix.app-restart")
    case .showOtherCopy: return strings.text("health.fix.show-other-copy")
    case .openTouchIdSettings: return strings.text("health.fix.open-touch-id-settings")
    case .connectClient: return strings.text("health.fix.connect-client")
    case .repairClientEntry: return strings.text("health.fix.repair-client-entry")
    case .useServiceEntry: return strings.text("health.fix.use-service-entry")
    case .reviewConsent: return strings.text("health.fix.review-consent")
    case .openAdvanced: return strings.text("health.fix.open-advanced")
    case .repairSavedList: return strings.text("health.fix.repair-saved-list")
    case .openChromeDownload: return strings.text("health.fix.open-chrome-download")
    case .openStorage: return strings.text("health.fix.open-storage")
    case .openDesktopApps: return strings.text("health.fix.open-desktop-apps")
    case .openCredentials: return strings.text("health.fix.open-credentials")
    }
}

// MARK: - Health pane model

/// Display state of one Health row, taking first-run softening into account.
enum HealthFindingDisplayState: Equatable {
    /// Before first setup completes, a step-mapped finding renders neutrally.
    case setupStep
    case blocking
    case attention
    case info
}

struct HealthFinding: Equatable {
    let spec: DoctorFindingSpec
    var code: String { spec.code }
    var area: String { spec.area }
    var severity: DoctorFindingSeverity { spec.severity }
    let displayState: HealthFindingDisplayState
    let title: String
    let body: String
    let appFix: DoctorAppFixAction
    let fixButtonTitle: String
    /// Lines for the Details disclosure (finding code plus declared detail fields).
    let details: [String]
}

struct HealthEnvironment: Equatable {
    let appVersion: String
    let macOSVersion: String
    let architecture: String
}

enum OverviewHealthTone: Equatable {
    /// Fresh install before setup completes, with no non-step failures.
    case neutral
    /// Setup complete and no blocking or attention findings.
    case healthy
    /// One or more blocking or attention findings.
    case attention
}

enum OverviewHealthTarget: Equatable {
    case setup
    case health
}

struct OverviewHealthSummary: Equatable {
    let text: String
    let tone: OverviewHealthTone
    let problemCount: Int
    let target: OverviewHealthTarget
}

struct HealthModel: Equatable {
    let phase: FirstRunPhase
    let facts: DoctorFacts
    /// Matched `.app` registry specs, in registry order.
    let specs: [DoctorFindingSpec]
    /// Health pane rows ordered worst first, each with one clear `appFix`.
    let findings: [HealthFinding]
    /// Count of blocking and attention rows (excludes `.info` and softened `.setupStep` rows).
    let problemCount: Int
    /// One-line summary for the Overview pane.
    let overviewSummary: OverviewHealthSummary
    /// Plain-text report for Copy report (codes and sanitized facts only).
    let copyReport: String
}

private func healthDisplayState(
    for spec: DoctorFindingSpec,
    phase: FirstRunPhase
) -> HealthFindingDisplayState {
    if phase == .firstRun && spec.step != nil {
        return .setupStep
    }
    switch spec.severity {
    case .blocking: return .blocking
    case .attention: return .attention
    case .info: return .info
    }
}

private func healthDisplayRank(_ state: HealthFindingDisplayState) -> Int {
    switch state {
    case .blocking: return 0
    case .attention: return 1
    case .setupStep: return 2
    case .info: return 3
    }
}

private func healthSeverityRank(_ severity: DoctorFindingSeverity) -> Int {
    switch severity {
    case .blocking: return 0
    case .attention: return 1
    case .info: return 2
    }
}

private func isHealthProblem(_ state: HealthFindingDisplayState) -> Bool {
    state == .blocking || state == .attention
}

/// Overview summary line (RFC 0024 sections 5.3 and 7):
/// - Fresh install with no real non-step failures: "Finish setting up" (neutral).
/// - Any blocking or attention problem: "1 thing needs attention" / "N things need attention".
/// - Setup complete with no problems: "All good" (healthy).
func overviewHealthSummary(
    phase: FirstRunPhase,
    findings: [HealthFinding],
    strings: AppStrings = .englishFallback
) -> OverviewHealthSummary {
    let problems = findings.filter { isHealthProblem($0.displayState) }.count
    if problems > 0 {
        let text = problems == 1
            ? strings.text("doctor.attention.one", ["count": "1"])
            : strings.text("doctor.attention.other", ["count": String(problems)])
        return OverviewHealthSummary(text: text, tone: .attention, problemCount: problems, target: .health)
    }
    if phase == .firstRun {
        return OverviewHealthSummary(
            text: strings.text("health.overview.finish-setup"), tone: .neutral, problemCount: 0, target: .setup)
    }
    return OverviewHealthSummary(
        text: strings.text("health.overview.all-good"), tone: .healthy, problemCount: 0, target: .health)
}

/// Build the Health pane model from `DoctorFacts` and `FirstRunPhase`.
func buildHealthModel(
    facts: DoctorFacts,
    phase: FirstRunPhase,
    environment: HealthEnvironment = HealthEnvironment(
        appVersion: "unknown", macOSVersion: "unknown", architecture: "unknown"),
    detailValues: [String: String] = [:],
    strings: AppStrings = .englishFallback
) -> HealthModel {
    let matchedSpecs = doctorFindingsFrom(facts: facts, surface: .app)
    let rawFindings: [HealthFinding] = matchedSpecs.compactMap { spec in
        guard let fix = spec.appFix else { return nil }
        let copy = healthFindingCopy(for: spec.code, strings: strings)
        var detailLines = [strings.text("health.detail.code", ["code": spec.code])]
        for key in spec.details {
            if let value = detailValues[key], !value.isEmpty {
                detailLines.append("\(key): \(value)")
            }
        }
        return HealthFinding(
            spec: spec,
            displayState: healthDisplayState(for: spec, phase: phase),
            title: copy.title,
            body: copy.body,
            appFix: fix,
            fixButtonTitle: healthAppFixTitle(fix, strings: strings),
            details: detailLines
        )
    }

    let ordered = rawFindings.enumerated().sorted {
        (healthDisplayRank($0.element.displayState), $0.offset)
            < (healthDisplayRank($1.element.displayState), $1.offset)
    }.map(\.element)

    let summary = overviewHealthSummary(phase: phase, findings: ordered, strings: strings)
    let report = healthCopyReport(
        facts: facts, specs: matchedSpecs, phase: phase, environment: environment)

    return HealthModel(
        phase: phase,
        facts: facts,
        specs: matchedSpecs,
        findings: ordered,
        problemCount: summary.problemCount,
        overviewSummary: summary,
        copyReport: report
    )
}

/// Build the Health pane model from `FirstRunFacts` (including `StatusSnapshot`)
/// and `FirstRunState`.
func buildHealthModel(
    firstRunFacts: FirstRunFacts,
    firstRunState: FirstRunState,
    record: SetupRecord? = nil,
    extra: HealthExtraFacts = HealthExtraFacts(),
    macOSVersion: String = "unknown",
    architecture: String = "unknown",
    detailValues: [String: String] = [:],
    defaultsVersion: Int? = setupConsentDefaultsVersion,
    strings: AppStrings = .englishFallback
) -> HealthModel {
    let facts = doctorFactsFrom(
        firstRunFacts: firstRunFacts,
        firstRunState: firstRunState,
        record: record,
        extra: extra,
        defaultsVersion: defaultsVersion
    )
    let env = HealthEnvironment(
        appVersion: firstRunFacts.snapshot.appVersion,
        macOSVersion: macOSVersion,
        architecture: architecture
    )
    return buildHealthModel(
        facts: facts,
        phase: firstRunState.phase,
        environment: env,
        detailValues: detailValues,
        strings: strings
    )
}

// MARK: - Copy report (strictly sanitized)

private func isSafeVersionToken(_ value: String) -> Bool {
    guard !value.isEmpty, value.count <= 40 else { return false }
    guard let first = value.unicodeScalars.first, first.value >= 0x30, first.value <= 0x39 else {
        return false
    }
    for scalar in value.unicodeScalars {
        let ok =
            (scalar.value >= 0x30 && scalar.value <= 0x39)
            || (scalar.value >= 0x41 && scalar.value <= 0x5A)
            || (scalar.value >= 0x61 && scalar.value <= 0x7A)
            || scalar == "." || scalar == "-" || scalar == "+"
        if !ok { return false }
    }
    return !value.lowercased().contains(".app")
}

private func sanitizeHealthVersion(_ value: String) -> String {
    let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
    return isSafeVersionToken(trimmed) ? trimmed : "unknown"
}

private func sanitizeHealthArchitecture(_ value: String) -> String {
    switch value.trimmingCharacters(in: .whitespacesAndNewlines) {
    case "arm64": return "arm64"
    case "x86_64": return "x86_64"
    case "arm64e": return "arm64e"
    default: return "unknown"
    }
}

private func isValidFindingCode(_ code: String) -> Bool {
    let parts = code.split(separator: ".", omittingEmptySubsequences: false)
    guard parts.count == 2 else { return false }
    for part in parts {
        guard !part.isEmpty else { return false }
        for scalar in part.unicodeScalars {
            let ok =
                (scalar.value >= 0x61 && scalar.value <= 0x7A)
                || (scalar.value >= 0x30 && scalar.value <= 0x39)
                || scalar == "-"
            if !ok { return false }
        }
    }
    return true
}

private func boolToken(_ value: Bool) -> String {
    value ? "true" : "false"
}

/// Structured plain-text diagnostic report for "Copy report" (RFC 0024 sections 5.3 and 10).
/// Contains only validated finding codes, severities, sanitized version/arch metadata,
/// and sanitized scalar/count facts: never file paths, titles, app names, origins, or secrets.
func healthCopyReport(
    facts: DoctorFacts,
    specs: [DoctorFindingSpec],
    phase: FirstRunPhase,
    environment: HealthEnvironment
) -> String {
    var lines: [String] = [
        "browxai-health-report: v1",
        "app: \(sanitizeHealthVersion(environment.appVersion))",
        "macos: \(sanitizeHealthVersion(environment.macOSVersion))",
        "arch: \(sanitizeHealthArchitecture(environment.architecture))",
        "phase: \(phase == .firstRun ? "first-run" : "set-up")",
        "facts:",
        "  platform: \(facts.platform.rawValue)",
    ]

    if let kind = facts.installKind { lines.append("  install.kind: \(kind.rawValue)") }
    if let nodeMajor = facts.nodeMajor { lines.append("  node.major: \(nodeMajor)") }
    if let cliBuilt = facts.installCliBuilt { lines.append("  install.cliBuilt: \(boolToken(cliBuilt))") }
    if let installed = facts.appInstalled { lines.append("  app.installed: \(boolToken(installed))") }
    if let sig = facts.appSignatureValid { lines.append("  app.signatureValid: \(boolToken(sig))") }
    if let inApps = facts.appInApplications { lines.append("  app.inApplications: \(boolToken(inApps))") }
    if let onPath = facts.commandOnPath { lines.append("  command.onPath: \(boolToken(onPath))") }
    if let shadowed = facts.commandShadowed { lines.append("  command.shadowed: \(boolToken(shadowed))") }
    if let registered = facts.serviceRegistered { lines.append("  service.registered: \(boolToken(registered))") }
    if let approval = facts.serviceNeedsApproval { lines.append("  service.needsApproval: \(boolToken(approval))") }
    if let running = facts.serviceRunning { lines.append("  service.running: \(boolToken(running))") }
    if let answering = facts.serviceAnswering { lines.append("  service.answering: \(boolToken(answering))") }
    if let caps = facts.capabilitiesEffective {
        lines.append("  capabilities.count: \(caps.count)")
        lines.append("  capabilities.desktopApps: \(boolToken(caps.contains("native-desktop")))")
        lines.append("  capabilities.credentials: \(boolToken(caps.contains("credentials")))")
    }
    if let helper = facts.helperRunning { lines.append("  helper.running: \(boolToken(helper))") }
    if let ax = facts.permissionAccessibility { lines.append("  permission.accessibility: \(boolToken(ax))") }
    if let sr = facts.permissionScreenRecording { lines.append("  permission.screenRecording: \(sr.rawValue)") }
    if let channel = facts.approvalsChannel { lines.append("  approvals.channel: \(channel.rawValue)") }
    if let tokenValid = facts.approvalsTokenValid { lines.append("  approvals.tokenValid: \(boolToken(tokenValid))") }
    if let ownerAuth = facts.ownerAuthAvailable { lines.append("  ownerAuth.available: \(boolToken(ownerAuth))") }
    if let connected = facts.clientsConnected { lines.append("  clients.connectedCount: \(connected.count)") }
    if let stale = facts.clientsStale { lines.append("  clients.staleCount: \(stale.count)") }
    if let ownServer = facts.clientsOwnServer { lines.append("  clients.ownServerCount: \(ownServer.count)") }
    if let current = facts.consentCurrentVersion {
        let recorded = facts.consentRecordedVersion.map(String.init) ?? "none"
        lines.append("  consent.recordedVersion: \(recorded)")
        lines.append("  consent.currentVersion: \(current)")
    }
    if let failedClosed = facts.settingsFailedClosed {
        lines.append("  settings.failedClosed: \(boolToken(failedClosed))")
    }
    if let narrows = facts.settingsSavedListNarrows {
        lines.append("  settings.savedListNarrows: \(boolToken(narrows))")
    }
    if let browser = facts.browserAvailable { lines.append("  browser.available: \(boolToken(browser))") }
    if let workspace = facts.workspaceWritable { lines.append("  workspace.writable: \(boolToken(workspace))") }
    if let listed = facts.desktopAppsListed { lines.append("  desktop.listedCount: \(listed)") }
    if let atspi = facts.desktopAtspiReachable { lines.append("  desktop.atspiReachable: \(boolToken(atspi))") }
    if let provider = facts.credentialsProviderFound {
        lines.append("  credentials.providerFound: \(boolToken(provider))")
    }

    let orderedSpecs = specs.enumerated().sorted {
        (healthSeverityRank($0.element.severity), $0.offset)
            < (healthSeverityRank($1.element.severity), $1.offset)
    }.map(\.element)

    if orderedSpecs.isEmpty {
        lines.append("findings: none")
    } else {
        lines.append("findings:")
        for spec in orderedSpecs where isValidFindingCode(spec.code) {
            lines.append("  - \(spec.code) (\(spec.severity.rawValue))")
        }
    }

    return lines.joined(separator: "\n")
}

func healthCopyReport(_ model: HealthModel) -> String {
    model.copyReport
}
