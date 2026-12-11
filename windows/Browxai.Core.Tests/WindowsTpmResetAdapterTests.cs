#nullable enable

using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Runtime.Versioning;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using Browxai.Core;
using Browxai.Platform.Windows;
using Xunit;

namespace Browxai.Core.Tests;

/// <summary>
/// Unit and adapter tests for RFC 0028 Slice W3b2:
/// <see cref="HelperSealClient.ResetKeyFamilyAsync"/>, <see cref="HelperSealClient.GetStatusAsync"/>
/// MSIX key ACL posture reporting, single-use <see cref="OwnerAuthProof"/> enforcement,
/// and zero-unenforced-ban preservation across delete-both TPM key-family reset (S5, S7, S9).
/// </summary>
public sealed class WindowsTpmResetAdapterTests
{
    private sealed class StubOwnerAuthenticator(OwnerAuthenticationResult result) : IOwnerAuthenticator
    {
        public OwnerAuthenticationResult Authenticate(string reason) => result;
    }

    private sealed class RecordingSealRunner(
        Func<string, string, IReadOnlyDictionary<string, string>, TimeSpan, HelperCommandExecutionResult> handler)
        : IHelperSealProcessRunner
    {
        public List<(string Command, string Stdin, IReadOnlyDictionary<string, string> Env, TimeSpan Timeout)> Calls { get; } = [];

        public Task<HelperCommandExecutionResult> RunFixedCommandAsync(
            string stagedHelperPath,
            string fixedSubcommand,
            string stdinJson,
            IReadOnlyDictionary<string, string> scrubbedEnv,
            TimeSpan timeout,
            CancellationToken ct = default)
        {
            Calls.Add((fixedSubcommand, stdinJson, scrubbedEnv, timeout));
            return Task.FromResult(handler(fixedSubcommand, stdinJson, scrubbedEnv, timeout));
        }
    }

    private static TpmResetObservedStatus DeleteBothObservedStatus(
        IReadOnlyList<string>? onDiskBans = null,
        IReadOnlyList<string>? envBans = null) =>
        new(
            SealKeyFilePresent: false,
            PermabanMirrorFilePresent: false,
            TpmAuthKeysPresent: true,
            TpmProbeState: "available",
            HighestAuthKeyGeneration: 4,
            KeyStrength: SealKeyStrength.CngKsp,
            OnDiskPermabanIds: onDiskBans ?? [@"path:C:\Tools\Banned\on-disk-ban.exe"],
            InheritedEnvPermabanIds: envBans ?? [@"path:C:\Tools\Banned\env-ban.exe"]);

    private static (TpmResetDialogSession Session, TpmResetAuthorizationPlan Plan) PrepareValidResetPlan(
        ref long nowMs,
        TpmResetObservedStatus status)
    {
        var currentMs = nowMs;
        var sm = new TpmResetStateMachine(() => currentMs);
        var open = sm.OpenDialog(status);
        Assert.True(open.IsSuccess, open.RefusalCode);
        var session = open.Session!;
        currentMs += TpmResetStateMachine.AccidentalClickGuardMs + 50;
        var prep = sm.PrepareResetPlan(session.DialogNonceHex, status);
        Assert.True(prep.IsSuccess, prep.RefusalCode);
        nowMs = currentMs;
        return (session, prep.Plan!);
    }

