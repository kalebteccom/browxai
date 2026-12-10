#nullable enable

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using Browxai.Core;

namespace Browxai.Platform.Windows;

public sealed record HelperCommandExecutionResult(
    int ExitCode,
    string Stdout,
    string Stderr,
    bool TimedOut = false);

/// <summary>
/// Injectable process-runner seam for invoking the staged digest-pinned
/// <c>browxai-desktop-helper.exe</c> with a single fixed subcommand and JSON stdin.
/// </summary>
public interface IHelperSealProcessRunner
{
    Task<HelperCommandExecutionResult> RunFixedCommandAsync(
        string stagedHelperPath,
        string fixedSubcommand,
        string stdinJson,
        IReadOnlyDictionary<string, string> scrubbedEnv,
        TimeSpan timeout,
        CancellationToken ct = default);
}

public sealed record HelperSealReadOutcome(
    SealKeyStoreRead StoreRead,
    SealKeyStrength? Strength,
    bool MustRotateKey,
    IReadOnlyList<string> VerifiedPermaban,
    IReadOnlyList<string> UnverifiedPermaban,
    IReadOnlyList<string> MirroredPermaban,
    string? ErrorCode);

public sealed record HelperSealMutateOutcome(
    bool Ok,
    byte[]? KeyBytes = null,
    ulong? Generation = null,
    SealKeyStrength? Strength = null,
    string? KeyCheckValue = null,
    IReadOnlyList<string>? LastGoodPermaban = null,
    IReadOnlyList<string>? Warnings = null,
    string? ErrorCode = null);

public sealed record HelperSealStatusOutcome(
    bool Ok,
    bool TpmAvailable,
    string TpmProbeState,
    SealKeyStrength? Strength,
    bool StorePresent,
    ulong? Generation,
    IReadOnlyList<string> MirroredPermaban,
    string? ErrorCode);

/// <summary>
/// Fail-closed C# client for the digest-pinned <c>browxai-desktop-helper.exe</c>
/// narrow fixed seal command surface (<c>seal-read</c>, <c>seal-write</c>,
/// <c>seal-rotate</c>, <c>seal-status</c>; RFC 0028 section 4.3, S7).
///
/// Security invariants:
/// - Zero path or key-name arguments are ever passed to the helper binary.
/// - Scrubbed child environment strips <c>NODE_OPTIONS</c> and <c>BROWX_*</c> overrides.
/// - Any non-zero exit code, timeout, oversized stdout (&gt; 64 KiB), or malformed
///   JSON fails closed without silently regenerating keys or leaking key material.
/// </summary>
public sealed class HelperSealClient
{
    public const int WireVersion = 1;
    public const int MaxStdoutBytes = 64 * 1024;
    public static readonly TimeSpan DefaultTimeout = TimeSpan.FromSeconds(10);

    private static readonly HashSet<string> AllowedSubcommands = new(StringComparer.Ordinal)
    {
        "seal-read",
        "seal-write",
        "seal-rotate",
        "seal-status",
    };

    private readonly string _stagedHelperPath;
    private readonly IHelperSealProcessRunner _runner;
    private readonly IReadOnlyDictionary<string, string> _inheritedEnv;
    private readonly TimeSpan _timeout;

    public HelperSealClient(
        StagedHelperBinary stagedHelper,
        IHelperSealProcessRunner? runner = null,
        IReadOnlyDictionary<string, string>? inheritedEnv = null,
        TimeSpan? timeout = null)
    {
        ArgumentNullException.ThrowIfNull(stagedHelper);
        _stagedHelperPath = stagedHelper.StagedExecutablePath;
        _runner = runner ?? DefaultHelperSealProcessRunner.Instance;
        _inheritedEnv = inheritedEnv ?? SnapshotProcessEnvironment();
        _timeout = timeout ?? DefaultTimeout;
    }

