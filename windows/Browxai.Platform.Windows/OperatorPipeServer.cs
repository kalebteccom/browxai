#nullable enable

using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using System.Threading;
using System.Threading.Tasks;
using Browxai.Core;
using Microsoft.Win32.SafeHandles;

namespace Browxai.Platform.Windows;

public sealed record OperatorPipeServerOptions(
    string Token,
    uint? ExpectedDaemonPid = null,
    ulong? ExpectedDaemonStartTime100ns = null,
    bool RequireExpectedDaemonPidBeforeVerify = false,
    OperatorPromptSupport? Support = null,
    IReadOnlyList<string>? Features = null,
    WindowsRuntimeSelfIdentity? WindowsSelfIdentity = null,
    string? PipeNameOverride = null,
    int MaxRejectionsPerWindow = OperatorPipeServer.DefaultMaxRejectionsPerWindow,
    long RejectionWindowMs = OperatorPipeServer.DefaultRejectionWindowMs,
    TimeSpan? WriteTimeout = null,
    JobObjectHandle? SupervisorJob = null);

/// <summary>
/// Monotonic sliding-window rejection budget for pre-auth operator pipe probes.
/// Once <see cref="MaxRejections"/> rejections occur within <see cref="WindowMs"/>,
/// trips fail-closed (<c>daemon-channel-attacked</c>).
/// </summary>
internal sealed class MonotonicRejectionBudget
{
    private readonly Queue<long> _timestamps = new();

    public int MaxRejections { get; }
    public long WindowMs { get; }

    public MonotonicRejectionBudget(int maxRejections, long windowMs)
    {
        if (maxRejections <= 0)
        {
            throw new ArgumentOutOfRangeException(nameof(maxRejections), "MaxRejections must be positive.");
        }
        if (windowMs <= 0)
        {
            throw new ArgumentOutOfRangeException(nameof(windowMs), "WindowMs must be positive.");
        }
        MaxRejections = maxRejections;
        WindowMs = windowMs;
    }

    public bool RecordRejectionAndCheckExceeded(long nowMs)
    {
        while (_timestamps.Count > 0 && nowMs - _timestamps.Peek() >= WindowMs)
        {
            _timestamps.Dequeue();
        }
        _timestamps.Enqueue(nowMs);
        return _timestamps.Count >= MaxRejections;
    }
}

/// <summary>
/// Minimal sender seam for pushing updated desktop allow/permaban lists over an
/// authenticated v2 operator channel ONLY after a sealed file commit succeeds
/// (RFC 0025 §3.6, RFC 0028 W3 S1).
/// </summary>
public interface IOperatorDesktopListsSender
{
    bool IsReady { get; }
    bool DesktopListsOutOfSync { get; }
    Task<bool> SendDesktopListsAsync(OperatorDesktopLists lists, CancellationToken ct = default);
}

/// <summary>
/// Hardened Windows named-pipe server for the operator channel
/// (<c>\\.\pipe\browxai-operator-&lt;sid-hash&gt;-&lt;nonce&gt;</c>, RFC 0028 sections 5.1, 5.2, 5.3; S13, S16).
///
/// Security invariants:
/// - Narrowed single-instance protected owner-only <c>D:P</c> SDDL
///   (<c>O:&lt;sid&gt;D:P(A;;0x0012019b;;;&lt;sid&gt;)</c>, omitting WRITE_DAC, WRITE_OWNER,
///   DELETE, and FILE_CREATE_PIPE_INSTANCE), verified via kernel read-back on creation.
/// - <c>FILE_FLAG_FIRST_PIPE_INSTANCE</c> (refuses pipe squatting) and
///   <c>PIPE_REJECT_REMOTE_CLIENTS</c> + <c>PIPE_TYPE_BYTE</c>.
/// - Verifies <c>GetNamedPipeClientProcessId</c> (with OpenProcess-first TOCTOU guard,
///   expected daemon PID pin, user SID, logon session, Integrity Level, non-restricted,
///   and non-AppContainer checks) BEFORE reading any byte. The daemon connects through its
///   <c>pipe-connect</c> helper, so a client that is not the pinned process must pass
///   <see cref="OperatorRelayPeerCheck"/>.
/// - Drives <see cref="OperatorHandshakeStateMachine"/> over bounded 64 KiB JSON lines
///   with CSPRNG nonces, constant-time verify-before-reply, and 5,000 ms handshake timeout.
/// </summary>
public sealed class OperatorPipeServer : IOperatorDesktopListsSender, IAsyncDisposable, IDisposable
{
    private const uint PipeAccessDuplex = 0x00000003;
    private const uint FileFlagFirstPipeInstance = 0x00080000;
    private const uint FileFlagOverlapped = 0x40000000;
    private const uint PipeTypeByte = 0x00000000;
    private const uint PipeReadmodeByte = 0x00000000;
    private const uint PipeWait = 0x00000000;
    private const uint PipeRejectRemoteClients = 0x00000008;
    public const int DefaultMaxRejectionsPerWindow = 20;
    public const long DefaultRejectionWindowMs = 10_000;
    public const int PrePidWaitTimeoutMs = 500;
    public const string ChannelAttackedErrorCode = "daemon-channel-attacked";
    public static readonly TimeSpan DefaultWriteTimeout = TimeSpan.FromSeconds(3);

