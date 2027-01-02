#nullable enable

using System;
using System.Collections.Generic;
using System.Linq;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace Browxai.Core;

/// <summary>
/// Stable, value-free close reasons for operator channel connections
/// (mirrors Swift <c>OperatorCloseReason</c> plus replay detection).
/// </summary>
public enum OperatorCloseReason
{
    PeerRefused,
    HandshakeTimeout,
    HandshakeOutOfOrder,
    WrongVersion,
    BadHello,
    PidMismatch,
    ReplayDetected,
    AuthFailed,
    OversizedFrame,
    Shutdown,
}

public static class OperatorCloseReasonExtensions
{
    public static string WireCode(this OperatorCloseReason reason) => reason switch
    {
        OperatorCloseReason.PeerRefused => "peer-refused",
        OperatorCloseReason.HandshakeTimeout => "handshake-timeout",
        OperatorCloseReason.HandshakeOutOfOrder => "handshake-out-of-order",
        OperatorCloseReason.WrongVersion => "wrong-version",
        OperatorCloseReason.BadHello => "bad-hello",
        OperatorCloseReason.PidMismatch => "pid-mismatch",
        OperatorCloseReason.ReplayDetected => "replay-detected",
        OperatorCloseReason.AuthFailed => "auth-failed",
        OperatorCloseReason.OversizedFrame => "oversized-frame",
        OperatorCloseReason.Shutdown => "shutdown",
        _ => "peer-refused",
    };
}

public enum OperatorHandshakePhase
{
    Disconnected,
    AwaitingHello,
    AwaitingAuth,
    Ready,
}

public enum OperatorServerEventKind
{
    Connected,
    Ready,
    Closed,
    PeerLeftAfterWelcome,
    PeerLeft,
    Refused,
    DesktopListsRejected,
}

public sealed record OperatorServerEvent(
    OperatorServerEventKind Kind,
    OperatorCloseReason? CloseReason = null,
    string? RequestId = null,
    string? Code = null)
{
    public static readonly OperatorServerEvent Connected = new(OperatorServerEventKind.Connected);
    public static readonly OperatorServerEvent Ready = new(OperatorServerEventKind.Ready);
    public static readonly OperatorServerEvent PeerLeftAfterWelcome = new(OperatorServerEventKind.PeerLeftAfterWelcome);
    public static readonly OperatorServerEvent PeerLeft = new(OperatorServerEventKind.PeerLeft);

    public static OperatorServerEvent Closed(OperatorCloseReason reason) =>
        new(OperatorServerEventKind.Closed, CloseReason: reason);

    public static OperatorServerEvent Refused(string id, string code) =>
        new(OperatorServerEventKind.Refused, RequestId: id, Code: code);

    public static OperatorServerEvent DesktopListsRejected(string code) =>
        new(OperatorServerEventKind.DesktopListsRejected, Code: code);
}

public enum OperatorServerEffectKind
{
    Send,
    Close,
    Present,
    Dismiss,
    DesktopOpenNotice,
    Event,
}

public sealed record OperatorServerEffect(
    OperatorServerEffectKind Kind,
    byte[]? FrameBytes = null,
    OperatorRequest? Request = null,
    string? DismissId = null,
    OperatorAbandonCause? AbandonCause = null,
    OperatorDesktopOpenNotice? DesktopOpenNotice = null,
    OperatorServerEvent? Event = null)
{
    public static OperatorServerEffect Send(byte[] bytes) =>
        new(OperatorServerEffectKind.Send, FrameBytes: bytes);

    public static readonly OperatorServerEffect Close = new(OperatorServerEffectKind.Close);

    public static OperatorServerEffect Present(OperatorRequest request) =>
        new(OperatorServerEffectKind.Present, Request: request);

    public static OperatorServerEffect Dismiss(string id, OperatorAbandonCause cause) =>
        new(OperatorServerEffectKind.Dismiss, DismissId: id, AbandonCause: cause);

    public static OperatorServerEffect FromDesktopOpenNotice(OperatorDesktopOpenNotice notice) =>
        new(OperatorServerEffectKind.DesktopOpenNotice, DesktopOpenNotice: notice);

    public static OperatorServerEffect FromEvent(OperatorServerEvent ev) =>
        new(OperatorServerEffectKind.Event, Event: ev);
}

