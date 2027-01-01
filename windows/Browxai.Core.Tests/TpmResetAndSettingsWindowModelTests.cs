#nullable enable

using System;
using System.Collections.Generic;
using System.Linq;
using System.Text;
using Xunit;

namespace Browxai.Core.Tests;

public sealed class TpmResetAndSettingsWindowModelTests
{
    private sealed class StubOwnerAuthenticator(OwnerAuthenticationResult result) : IOwnerAuthenticator
    {
        public OwnerAuthenticationResult Authenticate(string reason) => result;
    }

    private static TpmResetObservedStatus DeleteBothStatus(
        IReadOnlyList<string>? onDiskBans = null,
        IReadOnlyList<string>? envBans = null) =>
        new(
            SealKeyFilePresent: false,
            PermabanMirrorFilePresent: false,
            TpmAuthKeysPresent: true,
            TpmProbeState: "available",
            HighestAuthKeyGeneration: 4,
            KeyStrength: SealKeyStrength.CngKsp,
            OnDiskPermabanIds: onDiskBans ?? ["path:C:\\Program Files\\Bank\\Vault.exe"],
            InheritedEnvPermabanIds: envBans ?? ["path:C:\\Program Files\\Corp\\Admin.exe"]);

    [Fact]
    public void TpmResetStateMachineSucceedsOnExactDeleteBothAndPreservesAllOnDiskAndEnvBansAsUnverified()
    {
        long nowMs = 5_000;
        var sm = new TpmResetStateMachine(() => nowMs);
        var status = DeleteBothStatus();

        var openRes = sm.OpenDialog(status);
        Assert.True(openRes.IsSuccess, openRes.RefusalCode);
        var session = openRes.Session!;
        Assert.Equal(32, session.DialogNonceHex.Length);
        Assert.False(sm.CanConfirmNow());

        // Premature click before 750 ms accidental-click guard fails closed AND burns the dialog nonce!
        nowMs += 500;
        var prematureProof = OwnerAuthAndGateModel.AuthenticateForOwnerProof(
            new StubOwnerAuthenticator(OwnerAuthenticationResult.Authenticated),
            "reset TPM key family",
            session.ResetDigest,
            monotonicNowMs: () => nowMs).Proof!;
        var tooEarly = sm.AuthorizeReset(prematureProof, session.DialogNonceHex, status);
        Assert.False(tooEarly.IsSuccess);
        Assert.Equal("confirm-delay-not-elapsed", tooEarly.RefusalCode);
        Assert.False(prematureProof.IsConsumed);

        // Reusing the burned nonce after waiting fails closed with reset-nonce-replayed.
        nowMs += 300;
        var burnedReuse = sm.AuthorizeReset(prematureProof, session.DialogNonceHex, status);
        Assert.False(burnedReuse.IsSuccess);
        Assert.Equal("reset-nonce-replayed", burnedReuse.RefusalCode);

        // Opening a fresh dialog yields a new CSPRNG nonce; after 750 ms, valid nonce + proof succeeds.
        var fresh = sm.OpenDialog(status).Session!;
        Assert.NotEqual(session.DialogNonceHex, fresh.DialogNonceHex);
        nowMs += 800;
        Assert.True(sm.CanConfirmNow());
        var proof = OwnerAuthAndGateModel.AuthenticateForOwnerProof(
            new StubOwnerAuthenticator(OwnerAuthenticationResult.Authenticated),
            "reset TPM key family",
            fresh.ResetDigest,
            monotonicNowMs: () => nowMs).Proof!;
        var ok = sm.AuthorizeReset(proof, fresh.DialogNonceHex, status);
        Assert.True(ok.IsSuccess, ok.RefusalCode);
        Assert.True(proof.IsConsumed);
        Assert.Equal(TpmResetStateMachine.FixedHelperSubcommand, ok.Plan!.FixedHelperSubcommand);
        Assert.True(ok.Plan.UnverifiedBansPreserved);
        Assert.Empty(ok.Plan.VerifiedPermabanAfterReset);
        Assert.Empty(ok.Plan.AlwaysAllowAfterReset);
        Assert.Equal(1UL, ok.Plan.NextCleanSaveGeneration);

        // Zero unenforced bans across reset: on-disk, env, and built-in bans all stay enforced as unverified!
        Assert.Contains("path:C:\\Program Files\\Bank\\Vault.exe", ok.Plan.UnverifiedEnforcedPermaban, StringComparer.OrdinalIgnoreCase);
        Assert.Contains("path:C:\\Program Files\\Corp\\Admin.exe", ok.Plan.UnverifiedEnforcedPermaban, StringComparer.OrdinalIgnoreCase);
        foreach (var builtIn in DesktopIdentity.BuiltInPermabanWindows)
        {
            Assert.Contains(builtIn.Key, ok.Plan.UnverifiedEnforcedPermaban, StringComparer.OrdinalIgnoreCase);
        }

        // Replaying the consumed nonce fails closed!
        var replay = sm.AuthorizeReset(proof, fresh.DialogNonceHex, status);
        Assert.False(replay.IsSuccess);
        Assert.Equal("reset-nonce-replayed", replay.RefusalCode);
    }

