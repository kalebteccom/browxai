#nullable enable

using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Security.Cryptography;
using System.Text;

namespace Browxai.Core;

public enum ApprovalVerb
{
    Open,
    Launch,
}

public enum DesktopAppSignerKind
{
    Unsigned,
    Apple,
    IdentifiedDeveloper,
    MicrosoftStore,
    AuthenticodeSigned,
    Revoked,
    RevocationCheckIncomplete,
    SignatureNotChecked,
}

public sealed record DesktopAppSigner(
    DesktopAppSignerKind Kind,
    string? PublisherName = null,
    string? BoundSignerId = null)
{
    public static readonly DesktopAppSigner Unsigned = new(DesktopAppSignerKind.Unsigned);
    public static readonly DesktopAppSigner Revoked = new(DesktopAppSignerKind.Revoked);
    public static readonly DesktopAppSigner RevocationIncomplete = new(DesktopAppSignerKind.RevocationCheckIncomplete);
    public static readonly DesktopAppSigner SignatureNotChecked = new(DesktopAppSignerKind.SignatureNotChecked);
    public static readonly DesktopAppSigner Apple = new(DesktopAppSignerKind.Apple, "Apple", DesktopIdentity.DesktopSignerApple);

    public static DesktopAppSigner IdentifiedDeveloper(string developerName, string teamId) =>
        new(DesktopAppSignerKind.IdentifiedDeveloper, developerName, teamId);

    public static DesktopAppSigner Authenticode(string publisherName, string signerId) =>
        new(DesktopAppSignerKind.AuthenticodeSigned, publisherName, signerId);

    public static DesktopAppSigner Store(string publisherName, string packageFamilyName) =>
        new(DesktopAppSignerKind.MicrosoftStore, publisherName, packageFamilyName);

    /// <summary>
    /// HARD INVARIANT: unsigned / unverified apps are NEVER rememberable.
    /// </summary>
    public bool IsRememberable => Kind switch
    {
        DesktopAppSignerKind.Apple => !string.IsNullOrWhiteSpace(BoundSignerId),
        DesktopAppSignerKind.IdentifiedDeveloper => !string.IsNullOrWhiteSpace(PublisherName)
            && !string.IsNullOrWhiteSpace(BoundSignerId),
        DesktopAppSignerKind.MicrosoftStore => !string.IsNullOrWhiteSpace(BoundSignerId),
        DesktopAppSignerKind.AuthenticodeSigned => !string.IsNullOrWhiteSpace(PublisherName)
            && !string.IsNullOrWhiteSpace(BoundSignerId),
        _ => false,
    };
}

public sealed record DesktopAppFacts(
    string? DisplayName = null,
    DesktopAppSigner? Signer = null,
    string? BundleOrExecutablePath = null,
    string? AppCategoryType = null)
{
    public static readonly DesktopAppFacts Empty = new();
    public DesktopAppSigner EffectiveSigner => Signer ?? DesktopAppSigner.Unsigned;
}

public enum PromptAccessoryKind
{
    None,
    Choices,
    Text,
    SecretText,
    AlwaysAllow,
}

public sealed record PromptAccessory(
    PromptAccessoryKind Kind,
    IReadOnlyList<string>? Choices = null,
    string? AlwaysAllowLabel = null,
    string? AlwaysAllowHelp = null)
{
    public static readonly PromptAccessory None = new(PromptAccessoryKind.None);
    public static readonly PromptAccessory PlainText = new(PromptAccessoryKind.Text);
    public static readonly PromptAccessory SecretText = new(PromptAccessoryKind.SecretText);

    public static PromptAccessory FromChoices(IReadOnlyList<string> choices) =>
        new(PromptAccessoryKind.Choices, Choices: choices);

    public static PromptAccessory FromAlwaysAllow(string label, string help) =>
        new(PromptAccessoryKind.AlwaysAllow, AlwaysAllowLabel: label, AlwaysAllowHelp: help);

    public string WireName => Kind switch
    {
        PromptAccessoryKind.None => "none",
        PromptAccessoryKind.Choices => "choices",
        PromptAccessoryKind.Text => "text",
        PromptAccessoryKind.SecretText => "secret-text",
        PromptAccessoryKind.AlwaysAllow => "always-allow",
        _ => "none",
    };
}

public enum PromptActionKind
{
    Deny,
    Allow,
    Done,
    Abort,
    Confirm,
    Pick,
    PickSelected,
    SubmitText,
}

public sealed record PromptAction(
    PromptActionKind Kind,
    bool? ConfirmValue = null,
    int? PickIndex = null)
{
    public static readonly PromptAction Deny = new(PromptActionKind.Deny);
    public static readonly PromptAction Allow = new(PromptActionKind.Allow);
    public static readonly PromptAction Done = new(PromptActionKind.Done);
    public static readonly PromptAction Abort = new(PromptActionKind.Abort);
    public static readonly PromptAction PickSelected = new(PromptActionKind.PickSelected);
    public static readonly PromptAction SubmitText = new(PromptActionKind.SubmitText);
    public static PromptAction Confirm(bool yes) => new(PromptActionKind.Confirm, ConfirmValue: yes);
    public static PromptAction Pick(int index) => new(PromptActionKind.Pick, PickIndex: index);
}

public sealed record PromptContent(
    OperatorPromptKind Kind,
    string Title,
    string Informative,
    IReadOnlyList<string> Buttons,
    IReadOnlyList<PromptAction> Actions,
    PromptAction Escape,
    PromptAccessory Accessory,
    bool NeedsOwnerAuthentication,
    string? AuthenticationReason,
    string? AppName = null,
    string? CanonicalIdentityLine = null,
    string? SignerLine = null,
    string? IconPath = null,
    bool CanRemember = false,
    string? AlwaysAuthenticationReason = null,
    string? CanonicalPathLine = null)
{
    /// <summary>First button is always the default (Deny on every approval).</summary>
    public int DefaultButtonIndex => 0;

    /// <summary>RFC 0025 &amp; S1 invariant: Always Allow checkbox is always unchecked by default.</summary>
    public bool AlwaysAllowCheckedByDefault => false;

    /// <summary>RFC 0025 &amp; S1 invariant: Always Allow checkbox never takes initial keyboard focus.</summary>
    public bool AlwaysAllowInitialFocus => false;
}

public enum PromptPressKind
{
    Button,
    Escape,
    Abandoned,
}

public sealed record PromptPress(PromptPressKind Kind, int ButtonIndex = -1)
{
    public static PromptPress Button(int index) => new(PromptPressKind.Button, index);
    public static readonly PromptPress Escape = new(PromptPressKind.Escape);
    public static readonly PromptPress Abandoned = new(PromptPressKind.Abandoned);
}

public sealed record PromptReturn(
    PromptPress Press,
    int? Selected = null,
    string? Text = null,
    bool RememberAlways = false);

public enum PromptOutcomeKind
{
    Answer,
    Authenticate,
}

public sealed record PromptOutcome(
    PromptOutcomeKind Kind,
    OperatorUIAnswer? Answer = null,
    string? Notice = null,
    string? AuthReason = null,
    bool RememberAlways = false)
{
    public static PromptOutcome FromAnswer(OperatorUIAnswer answer, string? notice = null) =>
        new(PromptOutcomeKind.Answer, Answer: answer, Notice: notice);

    public static PromptOutcome FromAuthenticate(string reason, bool rememberAlways) =>
        new(PromptOutcomeKind.Authenticate, AuthReason: reason, RememberAlways: rememberAlways);
}

public enum DesktopAlwaysAllowPersistResult
{
    Saved,
    Failed,
    Cancelled,
}

public enum SealStoreHealthState
{
    HealthyCngKsp,
    DpapiFallbackDegraded,
    DeleteBothFailClosed,
    MissingOrUnreadableFailClosed,
    LockedFailClosed,
}

/// <summary>
/// Runtime evaluation of whether the prompt may offer the "Always allow" checkbox
/// (RFC 0028 W3 S1 / RFC 0025 P8): NEVER a hardcoded constant. Enabled only when
/// Settings &gt; Desktop Apps removal UI is wired, the TPM/CNG seal store is healthy,
/// and H5 (<c>BROWX_CONFIG_READONLY</c>) is off.
/// </summary>
public static class AlwaysAllowOfferRuntimeGate
{
    public static bool Evaluate(
        bool desktopAppsPaneWired,
        SealStoreHealthState sealStoreHealth,
        bool isConfigReadOnly) =>
        desktopAppsPaneWired
        && sealStoreHealth == SealStoreHealthState.HealthyCngKsp
        && !isConfigReadOnly;
}

/// <summary>
/// Non-forgeable, single-use, 60-second monotonic grant minted ONLY by
/// <see cref="OperatorPromptFlow"/> after consuming the prompt's
/// <see cref="OwnerAuthProof"/>. Authorizes persisting exactly one
/// <c>desktopAlwaysAllow</c> entry for <see cref="CanonicalIdentity"/> with zero
/// other mutations (RFC 0028 W3 S1 / S5).
/// </summary>
public sealed class AlwaysAllowPersistGrant
{
    public const long DefaultTtlMs = OwnerAuthProof.DefaultTtlMs;

    private readonly object _gate = new();
    private readonly long _issuedAtMs;
    private readonly long _ttlMs;
    private readonly Func<long> _monotonicNowMs;
    private readonly DoctorFindingPlatform _platform;
    private bool _consumed;

    public string RequestId { get; }
    public string CanonicalIdentity { get; }
    public DoctorFindingPlatform Platform => _platform;
    public long IssuedAtMs => _issuedAtMs;
    public long TtlMs => _ttlMs;

