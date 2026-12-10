#nullable enable

using System;
using System.Collections.Generic;
using System.Linq;
using System.Text;
using System.Text.Json;
using Xunit;

namespace Browxai.Core.Tests;

public sealed class DaemonSettingsWriteAndRepairGoldenTests
{
    private static readonly byte[] TestSealKey = Enumerable.Range(1, 32).Select(i => (byte)i).ToArray();

    private sealed class StubOwnerAuthenticator(OwnerAuthenticationResult result) : IOwnerAuthenticator
    {
        public OwnerAuthenticationResult Authenticate(string reason) => result;
    }

    private static byte[] CaseBytes(JsonElement c, string field = "text")
    {
        var text = c.GetProperty(field).GetString()!;
        var bom = c.TryGetProperty("bom", out var bomEl) && bomEl.ValueKind == JsonValueKind.True;
        var raw = Encoding.UTF8.GetBytes(text);
        if (!bom) return raw;
        var withBom = new byte[raw.Length + 3];
        withBom[0] = 0xEF;
        withBom[1] = 0xBB;
        withBom[2] = 0xBF;
        Buffer.BlockCopy(raw, 0, withBom, 3, raw.Length);
        return withBom;
    }

    [Fact]
    public void DaemonSettingsWriteGoldenAll19CasesMatchExactBytesAndErrors()
    {
        using var doc = GoldenFixtures.Load("app-settings", "daemon-settings-write.json");
        var cases = doc.RootElement.GetProperty("cases").EnumerateArray().ToList();
        Assert.Equal(19, cases.Count);

        foreach (var c in cases)
        {
            var name = c.GetProperty("name").GetString()!;
            var s = c.GetProperty("settings");
            var settings = new DaemonSettings
            {
                Version = DaemonSettings.VersionV1,
                Capabilities = s.GetProperty("capabilities").ValueKind == JsonValueKind.Array
                    ? s.GetProperty("capabilities").EnumerateArray().Select(e => e.GetString()!).ToList()
                    : null,
                DesktopApps = s.GetProperty("desktopApps").ValueKind == JsonValueKind.Array
                    ? s.GetProperty("desktopApps").EnumerateArray().Select(e => e.GetString()!).ToList()
                    : null,
                DesktopApp = s.GetProperty("desktopApp").ValueKind == JsonValueKind.String
                    ? s.GetProperty("desktopApp").GetString()
                    : null,
            };

            var res = DaemonSettingsWriteModel.EncodeDaemonSettings(settings, DoctorFindingPlatform.Macos);
            var accepted = c.GetProperty("accepted").GetBoolean();
            if (accepted)
            {
                Assert.True(res.IsSuccess, $"{name}: expected accepted, got {res.Error?.Code}:{res.Error?.Detail}");
                Assert.Equal(c.GetProperty("text").GetString(), res.Text);
            }
            else
            {
                Assert.False(res.IsSuccess, $"{name}: expected refusal");
                Assert.Equal(c.GetProperty("error").GetString(), res.Error!.Code);
                if (c.TryGetProperty("detail", out var detailEl) && detailEl.ValueKind != JsonValueKind.Null)
                {
                    Assert.Equal(detailEl.GetString(), res.Error.Detail);
                }
            }
        }
    }

    [Fact]
    public void ConfigJsonShapesGoldenAll34CasesMatch()
    {
        using var doc = GoldenFixtures.Load("app-settings", "config-json-shapes.json");
        var cases = doc.RootElement.GetProperty("cases").EnumerateArray().ToList();
        Assert.Equal(34, cases.Count);

        foreach (var c in cases)
        {
            var name = c.GetProperty("name").GetString()!;
            var accepted = c.GetProperty("accepted").GetBoolean();
            var res = ConfigJsonRepairModel.ParseSavedConfig(CaseBytes(c));
            if (accepted)
            {
                Assert.True(res.IsSuccess, $"{name}: expected accepted, got {res.Error?.Code}:{res.Error?.Location}");
                var expectedUser = c.GetProperty("user").ValueKind == JsonValueKind.Array
                    ? c.GetProperty("user").EnumerateArray().Select(e => e.GetString()!).ToList()
                    : null;
                var expectedProject = c.GetProperty("project").ValueKind == JsonValueKind.Array
                    ? c.GetProperty("project").EnumerateArray().Select(e => e.GetString()!).ToList()
                    : null;
                Assert.Equal(expectedUser, res.Lists!.User);
                Assert.Equal(expectedProject, res.Lists.Project);
            }
            else
            {
                Assert.False(res.IsSuccess, $"{name}: expected refusal");
                Assert.Equal(c.GetProperty("error").GetString(), res.Error!.Code);
                if (c.TryGetProperty("where", out var whereEl) && whereEl.ValueKind == JsonValueKind.String)
                {
                    Assert.Equal(whereEl.GetString(), res.Error.Location);
                }
            }
        }
    }

