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
/// Immutable snapshot loaded by <see cref="SettingsWindow"/> and its panes from the
/// digest-pinned helper seal store, <c>daemon-settings.json</c>, <c>daemon-effective.json</c>,
/// and <c>desktop-app-usage.json</c>.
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
    string? ReadErrorCode);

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
/// its panes to <see cref="Host.HostCoordinator"/> without duplicating supervisor/writer state.
/// </summary>
public interface ISettingsHostBridge
{
    AppStrings Strings { get; }
    WindowsRuntimeSelfIdentity? SelfIdentity { get; }
    bool IsConfigReadOnly { get; }
    event Action<bool>? DesktopListsOutOfSyncChanged;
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
}

/// <summary>
/// Production <see cref="ISettingsHostBridge"/> backed by <see cref="Host.HostCoordinator"/>
/// callbacks so settings reads, sealed writes, TPM resets, and installed-app scans share the
/// single managed writer slot, authenticator, and daemon lifecycle.
/// </summary>
public sealed class SettingsHostBridge : ISettingsHostBridge
{
    private readonly string _stateDirectory;
    private readonly Func<bool> _isConfigReadOnly;
    private readonly Func<bool> _desktopListsOutOfSync;
    private readonly Func<string?> _lastPersistWarningCode;
    private readonly Func<string?> _lastRollbackErrorCode;
    private readonly Func<IReadOnlyList<string>> _enforcedPermaban;
    private readonly Func<CancellationToken, Task<(DaemonSettingsReadOutcome? Outcome, bool IsFallbackRead)>> _readSettings;
    private readonly Func<CancellationToken, Task<HelperSealStatusOutcome?>> _probeSealStatus;
    private readonly Func<byte[]?, DaemonSettings, OwnerAuthProof?, bool, CancellationToken, Task<SettingsSaveOutcome>> _writeSettings;
    private readonly Func<OwnerAuthProof, TpmResetAuthorizationPlan, CancellationToken, Task<SealResetResult>> _resetKeyFamily;
    private readonly Func<nint, string, string, OwnerAuthProofResult> _authenticateOwner;
    private readonly Func<DesktopAppUsage> _readUsage;

    public AppStrings Strings { get; }
    public WindowsRuntimeSelfIdentity? SelfIdentity { get; }
    public bool IsConfigReadOnly => _isConfigReadOnly();
    public event Action<bool>? DesktopListsOutOfSyncChanged;

    public SettingsHostBridge(
        AppStrings strings,
        string stateDirectory,
        WindowsRuntimeSelfIdentity? selfIdentity,
        Func<bool> isConfigReadOnly,
        Func<bool> desktopListsOutOfSync,
        Func<string?> lastPersistWarningCode,
        Func<string?> lastRollbackErrorCode,
        Func<IReadOnlyList<string>> enforcedPermaban,
        Func<CancellationToken, Task<(DaemonSettingsReadOutcome? Outcome, bool IsFallbackRead)>> readSettings,
        Func<CancellationToken, Task<HelperSealStatusOutcome?>> probeSealStatus,
        Func<byte[]?, DaemonSettings, OwnerAuthProof?, bool, CancellationToken, Task<SettingsSaveOutcome>> writeSettings,
        Func<OwnerAuthProof, TpmResetAuthorizationPlan, CancellationToken, Task<SealResetResult>> resetKeyFamily,
        Func<nint, string, string, OwnerAuthProofResult> authenticateOwner,
        Func<DesktopAppUsage> readUsage)
    {
        Strings = strings;
        _stateDirectory = stateDirectory;
        SelfIdentity = selfIdentity;
        _isConfigReadOnly = isConfigReadOnly;
        _desktopListsOutOfSync = desktopListsOutOfSync;
        _lastPersistWarningCode = lastPersistWarningCode;
        _lastRollbackErrorCode = lastRollbackErrorCode;
        _enforcedPermaban = enforcedPermaban;
        _readSettings = readSettings;
        _probeSealStatus = probeSealStatus;
        _writeSettings = writeSettings;
        _resetKeyFamily = resetKeyFamily;
        _authenticateOwner = authenticateOwner;
        _readUsage = readUsage;
    }

    internal void NotifyDesktopListsOutOfSyncChanged(bool outOfSync) =>
        DesktopListsOutOfSyncChanged?.Invoke(outOfSync);

    public async Task<SettingsHostSnapshot> LoadSnapshotAsync(CancellationToken ct = default)
    {
        var (readOutcome, isFallbackRead) = await _readSettings(ct).ConfigureAwait(false);
        var sealStatus = await _probeSealStatus(ct).ConfigureAwait(false);
        var effective = ReadEffectiveRecord();
        var usage = _readUsage();

        var envPermaban = SplitProcessEnvList(DaemonEnvHandoffModel.DesktopPermabanEnvKey);
        var envAllows = SplitProcessEnvList(DaemonEnvHandoffModel.DesktopAppsEnvKey);

        var fileSettings = readOutcome?.ParsedSettings?.Clone()
            ?? new DaemonSettings { Version = DaemonSettings.VersionV2 };
        var sealVerification = readOutcome?.SealVerification ?? DesktopSealVerification.NoAllowsToSeal;
        var health = readOutcome?.SealStoreHealth ?? SealStoreHealthState.MissingOrUnreadableFailClosed;
        var strength = sealStatus?.Strength ?? readOutcome?.SealKeyStrength ?? effective?.SettingsFile.SealKeyStrength;
        var aclPosture = sealStatus?.KeyAclPosture
            ?? effective?.SettingsFile.SealKeyAclPosture;

        var verifiedBans = sealStatus?.VerifiedPermaban
            ?? readOutcome?.VerifiedPermaban
            ?? VerifiedPermabanSet.Empty;
        var unverifiedBans = sealStatus?.UnverifiedPermaban
            ?? readOutcome?.UnverifiedPermaban
            ?? [];

        var onDiskBans = fileSettings.PermabannedDesktopIds;
        var observed = sealStatus?.ToTpmResetObservedStatus(onDiskBans, envPermaban);
        var effectiveFallback = isFallbackRead || readOutcome is null || !readOutcome.Ok;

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
            ReadErrorCode: readOutcome is { Ok: false } ? readOutcome.ErrorCode : null);
    }

    public OwnerAuthProofResult AuthenticateOwner(nint parentHwnd, string reason, string changeDigest) =>
        _authenticateOwner(parentHwnd, reason, changeDigest);

    public Task<SettingsSaveOutcome> WriteSettingsAsync(
        byte[]? expectedBeforeBytes,
        DaemonSettings proposed,
        OwnerAuthProof? ownerProof,
        bool restartDaemon,
        CancellationToken ct = default) =>
        _writeSettings(expectedBeforeBytes, proposed, ownerProof, restartDaemon, ct);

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
        string backgroundBrushKey = "SolidBackgroundFillColorSecondaryBrush") =>
        new()
        {
            Padding = new Microsoft.UI.Xaml.Thickness(12, 8, 12, 8),
            CornerRadius = new Microsoft.UI.Xaml.CornerRadius(6),
            BorderThickness = new Microsoft.UI.Xaml.Thickness(1),
            BorderBrush = ResolveBrush("CardStrokeColorDefaultBrush"),
            Background = ResolveBrush(backgroundBrushKey),
            Child = child,
        };
}