    private const uint PipeBufferBytes = 64 * 1024;
    private const int RejectedConnectBackoffMs = 50;
    private static readonly IntPtr InvalidHandleValue = new(-1);

    private readonly OperatorHandshakeStateMachine _machine;
    private readonly MonotonicRejectionBudget _rejectionBudget;
    private readonly object _gate = new();
    private readonly SemaphoreSlim _writeLock = new(1, 1);
    private readonly CancellationTokenSource _cts = new();
    private readonly CancellationToken _shutdownToken;
    private readonly TaskCompletionSource _pidReadyTcs = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private readonly bool _requireExpectedPidBeforeVerify;
    private readonly TimeSpan _writeTimeout;
    private readonly JobObjectHandle? _supervisorJob;

    private NamedPipeServerStream? _stream;
    private CancellationTokenSource? _connection;
    private Task? _serveTask;
    private uint? _expectedDaemonPid;
    private ulong? _expectedDaemonStartTime100ns;
    private bool _desktopListsOutOfSync;
    private OperatorDesktopLists? _pendingDesktopLists;
    private int _disposed;

    public string PipeName { get; }
    public string OwnerSid { get; }
    public string VerifiedKernelSddl { get; }
    public string? LastInternalError { get; private set; }
    public bool IsChannelAttacked { get; private set; }
    public bool IsReady
    {
        get
        {
            lock (_gate)
            {
                return _machine.IsReady;
            }
        }
    }

    public event Action? Ready;
    public event Action<OperatorRequest>? RequestPresented;
    public event Action<string, OperatorAbandonCause>? RequestDismissed;
    public event Action<OperatorDesktopOpenNotice>? DesktopOpenNoticeReceived;
    public event Action<OperatorCloseReason>? ConnectionClosed;
    public event Action<string>? PeerRejected;
    public event Action<string>? ChannelAttacked;
    public event Action<bool>? DesktopListsOutOfSyncChanged;

    private OperatorPipeServer(
        string pipeName,
        string ownerSid,
        string verifiedKernelSddl,
        NamedPipeServerStream stream,
        OperatorPipeServerOptions options)
    {
        PipeName = pipeName;
        OwnerSid = ownerSid;
        VerifiedKernelSddl = verifiedKernelSddl;
        _stream = stream;
        _expectedDaemonPid = options.ExpectedDaemonPid;
        _expectedDaemonStartTime100ns = options.ExpectedDaemonStartTime100ns;
        _requireExpectedPidBeforeVerify = options.RequireExpectedDaemonPidBeforeVerify;
        _writeTimeout = options.WriteTimeout is { } wt && wt > TimeSpan.Zero ? wt : DefaultWriteTimeout;
        _supervisorJob = options.SupervisorJob;
        _shutdownToken = _cts.Token;
        _rejectionBudget = new MonotonicRejectionBudget(options.MaxRejectionsPerWindow, options.RejectionWindowMs);
        if (_expectedDaemonPid.HasValue || !_requireExpectedPidBeforeVerify)
        {
            _pidReadyTcs.TrySetResult();
        }
        _machine = new OperatorHandshakeStateMachine(
            options.Token,
            support: options.Support,
            features: options.Features,
            platform: DoctorFindingPlatform.Windows,
            windowsSelf: options.WindowsSelfIdentity);
    }

