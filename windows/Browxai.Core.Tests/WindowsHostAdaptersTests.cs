#nullable enable

using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using Browxai.Core;
using Browxai.Platform.Windows;
using Xunit;

namespace Browxai.Core.Tests;

public sealed class WindowsHostAdaptersTests
{
    private const string SampleSid = "S-1-5-21-3623811015-3361044348-30300820-1013";

    // --- AppStrings.Render sanitization rule (S2, explicitly requested by lead) ---

    [Fact]
    public void HostStringRendererStripsBidiControlAndAnsiBeforeAppStringsRender()
    {
        var maliciousAppName = "\u202E\u001b[31mNotepad\u001b]0;spoof\x07\r\n\t\0.exe\u2066";
        var notice = HostStringRenderer.FormatDesktopOpenNotice(AppStrings.EnglishFallback, maliciousAppName);

        // S3: Passive toast has zero action buttons.
        Assert.Empty(notice.ActionButtons);
        // S2: Zero bidi overrides/isolates, zero ANSI ESC, zero raw control chars!
        Assert.DoesNotContain("\u202E", notice.Body, StringComparison.Ordinal);
        Assert.DoesNotContain("\u2066", notice.Body, StringComparison.Ordinal);
        Assert.DoesNotContain("\u001b", notice.Body, StringComparison.Ordinal);
        Assert.DoesNotContain("\r", notice.Body, StringComparison.Ordinal);
        Assert.DoesNotContain("\n", notice.Body, StringComparison.Ordinal);
        Assert.DoesNotContain("\0", notice.Body, StringComparison.Ordinal);
        Assert.Contains("Notepad .exe", notice.Body, StringComparison.Ordinal);

        var maliciousNode = "26.13.1\u202E\u001b[1m\r\nFAKE";
        var footer = HostStringRenderer.FormatVersionFooter(AppStrings.EnglishFallback, "0.29.1", maliciousNode);
        Assert.DoesNotContain("\u202E", footer, StringComparison.Ordinal);
        Assert.DoesNotContain("\u001b", footer, StringComparison.Ordinal);
        Assert.DoesNotContain("\r", footer, StringComparison.Ordinal);
        Assert.DoesNotContain("\n", footer, StringComparison.Ordinal);
        Assert.Contains("Version 0.29.1", footer, StringComparison.Ordinal);

        var maliciousCode = "\u202Eseal-failed\x1b[31m\n\0inject";
        var proposalMsg = HostStringRenderer.FormatInvalidSettingsProposal(AppStrings.EnglishFallback, maliciousCode);
        Assert.DoesNotContain("\u202E", proposalMsg, StringComparison.Ordinal);
        Assert.DoesNotContain("\u001b", proposalMsg, StringComparison.Ordinal);
        Assert.DoesNotContain("\n", proposalMsg, StringComparison.Ordinal);
        Assert.Contains("seal-failed inject", proposalMsg, StringComparison.Ordinal);
    }

    // --- WindowsSecurityPrimitives SDDL & SID hardening ---

    [Fact]
    public void SddlBuildersAndValidatorsEnforceStrictOwnerOnlyDpAcls()
    {
        var singleSddl = WindowsSecurityPrimitives.BuildPipeOwnerAndDaclSddl(SampleSid, singleInstance: true);
        Assert.Equal($"O:{SampleSid}D:P(A;;0x0012019b;;;{SampleSid})", singleSddl);
        Assert.True(WindowsSecurityPrimitives.ValidateUserOnlyPipeSddl(singleSddl, SampleSid, singleInstance: true));
        Assert.False(WindowsSecurityPrimitives.ValidateUserOnlyPipeSddl(singleSddl, SampleSid, singleInstance: false));

        // Reject missing O:<sid> owner prefix, D:PAI, GA, FA, Administrators, SYSTEM, Everyone, and multi-ACE descriptors.
        Assert.False(WindowsSecurityPrimitives.ValidateUserOnlyPipeSddl($"D:P(A;;0x0012019b;;;{SampleSid})", SampleSid, singleInstance: true));
        Assert.False(WindowsSecurityPrimitives.ValidateUserOnlyPipeSddl($"O:{SampleSid}D:PAI(A;;0x0012019b;;;{SampleSid})", SampleSid, singleInstance: true));
        Assert.False(WindowsSecurityPrimitives.ValidateUserOnlyPipeSddl($"O:{SampleSid}D:P(A;;GA;;;{SampleSid})", SampleSid, singleInstance: true));
        Assert.False(WindowsSecurityPrimitives.ValidateUserOnlyPipeSddl($"O:{SampleSid}D:P(A;;0x0012019b;;;{SampleSid})(A;;GA;;;BA)", SampleSid, singleInstance: true));

        var fsSddl = WindowsSecurityPrimitives.BuildUserOnlyFsSddl(SampleSid);
        Assert.True(WindowsSecurityPrimitives.ValidateUserOnlyFsSddl(fsSddl, SampleSid));
        Assert.True(WindowsSecurityPrimitives.ValidateUserOnlyFsSddl($"O:{SampleSid}D:P(A;;FA;;;{SampleSid})", SampleSid));
        Assert.False(WindowsSecurityPrimitives.ValidateUserOnlyFsSddl($"D:P(A;;FA;;;{SampleSid})", SampleSid));
        Assert.False(WindowsSecurityPrimitives.ValidateUserOnlyFsSddl($"O:{SampleSid}D:PAI(A;;FA;;;{SampleSid})", SampleSid));
        Assert.False(WindowsSecurityPrimitives.ValidateUserOnlyFsSddl($"O:{SampleSid}D:P(A;;FA;;;{SampleSid})(A;;FA;;;SY)", SampleSid));

        Assert.True(WindowsSecurityPrimitives.ValidateRequiredOwnerSid($"O:{SampleSid}D:P(A;;0x001f0001;;;{SampleSid})", SampleSid));
        Assert.False(WindowsSecurityPrimitives.ValidateRequiredOwnerSid($"D:P(A;;0x001f0001;;;{SampleSid})", SampleSid));
        Assert.False(WindowsSecurityPrimitives.ValidateRequiredOwnerSid("O:S-1-5-18D:P(A;;0x001f0001;;;S-1-5-18)", SampleSid));
    }

