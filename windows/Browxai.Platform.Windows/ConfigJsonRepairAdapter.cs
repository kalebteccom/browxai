#nullable enable

using System;
using System.Collections.Generic;
using System.IO;
using System.Threading;
using System.Threading.Tasks;
using Browxai.Core;

namespace Browxai.Platform.Windows;

public sealed record ConfigJsonReadOutcome(
    bool Ok,
    bool FileExists,
    byte[]? RawBytes = null,
    SavedCapabilityLists? Lists = null,
    ConfigShapeError? ShapeError = null,
    string? ErrorCode = null)
{
    public static ConfigJsonReadOutcome Absent() => new(true, false);

    public static ConfigJsonReadOutcome Present(byte[] rawBytes, SavedCapabilityLists lists) =>
        new(true, true, rawBytes, lists);

    public static ConfigJsonReadOutcome Malformed(byte[] rawBytes, ConfigShapeError shapeError) =>
        new(false, true, rawBytes, null, shapeError, "malformed");

    public static ConfigJsonReadOutcome Failure(bool exists, string errorCode) =>
        new(false, exists, null, null, null, errorCode);
}

public sealed record ConfigJsonRepairWriteResult(
    bool Ok,
    CapabilityRepairPlan? Plan = null,
    byte[]? WrittenBytes = null,
    string? ErrorCode = null,
    string? Detail = null,
    ConfigShapeError? ShapeError = null,
    string? WarningCode = null)
{
    public static ConfigJsonRepairWriteResult Success(CapabilityRepairPlan plan, string? warningCode = null) =>
        new(true, plan, plan.Bytes, null, null, null, warningCode);

    public static ConfigJsonRepairWriteResult Fail(
        string errorCode,
        string? detail = null,
        ConfigShapeError? shapeError = null) =>
        new(false, null, null, errorCode, detail, shapeError);
}

public sealed record ConfigJsonStoreOnlyWriteResult(
    bool Ok,
    StoreOnlyKeyEditPlan? Plan = null,
    byte[]? WrittenBytes = null,
    string? ErrorCode = null,
    string? Detail = null,
    string? WarningCode = null)
{
    public static ConfigJsonStoreOnlyWriteResult Success(StoreOnlyKeyEditPlan plan, string? warningCode = null) =>
        new(true, plan, plan.Bytes, null, null, warningCode);

    public static ConfigJsonStoreOnlyWriteResult Fail(string errorCode, string? detail = null) =>
        new(false, null, null, errorCode, detail);
}

/// <summary>
/// Hardened NTFS reader/writer for <c>config.json</c> backed by <see cref="ConfigJsonRepairModel"/>
/// (RFC 0020 W1-W16, RFC 0023 H5, RFC 0028 W3b3 S6/S8/S13):
/// - Independently enforces H5 (<c>BROWX_CONFIG_READONLY</c> -&gt; <c>config-readonly</c>) before touching disk.
/// - Refuses <c>FILE_ATTRIBUTE_REPARSE_POINT</c> across parent directory chain and target file via open handle
///   (<c>FILE_FLAG_OPEN_REPARSE_POINT</c>), verifies owner SID == current user SID via Win32 <c>EqualSid</c>,
///   and caps reads at 8 MiB (<see cref="ConfigJsonRepairModel.MaxConfigJsonBytes"/>).
/// - Serializes writes under a per-directory lock with compare-before-write TOCTOU verification
///   (<c>file-changed-concurrently</c>).
/// - Atomically commits via <c>FlushFileBuffers</c> + <c>ReplaceFileW</c> (<c>MoveFileExW</c> on initial
///   creation) with same-directory <c>.bak</c> carrying <c>O:&lt;sid&gt;D:P</c> DACL and deterministic rollback
///   on post-replace DACL failure.
/// </summary>
public sealed class ConfigJsonRepairAdapter
{
    public const string DefaultFileName = "config.json";
    public const string DefaultBackupSuffix = ".bak";

    private static readonly WindowsPrivateSettingsFileStore DefaultNonStrictParentStore =
        new(ownerSidProvider: null, afterReplaceBeforePostDaclHook: null, rollbackOverride: null, requireParentDpDacl: false);

    private readonly string _configPath;
    private readonly string _backupPath;
    private readonly Func<bool> _isConfigReadOnlyProvider;
    private readonly IPrivateSettingsFileStore _fileStore;
    private readonly SemaphoreSlim _writeLock;
    private readonly Action? _beforeToctouReReadHook;

    public string ConfigPath => _configPath;
    public string BackupPath => _backupPath;