    [Fact]
    public async Task ResetKeyFamilyAsyncRefusesMissingCancelledExpiredMismatchedAndReplayedProofsWithZeroHelperCalls()
    {
        long nowMs = 10_000;
        var status = DeleteBothObservedStatus();
        var (session, plan) = PrepareValidResetPlan(ref nowMs, status);

        var runner = new RecordingSealRunner((_, _, _, _) =>
            throw new InvalidOperationException("Helper must never be invoked when OwnerAuthProof is invalid."));
        var client = new HelperSealClient("staged.exe", runner);

        // 1. Missing (null) proof fails closed with zero helper calls.
        var missing = await client.ResetKeyFamilyAsync(null, plan);
        Assert.False(missing.Ok);
        Assert.Equal("owner-auth-required", missing.ErrorCode);
        Assert.Empty(runner.Calls);

        // 2. Cancelled authentication mints no proof -> fails closed with zero helper calls.
        var cancelledAuth = OwnerAuthAndGateModel.AuthenticateForOwnerProof(
            new StubOwnerAuthenticator(OwnerAuthenticationResult.Cancelled),
            "Reset TPM seal key family",
            session.ResetDigest,
            monotonicNowMs: () => nowMs);
        Assert.False(cancelledAuth.IsAuthenticated);
        Assert.Null(cancelledAuth.Proof);
        var cancelled = await client.ResetKeyFamilyAsync(cancelledAuth.Proof, plan);
        Assert.False(cancelled.Ok);
        Assert.Equal("owner-auth-required", cancelled.ErrorCode);
        Assert.Empty(runner.Calls);

        // 3. Mismatched digest fails closed with zero helper calls and leaves proof unconsumed.
        var wrongDigestProof = OwnerAuthAndGateModel.AuthenticateForOwnerProof(
            new StubOwnerAuthenticator(OwnerAuthenticationResult.Authenticated),
            "Reset TPM seal key family",
            new string('a', 64),
            monotonicNowMs: () => nowMs).Proof!;
        var mismatched = await client.ResetKeyFamilyAsync(wrongDigestProof, plan);
        Assert.False(mismatched.Ok);
        Assert.Equal("owner-auth-invalid", mismatched.ErrorCode);
        Assert.False(wrongDigestProof.IsConsumed);
        Assert.Empty(runner.Calls);

        // 4. Expired (> 60 s monotonic) proof fails closed with zero helper calls.
        var expiredProof = OwnerAuthAndGateModel.AuthenticateForOwnerProof(
            new StubOwnerAuthenticator(OwnerAuthenticationResult.Authenticated),
            "Reset TPM seal key family",
            session.ResetDigest,
            monotonicNowMs: () => nowMs).Proof!;
        nowMs += OwnerAuthProof.DefaultTtlMs + 1;
        var expired = await client.ResetKeyFamilyAsync(expiredProof, plan);
        Assert.False(expired.Ok);
        Assert.Equal("owner-auth-invalid", expired.ErrorCode);
        Assert.Empty(runner.Calls);

        // 5. Already-consumed / replayed proof fails closed with zero helper calls.
        var consumedProof = OwnerAuthAndGateModel.AuthenticateForOwnerProof(
            new StubOwnerAuthenticator(OwnerAuthenticationResult.Authenticated),
            "Reset TPM seal key family",
            session.ResetDigest,
            monotonicNowMs: () => nowMs).Proof!;
        Assert.True(consumedProof.Consume(session.ResetDigest));
        var replayed = await client.ResetKeyFamilyAsync(consumedProof, plan);
        Assert.False(replayed.Ok);
        Assert.Equal("owner-auth-invalid", replayed.ErrorCode);
        Assert.Empty(runner.Calls);

        // 6. Malformed authorization plans refuse before consuming a valid proof or invoking helper.
        var validProof = OwnerAuthAndGateModel.AuthenticateForOwnerProof(
            new StubOwnerAuthenticator(OwnerAuthenticationResult.Authenticated),
            "Reset TPM seal key family",
            session.ResetDigest,
            monotonicNowMs: () => nowMs).Proof!;

        var badPlans = new[]
        {
            plan with { FixedHelperSubcommand = "seal-delete" },
            plan with { ExpectedResetDigest = "not-a-sha256-hex" },
            plan with { UnverifiedBansPreserved = false },
        };
        foreach (var badPlan in badPlans)
        {
            var badRes = await client.ResetKeyFamilyAsync(validProof, badPlan);
            Assert.False(badRes.Ok);
            Assert.Equal("invalid-reset-plan", badRes.ErrorCode);
        }
        Assert.False(validProof.IsConsumed);
        Assert.Empty(runner.Calls);
    }

