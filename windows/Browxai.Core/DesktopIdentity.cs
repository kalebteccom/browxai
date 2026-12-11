#nullable enable

using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;

namespace Browxai.Core;

/// <summary>Capability grouping and pane-offering tier (mirrors Swift CapabilityTier and capabilities.json).</summary>
public enum CapabilityTier
{
    Default,
    Standard,
    HighReach,
    HumanGate,
    NeedsSetup,
}

public static class CapabilityTierExtensions
{
    public static bool OfferedInPane(this CapabilityTier tier) => tier != CapabilityTier.NeedsSetup;
    public static bool TurningOnNeedsOwnerAuth(this CapabilityTier tier) => tier == CapabilityTier.HumanGate;
}

public sealed record CapabilityTierEntry(string Name, CapabilityTier Tier);

public static class Capabilities
{
    public static readonly IReadOnlyList<CapabilityTierEntry> TierTable =
    [
        new("read", CapabilityTier.Default),
        new("navigation", CapabilityTier.Default),
        new("action", CapabilityTier.Default),
        new("human", CapabilityTier.Default),
        new("eval", CapabilityTier.HighReach),
        new("byob-attach", CapabilityTier.HighReach),
        new("file-io", CapabilityTier.Standard),
        new("network-body", CapabilityTier.HighReach),
        new("clipboard", CapabilityTier.Standard),
        new("secrets", CapabilityTier.HighReach),
        new("extensions", CapabilityTier.HighReach),
        new("stealth", CapabilityTier.Standard),
        new("captcha", CapabilityTier.NeedsSetup),
        new("credentials", CapabilityTier.NeedsSetup),
        new("device-emulation", CapabilityTier.Standard),
        new("diagnostics", CapabilityTier.Standard),
        new("canvas", CapabilityTier.Standard),
        new("replay", CapabilityTier.Standard),
        new("native-device", CapabilityTier.HighReach),
        new("native-desktop", CapabilityTier.HighReach),
        new("native-secrets", CapabilityTier.NeedsSetup),
        new("self-approval", CapabilityTier.HumanGate),
        new("human-gate-override", CapabilityTier.HumanGate),
        new("operator-channel", CapabilityTier.NeedsSetup),
        new("live-view", CapabilityTier.NeedsSetup),
    ];

    public static readonly IReadOnlyList<string> Defaults = ["read", "navigation", "action", "human"];
    public static readonly IReadOnlyList<string> Retired = ["unstable"];

    private static readonly Dictionary<string, CapabilityTier> ByName =
        TierTable.ToDictionary(e => e.Name, e => e.Tier, StringComparer.Ordinal);

    private static readonly HashSet<string> RetiredSet = new(Retired, StringComparer.Ordinal);

    public static CapabilityTier? TierOf(string name) =>
        ByName.TryGetValue(name, out var tier) ? tier : null;

    public static bool IsRetired(string name) => RetiredSet.Contains(name);
    public static bool IsKnown(string name) => ByName.ContainsKey(name);
}

public sealed record BuiltInPermabanEntry(string Key, bool Family, bool IsSelf, string? Name);

public static class DesktopIdentity
{
    public const int MaxDesktopIdLength = 1024;
    public const int MaxDesktopApps = 64;
    public const int MaxDesktopListEntries = 256;
    public const ulong MaxDesktopListsGeneration = 9_007_199_254_740_991UL;
    public const string DesktopSignerApple = "apple";

    public static readonly IReadOnlyList<string> BrowxaiSelfBundleIds =
    [
        "com.kalebtec.browxai",
        "com.kalebtec.browxai.desktop-helper",
    ];

    public static readonly IReadOnlyList<BuiltInPermabanEntry> BuiltInPermabanMacos =
    [
        new("com.kalebtec.browxai", Family: true, IsSelf: true, Name: "Browxai"),
        new("com.apple.systempreferences", Family: false, IsSelf: false, Name: "System Settings"),
        new("com.apple.settings", Family: true, IsSelf: false, Name: "System Settings"),
        new("com.apple.preference", Family: true, IsSelf: false, Name: "System Settings"),
        new("com.apple.SecurityAgent", Family: false, IsSelf: false, Name: null),
        new("com.apple.LocalAuthentication.UIAgent", Family: false, IsSelf: false, Name: null),
        new("com.apple.UserNotificationCenter", Family: false, IsSelf: false, Name: null),
        new("com.apple.CoreServicesUIAgent", Family: false, IsSelf: false, Name: null),
        new("com.apple.loginwindow", Family: false, IsSelf: false, Name: null),
    ];

