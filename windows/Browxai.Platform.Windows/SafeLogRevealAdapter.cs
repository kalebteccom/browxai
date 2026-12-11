#nullable enable

using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using Browxai.Core;
using Microsoft.Win32.SafeHandles;

namespace Browxai.Platform.Windows;

public sealed record ShellRevealInvokeResult(bool Ok, int HResult = 0, string? ErrorCode = null)
{
    public static readonly ShellRevealInvokeResult Success = new(true, 0, null);
    public static ShellRevealInvokeResult Failure(string errorCode, int hresult = 0) => new(false, hresult, errorCode);
}

/// <summary>
/// Injectable shell-reveal seam for <see cref="SafeLogRevealAdapter"/> so unit and live
/// NTFS security tests verify every containment, reparse, owner, and allowlist check
/// without popping real Explorer windows on headless CI.
/// </summary>
public interface IShellRevealInvoker
{
    ShellRevealInvokeResult RevealInExplorer(string canonicalPath, SafeLogRevealTargetKind targetKind);
}

/// <summary>
/// Production Win32 Explorer reveal invoker backed strictly by <c>ILCreateFromPathW</c> +
/// <c>SHOpenFolderAndSelectItems</c> + <c>ILFree</c> (RFC 0028 W3b3 §2.7 / S12).
/// Never invokes <c>ShellExecute</c> or <c>Process.Start(UseShellExecute = true)</c>.
/// </summary>
public sealed class WindowsShellRevealInvoker : IShellRevealInvoker
{
    public static readonly WindowsShellRevealInvoker Default = new();

    private const uint CoInitApartmentThreaded = 0x2;
    private const uint CoInitDisableOle1Dde = 0x4;
    private const int SOk = 0;
    private const int SFalse = 1;
    private const int RpcEChangedMode = unchecked((int)0x80010106);

    public ShellRevealInvokeResult RevealInExplorer(string canonicalPath, SafeLogRevealTargetKind targetKind)
    {
        if (!OperatingSystem.IsWindows())
        {
            return ShellRevealInvokeResult.Failure("platform-not-supported");
        }
        if (string.IsNullOrWhiteSpace(canonicalPath) || targetKind == SafeLogRevealTargetKind.Other)
        {
            return ShellRevealInvokeResult.Failure("invalid-reveal-target");
        }
        return RevealInExplorerWin32(canonicalPath, targetKind);
    }

    [SupportedOSPlatform("windows")]
    private static ShellRevealInvokeResult RevealInExplorerWin32(string canonicalPath, SafeLogRevealTargetKind targetKind)
    {
        var coInitHr = CoInitializeEx(IntPtr.Zero, CoInitApartmentThreaded | CoInitDisableOle1Dde);
        var shouldUninit = coInitHr is SOk or SFalse;
        if (!shouldUninit && coInitHr != RpcEChangedMode)
        {
            return ShellRevealInvokeResult.Failure("com-init-failed", coInitHr);
        }

        var folderPidl = IntPtr.Zero;
        var itemPidl = IntPtr.Zero;
        try
        {
            if (targetKind == SafeLogRevealTargetKind.Directory)
            {
                folderPidl = ILCreateFromPathW(canonicalPath);
                if (folderPidl == IntPtr.Zero)
                {
                    return ShellRevealInvokeResult.Failure("pidl-create-failed");
                }
                // SHOpenFolderAndSelectItems opens Explorer on the directory; it never executes files.
                var hr = SHOpenFolderAndSelectItems(folderPidl, 0, null, 0);
                return hr == SOk
                    ? ShellRevealInvokeResult.Success
                    : ShellRevealInvokeResult.Failure("shell-open-failed", hr);
            }

            var parentDir = Path.GetDirectoryName(canonicalPath);
            if (string.IsNullOrEmpty(parentDir))
            {
                return ShellRevealInvokeResult.Failure("invalid-reveal-target");
            }
            folderPidl = ILCreateFromPathW(parentDir);
            itemPidl = ILCreateFromPathW(canonicalPath);
            if (folderPidl == IntPtr.Zero || itemPidl == IntPtr.Zero)
            {
                return ShellRevealInvokeResult.Failure("pidl-create-failed");
            }

            var childPidl = ILFindLastID(itemPidl);
            if (childPidl == IntPtr.Zero)
            {
                return ShellRevealInvokeResult.Failure("pidl-child-failed");
            }

            var children = new[] { childPidl };
            // SHOpenFolderAndSelectItems only opens the parent folder in Explorer and selects the
            // allowlisted .log item; it never executes or launches the selected file.
            var fileHr = SHOpenFolderAndSelectItems(folderPidl, 1, children, 0);
            return fileHr == SOk
                ? ShellRevealInvokeResult.Success
                : ShellRevealInvokeResult.Failure("shell-open-failed", fileHr);
        }
        finally
        {
            if (itemPidl != IntPtr.Zero)
            {
                ILFree(itemPidl);
            }
            if (folderPidl != IntPtr.Zero)
            {
                ILFree(folderPidl);
            }
            if (shouldUninit)
            {
                CoUninitialize();
            }
        }
    }

