#nullable enable

using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Security.Cryptography;
using System.Threading;
using System.Threading.Tasks;
using Browxai.Core;

namespace Browxai.Platform.Windows;

public sealed record PrivateFileReadResult(
    bool Exists,
    bool Ok,
    byte[]? Bytes = null,
    string? ErrorCode = null)
{
    public static readonly PrivateFileReadResult Absent = new(false, true, null, null);
    public static PrivateFileReadResult Present(byte[] bytes) => new(true, true, bytes, null);
    public static PrivateFileReadResult Failure(string errorCode) => new(true, false, null, errorCode);
}

public enum PostReplaceDaclOutcomeKind
{
    Succeeded,
    RolledBackToBackup,
    CommittedWithDaclWarning,
}

public sealed record PrivateFileWriteResult(
    PostReplaceDaclOutcomeKind Kind,
    string? WarningCode = null)
{
    public static readonly PrivateFileWriteResult Ok = new(PostReplaceDaclOutcomeKind.Succeeded);

    public static PrivateFileWriteResult RolledBack(string warningCode) =>
        new(PostReplaceDaclOutcomeKind.RolledBackToBackup, warningCode);

    public static PrivateFileWriteResult CommittedWithWarning(string warningCode) =>
        new(PostReplaceDaclOutcomeKind.CommittedWithDaclWarning, warningCode);
}

/// <summary>
/// Injectable private file I/O seam for <see cref="DaemonSettingsWriter"/> and
/// <see cref="DesktopUsageStore"/> so live Windows NTFS/ACL/reparse tests and
/// deterministic crash-after-seal / TOCTOU / post-replace rollback tests share the
/// exact same write pipeline.
/// </summary>
public interface IPrivateSettingsFileStore
{
    PrivateFileReadResult ReadBounded(string filePath, int maxBytes);
    PrivateFileWriteResult WriteAtomicWithBackup(string filePath, string? backupPath, ReadOnlySpan<byte> data);
}

/// <summary>
/// Production NTFS private file store backed by <see cref="WindowsSecurityPrimitives"/>:
/// enforces zero <c>FILE_ATTRIBUTE_REPARSE_POINT</c> across directory chain and target,
/// verifies owner SID == current user SID via Win32 <c>EqualSid</c>, caps reads at
/// <c>maxBytes</c> on the open handle, hardens the temp file to <c>O:&lt;sid&gt;D:P</c>
/// BEFORE swap, and performs <c>FlushFileBuffers</c> + <c>ReplaceFileW</c> (with
/// deterministic rollback-from-<c>.bak</c> or committed-with-warning handling on
/// post-replace DACL failures).
/// </summary>
internal sealed class ConcurrentFileCreateException(string message) : IOException(message);

public sealed class WindowsPrivateSettingsFileStore : IPrivateSettingsFileStore
{
    public static readonly WindowsPrivateSettingsFileStore Default = new();

    private readonly Func<string>? _ownerSidProvider;
    private readonly Action<string, string?>? _afterReplaceBeforePostDaclHook;
    private readonly Func<string, string?, bool>? _rollbackOverride;
    private readonly bool _requireParentDpDacl;
    private readonly Action<string>? _beforeFirstCreateMoveHook;

    public WindowsPrivateSettingsFileStore(Func<string>? ownerSidProvider = null)
        : this(ownerSidProvider, null, null, requireParentDpDacl: true)
    {
    }

    internal WindowsPrivateSettingsFileStore(
        Func<string>? ownerSidProvider,
        Action<string, string?>? afterReplaceBeforePostDaclHook,
        Func<string, string?, bool>? rollbackOverride = null,
        bool requireParentDpDacl = true,
        Action<string>? beforeFirstCreateMoveHook = null)
    {
        _ownerSidProvider = ownerSidProvider;
        _afterReplaceBeforePostDaclHook = afterReplaceBeforePostDaclHook;
        _rollbackOverride = rollbackOverride;
        _requireParentDpDacl = requireParentDpDacl;
        _beforeFirstCreateMoveHook = beforeFirstCreateMoveHook;
    }

    public PrivateFileReadResult ReadBounded(string filePath, int maxBytes)
    {
        if (string.IsNullOrWhiteSpace(filePath) || maxBytes <= 0)
        {
            return PrivateFileReadResult.Failure("invalid-read-arguments");
        }

        if (OperatingSystem.IsWindows())
        {
            var sid = ResolveOwnerSid();
            if (!WindowsSecurityPrimitives.IsValidSid(sid))
            {
                return PrivateFileReadResult.Failure("invalid-user-sid");
            }
            var (exists, ok, bytes, errorCode) = WindowsSecurityPrimitives.ReadBoundedPrivateFile(filePath, sid, maxBytes);
            if (!ok)
            {
                return PrivateFileReadResult.Failure(errorCode ?? "file-read-failed");
            }
            return exists ? PrivateFileReadResult.Present(bytes ?? []) : PrivateFileReadResult.Absent;
        }

        return ReadBoundedPortable(filePath, maxBytes);
    }