    [Fact]
    public void TpmResetStateMachineRefusesNonDeleteBothProviderUnavailableWrongNonceAndDistinctDialogsUseFreshCsprngNonces()
    {
        long nowMs = 1_000;
        var sm = new TpmResetStateMachine(() => nowMs);

        // Non-delete-both states all refuse seal-reset-not-required.
        var nonDeleteBothStates = new[]
        {
            new TpmResetObservedStatus(true, false, true, "available"),
            new TpmResetObservedStatus(false, true, true, "available"),
            new TpmResetObservedStatus(true, true, true, "available"),
            new TpmResetObservedStatus(false, false, false, "available"),
            new TpmResetObservedStatus(false, false, true, "available", KeyStrength: SealKeyStrength.DpapiFallback),
        };
        foreach (var state in nonDeleteBothStates)
        {
            var res = sm.OpenDialog(state);
            Assert.False(res.IsSuccess);
            Assert.Equal("seal-reset-not-required", res.RefusalCode);
        }

        // ProviderUnavailable and transient TPM errors refuse seal-provider-unavailable.
        foreach (var probe in new[] { "provider-unavailable", "transient-error", "unavailable", "" })
        {
            var res = sm.OpenDialog(new TpmResetObservedStatus(false, false, true, probe));
            Assert.False(res.IsSuccess);
            Assert.Equal("seal-provider-unavailable", res.RefusalCode);
        }

        // Two dialogs on identical status produce distinct CSPRNG nonces and digests (zero timestamp buckets).
        var status = DeleteBothStatus();
        var s1 = sm.OpenDialog(status).Session!;
        sm.CancelDialog();
        var s2 = sm.OpenDialog(status).Session!;
        Assert.NotEqual(s1.DialogNonceHex, s2.DialogNonceHex);
        Assert.NotEqual(s1.ResetDigest, s2.ResetDigest);

        // Wrong nonce or cancelled dialog nonce is rejected.
        nowMs += 1_000;
        var proof2 = OwnerAuthAndGateModel.AuthenticateForOwnerProof(
            new StubOwnerAuthenticator(OwnerAuthenticationResult.Authenticated),
            "reset",
            s2.ResetDigest,
            monotonicNowMs: () => nowMs).Proof!;
        var cancelledReplay = sm.AuthorizeReset(proof2, s1.DialogNonceHex, status);
        Assert.False(cancelledReplay.IsSuccess);
        Assert.Equal("reset-nonce-replayed", cancelledReplay.RefusalCode);

        var wrongNonce = sm.AuthorizeReset(proof2, "00000000000000000000000000000000", status);
        Assert.False(wrongNonce.IsSuccess);
        Assert.Equal("reset-nonce-mismatch", wrongNonce.RefusalCode);
        Assert.False(proof2.IsConsumed);
        // Post-eligibility wrong-nonce failure burned s2's nonce so it cannot be reused.
        Assert.Equal("reset-nonce-replayed", sm.AuthorizeReset(proof2, s2.DialogNonceHex, status).RefusalCode);

        // Failed auth proof also burns the dialog nonce so retry requires a fresh dialog.
        var s3 = sm.OpenDialog(status).Session!;
        nowMs += 1_000;
        var badDigestProof = OwnerAuthAndGateModel.AuthenticateForOwnerProof(
            new StubOwnerAuthenticator(OwnerAuthenticationResult.Authenticated),
            "reset",
            "wrong-digest",
            monotonicNowMs: () => nowMs).Proof!;
        Assert.Equal("owner-auth-invalid", sm.AuthorizeReset(badDigestProof, s3.DialogNonceHex, status).RefusalCode);
        Assert.Equal("reset-nonce-replayed", sm.AuthorizeReset(badDigestProof, s3.DialogNonceHex, status).RefusalCode);

        // Status changing to ProviderUnavailable mid-dialog refuses before consuming proof.
        var s4 = sm.OpenDialog(status).Session!;
        nowMs += 1_000;
        var proof4 = OwnerAuthAndGateModel.AuthenticateForOwnerProof(
            new StubOwnerAuthenticator(OwnerAuthenticationResult.Authenticated),
            "reset",
            s4.ResetDigest,
            monotonicNowMs: () => nowMs).Proof!;
        var midTransient = sm.AuthorizeReset(
            proof4,
            s4.DialogNonceHex,
            status with { TpmProbeState = "transient-error" });
        Assert.False(midTransient.IsSuccess);
        Assert.Equal("seal-provider-unavailable", midTransient.RefusalCode);
        Assert.False(proof4.IsConsumed);
    }

    [Fact]
    public void RuntimeAlwaysAllowOfferEnabledCoversAll20StateCombinationsAndUpdatesLiveInPromptFlow()
    {
        var healthStates = Enum.GetValues<SealStoreHealthState>();
        var totalChecked = 0;
        var enabledCount = 0;

        foreach (var paneWired in new[] { false, true })
        {
            foreach (var health in healthStates)
            {
                foreach (var readOnly in new[] { false, true })
                {
                    totalChecked++;
                    var actual = AlwaysAllowOfferRuntimeGate.Evaluate(paneWired, health, readOnly);
                    var expected = paneWired
                        && health == SealStoreHealthState.HealthyCngKsp
                        && !readOnly;
                    Assert.Equal(expected, actual);
                    if (actual) enabledCount++;
                }
            }
        }
        Assert.Equal(20, totalChecked);
        Assert.Equal(1, enabledCount);

        // Dynamic provider updates live inside OperatorPromptFlow between prompts.
        var sealHealth = SealStoreHealthState.HealthyCngKsp;
        var readOnlyFlag = false;
        var flow = new OperatorPromptFlow(
            platform: DoctorFindingPlatform.Windows,
            alwaysAllowOfferEnabledProvider: () =>
                AlwaysAllowOfferRuntimeGate.Evaluate(true, sealHealth, readOnlyFlag));

        var req = new OperatorRequest(
            Id: "dyn-1",
            Session: "s1",
            Kind: OperatorPromptKind.Approval,
            Scope: "native_desktop_app",
            Tool: "open_session",
            Summary: "open notes",
            Prompt: "",
            Choices: [],
            Answers: [OperatorDecision.Approve, OperatorDecision.Deny],
            GrantScopes: ["session", "workspace"],
            Truncated: false,
            OmittedChoices: 0,
            DaemonTimeoutMs: 90_000,
            App: "path:C:\\Program Files\\Vendor\\Notes.exe",
            Category: "",
            Rememberable: true,
            AxTree: false,
            BackgroundAx: false);

        var signedFacts = new DesktopAppFacts("Notes", DesktopAppSigner.Authenticode("Example Vendor", "CN=ExampleVendor"));
        Assert.True(flow.AlwaysAllowEligible(req, signedFacts));

        sealHealth = SealStoreHealthState.DpapiFallbackDegraded;
        Assert.False(flow.AlwaysAllowEligible(req, signedFacts));

        sealHealth = SealStoreHealthState.HealthyCngKsp;
        readOnlyFlag = true;
        Assert.False(flow.AlwaysAllowEligible(req, signedFacts));

        readOnlyFlag = false;
        Assert.True(flow.AlwaysAllowEligible(req, signedFacts));
    }