    [Fact]
    public void SddlValidatorsResolveWellKnownAliasesAndRejectMismatchesAndBroadGrants()
    {
        const string baSid = "S-1-5-32-544";
        const string sySid = "S-1-5-18";

        // BA alias accepted ONLY for S-1-5-32-544.
        Assert.True(WindowsSecurityPrimitives.ValidateUserOnlyPipeSddl("O:BAD:P(A;;0x12019b;;;BA)", baSid, singleInstance: true));
        Assert.False(WindowsSecurityPrimitives.ValidateUserOnlyPipeSddl("O:BAD:P(A;;0x12019b;;;BA)", baSid, singleInstance: false));
        Assert.True(WindowsSecurityPrimitives.ValidateUserOnlyPipeSddl("O:BAD:P(A;;0x12019f;;;BA)", baSid, singleInstance: false));
        Assert.True(WindowsSecurityPrimitives.ValidateUserOnlyPipeSddl("O:BAD:P(A;;FRFW;;;BA)", baSid, singleInstance: false));
        Assert.False(WindowsSecurityPrimitives.ValidateUserOnlyPipeSddl("O:BAD:P(A;;FRFW;;;BA)", baSid, singleInstance: true));
        Assert.False(WindowsSecurityPrimitives.ValidateUserOnlyPipeSddl("O:BAD:P(A;;0x12019b;;;BA)", SampleSid, singleInstance: true));
        Assert.False(WindowsSecurityPrimitives.ValidateUserOnlyPipeSddl("O:BAD:P(A;;0x12019b;;;BA)", sySid, singleInstance: true));

        Assert.True(WindowsSecurityPrimitives.ValidateUserOnlyFsSddl("O:BAD:P(A;;FA;;;BA)", baSid));
        Assert.True(WindowsSecurityPrimitives.ValidateUserOnlyFsSddl("O:BAD:P(A;;GA;;;BA)", baSid));
        Assert.False(WindowsSecurityPrimitives.ValidateUserOnlyFsSddl("O:BAD:P(A;OICI;FA;;;BA)", baSid));
        Assert.False(WindowsSecurityPrimitives.ValidateUserOnlyFsSddl("O:BAD:P(A;;FA;;;BA)", SampleSid));
        Assert.False(WindowsSecurityPrimitives.ValidateUserOnlyFsSddl("O:BAD:P(A;;FA;;;BA)", sySid));
        Assert.True(WindowsSecurityPrimitives.ValidateRequiredOwnerSid("O:BAD:P(A;;0x1f0001;;;BA)", baSid));
        Assert.False(WindowsSecurityPrimitives.ValidateRequiredOwnerSid("O:BAD:P(A;;0x1f0001;;;BA)", SampleSid));

        // SY alias accepted ONLY for S-1-5-18.
        Assert.True(WindowsSecurityPrimitives.ValidateUserOnlyPipeSddl("O:SYD:P(A;;0x12019b;;;SY)", sySid, singleInstance: true));
        Assert.False(WindowsSecurityPrimitives.ValidateUserOnlyPipeSddl("O:SYD:P(A;;0x12019b;;;SY)", SampleSid, singleInstance: true));
        Assert.False(WindowsSecurityPrimitives.ValidateUserOnlyPipeSddl("O:SYD:P(A;;0x12019b;;;SY)", baSid, singleInstance: true));
        Assert.True(WindowsSecurityPrimitives.ValidateUserOnlyFsSddl("O:SYD:P(A;;FA;;;SY)", sySid));
        Assert.True(WindowsSecurityPrimitives.ValidateUserOnlyFsSddl("O:SYD:P(A;;GA;;;SY)", sySid));
        Assert.False(WindowsSecurityPrimitives.ValidateUserOnlyFsSddl("O:SYD:P(A;;FA;;;SY)", SampleSid));
        Assert.False(WindowsSecurityPrimitives.ValidateUserOnlyFsSddl("O:SYD:P(A;;FA;;;SY)", baSid));
        Assert.True(WindowsSecurityPrimitives.ValidateRequiredOwnerSid("O:SYD:P(A;;0x1f0001;;;SY)", sySid));
        Assert.False(WindowsSecurityPrimitives.ValidateRequiredOwnerSid("O:SYD:P(A;;0x1f0001;;;SY)", baSid));

        // WD, AU, OW, CO, mismatched owner/trustee, extra ACEs, unprotected D:, D:PAI,
        // deny ACE, empty/null DACL, SACL, OICI on pipe, and wider masks ALL refused.
        var rejectedPipe = new[]
        {
            "D:P(A;;0x12019b;;;BA)",
            "O:BAD:P(A;;0x12019b;;;SY)",
            "O:SYD:P(A;;0x12019b;;;BA)",
            "O:WDD:P(A;;0x12019b;;;WD)",
            "O:AUD:P(A;;0x12019b;;;AU)",
            "O:BAD:P(A;;0x12019b;;;OW)",
            "O:BAD:P(A;;0x12019b;;;CO)",
            "O:BAD:P(A;;0x12019b;;;BA)(A;;0x12019b;;;WD)",
            "O:BAD:(A;;0x12019b;;;BA)",
            "O:BAD:PAI(A;;0x12019b;;;BA)",
            "O:BAD:P(D;;0x12019b;;;BA)",
            "O:BAD:P",
            "O:BAD:NO_ACCESS_CONTROL",
            "O:BAD:P(A;;0x12019b;;;BA)S:(AU;FA;GA;;;WD)",
            "O:BAD:P(A;OICI;0x12019b;;;BA)",
            "O:BAD:P(A;;GA;;;BA)",
            "O:BAD:P(A;;FA;;;BA)",
            "O:BAD:P(A;;0x0016019b;;;BA)",
        };
        foreach (var bad in rejectedPipe)
        {
            foreach (var target in new[] { SampleSid, baSid, sySid })
            {
                Assert.False(WindowsSecurityPrimitives.ValidateUserOnlyPipeSddl(bad, target, singleInstance: true));
                Assert.False(WindowsSecurityPrimitives.ValidateUserOnlyPipeSddl(bad, target, singleInstance: false));
            }
        }

        var rejectedFs = new[]
        {
            "D:P(A;;FA;;;BA)",
            "O:BAD:P(A;OICI;FA;;;BA)",
            "O:WDD:P(A;;FA;;;WD)",
            "O:AUD:P(A;;FA;;;AU)",
            "O:BAD:P(A;;FA;;;OW)",
            "O:BAD:P(A;;FA;;;CO)",
            "O:BAD:P(A;;FA;;;BA)(A;;FA;;;WD)",
            "O:BAD:(A;;FA;;;BA)",
            "O:BAD:PAI(A;;FA;;;BA)",
            "O:BAD:P(D;;FA;;;BA)",
            "O:BAD:P",
            "O:BAD:NO_ACCESS_CONTROL",
            "O:BAD:P(A;;FA;;;BA)S:(AU;FA;GA;;;WD)",
        };
        foreach (var bad in rejectedFs)
        {
            foreach (var target in new[] { SampleSid, baSid, sySid })
            {
                Assert.False(WindowsSecurityPrimitives.ValidateUserOnlyFsSddl(bad, target));
            }
        }

        if (!OperatingSystem.IsWindows())
        {
            const string domainAdmin500 = "S-1-5-21-3623811015-3361044348-30300820-500";
            Assert.True(WindowsSecurityPrimitives.ValidateUserOnlyPipeSddl("O:LAD:P(A;;0x12019b;;;LA)", domainAdmin500, singleInstance: true));
            Assert.False(WindowsSecurityPrimitives.ValidateUserOnlyPipeSddl("O:LAD:P(A;;0x12019b;;;LA)", SampleSid, singleInstance: true));
            Assert.True(WindowsSecurityPrimitives.ValidateUserOnlyFsSddl("O:LAD:P(A;;FA;;;LA)", domainAdmin500));
            Assert.True(WindowsSecurityPrimitives.ValidateUserOnlyFsSddl("O:LAD:P(A;;GA;;;LA)", domainAdmin500));
            Assert.False(WindowsSecurityPrimitives.ValidateUserOnlyFsSddl("O:LAD:P(A;;FA;;;LA)", SampleSid));
            Assert.True(WindowsSecurityPrimitives.ValidateRequiredOwnerSid("O:LAD:P(A;;0x1f0001;;;LA)", domainAdmin500));
            Assert.False(WindowsSecurityPrimitives.ValidateRequiredOwnerSid("O:LAD:P(A;;0x1f0001;;;LA)", SampleSid));
        }
    }

    // --- WindowsPathResolver canonicalization & UNC/ADS refusal ---

