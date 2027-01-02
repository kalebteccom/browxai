#nullable enable

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using Browxai.Core;
using Microsoft.Win32.SafeHandles;

namespace Browxai.Platform.Windows;

/// <summary>
/// Handle to a supervised child process launched inside a Job Object.
/// </summary>
public interface ISupervisedProcess : IDisposable
{
    int Pid { get; }
    ulong? CreationTime100ns { get; }
    bool HasExited { get; }
    int? ExitCode { get; }
    event Action<int>? Exited;
    void Terminate();
}

/// <summary>
/// Injectable process-launch seam for <see cref="DaemonSupervisor"/> so pure unit
/// tests can verify env scrubbing, handoff, Job Object assignment, token clearing,
/// effective record emission, and G13 Stop control across all platforms.
/// </summary>
public interface IDaemonProcessLauncher
{
    ISupervisedProcess LaunchProcess(
        string executablePath,
        IReadOnlyList<string> arguments,
        IReadOnlyDictionary<string, string> environment,
        string? workingDirectory,
        JobObjectHandle? jobObject);
}

public sealed record DaemonSupervisorConfig(
    string NodeExecutablePath,
    string CliEntryScriptPath,
    string HelperSourceBinaryPath,
    HelperBinaryPin? HelperPin,
    string StateDirectory,
    string AppVersion = "0.0.0",
    string? NodeVersion = null,
    IReadOnlyDictionary<string, string>? InheritedEnvironment = null,
    WindowsRuntimeSelfIdentity? WindowsSelfIdentity = null,
    bool EnableOperatorPipe = true);

public sealed record DaemonLaunchOutcome(
    bool Ok,
    DaemonRuntimeState RuntimeState,
    string? DaemonPipeName = null,
    string? OperatorPipeName = null,
    DaemonEffectiveRecord? EffectiveRecord = null,
    DaemonSettingsHandoff? Handoff = null,
    IReadOnlyList<string>? HandoffLogs = null,
    string? ErrorCode = null,
    string? SanitizedUserMessage = null)
{
    public DaemonStartResult Result => Ok
        ? DaemonStartResult.Started
        : string.Equals(ErrorCode, DaemonSupervisor.StartCancelledCode, StringComparison.Ordinal)
            ? DaemonStartResult.Cancelled
            : DaemonStartResult.Failed;
}

public sealed record HelperStopOutcome(
    bool Stopped,
    DesktopHelperRuntimeState HelperState,
    string ReasonCode);

/// <summary>
/// Windows daemon lifecycle supervisor (RFC 0028 sections 4.3, 4.4, 5.3, 7.3;
/// RFC 0016 G13; S6-S10, S12, S13, S16):
/// 1. Verifies &amp; stages <c>browxai-desktop-helper.exe</c> via <see cref="HelperBinaryVerifier"/>
///    (failing closed on null/mismatched SHA-256 pin or reparse points).
/// 2. Reads <c>%LOCALAPPDATA%\Browxai\daemon-settings.json</c> (bounded 8 MiB, no-reparse,
///    owner-only <c>D:P</c> ACL) and verifies the TPM/CNG seal store strictly via the
///    staged helper's narrow fixed <c>seal-read</c> command (<see cref="HelperSealClient"/>).
/// 3. Computes scrubbed child environment via <see cref="DaemonEnvHandoffModel.ScrubWindowsChildEnv"/>
///    and <see cref="DaemonEnvHandoffModel.ApplyHandoff"/>, preserving <c>BROWX_DESKTOP_PERMABAN</c>,
///    <c>BROWX_CAPABILITIES</c>, and <c>BROWX_CONFIG_READONLY</c> (H5), while stripping
///    <c>NODE_OPTIONS</c>, <c>NODE_EXTRA_CA_CERTS</c>, <c>NODE_TLS_REJECT_UNAUTHORIZED</c>,
///    <c>NODE_PATH</c>, <c>NODE_REPL_EXTERNAL_MODULE</c>, <c>NODE_DEBUG*</c>,
///    inherited <c>BROWX_OPERATOR_*</c>, <c>BROWX_DESKTOP_APPS_SOURCE</c>,
///    and <c>BROWX_DESKTOP_APPS_TEAMS</c>.
/// 4. Mints per-start CSPRNG nonces for <c>\\.\pipe\browxai-daemon-&lt;sid-hash&gt;-&lt;nonce&gt;</c>
///    and <c>\\.\pipe\browxai-operator-&lt;sid-hash&gt;-&lt;nonce&gt;</c> plus a fresh 256-bit
///    <c>BROWX_OPERATOR_TOKEN</c>.
///    Secret handoff note (S16, RFC 0028 sections 5.3 &amp; 7.3): <c>BROWX_OPERATOR_TOKEN</c> is handed
///    to the child daemon via its process environment (never on the command line, never written to
///    disk, never logged; cleared from the launcher's transient env dictionary and native Unicode
///    environment block immediately after spawn, and stripped on startup by Node's
///    <c>takeOperatorEnv()</c>). Same-user PEB inspection remains a documented Windows residual
///    in <c>docs/threat-model.md</c> until an inherited-handle handoff lands in the daemon.
/// 5. Spawns Node on Windows with <c>CreateProcessW(CREATE_SUSPENDED | CREATE_NO_WINDOW)</c>,
///    assigns it to a <see cref="JobObjectHandle"/> (<c>JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE</c>)
///    and captures its exact <c>GetProcessTimes</c> creation timestamp BEFORE calling
///    <c>ResumeThread</c>, pins <c>(pid, creationTime100ns)</c> on <see cref="OperatorPipeServer"/>,
///    writes <c>daemon-effective.json</c> with RFC 0023 S6 redaction and <c>sealKeyStrength</c>,
///    and exposes G13 desktop-helper Stop.
/// </summary>
public sealed class DaemonSupervisor : IAsyncDisposable, IDisposable
{
    public const string SocketEnvKey = "BROWX_SOCKET";
    public const string ConfigReadOnlyEnvKey = "BROWX_CONFIG_READONLY";
    public const string DesktopHelperPipeEnvKey = "BROWX_DESKTOP_HELPER_PIPE";
    public const string DesktopStoppedByOperatorCode = "desktop-stopped-by-operator";
    /// <summary>A stop was requested while the daemon was still starting. Nothing was launched.</summary>
    public const string StartCancelledCode = "daemon-start-cancelled";
    public const string DesktopHelperNotAttachedCode = "desktop-helper-not-attached";
    public const string DesktopHelperStopFailedCode = "desktop-helper-stop-failed";

    private const int MaxHelperStopRounds = 3;
    private static readonly TimeSpan HelperPollInterval = TimeSpan.FromSeconds(2);
    private static readonly TimeSpan HelperReleaseWait = TimeSpan.FromMilliseconds(500);
    private static readonly TimeSpan HelperTerminateWait = TimeSpan.FromMilliseconds(500);

    private static readonly HashSet<string> ExtraAllowedInheritedForHandoff = BuildAllowedInheritedEnvKeys();

    private static readonly HashSet<string> DangerousNodeEnvKeys = new(StringComparer.OrdinalIgnoreCase)
    {
        "NODE_OPTIONS",
        "NODE_EXTRA_CA_CERTS",
        "NODE_TLS_REJECT_UNAUTHORIZED",
        "NODE_PATH",
        "NODE_REPL_EXTERNAL_MODULE",
    };