    [DllImport("ole32.dll", ExactSpelling = true)]
    private static extern int CoInitializeEx(IntPtr pvReserved, uint dwCoInit);

    [DllImport("ole32.dll", ExactSpelling = true)]
    private static extern void CoUninitialize();

    [DllImport("shell32.dll", ExactSpelling = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr ILCreateFromPathW(string pszPath);

    [DllImport("shell32.dll", ExactSpelling = true)]
    private static extern IntPtr ILFindLastID(IntPtr pidl);

    [DllImport("shell32.dll", ExactSpelling = true)]
    private static extern void ILFree(IntPtr pidl);

    [DllImport("shell32.dll", ExactSpelling = true)]
    private static extern int SHOpenFolderAndSelectItems(
        IntPtr pidlFolder,
        uint cidl,
        [In] IntPtr[]? apidl,
        uint dwFlags);
}

public sealed record SafeLogRevealResolution(
    bool Allowed,
    string? CanonicalPath = null,
    SafeLogRevealTargetKind TargetKind = SafeLogRevealTargetKind.Other,
    string? ErrorCode = null)
{
    public static SafeLogRevealResolution Ok(string canonicalPath, SafeLogRevealTargetKind kind) =>
        new(true, canonicalPath, kind, null);

    public static SafeLogRevealResolution Refuse(string errorCode) =>
        new(false, null, SafeLogRevealTargetKind.Other, errorCode);
}

public sealed record SafeLogRevealOutcome(
    bool Ok,
    string? CanonicalPath = null,
    SafeLogRevealTargetKind TargetKind = SafeLogRevealTargetKind.Other,
    string? ErrorCode = null,
    int HResult = 0)
{
    public static SafeLogRevealOutcome Success(string canonicalPath, SafeLogRevealTargetKind kind) =>
        new(true, canonicalPath, kind, null, 0);

    public static SafeLogRevealOutcome Failure(string errorCode, int hresult = 0) =>
        new(false, null, SafeLogRevealTargetKind.Other, errorCode, hresult);
}

/// <summary>
/// Hardened Diagnostics log-reveal adapter mirroring macOS <c>resolveSafeDaemonLogRevealTarget</c>,
/// plus the Win32 <c>GetFinalPathNameByHandle</c> + reparse-refusal bridge for
/// <see cref="StorageWorkspaceGuard"/> (RFC 0028 W3b3 §2.7 / S10 / S12 / S13):
/// - Opens requested reveal target with <c>FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS</c>.
/// - Rejects reparse points across ancestor chain and target handle.
/// - Verifies owner SID == current user SID via Win32 <c>EqualSid</c>.
/// - Resolves canonical path via <c>GetFinalPathNameByHandleW</c> and validates containment and
///   explicit allowlist (directories and non-empty-stem <c>.log</c> files under
///   <c>%LOCALAPPDATA%\Browxai\</c> ONLY) via <see cref="SafeLogRevealGuard"/>.
/// - Invokes Explorer strictly via <see cref="IShellRevealInvoker"/> (<c>SHOpenFolderAndSelectItems</c>).
/// </summary>
public sealed class SafeLogRevealAdapter
{
    private const uint FileReadAttributes = 0x0080;
    private const uint ReadControl = 0x00020000;
    private const uint FileShareAll = 0x00000001 | 0x00000002 | 0x00000004;
    private const uint OpenExisting = 3;
    private const uint FileFlagOpenReparsePoint = 0x00200000;
    private const uint FileFlagBackupSemantics = 0x02000000;
    private const uint FileAttributeDirectory = 0x00000010;
    private const uint FileAttributeReparsePoint = 0x00000400;
    private const uint FileNameNormalized = 0x0;
    private const uint VolumeNameDos = 0x0;
    private const uint FileTypeDisk = 0x0001;
    private static readonly IntPtr InvalidHandleValue = new(-1);

    private readonly string _allowedRootDir;
    private readonly IShellRevealInvoker _shellInvoker;
    private readonly Func<string>? _ownerSidProvider;

    public string AllowedRootDir => _allowedRootDir;

    public SafeLogRevealAdapter(
        string? allowedRootDir = null,
        IShellRevealInvoker? shellInvoker = null,
        Func<string>? ownerSidProvider = null)
    {
        _allowedRootDir = !string.IsNullOrWhiteSpace(allowedRootDir)
            ? allowedRootDir.Trim().TrimEnd('\\')
            : OperatingSystem.IsWindows()
                ? WindowsPathResolver.GetCanonicalLocalAppDataBrowxaiDir()
                : throw new ArgumentException("Allowed root directory must be provided off Windows.", nameof(allowedRootDir));
        _shellInvoker = shellInvoker ?? WindowsShellRevealInvoker.Default;
        _ownerSidProvider = ownerSidProvider;
    }

    public SafeLogRevealResolution ResolveSafeLogRevealTarget(string? requestedTargetPath)
    {
        if (string.IsNullOrWhiteSpace(requestedTargetPath))
        {
            return SafeLogRevealResolution.Refuse("invalid-log-path");
        }
        var targetInput = WindowsPathResolver.ValidateInputPath(requestedTargetPath.Trim().TrimEnd('\\'));
        if (!targetInput.Ok || targetInput.CanonicalPath is null)
        {
            return SafeLogRevealResolution.Refuse(targetInput.ErrorCode ?? "invalid-log-path");
        }
        var rootInput = WindowsPathResolver.ValidateInputPath(_allowedRootDir);
        if (!rootInput.Ok || rootInput.CanonicalPath is null)
        {
            return SafeLogRevealResolution.Refuse(rootInput.ErrorCode ?? "invalid-log-path");
        }

        if (!OperatingSystem.IsWindows())
        {
            return SafeLogRevealResolution.Refuse("platform-not-supported");
        }

        return ResolveSafeLogRevealTargetWin32(targetInput.CanonicalPath, rootInput.CanonicalPath);
    }

    public SafeLogRevealOutcome RevealLogTarget(string? requestedTargetPath)
    {
        var resolved = ResolveSafeLogRevealTarget(requestedTargetPath);
        if (!resolved.Allowed || resolved.CanonicalPath is null)
        {
            return SafeLogRevealOutcome.Failure(resolved.ErrorCode ?? "reveal-refused");
        }

        // Re-validate the canonical final path immediately prior to invoking SHOpenFolderAndSelectItems
        // to narrow any window between initial validation and Explorer selection (Explorer only selects
        // the allowlisted item and never executes it).
        var recheck = ResolveSafeLogRevealTarget(resolved.CanonicalPath);
        if (!recheck.Allowed
            || recheck.CanonicalPath is null
            || recheck.TargetKind != resolved.TargetKind
            || !string.Equals(recheck.CanonicalPath, resolved.CanonicalPath, StringComparison.OrdinalIgnoreCase))
        {
            return SafeLogRevealOutcome.Failure(recheck.ErrorCode ?? "reveal-refused");
        }

        var invoke = _shellInvoker.RevealInExplorer(recheck.CanonicalPath, recheck.TargetKind);
        return invoke.Ok
            ? SafeLogRevealOutcome.Success(recheck.CanonicalPath, recheck.TargetKind)
            : SafeLogRevealOutcome.Failure(invoke.ErrorCode ?? "shell-open-failed", invoke.HResult);
    }

    /// <summary>
    /// Resolve NTFS junctions/symlinks across <paramref name="candidatePath"/> (or its deepest
    /// existing ancestor when creating a new workspace directory) via
    /// <see cref="IWindowsPathResolver.ResolveFinalCanonicalPath"/> (<c>GetFinalPathNameByHandle</c>)
    /// and validate via <see cref="StorageWorkspaceGuard.ValidateWorkspacePath"/> (closing the
    /// W3a precondition that adapters resolve reparse points before calling the pure guard).
    /// </summary>
    public static PathGuardResult ResolveAndValidateStorageWorkspacePath(
        string? candidatePath,
        string? localAppDataBrowxaiDir,
        string? appDataBrowxaiDir,
        string? userProfileDir,
        IWindowsPathResolver? pathResolver = null)
    {
        if (string.IsNullOrWhiteSpace(candidatePath))
        {
            return PathGuardResult.Refuse("invalid-workspace-path");
        }

        var inputCheck = WindowsPathResolver.ValidateInputPath(candidatePath.Trim().TrimEnd('\\'));
        if (!inputCheck.Ok || inputCheck.CanonicalPath is null)
        {
            return PathGuardResult.Refuse(inputCheck.ErrorCode ?? "invalid-workspace-path");
        }

        var resolver = pathResolver ?? WindowsPathResolver.Default;
        var (resolvedCandidate, isReparse, resolveErr) = ResolveCandidateOrDeepestExistingAncestor(
            inputCheck.CanonicalPath,
            resolver);
        if (resolveErr is not null || resolvedCandidate is null)
        {
            return PathGuardResult.Refuse(resolveErr ?? "invalid-workspace-path");
        }

        var resolvedLocal = TryResolveExistingCanonicalDir(localAppDataBrowxaiDir, resolver);
        var resolvedAppData = TryResolveExistingCanonicalDir(appDataBrowxaiDir, resolver);
        var resolvedProfile = TryResolveExistingCanonicalDir(userProfileDir, resolver);

        return StorageWorkspaceGuard.ValidateWorkspacePath(
            resolvedCandidatePath: resolvedCandidate,
            resolvedLocalAppDataBrowxaiDir: resolvedLocal,
            resolvedAppDataBrowxaiDir: resolvedAppData,
            resolvedUserProfileDir: resolvedProfile,
            isReparsePoint: isReparse);
    }

    /// <summary>
    /// Resolve canonical Windows known-folder roots via <c>SHGetKnownFolderPath</c>
    /// (never trusting spoofable environment variables) and validate <paramref name="candidatePath"/>
    /// via <see cref="ResolveAndValidateStorageWorkspacePath"/>.
    /// </summary>
    public static PathGuardResult ResolveAndValidateWindowsStorageWorkspacePath(
        string? candidatePath,
        string? fallbackLocalAppDataBrowxaiDir = null,
        IWindowsPathResolver? pathResolver = null)
    {
        var localAppDataBrowxai = OperatingSystem.IsWindows()
            ? WindowsPathResolver.GetCanonicalLocalAppDataBrowxaiDir()
            : fallbackLocalAppDataBrowxaiDir;
        var roamingBase = OperatingSystem.IsWindows()
            ? WindowsPathResolver.TryGetKnownFolderCanonicalPath(WindowsPathResolver.FolderIdRoamingAppData)
            : Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData);
        var appDataBrowxai = string.IsNullOrWhiteSpace(roamingBase)
            ? null
            : Path.Combine(roamingBase.TrimEnd('\\', '/'), "browxai");
        var userProfile = OperatingSystem.IsWindows()
            ? WindowsPathResolver.TryGetKnownFolderCanonicalPath(WindowsPathResolver.FolderIdProfile)
            : Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);

        return ResolveAndValidateStorageWorkspacePath(
            candidatePath: candidatePath,
            localAppDataBrowxaiDir: localAppDataBrowxai,
            appDataBrowxaiDir: appDataBrowxai,
            userProfileDir: userProfile,
            pathResolver: pathResolver);
    }

