#nullable enable

using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.Json;

namespace Browxai.Core;

public enum DesktopAllowVia { Prompt, Settings, Migrated }

public static class DesktopAllowViaExtensions
{
    public static string RawValue(this DesktopAllowVia via) => via switch
    {
        DesktopAllowVia.Prompt => "prompt",
        DesktopAllowVia.Settings => "settings",
        DesktopAllowVia.Migrated => "migrated",
        _ => throw new ArgumentOutOfRangeException(nameof(via)),
    };

    public static DesktopAllowVia? Parse(string raw) => raw switch
    {
        "prompt" => DesktopAllowVia.Prompt,
        "settings" => DesktopAllowVia.Settings,
        "migrated" => DesktopAllowVia.Migrated,
        _ => null,
    };
}

public sealed record DesktopAlwaysAllowEntry(
    string Id,
    string Added,
    DesktopAllowVia Via,
    string? TeamId = null);

public sealed record DesktopPermabanEntry(string Id, string Added);

public sealed class DaemonSettings
{
    public const int VersionV1 = 1;
    public const int VersionV2 = 2;

    public int Version { get; set; } = VersionV1;
    public IReadOnlyList<string>? Capabilities { get; set; }
    public IReadOnlyList<string>? DesktopApps { get; set; }
    public string? DesktopApp { get; set; }
    public IReadOnlyList<string>? AxTreeApps { get; set; }
    public IReadOnlyList<DesktopAlwaysAllowEntry>? DesktopAlwaysAllow { get; set; }
    public IReadOnlyList<DesktopPermabanEntry>? DesktopPermaban { get; set; }
    public ulong? DesktopListsGeneration { get; set; }
    public string? DesktopListsSeal { get; set; }
    public Dictionary<string, SettingValue> Settings { get; set; } = new(StringComparer.Ordinal);
    public List<SettingDiagnostic> SettingDiagnostics { get; set; } = [];

    public IReadOnlyList<string> AllowedDesktopIds =>
        DesktopAlwaysAllow is not null
            ? DesktopAlwaysAllow.Select(e => e.Id).ToList()
            : DesktopApps ?? [];

    public IReadOnlyList<string> PermabannedDesktopIds =>
        DesktopPermaban is not null
            ? DesktopPermaban.Select(e => e.Id).ToList()
            : [];

    public DaemonSettings Clone() => new()
    {
        Version = Version,
        Capabilities = Capabilities?.ToList(),
        DesktopApps = DesktopApps?.ToList(),
        DesktopApp = DesktopApp,
        AxTreeApps = AxTreeApps?.ToList(),
        DesktopAlwaysAllow = DesktopAlwaysAllow?.ToList(),
        DesktopPermaban = DesktopPermaban?.ToList(),
        DesktopListsGeneration = DesktopListsGeneration,
        DesktopListsSeal = DesktopListsSeal,
        Settings = new Dictionary<string, SettingValue>(Settings, StringComparer.Ordinal),
        SettingDiagnostics = [.. SettingDiagnostics],
    };
}