    [Fact]
    public void PathResolverNormalizesLocalFinalPathsAndRefusesUncEscapeAdsAndReservedNames()
    {
        var ok = WindowsPathResolver.NormalizeKernelFinalPath(@"\\?\C:\Program Files\App\tool.exe", traversedReparsePoint: true);
        Assert.True(ok.Ok);
        Assert.Equal(@"C:\Program Files\App\tool.exe", ok.CanonicalPath);
        Assert.True(ok.TraversedReparsePoint);

        // Junction escaping to UNC network share MUST be refused!
        var uncEscape = WindowsPathResolver.NormalizeKernelFinalPath(@"\\?\UNC\attacker\share\tool.exe", traversedReparsePoint: true);
        Assert.False(uncEscape.Ok);
        Assert.Equal("unc-reparse-escape-refused", uncEscape.ErrorCode);

        var rawUnc = WindowsPathResolver.NormalizeKernelFinalPath(@"\\attacker\share\tool.exe", traversedReparsePoint: false);
        Assert.False(rawUnc.Ok);

        var ads = WindowsPathResolver.NormalizeKernelFinalPath(@"\\?\C:\App\tool.exe:hidden", traversedReparsePoint: false);
        Assert.False(ads.Ok);

        var reserved = WindowsPathResolver.NormalizeKernelFinalPath(@"\\?\C:\App\CON.exe", traversedReparsePoint: false);
        Assert.False(reserved.Ok);

        var shortName = WindowsPathResolver.NormalizeKernelFinalPath(@"\\?\C:\PROGRA~1\App\tool.exe", traversedReparsePoint: false);
        Assert.False(shortName.Ok);

        // Pre-open input validation MUST strictly reject 8.3 short names (e.g. PROGRA~1, MICROS~2.EXE)
        // and non-rooted paths BEFORE handle open, while allowing legitimate non-8.3 filenames like backup~1.
        var inputShort = WindowsPathResolver.ValidateInputPath(@"C:\PROGRA~1\Browxai\Browxai.exe");
        Assert.False(inputShort.Ok);
        Assert.Equal("short-name-path-refused", inputShort.ErrorCode);

        var inputShortExt = WindowsPathResolver.ValidateInputPath(@"C:\Apps\MICROS~2.EXE");
        Assert.False(inputShortExt.Ok);
        Assert.Equal("short-name-path-refused", inputShortExt.ErrorCode);

        var inputLegitTilde = WindowsPathResolver.ValidateInputPath(@"C:\Apps\backup~1\Browxai.exe");
        Assert.True(inputLegitTilde.Ok);
        Assert.Equal(@"C:\Apps\backup~1\Browxai.exe", inputLegitTilde.CanonicalPath);

        var inputRelative = WindowsPathResolver.ValidateInputPath(@"Apps\Browxai\Browxai.exe");
        Assert.False(inputRelative.Ok);
        Assert.Equal("non-rooted-path-refused", inputRelative.ErrorCode);

        var inputDriveRelative = WindowsPathResolver.ValidateInputPath(@"C:Apps\Browxai.exe");
        Assert.False(inputDriveRelative.Ok);
        Assert.Equal("non-rooted-path-refused", inputDriveRelative.ErrorCode);

        var inputRootNoDrive = WindowsPathResolver.ValidateInputPath(@"\Windows\System32\notepad.exe");
        Assert.False(inputRootNoDrive.Ok);
        Assert.Equal("non-rooted-path-refused", inputRootNoDrive.ErrorCode);

        var inputValid = WindowsPathResolver.ValidateInputPath(@"C:\Apps\Browxai\Browxai.exe");
        Assert.True(inputValid.Ok);
        Assert.Equal(@"C:\Apps\Browxai\Browxai.exe", inputValid.CanonicalPath);
    }

    // --- HelperBinaryVerifier digest pinning & private staging ---

    [Fact]
    public void HelperBinaryVerifierEnforcesSha256PinAndStagesPrivately()
    {
        var tempRoot = Path.Combine(GoldenFixtures.GetCanonicalTempPath(), $"browxai-w2c-helper-test-{Guid.NewGuid():N}");
        Directory.CreateDirectory(tempRoot);
        try
        {
            var fakeHelper = Path.Combine(tempRoot, "browxai-desktop-helper.exe");
            var payload = Encoding.UTF8.GetBytes("synthetic-helper-binary-v1");
            File.WriteAllBytes(fakeHelper, payload);
            var validPin = new HelperBinaryPin(HelperBinaryVerifier.ComputeSha256Hex(payload), payload.LongLength);

            // Null pin fails closed.
            var nullRes = HelperBinaryVerifier.VerifyAndStage(fakeHelper, expectedPin: null, stagingRootDirectory: tempRoot);
            Assert.False(nullRes.Ok);
            Assert.Equal("helper-pin-missing", nullRes.ErrorCode);

            // Wrong digest fails closed.
            var badPin = new HelperBinaryPin(new string('a', 64), payload.LongLength);
            var badRes = HelperBinaryVerifier.VerifyAndStage(fakeHelper, badPin, stagingRootDirectory: tempRoot);
            Assert.False(badRes.Ok);
            Assert.Equal("helper-digest-mismatch", badRes.ErrorCode);

            // Wrong length fails closed.
            var badLenPin = new HelperBinaryPin(validPin.Sha256Hex, payload.LongLength + 1);
            var badLenRes = HelperBinaryVerifier.VerifyAndStage(fakeHelper, badLenPin, stagingRootDirectory: tempRoot);
            Assert.False(badLenRes.Ok);
            Assert.Equal("helper-length-mismatch", badLenRes.ErrorCode);

            // Valid pin stages into private dir, holds FileShare.Read handle, re-hashes via held handle, and cleans up on Dispose.
            var okRes = HelperBinaryVerifier.VerifyAndStage(fakeHelper, validPin, stagingRootDirectory: tempRoot);
            Assert.True(okRes.Ok);
            Assert.NotNull(okRes.Staged);
            var stagedDir = okRes.Staged!.StagingDirectory;
            Assert.True(File.Exists(okRes.Staged.StagedExecutablePath));
            Assert.True(okRes.Staged.VerifyHeldStreamMatchesPin());
            okRes.Staged.Dispose();
            Assert.False(okRes.Staged.VerifyHeldStreamMatchesPin());
            Assert.False(Directory.Exists(stagedDir));
        }
        finally
        {
            if (Directory.Exists(tempRoot))
            {
                Directory.Delete(tempRoot, recursive: true);
            }
        }
    }

    // --- HelperSealClient fixed commands & fail-closed parsing ---

    private sealed class FakeSealRunner(Func<string, string, IReadOnlyDictionary<string, string>, HelperCommandExecutionResult> handler)
        : IHelperSealProcessRunner
    {
        public List<(string Command, string Stdin, IReadOnlyDictionary<string, string> Env)> Calls { get; } = [];

        public Task<HelperCommandExecutionResult> RunFixedCommandAsync(
            string stagedHelperPath,
            string fixedSubcommand,
            string stdinJson,
            IReadOnlyDictionary<string, string> scrubbedEnv,
            TimeSpan timeout,
            CancellationToken ct = default)
        {
            Calls.Add((fixedSubcommand, stdinJson, scrubbedEnv));
            return Task.FromResult(handler(fixedSubcommand, stdinJson, scrubbedEnv));
        }
    }

