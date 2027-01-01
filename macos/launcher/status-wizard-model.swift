// Pure state model for the Browxai.app first-run wizard (RFC 0024 sections 2, 3, 5, 7, 8, 10).
// Foundation only: no AppKit, no file IO, no sockets, no processes.
//
// Rules:
// - Step completion is ALWAYS derived live from `doctorFindingsFrom(facts:surface:.app)`
//   (never stored as "this step is done" for fact-backed steps) and `setupStepState` for
//   person-only steps (`consent`). Wizard and doctor therefore agree by construction.
// - Conditional steps: `permissions` appears ONLY when `native-desktop` is in
//   `capabilities.effective` (RFC 0024 Q3; never from an unapplied draft); `command` is
//   omitted when the Homebrew cask already linked `command.onPath` (RFC 0024 section 9).
//   Step counts have no gaps.
// - Back is available on every step after step 1 and preserves unapplied drafts
//   (`selectedClients`, `desktopApps`) without undoing applied system changes.
// - Finish later is available on every step, saves the app draft position, and records
//   the dismissal so the wizard does not auto-reopen at launch (RFC 0024 Q11).
// - Turning `native-desktop` on or off routes through RFC 0023 S4's
//   `evaluateSettingsBytesGate` and `OwnerAuthenticator`, never bypassing owner auth.
// - "Show an example" builds a sample approval prompt through `status-prompt-model.swift`
//   marked "Example" that sends nothing and records nothing.
// - Done shows "You're all set" ONLY when every required step is done (zero findings map
//   to required steps), and writes `completedOnce` only then; otherwise it shows
//   "Almost there" listing open items with an action button each. "Review setup" returns
//   to step 1.

import Foundation

/// App-local UserDefaults key recording that the person chose "Finish later" in the
/// previous run, so launch auto-open waits for them (RFC 0024 section 3 and Q11).
let appWizardFinishLaterDefaultsKey = "com.kalebtec.browxai.wizard.finish-later.v1"

// MARK: - Steps

/// The section 3 steps of the Browxai.app wizard, in canonical order.
enum AppWizardStep: String, CaseIterable, Equatable {
    case welcome
    case service
    case clients
    case consent
    case permissions
    case command
    case done

    /// Matching step id in the shared setup record (`SetupStepID`).
    var setupStepID: SetupStepID {
        switch self {
        case .welcome: return .welcome
        case .service: return .service
        case .clients: return .clients
        case .consent: return .consent
        case .permissions: return .permissions
        case .command: return .command
        case .done: return .done
        }
    }

    init?(setupStepID: SetupStepID) {
        switch setupStepID {
        case .welcome: self = .welcome
        case .service: self = .service
        case .clients: self = .clients
        case .consent: self = .consent
        case .permissions: self = .permissions
        case .command: self = .command
        case .done: self = .done
        case .device, .appOffer, .browser, .check: return nil
        }
    }

    func title(strings: AppStrings = .englishFallback) -> String {
        switch self {
        case .welcome: return strings.text("wizard.step.welcome")
        case .service: return strings.text("wizard.step.service")
        case .clients: return strings.text("wizard.step.clients")
        case .consent: return strings.text("wizard.step.consent")
        case .permissions: return strings.text("wizard.step.permissions")
        case .command: return strings.text("wizard.step.command")
        case .done: return strings.text("wizard.step.done")
        }
    }

    var title: String {
        title(strings: .englishFallback)
    }

    /// Whether this step must be done before Done shows "You're all set" and sets
    /// `completedOnce`. `permissions` is required whenever it is included in the step list.
    var isRequired: Bool {
        switch self {
        case .service, .consent, .permissions: return true
        case .welcome, .clients, .command, .done: return false
        }
    }
}

// MARK: - Language choice

/// Language picker selection on the Welcome step (RFC 0024 sections 2.4 and 3).
enum AppWizardLanguageChoice: Equatable, CaseIterable {
    case system
    case english
    case spanish

    func label(strings: AppStrings = .englishFallback) -> String {
        switch self {
        case .system: return strings.text("wizard.language.system")
        case .english: return strings.text("wizard.language.english")
        case .spanish: return strings.text("wizard.language.spanish")
        }
    }

    var label: String {
        label(strings: .englishFallback)
    }

    var setupLanguage: SetupLanguage? {
        switch self {
        case .system: return nil
        case .english: return .en
        case .spanish: return .es
        }
    }

    var recordChange: SetupRecordUpdate.LanguageChange {
        switch self {
        case .system: return .clear
        case .english: return .set(.en)
        case .spanish: return .set(.es)
        }
    }

    init(recordLanguage: SetupLanguage?) {
        switch recordLanguage {
        case nil: self = .system
        case .en?: self = .english
        case .es?: self = .spanish
        }
    }
}

// MARK: - Live facts input

/// Live system facts fed into the app wizard model. Probes fill this struct; the model
/// maps it into `DoctorFacts` and evaluates `doctorFindingsFrom(facts:surface:.app)`.
struct AppWizardFacts: Equatable {
    var snapshot: StatusSnapshot
    /// `service.answering`: daemon socket answered MCP `initialize`.
    var serviceAnswering: Bool? = nil
    /// `capabilities.effective`: capability list the daemon starts with.
    var capabilitiesEffective: [String] = defaultCapabilityNames
    /// `clients.connected`: ids of clients pointing at this install.
    var connectedClients: [String]? = nil
    /// `clients.stale`: ids of clients whose entry points to a missing path.
    var staleClients: [String]? = nil
    /// `clients.ownServer`: ids of clients running their own server.
    var ownServerClients: [String]? = nil
    /// `command.onPath`: `browxai` resolves to this install on login-shell PATH.
    var commandOnPath: Bool? = nil
    /// `command.shadowed`: another `browxai` comes first on PATH.
    var commandShadowed: Bool? = nil
    /// True when the Homebrew cask manages and already linked the `browxai` command.
    var commandLinkedByCask: Bool = false
    /// Human-readable description of the target install folder, e.g. "in your personal bin folder".
    var commandTargetDescription: String? = nil
    /// `approvals.channel`.
    var approvals: OperatorHostState = .waiting
    var approvalsEverReady: Bool = false
    /// Granted in System Settings while the running helper still reports it missing.
    var screenRecordingNeedsRelaunch: Bool = false
    /// True when Accessibility was previously requested and denied, so the row offers Open Settings.
    var accessibilityDenied: Bool = false
    /// True when Screen Recording was previously requested and denied, so the row offers Open Settings.
    var screenRecordingDenied: Bool = false
    /// Inline MCP client detections (CLI and JSON clients).
    var cliClientDetections: [McpClientDetection] = []
    var jsonClientDetections: [McpJsonDetection] = []
    /// Packaged launcher wrapper path inside Browxai.app, or nil when absent.
    var wrapperPath: String? = nil
    /// False when this app is not in an Applications folder, so its path must not be copied out.
    var launcherInstalled = true
    /// Current raw bytes of `daemon-settings.json` on disk (nil when absent), used to
    /// evaluate RFC 0023 S4's `evaluateSettingsBytesGate` for the `native-desktop` toggle.
    var currentSettingsData: Data? = nil
    /// `BROWX_CAPABILITIES` inherited from the launch environment (nil when unset), used so
    /// toggling `native-desktop` preserves an inherited narrowing via `capabilityToggleNextList`.
    var inheritedCapabilities: [String]? = nil

    var effectiveDesktopAppsEnabled: Bool {
        capabilitiesEffective.contains("native-desktop")
    }
}

/// Draft choices held in memory and persisted to `drafts.app` in `setup-record.json`.
struct AppWizardDraftState: Equatable {
    var selectedClients: [String] = []
    var desktopApps: Bool? = nil

    func toSetupDraft(step: AppWizardStep) -> SetupDraft {
        SetupDraft(
            step: step.setupStepID,
            selectedClients: selectedClients.isEmpty ? nil : selectedClients,
            deviceKind: nil,
            desktopApps: desktopApps
        )
    }
}

