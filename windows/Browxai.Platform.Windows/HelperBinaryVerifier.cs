#nullable enable

using System;
using System.IO;
using System.Linq;
using System.Security.Cryptography;
using System.Text;

namespace Browxai.Platform.Windows;

/// <summary>
/// Canonical SHA-256 digest + exact byte-length pin for <c>browxai-desktop-helper.exe</c>
/// matching <c>WindowsPipeHelperPin</c> in <c>src/util/windows-pipe-client.ts</c>
/// (RFC 0028 sections 5.1, 5.2; S7, S13).
/// </summary>
public sealed record HelperBinaryPin(string Sha256Hex, long ByteLength)
{
    public bool IsValid =>
        ByteLength > 0
        && Sha256Hex.Length == 64
        && Sha256Hex.All(c => (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'));
}

public sealed class StagedHelperBinary : IDisposable
{
    private readonly object _streamGate = new();
    private readonly FileStream _heldReadStream;
    private readonly Action _cleanup;
    private bool _disposed;

    public string StagedExecutablePath { get; }
    public string StagingDirectory { get; }
    public HelperBinaryPin VerifiedPin { get; }

    internal StagedHelperBinary(
        string stagedExecutablePath,
        string stagingDirectory,
        HelperBinaryPin verifiedPin,
        FileStream heldReadStream,
        Action cleanup)
    {
        StagedExecutablePath = stagedExecutablePath;
        StagingDirectory = stagingDirectory;
        VerifiedPin = verifiedPin;
        _heldReadStream = heldReadStream;
        _cleanup = cleanup;
    }

    /// <summary>
    /// Re-verify exact byte length and SHA-256 digest directly through the held
    /// <see cref="FileShare.Read"/> stream handle (without reopening by path) before spawning.
    /// </summary>
    public bool VerifyHeldStreamMatchesPin()
    {
        lock (_streamGate)
        {
            if (_disposed)
            {
                return false;
            }
            try
            {
                if (_heldReadStream.Length != VerifiedPin.ByteLength)
                {
                    return false;
                }
                _heldReadStream.Seek(0, SeekOrigin.Begin);
                var hash = SHA256.HashData(_heldReadStream);
                return HelperBinaryVerifier.DigestMatches(Convert.ToHexStringLower(hash), VerifiedPin.Sha256Hex);
            }
            catch
            {
                return false;
            }
        }
    }

    public void Dispose()
    {
        lock (_streamGate)
        {
            if (_disposed)
            {
                return;
            }
            _disposed = true;
            try
            {
                _heldReadStream.Dispose();
            }
            catch
            {
                // Best-effort handle close before staging dir removal.
            }
        }
        try
        {
            _cleanup();
        }
        catch
        {
            // Best-effort staging directory removal.
        }
    }
}

public sealed record HelperVerificationResult(
    bool Ok,
    StagedHelperBinary? Staged = null,
    string? ErrorCode = null)
{
    public static HelperVerificationResult Success(StagedHelperBinary staged) => new(true, staged, null);
    public static HelperVerificationResult Failure(string errorCode) => new(false, null, errorCode);
}

/// <summary>
/// Digest-pinned verifier and private stager for <c>browxai-desktop-helper.exe</c>
/// (RFC 0028 sections 5.1, 5.2; S7, S13).
///
/// Security invariants and boundaries:
/// - Never accepts a null or malformed pin (fails closed).
/// - Never reads environment variables to choose the helper binary path.
/// - Rejects any reparse point or symlink along the source binary and its ancestor chain.
/// - Verifies exact byte length and constant-time SHA-256 against <see cref="HelperBinaryPin"/>,
///   stages into a private owner-only (<c>O:&lt;sid&gt;D:P(A;;GA;;;&lt;sid&gt;)</c> on Windows)
///   per-run directory, keeps the staged file open with <see cref="FileShare.Read"/> to block
///   same-user in-place overwrites and deletion while held, and re-hashes through that open
///   handle before every spawn.
/// - Honest boundary: holding <see cref="FileShare.Read"/> blocks in-place overwrites while held,
///   but on unpackaged installs (without MSIX package-identity isolation) a malicious same-user
///   process shares the user's SID and ACL boundary and remains outside the same-user OS isolation
///   model.
/// </summary>
public static class HelperBinaryVerifier
{
    public const string HelperExecutableFileName = "browxai-desktop-helper.exe";

    /// <summary>
    /// Compute canonical lowercase SHA-256 hex digest of <paramref name="bytes"/>.
    /// </summary>
    public static string ComputeSha256Hex(ReadOnlySpan<byte> bytes) =>
        Convert.ToHexStringLower(SHA256.HashData(bytes));

    /// <summary>
    /// Constant-time comparison of an actual 64-char lowercase SHA-256 hex digest
    /// against <paramref name="expectedHex"/>.
    /// </summary>
    public static bool DigestMatches(string actualHex, string expectedHex)
    {
        if (actualHex.Length != 64 || expectedHex.Length != 64)
        {
            return false;
        }
        var a = Encoding.UTF8.GetBytes(actualHex.ToLowerInvariant());
        var b = Encoding.UTF8.GetBytes(expectedHex.ToLowerInvariant());
        return CryptographicOperations.FixedTimeEquals(a, b);
    }

    /// <summary>
    /// Verify <paramref name="sourceBinaryPath"/> against <paramref name="expectedPin"/>
    /// without staging (pure check used by callers and unit tests).
    /// </summary>
    public static bool VerifyOnDisk(
        string sourceBinaryPath,
        HelperBinaryPin? expectedPin,
        IWindowsPathResolver? pathResolver = null)
    {
        if (expectedPin is null || !expectedPin.IsValid || string.IsNullOrWhiteSpace(sourceBinaryPath))
        {
            return false;
        }

        if (OperatingSystem.IsWindows())
        {
            var resolver = pathResolver ?? WindowsPathResolver.Default;
            var resolved = resolver.ResolveStrictNoReparsePath(sourceBinaryPath, ancestorCheckDepth: 32);
            if (!resolved.Ok)
            {
                return false;
            }
        }
        else if (HasSymlinkInChainCrossPlatform(sourceBinaryPath, depthLimit: 32))
        {
            return false;
        }

        try
        {
            var info = new FileInfo(sourceBinaryPath);
            if (!info.Exists || info.LinkTarget is not null || info.Length != expectedPin.ByteLength)
            {
                return false;
            }
            var data = File.ReadAllBytes(sourceBinaryPath);
            if (data.LongLength != expectedPin.ByteLength)
            {
                return false;
            }
            return DigestMatches(ComputeSha256Hex(data), expectedPin.Sha256Hex);
        }
        catch
        {
            return false;
        }
    }

    /// <summary>
    /// Verify <paramref name="sourceBinaryPath"/> against <paramref name="expectedPin"/>,
    /// reject reparse points, stage into a fresh private owner-only directory under
    /// <paramref name="stagingRootDirectory"/>, and re-verify the staged copy's exact byte
    /// length and SHA-256 in constant time before returning the staged executable.
    /// </summary>
    public static HelperVerificationResult VerifyAndStage(
        string sourceBinaryPath,
        HelperBinaryPin? expectedPin,
        string? stagingRootDirectory = null,
        IWindowsPathResolver? pathResolver = null)
    {
        if (expectedPin is null || !expectedPin.IsValid)
        {
            return HelperVerificationResult.Failure("helper-pin-missing");
        }
        if (string.IsNullOrWhiteSpace(sourceBinaryPath))
        {
            return HelperVerificationResult.Failure("helper-path-empty");
        }

        if (OperatingSystem.IsWindows())
        {
            var resolver = pathResolver ?? WindowsPathResolver.Default;
            var resolved = resolver.ResolveStrictNoReparsePath(sourceBinaryPath, ancestorCheckDepth: 32);
            if (!resolved.Ok)
            {
                return HelperVerificationResult.Failure("helper-reparse-point-refused");
            }
        }
        else if (HasSymlinkInChainCrossPlatform(sourceBinaryPath, depthLimit: 32))
        {
            return HelperVerificationResult.Failure("helper-reparse-point-refused");
        }

        byte[] sourceBytes;
        try
        {
            var info = new FileInfo(sourceBinaryPath);
            if (!info.Exists || info.LinkTarget is not null)
            {
                return HelperVerificationResult.Failure("helper-not-regular-file");
            }
            if (info.Length != expectedPin.ByteLength)
            {
                return HelperVerificationResult.Failure("helper-length-mismatch");
            }
            sourceBytes = File.ReadAllBytes(sourceBinaryPath);
        }
        catch
        {
            return HelperVerificationResult.Failure("helper-unreadable");
        }

        if (sourceBytes.LongLength != expectedPin.ByteLength)
        {
            return HelperVerificationResult.Failure("helper-length-mismatch");
        }
        if (!DigestMatches(ComputeSha256Hex(sourceBytes), expectedPin.Sha256Hex))
        {
            return HelperVerificationResult.Failure("helper-digest-mismatch");
        }

        var root = string.IsNullOrWhiteSpace(stagingRootDirectory)
            ? (OperatingSystem.IsWindows()
                ? WindowsPathResolver.GetLongPathOrOriginalWin32(Path.GetTempPath())
                : Path.GetTempPath())
            : stagingRootDirectory;
        var stageDir = Path.Combine(root, $"browxai-helper-stage-{Guid.NewGuid():N}");
        var stagedPath = Path.Combine(stageDir, HelperExecutableFileName);

        try
        {
            if (OperatingSystem.IsWindows())
            {
                var sid = WindowsSecurityPrimitives.GetCurrentUserSid();
                WindowsSecurityPrimitives.CreatePrivateDirectory(stageDir, sid);
                WindowsSecurityPrimitives.WritePrivateFileAtomic(stagedPath, sourceBytes, sid);
            }
            else
            {
                Directory.CreateDirectory(stageDir);
                if (!OperatingSystem.IsWindows())
                {
                    File.SetUnixFileMode(stageDir, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
                }
                File.WriteAllBytes(stagedPath, sourceBytes);
                if (!OperatingSystem.IsWindows())
                {
                    File.SetUnixFileMode(stagedPath, UnixFileMode.UserRead | UnixFileMode.UserExecute);
                }
            }

            // Open and retain a FileShare.Read handle to block same-user in-place overwrites
            // while held, and re-hash directly through this open handle before returning.
            var heldStream = new FileStream(stagedPath, FileMode.Open, FileAccess.Read, FileShare.Read);
            try
            {
                if (heldStream.Length != expectedPin.ByteLength)
                {
                    heldStream.Dispose();
                    TryDeleteDirectory(stageDir);
                    return HelperVerificationResult.Failure("helper-staged-digest-mismatch");
                }
                heldStream.Seek(0, SeekOrigin.Begin);
                var stagedHash = Convert.ToHexStringLower(SHA256.HashData(heldStream));
                if (!DigestMatches(stagedHash, expectedPin.Sha256Hex))
                {
                    heldStream.Dispose();
                    TryDeleteDirectory(stageDir);
                    return HelperVerificationResult.Failure("helper-staged-digest-mismatch");
                }
            }
            catch
            {
                heldStream.Dispose();
                throw;
            }

            var staged = new StagedHelperBinary(
                stagedPath,
                stageDir,
                expectedPin,
                heldStream,
                () => TryDeleteDirectory(stageDir));
            return HelperVerificationResult.Success(staged);
        }
        catch
        {
            TryDeleteDirectory(stageDir);
            return HelperVerificationResult.Failure("helper-staging-failed");
        }
    }

    private static bool HasSymlinkInChainCrossPlatform(string filePath, int depthLimit)
    {
        var current = Path.GetFullPath(filePath);
        for (var depth = 0; depth < depthLimit && !string.IsNullOrEmpty(current); depth++)
        {
            try
            {
                FileSystemInfo fsi = depth == 0 ? new FileInfo(current) : new DirectoryInfo(current);
                if (!fsi.Exists || fsi.LinkTarget is not null || (fsi.Attributes & FileAttributes.ReparsePoint) != 0)
                {
                    return true;
                }
            }
            catch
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

    private static void TryDeleteDirectory(string dir)
    {
        try
        {
            if (Directory.Exists(dir))
            {
                Directory.Delete(dir, recursive: true);
            }
        }
        catch
        {
            // Best-effort cleanup.
        }
    }
}
