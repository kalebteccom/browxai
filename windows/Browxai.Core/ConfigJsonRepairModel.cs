#nullable enable

using System;
using System.Collections.Generic;
using System.Linq;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace Browxai.Core;

public sealed record SavedCapabilityLists(IReadOnlyList<string>? User = null, IReadOnlyList<string>? Project = null)
{
    public (string Scope, IReadOnlyList<string> List)? Winning =>
        Project is not null ? ("project", Project) : User is not null ? ("user", User) : null;
}

public sealed record ConfigShapeError(string Code, string? Location = null)
{
    public static ConfigShapeError InvalidJson => new("invalid-json");
    public static ConfigShapeError RootNotObject => new("root-not-object");
    public static ConfigShapeError ScopeNotObject(string where) => new("scope-not-object", where);
    public static ConfigShapeError ListNotStrings(string where) => new("list-not-strings", where);
    public static ConfigShapeError BadMode(string where) => new("bad-mode", where);
}

public sealed record SavedConfigParseResult(SavedCapabilityLists? Lists, ConfigShapeError? Error)
{
    public bool IsSuccess => Error is null && Lists is not null;
    public static SavedConfigParseResult Ok(SavedCapabilityLists lists) => new(lists, null);
    public static SavedConfigParseResult Fail(ConfigShapeError error) => new(null, error);
}

public enum CapabilityRepairMode { AddMissing, RemoveList }

public sealed record CapabilityRepairPlan(
    CapabilityRepairMode Mode,
    IReadOnlyList<string> Added,
    bool ProjectListWins,
    byte[] Bytes)
{
    public string Text => Encoding.UTF8.GetString(Bytes);
}

public sealed record CapabilityRepairRefusal(string Code, string? Detail = null, ConfigShapeError? ShapeError = null)
{
    public static CapabilityRepairRefusal Malformed(ConfigShapeError shapeError) => new("malformed", shapeError.Location, shapeError);
    public static CapabilityRepairRefusal ConfigReadonly => new("config-readonly");
    public static CapabilityRepairRefusal NothingToRepair => new("nothing-to-repair");
    public static CapabilityRepairRefusal DuplicateKey(string path) => new("duplicate-key", path);
    public static CapabilityRepairRefusal UnknownCeilingName(string name) => new("unknown-ceiling-name", name);
    public static CapabilityRepairRefusal EditFailed => new("edit-failed");
}

public sealed record CapabilityRepairResult(CapabilityRepairPlan? Plan, CapabilityRepairRefusal? Refusal)
{
    public bool IsSuccess => Refusal is null && Plan is not null;
    public static CapabilityRepairResult Ok(CapabilityRepairPlan plan) => new(plan, null);
    public static CapabilityRepairResult Fail(CapabilityRepairRefusal refusal) => new(null, refusal);
}

public enum StoreOnlyOperationalKey { ActionTimeoutMs, DefaultDevice, DefaultViewport }

public sealed record StoreOnlyOperationalValues(
    int? ActionTimeoutMs = null,
    string? DefaultDevice = null,
    int? DefaultViewportWidth = null,
    int? DefaultViewportHeight = null);

public sealed record StoreOnlyKeyEditPlan(
    StoreOnlyOperationalKey Key,
    string ConfigKeyName,
    SettingRestart Restart,
    byte[] Bytes)
{
    public string Text => Encoding.UTF8.GetString(Bytes);
}

public sealed record StoreOnlyKeyEditResult(StoreOnlyKeyEditPlan? Plan, string? ErrorCode, string? Detail = null)
{
    public bool IsSuccess => ErrorCode is null && Plan is not null;
    public static StoreOnlyKeyEditResult Ok(StoreOnlyKeyEditPlan plan) => new(plan, null);
    public static StoreOnlyKeyEditResult Fail(string code, string? detail = null) => new(null, code, detail);
}

