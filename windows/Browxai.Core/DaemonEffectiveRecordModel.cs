#nullable enable

using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Text;
using System.Text.Json;

namespace Browxai.Core;

public enum EffectiveSettingSource { File, LaunchEnvironment, Default, FailClosed, Launcher }

public static class EffectiveSettingSourceExtensions
{
    public static string RawValue(this EffectiveSettingSource s) => s switch
    {
        EffectiveSettingSource.File => "file",
        EffectiveSettingSource.LaunchEnvironment => "launch-environment",
        EffectiveSettingSource.Default => "default",
        EffectiveSettingSource.FailClosed => "fail-closed",
        EffectiveSettingSource.Launcher => "launcher",
        _ => throw new ArgumentOutOfRangeException(nameof(s)),
    };

    public static EffectiveSettingSource? Parse(string raw) => raw switch
    {
        "file" => EffectiveSettingSource.File,
        "launch-environment" => EffectiveSettingSource.LaunchEnvironment,
        "default" => EffectiveSettingSource.Default,
        "fail-closed" => EffectiveSettingSource.FailClosed,
        "launcher" => EffectiveSettingSource.Launcher,
        _ => null,
    };
}

public enum EffectiveHandoffStatus { Applied, FailClosed }

public static class EffectiveHandoffStatusExtensions
{
    public static string RawValue(this EffectiveHandoffStatus s) => s switch
    {
        EffectiveHandoffStatus.Applied => "applied",
        EffectiveHandoffStatus.FailClosed => "fail-closed",
        _ => throw new ArgumentOutOfRangeException(nameof(s)),
    };

    public static EffectiveHandoffStatus? Parse(string raw) => raw switch
    {
        "applied" => EffectiveHandoffStatus.Applied,
        "fail-closed" => EffectiveHandoffStatus.FailClosed,
        _ => null,
    };
}

public sealed record EffectiveSettingsFileMetadata(
    string Path,
    int? Version,
    string? LastWrite,
    EffectiveHandoffStatus HandoffStatus,
    string? FailClosedCode,
    string? SealFailureCode,
    SealKeyStrength? SealKeyStrength = null,
    string? SealKeyAclPosture = null);

public sealed record EffectiveSettingEntry
{
    public string Id { get; }
    public EffectiveSettingSource Source { get; }
    public bool Redacted { get; }
    public string? Value { get; }
    public bool? IsSet { get; }
    public bool ContainsCredentials { get; }

    public EffectiveSettingEntry(
        string id,
        EffectiveSettingSource source,
        bool redacted,
        string? value,
        bool? isSet,
        bool containsCredentials = false)
    {
        Id = id;
        Source = source;
        Redacted = redacted;
        Value = redacted ? null : value;
        IsSet = redacted ? (isSet ?? false) : null;
        ContainsCredentials = containsCredentials;
    }
}

public sealed record DaemonEffectiveRecord(
    int Version,
    int? DaemonPid,
    long? DaemonStartedAtEpochMs,
    string RecordedAt,
    EffectiveSettingsFileMetadata SettingsFile,
    IReadOnlyDictionary<string, EffectiveSettingEntry> Entries);

/// <summary>
/// Pure <c>daemon-effective.json</c> builder, RFC 0023 S6 redaction engine, and
/// canonical JSON serializer/parser matching Swift <c>status-effective-record-model.swift</c>
/// and RFC 0028 section 4.4.
/// </summary>
public static class DaemonEffectiveRecordModel
{
    public const int EffectiveRecordVersion = 1;
    public const int MaxDaemonEffectiveBytes = 512 * 1024;
    public const string WindowsDefaultSettingsDisplayPath = "%LOCALAPPDATA%\\Browxai\\daemon-settings.json";

    public static bool IsSecretOrAdjacent(SettingSpec spec) =>
        spec.Kind.Contains(SettingKind.Secret) || spec.Kind.Contains(SettingKind.SecretAdjacent);

