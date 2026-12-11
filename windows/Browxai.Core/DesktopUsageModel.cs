#nullable enable

using System;
using System.Collections.Generic;
using System.Linq;
using System.Text;
using System.Text.Json;

namespace Browxai.Core;

public sealed record DesktopAppUsage(
    int Version,
    IReadOnlyDictionary<string, string> Apps)
{
    public static readonly DesktopAppUsage Empty =
        new(DesktopUsageModel.UsageVersion, new Dictionary<string, string>(StringComparer.Ordinal));
}

public enum DesktopUsageParseError
{
    InvalidJson,
    UnsupportedVersion,
    UnknownKeys,
    InvalidApps,
    TooManyEntries,
    InvalidEntry,
}

public static class DesktopUsageParseErrorExtensions
{
    public static string Code(this DesktopUsageParseError error) => error switch
    {
        DesktopUsageParseError.InvalidJson => "invalid-json",
        DesktopUsageParseError.UnsupportedVersion => "unsupported-version",
        DesktopUsageParseError.UnknownKeys => "unknown-keys",
        DesktopUsageParseError.InvalidApps => "invalid-apps",
        DesktopUsageParseError.TooManyEntries => "too-many-entries",
        DesktopUsageParseError.InvalidEntry => "invalid-entry",
        _ => "invalid-json",
    };
}

public sealed record DesktopUsageParseResult(DesktopAppUsage? Usage, DesktopUsageParseError? Error)
{
    public bool IsSuccess => Error is null && Usage is not null;

    public static DesktopUsageParseResult Ok(DesktopAppUsage usage) => new(usage, null);
    public static DesktopUsageParseResult Fail(DesktopUsageParseError error) => new(null, error);
}

/// <summary>
/// Pure unsealed last-used timestamp cache model for <c>desktop-app-usage.json</c>
/// (RFC 0025 §§3.1/3.5/8, RFC 0028 W3 S9). Stores ONLY canonical desktop app identities
/// mapped to ISO-8601 UTC timestamps (zero window titles, zero secrets, zero policy state),
/// bounded to 256 entries and 64 KiB.
/// </summary>
public static class DesktopUsageModel
{
    public const string FileName = "desktop-app-usage.json";
    public const string WindowsDisplayPath = "%LOCALAPPDATA%\\Browxai\\desktop-app-usage.json";
    public const int UsageVersion = 1;
    public const int MaxEntries = DesktopIdentity.MaxDesktopListEntries;
    public const int MaxBytes = 64 * 1024;
    public const double DefaultWriteIntervalSeconds = 60.0;

    private static readonly HashSet<string> AllowedKeys = new(StringComparer.Ordinal) { "version", "apps" };

    public static DesktopUsageParseResult Parse(
        string text,
        DoctorFindingPlatform platform = DoctorFindingPlatform.Windows,
        WindowsRuntimeSelfIdentity? windowsSelf = null) =>
        Parse(Encoding.UTF8.GetBytes(text), platform, windowsSelf);

