#nullable enable

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.Versioning;
using System.Threading;
using System.Threading.Tasks;
using Browxai.Core;

namespace Browxai.Platform.Windows;

/// <summary>
/// Handle to a supervised child process launched inside a Job Object.
/// </summary>
public interface ISupervisedProcess : IDisposable
{
    int Pid { get; }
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
    string? SanitizedUserMessage = null);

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
///    <c>NODE_OPTIONS</c>, inherited <c>BROWX_OPERATOR_*</c>, <c>BROWX_DESKTOP_APPS_SOURCE</c>,
///    and <c>BROWX_DESKTOP_APPS_TEAMS</c>.
/// 4. Mints per-start CSPRNG nonces for <c>\\.\pipe\browxai-daemon-&lt;sid-hash&gt;-&lt;nonce&gt;</c>
///    and <c>\\.\pipe\browxai-operator-&lt;sid-hash&gt;-&lt;nonce&gt;</c> plus a fresh 256-bit
///    <c>BROWX_OPERATOR_TOKEN</c>.
///    Secret handoff note (S16, RFC 0028 §5.3 &amp; §7.3): <c>BROWX_OPERATOR_TOKEN</c> is handed
///    to the child daemon strictly via its process environment (never on the command line, never
///    written to disk, never logged, cleared from the launcher's transient env dictionary right
///    after spawn, and stripped immediately by Node's <c>takeOperatorEnv()</c>). Same-user PEB
///    env inspection remains a documented Windows residual until an inherited-handle/file handoff
///    lands in the daemon.
/// 5. Spawns Node inside a <see cref="JobObjectHandle"/> (<c>JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE</c>)
///    with <c>CreateNoWindow = true</c> and zero elevation, writes <c>daemon-effective.json</c>
///    with RFC 0023 S6 redaction and <c>sealKeyStrength</c>, and exposes G13 desktop-helper Stop.
/// </summary>
public sealed class DaemonSupervisor : IAsyncDisposable, IDisposable
{
    public const string SocketEnvKey = "BROWX_SOCKET";
    public const string ConfigReadOnlyEnvKey = "BROWX_CONFIG_READONLY";
    public const string DesktopHelperPipeEnvKey = "BROWX_DESKTOP_HELPER_PIPE";
    public const string DesktopStoppedByOperatorCode = "desktop-stopped-by-operator";

    private static readonly HashSet<string> ExtraAllowedInheritedForHandoff = BuildAllowedInheritedEnvKeys();

    private readonly DaemonSupervisorConfig _config;
    private readonly IDaemonProcessLauncher _launcher;
    private readonly IHelperSealProcessRunner? _sealRunnerOverride;
    private readonly IWindowsPathResolver _pathResolver;
    private readonly Func<string> _getUserSid;
    private readonly Action<string, byte[], string> _writePrivateFile;
    private readonly Func<string, string, (DaemonSettingsState State, string? LastWriteIso)> _readSettingsFile;
    private readonly AppStrings _strings;

    private StagedHelperBinary? _stagedHelper;
    private JobObjectHandle? _jobObject;
    private OperatorPipeServer? _operatorServer;
    private ISupervisedProcess? _daemonProcess;
    private ISupervisedProcess? _desktopHelperProcess;
    private bool _disposed;

    public DaemonRuntimeState DaemonState { get; private set; } = DaemonRuntimeState.Stopped;
    public DesktopHelperRuntimeState HelperState { get; private set; } = DesktopHelperRuntimeState.Off;
    public bool IsConfigReadOnly { get; }
    public OperatorPipeServer? OperatorServer => _operatorServer;
    public string? ActiveDaemonPipeName { get; private set; }
    public string? ActiveOperatorPipeName { get; private set; }

    public event Action<DaemonRuntimeState>? DaemonStateChanged;
    public event Action<DesktopHelperRuntimeState>? HelperStateChanged;

    public DaemonSupervisor(
        DaemonSupervisorConfig config,
        IDaemonProcessLauncher? launcher = null,
        IHelperSealProcessRunner? sealRunnerOverride = null,
        IWindowsPathResolver? pathResolver = null,
        Func<string>? getUserSid = null,
        Action<string, byte[], string>? writePrivateFile = null,
        Func<string, string, (DaemonSettingsState State, string? LastWriteIso)>? readSettingsFile = null,
        AppStrings? strings = null)
    {
        ArgumentNullException.ThrowIfNull(config);
        _config = config;
        _launcher = launcher ?? DefaultDaemonProcessLauncher.Instance;
        _sealRunnerOverride = sealRunnerOverride;
        _pathResolver = pathResolver ?? WindowsPathResolver.Default;
        _getUserSid = getUserSid ?? DefaultGetUserSid;
        _writePrivateFile = writePrivateFile ?? DefaultWritePrivateFile;
        _readSettingsFile = readSettingsFile ?? DefaultReadSettingsFile;
        _strings = strings ?? AppStrings.EnglishFallback;

        var inherited = config.InheritedEnvironment ?? SnapshotProcessEnvironment();
        IsConfigReadOnly = inherited.TryGetValue(ConfigReadOnlyEnvKey, out var ro) && !string.IsNullOrWhiteSpace(ro);
    }

