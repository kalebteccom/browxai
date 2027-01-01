#nullable enable

using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Text.Json;

namespace Browxai.Core;

public enum SettingValueKind { Bool, Int, String, StringList, OriginMap, Viewport }

/// <summary>A validated typed JSON value stored under `"settings"` in a version 2 settings file.</summary>
public sealed class SettingValue : IEquatable<SettingValue>
{
    public SettingValueKind Kind { get; }
    public bool BoolValue { get; }
    public int IntValue { get; }
    public string? StringValue { get; }
    public IReadOnlyList<string>? StringListValue { get; }
    public IReadOnlyDictionary<string, IReadOnlyList<string>>? OriginMapValue { get; }
    public int ViewportWidth { get; }
    public int ViewportHeight { get; }

    private SettingValue(
        SettingValueKind kind,
        bool boolValue = false,
        int intValue = 0,
        string? stringValue = null,
        IReadOnlyList<string>? stringListValue = null,
        IReadOnlyDictionary<string, IReadOnlyList<string>>? originMapValue = null,
        int viewportWidth = 0,
        int viewportHeight = 0)
    {
        Kind = kind;
        BoolValue = boolValue;
        IntValue = intValue;
        StringValue = stringValue;
        StringListValue = stringListValue;
        OriginMapValue = originMapValue;
        ViewportWidth = viewportWidth;
        ViewportHeight = viewportHeight;
    }

    public static SettingValue FromBool(bool value) => new(SettingValueKind.Bool, boolValue: value);
    public static SettingValue FromInt(int value) => new(SettingValueKind.Int, intValue: value);
    public static SettingValue FromString(string value) => new(SettingValueKind.String, stringValue: value);
    public static SettingValue FromStringList(IReadOnlyList<string> values) =>
        new(SettingValueKind.StringList, stringListValue: values);
    public static SettingValue FromOriginMap(IReadOnlyDictionary<string, IReadOnlyList<string>> map) =>
        new(SettingValueKind.OriginMap, originMapValue: map);
    public static SettingValue FromViewport(int width, int height) =>
        new(SettingValueKind.Viewport, viewportWidth: width, viewportHeight: height);

    public bool Equals(SettingValue? other)
    {
        if (other is null || Kind != other.Kind)
        {
            return false;
        }
        return Kind switch
        {
            SettingValueKind.Bool => BoolValue == other.BoolValue,
            SettingValueKind.Int => IntValue == other.IntValue,
            SettingValueKind.String => string.Equals(StringValue, other.StringValue, StringComparison.Ordinal),
            SettingValueKind.StringList => StringListValue!.SequenceEqual(other.StringListValue!, StringComparer.Ordinal),
            SettingValueKind.Viewport => ViewportWidth == other.ViewportWidth && ViewportHeight == other.ViewportHeight,
            SettingValueKind.OriginMap => OriginMapsEqual(OriginMapValue!, other.OriginMapValue!),
            _ => false,
        };
    }

    private static bool OriginMapsEqual(
        IReadOnlyDictionary<string, IReadOnlyList<string>> a,
        IReadOnlyDictionary<string, IReadOnlyList<string>> b)
    {
        if (a.Count != b.Count)
        {
            return false;
        }
        foreach (var (k, v) in a)
        {
            if (!b.TryGetValue(k, out var bv) || !v.SequenceEqual(bv, StringComparer.Ordinal))
            {
                return false;
            }
        }
        return true;
    }

    public override bool Equals(object? obj) => obj is SettingValue sv && Equals(sv);

    public override int GetHashCode() => Kind switch
    {
        SettingValueKind.Bool => HashCode.Combine(Kind, BoolValue),
        SettingValueKind.Int => HashCode.Combine(Kind, IntValue),
        SettingValueKind.String => HashCode.Combine(Kind, StringValue),
        SettingValueKind.Viewport => HashCode.Combine(Kind, ViewportWidth, ViewportHeight),
        _ => (int)Kind,
    };
}

public sealed record SettingValidationResult(SettingValue? Value, string? ErrorCode)
{
    public bool IsValid => ErrorCode is null && Value is not null;
    public static SettingValidationResult Valid(SettingValue value) => new(value, null);
    public static SettingValidationResult Invalid(string code) => new(null, code);
}

public enum SettingDiagnosticAction { Ignored, Strictest }

public sealed record SettingDiagnostic(string Id, string Code, SettingDiagnosticAction Action);

/// <summary>
/// Implements the closed set of 37 named validators from <c>src/settings/settings-validators.ts</c>
/// and <c>macos/launcher/status-settings-validator-model.swift</c> with identical acceptance rules,
/// refusal codes, length/item caps, and env serialization.
/// </summary>
public static class SettingsValidators
{
    public const int MaxSettingStringLength = 4096;
    public const int MaxNpmPackageNameLength = 214;
    public const int MaxSettingListItems = 64;
    public const long MaxSafeSettingInt = 9_007_199_254_740_991L;

    /// <summary>
    /// Validate a single npm package name using <see cref="IsValidNpmPackageName"/>,
    /// returning <c>null</c> when valid or <c>"invalid-npm-package-name"</c> when invalid.
    /// </summary>
    public static string? ValidateNpmPackageName(string? value)
        => !string.IsNullOrEmpty(value) && IsValidNpmPackageName(value)
            ? null
            : "invalid-npm-package-name";

    private static readonly HashSet<string> HardLineCapabilities = new(StringComparer.Ordinal)
    {
        "operator-channel",
        "live-view",
    };