    private readonly DaemonSupervisorConfig _config;
    private readonly WindowsRuntimeSelfIdentity? _effectiveWindowsSelf;
    private readonly IDaemonProcessLauncher _launcher;
    private readonly IHelperSealProcessRunner? _sealRunnerOverride;
    private readonly IWindowsPathResolver _pathResolver;
    private readonly Func<string> _getUserSid;
    private readonly Action<string, byte[], string> _writePrivateFile;
    private readonly Func<string, string, (DaemonSettingsState State, string? LastWriteIso)> _readSettingsFile;
    private readonly AppStrings _strings;
    private readonly SemaphoreSlim _lifecycleLock = new(1, 1);
    private readonly CancellationTokenSource _disposeCts = new();
    private CancellationTokenSource _startsBeforeNextStop = new();

    private StagedHelperBinary? _stagedHelper;
    private JobObjectHandle? _jobObject;
    private OperatorPipeServer? _operatorServer;
    private ISupervisedProcess? _daemonProcess;

    // Guards the helper fields below. HelperStateChanged is raised under it so updates keep their order.
    private readonly object _helperGate = new();
    private readonly IDesktopHelperJobScanner _helperScanner;
    private readonly List<IDesktopHelperJobProcess> _trackedHelpers = [];
    private HelperWatch? _helperWatch;
    private ISupervisedProcess? _desktopHelperProcess;
    private string? _desktopHelperVersion;

    private int _disposed;

    public DaemonRuntimeState DaemonState { get; private set; } = DaemonRuntimeState.Stopped;
    public DesktopHelperRuntimeState HelperState { get; private set; } = DesktopHelperRuntimeState.Off;
    public bool IsConfigReadOnly { get; }
    public OperatorPipeServer? OperatorServer => _operatorServer;
    public string? ActiveDaemonPipeName { get; private set; }
    public string? ActiveOperatorPipeName { get; private set; }
    public SealStoreHealthState LastSealStoreHealth { get; private set; } = SealStoreHealthState.MissingOrUnreadableFailClosed;
    public IReadOnlyList<string> LastEnforcedPermaban { get; private set; } = [];

    public event Action<DaemonRuntimeState>? DaemonStateChanged;

    /// <summary>Raised on a background thread while an internal lock is held, so handlers must not block.</summary>
    public event Action<DesktopHelperRuntimeState>? HelperStateChanged;

    public DaemonSupervisor(
        DaemonSupervisorConfig config,
        IDaemonProcessLauncher? launcher = null,
        IHelperSealProcessRunner? sealRunnerOverride = null,
        IWindowsPathResolver? pathResolver = null,
        Func<string>? getUserSid = null,
        Action<string, byte[], string>? writePrivateFile = null,
        Func<string, string, (DaemonSettingsState State, string? LastWriteIso)>? readSettingsFile = null,
        AppStrings? strings = null,
        IDesktopHelperJobScanner? helperScanner = null)
    {
        ArgumentNullException.ThrowIfNull(config);
        _config = config;
        _effectiveWindowsSelf = config.WindowsSelfIdentity ?? ResolveDefaultWindowsSelfIdentity();
        _launcher = launcher ?? DefaultDaemonProcessLauncher.Instance;
        _sealRunnerOverride = sealRunnerOverride;
        _pathResolver = pathResolver ?? WindowsPathResolver.Default;
        _getUserSid = getUserSid ?? DefaultGetUserSid;
        _writePrivateFile = writePrivateFile ?? DefaultWritePrivateFile;
        _readSettingsFile = readSettingsFile ?? ((p, sid) => ReadSettingsFileWithPlatform(p, sid, _effectiveWindowsSelf));
        _strings = strings ?? AppStrings.EnglishFallback;
        _helperScanner = helperScanner ?? DesktopHelperJobScanner.Instance;

        var inherited = ResolveInheritedEnvironment();
        IsConfigReadOnly = inherited.TryGetValue(ConfigReadOnlyEnvKey, out var ro) && !string.IsNullOrWhiteSpace(ro);
    }

    /// <summary>
    /// Prepare and launch the managed daemon, returning a complete structured outcome
    /// (including <see cref="DaemonEffectiveRecord"/> and sanitized user-facing error text).
    /// </summary>
    public async Task<DaemonLaunchOutcome> StartDaemonAsync(CancellationToken ct = default)
    {
        ThrowIfDisposed();
        var stopRequested = Volatile.Read(ref _startsBeforeNextStop).Token;
        using var startCts = CancellationTokenSource.CreateLinkedTokenSource(ct, _disposeCts.Token, stopRequested);
        try
        {
            await _lifecycleLock.WaitAsync(startCts.Token).ConfigureAwait(false);
            try
            {
                ThrowIfDisposed();
                return await StartDaemonCoreAsync(startCts.Token).ConfigureAwait(false);
            }
            finally
            {
                _lifecycleLock.Release();
            }
        }
        catch (OperationCanceledException) when (stopRequested.IsCancellationRequested
            && !ct.IsCancellationRequested
            && !_disposeCts.IsCancellationRequested)
        {
            return new DaemonLaunchOutcome(
                Ok: false,
                RuntimeState: DaemonState,
                ErrorCode: StartCancelledCode,
                SanitizedUserMessage: HostStringRenderer.FormatInvalidSettingsProposal(_strings, StartCancelledCode));
        }
    }

