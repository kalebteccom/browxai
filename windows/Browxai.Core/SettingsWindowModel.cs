#nullable enable

using System;
using System.Collections.Generic;
using System.Linq;
using System.Text;

namespace Browxai.Core;

public enum SettingsWindowPane
{
    Overview,
    Health,
    Capabilities,
    DesktopApps,
    Approvals,
    Sites,
    Browser,
    Attach,
    Phones,
    Credentials,
    Storage,
    Diagnostics,
    Tools,
    McpClients,
    GeneralSettings,
    Advanced,
}

public sealed record SettingsPaneDescriptor(
    SettingsWindowPane Pane,
    SettingPane? RegistryPane,
    string Title,
    bool IsEditable,
    bool AvailableWhenReadOnly);

public sealed record SettingsSearchHit(
    string SettingId,
    string Title,
    SettingsWindowPane Pane,
    SettingGate Gate,
    SettingStatus Status);

public sealed record SettingsListDiffLine(
    string DisplayName,
    string CanonicalId,
    bool IsHighReach = false,
    string? HighReachCategory = null,
    bool IsDesktopIdentity = false);

public sealed record SettingsDiffItem(
    string SettingId,
    string Title,
    SettingsWindowPane Pane,
    string? BeforeDisplay,
    string? AfterDisplay,
    bool Redacted,
    SettingRestart Restart,
    bool IsWidening = false,
    SettingGate ItemGate = SettingGate.None,
    IReadOnlyList<SettingsListDiffLine>? AddedItems = null,
    IReadOnlyList<SettingsListDiffLine>? RemovedItems = null)
{
    public IReadOnlyList<SettingsListDiffLine> AddedList => AddedItems ?? [];
    public IReadOnlyList<SettingsListDiffLine> RemovedList => RemovedItems ?? [];
}

public sealed record SettingsStageResult(bool Accepted, string? ErrorCode = null)
{
    public static readonly SettingsStageResult Ok = new(true, null);
    public static SettingsStageResult Fail(string code) => new(false, code);
}

public enum DesktopAppsActionKind
{
    AddAlwaysAllow,
    RemoveAlwaysAllow,
    RevokeAllAlwaysAllow,
    AddPermaban,
    RemovePermaban,
}

public sealed record DesktopAppsPaneSnapshot(
    IReadOnlyList<DesktopAlwaysAllowEntry> AlwaysAllowEntries,
    IReadOnlyList<string> VerifiedPermabanIds,
    IReadOnlyList<string> UnverifiedOnDiskPermabanIds,
    IReadOnlyList<string> InheritedEnvPermabanIds,
    IReadOnlyList<string> BuiltInPermabanKeys,
    IReadOnlyList<string> ConflictingAllowIds,
    bool ShowDeleteBothTpmReset);

public sealed record AdvancedEffectiveRow(
    string Id,
    string Title,
    string? EnvVar,
    EffectiveSettingSource Source,
    string DisplayValue,
    bool Redacted,
    bool IsLaunchEnvOverride,
    string? PowerShellUnsetHint,
    bool CanAdopt,
    bool IsMachineScopeEnvOverride = false);

public sealed record AdvancedPaneSnapshot(
    IReadOnlyList<AdvancedEffectiveRow> Rows,
    EffectiveSettingsFileMetadata? SettingsFile,
    SealKeyStrength? SealKeyStrength,
    bool IsConfigReadOnly,
    bool CanMutateSettings,
    bool ShowDeleteBothTpmReset);

public sealed record SettingsExportResult(
    DaemonSettings? Exported,
    IReadOnlyList<string> OmittedSettingIds,
    string? ErrorCode = null)
{
    public bool IsSuccess => ErrorCode is null && Exported is not null;

    public static SettingsExportResult Ok(DaemonSettings exported, IReadOnlyList<string> omitted) =>
        new(exported, omitted, null);
    public static SettingsExportResult Fail(string code) => new(null, [], code);
}

public sealed record SettingsImportValidationResult(
    bool Accepted,
    string? ErrorCode = null,
    string? Detail = null)
{
    public static readonly SettingsImportValidationResult Ok = new(true, null, null);
    public static SettingsImportValidationResult Fail(string code, string? detail = null) =>
        new(false, code, detail);
}

public sealed record PathGuardResult(bool Allowed, string? CanonicalPath, string? ErrorCode = null)
{
    public static PathGuardResult Ok(string canonicalPath) => new(true, canonicalPath, null);
    public static PathGuardResult Refuse(string errorCode) => new(false, null, errorCode);
}

public sealed record PhonesPlatformSupport(
    bool IosSupported,
    bool IosMacosOnly,
    bool AndroidSupported);

public sealed record WorkspacePluginsJsonSummary(
    bool Exists,
    bool Readable,
    int PluginCount,
    string? DisplayPath = null);

/// <summary>
/// Pure state, search, diff, H5 read-only lock, Desktop Apps, Advanced, Storage,
/// Diagnostics, Credentials, Phones, and Health models for the W3 Windows Companion
/// Settings window (RFC 0023 / RFC 0025 / RFC 0028 W3a).
/// </summary>
public static class SettingsWindowModel
{
    public const string ConfigReadOnlyEnvKey = "BROWX_CONFIG_READONLY";
    public const int MaxCanonicalIdentityDisplayChars = 1024;
    public const int MaxDiagnosticsRetentionDays = 3650;

    /// <summary>
    /// Returns true when a pane-triggered refresh (health probe, config.json repair, store-only save)
    /// must preserve the active <see cref="SettingsEditSession"/> instead of discarding staged edits.
    /// </summary>
    public static bool ShouldPreservePendingSessionOnPaneRefresh(SettingsEditSession? session) =>
        session is { HasPendingChanges: true };

    public static readonly PhonesPlatformSupport WindowsPhonesSupport =
        new(IosSupported: false, IosMacosOnly: true, AndroidSupported: true);

    public static readonly IReadOnlyList<SettingsPaneDescriptor> Panes =
    [
        new(SettingsWindowPane.Overview, SettingPane.Overview, "Overview", IsEditable: false, AvailableWhenReadOnly: true),
        new(SettingsWindowPane.Health, SettingPane.Permissions, "Health", IsEditable: false, AvailableWhenReadOnly: true),
        new(SettingsWindowPane.Capabilities, SettingPane.Capabilities, "Capabilities", IsEditable: true, AvailableWhenReadOnly: false),
        new(SettingsWindowPane.DesktopApps, SettingPane.DesktopApps, "Desktop Apps", IsEditable: true, AvailableWhenReadOnly: false),
        new(SettingsWindowPane.Approvals, SettingPane.Approvals, "Approvals", IsEditable: true, AvailableWhenReadOnly: false),
        new(SettingsWindowPane.Sites, SettingPane.Sites, "Sites", IsEditable: true, AvailableWhenReadOnly: false),
        new(SettingsWindowPane.Browser, SettingPane.Browser, "Browser", IsEditable: true, AvailableWhenReadOnly: false),
        new(SettingsWindowPane.Attach, SettingPane.Attach, "Attach", IsEditable: true, AvailableWhenReadOnly: false),
        new(SettingsWindowPane.Phones, SettingPane.Phones, "Phones", IsEditable: true, AvailableWhenReadOnly: false),
        new(SettingsWindowPane.Credentials, SettingPane.Credentials, "Credentials", IsEditable: true, AvailableWhenReadOnly: false),
        new(SettingsWindowPane.Storage, SettingPane.Storage, "Storage", IsEditable: true, AvailableWhenReadOnly: false),
        new(SettingsWindowPane.Diagnostics, SettingPane.Diagnostics, "Diagnostics", IsEditable: true, AvailableWhenReadOnly: false),
        new(SettingsWindowPane.Tools, SettingPane.Tools, "Tools", IsEditable: true, AvailableWhenReadOnly: false),
        new(SettingsWindowPane.McpClients, SettingPane.McpClients, "MCP Clients", IsEditable: true, AvailableWhenReadOnly: false),
        new(SettingsWindowPane.GeneralSettings, SettingPane.Settings, "General", IsEditable: true, AvailableWhenReadOnly: true),
        new(SettingsWindowPane.Advanced, SettingPane.Advanced, "Advanced", IsEditable: true, AvailableWhenReadOnly: true),
    ];