/// Mutable session state for one open app wizard window.
struct AppWizardSessionState: Equatable {
    var currentStep: AppWizardStep = .welcome
    var draft: AppWizardDraftState = AppWizardDraftState()
    var showingExamplePrompt: Bool = false
    var resumeNotice: String? = nil
    var pendingAction: PendingAction? = nil
    var serviceFeedback: ActionFeedback? = nil
    var clientsFeedback: String? = nil
    var consentFeedback: String? = nil
    var permissionsFeedback: String? = nil
    var commandFeedback: String? = nil
    /// The setup record could not be written, so progress will not be there next time.
    var recordFailure: String? = nil

    /// The desktop apps change is being authenticated or saved: its outcome decides the next step.
    var isSavingConsent: Bool {
        currentStep == .consent && (pendingAction == .capabilityWrite || pendingAction == .capabilityAuthentication)
    }
}

/// Entry mode when opening the app wizard.
enum AppWizardOpenMode: Equatable {
    /// Launch-time open: opens at Welcome on a fresh install, or resumes from a saved draft.
    case firstLaunch
    /// Explicit resume from popover "Finish setup" or Overview: jumps to the first open step.
    case resume
    /// "Review setup" or Settings -> "Set up again": starts at step 1 (Welcome).
    case review
}

/// Side-effect descriptor returned by pure wizard transitions so the caller writes the
/// shared setup record and launch-dismissal flag without putting IO in the model.
struct AppWizardRecordEffect: Equatable {
    /// Patch to write via `writeSetupRecord`, or nil when nothing in the record changes.
    var recordUpdate: SetupRecordUpdate? = nil
    /// When non-nil, update `appWizardFinishLaterDefaultsKey` to this boolean value.
    var setFinishLaterFlag: Bool? = nil
    /// True when the transition closes the wizard window.
    var shouldClose: Bool = false
}

struct AppWizardTransition: Equatable {
    let state: AppWizardSessionState
    let effect: AppWizardRecordEffect
}

// MARK: - Launch auto-open rule (RFC 0024 section 3, section 8, Q11)

/// Whether the app opens the wizard automatically at launch.
/// Auto-opens ONLY when:
/// - `completedOnce` is absent from the setup record,
/// - the person did not press "Finish later" in the last run,
/// - legacy flag migration did not suppress the wizard (`.finishRow` or `.writeCompleted`),
/// - no approval prompt is currently on screen (RFC 0024 section 8).
/// A quit or crash mid-wizard without pressing "Finish later" keeps `finishedLaterLastRun`
/// false, so the wizard reopens at the next launch.
func shouldAutoOpenAppWizard(
    record: SetupRecord?,
    finishedLaterLastRun: Bool,
    legacyFlagOutcome: SetupLegacyFlagOutcome = .none,
    approvalPromptActive: Bool
) -> Bool {
    if record?.completedOnce != nil { return false }
    if finishedLaterLastRun { return false }
    if legacyFlagOutcome == .finishRow || legacyFlagOutcome == .writeCompleted { return false }
    if approvalPromptActive { return false }
    return true
}

// MARK: - Mapping wizard facts to DoctorFacts and applicable steps

/// True when the Desktop permissions step applies (RFC 0024 Q3): `native-desktop` is in
/// `capabilities.effective` (never from an unapplied draft).
func appWizardPermissionsStepApplies(facts: AppWizardFacts) -> Bool {
    facts.effectiveDesktopAppsEnabled
}

/// Displayed state of the desktop apps switch on the Consent step.
func appWizardConsentSwitchState(facts: AppWizardFacts, draft: AppWizardDraftState) -> Bool {
    draft.desktopApps ?? facts.effectiveDesktopAppsEnabled
}

/// Ordered steps that apply right now, with no gaps in the step counter.
/// - `permissions` is included ONLY when `native-desktop` is in `capabilities.effective`.
/// - `command` is omitted when the Homebrew cask already linked `command.onPath`.
func appWizardApplicableSteps(facts: AppWizardFacts) -> [AppWizardStep] {
    var steps: [AppWizardStep] = [.welcome, .service, .clients, .consent]
    if appWizardPermissionsStepApplies(facts: facts) {
        steps.append(.permissions)
    }
    let skipCommandForCask = facts.commandLinkedByCask && facts.commandOnPath == true
    if !skipCommandForCask {
        steps.append(.command)
    }
    steps.append(.done)
    return steps
}

/// Build `DoctorFacts` for `doctorFindingsFrom(facts:surface:.app)` strictly from live
/// effective facts and the shared setup record. Never elevates draft choices into
/// effective capabilities.
func appWizardDoctorFacts(
    facts: AppWizardFacts,
    record: SetupRecord?,
    defaultsVersion: Int = setupConsentDefaultsVersion
) -> DoctorFacts {
    let capabilities = facts.capabilitiesEffective

    let firstRun = FirstRunFacts(
        snapshot: facts.snapshot,
        serviceAnswering: facts.serviceAnswering,
        desktopAppsEnabled: facts.effectiveDesktopAppsEnabled,
        connectedClients: facts.connectedClients,
        commandOnPath: facts.commandOnPath,
        approvals: facts.approvals,
        approvalsEverReady: facts.approvalsEverReady
    )
    let extra = HealthExtraFacts(
        commandShadowed: facts.commandShadowed,
        capabilitiesEffective: capabilities,
        screenRecordingNeedsRelaunch: facts.screenRecordingNeedsRelaunch,
        staleClients: facts.staleClients,
        ownServerClients: facts.ownServerClients
    )
    return doctorFactsFrom(
        firstRunFacts: firstRun,
        firstRunState: nil,
        record: record,
        extra: extra,
        defaultsVersion: defaultsVersion
    )
}

// MARK: - Live step evaluation via findingsFrom

struct AppWizardStepStatus: Equatable {
    let step: AppWizardStep
    let title: String
    let required: Bool
    let done: Bool
    let skipped: Bool
    /// Findings from `doctorFindingsFrom(facts:surface:.app)` that map to this step.
    let findings: [DoctorFindingSpec]
    /// Human status label ("Done", "Done in the command line on 6 December", "Not set up yet", "Skipped for now").
    let statusLabel: String
}

/// Evaluate every applicable step live from `doctorFindingsFrom(facts:surface:.app)` and
/// the shared setup record. Never reads a stored "step done" bit for fact-backed steps.
func evaluateAppWizardSteps(
    facts: AppWizardFacts,
    record: SetupRecord?,
    defaultsVersion: Int = setupConsentDefaultsVersion,
    timeZone: TimeZone = .current,
    strings: AppStrings = .englishFallback
) -> (steps: [AppWizardStepStatus], allFindings: [DoctorFindingSpec]) {
    let applicable = appWizardApplicableSteps(facts: facts)
    let doctorFacts = appWizardDoctorFacts(
        facts: facts, record: record, defaultsVersion: defaultsVersion)
    let allFindings = doctorFindingsFrom(facts: doctorFacts, surface: .app)
    let phase: FirstRunPhase = record?.completedOnce == nil ? .firstRun : .setUp

    var evaluated: [AppWizardStepStatus] = []
    for step in applicable where step != .done {
        let stepFindings = allFindings.filter { $0.step == step.setupStepID.rawValue }
        let factsDone: Bool?
        switch step {
        case .welcome:
            factsDone = true
        case .service:
            factsDone = stepFindings.isEmpty && doctorFacts.serviceRunning == true
        case .clients:
            let hasConnected = doctorFacts.clientsConnected.map { !$0.isEmpty } ?? false
            factsDone = stepFindings.isEmpty && hasConnected
        case .consent:
            factsDone = nil
        case .permissions:
            let bothHeld =
                doctorFacts.permissionAccessibility == true
                && doctorFacts.permissionScreenRecording == .held
                && doctorFacts.helperRunning != false
            factsDone = stepFindings.isEmpty && bothHeld
        case .command:
            factsDone = stepFindings.isEmpty && doctorFacts.commandOnPath == true
        case .done:
            factsDone = false
        }

        let recordState = setupStepState(
            step.setupStepID, record: record, defaultsVersion: defaultsVersion, factsDone: factsDone)
        // Reality always wins: if a finding still maps to a step, it is never done.
        let done = recordState.done && stepFindings.isEmpty
        let skipped = recordState.skipped && !done

        let label: String
        if done {
            label = setupDoneLabel(recordState.doneBy, viewedFrom: .app, timeZone: timeZone, strings: strings)
        } else if skipped {
            label = strings.text("first-run.status.skipped")
        } else if phase == .setUp && step.isRequired {
            label = strings.text("first-run.status.needs-attention")
        } else {
            label = strings.text("first-run.status.not-set-up")
        }

        evaluated.append(
            AppWizardStepStatus(
                step: step,
                title: step.title(strings: strings),
                required: step.isRequired,
                done: done,
                skipped: skipped,
                findings: done ? [] : stepFindings,
                statusLabel: label
            )
        )
    }

    let requiredDone = evaluated.allSatisfy { !$0.required || $0.done }
    evaluated.append(
        AppWizardStepStatus(
            step: .done,
            title: requiredDone
                ? strings.text("wizard.done.title.all-set")
                : strings.text("wizard.done.title.almost-there"),
            required: false,
            done: requiredDone,
            skipped: false,
            findings: [],
            statusLabel: requiredDone
                ? strings.text("first-run.status.done")
                : strings.text("wizard.done.title.almost-there")
        )
    )
    return (evaluated, allFindings)
}

