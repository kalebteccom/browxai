#nullable enable

using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using System.Text;
using Browxai.Core;

namespace Browxai.Platform.Windows;

public sealed record WindowsCommandLinkInstallResult(
    bool Ok,
    bool Changed,
    bool AlreadyInstalled,
    string? InstalledPath = null,
    bool UserPathUpdated = false,
    string? ErrorCode = null)
{
    public static WindowsCommandLinkInstallResult AlreadyReady(string path) =>
        new(true, Changed: false, AlreadyInstalled: true, InstalledPath: path);

    public static WindowsCommandLinkInstallResult Installed(string path, bool userPathUpdated) =>
        new(true, Changed: true, AlreadyInstalled: false, InstalledPath: path, UserPathUpdated: userPathUpdated);

    public static WindowsCommandLinkInstallResult Fail(string errorCode) =>
        new(false, Changed: false, AlreadyInstalled: false, ErrorCode: errorCode);
}

/// <summary>
/// Injectable seam for reading Machine + User <c>PATH</c> and updating User <c>PATH</c>
/// (never Machine <c>PATH</c>) so tests verify zero Machine-scope writes.
/// </summary>
public interface IWindowsUserPathStore
{
    string GetMachinePath();
    string GetUserPath();
    bool SetUserPath(string newUserPath);
}

public sealed class WindowsEnvironmentUserPathStore : IWindowsUserPathStore
{
    public static readonly WindowsEnvironmentUserPathStore Default = new();

    private const nint HwndBroadcast = 0xFFFF;
    private const uint WmSettingChange = 0x001A;
    private const uint SmtoAbortIfHung = 0x0002;

    public string GetMachinePath() =>
        OperatingSystem.IsWindows()
            ? Environment.GetEnvironmentVariable("PATH", EnvironmentVariableTarget.Machine) ?? string.Empty
            : string.Empty;

    public string GetUserPath() =>
        OperatingSystem.IsWindows()
            ? Environment.GetEnvironmentVariable("PATH", EnvironmentVariableTarget.User) ?? string.Empty
            : Environment.GetEnvironmentVariable("PATH") ?? string.Empty;

    public bool SetUserPath(string newUserPath)
    {
        if (!OperatingSystem.IsWindows())
        {
            return false;
        }
        try
        {
            Environment.SetEnvironmentVariable("PATH", newUserPath, EnvironmentVariableTarget.User);
            BroadcastEnvironmentChange();
            return true;
        }
        catch
        {
            return false;
        }
    }

    [SupportedOSPlatform("windows")]
    private static void BroadcastEnvironmentChange()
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
/// Hardened Windows command-link inspector and safe user-owned shim installer
/// (RFC 0024 section 9; RFC 0028 section 6.4, W4):
/// - Resolves <c>FOLDERID_LocalAppData</c>, <c>FOLDERID_Windows</c>, and
///   <c>FOLDERID_ProgramFiles</c> strictly via Win32 <c>SHGetKnownFolderPath</c>
///   (<see cref="WindowsPathResolver"/>).
/// - Verifies <c>%LOCALAPPDATA%\Microsoft\WindowsApps\browxai.exe</c>
///   (<c>AppExecutionAlias</c>) or safe user-owned <c>%LOCALAPPDATA%\Browxai\bin\browxai.cmd</c>.
/// - NEVER modifies Machine <c>PATH</c>; NEVER writes into system/temp/workspace paths;
///   rejects reparse points and foreign owners; NEVER overwrites a foreign binary or script.
/// </summary>
public sealed class WindowsCommandLinkAdapter
{
    public const int MaxShimBytes = 4096;

    private static readonly string[] WindowsCommandExtensions = ["browxai.exe", "browxai.cmd", "browxai.bat"];