    public static readonly IReadOnlyList<BuiltInPermabanEntry> BuiltInPermabanWindows =
    [
        new("browxai-desktop-helper.exe", Family: false, IsSelf: true, Name: "Browxai"),
        new("consent.exe", Family: false, IsSelf: false, Name: null),
        new("CredentialUIBroker.exe", Family: false, IsSelf: false, Name: null),
        new("LogonUI.exe", Family: false, IsSelf: false, Name: null),
    ];

    public static readonly IReadOnlyList<BuiltInPermabanEntry> BuiltInPermabanLinux =
    [
        new("browxai-desktop-helper", Family: false, IsSelf: true, Name: "Browxai"),
        new("polkit-gnome-authentication-agent-1", Family: false, IsSelf: false, Name: null),
        new("polkit-kde-authentication-agent-1", Family: false, IsSelf: false, Name: null),
        new("lxpolkit", Family: false, IsSelf: false, Name: null),
        new("xdg-desktop-portal-gnome", Family: false, IsSelf: false, Name: null),
        new("xdg-desktop-portal-kde", Family: false, IsSelf: false, Name: null),
    ];

    public static bool SameId(string a, string b) =>
        string.Equals(a, b, StringComparison.OrdinalIgnoreCase);

    /// <summary>
    /// Strict macOS bundle id check matching TS desktop-identity.ts and Swift isValidBundleId:
    /// at least two dot-separated non-empty ASCII [A-Za-z0-9-] labels, max 1024 chars.
    /// </summary>
    public static bool IsValidBundleId(string raw)
    {
        if (string.IsNullOrEmpty(raw) || raw.Length > MaxDesktopIdLength)
        {
            return false;
        }
        var labels = raw.Split('.');
        if (labels.Length < 2)
        {
            return false;
        }
        foreach (var label in labels)
        {
            if (label.Length == 0)
            {
                return false;
            }
            foreach (var ch in label)
            {
                var ok = (ch >= '0' && ch <= '9')
                    || (ch >= 'A' && ch <= 'Z')
                    || (ch >= 'a' && ch <= 'z')
                    || ch == '-';
                if (!ok)
                {
                    return false;
                }
            }
        }
        return true;
    }

    /// <summary>Reduce a Windows identity (`path:...` or `aumid:...`) to its lowercase match key.</summary>
    public static string? WindowsIdentityMatchKey(string identity)
    {
        if (identity.StartsWith("path:", StringComparison.OrdinalIgnoreCase))
        {
            var rawPath = identity["path:".Length..];
            var lastSep = rawPath.LastIndexOfAny(['\\', '/']);
            var baseName = lastSep >= 0 ? rawPath[(lastSep + 1)..] : rawPath;
            return string.IsNullOrEmpty(baseName) ? null : baseName.ToLowerInvariant();
        }
        if (identity.StartsWith("aumid:", StringComparison.OrdinalIgnoreCase))
        {
            var rawAumid = identity["aumid:".Length..];
            var bang = rawAumid.IndexOf('!');
            var family = bang >= 0 ? rawAumid[..bang] : rawAumid;
            return string.IsNullOrEmpty(family) ? null : OperatorChannelProtocol.ToAsciiLower(family);
        }
        return null;
    }

    public static BuiltInPermabanEntry? MatchBuiltInPermaban(
        string keyOrIdentity,
        DoctorFindingPlatform platform = DoctorFindingPlatform.Macos)
    {
        var table = platform switch
        {
            DoctorFindingPlatform.Windows => BuiltInPermabanWindows,
            DoctorFindingPlatform.Linux => BuiltInPermabanLinux,
            _ => BuiltInPermabanMacos,
        };
        var matchKey = platform switch
        {
            DoctorFindingPlatform.Windows => WindowsIdentityMatchKey(keyOrIdentity) ?? keyOrIdentity.ToLowerInvariant(),
            DoctorFindingPlatform.Linux => LinuxIdentityMatchKey(keyOrIdentity) ?? keyOrIdentity.ToLowerInvariant(),
            _ => keyOrIdentity.ToLowerInvariant(),
        };
        foreach (var entry in table)
        {
            var root = entry.Key.ToLowerInvariant();
            if (matchKey == root || (entry.Family && matchKey.StartsWith(root + ".", StringComparison.Ordinal)))
            {
                return entry;
            }
        }
        return null;
    }

