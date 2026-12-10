#nullable enable

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.Versioning;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Xml;
using Browxai.Core;

namespace Browxai.Platform.Windows;

/// <summary>
/// Injectable MSIX <c>Windows.ApplicationModel.StartupTask</c> adapter seam.
/// </summary>
public interface IMsixStartupTaskBackend
{
    Task<WindowsStartupState> GetStateAsync(string taskId, CancellationToken ct = default);
    Task<WindowsStartupState> RequestEnableAsync(string taskId, CancellationToken ct = default);
    Task<WindowsStartupState> DisableAsync(string taskId, CancellationToken ct = default);
}

/// <summary>
/// Injectable unpackaged Windows Task Scheduler seam enforcing S12 and S17.
/// </summary>
public interface IUnpackagedTaskSchedulerBackend
{
    Task<WindowsStartupState> QueryTaskStateAsync(string taskFullName, CancellationToken ct = default);
    Task<bool> RegisterLeastPrivilegeLogonTaskAsync(ScheduledTaskSpec spec, string currentUserSid, CancellationToken ct = default);
    Task<bool> RemoveLogonTaskAsync(string taskFullName, CancellationToken ct = default);
}

public sealed record StartupApplyResult(
    bool Succeeded,
    WindowsStartupState ResultingState,
    StartupTransitionDecision Decision,
    string? ErrorCode = null);

/// <summary>
/// Windows Start-at-logon registration adapter enforcing <see cref="StartupTaskModel"/>
/// (RFC 0028 sections 6.2, 7.3; S12, S17):
/// - MSIX <c>StartupTask</c> (<c>BrowxaiStartupTask</c>) is the primary path.
/// - Unpackaged Task Scheduler fallback is OFF by default, requires explicit user
///   opt-in, canonical <c>.exe</c> path resolution via <see cref="IWindowsPathResolver"/>,
///   and a single-use SHA-256 digest-bound <see cref="OwnerAuthProof"/>.
/// - Strictly <c>LeastPrivilege</c> (never elevated), zero <c>cmd.exe</c> / shell
///   invocation, absolute <c>%SystemRoot%\System32\schtasks.exe</c> with
///   <see cref="ProcessStartInfo.ArgumentList"/>, and removable without elevation.
/// </summary>
public sealed class StartupRegistration
{
    private readonly StartupRegistrationMode _mode;
    private readonly IMsixStartupTaskBackend? _msixBackend;
    private readonly IUnpackagedTaskSchedulerBackend _taskSchedulerBackend;
    private readonly IWindowsPathResolver _pathResolver;
    private readonly Func<string> _getCurrentUserSid;

    public StartupRegistration(
        StartupRegistrationMode mode,
        IMsixStartupTaskBackend? msixBackend = null,
        IUnpackagedTaskSchedulerBackend? taskSchedulerBackend = null,
        IWindowsPathResolver? pathResolver = null,
        Func<string>? getCurrentUserSid = null)
    {
        _mode = mode;
        _msixBackend = msixBackend;
        _taskSchedulerBackend = taskSchedulerBackend ?? WindowsSchtasksBackend.Instance;
        _pathResolver = pathResolver ?? WindowsPathResolver.Default;
        _getCurrentUserSid = getCurrentUserSid ?? DefaultGetCurrentUserSid;
    }

    public static string UnpackagedTaskFullName =>
        $@"{StartupTaskModel.UnpackagedTaskFolder}\{StartupTaskModel.UnpackagedTaskName}";

    public async Task<WindowsStartupState> QueryStateAsync(CancellationToken ct = default)
    {
        if (_mode == StartupRegistrationMode.MsixStartupTask)
        {
            if (_msixBackend is null)
            {
                return WindowsStartupState.Unavailable;
            }
            return await _msixBackend.GetStateAsync(StartupTaskModel.MsixStartupTaskId, ct).ConfigureAwait(false);
        }

        return await _taskSchedulerBackend.QueryTaskStateAsync(UnpackagedTaskFullName, ct).ConfigureAwait(false);
    }

