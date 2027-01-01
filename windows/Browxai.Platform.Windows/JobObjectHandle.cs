#nullable enable

using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using Microsoft.Win32.SafeHandles;

namespace Browxai.Platform.Windows;

/// <summary>
/// Win32 Job Object configured with <c>JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE</c> so
/// exiting or crashing the host app never leaves orphaned <c>node.exe</c> or
/// desktop-helper child processes holding pipes (RFC 0028 section 7.3; S12).
/// </summary>
public sealed class JobObjectHandle : SafeHandleZeroOrMinusOneIsInvalid
{
    private const int JobObjectExtendedLimitInformationClass = 9;
    private const uint JobObjectLimitKillOnJobClose = 0x00002000;
    private const uint JobObjectLimitDieOnUnhandledException = 0x00000400;

    private JobObjectHandle(IntPtr preexistingHandle) : base(ownsHandle: true)
    {
        SetHandle(preexistingHandle);
    }

    /// <summary>
    /// Create a new anonymous Job Object with <c>JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE</c>
    /// enabled (zero elevation required).
    /// </summary>
    [SupportedOSPlatform("windows")]
    public static JobObjectHandle CreateKillOnClose()
    {
        if (!OperatingSystem.IsWindows())
        {
            throw new PlatformNotSupportedException("JobObjectHandle requires Windows.");
        }

        var ptr = CreateJobObjectW(IntPtr.Zero, null);
        if (ptr == IntPtr.Zero)
        {
            throw new InvalidOperationException($"CreateJobObjectW failed (err={Marshal.GetLastWin32Error()}).");
        }

        var job = new JobObjectHandle(ptr);
        try
        {
            var info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION
            {
                BasicLimitInformation = new JOBOBJECT_BASIC_LIMIT_INFORMATION
                {
                    LimitFlags = JobObjectLimitKillOnJobClose | JobObjectLimitDieOnUnhandledException,
                },
            };
            var size = (uint)Marshal.SizeOf<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>();
            var buf = Marshal.AllocHGlobal((int)size);
            try
            {
                Marshal.StructureToPtr(info, buf, fDeleteOld: false);
                if (!SetInformationJobObject(
                        job.DangerousGetHandle(),
                        JobObjectExtendedLimitInformationClass,
                        buf,
                        size))
                {
                    throw new InvalidOperationException(
                        $"SetInformationJobObject(KILL_ON_JOB_CLOSE) failed (err={Marshal.GetLastWin32Error()}).");
                }
            }
            finally
            {
                Marshal.FreeHGlobal(buf);
            }
            return job;
        }
        catch
        {
            job.Dispose();
            throw;
        }
    }

    [SupportedOSPlatform("windows")]
    public void AssignProcess(Process process)
    {
        ArgumentNullException.ThrowIfNull(process);
        AssignProcessHandle(process.Handle);
    }

    [SupportedOSPlatform("windows")]
    public void AssignProcessHandle(IntPtr processHandle)
    {
        if (IsClosed || IsInvalid)
        {
            throw new ObjectDisposedException(nameof(JobObjectHandle));
        }
        if (processHandle == IntPtr.Zero)
        {
            throw new ArgumentException("Process handle is invalid.", nameof(processHandle));
        }
        if (!AssignProcessToJobObject(DangerousGetHandle(), processHandle))
        {
            throw new InvalidOperationException(
                $"AssignProcessToJobObject failed (err={Marshal.GetLastWin32Error()}).");
        }
    }

    /// <summary>True when <paramref name="process"/> runs in this job or in a job nested under it.</summary>
    [SupportedOSPlatform("windows")]
    internal bool ContainsProcess(SafeProcessHandle process)
    {
        try
        {
            return IsProcessInJob(process, this, out var inJob) && inJob;
        }
        catch (ObjectDisposedException)
        {
            return false;
        }
    }

    [SupportedOSPlatform("windows")]
    public void TerminateAll(uint exitCode = 1)
    {
        if (IsClosed || IsInvalid)
        {
            return;
        }
        _ = TerminateJobObject(DangerousGetHandle(), exitCode);
    }

    protected override bool ReleaseHandle() => CloseHandle(handle);

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_BASIC_LIMIT_INFORMATION
    {
        public long PerProcessUserTimeLimit;
        public long PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize;
        public UIntPtr MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public IntPtr Affinity;
        public uint PriorityClass;
        public uint SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct IO_COUNTERS
    {
        public ulong ReadOperationCount;
        public ulong WriteOperationCount;
        public ulong OtherOperationCount;
        public ulong ReadTransferCount;
        public ulong WriteTransferCount;
        public ulong OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
    {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
        public IO_COUNTERS IoInfo;
        public UIntPtr ProcessMemoryLimit;
        public UIntPtr JobMemoryLimit;
        public UIntPtr PeakProcessMemoryUsed;
        public UIntPtr PeakJobMemoryUsed;
    }

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr CreateJobObjectW(IntPtr lpJobAttributes, string? lpName);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetInformationJobObject(
        IntPtr hJob,
        int JobObjectInfoClass,
        IntPtr lpJobObjectInfo,
        uint cbJobObjectInfoLength);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool IsProcessInJob(
        SafeProcessHandle ProcessHandle,
        JobObjectHandle JobHandle,
        [MarshalAs(UnmanagedType.Bool)] out bool Result);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool TerminateJobObject(IntPtr hJob, uint uExitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CloseHandle(IntPtr hObject);
}