    [Fact]
    public void DesktopAppNeedsPersonFailClosedInvariantEnforcedAcrossMissingChannelR5AndR7()
    {
        const string app = "path:C:\\Program Files\\Vendor\\App.exe";

        // Unlisted app without operator channel -> desktop-app-needs-person.
        var noChannel = DesktopOpenGatePolicy.Evaluate(
            app,
            hasAuthenticatedOperatorChannel: false,
            operatorChannelSupportsDesktopPromptV2: false,
            isSealedAlwaysAllow: false,
            isHighReach: false,
            isMigratedOrInheritedEnvAllow: false,
            isEffectivePermabanned: false,
            isSelfApp: false,
            runtimeAlwaysAllowOfferEnabled: true);
        Assert.Equal(DesktopOpenGateOutcomeKind.RefuseFailClosed, noChannel.Kind);
        Assert.Equal(DesktopOpenGateDecision.NeedsPersonErrorCode, noChannel.ErrorCode);

        // R5 high-reach sealed allow without v2 authenticated channel -> desktop-app-needs-person.
        var r5NoV2 = DesktopOpenGatePolicy.Evaluate(
            app,
            hasAuthenticatedOperatorChannel: true,
            operatorChannelSupportsDesktopPromptV2: false,
            isSealedAlwaysAllow: true,
            isHighReach: true,
            isMigratedOrInheritedEnvAllow: false,
            isEffectivePermabanned: false,
            isSelfApp: false,
            runtimeAlwaysAllowOfferEnabled: true);
        Assert.Equal(DesktopOpenGateOutcomeKind.RefuseFailClosed, r5NoV2.Kind);
        Assert.Equal(DesktopOpenGateDecision.NeedsPersonErrorCode, r5NoV2.ErrorCode);

        // R5 high-reach sealed allow WITH v2 channel and P8 on -> AllowWithPassiveNotice.
        var r5Ok = DesktopOpenGatePolicy.Evaluate(
            app,
            hasAuthenticatedOperatorChannel: true,
            operatorChannelSupportsDesktopPromptV2: true,
            isSealedAlwaysAllow: true,
            isHighReach: true,
            isMigratedOrInheritedEnvAllow: false,
            isEffectivePermabanned: false,
            isSelfApp: false,
            runtimeAlwaysAllowOfferEnabled: true,
            highReachAlwaysAllowEnabled: true);
        Assert.Equal(DesktopOpenGateOutcomeKind.AllowWithPassiveNotice, r5Ok.Kind);

        // P8 off: high-reach unlisted hides the Always Allow checkbox; sealed via:settings high-reach still prompts live (R5/R8).
        var unlistedP8Off = DesktopOpenGatePolicy.Evaluate(
            app, true, true, isSealedAlwaysAllow: false, isHighReach: true, isMigratedOrInheritedEnvAllow: false,
            isEffectivePermabanned: false, isSelfApp: false, runtimeAlwaysAllowOfferEnabled: true, highReachAlwaysAllowEnabled: false);
        Assert.Equal(DesktopOpenGateOutcomeKind.RequireLivePersonPrompt, unlistedP8Off.Kind);
        Assert.False(unlistedP8Off.OfferAlwaysAllow);

        var sealedHighReachP8Off = DesktopOpenGatePolicy.Evaluate(
            app, true, true, isSealedAlwaysAllow: true, isHighReach: true, isMigratedOrInheritedEnvAllow: false,
            isEffectivePermabanned: false, isSelfApp: false, runtimeAlwaysAllowOfferEnabled: true, highReachAlwaysAllowEnabled: false);
        Assert.Equal(DesktopOpenGateOutcomeKind.RequireLivePersonPrompt, sealedHighReachP8Off.Kind);
        Assert.False(sealedHighReachP8Off.OfferAlwaysAllow);

        // R7 inherited env / migrated high-reach -> requires live prompt with Always Allow hidden!
        var r7 = DesktopOpenGatePolicy.Evaluate(
            app,
            hasAuthenticatedOperatorChannel: true,
            operatorChannelSupportsDesktopPromptV2: true,
            isSealedAlwaysAllow: true,
            isHighReach: true,
            isMigratedOrInheritedEnvAllow: true,
            isEffectivePermabanned: false,
            isSelfApp: false,
            runtimeAlwaysAllowOfferEnabled: true);
        Assert.Equal(DesktopOpenGateOutcomeKind.RequireLivePersonPrompt, r7.Kind);
        Assert.False(r7.OfferAlwaysAllow);

        // Self-app and effective permaban fail closed regardless of channel.
        var selfRefuse = DesktopOpenGatePolicy.Evaluate(
            app, true, true, true, false, false, false, isSelfApp: true, true);
        Assert.Equal(DesktopOpenGateDecision.SelfAppErrorCode, selfRefuse.ErrorCode);

        var banRefuse = DesktopOpenGatePolicy.Evaluate(
            app, true, true, true, false, false, isEffectivePermabanned: true, false, true);
        Assert.Equal(DesktopOpenGateDecision.PermabannedErrorCode, banRefuse.ErrorCode);
    }

