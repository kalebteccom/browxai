#nullable enable

using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using Browxai.App.Host;
using Browxai.App.Settings;
using Browxai.Core;
using Browxai.Platform.Windows;

namespace Browxai.App.Wizard;

public sealed record WizardLiveSnapshot(
    WindowsWizardFacts Facts,
    SetupRecord? Record,
    bool FinishedLater,
    IReadOnlyList<McpClientInspectionOutcome> McpClients,
    WindowsCommandLinkInspection CommandInspection,
    string? BridgeExecutablePath,
    string? SetupRecordIgnoredReason = null);

/// <summary>
/// Thin coordinator contract connecting <see cref="WizardWindow"/> to
/// <see cref="HostCoordinator"/>, <see cref="SetupRecordFileAdapter"/>,
/// <see cref="McpClientConfigAdapter"/>, <see cref="WindowsCommandLinkAdapter"/>,
/// <see cref="StartupRegistration"/>, and <see cref="DaemonSettingsWriter"/>.
/// </summary>
public interface IWizardHostBridge
{
    AppStrings Strings { get; }
    string CurrentLanguageCode { get; }
    WindowsRuntimeSelfIdentity? SelfIdentity { get; }
    bool IsConfigReadOnly { get; }
    StartupRegistrationMode StartupMode { get; }
    event Action? LanguageChanged;

    Task<WizardLiveSnapshot> LoadSnapshotAsync(CancellationToken ct = default);
    Task<SetupRecordFileWriteOutcome> WriteRecordUpdateAsync(SetupRecordUpdate update, CancellationToken ct = default);
    Task<bool> SetFinishLaterFlagAsync(bool finishedLater, CancellationToken ct = default);
    void ApplyLanguageSelection(WindowsWizardLanguageChoice choice);
    Task<DaemonStartResult> StartOrRestartDaemonAsync(CancellationToken ct = default);
    Task<StartupApplyResult> ApplyStartupToggleAsync(bool desiredEnabled, nint parentHwnd, CancellationToken ct = default);
    Task OpenWindowsStartupSettingsAsync(CancellationToken ct = default);
    Task<McpClientWriteResult> ApplyMcpClientOperationAsync(
        WindowsMcpClientId clientId,
        McpConfigOperation operation,
        string? expectedBeforeSha256Hex,
        CancellationToken ct = default);
    Task<WindowsCommandLinkInstallResult> InstallCommandLinkAsync(CancellationToken ct = default);
    Task<WindowsCommandLinkInstallResult> RepairCommandLinkAsync(CancellationToken ct = default);
    Task<WindowsCommandLinkUninstallResult> UninstallCommandLinkAsync(CancellationToken ct = default);

    /// <summary>
    /// Apply a <c>native-desktop</c> capability change from the wizard Consent step through
    /// RFC 0023 S4's bytes gate, mandatory single-use digest-bound <see cref="OwnerAuthProof"/>
    /// on widening, compare-before-write TOCTOU verification, and <see cref="DaemonSettingsWriter"/>.
    /// </summary>
    Task<WindowsWizardConsentOutcome> ApplyDesktopAppsToggleAsync(
        WindowsWizardFacts facts,
        bool desiredEnabled,
        nint parentHwnd,
        CancellationToken ct = default);
}

