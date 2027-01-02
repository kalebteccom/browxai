#nullable enable

using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using Browxai.Core;
using Browxai.Platform.Windows;

namespace Browxai.App.Settings;

/// <summary>
/// Immutable snapshot loaded by <see cref="SettingsWindow"/> and its 16 panes from the
/// digest-pinned helper seal store, <c>daemon-settings.json</c>, <c>daemon-effective.json</c>,
/// <c>desktop-app-usage.json</c>, <c>config.json</c>, MCP client configs, startup registration,
/// and live <see cref="DoctorFindingsModel"/> checks.
/// </summary>
public sealed record SettingsHostSnapshot(
    DaemonSettings FileSettings,
    byte[]? ExpectedBeforeBytes,
    DesktopSealVerification SealVerification,
    SealStoreHealthState SealStoreHealth,
    SealKeyStrength? SealKeyStrength,
    string? SealKeyAclPosture,
    VerifiedPermabanSet VerifiedPermaban,
    IReadOnlyList<string> UnverifiedPermaban,
    IReadOnlyList<string> InheritedEnvPermaban,
    IReadOnlyList<string> InheritedEnvAllows,
    TpmResetObservedStatus? TpmResetObserved,
    DaemonEffectiveRecord? EffectiveRecord,
    DesktopAppUsage Usage,
    bool IsConfigReadOnly,
    bool IsFallbackRead,
    bool DesktopListsOutOfSync,
    string? LastPersistWarningCode,
    string? LastRollbackErrorCode,
    string? ReadErrorCode,
    DaemonRuntimeState DaemonState,
    DesktopHelperRuntimeState HelperState,
    bool OperatorChannelConnected,
    bool OperatorChannelEnabled,
    string AppVersion,
    StartupRegistrationMode StartupMode,
    WindowsStartupState StartupState,
    ConfigJsonReadOutcome? UserConfig,
    StoreOnlyOperationalValues StoreOnlyValues,
    IReadOnlyList<McpClientInspectionOutcome> McpClients,
    IReadOnlyList<DoctorFindingSpec> HealthFindings,
    string DaemonLogPath,
    WorkspacePluginsJsonSummary WorkspacePlugins,
    IReadOnlyList<string> InheritedEnvPlugins,
    WindowsCommandLinkInspection? CommandInspection = null,
    string? SetupRecordIgnoredReason = null);

/// <summary>
/// Result of a settings write including whether the daemon was restarted or live desktop
/// lists were pushed so the UI can state truthfully when changes take effect.
/// </summary>
public sealed record SettingsSaveOutcome(
    DaemonSettingsWriteResult WriteResult,
    bool DaemonRestarted,
    bool LivePushed);

/// <summary>
/// Thin coordinator contract connecting <see cref="SettingsWindow"/>, its dialogs, and
/// all 16 panes to <see cref="Host.HostCoordinator"/> and W3b3 platform adapters.
/// </summary>
public interface ISettingsHostBridge
{
    AppStrings Strings { get; }
    string CurrentLanguageCode { get; }
    WindowsRuntimeSelfIdentity? SelfIdentity { get; }
    bool IsConfigReadOnly { get; }
    string? UserConfigPath { get; }
    event Action<bool>? DesktopListsOutOfSyncChanged;
    event Action? LanguageChanged;

    void SetLanguage(string languageCode);
    Task<SettingsHostSnapshot> LoadSnapshotAsync(CancellationToken ct = default);
    OwnerAuthProofResult AuthenticateOwner(nint parentHwnd, string reason, string changeDigest);
    Task<SettingsSaveOutcome> WriteSettingsAsync(
        byte[]? expectedBeforeBytes,
        DaemonSettings proposed,
        OwnerAuthProof? ownerProof,
        bool restartDaemon,
        CancellationToken ct = default);
    Task<HelperSealStatusOutcome?> ProbeSealStatusAsync(CancellationToken ct = default);
    Task<SealResetResult> ResetTpmKeyFamilyAsync(
        OwnerAuthProof ownerProof,
        TpmResetAuthorizationPlan plan,
        CancellationToken ct = default);
    Task<InstalledAppsEnumerationResult> EnumerateInstalledAppsAsync(
        IReadOnlyList<string> existingAlwaysAllowIds,
        IReadOnlyList<string> existingPermabanIds,
        CancellationToken ct = default);