    private async Task<DaemonLaunchOutcome> StartDaemonCoreAsync(CancellationToken ct)
    {
        if (_daemonProcess is not null && !_daemonProcess.HasExited)
        {
            return new DaemonLaunchOutcome(true, DaemonState, ActiveDaemonPipeName, ActiveOperatorPipeName);
        }

        // Security item 2: reset seal health fail-closed BEFORE any early return so a failed
        // restart can never retain a stale HealthyCngKsp value from a previous launch.
        LastSealStoreHealth = SealStoreHealthState.MissingOrUnreadableFailClosed;

        // 1. Verify and stage digest-pinned helper binary (S7, S13).
        var helperVerify = HelperBinaryVerifier.VerifyAndStage(
            _config.HelperSourceBinaryPath,
            _config.HelperPin,
            pathResolver: _pathResolver);
        if (!helperVerify.Ok || helperVerify.Staged is null)
        {
            var errCode = helperVerify.ErrorCode ?? "helper-verification-failed";
            var msg = HostStringRenderer.FormatInvalidSettingsProposal(_strings, errCode);
            UpdateDaemonState(DaemonRuntimeState.Error(errCode));
            return new DaemonLaunchOutcome(false, DaemonState, ErrorCode: errCode, SanitizedUserMessage: msg);
        }

        _stagedHelper?.Dispose();
        _stagedHelper = helperVerify.Staged;

        var userSid = _getUserSid();
        if (!WindowsSecurityPrimitives.IsValidSid(userSid))
        {
            const string errCode = "invalid-user-sid";
            UpdateDaemonState(DaemonRuntimeState.Error(errCode));
            return new DaemonLaunchOutcome(
                false,
                DaemonState,
                ErrorCode: errCode,
                SanitizedUserMessage: HostStringRenderer.FormatInvalidSettingsProposal(_strings, errCode));
        }

        // 2. Read daemon-settings.json safely + verify seal store exclusively via staged helper (S7).
        var settingsPath = Path.Combine(_config.StateDirectory, "daemon-settings.json");
        var (settingsState, settingsLastWriteIso) = _readSettingsFile(settingsPath, userSid);

        var inheritedEnv = ResolveInheritedEnvironment();
        var sealClient = new HelperSealClient(_stagedHelper, _sealRunnerOverride, inheritedEnv);
        var sealOutcome = await sealClient.ReadSealAsync(ct).ConfigureAwait(false);
        HelperSealStatusOutcome? sealStatus = null;
        if (sealOutcome.StoreRead.Kind == SealKeyStoreReadKind.Missing)
        {
            try
            {
                sealStatus = await sealClient.GetStatusAsync(ct).ConfigureAwait(false);
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested)
            {
                throw;
            }
            catch
            {
                sealStatus = null;
            }
        }
        LastSealStoreHealth = DaemonSettingsWriter.ClassifySealStoreHealth(sealOutcome, sealStatus);
        LastEnforcedPermaban = sealOutcome.EnforcedPermaban;

        // 3. Evaluate handoff & build scrubbed child environment (S8, S10).
        var handoff = DaemonEnvHandoffModel.BuildHandoff(
            settingsState,
            sealOutcome.StoreRead,
            platform: DoctorFindingPlatform.Windows,
            windowsSelf: _effectiveWindowsSelf);
        // Zero any unwrapped seal key bytes immediately after BuildHandoff finishes verifying the seal!
        if (sealOutcome.StoreRead.Record is { Key: { } unwrappedKey })
        {
            System.Security.Cryptography.CryptographicOperations.ZeroMemory(unwrappedKey);
        }

        var scrubbedBase = DaemonEnvHandoffModel.ScrubWindowsChildEnv(inheritedEnv, ExtraAllowedInheritedForHandoff);
        var finalEnv = DaemonEnvHandoffModel.ApplyHandoff(handoff, scrubbedBase, includeSignerTeams: false);
        StripDangerousNodeEnv(finalEnv);

        // Enforce in-memory union of verified + unverified mirrored bans (fail closed) even when
        // the seal store read failed and returned Unreadable; unverified bans are never written back.
        if (sealOutcome.EnforcedPermaban.Count > 0)
        {
            var existingBans = finalEnv.TryGetValue(DaemonEnvHandoffModel.DesktopPermabanEnvKey, out var rawBans)
                ? DaemonEnvHandoffModel.SplitEnvDesktopList(rawBans)
                : [];
            var mergedBans = DaemonEnvHandoffModel.UnionDesktopLists(existingBans, sealOutcome.EnforcedPermaban);
            if (mergedBans.Count > 0)
            {
                finalEnv[DaemonEnvHandoffModel.DesktopPermabanEnvKey] = string.Join(",", mergedBans);
            }
        }

        // Hard line H5: preserve inherited BROWX_CONFIG_READONLY strictly (never clearable by app).
        if (IsConfigReadOnly && inheritedEnv.TryGetValue(ConfigReadOnlyEnvKey, out var roVal))
        {
            finalEnv[ConfigReadOnlyEnvKey] = roVal;
        }

        // 4. Mint fresh per-start CSPRNG nonces and 256-bit BROWX_OPERATOR_TOKEN (S13, S16).
        var daemonNonce = OperatorHandshakeStateMachine.GenerateCsprngNonceHex();
        var operatorNonce = OperatorHandshakeStateMachine.GenerateCsprngNonceHex();
        var daemonPipe = WindowsSecurityPrimitives.BuildHardenedPipeName("daemon", userSid, daemonNonce);
        var operatorPipe = WindowsSecurityPrimitives.BuildHardenedPipeName("operator", userSid, operatorNonce);
        var operatorToken = OperatorHandshakeStateMachine.GenerateCsprngTokenHex();

        finalEnv[SocketEnvKey] = daemonPipe;
        finalEnv[DaemonEnvHandoffModel.OperatorSocketEnvKey] = operatorPipe;
        finalEnv[DaemonEnvHandoffModel.OperatorTokenEnvKey] = operatorToken;
        EnsureOperatorChannelCapability(finalEnv);

        var handoffLogs = DaemonEnvHandoffModel.HandoffLogLines(handoff, "%LOCALAPPDATA%\\Browxai\\daemon-settings.json");

        try
        {
            // 5. Create Job Object (KILL_ON_JOB_CLOSE) on Windows and start OperatorPipeServer (S12, S13).
            if (OperatingSystem.IsWindows())
            {
                _jobObject?.Dispose();
                _jobObject = JobObjectHandle.CreateKillOnClose();

                if (_config.EnableOperatorPipe)
                {
                    if (_operatorServer is not null)
                    {
                        await _operatorServer.DisposeAsync().ConfigureAwait(false);
                    }
                    _operatorServer = OperatorPipeServer.CreateAndListen(new OperatorPipeServerOptions(
                        Token: operatorToken,
                        RequireExpectedDaemonPidBeforeVerify: true,
                        WindowsSelfIdentity: _effectiveWindowsSelf,
                        PipeNameOverride: operatorPipe,
                        SupervisorJob: _jobObject));
                }
            }

            // 6. Launch bundled Node daemon with scrubbed env inside Job Object (zero elevation, CreateNoWindow).
            IReadOnlyList<string> args =
            [
                _config.CliEntryScriptPath,
                "serve",
                "--socket",
                daemonPipe,
            ];

            ISupervisedProcess proc;
            try
            {
                proc = _launcher.LaunchProcess(
                    _config.NodeExecutablePath,
                    args,
                    finalEnv,
                    workingDirectory: null,
                    jobObject: _jobObject);
            }
            finally
            {
                // Clear operator token from the launcher's transient env dictionary immediately after spawn (S16).
                finalEnv.Remove(DaemonEnvHandoffModel.OperatorTokenEnvKey);
            }

            _daemonProcess = proc;
            ActiveDaemonPipeName = daemonPipe;
            ActiveOperatorPipeName = operatorPipe;

            if (_operatorServer is not null && proc.Pid > 0)
            {
                // Pin both daemon PID and exact GetProcessTimes creation timestamp captured before ResumeThread.
                _operatorServer.SetExpectedDaemonPid(checked((uint)proc.Pid), proc.CreationTime100ns);
            }

            proc.Exited += OnDaemonProcessExited;
            proc.Exited += _ => EndHelperWatch(proc);
            StartHelperWatch(proc);

            // 7. Build and atomically write daemon-effective.json with RFC 0023 S6 redaction, sealKeyStrength & sealKeyAclPosture (S9).
            var effectiveRecord = DaemonEffectiveRecordModel.Build(
                handoff: handoff,
                inheritedEnvironment: inheritedEnv,
                finalEnvironment: finalEnv,
                operatorChannelAdded: true,
                socketFromInheritedEnv: false,
                settingsFilePath: DaemonEffectiveRecordModel.WindowsDefaultSettingsDisplayPath,
                settingsFileLastWrite: settingsLastWriteIso,
                sealKeyStrength: sealOutcome.Strength,
                daemonPid: proc.Pid > 0 ? proc.Pid : null,
                sealKeyAclPosture: string.Equals(sealOutcome.KeyAclPosture, "unknown", StringComparison.Ordinal)
                    ? null
                    : sealOutcome.KeyAclPosture);

            var effectiveBytes = DaemonEffectiveRecordModel.Encode(effectiveRecord);
            var effectivePath = Path.Combine(_config.StateDirectory, "daemon-effective.json");
            _writePrivateFile(effectivePath, effectiveBytes, userSid);

            UpdateDaemonState(DaemonRuntimeState.Running(proc.Pid > 0 ? proc.Pid : null));

            // The process can exit before its Exited handler is attached or while the record is written.
            if (proc.HasExited)
            {
                var exitedCode = $"daemon-exited-{proc.ExitCode ?? 0}";
                await StopDaemonCoreAsync().ConfigureAwait(false);
                UpdateDaemonState(DaemonRuntimeState.Error(exitedCode));
                return new DaemonLaunchOutcome(
                    Ok: false,
                    RuntimeState: DaemonState,
                    ErrorCode: exitedCode,
                    SanitizedUserMessage: HostStringRenderer.FormatInvalidSettingsProposal(_strings, exitedCode));
            }

            return new DaemonLaunchOutcome(
                Ok: true,
                RuntimeState: DaemonState,
                DaemonPipeName: daemonPipe,
                OperatorPipeName: operatorPipe,
                EffectiveRecord: effectiveRecord,
                Handoff: handoff,
                HandoffLogs: handoffLogs);
        }
        catch (Exception)
        {
            const string errCode = "daemon-launch-failed";
            await StopDaemonCoreAsync().ConfigureAwait(false);
            UpdateDaemonState(DaemonRuntimeState.Error(errCode));
            return new DaemonLaunchOutcome(
                Ok: false,
                RuntimeState: DaemonState,
                ErrorCode: errCode,
                SanitizedUserMessage: HostStringRenderer.FormatInvalidSettingsProposal(_strings, errCode));
        }
        finally
        {
            finalEnv.Remove(DaemonEnvHandoffModel.OperatorTokenEnvKey);
        }
    }