public sealed record DaemonSettingsError(string Code, string? Detail = null)
{
    public static DaemonSettingsError InvalidJson => new("invalid-json");
    public static DaemonSettingsError RootNotObject => new("root-not-object");
    public static DaemonSettingsError UnknownKey(string key) => new("unknown-key", key);
    public static DaemonSettingsError UnsupportedVersion => new("unsupported-version");
    public static DaemonSettingsError WrongType(string key) => new("wrong-type", key);
    public static DaemonSettingsError EmptyCapabilities => new("empty-capabilities");
    public static DaemonSettingsError UnknownCapability(string c) => new("unknown-capability", c);
    public static DaemonSettingsError CapabilityNotOffered(string c) => new("capability-not-offered", c);
    public static DaemonSettingsError RetiredCapability(string c) => new("retired-capability", c);
    public static DaemonSettingsError DuplicateCapability(string c) => new("duplicate-capability", c);
    public static DaemonSettingsError InvalidBundleId(string id) => new("invalid-bundle-id", id);
    public static DaemonSettingsError DuplicateApp(string id) => new("duplicate-app", id);
    public static DaemonSettingsError SelfApp(string id) => new("self-app", id);
    public static DaemonSettingsError BuiltInBan(string id) => new("built-in-ban", id);
    public static DaemonSettingsError InvalidFile => new("invalid-file");
    public static DaemonSettingsError InvalidEntry(string k) => new("invalid-entry", k);
    public static DaemonSettingsError TooManyApps(int n) => new("too-many-apps", n.ToString());
    public static DaemonSettingsError DefaultNotListed(string id) => new("default-not-listed", id);
    public static DaemonSettingsError NoDefaultApp => new("no-default-app");
    public static DaemonSettingsError AxTreeAppNotListed(string id) => new("ax-tree-app-not-listed", id);
    public static DaemonSettingsError AxEnhancedAppNotListed(string id) => new("ax-enhanced-app-not-listed", id);
    public static DaemonSettingsError HardLineKey(string id) => new("hard-line-key", id);
    public static DaemonSettingsError TopLevelKeyInSettings(string id) => new("top-level-key-in-settings", id);
    public static DaemonSettingsError StoreOnlyKey(string id) => new("store-only-key", id);
    public static DaemonSettingsError InvalidSettingValue(string id, string reason) =>
        new("invalid-setting-value", $"{id}:{reason}");
}

public sealed record DaemonSettingsParseResult(DaemonSettings? Settings, DaemonSettingsError? Error)
{
    public bool IsSuccess => Error is null && Settings is not null;
    public static DaemonSettingsParseResult Ok(DaemonSettings settings) => new(settings, null);
    public static DaemonSettingsParseResult Fail(DaemonSettingsError error) => new(null, error);
}

public enum DesktopEntryValidation { Valid, NotBundleId, Duplicate, SelfApp, BuiltInBan }

/// <summary>Strict v1/v2 daemon-settings.json parser matching Swift <c>parseDaemonSettings</c>.</summary>
public static class DaemonSettingsParser
{
    private static readonly HashSet<string> V1Keys = new(StringComparer.Ordinal)
    {
        "version", "capabilities", "desktopApps", "desktopApp", "axTreeApps",
    };

    private static readonly HashSet<string> V2Keys = new(StringComparer.Ordinal)
    {
        "version", "capabilities", "desktopApps", "desktopApp", "axTreeApps",
        "desktopAlwaysAllow", "desktopPermaban", "desktopListsGeneration", "desktopListsSeal",
        "settings",
    };

    private static readonly HashSet<string> AlwaysAllowEntryKeys = new(StringComparer.Ordinal)
    {
        "id", "added", "via", "teamId",
    };

    private static readonly HashSet<string> PermabanEntryKeys = new(StringComparer.Ordinal)
    {
        "id", "added",
    };

    public static bool SameDesktopId(string a, string b, DoctorFindingPlatform platform = DoctorFindingPlatform.Macos)
    {
        if (platform == DoctorFindingPlatform.Windows)
        {
            var pa = OperatorChannelProtocol.TryParseWindowsDesktopIdentity(a);
            var pb = OperatorChannelProtocol.TryParseWindowsDesktopIdentity(b);
            if (pa is not null && pb is not null)
            {
                return string.Equals(pa.ComparisonKey, pb.ComparisonKey, StringComparison.Ordinal);
            }
            return false;
        }
        return DesktopIdentity.SameId(a, b);
    }

    public static IReadOnlyList<DesktopEntryValidation> ValidateDesktopEntries(
        IReadOnlyList<string> entries,
        DoctorFindingPlatform platform = DoctorFindingPlatform.Macos,
        WindowsRuntimeSelfIdentity? windowsSelf = null)
    {
        var seen = new List<string>();
        var result = new DesktopEntryValidation[entries.Count];
        for (var i = 0; i < entries.Count; i++)
        {
            var entry = entries[i];
            var singleErr = ValidateSingleDesktopId(entry, platform, windowsSelf);
            if (singleErr is not null)
            {
                result[i] = singleErr.Code switch
                {
                    "self-app" => DesktopEntryValidation.SelfApp,
                    "built-in-ban" => DesktopEntryValidation.BuiltInBan,
                    _ => DesktopEntryValidation.NotBundleId,
                };
                continue;
            }
            if (seen.Any(s => SameDesktopId(s, entry, platform)))
            {
                result[i] = DesktopEntryValidation.Duplicate;
                continue;
            }
            seen.Add(entry);
            result[i] = DesktopEntryValidation.Valid;
        }
        return result;
    }

