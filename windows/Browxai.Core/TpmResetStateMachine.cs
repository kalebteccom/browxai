#nullable enable

using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Security.Cryptography;
using System.Text;

namespace Browxai.Core;

public sealed record TpmResetObservedStatus(
    bool SealKeyFilePresent,
    bool PermabanMirrorFilePresent,
    bool TpmAuthKeysPresent,
    string TpmProbeState,
    ulong? HighestAuthKeyGeneration = null,
    SealKeyStrength? KeyStrength = SealKeyStrength.CngKsp,
    IReadOnlyList<string>? OnDiskPermabanIds = null,
    IReadOnlyList<string>? InheritedEnvPermabanIds = null)
{
    public IReadOnlyList<string> EffectiveOnDiskPermaban => OnDiskPermabanIds ?? [];
    public IReadOnlyList<string> EffectiveInheritedEnvPermaban => InheritedEnvPermabanIds ?? [];
}

public sealed record TpmResetEligibilityResult(bool IsEligible, string? RefusalCode = null)
{
    public static readonly TpmResetEligibilityResult Eligible = new(true, null);
    public static TpmResetEligibilityResult Refuse(string code) => new(false, code);
}

public enum TpmResetDialogPhase
{
    Idle,
    AwaitingConfirmation,
    Authorized,
    Cancelled,
}

public sealed record TpmResetDialogSession(
    string DialogNonceHex,
    string ResetDigest,
    long OpenedAtMonotonicMs,
    TpmResetObservedStatus ObservedStatus);

public sealed record TpmResetOpenResult(
    TpmResetDialogSession? Session,
    string? RefusalCode = null)
{
    public bool IsSuccess => RefusalCode is null && Session is not null;

    public static TpmResetOpenResult Ok(TpmResetDialogSession session) => new(session, null);
    public static TpmResetOpenResult Fail(string code) => new(null, code);
}

public sealed record TpmResetAuthorizationPlan(
    string FixedHelperSubcommand,
    string ExpectedResetDigest,
    IReadOnlyList<string> UnverifiedEnforcedPermaban,
    IReadOnlyList<string> VerifiedPermabanAfterReset,
    IReadOnlyList<string> AlwaysAllowAfterReset,
    ulong NextCleanSaveGeneration,
    bool UnverifiedBansPreserved);

public sealed record TpmResetAuthorizeResult(
    TpmResetAuthorizationPlan? Plan,
    string? RefusalCode = null)
{
    public bool IsSuccess => RefusalCode is null && Plan is not null;

    public static TpmResetAuthorizeResult Ok(TpmResetAuthorizationPlan plan) => new(plan, null);
    public static TpmResetAuthorizeResult Fail(string code) => new(null, code);
}

/// <summary>
/// Pure delete-both TPM key-family reset state machine (RFC 0028 W3 §2.4, S5, S7).
///
/// Security invariants:
/// - Refuses any state other than exact delete-both (both <c>desktop-lists.sealkey</c> and
///   <c>permaban_mirror</c> absent while <c>&lt;base&gt;.auth.g*</c> TPM PCP keys exist)
///   with <c>seal-reset-not-required</c>.
/// - Refuses <c>ProviderUnavailable</c> or any transient TPM error with
///   <c>seal-provider-unavailable</c> so transient failures never delete keys.
/// - Binds a fresh per-dialog 128-bit CSPRNG nonce + exact observed status snapshot
///   (zero timestamp buckets) into the <see cref="OwnerAuthProof"/> digest.
/// - Enforces a 750 ms monotonic accidental-click guard and single-use nonce consumption.
/// - Preserves all on-disk <c>desktopPermaban</c> entries, inherited env bans, and built-in
///   bans as unverified enforced bans across reset until explicitly re-sealed.
/// </summary>
public sealed class TpmResetStateMachine
{
    public const string FixedHelperSubcommand = "seal-reset-family";
    public const string ResetDigestDomainSeparator = "browxai-tpm-reset-family-v1";
    public const long AccidentalClickGuardMs = 750;
    public const int DialogNonceBytes = 16;

    private readonly Func<long> _monotonicNowMs;
    private readonly Func<byte[]> _nonceGenerator;
    private readonly HashSet<string> _consumedNonces = new(StringComparer.Ordinal);

    private TpmResetDialogSession? _activeSession;

    public TpmResetDialogPhase Phase { get; private set; } = TpmResetDialogPhase.Idle;
    public TpmResetDialogSession? ActiveSession => _activeSession;

    public TpmResetStateMachine(
        Func<long>? monotonicNowMs = null,
        Func<byte[]>? nonceGenerator = null)
    {
        _monotonicNowMs = monotonicNowMs ?? DefaultMonotonicNowMs;
        _nonceGenerator = nonceGenerator ?? GenerateCsprngNonce;
    }

