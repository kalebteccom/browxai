#nullable enable

using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Security.Cryptography;
using System.Text;

namespace Browxai.Core;

public enum SealKeyStrength
{
    CngKsp,
    DpapiFallback,
}

public static class SealKeyStrengthExtensions
{
    public static string RawValue(this SealKeyStrength s) => s switch
    {
        SealKeyStrength.CngKsp => "cng-ksp",
        SealKeyStrength.DpapiFallback => "dpapi-fallback",
        _ => throw new ArgumentOutOfRangeException(nameof(s)),
    };

    public static SealKeyStrength? Parse(string? raw) => raw switch
    {
        "cng-ksp" => SealKeyStrength.CngKsp,
        "dpapi-fallback" => SealKeyStrength.DpapiFallback,
        _ => null,
    };
}

public sealed record SealKeyStoreRecord(
    byte[] Key,
    ulong Generation,
    IReadOnlyList<string> LastGoodPermaban,
    SealKeyStrength Strength = SealKeyStrength.CngKsp);

public enum SealKeyStoreReadKind { Present, Missing, Locked, Unreadable }

public sealed record SealKeyStoreRead(
    SealKeyStoreReadKind Kind,
    SealKeyStoreRecord? Record = null,
    string? Reason = null)
{
    public static SealKeyStoreRead Present(SealKeyStoreRecord record) => new(SealKeyStoreReadKind.Present, Record: record);
    public static SealKeyStoreRead Missing => new(SealKeyStoreReadKind.Missing);
    public static SealKeyStoreRead Locked => new(SealKeyStoreReadKind.Locked);
    public static SealKeyStoreRead Unreadable(string reason) => new(SealKeyStoreReadKind.Unreadable, Reason: reason);

    public IReadOnlyList<string> MirroredPermaban =>
        Kind == SealKeyStoreReadKind.Present && Record is not null ? Record.LastGoodPermaban : [];
}

public enum DesktopSealFailureReason
{
    SealMissing,
    SealMalformed,
    SealMismatch,
    GenerationMissing,
    StaleGeneration,
    KeyMissing,
    KeychainLocked,
    KeychainUnreadable,
    UnsealedLegacyDowngrade,
}

public static class DesktopSealFailureReasonExtensions
{
    public static string RawValue(this DesktopSealFailureReason r) => r switch
    {
        DesktopSealFailureReason.SealMissing => "seal-missing",
        DesktopSealFailureReason.SealMalformed => "seal-malformed",
        DesktopSealFailureReason.SealMismatch => "seal-mismatch",
        DesktopSealFailureReason.GenerationMissing => "generation-missing",
        DesktopSealFailureReason.StaleGeneration => "stale-generation",
        DesktopSealFailureReason.KeyMissing => "key-missing",
        DesktopSealFailureReason.KeychainLocked => "keychain-locked",
        DesktopSealFailureReason.KeychainUnreadable => "keychain-unreadable",
        DesktopSealFailureReason.UnsealedLegacyDowngrade => "unsealed-legacy-downgrade",
        _ => throw new ArgumentOutOfRangeException(nameof(r)),
    };
}

public enum DesktopSealVerificationKind { Verified, NoAllowsToSeal, LegacyUnmigratedV1, Failed }

public sealed record DesktopSealVerification(
    DesktopSealVerificationKind Kind,
    DesktopSealFailureReason? FailureReason = null)
{
    public static readonly DesktopSealVerification Verified = new(DesktopSealVerificationKind.Verified);
    public static readonly DesktopSealVerification NoAllowsToSeal = new(DesktopSealVerificationKind.NoAllowsToSeal);
    public static readonly DesktopSealVerification LegacyUnmigratedV1 = new(DesktopSealVerificationKind.LegacyUnmigratedV1);
    public static DesktopSealVerification Failed(DesktopSealFailureReason reason) =>
        new(DesktopSealVerificationKind.Failed, reason);

    public bool AllowsFileDesktopAllows => Kind != DesktopSealVerificationKind.Failed;
}

/// <summary>
/// Pure canonical <c>browxai-desktop-lists-seal-v4</c> HMAC-SHA-256 serializer and verifier
/// matching Swift <c>status-desktop-seal-model.swift</c> and <c>daemon-settings-v2.json</c>.
/// </summary>
public static class DesktopSealModel
{
    public const int SealKeyBytes = 32;
    public const int SealHmacBytes = 32;
    public const string DomainSeparator = "browxai-desktop-lists-seal-v4";
    public const string KcvPrefix = "browxai-desktop-seal-kcv-v1:";