/// <summary>
/// Declares which request kinds and scopes this host can present to a live person.
/// Anything outside this set is refused immediately.
/// </summary>
public sealed record OperatorPromptSupport(
    IReadOnlySet<OperatorPromptKind> Kinds,
    IReadOnlySet<string>? ApprovalScopes = null,
    bool RequireValidWindowsDesktopApp = false)
{
    public static readonly OperatorPromptSupport EveryKind = new(
        new HashSet<OperatorPromptKind>
        {
            OperatorPromptKind.Approval,
            OperatorPromptKind.Acknowledge,
            OperatorPromptKind.Confirm,
            OperatorPromptKind.Choose,
            OperatorPromptKind.Input,
        });

    public static readonly OperatorPromptSupport WindowsDesktopAppOpens = new(
        new HashSet<OperatorPromptKind> { OperatorPromptKind.Approval },
        new HashSet<string>(StringComparer.Ordinal) { "native_desktop_app" },
        RequireValidWindowsDesktopApp: true);

    public bool Shows(OperatorRequest request)
    {
        if (!Kinds.Contains(request.Kind))
        {
            return false;
        }
        if (request.Kind == OperatorPromptKind.Approval)
        {
            if (ApprovalScopes is not null && !ApprovalScopes.Contains(request.Scope))
            {
                return false;
            }
            if (RequireValidWindowsDesktopApp
                && OperatorChannelProtocol.TryParseWindowsDesktopIdentity(request.App) is null)
            {
                return false;
            }
        }
        return true;
    }
}

/// <summary>
/// Pure, deterministic operator-channel server handshake and request state machine
/// (RFC 0028 sections 5.2, 5.3; matches <c>src/helper/operator-channel.ts</c> and
/// Swift <c>status-operator-server-model.swift</c>).
///
/// Security invariants:
/// - Generates 128-bit CSPRNG nonces via <see cref="RandomNumberGenerator.Fill"/>.
/// - Enforces strict verify-before-reply order: validates kernel peer PID against
///   expected supervised daemon PID, validates version/nonce/replay on <c>hello</c>
///   before emitting <c>welcome</c>, and verifies the daemon's HMAC-SHA-256
///   <c>auth</c> proof in constant time BEFORE emitting <c>ready</c> or accepting
///   any protocol requests.
/// - Fails closed and closes the connection on any malformed, wrong-version,
///   out-of-order, oversized (&gt; 64 KiB), replayed, PID-mismatched, unverified,
///   or timed-out (5,000 ms monotonic) handshake frame.
/// </summary>
public sealed class OperatorHandshakeStateMachine : IDisposable
{
    public const ulong HandshakeTimeoutMs = 5_000;
    public const ulong PromptHardMaxMs = 60 * 60 * 1_000;
    public const ulong PromptDeadlineGraceMs = 3_000;
    public const int DefaultNonceBytes = 16;
    public const int DefaultTokenBytes = 32;
    private const int AnsweredMemoryCap = 64;
    private const int SeenNonceMemoryCap = 256;

    private static readonly HashSet<string> DesktopListsErrorCodes = new(StringComparer.Ordinal)
    {
        "self-app",
        "built-in-ban",
        "invalid-desktop-lists",
    };

    private sealed record QueuedRequest(OperatorRequest Request, ulong DeadlineMs);

    private byte[] _tokenUtf8;
    private bool _disposed;

    private readonly OperatorPromptSupport _support;
    private readonly ulong _hardMaxMs;
    private readonly IReadOnlyList<string> _features;
    private readonly DoctorFindingPlatform _platform;
    private readonly WindowsRuntimeSelfIdentity? _windowsSelf;

    private OperatorHandshakePhase _phase = OperatorHandshakePhase.Disconnected;
    private ulong _handshakeDeadlineMs;
    private int? _peerPid;
    private int? _expectedDaemonPid;
    private string? _serverNonce;
    private string? _helloNonce;
    private OperatorLineBuffer _lineBuffer = new();

    private QueuedRequest? _active;
    private readonly List<QueuedRequest> _queue = [];
    private readonly Dictionary<string, OperatorDecision> _answered = new(StringComparer.Ordinal);
    private readonly Queue<string> _answeredOrder = new();
    private readonly HashSet<string> _seenClientNonces = new(StringComparer.Ordinal);
    private readonly Queue<string> _seenClientNonceOrder = new();