    [Fact]
    public void ConfigJsonRepairGoldenAll19CasesMatchExactBytesAndErrors()
    {
        using var doc = GoldenFixtures.Load("app-settings", "config-json-repair.json");
        var cases = doc.RootElement.GetProperty("cases").EnumerateArray().ToList();
        Assert.Equal(19, cases.Count);

        foreach (var c in cases)
        {
            var name = c.GetProperty("name").GetString()!;
            var ceiling = c.GetProperty("ceiling").EnumerateArray().Select(e => e.GetString()!).ToList();
            var mode = c.GetProperty("mode").GetString()! switch
            {
                "addMissing" => CapabilityRepairMode.AddMissing,
                "removeList" => CapabilityRepairMode.RemoveList,
                var m => throw new InvalidOperationException($"Unknown mode {m}"),
            };
            var readonlyFlag = c.GetProperty("configReadonly").GetBoolean();
            var res = ConfigJsonRepairModel.PlanCapabilityRepair(CaseBytes(c), ceiling, mode, readonlyFlag);

            var accepted = c.GetProperty("accepted").GetBoolean();
            if (accepted)
            {
                Assert.True(res.IsSuccess, $"{name}: expected accepted, got {res.Refusal?.Code}:{res.Refusal?.Detail}");
                Assert.Equal(c.GetProperty("expected").GetString(), res.Plan!.Text);
                var expectedAdded = c.GetProperty("added").EnumerateArray().Select(e => e.GetString()!).ToList();
                Assert.Equal(expectedAdded, res.Plan.Added);
                Assert.Equal(c.GetProperty("projectListWins").GetBoolean(), res.Plan.ProjectListWins);
            }
            else
            {
                Assert.False(res.IsSuccess, $"{name}: expected refusal");
                Assert.Equal(c.GetProperty("error").GetString(), res.Refusal!.Code);
            }
        }
    }

    [Fact]
    public void V2OnlyWriterRefusesVersion3AndDualLegacyAllowFieldsAndEmitsCanonicalSingleField()
    {
        var v3 = new DaemonSettings { Version = 3 };
        var v3Res = DaemonSettingsWriteModel.EncodeDaemonSettingsV2Only(v3, DoctorFindingPlatform.Windows);
        Assert.False(v3Res.IsSuccess);
        Assert.Equal("unsupported-version", v3Res.Error!.Code);

        var v1 = new DaemonSettings { Version = 1 };
        var v1Res = DaemonSettingsWriteModel.EncodeDaemonSettingsV2Only(v1, DoctorFindingPlatform.Windows);
        Assert.False(v1Res.IsSuccess);
        Assert.Equal("unsupported-version", v1Res.Error!.Code);

        var dual = new DaemonSettings
        {
            Version = DaemonSettings.VersionV2,
            DesktopApps = ["path:C:\\Program Files\\Vendor\\App.exe"],
            DesktopAlwaysAllow =
            [
                new DesktopAlwaysAllowEntry(
                    "path:C:\\Program Files\\Vendor\\App.exe",
                    "2026-12-10T10:00:00Z",
                    DesktopAllowVia.Prompt,
                    TeamId: null),
            ],
        };
        var dualRes = DaemonSettingsWriteModel.EncodeDaemonSettingsV2Only(dual, DoctorFindingPlatform.Windows);
        Assert.False(dualRes.IsSuccess);
        Assert.Equal("invalid-file", dualRes.Error!.Code);

        var cleanWindows = new DaemonSettings
        {
            Version = DaemonSettings.VersionV2,
            DesktopAlwaysAllow =
            [
                new DesktopAlwaysAllowEntry(
                    "path:C:\\Program Files\\Vendor\\Notes.exe",
                    "2026-12-10T10:00:00Z",
                    DesktopAllowVia.Prompt,
                    TeamId: null),
            ],
        };
        var ok = DaemonSettingsWriteModel.EncodeDaemonSettingsV2Only(cleanWindows, DoctorFindingPlatform.Windows);
        Assert.True(ok.IsSuccess, ok.Error?.Code);
        Assert.Contains("\"version\": 2", ok.Text);
        Assert.Contains("\"desktopAlwaysAllow\":", ok.Text);
        Assert.DoesNotContain("\"desktopApps\"", ok.Text);
        Assert.DoesNotContain("\"teamId\"", ok.Text);
    }