public sealed class WizardHostBridge : IWizardHostBridge
{
    private readonly Func<AppStrings> _getStrings;
    private readonly Func<string> _getLanguageCode;
    private readonly Action<string> _setLanguageCode;
    private readonly SetupRecordFileAdapter _setupRecordAdapter;
    private readonly McpClientConfigAdapter _mcpClientAdapter;
    private readonly WindowsCommandLinkAdapter _commandLinkAdapter;
    private readonly Func<bool> _isConfigReadOnly;
    private readonly Func<DaemonRuntimeState> _getDaemonState;
    private readonly Func<(bool Connected, bool Enabled)> _getOperatorChannelState;
    private readonly Func<CancellationToken, Task<WindowsStartupState>> _queryStartupState;
    private readonly Func<bool, nint, CancellationToken, Task<StartupApplyResult>> _applyStartupToggle;
    private readonly Func<CancellationToken, Task> _openWindowsStartupSettings;
    private readonly Func<CancellationToken, Task<DaemonStartResult>> _startDaemon;
    private readonly Func<CancellationToken, Task<(DaemonSettingsReadOutcome? Outcome, bool IsFallbackRead)>> _readSettings;
    private readonly Func<byte[]?, DaemonSettings, OwnerAuthProof?, bool, CancellationToken, Task<SettingsSaveOutcome>> _writeSettings;
    private readonly Func<nint, string, string, OwnerAuthProofResult> _authenticateOwner;
    private readonly Action _onSetupStateChanged;
    private readonly string? _bridgeExecutablePath;

    public AppStrings Strings => _getStrings();
    public string CurrentLanguageCode => _getLanguageCode();
    public WindowsRuntimeSelfIdentity? SelfIdentity { get; }
    public bool IsConfigReadOnly => _isConfigReadOnly();
    public StartupRegistrationMode StartupMode { get; }
    public event Action? LanguageChanged;

    public WizardHostBridge(
        Func<AppStrings> getStrings,
        Func<string> getLanguageCode,
        Action<string> setLanguageCode,
        SetupRecordFileAdapter setupRecordAdapter,
        WindowsCommandLinkAdapter commandLinkAdapter,
        WindowsRuntimeSelfIdentity? selfIdentity,
        StartupRegistrationMode startupMode,
        Func<bool> isConfigReadOnly,
        Func<DaemonRuntimeState> getDaemonState,
        Func<(bool Connected, bool Enabled)> getOperatorChannelState,
        Func<CancellationToken, Task<WindowsStartupState>> queryStartupState,
        Func<bool, nint, CancellationToken, Task<StartupApplyResult>> applyStartupToggle,
        Func<CancellationToken, Task> openWindowsStartupSettings,
        Func<CancellationToken, Task<DaemonStartResult>> startDaemon,
        Func<CancellationToken, Task<(DaemonSettingsReadOutcome? Outcome, bool IsFallbackRead)>> readSettings,
        Func<byte[]?, DaemonSettings, OwnerAuthProof?, bool, CancellationToken, Task<SettingsSaveOutcome>> writeSettings,
        Func<nint, string, string, OwnerAuthProofResult> authenticateOwner,
        Action onSetupStateChanged)
    {
        _getStrings = getStrings;
        _getLanguageCode = getLanguageCode;
        _setLanguageCode = setLanguageCode;
        _setupRecordAdapter = setupRecordAdapter;
        _commandLinkAdapter = commandLinkAdapter;
        SelfIdentity = selfIdentity;
        StartupMode = startupMode;
        _isConfigReadOnly = isConfigReadOnly;
        _getDaemonState = getDaemonState;
        _getOperatorChannelState = getOperatorChannelState;
        _queryStartupState = queryStartupState;
        _applyStartupToggle = applyStartupToggle;
        _openWindowsStartupSettings = openWindowsStartupSettings;
        _startDaemon = startDaemon;
        _readSettings = readSettings;
        _writeSettings = writeSettings;
        _authenticateOwner = authenticateOwner;
        _onSetupStateChanged = onSetupStateChanged;
        _mcpClientAdapter = new McpClientConfigAdapter(isConfigReadOnlyProvider: _isConfigReadOnly);
        _bridgeExecutablePath = ResolveBridgeExecutablePath();
    }