    /// <summary>
    /// Create a fresh hardened operator named pipe with CSPRNG 128-bit nonce
    /// (unless overridden for testing), narrowed single-instance <c>D:P</c> SDDL,
    /// <c>FILE_FLAG_FIRST_PIPE_INSTANCE</c>, and <c>PIPE_REJECT_REMOTE_CLIENTS</c>.
    /// </summary>
    [SupportedOSPlatform("windows")]
    public static OperatorPipeServer CreateAndListen(OperatorPipeServerOptions options)
    {
        ArgumentNullException.ThrowIfNull(options);
        if (!OperatingSystem.IsWindows())
        {
            throw new PlatformNotSupportedException("OperatorPipeServer requires Windows.");
        }

        var sid = WindowsSecurityPrimitives.GetCurrentUserSid();
        var pipeName = options.PipeNameOverride
            ?? WindowsSecurityPrimitives.BuildHardenedPipeName(
                "operator",
                sid,
                OperatorHandshakeStateMachine.GenerateCsprngNonceHex());

        var sddl = WindowsSecurityPrimitives.BuildPipeOwnerAndDaclSddl(sid, singleInstance: true);
        using var sd = WindowsSecurityPrimitives.CreateSecurityDescriptorFromSddl(sddl);
        var sa = new WindowsSecurityPrimitives.NativeMethods.SECURITY_ATTRIBUTES
        {
            nLength = Marshal.SizeOf<WindowsSecurityPrimitives.NativeMethods.SECURITY_ATTRIBUTES>(),
            lpSecurityDescriptor = sd.DangerousGetHandle(),
            bInheritHandle = false,
        };

        var ptr = CreateNamedPipeW(
            pipeName,
            PipeAccessDuplex | FileFlagFirstPipeInstance | FileFlagOverlapped,
            PipeTypeByte | PipeReadmodeByte | PipeWait | PipeRejectRemoteClients,
            nMaxInstances: 1,
            nOutBufferSize: PipeBufferBytes,
            nInBufferSize: PipeBufferBytes,
            nDefaultTimeOut: 0,
            ref sa);

        if (ptr == InvalidHandleValue || ptr == IntPtr.Zero)
        {
            var err = Marshal.GetLastWin32Error();
            throw new IOException($"CreateNamedPipeW failed (err={err}).");
        }

        var safeHandle = new SafePipeHandle(ptr, ownsHandle: true);
        try
        {
            if (!WindowsSecurityPrimitives.VerifyKernelPipeDacl(safeHandle, sid, singleInstance: true))
            {
                throw new UnauthorizedAccessException("Operator pipe kernel DACL failed narrowed owner-only D:P validation.");
            }
            var kernelSddl = WindowsSecurityPrimitives.ReadHandleOwnerAndDaclSddl(
                safeHandle,
                WindowsSecurityPrimitives.NativeMethods.SeKernelObject);
            if (!WindowsSecurityPrimitives.ValidateUserOnlyPipeSddl(kernelSddl, sid, singleInstance: true))
            {
                throw new UnauthorizedAccessException("Operator pipe kernel SDDL failed narrowed owner-only D:P validation.");
            }

            // Wrap the pre-created hardened overlapped handle in NamedPipeServerStream for safe IOCP async I/O.
            var stream = new NamedPipeServerStream(PipeDirection.InOut, isAsync: true, isConnected: false, safeHandle);
            var server = new OperatorPipeServer(pipeName, sid, kernelSddl, stream, options);
            server.StartAcceptLoop();
            return server;
        }
        catch
        {
            safeHandle.Dispose();
            throw;
        }
    }

    /// <summary>
    /// Pin the supervised daemon's PID and exact <c>GetProcessTimes</c> creation timestamp
    /// from the newly launched child process handle, releasing peer verification.
    /// </summary>
    public void SetExpectedDaemonPid(uint daemonPid, ulong? daemonStartTime100ns = null)
    {
        if (daemonPid == 0)
        {
            throw new ArgumentOutOfRangeException(nameof(daemonPid), "Daemon PID must be positive.");
        }
        lock (_gate)
        {
            _expectedDaemonPid = daemonPid;
            _expectedDaemonStartTime100ns = daemonStartTime100ns;
        }
        _pidReadyTcs.TrySetResult();
    }