    internal AlwaysAllowPersistGrant(
        string requestId,
        string canonicalIdentity,
        DoctorFindingPlatform platform,
        Func<long>? monotonicNowMs = null,
        long ttlMs = DefaultTtlMs)
    {
        RequestId = requestId;
        CanonicalIdentity = canonicalIdentity;
        _platform = platform;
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

    public bool MatchesIdentity(string candidateIdentity)
    {
        if (string.IsNullOrEmpty(candidateIdentity) || string.IsNullOrEmpty(CanonicalIdentity))
        {
            return false;
        }
        return DaemonSettingsParser.SameDesktopId(CanonicalIdentity, candidateIdentity, _platform);
    }

    /// <summary>
    /// Atomically verify monotonic TTL, constant-time <paramref name="requestId"/> match,
    /// and canonical <paramref name="canonicalIdentity"/> match, then burn this grant.
    /// Replayed, expired, or mismatched calls return false.
    /// </summary>
    public bool TryConsume(string requestId, string canonicalIdentity)
    {
        lock (_gate)
        {
            if (_consumed
                || string.IsNullOrEmpty(RequestId)
                || string.IsNullOrEmpty(CanonicalIdentity)
                || string.IsNullOrEmpty(requestId)
                || string.IsNullOrEmpty(canonicalIdentity))
            {
                return false;
            }
            var elapsed = _monotonicNowMs() - _issuedAtMs;
            if (elapsed < 0 || elapsed >= _ttlMs)
            {
                return false;
            }
            var expectedReq = Encoding.UTF8.GetBytes(RequestId);
            var actualReq = Encoding.UTF8.GetBytes(requestId);
            if (!CryptographicOperations.FixedTimeEquals(expectedReq, actualReq))
            {
                return false;
            }
            if (!MatchesIdentity(canonicalIdentity))
            {
                return false;
            }
            _consumed = true;
            return true;
        }
    }

    private static long DefaultMonotonicNowMs() => Environment.TickCount64;
}

public enum DesktopOpenGateOutcomeKind
{
    AllowSilently,
    AllowWithPassiveNotice,
    RequireLivePersonPrompt,
    RefuseFailClosed,
}

public sealed record DesktopOpenGateDecision(
    DesktopOpenGateOutcomeKind Kind,
    string? ErrorCode = null,
    bool OfferAlwaysAllow = false)
{
    public const string NeedsPersonErrorCode = "desktop-app-needs-person";
    public const string PermabannedErrorCode = "desktop-app-permabanned";
    public const string SelfAppErrorCode = "desktop-app-self";
}

/// <summary>
/// Pure fail-closed gate policy for desktop opens enforcing RFC 0025 R4/R5/R7 and
/// the S1 <c>desktop-app-needs-person</c> invariant when no authenticated operator
/// channel is connected.
/// </summary>
public static class DesktopOpenGatePolicy
{
    public static DesktopOpenGateDecision Evaluate(
        string canonicalIdentity,
        bool hasAuthenticatedOperatorChannel,
        bool operatorChannelSupportsDesktopPromptV2,
        bool isSealedAlwaysAllow,
        bool isHighReach,
        bool isMigratedOrInheritedEnvAllow,
        bool isEffectivePermabanned,
        bool isSelfApp,
        bool runtimeAlwaysAllowOfferEnabled,
        bool highReachAlwaysAllowEnabled = true)
    {
        if (isSelfApp)
        {
            return new DesktopOpenGateDecision(
                DesktopOpenGateOutcomeKind.RefuseFailClosed,
                DesktopOpenGateDecision.SelfAppErrorCode);
        }
        if (isEffectivePermabanned)
        {
            return new DesktopOpenGateDecision(
                DesktopOpenGateOutcomeKind.RefuseFailClosed,
                DesktopOpenGateDecision.PermabannedErrorCode);
        }
        if (string.IsNullOrWhiteSpace(canonicalIdentity))
        {
            return new DesktopOpenGateDecision(
                DesktopOpenGateOutcomeKind.RefuseFailClosed,
                DesktopOpenGateDecision.NeedsPersonErrorCode);
        }

        // Row R7: inherited env or migrated high-reach entries never skip the live prompt
        // and keep the Always Allow checkbox hidden.
        if (isHighReach && isMigratedOrInheritedEnvAllow)
        {
            if (!hasAuthenticatedOperatorChannel)
            {
                return new DesktopOpenGateDecision(
                    DesktopOpenGateOutcomeKind.RefuseFailClosed,
                    DesktopOpenGateDecision.NeedsPersonErrorCode);
            }
            return new DesktopOpenGateDecision(
                DesktopOpenGateOutcomeKind.RequireLivePersonPrompt,
                OfferAlwaysAllow: false);
        }

        // Row R5/R8: sealed high-reach Always Allow uses passive notice ONLY when P8
        // (highReachAlwaysAllowEnabled) is on and an authenticated v2 channel is active;
        // with P8 off, even a sealed via:settings high-reach entry still prompts live.
        if (isSealedAlwaysAllow && isHighReach)
        {
            if (!hasAuthenticatedOperatorChannel)
            {
                return new DesktopOpenGateDecision(
                    DesktopOpenGateOutcomeKind.RefuseFailClosed,
                    DesktopOpenGateDecision.NeedsPersonErrorCode);
            }
            if (!highReachAlwaysAllowEnabled)
            {
                return new DesktopOpenGateDecision(
                    DesktopOpenGateOutcomeKind.RequireLivePersonPrompt,
                    OfferAlwaysAllow: false);
            }
            if (!operatorChannelSupportsDesktopPromptV2)
            {
                return new DesktopOpenGateDecision(
                    DesktopOpenGateOutcomeKind.RefuseFailClosed,
                    DesktopOpenGateDecision.NeedsPersonErrorCode);
            }
            return new DesktopOpenGateDecision(DesktopOpenGateOutcomeKind.AllowWithPassiveNotice);
        }

        // Row R4: sealed non-high-reach Always Allow opens silently.
        if (isSealedAlwaysAllow)
        {
            return new DesktopOpenGateDecision(DesktopOpenGateOutcomeKind.AllowSilently);
        }

        // Unlisted app requires a live person over an authenticated operator channel.
        if (!hasAuthenticatedOperatorChannel)
        {
            return new DesktopOpenGateDecision(
                DesktopOpenGateOutcomeKind.RefuseFailClosed,
                DesktopOpenGateDecision.NeedsPersonErrorCode);
        }
        return new DesktopOpenGateDecision(
            DesktopOpenGateOutcomeKind.RequireLivePersonPrompt,
            OfferAlwaysAllow: runtimeAlwaysAllowOfferEnabled && (!isHighReach || highReachAlwaysAllowEnabled));
    }
}

public enum PromptUIEffectKind
{
    ResolveAppFacts,
    CancelAppFacts,
    Show,
    AbortAlert,
    Authenticate,
    CancelAuthentication,
    PersistAlwaysAllow,
    CancelPersistence,
    Answer,
    Notice,
}

public sealed record PromptUIEffect(
    PromptUIEffectKind Kind,
    string? Id = null,
    string? AppIdentity = null,
    PromptContent? Content = null,
    string? AuthReason = null,
    string? AuthChangeDigest = null,
    OperatorUIAnswer? Answer = null,
    string? Notice = null,
    AlwaysAllowPersistGrant? PersistGrant = null)
{
    public static PromptUIEffect ResolveAppFacts(string id, string appIdentity) =>
        new(PromptUIEffectKind.ResolveAppFacts, Id: id, AppIdentity: appIdentity);

    public static PromptUIEffect CancelAppFacts(string id) =>
        new(PromptUIEffectKind.CancelAppFacts, Id: id);

    public static PromptUIEffect Show(string id, PromptContent content) =>
        new(PromptUIEffectKind.Show, Id: id, Content: content);

    public static PromptUIEffect AbortAlert(string id) =>
        new(PromptUIEffectKind.AbortAlert, Id: id);

    public static PromptUIEffect Authenticate(string id, string reason, string changeDigest) =>
        new(PromptUIEffectKind.Authenticate, Id: id, AuthReason: reason, AuthChangeDigest: changeDigest);

    public static PromptUIEffect CancelAuthentication(string id) =>
        new(PromptUIEffectKind.CancelAuthentication, Id: id);

    public static PromptUIEffect PersistAlwaysAllow(
        string id,
        string appIdentity,
        AlwaysAllowPersistGrant? persistGrant = null) =>
        new(PromptUIEffectKind.PersistAlwaysAllow, Id: id, AppIdentity: appIdentity, PersistGrant: persistGrant);

    public static PromptUIEffect CancelPersistence(string id) =>
        new(PromptUIEffectKind.CancelPersistence, Id: id);

    public static PromptUIEffect FromAnswer(string id, OperatorUIAnswer answer) =>
        new(PromptUIEffectKind.Answer, Id: id, Answer: answer);

    public static PromptUIEffect FromNotice(string notice) =>
        new(PromptUIEffectKind.Notice, Notice: notice);
}

public enum ToastClickAction
{
    None,
    FocusApp,
    FocusApprovalWindow,
}

/// <summary>
/// Passive Windows toast notification model enforcing RFC 0028 section 4.1 (S3):
/// Windows toasts NEVER carry Allow or Approve action buttons; they are strictly
/// passive notices or click-to-focus reminders.
/// </summary>
public sealed record PassiveToastNotice(
    string Title,
    string Body,
    ToastClickAction ClickAction = ToastClickAction.None)
{
    /// <summary>S3 invariant: action buttons are structurally forbidden on Windows toasts.</summary>
    public IReadOnlyList<string> ActionButtons => Array.Empty<string>();
}

public sealed record DesktopCooldownDenialOutcome(
    bool InCooldown,
    int DenialsInWindow,
    long? CooldownUntilMs = null);

public enum PromptBeginStatus
{
    Acquired,
    Busy,
    Cooldown,
}

public sealed record PromptBeginResult(
    PromptBeginStatus Status,
    Guid? LeaseToken = null,
    string? ErrorCode = null,
    int CooldownRemainingMinutes = 0);

/// <summary>
/// Single-pending desktop prompt gate and per-identity 10-minute rolling denial
/// cooldown matching <c>src/engine/adapters/desktop/desktop-prompt-cooldown.ts</c>
/// (RFC 0025 section 1.3 &amp; Q10, RFC 0028 S1).
/// </summary>
public sealed class DesktopPromptCooldown
{
    public const int DenialThreshold = 3;
    public const long WindowMs = 10 * 60 * 1_000L;
    public const long DurationMs = 10 * 60 * 1_000L;
    public const int MaxTrackedIdentities = 512;

    public const string PromptBusyCode = "desktop-app-prompt-busy";
    public const string PromptCooldownCode = "desktop-app-prompt-cooldown";

    private sealed class DenialRecord
    {
        public List<long> Timestamps { get; } = [];
        public long CooldownUntilMs { get; set; }
    }

    private readonly Func<long> _monotonicNowMs;
    private readonly Dictionary<string, DenialRecord> _records = new(StringComparer.Ordinal);
    private readonly LinkedList<string> _lruOrder = new();
    private readonly Dictionary<string, LinkedListNode<string>> _lruNodes = new(StringComparer.Ordinal);
    private Guid? _pendingLease;

    /// <summary>
    /// Create a prompt cooldown gate backed by a monotonic millisecond clock
    /// (<see cref="Environment.TickCount64"/> by default so wall-clock jumps never
    /// bypass or stall the 10-minute cooldown window).
    /// </summary>
    public DesktopPromptCooldown(Func<long>? monotonicNowMs = null)
    {
        _monotonicNowMs = monotonicNowMs ?? (() => Environment.TickCount64);
    }

    public bool IsPending => _pendingLease.HasValue;
    public int TrackedIdentityCount => _records.Count;

    public long CooldownRemainingMs(string canonicalIdentityKey)
    {
        if (!_records.TryGetValue(canonicalIdentityKey, out var rec))
        {
            return 0;
        }
        var now = _monotonicNowMs();
        if (rec.CooldownUntilMs > now)
        {
            return rec.CooldownUntilMs - now;
        }
        if (rec.CooldownUntilMs > 0)
        {
            rec.CooldownUntilMs = 0;
            if (rec.Timestamps.Count == 0)
            {
                RemoveRecord(canonicalIdentityKey);
            }
        }
        return 0;
    }

    public bool IsInCooldown(string canonicalIdentityKey) => CooldownRemainingMs(canonicalIdentityKey) > 0;

    public PromptBeginResult BeginPrompt(string canonicalIdentityKey)
    {
        var remaining = CooldownRemainingMs(canonicalIdentityKey);
        if (remaining > 0)
        {
            var minutes = (int)Math.Max(1, Math.Ceiling(remaining / 60_000.0));
            return new PromptBeginResult(
                PromptBeginStatus.Cooldown,
                LeaseToken: null,
                ErrorCode: PromptCooldownCode,
                CooldownRemainingMinutes: minutes);
        }

        if (_pendingLease.HasValue)
        {
            return new PromptBeginResult(
                PromptBeginStatus.Busy,
                LeaseToken: null,
                ErrorCode: PromptBusyCode);
        }

        var token = Guid.NewGuid();
        _pendingLease = token;
        return new PromptBeginResult(PromptBeginStatus.Acquired, LeaseToken: token);
    }

    public void ReleasePrompt(Guid leaseToken)
    {
        if (_pendingLease == leaseToken)
        {
            _pendingLease = null;
        }
    }

    /// <summary>
    /// Record an explicit operator denial for <paramref name="canonicalIdentityKey"/>.
    /// Timeouts, dropped channels, and cancellations must NOT call this method.
    /// </summary>
    public DesktopCooldownDenialOutcome RecordDenial(string canonicalIdentityKey)
    {
        var now = _monotonicNowMs();
        if (!_records.TryGetValue(canonicalIdentityKey, out var rec))
        {
            rec = new DenialRecord();
            _records[canonicalIdentityKey] = rec;
        }

        rec.Timestamps.RemoveAll(ts => now - ts >= WindowMs);
        rec.Timestamps.Add(now);
        var denialsInWindow = rec.Timestamps.Count;

        if (denialsInWindow >= DenialThreshold)
        {
            rec.CooldownUntilMs = now + DurationMs;
            rec.Timestamps.Clear();
            TouchAndEnforceCap(canonicalIdentityKey, now);
            return new DesktopCooldownDenialOutcome(true, denialsInWindow, rec.CooldownUntilMs);
        }

        TouchAndEnforceCap(canonicalIdentityKey, now);
        return new DesktopCooldownDenialOutcome(false, denialsInWindow);
    }