    /// <summary>
    /// Apply a user-initiated Start-at-logon toggle strictly through
    /// <see cref="StartupTaskModel.PlanToggle"/>.
    /// </summary>
    public async Task<StartupApplyResult> ApplyToggleAsync(
        bool desiredEnabled,
        bool explicitUserOptIn = false,
        string? unpackagedExecutablePath = null,
        OwnerAuthProof? ownerAuthProof = null,
        CancellationToken ct = default)
    {
        var currentState = await QueryStateAsync(ct).ConfigureAwait(false);

        string? resolvedExePath = null;
        if (_mode == StartupRegistrationMode.UnpackagedTaskScheduler && desiredEnabled)
        {
            if (string.IsNullOrWhiteSpace(unpackagedExecutablePath))
            {
                var invalidDecision = StartupTaskModel.PlanToggle(
                    _mode,
                    currentState,
                    desiredEnabled: true,
                    explicitUserOptIn: explicitUserOptIn,
                    unpackagedExecutablePath: null,
                    ownerAuthProof: ownerAuthProof);
                return new StartupApplyResult(false, currentState, invalidDecision, "invalid-executable-path");
            }

            // Resolve junctions/symlinks via GetFinalPathNameByHandle and refuse UNC/ADS/reserved names.
            var resolved = _pathResolver.ResolveFinalCanonicalPath(unpackagedExecutablePath);
            if (!resolved.Ok || resolved.CanonicalPath is null)
            {
                var invalidDecision = StartupTaskModel.PlanToggle(
                    _mode,
                    currentState,
                    desiredEnabled: true,
                    explicitUserOptIn: explicitUserOptIn,
                    unpackagedExecutablePath: null,
                    ownerAuthProof: ownerAuthProof);
                return new StartupApplyResult(false, currentState, invalidDecision, resolved.ErrorCode ?? "invalid-executable-path");
            }
            resolvedExePath = resolved.CanonicalPath;
        }

        var decision = StartupTaskModel.PlanToggle(
            _mode,
            currentState,
            desiredEnabled,
            explicitUserOptIn: explicitUserOptIn,
            unpackagedExecutablePath: resolvedExePath,
            ownerAuthProof: ownerAuthProof);

        if (!decision.IsAllowed)
        {
            return new StartupApplyResult(
                Succeeded: decision.Status == StartupTransitionStatus.NoChange,
                ResultingState: currentState,
                Decision: decision,
                ErrorCode: decision.Status == StartupTransitionStatus.NoChange ? null : decision.Status.ToString());
        }

        switch (decision.PlannedAction)
        {
            case StartupRowActionKind.EnableMsixStartupTask:
            {
                if (_msixBackend is null)
                {
                    return new StartupApplyResult(false, WindowsStartupState.Unavailable, decision, "msix-backend-unavailable");
                }
                var next = await _msixBackend.RequestEnableAsync(StartupTaskModel.MsixStartupTaskId, ct).ConfigureAwait(false);
                return new StartupApplyResult(next == WindowsStartupState.Enabled, next, decision);
            }

            case StartupRowActionKind.DisableMsixStartupTask:
            {
                if (_msixBackend is null)
                {
                    return new StartupApplyResult(false, WindowsStartupState.Unavailable, decision, "msix-backend-unavailable");
                }
                var next = await _msixBackend.DisableAsync(StartupTaskModel.MsixStartupTaskId, ct).ConfigureAwait(false);
                return new StartupApplyResult(next == WindowsStartupState.Disabled, next, decision);
            }

            case StartupRowActionKind.EnableUnpackagedScheduledTask:
            {
                if (decision.TaskSpec is null || decision.TaskSpec.RunLevel != TaskSchedulerRunLevel.LeastPrivilege || decision.TaskSpec.IsElevated)
                {
                    return new StartupApplyResult(false, currentState, decision, "elevation-refused");
                }
                var sid = _getCurrentUserSid();
                if (!WindowsSecurityPrimitives.IsValidSid(sid))
                {
                    return new StartupApplyResult(false, currentState, decision, "invalid-user-sid");
                }
                var ok = await _taskSchedulerBackend
                    .RegisterLeastPrivilegeLogonTaskAsync(decision.TaskSpec, sid, ct)
                    .ConfigureAwait(false);
                var after = ok ? WindowsStartupState.Enabled : currentState;
                return new StartupApplyResult(ok, after, decision, ok ? null : "task-scheduler-register-failed");
            }

            case StartupRowActionKind.RemoveUnpackagedScheduledTask:
            {
                var ok = await _taskSchedulerBackend
                    .RemoveLogonTaskAsync(UnpackagedTaskFullName, ct)
                    .ConfigureAwait(false);
                var after = ok ? WindowsStartupState.Disabled : currentState;
                return new StartupApplyResult(ok, after, decision, ok ? null : "task-scheduler-remove-failed");
            }

            default:
                return new StartupApplyResult(false, currentState, decision, "unsupported-action");
        }
    }