    public async Task AnswerAsync(string requestId, OperatorUIAnswer answer, CancellationToken ct = default)
    {
        IReadOnlyList<OperatorServerEffect> effects;
        CancellationTokenSource? connection;
        lock (_gate)
        {
            connection = _connection;
            effects = _machine.Answer(requestId, answer);
        }
        var shouldClose = await ExecuteEffectsAsync(effects, ct, connection: connection).ConfigureAwait(false);
        if (shouldClose)
        {
            EndConnection(connection);
        }
    }

    public bool DesktopListsOutOfSync
    {
        get
        {
            lock (_gate)
            {
                return _desktopListsOutOfSync || (Volatile.Read(ref _disposed) == 0 && _machine.DesktopListsOutOfSync);
            }
        }
    }

    /// <summary>
    /// Queue an updated <see cref="OperatorDesktopLists"/> payload to be sent automatically
    /// as soon as this server completes mutual authentication (<see cref="IsReady"/>).
    /// Marks <see cref="DesktopListsOutOfSync"/> true until the pipe write succeeds.
    /// </summary>
    public void QueuePendingDesktopLists(OperatorDesktopLists lists)
    {
        ArgumentNullException.ThrowIfNull(lists);
        lock (_gate)
        {
            _pendingDesktopLists = lists;
            _desktopListsOutOfSync = true;
        }
        DesktopListsOutOfSyncChanged?.Invoke(true);
    }

    public async Task<bool> SendDesktopListsAsync(OperatorDesktopLists lists, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(lists);
        byte[]? frameBytes = null;
        CancellationTokenSource? connection;
        lock (_gate)
        {
            connection = _connection;
            // Never clear DesktopListsOutOfSync before the pipe write actually succeeds!
            _pendingDesktopLists = lists;
            _desktopListsOutOfSync = true;

            if (Volatile.Read(ref _disposed) != 0 || _stream is null || !_machine.IsReady)
            {
                if (Volatile.Read(ref _disposed) == 0)
                {
                    _ = _machine.SendDesktopLists(lists);
                }
                goto NotifyOutOfSync;
            }
            var effects = _machine.SendDesktopLists(lists);
            foreach (var effect in effects)
            {
                if (effect.Kind == OperatorServerEffectKind.Send && effect.FrameBytes is { Length: > 0 })
                {
                    frameBytes = effect.FrameBytes;
                    break;
                }
            }
        }

        if (frameBytes is null)
        {
            goto NotifyOutOfSync;
        }

        var wrote = await WriteFrameSerializedAsync(frameBytes, ct, connection: connection).ConfigureAwait(false);
        if (!wrote)
        {
            EndConnection(connection);
            goto NotifyOutOfSync;
        }

        bool cleared;
        lock (_gate)
        {
            // Clear out-of-sync strictly AFTER write + flush succeeded and only if no newer list superseded it.
            if (ReferenceEquals(_pendingDesktopLists, lists))
            {
                _pendingDesktopLists = null;
                _desktopListsOutOfSync = false;
                cleared = true;
            }
            else
            {
                cleared = false;
            }
        }
        if (cleared)
        {
            DesktopListsOutOfSyncChanged?.Invoke(false);
        }
        return true;

    NotifyOutOfSync:
        DesktopListsOutOfSyncChanged?.Invoke(true);
        return false;
    }

    [SupportedOSPlatform("windows")]
    private void StartAcceptLoop()
    {
        _serveTask = Task.Run(() => ServeAcceptLoopAsync(_shutdownToken));
    }