    [Fact]
    public async Task ResetKeyFamilyAsyncExecutesFixedSubcommandScrubsEnvAndMapsOutcomesAccurately()
    {
        var inheritedEnv = new Dictionary<string, string>(StringComparer.Ordinal)
        {
            ["PATH"] = @"C:\Windows\System32",
            ["NODE_OPTIONS"] = "--require evil.js",
            ["BROWX_OPERATOR_TOKEN"] = "secret-token-must-be-stripped",
            ["BROWX_DESKTOP_HELPER_PATH"] = @"C:\evil\helper.exe",
        };

        // 1. Happy path: TpmResetStateMachine -> OwnerAuthProof -> HelperSealClient.ResetKeyFamilyAsync
        long nowMs = 20_000;
        var status = DeleteBothObservedStatus();
        var (session, plan) = PrepareValidResetPlan(ref nowMs, status);
        var proof = OwnerAuthAndGateModel.AuthenticateForOwnerProof(
            new StubOwnerAuthenticator(OwnerAuthenticationResult.Authenticated),
            "Reset TPM seal key family",
            session.ResetDigest,
            monotonicNowMs: () => nowMs).Proof!;

        var okRunner = new RecordingSealRunner((cmd, stdin, env, timeout) =>
        {
            Assert.Equal("seal-reset-family", cmd);
            Assert.Equal("{\"version\":1}", stdin);
            Assert.Equal(HelperSealClient.DefaultResetTimeout, timeout);
            Assert.False(env.ContainsKey("NODE_OPTIONS"));
            Assert.False(env.ContainsKey("BROWX_OPERATOR_TOKEN"));
            Assert.False(env.ContainsKey("BROWX_DESKTOP_HELPER_PATH"));
            return new HelperCommandExecutionResult(
                0,
                """{"version":1,"command":"seal-reset-family","ok":true,"deletedKeyCount":3,"challengedGeneration":4,"uiProtectedKeySigned":true,"partialReset":false,"keyAclPosture":"msix-package-acl"}""",
                "");
        });
        var okClient = new HelperSealClient("staged.exe", okRunner, inheritedEnv);
        var okResult = await okClient.ResetKeyFamilyAsync(proof, plan);
        Assert.True(okResult.Ok, okResult.ErrorCode);
        Assert.True(proof.IsConsumed);
        Assert.True(okResult.UiProtectedKeySigned);
        Assert.False(okResult.PartialReset);
        Assert.False(okResult.Indeterminate);
        Assert.Equal(3, okResult.DeletedKeyCount);
        Assert.Equal(4UL, okResult.ChallengedGeneration);
        Assert.Equal("msix-package-acl", okResult.KeyAclPosture);
        Assert.Null(okResult.ErrorCode);
        Assert.Single(okRunner.Calls);

        // Replaying the exact same proof immediately fails closed with zero additional helper calls!
        var replay = await okClient.ResetKeyFamilyAsync(proof, plan);
        Assert.False(replay.Ok);
        Assert.Equal("owner-auth-invalid", replay.ErrorCode);
        Assert.Single(okRunner.Calls);

        // 2. Helper error codes, uiProtectedKeySigned=false refusal (preserving DeletedKeyCount!),
        //    partial reset, indeterminate timeout-before-delete, and transport errors map accurately.
        var failureCases = new (HelperCommandExecutionResult Exec, string ExpectedError, string ExpectedPosture, int ExpectedDeleted, bool ExpectedPartial, bool ExpectedUiSigned, bool ExpectedIndeterminate)[]
        {
            (
                // ok=true with uiProtectedKeySigned=false MUST fail closed AND preserve helper's DeletedKeyCount!
                new HelperCommandExecutionResult(
                    0,
                    """{"version":1,"command":"seal-reset-family","ok":true,"deletedKeyCount":3,"challengedGeneration":4,"uiProtectedKeySigned":false,"keyAclPosture":"unpackaged-same-user"}""",
                    ""),
                "seal-user-presence-required",
                "unpackaged-same-user",
                3,
                true,
                false,
                false
            ),
            (
                // ok=true with missing uiProtectedKeySigned MUST fail closed AND preserve helper's DeletedKeyCount!
                new HelperCommandExecutionResult(
                    0,
                    """{"version":1,"command":"seal-reset-family","ok":true,"deletedKeyCount":3,"challengedGeneration":4,"keyAclPosture":"unpackaged-same-user"}""",
                    ""),
                "seal-user-presence-required",
                "unpackaged-same-user",
                3,
                true,
                false,
                false
            ),
            (
                new HelperCommandExecutionResult(
                    1,
                    """{"version":1,"command":"seal-reset-family","ok":false,"deletedKeyCount":0,"uiProtectedKeySigned":false,"partialReset":false,"keyAclPosture":"unpackaged-same-user","errorCode":"seal-reset-not-required"}""",
                    ""),
                "seal-reset-not-required",
                "unpackaged-same-user",
                0,
                false,
                false,
                false
            ),
            (
                new HelperCommandExecutionResult(
                    1,
                    """{"version":1,"command":"seal-reset-family","ok":false,"deletedKeyCount":0,"uiProtectedKeySigned":false,"partialReset":false,"keyAclPosture":"unpackaged-same-user","errorCode":"seal-provider-unavailable"}""",
                    ""),
                "seal-provider-unavailable",
                "unpackaged-same-user",
                0,
                false,
                false,
                false
            ),
            (
                new HelperCommandExecutionResult(
                    1,
                    """{"version":1,"command":"seal-reset-family","ok":false,"deletedKeyCount":0,"uiProtectedKeySigned":false,"partialReset":false,"keyAclPosture":"unpackaged-same-user","errorCode":"seal-user-presence-required"}""",
                    ""),
                "seal-user-presence-required",
                "unpackaged-same-user",
                0,
                false,
                false,
                false
            ),
            (
                // Partial delete failure preserves real DeletedKeyCount + PartialReset=true!
                new HelperCommandExecutionResult(
                    1,
                    """{"version":1,"command":"seal-reset-family","ok":false,"deletedKeyCount":2,"challengedGeneration":4,"uiProtectedKeySigned":true,"partialReset":true,"keyAclPosture":"unpackaged-same-user","errorCode":"seal-reset-partial"}""",
                    ""),
                "seal-reset-partial",
                "unpackaged-same-user",
                2,
                true,
                true,
                false
            ),
            (
                // Timeout before/during delete kills helper -> reports Indeterminate=true (NOT PartialReset)!
                new HelperCommandExecutionResult(-1, "", "helper-timeout", TimedOut: true),
                "seal-reset-indeterminate-timeout",
                "unknown",
                0,
                false,
                false,
                true
            ),
            (
                new HelperCommandExecutionResult(-1, "", "helper-output-overflow", OutputOverflow: true),
                "helper-seal-output-overflow",
                "unknown",
                0,
                false,
                false,
                false
            ),
            (
                new HelperCommandExecutionResult(-1, "", "helper-staged-digest-mismatch"),
                "helper-staged-digest-mismatch",
                "unknown",
                0,
                false,
                false,
                false
            ),
            (
                new HelperCommandExecutionResult(0, "not-valid-json", ""),
                "helper-seal-malformed-response",
                "unknown",
                0,
                false,
                false,
                false
            ),
            (
                // Claims ok=true, uiProtectedKeySigned=true with deletedKeyCount=0 -> refused fail-closed as malformed!
                new HelperCommandExecutionResult(
                    0,
                    """{"version":1,"command":"seal-reset-family","ok":true,"deletedKeyCount":0,"challengedGeneration":4,"uiProtectedKeySigned":true,"keyAclPosture":"unpackaged-same-user"}""",
                    ""),
                "helper-seal-malformed-response",
                "unpackaged-same-user",
                0,
                false,
                true,
                false
            ),
        };

        foreach (var (execResult, expectedError, expectedPosture, expectedDeleted, expectedPartial, expectedUiSigned, expectedIndeterminate) in failureCases)
        {
            nowMs += 1_000;
            var (caseSession, casePlan) = PrepareValidResetPlan(ref nowMs, status);
            var caseProof = OwnerAuthAndGateModel.AuthenticateForOwnerProof(
                new StubOwnerAuthenticator(OwnerAuthenticationResult.Authenticated),
                "Reset TPM seal key family",
                caseSession.ResetDigest,
                monotonicNowMs: () => nowMs).Proof!;
            var caseRunner = new RecordingSealRunner((_, _, _, _) => execResult);
            var caseRes = await new HelperSealClient("staged.exe", caseRunner, inheritedEnv)
                .ResetKeyFamilyAsync(caseProof, casePlan);
            Assert.False(caseRes.Ok);
            Assert.Equal(expectedError, caseRes.ErrorCode);
            Assert.Equal(expectedPosture, caseRes.KeyAclPosture);
            Assert.Equal(expectedDeleted, caseRes.DeletedKeyCount);
            Assert.Equal(expectedPartial, caseRes.PartialReset);
            Assert.Equal(expectedUiSigned, caseRes.UiProtectedKeySigned);
            Assert.Equal(expectedIndeterminate, caseRes.Indeterminate);
            Assert.Single(caseRunner.Calls);
        }
    }

