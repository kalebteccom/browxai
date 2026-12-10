#nullable enable

using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using Browxai.Core;

namespace Browxai.Platform.Windows;

/// <summary>
/// Injectable file store seam for <see cref="McpClientConfigAdapter"/> providing
/// reparse-free bounded reads, atomic writes with explicit same-directory <c>D:P</c>
/// backups created before writing any bytes, sibling enumeration, and owned non-reparse
/// backup pruning.
/// </summary>
public interface IMcpConfigFileStore
{
    PrivateFileReadResult ReadBounded(string filePath, int maxBytes);

    PrivateFileWriteResult WriteAtomicWithExplicitDpBackup(
        string filePath,
        string? backupPath,
        byte[]? priorBytesForBackup,
        ReadOnlySpan<byte> newData);

    IReadOnlyList<string> ListSiblingFileNames(string directoryPath);

    bool TryDeleteOwnedNonReparseFile(string filePath);
}

/// <summary>
/// Production NTFS store for <see cref="McpClientConfigAdapter"/> backed by
/// <see cref="WindowsSecurityPrimitives"/>. Allows existing user-profile parent
/// directories (such as <c>%USERPROFILE%</c> or <c>%APPDATA%\Claude</c>) while still
/// rejecting any <c>FILE_ATTRIBUTE_REPARSE_POINT</c> across the parent chain and target,
/// verifying owner SID == current user SID via Win32 <c>EqualSid</c>, creating both the
/// backup and temp files with explicit <c>O:&lt;sid&gt;D:P</c> <c>SECURITY_ATTRIBUTES</c>
/// BEFORE writing any bytes, and enforcing <c>O:&lt;sid&gt;D:P</c> post-replace.
/// </summary>
public sealed class WindowsMcpConfigFileStore : IMcpConfigFileStore
{
    public static readonly WindowsMcpConfigFileStore Default = new();

    private readonly Func<string>? _ownerSidProvider;
    private readonly Action<string, string?>? _afterReplaceBeforePostDaclHook;
    private readonly Func<string, string?, bool>? _rollbackOverride;

    public WindowsMcpConfigFileStore(Func<string>? ownerSidProvider = null)
        : this(ownerSidProvider, null, null)
    {
    }

    internal WindowsMcpConfigFileStore(
        Func<string>? ownerSidProvider,
        Action<string, string?>? afterReplaceBeforePostDaclHook,
        Func<string, string?, bool>? rollbackOverride = null)
    {
        _ownerSidProvider = ownerSidProvider;
        _afterReplaceBeforePostDaclHook = afterReplaceBeforePostDaclHook;
        _rollbackOverride = rollbackOverride;
    }

    public PrivateFileReadResult ReadBounded(string filePath, int maxBytes) =>
        new WindowsPrivateSettingsFileStore(_ownerSidProvider).ReadBounded(filePath, maxBytes);

    public PrivateFileWriteResult WriteAtomicWithExplicitDpBackup(
        string filePath,
        string? backupPath,
        byte[]? priorBytesForBackup,
        ReadOnlySpan<byte> newData)
    {
        if (OperatingSystem.IsWindows())
        {
            var sid = ResolveOwnerSid();
            if (!WindowsSecurityPrimitives.IsValidSid(sid))
            {
                throw new UnauthorizedAccessException("invalid-user-sid");
            }
            return WindowsSecurityPrimitives.WritePrivateFileAtomicWithBackupInternal(
                filePath,
                backupPath,
                newData,
                sid,
                _afterReplaceBeforePostDaclHook,
                _rollbackOverride,
                requireParentDpDacl: false,
                explicitDpBackupBytes: priorBytesForBackup);
        }

        return WriteAtomicPortable(filePath, backupPath, newData);
    }

