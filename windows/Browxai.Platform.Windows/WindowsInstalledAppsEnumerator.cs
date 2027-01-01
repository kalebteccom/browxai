#nullable enable

using System;
using System.Buffers.Binary;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using System.Text;
using System.Threading;
using System.Xml;
using Browxai.Core;
using Microsoft.Win32.SafeHandles;

namespace Browxai.Platform.Windows;

public enum InstalledAppConflictKind
{
    None,
    AlreadyAlwaysAllowed,
    Permabanned,
    BuiltInPermabanned,
}

public sealed record InstalledWindowsAppCandidate(
    string CanonicalIdentity,
    WindowsDesktopIdentityForm IdentityForm,
    string DisplayName,
    string Subtitle,
    string? Publisher,
    DesktopAppSigner Signer,
    string? ExecutablePath,
    string? HighReachCategory,
    InstalledAppConflictKind Conflict,
    string? TeamId = null);

public sealed record InstalledAppsEnumerationResult(
    IReadOnlyList<InstalledWindowsAppCandidate> Apps,
    bool Truncated,
    bool TimedOut,
    int StartMenuShortcutsScanned,
    int MsixPackagesScanned);

public sealed record ExecutableMetadataSnapshot(
    string? DisplayName,
    DesktopAppSigner Signer);

public sealed record RawMsixInstalledApp(
    string PackageFamilyName,
    string ApplicationId,
    string? DisplayName,
    string? PublisherDisplayName);

public interface IShortcutTargetResolver
{
    string? TryResolveShortcutTargetPath(string shortcutPath, int maxFileBytes);
}

public interface IExecutableMetadataInspector
{
    ExecutableMetadataSnapshot Inspect(string canonicalExecutablePath);
}

public interface IMsixInstalledAppsSource
{
    IReadOnlyList<RawMsixInstalledApp> Enumerate(
        int maxPackages,
        TimeSpan remainingBudget,
        CancellationToken ct,
        out int packagesScanned,
        out bool timedOut);
}

/// <summary>
/// Read-only installed Windows app picker enumerator for Settings &gt; Desktop Apps
/// (RFC 0028 W3b3 §1 / §2.8 / S2 / S13):
/// - Scans Start Menu <c>.lnk</c> shortcuts (bounded file-size, depth, count, and wall-clock caps;
///   refusing reparse points, non-<c>.exe</c> / <c>.cmd</c> / <c>.bat</c> / <c>.ps1</c> / broken
///   targets; resolving junctions via <see cref="IWindowsPathResolver.ResolveFinalCanonicalPath"/>;
///   and looking up Authenticode signer + PE <c>VS_VERSION_INFO</c> display name via
///   <see cref="WindowsAuthenticodeVerifier"/>).
/// - Enumerates current-user MSIX installed packages (strictly read-only via injectable
///   <see cref="IMsixInstalledAppsSource"/> backed by Win32 AppModel registry + bounded
///   DTD-prohibited <c>AppxManifest.xml</c> parsing + <c>PackageFamilyNameFromFullName</c>).
/// - Emits canonical <c>path:&lt;exe&gt;</c> and <c>aumid:&lt;PFN&gt;!&lt;AppId&gt;</c> identities
///   with <c>TeamId = null</c>, sanitizes all display names via
///   <see cref="OperatorPromptModel.SanitizeOneLine"/>, excludes self-app install roots/identities,
///   and marks conflicts against existing <c>desktopAlwaysAllow</c>, <c>desktopPermaban</c>, and
///   built-in Permaban lists.
/// - Never crashes on headless Windows Server / CI when Start Menu or MSIX stores are absent.
/// </summary>
public sealed class WindowsInstalledAppsEnumerator
{
    public const int DefaultMaxShortcutsToScan = 512;
    public const int DefaultMaxMsixPackagesToScan = 256;
    public const int DefaultMaxReturnedApps = 256;
    public const int DefaultMaxShortcutFileBytes = 64 * 1024;
    public const int DefaultMaxDirectoryDepth = 6;
    public static readonly TimeSpan DefaultTimeout = TimeSpan.FromSeconds(5);

    private readonly IReadOnlyList<string> _startMenuRoots;
    private readonly IWindowsPathResolver _pathResolver;
    private readonly IShortcutTargetResolver _shortcutResolver;
    private readonly IExecutableMetadataInspector _metadataInspector;
    private readonly IMsixInstalledAppsSource _msixSource;
    private readonly int _maxShortcutsToScan;
    private readonly int _maxMsixPackagesToScan;
    private readonly int _maxReturnedApps;
    private readonly int _maxShortcutFileBytes;
    private readonly int _maxDirectoryDepth;
    private readonly TimeSpan _timeout;

    public WindowsInstalledAppsEnumerator(
        IReadOnlyList<string>? startMenuRoots = null,
        IWindowsPathResolver? pathResolver = null,
        IShortcutTargetResolver? shortcutResolver = null,
        IExecutableMetadataInspector? metadataInspector = null,
        IMsixInstalledAppsSource? msixSource = null,
        int maxShortcutsToScan = DefaultMaxShortcutsToScan,
        int maxMsixPackagesToScan = DefaultMaxMsixPackagesToScan,
        int maxReturnedApps = DefaultMaxReturnedApps,
        int maxShortcutFileBytes = DefaultMaxShortcutFileBytes,
        int maxDirectoryDepth = DefaultMaxDirectoryDepth,
        TimeSpan? timeout = null)
    {
        if (maxShortcutsToScan < 0) throw new ArgumentOutOfRangeException(nameof(maxShortcutsToScan));
        if (maxMsixPackagesToScan < 0) throw new ArgumentOutOfRangeException(nameof(maxMsixPackagesToScan));
        if (maxReturnedApps <= 0) throw new ArgumentOutOfRangeException(nameof(maxReturnedApps));
        if (maxShortcutFileBytes <= 0) throw new ArgumentOutOfRangeException(nameof(maxShortcutFileBytes));
        if (maxDirectoryDepth < 0) throw new ArgumentOutOfRangeException(nameof(maxDirectoryDepth));

        _startMenuRoots = startMenuRoots ?? ResolveDefaultStartMenuRoots();
        _pathResolver = pathResolver ?? WindowsPathResolver.Default;
        _shortcutResolver = shortcutResolver ?? WindowsShortcutTargetResolver.Default;
        _metadataInspector = metadataInspector ?? WindowsExecutableMetadataInspector.Default;
        _msixSource = msixSource ?? WindowsRegistryMsixAppsSource.Default;
        _maxShortcutsToScan = maxShortcutsToScan;
        _maxMsixPackagesToScan = maxMsixPackagesToScan;
        _maxReturnedApps = maxReturnedApps;
        _maxShortcutFileBytes = maxShortcutFileBytes;
        _maxDirectoryDepth = maxDirectoryDepth;
        _timeout = timeout ?? DefaultTimeout;
    }