    [Fact]
    public void PreSealScrubbingDropsTamperedAllowAndWideningEntryOnUnrelatedNarrowingSave()
    {
        // Attacker plants an unsealed/tampered desktopAlwaysAllow + widening setting on disk
        // while keeping a valid permaban and an operational setting.
        var tamperedOnDisk = new DaemonSettings
        {
            Version = DaemonSettings.VersionV2,
            DesktopAlwaysAllow =
            [
                new DesktopAlwaysAllowEntry(
                    "path:C:\\Program Files\\Vendor\\TamperedApp.exe",
                    "2026-12-10T10:00:00Z",
                    DesktopAllowVia.Prompt,
                    TeamId: null),
            ],
            DesktopPermaban =
            [
                new DesktopPermabanEntry("path:C:\\Program Files\\Bank\\Vault.exe", "2026-12-10T09:00:00Z"),
            ],
            DesktopListsGeneration = 1,
            DesktopListsSeal = Convert.ToBase64String(new byte[32]), // Mismatched HMAC!
            Settings = new Dictionary<string, SettingValue>(StringComparer.Ordinal)
            {
                ["browser.disableWebSecurity"] = SettingValue.FromBool(true),
                ["browser.headless"] = SettingValue.FromBool(true),
            },
        };
        var tamperedBytes = DaemonSettingsWriteModel.EncodeDaemonSettingsV2Only(
            tamperedOnDisk, DoctorFindingPlatform.Windows).Bytes!;

        var keyStore = SealKeyStoreRead.Present(new SealKeyStoreRecord(
            TestSealKey,
            Generation: 1,
            LastGoodPermaban: ["path:C:\\Program Files\\Bank\\Vault.exe"]));

        var sealCheck = DesktopSealModel.VerifyDesktopListsSeal(tamperedOnDisk, keyStore);
        Assert.Equal(DesktopSealVerificationKind.Failed, sealCheck.Kind);
        Assert.Equal(DesktopSealFailureReason.SealMismatch, sealCheck.FailureReason);

        // Non-circular scrubbed baseline drops tampered allow and widening setting, retaining ban + operational.
        var scrubbed = DaemonSettingsWriteModel.ScrubUnverifiedSettings(tamperedOnDisk, sealCheck);
        Assert.Null(scrubbed.DesktopAlwaysAllow);
        Assert.Null(scrubbed.DesktopApp);
        Assert.Null(scrubbed.AxTreeApps);
        Assert.False(scrubbed.Settings.ContainsKey("browser.disableWebSecurity"));
        Assert.True(scrubbed.Settings.ContainsKey("browser.headless"));
        Assert.Single(scrubbed.DesktopPermaban!);

        // Unrelated narrowing save built on scrubbed baseline succeeds with gate None and NEVER blesses tampered allow.
        var narrowingProposed = scrubbed.Clone();
        narrowingProposed.Settings["sites.blockedOrigins"] = SettingValue.FromStringList(["https://evil.example"]);
        var cleanPlan = DaemonSettingsWriteModel.PlanSettingsWrite(
            tamperedBytes,
            tamperedBytes,
            keyStore,
            narrowingProposed,
            isConfigReadOnly: false,
            ownerProof: null,
            platform: DoctorFindingPlatform.Windows);
        Assert.True(cleanPlan.IsSuccess, cleanPlan.ErrorCode);
        Assert.Equal(SettingGate.None, cleanPlan.Plan!.GateDecision.Gate);
        Assert.DoesNotContain("TamperedApp.exe", Encoding.UTF8.GetString(cleanPlan.Plan.ProposedBytes));
        Assert.DoesNotContain("disableWebSecurity", Encoding.UTF8.GetString(cleanPlan.Plan.ProposedBytes));

        // If tampered allow was left in proposed during an unrelated narrowing save, gate upgrades to Owner and refuses without auth!
        var poisonedProposed = tamperedOnDisk.Clone();
        poisonedProposed.DesktopListsGeneration = null;
        poisonedProposed.DesktopListsSeal = null;
        poisonedProposed.Settings["sites.blockedOrigins"] = SettingValue.FromStringList(["https://evil.example"]);
        var refused = DaemonSettingsWriteModel.PlanSettingsWrite(
            tamperedBytes,
            tamperedBytes,
            keyStore,
            poisonedProposed,
            isConfigReadOnly: false,
            ownerProof: null,
            platform: DoctorFindingPlatform.Windows);
        Assert.False(refused.IsSuccess);
        Assert.Equal("owner-auth-required", refused.ErrorCode);
    }