    Task<DaemonStartResult> StartDaemonAsync(CancellationToken ct = default);
    Task<ConfigJsonRepairWriteResult> RepairUserConfigCapabilitiesAsync(
        byte[]? expectedBeforeBytes,
        IReadOnlyList<string> ceiling,
        CapabilityRepairMode mode,
        OwnerAuthProof? ownerAuthProof = null,
        CancellationToken ct = default);
    Task<ConfigJsonStoreOnlyWriteResult> WriteStoreOnlyOperationalKeyAsync(
        byte[]? expectedBeforeBytes,
        StoreOnlyOperationalKey key,
        SettingValue? newValue,
        CancellationToken ct = default);
    PathGuardResult ValidateStorageWorkspacePath(string? candidatePath);
    SafeLogRevealOutcome RevealDiagnosticsLog();
    Task<IReadOnlyList<McpClientInspectionOutcome>> InspectMcpClientsAsync(CancellationToken ct = default);
    Task<McpClientWriteResult> ApplyMcpClientOperationAsync(
        WindowsMcpClientId clientId,
        McpConfigOperation operation,
        string? expectedBeforeSha256Hex,
        CancellationToken ct = default);
    Task<StartupApplyResult> ApplyStartupToggleAsync(
        bool desiredEnabled,
        nint parentHwnd,
        CancellationToken ct = default);
    Task OpenWindowsStartupSettingsAsync(CancellationToken ct = default);
    void OpenSetupWizard(bool reviewMode = true);
    Task<WindowsCommandLinkInstallResult> InstallOrRepairCommandLinkAsync(CancellationToken ct = default);
    Task<WindowsCommandLinkUninstallResult> UninstallCommandLinkAsync(CancellationToken ct = default);
}

/// <summary>
/// Production <see cref="ISettingsHostBridge"/> backed by <see cref="Host.HostCoordinator"/>
/// callbacks plus <see cref="ConfigJsonRepairAdapter"/>, <see cref="McpClientConfigAdapter"/>,
/// <see cref="SafeLogRevealAdapter"/>, and <see cref="StartupRegistration"/>.
/// </summary>
public sealed class SettingsHostBridge : ISettingsHostBridge
{
    private readonly string _stateDirectory;
    private readonly Func<AppStrings> _getStrings;
    private readonly Func<string> _getLanguageCode;
    private readonly Action<string> _setLanguageCode;
    private readonly Func<bool> _isConfigReadOnly;
    private readonly Func<bool> _desktopListsOutOfSync;
    private readonly Func<string?> _lastPersistWarningCode;
    private readonly Func<string?> _lastRollbackErrorCode;
    private readonly Func<IReadOnlyList<string>> _enforcedPermaban;
    private readonly Func<DaemonRuntimeState> _getDaemonState;
    private readonly Func<DesktopHelperRuntimeState> _getHelperState;
    private readonly Func<bool> _isServiceRegistered;
    private readonly Func<(bool Connected, bool Enabled)> _getOperatorChannelState;
    private readonly string _appVersion;
    private readonly StartupRegistrationMode _startupMode;
    private readonly Func<CancellationToken, Task<WindowsStartupState>> _queryStartupState;
    private readonly Func<bool, nint, CancellationToken, Task<StartupApplyResult>> _applyStartupToggle;
    private readonly Func<CancellationToken, Task> _openWindowsStartupSettings;
    private readonly Func<CancellationToken, Task<DaemonStartResult>> _startDaemon;
    private readonly Func<CancellationToken, Task<(DaemonSettingsReadOutcome? Outcome, bool IsFallbackRead)>> _readSettings;
    private readonly Func<CancellationToken, Task<HelperSealStatusOutcome?>> _probeSealStatus;
    private readonly Func<byte[]?, DaemonSettings, OwnerAuthProof?, bool, CancellationToken, Task<SettingsSaveOutcome>> _writeSettings;
    private readonly Func<OwnerAuthProof, TpmResetAuthorizationPlan, CancellationToken, Task<SealResetResult>> _resetKeyFamily;
    private readonly Func<nint, string, string, OwnerAuthProofResult> _authenticateOwner;
    private readonly Func<DesktopAppUsage> _readUsage;
    private readonly Func<byte[]?, IReadOnlyList<string>, CapabilityRepairMode, OwnerAuthProof?, CancellationToken, Task<ConfigJsonRepairWriteResult>>? _repairUserConfig;
    private readonly Action<bool>? _openSetupWizard;