    public static TpmResetEligibilityResult EvaluateEligibility(TpmResetObservedStatus status)
    {
        ArgumentNullException.ThrowIfNull(status);
        var probe = status.TpmProbeState?.Trim().ToLowerInvariant() ?? "";
        if (probe != "available")
        {
            return TpmResetEligibilityResult.Refuse("seal-provider-unavailable");
        }
        if (status.KeyStrength == SealKeyStrength.DpapiFallback)
        {
            return TpmResetEligibilityResult.Refuse("seal-reset-not-required");
        }
        var isExactDeleteBoth =
            !status.SealKeyFilePresent
            && !status.PermabanMirrorFilePresent
            && status.TpmAuthKeysPresent;
        return isExactDeleteBoth
            ? TpmResetEligibilityResult.Eligible
            : TpmResetEligibilityResult.Refuse("seal-reset-not-required");
    }

    /// <summary>
    /// Compute canonical SHA-256 hex digest binding a per-dialog CSPRNG nonce and the exact
    /// observed seal status snapshot (zero timestamp buckets).
    /// </summary>
    public static string ComputeResetDigest(string dialogNonceHex, TpmResetObservedStatus status)
    {
        ArgumentNullException.ThrowIfNull(status);
        var onDiskBans = CanonicalSortedDistinct(status.EffectiveOnDiskPermaban);
        var envBans = CanonicalSortedDistinct(status.EffectiveInheritedEnvPermaban);
        var lines = new List<string>
        {
            ResetDigestDomainSeparator,
            $"nonce:{dialogNonceHex}",
            $"probe:{status.TpmProbeState.Trim().ToLowerInvariant()}",
            $"sealKeyPresent:{(status.SealKeyFilePresent ? "1" : "0")}",
            $"mirrorPresent:{(status.PermabanMirrorFilePresent ? "1" : "0")}",
            $"authKeysPresent:{(status.TpmAuthKeysPresent ? "1" : "0")}",
            $"highestGen:{(status.HighestAuthKeyGeneration?.ToString(CultureInfo.InvariantCulture) ?? "none")}",
            $"strength:{(status.KeyStrength?.RawValue() ?? "none")}",
            $"onDiskBans:{onDiskBans.Count.ToString(CultureInfo.InvariantCulture)}",
        };
        lines.AddRange(onDiskBans);
        lines.Add($"envBans:{envBans.Count.ToString(CultureInfo.InvariantCulture)}");
        lines.AddRange(envBans);
        var bytes = Encoding.UTF8.GetBytes(string.Join("\n", lines) + "\n");
        return Convert.ToHexStringLower(SHA256.HashData(bytes));
    }

    /// <summary>
    /// Compute the full set of runtime-enforced unverified permabans that remain active across
    /// a delete-both reset: on-disk <c>desktopPermaban</c>, inherited env bans, and built-in
    /// Windows permaban keys. Zero bans are dropped across reset.
    /// </summary>
    public static IReadOnlyList<string> BuildPostResetUnverifiedEnforcedPermaban(TpmResetObservedStatus status)
    {
        var builtIn = DesktopIdentity.BuiltInPermabanWindows.Select(e => e.Key);
        var combined = DaemonEnvHandoffModel.UnionDesktopLists(
            DaemonEnvHandoffModel.UnionDesktopLists(status.EffectiveOnDiskPermaban, status.EffectiveInheritedEnvPermaban),
            builtIn);
        return CanonicalSortedDistinct(combined);
    }

    public TpmResetOpenResult OpenDialog(TpmResetObservedStatus observedStatus)
    {
        var eligibility = EvaluateEligibility(observedStatus);
        if (!eligibility.IsEligible)
        {
            _activeSession = null;
            Phase = TpmResetDialogPhase.Idle;
            return TpmResetOpenResult.Fail(eligibility.RefusalCode!);
        }

        var rawNonce = _nonceGenerator();
        if (rawNonce is null || rawNonce.Length < DialogNonceBytes)
        {
            return TpmResetOpenResult.Fail("reset-nonce-generation-failed");
        }
        var nonceHex = Convert.ToHexStringLower(rawNonce);
        if (_consumedNonces.Contains(nonceHex))
        {
            return TpmResetOpenResult.Fail("reset-nonce-replayed");
        }

        var digest = ComputeResetDigest(nonceHex, observedStatus);
        var session = new TpmResetDialogSession(
            nonceHex,
            digest,
            _monotonicNowMs(),
            observedStatus);
        _activeSession = session;
        Phase = TpmResetDialogPhase.AwaitingConfirmation;
        return TpmResetOpenResult.Ok(session);
    }

    public bool CanConfirmNow()
    {
        if (Phase != TpmResetDialogPhase.AwaitingConfirmation || _activeSession is null)
        {
            return false;
        }
        var elapsed = _monotonicNowMs() - _activeSession.OpenedAtMonotonicMs;
        return elapsed >= AccidentalClickGuardMs;
    }

    public void CancelDialog()
    {
        if (_activeSession is not null)
        {
            _consumedNonces.Add(_activeSession.DialogNonceHex);
        }
        _activeSession = null;
        Phase = TpmResetDialogPhase.Cancelled;
    }