    [Fact]
    public async Task HelperSealClientScrubsEnvAndFailsClosedOnNonZeroMalformedOrPreSeeded()
    {
        var inherited = new Dictionary<string, string>
        {
            ["PATH"] = @"C:\Windows\System32",
            ["NODE_OPTIONS"] = "--require evil.js",
            ["BROWX_OPERATOR_TOKEN"] = "secret-token-should-be-stripped",
            ["BROWX_DESKTOP_HELPER_PATH"] = @"C:\evil\helper.exe",
        };

        // 1. Pre-seeded refusal preserves verified bans and marks MustRotateKey (disjoint arrays, no mirroredPermaban).
        var preseedRunner = new FakeSealRunner((cmd, _, env) =>
        {
            Assert.Equal("seal-read", cmd);
            Assert.False(env.ContainsKey("NODE_OPTIONS"));
            Assert.False(env.ContainsKey("BROWX_OPERATOR_TOKEN"));
            Assert.False(env.ContainsKey("BROWX_DESKTOP_HELPER_PATH"));
            return new HelperCommandExecutionResult(
                0,
                """{"version":1,"command":"seal-read","status":"pre-seeded-refused","generation":2,"strength":"cng-ksp","mustRotateKey":true,"verifiedPermaban":["path:C:\\Banned\\a.exe"],"unverifiedPermaban":[],"errorCode":"pre-seeded-key-store"}""",
                "");
        });
        var preseedClient = new HelperSealClient("staged.exe", preseedRunner, inherited);
        var preseed = await preseedClient.ReadSealAsync();
        Assert.Equal(SealKeyStoreReadKind.Unreadable, preseed.StoreRead.Kind);
        Assert.True(preseed.MustRotateKey);
        Assert.Equal("pre-seeded-key-store", preseed.ErrorCode);
        Assert.Contains(@"path:C:\Banned\a.exe", preseed.VerifiedPermaban.Entries);
        Assert.Contains(@"path:C:\Banned\a.exe", preseed.EnforcedPermaban);

        // 2. Non-zero exit fails closed while computing in-memory EnforcedPermaban union without mixing unverified into VerifiedPermaban.
        var nonZeroRunner = new FakeSealRunner((_, _, _) => new HelperCommandExecutionResult(
            1,
            """{"version":1,"command":"seal-read","status":"failed","mustRotateKey":false,"verifiedPermaban":["path:C:\\Banned\\v.exe"],"unverifiedPermaban":["path:C:\\Banned\\b.exe"],"errorCode":"seal-envelope-unauthenticated"}""",
            ""));
        var nonZero = await new HelperSealClient("staged.exe", nonZeroRunner, inherited).ReadSealAsync();
        Assert.Equal(SealKeyStoreReadKind.Unreadable, nonZero.StoreRead.Kind);
        Assert.Equal("seal-envelope-unauthenticated", nonZero.ErrorCode);
        Assert.Equal([@"path:C:\Banned\v.exe"], nonZero.VerifiedPermaban.Entries);
        Assert.Equal([@"path:C:\Banned\b.exe"], nonZero.UnverifiedPermaban);
        Assert.Equal([@"path:C:\Banned\b.exe", @"path:C:\Banned\v.exe"], nonZero.EnforcedPermaban);

        // 3. Malformed JSON fails closed.
        var malformedRunner = new FakeSealRunner((_, _, _) => new HelperCommandExecutionResult(0, "not-json", ""));
        var malformed = await new HelperSealClient("staged.exe", malformedRunner, inherited).ReadSealAsync();
        Assert.Equal(SealKeyStoreReadKind.Unreadable, malformed.StoreRead.Kind);
        Assert.Equal("helper-seal-malformed-response", malformed.ErrorCode);

        // 4. Active read parses 32-byte key + strength cleanly and puts ONLY verified bans on SealKeyStoreRecord.
        var keyBytes = Enumerable.Range(0, 32).Select(i => (byte)i).ToArray();
        var keyB64 = Convert.ToBase64String(keyBytes);
        var okRunner = new FakeSealRunner((_, _, _) => new HelperCommandExecutionResult(
            0,
            $$"""{"version":1,"command":"seal-read","status":"active","keyBase64":"{{keyB64}}","generation":3,"strength":"cng-ksp","mustRotateKey":false,"verifiedPermaban":["path:C:\\Banned\\ok.exe"],"unverifiedPermaban":["path:C:\\Banned\\unverified.exe"]}""",
            ""));
        var active = await new HelperSealClient("staged.exe", okRunner, inherited).ReadSealAsync();
        Assert.Equal(SealKeyStoreReadKind.Present, active.StoreRead.Kind);
        Assert.Equal(3UL, active.StoreRead.Record!.Generation);
        Assert.Equal(SealKeyStrength.CngKsp, active.Strength);
        Assert.Equal(keyBytes, active.StoreRead.Record.Key);
        Assert.Equal([@"path:C:\Banned\ok.exe"], active.StoreRead.Record.LastGoodPermaban);
        Assert.DoesNotContain(@"path:C:\Banned\unverified.exe", active.StoreRead.Record.LastGoodPermaban);

        // 5. WriteSealAsync accepts ONLY VerifiedPermabanSet and propagates pre-seeded refusal cleanly.
        var writePreseedRunner = new FakeSealRunner((cmd, _, _) =>
        {
            Assert.Equal("seal-write", cmd);
            return new HelperCommandExecutionResult(
                1,
                """{"version":1,"command":"seal-write","ok":false,"mustRotateKey":true,"errorCode":"pre-seeded-key-store"}""",
                "");
        });
        var writePreseed = await new HelperSealClient("staged.exe", writePreseedRunner, inherited)
            .WriteSealAsync(nonZero.VerifiedPermaban);
        Assert.False(writePreseed.Ok);
        Assert.True(writePreseed.MustRotateKey);
        Assert.Null(writePreseed.KeyBytes);
        Assert.Equal("pre-seeded-key-store", writePreseed.ErrorCode);

        // 6. VerifiedPermabanSet enforces count and total byte bounds.
        var tooMany = Enumerable.Range(0, VerifiedPermabanSet.MaxEntries + 1).Select(i => $@"path:C:\App\a{i}.exe");
        Assert.Throws<ArgumentException>(() => VerifiedPermabanSet.FromVerifiedEntries(tooMany));
        var tooBig = Enumerable.Range(0, 40).Select(i => $@"path:C:\Apps\{new string('x', 500)}\a{i}.exe");
        Assert.Throws<ArgumentException>(() => VerifiedPermabanSet.FromVerifiedEntries(tooBig));

        // 7. HelperSealClient.ReadSealAsync fails closed (zero key!) when verifiedPermaban exceeds cap.
        var overCapJsonArray = string.Join(",", Enumerable.Range(0, VerifiedPermabanSet.MaxEntries + 1).Select(i => $"\"path:C:\\\\Legacy\\\\a{i:D3}.exe\""));
        var overCapRunner = new FakeSealRunner((_, _, _) => new HelperCommandExecutionResult(
            0,
            $$"""{"version":1,"command":"seal-read","status":"active","keyBase64":"{{keyB64}}","generation":4,"strength":"cng-ksp","mustRotateKey":false,"verifiedPermaban":[{{overCapJsonArray}}],"unverifiedPermaban":[]}""",
            ""));
        var overCapRead = await new HelperSealClient("staged.exe", overCapRunner, inherited).ReadSealAsync();
        Assert.Equal(SealKeyStoreReadKind.Unreadable, overCapRead.StoreRead.Kind);
        Assert.Null(overCapRead.StoreRead.Record);
        Assert.Equal("helper-seal-permaban-bounds-exceeded", overCapRead.ErrorCode);
    }

    [Fact]
    public void MonotonicRejectionBudgetTripsAtLimitAndExpiresOutsideWindow()
    {
        var budget = new MonotonicRejectionBudget(maxRejections: 3, windowMs: 10_000);
        Assert.False(budget.RecordRejectionAndCheckExceeded(1_000));
        Assert.False(budget.RecordRejectionAndCheckExceeded(2_000));
        // Advance past window for first entry (1_000 -> 11_000 evicts 1_000).
        Assert.False(budget.RecordRejectionAndCheckExceeded(11_000));
        // Third rejection inside [2_000, 11_500] trips budget!
        Assert.True(budget.RecordRejectionAndCheckExceeded(11_500));
    }