    public ConfigJsonRepairAdapter(
        string configPath,
        Func<bool> isConfigReadOnlyProvider,
        IPrivateSettingsFileStore? fileStore = null,
        Action? beforeToctouReReadHook = null,
        SemaphoreSlim? sharedWriteLock = null)
    {
        if (string.IsNullOrWhiteSpace(configPath))
        {
            throw new ArgumentException("Config path must not be empty.", nameof(configPath));
        }
        ArgumentNullException.ThrowIfNull(isConfigReadOnlyProvider);
        var parent = Path.GetDirectoryName(configPath);
        if (string.IsNullOrEmpty(parent))
        {
            throw new ArgumentException("Config path must include a parent directory.", nameof(configPath));
        }

        _configPath = configPath;
        _backupPath = configPath + DefaultBackupSuffix;
        _isConfigReadOnlyProvider = isConfigReadOnlyProvider;
        _fileStore = fileStore ?? DefaultNonStrictParentStore;
        _beforeToctouReReadHook = beforeToctouReReadHook;
        _writeLock = sharedWriteLock ?? DaemonSettingsWriter.GetSharedWriteLock(parent);
    }

    /// <summary>
    /// Resolve the canonical default user <c>config.json</c> path
    /// (<c>&lt;FOLDERID_Profile&gt;\.browxai\config.json</c>) via <c>SHGetKnownFolderPath</c>
    /// on Windows (never trusting the spoofable <c>USERPROFILE</c> environment variable).
    /// </summary>
    public static string? ResolveDefaultUserConfigPath()
    {
        var profile = OperatingSystem.IsWindows()
            ? WindowsPathResolver.TryGetKnownFolderCanonicalPath(WindowsPathResolver.FolderIdProfile)
            : Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        if (string.IsNullOrWhiteSpace(profile))
        {
            return null;
        }
        return Path.Combine(profile.TrimEnd('\\', '/'), ".browxai", DefaultFileName);
    }

    public ConfigJsonReadOutcome ReadCurrent()
    {
        var read = _fileStore.ReadBounded(_configPath, ConfigJsonRepairModel.MaxConfigJsonBytes);
        if (!read.Ok)
        {
            return ConfigJsonReadOutcome.Failure(read.Exists, read.ErrorCode ?? "file-read-failed");
        }
        if (!read.Exists || read.Bytes is null)
        {
            return ConfigJsonReadOutcome.Absent();
        }
        var parsed = ConfigJsonRepairModel.ParseSavedConfig(read.Bytes);
        if (!parsed.IsSuccess || parsed.Lists is null)
        {
            return ConfigJsonReadOutcome.Malformed(read.Bytes, parsed.Error ?? ConfigShapeError.InvalidJson);
        }
        return ConfigJsonReadOutcome.Present(read.Bytes, parsed.Lists);
    }

