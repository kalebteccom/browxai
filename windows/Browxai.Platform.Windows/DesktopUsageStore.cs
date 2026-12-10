#nullable enable

using System;
using System.IO;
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
/// </summary>
public sealed class DesktopUsageStore
{
    private readonly string _stateDirectory;
    private readonly IPrivateSettingsFileStore _fileStore;
    private readonly WindowsRuntimeSelfIdentity? _windowsSelf;
    private readonly Func<DateTimeOffset> _utcNowProvider;
    private readonly DesktopUsageWriteCoalescer _coalescer;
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
    /// writes atomically immediately; when false, coalesces writes per app identity
    /// using <see cref="DesktopUsageWriteCoalescer"/>.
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
            var existingRead = ReadCore();
            if (!existingRead.Ok && IsSecurityReadFailure(existingRead.ErrorCode))
            {
                return DesktopUsageWriteOutcome.Failure(existingRead.ErrorCode ?? "file-read-failed");
            }

            var baseUsage = existingRead.Ok ? existingRead.Usage : DesktopAppUsage.Empty;
            if (!forceWrite)
            {
                if (!_coalescer.RecordAndShouldFlush(appIdentity, timestamp))
                {
                    var inMem = DesktopUsageModel.RecordUse(
                        baseUsage,
                        appIdentity,
                        timestamp,
                        DoctorFindingPlatform.Windows,
                        _windowsSelf);
                    return inMem is not null
                        ? DesktopUsageWriteOutcome.Success(inMem, flushed: false)
                        : DesktopUsageWriteOutcome.Failure("invalid-entry", baseUsage);
                }
            }
            else
            {
                _ = _coalescer.RecordAndShouldFlush(appIdentity, timestamp);
            }

            var updated = DesktopUsageModel.RecordUse(
                baseUsage,
                appIdentity,
                timestamp,
                DoctorFindingPlatform.Windows,
                _windowsSelf);
            if (updated is null)
            {
                return DesktopUsageWriteOutcome.Failure("invalid-entry", baseUsage);
            }

            var encoded = DesktopUsageModel.Encode(updated, DoctorFindingPlatform.Windows, _windowsSelf);
            if (encoded is null)
            {
                return DesktopUsageWriteOutcome.Failure("usage-encode-failed", baseUsage);
            }

            try
            {
                _fileStore.WriteAtomicWithBackup(FilePath, backupPath: null, encoded);
                return DesktopUsageWriteOutcome.Success(updated, flushed: true);
            }
            catch (UnauthorizedAccessException)
            {
                return DesktopUsageWriteOutcome.Failure("file-acl-or-reparse-refused", baseUsage);
            }
            catch (IOException)
            {
                return DesktopUsageWriteOutcome.Failure("file-replace-failed", baseUsage);
            }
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
        || string.Equals(errorCode, "file-owner-mismatch", StringComparison.Ordinal)
        || string.Equals(errorCode, "not-a-regular-file", StringComparison.Ordinal)
        || string.Equals(errorCode, "file-acl-read-failed", StringComparison.Ordinal)
        || string.Equals(errorCode, "invalid-user-sid", StringComparison.Ordinal);
}