    private static readonly HashSet<string> SettableCapabilities = new(
        Capabilities.TierTable.Select(e => e.Name).Where(n => !HardLineCapabilities.Contains(n)),
        StringComparer.Ordinal);

    private static readonly HashSet<string> AllConfirmHooks = new(StringComparer.Ordinal)
    {
        "navigate_off_allowlist",
        "file_download",
        "file_upload",
        "byob_action",
        "native_device_app",
        "native_desktop_app",
        "native_secret_type",
    };

    private static readonly HashSet<string> ImplementedEngines = new(StringComparer.Ordinal)
    {
        "chromium", "firefox", "webkit", "android", "safari",
        "ios-app", "android-app", "electron", "macos-app", "windows-app", "linux-app",
    };

    private static readonly HashSet<string> IosTargets = new(StringComparer.Ordinal) { "simulator", "device" };
    private static readonly HashSet<string> CaptchaProviders = new(StringComparer.Ordinal) { "2captcha", "capmonster" };
    private static readonly HashSet<string> CredentialsProviders = new(StringComparer.Ordinal)
    {
        "oathtool", "1password", "bitwarden", "lastpass", "none",
    };
    private static readonly HashSet<string> ChromiumSandboxModes = new(StringComparer.Ordinal) { "auto", "on", "off" };
    private static readonly HashSet<string> ToolListModes = new(StringComparer.Ordinal) { "all", "enabled" };
    private static readonly HashSet<string> ToolProfiles = new(StringComparer.Ordinal) { "full", "core", "agy-compact" };
    private static readonly HashSet<string> CapabilityGatedSchemes = new(StringComparer.Ordinal)
    {
        "file", "javascript", "chrome-extension", "moz-extension",
    };
    private static readonly HashSet<string> AttachLoopbackHosts = new(StringComparer.Ordinal)
    {
        "127.0.0.1", "localhost", "::1", "[::1]",
    };
    private static readonly HashSet<string> CaptchaLoopbackHosts = new(StringComparer.Ordinal)
    {
        "127.0.0.1", "[::1]", "::1", "localhost",
    };
    private static readonly HashSet<string> SpecialSchemes = new(StringComparer.Ordinal)
    {
        "http", "https", "ws", "wss", "ftp",
    };

    public static bool HasControlOrBidiChar(string s)
    {
        foreach (var ch in s)
        {
            var c = (int)ch;
            if (c <= 0x1F || c == 0x7F || (c >= 0x80 && c <= 0x9F))
            {
                return true;
            }
            if (c == 0x2028 || c == 0x2029)
            {
                return true;
            }
            if (c == 0x061C || c == 0x200E || c == 0x200F
                || (c >= 0x202A && c <= 0x202E)
                || (c >= 0x2066 && c <= 0x2069))
            {
                return true;
            }
            if ((c >= 0x200B && c <= 0x200D) || c == 0xFEFF)
            {
                return true;
            }
        }
        return false;
    }

    private static bool IsTrimmedNonEmpty(string s) =>
        s.Length > 0
        && s.Length <= MaxSettingStringLength
        && s.Trim() == s
        && !HasControlOrBidiChar(s);

    private static bool IsLowerAlpha(char c) => c >= 'a' && c <= 'z';
    private static bool IsUpperAlpha(char c) => c >= 'A' && c <= 'Z';
    private static bool IsAsciiAlpha(char c) => IsLowerAlpha(c) || IsUpperAlpha(c);
    private static bool IsAsciiDigit(char c) => c >= '0' && c <= '9';
    private static bool IsAsciiHex(char c) =>
        IsAsciiDigit(c) || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');

    private static bool IsValidSchemeName(string s)
    {
        if (s.Length == 0 || !IsLowerAlpha(s[0]))
        {
            return false;
        }
        for (var i = 1; i < s.Length; i++)
        {
            var c = s[i];
            if (!(IsLowerAlpha(c) || IsAsciiDigit(c) || c == '+' || c == '.' || c == '-'))
            {
                return false;
            }
        }
        return true;
    }

    public static bool IsValidUrlScheme(string s)
    {
        if (s.Length == 0 || !IsAsciiAlpha(s[0]))
        {
            return false;
        }
        for (var i = 1; i < s.Length; i++)
        {
            var c = s[i];
            if (!(IsAsciiAlpha(c) || IsAsciiDigit(c) || c == '+' || c == '.' || c == '-'))
            {
                return false;
            }
        }
        return true;
    }

    private static bool IsValidAndroidPackageName(string s)
    {
        var parts = s.Split('.');
        if (parts.Length < 2 || parts[0].Length == 0 || !IsAsciiAlpha(parts[0][0]))
        {
            return false;
        }
        foreach (var part in parts)
        {
            if (part.Length == 0)
            {
                return false;
            }
            foreach (var c in part)
            {
                if (!(IsAsciiAlpha(c) || IsAsciiDigit(c) || c == '_'))
                {
                    return false;
                }
            }
        }
        return true;
    }

    private static bool IsEmulatorSerial(string s)
    {
        if (!s.StartsWith("emulator-", StringComparison.Ordinal))
        {
            return false;
        }
        var suffix = s["emulator-".Length..];
        return suffix.Length > 0 && suffix.All(IsAsciiDigit);
    }