    public OperatorHandshakeStateMachine(
        string token,
        OperatorPromptSupport? support = null,
        ulong hardMaxMs = PromptHardMaxMs,
        IReadOnlyList<string>? features = null,
        DoctorFindingPlatform platform = DoctorFindingPlatform.Windows,
        WindowsRuntimeSelfIdentity? windowsSelf = null)
    {
        if (string.IsNullOrEmpty(token) || token.Length < OperatorChannelProtocol.MinTokenLength)
        {
            throw new ArgumentException(
                $"Operator token must be at least {OperatorChannelProtocol.MinTokenLength} characters.",
                nameof(token));
        }
        var utf8 = Encoding.UTF8.GetBytes(token);
        if (utf8.Length < OperatorChannelProtocol.MinTokenLength)
        {
            CryptographicOperations.ZeroMemory(utf8);
            throw new ArgumentException(
                $"Operator token must be at least {OperatorChannelProtocol.MinTokenLength} bytes.",
                nameof(token));
        }
        _tokenUtf8 = utf8;
        _support = support ?? OperatorPromptSupport.EveryKind;
        _hardMaxMs = hardMaxMs;
        _features = features ?? [OperatorChannelProtocol.DesktopPromptV2Feature];
        _platform = platform;
        _windowsSelf = windowsSelf;
    }

    public OperatorHandshakePhase Phase => _phase;
    public bool HasConnection => _phase != OperatorHandshakePhase.Disconnected;
    public bool IsReady => _phase == OperatorHandshakePhase.Ready;
    public string? ActiveRequestId => _active?.Request.Id;
    public IReadOnlyList<string> QueuedRequestIds => _queue.Select(q => q.Request.Id).ToList();
    public bool DesktopListsOutOfSync { get; private set; }

    public ulong? NextDeadlineMs
    {
        get
        {
            ulong? min = null;
            if (_phase is OperatorHandshakePhase.AwaitingHello or OperatorHandshakePhase.AwaitingAuth)
            {
                min = _handshakeDeadlineMs;
            }
            if (_active is { } a)
            {
                min = min.HasValue ? Math.Min(min.Value, a.DeadlineMs) : a.DeadlineMs;
            }
            foreach (var q in _queue)
            {
                min = min.HasValue ? Math.Min(min.Value, q.DeadlineMs) : q.DeadlineMs;
            }
            return min;
        }
    }

    /// <summary>Generate a cryptographically random lowercase hex nonce (default 128 bits = 32 hex chars).</summary>
    public static string GenerateCsprngNonceHex(int byteLength = DefaultNonceBytes)
    {
        if (byteLength < 8 || byteLength > 64)
        {
            throw new ArgumentOutOfRangeException(nameof(byteLength), "Nonce length must be 8..64 bytes.");
        }
        var bytes = new byte[byteLength];
        try
        {
            RandomNumberGenerator.Fill(bytes);
            return Convert.ToHexStringLower(bytes);
        }
        finally
        {
            CryptographicOperations.ZeroMemory(bytes);
        }
    }

    /// <summary>Generate a cryptographically random lowercase hex operator token (default 256 bits = 64 hex chars).</summary>
    public static string GenerateCsprngTokenHex(int byteLength = DefaultTokenBytes)
    {
        if (byteLength < 16 || byteLength > 64)
        {
            throw new ArgumentOutOfRangeException(nameof(byteLength), "Token length must be 16..64 bytes.");
        }
        var bytes = new byte[byteLength];
        try
        {
            RandomNumberGenerator.Fill(bytes);
            return Convert.ToHexStringLower(bytes);
        }
        finally
        {
            CryptographicOperations.ZeroMemory(bytes);
        }
    }

