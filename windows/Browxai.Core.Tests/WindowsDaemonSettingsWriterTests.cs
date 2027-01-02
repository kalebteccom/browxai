#nullable enable

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Linq;
using System.Runtime.Versioning;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using Browxai.Core;
using Browxai.Platform.Windows;
using Xunit;

namespace Browxai.Core.Tests;

/// <summary>
/// Explicit conditional xUnit fact for live Windows NTFS/Win32 kernel tests so non-Windows
/// runners report explicit skips instead of silent early-return passes (RFC 0028 W3b1).
/// </summary>
internal sealed class WindowsOnlyFactAttribute : FactAttribute
{
    public WindowsOnlyFactAttribute()
    {
        if (!OperatingSystem.IsWindows())
        {
            Skip = "Requires Windows NTFS and Win32 kernel security APIs.";
        }
    }
}

/// <summary>
/// Unit and live Windows NTFS integration tests for RFC 0028 Slice W3b1:
/// <see cref="DaemonSettingsWriter"/>, <see cref="DesktopUsageStore"/>,
/// <see cref="AlwaysAllowPersistenceCoordinator"/>, <see cref="ManagedSettingsWriterSlot"/>,
/// <see cref="DesktopListsSyncTracker"/>, and
/// <see cref="OperatorPipeServer.SendDesktopListsAsync"/> (S1, S5, S6, S7, S8, S9, S13).
/// </summary>
public sealed class WindowsDaemonSettingsWriterTests
{
    private const string SampleAppA = @"path:C:\Tools\Editor\editor.exe";
    private const string SampleAppB = @"path:C:\Tools\Notes\notes.exe";
    private const string SampleBanA = @"path:C:\Tools\Banned\blocked.exe";
    private const string SampleBanB = @"path:C:\Tools\Banned\extra-ban.exe";
    private const string SampleUnverifiedBan = @"path:C:\Tools\Tampered\unverified-ban.exe";
    private const string SampleTamperedAllow = @"path:C:\Tools\Tampered\sneaky.exe";
    private const string SampleHighReachApp = @"path:C:\Tools\Shell\wt.exe";
    private const string PipeTestToken = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    private sealed class StubOwnerAuthenticator : IOwnerAuthenticator
    {
        public OwnerAuthenticationResult Result { get; set; } = OwnerAuthenticationResult.Authenticated;
        public OwnerAuthenticationResult Authenticate(string reason) => Result;
    }

    private sealed class FakeSealClient : IHelperSealClient
    {
        private byte[] _key;
        public ulong Generation { get; private set; }
        public SealKeyStoreReadKind StoreKind { get; set; } = SealKeyStoreReadKind.Present;
        public SealKeyStrength Strength { get; set; } = SealKeyStrength.CngKsp;
        public string? ReadErrorCode { get; set; }
        public string? WriteErrorCode { get; set; }
        public bool DeleteBothKeysPresent { get; set; }
        public VerifiedPermabanSet VerifiedPermaban { get; set; } = VerifiedPermabanSet.Empty;
        public List<string> UnverifiedPermaban { get; set; } = [];
        public int WriteCallCount { get; private set; }
        public int RotateCallCount { get; private set; }
        public VerifiedPermabanSet? LastWriteVerifiedPermaban { get; private set; }
        public Action<ulong>? OnAfterSealMutate { get; set; }

        public FakeSealClient(ulong initialGeneration = 1, byte[]? initialKey = null)
        {
            Generation = initialGeneration;
            _key = initialKey ?? CreateDeterministicKey(0x31);
        }

        public Task<HelperSealReadOutcome> ReadSealAsync(CancellationToken ct = default)
        {
            var enforced = VerifiedPermabanSet.MergeEnforcedPermaban(VerifiedPermaban, UnverifiedPermaban);
            if (StoreKind == SealKeyStoreReadKind.Missing)
            {
                return Task.FromResult(new HelperSealReadOutcome(
                    SealKeyStoreRead.Missing,
                    null,
                    false,
                    VerifiedPermaban,
                    UnverifiedPermaban.ToList(),
                    enforced,
                    null));
            }
            if (StoreKind == SealKeyStoreReadKind.Locked)
            {
                return Task.FromResult(new HelperSealReadOutcome(
                    SealKeyStoreRead.Locked,
                    Strength,
                    false,
                    VerifiedPermaban,
                    UnverifiedPermaban.ToList(),
                    enforced,
                    ReadErrorCode ?? "seal-store-locked"));
            }
            if (StoreKind == SealKeyStoreReadKind.Unreadable)
            {
                return Task.FromResult(new HelperSealReadOutcome(
                    SealKeyStoreRead.Unreadable(ReadErrorCode ?? "seal-store-unreadable"),
                    Strength,
                    false,
                    VerifiedPermaban,
                    UnverifiedPermaban.ToList(),
                    enforced,
                    ReadErrorCode ?? "seal-store-unreadable"));
            }

            var keyCopy = (byte[])_key.Clone();
            var record = new SealKeyStoreRecord(keyCopy, Generation, VerifiedPermaban.Entries, Strength);
            return Task.FromResult(new HelperSealReadOutcome(
                SealKeyStoreRead.Present(record),
                Strength,
                false,
                VerifiedPermaban,
                UnverifiedPermaban.ToList(),
                enforced,
                null));
        }

        public Task<HelperSealMutateOutcome> WriteSealAsync(
            VerifiedPermabanSet verifiedPermaban,
            string userPresence = "best-effort",
            CancellationToken ct = default)
        {
            WriteCallCount++;
            LastWriteVerifiedPermaban = verifiedPermaban;
            if (WriteErrorCode is not null)
            {
                return Task.FromResult(new HelperSealMutateOutcome(false, ErrorCode: WriteErrorCode));
            }
            Generation++;
            StoreKind = SealKeyStoreReadKind.Present;
            VerifiedPermaban = verifiedPermaban;
            var keyCopy = (byte[])_key.Clone();
            OnAfterSealMutate?.Invoke(Generation);
            return Task.FromResult(new HelperSealMutateOutcome(
                Ok: true,
                KeyBytes: keyCopy,
                Generation: Generation,
                Strength: Strength,
                KeyCheckValue: DesktopSealModel.ComputeKeyCheckValue(keyCopy),
                VerifiedPermaban: verifiedPermaban,
                Warnings: [],
                MustRotateKey: false,
                ErrorCode: null));
        }

        public Task<HelperSealMutateOutcome> RotateSealAsync(
            VerifiedPermabanSet verifiedPermaban,
            string userPresence = "best-effort",
            CancellationToken ct = default)
        {
            RotateCallCount++;
            LastWriteVerifiedPermaban = verifiedPermaban;
            if (WriteErrorCode is not null)
            {
                return Task.FromResult(new HelperSealMutateOutcome(false, ErrorCode: WriteErrorCode));
            }
            _key = CreateDeterministicKey((byte)(0x40 + RotateCallCount));
            Generation++;
            StoreKind = SealKeyStoreReadKind.Present;
            VerifiedPermaban = verifiedPermaban;
            var keyCopy = (byte[])_key.Clone();
            OnAfterSealMutate?.Invoke(Generation);
            return Task.FromResult(new HelperSealMutateOutcome(
                Ok: true,
                KeyBytes: keyCopy,
                Generation: Generation,
                Strength: Strength,
                KeyCheckValue: DesktopSealModel.ComputeKeyCheckValue(keyCopy),
                VerifiedPermaban: verifiedPermaban,
                Warnings: [],
                MustRotateKey: false,
                ErrorCode: null));
        }

        public Task<HelperSealStatusOutcome> GetStatusAsync(CancellationToken ct = default) =>
            Task.FromResult(new HelperSealStatusOutcome(
                Ok: StoreKind is SealKeyStoreReadKind.Present or SealKeyStoreReadKind.Missing,
                TpmAvailable: Strength == SealKeyStrength.CngKsp,
                TpmProbeState: "ready",
                Strength: Strength,
                StorePresent: StoreKind == SealKeyStoreReadKind.Present,
                Generation: StoreKind == SealKeyStoreReadKind.Present ? Generation : null,
                VerifiedPermaban: VerifiedPermaban,
                UnverifiedPermaban: UnverifiedPermaban.ToList(),
                EnforcedPermaban: VerifiedPermabanSet.MergeEnforcedPermaban(VerifiedPermaban, UnverifiedPermaban),
                ErrorCode: ReadErrorCode,
                MirrorPresent: StoreKind == SealKeyStoreReadKind.Present,
                TpmAuthKeysPresent: DeleteBothKeysPresent));

        public Task<SealResetResult> ResetKeyFamilyAsync(
            OwnerAuthProof? ownerAuthProof,
            TpmResetAuthorizationPlan authorizationPlan,
            CancellationToken ct = default,
            bool isConfigReadOnly = false) =>
            Task.FromResult(isConfigReadOnly
                ? new SealResetResult(Ok: false, ErrorCode: "config-readonly")
                : new SealResetResult(Ok: false, ErrorCode: "seal-reset-not-required"));

        private static byte[] CreateDeterministicKey(byte seed)
        {
            var buf = new byte[DesktopSealModel.SealKeyBytes];
            for (var i = 0; i < buf.Length; i++)
            {
                buf[i] = (byte)((seed + i * 7) & 0xFF);
            }
            return buf;
        }
    }

    private sealed class FaultInjectingFileStore : IPrivateSettingsFileStore
    {
        private readonly IPrivateSettingsFileStore _inner;
        public bool FailNextWriteWithIo { get; set; }
        public int WriteSuccessCount { get; private set; }
        public Action<string>? OnAfterWriteSuccess { get; set; }

        public FaultInjectingFileStore(IPrivateSettingsFileStore? inner = null)
        {
            _inner = inner ?? WindowsPrivateSettingsFileStore.Default;
        }

        public PrivateFileReadResult ReadBounded(string filePath, int maxBytes) =>
            _inner.ReadBounded(filePath, maxBytes);

        public PrivateFileWriteResult WriteAtomicWithBackup(string filePath, string? backupPath, ReadOnlySpan<byte> data)
        {
            if (FailNextWriteWithIo)
            {
                FailNextWriteWithIo = false;
                throw new IOException("Injected ReplaceFileW failure after seal-write.");
            }
            var res = _inner.WriteAtomicWithBackup(filePath, backupPath, data);
            if (res.Kind != PostReplaceDaclOutcomeKind.RolledBackToBackup)
            {
                WriteSuccessCount++;
                OnAfterWriteSuccess?.Invoke(filePath);
            }
            return res;
        }
    }

    private sealed class ThrowingFileStore : IPrivateSettingsFileStore
    {
        private readonly Exception _toThrow;
        public ThrowingFileStore(Exception toThrow) => _toThrow = toThrow;
        public PrivateFileReadResult ReadBounded(string filePath, int maxBytes) => throw _toThrow;
        public PrivateFileWriteResult WriteAtomicWithBackup(string filePath, string? backupPath, ReadOnlySpan<byte> data) => throw _toThrow;
    }

    private sealed class ThrowingPathResolver : IWindowsPathResolver
    {
        private readonly Exception _toThrow;
        public ThrowingPathResolver(Exception toThrow) => _toThrow = toThrow;
        public PathResolutionResult ResolveFinalCanonicalPath(string rawPath) => throw _toThrow;
        public PathResolutionResult ResolveStrictNoReparsePath(string rawPath, int ancestorCheckDepth = 3) => throw _toThrow;
    }

    private sealed class RecordingDesktopListsSender : IOperatorDesktopListsSender
    {
        public bool IsReady { get; set; } = true;
        public bool ShouldSucceed { get; set; } = true;
        public bool DesktopListsOutOfSync { get; private set; }
        public List<OperatorDesktopLists> SentLists { get; } = [];
        public Action<OperatorDesktopLists>? OnSend { get; set; }

        public Task<bool> SendDesktopListsAsync(OperatorDesktopLists lists, CancellationToken ct = default)
        {
            SentLists.Add(lists);
            OnSend?.Invoke(lists);
            var ok = IsReady && ShouldSucceed;
            DesktopListsOutOfSync = !ok;
            return Task.FromResult(ok);
        }
    }

    private static string CreateTempStateDir(out string rootToClean)
    {
        rootToClean = Path.Combine(Path.GetTempPath(), $"browxai-w3b1-{Guid.NewGuid():N}");
        Directory.CreateDirectory(rootToClean);
        // Leave leaf directory non-existent so CreatePrivateDirectory creates it with owner-only D:P ACL on Windows.
        return Path.Combine(rootToClean, "Browxai");
    }

