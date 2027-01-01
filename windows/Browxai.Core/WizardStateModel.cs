#nullable enable

using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;

namespace Browxai.Core;

/// <summary>
/// The 6 applicable Windows First-Run Experience wizard steps in canonical RFC 0024
/// section 2.2 / RFC 0028 section 6.4 order.
/// Because Windows UI Automation requires no macOS TCC grants (<c>permissions: "not-applicable"</c>
/// per RFC 0016), the macOS-only <c>permissions</c> step is omitted with zero step-count gaps.
/// </summary>
public enum WindowsWizardStep
{
    Welcome,
    Service,
    Clients,
    Consent,
    Command,
    Done,
}

public enum WindowsWizardLanguageChoice
{
    System,
    English,
    Spanish,
}

public enum WindowsWizardOpenMode
{
    FirstLaunch,
    Resume,
    Review,
}

/// <summary>
/// Live system facts fed into <see cref="WizardStateModel"/>. Null means not probed,
/// never treated as done or as a failure.
/// </summary>
public sealed record WindowsWizardFacts
{
    public DaemonRuntimeState Daemon { get; init; } = DaemonRuntimeState.Stopped;
    public bool? ServiceAnswering { get; init; }
    public StartupRegistrationMode StartupMode { get; init; } = StartupRegistrationMode.UnpackagedTaskScheduler;
    public WindowsStartupState StartupState { get; init; } = WindowsStartupState.Disabled;
    public IReadOnlyList<string> CapabilitiesEffective { get; init; } = Capabilities.Defaults;
    public IReadOnlyList<string>? ConnectedClients { get; init; }
    public IReadOnlyList<string>? StaleClients { get; init; }
    public IReadOnlyList<string>? OwnServerClients { get; init; }
    public bool? CommandOnPath { get; init; }
    public bool? CommandShadowed { get; init; }
    public WindowsCommandLinkStatusKind CommandStatusKind { get; init; } = WindowsCommandLinkStatusKind.CanInstallUserBinShim;
    public bool? BrowserAvailable { get; init; }
    public bool? WorkspaceWritable { get; init; }
    public DoctorApprovalsChannelFact ApprovalsChannel { get; init; } = DoctorApprovalsChannelFact.Waiting;
    public bool ApprovalsEverReady { get; init; }
    public byte[]? CurrentSettingsBytes { get; init; }
    public IReadOnlyList<string>? InheritedCapabilities { get; init; }
    public bool IsConfigReadOnly { get; init; }
    public WindowsRuntimeSelfIdentity? SelfIdentity { get; init; }

    public bool EffectiveDesktopAppsEnabled =>
        CapabilitiesEffective.Contains("native-desktop", StringComparer.Ordinal);
}

public sealed record WindowsWizardDraftState(
    IReadOnlyList<string> SelectedClients,
    bool? DesktopApps = null)
{
    public static readonly WindowsWizardDraftState Empty = new([]);

    public SetupDraft ToSetupDraft(WindowsWizardStep step) => new(
        Step: WizardStateModel.ToSetupStepId(step),
        SelectedClients: SelectedClients.Count == 0 ? null : SelectedClients,
        DeviceKind: null,
        DesktopApps: DesktopApps);
}

public sealed record WindowsWizardSessionState(
    WindowsWizardStep CurrentStep,
    WindowsWizardDraftState Draft,
    string? ResumeNotice = null,
    string? ServiceFeedback = null,
    string? ClientsFeedback = null,
    string? ConsentFeedback = null,
    string? CommandFeedback = null)
{
    public static readonly WindowsWizardSessionState Initial =
        new(WindowsWizardStep.Welcome, WindowsWizardDraftState.Empty);
}

public sealed record WindowsWizardRecordEffect(
    SetupRecordUpdate? RecordUpdate = null,
    bool? SetFinishLaterFlag = null,
    bool ShouldClose = false)
{
    public static readonly WindowsWizardRecordEffect None = new();
}

public sealed record WindowsWizardTransition(
    WindowsWizardSessionState State,
    WindowsWizardRecordEffect Effect);

public sealed record WindowsWizardStepStatus(
    WindowsWizardStep Step,
    string Title,
    bool Required,
    bool Done,
    bool Skipped,
    IReadOnlyList<DoctorFindingSpec> Findings,
    string StatusLabel);

public sealed record WindowsWizardDesktopAppsProposal(
    bool EnableDesktopApps,
    byte[]? ExpectedBeforeBytes,
    DaemonSettings? ProposedSettings,
    byte[]? ProposedAfterBytes,
    SettingsGateDecision Decision,
    bool RequiresOwnerProof,
    string? ChangeDigest);

public sealed record WindowsWizardConsentWritePlanResult(
    bool Ok,
    bool NeedsSettingsWrite,
    bool PassOwnerProofToWriter,
    WindowsWizardDesktopAppsProposal? Proposal,
    string? ErrorCode = null)
{
    public static WindowsWizardConsentWritePlanResult NoWriteNeeded(WindowsWizardDesktopAppsProposal proposal) =>
        new(true, NeedsSettingsWrite: false, PassOwnerProofToWriter: false, proposal, null);

    public static WindowsWizardConsentWritePlanResult ReadyToWrite(
        WindowsWizardDesktopAppsProposal proposal,
        bool passOwnerProofToWriter) =>
        new(true, NeedsSettingsWrite: true, PassOwnerProofToWriter: passOwnerProofToWriter, proposal, null);

    public static WindowsWizardConsentWritePlanResult Fail(string errorCode, WindowsWizardDesktopAppsProposal? proposal = null) =>
        new(false, NeedsSettingsWrite: false, PassOwnerProofToWriter: false, proposal, errorCode);
}

public enum WindowsWizardConsentOutcomeKind
{
    Proceed,
    Cancelled,
    Failed,
}

public sealed record WindowsWizardConsentOutcome(
    WindowsWizardConsentOutcomeKind Kind,
    string? Message = null)
{
    public static readonly WindowsWizardConsentOutcome Proceed = new(WindowsWizardConsentOutcomeKind.Proceed);
    public static WindowsWizardConsentOutcome Cancelled(string? message = null) => new(WindowsWizardConsentOutcomeKind.Cancelled, message);
    public static WindowsWizardConsentOutcome Failed(string message) => new(WindowsWizardConsentOutcomeKind.Failed, message);
}