    public PrivateFileWriteResult WriteAtomicWithBackup(string filePath, string? backupPath, ReadOnlySpan<byte> data)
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
                data,
                sid,
                _afterReplaceBeforePostDaclHook,
                _rollbackOverride,
                _requireParentDpDacl,
                explicitDpBackupBytes: null,
                preserveTargetDacl: false,
                beforeFirstCreateMoveHook: _beforeFirstCreateMoveHook);
        }

        return WriteAtomicWithBackupPortable(
            filePath,
            backupPath,
            data,
            _afterReplaceBeforePostDaclHook,
            _rollbackOverride,
            _beforeFirstCreateMoveHook);
    }

    private string ResolveOwnerSid()
    {
        if (_ownerSidProvider is not null)
        {
            return _ownerSidProvider();
        }
        return OperatingSystem.IsWindows() ? WindowsSecurityPrimitives.GetCurrentUserSid() : string.Empty;
    }

    private static PrivateFileReadResult ReadBoundedPortable(string filePath, int maxBytes)
    {
        try
        {
            var parent = Path.GetDirectoryName(filePath);
            if (!string.IsNullOrEmpty(parent) && HasPortableSymlinkInChain(parent))
            {
                return PrivateFileReadResult.Failure("reparse-point-refused");
            }

            var fileInfo = new FileInfo(filePath);
            if (!fileInfo.Exists)
            {
                if (fileInfo.LinkTarget is not null)
                {
                    return PrivateFileReadResult.Failure("reparse-point-refused");
                }
                return PrivateFileReadResult.Absent;
            }
            if (fileInfo.LinkTarget is not null || (fileInfo.Attributes & FileAttributes.ReparsePoint) != 0)
            {
                return PrivateFileReadResult.Failure("reparse-point-refused");
            }
            if (fileInfo.Length > maxBytes)
            {
                return PrivateFileReadResult.Failure("file-too-large");
            }

            using var fs = new FileStream(filePath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite);
            using var ms = new MemoryStream((int)Math.Min(fileInfo.Length, 64 * 1024));
            var buf = new byte[8192];
            var total = 0;
            while (true)
            {
                var remaining = maxBytes - total;
                var n = fs.Read(buf, 0, Math.Min(buf.Length, remaining + 1));
                if (n == 0)
                {
                    break;
                }
                if (total + n > maxBytes)
                {
                    return PrivateFileReadResult.Failure("file-too-large");
                }
                ms.Write(buf, 0, n);
                total += n;
            }
            return PrivateFileReadResult.Present(ms.ToArray());
        }
        catch
        {
            return PrivateFileReadResult.Failure("file-read-failed");
        }
    }

    private static PrivateFileWriteResult WriteAtomicWithBackupPortable(
        string filePath,
        string? backupPath,
        ReadOnlySpan<byte> data,
        Action<string, string?>? afterReplaceBeforePostDaclHook,
        Func<string, string?, bool>? rollbackOverride,
        Action<string>? beforeFirstCreateMoveHook = null)
    {
        var parent = Path.GetDirectoryName(filePath);
        if (string.IsNullOrEmpty(parent))
        {
            throw new ArgumentException("Target path must have a parent directory.", nameof(filePath));
        }
        if (HasPortableSymlinkInChain(parent))
        {
            throw new UnauthorizedAccessException("Parent directory chain contains a symlink.");
        }
        Directory.CreateDirectory(parent);

        var targetInfo = new FileInfo(filePath);
        if (targetInfo.LinkTarget is not null || (targetInfo.Exists && (targetInfo.Attributes & FileAttributes.ReparsePoint) != 0))
        {
            throw new UnauthorizedAccessException("Refusing to overwrite symlinked target file.");
        }
        if (backupPath is not null)
        {
            var bakInfo = new FileInfo(backupPath);
            if (bakInfo.LinkTarget is not null || (bakInfo.Exists && (bakInfo.Attributes & FileAttributes.ReparsePoint) != 0))
            {
                throw new UnauthorizedAccessException("Refusing to overwrite symlinked backup file.");
            }
        }

        var tmpPath = Path.Combine(parent, $"{Path.GetFileName(filePath)}.tmp-{Guid.NewGuid():N}");
        var hadPriorTarget = File.Exists(filePath);
        var swapped = false;
        try
        {
            using (var fs = new FileStream(tmpPath, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            {
                fs.Write(data);
                fs.Flush(flushToDisk: true);
            }

            if (hadPriorTarget)
            {
                if (backupPath is not null)
                {
                    File.Copy(filePath, backupPath, overwrite: true);
                }
                File.Move(tmpPath, filePath, overwrite: true);
            }
            else
            {
                beforeFirstCreateMoveHook?.Invoke(filePath);
                try
                {
                    File.Move(tmpPath, filePath, overwrite: false);
                }
                catch (IOException) when (File.Exists(filePath))
                {
                    throw new ConcurrentFileCreateException("Target file appeared concurrently during first-time create.");
                }
            }
            swapped = true;

            try
            {
                afterReplaceBeforePostDaclHook?.Invoke(filePath, hadPriorTarget ? backupPath : null);
                return PrivateFileWriteResult.Ok;
            }
            catch
            {
                bool rolledBack;
                if (rollbackOverride is not null)
                {
                    rolledBack = rollbackOverride(filePath, hadPriorTarget ? backupPath : null);
                }
                else if (hadPriorTarget && backupPath is not null && File.Exists(backupPath))
                {
                    try
                    {
                        File.Move(backupPath, filePath, overwrite: true);
                        rolledBack = true;
                    }
                    catch
                    {
                        rolledBack = false;
                    }
                }
                else
                {
                    try
                    {
                        if (File.Exists(filePath))
                        {
                            File.Delete(filePath);
                        }
                        rolledBack = !File.Exists(filePath);
                    }
                    catch
                    {
                        rolledBack = false;
                    }
                }

                return rolledBack
                    ? PrivateFileWriteResult.RolledBack("post-replace-dacl-rolled-back")
                    : PrivateFileWriteResult.CommittedWithWarning("post-replace-dacl-warning");
            }
        }
        catch
        {
            if (!swapped)
            {
                try
                {
                    if (File.Exists(tmpPath))
                    {
                        File.Delete(tmpPath);
                    }
                }
                catch
                {
                    // Best-effort cleanup of temp file.
                }
            }
            throw;
        }
    }

    private static bool HasPortableSymlinkInChain(string dirPath)
    {
        var current = Path.GetFullPath(dirPath);
        for (var depth = 0; depth < 32 && !string.IsNullOrEmpty(current); depth++)
        {
            var info = new DirectoryInfo(current);
            if (info.LinkTarget is not null || (info.Exists && (info.Attributes & FileAttributes.ReparsePoint) != 0))
            {
                return true;
            }
            var parent = Path.GetDirectoryName(current);
            if (string.IsNullOrEmpty(parent) || string.Equals(parent, current, StringComparison.Ordinal))
            {
                break;
            }
            current = parent;
        }
        return false;
    }
}

public sealed record DaemonSettingsReadOutcome(
    bool Ok,
    bool FileExists,
    byte[]? RawBytes,
    DaemonSettings? ParsedSettings,
    DesktopSealVerification SealVerification,
    DaemonSettings ScrubbedBaseline,
    SealStoreHealthState SealStoreHealth,
    SealKeyStrength? SealKeyStrength,
    ulong? StoreGeneration,
    VerifiedPermabanSet VerifiedPermaban,
    IReadOnlyList<string> UnverifiedPermaban,
    IReadOnlyList<string> EnforcedPermaban,
    string? ErrorCode = null);

public sealed record DaemonSettingsWriteResult(
    bool Ok,
    byte[]? WrittenBytes = null,
    DaemonSettings? WrittenSettings = null,
    SettingsGateDecision? GateDecision = null,
    ulong? SealGeneration = null,
    SealKeyStrength? SealKeyStrength = null,
    OperatorDesktopLists? UpdatedDesktopLists = null,
    IReadOnlyList<string>? EnforcedPermaban = null,
    string? ErrorCode = null,
    string? Detail = null,
    string? WarningCode = null)
{
    public static DaemonSettingsWriteResult Fail(string errorCode, string? detail = null) =>
        new(false, ErrorCode: errorCode, Detail: detail);
}

public sealed record AlwaysAllowPersistWriteResult(
    bool Ok,
    DesktopAlwaysAllowPersistResult Result,
    DesktopAlwaysAllowEntry? AddedEntry = null,
    byte[]? WrittenBytes = null,
    DaemonSettings? WrittenSettings = null,
    ulong? SealGeneration = null,
    OperatorDesktopLists? UpdatedDesktopLists = null,
    IReadOnlyList<string>? EnforcedPermaban = null,
    string? ErrorCode = null,
    string? Detail = null,
    string? WarningCode = null)
{
    public static AlwaysAllowPersistWriteResult Failed(string errorCode, string? detail = null) =>
        new(false, DesktopAlwaysAllowPersistResult.Failed, ErrorCode: errorCode, Detail: detail);
}

/// <summary>
/// Hardened Windows <c>daemon-settings.json</c> write orchestrator (RFC 0023 S4/H5,
/// RFC 0025 P8, RFC 0028 W3b1 S1/S5/S6/S7/S8/S13):
/// - Independently enforces H5 (<c>BROWX_CONFIG_READONLY</c>) with <c>config-readonly</c>
///   before touching disk, TPM, or any proof/grant.
/// - Enforces reparse-free directory chain + target, Win32 <c>EqualSid</c> owner verification,
///   and 8 MiB cap.
/// - Performs non-circular pre-seal tampered-entry scrubbing via <see cref="DaemonSettingsWriteModel"/>.
/// - Enforces compare-before-write TOCTOU byte verification (<c>file-changed-concurrently</c>)
///   before consuming <see cref="OwnerAuthProof"/> or <see cref="AlwaysAllowPersistGrant"/>
///   and before advancing TPM seal generation.
/// - Calls <see cref="IHelperSealClient.WriteSealAsync"/> / <see cref="IHelperSealClient.RotateSealAsync"/>
///   with strictly <see cref="VerifiedPermabanSet"/> (never unverified bans from a tampered envelope).
/// - Atomically replaces <c>daemon-settings.json</c> with a same-directory <c>.bak</c> backup
///   under owner-only <c>O:&lt;sid&gt;D:P(A;;GA;;;&lt;sid&gt;)</c> NTFS ACLs, preserving clean
///   <c>StaleGeneration</c> fail-closed recovery on failed replace after seal write.
/// - Post-replace DACL invariant: if post-replace <c>D:P</c> re-apply/verification fails after
///   <c>ReplaceFileW</c> already swapped the file, the store deterministically rolls back from
///   <c>.bak</c> (so disk returns to the prior generation and fails closed as <c>StaleGeneration</c>,
///   and this writer returns <c>Failed</c>); if rollback itself fails so the new sealed allow
///   remains live on disk, this writer returns <c>Saved</c> with a non-empty <c>WarningCode</c>
///   and NEVER lies <c>Remember: Failed</c> while the new allow is live.
/// </summary>
public sealed class DaemonSettingsWriter : IDisposable
{
    public const string SettingsFileName = "daemon-settings.json";
    public const string BackupFileName = "daemon-settings.json.bak";
    public const int MaxSettingsFileBytes = 8 * 1024 * 1024;

    private static readonly ConcurrentDictionary<string, SemaphoreSlim> SharedDirectoryWriteLocks =
        new(StringComparer.OrdinalIgnoreCase);

    private readonly string _stateDirectory;
    private readonly IHelperSealClient _sealClient;
    private readonly Func<bool> _isConfigReadOnlyProvider;
    private readonly IPrivateSettingsFileStore _fileStore;
    private readonly IWindowsPathResolver? _pathResolver;
    private readonly WindowsRuntimeSelfIdentity? _windowsSelf;
    private readonly Func<DateTimeOffset> _utcNowProvider;
    private readonly Action? _beforeToctouReReadHook;
    private readonly SemaphoreSlim _writeLock;
    private bool _disposed;

    public string StateDirectory => _stateDirectory;
    public string SettingsPath => Path.Combine(_stateDirectory, SettingsFileName);
    public string BackupPath => Path.Combine(_stateDirectory, BackupFileName);

    public DaemonSettingsWriter(
        string stateDirectory,
        IHelperSealClient sealClient,
        Func<bool>? isConfigReadOnlyProvider = null,
        IPrivateSettingsFileStore? fileStore = null,
        IWindowsPathResolver? pathResolver = null,
        WindowsRuntimeSelfIdentity? windowsSelf = null,
        Func<DateTimeOffset>? utcNowProvider = null,
        Action? beforeToctouReReadHook = null,
        SemaphoreSlim? sharedWriteLock = null)
    {
        if (string.IsNullOrWhiteSpace(stateDirectory))
        {
            throw new ArgumentException("State directory must not be empty.", nameof(stateDirectory));
        }
        ArgumentNullException.ThrowIfNull(sealClient);
        _stateDirectory = stateDirectory;
        _sealClient = sealClient;
        _isConfigReadOnlyProvider = isConfigReadOnlyProvider ?? (() => false);
        _fileStore = fileStore ?? WindowsPrivateSettingsFileStore.Default;
        _pathResolver = pathResolver;
        _windowsSelf = windowsSelf;
        _utcNowProvider = utcNowProvider ?? (() => DateTimeOffset.UtcNow);
        _beforeToctouReReadHook = beforeToctouReReadHook;
        _writeLock = sharedWriteLock ?? GetSharedWriteLock(stateDirectory);
    }

    internal static SemaphoreSlim GetSharedWriteLock(string stateDirectory)
    {
        var key = Path.GetFullPath(stateDirectory).TrimEnd('\\', '/');
        return SharedDirectoryWriteLocks.GetOrAdd(key, static _ => new SemaphoreSlim(1, 1));
    }

    /// <summary>
    /// Classify a seal store read (and optional status probe) into a fail-closed
    /// <see cref="SealStoreHealthState"/> for <see cref="AlwaysAllowOfferRuntimeGate"/>.
    /// </summary>
    public static SealStoreHealthState ClassifySealStoreHealth(
        HelperSealReadOutcome readOutcome,
        HelperSealStatusOutcome? statusOutcome = null)
    {
        ArgumentNullException.ThrowIfNull(readOutcome);
        if (readOutcome.StoreRead.Kind == SealKeyStoreReadKind.Locked)
        {
            return SealStoreHealthState.LockedFailClosed;
        }
        if (readOutcome.StoreRead.Kind == SealKeyStoreReadKind.Unreadable)
        {
            if (IsDeleteBothErrorCode(readOutcome.ErrorCode) || IsDeleteBothErrorCode(readOutcome.StoreRead.Reason))
            {
                return SealStoreHealthState.DeleteBothFailClosed;
            }
            return SealStoreHealthState.MissingOrUnreadableFailClosed;
        }
        if (readOutcome.MustRotateKey)
        {
            return SealStoreHealthState.MissingOrUnreadableFailClosed;
        }
        if (readOutcome.StoreRead.Kind == SealKeyStoreReadKind.Present)
        {
            return readOutcome.Strength == SealKeyStrength.CngKsp
                ? SealStoreHealthState.HealthyCngKsp
                : readOutcome.Strength == SealKeyStrength.DpapiFallback
                    ? SealStoreHealthState.DpapiFallbackDegraded
                    : SealStoreHealthState.MissingOrUnreadableFailClosed;
        }

        // StoreRead.Kind == Missing (first run before initial seal write):
        // check delete-both first, then only healthy when an explicit status probe confirms TPM CNG KSP availability.
        if (statusOutcome is { Ok: true })
        {
            if (statusOutcome.TpmAuthKeysPresent && !statusOutcome.StorePresent && !statusOutcome.MirrorPresent)
            {
                return SealStoreHealthState.DeleteBothFailClosed;
            }
            if (statusOutcome.TpmAvailable && statusOutcome.Strength == SealKeyStrength.CngKsp)
            {
                return SealStoreHealthState.HealthyCngKsp;
            }
            if (statusOutcome.Strength == SealKeyStrength.DpapiFallback)
            {
                return SealStoreHealthState.DpapiFallbackDegraded;
            }
        }
        return SealStoreHealthState.MissingOrUnreadableFailClosed;
    }

    /// <summary>
    /// Read current <c>daemon-settings.json</c> (reparse-free, owner-verified, 8 MiB cap),
    /// verify its seal via <see cref="IHelperSealClient.ReadSealAsync"/>, and compute the
    /// non-circular scrubbed baseline. Zeroizes unwrapped seal key bytes before returning.
    /// </summary>
    public async Task<DaemonSettingsReadOutcome> ReadSettingsWithSealAsync(CancellationToken ct = default)
    {
        ThrowIfDisposed();
        var fileRead = _fileStore.ReadBounded(SettingsPath, MaxSettingsFileBytes);
        var sealRead = await _sealClient.ReadSealAsync(ct).ConfigureAwait(false);
        try
        {
            HelperSealStatusOutcome? statusOutcome = null;
            if (sealRead.StoreRead.Kind == SealKeyStoreReadKind.Missing)
            {
                try
                {
                    statusOutcome = await _sealClient.GetStatusAsync(ct).ConfigureAwait(false);
                }
                catch (OperationCanceledException) when (ct.IsCancellationRequested)
                {
                    throw;
                }
                catch
                {
                    statusOutcome = null;
                }
            }
            var health = ClassifySealStoreHealth(sealRead, statusOutcome);
            var storeGen = sealRead.StoreRead.Record?.Generation;
            var emptyBaseline = new DaemonSettings { Version = DaemonSettings.VersionV2 };

            if (!fileRead.Ok)
            {
                return new DaemonSettingsReadOutcome(
                    Ok: false,
                    FileExists: fileRead.Exists,
                    RawBytes: null,
                    ParsedSettings: null,
                    SealVerification: DesktopSealVerification.Failed(DesktopSealFailureReason.KeychainUnreadable),
                    ScrubbedBaseline: emptyBaseline,
                    SealStoreHealth: health,
                    SealKeyStrength: sealRead.Strength,
                    StoreGeneration: storeGen,
                    VerifiedPermaban: sealRead.VerifiedPermaban,
                    UnverifiedPermaban: sealRead.UnverifiedPermaban,
                    EnforcedPermaban: sealRead.EnforcedPermaban,
                    ErrorCode: fileRead.ErrorCode ?? "file-read-failed");
            }

            if (!fileRead.Exists || fileRead.Bytes is null || fileRead.Bytes.Length == 0)
            {
                return new DaemonSettingsReadOutcome(
                    Ok: true,
                    FileExists: fileRead.Exists,
                    RawBytes: fileRead.Exists ? (fileRead.Bytes ?? []) : null,
                    ParsedSettings: null,
                    SealVerification: DesktopSealVerification.NoAllowsToSeal,
                    ScrubbedBaseline: emptyBaseline,
                    SealStoreHealth: health,
                    SealKeyStrength: sealRead.Strength,
                    StoreGeneration: storeGen,
                    VerifiedPermaban: sealRead.VerifiedPermaban,
                    UnverifiedPermaban: sealRead.UnverifiedPermaban,
                    EnforcedPermaban: sealRead.EnforcedPermaban,
                    ErrorCode: null);
            }

            var parsed = DaemonSettingsParser.Parse(fileRead.Bytes, DoctorFindingPlatform.Windows, _windowsSelf);
            if (!parsed.IsSuccess || parsed.Settings is null)
            {
                return new DaemonSettingsReadOutcome(
                    Ok: false,
                    FileExists: true,
                    RawBytes: fileRead.Bytes,
                    ParsedSettings: null,
                    SealVerification: DesktopSealVerification.Failed(DesktopSealFailureReason.SealMissing),
                    ScrubbedBaseline: emptyBaseline,
                    SealStoreHealth: health,
                    SealKeyStrength: sealRead.Strength,
                    StoreGeneration: storeGen,
                    VerifiedPermaban: sealRead.VerifiedPermaban,
                    UnverifiedPermaban: sealRead.UnverifiedPermaban,
                    EnforcedPermaban: sealRead.EnforcedPermaban,
                    ErrorCode: parsed.Error?.Code ?? "invalid-file");
            }

            var verification = DesktopSealModel.VerifyDesktopListsSeal(parsed.Settings, sealRead.StoreRead);
            var scrubbed = DaemonSettingsWriteModel.ScrubUnverifiedSettings(parsed.Settings, verification);
            var enforcedBans = DaemonEnvHandoffModel.UnionDesktopLists(
                parsed.Settings.PermabannedDesktopIds,
                sealRead.EnforcedPermaban);

            return new DaemonSettingsReadOutcome(
                Ok: true,
                FileExists: true,
                RawBytes: fileRead.Bytes,
                ParsedSettings: parsed.Settings,
                SealVerification: verification,
                ScrubbedBaseline: scrubbed,
                SealStoreHealth: health,
                SealKeyStrength: sealRead.Strength,
                StoreGeneration: storeGen,
                VerifiedPermaban: sealRead.VerifiedPermaban,
                UnverifiedPermaban: sealRead.UnverifiedPermaban,
                EnforcedPermaban: enforcedBans,
                ErrorCode: null);
        }
        finally
        {
            ZeroSealKey(sealRead.StoreRead.Record?.Key);
        }
    }

    /// <summary>
    /// Execute the hardened S4 settings write pipeline for <c>daemon-settings.json</c>:
    /// H5 read-only check -> seal store health check -> reparse-free TOCTOU re-read ->
    /// scrubbed baseline &amp; S4 gate + single-use <see cref="OwnerAuthProof"/> consumption ->
    /// <c>WriteSealAsync</c>/<c>RotateSealAsync</c> (<see cref="VerifiedPermabanSet"/> only) ->
    /// atomic <c>D:P</c> NTFS replace + <c>.bak</c> backup.
    /// </summary>
    public async Task<DaemonSettingsWriteResult> WriteSettingsAsync(
        byte[]? expectedBeforeBytes,
        DaemonSettings proposed,
        OwnerAuthProof? ownerProof = null,
        bool forceRotateKey = false,
        string userPresence = "best-effort",
        CancellationToken ct = default)
    {
        ThrowIfDisposed();
        ArgumentNullException.ThrowIfNull(proposed);

        // H5 hard-line lock enforced independently at the write boundary BEFORE disk/TPM/proof touch.
        if (_isConfigReadOnlyProvider())
        {
            return DaemonSettingsWriteResult.Fail("config-readonly");
        }

        await _writeLock.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            if (_isConfigReadOnlyProvider())
            {
                return DaemonSettingsWriteResult.Fail("config-readonly");
            }

            var sealRead = await _sealClient.ReadSealAsync(ct).ConfigureAwait(false);
            try
            {
                if (sealRead.StoreRead.Kind == SealKeyStoreReadKind.Locked)
                {
                    return DaemonSettingsWriteResult.Fail("seal-store-locked");
                }
                if (sealRead.StoreRead.Kind == SealKeyStoreReadKind.Unreadable)
                {
                    return DaemonSettingsWriteResult.Fail(sealRead.ErrorCode ?? "seal-store-unreadable");
                }

                // Compare-before-write TOCTOU re-read IMMEDIATELY before planning/proof consumption/sealing.
                _beforeToctouReReadHook?.Invoke();
                var diskRead = _fileStore.ReadBounded(SettingsPath, MaxSettingsFileBytes);
                if (!diskRead.Ok)
                {
                    return DaemonSettingsWriteResult.Fail(diskRead.ErrorCode ?? "file-read-failed");
                }
                var currentDiskBytes = diskRead.Exists ? diskRead.Bytes : null;

                var planResult = DaemonSettingsWriteModel.PlanSettingsWrite(
                    expectedBeforeBytes: expectedBeforeBytes,
                    currentDiskBytes: currentDiskBytes,
                    keyStore: sealRead.StoreRead,
                    proposed: proposed,
                    isConfigReadOnly: false,
                    ownerProof: ownerProof,
                    platform: DoctorFindingPlatform.Windows,
                    windowsSelf: _windowsSelf);
                if (!planResult.IsSuccess || planResult.Plan is null)
                {
                    return DaemonSettingsWriteResult.Fail(
                        planResult.ErrorCode ?? "settings-write-refused",
                        planResult.Detail);
                }

                var plan = planResult.Plan;
                byte[] finalBytes;
                DaemonSettings finalSettings;
                ulong? sealGen = null;
                SealKeyStrength? sealStrength = sealRead.Strength;
                VerifiedPermabanSet committedVerifiedBans = sealRead.VerifiedPermaban;

                if (plan.RequiresSealWrite)
                {
                    var nextVerifiedBans = ComputeNextVerifiedPermabanSet(
                        currentVerified: sealRead.VerifiedPermaban,
                        unverifiedFromStore: sealRead.UnverifiedPermaban,
                        scrubbedBaseline: plan.ScrubbedBaseline,
                        proposed: proposed,
                        ownerAuthenticated: plan.GateDecision.NeedsOwnerAuthentication);

                    var mutate = forceRotateKey
                        ? await _sealClient.RotateSealAsync(nextVerifiedBans, userPresence, ct).ConfigureAwait(false)
                        : await _sealClient.WriteSealAsync(nextVerifiedBans, userPresence, ct).ConfigureAwait(false);
                    try
                    {
                        if (!mutate.Ok || mutate.KeyBytes is null || !mutate.Generation.HasValue)
                        {
                            return DaemonSettingsWriteResult.Fail(mutate.ErrorCode ?? "helper-seal-write-failed");
                        }

                        var sealedSettings = proposed.Clone();
                        sealedSettings.Version = DaemonSettings.VersionV2;
                        sealedSettings.DesktopApps = null;
                        sealedSettings.DesktopListsGeneration = mutate.Generation.Value;
                        var computedSeal = DesktopSealModel.ComputeDesktopListsSeal(
                            generation: mutate.Generation.Value,
                            allow: sealedSettings.DesktopAlwaysAllow,
                            ban: sealedSettings.DesktopPermaban,
                            key: mutate.KeyBytes,
                            desktopApp: sealedSettings.DesktopApp,
                            axTreeApps: sealedSettings.AxTreeApps,
                            settings: sealedSettings.Settings.Count == 0 ? null : sealedSettings.Settings);
                        if (string.IsNullOrEmpty(computedSeal))
                        {
                            return DaemonSettingsWriteResult.Fail("seal-compute-failed");
                        }
                        sealedSettings.DesktopListsSeal = computedSeal;

                        var encodedSealed = DaemonSettingsWriteModel.EncodeDaemonSettingsV2Only(
                            sealedSettings,
                            DoctorFindingPlatform.Windows,
                            _windowsSelf);
                        if (!encodedSealed.IsSuccess || encodedSealed.Bytes is null)
                        {
                            return DaemonSettingsWriteResult.Fail(
                                encodedSealed.Error?.Code ?? "encode-failed",
                                encodedSealed.Error?.Detail);
                        }

                        finalBytes = encodedSealed.Bytes;
                        finalSettings = sealedSettings;
                        sealGen = mutate.Generation.Value;
                        sealStrength = mutate.Strength ?? sealStrength;
                        committedVerifiedBans = mutate.VerifiedPermaban ?? nextVerifiedBans;
                    }
                    finally
                    {
                        ZeroSealKey(mutate.KeyBytes);
                    }
                }
                else
                {
                    finalBytes = plan.ProposedBytes;
                    finalSettings = proposed.Clone();
                    finalSettings.Version = DaemonSettings.VersionV2;
                    finalSettings.DesktopApps = null;
                }

                PrivateFileWriteResult writeOutcome;
                try
                {
                    writeOutcome = _fileStore.WriteAtomicWithBackup(SettingsPath, BackupPath, finalBytes);
                }
                catch (ConcurrentFileCreateException)
                {
                    return DaemonSettingsWriteResult.Fail("file-changed-concurrently");
                }
                catch (UnauthorizedAccessException)
                {
                    return DaemonSettingsWriteResult.Fail("file-acl-or-reparse-refused");
                }
                catch (IOException)
                {
                    return DaemonSettingsWriteResult.Fail("file-replace-failed");
                }
                catch (Exception ex)
                {
                    return DaemonSettingsWriteResult.Fail(MapExceptionToValueFreeErrorCode(ex));
                }

                if (writeOutcome.Kind == PostReplaceDaclOutcomeKind.RolledBackToBackup)
                {
                    return DaemonSettingsWriteResult.Fail(
                        writeOutcome.WarningCode ?? "post-replace-dacl-rolled-back");
                }

                var enforcedBans = BuildEnforcedPermabanUnion(
                    finalSettings,
                    committedVerifiedBans,
                    sealRead.UnverifiedPermaban,
                    additionalEffectiveBans: null);
                var desktopLists = BuildOperatorDesktopLists(finalSettings, enforcedBans);

                return new DaemonSettingsWriteResult(
                    Ok: true,
                    WrittenBytes: finalBytes,
                    WrittenSettings: finalSettings,
                    GateDecision: plan.GateDecision,
                    SealGeneration: sealGen,
                    SealKeyStrength: sealStrength,
                    UpdatedDesktopLists: desktopLists,
                    EnforcedPermaban: enforcedBans,
                    ErrorCode: null,
                    WarningCode: writeOutcome.Kind == PostReplaceDaclOutcomeKind.CommittedWithDaclWarning
                        ? (writeOutcome.WarningCode ?? "post-replace-dacl-warning")
                        : null);
            }
            finally
            {
                ZeroSealKey(sealRead.StoreRead.Record?.Key);
            }
        }
        finally
        {
            _writeLock.Release();
        }
    }

    /// <summary>
    /// Execute RFC 0025 P8 single-entry Always Allow persistence authorized strictly by a
    /// non-forgeable single-use <see cref="AlwaysAllowPersistGrant"/> minted by
    /// <see cref="OperatorPromptFlow"/>. Enforces H5 read-only, canonical path resolution,
    /// TOCTOU compare-before-write (never consuming grant or advancing TPM on mismatch),
    /// single-entry diff validation, <see cref="VerifiedPermabanSet"/>-only seal write,
    /// and atomic <c>D:P</c> NTFS replace + <c>.bak</c> backup.
    /// </summary>
    public async Task<AlwaysAllowPersistWriteResult> PersistAlwaysAllowAsync(
        AlwaysAllowPersistGrant? grant,
        string requestId,
        string appIdentity,
        IReadOnlyList<string>? effectivePermabanIds = null,
        DaemonSettings? proposedOverride = null,
        string userPresence = "best-effort",
        CancellationToken ct = default)
    {
        if (_disposed)
        {
            return AlwaysAllowPersistWriteResult.Failed("writer-disposed");
        }

        // H5 hard-line lock enforced FIRST before touching disk, TPM, or grant.
        if (_isConfigReadOnlyProvider())
        {
            return AlwaysAllowPersistWriteResult.Failed("config-readonly");
        }
        if (grant is null)
        {
            return AlwaysAllowPersistWriteResult.Failed("persist-grant-missing");
        }
        if (string.IsNullOrWhiteSpace(requestId) || string.IsNullOrWhiteSpace(appIdentity))
        {
            return AlwaysAllowPersistWriteResult.Failed("invalid-entry");
        }

        string? resolvedIdentity;
        string? resolveErr;
        try
        {
            (resolvedIdentity, resolveErr) = ResolveCanonicalWindowsIdentity(appIdentity);
        }
        catch (Exception ex)
        {
            return AlwaysAllowPersistWriteResult.Failed(MapExceptionToValueFreeErrorCode(ex));
        }
        if (resolveErr is not null || string.IsNullOrEmpty(resolvedIdentity))
        {
            return AlwaysAllowPersistWriteResult.Failed(resolveErr ?? "invalid-entry");
        }
        if (!grant.MatchesIdentity(resolvedIdentity))
        {
            return AlwaysAllowPersistWriteResult.Failed("grant-identity-mismatch");
        }

        var lockAcquired = false;
        try
        {
            await _writeLock.WaitAsync(ct).ConfigureAwait(false);
            lockAcquired = true;
            if (_disposed)
            {
                return AlwaysAllowPersistWriteResult.Failed("writer-disposed");
            }
            if (_isConfigReadOnlyProvider())
            {
                return AlwaysAllowPersistWriteResult.Failed("config-readonly");
            }

            // Read baseline disk bytes (reparse-free, owner-verified, 8 MiB cap).
            var initialRead = _fileStore.ReadBounded(SettingsPath, MaxSettingsFileBytes);
            if (!initialRead.Ok)
            {
                return AlwaysAllowPersistWriteResult.Failed(initialRead.ErrorCode ?? "file-read-failed");
            }
            var expectedBeforeBytes = initialRead.Exists ? initialRead.Bytes : null;

            var sealRead = await _sealClient.ReadSealAsync(ct).ConfigureAwait(false);
            try
            {
                HelperSealStatusOutcome? statusOutcome = null;
                if (sealRead.StoreRead.Kind == SealKeyStoreReadKind.Missing)
                {
                    statusOutcome = await _sealClient.GetStatusAsync(ct).ConfigureAwait(false);
                }

                // Security item 2: P8 Always Allow persistence requires strictly HealthyCngKsp;
                // refuse DpapiFallback, DeleteBoth, Locked, Unreadable, or missing-without-TPM fail-closed.
                var sealHealth = ClassifySealStoreHealth(sealRead, statusOutcome);
                if (sealHealth != SealStoreHealthState.HealthyCngKsp)
                {
                    var unhealthyCode = sealHealth switch
                    {
                        SealStoreHealthState.LockedFailClosed => "seal-store-locked",
                        SealStoreHealthState.DeleteBothFailClosed => "seal-delete-both-reset-required",
                        SealStoreHealthState.DpapiFallbackDegraded => "seal-dpapi-fallback-degraded",
                        _ => sealRead.ErrorCode ?? "seal-store-unreadable",
                    };
                    return AlwaysAllowPersistWriteResult.Failed(unhealthyCode);
                }

                // Refuse P8 Always Allow persistence if an existing settings file is StaleGeneration.
                if (expectedBeforeBytes is { Length: > 0 })
                {
                    var existingParsed = DaemonSettingsParser.Parse(
                        expectedBeforeBytes,
                        DoctorFindingPlatform.Windows,
                        _windowsSelf);
                    if (existingParsed.IsSuccess && existingParsed.Settings is not null)
                    {
                        var existingVerify = DesktopSealModel.VerifyDesktopListsSeal(
                            existingParsed.Settings,
                            sealRead.StoreRead);
                        if (existingVerify.Kind == DesktopSealVerificationKind.Failed
                            && existingVerify.FailureReason == DesktopSealFailureReason.StaleGeneration)
                        {
                            return AlwaysAllowPersistWriteResult.Failed("seal-stale-generation");
                        }
                    }
                }

                // Compare-before-write TOCTOU check BEFORE consuming grant or invoking WriteSealAsync.
                _beforeToctouReReadHook?.Invoke();
                var reRead = _fileStore.ReadBounded(SettingsPath, MaxSettingsFileBytes);
                if (!reRead.Ok)
                {
                    return AlwaysAllowPersistWriteResult.Failed(reRead.ErrorCode ?? "file-read-failed");
                }
                var currentDiskBytes = reRead.Exists ? reRead.Bytes : null;
                if (!DaemonSettingsWriteModel.CompareBeforeWriteBytesEqual(expectedBeforeBytes, currentDiskBytes))
                {
                    return AlwaysAllowPersistWriteResult.Failed("file-changed-concurrently");
                }

                var combinedEffectiveBans = DaemonEnvHandoffModel.UnionDesktopLists(
                    effectivePermabanIds ?? [],
                    sealRead.EnforcedPermaban);
                var addedTimestamp = DesktopIdentity.FormatDesktopTimestamp(_utcNowProvider());

                var planResult = proposedOverride is not null
                    ? DaemonSettingsWriteModel.PlanAlwaysAllowPersistWithProposed(
                        grant: grant,
                        requestId: requestId,
                        canonicalIdentity: resolvedIdentity,
                        expectedBeforeBytes: expectedBeforeBytes,
                        currentDiskBytes: currentDiskBytes,
                        keyStore: sealRead.StoreRead,
                        proposed: proposedOverride,
                        isConfigReadOnly: false,
                        effectivePermabanIds: combinedEffectiveBans,
                        platform: DoctorFindingPlatform.Windows,
                        windowsSelf: _windowsSelf)
                    : DaemonSettingsWriteModel.PlanAlwaysAllowPersist(
                        grant: grant,
                        requestId: requestId,
                        canonicalIdentity: resolvedIdentity,
                        addedTimestamp: addedTimestamp,
                        expectedBeforeBytes: expectedBeforeBytes,
                        currentDiskBytes: currentDiskBytes,
                        keyStore: sealRead.StoreRead,
                        isConfigReadOnly: false,
                        effectivePermabanIds: combinedEffectiveBans,
                        platform: DoctorFindingPlatform.Windows,
                        windowsSelf: _windowsSelf);

                if (!planResult.IsSuccess || planResult.Plan is null)
                {
                    return AlwaysAllowPersistWriteResult.Failed(
                        planResult.ErrorCode ?? "persist-grant-invalid",
                        planResult.Detail);
                }

                var parsedPlanned = DaemonSettingsParser.Parse(
                    planResult.Plan.ProposedBytes,
                    DoctorFindingPlatform.Windows,
                    _windowsSelf);
                if (!parsedPlanned.IsSuccess || parsedPlanned.Settings is null)
                {
                    return AlwaysAllowPersistWriteResult.Failed(parsedPlanned.Error?.Code ?? "invalid-file");
                }

                // Seal strictly via HelperSealClient.WriteSealAsync with VerifiedPermabanSet ONLY
                // (never promoting UnverifiedPermaban recovered from a tampered envelope).
                var mutate = await _sealClient
                    .WriteSealAsync(sealRead.VerifiedPermaban, userPresence, ct)
                    .ConfigureAwait(false);
                byte[] sealedBytes;
                DaemonSettings sealedSettings;
                ulong sealGen;
                VerifiedPermabanSet committedVerifiedBans;
                try
                {
                    if (!mutate.Ok || mutate.KeyBytes is null || !mutate.Generation.HasValue)
                    {
                        return AlwaysAllowPersistWriteResult.Failed(mutate.ErrorCode ?? "helper-seal-write-failed");
                    }

                    sealedSettings = parsedPlanned.Settings.Clone();
                    sealedSettings.Version = DaemonSettings.VersionV2;
                    sealedSettings.DesktopApps = null;
                    sealedSettings.DesktopListsGeneration = mutate.Generation.Value;
                    var computedSeal = DesktopSealModel.ComputeDesktopListsSeal(
                        generation: mutate.Generation.Value,
                        allow: sealedSettings.DesktopAlwaysAllow,
                        ban: sealedSettings.DesktopPermaban,
                        key: mutate.KeyBytes,
                        desktopApp: sealedSettings.DesktopApp,
                        axTreeApps: sealedSettings.AxTreeApps,
                        settings: sealedSettings.Settings.Count == 0 ? null : sealedSettings.Settings);
                    if (string.IsNullOrEmpty(computedSeal))
                    {
                        return AlwaysAllowPersistWriteResult.Failed("seal-compute-failed");
                    }
                    sealedSettings.DesktopListsSeal = computedSeal;

                    var encoded = DaemonSettingsWriteModel.EncodeDaemonSettingsV2Only(
                        sealedSettings,
                        DoctorFindingPlatform.Windows,
                        _windowsSelf);
                    if (!encoded.IsSuccess || encoded.Bytes is null)
                    {
                        return AlwaysAllowPersistWriteResult.Failed(
                            encoded.Error?.Code ?? "encode-failed",
                            encoded.Error?.Detail);
                    }

                    sealedBytes = encoded.Bytes;
                    sealGen = mutate.Generation.Value;
                    committedVerifiedBans = mutate.VerifiedPermaban ?? sealRead.VerifiedPermaban;
                }
                finally
                {
                    ZeroSealKey(mutate.KeyBytes);
                }

                PrivateFileWriteResult writeOutcome;
                try
                {
                    writeOutcome = _fileStore.WriteAtomicWithBackup(SettingsPath, BackupPath, sealedBytes);
                }
                catch (ConcurrentFileCreateException)
                {
                    return AlwaysAllowPersistWriteResult.Failed("file-changed-concurrently");
                }
                catch (UnauthorizedAccessException)
                {
                    return AlwaysAllowPersistWriteResult.Failed("file-acl-or-reparse-refused");
                }
                catch (IOException)
                {
                    return AlwaysAllowPersistWriteResult.Failed("file-replace-failed");
                }
                catch (Exception ex)
                {
                    return AlwaysAllowPersistWriteResult.Failed(MapExceptionToValueFreeErrorCode(ex));
                }

                if (writeOutcome.Kind == PostReplaceDaclOutcomeKind.RolledBackToBackup)
                {
                    return AlwaysAllowPersistWriteResult.Failed(
                        writeOutcome.WarningCode ?? "post-replace-dacl-rolled-back");
                }

                var enforcedBans = BuildEnforcedPermabanUnion(
                    sealedSettings,
                    committedVerifiedBans,
                    sealRead.UnverifiedPermaban,
                    effectivePermabanIds);
                var desktopLists = BuildOperatorDesktopLists(sealedSettings, enforcedBans);

                return new AlwaysAllowPersistWriteResult(
                    Ok: true,
                    Result: DesktopAlwaysAllowPersistResult.Saved,
                    AddedEntry: planResult.Plan.AddedEntry,
                    WrittenBytes: sealedBytes,
                    WrittenSettings: sealedSettings,
                    SealGeneration: sealGen,
                    UpdatedDesktopLists: desktopLists,
                    EnforcedPermaban: enforcedBans,
                    ErrorCode: null,
                    WarningCode: writeOutcome.Kind == PostReplaceDaclOutcomeKind.CommittedWithDaclWarning
                        ? (writeOutcome.WarningCode ?? "post-replace-dacl-warning")
                        : null);
            }
            finally
            {
                ZeroSealKey(sealRead.StoreRead.Record?.Key);
            }
        }
        catch (Exception ex)
        {
            return AlwaysAllowPersistWriteResult.Failed(MapExceptionToValueFreeErrorCode(ex));
        }
        finally
        {
            if (lockAcquired)
            {
                try
                {
                    _writeLock.Release();
                }
                catch (ObjectDisposedException)
                {
                    // Ignore if disposed concurrently.
                }
            }
        }
    }

    public static string MapExceptionToValueFreeErrorCode(Exception ex) => ex switch
    {
        ObjectDisposedException => "writer-disposed",
        UnauthorizedAccessException => "file-acl-or-reparse-refused",
        IOException => "file-replace-failed",
        ArgumentException => "invalid-argument",
        InvalidOperationException => "invalid-operation",
        OperationCanceledException => "persist-cancelled",
        _ => "persist-unexpected-error",
    };

    /// <summary>
    /// Compute the next <see cref="VerifiedPermabanSet"/> passed to <c>WriteSealAsync</c> /
    /// <c>RotateSealAsync</c>. Guarantees:
    /// 1. Unverified bans from a tampered envelope are NEVER promoted into <see cref="VerifiedPermabanSet"/>.
    /// 2. Existing TPM-verified bans are NEVER dropped unless they were present in the scrubbed baseline,
    ///    explicitly removed in <paramref name="proposed"/>, AND owner authentication was satisfied.
    /// 3. Brand-new bans explicitly added in <paramref name="proposed"/> (excluding any unverified envelope
    ///    bans) are sealed into the verified mirror.
    /// </summary>
    internal static VerifiedPermabanSet ComputeNextVerifiedPermabanSet(
        VerifiedPermabanSet currentVerified,
        IReadOnlyList<string> unverifiedFromStore,
        DaemonSettings scrubbedBaseline,
        DaemonSettings proposed,
        bool ownerAuthenticated)
    {
        var baselineSet = new HashSet<string>(scrubbedBaseline.PermabannedDesktopIds, StringComparer.OrdinalIgnoreCase);
        var proposedSet = new HashSet<string>(proposed.PermabannedDesktopIds, StringComparer.OrdinalIgnoreCase);
        var unverifiedSet = new HashSet<string>(unverifiedFromStore, StringComparer.OrdinalIgnoreCase);

        var next = new List<string>();
        foreach (var existingVerified in currentVerified.Entries)
        {
            var explicitlyRemoved = baselineSet.Contains(existingVerified) && !proposedSet.Contains(existingVerified);
            if (explicitlyRemoved && ownerAuthenticated)
            {
                continue;
            }
            next.Add(existingVerified);
        }

        foreach (var candidate in proposed.PermabannedDesktopIds)
        {
            if (!baselineSet.Contains(candidate) && !unverifiedSet.Contains(candidate))
            {
                next.Add(candidate);
            }
        }

        return VerifiedPermabanSet.FromVerifiedEntries(next);
    }

    public static OperatorDesktopLists BuildOperatorDesktopLists(
        DaemonSettings committedSettings,
        IReadOnlyList<string> enforcedPermaban)
    {
        var alwaysAllow = new List<string>();
        if (committedSettings.DesktopAlwaysAllow is not null)
        {
            foreach (var entry in committedSettings.DesktopAlwaysAllow)
            {
                // Row R7: migrated high-reach entries never become silent prompt allows.
                if (entry.Via == DesktopAllowVia.Migrated
                    && DesktopHighReach.CategoryForWindows(entry.Id) is not null)
                {
                    continue;
                }
                alwaysAllow.Add(entry.Id);
            }
        }
        return new OperatorDesktopLists(
            AlwaysAllow: alwaysAllow,
            Permaban: enforcedPermaban,
            AlwaysAllowTeams: null);
    }

    private (string? CanonicalIdentity, string? ErrorCode) ResolveCanonicalWindowsIdentity(string rawIdentity)
    {
        if (rawIdentity.StartsWith("path:", StringComparison.OrdinalIgnoreCase))
        {
            var rawPath = rawIdentity[5..];
            if (_pathResolver is not null)
            {
                var resolved = _pathResolver.ResolveFinalCanonicalPath(rawPath);
                if (!resolved.Ok || string.IsNullOrEmpty(resolved.CanonicalPath))
                {
                    return (null, resolved.ErrorCode ?? "invalid-path");
                }
                rawIdentity = $"path:{resolved.CanonicalPath}";
            }
        }

        var parsed = OperatorChannelProtocol.TryParseWindowsDesktopIdentity(rawIdentity);
        if (parsed is null)
        {
            return (null, "invalid-entry");
        }
        return (parsed.CanonicalFormatted, null);
    }

    private static IReadOnlyList<string> BuildEnforcedPermabanUnion(
        DaemonSettings committedSettings,
        VerifiedPermabanSet verifiedPermaban,
        IReadOnlyList<string> unverifiedPermaban,
        IReadOnlyList<string>? additionalEffectiveBans)
    {
        var mergedStore = VerifiedPermabanSet.MergeEnforcedPermaban(verifiedPermaban, unverifiedPermaban);
        var withFile = DaemonEnvHandoffModel.UnionDesktopLists(committedSettings.PermabannedDesktopIds, mergedStore);
        return additionalEffectiveBans is { Count: > 0 }
            ? DaemonEnvHandoffModel.UnionDesktopLists(withFile, additionalEffectiveBans)
            : withFile;
    }

    private static bool IsDeleteBothErrorCode(string? code) =>
        !string.IsNullOrWhiteSpace(code)
        && code.Contains("delete-both", StringComparison.OrdinalIgnoreCase);

    private static void ZeroSealKey(byte[]? key)
    {
        if (key is { Length: > 0 })
        {
            CryptographicOperations.ZeroMemory(key);
        }
    }

    private void ThrowIfDisposed()
    {
        if (_disposed)
        {
            throw new ObjectDisposedException(nameof(DaemonSettingsWriter));
        }
    }

    public bool IsDisposed => _disposed;

    public void Dispose()
    {
        if (_disposed)
        {
            return;
        }
        _disposed = true;
        // _writeLock is shared across writer instances for the same state directory; do not dispose it here.
    }
}