    private readonly ConfigJsonRepairAdapter? _configRepairAdapter;
    private readonly McpClientConfigAdapter _mcpClientAdapter;
    private readonly SafeLogRevealAdapter _logRevealAdapter;
    private readonly WindowsCommandLinkAdapter _commandLinkAdapter;
    private readonly SetupRecordFileAdapter _setupRecordAdapter;
    private readonly string? _bridgeExecutablePath;

    public AppStrings Strings => _getStrings();
    public string CurrentLanguageCode => _getLanguageCode();
    public WindowsRuntimeSelfIdentity? SelfIdentity { get; }
    public bool IsConfigReadOnly => _isConfigReadOnly();
    public string? UserConfigPath => _configRepairAdapter?.ConfigPath;
    public event Action<bool>? DesktopListsOutOfSyncChanged;
    public event Action? LanguageChanged;

    public SettingsHostBridge(
        Func<AppStrings> getStrings,
        Func<string> getLanguageCode,
        Action<string> setLanguageCode,
        string stateDirectory,
        WindowsRuntimeSelfIdentity? selfIdentity,
        string appVersion,
        StartupRegistrationMode startupMode,
        Func<bool> isConfigReadOnly,
        Func<bool> desktopListsOutOfSync,
        Func<string?> lastPersistWarningCode,
        Func<string?> lastRollbackErrorCode,
        Func<IReadOnlyList<string>> enforcedPermaban,
        Func<DaemonRuntimeState> getDaemonState,
        Func<DesktopHelperRuntimeState> getHelperState,
        Func<bool> isServiceRegistered,
        Func<(bool Connected, bool Enabled)> getOperatorChannelState,
        Func<CancellationToken, Task<WindowsStartupState>> queryStartupState,
        Func<bool, nint, CancellationToken, Task<StartupApplyResult>> applyStartupToggle,
        Func<CancellationToken, Task> openWindowsStartupSettings,
        Func<CancellationToken, Task<DaemonStartResult>> startDaemon,
        Func<CancellationToken, Task<(DaemonSettingsReadOutcome? Outcome, bool IsFallbackRead)>> readSettings,
        Func<CancellationToken, Task<HelperSealStatusOutcome?>> probeSealStatus,
        Func<byte[]?, DaemonSettings, OwnerAuthProof?, bool, CancellationToken, Task<SettingsSaveOutcome>> writeSettings,
        Func<OwnerAuthProof, TpmResetAuthorizationPlan, CancellationToken, Task<SealResetResult>> resetKeyFamily,
        Func<nint, string, string, OwnerAuthProofResult> authenticateOwner,
        Func<DesktopAppUsage> readUsage,
        Func<byte[]?, IReadOnlyList<string>, CapabilityRepairMode, OwnerAuthProof?, CancellationToken, Task<ConfigJsonRepairWriteResult>>? repairUserConfig = null,
        Action<bool>? openSetupWizard = null,
        WindowsCommandLinkAdapter? commandLinkAdapter = null,
        SetupRecordFileAdapter? setupRecordAdapter = null)
    {
        _getStrings = getStrings;
        _getLanguageCode = getLanguageCode;
        _setLanguageCode = setLanguageCode;
        _stateDirectory = stateDirectory;
        SelfIdentity = selfIdentity;
        _appVersion = appVersion;
        _startupMode = startupMode;
        _isConfigReadOnly = isConfigReadOnly;
        _desktopListsOutOfSync = desktopListsOutOfSync;
        _lastPersistWarningCode = lastPersistWarningCode;
        _lastRollbackErrorCode = lastRollbackErrorCode;
        _enforcedPermaban = enforcedPermaban;
        _getDaemonState = getDaemonState;
        _getHelperState = getHelperState;
        _isServiceRegistered = isServiceRegistered;
        _getOperatorChannelState = getOperatorChannelState;
        _queryStartupState = queryStartupState;
        _applyStartupToggle = applyStartupToggle;
        _openWindowsStartupSettings = openWindowsStartupSettings;
        _startDaemon = startDaemon;
        _readSettings = readSettings;
        _probeSealStatus = probeSealStatus;
        _writeSettings = writeSettings;
        _resetKeyFamily = resetKeyFamily;
        _authenticateOwner = authenticateOwner;
        _readUsage = readUsage;
        _repairUserConfig = repairUserConfig;
        _openSetupWizard = openSetupWizard;

        var defaultConfigPath = ConfigJsonRepairAdapter.ResolveDefaultUserConfigPath();
        _configRepairAdapter = !string.IsNullOrWhiteSpace(defaultConfigPath)
            ? new ConfigJsonRepairAdapter(defaultConfigPath, isConfigReadOnlyProvider: _isConfigReadOnly)
            : null;
        _mcpClientAdapter = new McpClientConfigAdapter(isConfigReadOnlyProvider: _isConfigReadOnly);
        _logRevealAdapter = new SafeLogRevealAdapter(allowedRootDir: _stateDirectory);
        _commandLinkAdapter = commandLinkAdapter ?? new WindowsCommandLinkAdapter(ownPackageFamilyName: selfIdentity?.PackageFamilyName);
        _setupRecordAdapter = setupRecordAdapter ?? new SetupRecordFileAdapter();
        _bridgeExecutablePath = ResolveBridgeExecutablePath();
    }