// MARK: - RFC 0023 S4 gate for the native-desktop toggle

/// Result of proposing a `native-desktop` toggle against `daemon-settings.json` bytes,
/// evaluated strictly through RFC 0023 S4's `evaluateSettingsBytesGate`.
/// S12's safe writer compares on-disk bytes against `expectedBeforeBytes` before writing
/// `proposedAfterBytes`.
struct AppWizardDesktopAppsProposal: Equatable {
    let enableDesktopApps: Bool
    /// Exact raw bytes of `daemon-settings.json` passed into the S4 gate.
    let expectedBeforeBytes: Data?
    let proposedSettings: DaemonSettings?
    /// Validated replacement bytes for `daemon-settings.json`, or nil on refusal.
    let proposedAfterBytes: Data?
    /// Gate decision from `evaluateSettingsBytesGate`. Fails closed to `.owner` with
    /// `invalidCode != nil` whenever `expectedBeforeBytes` or `proposedAfterBytes` is invalid.
    let decision: SettingsGateDecision
}

/// Outcome of driving the consent step's S4 gate and optional settings write before
/// calling `wizardConfirmConsent`.
enum AppWizardConsentOutcome: Equatable {
    /// Gate and any required settings write succeeded. `expectedBeforeBytes` and
    /// `proposedAfterBytes` record the exact byte pair checked by the S4 gate.
    case proceed(expectedBeforeBytes: Data? = nil, proposedAfterBytes: Data? = nil)
    /// The person cancelled the confirmation sheet or owner authentication.
    case cancelled(message: String? = nil)
    /// The S4 gate refused the change or writing `daemon-settings.json` failed.
    case failed(message: String)
}

/// Propose turning `native-desktop` on or off and evaluate the change through RFC 0023 S4's
/// `evaluateSettingsBytesGate`. Reuses the Capabilities pane's exact base-list computation
/// (`capabilityToggleNextList`: `file -> BROWX_CAPABILITIES -> defaults`) so an inherited
/// narrowing is never silently widened. Never bypasses owner authentication or settings validation.
func evaluateWizardDesktopAppsToggle(
    currentSettingsData: Data?,
    enableDesktopApps: Bool,
    inheritedCapabilities: [String]? = nil
) -> AppWizardDesktopAppsProposal {
    var settings: DaemonSettings
    if let existing = currentSettingsData {
        switch parseDaemonSettings(existing) {
        case .failure(let error):
            // Existing settings file cannot be parsed: fail closed through S4 gate.
            return AppWizardDesktopAppsProposal(
                enableDesktopApps: enableDesktopApps,
                expectedBeforeBytes: currentSettingsData,
                proposedSettings: nil,
                proposedAfterBytes: nil,
                decision: SettingsGateDecision(gate: .owner, wideningChanges: [], invalidCode: error.code)
            )
        case .success(let parsed):
            if !parsed.settingDiagnostics.isEmpty {
                return AppWizardDesktopAppsProposal(
                    enableDesktopApps: enableDesktopApps,
                    expectedBeforeBytes: currentSettingsData,
                    proposedSettings: nil,
                    proposedAfterBytes: nil,
                    decision: SettingsGateDecision(
                        gate: .owner, wideningChanges: [], invalidCode: "invalid-setting-value")
                )
            }
            settings = parsed
        }
    } else {
        settings = DaemonSettings(version: daemonSettingsVersionV2)
    }

    settings.capabilities = capabilityToggleNextList(
        name: "native-desktop",
        on: enableDesktopApps,
        settingsFile: settings.capabilities,
        inherited: inheritedCapabilities
    )

    switch encodeDaemonSettings(settings) {
    case .failure(let error):
        return AppWizardDesktopAppsProposal(
            enableDesktopApps: enableDesktopApps,
            expectedBeforeBytes: currentSettingsData,
            proposedSettings: settings,
            proposedAfterBytes: nil,
            decision: SettingsGateDecision(gate: .owner, wideningChanges: [], invalidCode: error.code)
        )
    case .success(let encoded):
        let decision = evaluateSettingsBytesGate(beforeData: currentSettingsData, afterData: encoded)
        return AppWizardDesktopAppsProposal(
            enableDesktopApps: enableDesktopApps,
            expectedBeforeBytes: currentSettingsData,
            proposedSettings: settings,
            proposedAfterBytes: encoded,
            decision: decision
        )
    }
}

/// Drive the wizard's `native-desktop` toggle through RFC 0023 S4's gate:
/// 1. Validate and compute `SettingsGateDecision` via `evaluateSettingsBytesGate`.
/// 2. Refuse immediately if `decision.invalidCode != nil`.
/// 3. Show confirmation sheet when `decision.needsSheet`.
/// 4. Authenticate owner via `OwnerAuthenticator` when `decision.needsOwnerAuthentication`.
/// 5. Only on `.proceed` may the S12 writer compare on-disk bytes against
///    `proposal.expectedBeforeBytes` and write `proposal.proposedAfterBytes`.
func runWizardDesktopAppsToggleGate(
    currentSettingsData: Data?,
    enableDesktopApps: Bool,
    inheritedCapabilities: [String]? = nil,
    confirm: (AppWizardDesktopAppsProposal) -> Bool,
    authenticator: OwnerAuthenticator,
    strings: AppStrings = .englishFallback,
    authenticating: () -> Void = {},
    completion: @escaping (CapabilityChangeGateOutcome, AppWizardDesktopAppsProposal) -> Void
) {
    let proposal = evaluateWizardDesktopAppsToggle(
        currentSettingsData: currentSettingsData,
        enableDesktopApps: enableDesktopApps,
        inheritedCapabilities: inheritedCapabilities
    )
    let decision = proposal.decision
    if decision.invalidCode != nil || proposal.proposedAfterBytes == nil {
        completion(
            .refused(strings.text("wizard.consent.cannot-update")),
            proposal
        )
        return
    }
    if decision.needsSheet {
        guard confirm(proposal) else {
            completion(.cancelled, proposal)
            return
        }
    }
    guard decision.needsOwnerAuthentication else {
        completion(.proceed(authenticated: false), proposal)
        return
    }
    authenticating()
    var answered = false
    authenticator.authenticate(reason: settingsOwnerAuthenticationReason(decision)) { result in
        guard !answered else { return }
        answered = true
        if let refusal = settingsOwnerAuthenticationRefusal(result, decision: decision) {
            completion(.refused(refusal), proposal)
        } else {
            completion(.proceed(authenticated: true), proposal)
        }
    }
}

// MARK: - "Show an example" approval prompt (side-effect-free)

