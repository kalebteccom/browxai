#nullable enable

using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Text;

namespace Browxai.Core;

public sealed record DaemonSettingsEncodeResult(byte[]? Bytes, DaemonSettingsError? Error)
{
    public bool IsSuccess => Error is null && Bytes is not null;
    public string? Text => Bytes is not null ? Encoding.UTF8.GetString(Bytes) : null;

    public static DaemonSettingsEncodeResult Ok(byte[] bytes) => new(bytes, null);
    public static DaemonSettingsEncodeResult Fail(DaemonSettingsError error) => new(null, error);
}

public sealed record DaemonSettingsWritePlan(
    byte[] ProposedBytes,
    SettingsGateDecision GateDecision,
    DaemonSettings ScrubbedBaseline,
    bool RequiresSealWrite);

public sealed record DaemonSettingsWritePlanResult(
    DaemonSettingsWritePlan? Plan,
    string? ErrorCode,
    string? Detail = null)
{
    public bool IsSuccess => ErrorCode is null && Plan is not null;

    public static DaemonSettingsWritePlanResult Ok(DaemonSettingsWritePlan plan) => new(plan, null);
    public static DaemonSettingsWritePlanResult Fail(string code, string? detail = null) => new(null, code, detail);
}

public sealed record AlwaysAllowPersistPlan(
    byte[] ProposedBytes,
    DesktopAlwaysAllowEntry AddedEntry,
    DaemonSettings ScrubbedBaseline);

public sealed record AlwaysAllowPersistPlanResult(
    AlwaysAllowPersistPlan? Plan,
    string? ErrorCode,
    string? Detail = null)
{
    public bool IsSuccess => ErrorCode is null && Plan is not null;

    public static AlwaysAllowPersistPlanResult Ok(AlwaysAllowPersistPlan plan) => new(plan, null);
    public static AlwaysAllowPersistPlanResult Fail(string code, string? detail = null) => new(null, code, detail);
}

/// <summary>
/// Pure canonical <c>daemon-settings.json</c> serializer, v2-only writer, non-circular
/// pre-seal baseline scrubber, TOCTOU byte comparator, S4 write planner, and single-entry
/// <see cref="AlwaysAllowPersistGrant"/> diff validator (RFC 0020 / RFC 0023 / RFC 0025 / RFC 0028 W3a).
/// </summary>
public static class DaemonSettingsWriteModel
{
    public static DaemonSettings MigrateDaemonSettingsToV2(DaemonSettings settings, string addedTimestamp)
    {
        if (settings.Version == DaemonSettings.VersionV2 && settings.DesktopApps is null)
        {
            return settings.Clone();
        }
        var migrated = settings.Clone();
        migrated.Version = DaemonSettings.VersionV2;
        if (migrated.DesktopApps is not null)
        {
            migrated.DesktopAlwaysAllow = migrated.DesktopApps
                .Select(id => new DesktopAlwaysAllowEntry(id, addedTimestamp, DesktopAllowVia.Migrated, TeamId: null))
                .ToList();
            migrated.DesktopApps = null;
        }
        return migrated;
    }