    public InstalledAppsEnumerationResult Enumerate(
        WindowsRuntimeSelfIdentity? windowsSelf = null,
        IReadOnlyList<string>? existingAlwaysAllowIds = null,
        IReadOnlyList<string>? existingPermabanIds = null,
        CancellationToken ct = default)
    {
        var sw = Stopwatch.StartNew();
        var seen = new Dictionary<string, InstalledWindowsAppCandidate>(StringComparer.OrdinalIgnoreCase);
        var truncated = false;
        var timedOut = false;
        var shortcutsScanned = 0;

        var allows = existingAlwaysAllowIds ?? [];
        var bans = existingPermabanIds ?? [];

        // 1. Scan Start Menu .lnk shortcuts (bounded, read-only, no reparse traversal).
        if (_maxShortcutsToScan > 0)
        {
            foreach (var root in _startMenuRoots)
            {
                if (IsBudgetExpired(sw, ct, ref timedOut, ref truncated))
                {
                    break;
                }
                if (shortcutsScanned >= _maxShortcutsToScan || seen.Count >= _maxReturnedApps)
                {
                    truncated = true;
                    break;
                }
                ScanStartMenuRoot(
                    root,
                    windowsSelf,
                    allows,
                    bans,
                    seen,
                    sw,
                    ct,
                    ref shortcutsScanned,
                    ref truncated,
                    ref timedOut);
            }
        }

        // 2. Enumerate MSIX installed packages within remaining wall-clock budget.
        var msixScanned = 0;
        var remaining = _timeout - sw.Elapsed;
        if (!ct.IsCancellationRequested && remaining > TimeSpan.Zero && _maxMsixPackagesToScan > 0 && seen.Count < _maxReturnedApps)
        {
            var msixApps = _msixSource.Enumerate(_maxMsixPackagesToScan, remaining, ct, out msixScanned, out var msixTimedOut);
            if (msixTimedOut)
            {
                timedOut = true;
                truncated = true;
            }
            if (msixScanned >= _maxMsixPackagesToScan)
            {
                truncated = true;
            }
            foreach (var raw in msixApps)
            {
                if (IsBudgetExpired(sw, ct, ref timedOut, ref truncated))
                {
                    break;
                }
                if (seen.Count >= _maxReturnedApps)
                {
                    truncated = true;
                    break;
                }
                TryAddMsixCandidate(raw, windowsSelf, allows, bans, seen);
            }
        }
        else if (sw.Elapsed >= _timeout)
        {
            timedOut = true;
            truncated = true;
        }

        var ordered = seen.Values
            .OrderBy(a => a.DisplayName, StringComparer.OrdinalIgnoreCase)
            .ThenBy(a => a.CanonicalIdentity, StringComparer.OrdinalIgnoreCase)
            .ToList();

        return new InstalledAppsEnumerationResult(
            Apps: ordered,
            Truncated: truncated || timedOut,
            TimedOut: timedOut,
            StartMenuShortcutsScanned: shortcutsScanned,
            MsixPackagesScanned: msixScanned);
    }

    private bool IsBudgetExpired(Stopwatch sw, CancellationToken ct, ref bool timedOut, ref bool truncated)
    {
        if (sw.Elapsed >= _timeout)
        {
            timedOut = true;
            truncated = true;
            return true;
        }
        return ct.IsCancellationRequested;
    }

    /// <summary><c>SLDF_HAS_DARWINID</c> (MSI-advertised shortcut flag; refused before COM <c>IShellLinkW</c>).</summary>
    public const uint ShellLinkFlagHasDarwinId = 0x00001000u;

    /// <summary>
    /// Validate the 76-byte MS-SHLLINK header (<c>HeaderSize == 0x4C</c> and <c>CLSID_ShellLink</c>)
    /// and extract <c>LinkFlags</c> so callers can reject <c>SLDF_HAS_DARWINID</c> (MSI-advertised)
    /// shortcuts before any COM <c>IShellLinkW</c> activation.
    /// </summary>
    public static bool TryReadShellLinkHeaderFlags(ReadOnlySpan<byte> bytes, out uint linkFlags)
    {
        linkFlags = 0;
        if (bytes.Length < 76 || bytes.Length > DefaultMaxShortcutFileBytes * 4)
        {
            return false;
        }
        if (BinaryPrimitives.ReadUInt32LittleEndian(bytes[0..4]) != 0x0000004Cu)
        {
            return false;
        }
        ReadOnlySpan<byte> expectedClsid =
        [
            0x01, 0x14, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00,
            0xC0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46,
        ];
        if (!bytes.Slice(4, 16).SequenceEqual(expectedClsid))
        {
            return false;
        }
        linkFlags = BinaryPrimitives.ReadUInt32LittleEndian(bytes[20..24]);
        return true;
    }