    private static bool IsValidSecretName(string s)
    {
        if (s.Length == 0 || !IsUpperAlpha(s[0]))
        {
            return false;
        }
        for (var i = 1; i < s.Length; i++)
        {
            var c = s[i];
            if (!(IsUpperAlpha(c) || IsAsciiDigit(c) || c == '_'))
            {
                return false;
            }
        }
        return true;
    }

    private static bool IsValidNpmNameSegment(ReadOnlySpan<char> s)
    {
        if (s.Length == 0)
        {
            return false;
        }
        var f = s[0];
        if (!(IsLowerAlpha(f) || IsAsciiDigit(f) || f == '-' || f == '~'))
        {
            return false;
        }
        for (var i = 1; i < s.Length; i++)
        {
            var c = s[i];
            if (!(IsLowerAlpha(c) || IsAsciiDigit(c) || c == '-' || c == '.' || c == '_' || c == '~'))
            {
                return false;
            }
        }
        return true;
    }

    public static bool IsValidNpmPackageName(string s)
    {
        if (s.Length == 0 || s.Length > MaxNpmPackageNameLength)
        {
            return false;
        }
        var span = s.AsSpan();
        if (span[0] == '@')
        {
            var rest = span[1..];
            var slash = rest.IndexOf('/');
            if (slash < 0)
            {
                return false;
            }
            var scope = rest[..slash];
            var name = rest[(slash + 1)..];
            if (name.IndexOf('/') >= 0)
            {
                return false;
            }
            return IsValidNpmNameSegment(scope) && IsValidNpmNameSegment(name);
        }
        return IsValidNpmNameSegment(span);
    }

    private static bool IsValidCredentialAccount(string s)
    {
        if (s.Length == 0 || s.Length > 128)
        {
            return false;
        }
        if (!(IsAsciiAlpha(s[0]) || IsAsciiDigit(s[0])))
        {
            return false;
        }
        for (var i = 1; i < s.Length; i++)
        {
            var c = s[i];
            var ok = IsAsciiAlpha(c) || IsAsciiDigit(c)
                || c == ' ' || c == '.' || c == '_' || c == '@'
                || c == '+' || c == ':' || c == '/' || c == '-';
            if (!ok)
            {
                return false;
            }
        }
        return true;
    }

    private sealed record ParsedUrl(
        string Scheme,
        string? Host,
        bool HasUserinfo,
        string Path,
        bool HasQuery,
        bool HasFragment);

    private static ParsedUrl? ParseStrictSettingUrl(string raw)
    {
        if (!IsTrimmedNonEmpty(raw) || raw.Any(char.IsWhiteSpace))
        {
            return null;
        }
        var colonIdx = raw.IndexOf(':');
        if (colonIdx <= 0)
        {
            return null;
        }
        var schemeRaw = raw[..colonIdx];
        if (!IsValidUrlScheme(schemeRaw))
        {
            return null;
        }
        var scheme = schemeRaw.ToLowerInvariant();
        var hasSlashes = raw.Length > colonIdx + 2 && raw[colonIdx + 1] == '/' && raw[colonIdx + 2] == '/';

        if (SpecialSchemes.Contains(scheme) && !hasSlashes)
        {
            return null;
        }

        if (!hasSlashes)
        {
            var restNoAuth = raw[(colonIdx + 1)..];
            var qIdx = restNoAuth.IndexOf('?');
            var hIdx = restNoAuth.IndexOf('#');
            var pathEnd = restNoAuth.Length;
            if (qIdx >= 0 && qIdx < pathEnd) pathEnd = qIdx;
            if (hIdx >= 0 && hIdx < pathEnd) pathEnd = hIdx;
            return new ParsedUrl(
                scheme,
                Host: null,
                HasUserinfo: false,
                Path: restNoAuth[..pathEnd],
                HasQuery: qIdx >= 0,
                HasFragment: hIdx >= 0);
        }

        var rest = raw[(colonIdx + 3)..];
        var hashIdx = rest.IndexOf('#');
        var hasFragment = hashIdx >= 0;
        if (hasFragment)
        {
            rest = rest[..hashIdx];
        }
        var queryIdx = rest.IndexOf('?');
        var hasQuery = queryIdx >= 0;
        if (hasQuery)
        {
            rest = rest[..queryIdx];
        }

        var slashIdx = rest.IndexOf('/');
        string authority;
        string path;
        if (slashIdx >= 0)
        {
            authority = rest[..slashIdx];
            path = rest[slashIdx..];
        }
        else
        {
            authority = rest;
            path = "";
        }

        var hasUserinfo = false;
        string hostPort;
        var atIdx = authority.LastIndexOf('@');
        if (atIdx >= 0)
        {
            hasUserinfo = true;
            hostPort = authority[(atIdx + 1)..];
        }
        else
        {
            hostPort = authority;
        }

        if (hostPort.Length == 0 || hostPort.Contains('@') || hostPort.Contains('\\'))
        {
            return null;
        }

        string host;
        if (hostPort.StartsWith('['))
        {
            var closeBracket = hostPort.IndexOf(']');
            if (closeBracket <= 1)
            {
                return null;
            }
            host = hostPort[..(closeBracket + 1)].ToLowerInvariant();
            var afterBracket = hostPort[(closeBracket + 1)..];
            if (afterBracket.Length > 0)
            {
                if (!afterBracket.StartsWith(':') || !IsValidPort(afterBracket[1..]))
                {
                    return null;
                }
            }
        }
        else
        {
            var portColon = hostPort.LastIndexOf(':');
            if (portColon >= 0)
            {
                var portStr = hostPort[(portColon + 1)..];
                if (!IsValidPort(portStr))
                {
                    return null;
                }
                host = hostPort[..portColon].ToLowerInvariant();
            }
            else
            {
                host = hostPort.ToLowerInvariant();
            }
        }

        if (string.IsNullOrEmpty(host))
        {
            return null;
        }
        foreach (var c in host)
        {
            if (char.IsWhiteSpace(c) || c == '/' || c == '\\' || c == '?' || c == '#')
            {
                return null;
            }
        }

        return new ParsedUrl(scheme, host, hasUserinfo, path, hasQuery, hasFragment);
    }

