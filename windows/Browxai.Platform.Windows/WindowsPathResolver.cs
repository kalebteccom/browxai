#nullable enable

using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using Browxai.Core;
using Microsoft.Win32.SafeHandles;

namespace Browxai.Platform.Windows;

public sealed record PathResolutionResult(
    bool Ok,
    string? CanonicalPath = null,
    bool TraversedReparsePoint = false,
    string? ErrorCode = null)
{
    public static PathResolutionResult Success(string canonicalPath, bool traversedReparsePoint) =>
        new(true, canonicalPath, traversedReparsePoint, null);

    public static PathResolutionResult Failure(string errorCode) =>
        new(false, null, false, errorCode);
}

/// <summary>
/// Injectable seam for Windows NTFS junction/symlink resolution via open-handle
/// <c>GetFinalPathNameByHandleW</c> so pure tests can exercise every refusal path
/// without Windows while live tests run against real NTFS junctions.
/// </summary>
public interface IWindowsPathResolver
{
    /// <summary>
    /// Validate rooted local input (strictly refusing 8.3 short names, relative paths,
    /// UNC, ADS, and reserved device names BEFORE handle open so 8.3 names are never
    /// silently normalized), resolve any NTFS junctions/symlinks via open handle
    /// (<c>CreateFileW</c> + <c>GetFinalPathNameByHandleW</c>), refuse UNC/network
    /// targets, and canonicalize via <see cref="OperatorChannelProtocol.CanonicalizeWindowsPath"/>.
    /// </summary>
    PathResolutionResult ResolveFinalCanonicalPath(string rawPath);

    /// <summary>
    /// Strict Browxai-owned file check: fails closed if <paramref name="rawPath"/>
    /// or any ancestor up to <paramref name="ancestorCheckDepth"/> carries
    /// <c>FILE_ATTRIBUTE_REPARSE_POINT</c>, OR if the final path differs from the
    /// canonical path.
    /// </summary>
    PathResolutionResult ResolveStrictNoReparsePath(string rawPath, int ancestorCheckDepth = 32);
}

/// <summary>
/// Win32 NTFS junction/symlink resolver backed by <c>CreateFileW</c> +
/// <c>GetFinalPathNameByHandleW</c>, plus <c>SHGetKnownFolderPath(FOLDERID_LocalAppData)</c>
/// state-directory resolution matching Rust <c>seal_cli</c> (RFC 0028 section 4.1, W-T6, W2c).
/// </summary>
public sealed class WindowsPathResolver : IWindowsPathResolver
{
    public static readonly WindowsPathResolver Default = new();

    /// <summary><c>FOLDERID_LocalAppData</c> ({F1B32785-6FBA-4FCF-9D55-7B8E7F157091}).</summary>
    internal static readonly Guid FolderIdLocalAppData = new("F1B32785-6FBA-4FCF-9D55-7B8E7F157091");

    /// <summary><c>FOLDERID_RoamingAppData</c> ({3EB685DB-65F9-4CF6-A03A-E3EF65729F3D}).</summary>
    internal static readonly Guid FolderIdRoamingAppData = new("3EB685DB-65F9-4CF6-A03A-E3EF65729F3D");

    /// <summary><c>FOLDERID_Profile</c> ({5E6C858F-0E22-4760-9AFE-EA3317B67173}).</summary>
    internal static readonly Guid FolderIdProfile = new("5E6C858F-0E22-4760-9AFE-EA3317B67173");

    /// <summary><c>FOLDERID_Programs</c> ({A77F5D77-2E2B-44C3-A6A2-ABA601054A51}).</summary>
    internal static readonly Guid FolderIdPrograms = new("A77F5D77-2E2B-44C3-A6A2-ABA601054A51");

    /// <summary><c>FOLDERID_CommonPrograms</c> ({0139D44E-6AFE-49F2-8690-3DAFCAE6FFB8}).</summary>
    internal static readonly Guid FolderIdCommonPrograms = new("0139D44E-6AFE-49F2-8690-3DAFCAE6FFB8");

    /// <summary><c>FOLDERID_ProgramFiles</c> ({905E63B6-C1BF-494E-B29C-65B732D3D21A}).</summary>
    internal static readonly Guid FolderIdProgramFiles = new("905E63B6-C1BF-494E-B29C-65B732D3D21A");

    /// <summary><c>FOLDERID_ProgramFilesX86</c> ({7C5A40EF-A0FB-4BFC-874A-C0F2E0B9FA8E}).</summary>
    internal static readonly Guid FolderIdProgramFilesX86 = new("7C5A40EF-A0FB-4BFC-874A-C0F2E0B9FA8E");