    /// <summary>
    /// Generate strict Windows Task Scheduler 1.2 XML for a standard-user
    /// (<c>LeastPrivilege</c>) per-logon task using <see cref="XmlWriter"/>
    /// (zero XML or shell injection; S12, S17).
    /// </summary>
    public static string BuildLeastPrivilegeTaskXml(ScheduledTaskSpec spec, string currentUserSid)
    {
        ArgumentNullException.ThrowIfNull(spec);
        if (spec.RunLevel != TaskSchedulerRunLevel.LeastPrivilege || spec.IsElevated)
        {
            throw new InvalidOperationException("Scheduled task must strictly use LeastPrivilege.");
        }
        if (!WindowsSecurityPrimitives.IsValidSid(currentUserSid))
        {
            throw new ArgumentException("Invalid Windows SID.", nameof(currentUserSid));
        }
        var canonicalExe = OperatorChannelProtocol.CanonicalizeWindowsPath(spec.ExecutablePath);
        if (canonicalExe is null || !canonicalExe.EndsWith(".exe", StringComparison.OrdinalIgnoreCase))
        {
            throw new ArgumentException("Scheduled task executable must be a canonical .exe path.", nameof(spec));
        }

        const string ns = "http://schemas.microsoft.com/windows/2004/02/mit/task";
        var sb = new StringBuilder();
        var settings = new XmlWriterSettings
        {
            Encoding = Encoding.Unicode,
            Indent = true,
            OmitXmlDeclaration = false,
        };
        using (var writer = XmlWriter.Create(sb, settings))
        {
            writer.WriteStartDocument();
            writer.WriteStartElement("Task", ns);
            writer.WriteAttributeString("version", "1.2");

            writer.WriteStartElement("RegistrationInfo", ns);
            writer.WriteElementString("Description", ns, "Browxai user-opt-in logon startup task (LeastPrivilege)");
            writer.WriteEndElement();

            writer.WriteStartElement("Triggers", ns);
            writer.WriteStartElement("LogonTrigger", ns);
            writer.WriteElementString("Enabled", ns, "true");
            writer.WriteElementString("UserId", ns, currentUserSid.Trim().ToUpperInvariant());
            writer.WriteEndElement();
            writer.WriteEndElement();

            writer.WriteStartElement("Principals", ns);
            writer.WriteStartElement("Principal", ns);
            writer.WriteAttributeString("id", "Author");
            writer.WriteElementString("UserId", ns, currentUserSid.Trim().ToUpperInvariant());
            writer.WriteElementString("LogonType", ns, "InteractiveToken");
            // S12 & S17 hard invariant: ALWAYS LeastPrivilege, NEVER HighestAvailable!
            writer.WriteElementString("RunLevel", ns, "LeastPrivilege");
            writer.WriteEndElement();
            writer.WriteEndElement();

            writer.WriteStartElement("Settings", ns);
            writer.WriteElementString("MultipleInstancesPolicy", ns, "IgnoreNew");
            writer.WriteElementString("DisallowStartIfOnBatteries", ns, "false");
            writer.WriteElementString("StopIfGoingOnBatteries", ns, "false");
            writer.WriteElementString("AllowHardTerminate", ns, "true");
            writer.WriteElementString("StartWhenAvailable", ns, "false");
            writer.WriteElementString("Enabled", ns, "true");
            writer.WriteElementString("Hidden", ns, "false");
            writer.WriteEndElement();

            writer.WriteStartElement("Actions", ns);
            writer.WriteAttributeString("Context", "Author");
            writer.WriteStartElement("Exec", ns);
            writer.WriteElementString("Command", ns, canonicalExe);
            if (!string.IsNullOrWhiteSpace(spec.Arguments))
            {
                writer.WriteElementString("Arguments", ns, spec.Arguments);
            }
            writer.WriteEndElement();
            writer.WriteEndElement();

            writer.WriteEndElement();
            writer.WriteEndDocument();
        }
        return sb.ToString();
    }