    public static DesktopUsageParseResult Parse(
        ReadOnlySpan<byte> utf8Bytes,
        DoctorFindingPlatform platform = DoctorFindingPlatform.Windows,
        WindowsRuntimeSelfIdentity? windowsSelf = null)
    {
        if (utf8Bytes.Length == 0 || utf8Bytes.Length > MaxBytes)
        {
            return DesktopUsageParseResult.Fail(DesktopUsageParseError.InvalidJson);
        }
        using var doc = StrictJson.ParseStrict(utf8Bytes);
        if (doc is null || doc.RootElement.ValueKind != JsonValueKind.Object)
        {
            return DesktopUsageParseResult.Fail(DesktopUsageParseError.InvalidJson);
        }

        var props = new Dictionary<string, JsonElement>(StringComparer.Ordinal);
        foreach (var p in doc.RootElement.EnumerateObject())
        {
            if (!AllowedKeys.Contains(p.Name))
            {
                return DesktopUsageParseResult.Fail(DesktopUsageParseError.UnknownKeys);
            }
            props[p.Name] = p.Value;
        }

        if (!props.TryGetValue("version", out var versionEl)
            || !StrictJson.TryGetSafeInt64(versionEl, out var versionLong)
            || versionLong != UsageVersion)
        {
            return DesktopUsageParseResult.Fail(DesktopUsageParseError.UnsupportedVersion);
        }

        if (!props.TryGetValue("apps", out var appsEl) || appsEl.ValueKind != JsonValueKind.Object)
        {
            return DesktopUsageParseResult.Fail(DesktopUsageParseError.InvalidApps);
        }

        var apps = new Dictionary<string, string>(StringComparer.Ordinal);
        var count = 0;
        foreach (var p in appsEl.EnumerateObject())
        {
            count++;
            if (count > MaxEntries)
            {
                return DesktopUsageParseResult.Fail(DesktopUsageParseError.TooManyEntries);
            }
            if (p.Value.ValueKind != JsonValueKind.String)
            {
                return DesktopUsageParseResult.Fail(DesktopUsageParseError.InvalidEntry);
            }
            var stamp = p.Value.GetString()!;
            var canonicalKey = NormalizeUsageIdentity(p.Name, platform, windowsSelf);
            if (canonicalKey is null || !DesktopIdentity.IsValidDesktopTimestamp(stamp))
            {
                return DesktopUsageParseResult.Fail(DesktopUsageParseError.InvalidEntry);
            }
            if (!apps.TryGetValue(canonicalKey, out var existing) || string.CompareOrdinal(stamp, existing) > 0)
            {
                apps[canonicalKey] = stamp;
            }
        }

        return DesktopUsageParseResult.Ok(new DesktopAppUsage(UsageVersion, apps));
    }

    public static DesktopAppUsage? RecordUse(
        DesktopAppUsage? current,
        string appIdentity,
        DateTimeOffset utcTimestamp,
        DoctorFindingPlatform platform = DoctorFindingPlatform.Windows,
        WindowsRuntimeSelfIdentity? windowsSelf = null)
    {
        var canonicalKey = NormalizeUsageIdentity(appIdentity, platform, windowsSelf);
        if (canonicalKey is null)
        {
            return null;
        }
        var stamp = DesktopIdentity.FormatDesktopTimestamp(utcTimestamp);
        if (!DesktopIdentity.IsValidDesktopTimestamp(stamp))
        {
            return null;
        }

        var apps = current is not null
            ? new Dictionary<string, string>(current.Apps, StringComparer.Ordinal)
            : new Dictionary<string, string>(StringComparer.Ordinal);
        apps[canonicalKey] = stamp;

        if (apps.Count > MaxEntries)
        {
            var toDrop = apps
                .OrderBy(kv => kv.Value, StringComparer.Ordinal)
                .ThenBy(kv => kv.Key, StringComparer.Ordinal)
                .Take(apps.Count - MaxEntries)
                .Select(kv => kv.Key)
                .ToList();
            foreach (var dropKey in toDrop)
            {
                apps.Remove(dropKey);
            }
        }

        return new DesktopAppUsage(UsageVersion, apps);
    }

    public static byte[]? Encode(
        DesktopAppUsage usage,
        DoctorFindingPlatform platform = DoctorFindingPlatform.Windows,
        WindowsRuntimeSelfIdentity? windowsSelf = null)
    {
        if (usage.Version != UsageVersion || usage.Apps.Count > MaxEntries)
        {
            return null;
        }
        var sb = new StringBuilder();
        sb.Append("{\n  \"apps\": ");
        if (usage.Apps.Count == 0)
        {
            sb.Append("{},\n");
        }
        else
        {
            sb.Append("{\n");
            var sorted = usage.Apps.OrderBy(kv => kv.Key, StringComparer.Ordinal).ToList();
            for (var i = 0; i < sorted.Count; i++)
            {
                sb.Append("    ");
                sb.Append(StrictJson.EncodeStringLiteral(sorted[i].Key));
                sb.Append(": ");
                sb.Append(StrictJson.EncodeStringLiteral(sorted[i].Value));
                if (i + 1 < sorted.Count) sb.Append(',');
                sb.Append('\n');
            }
            sb.Append("  },\n");
        }
        sb.Append("  \"version\": 1\n}\n");

        var bytes = Encoding.UTF8.GetBytes(sb.ToString());
        if (bytes.Length > MaxBytes)
        {
            return null;
        }
        return Parse(bytes, platform, windowsSelf).IsSuccess ? bytes : null;
    }