    public IReadOnlyList<string> ListSiblingFileNames(string directoryPath)
    {
        if (string.IsNullOrWhiteSpace(directoryPath) || !Directory.Exists(directoryPath))
        {
            return [];
        }
        if (OperatingSystem.IsWindows() && !WindowsSecurityPrimitives.VerifyDirectoryChainNoReparse(directoryPath))
        {
            return [];
        }
        try
        {
            return Directory.EnumerateFiles(directoryPath)
                .Select(Path.GetFileName)
                .Where(n => !string.IsNullOrEmpty(n))
                .Cast<string>()
                .ToList();
        }
        catch
        {
            return [];
        }
    }

    public bool TryDeleteOwnedNonReparseFile(string filePath)
    {
        if (string.IsNullOrWhiteSpace(filePath))
        {
            return false;
        }
        if (OperatingSystem.IsWindows())
        {
            var sid = ResolveOwnerSid();
            return WindowsSecurityPrimitives.IsValidSid(sid)
                && WindowsSecurityPrimitives.TryDeleteOwnedNonReparseFile(filePath, sid);
        }
        try
        {
            var info = new FileInfo(filePath);
            if (!info.Exists || info.LinkTarget is not null || (info.Attributes & FileAttributes.ReparsePoint) != 0)
            {
                return false;
            }
            info.Delete();
            return true;
        }
        catch
        {
            return false;
        }
    }

    private string ResolveOwnerSid()
    {
        if (_ownerSidProvider is not null)
        {
            return _ownerSidProvider();
        }
        return OperatingSystem.IsWindows() ? WindowsSecurityPrimitives.GetCurrentUserSid() : string.Empty;
    }

    private PrivateFileWriteResult WriteAtomicPortable(
        string filePath,
        string? backupPath,
        ReadOnlySpan<byte> newData)
    {
        var store = new WindowsPrivateSettingsFileStore(
            _ownerSidProvider,
            _afterReplaceBeforePostDaclHook,
            _rollbackOverride,
            requireParentDpDacl: false);
        return store.WriteAtomicWithBackup(filePath, backupPath, newData);
    }
}

public sealed record McpClientInspectionOutcome(
    WindowsMcpClientDescriptor Descriptor,
    string? ConfigPath,
    bool Detected,
    bool Visible,
    McpClientConfigStatus Status,
    byte[]? RawBytes = null,
    string? ErrorCode = null);

public sealed record McpClientWriteResult(
    bool Ok,
    WindowsMcpClientId ClientId,
    string? ConfigPath,
    bool Changed,
    byte[]? WrittenBytes = null,
    string? BackupPath = null,
    IReadOnlyList<string>? PrunedBackupNames = null,
    string? ErrorCode = null,
    string? WarningCode = null)
{
    public static McpClientWriteResult NoChange(WindowsMcpClientId clientId, string configPath) =>
        new(true, clientId, configPath, Changed: false);

    public static McpClientWriteResult Updated(
        WindowsMcpClientId clientId,
        string configPath,
        byte[] writtenBytes,
        string? backupPath,
        IReadOnlyList<string> prunedBackups,
        string? warningCode = null) =>
        new(true, clientId, configPath, Changed: true, writtenBytes, backupPath, prunedBackups, null, warningCode);

    public static McpClientWriteResult Fail(WindowsMcpClientId clientId, string? configPath, string errorCode) =>
        new(false, clientId, configPath, Changed: false, ErrorCode: errorCode);
}

/// <summary>
/// Hardened direct file reader/writer for Windows MCP client configurations backed by
/// <see cref="McpClientsWindowsModel"/> (RFC 0028 W3b3 §2.6 / S8 / S10 / S13):
/// - Covers Claude Desktop, Claude Code, Cursor, Codex (TOML), and Antigravity (+ <c>agy-compact</c>;
///   omitted when not detected).
/// - Independently enforces H5 (<c>BROWX_CONFIG_READONLY</c> -&gt; <c>config-readonly</c>).
/// - Refuses <c>FILE_ATTRIBUTE_REPARSE_POINT</c> across BOTH parent directory chain and target file,
///   verifies owner SID == current user SID (<c>EqualSid</c>), caps reads at 8 MiB, and refuses
///   malformed JSON/TOML without touching disk.
/// - Creates same-directory backups with explicit owner-only <c>O:&lt;sid&gt;D:P</c> DACL BEFORE
///   writing any bytes and prunes older Browxai backups via <see cref="BackupRetentionPolicy"/>.
/// - Performs ZERO <c>PATH</c> process spawning and validates bridge executables via
///   <see cref="McpClientsWindowsModel.ValidateBridgeExecutablePath"/> +
///   <see cref="IWindowsPathResolver.ResolveStrictNoReparsePath"/> (absolute <c>.exe</c> only,
///   refusing <c>.cmd</c>/<c>.bat</c>/<c>.ps1</c> shims and reparse points).
/// </summary>
public sealed class McpClientConfigAdapter
{
    public const int MaxMcpConfigBytes = 8 * 1024 * 1024;

