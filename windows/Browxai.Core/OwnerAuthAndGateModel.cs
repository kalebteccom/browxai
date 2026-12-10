#nullable enable

using System;
using System.Collections.Generic;
using System.Linq;
using System.Security.Cryptography;
using System.Text;

namespace Browxai.Core;

public enum OwnerAuthenticationResult { Authenticated, Cancelled, Failed, Unavailable }

/// <summary>
/// Non-forgeable, single-use, digest-bound, short-lived proof token minted ONLY when
/// <see cref="IOwnerAuthenticator.Authenticate"/> returns <see cref="OwnerAuthenticationResult.Authenticated"/>
/// (RFC 0028 section 4.2, RFC 0023 section 2.6).
/// </summary>
public sealed class OwnerAuthProof
{
    /// <summary>Maximum monotonic lifetime (60 seconds) before an unused proof expires.</summary>
    public const long DefaultTtlMs = 60_000;

    private readonly object _gate = new();
    private readonly long _issuedAtMs;
    private readonly long _ttlMs;
    private readonly Func<long> _monotonicNowMs;
    private bool _consumed;

    public string Reason { get; }
    public string ChangeDigest { get; }
    public long IssuedAtMs => _issuedAtMs;
    public long TtlMs => _ttlMs;

    internal OwnerAuthProof(
        string reason,
        string changeDigest,
        Func<long>? monotonicNowMs = null,
        long ttlMs = DefaultTtlMs)
    {
        Reason = reason;
        ChangeDigest = changeDigest;
        _monotonicNowMs = monotonicNowMs ?? DefaultMonotonicNowMs;
        _ttlMs = ttlMs > 0 ? ttlMs : DefaultTtlMs;
        _issuedAtMs = _monotonicNowMs();
    }

    public bool IsConsumed
    {
        get
        {
            lock (_gate)
            {
                return _consumed;
            }
        }
    }

    public bool IsExpired
    {
        get
        {
            var elapsed = _monotonicNowMs() - _issuedAtMs;
            return elapsed < 0 || elapsed >= _ttlMs;
        }
    }

    /// <summary>
    /// Atomically verify monotonic TTL, verify <paramref name="expectedDigest"/> in constant time,
    /// and consume this proof. Returns true on the first unexpired matching call only; every
    /// replay, mismatch, or expired call returns false.
    /// </summary>
    public bool Consume(string expectedDigest)
    {
        lock (_gate)
        {
            if (_consumed || string.IsNullOrEmpty(ChangeDigest) || string.IsNullOrEmpty(expectedDigest))
            {
                return false;
            }
            var elapsed = _monotonicNowMs() - _issuedAtMs;
            if (elapsed < 0 || elapsed >= _ttlMs)
            {
                return false;
            }
            var a = Encoding.UTF8.GetBytes(ChangeDigest);
            var b = Encoding.UTF8.GetBytes(expectedDigest);
            if (!CryptographicOperations.FixedTimeEquals(a, b))
            {
                return false;
            }
            _consumed = true;
            return true;
        }
    }

    private static long DefaultMonotonicNowMs() => Environment.TickCount64;
}

public interface IOwnerAuthenticator
{
    OwnerAuthenticationResult Authenticate(string reason);
}

public sealed record OwnerAuthProofResult(OwnerAuthenticationResult Status, OwnerAuthProof? Proof)
{
    public bool IsAuthenticated => Status == OwnerAuthenticationResult.Authenticated && Proof is not null;
}

public sealed record SettingChangeEvaluation(bool Widens, SettingGate Gate, IReadOnlyList<string> OwnerItems);

public sealed record SettingsGateChange(string Id, SettingPane? Pane, SettingGate Gate, IReadOnlyList<string> OwnerItems);

public sealed record SettingsGateDecision(
    SettingGate Gate,
    IReadOnlyList<SettingsGateChange> WideningChanges,
    string? InvalidCode)
{
    public bool NeedsOwnerAuthentication => Gate == SettingGate.Owner;
    public bool NeedsSheet => Gate is SettingGate.Sheet or SettingGate.Owner;
    public IReadOnlyList<SettingsGateChange> OwnerChanges =>
        WideningChanges.Where(c => c.Gate == SettingGate.Owner).ToList();
}