    private readonly string? _localAppDataDir;
    private readonly string? _windowsDir;
    private readonly string? _programFilesDir;
    private readonly string? _tempDir;
    private readonly IWindowsUserPathStore _pathStore;
    private readonly IPrivateSettingsFileStore _fileStore;
    private readonly IWindowsPathResolver _pathResolver;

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
        IWindowsUserPathStore? pathStore = null,
        IPrivateSettingsFileStore? fileStore = null,
        IWindowsPathResolver? pathResolver = null)
    {
        _localAppDataDir = localAppDataDir ?? ResolveKnownLocalAppData();
        _windowsDir = windowsDir ?? ResolveKnownWindowsDir();
        _programFilesDir = programFilesDir ?? ResolveKnownProgramFilesDir();
        _tempDir = tempDir ?? Path.GetTempPath().TrimEnd('\\', '/');
        _pathStore = pathStore ?? WindowsEnvironmentUserPathStore.Default;
        _fileStore = fileStore ?? WindowsPrivateSettingsFileStore.Default;
        _pathResolver = pathResolver ?? WindowsPathResolver.Default;
    }

    public WindowsCommandLinkInspection Inspect(string? expectedBridgeExePath, string? workspaceDir = null)
    {
        var windowsAppsDir = WindowsAppsDir;
        var userBinDir = UserBinDir;

        // Walk effective PATH in exact Windows lookup order (Machine PATH then User PATH).
        var orderedDirs = CollectOrderedPathDirectories(_pathStore.GetMachinePath(), _pathStore.GetUserPath());
        foreach (var dir in orderedDirs)
        {
            if (string.IsNullOrWhiteSpace(dir) || !Directory.Exists(dir))
            {
                continue;
            }

            foreach (var fileName in WindowsCommandExtensions)
            {
                var candidate = Path.Combine(dir, fileName);
                if (!File.Exists(candidate))
                {
                    continue;
                }

                // 1. MSIX AppExecutionAlias in %LOCALAPPDATA%\Microsoft\WindowsApps\browxai.exe
                if (!string.IsNullOrWhiteSpace(windowsAppsDir)
                    && PathsEqual(dir, windowsAppsDir)
                    && string.Equals(fileName, CommandLinkModel.WindowsAliasFileName, StringComparison.OrdinalIgnoreCase))
                {
                    return new WindowsCommandLinkInspection(
                        WindowsCommandLinkStatusKind.AppExecutionAliasReady,
                        CommandOnPath: true,
                        CommandShadowed: false,
                        ResolvedCommandPath: candidate,
                        TargetBinDirectory: windowsAppsDir,
                        ShadowingDirectory: null);
                }

                // 2. Browxai-managed shim in %LOCALAPPDATA%\Browxai\bin\browxai.cmd
                if (!string.IsNullOrWhiteSpace(userBinDir)
                    && PathsEqual(dir, userBinDir)
                    && string.Equals(fileName, CommandLinkModel.WindowsShimFileName, StringComparison.OrdinalIgnoreCase)
                    && IsVerifiedManagedShimFile(candidate))
                {
                    return new WindowsCommandLinkInspection(
                        WindowsCommandLinkStatusKind.UserBinShimReady,
                        CommandOnPath: true,
                        CommandShadowed: false,
                        ResolvedCommandPath: candidate,
                        TargetBinDirectory: userBinDir,
                        ShadowingDirectory: null);
                }

                // 3. Anything else named browxai.* earlier on PATH shadows our install: leave it alone!
                return new WindowsCommandLinkInspection(
                    WindowsCommandLinkStatusKind.Shadowed,
                    CommandOnPath: false,
                    CommandShadowed: true,
                    ResolvedCommandPath: candidate,
                    TargetBinDirectory: userBinDir,
                    ShadowingDirectory: dir,
                    ErrorCode: "command-shadowed");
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
                ErrorCode: "missing-local-appdata");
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
                ErrorCode: "unsafe-target-directory");
        }