    /// <summary>
    /// Resilient accept loop: keeps the single <c>FILE_FLAG_FIRST_PIPE_INSTANCE</c>
    /// handle alive across rejected pre-auth probes (wrong PID/SID, bad handshake,
    /// malformed frame, timeout) using <c>Disconnect()</c> plus a short rate-limit
    /// backoff so a same-user probe cannot DoS the operator channel before the real
    /// supervised daemon connects. Keeps listening after an authenticated session ends so the
    /// daemon can dial again. Exits when shutdown is signaled or the rejection budget trips.
    /// </summary>
    [SupportedOSPlatform("windows")]
    private async Task ServeAcceptLoopAsync(CancellationToken ct)
    {
        try
        {
            while (!ct.IsCancellationRequested)
            {
                NamedPipeServerStream? stream;
                lock (_gate)
                {
                    stream = _stream;
                }
                if (stream is null)
                {
                    return;
                }

                await stream.WaitForConnectionAsync(ct).ConfigureAwait(false);
                if (ct.IsCancellationRequested)
                {
                    return;
                }

                var authenticated = await HandleConnectedClientAsync(stream, ct).ConfigureAwait(false);
                if (ct.IsCancellationRequested)
                {
                    return;
                }

                // Enforce bounded sliding-window rejection budget: trip fail-closed if flooded.
                IReadOnlyList<OperatorServerEffect> leftover;
                bool attacked;
                lock (_gate)
                {
                    leftover = _machine.Disconnected();
                    attacked = !authenticated
                        && _rejectionBudget.RecordRejectionAndCheckExceeded(Environment.TickCount64);
                    if (attacked)
                    {
                        IsChannelAttacked = true;
                    }
                }
                await ExecuteEffectsAsync(leftover, CancellationToken.None).ConfigureAwait(false);
                if (attacked)
                {
                    ChannelAttacked?.Invoke(ChannelAttackedErrorCode);
                    ConnectionClosed?.Invoke(OperatorCloseReason.PeerRefused);
                    return;
                }

                // Disconnect this client while keeping the single-instance pipe handle pinned,
                // back off briefly, and keep listening.
                if (!DisconnectClientForReuse(stream))
                {
                    return;
                }

                await Task.Delay(RejectedConnectBackoffMs, ct).ConfigureAwait(false);
            }
        }
        catch (OperationCanceledException)
        {
            // Clean shutdown.
        }
        catch (Exception ex)
        {
            LastInternalError = ex.GetType().Name;
            IReadOnlyList<OperatorServerEffect> discEffects;
            lock (_gate)
            {
                discEffects = _machine.Disconnected();
            }
            await ExecuteEffectsAsync(discEffects, CancellationToken.None).ConfigureAwait(false);
        }
        finally
        {
            DisconnectAndClosePipe();
        }
    }

    /// <summary>
    /// Handle one connected client. Returns <c>true</c> if the client completed mutual
    /// authentication (reached <see cref="IsReady"/>) and later disconnected, or <c>false</c>
    /// if the connection was rejected before completing authentication so the server can
    /// continue listening for the legitimate supervised daemon.
    /// </summary>
    [SupportedOSPlatform("windows")]
    private async Task<bool> HandleConnectedClientAsync(NamedPipeServerStream stream, CancellationToken ct)
    {
        using var connection = CancellationTokenSource.CreateLinkedTokenSource(ct);
        lock (_gate)
        {
            _connection = connection;
        }
        try
        {
            return await ServeConnectedClientAsync(stream, connection.Token, ct).ConfigureAwait(false);
        }
        finally
        {
            lock (_gate)
            {
                _connection = null;
            }
        }
    }