/// <summary>
/// Pure registry-driven settings S4 bytes gate and single-use <see cref="OwnerAuthProof"/> minting
/// matching Swift <c>status-owner-auth-model.swift</c> and <c>settings-gate.json</c>.
/// </summary>
public static class OwnerAuthAndGateModel
{
    /// <summary>Compute canonical SHA-256 hex digest binding expected before/after bytes.</summary>
    public static string ComputeChangeDigest(ReadOnlySpan<byte> expectedBeforeBytes, ReadOnlySpan<byte> proposedAfterBytes)
    {
        var sep = "browxai-owner-auth-change-v1\n"u8;
        var beforeHash = Convert.ToHexStringLower(SHA256.HashData(expectedBeforeBytes));
        var afterHash = Convert.ToHexStringLower(SHA256.HashData(proposedAfterBytes));
        var payload = Encoding.UTF8.GetBytes($"{Encoding.UTF8.GetString(sep)}before:{beforeHash}\nafter:{afterHash}\n");
        return Convert.ToHexStringLower(SHA256.HashData(payload));
    }

    public static OwnerAuthProofResult AuthenticateForOwnerProof(
        IOwnerAuthenticator authenticator,
        string reason,
        string changeDigest,
        Func<long>? monotonicNowMs = null,
        long ttlMs = OwnerAuthProof.DefaultTtlMs)
    {
        if (string.IsNullOrEmpty(changeDigest))
        {
            return new OwnerAuthProofResult(OwnerAuthenticationResult.Failed, null);
        }
        var status = authenticator.Authenticate(reason);
        return status == OwnerAuthenticationResult.Authenticated
            ? new OwnerAuthProofResult(status, new OwnerAuthProof(reason, changeDigest, monotonicNowMs, ttlMs))
            : new OwnerAuthProofResult(status, null);
    }

    public static int GateStrength(SettingGate gate) => gate switch
    {
        SettingGate.None => 0,
        SettingGate.Sheet => 1,
        SettingGate.Owner => 2,
        _ => 2,
    };

    public static SettingGate StrictestGate(SettingGate a, SettingGate b) =>
        GateStrength(a) >= GateStrength(b) ? a : b;

    public static string PaneDisplayName(SettingPane pane) => pane switch
    {
        SettingPane.Overview => "Overview",
        SettingPane.Permissions => "Permissions",
        SettingPane.Capabilities => "Capabilities",
        SettingPane.DesktopApps => "Desktop Apps",
        SettingPane.Approvals => "Approvals",
        SettingPane.Sites => "Sites",
        SettingPane.Browser => "Browser",
        SettingPane.Attach => "Attach",
        SettingPane.Phones => "Phones",
        SettingPane.Credentials => "Credentials",
        SettingPane.Storage => "Storage",
        SettingPane.Diagnostics => "Diagnostics",
        SettingPane.Tools => "Tools",
        SettingPane.McpClients => "MCP Clients",
        SettingPane.Settings => "Settings",
        SettingPane.Advanced => "Advanced",
        _ => "Settings",
    };

    private static SettingValue? DefaultAsValue(SettingDefault def) => def.Kind switch
    {
        SettingDefaultKind.None => null,
        SettingDefaultKind.Bool => SettingValue.FromBool(def.BoolValue!.Value),
        SettingDefaultKind.Int => SettingValue.FromInt(def.IntValue!.Value),
        SettingDefaultKind.String => SettingValue.FromString(def.StringValue!),
        SettingDefaultKind.StringList => SettingValue.FromStringList(def.StringListValue!),
        SettingDefaultKind.EmptyMap => SettingValue.FromOriginMap(new Dictionary<string, IReadOnlyList<string>>(StringComparer.Ordinal)),
        _ => null,
    };

    private static List<string> OwnerStrings(SettingSpec spec) =>
        spec.OwnerValues.Where(t => t.StringValue is not null).Select(t => t.StringValue!).ToList();

    private static List<int> OwnerInts(SettingSpec spec) =>
        spec.OwnerValues.Where(t => t.IntValue is not null).Select(t => t.IntValue!.Value).ToList();

    private static SettingGate UpgradeGate(SettingGate baseGate, bool hitsOwnerValue) =>
        hitsOwnerValue ? SettingGate.Owner : baseGate;