    private static string? LinuxIdentityMatchKey(string identity)
    {
        if (identity.StartsWith("exe:", StringComparison.OrdinalIgnoreCase))
        {
            var rawPath = identity["exe:".Length..];
            var lastSep = rawPath.LastIndexOf('/');
            var baseName = lastSep >= 0 ? rawPath[(lastSep + 1)..] : rawPath;
            return string.IsNullOrEmpty(baseName) ? null : baseName.ToLowerInvariant();
        }
        if (identity.StartsWith("desktop:", StringComparison.OrdinalIgnoreCase))
        {
            var stem = identity["desktop:".Length..];
            if (stem.EndsWith(".desktop", StringComparison.OrdinalIgnoreCase))
            {
                stem = stem[..^".desktop".Length];
            }
            return string.IsNullOrEmpty(stem) ? null : stem.ToLowerInvariant();
        }
        return null;
    }

    public static bool IsBuiltInPermabanned(string id, DoctorFindingPlatform platform = DoctorFindingPlatform.Macos) =>
        MatchBuiltInPermaban(id, platform) is not null;

    public static bool IsBrowxaiSelf(string id, DoctorFindingPlatform platform = DoctorFindingPlatform.Macos) =>
        MatchBuiltInPermaban(id, platform)?.IsSelf == true;

    public static bool IsAppleTeamId(string raw)
    {
        if (raw.Length != 10)
        {
            return false;
        }
        foreach (var ch in raw)
        {
            if (!((ch >= '0' && ch <= '9') || (ch >= 'A' && ch <= 'Z')))
            {
                return false;
            }
        }
        return true;
    }

    public static bool IsValidDesktopSignerTeamId(string raw) =>
        raw == DesktopSignerApple || IsAppleTeamId(raw);

    /// <summary>Strict UTC ISO-8601 timestamp check (`YYYY-MM-DDTHH:MM:SSZ`, ASCII only).</summary>
    public static bool IsValidDesktopTimestamp(string raw)
    {
        if (raw.Length != 20
            || raw[4] != '-'
            || raw[7] != '-'
            || raw[10] != 'T'
            || raw[13] != ':'
            || raw[16] != ':'
            || raw[19] != 'Z')
        {
            return false;
        }
        if (!TryParseAsciiDigits(raw, 0, 4, out var year)
            || !TryParseAsciiDigits(raw, 5, 2, out var month)
            || !TryParseAsciiDigits(raw, 8, 2, out var day)
            || !TryParseAsciiDigits(raw, 11, 2, out var hour)
            || !TryParseAsciiDigits(raw, 14, 2, out var minute)
            || !TryParseAsciiDigits(raw, 17, 2, out var second))
        {
            return false;
        }
        if (year < 1970 || month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59)
        {
            return false;
        }
        var maxDay = DateTime.DaysInMonth(year, month);
        return day >= 1 && day <= maxDay;
    }

    public static string FormatDesktopTimestamp(DateTimeOffset utc) =>
        utc.ToUniversalTime().ToString("yyyy-MM-dd'T'HH:mm:ss'Z'", CultureInfo.InvariantCulture);

    private static bool TryParseAsciiDigits(string raw, int start, int len, out int value)
    {
        value = 0;
        for (var i = start; i < start + len; i++)
        {
            var ch = raw[i];
            if (ch < '0' || ch > '9')
            {
                return false;
            }
            value = value * 10 + (ch - '0');
        }
        return true;
    }
}

/// <summary>
/// Built-in high-reach app lookup backed by generated <see cref="HighReachTables"/>
/// (emitted from <c>high-reach-macos.json</c> and <c>high-reach-windows.json</c> by
/// <c>scripts/gen-settings-registry.mjs</c>).
/// </summary>
public static class DesktopHighReach
{
    public static IReadOnlyList<HighReachCategoryRow> Macos => HighReachTables.Macos;

    public static IReadOnlyList<HighReachCategoryRow> Windows => HighReachTables.Windows;

    public static string? CategoryForMacos(string bundleId)
    {
        foreach (var row in HighReachTables.Macos)
        {
            if (row.Entries.Any(e => DesktopIdentity.SameId(e, bundleId)))
            {
                return row.Category;
            }
        }
        return null;
    }

    public static string? CategoryForWindows(string identityOrMatchKey)
    {
        var key = DesktopIdentity.WindowsIdentityMatchKey(identityOrMatchKey)
            ?? identityOrMatchKey.ToLowerInvariant();
        foreach (var row in HighReachTables.Windows)
        {
            if (row.Entries.Any(e => DesktopIdentity.SameId(e, key)))
            {
                return row.Category;
            }
        }
        return null;
    }
}