    /// <summary>
    /// Stop the managed daemon, close the operator pipe, and release the Job Object
    /// so zero orphan child processes remain (S12). Cancels every start requested before it.
    /// </summary>
    public async Task StopDaemonAsync()
    {
        Interlocked.Exchange(ref _startsBeforeNextStop, new CancellationTokenSource()).Cancel();
        await _lifecycleLock.WaitAsync().ConfigureAwait(false);
        try
        {
            await StopDaemonCoreAsync().ConfigureAwait(false);
        }
        finally
        {
            _lifecycleLock.Release();
        }
    }

    private async Task StopDaemonCoreAsync()
    {
        // Before the daemon and its job end, so a helper can still release what it holds.
        await Task.Run(() => EndHelperWatch()).ConfigureAwait(false);
        if (_daemonProcess is { } proc)
        {
            proc.Exited -= OnDaemonProcessExited;
            try
            {
                if (!proc.HasExited)
                {
                    proc.Terminate();
                }
            }
            catch
            {
                // Ignore race with process exit.
            }
            proc.Dispose();
            _daemonProcess = null;
        }

        if (_operatorServer is { } op)
        {
            await op.DisposeAsync().ConfigureAwait(false);
            _operatorServer = null;
        }

        if (_jobObject is { } job)
        {
            if (OperatingSystem.IsWindows())
            {
                job.TerminateAll(0);
            }
            job.Dispose();
            _jobObject = null;
        }

        ActiveDaemonPipeName = null;
        ActiveOperatorPipeName = null;
        UpdateDaemonState(DaemonRuntimeState.Stopped);
    }

    /// <summary>
    /// Attach a running desktop helper process so the supervisor can expose the
    /// RFC 0016 G13 one-click Stop control.
    /// </summary>
    public void AttachDesktopHelperProcess(ISupervisedProcess helperProcess, string helperVersion)
    {
        ArgumentNullException.ThrowIfNull(helperProcess);
        var cleanVer = OperatorPromptModel.SanitizeOneLine(helperVersion, 32);
        lock (_helperGate)
        {
            if (_desktopHelperProcess is { } previous)
            {
                previous.Exited -= OnDesktopHelperProcessExited;
            }
            _desktopHelperProcess = helperProcess;
            _desktopHelperVersion = string.IsNullOrEmpty(cleanVer) ? null : cleanVer;
            helperProcess.Exited += OnDesktopHelperProcessExited;
            RefreshHelperStateLocked();
        }
    }

    /// <summary>
    /// RFC 0016 G13 one-click operator Stop kill-switch for every desktop helper the daemon started
    /// (<c>desktop-stopped-by-operator</c>). Each helper's relay ends first, so the helper can release held
    /// mouse buttons and exit; helpers that stay are terminated. Can block for up to about 3 seconds, so call it
    /// off the UI thread.
    /// </summary>
    public HelperStopOutcome StopDesktopHelper()
    {
        lock (_helperGate)
        {
            var attached = _desktopHelperProcess;
            var found = EndTrackedHelpersLocked() || attached is not null;

            if (attached is not null)
            {
                _desktopHelperProcess = null;
                _desktopHelperVersion = null;
                attached.Exited -= OnDesktopHelperProcessExited;
                try
                {
                    if (!attached.HasExited)
                    {
                        attached.Terminate();
                    }
                }
                catch
                {
                    // Ignore if already exited.
                }
                attached.Dispose();
            }

            RefreshHelperStateLocked();
            if (!found)
            {
                return new HelperStopOutcome(false, HelperState, DesktopHelperNotAttachedCode);
            }
            return _trackedHelpers.Count == 0
                ? new HelperStopOutcome(true, HelperState, DesktopStoppedByOperatorCode)
                : new HelperStopOutcome(false, HelperState, DesktopHelperStopFailedCode);
        }
    }

    private void StartHelperWatch(ISupervisedProcess daemon)
    {
        lock (_helperGate)
        {
            StopHelperWatchLocked();
            if (Volatile.Read(ref _disposed) != 0)
            {
                return;
            }
            _helperWatch = new HelperWatch(daemon, _jobObject, OnHelperWatchTick);
            _helperWatch.ScheduleNext();
        }
    }

    /// <summary>
    /// Ends the helpers of the daemon and then its watch. With a daemon given, only when the watch belongs
    /// to it. Can block for up to about 3 seconds, so call it off the UI thread.
    /// </summary>
    private void EndHelperWatch(ISupervisedProcess? daemon = null)
    {
        lock (_helperGate)
        {
            if (_helperWatch is null || (daemon is not null && !ReferenceEquals(_helperWatch.Daemon, daemon)))
            {
                return;
            }
            try
            {
                EndTrackedHelpersLocked();
            }
            catch
            {
                // The job object ends whatever is left.
            }
            StopHelperWatchLocked();
            RefreshHelperStateLocked();
        }
    }