    private static readonly HashSet<string> SealedTargetSettingIds = new(StringComparer.Ordinal)
    {
        "phones.iosAppId",
        "phones.androidAppId",
        "phones.iosDevice",
        "phones.androidAppSerial",
        "attach.androidSerial",
    };

    public static string CanonicalDesktopListsPayloadString(
        ulong generation,
        IReadOnlyList<DesktopAlwaysAllowEntry>? allow,
        IReadOnlyList<DesktopPermabanEntry>? ban,
        string? desktopApp = null,
        IReadOnlyList<string>? axTreeApps = null,
        IReadOnlyDictionary<string, SettingValue>? settings = null)
    {
        var lines = new List<string>
        {
            DomainSeparator,
            $"gen:{generation.ToString(CultureInfo.InvariantCulture)}",
        };
        if (allow is not null)
        {
            lines.Add($"allow:{allow.Count.ToString(CultureInfo.InvariantCulture)}");
            foreach (var entry in allow)
            {
                lines.Add($"{entry.Id}\t{entry.Added}\t{entry.Via.RawValue()}\t{entry.TeamId ?? ""}");
            }
        }
        else
        {
            lines.Add("allow:absent");
        }
        if (ban is not null)
        {
            lines.Add($"ban:{ban.Count.ToString(CultureInfo.InvariantCulture)}");
            foreach (var entry in ban)
            {
                lines.Add($"{entry.Id}\t{entry.Added}");
            }
        }
        else
        {
            lines.Add("ban:absent");
        }
        lines.Add(desktopApp is not null ? $"default:{desktopApp}" : "default:absent");
        if (axTreeApps is not null)
        {
            lines.Add($"axTree:{axTreeApps.Count.ToString(CultureInfo.InvariantCulture)}");
            foreach (var id in axTreeApps)
            {
                lines.Add(id);
            }
        }
        else
        {
            lines.Add("axTree:absent");
        }
        if (settings is not null)
        {
            var keys = settings.Keys.OrderBy(k => k, StringComparer.Ordinal).ToList();
            lines.Add($"settings:{keys.Count.ToString(CultureInfo.InvariantCulture)}");
            foreach (var id in keys)
            {
                lines.Add($"{id}\t{SettingsValidators.JsonEncodeSettingValue(settings[id])}");
            }
        }
        else
        {
            lines.Add("settings:absent");
        }
        return string.Join("\n", lines) + "\n";
    }

    public static byte[] CanonicalDesktopListsPayload(
        ulong generation,
        IReadOnlyList<DesktopAlwaysAllowEntry>? allow,
        IReadOnlyList<DesktopPermabanEntry>? ban,
        string? desktopApp = null,
        IReadOnlyList<string>? axTreeApps = null,
        IReadOnlyDictionary<string, SettingValue>? settings = null) =>
        Encoding.UTF8.GetBytes(CanonicalDesktopListsPayloadString(generation, allow, ban, desktopApp, axTreeApps, settings));

    public static string? ComputeKeyCheckValue(ReadOnlySpan<byte> key)
    {
        if (key.Length != SealKeyBytes) return null;
        var prefix = Encoding.UTF8.GetBytes(KcvPrefix);
        var buf = new byte[prefix.Length + key.Length];
        try
        {
            Buffer.BlockCopy(prefix, 0, buf, 0, prefix.Length);
            key.CopyTo(buf.AsSpan(prefix.Length));
            var hash = SHA256.HashData(buf);
            return Convert.ToBase64String(hash);
        }
        finally
        {
            CryptographicOperations.ZeroMemory(buf);
        }
    }

    public static string? ComputeDesktopListsSeal(
        ulong generation,
        IReadOnlyList<DesktopAlwaysAllowEntry>? allow,
        IReadOnlyList<DesktopPermabanEntry>? ban,
        ReadOnlySpan<byte> key,
        string? desktopApp = null,
        IReadOnlyList<string>? axTreeApps = null,
        IReadOnlyDictionary<string, SettingValue>? settings = null)
    {
        if (key.Length != SealKeyBytes || generation < 1 || generation > DesktopIdentity.MaxDesktopListsGeneration)
        {
            return null;
        }
        var payload = CanonicalDesktopListsPayload(generation, allow, ban, desktopApp, axTreeApps, settings);
        var mac = HMACSHA256.HashData(key, payload);
        return Convert.ToBase64String(mac);
    }