    internal static DaemonSettingsError? ValidateSingleDesktopId(
        string id,
        DoctorFindingPlatform platform = DoctorFindingPlatform.Macos,
        WindowsRuntimeSelfIdentity? windowsSelf = null)
    {
        if (platform == DoctorFindingPlatform.Windows)
        {
            var parsed = OperatorChannelProtocol.TryParseWindowsDesktopIdentity(id);
            if (parsed is null) return DaemonSettingsError.InvalidBundleId(id);
            if (OperatorChannelProtocol.IsWindowsSelfApp(parsed.CanonicalFormatted, windowsSelf))
            {
                return DaemonSettingsError.SelfApp(id);
            }
            if (DesktopIdentity.MatchBuiltInPermaban(parsed.CanonicalFormatted, DoctorFindingPlatform.Windows) is not null)
            {
                return DaemonSettingsError.BuiltInBan(id);
            }
            return null;
        }

        if (!DesktopIdentity.IsValidBundleId(id)) return DaemonSettingsError.InvalidBundleId(id);
        var ban = DesktopIdentity.MatchBuiltInPermaban(id, platform);
        if (ban is not null)
        {
            return ban.IsSelf ? DaemonSettingsError.SelfApp(id) : DaemonSettingsError.BuiltInBan(id);
        }
        return null;
    }

    private static List<string>? TryGetStringList(JsonElement el)
    {
        if (el.ValueKind != JsonValueKind.Array) return null;
        var outList = new List<string>(el.GetArrayLength());
        foreach (var item in el.EnumerateArray())
        {
            if (item.ValueKind != JsonValueKind.String) return null;
            outList.Add(item.GetString()!);
        }
        return outList;
    }

    public static DaemonSettingsParseResult Parse(string text) =>
        Parse(System.Text.Encoding.UTF8.GetBytes(text), DoctorFindingPlatform.Macos, null);

    public static DaemonSettingsParseResult Parse(
        string text,
        DoctorFindingPlatform platform,
        WindowsRuntimeSelfIdentity? windowsSelf = null) =>
        Parse(System.Text.Encoding.UTF8.GetBytes(text), platform, windowsSelf);

    public static DaemonSettingsParseResult Parse(ReadOnlySpan<byte> utf8Bytes) =>
        Parse(utf8Bytes, DoctorFindingPlatform.Macos, null);