    /// <summary>
    /// Encode a v1 or v2 <see cref="DaemonSettings"/> in canonical fixed key order with
    /// two-space indentation and a trailing newline, matching Swift <c>encodeDaemonSettings</c>
    /// and all 19 cases of <c>test/fixtures/app-settings/daemon-settings-write.json</c>.
    /// Refuses unless <see cref="DaemonSettingsParser.Parse(ReadOnlySpan{byte}, DoctorFindingPlatform, WindowsRuntimeSelfIdentity?)"/>
    /// accepts the bytes cleanly and round-trips identically.
    /// </summary>
    public static DaemonSettingsEncodeResult EncodeDaemonSettings(
        DaemonSettings settings,
        DoctorFindingPlatform platform = DoctorFindingPlatform.Macos,
        WindowsRuntimeSelfIdentity? windowsSelf = null)
    {
        var hasV2Fields =
            settings.DesktopAlwaysAllow is not null
            || settings.DesktopPermaban is not null
            || settings.DesktopListsGeneration is not null
            || settings.DesktopListsSeal is not null
            || settings.Settings.Count > 0;
        var version = (settings.Version == DaemonSettings.VersionV2 || (settings.Version == DaemonSettings.VersionV1 && hasV2Fields))
            ? DaemonSettings.VersionV2
            : settings.Version;
        if (version != DaemonSettings.VersionV1 && version != DaemonSettings.VersionV2)
        {
            return DaemonSettingsEncodeResult.Fail(DaemonSettingsError.UnsupportedVersion);
        }
        if (settings.DesktopApps is not null && (version == DaemonSettings.VersionV2 || settings.DesktopAlwaysAllow is not null))
        {
            return DaemonSettingsEncodeResult.Fail(DaemonSettingsError.InvalidFile);
        }

        var members = new List<string>
        {
            $"  \"version\": {version.ToString(CultureInfo.InvariantCulture)}",
        };
        if (settings.Capabilities is not null)
        {
            members.Add("  \"capabilities\": " + StrictJson.EncodeStringArray(settings.Capabilities));
        }

        if (version == DaemonSettings.VersionV1)
        {
            if (settings.DesktopApps is not null)
            {
                members.Add("  \"desktopApps\": " + StrictJson.EncodeStringArray(settings.DesktopApps));
            }
            if (settings.DesktopApp is not null)
            {
                members.Add("  \"desktopApp\": " + StrictJson.EncodeStringLiteral(settings.DesktopApp));
            }
            if (settings.AxTreeApps is not null)
            {
                members.Add("  \"axTreeApps\": " + StrictJson.EncodeStringArray(settings.AxTreeApps));
            }
        }
        else
        {
            if (settings.DesktopAlwaysAllow is not null)
            {
                members.Add("  \"desktopAlwaysAllow\": " + EncodeAlwaysAllowArray(settings.DesktopAlwaysAllow));
            }
            if (settings.DesktopPermaban is not null)
            {
                members.Add("  \"desktopPermaban\": " + EncodePermabanArray(settings.DesktopPermaban));
            }
            if (settings.DesktopListsGeneration is not null)
            {
                members.Add($"  \"desktopListsGeneration\": {settings.DesktopListsGeneration.Value.ToString(CultureInfo.InvariantCulture)}");
            }
            if (settings.DesktopListsSeal is not null)
            {
                members.Add("  \"desktopListsSeal\": " + StrictJson.EncodeStringLiteral(settings.DesktopListsSeal));
            }
            if (settings.DesktopApp is not null)
            {
                members.Add("  \"desktopApp\": " + StrictJson.EncodeStringLiteral(settings.DesktopApp));
            }
            if (settings.AxTreeApps is not null)
            {
                members.Add("  \"axTreeApps\": " + StrictJson.EncodeStringArray(settings.AxTreeApps));
            }
            if (settings.Settings.Count > 0)
            {
                members.Add("  \"settings\": " + EncodeSettingsObject(settings.Settings));
            }
        }

        var bytes = Encoding.UTF8.GetBytes("{\n" + string.Join(",\n", members) + "\n}\n");
        var expected = settings.Clone();
        expected.Version = version;
        expected.SettingDiagnostics.Clear();

        var parsed = DaemonSettingsParser.Parse(bytes, platform, windowsSelf);
        if (!parsed.IsSuccess)
        {
            return DaemonSettingsEncodeResult.Fail(parsed.Error!);
        }
        if (parsed.Settings!.SettingDiagnostics.Count > 0 || !SettingsStructurallyEqual(parsed.Settings, expected))
        {
            return DaemonSettingsEncodeResult.Fail(DaemonSettingsError.InvalidJson);
        }
        return DaemonSettingsEncodeResult.Ok(bytes);
    }