    public static SettingsWindowPane MapRegistryPane(SettingPane? pane) => pane switch
    {
        SettingPane.Overview => SettingsWindowPane.Overview,
        SettingPane.Permissions => SettingsWindowPane.Health,
        SettingPane.Capabilities => SettingsWindowPane.Capabilities,
        SettingPane.DesktopApps => SettingsWindowPane.DesktopApps,
        SettingPane.Approvals => SettingsWindowPane.Approvals,
        SettingPane.Sites => SettingsWindowPane.Sites,
        SettingPane.Browser => SettingsWindowPane.Browser,
        SettingPane.Attach => SettingsWindowPane.Attach,
        SettingPane.Phones => SettingsWindowPane.Phones,
        SettingPane.Credentials => SettingsWindowPane.Credentials,
        SettingPane.Storage => SettingsWindowPane.Storage,
        SettingPane.Diagnostics => SettingsWindowPane.Diagnostics,
        SettingPane.Tools => SettingsWindowPane.Tools,
        SettingPane.McpClients => SettingsWindowPane.McpClients,
        SettingPane.Settings => SettingsWindowPane.GeneralSettings,
        SettingPane.Advanced => SettingsWindowPane.Advanced,
        _ => SettingsWindowPane.Advanced,
    };

    /// <summary>
    /// Search settings across <see cref="SettingsRegistry.Specs"/> by localized title, English title,
    /// id, keywords, English pane name, or optional localized pane title (case-insensitive substring match).
    /// </summary>
    public static IReadOnlyList<SettingsSearchHit> SearchSettings(
        string? query,
        AppStrings? strings = null,
        Func<SettingsWindowPane, string>? localizedPaneTitle = null)
    {
        var q = query?.Trim();
        if (string.IsNullOrEmpty(q))
        {
            return [];
        }
        var hits = new List<SettingsSearchHit>();
        foreach (var spec in SettingsRegistry.Specs)
        {
            if (spec.Status is SettingStatus.NotApp or SettingStatus.NotASetting)
            {
                continue;
            }
            var windowPane = MapRegistryPane(spec.Pane);
            var paneTitle = Panes.First(p => p.Pane == windowPane).Title;
            var localizedPane = localizedPaneTitle?.Invoke(windowPane);
            var localizedTitle = strings is not null
                ? SettingsLocalizationModel.ResolveSettingTitle(strings, spec.Id, spec.Title)
                : spec.Title;
            var matches =
                spec.Id.Contains(q, StringComparison.OrdinalIgnoreCase)
                || spec.Title.Contains(q, StringComparison.OrdinalIgnoreCase)
                || localizedTitle.Contains(q, StringComparison.OrdinalIgnoreCase)
                || paneTitle.Contains(q, StringComparison.OrdinalIgnoreCase)
                || (!string.IsNullOrEmpty(localizedPane) && localizedPane.Contains(q, StringComparison.OrdinalIgnoreCase))
                || spec.Keywords.Any(k => k.Contains(q, StringComparison.OrdinalIgnoreCase));
            if (matches)
            {
                hits.Add(new SettingsSearchHit(spec.Id, localizedTitle, windowPane, spec.Gate, spec.Status));
            }
        }
        return hits;
    }

    public static string FormatCredentialPresence(bool isSet) => isSet ? "set" : "not set";

    public static SettingGate ClassifyDesktopAppsAction(DesktopAppsActionKind action) => action switch
    {
        DesktopAppsActionKind.AddAlwaysAllow => SettingGate.Owner,
        DesktopAppsActionKind.RemovePermaban => SettingGate.Owner,
        DesktopAppsActionKind.RemoveAlwaysAllow => SettingGate.None,
        DesktopAppsActionKind.RevokeAllAlwaysAllow => SettingGate.None,
        DesktopAppsActionKind.AddPermaban => SettingGate.None,
        _ => SettingGate.Owner,
    };

    public static DesktopAppsPaneSnapshot BuildDesktopAppsSnapshot(
        DaemonSettings currentSettings,
        IReadOnlyList<string> verifiedPermabanIds,
        IReadOnlyList<string> inheritedEnvPermabanIds,
        TpmResetObservedStatus? resetStatus = null,
        DoctorFindingPlatform platform = DoctorFindingPlatform.Windows)
    {
        var allows = currentSettings.DesktopAlwaysAllow ?? [];
        var verifiedSet = new HashSet<string>(verifiedPermabanIds, StringComparer.OrdinalIgnoreCase);
        var onDiskBans = currentSettings.PermabannedDesktopIds;
        var unverifiedOnDisk = onDiskBans
            .Where(id => !verifiedSet.Contains(id))
            .ToList();
        var builtIn = platform == DoctorFindingPlatform.Windows
            ? DesktopIdentity.BuiltInPermabanWindows.Select(e => e.Key).ToList()
            : DesktopIdentity.BuiltInPermabanMacos.Select(e => e.Key).ToList();

        var allEffectiveBans = DaemonEnvHandoffModel.UnionDesktopLists(
            DaemonEnvHandoffModel.UnionDesktopLists(verifiedPermabanIds, unverifiedOnDisk),
            inheritedEnvPermabanIds);
        var conflicts = allows
            .Select(e => e.Id)
            .Where(id => allEffectiveBans.Any(b => DaemonSettingsParser.SameDesktopId(b, id, platform)))
            .ToList();

        var showReset = resetStatus is not null
            && TpmResetStateMachine.EvaluateEligibility(resetStatus).IsEligible;

        return new DesktopAppsPaneSnapshot(
            AlwaysAllowEntries: allows,
            VerifiedPermabanIds: verifiedPermabanIds.ToList(),
            UnverifiedOnDiskPermabanIds: unverifiedOnDisk,
            InheritedEnvPermabanIds: inheritedEnvPermabanIds.ToList(),
            BuiltInPermabanKeys: builtIn,
            ConflictingAllowIds: conflicts,
            ShowDeleteBothTpmReset: showReset);
    }