/// <summary>
/// Pure surgical <c>config.json</c> capability-list repair, shape validator, store-only
/// operational key editor, and backup retention policy matching Swift
/// <c>status-capability-write-model.swift</c>, <c>config-json-shapes.json</c>, and
/// <c>config-json-repair.json</c> (RFC 0020 W1-W16, RFC 0028 W3a).
/// </summary>
public static class ConfigJsonRepairModel
{
    public const int MaxConfigJsonBytes = 8 * 1024 * 1024;

    public static readonly IReadOnlyList<string> ConfigListKeys =
        ["testAttributes", "capabilities", "confirmRequired", "allowedOrigins", "blockedOrigins", "hideOverlaySelectors", "plugins"];

    public static readonly IReadOnlyList<(string Key, IReadOnlyList<string> Modes)> ConfigModeKeys =
    [
        ("toolList", ["all", "enabled"]),
        ("toolProfile", ["full", "core", "agy-compact"]),
        ("chromiumSandbox", ["auto", "on", "off"]),
    ];

    /// <summary>
    /// Compute the sorted capability names in <paramref name="ceiling"/> that are currently masked
    /// (absent) from <paramref name="currentUserCapabilities"/> and will be unmasked by a repair.
    /// </summary>
    public static IReadOnlyList<string> ComputeUnmaskedCapabilities(
        IReadOnlyList<string>? currentUserCapabilities,
        IReadOnlyList<string> ceiling)
    {
        ArgumentNullException.ThrowIfNull(ceiling);
        if (currentUserCapabilities is null)
        {
            return [];
        }
        var existing = new HashSet<string>(currentUserCapabilities, StringComparer.Ordinal);
        return ceiling
            .Where(name => !string.IsNullOrWhiteSpace(name) && !existing.Contains(name))
            .Distinct(StringComparer.Ordinal)
            .OrderBy(name => name, StringComparer.Ordinal)
            .ToList();
    }

    /// <summary>
    /// Filter <see cref="ComputeUnmaskedCapabilities"/> to the <c>HumanGate</c> capabilities whose
    /// unmasking requires owner authentication (RFC 0020 §9.1).
    /// </summary>
    public static IReadOnlyList<string> ComputeUnmaskedHumanGateCapabilities(
        IReadOnlyList<string>? currentUserCapabilities,
        IReadOnlyList<string> ceiling) =>
        ComputeUnmaskedCapabilities(currentUserCapabilities, ceiling)
            .Where(name => Capabilities.TierOf(name)?.TurningOnNeedsOwnerAuth() == true)
            .ToList();