    /// <summary>
    /// Validate eligibility, 750 ms accidental-click guard, constant-time dialog nonce match,
    /// and unchanged observed status snapshot, burning the dialog nonce and returning the
    /// <see cref="TpmResetAuthorizationPlan"/> WITHOUT consuming <see cref="OwnerAuthProof"/>.
    /// Callers pass the returned plan together with the unconsumed <see cref="OwnerAuthProof"/>
    /// directly to <c>HelperSealClient.ResetKeyFamilyAsync</c>, which atomically consumes the
    /// single-use proof immediately before spawning <c>seal-reset-family</c>.
    /// </summary>
    public TpmResetAuthorizeResult PrepareResetPlan(
        string submittedNonceHex,
        TpmResetObservedStatus currentObservedStatus)
    {
        return ValidateAndBuildPlan(
            proof: null,
            consumeProof: false,
            submittedNonceHex: submittedNonceHex,
            currentObservedStatus: currentObservedStatus);
    }

    public TpmResetAuthorizeResult AuthorizeReset(
        OwnerAuthProof? proof,
        string submittedNonceHex,
        TpmResetObservedStatus currentObservedStatus)
    {
        return ValidateAndBuildPlan(
            proof: proof,
            consumeProof: true,
            submittedNonceHex: submittedNonceHex,
            currentObservedStatus: currentObservedStatus);
    }

    private TpmResetAuthorizeResult ValidateAndBuildPlan(
        OwnerAuthProof? proof,
        bool consumeProof,
        string submittedNonceHex,
        TpmResetObservedStatus currentObservedStatus)
    {
        if (!string.IsNullOrEmpty(submittedNonceHex) && _consumedNonces.Contains(submittedNonceHex))
        {
            return TpmResetAuthorizeResult.Fail("reset-nonce-replayed");
        }
        if (Phase != TpmResetDialogPhase.AwaitingConfirmation || _activeSession is null)
        {
            return TpmResetAuthorizeResult.Fail("reset-dialog-not-open");
        }
        var eligibility = EvaluateEligibility(currentObservedStatus);
        if (!eligibility.IsEligible)
        {
            return TpmResetAuthorizeResult.Fail(eligibility.RefusalCode!);
        }

        // Burn the dialog nonce on ANY post-eligibility failure so failed attempts
        // (timing guard, nonce mismatch, status drift, missing/invalid proof) cannot reuse it.
        var active = _activeSession;
        TpmResetAuthorizeResult BurnAndFail(string code)
        {
            _consumedNonces.Add(active.DialogNonceHex);
            _activeSession = null;
            Phase = TpmResetDialogPhase.Idle;
            return TpmResetAuthorizeResult.Fail(code);
        }

        var elapsed = _monotonicNowMs() - active.OpenedAtMonotonicMs;
        if (elapsed < AccidentalClickGuardMs) return BurnAndFail("confirm-delay-not-elapsed");

        if (string.IsNullOrEmpty(submittedNonceHex)) return BurnAndFail("reset-nonce-mismatch");
        var expectedNonceBytes = Encoding.UTF8.GetBytes(active.DialogNonceHex);
        var actualNonceBytes = Encoding.UTF8.GetBytes(submittedNonceHex);
        if (!CryptographicOperations.FixedTimeEquals(expectedNonceBytes, actualNonceBytes))
            return BurnAndFail("reset-nonce-mismatch");

        var expectedDigest = ComputeResetDigest(active.DialogNonceHex, currentObservedStatus);
        if (!string.Equals(expectedDigest, active.ResetDigest, StringComparison.Ordinal))
            return BurnAndFail("reset-status-changed");

        if (consumeProof)
        {
            if (proof is null) return BurnAndFail("owner-auth-required");
            if (!proof.Consume(expectedDigest)) return BurnAndFail("owner-auth-invalid");
        }

        _consumedNonces.Add(active.DialogNonceHex);
        _activeSession = null;
        Phase = TpmResetDialogPhase.Authorized;

        var unverifiedEnforced = BuildPostResetUnverifiedEnforcedPermaban(currentObservedStatus);
        return TpmResetAuthorizeResult.Ok(new TpmResetAuthorizationPlan(
            FixedHelperSubcommand: FixedHelperSubcommand,
            ExpectedResetDigest: expectedDigest,
            UnverifiedEnforcedPermaban: unverifiedEnforced,
            VerifiedPermabanAfterReset: [],
            AlwaysAllowAfterReset: [],
            NextCleanSaveGeneration: 1,
            UnverifiedBansPreserved: true));
    }

    private static List<string> CanonicalSortedDistinct(IReadOnlyList<string> items)
    {
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var output = new List<string>();
        foreach (var raw in items)
        {
            var trimmed = raw?.Trim();
            if (string.IsNullOrEmpty(trimmed)) continue;
            if (seen.Add(trimmed))
            {
                output.Add(trimmed);
            }
        }
        output.Sort(static (a, b) =>
        {
            var ci = StringComparer.OrdinalIgnoreCase.Compare(a, b);
            return ci != 0 ? ci : StringComparer.Ordinal.Compare(a, b);
        });
        return output;
    }

    private static byte[] GenerateCsprngNonce()
    {
        var buf = new byte[DialogNonceBytes];
        RandomNumberGenerator.Fill(buf);
        return buf;
    }

    private static long DefaultMonotonicNowMs() => Environment.TickCount64;
}