/// Sample approval prompt rendered on the "What agents may do" step using
/// `status-prompt-model.swift`. Marked "Example"; sends nothing and records nothing.
struct AppWizardExamplePrompt: Equatable {
    let badge: String
    let content: PromptContent
    let note: String
    /// Always true: clicking any button in the example never sends an answer on the socket.
    let sendsNothing: Bool
    /// Always true: showing or dismissing the example writes nothing to disk.
    let recordsNothing: Bool
}

/// Build the side-effect-free sample approval prompt from `status-prompt-model.swift`.
func buildWizardExamplePrompt(strings: AppStrings = .englishFallback) -> AppWizardExamplePrompt {
    let sampleRequest = OperatorRequest(
        id: "wizard-example",
        session: strings.text("wizard.example.sample-session"),
        kind: .approval,
        scope: "native_desktop_app",
        tool: "desktop_launch",
        summary: strings.text("wizard.example.sample-summary"),
        prompt: "",
        choices: [],
        answers: [.approve, .deny],
        grantScopes: [],
        truncated: false,
        omittedChoices: 0,
        daemonTimeoutMs: 60_000,
        app: strings.text("wizard.example.sample-app"),
        category: "",
        rememberable: false
    )
    let content = buildApprovalPrompt(sampleRequest, strings: strings)
    return AppWizardExamplePrompt(
        badge: strings.text("wizard.example.badge"),
        content: content,
        note: strings.text("wizard.example.note"),
        sendsNothing: true,
        recordsNothing: true
    )
}

// MARK: - Step content models (section 3)

struct AppWizardWelcomeContent: Equatable {
    let title: String
    let summary: String
    let updateDisclosure: String
    let selectedLanguage: AppWizardLanguageChoice
    let languageOptions: [AppWizardLanguageChoice]
}

struct AppWizardServiceContent: Equatable {
    let title: String
    let state: PopoverRowState
    let statusLabel: String
    let detail: String?
    let actionTitle: String?
    let action: MenuRow.Action
    let actionEnabled: Bool
    let needsPolling: Bool
    let feedback: String?
    let feedbackActionTitle: String?
    let feedbackAction: MenuRow.Action
    let findingCodes: [String]
}

struct AppWizardClientsContent: Equatable {
    let title: String
    let optional: Bool
    /// Inline MCP Clients cards sorted with detected clients first.
    let cards: [McpClientCard]
    /// Unapplied draft selections preserved across Back/Next.
    let selectedClientIDs: [String]
    /// True when terminal snippets use the short `browxai` command (`command.onPath`).
    let usesShortCommand: Bool
    let terminalSnippets: [McpSnippet]
    let feedback: String?
}

struct AppWizardConsentContent: Equatable {
    let title: String
    let defaultsSummary: String
    let defaultCapabilities: [String]
    let desktopAppsEnabled: Bool
    let desktopAppsGateDecision: SettingsGateDecision
    let approvalsSummaryLines: [String]
    let showingExamplePrompt: Bool
    let examplePrompt: AppWizardExamplePrompt?
    let recordedStatusLabel: String?
    let canChangeRecorded: Bool
    let feedback: String?
    /// The change is on its way: the switch waits and `feedback` says so.
    let isSaving: Bool
}

enum AppWizardPermissionKind: String, CaseIterable, Equatable {
    case accessibility
    case screenRecording
}

enum AppWizardPermissionStatus: Equatable {
    case granted
    case notAsked
    case denied
    case needsRelaunch
    case helperNotRunning
}

enum AppWizardPermissionAction: Equatable {
    case startHelper
    case request(AppWizardPermissionKind)
    case openSettings(AppWizardPermissionKind)
    case restartHelper
}

struct AppWizardPermissionRow: Equatable {
    let kind: AppWizardPermissionKind
    let title: String
    let status: AppWizardPermissionStatus
    let statusLabel: String
    let relaunchHint: String?
    let actionTitle: String?
    let action: AppWizardPermissionAction?
    let actionEnabled: Bool
}

struct AppWizardPermissionsContent: Equatable {
    let title: String
    let helperPromptSummary: String
    let rows: [AppWizardPermissionRow]
    let needsPolling: Bool
    let feedback: String?
}

enum AppWizardCommandStatus: Equatable {
    case linked
    case notLinked
    case shadowed
}

struct AppWizardCommandContent: Equatable {
    let title: String
    let optional: Bool
    let headline: String
    let targetDescription: String?
    let status: AppWizardCommandStatus
    let statusLabel: String
    let actionTitle: String?
    let actionEnabled: Bool
    let resultMessage: String?
}

struct AppWizardOpenItem: Equatable {
    let step: AppWizardStep
    let findingCode: String?
    let title: String
    let body: String
    let actionTitle: String
    let appFix: DoctorAppFixAction?
}

struct AppWizardDoneContent: Equatable {
    let allRequiredStepsDone: Bool
    /// "You're all set" ONLY when every required step is done, else "Almost there".
    let title: String
    let subtitle: String
    let openItems: [AppWizardOpenItem]
    let reviewSetupTitle: String
    let finishButtonTitle: String
    let shouldWriteCompletedOnce: Bool
}

enum AppWizardStepContent: Equatable {
    case welcome(AppWizardWelcomeContent)
    case service(AppWizardServiceContent)
    case clients(AppWizardClientsContent)
    case consent(AppWizardConsentContent)
    case permissions(AppWizardPermissionsContent)
    case command(AppWizardCommandContent)
    case done(AppWizardDoneContent)
}

struct AppWizardFooter: Equatable {
    let stepNumber: Int
    let totalSteps: Int
    /// "Step 3 of 5" with no gaps.
    let positionText: String
    let canGoBack: Bool
    let backTitle: String
    let canGoNext: Bool
    let nextTitle: String
    let canSkip: Bool
    let skipTitle: String
    let canFinishLater: Bool
    let finishLaterTitle: String
}

struct AppWizardViewModel: Equatable {
    let currentStep: AppWizardStep
    let currentStepTitle: String
    let steps: [AppWizardStepStatus]
    let content: AppWizardStepContent
    let footer: AppWizardFooter
    let resumeNotice: String?
    let recordFailure: String?
    let allRequiredStepsDone: Bool
}

// MARK: - Content builders

private func isDetectedClientCard(_ card: McpClientCard) -> Bool {
    card.headline != "Not found"
}

private func buildWizardClientCards(
    facts: AppWizardFacts,
    phase: FirstRunPhase,
    pendingAction: PendingAction?,
    strings: AppStrings
) -> [McpClientCard] {
    var all =
        buildMcpClientCards(
            detections: facts.cliClientDetections,
            wrapperPath: facts.wrapperPath,
            pendingAction: pendingAction
        )
        + buildMcpJsonClientCards(
            detections: facts.jsonClientDetections,
            wrapperPath: facts.wrapperPath,
            pendingAction: pendingAction
        )
    if phase == .firstRun {
        let neutral = firstRunUnconnectedClientCard(.firstRun, strings: strings)
        all = all.map { card in
            if card.headline == "Not connected" {
                return McpClientCard(
                    id: card.id,
                    title: card.title,
                    state: neutral.state,
                    headline: neutral.headline,
                    detail: card.detail,
                    buttons: card.buttons
                )
            }
            return card
        }
    }
    let detected = all.filter(isDetectedClientCard)
    let undetected = all.filter { !isDetectedClientCard($0) }
    return detected + undetected
}

private func buildWizardTerminalSnippets(facts: AppWizardFacts, strings: AppStrings) -> [McpSnippet] {
    if facts.commandOnPath == true {
        let subtitle = strings.text("wizard.clients.snippet.run-once")
        return [
            McpSnippet(
                title: "Claude Code",
                subtitle: subtitle,
                text: "claude mcp add --scope user browxai -- browxai bridge"
            ),
            McpSnippet(
                title: "Codex",
                subtitle: subtitle,
                text: "codex mcp add browxai -- browxai bridge"
            ),
        ]
    }
    guard facts.launcherInstalled, let wrapper = facts.wrapperPath else { return [] }
    return buildMcpSnippets(wrapperPath: wrapper).filter {
        $0.title == "Claude Code" || $0.title == "Codex (command)"
    }
}