public sealed record WindowsWizardOpenItem(
    WindowsWizardStep Step,
    string? FindingCode,
    string Title,
    string Body,
    string ActionTitle);

public sealed record WindowsWizardFooter(
    int StepNumber,
    int TotalSteps,
    string PositionText,
    bool CanGoBack,
    string BackTitle,
    bool CanGoNext,
    string NextTitle,
    bool CanSkip,
    string SkipTitle,
    bool CanFinishLater,
    string FinishLaterTitle);

public sealed record WindowsWizardViewModel(
    WindowsWizardStep CurrentStep,
    string CurrentStepTitle,
    IReadOnlyList<WindowsWizardStepStatus> Steps,
    WindowsWizardFooter Footer,
    string? ResumeNotice,
    bool AllRequiredStepsDone,
    IReadOnlyList<WindowsWizardOpenItem> OpenItems,
    string DoneTitle,
    string DoneSubtitle,
    bool ShouldWriteCompletedOnce,
    WindowsWizardLanguageChoice SelectedLanguage,
    bool ConsentDesktopAppsSwitchOn,
    string? RecordedConsentLabel);

public sealed record WindowsFirstRunTraySummary(
    bool FirstRunCompleted,
    int CurrentStep,
    int TotalSteps,
    WindowsWizardStep? ResumeStep);

/// <summary>
/// Pure RFC 0024 sections 2 &amp; 3 / RFC 0028 section 6.4 state machine for the Windows
/// First-Run Experience Wizard.
/// - Derives live step completion directly from <see cref="DoctorFindingsModel.FindingsFrom"/>
///   and <see cref="SetupRecordModel.EvaluateStepState"/> so wizard and doctor agree by construction.
/// - Omits the macOS-only <c>permissions</c> step cleanly (6 steps, zero step-count gaps).
/// - Requires a single-use digest-bound <see cref="OwnerAuthProof"/> for ANY widening action
///   in the wizard (including turning <c>native-desktop</c> on) and enforces compare-before-write
///   TOCTOU byte verification before consuming the proof or touching <c>daemon-settings.json</c>.
/// </summary>
public static class WizardStateModel
{
    public static readonly IReadOnlyList<WindowsWizardStep> WindowsSteps =
    [
        WindowsWizardStep.Welcome,
        WindowsWizardStep.Service,
        WindowsWizardStep.Clients,
        WindowsWizardStep.Consent,
        WindowsWizardStep.Command,
        WindowsWizardStep.Done,
    ];

    public const int WindowsStepCount = 6;

    public static SetupStepId ToSetupStepId(WindowsWizardStep step) => step switch
    {
        WindowsWizardStep.Welcome => SetupStepId.Welcome,
        WindowsWizardStep.Service => SetupStepId.Service,
        WindowsWizardStep.Clients => SetupStepId.Clients,
        WindowsWizardStep.Consent => SetupStepId.Consent,
        WindowsWizardStep.Command => SetupStepId.Command,
        WindowsWizardStep.Done => SetupStepId.Done,
        _ => throw new ArgumentOutOfRangeException(nameof(step)),
    };

    public static WindowsWizardStep? FromSetupStepId(SetupStepId step) => step switch
    {
        SetupStepId.Welcome => WindowsWizardStep.Welcome,
        SetupStepId.Service => WindowsWizardStep.Service,
        SetupStepId.Clients => WindowsWizardStep.Clients,
        SetupStepId.Consent => WindowsWizardStep.Consent,
        SetupStepId.Command => WindowsWizardStep.Command,
        SetupStepId.Done => WindowsWizardStep.Done,
        _ => null,
    };

    public static bool IsRequired(WindowsWizardStep step) => step is WindowsWizardStep.Service or WindowsWizardStep.Consent;

    public static string StepTitle(WindowsWizardStep step, AppStrings? strings = null)
    {
        var s = strings ?? AppStrings.EnglishFallback;
        return step switch
        {
            WindowsWizardStep.Welcome => s.Text("wizard.step.welcome"),
            WindowsWizardStep.Service => s.Text("wizard.step.service"),
            WindowsWizardStep.Clients => s.Text("wizard.step.clients"),
            WindowsWizardStep.Consent => s.Text("wizard.step.consent"),
            WindowsWizardStep.Command => s.Text("wizard.step.command"),
            WindowsWizardStep.Done => s.Text("wizard.step.done"),
            _ => s.Text("wizard.step.welcome"),
        };
    }

    public static WindowsWizardLanguageChoice LanguageChoiceFromRecord(SetupRecord? record) =>
        record?.Language?.Value switch
        {
            SetupLanguage.En => WindowsWizardLanguageChoice.English,
            SetupLanguage.Es => WindowsWizardLanguageChoice.Spanish,
            _ => WindowsWizardLanguageChoice.System,
        };

    public static SetupLanguageChange ToLanguageChange(WindowsWizardLanguageChoice choice) => choice switch
    {
        WindowsWizardLanguageChoice.English => SetupLanguageChange.Set(SetupLanguage.En),
        WindowsWizardLanguageChoice.Spanish => SetupLanguageChange.Set(SetupLanguage.Es),
        _ => SetupLanguageChange.Clear,
    };

    /// <summary>
    /// The language the app shows once <paramref name="effect"/> is saved, or null when the effect
    /// does not change the language.
    /// </summary>
    public static WindowsWizardLanguageChoice? LanguageToApply(WindowsWizardRecordEffect effect)
    {
        ArgumentNullException.ThrowIfNull(effect);
        return effect.RecordUpdate?.Language switch
        {
            { Kind: SetupLanguageChangeKind.Set, Value: SetupLanguage.En } => WindowsWizardLanguageChoice.English,
            { Kind: SetupLanguageChangeKind.Set, Value: SetupLanguage.Es } => WindowsWizardLanguageChoice.Spanish,
            { Kind: SetupLanguageChangeKind.Clear } => WindowsWizardLanguageChoice.System,
            _ => null,
        };
    }

