#nullable enable

using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using Browxai.Core;

namespace Browxai.Platform.Windows;

/// <summary>
/// Type-safe container for TPM-authenticated or owner-authorized permaban entries.
/// <see cref="HelperSealClient.WriteSealAsync"/> and <see cref="HelperSealClient.RotateSealAsync"/>
/// accept ONLY <see cref="VerifiedPermabanSet"/> so unverified bans recovered from a tampered
/// seal envelope can never be promoted into a TPM-signed write (RFC 0028 W1b / W2c).
/// </summary>
public sealed class VerifiedPermabanSet
{
    public const int MaxEntries = 256;
    public const int MaxTotalUtf8Bytes = 16 * 1024;

    public static readonly VerifiedPermabanSet Empty = new([]);

    public IReadOnlyList<string> Entries { get; }

    private VerifiedPermabanSet(IReadOnlyList<string> entries)
    {
        Entries = entries;
    }

    /// <summary>
    /// Construct a <see cref="VerifiedPermabanSet"/> strictly from TPM-authenticated or
    /// owner-authorized entries, deduplicated case-insensitively and sorted canonically.
    /// </summary>
    public static VerifiedPermabanSet FromVerifiedEntries(IEnumerable<string> verifiedEntries)
    {
        ArgumentNullException.ThrowIfNull(verifiedEntries);
        var normalized = NormalizeAndBound(verifiedEntries);
        return new VerifiedPermabanSet(normalized);
    }

    /// <summary>
    /// Return a new <see cref="VerifiedPermabanSet"/> unioning this verified set with additional
    /// owner-authorized entries.
    /// </summary>
    public VerifiedPermabanSet WithAddedVerifiedEntries(IEnumerable<string> addedVerifiedEntries)
    {
        ArgumentNullException.ThrowIfNull(addedVerifiedEntries);
        return new VerifiedPermabanSet(NormalizeAndBound(Entries.Concat(addedVerifiedEntries)));
    }

    /// <summary>
    /// Compute the in-memory runtime enforcement union of <paramref name="verified"/> and
    /// <paramref name="unverified"/> bans. Returns a plain list so it can be enforced in memory
    /// (e.g. <c>BROWX_DESKTOP_PERMABAN</c>) without ever being accepted by
    /// <see cref="HelperSealClient.WriteSealAsync"/> or <see cref="HelperSealClient.RotateSealAsync"/>.
    /// </summary>
    public static IReadOnlyList<string> MergeEnforcedPermaban(
        VerifiedPermabanSet verified,
        IEnumerable<string> unverified)
    {
        ArgumentNullException.ThrowIfNull(verified);
        ArgumentNullException.ThrowIfNull(unverified);
        return NormalizeUnboundedUnion(verified.Entries.Concat(unverified));
    }

    private static List<string> NormalizeAndBound(IEnumerable<string> raw)
    {
        var list = NormalizeUnboundedUnion(raw);
        if (list.Count > MaxEntries)
        {
            throw new ArgumentException($"Verified permaban count exceeds {MaxEntries} entries.", nameof(raw));
        }
        var totalBytes = list.Sum(s => Encoding.UTF8.GetByteCount(s));
        if (totalBytes > MaxTotalUtf8Bytes)
        {
            throw new ArgumentException($"Verified permaban byte size exceeds {MaxTotalUtf8Bytes} bytes.", nameof(raw));
        }
        return list;
    }