    /// <summary>
    /// Resolve absolute <c>%SystemRoot%\System32\schtasks.exe</c> path (never relies on PATH or <c>cmd.exe</c>).
    /// </summary>
    public static string ResolveAbsoluteSchtasksPath(string? systemRootOverride = null)
    {
        var sysRoot = systemRootOverride ?? Environment.GetFolderPath(Environment.SpecialFolder.Windows);
        if (string.IsNullOrWhiteSpace(sysRoot))
        {
            sysRoot = @"C:\Windows";
        }
        return Path.Combine(sysRoot, "System32", "schtasks.exe");
    }

    /// <summary>Build safe argument list for <c>schtasks.exe /Create /TN ... /XML ... /F</c>.</summary>
    public static IReadOnlyList<string> BuildSchtasksCreateArguments(string taskFullName, string xmlFilePath) =>
    [
        "/Create",
        "/TN",
        taskFullName,
        "/XML",
        xmlFilePath,
        "/F",
    ];

    /// <summary>Build safe argument list for <c>schtasks.exe /Delete /TN ... /F</c>.</summary>
    public static IReadOnlyList<string> BuildSchtasksDeleteArguments(string taskFullName) =>
    [
        "/Delete",
        "/TN",
        taskFullName,
        "/F",
    ];

    private static string DefaultGetCurrentUserSid() =>
        OperatingSystem.IsWindows() ? WindowsSecurityPrimitives.GetCurrentUserSid() : string.Empty;
}

public sealed record SchtasksRunResult(
    int ExitCode,
    string Stdout,
    string Stderr,
    bool TimedOut = false);

/// <summary>
/// Live Win32 Task Scheduler adapter invoking absolute <c>%SystemRoot%\System32\schtasks.exe</c>
/// with <see cref="ProcessStartInfo.ArgumentList"/> (zero <c>cmd.exe</c>, zero shell interpolation).
/// </summary>
public sealed class WindowsSchtasksBackend : IUnpackagedTaskSchedulerBackend
{
    public static readonly WindowsSchtasksBackend Instance = new();

    public static WindowsStartupState ClassifySchtasksQueryResult(SchtasksRunResult result)
    {
        ArgumentNullException.ThrowIfNull(result);
        if (result.TimedOut || result.ExitCode < 0)
        {
            return WindowsStartupState.Unknown;
        }
        if (result.ExitCode == 0)
        {
            return WindowsStartupState.Enabled;
        }
        var combined = $"{result.Stderr}\n{result.Stdout}";
        if (combined.Contains("cannot find the file", StringComparison.OrdinalIgnoreCase)
            || combined.Contains("cannot find the path", StringComparison.OrdinalIgnoreCase)
            || combined.Contains("does not exist", StringComparison.OrdinalIgnoreCase)
            || combined.Contains("0x80070002", StringComparison.OrdinalIgnoreCase)
            || combined.Contains("0x80070003", StringComparison.OrdinalIgnoreCase))
        {
            return WindowsStartupState.Disabled;
        }
        // Any unexpected failure (access denied, Task Scheduler service error, policy, etc.)
        // fails closed as Unknown instead of pretending the startup task is Disabled.
        return WindowsStartupState.Unknown;
    }