    /// <summary>
    /// Default desktop app for a set of lists. Keeps <paramref name="current"/> while it is allowed
    /// and not blocked. Otherwise picks the first allowed, unblocked app when two or more remain,
    /// and none when fewer do. The settings file refuses a default that is blocked or not allowed.
    /// </summary>
    public static string? ResolveDefaultDesktopApp(
        IReadOnlyList<string> allowedIds,
        IReadOnlyList<string> blockedIds,
        string? current,
        DoctorFindingPlatform platform = DoctorFindingPlatform.Windows)
    {
        var usable = allowedIds
            .Where(id => !blockedIds.Any(b => DaemonSettingsParser.SameDesktopId(b, id, platform)))
            .ToList();
        if (!string.IsNullOrEmpty(current)
            && usable.Any(id => DaemonSettingsParser.SameDesktopId(id, current, platform)))
        {
            return current;
        }
        return usable.Count >= 2 ? usable[0] : null;
    }

    public static bool CanAdoptSetting(SettingSpec spec, bool isConfigReadOnly)
    {
        if (isConfigReadOnly) return false;
        if (spec.Status != SettingStatus.Settable) return false;
        if (spec.Env is null || spec.FileKey is not null) return false;
        if (DaemonEffectiveRecordModel.IsSecretOrAdjacent(spec)) return false;
        return true;
    }

    public static string? BuildPowerShellUnsetHint(string? envVar) =>
        string.IsNullOrWhiteSpace(envVar)
            ? null
            : $"Remove-Item Env:{envVar}; [Environment]::SetEnvironmentVariable('{envVar}',$null,'User')";

    /// <summary>
    /// Parse an effective launch-environment string value into a validated typed
    /// <see cref="SettingValue"/> for safe Advanced pane Adopt / Adopt all. Refuses
    /// secrets, hard-line keys, top-level file keys, read-only mode, and invalid values.
    /// </summary>
    public static SettingValidationResult TryParseAdoptSettingValue(
        SettingSpec spec,
        string? rawEnvValue,
        bool isConfigReadOnly)
    {
        ArgumentNullException.ThrowIfNull(spec);
        if (isConfigReadOnly) return SettingValidationResult.Invalid("config-readonly");
        if (!CanAdoptSetting(spec, isConfigReadOnly)) return SettingValidationResult.Invalid("not-adoptable");
        if (rawEnvValue is null || spec.Validator is null) return SettingValidationResult.Invalid("invalid-value");

        SettingValue? candidate;
        switch (spec.Type)
        {
            case SettingType.Bool:
            {
                var lower = rawEnvValue.Trim().ToLowerInvariant();
                if (lower is "1" or "true") candidate = SettingValue.FromBool(true);
                else if (lower is "0" or "false") candidate = SettingValue.FromBool(false);
                else return SettingValidationResult.Invalid("invalid-bool");
                break;
            }
            case SettingType.Int:
            {
                if (!int.TryParse(rawEnvValue.Trim(), System.Globalization.NumberStyles.None, System.Globalization.CultureInfo.InvariantCulture, out var n))
                    return SettingValidationResult.Invalid("invalid-int");
                candidate = SettingValue.FromInt(n);
                break;
            }
            case SettingType.String:
            case SettingType.Enum:
            case SettingType.Path:
            case SettingType.Url:
                candidate = SettingValue.FromString(rawEnvValue);
                break;
            case SettingType.List:
            case SettingType.BundleIdList:
            case SettingType.OriginList:
            case SettingType.SchemeList:
            case SettingType.NameList:
                candidate = SettingValue.FromStringList(DaemonEnvHandoffModel.SplitEnvDesktopList(rawEnvValue));
                break;
            default:
                return SettingValidationResult.Invalid("unsupported-adopt-type");
        }

        var err = SettingsValidators.ValidateTypedValue(spec.Validator, candidate);
        return err is null ? SettingValidationResult.Valid(candidate) : SettingValidationResult.Invalid(err);
    }

    public static bool DefaultIsMachineScopeEnvVar(string? envVar)
    {
        if (string.IsNullOrWhiteSpace(envVar) || !OperatingSystem.IsWindows())
        {
            return false;
        }
        try
        {
            return Environment.GetEnvironmentVariable(envVar, EnvironmentVariableTarget.Machine) is not null;
        }
        catch
        {
            return false;
        }
    }

    public static AdvancedPaneSnapshot BuildAdvancedSnapshot(
        DaemonEffectiveRecord? record,
        bool isConfigReadOnly,
        TpmResetObservedStatus? resetStatus = null,
        AppStrings? strings = null,
        Func<string, bool>? isMachineScopeEnvVar = null)
    {
        var machineScopeCheck = isMachineScopeEnvVar ?? DefaultIsMachineScopeEnvVar;
        var rows = new List<AdvancedEffectiveRow>();
        if (record is not null)
        {
            foreach (var spec in SettingsRegistry.Specs)
            {
                if (!record.Entries.TryGetValue(spec.Id, out var entry))
                {
                    continue;
                }
                var display = entry.Redacted
                    ? FormatCredentialPresence(entry.IsSet == true)
                    : (entry.Value ?? "default");
                var isOverride = entry.Source == EffectiveSettingSource.LaunchEnvironment;
                var isMachineScope = isOverride && !string.IsNullOrWhiteSpace(spec.Env) && machineScopeCheck(spec.Env);
                var title = strings is not null
                    ? SettingsLocalizationModel.ResolveSettingTitle(strings, spec.Id, spec.Title)
                    : spec.Title;
                rows.Add(new AdvancedEffectiveRow(
                    Id: spec.Id,
                    Title: title,
                    EnvVar: spec.Env,
                    Source: entry.Source,
                    DisplayValue: display,
                    Redacted: entry.Redacted,
                    IsLaunchEnvOverride: isOverride,
                    PowerShellUnsetHint: isOverride && !isMachineScope ? BuildPowerShellUnsetHint(spec.Env) : null,
                    CanAdopt: isOverride && CanAdoptSetting(spec, isConfigReadOnly),
                    IsMachineScopeEnvOverride: isMachineScope));
            }
        }

        var showReset = resetStatus is not null
            && TpmResetStateMachine.EvaluateEligibility(resetStatus).IsEligible;

        return new AdvancedPaneSnapshot(
            Rows: rows,
            SettingsFile: record?.SettingsFile,
            SealKeyStrength: record?.SettingsFile.SealKeyStrength,
            IsConfigReadOnly: isConfigReadOnly,
            CanMutateSettings: !isConfigReadOnly,
            ShowDeleteBothTpmReset: showReset);
    }