    public static bool IsUrlOrOriginSpec(SettingSpec spec) =>
        spec.Type is SettingType.Url or SettingType.OriginList;

    public static bool IsRecordedInEffectiveFile(SettingSpec spec) =>
        spec.Env is not null && spec.Status is SettingStatus.Settable or SettingStatus.HardLine;

    public static string? SerializedDefault(SettingSpec spec) => spec.DefaultValue.Kind switch
    {
        SettingDefaultKind.None => null,
        SettingDefaultKind.Bool => spec.DefaultValue.BoolValue!.Value ? "1" : "0",
        SettingDefaultKind.Int => spec.DefaultValue.IntValue!.Value.ToString(CultureInfo.InvariantCulture),
        SettingDefaultKind.String => spec.DefaultValue.StringValue!,
        SettingDefaultKind.StringList => spec.DefaultValue.StringListValue!.Count == 0
            ? null
            : string.Join(",", spec.DefaultValue.StringListValue),
        SettingDefaultKind.EmptyMap => null,
        _ => null,
    };

    /// <summary>
    /// Strip userinfo (`user:pass@`), query (`?...`), and fragment (`#...`) from a single URL,
    /// retaining only `scheme://host[:port][path]`.
    /// </summary>
    public static (string Sanitized, bool StrippedSensitive)? SanitizeEffectiveUrlString(string raw)
    {
        var trimmed = raw.Trim();
        if (trimmed.Length == 0
            || trimmed.Length > SettingsValidators.MaxSettingStringLength
            || SettingsValidators.HasControlOrBidiChar(trimmed)
            || trimmed.Contains('\\'))
        {
            return null;
        }
        var sep = trimmed.IndexOf("://", StringComparison.Ordinal);
        if (sep <= 0) return null;
        var scheme = trimmed[..sep];
        if (!SettingsValidators.IsValidUrlScheme(scheme)) return null;

        var rest = trimmed[(sep + 3)..];
        var stripped = false;

        var hashIdx = rest.IndexOf('#');
        if (hashIdx >= 0)
        {
            stripped = true;
            rest = rest[..hashIdx];
        }
        var qIdx = rest.IndexOf('?');
        if (qIdx >= 0)
        {
            stripped = true;
            rest = rest[..qIdx];
        }

        string authority;
        string path;
        var slashIdx = rest.IndexOf('/');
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

        string hostPort;
        var atIdx = authority.LastIndexOf('@');
        if (atIdx >= 0)
        {
            stripped = true;
            hostPort = authority[(atIdx + 1)..];
        }
        else
        {
            hostPort = authority;
        }

        if (hostPort.Length == 0 || hostPort.Any(char.IsWhiteSpace) || hostPort.Contains('@'))
        {
            return null;
        }
        if (path.Any(char.IsWhiteSpace))
        {
            return null;
        }
        return ($"{scheme.ToLowerInvariant()}://{hostPort}{path}", stripped);
    }

    private static string? EffectiveValidatorName(SettingSpec spec)
    {
        if (spec.Validator is not null) return spec.Validator;
        if (spec.Status == SettingStatus.HardLine)
        {
            if (spec.Type == SettingType.Path) return "absolute-path";
            if (spec.Type == SettingType.Bool) return "bool-flag";
        }
        return null;
    }

