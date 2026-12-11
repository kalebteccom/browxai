#nullable enable

using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using System.Text;
using Browxai.Core;
using Microsoft.Win32.SafeHandles;

namespace Browxai.Platform.Windows;

public sealed record WindowsCommandLinkInstallResult(
    bool Ok,
    bool Changed,
    bool AlreadyInstalled,
    string? InstalledPath = null,
    bool UserPathUpdated = false,
    bool Repaired = false,
    string? ErrorCode = null,
    string? WarningCode = null)
{
    public static WindowsCommandLinkInstallResult AlreadyReady(string path, string? warningCode = null) =>
        new(true, Changed: false, AlreadyInstalled: true, InstalledPath: path, WarningCode: warningCode);

    public static WindowsCommandLinkInstallResult Installed(
        string path,
        bool userPathUpdated,
        bool repaired = false,
        string? warningCode = null) =>
        new(
            true,
            Changed: true,
            AlreadyInstalled: false,
            InstalledPath: path,
            UserPathUpdated: userPathUpdated,
            Repaired: repaired,
            WarningCode: warningCode);

    public static WindowsCommandLinkInstallResult Fail(string errorCode) =>
        new(false, Changed: false, AlreadyInstalled: false, ErrorCode: errorCode);
}

public sealed record WindowsCommandLinkUninstallResult(
    bool Ok,
    bool RemovedShim,
    bool UserPathUpdated,
    string? ErrorCode = null)
{
    public static WindowsCommandLinkUninstallResult Success(bool removedShim, bool userPathUpdated) =>
        new(true, removedShim, userPathUpdated, null);

    public static WindowsCommandLinkUninstallResult Partial(bool removedShim, bool userPathUpdated, string errorCode) =>
        new(false, removedShim, userPathUpdated, errorCode);

    public static WindowsCommandLinkUninstallResult Fail(string errorCode) =>
        new(false, false, false, errorCode);
}

/// <summary>
/// Windows Registry value kind for <c>HKCU\Environment\Path</c>.
/// </summary>
public enum UserEnvironmentPathValueKind
{
    String = 1,       // REG_SZ
    ExpandString = 2, // REG_EXPAND_SZ
}

/// <summary>
/// Raw unexpanded snapshot of <c>HKCU\Environment\Path</c> preserving its exact value kind
/// and exact raw UTF-16LE registry bytes for byte-level compare-before-write.
/// </summary>
public sealed record UserEnvironmentPathSnapshot(
    bool Exists,
    string RawValue,
    UserEnvironmentPathValueKind ValueKind,
    bool Readable = true,
    byte[]? RawBytes = null)
{
    public bool MatchesForCompareBeforeWrite(UserEnvironmentPathSnapshot other)
    {
        if (Exists != other.Exists || ValueKind != other.ValueKind)
        {
            return false;
        }
        if (RawBytes is not null && other.RawBytes is not null)
        {
            return RawBytes.AsSpan().SequenceEqual(other.RawBytes.AsSpan());
        }
        return string.Equals(RawValue, other.RawValue, StringComparison.Ordinal);
    }
}

public sealed record UserEnvironmentPathWriteResult(
    bool Ok,
    bool ConcurrentChange = false,
    string? ErrorCode = null)
{
    public static readonly UserEnvironmentPathWriteResult Success = new(true);
    public static readonly UserEnvironmentPathWriteResult ConcurrentModification =
        new(false, ConcurrentChange: true, ErrorCode: "user-path-changed-concurrently");
    public static UserEnvironmentPathWriteResult Fail(string errorCode) =>
        new(false, ConcurrentChange: false, ErrorCode: errorCode);
}

/// <summary>
/// Injectable registry seam for reading Machine + raw User <c>PATH</c> (without expanding
/// <c>%VAR%</c> entries), preserving <c>REG_EXPAND_SZ</c>/<c>REG_SZ</c>, compare-before-write
/// updates to <c>HKCU\Environment\Path</c> only (never Machine <c>PATH</c>), and broadcasting
/// <c>WM_SETTINGCHANGE</c> (<c>"Environment"</c>).
/// </summary>
public interface IUserEnvironmentPathStore
{
    string GetMachinePath();
    UserEnvironmentPathSnapshot ReadMachinePathRaw();
    string GetPathExt();
    UserEnvironmentPathSnapshot ReadUserPathRaw();
    UserEnvironmentPathWriteResult CompareAndWriteUserPath(
        UserEnvironmentPathSnapshot expectedSnapshot,
        string newRawValue,
        UserEnvironmentPathValueKind valueKind);
    void BroadcastEnvironmentChange();
}

/// <summary>
/// Injectable seam for reading <c>IO_REPARSE_TAG_APPEXECLINK</c> reparse point metadata
/// from <c>%LOCALAPPDATA%\Microsoft\WindowsApps\browxai.exe</c>.
/// </summary>
public interface IWindowsAppExecutionAliasInspector
{
    WindowsAppExecLinkData? TryReadAppExecLink(string filePath);
}

public sealed class Win32AppExecutionAliasInspector : IWindowsAppExecutionAliasInspector
{
    public static readonly Win32AppExecutionAliasInspector Default = new();

    private const uint FileShareRead = 0x00000001;
    private const uint FileShareWrite = 0x00000002;
    private const uint FileShareDelete = 0x00000004;
    private const uint OpenExisting = 3;
    private const uint FileFlagOpenReparsePoint = 0x00200000;
    private const uint FileFlagBackupSemantics = 0x02000000;
    private const uint FsctlGetReparsePoint = 0x000900A8;
    private const int MaxReparseBufferBytes = 16384;
    private static readonly IntPtr InvalidHandleValue = new(-1);

    public WindowsAppExecLinkData? TryReadAppExecLink(string filePath)
    {
        if (!OperatingSystem.IsWindows() || string.IsNullOrWhiteSpace(filePath))
        {
            return null;
        }
        return TryReadAppExecLinkWin32(filePath);
    }