    private static void CleanupDir(string dir)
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
            // Best-effort temp cleanup.
        }
    }

    private static OwnerAuthProof MintProof(byte[]? beforeBytes, DaemonSettings proposed, Func<long>? clock = null)
    {
        var encoded = DaemonSettingsWriteModel.EncodeDaemonSettingsV2Only(proposed, DoctorFindingPlatform.Windows);
        Assert.True(encoded.IsSuccess, $"Proposed settings failed encode: {encoded.Error?.Code}");
        var digest = OwnerAuthAndGateModel.ComputeChangeDigest(beforeBytes ?? [], encoded.Bytes!);
        var res = OwnerAuthAndGateModel.AuthenticateForOwnerProof(
            new StubOwnerAuthenticator(),
            "Approve test settings write",
            digest,
            clock);
        Assert.True(res.IsAuthenticated);
        return res.Proof!;
    }

    private static (OperatorPromptFlow Flow, AlwaysAllowPersistGrant Grant, OperatorRequest Request) MintGrantViaPromptFlow(
        string requestId,
        string appIdentity,
        Func<long>? clock = null)
    {
        var flow = new OperatorPromptFlow(
            platform: DoctorFindingPlatform.Windows,
            alwaysAllowOfferEnabled: true,
            highReachAlwaysAllowEnabled: OperatorPromptModel.DesktopHighReachAlwaysAllowEnabled,
            asyncDesktopFacts: true,
            monotonicNowMs: clock);
        var req = new OperatorRequest(
            Id: requestId,
            Session: "session-w3b1",
            Kind: OperatorPromptKind.Approval,
            Scope: "native_desktop_app",
            Tool: "open_session",
            Summary: "open app",
            Prompt: "",
            Choices: [],
            Answers: [OperatorDecision.Approve, OperatorDecision.Deny],
            GrantScopes: ["session"],
            Truncated: false,
            OmittedChoices: 0,
            DaemonTimeoutMs: 90_000,
            App: appIdentity,
            Category: "",
            Rememberable: true);

        var e1 = flow.Present(req);
        Assert.Contains(e1, e => e.Kind == PromptUIEffectKind.ResolveAppFacts);

        var facts = new DesktopAppFacts(
            "Editor",
            DesktopAppSigner.Authenticode("Example Publisher", new string('a', 64)));
        var e2 = flow.FactsResolved(requestId, facts);
        Assert.Contains(e2, e => e.Kind == PromptUIEffectKind.Show && e.Content!.CanRemember);

        var e3 = flow.AlertReturned(requestId, new PromptReturn(PromptPress.Button(1), RememberAlways: true));
        var authEffect = Assert.Single(e3, e => e.Kind == PromptUIEffectKind.Authenticate);

        var authResult = OwnerAuthAndGateModel.AuthenticateForOwnerProof(
            new StubOwnerAuthenticator(),
            authEffect.AuthReason!,
            authEffect.AuthChangeDigest!,
            clock);
        var e4 = flow.AuthenticationFinished(requestId, authResult);
        var persistEffect = Assert.Single(e4, e => e.Kind == PromptUIEffectKind.PersistAlwaysAllow);
        Assert.NotNull(persistEffect.PersistGrant);
        return (flow, persistEffect.PersistGrant!, req);
    }

    // --- 1. Live Windows NTFS atomic D:P replace + .bak + Win32 EqualSid verification ---

    [WindowsOnlyFact]
    [SupportedOSPlatform("windows")]
    public async Task LiveNtfsAtomicDpWriteAndBackupReplacementEnforcesOwnerOnlyAcls()
    {
        await RunLiveNtfsAtomicDpWriteTestWin32();
    }

    [SupportedOSPlatform("windows")]
    private static async Task RunLiveNtfsAtomicDpWriteTestWin32()
    {
        var stateDir = CreateTempStateDir(out var root);
        try
        {
            var ownSid = WindowsSecurityPrimitives.GetCurrentUserSid();
            var sealClient = new FakeSealClient(initialGeneration: 0) { StoreKind = SealKeyStoreReadKind.Missing };
            using var writer = new DaemonSettingsWriter(stateDir, sealClient);

            // First write: initial creation (MoveFileExW fallback) creates D:P directory + target.
            var first = new DaemonSettings
            {
                Version = DaemonSettings.VersionV2,
                DesktopPermaban = [new DesktopPermabanEntry(SampleBanA, "2026-04-20T12:00:00Z")],
            };
            var firstRes = await writer.WriteSettingsAsync(null, first);
            Assert.True(firstRes.Ok, $"First write failed: {firstRes.ErrorCode} {firstRes.Detail}");
            Assert.Equal(1UL, firstRes.SealGeneration);
            Assert.True(File.Exists(writer.SettingsPath));
            Assert.False(File.Exists(writer.BackupPath));

            Assert.True(WindowsSecurityPrimitives.VerifyPathNoReparseAndOwnerDacl(stateDir, ownSid));
            Assert.True(WindowsSecurityPrimitives.VerifyPathNoReparseAndOwnerDacl(writer.SettingsPath, ownSid));
            var targetSddl1 = WindowsSecurityPrimitives.ReadPathOwnerAndDaclSddl(writer.SettingsPath);
            Assert.True(WindowsSecurityPrimitives.ValidateUserOnlyFsSddl(targetSddl1, ownSid));

            // Second write: ReplaceFileW atomically swaps target AND creates D:P .bak with exact prior bytes.
            var second = firstRes.WrittenSettings!.Clone();
            second.DesktopListsGeneration = null;
            second.DesktopListsSeal = null;
            second.DesktopPermaban = [.. second.DesktopPermaban!, new DesktopPermabanEntry(SampleBanB, "2026-04-20T12:05:00Z")];

            var secondRes = await writer.WriteSettingsAsync(firstRes.WrittenBytes, second);
            Assert.True(secondRes.Ok, $"Second write failed: {secondRes.ErrorCode} {secondRes.Detail}");
            Assert.Equal(2UL, secondRes.SealGeneration);
            Assert.True(File.Exists(writer.SettingsPath));
            Assert.True(File.Exists(writer.BackupPath));

            var targetSddl2 = WindowsSecurityPrimitives.ReadPathOwnerAndDaclSddl(writer.SettingsPath);
            var backupSddl = WindowsSecurityPrimitives.ReadPathOwnerAndDaclSddl(writer.BackupPath);
            Assert.True(WindowsSecurityPrimitives.ValidateUserOnlyFsSddl(targetSddl2, ownSid));
            Assert.True(WindowsSecurityPrimitives.ValidateUserOnlyFsSddl(backupSddl, ownSid));
            Assert.True(WindowsSecurityPrimitives.VerifyPathOwnerOnlyEqualSid(writer.SettingsPath, ownSid));
            Assert.True(WindowsSecurityPrimitives.VerifyPathOwnerOnlyEqualSid(writer.BackupPath, ownSid));
            Assert.False(WindowsSecurityPrimitives.VerifyPathOwnerOnlyEqualSid(writer.SettingsPath, "S-1-5-18"));
            Assert.Equal(firstRes.WrittenBytes, File.ReadAllBytes(writer.BackupPath));
            Assert.Equal(secondRes.WrittenBytes, File.ReadAllBytes(writer.SettingsPath));

            // Zero stray temp files left behind.
            var tempFiles = Directory.GetFiles(stateDir, "*.tmp-*");
            Assert.Empty(tempFiles);
        }
        finally
        {
            CleanupDir(root);
        }
    }

    // --- 2. Live NTFS junction / reparse-point refusal & 8 MiB read cap ---

    [WindowsOnlyFact]
    [SupportedOSPlatform("windows")]
    public async Task LiveNtfsReparsePointJunctionIsRefusedOnReadAndWrite()
    {
        await RunLiveNtfsJunctionRefusalTestWin32();
    }

    [SupportedOSPlatform("windows")]
    private static async Task RunLiveNtfsJunctionRefusalTestWin32()
    {
        var root = Path.Combine(Path.GetTempPath(), $"browxai-w3b1-junc-{Guid.NewGuid():N}");
        var realDir = Path.Combine(root, "real");
        var junctionDir = Path.Combine(root, "junction");
        Directory.CreateDirectory(realDir);

        try
        {
            var cmdExe = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), "cmd.exe");
            var psi = new ProcessStartInfo
            {
                FileName = cmdExe,
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
            };
            psi.ArgumentList.Add("/c");
            psi.ArgumentList.Add("mklink");
            psi.ArgumentList.Add("/J");
            psi.ArgumentList.Add(junctionDir);
            psi.ArgumentList.Add(realDir);
            using var proc = Process.Start(psi)!;
            proc.WaitForExit(5_000);
            Assert.Equal(0, proc.ExitCode);

            var sealClient = new FakeSealClient(initialGeneration: 1);
            using var writer = new DaemonSettingsWriter(junctionDir, sealClient);

            var readRes = await writer.ReadSettingsWithSealAsync();
            Assert.False(readRes.Ok);
            Assert.Equal("reparse-point-refused", readRes.ErrorCode);

            var proposed = new DaemonSettings
            {
                Version = DaemonSettings.VersionV2,
                DesktopPermaban = [new DesktopPermabanEntry(SampleBanA, "2026-04-20T12:00:00Z")],
            };
            var writeRes = await writer.WriteSettingsAsync(null, proposed);
            Assert.False(writeRes.Ok);
            Assert.Equal("reparse-point-refused", writeRes.ErrorCode);
            Assert.Equal(0, sealClient.WriteCallCount);
            Assert.False(File.Exists(Path.Combine(realDir, DaemonSettingsWriter.SettingsFileName)));

            // DesktopUsageStore MUST also refuse junctioned directory!
            var usageStore = new DesktopUsageStore(junctionDir);
            var usageRead = usageStore.Read();
            Assert.False(usageRead.Ok);
            Assert.Equal("reparse-point-refused", usageRead.ErrorCode);

            var usageWrite = usageStore.RecordUse(SampleAppA, forceWrite: true);
            Assert.False(usageWrite.Ok);
            Assert.Equal("reparse-point-refused", usageWrite.ErrorCode);
            Assert.False(File.Exists(Path.Combine(realDir, DesktopUsageModel.FileName)));
        }
        finally
        {
            try
            {
                if (Directory.Exists(junctionDir))
                {
                    Directory.Delete(junctionDir, recursive: false);
                }
            }
            catch
            {
                // Best-effort junction removal.
            }
            CleanupDir(root);
        }
    }

    [Fact]
    public async Task OversizedFileExceeding8MiBAndUnparseableNonEmptyFileFailClosed()
    {
        var stateDir = CreateTempStateDir(out var root);
        try
        {
            var sealClient = new FakeSealClient(initialGeneration: 1);
            using var writer = new DaemonSettingsWriter(stateDir, sealClient);

            // Non-empty unparseable JSON on disk refuses fail-closed without touching disk or TPM.
            var corruptBytes = "{ not valid json"u8.ToArray();
            WindowsPrivateSettingsFileStore.Default.WriteAtomicWithBackup(writer.SettingsPath, null, corruptBytes);

            var proposed = new DaemonSettings
            {
                Version = DaemonSettings.VersionV2,
                DesktopPermaban = [new DesktopPermabanEntry(SampleBanA, "2026-04-20T12:00:00Z")],
            };
            var proof = MintProof(corruptBytes, proposed);
            var corruptRes = await writer.WriteSettingsAsync(corruptBytes, proposed, proof);
            Assert.False(corruptRes.Ok);
            Assert.Equal(0, sealClient.WriteCallCount);
            Assert.False(proof.IsConsumed);
            Assert.Equal(corruptBytes, File.ReadAllBytes(writer.SettingsPath));

            // Future version 3 file refuses fail-closed as unsupported-version without touching disk or TPM.
            var v3Bytes = "{\n  \"version\": 3\n}\n"u8.ToArray();
            WindowsPrivateSettingsFileStore.Default.WriteAtomicWithBackup(writer.SettingsPath, null, v3Bytes);
            var v3Res = await writer.WriteSettingsAsync(v3Bytes, proposed);
            Assert.False(v3Res.Ok);
            Assert.Equal("unsupported-version", v3Res.ErrorCode);
            Assert.Equal(0, sealClient.WriteCallCount);

            // > 8 MiB file refuses fail-closed as file-too-large.
            var huge = new byte[DaemonSettingsWriter.MaxSettingsFileBytes + 128];
            Array.Fill(huge, (byte)' ');
            WindowsPrivateSettingsFileStore.Default.WriteAtomicWithBackup(writer.SettingsPath, null, huge);
            var hugeRead = await writer.ReadSettingsWithSealAsync();
            Assert.False(hugeRead.Ok);
            Assert.Equal("file-too-large", hugeRead.ErrorCode);
        }
        finally
        {
            CleanupDir(root);
        }
    }

    // --- 3. Compare-before-write TOCTOU refusal (proof & grant NOT consumed, zero TPM advance) ---

    [Fact]
    public async Task ToctouConcurrentModificationAbortsWithoutConsumingProofGrantOrAdvancingSeal()
    {
        var stateDir = CreateTempStateDir(out var root);
        try
        {
            var sealClient = new FakeSealClient(initialGeneration: 1);
            var initial = new DaemonSettings
            {
                Version = DaemonSettings.VersionV2,
                DesktopPermaban = [new DesktopPermabanEntry(SampleBanA, "2026-04-20T12:00:00Z")],
            };
            byte[] initialBytes;
            using (var setupWriter = new DaemonSettingsWriter(stateDir, sealClient))
            {
                var seed = await setupWriter.WriteSettingsAsync(null, initial);
                Assert.True(seed.Ok);
                initialBytes = seed.WrittenBytes!;
            }
            var genAfterSeed = sealClient.Generation;
            var writesAfterSeed = sealClient.WriteCallCount;

            // (a) General WriteSettingsAsync with widening OwnerAuthProof: concurrent edit happens right before TOCTOU re-read.
            var concurrentBytes = "{\n  \"version\": 2,\n  \"capabilities\": [\"read\"]\n}\n"u8.ToArray();
            var proposedWidening = new DaemonSettings
            {
                Version = DaemonSettings.VersionV2,
                DesktopAlwaysAllow = [new DesktopAlwaysAllowEntry(SampleAppA, "2026-04-20T12:10:00Z", DesktopAllowVia.Settings, null)],
                DesktopPermaban = [new DesktopPermabanEntry(SampleBanA, "2026-04-20T12:00:00Z")],
            };
            var proof = MintProof(initialBytes, proposedWidening);

            using (var toctouWriter = new DaemonSettingsWriter(
                stateDir,
                sealClient,
                beforeToctouReReadHook: () =>
                    WindowsPrivateSettingsFileStore.Default.WriteAtomicWithBackup(
                        Path.Combine(stateDir, DaemonSettingsWriter.SettingsFileName),
                        null,
                        concurrentBytes)))
            {
                var res = await toctouWriter.WriteSettingsAsync(initialBytes, proposedWidening, proof);
                Assert.False(res.Ok);
                Assert.Equal("file-changed-concurrently", res.ErrorCode);
                Assert.Equal(genAfterSeed, sealClient.Generation);
                Assert.Equal(writesAfterSeed, sealClient.WriteCallCount);
                Assert.False(proof.IsConsumed);
                Assert.Equal(concurrentBytes, File.ReadAllBytes(toctouWriter.SettingsPath));
            }

            // (b) P8 PersistAlwaysAllowAsync with valid grant: concurrent edit right before TOCTOU re-read.
            WindowsPrivateSettingsFileStore.Default.WriteAtomicWithBackup(
                Path.Combine(stateDir, DaemonSettingsWriter.SettingsFileName),
                null,
                initialBytes);
            var (_, grant, _) = MintGrantViaPromptFlow("req_toctou_1", SampleAppA);
            var concurrentBytes2 = "{\n  \"version\": 2,\n  \"capabilities\": [\"read\", \"interact\"]\n}\n"u8.ToArray();
            using (var toctouWriter2 = new DaemonSettingsWriter(
                stateDir,
                sealClient,
                beforeToctouReReadHook: () =>
                    WindowsPrivateSettingsFileStore.Default.WriteAtomicWithBackup(
                        Path.Combine(stateDir, DaemonSettingsWriter.SettingsFileName),
                        null,
                        concurrentBytes2)))
            {
                var res = await toctouWriter2.PersistAlwaysAllowAsync(grant, "req_toctou_1", SampleAppA);
                Assert.False(res.Ok);
                Assert.Equal(DesktopAlwaysAllowPersistResult.Failed, res.Result);
                Assert.Equal("file-changed-concurrently", res.ErrorCode);
                Assert.Equal(genAfterSeed, sealClient.Generation);
                Assert.Equal(writesAfterSeed, sealClient.WriteCallCount);
                Assert.False(grant.IsConsumed);
                Assert.Equal(concurrentBytes2, File.ReadAllBytes(toctouWriter2.SettingsPath));
            }
        }
        finally
        {
            CleanupDir(root);
        }
    }

    // --- 4. Crash / failed-replace StaleGeneration recovery test ---

    [Fact]
    public async Task FailedReplaceAfterSealWriteFailsClosedWithStaleGenerationAndRecoversOnRetry()
    {
        var stateDir = CreateTempStateDir(out var root);
        try
        {
            var sealClient = new FakeSealClient(initialGeneration: 0)
            {
                StoreKind = SealKeyStoreReadKind.Missing,
                UnverifiedPermaban = [SampleUnverifiedBan],
            };
            var faultStore = new FaultInjectingFileStore();
            using var writer = new DaemonSettingsWriter(stateDir, sealClient, fileStore: faultStore);

            // Step 1: Commit valid generation 1 sealed file with 1 allow and 1 permaban.
            var gen1Proposed = new DaemonSettings
            {
                Version = DaemonSettings.VersionV2,
                DesktopAlwaysAllow = [new DesktopAlwaysAllowEntry(SampleAppA, "2026-04-20T12:00:00Z", DesktopAllowVia.Settings, null)],
                DesktopPermaban = [new DesktopPermabanEntry(SampleBanA, "2026-04-20T12:00:00Z")],
            };
            var proof1 = MintProof(null, gen1Proposed);
            var write1 = await writer.WriteSettingsAsync(null, gen1Proposed, proof1);
            Assert.True(write1.Ok, $"Gen1 write failed: {write1.ErrorCode}");
            Assert.Equal(1UL, write1.SealGeneration);
            Assert.Equal(1UL, sealClient.Generation);

            // Step 2: Inject a ReplaceFileW failure right AFTER WriteSealAsync advances store generation to 2!
            faultStore.FailNextWriteWithIo = true;
            var gen2Proposed = write1.WrittenSettings!.Clone();
            gen2Proposed.DesktopListsGeneration = null;
            gen2Proposed.DesktopListsSeal = null;
            gen2Proposed.DesktopPermaban = [.. gen2Proposed.DesktopPermaban!, new DesktopPermabanEntry(SampleBanB, "2026-04-20T12:05:00Z")];

            var failedWrite = await writer.WriteSettingsAsync(write1.WrittenBytes, gen2Proposed);
            Assert.False(failedWrite.Ok);
            Assert.Equal("file-replace-failed", failedWrite.ErrorCode);
            // Seal store ALREADY advanced to generation 2 while disk STILL has generation 1!
            Assert.Equal(2UL, sealClient.Generation);
            Assert.Equal(write1.WrittenBytes, File.ReadAllBytes(writer.SettingsPath));

            // Step 3: Next read MUST fail closed with StaleGeneration:
            // allows dropped from ScrubbedBaseline, while verified AND unverified bans stay preserved!
            var staleRead = await writer.ReadSettingsWithSealAsync();
            Assert.True(staleRead.Ok);
            Assert.Equal(DesktopSealVerificationKind.Failed, staleRead.SealVerification.Kind);
            Assert.Equal(DesktopSealFailureReason.StaleGeneration, staleRead.SealVerification.FailureReason);
            Assert.Null(staleRead.ScrubbedBaseline.DesktopAlwaysAllow);
            Assert.NotNull(staleRead.ScrubbedBaseline.DesktopPermaban);
            Assert.Contains(staleRead.ScrubbedBaseline.DesktopPermaban!, b => b.Id == SampleBanA);
            Assert.Contains(SampleBanA, staleRead.EnforcedPermaban);
            Assert.Contains(SampleUnverifiedBan, staleRead.EnforcedPermaban);

            // Step 4: Retry save reads store (gen 2), computes scrubbed baseline, advances to gen 3 (initial + 2),
            // and replaces daemon-settings.json + .bak atomically!
            var retryProposed = staleRead.ScrubbedBaseline.Clone();
            retryProposed.DesktopPermaban = [.. (retryProposed.DesktopPermaban ?? []), new DesktopPermabanEntry(SampleBanB, "2026-04-20T12:06:00Z")];
            var retryRes = await writer.WriteSettingsAsync(staleRead.RawBytes, retryProposed);
            Assert.True(retryRes.Ok, $"Retry recovery failed: {retryRes.ErrorCode}");
            Assert.Equal(3UL, retryRes.SealGeneration);
            Assert.Equal(3UL, sealClient.Generation);
            Assert.True(File.Exists(writer.BackupPath));

            // Step 5: Subsequent read verifies cleanly at generation 3!
            var recoveredRead = await writer.ReadSettingsWithSealAsync();
            Assert.True(recoveredRead.Ok);
            Assert.Equal(DesktopSealVerificationKind.Verified, recoveredRead.SealVerification.Kind);
            Assert.Equal(3UL, recoveredRead.ParsedSettings!.DesktopListsGeneration);
            Assert.Null(recoveredRead.ParsedSettings.DesktopAlwaysAllow);
            Assert.Contains(recoveredRead.ParsedSettings.DesktopPermaban!, b => b.Id == SampleBanA);
            Assert.Contains(recoveredRead.ParsedSettings.DesktopPermaban!, b => b.Id == SampleBanB);
        }
        finally
        {
            CleanupDir(root);
        }
    }

    // --- 5. Pre-seal tampered-entry scrubbing & VerifiedPermabanSet-only enforcement ---

    [Fact]
    public async Task TamperedAllowOnDiskIsScrubbedAndUnverifiedBansNeverEnterVerifiedPermabanSet()
    {
        var stateDir = CreateTempStateDir(out var root);
        try
        {
            var sealClient = new FakeSealClient(initialGeneration: 1)
            {
                VerifiedPermaban = VerifiedPermabanSet.FromVerifiedEntries([SampleBanA]),
                UnverifiedPermaban = [SampleUnverifiedBan],
            };
            using var writer = new DaemonSettingsWriter(stateDir, sealClient);

            // Plant a tampered file directly on disk containing an unsealed allow entry + tampered seal.
            var tampered = new DaemonSettings
            {
                Version = DaemonSettings.VersionV2,
                DesktopAlwaysAllow = [new DesktopAlwaysAllowEntry(SampleTamperedAllow, "2026-04-20T12:00:00Z", DesktopAllowVia.Prompt, null)],
                DesktopPermaban = [new DesktopPermabanEntry(SampleBanA, "2026-04-20T12:00:00Z")],
                DesktopListsGeneration = 1,
                DesktopListsSeal = Convert.ToBase64String(new byte[32]),
            };
            var tamperedEncoded = DaemonSettingsWriteModel.EncodeDaemonSettingsV2Only(tampered, DoctorFindingPlatform.Windows);
            Assert.True(tamperedEncoded.IsSuccess);
            WindowsPrivateSettingsFileStore.Default.WriteAtomicWithBackup(writer.SettingsPath, null, tamperedEncoded.Bytes!);

            // Read sees SealMismatch, drops tampered allow from scrubbed baseline, preserves enforced bans.
            var readOutcome = await writer.ReadSettingsWithSealAsync();
            Assert.True(readOutcome.Ok);
            Assert.Equal(DesktopSealVerificationKind.Failed, readOutcome.SealVerification.Kind);
            Assert.Equal(DesktopSealFailureReason.SealMismatch, readOutcome.SealVerification.FailureReason);
            Assert.Null(readOutcome.ScrubbedBaseline.DesktopAlwaysAllow);
            Assert.Contains(SampleBanA, readOutcome.EnforcedPermaban);
            Assert.Contains(SampleUnverifiedBan, readOutcome.EnforcedPermaban);

            // Attempting to bless the tampered allow without owner auth MUST fail closed!
            var naiveAttempt = tampered.Clone();
            naiveAttempt.DesktopListsGeneration = null;
            naiveAttempt.DesktopListsSeal = null;
            naiveAttempt.Settings["browser.headless"] = SettingValue.FromBool(true);
            var blocked = await writer.WriteSettingsAsync(readOutcome.RawBytes, naiveAttempt);
            Assert.False(blocked.Ok);
            Assert.Equal("owner-auth-required", blocked.ErrorCode);
            Assert.Equal(0, sealClient.WriteCallCount);

            // Performing an unrelated narrowing save starting from ScrubbedBaseline succeeds with Gate == None:
            // tampered allow is scrubbed and NEVER blessed, and WriteSealAsync receives ONLY VerifiedPermabanSet!
            var narrowing = readOutcome.ScrubbedBaseline.Clone();
            narrowing.Settings["browser.headless"] = SettingValue.FromBool(true);
            var saved = await writer.WriteSettingsAsync(readOutcome.RawBytes, narrowing);
            Assert.True(saved.Ok, $"Narrowing save failed: {saved.ErrorCode}");
            Assert.Equal(SettingGate.None, saved.GateDecision!.Gate);
            Assert.Null(saved.WrittenSettings!.DesktopAlwaysAllow);
            Assert.Equal(1, sealClient.WriteCallCount);
            Assert.NotNull(sealClient.LastWriteVerifiedPermaban);
            Assert.Contains(SampleBanA, sealClient.LastWriteVerifiedPermaban!.Entries);
            Assert.DoesNotContain(SampleUnverifiedBan, sealClient.LastWriteVerifiedPermaban.Entries);
            // Yet runtime enforced bans STILL retain unverified ban!
            Assert.Contains(SampleUnverifiedBan, saved.EnforcedPermaban!);

            // Verify disk bytes contain ZERO trace of the tampered allow entry.
            var diskText = Encoding.UTF8.GetString(File.ReadAllBytes(writer.SettingsPath));
            Assert.DoesNotContain(SampleTamperedAllow, diskText, StringComparison.OrdinalIgnoreCase);

            // Also verify RotateSealAsync path passes strictly VerifiedPermabanSet.
            var rotateProposed = saved.WrittenSettings.Clone();
            rotateProposed.DesktopListsGeneration = null;
            rotateProposed.DesktopListsSeal = null;
            rotateProposed.DesktopPermaban = [.. rotateProposed.DesktopPermaban!, new DesktopPermabanEntry(SampleBanB, "2026-04-20T12:15:00Z")];
            var rotated = await writer.WriteSettingsAsync(saved.WrittenBytes, rotateProposed, forceRotateKey: true);
            Assert.True(rotated.Ok, $"Rotate save failed: {rotated.ErrorCode}");
            Assert.Equal(1, sealClient.RotateCallCount);
            Assert.DoesNotContain(SampleUnverifiedBan, sealClient.LastWriteVerifiedPermaban!.Entries);
            Assert.Contains(SampleBanA, sealClient.LastWriteVerifiedPermaban.Entries);
            Assert.Contains(SampleBanB, sealClient.LastWriteVerifiedPermaban.Entries);
        }
        finally
        {
            CleanupDir(root);
        }
    }

    // --- 6. P8 AlwaysAllowPersistGrant end-to-end orchestration, ordering, and failure paths ---

    [Fact]
    public async Task AlwaysAllowPersistGrantCommitsFirstSendsDesktopListsOnlyOnSavedAndRecordsUsage()
    {
        var stateDir = CreateTempStateDir(out var root);
        try
        {
            var events = new List<string>();
            var sealClient = new FakeSealClient(initialGeneration: 1)
            {
                VerifiedPermaban = VerifiedPermabanSet.FromVerifiedEntries([SampleBanA]),
                UnverifiedPermaban = [SampleUnverifiedBan],
            };
            var fileStore = new FaultInjectingFileStore
            {
                OnAfterWriteSuccess = _ => events.Add("disk-commit"),
            };
            var sender = new RecordingDesktopListsSender
            {
                OnSend = _ => events.Add("send-desktop-lists"),
            };
            var fixedTime = new DateTimeOffset(2026, 4, 20, 14, 30, 0, TimeSpan.Zero);
            var usageStore = new DesktopUsageStore(stateDir, utcNowProvider: () => fixedTime);
            using var writer = new DaemonSettingsWriter(
                stateDir,
                sealClient,
                fileStore: fileStore,
                utcNowProvider: () => fixedTime);

            var (flow, grant, _) = MintGrantViaPromptFlow("req_p8_ok", SampleAppA);

            var coord = await AlwaysAllowPersistenceCoordinator.ExecuteAsync(
                grant: grant,
                requestId: "req_p8_ok",
                appIdentity: SampleAppA,
                writer: writer,
                operatorSender: sender,
                usageStore: usageStore);

            Assert.Equal(DesktopAlwaysAllowPersistResult.Saved, coord.PersistResult);
            Assert.True(coord.SentDesktopLists);
            Assert.True(coord.RecordedUsage);
            Assert.True(grant.IsConsumed);

            // Write-before-send ordering verified strictly!
            Assert.Equal(["disk-commit", "send-desktop-lists"], events);

            // VerifiedPermabanSet ONLY passed to WriteSealAsync (never unverified ban!).
            Assert.Contains(SampleBanA, sealClient.LastWriteVerifiedPermaban!.Entries);
            Assert.DoesNotContain(SampleUnverifiedBan, sealClient.LastWriteVerifiedPermaban.Entries);

            // Sent OperatorDesktopLists contains newly allowed app and enforced bans.
            var sent = Assert.Single(sender.SentLists);
            Assert.Contains(SampleAppA, sent.AlwaysAllow);
            Assert.Contains(SampleBanA, sent.Permaban);
            Assert.Contains(SampleUnverifiedBan, sent.Permaban);
            Assert.Null(sent.AlwaysAllowTeams);

            // DesktopUsageStore recorded UTC timestamp only.
            var usageRead = usageStore.Read();
            Assert.True(usageRead.Ok);
            Assert.Equal("2026-04-20T14:30:00Z", usageRead.Usage.Apps[SampleAppA.ToLowerInvariant()]);

            // PromptFlow answers with Remember: Saved!
            var finalEffects = flow.PersistenceFinished("req_p8_ok", coord.PersistResult);
            var answer = Assert.Single(finalEffects, e => e.Kind == PromptUIEffectKind.Answer);
            Assert.Equal(OperatorDecision.Approve, answer.Answer!.Decision);
            Assert.Equal(OperatorRemember.Saved, answer.Answer.Remember);

            // Replaying the consumed grant MUST refuse, write nothing, and NOT call SendDesktopListsAsync!
            var replayCoord = await AlwaysAllowPersistenceCoordinator.ExecuteAsync(
                grant: grant,
                requestId: "req_p8_ok",
                appIdentity: SampleAppA,
                writer: writer,
                operatorSender: sender,
                usageStore: usageStore);
            Assert.Equal(DesktopAlwaysAllowPersistResult.Failed, replayCoord.PersistResult);
            Assert.False(replayCoord.SentDesktopLists);
            Assert.False(replayCoord.RecordedUsage);
            Assert.Single(sender.SentLists);
            Assert.Equal(1, sealClient.WriteCallCount);
        }
        finally
        {
            CleanupDir(root);
        }
    }

    [Fact]
    public async Task AlwaysAllowPersistRefusalsNeverSendDesktopListsAndAnswerRememberFailed()
    {
        var stateDir = CreateTempStateDir(out var root);
        try
        {
            var sender = new RecordingDesktopListsSender();
            var usageStore = new DesktopUsageStore(stateDir);

            // 1. Expired grant (> 60s monotonic clock)
            var tickMs = 10_000L;
            var (expiredFlow, expiredGrant, _) = MintGrantViaPromptFlow("req_exp", SampleAppA, () => tickMs);
            tickMs += AlwaysAllowPersistGrant.DefaultTtlMs + 1;
            var sealClient = new FakeSealClient(initialGeneration: 1);
            using (var writer = new DaemonSettingsWriter(stateDir, sealClient))
            {
                var outcome = await AlwaysAllowPersistenceCoordinator.ExecuteAsync(
                    expiredGrant, "req_exp", SampleAppA, writer, sender, usageStore);
                Assert.Equal(DesktopAlwaysAllowPersistResult.Failed, outcome.PersistResult);
                Assert.False(outcome.SentDesktopLists);
                Assert.Equal(0, sealClient.WriteCallCount);
                Assert.Empty(sender.SentLists);

                var effects = expiredFlow.PersistenceFinished("req_exp", outcome.PersistResult);
                var ans = Assert.Single(effects, e => e.Kind == PromptUIEffectKind.Answer);
                Assert.Equal(OperatorDecision.Approve, ans.Answer!.Decision);
                Assert.Equal(OperatorRemember.Failed, ans.Answer.Remember);
                Assert.Contains(effects, e => e.Kind == PromptUIEffectKind.Notice);
            }

            // 2. Identity mismatch
            var (_, mismatchGrant, _) = MintGrantViaPromptFlow("req_mis", SampleAppA);
            using (var writer = new DaemonSettingsWriter(stateDir, sealClient))
            {
                var outcome = await AlwaysAllowPersistenceCoordinator.ExecuteAsync(
                    mismatchGrant, "req_mis", SampleAppB, writer, sender, usageStore);
                Assert.Equal(DesktopAlwaysAllowPersistResult.Failed, outcome.PersistResult);
                Assert.Equal("grant-identity-mismatch", outcome.ErrorCode);
                Assert.False(mismatchGrant.IsConsumed);
                Assert.Equal(0, sealClient.WriteCallCount);
                Assert.Empty(sender.SentLists);
            }

            // 3. Multi-entry / unrelated field mutation via proposedOverride
            var (_, multiGrant, _) = MintGrantViaPromptFlow("req_multi", SampleAppA);
            using (var writer = new DaemonSettingsWriter(stateDir, sealClient))
            {
                var badProposed = new DaemonSettings
                {
                    Version = DaemonSettings.VersionV2,
                    DesktopAlwaysAllow =
                    [
                        new DesktopAlwaysAllowEntry(SampleAppA, "2026-04-20T12:00:00Z", DesktopAllowVia.Prompt, null),
                        new DesktopAlwaysAllowEntry(SampleAppB, "2026-04-20T12:00:00Z", DesktopAllowVia.Prompt, null),
                    ],
                };
                var res = await writer.PersistAlwaysAllowAsync(multiGrant, "req_multi", SampleAppA, proposedOverride: badProposed);
                Assert.False(res.Ok);
                Assert.Equal("grant-diff-violation", res.ErrorCode);
                Assert.False(multiGrant.IsConsumed);
                Assert.Equal(0, sealClient.WriteCallCount);
            }

            // 4. H5 BROWX_CONFIG_READONLY refuses BEFORE touching disk/TPM/grant and does NOT send lists
            var (roFlow, roGrant, _) = MintGrantViaPromptFlow("req_ro", SampleAppA);
            using (var roWriter = new DaemonSettingsWriter(stateDir, sealClient, isConfigReadOnlyProvider: () => true))
            {
                var roGeneral = await roWriter.WriteSettingsAsync(null, new DaemonSettings { Version = DaemonSettings.VersionV2 });
                Assert.False(roGeneral.Ok);
                Assert.Equal("config-readonly", roGeneral.ErrorCode);

                var outcome = await AlwaysAllowPersistenceCoordinator.ExecuteAsync(
                    roGrant, "req_ro", SampleAppA, roWriter, sender, usageStore);
                Assert.Equal(DesktopAlwaysAllowPersistResult.Failed, outcome.PersistResult);
                Assert.Equal("config-readonly", outcome.ErrorCode);
                Assert.False(roGrant.IsConsumed);
                Assert.Equal(0, sealClient.WriteCallCount);
                Assert.Empty(sender.SentLists);

                var effects = roFlow.PersistenceFinished("req_ro", outcome.PersistResult);
                var ans = Assert.Single(effects, e => e.Kind == PromptUIEffectKind.Answer);
                Assert.Equal(OperatorDecision.Approve, ans.Answer!.Decision);
                Assert.Equal(OperatorRemember.Failed, ans.Answer.Remember);
            }

            // 5. Seal failure (WriteSealAsync fails) refuses, writes nothing, does NOT send lists, answers Remember: Failed
            var (sealFailFlow, sealFailGrant, _) = MintGrantViaPromptFlow("req_sealfail", SampleAppA);
            var failingSeal = new FakeSealClient(initialGeneration: 1) { WriteErrorCode = "tpm-unavailable" };
            using (var writer = new DaemonSettingsWriter(stateDir, failingSeal))
            {
                var outcome = await AlwaysAllowPersistenceCoordinator.ExecuteAsync(
                    sealFailGrant, "req_sealfail", SampleAppA, writer, sender, usageStore);
                Assert.Equal(DesktopAlwaysAllowPersistResult.Failed, outcome.PersistResult);
                Assert.Equal("tpm-unavailable", outcome.ErrorCode);
                Assert.False(outcome.SentDesktopLists);
                Assert.False(outcome.RecordedUsage);
                Assert.Empty(sender.SentLists);
                Assert.False(File.Exists(writer.SettingsPath));

                var effects = sealFailFlow.PersistenceFinished("req_sealfail", outcome.PersistResult);
                var ans = Assert.Single(effects, e => e.Kind == PromptUIEffectKind.Answer);
                Assert.Equal(OperatorDecision.Approve, ans.Answer!.Decision);
                Assert.Equal(OperatorRemember.Failed, ans.Answer.Remember);
            }

            // 6. Locked seal store blocks even narrowing writes fail-closed (RFC 0023 §2.4)
            var lockedSeal = new FakeSealClient(initialGeneration: 1) { StoreKind = SealKeyStoreReadKind.Locked };
            using (var writer = new DaemonSettingsWriter(stateDir, lockedSeal))
            {
                var narrow = new DaemonSettings
                {
                    Version = DaemonSettings.VersionV2,
                    DesktopPermaban = [new DesktopPermabanEntry(SampleBanA, "2026-04-20T12:00:00Z")],
                };
                var res = await writer.WriteSettingsAsync(null, narrow);
                Assert.False(res.Ok);
                Assert.Equal("seal-store-locked", res.ErrorCode);
                Assert.Equal(0, lockedSeal.WriteCallCount);
            }
        }
        finally
        {
            CleanupDir(root);
        }
    }

    // --- 7. DesktopUsageStore D:P owner-only round-trip, 256-entry / 64 KiB cap, zero window titles ---

    [Fact]
    public void DesktopUsageStoreEnforcesDpAclBoundsAndZeroWindowTitles()
    {
        var stateDir = CreateTempStateDir(out var root);
        try
        {
            var baseUtc = new DateTimeOffset(2026, 4, 20, 10, 0, 0, TimeSpan.Zero);
            var store = new DesktopUsageStore(stateDir, utcNowProvider: () => baseUtc);

            // Empty store reads cleanly.
            var empty = store.Read();
            Assert.True(empty.Ok);
            Assert.Empty(empty.Usage.Apps);

            // Rejects non-identity / window-title-like strings and built-in permabanned apps (self-app + UAC consent).
            Assert.False(store.RecordUse("Secret Window Title - Notepad").Ok);
            Assert.False(store.RecordUse(@"path:C:\Windows\System32\consent.exe").Ok);
            Assert.False(store.RecordUse(@"path:C:\Tools\Browxai\browxai-desktop-helper.exe").Ok);

            // Records 260 distinct valid apps -> bounded strictly to 256 entries & <= 64 KiB, oldest evicted!
            for (var i = 0; i < DesktopUsageModel.MaxEntries + 4; i++)
            {
                var id = $@"path:C:\Tools\App{i:D3}\app{i:D3}.exe";
                var res = store.RecordUse(id, baseUtc.AddSeconds(i), forceWrite: true);
                Assert.True(res.Ok, $"Failed at index {i}: {res.ErrorCode}");
                Assert.True(res.FlushedToDisk);
            }

            var finalBytes = File.ReadAllBytes(store.FilePath);
            Assert.True(finalBytes.Length <= DesktopUsageModel.MaxBytes);

            var finalRead = store.Read();
            Assert.True(finalRead.Ok);
            Assert.Equal(DesktopUsageModel.MaxEntries, finalRead.Usage.Apps.Count);
            Assert.DoesNotContain(@"path:c:\tools\app000\app000.exe", finalRead.Usage.Apps.Keys);
            Assert.Contains($@"path:c:\tools\app{DesktopUsageModel.MaxEntries + 3:D3}\app{DesktopUsageModel.MaxEntries + 3:D3}.exe", finalRead.Usage.Apps.Keys);

            if (OperatingSystem.IsWindows())
            {
                var ownSid = WindowsSecurityPrimitives.GetCurrentUserSid();
                Assert.True(WindowsSecurityPrimitives.VerifyPathNoReparseAndOwnerDacl(store.FilePath, ownSid));
                var sddl = WindowsSecurityPrimitives.ReadPathOwnerAndDaclSddl(store.FilePath);
                Assert.True(WindowsSecurityPrimitives.ValidateUserOnlyFsSddl(sddl, ownSid));
            }
        }
        finally
        {
            CleanupDir(root);
        }
    }

    // --- 8. Live OperatorPipeServer.SendDesktopListsAsync over hardened Windows named pipe ---

    [WindowsOnlyFact]
    [SupportedOSPlatform("windows")]
    public async Task LiveOperatorPipeSendDesktopListsDeliversFrameAndHandlesDisconnectSafely()
    {
        await RunLiveSendDesktopListsPipeTestWin32();
    }

    [SupportedOSPlatform("windows")]
    private static async Task RunLiveSendDesktopListsPipeTestWin32()
    {
        var ownPid = (uint)Environment.ProcessId;
        await using var server = OperatorPipeServer.CreateAndListen(new OperatorPipeServerOptions(
            Token: PipeTestToken,
            ExpectedDaemonPid: ownPid));

        var lists = new OperatorDesktopLists(
            AlwaysAllow: [SampleAppA],
            Permaban: [SampleBanA],
            AlwaysAllowTeams: null);

        // Before ready: returns false cleanly (no throw) and flags DesktopListsOutOfSync.
        Assert.False(await server.SendDesktopListsAsync(lists));
        Assert.True(server.DesktopListsOutOfSync);

        var readyTcs = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        server.Ready += () => readyTcs.TrySetResult();

        var leaf = server.PipeName[WindowsSecurityPrimitives.PipePrefix.Length..];
        using var client = new NamedPipeClientStream(".", leaf, PipeDirection.InOut, PipeOptions.Asynchronous);
        await client.ConnectAsync(3_000);
        using var reader = new StreamReader(client, Encoding.UTF8, false, 4096, leaveOpen: true);

        var cNonce = OperatorHandshakeStateMachine.GenerateCsprngNonceHex();
        var hello = OperatorChannelProtocol.EncodeFrame(new Dictionary<string, object?>
        {
            ["type"] = "hello",
            ["nonce"] = cNonce,
            ["browxai"] = "0.29.1",
            ["pid"] = (int)ownPid,
        })!;
        await client.WriteAsync(hello);
        await client.FlushAsync();

        var welcomeLine = await reader.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(3));
        Assert.NotNull(welcomeLine);
        using var wDoc = JsonDocument.Parse(welcomeLine!);
        var sNonce = wDoc.RootElement.GetProperty("nonce").GetString()!;
        var clientProof = OperatorChannelProtocol.ComputeHandshakeProof(PipeTestToken, OperatorProofRole.Browxai, cNonce, sNonce);

        var auth = OperatorChannelProtocol.EncodeFrame(new Dictionary<string, object?>
        {
            ["type"] = "auth",
            ["proof"] = clientProof,
        })!;
        await client.WriteAsync(auth);
        await client.FlushAsync();

        var readyLine = await reader.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(3));
        Assert.NotNull(readyLine);
        await readyTcs.Task.WaitAsync(TimeSpan.FromSeconds(3));

        // Now authenticated and ready -> SendDesktopListsAsync transmits desktop-lists frame and returns true!
        Assert.True(await server.SendDesktopListsAsync(lists));
        Assert.False(server.DesktopListsOutOfSync);

        var frameLine = await reader.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(3));
        Assert.NotNull(frameLine);
        using var frameDoc = JsonDocument.Parse(frameLine!);
        Assert.Equal("desktop-lists", frameDoc.RootElement.GetProperty("type").GetString());
        Assert.Equal(SampleAppA, frameDoc.RootElement.GetProperty("alwaysAllow")[0].GetString());
        Assert.Equal(SampleBanA, frameDoc.RootElement.GetProperty("permaban")[0].GetString());

        await server.DisposeAsync();
        // After disposal: returns false cleanly without throwing ObjectDisposedException.
        Assert.False(await server.SendDesktopListsAsync(lists));
    }

    // --- 9. Explicit runtime gate + highReachAlwaysAllowEnabled + HostCoordinator W3b1 static guard ---

    [Fact]
    public void RuntimeGateFailureAndExplicitHighReachFlagAlwaysFailClosedForOfferAlwaysAllow()
    {
        // Every non-healthy or unwired or read-only runtime gate combination MUST yield OfferAlwaysAllow == false!
        var failingGates = new (bool PaneWired, SealStoreHealthState Health, bool ReadOnly)[]
        {
            (false, SealStoreHealthState.HealthyCngKsp, false),
            (true, SealStoreHealthState.DpapiFallbackDegraded, false),
            (true, SealStoreHealthState.DeleteBothFailClosed, false),
            (true, SealStoreHealthState.MissingOrUnreadableFailClosed, false),
            (true, SealStoreHealthState.LockedFailClosed, false),
            (true, SealStoreHealthState.HealthyCngKsp, true),
        };

        foreach (var (paneWired, health, readOnly) in failingGates)
        {
            foreach (var isHighReach in new[] { false, true })
            {
                var decision = AlwaysAllowPersistenceCoordinator.EvaluateDesktopOpenGate(
                    canonicalIdentity: isHighReach ? SampleHighReachApp : SampleAppA,
                    hasAuthenticatedOperatorChannel: true,
                    operatorChannelSupportsDesktopPromptV2: true,
                    isSealedAlwaysAllow: false,
                    isHighReach: isHighReach,
                    isMigratedOrInheritedEnvAllow: false,
                    isEffectivePermabanned: false,
                    isSelfApp: false,
                    desktopAppsPaneWired: paneWired,
                    sealStoreHealth: health,
                    isConfigReadOnly: readOnly,
                    highReachAlwaysAllowEnabled: OperatorPromptModel.DesktopHighReachAlwaysAllowEnabled);

                Assert.Equal(DesktopOpenGateOutcomeKind.RequireLivePersonPrompt, decision.Kind);
                Assert.False(decision.OfferAlwaysAllow);
            }
        }

        // Explicit highReachAlwaysAllowEnabled: false MUST hide OfferAlwaysAllow for high-reach apps
        // and require a live prompt even for a sealed high-reach allow!
        var highReachDisabled = AlwaysAllowPersistenceCoordinator.EvaluateDesktopOpenGate(
            canonicalIdentity: SampleHighReachApp,
            hasAuthenticatedOperatorChannel: true,
            operatorChannelSupportsDesktopPromptV2: true,
            isSealedAlwaysAllow: false,
            isHighReach: true,
            isMigratedOrInheritedEnvAllow: false,
            isEffectivePermabanned: false,
            isSelfApp: false,
            desktopAppsPaneWired: true,
            sealStoreHealth: SealStoreHealthState.HealthyCngKsp,
            isConfigReadOnly: false,
            highReachAlwaysAllowEnabled: false);
        Assert.Equal(DesktopOpenGateOutcomeKind.RequireLivePersonPrompt, highReachDisabled.Kind);
        Assert.False(highReachDisabled.OfferAlwaysAllow);

        var highReachSealedDisabled = AlwaysAllowPersistenceCoordinator.EvaluateDesktopOpenGate(
            canonicalIdentity: SampleHighReachApp,
            hasAuthenticatedOperatorChannel: true,
            operatorChannelSupportsDesktopPromptV2: true,
            isSealedAlwaysAllow: true,
            isHighReach: true,
            isMigratedOrInheritedEnvAllow: false,
            isEffectivePermabanned: false,
            isSelfApp: false,
            desktopAppsPaneWired: true,
            sealStoreHealth: SealStoreHealthState.HealthyCngKsp,
            isConfigReadOnly: false,
            highReachAlwaysAllowEnabled: false);
        Assert.Equal(DesktopOpenGateOutcomeKind.RequireLivePersonPrompt, highReachSealedDisabled.Kind);
        Assert.False(highReachSealedDisabled.OfferAlwaysAllow);

        // Missing operator channel fails closed with desktop-app-needs-person.
        var noChannel = AlwaysAllowPersistenceCoordinator.EvaluateDesktopOpenGate(
            canonicalIdentity: SampleAppA,
            hasAuthenticatedOperatorChannel: false,
            operatorChannelSupportsDesktopPromptV2: false,
            isSealedAlwaysAllow: false,
            isHighReach: false,
            isMigratedOrInheritedEnvAllow: false,
            isEffectivePermabanned: false,
            isSelfApp: false,
            desktopAppsPaneWired: true,
            sealStoreHealth: SealStoreHealthState.HealthyCngKsp,
            isConfigReadOnly: false,
            highReachAlwaysAllowEnabled: OperatorPromptModel.DesktopHighReachAlwaysAllowEnabled);
        Assert.Equal(DesktopOpenGateOutcomeKind.RefuseFailClosed, noChannel.Kind);
        Assert.Equal(DesktopOpenGateDecision.NeedsPersonErrorCode, noChannel.ErrorCode);
    }

    [Fact]
    public void HostCoordinatorWiresRuntimeGateExplicitHighReachFlagAndPersistCoordinator()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null && !Directory.Exists(Path.Combine(dir.FullName, "windows", "Browxai.App")))
        {
            dir = dir.Parent;
        }
        Assert.NotNull(dir);
        var hostCoordinatorPath = Path.Combine(dir!.FullName, "windows", "Browxai.App", "Host", "HostCoordinator.cs");
        var code = Regex.Replace(
            File.ReadAllText(hostCoordinatorPath),
            @"//[^\r\n]*|/\*[\s\S]*?\*/",
            string.Empty);

        Assert.Contains("AlwaysAllowOfferRuntimeGate.Evaluate", code, StringComparison.Ordinal);
        Assert.Contains("desktopAppsPaneWired: true", code, StringComparison.Ordinal);
        Assert.DoesNotContain("alwaysAllowOfferEnabled: true", code, StringComparison.Ordinal);
        Assert.Contains("highReachAlwaysAllowEnabled: OperatorPromptModel.DesktopHighReachAlwaysAllowEnabled", code, StringComparison.Ordinal);
        Assert.Contains("alwaysAllowOfferEnabledProvider: EvaluateAlwaysAllowOfferEnabled", code, StringComparison.Ordinal);
        Assert.Contains("AlwaysAllowPersistenceCoordinator", code, StringComparison.Ordinal);
        Assert.Contains("ManagedSettingsWriterSlot", code, StringComparison.Ordinal);
        Assert.Contains("DesktopListsSyncTracker", code, StringComparison.Ordinal);
        Assert.Contains("LastPersistWarningCode", code, StringComparison.Ordinal);
        Assert.Contains("LastRollbackErrorCode", code, StringComparison.Ordinal);
        Assert.Contains("DefaultWriteTimeout", code, StringComparison.Ordinal);
        Assert.DoesNotContain("_ = ", code, StringComparison.Ordinal);
    }

    // --- 10. Finding #1: Post-replace DACL failure -> deterministic rollback (StaleGeneration) AND rollback-failure -> Saved+Warning ---

    [Fact]
    public async Task PostReplaceDaclFailureRollsBackFromBackupToStaleGenerationAndNeverLeavesAllowLive()
    {
        var stateDir = CreateTempStateDir(out var root);
        try
        {
            var sealClient = new FakeSealClient(initialGeneration: 0) { StoreKind = SealKeyStoreReadKind.Missing };
            var initial = new DaemonSettings
            {
                Version = DaemonSettings.VersionV2,
                DesktopPermaban = [new DesktopPermabanEntry(SampleBanA, "2026-04-20T12:00:00Z")],
            };
            byte[] gen1Bytes;
            using (var seedWriter = new DaemonSettingsWriter(stateDir, sealClient))
            {
                var seed = await seedWriter.WriteSettingsAsync(null, initial);
                Assert.True(seed.Ok);
                gen1Bytes = seed.WrittenBytes!;
            }

            // Inject a post-replace DACL failure AFTER ReplaceFileW swapped on disk; rollback restores .bak!
            var postDaclFailStore = new WindowsPrivateSettingsFileStore(
                ownerSidProvider: null,
                afterReplaceBeforePostDaclHook: (_, _) => throw new UnauthorizedAccessException("Injected post-replace DACL failure."));
            var sender = new RecordingDesktopListsSender();
            var usageStore = new DesktopUsageStore(stateDir);
            using var writer = new DaemonSettingsWriter(stateDir, sealClient, fileStore: postDaclFailStore);

            var (flow, grant, _) = MintGrantViaPromptFlow("req_postdacl_rb", SampleAppA);
            var outcome = await AlwaysAllowPersistenceCoordinator.ExecuteAsync(
                grant, "req_postdacl_rb", SampleAppA, writer, sender, usageStore);

            Assert.Equal(DesktopAlwaysAllowPersistResult.Failed, outcome.PersistResult);
            Assert.Equal("post-replace-dacl-rolled-back", outcome.ErrorCode);
            Assert.True(outcome.RolledBackToBackup);
            Assert.False(outcome.SentDesktopLists);
            Assert.Empty(sender.SentLists);

            // Disk holds prior generation 1 bytes (no SampleAppA live on disk!) and fails closed as StaleGeneration.
            Assert.Equal(gen1Bytes, File.ReadAllBytes(writer.SettingsPath));
            var readAfter = await writer.ReadSettingsWithSealAsync();
            Assert.True(readAfter.Ok);
            Assert.Equal(DesktopSealVerificationKind.Failed, readAfter.SealVerification.Kind);
            Assert.Equal(DesktopSealFailureReason.StaleGeneration, readAfter.SealVerification.FailureReason);
            Assert.Null(readAfter.ScrubbedBaseline.DesktopAlwaysAllow);

            var effects = flow.PersistenceFinished("req_postdacl_rb", outcome.PersistResult);
            var ans = Assert.Single(effects, e => e.Kind == PromptUIEffectKind.Answer);
            Assert.Equal(OperatorDecision.Approve, ans.Answer!.Decision);
            Assert.Equal(OperatorRemember.Failed, ans.Answer.Remember);
        }
        finally
        {
            CleanupDir(root);
        }
    }

    [Fact]
    public async Task PostReplaceDaclFailureWithFailedRollbackReportsSavedWithWarningAndNeverLiesFailed()
    {
        var stateDir = CreateTempStateDir(out var root);
        try
        {
            var sealClient = new FakeSealClient(initialGeneration: 0) { StoreKind = SealKeyStoreReadKind.Missing };
            var initial = new DaemonSettings
            {
                Version = DaemonSettings.VersionV2,
                DesktopPermaban = [new DesktopPermabanEntry(SampleBanA, "2026-04-20T12:00:00Z")],
            };
            using (var seedWriter = new DaemonSettingsWriter(stateDir, sealClient))
            {
                var seed = await seedWriter.WriteSettingsAsync(null, initial);
                Assert.True(seed.Ok);
            }

            // Inject BOTH post-replace DACL failure AND rollback failure -> new sealed allow remains live on disk!
            var unrollbackableStore = new WindowsPrivateSettingsFileStore(
                ownerSidProvider: null,
                afterReplaceBeforePostDaclHook: (_, _) => throw new UnauthorizedAccessException("Injected post-replace DACL failure."),
                rollbackOverride: (_, _) => false);
            var sender = new RecordingDesktopListsSender();
            var usageStore = new DesktopUsageStore(stateDir);
            using var writer = new DaemonSettingsWriter(stateDir, sealClient, fileStore: unrollbackableStore);

            var (_, grant, _) = MintGrantViaPromptFlow("req_postdacl_warn", SampleAppA);
            var outcome = await AlwaysAllowPersistenceCoordinator.ExecuteAsync(
                grant, "req_postdacl_warn", SampleAppA, writer, sender, usageStore);

            // Must return Saved with non-empty warning code (NEVER lying Remember: Failed while allow is live!).
            Assert.Equal(DesktopAlwaysAllowPersistResult.Saved, outcome.PersistResult);
            Assert.False(string.IsNullOrWhiteSpace(outcome.WarningCode));
            Assert.Equal("post-replace-dacl-warning", outcome.WarningCode);
            var parsedDisk = DaemonSettingsParser.Parse(File.ReadAllBytes(writer.SettingsPath), DoctorFindingPlatform.Windows);
            Assert.True(parsedDisk.IsSuccess);
            Assert.Contains(parsedDisk.Settings!.DesktopAlwaysAllow!, e => e.Id == SampleAppA);
        }
        finally
        {
            CleanupDir(root);
        }
    }

    // --- 11. Finding #2: Catch-all exception safety + concurrent writer-slot swap drain ---

    [Fact]
    public async Task PersistAlwaysAllowMapsEveryExceptionClassToRememberFailedAndAnswersDaemon()
    {
        var stateDir = CreateTempStateDir(out var root);
        try
        {
            var sender = new RecordingDesktopListsSender();
            var usageStore = new DesktopUsageStore(stateDir);
            var sealClient = new FakeSealClient(initialGeneration: 1);

            var cases = new (string ReqId, Func<DaemonSettingsWriter> BuildWriter, string ExpectedCode)[]
            {
                ("req_ex_invop", () => new DaemonSettingsWriter(stateDir, sealClient, fileStore: new ThrowingFileStore(new InvalidOperationException("boom"))), "invalid-operation"),
                ("req_ex_arg", () => new DaemonSettingsWriter(stateDir, sealClient, fileStore: new ThrowingFileStore(new ArgumentException("bad-arg"))), "invalid-argument"),
                ("req_ex_disposed", () => new DaemonSettingsWriter(stateDir, sealClient, fileStore: new ThrowingFileStore(new ObjectDisposedException("writer"))), "writer-disposed"),
                ("req_ex_cancel", () => new DaemonSettingsWriter(stateDir, sealClient, fileStore: new ThrowingFileStore(new OperationCanceledException("cancel"))), "persist-cancelled"),
                ("req_ex_io", () => new DaemonSettingsWriter(stateDir, sealClient, fileStore: new ThrowingFileStore(new IOException("disk"))), "file-replace-failed"),
                ("req_ex_unauth", () => new DaemonSettingsWriter(stateDir, sealClient, fileStore: new ThrowingFileStore(new UnauthorizedAccessException("acl"))), "file-acl-or-reparse-refused"),
                ("req_ex_resolver", () => new DaemonSettingsWriter(stateDir, sealClient, pathResolver: new ThrowingPathResolver(new InvalidOperationException("resolver-fault"))), "invalid-operation"),
            };

            foreach (var (reqId, buildWriter, expectedCode) in cases)
            {
                var (flow, grant, _) = MintGrantViaPromptFlow(reqId, SampleAppA);
                using var writer = buildWriter();
                var outcome = await AlwaysAllowPersistenceCoordinator.ExecuteAsync(
                    grant, reqId, SampleAppA, writer, sender, usageStore);

                Assert.Equal(DesktopAlwaysAllowPersistResult.Failed, outcome.PersistResult);
                Assert.Equal(expectedCode, outcome.ErrorCode);
                Assert.False(outcome.SentDesktopLists);
                Assert.Empty(sender.SentLists);

                var effects = flow.PersistenceFinished(reqId, outcome.PersistResult);
                var ans = Assert.Single(effects, e => e.Kind == PromptUIEffectKind.Answer);
                Assert.Equal(OperatorDecision.Approve, ans.Answer!.Decision);
                Assert.Equal(OperatorRemember.Failed, ans.Answer.Remember);
            }
        }
        finally
        {
            CleanupDir(root);
        }
    }

    [Fact]
    public async Task ConcurrentRefreshSettingsWriterSwapNeverDisposesWriterWithInFlightPersist()
    {
        var stateDir = CreateTempStateDir(out var root);
        try
        {
            var enteredToctou = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var allowProceed = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

            var sealClient1 = new FakeSealClient(initialGeneration: 1);
            var sealClient2 = new FakeSealClient(initialGeneration: 1);
            var writer1 = new DaemonSettingsWriter(
                stateDir,
                sealClient1,
                beforeToctouReReadHook: () =>
                {
                    enteredToctou.TrySetResult();
                    allowProceed.Task.GetAwaiter().GetResult();
                });
            var writer2 = new DaemonSettingsWriter(stateDir, sealClient2);

            using var slot = new ManagedSettingsWriterSlot();
            slot.Swap(writer1);

            var (_, grant, _) = MintGrantViaPromptFlow("req_race_swap", SampleAppA);
            var sender = new RecordingDesktopListsSender();
            var usageStore = new DesktopUsageStore(stateDir);

            // Start in-flight persist holding a lease on writer1.
            var persistTask = Task.Run(async () =>
            {
                using var lease = slot.AcquireLease();
                return await AlwaysAllowPersistenceCoordinator.ExecuteAsync(
                    grant, "req_race_swap", SampleAppA, lease?.Writer, sender, usageStore);
            });

            await enteredToctou.Task.WaitAsync(TimeSpan.FromSeconds(3));

            // Swap in writer2 WHILE writer1 has an active in-flight write!
            slot.Swap(writer2);
            Assert.False(writer1.IsDisposed);

            // Release writer1 to complete its in-flight write cleanly.
            allowProceed.TrySetResult();
            var outcome = await persistTask.WaitAsync(TimeSpan.FromSeconds(5));
            Assert.Equal(DesktopAlwaysAllowPersistResult.Saved, outcome.PersistResult);
            Assert.True(outcome.SentDesktopLists);

            // Once the in-flight lease exited, retired writer1 is disposed automatically while writer2 stays live!
            Assert.True(writer1.IsDisposed);
            Assert.False(writer2.IsDisposed);
        }
        finally
        {
            CleanupDir(root);
        }
    }

    // --- 12. Finding #4: Pipe write serialization + DesktopListsOutOfSync reconnect resend ---

    [Fact]
    public async Task FailedDesktopListsSendStaysOutOfSyncAndResendsAutomaticallyOnReconnect()
    {
        var stateDir = CreateTempStateDir(out var root);
        try
        {
            var sealClient = new FakeSealClient(initialGeneration: 1);
            using var writer = new DaemonSettingsWriter(stateDir, sealClient);
            var disconnectedSender = new RecordingDesktopListsSender { IsReady = false, ShouldSucceed = false };
            var usageStore = new DesktopUsageStore(stateDir);
            var syncTracker = new DesktopListsSyncTracker();

            var (_, grant, _) = MintGrantViaPromptFlow("req_oos_1", SampleAppA);
            var outcome = await AlwaysAllowPersistenceCoordinator.ExecuteAsync(
                grant, "req_oos_1", SampleAppA, writer, disconnectedSender, usageStore, syncTracker: syncTracker);

            // Saved to disk, send failed -> MUST remain DesktopListsOutOfSync == true!
            Assert.Equal(DesktopAlwaysAllowPersistResult.Saved, outcome.PersistResult);
            Assert.False(outcome.SentDesktopLists);
            Assert.True(outcome.DesktopListsOutOfSync);
            Assert.True(syncTracker.DesktopListsOutOfSync);
            Assert.NotNull(syncTracker.PendingLists);

            // Failed reconnect resend MUST keep DesktopListsOutOfSync == true!
            var flakyReconnect = new RecordingDesktopListsSender { IsReady = true, ShouldSucceed = false };
            Assert.False(await syncTracker.FlushPendingAsync(flakyReconnect));
            Assert.True(syncTracker.DesktopListsOutOfSync);

            // Healthy authenticated reconnect automatically resends and clears ONLY after write succeeds!
            var healthyReconnect = new RecordingDesktopListsSender { IsReady = true, ShouldSucceed = true };
            Assert.True(await syncTracker.FlushPendingAsync(healthyReconnect));
            Assert.False(syncTracker.DesktopListsOutOfSync);
            Assert.Null(syncTracker.PendingLists);
            var resent = Assert.Single(healthyReconnect.SentLists);
            Assert.Contains(SampleAppA, resent.AlwaysAllow);
        }
        finally
        {
            CleanupDir(root);
        }
    }

    [WindowsOnlyFact]
    [SupportedOSPlatform("windows")]
    public async Task LiveOperatorPipeSerializesConcurrentWritesAndResendsPendingDesktopListsOnReady()
    {
        await RunLiveConcurrentPipeSerializationAndReconnectTestWin32();
    }

    [SupportedOSPlatform("windows")]
    private static async Task RunLiveConcurrentPipeSerializationAndReconnectTestWin32()
    {
        var ownPid = (uint)Environment.ProcessId;
        await using var server = OperatorPipeServer.CreateAndListen(new OperatorPipeServerOptions(
            Token: PipeTestToken,
            ExpectedDaemonPid: ownPid));

        // Queue pending desktop lists BEFORE ready -> must remain out-of-sync until authenticated reconnect writes them!
        var queuedLists = new OperatorDesktopLists([SampleAppA], [SampleBanA]);
        server.QueuePendingDesktopLists(queuedLists);
        Assert.True(server.DesktopListsOutOfSync);

        var readyTcs = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        server.Ready += () => readyTcs.TrySetResult();

        var leaf = server.PipeName[WindowsSecurityPrimitives.PipePrefix.Length..];
        using var client = new NamedPipeClientStream(".", leaf, PipeDirection.InOut, PipeOptions.Asynchronous);
        await client.ConnectAsync(3_000);
        using var reader = new StreamReader(client, Encoding.UTF8, false, 4096, leaveOpen: true);

        var cNonce = OperatorHandshakeStateMachine.GenerateCsprngNonceHex();
        await client.WriteAsync(OperatorChannelProtocol.EncodeFrame(new Dictionary<string, object?>
        {
            ["type"] = "hello",
            ["nonce"] = cNonce,
            ["browxai"] = "0.29.1",
            ["pid"] = (int)ownPid,
        })!);
        await client.FlushAsync();

        var welcomeLine = await reader.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(3));
        Assert.NotNull(welcomeLine);
        using var wDoc = JsonDocument.Parse(welcomeLine!);
        var sNonce = wDoc.RootElement.GetProperty("nonce").GetString()!;
        var proof = OperatorChannelProtocol.ComputeHandshakeProof(PipeTestToken, OperatorProofRole.Browxai, cNonce, sNonce);
        await client.WriteAsync(OperatorChannelProtocol.EncodeFrame(new Dictionary<string, object?>
        {
            ["type"] = "auth",
            ["proof"] = proof,
        })!);
        await client.FlushAsync();

        // Expect "ready" followed automatically by the queued "desktop-lists" resend!
        var readyLine = await reader.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(3));
        Assert.NotNull(readyLine);
        var autoResentLine = await reader.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(3));
        Assert.NotNull(autoResentLine);
        using (var autoDoc = JsonDocument.Parse(autoResentLine!))
        {
            Assert.Equal("desktop-lists", autoDoc.RootElement.GetProperty("type").GetString());
            Assert.Equal(SampleAppA, autoDoc.RootElement.GetProperty("alwaysAllow")[0].GetString());
        }
        await readyTcs.Task.WaitAsync(TimeSpan.FromSeconds(3));
        Assert.False(server.DesktopListsOutOfSync);

        // Hammer concurrent SendDesktopListsAsync writes in parallel -> every frame must arrive intact (zero interleaving)!
        const int concurrentCount = 12;
        var writeTasks = Enumerable.Range(0, concurrentCount)
            .Select(i => server.SendDesktopListsAsync(new OperatorDesktopLists(
                [$@"path:C:\Tools\App{i:D2}\app{i:D2}.exe"],
                [SampleBanA])))
            .ToArray();

        var receivedFrames = new List<string>();
        for (var i = 0; i < concurrentCount; i++)
        {
            var line = await reader.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(5));
            Assert.NotNull(line);
            using var doc = JsonDocument.Parse(line!);
            Assert.Equal("desktop-lists", doc.RootElement.GetProperty("type").GetString());
            receivedFrames.Add(doc.RootElement.GetProperty("alwaysAllow")[0].GetString()!);
        }

        var results = await Task.WhenAll(writeTasks);
        Assert.All(results, Assert.True);
        Assert.Equal(concurrentCount, receivedFrames.Distinct(StringComparer.OrdinalIgnoreCase).Count());
        Assert.False(server.DesktopListsOutOfSync);
    }

    // --- 13. Finding #6: DesktopUsageStore preserves coalesced pending updates across multi-app flushes ---

    [Fact]
    public void DesktopUsageStoreCoalescedMultiAppUpdatesPreserveAllPendingTimestamps()
    {
        var stateDir = CreateTempStateDir(out var root);
        try
        {
            var t0 = new DateTimeOffset(2026, 4, 20, 12, 0, 0, TimeSpan.Zero);
            var store = new DesktopUsageStore(stateDir, coalesceInterval: TimeSpan.FromSeconds(60));

            // App A first use at t0 -> flushed to disk.
            var r1 = store.RecordUse(SampleAppA, t0, forceWrite: false);
            Assert.True(r1.Ok && r1.FlushedToDisk);

            // App A second use at t0 + 15s -> coalesced in memory (not flushed yet).
            var r2 = store.RecordUse(SampleAppA, t0.AddSeconds(15), forceWrite: false);
            Assert.True(r2.Ok && !r2.FlushedToDisk);

            // App B first use at t0 + 25s -> triggers disk flush, MUST merge pending App A @ t0+15s!
            var r3 = store.RecordUse(SampleAppB, t0.AddSeconds(25), forceWrite: false);
            Assert.True(r3.Ok && r3.FlushedToDisk);

            var diskRead = store.Read();
            Assert.True(diskRead.Ok);
            Assert.Equal(DesktopIdentity.FormatDesktopTimestamp(t0.AddSeconds(15)), diskRead.Usage.Apps[SampleAppA.ToLowerInvariant()]);
            Assert.Equal(DesktopIdentity.FormatDesktopTimestamp(t0.AddSeconds(25)), diskRead.Usage.Apps[SampleAppB.ToLowerInvariant()]);

            // Poisoned pending entry fails cleanly AND quarantines/clears _pendingUpdates so subsequent calls recover!
            store.InjectPendingForTest("Invalid Window Title", t0.AddSeconds(30));
            var bad = store.RecordUse(SampleAppA, t0.AddSeconds(35), forceWrite: true);
            Assert.False(bad.Ok);
            Assert.Equal("invalid-entry", bad.ErrorCode);
            var recovered = store.RecordUse(SampleAppA, t0.AddSeconds(40), forceWrite: true);
            Assert.True(recovered.Ok && recovered.FlushedToDisk);
        }
        finally
        {
            CleanupDir(root);
        }
    }

    // --- 14. Polish round: cross-swap shared lock, stalled pipe timeout, real Win32 rollback failure ---

    private sealed class StalledDesktopListsSender : IOperatorDesktopListsSender
    {
        public bool IsReady => true;
        public bool DesktopListsOutOfSync => true;
        public Task<bool> SendDesktopListsAsync(OperatorDesktopLists lists, CancellationToken ct = default) =>
            new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously).Task;
    }

    [Fact]
    public async Task TwoConcurrentPersistsAcrossWriterSlotSwapSerializeCleanlyWithoutStaleGeneration()
    {
        var stateDir = CreateTempStateDir(out var root);
        try
        {
            var writer1InCritical = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var allowWriter1Finish = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var writer2EnteredBeforeWriter1Done = false;
            var writer1Done = 0;

            var sharedSeal = new FakeSealClient(initialGeneration: 0) { StoreKind = SealKeyStoreReadKind.Missing };
            using var slot = new ManagedSettingsWriterSlot();
            var writer1 = new DaemonSettingsWriter(
                stateDir,
                sharedSeal,
                beforeToctouReReadHook: () =>
                {
                    writer1InCritical.TrySetResult();
                    allowWriter1Finish.Task.GetAwaiter().GetResult();
                    Volatile.Write(ref writer1Done, 1);
                },
                sharedWriteLock: slot.SharedWriteLock);
            var writer2 = new DaemonSettingsWriter(
                stateDir,
                sharedSeal,
                beforeToctouReReadHook: () =>
                {
                    if (Volatile.Read(ref writer1Done) == 0)
                    {
                        writer2EnteredBeforeWriter1Done = true;
                    }
                },
                sharedWriteLock: slot.SharedWriteLock);
            slot.Swap(writer1);

            var (_, grant1, _) = MintGrantViaPromptFlow("req_ser_1", SampleAppA);
            var (_, grant2, _) = MintGrantViaPromptFlow("req_ser_2", SampleAppB);
            var sender = new RecordingDesktopListsSender();
            var usage = new DesktopUsageStore(stateDir);

            var task1 = Task.Run(async () =>
            {
                using var l1 = slot.AcquireLease();
                return await AlwaysAllowPersistenceCoordinator.ExecuteAsync(grant1, "req_ser_1", SampleAppA, l1?.Writer, sender, usage);
            });

            await writer1InCritical.Task.WaitAsync(TimeSpan.FromSeconds(3));
            slot.Swap(writer2);

            var task2 = Task.Run(async () =>
            {
                using var l2 = slot.AcquireLease();
                return await AlwaysAllowPersistenceCoordinator.ExecuteAsync(grant2, "req_ser_2", SampleAppB, l2?.Writer, sender, usage);
            });

            await Task.Delay(50);
            Assert.False(task2.IsCompleted);
            allowWriter1Finish.TrySetResult();

            var r1 = await task1.WaitAsync(TimeSpan.FromSeconds(5));
            var r2 = await task2.WaitAsync(TimeSpan.FromSeconds(5));
            Assert.False(writer2EnteredBeforeWriter1Done);
            Assert.Equal(DesktopAlwaysAllowPersistResult.Saved, r1.PersistResult);
            Assert.Equal(DesktopAlwaysAllowPersistResult.Saved, r2.PersistResult);

            var verified = await writer2.ReadSettingsWithSealAsync();
            Assert.Equal(DesktopSealVerificationKind.Verified, verified.SealVerification.Kind);
            Assert.Equal(2UL, verified.ParsedSettings!.DesktopListsGeneration);
            Assert.Contains(verified.ParsedSettings.DesktopAlwaysAllow!, e => e.Id == SampleAppA);
            Assert.Contains(verified.ParsedSettings.DesktopAlwaysAllow!, e => e.Id == SampleAppB);
        }
        finally
        {
            CleanupDir(root);
        }
    }

    [Fact]
    public async Task StalledPipeSendTimesOutCleanlyWithoutDeadlockingPersistenceFinished()
    {
        var stateDir = CreateTempStateDir(out var root);
        try
        {
            var sealClient = new FakeSealClient(initialGeneration: 1);
            using var writer = new DaemonSettingsWriter(stateDir, sealClient);
            var stalledSender = new StalledDesktopListsSender();
            var usage = new DesktopUsageStore(stateDir);
            var syncTracker = new DesktopListsSyncTracker();

            var (flow, grant, _) = MintGrantViaPromptFlow("req_stall", SampleAppA);
            var sw = Stopwatch.StartNew();
            var outcome = await AlwaysAllowPersistenceCoordinator.ExecuteAsync(
                grant,
                "req_stall",
                SampleAppA,
                writer,
                stalledSender,
                usage,
                syncTracker: syncTracker,
                sendDesktopListsTimeout: TimeSpan.FromMilliseconds(50));
            sw.Stop();

            Assert.True(sw.Elapsed < TimeSpan.FromSeconds(2), $"Stalled send took too long: {sw.Elapsed}");
            Assert.Equal(DesktopAlwaysAllowPersistResult.Saved, outcome.PersistResult);
            Assert.False(outcome.SentDesktopLists);
            Assert.True(outcome.DesktopListsOutOfSync);
            Assert.True(syncTracker.DesktopListsOutOfSync);

            var effects = flow.PersistenceFinished("req_stall", outcome.PersistResult);
            var ans = Assert.Single(effects, e => e.Kind == PromptUIEffectKind.Answer);
            Assert.Equal(OperatorDecision.Approve, ans.Answer!.Decision);
            Assert.Equal(OperatorRemember.Saved, ans.Answer.Remember);

            // Reconnect resend uses fresh verified lists ONCE and clears tracker.
            var freshSender = new RecordingDesktopListsSender();
            var flushed = await syncTracker.FlushPendingAsync(
                freshSender,
                resolveFreshLists: _ => Task.FromResult<OperatorDesktopLists?>(new OperatorDesktopLists([SampleAppA], [SampleBanA, SampleBanB])));
            Assert.True(flushed);
            Assert.False(syncTracker.DesktopListsOutOfSync);
            var sent = Assert.Single(freshSender.SentLists);
            Assert.Contains(SampleBanB, sent.Permaban);

            // Second flush is a no-op (sent ONCE only).
            Assert.True(await syncTracker.FlushPendingAsync(freshSender));
            Assert.Single(freshSender.SentLists);
        }
        finally
        {
            CleanupDir(root);
        }
    }

    [WindowsOnlyFact]
    [SupportedOSPlatform("windows")]
    public async Task LiveWin32LockedBackupPreventsRollbackAndReportsSavedWithWarning()
    {
        var stateDir = CreateTempStateDir(out var root);
        FileStream? bakLock = null;
        try
        {
            var sealClient = new FakeSealClient(initialGeneration: 0) { StoreKind = SealKeyStoreReadKind.Missing };
            var initial = new DaemonSettings
            {
                Version = DaemonSettings.VersionV2,
                DesktopPermaban = [new DesktopPermabanEntry(SampleBanA, "2026-04-20T12:00:00Z")],
            };
            using (var seedWriter = new DaemonSettingsWriter(stateDir, sealClient))
            {
                Assert.True((await seedWriter.WriteSettingsAsync(null, initial)).Ok);
            }

            // Real Win32 rollback failure: lock .bak exclusively (FileShare.None) right after ReplaceFileW
            // so real MoveFileExW rollback fails without any test override!
            var realRollbackFailStore = new WindowsPrivateSettingsFileStore(
                ownerSidProvider: null,
                afterReplaceBeforePostDaclHook: (_, bakPath) =>
                {
                    if (bakPath is not null && File.Exists(bakPath))
                    {
                        bakLock = new FileStream(bakPath, FileMode.Open, FileAccess.ReadWrite, FileShare.None);
                    }
                    throw new UnauthorizedAccessException("Injected post-replace DACL failure with locked .bak.");
                });

            using var writer = new DaemonSettingsWriter(stateDir, sealClient, fileStore: realRollbackFailStore);
            var (_, grant, _) = MintGrantViaPromptFlow("req_win32_rb_fail", SampleAppA);
            var outcome = await AlwaysAllowPersistenceCoordinator.ExecuteAsync(
                grant, "req_win32_rb_fail", SampleAppA, writer, new RecordingDesktopListsSender(), new DesktopUsageStore(stateDir));

            Assert.Equal(DesktopAlwaysAllowPersistResult.Saved, outcome.PersistResult);
            Assert.Equal("post-replace-dacl-warning", outcome.WarningCode);
            var parsedDisk = DaemonSettingsParser.Parse(File.ReadAllBytes(writer.SettingsPath), DoctorFindingPlatform.Windows);
            Assert.True(parsedDisk.IsSuccess);
            Assert.Contains(parsedDisk.Settings!.DesktopAlwaysAllow!, e => e.Id == SampleAppA);
        }
        finally
        {
            bakLock?.Dispose();
            CleanupDir(root);
        }
    }

    [Fact]
    public async Task EveryUnhealthySealStoreStateDisablesAlwaysAllowOfferAndRefusesP8Persist()
    {
        // 1. AlwaysAllowOfferRuntimeGate refuses EVERY non-HealthyCngKsp state even when DesktopAppsPane is wired.
        var unhealthyStates = new[]
        {
            SealStoreHealthState.DpapiFallbackDegraded,
            SealStoreHealthState.DeleteBothFailClosed,
            SealStoreHealthState.LockedFailClosed,
            SealStoreHealthState.MissingOrUnreadableFailClosed,
        };
        foreach (var state in unhealthyStates)
        {
            Assert.False(AlwaysAllowOfferRuntimeGate.Evaluate(
                desktopAppsPaneWired: true,
                sealStoreHealth: state,
                isConfigReadOnly: false));
        }

        // 2. PersistAlwaysAllowAsync refuses DpapiFallback, DeleteBoth, StaleGeneration, Locked, AND Unreadable!
        // (a) DpapiFallback
        var dirDpapi = CreateTempStateDir(out var rootDpapi);
        try
        {
            var dpapiClient = new FakeSealClient(initialGeneration: 1)
            {
                StoreKind = SealKeyStoreReadKind.Present,
                Strength = SealKeyStrength.DpapiFallback,
            };
            using var writer = new DaemonSettingsWriter(dirDpapi, dpapiClient);
            var (_, grant, _) = MintGrantViaPromptFlow("req_dpapi", SampleAppA);
            var res = await writer.PersistAlwaysAllowAsync(grant, "req_dpapi", SampleAppA);
            Assert.Equal(DesktopAlwaysAllowPersistResult.Failed, res.Result);
            Assert.Equal("seal-dpapi-fallback-degraded", res.ErrorCode);
            Assert.Equal(0, dpapiClient.WriteCallCount);
            Assert.Equal(0, dpapiClient.RotateCallCount);
        }
        finally { CleanupDir(rootDpapi); }

        // (b) DeleteBoth
        var dirDeleteBoth = CreateTempStateDir(out var rootDeleteBoth);
        try
        {
            var delClient = new FakeSealClient(initialGeneration: 0)
            {
                StoreKind = SealKeyStoreReadKind.Missing,
                Strength = SealKeyStrength.CngKsp,
                DeleteBothKeysPresent = true,
            };
            using var writer = new DaemonSettingsWriter(dirDeleteBoth, delClient);
            var (_, grant, _) = MintGrantViaPromptFlow("req_delboth", SampleAppA);
            var res = await writer.PersistAlwaysAllowAsync(grant, "req_delboth", SampleAppA);
            Assert.Equal(DesktopAlwaysAllowPersistResult.Failed, res.Result);
            Assert.Equal("seal-delete-both-reset-required", res.ErrorCode);
            Assert.Equal(0, delClient.WriteCallCount);
        }
        finally { CleanupDir(rootDeleteBoth); }

        // (c) StaleGeneration (on-disk generation 1 while store advanced to generation 3)
        var dirStale = CreateTempStateDir(out var rootStale);
        try
        {
            var staleClient = new FakeSealClient(initialGeneration: 0) { StoreKind = SealKeyStoreReadKind.Missing };
            using (var seedWriter = new DaemonSettingsWriter(dirStale, staleClient))
            {
                var seed = await seedWriter.WriteSettingsAsync(null, new DaemonSettings
                {
                    Version = DaemonSettings.VersionV2,
                    DesktopPermaban = [new DesktopPermabanEntry(SampleBanA, "2026-04-20T12:00:00Z")],
                });
                Assert.True(seed.Ok, seed.ErrorCode);
            }
            // Advance seal store generation without updating daemon-settings.json.
            await staleClient.WriteSealAsync(VerifiedPermabanSet.Empty);
            await staleClient.WriteSealAsync(VerifiedPermabanSet.Empty);
            var writesBefore = staleClient.WriteCallCount;

            using var writer = new DaemonSettingsWriter(dirStale, staleClient);
            var (_, grant, _) = MintGrantViaPromptFlow("req_stale", SampleAppA);
            var res = await writer.PersistAlwaysAllowAsync(grant, "req_stale", SampleAppA);
            Assert.Equal(DesktopAlwaysAllowPersistResult.Failed, res.Result);
            Assert.Equal("seal-stale-generation", res.ErrorCode);
            Assert.Equal(writesBefore, staleClient.WriteCallCount);
        }
        finally { CleanupDir(rootStale); }

        // (d) Locked
        var dirLocked = CreateTempStateDir(out var rootLocked);
        try
        {
            var lockedClient = new FakeSealClient(initialGeneration: 1) { StoreKind = SealKeyStoreReadKind.Locked };
            using var writer = new DaemonSettingsWriter(dirLocked, lockedClient);
            var (_, grant, _) = MintGrantViaPromptFlow("req_locked", SampleAppA);
            var res = await writer.PersistAlwaysAllowAsync(grant, "req_locked", SampleAppA);
            Assert.Equal(DesktopAlwaysAllowPersistResult.Failed, res.Result);
            Assert.Equal("seal-store-locked", res.ErrorCode);
            Assert.Equal(0, lockedClient.WriteCallCount);
        }
        finally { CleanupDir(rootLocked); }

        // (e) Unreadable
        var dirUnreadable = CreateTempStateDir(out var rootUnreadable);
        try
        {
            var unreadableClient = new FakeSealClient(initialGeneration: 1) { StoreKind = SealKeyStoreReadKind.Unreadable };
            using var writer = new DaemonSettingsWriter(dirUnreadable, unreadableClient);
            var (_, grant, _) = MintGrantViaPromptFlow("req_unreadable", SampleAppA);
            var res = await writer.PersistAlwaysAllowAsync(grant, "req_unreadable", SampleAppA);
            Assert.Equal(DesktopAlwaysAllowPersistResult.Failed, res.Result);
            Assert.Equal("seal-store-unreadable", res.ErrorCode);
            Assert.Equal(0, unreadableClient.WriteCallCount);
        }
        finally { CleanupDir(rootUnreadable); }
    }

    [Fact]
    public async Task PostWriteCoordinatorIsolatesExceptionsAndSetsDaemonRestartedOnlyWhenStartSucceeds()
    {
        // 1. Exception during daemon stop/start never throws and reports DaemonRestarted=false, PostWriteFailed=true.
        var stopThrew = await SettingsSavePostActionCoordinator.ExecuteAsync(
            restartDaemon: true,
            isDaemonRunning: () => true,
            isShuttingDown: () => false,
            stopDaemonAsync: () => throw new IOException("stop boom"),
            startDaemonAsync: () => Task.FromResult(DaemonStartResult.Started),
            updatedDesktopLists: null,
            sendDesktopListsAsync: null,
            syncTracker: null,
            onSyncStateChanged: null,
            sendTimeout: TimeSpan.FromSeconds(1));
        Assert.False(stopThrew.DaemonRestarted);
        Assert.False(stopThrew.LivePushed);
        Assert.True(stopThrew.PostWriteFailed);

        // 2. A failed start MUST NOT report DaemonRestarted=true.
        var startFailed = await SettingsSavePostActionCoordinator.ExecuteAsync(
            restartDaemon: true,
            isDaemonRunning: () => true,
            isShuttingDown: () => false,
            stopDaemonAsync: () => Task.CompletedTask,
            startDaemonAsync: () => Task.FromResult(DaemonStartResult.Failed),
            updatedDesktopLists: null,
            sendDesktopListsAsync: null,
            syncTracker: null,
            onSyncStateChanged: null,
            sendTimeout: TimeSpan.FromSeconds(1));
        Assert.False(startFailed.DaemonRestarted);
        Assert.True(startFailed.PostWriteFailed);

        // A cancelled start is neither a restart nor a failure.
        var startCancelled = await SettingsSavePostActionCoordinator.ExecuteAsync(
            restartDaemon: true,
            isDaemonRunning: () => true,
            isShuttingDown: () => false,
            stopDaemonAsync: () => Task.CompletedTask,
            startDaemonAsync: () => Task.FromResult(DaemonStartResult.Cancelled),
            updatedDesktopLists: null,
            sendDesktopListsAsync: null,
            syncTracker: null,
            onSyncStateChanged: null,
            sendTimeout: TimeSpan.FromSeconds(1));
        Assert.False(startCancelled.DaemonRestarted);
        Assert.False(startCancelled.PostWriteFailed);

        // 3. A successful start reports DaemonRestarted=true.
        var startOk = await SettingsSavePostActionCoordinator.ExecuteAsync(
            restartDaemon: true,
            isDaemonRunning: () => true,
            isShuttingDown: () => false,
            stopDaemonAsync: () => Task.CompletedTask,
            startDaemonAsync: () => Task.FromResult(DaemonStartResult.Started),
            updatedDesktopLists: null,
            sendDesktopListsAsync: null,
            syncTracker: null,
            onSyncStateChanged: null,
            sendTimeout: TimeSpan.FromSeconds(1));
        Assert.True(startOk.DaemonRestarted);
        Assert.False(startOk.PostWriteFailed);

        // 4. Exception during live SendDesktopListsAsync never throws and leaves tracker out-of-sync.
        var tracker = new DesktopListsSyncTracker();
        var lists = new OperatorDesktopLists([SampleAppA], [SampleBanA]);
        var pushThrew = await SettingsSavePostActionCoordinator.ExecuteAsync(
            restartDaemon: false,
            isDaemonRunning: () => true,
            isShuttingDown: () => false,
            stopDaemonAsync: () => Task.CompletedTask,
            startDaemonAsync: () => Task.FromResult(DaemonStartResult.Started),
            updatedDesktopLists: lists,
            sendDesktopListsAsync: (_, _) => throw new IOException("pipe broken"),
            syncTracker: tracker,
            onSyncStateChanged: null,
            sendTimeout: TimeSpan.FromSeconds(1));
        Assert.False(pushThrew.LivePushed);
        Assert.True(pushThrew.PostWriteFailed);
        Assert.True(tracker.DesktopListsOutOfSync);
    }

    [Fact]
    public void DesktopPromptProbeGateAbortsOnDisconnectOrDismissAndStaysStrictlyBounded()
    {
        var gate = new DesktopPromptProbeGate();

        // 1. Non-probing dismissals never accumulate in memory.
        for (var i = 0; i < 200; i++)
        {
            gate.MarkDismissed($"req_normal_{i}");
        }
        Assert.Equal(0, gate.InFlightCount);
        Assert.Equal(0, gate.DismissedWhileProbingCount);

        // 2. Dismissing while a probe is in flight aborts presentation and cleans up tracking sets.
        var gen1 = gate.BeginProbe("req_dismiss_mid_probe");
        gate.MarkDismissed("req_dismiss_mid_probe");
        Assert.False(gate.TryCompleteProbe("req_dismiss_mid_probe", gen1));
        Assert.Equal(0, gate.InFlightCount);
        Assert.Equal(0, gate.DismissedWhileProbingCount);

        // 3. Disconnect / daemon restart during an in-flight probe increments generation and aborts stale request.
        var gen2 = gate.BeginProbe("req_disconnect_mid_probe");
        gate.OnConnectionReset();
        Assert.True(gate.ConnectionGeneration > gen2);
        Assert.False(gate.TryCompleteProbe("req_disconnect_mid_probe", gen2));
        Assert.Equal(0, gate.InFlightCount);
        Assert.Equal(0, gate.DismissedWhileProbingCount);

        // 4. Normal probe on matching generation completes cleanly and clears tracking sets.
        var gen3 = gate.BeginProbe("req_ok");
        Assert.True(gate.TryCompleteProbe("req_ok", gen3));
        Assert.Equal(0, gate.InFlightCount);
        Assert.Equal(0, gate.DismissedWhileProbingCount);
    }
}