private func buildWizardServiceContent(
    facts: AppWizardFacts,
    stepStatus: AppWizardStepStatus,
    state: AppWizardSessionState,
    strings: AppStrings
) -> AppWizardServiceContent {
    let busy = state.pendingAction != nil
    let codes = stepStatus.findings.map(\.code)
    let feedbackText = state.serviceFeedback.flatMap { $0.message.isEmpty ? nil : $0.message }
    let feedbackActionTitle = feedbackText == nil ? nil : state.serviceFeedback?.actionTitle
    let feedbackAction = feedbackActionTitle == nil ? MenuRow.Action.none : (state.serviceFeedback?.action ?? .none)
    let stepTitle = AppWizardStep.service.title(strings: strings)

    if stepStatus.done {
        return AppWizardServiceContent(
            title: stepTitle,
            state: .ok,
            statusLabel: strings.text("wizard.service.status.running"),
            detail: strings.text("wizard.service.detail.running"),
            actionTitle: nil,
            action: .none,
            actionEnabled: false,
            needsPolling: false,
            feedback: feedbackText,
            feedbackActionTitle: feedbackActionTitle,
            feedbackAction: feedbackAction,
            findingCodes: []
        )
    }

    if facts.snapshot.loginItem == .requiresApproval || codes.contains("service.needs-approval") {
        return AppWizardServiceContent(
            title: stepTitle,
            state: .warning,
            statusLabel: strings.text("wizard.service.status.needs-approval"),
            detail: strings.text("wizard.service.detail.needs-approval"),
            actionTitle: strings.text("wizard.service.action.open-login-items"),
            action: .openLoginItemsSettings,
            actionEnabled: true,
            needsPolling: true,
            feedback: feedbackText,
            feedbackActionTitle: feedbackActionTitle,
            feedbackAction: feedbackAction,
            findingCodes: codes
        )
    }

    if codes.contains("service.not-answering") {
        let title = state.pendingAction == .daemonRestart
            ? strings.text("wizard.service.action.restarting")
            : strings.text("wizard.service.action.restart")
        return AppWizardServiceContent(
            title: stepTitle,
            state: .warning,
            statusLabel: strings.text("wizard.service.status.not-responding"),
            detail: strings.text("wizard.service.detail.not-responding"),
            actionTitle: title,
            action: .daemonRestart,
            actionEnabled: !busy,
            needsPolling: true,
            feedback: feedbackText,
            feedbackActionTitle: feedbackActionTitle,
            feedbackAction: feedbackAction,
            findingCodes: codes
        )
    }

    let starting = state.pendingAction == .daemonStart
    return AppWizardServiceContent(
        title: stepTitle,
        state: .off,
        statusLabel: starting
            ? strings.text("wizard.service.status.starting")
            : strings.text("wizard.service.status.not-running"),
        detail: strings.text("wizard.service.detail.not-running"),
        actionTitle: starting
            ? strings.text("wizard.service.status.starting")
            : strings.text("wizard.service.action.start"),
        action: .daemonStart,
        actionEnabled: !busy,
        needsPolling: starting,
        feedback: feedbackText,
        feedbackActionTitle: feedbackActionTitle,
        feedbackAction: feedbackAction,
        findingCodes: codes
    )
}

private func buildWizardPermissionsContent(
    facts: AppWizardFacts,
    state: AppWizardSessionState,
    strings: AppStrings
) -> AppWizardPermissionsContent {
    let busy = state.pendingAction != nil

    func row(
        kind: AppWizardPermissionKind,
        title: String,
        granted: Bool?,
        denied: Bool,
        needsRelaunch: Bool
    ) -> AppWizardPermissionRow {
        switch granted {
        case .none:
            return AppWizardPermissionRow(
                kind: kind,
                title: title,
                status: .helperNotRunning,
                statusLabel: strings.text("wizard.permissions.status.helper-not-running"),
                relaunchHint: nil,
                actionTitle: state.pendingAction == .startHelper
                    ? strings.text("wizard.service.status.starting")
                    : strings.text("wizard.permissions.action.start-helper"),
                action: .startHelper,
                actionEnabled: !busy
            )
        case .some(true):
            return AppWizardPermissionRow(
                kind: kind,
                title: title,
                status: .granted,
                statusLabel: strings.text("wizard.permissions.status.allowed"),
                relaunchHint: nil,
                actionTitle: nil,
                action: nil,
                actionEnabled: false
            )
        case .some(false):
            if needsRelaunch {
                return AppWizardPermissionRow(
                    kind: kind,
                    title: title,
                    status: .needsRelaunch,
                    statusLabel: strings.text("wizard.permissions.status.needs-relaunch"),
                    relaunchHint: strings.text("wizard.permissions.relaunch-hint"),
                    actionTitle: strings.text("wizard.permissions.action.restart-helper"),
                    action: .restartHelper,
                    actionEnabled: !busy
                )
            }
            if denied {
                return AppWizardPermissionRow(
                    kind: kind,
                    title: title,
                    status: .denied,
                    statusLabel: strings.text("wizard.permissions.status.denied"),
                    relaunchHint: nil,
                    actionTitle: strings.text("wizard.permissions.action.open-settings"),
                    action: .openSettings(kind),
                    actionEnabled: true
                )
            }
            return AppWizardPermissionRow(
                kind: kind,
                title: title,
                status: .notAsked,
                statusLabel: strings.text("wizard.permissions.status.not-asked"),
                relaunchHint: nil,
                actionTitle: state.pendingAction == .requestPermissions
                    ? strings.text("wizard.permissions.action.asking")
                    : strings.text("wizard.permissions.action.allow"),
                action: .request(kind),
                actionEnabled: !busy
            )
        }
    }

    let accessibilityGranted: Bool?
    let screenRecordingGranted: Bool?
    switch facts.snapshot.helper {
    case .notRunning, .unreachable:
        accessibilityGranted = nil
        screenRecordingGranted = nil
    case .reachable(let summary):
        if summary.stopped {
            accessibilityGranted = nil
            screenRecordingGranted = nil
        } else {
            accessibilityGranted = summary.accessibility
            screenRecordingGranted = summary.screenRecording
        }
    }

    let rows = [
        row(
            kind: .accessibility,
            title: strings.text("wizard.permissions.accessibility"),
            granted: accessibilityGranted,
            denied: facts.accessibilityDenied,
            needsRelaunch: false
        ),
        row(
            kind: .screenRecording,
            title: strings.text("wizard.permissions.screen-recording"),
            granted: screenRecordingGranted,
            denied: facts.screenRecordingDenied,
            needsRelaunch: facts.screenRecordingNeedsRelaunch
        ),
    ]
    let needsPolling = rows.contains { $0.status != .granted }
    return AppWizardPermissionsContent(
        title: AppWizardStep.permissions.title(strings: strings),
        helperPromptSummary: strings.text("wizard.permissions.summary"),
        rows: rows,
        needsPolling: needsPolling,
        feedback: state.permissionsFeedback
    )
}

private func buildWizardCommandContent(
    facts: AppWizardFacts,
    state: AppWizardSessionState,
    strings: AppStrings
) -> AppWizardCommandContent {
    let busy = state.pendingAction != nil
    let status: AppWizardCommandStatus
    let statusLabel: String
    let actionTitle: String?
    if facts.commandShadowed == true {
        status = .shadowed
        statusLabel = strings.text("wizard.command.status.shadowed")
        actionTitle = nil
    } else if facts.commandOnPath == true {
        status = .linked
        statusLabel = strings.text("wizard.command.status.linked")
        actionTitle = nil
    } else {
        status = .notLinked
        statusLabel = strings.text("wizard.command.status.not-linked")
        actionTitle = strings.text("wizard.command.action.install")
    }
    return AppWizardCommandContent(
        title: AppWizardStep.command.title(strings: strings),
        optional: true,
        headline: strings.text("wizard.command.headline"),
        targetDescription: facts.commandTargetDescription,
        status: status,
        statusLabel: statusLabel,
        actionTitle: actionTitle,
        actionEnabled: actionTitle != nil && !busy,
        resultMessage: state.commandFeedback
    )
}