    /// <summary>
    /// Register a newly accepted peer connection after OS-level pipe peer verification.
    /// Fails closed immediately if a connection is already active, if <paramref name="expectedDaemonPid"/>
    /// does not match <paramref name="peerPid"/>, or if the supplied nonce is invalid.
    /// </summary>
    public IReadOnlyList<OperatorServerEffect> Connect(
        ulong nowMs,
        int? peerPid,
        int? expectedDaemonPid = null,
        string? serverNonceOverride = null)
    {
        ThrowIfDisposed();
        if (HasConnection)
        {
            return [OperatorServerEffect.Close];
        }

        if (expectedDaemonPid.HasValue)
        {
            if (!peerPid.HasValue || peerPid.Value != expectedDaemonPid.Value)
            {
                return
                [
                    OperatorServerEffect.FromEvent(OperatorServerEvent.Closed(OperatorCloseReason.PidMismatch)),
                    OperatorServerEffect.Close,
                ];
            }
        }

        var nonce = serverNonceOverride ?? GenerateCsprngNonceHex();
        if (!OperatorChannelProtocol.IsValidNonce(nonce))
        {
            return
            [
                OperatorServerEffect.FromEvent(OperatorServerEvent.Closed(OperatorCloseReason.BadHello)),
                OperatorServerEffect.Close,
            ];
        }

        _phase = OperatorHandshakePhase.AwaitingHello;
        _handshakeDeadlineMs = checked(nowMs + HandshakeTimeoutMs);
        _peerPid = peerPid;
        _expectedDaemonPid = expectedDaemonPid;
        _serverNonce = nonce;
        _helloNonce = null;
        _lineBuffer = new OperatorLineBuffer();
        return [OperatorServerEffect.FromEvent(OperatorServerEvent.Connected)];
    }

    public IReadOnlyList<OperatorServerEffect> Disconnected()
    {
        if (!HasConnection)
        {
            return [];
        }
        var ev = _phase == OperatorHandshakePhase.AwaitingAuth
            ? OperatorServerEvent.PeerLeftAfterWelcome
            : OperatorServerEvent.PeerLeft;
        var outEffects = new List<OperatorServerEffect> { OperatorServerEffect.FromEvent(ev) };
        outEffects.AddRange(DropConnection(OperatorAbandonCause.Disconnected));
        return outEffects;
    }

    public IReadOnlyList<OperatorServerEffect> Shutdown()
    {
        if (!HasConnection)
        {
            return [];
        }
        var outEffects = new List<OperatorServerEffect>();
        if (_active is { } a)
        {
            outEffects.AddRange(BuildRefusalEffect(a.Request.Id, a.Request.Refusal));
            outEffects.Add(OperatorServerEffect.Dismiss(a.Request.Id, OperatorAbandonCause.Shutdown));
        }
        foreach (var q in _queue)
        {
            outEffects.AddRange(BuildRefusalEffect(q.Request.Id, q.Request.Refusal));
        }
        _active = null;
        _queue.Clear();
        _answered.Clear();
        _answeredOrder.Clear();
        _phase = OperatorHandshakePhase.Disconnected;
        _lineBuffer = new OperatorLineBuffer();
        _serverNonce = null;
        _helloNonce = null;
        _peerPid = null;
        _expectedDaemonPid = null;
        outEffects.Add(OperatorServerEffect.FromEvent(OperatorServerEvent.Closed(OperatorCloseReason.Shutdown)));
        outEffects.Add(OperatorServerEffect.Close);
        return outEffects;
    }

    public IReadOnlyList<OperatorServerEffect> Tick(ulong nowMs)
    {
        if (!HasConnection)
        {
            return [];
        }

        if (_phase is OperatorHandshakePhase.AwaitingHello or OperatorHandshakePhase.AwaitingAuth)
        {
            if (nowMs >= _handshakeDeadlineMs)
            {
                return CloseConnection(OperatorCloseReason.HandshakeTimeout);
            }
            return [];
        }

        var outEffects = new List<OperatorServerEffect>();
        if (_active is { } active && nowMs >= active.DeadlineMs)
        {
            outEffects.AddRange(BuildRefusalEffect(active.Request.Id, active.Request.Refusal));
            outEffects.Add(OperatorServerEffect.Dismiss(active.Request.Id, OperatorAbandonCause.ServerTimeout));
            _active = null;
        }

        for (var i = _queue.Count - 1; i >= 0; i--)
        {
            if (nowMs >= _queue[i].DeadlineMs)
            {
                var expired = _queue[i];
                _queue.RemoveAt(i);
                outEffects.AddRange(BuildRefusalEffect(expired.Request.Id, expired.Request.Refusal));
            }
        }

        outEffects.AddRange(PromoteNext());
        return outEffects;
    }