    internal HelperSealClient(
        string stagedHelperPath,
        IHelperSealProcessRunner runner,
        IReadOnlyDictionary<string, string>? inheritedEnv = null,
        TimeSpan? timeout = null)
    {
        _stagedHelperPath = stagedHelperPath;
        _runner = runner;
        _inheritedEnv = inheritedEnv ?? new Dictionary<string, string>(StringComparer.Ordinal);
        _timeout = timeout ?? DefaultTimeout;
    }

    public async Task<HelperSealReadOutcome> ReadSealAsync(CancellationToken ct = default)
    {
        var exec = await InvokeFixedAsync("seal-read", "{\"version\":1}", ct).ConfigureAwait(false);
        if (exec.TimedOut)
        {
            return FailClosedRead("helper-seal-timeout");
        }
        if (string.IsNullOrWhiteSpace(exec.Stdout) || Encoding.UTF8.GetByteCount(exec.Stdout) > MaxStdoutBytes)
        {
            return FailClosedRead("helper-seal-malformed-response");
        }

        using var doc = StrictJson.ParseStrict(Encoding.UTF8.GetBytes(exec.Stdout));
        if (doc is null || doc.RootElement.ValueKind != JsonValueKind.Object)
        {
            return FailClosedRead("helper-seal-malformed-response");
        }

        var root = doc.RootElement;
        if (!ValidateCommonHeader(root, "seal-read"))
        {
            return FailClosedRead("helper-seal-malformed-response");
        }

        var mirrored = ReadStringArray(root, "mirroredPermaban");
        var verified = ReadStringArray(root, "verifiedPermaban");
        var unverified = ReadStringArray(root, "unverifiedPermaban");
        var errorCode = ReadOptionalString(root, "errorCode");
        var strength = SealKeyStrengthExtensions.Parse(ReadOptionalString(root, "strength"));
        var status = ReadOptionalString(root, "status");

        if (exec.ExitCode != 0)
        {
            return new HelperSealReadOutcome(
                StoreRead: SealKeyStoreRead.Unreadable(errorCode ?? "helper-seal-exit-nonzero"),
                Strength: strength,
                MustRotateKey: false,
                VerifiedPermaban: verified,
                UnverifiedPermaban: unverified,
                MirroredPermaban: mirrored,
                ErrorCode: errorCode ?? "helper-seal-exit-nonzero");
        }

        switch (status)
        {
            case "missing":
                return new HelperSealReadOutcome(
                    StoreRead: SealKeyStoreRead.Missing,
                    Strength: null,
                    MustRotateKey: false,
                    VerifiedPermaban: verified,
                    UnverifiedPermaban: unverified,
                    MirroredPermaban: mirrored,
                    ErrorCode: null);

            case "pre-seeded-refused":
                return new HelperSealReadOutcome(
                    StoreRead: SealKeyStoreRead.Unreadable(errorCode ?? "pre-seeded-key-store"),
                    Strength: strength,
                    MustRotateKey: true,
                    VerifiedPermaban: verified,
                    UnverifiedPermaban: unverified,
                    MirroredPermaban: mirrored,
                    ErrorCode: errorCode ?? "pre-seeded-key-store");

            case "active":
            {
                var keyB64 = ReadOptionalString(root, "keyBase64");
                var keyBytes = keyB64 is not null
                    ? StrictJson.DecodeStrictBase64(keyB64, DesktopSealModel.SealKeyBytes)
                    : null;
                if (keyBytes is null
                    || !root.TryGetProperty("generation", out var genEl)
                    || !StrictJson.TryGetSafeInt64(genEl, out var genLong)
                    || genLong < 1
                    || strength is null)
                {
                    if (keyBytes is not null)
                    {
                        CryptographicOperations.ZeroMemory(keyBytes);
                    }
                    return new HelperSealReadOutcome(
                        StoreRead: SealKeyStoreRead.Unreadable("helper-seal-malformed-response"),
                        Strength: null,
                        MustRotateKey: false,
                        VerifiedPermaban: verified,
                        UnverifiedPermaban: unverified,
                        MirroredPermaban: mirrored,
                        ErrorCode: "helper-seal-malformed-response");
                }

                var record = new SealKeyStoreRecord(
                    Key: keyBytes,
                    Generation: (ulong)genLong,
                    LastGoodPermaban: mirrored,
                    Strength: strength.Value);
                return new HelperSealReadOutcome(
                    StoreRead: SealKeyStoreRead.Present(record),
                    Strength: strength,
                    MustRotateKey: false,
                    VerifiedPermaban: verified,
                    UnverifiedPermaban: unverified,
                    MirroredPermaban: mirrored,
                    ErrorCode: null);
            }

            default:
                return new HelperSealReadOutcome(
                    StoreRead: SealKeyStoreRead.Unreadable(errorCode ?? "helper-seal-failed"),
                    Strength: strength,
                    MustRotateKey: false,
                    VerifiedPermaban: verified,
                    UnverifiedPermaban: unverified,
                    MirroredPermaban: mirrored,
                    ErrorCode: errorCode ?? "helper-seal-failed");
        }
    }