private func buildWizardDoneContent(
    steps: [AppWizardStepStatus],
    strings: AppStrings
) -> AppWizardDoneContent {
    let openRequiredSteps = steps.filter { $0.required && !$0.done }
    var openItems: [AppWizardOpenItem] = []
    for stepStatus in openRequiredSteps {
        if stepStatus.findings.isEmpty {
            openItems.append(
                AppWizardOpenItem(
                    step: stepStatus.step,
                    findingCode: nil,
                    title: stepStatus.title,
                    body: strings.text("wizard.done.open-item-body"),
                    actionTitle: strings.text("wizard.done.open-item-action", ["step": stepStatus.title]),
                    appFix: nil
                )
            )
        } else {
            for spec in stepStatus.findings {
                let copy = healthFindingCopy(for: spec.code, strings: strings)
                let fixTitle = spec.appFix.map { healthAppFixTitle($0, strings: strings) }
                    ?? strings.text("wizard.done.open-item-fix")
                openItems.append(
                    AppWizardOpenItem(
                        step: stepStatus.step,
                        findingCode: spec.code,
                        title: copy.title,
                        body: copy.body,
                        actionTitle: fixTitle,
                        appFix: spec.appFix
                    )
                )
            }
        }
    }

    let allRequiredDone = openRequiredSteps.isEmpty
    return AppWizardDoneContent(
        allRequiredStepsDone: allRequiredDone,
        title: allRequiredDone
            ? strings.text("wizard.done.title.all-set")
            : strings.text("wizard.done.title.almost-there"),
        subtitle: allRequiredDone
            ? strings.text("wizard.done.subtitle.all-set")
            : strings.text("wizard.done.subtitle.almost-there"),
        openItems: openItems,
        reviewSetupTitle: strings.text("wizard.done.review-setup"),
        finishButtonTitle: allRequiredDone
            ? strings.text("wizard.done.finish")
            : strings.text("wizard.done.close"),
        shouldWriteCompletedOnce: allRequiredDone
    )
}

/// Build the complete pure view model for the current wizard state.
func buildAppWizardViewModel(
    state: AppWizardSessionState,
    facts: AppWizardFacts,
    record: SetupRecord?,
    defaultsVersion: Int = setupConsentDefaultsVersion,
    timeZone: TimeZone = .current,
    strings: AppStrings = .englishFallback
) -> AppWizardViewModel {
    let (evaluated, _) = evaluateAppWizardSteps(
        facts: facts,
        record: record,
        defaultsVersion: defaultsVersion,
        timeZone: timeZone,
        strings: strings
    )
    let orderedSteps = evaluated.map(\.step)
    let resolvedStep = orderedSteps.contains(state.currentStep) ? state.currentStep : (orderedSteps.first ?? .welcome)
    let stepIndex = orderedSteps.firstIndex(of: resolvedStep) ?? 0
    let currentStatus = evaluated[stepIndex]
    let phase: FirstRunPhase = record?.completedOnce == nil ? .firstRun : .setUp

    let content: AppWizardStepContent
    let title: String
    switch resolvedStep {
    case .welcome:
        title = AppWizardStep.welcome.title(strings: strings)
        content = .welcome(
            AppWizardWelcomeContent(
                title: strings.text("wizard.welcome.title"),
                summary: strings.text("wizard.welcome.summary"),
                updateDisclosure: strings.text("wizard.welcome.update-disclosure"),
                selectedLanguage: AppWizardLanguageChoice(recordLanguage: record?.language?.value),
                languageOptions: AppWizardLanguageChoice.allCases
            )
        )
    case .service:
        title = AppWizardStep.service.title(strings: strings)
        content = .service(
            buildWizardServiceContent(facts: facts, stepStatus: currentStatus, state: state, strings: strings))
    case .clients:
        title = AppWizardStep.clients.title(strings: strings)
        content = .clients(
            AppWizardClientsContent(
                title: title,
                optional: true,
                cards: buildWizardClientCards(
                    facts: facts, phase: phase, pendingAction: state.pendingAction, strings: strings),
                selectedClientIDs: state.draft.selectedClients,
                usesShortCommand: facts.commandOnPath == true,
                terminalSnippets: buildWizardTerminalSnippets(facts: facts, strings: strings),
                feedback: state.clientsFeedback
            )
        )
    case .consent:
        title = AppWizardStep.consent.title(strings: strings)
        let desktopOn = appWizardConsentSwitchState(facts: facts, draft: state.draft)
        let proposal = evaluateWizardDesktopAppsToggle(
            currentSettingsData: facts.currentSettingsData,
            enableDesktopApps: desktopOn,
            inheritedCapabilities: facts.inheritedCapabilities
        )
        let recordedConsent = effectiveSetupConsent(record, defaultsVersion: defaultsVersion)
        let recordedLabel = recordedConsent.map {
            setupDoneLabel($0.stamp, viewedFrom: .app, timeZone: timeZone, strings: strings)
        }
        content = .consent(
            AppWizardConsentContent(
                title: title,
                defaultsSummary: strings.text("wizard.consent.defaults-summary"),
                defaultCapabilities: defaultCapabilityNames,
                desktopAppsEnabled: desktopOn,
                desktopAppsGateDecision: proposal.decision,
                approvalsSummaryLines: [
                    strings.text("wizard.consent.approvals-line-1"),
                    strings.text("wizard.consent.approvals-line-2"),
                ],
                showingExamplePrompt: state.showingExamplePrompt,
                examplePrompt: state.showingExamplePrompt ? buildWizardExamplePrompt(strings: strings) : nil,
                recordedStatusLabel: recordedLabel,
                canChangeRecorded: recordedConsent != nil,
                feedback: state.isSavingConsent ? strings.text("wizard.consent.saving") : state.consentFeedback,
                isSaving: state.isSavingConsent
            )
        )
    case .permissions:
        title = AppWizardStep.permissions.title(strings: strings)
        content = .permissions(buildWizardPermissionsContent(facts: facts, state: state, strings: strings))
    case .command:
        title = AppWizardStep.command.title(strings: strings)
        content = .command(buildWizardCommandContent(facts: facts, state: state, strings: strings))
    case .done:
        let doneContent = buildWizardDoneContent(steps: evaluated, strings: strings)
        title = doneContent.title
        content = .done(doneContent)
    }

    let allRequiredDone = evaluated.allSatisfy { !$0.required || $0.done }
    let canGoBack = stepIndex > 0 && !state.isSavingConsent
    let canGoNext: Bool
    let nextTitle: String
    switch resolvedStep {
    case .welcome:
        canGoNext = true
        nextTitle = strings.text("wizard.footer.get-started")
    case .consent:
        canGoNext = state.pendingAction == nil
        nextTitle = strings.text("wizard.footer.continue")
    case .clients, .command:
        canGoNext = true
        nextTitle = strings.text("wizard.footer.continue")
    case .service, .permissions:
        canGoNext = currentStatus.done
        nextTitle = strings.text("wizard.footer.continue")
    case .done:
        canGoNext = true
        nextTitle = allRequiredDone
            ? strings.text("wizard.done.finish")
            : strings.text("wizard.done.close")
    }

    let canSkip = resolvedStep != .welcome && resolvedStep != .done && !currentStatus.done && !state.isSavingConsent
    let footer = AppWizardFooter(
        stepNumber: stepIndex + 1,
        totalSteps: orderedSteps.count,
        positionText: strings.text(
            "wizard.footer.position",
            ["step": String(stepIndex + 1), "total": String(orderedSteps.count)]),
        canGoBack: canGoBack,
        backTitle: strings.text("wizard.footer.back"),
        canGoNext: canGoNext,
        nextTitle: nextTitle,
        canSkip: canSkip,
        skipTitle: strings.text("wizard.footer.skip"),
        canFinishLater: true,
        finishLaterTitle: strings.text("wizard.footer.finish-later")
    )

    return AppWizardViewModel(
        currentStep: resolvedStep,
        currentStepTitle: title,
        steps: evaluated,
        content: content,
        footer: footer,
        resumeNotice: state.resumeNotice,
        recordFailure: state.recordFailure,
        allRequiredStepsDone: allRequiredDone
    )
}

