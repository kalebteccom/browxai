#nullable enable

using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using Browxai.Core;

namespace Browxai.Platform.Windows;

public sealed record DesktopUsageReadOutcome(
    bool Ok,
    DesktopAppUsage Usage,
    string? ErrorCode = null)
{
    public static DesktopUsageReadOutcome Success(DesktopAppUsage usage) => new(true, usage, null);
    public static DesktopUsageReadOutcome Failure(string errorCode) => new(false, DesktopAppUsage.Empty, errorCode);
}

public sealed record DesktopUsageWriteOutcome(
    bool Ok,
    bool FlushedToDisk,
    DesktopAppUsage Usage,
    string? ErrorCode = null)
{
    public static DesktopUsageWriteOutcome Success(DesktopAppUsage usage, bool flushed) =>
        new(true, flushed, usage, null);

    public static DesktopUsageWriteOutcome Failure(string errorCode, DesktopAppUsage? usage = null) =>
        new(false, false, usage ?? DesktopAppUsage.Empty, errorCode);
}

/// <summary>
/// Hardened <c>D:P</c> owner-only reader/writer for
/// <c>%LOCALAPPDATA%\Browxai\desktop-app-usage.json</c> backed by <see cref="DesktopUsageModel"/>
/// (RFC 0025 §§3.1/3.5/8, RFC 0028 W3b1 S9/S13):
/// - Stores ONLY canonical desktop app identities mapped to UTC ISO-8601 timestamps
///   (zero window titles, zero secrets, zero policy state).
/// - Enforces the 256-entry and 64 KiB caps strictly.
/// - Refuses reparse points across directory chain and target, verifies owner SID, and
///   commits atomically with an owner-only <c>O:&lt;sid&gt;D:P(A;;GA;;;&lt;sid&gt;)</c> NTFS DACL.
/// - Merges all pending coalesced in-memory updates over disk state (taking the newer
///   timestamp per canonical identity) before flushing so rapid multi-app updates are
///   never lost when re-reading from disk.
/// </summary>
public sealed class DesktopUsageStore
{
    private readonly string _stateDirectory;
    private readonly IPrivateSettingsFileStore _fileStore;
    private readonly WindowsRuntimeSelfIdentity? _windowsSelf;
    private readonly Func<DateTimeOffset> _utcNowProvider;
    private readonly DesktopUsageWriteCoalescer _coalescer;
    private readonly Dictionary<string, DateTimeOffset> _pendingUpdates = new(StringComparer.Ordinal);
    private readonly object _gate = new();

    public string StateDirectory => _stateDirectory;
    public string FilePath => Path.Combine(_stateDirectory, DesktopUsageModel.FileName);

    public DesktopUsageStore(
        string stateDirectory,
        IPrivateSettingsFileStore? fileStore = null,
        WindowsRuntimeSelfIdentity? windowsSelf = null,
        Func<DateTimeOffset>? utcNowProvider = null,
        TimeSpan? coalesceInterval = null)
    {
        if (string.IsNullOrWhiteSpace(stateDirectory))
        {
            throw new ArgumentException("State directory must not be empty.", nameof(stateDirectory));
        }
        _stateDirectory = stateDirectory;
        _fileStore = fileStore ?? WindowsPrivateSettingsFileStore.Default;
        _windowsSelf = windowsSelf;
        _utcNowProvider = utcNowProvider ?? (() => DateTimeOffset.UtcNow);
        _coalescer = new DesktopUsageWriteCoalescer(
            initial: DesktopAppUsage.Empty,
            minInterval: coalesceInterval,
            platform: DoctorFindingPlatform.Windows,
            windowsSelf: windowsSelf);
    }

    public DesktopUsageReadOutcome Read()
    {
        lock (_gate)
        {
            return ReadCore();
        }
    }

