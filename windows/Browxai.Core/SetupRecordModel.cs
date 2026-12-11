#nullable enable

using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Text;
using System.Text.Json;

namespace Browxai.Core;

/// <summary>
/// Canonical wizard step identifiers in RFC 0024 section 2.2 order.
/// </summary>
public enum SetupStepId
{
    Welcome,
    Device,
    AppOffer,
    Service,
    Command,
    Browser,
    Clients,
    Consent,
    Permissions,
    Check,
    Done,
}

/// <summary>Who wrote a stamped field in <c>setup-record.json</c>.</summary>
public enum SetupWriter
{
    App,
    Cli,
    AppLegacy,
}

/// <summary>Surface that owns a per-surface draft entry.</summary>
public enum SetupSurface
{
    App,
    Cli,
}

public enum SetupDeviceKind
{
    Personal,
    Server,
}

public enum SetupLanguage
{
    En,
    Es,
}

public sealed record SetupStamp(SetupWriter By, string At);

public sealed record SetupAnswer<T>(T Value, SetupStamp Stamp);

public sealed record SetupConsent(int DefaultsVersion, bool DesktopApps, SetupStamp Stamp);

public sealed record SetupDraft(
    SetupStepId Step,
    IReadOnlyList<string>? SelectedClients = null,
    SetupDeviceKind? DeviceKind = null,
    bool? DesktopApps = null);

public sealed record SetupRecord(
    SetupAnswer<SetupDeviceKind>? DeviceKind = null,
    SetupAnswer<SetupLanguage>? Language = null,
    SetupConsent? Consent = null,
    IReadOnlyDictionary<SetupStepId, SetupStamp>? Skipped = null,
    SetupStamp? CompletedOnce = null,
    IReadOnlyDictionary<SetupSurface, SetupDraft>? Drafts = null)
{
    public static readonly SetupRecord Empty = new();
}

public enum SetupRecordCheckKind
{
    Ok,
    Malformed,
    Invalid,
    UnsupportedVersion,
}

public sealed record SetupRecordCheckResult(
    SetupRecordCheckKind Kind,
    SetupRecord? Record = null,
    string? Detail = null)
{
    public bool IsOk => Kind == SetupRecordCheckKind.Ok && Record is not null;
    public static SetupRecordCheckResult Ok(SetupRecord record) => new(SetupRecordCheckKind.Ok, record, null);
    public static SetupRecordCheckResult Malformed(string detail) => new(SetupRecordCheckKind.Malformed, null, detail);
    public static SetupRecordCheckResult Invalid(string detail) => new(SetupRecordCheckKind.Invalid, null, detail);
    public static SetupRecordCheckResult UnsupportedVersion(string detail) => new(SetupRecordCheckKind.UnsupportedVersion, null, detail);
}

public enum SetupLanguageChangeKind
{
    Unchanged,
    Set,
    Clear,
}

public sealed record SetupLanguageChange(SetupLanguageChangeKind Kind, SetupLanguage? Value = null)
{
    public static readonly SetupLanguageChange Unchanged = new(SetupLanguageChangeKind.Unchanged);
    public static readonly SetupLanguageChange Clear = new(SetupLanguageChangeKind.Clear);
    public static SetupLanguageChange Set(SetupLanguage value) => new(SetupLanguageChangeKind.Set, value);
}

public enum SetupDraftChangeKind
{
    Unchanged,
    Set,
    Remove,
}

public sealed record SetupDraftChange(SetupDraftChangeKind Kind, SetupDraft? Draft = null)
{
    public static readonly SetupDraftChange Unchanged = new(SetupDraftChangeKind.Unchanged);
    public static readonly SetupDraftChange Remove = new(SetupDraftChangeKind.Remove);
    public static SetupDraftChange Set(SetupDraft draft) => new(SetupDraftChangeKind.Set, draft);
}

public sealed record SetupConsentInput(int DefaultsVersion, bool DesktopApps);

public sealed record SetupRecordUpdate(
    SetupWriter By,
    string At,
    SetupDeviceKind? DeviceKind = null,
    SetupLanguageChange? Language = null,
    SetupConsentInput? Consent = null,
    IReadOnlyList<SetupStepId>? Skip = null,
    bool CompletedOnce = false,
    SetupDraftChange? Draft = null);

public sealed record SetupStepState(
    bool Done,
    bool Skipped,
    SetupStamp? DoneBy = null);

public enum SetupLegacyFlagOutcome
{
    None,
    WriteCompleted,
    FinishRow,
}