/// <summary>
/// Post-write follow-up outcome after <see cref="DaemonSettingsWriter.WriteSettingsAsync"/>
/// has already succeeded on disk. Post-write exceptions (daemon stop/start or live push)
/// never downgrade a committed write into a write failure; instead they report
/// <c>DaemonRestarted = false, LivePushed = false</c> so the UI shows restart-needed.
/// </summary>
public sealed record SettingsPostWriteOutcome(
    bool DaemonRestarted,
    bool LivePushed,
    bool PostWriteFailed);

public static class SettingsSavePostActionCoordinator
{
    public static async Task<SettingsPostWriteOutcome> ExecuteAsync(
        bool restartDaemon,
        Func<bool> isDaemonRunning,
        Func<bool> isShuttingDown,
        Func<Task> stopDaemonAsync,
        Func<Task<DaemonStartResult>> startDaemonAsync,
        OperatorDesktopLists? updatedDesktopLists,
        Func<OperatorDesktopLists, CancellationToken, Task<bool>>? sendDesktopListsAsync,
        DesktopListsSyncTracker? syncTracker,
        Action? onSyncStateChanged,
        TimeSpan sendTimeout,
        CancellationToken ct = default)
    {
        try
        {
            if (restartDaemon && isDaemonRunning() && !isShuttingDown())
            {
                await stopDaemonAsync().ConfigureAwait(false);
                if (!isShuttingDown())
                {
                    var started = await startDaemonAsync().ConfigureAwait(false);
                    return new SettingsPostWriteOutcome(
                        DaemonRestarted: started == DaemonStartResult.Started,
                        LivePushed: false,
                        PostWriteFailed: started == DaemonStartResult.Failed);
                }
                return new SettingsPostWriteOutcome(
                    DaemonRestarted: false,
                    LivePushed: false,
                    PostWriteFailed: false);
            }

            if (updatedDesktopLists is not null && sendDesktopListsAsync is not null && !isShuttingDown())
            {
                syncTracker?.MarkOutOfSync(updatedDesktopLists);
                onSyncStateChanged?.Invoke();
                using var sendCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
                sendCts.CancelAfter(sendTimeout);
                var sent = await sendDesktopListsAsync(updatedDesktopLists, sendCts.Token).ConfigureAwait(false);
                if (sent)
                {
                    syncTracker?.MarkSynced(updatedDesktopLists);
                }
                onSyncStateChanged?.Invoke();
                return new SettingsPostWriteOutcome(
                    DaemonRestarted: false,
                    LivePushed: sent,
                    PostWriteFailed: false);
            }

            return new SettingsPostWriteOutcome(
                DaemonRestarted: false,
                LivePushed: false,
                PostWriteFailed: false);
        }
        catch (Exception)
        {
            onSyncStateChanged?.Invoke();
            return new SettingsPostWriteOutcome(
                DaemonRestarted: false,
                LivePushed: false,
                PostWriteFailed: true);
        }
    }
}