    [Fact]
    public void SingleInstanceGuardRefusesForeignOwnerSquat()
    {
        Assert.Equal(
            SingleInstanceAcquireStatus.Primary,
            SingleInstanceGuard.ClassifyAcquireOutcome(alreadyExists: false, ownerMatchesCurrentUser: true));
        Assert.Equal(
            SingleInstanceAcquireStatus.SecondaryExistingSameUser,
            SingleInstanceGuard.ClassifyAcquireOutcome(alreadyExists: true, ownerMatchesCurrentUser: true));
        Assert.Equal(
            SingleInstanceAcquireStatus.RefusedForeignOwner,
            SingleInstanceGuard.ClassifyAcquireOutcome(alreadyExists: true, ownerMatchesCurrentUser: false));
    }

    private sealed class InfiniteByteStream(byte fillByte) : Stream
    {
        public long TotalBytesRead { get; private set; }
        public override bool CanRead => true;
        public override bool CanSeek => false;
        public override bool CanWrite => false;
        public override long Length => throw new NotSupportedException();
        public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
        public override void Flush() { }
        public override int Read(byte[] buffer, int offset, int count)
        {
            Array.Fill(buffer, fillByte, offset, count);
            TotalBytesRead += count;
            return count;
        }
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
    }

    [Fact]
    public async Task ReadBoundedUtf8AsyncFailsLoudlyImmediatelyOnOverflow()
    {
        using var stream = new InfiniteByteStream((byte)'A');
        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        await Assert.ThrowsAsync<HelperOutputOverflowException>(() =>
            DefaultHelperSealProcessRunner.ReadBoundedUtf8Async(stream, maxBytes: 1024, cts.Token));
        Assert.InRange(stream.TotalBytesRead, 1025, 8192);
    }

    [Fact]
    public void WinRtAsyncOperationDecoderFailsClosedOnEveryNonVerifiedOrNonCompletedOutcome()
    {
        // ONLY (Completed, errorCode=0, getResultsHr=0, rawResult=0) yields Verified!
        Assert.Equal(
            WindowsHelloVerificationResult.Verified,
            Win32OwnerAuthBackend.DecodeVerificationOutcome(WinRtAsyncStatus.Completed, 0, 0, 0));

        // Every non-zero UserConsentVerificationResult enum value (including Canceled=6 & unknown values) MUST fail closed.
        var nonVerifiedValues = new[] { 1, 2, 3, 4, 5, 6, -1, 7, 99, int.MaxValue };
        foreach (var raw in nonVerifiedValues)
        {
            var decoded = Win32OwnerAuthBackend.DecodeVerificationOutcome(WinRtAsyncStatus.Completed, 0, 0, raw);
            Assert.NotEqual(WindowsHelloVerificationResult.Verified, decoded);
        }
        Assert.Equal(
            WindowsHelloVerificationResult.Canceled,
            Win32OwnerAuthBackend.DecodeVerificationOutcome(WinRtAsyncStatus.Completed, 0, 0, 6));

        // Non-Completed AsyncStatus MUST fail closed even if rawResult == 0!
        Assert.Equal(
            WindowsHelloVerificationResult.Canceled,
            Win32OwnerAuthBackend.DecodeVerificationOutcome(WinRtAsyncStatus.Canceled, 0, 0, 0));
        Assert.Equal(
            WindowsHelloVerificationResult.UnknownError,
            Win32OwnerAuthBackend.DecodeVerificationOutcome(WinRtAsyncStatus.Started, 0, 0, 0));
        Assert.Equal(
            WindowsHelloVerificationResult.UnknownError,
            Win32OwnerAuthBackend.DecodeVerificationOutcome(WinRtAsyncStatus.Error, 0, 0, 0));

        // Non-zero IAsyncInfo::get_ErrorCode or failed GetResults HRESULT MUST fail closed even if rawResult == 0!
        Assert.Equal(
            WindowsHelloVerificationResult.UnknownError,
            Win32OwnerAuthBackend.DecodeVerificationOutcome(WinRtAsyncStatus.Completed, unchecked((int)0x800704C7), 0, 0));
        Assert.Equal(
            WindowsHelloVerificationResult.UnknownError,
            Win32OwnerAuthBackend.DecodeVerificationOutcome(WinRtAsyncStatus.Completed, 0, unchecked((int)0x80004005), 0));

        // Availability decoder also fails closed on non-Completed / error / unrecognized enum values.
        Assert.Equal(
            WindowsHelloAvailability.Available,
            Win32OwnerAuthBackend.DecodeAvailabilityOutcome(WinRtAsyncStatus.Completed, 0, 0, 0));
        Assert.Equal(
            WindowsHelloAvailability.DisabledByPolicy,
            Win32OwnerAuthBackend.DecodeAvailabilityOutcome(WinRtAsyncStatus.Completed, 0, 0, 3));
        Assert.Equal(
            WindowsHelloAvailability.UnknownError,
            Win32OwnerAuthBackend.DecodeAvailabilityOutcome(WinRtAsyncStatus.Error, 0, 0, 0));
        Assert.Equal(
            WindowsHelloAvailability.UnknownError,
            Win32OwnerAuthBackend.DecodeAvailabilityOutcome(WinRtAsyncStatus.Completed, 0, 0, 99));

        // WindowsOwnerAuthenticator MUST mint zero OwnerAuthProof for EVERY non-Verified Hello result.
        var digest = OwnerAuthAndGateModel.ComputeChangeDigest("a"u8, "b"u8);
        foreach (WindowsHelloVerificationResult r in Enum.GetValues<WindowsHelloVerificationResult>())
        {
            if (r == WindowsHelloVerificationResult.Verified)
            {
                continue;
            }
            var backend = new FakeOwnerAuthBackend(WindowsHelloAvailability.Available, helloResult: r);
            var authRes = new WindowsOwnerAuthenticator(backend: backend).AuthenticateForOwnerProof(1, "test", digest);
            Assert.False(authRes.IsAuthenticated);
            Assert.Null(authRes.Proof);
        }
    }

    [Fact]
    public void OwnerAuthProofEnforcesMonotonicSixtySecondTtl()
    {
        var nowMs = 10_000L;
        var digest = OwnerAuthAndGateModel.ComputeChangeDigest("before"u8, "after"u8);
        var auth = new WindowsOwnerAuthenticator(
            backend: new FakeOwnerAuthBackend(WindowsHelloAvailability.Available, WindowsHelloVerificationResult.Verified),
            monotonicNowMs: () => nowMs);

        // Just before 60s expiry (59,999 ms) -> succeeds.
        var fresh = auth.AuthenticateForOwnerProof(1, "widen", digest);
        Assert.True(fresh.IsAuthenticated);
        nowMs = 10_000L + OwnerAuthProof.DefaultTtlMs - 1;
        Assert.False(fresh.Proof!.IsExpired);
        Assert.True(fresh.Proof.Consume(digest));

        // At 60,000 ms expiry -> fails closed!
        nowMs = 20_000L;
        var expired = auth.AuthenticateForOwnerProof(1, "widen", digest);
        Assert.True(expired.IsAuthenticated);
        nowMs = 20_000L + OwnerAuthProof.DefaultTtlMs;
        Assert.True(expired.Proof!.IsExpired);
        Assert.False(expired.Proof.Consume(digest));
        Assert.False(expired.Proof.IsConsumed);

        // Monotonic clock backward glitch -> fails closed!
        nowMs = 30_000L;
        var backward = auth.AuthenticateForOwnerProof(1, "widen", digest);
        nowMs = 29_999L;
        Assert.True(backward.Proof!.IsExpired);
        Assert.False(backward.Proof.Consume(digest));
    }