    private static bool IsValidEffectiveEnvString(SettingSpec spec, string raw)
    {
        if (SettingsValidators.HasControlOrBidiChar(raw) || raw.Length > SettingsValidators.MaxSettingStringLength)
        {
            return false;
        }
        if (spec.Id == "capabilities.enabled")
        {
            var items = DaemonEnvHandoffModel.SplitEnvDesktopList(raw);
            if (items.Count == 0 || items.Count > Capabilities.TierTable.Count) return false;
            var seen = new HashSet<string>(StringComparer.Ordinal);
            foreach (var item in items)
            {
                if (!Capabilities.IsKnown(item) || !seen.Add(item)) return false;
            }
            return true;
        }

        var validator = EffectiveValidatorName(spec);
        if (validator is null) return false;

        string json;
        switch (spec.Type)
        {
            case SettingType.Bool:
            {
                var lower = raw.Trim().ToLowerInvariant();
                if (lower is "1" or "true") json = "true";
                else if (lower is "0" or "false") json = "false";
                else return false;
                break;
            }
            case SettingType.Int:
            {
                var trimmed = raw.Trim();
                if (trimmed.Length == 0 || !trimmed.All(c => c >= '0' && c <= '9')
                    || !int.TryParse(trimmed, NumberStyles.None, CultureInfo.InvariantCulture, out var n) || n < 0)
                {
                    return false;
                }
                json = n.ToString(CultureInfo.InvariantCulture);
                break;
            }
            case SettingType.String:
            case SettingType.Enum:
            case SettingType.Path:
            case SettingType.Url:
                json = StrictJson.EncodeStringLiteral(raw);
                break;
            case SettingType.List:
            case SettingType.BundleIdList:
            case SettingType.OriginList:
            case SettingType.SchemeList:
            case SettingType.NameList:
                json = StrictJson.EncodeStringArray(DaemonEnvHandoffModel.SplitEnvDesktopList(raw));
                break;
            default:
                return false;
        }

        using var doc = JsonDocument.Parse(json);
        return SettingsValidators.ValidateJsonValue(validator, doc.RootElement).IsValid;
    }

    public static (bool Allowed, string? Value, bool ContainsCredentials) SanitizeAndValidateEffectiveValue(
        SettingSpec spec,
        string raw)
    {
        if (IsUrlOrOriginSpec(spec))
        {
            if (spec.Type == SettingType.OriginList)
            {
                var parts = DaemonEnvHandoffModel.SplitEnvDesktopList(raw);
                if (parts.Count == 0) return (false, null, false);
                var sanitizedParts = new List<string>(parts.Count);
                var anyStripped = false;
                foreach (var part in parts)
                {
                    var cleaned = SanitizeEffectiveUrlString(part);
                    if (cleaned is null)
                    {
                        return (false, null, anyStripped || part.Contains('@') || part.Contains('?'));
                    }
                    if (cleaned.Value.StrippedSensitive) anyStripped = true;
                    sanitizedParts.Add(cleaned.Value.Sanitized);
                }
                var joined = string.Join(",", sanitizedParts);
                return IsValidEffectiveEnvString(spec, joined)
                    ? (true, joined, anyStripped)
                    : (false, null, anyStripped);
            }
            else
            {
                var cleaned = SanitizeEffectiveUrlString(raw);
                if (cleaned is null)
                {
                    return (false, null, raw.Contains('@') || raw.Contains('?'));
                }
                return IsValidEffectiveEnvString(spec, cleaned.Value.Sanitized)
                    ? (true, cleaned.Value.Sanitized, cleaned.Value.StrippedSensitive)
                    : (false, null, cleaned.Value.StrippedSensitive);
            }
        }

        return IsValidEffectiveEnvString(spec, raw)
            ? (true, raw, false)
            : (false, null, false);
    }

    private static string? NonEmptyEnv(IReadOnlyDictionary<string, string> env, string key) =>
        env.TryGetValue(key, out var val) && val.Length > 0 ? val : null;