    internal void NotifyDesktopListsOutOfSyncChanged(bool outOfSync) =>
        DesktopListsOutOfSyncChanged?.Invoke(outOfSync);

    public void SetLanguage(string languageCode)
    {
        var normalized = string.Equals(languageCode, "es", StringComparison.OrdinalIgnoreCase) ? "es" : "en";
        if (string.Equals(_getLanguageCode(), normalized, StringComparison.OrdinalIgnoreCase))
        {
            return;
        }
        _setLanguageCode(normalized);
        LanguageChanged?.Invoke();
    }

    public async Task<SettingsHostSnapshot> LoadSnapshotAsync(CancellationToken ct = default)
    {
        var (readOutcome, isFallbackRead) = await _readSettings(ct).ConfigureAwait(false);
        var sealStatus = await _probeSealStatus(ct).ConfigureAwait(false);
        var startupState = await _queryStartupState(ct).ConfigureAwait(false);
        var effective = ReadEffectiveRecord();
        var usage = _readUsage();

        var envPermaban = SplitProcessEnvList(DaemonEnvHandoffModel.DesktopPermabanEnvKey);
        var envAllows = SplitProcessEnvList(DaemonEnvHandoffModel.DesktopAppsEnvKey);
        var envPlugins = SplitProcessEnvList("BROWX_PLUGINS");

        var fileSettings = readOutcome?.ParsedSettings?.Clone()
            ?? new DaemonSettings { Version = DaemonSettings.VersionV2 };
        var sealVerification = readOutcome?.SealVerification ?? DesktopSealVerification.NoAllowsToSeal;
        var health = readOutcome?.SealStoreHealth ?? SealStoreHealthState.MissingOrUnreadableFailClosed;
        // Reconcile clean first-run missing-store TPM 2.0 installs where ReadSettingsWithSealAsync
        // classified the missing store without the status probe (mirrors DaemonSettingsWriter.ClassifySealStoreHealth).
        if (health == SealStoreHealthState.MissingOrUnreadableFailClosed
            && readOutcome is { Ok: true, StoreGeneration: null, SealKeyStrength: null, ErrorCode: null }
            && readOutcome.SealVerification.Kind == DesktopSealVerificationKind.NoAllowsToSeal
            && readOutcome.UnverifiedPermaban.Count == 0
            && sealStatus is { Ok: true, StorePresent: false, MirrorPresent: false })
        {
            if (sealStatus.TpmAuthKeysPresent)
            {
                health = SealStoreHealthState.DeleteBothFailClosed;
            }
            else if (sealStatus.TpmAvailable && sealStatus.Strength == SealKeyStrength.CngKsp)
            {
                health = SealStoreHealthState.HealthyCngKsp;
            }
            else if (sealStatus.Strength == SealKeyStrength.DpapiFallback)
            {
                health = SealStoreHealthState.DpapiFallbackDegraded;
            }
        }
        var strength = sealStatus?.Strength ?? readOutcome?.SealKeyStrength ?? effective?.SettingsFile.SealKeyStrength;
        var aclPosture = sealStatus?.KeyAclPosture ?? effective?.SettingsFile.SealKeyAclPosture;

        var verifiedBans = sealStatus?.VerifiedPermaban
            ?? readOutcome?.VerifiedPermaban
            ?? VerifiedPermabanSet.Empty;
        var unverifiedBans = sealStatus?.UnverifiedPermaban
            ?? readOutcome?.UnverifiedPermaban
            ?? [];

        var onDiskBans = fileSettings.PermabannedDesktopIds;
        var observed = sealStatus?.ToTpmResetObservedStatus(onDiskBans, envPermaban);
        var effectiveFallback = isFallbackRead || readOutcome is null || !readOutcome.Ok;

        var userConfig = _configRepairAdapter?.ReadCurrent();
        var storeOnly = userConfig is { Ok: true, RawBytes: not null }
            ? ConfigJsonRepairModel.ReadStoreOnlyOperationalValues(userConfig.RawBytes)
            : new StoreOnlyOperationalValues();

        var mcpClients = await Task.Run(
            () => _mcpClientAdapter.InspectAllClients(_bridgeExecutablePath, includeHidden: false),
            ct).ConfigureAwait(false);
        var commandInspection = await Task.Run(
            () => _commandLinkAdapter.Inspect(_bridgeExecutablePath),
            ct).ConfigureAwait(false);
        var setupRecordRead = await Task.Run(
            () => _setupRecordAdapter.ReadCurrent(),
            ct).ConfigureAwait(false);

        var daemonState = _getDaemonState();
        var helperState = _getHelperState();
        var (opConnected, opEnabled) = _getOperatorChannelState();
        var logPath = Path.Combine(_stateDirectory, "Logs", "browxai.log");
        var workspacePlugins = InspectWorkspacePluginsJson(fileSettings, effective);
        var findings = EvaluateDoctorFindings(
            fileSettings,
            effective,
            userConfig,
            mcpClients,
            daemonState,
            helperState,
            startupState,
            opConnected,
            opEnabled,
            effectiveFallback);

        return new SettingsHostSnapshot(
            FileSettings: fileSettings,
            ExpectedBeforeBytes: readOutcome?.RawBytes,
            SealVerification: sealVerification,
            SealStoreHealth: health,
            SealKeyStrength: strength,
            SealKeyAclPosture: aclPosture,
            VerifiedPermaban: verifiedBans,
            UnverifiedPermaban: unverifiedBans,
            InheritedEnvPermaban: envPermaban,
            InheritedEnvAllows: envAllows,
            TpmResetObserved: observed,
            EffectiveRecord: effective,
            Usage: usage,
            IsConfigReadOnly: _isConfigReadOnly(),
            IsFallbackRead: effectiveFallback,
            DesktopListsOutOfSync: _desktopListsOutOfSync(),
            LastPersistWarningCode: _lastPersistWarningCode(),
            LastRollbackErrorCode: _lastRollbackErrorCode(),
            ReadErrorCode: readOutcome is { Ok: false } ? readOutcome.ErrorCode : null,
            DaemonState: daemonState,
            HelperState: helperState,
            OperatorChannelConnected: opConnected,
            OperatorChannelEnabled: opEnabled,
            AppVersion: _appVersion,
            StartupMode: _startupMode,
            StartupState: startupState,
            UserConfig: userConfig,
            StoreOnlyValues: storeOnly,
            McpClients: mcpClients,
            HealthFindings: findings,
            DaemonLogPath: logPath,
            WorkspacePlugins: workspacePlugins,
            InheritedEnvPlugins: envPlugins,
            CommandInspection: commandInspection,
            SetupRecordIgnoredReason: setupRecordRead.State == SetupRecordReadState.Ignored ? setupRecordRead.IgnoredReason : null);
    }