    private static bool IsValidPort(string portStr)
    {
        if (portStr.Length == 0 || portStr.Length > 5 || !portStr.All(IsAsciiDigit))
        {
            return false;
        }
        return int.TryParse(portStr, NumberStyles.None, CultureInfo.InvariantCulture, out var p)
            && p >= 0 && p <= 65535;
    }

    private static bool IsIosLoopbackHost(string hostname)
    {
        var h = hostname.ToLowerInvariant();
        if (h.StartsWith('[')) h = h[1..];
        if (h.EndsWith(']')) h = h[..^1];
        if (h == "localhost" || h.EndsWith(".localhost", StringComparison.Ordinal)) return true;
        if (h == "::1" || h == "::" || h == "0.0.0.0") return true;
        if (h.StartsWith("127.", StringComparison.Ordinal)) return true;
        if (h.StartsWith("::ffff:", StringComparison.Ordinal))
        {
            var tail = h["::ffff:".Length..];
            if (tail.StartsWith("127.", StringComparison.Ordinal) || tail == "0.0.0.0" || tail == "0:0")
            {
                return true;
            }
            if (tail.StartsWith("7f", StringComparison.Ordinal)
                && tail.Length >= 5
                && tail[4] == ':'
                && IsAsciiHex(tail[2])
                && IsAsciiHex(tail[3]))
            {
                return true;
            }
        }
        return false;
    }

    private static bool IsValidScopeOrigin(string raw)
    {
        if (!IsTrimmedNonEmpty(raw) || raw.Contains(',') || raw.Contains('|') || raw.Contains('*'))
        {
            return false;
        }
        var sep = raw.IndexOf("://", StringComparison.Ordinal);
        var hasScheme = sep > 0 && IsValidUrlScheme(raw[..sep]);
        if (!hasScheme)
        {
            foreach (var ch in raw)
            {
                if (ch == '/' || ch == '?' || ch == '#' || ch == '@' || ch == '\\' || char.IsWhiteSpace(ch))
                {
                    return false;
                }
            }
        }
        var candidate = hasScheme ? raw : $"https://{raw}";
        var parsed = ParseStrictSettingUrl(candidate);
        if (parsed is null || parsed.HasUserinfo || parsed.HasQuery || parsed.HasFragment)
        {
            return false;
        }
        var pathOk = parsed.Path.Length == 0 || parsed.Path == "/";
        return pathOk && !string.IsNullOrEmpty(parsed.Host);
    }

    private static List<string> NormalizePosixSegments(IEnumerable<string> rawSegs)
    {
        var outSegs = new List<string>();
        foreach (var seg in rawSegs)
        {
            if (seg.Length == 0 || seg == ".") continue;
            if (seg == "..")
            {
                if (outSegs.Count > 0) outSegs.RemoveAt(outSegs.Count - 1);
                continue;
            }
            outSegs.Add(seg);
        }
        return outSegs;
    }

    private static List<string> StripMacosVolumeAlias(List<string> lower)
    {
        var cur = lower;
        if (cur.Count >= 3 && cur[0] == "volumes"
            && (cur[2] == "users" || cur[2] == "home"
                || (cur.Count >= 5 && cur[2] == "system" && cur[3] == "volumes" && cur[4] == "data")))
        {
            cur = cur.Skip(2).ToList();
        }
        if (cur.Count >= 3 && cur[0] == "system" && cur[1] == "volumes" && cur[2] == "data")
        {
            cur = cur.Skip(3).ToList();
        }
        return cur;
    }

    private static bool IsAppSupportRelative(IReadOnlyList<string> rel)
    {
        if (rel.Count == 0) return false;
        if (rel[0] == "library")
        {
            if (rel.Count == 1) return true;
            if (rel.Count == 2) return rel[1] == "application support";
            return rel[1] == "application support" && rel[2] == "browxai";
        }
        // Windows equivalents: AppData/Local/Browxai and AppData/Roaming/browxai
        if (rel[0] == "appdata")
        {
            if (rel.Count == 1) return true;
            if (rel.Count == 2) return rel[1] == "local" || rel[1] == "roaming";
            return (rel[1] == "local" || rel[1] == "roaming") && rel[2] == "browxai";
        }
        return false;
    }