    [Fact]
    public void CompareBeforeWriteToctouRefusesConcurrentChangeWithoutConsumingOwnerProof()
    {
        var before = new DaemonSettings { Version = DaemonSettings.VersionV2 };
        var beforeBytes = DaemonSettingsWriteModel.EncodeDaemonSettingsV2Only(before, DoctorFindingPlatform.Windows).Bytes!;
        var concurrentDiskBytes = Encoding.UTF8.GetBytes("{\n  \"version\": 2,\n  \"capabilities\": [\"read\"]\n}\n");

        var proposed = new DaemonSettings
        {
            Version = DaemonSettings.VersionV2,
            Capabilities = ["read", "self-approval"],
        };
        var proposedBytes = DaemonSettingsWriteModel.EncodeDaemonSettingsV2Only(proposed, DoctorFindingPlatform.Windows).Bytes!;
        var digest = OwnerAuthAndGateModel.ComputeChangeDigest(beforeBytes, proposedBytes);
        var auth = OwnerAuthAndGateModel.AuthenticateForOwnerProof(
            new StubOwnerAuthenticator(OwnerAuthenticationResult.Authenticated),
            "turn on self-approval",
            digest);
        Assert.True(auth.IsAuthenticated);

        var keyStore = SealKeyStoreRead.Present(new SealKeyStoreRecord(TestSealKey, 1, []));
        var plan = DaemonSettingsWriteModel.PlanSettingsWrite(
            beforeBytes,
            concurrentDiskBytes,
            keyStore,
            proposed,
            isConfigReadOnly: false,
            ownerProof: auth.Proof,
            platform: DoctorFindingPlatform.Windows);

        Assert.False(plan.IsSuccess);
        Assert.Equal("file-changed-concurrently", plan.ErrorCode);
        Assert.False(auth.Proof!.IsConsumed);
    }

    private static (AlwaysAllowPersistGrant Grant, string RequestId, string CanonicalId) MintGrantViaPromptFlow(
        string requestId,
        string appIdentity,
        Func<long> clock)
    {
        var facts = new DesktopAppFacts("Notes", DesktopAppSigner.Authenticode("Example Vendor", "CN=ExampleVendor"));
        var flow = new OperatorPromptFlow(
            platform: DoctorFindingPlatform.Windows,
            contentBuilder: (r, _) => OperatorPromptModel.BuildPromptContent(r, facts, DoctorFindingPlatform.Windows),
            alwaysAllowOfferEnabledProvider: () => AlwaysAllowOfferRuntimeGate.Evaluate(
                desktopAppsPaneWired: true,
                sealStoreHealth: SealStoreHealthState.HealthyCngKsp,
                isConfigReadOnly: false),
            monotonicNowMs: clock);

        var req = new OperatorRequest(
            Id: requestId,
            Session: "sess-1",
            Kind: OperatorPromptKind.Approval,
            Scope: "native_desktop_app",
            Tool: "open_session",
            Summary: $"open {appIdentity}",
            Prompt: "",
            Choices: [],
            Answers: [OperatorDecision.Approve, OperatorDecision.Deny],
            GrantScopes: ["session", "workspace"],
            Truncated: false,
            OmittedChoices: 0,
            DaemonTimeoutMs: 90_000,
            App: appIdentity,
            Category: "",
            Rememberable: true,
            AxTree: false,
            BackgroundAx: false);

        var showEffects = flow.Present(req);
        Assert.Contains(showEffects, e => e.Kind == PromptUIEffectKind.Show);

        var authEffects = flow.AlertReturned(
            requestId,
            new PromptReturn(PromptPress.Button(1), RememberAlways: true));
        var authEff = Assert.Single(authEffects, e => e.Kind == PromptUIEffectKind.Authenticate);

        var proofRes = OwnerAuthAndGateModel.AuthenticateForOwnerProof(
            new StubOwnerAuthenticator(OwnerAuthenticationResult.Authenticated),
            authEff.AuthReason!,
            authEff.AuthChangeDigest!,
            monotonicNowMs: clock);
        Assert.True(proofRes.IsAuthenticated);

        var persistEffects = flow.AuthenticationFinished(requestId, proofRes);
        var persistEff = Assert.Single(persistEffects, e => e.Kind == PromptUIEffectKind.PersistAlwaysAllow);
        Assert.NotNull(persistEff.PersistGrant);
        return (persistEff.PersistGrant!, requestId, persistEff.AppIdentity!);
    }