        // Refuse if a foreign browxai.exe / browxai.bat / unmanaged browxai.cmd already sits in userBinDir.
        if (HasForeignBrowxaiInTargetDir(userBinDir))
        {
            return new WindowsCommandLinkInspection(
                WindowsCommandLinkStatusKind.Shadowed,
                CommandOnPath: false,
                CommandShadowed: true,
                ResolvedCommandPath: Path.Combine(userBinDir, CommandLinkModel.WindowsShimFileName),
                TargetBinDirectory: userBinDir,
                ShadowingDirectory: userBinDir,
                ErrorCode: "foreign-file-refused");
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
                ErrorCode: exeErr ?? "missing-launcher");
        }

        return new WindowsCommandLinkInspection(
            WindowsCommandLinkStatusKind.CanInstallUserBinShim,
            CommandOnPath: false,
            CommandShadowed: false,
            ResolvedCommandPath: null,
            TargetBinDirectory: userBinDir,
            ShadowingDirectory: null);
    }

    /// <summary>
    /// Install a Browxai-managed <c>browxai.cmd</c> shim inside user-owned
    /// <c>%LOCALAPPDATA%\Browxai\bin</c> (with owner-only <c>O:&lt;sid&gt;D:P</c> NTFS ACL
    /// and zero reparse points) and append that directory to User <c>PATH</c> only
    /// (never Machine <c>PATH</c>). Never overwrites a foreign binary or script.
    /// </summary>
    public WindowsCommandLinkInstallResult InstallUserCommandLink(
        string? bridgeExePath,
        string? workspaceDir = null)
    {
        var inspection = Inspect(bridgeExePath, workspaceDir);
        if (inspection.Kind is WindowsCommandLinkStatusKind.AppExecutionAliasReady
            or WindowsCommandLinkStatusKind.UserBinShimReady)
        {
            return WindowsCommandLinkInstallResult.AlreadyReady(inspection.ResolvedCommandPath ?? string.Empty);
        }
        if (inspection.Kind == WindowsCommandLinkStatusKind.Shadowed)
        {
            return WindowsCommandLinkInstallResult.Fail(inspection.ErrorCode ?? "command-shadowed");
        }
        if (inspection.Kind != WindowsCommandLinkStatusKind.CanInstallUserBinShim
            || string.IsNullOrWhiteSpace(inspection.TargetBinDirectory))
        {
            return WindowsCommandLinkInstallResult.Fail(inspection.ErrorCode ?? "command-link-unavailable");
        }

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
        if (HasForeignBrowxaiInTargetDir(targetDir))
        {
            return WindowsCommandLinkInstallResult.Fail("foreign-file-refused");
        }

        var shimPath = Path.Combine(targetDir, CommandLinkModel.WindowsShimFileName);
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

        var currentUserPath = _pathStore.GetUserPath();
        var (updatedPath, pathChanged) = CommandLinkModel.AppendDirectoryToUserPath(currentUserPath, targetDir);
        if (pathChanged && !_pathStore.SetUserPath(updatedPath))
        {
            return WindowsCommandLinkInstallResult.Fail("user-path-update-failed");
        }

        return WindowsCommandLinkInstallResult.Installed(shimPath, pathChanged);
    }

    private bool IsVerifiedManagedShimFile(string shimPath)
    {
        var read = _fileStore.ReadBounded(shimPath, MaxShimBytes);
        if (!read.Ok || !read.Exists || read.Bytes is null || read.Bytes.Length == 0)
        {
            return false;
        }
        var content = Encoding.UTF8.GetString(read.Bytes);
        return CommandLinkModel.IsManagedWindowsCmdShim(content);
    }

    private bool HasForeignBrowxaiInTargetDir(string targetDir)
    {
        if (!Directory.Exists(targetDir))
        {
            return false;
        }
        foreach (var other in new[] { "browxai.exe", "browxai.bat" })
        {
            if (File.Exists(Path.Combine(targetDir, other)))
            {
                return true;
            }
        }
        var cmdPath = Path.Combine(targetDir, CommandLinkModel.WindowsShimFileName);
        if (File.Exists(cmdPath) && !IsVerifiedManagedShimFile(cmdPath))
        {
            return true;
        }
        return false;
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

    private static List<string> CollectOrderedPathDirectories(string machinePath, string userPath)
    {
        var result = new List<string>();
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        void AddFrom(string raw)
        {
            if (string.IsNullOrWhiteSpace(raw)) return;
            foreach (var part in raw.Split(';', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
            {
                var clean = part.Trim().Trim('"').TrimEnd('\\');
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