    /// <summary>
    /// Whether the Windows app auto-opens the wizard at launch (default-on with zero opt-in flags).
    /// Suppresses auto-open when setup completed once, the person pressed "Finish later" / skipped
    /// the wizard in a prior run, an approval prompt is currently on screen, or an existing setup
    /// record on disk is unreadable/corrupt (never silently reopen a completed wizard; show a
    /// repair note instead) (RFC 0024 section 8).
    /// </summary>
    public static bool ShouldAutoOpenWizard(
        SetupRecord? record,
        bool finishedLaterLastRun,
        bool approvalPromptActive,
        bool setupRecordUnreadable = false)
    {
        if (setupRecordUnreadable)
        {
            return false;
        }
        if (record?.CompletedOnce is not null)
        {
            return false;
        }
        if (finishedLaterLastRun)
        {
            return false;
        }
        if (record?.Skipped is not null
            && (record.Skipped.ContainsKey(SetupStepId.Welcome) || record.Skipped.ContainsKey(SetupStepId.Done)))
        {
            return false;
        }
        if (approvalPromptActive)
        {
            return false;
        }
        return true;
    }

    /// <summary>
    /// Map live Windows wizard facts into <see cref="DoctorFacts"/> for
    /// <see cref="DoctorFindingsModel.FindingsFrom"/>. Never elevates draft choices into
    /// effective capabilities.
    /// </summary>
    public static DoctorFacts ToDoctorFacts(
        WindowsWizardFacts facts,
        SetupRecord? record,
        int defaultsVersion = SetupRecordModel.CurrentConsentDefaultsVersion)
    {
        ArgumentNullException.ThrowIfNull(facts);
        bool? serviceRunning = facts.Daemon.Status switch
        {
            DaemonRuntimeStatus.Running => true,
            DaemonRuntimeStatus.Stopped or DaemonRuntimeStatus.Error => false,
            _ => null,
        };
        bool? serviceRegistered = facts.StartupState switch
        {
            WindowsStartupState.Enabled or WindowsStartupState.EnabledByPolicy => true,
            WindowsStartupState.Disabled or WindowsStartupState.DisabledByUser or WindowsStartupState.DisabledByPolicy => false,
            _ => null,
        };

        return new DoctorFacts
        {
            Platform = DoctorFindingPlatform.Windows,
            InstallKind = DoctorInstallKind.App,
            AppInstalled = true,
            ServiceRegistered = serviceRegistered,
            ServiceRunning = serviceRunning,
            ServiceAnswering = facts.ServiceAnswering ?? (serviceRunning == true ? true : null),
            CapabilitiesEffective = facts.CapabilitiesEffective,
            CommandOnPath = facts.CommandOnPath,
            CommandShadowed = facts.CommandShadowed,
            ClientsConnected = facts.ConnectedClients,
            ClientsStale = facts.StaleClients,
            ClientsOwnServer = facts.OwnServerClients,
            ConsentRecordedVersion = record?.Consent?.DefaultsVersion,
            ConsentCurrentVersion = defaultsVersion,
            BrowserAvailable = facts.BrowserAvailable,
            WorkspaceWritable = facts.WorkspaceWritable,
            ApprovalsChannel = facts.ApprovalsChannel,
        };
    }

    public static (IReadOnlyList<WindowsWizardStepStatus> Steps, IReadOnlyList<DoctorFindingSpec> AllFindings) EvaluateSteps(
        WindowsWizardFacts facts,
        SetupRecord? record,
        int defaultsVersion = SetupRecordModel.CurrentConsentDefaultsVersion,
        TimeZoneInfo? timeZone = null,
        AppStrings? strings = null)
    {
        var s = strings ?? AppStrings.EnglishFallback;
        var tz = timeZone ?? TimeZoneInfo.Local;
        var doctorFacts = ToDoctorFacts(facts, record, defaultsVersion);
        var allFindings = DoctorFindingsModel.FindingsFrom(doctorFacts, DoctorFindingSurface.App);
        var isSetUp = record?.CompletedOnce is not null;

        var evaluated = new List<WindowsWizardStepStatus>(WindowsSteps.Count);
        foreach (var step in WindowsSteps)
        {
            if (step == WindowsWizardStep.Done) continue;

            var wireStep = ToSetupStepId(step).WireValue();
            var stepFindings = allFindings
                .Where(f => string.Equals(f.Step, wireStep, StringComparison.Ordinal))
                .ToList();

            // On Windows, StartupTask (Start at logon) is optional opt-in; the Service step is
            // satisfied when the background daemon is running and answering.
            if (step == WindowsWizardStep.Service)
            {
                stepFindings = stepFindings
                    .Where(f => !string.Equals(f.Code, "service.not-registered", StringComparison.Ordinal))
                    .ToList();
            }

            bool? factsDone = step switch
            {
                WindowsWizardStep.Welcome => true,
                WindowsWizardStep.Service => stepFindings.Count == 0 && doctorFacts.ServiceRunning == true && doctorFacts.ServiceAnswering != false,
                WindowsWizardStep.Clients => stepFindings.Count == 0 && doctorFacts.ClientsConnected is { Count: > 0 },
                WindowsWizardStep.Consent => null,
                WindowsWizardStep.Command => stepFindings.Count == 0 && doctorFacts.CommandOnPath == true,
                _ => false,
            };

            var recordState = SetupRecordModel.EvaluateStepState(
                ToSetupStepId(step),
                record,
                defaultsVersion,
                factsDone);

            var done = recordState.Done && stepFindings.Count == 0;
            var skipped = recordState.Skipped && !done;
            var required = IsRequired(step);

            string statusLabel;
            if (done)
            {
                statusLabel = FormatDoneLabel(recordState.DoneBy, SetupSurface.App, tz, s);
            }
            else if (skipped)
            {
                statusLabel = s.Text("first-run.status.skipped");
            }
            else if (isSetUp && required)
            {
                statusLabel = s.Text("first-run.status.needs-attention");
            }
            else
            {
                statusLabel = s.Text("first-run.status.not-set-up");
            }

            evaluated.Add(new WindowsWizardStepStatus(
                Step: step,
                Title: StepTitle(step, s),
                Required: required,
                Done: done,
                Skipped: skipped,
                Findings: done ? [] : stepFindings,
                StatusLabel: statusLabel));
        }

        var requiredDone = evaluated.All(st => !st.Required || st.Done);
        evaluated.Add(new WindowsWizardStepStatus(
            Step: WindowsWizardStep.Done,
            Title: requiredDone ? s.Text("wizard.done.title.all-set") : s.Text("wizard.done.title.almost-there"),
            Required: false,
            Done: requiredDone,
            Skipped: false,
            Findings: [],
            StatusLabel: requiredDone ? s.Text("first-run.status.done") : s.Text("wizard.done.title.almost-there")));

        return (evaluated, allFindings);
    }

