#nullable enable

using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Text.Json;

namespace Browxai.Core;

public enum DaemonSettingsStateKind { Absent, Unreadable, Invalid, Valid }

public sealed record DaemonSettingsState(
    DaemonSettingsStateKind Kind,
    DaemonSettings? Settings = null,
    DaemonSettingsError? Error = null)
{
    public static DaemonSettingsState Absent => new(DaemonSettingsStateKind.Absent);
    public static DaemonSettingsState Unreadable => new(DaemonSettingsStateKind.Unreadable);
    public static DaemonSettingsState Invalid(DaemonSettingsError error) => new(DaemonSettingsStateKind.Invalid, Error: error);
    public static DaemonSettingsState Valid(DaemonSettings settings) => new(DaemonSettingsStateKind.Valid, Settings: settings);
}

public enum DaemonSettingsHandoffKind { NoFile, Apply, FailClosed }

public sealed record DaemonSettingsHandoff(
    DaemonSettingsHandoffKind Kind,
    DaemonSettings? Settings = null,
    DesktopSealVerification? Seal = null,
    string? FailClosedCode = null,
    IReadOnlyList<string>? MirroredPermaban = null)
{
    public IReadOnlyList<string> EffectiveMirroredPermaban => MirroredPermaban ?? [];

    public static DaemonSettingsHandoff NoFile(IReadOnlyList<string>? mirroredPermaban = null) =>
        new(DaemonSettingsHandoffKind.NoFile, MirroredPermaban: mirroredPermaban ?? []);

    public static DaemonSettingsHandoff Apply(
        DaemonSettings settings,
        DesktopSealVerification seal,
        IReadOnlyList<string>? mirroredPermaban = null) =>
        new(DaemonSettingsHandoffKind.Apply, Settings: settings, Seal: seal, MirroredPermaban: mirroredPermaban ?? []);

    public static DaemonSettingsHandoff FailClosed(string code, IReadOnlyList<string>? mirroredPermaban = null) =>
        new(DaemonSettingsHandoffKind.FailClosed, FailClosedCode: code, MirroredPermaban: mirroredPermaban ?? []);
}

/// <summary>
/// Pure daemon environment handoff and Windows child-env scrubbing model matching
/// Swift <c>status-daemon-env-model.swift</c>, <c>daemon-settings-handoff.json</c>,
/// <c>settings-v2-handoff.json</c>, and RFC 0028 sections 4.1 / 7.3.
/// </summary>
public static class DaemonEnvHandoffModel
{
    public const string CapabilitiesEnvKey = "BROWX_CAPABILITIES";
    public const string DesktopAppsEnvKey = "BROWX_DESKTOP_APPS";
    public const string DesktopAppsSourceEnvKey = "BROWX_DESKTOP_APPS_SOURCE";
    public const string DesktopAppsTeamsEnvKey = "BROWX_DESKTOP_APPS_TEAMS";
    public const string DesktopPermabanEnvKey = "BROWX_DESKTOP_PERMABAN";
    public const string DesktopAppEnvKey = "BROWX_DESKTOP_APP";
    public const string DesktopAxTreeAppsEnvKey = "BROWX_DESKTOP_AX_TREE_APPS";
    public const string OperatorSocketEnvKey = "BROWX_OPERATOR_SOCKET";
    public const string OperatorTokenEnvKey = "BROWX_OPERATOR_TOKEN";

    private static readonly HashSet<string> StrippedInheritedUpper = new(StringComparer.OrdinalIgnoreCase)
    {
        "NODE_OPTIONS",
        OperatorSocketEnvKey,
        OperatorTokenEnvKey,
        DesktopAppsSourceEnvKey,
        DesktopAppsTeamsEnvKey,
    };

    private static readonly HashSet<string> WindowsSystemAllowedUpper = new(StringComparer.OrdinalIgnoreCase)
    {
        "PATH", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "TEMP", "TMP",
        "SYSTEMROOT", "COMSPEC", "WINDIR", "USERNAME", "USERDOMAIN",
    };

    public static List<string> SplitEnvDesktopList(string? raw)
    {
        if (string.IsNullOrEmpty(raw)) return [];
        return raw.Split(',').Select(s => s.Trim()).Where(s => s.Length > 0).ToList();
    }