    /// <summary>
    /// Export settings omitting every non-exportable, secret, secret-adjacent, or hard-line
    /// entry and stripping host-specific seal/generation metadata (RFC 0023 / RFC 0028 S16).
    /// Blocked under H5 <c>BROWX_CONFIG_READONLY</c>.
    /// </summary>
    public static SettingsExportResult ExportSettings(DaemonSettings current, bool isConfigReadOnly)
    {
        if (isConfigReadOnly)
        {
            return SettingsExportResult.Fail("config-readonly");
        }
        var exported = new DaemonSettings
        {
            Version = DaemonSettings.VersionV2,
            Capabilities = current.Capabilities?.ToList(),
            DesktopAlwaysAllow = current.DesktopAlwaysAllow?.ToList(),
            DesktopPermaban = current.DesktopPermaban?.ToList(),
            DesktopApp = current.DesktopApp,
            AxTreeApps = current.AxTreeApps?.ToList(),
        };
        var omitted = new List<string>();
        foreach (var (id, val) in current.Settings.OrderBy(kv => kv.Key, StringComparer.Ordinal))
        {
            var spec = SettingsRegistry.BySettingId(id);
            if (spec is null
                || !spec.Exportable
                || spec.Status != SettingStatus.Settable
                || DaemonEffectiveRecordModel.IsSecretOrAdjacent(spec))
            {
                omitted.Add(id);
                continue;
            }
            exported.Settings[id] = val;
        }
        return SettingsExportResult.Ok(exported, omitted);
    }

    /// <summary>
    /// Validate an imported settings object: blocks H5 read-only, non-v2 versions, and any
    /// non-exportable, hard-line, secret, or secret-adjacent keys (RFC 0028 S16).
    /// </summary>
    public static SettingsImportValidationResult ValidateImportSettings(
        DaemonSettings imported,
        bool isConfigReadOnly)
    {
        if (isConfigReadOnly)
        {
            return SettingsImportValidationResult.Fail("config-readonly");
        }
        if (imported.Version != DaemonSettings.VersionV2)
        {
            return SettingsImportValidationResult.Fail("unsupported-version");
        }
        if (imported.DesktopApps is not null)
        {
            return SettingsImportValidationResult.Fail("invalid-file");
        }
        foreach (var id in imported.Settings.Keys.OrderBy(k => k, StringComparer.Ordinal))
        {
            var spec = SettingsRegistry.BySettingId(id);
            if (spec is null)
            {
                return SettingsImportValidationResult.Fail("unknown-key", id);
            }
            if (spec.Status == SettingStatus.HardLine)
            {
                return SettingsImportValidationResult.Fail("hard-line-key", id);
            }
            if (!spec.Exportable || DaemonEffectiveRecordModel.IsSecretOrAdjacent(spec))
            {
                return SettingsImportValidationResult.Fail("non-exportable-key", id);
            }
        }
        return SettingsImportValidationResult.Ok;
    }

    /// <summary>
    /// Build a strictly value-free redacted Health report (zero tokens, paths, origins, or
    /// desktop app names; RFC 0028 S9 / S16).
    /// </summary>
    public static string BuildRedactedHealthReport(
        string appVersion,
        string daemonStatus,
        SealKeyStrength? sealKeyStrength,
        bool isConfigReadOnly,
        IReadOnlyList<DoctorFindingSpec> activeFindings)
    {
        var sb = new StringBuilder();
        sb.AppendLine($"browxai_version: {SanitizeTokenFreeLabel(appVersion)}");
        sb.AppendLine($"daemon_status: {SanitizeTokenFreeLabel(daemonStatus)}");
        sb.AppendLine($"seal_key_strength: {(sealKeyStrength?.RawValue() ?? "unknown")}");
        sb.AppendLine($"config_readonly: {(isConfigReadOnly ? "true" : "false")}");
        sb.AppendLine($"findings_count: {activeFindings.Count}");
        foreach (var finding in activeFindings.OrderBy(f => f.Code, StringComparer.Ordinal))
        {
            sb.AppendLine($"- {finding.Code} [{finding.Severity}]");
        }
        return sb.ToString();
    }

    private static string SanitizeTokenFreeLabel(string raw)
    {
        var cleaned = OperatorPromptModel.SanitizeOneLine(raw, 64);
        return string.IsNullOrEmpty(cleaned) ? "unknown" : cleaned;
    }

    public const int MaxWorkspacePluginsJsonBytes = 256 * 1024;
    public const int MaxReportedWorkspacePluginCount = 256;

    /// <summary>
    /// Parse a bounded workspace <c>plugins.json</c> payload strictly for read-only
    /// informational display in Tools (returns exists + bounded count when readable;
    /// fails closed to <c>Readable: false</c> on malformed or oversized payloads).
    /// </summary>
    public static WorkspacePluginsJsonSummary ParseWorkspacePluginsJsonSummary(
        ReadOnlySpan<byte> utf8Bytes,
        string? displayPath = null)
    {
        if (utf8Bytes.IsEmpty || utf8Bytes.Length > MaxWorkspacePluginsJsonBytes)
            return new WorkspacePluginsJsonSummary(Exists: true, Readable: false, PluginCount: 0, DisplayPath: displayPath);
        using var doc = StrictJson.ParseStrict(utf8Bytes);
        if (doc is null)
            return new WorkspacePluginsJsonSummary(Exists: true, Readable: false, PluginCount: 0, DisplayPath: displayPath);

        if (doc.RootElement.ValueKind == System.Text.Json.JsonValueKind.Array)
        {
            var count = Math.Min(doc.RootElement.GetArrayLength(), MaxReportedWorkspacePluginCount);
            return new WorkspacePluginsJsonSummary(Exists: true, Readable: true, PluginCount: count, DisplayPath: displayPath);
        }
        if (doc.RootElement.ValueKind == System.Text.Json.JsonValueKind.Object)
        {
            if (doc.RootElement.TryGetProperty("plugins", out var pluginsEl)
                && pluginsEl.ValueKind == System.Text.Json.JsonValueKind.Array)
            {
                var count = Math.Min(pluginsEl.GetArrayLength(), MaxReportedWorkspacePluginCount);
                return new WorkspacePluginsJsonSummary(Exists: true, Readable: true, PluginCount: count, DisplayPath: displayPath);
            }
            return new WorkspacePluginsJsonSummary(Exists: true, Readable: true, PluginCount: 0, DisplayPath: displayPath);
        }
        return new WorkspacePluginsJsonSummary(Exists: true, Readable: false, PluginCount: 0, DisplayPath: displayPath);
    }
}

/// <summary>
/// Batched edit session for W3 Settings panes supporting staged setting edits, Reset,
/// Discard, S4 gate evaluation, redacted diff generation, and H5 <c>BROWX_CONFIG_READONLY</c>
/// fail-closed mutation locking.
/// </summary>
public sealed class SettingsEditSession
{
    private readonly DaemonSettings _baseline;
    private readonly Dictionary<string, SettingValue?> _pendingSettings = new(StringComparer.Ordinal);

    private bool _capabilitiesEdited;
    private IReadOnlyList<string>? _pendingCapabilities;
    private bool _alwaysAllowEdited;
    private IReadOnlyList<DesktopAlwaysAllowEntry>? _pendingAlwaysAllow;
    private bool _permabanEdited;
    private IReadOnlyList<DesktopPermabanEntry>? _pendingPermaban;
    private bool _defaultAppEdited;
    private string? _pendingDefaultApp;
    private bool _axTreeAppsEdited;
    private IReadOnlyList<string>? _pendingAxTreeApps;