    /// <summary>Clear denial history after an explicit owner-authenticated approval.</summary>
    public void RecordApproval(string canonicalIdentityKey)
    {
        RemoveRecord(canonicalIdentityKey);
    }

    private void TouchAndEnforceCap(string key, long now)
    {
        if (_lruNodes.TryGetValue(key, out var existing))
        {
            _lruOrder.Remove(existing);
            _lruOrder.AddLast(existing);
        }
        else
        {
            var node = _lruOrder.AddLast(key);
            _lruNodes[key] = node;
        }

        if (_records.Count <= MaxTrackedIdentities)
        {
            return;
        }

        var expired = new List<string>();
        foreach (var (k, v) in _records)
        {
            var activeCooldown = v.CooldownUntilMs > now;
            var activeDenials = v.Timestamps.Any(ts => now - ts < WindowMs);
            if (!activeCooldown && !activeDenials)
            {
                expired.Add(k);
            }
        }
        foreach (var k in expired)
        {
            RemoveRecord(k);
        }

        while (_records.Count > MaxTrackedIdentities && _lruOrder.First is { } oldest)
        {
            RemoveRecord(oldest.Value);
        }
    }

    private void RemoveRecord(string key)
    {
        _records.Remove(key);
        if (_lruNodes.Remove(key, out var node))
        {
            _lruOrder.Remove(node);
        }
    }
}

/// <summary>
/// Pure view model and spoofing sanitizer for Windows operator approval prompts
/// and <c>await_human</c> prompts (RFC 0028 sections 4.1, 4.2; S1, S2, S3, S5).
/// </summary>
public static class OperatorPromptModel
{
    public const int AppNameMaxChars = 60;
    public const int DeveloperNameMaxChars = 60;
    public const int SessionMaxChars = 64;
    public const int SummaryMaxChars = 500;
    public const int PromptTextMaxChars = 1_000;
    public const int ToolMaxChars = 64;
    public const int AppIdMaxChars = 200;
    public const int ChoiceMaxChars = OperatorChannelProtocol.MaxChoiceChars;
    public const int ChoiceButtonMaxChars = 40;
    public const int MaxChoiceButtons = 3;
    public const int MaxCombiningRun = 8;

    public const bool DesktopAlwaysAllowOfferEnabled = true;
    public const bool DesktopHighReachAlwaysAllowEnabled = true;

    public static readonly IReadOnlyList<string> KnownApprovalScopes =
    [
        "navigate_off_allowlist",
        "byob_action",
        "native_device_app",
        "native_desktop_app",
        "native_secret_type",
        "permission",
        "notification",
    ];

    public static readonly IReadOnlyList<string> HighReachCategories =
    [
        "terminal",
        "script-editor",
        "browser",
        "password-manager",
        "system-settings",
        "installer",
        "remote-access",
        "security",
        "file-manager",
    ];

    // --- Display-name & untrusted text spoofing sanitizer (S2) ---

    private enum EscapeState
    {
        None,
        Escape,
        Csi,
        Osc,
        OscEscape,
    }

    /// <summary>
    /// Sanitize untrusted display text into a single safe line (RFC 0028 section 4.1 S2):
    /// strips ANSI CSI/OSC escape sequences, all Unicode bidi overrides/isolates/marks
    /// (U+202A..U+202E, U+2066..U+2069, U+200E, U+200F, U+061C), format characters (Cf
    /// except ZWJ/ZWNJ), all Cc control characters, noncharacters/U+FFFC, leading/post-quote
    /// combining marks (and caps combining runs at 8), converts double quotes to single
    /// quotes, collapses whitespace to single spaces, and truncates to <paramref name="maxChars"/>.
    /// </summary>
    public static string SanitizeOneLine(string? raw, int maxChars = AppNameMaxChars)
    {
        if (string.IsNullOrEmpty(raw) || maxChars <= 0)
        {
            return "";
        }

        // Bound scan work even on pathological payloads full of stripped scalars.
        var scanCap = Math.Min(raw.Length, checked(4 * maxChars + 256));
        var escapedStripped = StripUnsafeScalars(raw.AsSpan(0, scanCap));

        var sb = new StringBuilder(Math.Min(escapedStripped.Length, maxChars));
        Rune? previous = null;
        var lastSpace = false;
        var combiningRun = 0;

        foreach (var rune in escapedStripped.EnumerateRunes())
        {
            var val = rune.Value;
            if (val == '\n' || val == '\r' || val == '\t' || val == ' '
                || val == 0x85 || val == 0x2028 || val == 0x2029)
            {
                if (!lastSpace && sb.Length > 0)
                {
                    sb.Append(' ');
                    previous = new Rune(' ');
                }
                lastSpace = true;
                combiningRun = 0;
                continue;
            }

            if (IsCombiningMark(rune))
            {
                if (previous is null || IsCombiningBarrier(previous.Value))
                {
                    continue;
                }
                combiningRun++;
                if (combiningRun > MaxCombiningRun)
                {
                    continue;
                }
            }
            else
            {
                combiningRun = 0;
            }

            lastSpace = false;
            var kept = val == '"' ? new Rune('\'') : rune;
            sb.Append(kept.ToString());
            previous = kept;
        }

        var result = sb.ToString().TrimEnd(' ');
        return TruncateToScalarCap(result, maxChars);
    }

    private static string StripUnsafeScalars(ReadOnlySpan<char> input)
    {
        var sb = new StringBuilder(input.Length);
        var state = EscapeState.None;

        var i = 0;
        while (i < input.Length)
        {
            if (Rune.DecodeFromUtf16(input[i..], out var rune, out var consumed) != System.Buffers.OperationStatus.Done)
            {
                // Drop lone surrogates.
                i++;
                continue;
            }
            i += consumed;
            var v = rune.Value;

            switch (state)
            {
                case EscapeState.None:
                    break;
                case EscapeState.Escape:
                    if (v == 0x5B) { state = EscapeState.Csi; continue; }
                    if (v == 0x5D) { state = EscapeState.Osc; continue; }
                    state = EscapeState.None;
                    if (v >= 0x20 && v <= 0x7E) { continue; }
                    break;
                case EscapeState.Csi:
                    if (v >= 0x20 && v <= 0x3F) { continue; }
                    if (v >= 0x40 && v <= 0x7E) { state = EscapeState.None; continue; }
                    state = EscapeState.None;
                    break;
                case EscapeState.Osc:
                case EscapeState.OscEscape:
                    if (v == 0x07 || v == 0x9C || (state == EscapeState.OscEscape && v == 0x5C))
                    {
                        state = EscapeState.None;
                        continue;
                    }
                    if (v == 0x0A || v == 0x0D || v == 0x85 || v == 0x2028 || v == 0x2029)
                    {
                        state = EscapeState.None;
                    }
                    else
                    {
                        state = v == 0x1B ? EscapeState.OscEscape : EscapeState.Osc;
                        continue;
                    }
                    break;
            }

            if (v == 0x1B) { state = EscapeState.Escape; continue; }
            if (v == 0x9B) { state = EscapeState.Csi; continue; }
            if (v == 0x9D) { state = EscapeState.Osc; continue; }

            // Preserve line breaks and tabs so the one-line pass collapses them cleanly to spaces.
            if (v == 0x0A || v == 0x0D || v == 0x09 || v == 0x85 || v == 0x2028 || v == 0x2029)
            {
                sb.Append(' ');
                continue;
            }

            if (IsRemovedUnsafeScalar(rune))
            {
                continue;
            }

            sb.Append(rune.ToString());
        }

        return sb.ToString();
    }

    public static bool IsRemovedUnsafeScalar(Rune rune)
    {
        var v = rune.Value;
        if (v < 0x20 || (v >= 0x7F && v <= 0x9F))
        {
            return true;
        }
        // Explicit bidi overrides, isolates, and directional marks (S2).
        if ((v >= 0x202A && v <= 0x202E)
            || (v >= 0x2066 && v <= 0x2069)
            || v == 0x200E
            || v == 0x200F
            || v == 0x061C)
        {
            return true;
        }
        // Preserve ZWNJ/ZWJ for emoji and scripts that require them; they cannot reorder text.
        if (v == 0x200C || v == 0x200D)
        {
            return false;
        }
        // Object replacement, noncharacters, surrogates.
        if (v == 0xFFFC
            || (v >= 0xD800 && v <= 0xDFFF)
            || (v >= 0xFDD0 && v <= 0xFDEF)
            || (v & 0xFFFE) == 0xFFFE)
        {
            return true;
        }
        var cat = Rune.GetUnicodeCategory(rune);
        return cat is UnicodeCategory.Format
            or UnicodeCategory.Control
            or UnicodeCategory.Surrogate
            or UnicodeCategory.LineSeparator
            or UnicodeCategory.ParagraphSeparator;
    }

    private static bool IsCombiningMark(Rune rune) =>
        Rune.GetUnicodeCategory(rune) is UnicodeCategory.NonSpacingMark
            or UnicodeCategory.EnclosingMark
            or UnicodeCategory.SpacingCombiningMark;

    private static bool IsCombiningBarrier(Rune rune) =>
        rune.Value is ' ' or '\n' or '\t' or '"' or '\'';

    private static string TruncateToScalarCap(string text, int maxChars)
    {
        var elements = StringInfo.GetTextElementEnumerator(text);
        var graphemeList = new List<string>();
        while (elements.MoveNext())
        {
            graphemeList.Add(elements.GetTextElement());
        }
        if (graphemeList.Count <= maxChars)
        {
            return text;
        }
        if (maxChars <= 3)
        {
            return string.Concat(graphemeList.Take(maxChars));
        }
        var kept = string.Concat(graphemeList.Take(maxChars - 3)).TrimEnd(' ');
        return kept + "...";
    }

    // --- Canonical Windows identity and signer presentation (S2) ---

    /// <summary>
    /// Canonical Windows identity label: normalized executable basename for <c>path:</c>
    /// or Package Family Name for <c>aumid:</c> (RFC 0028 section 4.1 S2).
    /// </summary>
    public static string? FormatWindowsCanonicalIdentity(string rawIdentity)
    {
        var parsed = OperatorChannelProtocol.TryParseWindowsDesktopIdentity(rawIdentity);
        if (parsed is null)
        {
            return null;
        }
        if (parsed.Form == WindowsDesktopIdentityForm.Path)
        {
            var lastSep = parsed.CanonicalValue.LastIndexOf('\\');
            var baseName = lastSep >= 0 ? parsed.CanonicalValue[(lastSep + 1)..] : parsed.CanonicalValue;
            return SanitizeOneLine(baseName, AppNameMaxChars);
        }
        var bang = parsed.CanonicalValue.IndexOf('!');
        var pfn = bang >= 0 ? parsed.CanonicalValue[..bang] : parsed.CanonicalValue;
        return SanitizeOneLine(pfn, AppNameMaxChars);
    }

