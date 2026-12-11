#nullable enable

using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using Browxai.Core;

namespace Browxai.Platform.Windows;

public enum SetupRecordReadState
{
    Absent,
    Ok,
    Ignored,
}

public sealed record SetupRecordFileReadOutcome(
    SetupRecordReadState State,
    SetupRecord? Record = null,
    string? IgnoredReason = null,
    string? Detail = null,
    byte[]? RawBytes = null)
{
    public static readonly SetupRecordFileReadOutcome Absent = new(SetupRecordReadState.Absent);
    public static SetupRecordFileReadOutcome Ok(SetupRecord record, byte[] rawBytes) =>
        new(SetupRecordReadState.Ok, record, null, null, rawBytes);
    public static SetupRecordFileReadOutcome Ignored(string reason, string? detail = null, byte[]? rawBytes = null) =>
        new(SetupRecordReadState.Ignored, null, reason, detail, rawBytes);
}

public sealed record SetupRecordFileWriteOutcome(
    bool Ok,
    SetupRecord? Record = null,
    string? BackupPath = null,
    string? ErrorCode = null,
    string? WarningCode = null)
{
    public static SetupRecordFileWriteOutcome Success(SetupRecord record, string? backupPath = null, string? warningCode = null) =>
        new(true, record, backupPath, null, warningCode);
    public static SetupRecordFileWriteOutcome Fail(string errorCode) =>
        new(false, null, null, errorCode, null);
}

/// <summary>
/// Hardened NTFS reader/writer for the shared <c>%APPDATA%\browxai\setup-record.json</c>
/// and app-local <c>%LOCALAPPDATA%\Browxai\wizard-finish-later.json</c> (RFC 0024 section 2.4;
/// RFC 0028 W4).
/// - Resolves <c>%APPDATA%</c> and <c>%LOCALAPPDATA%</c> strictly through Win32
///   <c>SHGetKnownFolderPath</c> (<see cref="WindowsPathResolver"/>), never trusting
///   spoofable environment variables on Windows.
/// - Enforces owner-only <c>O:&lt;sid&gt;D:P(A;;GA;;;&lt;sid&gt;)</c> NTFS ACLs verified
///   with the Win32 <c>EqualSid</c> validators in <see cref="WindowsSecurityPrimitives"/>,
///   rejects reparse points and multi-hardlink files, enforces the 64 KiB cap, and writes
///   UTF-8 without BOM atomically.
/// - Re-reads before merging so CLI drafts and unrelated fields are preserved cleanly.
/// - Fails closed without wiping files that have an unsupported future version, reparse
///   point, foreign owner, hardlink, or size violation.
/// </summary>
public sealed class SetupRecordFileAdapter
{
    public const string FinishLaterFileName = "wizard-finish-later.json";
    public const int MaxFinishLaterBytes = 4096;
    public const int MaxConcurrentWriteAttempts = 3;

    private static readonly ConcurrentDictionary<string, SemaphoreSlim> FileLocks =
        new(StringComparer.OrdinalIgnoreCase);

    private readonly string _recordPath;
    private readonly string _finishLaterPath;
    private readonly IPrivateSettingsFileStore _fileStore;
    private readonly Func<DateTimeOffset> _utcNowProvider;
    private readonly Action<int>? _beforeCompareBeforeWriteHook;

    public string RecordPath => _recordPath;
    public string FinishLaterPath => _finishLaterPath;

    public SetupRecordFileAdapter(
        string? recordPath = null,
        string? finishLaterPath = null,
        IPrivateSettingsFileStore? fileStore = null,
        Func<DateTimeOffset>? utcNowProvider = null)
        : this(recordPath, finishLaterPath, fileStore, utcNowProvider, beforeCompareBeforeWriteHook: null)
    {
    }