    [Fact]
    public void SettingsWindowPanesSearchBatchedEditSessionAndH5ReadOnlyLockWorkEndToEnd()
    {
        Assert.Equal(16, SettingsWindowModel.Panes.Count);
        Assert.False(SettingsWindowModel.WindowsPhonesSupport.IosSupported);
        Assert.True(SettingsWindowModel.WindowsPhonesSupport.IosMacosOnly);
        Assert.True(SettingsWindowModel.WindowsPhonesSupport.AndroidSupported);
        Assert.Equal("set", SettingsWindowModel.FormatCredentialPresence(true));
        Assert.Equal("not set", SettingsWindowModel.FormatCredentialPresence(false));

        // Sidebar search finds settings across panes by title/id/keyword.
        var hits = SettingsWindowModel.SearchSettings("sandbox");
        Assert.Contains(hits, h => h.SettingId == "browser.chromiumSandbox" && h.Pane == SettingsWindowPane.Browser);

        // H5 BROWX_CONFIG_READONLY blocks all mutations, Export, and Import.
        var baseline = new DaemonSettings { Version = DaemonSettings.VersionV2 };
        var roSession = new SettingsEditSession(baseline, DesktopSealVerification.NoAllowsToSeal, isConfigReadOnly: true);
        Assert.False(roSession.CanMutate);
        Assert.Equal("config-readonly", roSession.StageSetting("browser.headless", SettingValue.FromBool(true)).ErrorCode);
        Assert.Equal("config-readonly", roSession.StageCapabilities(["read"]).ErrorCode);
        Assert.Equal("config-readonly", SettingsWindowModel.ExportSettings(baseline, isConfigReadOnly: true).ErrorCode);
        Assert.Equal("config-readonly", SettingsWindowModel.ValidateImportSettings(baseline, isConfigReadOnly: true).ErrorCode);

        // Tampered unverified settings are scrubbed when seeding SettingsEditSession (never carried into edits).
        var tamperedFile = new DaemonSettings
        {
            Version = DaemonSettings.VersionV2,
            DesktopAlwaysAllow = [new DesktopAlwaysAllowEntry("path:C:\\Apps\\Tampered.exe", "2026-12-10T10:00:00Z", DesktopAllowVia.Prompt, null)],
            DesktopPermaban = [new DesktopPermabanEntry("path:C:\\Apps\\Bank.exe", "2026-12-10T09:00:00Z")],
            Settings = new Dictionary<string, SettingValue>(StringComparer.Ordinal)
            {
                ["browser.disableWebSecurity"] = SettingValue.FromBool(true),
                ["browser.headless"] = SettingValue.FromBool(true),
            },
        };
        var scrubbedSession = new SettingsEditSession(
            tamperedFile,
            DesktopSealVerification.Failed(DesktopSealFailureReason.SealMismatch),
            isConfigReadOnly: false);
        Assert.Null(scrubbedSession.SeededBaseline.DesktopAlwaysAllow);
        Assert.False(scrubbedSession.SeededBaseline.Settings.ContainsKey("browser.disableWebSecurity"));
        Assert.True(scrubbedSession.SeededBaseline.Settings.ContainsKey("browser.headless"));
        Assert.Single(scrubbedSession.SeededBaseline.DesktopPermaban!);

        // Writable batched session stages edits, computes S4 gate, redacts secrets in diff, and supports Discard.
        var session = new SettingsEditSession(baseline, DesktopSealVerification.NoAllowsToSeal, isConfigReadOnly: false);
        Assert.True(session.StageSetting("browser.disableWebSecurity", SettingValue.FromBool(true)).Accepted);
        Assert.True(session.HasPendingChanges);
        var gate = session.EvaluatePendingGate(DoctorFindingPlatform.Windows);
        Assert.Equal(SettingGate.Owner, gate.Gate);
        Assert.Contains(gate.WideningChanges, w => w.Id == "browser.disableWebSecurity");

        // Secret/secret-adjacent setting in diff never exposes raw value.
        var secretSpec = SettingsRegistry.Specs.First(s =>
            s.Status == SettingStatus.Settable
            && s.Env is not null
            && s.FileKey is null
            && DaemonEffectiveRecordModel.IsSecretOrAdjacent(s));
        if (secretSpec.Type == SettingType.NameList)
        {
            Assert.True(session.StageSetting(secretSpec.Id, SettingValue.FromStringList(["MY_SECRET_NAME"])).Accepted);
            var secretDiff = Assert.Single(session.BuildDiffSummary(), d => d.SettingId == secretSpec.Id);
            Assert.True(secretDiff.Redacted);
            Assert.Equal("not set", secretDiff.BeforeDisplay);
            Assert.Equal("set", secretDiff.AfterDisplay);
            Assert.DoesNotContain("MY_SECRET_NAME", secretDiff.AfterDisplay);
        }

        session.Discard();
        Assert.False(session.HasPendingChanges);
    }