    private static readonly ConcurrentDictionary<string, SemaphoreSlim> FileWriteLocks =
        new(StringComparer.OrdinalIgnoreCase);

    private readonly string? _userProfileDir;
    private readonly string? _appDataDir;
    private readonly string? _codexHomeDir;
    private readonly Func<bool> _isConfigReadOnlyProvider;
    private readonly IMcpConfigFileStore _fileStore;
    private readonly IWindowsPathResolver _pathResolver;
    private readonly Func<DateTimeOffset> _utcNowProvider;
    private readonly int _maxRetainedBackups;
    private readonly Func<WindowsMcpClientId, bool>? _clientDetectedOverride;
    private readonly Action? _beforeToctouReReadHook;

    public McpClientConfigAdapter(
        string? userProfileDir = null,
        string? appDataDir = null,
        string? codexHomeDir = null,
        Func<bool>? isConfigReadOnlyProvider = null,
        IMcpConfigFileStore? fileStore = null,
        IWindowsPathResolver? pathResolver = null,
        Func<DateTimeOffset>? utcNowProvider = null,
        int? maxRetainedBackups = null,
        Func<WindowsMcpClientId, bool>? clientDetectedOverride = null,
        Action? beforeToctouReReadHook = null)
    {
        if (maxRetainedBackups.HasValue && maxRetainedBackups.Value < 0)
        {
            throw new ArgumentOutOfRangeException(nameof(maxRetainedBackups));
        }

        _userProfileDir = userProfileDir ?? ResolveDefaultUserProfileDir();
        _appDataDir = appDataDir ?? ResolveDefaultAppDataDir();
        _codexHomeDir = codexHomeDir ?? Environment.GetEnvironmentVariable("CODEX_HOME");
        _isConfigReadOnlyProvider = isConfigReadOnlyProvider ?? (() => false);
        _fileStore = fileStore ?? WindowsMcpConfigFileStore.Default;
        _pathResolver = pathResolver ?? WindowsPathResolver.Default;
        _utcNowProvider = utcNowProvider ?? (() => DateTimeOffset.UtcNow);
        _maxRetainedBackups = maxRetainedBackups ?? BackupRetentionPolicy.DefaultMaxRetainedBackups;
        _clientDetectedOverride = clientDetectedOverride;
        _beforeToctouReReadHook = beforeToctouReReadHook;
    }

    public string? ResolveClientConfigPath(WindowsMcpClientId clientId) =>
        McpClientsWindowsModel.ResolveConfigPath(clientId, _userProfileDir, _appDataDir, _codexHomeDir);

    public IReadOnlyList<McpClientInspectionOutcome> InspectAllClients(
        string? expectedBridgeExePath = null,
        bool includeHidden = false)
    {
        var results = new List<McpClientInspectionOutcome>(McpClientsWindowsModel.Clients.Count);
        foreach (var descriptor in McpClientsWindowsModel.Clients)
        {
            var outcome = InspectClient(descriptor.Id, expectedBridgeExePath);
            if (includeHidden || outcome.Visible)
            {
                results.Add(outcome);
            }
        }
        return results;
    }