    public static WindowsFirstRunTraySummary BuildFirstRunTraySummary(
        WindowsWizardFacts facts,
        SetupRecord? record,
        int defaultsVersion = SetupRecordModel.CurrentConsentDefaultsVersion)
    {
        if (record?.CompletedOnce is not null)
        {
            return new WindowsFirstRunTraySummary(
                FirstRunCompleted: true,
                CurrentStep: WindowsStepCount,
                TotalSteps: WindowsStepCount,
                ResumeStep: null);
        }

        var (steps, _) = EvaluateSteps(facts, record, defaultsVersion);
        var actionable = steps.Where(st => st.Step != WindowsWizardStep.Welcome && st.Step != WindowsWizardStep.Done).ToList();
        var next = actionable.FirstOrDefault(st => !st.Done && !st.Skipped)
            ?? actionable.FirstOrDefault(st => st.Required && !st.Done);
        var targetStep = next?.Step ?? WindowsWizardStep.Done;
        var index = IndexOfStep(steps, targetStep);
        return new WindowsFirstRunTraySummary(
            FirstRunCompleted: false,
            CurrentStep: Math.Clamp(index + 1, 1, steps.Count),
            TotalSteps: steps.Count,
            ResumeStep: targetStep);
    }

    /// <summary>
    /// Compute the next capability list when toggling <paramref name="capabilityName"/> on or off,
    /// preserving any inherited <c>BROWX_CAPABILITIES</c> narrowing (exact parity with Swift
    /// <c>capabilityToggleNextList</c>: <c>settingsFile -&gt; inherited -&gt; defaults</c>).
    /// </summary>
    public static IReadOnlyList<string> ComputeNextCapabilityList(
        string capabilityName,
        bool enable,
        IReadOnlyList<string>? settingsFileCapabilities,
        IReadOnlyList<string>? inheritedCapabilities)
    {
        var baseList = settingsFileCapabilities ?? inheritedCapabilities ?? Capabilities.Defaults;
        var next = new List<string>(baseList.Count + 1);
        foreach (var cap in baseList)
        {
            if (string.Equals(cap, capabilityName, StringComparison.Ordinal))
            {
                continue;
            }
            if (!next.Contains(cap, StringComparer.Ordinal))
            {
                next.Add(cap);
            }
        }
        if (enable)
        {
            next.Add(capabilityName);
        }
        return next;
    }

    /// <summary>
    /// Propose turning <c>native-desktop</c> on or off against <c>daemon-settings.json</c> bytes
    /// and evaluate through RFC 0023 S4's <see cref="OwnerAuthAndGateModel.EvaluateSettingsBytesGate"/>.
    /// Per Windows W4 security bar, ANY widening change in the wizard (including enabling
    /// <c>native-desktop</c>) sets <c>RequiresOwnerProof = true</c> and computes the exact
    /// <see cref="OwnerAuthAndGateModel.ComputeChangeDigest"/> binding before/after bytes.
    /// </summary>
    public static WindowsWizardDesktopAppsProposal EvaluateDesktopAppsToggle(
        byte[]? currentSettingsBytes,
        bool enableDesktopApps,
        IReadOnlyList<string>? inheritedCapabilities = null,
        WindowsRuntimeSelfIdentity? windowsSelf = null)
    {
        DaemonSettings settings;
        if (currentSettingsBytes is { Length: > 0 })
        {
            var parsed = DaemonSettingsParser.Parse(currentSettingsBytes, DoctorFindingPlatform.Windows, windowsSelf);
            if (!parsed.IsSuccess || parsed.Settings is null)
            {
                return new WindowsWizardDesktopAppsProposal(
                    EnableDesktopApps: enableDesktopApps,
                    ExpectedBeforeBytes: currentSettingsBytes,
                    ProposedSettings: null,
                    ProposedAfterBytes: null,
                    Decision: new SettingsGateDecision(SettingGate.Owner, [], parsed.Error?.Code ?? "invalid-file"),
                    RequiresOwnerProof: true,
                    ChangeDigest: null);
            }
            if (parsed.Settings.SettingDiagnostics.Count > 0)
            {
                return new WindowsWizardDesktopAppsProposal(
                    EnableDesktopApps: enableDesktopApps,
                    ExpectedBeforeBytes: currentSettingsBytes,
                    ProposedSettings: null,
                    ProposedAfterBytes: null,
                    Decision: new SettingsGateDecision(SettingGate.Owner, [], "invalid-setting-value"),
                    RequiresOwnerProof: true,
                    ChangeDigest: null);
            }
            settings = DaemonSettingsWriteModel.MigrateDaemonSettingsToV2(
                parsed.Settings,
                SetupRecordModel.FormatStamp(DateTimeOffset.UtcNow));
        }
        else
        {
            settings = new DaemonSettings { Version = DaemonSettings.VersionV2 };
        }

        settings.Capabilities = ComputeNextCapabilityList(
            "native-desktop",
            enableDesktopApps,
            settings.Capabilities,
            inheritedCapabilities).ToList();

        var encoded = DaemonSettingsWriteModel.EncodeDaemonSettingsV2Only(
            settings,
            DoctorFindingPlatform.Windows,
            windowsSelf);
        if (!encoded.IsSuccess || encoded.Bytes is null)
        {
            return new WindowsWizardDesktopAppsProposal(
                EnableDesktopApps: enableDesktopApps,
                ExpectedBeforeBytes: currentSettingsBytes,
                ProposedSettings: settings,
                ProposedAfterBytes: null,
                Decision: new SettingsGateDecision(SettingGate.Owner, [], encoded.Error?.Code ?? "invalid-file"),
                RequiresOwnerProof: true,
                ChangeDigest: null);
        }

        var decision = OwnerAuthAndGateModel.EvaluateSettingsBytesGate(
            currentSettingsBytes,
            encoded.Bytes,
            DoctorFindingPlatform.Windows,
            windowsSelf);
        var requiresOwnerProof = decision.InvalidCode is not null
            || decision.NeedsOwnerAuthentication
            || decision.WideningChanges.Count > 0;
        var digest = OwnerAuthAndGateModel.ComputeChangeDigest(currentSettingsBytes ?? [], encoded.Bytes);

        return new WindowsWizardDesktopAppsProposal(
            EnableDesktopApps: enableDesktopApps,
            ExpectedBeforeBytes: currentSettingsBytes,
            ProposedSettings: settings,
            ProposedAfterBytes: encoded.Bytes,
            Decision: decision,
            RequiresOwnerProof: requiresOwnerProof,
            ChangeDigest: digest);
    }

