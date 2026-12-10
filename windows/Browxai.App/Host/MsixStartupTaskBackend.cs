#nullable enable

using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;
using Browxai.Core;
using Browxai.Platform.Windows;
using Windows.ApplicationModel;

namespace Browxai.App.Host;

/// <summary>
/// Runtime packaging detector and MSIX <see cref="StartupTask"/> backend implementing
/// <see cref="IMsixStartupTaskBackend"/> (RFC 0028 sections 4.1, 6.2; S12, S17).
/// </summary>
public sealed class MsixStartupTaskBackend : IMsixStartupTaskBackend
{
    private const int ErrorSuccess = 0;
    private const int ErrorInsufficientBuffer = 122;

    public static readonly MsixStartupTaskBackend Instance = new();

    /// <summary>
    /// Detect whether the running process has an MSIX package identity via
    /// <c>GetCurrentPackageFamilyName</c> and return its runtime self-app identity
    /// for RFC 0028 section 4.1 built-in self-app Permaban checks.
    /// </summary>
    public static (StartupRegistrationMode Mode, WindowsRuntimeSelfIdentity? SelfIdentity) DetectPackagingAndSelfIdentity()
    {
        var pfn = TryGetCurrentPackageFamilyName();
        string? installRoot = null;
        try
        {
            var baseDir = AppContext.BaseDirectory;
            if (!string.IsNullOrWhiteSpace(baseDir))
            {
                installRoot = Path.TrimEndingDirectorySeparator(Path.GetFullPath(baseDir));
            }
        }
        catch
        {
            installRoot = null;
        }

        if (!string.IsNullOrEmpty(pfn))
        {
            return (
                StartupRegistrationMode.MsixStartupTask,
                new WindowsRuntimeSelfIdentity(PackageFamilyName: pfn, PackageRootPath: installRoot));
        }

        return (
            StartupRegistrationMode.UnpackagedTaskScheduler,
            installRoot is not null
                ? new WindowsRuntimeSelfIdentity(PackageFamilyName: null, InstallRootPath: installRoot)
                : null);
    }

    public async Task<WindowsStartupState> GetStateAsync(string taskId, CancellationToken ct = default)
    {
        try
        {
            var task = await StartupTask.GetAsync(taskId).AsTask(ct).ConfigureAwait(false);
            return MapState(task.State);
        }
        catch
        {
            return WindowsStartupState.Unavailable;
        }
    }

    public async Task<WindowsStartupState> RequestEnableAsync(string taskId, CancellationToken ct = default)
    {
        try
        {
            var task = await StartupTask.GetAsync(taskId).AsTask(ct).ConfigureAwait(false);
            var next = await task.RequestEnableAsync().AsTask(ct).ConfigureAwait(false);
            return MapState(next);
        }
        catch
        {
            return WindowsStartupState.Unavailable;
        }
    }

    public async Task<WindowsStartupState> DisableAsync(string taskId, CancellationToken ct = default)
    {
        try
        {
            var task = await StartupTask.GetAsync(taskId).AsTask(ct).ConfigureAwait(false);
            task.Disable();
            return MapState(task.State);
        }
        catch
        {
            return WindowsStartupState.Unavailable;
        }
    }

    private static WindowsStartupState MapState(StartupTaskState state) => state switch
    {
        StartupTaskState.Disabled => WindowsStartupState.Disabled,
        StartupTaskState.DisabledByUser => WindowsStartupState.DisabledByUser,
        StartupTaskState.Enabled => WindowsStartupState.Enabled,
        StartupTaskState.DisabledByPolicy => WindowsStartupState.DisabledByPolicy,
        StartupTaskState.EnabledByPolicy => WindowsStartupState.EnabledByPolicy,
        _ => WindowsStartupState.Unknown,
    };

    private static string? TryGetCurrentPackageFamilyName()
    {
        try
        {
            uint length = 0;
            var rc = GetCurrentPackageFamilyName(ref length, null);
            if (rc != ErrorInsufficientBuffer || length == 0 || length > 256)
            {
                return null;
            }
            var buffer = new char[length];
            rc = GetCurrentPackageFamilyName(ref length, buffer);
            if (rc != ErrorSuccess)
            {
                return null;
            }
            var nul = Array.IndexOf(buffer, '\0');
            return nul >= 0 ? new string(buffer, 0, nul) : new string(buffer);
        }
        catch
        {
            return null;
        }
    }

    [DllImport("kernel32.dll", ExactSpelling = true, CharSet = CharSet.Unicode)]
    private static extern int GetCurrentPackageFamilyName(ref uint packageFamilyNameLength, [Out] char[]? packageFamilyName);
}