/// <summary>
/// Thread-safe, ref-counted holder for <see cref="DaemonSettingsWriter"/> owning a shared
/// cross-instance write <see cref="SemaphoreSlim"/> so retired and newly swapped writers
/// serialize across the full read/compare/seal/replace/rollback critical section.
/// </summary>
public sealed class ManagedSettingsWriterSlot : IDisposable
{
    public SemaphoreSlim SharedWriteLock { get; } = new(1, 1);
    internal sealed class Entry
    {
        public DaemonSettingsWriter Writer { get; }
        public int ActiveLeases;
        public bool Retired;
        public bool Disposed;

        public Entry(DaemonSettingsWriter writer) => Writer = writer;
    }

    public sealed class WriterLease : IDisposable
    {
        private readonly ManagedSettingsWriterSlot _owner;
        private readonly Entry _entry;
        private int _released;

        public DaemonSettingsWriter Writer => _entry.Writer;

        internal WriterLease(ManagedSettingsWriterSlot owner, Entry entry)
        {
            _owner = owner;
            _entry = entry;
        }

        public void Dispose()
        {
            if (Interlocked.Exchange(ref _released, 1) != 0)
            {
                return;
            }
            _owner.ReleaseLease(_entry);
        }
    }

    private readonly object _gate = new();
    private Entry? _current;
    private bool _disposed;

