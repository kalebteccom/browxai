#nullable enable

using System;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using Microsoft.Win32.SafeHandles;

namespace Browxai.Platform.Windows;

/// <summary>Facts read from open handles about a process that relays the daemon's operator connection.</summary>
internal readonly record struct RelayPeerFacts(
    bool InSupervisorJob,
    uint? ParentPid,
    ulong? DaemonStartTime100ns,
    ulong RelayStartTime100ns);

/// <summary>
/// The daemon reaches the operator pipe through <c>browxai-desktop-helper pipe-connect</c>, so the
/// pipe's client process is that helper. A relay is accepted only when it runs in the supervisor's
/// job object and its parent is the pinned daemon process (PID and creation time).
/// </summary>
internal static class OperatorRelayPeerCheck
{
    internal const string NotInJobCode = "peer-relay-not-in-job";
    internal const string ParentMismatchCode = "peer-relay-parent-mismatch";
    internal const string ParentStartMismatchCode = "peer-relay-parent-start-mismatch";

    private const int ProcessBasicInformationClass = 0;

    /// <summary>
    /// Returns null when the relay is accepted, otherwise a refusal code. Windows records only the
    /// parent's PID, so the relay must also be no older than the daemon that holds that PID now.
    /// </summary>
    internal static string? Evaluate(RelayPeerFacts facts, uint daemonPid, ulong daemonStartTime100ns)
    {
        if (!facts.InSupervisorJob)
        {
            return NotInJobCode;
        }
        if (daemonPid == 0 || facts.ParentPid != daemonPid)
        {
            return ParentMismatchCode;
        }
        if (facts.DaemonStartTime100ns != daemonStartTime100ns
            || facts.RelayStartTime100ns < daemonStartTime100ns)
        {
            return ParentStartMismatchCode;
        }
        return null;
    }

    [SupportedOSPlatform("windows")]
    internal static string? Verify(
        SafeProcessHandle relay,
        ulong relayStartTime100ns,
        JobObjectHandle supervisorJob,
        uint daemonPid,
        ulong daemonStartTime100ns)
    {
        var daemonPtr = WindowsSecurityPrimitives.NativeMethods.OpenProcess(
            WindowsSecurityPrimitives.NativeMethods.ProcessQueryLimitedInformation,
            false,
            daemonPid);
        if (daemonPtr == IntPtr.Zero)
        {
            return ParentMismatchCode;
        }
        using var daemon = new SafeProcessHandle(daemonPtr, ownsHandle: true);
        return Evaluate(
            new RelayPeerFacts(
                InSupervisorJob: supervisorJob.ContainsProcess(relay),
                ParentPid: TryReadParentPid(relay),
                DaemonStartTime100ns: WindowsSecurityPrimitives.GetProcessCreationTime100ns(daemon.DangerousGetHandle()),
                RelayStartTime100ns: relayStartTime100ns),
            daemonPid,
            daemonStartTime100ns);
    }

    [SupportedOSPlatform("windows")]
    internal static uint? TryReadParentPid(SafeProcessHandle process)
    {
        var status = NtQueryInformationProcess(
            process,
            ProcessBasicInformationClass,
            out var info,
            (uint)Marshal.SizeOf<PROCESS_BASIC_INFORMATION>(),
            out _);
        var parent = (ulong)info.InheritedFromUniqueProcessId;
        return status == 0 && parent is > 0 and <= uint.MaxValue ? (uint)parent : null;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PROCESS_BASIC_INFORMATION
    {
        public int ExitStatus;
        public IntPtr PebBaseAddress;
        public UIntPtr AffinityMask;
        public int BasePriority;
        public UIntPtr UniqueProcessId;
        public UIntPtr InheritedFromUniqueProcessId;
    }

    [DllImport("ntdll.dll", ExactSpelling = true)]
    private static extern int NtQueryInformationProcess(
        SafeProcessHandle processHandle,
        int processInformationClass,
        out PROCESS_BASIC_INFORMATION processInformation,
        uint processInformationLength,
        out uint returnLength);
}