    /// <summary>
    /// Validate H5 read-only, compare-before-write TOCTOU bytes, S4 gate validity, and
    /// single-use digest-bound <see cref="OwnerAuthProof"/> BEFORE writing <c>daemon-settings.json</c>
    /// from the wizard Consent step.
    /// Never consumes <paramref name="ownerProof"/> on TOCTOU mismatch or invalid proposal.
    /// </summary>
    public static WindowsWizardConsentWritePlanResult PlanConsentDesktopAppsWrite(
        WindowsWizardDesktopAppsProposal proposal,
        byte[]? currentDiskBytes,
        bool currentlyEffectiveDesktopApps,
        bool isConfigReadOnly,
        OwnerAuthProof? ownerProof = null)
    {
        ArgumentNullException.ThrowIfNull(proposal);

        if (proposal.EnableDesktopApps == currentlyEffectiveDesktopApps)
        {
            return WindowsWizardConsentWritePlanResult.NoWriteNeeded(proposal);
        }
        if (isConfigReadOnly)
        {
            return WindowsWizardConsentWritePlanResult.Fail("config-readonly", proposal);
        }
        if (!DaemonSettingsWriteModel.CompareBeforeWriteBytesEqual(proposal.ExpectedBeforeBytes, currentDiskBytes))
        {
            return WindowsWizardConsentWritePlanResult.Fail("file-changed-concurrently", proposal);
        }
        if (proposal.Decision.InvalidCode is not null
            || proposal.ProposedAfterBytes is null
            || proposal.ProposedSettings is null
            || string.IsNullOrEmpty(proposal.ChangeDigest))
        {
            return WindowsWizardConsentWritePlanResult.Fail(proposal.Decision.InvalidCode ?? "invalid-proposal", proposal);
        }

        if (proposal.RequiresOwnerProof)
        {
            if (ownerProof is null)
            {
                return WindowsWizardConsentWritePlanResult.Fail("owner-auth-required", proposal);
            }
            if (proposal.Decision.NeedsOwnerAuthentication)
            {
                // Writer will consume this proof inside PlanSettingsWrite; pre-check without consuming.
                if (ownerProof.IsConsumed
                    || ownerProof.IsExpired
                    || !string.Equals(ownerProof.ChangeDigest, proposal.ChangeDigest, StringComparison.Ordinal))
                {
                    return WindowsWizardConsentWritePlanResult.Fail("owner-auth-invalid", proposal);
                }
                return WindowsWizardConsentWritePlanResult.ReadyToWrite(proposal, passOwnerProofToWriter: true);
            }

            // Widening wizard action (such as enabling native-desktop where registry gate is sheet):
            // verify and consume the single-use digest-bound OwnerAuthProof strictly here.
            if (!ownerProof.Consume(proposal.ChangeDigest))
            {
                return WindowsWizardConsentWritePlanResult.Fail("owner-auth-invalid", proposal);
            }
            return WindowsWizardConsentWritePlanResult.ReadyToWrite(proposal, passOwnerProofToWriter: false);
        }

        return WindowsWizardConsentWritePlanResult.ReadyToWrite(proposal, passOwnerProofToWriter: false);
    }

    public static bool EffectiveConsentSwitchState(WindowsWizardFacts facts, WindowsWizardDraftState draft) =>
        draft.DesktopApps ?? facts.EffectiveDesktopAppsEnabled;

    public static WindowsWizardSessionState OpenWizard(
        WindowsWizardFacts facts,
        SetupRecord? record,
        WindowsWizardOpenMode mode = WindowsWizardOpenMode.FirstLaunch,
        int defaultsVersion = SetupRecordModel.CurrentConsentDefaultsVersion,
        TimeZoneInfo? timeZone = null,
        AppStrings? strings = null)
    {
        var s = strings ?? AppStrings.EnglishFallback;
        var savedDraft = SetupRecordModel.FilterDraftChoices(record, SetupSurface.App, defaultsVersion);
        var draft = new WindowsWizardDraftState(
            SelectedClients: savedDraft?.SelectedClients ?? [],
            DesktopApps: savedDraft?.DesktopApps);

        if (mode == WindowsWizardOpenMode.Review)
        {
            return new WindowsWizardSessionState(WindowsWizardStep.Welcome, draft);
        }
        if (mode == WindowsWizardOpenMode.FirstLaunch && savedDraft is null)
        {
            return new WindowsWizardSessionState(WindowsWizardStep.Welcome, draft);
        }

        var (evaluated, _) = EvaluateSteps(facts, record, defaultsVersion, timeZone, s);
        var actionable = evaluated
            .Where(st => st.Step != WindowsWizardStep.Welcome && st.Step != WindowsWizardStep.Done)
            .ToList();

        WindowsWizardStep targetStep;
        var firstPending = actionable.FirstOrDefault(st => !st.Done && !st.Skipped);
        if (firstPending is not null)
        {
            targetStep = firstPending.Step;
        }
        else
        {
            var firstOpenRequired = actionable.FirstOrDefault(st => st.Required && !st.Done);
            targetStep = firstOpenRequired?.Step ?? WindowsWizardStep.Done;
        }

        string? resumeNotice = null;
        if (savedDraft is not null)
        {
            var savedStep = FromSetupStepId(savedDraft.Step);
            if (savedStep is not null)
            {
                var savedIndex = IndexOfStep(evaluated, savedStep.Value);
                var targetIndex = IndexOfStep(evaluated, targetStep);
                if (savedIndex >= 0 && targetIndex > savedIndex && targetIndex >= 2)
                {
                    var priorDoneCount = evaluated.Take(targetIndex).Count(st => st.Done);
                    if (priorDoneCount == targetIndex)
                    {
                        resumeNotice = s.Text(
                            "wizard.resume.banner",
                            new Dictionary<string, string>(StringComparer.Ordinal)
                            {
                                ["step"] = (targetIndex + 1).ToString(CultureInfo.InvariantCulture),
                                ["last"] = targetIndex.ToString(CultureInfo.InvariantCulture),
                            });
                    }
                }
            }
        }

        return new WindowsWizardSessionState(targetStep, draft, ResumeNotice: resumeNotice);
    }