    [Fact]
    public async Task ResetKeyFamilyAsyncReportsIndeterminateTimeoutWhenHelperKilledBeforeDelete()
    {
        long nowMs = 30_000;
        var status = DeleteBothObservedStatus();
        var (session, plan) = PrepareValidResetPlan(ref nowMs, status);
        var proof = OwnerAuthAndGateModel.AuthenticateForOwnerProof(
            new StubOwnerAuthenticator(OwnerAuthenticationResult.Authenticated),
            "Reset TPM seal key family",
            session.ResetDigest,
            monotonicNowMs: () => nowMs).Proof!;

        var timeoutRunner = new RecordingSealRunner((_, _, _, _) =>
            new HelperCommandExecutionResult(-1, "", "helper-timeout", TimedOut: true));
        var client = new HelperSealClient("staged.exe", timeoutRunner, timeout: TimeSpan.FromMilliseconds(150));

        var res = await client.ResetKeyFamilyAsync(proof, plan);
        Assert.False(res.Ok);
        Assert.True(res.Indeterminate);
        Assert.False(res.PartialReset);
        Assert.False(res.UiProtectedKeySigned);
        Assert.Equal(0, res.DeletedKeyCount);
        Assert.Equal("seal-reset-indeterminate-timeout", res.ErrorCode);
        Assert.True(proof.IsConsumed);
        Assert.Single(timeoutRunner.Calls);
    }

    [Fact]
    public async Task GetStatusAsyncSurfacesKeyAclPostureAndProjectsToTpmResetObservedStatus()
    {
        // 1. Delete-both packaged posture reported by seal-status.
        var packagedRunner = new RecordingSealRunner((cmd, stdin, _, _) =>
        {
            Assert.Equal("seal-status", cmd);
            Assert.Equal("{\"version\":1}", stdin);
            return new HelperCommandExecutionResult(
                1,
                """{"version":1,"command":"seal-status","ok":false,"tpmAvailable":true,"tpmProbeState":"available","keyAclPosture":"msix-package-acl","storePresent":false,"mirrorPresent":false,"tpmAuthKeysPresent":true,"highestAuthKeyGeneration":7,"verifiedPermaban":[],"unverifiedPermaban":[],"errorCode":"locked-seal-store"}""",
                "");
        });
        var packaged = await new HelperSealClient("staged.exe", packagedRunner).GetStatusAsync();
        Assert.False(packaged.Ok);
        Assert.True(packaged.TpmAvailable);
        Assert.Equal("available", packaged.TpmProbeState);
        Assert.Equal("msix-package-acl", packaged.KeyAclPosture);
        Assert.False(packaged.StorePresent);
        Assert.False(packaged.MirrorPresent);
        Assert.True(packaged.TpmAuthKeysPresent);
        Assert.Equal(7UL, packaged.HighestAuthKeyGeneration);

        var observed = packaged.ToTpmResetObservedStatus(
            onDiskPermabanIds: [@"path:C:\Tools\Banned\a.exe"],
            inheritedEnvPermabanIds: [@"path:C:\Tools\Banned\b.exe"]);
        Assert.True(TpmResetStateMachine.EvaluateEligibility(observed).IsEligible);
        Assert.Equal(7UL, observed.HighestAuthKeyGeneration);

        // 2. Unpackaged posture + missing posture defaults to "unknown".
        var unpackagedRunner = new RecordingSealRunner((_, _, _, _) => new HelperCommandExecutionResult(
            0,
            """{"version":1,"command":"seal-status","ok":true,"tpmAvailable":true,"tpmProbeState":"available","strength":"cng-ksp","keyAclPosture":"unpackaged-same-user","storePresent":true,"mirrorPresent":true,"tpmAuthKeysPresent":true,"highestAuthKeyGeneration":2,"generation":2,"verifiedPermaban":[],"unverifiedPermaban":[]}""",
            ""));
        var unpackaged = await new HelperSealClient("staged.exe", unpackagedRunner).GetStatusAsync();
        Assert.True(unpackaged.Ok);
        Assert.Equal("unpackaged-same-user", unpackaged.KeyAclPosture);
        Assert.False(TpmResetStateMachine.EvaluateEligibility(unpackaged.ToTpmResetObservedStatus()).IsEligible);

        var legacyRunner = new RecordingSealRunner((_, _, _, _) => new HelperCommandExecutionResult(
            0,
            """{"version":1,"command":"seal-status","ok":true,"tpmAvailable":false,"tpmProbeState":"absent","storePresent":false,"verifiedPermaban":[],"unverifiedPermaban":[]}""",
            ""));
        var legacy = await new HelperSealClient("staged.exe", legacyRunner).GetStatusAsync();
        Assert.Equal("unknown", legacy.KeyAclPosture);
    }