    /// <summary>
    /// Surgically repair <c>user.capabilities</c> (<see cref="CapabilityRepairMode.AddMissing"/> or
    /// <see cref="CapabilityRepairMode.RemoveList"/>) with H5 read-only enforcement, reparse/owner checks,
    /// compare-before-write TOCTOU verification, RFC 0020 §9.1 host-side <see cref="OwnerAuthProof"/>
    /// enforcement when unmasking any <c>HumanGate</c> capability, and atomic <c>D:P</c> NTFS replace + <c>.bak</c>.
    /// </summary>
    public async Task<ConfigJsonRepairWriteResult> RepairCapabilitiesAsync(
        byte[]? expectedBeforeBytes,
        IReadOnlyList<string> ceiling,
        CapabilityRepairMode mode,
        CancellationToken ct = default,
        OwnerAuthProof? ownerAuthProof = null)
    {
        ArgumentNullException.ThrowIfNull(ceiling);

        // H5 hard-line lock enforced independently before lock acquisition or disk access.
        if (_isConfigReadOnlyProvider())
        {
            return ConfigJsonRepairWriteResult.Fail("config-readonly");
        }

        await _writeLock.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            if (_isConfigReadOnlyProvider())
            {
                return ConfigJsonRepairWriteResult.Fail("config-readonly");
            }

            _beforeToctouReReadHook?.Invoke();
            var diskRead = _fileStore.ReadBounded(_configPath, ConfigJsonRepairModel.MaxConfigJsonBytes);
            if (!diskRead.Ok)
            {
                return ConfigJsonRepairWriteResult.Fail(diskRead.ErrorCode ?? "file-read-failed");
            }

            var currentDiskBytes = diskRead.Exists ? diskRead.Bytes : null;
            if (!DaemonSettingsWriteModel.CompareBeforeWriteBytesEqual(expectedBeforeBytes, currentDiskBytes))
            {
                return ConfigJsonRepairWriteResult.Fail("file-changed-concurrently");
            }
            if (currentDiskBytes is null)
            {
                return ConfigJsonRepairWriteResult.Fail("nothing-to-repair");
            }

            var planned = ConfigJsonRepairModel.PlanCapabilityRepair(
                currentDiskBytes,
                ceiling,
                mode,
                configReadonly: false);
            if (!planned.IsSuccess || planned.Plan is null)
            {
                var refusal = planned.Refusal ?? CapabilityRepairRefusal.EditFailed;
                return ConfigJsonRepairWriteResult.Fail(refusal.Code, refusal.Detail, refusal.ShapeError);
            }

            // RFC 0020 §9.1 host-side proof enforcement: compute whether this repair unmasks any
            // HumanGate capability directly from the real on-disk config.json + ceiling, and
            // atomically consume the bound OwnerAuthProof BEFORE committing any bytes to disk.
            var parsedDisk = ConfigJsonRepairModel.ParseSavedConfig(currentDiskBytes);
            if (!parsedDisk.IsSuccess || parsedDisk.Lists is null)
            {
                return ConfigJsonRepairWriteResult.Fail("malformed", parsedDisk.Error?.Location, parsedDisk.Error);
            }
            var unmasked = ConfigJsonRepairModel.ComputeUnmaskedCapabilities(parsedDisk.Lists.User, ceiling);
            var unmaskedHumanGates = ConfigJsonRepairModel.ComputeUnmaskedHumanGateCapabilities(parsedDisk.Lists.User, ceiling);
            if (unmaskedHumanGates.Count > 0)
            {
                var expectedDigest = ConfigJsonRepairModel.ComputeCapabilityRepairDigest(_configPath, mode, unmasked);
                if (ownerAuthProof is null || !ownerAuthProof.Consume(expectedDigest))
                {
                    return ConfigJsonRepairWriteResult.Fail("owner-auth-required");
                }
            }

            var (ok, errorCode, warningCode) = CommitAtomicBytes(planned.Plan.Bytes);
            if (!ok)
            {
                return ConfigJsonRepairWriteResult.Fail(errorCode ?? "file-replace-failed");
            }

            return ConfigJsonRepairWriteResult.Success(planned.Plan, warningCode);
        }
        finally
        {
            _writeLock.Release();
        }
    }

    /// <summary>
    /// Update or remove one of the three store-only operational keys
    /// (<c>browser.actionTimeoutMs</c>, <c>browser.defaultDevice</c>, <c>browser.defaultViewport</c>)
    /// in <c>config.json</c> under H5 read-only enforcement, reparse/owner verification, TOCTOU check,
    /// and atomic <c>D:P</c> NTFS replace + <c>.bak</c>.
    /// </summary>
    public async Task<ConfigJsonStoreOnlyWriteResult> WriteStoreOnlyOperationalKeyAsync(
        byte[]? expectedBeforeBytes,
        StoreOnlyOperationalKey key,
        SettingValue? newValue,
        CancellationToken ct = default)
    {
        // H5 hard-line lock enforced independently before lock acquisition or disk access.
        if (_isConfigReadOnlyProvider())
        {
            return ConfigJsonStoreOnlyWriteResult.Fail("config-readonly");
        }

        await _writeLock.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            if (_isConfigReadOnlyProvider())
            {
                return ConfigJsonStoreOnlyWriteResult.Fail("config-readonly");
            }

            _beforeToctouReReadHook?.Invoke();
            var diskRead = _fileStore.ReadBounded(_configPath, ConfigJsonRepairModel.MaxConfigJsonBytes);
            if (!diskRead.Ok)
            {
                return ConfigJsonStoreOnlyWriteResult.Fail(diskRead.ErrorCode ?? "file-read-failed");
            }

            var currentDiskBytes = diskRead.Exists ? diskRead.Bytes : null;
            var planned = ConfigJsonRepairModel.PlanStoreOnlyOperationalKeyEdit(
                expectedBeforeBytes,
                currentDiskBytes,
                key,
                newValue,
                configReadonly: false);
            if (!planned.IsSuccess || planned.Plan is null)
            {
                return ConfigJsonStoreOnlyWriteResult.Fail(
                    planned.ErrorCode ?? "edit-failed",
                    planned.Detail);
            }

            var (ok, errorCode, warningCode) = CommitAtomicBytes(planned.Plan.Bytes);
            if (!ok)
            {
                return ConfigJsonStoreOnlyWriteResult.Fail(errorCode ?? "file-replace-failed");
            }

            return ConfigJsonStoreOnlyWriteResult.Success(planned.Plan, warningCode);
        }
        finally
        {
            _writeLock.Release();
        }
    }

    private (bool Ok, string? ErrorCode, string? WarningCode) CommitAtomicBytes(byte[] bytes)
    {
        PrivateFileWriteResult writeOutcome;
        try
        {
            writeOutcome = _fileStore.WriteAtomicWithBackup(_configPath, _backupPath, bytes);
        }
        catch (ConcurrentFileCreateException)
        {
            return (false, "file-changed-concurrently", null);
        }
        catch (UnauthorizedAccessException ex)
        {
            var code = string.Equals(ex.Message, "hardlink-refused", StringComparison.Ordinal)
                ? "hardlink-refused"
                : "file-acl-or-reparse-refused";
            return (false, code, null);
        }
        catch (IOException)
        {
            return (false, "file-replace-failed", null);
        }
        catch (ArgumentException)
        {
            return (false, "invalid-config-path", null);
        }
        catch
        {
            return (false, "file-replace-failed", null);
        }

        if (writeOutcome.Kind == PostReplaceDaclOutcomeKind.RolledBackToBackup)
        {
            return (false, writeOutcome.WarningCode ?? "post-replace-dacl-rolled-back", null);
        }

        return (true, null, writeOutcome.WarningCode);
    }
}