    public static WindowsWizardTransition GoBack(
        WindowsWizardSessionState state,
        string at)
    {
        var idx = IndexOfStep(WindowsSteps, state.CurrentStep);
        if (idx <= 0)
        {
            return new WindowsWizardTransition(state, WindowsWizardRecordEffect.None);
        }
        var next = state with
        {
            CurrentStep = WindowsSteps[idx - 1],
            ResumeNotice = null,
        };
        var update = new SetupRecordUpdate(
            By: SetupWriter.App,
            At: at,
            Draft: SetupDraftChange.Set(next.Draft.ToSetupDraft(next.CurrentStep)));
        return new WindowsWizardTransition(next, new WindowsWizardRecordEffect(RecordUpdate: update));
    }

    public static WindowsWizardTransition GoNext(
        WindowsWizardSessionState state,
        WindowsWizardFacts facts,
        SetupRecord? record,
        string at,
        int defaultsVersion = SetupRecordModel.CurrentConsentDefaultsVersion)
    {
        var (evaluated, _) = EvaluateSteps(facts, record, defaultsVersion);
        var idx = IndexOfStep(evaluated, state.CurrentStep);
        if (idx < 0)
        {
            return new WindowsWizardTransition(state, WindowsWizardRecordEffect.None);
        }
        var current = evaluated[idx];
        if (current.Step == WindowsWizardStep.Done)
        {
            return Finish(state, facts, record, at, defaultsVersion);
        }
        if (current.Step == WindowsWizardStep.Consent)
        {
            var switchOn = EffectiveConsentSwitchState(facts, state.Draft);
            if (!current.Done || switchOn != facts.EffectiveDesktopAppsEnabled)
            {
                return new WindowsWizardTransition(state, WindowsWizardRecordEffect.None);
            }
        }
        if (current.Required && !current.Done)
        {
            return new WindowsWizardTransition(state, WindowsWizardRecordEffect.None);
        }
        if (idx + 1 >= evaluated.Count)
        {
            return new WindowsWizardTransition(state, WindowsWizardRecordEffect.None);
        }

        var next = state with
        {
            CurrentStep = evaluated[idx + 1].Step,
            ResumeNotice = null,
        };
        var update = new SetupRecordUpdate(
            By: SetupWriter.App,
            At: at,
            Draft: SetupDraftChange.Set(next.Draft.ToSetupDraft(next.CurrentStep)));
        return new WindowsWizardTransition(next, new WindowsWizardRecordEffect(RecordUpdate: update));
    }

    public static WindowsWizardTransition ConfirmConsent(
        WindowsWizardSessionState state,
        bool desktopApps,
        WindowsWizardConsentOutcome outcome,
        string at,
        int defaultsVersion = SetupRecordModel.CurrentConsentDefaultsVersion,
        AppStrings? strings = null,
        bool? committedDesktopApps = null)
    {
        var s = strings ?? AppStrings.EnglishFallback;
        switch (outcome.Kind)
        {
            case WindowsWizardConsentOutcomeKind.Cancelled:
            {
                var msg = string.IsNullOrEmpty(outcome.Message) ? s.Text("wizard.consent.cancelled") : outcome.Message;
                var revertedDraft = state.Draft with { DesktopApps = committedDesktopApps };
                var nextState = state with
                {
                    CurrentStep = WindowsWizardStep.Consent,
                    Draft = revertedDraft,
                    ConsentFeedback = msg,
                };
                var effect = state.Draft.DesktopApps != committedDesktopApps
                    ? new WindowsWizardRecordEffect(RecordUpdate: new SetupRecordUpdate(
                        By: SetupWriter.App,
                        At: at,
                        Draft: SetupDraftChange.Set(revertedDraft.ToSetupDraft(WindowsWizardStep.Consent))))
                    : WindowsWizardRecordEffect.None;
                return new WindowsWizardTransition(nextState, effect);
            }
            case WindowsWizardConsentOutcomeKind.Failed:
            {
                var msg = string.IsNullOrEmpty(outcome.Message) ? s.Text("wizard.consent.save-failed") : outcome.Message;
                var revertedDraft = state.Draft with { DesktopApps = committedDesktopApps };
                var nextState = state with
                {
                    CurrentStep = WindowsWizardStep.Consent,
                    Draft = revertedDraft,
                    ConsentFeedback = msg,
                };
                var effect = state.Draft.DesktopApps != committedDesktopApps
                    ? new WindowsWizardRecordEffect(RecordUpdate: new SetupRecordUpdate(
                        By: SetupWriter.App,
                        At: at,
                        Draft: SetupDraftChange.Set(revertedDraft.ToSetupDraft(WindowsWizardStep.Consent))))
                    : WindowsWizardRecordEffect.None;
                return new WindowsWizardTransition(nextState, effect);
            }
            default:
            {
                var nextDraft = state.Draft with { DesktopApps = desktopApps };
                var consentIdx = IndexOfStep(WindowsSteps, WindowsWizardStep.Consent);
                var nextStep = consentIdx >= 0 && consentIdx + 1 < WindowsSteps.Count
                    ? WindowsSteps[consentIdx + 1]
                    : WindowsWizardStep.Command;
                var next = state with
                {
                    CurrentStep = nextStep,
                    Draft = nextDraft,
                    ConsentFeedback = null,
                    ResumeNotice = null,
                };
                var update = new SetupRecordUpdate(
                    By: SetupWriter.App,
                    At: at,
                    Consent: new SetupConsentInput(defaultsVersion, desktopApps),
                    Draft: SetupDraftChange.Set(next.Draft.ToSetupDraft(next.CurrentStep)));
                return new WindowsWizardTransition(next, new WindowsWizardRecordEffect(RecordUpdate: update));
            }
        }
    }

