#nullable enable

using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using System.Text;
using Microsoft.Win32.SafeHandles;

namespace Browxai.Platform.Windows;

/// <summary>What a desktop helper executable in the supervisor's job is running as.</summary>
public enum DesktopHelperJobRole
{
    /// <summary>Serves one desktop session on its own pipe.</summary>
    DesktopHelper,

    /// <summary>Carries the daemon's traffic to a pipe.</summary>
    PipeRelay,
}

/// <summary>A helper process found in the supervisor's job, held by an open handle.</summary>
public interface IDesktopHelperJobProcess : IDisposable
{
    int Pid { get; }
    DesktopHelperJobRole Role { get; }

    /// <summary>The pipe a desktop helper serves, or the pipe a relay connects to.</summary>
    string PipeName { get; }
    bool HasExited { get; }
    void Terminate();
}

/// <summary>Injectable search for the helper processes the daemon started.</summary>
public interface IDesktopHelperJobScanner
{
    /// <summary>
    /// Returns helpers and relays whose PID is not in <paramref name="heldPids"/>. The caller disposes them.
    /// </summary>
    IReadOnlyList<IDesktopHelperJobProcess> Scan(
        JobObjectHandle? job,
        int daemonPid,
        ulong? daemonStartTime100ns,
        IReadOnlySet<int> heldPids);
}

/// <summary>Facts read from an open handle about a process in the supervisor's job.</summary>
internal readonly record struct HelperProcessFacts(
    string? ImagePath,
    RelayPeerFacts Peer,
    string? CommandLine);

internal readonly record struct HelperJobMatch(DesktopHelperJobRole Role, string PipeName);

/// <summary>
/// Finds the desktop helpers the daemon started inside the supervisor's job. A standing helper reached
/// through <c>BROWX_DESKTOP_HELPER_PIPE</c> runs outside the job, so it is never found or stopped here.
/// </summary>
public sealed class DesktopHelperJobScanner : IDesktopHelperJobScanner
{
    public static readonly DesktopHelperJobScanner Instance = new();

    private const uint ProcessTerminate = 0x0001;
    private const uint Synchronize = 0x00100000;
    private const uint WaitObject0 = 0;
    private const int ProcessCommandLineInformationClass = 60;
    private const int MaxImagePathChars = 32_768;

    public IReadOnlyList<IDesktopHelperJobProcess> Scan(
        JobObjectHandle? job,
        int daemonPid,
        ulong? daemonStartTime100ns,
        IReadOnlySet<int> heldPids)
    {
        ArgumentNullException.ThrowIfNull(heldPids);
        if (!OperatingSystem.IsWindows() || job is null || daemonPid <= 0 || daemonStartTime100ns is not { } daemonStart)
        {
            return [];
        }
        return ScanJob(job, daemonPid, daemonStart, heldPids);
    }

    /// <summary>
    /// Returns the role of a helper the daemon started, or null for every other process. The supervisor
    /// holds the daemon's process handle, so the daemon's PID cannot belong to another process.
    /// </summary>
    internal static HelperJobMatch? Classify(HelperProcessFacts facts, uint daemonPid, ulong daemonStartTime100ns)
    {
        if (!IsHelperImage(facts.ImagePath)
            || OperatorRelayPeerCheck.Evaluate(facts.Peer, daemonPid, daemonStartTime100ns) is not null)
        {
            return null;
        }
        var arguments = SplitArguments(facts.CommandLine);
        if (arguments.Count >= 2 && arguments[0] == "--socket" && arguments[1].Length > 0)
        {
            return new HelperJobMatch(DesktopHelperJobRole.DesktopHelper, arguments[1]);
        }
        if (arguments.Count >= 3 && arguments[0] == "pipe-connect" && arguments[1] == "--pipe" && arguments[2].Length > 0)
        {
            return new HelperJobMatch(DesktopHelperJobRole.PipeRelay, arguments[2]);
        }
        return null;
    }

    internal static bool IsHelperImage(string? imagePath)
    {
        if (string.IsNullOrEmpty(imagePath))
        {
            return false;
        }
        var name = imagePath[(imagePath.LastIndexOfAny(['\\', '/']) + 1)..];
        return string.Equals(name, HelperBinaryVerifier.HelperExecutableFileName, StringComparison.OrdinalIgnoreCase);
    }

    /// <summary>Arguments after the program name, split on blanks with Windows quotes and backslash escapes.</summary>
    internal static List<string> SplitArguments(string? commandLine)
    {
        var arguments = new List<string>();
        if (string.IsNullOrEmpty(commandLine))
        {
            return arguments;
        }

        var i = 0;
        var inQuotes = false;
        for (; i < commandLine.Length && (inQuotes || !IsBlank(commandLine[i])); i++)
        {
            if (commandLine[i] == '"')
            {
                inQuotes = !inQuotes;
            }
        }

        while (true)
        {
            while (i < commandLine.Length && IsBlank(commandLine[i]))
            {
                i++;
            }
            if (i >= commandLine.Length)
            {
                return arguments;
            }

            var current = new StringBuilder();
            inQuotes = false;
            while (i < commandLine.Length && (inQuotes || !IsBlank(commandLine[i])))
            {
                var backslashes = 0;
                while (i < commandLine.Length && commandLine[i] == '\\')
                {
                    backslashes++;
                    i++;
                }
                if (i < commandLine.Length && commandLine[i] == '"')
                {
                    current.Append('\\', backslashes / 2);
                    if (backslashes % 2 == 1)
                    {
                        current.Append('"');
                    }
                    else
                    {
                        inQuotes = !inQuotes;
                    }
                    i++;
                }
                else if (backslashes > 0)
                {
                    current.Append('\\', backslashes);
                }
                else
                {
                    current.Append(commandLine[i]);
                    i++;
                }
            }
            arguments.Add(current.ToString());
        }
    }