    [SupportedOSPlatform("windows")]
    private async Task<bool> ServeConnectedClientAsync(
        NamedPipeServerStream stream,
        CancellationToken connectionToken,
        CancellationToken ct)
    {
        // Wait asynchronously (short bounded timeout) if caller is pinning the just-spawned daemon PID.
        if (_requireExpectedPidBeforeVerify && !_pidReadyTcs.Task.IsCompleted)
        {
            try
            {
                await _pidReadyTcs.Task
                    .WaitAsync(TimeSpan.FromMilliseconds(PrePidWaitTimeoutMs), ct)
                    .ConfigureAwait(false);
            }
            catch (TimeoutException)
            {
                PeerRejected?.Invoke("expected-daemon-pid-timeout");
                ConnectionClosed?.Invoke(OperatorCloseReason.PidMismatch);
                return false;
            }
            catch (OperationCanceledException)
            {
                return false;
            }
        }

        var rawHandle = stream.SafePipeHandle.DangerousGetHandle();
        if (!GetNamedPipeClientProcessId(rawHandle, out var clientPid) || clientPid == 0)
        {
            PeerRejected?.Invoke("client-pid-query-failed");
            ConnectionClosed?.Invoke(OperatorCloseReason.PeerRefused);
            return false;
        }

        uint? expectedPid;
        ulong? expectedStart;
        lock (_gate)
        {
            expectedPid = _expectedDaemonPid;
            expectedStart = _expectedDaemonStartTime100ns;
        }

        uint? RequeryClientPid() => GetNamedPipeClientProcessId(rawHandle, out var rePid) ? rePid : null;

        PeerVerificationResult peerCheck;
        if (expectedPid is { } daemonPid
            && daemonPid != clientPid
            && expectedStart is { } daemonStart
            && _supervisorJob is { } job)
        {
            peerCheck = WindowsSecurityPrimitives.VerifyPeerProcessSecurity(
                clientPid,
                requeryPid: RequeryClientPid,
                extraCheck: (relay, relayStart) =>
                    OperatorRelayPeerCheck.Verify(relay, relayStart, job, daemonPid, daemonStart));
        }
        else
        {
            peerCheck = WindowsSecurityPrimitives.VerifyPeerProcessSecurity(
                clientPid,
                expectedPid: expectedPid,
                expectedStartTime100ns: expectedStart,
                requeryPid: RequeryClientPid);
        }

        if (!peerCheck.Ok)
        {
            PeerRejected?.Invoke(peerCheck.ErrorCode ?? "peer-verification-failed");
            ConnectionClosed?.Invoke(
                string.Equals(peerCheck.ErrorCode, "peer-pid-mismatch", StringComparison.Ordinal)
                    || string.Equals(peerCheck.ErrorCode, "peer-start-time-mismatch", StringComparison.Ordinal)
                    ? OperatorCloseReason.PidMismatch
                    : OperatorCloseReason.PeerRefused);
            return false;
        }

        IReadOnlyList<OperatorServerEffect> connectEffects;
        lock (_gate)
        {
            var now = (ulong)Math.Max(0, Environment.TickCount64);
            // A verified relay speaks for the daemon, whose own PID is the one in the hello frame.
            connectEffects = _machine.Connect(
                nowMs: now,
                peerPid: checked((int)(expectedPid ?? clientPid)),
                expectedDaemonPid: expectedPid.HasValue ? checked((int)expectedPid.Value) : null);
        }

        if (await ExecuteEffectsAsync(connectEffects, ct).ConfigureAwait(false))
        {
            return false;
        }

        var reachedReady = await ReadLoopAsync(stream, connectionToken, ct).ConfigureAwait(false);
        return reachedReady;
    }

    private static bool DisconnectClientForReuse(NamedPipeServerStream stream)
    {
        try
        {
            // Also needed when the client left first: the stream is then broken, IsConnected is false,
            // and only Disconnect() lets it listen again.
            stream.Disconnect();
            return true;
        }
        catch
        {
            return false;
        }
    }