    public static string FormatSignerLine(
        DesktopAppSigner signer,
        DoctorFindingPlatform platform,
        AppStrings? strings = null)
    {
        var s = strings ?? AppStrings.EnglishFallback;
        if (platform == DoctorFindingPlatform.Windows)
        {
            return signer.Kind switch
            {
                DesktopAppSignerKind.MicrosoftStore => BuildWindowsSignedPublisherLine(s, signer.PublisherName, "Microsoft Store"),
                DesktopAppSignerKind.AuthenticodeSigned => BuildWindowsSignedPublisherLine(s, signer.PublisherName, null),
                DesktopAppSignerKind.Apple => BuildWindowsSignedPublisherLine(s, "Apple", "Apple"),
                DesktopAppSignerKind.IdentifiedDeveloper => BuildWindowsSignedPublisherLine(s, signer.PublisherName, null),
                DesktopAppSignerKind.Revoked => s.Text("windows.prompt.signer.revoked"),
                DesktopAppSignerKind.RevocationCheckIncomplete => s.Text("windows.prompt.signer.revocation-incomplete"),
                DesktopAppSignerKind.SignatureNotChecked => s.Text("windows.prompt.signer.not-checked"),
                _ => s.Text("windows.prompt.signer.unsigned"),
            };
        }

        return signer.Kind switch
        {
            DesktopAppSignerKind.Apple => "Made by Apple.",
            DesktopAppSignerKind.IdentifiedDeveloper => string.IsNullOrEmpty(SanitizeOneLine(signer.PublisherName, DeveloperNameMaxChars))
                ? "Unsigned app (unverified developer)."
                : $"By {SanitizeOneLine(signer.PublisherName, DeveloperNameMaxChars)}.",
            DesktopAppSignerKind.MicrosoftStore => BuildWindowsSignedPublisherLine(s, signer.PublisherName, "Microsoft Store"),
            DesktopAppSignerKind.AuthenticodeSigned => BuildWindowsSignedPublisherLine(s, signer.PublisherName, null),
            DesktopAppSignerKind.Revoked => s.Text("windows.prompt.signer.revoked"),
            DesktopAppSignerKind.RevocationCheckIncomplete => s.Text("windows.prompt.signer.revocation-incomplete"),
            DesktopAppSignerKind.SignatureNotChecked => s.Text("windows.prompt.signer.not-checked"),
            _ => "Unsigned app (unverified developer).",
        };
    }

    private static string BuildWindowsSignedPublisherLine(
        AppStrings strings,
        string? publisherName,
        string? defaultPublisher)
    {
        var clean = SanitizeOneLine(publisherName, DeveloperNameMaxChars);
        if (string.IsNullOrEmpty(clean))
        {
            if (defaultPublisher is null)
            {
                return strings.Text("windows.prompt.signer.unsigned");
            }
            return strings.Text(
                "windows.prompt.signer.signed-by",
                new Dictionary<string, string>(StringComparer.Ordinal) { ["publisher"] = defaultPublisher });
        }
        return strings.Text(
            "windows.prompt.signer.signed-by",
            new Dictionary<string, string>(StringComparer.Ordinal) { ["publisher"] = clean });
    }

    // --- Approval policy and eligibility (S1) ---

    public static ApprovalVerb VerbOf(OperatorRequest request) =>
        string.Equals(request.Tool, "desktop_app_launch", StringComparison.Ordinal)
            ? ApprovalVerb.Launch
            : ApprovalVerb.Open;

    public static bool NeedsOwnerAuthentication(OperatorRequest request) =>
        request.Kind == OperatorPromptKind.Approval
        && OperatorChannelProtocol.PersonOnlyScopes.Contains(request.Scope);

    public static bool IsDesktopApprovalShowable(
        OperatorRequest request,
        DoctorFindingPlatform platform = DoctorFindingPlatform.Windows)
    {
        if (request.Kind != OperatorPromptKind.Approval
            || !string.Equals(request.Scope, "native_desktop_app", StringComparison.Ordinal))
        {
            return false;
        }
        return platform switch
        {
            DoctorFindingPlatform.Windows => OperatorChannelProtocol.TryParseWindowsDesktopIdentity(request.App) is not null,
            DoctorFindingPlatform.Macos => DesktopIdentity.IsValidBundleId(request.App),
            _ => false,
        };
    }

    public static bool IsPromptShowable(OperatorRequest request)
    {
        if (request.Kind == OperatorPromptKind.Choose)
        {
            return request.Choices.Count > 0 && request.Choices.Count <= OperatorChannelProtocol.MaxChoices;
        }
        return true;
    }

    public static string? EffectiveHighReachCategory(
        OperatorRequest request,
        DesktopAppFacts facts,
        DoctorFindingPlatform platform = DoctorFindingPlatform.Windows)
    {
        if (!string.IsNullOrEmpty(request.Category))
        {
            return request.Category;
        }
        if (string.IsNullOrEmpty(request.App))
        {
            return null;
        }
        if (platform == DoctorFindingPlatform.Windows)
        {
            return DesktopHighReach.CategoryForWindows(request.App);
        }
        var fromTable = DesktopHighReach.CategoryForMacos(request.App);
        if (fromTable is not null)
        {
            return fromTable;
        }
        if (string.Equals(facts.AppCategoryType, "public.app-category.developer-tools", StringComparison.Ordinal))
        {
            return "script-editor";
        }
        return null;
    }

    /// <summary>
    /// Evaluate whether the "Always allow" checkbox may be offered (R4 to R7, S1, RFC 0025 P8):
    /// requires <c>rememberable == true</c> from daemon (keeps R7 env high-reach
    /// non-rememberable), not in active denial cooldown (<paramref name="inCooldown"/> == false),
    /// valid non-permabanned/non-self identity, verified signer (unsigned apps NEVER
    /// rememberable), and respects P8 high-reach toggle.
    /// </summary>
    public static bool CanOfferAlwaysAllow(
        OperatorRequest request,
        DesktopAppFacts facts,
        DoctorFindingPlatform platform = DoctorFindingPlatform.Windows,
        WindowsRuntimeSelfIdentity? windowsSelf = null,
        bool alwaysAllowOfferEnabled = DesktopAlwaysAllowOfferEnabled,
        bool highReachAlwaysAllowEnabled = DesktopHighReachAlwaysAllowEnabled,
        bool inCooldown = false)
    {
        if (!alwaysAllowOfferEnabled || inCooldown)
        {
            return false;
        }
        if (!IsDesktopApprovalShowable(request, platform))
        {
            return false;
        }
        if (!request.Rememberable)
        {
            return false;
        }
        if (IsBuiltInOrSelfApp(request.App, platform, windowsSelf))
        {
            return false;
        }
        // Structural-only developer-tools apps on macOS stay non-rememberable.
        if (platform == DoctorFindingPlatform.Macos
            && DesktopHighReach.CategoryForMacos(request.App) is null
            && string.Equals(facts.AppCategoryType, "public.app-category.developer-tools", StringComparison.Ordinal))
        {
            return false;
        }
        if (!highReachAlwaysAllowEnabled)
        {
            var effectiveCategory = EffectiveHighReachCategory(request, facts, platform);
            if (!string.IsNullOrEmpty(effectiveCategory))
            {
                return false;
            }
        }
        return facts.EffectiveSigner.IsRememberable;
    }

    private static bool IsBuiltInOrSelfApp(
        string app,
        DoctorFindingPlatform platform,
        WindowsRuntimeSelfIdentity? windowsSelf)
    {
        if (platform == DoctorFindingPlatform.Windows)
        {
            return OperatorChannelProtocol.IsWindowsBuiltInPermabanned(app, windowsSelf);
        }
        return DesktopIdentity.IsBuiltInPermabanned(app, platform);
    }

    public static string? ScopeAuthenticationReason(
        string scope,
        AppStrings? strings = null,
        DoctorFindingPlatform platform = DoctorFindingPlatform.Windows)
    {
        var s = strings ?? AppStrings.EnglishFallback;
        return scope switch
        {
            // Keep Windows-safe wording until source catalog replaces "del Mac" / Mac wording.
            "native_desktop_app" => platform == DoctorFindingPlatform.Windows
                ? "let an AI agent open a desktop app"
                : s.Text("prompt.scope.authReason.native_desktop_app"),
            "native_device_app" => s.Text("prompt.scope.authReason.native_device_app"),
            "native_secret_type" => s.Text("prompt.scope.authReason.native_secret_type"),
            _ => null,
        };
    }

    public static string CategoryLabel(string category, AppStrings? strings = null)
    {
        var s = strings ?? AppStrings.EnglishFallback;
        return category switch
        {
            "browser" => s.Text("prompt.desktop.category.browser"),
            "terminal" => s.Text("prompt.desktop.category.terminal"),
            "script-editor" => s.Text("prompt.desktop.category.scriptEditor"),
            "password-manager" => s.Text("prompt.desktop.category.passwordManager"),
            "system-settings" => s.Text("prompt.desktop.category.systemTool"),
            "installer" => s.Text("prompt.desktop.category.installer"),
            "remote-access" => s.Text("prompt.desktop.category.remoteAccess"),
            "security" => s.Text("prompt.desktop.category.security"),
            "file-manager" => s.Text("prompt.desktop.category.fileManager"),
            "unsigned" => s.Text("prompt.desktop.category.unsigned"),
            _ => s.Text("prompt.desktop.category.unknown"),
        };
    }

    public static string CategoryRiskLine(
        string category,
        string appName,
        DoctorFindingPlatform platform,
        AppStrings? strings = null)
    {
        var s = strings ?? AppStrings.EnglishFallback;
        var appParams = new Dictionary<string, string>(StringComparer.Ordinal) { ["appName"] = appName };
        return category switch
        {
            "browser" => s.Text("prompt.desktop.risk.browser", appParams),
            "terminal" => s.Text("prompt.desktop.risk.terminal", appParams),
            "script-editor" => s.Text("prompt.desktop.risk.scriptEditor", appParams),
            "password-manager" => s.Text("prompt.desktop.risk.passwordManager", appParams),
            // Keep Windows-safe wording until source catalog replaces "Mac settings".
            "system-settings" => platform == DoctorFindingPlatform.Windows
                ? $"{appName} is a system tool. AI can view activity or change Windows settings."
                : $"{appName} is a system tool. AI can view activity or change Mac settings.",
            "installer" => s.Text("prompt.desktop.risk.installer", appParams),
            "remote-access" => s.Text("prompt.desktop.risk.remoteAccess", appParams),
            // Keep Windows-safe wording until source catalog replaces "Mac accounts".
            "security" => platform == DoctorFindingPlatform.Windows
                ? $"{appName} is a security tool. AI can view logs or change Windows accounts."
                : $"{appName} is a security tool. AI can view logs or change Mac accounts.",
            "file-manager" => s.Text("prompt.desktop.risk.fileManager", appParams),
            "unsigned" => s.Text("prompt.desktop.risk.unsigned", appParams),
            _ => s.Text("prompt.desktop.risk.unknown", appParams),
        };
    }

    private static (string Title, string Lead) ScopeWords(string scope, DoctorFindingPlatform platform, AppStrings strings) => scope switch
    {
        "navigate_off_allowlist" => (
            strings.Text("prompt.scope.navigate_off_allowlist.title"),
            strings.Text("prompt.scope.navigate_off_allowlist.lead")),
        "byob_action" => (
            strings.Text("prompt.scope.byob_action.title"),
            strings.Text("prompt.scope.byob_action.lead")),
        "native_device_app" => (
            strings.Text("prompt.scope.native_device_app.title"),
            strings.Text("prompt.scope.native_device_app.lead")),
        // Keep Windows-safe title and lead until source catalog replaces "your Mac" / "del Mac".
        "native_desktop_app" => (
            platform == DoctorFindingPlatform.Windows
                ? "Allow a desktop app?"
                : strings.Text("prompt.scope.native_desktop_app.title"),
            platform == DoctorFindingPlatform.Windows
                ? "An AI agent wants to use an app on your PC."
                : strings.Text("prompt.scope.native_desktop_app.lead")),
        "native_secret_type" => (
            strings.Text("prompt.scope.native_secret_type.title"),
            strings.Text("prompt.scope.native_secret_type.lead")),
        "permission" => (
            strings.Text("prompt.scope.permission.title"),
            strings.Text("prompt.scope.permission.lead")),
        "notification" => (
            strings.Text("prompt.scope.notification.title"),
            strings.Text("prompt.scope.notification.lead")),
        _ => (
            strings.Text("prompt.scope.other.title"),
            strings.Text("prompt.scope.other.lead")),
    };

    private static string SessionLine(OperatorRequest request, AppStrings strings)
    {
        var cleaned = SanitizeOneLine(request.Session, SessionMaxChars);
        var label = string.IsNullOrEmpty(cleaned) ? strings.Text("prompt.generic.emptyValue") : cleaned;
        return strings.Text(
            "prompt.agentNameLine",
            new Dictionary<string, string>(StringComparer.Ordinal) { ["agentName"] = label });
    }

    private static string AuthPromptLine(DoctorFindingPlatform platform, AppStrings strings) =>
        platform == DoctorFindingPlatform.Windows
            ? strings.Text("windows.prompt.auth-line")
            : strings.Text("prompt.authLine");