    public static DaemonSettingsParseResult Parse(
        ReadOnlySpan<byte> utf8Bytes,
        DoctorFindingPlatform platform,
        WindowsRuntimeSelfIdentity? windowsSelf = null)
    {
        using var doc = StrictJson.ParseStrict(utf8Bytes);
        if (doc is null) return DaemonSettingsParseResult.Fail(DaemonSettingsError.InvalidJson);
        var root = doc.RootElement;
        if (root.ValueKind != JsonValueKind.Object)
        {
            return DaemonSettingsParseResult.Fail(DaemonSettingsError.RootNotObject);
        }

        var props = new Dictionary<string, JsonElement>(StringComparer.Ordinal);
        foreach (var p in root.EnumerateObject())
        {
            props[p.Name] = p.Value;
        }

        var unknown = props.Keys.OrderBy(k => k, StringComparer.Ordinal).FirstOrDefault(k => !V2Keys.Contains(k));
        if (unknown is not null)
        {
            return DaemonSettingsParseResult.Fail(DaemonSettingsError.UnknownKey(unknown));
        }

        if (!props.TryGetValue("version", out var versionEl)
            || !StrictJson.TryGetSafeInt64(versionEl, out var versionLong)
            || (versionLong != DaemonSettings.VersionV1 && versionLong != DaemonSettings.VersionV2))
        {
            return DaemonSettingsParseResult.Fail(DaemonSettingsError.UnsupportedVersion);
        }
        var version = (int)versionLong;

        if (props.ContainsKey("desktopApps") && props.ContainsKey("desktopAlwaysAllow"))
        {
            return DaemonSettingsParseResult.Fail(DaemonSettingsError.InvalidFile);
        }
        if (version == DaemonSettings.VersionV1)
        {
            var v2Only = props.Keys.OrderBy(k => k, StringComparer.Ordinal).FirstOrDefault(k => !V1Keys.Contains(k));
            if (v2Only is not null)
            {
                return DaemonSettingsParseResult.Fail(DaemonSettingsError.UnknownKey(v2Only));
            }
        }
        else if (props.ContainsKey("desktopApps"))
        {
            return DaemonSettingsParseResult.Fail(DaemonSettingsError.InvalidFile);
        }

        var settings = new DaemonSettings { Version = version };

        if (props.TryGetValue("capabilities", out var capsEl))
        {
            var list = TryGetStringList(capsEl);
            if (list is null) return DaemonSettingsParseResult.Fail(DaemonSettingsError.WrongType("capabilities"));
            if (list.Count == 0) return DaemonSettingsParseResult.Fail(DaemonSettingsError.EmptyCapabilities);
            var seen = new HashSet<string>(StringComparer.Ordinal);
            foreach (var name in list)
            {
                if (Capabilities.IsRetired(name)) return DaemonSettingsParseResult.Fail(DaemonSettingsError.RetiredCapability(name));
                var tier = Capabilities.TierOf(name);
                if (tier is null) return DaemonSettingsParseResult.Fail(DaemonSettingsError.UnknownCapability(name));
                if (!tier.Value.OfferedInPane()) return DaemonSettingsParseResult.Fail(DaemonSettingsError.CapabilityNotOffered(name));
                if (!seen.Add(name)) return DaemonSettingsParseResult.Fail(DaemonSettingsError.DuplicateCapability(name));
            }
            settings.Capabilities = list;
        }

        if (version == DaemonSettings.VersionV1)
        {
            if (props.TryGetValue("desktopApps", out var appsEl))
            {
                var list = TryGetStringList(appsEl);
                if (list is null) return DaemonSettingsParseResult.Fail(DaemonSettingsError.WrongType("desktopApps"));
                var states = ValidateDesktopEntries(list, platform, windowsSelf);
                for (var i = 0; i < list.Count; i++)
                {
                    var err = states[i] switch
                    {
                        DesktopEntryValidation.Valid => null,
                        DesktopEntryValidation.NotBundleId => DaemonSettingsError.InvalidBundleId(list[i]),
                        DesktopEntryValidation.SelfApp => DaemonSettingsError.SelfApp(list[i]),
                        DesktopEntryValidation.BuiltInBan => DaemonSettingsError.BuiltInBan(list[i]),
                        DesktopEntryValidation.Duplicate => DaemonSettingsError.DuplicateApp(list[i]),
                        _ => DaemonSettingsError.InvalidBundleId(list[i]),
                    };
                    if (err is not null) return DaemonSettingsParseResult.Fail(err);
                }
                if (list.Count > DesktopIdentity.MaxDesktopApps)
                {
                    return DaemonSettingsParseResult.Fail(DaemonSettingsError.TooManyApps(list.Count));
                }
                settings.DesktopApps = list;
            }
        }
        else
        {
            if (props.TryGetValue("desktopAlwaysAllow", out var allowEl))
            {
                var (entries, err) = ParseAlwaysAllowList(allowEl, platform, windowsSelf);
                if (err is not null) return DaemonSettingsParseResult.Fail(err);
                settings.DesktopAlwaysAllow = entries;
            }
            if (props.TryGetValue("desktopPermaban", out var banEl))
            {
                var (entries, err) = ParsePermabanList(banEl, platform, windowsSelf);
                if (err is not null) return DaemonSettingsParseResult.Fail(err);
                settings.DesktopPermaban = entries;
            }
            if (props.TryGetValue("desktopListsGeneration", out var genEl))
            {
                if (genEl.ValueKind != JsonValueKind.Number)
                {
                    return DaemonSettingsParseResult.Fail(DaemonSettingsError.WrongType("desktopListsGeneration"));
                }
                if (!StrictJson.TryGetSafeInt64(genEl, out var genLong)
                    || genLong < 1
                    || (ulong)genLong > DesktopIdentity.MaxDesktopListsGeneration)
                {
                    return DaemonSettingsParseResult.Fail(DaemonSettingsError.InvalidEntry("desktopListsGeneration"));
                }
                settings.DesktopListsGeneration = (ulong)genLong;
            }
            if (props.TryGetValue("desktopListsSeal", out var sealEl))
            {
                if (sealEl.ValueKind != JsonValueKind.String)
                {
                    return DaemonSettingsParseResult.Fail(DaemonSettingsError.WrongType("desktopListsSeal"));
                }
                settings.DesktopListsSeal = sealEl.GetString();
            }
            if (props.TryGetValue("settings", out var settingsEl))
            {
                if (settingsEl.ValueKind != JsonValueKind.Object)
                {
                    return DaemonSettingsParseResult.Fail(DaemonSettingsError.WrongType("settings"));
                }
                var entries = settingsEl.EnumerateObject().OrderBy(p => p.Name, StringComparer.Ordinal).ToList();
                foreach (var prop in entries)
                {
                    var key = prop.Name;
                    var spec = SettingsRegistry.BySettingId(key);
                    if (spec is null) return DaemonSettingsParseResult.Fail(DaemonSettingsError.UnknownKey(key));
                    if (spec.Status == SettingStatus.HardLine) return DaemonSettingsParseResult.Fail(DaemonSettingsError.HardLineKey(key));
                    if (spec.Status != SettingStatus.Settable) return DaemonSettingsParseResult.Fail(DaemonSettingsError.UnknownKey(key));
                    if (spec.FileKey is not null) return DaemonSettingsParseResult.Fail(DaemonSettingsError.TopLevelKeyInSettings(key));
                    if (spec.Env is null) return DaemonSettingsParseResult.Fail(DaemonSettingsError.StoreOnlyKey(key));
                    if (spec.Validator is null || spec.OnInvalid is null) return DaemonSettingsParseResult.Fail(DaemonSettingsError.UnknownKey(key));

                    var res = SettingsValidators.ValidateJsonValue(spec.Validator, prop.Value);
                    if (res.IsValid)
                    {
                        settings.Settings[key] = res.Value!;
                    }
                    else
                    {
                        switch (spec.OnInvalid.Value)
                        {
                            case SettingOnInvalid.FailClosed:
                                return DaemonSettingsParseResult.Fail(DaemonSettingsError.InvalidSettingValue(key, res.ErrorCode!));
                            case SettingOnInvalid.Ignore:
                                settings.SettingDiagnostics.Add(new SettingDiagnostic(key, res.ErrorCode!, SettingDiagnosticAction.Ignored));
                                break;
                            case SettingOnInvalid.Strictest:
                                var strict = SettingsValidators.StrictestSettingValue(spec);
                                if (strict is null)
                                {
                                    return DaemonSettingsParseResult.Fail(DaemonSettingsError.InvalidSettingValue(key, res.ErrorCode!));
                                }
                                settings.Settings[key] = strict;
                                settings.SettingDiagnostics.Add(new SettingDiagnostic(key, res.ErrorCode!, SettingDiagnosticAction.Strictest));
                                break;
                        }
                    }
                }
            }
        }

        var allowedIds = settings.AllowedDesktopIds;
        var bannedIds = settings.PermabannedDesktopIds;

        if (props.TryGetValue("desktopApp", out var appEl))
        {
            if (appEl.ValueKind != JsonValueKind.String)
            {
                return DaemonSettingsParseResult.Fail(DaemonSettingsError.WrongType("desktopApp"));
            }
            var app = appEl.GetString()!;
            var idErr = ValidateSingleDesktopId(app, platform, windowsSelf);
            if (idErr is not null) return DaemonSettingsParseResult.Fail(idErr);
            if (!allowedIds.Any(id => SameDesktopId(id, app, platform))
                || bannedIds.Any(id => SameDesktopId(id, app, platform)))
            {
                return DaemonSettingsParseResult.Fail(DaemonSettingsError.DefaultNotListed(app));
            }
            settings.DesktopApp = app;
        }
        else if (version == DaemonSettings.VersionV1 && (settings.DesktopApps?.Count ?? 0) > 1)
        {
            return DaemonSettingsParseResult.Fail(DaemonSettingsError.NoDefaultApp);
        }

        if (props.TryGetValue("axTreeApps", out var treeEl))
        {
            var list = TryGetStringList(treeEl);
            if (list is null) return DaemonSettingsParseResult.Fail(DaemonSettingsError.WrongType("axTreeApps"));
            var states = ValidateDesktopEntries(list, platform, windowsSelf);
            for (var i = 0; i < list.Count; i++)
            {
                var err = states[i] switch
                {
                    DesktopEntryValidation.Valid => null,
                    DesktopEntryValidation.NotBundleId => DaemonSettingsError.InvalidBundleId(list[i]),
                    DesktopEntryValidation.SelfApp => DaemonSettingsError.SelfApp(list[i]),
                    DesktopEntryValidation.BuiltInBan => DaemonSettingsError.BuiltInBan(list[i]),
                    DesktopEntryValidation.Duplicate => DaemonSettingsError.DuplicateApp(list[i]),
                    _ => DaemonSettingsError.InvalidBundleId(list[i]),
                };
                if (err is not null) return DaemonSettingsParseResult.Fail(err);
            }
            foreach (var entry in list)
            {
                if (!allowedIds.Any(id => SameDesktopId(id, entry, platform)))
                {
                    return DaemonSettingsParseResult.Fail(DaemonSettingsError.AxTreeAppNotListed(entry));
                }
            }
            settings.AxTreeApps = list;
        }

        if (settings.Settings.TryGetValue("desktop.axEnhancedApps", out var enhVal)
            && enhVal.Kind == SettingValueKind.StringList)
        {
            var treeIds = settings.AxTreeApps ?? [];
            foreach (var entry in enhVal.StringListValue!)
            {
                if (!allowedIds.Any(id => SameDesktopId(id, entry, platform))
                    || !treeIds.Any(id => SameDesktopId(id, entry, platform)))
                {
                    return DaemonSettingsParseResult.Fail(DaemonSettingsError.AxEnhancedAppNotListed(entry));
                }
            }
        }

        return DaemonSettingsParseResult.Ok(settings);
    }

