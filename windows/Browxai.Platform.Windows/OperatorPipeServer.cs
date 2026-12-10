#nullable enable

using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using System.Security.Cryptography;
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
    string? PipeNameOverride = null);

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
///   and non-AppContainer checks) BEFORE reading any byte.
/// - Drives <see cref="OperatorHandshakeStateMachine"/> over bounded 64 KiB JSON lines
///   with CSPRNG nonces, constant-time verify-before-reply, and 5,000 ms handshake timeout.
/// </summary>
public sealed class OperatorPipeServer : IAsyncDisposable, IDisposable
{
    private const uint PipeAccessDuplex = 0x00000003;
    private const uint FileFlagFirstPipeInstance = 0x00080000;
    private const uint FileFlagOverlapped = 0x40000000;
    private const uint PipeTypeByte = 0x00000000;
    private const uint PipeReadmodeByte = 0x00000000;
    private const uint PipeWait = 0x00000000;
    private const uint PipeRejectRemoteClients = 0x00000008;
    private const uint PipeBufferBytes = 64 * 1024;
    private const int ErrorIoPending = 997;
    private const int ErrorPipeConnected = 535;
    private const int ErrorNoData = 232;
    private const uint WaitObject0 = 0;
    private const uint Infinite = 0xFFFFFFFF;
    private static readonly IntPtr InvalidHandleValue = new(-1);

    private readonly OperatorHandshakeStateMachine _machine;
    private readonly object _gate = new();
    private readonly CancellationTokenSource _cts = new();
    private readonly ManualResetEventSlim _pidReady = new(false);
    private readonly bool _requireExpectedPidBeforeVerify;

    private SafePipeHandle? _pipeHandle;
    private NamedPipeServerStream? _stream;
    private Task? _serveTask;
    private uint? _expectedDaemonPid;
    private ulong? _expectedDaemonStartTime100ns;
    private bool _disposed;

    public string PipeName { get; }
    public string OwnerSid { get; }
    public string VerifiedKernelSddl { get; }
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