    [Fact]
    public void SchtasksQueryClassifierIsLocaleIndependentAndHandlesSpanishStderr()
    {
        const string enabledXml = """<?xml version="1.0" encoding="UTF-16"?><Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task"><Settings><Enabled>true</Enabled></Settings></Task>""";
        const string disabledXml = """<?xml version="1.0" encoding="UTF-16"?><Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task"><Settings><Enabled>false</Enabled></Settings></Task>""";

        Assert.Equal(
            WindowsStartupState.Enabled,
            WindowsSchtasksBackend.ClassifySchtasksQueryResult(new SchtasksRunResult(0, enabledXml, "")));
        Assert.Equal(
            WindowsStartupState.Disabled,
            WindowsSchtasksBackend.ClassifySchtasksQueryResult(new SchtasksRunResult(0, disabledXml, "")));
        Assert.Equal(
            WindowsStartupState.Unknown,
            WindowsSchtasksBackend.ClassifySchtasksQueryResult(new SchtasksRunResult(0, "not-xml", "")));
        // Spanish (es-ES) localized missing-task stderr classifies identically to en-US!
        Assert.Equal(
            WindowsStartupState.Disabled,
            WindowsSchtasksBackend.ClassifySchtasksQueryResult(new SchtasksRunResult(1, "", "ERROR: El sistema no puede encontrar el archivo especificado.")));
        Assert.Equal(
            WindowsStartupState.Disabled,
            WindowsSchtasksBackend.ClassifySchtasksQueryResult(new SchtasksRunResult(1, "", "ERROR: The system cannot find the file specified.")));
        Assert.Equal(
            WindowsStartupState.Unknown,
            WindowsSchtasksBackend.ClassifySchtasksQueryResult(new SchtasksRunResult(1, "", "ERROR: 0x80070005")));
        Assert.Equal(
            WindowsStartupState.Unknown,
            WindowsSchtasksBackend.ClassifySchtasksQueryResult(new SchtasksRunResult(-1, "", "schtasks-timeout", TimedOut: true)));
        Assert.Equal(
            WindowsStartupState.Unknown,
            WindowsSchtasksBackend.ClassifySchtasksQueryResult(new SchtasksRunResult(2, "", "unexpected")));
    }

    // --- WindowsOwnerAuthenticator S4 & S5 ---

    private sealed class FakeOwnerAuthBackend(
        WindowsHelloAvailability availability,
        WindowsHelloVerificationResult helloResult = WindowsHelloVerificationResult.Verified,
        CredentialFallbackStatus credResult = CredentialFallbackStatus.Verified)
        : IWindowsOwnerAuthBackend
    {
        public int HelloCalls { get; private set; }
        public int CredCalls { get; private set; }
        public nint LastHwnd { get; private set; }

        public WindowsHelloAvailability CheckHelloAvailability() => availability;

        public WindowsHelloVerificationResult RequestHelloVerification(nint parentHwnd, string reason)
        {
            HelloCalls++;
            LastHwnd = parentHwnd;
            return helloResult;
        }

        public CredentialFallbackStatus PromptAndVerifyOsCredentials(nint parentHwnd, string reason)
        {
            CredCalls++;
            LastHwnd = parentHwnd;
            return credResult;
        }
    }

    [Fact]
    public void OwnerAuthenticatorEnforcesPolicyFailClosedCredFallbackAndSingleUseProof()
    {
        var digest = OwnerAuthAndGateModel.ComputeChangeDigest("before"u8, "after"u8);

        // 1. Hello Available + Verified -> mints single-use digest-bound proof.
        var okBackend = new FakeOwnerAuthBackend(WindowsHelloAvailability.Available, WindowsHelloVerificationResult.Verified);
        var okAuth = new WindowsOwnerAuthenticator(backend: okBackend);
        var res = okAuth.AuthenticateForOwnerProof((nint)0x1234, "allow app", digest);
        Assert.True(res.IsAuthenticated);
        Assert.Equal((nint)0x1234, okBackend.LastHwnd);
        Assert.Equal(1, okBackend.HelloCalls);
        Assert.Equal(0, okBackend.CredCalls);
        Assert.False(res.Proof!.Consume("wrong-digest"));
        Assert.True(res.Proof.Consume(digest));
        Assert.False(res.Proof.Consume(digest)); // replay refused!

        // 2. DisabledByPolicy -> MUST fail closed immediately and NEVER invoke CredUI fallback!
        var policyBackend = new FakeOwnerAuthBackend(WindowsHelloAvailability.DisabledByPolicy, credResult: CredentialFallbackStatus.Verified);
        var policyRes = new WindowsOwnerAuthenticator(backend: policyBackend).AuthenticateForOwnerProof(1, "widen", digest);
        Assert.False(policyRes.IsAuthenticated);
        Assert.Equal(OwnerAuthenticationResult.Unavailable, policyRes.Status);
        Assert.Null(policyRes.Proof);
        Assert.Equal(0, policyBackend.HelloCalls);
        Assert.Equal(0, policyBackend.CredCalls);

        // 3. NotConfiguredForUser -> verified CredUI fallback succeeds.
        var credOkBackend = new FakeOwnerAuthBackend(WindowsHelloAvailability.NotConfiguredForUser, credResult: CredentialFallbackStatus.Verified);
        var credOk = new WindowsOwnerAuthenticator(backend: credOkBackend).AuthenticateForOwnerProof(2, "widen", digest);
        Assert.True(credOk.IsAuthenticated);
        Assert.Equal(1, credOkBackend.CredCalls);

        // 4. CredUI wrong user SID or passwordless -> fails closed with null proof.
        var wrongSid = new WindowsOwnerAuthenticator(
            backend: new FakeOwnerAuthBackend(WindowsHelloAvailability.DeviceNotPresent, credResult: CredentialFallbackStatus.WrongUserSid))
            .AuthenticateForOwnerProof(2, "widen", digest);
        Assert.False(wrongSid.IsAuthenticated);
        Assert.Equal(OwnerAuthenticationResult.Failed, wrongSid.Status);
        Assert.Null(wrongSid.Proof);

        var passwordless = new WindowsOwnerAuthenticator(
            backend: new FakeOwnerAuthBackend(WindowsHelloAvailability.NotConfiguredForUser, credResult: CredentialFallbackStatus.PasswordlessOrEmpty))
            .AuthenticateForOwnerProof(2, "widen", digest);
        Assert.False(passwordless.IsAuthenticated);
        Assert.Equal(OwnerAuthenticationResult.Unavailable, passwordless.Status);
        Assert.Null(passwordless.Proof);
    }

    // --- StartupRegistration S12 & S17 ---

    private sealed class FakePathResolver(Func<string, PathResolutionResult> resolve) : IWindowsPathResolver
    {
        public PathResolutionResult ResolveFinalCanonicalPath(string rawPath) => resolve(rawPath);
        public PathResolutionResult ResolveStrictNoReparsePath(string rawPath, int ancestorCheckDepth = 3) => resolve(rawPath);
    }

    private sealed class FakeTaskSchedulerBackend : IUnpackagedTaskSchedulerBackend
    {
        public WindowsStartupState State { get; set; } = WindowsStartupState.Disabled;
        public ScheduledTaskSpec? RegisteredSpec { get; private set; }
        public int RemoveCalls { get; private set; }

        public Task<WindowsStartupState> QueryTaskStateAsync(string taskFullName, CancellationToken ct = default) =>
            Task.FromResult(State);