    private static (List<DesktopAlwaysAllowEntry>? Entries, DaemonSettingsError? Error) ParseAlwaysAllowList(
        JsonElement raw,
        DoctorFindingPlatform platform,
        WindowsRuntimeSelfIdentity? windowsSelf)
    {
        if (raw.ValueKind != JsonValueKind.Array)
        {
            return (null, DaemonSettingsError.WrongType("desktopAlwaysAllow"));
        }
        var len = raw.GetArrayLength();
        if (len > DesktopIdentity.MaxDesktopListEntries)
        {
            return (null, DaemonSettingsError.TooManyApps(len));
        }
        var outList = new List<DesktopAlwaysAllowEntry>(len);
        var seen = new List<string>();
        foreach (var item in raw.EnumerateArray())
        {
            if (item.ValueKind != JsonValueKind.Object)
            {
                return (null, DaemonSettingsError.WrongType("desktopAlwaysAllow"));
            }
            var obj = new Dictionary<string, JsonElement>(StringComparer.Ordinal);
            foreach (var p in item.EnumerateObject()) obj[p.Name] = p.Value;
            var unknown = obj.Keys.OrderBy(k => k, StringComparer.Ordinal).FirstOrDefault(k => !AlwaysAllowEntryKeys.Contains(k));
            if (unknown is not null) return (null, DaemonSettingsError.InvalidEntry(unknown));
            if (!obj.TryGetValue("id", out var idEl) || idEl.ValueKind != JsonValueKind.String)
            {
                return (null, DaemonSettingsError.InvalidEntry("id"));
            }
            var id = idEl.GetString()!;
            var idErr = ValidateSingleDesktopId(id, platform, windowsSelf);
            if (idErr is not null) return (null, idErr);
            if (seen.Any(s => SameDesktopId(s, id, platform)))
            {
                return (null, DaemonSettingsError.DuplicateApp(id));
            }
            if (!obj.TryGetValue("added", out var addedEl)
                || addedEl.ValueKind != JsonValueKind.String
                || !DesktopIdentity.IsValidDesktopTimestamp(addedEl.GetString()!))
            {
                return (null, DaemonSettingsError.InvalidEntry("added"));
            }
            if (!obj.TryGetValue("via", out var viaEl) || viaEl.ValueKind != JsonValueKind.String)
            {
                return (null, DaemonSettingsError.InvalidEntry("via"));
            }
            var via = DesktopAllowViaExtensions.Parse(viaEl.GetString()!);
            if (via is null) return (null, DaemonSettingsError.InvalidEntry("via"));

            string? teamId = null;
            if (obj.TryGetValue("teamId", out var teamEl))
            {
                if (platform == DoctorFindingPlatform.Windows)
                {
                    return (null, DaemonSettingsError.InvalidEntry("teamId"));
                }
                if (teamEl.ValueKind != JsonValueKind.String || !DesktopIdentity.IsValidDesktopSignerTeamId(teamEl.GetString()!))
                {
                    return (null, DaemonSettingsError.InvalidEntry("teamId"));
                }
                teamId = teamEl.GetString()!;
            }
            if (platform != DoctorFindingPlatform.Windows
                && (via == DesktopAllowVia.Prompt || via == DesktopAllowVia.Settings)
                && teamId is null)
            {
                return (null, DaemonSettingsError.InvalidEntry("teamId"));
            }
            seen.Add(id);
            outList.Add(new DesktopAlwaysAllowEntry(id, addedEl.GetString()!, via.Value, teamId));
        }
        return (outList, null);
    }