    /// <summary>
    /// Pure bounded MS-SHLLINK (<c>.lnk</c>) binary parser extracting a local filesystem target
    /// path from <c>LinkInfo</c> (<c>LocalBasePathUnicode</c> / <c>LocalBasePath</c> +
    /// <c>CommonPathSuffix</c>) without COM activation or shell execution. Refuses malformed
    /// headers, MSI-advertised (<c>SLDF_HAS_DARWINID</c>) shortcuts, network/UNC link targets,
    /// and oversized buffers.
    /// </summary>
    public static string? TryParseShellLinkTargetPath(ReadOnlySpan<byte> bytes)
    {
        if (!TryReadShellLinkHeaderFlags(bytes, out var linkFlags))
        {
            return null;
        }
        if ((linkFlags & ShellLinkFlagHasDarwinId) != 0)
        {
            return null;
        }

        const uint hasLinkTargetIdList = 0x00000001u;
        const uint hasLinkInfo = 0x00000002u;

        var offset = 76;
        if ((linkFlags & hasLinkTargetIdList) != 0)
        {
            if (offset + 2 > bytes.Length)
            {
                return null;
            }
            var idListSize = BinaryPrimitives.ReadUInt16LittleEndian(bytes.Slice(offset, 2));
            offset += 2 + idListSize;
            if (offset > bytes.Length)
            {
                return null;
            }
        }

        if ((linkFlags & hasLinkInfo) == 0)
        {
            return null;
        }

        if (offset + 28 > bytes.Length)
        {
            return null;
        }

        var linkInfoSize = BinaryPrimitives.ReadUInt32LittleEndian(bytes.Slice(offset, 4));
        var linkInfoHeaderSize = BinaryPrimitives.ReadUInt32LittleEndian(bytes.Slice(offset + 4, 4));
        var linkInfoFlags = BinaryPrimitives.ReadUInt32LittleEndian(bytes.Slice(offset + 8, 4));
        if (linkInfoSize < 28 || linkInfoHeaderSize < 28 || offset + linkInfoSize > (uint)bytes.Length)
        {
            return null;
        }

        const uint volumeIdAndLocalBasePath = 0x00000001u;
        if ((linkInfoFlags & volumeIdAndLocalBasePath) == 0)
        {
            return null;
        }

        var infoSlice = bytes.Slice(offset, checked((int)linkInfoSize));
        string? basePath = null;
        string? suffix = null;

        if (linkInfoHeaderSize >= 36 && infoSlice.Length >= 36)
        {
            var localBaseUnicodeOff = BinaryPrimitives.ReadUInt32LittleEndian(infoSlice.Slice(28, 4));
            var commonSuffixUnicodeOff = BinaryPrimitives.ReadUInt32LittleEndian(infoSlice.Slice(32, 4));
            if (localBaseUnicodeOff > 0 && localBaseUnicodeOff < (uint)infoSlice.Length)
            {
                basePath = ReadNullTerminatedUtf16(infoSlice[(int)localBaseUnicodeOff..]);
            }
            if (commonSuffixUnicodeOff > 0 && commonSuffixUnicodeOff < (uint)infoSlice.Length)
            {
                suffix = ReadNullTerminatedUtf16(infoSlice[(int)commonSuffixUnicodeOff..]);
            }
        }

        if (string.IsNullOrEmpty(basePath))
        {
            var localBaseOff = BinaryPrimitives.ReadUInt32LittleEndian(infoSlice.Slice(16, 4));
            var commonSuffixOff = BinaryPrimitives.ReadUInt32LittleEndian(infoSlice.Slice(24, 4));
            if (HasNonAsciiString(infoSlice, localBaseOff) || HasNonAsciiString(infoSlice, commonSuffixOff))
            {
                // Written in the code page of the PC that made the shortcut: leave it to IShellLinkW.
                return null;
            }
            if (localBaseOff > 0 && localBaseOff < (uint)infoSlice.Length)
            {
                basePath = ReadNullTerminatedAscii(infoSlice[(int)localBaseOff..]);
            }
            if (commonSuffixOff > 0 && commonSuffixOff < (uint)infoSlice.Length)
            {
                suffix = ReadNullTerminatedAscii(infoSlice[(int)commonSuffixOff..]);
            }
        }

        if (string.IsNullOrWhiteSpace(basePath))
        {
            return null;
        }
        if (string.IsNullOrEmpty(suffix))
        {
            return basePath.Trim();
        }
        return basePath.EndsWith('\\')
            ? (basePath + suffix).Trim()
            : (basePath + "\\" + suffix).Trim();
    }

    /// <summary>
    /// Strict target-extension filter: accepts ONLY absolute local <c>.exe</c> paths and
    /// refuses script shims (<c>.cmd</c>, <c>.bat</c>, <c>.ps1</c>, <c>.vbs</c>, <c>.js</c>),
    /// installers, shortcuts, and non-executables.
    /// </summary>
    public static bool IsAllowedExecutableTargetPath(string? rawTargetPath)
    {
        if (string.IsNullOrWhiteSpace(rawTargetPath))
        {
            return false;
        }
        var trimmed = rawTargetPath.Trim();
        var check = WindowsPathResolver.ValidateInputPath(trimmed);
        if (!check.Ok || check.CanonicalPath is null)
        {
            return false;
        }
        return check.CanonicalPath.EndsWith(".exe", StringComparison.OrdinalIgnoreCase);
    }

    private void ScanStartMenuRoot(
        string rootDir,
        WindowsRuntimeSelfIdentity? windowsSelf,
        IReadOnlyList<string> allows,
        IReadOnlyList<string> bans,
        Dictionary<string, InstalledWindowsAppCandidate> seen,
        Stopwatch sw,
        CancellationToken ct,
        ref int shortcutsScanned,
        ref bool truncated,
        ref bool timedOut)
    {
        if (string.IsNullOrWhiteSpace(rootDir) || !IsSafeNonReparseDirectory(rootDir))
        {
            return;
        }

        var stack = new Stack<(string Dir, int Depth)>();
        stack.Push((rootDir, 0));

        while (stack.Count > 0)
        {
            if (IsBudgetExpired(sw, ct, ref timedOut, ref truncated))
            {
                return;
            }
            if (shortcutsScanned >= _maxShortcutsToScan || seen.Count >= _maxReturnedApps)
            {
                truncated = true;
                return;
            }

            var (currentDir, depth) = stack.Pop();
            IEnumerable<string> files;
            try
            {
                files = Directory.EnumerateFiles(currentDir, "*.lnk");
            }
            catch
            {
                continue;
            }

            foreach (var lnkPath in files)
            {
                if (IsBudgetExpired(sw, ct, ref timedOut, ref truncated))
                {
                    return;
                }
                if (shortcutsScanned >= _maxShortcutsToScan || seen.Count >= _maxReturnedApps)
                {
                    truncated = true;
                    return;
                }
                if (!IsSafeNonReparseFile(lnkPath, _maxShortcutFileBytes))
                {
                    continue;
                }

                shortcutsScanned++;
                ProcessShortcut(lnkPath, windowsSelf, allows, bans, seen, sw, ct, ref timedOut, ref truncated);
            }

            if (depth >= _maxDirectoryDepth || IsBudgetExpired(sw, ct, ref timedOut, ref truncated))
            {
                if (timedOut || ct.IsCancellationRequested)
                {
                    return;
                }
                continue;
            }

            IEnumerable<string> subDirs;
            try
            {
                subDirs = Directory.EnumerateDirectories(currentDir);
            }
            catch
            {
                continue;
            }

            foreach (var sub in subDirs)
            {
                if (IsBudgetExpired(sw, ct, ref timedOut, ref truncated))
                {
                    return;
                }
                if (IsSafeNonReparseDirectory(sub))
                {
                    stack.Push((sub, depth + 1));
                }
            }
        }
    }