    /// <summary>
    /// Build complete prompt view model for any <see cref="OperatorRequest"/>.
    /// </summary>
    public static PromptContent BuildPromptContent(
        OperatorRequest request,
        DesktopAppFacts? facts = null,
        DoctorFindingPlatform platform = DoctorFindingPlatform.Windows,
        WindowsRuntimeSelfIdentity? windowsSelf = null,
        bool alwaysAllowOfferEnabled = DesktopAlwaysAllowOfferEnabled,
        bool highReachAlwaysAllowEnabled = DesktopHighReachAlwaysAllowEnabled,
        bool inCooldown = false,
        AppStrings? strings = null)
    {
        var s = strings ?? AppStrings.EnglishFallback;
        if (request.Kind != OperatorPromptKind.Approval)
        {
            return BuildHumanPrompt(request, s);
        }

        var effectiveFacts = facts ?? DesktopAppFacts.Empty;
        if (IsDesktopApprovalShowable(request, platform))
        {
            return BuildDesktopApprovalPrompt(
                request,
                effectiveFacts,
                platform,
                windowsSelf,
                alwaysAllowOfferEnabled,
                highReachAlwaysAllowEnabled,
                inCooldown,
                s);
        }

        return BuildGenericApprovalPrompt(request, platform, s);
    }

    private static PromptContent BuildDesktopApprovalPrompt(
        OperatorRequest request,
        DesktopAppFacts facts,
        DoctorFindingPlatform platform,
        WindowsRuntimeSelfIdentity? windowsSelf,
        bool alwaysAllowOfferEnabled,
        bool highReachAlwaysAllowEnabled,
        bool inCooldown,
        AppStrings strings)
    {
        var cleanDisplay = SanitizeOneLine(facts.DisplayName, AppNameMaxChars);
        var appName = string.IsNullOrEmpty(cleanDisplay) ? strings.Text("prompt.appNameFallback") : cleanDisplay;
        var verb = VerbOf(request);
        var appParams = new Dictionary<string, string>(StringComparer.Ordinal) { ["appName"] = appName };
        var title = verb == ApprovalVerb.Launch
            ? strings.Text("prompt.desktop.ask.launch.title", appParams)
            : strings.Text("prompt.desktop.ask.open.title", appParams);
        var body = verb == ApprovalVerb.Launch
            ? strings.Text("prompt.desktop.ask.launch.body", appParams)
            : strings.Text("prompt.desktop.ask.open.body", appParams);
        var actionLine = verb == ApprovalVerb.Launch
            ? strings.Text("prompt.desktop.actionLine.launch")
            : strings.Text("prompt.desktop.actionLine.open");

        var signer = facts.EffectiveSigner;
        var signerLine = FormatSignerLine(signer, platform, strings);
        string? canonicalIdentityLine = null;
        string? canonicalPathLine = null;

        var lines = new List<string> { body };
        if (platform == DoctorFindingPlatform.Windows)
        {
            var parsedId = OperatorChannelProtocol.TryParseWindowsDesktopIdentity(request.App);
            var canonicalId = FormatWindowsCanonicalIdentity(request.App) ?? "(unknown)";
            canonicalIdentityLine = $"{canonicalId} ({signerLine})";
            lines.Add($"App identity: {canonicalIdentityLine}");

            var rawPath = !string.IsNullOrWhiteSpace(facts.BundleOrExecutablePath)
                ? facts.BundleOrExecutablePath
                : parsedId?.CanonicalValue ?? request.App;
            if (!string.IsNullOrWhiteSpace(rawPath))
            {
                var sanitizedPath = SanitizeOneLine(rawPath, 4096);
                if (!string.IsNullOrEmpty(sanitizedPath))
                {
                    canonicalPathLine = sanitizedPath;
                }
            }
        }
        else
        {
            lines.Add(signerLine);
            if (!string.IsNullOrWhiteSpace(facts.BundleOrExecutablePath))
            {
                var sanitizedPath = SanitizeOneLine(facts.BundleOrExecutablePath, 4096);
                if (!string.IsNullOrEmpty(sanitizedPath))
                {
                    canonicalPathLine = sanitizedPath;
                }
            }
        }

        lines.Add(actionLine);

        var effectiveCategory = EffectiveHighReachCategory(request, facts, platform);
        if (!string.IsNullOrEmpty(effectiveCategory))
        {
            lines.Add(CategoryRiskLine(effectiveCategory, appName, platform, strings));
        }
        if (signer.Kind == DesktopAppSignerKind.Unsigned)
        {
            lines.Add(strings.Text("prompt.desktop.risk.unsigned", appParams));
        }
        if (request.AxTree)
        {
            lines.Add(strings.Text("prompt.desktop.risk.axTree", appParams));
        }
        if (request.BackgroundAx)
        {
            lines.Add(strings.Text("prompt.desktop.risk.backgroundInput", appParams));
        }

        lines.Add(SessionLine(request, strings));
        lines.Add(AuthPromptLine(platform, strings));

        var canRemember = CanOfferAlwaysAllow(
            request,
            facts,
            platform,
            windowsSelf,
            alwaysAllowOfferEnabled,
            highReachAlwaysAllowEnabled,
            inCooldown);

        var accessory = PromptAccessory.None;
        string? alwaysAuthReason = null;
        if (canRemember)
        {
            var label = strings.Text("prompt.desktop.always.label", appParams);
            var settingsPlace = strings.Text("settings.desktopApps.settingsPlace");
            var help = !string.IsNullOrEmpty(effectiveCategory)
                ? (platform == DoctorFindingPlatform.Windows
                    ? strings.Text("windows.prompt.always-high-reach-help", appParams)
                    : strings.Text(
                        "prompt.desktop.always.helpHighReach",
                        new Dictionary<string, string>(StringComparer.Ordinal)
                        {
                            ["appName"] = appName,
                            ["settingsPlace"] = settingsPlace,
                        }))
                : strings.Text(
                    "prompt.desktop.always.help",
                    new Dictionary<string, string>(StringComparer.Ordinal)
                    {
                        ["appName"] = appName,
                        ["settingsPlace"] = settingsPlace,
                    });
            accessory = PromptAccessory.FromAlwaysAllow(label, help);
            alwaysAuthReason = strings.Text("prompt.desktop.authReason.always", appParams);
        }

        var onceReason = verb == ApprovalVerb.Launch
            ? strings.Text("prompt.desktop.authReason.once.launch", appParams)
            : strings.Text("prompt.desktop.authReason.once.open", appParams);

        return new PromptContent(
            Kind: OperatorPromptKind.Approval,
            Title: title,
            Informative: string.Join("\n", lines),
            Buttons: [strings.Text("prompt.button.deny"), strings.Text("prompt.button.allow")],
            Actions: [PromptAction.Deny, PromptAction.Allow],
            Escape: PromptAction.Deny,
            Accessory: accessory,
            NeedsOwnerAuthentication: true,
            AuthenticationReason: onceReason,
            AppName: appName,
            CanonicalIdentityLine: canonicalIdentityLine,
            SignerLine: signerLine,
            IconPath: facts.BundleOrExecutablePath,
            CanRemember: canRemember,
            AlwaysAuthenticationReason: alwaysAuthReason,
            CanonicalPathLine: canonicalPathLine);
    }

    private static PromptContent BuildGenericApprovalPrompt(
        OperatorRequest request,
        DoctorFindingPlatform platform,
        AppStrings strings)
    {
        var (title, lead) = ScopeWords(request.Scope, platform, strings);
        var needsAuth = NeedsOwnerAuthentication(request);
        var lines = new List<string> { lead, "" };

        if (!KnownApprovalScopes.Contains(request.Scope, StringComparer.Ordinal))
        {
            lines.Add(strings.Text(
                "prompt.generic.checkLine",
                new Dictionary<string, string>(StringComparer.Ordinal) { ["check"] = SanitizeOneLine(request.Scope, ToolMaxChars) }));
        }
        lines.Add(strings.Text(
            "prompt.generic.toolLine",
            new Dictionary<string, string>(StringComparer.Ordinal) { ["tool"] = SanitizeOneLine(request.Tool, ToolMaxChars) }));

        if (!string.IsNullOrEmpty(request.App))
        {
            var cleanApp = SanitizeOneLine(request.App, AppIdMaxChars);
            var appLineKey = string.Equals(request.Scope, "native_device_app", StringComparison.Ordinal)
                ? "prompt.generic.appPhoneLine"
                : "prompt.generic.appLine";
            lines.Add(strings.Text(
                appLineKey,
                new Dictionary<string, string>(StringComparer.Ordinal) { ["appName"] = cleanApp }));
        }

        if (!string.IsNullOrEmpty(request.Category))
        {
            lines.Add(strings.Text(
                "prompt.generic.categoryLine",
                new Dictionary<string, string>(StringComparer.Ordinal) { ["category"] = CategoryLabel(request.Category, strings) }));
        }

        var cleanSummary = SanitizeOneLine(request.Summary, SummaryMaxChars);
        var summaryDisplay = string.IsNullOrEmpty(cleanSummary) ? strings.Text("prompt.generic.emptyValue") : cleanSummary;
        lines.Add(strings.Text(
            "prompt.generic.requestLine",
            new Dictionary<string, string>(StringComparer.Ordinal) { ["summary"] = summaryDisplay }));
        lines.Add(SessionLine(request, strings));
        if (request.Truncated)
        {
            lines.Add(strings.Text("prompt.generic.truncated"));
        }
        lines.Add("");
        lines.Add(strings.Text("prompt.generic.onceOnly"));
        if (needsAuth)
        {
            lines.Add(AuthPromptLine(platform, strings));
        }

        return new PromptContent(
            Kind: OperatorPromptKind.Approval,
            Title: title,
            Informative: string.Join("\n", lines),
            Buttons: [strings.Text("prompt.button.deny"), strings.Text("prompt.button.allow")],
            Actions: [PromptAction.Deny, PromptAction.Allow],
            Escape: PromptAction.Deny,
            Accessory: PromptAccessory.None,
            NeedsOwnerAuthentication: needsAuth,
            AuthenticationReason: needsAuth ? ScopeAuthenticationReason(request.Scope, strings, platform) : null);
    }

    private static string ChoiceTitle(int index, string raw, int maxChars, AppStrings strings)
    {
        var clean = SanitizeOneLine(raw, maxChars);
        return $"{index + 1}. {(string.IsNullOrEmpty(clean) ? strings.Text("prompt.human.emptyChoice") : clean)}";
    }