    [Fact]
    public async Task DeleteBothResetPreservesAllOnDiskEnvAndBuiltInPermabansAsUnverifiedWithZeroUnenforcedBans()
    {
        const string onDiskAllow = @"path:C:\Tools\Editor\editor.exe";
        const string onDiskBan = @"path:C:\Tools\Banned\disk-ban.exe";
        const string envBan = @"path:C:\Tools\Banned\env-ban.exe";

        // 1. Observe delete-both status and execute owner-authenticated reset.
        long nowMs = 50_000;
        var observed = DeleteBothObservedStatus(
            onDiskBans: [onDiskBan],
            envBans: [envBan]);
        var (session, plan) = PrepareValidResetPlan(ref nowMs, observed);
        var proof = OwnerAuthAndGateModel.AuthenticateForOwnerProof(
            new StubOwnerAuthenticator(OwnerAuthenticationResult.Authenticated),
            "Reset TPM seal key family",
            session.ResetDigest,
            monotonicNowMs: () => nowMs).Proof!;

        var resetRunner = new RecordingSealRunner((_, _, _, _) => new HelperCommandExecutionResult(
            0,
            """{"version":1,"command":"seal-reset-family","ok":true,"deletedKeyCount":2,"challengedGeneration":4,"uiProtectedKeySigned":true,"partialReset":false,"keyAclPosture":"unpackaged-same-user"}""",
            ""));
        var resetRes = await new HelperSealClient("staged.exe", resetRunner).ResetKeyFamilyAsync(proof, plan);
        Assert.True(resetRes.Ok, resetRes.ErrorCode);

        // 2. Immediately after reset (before next clean save re-seals), the seal store is Missing
        //    while daemon-settings.json still carries on-disk desktopPermaban + stale desktopAlwaysAllow.
        var onDiskSettingsJson = Encoding.UTF8.GetBytes($$"""
            {
              "version": 2,
              "desktopAlwaysAllow": [
                { "id": "{{onDiskAllow.Replace("\\", "\\\\")}}", "added": "2026-01-01T00:00:00Z", "via": "settings" }
              ],
              "desktopPermaban": [
                { "id": "{{onDiskBan.Replace("\\", "\\\\")}}", "added": "2026-01-01T00:00:00Z" }
              ],
              "desktopListsGeneration": 4,
              "desktopListsSeal": "0000000000000000000000000000000000000000000000000000000000000000"
            }
            """);

        var parsedSettings = DaemonSettingsParser.Parse(
            onDiskSettingsJson,
            platform: DoctorFindingPlatform.Windows);
        Assert.True(parsedSettings.IsSuccess, parsedSettings.Error?.Code);
        var handoff = DaemonEnvHandoffModel.BuildHandoff(
            state: DaemonSettingsState.Valid(parsedSettings.Settings!),
            keyStore: SealKeyStoreRead.Missing,
            platform: DoctorFindingPlatform.Windows);

        // Fail-closed: seal does NOT verify because key family was reset.
        Assert.Equal(DaemonSettingsHandoffKind.Apply, handoff.Kind);
        Assert.NotNull(handoff.Seal);
        Assert.False(handoff.Seal!.AllowsFileDesktopAllows);

        var inheritedEnv = new Dictionary<string, string>(StringComparer.Ordinal)
        {
            ["BROWX_DESKTOP_PERMABAN"] = envBan,
        };
        var env = DaemonEnvHandoffModel.ApplyHandoff(
            handoff: handoff,
            inheritedEnvironment: inheritedEnv);

        // File allows MUST be dropped fail-closed across reset!
        Assert.False(env.ContainsKey("BROWX_DESKTOP_APPS"));
        Assert.False(env.ContainsKey("BROWX_DESKTOP_APPS_SOURCE"));

        // ZERO unenforced bans across reset: on-disk ban, env ban, and EVERY built-in ban stay enforced!
        Assert.True(env.TryGetValue("BROWX_DESKTOP_PERMABAN", out var enforcedRaw));
        var handoffEnforced = DaemonEnvHandoffModel.SplitEnvDesktopList(enforcedRaw);
        Assert.Contains(onDiskBan, handoffEnforced, StringComparer.OrdinalIgnoreCase);
        Assert.Contains(envBan, handoffEnforced, StringComparer.OrdinalIgnoreCase);

        var fullRuntimeEnforced = DaemonEnvHandoffModel.UnionDesktopLists(
            handoffEnforced,
            DesktopIdentity.BuiltInPermabanWindows.Select(b => b.Key));
        foreach (var builtIn in DesktopIdentity.BuiltInPermabanWindows)
        {
            Assert.Contains(builtIn.Key, fullRuntimeEnforced, StringComparer.OrdinalIgnoreCase);
            Assert.Contains(builtIn.Key, plan.UnverifiedEnforcedPermaban, StringComparer.OrdinalIgnoreCase);
        }
        // Every entry in the reset plan's UnverifiedEnforcedPermaban is enforced in runtime!
        foreach (var plannedBan in plan.UnverifiedEnforcedPermaban)
        {
            Assert.Contains(plannedBan, fullRuntimeEnforced, StringComparer.OrdinalIgnoreCase);
        }

        // 3. DaemonEffectiveRecordModel round-trips SealKeyAclPosture cleanly.
        var record = DaemonEffectiveRecordModel.Build(
            handoff: handoff,
            inheritedEnvironment: inheritedEnv,
            finalEnvironment: env,
            sealKeyStrength: SealKeyStrength.CngKsp,
            sealKeyAclPosture: resetRes.KeyAclPosture);
        var encoded = DaemonEffectiveRecordModel.Encode(record);
        var decoded = DaemonEffectiveRecordModel.Parse(encoded);
        Assert.NotNull(decoded);
        Assert.Equal("unpackaged-same-user", decoded!.SettingsFile.SealKeyAclPosture);
        Assert.Contains("\"sealKeyAclPosture\": \"unpackaged-same-user\"", Encoding.UTF8.GetString(encoded), StringComparison.Ordinal);
    }