    private void ProcessShortcut(
        string lnkPath,
        WindowsRuntimeSelfIdentity? windowsSelf,
        IReadOnlyList<string> allows,
        IReadOnlyList<string> bans,
        Dictionary<string, InstalledWindowsAppCandidate> seen,
        Stopwatch sw,
        CancellationToken ct,
        ref bool timedOut,
        ref bool truncated)
    {
        if (IsBudgetExpired(sw, ct, ref timedOut, ref truncated))
        {
            return;
        }

        var rawTarget = _shortcutResolver is WindowsShortcutTargetResolver concreteResolver
            ? concreteResolver.TryResolveShortcutTargetPath(lnkPath, _maxShortcutFileBytes, () => ct.IsCancellationRequested || sw.Elapsed >= _timeout)
            : _shortcutResolver.TryResolveShortcutTargetPath(lnkPath, _maxShortcutFileBytes);
        if (IsBudgetExpired(sw, ct, ref timedOut, ref truncated) || !IsAllowedExecutableTargetPath(rawTarget))
        {
            return;
        }

        var resolved = _pathResolver.ResolveFinalCanonicalPath(rawTarget!);
        if (IsBudgetExpired(sw, ct, ref timedOut, ref truncated)
            || !resolved.Ok
            || string.IsNullOrEmpty(resolved.CanonicalPath))
        {
            return;
        }
        if (!resolved.CanonicalPath.EndsWith(".exe", StringComparison.OrdinalIgnoreCase))
        {
            return;
        }

        var canonicalIdentity = $"path:{resolved.CanonicalPath}";
        var parsed = OperatorChannelProtocol.TryParseWindowsDesktopIdentity(canonicalIdentity);
        if (parsed is null)
        {
            return;
        }

        // Exclude Browxai itself (install root, bundled helper/node, Browxai.exe).
        if (OperatorChannelProtocol.IsWindowsSelfApp(parsed.CanonicalFormatted, windowsSelf))
        {
            return;
        }
        if (seen.ContainsKey(parsed.ComparisonKey))
        {
            return;
        }

        if (IsBudgetExpired(sw, ct, ref timedOut, ref truncated))
        {
            return;
        }

        var metadata = _metadataInspector.Inspect(resolved.CanonicalPath);
        var fallbackStem = Path.GetFileNameWithoutExtension(lnkPath);
        var exeBasename = Path.GetFileName(resolved.CanonicalPath);
        var displayName = SanitizeDisplayName(metadata.DisplayName, fallbackStem, exeBasename);
        var subtitle = OperatorPromptModel.SanitizeOneLine(exeBasename, OperatorPromptModel.AppNameMaxChars);
        var publisher = ExtractPublisherDisplayName(metadata.Signer);
        var conflict = ClassifyConflict(parsed.CanonicalFormatted, allows, bans);
        var highReach = DesktopHighReach.CategoryForWindows(parsed.CanonicalFormatted);

        seen[parsed.ComparisonKey] = new InstalledWindowsAppCandidate(
            CanonicalIdentity: parsed.CanonicalFormatted,
            IdentityForm: WindowsDesktopIdentityForm.Path,
            DisplayName: displayName,
            Subtitle: subtitle,
            Publisher: publisher,
            Signer: metadata.Signer,
            ExecutablePath: resolved.CanonicalPath,
            HighReachCategory: highReach,
            Conflict: conflict,
            TeamId: null);
    }

    private static void TryAddMsixCandidate(
        RawMsixInstalledApp raw,
        WindowsRuntimeSelfIdentity? windowsSelf,
        IReadOnlyList<string> allows,
        IReadOnlyList<string> bans,
        Dictionary<string, InstalledWindowsAppCandidate> seen)
    {
        if (string.IsNullOrWhiteSpace(raw.PackageFamilyName) || string.IsNullOrWhiteSpace(raw.ApplicationId))
        {
            return;
        }

        var canonicalIdentity = $"aumid:{raw.PackageFamilyName.Trim()}!{raw.ApplicationId.Trim()}";
        var parsed = OperatorChannelProtocol.TryParseWindowsDesktopIdentity(canonicalIdentity);
        if (parsed is null || parsed.Form != WindowsDesktopIdentityForm.Aumid)
        {
            return;
        }

        // Exclude Browxai itself (matching MSIX PackageFamilyName).
        if (OperatorChannelProtocol.IsWindowsSelfApp(parsed.CanonicalFormatted, windowsSelf))
        {
            return;
        }
        if (seen.ContainsKey(parsed.ComparisonKey))
        {
            return;
        }

        var packagePrefix = raw.PackageFamilyName.Split('_')[0];
        var rawDisplay = IsUnresolvedMsResource(raw.DisplayName) ? packagePrefix : raw.DisplayName;
        var displayName = SanitizeDisplayName(rawDisplay, packagePrefix, raw.PackageFamilyName);
        var subtitle = OperatorPromptModel.SanitizeOneLine(raw.PackageFamilyName, OperatorPromptModel.AppNameMaxChars);
        var rawPub = IsUnresolvedMsResource(raw.PublisherDisplayName) ? null : raw.PublisherDisplayName;
        var publisher = string.IsNullOrWhiteSpace(rawPub)
            ? null
            : OperatorPromptModel.SanitizeOneLine(rawPub, OperatorPromptModel.DeveloperNameMaxChars);
        if (string.IsNullOrWhiteSpace(publisher))
        {
            publisher = null;
        }

        var conflict = ClassifyConflict(parsed.CanonicalFormatted, allows, bans);
        var highReach = DesktopHighReach.CategoryForWindows(parsed.CanonicalFormatted);

        seen[parsed.ComparisonKey] = new InstalledWindowsAppCandidate(
            CanonicalIdentity: parsed.CanonicalFormatted,
            IdentityForm: WindowsDesktopIdentityForm.Aumid,
            DisplayName: displayName,
            Subtitle: subtitle,
            Publisher: publisher,
            Signer: DesktopAppSigner.SignatureNotChecked,
            ExecutablePath: null,
            HighReachCategory: highReach,
            Conflict: conflict,
            TeamId: null);
    }

    private static InstalledAppConflictKind ClassifyConflict(
        string canonicalIdentity,
        IReadOnlyList<string> allows,
        IReadOnlyList<string> bans)
    {
        if (DesktopIdentity.IsBuiltInPermabanned(canonicalIdentity, DoctorFindingPlatform.Windows))
        {
            return InstalledAppConflictKind.BuiltInPermabanned;
        }
        if (bans.Any(b => DaemonSettingsParser.SameDesktopId(b, canonicalIdentity, DoctorFindingPlatform.Windows)))
        {
            return InstalledAppConflictKind.Permabanned;
        }
        if (allows.Any(a => DaemonSettingsParser.SameDesktopId(a, canonicalIdentity, DoctorFindingPlatform.Windows)))
        {
            return InstalledAppConflictKind.AlreadyAlwaysAllowed;
        }
        return InstalledAppConflictKind.None;
    }

    private static string SanitizeDisplayName(string? primary, string? fallback, string finalFallback)
    {
        foreach (var candidate in new[] { primary, fallback, finalFallback })
        {
            if (string.IsNullOrWhiteSpace(candidate))
            {
                continue;
            }
            var sanitized = OperatorPromptModel.SanitizeOneLine(candidate, OperatorPromptModel.AppNameMaxChars);
            if (!string.IsNullOrWhiteSpace(sanitized))
            {
                return sanitized;
            }
        }
        return "Application";
    }

    private static string? ExtractPublisherDisplayName(DesktopAppSigner signer)
    {
        if (signer.Kind != DesktopAppSignerKind.AuthenticodeSigned || string.IsNullOrWhiteSpace(signer.PublisherName))
        {
            return null;
        }
        var sanitized = OperatorPromptModel.SanitizeOneLine(signer.PublisherName, OperatorPromptModel.DeveloperNameMaxChars);
        return string.IsNullOrWhiteSpace(sanitized) ? null : sanitized;
    }

    private static bool IsUnresolvedMsResource(string? value) =>
        !string.IsNullOrWhiteSpace(value)
        && value.TrimStart().StartsWith("ms-resource:", StringComparison.OrdinalIgnoreCase);