    private static EffectiveSettingSource DetermineSource(
        SettingSpec spec,
        string envKey,
        DaemonSettingsHandoff handoff,
        IReadOnlyDictionary<string, string> inheritedEnv,
        IReadOnlyDictionary<string, string> finalEnv,
        bool operatorChannelAdded,
        bool socketFromInheritedEnv)
    {
        var inheritedPresent = NonEmptyEnv(inheritedEnv, envKey) is not null;
        var finalPresent = NonEmptyEnv(finalEnv, envKey) is not null;

        if (spec.Id == "launcher.socket")
        {
            return finalPresent
                ? (socketFromInheritedEnv ? EffectiveSettingSource.LaunchEnvironment : EffectiveSettingSource.Launcher)
                : EffectiveSettingSource.Default;
        }
        if (spec.Id is "launcher.operatorSocket" or "launcher.operatorToken")
        {
            if (operatorChannelAdded && finalPresent) return EffectiveSettingSource.Launcher;
            return finalPresent ? EffectiveSettingSource.Launcher : EffectiveSettingSource.Default;
        }
        if (spec.Status == SettingStatus.HardLine)
        {
            if (handoff.Kind == DaemonSettingsHandoffKind.FailClosed && spec.Kind.Contains(SettingKind.Widening) && !finalPresent)
            {
                return EffectiveSettingSource.FailClosed;
            }
            return finalPresent ? EffectiveSettingSource.LaunchEnvironment : EffectiveSettingSource.Default;
        }

        switch (handoff.Kind)
        {
            case DaemonSettingsHandoffKind.NoFile:
                if (spec.FileKey == SettingTopLevelFileKey.DesktopPermaban)
                {
                    if (inheritedPresent) return EffectiveSettingSource.LaunchEnvironment;
                    if (handoff.EffectiveMirroredPermaban.Count > 0 && finalPresent) return EffectiveSettingSource.Launcher;
                    return EffectiveSettingSource.Default;
                }
                if (spec.FileKey == SettingTopLevelFileKey.Capabilities)
                {
                    if (inheritedPresent) return EffectiveSettingSource.LaunchEnvironment;
                    if (finalPresent) return EffectiveSettingSource.Launcher;
                    return EffectiveSettingSource.Default;
                }
                return finalPresent ? EffectiveSettingSource.LaunchEnvironment : EffectiveSettingSource.Default;

            case DaemonSettingsHandoffKind.FailClosed:
                if (spec.FileKey is SettingTopLevelFileKey.Capabilities or SettingTopLevelFileKey.DesktopApp)
                {
                    return EffectiveSettingSource.FailClosed;
                }
                if (spec.FileKey == SettingTopLevelFileKey.DesktopPermaban)
                {
                    if (inheritedPresent) return EffectiveSettingSource.LaunchEnvironment;
                    if (handoff.EffectiveMirroredPermaban.Count > 0 && finalPresent) return EffectiveSettingSource.Launcher;
                    return EffectiveSettingSource.Default;
                }
                if (spec.Kind.Contains(SettingKind.Widening))
                {
                    return finalPresent ? EffectiveSettingSource.LaunchEnvironment : EffectiveSettingSource.FailClosed;
                }
                return finalPresent ? EffectiveSettingSource.LaunchEnvironment : EffectiveSettingSource.Default;

            case DaemonSettingsHandoffKind.Apply:
            {
                var settings = handoff.Settings!;
                var seal = handoff.Seal!;
                if (spec.FileKey is not null)
                {
                    return spec.FileKey.Value switch
                    {
                        SettingTopLevelFileKey.Capabilities => settings.Capabilities is not null
                            ? EffectiveSettingSource.File
                            : inheritedPresent ? EffectiveSettingSource.LaunchEnvironment
                            : finalPresent ? EffectiveSettingSource.Launcher
                            : EffectiveSettingSource.Default,
                        SettingTopLevelFileKey.DesktopAlwaysAllow or SettingTopLevelFileKey.DesktopApps =>
                            (settings.DesktopAlwaysAllow is not null || settings.DesktopApps is not null)
                                ? (seal.AllowsFileDesktopAllows
                                    ? EffectiveSettingSource.File
                                    : (finalPresent ? EffectiveSettingSource.LaunchEnvironment : EffectiveSettingSource.FailClosed))
                                : (finalPresent ? EffectiveSettingSource.LaunchEnvironment : EffectiveSettingSource.Default),
                        SettingTopLevelFileKey.DesktopPermaban =>
                            (settings.DesktopPermaban is not null && settings.PermabannedDesktopIds.Count > 0)
                                ? EffectiveSettingSource.File
                                : inheritedPresent ? EffectiveSettingSource.LaunchEnvironment
                                : (handoff.EffectiveMirroredPermaban.Count > 0 && finalPresent) ? EffectiveSettingSource.Launcher
                                : EffectiveSettingSource.Default,
                        SettingTopLevelFileKey.DesktopApp => settings.DesktopApp is not null
                            ? (seal.AllowsFileDesktopAllows && finalPresent
                                ? EffectiveSettingSource.File
                                : (!seal.AllowsFileDesktopAllows && finalPresent
                                    ? EffectiveSettingSource.LaunchEnvironment
                                    : EffectiveSettingSource.FailClosed))
                            : (finalPresent ? EffectiveSettingSource.LaunchEnvironment : EffectiveSettingSource.Default),
                        SettingTopLevelFileKey.AxTreeApps => settings.AxTreeApps is not null
                            ? (seal.AllowsFileDesktopAllows
                                ? EffectiveSettingSource.File
                                : (finalPresent ? EffectiveSettingSource.LaunchEnvironment : EffectiveSettingSource.FailClosed))
                            : (finalPresent ? EffectiveSettingSource.LaunchEnvironment : EffectiveSettingSource.Default),
                        _ => finalPresent ? EffectiveSettingSource.LaunchEnvironment : EffectiveSettingSource.Default,
                    };
                }
                if (settings.Settings.TryGetValue(spec.Id, out var fileVal))
                {
                    var blockedBySeal =
                        (DesktopSealModel.SettingRequiresVerifiedSeal(spec, fileVal) && seal.Kind != DesktopSealVerificationKind.Verified)
                        || (spec.Id == "desktop.axEnhancedApps" && seal.Kind != DesktopSealVerificationKind.Verified);
                    if (blockedBySeal)
                    {
                        return finalPresent ? EffectiveSettingSource.LaunchEnvironment : EffectiveSettingSource.FailClosed;
                    }
                    return EffectiveSettingSource.File;
                }
                return finalPresent ? EffectiveSettingSource.LaunchEnvironment : EffectiveSettingSource.Default;
            }
            default:
                return EffectiveSettingSource.Default;
        }
    }