    public Task<HelperSealMutateOutcome> WriteSealAsync(
        IReadOnlyList<string> lastGoodPermaban,
        string userPresence = "best-effort",
        CancellationToken ct = default) =>
        MutateSealAsync("seal-write", lastGoodPermaban, userPresence, ct);

    public Task<HelperSealMutateOutcome> RotateSealAsync(
        IReadOnlyList<string> lastGoodPermaban,
        string userPresence = "best-effort",
        CancellationToken ct = default) =>
        MutateSealAsync("seal-rotate", lastGoodPermaban, userPresence, ct);

    public async Task<HelperSealStatusOutcome> GetStatusAsync(CancellationToken ct = default)
    {
        var exec = await InvokeFixedAsync("seal-status", "{\"version\":1}", ct).ConfigureAwait(false);
        if (exec.TimedOut || string.IsNullOrWhiteSpace(exec.Stdout) || Encoding.UTF8.GetByteCount(exec.Stdout) > MaxStdoutBytes)
        {
            return new HelperSealStatusOutcome(
                Ok: false,
                TpmAvailable: false,
                TpmProbeState: "transient-error",
                Strength: null,
                StorePresent: false,
                Generation: null,
                MirroredPermaban: [],
                ErrorCode: exec.TimedOut ? "helper-seal-timeout" : "helper-seal-malformed-response");
        }

        using var doc = StrictJson.ParseStrict(Encoding.UTF8.GetBytes(exec.Stdout));
        if (doc is null || doc.RootElement.ValueKind != JsonValueKind.Object || !ValidateCommonHeader(doc.RootElement, "seal-status"))
        {
            return new HelperSealStatusOutcome(false, false, "transient-error", null, false, null, [], "helper-seal-malformed-response");
        }

        var root = doc.RootElement;
        var ok = exec.ExitCode == 0 && root.TryGetProperty("ok", out var okEl) && okEl.ValueKind == JsonValueKind.True;
        var tpmAvail = root.TryGetProperty("tpmAvailable", out var taEl) && taEl.ValueKind == JsonValueKind.True;
        var probeState = ReadOptionalString(root, "tpmProbeState") ?? "transient-error";
        var strength = SealKeyStrengthExtensions.Parse(ReadOptionalString(root, "strength"));
        var storePresent = root.TryGetProperty("storePresent", out var spEl) && spEl.ValueKind == JsonValueKind.True;
        ulong? gen = null;
        if (root.TryGetProperty("generation", out var genEl) && StrictJson.TryGetSafeInt64(genEl, out var g) && g >= 1)
        {
            gen = (ulong)g;
        }
        var mirrored = ReadStringArray(root, "mirroredPermaban");
        var err = ReadOptionalString(root, "errorCode");
        return new HelperSealStatusOutcome(ok, tpmAvail, probeState, strength, storePresent, gen, mirrored, ok ? null : (err ?? "helper-seal-status-failed"));
    }