    private static bool IsSafeNonReparseDirectory(string dirPath)
    {
        if (OperatingSystem.IsWindows())
        {
            var attrs = WindowsSecurityPrimitives.NativeMethods.GetFileAttributesW(dirPath);
            return attrs != WindowsSecurityPrimitives.NativeMethods.InvalidFileAttributes
                && (attrs & WindowsSecurityPrimitives.NativeMethods.FileAttributeDirectory) != 0
                && (attrs & WindowsSecurityPrimitives.NativeMethods.FileAttributeReparsePoint) == 0;
        }
        try
        {
            var info = new DirectoryInfo(dirPath);
            return info.Exists && info.LinkTarget is null && (info.Attributes & FileAttributes.ReparsePoint) == 0;
        }
        catch
        {
            return false;
        }
    }

    private static bool IsSafeNonReparseFile(string filePath, int maxBytes)
    {
        if (OperatingSystem.IsWindows())
        {
            var attrs = WindowsSecurityPrimitives.NativeMethods.GetFileAttributesW(filePath);
            if (attrs == WindowsSecurityPrimitives.NativeMethods.InvalidFileAttributes
                || (attrs & WindowsSecurityPrimitives.NativeMethods.FileAttributeDirectory) != 0
                || (attrs & WindowsSecurityPrimitives.NativeMethods.FileAttributeReparsePoint) != 0)
            {
                return false;
            }
        }
        try
        {
            var info = new FileInfo(filePath);
            return info.Exists
                && info.LinkTarget is null
                && (info.Attributes & FileAttributes.ReparsePoint) == 0
                && info.Length > 0
                && info.Length <= maxBytes;
        }
        catch
        {
            return false;
        }
    }

    private static bool HasNonAsciiString(ReadOnlySpan<byte> slice, uint offset)
    {
        if (offset == 0 || offset >= (uint)slice.Length)
        {
            return false;
        }
        var text = slice[(int)offset..];
        var end = text.IndexOf((byte)0);
        return !Ascii.IsValid(end < 0 ? text : text[..end]);
    }

    private static string? ReadNullTerminatedAscii(ReadOnlySpan<byte> slice)
    {
        var end = slice.IndexOf((byte)0);
        if (end <= 0)
        {
            return null;
        }
        return Encoding.ASCII.GetString(slice[..end]);
    }

    private static string? ReadNullTerminatedUtf16(ReadOnlySpan<byte> slice)
    {
        var charLen = slice.Length / 2;
        for (var i = 0; i < charLen; i++)
        {
            if (slice[i * 2] == 0 && slice[i * 2 + 1] == 0)
            {
                return i == 0 ? null : Encoding.Unicode.GetString(slice[..(i * 2)]);
            }
        }
        return null;
    }

    private static IReadOnlyList<string> ResolveDefaultStartMenuRoots()
    {
        var roots = new List<string>(2);
        if (OperatingSystem.IsWindows())
        {
            var userPrograms = WindowsPathResolver.TryGetKnownFolderCanonicalPath(WindowsPathResolver.FolderIdPrograms);
            if (!string.IsNullOrEmpty(userPrograms))
            {
                roots.Add(userPrograms);
            }
            var commonPrograms = WindowsPathResolver.TryGetKnownFolderCanonicalPath(WindowsPathResolver.FolderIdCommonPrograms);
            if (!string.IsNullOrEmpty(commonPrograms)
                && !roots.Contains(commonPrograms, StringComparer.OrdinalIgnoreCase))
            {
                roots.Add(commonPrograms);
            }
        }
        return roots;
    }
}

/// <summary>
/// Read-only <c>.lnk</c> target resolver: parses MS-SHLLINK binary <c>LinkInfo</c> first
/// (bounded file read, zero COM activation), falling back on Windows to read-only COM
/// <c>IShellLinkW.GetPath(SLGP_RAWPATH)</c> (never calling <c>IShellLinkW.Resolve</c>).
/// </summary>
public sealed class WindowsShortcutTargetResolver : IShortcutTargetResolver
{
    public static readonly WindowsShortcutTargetResolver Default = new();

    private readonly Func<string, string?>? _comFallbackOverride;

    public WindowsShortcutTargetResolver()
        : this(null)
    {
    }

    internal WindowsShortcutTargetResolver(Func<string, string?>? comFallbackOverride)
    {
        _comFallbackOverride = comFallbackOverride;
    }

    private const uint StgmRead = 0x00000000;
    private const uint SlgpRawPath = 0x00000004;
    private const uint ClsctxInprocServer = 0x1;
    private const uint CoInitApartmentThreaded = 0x2;
    private const uint CoInitDisableOle1Dde = 0x4;
    private const int SOk = 0;
    private const int SFalse = 1;
    private const int RpcEChangedMode = unchecked((int)0x80010106);

    private static readonly Guid ClsidShellLink = new("00021401-0000-0000-C000-000000000046");
    private static readonly Guid IidShellLinkW = new("000214F9-0000-0000-C000-000000000046");

    public string? TryResolveShortcutTargetPath(string shortcutPath, int maxFileBytes) =>
        TryResolveShortcutTargetPath(shortcutPath, maxFileBytes, shouldStopBeforeComFallback: null);

    internal string? TryResolveShortcutTargetPath(
        string shortcutPath,
        int maxFileBytes,
        Func<bool>? shouldStopBeforeComFallback)
    {
        if (string.IsNullOrWhiteSpace(shortcutPath) || maxFileBytes <= 0)
        {
            return null;
        }

        byte[]? bytes;
        if (OperatingSystem.IsWindows())
        {
            bytes = WindowsRegistryMsixAppsSource.TryReadBoundedNonReparseBytes(shortcutPath, maxFileBytes);
            if (bytes is null)
            {
                return null;
            }
        }
        else
        {
            try
            {
                var info = new FileInfo(shortcutPath);
                if (!info.Exists || info.LinkTarget is not null || (info.Attributes & FileAttributes.ReparsePoint) != 0)
                {
                    return null;
                }
                using var fs = new FileStream(shortcutPath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite);
                if (fs.Length <= 0 || fs.Length > maxFileBytes)
                {
                    return null;
                }
                bytes = new byte[fs.Length];
                var read = 0;
                while (read < bytes.Length)
                {
                    var n = fs.Read(bytes, read, bytes.Length - read);
                    if (n <= 0)
                    {
                        break;
                    }
                    read += n;
                }
                if (read != bytes.Length)
                {
                    return null;
                }
            }
            catch
            {
                return null;
            }
        }

        // Refuse malformed headers and MSI-advertised shortcuts (SLDF_HAS_DARWINID) BEFORE any COM
        // IShellLinkW activation so msi.dll can never be triggered for repair or UI dialogs.
        if (!WindowsInstalledAppsEnumerator.TryReadShellLinkHeaderFlags(bytes, out var linkFlags)
            || (linkFlags & WindowsInstalledAppsEnumerator.ShellLinkFlagHasDarwinId) != 0)
        {
            return null;
        }

        var binaryTarget = WindowsInstalledAppsEnumerator.TryParseShellLinkTargetPath(bytes);
        if (!string.IsNullOrWhiteSpace(binaryTarget))
        {
            return binaryTarget;
        }

        if (shouldStopBeforeComFallback?.Invoke() == true)
        {
            return null;
        }

        if (_comFallbackOverride is not null)
        {
            return _comFallbackOverride(shortcutPath);
        }

        return OperatingSystem.IsWindows()
            ? TryResolveViaComShellLinkWin32(shortcutPath)
            : null;
    }