    public OwnerAuthProofResult AuthenticateOwner(nint parentHwnd, string reason, string changeDigest) =>
        _authenticateOwner(parentHwnd, reason, changeDigest);

    public Task<SettingsSaveOutcome> WriteSettingsAsync(
        byte[]? expectedBeforeBytes,
        DaemonSettings proposed,
        OwnerAuthProof? ownerProof,
        bool restartDaemon,
        CancellationToken ct = default)
    {
        var baseline = SafeLogRevealAdapter.TryParseBaselineSettings(expectedBeforeBytes);
        var storageCheck = SafeLogRevealAdapter.ValidateProposedStorageSettingsForApply(
            proposed,
            fallbackLocalAppDataBrowxaiDir: _stateDirectory,
            baselineSettings: baseline);
        if (!storageCheck.Allowed)
        {
            return Task.FromResult(new SettingsSaveOutcome(
                DaemonSettingsWriteResult.Fail(storageCheck.ToUserFacingErrorCode()),
                DaemonRestarted: false,
                LivePushed: false));
        }
        return _writeSettings(expectedBeforeBytes, proposed, ownerProof, restartDaemon, ct);
    }

    public Task<HelperSealStatusOutcome?> ProbeSealStatusAsync(CancellationToken ct = default) =>
        _probeSealStatus(ct);