    public McpClientInspectionOutcome InspectClient(
        WindowsMcpClientId clientId,
        string? expectedBridgeExePath = null)
    {
        var descriptor = McpClientsWindowsModel.GetDescriptor(clientId);
        var configPath = ResolveClientConfigPath(clientId);
        if (string.IsNullOrWhiteSpace(configPath))
        {
            var visible = !descriptor.OmitWhenNotDetected;
            return new McpClientInspectionOutcome(
                descriptor,
                null,
                Detected: false,
                Visible: visible,
                Status: new McpClientConfigStatus(McpClientConfigStatusKind.NotInstalled),
                RawBytes: null,
                ErrorCode: "missing-config-root");
        }

        var read = _fileStore.ReadBounded(configPath, MaxMcpConfigBytes);
        var detected = _clientDetectedOverride is not null
            ? _clientDetectedOverride(clientId)
            : (read.Exists || DetectClientPresence(clientId, configPath));
        var isVisible = detected || !descriptor.OmitWhenNotDetected;

        if (!read.Ok)
        {
            return new McpClientInspectionOutcome(
                descriptor,
                configPath,
                detected,
                isVisible,
                new McpClientConfigStatus(McpClientConfigStatusKind.Unreadable, read.ErrorCode),
                RawBytes: null,
                ErrorCode: read.ErrorCode ?? "file-read-failed");
        }

        var existingBytes = read.Exists ? read.Bytes : null;
        var status = descriptor.Format == McpConfigFormat.Toml
            ? McpClientsWindowsModel.InspectCodexTomlConfig(existingBytes, detected, expectedBridgeExePath)
            : McpClientsWindowsModel.InspectMcpJsonConfig(existingBytes, detected, expectedBridgeExePath);

        return new McpClientInspectionOutcome(
            descriptor,
            configPath,
            detected,
            isVisible,
            status,
            RawBytes: existingBytes,
            ErrorCode: status.Kind == McpClientConfigStatusKind.Unreadable ? status.Detail : null);
    }