    [Fact]
    public void DesktopAppsAndAdvancedPaneModelsEnforceConflictsAuthClassificationS6RedactionAndExportImportGuards()
    {
        const string bankExe = "path:C:\\Program Files\\Bank\\Vault.exe";
        var settings = new DaemonSettings
        {
            Version = DaemonSettings.VersionV2,
            DesktopAlwaysAllow =
            [
                new DesktopAlwaysAllowEntry(bankExe, "2026-12-10T10:00:00Z", DesktopAllowVia.Prompt, null),
            ],
            DesktopPermaban =
            [
                new DesktopPermabanEntry(bankExe, "2026-12-10T10:05:00Z"),
            ],
        };

        var snap = SettingsWindowModel.BuildDesktopAppsSnapshot(
            settings,
            verifiedPermabanIds: [],
            inheritedEnvPermabanIds: [],
            resetStatus: DeleteBothStatus([bankExe], []));
        Assert.Single(snap.UnverifiedOnDiskPermabanIds, bankExe);
        Assert.Single(snap.ConflictingAllowIds, bankExe);
        Assert.True(snap.ShowDeleteBothTpmReset);
        Assert.Equal(SettingGate.Owner, SettingsWindowModel.ClassifyDesktopAppsAction(DesktopAppsActionKind.AddAlwaysAllow));
        Assert.Equal(SettingGate.Owner, SettingsWindowModel.ClassifyDesktopAppsAction(DesktopAppsActionKind.RemovePermaban));
        Assert.Equal(SettingGate.None, SettingsWindowModel.ClassifyDesktopAppsAction(DesktopAppsActionKind.RemoveAlwaysAllow));
        Assert.Equal(SettingGate.None, SettingsWindowModel.ClassifyDesktopAppsAction(DesktopAppsActionKind.RevokeAllAlwaysAllow));
        Assert.Equal(SettingGate.None, SettingsWindowModel.ClassifyDesktopAppsAction(DesktopAppsActionKind.AddPermaban));

        // Advanced snapshot: H4 launch-env override produces PowerShell Remove-Item hint; secret/hard-line cannot be adopted.
        var entries = new Dictionary<string, EffectiveSettingEntry>(StringComparer.Ordinal)
        {
            ["browser.headless"] = new("browser.headless", EffectiveSettingSource.LaunchEnvironment, false, "1", null),
            ["credentials.provider"] = new("credentials.provider", EffectiveSettingSource.LaunchEnvironment, true, "secret-leaked", true),
        };
        var record = new DaemonEffectiveRecord(
            1,
            1234,
            1_700_000_000_000,
            "2026-12-10T10:00:00Z",
            new EffectiveSettingsFileMetadata(
                DaemonEffectiveRecordModel.WindowsDefaultSettingsDisplayPath,
                2,
                "2026-12-10T10:00:00Z",
                EffectiveHandoffStatus.Applied,
                null,
                null,
                SealKeyStrength.CngKsp),
            entries);

        var adv = SettingsWindowModel.BuildAdvancedSnapshot(record, isConfigReadOnly: false);
        Assert.Equal(SealKeyStrength.CngKsp, adv.SealKeyStrength);
        var headlessRow = Assert.Single(adv.Rows, r => r.Id == "browser.headless");
        Assert.True(headlessRow.IsLaunchEnvOverride);
        Assert.True(headlessRow.CanAdopt);
        Assert.Equal(
            "Remove-Item Env:BROWX_HEADLESS; [Environment]::SetEnvironmentVariable('BROWX_HEADLESS',$null,'User')",
            headlessRow.PowerShellUnsetHint);

        // Export omits non-exportable settings; Import refuses them.
        var nonExportable = SettingsRegistry.Specs.First(s =>
            s.Status == SettingStatus.Settable && !s.Exportable && s.Env is not null && s.FileKey is null);
        var withNonExportable = new DaemonSettings
        {
            Version = DaemonSettings.VersionV2,
            Settings = new Dictionary<string, SettingValue>(StringComparer.Ordinal)
            {
                ["browser.headless"] = SettingValue.FromBool(true),
                [nonExportable.Id] = SettingValue.FromString("placeholder"),
            },
        };
        var exportRes = SettingsWindowModel.ExportSettings(withNonExportable, isConfigReadOnly: false);
        Assert.True(exportRes.IsSuccess);
        Assert.Contains(nonExportable.Id, exportRes.OmittedSettingIds);
        Assert.False(exportRes.Exported!.Settings.ContainsKey(nonExportable.Id));
        Assert.True(exportRes.Exported.Settings.ContainsKey("browser.headless"));

        var importRefused = SettingsWindowModel.ValidateImportSettings(withNonExportable, isConfigReadOnly: false);
        Assert.False(importRefused.Accepted);
        Assert.Equal("non-exportable-key", importRefused.ErrorCode);

        // Redacted Health report emits zero tokens/paths/origins/app names.
        var report = SettingsWindowModel.BuildRedactedHealthReport(
            "0.29.1",
            "running",
            SealKeyStrength.CngKsp,
            isConfigReadOnly: false,
            DoctorFindingsRegistry.Specs.Take(2).ToList());
        Assert.Contains("seal_key_strength: cng-ksp", report);
        Assert.Contains("findings_count: 2", report);
        Assert.DoesNotContain("BROWX_OPERATOR_TOKEN", report);
    }