    private static readonly System.Text.RegularExpressions.Regex SafeProfileNameRegex =
        new(@"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$", System.Text.RegularExpressions.RegexOptions.CultureInvariant);

    public sealed record StorageApplyValidationResult(
        bool Allowed,
        string? FailedSettingId = null,
        string? ErrorCode = null)
    {
        public static StorageApplyValidationResult Ok() => new(true);

        public static StorageApplyValidationResult Refuse(string settingId, string errorCode) =>
            new(false, settingId, errorCode);

        public string ToUserFacingErrorCode() =>
            string.IsNullOrWhiteSpace(FailedSettingId)
                ? (ErrorCode ?? "invalid-workspace-path")
                : $"storage-setting:{FailedSettingId}:{ErrorCode ?? "invalid-workspace-path"}";
    }

    /// <summary>
    /// Apply-time validation for changed <c>storage.workspace</c>, <c>storage.extensionsDir</c>, and
    /// <c>storage.defaultProfile</c> values across staged edits and imported settings (RFC 0028 S10/S13):
    /// compares against <paramref name="baselineSettings"/> so unchanged pre-existing CLI-set paths
    /// never block unrelated settings Applies, while any changed or newly imported UNC, device,
    /// overlap, or swapped-junction path fails closed and reports which setting failed.
    /// Note: the daemon's <c>resolveWorkspacePath</c> remains the authoritative runtime enforcement.
    /// </summary>
    public static StorageApplyValidationResult ValidateProposedStorageSettingsForApply(
        DaemonSettings proposed,
        string? localAppDataBrowxaiDir,
        string? appDataBrowxaiDir,
        string? userProfileDir,
        DaemonSettings? baselineSettings = null,
        IWindowsPathResolver? pathResolver = null)
    {
        ArgumentNullException.ThrowIfNull(proposed);

        static string? GetTrimmedString(DaemonSettings? settings, string id) =>
            settings is not null
            && settings.Settings.TryGetValue(id, out var val)
            && !string.IsNullOrWhiteSpace(val.StringValue)
                ? val.StringValue.Trim()
                : null;

        foreach (var id in new[] { "storage.workspace", "storage.extensionsDir" })
        {
            var proposedVal = GetTrimmedString(proposed, id);
            var baselineVal = GetTrimmedString(baselineSettings, id);
            if (proposedVal is null || string.Equals(proposedVal, baselineVal, StringComparison.Ordinal))
            {
                continue;
            }

            var check = ResolveAndValidateStorageWorkspacePath(
                candidatePath: proposedVal,
                localAppDataBrowxaiDir: localAppDataBrowxaiDir,
                appDataBrowxaiDir: appDataBrowxaiDir,
                userProfileDir: userProfileDir,
                pathResolver: pathResolver);
            if (!check.Allowed)
            {
                return StorageApplyValidationResult.Refuse(id, check.ErrorCode ?? "invalid-workspace-path");
            }
        }

        var proposedProfile = GetTrimmedString(proposed, "storage.defaultProfile");
        var baselineProfile = GetTrimmedString(baselineSettings, "storage.defaultProfile");
        if (proposedProfile is not null && !string.Equals(proposedProfile, baselineProfile, StringComparison.Ordinal))
        {
            if (proposedProfile.StartsWith(@"\\", StringComparison.Ordinal) || proposedProfile.Contains("..", StringComparison.Ordinal))
            {
                return StorageApplyValidationResult.Refuse("storage.defaultProfile", "invalid-workspace-path");
            }
            var isSingleRelativeName = !proposedProfile.Contains('\\') && !proposedProfile.Contains('/') && !proposedProfile.Contains(':');
            if (isSingleRelativeName)
            {
                if (!SafeProfileNameRegex.IsMatch(proposedProfile) || proposedProfile is "." or "..")
                {
                    return StorageApplyValidationResult.Refuse("storage.defaultProfile", "invalid-workspace-path");
                }
            }
            else
            {
                var profCheck = ResolveAndValidateStorageWorkspacePath(
                    candidatePath: proposedProfile,
                    localAppDataBrowxaiDir: localAppDataBrowxaiDir,
                    appDataBrowxaiDir: appDataBrowxaiDir,
                    userProfileDir: userProfileDir,
                    pathResolver: pathResolver);
                if (!profCheck.Allowed)
                {
                    return StorageApplyValidationResult.Refuse("storage.defaultProfile", profCheck.ErrorCode ?? "invalid-workspace-path");
                }
            }
        }

        return StorageApplyValidationResult.Ok();
    }