// MARK: - Pure navigation and record-write transitions (section 2.3 & 2.4)

/// Open or resume the wizard, restoring unapplied app draft choices and choosing the
/// starting step from live facts.
func openAppWizard(
    facts: AppWizardFacts,
    record: SetupRecord?,
    mode: AppWizardOpenMode = .firstLaunch,
    defaultsVersion: Int = setupConsentDefaultsVersion,
    timeZone: TimeZone = .current,
    strings: AppStrings = .englishFallback
) -> AppWizardSessionState {
    let savedDraft = setupDraftChoices(record, surface: .app, defaultsVersion: defaultsVersion)
    let draft = AppWizardDraftState(
        selectedClients: savedDraft?.selectedClients ?? [],
        desktopApps: savedDraft?.desktopApps
    )
    let (evaluated, _) = evaluateAppWizardSteps(
        facts: facts,
        record: record,
        defaultsVersion: defaultsVersion,
        timeZone: timeZone,
        strings: strings
    )
    let steps = evaluated.map(\.step)

    if mode == .review {
        return AppWizardSessionState(currentStep: .welcome, draft: draft)
    }

    if mode == .firstLaunch && savedDraft == nil {
        return AppWizardSessionState(currentStep: .welcome, draft: draft)
    }

    // Resume opens at the first incomplete, non-skipped step computed from facts.
    // If all are done or skipped, open at the first open required step, else Done.
    let actionable = evaluated.filter { $0.step != .welcome && $0.step != .done }
    let targetStep: AppWizardStep
    if let firstPending = actionable.first(where: { !$0.done && !$0.skipped }) {
        targetStep = firstPending.step
    } else if let firstOpenRequired = actionable.first(where: { $0.required && !$0.done }) {
        targetStep = firstOpenRequired.step
    } else {
        targetStep = .done
    }

    var resumeNotice: String? = nil
    if let savedStepID = savedDraft?.step,
        let savedStep = AppWizardStep(setupStepID: savedStepID),
        let savedIndex = steps.firstIndex(of: savedStep),
        let targetIndex = steps.firstIndex(of: targetStep),
        savedIndex < targetIndex
    {
        let priorDoneCount = evaluated.prefix(targetIndex).filter(\.done).count
        if priorDoneCount == targetIndex && targetIndex >= 2 {
            resumeNotice = strings.text(
                "wizard.resume.banner",
                ["step": String(targetIndex + 1), "last": String(targetIndex)])
        }
    }

    return AppWizardSessionState(currentStep: targetStep, draft: draft, resumeNotice: resumeNotice)
}

/// Go back one step. Available on every step after step 1; keeps all unapplied drafts.
func wizardGoBack(
    state: AppWizardSessionState,
    facts: AppWizardFacts,
    record: SetupRecord?,
    at: String,
    defaultsVersion: Int = setupConsentDefaultsVersion
) -> AppWizardTransition {
    let steps = appWizardApplicableSteps(facts: facts)
    guard let idx = steps.firstIndex(of: state.currentStep), idx > 0 else {
        return AppWizardTransition(state: state, effect: AppWizardRecordEffect())
    }
    var next = state
    next.currentStep = steps[idx - 1]
    next.showingExamplePrompt = false
    next.resumeNotice = nil
    let update = SetupRecordUpdate(
        by: .app,
        at: at,
        draft: .set(next.draft.toSetupDraft(step: next.currentStep))
    )
    return AppWizardTransition(state: next, effect: AppWizardRecordEffect(recordUpdate: update))
}

/// Advance to the next step when allowed (optional/welcome steps, or required steps that
/// are done). On the consent step, Continue must go through the S4 gate and
/// `wizardConfirmConsent(state:facts:record:desktopApps:outcome:at:)` unless consent is
/// already recorded and matches `facts.effectiveDesktopAppsEnabled`.
func wizardGoNext(
    state: AppWizardSessionState,
    facts: AppWizardFacts,
    record: SetupRecord?,
    at: String,
    defaultsVersion: Int = setupConsentDefaultsVersion
) -> AppWizardTransition {
    let (evaluated, _) = evaluateAppWizardSteps(
        facts: facts, record: record, defaultsVersion: defaultsVersion)
    let steps = evaluated.map(\.step)
    guard let idx = steps.firstIndex(of: state.currentStep) else {
        return AppWizardTransition(state: state, effect: AppWizardRecordEffect())
    }
    let current = evaluated[idx]
    if current.step == .done {
        return wizardFinish(state: state, facts: facts, record: record, at: at, defaultsVersion: defaultsVersion)
    }
    if current.step == .consent {
        let switchOn = appWizardConsentSwitchState(facts: facts, draft: state.draft)
        if !current.done || switchOn != facts.effectiveDesktopAppsEnabled {
            // Caller must run the RFC 0023 S4 gate + settings writer and pass the
            // resulting `AppWizardConsentOutcome` into `wizardConfirmConsent`.
            return AppWizardTransition(state: state, effect: AppWizardRecordEffect())
        }
    }
    if current.required && !current.done {
        return AppWizardTransition(state: state, effect: AppWizardRecordEffect())
    }
    guard idx + 1 < steps.count else {
        return AppWizardTransition(state: state, effect: AppWizardRecordEffect())
    }
    var next = state
    next.currentStep = steps[idx + 1]
    next.showingExamplePrompt = false
    next.resumeNotice = nil
    let update = SetupRecordUpdate(
        by: .app,
        at: at,
        draft: .set(next.draft.toSetupDraft(step: next.currentStep))
    )
    return AppWizardTransition(state: next, effect: AppWizardRecordEffect(recordUpdate: update))
}

/// Confirm the "What agents may do" step after routing any `native-desktop` change
/// through the RFC 0023 S4 gate and safe writer.
/// - On `.proceed`: records `consent` (`defaultsVersion` + `desktopApps`) and advances
///   to the next step derived strictly from `facts` (`permissions` ONLY when
///   `native-desktop` is in `facts.capabilitiesEffective`).
/// - On `.cancelled` or `.failed`: stays on `.consent` with a friendly feedback message;
///   writes nothing to `setup-record.json` and does not advance.
func wizardConfirmConsent(
    state: AppWizardSessionState,
    facts: AppWizardFacts,
    record: SetupRecord?,
    desktopApps: Bool,
    outcome: AppWizardConsentOutcome,
    at: String,
    defaultsVersion: Int = setupConsentDefaultsVersion,
    strings: AppStrings = .englishFallback
) -> AppWizardTransition {
    var next = state
    next.showingExamplePrompt = false
    switch outcome {
    case .cancelled(let message):
        next.currentStep = .consent
        next.consentFeedback = message ?? strings.text("wizard.consent.cancelled")
        return AppWizardTransition(state: next, effect: AppWizardRecordEffect())
    case .failed(let message):
        next.currentStep = .consent
        next.consentFeedback =
            message.isEmpty ? strings.text("wizard.consent.save-failed") : message
        return AppWizardTransition(state: next, effect: AppWizardRecordEffect())
    case .proceed:
        next.draft.desktopApps = desktopApps
        next.consentFeedback = nil
        next.resumeNotice = nil
        let steps = appWizardApplicableSteps(facts: facts)
        if let idx = steps.firstIndex(of: .consent), idx + 1 < steps.count {
            next.currentStep = steps[idx + 1]
        }
        let update = SetupRecordUpdate(
            by: .app,
            at: at,
            consent: (defaultsVersion: defaultsVersion, desktopApps: desktopApps),
            draft: .set(next.draft.toSetupDraft(step: next.currentStep))
        )
        return AppWizardTransition(state: next, effect: AppWizardRecordEffect(recordUpdate: update))
    }
}