    public static bool SettingRequiresVerifiedSeal(SettingSpec spec, SettingValue value)
    {
        if (spec.Kind.Contains(SettingKind.Narrowing))
        {
            var strict = SettingsValidators.StrictestSettingValue(spec);
            if (strict is not null && strict.Equals(value))
            {
                return false;
            }
        }
        switch (spec.Type)
        {
            case SettingType.Path:
            case SettingType.Url:
            case SettingType.Map:
            case SettingType.BundleIdList:
            case SettingType.OriginList:
            case SettingType.SchemeList:
            case SettingType.NameList:
                return true;
        }
        if (SealedTargetSettingIds.Contains(spec.Id))
        {
            return true;
        }
        if (spec.Kind.Contains(SettingKind.Widening)
            || spec.Kind.Contains(SettingKind.Path)
            || spec.Kind.Contains(SettingKind.SecretAdjacent)
            || spec.Kind.Contains(SettingKind.Secret)
            || spec.OnInvalid == SettingOnInvalid.FailClosed
            || spec.Widens.Kind != SettingWidensKind.None
            || spec.EmptyWidens
            || spec.Gate != SettingGate.None)
        {
            return true;
        }
        return false;
    }

    public static bool HasV2SealedDesktopFields(DaemonSettings settings) =>
        settings.DesktopAlwaysAllow is not null
        || settings.DesktopPermaban is not null
        || settings.DesktopApp is not null
        || settings.AxTreeApps is not null
        || settings.DesktopListsGeneration is not null
        || settings.DesktopListsSeal is not null
        || settings.Settings.Count > 0;

    public static DesktopSealVerification VerifyDesktopListsSeal(
        DaemonSettings settings,
        SealKeyStoreRead keyStore)
    {
        if (settings.Version == DaemonSettings.VersionV1)
        {
            if (settings.DesktopApps is null || settings.DesktopApps.Count == 0)
            {
                return DesktopSealVerification.NoAllowsToSeal;
            }
            return keyStore.Kind switch
            {
                SealKeyStoreReadKind.Missing => DesktopSealVerification.LegacyUnmigratedV1,
                SealKeyStoreReadKind.Present => DesktopSealVerification.Failed(DesktopSealFailureReason.UnsealedLegacyDowngrade),
                SealKeyStoreReadKind.Locked => DesktopSealVerification.Failed(DesktopSealFailureReason.KeychainLocked),
                _ => DesktopSealVerification.Failed(DesktopSealFailureReason.KeychainUnreadable),
            };
        }

        if (!HasV2SealedDesktopFields(settings))
        {
            return DesktopSealVerification.NoAllowsToSeal;
        }

        switch (keyStore.Kind)
        {
            case SealKeyStoreReadKind.Locked:
                return DesktopSealVerification.Failed(DesktopSealFailureReason.KeychainLocked);
            case SealKeyStoreReadKind.Unreadable:
                return DesktopSealVerification.Failed(DesktopSealFailureReason.KeychainUnreadable);
            case SealKeyStoreReadKind.Missing:
                return DesktopSealVerification.Failed(DesktopSealFailureReason.KeyMissing);
            case SealKeyStoreReadKind.Present:
            {
                var record = keyStore.Record!;
                if (settings.DesktopListsGeneration is null || settings.DesktopListsGeneration.Value < 1)
                {
                    return DesktopSealVerification.Failed(DesktopSealFailureReason.GenerationMissing);
                }
                var fileGen = settings.DesktopListsGeneration.Value;
                if (fileGen < record.Generation)
                {
                    return DesktopSealVerification.Failed(DesktopSealFailureReason.StaleGeneration);
                }
                if (settings.DesktopListsSeal is null)
                {
                    return DesktopSealVerification.Failed(DesktopSealFailureReason.SealMissing);
                }
                var sealBytes = StrictJson.DecodeStrictBase64(settings.DesktopListsSeal, SealHmacBytes);
                if (sealBytes is null)
                {
                    return DesktopSealVerification.Failed(DesktopSealFailureReason.SealMalformed);
                }
                var payload = CanonicalDesktopListsPayload(
                    fileGen,
                    settings.DesktopAlwaysAllow,
                    settings.DesktopPermaban,
                    settings.DesktopApp,
                    settings.AxTreeApps,
                    settings.Settings.Count == 0 ? null : settings.Settings);
                var expected = HMACSHA256.HashData(record.Key, payload);
                return CryptographicOperations.FixedTimeEquals(sealBytes, expected)
                    ? DesktopSealVerification.Verified
                    : DesktopSealVerification.Failed(DesktopSealFailureReason.SealMismatch);
            }
            default:
                return DesktopSealVerification.Failed(DesktopSealFailureReason.KeychainUnreadable);
        }
    }
}