    public bool HasActiveWriter
    {
        get
        {
            lock (_gate)
            {
                return !_disposed && _current is not null;
            }
        }
    }

    public WriterLease? AcquireLease()
    {
        lock (_gate)
        {
            if (_disposed || _current is null)
            {
                return null;
            }
            _current.ActiveLeases++;
            return new WriterLease(this, _current);
        }
    }

    public void Swap(DaemonSettingsWriter? nextWriter)
    {
        Entry? disposeNow = null;
        lock (_gate)
        {
            if (_disposed)
            {
                nextWriter?.Dispose();
                return;
            }
            var previous = _current;
            _current = nextWriter is not null ? new Entry(nextWriter) : null;
            if (previous is not null)
            {
                previous.Retired = true;
                if (previous.ActiveLeases == 0 && !previous.Disposed)
                {
                    previous.Disposed = true;
                    disposeNow = previous;
                }
            }
        }
        disposeNow?.Writer.Dispose();
    }

    private void ReleaseLease(Entry entry)
    {
        var shouldDispose = false;
        lock (_gate)
        {
            entry.ActiveLeases--;
            if (entry.ActiveLeases <= 0 && entry.Retired && !entry.Disposed)
            {
                entry.Disposed = true;
                shouldDispose = true;
            }
        }
        if (shouldDispose)
        {
            entry.Writer.Dispose();
        }
    }