/// Skip the current undone step ("Skip for now"), recording the skip in `setup-record.json`
/// and advancing to the next step. Skipping a required step still leaves Done at "Almost there".
func wizardSkipCurrentStep(
    state: AppWizardSessionState,
    facts: AppWizardFacts,
    record: SetupRecord?,
    at: String,
    defaultsVersion: Int = setupConsentDefaultsVersion
) -> AppWizardTransition {
    let (evaluated, _) = evaluateAppWizardSteps(
        facts: facts, record: record, defaultsVersion: defaultsVersion)
    let steps = evaluated.map(\.step)
    guard let idx = steps.firstIndex(of: state.currentStep),
        state.currentStep != .welcome,
        state.currentStep != .done,
        idx + 1 < steps.count
    else {
        return AppWizardTransition(state: state, effect: AppWizardRecordEffect())
    }
    let skippedStep = state.currentStep
    var next = state
    next.currentStep = steps[idx + 1]
    next.showingExamplePrompt = false
    next.resumeNotice = nil
    let update = SetupRecordUpdate(
        by: .app,
        at: at,
        skip: [skippedStep.setupStepID],
        draft: .set(next.draft.toSetupDraft(step: next.currentStep))
    )
    return AppWizardTransition(state: next, effect: AppWizardRecordEffect(recordUpdate: update))
}

/// Press "Finish later" on any step: saves the current draft position and records the
/// launch dismissal flag so the wizard does not auto-reopen at next launch.
func wizardFinishLater(
    state: AppWizardSessionState,
    at: String
) -> AppWizardTransition {
    var next = state
    next.showingExamplePrompt = false
    let update = SetupRecordUpdate(
        by: .app,
        at: at,
        draft: .set(next.draft.toSetupDraft(step: next.currentStep))
    )
    return AppWizardTransition(
        state: next,
        effect: AppWizardRecordEffect(recordUpdate: update, setFinishLaterFlag: true, shouldClose: true)
    )
}

/// Press Finish / Close on the Done step.
/// Writes `completedOnce` and clears `drafts.app` ONLY when every required step is done.
/// When required steps remain open ("Almost there"), leaves `completedOnce` unset and saves
/// the dismissal + draft position.
func wizardFinish(
    state: AppWizardSessionState,
    facts: AppWizardFacts,
    record: SetupRecord?,
    at: String,
    defaultsVersion: Int = setupConsentDefaultsVersion
) -> AppWizardTransition {
    let (evaluated, _) = evaluateAppWizardSteps(
        facts: facts, record: record, defaultsVersion: defaultsVersion)
    let allRequiredDone = evaluated.allSatisfy { !$0.required || $0.done }
    var next = state
    next.showingExamplePrompt = false
    if allRequiredDone {
        let update = SetupRecordUpdate(
            by: .app,
            at: at,
            completedOnce: true,
            draft: .remove
        )
        return AppWizardTransition(
            state: next,
            effect: AppWizardRecordEffect(recordUpdate: update, setFinishLaterFlag: false, shouldClose: true)
        )
    }
    let update = SetupRecordUpdate(
        by: .app,
        at: at,
        draft: .set(next.draft.toSetupDraft(step: next.currentStep))
    )
    return AppWizardTransition(
        state: next,
        effect: AppWizardRecordEffect(recordUpdate: update, setFinishLaterFlag: true, shouldClose: true)
    )
}

/// Press "Review setup" on Done: navigates back to step 1 (Welcome).
func wizardReviewSetup(
    state: AppWizardSessionState,
    at: String
) -> AppWizardTransition {
    var next = state
    next.currentStep = .welcome
    next.showingExamplePrompt = false
    next.resumeNotice = nil
    let update = SetupRecordUpdate(
        by: .app,
        at: at,
        draft: .set(next.draft.toSetupDraft(step: .welcome))
    )
    return AppWizardTransition(state: next, effect: AppWizardRecordEffect(recordUpdate: update))
}

/// Jump to a specific applicable step (for example, clicking an open item on "Almost there").
func wizardJumpToStep(
    state: AppWizardSessionState,
    step: AppWizardStep,
    facts: AppWizardFacts,
    at: String
) -> AppWizardTransition {
    let steps = appWizardApplicableSteps(facts: facts)
    guard steps.contains(step) else {
        return AppWizardTransition(state: state, effect: AppWizardRecordEffect())
    }
    var next = state
    next.currentStep = step
    next.showingExamplePrompt = false
    next.resumeNotice = nil
    let update = SetupRecordUpdate(
        by: .app,
        at: at,
        draft: .set(next.draft.toSetupDraft(step: step))
    )
    return AppWizardTransition(state: next, effect: AppWizardRecordEffect(recordUpdate: update))
}

/// Select a language on the Welcome step and produce the `SetupRecordUpdate` writing `language`.
func wizardSelectLanguage(
    state: AppWizardSessionState,
    choice: AppWizardLanguageChoice,
    at: String
) -> AppWizardTransition {
    let update = SetupRecordUpdate(
        by: .app,
        at: at,
        language: choice.recordChange
    )
    return AppWizardTransition(state: state, effect: AppWizardRecordEffect(recordUpdate: update))
}

private func isValidWizardClientID(_ id: String) -> Bool {
    let bytes = Array(id.utf8)
    guard (1...40).contains(bytes.count), (0x61...0x7A).contains(bytes[0]) else { return false }
    return bytes.dropFirst().allSatisfy {
        (0x61...0x7A).contains($0) || (0x30...0x39).contains($0) || $0 == 0x2D
    }
}

/// Update the draft list of selected AI clients on the Clients step (preserved across Back/Next).
func wizardUpdateSelectedClients(
    state: AppWizardSessionState,
    selectedClients: [String],
    at: String
) -> AppWizardTransition {
    var unique: [String] = []
    for id in selectedClients where isValidWizardClientID(id) && !unique.contains(id) {
        if unique.count >= setupRecordMaxDraftClients { break }
        unique.append(id)
    }
    var next = state
    next.draft.selectedClients = unique
    let update = SetupRecordUpdate(
        by: .app,
        at: at,
        draft: .set(next.draft.toSetupDraft(step: next.currentStep))
    )
    return AppWizardTransition(state: next, effect: AppWizardRecordEffect(recordUpdate: update))
}

/// Update the draft `desktopApps` toggle choice on the Consent step (preserved across Back/Next).
/// Note: changing the draft never writes capabilities on its own; applying the capability
/// change goes through `runWizardDesktopAppsToggleGate` and RFC 0023 S4.
func wizardSetDraftDesktopApps(
    state: AppWizardSessionState,
    enabled: Bool,
    at: String
) -> AppWizardTransition {
    var next = state
    next.draft.desktopApps = enabled
    let update = SetupRecordUpdate(
        by: .app,
        at: at,
        draft: .set(next.draft.toSetupDraft(step: next.currentStep))
    )
    return AppWizardTransition(state: next, effect: AppWizardRecordEffect(recordUpdate: update))
}

/// Toggle "Show an example" on the Consent step. Pure UI state: writes nothing to the
/// setup record, changes no setting, and sends nothing.
func wizardSetShowingExample(
    state: AppWizardSessionState,
    showing: Bool
) -> AppWizardTransition {
    var next = state
    next.showingExamplePrompt = showing
    return AppWizardTransition(state: next, effect: AppWizardRecordEffect())
}

/// Reconcile `state.currentStep` when live facts change (for example, `native-desktop`
/// turned off while viewing `permissions`, or cask linked `command.onPath`).
func wizardRefreshStep(
    state: AppWizardSessionState,
    facts: AppWizardFacts
) -> AppWizardSessionState {
    let steps = appWizardApplicableSteps(facts: facts)
    if steps.contains(state.currentStep) {
        return state
    }
    var next = state
    if let allIndex = AppWizardStep.allCases.firstIndex(of: state.currentStep) {
        let following = AppWizardStep.allCases.suffix(from: allIndex).first { steps.contains($0) }
        next.currentStep = following ?? steps.last ?? .done
    } else {
        next.currentStep = steps.first ?? .welcome
    }
    return next
}