    private OperatorPipeServer(
        string pipeName,
        string ownerSid,
        string verifiedKernelSddl,
        SafePipeHandle pipeHandle,
        OperatorPipeServerOptions options)
    {
        PipeName = pipeName;
        OwnerSid = ownerSid;
        VerifiedKernelSddl = verifiedKernelSddl;
        _pipeHandle = pipeHandle;
        _expectedDaemonPid = options.ExpectedDaemonPid;
        _expectedDaemonStartTime100ns = options.ExpectedDaemonStartTime100ns;
        _requireExpectedPidBeforeVerify = options.RequireExpectedDaemonPidBeforeVerify;
        if (_expectedDaemonPid.HasValue || !_requireExpectedPidBeforeVerify)
        {
            _pidReady.Set();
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
            var kernelSddl = WindowsSecurityPrimitives.ReadHandleOwnerAndDaclSddl(
                safeHandle,
                WindowsSecurityPrimitives.NativeMethods.SeKernelObject);
            if (!WindowsSecurityPrimitives.ValidateUserOnlyPipeSddl(kernelSddl, sid, singleInstance: true))
            {
                throw new UnauthorizedAccessException("Operator pipe kernel SDDL failed narrowed owner-only D:P validation.");
            }

            var server = new OperatorPipeServer(pipeName, sid, kernelSddl, safeHandle, options);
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
    /// Pin the supervised daemon's PID (and optional creation timestamp) right after
    /// spawning the child daemon, releasing peer verification with zero race window.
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
        _pidReady.Set();
    }

    public async Task AnswerAsync(string requestId, OperatorUIAnswer answer, CancellationToken ct = default)
    {
        IReadOnlyList<OperatorServerEffect> effects;
        lock (_gate)
        {
            effects = _machine.Answer(requestId, answer);
        }
        await ExecuteEffectsAsync(effects, ct).ConfigureAwait(false);
    }

    public async Task SendDesktopListsAsync(OperatorDesktopLists lists, CancellationToken ct = default)
    {
        IReadOnlyList<OperatorServerEffect> effects;
        lock (_gate)
        {
            effects = _machine.SendDesktopLists(lists);
        }
        await ExecuteEffectsAsync(effects, ct).ConfigureAwait(false);
    }

    [SupportedOSPlatform("windows")]
    private void StartAcceptLoop()
    {
        _serveTask = Task.Run(() => ServeSingleConnectionAsync(_cts.Token));
    }

    [SupportedOSPlatform("windows")]
    private async Task ServeSingleConnectionAsync(CancellationToken ct)
    {
        var pipeHandle = _pipeHandle;
        if (pipeHandle is null || pipeHandle.IsInvalid || pipeHandle.IsClosed)
        {
            return;
        }

        try
        {
            var accepted = await WaitForClientConnectOverlappedAsync(pipeHandle, ct).ConfigureAwait(false);
            if (!accepted || ct.IsCancellationRequested)
            {
                return;
            }

            // Wait briefly if caller is pinning the just-spawned daemon PID before verifying peer.
            if (_requireExpectedPidBeforeVerify && !_pidReady.IsSet)
            {
                try
                {
                    _pidReady.Wait(TimeSpan.FromMilliseconds(OperatorHandshakeStateMachine.HandshakeTimeoutMs), ct);
                }
                catch (OperationCanceledException)
                {
                    DisconnectAndClosePipe();
                    return;
                }
                if (!_pidReady.IsSet)
                {
                    PeerRejected?.Invoke("expected-daemon-pid-timeout");
                    ConnectionClosed?.Invoke(OperatorCloseReason.PidMismatch);
                    DisconnectAndClosePipe();
                    return;
                }
            }

            if (!GetNamedPipeClientProcessId(pipeHandle.DangerousGetHandle(), out var clientPid) || clientPid == 0)
            {
                PeerRejected?.Invoke("client-pid-query-failed");
                ConnectionClosed?.Invoke(OperatorCloseReason.PeerRefused);
                DisconnectAndClosePipe();
                return;
            }

            uint? expectedPid;
            ulong? expectedStart;
            lock (_gate)
            {
                expectedPid = _expectedDaemonPid;
                expectedStart = _expectedDaemonStartTime100ns;
            }

            var peerCheck = WindowsSecurityPrimitives.VerifyPeerProcessSecurity(
                clientPid,
                expectedPid: expectedPid,
                expectedStartTime100ns: expectedStart,
                requeryPid: () => GetNamedPipeClientProcessId(pipeHandle.DangerousGetHandle(), out var rePid) ? rePid : null);

            if (!peerCheck.Ok)
            {
                PeerRejected?.Invoke(peerCheck.ErrorCode ?? "peer-verification-failed");
                ConnectionClosed?.Invoke(
                    string.Equals(peerCheck.ErrorCode, "peer-pid-mismatch", StringComparison.Ordinal)
                        ? OperatorCloseReason.PidMismatch
                        : OperatorCloseReason.PeerRefused);
                DisconnectAndClosePipe();
                return;
            }

            IReadOnlyList<OperatorServerEffect> connectEffects;
            lock (_gate)
            {
                var now = (ulong)Math.Max(0, Environment.TickCount64);
                connectEffects = _machine.Connect(
                    nowMs: now,
                    peerPid: checked((int)clientPid),
                    expectedDaemonPid: expectedPid.HasValue ? checked((int)expectedPid.Value) : null);
            }

            var stream = new NamedPipeServerStream(PipeDirection.InOut, isAsync: true, isConnected: true, pipeHandle);
            lock (_gate)
            {
                _stream = stream;
            }

            if (await ExecuteEffectsAsync(connectEffects, ct).ConfigureAwait(false))
            {
                DisconnectAndClosePipe();
                return;
            }

            await ReadLoopAsync(stream, ct).ConfigureAwait(false);
        }
        catch (OperationCanceledException)
        {
            // Clean shutdown.
        }
        catch
        {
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

    [SupportedOSPlatform("windows")]
    private async Task ReadLoopAsync(Stream stream, CancellationToken ct)
    {
        var buffer = new byte[4096];
        while (!ct.IsCancellationRequested)
        {
            ulong? nextDeadline;
            lock (_gate)
            {
                if (!_machine.HasConnection)
                {
                    break;
                }
                nextDeadline = _machine.NextDeadlineMs;
            }

            using var readTimeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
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
            }
            if (await ExecuteEffectsAsync(effects, ct).ConfigureAwait(false))
            {
                break;
            }
        }
    }

    private async Task<bool> ExecuteEffectsAsync(IReadOnlyList<OperatorServerEffect> effects, CancellationToken ct)
    {
        var shouldClose = false;
        foreach (var effect in effects)
        {
            switch (effect.Kind)
            {
                case OperatorServerEffectKind.Send when effect.FrameBytes is { Length: > 0 }:
                {
                    Stream? stream;
                    lock (_gate)
                    {
                        stream = _stream;
                    }
                    if (stream is not null)
                    {
                        try
                        {
                            await stream.WriteAsync(effect.FrameBytes.AsMemory(), ct).ConfigureAwait(false);
                            await stream.FlushAsync(ct).ConfigureAwait(false);
                        }
                        catch
                        {
                            shouldClose = true;
                        }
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

    [SupportedOSPlatform("windows")]
    private static Task<bool> WaitForClientConnectOverlappedAsync(SafeHandle pipeHandle, CancellationToken ct)
    {
        return Task.Run(() =>
        {
            using var ioEvent = new ManualResetEvent(false);
            using var cancelEvent = new ManualResetEvent(false);
            using var reg = ct.Register(() =>
            {
                try
                {
                    cancelEvent.Set();
                }
                catch (ObjectDisposedException)
                {
                    // Event already disposed on exit.
                }
            });

            var ov = new NativeOverlapped
            {
                EventHandle = ioEvent.SafeWaitHandle.DangerousGetHandle(),
            };

            if (ConnectNamedPipe(pipeHandle.DangerousGetHandle(), ref ov))
            {
                return true;
            }
            var err = Marshal.GetLastWin32Error();
            if (err == ErrorPipeConnected)
            {
                return true;
            }
            if (err == ErrorNoData)
            {
                return false;
            }
            if (err != ErrorIoPending)
            {
                return false;
            }

            var handles = new[]
            {
                ioEvent.SafeWaitHandle.DangerousGetHandle(),
                cancelEvent.SafeWaitHandle.DangerousGetHandle(),
            };
            var wait = WaitForMultipleObjects((uint)handles.Length, handles, bWaitAll: false, Infinite);
            if (wait == WaitObject0)
            {
                return GetOverlappedResult(pipeHandle.DangerousGetHandle(), ref ov, out _, bWait: true);
            }

            _ = CancelIoEx(pipeHandle.DangerousGetHandle(), ref ov);
            _ = GetOverlappedResult(pipeHandle.DangerousGetHandle(), ref ov, out _, bWait: true);
            return false;
        });
    }

    private void DisconnectAndClosePipe()
    {
        NamedPipeServerStream? stream;
        SafePipeHandle? handle;
        lock (_gate)
        {
            stream = _stream;
            _stream = null;
            handle = _pipeHandle;
            _pipeHandle = null;
        }

        if (handle is not null && !handle.IsInvalid && !handle.IsClosed && OperatingSystem.IsWindows())
        {
            _ = DisconnectNamedPipe(handle.DangerousGetHandle());
        }
        try
        {
            stream?.Dispose();
        }
        catch
        {
            // Ignore errors during teardown.
        }
        try
        {
            handle?.Dispose();
        }
        catch
        {
            // Ignore errors during teardown.
        }
    }

    public async ValueTask DisposeAsync()
    {
        if (_disposed)
        {
            return;
        }
        _disposed = true;

        IReadOnlyList<OperatorServerEffect> shutdownEffects;
        lock (_gate)
        {
            shutdownEffects = _machine.Shutdown();
        }
        await ExecuteEffectsAsync(shutdownEffects, CancellationToken.None).ConfigureAwait(false);

        _cts.Cancel();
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
        _pidReady.Dispose();
        _cts.Dispose();
    }

    public void Dispose()
    {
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
    private static extern bool ConnectNamedPipe(IntPtr hNamedPipe, ref NativeOverlapped lpOverlapped);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool DisconnectNamedPipe(IntPtr hNamedPipe);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetNamedPipeClientProcessId(IntPtr Pipe, out uint ClientProcessId);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetOverlappedResult(
        IntPtr hFile,
        ref NativeOverlapped lpOverlapped,
        out uint lpNumberOfBytesTransferred,
        [MarshalAs(UnmanagedType.Bool)] bool bWait);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CancelIoEx(IntPtr hFile, ref NativeOverlapped lpOverlapped);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForMultipleObjects(
        uint nCount,
        IntPtr[] lpHandles,
        [MarshalAs(UnmanagedType.Bool)] bool bWaitAll,
        uint dwMilliseconds);
}
