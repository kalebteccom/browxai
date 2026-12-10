#nullable enable

using System;
using System.Security.Cryptography;
using System.Text;

namespace Browxai.Core;

/// <summary>
/// How Browxai is packaged for Windows Start-at-logon registration
/// (RFC 0028 section 6.2 &amp; S17).
/// </summary>
public enum StartupRegistrationMode
{
    /// <summary>Primary path: MSIX <c>Windows.ApplicationModel.StartupTask</c>.</summary>
    MsixStartupTask,

    /// <summary>
    /// Unpackaged fallback: per-user, non-elevated Task Scheduler logon task.
    /// Strictly OFF by default and created only after explicit Settings opt-in
    /// with Windows Hello / owner consent verification (S17).
    /// </summary>
    UnpackagedTaskScheduler,
}

/// <summary>
/// Mirrors <c>Windows.ApplicationModel.StartupTaskState</c> plus unpackaged/error states.
/// </summary>
public enum WindowsStartupState
{
    Disabled,
    DisabledByUser,
    Enabled,
    DisabledByPolicy,
    EnabledByPolicy,
    Unavailable,
    Unknown,
}

public enum StartupRowVisualState
{
    On,
    Off,
    Warning,
    Locked,
    Unknown,
}

public enum StartupRowActionKind
{
    None,
    EnableMsixStartupTask,
    DisableMsixStartupTask,
    EnableUnpackagedScheduledTask,
    RemoveUnpackagedScheduledTask,
    OpenWindowsStartupSettings,
}

public sealed record StartupTaskPresentation(
    StartupRegistrationMode Mode,
    WindowsStartupState State,
    bool IsEnabled,
    bool ToggleVisible,
    bool ToggleInteractive,
    bool RequiresOwnerConsentToEnable,
    StartupRowVisualState VisualState,
    string DetailText,
    string? ActionTitle,
    StartupRowActionKind Action,
    string? SettingsUri)
{
    /// <summary>S12 &amp; S17 invariant: startup registration never elevates.</summary>
    public bool RequiresElevation => false;
}

public enum TaskSchedulerRunLevel
{
    /// <summary>Standard medium-integrity user token only (S12/S17 mandatory).</summary>
    LeastPrivilege,
}

public sealed record ScheduledTaskSpec(
    string TaskFolder,
    string TaskName,
    string ExecutablePath,
    string Arguments,
    TaskSchedulerRunLevel RunLevel,
    bool PerUserLogonTrigger)
{
    /// <summary>S12 &amp; S17 invariant: never creates an elevated or machine-wide task.</summary>
    public bool IsElevated => false;
}

public enum StartupTransitionStatus
{
    Allowed,
    RequiresWindowsSettings,
    BlockedByPolicy,
    RequiresExplicitOptIn,
    RequiresOwnerAuth,
    InvalidExecutablePath,
    NoChange,
}

public sealed record StartupTransitionDecision(
    StartupTransitionStatus Status,
    StartupRowActionKind PlannedAction,
    string Message,
    ScheduledTaskSpec? TaskSpec = null,
    string? SettingsUri = null)
{
    public bool IsAllowed => Status == StartupTransitionStatus.Allowed;
}

/// <summary>
/// Pure state mapping and transition rules for Windows Start-at-logon registration
/// (MSIX <c>StartupTask</c> primary + opt-in non-elevated Task Scheduler fallback,
/// RFC 0028 sections 6.2, 7.3; S12, S17).
/// </summary>
public static class StartupTaskModel
{
    /// <summary>TaskId declared in <c>Package.appxmanifest</c> for MSIX StartupTask.</summary>
    public const string MsixStartupTaskId = "BrowxaiStartupTask";

    /// <summary>Windows Settings deep link shown when startup is disabled by user or policy.</summary>
    public const string WindowsStartupSettingsUri = "ms-settings:startupapps";

    /// <summary>User-scoped Task Scheduler folder and task name for unpackaged opt-in fallback.</summary>
    public const string UnpackagedTaskFolder = @"\Browxai";
    public const string UnpackagedTaskName = "BrowxaiLogonStart";
    public const string UnpackagedTaskArguments = "--tray";

    /// <summary>S17 invariant: unpackaged Task Scheduler fallback is OFF by default.</summary>
    public const bool DefaultUnpackagedEnabled = false;

    public const string UnpackagedEnableAuthReason = "start Browxai automatically when you sign in to Windows";