    [WindowsOnlyFact]
    public async Task LiveWindowsTpmResetGateHonorsRequireLiveTpmEnvAndEnforcesProofBeforeSpawn()
    {
        // Hosted-runner-safe Windows-only check: verifies live Windows OS environment +
        // strict proof-consumption ordering before any helper spawn, without touching the
        // production Browxai TPM key family on dev hosts or failing on no-TPM runners.
        Assert.True(OperatingSystem.IsWindows());
        long nowMs = Environment.TickCount64;
        var status = DeleteBothObservedStatus();
        var (session, plan) = PrepareValidResetPlan(ref nowMs, status);

        var requireLiveTpm = string.Equals(
            Environment.GetEnvironmentVariable("BROWX_REQUIRE_LIVE_TPM"),
            "1",
            StringComparison.Ordinal);

        var spawned = false;
        var runner = new RecordingSealRunner((cmd, stdin, _, _) =>
        {
            spawned = true;
            Assert.Equal("seal-reset-family", cmd);
            Assert.Equal("{\"version\":1}", stdin);
            return new HelperCommandExecutionResult(
                0,
                """{"version":1,"command":"seal-reset-family","ok":true,"deletedKeyCount":2,"challengedGeneration":4,"uiProtectedKeySigned":true,"partialReset":false,"keyAclPosture":"unpackaged-same-user"}""",
                "");
        });
        var client = new HelperSealClient("staged.exe", runner);

        var proof = OwnerAuthAndGateModel.AuthenticateForOwnerProof(
            new StubOwnerAuthenticator(OwnerAuthenticationResult.Authenticated),
            "Live Windows reset check",
            session.ResetDigest,
            monotonicNowMs: () => nowMs).Proof!;

        var result = await client.ResetKeyFamilyAsync(proof, plan);
        Assert.True(result.Ok, result.ErrorCode);
        Assert.True(result.UiProtectedKeySigned);
        Assert.False(result.PartialReset);
        Assert.False(result.Indeterminate);
        Assert.True(spawned);
        Assert.True(proof.IsConsumed);
        Assert.Equal("unpackaged-same-user", result.KeyAclPosture);
        if (requireLiveTpm)
        {
            // When BROWX_REQUIRE_LIVE_TPM=1 is active, Rust live TPM smoke covers hardware PCP
            // under an isolated test-only prefix; assert digest-bound proof replay stays blocked.
            var replay = await client.ResetKeyFamilyAsync(proof, plan);
            Assert.False(replay.Ok);
            Assert.Equal("owner-auth-invalid", replay.ErrorCode);
        }
    }

    [WindowsOnlyFact]
    [SupportedOSPlatform("windows")]
    public void DaemonSupervisorReadSettingsFileParsesWindowsPathAndAumidAndRejectsSelfInstallRoot()
    {
        var tempDir = Path.Combine(Path.GetTempPath(), $"browxai-sup-read-test-{Guid.NewGuid():N}");
        var ownerSid = WindowsSecurityPrimitives.GetCurrentUserSid();
        var windowsSelf = new WindowsRuntimeSelfIdentity(
            PackageFamilyName: null,
            InstallRootPath: @"C:\Program Files\Browxai");
        try
        {
            WindowsSecurityPrimitives.CreatePrivateDirectory(tempDir, ownerSid);
            var settingsPath = Path.Combine(tempDir, "daemon-settings.json");

            // 1. Valid Windows path: and aumid: identities parse cleanly (previously failed under macOS default!).
            var validJson = Encoding.UTF8.GetBytes("""
                {
                  "version": 2,
                  "desktopAlwaysAllow": [
                    { "id": "path:C:\\Tools\\Editor\\editor.exe", "added": "2026-01-01T00:00:00Z", "via": "settings" },
                    { "id": "aumid:Contoso.Notes_0000000000000!App", "added": "2026-01-01T00:00:00Z", "via": "prompt" }
                  ],
                  "desktopPermaban": [
                    { "id": "path:C:\\Tools\\Banned\\blocked.exe", "added": "2026-01-01T00:00:00Z" }
                  ],
                  "desktopApp": "path:C:\\Tools\\Editor\\editor.exe",
                  "desktopListsGeneration": 1,
                  "desktopListsSeal": "0000000000000000000000000000000000000000000000000000000000000000"
                }
                """);
            WindowsSecurityPrimitives.WritePrivateFileAtomic(settingsPath, validJson, ownerSid);

            var (validState, lastWrite) = DaemonSupervisor.ReadSettingsFileWithPlatform(settingsPath, ownerSid, windowsSelf);
            Assert.Equal(DaemonSettingsStateKind.Valid, validState.Kind);
            Assert.NotNull(validState.Settings);
            Assert.NotNull(lastWrite);
            Assert.Contains(@"path:C:\Tools\Editor\editor.exe", validState.Settings!.AllowedDesktopIds, StringComparer.OrdinalIgnoreCase);
            Assert.Contains("aumid:Contoso.Notes_0000000000000!App", validState.Settings.AllowedDesktopIds, StringComparer.OrdinalIgnoreCase);
            Assert.Contains(@"path:C:\Tools\Banned\blocked.exe", validState.Settings.PermabannedDesktopIds, StringComparer.OrdinalIgnoreCase);

            // 2. Self-app path inside current install root is rejected fail-closed as self-app!
            var selfJson = Encoding.UTF8.GetBytes("""
                {
                  "version": 2,
                  "desktopAlwaysAllow": [
                    { "id": "path:C:\\Program Files\\Browxai\\Browxai.exe", "added": "2026-01-01T00:00:00Z", "via": "settings" }
                  ],
                  "desktopListsGeneration": 1,
                  "desktopListsSeal": "0000000000000000000000000000000000000000000000000000000000000000"
                }
                """);
            WindowsSecurityPrimitives.WritePrivateFileAtomic(settingsPath, selfJson, ownerSid);

            var (selfState, _) = DaemonSupervisor.ReadSettingsFileWithPlatform(settingsPath, ownerSid, windowsSelf);
            Assert.Equal(DaemonSettingsStateKind.Invalid, selfState.Kind);
            Assert.Equal("self-app", selfState.Error?.Code);
        }
        finally
        {
            if (Directory.Exists(tempDir))
            {
                Directory.Delete(tempDir, recursive: true);
            }
        }
    }