    public bool IsConfigReadOnly { get; }
    public bool CanMutate => !IsConfigReadOnly;
    public bool HasPendingChanges =>
        _pendingSettings.Count > 0
        || _capabilitiesEdited
        || _alwaysAllowEdited
        || _permabanEdited
        || _defaultAppEdited
        || _axTreeAppsEdited;

    /// <summary>
    /// Seed an edit session strictly through <see cref="DaemonSettingsWriteModel.ScrubUnverifiedSettings"/>
    /// so raw unverified or tampered file state can never be carried into staged edits.
    /// </summary>
    public SettingsEditSession(
        DaemonSettings fileSettings,
        DesktopSealVerification sealVerification,
        bool isConfigReadOnly)
    {
        _baseline = DaemonSettingsWriteModel.ScrubUnverifiedSettings(fileSettings, sealVerification);
        _baseline.Version = DaemonSettings.VersionV2;
        IsConfigReadOnly = isConfigReadOnly;
    }

    public DaemonSettings SeededBaseline => _baseline.Clone();

    public SettingsStageResult StageSetting(string settingId, SettingValue? value)
    {
        if (IsConfigReadOnly) return SettingsStageResult.Fail("config-readonly");
        var spec = SettingsRegistry.BySettingId(settingId);
        if (spec is null) return SettingsStageResult.Fail("unknown-key");
        if (spec.Status == SettingStatus.HardLine) return SettingsStageResult.Fail("hard-line-key");
        if (spec.Status != SettingStatus.Settable || spec.Env is null || spec.FileKey is not null)
        {
            return SettingsStageResult.Fail("not-settable");
        }
        if (value is not null && spec.Validator is not null)
        {
            var checkedValue = SettingsValidators.ValidateAndNormalizeTypedValue(spec.Validator, value);
            if (!checkedValue.IsValid) return SettingsStageResult.Fail(checkedValue.ErrorCode ?? "invalid-setting-value");
            value = checkedValue.Value;
        }
        if (value is not null && string.Equals(settingId, "diagnostics.retentionDays", StringComparison.Ordinal)
            && value.Kind == SettingValueKind.Int
            && (value.IntValue < 0 || value.IntValue > SettingsWindowModel.MaxDiagnosticsRetentionDays))
        {
            return SettingsStageResult.Fail("invalid-non-negative-int");
        }

        var baselineHas = _baseline.Settings.TryGetValue(settingId, out var baselineVal);
        if ((value is null && !baselineHas) || (value is not null && baselineHas && value.Equals(baselineVal)))
        {
            _pendingSettings.Remove(settingId);
        }
        else
        {
            _pendingSettings[settingId] = value;
        }
        return SettingsStageResult.Ok;
    }

    public SettingsStageResult StageResetSettingToDefault(string settingId) => StageSetting(settingId, null);

    public SettingsStageResult StageCapabilities(IReadOnlyList<string>? capabilities)
    {
        if (IsConfigReadOnly) return SettingsStageResult.Fail("config-readonly");
        _capabilitiesEdited = true;
        _pendingCapabilities = capabilities?.ToList();
        return SettingsStageResult.Ok;
    }

    public SettingsStageResult StageDesktopAlwaysAllow(IReadOnlyList<DesktopAlwaysAllowEntry>? entries)
    {
        if (IsConfigReadOnly) return SettingsStageResult.Fail("config-readonly");
        _alwaysAllowEdited = true;
        _pendingAlwaysAllow = entries?.ToList();
        return SettingsStageResult.Ok;
    }

    public SettingsStageResult StageDesktopPermaban(IReadOnlyList<DesktopPermabanEntry>? entries)
    {
        if (IsConfigReadOnly) return SettingsStageResult.Fail("config-readonly");
        _permabanEdited = true;
        _pendingPermaban = entries?.ToList();
        return SettingsStageResult.Ok;
    }

    public SettingsStageResult StageDesktopDefaultApp(string? defaultApp)
    {
        if (IsConfigReadOnly) return SettingsStageResult.Fail("config-readonly");
        var normalized = string.IsNullOrWhiteSpace(defaultApp) ? null : defaultApp.Trim();
        if (string.Equals(normalized, _baseline.DesktopApp, StringComparison.OrdinalIgnoreCase))
        {
            _defaultAppEdited = false;
            _pendingDefaultApp = null;
            return SettingsStageResult.Ok;
        }
        _defaultAppEdited = true;
        _pendingDefaultApp = normalized;
        return SettingsStageResult.Ok;
    }

    public SettingsStageResult StageDesktopAxTreeApps(IReadOnlyList<string>? axTreeApps)
    {
        if (IsConfigReadOnly) return SettingsStageResult.Fail("config-readonly");
        _axTreeAppsEdited = true;
        _pendingAxTreeApps = axTreeApps is { Count: > 0 } ? axTreeApps.ToList() : null;
        return SettingsStageResult.Ok;
    }

    /// <summary>
    /// Stage a validated imported <see cref="DaemonSettings"/> payload into this session.
    /// Security invariant: resets <c>via</c> to <see cref="DesktopAllowVia.Settings"/>,
    /// <c>teamId</c> to <c>null</c>, and <c>added</c> to the current UTC timestamp on every
    /// imported allow/ban entry so an imported file cannot spoof <c>via: "prompt"</c> or
    /// backdated timestamps.
    /// </summary>
    public SettingsStageResult StageImportedSettings(DaemonSettings imported, DateTimeOffset? utcNow = null)
    {
        ArgumentNullException.ThrowIfNull(imported);
        if (IsConfigReadOnly) return SettingsStageResult.Fail("config-readonly");

        var validation = SettingsWindowModel.ValidateImportSettings(imported, IsConfigReadOnly);
        if (!validation.Accepted) return SettingsStageResult.Fail(validation.ErrorCode ?? "invalid-import");

        // Transactional pre-validation: check every setting BEFORE discarding existing pending edits
        // so a failed import NEVER discards or corrupts the user's unsaved work.
        foreach (var (id, value) in imported.Settings)
        {
            var spec = SettingsRegistry.BySettingId(id);
            if (spec is null) return SettingsStageResult.Fail("unknown-key");
            if (spec.Status == SettingStatus.HardLine) return SettingsStageResult.Fail("hard-line-key");
            if (spec.Status != SettingStatus.Settable || spec.Env is null || spec.FileKey is not null)
                return SettingsStageResult.Fail("not-settable");
            if (spec.Validator is not null)
            {
                var err = SettingsValidators.ValidateTypedValue(spec.Validator, value);
                if (err is not null) return SettingsStageResult.Fail(err);
            }
            if (string.Equals(id, "diagnostics.retentionDays", StringComparison.Ordinal)
                && value.Kind == SettingValueKind.Int
                && (value.IntValue < 0 || value.IntValue > SettingsWindowModel.MaxDiagnosticsRetentionDays))
            {
                return SettingsStageResult.Fail("invalid-non-negative-int");
            }
        }

        var freshIso = DesktopIdentity.FormatDesktopTimestamp(utcNow ?? DateTimeOffset.UtcNow);
        Discard();

        if (imported.Capabilities is not null) StageCapabilities(imported.Capabilities);
        if (imported.DesktopAlwaysAllow is not null)
        {
            var sanitizedAllows = imported.DesktopAlwaysAllow
                .Select(e => new DesktopAlwaysAllowEntry(e.Id, freshIso, DesktopAllowVia.Settings, TeamId: null))
                .ToList();
            StageDesktopAlwaysAllow(sanitizedAllows);
        }
        if (imported.DesktopPermaban is not null)
        {
            var sanitizedBans = imported.DesktopPermaban
                .Select(e => new DesktopPermabanEntry(e.Id, freshIso))
                .ToList();
            StageDesktopPermaban(sanitizedBans);
        }
        if (imported.DesktopApp is not null) StageDesktopDefaultApp(imported.DesktopApp);
        if (imported.AxTreeApps is not null) StageDesktopAxTreeApps(imported.AxTreeApps);

        foreach (var (id, value) in imported.Settings)
        {
            var res = StageSetting(id, value);
            if (!res.Accepted)
            {
                Discard();
                return res;
            }
        }
        return SettingsStageResult.Ok;
    }