    public static WindowsWizardTransition SkipCurrentStep(
        WindowsWizardSessionState state,
        string at)
    {
        if (state.CurrentStep is WindowsWizardStep.Welcome or WindowsWizardStep.Done)
        {
            return new WindowsWizardTransition(state, WindowsWizardRecordEffect.None);
        }
        var idx = IndexOfStep(WindowsSteps, state.CurrentStep);
        if (idx < 0 || idx + 1 >= WindowsSteps.Count)
        {
            return new WindowsWizardTransition(state, WindowsWizardRecordEffect.None);
        }

        var skipped = state.CurrentStep;
        var next = state with
        {
            CurrentStep = WindowsSteps[idx + 1],
            ResumeNotice = null,
        };
        var update = new SetupRecordUpdate(
            By: SetupWriter.App,
            At: at,
            Skip: [ToSetupStepId(skipped)],
            Draft: SetupDraftChange.Set(next.Draft.ToSetupDraft(next.CurrentStep)));
        return new WindowsWizardTransition(next, new WindowsWizardRecordEffect(RecordUpdate: update));
    }

    public static WindowsWizardTransition FinishLater(
        WindowsWizardSessionState state,
        string at)
    {
        var update = new SetupRecordUpdate(
            By: SetupWriter.App,
            At: at,
            Draft: SetupDraftChange.Set(state.Draft.ToSetupDraft(state.CurrentStep)));
        return new WindowsWizardTransition(
            state,
            new WindowsWizardRecordEffect(RecordUpdate: update, SetFinishLaterFlag: true, ShouldClose: true));
    }

    public static WindowsWizardTransition Finish(
        WindowsWizardSessionState state,
        WindowsWizardFacts facts,
        SetupRecord? record,
        string at,
        int defaultsVersion = SetupRecordModel.CurrentConsentDefaultsVersion)
    {
        var (evaluated, _) = EvaluateSteps(facts, record, defaultsVersion);
        var allRequiredDone = evaluated.All(st => !st.Required || st.Done);
        if (allRequiredDone)
        {
            var update = new SetupRecordUpdate(
                By: SetupWriter.App,
                At: at,
                CompletedOnce: true,
                Draft: SetupDraftChange.Remove);
            return new WindowsWizardTransition(
                state,
                new WindowsWizardRecordEffect(RecordUpdate: update, SetFinishLaterFlag: false, ShouldClose: true));
        }

        var draftUpdate = new SetupRecordUpdate(
            By: SetupWriter.App,
            At: at,
            Draft: SetupDraftChange.Set(state.Draft.ToSetupDraft(state.CurrentStep)));
        return new WindowsWizardTransition(
            state,
            new WindowsWizardRecordEffect(RecordUpdate: draftUpdate, SetFinishLaterFlag: true, ShouldClose: true));
    }

    public static WindowsWizardTransition ReviewSetup(
        WindowsWizardSessionState state,
        string at)
    {
        var next = state with
        {
            CurrentStep = WindowsWizardStep.Welcome,
            ResumeNotice = null,
        };
        var update = new SetupRecordUpdate(
            By: SetupWriter.App,
            At: at,
            Draft: SetupDraftChange.Set(next.Draft.ToSetupDraft(WindowsWizardStep.Welcome)));
        return new WindowsWizardTransition(next, new WindowsWizardRecordEffect(RecordUpdate: update));
    }

    public static WindowsWizardTransition JumpToStep(
        WindowsWizardSessionState state,
        WindowsWizardStep step,
        string at)
    {
        var next = state with
        {
            CurrentStep = step,
            ResumeNotice = null,
        };
        var update = new SetupRecordUpdate(
            By: SetupWriter.App,
            At: at,
            Draft: SetupDraftChange.Set(next.Draft.ToSetupDraft(step)));
        return new WindowsWizardTransition(next, new WindowsWizardRecordEffect(RecordUpdate: update));
    }

    public static WindowsWizardTransition SelectLanguage(
        WindowsWizardSessionState state,
        WindowsWizardLanguageChoice choice,
        string at)
    {
        var update = new SetupRecordUpdate(
            By: SetupWriter.App,
            At: at,
            Language: ToLanguageChange(choice));
        return new WindowsWizardTransition(state, new WindowsWizardRecordEffect(RecordUpdate: update));
    }

    public static WindowsWizardTransition UpdateSelectedClients(
        WindowsWizardSessionState state,
        IReadOnlyList<string> selectedClients,
        string at)
    {
        var unique = new List<string>();
        foreach (var id in selectedClients)
        {
            if (unique.Count >= SetupRecordModel.MaxDraftClients) break;
            if (SetupRecordModel.IsValidClientId(id) && !unique.Contains(id, StringComparer.Ordinal))
            {
                unique.Add(id);
            }
        }
        var next = state with { Draft = state.Draft with { SelectedClients = unique } };
        var update = new SetupRecordUpdate(
            By: SetupWriter.App,
            At: at,
            Draft: SetupDraftChange.Set(next.Draft.ToSetupDraft(next.CurrentStep)));
        return new WindowsWizardTransition(next, new WindowsWizardRecordEffect(RecordUpdate: update));
    }

    public static WindowsWizardTransition SetDraftDesktopApps(
        WindowsWizardSessionState state,
        bool enabled,
        string at)
    {
        var next = state with
        {
            Draft = state.Draft with { DesktopApps = enabled },
            ConsentFeedback = null,
        };
        var update = new SetupRecordUpdate(
            By: SetupWriter.App,
            At: at,
            Draft: SetupDraftChange.Set(next.Draft.ToSetupDraft(next.CurrentStep)));
        return new WindowsWizardTransition(next, new WindowsWizardRecordEffect(RecordUpdate: update));
    }