    public void Dispose()
    {
        Entry? disposeNow = null;
        lock (_gate)
        {
            if (_disposed)
            {
                return;
            }
            _disposed = true;
            var previous = _current;
            _current = null;
            if (previous is not null)
            {
                previous.Retired = true;
                if (previous.ActiveLeases == 0 && !previous.Disposed)
                {
                    previous.Disposed = true;
                    disposeNow = previous;
                }
            }
        }
        disposeNow?.Writer.Dispose();
    }
}

/// <summary>
/// Tracks pending <see cref="OperatorDesktopLists"/> updates across pipe disconnects
/// and daemon restarts (RFC 0028 W3b1 Finding #4):
/// - Marks <see cref="DesktopListsOutOfSync"/> true whenever a sealed commit succeeds
///   on disk but live delivery over the operator pipe fails or is disconnected.
/// - Never clears <see cref="DesktopListsOutOfSync"/> until <see cref="IOperatorDesktopListsSender.SendDesktopListsAsync"/>
///   actually completes with <c>true</c>.
/// - Automatically resends the latest pending lists on the next authenticated reconnect.
/// </summary>
public sealed class DesktopListsSyncTracker
{
    private readonly object _gate = new();
    private OperatorDesktopLists? _pending;
    private bool _outOfSync;