    private async Task<HelperSealMutateOutcome> MutateSealAsync(
        string command,
        IReadOnlyList<string> lastGoodPermaban,
        string userPresence,
        CancellationToken ct)
    {
        if (userPresence is not ("required" or "best-effort" or "none"))
        {
            return new HelperSealMutateOutcome(false, ErrorCode: "invalid-user-presence");
        }

        var payload = JsonSerializer.Serialize(new
        {
            version = WireVersion,
            lastGoodPermaban,
            userPresence,
        });

        var exec = await InvokeFixedAsync(command, payload, ct).ConfigureAwait(false);
        if (exec.TimedOut)
        {
            return new HelperSealMutateOutcome(false, ErrorCode: "helper-seal-timeout");
        }
        if (string.IsNullOrWhiteSpace(exec.Stdout) || Encoding.UTF8.GetByteCount(exec.Stdout) > MaxStdoutBytes)
        {
            return new HelperSealMutateOutcome(false, ErrorCode: "helper-seal-malformed-response");
        }

        using var doc = StrictJson.ParseStrict(Encoding.UTF8.GetBytes(exec.Stdout));
        if (doc is null || doc.RootElement.ValueKind != JsonValueKind.Object || !ValidateCommonHeader(doc.RootElement, command))
        {
            return new HelperSealMutateOutcome(false, ErrorCode: "helper-seal-malformed-response");
        }

        var root = doc.RootElement;
        var ok = exec.ExitCode == 0 && root.TryGetProperty("ok", out var okEl) && okEl.ValueKind == JsonValueKind.True;
        if (!ok)
        {
            return new HelperSealMutateOutcome(
                false,
                ErrorCode: ReadOptionalString(root, "errorCode") ?? "helper-seal-write-failed");
        }

        var keyB64 = ReadOptionalString(root, "keyBase64");
        var keyBytes = keyB64 is not null
            ? StrictJson.DecodeStrictBase64(keyB64, DesktopSealModel.SealKeyBytes)
            : null;
        var strength = SealKeyStrengthExtensions.Parse(ReadOptionalString(root, "strength"));
        if (keyBytes is null
            || strength is null
            || !root.TryGetProperty("generation", out var genEl)
            || !StrictJson.TryGetSafeInt64(genEl, out var genLong)
            || genLong < 1)
        {
            if (keyBytes is not null)
            {
                CryptographicOperations.ZeroMemory(keyBytes);
            }
            return new HelperSealMutateOutcome(false, ErrorCode: "helper-seal-malformed-response");
        }

        return new HelperSealMutateOutcome(
            Ok: true,
            KeyBytes: keyBytes,
            Generation: (ulong)genLong,
            Strength: strength,
            KeyCheckValue: ReadOptionalString(root, "keyCheckValue"),
            LastGoodPermaban: ReadStringArray(root, "lastGoodPermaban"),
            Warnings: ReadStringArray(root, "warnings"),
            ErrorCode: null);
    }

    private Task<HelperCommandExecutionResult> InvokeFixedAsync(string subcommand, string stdinJson, CancellationToken ct)
    {
        if (!AllowedSubcommands.Contains(subcommand))
        {
            throw new ArgumentException("Disallowed helper seal subcommand.", nameof(subcommand));
        }
        // Scrub child environment strictly: keep only minimal Windows system variables, zero BROWX_* or NODE_OPTIONS.
        var scrubbedEnv = DaemonEnvHandoffModel.ScrubWindowsChildEnv(_inheritedEnv);
        return _runner.RunFixedCommandAsync(_stagedHelperPath, subcommand, stdinJson, scrubbedEnv, _timeout, ct);
    }

    private static bool ValidateCommonHeader(JsonElement root, string expectedCommand) =>
        root.TryGetProperty("version", out var vEl)
        && StrictJson.TryGetSafeInt64(vEl, out var v)
        && v == WireVersion
        && root.TryGetProperty("command", out var cmdEl)
        && cmdEl.ValueKind == JsonValueKind.String
        && string.Equals(cmdEl.GetString(), expectedCommand, StringComparison.Ordinal);

    private static string? ReadOptionalString(JsonElement obj, string name) =>
        obj.TryGetProperty(name, out var el) && el.ValueKind == JsonValueKind.String ? el.GetString() : null;