    public async Task<WizardLiveSnapshot> LoadSnapshotAsync(CancellationToken ct = default)
    {
        var (readOutcome, _) = await _readSettings(ct).ConfigureAwait(false);
        var startupState = await _queryStartupState(ct).ConfigureAwait(false);
        var recordRead = await Task.Run(() => _setupRecordAdapter.ReadCurrent(), ct).ConfigureAwait(false);
        var finishedLater = await Task.Run(() => _setupRecordAdapter.ReadFinishLaterFlag(), ct).ConfigureAwait(false);
        var mcpClients = await Task.Run(
            () => _mcpClientAdapter.InspectAllClients(_bridgeExecutablePath, includeHidden: false),
            ct).ConfigureAwait(false);
        var cmdInspect = await Task.Run(
            () => _commandLinkAdapter.Inspect(_bridgeExecutablePath),
            ct).ConfigureAwait(false);

        var daemonState = _getDaemonState();
        var (opConnected, opEnabled) = _getOperatorChannelState();
        var effectiveCaps = readOutcome?.ParsedSettings?.Capabilities ?? Capabilities.Defaults;
        var inheritedCaps = ReadInheritedCapabilitiesEnv();

        var connectedClients = mcpClients
            .Where(c => c.Status.Kind == McpClientConfigStatusKind.Connected)
            .Select(c => ToClientSlug(c.Descriptor.Id))
            .ToList();
        var staleClients = mcpClients
            .Where(c => c.Status.Kind is McpClientConfigStatusKind.DifferentPath or McpClientConfigStatusKind.Unreadable)
            .Select(c => ToClientSlug(c.Descriptor.Id))
            .ToList();
        var ownServerClients = mcpClients
            .Where(c => c.Status.Kind == McpClientConfigStatusKind.OwnServer)
            .Select(c => ToClientSlug(c.Descriptor.Id))
            .ToList();

        var approvalsFact = !opEnabled
            ? DoctorApprovalsChannelFact.OffFailed
            : opConnected
                ? DoctorApprovalsChannelFact.Ready
                : DoctorApprovalsChannelFact.Waiting;

        var facts = new WindowsWizardFacts
        {
            Daemon = daemonState,
            ServiceAnswering = daemonState.Status == DaemonRuntimeStatus.Running,
            StartupMode = StartupMode,
            StartupState = startupState,
            CapabilitiesEffective = effectiveCaps,
            ConnectedClients = connectedClients,
            StaleClients = staleClients,
            OwnServerClients = ownServerClients,
            CommandOnPath = cmdInspect.CommandOnPath,
            CommandShadowed = cmdInspect.CommandShadowed,
            CommandStatusKind = cmdInspect.Kind,
            ApprovalsChannel = approvalsFact,
            ApprovalsEverReady = opConnected,
            CurrentSettingsBytes = readOutcome?.RawBytes,
            InheritedCapabilities = inheritedCaps,
            IsConfigReadOnly = _isConfigReadOnly(),
            SelfIdentity = SelfIdentity,
        };

        return new WizardLiveSnapshot(
            Facts: facts,
            Record: recordRead.State == SetupRecordReadState.Ok ? recordRead.Record : null,
            FinishedLater: finishedLater,
            McpClients: mcpClients,
            CommandInspection: cmdInspect,
            BridgeExecutablePath: _bridgeExecutablePath,
            SetupRecordIgnoredReason: recordRead.State == SetupRecordReadState.Ignored ? recordRead.IgnoredReason : null);
    }

    public async Task<SetupRecordFileWriteOutcome> WriteRecordUpdateAsync(
        SetupRecordUpdate update,
        CancellationToken ct = default)
    {
        var outcome = await _setupRecordAdapter.MergeAndWriteAsync(update, ct).ConfigureAwait(false);
        if (outcome.Ok)
        {
            _onSetupStateChanged();
        }
        return outcome;
    }

    public async Task<bool> SetFinishLaterFlagAsync(bool finishedLater, CancellationToken ct = default)
    {
        var ok = await _setupRecordAdapter.WriteFinishLaterFlagAsync(finishedLater, ct).ConfigureAwait(false);
        if (ok)
        {
            _onSetupStateChanged();
        }
        return ok;
    }

    internal void NotifyLanguageChanged() => LanguageChanged?.Invoke();