    public static DaemonEffectiveRecord Build(
        DaemonSettingsHandoff handoff,
        IReadOnlyDictionary<string, string> inheritedEnvironment,
        IReadOnlyDictionary<string, string> finalEnvironment,
        bool operatorChannelAdded = false,
        bool socketFromInheritedEnv = false,
        string settingsFilePath = WindowsDefaultSettingsDisplayPath,
        string? settingsFileLastWrite = null,
        SealKeyStrength? sealKeyStrength = null,
        int? daemonPid = null,
        DateTimeOffset? recordedAt = null,
        string? sealKeyAclPosture = null)
    {
        var now = recordedAt ?? DateTimeOffset.UtcNow;
        var normalizedAclPosture = sealKeyAclPosture is "msix-package-acl" or "unpackaged-same-user" or "unknown"
            ? sealKeyAclPosture
            : null;
        EffectiveSettingsFileMetadata meta = handoff.Kind switch
        {
            DaemonSettingsHandoffKind.NoFile => new EffectiveSettingsFileMetadata(
                settingsFilePath, null, null, EffectiveHandoffStatus.Applied, null, null, sealKeyStrength, normalizedAclPosture),
            DaemonSettingsHandoffKind.Apply => new EffectiveSettingsFileMetadata(
                settingsFilePath,
                handoff.Settings!.Version,
                settingsFileLastWrite,
                EffectiveHandoffStatus.Applied,
                null,
                handoff.Seal?.Kind == DesktopSealVerificationKind.Failed ? handoff.Seal.FailureReason?.RawValue() : null,
                sealKeyStrength,
                normalizedAclPosture),
            _ => new EffectiveSettingsFileMetadata(
                settingsFilePath,
                null,
                settingsFileLastWrite,
                EffectiveHandoffStatus.FailClosed,
                handoff.FailClosedCode,
                null,
                sealKeyStrength,
                normalizedAclPosture),
        };

        var entries = new Dictionary<string, EffectiveSettingEntry>(StringComparer.Ordinal);
        foreach (var spec in SettingsRegistry.Specs)
        {
            if (!IsRecordedInEffectiveFile(spec)) continue;
            var envKey = spec.Env!;
            var source = DetermineSource(
                spec, envKey, handoff, inheritedEnvironment, finalEnvironment,
                operatorChannelAdded, socketFromInheritedEnv);
            var finalValue = NonEmptyEnv(finalEnvironment, envKey);

            if (IsSecretOrAdjacent(spec))
            {
                entries[spec.Id] = new EffectiveSettingEntry(
                    spec.Id, source, redacted: true, value: null, isSet: finalValue is not null);
            }
            else if (finalValue is not null)
            {
                var (allowed, safeVal, hasCreds) = SanitizeAndValidateEffectiveValue(spec, finalValue);
                entries[spec.Id] = allowed
                    ? new EffectiveSettingEntry(spec.Id, source, redacted: false, value: safeVal, isSet: null, containsCredentials: hasCreds)
                    : new EffectiveSettingEntry(spec.Id, source, redacted: true, value: null, isSet: true, containsCredentials: hasCreds);
            }
            else
            {
                entries[spec.Id] = new EffectiveSettingEntry(
                    spec.Id, source, redacted: false, value: SerializedDefault(spec), isSet: null);
            }
        }

        return new DaemonEffectiveRecord(
            Version: EffectiveRecordVersion,
            DaemonPid: daemonPid,
            DaemonStartedAtEpochMs: now.ToUnixTimeMilliseconds(),
            RecordedAt: DesktopIdentity.FormatDesktopTimestamp(now),
            SettingsFile: meta,
            Entries: entries);
    }