    public IReadOnlyList<OperatorServerEffect> Received(ReadOnlySpan<byte> chunk, ulong nowMs)
    {
        ThrowIfDisposed();
        if (!HasConnection)
        {
            return [];
        }

        var outEffects = new List<OperatorServerEffect>();
        outEffects.AddRange(Tick(nowMs));
        if (!HasConnection)
        {
            return outEffects;
        }

        var outcome = _lineBuffer.Append(chunk);
        if (outcome.Kind == OperatorLineBufferOutcomeKind.Overflow)
        {
            outEffects.AddRange(CloseConnection(OperatorCloseReason.OversizedFrame));
            return outEffects;
        }

        foreach (var line in outcome.Lines)
        {
            outEffects.AddRange(HandleLine(line, nowMs));
            if (!HasConnection)
            {
                break;
            }
        }
        return outEffects;
    }

    public IReadOnlyList<OperatorServerEffect> Answer(string requestId, OperatorUIAnswer answer)
    {
        ThrowIfDisposed();
        if (!IsReady || _active is not { } active || !string.Equals(active.Request.Id, requestId, StringComparison.Ordinal))
        {
            return [];
        }

        var outgoing = OperatorChannelProtocol.BuildOutgoingAnswer(active.Request, answer);
        var encoded = OperatorChannelProtocol.EncodeFrame(outgoing.Fields);
        _active = null;

        var outEffects = new List<OperatorServerEffect>();
        if (encoded is not null)
        {
            if (outgoing.Decision != active.Request.Refusal)
            {
                RememberAnswered(active.Request.Id, outgoing.Decision);
            }
            outEffects.Add(OperatorServerEffect.Send(encoded));
        }
        outEffects.AddRange(PromoteNext());
        return outEffects;
    }

    public IReadOnlyList<OperatorServerEffect> SendDesktopLists(OperatorDesktopLists lists)
    {
        ThrowIfDisposed();
        var fields = OperatorChannelProtocol.BuildDesktopListsFields(lists, _platform, _windowsSelf);
        if (fields is null)
        {
            DesktopListsOutOfSync = true;
            return [];
        }
        if (!IsReady)
        {
            DesktopListsOutOfSync = true;
            return [];
        }
        var encoded = OperatorChannelProtocol.EncodeFrame(fields);
        if (encoded is null)
        {
            DesktopListsOutOfSync = true;
            return [];
        }
        DesktopListsOutOfSync = false;
        return [OperatorServerEffect.Send(encoded)];
    }