    [SupportedOSPlatform("windows")]
    private async Task<bool> ReadLoopAsync(Stream stream, CancellationToken connectionToken, CancellationToken ct)
    {
        var buffer = new byte[4096];
        var reachedReady = false;
        while (!connectionToken.IsCancellationRequested)
        {
            ulong? nextDeadline;
            lock (_gate)
            {
                if (_machine.IsReady)
                {
                    reachedReady = true;
                }
                if (!_machine.HasConnection)
                {
                    break;
                }
                nextDeadline = _machine.NextDeadlineMs;
            }

            using var readTimeoutCts = CancellationTokenSource.CreateLinkedTokenSource(connectionToken);
            if (nextDeadline.HasValue)
            {
                var now = (ulong)Math.Max(0, Environment.TickCount64);
                var waitMs = nextDeadline.Value > now ? nextDeadline.Value - now : 1;
                var clampedMs = (int)Math.Min(waitMs, 60_000);
                readTimeoutCts.CancelAfter(clampedMs);
            }

            int readCount;
            try
            {
                readCount = await stream.ReadAsync(buffer.AsMemory(0, buffer.Length), readTimeoutCts.Token).ConfigureAwait(false);
            }
            catch (OperationCanceledException) when (!ct.IsCancellationRequested)
            {
                if (connectionToken.IsCancellationRequested)
                {
                    break;
                }
                IReadOnlyList<OperatorServerEffect> tickEffects;
                lock (_gate)
                {
                    tickEffects = _machine.Tick((ulong)Math.Max(0, Environment.TickCount64));
                }
                if (await ExecuteEffectsAsync(tickEffects, ct).ConfigureAwait(false))
                {
                    break;
                }
                continue;
            }
            catch (IOException)
            {
                readCount = 0;
            }

            if (readCount == 0)
            {
                IReadOnlyList<OperatorServerEffect> discEffects;
                lock (_gate)
                {
                    discEffects = _machine.Disconnected();
                }
                await ExecuteEffectsAsync(discEffects, CancellationToken.None).ConfigureAwait(false);
                break;
            }

            IReadOnlyList<OperatorServerEffect> effects;
            lock (_gate)
            {
                effects = _machine.Received(
                    buffer.AsSpan(0, readCount),
                    (ulong)Math.Max(0, Environment.TickCount64));
                if (_machine.IsReady)
                {
                    reachedReady = true;
                }
            }
            if (await ExecuteEffectsAsync(effects, ct).ConfigureAwait(false))
            {
                break;
            }
        }
        return reachedReady;
    }

    private async Task<bool> ExecuteEffectsAsync(
        IReadOnlyList<OperatorServerEffect> effects,
        CancellationToken ct,
        bool allowDuringShutdown = false,
        CancellationTokenSource? connection = null)
    {
        var shouldClose = false;
        foreach (var effect in effects)
        {
            switch (effect.Kind)
            {
                case OperatorServerEffectKind.Send when effect.FrameBytes is { Length: > 0 }:
                {
                    var wrote = await WriteFrameSerializedAsync(effect.FrameBytes, ct, allowDuringShutdown, connection).ConfigureAwait(false);
                    if (!wrote)
                    {
                        shouldClose = true;
                    }
                    break;
                }
                case OperatorServerEffectKind.Present when effect.Request is not null:
                    RequestPresented?.Invoke(effect.Request);
                    break;
                case OperatorServerEffectKind.Dismiss when effect.DismissId is not null && effect.AbandonCause.HasValue:
                    RequestDismissed?.Invoke(effect.DismissId, effect.AbandonCause.Value);
                    break;
                case OperatorServerEffectKind.DesktopOpenNotice when effect.DesktopOpenNotice is not null:
                    DesktopOpenNoticeReceived?.Invoke(effect.DesktopOpenNotice);
                    break;
                case OperatorServerEffectKind.Event when effect.Event is not null:
                    if (effect.Event.Kind == OperatorServerEventKind.Ready)
                    {
                        OperatorDesktopLists? pending;
                        lock (_gate)
                        {
                            pending = _pendingDesktopLists;
                        }
                        if (pending is not null)
                        {
                            var sent = await SendDesktopListsAsync(pending, ct).ConfigureAwait(false);
                            if (!sent)
                            {
                                return true;
                            }
                        }
                        Ready?.Invoke();
                    }
                    else if (effect.Event.Kind == OperatorServerEventKind.Closed && effect.Event.CloseReason.HasValue)
                    {
                        ConnectionClosed?.Invoke(effect.Event.CloseReason.Value);
                    }
                    break;
                case OperatorServerEffectKind.Close:
                    shouldClose = true;
                    break;
            }
        }
        return shouldClose;
    }