    private static PromptContent BuildHumanPrompt(OperatorRequest request, AppStrings strings)
    {
        var lines = new List<string>();
        string title;
        List<string> buttons;
        List<PromptAction> actions;
        var accessory = PromptAccessory.None;

        switch (request.Kind)
        {
            case OperatorPromptKind.Acknowledge:
                title = strings.Text("prompt.human.acknowledge.title");
                lines.Add(strings.Text("prompt.human.acknowledge.lead"));
                buttons = [strings.Text("prompt.human.button.ok"), strings.Text("prompt.human.button.abort")];
                actions = [PromptAction.Done, PromptAction.Abort];
                break;
            case OperatorPromptKind.Confirm:
                title = strings.Text("prompt.human.confirm.title");
                lines.Add(strings.Text("prompt.human.confirm.lead"));
                buttons = [strings.Text("prompt.human.button.no"), strings.Text("prompt.human.button.yes")];
                actions = [PromptAction.Confirm(false), PromptAction.Confirm(true)];
                break;
            case OperatorPromptKind.Choose:
            {
                title = strings.Text("prompt.human.choose.title");
                lines.Add(strings.Text("prompt.human.choose.lead"));
                var bounded = request.Choices.Take(OperatorChannelProtocol.MaxChoices).ToList();
                if (bounded.Count <= MaxChoiceButtons)
                {
                    buttons = [strings.Text("prompt.human.button.cancel")];
                    actions = [PromptAction.Abort];
                    for (var i = 0; i < bounded.Count; i++)
                    {
                        buttons.Add(ChoiceTitle(i, bounded[i], ChoiceButtonMaxChars, strings));
                        actions.Add(PromptAction.Pick(i));
                    }
                }
                else
                {
                    buttons = [strings.Text("prompt.human.button.cancel"), strings.Text("prompt.human.button.choose")];
                    actions = [PromptAction.Abort, PromptAction.PickSelected];
                    var items = new List<string>(bounded.Count);
                    for (var i = 0; i < bounded.Count; i++)
                    {
                        items.Add(ChoiceTitle(i, bounded[i], ChoiceMaxChars, strings));
                    }
                    accessory = PromptAccessory.FromChoices(items);
                }
                break;
            }
            default:
                title = strings.Text("prompt.human.input.title");
                lines.Add(strings.Text("prompt.human.input.lead"));
                if (request.Secret)
                {
                    lines.Add(strings.Text("prompt.human.input.secretHint"));
                }
                buttons = [strings.Text("prompt.human.button.ok"), strings.Text("prompt.human.button.cancel")];
                actions = [PromptAction.SubmitText, PromptAction.Abort];
                accessory = request.Secret ? PromptAccessory.SecretText : PromptAccessory.PlainText;
                break;
        }

        lines.Add("");
        var cleanPrompt = SanitizeOneLine(request.Prompt, PromptTextMaxChars);
        var promptDisplay = string.IsNullOrEmpty(cleanPrompt) ? strings.Text("prompt.generic.emptyValue") : cleanPrompt;
        lines.Add(strings.Text(
            "prompt.human.messageLine",
            new Dictionary<string, string>(StringComparer.Ordinal) { ["message"] = promptDisplay }));

        if (request.Kind == OperatorPromptKind.Choose && request.Choices.Count <= MaxChoiceButtons)
        {
            lines.Add(strings.Text("prompt.human.choicesHeading"));
            for (var i = 0; i < request.Choices.Count; i++)
            {
                lines.Add(ChoiceTitle(i, request.Choices[i], ChoiceMaxChars, strings));
            }
        }

        if (request.OmittedChoices > 0)
        {
            var omittedKey = request.OmittedChoices == 1
                ? "prompt.human.omittedChoices.one"
                : "prompt.human.omittedChoices.other";
            lines.Add(strings.Text(
                omittedKey,
                new Dictionary<string, string>(StringComparer.Ordinal)
                {
                    ["count"] = request.OmittedChoices.ToString(CultureInfo.InvariantCulture),
                }));
        }

        lines.Add(SessionLine(request, strings));
        if (request.Truncated)
        {
            lines.Add(strings.Text("prompt.generic.truncated"));
        }

        return new PromptContent(
            Kind: request.Kind,
            Title: title,
            Informative: string.Join("\n", lines),
            Buttons: buttons,
            Actions: actions,
            Escape: PromptAction.Abort,
            Accessory: accessory,
            NeedsOwnerAuthentication: false,
            AuthenticationReason: null);
    }

    // --- Outcome evaluation ---

    public static PromptOutcome EvaluateOutcome(
        OperatorRequest request,
        PromptContent content,
        PromptReturn ret,
        DoctorFindingPlatform platform = DoctorFindingPlatform.Windows,
        WindowsRuntimeSelfIdentity? windowsSelf = null,
        bool alwaysAllowOfferEnabled = DesktopAlwaysAllowOfferEnabled,
        bool highReachAlwaysAllowEnabled = DesktopHighReachAlwaysAllowEnabled,
        bool inCooldown = false,
        AppStrings? strings = null)
    {
        var s = strings ?? AppStrings.EnglishFallback;
        var refusal = PromptOutcome.FromAnswer(new OperatorUIAnswer(request.Refusal));
        PromptAction action;
        switch (ret.Press.Kind)
        {
            case PromptPressKind.Button:
                if (ret.Press.ButtonIndex < 0 || ret.Press.ButtonIndex >= content.Actions.Count)
                {
                    return refusal;
                }
                action = content.Actions[ret.Press.ButtonIndex];
                break;
            case PromptPressKind.Escape:
                action = content.Escape;
                break;
            default:
                return refusal;
        }

        if (request.Kind == OperatorPromptKind.Approval)
        {
            if (action.Kind == PromptActionKind.Deny)
            {
                return PromptOutcome.FromAnswer(new OperatorUIAnswer(OperatorDecision.Deny));
            }
            if (action.Kind == PromptActionKind.Allow)
            {
                if (content.NeedsOwnerAuthentication || NeedsOwnerAuthentication(request))
                {
                    var highReachAllowed = highReachAlwaysAllowEnabled
                        || (string.IsNullOrEmpty(request.Category)
                            && EffectiveHighReachCategory(request, DesktopAppFacts.Empty, platform) is null);
                    var remember = alwaysAllowOfferEnabled
                        && !inCooldown
                        && ret.RememberAlways
                        && content.CanRemember
                        && request.Rememberable
                        && IsDesktopApprovalShowable(request, platform)
                        && highReachAllowed
                        && !IsBuiltInOrSelfApp(request.App, platform, windowsSelf);

                    var fallbackReason = s.Text("prompt.scope.authReason.fallback");
                    if (remember)
                    {
                        var reason = content.AlwaysAuthenticationReason
                            ?? content.AuthenticationReason
                            ?? ScopeAuthenticationReason(request.Scope, s, platform)
                            ?? fallbackReason;
                        return PromptOutcome.FromAuthenticate(reason, rememberAlways: true);
                    }
                    var onceReason = content.AuthenticationReason
                        ?? ScopeAuthenticationReason(request.Scope, s, platform)
                        ?? fallbackReason;
                    return PromptOutcome.FromAuthenticate(onceReason, rememberAlways: false);
                }

                return PromptOutcome.FromAnswer(new OperatorUIAnswer(OperatorDecision.Approve));
            }
            return refusal;
        }

        return (request.Kind, action.Kind) switch
        {
            (OperatorPromptKind.Acknowledge, PromptActionKind.Done) =>
                PromptOutcome.FromAnswer(new OperatorUIAnswer(OperatorDecision.Done)),
            (OperatorPromptKind.Confirm, PromptActionKind.Confirm) when action.ConfirmValue.HasValue =>
                PromptOutcome.FromAnswer(new OperatorUIAnswer(
                    OperatorDecision.Done,
                    OperatorAnswerValue.FromBool(action.ConfirmValue.Value))),
            (OperatorPromptKind.Choose, PromptActionKind.Pick)
                when action.PickIndex is { } idx && idx >= 0 && idx < request.Choices.Count =>
                PromptOutcome.FromAnswer(new OperatorUIAnswer(
                    OperatorDecision.Done,
                    OperatorAnswerValue.FromIndex(idx))),
            (OperatorPromptKind.Choose, PromptActionKind.PickSelected)
                when ret.Selected is { } sel && sel >= 0 && sel < request.Choices.Count =>
                PromptOutcome.FromAnswer(new OperatorUIAnswer(
                    OperatorDecision.Done,
                    OperatorAnswerValue.FromIndex(sel))),
            (OperatorPromptKind.Input, PromptActionKind.SubmitText) when ret.Text is not null =>
                ret.Text.Length <= OperatorChannelProtocol.MaxInputChars
                    ? PromptOutcome.FromAnswer(new OperatorUIAnswer(
                        OperatorDecision.Done,
                        OperatorAnswerValue.FromText(ret.Text)))
                    : PromptOutcome.FromAnswer(
                        new OperatorUIAnswer(OperatorDecision.Abort),
                        s.Text(
                            "prompt.human.inputTooLong",
                            new Dictionary<string, string>(StringComparer.Ordinal)
                            {
                                ["max"] = OperatorChannelProtocol.MaxInputChars.ToString(CultureInfo.InvariantCulture),
                            })),
            _ => refusal,
        };
    }

    // --- Digest binding for single-use OwnerAuthProof (S5) ---

    /// <summary>
    /// Compute canonical length-prefixed SHA-256 digest binding a single-use
    /// <see cref="OwnerAuthProof"/> to one prompt instance: request ID, scope,
    /// verb (<c>open</c>/<c>launch</c>), target app/scope, session, remember flag,
    /// and a per-prompt cryptographic random <paramref name="promptNonce"/> so a
    /// proof minted for one flow or dismissed prompt can never validate in another.
    /// </summary>
    public static string ComputeApprovalAuthDigest(
        string requestId,
        string scope,
        ApprovalVerb verb,
        string appOrTarget,
        string session,
        bool rememberAlways,
        string promptNonce)
    {
        if (string.IsNullOrWhiteSpace(promptNonce) || promptNonce.Length < 16)
        {
            throw new ArgumentException("Per-prompt auth nonce must be at least 16 characters.", nameof(promptNonce));
        }
        var verbStr = verb == ApprovalVerb.Launch ? "launch" : "open";
        var remStr = rememberAlways ? "1" : "0";
        var transcript =
            "browxai-operator-prompt-auth-v2\n" +
            $"id:{requestId.Length}:{requestId}\n" +
            $"scope:{scope.Length}:{scope}\n" +
            $"verb:{verbStr.Length}:{verbStr}\n" +
            $"target:{appOrTarget.Length}:{appOrTarget}\n" +
            $"session:{session.Length}:{session}\n" +
            $"remember:{remStr.Length}:{remStr}\n" +
            $"nonce:{promptNonce.Length}:{promptNonce}\n";
        return Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(transcript)));
    }

    public static string CooldownNotice(string appName, int minutes)
    {
        var safeName = SanitizeOneLine(appName, AppNameMaxChars);
        if (string.IsNullOrEmpty(safeName))
        {
            safeName = "this app";
        }
        var mins = Math.Max(1, minutes);
        return $"Paused requests for {safeName} for {mins} min after {DesktopPromptCooldown.DenialThreshold} denials.";
    }

    // --- Localized notices and passive toasts (S3) ---

    public static string? AbandonNotice(
        OperatorPromptKind kind,
        OperatorAbandonCause cause,
        AppStrings? strings = null)
    {
        if (cause == OperatorAbandonCause.Shutdown)
        {
            return null;
        }
        var s = strings ?? AppStrings.EnglishFallback;
        if (kind == OperatorPromptKind.Approval)
        {
            return cause switch
            {
                OperatorAbandonCause.DaemonTimeout or OperatorAbandonCause.ServerTimeout =>
                    s.Text("prompt.abandon.expired"),
                OperatorAbandonCause.Cancelled or OperatorAbandonCause.Detected =>
                    s.Text("prompt.abandon.cancelled"),
                OperatorAbandonCause.Disconnected =>
                    s.Text("prompt.abandon.disconnected"),
                _ => null,
            };
        }
        return cause switch
        {
            OperatorAbandonCause.DaemonTimeout or OperatorAbandonCause.ServerTimeout =>
                s.Text("prompt.human.abandon.expired"),
            OperatorAbandonCause.Detected when kind == OperatorPromptKind.Acknowledge =>
                s.Text("prompt.human.abandon.detected"),
            OperatorAbandonCause.Cancelled or OperatorAbandonCause.Detected =>
                s.Text("prompt.human.abandon.cancelled"),
            OperatorAbandonCause.Disconnected =>
                s.Text("prompt.human.abandon.disconnected"),
            _ => null,
        };
    }

    public static string? AuthenticationNotice(
        OperatorRequest request,
        OwnerAuthenticationResult result,
        DoctorFindingPlatform platform = DoctorFindingPlatform.Windows,
        AppStrings? strings = null)
    {
        if (result == OwnerAuthenticationResult.Authenticated)
        {
            return null;
        }
        var s = strings ?? AppStrings.EnglishFallback;
        var nounKey = IsDesktopApprovalShowable(request, platform)
            ? (VerbOf(request) == ApprovalVerb.Launch ? "prompt.auth.noun.launch" : "prompt.auth.noun.open")
            : "prompt.auth.noun.request";
        var noun = s.Text(nounKey);
        var nounParams = new Dictionary<string, string>(StringComparer.Ordinal) { ["noun"] = noun };
        return result switch
        {
            OwnerAuthenticationResult.Cancelled => s.Text("prompt.auth.cancelled", nounParams),
            OwnerAuthenticationResult.Failed => s.Text("prompt.auth.failed", nounParams),
            // Keep Windows-safe wording until source catalog replaces "Your Mac".
            OwnerAuthenticationResult.Unavailable => platform == DoctorFindingPlatform.Windows
                ? $"Windows Hello and password verification are unavailable, so the {(IsDesktopApprovalShowable(request, platform) ? (VerbOf(request) == ApprovalVerb.Launch ? "app launch" : "app access") : "request")} was denied."
                : s.Text("prompt.auth.unavailable", nounParams),
            _ => s.Text("prompt.auth.failed", nounParams),
        };
    }

    public static string PersistSavedNotice(string appName, AppStrings? strings = null) =>
        (strings ?? AppStrings.EnglishFallback).Text(
            "prompt.desktop.persistSaved",
            new Dictionary<string, string>(StringComparer.Ordinal)
            {
                ["appName"] = SanitizeOneLine(appName, AppNameMaxChars),
            });

    public static string PersistFailedNotice(string appName, AppStrings? strings = null) =>
        (strings ?? AppStrings.EnglishFallback).Text(
            "prompt.desktop.persistFailed",
            new Dictionary<string, string>(StringComparer.Ordinal)
            {
                ["appName"] = SanitizeOneLine(appName, AppNameMaxChars),
            });

    /// <summary>
    /// Build a strictly passive Windows toast notice for an R5 high-reach saved-allow
    /// open (RFC 0025 P8, RFC 0028 S3). Contains zero Allow/Approve buttons.
    /// </summary>
    public static PassiveToastNotice BuildHighReachOpenToast(string displayName, AppStrings? strings = null)
    {
        var s = strings ?? AppStrings.EnglishFallback;
        var safeName = SanitizeOneLine(displayName, AppNameMaxChars);
        if (string.IsNullOrEmpty(safeName))
        {
            safeName = s.Text("prompt.appNameFallback");
        }
        return new PassiveToastNotice(
            Title: s.Text("windows.toast.opened-title"),
            Body: s.Text("windows.toast.opened-body", new Dictionary<string, string>(StringComparer.Ordinal) { ["appName"] = safeName }),
            ClickAction: ToastClickAction.FocusApp);
    }

    /// <summary>
    /// Build a strictly passive click-to-focus toast reminder when an approval prompt
    /// is waiting (RFC 0028 S3). Contains zero Allow/Approve buttons.
    /// </summary>
    public static PassiveToastNotice BuildPendingApprovalReminderToast(string title, AppStrings? strings = null)
    {
        var s = strings ?? AppStrings.EnglishFallback;
        var safeTitle = SanitizeOneLine(title, AppNameMaxChars);
        if (string.IsNullOrEmpty(safeTitle))
        {
            safeTitle = s.Text("windows.toast.pending-fallback");
        }
        return new PassiveToastNotice(
            Title: s.Text("windows.toast.pending-title"),
            Body: safeTitle,
            ClickAction: ToastClickAction.FocusApprovalWindow);
    }
}