    public void Discard()
    {
        _pendingSettings.Clear();
        _capabilitiesEdited = false;
        _pendingCapabilities = null;
        _alwaysAllowEdited = false;
        _pendingAlwaysAllow = null;
        _permabanEdited = false;
        _pendingPermaban = null;
        _defaultAppEdited = false;
        _pendingDefaultApp = null;
        _axTreeAppsEdited = false;
        _pendingAxTreeApps = null;
    }

    public DaemonSettings BuildProposedSettings()
    {
        var proposed = _baseline.Clone();
        proposed.Version = DaemonSettings.VersionV2;
        proposed.DesktopApps = null;
        if (_capabilitiesEdited) proposed.Capabilities = _pendingCapabilities?.ToList();
        if (_alwaysAllowEdited) proposed.DesktopAlwaysAllow = _pendingAlwaysAllow?.ToList();
        if (_permabanEdited) proposed.DesktopPermaban = _pendingPermaban?.ToList();
        if (_defaultAppEdited) proposed.DesktopApp = _pendingDefaultApp;
        if (_axTreeAppsEdited) proposed.AxTreeApps = _pendingAxTreeApps?.ToList();
        foreach (var (id, val) in _pendingSettings)
        {
            if (val is null)
            {
                proposed.Settings.Remove(id);
            }
            else
            {
                proposed.Settings[id] = val;
            }
        }
        return proposed;
    }

    public SettingsGateDecision EvaluatePendingGate(
        DoctorFindingPlatform platform = DoctorFindingPlatform.Windows,
        WindowsRuntimeSelfIdentity? windowsSelf = null) =>
        OwnerAuthAndGateModel.EvaluateSettingsGate(_baseline, BuildProposedSettings(), platform, windowsSelf);

    public IReadOnlyList<SettingsDiffItem> BuildDiffSummary(
        AppStrings? strings = null,
        DoctorFindingPlatform platform = DoctorFindingPlatform.Windows,
        WindowsRuntimeSelfIdentity? windowsSelf = null)
    {
        var gateDecision = EvaluatePendingGate(platform, windowsSelf);
        var wideningById = gateDecision.WideningChanges
            .GroupBy(c => c.Id, StringComparer.Ordinal)
            .ToDictionary(g => g.Key, g => g.Aggregate(SettingGate.None, (acc, c) => OwnerAuthAndGateModel.StrictestGate(acc, c.Gate)), StringComparer.Ordinal);
        var s = strings ?? AppStrings.EnglishFallback;

        (bool IsWidening, SettingGate Gate) GateOf(string settingId) =>
            wideningById.TryGetValue(settingId, out var g) ? (true, g) : (false, SettingGate.None);

        string TitleOf(string settingId, string fallback) =>
            strings is not null
                ? SettingsLocalizationModel.ResolveSettingTitle(strings, settingId, fallback)
                : fallback;

        var diffs = new List<SettingsDiffItem>();
        if (_capabilitiesEdited)
        {
            var spec = SettingsRegistry.BySettingId("capabilities.enabled");
            var (widens, gate) = GateOf("capabilities.enabled");
            var (added, removed) = ComputeStringListDelta(
                _baseline.Capabilities ?? Capabilities.Defaults,
                _pendingCapabilities ?? [],
                s,
                "capabilities.enabled");
            diffs.Add(new SettingsDiffItem(
                "capabilities.enabled",
                TitleOf("capabilities.enabled", spec?.Title ?? "Capabilities"),
                SettingsWindowPane.Capabilities,
                FormatListDiff(_baseline.Capabilities, strings),
                FormatListDiff(_pendingCapabilities, strings),
                Redacted: false,
                spec?.Restart ?? SettingRestart.Daemon,
                IsWidening: widens,
                ItemGate: gate,
                AddedItems: added,
                RemovedItems: removed));
        }
        if (_alwaysAllowEdited)
        {
            var spec = SettingsRegistry.BySettingId("desktop.apps");
            var (widens, gate) = GateOf("desktop.apps");
            var (added, removed) = ComputeDesktopListDelta(
                _baseline.DesktopAlwaysAllow?.Select(e => e.Id) ?? [],
                _pendingAlwaysAllow?.Select(e => e.Id) ?? [],
                platform);
            diffs.Add(new SettingsDiffItem(
                "desktop.apps",
                TitleOf("desktop.apps", "Apps that open without asking"),
                SettingsWindowPane.DesktopApps,
                FormatDesktopIdsDiff(_baseline.DesktopAlwaysAllow?.Select(e => e.Id), strings),
                FormatDesktopIdsDiff(_pendingAlwaysAllow?.Select(e => e.Id), strings),
                Redacted: false,
                spec?.Restart ?? SettingRestart.Daemon,
                IsWidening: widens,
                ItemGate: gate,
                AddedItems: added,
                RemovedItems: removed));
        }
        if (_permabanEdited)
        {
            var spec = SettingsRegistry.BySettingId("desktop.permaban");
            var (widens, gate) = GateOf("desktop.permaban");
            var (added, removed) = ComputeDesktopListDelta(
                _baseline.DesktopPermaban?.Select(e => e.Id) ?? [],
                _pendingPermaban?.Select(e => e.Id) ?? [],
                platform);
            diffs.Add(new SettingsDiffItem(
                "desktop.permaban",
                TitleOf("desktop.permaban", spec?.Title ?? "Blocked desktop apps"),
                SettingsWindowPane.DesktopApps,
                FormatDesktopIdsDiff(_baseline.DesktopPermaban?.Select(e => e.Id), strings),
                FormatDesktopIdsDiff(_pendingPermaban?.Select(e => e.Id), strings),
                Redacted: false,
                spec?.Restart ?? SettingRestart.Daemon,
                IsWidening: widens,
                ItemGate: gate,
                AddedItems: added,
                RemovedItems: removed));
        }
        if (_defaultAppEdited)
        {
            var spec = SettingsRegistry.BySettingId("desktop.defaultApp");
            var (widens, gate) = GateOf("desktop.defaultApp");
            diffs.Add(new SettingsDiffItem(
                "desktop.defaultApp",
                TitleOf("desktop.defaultApp", spec?.Title ?? "Default desktop app"),
                SettingsWindowPane.DesktopApps,
                FormatSingleDesktopId(_baseline.DesktopApp, strings),
                FormatSingleDesktopId(_pendingDefaultApp, strings),
                Redacted: false,
                spec?.Restart ?? SettingRestart.Daemon,
                IsWidening: widens,
                ItemGate: gate));
        }
        if (_axTreeAppsEdited)
        {
            var spec = SettingsRegistry.BySettingId("desktop.axTreeApps");
            var (widens, gate) = GateOf("desktop.axTreeApps");
            var (added, removed) = ComputeDesktopListDelta(
                _baseline.AxTreeApps ?? [],
                _pendingAxTreeApps ?? [],
                platform);
            diffs.Add(new SettingsDiffItem(
                "desktop.axTreeApps",
                TitleOf("desktop.axTreeApps", spec?.Title ?? "Web accessibility tree apps"),
                SettingsWindowPane.DesktopApps,
                FormatDesktopIdsDiff(_baseline.AxTreeApps, strings),
                FormatDesktopIdsDiff(_pendingAxTreeApps, strings),
                Redacted: false,
                spec?.Restart ?? SettingRestart.Daemon,
                IsWidening: widens,
                ItemGate: gate,
                AddedItems: added,
                RemovedItems: removed));
        }
        foreach (var (id, nextVal) in _pendingSettings.OrderBy(kv => kv.Key, StringComparer.Ordinal))
        {
            var spec = SettingsRegistry.BySettingId(id);
            if (spec is null) continue;
            var redacted = DaemonEffectiveRecordModel.IsSecretOrAdjacent(spec);
            var hadBefore = _baseline.Settings.TryGetValue(id, out var prevVal);
            var (widens, gate) = GateOf(id);

            IReadOnlyList<SettingsListDiffLine>? added = null;
            IReadOnlyList<SettingsListDiffLine>? removed = null;
            if (!redacted && (prevVal?.Kind == SettingValueKind.StringList || nextVal?.Kind == SettingValueKind.StringList))
            {
                var beforeList = prevVal?.StringListValue ?? spec.DefaultValue.StringListValue ?? [];
                var afterList = nextVal?.StringListValue ?? spec.DefaultValue.StringListValue ?? [];
                (added, removed) = ComputeStringListDelta(beforeList, afterList, s, id);
            }

            var beforeText = strings is not null
                ? SettingsLocalizationModel.FormatSettingValueForUser(strings, spec, hadBefore ? prevVal : null, redacted)
                : (redacted
                    ? SettingsWindowModel.FormatCredentialPresence(hadBefore)
                    : (hadBefore ? FormatPlainSettingValue(prevVal!) : "default"));
            var afterText = strings is not null
                ? SettingsLocalizationModel.FormatSettingValueForUser(strings, spec, nextVal, redacted)
                : (redacted
                    ? SettingsWindowModel.FormatCredentialPresence(nextVal is not null)
                    : (nextVal is not null ? FormatPlainSettingValue(nextVal) : "default"));

            diffs.Add(new SettingsDiffItem(
                id,
                TitleOf(id, spec.Title),
                SettingsWindowModel.MapRegistryPane(spec.Pane),
                beforeText,
                afterText,
                redacted,
                spec.Restart ?? SettingRestart.Daemon,
                IsWidening: widens,
                ItemGate: gate,
                AddedItems: added,
                RemovedItems: removed));
        }
        return diffs;
    }