    public bool DesktopListsOutOfSync
    {
        get
        {
            lock (_gate)
            {
                return _outOfSync;
            }
        }
    }

    public OperatorDesktopLists? PendingLists
    {
        get
        {
            lock (_gate)
            {
                return _pending;
            }
        }
    }

    public event Action<bool>? OutOfSyncChanged;

    public void MarkOutOfSync(OperatorDesktopLists pendingLists)
    {
        ArgumentNullException.ThrowIfNull(pendingLists);
        lock (_gate)
        {
            _pending = pendingLists;
            _outOfSync = true;
        }
        OutOfSyncChanged?.Invoke(true);
    }

    public void MarkSynced(OperatorDesktopLists deliveredLists)
    {
        var cleared = false;
        lock (_gate)
        {
            if (_pending is null || ReferenceEquals(_pending, deliveredLists))
            {
                _pending = null;
                if (_outOfSync)
                {
                    _outOfSync = false;
                    cleared = true;
                }
            }
        }
        if (cleared)
        {
            OutOfSyncChanged?.Invoke(false);
        }
    }

    public void Clear()
    {
        var cleared = false;
        lock (_gate)
        {
            _pending = null;
            if (_outOfSync)
            {
                _outOfSync = false;
                cleared = true;
            }
        }
        if (cleared)
        {
            OutOfSyncChanged?.Invoke(false);
        }
    }