public enum PromptFlowPhaseKind
{
    Idle,
    ResolvingFacts,
    Alert,
    Closing,
    Authenticating,
    Persisting,
}

/// <summary>
/// Pure prompt flow coordinator state machine mirroring Swift <c>PromptFlow</c>:
/// one prompt on screen at a time, async app-facts resolution, single-use
/// <see cref="OwnerAuthProof"/> gated approval, write-then-answer persistence
/// with never-silent late-save notices, and isolated typed-secret handling.
/// </summary>
public sealed class OperatorPromptFlow
{
    private const int AbandonedPersistingCap = 32;
    private const int InvalidatedDigestCap = 256;

    private readonly DoctorFindingPlatform _platform;
    private readonly WindowsRuntimeSelfIdentity? _windowsSelf;
    private readonly Func<bool> _alwaysAllowOfferEnabledProvider;
    private readonly bool _highReachAlwaysAllowEnabled;
    private readonly bool _asyncDesktopFacts;
    private readonly DesktopPromptCooldown _cooldown;
    private readonly Func<long>? _monotonicNowMs;
    private readonly Func<AppStrings> _stringsProvider;
    private readonly Func<OperatorRequest, DesktopAppFacts, bool, PromptContent> _buildContent;

    private readonly Queue<OperatorRequest> _waiting = new();
    private readonly Dictionary<string, string> _abandonedPersisting = new(StringComparer.Ordinal);
    private readonly Queue<string> _abandonedOrder = new();
    private readonly HashSet<string> _invalidatedAuthDigests = new(StringComparer.Ordinal);
    private readonly Queue<string> _invalidatedDigestOrder = new();

    private OperatorRequest? _activeRequest;
    private PromptContent? _activeContent;
    private string? _closingId;
    private bool _authRememberAlways;
    private string? _authAppName;
    private string? _expectedAuthDigest;
    private Guid? _activeCooldownLease;
    private string? _activeCooldownKey;

    public PromptFlowPhaseKind Phase { get; private set; } = PromptFlowPhaseKind.Idle;
    public int WaitingCount => _waiting.Count;
    public string? ActiveRequestId => _activeRequest?.Id;
    public string? ExpectedAuthDigest => _expectedAuthDigest;
    public DesktopPromptCooldown Cooldown => _cooldown;

    public OperatorPromptFlow(
        DoctorFindingPlatform platform = DoctorFindingPlatform.Windows,
        WindowsRuntimeSelfIdentity? windowsSelf = null,
        bool alwaysAllowOfferEnabled = OperatorPromptModel.DesktopAlwaysAllowOfferEnabled,
        bool highReachAlwaysAllowEnabled = OperatorPromptModel.DesktopHighReachAlwaysAllowEnabled,
        bool asyncDesktopFacts = false,
        Func<OperatorRequest, DesktopAppFacts, PromptContent>? contentBuilder = null,
        DesktopPromptCooldown? cooldown = null,
        AppStrings? strings = null,
        Func<bool>? alwaysAllowOfferEnabledProvider = null,
        Func<long>? monotonicNowMs = null,
        Func<AppStrings>? stringsProvider = null)
    {
        _platform = platform;
        _windowsSelf = windowsSelf;
        _alwaysAllowOfferEnabledProvider = alwaysAllowOfferEnabledProvider ?? (() => alwaysAllowOfferEnabled);
        _highReachAlwaysAllowEnabled = highReachAlwaysAllowEnabled;
        _asyncDesktopFacts = asyncDesktopFacts;
        _cooldown = cooldown ?? new DesktopPromptCooldown();
        _monotonicNowMs = monotonicNowMs;
        var fixedStrings = strings ?? AppStrings.EnglishFallback;
        _stringsProvider = stringsProvider ?? (() => fixedStrings);
        _buildContent = contentBuilder is not null
            ? (req, facts, inCooldown) =>
            {
                var built = contentBuilder(req, facts);
                if ((inCooldown || !_alwaysAllowOfferEnabledProvider()) && built.CanRemember)
                {
                    return built with
                    {
                        CanRemember = false,
                        Accessory = built.Accessory.Kind == PromptAccessoryKind.AlwaysAllow
                            ? PromptAccessory.None
                            : built.Accessory,
                        AlwaysAuthenticationReason = null,
                    };
                }
                return built;
            }
            : ((req, facts, inCooldown) => OperatorPromptModel.BuildPromptContent(
                req,
                facts,
                _platform,
                _windowsSelf,
                _alwaysAllowOfferEnabledProvider(),
                _highReachAlwaysAllowEnabled,
                inCooldown,
                _stringsProvider()));
    }

    /// <summary>Catalog for the language in use now, read for every prompt and notice.</summary>
    private AppStrings Strings => _stringsProvider();

    public bool CurrentAlwaysAllowOfferEnabled => _alwaysAllowOfferEnabledProvider();

    /// <summary>
    /// Check whether Always Allow is eligible for <paramref name="request"/> in this
    /// flow (strictly false while the identity is in active denial cooldown).
    /// </summary>
    public bool AlwaysAllowEligible(OperatorRequest request, DesktopAppFacts facts)
    {
        var key = CanonicalCooldownKey(request);
        var inCooldown = key is not null && _cooldown.IsInCooldown(key);
        return OperatorPromptModel.CanOfferAlwaysAllow(
            request,
            facts,
            _platform,
            _windowsSelf,
            _alwaysAllowOfferEnabledProvider(),
            _highReachAlwaysAllowEnabled,
            inCooldown);
    }

    public IReadOnlyList<PromptUIEffect> Present(OperatorRequest request)
    {
        if (!OperatorPromptModel.IsPromptShowable(request))
        {
            return [PromptUIEffect.FromAnswer(request.Id, new OperatorUIAnswer(request.Refusal))];
        }
        if (Phase != PromptFlowPhaseKind.Idle)
        {
            _waiting.Enqueue(request);
            return [];
        }

        var cooldownKey = CanonicalCooldownKey(request);
        if (cooldownKey is not null)
        {
            var begin = _cooldown.BeginPrompt(cooldownKey);
            if (begin.Status == PromptBeginStatus.Cooldown)
            {
                var label = _platform == DoctorFindingPlatform.Windows
                    ? (OperatorPromptModel.FormatWindowsCanonicalIdentity(request.App) ?? "this app")
                    : OperatorPromptModel.SanitizeOneLine(request.App, OperatorPromptModel.AppNameMaxChars);
                return
                [
                    PromptUIEffect.FromAnswer(request.Id, new OperatorUIAnswer(OperatorDecision.Deny)),
                    PromptUIEffect.FromNotice(OperatorPromptModel.CooldownNotice(label, begin.CooldownRemainingMinutes)),
                ];
            }
            if (begin.Status == PromptBeginStatus.Busy)
            {
                return [PromptUIEffect.FromAnswer(request.Id, new OperatorUIAnswer(OperatorDecision.Deny))];
            }
            _activeCooldownLease = begin.LeaseToken;
            _activeCooldownKey = cooldownKey;
        }

        if (_asyncDesktopFacts && OperatorPromptModel.IsDesktopApprovalShowable(request, _platform))
        {
            Phase = PromptFlowPhaseKind.ResolvingFacts;
            _activeRequest = request;
            return [PromptUIEffect.ResolveAppFacts(request.Id, request.App)];
        }
        var inCooldown = cooldownKey is not null && _cooldown.IsInCooldown(cooldownKey);
        var shown = _buildContent(request, DesktopAppFacts.Empty, inCooldown);
        Phase = PromptFlowPhaseKind.Alert;
        _activeRequest = request;
        _activeContent = shown;
        return [PromptUIEffect.Show(request.Id, shown)];
    }

    public IReadOnlyList<PromptUIEffect> FactsResolved(string id, DesktopAppFacts facts)
    {
        if (Phase != PromptFlowPhaseKind.ResolvingFacts || _activeRequest is null || _activeRequest.Id != id)
        {
            return [];
        }
        var inCooldown = _activeCooldownKey is not null && _cooldown.IsInCooldown(_activeCooldownKey);
        var shown = _buildContent(_activeRequest, facts, inCooldown);
        Phase = PromptFlowPhaseKind.Alert;
        _activeContent = shown;
        return [PromptUIEffect.Show(id, shown)];
    }

