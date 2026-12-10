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
    /// Resolve any NTFS junctions/symlinks via open handle (<c>CreateFileW</c> +
    /// <c>GetFinalPathNameByHandleW</c>), refuse UNC/network targets, ADS, reserved
    /// device names, and 8.3 names, and canonicalize via
    /// <see cref="OperatorChannelProtocol.CanonicalizeWindowsPath"/>.
    /// </summary>
    PathResolutionResult ResolveFinalCanonicalPath(string rawPath);

    /// <summary>
    /// Strict Browxai-owned file check: fails closed if <paramref name="rawPath"/>
    /// or any ancestor up to <paramref name="ancestorCheckDepth"/> carries
    /// <c>FILE_ATTRIBUTE_REPARSE_POINT</c>, OR if the final path differs from the
    /// canonical path.
    /// </summary>
    PathResolutionResult ResolveStrictNoReparsePath(string rawPath, int ancestorCheckDepth = 3);
}

/// <summary>
/// Win32 NTFS junction/symlink resolver backed by <c>CreateFileW</c> +
/// <c>GetFinalPathNameByHandleW</c> (RFC 0028 section 4.1, W-T6, W2c).
/// </summary>
public sealed class WindowsPathResolver : IWindowsPathResolver
{
    public static readonly WindowsPathResolver Default = new();

    private const uint FileReadAttributes = 0x0080;
    private const uint FileShareAll = 0x00000001 | 0x00000002 | 0x00000004;
    private const uint OpenExisting = 3;
    private const uint FileFlagBackupSemantics = 0x02000000;
    private const uint FileNameNormalized = 0x0;
    private const uint VolumeNameDos = 0x0;
    private const uint InvalidFileAttributes = 0xFFFFFFFF;
    private const uint FileAttributeReparsePoint = 0x00000400;
    private static readonly IntPtr InvalidHandleValue = new(-1);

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

    public PathResolutionResult ResolveFinalCanonicalPath(string rawPath)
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
        // Reject NTFS Alternate Data Streams (any colon past drive letter index 1).
        if (rawPath.Length > 2 && rawPath.IndexOf(':', 2) >= 0)
        {
            return PathResolutionResult.Failure("ads-path-refused");
        }
        if (!OperatingSystem.IsWindows())
        {
            return PathResolutionResult.Failure("platform-not-supported");
        }

        return ResolveFinalPathWin32(rawPath, ancestorCheckDepth: 16);
    }

    public PathResolutionResult ResolveStrictNoReparsePath(string rawPath, int ancestorCheckDepth = 3)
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
        if (rawPath.Length > 2 && rawPath.IndexOf(':', 2) >= 0)
        {
            return PathResolutionResult.Failure("ads-path-refused");
        }
        if (!OperatingSystem.IsWindows())
        {
            return PathResolutionResult.Failure("platform-not-supported");
        }

        var resolved = ResolveFinalPathWin32(rawPath, ancestorCheckDepth);
        if (!resolved.Ok || resolved.CanonicalPath is null)
        {
            return resolved;
        }
        if (resolved.TraversedReparsePoint)
        {
            return PathResolutionResult.Failure("reparse-point-refused");
        }

        var inputCanonical = OperatorChannelProtocol.CanonicalizeWindowsPath(rawPath);
        if (inputCanonical is null
            || !string.Equals(inputCanonical, resolved.CanonicalPath, StringComparison.OrdinalIgnoreCase))
        {
            return PathResolutionResult.Failure("reparse-point-redirect-refused");
        }

        return PathResolutionResult.Success(resolved.CanonicalPath, traversedReparsePoint: false);
    }

    [SupportedOSPlatform("windows")]
    private static PathResolutionResult ResolveFinalPathWin32(string rawPath, int ancestorCheckDepth)
    {
        var traversedReparse = HasReparsePointInChainWin32(rawPath, ancestorCheckDepth);

        var handle = CreateFileW(
            rawPath,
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
}