    private IReadOnlyList<OperatorServerEffect> HandleLine(byte[] line, ulong nowMs)
    {
        var decoded = OperatorChannelProtocol.DecodeFrame(line, out var doc);
        using (doc)
        {
            switch (_phase)
            {
                case OperatorHandshakePhase.Disconnected:
                    return [];

                case OperatorHandshakePhase.AwaitingHello:
                {
                    if (decoded.Kind != OperatorFrameDecodeKind.Frame || doc is null)
                    {
                        var reason = decoded.Kind == OperatorFrameDecodeKind.WrongVersion
                            ? OperatorCloseReason.WrongVersion
                            : OperatorCloseReason.HandshakeOutOfOrder;
                        return CloseConnection(reason);
                    }
                    if (!string.Equals(decoded.Type, "hello", StringComparison.Ordinal))
                    {
                        return CloseConnection(OperatorCloseReason.HandshakeOutOfOrder);
                    }

                    var root = doc.RootElement;
                    if (!root.TryGetProperty("nonce", out var nonceEl)
                        || !OperatorChannelProtocol.IsValidNonce(nonceEl)
                        || nonceEl.GetString() is not { } helloNonce)
                    {
                        return CloseConnection(OperatorCloseReason.BadHello);
                    }

                    if (string.Equals(helloNonce, _serverNonce, StringComparison.Ordinal)
                        || _seenClientNonces.Contains(helloNonce))
                    {
                        return CloseConnection(OperatorCloseReason.ReplayDetected);
                    }

                    if (root.TryGetProperty("pid", out var pidEl))
                    {
                        if (!StrictJson.TryGetSafeInt64(pidEl, out var claimedPid)
                            || claimedPid <= 0
                            || claimedPid > int.MaxValue)
                        {
                            return CloseConnection(OperatorCloseReason.BadHello);
                        }
                        if (_peerPid.HasValue && claimedPid != _peerPid.Value)
                        {
                            return CloseConnection(OperatorCloseReason.PidMismatch);
                        }
                        if (_expectedDaemonPid.HasValue && claimedPid != _expectedDaemonPid.Value)
                        {
                            return CloseConnection(OperatorCloseReason.PidMismatch);
                        }
                    }

                    RecordSeenClientNonce(helloNonce);
                    var serverProof = ComputeProof(OperatorProofRole.Daemon, helloNonce, _serverNonce!);
                    var welcomeBytes = OperatorChannelProtocol.EncodeFrame(new Dictionary<string, object?>(StringComparer.Ordinal)
                    {
                        ["type"] = "welcome",
                        ["nonce"] = _serverNonce!,
                        ["proof"] = serverProof,
                    });
                    if (welcomeBytes is null)
                    {
                        return CloseConnection(OperatorCloseReason.BadHello);
                    }

                    _helloNonce = helloNonce;
                    _phase = OperatorHandshakePhase.AwaitingAuth;
                    return [OperatorServerEffect.Send(welcomeBytes)];
                }

                case OperatorHandshakePhase.AwaitingAuth:
                {
                    if (decoded.Kind != OperatorFrameDecodeKind.Frame || doc is null)
                    {
                        var reason = decoded.Kind == OperatorFrameDecodeKind.WrongVersion
                            ? OperatorCloseReason.WrongVersion
                            : OperatorCloseReason.HandshakeOutOfOrder;
                        return CloseConnection(reason);
                    }
                    if (!string.Equals(decoded.Type, "auth", StringComparison.Ordinal))
                    {
                        return CloseConnection(OperatorCloseReason.HandshakeOutOfOrder);
                    }

                    var root = doc.RootElement;
                    var expectedClientProof = ComputeProof(OperatorProofRole.Browxai, _helloNonce!, _serverNonce!);
                    if (!root.TryGetProperty("proof", out var proofEl)
                        || !OperatorChannelProtocol.ProofMatches(expectedClientProof, proofEl))
                    {
                        return CloseConnection(OperatorCloseReason.AuthFailed);
                    }

                    var readyFields = new Dictionary<string, object?>(StringComparer.Ordinal)
                    {
                        ["type"] = "ready",
                    };
                    if (_features.Count > 0)
                    {
                        readyFields["features"] = _features;
                    }
                    var readyBytes = OperatorChannelProtocol.EncodeFrame(readyFields);
                    if (readyBytes is null)
                    {
                        return CloseConnection(OperatorCloseReason.AuthFailed);
                    }

                    _phase = OperatorHandshakePhase.Ready;
                    return
                    [
                        OperatorServerEffect.Send(readyBytes),
                        OperatorServerEffect.FromEvent(OperatorServerEvent.Ready),
                    ];
                }

                case OperatorHandshakePhase.Ready:
                {
                    if (decoded.Kind != OperatorFrameDecodeKind.Frame || doc is null)
                    {
                        return [];
                    }
                    var root = doc.RootElement;
                    return decoded.Type switch
                    {
                        "request" => HandleRequest(root, nowMs),
                        "resolved" => HandleResolved(root),
                        "error" => HandleError(root),
                        "desktop-open-notice" => HandleDesktopOpenNotice(root),
                        _ => [],
                    };
                }

                default:
                    return [];
            }
        }
    }