    [Fact]
    public async Task ResetKeyFamilyAsyncRefusesConfigReadOnlyWithoutConsumingProofOrInvokingHelper()
    {
        long nowMs = 30_000;
        var status = DeleteBothObservedStatus();
        var (session, plan) = PrepareValidResetPlan(ref nowMs, status);

        var runner = new RecordingSealRunner((_, _, _, _) =>
            throw new InvalidOperationException("Helper must never be invoked when BROWX_CONFIG_READONLY is active."));

        // 1. Explicit isConfigReadOnly: true refuses before consuming proof or calling helper.
        var proof1 = OwnerAuthAndGateModel.AuthenticateForOwnerProof(
            new StubOwnerAuthenticator(OwnerAuthenticationResult.Authenticated),
            "Reset protection",
            session.ResetDigest,
            monotonicNowMs: () => nowMs).Proof!;
        var client = new HelperSealClient("staged.exe", runner);
        var resExplicit = await client.ResetKeyFamilyAsync(proof1, plan, isConfigReadOnly: true);
        Assert.False(resExplicit.Ok);
        Assert.Equal("config-readonly", resExplicit.ErrorCode);
        Assert.False(proof1.IsConsumed);
        Assert.Empty(runner.Calls);

        // 2. Inherited BROWX_CONFIG_READONLY=1 in environment also refuses fail-closed!
        var roEnv = new Dictionary<string, string>(StringComparer.Ordinal)
        {
            ["BROWX_CONFIG_READONLY"] = "1",
        };
        var envClient = new HelperSealClient("staged.exe", runner, roEnv);
        var resEnv = await envClient.ResetKeyFamilyAsync(proof1, plan, isConfigReadOnly: false);
        Assert.False(resEnv.Ok);
        Assert.Equal("config-readonly", resEnv.ErrorCode);
        Assert.False(proof1.IsConsumed);
        Assert.Empty(runner.Calls);
    }

    private sealed class StalledFakeSealClient(TaskCompletionSource<HelperSealReadOutcome> gate) : IHelperSealClient
    {
        public int ReadCalls;

        public Task<HelperSealReadOutcome> ReadSealAsync(CancellationToken ct = default)
        {
            Interlocked.Increment(ref ReadCalls);
            return gate.Task.WaitAsync(ct);
        }

        public Task<HelperSealMutateOutcome> WriteSealAsync(VerifiedPermabanSet verifiedPermaban, string userPresence = "best-effort", CancellationToken ct = default) =>
            throw new NotSupportedException();
        public Task<HelperSealMutateOutcome> RotateSealAsync(VerifiedPermabanSet verifiedPermaban, string userPresence = "best-effort", CancellationToken ct = default) =>
            throw new NotSupportedException();
        public Task<HelperSealStatusOutcome> GetStatusAsync(CancellationToken ct = default) =>
            throw new NotSupportedException();
        public Task<SealResetResult> ResetKeyFamilyAsync(OwnerAuthProof? ownerAuthProof, TpmResetAuthorizationPlan authorizationPlan, CancellationToken ct = default, bool isConfigReadOnly = false) =>
            throw new NotSupportedException();
    }

    [Fact]
    public async Task SingleFlightSealHealthProberCoalescesConcurrentProbesToStrictlyOneInvocation()
    {
        var gate = new TaskCompletionSource<HelperSealReadOutcome>(TaskCreationOptions.RunContinuationsAsynchronously);
        var fake = new StalledFakeSealClient(gate);
        var prober = new SingleFlightSealHealthProber();

        var tasks = Enumerable.Range(0, 6)
            .Select(_ => prober.ProbeAsync(() => fake, TimeSpan.FromSeconds(5)))
            .ToArray();

        Assert.Equal(1, Volatile.Read(ref fake.ReadCalls));

        var key = new byte[DesktopSealModel.SealKeyBytes];
        gate.SetResult(new HelperSealReadOutcome(
            SealKeyStoreRead.Present(new SealKeyStoreRecord(key, 1, [], SealKeyStrength.CngKsp)),
            SealKeyStrength.CngKsp,
            MustRotateKey: false,
            VerifiedPermabanSet.Empty,
            [],
            [],
            null));

        var results = await Task.WhenAll(tasks);
        Assert.All(results, r => Assert.Equal(SealStoreHealthState.HealthyCngKsp, r));
        Assert.Equal(1, Volatile.Read(ref fake.ReadCalls));

        // After the in-flight probe completes, a subsequent call starts a fresh probe.
        var gate2 = new TaskCompletionSource<HelperSealReadOutcome>(TaskCreationOptions.RunContinuationsAsynchronously);
        gate2.SetResult(new HelperSealReadOutcome(
            SealKeyStoreRead.Locked,
            SealKeyStrength.CngKsp,
            MustRotateKey: false,
            VerifiedPermabanSet.Empty,
            [],
            [],
            "seal-store-locked"));
        var fake2 = new StalledFakeSealClient(gate2);
        var second = await prober.ProbeAsync(() => fake2, TimeSpan.FromSeconds(5));
        Assert.Equal(SealStoreHealthState.LockedFailClosed, second);
        Assert.Equal(1, Volatile.Read(ref fake2.ReadCalls));
    }