    [Fact]
    public void AlwaysAllowPersistGrantValidSingleEntrySucceedsAndReplayExpiredMismatchMultiFieldAllFailClosed()
    {
        long nowMs = 1_000;
        const string appPath = "path:C:\\Program Files\\Vendor\\Notes.exe";
        var keyStore = SealKeyStoreRead.Present(new SealKeyStoreRecord(TestSealKey, 1, []));

        // 1. Valid single-entry persist succeeds and consumes grant.
        var (grant1, reqId1, canonId1) = MintGrantViaPromptFlow("req-1", appPath, () => nowMs);
        var ok = DaemonSettingsWriteModel.PlanAlwaysAllowPersist(
            grant1,
            reqId1,
            canonId1,
            "2026-12-10T12:00:00Z",
            expectedBeforeBytes: null,
            currentDiskBytes: null,
            keyStore,
            isConfigReadOnly: false);
        Assert.True(ok.IsSuccess, ok.ErrorCode);
        Assert.True(grant1.IsConsumed);
        Assert.Equal(canonId1, ok.Plan!.AddedEntry.Id);
        Assert.Equal(DesktopAllowVia.Prompt, ok.Plan.AddedEntry.Via);
        Assert.Null(ok.Plan.AddedEntry.TeamId);

        // 2. Replaying the exact same grant fails closed and produces zero bytes.
        var replay = DaemonSettingsWriteModel.PlanAlwaysAllowPersist(
            grant1,
            reqId1,
            canonId1,
            "2026-12-10T12:00:01Z",
            expectedBeforeBytes: null,
            currentDiskBytes: null,
            keyStore,
            isConfigReadOnly: false);
        Assert.False(replay.IsSuccess);
        Assert.Equal("persist-grant-invalid", replay.ErrorCode);
        Assert.Null(replay.Plan);

        // 3. Expired grant (>= 60,000 ms monotonic) fails closed and writes nothing.
        var (grantExpired, reqExp, canonExp) = MintGrantViaPromptFlow("req-exp", appPath, () => nowMs);
        nowMs += AlwaysAllowPersistGrant.DefaultTtlMs;
        var expRes = DaemonSettingsWriteModel.PlanAlwaysAllowPersist(
            grantExpired,
            reqExp,
            canonExp,
            "2026-12-10T12:01:00Z",
            expectedBeforeBytes: null,
            currentDiskBytes: null,
            keyStore,
            isConfigReadOnly: false);
        Assert.False(expRes.IsSuccess);
        Assert.Equal("persist-grant-invalid", expRes.ErrorCode);
        Assert.Null(expRes.Plan);

        // 4. Wrong requestId or wrong canonicalIdentity fails closed and writes nothing.
        var (grantMismatch, reqMis, canonMis) = MintGrantViaPromptFlow("req-mis", appPath, () => nowMs);
        var wrongReq = DaemonSettingsWriteModel.PlanAlwaysAllowPersist(
            grantMismatch,
            "req-other",
            canonMis,
            "2026-12-10T12:01:05Z",
            expectedBeforeBytes: null,
            currentDiskBytes: null,
            keyStore,
            isConfigReadOnly: false);
        Assert.False(wrongReq.IsSuccess);
        Assert.Equal("persist-grant-invalid", wrongReq.ErrorCode);
        Assert.Null(wrongReq.Plan);

        var wrongId = DaemonSettingsWriteModel.PlanAlwaysAllowPersist(
            grantMismatch,
            reqMis,
            "path:C:\\Program Files\\Vendor\\Other.exe",
            "2026-12-10T12:01:05Z",
            expectedBeforeBytes: null,
            currentDiskBytes: null,
            keyStore,
            isConfigReadOnly: false);
        Assert.False(wrongId.IsSuccess);
        Assert.Equal("persist-grant-invalid", wrongId.ErrorCode);
        Assert.Null(wrongId.Plan);

        // 5. Multi-entry diff fails closed and writes nothing.
        var multiProposed = new DaemonSettings
        {
            Version = DaemonSettings.VersionV2,
            DesktopAlwaysAllow =
            [
                new DesktopAlwaysAllowEntry(canonMis, "2026-12-10T12:01:05Z", DesktopAllowVia.Prompt, null),
                new DesktopAlwaysAllowEntry("path:C:\\Program Files\\Vendor\\Sneaky.exe", "2026-12-10T12:01:05Z", DesktopAllowVia.Prompt, null),
            ],
        };
        var multiRes = DaemonSettingsWriteModel.PlanAlwaysAllowPersistWithProposed(
            grantMismatch,
            reqMis,
            canonMis,
            expectedBeforeBytes: null,
            currentDiskBytes: null,
            keyStore,
            multiProposed,
            isConfigReadOnly: false);
        Assert.False(multiRes.IsSuccess);
        Assert.Equal("grant-diff-violation", multiRes.ErrorCode);
        Assert.Null(multiRes.Plan);

        // 6. Unrelated widening field (e.g. adding eval capability or disableWebSecurity) fails closed.
        var widenedProposed = new DaemonSettings
        {
            Version = DaemonSettings.VersionV2,
            Capabilities = ["read", "eval"],
            DesktopAlwaysAllow =
            [
                new DesktopAlwaysAllowEntry(canonMis, "2026-12-10T12:01:05Z", DesktopAllowVia.Prompt, null),
            ],
        };
        var wideRes = DaemonSettingsWriteModel.PlanAlwaysAllowPersistWithProposed(
            grantMismatch,
            reqMis,
            canonMis,
            expectedBeforeBytes: null,
            currentDiskBytes: null,
            keyStore,
            widenedProposed,
            isConfigReadOnly: false);
        Assert.False(wideRes.IsSuccess);
        Assert.Equal("grant-diff-violation", wideRes.ErrorCode);
        Assert.Null(wideRes.Plan);

        // 7. Tampered DesktopListsGeneration or DesktopListsSeal in proposed diff fails closed.
        var badGenProposed = new DaemonSettings
        {
            Version = DaemonSettings.VersionV2,
            DesktopListsGeneration = 99,
            DesktopAlwaysAllow = [new DesktopAlwaysAllowEntry(canonMis, "2026-12-10T12:01:05Z", DesktopAllowVia.Prompt, null)],
        };
        var badGenRes = DaemonSettingsWriteModel.PlanAlwaysAllowPersistWithProposed(
            grantMismatch, reqMis, canonMis, null, null, keyStore, badGenProposed, isConfigReadOnly: false);
        Assert.False(badGenRes.IsSuccess);
        Assert.Equal("grant-diff-violation", badGenRes.ErrorCode);
        Assert.Null(badGenRes.Plan);

        var badSealProposed = new DaemonSettings
        {
            Version = DaemonSettings.VersionV2,
            DesktopListsSeal = Convert.ToBase64String(new byte[32]),
            DesktopAlwaysAllow = [new DesktopAlwaysAllowEntry(canonMis, "2026-12-10T12:01:05Z", DesktopAllowVia.Prompt, null)],
        };
        var badSealRes = DaemonSettingsWriteModel.PlanAlwaysAllowPersistWithProposed(
            grantMismatch, reqMis, canonMis, null, null, keyStore, badSealProposed, isConfigReadOnly: false);
        Assert.False(badSealRes.IsSuccess);
        Assert.Equal("grant-diff-violation", badSealRes.ErrorCode);
        Assert.Null(badSealRes.Plan);

        // 8. H5 BROWX_CONFIG_READONLY fails closed.
        var roRes = DaemonSettingsWriteModel.PlanAlwaysAllowPersist(
            grantMismatch,
            reqMis,
            canonMis,
            "2026-12-10T12:01:05Z",
            expectedBeforeBytes: null,
            currentDiskBytes: null,
            keyStore,
            isConfigReadOnly: true);
        Assert.False(roRes.IsSuccess);
        Assert.Equal("config-readonly", roRes.ErrorCode);
        Assert.Null(roRes.Plan);
    }