    /// <summary>
    /// Strict v2-only encoder for Windows W3 settings writes: refuses any version other than 2
    /// (including version 3 as <c>unsupported-version</c>) and refuses legacy <c>desktopApps</c>
    /// so <c>desktopAlwaysAllow</c> is the sole canonical allowlist field.
    /// </summary>
    public static DaemonSettingsEncodeResult EncodeDaemonSettingsV2Only(
        DaemonSettings settings,
        DoctorFindingPlatform platform = DoctorFindingPlatform.Macos,
        WindowsRuntimeSelfIdentity? windowsSelf = null)
    {
        if (settings.Version != DaemonSettings.VersionV2)
        {
            return DaemonSettingsEncodeResult.Fail(DaemonSettingsError.UnsupportedVersion);
        }
        if (settings.DesktopApps is not null)
        {
            return DaemonSettingsEncodeResult.Fail(DaemonSettingsError.InvalidFile);
        }
        return EncodeDaemonSettings(settings, platform, windowsSelf);
    }

    /// <summary>
    /// Non-circular pre-seal scrubbing baseline rule (RFC 0028 W3 §2.1):
    /// if the file's seal verifies cleanly (or it carries zero sealed fields), <c>baseline = file</c>;
    /// otherwise strip <c>desktopAlwaysAllow</c>, <c>desktopApps</c>, <c>axTreeApps</c>,
    /// <c>desktopApp</c>, seal metadata, and every <c>settings.*</c> entry where
    /// <see cref="DesktopSealModel.SettingRequiresVerifiedSeal"/> is true (retaining bans,
    /// purely operational entries, and strictest narrowing values).
    /// </summary>
    public static DaemonSettings ScrubUnverifiedSettings(
        DaemonSettings? file,
        DesktopSealVerification sealVerification)
    {
        if (file is null)
        {
            return new DaemonSettings { Version = DaemonSettings.VersionV2 };
        }
        if (sealVerification.Kind is DesktopSealVerificationKind.Verified or DesktopSealVerificationKind.NoAllowsToSeal)
        {
            return file.Clone();
        }

        var scrubbed = new DaemonSettings
        {
            Version = DaemonSettings.VersionV2,
            Capabilities = file.Capabilities?.ToList(),
            DesktopPermaban = file.DesktopPermaban?.ToList(),
        };
        foreach (var (id, value) in file.Settings)
        {
            var spec = SettingsRegistry.BySettingId(id);
            if (spec is null || spec.Status != SettingStatus.Settable || spec.Env is null || spec.FileKey is not null)
            {
                continue;
            }
            if (!DesktopSealModel.SettingRequiresVerifiedSeal(spec, value))
            {
                scrubbed.Settings[id] = value;
            }
        }
        return scrubbed;
    }

    /// <summary>
    /// Byte-for-byte compare-before-write TOCTOU guard: both null (file still absent) or
    /// identical UTF-8 byte sequence.
    /// </summary>
    public static bool CompareBeforeWriteBytesEqual(byte[]? expectedBeforeBytes, byte[]? currentDiskBytes)
    {
        if (expectedBeforeBytes is null && currentDiskBytes is null)
        {
            return true;
        }
        if (expectedBeforeBytes is null || currentDiskBytes is null)
        {
            return false;
        }
        return expectedBeforeBytes.AsSpan().SequenceEqual(currentDiskBytes);
    }