    [Fact]
    public void StorageWorkspaceAndSafeLogRevealGuardsRefuseOverlapsReparsePointsAndExecutables()
    {
        const string localBrowxai = "C:\\Users\\TestUser\\AppData\\Local\\Browxai";
        const string roamingBrowxai = "C:\\Users\\TestUser\\AppData\\Roaming\\browxai";
        const string userProfile = "C:\\Users\\TestUser";

        // Workspace overlap refusals.
        Assert.False(StorageWorkspaceGuard.ValidateWorkspacePath(localBrowxai, localBrowxai, roamingBrowxai, userProfile).Allowed);
        Assert.False(StorageWorkspaceGuard.ValidateWorkspacePath($"{localBrowxai}\\Sub", localBrowxai, roamingBrowxai, userProfile).Allowed);
        Assert.False(StorageWorkspaceGuard.ValidateWorkspacePath("C:\\Users\\TestUser\\AppData\\Local", localBrowxai, roamingBrowxai, userProfile).Allowed);
        Assert.False(StorageWorkspaceGuard.ValidateWorkspacePath(roamingBrowxai, localBrowxai, roamingBrowxai, userProfile).Allowed);
        Assert.False(StorageWorkspaceGuard.ValidateWorkspacePath(userProfile, localBrowxai, roamingBrowxai, userProfile).Allowed);
        Assert.False(StorageWorkspaceGuard.ValidateWorkspacePath("C:\\Users", localBrowxai, roamingBrowxai, userProfile).Allowed);

        // Dedicated subfolder under user profile succeeds; reparse-point precondition fails closed.
        var wsOk = StorageWorkspaceGuard.ValidateWorkspacePath(
            "C:\\Users\\TestUser\\BrowxaiWork", localBrowxai, roamingBrowxai, userProfile);
        Assert.True(wsOk.Allowed);
        Assert.Equal("reparse-point-refused", StorageWorkspaceGuard.ValidateWorkspacePath(
            "C:\\Users\\TestUser\\BrowxaiWork", localBrowxai, roamingBrowxai, userProfile, isReparsePoint: true).ErrorCode);

        // Diagnostics safe log reveal: explicit allowlist (.log files and directories ONLY).
        const string logsRoot = "C:\\Users\\TestUser\\AppData\\Local\\Browxai\\Logs";
        Assert.True(SafeLogRevealGuard.ValidateRevealTarget(
            $"{logsRoot}\\browxai.log", logsRoot, isReparsePoint: false, isOwnedByCurrentUser: true, SafeLogRevealTargetKind.RegularFile).Allowed);
        Assert.True(SafeLogRevealGuard.ValidateRevealTarget(
            logsRoot, logsRoot, isReparsePoint: false, isOwnedByCurrentUser: true, SafeLogRevealTargetKind.Directory).Allowed);
        Assert.True(SafeLogRevealGuard.ValidateRevealTarget(
            $"{logsRoot}\\archive", logsRoot, isReparsePoint: false, isOwnedByCurrentUser: true, SafeLogRevealTargetKind.Directory).Allowed);
        Assert.Equal("reparse-point-refused", SafeLogRevealGuard.ValidateRevealTarget(
            $"{logsRoot}\\browxai.log", logsRoot, isReparsePoint: true, isOwnedByCurrentUser: true, SafeLogRevealTargetKind.RegularFile).ErrorCode);
        Assert.Equal("owner-mismatch", SafeLogRevealGuard.ValidateRevealTarget(
            $"{logsRoot}\\browxai.log", logsRoot, isReparsePoint: false, isOwnedByCurrentUser: false, SafeLogRevealTargetKind.RegularFile).ErrorCode);
        Assert.Equal("outside-log-root", SafeLogRevealGuard.ValidateRevealTarget(
            "C:\\Windows\\System32\\cmd.exe", logsRoot, isReparsePoint: false, isOwnedByCurrentUser: true, SafeLogRevealTargetKind.RegularFile).ErrorCode);
        foreach (var refusedName in new[] { "evil.exe", "notes.txt", "run.bat", "shortcut.lnk", "script.ps1", "README", ".log", "browxai.log.exe" })
        {
            Assert.Equal("target-not-allowlisted", SafeLogRevealGuard.ValidateRevealTarget(
                $"{logsRoot}\\{refusedName}", logsRoot, isReparsePoint: false, isOwnedByCurrentUser: true, SafeLogRevealTargetKind.RegularFile).ErrorCode);
        }
    }

    [Fact]
    public void DesktopUsageModelParsesEncodesEvictsOldestAt256CapAndCoalescesWrites()
    {
        var t0 = new DateTimeOffset(2026, 12, 10, 12, 0, 0, TimeSpan.Zero);
        const string app = "path:C:\\Program Files\\Vendor\\Notes.exe";
        var coalescer = new DesktopUsageWriteCoalescer(platform: DoctorFindingPlatform.Windows);

        Assert.True(coalescer.RecordAndShouldFlush(app, t0));
        Assert.False(coalescer.RecordAndShouldFlush(app, t0.AddSeconds(30)));
        Assert.True(coalescer.RecordAndShouldFlush(app, t0.AddSeconds(60)));

        // Built-in permabanned / self app refused.
        Assert.False(coalescer.RecordAndShouldFlush("path:C:\\Windows\\System32\\consent.exe", t0));

        var encoded = DesktopUsageModel.Encode(coalescer.Usage, DoctorFindingPlatform.Windows);
        Assert.NotNull(encoded);
        var reparsed = DesktopUsageModel.Parse(encoded!, DoctorFindingPlatform.Windows);
        Assert.True(reparsed.IsSuccess);
        Assert.Single(reparsed.Usage!.Apps);
        Assert.Equal("2026-12-10T12:01:00Z", reparsed.Usage.Apps[app.ToLowerInvariant()]);

        // Evicts oldest timestamp deterministically past 256 entries.
        var usage = DesktopAppUsage.Empty;
        for (var i = 0; i < DesktopUsageModel.MaxEntries + 5; i++)
        {
            usage = DesktopUsageModel.RecordUse(
                usage,
                $"path:C:\\Apps\\App{i:D3}.exe",
                t0.AddSeconds(i),
                DoctorFindingPlatform.Windows)!;
        }
        Assert.Equal(DesktopUsageModel.MaxEntries, usage.Apps.Count);
        Assert.False(usage.Apps.ContainsKey("path:c:\\apps\\app000.exe"));
        Assert.True(usage.Apps.ContainsKey("path:c:\\apps\\app260.exe"));
    }