    [SupportedOSPlatform("windows")]
    private static WindowsAppExecLinkData? TryReadAppExecLinkWin32(string filePath)
    {
        var rawHandle = CreateFileW(
            filePath,
            dwDesiredAccess: 0,
            dwShareMode: FileShareRead | FileShareWrite | FileShareDelete,
            lpSecurityAttributes: IntPtr.Zero,
            dwCreationDisposition: OpenExisting,
            dwFlagsAndAttributes: FileFlagOpenReparsePoint | FileFlagBackupSemantics,
            hTemplateFile: IntPtr.Zero);
        if (rawHandle == InvalidHandleValue || rawHandle == IntPtr.Zero)
        {
            return null;
        }

        using var handle = new SafeFileHandle(rawHandle, ownsHandle: true);
        var buffer = new byte[MaxReparseBufferBytes];
        if (!DeviceIoControl(
                handle.DangerousGetHandle(),
                FsctlGetReparsePoint,
                IntPtr.Zero,
                0,
                buffer,
                (uint)buffer.Length,
                out var bytesReturned,
                IntPtr.Zero)
            || bytesReturned < 12
            || bytesReturned > buffer.Length)
        {
            return null;
        }

        return CommandLinkModel.TryParseAppExecLinkReparseBuffer(
            buffer.AsSpan(0, checked((int)bytesReturned)),
            out var data)
            ? data
            : null;
    }