    private static string? CheckNormalizedDirSegments(List<string> rawLower)
    {
        var lower = StripMacosVolumeAlias(rawLower);
        if (lower.Count == 0) return "path-too-broad";
        if ((lower[0] == "users" || lower[0] == "home") && lower.Count <= 2) return "path-too-broad";
        if (lower[0] == "root" && lower.Count == 1) return "path-too-broad";
        if (lower.Count == 2 && lower[0] == "var" && lower[1] == "root") return "path-too-broad";
        if (lower.Count == 3 && lower[0] == "private" && lower[1] == "var" && lower[2] == "root")
        {
            return "path-too-broad";
        }
        if ((lower[0] == "users" || lower[0] == "home") && lower.Count >= 3)
        {
            if (IsAppSupportRelative(lower.Skip(2).ToList())) return "path-app-support";
        }
        if (lower[0] == "root" && lower.Count >= 2)
        {
            if (IsAppSupportRelative(lower.Skip(1).ToList())) return "path-app-support";
        }
        if (lower.Count >= 3 && lower[0] == "var" && lower[1] == "root")
        {
            if (IsAppSupportRelative(lower.Skip(2).ToList())) return "path-app-support";
        }
        if (lower.Count >= 4 && lower[0] == "private" && lower[1] == "var" && lower[2] == "root")
        {
            if (IsAppSupportRelative(lower.Skip(3).ToList())) return "path-app-support";
        }
        return null;
    }

    private static bool IsWindowsDriveAbsolute(string v) =>
        v.Length >= 3 && IsAsciiAlpha(v[0]) && v[1] == ':' && (v[2] == '\\' || v[2] == '/');

    private static SettingValidationResult ValidatePathValue(JsonElement raw, string mode)
    {
        if (raw.ValueKind != JsonValueKind.String) return SettingValidationResult.Invalid("invalid-path");
        var v = raw.GetString()!;
        if (v.Length > MaxSettingStringLength) return SettingValidationResult.Invalid("string-too-long");
        if (!IsTrimmedNonEmpty(v)) return SettingValidationResult.Invalid("invalid-path");

        if (mode == "absolute")
        {
            if (v.StartsWith('/'))
            {
                var segs = NormalizePosixSegments(v[1..].Split('/'));
                if (segs.Count == 0) return SettingValidationResult.Invalid("path-too-broad");
                if ("/" + string.Join("/", segs) != v) return SettingValidationResult.Invalid("path-not-normalized");
                return SettingValidationResult.Valid(SettingValue.FromString(v));
            }
            if (IsWindowsDriveAbsolute(v))
            {
                var drive = v[..2];
                var segs = NormalizePosixSegments(v[3..].Split(['\\', '/']));
                if (segs.Count == 0) return SettingValidationResult.Invalid("path-too-broad");
                var canonical = drive + "\\" + string.Join("\\", segs);
                if (canonical != v) return SettingValidationResult.Invalid("path-not-normalized");
                return SettingValidationResult.Valid(SettingValue.FromString(v));
            }
            return SettingValidationResult.Invalid("path-not-absolute");
        }

        // Workspace or profile dir path.
        if (IsWindowsDriveAbsolute(v))
        {
            var drive = v[..2];
            var segs = NormalizePosixSegments(v[3..].Split(['\\', '/']));
            var err = CheckNormalizedDirSegments(segs.Select(s => s.ToLowerInvariant()).ToList());
            if (err is not null) return SettingValidationResult.Invalid(err);
            return SettingValidationResult.Valid(SettingValue.FromString(drive + "\\" + string.Join("\\", segs)));
        }

        List<string> rawSegs;
        string cleanReturnPath;
        var escapesTilde = false;

        if (v == "~")
        {
            rawSegs = ["Users", "__home__"];
            cleanReturnPath = "~";
        }
        else if (v.StartsWith("~/", StringComparison.Ordinal))
        {
            var relRaw = v[2..].Split('/');
            rawSegs = ["Users", "__home__", .. relRaw];
            var relClean = new List<string>();
            foreach (var seg in relRaw)
            {
                if (seg.Length == 0 || seg == ".") continue;
                if (seg == "..")
                {
                    if (relClean.Count == 0)
                    {
                        escapesTilde = true;
                        break;
                    }
                    relClean.RemoveAt(relClean.Count - 1);
                }
                else
                {
                    relClean.Add(seg);
                }
            }
            cleanReturnPath = "~/" + string.Join("/", relClean);
        }
        else if (v.StartsWith('/'))
        {
            rawSegs = v[1..].Split('/').ToList();
            var normSegs = NormalizePosixSegments(rawSegs);
            cleanReturnPath = "/" + string.Join("/", normSegs);
        }
        else
        {
            return SettingValidationResult.Invalid("path-not-absolute");
        }

        var normLower = NormalizePosixSegments(rawSegs).Select(s => s.ToLowerInvariant()).ToList();
        var lexicalErr = CheckNormalizedDirSegments(normLower);
        if (lexicalErr is not null) return SettingValidationResult.Invalid(lexicalErr);
        if (escapesTilde) return SettingValidationResult.Invalid("path-not-normalized");
        return SettingValidationResult.Valid(SettingValue.FromString(cleanReturnPath));
    }