    public async Task<bool> FlushPendingAsync(
        IOperatorDesktopListsSender? sender,
        Func<CancellationToken, Task<OperatorDesktopLists?>>? resolveFreshLists = null,
        TimeSpan? writeTimeout = null,
        CancellationToken ct = default)
    {
        OperatorDesktopLists? snapshot;
        lock (_gate)
        {
            snapshot = _pending;
        }
        if (snapshot is null)
        {
            return true;
        }
        if (sender is null || !sender.IsReady)
        {
            return false;
        }

        var toSend = snapshot;
        if (resolveFreshLists is not null)
        {
            try
            {
                var fresh = await resolveFreshLists(ct).ConfigureAwait(false);
                if (fresh is null)
                {
                    Clear();
                    return false;
                }
                toSend = fresh;
            }
            catch
            {
                return false;
            }
        }

        var sent = await SendDesktopListsBoundedAsync(sender, toSend, writeTimeout, ct).ConfigureAwait(false);
        if (!sent)
        {
            return false;
        }
        MarkSynced(snapshot);
        return true;
    }

    internal static async Task<bool> SendDesktopListsBoundedAsync(
        IOperatorDesktopListsSender sender,
        OperatorDesktopLists lists,
        TimeSpan? writeTimeout,
        CancellationToken ct)
    {
        var timeout = writeTimeout is { } t && t > TimeSpan.Zero ? t : OperatorPipeServer.DefaultWriteTimeout;
        using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeoutCts.CancelAfter(timeout);
        try
        {
            var sendTask = sender.SendDesktopListsAsync(lists, timeoutCts.Token);
            return await sendTask.WaitAsync(timeout, ct).ConfigureAwait(false);
        }
        catch
        {
            return false;
        }
    }
}

public sealed record AlwaysAllowCoordinationOutcome(
    DesktopAlwaysAllowPersistResult PersistResult,
    bool SentDesktopLists,
    bool RecordedUsage,
    string? ErrorCode = null,
    string? WarningCode = null,
    bool DesktopListsOutOfSync = false,
    OperatorDesktopLists? UpdatedDesktopLists = null,
    bool RolledBackToBackup = false);

/// <summary>
/// Pure-testable RFC 0025 P8 Always Allow persistence &amp; desktop-open gate coordinator
/// shared between <c>HostCoordinator</c> and unit/integration tests (RFC 0028 W3b1 S1/S5/S8):
/// - Commits sealed <c>daemon-settings.json</c> first via <see cref="DaemonSettingsWriter"/>.
/// - Catches ANY exception (including <see cref="InvalidOperationException"/>,
///   <see cref="ArgumentException"/>, <see cref="ObjectDisposedException"/>, and resolver
///   faults) and maps deterministically to <see cref="DesktopAlwaysAllowPersistResult.Failed"/>
///   with a value-free error code so the daemon never hangs without an answer.
/// - Sends <c>desktop-lists</c> via <see cref="IOperatorDesktopListsSender.SendDesktopListsAsync"/>
///   STRICTLY on <see cref="DesktopAlwaysAllowPersistResult.Saved"/> (never on failure).
/// - When <c>Saved</c> succeeds on disk but live pipe send fails, keeps
///   <c>DesktopListsOutOfSync == true</c> and queues the lists in <see cref="DesktopListsSyncTracker"/>
///   for automatic resend on next authenticated reconnect.
/// - Records usage timestamp in <see cref="DesktopUsageStore"/> strictly on <c>Saved</c>.
/// - Evaluates <see cref="DesktopOpenGatePolicy.Evaluate"/> with explicit runtime
///   <see cref="AlwaysAllowOfferRuntimeGate"/> and explicit <c>highReachAlwaysAllowEnabled</c>
///   (never relying on default parameter values).
/// </summary>
public static class AlwaysAllowPersistenceCoordinator
{
    public static DesktopOpenGateDecision EvaluateDesktopOpenGate(
        string canonicalIdentity,
        bool hasAuthenticatedOperatorChannel,
        bool operatorChannelSupportsDesktopPromptV2,
        bool isSealedAlwaysAllow,
        bool isHighReach,
        bool isMigratedOrInheritedEnvAllow,
        bool isEffectivePermabanned,
        bool isSelfApp,
        bool desktopAppsPaneWired,
        SealStoreHealthState sealStoreHealth,
        bool isConfigReadOnly,
        bool highReachAlwaysAllowEnabled)
    {
        var offerEnabled = AlwaysAllowOfferRuntimeGate.Evaluate(
            desktopAppsPaneWired: desktopAppsPaneWired,
            sealStoreHealth: sealStoreHealth,
            isConfigReadOnly: isConfigReadOnly);

        return DesktopOpenGatePolicy.Evaluate(
            canonicalIdentity: canonicalIdentity,
            hasAuthenticatedOperatorChannel: hasAuthenticatedOperatorChannel,
            operatorChannelSupportsDesktopPromptV2: operatorChannelSupportsDesktopPromptV2,
            isSealedAlwaysAllow: isSealedAlwaysAllow,
            isHighReach: isHighReach,
            isMigratedOrInheritedEnvAllow: isMigratedOrInheritedEnvAllow,
            isEffectivePermabanned: isEffectivePermabanned,
            isSelfApp: isSelfApp,
            runtimeAlwaysAllowOfferEnabled: offerEnabled,
            highReachAlwaysAllowEnabled: highReachAlwaysAllowEnabled);
    }

    public static async Task<AlwaysAllowCoordinationOutcome> ExecuteAsync(
        AlwaysAllowPersistGrant? grant,
        string requestId,
        string appIdentity,
        DaemonSettingsWriter? writer,
        IOperatorDesktopListsSender? operatorSender,
        DesktopUsageStore? usageStore,
        IReadOnlyList<string>? effectivePermabanIds = null,
        DesktopListsSyncTracker? syncTracker = null,
        TimeSpan? sendDesktopListsTimeout = null,
        CancellationToken ct = default)
    {
        if (writer is null
            || grant is null
            || string.IsNullOrWhiteSpace(requestId)
            || string.IsNullOrWhiteSpace(appIdentity))
        {
            return new AlwaysAllowCoordinationOutcome(
                DesktopAlwaysAllowPersistResult.Failed,
                SentDesktopLists: false,
                RecordedUsage: false,
                ErrorCode: "persist-unavailable");
        }

        AlwaysAllowPersistWriteResult writeOutcome;
        try
        {
            writeOutcome = await writer
                .PersistAlwaysAllowAsync(
                    grant: grant,
                    requestId: requestId,
                    appIdentity: appIdentity,
                    effectivePermabanIds: effectivePermabanIds,
                    ct: ct)
                .ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            return new AlwaysAllowCoordinationOutcome(
                DesktopAlwaysAllowPersistResult.Failed,
                SentDesktopLists: false,
                RecordedUsage: false,
                ErrorCode: DaemonSettingsWriter.MapExceptionToValueFreeErrorCode(ex));
        }

        if (!writeOutcome.Ok || writeOutcome.Result != DesktopAlwaysAllowPersistResult.Saved)
        {
            var code = writeOutcome.ErrorCode ?? "persist-failed";
            return new AlwaysAllowCoordinationOutcome(
                DesktopAlwaysAllowPersistResult.Failed,
                SentDesktopLists: false,
                RecordedUsage: false,
                ErrorCode: code,
                RolledBackToBackup: string.Equals(code, "post-replace-dacl-rolled-back", StringComparison.Ordinal));
        }

        var sentLists = false;
        var outOfSync = false;
        if (writeOutcome.UpdatedDesktopLists is not null)
        {
            syncTracker?.MarkOutOfSync(writeOutcome.UpdatedDesktopLists);
            if (operatorSender is not null)
            {
                sentLists = await DesktopListsSyncTracker
                    .SendDesktopListsBoundedAsync(operatorSender, writeOutcome.UpdatedDesktopLists, sendDesktopListsTimeout, ct)
                    .ConfigureAwait(false);
            }
            if (sentLists)
            {
                syncTracker?.MarkSynced(writeOutcome.UpdatedDesktopLists);
            }
            else
            {
                outOfSync = true;
            }
        }

        var recordedUsage = false;
        if (usageStore is not null && writeOutcome.AddedEntry is not null)
        {
            try
            {
                var usageOutcome = usageStore.RecordUse(writeOutcome.AddedEntry.Id, forceWrite: true);
                recordedUsage = usageOutcome.Ok;
            }
            catch
            {
                recordedUsage = false;
            }
        }

        return new AlwaysAllowCoordinationOutcome(
            DesktopAlwaysAllowPersistResult.Saved,
            SentDesktopLists: sentLists,
            RecordedUsage: recordedUsage,
            ErrorCode: null,
            WarningCode: writeOutcome.WarningCode,
            DesktopListsOutOfSync: outOfSync,
            UpdatedDesktopLists: writeOutcome.UpdatedDesktopLists);
    }
}