    /// <summary>
    /// Ends every helper the daemon started, relay first. Looks before each round, so a helper started
    /// since the last poll or during a round is ended too. Returns whether there was one.
    /// </summary>
    private bool EndTrackedHelpersLocked()
    {
        var found = false;
        for (var round = 0; round < MaxHelperStopRounds; round++)
        {
            var relays = ScanHelpersLocked();
            foreach (var relay in relays)
            {
                if (_trackedHelpers.Exists(h => string.Equals(h.PipeName, relay.PipeName, StringComparison.OrdinalIgnoreCase)))
                {
                    relay.Terminate();
                }
                relay.Dispose();
            }
            if (_trackedHelpers.Count == 0)
            {
                break;
            }

            found = true;
            WaitForTrackedHelpersToExitLocked(HelperReleaseWait);
            foreach (var helper in _trackedHelpers)
            {
                helper.Terminate();
            }
            WaitForTrackedHelpersToExitLocked(HelperTerminateWait);
            if (_trackedHelpers.Count > 0)
            {
                // A helper that does not end would only hold up another round.
                break;
            }
        }
        return found;
    }

    private void StopHelperWatchLocked()
    {
        _helperWatch?.Dispose();
        _helperWatch = null;
        foreach (var helper in _trackedHelpers)
        {
            helper.Dispose();
        }
        _trackedHelpers.Clear();
    }

    private void OnHelperWatchTick(HelperWatch watch)
    {
        // Takes only the helper gate. A daemon stop holds the lifecycle lock while it waits for this gate.
        lock (_helperGate)
        {
            if (!ReferenceEquals(_helperWatch, watch))
            {
                return;
            }
            try
            {
                PollDesktopHelpers();
            }
            catch
            {
                // Keep the last known state. The next poll tries again.
            }
            if (ReferenceEquals(_helperWatch, watch))
            {
                watch.ScheduleNext();
            }
        }
    }

    /// <summary>One pass of the watch: picks up new helpers and drops the ones that have exited.</summary>
    internal void PollDesktopHelpers()
    {
        lock (_helperGate)
        {
            if (_helperWatch is null)
            {
                return;
            }
            foreach (var relay in ScanHelpersLocked())
            {
                relay.Dispose();
            }
            RefreshHelperStateLocked();
        }
    }

    /// <summary>Tracks newly found helpers and returns the relays, which the caller disposes.</summary>
    private List<IDesktopHelperJobProcess> ScanHelpersLocked()
    {
        var relays = new List<IDesktopHelperJobProcess>();
        if (_helperWatch is { } watch)
        {
            // An open handle keeps a tracked helper's PID from being reused, so it can be skipped by PID.
            var heldPids = _trackedHelpers.Select(h => h.Pid).ToHashSet();
            foreach (var process in _helperScanner.Scan(watch.Job, watch.DaemonPid, watch.DaemonStartTime100ns, heldPids))
            {
                if (process.Role == DesktopHelperJobRole.PipeRelay)
                {
                    relays.Add(process);
                }
                else
                {
                    _trackedHelpers.Add(process);
                }
            }
        }
        DropExitedHelpersLocked();
        return relays;
    }

    private void DropExitedHelpersLocked()
    {
        for (var i = _trackedHelpers.Count - 1; i >= 0; i--)
        {
            if (_trackedHelpers[i].HasExited)
            {
                _trackedHelpers[i].Dispose();
                _trackedHelpers.RemoveAt(i);
            }
        }
    }

    private void WaitForTrackedHelpersToExitLocked(TimeSpan limit)
    {
        var deadline = Environment.TickCount64 + (long)limit.TotalMilliseconds;
        DropExitedHelpersLocked();
        while (_trackedHelpers.Count > 0 && Environment.TickCount64 < deadline)
        {
            Thread.Sleep(20);
            DropExitedHelpersLocked();
        }
    }

    /// <summary>
    /// Running while any helper is alive, otherwise Off. The daemon ends a helper by killing it, so an
    /// exit code says nothing about a failure. The version is known only for an attached helper.
    /// </summary>
    private void RefreshHelperStateLocked()
    {
        var next = _desktopHelperProcess is not null || _trackedHelpers.Count > 0
            ? new DesktopHelperRuntimeState(DesktopHelperStatus.Running, Version: _desktopHelperVersion)
            : DesktopHelperRuntimeState.Off;
        if (next != HelperState)
        {
            UpdateHelperState(next);
        }
    }

    /// <summary>
    /// Guard for any settings write or seal mutation: blocks fail-closed when
    /// inherited <c>BROWX_CONFIG_READONLY</c> is set (RFC 0023 H5, S8).
    /// </summary>
    public bool CanMutateSettings() => !IsConfigReadOnly;

    /// <summary>
    /// Construct a digest-pinned <see cref="HelperSealClient"/> bound to the currently
    /// verified &amp; staged helper binary, or null if the helper has not been staged yet.
    /// </summary>
    public HelperSealClient? CreateSealClient()
    {
        if (Volatile.Read(ref _disposed) != 0 || _stagedHelper is null)
        {
            return null;
        }
        var inheritedEnv = ResolveInheritedEnvironment();
        return new HelperSealClient(_stagedHelper, _sealRunnerOverride, inheritedEnv);
    }

    /// <summary>
    /// Format a version footer string through <see cref="HostStringRenderer"/> so
    /// daemon/helper-reported version values are sanitized before <see cref="AppStrings.Render"/>.
    /// </summary>
    public string FormatFooterVersion() =>
        HostStringRenderer.FormatVersionFooter(_strings, _config.AppVersion, _config.NodeVersion);

    private void OnDaemonProcessExited(int exitCode)
    {
        if (Volatile.Read(ref _disposed) != 0)
        {
            return;
        }
        var next = exitCode == 0
            ? DaemonRuntimeState.Stopped
            : DaemonRuntimeState.Error($"daemon-exited-{exitCode}");
        UpdateDaemonState(next);
    }

    private void OnDesktopHelperProcessExited(int exitCode)
    {
        lock (_helperGate)
        {
            if (Volatile.Read(ref _disposed) != 0 || _desktopHelperProcess is not { HasExited: true } helper)
            {
                return;
            }
            helper.Exited -= OnDesktopHelperProcessExited;
            _desktopHelperProcess = null;
            _desktopHelperVersion = null;
            helper.Dispose();
            RefreshHelperStateLocked();
        }
    }

    private void UpdateDaemonState(DaemonRuntimeState state)
    {
        DaemonState = state;
        DaemonStateChanged?.Invoke(state);
    }

    private void UpdateHelperState(DesktopHelperRuntimeState state)
    {
        HelperState = state;
        HelperStateChanged?.Invoke(state);
    }

    internal static void StripDangerousNodeEnv(Dictionary<string, string> env)
    {
        List<string>? toRemove = null;
        foreach (var key in env.Keys)
        {
            if (DangerousNodeEnvKeys.Contains(key)
                || key.StartsWith("NODE_DEBUG", StringComparison.OrdinalIgnoreCase))
            {
                toRemove ??= new List<string>();
                toRemove.Add(key);
            }
        }
        if (toRemove is not null)
        {
            foreach (var key in toRemove)
            {
                env.Remove(key);
            }
        }
    }

    private static void EnsureOperatorChannelCapability(Dictionary<string, string> env)
    {
        var existing = env.TryGetValue(DaemonEnvHandoffModel.CapabilitiesEnvKey, out var raw)
            ? DaemonEnvHandoffModel.SplitEnvDesktopList(raw)
            : new List<string>(Capabilities.Defaults);
        if (!existing.Contains("operator-channel", StringComparer.Ordinal))
        {
            existing.Add("operator-channel");
        }
        env[DaemonEnvHandoffModel.CapabilitiesEnvKey] = string.Join(",", existing);
    }