    public Task<SealResetResult> ResetTpmKeyFamilyAsync(
        OwnerAuthProof ownerProof,
        TpmResetAuthorizationPlan plan,
        CancellationToken ct = default)
    {
        if (_isConfigReadOnly())
        {
            return Task.FromResult(new SealResetResult(Ok: false, ErrorCode: "config-readonly"));
        }
        return _resetKeyFamily(ownerProof, plan, ct);
    }

    public Task<InstalledAppsEnumerationResult> EnumerateInstalledAppsAsync(
        IReadOnlyList<string> existingAlwaysAllowIds,
        IReadOnlyList<string> existingPermabanIds,
        CancellationToken ct = default)
    {
        var mergedBans = DaemonEnvHandoffModel.UnionDesktopLists(existingPermabanIds, _enforcedPermaban());
        return Task.Run(
            () => new WindowsInstalledAppsEnumerator().Enumerate(
                windowsSelf: SelfIdentity,
                existingAlwaysAllowIds: existingAlwaysAllowIds,
                existingPermabanIds: mergedBans,
                ct: ct),
            ct);
    }

    public Task<DaemonStartResult> StartDaemonAsync(CancellationToken ct = default) => _startDaemon(ct);

    public Task<ConfigJsonRepairWriteResult> RepairUserConfigCapabilitiesAsync(
        byte[]? expectedBeforeBytes,
        IReadOnlyList<string> ceiling,
        CapabilityRepairMode mode,
        OwnerAuthProof? ownerAuthProof = null,
        CancellationToken ct = default)
    {
        if (_isConfigReadOnly())
        {
            return Task.FromResult(ConfigJsonRepairWriteResult.Fail("config-readonly"));
        }
        if (_repairUserConfig is not null)
        {
            return _repairUserConfig(expectedBeforeBytes, ceiling, mode, ownerAuthProof, ct);
        }
        if (_configRepairAdapter is null)
        {
            return Task.FromResult(ConfigJsonRepairWriteResult.Fail("missing-config-root"));
        }
        return _configRepairAdapter.RepairCapabilitiesAsync(expectedBeforeBytes, ceiling, mode, ct, ownerAuthProof);
    }

    public Task<ConfigJsonStoreOnlyWriteResult> WriteStoreOnlyOperationalKeyAsync(
        byte[]? expectedBeforeBytes,
        StoreOnlyOperationalKey key,
        SettingValue? newValue,
        CancellationToken ct = default)
    {
        if (_isConfigReadOnly())
        {
            return Task.FromResult(ConfigJsonStoreOnlyWriteResult.Fail("config-readonly"));
        }
        if (_configRepairAdapter is null)
        {
            return Task.FromResult(ConfigJsonStoreOnlyWriteResult.Fail("missing-config-root"));
        }
        return _configRepairAdapter.WriteStoreOnlyOperationalKeyAsync(expectedBeforeBytes, key, newValue, ct);
    }

    public PathGuardResult ValidateStorageWorkspacePath(string? candidatePath) =>
        SafeLogRevealAdapter.ResolveAndValidateWindowsStorageWorkspacePath(
            candidatePath: candidatePath,
            fallbackLocalAppDataBrowxaiDir: _stateDirectory);

    public SafeLogRevealOutcome RevealDiagnosticsLog()
    {
        var logFile = Path.Combine(_stateDirectory, "Logs", "browxai.log");
        var fileOutcome = _logRevealAdapter.RevealLogTarget(logFile);
        if (fileOutcome.Ok || !string.Equals(fileOutcome.ErrorCode, "target-not-found", StringComparison.Ordinal))
        {
            return fileOutcome;
        }
        var logsDir = Path.Combine(_stateDirectory, "Logs");
        return _logRevealAdapter.RevealLogTarget(logsDir);
    }