    /// <summary>
    /// Full pure S4 write planner enforcing H5 (<c>BROWX_CONFIG_READONLY</c>), TOCTOU
    /// compare-before-write, non-circular pre-seal baseline scrubbing, v2-only canonical
    /// encoding, S4 gate evaluation, and single-use <see cref="OwnerAuthProof"/> consumption.
    /// </summary>
    public static DaemonSettingsWritePlanResult PlanSettingsWrite(
        byte[]? expectedBeforeBytes,
        byte[]? currentDiskBytes,
        SealKeyStoreRead keyStore,
        DaemonSettings proposed,
        bool isConfigReadOnly,
        OwnerAuthProof? ownerProof = null,
        DoctorFindingPlatform platform = DoctorFindingPlatform.Macos,
        WindowsRuntimeSelfIdentity? windowsSelf = null)
    {
        if (isConfigReadOnly)
        {
            return DaemonSettingsWritePlanResult.Fail("config-readonly");
        }
        if (keyStore.Kind == SealKeyStoreReadKind.Locked)
        {
            return DaemonSettingsWritePlanResult.Fail("seal-store-locked");
        }
        if (keyStore.Kind == SealKeyStoreReadKind.Unreadable)
        {
            return DaemonSettingsWritePlanResult.Fail("seal-store-unreadable");
        }
        if (!CompareBeforeWriteBytesEqual(expectedBeforeBytes, currentDiskBytes))
        {
            return DaemonSettingsWritePlanResult.Fail("file-changed-concurrently");
        }

        var (baseline, parseErr, parseDetail) = TryBuildScrubbedBaseline(
            expectedBeforeBytes, keyStore, platform, windowsSelf);
        if (parseErr is not null || baseline is null)
        {
            return DaemonSettingsWritePlanResult.Fail(parseErr ?? "invalid-file", parseDetail);
        }

        var encoded = EncodeDaemonSettingsV2Only(proposed, platform, windowsSelf);
        if (!encoded.IsSuccess)
        {
            return DaemonSettingsWritePlanResult.Fail(encoded.Error!.Code, encoded.Error.Detail);
        }

        var decision = OwnerAuthAndGateModel.EvaluateSettingsGate(baseline, proposed, platform, windowsSelf);
        if (decision.InvalidCode is not null)
        {
            return DaemonSettingsWritePlanResult.Fail(decision.InvalidCode);
        }

        if (decision.NeedsOwnerAuthentication)
        {
            if (ownerProof is null)
            {
                return DaemonSettingsWritePlanResult.Fail("owner-auth-required");
            }
            var expectedDigest = OwnerAuthAndGateModel.ComputeChangeDigest(expectedBeforeBytes ?? [], encoded.Bytes!);
            if (!ownerProof.Consume(expectedDigest))
            {
                return DaemonSettingsWritePlanResult.Fail("owner-auth-invalid");
            }
        }

        var requiresSeal = DesktopSealModel.HasV2SealedDesktopFields(proposed);
        return DaemonSettingsWritePlanResult.Ok(
            new DaemonSettingsWritePlan(encoded.Bytes!, decision, baseline, requiresSeal));
    }

    /// <summary>
    /// Verify that <paramref name="proposed"/> differs from <paramref name="baseline"/> ONLY by
    /// adding exactly one <c>desktopAlwaysAllow</c> entry for <paramref name="expectedCanonicalIdentity"/>
    /// with <c>via == "prompt"</c> (and <c>teamId == null</c> on Windows) and zero other mutations.
    /// </summary>
    public static (DesktopAlwaysAllowEntry? AddedEntry, string? ErrorCode) ValidateAlwaysAllowSingleEntryDiff(
        DaemonSettings baseline,
        DaemonSettings proposed,
        string expectedCanonicalIdentity,
        IReadOnlyList<string>? effectivePermabanIds = null,
        DoctorFindingPlatform platform = DoctorFindingPlatform.Windows,
        WindowsRuntimeSelfIdentity? windowsSelf = null)
    {
        if (proposed.Version != DaemonSettings.VersionV2 || proposed.DesktopApps is not null)
        {
            return (null, "grant-diff-violation");
        }
        if (!StringListsEqual(baseline.Capabilities, proposed.Capabilities)
            || !string.Equals(baseline.DesktopApp, proposed.DesktopApp, StringComparison.Ordinal)
            || !StringListsEqual(baseline.AxTreeApps, proposed.AxTreeApps)
            || !PermabanListsEqual(baseline.DesktopPermaban, proposed.DesktopPermaban)
            || baseline.DesktopListsGeneration != proposed.DesktopListsGeneration
            || !string.Equals(baseline.DesktopListsSeal, proposed.DesktopListsSeal, StringComparison.Ordinal)
            || !SettingsMapsEqual(baseline.Settings, proposed.Settings))
        {
            return (null, "grant-diff-violation");
        }

        var beforeAllow = baseline.DesktopAlwaysAllow ?? [];
        var afterAllow = proposed.DesktopAlwaysAllow;
        if (afterAllow is null || afterAllow.Count != beforeAllow.Count + 1)
        {
            return (null, "grant-diff-violation");
        }

        for (var i = 0; i < beforeAllow.Count; i++)
        {
            if (beforeAllow[i] != afterAllow[i])
            {
                return (null, "grant-diff-violation");
            }
        }

        var added = afterAllow[^1];
        if (added.Via != DesktopAllowVia.Prompt)
        {
            return (null, "grant-diff-violation");
        }
        if (platform == DoctorFindingPlatform.Windows && added.TeamId is not null)
        {
            return (null, "grant-diff-violation");
        }
        if (!DesktopIdentity.IsValidDesktopTimestamp(added.Added))
        {
            return (null, "invalid-entry");
        }
        if (!DaemonSettingsParser.SameDesktopId(added.Id, expectedCanonicalIdentity, platform))
        {
            return (null, "grant-identity-mismatch");
        }
        if (beforeAllow.Any(e => DaemonSettingsParser.SameDesktopId(e.Id, added.Id, platform)))
        {
            return (null, "duplicate-app");
        }
        var idErr = DaemonSettingsParser.ValidateSingleDesktopId(added.Id, platform, windowsSelf);
        if (idErr is not null)
        {
            return (null, idErr.Code);
        }
        var allBans = DaemonEnvHandoffModel.UnionDesktopLists(
            baseline.PermabannedDesktopIds,
            effectivePermabanIds ?? []);
        if (allBans.Any(b => DaemonSettingsParser.SameDesktopId(b, added.Id, platform)))
        {
            return (null, "desktop-app-permabanned");
        }
        return (added, null);
    }