    /// <summary>
    /// Map raw Windows startup state and packaging mode into UI presentation state.
    /// </summary>
    public static StartupTaskPresentation MapState(
        StartupRegistrationMode mode,
        WindowsStartupState state,
        bool busy = false,
        string? unknownDetail = null,
        AppStrings? strings = null)
    {
        var s = strings ?? AppStrings.EnglishFallback;
        if (mode == StartupRegistrationMode.MsixStartupTask)
        {
            return state switch
            {
                WindowsStartupState.Enabled => new StartupTaskPresentation(
                    Mode: mode,
                    State: state,
                    IsEnabled: true,
                    ToggleVisible: true,
                    ToggleInteractive: !busy,
                    RequiresOwnerConsentToEnable: false,
                    VisualState: StartupRowVisualState.On,
                    DetailText: s.Text("tray.row.detail.on"),
                    ActionTitle: null,
                    Action: StartupRowActionKind.DisableMsixStartupTask,
                    SettingsUri: null),

                WindowsStartupState.Disabled => new StartupTaskPresentation(
                    Mode: mode,
                    State: state,
                    IsEnabled: false,
                    ToggleVisible: true,
                    ToggleInteractive: !busy,
                    RequiresOwnerConsentToEnable: false,
                    VisualState: StartupRowVisualState.Off,
                    DetailText: s.Text("tray.row.detail.off"),
                    ActionTitle: null,
                    Action: StartupRowActionKind.EnableMsixStartupTask,
                    SettingsUri: null),

                WindowsStartupState.DisabledByUser => new StartupTaskPresentation(
                    Mode: mode,
                    State: state,
                    IsEnabled: false,
                    ToggleVisible: false,
                    ToggleInteractive: false,
                    RequiresOwnerConsentToEnable: false,
                    VisualState: StartupRowVisualState.Warning,
                    DetailText: s.Text("tray.startup.disabled-by-user"),
                    ActionTitle: s.Text("tray.action.open-startup-settings"),
                    Action: StartupRowActionKind.OpenWindowsStartupSettings,
                    SettingsUri: WindowsStartupSettingsUri),

                WindowsStartupState.DisabledByPolicy => new StartupTaskPresentation(
                    Mode: mode,
                    State: state,
                    IsEnabled: false,
                    ToggleVisible: false,
                    ToggleInteractive: false,
                    RequiresOwnerConsentToEnable: false,
                    VisualState: StartupRowVisualState.Locked,
                    DetailText: s.Text("tray.startup.disabled-by-policy"),
                    ActionTitle: null,
                    Action: StartupRowActionKind.None,
                    SettingsUri: null),

                WindowsStartupState.EnabledByPolicy => new StartupTaskPresentation(
                    Mode: mode,
                    State: state,
                    IsEnabled: true,
                    ToggleVisible: true,
                    ToggleInteractive: false,
                    RequiresOwnerConsentToEnable: false,
                    VisualState: StartupRowVisualState.Locked,
                    DetailText: s.Text("tray.startup.enabled-by-policy"),
                    ActionTitle: null,
                    Action: StartupRowActionKind.None,
                    SettingsUri: null),

                WindowsStartupState.Unavailable => new StartupTaskPresentation(
                    Mode: mode,
                    State: state,
                    IsEnabled: false,
                    ToggleVisible: false,
                    ToggleInteractive: false,
                    RequiresOwnerConsentToEnable: false,
                    VisualState: StartupRowVisualState.Unknown,
                    DetailText: s.Text("tray.startup.unavailable"),
                    ActionTitle: null,
                    Action: StartupRowActionKind.None,
                    SettingsUri: null),

                _ => new StartupTaskPresentation(
                    Mode: mode,
                    State: WindowsStartupState.Unknown,
                    IsEnabled: false,
                    ToggleVisible: false,
                    ToggleInteractive: false,
                    RequiresOwnerConsentToEnable: false,
                    VisualState: StartupRowVisualState.Unknown,
                    DetailText: string.IsNullOrWhiteSpace(unknownDetail)
                        ? s.Text("tray.row.detail.unknown")
                        : s.Text(
                            "tray.row.detail.unknown-detail",
                            new System.Collections.Generic.Dictionary<string, string>(StringComparer.Ordinal)
                            {
                                ["detail"] = OperatorPromptModel.SanitizeOneLine(unknownDetail, 60),
                            }),
                    ActionTitle: null,
                    Action: StartupRowActionKind.None,
                    SettingsUri: null),
            };
        }

        // Unpackaged Task Scheduler fallback (OFF by default, opt-in with owner consent, removable in Settings).
        return state switch
        {
            WindowsStartupState.Enabled => new StartupTaskPresentation(
                Mode: mode,
                State: state,
                IsEnabled: true,
                ToggleVisible: true,
                ToggleInteractive: !busy,
                RequiresOwnerConsentToEnable: true,
                VisualState: StartupRowVisualState.On,
                DetailText: s.Text("tray.startup.unpackaged-on"),
                ActionTitle: null,
                Action: StartupRowActionKind.RemoveUnpackagedScheduledTask,
                SettingsUri: null),

            WindowsStartupState.Disabled => new StartupTaskPresentation(
                Mode: mode,
                State: state,
                IsEnabled: false,
                ToggleVisible: true,
                ToggleInteractive: !busy,
                RequiresOwnerConsentToEnable: true,
                VisualState: StartupRowVisualState.Off,
                DetailText: s.Text("tray.startup.unpackaged-off"),
                ActionTitle: null,
                Action: StartupRowActionKind.EnableUnpackagedScheduledTask,
                SettingsUri: null),

            WindowsStartupState.DisabledByPolicy => new StartupTaskPresentation(
                Mode: mode,
                State: state,
                IsEnabled: false,
                ToggleVisible: false,
                ToggleInteractive: false,
                RequiresOwnerConsentToEnable: true,
                VisualState: StartupRowVisualState.Locked,
                DetailText: s.Text("tray.startup.disabled-by-policy"),
                ActionTitle: null,
                Action: StartupRowActionKind.None,
                SettingsUri: null),

            WindowsStartupState.Unavailable => new StartupTaskPresentation(
                Mode: mode,
                State: state,
                IsEnabled: false,
                ToggleVisible: false,
                ToggleInteractive: false,
                RequiresOwnerConsentToEnable: true,
                VisualState: StartupRowVisualState.Unknown,
                DetailText: s.Text("tray.startup.scheduler-unavailable"),
                ActionTitle: null,
                Action: StartupRowActionKind.None,
                SettingsUri: null),

            _ => new StartupTaskPresentation(
                Mode: mode,
                State: WindowsStartupState.Unknown,
                IsEnabled: false,
                ToggleVisible: false,
                ToggleInteractive: false,
                RequiresOwnerConsentToEnable: true,
                VisualState: StartupRowVisualState.Unknown,
                DetailText: string.IsNullOrWhiteSpace(unknownDetail)
                    ? s.Text("tray.row.detail.unknown")
                    : s.Text(
                        "tray.row.detail.unknown-detail",
                        new System.Collections.Generic.Dictionary<string, string>(StringComparer.Ordinal)
                        {
                            ["detail"] = OperatorPromptModel.SanitizeOneLine(unknownDetail, 60),
                        }),
                ActionTitle: null,
                Action: StartupRowActionKind.None,
                SettingsUri: null),
        };
    }