    private static string OptStr(string? s) => s is null ? "null" : StrictJson.EncodeStringLiteral(s);
    private static string OptInt(int? n) => n is null ? "null" : n.Value.ToString(CultureInfo.InvariantCulture);
    private static string OptLong(long? n) => n is null ? "null" : n.Value.ToString(CultureInfo.InvariantCulture);

    public static byte[] Encode(DaemonEffectiveRecord record)
    {
        var lines = new List<string>
        {
            "{",
            $"  \"daemonPid\": {OptInt(record.DaemonPid)},",
            $"  \"daemonStartedAtEpochMs\": {OptLong(record.DaemonStartedAtEpochMs)},",
        };

        var sortedIds = record.Entries.Keys.OrderBy(k => k, StringComparer.Ordinal).ToList();
        if (sortedIds.Count == 0)
        {
            lines.Add("  \"entries\": {},");
        }
        else
        {
            lines.Add("  \"entries\": {");
            for (var i = 0; i < sortedIds.Count; i++)
            {
                var id = sortedIds[i];
                var entry = record.Entries[id];
                var spec = SettingsRegistry.BySettingId(id);
                var mustRedact = entry.Redacted || (spec is not null && IsSecretOrAdjacent(spec));
                var comma = i + 1 < sortedIds.Count ? "," : "";
                var fields = new List<string>();
                if (entry.ContainsCredentials) fields.Add("\"containsCredentials\": true");
                if (mustRedact)
                {
                    var isSet = entry.IsSet ?? !string.IsNullOrEmpty(entry.Value);
                    fields.Add($"\"set\": {(isSet ? "true" : "false")}");
                    fields.Add($"\"source\": {StrictJson.EncodeStringLiteral(entry.Source.RawValue())}");
                }
                else
                {
                    fields.Add($"\"source\": {StrictJson.EncodeStringLiteral(entry.Source.RawValue())}");
                    fields.Add($"\"value\": {OptStr(entry.Value)}");
                }
                lines.Add($"    {StrictJson.EncodeStringLiteral(id)}: {{ {string.Join(", ", fields)} }}{comma}");
            }
            lines.Add("  },");
        }

        lines.Add($"  \"recordedAt\": {StrictJson.EncodeStringLiteral(record.RecordedAt)},");
        var meta = record.SettingsFile;
        lines.Add("  \"settingsFile\": {");
        lines.Add($"    \"failClosedCode\": {OptStr(meta.FailClosedCode)},");
        lines.Add($"    \"handoffStatus\": {StrictJson.EncodeStringLiteral(meta.HandoffStatus.RawValue())},");
        lines.Add($"    \"lastWrite\": {OptStr(meta.LastWrite)},");
        lines.Add($"    \"path\": {StrictJson.EncodeStringLiteral(meta.Path)},");
        lines.Add($"    \"sealFailureCode\": {OptStr(meta.SealFailureCode)},");
        if (!string.IsNullOrEmpty(meta.SealKeyAclPosture))
        {
            lines.Add($"    \"sealKeyAclPosture\": {StrictJson.EncodeStringLiteral(meta.SealKeyAclPosture)},");
        }
        if (meta.SealKeyStrength is not null)
        {
            lines.Add($"    \"sealKeyStrength\": {StrictJson.EncodeStringLiteral(meta.SealKeyStrength.Value.RawValue())},");
        }
        lines.Add($"    \"version\": {OptInt(meta.Version)}");
        lines.Add("  },");
        lines.Add($"  \"version\": {record.Version.ToString(CultureInfo.InvariantCulture)}");
        lines.Add("}");
        return Encoding.UTF8.GetBytes(string.Join("\n", lines) + "\n");
    }