    [DllImport("kernel32.dll", ExactSpelling = true, SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr CreateFileW(
        string lpFileName,
        uint dwDesiredAccess,
        uint dwShareMode,
        IntPtr lpSecurityAttributes,
        uint dwCreationDisposition,
        uint dwFlagsAndAttributes,
        IntPtr hTemplateFile);

    [DllImport("kernel32.dll", ExactSpelling = true, SetLastError = true)]
    private static extern bool DeviceIoControl(
        IntPtr hDevice,
        uint dwIoControlCode,
        IntPtr lpInBuffer,
        uint nInBufferSize,
        [Out] byte[] lpOutBuffer,
        uint nOutBufferSize,
        out uint lpBytesReturned,
        IntPtr lpOverlapped);
}

/// <summary>
/// Direct Win32 Registry implementation for <c>HKCU\Environment\Path</c> and
/// <c>HKLM\SYSTEM\CurrentControlSet\Control\Session Manager\Environment\Path</c>:
/// - Reads raw unexpanded <c>REG_EXPAND_SZ</c> / <c>REG_SZ</c> values (never freezing <c>%VAR%</c>).
/// - Defaults to <c>REG_EXPAND_SZ</c> when <c>HKCU\Environment\Path</c> is absent.
/// - Re-reads on the open key handle immediately before writing to detect concurrent edits.
/// - Broadcasts <c>WM_SETTINGCHANGE</c> (<c>"Environment"</c>) with <c>SMTO_ABORTIFHUNG</c>.
/// </summary>
public sealed class WindowsRegistryUserEnvironmentPathStore : IUserEnvironmentPathStore
{
    public static readonly WindowsRegistryUserEnvironmentPathStore Default = new();

    private static readonly IntPtr HKeyCurrentUser = unchecked((IntPtr)0x80000001);
    private static readonly IntPtr HKeyLocalMachine = unchecked((IntPtr)0x80000002);
    private const string UserEnvironmentSubKey = "Environment";
    private const string MachineEnvironmentSubKey = @"SYSTEM\CurrentControlSet\Control\Session Manager\Environment";
    private const string PathValueName = "Path";

    private const uint KeyQueryValue = 0x0001;
    private const uint KeySetValue = 0x0002;
    private const int ErrorSuccess = 0;
    private const int ErrorFileNotFound = 2;
    private const int ErrorMoreData = 234;
    private const int MaxRegQueryRetries = 4;
    private const uint RegSz = 1;
    private const uint RegExpandSz = 2;
    private const uint MaxPathRegistryBytes = 65536;

    internal delegate int RegQueryValueDelegate(out uint valueType, byte[]? buffer, ref uint byteLen);

    private const nint HwndBroadcast = 0xFFFF;
    private const uint WmSettingChange = 0x001A;
    private const uint SmtoAbortIfHung = 0x0002;

    public UserEnvironmentPathSnapshot ReadMachinePathRaw()
    {
        if (!OperatingSystem.IsWindows())
        {
            return new UserEnvironmentPathSnapshot(
                Exists: false,
                RawValue: string.Empty,
                ValueKind: UserEnvironmentPathValueKind.ExpandString,
                Readable: true,
                RawBytes: Array.Empty<byte>());
        }
        return ReadRegistryPathRawWin32(HKeyLocalMachine, MachineEnvironmentSubKey);
    }

    public string GetMachinePath()
    {
        var snap = ReadMachinePathRaw();
        return snap.Readable && snap.Exists ? snap.RawValue : string.Empty;
    }

    public string GetPathExt() =>
        Environment.GetEnvironmentVariable("PATHEXT") ?? ".COM;.EXE;.BAT;.CMD";

    public UserEnvironmentPathSnapshot ReadUserPathRaw()
    {
        if (!OperatingSystem.IsWindows())
        {
            var raw = Environment.GetEnvironmentVariable("PATH") ?? string.Empty;
            return new UserEnvironmentPathSnapshot(
                Exists: raw.Length > 0,
                RawValue: raw,
                ValueKind: UserEnvironmentPathValueKind.ExpandString,
                Readable: true);
        }
        return ReadRegistryPathRawWin32(HKeyCurrentUser, UserEnvironmentSubKey);
    }

    public UserEnvironmentPathWriteResult CompareAndWriteUserPath(
        UserEnvironmentPathSnapshot expectedSnapshot,
        string newRawValue,
        UserEnvironmentPathValueKind valueKind)
    {
        if (!OperatingSystem.IsWindows())
        {
            return UserEnvironmentPathWriteResult.Fail("platform-not-supported");
        }
        return CompareAndWriteUserPathWin32(expectedSnapshot, newRawValue, valueKind);
    }

    public void BroadcastEnvironmentChange()
    {
        if (!OperatingSystem.IsWindows())
        {
            return;
        }
        BroadcastEnvironmentChangeWin32();
    }

    [SupportedOSPlatform("windows")]
    private static UserEnvironmentPathSnapshot ReadRegistryPathRawWin32(IntPtr rootKey, string subKey)
    {
        var openRc = RegOpenKeyExW(rootKey, subKey, 0, KeyQueryValue, out var hKey);
        if (openRc == ErrorFileNotFound)
        {
            return new UserEnvironmentPathSnapshot(
                Exists: false,
                RawValue: string.Empty,
                ValueKind: UserEnvironmentPathValueKind.ExpandString,
                Readable: true);
        }
        if (openRc != ErrorSuccess || hKey == IntPtr.Zero)
        {
            return new UserEnvironmentPathSnapshot(
                Exists: false,
                RawValue: string.Empty,
                ValueKind: UserEnvironmentPathValueKind.ExpandString,
                Readable: false);
        }
        try
        {
            return ReadPathFromOpenKeyWin32(hKey);
        }
        finally
        {
            _ = RegCloseKey(hKey);
        }
    }

    [SupportedOSPlatform("windows")]
    private static UserEnvironmentPathSnapshot ReadPathFromOpenKeyWin32(IntPtr hKey) =>
        ReadRegistryPathWithRetry(
            (out uint valueType, byte[]? buffer, ref uint byteLen) =>
                RegQueryValueExW(hKey, PathValueName, IntPtr.Zero, out valueType, buffer, ref byteLen),
            MaxPathRegistryBytes,
            MaxRegQueryRetries);

    internal static UserEnvironmentPathSnapshot ReadRegistryPathWithRetry(
        RegQueryValueDelegate queryFn,
        uint maxBytes = MaxPathRegistryBytes,
        int maxAttempts = MaxRegQueryRetries)
    {
        uint byteLen = 0;
        var probeRc = queryFn(out var valueType, null, ref byteLen);
        if (probeRc == ErrorFileNotFound)
        {
            return new UserEnvironmentPathSnapshot(
                Exists: false,
                RawValue: string.Empty,
                ValueKind: UserEnvironmentPathValueKind.ExpandString,
                Readable: true,
                RawBytes: Array.Empty<byte>());
        }
        if ((probeRc != ErrorSuccess && probeRc != ErrorMoreData) || byteLen > maxBytes)
        {
            return new UserEnvironmentPathSnapshot(
                Exists: true,
                RawValue: string.Empty,
                ValueKind: UserEnvironmentPathValueKind.ExpandString,
                Readable: false);
        }
        if (valueType is not (RegSz or RegExpandSz))
        {
            return new UserEnvironmentPathSnapshot(
                Exists: true,
                RawValue: string.Empty,
                ValueKind: UserEnvironmentPathValueKind.ExpandString,
                Readable: false);
        }

        var kind = valueType == RegSz
            ? UserEnvironmentPathValueKind.String
            : UserEnvironmentPathValueKind.ExpandString;
        if (byteLen == 0)
        {
            return new UserEnvironmentPathSnapshot(
                Exists: true,
                RawValue: string.Empty,
                ValueKind: kind,
                Readable: true,
                RawBytes: Array.Empty<byte>());
        }

        var attempts = Math.Max(1, maxAttempts);
        for (var attempt = 0; attempt < attempts; attempt++)
        {
            if (byteLen > maxBytes)
            {
                break;
            }
            var allocLen = checked((int)byteLen);
            var data = new byte[allocLen];
            var queryLen = byteLen;
            var readRc = queryFn(out valueType, data, ref queryLen);
            if (readRc == ErrorMoreData)
            {
                if (queryLen == 0 || queryLen > maxBytes)
                {
                    break;
                }
                byteLen = queryLen > byteLen ? queryLen : Math.Min(maxBytes, byteLen + 512u);
                continue;
            }
            if (readRc == ErrorFileNotFound)
            {
                return new UserEnvironmentPathSnapshot(
                    Exists: false,
                    RawValue: string.Empty,
                    ValueKind: UserEnvironmentPathValueKind.ExpandString,
                    Readable: true,
                    RawBytes: Array.Empty<byte>());
            }
            if (readRc != ErrorSuccess || valueType is not (RegSz or RegExpandSz) || queryLen > (uint)data.Length || queryLen > maxBytes)
            {
                break;
            }

            kind = valueType == RegSz
                ? UserEnvironmentPathValueKind.String
                : UserEnvironmentPathValueKind.ExpandString;
            var actualLen = checked((int)queryLen);
            var rawBytes = actualLen == data.Length ? data : data[..actualLen];
            var decodedLen = actualLen & ~1;
            var raw = Encoding.Unicode.GetString(rawBytes, 0, decodedLen).TrimEnd('\0');
            return new UserEnvironmentPathSnapshot(
                Exists: true,
                RawValue: raw,
                ValueKind: kind,
                Readable: true,
                RawBytes: rawBytes);
        }

        return new UserEnvironmentPathSnapshot(
            Exists: true,
            RawValue: string.Empty,
            ValueKind: UserEnvironmentPathValueKind.ExpandString,
            Readable: false);
    }

    [SupportedOSPlatform("windows")]
    private static UserEnvironmentPathWriteResult CompareAndWriteUserPathWin32(
        UserEnvironmentPathSnapshot expectedSnapshot,
        string newRawValue,
        UserEnvironmentPathValueKind valueKind)
    {
        var openRc = RegOpenKeyExW(
            HKeyCurrentUser,
            UserEnvironmentSubKey,
            0,
            KeyQueryValue | KeySetValue,
            out var hKey);
        if (openRc != ErrorSuccess || hKey == IntPtr.Zero)
        {
            return UserEnvironmentPathWriteResult.Fail("user-path-update-failed");
        }
        try
        {
            // Compare-before-write: re-read raw value kind and exact raw registry bytes
            // immediately before RegSetValueExW. Win32 Registry offers no atomic value
            // compare-and-swap primitive, so an unavoidable narrow TOCTOU window remains
            // between this final RegQueryValueExW and RegSetValueExW; any drift observed
            // here fails closed with ConcurrentModification so callers retry cleanly.
            var current = ReadPathFromOpenKeyWin32(hKey);
            if (!current.Readable)
            {
                return UserEnvironmentPathWriteResult.Fail("user-path-unreadable");
            }
            if (!current.MatchesForCompareBeforeWrite(expectedSnapshot))
            {
                return UserEnvironmentPathWriteResult.ConcurrentModification;
            }

            var bytes = Encoding.Unicode.GetBytes(newRawValue + "\0");
            if ((uint)bytes.Length > MaxPathRegistryBytes)
            {
                return UserEnvironmentPathWriteResult.Fail("user-path-too-large");
            }
            var regType = valueKind == UserEnvironmentPathValueKind.String ? RegSz : RegExpandSz;
            var setRc = RegSetValueExW(hKey, PathValueName, 0, regType, bytes, (uint)bytes.Length);
            return setRc == ErrorSuccess
                ? UserEnvironmentPathWriteResult.Success
                : UserEnvironmentPathWriteResult.Fail("user-path-update-failed");
        }
        finally
        {
            _ = RegCloseKey(hKey);
        }
    }

    [SupportedOSPlatform("windows")]
    private static void BroadcastEnvironmentChangeWin32()
    {
        try
        {
            _ = SendMessageTimeoutW(
                HwndBroadcast,
                WmSettingChange,
                UIntPtr.Zero,
                "Environment",
                SmtoAbortIfHung,
                2000,
                out _);
        }
        catch
        {
            // Best-effort notification to Explorer and new terminals.
        }
    }

    [DllImport("advapi32.dll", ExactSpelling = true, CharSet = CharSet.Unicode)]
    private static extern int RegOpenKeyExW(
        IntPtr hKey,
        string lpSubKey,
        uint ulOptions,
        uint samDesired,
        out IntPtr phkResult);

    [DllImport("advapi32.dll", ExactSpelling = true, CharSet = CharSet.Unicode)]
    private static extern int RegQueryValueExW(
        IntPtr hKey,
        string lpValueName,
        IntPtr lpReserved,
        out uint lpType,
        [Out] byte[]? lpData,
        ref uint lpcbData);

    [DllImport("advapi32.dll", ExactSpelling = true, CharSet = CharSet.Unicode)]
    private static extern int RegSetValueExW(
        IntPtr hKey,
        string lpValueName,
        uint reserved,
        uint dwType,
        byte[] lpData,
        uint cbData);

    [DllImport("advapi32.dll", ExactSpelling = true)]
    private static extern int RegCloseKey(IntPtr hKey);

    [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr SendMessageTimeoutW(
        IntPtr hWnd,
        uint msg,
        UIntPtr wParam,
        string lParam,
        uint fuFlags,
        uint uTimeout,
        out UIntPtr lpdwResult);
}

/// <summary>
/// Hardened Windows command-link inspector and safe user-owned shim installer/uninstaller
/// (RFC 0024 section 9; RFC 0028 section 6.4, W4):
/// - Resolves <c>FOLDERID_LocalAppData</c>, <c>FOLDERID_Windows</c>, and
///   <c>FOLDERID_ProgramFiles</c> strictly via Win32 <c>SHGetKnownFolderPath</c>
///   (<see cref="WindowsPathResolver"/>).
/// - Verifies MSIX <c>AppExecutionAlias</c> via <c>FSCTL_GET_REPARSE_POINT</c>
///   (<c>IO_REPARSE_TAG_APPEXECLINK</c>) PFN equality against the app's own Package Family Name.
/// - Iterates <c>PATHEXT</c> in lookup order so foreign <c>browxai.com</c> / <c>.exe</c> /
///   <c>.bat</c> / <c>.cmd</c> entries earlier on PATH are detected as shadowing.
/// - Updates ONLY <c>HKCU\Environment\Path</c> preserving <c>REG_EXPAND_SZ</c> and unexpanded
///   <c>%VAR%</c> entries via compare-before-write with bounded retries and rollback on failure.
/// </summary>
public sealed class WindowsCommandLinkAdapter
{
    public const int MaxShimBytes = 4096;
    public const int MaxUserPathWriteAttempts = 3;
    public const int CombinedPathLegacyWarnLength = 2048;
    public const int CombinedPathHardLimitLength = 32767;

    private readonly string? _localAppDataDir;
    private readonly string? _windowsDir;
    private readonly string? _programFilesDir;
    private readonly string? _tempDir;
    private readonly string? _ownPackageFamilyName;
    private readonly IUserEnvironmentPathStore _pathStore;
    private readonly IWindowsAppExecutionAliasInspector _aliasInspector;
    private readonly IPrivateSettingsFileStore _fileStore;
    private readonly IWindowsPathResolver _pathResolver;
    private readonly Func<string, string> _expandEnvVars;
    private readonly Func<string, bool> _deleteOwnedShimFile;

    public string? WindowsAppsDir =>
        string.IsNullOrWhiteSpace(_localAppDataDir)
            ? null
            : Path.Combine(_localAppDataDir, "Microsoft", "WindowsApps");

    public string? UserBinDir =>
        string.IsNullOrWhiteSpace(_localAppDataDir)
            ? null
            : Path.Combine(_localAppDataDir, "Browxai", "bin");

    public WindowsCommandLinkAdapter(
        string? localAppDataDir = null,
        string? windowsDir = null,
        string? programFilesDir = null,
        string? tempDir = null,
        string? ownPackageFamilyName = null,
        IUserEnvironmentPathStore? pathStore = null,
        IWindowsAppExecutionAliasInspector? aliasInspector = null,
        IPrivateSettingsFileStore? fileStore = null,
        IWindowsPathResolver? pathResolver = null,
        Func<string, string>? expandEnvVars = null,
        Func<string, bool>? deleteOwnedShimFile = null)
    {
        _localAppDataDir = localAppDataDir ?? ResolveKnownLocalAppData();
        _windowsDir = windowsDir ?? ResolveKnownWindowsDir();
        _programFilesDir = programFilesDir ?? ResolveKnownProgramFilesDir();
        _tempDir = tempDir ?? Path.GetTempPath().TrimEnd('\\', '/');
        _ownPackageFamilyName = string.IsNullOrWhiteSpace(ownPackageFamilyName)
            ? null
            : ownPackageFamilyName.Trim();
        _pathStore = pathStore ?? WindowsRegistryUserEnvironmentPathStore.Default;
        _aliasInspector = aliasInspector ?? Win32AppExecutionAliasInspector.Default;
        _fileStore = fileStore ?? WindowsPrivateSettingsFileStore.Default;
        _pathResolver = pathResolver ?? WindowsPathResolver.Default;
        _expandEnvVars = expandEnvVars ?? DefaultExpandEnvVars;
        _deleteOwnedShimFile = deleteOwnedShimFile ?? TryDeleteOwnedShimFile;
    }

    public WindowsCommandLinkInspection Inspect(string? expectedBridgeExePath, string? workspaceDir = null)
    {
        var windowsAppsDir = WindowsAppsDir;
        var userBinDir = UserBinDir;
        var pathExts = CommandLinkModel.ParseWindowsPathExt(_pathStore.GetPathExt());
        var machinePathSnap = _pathStore.ReadMachinePathRaw();
        var machineWarning = machinePathSnap.Readable ? null : "cannot-verify-shadowing";
        var machineRawPath = machinePathSnap.Readable && machinePathSnap.Exists
            ? machinePathSnap.RawValue
            : string.Empty;
        var userPathSnap = _pathStore.ReadUserPathRaw();
        var userRawPath = userPathSnap.Readable ? userPathSnap.RawValue : string.Empty;

        // Walk effective PATH in exact Windows lookup order (Machine PATH then User PATH),
        // expanding %VAR% strictly for lookup (never writing expanded strings back to registry).
        var orderedDirs = CollectOrderedPathDirectories(machineRawPath, userRawPath, _expandEnvVars);
        foreach (var dir in orderedDirs)
        {
            if (string.IsNullOrWhiteSpace(dir) || !Directory.Exists(dir))
            {
                continue;
            }

            foreach (var ext in pathExts)
            {
                var fileName = CommandLinkModel.BinaryName + ext;
                var candidate = Path.Combine(dir, fileName);
                if (!File.Exists(candidate))
                {
                    continue;
                }

                // 1. Verified MSIX AppExecutionAlias in %LOCALAPPDATA%\Microsoft\WindowsApps\browxai.exe
                if (!string.IsNullOrWhiteSpace(windowsAppsDir)
                    && PathsEqual(dir, windowsAppsDir)
                    && string.Equals(ext, ".EXE", StringComparison.OrdinalIgnoreCase)
                    && IsVerifiedOwnAppExecutionAlias(candidate))
                {
                    return new WindowsCommandLinkInspection(
                        WindowsCommandLinkStatusKind.AppExecutionAliasReady,
                        CommandOnPath: true,
                        CommandShadowed: false,
                        ResolvedCommandPath: candidate,
                        TargetBinDirectory: windowsAppsDir,
                        ShadowingDirectory: null,
                        WarningCode: machineWarning);
                }

                // 2. Browxai-managed shim in %LOCALAPPDATA%\Browxai\bin\browxai.cmd
                if (!string.IsNullOrWhiteSpace(userBinDir)
                    && PathsEqual(dir, userBinDir)
                    && string.Equals(ext, ".CMD", StringComparison.OrdinalIgnoreCase)
                    && TryReadManagedShimContent(candidate, out var shimContent))
                {
                    var (canonicalLauncher, launcherErr) = ValidateLauncherExecutable(expectedBridgeExePath);
                    if (launcherErr is not null || string.IsNullOrEmpty(canonicalLauncher))
                    {
                        return new WindowsCommandLinkInspection(
                            WindowsCommandLinkStatusKind.Unavailable,
                            CommandOnPath: false,
                            CommandShadowed: false,
                            ResolvedCommandPath: candidate,
                            TargetBinDirectory: userBinDir,
                            ShadowingDirectory: null,
                            ErrorCode: launcherErr ?? "missing-launcher",
                            WarningCode: machineWarning);
                    }

                    if (CommandLinkModel.IsCurrentManagedWindowsCmdShim(shimContent, canonicalLauncher))
                    {
                        return new WindowsCommandLinkInspection(
                            WindowsCommandLinkStatusKind.UserBinShimReady,
                            CommandOnPath: true,
                            CommandShadowed: false,
                            ResolvedCommandPath: candidate,
                            TargetBinDirectory: userBinDir,
                            ShadowingDirectory: null,
                            WarningCode: machineWarning);
                    }

                    return new WindowsCommandLinkInspection(
                        WindowsCommandLinkStatusKind.UserBinShimNeedsRepair,
                        CommandOnPath: false,
                        CommandShadowed: false,
                        ResolvedCommandPath: candidate,
                        TargetBinDirectory: userBinDir,
                        ShadowingDirectory: null,
                        ErrorCode: "shim-needs-repair",
                        WarningCode: machineWarning);
                }

                // 3. Anything else named browxai.<PATHEXT> earlier on PATH shadows our install: leave it alone!
                return new WindowsCommandLinkInspection(
                    WindowsCommandLinkStatusKind.Shadowed,
                    CommandOnPath: false,
                    CommandShadowed: true,
                    ResolvedCommandPath: candidate,
                    TargetBinDirectory: userBinDir,
                    ShadowingDirectory: dir,
                    ErrorCode: "command-shadowed",
                    WarningCode: machineWarning);
            }
        }

        // No browxai found on PATH: check whether we can safely install into %LOCALAPPDATA%\Browxai\bin.
        if (string.IsNullOrWhiteSpace(userBinDir))
        {
            return new WindowsCommandLinkInspection(
                WindowsCommandLinkStatusKind.Unavailable,
                CommandOnPath: false,
                CommandShadowed: false,
                ResolvedCommandPath: null,
                TargetBinDirectory: null,
                ShadowingDirectory: null,
                ErrorCode: "missing-local-appdata",
                WarningCode: machineWarning);
        }

        if (CommandLinkModel.IsForbiddenWindowsTargetDirectory(
                userBinDir,
                _windowsDir,
                _programFilesDir,
                _tempDir,
                workspaceDir))
        {
            return new WindowsCommandLinkInspection(
                WindowsCommandLinkStatusKind.Unavailable,
                CommandOnPath: false,
                CommandShadowed: false,
                ResolvedCommandPath: null,
                TargetBinDirectory: userBinDir,
                ShadowingDirectory: null,
                ErrorCode: "unsafe-target-directory",
                WarningCode: machineWarning);
        }

        // Refuse if any foreign browxai.<PATHEXT> or unmanaged browxai.cmd already sits in userBinDir.
        if (HasForeignBrowxaiInTargetDir(userBinDir, pathExts))
        {
            return new WindowsCommandLinkInspection(
                WindowsCommandLinkStatusKind.Shadowed,
                CommandOnPath: false,
                CommandShadowed: true,
                ResolvedCommandPath: Path.Combine(userBinDir, CommandLinkModel.WindowsShimFileName),
                TargetBinDirectory: userBinDir,
                ShadowingDirectory: userBinDir,
                ErrorCode: "foreign-file-refused",
                WarningCode: machineWarning);
        }

        var (canonicalExe, exeErr) = ValidateLauncherExecutable(expectedBridgeExePath);
        if (exeErr is not null || string.IsNullOrEmpty(canonicalExe))
        {
            return new WindowsCommandLinkInspection(
                WindowsCommandLinkStatusKind.Unavailable,
                CommandOnPath: false,
                CommandShadowed: false,
                ResolvedCommandPath: null,
                TargetBinDirectory: userBinDir,
                ShadowingDirectory: null,
                ErrorCode: exeErr ?? "missing-launcher",
                WarningCode: machineWarning);
        }

        var existingShimPath = Path.Combine(userBinDir, CommandLinkModel.WindowsShimFileName);
        if (File.Exists(existingShimPath) && TryReadManagedShimContent(existingShimPath, out _))
        {
            return new WindowsCommandLinkInspection(
                WindowsCommandLinkStatusKind.UserBinShimNeedsRepair,
                CommandOnPath: false,
                CommandShadowed: false,
                ResolvedCommandPath: existingShimPath,
                TargetBinDirectory: userBinDir,
                ShadowingDirectory: null,
                ErrorCode: "shim-needs-repair",
                WarningCode: machineWarning);
        }

        return new WindowsCommandLinkInspection(
            WindowsCommandLinkStatusKind.CanInstallUserBinShim,
            CommandOnPath: false,
            CommandShadowed: false,
            ResolvedCommandPath: null,
            TargetBinDirectory: userBinDir,
            ShadowingDirectory: null,
            WarningCode: machineWarning);
    }

    /// <summary>
    /// Install or repair a Browxai-managed <c>browxai.cmd</c> shim inside user-owned
    /// <c>%LOCALAPPDATA%\Browxai\bin</c> (with owner-only <c>O:&lt;sid&gt;D:P</c> NTFS ACL
    /// and zero reparse points) and append that directory to <c>HKCU\Environment\Path</c>
    /// preserving <c>REG_EXPAND_SZ</c> and unexpanded <c>%VAR%</c> entries.
    /// Rolls back a newly created shim if the registry PATH update fails.
    /// </summary>
    public WindowsCommandLinkInstallResult InstallUserCommandLink(
        string? bridgeExePath,
        string? workspaceDir = null)
    {
        var inspection = Inspect(bridgeExePath, workspaceDir);
        if (inspection.Kind is WindowsCommandLinkStatusKind.AppExecutionAliasReady
            or WindowsCommandLinkStatusKind.UserBinShimReady)
        {
            return WindowsCommandLinkInstallResult.AlreadyReady(
                inspection.ResolvedCommandPath ?? string.Empty,
                warningCode: inspection.WarningCode);
        }
        if (inspection.Kind == WindowsCommandLinkStatusKind.Shadowed)
        {
            return WindowsCommandLinkInstallResult.Fail(inspection.ErrorCode ?? "command-shadowed");
        }
        if (inspection.Kind is not (WindowsCommandLinkStatusKind.CanInstallUserBinShim
                or WindowsCommandLinkStatusKind.UserBinShimNeedsRepair)
            || string.IsNullOrWhiteSpace(inspection.TargetBinDirectory))
        {
            return WindowsCommandLinkInstallResult.Fail(inspection.ErrorCode ?? "command-link-unavailable");
        }

        var isRepair = inspection.Kind == WindowsCommandLinkStatusKind.UserBinShimNeedsRepair;
        var (canonicalExe, exeErr) = ValidateLauncherExecutable(bridgeExePath);
        if (exeErr is not null || string.IsNullOrEmpty(canonicalExe))
        {
            return WindowsCommandLinkInstallResult.Fail(exeErr ?? "missing-launcher");
        }

        var shimContent = CommandLinkModel.BuildWindowsCmdShimContent(canonicalExe);
        if (string.IsNullOrEmpty(shimContent))
        {
            return WindowsCommandLinkInstallResult.Fail("invalid-launcher-path");
        }

        var targetDir = inspection.TargetBinDirectory;
        var pathExts = CommandLinkModel.ParseWindowsPathExt(_pathStore.GetPathExt());
        if (OperatingSystem.IsWindows())
        {
            if (!WindowsSecurityPrimitives.VerifyDirectoryChainNoReparse(targetDir))
            {
                return WindowsCommandLinkInstallResult.Fail("reparse-point-refused");
            }
            var sid = WindowsSecurityPrimitives.GetCurrentUserSid();
            if (!WindowsSecurityPrimitives.IsValidSid(sid))
            {
                return WindowsCommandLinkInstallResult.Fail("invalid-user-sid");
            }
            var browxaiParent = Path.GetDirectoryName(targetDir);
            if (!string.IsNullOrEmpty(browxaiParent))
            {
                try
                {
                    WindowsSecurityPrimitives.CreatePrivateDirectory(browxaiParent, sid);
                    WindowsSecurityPrimitives.CreatePrivateDirectory(targetDir, sid);
                }
                catch
                {
                    return WindowsCommandLinkInstallResult.Fail("unsafe-target-directory");
                }
            }
        }

        // Re-check for foreign binaries immediately before writing (TOCTOU defense).
        if (HasForeignBrowxaiInTargetDir(targetDir, pathExts))
        {
            return WindowsCommandLinkInstallResult.Fail("foreign-file-refused");
        }

        var shimPath = Path.Combine(targetDir, CommandLinkModel.WindowsShimFileName);
        var existedBefore = File.Exists(shimPath);
        byte[]? priorManagedBytes = null;
        if (existedBefore)
        {
            var priorRead = _fileStore.ReadBounded(shimPath, MaxShimBytes);
            if (!priorRead.Ok || !priorRead.Exists || priorRead.Bytes is null
                || !CommandLinkModel.IsManagedWindowsCmdShim(Encoding.UTF8.GetString(priorRead.Bytes)))
            {
                return WindowsCommandLinkInstallResult.Fail("foreign-file-refused");
            }
            priorManagedBytes = priorRead.Bytes;
        }

        var shimBytes = Encoding.UTF8.GetBytes(shimContent);
        try
        {
            var writeOutcome = _fileStore.WriteAtomicWithBackup(shimPath, backupPath: null, shimBytes);
            if (writeOutcome.Kind == PostReplaceDaclOutcomeKind.RolledBackToBackup)
            {
                return WindowsCommandLinkInstallResult.Fail(writeOutcome.WarningCode ?? "post-replace-dacl-rolled-back");
            }
        }
        catch (UnauthorizedAccessException)
        {
            return WindowsCommandLinkInstallResult.Fail("file-acl-or-reparse-refused");
        }
        catch
        {
            return WindowsCommandLinkInstallResult.Fail("shim-write-failed");
        }

        var machinePathSnap = _pathStore.ReadMachinePathRaw();
        var machineWarning = inspection.WarningCode ?? (machinePathSnap.Readable ? null : "cannot-verify-shadowing");
        var machineRawForLength = machinePathSnap.Readable && machinePathSnap.Exists
            ? machinePathSnap.RawValue
            : string.Empty;

        var (pathOk, pathChanged, pathErr, pathWarning) = UpdateUserPathWithRetries(
            raw => CommandLinkModel.AppendDirectoryToUserPath(raw, targetDir, _expandEnvVars),
            validateCombinedLength: true,
            machineRawPath: machineRawForLength);
        if (!pathOk)
        {
            // Roll back the shim write cleanly if the registry PATH update failed,
            // surfacing rollback-incomplete if cleanup or restore itself fails.
            var rollbackOk = true;
            if (!existedBefore)
            {
                if (!_deleteOwnedShimFile(shimPath))
                {
                    rollbackOk = false;
                }
            }
            else if (priorManagedBytes is not null)
            {
                try
                {
                    var restoreOutcome = _fileStore.WriteAtomicWithBackup(shimPath, backupPath: null, priorManagedBytes);
                    if (restoreOutcome.Kind == PostReplaceDaclOutcomeKind.RolledBackToBackup)
                    {
                        rollbackOk = false;
                    }
                }
                catch
                {
                    rollbackOk = false;
                }
            }
            if (!rollbackOk)
            {
                return WindowsCommandLinkInstallResult.Fail("rollback-incomplete");
            }
            return WindowsCommandLinkInstallResult.Fail(pathErr ?? "user-path-update-failed");
        }

        var combinedWarning = machineWarning ?? pathWarning;
        return WindowsCommandLinkInstallResult.Installed(
            shimPath,
            pathChanged,
            repaired: isRepair,
            warningCode: combinedWarning);
    }

    /// <summary>
    /// Repair an existing stale managed shim (or install if absent).
    /// </summary>
    public WindowsCommandLinkInstallResult RepairUserCommandLink(
        string? bridgeExePath,
        string? workspaceDir = null) =>
        InstallUserCommandLink(bridgeExePath, workspaceDir);

    /// <summary>
    /// Remove ONLY our own directory entry from <c>HKCU\Environment\Path</c> FIRST,
    /// then delete ONLY our Browxai-managed <c>browxai.cmd</c> shim inside
    /// <c>%LOCALAPPDATA%\Browxai\bin</c>. Never touches foreign scripts or foreign PATH entries.
    /// </summary>
    public WindowsCommandLinkUninstallResult UninstallUserCommandLink()
    {
        var userBinDir = UserBinDir;
        if (string.IsNullOrWhiteSpace(userBinDir))
        {
            return WindowsCommandLinkUninstallResult.Fail("missing-local-appdata");
        }

        var shimPath = Path.Combine(userBinDir, CommandLinkModel.WindowsShimFileName);
        if (File.Exists(shimPath) && !TryReadManagedShimContent(shimPath, out _))
        {
            return WindowsCommandLinkUninstallResult.Fail("foreign-file-refused");
        }

        // 1. Update User PATH first so a registry failure never leaves the shim deleted while PATH still points at it.
        var (pathOk, pathChanged, pathErr, _) = UpdateUserPathWithRetries(
            raw => CommandLinkModel.RemoveDirectoryFromUserPath(raw, userBinDir, _expandEnvVars),
            validateCombinedLength: false,
            machineRawPath: null);
        if (!pathOk)
        {
            return WindowsCommandLinkUninstallResult.Fail(pathErr ?? "user-path-update-failed");
        }

        // 2. Delete the managed shim after User PATH removal, reporting partial state if deletion fails.
        var removedShim = false;
        if (File.Exists(shimPath))
        {
            if (!TryReadManagedShimContent(shimPath, out _))
            {
                return pathChanged
                    ? WindowsCommandLinkUninstallResult.Partial(removedShim: false, userPathUpdated: true, errorCode: "shim-remove-partial")
                    : WindowsCommandLinkUninstallResult.Fail("foreign-file-refused");
            }
            if (!_deleteOwnedShimFile(shimPath))
            {
                return pathChanged
                    ? WindowsCommandLinkUninstallResult.Partial(removedShim: false, userPathUpdated: true, errorCode: "shim-remove-partial")
                    : WindowsCommandLinkUninstallResult.Fail("shim-remove-failed");
            }
            removedShim = true;
        }

        return WindowsCommandLinkUninstallResult.Success(removedShim, pathChanged);
    }

    private (bool Ok, bool Changed, string? ErrorCode, string? WarningCode) UpdateUserPathWithRetries(
        Func<string, (string UpdatedPath, bool Changed)> transform,
        bool validateCombinedLength,
        string? machineRawPath)
    {
        for (var attempt = 0; attempt < MaxUserPathWriteAttempts; attempt++)
        {
            var snap = _pathStore.ReadUserPathRaw();
            if (!snap.Readable)
            {
                return (false, false, "user-path-unreadable", null);
            }

            var (updatedPath, changed) = transform(snap.RawValue);
            string? lengthWarning = null;
            if (validateCombinedLength)
            {
                var combinedLen = ComputeEffectiveCombinedPathLength(machineRawPath, updatedPath, _expandEnvVars);
                if (combinedLen > CombinedPathHardLimitLength || updatedPath.Length > CombinedPathHardLimitLength)
                {
                    return (false, false, "combined-path-too-long", null);
                }
                if (combinedLen > CombinedPathLegacyWarnLength)
                {
                    lengthWarning = "combined-path-exceeds-2048";
                }
            }
            if (!changed)
            {
                return (true, false, null, lengthWarning);
            }

            var targetKind = snap.Exists
                ? snap.ValueKind
                : UserEnvironmentPathValueKind.ExpandString;
            var writeResult = _pathStore.CompareAndWriteUserPath(snap, updatedPath, targetKind);
            if (writeResult.Ok)
            {
                _pathStore.BroadcastEnvironmentChange();
                return (true, true, null, lengthWarning);
            }
            if (!writeResult.ConcurrentChange)
            {
                return (false, false, writeResult.ErrorCode ?? "user-path-update-failed", null);
            }
        }
        return (false, false, "user-path-changed-concurrently", null);
    }

    private static int ComputeEffectiveCombinedPathLength(
        string? machineRaw,
        string userRaw,
        Func<string, string> expandEnvVars)
    {
        var mRaw = (machineRaw ?? string.Empty).TrimEnd(';');
        var uRaw = userRaw ?? string.Empty;
        var combinedRawLen = mRaw.Length > 0 && uRaw.Length > 0
            ? mRaw.Length + 1 + uRaw.Length
            : mRaw.Length + uRaw.Length;

        var mExp = mRaw.Contains('%') ? expandEnvVars(mRaw).TrimEnd(';') : mRaw;
        var uExp = uRaw.Contains('%') ? expandEnvVars(uRaw) : uRaw;
        var combinedExpLen = mExp.Length > 0 && uExp.Length > 0
            ? mExp.Length + 1 + uExp.Length
            : mExp.Length + uExp.Length;

        return Math.Max(combinedRawLen, combinedExpLen);
    }

    private bool IsVerifiedOwnAppExecutionAlias(string aliasPath)
    {
        // Unpackaged builds have no Package Family Name and must never falsely claim an alias.
        if (string.IsNullOrWhiteSpace(_ownPackageFamilyName))
        {
            return false;
        }
        var data = _aliasInspector.TryReadAppExecLink(aliasPath);
        return data is not null
            && string.Equals(data.PackageFamilyName, _ownPackageFamilyName, StringComparison.OrdinalIgnoreCase);
    }

    private bool TryReadManagedShimContent(string shimPath, out string content)
    {
        content = string.Empty;
        var read = _fileStore.ReadBounded(shimPath, MaxShimBytes);
        if (!read.Ok || !read.Exists || read.Bytes is null || read.Bytes.Length == 0)
        {
            return false;
        }
        var text = Encoding.UTF8.GetString(read.Bytes);
        if (!CommandLinkModel.IsManagedWindowsCmdShim(text))
        {
            return false;
        }
        content = text;
        return true;
    }

    private bool HasForeignBrowxaiInTargetDir(string targetDir, IReadOnlyList<string> pathExts)
    {
        if (!Directory.Exists(targetDir))
        {
            return false;
        }
        foreach (var ext in pathExts)
        {
            var candidate = Path.Combine(targetDir, CommandLinkModel.BinaryName + ext);
            if (!File.Exists(candidate))
            {
                continue;
            }
            if (string.Equals(ext, ".CMD", StringComparison.OrdinalIgnoreCase)
                && TryReadManagedShimContent(candidate, out _))
            {
                continue;
            }
            return true;
        }
        var cmdPath = Path.Combine(targetDir, CommandLinkModel.WindowsShimFileName);
        if (File.Exists(cmdPath) && !TryReadManagedShimContent(cmdPath, out _))
        {
            return true;
        }
        return false;
    }

    private static bool TryDeleteOwnedShimFile(string shimPath)
    {
        try
        {
            if (OperatingSystem.IsWindows())
            {
                var sid = WindowsSecurityPrimitives.GetCurrentUserSid();
                return WindowsSecurityPrimitives.TryDeleteOwnedNonReparseFile(shimPath, sid);
            }
            var fi = new FileInfo(shimPath);
            if (!fi.Exists) return true;
            if (fi.LinkTarget is not null || (fi.Attributes & FileAttributes.ReparsePoint) != 0)
            {
                return false;
            }
            fi.Delete();
            return true;
        }
        catch
        {
            return false;
        }
    }

    private (string? CanonicalExe, string? ErrorCode) ValidateLauncherExecutable(string? rawExePath)
    {
        var (canonical, pureErr) = McpClientsWindowsModel.ValidateBridgeExecutablePath(rawExePath);
        if (pureErr is not null || string.IsNullOrEmpty(canonical))
        {
            return (null, pureErr ?? "missing-launcher");
        }
        if (OperatingSystem.IsWindows())
        {
            var resolved = _pathResolver.ResolveStrictNoReparsePath(canonical, ancestorCheckDepth: 16);
            if (!resolved.Ok || string.IsNullOrEmpty(resolved.CanonicalPath))
            {
                return (null, resolved.ErrorCode ?? "reparse-point-refused");
            }
            return McpClientsWindowsModel.ValidateBridgeExecutablePath(resolved.CanonicalPath);
        }
        return (canonical, null);
    }

    private static List<string> CollectOrderedPathDirectories(
        string machinePath,
        string userPath,
        Func<string, string> expandEnvVars)
    {
        var result = new List<string>();
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        void AddFrom(string raw)
        {
            if (string.IsNullOrWhiteSpace(raw)) return;
            foreach (var part in raw.Split(';', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
            {
                var trimmed = part.Trim().Trim('"');
                var expanded = trimmed.Contains('%') ? expandEnvVars(trimmed) : trimmed;
                var clean = expanded.Trim().Trim('"').TrimEnd('\\');
                if (clean.Length > 0 && seen.Add(clean))
                {
                    result.Add(clean);
                }
            }
        }
        AddFrom(machinePath);
        AddFrom(userPath);
        return result;
    }

    private static string DefaultExpandEnvVars(string raw) =>
        OperatingSystem.IsWindows() ? Environment.ExpandEnvironmentVariables(raw) : raw;

    private static bool PathsEqual(string a, string b) =>
        string.Equals(a.Trim().TrimEnd('\\', '/'), b.Trim().TrimEnd('\\', '/'), StringComparison.OrdinalIgnoreCase);

    private static string? ResolveKnownLocalAppData() =>
        OperatingSystem.IsWindows()
            ? WindowsPathResolver.TryGetKnownFolderCanonicalPath(WindowsPathResolver.FolderIdLocalAppData)
            : Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);

    private static string? ResolveKnownWindowsDir() =>
        OperatingSystem.IsWindows()
            ? WindowsPathResolver.TryGetKnownFolderCanonicalPath(WindowsPathResolver.FolderIdWindows)
            : null;

    private static string? ResolveKnownProgramFilesDir() =>
        OperatingSystem.IsWindows()
            ? WindowsPathResolver.TryGetKnownFolderCanonicalPath(WindowsPathResolver.FolderIdProgramFiles)
            : null;
}