    public Task<IReadOnlyList<McpClientInspectionOutcome>> InspectMcpClientsAsync(CancellationToken ct = default) =>
        Task.Run(() => _mcpClientAdapter.InspectAllClients(_bridgeExecutablePath, includeHidden: false), ct);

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

    public Task<StartupApplyResult> ApplyStartupToggleAsync(
        bool desiredEnabled,
        nint parentHwnd,
        CancellationToken ct = default) =>
        _applyStartupToggle(desiredEnabled, parentHwnd, ct);

    public Task OpenWindowsStartupSettingsAsync(CancellationToken ct = default) =>
        _openWindowsStartupSettings(ct);

    public void OpenSetupWizard(bool reviewMode = true) =>
        _openSetupWizard?.Invoke(reviewMode);

    public Task<WindowsCommandLinkInstallResult> InstallOrRepairCommandLinkAsync(CancellationToken ct = default) =>
        Task.Run(() => _commandLinkAdapter.RepairUserCommandLink(_bridgeExecutablePath), ct);

    public Task<WindowsCommandLinkUninstallResult> UninstallCommandLinkAsync(CancellationToken ct = default) =>
        Task.Run(() => _commandLinkAdapter.UninstallUserCommandLink(), ct);

    private IReadOnlyList<DoctorFindingSpec> EvaluateDoctorFindings(
        DaemonSettings fileSettings,
        DaemonEffectiveRecord? effective,
        ConfigJsonReadOutcome? userConfig,
        IReadOnlyList<McpClientInspectionOutcome> mcpClients,
        DaemonRuntimeState daemonState,
        DesktopHelperRuntimeState helperState,
        WindowsStartupState startupState,
        bool opConnected,
        bool opEnabled,
        bool isFallbackRead)
    {
        var effectiveCaps = fileSettings.Capabilities ?? Capabilities.Defaults;
        var savedNarrows = userConfig is { Ok: true, Lists.User: not null }
            && effectiveCaps.Any(c => !userConfig.Lists.User.Contains(c, StringComparer.Ordinal));
        var connectedClients = mcpClients
            .Where(c => c.Status.Kind == McpClientConfigStatusKind.Connected)
            .Select(c => c.Descriptor.DisplayName)
            .ToList();
        var staleClients = mcpClients
            .Where(c => c.Status.Kind is McpClientConfigStatusKind.DifferentPath or McpClientConfigStatusKind.Unreadable)
            .Select(c => c.Descriptor.DisplayName)
            .ToList();
        var ownServerClients = mcpClients
            .Where(c => c.Status.Kind == McpClientConfigStatusKind.OwnServer)
            .Select(c => c.Descriptor.DisplayName)
            .ToList();

        var channelFact = !opEnabled
            ? DoctorApprovalsChannelFact.OffFailed
            : opConnected
                ? DoctorApprovalsChannelFact.Ready
                : DoctorApprovalsChannelFact.Waiting;

        var facts = new DoctorFacts
        {
            Platform = DoctorFindingPlatform.Windows,
            InstallKind = DoctorInstallKind.App,
            AppInstalled = true,
            ServiceRegistered = startupState == WindowsStartupState.Unknown
                ? _isServiceRegistered()
                : startupState is WindowsStartupState.Enabled or WindowsStartupState.EnabledByPolicy,
            ServiceRunning = daemonState.Status == DaemonRuntimeStatus.Running,
            ServiceAnswering = daemonState.Status == DaemonRuntimeStatus.Running,
            CapabilitiesEffective = effectiveCaps,
            HelperRunning = helperState.Status == DesktopHelperStatus.Running,
            ApprovalsChannel = channelFact,
            ClientsConnected = connectedClients,
            ClientsStale = staleClients,
            ClientsOwnServer = ownServerClients,
            SettingsFailedClosed = isFallbackRead || effective?.SettingsFile.HandoffStatus == EffectiveHandoffStatus.FailClosed,
            SettingsSavedListNarrows = savedNarrows,
            DesktopAppsListed = fileSettings.AllowedDesktopIds.Count,
        };

        return DoctorFindingsModel.FindingsFrom(facts, DoctorFindingSurface.App);
    }