    [Fact]
    public void NonEmptyUnparseableBeforeBytesRefusesWriteFailClosed()
    {
        var keyStore = SealKeyStoreRead.Present(new SealKeyStoreRecord(TestSealKey, 1, []));
        var proposed = new DaemonSettings { Version = DaemonSettings.VersionV2, Capabilities = ["read"] };
        long nowMs = 1_000;
        var (grant, reqId, canonId) = MintGrantViaPromptFlow("req-corrupt", "path:C:\\Program Files\\Vendor\\Notes.exe", () => nowMs);

        var badInputs = new (string Raw, string ExpectedError)[]
        {
            ("{\"version\": 3}", "unsupported-version"),
            ("{not valid json", "invalid-json"),
            ("{\"version\":2,\"desktopAlwaysAllow\":[{\"id\":\"not-windows\",\"added\":\"2026-12-10T10:00:00Z\",\"via\":\"prompt\"}]}", "invalid-bundle-id"),
        };
        foreach (var (raw, expectedErr) in badInputs)
        {
            var rawBytes = Encoding.UTF8.GetBytes(raw);
            var writeRes = DaemonSettingsWriteModel.PlanSettingsWrite(
                rawBytes, rawBytes, keyStore, proposed, isConfigReadOnly: false, platform: DoctorFindingPlatform.Windows);
            Assert.False(writeRes.IsSuccess);
            Assert.Equal(expectedErr, writeRes.ErrorCode);
            Assert.Null(writeRes.Plan);

            var persistRes = DaemonSettingsWriteModel.PlanAlwaysAllowPersist(
                grant, reqId, canonId, "2026-12-10T12:00:00Z", rawBytes, rawBytes, keyStore, isConfigReadOnly: false);
            Assert.False(persistRes.IsSuccess);
            Assert.Equal(expectedErr, persistRes.ErrorCode);
            Assert.Null(persistRes.Plan);
        }
        Assert.False(grant.IsConsumed);
    }