    /// <summary>
    /// Compute canonical SHA-256 digest binding a single-use <see cref="OwnerAuthProof"/>
    /// to enabling the unpackaged per-logon Task Scheduler entry for <paramref name="executablePath"/>.
    /// </summary>
    public static string ComputeUnpackagedEnableDigest(string executablePath)
    {
        var canonical = OperatorChannelProtocol.CanonicalizeWindowsPath(executablePath) ?? "";
        var payload = Encoding.UTF8.GetBytes(
            $"browxai-startup-task-enable-v1\nfolder:{UnpackagedTaskFolder}\ntask:{UnpackagedTaskName}\nexe:{canonical.ToLowerInvariant()}\n");
        return Convert.ToHexStringLower(SHA256.HashData(payload));
    }

    /// <summary>
    /// Plan a user-initiated Start-at-logon toggle transition, enforcing S12 and S17:
    /// - MSIX <c>DisabledByUser</c> directs to <c>ms-settings:startupapps</c>.
    /// - Policy-managed states cannot be overridden by the app.
    /// - Unpackaged Task Scheduler creation requires <paramref name="explicitUserOptIn"/> == true,
    ///   a valid canonical absolute Windows executable path, AND a valid, unconsumed,
    ///   digest-bound <see cref="OwnerAuthProof"/> (consumed atomically on success).
    /// - Disabling/removing an unpackaged task is always permitted without elevation.
    /// </summary>
    public static StartupTransitionDecision PlanToggle(
        StartupRegistrationMode mode,
        WindowsStartupState currentState,
        bool desiredEnabled,
        bool explicitUserOptIn = false,
        string? unpackagedExecutablePath = null,
        OwnerAuthProof? ownerAuthProof = null,
        AppStrings? strings = null)
    {
        var s = strings ?? AppStrings.EnglishFallback;
        if (mode == StartupRegistrationMode.MsixStartupTask)
        {
            if (currentState == WindowsStartupState.DisabledByPolicy)
            {
                return new StartupTransitionDecision(
                    StartupTransitionStatus.BlockedByPolicy,
                    StartupRowActionKind.None,
                    s.Text("tray.startup.disabled-by-policy"));
            }
            if (currentState == WindowsStartupState.EnabledByPolicy)
            {
                return new StartupTransitionDecision(
                    StartupTransitionStatus.BlockedByPolicy,
                    StartupRowActionKind.None,
                    s.Text("tray.startup.enabled-by-policy"));
            }
            if (desiredEnabled)
            {
                if (currentState == WindowsStartupState.Enabled)
                {
                    return new StartupTransitionDecision(
                        StartupTransitionStatus.NoChange,
                        StartupRowActionKind.None,
                        s.Text("tray.row.detail.on"));
                }
                if (currentState == WindowsStartupState.DisabledByUser)
                {
                    return new StartupTransitionDecision(
                        StartupTransitionStatus.RequiresWindowsSettings,
                        StartupRowActionKind.OpenWindowsStartupSettings,
                        s.Text("tray.startup.enable-in-settings"),
                        SettingsUri: WindowsStartupSettingsUri);
                }
                return new StartupTransitionDecision(
                    StartupTransitionStatus.Allowed,
                    StartupRowActionKind.EnableMsixStartupTask,
                    s.Text("tray.row.startup"));
            }

            if (currentState != WindowsStartupState.Enabled)
            {
                return new StartupTransitionDecision(
                    StartupTransitionStatus.NoChange,
                    StartupRowActionKind.None,
                    s.Text("tray.row.detail.off"));
            }
            return new StartupTransitionDecision(
                StartupTransitionStatus.Allowed,
                StartupRowActionKind.DisableMsixStartupTask,
                s.Text("tray.row.startup"));
        }

        // Unpackaged Task Scheduler fallback (S17).
        if (currentState == WindowsStartupState.DisabledByPolicy)
        {
            return new StartupTransitionDecision(
                StartupTransitionStatus.BlockedByPolicy,
                StartupRowActionKind.None,
                s.Text("tray.startup.disabled-by-policy"));
        }

        if (!desiredEnabled)
        {
            if (currentState != WindowsStartupState.Enabled)
            {
                return new StartupTransitionDecision(
                    StartupTransitionStatus.NoChange,
                    StartupRowActionKind.None,
                    s.Text("tray.row.detail.off"));
            }
            return new StartupTransitionDecision(
                StartupTransitionStatus.Allowed,
                StartupRowActionKind.RemoveUnpackagedScheduledTask,
                s.Text("tray.row.startup"));
        }

        if (currentState == WindowsStartupState.Enabled)
        {
            return new StartupTransitionDecision(
                StartupTransitionStatus.NoChange,
                StartupRowActionKind.None,
                s.Text("tray.row.detail.on"));
        }

        if (!explicitUserOptIn)
        {
            return new StartupTransitionDecision(
                StartupTransitionStatus.RequiresExplicitOptIn,
                StartupRowActionKind.None,
                s.Text("tray.startup.opt-in-required"));
        }

        var canonicalExe = unpackagedExecutablePath is not null
            ? OperatorChannelProtocol.CanonicalizeWindowsPath(unpackagedExecutablePath)
            : null;
        if (canonicalExe is null || !canonicalExe.EndsWith(".exe", StringComparison.OrdinalIgnoreCase))
        {
            return new StartupTransitionDecision(
                StartupTransitionStatus.InvalidExecutablePath,
                StartupRowActionKind.None,
                s.Text("tray.startup.invalid-path"));
        }

        var expectedDigest = ComputeUnpackagedEnableDigest(canonicalExe);
        if (ownerAuthProof is null || !ownerAuthProof.Consume(expectedDigest))
        {
            return new StartupTransitionDecision(
                StartupTransitionStatus.RequiresOwnerAuth,
                StartupRowActionKind.None,
                s.Text("tray.startup.auth-required"));
        }

        var spec = new ScheduledTaskSpec(
            TaskFolder: UnpackagedTaskFolder,
            TaskName: UnpackagedTaskName,
            ExecutablePath: canonicalExe,
            Arguments: UnpackagedTaskArguments,
            RunLevel: TaskSchedulerRunLevel.LeastPrivilege,
            PerUserLogonTrigger: true);

        return new StartupTransitionDecision(
            StartupTransitionStatus.Allowed,
            StartupRowActionKind.EnableUnpackagedScheduledTask,
            s.Text("tray.row.startup"),
            TaskSpec: spec);
    }
}