    private IReadOnlyList<OperatorServerEffect> HandleRequest(JsonElement frame, ulong nowMs)
    {
        var parsed = OperatorChannelProtocol.ParseRequest(frame);
        switch (parsed.Kind)
        {
            case OperatorRequestParseKind.Ignore:
                return [];

            case OperatorRequestParseKind.Refuse:
                if (IsOpen(parsed.RefuseId!))
                {
                    return [];
                }
                var refuseEffects = new List<OperatorServerEffect>();
                refuseEffects.AddRange(BuildRefusalEffect(parsed.RefuseId!, parsed.RefuseDecision!.Value));
                refuseEffects.Add(OperatorServerEffect.FromEvent(
                    OperatorServerEvent.Refused(parsed.RefuseId!, parsed.RefuseCode!)));
                return refuseEffects;

            case OperatorRequestParseKind.Request:
            {
                var request = parsed.Request!;
                if (IsOpen(request.Id))
                {
                    return [];
                }
                if (!_support.Shows(request))
                {
                    var effects = new List<OperatorServerEffect>();
                    effects.AddRange(BuildRefusalEffect(request.Id, request.Refusal));
                    effects.Add(OperatorServerEffect.FromEvent(
                        OperatorServerEvent.Refused(request.Id, "unsupported-kind")));
                    return effects;
                }
                if (!HasRoom(request))
                {
                    var effects = new List<OperatorServerEffect>();
                    effects.AddRange(BuildRefusalEffect(request.Id, request.Refusal));
                    effects.Add(OperatorServerEffect.FromEvent(
                        OperatorServerEvent.Refused(request.Id, "queue-full")));
                    return effects;
                }
                var boundedMs = Math.Min(request.DaemonTimeoutMs, _hardMaxMs);
                var deadline = checked(nowMs + boundedMs + PromptDeadlineGraceMs);
                _queue.Add(new QueuedRequest(request, deadline));
                return PromoteNext();
            }

            default:
                return [];
        }
    }

    private IReadOnlyList<OperatorServerEffect> HandleResolved(JsonElement frame)
    {
        if (!frame.TryGetProperty("id", out var idEl)
            || idEl.ValueKind != JsonValueKind.String
            || idEl.GetString() is not { Length: > 0 } id)
        {
            return [];
        }
        var outcome = frame.TryGetProperty("outcome", out var outEl) && outEl.ValueKind == JsonValueKind.String
            ? outEl.GetString()
            : null;

        if (_active is { } a && string.Equals(a.Request.Id, id, StringComparison.Ordinal))
        {
            // Only an acknowledge can end by detection. On any other kind the outcome reads as a cancel.
            var cause = outcome switch
            {
                "timeout" => OperatorAbandonCause.DaemonTimeout,
                "detected" when a.Request.Kind == OperatorPromptKind.Acknowledge => OperatorAbandonCause.Detected,
                _ => OperatorAbandonCause.Cancelled,
            };
            _active = null;
            var effects = new List<OperatorServerEffect> { OperatorServerEffect.Dismiss(id, cause) };
            effects.AddRange(PromoteNext());
            return effects;
        }

        _queue.RemoveAll(q => string.Equals(q.Request.Id, id, StringComparison.Ordinal));
        return [];
    }

    private IReadOnlyList<OperatorServerEffect> HandleError(JsonElement frame)
    {
        if (!frame.TryGetProperty("code", out var codeEl)
            || codeEl.ValueKind != JsonValueKind.String
            || codeEl.GetString() is not { } code)
        {
            return [];
        }

        if (DesktopListsErrorCodes.Contains(code))
        {
            DesktopListsOutOfSync = true;
            return [OperatorServerEffect.FromEvent(OperatorServerEvent.DesktopListsRejected(code))];
        }

        if (frame.TryGetProperty("id", out var idEl)
            && idEl.ValueKind == JsonValueKind.String
            && idEl.GetString() is { Length: > 0 } id
            && _answered.Remove(id, out var priorDecision)
            && (code == "grant-not-allowed" || code == "invalid-answer"))
        {
            var retryDecision = priorDecision == OperatorDecision.Approve
                ? OperatorDecision.Deny
                : OperatorDecision.Abort;
            return BuildRefusalEffect(id, retryDecision);
        }

        return [];
    }

    private IReadOnlyList<OperatorServerEffect> HandleDesktopOpenNotice(JsonElement frame)
    {
        var notice = OperatorChannelProtocol.ParseDesktopOpenNotice(frame, _platform, _windowsSelf);
        return notice is null ? [] : [OperatorServerEffect.FromDesktopOpenNotice(notice)];
    }

    private bool IsOpen(string id) =>
        (_active is { } a && string.Equals(a.Request.Id, id, StringComparison.Ordinal))
        || _queue.Any(q => string.Equals(q.Request.Id, id, StringComparison.Ordinal));