    /// <summary><c>FOLDERID_Windows</c> ({F38BF404-1D43-42F2-9305-67DE0B28FC23}).</summary>
    internal static readonly Guid FolderIdWindows = new("F38BF404-1D43-42F2-9305-67DE0B28FC23");

    private const uint FileReadAttributes = 0x0080;
    private const uint FileShareAll = 0x00000001 | 0x00000002 | 0x00000004;
    private const uint OpenExisting = 3;
    private const uint FileFlagBackupSemantics = 0x02000000;
    private const uint FileNameNormalized = 0x0;
    private const uint VolumeNameDos = 0x0;
    private const uint InvalidFileAttributes = 0xFFFFFFFF;
    private const uint FileAttributeReparsePoint = 0x00000400;
    private const uint KfFlagDefault = 0;
    private static readonly IntPtr InvalidHandleValue = new(-1);

    /// <summary>
    /// Pre-open validation for a Windows filesystem path: strictly enforces a rooted
    /// local drive path (<c>X:\...</c>) and rejects UNC paths, ADS colons, forward
    /// slashes, 8.3 short-name segments (so they are never silently expanded by
    /// <c>GetFinalPathNameByHandleW</c>), <c>..</c>, reserved device names, and
    /// bidi/control characters.
    /// </summary>
    public static PathResolutionResult ValidateInputPath(string? rawPath)
    {
        if (string.IsNullOrWhiteSpace(rawPath))
        {
            return PathResolutionResult.Failure("empty-path");
        }
        if (OperatorChannelProtocol.HasBidiOrControlScalar(rawPath))
        {
            return PathResolutionResult.Failure("unsafe-path-characters");
        }
        if (rawPath.StartsWith(@"\\", StringComparison.Ordinal))
        {
            return PathResolutionResult.Failure("unc-path-refused");
        }
        if (rawPath.IndexOf('/') >= 0)
        {
            return PathResolutionResult.Failure("forward-slash-path-refused");
        }
        // Strictly require a rooted local drive path (e.g. C:\...) before any OS call.
        if (rawPath.Length < 4
            || !char.IsAsciiLetter(rawPath[0])
            || rawPath[1] != ':'
            || rawPath[2] != '\\')
        {
            return PathResolutionResult.Failure("non-rooted-path-refused");
        }
        // Reject NTFS Alternate Data Streams (any colon past drive letter index 1).
        if (rawPath.IndexOf(':', 2) >= 0)
        {
            return PathResolutionResult.Failure("ads-path-refused");
        }
        // Reject lexical 8.3 short-name segments (e.g. PROGRA~1) BEFORE handle open while allowing
        // legitimate filenames like backup~1 (live Windows also checks GetLongPathNameW for aliases).
        foreach (var seg in rawPath[3..].Split('\\'))
        {
            if (seg.Length > 0 && OperatorChannelProtocol.IsWindowsShortNameSegment(seg))
            {
                return PathResolutionResult.Failure("short-name-path-refused");
            }
        }

        var canonical = OperatorChannelProtocol.CanonicalizeWindowsPath(rawPath);
        if (canonical is null)
        {
            return PathResolutionResult.Failure("non-canonical-input-path");
        }
        return PathResolutionResult.Success(canonical, traversedReparsePoint: false);
    }