    public static DaemonEffectiveRecord? Parse(ReadOnlySpan<byte> utf8Bytes)
    {
        if (utf8Bytes.Length > MaxDaemonEffectiveBytes) return null;
        using var doc = StrictJson.ParseStrict(utf8Bytes);
        if (doc is null || doc.RootElement.ValueKind != JsonValueKind.Object) return null;

        var root = doc.RootElement;
        if (!root.TryGetProperty("version", out var verEl)
            || !StrictJson.TryGetSafeInt64(verEl, out var verLong)
            || verLong != EffectiveRecordVersion)
        {
            return null;
        }

        int? daemonPid = null;
        if (root.TryGetProperty("daemonPid", out var pidEl) && pidEl.ValueKind != JsonValueKind.Null)
        {
            if (!StrictJson.TryGetSafeInt64(pidEl, out var p) || p <= 0 || p > int.MaxValue) return null;
            daemonPid = (int)p;
        }

        long? startedMs = null;
        if (root.TryGetProperty("daemonStartedAtEpochMs", out var stEl) && stEl.ValueKind != JsonValueKind.Null)
        {
            if (!StrictJson.TryGetSafeInt64(stEl, out var ms)) return null;
            startedMs = ms;
        }

        if (!root.TryGetProperty("recordedAt", out var recEl)
            || recEl.ValueKind != JsonValueKind.String
            || string.IsNullOrEmpty(recEl.GetString()))
        {
            return null;
        }

        if (!root.TryGetProperty("settingsFile", out var metaEl) || metaEl.ValueKind != JsonValueKind.Object)
        {
            return null;
        }
        if (!metaEl.TryGetProperty("path", out var pathEl)
            || pathEl.ValueKind != JsonValueKind.String
            || string.IsNullOrEmpty(pathEl.GetString()))
        {
            return null;
        }
        if (!metaEl.TryGetProperty("handoffStatus", out var hsEl) || hsEl.ValueKind != JsonValueKind.String)
        {
            return null;
        }
        var hs = EffectiveHandoffStatusExtensions.Parse(hsEl.GetString()!);
        if (hs is null) return null;

        int? metaVer = null;
        if (metaEl.TryGetProperty("version", out var mvEl) && mvEl.ValueKind != JsonValueKind.Null)
        {
            if (!StrictJson.TryGetSafeInt64(mvEl, out var mv) || mv < 1 || mv > int.MaxValue) return null;
            metaVer = (int)mv;
        }
        string? OptMetaStr(string name) =>
            metaEl.TryGetProperty(name, out var e) && e.ValueKind == JsonValueKind.String ? e.GetString() : null;

        string? keyAclPosture = null;
        if (metaEl.TryGetProperty("sealKeyAclPosture", out var kapEl) && kapEl.ValueKind != JsonValueKind.Null)
        {
            if (kapEl.ValueKind != JsonValueKind.String) return null;
            var rawPosture = kapEl.GetString();
            if (rawPosture is not ("msix-package-acl" or "unpackaged-same-user" or "unknown"))
            {
                return null;
            }
            keyAclPosture = rawPosture;
        }

        SealKeyStrength? strength = null;
        if (metaEl.TryGetProperty("sealKeyStrength", out var skEl) && skEl.ValueKind != JsonValueKind.Null)
        {
            if (skEl.ValueKind != JsonValueKind.String) return null;
            strength = SealKeyStrengthExtensions.Parse(skEl.GetString());
            if (strength is null) return null;
        }

        var meta = new EffectiveSettingsFileMetadata(
            pathEl.GetString()!,
            metaVer,
            OptMetaStr("lastWrite"),
            hs.Value,
            OptMetaStr("failClosedCode"),
            OptMetaStr("sealFailureCode"),
            strength,
            keyAclPosture);

        if (!root.TryGetProperty("entries", out var entriesEl) || entriesEl.ValueKind != JsonValueKind.Object)
        {
            return null;
        }
        var entries = new Dictionary<string, EffectiveSettingEntry>(StringComparer.Ordinal);
        foreach (var prop in entriesEl.EnumerateObject())
        {
            if (prop.Value.ValueKind != JsonValueKind.Object) return null;
            if (!prop.Value.TryGetProperty("source", out var srcEl) || srcEl.ValueKind != JsonValueKind.String)
            {
                return null;
            }
            var src = EffectiveSettingSourceExtensions.Parse(srcEl.GetString()!);
            if (src is null) return null;

            var hasCreds = false;
            if (prop.Value.TryGetProperty("containsCredentials", out var ccEl))
            {
                if (ccEl.ValueKind is not (JsonValueKind.True or JsonValueKind.False)) return null;
                hasCreds = ccEl.GetBoolean();
            }

            var spec = SettingsRegistry.BySettingId(prop.Name);
            var specRedacted = spec is not null && IsSecretOrAdjacent(spec);
            var hasSet = prop.Value.TryGetProperty("set", out var setEl);
            if (specRedacted || hasSet)
            {
                if (!hasSet || setEl.ValueKind is not (JsonValueKind.True or JsonValueKind.False)) return null;
                entries[prop.Name] = new EffectiveSettingEntry(
                    prop.Name, src.Value, redacted: true, value: null, isSet: setEl.GetBoolean(), containsCredentials: hasCreds);
            }
            else
            {
                string? val = null;
                if (prop.Value.TryGetProperty("value", out var vEl) && vEl.ValueKind != JsonValueKind.Null)
                {
                    if (vEl.ValueKind != JsonValueKind.String) return null;
                    val = vEl.GetString();
                }
                entries[prop.Name] = new EffectiveSettingEntry(
                    prop.Name, src.Value, redacted: false, value: val, isSet: null, containsCredentials: hasCreds);
            }
        }

        return new DaemonEffectiveRecord(
            EffectiveRecordVersion, daemonPid, startedMs, recEl.GetString()!, meta, entries);
    }
}