    private static string DesktopIdComparisonKey(string rawId) =>
        OperatorChannelProtocol.TryParseWindowsDesktopIdentity(rawId)?.ComparisonKey
        ?? rawId.ToLowerInvariant();

    public static List<string> UnionDesktopLists(IEnumerable<string> primary, IEnumerable<string> secondary)
    {
        var outList = new List<string>();
        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var entry in primary.Concat(secondary))
        {
            if (seen.Add(DesktopIdComparisonKey(entry)))
            {
                outList.Add(entry);
            }
        }
        return outList;
    }

    private static string HandoffFailureCode(DaemonSettingsError error) => error.Code switch
    {
        "hard-line-key" => $"hard-line-key:{error.Detail}",
        "top-level-key-in-settings" => $"top-level-key-in-settings:{error.Detail}",
        "store-only-key" => $"store-only-key:{error.Detail}",
        "invalid-setting-value" => $"invalid-setting-value:{error.Detail}",
        _ => error.Code,
    };

    public static DaemonSettingsHandoff BuildHandoff(
        DaemonSettingsState state,
        SealKeyStoreRead keyStore,
        DoctorFindingPlatform platform = DoctorFindingPlatform.Macos,
        WindowsRuntimeSelfIdentity? windowsSelf = null)
    {
        var mirrored = keyStore.MirroredPermaban;
        switch (state.Kind)
        {
            case DaemonSettingsStateKind.Absent:
                return DaemonSettingsHandoff.NoFile(mirrored);
            case DaemonSettingsStateKind.Unreadable:
                return DaemonSettingsHandoff.FailClosed("unreadable", mirrored);
            case DaemonSettingsStateKind.Invalid:
                return DaemonSettingsHandoff.FailClosed(HandoffFailureCode(state.Error!), mirrored);
            case DaemonSettingsStateKind.Valid:
            {
                var settings = state.Settings!;
                if (settings.Version != DaemonSettings.VersionV1 && settings.Version != DaemonSettings.VersionV2)
                {
                    return DaemonSettingsHandoff.FailClosed("unsupported-version", mirrored);
                }
                if (settings.DesktopApps is not null && settings.DesktopAlwaysAllow is not null)
                {
                    return DaemonSettingsHandoff.FailClosed("invalid-file", mirrored);
                }
                if (settings.Version == DaemonSettings.VersionV2 && settings.DesktopApps is not null)
                {
                    return DaemonSettingsHandoff.FailClosed("invalid-file", mirrored);
                }
                if (settings.Version == DaemonSettings.VersionV1
                    && (settings.DesktopAlwaysAllow is not null || settings.DesktopPermaban is not null
                        || settings.DesktopListsGeneration is not null || settings.DesktopListsSeal is not null
                        || settings.Settings.Count > 0))
                {
                    return DaemonSettingsHandoff.FailClosed("invalid-file", mirrored);
                }
                if (settings.Capabilities is not null
                    && (settings.Capabilities.Count == 0
                        || settings.Capabilities.Any(c => Capabilities.TierOf(c)?.OfferedInPane() != true)))
                {
                    return DaemonSettingsHandoff.FailClosed("capability-not-offered", mirrored);
                }
                if (settings.DesktopApps is not null
                    && (settings.DesktopApps.Count > DesktopIdentity.MaxDesktopApps
                        || DaemonSettingsParser.ValidateDesktopEntries(settings.DesktopApps, platform, windowsSelf).Any(s => s != DesktopEntryValidation.Valid)))
                {
                    return DaemonSettingsHandoff.FailClosed("invalid-bundle-id", mirrored);
                }
                if (settings.DesktopAlwaysAllow is not null)
                {
                    var ids = settings.DesktopAlwaysAllow.Select(e => e.Id).ToList();
                    if (settings.DesktopAlwaysAllow.Count > DesktopIdentity.MaxDesktopListEntries
                        || DaemonSettingsParser.ValidateDesktopEntries(ids, platform, windowsSelf).Any(s => s != DesktopEntryValidation.Valid)
                        || settings.DesktopAlwaysAllow.Any(e => !DesktopIdentity.IsValidDesktopTimestamp(e.Added)))
                    {
                        return DaemonSettingsHandoff.FailClosed("invalid-bundle-id", mirrored);
                    }
                    var badTeamId = platform == DoctorFindingPlatform.Windows
                        ? settings.DesktopAlwaysAllow.Any(e => e.TeamId is not null)
                        : settings.DesktopAlwaysAllow.Any(e =>
                            e.TeamId is not null
                                ? !DesktopIdentity.IsValidDesktopSignerTeamId(e.TeamId)
                                : e.Via is DesktopAllowVia.Prompt or DesktopAllowVia.Settings);
                    if (badTeamId)
                    {
                        return DaemonSettingsHandoff.FailClosed("invalid-entry", mirrored);
                    }
                }
                if (settings.DesktopPermaban is not null)
                {
                    var ids = settings.DesktopPermaban.Select(e => e.Id).ToList();
                    if (settings.DesktopPermaban.Count > DesktopIdentity.MaxDesktopListEntries
                        || DaemonSettingsParser.ValidateDesktopEntries(ids, platform, windowsSelf).Any(s => s != DesktopEntryValidation.Valid)
                        || settings.DesktopPermaban.Any(e => !DesktopIdentity.IsValidDesktopTimestamp(e.Added)))
                    {
                        return DaemonSettingsHandoff.FailClosed("invalid-bundle-id", mirrored);
                    }
                }
                var allowedIds = settings.AllowedDesktopIds;
                var bannedIds = settings.PermabannedDesktopIds;
                if (settings.DesktopApp is not null)
                {
                    if (!allowedIds.Any(id => DaemonSettingsParser.SameDesktopId(id, settings.DesktopApp, platform))
                        || bannedIds.Any(id => DaemonSettingsParser.SameDesktopId(id, settings.DesktopApp, platform)))
                    {
                        return DaemonSettingsHandoff.FailClosed("default-not-listed", mirrored);
                    }
                }
                if (settings.AxTreeApps is not null)
                {
                    if (DaemonSettingsParser.ValidateDesktopEntries(settings.AxTreeApps, platform, windowsSelf).Any(s => s != DesktopEntryValidation.Valid))
                    {
                        return DaemonSettingsHandoff.FailClosed("invalid-bundle-id", mirrored);
                    }
                    if (settings.AxTreeApps.Any(e => !allowedIds.Any(id => DaemonSettingsParser.SameDesktopId(id, e, platform))))
                    {
                        return DaemonSettingsHandoff.FailClosed("ax-tree-app-not-listed", mirrored);
                    }
                }

                var sanitized = settings.Clone();
                foreach (var id in settings.Settings.Keys.OrderBy(k => k, StringComparer.Ordinal))
                {
                    var spec = SettingsRegistry.BySettingId(id);
                    if (spec is null) return DaemonSettingsHandoff.FailClosed("unknown-key", mirrored);
                    if (spec.Status == SettingStatus.HardLine) return DaemonSettingsHandoff.FailClosed($"hard-line-key:{id}", mirrored);
                    if (spec.Status != SettingStatus.Settable) return DaemonSettingsHandoff.FailClosed("unknown-key", mirrored);
                    if (spec.FileKey is not null) return DaemonSettingsHandoff.FailClosed($"top-level-key-in-settings:{id}", mirrored);
                    if (spec.Env is null) return DaemonSettingsHandoff.FailClosed($"store-only-key:{id}", mirrored);
                    if (spec.Validator is null || spec.OnInvalid is null) return DaemonSettingsHandoff.FailClosed("unknown-key", mirrored);

                    var reason = SettingsValidators.ValidateTypedValue(spec.Validator, settings.Settings[id]);
                    if (reason is not null)
                    {
                        switch (spec.OnInvalid.Value)
                        {
                            case SettingOnInvalid.FailClosed:
                                return DaemonSettingsHandoff.FailClosed($"invalid-setting-value:{id}:{reason}", mirrored);
                            case SettingOnInvalid.Ignore:
                                sanitized.Settings.Remove(id);
                                sanitized.SettingDiagnostics.Add(new SettingDiagnostic(id, reason, SettingDiagnosticAction.Ignored));
                                break;
                            case SettingOnInvalid.Strictest:
                                var strict = SettingsValidators.StrictestSettingValue(spec);
                                if (strict is null)
                                {
                                    return DaemonSettingsHandoff.FailClosed($"invalid-setting-value:{id}:{reason}", mirrored);
                                }
                                sanitized.Settings[id] = strict;
                                sanitized.SettingDiagnostics.Add(new SettingDiagnostic(id, reason, SettingDiagnosticAction.Strictest));
                                break;
                        }
                    }
                }
                if (sanitized.Settings.TryGetValue("desktop.axEnhancedApps", out var enh)
                    && enh.Kind == SettingValueKind.StringList)
                {
                    var treeIds = sanitized.AxTreeApps ?? [];
                    if (enh.StringListValue!.Any(e =>
                        !allowedIds.Any(id => DaemonSettingsParser.SameDesktopId(id, e, platform))
                        || !treeIds.Any(id => DaemonSettingsParser.SameDesktopId(id, e, platform))))
                    {
                        return DaemonSettingsHandoff.FailClosed("ax-enhanced-app-not-listed", mirrored);
                    }
                }

                var seal = DesktopSealModel.VerifyDesktopListsSeal(sanitized, keyStore);
                return DaemonSettingsHandoff.Apply(sanitized, seal, mirrored);
            }
            default:
                return DaemonSettingsHandoff.FailClosed("unreadable", mirrored);
        }
    }

    private static List<string> FileSourceAllowIds(DaemonSettings settings)
    {
        if (settings.DesktopAlwaysAllow is not null)
        {
            return settings.DesktopAlwaysAllow
                .Where(e => !(e.Via == DesktopAllowVia.Migrated
                    && (DesktopHighReach.CategoryForMacos(e.Id) is not null
                        || DesktopHighReach.CategoryForWindows(e.Id) is not null)))
                .Select(e => e.Id)
                .ToList();
        }
        if (settings.DesktopApps is not null)
        {
            return settings.DesktopApps
                .Where(id => DesktopHighReach.CategoryForMacos(id) is null
                    && DesktopHighReach.CategoryForWindows(id) is null)
                .ToList();
        }
        return [];
    }

    private static List<(string Id, string TeamId)> FileSourceAllowTeams(DaemonSettings settings)
    {
        if (settings.DesktopAlwaysAllow is null) return [];
        var outList = new List<(string, string)>();
        foreach (var entry in settings.DesktopAlwaysAllow)
        {
            if (entry.Via == DesktopAllowVia.Migrated
                && (DesktopHighReach.CategoryForMacos(entry.Id) is not null
                    || DesktopHighReach.CategoryForWindows(entry.Id) is not null))
            {
                continue;
            }
            if (entry.TeamId is not null && DesktopIdentity.IsValidDesktopSignerTeamId(entry.TeamId))
            {
                outList.Add((entry.Id, entry.TeamId));
            }
        }
        return outList;
    }

    private static bool TryParseStrictWholeInt(string raw, out int value)
    {
        value = 0;
        var trimmed = raw.Trim();
        if (trimmed.Length == 0 || !trimmed.All(c => c >= '0' && c <= '9')) return false;
        return int.TryParse(trimmed, NumberStyles.None, CultureInfo.InvariantCulture, out value) && value >= 0;
    }

    public static bool IsInheritedValueEqualOrStricterThanDefault(SettingSpec spec, string rawEnvValue)
    {
        if (spec.EmptyWidens)
        {
            return SplitEnvDesktopList(rawEnvValue).Count > 0;
        }
        switch (spec.Widens.Kind)
        {
            case SettingWidensKind.Remove:
            {
                if (spec.DefaultValue.Kind != SettingDefaultKind.StringList) return false;
                var defaultList = spec.DefaultValue.StringListValue!;
                var items = SplitEnvDesktopList(rawEnvValue);
                if (defaultList.Count == 0) return items.Count > 0;
                if (items.Count == 0 || spec.Validator is null) return false;
                using var doc = JsonDocument.Parse(StrictJson.EncodeStringArray(items));
                if (!SettingsValidators.ValidateJsonValue(spec.Validator, doc.RootElement).IsValid) return false;
                var inheritedSet = new HashSet<string>(items, StringComparer.Ordinal);
                var defaultSet = new HashSet<string>(defaultList, StringComparer.Ordinal);
                var exceptions = new HashSet<string>(spec.WidensExceptions, StringComparer.Ordinal);
                foreach (var hook in defaultSet)
                {
                    if (!exceptions.Contains(hook) && !inheritedSet.Contains(hook)) return false;
                }
                foreach (var hook in inheritedSet)
                {
                    if (exceptions.Contains(hook) && !defaultSet.Contains(hook)) return false;
                }
                return true;
            }
            case SettingWidensKind.Up:
                return spec.DefaultValue.Kind == SettingDefaultKind.Int
                    && TryParseStrictWholeInt(rawEnvValue, out var upVal)
                    && upVal <= spec.DefaultValue.IntValue!.Value;
            case SettingWidensKind.Down:
                return spec.DefaultValue.Kind == SettingDefaultKind.Int
                    && TryParseStrictWholeInt(rawEnvValue, out var downVal)
                    && downVal >= spec.DefaultValue.IntValue!.Value;
            case SettingWidensKind.Order:
            {
                if (spec.DefaultValue.Kind != SettingDefaultKind.String) return false;
                var order = spec.Widens.OrderValues;
                var defIdx = IndexOfOrdinal(order, spec.DefaultValue.StringValue!);
                var rawIdx = IndexOfOrdinal(order, rawEnvValue.Trim());
                return defIdx >= 0 && rawIdx >= 0 && rawIdx <= defIdx;
            }
            case SettingWidensKind.BoolTrue:
            {
                var lower = rawEnvValue.Trim().ToLowerInvariant();
                return lower is "0" or "false";
            }
            case SettingWidensKind.BoolFalse:
            {
                var lower = rawEnvValue.Trim().ToLowerInvariant();
                return lower is "1" or "true";
            }
            default:
                return false;
        }
    }

    private static int IndexOfOrdinal(IReadOnlyList<string> list, string target)
    {
        for (var i = 0; i < list.Count; i++)
        {
            if (string.Equals(list[i], target, StringComparison.Ordinal)) return i;
        }
        return -1;
    }

    /// <summary>
    /// Scrub a Windows inherited environment for child process launch: drops
    /// `NODE_OPTIONS`, inherited operator credentials, spoofed source/teams, and secrets.
    /// </summary>
    public static Dictionary<string, string> ScrubWindowsChildEnv(
        IReadOnlyDictionary<string, string> inherited,
        IReadOnlySet<string>? extraAllowed = null)
    {
        var outEnv = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var (k, v) in inherited)
        {
            if (string.IsNullOrEmpty(v)) continue;
            if (StrippedInheritedUpper.Contains(k)) continue;
            if (!WindowsSystemAllowedUpper.Contains(k) && (extraAllowed is null || !extraAllowed.Contains(k)))
            {
                continue;
            }
            outEnv[k] = v;
        }
        return outEnv;
    }

    /// <summary>
    /// Returns true when <paramref name="rawEnvValue"/> parses as a non-empty list
    /// whose every capability is within <see cref="Capabilities.Defaults"/> (equal
    /// or stricter than the default set, never introducing a widening capability).
    /// </summary>
    public static bool IsInheritedCapabilitiesEqualOrStricterThanDefault(string rawEnvValue)
    {
        var items = SplitEnvDesktopList(rawEnvValue);
        if (items.Count == 0)
        {
            return false;
        }
        var defaults = new HashSet<string>(Capabilities.Defaults, StringComparer.Ordinal);
        foreach (var item in items)
        {
            if (!defaults.Contains(item))
            {
                return false;
            }
        }
        return true;
    }

    /// <summary>
    /// Apply a verified or fail-closed handoff onto <paramref name="inheritedEnvironment"/>.
    /// Per RFC 0028 section 12.2 Q7, <paramref name="includeSignerTeams"/> defaults to
    /// <c>false</c> on Windows so inherited <c>BROWX_DESKTOP_APPS_TEAMS</c> is stripped and
    /// Windows signer bindings stay unpopulated until the package-identity follow-up lands.
    /// Pass <c>includeSignerTeams: true</c> only when replaying macOS golden fixtures.
    /// </summary>
    public static Dictionary<string, string> ApplyHandoff(
        DaemonSettingsHandoff handoff,
        IReadOnlyDictionary<string, string> inheritedEnvironment,
        bool includeSignerTeams = false)
    {
        var outEnv = new Dictionary<string, string>(inheritedEnvironment, StringComparer.Ordinal);
        outEnv.Remove(DesktopAppsSourceEnvKey);
        outEnv.Remove(DesktopAppsTeamsEnvKey);

        var inheritedApps = SplitEnvDesktopList(inheritedEnvironment.GetValueOrDefault(DesktopAppsEnvKey));
        var inheritedBans = SplitEnvDesktopList(inheritedEnvironment.GetValueOrDefault(DesktopPermabanEnvKey));

        switch (handoff.Kind)
        {
            case DaemonSettingsHandoffKind.NoFile:
            {
                var bans = UnionDesktopLists(handoff.EffectiveMirroredPermaban, inheritedBans);
                if (bans.Count > 0)
                {
                    outEnv[DesktopPermabanEnvKey] = string.Join(",", bans);
                }
                break;
            }
            case DaemonSettingsHandoffKind.Apply:
            {
                var settings = handoff.Settings!;
                var seal = handoff.Seal!;
                if (settings.Capabilities is not null)
                {
                    outEnv[CapabilitiesEnvKey] = string.Join(",", settings.Capabilities);
                }
                var fileBans = settings.PermabannedDesktopIds;
                var effectiveBans = UnionDesktopLists(
                    UnionDesktopLists(fileBans, handoff.EffectiveMirroredPermaban),
                    inheritedBans);
                if (effectiveBans.Count == 0)
                {
                    outEnv.Remove(DesktopPermabanEnvKey);
                }
                else
                {
                    outEnv[DesktopPermabanEnvKey] = string.Join(",", effectiveBans);
                }
                var bannedKeys = new HashSet<string>(effectiveBans.Select(DesktopIdComparisonKey), StringComparer.Ordinal);
                var effectiveAxTreeKeys = new HashSet<string>(StringComparer.Ordinal);

                if (seal.AllowsFileDesktopAllows)
                {
                    var fileAllows = settings.AllowedDesktopIds.Where(id => !bannedKeys.Contains(DesktopIdComparisonKey(id))).ToList();
                    var sourceAllows = FileSourceAllowIds(settings).Where(id => !bannedKeys.Contains(DesktopIdComparisonKey(id))).ToList();
                    var unionApps = UnionDesktopLists(fileAllows, inheritedApps);
                    if (unionApps.Count == 0)
                    {
                        outEnv.Remove(DesktopAppsEnvKey);
                    }
                    else
                    {
                        outEnv[DesktopAppsEnvKey] = string.Join(",", unionApps);
                    }
                    if (sourceAllows.Count > 0)
                    {
                        outEnv[DesktopAppsSourceEnvKey] = string.Join(",", sourceAllows);
                    }
                    if (includeSignerTeams)
                    {
                        var teamPairs = FileSourceAllowTeams(settings)
                            .Where(p => !bannedKeys.Contains(DesktopIdComparisonKey(p.Id)))
                            .Select(p => $"{p.Id}={p.TeamId}")
                            .ToList();
                        if (teamPairs.Count > 0)
                        {
                            outEnv[DesktopAppsTeamsEnvKey] = string.Join(",", teamPairs);
                        }
                    }
                    if (settings.DesktopApp is not null && !bannedKeys.Contains(DesktopIdComparisonKey(settings.DesktopApp)))
                    {
                        outEnv[DesktopAppEnvKey] = settings.DesktopApp;
                    }
                    if (settings.AxTreeApps is not null)
                    {
                        var unionKeys = new HashSet<string>(unionApps.Select(DesktopIdComparisonKey), StringComparer.Ordinal);
                        var allowedTree = settings.AxTreeApps
                            .Where(id =>
                            {
                                var k = DesktopIdComparisonKey(id);
                                return unionKeys.Contains(k) && !bannedKeys.Contains(k);
                            })
                            .ToList();
                        effectiveAxTreeKeys = new HashSet<string>(allowedTree.Select(DesktopIdComparisonKey), StringComparer.Ordinal);
                        if (allowedTree.Count == 0)
                        {
                            outEnv.Remove(DesktopAxTreeAppsEnvKey);
                        }
                        else
                        {
                            outEnv[DesktopAxTreeAppsEnvKey] = string.Join(",", allowedTree);
                        }
                    }
                }

                foreach (var id in settings.Settings.Keys.OrderBy(k => k, StringComparer.Ordinal))
                {
                    var spec = SettingsRegistry.BySettingId(id);
                    if (spec is null || spec.Status != SettingStatus.Settable || spec.FileKey is not null || spec.Env is null)
                    {
                        continue;
                    }
                    // Never allow settings entries to clear or overwrite protected ban/source/team env vars.
                    if (spec.Env == DesktopPermabanEnvKey
                        || spec.Env == DesktopAppsSourceEnvKey
                        || spec.Env == DesktopAppsTeamsEnvKey)
                    {
                        continue;
                    }
                    var value = settings.Settings[id];
                    if (DesktopSealModel.SettingRequiresVerifiedSeal(spec, value) && seal.Kind != DesktopSealVerificationKind.Verified)
                    {
                        continue;
                    }
                    if (id == "desktop.axEnhancedApps")
                    {
                        if (seal.Kind != DesktopSealVerificationKind.Verified) continue;
                        if (value.Kind == SettingValueKind.StringList)
                        {
                            var allowedEnh = value.StringListValue!
                                .Where(e =>
                                {
                                    var k = DesktopIdComparisonKey(e);
                                    return effectiveAxTreeKeys.Contains(k) && !bannedKeys.Contains(k);
                                })
                                .ToList();
                            if (allowedEnh.Count == 0) outEnv.Remove(spec.Env);
                            else outEnv[spec.Env] = string.Join(",", allowedEnh);
                        }
                        continue;
                    }
                    var serialized = SettingsValidators.SerializeSettingValueForEnv(value);
                    if (serialized.Length == 0) outEnv.Remove(spec.Env);
                    else outEnv[spec.Env] = serialized;
                }

                // Re-assert effective ban union last so no settings entry can ever clear mirrored or inherited bans.
                if (effectiveBans.Count > 0)
                {
                    outEnv[DesktopPermabanEnvKey] = string.Join(",", effectiveBans);
                }
                break;
            }
            case DaemonSettingsHandoffKind.FailClosed:
            {
                if (!outEnv.TryGetValue(CapabilitiesEnvKey, out var rawInheritedCaps)
                    || !IsInheritedCapabilitiesEqualOrStricterThanDefault(rawInheritedCaps))
                {
                    outEnv[CapabilitiesEnvKey] = string.Join(",", Capabilities.Defaults);
                }
                outEnv.Remove(DesktopAppEnvKey);
                foreach (var spec in SettingsRegistry.WideningEnvSpecs)
                {
                    var env = spec.Env!;
                    if (env == CapabilitiesEnvKey || env == DesktopPermabanEnvKey) continue;
                    if (outEnv.TryGetValue(env, out var rawInherited)
                        && IsInheritedValueEqualOrStricterThanDefault(spec, rawInherited))
                    {
                        continue;
                    }
                    outEnv.Remove(env);
                }
                var effectiveBans = UnionDesktopLists(handoff.EffectiveMirroredPermaban, inheritedBans);
                if (effectiveBans.Count > 0)
                {
                    outEnv[DesktopPermabanEnvKey] = string.Join(",", effectiveBans);
                }
                break;
            }
        }
        return outEnv;
    }

    public static List<string> HandoffLogLines(
        DaemonSettingsHandoff handoff,
        string displayRelativePath = "Library/Application Support/Browxai/daemon-settings.json")
    {
        switch (handoff.Kind)
        {
            case DaemonSettingsHandoffKind.NoFile:
                return [];
            case DaemonSettingsHandoffKind.Apply:
            {
                var lines = new List<string>();
                if (handoff.Seal?.Kind == DesktopSealVerificationKind.Failed && handoff.Seal.FailureReason is not null)
                {
                    lines.Add(
                        $"the settings seal in ~/{displayRelativePath} failed ({handoff.Seal.FailureReason.Value.RawValue()}). "
                        + "File desktop app allows and widening settings were dropped; blocked apps still apply.");
                }
                foreach (var diag in handoff.Settings!.SettingDiagnostics)
                {
                    lines.Add(diag.Action == SettingDiagnosticAction.Ignored
                        ? $"setting-ignored {diag.Id} {diag.Code}"
                        : $"setting-strictest {diag.Id} {diag.Code}");
                }
                return lines;
            }
            case DaemonSettingsHandoffKind.FailClosed:
                return
                [
                    $"the settings file ~/{displayRelativePath} cannot be used ({handoff.FailClosedCode}). "
                    + "The daemon starts with the default capabilities and no desktop app until it is fixed.",
                ];
            default:
                return [];
        }
    }
}