    public async Task<WindowsStartupState> QueryTaskStateAsync(string taskFullName, CancellationToken ct = default)
    {
        if (!OperatingSystem.IsWindows())
        {
            return WindowsStartupState.Unavailable;
        }
        var result = await RunSchtasksAsync(["/Query", "/TN", taskFullName], ct).ConfigureAwait(false);
        return ClassifySchtasksQueryResult(result);
    }

    public async Task<bool> RegisterLeastPrivilegeLogonTaskAsync(
        ScheduledTaskSpec spec,
        string currentUserSid,
        CancellationToken ct = default)
    {
        if (!OperatingSystem.IsWindows())
        {
            return false;
        }
        var xml = StartupRegistration.BuildLeastPrivilegeTaskXml(spec, currentUserSid);
        var fullName = $@"{spec.TaskFolder}\{spec.TaskName}";
        var tmpDir = Path.Combine(Path.GetTempPath(), $"browxai-task-{Guid.NewGuid():N}");
        var xmlPath = Path.Combine(tmpDir, "task.xml");
        try
        {
            WindowsSecurityPrimitives.CreatePrivateDirectory(tmpDir, currentUserSid);
            WindowsSecurityPrimitives.WritePrivateFileAtomic(xmlPath, Encoding.Unicode.GetBytes(xml), currentUserSid);
            var result = await RunSchtasksAsync(
                StartupRegistration.BuildSchtasksCreateArguments(fullName, xmlPath),
                ct).ConfigureAwait(false);
            return !result.TimedOut && result.ExitCode == 0;
        }
        finally
        {
            try
            {
                if (Directory.Exists(tmpDir))
                {
                    Directory.Delete(tmpDir, recursive: true);
                }
            }
            catch
            {
                // Best-effort cleanup of temp XML.
            }
        }
    }

    public async Task<bool> RemoveLogonTaskAsync(string taskFullName, CancellationToken ct = default)
    {
        if (!OperatingSystem.IsWindows())
        {
            return false;
        }
        var result = await RunSchtasksAsync(
            StartupRegistration.BuildSchtasksDeleteArguments(taskFullName),
            ct).ConfigureAwait(false);
        return !result.TimedOut && result.ExitCode == 0;
    }

    [SupportedOSPlatform("windows")]
    private static async Task<SchtasksRunResult> RunSchtasksAsync(IReadOnlyList<string> args, CancellationToken ct)
    {
        var schtasksPath = StartupRegistration.ResolveAbsoluteSchtasksPath();
        var psi = new ProcessStartInfo
        {
            FileName = schtasksPath,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
        };
        foreach (var arg in args)
        {
            psi.ArgumentList.Add(arg);
        }

        using var proc = Process.Start(psi);
        if (proc is null)
        {
            return new SchtasksRunResult(-1, string.Empty, "schtasks-start-failed");
        }
        using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeoutCts.CancelAfter(TimeSpan.FromSeconds(10));
        try
        {
            // Drain stdout and stderr concurrently before WaitForExitAsync to avoid pipe buffer deadlocks.
            var stdoutTask = proc.StandardOutput.ReadToEndAsync(timeoutCts.Token);
            var stderrTask = proc.StandardError.ReadToEndAsync(timeoutCts.Token);
            await proc.WaitForExitAsync(timeoutCts.Token).ConfigureAwait(false);
            var stdout = await stdoutTask.ConfigureAwait(false);
            var stderr = await stderrTask.ConfigureAwait(false);
            return new SchtasksRunResult(proc.ExitCode, stdout, stderr, TimedOut: false);
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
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
            return new SchtasksRunResult(-1, string.Empty, "schtasks-timeout", TimedOut: true);
        }
    }
}