    [SupportedOSPlatform("windows")]
    private static string? TryResolveViaComShellLinkWin32(string shortcutPath)
    {
        // Re-check directory chain + non-reparse before COM IPersistFile.Load (residual: IPersistFile
        // re-opens by path; we already parsed & rejected DarwinID/oversized/reparse shortcuts above).
        var parent = Path.GetDirectoryName(shortcutPath);
        if (string.IsNullOrEmpty(parent) || !WindowsSecurityPrimitives.VerifyDirectoryChainNoReparse(parent))
        {
            return null;
        }
        var attrs = WindowsSecurityPrimitives.NativeMethods.GetFileAttributesW(shortcutPath);
        if (attrs == WindowsSecurityPrimitives.NativeMethods.InvalidFileAttributes
            || (attrs & WindowsSecurityPrimitives.NativeMethods.FileAttributeDirectory) != 0
            || (attrs & WindowsSecurityPrimitives.NativeMethods.FileAttributeReparsePoint) != 0)
        {
            return null;
        }

        var coInitHr = CoInitializeEx(IntPtr.Zero, CoInitApartmentThreaded | CoInitDisableOle1Dde);
        var shouldUninit = coInitHr is SOk or SFalse;
        if (!shouldUninit && coInitHr != RpcEChangedMode)
        {
            return null;
        }

        object? comObj = null;
        try
        {
            var clsid = ClsidShellLink;
            var iid = IidShellLinkW;
            var hr = CoCreateInstance(ref clsid, IntPtr.Zero, ClsctxInprocServer, ref iid, out comObj);
            if (hr != SOk || comObj is not IShellLinkW link || comObj is not IPersistFile persistFile)
            {
                return null;
            }
            if (persistFile.Load(shortcutPath, StgmRead) != SOk)
            {
                return null;
            }
            var buf = new StringBuilder(1024);
            var pathHr = link.GetPath(buf, buf.Capacity, IntPtr.Zero, SlgpRawPath);
            if (pathHr != SOk || buf.Length == 0)
            {
                return null;
            }
            return buf.ToString();
        }
        catch
        {
            return null;
        }
        finally
        {
            if (comObj is not null)
            {
                Marshal.FinalReleaseComObject(comObj);
            }
            if (shouldUninit)
            {
                CoUninitialize();
            }
        }
    }