    private static List<string> NormalizeUnboundedUnion(IEnumerable<string> raw)
    {
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var output = new List<string>();
        foreach (var item in raw)
        {
            var trimmed = item?.Trim();
            if (string.IsNullOrEmpty(trimmed))
            {
                continue;
            }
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
}

public sealed record HelperCommandExecutionResult(
    int ExitCode,
    string Stdout,
    string Stderr,
    bool TimedOut = false,
    bool OutputOverflow = false);

/// <summary>
/// Injectable process-runner seam for invoking the staged digest-pinned
/// <c>browxai-desktop-helper.exe</c> with a single fixed subcommand and JSON stdin.
/// </summary>
public interface IHelperSealProcessRunner
{
    Task<HelperCommandExecutionResult> RunFixedCommandAsync(
        string stagedHelperPath,
        string fixedSubcommand,
        string stdinJson,
        IReadOnlyDictionary<string, string> scrubbedEnv,
        TimeSpan timeout,
        CancellationToken ct = default);
}

public sealed record HelperSealReadOutcome(
    SealKeyStoreRead StoreRead,
    SealKeyStrength? Strength,
    bool MustRotateKey,
    VerifiedPermabanSet VerifiedPermaban,
    IReadOnlyList<string> UnverifiedPermaban,
    IReadOnlyList<string> EnforcedPermaban,
    string? ErrorCode,
    string KeyAclPosture = "unknown");

public sealed record HelperSealMutateOutcome(
    bool Ok,
    byte[]? KeyBytes = null,
    ulong? Generation = null,
    SealKeyStrength? Strength = null,
    string? KeyCheckValue = null,
    VerifiedPermabanSet? VerifiedPermaban = null,
    IReadOnlyList<string>? Warnings = null,
    bool MustRotateKey = false,
    string? ErrorCode = null);

public sealed record HelperSealStatusOutcome(
    bool Ok,
    bool TpmAvailable,
    string TpmProbeState,
    SealKeyStrength? Strength,
    bool StorePresent,
    ulong? Generation,
    VerifiedPermabanSet VerifiedPermaban,
    IReadOnlyList<string> UnverifiedPermaban,
    IReadOnlyList<string> EnforcedPermaban,
    string? ErrorCode,
    string KeyAclPosture = "unknown",
    bool MirrorPresent = false,
    bool TpmAuthKeysPresent = false,
    ulong? HighestAuthKeyGeneration = null)
{
    /// <summary>
    /// Project this status probe snapshot into a <see cref="TpmResetObservedStatus"/>
    /// for <see cref="TpmResetStateMachine"/> eligibility and digest binding.
    /// </summary>
    public TpmResetObservedStatus ToTpmResetObservedStatus(
        IReadOnlyList<string>? onDiskPermabanIds = null,
        IReadOnlyList<string>? inheritedEnvPermabanIds = null) =>
        new(
            SealKeyFilePresent: StorePresent,
            PermabanMirrorFilePresent: MirrorPresent,
            TpmAuthKeysPresent: TpmAuthKeysPresent,
            TpmProbeState: TpmProbeState,
            HighestAuthKeyGeneration: HighestAuthKeyGeneration,
            KeyStrength: Strength ?? (TpmAvailable ? SealKeyStrength.CngKsp : null),
            OnDiskPermabanIds: onDiskPermabanIds,
            InheritedEnvPermabanIds: inheritedEnvPermabanIds);
}

/// <summary>
/// Structured outcome of <see cref="HelperSealClient.ResetKeyFamilyAsync"/>.
/// <list type="bullet">
/// <item><see cref="UiProtectedKeySigned"/> records that the helper verified a challenge
/// signature from the highest-generation auth key whose CNG policy carries
/// <c>NCRYPT_UI_PROTECT_KEY_FLAG</c> invoked without <c>NCRYPT_SILENT_FLAG</c> (this does
/// not directly prove an interactive OS dialog was rendered).</item>
/// <item><see cref="PartialReset"/> is <c>true</c> when one or more keys were reported deleted
/// before a failure or fail-closed refusal.</item>
/// <item><see cref="Indeterminate"/> is <c>true</c> when the helper timed out and was killed,
/// so the caller must re-check <c>seal-status</c> before retrying.</item>
/// </list>
/// </summary>
public sealed record SealResetResult(
    bool Ok,
    int DeletedKeyCount = 0,
    ulong? ChallengedGeneration = null,
    string KeyAclPosture = "unknown",
    string? ErrorCode = null,
    bool UiProtectedKeySigned = false,
    bool PartialReset = false,
    bool Indeterminate = false);

/// <summary>
/// Injectable contract for the digest-pinned helper seal client so
/// <see cref="DaemonSettingsWriter"/> and delete-both TPM reset flows can work with
/// both live <see cref="HelperSealClient"/> and deterministic test doubles while
/// preserving compile-time <see cref="VerifiedPermabanSet"/> and single-use
/// <see cref="OwnerAuthProof"/> enforcement (RFC 0028 W3 S5, S7).
/// </summary>
public interface IHelperSealClient
{
    Task<HelperSealReadOutcome> ReadSealAsync(CancellationToken ct = default);

    Task<HelperSealMutateOutcome> WriteSealAsync(
        VerifiedPermabanSet verifiedPermaban,
        string userPresence = "best-effort",
        CancellationToken ct = default);

    Task<HelperSealMutateOutcome> RotateSealAsync(
        VerifiedPermabanSet verifiedPermaban,
        string userPresence = "best-effort",
        CancellationToken ct = default);

    Task<HelperSealStatusOutcome> GetStatusAsync(CancellationToken ct = default);

    Task<SealResetResult> ResetKeyFamilyAsync(
        OwnerAuthProof? ownerAuthProof,
        TpmResetAuthorizationPlan authorizationPlan,
        CancellationToken ct = default,
        bool isConfigReadOnly = false);
}

/// <summary>
/// Fail-closed C# client for the digest-pinned <c>browxai-desktop-helper.exe</c>
/// narrow fixed seal command surface (<c>seal-read</c>, <c>seal-write</c>,
/// <c>seal-rotate</c>, <c>seal-status</c>, <c>seal-reset-family</c>; RFC 0028 section 4.3, S7).
///
/// Security invariants:
/// - Zero path or key-name arguments are ever passed to the helper binary.
/// - Re-hashes the held <see cref="FileShare.Read"/> staged helper handle immediately before every spawn.
/// - Scrubbed child environment strips <c>NODE_OPTIONS</c> and <c>BROWX_*</c> overrides.
/// - <see cref="WriteSealAsync"/> and <see cref="RotateSealAsync"/> accept ONLY
///   <see cref="VerifiedPermabanSet"/> so unverified bans cannot be promoted into a TPM-signed write.
/// - <see cref="ResetKeyFamilyAsync"/> validates <see cref="TpmResetAuthorizationPlan"/> and
///   atomically consumes the single-use 60 s monotonic <see cref="OwnerAuthProof"/> bound to
///   <see cref="TpmResetAuthorizationPlan.ExpectedResetDigest"/> BEFORE spawning <c>seal-reset-family</c>.
/// - Any non-zero exit code, timeout, oversized stdout (&gt; 64 KiB, failing immediately with
///   child process kill), or malformed JSON fails closed without silently regenerating keys.
/// - Memory residual note: decoded <c>byte[]</c> seal keys are zeroized by callers after use,
///   but intermediate managed <c>string</c> / <see cref="JsonDocument"/> copies of base64 key text
///   in the GC heap are not deterministically zeroizable (documented same-user residual).
/// </summary>
public sealed class HelperSealClient : IHelperSealClient
{
    public const int WireVersion = 1;
    public const int MaxStdoutBytes = 64 * 1024;
    public static readonly TimeSpan DefaultTimeout = TimeSpan.FromSeconds(10);
    public static readonly TimeSpan DefaultResetTimeout = TimeSpan.FromSeconds(60);

    private static readonly HashSet<string> AllowedSubcommands = new(StringComparer.Ordinal)
    {
        "seal-read",
        "seal-write",
        "seal-rotate",
        "seal-status",
        "seal-reset-family",
    };

    private readonly StagedHelperBinary? _stagedHelper;
    private readonly string _stagedHelperPath;
    private readonly IHelperSealProcessRunner _runner;
    private readonly IReadOnlyDictionary<string, string> _inheritedEnv;
    private readonly TimeSpan _timeout;
    private readonly TimeSpan _resetTimeout;

    public HelperSealClient(
        StagedHelperBinary stagedHelper,
        IHelperSealProcessRunner? runner = null,
        IReadOnlyDictionary<string, string>? inheritedEnv = null,
        TimeSpan? timeout = null)
    {
        ArgumentNullException.ThrowIfNull(stagedHelper);
        _stagedHelper = stagedHelper;
        _stagedHelperPath = stagedHelper.StagedExecutablePath;
        _runner = runner ?? DefaultHelperSealProcessRunner.Instance;
        _inheritedEnv = inheritedEnv is null ? InheritedBrowxEnvironment.Snapshot() : InheritedBrowxEnvironment.Normalize(inheritedEnv);
        _timeout = timeout ?? DefaultTimeout;
        _resetTimeout = timeout ?? DefaultResetTimeout;
    }

    internal HelperSealClient(
        string stagedHelperPath,
        IHelperSealProcessRunner runner,
        IReadOnlyDictionary<string, string>? inheritedEnv = null,
        TimeSpan? timeout = null)
    {
        _stagedHelper = null;
        _stagedHelperPath = stagedHelperPath;
        _runner = runner;
        _inheritedEnv = InheritedBrowxEnvironment.Normalize(inheritedEnv ?? new Dictionary<string, string>(StringComparer.Ordinal));
        _timeout = timeout ?? DefaultTimeout;
        _resetTimeout = timeout ?? DefaultResetTimeout;
    }

    public async Task<HelperSealReadOutcome> ReadSealAsync(CancellationToken ct = default)
    {
        var exec = await InvokeFixedAsync("seal-read", "{\"version\":1}", ct).ConfigureAwait(false);
        if (exec.TimedOut)
        {
            return FailClosedRead("helper-seal-timeout");
        }
        if (exec.OutputOverflow)
        {
            return FailClosedRead("helper-seal-output-overflow");
        }
        if (string.Equals(exec.Stderr, "helper-staged-digest-mismatch", StringComparison.Ordinal))
        {
            return FailClosedRead("helper-staged-digest-mismatch");
        }
        if (string.IsNullOrWhiteSpace(exec.Stdout) || Encoding.UTF8.GetByteCount(exec.Stdout) > MaxStdoutBytes)
        {
            return FailClosedRead("helper-seal-malformed-response");
        }

        using var doc = StrictJson.ParseStrict(Encoding.UTF8.GetBytes(exec.Stdout));
        if (doc is null || doc.RootElement.ValueKind != JsonValueKind.Object)
        {
            return FailClosedRead("helper-seal-malformed-response");
        }

        var root = doc.RootElement;
        if (!ValidateCommonHeader(root, "seal-read"))
        {
            return FailClosedRead("helper-seal-malformed-response");
        }

        VerifiedPermabanSet verified;
        try
        {
            verified = VerifiedPermabanSet.FromVerifiedEntries(ReadStringArray(root, "verifiedPermaban"));
        }
        catch (ArgumentException)
        {
            return FailClosedRead("helper-seal-permaban-bounds-exceeded");
        }

        var unverified = ReadStringArray(root, "unverifiedPermaban");
        var enforced = VerifiedPermabanSet.MergeEnforcedPermaban(verified, unverified);
        var errorCode = ReadOptionalString(root, "errorCode");
        var strength = SealKeyStrengthExtensions.Parse(ReadOptionalString(root, "strength"));
        var keyAclPosture = NormalizeKeyAclPosture(ReadOptionalString(root, "keyAclPosture"));
        var status = ReadOptionalString(root, "status");

        if (exec.ExitCode != 0)
        {
            return new HelperSealReadOutcome(
                StoreRead: SealKeyStoreRead.Unreadable(errorCode ?? "helper-seal-exit-nonzero"),
                Strength: strength,
                MustRotateKey: false,
                VerifiedPermaban: verified,
                UnverifiedPermaban: unverified,
                EnforcedPermaban: enforced,
                ErrorCode: errorCode ?? "helper-seal-exit-nonzero",
                KeyAclPosture: keyAclPosture);
        }

        switch (status)
        {
            case "missing":
                return new HelperSealReadOutcome(
                    StoreRead: SealKeyStoreRead.Missing,
                    Strength: null,
                    MustRotateKey: false,
                    VerifiedPermaban: verified,
                    UnverifiedPermaban: unverified,
                    EnforcedPermaban: enforced,
                    ErrorCode: null,
                    KeyAclPosture: keyAclPosture);

            case "pre-seeded-refused":
                return new HelperSealReadOutcome(
                    StoreRead: SealKeyStoreRead.Unreadable(errorCode ?? "pre-seeded-key-store"),
                    Strength: strength,
                    MustRotateKey: true,
                    VerifiedPermaban: verified,
                    UnverifiedPermaban: unverified,
                    EnforcedPermaban: enforced,
                    ErrorCode: errorCode ?? "pre-seeded-key-store",
                    KeyAclPosture: keyAclPosture);

            case "active":
            {
                var keyB64 = ReadOptionalString(root, "keyBase64");
                var keyBytes = keyB64 is not null
                    ? StrictJson.DecodeStrictBase64(keyB64, DesktopSealModel.SealKeyBytes)
                    : null;
                if (keyBytes is null
                    || !root.TryGetProperty("generation", out var genEl)
                    || !StrictJson.TryGetSafeInt64(genEl, out var genLong)
                    || genLong < 1
                    || strength is null)
                {
                    if (keyBytes is not null)
                    {
                        CryptographicOperations.ZeroMemory(keyBytes);
                    }
                    return new HelperSealReadOutcome(
                        StoreRead: SealKeyStoreRead.Unreadable("helper-seal-malformed-response"),
                        Strength: null,
                        MustRotateKey: false,
                        VerifiedPermaban: verified,
                        UnverifiedPermaban: unverified,
                        EnforcedPermaban: enforced,
                        ErrorCode: "helper-seal-malformed-response",
                        KeyAclPosture: keyAclPosture);
                }

                // Store ONLY TPM-verified entries in SealKeyStoreRecord.LastGoodPermaban (never unverified!).
                var record = new SealKeyStoreRecord(
                    Key: keyBytes,
                    Generation: (ulong)genLong,
                    LastGoodPermaban: verified.Entries,
                    Strength: strength.Value);
                return new HelperSealReadOutcome(
                    StoreRead: SealKeyStoreRead.Present(record),
                    Strength: strength,
                    MustRotateKey: false,
                    VerifiedPermaban: verified,
                    UnverifiedPermaban: unverified,
                    EnforcedPermaban: enforced,
                    ErrorCode: null,
                    KeyAclPosture: keyAclPosture);
            }

            default:
                return new HelperSealReadOutcome(
                    StoreRead: SealKeyStoreRead.Unreadable(errorCode ?? "helper-seal-failed"),
                    Strength: strength,
                    MustRotateKey: false,
                    VerifiedPermaban: verified,
                    UnverifiedPermaban: unverified,
                    EnforcedPermaban: enforced,
                    ErrorCode: errorCode ?? "helper-seal-failed",
                    KeyAclPosture: keyAclPosture);
        }
    }

    public Task<HelperSealMutateOutcome> WriteSealAsync(
        VerifiedPermabanSet verifiedPermaban,
        string userPresence = "best-effort",
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(verifiedPermaban);
        return MutateSealAsync("seal-write", verifiedPermaban, userPresence, ct);
    }

    public Task<HelperSealMutateOutcome> RotateSealAsync(
        VerifiedPermabanSet verifiedPermaban,
        string userPresence = "best-effort",
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(verifiedPermaban);
        return MutateSealAsync("seal-rotate", verifiedPermaban, userPresence, ct);
    }

    public async Task<HelperSealStatusOutcome> GetStatusAsync(CancellationToken ct = default)
    {
        var exec = await InvokeFixedAsync("seal-status", "{\"version\":1}", ct).ConfigureAwait(false);
        if (exec.TimedOut || exec.OutputOverflow
            || string.Equals(exec.Stderr, "helper-staged-digest-mismatch", StringComparison.Ordinal)
            || string.IsNullOrWhiteSpace(exec.Stdout)
            || Encoding.UTF8.GetByteCount(exec.Stdout) > MaxStdoutBytes)
        {
            var errCode = exec.TimedOut
                ? "helper-seal-timeout"
                : exec.OutputOverflow
                    ? "helper-seal-output-overflow"
                    : string.Equals(exec.Stderr, "helper-staged-digest-mismatch", StringComparison.Ordinal)
                        ? "helper-staged-digest-mismatch"
                        : "helper-seal-malformed-response";
            return new HelperSealStatusOutcome(
                Ok: false,
                TpmAvailable: false,
                TpmProbeState: "transient-error",
                Strength: null,
                StorePresent: false,
                Generation: null,
                VerifiedPermaban: VerifiedPermabanSet.Empty,
                UnverifiedPermaban: [],
                EnforcedPermaban: [],
                ErrorCode: errCode);
        }

        using var doc = StrictJson.ParseStrict(Encoding.UTF8.GetBytes(exec.Stdout));
        if (doc is null || doc.RootElement.ValueKind != JsonValueKind.Object || !ValidateCommonHeader(doc.RootElement, "seal-status"))
        {
            return new HelperSealStatusOutcome(
                false, false, "transient-error", null, false, null,
                VerifiedPermabanSet.Empty, [], [], "helper-seal-malformed-response");
        }

        var root = doc.RootElement;
        var ok = exec.ExitCode == 0 && root.TryGetProperty("ok", out var okEl) && okEl.ValueKind == JsonValueKind.True;
        var tpmAvail = root.TryGetProperty("tpmAvailable", out var taEl) && taEl.ValueKind == JsonValueKind.True;
        var probeState = ReadOptionalString(root, "tpmProbeState") ?? "transient-error";
        var strength = SealKeyStrengthExtensions.Parse(ReadOptionalString(root, "strength"));
        var keyAclPosture = NormalizeKeyAclPosture(ReadOptionalString(root, "keyAclPosture"));
        var storePresent = root.TryGetProperty("storePresent", out var spEl) && spEl.ValueKind == JsonValueKind.True;
        var mirrorPresent = root.TryGetProperty("mirrorPresent", out var mpEl) && mpEl.ValueKind == JsonValueKind.True;
        var tpmAuthKeysPresent = root.TryGetProperty("tpmAuthKeysPresent", out var akEl) && akEl.ValueKind == JsonValueKind.True;
        ulong? highestAuthGen = null;
        if (root.TryGetProperty("highestAuthKeyGeneration", out var hgEl)
            && StrictJson.TryGetSafeInt64(hgEl, out var hg)
            && hg >= 1)
        {
            highestAuthGen = (ulong)hg;
        }
        ulong? gen = null;
        if (root.TryGetProperty("generation", out var genEl) && StrictJson.TryGetSafeInt64(genEl, out var g) && g >= 1)
        {
            gen = (ulong)g;
        }

        VerifiedPermabanSet verified;
        try
        {
            verified = VerifiedPermabanSet.FromVerifiedEntries(ReadStringArray(root, "verifiedPermaban"));
        }
        catch (ArgumentException)
        {
            return new HelperSealStatusOutcome(
                false, tpmAvail, probeState, strength, storePresent, gen,
                VerifiedPermabanSet.Empty, [], [], "helper-seal-permaban-bounds-exceeded",
                keyAclPosture, mirrorPresent, tpmAuthKeysPresent, highestAuthGen);
        }
        var unverified = ReadStringArray(root, "unverifiedPermaban");
        var enforced = VerifiedPermabanSet.MergeEnforcedPermaban(verified, unverified);
        var err = ReadOptionalString(root, "errorCode");
        return new HelperSealStatusOutcome(
            ok, tpmAvail, probeState, strength, storePresent, gen,
            verified, unverified, enforced,
            ok ? null : (err ?? "helper-seal-status-failed"),
            keyAclPosture, mirrorPresent, tpmAuthKeysPresent, highestAuthGen);
    }

    /// <summary>
    /// Execute the hardened delete-both TPM key-family reset (<c>seal-reset-family</c>).
    /// Validates <paramref name="authorizationPlan"/> and atomically consumes the single-use
    /// 60 s monotonic <paramref name="ownerAuthProof"/> bound to
    /// <see cref="TpmResetAuthorizationPlan.ExpectedResetDigest"/> BEFORE spawning the staged
    /// digest-pinned helper. Missing, cancelled, expired, mismatched, or replayed proofs fail
    /// closed immediately with zero helper invocations.
    ///
    /// Note on <c>NCRYPT_WINDOW_HANDLE_PROPERTY</c>: W3c <c>TpmResetDialog</c> parents
    /// Windows Hello (<see cref="WindowsOwnerAuthenticator"/>), while the zero-argument helper
    /// runs CNG signing without a caller HWND; in Session 0 / headless sessions without desktop
    /// access, CNG signing without <c>NCRYPT_SILENT_FLAG</c> fails fast without deleting keys.
    /// </summary>
    public async Task<SealResetResult> ResetKeyFamilyAsync(
        OwnerAuthProof? ownerAuthProof,
        TpmResetAuthorizationPlan authorizationPlan,
        CancellationToken ct = default,
        bool isConfigReadOnly = false)
    {
        // H5 hard-line lock enforced independently at the seal-reset boundary BEFORE consuming
        // the single-use OwnerAuthProof or spawning the helper binary.
        if (isConfigReadOnly
            || (_inheritedEnv.TryGetValue(SettingsWindowModel.ConfigReadOnlyEnvKey, out var roVal)
                && !string.IsNullOrWhiteSpace(roVal)))
        {
            return new SealResetResult(Ok: false, ErrorCode: "config-readonly");
        }

        if (authorizationPlan is null
            || !string.Equals(
                authorizationPlan.FixedHelperSubcommand,
                TpmResetStateMachine.FixedHelperSubcommand,
                StringComparison.Ordinal)
            || !IsLowerSha256Hex(authorizationPlan.ExpectedResetDigest)
            || !authorizationPlan.UnverifiedBansPreserved)
        {
            return new SealResetResult(Ok: false, ErrorCode: "invalid-reset-plan");
        }

        if (ownerAuthProof is null)
        {
            return new SealResetResult(Ok: false, ErrorCode: "owner-auth-required");
        }

        if (!ownerAuthProof.Consume(authorizationPlan.ExpectedResetDigest))
        {
            return new SealResetResult(Ok: false, ErrorCode: "owner-auth-invalid");
        }

        var exec = await InvokeFixedAsync(
            TpmResetStateMachine.FixedHelperSubcommand,
            "{\"version\":1}",
            ct,
            timeoutOverride: _resetTimeout).ConfigureAwait(false);

        if (exec.TimedOut)
        {
            // Timeout kills the helper process; deletion state is indeterminate (may have
            // timed out before any deletion or mid-deletion), so caller must re-check seal-status.
            return new SealResetResult(
                Ok: false,
                DeletedKeyCount: 0,
                ChallengedGeneration: null,
                KeyAclPosture: "unknown",
                ErrorCode: "seal-reset-indeterminate-timeout",
                UiProtectedKeySigned: false,
                PartialReset: false,
                Indeterminate: true);
        }
        if (exec.OutputOverflow)
        {
            return new SealResetResult(Ok: false, ErrorCode: "helper-seal-output-overflow");
        }
        if (string.Equals(exec.Stderr, "helper-staged-digest-mismatch", StringComparison.Ordinal))
        {
            return new SealResetResult(Ok: false, ErrorCode: "helper-staged-digest-mismatch");
        }
        if (string.IsNullOrWhiteSpace(exec.Stdout) || Encoding.UTF8.GetByteCount(exec.Stdout) > MaxStdoutBytes)
        {
            return new SealResetResult(Ok: false, ErrorCode: "helper-seal-malformed-response");
        }

        using var doc = StrictJson.ParseStrict(Encoding.UTF8.GetBytes(exec.Stdout));
        if (doc is null
            || doc.RootElement.ValueKind != JsonValueKind.Object
            || !ValidateCommonHeader(doc.RootElement, TpmResetStateMachine.FixedHelperSubcommand))
        {
            return new SealResetResult(Ok: false, ErrorCode: "helper-seal-malformed-response");
        }

        var root = doc.RootElement;
        var keyAclPosture = NormalizeKeyAclPosture(ReadOptionalString(root, "keyAclPosture"));
        var ok = exec.ExitCode == 0
            && root.TryGetProperty("ok", out var okEl)
            && okEl.ValueKind == JsonValueKind.True;
        var uiProtectedKeySigned = root.TryGetProperty("uiProtectedKeySigned", out var upEl)
            && upEl.ValueKind == JsonValueKind.True;
        var partialResetFlag = root.TryGetProperty("partialReset", out var prEl)
            && prEl.ValueKind == JsonValueKind.True;

        var deletedCount = 0;
        if (root.TryGetProperty("deletedKeyCount", out var dcEl))
        {
            if (!StrictJson.TryGetSafeInt64(dcEl, out var dcLong) || dcLong < 0 || dcLong > int.MaxValue)
            {
                return new SealResetResult(Ok: false, KeyAclPosture: keyAclPosture, ErrorCode: "helper-seal-malformed-response");
            }
            deletedCount = (int)dcLong;
        }

        ulong? challengedGen = null;
        if (root.TryGetProperty("challengedGeneration", out var cgEl) && cgEl.ValueKind != JsonValueKind.Null)
        {
            if (!StrictJson.TryGetSafeInt64(cgEl, out var cgLong) || cgLong < 1)
            {
                return new SealResetResult(Ok: false, KeyAclPosture: keyAclPosture, ErrorCode: "helper-seal-malformed-response");
            }
            challengedGen = (ulong)cgLong;
        }

        var errorCode = ReadOptionalString(root, "errorCode");
        if (!ok)
        {
            var isPartial = partialResetFlag
                || deletedCount > 0
                || string.Equals(errorCode, "seal-reset-partial", StringComparison.Ordinal);
            return new SealResetResult(
                Ok: false,
                DeletedKeyCount: deletedCount,
                ChallengedGeneration: challengedGen,
                KeyAclPosture: keyAclPosture,
                ErrorCode: errorCode ?? (isPartial ? "seal-reset-partial" : "helper-seal-reset-failed"),
                UiProtectedKeySigned: uiProtectedKeySigned,
                PartialReset: isPartial,
                Indeterminate: false);
        }

        // Fail closed: refuse any ok=true reset unless the helper confirmed the challenge
        // signature verified from a UI-protected key (NCRYPT_UI_PROTECT_KEY_FLAG) without
        // NCRYPT_SILENT_FLAG, while preserving the helper's reported DeletedKeyCount!
        if (!uiProtectedKeySigned)
        {
            return new SealResetResult(
                Ok: false,
                DeletedKeyCount: deletedCount,
                ChallengedGeneration: challengedGen,
                KeyAclPosture: keyAclPosture,
                ErrorCode: "seal-user-presence-required",
                UiProtectedKeySigned: false,
                PartialReset: deletedCount > 0,
                Indeterminate: false);
        }

        if (deletedCount < 1 || challengedGen is null)
        {
            return new SealResetResult(
                Ok: false,
                DeletedKeyCount: deletedCount,
                ChallengedGeneration: challengedGen,
                KeyAclPosture: keyAclPosture,
                ErrorCode: "helper-seal-malformed-response",
                UiProtectedKeySigned: uiProtectedKeySigned,
                PartialReset: false,
                Indeterminate: false);
        }

        return new SealResetResult(
            Ok: true,
            DeletedKeyCount: deletedCount,
            ChallengedGeneration: challengedGen,
            KeyAclPosture: keyAclPosture,
            ErrorCode: null,
            UiProtectedKeySigned: true,
            PartialReset: false,
            Indeterminate: false);
    }

    private async Task<HelperSealMutateOutcome> MutateSealAsync(
        string command,
        VerifiedPermabanSet verifiedPermaban,
        string userPresence,
        CancellationToken ct)
    {
        if (userPresence is not ("required" or "best-effort" or "none"))
        {
            return new HelperSealMutateOutcome(false, ErrorCode: "invalid-user-presence");
        }

        var payload = JsonSerializer.Serialize(new
        {
            version = WireVersion,
            lastGoodPermaban = verifiedPermaban.Entries,
            userPresence,
        });

        var exec = await InvokeFixedAsync(command, payload, ct).ConfigureAwait(false);
        if (exec.TimedOut)
        {
            return new HelperSealMutateOutcome(false, ErrorCode: "helper-seal-timeout");
        }
        if (exec.OutputOverflow)
        {
            return new HelperSealMutateOutcome(false, ErrorCode: "helper-seal-output-overflow");
        }
        if (string.Equals(exec.Stderr, "helper-staged-digest-mismatch", StringComparison.Ordinal))
        {
            return new HelperSealMutateOutcome(false, ErrorCode: "helper-staged-digest-mismatch");
        }
        if (string.IsNullOrWhiteSpace(exec.Stdout) || Encoding.UTF8.GetByteCount(exec.Stdout) > MaxStdoutBytes)
        {
            return new HelperSealMutateOutcome(false, ErrorCode: "helper-seal-malformed-response");
        }

        using var doc = StrictJson.ParseStrict(Encoding.UTF8.GetBytes(exec.Stdout));
        if (doc is null || doc.RootElement.ValueKind != JsonValueKind.Object || !ValidateCommonHeader(doc.RootElement, command))
        {
            return new HelperSealMutateOutcome(false, ErrorCode: "helper-seal-malformed-response");
        }

        var root = doc.RootElement;
        var mustRotate = root.TryGetProperty("mustRotateKey", out var mrEl) && mrEl.ValueKind == JsonValueKind.True;
        var ok = exec.ExitCode == 0 && root.TryGetProperty("ok", out var okEl) && okEl.ValueKind == JsonValueKind.True;
        if (!ok)
        {
            return new HelperSealMutateOutcome(
                Ok: false,
                MustRotateKey: mustRotate,
                ErrorCode: ReadOptionalString(root, "errorCode") ?? "helper-seal-write-failed");
        }

        var keyB64 = ReadOptionalString(root, "keyBase64");
        var keyBytes = keyB64 is not null
            ? StrictJson.DecodeStrictBase64(keyB64, DesktopSealModel.SealKeyBytes)
            : null;
        var strength = SealKeyStrengthExtensions.Parse(ReadOptionalString(root, "strength"));
        if (keyBytes is null
            || strength is null
            || !root.TryGetProperty("generation", out var genEl)
            || !StrictJson.TryGetSafeInt64(genEl, out var genLong)
            || genLong < 1)
        {
            if (keyBytes is not null)
            {
                CryptographicOperations.ZeroMemory(keyBytes);
            }
            return new HelperSealMutateOutcome(false, ErrorCode: "helper-seal-malformed-response");
        }

        VerifiedPermabanSet returnedVerified;
        try
        {
            returnedVerified = VerifiedPermabanSet.FromVerifiedEntries(ReadStringArray(root, "lastGoodPermaban"));
        }
        catch (ArgumentException)
        {
            CryptographicOperations.ZeroMemory(keyBytes);
            return new HelperSealMutateOutcome(false, ErrorCode: "helper-seal-permaban-bounds-exceeded");
        }

        return new HelperSealMutateOutcome(
            Ok: true,
            KeyBytes: keyBytes,
            Generation: (ulong)genLong,
            Strength: strength,
            KeyCheckValue: ReadOptionalString(root, "keyCheckValue"),
            VerifiedPermaban: returnedVerified,
            Warnings: ReadStringArray(root, "warnings"),
            MustRotateKey: false,
            ErrorCode: null);
    }

    private Task<HelperCommandExecutionResult> InvokeFixedAsync(
        string subcommand,
        string stdinJson,
        CancellationToken ct,
        TimeSpan? timeoutOverride = null)
    {
        if (!AllowedSubcommands.Contains(subcommand))
        {
            throw new ArgumentException("Disallowed helper seal subcommand.", nameof(subcommand));
        }
        // Re-verify the held FileShare.Read staged binary handle immediately before every spawn.
        if (_stagedHelper is not null && !_stagedHelper.VerifyHeldStreamMatchesPin())
        {
            return Task.FromResult(new HelperCommandExecutionResult(-1, string.Empty, "helper-staged-digest-mismatch"));
        }
        // Scrub child environment strictly: keep only minimal Windows system variables, zero BROWX_* or NODE_OPTIONS.
        var scrubbedEnv = DaemonEnvHandoffModel.ScrubWindowsChildEnv(_inheritedEnv);
        return _runner.RunFixedCommandAsync(
            _stagedHelperPath,
            subcommand,
            stdinJson,
            scrubbedEnv,
            timeoutOverride ?? _timeout,
            ct);
    }

    private static string NormalizeKeyAclPosture(string? raw) => raw switch
    {
        "msix-package-acl" => "msix-package-acl",
        "unpackaged-same-user" => "unpackaged-same-user",
        _ => "unknown",
    };

    private static bool IsLowerSha256Hex(string? value)
    {
        if (string.IsNullOrEmpty(value) || value.Length != 64)
        {
            return false;
        }
        foreach (var ch in value)
        {
            if (ch is not ((>= '0' and <= '9') or (>= 'a' and <= 'f')))
            {
                return false;
            }
        }
        return true;
    }

    private static bool ValidateCommonHeader(JsonElement root, string expectedCommand) =>
        root.TryGetProperty("version", out var vEl)
        && StrictJson.TryGetSafeInt64(vEl, out var v)
        && v == WireVersion
        && root.TryGetProperty("command", out var cmdEl)
        && cmdEl.ValueKind == JsonValueKind.String
        && string.Equals(cmdEl.GetString(), expectedCommand, StringComparison.Ordinal);

    private static string? ReadOptionalString(JsonElement obj, string name) =>
        obj.TryGetProperty(name, out var el) && el.ValueKind == JsonValueKind.String ? el.GetString() : null;

    private static List<string> ReadStringArray(JsonElement obj, string name)
    {
        var list = new List<string>();
        if (!obj.TryGetProperty(name, out var el) || el.ValueKind != JsonValueKind.Array)
        {
            return list;
        }
        foreach (var item in el.EnumerateArray())
        {
            if (item.ValueKind == JsonValueKind.String && item.GetString() is { } s)
            {
                list.Add(s);
            }
        }
        return list;
    }

    private static HelperSealReadOutcome FailClosedRead(string code) =>
        new(
            StoreRead: SealKeyStoreRead.Unreadable(code),
            Strength: null,
            MustRotateKey: false,
            VerifiedPermaban: VerifiedPermabanSet.Empty,
            UnverifiedPermaban: [],
            EnforcedPermaban: [],
            ErrorCode: code);
}

internal sealed class HelperOutputOverflowException : Exception
{
    public HelperOutputOverflowException(string message) : base(message) { }
}

public sealed class DefaultHelperSealProcessRunner : IHelperSealProcessRunner
{
    public static readonly DefaultHelperSealProcessRunner Instance = new();
    public const int MaxStderrBytes = 8 * 1024;

    public async Task<HelperCommandExecutionResult> RunFixedCommandAsync(
        string stagedHelperPath,
        string fixedSubcommand,
        string stdinJson,
        IReadOnlyDictionary<string, string> scrubbedEnv,
        TimeSpan timeout,
        CancellationToken ct = default)
    {
        var psi = new ProcessStartInfo
        {
            FileName = stagedHelperPath,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            StandardInputEncoding = new UTF8Encoding(encoderShouldEmitUTF8Identifier: false),
            StandardOutputEncoding = Encoding.UTF8,
            StandardErrorEncoding = Encoding.UTF8,
        };
        // Narrow fixed single-subcommand invocation: zero path or key-name arguments!
        psi.ArgumentList.Add(fixedSubcommand);
        psi.Environment.Clear();
        foreach (var (k, v) in scrubbedEnv)
        {
            psi.Environment[k] = v;
        }

        Process? started;
        try
        {
            started = Process.Start(psi);
        }
        catch (Exception ex) when (ex is Win32Exception or FileNotFoundException)
        {
            // The system refused to run the staged helper, for example under an application policy.
            started = null;
        }
        if (started is null)
        {
            return new HelperCommandExecutionResult(-1, string.Empty, "helper-start-failed");
        }
        using var proc = started;

        using var runCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        runCts.CancelAfter(timeout);

        try
        {
            try
            {
                await proc.StandardInput.WriteAsync(stdinJson.AsMemory(), runCts.Token).ConfigureAwait(false);
                await proc.StandardInput.FlushAsync(runCts.Token).ConfigureAwait(false);
                proc.StandardInput.Close();
            }
            catch (IOException)
            {
                // The helper exited before reading its input. Its exit code and output are the result.
            }

            var stdoutTask = ReadBoundedUtf8Async(proc.StandardOutput.BaseStream, HelperSealClient.MaxStdoutBytes, runCts.Token);
            var stderrTask = ReadBoundedUtf8Async(proc.StandardError.BaseStream, MaxStderrBytes, runCts.Token);
            _ = stdoutTask.ContinueWith(static t => _ = t.Exception, TaskContinuationOptions.OnlyOnFaulted);
            _ = stderrTask.ContinueWith(static t => _ = t.Exception, TaskContinuationOptions.OnlyOnFaulted);

            // Fail loudly and kill the child immediately if either stream overflows its byte budget.
            var firstCompleted = await Task.WhenAny(stdoutTask, stderrTask).ConfigureAwait(false);
            if (firstCompleted.IsFaulted && firstCompleted.Exception?.InnerException is HelperOutputOverflowException)
            {
                KillProcessTreeBestEffort(proc);
                runCts.Cancel();
                return new HelperCommandExecutionResult(-1, string.Empty, "helper-output-overflow", TimedOut: false, OutputOverflow: true);
            }

            var stdout = await stdoutTask.ConfigureAwait(false);
            var stderr = await stderrTask.ConfigureAwait(false);
            await proc.WaitForExitAsync(runCts.Token).ConfigureAwait(false);
            return new HelperCommandExecutionResult(proc.ExitCode, stdout, stderr, TimedOut: false, OutputOverflow: false);
        }
        catch (HelperOutputOverflowException)
        {
            KillProcessTreeBestEffort(proc);
            return new HelperCommandExecutionResult(-1, string.Empty, "helper-output-overflow", TimedOut: false, OutputOverflow: true);
        }
        catch (OperationCanceledException)
        {
            // Kill the helper process tree on ANY cancellation or timeout (both caller ct
            // cancellation AND internal timeout) so stalled helper processes never leak.
            KillProcessTreeBestEffort(proc);
            if (ct.IsCancellationRequested)
            {
                throw;
            }
            return new HelperCommandExecutionResult(-1, string.Empty, "helper-timeout", TimedOut: true, OutputOverflow: false);
        }
    }

    /// <summary>
    /// Read UTF-8 text from <paramref name="stream"/> with a strict byte ceiling,
    /// throwing <see cref="HelperOutputOverflowException"/> immediately upon reading byte
    /// <c>maxBytes + 1</c> so the caller can kill the child without waiting for timeout.
    /// </summary>
    internal static async Task<string> ReadBoundedUtf8Async(Stream stream, int maxBytes, CancellationToken ct)
    {
        using var ms = new MemoryStream(Math.Min(maxBytes, 4096));
        var buf = new byte[4096];
        while (true)
        {
            var remaining = maxBytes - (int)ms.Length;
            var toRead = Math.Min(buf.Length, remaining + 1);
            var n = await stream.ReadAsync(buf.AsMemory(0, toRead), ct).ConfigureAwait(false);
            if (n == 0)
            {
                break;
            }
            if (ms.Length + n > maxBytes)
            {
                throw new HelperOutputOverflowException($"Child stream exceeded {maxBytes} byte limit.");
            }
            ms.Write(buf, 0, n);
        }
        return Encoding.UTF8.GetString(ms.GetBuffer(), 0, (int)ms.Length);
    }

    private static void KillProcessTreeBestEffort(Process proc)
    {
        try
        {
            if (!proc.HasExited)
            {
                proc.Kill(entireProcessTree: true);
            }
        }
        catch
        {
            // Ignore if already exited.
        }
    }
}

/// <summary>
/// Single-flight live seal health prober capping concurrent helper probes at strictly ONE in
/// flight: rapid prompts coalesce onto the pending probe task instead of spawning parallel
/// helper processes, and every probe fails closed on timeout or error.
/// </summary>
public sealed class SingleFlightSealHealthProber
{
    public static readonly TimeSpan DefaultProbeTimeout = TimeSpan.FromSeconds(2);

    private readonly object _gate = new();
    private Task<SealStoreHealthState>? _inFlight;

    private sealed class TaskBox
    {
        public Task<SealStoreHealthState>? Task;
    }

    public Task<SealStoreHealthState> ProbeAsync(
        Func<IHelperSealClient?> clientFactory,
        TimeSpan? timeout = null)
    {
        ArgumentNullException.ThrowIfNull(clientFactory);
        var effectiveTimeout = timeout ?? DefaultProbeTimeout;
        lock (_gate)
        {
            if (_inFlight is { IsCompleted: false } existing)
            {
                return existing;
            }
            var box = new TaskBox();
            var created = RunProbeCoreAsync(clientFactory, effectiveTimeout, box);
            box.Task = created;
            _inFlight = created.IsCompleted ? null : created;
            return created;
        }
    }

    private async Task<SealStoreHealthState> RunProbeCoreAsync(
        Func<IHelperSealClient?> clientFactory,
        TimeSpan timeout,
        TaskBox box)
    {
        try
        {
            var sealClient = clientFactory();
            if (sealClient is null)
            {
                return SealStoreHealthState.MissingOrUnreadableFailClosed;
            }
            using var cts = new CancellationTokenSource(timeout);
            var read = await sealClient.ReadSealAsync(cts.Token).ConfigureAwait(false);
            try
            {
                if (read.StoreRead.Kind == SealKeyStoreReadKind.Present)
                {
                    return DaemonSettingsWriter.ClassifySealStoreHealth(read, statusOutcome: null);
                }
                if (read.StoreRead.Kind == SealKeyStoreReadKind.Missing)
                {
                    var status = await sealClient.GetStatusAsync(cts.Token).ConfigureAwait(false);
                    return DaemonSettingsWriter.ClassifySealStoreHealth(read, status);
                }
                return DaemonSettingsWriter.ClassifySealStoreHealth(read, statusOutcome: null);
            }
            finally
            {
                if (read.StoreRead.Record?.Key is { Length: > 0 } key)
                {
                    CryptographicOperations.ZeroMemory(key);
                }
            }
        }
        catch (Exception)
        {
            return SealStoreHealthState.MissingOrUnreadableFailClosed;
        }
        finally
        {
            lock (_gate)
            {
                if (box.Task is not null && ReferenceEquals(_inFlight, box.Task))
                {
                    _inFlight = null;
                }
            }
        }
    }
}

/// <summary>
/// Bounded, connection-generation-aware gate for in-flight desktop approval seal probes.
/// Prevents unbounded dismissal tracking and aborts any stale request whose daemon connection
/// dropped or restarted while the live seal health probe was in flight.
/// </summary>
public sealed class DesktopPromptProbeGate
{
    private long _connectionGeneration;
    private readonly HashSet<string> _inFlightIds = new(StringComparer.Ordinal);
    private readonly HashSet<string> _dismissedWhileProbingIds = new(StringComparer.Ordinal);

    public long ConnectionGeneration => _connectionGeneration;
    public int InFlightCount => _inFlightIds.Count;
    public int DismissedWhileProbingCount => _dismissedWhileProbingIds.Count;

    public long BeginProbe(string requestId)
    {
        _dismissedWhileProbingIds.Remove(requestId);
        _inFlightIds.Add(requestId);
        return _connectionGeneration;
    }

    public void MarkDismissed(string requestId)
    {
        // Only track dismissals for requests currently in flight; non-probing dismissals never accumulate.
        if (_inFlightIds.Contains(requestId))
        {
            _dismissedWhileProbingIds.Add(requestId);
        }
    }

    public bool TryCompleteProbe(string requestId, long capturedGeneration)
    {
        var wasInFlight = _inFlightIds.Remove(requestId);
        var wasDismissed = _dismissedWhileProbingIds.Remove(requestId);
        if (!wasInFlight || wasDismissed)
        {
            return false;
        }
        return capturedGeneration == _connectionGeneration;
    }

    public void OnConnectionReset()
    {
        _connectionGeneration++;
        _inFlightIds.Clear();
        _dismissedWhileProbingIds.Clear();
    }
}