/// <summary>
/// Pure shared <c>setup-record.json</c> parser, validator, canonical encoder,
/// per-field timestamp merger, step/draft evaluator, legacy flag helper, and
/// cross-platform directory resolver (RFC 0024 section 2.4; RFC 0028 W4).
/// Matches <c>src/setup/setup-record-schema.ts</c>, <c>setup-record-merge.ts</c>,
/// <c>macos/launcher/status-setup-record-model.swift</c>, and every shared golden
/// under <c>test/fixtures/setup-record/</c>.
/// </summary>
public static class SetupRecordModel
{
    public const string FileName = "setup-record.json";
    public const int CurrentVersion = 1;
    public const int MaxBytes = 64 * 1024;
    public const int MaxDraftClients = 16;
    public const int BackupsKept = 3;
    public const int CurrentConsentDefaultsVersion = 1;

    private static readonly SetupStepId[] OrderedSteps =
    [
        SetupStepId.Welcome,
        SetupStepId.Device,
        SetupStepId.AppOffer,
        SetupStepId.Service,
        SetupStepId.Command,
        SetupStepId.Browser,
        SetupStepId.Clients,
        SetupStepId.Consent,
        SetupStepId.Permissions,
        SetupStepId.Check,
        SetupStepId.Done,
    ];

    private static readonly SetupSurface[] OrderedSurfaces =
    [
        SetupSurface.App,
        SetupSurface.Cli,
    ];

    private static readonly HashSet<string> AllowedTopKeys = new(StringComparer.Ordinal)
    {
        "version",
        "deviceKind",
        "language",
        "consent",
        "skipped",
        "completedOnce",
        "drafts",
    };

    private static readonly HashSet<string> AllowedDraftKeys = new(StringComparer.Ordinal)
    {
        "step",
        "selectedClients",
        "deviceKind",
        "desktopApps",
    };

    public static string WireValue(this SetupStepId step) => step switch
    {
        SetupStepId.Welcome => "welcome",
        SetupStepId.Device => "device",
        SetupStepId.AppOffer => "app-offer",
        SetupStepId.Service => "service",
        SetupStepId.Command => "command",
        SetupStepId.Browser => "browser",
        SetupStepId.Clients => "clients",
        SetupStepId.Consent => "consent",
        SetupStepId.Permissions => "permissions",
        SetupStepId.Check => "check",
        SetupStepId.Done => "done",
        _ => throw new ArgumentOutOfRangeException(nameof(step)),
    };

    public static bool TryParseStepId(string? raw, out SetupStepId step)
    {
        switch (raw)
        {
            case "welcome": step = SetupStepId.Welcome; return true;
            case "device": step = SetupStepId.Device; return true;
            case "app-offer": step = SetupStepId.AppOffer; return true;
            case "service": step = SetupStepId.Service; return true;
            case "command": step = SetupStepId.Command; return true;
            case "browser": step = SetupStepId.Browser; return true;
            case "clients": step = SetupStepId.Clients; return true;
            case "consent": step = SetupStepId.Consent; return true;
            case "permissions": step = SetupStepId.Permissions; return true;
            case "check": step = SetupStepId.Check; return true;
            case "done": step = SetupStepId.Done; return true;
            default: step = default; return false;
        }
    }

    public static string WireValue(this SetupWriter writer) => writer switch
    {
        SetupWriter.App => "app",
        SetupWriter.Cli => "cli",
        SetupWriter.AppLegacy => "app-legacy",
        _ => throw new ArgumentOutOfRangeException(nameof(writer)),
    };

    public static bool TryParseWriter(string? raw, out SetupWriter writer)
    {
        switch (raw)
        {
            case "app": writer = SetupWriter.App; return true;
            case "cli": writer = SetupWriter.Cli; return true;
            case "app-legacy": writer = SetupWriter.AppLegacy; return true;
            default: writer = default; return false;
        }
    }

    public static string WireValue(this SetupSurface surface) => surface switch
    {
        SetupSurface.App => "app",
        SetupSurface.Cli => "cli",
        _ => throw new ArgumentOutOfRangeException(nameof(surface)),
    };

    public static bool TryParseSurface(string? raw, out SetupSurface surface)
    {
        switch (raw)
        {
            case "app": surface = SetupSurface.App; return true;
            case "cli": surface = SetupSurface.Cli; return true;
            default: surface = default; return false;
        }
    }

    public static string WireValue(this SetupDeviceKind kind) => kind switch
    {
        SetupDeviceKind.Personal => "personal",
        SetupDeviceKind.Server => "server",
        _ => throw new ArgumentOutOfRangeException(nameof(kind)),
    };

    public static bool TryParseDeviceKind(string? raw, out SetupDeviceKind kind)
    {
        switch (raw)
        {
            case "personal": kind = SetupDeviceKind.Personal; return true;
            case "server": kind = SetupDeviceKind.Server; return true;
            default: kind = default; return false;
        }
    }

    public static string WireValue(this SetupLanguage language) => language switch
    {
        SetupLanguage.En => "en",
        SetupLanguage.Es => "es",
        _ => throw new ArgumentOutOfRangeException(nameof(language)),
    };