    public static SettingChangeEvaluation EvaluateSettingChange(
        SettingSpec spec,
        SettingValue? before,
        SettingValue? after)
    {
        if (spec.Widens.Kind == SettingWidensKind.None && !spec.EmptyWidens && spec.WidensExceptions.Count == 0)
        {
            return new SettingChangeEvaluation(false, SettingGate.None, []);
        }

        switch (spec.Widens.Kind)
        {
            case SettingWidensKind.Add:
            case SettingWidensKind.Remove:
            {
                var isAdd = spec.Widens.Kind == SettingWidensKind.Add;
                if (spec.Type == SettingType.Map)
                {
                    var prev = before?.Kind == SettingValueKind.OriginMap
                        ? before.OriginMapValue!
                        : new Dictionary<string, IReadOnlyList<string>>(StringComparer.Ordinal);
                    var next = after?.Kind == SettingValueKind.OriginMap
                        ? after.OriginMapValue!
                        : new Dictionary<string, IReadOnlyList<string>>(StringComparer.Ordinal);
                    var widened = false;
                    if (isAdd)
                    {
                        foreach (var (acct, origins) in next)
                        {
                            var prevSet = prev.TryGetValue(acct, out var po)
                                ? new HashSet<string>(po, StringComparer.Ordinal)
                                : new HashSet<string>(StringComparer.Ordinal);
                            if (origins.Any(o => !prevSet.Contains(o))) { widened = true; break; }
                        }
                    }
                    else
                    {
                        foreach (var (acct, origins) in prev)
                        {
                            var nextSet = next.TryGetValue(acct, out var no)
                                ? new HashSet<string>(no, StringComparer.Ordinal)
                                : new HashSet<string>(StringComparer.Ordinal);
                            if (origins.Any(o => !nextSet.Contains(o))) { widened = true; break; }
                        }
                    }
                    return new SettingChangeEvaluation(widened, widened ? spec.Gate : SettingGate.None, []);
                }

                var prevList = before?.Kind == SettingValueKind.StringList ? before.StringListValue! : [];
                var nextList = after?.Kind == SettingValueKind.StringList ? after.StringListValue! : [];

                if (spec.EmptyWidens)
                {
                    if (prevList.Count == 0) return new SettingChangeEvaluation(false, SettingGate.None, []);
                    if (nextList.Count == 0) return new SettingChangeEvaluation(true, spec.Gate, []);
                }

                Func<string, string> keyOf = spec.Type == SettingType.BundleIdList
                    ? s => s.ToLowerInvariant()
                    : s => s;
                var prevSetList = new HashSet<string>(prevList.Select(keyOf), StringComparer.Ordinal);
                var nextSetList = new HashSet<string>(nextList.Select(keyOf), StringComparer.Ordinal);
                var exceptions = new HashSet<string>(spec.WidensExceptions.Select(keyOf), StringComparer.Ordinal);
                var wideningItems = new List<string>();
                var seenWidening = new HashSet<string>(StringComparer.Ordinal);

                foreach (var item in nextList)
                {
                    var k = keyOf(item);
                    if (prevSetList.Contains(k) || seenWidening.Contains(k)) continue;
                    if ((isAdd && !exceptions.Contains(k)) || (!isAdd && exceptions.Contains(k)))
                    {
                        seenWidening.Add(k);
                        wideningItems.Add(item);
                    }
                }
                foreach (var item in prevList)
                {
                    var k = keyOf(item);
                    if (nextSetList.Contains(k) || seenWidening.Contains(k)) continue;
                    if ((!isAdd && !exceptions.Contains(k)) || (isAdd && exceptions.Contains(k)))
                    {
                        seenWidening.Add(k);
                        wideningItems.Add(item);
                    }
                }
                if (wideningItems.Count == 0)
                {
                    return new SettingChangeEvaluation(false, SettingGate.None, []);
                }
                var ownerStrings = new HashSet<string>(OwnerStrings(spec).Select(keyOf), StringComparer.Ordinal);
                var ownerItems = wideningItems.Where(i => ownerStrings.Contains(keyOf(i))).ToList();
                return new SettingChangeEvaluation(
                    true,
                    UpgradeGate(spec.Gate, ownerItems.Count > 0),
                    ownerItems);
            }
            case SettingWidensKind.Up:
            case SettingWidensKind.Down:
            {
                if (before?.Kind != SettingValueKind.Int || after?.Kind != SettingValueKind.Int)
                {
                    return new SettingChangeEvaluation(false, SettingGate.None, []);
                }
                var widened = spec.Widens.Kind == SettingWidensKind.Up
                    ? after.IntValue > before.IntValue
                    : after.IntValue < before.IntValue;
                if (!widened) return new SettingChangeEvaluation(false, SettingGate.None, []);
                var hitsOwner = OwnerInts(spec).Contains(after.IntValue);
                return new SettingChangeEvaluation(true, UpgradeGate(spec.Gate, hitsOwner), []);
            }
            case SettingWidensKind.BoolTrue:
            case SettingWidensKind.BoolFalse:
            {
                if (before?.Kind != SettingValueKind.Bool || after?.Kind != SettingValueKind.Bool)
                {
                    return new SettingChangeEvaluation(false, SettingGate.None, []);
                }
                var target = spec.Widens.Kind == SettingWidensKind.BoolTrue;
                var widened = before.BoolValue != after.BoolValue && after.BoolValue == target;
                return new SettingChangeEvaluation(widened, widened ? spec.Gate : SettingGate.None, []);
            }
            case SettingWidensKind.Set:
            {
                if (after is null || after.Equals(before))
                {
                    return new SettingChangeEvaluation(false, SettingGate.None, []);
                }
                var hitsOwner = after.Kind switch
                {
                    SettingValueKind.String => OwnerStrings(spec).Contains(after.StringValue!),
                    SettingValueKind.Int => OwnerInts(spec).Contains(after.IntValue),
                    _ => false,
                };
                return new SettingChangeEvaluation(true, UpgradeGate(spec.Gate, hitsOwner), []);
            }
            case SettingWidensKind.Order:
            {
                if (before?.Kind != SettingValueKind.String || after?.Kind != SettingValueKind.String)
                {
                    return new SettingChangeEvaluation(false, SettingGate.None, []);
                }
                var order = spec.Widens.OrderValues;
                var fromIdx = IndexOfOrdinal(order, before.StringValue!);
                var toIdx = IndexOfOrdinal(order, after.StringValue!);
                if (fromIdx < 0 || toIdx < 0 || toIdx <= fromIdx)
                {
                    return new SettingChangeEvaluation(false, SettingGate.None, []);
                }
                var hitsOwner = OwnerStrings(spec).Contains(after.StringValue!);
                return new SettingChangeEvaluation(true, UpgradeGate(spec.Gate, hitsOwner), []);
            }
            default:
                return new SettingChangeEvaluation(false, SettingGate.None, []);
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

    private static SettingValue? EffectiveSettingValue(DaemonSettings settings, SettingSpec spec)
    {
        if (spec.FileKey is not null)
        {
            return spec.FileKey.Value switch
            {
                SettingTopLevelFileKey.Capabilities => settings.Capabilities is not null
                    ? SettingValue.FromStringList(settings.Capabilities)
                    : DefaultAsValue(spec.DefaultValue),
                SettingTopLevelFileKey.DesktopAlwaysAllow or SettingTopLevelFileKey.DesktopApps =>
                    settings.DesktopAlwaysAllow is not null
                        ? SettingValue.FromStringList(settings.DesktopAlwaysAllow.Select(e => e.Id).ToList())
                        : settings.DesktopApps is not null
                            ? SettingValue.FromStringList(settings.DesktopApps)
                            : DefaultAsValue(spec.DefaultValue),
                SettingTopLevelFileKey.DesktopPermaban => settings.DesktopPermaban is not null
                    ? SettingValue.FromStringList(settings.DesktopPermaban.Select(e => e.Id).ToList())
                    : DefaultAsValue(spec.DefaultValue),
                SettingTopLevelFileKey.DesktopApp => settings.DesktopApp is not null
                    ? SettingValue.FromString(settings.DesktopApp)
                    : DefaultAsValue(spec.DefaultValue),
                SettingTopLevelFileKey.AxTreeApps => settings.AxTreeApps is not null
                    ? SettingValue.FromStringList(settings.AxTreeApps)
                    : DefaultAsValue(spec.DefaultValue),
                _ => DefaultAsValue(spec.DefaultValue),
            };
        }
        if (settings.Settings.TryGetValue(spec.Id, out var explicitVal))
        {
            return explicitVal;
        }
        return DefaultAsValue(spec.DefaultValue);
    }

    private static bool PromotesMigratedHighReachAllow(DaemonSettings before, DaemonSettings after)
    {
        if (after.DesktopAlwaysAllow is null) return false;
        var beforeConfirmed = new HashSet<string>(
            (before.DesktopAlwaysAllow ?? [])
                .Where(e => e.Via != DesktopAllowVia.Migrated)
                .Select(e => e.Id.ToLowerInvariant()),
            StringComparer.Ordinal);
        foreach (var entry in after.DesktopAlwaysAllow)
        {
            if (entry.Via == DesktopAllowVia.Migrated) continue;
            if (DesktopHighReach.CategoryForMacos(entry.Id) is null
                && DesktopHighReach.CategoryForWindows(entry.Id) is null)
            {
                continue;
            }
            if (!beforeConfirmed.Contains(entry.Id.ToLowerInvariant()))
            {
                return true;
            }
        }
        return false;
    }

    private static string? ValidateAfterSettingsForGate(
        DaemonSettings settings,
        DoctorFindingPlatform platform = DoctorFindingPlatform.Macos,
        WindowsRuntimeSelfIdentity? windowsSelf = null)
    {
        if (settings.Version != DaemonSettings.VersionV1 && settings.Version != DaemonSettings.VersionV2)
        {
            return "unsupported-version";
        }
        if (settings.DesktopApps is not null && settings.DesktopAlwaysAllow is not null) return "invalid-file";
        if (settings.Version == DaemonSettings.VersionV2 && settings.DesktopApps is not null) return "invalid-file";
        if (settings.Version == DaemonSettings.VersionV1
            && (settings.DesktopAlwaysAllow is not null || settings.DesktopPermaban is not null
                || settings.DesktopListsGeneration is not null || settings.DesktopListsSeal is not null
                || settings.Settings.Count > 0))
        {
            return "invalid-file";
        }
        if (settings.SettingDiagnostics.Count > 0) return "invalid-setting-value";

        if (settings.Capabilities is not null)
        {
            if (settings.Capabilities.Count == 0) return "empty-capabilities";
            var seen = new HashSet<string>(StringComparer.Ordinal);
            foreach (var name in settings.Capabilities)
            {
                if (Capabilities.IsRetired(name)) return "retired-capability";
                var tier = Capabilities.TierOf(name);
                if (tier is null) return "unknown-capability";
                if (!tier.Value.OfferedInPane()) return "capability-not-offered";
                if (!seen.Add(name)) return "duplicate-capability";
            }
        }
        if (settings.DesktopApps is not null)
        {
            if (settings.DesktopApps.Count > DesktopIdentity.MaxDesktopApps) return "too-many-apps";
            if (DaemonSettingsParser.ValidateDesktopEntries(settings.DesktopApps, platform, windowsSelf)
                .Any(s => s != DesktopEntryValidation.Valid))
            {
                return "invalid-bundle-id";
            }
        }
        if (settings.DesktopAlwaysAllow is not null)
        {
            if (settings.DesktopAlwaysAllow.Count > DesktopIdentity.MaxDesktopListEntries) return "too-many-apps";
            if (DaemonSettingsParser.ValidateDesktopEntries(
                    settings.DesktopAlwaysAllow.Select(e => e.Id).ToList(), platform, windowsSelf)
                .Any(s => s != DesktopEntryValidation.Valid))
            {
                return "invalid-bundle-id";
            }
            if (settings.DesktopAlwaysAllow.Any(e =>
                !DesktopIdentity.IsValidDesktopTimestamp(e.Added)
                || (platform == DoctorFindingPlatform.Windows
                    ? e.TeamId is not null
                    : ((e.TeamId is not null && !DesktopIdentity.IsValidDesktopSignerTeamId(e.TeamId))
                        || ((e.Via == DesktopAllowVia.Prompt || e.Via == DesktopAllowVia.Settings) && e.TeamId is null)))))
            {
                return "invalid-entry";
            }
        }
        if (settings.DesktopPermaban is not null)
        {
            if (settings.DesktopPermaban.Count > DesktopIdentity.MaxDesktopListEntries) return "too-many-apps";
            if (DaemonSettingsParser.ValidateDesktopEntries(
                    settings.DesktopPermaban.Select(e => e.Id).ToList(), platform, windowsSelf)
                .Any(s => s != DesktopEntryValidation.Valid))
            {
                return "invalid-bundle-id";
            }
            if (settings.DesktopPermaban.Any(e => !DesktopIdentity.IsValidDesktopTimestamp(e.Added)))
            {
                return "invalid-entry";
            }
        }
        if (settings.DesktopListsGeneration is not null
            && (settings.DesktopListsGeneration.Value < 1 || settings.DesktopListsGeneration.Value > DesktopIdentity.MaxDesktopListsGeneration))
        {
            return "invalid-entry";
        }
        var allowedIds = settings.AllowedDesktopIds;
        var bannedIds = settings.PermabannedDesktopIds;
        if (settings.DesktopApp is not null)
        {
            if (DaemonSettingsParser.ValidateSingleDesktopId(settings.DesktopApp, platform, windowsSelf) is not null)
            {
                return "invalid-bundle-id";
            }
            if (!allowedIds.Any(id => DaemonSettingsParser.SameDesktopId(id, settings.DesktopApp, platform))
                || bannedIds.Any(id => DaemonSettingsParser.SameDesktopId(id, settings.DesktopApp, platform)))
            {
                return "default-not-listed";
            }
        }
        else if (settings.Version == DaemonSettings.VersionV1 && (settings.DesktopApps?.Count ?? 0) > 1)
        {
            return "no-default-app";
        }
        if (settings.AxTreeApps is not null)
        {
            if (DaemonSettingsParser.ValidateDesktopEntries(settings.AxTreeApps, platform, windowsSelf)
                .Any(s => s != DesktopEntryValidation.Valid))
            {
                return "invalid-bundle-id";
            }
            if (settings.AxTreeApps.Any(e => !allowedIds.Any(id => DaemonSettingsParser.SameDesktopId(id, e, platform))))
            {
                return "ax-tree-app-not-listed";
            }
        }
        foreach (var id in settings.Settings.Keys.OrderBy(k => k, StringComparer.Ordinal))
        {
            var spec = SettingsRegistry.BySettingId(id);
            if (spec is null) return "unknown-key";
            if (spec.Status == SettingStatus.HardLine) return "hard-line-key";
            if (spec.Status != SettingStatus.Settable) return "unknown-key";
            if (spec.FileKey is not null) return "top-level-key-in-settings";
            if (spec.Env is null) return "store-only-key";
            if (spec.Validator is null) return "unknown-key";
            if (SettingsValidators.ValidateTypedValue(spec.Validator, settings.Settings[id]) is not null)
            {
                return "invalid-setting-value";
            }
        }
        if (settings.Settings.TryGetValue("desktop.axEnhancedApps", out var enh)
            && enh.Kind == SettingValueKind.StringList)
        {
            var treeIds = settings.AxTreeApps ?? [];
            if (enh.StringListValue!.Any(e =>
                !allowedIds.Any(id => DaemonSettingsParser.SameDesktopId(id, e, platform))
                || !treeIds.Any(id => DaemonSettingsParser.SameDesktopId(id, e, platform))))
            {
                return "ax-enhanced-app-not-listed";
            }
        }
        return null;
    }

    public static SettingsGateDecision EvaluateSettingsGate(
        DaemonSettings before,
        DaemonSettings after,
        DoctorFindingPlatform platform = DoctorFindingPlatform.Macos,
        WindowsRuntimeSelfIdentity? windowsSelf = null)
    {
        var invalid = ValidateAfterSettingsForGate(after, platform, windowsSelf);
        if (invalid is not null)
        {
            return new SettingsGateDecision(SettingGate.Owner, [], invalid);
        }

        var gate = SettingGate.None;
        var wideningChanges = new List<SettingsGateChange>();

        foreach (var spec in SettingsRegistry.Specs)
        {
            if (spec.Status != SettingStatus.Settable || (spec.FileKey is null && spec.Env is null))
            {
                continue;
            }
            var prev = EffectiveSettingValue(before, spec);
            var next = EffectiveSettingValue(after, spec);
            var eval = EvaluateSettingChange(spec, prev, next);

            if (spec.Id == "desktop.apps" && !eval.Widens && PromotesMigratedHighReachAllow(before, after))
            {
                eval = new SettingChangeEvaluation(true, spec.Gate, []);
            }

            if (eval.Widens)
            {
                wideningChanges.Add(new SettingsGateChange(spec.Id, spec.Pane, eval.Gate, eval.OwnerItems));
                gate = StrictestGate(gate, eval.Gate);
            }
        }

        return new SettingsGateDecision(gate, wideningChanges, null);
    }

    public static SettingsGateDecision EvaluateSettingsWriteGate(
        DaemonSettings after,
        byte[]? expectedBefore,
        DoctorFindingPlatform platform = DoctorFindingPlatform.Macos,
        WindowsRuntimeSelfIdentity? windowsSelf = null)
    {
        DaemonSettings before;
        if (expectedBefore is not null)
        {
            var parsed = DaemonSettingsParser.Parse(expectedBefore, platform, windowsSelf);
            before = parsed.IsSuccess ? parsed.Settings! : new DaemonSettings { Version = DaemonSettings.VersionV2 };
        }
        else
        {
            before = new DaemonSettings { Version = DaemonSettings.VersionV2 };
        }
        return EvaluateSettingsGate(before, after, platform, windowsSelf);
    }

    /// <summary>S4 raw bytes gate (matches Swift <c>evaluateSettingsBytesGate</c> and <c>settings-gate.json</c>).</summary>
    public static SettingsGateDecision EvaluateSettingsBytesGate(
        byte[]? beforeBytes,
        byte[] afterBytes,
        DoctorFindingPlatform platform = DoctorFindingPlatform.Macos,
        WindowsRuntimeSelfIdentity? windowsSelf = null)
    {
        var parsed = DaemonSettingsParser.Parse(afterBytes, platform, windowsSelf);
        if (!parsed.IsSuccess)
        {
            return new SettingsGateDecision(SettingGate.Owner, [], parsed.Error!.Code);
        }
        if (parsed.Settings!.SettingDiagnostics.Count > 0)
        {
            return new SettingsGateDecision(SettingGate.Owner, [], "invalid-setting-value");
        }
        return EvaluateSettingsWriteGate(parsed.Settings, beforeBytes, platform, windowsSelf);
    }

    private static string SpokenList(IReadOnlyList<string> items) => items.Count switch
    {
        0 => "",
        1 => items[0],
        _ => string.Join(", ", items.Take(items.Count - 1)) + " and " + items[^1],
    };

    private static IReadOnlyList<string>? SingleOwnerCapabilityNames(SettingsGateDecision decision)
    {
        if (decision.InvalidCode is not null) return null;
        var owners = decision.OwnerChanges;
        if (owners.Count == 1 && owners[0].Id == "capabilities.enabled" && owners[0].OwnerItems.Count > 0)
        {
            return owners[0].OwnerItems;
        }
        return null;
    }

    public static string SettingsOwnerAuthenticationReason(SettingsGateDecision decision)
    {
        if (decision.InvalidCode is not null)
        {
            return "change settings in its settings file";
        }
        var capNames = SingleOwnerCapabilityNames(decision);
        if (capNames is not null)
        {
            return $"turn on {SpokenList(capNames)} in its settings file";
        }
        var owners = decision.OwnerChanges;
        var uniquePanes = new List<string>();
        foreach (var change in owners)
        {
            var label = change.Pane is not null ? PaneDisplayName(change.Pane.Value) : "Settings";
            if (!uniquePanes.Contains(label, StringComparer.Ordinal))
            {
                uniquePanes.Add(label);
            }
        }
        if (uniquePanes.Count == 0)
        {
            return "change settings in its settings file";
        }
        if (uniquePanes.Count <= 3)
        {
            return $"change {SpokenList(uniquePanes)} in its settings file";
        }
        var firstTwo = new HashSet<string>(StringComparer.Ordinal) { uniquePanes[0], uniquePanes[1] };
        var remaining = owners.Count(c => !firstTwo.Contains(c.Pane is not null ? PaneDisplayName(c.Pane.Value) : "Settings"));
        return $"change {uniquePanes[0]}, {uniquePanes[1]} and {remaining} more settings in its settings file";
    }
}