    private static (IReadOnlyList<SettingsListDiffLine> Added, IReadOnlyList<SettingsListDiffLine> Removed) ComputeDesktopListDelta(
        IEnumerable<string> beforeIds,
        IEnumerable<string> afterIds,
        DoctorFindingPlatform platform)
    {
        var beforeList = beforeIds.ToList();
        var afterList = afterIds.ToList();
        SettingsListDiffLine MakeLine(string id)
        {
            // Preserve the full untruncated canonical identity (sanitizing control/bidi chars only,
            // up to MaxCanonicalIdentityDisplayChars) to prevent basename/package spoofing in ApplyConfirmationDialog.
            var cleanCanonical = OperatorPromptModel.SanitizeOneLine(id, SettingsWindowModel.MaxCanonicalIdentityDisplayChars);
            var formatted = OperatorPromptModel.FormatWindowsCanonicalIdentity(id) ?? id;
            var cleanDisplay = OperatorPromptModel.SanitizeOneLine(formatted, SettingsWindowModel.MaxCanonicalIdentityDisplayChars);
            var cat = platform == DoctorFindingPlatform.Windows
                ? DesktopHighReach.CategoryForWindows(id)
                : DesktopHighReach.CategoryForMacos(id);
            return new SettingsListDiffLine(cleanDisplay, cleanCanonical, !string.IsNullOrEmpty(cat), cat, IsDesktopIdentity: true);
        }

        var added = afterList
            .Where(a => !beforeList.Any(b => DaemonSettingsParser.SameDesktopId(b, a, platform)))
            .Select(MakeLine)
            .ToList();
        var removed = beforeList
            .Where(b => !afterList.Any(a => DaemonSettingsParser.SameDesktopId(a, b, platform)))
            .Select(MakeLine)
            .ToList();
        return (added, removed);
    }

    private static (IReadOnlyList<SettingsListDiffLine> Added, IReadOnlyList<SettingsListDiffLine> Removed) ComputeStringListDelta(
        IReadOnlyList<string> beforeItems,
        IReadOnlyList<string> afterItems,
        AppStrings strings,
        string settingId)
    {
        var beforeSet = new HashSet<string>(beforeItems, StringComparer.Ordinal);
        var afterSet = new HashSet<string>(afterItems, StringComparer.Ordinal);
        var added = afterItems
            .Where(a => !beforeSet.Contains(a))
            .Select(a => new SettingsListDiffLine(SettingsLocalizationModel.FormatListElement(strings, settingId, a), a))
            .ToList();
        var removed = beforeItems
            .Where(b => !afterSet.Contains(b))
            .Select(b => new SettingsListDiffLine(SettingsLocalizationModel.FormatListElement(strings, settingId, b), b))
            .ToList();
        return (added, removed);
    }

    private static string FormatPlainSettingValue(SettingValue val) => val.Kind switch
    {
        SettingValueKind.Bool => val.BoolValue ? "On" : "Off",
        SettingValueKind.Int => val.IntValue.ToString(System.Globalization.CultureInfo.InvariantCulture),
        SettingValueKind.String => OperatorPromptModel.SanitizeOneLine(val.StringValue ?? string.Empty, 200),
        SettingValueKind.StringList => val.StringListValue is { Count: > 0 } ? string.Join(", ", val.StringListValue) : "none",
        SettingValueKind.Viewport => $"{val.ViewportWidth} x {val.ViewportHeight}",
        SettingValueKind.OriginMap => val.OriginMapValue is { Count: > 0 } ? string.Join(", ", val.OriginMapValue.Keys) : "none",
        _ => "default",
    };

