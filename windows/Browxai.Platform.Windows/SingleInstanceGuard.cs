#nullable enable

using System;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using Microsoft.Win32.SafeHandles;

namespace Browxai.Platform.Windows;

/// <summary>
/// Outcome of acquiring the per-user single-instance mutex.
/// </summary>
public enum SingleInstanceAcquireStatus
{
    /// <summary>This process created and owns the mutex as the primary instance.</summary>
    Primary,

    /// <summary>An existing mutex owned by the current user SID already exists (benign secondary launch).</summary>
    SecondaryExistingSameUser,

    /// <summary>
    /// Fail-closed refusal: the mutex already exists but its kernel object owner SID did not
    /// match the current user (or owner verification failed). Callers MUST refuse to treat this
    /// as a benign secondary launch.
    /// </summary>
    RefusedForeignOwner,
}

/// <summary>
/// Per-user, per-session Windows single-instance named mutex
/// (<c>Local\BrowxaiApp-&lt;sid-hash&gt;</c>) with a protected owner-only <c>D:P</c>
/// DACL so a second launch activates the existing instance cleanly and never
/// starts a duplicate operator pipe or daemon supervisor (RFC 0028 W2c).
///
/// Threat note: squatting this deterministic mutex name from another same-user
/// process is DoS-only (preventing a secondary launch from becoming primary); it
/// cannot intercept the operator pipe or daemon socket because those use fresh
/// per-start CSPRNG nonces, <c>FILE_FLAG_FIRST_PIPE_INSTANCE</c>, peer PID +
/// creation-time pinning, and mutual HMAC authentication. On <c>ERROR_ALREADY_EXISTS</c>,
/// the existing mutex kernel object's owner SID is verified against the current user SID
/// and any mismatch fails closed with <see cref="SingleInstanceAcquireStatus.RefusedForeignOwner"/>.
/// </summary>
public sealed class SingleInstanceGuard : IDisposable
{
    public const string ForeignOwnerSquatErrorCode = "mutex-foreign-owner-squat";
    private const int ErrorAlreadyExists = 183;

    private readonly SafeWaitHandle? _mutexHandle;
    private bool _disposed;

    public string MutexName { get; }
    public SingleInstanceAcquireStatus Status { get; }
    public bool IsPrimaryInstance => Status == SingleInstanceAcquireStatus.Primary;
    public bool ExistingOwnerMatchesCurrentUser { get; }
    public bool IsRefusedForeignOwner => Status == SingleInstanceAcquireStatus.RefusedForeignOwner;
    public string? ErrorCode => IsRefusedForeignOwner ? ForeignOwnerSquatErrorCode : null;

    private SingleInstanceGuard(
        string mutexName,
        SingleInstanceAcquireStatus status,
        bool existingOwnerMatchesCurrentUser,
        SafeWaitHandle? handle)
    {
        MutexName = mutexName;
        Status = status;
        ExistingOwnerMatchesCurrentUser = existingOwnerMatchesCurrentUser;
        _mutexHandle = handle;
    }

    /// <summary>
    /// Pure classification of <c>CreateMutexW</c> + kernel owner-SID verification so callers
    /// and unit tests verify fail-closed refusal when an existing mutex is not owned by the current user.
    /// </summary>
    public static SingleInstanceAcquireStatus ClassifyAcquireOutcome(
        bool alreadyExists,
        bool ownerMatchesCurrentUser)
    {
        if (!alreadyExists)
        {
            return SingleInstanceAcquireStatus.Primary;
        }
        return ownerMatchesCurrentUser
            ? SingleInstanceAcquireStatus.SecondaryExistingSameUser
            : SingleInstanceAcquireStatus.RefusedForeignOwner;
    }

    public static string BuildMutexName(string userSid, string? suffix = null)
    {
        var sidHash = WindowsSecurityPrimitives.ComputeSidHash(userSid);
        if (string.IsNullOrWhiteSpace(suffix))
        {
            return $@"Local\BrowxaiApp-{sidHash}";
        }
        return $@"Local\BrowxaiApp-{sidHash}-{suffix}";
    }

    [SupportedOSPlatform("windows")]
    public static SingleInstanceGuard Acquire(string? suffix = null)
    {
        if (!OperatingSystem.IsWindows())
        {
            throw new PlatformNotSupportedException("SingleInstanceGuard requires Windows.");
        }

        var sid = WindowsSecurityPrimitives.GetCurrentUserSid();
        var mutexName = BuildMutexName(sid, suffix);
        var sddl = WindowsSecurityPrimitives.BuildMutexOwnerAndDaclSddl(sid);
        using var sd = WindowsSecurityPrimitives.CreateSecurityDescriptorFromSddl(sddl);
        var sa = new WindowsSecurityPrimitives.NativeMethods.SECURITY_ATTRIBUTES
        {
            nLength = Marshal.SizeOf<WindowsSecurityPrimitives.NativeMethods.SECURITY_ATTRIBUTES>(),
            lpSecurityDescriptor = sd.DangerousGetHandle(),
            bInheritHandle = false,
        };

        var ptr = CreateMutexW(ref sa, bInitialOwner: true, mutexName);
        var lastErr = Marshal.GetLastWin32Error();
        if (ptr == IntPtr.Zero)
        {
            throw new InvalidOperationException($"CreateMutexW failed (err={lastErr}).");
        }

        var safeHandle = new SafeWaitHandle(ptr, ownsHandle: true);
        if (lastErr == ErrorAlreadyExists)
        {
            var ownerMatches = false;
            try
            {
                var existingSddl = WindowsSecurityPrimitives.ReadHandleOwnerAndDaclSddl(
                    safeHandle,
                    WindowsSecurityPrimitives.NativeMethods.SeKernelObject);
                ownerMatches = WindowsSecurityPrimitives.ValidateRequiredOwnerSid(existingSddl, sid);
            }
            catch
            {
                ownerMatches = false;
            }
            safeHandle.Dispose();
            var status = ClassifyAcquireOutcome(alreadyExists: true, ownerMatchesCurrentUser: ownerMatches);
            return new SingleInstanceGuard(
                mutexName,
                status: status,
                existingOwnerMatchesCurrentUser: ownerMatches,
                handle: null);
        }

        return new SingleInstanceGuard(
            mutexName,
            status: SingleInstanceAcquireStatus.Primary,
            existingOwnerMatchesCurrentUser: true,
            handle: safeHandle);
    }

    public void Dispose()
    {
        if (_disposed)
        {
            return;
        }
        _disposed = true;
        if (_mutexHandle is not null && !_mutexHandle.IsInvalid && !_mutexHandle.IsClosed)
        {
            if (IsPrimaryInstance && OperatingSystem.IsWindows())
            {
                _ = ReleaseMutex(_mutexHandle.DangerousGetHandle());
            }
            _mutexHandle.Dispose();
        }
    }

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr CreateMutexW(
        ref WindowsSecurityPrimitives.NativeMethods.SECURITY_ATTRIBUTES lpMutexAttributes,
        [MarshalAs(UnmanagedType.Bool)] bool bInitialOwner,
        string lpName);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool ReleaseMutex(IntPtr hMutex);
}