    public void ApplyLanguageSelection(WindowsWizardLanguageChoice choice)
    {
        var target = choice switch
        {
            WindowsWizardLanguageChoice.English => "en",
            WindowsWizardLanguageChoice.Spanish => "es",
            _ => LocalizedAppStrings.DetectInitialLanguageCode(),
        };
        if (!string.Equals(_getLanguageCode(), target, StringComparison.OrdinalIgnoreCase))
        {
            _setLanguageCode(target);
        }
    }

    public Task<DaemonStartResult> StartOrRestartDaemonAsync(CancellationToken ct = default) => _startDaemon(ct);

    public Task<StartupApplyResult> ApplyStartupToggleAsync(
        bool desiredEnabled,
        nint parentHwnd,
        CancellationToken ct = default) =>
        _applyStartupToggle(desiredEnabled, parentHwnd, ct);

    public Task OpenWindowsStartupSettingsAsync(CancellationToken ct = default) =>
        _openWindowsStartupSettings(ct);

    public Task<McpClientWriteResult> ApplyMcpClientOperationAsync(
        WindowsMcpClientId clientId,
        McpConfigOperation operation,
        string? expectedBeforeSha256Hex,
        CancellationToken ct = default)
    {
        if (_isConfigReadOnly())
        {
            return Task.FromResult(McpClientWriteResult.Fail(clientId, _mcpClientAdapter.ResolveClientConfigPath(clientId), "config-readonly"));
        }
        return _mcpClientAdapter.ApplyOperationAsync(clientId, operation, _bridgeExecutablePath, expectedBeforeSha256Hex, ct);
    }

    public Task<WindowsCommandLinkInstallResult> InstallCommandLinkAsync(CancellationToken ct = default) =>
        Task.Run(() => _commandLinkAdapter.InstallUserCommandLink(_bridgeExecutablePath), ct);

    public Task<WindowsCommandLinkInstallResult> RepairCommandLinkAsync(CancellationToken ct = default) =>
        Task.Run(() => _commandLinkAdapter.RepairUserCommandLink(_bridgeExecutablePath), ct);

    public Task<WindowsCommandLinkUninstallResult> UninstallCommandLinkAsync(CancellationToken ct = default) =>
        Task.Run(() => _commandLinkAdapter.UninstallUserCommandLink(), ct);