    /// <summary>
    /// Deterministic SHA-256 change digest binding a host-verified <see cref="OwnerAuthProof"/> to
    /// a specific <c>config.json</c> capability repair target, mode, and set of unmasked capabilities.
    /// </summary>
    public static string ComputeCapabilityRepairDigest(
        string configPath,
        CapabilityRepairMode mode,
        IReadOnlyList<string> unmaskedCapabilities)
    {
        ArgumentNullException.ThrowIfNull(unmaskedCapabilities);
        var normalizedPath = (configPath ?? string.Empty).Trim().Replace('/', '\\').ToLowerInvariant();
        var sortedUnmasked = unmaskedCapabilities
            .Where(name => !string.IsNullOrWhiteSpace(name))
            .Distinct(StringComparer.Ordinal)
            .OrderBy(name => name, StringComparer.Ordinal);
        var payload = $"browxai-config-repair-v1\npath:{normalizedPath}\nmode:{mode}\nunmasked:{string.Join(",", sortedUnmasked)}\n";
        return Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(payload)));
    }

    public static SavedConfigParseResult ParseSavedConfig(string text) =>
        ParseSavedConfig(Encoding.UTF8.GetBytes(text));

    public static SavedConfigParseResult ParseSavedConfig(ReadOnlySpan<byte> utf8Bytes)
    {
        using var doc = ParseStrictSyntaxAllowDuplicateKeys(utf8Bytes);
        if (doc is null) return SavedConfigParseResult.Fail(ConfigShapeError.InvalidJson);
        if (doc.RootElement.ValueKind != JsonValueKind.Object) return SavedConfigParseResult.Fail(ConfigShapeError.RootNotObject);

        var rootProps = LastWinsProperties(doc.RootElement);
        IReadOnlyList<string>? userCaps = null;
        IReadOnlyList<string>? projectCaps = null;

        foreach (var scope in new[] { "user", "project" })
        {
            if (!rootProps.TryGetValue(scope, out var rawScope)) continue;
            if (rawScope.ValueKind != JsonValueKind.Object) return SavedConfigParseResult.Fail(ConfigShapeError.ScopeNotObject(scope));
            var layer = LastWinsProperties(rawScope);
            foreach (var listKey in ConfigListKeys)
            {
                if (layer.TryGetValue(listKey, out var v) && TryGetStringList(v) is null)
                    return SavedConfigParseResult.Fail(ConfigShapeError.ListNotStrings($"{scope}.{listKey}"));
            }
            foreach (var (modeKey, modes) in ConfigModeKeys)
            {
                if (layer.TryGetValue(modeKey, out var v)
                    && (v.ValueKind != JsonValueKind.String || !modes.Contains(v.GetString()!, StringComparer.Ordinal)))
                {
                    return SavedConfigParseResult.Fail(ConfigShapeError.BadMode($"{scope}.{modeKey}"));
                }
            }
            var caps = layer.TryGetValue("capabilities", out var capsEl) ? TryGetStringList(capsEl) : null;
            if (scope == "user") userCaps = caps; else projectCaps = caps;
        }
        return SavedConfigParseResult.Ok(new SavedCapabilityLists(userCaps, projectCaps));
    }

    public static StoreOnlyOperationalValues ReadStoreOnlyOperationalValues(ReadOnlySpan<byte> utf8Bytes)
    {
        if (utf8Bytes.IsEmpty) return new StoreOnlyOperationalValues();
        using var doc = ParseStrictSyntaxAllowDuplicateKeys(utf8Bytes);
        if (doc is null || doc.RootElement.ValueKind != JsonValueKind.Object) return new StoreOnlyOperationalValues();
        var rootProps = LastWinsProperties(doc.RootElement);
        if (!rootProps.TryGetValue("user", out var rawUser) || rawUser.ValueKind != JsonValueKind.Object)
            return new StoreOnlyOperationalValues();
        var userProps = LastWinsProperties(rawUser);

        int? timeoutMs = null;
        if (userProps.TryGetValue("actionTimeoutMs", out var rawTimeout))
        {
            var res = SettingsValidators.ValidateJsonValue("action-timeout-ms", rawTimeout);
            if (res.IsValid) timeoutMs = res.Value!.IntValue;
        }

        string? defaultDevice = null;
        if (userProps.TryGetValue("defaultDevice", out var rawDevice))
        {
            var res = SettingsValidators.ValidateJsonValue("non-empty-string", rawDevice);
            if (res.IsValid) defaultDevice = res.Value!.StringValue;
        }

        int? vpW = null;
        int? vpH = null;
        if (userProps.TryGetValue("defaultViewport", out var rawVp))
        {
            var res = SettingsValidators.ValidateJsonValue("viewport", rawVp);
            if (res.IsValid)
            {
                vpW = res.Value!.ViewportWidth;
                vpH = res.Value!.ViewportHeight;
            }
        }

        return new StoreOnlyOperationalValues(timeoutMs, defaultDevice, vpW, vpH);
    }

    public static CapabilityRepairResult PlanCapabilityRepair(
        ReadOnlySpan<byte> savedBytes,
        IReadOnlyList<string> ceiling,
        CapabilityRepairMode mode,
        bool configReadonly)
    {
        if (configReadonly) return CapabilityRepairResult.Fail(CapabilityRepairRefusal.ConfigReadonly);
        var parsed = ParseSavedConfig(savedBytes);
        if (!parsed.IsSuccess) return CapabilityRepairResult.Fail(CapabilityRepairRefusal.Malformed(parsed.Error!));
        var lists = parsed.Lists!;

        var ceilingNames = new List<string>(ceiling.Count);
        var seenCeiling = new HashSet<string>(StringComparer.Ordinal);
        foreach (var name in ceiling)
        {
            if (!seenCeiling.Add(name)) continue;
            if (Capabilities.TierOf(name) is null) return CapabilityRepairResult.Fail(CapabilityRepairRefusal.UnknownCeilingName(name));
            ceilingNames.Add(name);
        }

        if (lists.User is null) return CapabilityRepairResult.Fail(CapabilityRepairRefusal.NothingToRepair);
        var userList = lists.User;
        var missing = ceilingNames.Where(name => !userList.Contains(name, StringComparer.Ordinal)).ToList();
        if (mode == CapabilityRepairMode.AddMissing && missing.Count == 0)
            return CapabilityRepairResult.Fail(CapabilityRepairRefusal.NothingToRepair);

        var bytes = savedBytes.ToArray();
        var scanner = new JsonSpanScanner(bytes);
        var rootMembers = scanner.Members(scanner.SkipSpace(0));
        if (rootMembers is null) return CapabilityRepairResult.Fail(CapabilityRepairRefusal.EditFailed);

        var (userMember, userDup) = SoleMember(rootMembers, "user", "user");
        if (userDup is not null) return CapabilityRepairResult.Fail(userDup);
        if (userMember is null) return CapabilityRepairResult.Fail(CapabilityRepairRefusal.EditFailed);

        var userMembers = scanner.Members(userMember.ValueStart);
        if (userMembers is null) return CapabilityRepairResult.Fail(CapabilityRepairRefusal.EditFailed);

        var (capsMember, capsDup) = SoleMember(userMembers, "capabilities", "user.capabilities");
        if (capsDup is not null) return CapabilityRepairResult.Fail(capsDup);
        if (capsMember is null) return CapabilityRepairResult.Fail(CapabilityRepairRefusal.EditFailed);

        byte[] newBytes;
        IReadOnlyList<string>? expectedUser;
        if (mode == CapabilityRepairMode.AddMissing)
        {
            var merged = userList.Concat(missing).ToList();
            expectedUser = merged;
            newBytes = SpliceBytes(bytes, capsMember.ValueStart, capsMember.ValueEnd, Encoding.UTF8.GetBytes(StrictJson.EncodeStringArray(merged)));
        }
        else
        {
            expectedUser = null;
            var index = userMembers.FindIndex(m => m == capsMember);
            if (index < 0) return CapabilityRepairResult.Fail(CapabilityRepairRefusal.EditFailed);
            newBytes = RemoveMemberBytes(bytes, userMembers, index, userMember.ValueStart, userMember.ValueEnd);
        }

        var afterParse = ParseSavedConfig(newBytes);
        if (!afterParse.IsSuccess
            || !NullableStringListsEqual(afterParse.Lists!.User, expectedUser)
            || !NullableStringListsEqual(afterParse.Lists.Project, lists.Project)
            || !JsonDocumentsEqualWithoutUserKey(bytes, newBytes, "capabilities"))
        {
            return CapabilityRepairResult.Fail(CapabilityRepairRefusal.EditFailed);
        }
        return CapabilityRepairResult.Ok(new CapabilityRepairPlan(mode, missing, lists.Project is not null, newBytes));
    }

    public static StoreOnlyKeyEditResult PlanStoreOnlyOperationalKeyEdit(
        byte[]? expectedBeforeBytes,
        byte[]? currentDiskBytes,
        StoreOnlyOperationalKey key,
        SettingValue? newValue,
        bool configReadonly)
    {
        if (configReadonly) return StoreOnlyKeyEditResult.Fail("config-readonly");
        if (!DaemonSettingsWriteModel.CompareBeforeWriteBytesEqual(expectedBeforeBytes, currentDiskBytes))
            return StoreOnlyKeyEditResult.Fail("file-changed-concurrently");

        var (settingId, configKeyName) = key switch
        {
            StoreOnlyOperationalKey.ActionTimeoutMs => ("browser.actionTimeoutMs", "actionTimeoutMs"),
            StoreOnlyOperationalKey.DefaultDevice => ("browser.defaultDevice", "defaultDevice"),
            StoreOnlyOperationalKey.DefaultViewport => ("browser.defaultViewport", "defaultViewport"),
            _ => throw new ArgumentOutOfRangeException(nameof(key)),
        };

        var spec = SettingsRegistry.BySettingId(settingId);
        if (spec is null || spec.Validator is null) return StoreOnlyKeyEditResult.Fail("unknown-key", settingId);
        if (newValue is not null)
        {
            var err = SettingsValidators.ValidateTypedValue(spec.Validator, newValue);
            if (err is not null) return StoreOnlyKeyEditResult.Fail("invalid-setting-value", $"{settingId}:{err}");
        }

        var rawBefore = expectedBeforeBytes ?? Encoding.UTF8.GetBytes("{}\n");
        if (rawBefore.Length > MaxConfigJsonBytes) return StoreOnlyKeyEditResult.Fail("file-too-large");
        var parsedBefore = ParseSavedConfig(rawBefore);
        if (!parsedBefore.IsSuccess) return StoreOnlyKeyEditResult.Fail("malformed", parsedBefore.Error!.Code);

        var scanner = new JsonSpanScanner(rawBefore);
        var rootStart = scanner.SkipSpace(0);
        var rootMembers = scanner.Members(rootStart);
        if (rootMembers is null) return StoreOnlyKeyEditResult.Fail("edit-failed");
        var (userMember, userDup) = SoleMember(rootMembers, "user", "user");
        if (userDup is not null) return StoreOnlyKeyEditResult.Fail("duplicate-key", "user");

        byte[] newBytes;
        if (userMember is null)
        {
            if (newValue is null) return StoreOnlyKeyEditResult.Fail("nothing-to-change");
            var userEntry = $"\"user\": {{ {StrictJson.EncodeStringLiteral(configKeyName)}: {SettingsValidators.JsonEncodeSettingValue(newValue)} }}";
            newBytes = InsertObjectMemberBytes(rawBefore, rootMembers, rootStart, scanner.ValueEnd(rootStart)!.Value, userEntry);
        }
        else
        {
            var userMembers = scanner.Members(userMember.ValueStart);
            if (userMembers is null) return StoreOnlyKeyEditResult.Fail("edit-failed");
            var (targetMember, targetDup) = SoleMember(userMembers, configKeyName, $"user.{configKeyName}");
            if (targetDup is not null) return StoreOnlyKeyEditResult.Fail("duplicate-key", $"user.{configKeyName}");
            if (newValue is null)
            {
                if (targetMember is null) return StoreOnlyKeyEditResult.Fail("nothing-to-change");
                newBytes = RemoveMemberBytes(rawBefore, userMembers, userMembers.FindIndex(m => m == targetMember), userMember.ValueStart, userMember.ValueEnd);
            }
            else
            {
                var encodedVal = SettingsValidators.JsonEncodeSettingValue(newValue);
                newBytes = targetMember is not null
                    ? SpliceBytes(rawBefore, targetMember.ValueStart, targetMember.ValueEnd, Encoding.UTF8.GetBytes(encodedVal))
                    : InsertObjectMemberBytes(rawBefore, userMembers, userMember.ValueStart, userMember.ValueEnd, $"{StrictJson.EncodeStringLiteral(configKeyName)}: {encodedVal}");
            }
        }

        if (!ParseSavedConfig(newBytes).IsSuccess || !JsonDocumentsEqualWithoutUserKey(rawBefore, newBytes, configKeyName))
            return StoreOnlyKeyEditResult.Fail("edit-failed");
        return StoreOnlyKeyEditResult.Ok(new StoreOnlyKeyEditPlan(key, configKeyName, spec.Restart ?? SettingRestart.Session, newBytes));
    }

    private static JsonDocument? ParseStrictSyntaxAllowDuplicateKeys(ReadOnlySpan<byte> utf8Bytes)
    {
        if (utf8Bytes.Length == 0 || utf8Bytes.Length > MaxConfigJsonBytes) return null;
        if (utf8Bytes.Length >= 3 && utf8Bytes[0] == 0xEF && utf8Bytes[1] == 0xBB && utf8Bytes[2] == 0xBF) return null;
        try
        {
            return JsonDocument.Parse(utf8Bytes.ToArray(), new JsonDocumentOptions
            {
                AllowTrailingCommas = false,
                CommentHandling = JsonCommentHandling.Disallow,
                MaxDepth = StrictJson.DefaultMaxDepth,
            });
        }
        catch (JsonException) { return null; }
    }

    private static Dictionary<string, JsonElement> LastWinsProperties(JsonElement obj)
    {
        var map = new Dictionary<string, JsonElement>(StringComparer.Ordinal);
        foreach (var p in obj.EnumerateObject()) map[p.Name] = p.Value;
        return map;
    }

    private static List<string>? TryGetStringList(JsonElement el)
    {
        if (el.ValueKind != JsonValueKind.Array) return null;
        var list = new List<string>(el.GetArrayLength());
        foreach (var item in el.EnumerateArray())
        {
            if (item.ValueKind != JsonValueKind.String) return null;
            list.Add(item.GetString()!);
        }
        return list;
    }

    private static (JsonMemberSpan? Member, CapabilityRepairRefusal? DuplicateError) SoleMember(
        IReadOnlyList<JsonMemberSpan> members, string key, string path)
    {
        JsonMemberSpan? first = null;
        foreach (var m in members)
        {
            if (!string.Equals(m.Key, key, StringComparison.Ordinal)) continue;
            if (first is not null) return (null, CapabilityRepairRefusal.DuplicateKey(path));
            first = m;
        }
        return (first, null);
    }

    private static byte[] SpliceBytes(byte[] source, int start, int end, byte[] replacement)
    {
        var result = new byte[start + replacement.Length + (source.Length - end)];
        Buffer.BlockCopy(source, 0, result, 0, start);
        Buffer.BlockCopy(replacement, 0, result, start, replacement.Length);
        Buffer.BlockCopy(source, end, result, start + replacement.Length, source.Length - end);
        return result;
    }

    private static byte[] RemoveMemberBytes(byte[] bytes, IReadOnlyList<JsonMemberSpan> members, int index, int objectStart, int objectEnd) =>
        members.Count == 1
            ? SpliceBytes(bytes, objectStart + 1, objectEnd - 1, [])
            : index + 1 < members.Count
                ? SpliceBytes(bytes, members[index].KeyStart, members[index + 1].KeyStart, [])
                : SpliceBytes(bytes, members[index - 1].ValueEnd, members[index].ValueEnd, []);

    private static byte[] InsertObjectMemberBytes(byte[] bytes, IReadOnlyList<JsonMemberSpan> members, int objectStart, int objectEnd, string memberJson) =>
        members.Count == 0
            ? SpliceBytes(bytes, objectStart + 1, objectEnd - 1, Encoding.UTF8.GetBytes(" " + memberJson + " "))
            : SpliceBytes(bytes, members[^1].ValueEnd, members[^1].ValueEnd, Encoding.UTF8.GetBytes(", " + memberJson));

    private static bool NullableStringListsEqual(IReadOnlyList<string>? a, IReadOnlyList<string>? b) =>
        (a is null && b is null) || (a is not null && b is not null && a.SequenceEqual(b, StringComparer.Ordinal));

    private static bool JsonDocumentsEqualWithoutUserKey(byte[] beforeBytes, byte[] afterBytes, string omittedUserKey)
    {
        using var beforeDoc = ParseStrictSyntaxAllowDuplicateKeys(beforeBytes);
        using var afterDoc = ParseStrictSyntaxAllowDuplicateKeys(afterBytes);
        return beforeDoc is not null && afterDoc is not null
            && JsonElementsEqual(beforeDoc.RootElement, afterDoc.RootElement, 0, omittedUserKey);
    }

    private static bool JsonElementsEqual(JsonElement a, JsonElement b, int depth, string omittedUserKey)
    {
        if (a.ValueKind != b.ValueKind) return false;
        switch (a.ValueKind)
        {
            case JsonValueKind.Object:
            {
                var mapA = LastWinsProperties(a);
                var mapB = LastWinsProperties(b);
                if (depth == 1) { mapA.Remove(omittedUserKey); mapB.Remove(omittedUserKey); }
                if (depth == 0)
                {
                    if (mapA.Count != mapB.Count)
                    {
                        var extraOnlyEmptyUser =
                            (mapA.Count + 1 == mapB.Count && !mapA.ContainsKey("user") && IsEmptyAfterOmit(mapB, "user", omittedUserKey))
                            || (mapB.Count + 1 == mapA.Count && !mapB.ContainsKey("user") && IsEmptyAfterOmit(mapA, "user", omittedUserKey));
                        if (!extraOnlyEmptyUser) return false;
                        return mapA.Where(kv => kv.Key != "user")
                            .All(kv => mapB.TryGetValue(kv.Key, out var bv) && JsonElementsEqual(kv.Value, bv, 2, omittedUserKey));
                    }
                    return mapA.All(kv => mapB.TryGetValue(kv.Key, out var bv)
                        && JsonElementsEqual(kv.Value, bv, kv.Key == "user" ? 1 : 2, omittedUserKey));
                }
                return mapA.Count == mapB.Count
                    && mapA.All(kv => mapB.TryGetValue(kv.Key, out var bv) && JsonElementsEqual(kv.Value, bv, depth + 1, omittedUserKey));
            }
            case JsonValueKind.Array:
            {
                if (a.GetArrayLength() != b.GetArrayLength()) return false;
                using var ea = a.EnumerateArray();
                using var eb = b.EnumerateArray();
                while (ea.MoveNext() && eb.MoveNext())
                    if (!JsonElementsEqual(ea.Current, eb.Current, depth + 1, omittedUserKey)) return false;
                return true;
            }
            case JsonValueKind.String: return string.Equals(a.GetString(), b.GetString(), StringComparison.Ordinal);
            case JsonValueKind.Number:
                if (a.TryGetDecimal(out var da) && b.TryGetDecimal(out var db)) return da == db;
                return a.TryGetDouble(out var fa) && b.TryGetDouble(out var fb)
                    && double.IsFinite(fa) && double.IsFinite(fb) && fa.Equals(fb);
            case JsonValueKind.True:
            case JsonValueKind.False:
            case JsonValueKind.Null:
                return true;
            default: return false;
        }
    }

    private static bool IsEmptyAfterOmit(Dictionary<string, JsonElement> root, string userKey, string omittedUserKey)
    {
        if (!root.TryGetValue(userKey, out var u) || u.ValueKind != JsonValueKind.Object) return false;
        var props = LastWinsProperties(u);
        props.Remove(omittedUserKey);
        return props.Count == 0;
    }

    internal sealed record JsonMemberSpan(string Key, int KeyStart, int ValueStart, int ValueEnd);

    internal sealed class JsonSpanScanner(byte[] bytes)
    {
        public int SkipSpace(int start)
        {
            var i = start;
            while (i < bytes.Length && bytes[i] is 0x20 or 0x09 or 0x0A or 0x0D) i++;
            return i;
        }

        public int? StringEnd(int start)
        {
            if (start >= bytes.Length || bytes[start] != 0x22) return null;
            for (var i = start + 1; i < bytes.Length; i++)
            {
                if (bytes[i] == 0x5C) { i++; continue; }
                if (bytes[i] == 0x22) return i + 1;
            }
            return null;
        }

        public int? ValueEnd(int start)
        {
            if (start >= bytes.Length) return null;
            if (bytes[start] == 0x22) return StringEnd(start);
            if (bytes[start] is 0x7B or 0x5B)
            {
                var depth = 0;
                for (var i = start; i < bytes.Length; i++)
                {
                    if (bytes[i] == 0x22)
                    {
                        var end = StringEnd(i);
                        if (end is null) return null;
                        i = end.Value - 1;
                    }
                    else if (bytes[i] is 0x7B or 0x5B) depth++;
                    else if (bytes[i] is 0x7D or 0x5D && --depth == 0) return i + 1;
                }
                return null;
            }
            var j = start;
            while (j < bytes.Length && bytes[j] is not (0x2C or 0x7D or 0x5D or 0x20 or 0x09 or 0x0A or 0x0D)) j++;
            return j > start ? j : null;
        }

        public List<JsonMemberSpan>? Members(int objectStart)
        {
            if (objectStart >= bytes.Length || bytes[objectStart] != 0x7B) return null;
            var result = new List<JsonMemberSpan>();
            var i = SkipSpace(objectStart + 1);
            if (i >= bytes.Length) return null;
            if (bytes[i] == 0x7D) return result;
            while (true)
            {
                var keyStart = i;
                var keyEnd = StringEnd(i);
                if (keyEnd is null) return null;
                string? key;
                try { key = JsonSerializer.Deserialize<string>(bytes.AsSpan(keyStart, keyEnd.Value - keyStart)); }
                catch (JsonException) { return null; }
                if (key is null) return null;
                i = SkipSpace(keyEnd.Value);
                if (i >= bytes.Length || bytes[i] != 0x3A) return null;
                var valueStart = SkipSpace(i + 1);
                var valueEnd = ValueEnd(valueStart);
                if (valueEnd is null) return null;
                result.Add(new JsonMemberSpan(key, keyStart, valueStart, valueEnd.Value));
                i = SkipSpace(valueEnd.Value);
                if (i >= bytes.Length) return null;
                if (bytes[i] == 0x7D) return result;
                if (bytes[i] != 0x2C) return null;
                i = SkipSpace(i + 1);
            }
        }
    }
}