    private static (List<DesktopPermabanEntry>? Entries, DaemonSettingsError? Error) ParsePermabanList(
        JsonElement raw,
        DoctorFindingPlatform platform,
        WindowsRuntimeSelfIdentity? windowsSelf)
    {
        if (raw.ValueKind != JsonValueKind.Array)
        {
            return (null, DaemonSettingsError.WrongType("desktopPermaban"));
        }
        var len = raw.GetArrayLength();
        if (len > DesktopIdentity.MaxDesktopListEntries)
        {
            return (null, DaemonSettingsError.TooManyApps(len));
        }
        var outList = new List<DesktopPermabanEntry>(len);
        var seen = new List<string>();
        foreach (var item in raw.EnumerateArray())
        {
            if (item.ValueKind != JsonValueKind.Object)
            {
                return (null, DaemonSettingsError.WrongType("desktopPermaban"));
            }
            var obj = new Dictionary<string, JsonElement>(StringComparer.Ordinal);
            foreach (var p in item.EnumerateObject()) obj[p.Name] = p.Value;
            var unknown = obj.Keys.OrderBy(k => k, StringComparer.Ordinal).FirstOrDefault(k => !PermabanEntryKeys.Contains(k));
            if (unknown is not null) return (null, DaemonSettingsError.InvalidEntry(unknown));
            if (!obj.TryGetValue("id", out var idEl) || idEl.ValueKind != JsonValueKind.String)
            {
                return (null, DaemonSettingsError.InvalidEntry("id"));
            }
            var id = idEl.GetString()!;
            var idErr = ValidateSingleDesktopId(id, platform, windowsSelf);
            if (idErr is not null) return (null, idErr);
            if (seen.Any(s => SameDesktopId(s, id, platform)))
            {
                return (null, DaemonSettingsError.DuplicateApp(id));
            }
            if (!obj.TryGetValue("added", out var addedEl)
                || addedEl.ValueKind != JsonValueKind.String
                || !DesktopIdentity.IsValidDesktopTimestamp(addedEl.GetString()!))
            {
                return (null, DaemonSettingsError.InvalidEntry("added"));
            }
            seen.Add(id);
            outList.Add(new DesktopPermabanEntry(id, addedEl.GetString()!));
        }
        return (outList, null);
    }
}