    /// <summary>
    /// Plan a P8 Always Allow write using a caller-supplied <paramref name="proposed"/> settings
    /// object and a single-use <see cref="AlwaysAllowPersistGrant"/>. Refuses fail-closed on
    /// H5 read-only, TOCTOU change, multi-entry diff, unrelated widening field, identity mismatch,
    /// expiry, or replay, writing nothing.
    /// </summary>
    public static AlwaysAllowPersistPlanResult PlanAlwaysAllowPersistWithProposed(
        AlwaysAllowPersistGrant? grant,
        string requestId,
        string canonicalIdentity,
        byte[]? expectedBeforeBytes,
        byte[]? currentDiskBytes,
        SealKeyStoreRead keyStore,
        DaemonSettings proposed,
        bool isConfigReadOnly,
        IReadOnlyList<string>? effectivePermabanIds = null,
        DoctorFindingPlatform platform = DoctorFindingPlatform.Windows,
        WindowsRuntimeSelfIdentity? windowsSelf = null)
    {
        if (isConfigReadOnly)
        {
            return AlwaysAllowPersistPlanResult.Fail("config-readonly");
        }
        if (keyStore.Kind == SealKeyStoreReadKind.Locked)
        {
            return AlwaysAllowPersistPlanResult.Fail("seal-store-locked");
        }
        if (keyStore.Kind == SealKeyStoreReadKind.Unreadable)
        {
            return AlwaysAllowPersistPlanResult.Fail("seal-store-unreadable");
        }
        if (!CompareBeforeWriteBytesEqual(expectedBeforeBytes, currentDiskBytes))
        {
            return AlwaysAllowPersistPlanResult.Fail("file-changed-concurrently");
        }
        if (grant is null)
        {
            return AlwaysAllowPersistPlanResult.Fail("persist-grant-missing");
        }

        var (baseline, parseErr, parseDetail) = TryBuildScrubbedBaseline(
            expectedBeforeBytes, keyStore, platform, windowsSelf);
        if (parseErr is not null || baseline is null)
        {
            return AlwaysAllowPersistPlanResult.Fail(parseErr ?? "invalid-file", parseDetail);
        }

        var (addedEntry, diffError) = ValidateAlwaysAllowSingleEntryDiff(
            baseline,
            proposed,
            canonicalIdentity,
            DaemonEnvHandoffModel.UnionDesktopLists(keyStore.MirroredPermaban, effectivePermabanIds ?? []),
            platform,
            windowsSelf);
        if (diffError is not null || addedEntry is null)
        {
            return AlwaysAllowPersistPlanResult.Fail(diffError ?? "grant-diff-violation");
        }

        var encoded = EncodeDaemonSettingsV2Only(proposed, platform, windowsSelf);
        if (!encoded.IsSuccess)
        {
            return AlwaysAllowPersistPlanResult.Fail(encoded.Error!.Code, encoded.Error.Detail);
        }

        if (!grant.TryConsume(requestId, canonicalIdentity))
        {
            return AlwaysAllowPersistPlanResult.Fail("persist-grant-invalid");
        }

        return AlwaysAllowPersistPlanResult.Ok(new AlwaysAllowPersistPlan(encoded.Bytes!, addedEntry, baseline));
    }