    /// <summary>
    /// Prepare and launch the managed daemon, returning a complete structured outcome
    /// (including <see cref="DaemonEffectiveRecord"/> and sanitized user-facing error text).
    /// </summary>
    public async Task<DaemonLaunchOutcome> StartDaemonAsync(CancellationToken ct = default)
    {
        ThrowIfDisposed();
        if (_daemonProcess is not null && !_daemonProcess.HasExited)
        {
            return new DaemonLaunchOutcome(true, DaemonState, ActiveDaemonPipeName, ActiveOperatorPipeName);
        }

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

        var inheritedEnv = _config.InheritedEnvironment ?? SnapshotProcessEnvironment();
        var sealClient = new HelperSealClient(_stagedHelper, _sealRunnerOverride, inheritedEnv);
        var sealOutcome = await sealClient.ReadSealAsync(ct).ConfigureAwait(false);

        // 3. Evaluate handoff & build scrubbed child environment (S8, S10).
        var handoff = DaemonEnvHandoffModel.BuildHandoff(settingsState, sealOutcome.StoreRead);
        // Zero any unwrapped seal key bytes immediately after BuildHandoff finishes verifying the seal!
        if (sealOutcome.StoreRead.Record is { Key: { } unwrappedKey })
        {
            System.Security.Cryptography.CryptographicOperations.ZeroMemory(unwrappedKey);
        }

        var scrubbedBase = DaemonEnvHandoffModel.ScrubWindowsChildEnv(inheritedEnv, ExtraAllowedInheritedForHandoff);
        var finalEnv = DaemonEnvHandoffModel.ApplyHandoff(handoff, scrubbedBase, includeSignerTeams: false);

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
                        WindowsSelfIdentity: _config.WindowsSelfIdentity,
                        PipeNameOverride: operatorPipe));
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

            var proc = _launcher.LaunchProcess(
                _config.NodeExecutablePath,
                args,
                finalEnv,
                workingDirectory: null,
                jobObject: _jobObject);

            _daemonProcess = proc;
            ActiveDaemonPipeName = daemonPipe;
            ActiveOperatorPipeName = operatorPipe;

            if (_operatorServer is not null && proc.Pid > 0)
            {
                _operatorServer.SetExpectedDaemonPid(checked((uint)proc.Pid));
            }

            proc.Exited += OnDaemonProcessExited;

            // 7. Build and atomically write daemon-effective.json with RFC 0023 S6 redaction & sealKeyStrength (S9).
            var effectiveRecord = DaemonEffectiveRecordModel.Build(
                handoff: handoff,
                inheritedEnvironment: inheritedEnv,
                finalEnvironment: finalEnv,
                operatorChannelAdded: true,
                socketFromInheritedEnv: false,
                settingsFilePath: DaemonEffectiveRecordModel.WindowsDefaultSettingsDisplayPath,
                settingsFileLastWrite: settingsLastWriteIso,
                sealKeyStrength: sealOutcome.Strength,
                daemonPid: proc.Pid > 0 ? proc.Pid : null);

            var effectiveBytes = DaemonEffectiveRecordModel.Encode(effectiveRecord);
            var effectivePath = Path.Combine(_config.StateDirectory, "daemon-effective.json");
            _writePrivateFile(effectivePath, effectiveBytes, userSid);

            UpdateDaemonState(DaemonRuntimeState.Running(proc.Pid > 0 ? proc.Pid : null));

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
            await StopDaemonAsync().ConfigureAwait(false);
            UpdateDaemonState(DaemonRuntimeState.Error(errCode));
            return new DaemonLaunchOutcome(
                Ok: false,
                RuntimeState: DaemonState,
                ErrorCode: errCode,
                SanitizedUserMessage: HostStringRenderer.FormatInvalidSettingsProposal(_strings, errCode));
        }
        finally
        {
            // Clear operator token from the launcher's transient environment dictionary immediately after handoff (S16).
            finalEnv.Remove(DaemonEnvHandoffModel.OperatorTokenEnvKey);
        }
    }

    /// <summary>
    /// Stop the managed daemon, close the operator pipe, and release the Job Object
    /// so zero orphan child processes remain (S12).
    /// </summary>
    public async Task StopDaemonAsync()
    {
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
        _desktopHelperProcess = helperProcess;
        helperProcess.Exited += OnDesktopHelperProcessExited;
        var cleanVer = OperatorPromptModel.SanitizeOneLine(helperVersion, 32);
        UpdateHelperState(DesktopHelperRuntimeState.Running(string.IsNullOrEmpty(cleanVer) ? "0.1.0" : cleanVer));
    }

    /// <summary>
    /// RFC 0016 G13 one-click operator Stop kill-switch for the desktop helper
    /// (<c>desktop-stopped-by-operator</c>).
    /// </summary>
    public HelperStopOutcome StopDesktopHelper()
    {
        var proc = _desktopHelperProcess;
        _desktopHelperProcess = null;
        if (proc is not null)
        {
            proc.Exited -= OnDesktopHelperProcessExited;
            try
            {
                if (!proc.HasExited)
                {
                    proc.Terminate();
                }
            }
            catch
            {
                // Ignore if already exited.
            }
            proc.Dispose();
        }
        UpdateHelperState(DesktopHelperRuntimeState.Off);
        return new HelperStopOutcome(true, HelperState, DesktopStoppedByOperatorCode);
    }

    /// <summary>
    /// Guard for any settings write or seal mutation: blocks fail-closed when
    /// inherited <c>BROWX_CONFIG_READONLY</c> is set (RFC 0023 H5, S8).
    /// </summary>
    public bool CanMutateSettings() => !IsConfigReadOnly;

    /// <summary>
    /// Format a version footer string through <see cref="HostStringRenderer"/> so
    /// daemon/helper-reported version values are sanitized before <see cref="AppStrings.Render"/>.
    /// </summary>
    public string FormatFooterVersion() =>
        HostStringRenderer.FormatVersionFooter(_strings, _config.AppVersion, _config.NodeVersion);

    private void OnDaemonProcessExited(int exitCode)
    {
        if (_disposed)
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
        if (_disposed)
        {
            return;
        }
        var next = exitCode == 0
            ? DesktopHelperRuntimeState.Off
            : DesktopHelperRuntimeState.Unreachable($"helper-exited-{exitCode}");
        UpdateHelperState(next);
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

    private static (DaemonSettingsState State, string? LastWriteIso) DefaultReadSettingsFile(string path, string ownerSid)
    {
        if (!File.Exists(path))
        {
            return (DaemonSettingsState.Absent, null);
        }
        if (OperatingSystem.IsWindows())
        {
            var parent = Path.GetDirectoryName(path);
            if (!string.IsNullOrEmpty(parent) && !WindowsSecurityPrimitives.VerifyPathNoReparseAndOwnerDacl(parent, ownerSid))
            {
                return (DaemonSettingsState.Unreadable, null);
            }
            if (!WindowsSecurityPrimitives.VerifyPathNoReparseAndOwnerDacl(path, ownerSid))
            {
                return (DaemonSettingsState.Unreadable, null);
            }
        }
        try
        {
            var info = new FileInfo(path);
            if (info.Length > 8 * 1024 * 1024)
            {
                return (DaemonSettingsState.Unreadable, null);
            }
            var bytes = File.ReadAllBytes(path);
            var parsed = DaemonSettingsParser.Parse(bytes);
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

    private static Dictionary<string, string> SnapshotProcessEnvironment()
    {
        var env = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (System.Collections.DictionaryEntry entry in Environment.GetEnvironmentVariables())
        {
            if (entry.Key is string k && entry.Value is string v)
            {
                env[k] = v;
            }
        }
        return env;
    }

    private void ThrowIfDisposed()
    {
        if (_disposed)
        {
            throw new ObjectDisposedException(nameof(DaemonSupervisor));
        }
    }

    public async ValueTask DisposeAsync()
    {
        if (_disposed)
        {
            return;
        }
        _disposed = true;
        StopDesktopHelper();
        await StopDaemonAsync().ConfigureAwait(false);
        _stagedHelper?.Dispose();
        _stagedHelper = null;
    }

    public void Dispose()
    {
        DisposeAsync().AsTask().GetAwaiter().GetResult();
    }
}

internal sealed class ProcessSupervisedWrapper : ISupervisedProcess
{
    private readonly Process _process;
    private bool _disposed;

    public ProcessSupervisedWrapper(Process process)
    {
        _process = process;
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

public sealed class DefaultDaemonProcessLauncher : IDaemonProcessLauncher
{
    public static readonly DefaultDaemonProcessLauncher Instance = new();

    public ISupervisedProcess LaunchProcess(
        string executablePath,
        IReadOnlyList<string> arguments,
        IReadOnlyDictionary<string, string> environment,
        string? workingDirectory,
        JobObjectHandle? jobObject)
    {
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

        var proc = Process.Start(psi)
            ?? throw new InvalidOperationException("Failed to start child process.");
        try
        {
            if (jobObject is not null && OperatingSystem.IsWindows())
            {
                jobObject.AssignProcess(proc);
            }
            return new ProcessSupervisedWrapper(proc);
        }
        catch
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
            throw;
        }
    }
}