    private static SettingValidationResult ValidateStringArray(
        JsonElement raw,
        Func<string, string?> itemCheck,
        bool nonEmpty = false,
        bool caseInsensitiveUnique = false,
        int maxItems = MaxSettingListItems)
    {
        if (raw.ValueKind != JsonValueKind.Array) return SettingValidationResult.Invalid("not-a-list");
        var len = raw.GetArrayLength();
        if (nonEmpty && len == 0) return SettingValidationResult.Invalid("empty-list");
        if (len > maxItems) return SettingValidationResult.Invalid("too-many-items");
        var outList = new List<string>(len);
        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var item in raw.EnumerateArray())
        {
            if (item.ValueKind != JsonValueKind.String) return SettingValidationResult.Invalid("item-not-string");
            var s = item.GetString()!;
            if (s.Length > MaxSettingStringLength) return SettingValidationResult.Invalid("string-too-long");
            var err = itemCheck(s);
            if (err is not null) return SettingValidationResult.Invalid(err);
            var key = caseInsensitiveUnique ? s.ToLowerInvariant() : s;
            if (!seen.Add(key)) return SettingValidationResult.Invalid("duplicate-item");
            outList.Add(s);
        }
        return SettingValidationResult.Valid(SettingValue.FromStringList(outList));
    }

    private static string? CheckBundleIdValidatorItem(string item)
    {
        if (item.Length > DesktopIdentity.MaxDesktopIdLength) return "string-too-long";
        if (!DesktopIdentity.IsValidBundleId(item)) return "invalid-bundle-id";
        var ban = DesktopIdentity.MatchBuiltInPermaban(item, DoctorFindingPlatform.Macos);
        if (ban is not null) return ban.IsSelf ? "self-bundle-id" : "built-in-ban";
        return null;
    }

    private static SettingValidationResult ValidateUrlValue(JsonElement raw, string mode)
    {
        if (raw.ValueKind != JsonValueKind.String) return SettingValidationResult.Invalid("invalid-url");
        var v = raw.GetString()!;
        if (v.Length > MaxSettingStringLength) return SettingValidationResult.Invalid("string-too-long");
        var parsed = ParseStrictSettingUrl(v);
        if (parsed is null) return SettingValidationResult.Invalid("invalid-url");
        if (mode == "absolute") return SettingValidationResult.Valid(SettingValue.FromString(v));
        if (parsed.HasUserinfo) return SettingValidationResult.Invalid("url-userinfo-not-allowed");
        var host = parsed.Host ?? "";
        return mode switch
        {
            "loopback" => parsed.Scheme is "http" or "https" or "ws" or "wss"
                ? (AttachLoopbackHosts.Contains(host)
                    ? SettingValidationResult.Valid(SettingValue.FromString(v))
                    : SettingValidationResult.Invalid("non-loopback-host"))
                : SettingValidationResult.Invalid("invalid-scheme"),
            "non-loopback-http" => parsed.Scheme is "http" or "https"
                ? (IsIosLoopbackHost(host)
                    ? SettingValidationResult.Invalid("loopback-host")
                    : SettingValidationResult.Valid(SettingValue.FromString(v)))
                : SettingValidationResult.Invalid("invalid-scheme"),
            "https-or-loopback" => parsed.Scheme == "https"
                || (parsed.Scheme == "http" && CaptchaLoopbackHosts.Contains(host))
                ? SettingValidationResult.Valid(SettingValue.FromString(v))
                : SettingValidationResult.Invalid("https-required"),
            _ => SettingValidationResult.Invalid("invalid-url"),
        };
    }

    private static SettingValidationResult ValidateEnumValue(JsonElement raw, HashSet<string> allowed, string code)
    {
        if (raw.ValueKind != JsonValueKind.String) return SettingValidationResult.Invalid(code);
        var v = raw.GetString()!;
        if (v.Length > MaxSettingStringLength) return SettingValidationResult.Invalid("string-too-long");
        return allowed.Contains(v)
            ? SettingValidationResult.Valid(SettingValue.FromString(v))
            : SettingValidationResult.Invalid(code);
    }

    private static SettingValidationResult ValidateViewportValue(JsonElement raw)
    {
        if (raw.ValueKind != JsonValueKind.Object) return SettingValidationResult.Invalid("not-an-object");
        var count = 0;
        var hasW = false;
        var hasH = false;
        long w = 0;
        long h = 0;
        foreach (var prop in raw.EnumerateObject())
        {
            count++;
            if (prop.Name == "width" && StrictJson.TryGetSafeInt64(prop.Value, out w)) hasW = true;
            else if (prop.Name == "height" && StrictJson.TryGetSafeInt64(prop.Value, out h)) hasH = true;
        }
        if (count != 2 || !hasW || !hasH || w <= 0 || h <= 0 || w > int.MaxValue || h > int.MaxValue)
        {
            return SettingValidationResult.Invalid("invalid-viewport");
        }
        return SettingValidationResult.Valid(SettingValue.FromViewport((int)w, (int)h));
    }

    private static SettingValidationResult ValidateCredentialOriginsMapValue(JsonElement raw)
    {
        if (raw.ValueKind != JsonValueKind.Object) return SettingValidationResult.Invalid("not-an-object");
        var props = raw.EnumerateObject().OrderBy(p => p.Name, StringComparer.Ordinal).ToList();
        if (props.Count > MaxSettingListItems) return SettingValidationResult.Invalid("too-many-items");
        var outMap = new Dictionary<string, IReadOnlyList<string>>(StringComparer.Ordinal);
        foreach (var prop in props)
        {
            var account = prop.Name;
            if (account.Length > MaxSettingStringLength) return SettingValidationResult.Invalid("string-too-long");
            if (!IsValidCredentialAccount(account) || account.Contains(',') || account.Contains('='))
            {
                return SettingValidationResult.Invalid("invalid-account");
            }
            var res = ValidateStringArray(
                prop.Value,
                entry => IsValidScopeOrigin(entry) ? null : "invalid-scope-origin",
                nonEmpty: true);
            if (!res.IsValid) return res;
            outMap[account] = res.Value!.StringListValue!;
        }
        return SettingValidationResult.Valid(SettingValue.FromOriginMap(outMap));
    }

    public static SettingValidationResult ValidateJsonValue(string validator, JsonElement raw)
    {
        switch (validator)
        {
            case "capability-list":
                return ValidateStringArray(
                    raw,
                    item => SettableCapabilities.Contains(item) ? null : "invalid-capability",
                    nonEmpty: true);
            case "confirm-hook-list":
                return ValidateStringArray(
                    raw,
                    item => AllConfirmHooks.Contains(item) ? null : "invalid-confirm-hook",
                    nonEmpty: true);
            case "origin-list":
                return ValidateStringArray(raw, item =>
                {
                    if (!IsTrimmedNonEmpty(item) || item.Contains(',')) return "invalid-origin";
                    var parsed = ParseStrictSettingUrl(item);
                    if (parsed is null || string.IsNullOrEmpty(parsed.Host)) return "invalid-origin";
                    if (parsed.HasUserinfo) return "url-userinfo-not-allowed";
                    var sep = item.IndexOf("://", StringComparison.Ordinal);
                    if (sep < 0) return "invalid-origin";
                    var rest = item[(sep + 3)..];
                    if (rest.Contains('/') || rest.Contains('?') || rest.Contains('#')) return "invalid-origin";
                    if (parsed.HasQuery || parsed.HasFragment || (parsed.Path.Length > 0 && parsed.Path != "/"))
                    {
                        return "invalid-origin";
                    }
                    return null;
                });
            case "navigate-extra-scheme-list":
                return ValidateStringArray(raw, item =>
                {
                    if (!IsValidSchemeName(item)) return "invalid-scheme";
                    return CapabilityGatedSchemes.Contains(item) ? "capability-gated-scheme" : null;
                });
            case "bool-flag":
            case "bool-01":
            case "bool-one":
                if (raw.ValueKind is JsonValueKind.True or JsonValueKind.False)
                {
                    return SettingValidationResult.Valid(SettingValue.FromBool(raw.GetBoolean()));
                }
                return SettingValidationResult.Invalid("not-a-boolean");
            case "chromium-sandbox":
                return ValidateEnumValue(raw, ChromiumSandboxModes, "invalid-chromium-sandbox");
            case "engine-kind":
                return ValidateEnumValue(raw, ImplementedEngines, "invalid-engine");
            case "chromium-channel":
            {
                if (raw.ValueKind != JsonValueKind.String) return SettingValidationResult.Invalid("invalid-channel");
                var v = raw.GetString()!;
                if (v.Length > MaxSettingStringLength) return SettingValidationResult.Invalid("string-too-long");
                return IsTrimmedNonEmpty(v) && !v.Any(char.IsWhiteSpace)
                    ? SettingValidationResult.Valid(SettingValue.FromString(v))
                    : SettingValidationResult.Invalid("invalid-channel");
            }
            case "firefox-channel":
            {
                if (raw.ValueKind != JsonValueKind.String) return SettingValidationResult.Invalid("invalid-firefox-channel");
                var v = raw.GetString()!;
                if (v.Length > MaxSettingStringLength) return SettingValidationResult.Invalid("string-too-long");
                return v == "moz-firefox"
                    ? SettingValidationResult.Valid(SettingValue.FromString(v))
                    : SettingValidationResult.Invalid("invalid-firefox-channel");
            }
            case "tool-list-mode":
                return ValidateEnumValue(raw, ToolListModes, "invalid-tool-list");
            case "tool-profile":
                return ValidateEnumValue(raw, ToolProfiles, "invalid-tool-profile");
            case "action-timeout-ms":
                if (StrictJson.TryGetSafeInt64(raw, out var timeout) && timeout >= 1 && timeout <= 3_600_000)
                {
                    return SettingValidationResult.Valid(SettingValue.FromInt((int)timeout));
                }
                return SettingValidationResult.Invalid("invalid-action-timeout");
            case "viewport":
                return ValidateViewportValue(raw);
            case "non-negative-int":
                if (StrictJson.TryGetSafeInt64(raw, out var nn) && nn >= 0 && nn <= int.MaxValue)
                {
                    return SettingValidationResult.Valid(SettingValue.FromInt((int)nn));
                }
                return SettingValidationResult.Invalid("invalid-non-negative-int");
            case "positive-int":
                if (StrictJson.TryGetSafeInt64(raw, out var pos) && pos >= 1 && pos <= int.MaxValue)
                {
                    return SettingValidationResult.Valid(SettingValue.FromInt((int)pos));
                }
                return SettingValidationResult.Invalid("invalid-positive-int");
            case "non-empty-string":
            {
                if (raw.ValueKind != JsonValueKind.String) return SettingValidationResult.Invalid("empty-string");
                var v = raw.GetString()!;
                if (v.Length > MaxSettingStringLength) return SettingValidationResult.Invalid("string-too-long");
                return IsTrimmedNonEmpty(v)
                    ? SettingValidationResult.Valid(SettingValue.FromString(v))
                    : SettingValidationResult.Invalid("empty-string");
            }
            case "non-empty-string-list":
                return ValidateStringArray(raw, s =>
                    IsTrimmedNonEmpty(s) && !s.Contains(',') ? null : "invalid-list-item");
            case "npm-package-name-list":
                return ValidateStringArray(raw, s =>
                    IsValidNpmPackageName(s) ? null : "invalid-npm-package-name");
            case "absolute-path":
                return ValidatePathValue(raw, "absolute");
            case "workspace-path":
            case "profile-dir-path":
                return ValidatePathValue(raw, "dir");
            case "loopback-url":
                return ValidateUrlValue(raw, "loopback");
            case "non-loopback-http-url":
                return ValidateUrlValue(raw, "non-loopback-http");
            case "https-or-loopback-url":
                return ValidateUrlValue(raw, "https-or-loopback");
            case "absolute-url":
                return ValidateUrlValue(raw, "absolute");
            case "macos-bundle-id":
            {
                if (raw.ValueKind != JsonValueKind.String) return SettingValidationResult.Invalid("invalid-bundle-id");
                var v = raw.GetString()!;
                var err = CheckBundleIdValidatorItem(v);
                return err is not null
                    ? SettingValidationResult.Invalid(err)
                    : SettingValidationResult.Valid(SettingValue.FromString(v));
            }
            case "macos-bundle-id-list":
                return ValidateStringArray(
                    raw,
                    CheckBundleIdValidatorItem,
                    caseInsensitiveUnique: true,
                    maxItems: DesktopIdentity.MaxDesktopListEntries);
            case "ios-target":
                return ValidateEnumValue(raw, IosTargets, "invalid-ios-target");
            case "device-scheme-list":
                return ValidateStringArray(raw, s => IsValidSchemeName(s) ? null : "invalid-scheme");
            case "android-physical-serial-list":
                return ValidateStringArray(raw, s =>
                {
                    if (!IsTrimmedNonEmpty(s) || s.Contains(',')) return "invalid-serial";
                    return IsEmulatorSerial(s) ? "emulator-serial-not-allowed" : null;
                });
            case "android-package-name":
            {
                if (raw.ValueKind != JsonValueKind.String) return SettingValidationResult.Invalid("invalid-android-package");
                var v = raw.GetString()!;
                if (v.Length > MaxSettingStringLength) return SettingValidationResult.Invalid("string-too-long");
                return IsValidAndroidPackageName(v)
                    ? SettingValidationResult.Valid(SettingValue.FromString(v))
                    : SettingValidationResult.Invalid("invalid-android-package");
            }
            case "credentials-provider":
                return ValidateEnumValue(raw, CredentialsProviders, "invalid-credentials-provider");
            case "credential-origins-map":
                return ValidateCredentialOriginsMapValue(raw);
            case "captcha-provider":
                return ValidateEnumValue(raw, CaptchaProviders, "invalid-captcha-provider");
            case "secret-name-list":
                return ValidateStringArray(raw, s => IsValidSecretName(s) ? null : "invalid-secret-name");
            default:
                return SettingValidationResult.Invalid("unknown-validator");
        }
    }

    public static string? ValidateTypedValue(string validator, SettingValue value) =>
        ValidateAndNormalizeTypedValue(validator, value).ErrorCode;

    /// <summary>
    /// Validate a typed value and return it in the form the settings file stores. A directory
    /// path, for one, comes back without repeated or trailing separators.
    /// </summary>
    public static SettingValidationResult ValidateAndNormalizeTypedValue(string validator, SettingValue value)
    {
        var json = JsonEncodeSettingValue(value);
        using var doc = JsonDocument.Parse(json);
        return ValidateJsonValue(validator, doc.RootElement);
    }

    public static string SerializeSettingValueForEnv(SettingValue value) => value.Kind switch
    {
        SettingValueKind.Bool => value.BoolValue ? "1" : "0",
        SettingValueKind.Int => value.IntValue.ToString(CultureInfo.InvariantCulture),
        SettingValueKind.String => value.StringValue!,
        SettingValueKind.StringList => string.Join(",", value.StringListValue!),
        SettingValueKind.OriginMap => string.Join(
            ",",
            value.OriginMapValue!.Keys
                .OrderBy(k => k, StringComparer.Ordinal)
                .Select(k => $"{k}={string.Join("|", value.OriginMapValue[k])}")),
        SettingValueKind.Viewport => "",
        _ => "",
    };

    public static string JsonEncodeSettingValue(SettingValue value) => value.Kind switch
    {
        SettingValueKind.Bool => value.BoolValue ? "true" : "false",
        SettingValueKind.Int => value.IntValue.ToString(CultureInfo.InvariantCulture),
        SettingValueKind.String => StrictJson.EncodeStringLiteral(value.StringValue!),
        SettingValueKind.StringList => StrictJson.EncodeStringArray(value.StringListValue!),
        SettingValueKind.OriginMap => EncodeOriginMapJson(value.OriginMapValue!),
        SettingValueKind.Viewport => $"{{ \"width\": {value.ViewportWidth}, \"height\": {value.ViewportHeight} }}",
        _ => "null",
    };

    private static string EncodeOriginMapJson(IReadOnlyDictionary<string, IReadOnlyList<string>> map)
    {
        if (map.Count == 0)
        {
            return "{}";
        }
        var pairs = map.Keys
            .OrderBy(k => k, StringComparer.Ordinal)
            .Select(k => $"{StrictJson.EncodeStringLiteral(k)}: {StrictJson.EncodeStringArray(map[k])}");
        return "{ " + string.Join(", ", pairs) + " }";
    }

    public static SettingValue? StrictestSettingValue(SettingSpec spec) => spec.Type switch
    {
        SettingType.Bool => spec.Widens.Kind switch
        {
            SettingWidensKind.BoolFalse => SettingValue.FromBool(true),
            SettingWidensKind.BoolTrue => SettingValue.FromBool(false),
            _ => null,
        },
        SettingType.Enum => spec.Widens.Kind == SettingWidensKind.Order && spec.Widens.OrderValues.Count > 0
            ? SettingValue.FromString(spec.Widens.OrderValues[0])
            : null,
        _ => null,
    };
}