        public Task<bool> RegisterLeastPrivilegeLogonTaskAsync(ScheduledTaskSpec spec, string currentUserSid, CancellationToken ct = default)
        {
            RegisteredSpec = spec;
            State = WindowsStartupState.Enabled;
            return Task.FromResult(true);
        }

        public Task<bool> RemoveLogonTaskAsync(string taskFullName, CancellationToken ct = default)
        {
            RemoveCalls++;
            RegisteredSpec = null;
            State = WindowsStartupState.Disabled;
            return Task.FromResult(true);
        }
    }

    [Fact]
    public async Task StartupRegistrationEnforcesOptInOwnerProofLeastPrivilegeAndNoShellInjection()
    {
        const string canonicalExe = @"C:\Apps\Browxai\Browxai.exe";
        var taskBackend = new FakeTaskSchedulerBackend();
        var resolver = new FakePathResolver(p =>
            p.Contains("UNC", StringComparison.OrdinalIgnoreCase)
                ? PathResolutionResult.Failure("unc-reparse-escape-refused")
                : PathResolutionResult.Success(canonicalExe, traversedReparsePoint: false));

        var reg = new StartupRegistration(
            StartupRegistrationMode.UnpackagedTaskScheduler,
            taskSchedulerBackend: taskBackend,
            pathResolver: resolver,
            getCurrentUserSid: () => SampleSid);

        // Default OFF.
        Assert.False(StartupTaskModel.DefaultUnpackagedEnabled);
        Assert.Equal(WindowsStartupState.Disabled, await reg.QueryStateAsync());

        // Refuses without explicit opt-in.
        var noOptIn = await reg.ApplyToggleAsync(desiredEnabled: true, explicitUserOptIn: false, unpackagedExecutablePath: canonicalExe);
        Assert.False(noOptIn.Succeeded);
        Assert.Equal(StartupTransitionStatus.RequiresExplicitOptIn, noOptIn.Decision.Status);
        Assert.Null(taskBackend.RegisteredSpec);

        // Refuses without OwnerAuthProof.
        var noProof = await reg.ApplyToggleAsync(desiredEnabled: true, explicitUserOptIn: true, unpackagedExecutablePath: canonicalExe);
        Assert.False(noProof.Succeeded);
        Assert.Equal(StartupTransitionStatus.RequiresOwnerAuth, noProof.Decision.Status);

        // Refuses UNC escape.
        var digest = StartupTaskModel.ComputeUnpackagedEnableDigest(canonicalExe);
        var proof = new WindowsOwnerAuthenticator(backend: new FakeOwnerAuthBackend(WindowsHelloAvailability.Available))
            .AuthenticateForOwnerProof(1, StartupTaskModel.UnpackagedEnableAuthReason, digest).Proof!;
        var unc = await reg.ApplyToggleAsync(desiredEnabled: true, explicitUserOptIn: true, unpackagedExecutablePath: @"\\UNC\evil\Browxai.exe", ownerAuthProof: proof);
        Assert.False(unc.Succeeded);
        Assert.False(proof.IsConsumed); // proof was not consumed on invalid path!

        // Succeeds with opt-in + canonical .exe + valid OwnerAuthProof (consumes proof).
        var ok = await reg.ApplyToggleAsync(desiredEnabled: true, explicitUserOptIn: true, unpackagedExecutablePath: canonicalExe, ownerAuthProof: proof);
        Assert.True(ok.Succeeded);
        Assert.True(proof.IsConsumed);
        Assert.NotNull(taskBackend.RegisteredSpec);
        Assert.Equal(TaskSchedulerRunLevel.LeastPrivilege, taskBackend.RegisteredSpec!.RunLevel);
        Assert.False(taskBackend.RegisteredSpec.IsElevated);

        // Verify generated Task Scheduler XML strictly uses LeastPrivilege, zero cmd.exe, absolute schtasks.exe.
        var xml = StartupRegistration.BuildLeastPrivilegeTaskXml(taskBackend.RegisteredSpec, SampleSid);
        Assert.Contains("<RunLevel>LeastPrivilege</RunLevel>", xml);
        Assert.DoesNotContain("HighestAvailable", xml);
        Assert.Contains("<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>", xml);
        Assert.Contains("<Priority>5</Priority>", xml);
        Assert.DoesNotContain("cmd.exe", xml, StringComparison.OrdinalIgnoreCase);
        Assert.EndsWith("schtasks.exe", StartupRegistration.ResolveAbsoluteSchtasksPath(@"C:\Windows"), StringComparison.OrdinalIgnoreCase);

        // Removable cleanly without elevation or auth proof.
        var removed = await reg.ApplyToggleAsync(desiredEnabled: false);
        Assert.True(removed.Succeeded);
        Assert.Equal(WindowsStartupState.Disabled, removed.ResultingState);
        Assert.Equal(1, taskBackend.RemoveCalls);
    }

    // --- DaemonSupervisor env scrubbing, H5 readonly, S6 redaction, G13 Stop ---

    private sealed class FakeSupervisedProcess(int pid) : ISupervisedProcess
    {
        public int Pid { get; } = pid;
        public ulong? CreationTime100ns => 133_000_000_000_000_000UL;
        public bool HasExited { get; private set; }
        public int? ExitCode { get; private set; }
        public bool TerminateCalled { get; private set; }
        public event Action<int>? Exited;

        public void Terminate()
        {
            TerminateCalled = true;
            if (!HasExited)
            {
                HasExited = true;
                ExitCode = 0;
                Exited?.Invoke(0);
            }
        }

        public void Dispose() { }
    }

    private sealed class FakeDaemonLauncher : IDaemonProcessLauncher
    {
        public string? LastExecutable { get; private set; }
        public IReadOnlyList<string>? LastArgs { get; private set; }
        public Dictionary<string, string>? LastEnvSnapshot { get; private set; }
        public FakeSupervisedProcess? LastProcess { get; private set; }

        public ISupervisedProcess LaunchProcess(
            string executablePath,
            IReadOnlyList<string> arguments,
            IReadOnlyDictionary<string, string> environment,
            string? workingDirectory,
            JobObjectHandle? jobObject)
        {
            LastExecutable = executablePath;
            LastArgs = arguments.ToList();
            LastEnvSnapshot = new Dictionary<string, string>(environment, StringComparer.Ordinal);
            LastProcess = new FakeSupervisedProcess(55123);
            return LastProcess;
        }
    }