    public static WindowsWizardViewModel BuildViewModel(
        WindowsWizardSessionState state,
        WindowsWizardFacts facts,
        SetupRecord? record,
        int defaultsVersion = SetupRecordModel.CurrentConsentDefaultsVersion,
        TimeZoneInfo? timeZone = null,
        AppStrings? strings = null)
    {
        var s = strings ?? AppStrings.EnglishFallback;
        var tz = timeZone ?? TimeZoneInfo.Local;
        var (evaluated, _) = EvaluateSteps(facts, record, defaultsVersion, tz, s);
        var stepIdx = IndexOfStep(evaluated, state.CurrentStep);
        if (stepIdx < 0) stepIdx = 0;
        var currentStatus = evaluated[stepIdx];

        var openRequired = evaluated.Where(st => st.Required && !st.Done).ToList();
        var openItems = new List<WindowsWizardOpenItem>();
        foreach (var reqStep in openRequired)
        {
            if (reqStep.Findings.Count == 0)
            {
                openItems.Add(new WindowsWizardOpenItem(
                    Step: reqStep.Step,
                    FindingCode: null,
                    Title: reqStep.Title,
                    Body: s.Text("wizard.done.open-item-body"),
                    ActionTitle: s.Text(
                        "wizard.done.open-item-action",
                        new Dictionary<string, string>(StringComparer.Ordinal) { ["step"] = reqStep.Title })));
            }
            else
            {
                foreach (var spec in reqStep.Findings)
                {
                    openItems.Add(new WindowsWizardOpenItem(
                        Step: reqStep.Step,
                        FindingCode: spec.Code,
                        Title: s.Text(spec.TitleKey),
                        Body: s.Text(spec.BodyKey),
                        ActionTitle: s.Text(
                            "wizard.done.open-item-action",
                            new Dictionary<string, string>(StringComparer.Ordinal) { ["step"] = reqStep.Title })));
                }
            }
        }

        var allRequiredDone = openRequired.Count == 0;
        var doneTitle = allRequiredDone ? s.Text("wizard.done.title.all-set") : s.Text("wizard.done.title.almost-there");
        var doneSubtitle = allRequiredDone ? s.Text("wizard.done.subtitle.all-set") : s.Text("wizard.done.subtitle.almost-there");

        var canGoNext = currentStatus.Step switch
        {
            WindowsWizardStep.Service => currentStatus.Done,
            _ => true,
        };
        var nextTitle = currentStatus.Step switch
        {
            WindowsWizardStep.Welcome => s.Text("wizard.footer.get-started"),
            WindowsWizardStep.Done => allRequiredDone ? s.Text("wizard.done.finish") : s.Text("wizard.done.close"),
            _ => s.Text("wizard.footer.continue"),
        };

        var canSkip = currentStatus.Step is not (WindowsWizardStep.Welcome or WindowsWizardStep.Done) && !currentStatus.Done;
        var footer = new WindowsWizardFooter(
            StepNumber: stepIdx + 1,
            TotalSteps: evaluated.Count,
            PositionText: s.Text(
                "wizard.footer.position",
                new Dictionary<string, string>(StringComparer.Ordinal)
                {
                    ["step"] = (stepIdx + 1).ToString(CultureInfo.InvariantCulture),
                    ["total"] = evaluated.Count.ToString(CultureInfo.InvariantCulture),
                }),
            CanGoBack: stepIdx > 0,
            BackTitle: s.Text("wizard.footer.back"),
            CanGoNext: canGoNext,
            NextTitle: nextTitle,
            CanSkip: canSkip,
            SkipTitle: s.Text("wizard.footer.skip"),
            CanFinishLater: currentStatus.Step != WindowsWizardStep.Done,
            FinishLaterTitle: s.Text("wizard.footer.finish-later"));

        var recordedConsent = SetupRecordModel.EffectiveConsent(record, defaultsVersion);
        var recordedConsentLabel = recordedConsent is not null
            ? FormatDoneLabel(recordedConsent.Stamp, SetupSurface.App, tz, s)
            : null;

        return new WindowsWizardViewModel(
            CurrentStep: currentStatus.Step,
            CurrentStepTitle: currentStatus.Step == WindowsWizardStep.Done ? doneTitle : currentStatus.Title,
            Steps: evaluated,
            Footer: footer,
            ResumeNotice: state.ResumeNotice,
            AllRequiredStepsDone: allRequiredDone,
            OpenItems: openItems,
            DoneTitle: doneTitle,
            DoneSubtitle: doneSubtitle,
            ShouldWriteCompletedOnce: allRequiredDone,
            SelectedLanguage: LanguageChoiceFromRecord(record),
            ConsentDesktopAppsSwitchOn: EffectiveConsentSwitchState(facts, state.Draft),
            RecordedConsentLabel: recordedConsentLabel);
    }

    public static string FormatDoneLabel(
        SetupStamp? stamp,
        SetupSurface viewedFrom,
        TimeZoneInfo? timeZone = null,
        AppStrings? strings = null)
    {
        var s = strings ?? AppStrings.EnglishFallback;
        if (stamp is null || SetupRecordModel.DraftSurfaceOf(stamp.By) == viewedFrom)
        {
            return s.Text("first-run.status.done");
        }
        if (stamp.By == SetupWriter.Cli)
        {
            var day = FormatStampDay(stamp.At, timeZone ?? TimeZoneInfo.Local, s);
            return day is not null
                ? s.Text("first-run.status.done-in-cli-on", new Dictionary<string, string>(StringComparer.Ordinal) { ["date"] = day })
                : s.Text("first-run.status.done-in-cli");
        }
        return s.Text("first-run.status.done-in-app");
    }

    public static string? FormatStampDay(string at, TimeZoneInfo timeZone, AppStrings? strings = null)
    {
        var s = strings ?? AppStrings.EnglishFallback;
        if (!SetupRecordModel.IsValidSetupStamp(at))
        {
            return null;
        }
        if (!DateTimeOffset.TryParseExact(
                at,
                "yyyy-MM-dd'T'HH:mm:ss'Z'",
                CultureInfo.InvariantCulture,
                DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal,
                out var utc))
        {
            return null;
        }
        var local = TimeZoneInfo.ConvertTime(utc, timeZone);
        var monthKey = $"first-run.month.{local.Month.ToString(CultureInfo.InvariantCulture)}";
        return s.Text(
            "first-run.date.day-month",
            new Dictionary<string, string>(StringComparer.Ordinal)
            {
                ["day"] = local.Day.ToString(CultureInfo.InvariantCulture),
                ["month"] = s.Text(monthKey),
            });
    }

    private static int IndexOfStep(IReadOnlyList<WindowsWizardStep> steps, WindowsWizardStep target)
    {
        for (var i = 0; i < steps.Count; i++)
        {
            if (steps[i] == target) return i;
        }
        return -1;
    }

    private static int IndexOfStep(IReadOnlyList<WindowsWizardStepStatus> steps, WindowsWizardStep target)
    {
        for (var i = 0; i < steps.Count; i++)
        {
            if (steps[i].Step == target) return i;
        }
        return -1;
    }
}