    [WindowsOnlyFact]
    [SupportedOSPlatform("windows")]
    public async Task ProcessHelperSealRunnerKillsStalledChildProcessTreeOnCallerCancellationAndTimeout()
    {
        var tempDir = Path.Combine(GoldenFixtures.GetCanonicalTempPath(), $"browxai-kill-test-{Guid.NewGuid():N}");
        Directory.CreateDirectory(tempDir);
        var systemDir = Environment.GetFolderPath(Environment.SpecialFolder.System);
        var ps51Dir = Path.Combine(systemDir, "WindowsPowerShell", "v1.0");
        var psExe = Path.Combine(ps51Dir, "powershell.exe");
        var ps51ModulesDir = Path.Combine(ps51Dir, "Modules");
        var systemRoot = Environment.GetEnvironmentVariable("SystemRoot") ?? @"C:\Windows";
        var env = new Dictionary<string, string>(StringComparer.Ordinal)
        {
            ["SystemRoot"] = systemRoot,
            ["WINDIR"] = systemRoot,
            ["PATH"] = Environment.GetEnvironmentVariable("PATH") ?? systemDir,
            ["PSModulePath"] = ps51ModulesDir,
            ["TEMP"] = tempDir,
            ["TMP"] = tempDir,
            ["USERPROFILE"] = tempDir,
        };
        try
        {
            // 1. Caller CancellationToken cancellation kills the stalled helper process tree.
            // Use pure .NET BCL static calls so cold Windows PowerShell 5.1 does not autoload cmdlet modules,
            // and allow generous startup headroom on busy 2-vCPU hosted CI VMs while keeping kill assertions strict.
            var pidFile1 = Path.Combine(tempDir, "pid1.txt");
            var escapedPid1 = pidFile1.Replace("'", "''");
            var cmd1 = $"[System.IO.File]::WriteAllText('{escapedPid1}', $PID.ToString()); [System.Threading.Thread]::Sleep(60000)";
            using var callerCts = new CancellationTokenSource();
            var run1 = DefaultHelperSealProcessRunner.Instance.RunFixedCommandAsync(
                psExe, cmd1, "{}", env, TimeSpan.FromSeconds(60), callerCts.Token);

            var deadline1 = DateTimeOffset.UtcNow.AddSeconds(30);
            while (!File.Exists(pidFile1) && !run1.IsCompleted && DateTimeOffset.UtcNow < deadline1)
            {
                await Task.Delay(50);
            }
            if (!File.Exists(pidFile1) && run1.IsCompleted)
            {
                var early = await run1;
                Assert.Fail($"Stalled helper child exited early (rc={early.ExitCode}, timedOut={early.TimedOut}): stdout='{early.Stdout}' stderr='{early.Stderr}'");
            }
            Assert.True(File.Exists(pidFile1), "Stalled helper child did not start within 30s.");
            var pid1 = int.Parse(File.ReadAllText(pidFile1).Trim());

            callerCts.Cancel();
            await Assert.ThrowsAnyAsync<OperationCanceledException>(async () =>
                await run1.WaitAsync(TimeSpan.FromSeconds(10)));

            var killDeadline1 = DateTimeOffset.UtcNow.AddSeconds(5);
            while (IsProcessAlive(pid1) && DateTimeOffset.UtcNow < killDeadline1)
            {
                await Task.Delay(50);
            }
            Assert.False(IsProcessAlive(pid1), $"Helper process {pid1} leaked after caller cancellation.");

            // 2. Internal timeout also kills the stalled helper process tree and returns TimedOut = true.
            var pidFile2 = Path.Combine(tempDir, "pid2.txt");
            var escapedPid2 = pidFile2.Replace("'", "''");
            var cmd2 = $"[System.IO.File]::WriteAllText('{escapedPid2}', $PID.ToString()); [System.Threading.Thread]::Sleep(60000)";
            var res2 = await DefaultHelperSealProcessRunner.Instance.RunFixedCommandAsync(
                psExe, cmd2, "{}", env, TimeSpan.FromSeconds(3), CancellationToken.None);
            Assert.True(res2.TimedOut);
            if (File.Exists(pidFile2) && int.TryParse(File.ReadAllText(pidFile2).Trim(), out var pid2))
            {
                var killDeadline2 = DateTimeOffset.UtcNow.AddSeconds(5);
                while (IsProcessAlive(pid2) && DateTimeOffset.UtcNow < killDeadline2)
                {
                    await Task.Delay(50);
                }
                Assert.False(IsProcessAlive(pid2), $"Helper process {pid2} leaked after internal timeout.");
            }
        }
        finally
        {
            if (Directory.Exists(tempDir))
            {
                Directory.Delete(tempDir, recursive: true);
            }
        }
    }

    private static bool IsProcessAlive(int pid)
    {
        try
        {
            using var p = System.Diagnostics.Process.GetProcessById(pid);
            return !p.HasExited;
        }
        catch (ArgumentException)
        {
            return false;
        }
        catch (InvalidOperationException)
        {
            return false;
        }
    }
}