    [Fact]
    public async Task DaemonSupervisorScrubsEnvPreservesReadonlyAndBansRedactsEffectiveRecordAndStopsHelper()
    {
        var tempRoot = Path.Combine(GoldenFixtures.GetCanonicalTempPath(), $"browxai-w2c-sup-test-{Guid.NewGuid():N}");
        Directory.CreateDirectory(tempRoot);
        try
        {
            var fakeHelper = Path.Combine(tempRoot, "browxai-desktop-helper.exe");
            var helperBytes = Encoding.UTF8.GetBytes("pinned-helper-bytes");
            File.WriteAllBytes(fakeHelper, helperBytes);
            var pin = new HelperBinaryPin(HelperBinaryVerifier.ComputeSha256Hex(helperBytes), helperBytes.LongLength);

            var inherited = new Dictionary<string, string>(StringComparer.Ordinal)
            {
                ["PATH"] = @"C:\Windows\System32",
                ["NODE_OPTIONS"] = "--require C:\\evil\\preload.js",
                ["NODE_EXTRA_CA_CERTS"] = @"C:\evil\ca.pem",
                ["NODE_TLS_REJECT_UNAUTHORIZED"] = "0",
                ["NODE_PATH"] = @"C:\evil\modules",
                ["NODE_REPL_EXTERNAL_MODULE"] = @"C:\evil\repl.js",
                ["NODE_DEBUG"] = "http,tls",
                ["NODE_DEBUG_NATIVE"] = "fs",
                ["node_debug_extra"] = "net",
                ["BROWX_OPERATOR_TOKEN"] = "old-stolen-token-should-be-dropped",
                ["BROWX_OPERATOR_SOCKET"] = @"\\.\pipe\evil-operator",
                ["BROWX_DESKTOP_APPS_SOURCE"] = @"path:C:\Spoof\app.exe",
                ["BROWX_DESKTOP_APPS_TEAMS"] = "spoof=TEAM",
                ["BROWX_CAPTCHA_API_KEY"] = "super-secret-captcha-key",
                ["BROWX_CONFIG_READONLY"] = "1",
                ["BROWX_DESKTOP_PERMABAN"] = @"path:C:\Inherited\ban.exe",
            };

            var sealRunner = new FakeSealRunner((_, _, _) => new HelperCommandExecutionResult(
                0,
                """{"version":1,"command":"seal-read","status":"pre-seeded-refused","generation":2,"strength":"cng-ksp","mustRotateKey":true,"verifiedPermaban":["path:C:\\Mirrored\\ban.exe"],"unverifiedPermaban":[],"errorCode":"pre-seeded-key-store"}""",
                ""));

            var launcher = new FakeDaemonLauncher();
            byte[]? writtenEffective = null;

            await using var supervisor = new DaemonSupervisor(
                new DaemonSupervisorConfig(
                    NodeExecutablePath: @"C:\Apps\Browxai\Resources\node\node.exe",
                    CliEntryScriptPath: @"C:\Apps\Browxai\Resources\app\dist\cli.js",
                    HelperSourceBinaryPath: fakeHelper,
                    HelperPin: pin,
                    StateDirectory: tempRoot,
                    AppVersion: "0.29.1",
                    NodeVersion: "26.13.1\u202E\x1b[31m",
                    InheritedEnvironment: inherited,
                    EnableOperatorPipe: false),
                launcher: launcher,
                sealRunnerOverride: sealRunner,
                pathResolver: new FakePathResolver(_ => PathResolutionResult.Success(fakeHelper, false)),
                getUserSid: () => SampleSid,
                writePrivateFile: (_, bytes, _) => writtenEffective = bytes,
                readSettingsFile: (_, _) => (DaemonSettingsState.Absent, null));

            // Hard line H5: BROWX_CONFIG_READONLY blocks settings mutations!
            Assert.True(supervisor.IsConfigReadOnly);
            Assert.False(supervisor.CanMutateSettings());

            // Footer sanitization through HostStringRenderer (AppStrings.Render rule).
            var footer = supervisor.FormatFooterVersion();
            Assert.DoesNotContain("\u202E", footer, StringComparison.Ordinal);
            Assert.DoesNotContain("\x1b", footer, StringComparison.Ordinal);

            var outcome = await supervisor.StartDaemonAsync();
            Assert.True(outcome.Ok);
            Assert.NotNull(launcher.LastEnvSnapshot);

            // Scrubbing checks (S10, S16):
            Assert.False(launcher.LastEnvSnapshot!.ContainsKey("NODE_OPTIONS"));
            Assert.False(launcher.LastEnvSnapshot.ContainsKey("NODE_EXTRA_CA_CERTS"));
            Assert.False(launcher.LastEnvSnapshot.ContainsKey("NODE_TLS_REJECT_UNAUTHORIZED"));
            Assert.False(launcher.LastEnvSnapshot.ContainsKey("NODE_PATH"));
            Assert.False(launcher.LastEnvSnapshot.ContainsKey("NODE_REPL_EXTERNAL_MODULE"));
            Assert.False(launcher.LastEnvSnapshot.ContainsKey("NODE_DEBUG"));
            Assert.False(launcher.LastEnvSnapshot.ContainsKey("NODE_DEBUG_NATIVE"));
            Assert.False(launcher.LastEnvSnapshot.ContainsKey("node_debug_extra"));
            Assert.False(launcher.LastEnvSnapshot.ContainsKey("BROWX_DESKTOP_APPS_SOURCE"));
            Assert.False(launcher.LastEnvSnapshot.ContainsKey("BROWX_DESKTOP_APPS_TEAMS"));
            Assert.False(launcher.LastEnvSnapshot.ContainsKey("BROWX_CAPTCHA_API_KEY"));
            Assert.Equal("1", launcher.LastEnvSnapshot["BROWX_CONFIG_READONLY"]);

            // Defense-in-depth Node env stripper parity with cli_shim.rs:
            var directEnv = new Dictionary<string, string>(StringComparer.Ordinal)
            {
                ["PATH"] = @"C:\Windows\System32",
                ["node_options"] = "--require x",
                ["NODE_EXTRA_CA_CERTS"] = @"C:\ca.pem",
                ["Node_Tls_Reject_Unauthorized"] = "0",
                ["NODE_PATH"] = @"C:\mod",
                ["node_repl_external_module"] = @"C:\repl.js",
                ["NODE_DEBUG"] = "http",
                ["node_debug_custom"] = "net",
            };
            DaemonSupervisor.StripDangerousNodeEnv(directEnv);
            Assert.Single(directEnv);
            Assert.Equal(@"C:\Windows\System32", directEnv["PATH"]);
            Assert.Contains(@"path:C:\Inherited\ban.exe", launcher.LastEnvSnapshot["BROWX_DESKTOP_PERMABAN"]);
            Assert.Contains(@"path:C:\Mirrored\ban.exe", launcher.LastEnvSnapshot["BROWX_DESKTOP_PERMABAN"]);

            // Fresh per-start CSPRNG operator token & pipe (not inherited values!).
            var handedToken = launcher.LastEnvSnapshot["BROWX_OPERATOR_TOKEN"];
            Assert.Equal(64, handedToken.Length);
            Assert.NotEqual("old-stolen-token-should-be-dropped", handedToken);
            Assert.StartsWith(@"\\.\pipe\browxai-operator-", launcher.LastEnvSnapshot["BROWX_OPERATOR_SOCKET"]);
            Assert.StartsWith(@"\\.\pipe\browxai-daemon-", launcher.LastEnvSnapshot["BROWX_SOCKET"]);
            Assert.Contains("operator-channel", launcher.LastEnvSnapshot["BROWX_CAPABILITIES"]);

            // S6 & S9: daemon-effective.json MUST redact operatorToken (zero raw token bytes!) and record sealKeyStrength!
            Assert.NotNull(writtenEffective);
            var effectiveJson = Encoding.UTF8.GetString(writtenEffective!);
            Assert.DoesNotContain(handedToken, effectiveJson);
            Assert.DoesNotContain("super-secret-captcha-key", effectiveJson);
            Assert.Contains("\"sealKeyStrength\": \"cng-ksp\"", effectiveJson);

            // G13 one-click desktop helper Stop control!
            var fakeHelperProc = new FakeSupervisedProcess(777);
            supervisor.AttachDesktopHelperProcess(fakeHelperProc, "0.1.0");
            Assert.Equal(DesktopHelperStatus.Running, supervisor.HelperState.Status);

            var stopRes = supervisor.StopDesktopHelper();
            Assert.True(stopRes.Stopped);
            Assert.True(fakeHelperProc.TerminateCalled);
            Assert.Equal(DesktopHelperStatus.Off, stopRes.HelperState.Status);
            Assert.Equal(DaemonSupervisor.DesktopStoppedByOperatorCode, stopRes.ReasonCode);
        }
        finally
        {
            if (Directory.Exists(tempRoot))
            {
                Directory.Delete(tempRoot, recursive: true);
            }
        }
    }
}