    public async Task<WindowsWizardConsentOutcome> ApplyDesktopAppsToggleAsync(
        WindowsWizardFacts facts,
        bool desiredEnabled,
        nint parentHwnd,
        CancellationToken ct = default)
    {
        var strings = Strings;
        if (desiredEnabled == facts.EffectiveDesktopAppsEnabled)
        {
            return WindowsWizardConsentOutcome.Proceed;
        }
        if (_isConfigReadOnly())
        {
            return WindowsWizardConsentOutcome.Failed(
                SettingsLocalizationModel.FormatUserFacingError(strings, "config-readonly"));
        }

        var proposal = WizardStateModel.EvaluateDesktopAppsToggle(
            currentSettingsBytes: facts.CurrentSettingsBytes,
            enableDesktopApps: desiredEnabled,
            inheritedCapabilities: facts.InheritedCapabilities,
            windowsSelf: SelfIdentity);
        if (proposal.Decision.InvalidCode is not null
            || proposal.ProposedAfterBytes is null
            || proposal.ProposedSettings is null
            || string.IsNullOrEmpty(proposal.ChangeDigest))
        {
            return WindowsWizardConsentOutcome.Failed(
                LocalizedAppStrings.Render(strings, "wizard.consent.cannot-update"));
        }

        OwnerAuthProof? proof = null;
        if (proposal.RequiresOwnerProof)
        {
            var reason = LocalizedAppStrings.Render(strings, "windows.wizard.consent.auth-reason");
            var authResult = await Task.Run(
                () => _authenticateOwner(parentHwnd, reason, proposal.ChangeDigest),
                ct).ConfigureAwait(false);
            if (!authResult.IsAuthenticated || authResult.Proof is null)
            {
                var msg = authResult.Status switch
                {
                    OwnerAuthenticationResult.Cancelled => LocalizedAppStrings.Render(strings, "wizard.consent.cancelled"),
                    OwnerAuthenticationResult.Unavailable => LocalizedAppStrings.Render(strings, "windows.settings.apply.auth-unavailable"),
                    _ => LocalizedAppStrings.Render(strings, "settings-write.auth.failed"),
                };
                return authResult.Status == OwnerAuthenticationResult.Cancelled
                    ? WindowsWizardConsentOutcome.Cancelled(msg)
                    : WindowsWizardConsentOutcome.Failed(msg);
            }
            proof = authResult.Proof;
        }

        // Re-read current on-disk bytes right before planning/writing (compare-before-write TOCTOU check).
        var (freshRead, _) = await _readSettings(ct).ConfigureAwait(false);
        var plan = WizardStateModel.PlanConsentDesktopAppsWrite(
            proposal,
            currentDiskBytes: freshRead?.RawBytes,
            currentlyEffectiveDesktopApps: facts.EffectiveDesktopAppsEnabled,
            isConfigReadOnly: _isConfigReadOnly(),
            ownerProof: proof);
        if (!plan.Ok)
        {
            var errMsg = string.Equals(plan.ErrorCode, "file-changed-concurrently", StringComparison.Ordinal)
                ? LocalizedAppStrings.Render(strings, "wizard.consent.settings-changed")
                : SettingsLocalizationModel.FormatUserFacingError(strings, plan.ErrorCode ?? "write-failed");
            return WindowsWizardConsentOutcome.Failed(errMsg);
        }
        if (!plan.NeedsSettingsWrite)
        {
            return WindowsWizardConsentOutcome.Proceed;
        }

        var save = await _writeSettings(
            proposal.ExpectedBeforeBytes,
            proposal.ProposedSettings,
            plan.PassOwnerProofToWriter ? proof : null,
            true,
            ct).ConfigureAwait(false);
        if (!save.WriteResult.Ok)
        {
            var errMsg = string.Equals(save.WriteResult.ErrorCode, "file-changed-concurrently", StringComparison.Ordinal)
                ? LocalizedAppStrings.Render(strings, "wizard.consent.settings-changed")
                : SettingsLocalizationModel.FormatUserFacingError(strings, save.WriteResult.ErrorCode ?? "write-failed");
            return WindowsWizardConsentOutcome.Failed(errMsg);
        }

        _onSetupStateChanged();
        return WindowsWizardConsentOutcome.Proceed;
    }

    internal static string ToClientSlug(WindowsMcpClientId id) => id switch
    {
        WindowsMcpClientId.ClaudeDesktop => "claude-desktop",
        WindowsMcpClientId.ClaudeCode => "claude-code",
        WindowsMcpClientId.Cursor => "cursor",
        WindowsMcpClientId.Codex => "codex",
        WindowsMcpClientId.Antigravity => "antigravity",
        _ => "client",
    };

    private static IReadOnlyList<string>? ReadInheritedCapabilitiesEnv()
    {
        var raw = Environment.GetEnvironmentVariable("BROWX_CAPABILITIES");
        if (string.IsNullOrWhiteSpace(raw)) return null;
        return raw.Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
    }

    private static string? ResolveBridgeExecutablePath()
    {
        // Strictly resolve the bundled CLI/bridge launcher binary; never fall back to the
        // companion GUI executable (missing launcher must refuse cleanly with a user-facing error).
        var candidates = new[]
        {
            Path.Combine(AppContext.BaseDirectory, "Resources", "bin", CommandLinkModel.WindowsAliasFileName),
            Path.Combine(AppContext.BaseDirectory, CommandLinkModel.WindowsAliasFileName),
        };
        foreach (var candidate in candidates)
        {
            if (string.IsNullOrWhiteSpace(candidate) || !File.Exists(candidate))
            {
                continue;
            }
            var (canonical, err) = McpClientsWindowsModel.ValidateBridgeExecutablePath(candidate);
            if (err is null && canonical is not null)
            {
                return canonical;
            }
        }
        return null;
    }
}