    [Fact]
    public void McpClientsWindowsModelCoversAll5ClientsZeroPathSpawnsAndSafeJsonTomlTransforms()
    {
        Assert.Equal(5, McpClientsWindowsModel.Clients.Count);
        Assert.All(McpClientsWindowsModel.Clients, c => Assert.False(c.SpawnsCliFromPath));

        var agy = McpClientsWindowsModel.GetDescriptor(WindowsMcpClientId.Antigravity);
        Assert.True(agy.OmitWhenNotDetected);
        Assert.Equal("agy-compact", agy.RecommendedToolProfile);

        Assert.Equal(
            "C:\\Users\\TestUser\\.codex\\config.toml",
            McpClientsWindowsModel.ResolveConfigPath(WindowsMcpClientId.Codex, "C:\\Users\\TestUser", "C:\\Users\\TestUser\\AppData\\Roaming"));
        Assert.Equal(
            "D:\\CustomCodex\\config.toml",
            McpClientsWindowsModel.ResolveConfigPath(WindowsMcpClientId.Codex, "C:\\Users\\TestUser", "C:\\Users\\TestUser\\AppData\\Roaming", "D:\\CustomCodex"));

        // Refuse .cmd, .bat, .ps1, and bare PATH names; accept canonical absolute .exe.
        Assert.Equal("script-shim-refused", McpClientsWindowsModel.ValidateBridgeExecutablePath("C:\\Bin\\browxai.cmd").ErrorCode);
        Assert.Equal("script-shim-refused", McpClientsWindowsModel.ValidateBridgeExecutablePath("C:\\Bin\\browxai.bat").ErrorCode);
        Assert.Equal("invalid-launcher-path", McpClientsWindowsModel.ValidateBridgeExecutablePath("browxai").ErrorCode);
        Assert.Equal("invalid-launcher-path", McpClientsWindowsModel.ValidateBridgeExecutablePath("claude").ErrorCode);
        const string validExe = "C:\\Program Files\\Browxai\\browxai.exe";
        Assert.Null(McpClientsWindowsModel.ValidateBridgeExecutablePath(validExe).ErrorCode);

        // JSON add preserves sibling servers, writes bridge-only entry (zero env), detects idempotent no-op, removes cleanly.
        var existingJson = Encoding.UTF8.GetBytes("{\"mcpServers\":{\"other\":{\"command\":\"C:\\\\Other\\\\srv.exe\"}},\"theme\":\"dark\"}\n");
        var added = McpClientsWindowsModel.TransformMcpJsonConfig(existingJson, McpConfigOperation.Add, validExe, isConfigReadOnly: false);
        Assert.True(added.IsSuccess && added.Changed);
        Assert.Contains("\"other\"", added.OutputText);
        Assert.Contains("\"bridge\"", added.OutputText);
        Assert.DoesNotContain("\"env\"", added.OutputText);
        Assert.Equal(
            McpClientConfigStatusKind.Connected,
            McpClientsWindowsModel.InspectMcpJsonConfig(added.OutputBytes, true, validExe).Kind);

        var noop = McpClientsWindowsModel.TransformMcpJsonConfig(added.OutputBytes, McpConfigOperation.Add, validExe, isConfigReadOnly: false);
        Assert.True(noop.IsSuccess && !noop.Changed);

        var removed = McpClientsWindowsModel.TransformMcpJsonConfig(added.OutputBytes, McpConfigOperation.Remove, validExe, isConfigReadOnly: false);
        Assert.True(removed.IsSuccess && removed.Changed);
        Assert.DoesNotContain("\"browxai\"", removed.OutputText);
        Assert.Contains("\"other\"", removed.OutputText);

        // Malformed JSON and H5 readonly refuse without output.
        var badJson = McpClientsWindowsModel.TransformMcpJsonConfig(Encoding.UTF8.GetBytes("{broken"), McpConfigOperation.Add, validExe, false);
        Assert.False(badJson.IsSuccess);
        Assert.Equal("invalid-json", badJson.ErrorCode);
        Assert.Equal("config-readonly", McpClientsWindowsModel.TransformMcpJsonConfig(existingJson, McpConfigOperation.Add, validExe, isConfigReadOnly: true).ErrorCode);

        // Codex TOML add/inspect/no-op/remove + malformed refusal.
        var existingToml = Encoding.UTF8.GetBytes("model = \"gpt-5\"\n\n[mcp_servers.other]\ncommand = \"C:\\\\Other\\\\srv.exe\"\n");
        var tomlAdd = McpClientsWindowsModel.TransformCodexTomlConfig(existingToml, McpConfigOperation.Add, validExe, isConfigReadOnly: false);
        Assert.True(tomlAdd.IsSuccess && tomlAdd.Changed);
        Assert.Contains("[mcp_servers.browxai]", tomlAdd.OutputText);
        Assert.Contains("args = [\"bridge\"]", tomlAdd.OutputText);
        Assert.Contains("[mcp_servers.other]", tomlAdd.OutputText);
        Assert.Equal(
            McpClientConfigStatusKind.Connected,
            McpClientsWindowsModel.InspectCodexTomlConfig(tomlAdd.OutputBytes, true, validExe).Kind);

        var tomlNoop = McpClientsWindowsModel.TransformCodexTomlConfig(tomlAdd.OutputBytes, McpConfigOperation.Add, validExe, isConfigReadOnly: false);
        Assert.True(tomlNoop.IsSuccess && !tomlNoop.Changed);

        var tomlRemove = McpClientsWindowsModel.TransformCodexTomlConfig(tomlAdd.OutputBytes, McpConfigOperation.Remove, validExe, isConfigReadOnly: false);
        Assert.True(tomlRemove.IsSuccess && tomlRemove.Changed);
        Assert.DoesNotContain("[mcp_servers.browxai]", tomlRemove.OutputText);
        Assert.Contains("[mcp_servers.other]", tomlRemove.OutputText);

        var badToml = McpClientsWindowsModel.TransformCodexTomlConfig(Encoding.UTF8.GetBytes("[unclosed\n"), McpConfigOperation.Add, validExe, false);
        Assert.False(badToml.IsSuccess);
        Assert.Equal("invalid-toml", badToml.ErrorCode);

        // Codex TOML: fail closed (zero mutation) on any non-canonical mcp_servers.browxai form.
        var unsupportedCodexForms = new[]
        {
            "[mcp_servers.browxai.env]\nFOO = \"1\"\n",
            "[\"mcp_servers\".\"browxai\"]\ncommand = \"C:\\\\Bin\\\\a.exe\"\n",
            "[mcp_servers.\"browxai\"]\ncommand = \"C:\\\\Bin\\\\a.exe\"\n",
            "[ mcp_servers . browxai ]\ncommand = \"C:\\\\Bin\\\\a.exe\"\n",
            "mcp_servers.browxai.command = \"C:\\\\Bin\\\\a.exe\"\n",
            "mcp_servers = { browxai = { command = \"C:\\\\Bin\\\\a.exe\" } }\n",
            "mcp_servers.browxai = { command = \"C:\\\\Bin\\\\a.exe\" }\n",
            "[mcp_servers]\nbrowxai = { command = \"C:\\\\Bin\\\\a.exe\" }\n",
        };
        foreach (var rawToml in unsupportedCodexForms)
        {
            var rawBytes = Encoding.UTF8.GetBytes(rawToml);
            foreach (var op in new[] { McpConfigOperation.Add, McpConfigOperation.Remove })
            {
                var res = McpClientsWindowsModel.TransformCodexTomlConfig(rawBytes, op, validExe, false);
                Assert.False(res.IsSuccess, $"Expected fail-closed refusal for: {rawToml}");
                Assert.False(res.Changed);
                Assert.Null(res.OutputBytes);
                Assert.Equal("unsupported-toml-layout", res.ErrorCode);
            }
        }
    }