    private static string FormatListDiff(IReadOnlyList<string>? items, AppStrings? strings) =>
        items is { Count: > 0 }
            ? string.Join(", ", items.Select(i => OperatorPromptModel.SanitizeOneLine(i, 160)))
            : (strings is not null ? strings.Text("settings-write.source.default") : "default");

    private static string FormatSingleDesktopId(string? id, AppStrings? strings)
    {
        if (string.IsNullOrWhiteSpace(id))
            return strings is not null ? strings.Text("settings-write.sheet.empty-value") : "none";
        var formatted = OperatorPromptModel.FormatWindowsCanonicalIdentity(id) ?? id;
        return OperatorPromptModel.SanitizeOneLine(formatted, 200);
    }

    private static string FormatDesktopIdsDiff(IEnumerable<string>? ids, AppStrings? strings)
    {
        var emptyLabel = strings is not null ? strings.Text("settings-write.sheet.empty-value") : "none";
        if (ids is null) return emptyLabel;
        var items = ids
            .Select(id => OperatorPromptModel.SanitizeOneLine(OperatorPromptModel.FormatWindowsCanonicalIdentity(id) ?? id, 200))
            .Where(s => !string.IsNullOrEmpty(s))
            .ToList();
        return items.Count == 0 ? emptyLabel : string.Join(", ", items);
    }
}

/// <summary>
/// Pure Storage pane workspace overlap validator (RFC 0028 W3 §2.8 / S10): refuses any
/// workspace path overlapping <c>%LOCALAPPDATA%\Browxai</c>, <c>%APPDATA%\browxai</c>,
/// or <c>%USERPROFILE%</c> itself (or its parent).
/// Precondition: the Win32 adapter MUST resolve junctions and reparse points via
/// <c>GetFinalPathNameByHandle</c> and pass final resolved paths (plus
/// <paramref name="isReparsePoint"/>) before calling this guard.
/// </summary>
public static class StorageWorkspaceGuard
{
    public static PathGuardResult ValidateWorkspacePath(
        string? resolvedCandidatePath,
        string? resolvedLocalAppDataBrowxaiDir,
        string? resolvedAppDataBrowxaiDir,
        string? resolvedUserProfileDir,
        bool isReparsePoint = false)
    {
        if (isReparsePoint) return PathGuardResult.Refuse("reparse-point-refused");
        if (string.IsNullOrWhiteSpace(resolvedCandidatePath)) return PathGuardResult.Refuse("invalid-workspace-path");
        var canonicalCandidate = OperatorChannelProtocol.CanonicalizeWindowsPath(resolvedCandidatePath.Trim().TrimEnd('\\'));
        if (canonicalCandidate is null) return PathGuardResult.Refuse("invalid-workspace-path");

        if (OverlapsBidirectionally(canonicalCandidate, resolvedLocalAppDataBrowxaiDir)
            || OverlapsBidirectionally(canonicalCandidate, resolvedAppDataBrowxaiDir))
            return PathGuardResult.Refuse("workspace-overlaps-browxai-state");

        var canonicalProfile = CanonicalizeDir(resolvedUserProfileDir);
        if (canonicalProfile is not null
            && (string.Equals(canonicalCandidate, canonicalProfile, StringComparison.OrdinalIgnoreCase)
                || IsStrictAncestor(canonicalCandidate, canonicalProfile)))
            return PathGuardResult.Refuse("workspace-overlaps-user-profile");

        return PathGuardResult.Ok(canonicalCandidate);
    }

    private static string? CanonicalizeDir(string? raw) =>
        string.IsNullOrWhiteSpace(raw)
            ? null
            : OperatorChannelProtocol.CanonicalizeWindowsPath(raw.Trim().TrimEnd('\\'));

    private static bool OverlapsBidirectionally(string canonicalCandidate, string? forbiddenDir)
    {
        var canonicalForbidden = CanonicalizeDir(forbiddenDir);
        if (canonicalForbidden is null) return false;
        return string.Equals(canonicalCandidate, canonicalForbidden, StringComparison.OrdinalIgnoreCase)
            || IsStrictAncestor(canonicalForbidden, canonicalCandidate)
            || IsStrictAncestor(canonicalCandidate, canonicalForbidden);
    }

    private static bool IsStrictAncestor(string ancestor, string descendant) =>
        descendant.StartsWith(ancestor + "\\", StringComparison.OrdinalIgnoreCase);
}

public enum SafeLogRevealTargetKind { RegularFile, Directory, Other }

/// <summary>
/// Pure Diagnostics safe log-reveal validator (RFC 0028 W3 §2.7 / S12): validates the
/// <c>GetFinalPathNameByHandle</c>-resolved target is contained inside
/// <c>%LOCALAPPDATA%\Browxai</c>, free of reparse points, owned by the current user SID,
/// and matches the explicit allowlist (directories or <c>.log</c> files ONLY).
/// </summary>
public static class SafeLogRevealGuard
{
    public static PathGuardResult ValidateRevealTarget(
        string? resolvedTargetPath,
        string? resolvedAllowedRootDir,
        bool isReparsePoint,
        bool isOwnedByCurrentUser,
        SafeLogRevealTargetKind targetKind)
    {
        if (isReparsePoint) return PathGuardResult.Refuse("reparse-point-refused");
        if (!isOwnedByCurrentUser) return PathGuardResult.Refuse("owner-mismatch");
        if (targetKind == SafeLogRevealTargetKind.Other) return PathGuardResult.Refuse("invalid-target-kind");

        var canonicalTarget = string.IsNullOrWhiteSpace(resolvedTargetPath)
            ? null
            : OperatorChannelProtocol.CanonicalizeWindowsPath(resolvedTargetPath.Trim().TrimEnd('\\'));
        var canonicalRoot = string.IsNullOrWhiteSpace(resolvedAllowedRootDir)
            ? null
            : OperatorChannelProtocol.CanonicalizeWindowsPath(resolvedAllowedRootDir.Trim().TrimEnd('\\'));
        if (canonicalTarget is null || canonicalRoot is null) return PathGuardResult.Refuse("invalid-log-path");

        var contained = string.Equals(canonicalTarget, canonicalRoot, StringComparison.OrdinalIgnoreCase)
            || canonicalTarget.StartsWith(canonicalRoot + "\\", StringComparison.OrdinalIgnoreCase);
        if (!contained) return PathGuardResult.Refuse("outside-log-root");

        if (targetKind == SafeLogRevealTargetKind.Directory) return PathGuardResult.Ok(canonicalTarget);

        // Explicit allowlist for regular files: strictly non-empty stem + ".log" suffix.
        var lastSep = canonicalTarget.LastIndexOf('\\');
        var fileName = lastSep >= 0 ? canonicalTarget[(lastSep + 1)..] : canonicalTarget;
        if (fileName.Length <= ".log".Length || !fileName.EndsWith(".log", StringComparison.OrdinalIgnoreCase))
            return PathGuardResult.Refuse("target-not-allowlisted");

        return PathGuardResult.Ok(canonicalTarget);
    }
}