/// <summary>
/// Bounded same-directory backup naming and pruning policy shared across <c>config.json</c>
/// repairs and MCP client config edits (RFC 0028 W3 §2.6 / S10).
/// </summary>
public static class BackupRetentionPolicy
{
    public const int DefaultMaxRetainedBackups = 5;
    public const string BackupSuffixPrefix = ".browxai.bak.";

    private static readonly System.Text.RegularExpressions.Regex StrictStampPattern =
        new(@"^\d{8}T\d{6}(?:\d{3})?Z(?:-\d{3}|-[0-9a-f]{32})?$", System.Text.RegularExpressions.RegexOptions.CultureInvariant);

    public static bool IsValidBackupStamp(string? stamp) =>
        !string.IsNullOrEmpty(stamp) && StrictStampPattern.IsMatch(stamp);

    public static string BuildBackupFileName(string targetFileName, string utcStamp) =>
        $"{targetFileName}{BackupSuffixPrefix}{utcStamp}";

    public static IReadOnlyList<string> SelectBackupsToPrune(
        IReadOnlyList<string> siblingFileNames,
        string targetFileName,
        int maxRetained = DefaultMaxRetainedBackups)
    {
        if (maxRetained < 0) throw new ArgumentOutOfRangeException(nameof(maxRetained));
        var prefix = targetFileName + BackupSuffixPrefix;
        var owned = siblingFileNames
            .Where(name => name.Length > prefix.Length
                && name.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)
                && IsValidBackupStamp(name[prefix.Length..]))
            .OrderByDescending(name => name, StringComparer.OrdinalIgnoreCase)
            .ToList();
        return owned.Count <= maxRetained ? [] : owned.Skip(maxRetained).ToList();
    }
}