    private static HashSet<string> BuildAllowedInheritedEnvKeys()
    {
        var set = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            ConfigReadOnlyEnvKey,
            DaemonEnvHandoffModel.CapabilitiesEnvKey,
            DaemonEnvHandoffModel.DesktopAppsEnvKey,
            DaemonEnvHandoffModel.DesktopPermabanEnvKey,
            DaemonEnvHandoffModel.DesktopAppEnvKey,
            DaemonEnvHandoffModel.DesktopAxTreeAppsEnvKey,
            DesktopHelperPipeEnvKey,
        };
        foreach (var spec in SettingsRegistry.Specs)
        {
            if (spec.Env is not null
                && spec.Status is SettingStatus.Settable or SettingStatus.HardLine
                && !spec.Kind.Contains(SettingKind.Secret))
            {
                if (!string.Equals(spec.Env, DaemonEnvHandoffModel.OperatorSocketEnvKey, StringComparison.OrdinalIgnoreCase)
                    && !string.Equals(spec.Env, DaemonEnvHandoffModel.OperatorTokenEnvKey, StringComparison.OrdinalIgnoreCase)
                    && !string.Equals(spec.Env, DaemonEnvHandoffModel.DesktopAppsSourceEnvKey, StringComparison.OrdinalIgnoreCase)
                    && !string.Equals(spec.Env, DaemonEnvHandoffModel.DesktopAppsTeamsEnvKey, StringComparison.OrdinalIgnoreCase))
                {
                    set.Add(spec.Env);
                }
            }
        }
        return set;
    }

    private static string DefaultGetUserSid() =>
        OperatingSystem.IsWindows() ? WindowsSecurityPrimitives.GetCurrentUserSid() : string.Empty;

    private static void DefaultWritePrivateFile(string path, byte[] data, string ownerSid)
    {
        if (OperatingSystem.IsWindows())
        {
            WindowsSecurityPrimitives.WritePrivateFileAtomic(path, data, ownerSid);
            return;
        }
        var dir = Path.GetDirectoryName(path);
        if (!string.IsNullOrEmpty(dir))
        {
            Directory.CreateDirectory(dir);
        }
        File.WriteAllBytes(path, data);
    }

    internal static WindowsRuntimeSelfIdentity? ResolveDefaultWindowsSelfIdentity()
    {
        var dir = Path.GetDirectoryName(Environment.ProcessPath);
        if (string.IsNullOrWhiteSpace(dir))
        {
            dir = AppContext.BaseDirectory;
        }
        if (string.IsNullOrWhiteSpace(dir))
        {
            return null;
        }
        var trimmed = dir.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
        if (string.IsNullOrWhiteSpace(trimmed))
        {
            return null;
        }
        return new WindowsRuntimeSelfIdentity(PackageFamilyName: null, InstallRootPath: trimmed);
    }

    internal static (DaemonSettingsState State, string? LastWriteIso) ReadSettingsFileWithPlatform(
        string path,
        string ownerSid,
        WindowsRuntimeSelfIdentity? windowsSelf)
    {
        if (OperatingSystem.IsWindows())
        {
            try
            {
                var (exists, ok, bytes, _) = WindowsSecurityPrimitives.ReadBoundedPrivateFile(
                    path,
                    ownerSid,
                    DaemonSettingsWriter.MaxSettingsFileBytes,
                    out var lastWriteUtc);
                if (!ok)
                {
                    return (DaemonSettingsState.Unreadable, null);
                }
                if (!exists)
                {
                    return (DaemonSettingsState.Absent, null);
                }
                var parsed = DaemonSettingsParser.Parse(bytes ?? [], DoctorFindingPlatform.Windows, windowsSelf);
                var lastWriteIso = lastWriteUtc.HasValue
                    ? DesktopIdentity.FormatDesktopTimestamp(lastWriteUtc.Value)
                    : null;
                return parsed.IsSuccess
                    ? (DaemonSettingsState.Valid(parsed.Settings!), lastWriteIso)
                    : (DaemonSettingsState.Invalid(parsed.Error!), lastWriteIso);
            }
            catch
            {
                return (DaemonSettingsState.Unreadable, null);
            }
        }

        if (!File.Exists(path))
        {
            return (DaemonSettingsState.Absent, null);
        }
        try
        {
            var info = new FileInfo(path);
            if (info.LinkTarget is not null
                || (info.Attributes & FileAttributes.ReparsePoint) != 0
                || info.Length > DaemonSettingsWriter.MaxSettingsFileBytes)
            {
                return (DaemonSettingsState.Unreadable, null);
            }
            var bytes = File.ReadAllBytes(path);
            var parsed = DaemonSettingsParser.Parse(bytes, DoctorFindingPlatform.Windows, windowsSelf);
            var lastWriteIso = DesktopIdentity.FormatDesktopTimestamp(info.LastWriteTimeUtc);
            return parsed.IsSuccess
                ? (DaemonSettingsState.Valid(parsed.Settings!), lastWriteIso)
                : (DaemonSettingsState.Invalid(parsed.Error!), lastWriteIso);
        }
        catch
        {
            return (DaemonSettingsState.Unreadable, null);
        }
    }

    private Dictionary<string, string> ResolveInheritedEnvironment() =>
        _config.InheritedEnvironment is { } configured
            ? InheritedBrowxEnvironment.Normalize(configured)
            : InheritedBrowxEnvironment.Snapshot();

    private void ThrowIfDisposed()
    {
        if (Volatile.Read(ref _disposed) != 0)
        {
            throw new ObjectDisposedException(nameof(DaemonSupervisor));
        }
    }

    public async ValueTask DisposeAsync()
    {
        if (Interlocked.Exchange(ref _disposed, 1) != 0)
        {
            return;
        }
        // A start in progress gives up here, so the stop below does not wait for it to finish.
        _disposeCts.Cancel();
        await Task.Run(() => StopDesktopHelper()).ConfigureAwait(false);
        await StopDaemonAsync().ConfigureAwait(false);
        var stagedHelper = Interlocked.Exchange(ref _stagedHelper, null);
        stagedHelper?.Dispose();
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

    /// <summary>One daemon's helper watch. The timer fires once per schedule, so passes never overlap.</summary>
    private sealed class HelperWatch : IDisposable
    {
        private readonly Timer _timer;

        public HelperWatch(ISupervisedProcess daemon, JobObjectHandle? job, Action<HelperWatch> onTick)
        {
            Daemon = daemon;
            DaemonPid = daemon.Pid;
            DaemonStartTime100ns = daemon.CreationTime100ns;
            Job = job;
            _timer = new Timer(_ => onTick(this), null, Timeout.InfiniteTimeSpan, Timeout.InfiniteTimeSpan);
        }

        public ISupervisedProcess Daemon { get; }
        public int DaemonPid { get; }
        public ulong? DaemonStartTime100ns { get; }
        public JobObjectHandle? Job { get; }

        public void ScheduleNext() => _timer.Change(HelperPollInterval, Timeout.InfiniteTimeSpan);

        public void Dispose() => _timer.Dispose();
    }
}