    [Fact]
    public void WindowsPathAndAumidIdentitiesRoundTripThroughWriteAndP8SingleEntryPersistWithNullTeamId()
    {
        long nowMs = 2_000;
        const string pathId = "path:C:\\Program Files\\Vendor\\Editor.exe";
        const string aumidId = "aumid:Contoso.NotesApp_1234567890abc!App";
        var keyStore = SealKeyStoreRead.Present(new SealKeyStoreRecord(TestSealKey, 1, []));

        // 1. P8 single-entry persist for Windows path: identity (teamId: null).
        var (gPath, rPath, cPath) = MintGrantViaPromptFlow("req-win-path", pathId, () => nowMs);
        var p1 = DaemonSettingsWriteModel.PlanAlwaysAllowPersist(
            gPath, rPath, cPath, "2026-12-10T12:00:00Z", null, null, keyStore, isConfigReadOnly: false);
        Assert.True(p1.IsSuccess, p1.ErrorCode);
        Assert.Null(p1.Plan!.AddedEntry.TeamId);
        Assert.DoesNotContain("\"teamId\"", Encoding.UTF8.GetString(p1.Plan.ProposedBytes));

        // Seal committed v2 file at generation 1, then chain a P8 single-entry persist for Windows aumid: identity.
        var parsed1 = DaemonSettingsParser.Parse(p1.Plan.ProposedBytes, DoctorFindingPlatform.Windows).Settings!;
        parsed1.DesktopListsGeneration = 1;
        parsed1.DesktopListsSeal = DesktopSealModel.ComputeDesktopListsSeal(
            1, parsed1.DesktopAlwaysAllow, parsed1.DesktopPermaban, TestSealKey);
        var sealedBytes1 = DaemonSettingsWriteModel.EncodeDaemonSettingsV2Only(parsed1, DoctorFindingPlatform.Windows).Bytes!;
        Assert.Equal(DesktopSealVerificationKind.Verified, DesktopSealModel.VerifyDesktopListsSeal(parsed1, keyStore).Kind);

        var (gAumid, rAumid, cAumid) = MintGrantViaPromptFlow("req-win-aumid", aumidId, () => nowMs);
        var p2 = DaemonSettingsWriteModel.PlanAlwaysAllowPersist(
            gAumid, rAumid, cAumid, "2026-12-10T12:00:05Z", sealedBytes1, sealedBytes1, keyStore, isConfigReadOnly: false);
        Assert.True(p2.IsSuccess, p2.ErrorCode);
        var parsed2 = DaemonSettingsParser.Parse(p2.Plan!.ProposedBytes, DoctorFindingPlatform.Windows).Settings!;
        Assert.Equal(2, parsed2.DesktopAlwaysAllow!.Count);
        Assert.Equal(pathId, parsed2.DesktopAlwaysAllow[0].Id);
        Assert.Equal(aumidId, parsed2.DesktopAlwaysAllow[1].Id);
        Assert.All(parsed2.DesktopAlwaysAllow, e => Assert.Null(e.TeamId));

        // 2. Owner-authenticated PlanSettingsWrite adding a second Windows aumid: entry cleanly.
        var nextProposed = parsed2.Clone();
        nextProposed.DesktopListsGeneration = null;
        nextProposed.DesktopListsSeal = null;
        nextProposed.DesktopAlwaysAllow = [.. parsed2.DesktopAlwaysAllow, new DesktopAlwaysAllowEntry("aumid:Contoso.Calc_1234567890abc!App", "2026-12-10T12:00:10Z", DesktopAllowVia.Settings, null)];
        var encodedNext = DaemonSettingsWriteModel.EncodeDaemonSettingsV2Only(nextProposed, DoctorFindingPlatform.Windows).Bytes!;
        var digest = OwnerAuthAndGateModel.ComputeChangeDigest(sealedBytes1, encodedNext);
        var proof = OwnerAuthAndGateModel.AuthenticateForOwnerProof(
            new StubOwnerAuthenticator(OwnerAuthenticationResult.Authenticated), "allow Windows app", digest).Proof!;
        var writeRes = DaemonSettingsWriteModel.PlanSettingsWrite(
            sealedBytes1, sealedBytes1, keyStore, nextProposed, isConfigReadOnly: false, ownerProof: proof, platform: DoctorFindingPlatform.Windows);
        Assert.True(writeRes.IsSuccess, writeRes.ErrorCode);
        Assert.True(proof.IsConsumed);
        Assert.Equal(SettingGate.Owner, writeRes.Plan!.GateDecision.Gate);
    }