    internal static string? NormalizeUsageIdentity(
        string rawId,
        DoctorFindingPlatform platform,
        WindowsRuntimeSelfIdentity? windowsSelf)
    {
        if (string.IsNullOrEmpty(rawId)
            || rawId.Length > DesktopIdentity.MaxDesktopIdLength
            || OperatorChannelProtocol.HasAsciiControlChar(rawId)
            || !string.Equals(rawId.Trim(), rawId, StringComparison.Ordinal))
        {
            return null;
        }
        if (platform == DoctorFindingPlatform.Windows)
        {
            var parsed = OperatorChannelProtocol.TryParseWindowsDesktopIdentity(rawId);
            if (parsed is null) return null;
            if (OperatorChannelProtocol.IsWindowsBuiltInPermabanned(parsed.CanonicalFormatted, windowsSelf))
            {
                return null;
            }
            return parsed.CanonicalFormatted.ToLowerInvariant();
        }
        if (!DesktopIdentity.IsValidBundleId(rawId) || DesktopIdentity.IsBuiltInPermabanned(rawId, platform))
        {
            return null;
        }
        return rawId.ToLowerInvariant();
    }
}

public sealed class DesktopUsageWriteCoalescer
{
    private readonly TimeSpan _minInterval;
    private readonly DoctorFindingPlatform _platform;
    private readonly WindowsRuntimeSelfIdentity? _windowsSelf;
    private readonly Dictionary<string, DateTimeOffset> _lastFlushByApp = new(StringComparer.Ordinal);

    public DesktopAppUsage Usage { get; private set; }

    public DesktopUsageWriteCoalescer(
        DesktopAppUsage? initial = null,
        TimeSpan? minInterval = null,
        DoctorFindingPlatform platform = DoctorFindingPlatform.Windows,
        WindowsRuntimeSelfIdentity? windowsSelf = null)
    {
        Usage = initial ?? DesktopAppUsage.Empty;
        _minInterval = minInterval ?? TimeSpan.FromSeconds(DesktopUsageModel.DefaultWriteIntervalSeconds);
        _platform = platform;
        _windowsSelf = windowsSelf;
    }

    public bool RecordAndShouldFlush(string appIdentity, DateTimeOffset utcNow)
    {
        var updated = DesktopUsageModel.RecordUse(Usage, appIdentity, utcNow, _platform, _windowsSelf);
        if (updated is null)
        {
            return false;
        }
        Usage = updated;
        var key = DesktopUsageModel.NormalizeUsageIdentity(appIdentity, _platform, _windowsSelf);
        if (key is null)
        {
            return false;
        }
        if (_lastFlushByApp.TryGetValue(key, out var lastFlush))
        {
            var elapsed = utcNow - lastFlush;
            if (elapsed >= TimeSpan.Zero && elapsed < _minInterval)
            {
                return false;
            }
        }
        _lastFlushByApp[key] = utcNow;
        if (_lastFlushByApp.Count > DesktopUsageModel.MaxEntries)
        {
            foreach (var stale in _lastFlushByApp.Keys.Where(k => !Usage.Apps.ContainsKey(k)).ToList())
            {
                _lastFlushByApp.Remove(stale);
            }
        }
        return true;
    }
}