    public IReadOnlyList<PromptUIEffect> Dismissed(string id, OperatorAbandonCause cause)
    {
        List<PromptUIEffect> WithNotice(OperatorPromptKind kind, params PromptUIEffect[] effects)
        {
            var list = new List<PromptUIEffect>(effects);
            var notice = OperatorPromptModel.AbandonNotice(kind, cause, Strings);
            if (notice is not null)
            {
                list.Add(PromptUIEffect.FromNotice(notice));
            }
            return list;
        }

        if (Phase == PromptFlowPhaseKind.ResolvingFacts && _activeRequest?.Id == id)
        {
            var kind = _activeRequest.Kind;
            ResetActive();
            var effects = WithNotice(kind, PromptUIEffect.CancelAppFacts(id));
            effects.AddRange(Promote());
            return effects;
        }

        if (Phase == PromptFlowPhaseKind.Alert && _activeRequest?.Id == id)
        {
            var kind = _activeRequest.Kind;
            ReleaseCooldownLease();
            Phase = PromptFlowPhaseKind.Closing;
            _closingId = id;
            _activeRequest = null;
            _activeContent = null;
            return WithNotice(kind, PromptUIEffect.AbortAlert(id));
        }

        if (Phase == PromptFlowPhaseKind.Authenticating && _activeRequest?.Id == id)
        {
            var kind = _activeRequest.Kind;
            // Invalidate the in-flight prompt's auth digest so any late proof
            // arriving after cancel/dismiss cannot validate even on ID reuse.
            InvalidateDigest(_expectedAuthDigest);
            ResetActive();
            var effects = WithNotice(kind, PromptUIEffect.CancelAuthentication(id));
            effects.AddRange(Promote());
            return effects;
        }

        if (Phase == PromptFlowPhaseKind.Persisting && _activeRequest?.Id == id)
        {
            var kind = _activeRequest.Kind;
            RecordAbandonedPersist(id, _authAppName ?? Strings.Text("prompt.appNameFallback"));
            ResetActive();
            var effects = WithNotice(kind, PromptUIEffect.CancelPersistence(id));
            effects.AddRange(Promote());
            return effects;
        }

        // Check waiting queue.
        if (_waiting.Count > 0)
        {
            OperatorRequest? removed = null;
            var remaining = new Queue<OperatorRequest>(_waiting.Count);
            while (_waiting.Count > 0)
            {
                var item = _waiting.Dequeue();
                if (removed is null && item.Id == id)
                {
                    removed = item;
                }
                else
                {
                    remaining.Enqueue(item);
                }
            }
            while (remaining.Count > 0)
            {
                _waiting.Enqueue(remaining.Dequeue());
            }
            if (removed is not null)
            {
                return WithNotice(removed.Kind);
            }
        }

        return [];
    }

    public IReadOnlyList<PromptUIEffect> AlertReturned(string id, PromptReturn ret)
    {
        if (Phase == PromptFlowPhaseKind.Closing && _closingId == id)
        {
            ResetActive();
            return Promote();
        }

        if (Phase == PromptFlowPhaseKind.Alert && _activeRequest is { } req && req.Id == id && _activeContent is { } shown)
        {
            var inCooldown = _activeCooldownKey is not null && _cooldown.IsInCooldown(_activeCooldownKey);
            var outcome = OperatorPromptModel.EvaluateOutcome(
                req,
                shown,
                ret,
                _platform,
                _windowsSelf,
                _alwaysAllowOfferEnabledProvider(),
                _highReachAlwaysAllowEnabled,
                inCooldown,
                Strings);

            if (outcome.Kind == PromptOutcomeKind.Authenticate)
            {
                var target = string.IsNullOrEmpty(req.App) ? req.Scope : req.App;
                var promptNonce = Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(16));
                var digest = OperatorPromptModel.ComputeApprovalAuthDigest(
                    req.Id,
                    req.Scope,
                    OperatorPromptModel.VerbOf(req),
                    target,
                    req.Session,
                    outcome.RememberAlways,
                    promptNonce);
                Phase = PromptFlowPhaseKind.Authenticating;
                _activeContent = null;
                _authRememberAlways = outcome.RememberAlways;
                _authAppName = shown.AppName ?? "an unnamed app";
                _expectedAuthDigest = digest;
                return [PromptUIEffect.Authenticate(id, outcome.AuthReason!, digest)];
            }

            var cooldownKey = _activeCooldownKey;
            var appName = shown.AppName ?? "this app";
            ResetActive();
            var effects = new List<PromptUIEffect> { PromptUIEffect.FromAnswer(id, outcome.Answer!) };
            if (outcome.Notice is not null)
            {
                effects.Add(PromptUIEffect.FromNotice(outcome.Notice));
            }
            // Record explicit operator denials (button press or Escape) toward the
            // 3-denial / 10-minute cooldown; abandoned alerts do not count.
            if (cooldownKey is not null
                && outcome.Answer?.Decision == OperatorDecision.Deny
                && ret.Press.Kind is PromptPressKind.Button or PromptPressKind.Escape)
            {
                var denial = _cooldown.RecordDenial(cooldownKey);
                if (denial.InCooldown)
                {
                    var mins = (int)Math.Max(1, Math.Ceiling(DesktopPromptCooldown.DurationMs / 60_000.0));
                    effects.Add(PromptUIEffect.FromNotice(OperatorPromptModel.CooldownNotice(appName, mins)));
                }
            }
            effects.AddRange(Promote());
            return effects;
        }

        return [];
    }

    /// <summary>
    /// Complete authentication using a single-use, digest-bound <see cref="OwnerAuthProofResult"/>
    /// (RFC 0028 section 4.2, S5). Unproved approvals are structurally impossible:
    /// any missing, invalidated, replayed, or mismatched proof fails closed to Deny.
    /// </summary>
    public IReadOnlyList<PromptUIEffect> AuthenticationFinished(string id, OwnerAuthProofResult proofResult)
    {
        if (Phase != PromptFlowPhaseKind.Authenticating || _activeRequest is not { } req || req.Id != id)
        {
            return [];
        }

        var expected = _expectedAuthDigest;
        if (!proofResult.IsAuthenticated
            || proofResult.Proof is null
            || string.IsNullOrEmpty(expected)
            || _invalidatedAuthDigests.Contains(expected)
            || !proofResult.Proof.Consume(expected))
        {
            var status = proofResult.Status == OwnerAuthenticationResult.Authenticated
                ? OwnerAuthenticationResult.Failed
                : proofResult.Status;
            return CompleteAuthFailure(req, status);
        }

        return CompleteAuthSuccess(req);
    }

    private IReadOnlyList<PromptUIEffect> CompleteAuthFailure(OperatorRequest req, OwnerAuthenticationResult status)
    {
        InvalidateDigest(_expectedAuthDigest);
        ResetActive();
        var effects = new List<PromptUIEffect>
        {
            PromptUIEffect.FromAnswer(req.Id, new OperatorUIAnswer(OperatorDecision.Deny)),
        };
        var notice = OperatorPromptModel.AuthenticationNotice(req, status, _platform, Strings);
        if (notice is not null)
        {
            effects.Add(PromptUIEffect.FromNotice(notice));
        }
        effects.AddRange(Promote());
        return effects;
    }

    private IReadOnlyList<PromptUIEffect> CompleteAuthSuccess(OperatorRequest req)
    {
        var rememberAlways = _authRememberAlways;
        var appName = _authAppName ?? "an unnamed app";
        var cooldownKey = _activeCooldownKey;
        var inCooldown = cooldownKey is not null && _cooldown.IsInCooldown(cooldownKey);
        var highReachAllowed = _highReachAlwaysAllowEnabled
            || (string.IsNullOrEmpty(req.Category)
                && OperatorPromptModel.EffectiveHighReachCategory(req, DesktopAppFacts.Empty, _platform) is null);
        var builtInBanned = _platform == DoctorFindingPlatform.Windows
            ? OperatorChannelProtocol.IsWindowsBuiltInPermabanned(req.App, _windowsSelf)
            : DesktopIdentity.IsBuiltInPermabanned(req.App, _platform);

        if (_alwaysAllowOfferEnabledProvider()
            && !inCooldown
            && rememberAlways
            && req.Rememberable
            && OperatorPromptModel.IsDesktopApprovalShowable(req, _platform)
            && highReachAllowed
            && !builtInBanned)
        {
            var canonicalIdentity = _platform == DoctorFindingPlatform.Windows
                ? OperatorChannelProtocol.TryParseWindowsDesktopIdentity(req.App)?.CanonicalFormatted
                : req.App;
            if (!string.IsNullOrEmpty(canonicalIdentity))
            {
                Phase = PromptFlowPhaseKind.Persisting;
                _authAppName = appName;
                _expectedAuthDigest = null;
                var grant = new AlwaysAllowPersistGrant(
                    req.Id,
                    canonicalIdentity,
                    _platform,
                    _monotonicNowMs);
                return [PromptUIEffect.PersistAlwaysAllow(req.Id, canonicalIdentity, grant)];
            }
        }

        if (cooldownKey is not null)
        {
            _cooldown.RecordApproval(cooldownKey);
        }
        ResetActive();
        var effects = new List<PromptUIEffect>
        {
            PromptUIEffect.FromAnswer(req.Id, new OperatorUIAnswer(OperatorDecision.Approve)),
        };
        effects.AddRange(Promote());
        return effects;
    }

    public IReadOnlyList<PromptUIEffect> PersistenceFinished(string id, DesktopAlwaysAllowPersistResult result)
    {
        if (Phase == PromptFlowPhaseKind.Persisting && _activeRequest is { } req && req.Id == id)
        {
            var appName = _authAppName ?? "an unnamed app";
            var cooldownKey = _activeCooldownKey;
            ResetActive();
            if (result == DesktopAlwaysAllowPersistResult.Cancelled)
            {
                return Promote();
            }
            if (cooldownKey is not null)
            {
                _cooldown.RecordApproval(cooldownKey);
            }
            var remember = result == DesktopAlwaysAllowPersistResult.Saved
                ? OperatorRemember.Saved
                : OperatorRemember.Failed;
            var notice = result == DesktopAlwaysAllowPersistResult.Saved
                ? OperatorPromptModel.PersistSavedNotice(appName, Strings)
                : OperatorPromptModel.PersistFailedNotice(appName, Strings);
            var effects = new List<PromptUIEffect>
            {
                PromptUIEffect.FromAnswer(id, new OperatorUIAnswer(OperatorDecision.Approve, Remember: remember)),
                PromptUIEffect.FromNotice(notice),
            };
            effects.AddRange(Promote());
            return effects;
        }

        if (_abandonedPersisting.Remove(id, out var lateAppName))
        {
            if (result == DesktopAlwaysAllowPersistResult.Saved)
            {
                return [PromptUIEffect.FromNotice(OperatorPromptModel.PersistSavedNotice(lateAppName, Strings))];
            }
        }

        return [];
    }

    private string? CanonicalCooldownKey(OperatorRequest request)
    {
        if (!OperatorPromptModel.IsDesktopApprovalShowable(request, _platform))
        {
            return null;
        }
        if (_platform == DoctorFindingPlatform.Windows)
        {
            return OperatorChannelProtocol.TryParseWindowsDesktopIdentity(request.App)?.ComparisonKey;
        }
        return $"macos:bundle:{request.App.ToLowerInvariant()}";
    }

    private void InvalidateDigest(string? digest)
    {
        if (string.IsNullOrEmpty(digest) || !_invalidatedAuthDigests.Add(digest))
        {
            return;
        }
        _invalidatedDigestOrder.Enqueue(digest);
        while (_invalidatedAuthDigests.Count > InvalidatedDigestCap && _invalidatedDigestOrder.Count > 0)
        {
            _invalidatedAuthDigests.Remove(_invalidatedDigestOrder.Dequeue());
        }
    }

    private void RecordAbandonedPersist(string id, string appName)
    {
        _abandonedPersisting[id] = appName;
        _abandonedOrder.Enqueue(id);
        while (_abandonedPersisting.Count > AbandonedPersistingCap && _abandonedOrder.Count > 0)
        {
            var oldest = _abandonedOrder.Dequeue();
            _abandonedPersisting.Remove(oldest);
        }
    }

    private void ReleaseCooldownLease()
    {
        if (_activeCooldownLease is { } lease)
        {
            _cooldown.ReleasePrompt(lease);
            _activeCooldownLease = null;
        }
        _activeCooldownKey = null;
    }

    private void ResetActive()
    {
        ReleaseCooldownLease();
        Phase = PromptFlowPhaseKind.Idle;
        _activeRequest = null;
        _activeContent = null;
        _closingId = null;
        _authRememberAlways = false;
        _authAppName = null;
        _expectedAuthDigest = null;
    }

    private List<PromptUIEffect> Promote()
    {
        if (Phase != PromptFlowPhaseKind.Idle || _waiting.Count == 0)
        {
            return [];
        }
        return [.. Present(_waiting.Dequeue())];
    }
}