    [ComImport]
    [Guid("000214F9-0000-0000-C000-000000000046")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IShellLinkW
    {
        [PreserveSig]
        int GetPath(
            [Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder pszFile,
            int cchMaxPath,
            IntPtr pfd,
            uint fFlags);
    }

    [ComImport]
    [Guid("0000010B-0000-0000-C000-000000000046")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IPersistFile
    {
        [PreserveSig]
        int GetClassID(out Guid pClassID);

        [PreserveSig]
        int IsDirty();

        [PreserveSig]
        int Load([MarshalAs(UnmanagedType.LPWStr)] string pszFileName, uint dwMode);
    }

    [DllImport("ole32.dll", ExactSpelling = true)]
    private static extern int CoInitializeEx(IntPtr pvReserved, uint dwCoInit);

    [DllImport("ole32.dll", ExactSpelling = true)]
    private static extern void CoUninitialize();

    [DllImport("ole32.dll", ExactSpelling = true)]
    private static extern int CoCreateInstance(
        ref Guid rclsid,
        IntPtr pUnkOuter,
        uint dwClsContext,
        ref Guid riid,
        [MarshalAs(UnmanagedType.IUnknown)] out object? ppv);
}

/// <summary>
/// Production executable metadata inspector delegating to single-handle
/// <see cref="WindowsAuthenticodeVerifier.VerifyFile"/> (which extracts both the verified
/// Authenticode signer and PE <c>VS_VERSION_INFO</c> display name from one locked handle).
/// </summary>
public sealed class WindowsExecutableMetadataInspector : IExecutableMetadataInspector
{
    public static readonly WindowsExecutableMetadataInspector Default = new();

    public ExecutableMetadataSnapshot Inspect(string canonicalExecutablePath)
    {
        if (!OperatingSystem.IsWindows())
        {
            return new ExecutableMetadataSnapshot(null, DesktopAppSigner.SignatureNotChecked);
        }
        var verified = WindowsAuthenticodeVerifier.VerifyFile(canonicalExecutablePath);
        return new ExecutableMetadataSnapshot(verified.DisplayName, verified.Signer);
    }
}

/// <summary>
/// Strictly read-only Win32 AppModel registry + bounded <c>AppxManifest.xml</c> MSIX
/// package enumerator. Uses zero WinRT projections (works on pure <c>net10.0</c>) and
/// fails gracefully with an empty list on headless Windows Server / CI hosts.
/// </summary>
public sealed class WindowsRegistryMsixAppsSource : IMsixInstalledAppsSource
{
    public static readonly WindowsRegistryMsixAppsSource Default = new();

    public const int MaxManifestFileBytes = 256 * 1024;
    private const string PackagesSubKey =
        @"Software\Classes\Local Settings\Software\Microsoft\Windows\CurrentVersion\AppModel\Repository\Packages";
    private const uint KeyRead = 0x20019;
    private const uint RegSz = 1;
    private const int ErrorSuccess = 0;
    private const int ErrorInsufficientBuffer = 122;
    private static readonly IntPtr HKeyCurrentUser = new(unchecked((int)0x80000001));

    public IReadOnlyList<RawMsixInstalledApp> Enumerate(
        int maxPackages,
        TimeSpan remainingBudget,
        CancellationToken ct,
        out int packagesScanned,
        out bool timedOut)
    {
        packagesScanned = 0;
        timedOut = false;
        if (!OperatingSystem.IsWindows() || maxPackages <= 0 || remainingBudget <= TimeSpan.Zero)
        {
            return [];
        }
        return EnumerateWin32(maxPackages, remainingBudget, ct, out packagesScanned, out timedOut);
    }

    /// <summary>
    /// Pure bounded XML parser for <c>AppxManifest.xml</c> with DTD prohibited and
    /// <c>XmlResolver = null</c>. Extracts every <c>&lt;Application Id="..."&gt;</c>
    /// together with its display name and package publisher display name.
    /// </summary>
    public static IReadOnlyList<RawMsixInstalledApp> ParseAppxManifestXml(
        string packageFamilyName,
        ReadOnlySpan<byte> manifestXmlBytes)
    {
        if (string.IsNullOrWhiteSpace(packageFamilyName)
            || manifestXmlBytes.Length == 0
            || manifestXmlBytes.Length > MaxManifestFileBytes)
        {
            return [];
        }

        try
        {
            using var ms = new MemoryStream(manifestXmlBytes.ToArray(), writable: false);
            var settings = new XmlReaderSettings
            {
                DtdProcessing = DtdProcessing.Prohibit,
                XmlResolver = null,
                IgnoreComments = true,
                IgnoreProcessingInstructions = true,
                MaxCharactersFromEntities = 0,
                MaxCharactersInDocument = MaxManifestFileBytes,
            };

            string? packageDisplayName = null;
            string? publisherDisplayName = null;
            var apps = new List<(string AppId, string? DisplayName)>();
            string? currentAppId = null;

            using var reader = XmlReader.Create(ms, settings);
            while (reader.Read())
            {
                if (reader.NodeType == XmlNodeType.Element)
                {
                    if (string.Equals(reader.LocalName, "DisplayName", StringComparison.Ordinal) && packageDisplayName is null)
                    {
                        packageDisplayName = reader.ReadElementContentAsString();
                    }
                    else if (string.Equals(reader.LocalName, "PublisherDisplayName", StringComparison.Ordinal) && publisherDisplayName is null)
                    {
                        publisherDisplayName = reader.ReadElementContentAsString();
                    }
                    else if (string.Equals(reader.LocalName, "Application", StringComparison.Ordinal))
                    {
                        var appId = reader.GetAttribute("Id");
                        if (!string.IsNullOrWhiteSpace(appId))
                        {
                            currentAppId = appId.Trim();
                            apps.Add((currentAppId, null));
                        }
                    }
                    else if (string.Equals(reader.LocalName, "VisualElements", StringComparison.Ordinal)
                        && currentAppId is not null
                        && apps.Count > 0)
                    {
                        var visualName = reader.GetAttribute("DisplayName");
                        if (!string.IsNullOrWhiteSpace(visualName))
                        {
                            apps[^1] = (apps[^1].AppId, visualName);
                        }
                    }
                }
                else if (reader.NodeType == XmlNodeType.EndElement
                    && string.Equals(reader.LocalName, "Application", StringComparison.Ordinal))
                {
                    currentAppId = null;
                }
            }

            var results = new List<RawMsixInstalledApp>(apps.Count);
            foreach (var (appId, visualDisplay) in apps)
            {
                results.Add(new RawMsixInstalledApp(
                    PackageFamilyName: packageFamilyName,
                    ApplicationId: appId,
                    DisplayName: !string.IsNullOrWhiteSpace(visualDisplay) ? visualDisplay : packageDisplayName,
                    PublisherDisplayName: publisherDisplayName));
            }
            return results;
        }
        catch
        {
            return [];
        }
    }

    /// <summary>
    /// Require an MSIX <c>PackageRootFolder</c> to sit strictly under
    /// <c>%ProgramFiles%\WindowsApps\</c> or <c>%SystemRoot%\SystemApps\</c> so registry-injected
    /// arbitrary folders cannot redirect manifest reads.
    /// </summary>
    public static bool IsAllowedMsixPackageRoot(
        string? resolvedPackageRoot,
        string? programFilesDir,
        string? systemRootDir)
    {
        if (string.IsNullOrWhiteSpace(resolvedPackageRoot))
        {
            return false;
        }
        var canonicalPkg = OperatorChannelProtocol.CanonicalizeWindowsPath(resolvedPackageRoot.Trim().TrimEnd('\\'));
        if (canonicalPkg is null)
        {
            return false;
        }
        return IsStrictChildOfSubdir(canonicalPkg, programFilesDir, "WindowsApps")
            || IsStrictChildOfSubdir(canonicalPkg, systemRootDir, "SystemApps");
    }

    private static bool IsStrictChildOfSubdir(string canonicalCandidate, string? baseDir, string subdirName)
    {
        if (string.IsNullOrWhiteSpace(baseDir))
        {
            return false;
        }
        var canonicalBase = OperatorChannelProtocol.CanonicalizeWindowsPath(baseDir.Trim().TrimEnd('\\'));
        if (canonicalBase is null)
        {
            return false;
        }
        var allowedPrefix = $"{canonicalBase}\\{subdirName}\\";
        return canonicalCandidate.StartsWith(allowedPrefix, StringComparison.OrdinalIgnoreCase)
            && canonicalCandidate.Length > allowedPrefix.Length;
    }

    [SupportedOSPlatform("windows")]
    private static IReadOnlyList<RawMsixInstalledApp> EnumerateWin32(
        int maxPackages,
        TimeSpan remainingBudget,
        CancellationToken ct,
        out int packagesScanned,
        out bool timedOut)
    {
        packagesScanned = 0;
        timedOut = false;
        var sw = Stopwatch.StartNew();
        var results = new List<RawMsixInstalledApp>();

        var programFilesDir = WindowsPathResolver.TryGetKnownFolderCanonicalPath(WindowsPathResolver.FolderIdProgramFiles);
        var systemRootDir = WindowsPathResolver.TryGetKnownFolderCanonicalPath(WindowsPathResolver.FolderIdWindows);
        if (string.IsNullOrWhiteSpace(programFilesDir) && string.IsNullOrWhiteSpace(systemRootDir))
        {
            return results;
        }

        if (RegOpenKeyExW(HKeyCurrentUser, PackagesSubKey, 0, KeyRead, out var rootKey) != ErrorSuccess
            || rootKey == IntPtr.Zero)
        {
            return results;
        }

        try
        {
            var nameBuf = new char[256];
            for (uint index = 0; packagesScanned < maxPackages; index++)
            {
                if (ct.IsCancellationRequested || sw.Elapsed >= remainingBudget)
                {
                    timedOut = sw.Elapsed >= remainingBudget;
                    break;
                }

                var nameLen = (uint)nameBuf.Length;
                var rc = RegEnumKeyExW(rootKey, index, nameBuf, ref nameLen, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero);
                if (rc != ErrorSuccess)
                {
                    break;
                }

                var packageFullName = new string(nameBuf, 0, checked((int)nameLen));
                packagesScanned++;

                var pfn = TryGetPackageFamilyName(packageFullName);
                if (string.IsNullOrWhiteSpace(pfn))
                {
                    continue;
                }

                var rootFolder = TryReadSubKeyStringValue(rootKey, packageFullName, "PackageRootFolder");
                if (string.IsNullOrWhiteSpace(rootFolder))
                {
                    continue;
                }

                if (ct.IsCancellationRequested || sw.Elapsed >= remainingBudget)
                {
                    timedOut = sw.Elapsed >= remainingBudget;
                    break;
                }

                var resolvedRoot = WindowsPathResolver.Default.ResolveFinalCanonicalPath(rootFolder);
                if (!resolvedRoot.Ok
                    || resolvedRoot.TraversedReparsePoint
                    || string.IsNullOrWhiteSpace(resolvedRoot.CanonicalPath)
                    || !IsAllowedMsixPackageRoot(resolvedRoot.CanonicalPath, programFilesDir, systemRootDir))
                {
                    continue;
                }

                if (ct.IsCancellationRequested || sw.Elapsed >= remainingBudget)
                {
                    timedOut = sw.Elapsed >= remainingBudget;
                    break;
                }

                var manifestPath = Path.Combine(resolvedRoot.CanonicalPath, "AppxManifest.xml");
                var manifestBytes = TryReadBoundedNonReparseBytes(manifestPath, MaxManifestFileBytes, requireSingleLink: false);
                if (manifestBytes is null)
                {
                    continue;
                }

                var parsed = ParseAppxManifestXml(pfn, manifestBytes);
                if (parsed.Count > 0)
                {
                    results.AddRange(parsed);
                }
            }
        }
        finally
        {
            _ = RegCloseKey(rootKey);
        }

        return results;
    }

    [SupportedOSPlatform("windows")]
    private static string? TryGetPackageFamilyName(string packageFullName)
    {
        uint len = 0;
        var rc = PackageFamilyNameFromFullName(packageFullName, ref len, null);
        if (rc != ErrorInsufficientBuffer || len == 0 || len > 256)
        {
            return null;
        }
        var buf = new char[len];
        rc = PackageFamilyNameFromFullName(packageFullName, ref len, buf);
        if (rc != ErrorSuccess || len <= 1)
        {
            return null;
        }
        return new string(buf, 0, checked((int)len - 1));
    }

    [SupportedOSPlatform("windows")]
    private static string? TryReadSubKeyStringValue(IntPtr parentKey, string subKeyName, string valueName)
    {
        if (RegOpenKeyExW(parentKey, subKeyName, 0, KeyRead, out var subKey) != ErrorSuccess
            || subKey == IntPtr.Zero)
        {
            return null;
        }
        try
        {
            uint type = 0;
            uint byteLen = 0;
            if (RegQueryValueExW(subKey, valueName, IntPtr.Zero, out type, null, ref byteLen) != ErrorSuccess
                || type != RegSz
                || byteLen < 2
                || byteLen > 4096)
            {
                return null;
            }
            var data = new byte[byteLen];
            if (RegQueryValueExW(subKey, valueName, IntPtr.Zero, out type, data, ref byteLen) != ErrorSuccess
                || type != RegSz)
            {
                return null;
            }
            var str = Encoding.Unicode.GetString(data, 0, checked((int)byteLen)).TrimEnd('\0');
            return string.IsNullOrWhiteSpace(str) ? null : str;
        }
        finally
        {
            _ = RegCloseKey(subKey);
        }
    }

    [SupportedOSPlatform("windows")]
    internal static byte[]? TryReadBoundedNonReparseBytes(string path, int maxBytes, bool requireSingleLink = true)
    {
        if (string.IsNullOrWhiteSpace(path) || maxBytes <= 0)
        {
            return null;
        }
        var rawHandle = WindowsSecurityPrimitives.NativeMethods.CreateFileWNoSec(
            path,
            WindowsSecurityPrimitives.NativeMethods.GenericRead,
            WindowsSecurityPrimitives.NativeMethods.FileShareRead
                | WindowsSecurityPrimitives.NativeMethods.FileShareWrite
                | WindowsSecurityPrimitives.NativeMethods.FileShareDelete,
            IntPtr.Zero,
            WindowsSecurityPrimitives.NativeMethods.OpenExisting,
            WindowsSecurityPrimitives.NativeMethods.FileFlagOpenReparsePoint,
            IntPtr.Zero);
        if (rawHandle == WindowsSecurityPrimitives.NativeMethods.InvalidHandleValue || rawHandle == IntPtr.Zero)
        {
            return null;
        }

        using var safeFile = new SafeFileHandle(rawHandle, ownsHandle: true);
        if (!WindowsSecurityPrimitives.NativeMethods.GetFileInformationByHandle(
                safeFile.DangerousGetHandle(),
                out var info)
            || (info.dwFileAttributes & WindowsSecurityPrimitives.NativeMethods.FileAttributeReparsePoint) != 0
            || (info.dwFileAttributes & WindowsSecurityPrimitives.NativeMethods.FileAttributeDirectory) != 0
            || (requireSingleLink && info.nNumberOfLinks != 1))
        {
            return null;
        }

        var reportedSize = ((ulong)info.nFileSizeHigh << 32) | info.nFileSizeLow;
        if (reportedSize == 0 || reportedSize > (ulong)maxBytes)
        {
            return null;
        }

        using var ms = new MemoryStream((int)Math.Min(reportedSize, 64 * 1024));
        var chunk = new byte[8192];
        var total = 0;
        while (true)
        {
            var remaining = maxBytes - total;
            var toRead = (uint)Math.Min(chunk.Length, remaining + 1);
            if (!WindowsSecurityPrimitives.NativeMethods.ReadFile(
                    safeFile.DangerousGetHandle(),
                    chunk,
                    toRead,
                    out var read,
                    IntPtr.Zero))
            {
                return null;
            }
            if (read == 0)
            {
                break;
            }
            if (total + (int)read > maxBytes)
            {
                return null;
            }
            ms.Write(chunk, 0, (int)read);
            total += (int)read;
        }
        return total > 0 ? ms.ToArray() : null;
    }

    [DllImport("advapi32.dll", ExactSpelling = true, CharSet = CharSet.Unicode)]
    private static extern int RegOpenKeyExW(
        IntPtr hKey,
        string lpSubKey,
        uint ulOptions,
        uint samDesired,
        out IntPtr phkResult);

    [DllImport("advapi32.dll", ExactSpelling = true, CharSet = CharSet.Unicode)]
    private static extern int RegEnumKeyExW(
        IntPtr hKey,
        uint dwIndex,
        [Out] char[] lpName,
        ref uint lpcchName,
        IntPtr lpReserved,
        IntPtr lpClass,
        IntPtr lpcchClass,
        IntPtr lpftLastWriteTime);

    [DllImport("advapi32.dll", ExactSpelling = true, CharSet = CharSet.Unicode)]
    private static extern int RegQueryValueExW(
        IntPtr hKey,
        string lpValueName,
        IntPtr lpReserved,
        out uint lpType,
        [Out] byte[]? lpData,
        ref uint lpcbData);

    [DllImport("advapi32.dll", ExactSpelling = true)]
    private static extern int RegCloseKey(IntPtr hKey);

    [DllImport("kernel32.dll", ExactSpelling = true, CharSet = CharSet.Unicode)]
    private static extern int PackageFamilyNameFromFullName(
        string packageFullName,
        ref uint packageFamilyNameLength,
        [Out] char[]? packageFamilyName);
}