    private WorkspacePluginsJsonSummary InspectWorkspacePluginsJson(
        DaemonSettings fileSettings,
        DaemonEffectiveRecord? effective)
    {
        string? workspaceDir = null;
        if (fileSettings.Settings.TryGetValue("storage.workspace", out var wsVal) && !string.IsNullOrWhiteSpace(wsVal.StringValue))
        {
            workspaceDir = wsVal.StringValue;
        }
        else if (effective is not null
            && effective.Entries.TryGetValue("storage.workspace", out var effWs)
            && !effWs.Redacted
            && !string.IsNullOrWhiteSpace(effWs.Value))
        {
            workspaceDir = effWs.Value;
        }

        if (string.IsNullOrWhiteSpace(workspaceDir))
        {
            return new WorkspacePluginsJsonSummary(Exists: false, Readable: false, PluginCount: 0);
        }

        var pathCheck = ValidateStorageWorkspacePath(workspaceDir);
        if (!pathCheck.Allowed || string.IsNullOrEmpty(pathCheck.CanonicalPath))
        {
            return new WorkspacePluginsJsonSummary(Exists: false, Readable: false, PluginCount: 0);
        }

        var pluginsPath = Path.Combine(pathCheck.CanonicalPath, "plugins.json");
        var read = WindowsPrivateSettingsFileStore.Default.ReadBounded(pluginsPath, SettingsWindowModel.MaxWorkspacePluginsJsonBytes);
        if (!read.Exists)
        {
            return new WorkspacePluginsJsonSummary(Exists: false, Readable: false, PluginCount: 0);
        }
        if (!read.Ok || read.Bytes is null)
        {
            return new WorkspacePluginsJsonSummary(Exists: true, Readable: false, PluginCount: 0, DisplayPath: pluginsPath);
        }
        return SettingsWindowModel.ParseWorkspacePluginsJsonSummary(read.Bytes, pluginsPath);
    }

    private static string? ResolveBridgeExecutablePath()
    {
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

    private DaemonEffectiveRecord? ReadEffectiveRecord()
    {
        var path = Path.Combine(_stateDirectory, "daemon-effective.json");
        var read = WindowsPrivateSettingsFileStore.Default.ReadBounded(
            path,
            DaemonEffectiveRecordModel.MaxDaemonEffectiveBytes);
        if (!read.Ok || !read.Exists || read.Bytes is null || read.Bytes.Length == 0)
        {
            return null;
        }
        return DaemonEffectiveRecordModel.Parse(read.Bytes);
    }

    private static IReadOnlyList<string> SplitProcessEnvList(string envKey)
    {
        var raw = Environment.GetEnvironmentVariable(envKey);
        return string.IsNullOrWhiteSpace(raw)
            ? []
            : DaemonEnvHandoffModel.SplitEnvDesktopList(raw);
    }
}

internal static class SettingsUiHelpers
{
    public static Microsoft.UI.Xaml.Media.Brush? ResolveBrush(string key) =>
        Microsoft.UI.Xaml.Application.Current?.Resources.TryGetValue(key, out var val) == true
            ? val as Microsoft.UI.Xaml.Media.Brush
            : null;

    public static Microsoft.UI.Xaml.Style? ResolveStyle(string key) =>
        Microsoft.UI.Xaml.Application.Current?.Resources.TryGetValue(key, out var val) == true
            ? val as Microsoft.UI.Xaml.Style
            : null;

    public static Microsoft.UI.Xaml.Controls.Border MakeFlatCard(
        Microsoft.UI.Xaml.UIElement child,
        string backgroundBrushKey) =>
        new()
        {
            Padding = new Microsoft.UI.Xaml.Thickness(14),
            CornerRadius = new Microsoft.UI.Xaml.CornerRadius(8),
            BorderThickness = new Microsoft.UI.Xaml.Thickness(1),
            BorderBrush = ResolveBrush("CardStrokeColorDefaultBrush"),
            Background = ResolveBrush(backgroundBrushKey),
            Child = child,
        };

    /// <summary>
    /// One row of a list that already sits inside a bordered card. It has a fill and no border,
    /// so bordered containers never nest.
    /// </summary>
    public static Microsoft.UI.Xaml.Controls.Border MakeFlatRow(
        Microsoft.UI.Xaml.UIElement child,
        string backgroundBrushKey = "SolidBackgroundFillColorSecondaryBrush") =>
        new()
        {
            Padding = new Microsoft.UI.Xaml.Thickness(12, 8, 12, 8),
            CornerRadius = new Microsoft.UI.Xaml.CornerRadius(6),
            Background = ResolveBrush(backgroundBrushKey),
            Child = child,
        };
}