    /// <summary>
    /// Serialize every pipe frame write behind a single async <see cref="SemaphoreSlim"/>
    /// with a strict bounded write timeout so a stalled daemon can never block
    /// <c>PersistenceFinished</c>, prompt answers, or subsequent pipe frames.
    /// </summary>
    private async Task<bool> WriteFrameSerializedAsync(
        byte[] frameBytes,
        CancellationToken ct,
        bool allowDuringShutdown = false,
        CancellationTokenSource? connection = null)
    {
        if (!allowDuringShutdown && Volatile.Read(ref _disposed) != 0)
        {
            return false;
        }

        CancellationTokenSource timeoutCts;
        try
        {
            timeoutCts = allowDuringShutdown || !_shutdownToken.CanBeCanceled
                ? CancellationTokenSource.CreateLinkedTokenSource(ct)
                : CancellationTokenSource.CreateLinkedTokenSource(ct, _shutdownToken);
        }
        catch (ObjectDisposedException)
        {
            return false;
        }
        using var timeoutScope = timeoutCts;
        timeoutScope.CancelAfter(_writeTimeout);
        var token = timeoutScope.Token;

        var acquired = false;
        try
        {
            await _writeLock.WaitAsync(token).ConfigureAwait(false);
            acquired = true;
        }
        catch (ObjectDisposedException)
        {
            return false;
        }
        catch (OperationCanceledException)
        {
            return false;
        }

        try
        {
            Stream? stream;
            lock (_gate)
            {
                // A frame meant for an earlier connection must not reach the next client.
                stream = connection is null || ReferenceEquals(connection, _connection) ? _stream : null;
            }
            if (stream is null)
            {
                return false;
            }
            await stream.WriteAsync(frameBytes.AsMemory(), token).ConfigureAwait(false);
            await stream.FlushAsync(token).ConfigureAwait(false);
            return true;
        }
        catch
        {
            return false;
        }
        finally
        {
            if (acquired)
            {
                try
                {
                    _writeLock.Release();
                }
                catch (ObjectDisposedException)
                {
                    // Ignore if disposed during teardown.
                }
            }
        }
    }

    /// <summary>End one client connection. The accept loop disconnects it and keeps listening.</summary>
    private static void EndConnection(CancellationTokenSource? connection)
    {
        try
        {
            connection?.Cancel();
        }
        catch (ObjectDisposedException)
        {
            // That connection has already ended.
        }
    }

    private void DisconnectAndClosePipe()
    {
        NamedPipeServerStream? stream;
        lock (_gate)
        {
            stream = _stream;
            _stream = null;
        }
        if (stream is null)
        {
            return;
        }
        try
        {
            if (stream.IsConnected)
            {
                stream.Disconnect();
            }
        }
        catch
        {
            // Ignore disconnect errors during teardown.
        }
        try
        {
            stream.Dispose();
        }
        catch
        {
            // Ignore disposal errors during teardown.
        }
    }

    public async ValueTask DisposeAsync()
    {
        if (Interlocked.Exchange(ref _disposed, 1) != 0)
        {
            return;
        }

        IReadOnlyList<OperatorServerEffect> shutdownEffects;
        lock (_gate)
        {
            shutdownEffects = _machine.Shutdown();
        }
        await ExecuteEffectsAsync(shutdownEffects, CancellationToken.None, allowDuringShutdown: true).ConfigureAwait(false);

        try
        {
            _cts.Cancel();
        }
        catch (ObjectDisposedException)
        {
            // Ignore if already disposed during teardown.
        }
        DisconnectAndClosePipe();
        if (_serveTask is not null)
        {
            try
            {
                await _serveTask.ConfigureAwait(false);
            }
            catch
            {
                // Ignore cancellation exceptions on shutdown.
            }
        }
        lock (_gate)
        {
            _machine.Dispose();
        }
        _cts.Dispose();
        // Intentionally do not dispose _writeLock: SemaphoreSlim allocates no OS wait handle
        // unless AvailableWaitHandle is accessed, and leaving it undisposed prevents
        // ObjectDisposedException/wait-handle races with concurrent writers during teardown.
    }

    public void Dispose()
    {
        if (Volatile.Read(ref _disposed) != 0)
        {
            return;
        }
        if (SynchronizationContext.Current is not null)
        {
            Task.Run(() => DisposeAsync().AsTask()).GetAwaiter().GetResult();
            return;
        }
        DisposeAsync().AsTask().GetAwaiter().GetResult();
    }

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr CreateNamedPipeW(
        string lpName,
        uint dwOpenMode,
        uint dwPipeMode,
        uint nMaxInstances,
        uint nOutBufferSize,
        uint nInBufferSize,
        uint nDefaultTimeOut,
        ref WindowsSecurityPrimitives.NativeMethods.SECURITY_ATTRIBUTES lpSecurityAttributes);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetNamedPipeClientProcessId(IntPtr Pipe, out uint ClientProcessId);
}