    /// <summary>
    /// Convenience planner that constructs the exact single-entry <c>desktopAlwaysAllow</c>
    /// addition on top of the scrubbed baseline and validates + consumes <paramref name="grant"/>.
    /// </summary>
    public static AlwaysAllowPersistPlanResult PlanAlwaysAllowPersist(
        AlwaysAllowPersistGrant? grant,
        string requestId,
        string canonicalIdentity,
        string addedTimestamp,
        byte[]? expectedBeforeBytes,
        byte[]? currentDiskBytes,
        SealKeyStoreRead keyStore,
        bool isConfigReadOnly,
        IReadOnlyList<string>? effectivePermabanIds = null,
        DoctorFindingPlatform platform = DoctorFindingPlatform.Windows,
        WindowsRuntimeSelfIdentity? windowsSelf = null,
        string? macosTeamId = null)
    {
        var (baseline, parseErr, parseDetail) = TryBuildScrubbedBaseline(
            expectedBeforeBytes, keyStore, platform, windowsSelf);
        if (parseErr is not null || baseline is null)
        {
            return AlwaysAllowPersistPlanResult.Fail(parseErr ?? "invalid-file", parseDetail);
        }

        var proposed = baseline.Clone();
        proposed.Version = DaemonSettings.VersionV2;
        proposed.DesktopApps = null;
        var nextList = proposed.DesktopAlwaysAllow is not null
            ? new List<DesktopAlwaysAllowEntry>(proposed.DesktopAlwaysAllow)
            : new List<DesktopAlwaysAllowEntry>();
        nextList.Add(new DesktopAlwaysAllowEntry(
            canonicalIdentity,
            addedTimestamp,
            DesktopAllowVia.Prompt,
            platform == DoctorFindingPlatform.Windows ? null : macosTeamId));
        proposed.DesktopAlwaysAllow = nextList;

        return PlanAlwaysAllowPersistWithProposed(
            grant,
            requestId,
            canonicalIdentity,
            expectedBeforeBytes,
            currentDiskBytes,
            keyStore,
            proposed,
            isConfigReadOnly,
            effectivePermabanIds,
            platform,
            windowsSelf);
    }

    /// <summary>
    /// Parse and scrub existing <c>daemon-settings.json</c> bytes. Deliberate difference from
    /// Swift's raw write-gate helper: when non-empty on-disk bytes fail parsing (e.g. future
    /// <c>version: 3</c>, corrupt JSON, or bad entries), Windows refuses the write fail-closed
    /// with the parser's error code instead of silently falling back to an empty baseline.
    /// </summary>
    private static (DaemonSettings? Baseline, string? ErrorCode, string? Detail) TryBuildScrubbedBaseline(
        byte[]? expectedBeforeBytes,
        SealKeyStoreRead keyStore,
        DoctorFindingPlatform platform,
        WindowsRuntimeSelfIdentity? windowsSelf)
    {
        if (expectedBeforeBytes is null || expectedBeforeBytes.Length == 0)
        {
            return (new DaemonSettings { Version = DaemonSettings.VersionV2 }, null, null);
        }
        var parsedBefore = DaemonSettingsParser.Parse(expectedBeforeBytes, platform, windowsSelf);
        if (!parsedBefore.IsSuccess)
        {
            return (null, parsedBefore.Error!.Code, parsedBefore.Error.Detail);
        }
        var sealCheck = DesktopSealModel.VerifyDesktopListsSeal(parsedBefore.Settings!, keyStore);
        return (ScrubUnverifiedSettings(parsedBefore.Settings!, sealCheck), null, null);
    }