    public static bool TryParseLanguage(string? raw, out SetupLanguage language)
    {
        switch (raw)
        {
            case "en": language = SetupLanguage.En; return true;
            case "es": language = SetupLanguage.Es; return true;
            default: language = default; return false;
        }
    }

    public static string WireValue(this SetupLegacyFlagOutcome outcome) => outcome switch
    {
        SetupLegacyFlagOutcome.None => "none",
        SetupLegacyFlagOutcome.WriteCompleted => "write-completed",
        SetupLegacyFlagOutcome.FinishRow => "finish-row",
        _ => throw new ArgumentOutOfRangeException(nameof(outcome)),
    };

    public static SetupSurface DraftSurfaceOf(SetupWriter writer) =>
        writer == SetupWriter.Cli ? SetupSurface.Cli : SetupSurface.App;

    /// <summary>Format <paramref name="utc"/> as a canonical UTC second stamp (<c>YYYY-MM-DDTHH:MM:SSZ</c>).</summary>
    public static string FormatStamp(DateTimeOffset utc) =>
        utc.ToUniversalTime().ToString("yyyy-MM-dd'T'HH:mm:ss'Z'", CultureInfo.InvariantCulture);

    /// <summary>True for a fixed-width UTC second stamp naming a real Gregorian instant.</summary>
    public static bool IsValidSetupStamp(string? text)
    {
        if (text is null || text.Length != 20)
        {
            return false;
        }
        if (text[4] != '-' || text[7] != '-' || text[10] != 'T' || text[13] != ':' || text[16] != ':' || text[19] != 'Z')
        {
            return false;
        }
        if (!TryParseAsciiDigits(text, 0, 4, out var year)
            || !TryParseAsciiDigits(text, 5, 2, out var month)
            || !TryParseAsciiDigits(text, 8, 2, out var day)
            || !TryParseAsciiDigits(text, 11, 2, out var hour)
            || !TryParseAsciiDigits(text, 14, 2, out var minute)
            || !TryParseAsciiDigits(text, 17, 2, out var second))
        {
            return false;
        }
        if (month < 1 || month > 12 || hour >= 24 || minute >= 60 || second >= 60)
        {
            return false;
        }
        return day >= 1 && day <= DaysInMonth(year, month);
    }