    /// <summary>
    /// Record a last-used UTC timestamp for <paramref name="appIdentity"/>. When
    /// <paramref name="forceWrite"/> is true (used after P8 Always Allow persistence),
    /// merges all pending coalesced entries over disk state and flushes atomically;
    /// when false, coalesces writes per app identity via <see cref="DesktopUsageWriteCoalescer"/>
    /// while retaining every pending update in memory until the next flush.
    /// </summary>
    public DesktopUsageWriteOutcome RecordUse(
        string appIdentity,
        DateTimeOffset? utcNow = null,
        bool forceWrite = true)
    {
        if (string.IsNullOrWhiteSpace(appIdentity))
        {
            return DesktopUsageWriteOutcome.Failure("invalid-entry");
        }

        lock (_gate)
        {
            var timestamp = utcNow ?? _utcNowProvider();
            var singleCheck = DesktopUsageModel.RecordUse(
                DesktopAppUsage.Empty,
                appIdentity,
                timestamp,
                DoctorFindingPlatform.Windows,
                _windowsSelf);
            if (singleCheck is null || singleCheck.Apps.Count != 1)
            {
                return DesktopUsageWriteOutcome.Failure("invalid-entry");
            }
            var canonicalKey = singleCheck.Apps.Keys.First();

            var existingRead = ReadCore();
            if (!existingRead.Ok && IsSecurityReadFailure(existingRead.ErrorCode))
            {
                return DesktopUsageWriteOutcome.Failure(existingRead.ErrorCode ?? "file-read-failed");
            }

            // Retain this update in _pendingUpdates (taking newer timestamp per canonical identity).
            RecordPendingUpdate(canonicalKey, timestamp);

            var baseUsage = existingRead.Ok ? existingRead.Usage : DesktopAppUsage.Empty;
            var shouldFlush = _coalescer.RecordAndShouldFlush(appIdentity, timestamp);
            var merged = MergePendingOverBase(baseUsage);
            if (merged is null)
            {
                // Quarantine/clear poisoned pending state so subsequent RecordUse calls recover cleanly.
                _pendingUpdates.Clear();
                return DesktopUsageWriteOutcome.Failure("invalid-entry", baseUsage);
            }

            if (!forceWrite && !shouldFlush)
            {
                return DesktopUsageWriteOutcome.Success(merged, flushed: false);
            }

            var encoded = DesktopUsageModel.Encode(merged, DoctorFindingPlatform.Windows, _windowsSelf);
            if (encoded is null)
            {
                _pendingUpdates.Clear();
                return DesktopUsageWriteOutcome.Failure("usage-encode-failed", baseUsage);
            }

            try
            {
                var writeResult = _fileStore.WriteAtomicWithBackup(FilePath, backupPath: null, encoded);
                if (writeResult.Kind == PostReplaceDaclOutcomeKind.RolledBackToBackup)
                {
                    return DesktopUsageWriteOutcome.Failure(
                        writeResult.WarningCode ?? "post-replace-dacl-rolled-back",
                        baseUsage);
                }
                _pendingUpdates.Clear();
                return DesktopUsageWriteOutcome.Success(merged, flushed: true);
            }
            catch (UnauthorizedAccessException)
            {
                return DesktopUsageWriteOutcome.Failure("file-acl-or-reparse-refused", baseUsage);
            }
            catch (IOException)
            {
                return DesktopUsageWriteOutcome.Failure("file-replace-failed", baseUsage);
            }
            catch
            {
                return DesktopUsageWriteOutcome.Failure("file-replace-failed", baseUsage);
            }
        }
    }

    private void RecordPendingUpdate(string canonicalKey, DateTimeOffset timestamp)
    {
        if (!_pendingUpdates.TryGetValue(canonicalKey, out var existing) || timestamp > existing)
        {
            _pendingUpdates[canonicalKey] = timestamp;
        }
        if (_pendingUpdates.Count > DesktopUsageModel.MaxEntries)
        {
            var oldestKeys = _pendingUpdates
                .OrderBy(kv => kv.Value)
                .ThenBy(kv => kv.Key, StringComparer.Ordinal)
                .Take(_pendingUpdates.Count - DesktopUsageModel.MaxEntries)
                .Select(kv => kv.Key)
                .ToList();
            foreach (var k in oldestKeys)
            {
                _pendingUpdates.Remove(k);
            }
        }
    }

    private DesktopAppUsage? MergePendingOverBase(DesktopAppUsage diskUsage)
    {
        var merged = diskUsage;
        foreach (var (key, pendingTs) in _pendingUpdates.OrderBy(kv => kv.Value).ThenBy(kv => kv.Key, StringComparer.Ordinal))
        {
            var pendingIso = DesktopIdentity.FormatDesktopTimestamp(pendingTs);
            if (merged.Apps.TryGetValue(key, out var diskIso)
                && string.CompareOrdinal(diskIso, pendingIso) >= 0)
            {
                continue;
            }
            var next = DesktopUsageModel.RecordUse(
                merged,
                key,
                pendingTs,
                DoctorFindingPlatform.Windows,
                _windowsSelf);
            if (next is null)
            {
                return null;
            }
            merged = next;
        }
        return merged;
    }

    internal void InjectPendingForTest(string rawKey, DateTimeOffset timestamp)
    {
        lock (_gate)
        {
            _pendingUpdates[rawKey] = timestamp;
        }
    }

    private DesktopUsageReadOutcome ReadCore()
    {
        var read = _fileStore.ReadBounded(FilePath, DesktopUsageModel.MaxBytes);
        if (!read.Ok)
        {
            return DesktopUsageReadOutcome.Failure(read.ErrorCode ?? "file-read-failed");
        }
        if (!read.Exists || read.Bytes is null || read.Bytes.Length == 0)
        {
            return DesktopUsageReadOutcome.Success(DesktopAppUsage.Empty);
        }
        var parsed = DesktopUsageModel.Parse(read.Bytes, DoctorFindingPlatform.Windows, _windowsSelf);
        if (!parsed.IsSuccess || parsed.Usage is null)
        {
            return DesktopUsageReadOutcome.Failure(parsed.Error?.Code() ?? "invalid-json");
        }
        return DesktopUsageReadOutcome.Success(parsed.Usage);
    }

    private static bool IsSecurityReadFailure(string? errorCode) =>
        string.Equals(errorCode, "reparse-point-refused", StringComparison.Ordinal)
        || string.Equals(errorCode, "hardlink-refused", StringComparison.Ordinal)
        || string.Equals(errorCode, "file-owner-mismatch", StringComparison.Ordinal)
        || string.Equals(errorCode, "not-a-regular-file", StringComparison.Ordinal)
        || string.Equals(errorCode, "file-acl-read-failed", StringComparison.Ordinal)
        || string.Equals(errorCode, "invalid-user-sid", StringComparison.Ordinal);
}