    public static bool SettingsStructurallyEqual(DaemonSettings a, DaemonSettings b) =>
        a.Version == b.Version
        && StringListsEqual(a.Capabilities, b.Capabilities)
        && StringListsEqual(a.DesktopApps, b.DesktopApps)
        && string.Equals(a.DesktopApp, b.DesktopApp, StringComparison.Ordinal)
        && StringListsEqual(a.AxTreeApps, b.AxTreeApps)
        && AlwaysAllowListsEqual(a.DesktopAlwaysAllow, b.DesktopAlwaysAllow)
        && PermabanListsEqual(a.DesktopPermaban, b.DesktopPermaban)
        && a.DesktopListsGeneration == b.DesktopListsGeneration
        && string.Equals(a.DesktopListsSeal, b.DesktopListsSeal, StringComparison.Ordinal)
        && SettingsMapsEqual(a.Settings, b.Settings);

    private static string EncodeAlwaysAllowArray(IReadOnlyList<DesktopAlwaysAllowEntry> list)
    {
        if (list.Count == 0) return "[]";
        var items = list.Select(entry =>
        {
            var teamPart = entry.TeamId is not null
                ? $", \"teamId\": {StrictJson.EncodeStringLiteral(entry.TeamId)}"
                : "";
            return $"    {{ \"id\": {StrictJson.EncodeStringLiteral(entry.Id)}, \"added\": {StrictJson.EncodeStringLiteral(entry.Added)}, \"via\": {StrictJson.EncodeStringLiteral(entry.Via.RawValue())}{teamPart} }}";
        });
        return "[\n" + string.Join(",\n", items) + "\n  ]";
    }

    private static string EncodePermabanArray(IReadOnlyList<DesktopPermabanEntry> list)
    {
        if (list.Count == 0) return "[]";
        var items = list.Select(entry =>
            $"    {{ \"id\": {StrictJson.EncodeStringLiteral(entry.Id)}, \"added\": {StrictJson.EncodeStringLiteral(entry.Added)} }}");
        return "[\n" + string.Join(",\n", items) + "\n  ]";
    }

    private static string EncodeSettingsObject(IReadOnlyDictionary<string, SettingValue> map)
    {
        if (map.Count == 0) return "{}";
        var items = map.Keys
            .OrderBy(k => k, StringComparer.Ordinal)
            .Select(k => $"    {StrictJson.EncodeStringLiteral(k)}: {SettingsValidators.JsonEncodeSettingValue(map[k])}");
        return "{\n" + string.Join(",\n", items) + "\n  }";
    }

    private static bool StringListsEqual(IReadOnlyList<string>? a, IReadOnlyList<string>? b)
    {
        if (a is null && b is null) return true;
        if (a is null || b is null || a.Count != b.Count) return false;
        for (var i = 0; i < a.Count; i++)
        {
            if (!string.Equals(a[i], b[i], StringComparison.Ordinal)) return false;
        }
        return true;
    }

    private static bool AlwaysAllowListsEqual(
        IReadOnlyList<DesktopAlwaysAllowEntry>? a,
        IReadOnlyList<DesktopAlwaysAllowEntry>? b)
    {
        if (a is null && b is null) return true;
        if (a is null || b is null || a.Count != b.Count) return false;
        for (var i = 0; i < a.Count; i++)
        {
            if (a[i] != b[i]) return false;
        }
        return true;
    }

    private static bool PermabanListsEqual(
        IReadOnlyList<DesktopPermabanEntry>? a,
        IReadOnlyList<DesktopPermabanEntry>? b)
    {
        if (a is null && b is null) return true;
        if (a is null || b is null || a.Count != b.Count) return false;
        for (var i = 0; i < a.Count; i++)
        {
            if (a[i] != b[i]) return false;
        }
        return true;
    }

    private static bool SettingsMapsEqual(
        IReadOnlyDictionary<string, SettingValue> a,
        IReadOnlyDictionary<string, SettingValue> b)
    {
        if (a.Count != b.Count) return false;
        foreach (var (key, val) in a)
        {
            if (!b.TryGetValue(key, out var other) || !val.Equals(other)) return false;
        }
        return true;
    }
}