    public static StorageApplyValidationResult ValidateProposedStorageSettingsForApply(
        DaemonSettings proposed,
        string? fallbackLocalAppDataBrowxaiDir = null,
        DaemonSettings? baselineSettings = null,
        IWindowsPathResolver? pathResolver = null)
    {
        var localAppDataBrowxai = OperatingSystem.IsWindows()
            ? WindowsPathResolver.GetCanonicalLocalAppDataBrowxaiDir()
            : fallbackLocalAppDataBrowxaiDir;
        var roamingBase = OperatingSystem.IsWindows()
            ? WindowsPathResolver.TryGetKnownFolderCanonicalPath(WindowsPathResolver.FolderIdRoamingAppData)
            : Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData);
        var appDataBrowxai = string.IsNullOrWhiteSpace(roamingBase)
            ? null
            : Path.Combine(roamingBase.TrimEnd('\\', '/'), "browxai");
        var userProfile = OperatingSystem.IsWindows()
            ? WindowsPathResolver.TryGetKnownFolderCanonicalPath(WindowsPathResolver.FolderIdProfile)
            : Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);

        return ValidateProposedStorageSettingsForApply(
            proposed,
            localAppDataBrowxai,
            appDataBrowxai,
            userProfile,
            baselineSettings,
            pathResolver);
    }

    /// <summary>
    /// Parse the scrubbed baseline <see cref="DaemonSettings"/> from <paramref name="expectedBeforeBytes"/>
    /// (returning <c>null</c> when absent or unreadable) for Apply-time changed-value comparison.
    /// </summary>
    public static DaemonSettings? TryParseBaselineSettings(byte[]? expectedBeforeBytes)
    {
        if (expectedBeforeBytes is null || expectedBeforeBytes.Length == 0)
        {
            return null;
        }
        var parsed = DaemonSettingsParser.Parse(expectedBeforeBytes);
        return parsed.Error is null ? parsed.Settings : null;
    }

    [SupportedOSPlatform("windows")]
    private SafeLogRevealResolution ResolveSafeLogRevealTargetWin32(string canonicalTargetInput, string canonicalRootInput)
    {
        var expectedSid = _ownerSidProvider is not null
            ? _ownerSidProvider()
            : WindowsSecurityPrimitives.GetCurrentUserSid();
        if (!WindowsSecurityPrimitives.IsValidSid(expectedSid))
        {
            return SafeLogRevealResolution.Refuse("invalid-user-sid");
        }

        // Verify allowed root directory itself is free of reparse points and resolve its final kernel path.
        var rootOpen = OpenAndInspectNoReparseHandleWin32(canonicalRootInput, expectedSid);
        if (!rootOpen.Ok || rootOpen.FinalCanonicalPath is null)
        {
            return SafeLogRevealResolution.Refuse(rootOpen.ErrorCode ?? "invalid-log-path");
        }
        if (rootOpen.Kind != SafeLogRevealTargetKind.Directory)
        {
            return SafeLogRevealResolution.Refuse("invalid-log-path");
        }

        // Verify parent directory chain AND target handle itself are free of reparse points and owned by current user.
        var targetOpen = OpenAndInspectNoReparseHandleWin32(canonicalTargetInput, expectedSid);
        if (!targetOpen.Ok || targetOpen.FinalCanonicalPath is null)
        {
            return SafeLogRevealResolution.Refuse(targetOpen.ErrorCode ?? "target-open-failed");
        }

        var guard = SafeLogRevealGuard.ValidateRevealTarget(
            resolvedTargetPath: targetOpen.FinalCanonicalPath,
            resolvedAllowedRootDir: rootOpen.FinalCanonicalPath,
            isReparsePoint: targetOpen.IsReparsePoint || rootOpen.IsReparsePoint,
            isOwnedByCurrentUser: targetOpen.OwnedByCurrentUser,
            targetKind: targetOpen.Kind);

        return guard.Allowed && guard.CanonicalPath is not null
            ? SafeLogRevealResolution.Ok(guard.CanonicalPath, targetOpen.Kind)
            : SafeLogRevealResolution.Refuse(guard.ErrorCode ?? "reveal-refused");
    }

    private sealed record HandleInspection(
        bool Ok,
        string? FinalCanonicalPath = null,
        bool IsReparsePoint = false,
        bool OwnedByCurrentUser = false,
        SafeLogRevealTargetKind Kind = SafeLogRevealTargetKind.Other,
        string? ErrorCode = null);

    [SupportedOSPlatform("windows")]
    private static HandleInspection OpenAndInspectNoReparseHandleWin32(string canonicalPath, string expectedSid)
    {
        // Reject any reparse point across the full ancestor chain BEFORE opening the leaf handle.
        if (!WindowsSecurityPrimitives.VerifyDirectoryChainNoReparse(canonicalPath))
        {
            return new HandleInspection(false, IsReparsePoint: true, ErrorCode: "reparse-point-refused");
        }

        var rawHandle = CreateFileW(
            canonicalPath,
            FileReadAttributes | ReadControl,
            FileShareAll,
            IntPtr.Zero,
            OpenExisting,
            FileFlagOpenReparsePoint | FileFlagBackupSemantics,
            IntPtr.Zero);
        if (rawHandle == InvalidHandleValue || rawHandle == IntPtr.Zero)
        {
            return new HandleInspection(false, ErrorCode: "target-not-found");
        }

        using var safeHandle = new SafeFileHandle(rawHandle, ownsHandle: true);
        if (!WindowsSecurityPrimitives.NativeMethods.GetFileInformationByHandle(
                safeHandle.DangerousGetHandle(),
                out var fileInfo))
        {
            return new HandleInspection(false, ErrorCode: "target-stat-failed");
        }

        var isReparse = (fileInfo.dwFileAttributes & FileAttributeReparsePoint) != 0;
        if (isReparse)
        {
            return new HandleInspection(false, IsReparsePoint: true, ErrorCode: "reparse-point-refused");
        }

        var owned = WindowsSecurityPrimitives.VerifyHandleOwnerOnlyEqualSid(
            safeHandle,
            WindowsSecurityPrimitives.NativeMethods.SeFileObject,
            expectedSid);

        var fileType = GetFileType(safeHandle.DangerousGetHandle());
        var kind = fileType != FileTypeDisk
            ? SafeLogRevealTargetKind.Other
            : (fileInfo.dwFileAttributes & FileAttributeDirectory) != 0
                ? SafeLogRevealTargetKind.Directory
                : SafeLogRevealTargetKind.RegularFile;
        if (kind == SafeLogRevealTargetKind.RegularFile && fileInfo.nNumberOfLinks != 1)
        {
            return new HandleInspection(false, ErrorCode: "hardlink-refused");
        }

        var finalRes = QueryFinalCanonicalPathWin32(safeHandle);
        if (!finalRes.Ok || finalRes.CanonicalPath is null)
        {
            return new HandleInspection(false, ErrorCode: finalRes.ErrorCode ?? "final-path-query-failed");
        }

        // If the kernel-resolved final path differs from the canonical input, a reparse redirect occurred.
        var redirected = !string.Equals(canonicalPath, finalRes.CanonicalPath, StringComparison.OrdinalIgnoreCase);
        if (redirected)
        {
            return new HandleInspection(false, IsReparsePoint: true, ErrorCode: "reparse-point-refused");
        }

        return new HandleInspection(
            Ok: true,
            FinalCanonicalPath: finalRes.CanonicalPath,
            IsReparsePoint: false,
            OwnedByCurrentUser: owned,
            Kind: kind);
    }

    [SupportedOSPlatform("windows")]
    private static PathResolutionResult QueryFinalCanonicalPathWin32(SafeFileHandle safeHandle)
    {
        var required = GetFinalPathNameByHandleW(
            safeHandle.DangerousGetHandle(),
            null,
            0,
            FileNameNormalized | VolumeNameDos);
        if (required == 0 || required > 32_768)
        {
            return PathResolutionResult.Failure("final-path-query-failed");
        }
        var buf = new char[required];
        var written = GetFinalPathNameByHandleW(
            safeHandle.DangerousGetHandle(),
            buf,
            (uint)buf.Length,
            FileNameNormalized | VolumeNameDos);
        if (written == 0 || written >= buf.Length)
        {
            return PathResolutionResult.Failure("final-path-query-failed");
        }
        var rawFinal = new string(buf, 0, (int)written);
        return WindowsPathResolver.NormalizeKernelFinalPath(rawFinal, traversedReparsePoint: false);
    }

    private static (string? ResolvedPath, bool IsReparse, string? ErrorCode) ResolveCandidateOrDeepestExistingAncestor(
        string canonicalCandidate,
        IWindowsPathResolver resolver)
    {
        var direct = resolver.ResolveFinalCanonicalPath(canonicalCandidate);
        if (direct.Ok && direct.CanonicalPath is not null)
        {
            return (direct.CanonicalPath, direct.TraversedReparsePoint, null);
        }

        // If the candidate itself does not exist yet (new workspace subdir), walk up to the
        // deepest existing ancestor so any junction in the parent chain is still resolved and refused.
        if (direct.ErrorCode is not ("path-open-failed" or "platform-not-supported"))
        {
            return (null, false, direct.ErrorCode ?? "invalid-workspace-path");
        }

        if (direct.ErrorCode == "platform-not-supported")
        {
            return (canonicalCandidate, false, null);
        }

        var tailSegments = new Stack<string>();
        var current = canonicalCandidate;
        while (true)
        {
            var lastSep = current.LastIndexOf('\\');
            if (lastSep <= 2)
            {
                break;
            }
            tailSegments.Push(current[(lastSep + 1)..]);
            current = current[..lastSep];
            var ancestorRes = resolver.ResolveFinalCanonicalPath(current);
            if (ancestorRes.Ok && ancestorRes.CanonicalPath is not null)
            {
                var combined = ancestorRes.CanonicalPath + "\\" + string.Join('\\', tailSegments);
                var canonicalCombined = OperatorChannelProtocol.CanonicalizeWindowsPath(combined);
                if (canonicalCombined is null)
                {
                    return (null, ancestorRes.TraversedReparsePoint, "invalid-workspace-path");
                }
                return (canonicalCombined, ancestorRes.TraversedReparsePoint, null);
            }
            if (ancestorRes.ErrorCode != "path-open-failed")
            {
                return (null, false, ancestorRes.ErrorCode ?? "invalid-workspace-path");
            }
        }

        // Drive root only (e.g. C:\NewDir): check root itself for reparse/short-name validity.
        return (canonicalCandidate, false, null);
    }

    private static string? TryResolveExistingCanonicalDir(string? rawDir, IWindowsPathResolver resolver)
    {
        if (string.IsNullOrWhiteSpace(rawDir))
        {
            return null;
        }
        var trimmed = rawDir.Trim().TrimEnd('\\');
        var resolved = resolver.ResolveFinalCanonicalPath(trimmed);
        if (resolved.Ok && resolved.CanonicalPath is not null)
        {
            return resolved.CanonicalPath;
        }
        return OperatorChannelProtocol.CanonicalizeWindowsPath(trimmed);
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
    private static extern uint GetFileType(IntPtr hFile);

    [DllImport("kernel32.dll", ExactSpelling = true, SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern uint GetFinalPathNameByHandleW(
        IntPtr hFile,
        [Out] char[]? lpszFilePath,
        uint cchFilePath,
        uint dwFlags);
}