    private static List<string> ReadStringArray(JsonElement obj, string name)
    {
        var list = new List<string>();
        if (!obj.TryGetProperty(name, out var el) || el.ValueKind != JsonValueKind.Array)
        {
            return list;
        }
        foreach (var item in el.EnumerateArray())
        {
            if (item.ValueKind == JsonValueKind.String && item.GetString() is { } s)
            {
                list.Add(s);
            }
        }
        return list;
    }

    private static HelperSealReadOutcome FailClosedRead(string code) =>
        new(
            StoreRead: SealKeyStoreRead.Unreadable(code),
            Strength: null,
            MustRotateKey: false,
            VerifiedPermaban: [],
            UnverifiedPermaban: [],
            MirroredPermaban: [],
            ErrorCode: code);

    private static Dictionary<string, string> SnapshotProcessEnvironment()
    {
        var env = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (System.Collections.DictionaryEntry entry in Environment.GetEnvironmentVariables())
        {
            if (entry.Key is string k && entry.Value is string v)
            {
                env[k] = v;
            }
        }
        return env;
    }
}

public sealed class DefaultHelperSealProcessRunner : IHelperSealProcessRunner
{
    public static readonly DefaultHelperSealProcessRunner Instance = new();

    public async Task<HelperCommandExecutionResult> RunFixedCommandAsync(
        string stagedHelperPath,
        string fixedSubcommand,
        string stdinJson,
        IReadOnlyDictionary<string, string> scrubbedEnv,
        TimeSpan timeout,
        CancellationToken ct = default)
    {
        var psi = new ProcessStartInfo
        {
            FileName = stagedHelperPath,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            StandardInputEncoding = new UTF8Encoding(encoderShouldEmitUTF8Identifier: false),
            StandardOutputEncoding = Encoding.UTF8,
            StandardErrorEncoding = Encoding.UTF8,
        };
        // Narrow fixed single-subcommand invocation: zero path or key-name arguments!
        psi.ArgumentList.Add(fixedSubcommand);
        psi.Environment.Clear();
        foreach (var (k, v) in scrubbedEnv)
        {
            psi.Environment[k] = v;
        }

        using var proc = Process.Start(psi)
            ?? throw new InvalidOperationException("Failed to start staged helper binary.");

        using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeoutCts.CancelAfter(timeout);

        try
        {
            await proc.StandardInput.WriteAsync(stdinJson.AsMemory(), timeoutCts.Token).ConfigureAwait(false);
            await proc.StandardInput.FlushAsync(timeoutCts.Token).ConfigureAwait(false);
            proc.StandardInput.Close();

            var stdoutTask = ReadBoundedTextAsync(proc.StandardOutput, HelperSealClient.MaxStdoutBytes + 1, timeoutCts.Token);
            var stderrTask = ReadBoundedTextAsync(proc.StandardError, 8 * 1024, timeoutCts.Token);

            await proc.WaitForExitAsync(timeoutCts.Token).ConfigureAwait(false);
            var stdout = await stdoutTask.ConfigureAwait(false);
            var stderr = await stderrTask.ConfigureAwait(false);
            return new HelperCommandExecutionResult(proc.ExitCode, stdout, stderr, TimedOut: false);
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            try
            {
                proc.Kill(entireProcessTree: true);
            }
            catch
            {
                // Ignore if already exited.
            }
            return new HelperCommandExecutionResult(-1, string.Empty, "helper-timeout", TimedOut: true);
        }
    }

    private static async Task<string> ReadBoundedTextAsync(StreamReader reader, int maxChars, CancellationToken ct)
    {
        var sb = new StringBuilder();
        var buf = new char[1024];
        while (sb.Length < maxChars)
        {
            var toRead = Math.Min(buf.Length, maxChars - sb.Length);
            var n = await reader.ReadAsync(buf.AsMemory(0, toRead), ct).ConfigureAwait(false);
            if (n == 0)
            {
                break;
            }
            sb.Append(buf, 0, n);
        }
        return sb.ToString();
    }
}