    public static bool IsValidClientId(string? id)
    {
        if (string.IsNullOrEmpty(id) || id.Length > 40)
        {
            return false;
        }
        if (id[0] < 'a' || id[0] > 'z')
        {
            return false;
        }
        for (var i = 1; i < id.Length; i++)
        {
            var c = id[i];
            if (!((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-'))
            {
                return false;
            }
        }
        return true;
    }

    /// <summary>
    /// Strictly parse UTF-8 bytes of <c>setup-record.json</c> (refusing UTF-8 BOM,
    /// duplicate keys, oversized payloads, unknown fields, non-whole versions, and
    /// invalid timestamps). Never throws.
    /// </summary>
    public static SetupRecordCheckResult Parse(ReadOnlySpan<byte> utf8Bytes)
    {
        if (utf8Bytes.Length > MaxBytes)
        {
            return SetupRecordCheckResult.Invalid($"record exceeds {MaxBytes} bytes");
        }
        if (utf8Bytes.Length == 0)
        {
            return SetupRecordCheckResult.Malformed("empty input");
        }
        if (utf8Bytes.Length >= 3 && utf8Bytes[0] == 0xEF && utf8Bytes[1] == 0xBB && utf8Bytes[2] == 0xBF)
        {
            return SetupRecordCheckResult.Malformed("UTF-8 BOM is not allowed");
        }

        using var doc = StrictJson.ParseStrict(utf8Bytes, maxDepth: 16);
        if (doc is null)
        {
            return SetupRecordCheckResult.Malformed("not valid JSON");
        }
        return CheckElement(doc.RootElement);
    }

    public static SetupRecordCheckResult Parse(string text) =>
        Parse(Encoding.UTF8.GetBytes(text));

    public static SetupRecordCheckResult CheckElement(JsonElement root)
    {
        if (root.ValueKind != JsonValueKind.Object)
        {
            return SetupRecordCheckResult.Invalid("record: is not an object");
        }

        if (!root.TryGetProperty("version", out var versionEl)
            || !StrictJson.TryGetSafeInt64(versionEl, out var versionLong))
        {
            return SetupRecordCheckResult.Invalid($"version: is not {CurrentVersion}");
        }
        if (versionLong > CurrentVersion)
        {
            return SetupRecordCheckResult.UnsupportedVersion(
                $"version {versionLong} is newer than this build reads ({CurrentVersion})");
        }
        if (versionLong != CurrentVersion)
        {
            return SetupRecordCheckResult.Invalid($"version: is not {CurrentVersion}");
        }

        foreach (var prop in root.EnumerateObject())
        {
            if (!AllowedTopKeys.Contains(prop.Name))
            {
                return SetupRecordCheckResult.Invalid($"record: has an unknown field \"{prop.Name}\"");
            }
        }

        SetupAnswer<SetupDeviceKind>? deviceKind = null;
        if (root.TryGetProperty("deviceKind", out var dkEl))
        {
            var (stamp, err) = ParseStamp(dkEl, "deviceKind", extraKeys: ["value"]);
            if (err is not null || stamp is null) return SetupRecordCheckResult.Invalid(err ?? "deviceKind: invalid");
            if (!dkEl.TryGetProperty("value", out var vEl)
                || vEl.ValueKind != JsonValueKind.String
                || !TryParseDeviceKind(vEl.GetString(), out var kind))
            {
                return SetupRecordCheckResult.Invalid("deviceKind.value: is not one of personal, server");
            }
            deviceKind = new SetupAnswer<SetupDeviceKind>(kind, stamp);
        }

        SetupAnswer<SetupLanguage>? language = null;
        if (root.TryGetProperty("language", out var langEl))
        {
            var (stamp, err) = ParseStamp(langEl, "language", extraKeys: ["value"]);
            if (err is not null || stamp is null) return SetupRecordCheckResult.Invalid(err ?? "language: invalid");
            if (!langEl.TryGetProperty("value", out var vEl)
                || vEl.ValueKind != JsonValueKind.String
                || !TryParseLanguage(vEl.GetString(), out var lang))
            {
                return SetupRecordCheckResult.Invalid("language.value: is not one of en, es");
            }
            language = new SetupAnswer<SetupLanguage>(lang, stamp);
        }

        SetupConsent? consent = null;
        if (root.TryGetProperty("consent", out var consentEl))
        {
            var (stamp, err) = ParseStamp(consentEl, "consent", extraKeys: ["defaultsVersion", "desktopApps"]);
            if (err is not null || stamp is null) return SetupRecordCheckResult.Invalid(err ?? "consent: invalid");
            if (!consentEl.TryGetProperty("defaultsVersion", out var dvEl)
                || !StrictJson.TryGetSafeInt64(dvEl, out var dvLong)
                || dvLong < 1
                || dvLong > int.MaxValue)
            {
                return SetupRecordCheckResult.Invalid("consent.defaultsVersion: is not a whole number of 1 or more");
            }
            if (!consentEl.TryGetProperty("desktopApps", out var daEl)
                || daEl.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
            {
                return SetupRecordCheckResult.Invalid("consent.desktopApps: is not true or false");
            }
            consent = new SetupConsent((int)dvLong, daEl.GetBoolean(), stamp);
        }

        Dictionary<SetupStepId, SetupStamp>? skipped = null;
        if (root.TryGetProperty("skipped", out var skippedEl))
        {
            if (skippedEl.ValueKind != JsonValueKind.Object)
            {
                return SetupRecordCheckResult.Invalid("skipped: is not an object");
            }
            skipped = new Dictionary<SetupStepId, SetupStamp>();
            foreach (var prop in skippedEl.EnumerateObject())
            {
                if (!TryParseStepId(prop.Name, out var stepId))
                {
                    return SetupRecordCheckResult.Invalid($"skipped: has an unknown field \"{prop.Name}\"");
                }
                var (stamp, err) = ParseStamp(prop.Value, $"skipped.{prop.Name}", extraKeys: []);
                if (err is not null || stamp is null)
                {
                    return SetupRecordCheckResult.Invalid(err ?? $"skipped.{prop.Name}: invalid");
                }
                skipped[stepId] = stamp;
            }
        }

        SetupStamp? completedOnce = null;
        if (root.TryGetProperty("completedOnce", out var compEl))
        {
            var (stamp, err) = ParseStamp(compEl, "completedOnce", extraKeys: []);
            if (err is not null || stamp is null)
            {
                return SetupRecordCheckResult.Invalid(err ?? "completedOnce: invalid");
            }
            completedOnce = stamp;
        }

        Dictionary<SetupSurface, SetupDraft>? drafts = null;
        if (root.TryGetProperty("drafts", out var draftsEl))
        {
            if (draftsEl.ValueKind != JsonValueKind.Object)
            {
                return SetupRecordCheckResult.Invalid("drafts: is not an object");
            }
            drafts = new Dictionary<SetupSurface, SetupDraft>();
            foreach (var prop in draftsEl.EnumerateObject())
            {
                if (!TryParseSurface(prop.Name, out var surface))
                {
                    return SetupRecordCheckResult.Invalid($"drafts: has an unknown field \"{prop.Name}\"");
                }
                var (draft, err) = ParseDraft(prop.Value, $"drafts.{prop.Name}");
                if (err is not null || draft is null)
                {
                    return SetupRecordCheckResult.Invalid(err ?? $"drafts.{prop.Name}: invalid");
                }
                drafts[surface] = draft;
            }
        }

        return SetupRecordCheckResult.Ok(new SetupRecord(
            DeviceKind: deviceKind,
            Language: language,
            Consent: consent,
            Skipped: skipped,
            CompletedOnce: completedOnce,
            Drafts: drafts));
    }

    /// <summary>
    /// Encode <paramref name="record"/> in canonical fixed schema key order with 2-space
    /// indentation and a trailing newline (UTF-8, no BOM).
    /// </summary>
    public static byte[] Encode(SetupRecord record)
    {
        ArgumentNullException.ThrowIfNull(record);
        var sb = new StringBuilder(256);
        sb.Append("{\n");
        var topParts = new List<string>
        {
            $"  \"version\": {CurrentVersion.ToString(CultureInfo.InvariantCulture)}",
        };

        if (record.DeviceKind is { } dk)
        {
            topParts.Add(
                "  \"deviceKind\": {\n" +
                $"    \"value\": {StrictJson.EncodeStringLiteral(dk.Value.WireValue())},\n" +
                $"    \"by\": {StrictJson.EncodeStringLiteral(dk.Stamp.By.WireValue())},\n" +
                $"    \"at\": {StrictJson.EncodeStringLiteral(dk.Stamp.At)}\n" +
                "  }");
        }
        if (record.Language is { } lang)
        {
            topParts.Add(
                "  \"language\": {\n" +
                $"    \"value\": {StrictJson.EncodeStringLiteral(lang.Value.WireValue())},\n" +
                $"    \"by\": {StrictJson.EncodeStringLiteral(lang.Stamp.By.WireValue())},\n" +
                $"    \"at\": {StrictJson.EncodeStringLiteral(lang.Stamp.At)}\n" +
                "  }");
        }
        if (record.Consent is { } consent)
        {
            topParts.Add(
                "  \"consent\": {\n" +
                $"    \"defaultsVersion\": {consent.DefaultsVersion.ToString(CultureInfo.InvariantCulture)},\n" +
                $"    \"desktopApps\": {(consent.DesktopApps ? "true" : "false")},\n" +
                $"    \"by\": {StrictJson.EncodeStringLiteral(consent.Stamp.By.WireValue())},\n" +
                $"    \"at\": {StrictJson.EncodeStringLiteral(consent.Stamp.At)}\n" +
                "  }");
        }
        if (record.Skipped is { Count: > 0 } skipped)
        {
            var stepEntries = new List<string>();
            foreach (var step in OrderedSteps)
            {
                if (!skipped.TryGetValue(step, out var st)) continue;
                stepEntries.Add(
                    $"    {StrictJson.EncodeStringLiteral(step.WireValue())}: {{\n" +
                    $"      \"by\": {StrictJson.EncodeStringLiteral(st.By.WireValue())},\n" +
                    $"      \"at\": {StrictJson.EncodeStringLiteral(st.At)}\n" +
                    "    }");
            }
            if (stepEntries.Count > 0)
            {
                topParts.Add("  \"skipped\": {\n" + string.Join(",\n", stepEntries) + "\n  }");
            }
        }
        if (record.CompletedOnce is { } comp)
        {
            topParts.Add(
                "  \"completedOnce\": {\n" +
                $"    \"by\": {StrictJson.EncodeStringLiteral(comp.By.WireValue())},\n" +
                $"    \"at\": {StrictJson.EncodeStringLiteral(comp.At)}\n" +
                "  }");
        }
        if (record.Drafts is { Count: > 0 } drafts)
        {
            var surfaceEntries = new List<string>();
            foreach (var surface in OrderedSurfaces)
            {
                if (!drafts.TryGetValue(surface, out var d)) continue;
                var dFields = new List<string>
                {
                    $"      \"step\": {StrictJson.EncodeStringLiteral(d.Step.WireValue())}",
                };
                if (d.SelectedClients is not null)
                {
                    if (d.SelectedClients.Count == 0)
                    {
                        dFields.Add("      \"selectedClients\": []");
                    }
                    else
                    {
                        var items = d.SelectedClients.Select(c => $"        {StrictJson.EncodeStringLiteral(c)}");
                        dFields.Add("      \"selectedClients\": [\n" + string.Join(",\n", items) + "\n      ]");
                    }
                }
                if (d.DeviceKind is { } dKind)
                {
                    dFields.Add($"      \"deviceKind\": {StrictJson.EncodeStringLiteral(dKind.WireValue())}");
                }
                if (d.DesktopApps is { } dApps)
                {
                    dFields.Add($"      \"desktopApps\": {(dApps ? "true" : "false")}");
                }
                surfaceEntries.Add(
                    $"    {StrictJson.EncodeStringLiteral(surface.WireValue())}: {{\n" +
                    string.Join(",\n", dFields) + "\n" +
                    "    }");
            }
            if (surfaceEntries.Count > 0)
            {
                topParts.Add("  \"drafts\": {\n" + string.Join(",\n", surfaceEntries) + "\n  }");
            }
        }

        sb.Append(string.Join(",\n", topParts));
        sb.Append("\n}\n");
        return Encoding.UTF8.GetBytes(sb.ToString());
    }

    /// <summary>
    /// Apply <paramref name="update"/> to <paramref name="current"/> following RFC 0024
    /// section 2.4 conflict rules: newest <c>at</c> wins (equal <c>at</c> favors update),
    /// <c>completedOnce</c> preserves the first completion, and each surface edits only its own draft.
    /// </summary>
    public static SetupRecord Merge(SetupRecord? current, SetupRecordUpdate update)
    {
        ArgumentNullException.ThrowIfNull(update);
        var baseRec = current ?? SetupRecord.Empty;
        var stamp = new SetupStamp(update.By, update.At);
        bool Wins(SetupStamp? stored) => stored is null || string.CompareOrdinal(stored.At, update.At) <= 0;

        var deviceKind = update.DeviceKind is { } kind && Wins(baseRec.DeviceKind?.Stamp)
            ? new SetupAnswer<SetupDeviceKind>(kind, stamp)
            : baseRec.DeviceKind;

        var language = baseRec.Language;
        if (update.Language is { Kind: not SetupLanguageChangeKind.Unchanged } langChange
            && Wins(baseRec.Language?.Stamp))
        {
            language = langChange.Kind == SetupLanguageChangeKind.Set && langChange.Value is { } langVal
                ? new SetupAnswer<SetupLanguage>(langVal, stamp)
                : null;
        }

        var consent = update.Consent is { } consentIn && Wins(baseRec.Consent?.Stamp)
            ? new SetupConsent(consentIn.DefaultsVersion, consentIn.DesktopApps, stamp)
            : baseRec.Consent;

        var skipped = baseRec.Skipped is not null
            ? new Dictionary<SetupStepId, SetupStamp>(baseRec.Skipped)
            : new Dictionary<SetupStepId, SetupStamp>();
        if (update.Skip is not null)
        {
            foreach (var step in update.Skip)
            {
                skipped.TryGetValue(step, out var existing);
                if (Wins(existing))
                {
                    skipped[step] = stamp;
                }
            }
        }

        var completedOnce = baseRec.CompletedOnce ?? (update.CompletedOnce ? stamp : null);

        var drafts = baseRec.Drafts is not null
            ? new Dictionary<SetupSurface, SetupDraft>(baseRec.Drafts)
            : new Dictionary<SetupSurface, SetupDraft>();
        var ownSurface = DraftSurfaceOf(update.By);
        if (update.Draft is { Kind: SetupDraftChangeKind.Remove })
        {
            drafts.Remove(ownSurface);
        }
        else if (update.Draft is { Kind: SetupDraftChangeKind.Set, Draft: not null } setDraft)
        {
            drafts[ownSurface] = setDraft.Draft;
        }

        return new SetupRecord(
            DeviceKind: deviceKind,
            Language: language,
            Consent: consent,
            Skipped: skipped.Count == 0 ? null : skipped,
            CompletedOnce: completedOnce,
            Drafts: drafts.Count == 0 ? null : drafts);
    }

    public static SetupConsent? EffectiveConsent(SetupRecord? record, int defaultsVersion = CurrentConsentDefaultsVersion) =>
        record?.Consent is { } consent && consent.DefaultsVersion >= defaultsVersion ? consent : null;

    public static SetupStepState EvaluateStepState(
        SetupStepId step,
        SetupRecord? record,
        int defaultsVersion,
        bool? factsDone)
    {
        var skippedMark = record?.Skipped is not null && record.Skipped.ContainsKey(step);
        switch (step)
        {
            case SetupStepId.Welcome:
                return new SetupStepState(Done: true, Skipped: false);
            case SetupStepId.Device:
            case SetupStepId.Consent:
            {
                var answer = step == SetupStepId.Device
                    ? record?.DeviceKind?.Stamp
                    : EffectiveConsent(record, defaultsVersion)?.Stamp;
                return answer is not null
                    ? new SetupStepState(Done: true, Skipped: false, DoneBy: answer)
                    : new SetupStepState(Done: false, Skipped: skippedMark);
            }
            default:
            {
                var done = factsDone == true;
                return new SetupStepState(Done: done, Skipped: skippedMark && !done);
            }
        }
    }

    public static SetupDraft? FilterDraftChoices(
        SetupRecord? record,
        SetupSurface surface,
        int defaultsVersion = CurrentConsentDefaultsVersion)
    {
        if (record?.Drafts is null || !record.Drafts.TryGetValue(surface, out var draft))
        {
            return null;
        }
        var deviceKind = record.DeviceKind is not null ? null : draft.DeviceKind;
        var desktopApps = EffectiveConsent(record, defaultsVersion) is not null ? null : draft.DesktopApps;
        return draft with { DeviceKind = deviceKind, DesktopApps = desktopApps };
    }

    public static SetupLegacyFlagOutcome EvaluateLegacyFlag(
        bool flagSet,
        bool requiredStepsDone,
        SetupRecord? record)
    {
        if (!flagSet || record?.CompletedOnce is not null)
        {
            return SetupLegacyFlagOutcome.None;
        }
        return requiredStepsDone
            ? SetupLegacyFlagOutcome.WriteCompleted
            : SetupLegacyFlagOutcome.FinishRow;
    }

    public static SetupRecordUpdate CreateLegacyCompletionUpdate(string at) =>
        new(By: SetupWriter.AppLegacy, At: at, CompletedOnce: true);

    /// <summary>
    /// Resolve the platform setup record directory matching <c>src/util/setup-dir.ts</c>
    /// and <c>test/fixtures/setup-record/paths.json</c>.
    /// </summary>
    public static string ResolveSetupDirectory(
        string platform,
        IReadOnlyDictionary<string, string?> env,
        string home)
    {
        if (string.Equals(platform, "darwin", StringComparison.Ordinal))
        {
            return JoinPosix(home, "Library", "Application Support", "Browxai");
        }
        if (string.Equals(platform, "win32", StringComparison.Ordinal))
        {
            env.TryGetValue("APPDATA", out var rawAppData);
            var appData = rawAppData?.Trim();
            var baseDir = !string.IsNullOrEmpty(appData) && IsWin32Absolute(appData)
                ? appData
                : JoinWin32(home, "AppData", "Roaming");
            return JoinWin32(baseDir, "browxai");
        }
        env.TryGetValue("XDG_CONFIG_HOME", out var rawXdg);
        var xdg = rawXdg?.Trim();
        var posixBase = !string.IsNullOrEmpty(xdg) && xdg.StartsWith('/')
            ? xdg
            : JoinPosix(home, ".config");
        return JoinPosix(posixBase, "browxai");
    }

    public static bool RecordsStructurallyEqual(SetupRecord? a, SetupRecord? b)
    {
        if (ReferenceEquals(a, b)) return true;
        if (a is null || b is null) return false;
        if (a.DeviceKind != b.DeviceKind) return false;
        if (a.Language != b.Language) return false;
        if (a.Consent != b.Consent) return false;
        if (a.CompletedOnce != b.CompletedOnce) return false;
        if (!SkippedEqual(a.Skipped, b.Skipped)) return false;
        if (!DraftsEqual(a.Drafts, b.Drafts)) return false;
        return true;
    }

    public static bool DraftsStructurallyEqual(SetupDraft? a, SetupDraft? b)
    {
        if (ReferenceEquals(a, b)) return true;
        if (a is null || b is null) return false;
        if (a.Step != b.Step || a.DeviceKind != b.DeviceKind || a.DesktopApps != b.DesktopApps) return false;
        if (a.SelectedClients is null && b.SelectedClients is null) return true;
        if (a.SelectedClients is null || b.SelectedClients is null) return false;
        return a.SelectedClients.SequenceEqual(b.SelectedClients, StringComparer.Ordinal);
    }

    private static bool SkippedEqual(
        IReadOnlyDictionary<SetupStepId, SetupStamp>? a,
        IReadOnlyDictionary<SetupStepId, SetupStamp>? b)
    {
        var aEmpty = a is null || a.Count == 0;
        var bEmpty = b is null || b.Count == 0;
        if (aEmpty && bEmpty) return true;
        if (aEmpty || bEmpty || a!.Count != b!.Count) return false;
        foreach (var (k, v) in a)
        {
            if (!b.TryGetValue(k, out var ov) || v != ov) return false;
        }
        return true;
    }

    private static bool DraftsEqual(
        IReadOnlyDictionary<SetupSurface, SetupDraft>? a,
        IReadOnlyDictionary<SetupSurface, SetupDraft>? b)
    {
        var aEmpty = a is null || a.Count == 0;
        var bEmpty = b is null || b.Count == 0;
        if (aEmpty && bEmpty) return true;
        if (aEmpty || bEmpty || a!.Count != b!.Count) return false;
        foreach (var (k, v) in a)
        {
            if (!b.TryGetValue(k, out var ov) || !DraftsStructurallyEqual(v, ov)) return false;
        }
        return true;
    }

    private static (SetupStamp? Stamp, string? Error) ParseStamp(
        JsonElement el,
        string place,
        IReadOnlyList<string> extraKeys)
    {
        if (el.ValueKind != JsonValueKind.Object)
        {
            return (null, $"{place}: is not an object");
        }
        var allowed = new HashSet<string>(extraKeys, StringComparer.Ordinal) { "by", "at" };
        foreach (var prop in el.EnumerateObject())
        {
            if (!allowed.Contains(prop.Name))
            {
                return (null, $"{place}: has an unknown field \"{prop.Name}\"");
            }
        }
        if (!el.TryGetProperty("by", out var byEl)
            || byEl.ValueKind != JsonValueKind.String
            || !TryParseWriter(byEl.GetString(), out var by))
        {
            return (null, $"{place}.by: is not one of app, cli, app-legacy");
        }
        if (!el.TryGetProperty("at", out var atEl)
            || atEl.ValueKind != JsonValueKind.String
            || !IsValidSetupStamp(atEl.GetString()))
        {
            return (null, $"{place}.at: is not a UTC time like 2026-12-06T10:02:11Z");
        }
        return (new SetupStamp(by, atEl.GetString()!), null);
    }

    private static (SetupDraft? Draft, string? Error) ParseDraft(JsonElement el, string place)
    {
        if (el.ValueKind != JsonValueKind.Object)
        {
            return (null, $"{place}: is not an object");
        }
        foreach (var prop in el.EnumerateObject())
        {
            if (!AllowedDraftKeys.Contains(prop.Name))
            {
                return (null, $"{place}: has an unknown field \"{prop.Name}\"");
            }
        }
        if (!el.TryGetProperty("step", out var stepEl)
            || stepEl.ValueKind != JsonValueKind.String
            || !TryParseStepId(stepEl.GetString(), out var step))
        {
            return (null, $"{place}.step: is not a known step");
        }

        List<string>? selectedClients = null;
        if (el.TryGetProperty("selectedClients", out var clientsEl))
        {
            if (clientsEl.ValueKind != JsonValueKind.Array || clientsEl.GetArrayLength() > MaxDraftClients)
            {
                return (null, $"{place}.selectedClients: is not a list of at most {MaxDraftClients} client ids");
            }
            selectedClients = new List<string>(clientsEl.GetArrayLength());
            var seen = new HashSet<string>(StringComparer.Ordinal);
            foreach (var item in clientsEl.EnumerateArray())
            {
                if (item.ValueKind != JsonValueKind.String)
                {
                    return (null, $"{place}.selectedClients: holds something that is not a client id");
                }
                var id = item.GetString()!;
                if (!IsValidClientId(id))
                {
                    return (null, $"{place}.selectedClients: holds something that is not a client id");
                }
                if (!seen.Add(id))
                {
                    return (null, $"{place}.selectedClients: repeats an id");
                }
                selectedClients.Add(id);
            }
        }

        SetupDeviceKind? deviceKind = null;
        if (el.TryGetProperty("deviceKind", out var dkEl))
        {
            if (dkEl.ValueKind != JsonValueKind.String || !TryParseDeviceKind(dkEl.GetString(), out var dk))
            {
                return (null, $"{place}.deviceKind: is not one of personal, server");
            }
            deviceKind = dk;
        }

        bool? desktopApps = null;
        if (el.TryGetProperty("desktopApps", out var daEl))
        {
            if (daEl.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
            {
                return (null, $"{place}.desktopApps: is not true or false");
            }
            desktopApps = daEl.GetBoolean();
        }

        return (new SetupDraft(step, selectedClients, deviceKind, desktopApps), null);
    }

    private static bool TryParseAsciiDigits(string text, int start, int length, out int value)
    {
        value = 0;
        for (var i = 0; i < length; i++)
        {
            var c = text[start + i];
            if (c < '0' || c > '9') return false;
            value = (value * 10) + (c - '0');
        }
        return true;
    }

    private static int DaysInMonth(int year, int month) => month switch
    {
        2 => ((year % 4 == 0 && year % 100 != 0) || year % 400 == 0) ? 29 : 28,
        4 or 6 or 9 or 11 => 30,
        _ => 31,
    };

    private static bool IsWin32Absolute(string path) =>
        (path.Length >= 3 && char.IsAsciiLetter(path[0]) && path[1] == ':' && (path[2] == '\\' || path[2] == '/'))
        || path.StartsWith(@"\\", StringComparison.Ordinal);

    private static string JoinPosix(params string[] parts)
    {
        var result = string.Empty;
        foreach (var part in parts)
        {
            if (string.IsNullOrEmpty(part)) continue;
            if (string.IsNullOrEmpty(result))
            {
                result = part.TrimEnd('/');
                if (result.Length == 0) result = "/";
            }
            else
            {
                result = result == "/"
                    ? "/" + part.TrimStart('/')
                    : result.TrimEnd('/') + "/" + part.TrimStart('/');
            }
        }
        return result;
    }

    private static string JoinWin32(params string[] parts)
    {
        var result = string.Empty;
        foreach (var part in parts)
        {
            if (string.IsNullOrEmpty(part)) continue;
            var clean = part.Replace('/', '\\');
            if (string.IsNullOrEmpty(result))
            {
                result = clean.TrimEnd('\\');
            }
            else
            {
                result = result.TrimEnd('\\') + "\\" + clean.TrimStart('\\');
            }
        }
        return result;
    }
}