    internal SetupRecordFileAdapter(
        string? recordPath,
        string? finishLaterPath,
        IPrivateSettingsFileStore? fileStore,
        Func<DateTimeOffset>? utcNowProvider,
        Action<int>? beforeCompareBeforeWriteHook)
    {
        _recordPath = !string.IsNullOrWhiteSpace(recordPath)
            ? recordPath
            : ResolveDefaultSetupRecordPath();
        _finishLaterPath = !string.IsNullOrWhiteSpace(finishLaterPath)
            ? finishLaterPath
            : ResolveDefaultFinishLaterPath();
        _fileStore = fileStore ?? WindowsPrivateSettingsFileStore.Default;
        _utcNowProvider = utcNowProvider ?? (() => DateTimeOffset.UtcNow);
        _beforeCompareBeforeWriteHook = beforeCompareBeforeWriteHook;
    }

    public static string ResolveDefaultSetupRecordDirectory()
    {
        if (OperatingSystem.IsWindows())
        {
            var roaming = WindowsPathResolver.TryGetKnownFolderCanonicalPath(WindowsPathResolver.FolderIdRoamingAppData);
            if (!string.IsNullOrWhiteSpace(roaming))
            {
                return Path.Combine(roaming, "browxai");
            }
            var profile = WindowsPathResolver.TryGetKnownFolderCanonicalPath(WindowsPathResolver.FolderIdProfile);
            if (!string.IsNullOrWhiteSpace(profile))
            {
                return Path.Combine(profile, "AppData", "Roaming", "browxai");
            }
        }
        var fallbackAppData = Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData);
        return Path.Combine(fallbackAppData, "browxai");
    }

    public static string ResolveDefaultSetupRecordPath() =>
        Path.Combine(ResolveDefaultSetupRecordDirectory(), SetupRecordModel.FileName);

    public static string ResolveDefaultFinishLaterPath()
    {
        var stateDir = OperatingSystem.IsWindows()
            ? WindowsPathResolver.GetCanonicalLocalAppDataBrowxaiDir()
            : Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Browxai");
        return Path.Combine(stateDir, FinishLaterFileName);
    }

    public SetupRecordFileReadOutcome ReadCurrent()
    {
        var read = _fileStore.ReadBounded(_recordPath, SetupRecordModel.MaxBytes);
        if (!read.Ok)
        {
            return SetupRecordFileReadOutcome.Ignored(read.ErrorCode ?? "file-read-failed");
        }
        if (!read.Exists)
        {
            return SetupRecordFileReadOutcome.Absent;
        }
        var bytes = read.Bytes ?? [];
        var check = SetupRecordModel.Parse(bytes);
        return check.Kind switch
        {
            SetupRecordCheckKind.Ok => SetupRecordFileReadOutcome.Ok(check.Record!, bytes),
            SetupRecordCheckKind.Malformed => SetupRecordFileReadOutcome.Ignored("malformed", check.Detail, bytes),
            SetupRecordCheckKind.Invalid => SetupRecordFileReadOutcome.Ignored("invalid", check.Detail, bytes),
            SetupRecordCheckKind.UnsupportedVersion => SetupRecordFileReadOutcome.Ignored("unsupported-version", check.Detail, bytes),
            _ => SetupRecordFileReadOutcome.Ignored("invalid", check.Detail, bytes),
        };
    }

    /// <summary>
    /// Re-read <see cref="RecordPath"/> under a per-file lock, merge <paramref name="update"/>
    /// via <see cref="SetupRecordModel.Merge"/>, and write atomically with owner-only
    /// <c>O:&lt;sid&gt;D:P</c> NTFS ACLs. Refuses to overwrite unsupported future versions
    /// or files failing security checks (reparse point, foreign owner, hardlink, oversize).
    /// </summary>
    public async Task<SetupRecordFileWriteOutcome> MergeAndWriteAsync(
        SetupRecordUpdate update,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(update);
        if (!SetupRecordModel.IsValidSetupStamp(update.At))
        {
            return SetupRecordFileWriteOutcome.Fail("invalid-timestamp");
        }

        var fileLock = GetFileLock(_recordPath);
        await fileLock.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            for (var attempt = 0; attempt < MaxConcurrentWriteAttempts; attempt++)
            {
                ct.ThrowIfCancellationRequested();

                var currentRead = ReadCurrent();
                var beforeExisted = currentRead.State != SetupRecordReadState.Absent;
                var beforeHash = beforeExisted ? ComputeSha256Hex(currentRead.RawBytes ?? []) : null;

                SetupRecord? baseRecord = null;
                string? backupPath = null;

                switch (currentRead.State)
                {
                    case SetupRecordReadState.Absent:
                        baseRecord = null;
                        break;
                    case SetupRecordReadState.Ok:
                        baseRecord = currentRead.Record;
                        break;
                    case SetupRecordReadState.Ignored:
                        if (currentRead.IgnoredReason is "malformed" or "invalid")
                        {
                            // Corrupt or schema-invalid record: preserve a private backup before replacing.
                            baseRecord = null;
                            backupPath = BuildBackupPath(_recordPath);
                        }
                        else
                        {
                            // Fail closed: never overwrite unsupported future versions, reparse points,
                            // foreign owners, hardlinks, or oversized files.
                            return SetupRecordFileWriteOutcome.Fail(currentRead.IgnoredReason ?? "record-refused");
                        }
                        break;
                }

                var merged = SetupRecordModel.Merge(baseRecord, update);
                var encoded = SetupRecordModel.Encode(merged);
                if (encoded.Length > SetupRecordModel.MaxBytes)
                {
                    return SetupRecordFileWriteOutcome.Fail("record-too-large");
                }
                var verify = SetupRecordModel.Parse(encoded);
                if (!verify.IsOk)
                {
                    return SetupRecordFileWriteOutcome.Fail("record-encode-invalid");
                }

                // Cross-process compare-before-write: re-read existing bytes SHA-256 right before
                // atomic replace so concurrent CLI edits are never silently overwritten.
                _beforeCompareBeforeWriteHook?.Invoke(attempt);
                var preWriteRead = _fileStore.ReadBounded(_recordPath, SetupRecordModel.MaxBytes);
                if (!preWriteRead.Ok)
                {
                    return SetupRecordFileWriteOutcome.Fail(preWriteRead.ErrorCode ?? "file-read-failed");
                }
                var preWriteHash = preWriteRead.Exists ? ComputeSha256Hex(preWriteRead.Bytes ?? []) : null;
                if (preWriteRead.Exists != beforeExisted
                    || !string.Equals(preWriteHash, beforeHash, StringComparison.Ordinal))
                {
                    if (attempt + 1 < MaxConcurrentWriteAttempts)
                    {
                        continue;
                    }
                    return SetupRecordFileWriteOutcome.Fail("file-changed-concurrently");
                }

                PrivateFileWriteResult writeResult;
                try
                {
                    writeResult = _fileStore.WriteAtomicWithBackup(_recordPath, backupPath, encoded);
                }
                catch (ConcurrentFileCreateException)
                {
                    if (attempt + 1 < MaxConcurrentWriteAttempts)
                    {
                        continue;
                    }
                    return SetupRecordFileWriteOutcome.Fail("file-changed-concurrently");
                }
                catch (UnauthorizedAccessException)
                {
                    return SetupRecordFileWriteOutcome.Fail("file-acl-or-reparse-refused");
                }
                catch (IOException)
                {
                    return SetupRecordFileWriteOutcome.Fail("file-write-failed");
                }
                catch
                {
                    return SetupRecordFileWriteOutcome.Fail("file-write-failed");
                }

                if (writeResult.Kind == PostReplaceDaclOutcomeKind.RolledBackToBackup)
                {
                    return SetupRecordFileWriteOutcome.Fail(writeResult.WarningCode ?? "post-replace-dacl-rolled-back");
                }

                if (backupPath is not null)
                {
                    PruneOldBackups();
                }

                return SetupRecordFileWriteOutcome.Success(merged, backupPath, writeResult.WarningCode);
            }

            return SetupRecordFileWriteOutcome.Fail("file-changed-concurrently");
        }
        finally
        {
            fileLock.Release();
        }
    }

    /// <summary>
    /// Read the app-local "Finish later" flag from <c>%LOCALAPPDATA%\Browxai\wizard-finish-later.json</c>.
    /// Returns false when absent or unreadable so launch auto-open fails cleanly to the wizard check.
    /// </summary>
    public bool ReadFinishLaterFlag()
    {
        var read = _fileStore.ReadBounded(_finishLaterPath, MaxFinishLaterBytes);
        if (!read.Ok || !read.Exists || read.Bytes is null || read.Bytes.Length == 0)
        {
            return false;
        }
        using var doc = StrictJson.ParseStrict(read.Bytes, maxDepth: 8);
        if (doc is null || doc.RootElement.ValueKind != JsonValueKind.Object)
        {
            return false;
        }
        if (!doc.RootElement.TryGetProperty("version", out var vEl)
            || !StrictJson.TryGetSafeInt64(vEl, out var version)
            || version != 1)
        {
            return false;
        }
        return doc.RootElement.TryGetProperty("finishedLater", out var flEl)
            && flEl.ValueKind == JsonValueKind.True;
    }

    public async Task<bool> WriteFinishLaterFlagAsync(bool finishedLater, CancellationToken ct = default)
    {
        var fileLock = GetFileLock(_finishLaterPath);
        await fileLock.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            var payload = Encoding.UTF8.GetBytes(
                $"{{\n  \"version\": 1,\n  \"finishedLater\": {(finishedLater ? "true" : "false")}\n}}\n");
            var outcome = _fileStore.WriteAtomicWithBackup(_finishLaterPath, backupPath: null, payload);
            return outcome.Kind != PostReplaceDaclOutcomeKind.RolledBackToBackup;
        }
        catch
        {
            return false;
        }
        finally
        {
            fileLock.Release();
        }
    }

    private string BuildBackupPath(string targetPath)
    {
        var parent = Path.GetDirectoryName(targetPath)!;
        var fileName = Path.GetFileName(targetPath);
        var stamp = _utcNowProvider().ToUniversalTime().ToString("yyyyMMdd'T'HHmmssfff'Z'", CultureInfo.InvariantCulture);
        return Path.Combine(parent, BackupRetentionPolicy.BuildBackupFileName(fileName, stamp));
    }

    private void PruneOldBackups()
    {
        var parent = Path.GetDirectoryName(_recordPath);
        if (string.IsNullOrWhiteSpace(parent) || !Directory.Exists(parent))
        {
            return;
        }
        if (OperatingSystem.IsWindows() && !WindowsSecurityPrimitives.VerifyDirectoryChainNoReparse(parent))
        {
            return;
        }
        var targetName = Path.GetFileName(_recordPath);
        try
        {
            var siblings = Directory.EnumerateFiles(parent)
                .Select(Path.GetFileName)
                .Where(n => !string.IsNullOrEmpty(n))
                .Cast<string>()
                .ToList();
            var toPrune = BackupRetentionPolicy.SelectBackupsToPrune(siblings, targetName, SetupRecordModel.BackupsKept);
            foreach (var name in toPrune)
            {
                if (name.IndexOfAny(['\\', '/']) >= 0) continue;
                var full = Path.Combine(parent, name);
                if (OperatingSystem.IsWindows())
                {
                    var sid = WindowsSecurityPrimitives.GetCurrentUserSid();
                    WindowsSecurityPrimitives.TryDeleteOwnedNonReparseFile(full, sid);
                }
                else
                {
                    var fi = new FileInfo(full);
                    if (fi.Exists && fi.LinkTarget is null && (fi.Attributes & FileAttributes.ReparsePoint) == 0)
                    {
                        fi.Delete();
                    }
                }
            }
        }
        catch
        {
            // Best-effort backup pruning.
        }
    }

    private static string ComputeSha256Hex(byte[] bytes) =>
        Convert.ToHexStringLower(SHA256.HashData(bytes));

    private static SemaphoreSlim GetFileLock(string filePath)
    {
        var key = Path.GetFullPath(filePath).TrimEnd('\\', '/');
        return FileLocks.GetOrAdd(key, static _ => new SemaphoreSlim(1, 1));
    }
}