    private bool HasRoom(OperatorRequest request)
    {
        var openCount = (_active is not null ? 1 : 0) + _queue.Count;
        if (openCount >= OperatorChannelProtocol.MaxPending)
        {
            return false;
        }
        var cls = request.PromptClass;
        var inClass = (_active is { } a && a.Request.PromptClass == cls ? 1 : 0)
            + _queue.Count(q => q.Request.PromptClass == cls);
        if (inClass >= OperatorChannelProtocol.ClassLimit(cls))
        {
            return false;
        }
        var inSession = (_active is { } a2 && a2.Request.PromptClass == cls && string.Equals(a2.Request.Session, request.Session, StringComparison.Ordinal) ? 1 : 0)
            + _queue.Count(q => q.Request.PromptClass == cls && string.Equals(q.Request.Session, request.Session, StringComparison.Ordinal));
        return inSession < OperatorChannelProtocol.SessionLimit(cls);
    }

    private IReadOnlyList<OperatorServerEffect> PromoteNext()
    {
        if (_active is not null || _queue.Count == 0)
        {
            return [];
        }
        var next = _queue[0];
        _queue.RemoveAt(0);
        _active = next;
        return [OperatorServerEffect.Present(next.Request)];
    }

    private static IReadOnlyList<OperatorServerEffect> BuildRefusalEffect(string id, OperatorDecision decision)
    {
        var bytes = OperatorChannelProtocol.EncodeFrame(
            OperatorChannelProtocol.BuildAnswerFields(id, new OperatorUIAnswer(decision)));
        return bytes is null ? [] : [OperatorServerEffect.Send(bytes)];
    }

    private IReadOnlyList<OperatorServerEffect> DropConnection(OperatorAbandonCause cause)
    {
        var effects = new List<OperatorServerEffect>();
        if (_active is { } a)
        {
            effects.Add(OperatorServerEffect.Dismiss(a.Request.Id, cause));
        }
        _active = null;
        _queue.Clear();
        _answered.Clear();
        _answeredOrder.Clear();
        _phase = OperatorHandshakePhase.Disconnected;
        _lineBuffer = new OperatorLineBuffer();
        _serverNonce = null;
        _helloNonce = null;
        _peerPid = null;
        _expectedDaemonPid = null;
        return effects;
    }

    private IReadOnlyList<OperatorServerEffect> CloseConnection(OperatorCloseReason reason)
    {
        var effects = new List<OperatorServerEffect>();
        effects.AddRange(DropConnection(OperatorAbandonCause.Disconnected));
        effects.Add(OperatorServerEffect.FromEvent(OperatorServerEvent.Closed(reason)));
        effects.Add(OperatorServerEffect.Close);
        return effects;
    }

    private void RememberAnswered(string id, OperatorDecision decision)
    {
        if (_answered.ContainsKey(id))
        {
            _answered[id] = decision;
            return;
        }
        _answered[id] = decision;
        _answeredOrder.Enqueue(id);
        while (_answeredOrder.Count > AnsweredMemoryCap)
        {
            var oldest = _answeredOrder.Dequeue();
            _answered.Remove(oldest);
        }
    }

    private void RecordSeenClientNonce(string nonce)
    {
        if (_seenClientNonces.Add(nonce))
        {
            _seenClientNonceOrder.Enqueue(nonce);
            while (_seenClientNonceOrder.Count > SeenNonceMemoryCap)
            {
                var oldest = _seenClientNonceOrder.Dequeue();
                _seenClientNonces.Remove(oldest);
            }
        }
    }

    private string ComputeProof(OperatorProofRole role, string helloNonce, string daemonNonce)
    {
        var message = Encoding.UTF8.GetBytes(
            $"browxai-operator/{OperatorChannelProtocol.ProtocolVersion}\n{OperatorChannelProtocol.ToWireString(role)}\n{helloNonce}\n{daemonNonce}");
        var mac = HMACSHA256.HashData(_tokenUtf8, message);
        try
        {
            return Convert.ToHexStringLower(mac);
        }
        finally
        {
            CryptographicOperations.ZeroMemory(mac);
        }
    }

    private void ThrowIfDisposed()
    {
        if (_disposed)
        {
            throw new ObjectDisposedException(nameof(OperatorHandshakeStateMachine));
        }
    }

    public void Dispose()
    {
        if (_disposed)
        {
            return;
        }
        _disposed = true;
        CryptographicOperations.ZeroMemory(_tokenUtf8);
        _tokenUtf8 = [];
    }
}