    [Fact]
    public void ConfigJsonRepairFailsClosedOnOversizedNonFiniteNumbersLike1e400()
    {
        var raw = Encoding.UTF8.GetBytes("{\"user\":{\"capabilities\":[\"read\"]},\"huge\":1e400}");
        var res = ConfigJsonRepairModel.PlanCapabilityRepair(
            raw, ["read", "navigation"], CapabilityRepairMode.AddMissing, configReadonly: false);
        Assert.False(res.IsSuccess);
        Assert.Equal("edit-failed", res.Refusal!.Code);
    }

    [Fact]
    public void StoreOnlyOperationalKeyEditsAndBackupRetentionPolicyWorkSafely()
    {
        var beforeBytes = Encoding.UTF8.GetBytes("{\"user\":{\"headless\":true}}\n");

        // Update actionTimeoutMs -> session restart, preserves headless.
        var editRes = ConfigJsonRepairModel.PlanStoreOnlyOperationalKeyEdit(
            beforeBytes,
            beforeBytes,
            StoreOnlyOperationalKey.ActionTimeoutMs,
            SettingValue.FromInt(15_000),
            configReadonly: false);
        Assert.True(editRes.IsSuccess, editRes.ErrorCode);
        Assert.Equal(SettingRestart.Session, editRes.Plan!.Restart);
        Assert.Contains("\"actionTimeoutMs\": 15000", editRes.Plan.Text);
        Assert.Contains("\"headless\":true", editRes.Plan.Text);

        // H5 readonly blocks store-only edits.
        var ro = ConfigJsonRepairModel.PlanStoreOnlyOperationalKeyEdit(
            beforeBytes,
            beforeBytes,
            StoreOnlyOperationalKey.DefaultViewport,
            SettingValue.FromViewport(1280, 720),
            configReadonly: true);
        Assert.False(ro.IsSuccess);
        Assert.Equal("config-readonly", ro.ErrorCode);

        // TOCTOU mismatch blocks store-only edits.
        var toctou = ConfigJsonRepairModel.PlanStoreOnlyOperationalKeyEdit(
            beforeBytes,
            Encoding.UTF8.GetBytes("{\"user\":{}}\n"),
            StoreOnlyOperationalKey.DefaultDevice,
            SettingValue.FromString("Pixel 7"),
            configReadonly: false);
        Assert.False(toctou.IsSuccess);
        Assert.Equal("file-changed-concurrently", toctou.ErrorCode);

        // Backup retention prunes only oldest Browxai-owned backups past cap and never touches unrelated files.
        var siblings = new[]
        {
            "config.json",
            "other-tool.bak",
            "config.json.browxai.bak.20261201T000000Z",
            "config.json.browxai.bak.20261202T000000Z",
            "config.json.browxai.bak.20261203T000000Z",
            "config.json.browxai.bak.20261204T000000Z",
        };
        var toPrune = BackupRetentionPolicy.SelectBackupsToPrune(siblings, "config.json", maxRetained: 2);
        Assert.Equal(
            [
                "config.json.browxai.bak.20261202T000000Z",
                "config.json.browxai.bak.20261201T000000Z",
            ],
            toPrune);
    }
}