internal sealed class ProcessSupervisedWrapper : ISupervisedProcess
{
    private readonly Process _process;
    private bool _disposed;

    public ProcessSupervisedWrapper(Process process, ulong? creationTime100ns = null)
    {
        _process = process;
        CreationTime100ns = creationTime100ns;
        _process.EnableRaisingEvents = true;
        _process.Exited += (_, _) =>
        {
            var code = 0;
            try
            {
                code = _process.ExitCode;
            }
            catch
            {
                // Ignore if handle already closed.
            }
            Exited?.Invoke(code);
        };
    }

    public int Pid => _process.Id;
    public ulong? CreationTime100ns { get; }
    public bool HasExited => _process.HasExited;
    public int? ExitCode => _process.HasExited ? _process.ExitCode : null;
    public event Action<int>? Exited;

    public void Terminate()
    {
        try
        {
            if (!_process.HasExited)
            {
                _process.Kill(entireProcessTree: true);
            }
        }
        catch
        {
            // Ignore race with exit.
        }
    }

    public void Dispose()
    {
        if (_disposed)
        {
            return;
        }
        _disposed = true;
        _process.Dispose();
    }
}

/// <summary>
/// Direct Win32 <see cref="SafeProcessHandle"/> wrapper for processes launched with
/// <c>CreateProcessW(CREATE_SUSPENDED)</c>, avoiding any PID-reuse lookup race and
/// retaining the exact <c>GetProcessTimes</c> creation timestamp captured before resume.
/// </summary>
[SupportedOSPlatform("windows")]
internal sealed class Win32SupervisedProcess : ISupervisedProcess
{
    private const uint WaitObject0 = 0;
    private const uint StillActive = 259;

    private readonly SafeProcessHandle _processHandle;
    private readonly NonOwningWaitHandle _waitHandle;
    private readonly RegisteredWaitHandle _registeredWait;
    private int _exitedRaised;
    private bool _disposed;

    public int Pid { get; }
    public ulong? CreationTime100ns { get; }
    public event Action<int>? Exited;

    internal Win32SupervisedProcess(SafeProcessHandle processHandle, int pid, ulong? creationTime100ns)
    {
        _processHandle = processHandle;
        Pid = pid;
        CreationTime100ns = creationTime100ns;
        _waitHandle = new NonOwningWaitHandle(processHandle.DangerousGetHandle());
        _registeredWait = ThreadPool.RegisterWaitForSingleObject(
            _waitHandle,
            OnProcessSignaled,
            state: null,
            millisecondsTimeOutInterval: Timeout.Infinite,
            executeOnlyOnce: true);
    }

    public bool HasExited
    {
        get
        {
            if (_disposed || _processHandle.IsClosed || _processHandle.IsInvalid)
            {
                return true;
            }
            return WaitForSingleObject(_processHandle.DangerousGetHandle(), 0) == WaitObject0;
        }
    }

    public int? ExitCode
    {
        get
        {
            if (_disposed || _processHandle.IsClosed || _processHandle.IsInvalid || !HasExited)
            {
                return null;
            }
            if (GetExitCodeProcess(_processHandle.DangerousGetHandle(), out var code) && code != StillActive)
            {
                return unchecked((int)code);
            }
            return null;
        }
    }

    public void Terminate()
    {
        if (_disposed || _processHandle.IsClosed || _processHandle.IsInvalid)
        {
            return;
        }
        if (!HasExited)
        {
            _ = TerminateProcess(_processHandle.DangerousGetHandle(), 1);
        }
    }

    public void Dispose()
    {
        if (_disposed)
        {
            return;
        }
        _disposed = true;
        try
        {
            _registeredWait.Unregister(null);
        }
        catch
        {
            // Ignore teardown race.
        }
        _waitHandle.Dispose();
        _processHandle.Dispose();
    }

    private void OnProcessSignaled(object? state, bool timedOut)
    {
        if (timedOut || Interlocked.Exchange(ref _exitedRaised, 1) != 0)
        {
            return;
        }
        var code = 0;
        try
        {
            if (!_disposed && !_processHandle.IsClosed && !_processHandle.IsInvalid
                && GetExitCodeProcess(_processHandle.DangerousGetHandle(), out var raw))
            {
                code = unchecked((int)raw);
            }
        }
        catch
        {
            // Ignore if already disposed.
        }
        Exited?.Invoke(code);
    }

    private sealed class NonOwningWaitHandle : WaitHandle
    {
        public NonOwningWaitHandle(IntPtr rawHandle)
        {
            SafeWaitHandle = new SafeWaitHandle(rawHandle, ownsHandle: false);
        }
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool TerminateProcess(IntPtr hProcess, uint uExitCode);
}

public sealed class DefaultDaemonProcessLauncher : IDaemonProcessLauncher
{
    public static readonly DefaultDaemonProcessLauncher Instance = new();

    private const uint CreateSuspended = 0x00000004;
    private const uint CreateUnicodeEnvironment = 0x00000400;
    private const uint CreateNoWindow = 0x08000000;

    public ISupervisedProcess LaunchProcess(
        string executablePath,
        IReadOnlyList<string> arguments,
        IReadOnlyDictionary<string, string> environment,
        string? workingDirectory,
        JobObjectHandle? jobObject)
    {
        if (OperatingSystem.IsWindows())
        {
            return LaunchSuspendedWin32(executablePath, arguments, environment, workingDirectory, jobObject);
        }

        var psi = new ProcessStartInfo
        {
            FileName = executablePath,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = false,
            RedirectStandardError = false,
        };
        if (!string.IsNullOrWhiteSpace(workingDirectory))
        {
            psi.WorkingDirectory = workingDirectory;
        }
        foreach (var arg in arguments)
        {
            psi.ArgumentList.Add(arg);
        }
        psi.Environment.Clear();
        foreach (var (k, v) in environment)
        {
            psi.Environment[k] = v;
        }

        Process? proc = null;
        try
        {
            proc = Process.Start(psi)
                ?? throw new InvalidOperationException("Failed to start child process.");
            return new ProcessSupervisedWrapper(proc);
        }
        catch
        {
            if (proc is not null)
            {
                try
                {
                    proc.Kill(entireProcessTree: true);
                }
                catch
                {
                    // Ignore cleanup failure.
                }
                proc.Dispose();
            }
            throw;
        }
        finally
        {
            // Clear sensitive environment values (including BROWX_OPERATOR_TOKEN) from ProcessStartInfo immediately.
            psi.Environment.Clear();
        }
    }