    /// <summary>
    /// Apply an <see cref="McpConfigOperation"/> (<c>Add</c>, <c>Update</c>, or <c>Remove</c>)
    /// directly to the target MCP client config file with H5 read-only enforcement, strict
    /// reparse-free <c>.exe</c> bridge validation, per-file serialization, compare-before-write
    /// TOCTOU verification, atomic <c>D:P</c> replace with same-directory <c>D:P</c> backup, and
    /// bounded retention pruning.
    /// </summary>
    public async Task<McpClientWriteResult> ApplyOperationAsync(
        WindowsMcpClientId clientId,
        McpConfigOperation operation,
        string? bridgeExecutablePath,
        byte[]? expectedBeforeBytes,
        CancellationToken ct = default)
    {
        var descriptor = McpClientsWindowsModel.GetDescriptor(clientId);
        var configPath = ResolveClientConfigPath(clientId);

        // H5 hard-line lock enforced independently before touching disk or locks.
        if (_isConfigReadOnlyProvider())
        {
            return McpClientWriteResult.Fail(clientId, configPath, "config-readonly");
        }
        if (string.IsNullOrWhiteSpace(configPath))
        {
            return McpClientWriteResult.Fail(clientId, null, "missing-config-root");
        }

        string? validatedBridgeExe = null;
        if (operation != McpConfigOperation.Remove)
        {
            var (canonicalExe, pathErr) = ValidateBridgeExecutableForWrite(bridgeExecutablePath);
            if (pathErr is not null || canonicalExe is null)
            {
                return McpClientWriteResult.Fail(clientId, configPath, pathErr ?? "invalid-launcher-path");
            }
            validatedBridgeExe = canonicalExe;
        }

        var fileLock = GetFileLock(configPath);
        await fileLock.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            if (_isConfigReadOnlyProvider())
            {
                return McpClientWriteResult.Fail(clientId, configPath, "config-readonly");
            }

            _beforeToctouReReadHook?.Invoke();
            var diskRead = _fileStore.ReadBounded(configPath, MaxMcpConfigBytes);
            if (!diskRead.Ok)
            {
                return McpClientWriteResult.Fail(clientId, configPath, diskRead.ErrorCode ?? "file-read-failed");
            }

            var currentDiskBytes = diskRead.Exists ? diskRead.Bytes : null;
            if (!DaemonSettingsWriteModel.CompareBeforeWriteBytesEqual(expectedBeforeBytes, currentDiskBytes))
            {
                return McpClientWriteResult.Fail(clientId, configPath, "file-changed-concurrently");
            }

            var transform = descriptor.Format == McpConfigFormat.Toml
                ? McpClientsWindowsModel.TransformCodexTomlConfig(
                    currentDiskBytes,
                    operation,
                    validatedBridgeExe,
                    isConfigReadOnly: false)
                : McpClientsWindowsModel.TransformMcpJsonConfig(
                    currentDiskBytes,
                    operation,
                    validatedBridgeExe,
                    isConfigReadOnly: false);

            if (!transform.IsSuccess)
            {
                return McpClientWriteResult.Fail(clientId, configPath, transform.ErrorCode ?? "transform-failed");
            }
            if (!transform.Changed || transform.OutputBytes is null)
            {
                return McpClientWriteResult.NoChange(clientId, configPath);
            }

            var parentDir = Path.GetDirectoryName(configPath)!;
            var targetFileName = Path.GetFileName(configPath);
            string? backupPath = null;
            if (currentDiskBytes is not null && _maxRetainedBackups > 0)
            {
                backupPath = BuildUniqueBackupPath(parentDir, targetFileName);
            }

            PrivateFileWriteResult writeOutcome;
            try
            {
                writeOutcome = _fileStore.WriteAtomicWithExplicitDpBackup(
                    configPath,
                    backupPath,
                    currentDiskBytes,
                    transform.OutputBytes);
            }
            catch (UnauthorizedAccessException)
            {
                return McpClientWriteResult.Fail(clientId, configPath, "file-acl-or-reparse-refused");
            }
            catch (IOException)
            {
                return McpClientWriteResult.Fail(clientId, configPath, "file-replace-failed");
            }
            catch (ArgumentException)
            {
                return McpClientWriteResult.Fail(clientId, configPath, "invalid-config-path");
            }
            catch
            {
                return McpClientWriteResult.Fail(clientId, configPath, "file-replace-failed");
            }

            if (writeOutcome.Kind == PostReplaceDaclOutcomeKind.RolledBackToBackup)
            {
                return McpClientWriteResult.Fail(
                    clientId,
                    configPath,
                    writeOutcome.WarningCode ?? "post-replace-dacl-rolled-back");
            }

            var pruned = PruneOldBackups(parentDir, targetFileName, Math.Min(_maxRetainedBackups, descriptor.MaxRetainedBackups));
            return McpClientWriteResult.Updated(
                clientId,
                configPath,
                transform.OutputBytes,
                backupPath,
                pruned,
                writeOutcome.WarningCode);
        }
        finally
        {
            fileLock.Release();
        }
    }

    private (string? CanonicalPath, string? ErrorCode) ValidateBridgeExecutableForWrite(string? bridgeExecutablePath)
    {
        // Step 1: Pure validation refusing .cmd/.bat/.ps1 shims, non-.exe, relative/non-canonical paths.
        var (canonical, pureErr) = McpClientsWindowsModel.ValidateBridgeExecutablePath(bridgeExecutablePath);
        if (pureErr is not null || canonical is null)
        {
            return (null, pureErr ?? "invalid-launcher-path");
        }

        // Step 2: Live NTFS reparse-free check via IWindowsPathResolver (refuses junctions, symlinks,
        // 8.3 short-name aliases, UNC escapes, and missing binaries).
        var resolved = _pathResolver.ResolveStrictNoReparsePath(canonical, ancestorCheckDepth: 16);
        if (!resolved.Ok || string.IsNullOrEmpty(resolved.CanonicalPath))
        {
            return (null, resolved.ErrorCode ?? "reparse-point-refused");
        }

        // Re-check .exe suffix on the kernel-resolved canonical path.
        var (revalidated, reErr) = McpClientsWindowsModel.ValidateBridgeExecutablePath(resolved.CanonicalPath);
        if (reErr is not null || revalidated is null)
        {
            return (null, reErr ?? "non-exe-launcher-refused");
        }
        return (revalidated, null);
    }

    private string BuildUniqueBackupPath(string parentDir, string targetFileName)
    {
        var baseStamp = _utcNowProvider().ToUniversalTime().ToString("yyyyMMdd'T'HHmmssfff'Z'", CultureInfo.InvariantCulture);
        var existing = new HashSet<string>(_fileStore.ListSiblingFileNames(parentDir), StringComparer.OrdinalIgnoreCase);

        var candidateName = BackupRetentionPolicy.BuildBackupFileName(targetFileName, baseStamp);
        if (!existing.Contains(candidateName))
        {
            return Path.Combine(parentDir, candidateName);
        }

        for (var seq = 1; seq <= 999; seq++)
        {
            var disambiguated = BackupRetentionPolicy.BuildBackupFileName(
                targetFileName,
                $"{baseStamp}-{seq:D3}");
            if (!existing.Contains(disambiguated))
            {
                return Path.Combine(parentDir, disambiguated);
            }
        }

        return Path.Combine(
            parentDir,
            BackupRetentionPolicy.BuildBackupFileName(targetFileName, $"{baseStamp}-{Guid.NewGuid():N}"));
    }

    private IReadOnlyList<string> PruneOldBackups(string parentDir, string targetFileName, int maxRetained)
    {
        var siblings = _fileStore.ListSiblingFileNames(parentDir);
        var toPrune = BackupRetentionPolicy.SelectBackupsToPrune(siblings, targetFileName, maxRetained);
        if (toPrune.Count == 0)
        {
            return [];
        }

        var deleted = new List<string>(toPrune.Count);
        foreach (var name in toPrune)
        {
            if (string.IsNullOrWhiteSpace(name) || name.IndexOfAny(['\\', '/']) >= 0)
            {
                continue;
            }
            var fullPath = Path.Combine(parentDir, name);
            if (_fileStore.TryDeleteOwnedNonReparseFile(fullPath))
            {
                deleted.Add(name);
            }
        }
        return deleted;
    }

    private bool DetectClientPresence(WindowsMcpClientId clientId, string configPath)
    {
        var parentDir = Path.GetDirectoryName(configPath);
        return clientId switch
        {
            WindowsMcpClientId.ClaudeDesktop => DirectoryExistsNoReparse(parentDir),
            WindowsMcpClientId.ClaudeCode => !string.IsNullOrEmpty(_userProfileDir)
                && DirectoryExistsNoReparse(Path.Combine(_userProfileDir, ".claude")),
            WindowsMcpClientId.Cursor => DirectoryExistsNoReparse(parentDir),
            WindowsMcpClientId.Codex => DirectoryExistsNoReparse(parentDir),
            WindowsMcpClientId.Antigravity => DirectoryExistsNoReparse(parentDir)
                || (!string.IsNullOrEmpty(_userProfileDir)
                    && DirectoryExistsNoReparse(Path.Combine(_userProfileDir, ".gemini"))),
            _ => false,
        };
    }

    private static bool DirectoryExistsNoReparse(string? dirPath)
    {
        if (string.IsNullOrWhiteSpace(dirPath))
        {
            return false;
        }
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

    private static SemaphoreSlim GetFileLock(string filePath)
    {
        var key = Path.GetFullPath(filePath).TrimEnd('\\', '/');
        return FileWriteLocks.GetOrAdd(key, static _ => new SemaphoreSlim(1, 1));
    }

    private static string? ResolveDefaultUserProfileDir()
    {
        if (OperatingSystem.IsWindows())
        {
            return WindowsPathResolver.TryGetKnownFolderCanonicalPath(WindowsPathResolver.FolderIdProfile);
        }
        return Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
    }

    private static string? ResolveDefaultAppDataDir()
    {
        if (OperatingSystem.IsWindows())
        {
            return WindowsPathResolver.TryGetKnownFolderCanonicalPath(WindowsPathResolver.FolderIdRoamingAppData);
        }
        return Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData);
    }
}