    /// <summary>
    /// Normalize a raw string returned by <c>GetFinalPathNameByHandleW</c>:
    /// rejects UNC/network paths (<c>\\?\UNC\...</c>, <c>\\server\share</c>),
    /// strips local extended prefix <c>\\?\</c> only for drive-letter paths, and
    /// validates via <see cref="OperatorChannelProtocol.CanonicalizeWindowsPath"/>.
    /// </summary>
    public static PathResolutionResult NormalizeKernelFinalPath(string? rawFinalPath, bool traversedReparsePoint)
    {
        if (string.IsNullOrWhiteSpace(rawFinalPath))
        {
            return PathResolutionResult.Failure("empty-final-path");
        }

        if (rawFinalPath.StartsWith(@"\\?\UNC\", StringComparison.OrdinalIgnoreCase)
            || rawFinalPath.StartsWith(@"\\.\UNC\", StringComparison.OrdinalIgnoreCase))
        {
            return PathResolutionResult.Failure("unc-reparse-escape-refused");
        }

        var stripped = rawFinalPath;
        if (stripped.StartsWith(@"\\?\", StringComparison.Ordinal))
        {
            stripped = stripped[4..];
        }
        else if (stripped.StartsWith(@"\\", StringComparison.Ordinal))
        {
            return PathResolutionResult.Failure("unc-path-refused");
        }

        var canonical = OperatorChannelProtocol.CanonicalizeWindowsPath(stripped);
        if (canonical is null)
        {
            return PathResolutionResult.Failure("non-canonical-final-path");
        }

        return PathResolutionResult.Success(canonical, traversedReparsePoint);
    }

    /// <summary>
    /// Resolve the canonical Browxai Windows state directory
    /// (<c>SHGetKnownFolderPath(FOLDERID_LocalAppData)\Browxai</c>) via the Win32
    /// shell API (never trusting the <c>LOCALAPPDATA</c> environment variable),
    /// matching Rust <c>seal_cli::win32_cli::default_state_dir</c>.
    /// </summary>
    [SupportedOSPlatform("windows")]
    public static string GetCanonicalLocalAppDataBrowxaiDir()
    {
        if (!OperatingSystem.IsWindows())
        {
            throw new PlatformNotSupportedException("GetCanonicalLocalAppDataBrowxaiDir requires Windows.");
        }
        var hr = SHGetKnownFolderPath(in FolderIdLocalAppData, KfFlagDefault, IntPtr.Zero, out var rawPtr);
        if (hr != 0 || rawPtr == IntPtr.Zero)
        {
            throw new InvalidOperationException($"SHGetKnownFolderPath(FOLDERID_LocalAppData) failed (hr=0x{hr:X8}).");
        }
        try
        {
            var localAppData = Marshal.PtrToStringUni(rawPtr);
            if (string.IsNullOrWhiteSpace(localAppData))
            {
                throw new InvalidOperationException("SHGetKnownFolderPath(FOLDERID_LocalAppData) returned empty path.");
            }
            var combined = Path.Combine(localAppData, "Browxai");
            var canonical = OperatorChannelProtocol.CanonicalizeWindowsPath(combined);
            return canonical ?? throw new InvalidOperationException("Canonicalization of Browxai state directory failed.");
        }
        finally
        {
            Marshal.FreeCoTaskMem(rawPtr);
        }
    }

    [SupportedOSPlatform("windows")]
    internal static string? TryGetKnownFolderCanonicalPath(Guid folderId)
    {
        if (!OperatingSystem.IsWindows())
        {
            return null;
        }
        var hr = SHGetKnownFolderPath(in folderId, KfFlagDefault, IntPtr.Zero, out var rawPtr);
        if (hr != 0 || rawPtr == IntPtr.Zero)
        {
            return null;
        }
        try
        {
            var raw = Marshal.PtrToStringUni(rawPtr);
            if (string.IsNullOrWhiteSpace(raw))
            {
                return null;
            }
            return OperatorChannelProtocol.CanonicalizeWindowsPath(raw.Trim().TrimEnd('\\'));
        }
        finally
        {
            Marshal.FreeCoTaskMem(rawPtr);
        }
    }

    public PathResolutionResult ResolveFinalCanonicalPath(string rawPath)
    {
        var inputCheck = ValidateInputPath(rawPath);
        if (!inputCheck.Ok || inputCheck.CanonicalPath is null)
        {
            return inputCheck;
        }
        if (!OperatingSystem.IsWindows())
        {
            return PathResolutionResult.Failure("platform-not-supported");
        }

        return ResolveFinalPathWin32(inputCheck.CanonicalPath, ancestorCheckDepth: 32);
    }

    public PathResolutionResult ResolveStrictNoReparsePath(string rawPath, int ancestorCheckDepth = 32)
    {
        var inputCheck = ValidateInputPath(rawPath);
        if (!inputCheck.Ok || inputCheck.CanonicalPath is null)
        {
            return inputCheck;
        }
        if (!OperatingSystem.IsWindows())
        {
            return PathResolutionResult.Failure("platform-not-supported");
        }

        var resolved = ResolveFinalPathWin32(inputCheck.CanonicalPath, ancestorCheckDepth);
        if (!resolved.Ok || resolved.CanonicalPath is null)
        {
            return resolved;
        }
        if (resolved.TraversedReparsePoint)
        {
            return PathResolutionResult.Failure("reparse-point-refused");
        }

        if (!string.Equals(inputCheck.CanonicalPath, resolved.CanonicalPath, StringComparison.OrdinalIgnoreCase))
        {
            return PathResolutionResult.Failure("reparse-point-redirect-refused");
        }

        return PathResolutionResult.Success(resolved.CanonicalPath, traversedReparsePoint: false);
    }

    [SupportedOSPlatform("windows")]
    private static PathResolutionResult ResolveFinalPathWin32(string canonicalInputPath, int ancestorCheckDepth)
    {
        // Reject ANY real NTFS 8.3 short-name alias (even typed in lowercase like C:\progra~1\...)
        // by verifying GetLongPathNameW matches the input path case-insensitively before opening handle.
        if (ExpandsToDifferentLongPathWin32(canonicalInputPath))
        {
            return PathResolutionResult.Failure("short-name-path-refused");
        }

        var traversedReparse = HasReparsePointInChainWin32(canonicalInputPath, ancestorCheckDepth);

        var handle = CreateFileW(
            canonicalInputPath,
            FileReadAttributes,
            FileShareAll,
            IntPtr.Zero,
            OpenExisting,
            FileFlagBackupSemantics,
            IntPtr.Zero);
        if (handle == InvalidHandleValue || handle == IntPtr.Zero)
        {
            return PathResolutionResult.Failure("path-open-failed");
        }

        using var safeHandle = new SafeFileHandle(handle, ownsHandle: true);
        var required = GetFinalPathNameByHandleW(
            safeHandle.DangerousGetHandle(),
            null,
            0,
            FileNameNormalized | VolumeNameDos);
        if (required == 0 || required > 32_768)
        {
            return PathResolutionResult.Failure("final-path-query-failed");
        }

        var buffer = new char[required];
        var written = GetFinalPathNameByHandleW(
            safeHandle.DangerousGetHandle(),
            buffer,
            (uint)buffer.Length,
            FileNameNormalized | VolumeNameDos);
        if (written == 0 || written >= buffer.Length)
        {
            return PathResolutionResult.Failure("final-path-query-failed");
        }

        var finalRaw = new string(buffer, 0, (int)written);
        return NormalizeKernelFinalPath(finalRaw, traversedReparse);
    }

    [SupportedOSPlatform("windows")]
    private static bool HasReparsePointInChainWin32(string path, int ancestorCheckDepth)
    {
        var current = path.TrimEnd('\\');
        for (var depth = 0; depth < ancestorCheckDepth && !string.IsNullOrEmpty(current); depth++)
        {
            if (current.Length <= 2 && current.EndsWith(':'))
            {
                break;
            }
            var attrs = GetFileAttributesW(current);
            if (attrs == InvalidFileAttributes)
            {
                return true;
            }
            if ((attrs & FileAttributeReparsePoint) != 0)
            {
                return true;
            }
            var parent = Path.GetDirectoryName(current);
            if (string.IsNullOrEmpty(parent) || string.Equals(parent, current, StringComparison.OrdinalIgnoreCase))
            {
                break;
            }
            current = parent.TrimEnd('\\');
        }
        return false;
    }

    [SupportedOSPlatform("windows")]
    internal static string GetLongPathOrOriginalWin32(string path)
    {
        if (string.IsNullOrWhiteSpace(path))
        {
            return path;
        }
        var required = GetLongPathNameW(path, null, 0);
        if (required == 0 || required > 32_768)
        {
            return path;
        }
        var buffer = new char[required];
        var written = GetLongPathNameW(path, buffer, (uint)buffer.Length);
        if (written == 0 || written >= buffer.Length)
        {
            return path;
        }
        return new string(buffer, 0, (int)written);
    }

    [SupportedOSPlatform("windows")]
    private static bool ExpandsToDifferentLongPathWin32(string canonicalInputPath)
    {
        var longPath = GetLongPathOrOriginalWin32(canonicalInputPath);
        return !string.Equals(canonicalInputPath, longPath, StringComparison.OrdinalIgnoreCase);
    }

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern uint GetLongPathNameW(
        string lpszShortPath,
        [Out] char[]? lpszLongPath,
        uint cchBuffer);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr CreateFileW(
        string lpFileName,
        uint dwDesiredAccess,
        uint dwShareMode,
        IntPtr lpSecurityAttributes,
        uint dwCreationDisposition,
        uint dwFlagsAndAttributes,
        IntPtr hTemplateFile);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern uint GetFinalPathNameByHandleW(
        IntPtr hFile,
        [Out] char[]? lpszFilePath,
        uint cchFilePath,
        uint dwFlags);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern uint GetFileAttributesW(string lpFileName);

    [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
    private static extern int SHGetKnownFolderPath(
        in Guid rfid,
        uint dwFlags,
        IntPtr hToken,
        out IntPtr ppszPath);
}