    /// <summary>
    /// Launch a Windows child process with <c>CreateProcessW(CREATE_SUSPENDED | CREATE_NO_WINDOW |
    /// CREATE_UNICODE_ENVIRONMENT)</c>, assign it to <paramref name="jobObject"/> and capture its
    /// exact <c>GetProcessTimes</c> creation timestamp BEFORE calling <c>ResumeThread</c>, and
    /// zero the pinned Unicode environment block in <c>finally</c>.
    /// </summary>
    [SupportedOSPlatform("windows")]
    private static ISupervisedProcess LaunchSuspendedWin32(
        string executablePath,
        IReadOnlyList<string> arguments,
        IReadOnlyDictionary<string, string> environment,
        string? workingDirectory,
        JobObjectHandle? jobObject)
    {
        var commandLine = new StringBuilder(BuildWindowsCommandLine(executablePath, arguments));
        var envChars = BuildUnicodeEnvironmentBlock(environment);
        var envPin = GCHandle.Alloc(envChars, GCHandleType.Pinned);
        try
        {
            var si = new STARTUPINFOW
            {
                cb = Marshal.SizeOf<STARTUPINFOW>(),
            };
            var creationFlags = CreateSuspended | CreateNoWindow | CreateUnicodeEnvironment;
            if (!CreateProcessW(
                    lpApplicationName: executablePath,
                    lpCommandLine: commandLine,
                    lpProcessAttributes: IntPtr.Zero,
                    lpThreadAttributes: IntPtr.Zero,
                    bInheritHandles: false,
                    dwCreationFlags: creationFlags,
                    lpEnvironment: envPin.AddrOfPinnedObject(),
                    lpCurrentDirectory: string.IsNullOrWhiteSpace(workingDirectory) ? null : workingDirectory,
                    lpStartupInfo: ref si,
                    lpProcessInformation: out var pi))
            {
                throw new InvalidOperationException($"CreateProcessW failed (err={Marshal.GetLastWin32Error()}).");
            }

            var procHandle = new SafeProcessHandle(pi.hProcess, ownsHandle: true);
            using var threadHandle = new SafeWaitHandle(pi.hThread, ownsHandle: true);
            try
            {
                // Assign to Job Object BEFORE the child executes a single instruction!
                jobObject?.AssignProcessHandle(procHandle.DangerousGetHandle());

                // Capture exact 64-bit FILETIME creation timestamp directly from the open handle;
                // fail closed (terminate suspended child) if unavailable instead of falling back to PID-only.
                var creationTime100ns = WindowsSecurityPrimitives.GetProcessCreationTime100ns(
                    procHandle.DangerousGetHandle())
                    ?? throw new InvalidOperationException("GetProcessTimes failed for suspended child process.");

                if (ResumeThread(threadHandle.DangerousGetHandle()) == uint.MaxValue)
                {
                    throw new InvalidOperationException($"ResumeThread failed (err={Marshal.GetLastWin32Error()}).");
                }

                return new Win32SupervisedProcess(procHandle, checked((int)pi.dwProcessId), creationTime100ns);
            }
            catch
            {
                _ = TerminateProcess(procHandle.DangerousGetHandle(), 1);
                procHandle.Dispose();
                throw;
            }
        }
        finally
        {
            envPin.Free();
            Array.Clear(envChars, 0, envChars.Length);
        }
    }

    /// <summary>
    /// Build a Win32 <c>CommandLineToArgvW</c>-compatible command line with zero shell
    /// interpretation (pure helper testable on all platforms).
    /// </summary>
    internal static string BuildWindowsCommandLine(string executablePath, IReadOnlyList<string> arguments)
    {
        if (string.IsNullOrWhiteSpace(executablePath) || executablePath.IndexOf('\0') >= 0)
        {
            throw new ArgumentException("Executable path must be non-empty without NUL characters.", nameof(executablePath));
        }

        var sb = new StringBuilder();
        AppendQuotedWindowsArg(sb, executablePath);
        foreach (var arg in arguments)
        {
            if (arg.IndexOf('\0') >= 0)
            {
                throw new ArgumentException("Process arguments cannot contain NUL characters.", nameof(arguments));
            }
            sb.Append(' ');
            AppendQuotedWindowsArg(sb, arg);
        }
        return sb.ToString();
    }

    private static void AppendQuotedWindowsArg(StringBuilder sb, string arg)
    {
        var needsQuotes = arg.Length == 0 || arg.Any(c => c is ' ' or '\t' or '"');
        if (!needsQuotes)
        {
            sb.Append(arg);
            return;
        }
        sb.Append('"');
        var backslashes = 0;
        foreach (var ch in arg)
        {
            if (ch == '\\')
            {
                backslashes++;
            }
            else if (ch == '"')
            {
                sb.Append('\\', backslashes * 2 + 1);
                sb.Append('"');
                backslashes = 0;
            }
            else
            {
                if (backslashes > 0)
                {
                    sb.Append('\\', backslashes);
                    backslashes = 0;
                }
                sb.Append(ch);
            }
        }
        if (backslashes > 0)
        {
            sb.Append('\\', backslashes * 2);
        }
        sb.Append('"');
    }

    /// <summary>
    /// Build a sorted UTF-16LE NUL-terminated Windows environment block (<c>K=V\0...\0\0</c>)
    /// in a mutable <c>char[]</c> so the caller can zero it immediately after <c>CreateProcessW</c>.
    /// </summary>
    internal static char[] BuildUnicodeEnvironmentBlock(IReadOnlyDictionary<string, string> environment)
    {
        var sorted = environment
            .OrderBy(kv => kv.Key, StringComparer.OrdinalIgnoreCase)
            .ToList();
        if (sorted.Count == 0)
        {
            return ['\0', '\0'];
        }
        var totalLen = 1; // Final trailing NUL terminator.
        foreach (var (k, v) in sorted)
        {
            if (string.IsNullOrEmpty(k) || k.IndexOf('=') >= 0 || k.IndexOf('\0') >= 0 || v.IndexOf('\0') >= 0)
            {
                throw new ArgumentException("Environment entry contains invalid NUL or '=' in key.", nameof(environment));
            }
            totalLen += k.Length + 1 + v.Length + 1;
        }
        var chars = new char[totalLen];
        var pos = 0;
        foreach (var (k, v) in sorted)
        {
            k.CopyTo(0, chars, pos, k.Length);
            pos += k.Length;
            chars[pos++] = '=';
            v.CopyTo(0, chars, pos, v.Length);
            pos += v.Length;
            chars[pos++] = '\0';
        }
        chars[pos] = '\0';
        return chars;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct STARTUPINFOW
    {
        public int cb;
        public IntPtr lpReserved;
        public IntPtr lpDesktop;
        public IntPtr lpTitle;
        public uint dwX;
        public uint dwY;
        public uint dwXSize;
        public uint dwYSize;
        public uint dwXCountChars;
        public uint dwYCountChars;
        public uint dwFillAttribute;
        public uint dwFlags;
        public short wShowWindow;
        public short cbReserved2;
        public IntPtr lpReserved2;
        public IntPtr hStdInput;
        public IntPtr hStdOutput;
        public IntPtr hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PROCESS_INFORMATION
    {
        public IntPtr hProcess;
        public IntPtr hThread;
        public uint dwProcessId;
        public uint dwThreadId;
    }

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CreateProcessW(
        string? lpApplicationName,
        StringBuilder lpCommandLine,
        IntPtr lpProcessAttributes,
        IntPtr lpThreadAttributes,
        [MarshalAs(UnmanagedType.Bool)] bool bInheritHandles,
        uint dwCreationFlags,
        IntPtr lpEnvironment,
        string? lpCurrentDirectory,
        ref STARTUPINFOW lpStartupInfo,
        out PROCESS_INFORMATION lpProcessInformation);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint ResumeThread(IntPtr hThread);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool TerminateProcess(IntPtr hProcess, uint uExitCode);
}