    [Fact]
    public void DefaultDesktopAppSkipsBlockedAppsSoTheProposedFileEncodes()
    {
        const string stamp = "2026-12-11T15:00:00Z";
        const string a = @"path:C:\Apps\A.exe";
        const string b = @"path:C:\Apps\B.exe";
        const string c = @"path:C:\Apps\C.exe";

        Assert.Equal(a, SettingsWindowModel.ResolveDefaultDesktopApp([a, b], [], a));
        Assert.Equal(b, SettingsWindowModel.ResolveDefaultDesktopApp([a, b, c], [@"path:c:\apps\a.exe"], a));
        Assert.Null(SettingsWindowModel.ResolveDefaultDesktopApp([a, b], [a], a));
        Assert.Null(SettingsWindowModel.ResolveDefaultDesktopApp([a, b], [a], null));
        Assert.Equal(a, SettingsWindowModel.ResolveDefaultDesktopApp([a, b], [], null));
        Assert.Null(SettingsWindowModel.ResolveDefaultDesktopApp([], [], a));

        var baseline = new DaemonSettings
        {
            Version = DaemonSettings.VersionV2,
            DesktopAlwaysAllow = [new DesktopAlwaysAllowEntry(a, stamp, DesktopAllowVia.Settings)],
            DesktopApp = a,
        };
        var session = new SettingsEditSession(baseline, DesktopSealVerification.Verified, isConfigReadOnly: false);
        session.StageDesktopPermaban([new DesktopPermabanEntry(a, stamp)]);
        session.StageDesktopDefaultApp(SettingsWindowModel.ResolveDefaultDesktopApp([a], [a], a));
        var encoded = DaemonSettingsWriteModel.EncodeDaemonSettingsV2Only(
            session.BuildProposedSettings(), DoctorFindingPlatform.Windows);
        Assert.True(encoded.IsSuccess, encoded.Error?.Code);
    }

    [Theory]
    [InlineData(@"C:\profiles\work\")]
    [InlineData(@"C:/profiles/work")]
    [InlineData(@"C:\profiles\.\\work")]
    public void StagedDirectoryPathIsStoredInTheFormTheFileKeeps(string typed)
    {
        var session = new SettingsEditSession(
            new DaemonSettings { Version = DaemonSettings.VersionV2 },
            DesktopSealVerification.NoAllowsToSeal,
            isConfigReadOnly: false);

        Assert.True(session.StageSetting("storage.defaultProfile", SettingValue.FromString(typed)).Accepted);

        var proposed = session.BuildProposedSettings();
        Assert.Equal(@"C:\profiles\work", proposed.Settings["storage.defaultProfile"].StringValue);
        Assert.True(DaemonSettingsWriteModel.EncodeDaemonSettingsV2Only(proposed, DoctorFindingPlatform.Windows).IsSuccess);
    }

    [Fact]
    public void CodexTomlKeepsMultiLineValuesInOtherSections()
    {
        const string validExe = "C:\\Program Files\\Browxai\\browxai.exe";
        const string existing =
            "notify = [\n  \"a\", # first\n  \"b ] = [\",\n]\n" +
            "note = \"\"\"\n[mcp_servers.browxai]\nnot a table # kept\n\"\"\"\n\n" +
            "[mcp_servers.other]\ncommand = 'C:\\Other\\srv.exe'\nargs = [\n  [\"x\"],\n]\n";

        var added = McpClientsWindowsModel.TransformCodexTomlConfig(
            Encoding.UTF8.GetBytes(existing), McpConfigOperation.Add, validExe, isConfigReadOnly: false);
        Assert.True(added.IsSuccess && added.Changed, added.ErrorCode);
        Assert.StartsWith(existing, added.OutputText, StringComparison.Ordinal);
        Assert.Equal(
            McpClientConfigStatusKind.Connected,
            McpClientsWindowsModel.InspectCodexTomlConfig(added.OutputBytes, true, validExe).Kind);

        var removed = McpClientsWindowsModel.TransformCodexTomlConfig(
            added.OutputBytes, McpConfigOperation.Remove, validExe, isConfigReadOnly: false);
        Assert.Equal(existing, removed.OutputText);

        // The entry's own args may span lines too.
        const string ownMultiLine =
            "[mcp_servers.browxai]\ncommand = 'C:\\Program Files\\Browxai\\browxai.exe'\nargs = [\n  \"bridge\",\n]\n";
        Assert.Equal(
            McpClientConfigStatusKind.Connected,
            McpClientsWindowsModel.InspectCodexTomlConfig(Encoding.UTF8.GetBytes(ownMultiLine), true, validExe).Kind);

        foreach (var unclosed in new[] { "notify = [\n  \"a\",\n", "note = \"\"\"\nopen\n", "note = \"open\n", "n = ]\n" })
        {
            Assert.Equal(
                "invalid-toml",
                McpClientsWindowsModel.TransformCodexTomlConfig(
                    Encoding.UTF8.GetBytes(unclosed), McpConfigOperation.Add, validExe, isConfigReadOnly: false).ErrorCode);
        }
    }
}