    private static bool IsBlank(char c) => c is ' ' or '\t';

    [SupportedOSPlatform("windows")]
    private static List<IDesktopHelperJobProcess> ScanJob(
        JobObjectHandle job,
        int daemonPid,
        ulong daemonStartTime100ns,
        IReadOnlySet<int> heldPids)
    {
        var found = new List<IDesktopHelperJobProcess>();
        var pathBuffer = new char[MaxImagePathChars];
        foreach (var pid in job.ListProcessIds())
        {
            if (pid == daemonPid || heldPids.Contains(pid))
            {
                continue;
            }
            var rawHandle = WindowsSecurityPrimitives.NativeMethods.OpenProcess(
                WindowsSecurityPrimitives.NativeMethods.ProcessQueryLimitedInformation | ProcessTerminate | Synchronize,
                false,
                (uint)pid);
            if (rawHandle == IntPtr.Zero)
            {
                // The process has exited or does not allow access.
                continue;
            }

            // The PID can be reused between the listing and the open, so every fact comes from the handle.
            var process = new SafeProcessHandle(rawHandle, ownsHandle: true);
            var imagePath = TryReadImagePath(process, pathBuffer);
            var match = IsHelperImage(imagePath)
                ? Classify(
                    new HelperProcessFacts(
                        imagePath,
                        new RelayPeerFacts(
                            InSupervisorJob: job.ContainsProcess(process),
                            ParentPid: OperatorRelayPeerCheck.TryReadParentPid(process),
                            DaemonStartTime100ns: daemonStartTime100ns,
                            RelayStartTime100ns: WindowsSecurityPrimitives.GetProcessCreationTime100ns(process.DangerousGetHandle()) ?? 0),
                        TryReadCommandLine(process)),
                    (uint)daemonPid,
                    daemonStartTime100ns)
                : null;
            if (match is { } helper)
            {
                found.Add(new JobProcess(process, pid, helper));
            }
            else
            {
                process.Dispose();
            }
        }
        return found;
    }

    [SupportedOSPlatform("windows")]
    private static string? TryReadImagePath(SafeProcessHandle process, char[] buffer)
    {
        var length = (uint)buffer.Length;
        return QueryFullProcessImageNameW(process, 0, buffer, ref length)
            ? new string(buffer, 0, (int)length)
            : null;
    }

    /// <summary>Reads the <c>UNICODE_STRING</c> and the text that follows it in the same buffer.</summary>
    [SupportedOSPlatform("windows")]
    private static string? TryReadCommandLine(SafeProcessHandle process)
    {
        var size = (2 * IntPtr.Size) + ushort.MaxValue + 1;
        var buffer = Marshal.AllocHGlobal(size);
        try
        {
            if (NtQueryInformationProcess(process, ProcessCommandLineInformationClass, buffer, (uint)size, out _) != 0)
            {
                return null;
            }
            var byteLength = unchecked((ushort)Marshal.ReadInt16(buffer));
            var text = Marshal.ReadIntPtr(buffer, IntPtr.Size);
            return text == IntPtr.Zero ? null : Marshal.PtrToStringUni(text, byteLength / sizeof(char));
        }
        finally
        {
            Marshal.FreeHGlobal(buffer);
        }
    }

    [SupportedOSPlatform("windows")]
    private sealed class JobProcess(SafeProcessHandle process, int pid, HelperJobMatch match) : IDesktopHelperJobProcess
    {
        public int Pid { get; } = pid;
        public DesktopHelperJobRole Role { get; } = match.Role;
        public string PipeName { get; } = match.PipeName;
        public bool HasExited => process.IsClosed || WaitForSingleObject(process, 0) == WaitObject0;

        public void Terminate()
        {
            if (!HasExited)
            {
                _ = TerminateProcess(process, 1);
            }
        }

        public void Dispose() => process.Dispose();
    }

    [DllImport("kernel32.dll", ExactSpelling = true, SetLastError = true, CharSet = CharSet.Unicode)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool QueryFullProcessImageNameW(
        SafeProcessHandle hProcess,
        uint dwFlags,
        [Out] char[] lpExeName,
        ref uint lpdwSize);

    [DllImport("ntdll.dll", ExactSpelling = true)]
    private static extern int NtQueryInformationProcess(
        SafeProcessHandle processHandle,
        int processInformationClass,
        IntPtr processInformation,
        uint processInformationLength,
        out uint returnLength);

    [DllImport("kernel32.dll", ExactSpelling = true, SetLastError = true)]
    private static extern uint WaitForSingleObject(SafeProcessHandle hHandle, uint dwMilliseconds);

    [DllImport("kernel32.dll", ExactSpelling = true, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool TerminateProcess(SafeProcessHandle hProcess, uint uExitCode);
}
