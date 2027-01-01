#nullable enable

using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Reflection;
using System.Text;
using System.Text.Json;
using Xunit;

namespace Browxai.Core.Tests;

public sealed class WizardAndSetupRecordGoldenTests
{
    private sealed class StubOwnerAuthenticator(OwnerAuthenticationResult result) : IOwnerAuthenticator
    {
        public OwnerAuthenticationResult Authenticate(string reason) => result;
    }

    // --- Shared Setup Record Goldens (test/fixtures/setup-record/*.json) ---

    [Fact]
    public void SetupRecordRecordsGoldenAllCasesMatch()
    {
        using var doc = GoldenFixtures.Load("setup-record", "records.json");
        var root = doc.RootElement;
        Assert.Equal(SetupRecordModel.CurrentVersion, root.GetProperty("version").GetInt32());
        Assert.Equal(SetupRecordModel.MaxBytes, root.GetProperty("maxBytes").GetInt32());

        var cases = root.GetProperty("cases");
        Assert.Equal(45, cases.GetArrayLength());

        foreach (var c in cases.EnumerateArray())
        {
            var name = c.GetProperty("name").GetString()!;
            var text = c.GetProperty("text").GetString()!;
            var outcome = c.GetProperty("outcome").GetString()!;
            var withBom = c.TryGetProperty("bom", out var bomEl) && bomEl.GetBoolean();

            var bytes = Encoding.UTF8.GetBytes(text);
            if (withBom)
            {
                bytes = [0xEF, 0xBB, 0xBF, .. bytes];
            }

            var actual = SetupRecordModel.Parse(bytes);
            var expectedKind = outcome switch
            {
                "ok" => SetupRecordCheckKind.Ok,
                "invalid" => SetupRecordCheckKind.Invalid,
                "malformed" => SetupRecordCheckKind.Malformed,
                "unsupported-version" => SetupRecordCheckKind.UnsupportedVersion,
                _ => throw new InvalidOperationException($"Unknown outcome: {outcome}"),
            };

            Assert.True(actual.Kind == expectedKind, $"Case '{name}': expected {expectedKind}, got {actual.Kind} ({actual.Detail})");
            if (expectedKind == SetupRecordCheckKind.Ok)
            {
                var expectedRecord = ParseFixtureRecord(c.GetProperty("record"));
                Assert.True(
                    SetupRecordModel.RecordsStructurallyEqual(expectedRecord, actual.Record),
                    $"Case '{name}': parsed record did not match expected fixture.");

                // Round-trip canonical encoder produces strict valid JSON with identical record.
                var encoded = SetupRecordModel.Encode(actual.Record!);
                var reparsed = SetupRecordModel.Parse(encoded);
                Assert.True(reparsed.IsOk, $"Case '{name}': canonical re-parse failed ({reparsed.Detail})");
                Assert.True(SetupRecordModel.RecordsStructurallyEqual(expectedRecord, reparsed.Record));
            }
        }

        // Duplicate keys and oversize payloads fail closed.
        var dup = SetupRecordModel.Parse("{\"version\":1,\"version\":1}");
        Assert.Equal(SetupRecordCheckKind.Malformed, dup.Kind);

        var oversized = new byte[SetupRecordModel.MaxBytes + 1];
        Array.Fill(oversized, (byte)' ');
        Assert.Equal(SetupRecordCheckKind.Invalid, SetupRecordModel.Parse(oversized).Kind);
    }

    [Fact]
    public void SetupRecordMergeGoldenAllCasesMatch()
    {
        using var doc = GoldenFixtures.Load("setup-record", "merge.json");
        var cases = doc.RootElement.GetProperty("cases");
        Assert.Equal(15, cases.GetArrayLength());

        foreach (var c in cases.EnumerateArray())
        {
            var name = c.GetProperty("name").GetString()!;
            var currentEl = c.GetProperty("current");
            var current = currentEl.ValueKind == JsonValueKind.Null ? null : ParseFixtureRecord(currentEl);
            var update = ParseFixtureUpdate(c.GetProperty("update"));
            var expected = ParseFixtureRecord(c.GetProperty("expected"));

            var actual = SetupRecordModel.Merge(current, update);
            Assert.True(
                SetupRecordModel.RecordsStructurallyEqual(expected, actual),
                $"Merge case '{name}' did not match expected record.");
        }
    }

    [Fact]
    public void SetupRecordDraftsGoldenAllCasesMatch()
    {
        using var doc = GoldenFixtures.Load("setup-record", "drafts.json");
        var cases = doc.RootElement.GetProperty("cases");
        Assert.Equal(5, cases.GetArrayLength());

        foreach (var c in cases.EnumerateArray())
        {
            var name = c.GetProperty("name").GetString()!;
            var recordEl = c.GetProperty("record");
            var record = recordEl.ValueKind == JsonValueKind.Null ? null : ParseFixtureRecord(recordEl);
            Assert.True(SetupRecordModel.TryParseSurface(c.GetProperty("surface").GetString(), out var surface));
            var defaultsVersion = c.GetProperty("defaultsVersion").GetInt32();
            var expectedEl = c.GetProperty("expected");
            var expected = expectedEl.ValueKind == JsonValueKind.Null ? null : ParseFixtureDraft(expectedEl);

            var actual = SetupRecordModel.FilterDraftChoices(record, surface, defaultsVersion);
            Assert.True(
                SetupRecordModel.DraftsStructurallyEqual(expected, actual),
                $"Drafts case '{name}' did not match expected draft.");
        }
    }

    [Fact]
    public void SetupRecordStepsGoldenAllCasesMatch()
    {
        using var doc = GoldenFixtures.Load("setup-record", "steps.json");
        var cases = doc.RootElement.GetProperty("cases");
        Assert.Equal(11, cases.GetArrayLength());

        foreach (var c in cases.EnumerateArray())
        {
            var name = c.GetProperty("name").GetString()!;
            Assert.True(SetupRecordModel.TryParseStepId(c.GetProperty("step").GetString(), out var step));
            var recordEl = c.GetProperty("record");
            var record = recordEl.ValueKind == JsonValueKind.Null ? null : ParseFixtureRecord(recordEl);
            var defaultsVersion = c.GetProperty("defaultsVersion").GetInt32();
            bool? factsDone = c.TryGetProperty("factsDone", out var fdEl) && fdEl.ValueKind is JsonValueKind.True or JsonValueKind.False
                ? fdEl.GetBoolean()
                : null;

            var expectedEl = c.GetProperty("expected");
            var expectedDone = expectedEl.GetProperty("done").GetBoolean();
            var expectedSkipped = expectedEl.GetProperty("skipped").GetBoolean();
            string? expectedDoneBy = expectedEl.TryGetProperty("doneBy", out var dbEl) ? dbEl.GetString() : null;

            var actual = SetupRecordModel.EvaluateStepState(step, record, defaultsVersion, factsDone);
            Assert.True(expectedDone == actual.Done, $"Step case '{name}': done mismatch.");
            Assert.True(expectedSkipped == actual.Skipped, $"Step case '{name}': skipped mismatch.");
            Assert.Equal(expectedDoneBy, actual.DoneBy?.By.WireValue());
        }
    }

    [Fact]
    public void SetupRecordLegacyFlagGoldenAllCasesMatch()
    {
        using var doc = GoldenFixtures.Load("setup-record", "legacy-flag.json");
        var cases = doc.RootElement.GetProperty("cases");
        Assert.Equal(4, cases.GetArrayLength());

        foreach (var c in cases.EnumerateArray())
        {
            var name = c.GetProperty("name").GetString()!;
            var flagSet = c.GetProperty("flagSet").GetBoolean();
            var requiredStepsDone = c.GetProperty("requiredStepsDone").GetBoolean();
            var recordEl = c.GetProperty("record");
            var record = recordEl.ValueKind == JsonValueKind.Null ? null : ParseFixtureRecord(recordEl);
            var expected = c.GetProperty("expected").GetString()!;

            var actual = SetupRecordModel.EvaluateLegacyFlag(flagSet, requiredStepsDone, record);
            Assert.True(expected == actual.WireValue(), $"Legacy flag case '{name}': expected {expected}, got {actual.WireValue()}");
        }
    }

    [Fact]
    public void SetupRecordPathsGoldenAllCasesMatch()
    {
        using var doc = GoldenFixtures.Load("setup-record", "paths.json");
        Assert.Equal(SetupRecordModel.FileName, doc.RootElement.GetProperty("file").GetString());
        var cases = doc.RootElement.GetProperty("cases");
        Assert.Equal(9, cases.GetArrayLength());

        foreach (var c in cases.EnumerateArray())
        {
            var name = c.GetProperty("name").GetString()!;
            var platform = c.GetProperty("platform").GetString()!;
            var home = c.GetProperty("home").GetString()!;
            var expected = c.GetProperty("expected").GetString()!;
            var env = new Dictionary<string, string?>(StringComparer.Ordinal);
            foreach (var prop in c.GetProperty("env").EnumerateObject())
            {
                env[prop.Name] = prop.Value.GetString();
            }

            var actual = SetupRecordModel.ResolveSetupDirectory(platform, env, home);
            Assert.True(string.Equals(expected, actual, StringComparison.Ordinal), $"Path case '{name}': expected '{expected}', got '{actual}'");
        }
    }

    // --- Shared Command-Link Goldens (test/fixtures/command-link/cases.json) ---

    [Fact]
    public void CommandLinkGoldenAll20CasesMatch()
    {
        using var doc = GoldenFixtures.Load("command-link", "cases.json");
        var root = doc.RootElement;
        var ctxDefaults = root.GetProperty("contextDefaults");
        var entryDefaults = root.GetProperty("entryDefaults");
        var cases = root.GetProperty("cases");
        Assert.Equal(20, cases.GetArrayLength());

        foreach (var c in cases.EnumerateArray())
        {
            var id = c.GetProperty("id").GetString()!;
            var home = GetStringOverride(c, "context", "home", ctxDefaults) ?? "/Users/ana";
            var caskManaged = GetBoolOverride(c, "context", "caskManaged", ctxDefaults);
            var workspace = GetStringOverride(c, "context", "workspace", ctxDefaults);
            var bundle = GetStringOverride(c, "context", "bundle", ctxDefaults);

            var entries = new List<PathEntryFacts>();
            foreach (var e in c.GetProperty("entries").EnumerateArray())
            {
                var entryStr = e.GetProperty("entry").GetString()!;
                var exists = e.TryGetProperty("exists", out var ex) ? ex.GetBoolean() : entryDefaults.GetProperty("exists").GetBoolean();
                var isDirectory = e.TryGetProperty("isDirectory", out var idir) ? idir.GetBoolean() : entryDefaults.GetProperty("isDirectory").GetBoolean();
                var resolved = e.TryGetProperty("resolved", out var res) ? res.GetString()! : entryStr;
                var ownerStr = e.TryGetProperty("owner", out var own) ? own.GetString()! : entryDefaults.GetProperty("owner").GetString()!;
                var modeStr = e.TryGetProperty("mode", out var mod) ? mod.GetString()! : entryDefaults.GetProperty("mode").GetString()!;
                var writable = e.TryGetProperty("writable", out var wri) ? wri.GetBoolean() : entryDefaults.GetProperty("writable").GetBoolean();
                var ancWritable = e.TryGetProperty("ancestorWritableByOther", out var anc) ? anc.GetBoolean() : entryDefaults.GetProperty("ancestorWritableByOther").GetBoolean();
                var homebrewBin = e.TryGetProperty("homebrewBin", out var hb) ? hb.GetBoolean() : entryDefaults.GetProperty("homebrewBin").GetBoolean();
                var cmdEl = e.TryGetProperty("command", out var cmd) ? cmd : entryDefaults.GetProperty("command");

                var owner = ownerStr switch
                {
                    "user" => CommandLinkDirOwner.User,
                    "root" => CommandLinkDirOwner.Root,
                    "other" => CommandLinkDirOwner.Other,
                    _ => throw new InvalidOperationException($"Unknown owner: {ownerStr}"),
                };
                var mode = Convert.ToInt32(modeStr, 8);
                var command = ParseCommandAtEntry(cmdEl);

                entries.Add(new PathEntryFacts(
                    entryStr, exists, isDirectory, resolved, owner, mode, writable, ancWritable, homebrewBin, command));
            }

            var outcome = CommandLinkModel.DecideCommandLink(new CommandLinkInput(entries, home, workspace, bundle, caskManaged));
            var expected = c.GetProperty("expected");
            Assert.True(
                expected.GetProperty("result").GetString() == outcome.Decision.ResultString,
                $"{id}: result mismatch (expected {expected.GetProperty("result").GetString()}, got {outcome.Decision.ResultString})");
            Assert.True(
                expected.GetProperty("reason").GetString() == outcome.Decision.ReasonString,
                $"{id}: reason mismatch (expected {expected.GetProperty("reason").GetString()}, got {outcome.Decision.ReasonString})");

            if (expected.TryGetProperty("dir", out var dirEl))
            {
                Assert.Equal(dirEl.GetString(), outcome.Decision.Dir);
            }
            if (expected.TryGetProperty("oldTarget", out var oldEl))
            {
                Assert.Equal(oldEl.GetString(), outcome.Decision.OldTarget);
            }

            var expectedVerdicts = expected.GetProperty("entries").EnumerateArray().Select(x => x.GetString()!).ToList();
            var actualVerdicts = outcome.Entries.Select(x => x.Eligibility.VerdictString).ToList();
            Assert.True(
                expectedVerdicts.SequenceEqual(actualVerdicts, StringComparer.Ordinal),
                $"{id}: verdicts mismatch (expected [{string.Join(", ", expectedVerdicts)}], got [{string.Join(", ", actualVerdicts)}])");
        }
    }

    // --- Windows 6-Step Omission, Navigation, Drafts, Resume, & Auto-Open ---

    [Fact]
    public void WindowsWizardOmitsMacosPermissionsStepWithZeroCountGapsEvenWhenNativeDesktopEnabled()
    {
        Assert.Equal(6, WizardStateModel.WindowsStepCount);
        Assert.Equal(
            [
                WindowsWizardStep.Welcome,
                WindowsWizardStep.Service,
                WindowsWizardStep.Clients,
                WindowsWizardStep.Consent,
                WindowsWizardStep.Command,
                WindowsWizardStep.Done,
            ],
            WizardStateModel.WindowsSteps);

        // Even with native-desktop active in CapabilitiesEffective, Windows keeps exact 6 steps (no Permissions step).
        var facts = new WindowsWizardFacts
        {
            Daemon = DaemonRuntimeState.Running(pid: 1001),
            ServiceAnswering = true,
            CapabilitiesEffective = [.. Capabilities.Defaults, "native-desktop"],
            CommandOnPath = true,
        };
        var record = new SetupRecord(
            Consent: new SetupConsent(1, DesktopApps: true, new SetupStamp(SetupWriter.App, "2026-12-11T10:00:00Z")));

        var (steps, _) = WizardStateModel.EvaluateSteps(facts, record);
        Assert.Equal(6, steps.Count);
        Assert.DoesNotContain(steps, st => string.Equals(WizardStateModel.ToSetupStepId(st.Step).WireValue(), "permissions", StringComparison.Ordinal));

        for (var i = 0; i < steps.Count; i++)
        {
            var vm = WizardStateModel.BuildViewModel(
                new WindowsWizardSessionState(steps[i].Step, WindowsWizardDraftState.Empty),
                facts,
                record);
            Assert.Equal(i + 1, vm.Footer.StepNumber);
            Assert.Equal(6, vm.Footer.TotalSteps);
            Assert.Equal($"Step {i + 1} of 6", vm.Footer.PositionText);
        }

        // All required steps (Service + Consent) done -> Done title is "You're all set" and sets completedOnce.
        var doneVm = WizardStateModel.BuildViewModel(
            new WindowsWizardSessionState(WindowsWizardStep.Done, WindowsWizardDraftState.Empty),
            facts,
            record);
        Assert.True(doneVm.AllRequiredStepsDone);
        Assert.Equal("You're all set", doneVm.DoneTitle);
        Assert.True(doneVm.ShouldWriteCompletedOnce);
        Assert.False(doneVm.Footer.CanFinishLater);
        Assert.Empty(doneVm.OpenItems);
    }

    [Fact]
    public void BackFinishLaterResumeAndCrossSurfaceLabelsMatchRfc0024()
    {
        const string t1 = "2026-12-11T10:00:00Z";
        const string t2 = "2026-12-11T10:01:00Z";
        const string t3 = "2026-12-11T10:02:00Z";

        var freshFacts = new WindowsWizardFacts { Daemon = DaemonRuntimeState.Stopped };
        Assert.True(WizardStateModel.ShouldAutoOpenWizard(null, finishedLaterLastRun: false, approvalPromptActive: false));
        Assert.False(WizardStateModel.ShouldAutoOpenWizard(null, finishedLaterLastRun: false, approvalPromptActive: true));

        // Walk Welcome -> Service -> (running) -> Clients -> select client -> Back -> Next preserves draft!
        var state = WizardStateModel.OpenWizard(freshFacts, null, WindowsWizardOpenMode.FirstLaunch);
        Assert.Equal(WindowsWizardStep.Welcome, state.CurrentStep);

        var toService = WizardStateModel.GoNext(state, freshFacts, null, t1);
        Assert.Equal(WindowsWizardStep.Service, toService.State.CurrentStep);

        // Cannot GoNext past required Service step while daemon is stopped.
        var blocked = WizardStateModel.GoNext(toService.State, freshFacts, null, t1);
        Assert.Equal(WindowsWizardStep.Service, blocked.State.CurrentStep);

        var runningFacts = freshFacts with { Daemon = DaemonRuntimeState.Running(pid: 2020), ServiceAnswering = true };
        var toClients = WizardStateModel.GoNext(toService.State, runningFacts, null, t1);
        Assert.Equal(WindowsWizardStep.Clients, toClients.State.CurrentStep);

        var withClient = WizardStateModel.UpdateSelectedClients(toClients.State, ["claude-desktop", "INVALID PATH", "claude-desktop"], t2);
        Assert.Equal(["claude-desktop"], withClient.State.Draft.SelectedClients);

        var backToService = WizardStateModel.GoBack(withClient.State, t2);
        Assert.Equal(WindowsWizardStep.Service, backToService.State.CurrentStep);
        Assert.Equal(["claude-desktop"], backToService.State.Draft.SelectedClients);

        // Finish later saves draft + sets finishLater flag so next launch does NOT auto-open!
        var paused = WizardStateModel.FinishLater(backToService.State, t3);
        Assert.True(paused.Effect.ShouldClose);
        Assert.Equal(true, paused.Effect.SetFinishLaterFlag);
        var savedRec = SetupRecordModel.Merge(null, paused.Effect.RecordUpdate!);
        Assert.False(WizardStateModel.ShouldAutoOpenWizard(savedRec, finishedLaterLastRun: true, approvalPromptActive: false));

        // Later, client was connected externally and CLI recorded consent -> Resume jumps to Command (step 5) with banner!
        var resumedRec = SetupRecordModel.Merge(savedRec, new SetupRecordUpdate(
            By: SetupWriter.Cli,
            At: "2026-12-11T10:05:00Z",
            Consent: new SetupConsentInput(1, DesktopApps: false)));
        var progressedFacts = runningFacts with { ConnectedClients = ["claude-desktop"], CommandOnPath = false };
        var resumed = WizardStateModel.OpenWizard(
            progressedFacts,
            resumedRec,
            WindowsWizardOpenMode.Resume,
            timeZone: TimeZoneInfo.Utc);
        Assert.Equal(WindowsWizardStep.Command, resumed.CurrentStep);
        Assert.Equal("Picked up at step 5. Steps 1 to 4 are done.", resumed.ResumeNotice);

        // Consent done by CLI shows "Done in the command line on 11 December".
        var vm = WizardStateModel.BuildViewModel(resumed, progressedFacts, resumedRec, timeZone: TimeZoneInfo.Utc);
        Assert.Equal("Done in the command line on 11 December", vm.RecordedConsentLabel);

        // Skipping Service on a stopped install leads to "Almost there" and does NOT write completedOnce.
        var skippedService = WizardStateModel.SkipCurrentStep(
            new WindowsWizardSessionState(WindowsWizardStep.Service, WindowsWizardDraftState.Empty), t1);
        var recSkipped = SetupRecordModel.Merge(null, skippedService.Effect.RecordUpdate!);
        var almostVm = WizardStateModel.BuildViewModel(
            new WindowsWizardSessionState(WindowsWizardStep.Done, WindowsWizardDraftState.Empty),
            freshFacts,
            recSkipped);
        Assert.False(almostVm.AllRequiredStepsDone);
        Assert.Equal("Almost there", almostVm.DoneTitle);
        Assert.False(almostVm.ShouldWriteCompletedOnce);
        Assert.NotEmpty(almostVm.OpenItems);

        var finishAlmost = WizardStateModel.Finish(
            new WindowsWizardSessionState(WindowsWizardStep.Done, WindowsWizardDraftState.Empty),
            freshFacts,
            recSkipped,
            t2);
        var recAfterAlmost = SetupRecordModel.Merge(recSkipped, finishAlmost.Effect.RecordUpdate!);
        Assert.Null(recAfterAlmost.CompletedOnce);
        Assert.Equal(true, finishAlmost.Effect.SetFinishLaterFlag);

        // Completing when all required steps done writes completedOnce and clears drafts.app (keeping drafts.cli intact!).
        var withCliDraft = SetupRecordModel.Merge(resumedRec, new SetupRecordUpdate(
            By: SetupWriter.Cli, At: "2026-12-11T10:06:00Z", Draft: SetupDraftChange.Set(new SetupDraft(SetupStepId.Browser))));
        var finishAll = WizardStateModel.Finish(
            new WindowsWizardSessionState(WindowsWizardStep.Done, WindowsWizardDraftState.Empty),
            progressedFacts,
            withCliDraft,
            "2026-12-11T10:07:00Z");
        var finalRec = SetupRecordModel.Merge(withCliDraft, finishAll.Effect.RecordUpdate!);
        Assert.NotNull(finalRec.CompletedOnce);
        Assert.Equal(SetupWriter.App, finalRec.CompletedOnce!.By);
        Assert.False(finalRec.Drafts?.ContainsKey(SetupSurface.App) == true);
        Assert.True(finalRec.Drafts?.ContainsKey(SetupSurface.Cli) == true);
        Assert.False(WizardStateModel.ShouldAutoOpenWizard(finalRec, finishedLaterLastRun: false, approvalPromptActive: false));
    }

    // --- Consent Gate: OwnerAuthProof + Compare-Before-Write TOCTOU Refusal ---

    [Fact]
    public void ConsentDesktopAppsToggleEnforcesOwnerAuthProofAndCompareBeforeWriteToctou()
    {
        var proposal = WizardStateModel.EvaluateDesktopAppsToggle(
            currentSettingsBytes: null,
            enableDesktopApps: true);

        Assert.Null(proposal.Decision.InvalidCode);
        Assert.NotNull(proposal.ProposedAfterBytes);
        Assert.NotNull(proposal.ChangeDigest);
        Assert.True(proposal.RequiresOwnerProof);
        Assert.Contains("native-desktop", proposal.ProposedSettings!.Capabilities!);

        // 1. Missing OwnerAuthProof fails closed with owner-auth-required.
        var missingAuth = WizardStateModel.PlanConsentDesktopAppsWrite(
            proposal,
            currentDiskBytes: null,
            currentlyEffectiveDesktopApps: false,
            isConfigReadOnly: false,
            ownerProof: null);
        Assert.False(missingAuth.Ok);
        Assert.Equal("owner-auth-required", missingAuth.ErrorCode);

        // 2. Compare-before-write TOCTOU mismatch refuses BEFORE consuming proof!
        var validAuth = OwnerAuthAndGateModel.AuthenticateForOwnerProof(
            new StubOwnerAuthenticator(OwnerAuthenticationResult.Authenticated),
            "turn on desktop apps",
            proposal.ChangeDigest!);
        Assert.True(validAuth.IsAuthenticated);

        var concurrentBytes = Encoding.UTF8.GetBytes("{\"version\":2,\"capabilities\":[\"read\"]}\n");
        var toctou = WizardStateModel.PlanConsentDesktopAppsWrite(
            proposal,
            currentDiskBytes: concurrentBytes,
            currentlyEffectiveDesktopApps: false,
            isConfigReadOnly: false,
            ownerProof: validAuth.Proof);
        Assert.False(toctou.Ok);
        Assert.Equal("file-changed-concurrently", toctou.ErrorCode);
        Assert.False(validAuth.Proof!.IsConsumed);

        // 3. H5 config-readonly refuses BEFORE consuming proof!
        var ro = WizardStateModel.PlanConsentDesktopAppsWrite(
            proposal,
            currentDiskBytes: null,
            currentlyEffectiveDesktopApps: false,
            isConfigReadOnly: true,
            ownerProof: validAuth.Proof);
        Assert.False(ro.Ok);
        Assert.Equal("config-readonly", ro.ErrorCode);
        Assert.False(validAuth.Proof!.IsConsumed);

        // 4. Digest-mismatched proof fails closed with owner-auth-invalid.
        var wrongDigestProof = OwnerAuthAndGateModel.AuthenticateForOwnerProof(
            new StubOwnerAuthenticator(OwnerAuthenticationResult.Authenticated),
            "wrong",
            new string('0', 64));
        var mismatched = WizardStateModel.PlanConsentDesktopAppsWrite(
            proposal,
            currentDiskBytes: null,
            currentlyEffectiveDesktopApps: false,
            isConfigReadOnly: false,
            ownerProof: wrongDigestProof.Proof);
        Assert.False(mismatched.Ok);
        Assert.Equal("owner-auth-invalid", mismatched.ErrorCode);

        // 5. Matching disk bytes + valid OwnerAuthProof succeeds and consumes the proof (single-use: replay fails!).
        var okPlan = WizardStateModel.PlanConsentDesktopAppsWrite(
            proposal,
            currentDiskBytes: null,
            currentlyEffectiveDesktopApps: false,
            isConfigReadOnly: false,
            ownerProof: validAuth.Proof);
        Assert.True(okPlan.Ok);
        Assert.True(okPlan.NeedsSettingsWrite);
        Assert.True(validAuth.Proof!.IsConsumed);

        var replay = WizardStateModel.PlanConsentDesktopAppsWrite(
            proposal,
            currentDiskBytes: null,
            currentlyEffectiveDesktopApps: false,
            isConfigReadOnly: false,
            ownerProof: validAuth.Proof);
        Assert.False(replay.Ok);
        Assert.Equal("owner-auth-invalid", replay.ErrorCode);

        // 6. Narrowing (turning native-desktop OFF) does not widen and does not require owner auth.
        var offProposal = WizardStateModel.EvaluateDesktopAppsToggle(
            currentSettingsBytes: proposal.ProposedAfterBytes,
            enableDesktopApps: false);
        Assert.Null(offProposal.Decision.InvalidCode);
        Assert.False(offProposal.RequiresOwnerProof);
        Assert.DoesNotContain("native-desktop", offProposal.ProposedSettings!.Capabilities!);
        var offPlan = WizardStateModel.PlanConsentDesktopAppsWrite(
            offProposal,
            currentDiskBytes: proposal.ProposedAfterBytes,
            currentlyEffectiveDesktopApps: true,
            isConfigReadOnly: false,
            ownerProof: null);
        Assert.True(offPlan.Ok);
        Assert.True(offPlan.NeedsSettingsWrite);
    }

    // --- Structural Isolation of WizardExamplePromptModel ---

    [Fact]
    public void WizardExamplePromptModelIsStructurallyIsolatedFromIpcAuthAndSettingsWriters()
    {
        var session = new WizardExamplePromptSession(AppStrings.EnglishFallback);
        Assert.Equal("Example", session.ViewModel.Badge);
        Assert.True(session.ViewModel.SendsNothing);
        Assert.True(session.ViewModel.RecordsNothing);
        Assert.Equal(WizardExampleDecisionKind.None, session.LastDecision);
        Assert.Null(session.FeedbackMessage);

        var allowMsg = session.PressAllow();
        Assert.Equal(WizardExampleDecisionKind.Allow, session.LastDecision);
        Assert.Equal(1, session.InteractionCount);
        Assert.Equal(allowMsg, session.FeedbackMessage);

        var denyMsg = session.PressDeny();
        Assert.Equal(WizardExampleDecisionKind.Deny, session.LastDecision);
        Assert.Equal(2, session.InteractionCount);
        Assert.Equal(denyMsg, session.FeedbackMessage);

        // Reflection structural isolation check: zero fields, properties, parameters, or return types
        // referencing OperatorPromptFlow, OwnerAuthProof, AlwaysAllowPersistGrant, or DaemonSettings.
        var forbiddenTypes = new HashSet<Type>
        {
            typeof(OperatorPromptFlow),
            typeof(OwnerAuthProof),
            typeof(AlwaysAllowPersistGrant),
            typeof(DaemonSettings),
            typeof(OperatorUIAnswer),
            typeof(OperatorRequest),
        };
        foreach (var modelType in new[] { typeof(WizardExamplePromptModel), typeof(WizardExamplePromptViewModel), typeof(WizardExamplePromptSession) })
        {
            foreach (var f in modelType.GetFields(BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance | BindingFlags.Static))
            {
                Assert.DoesNotContain(f.FieldType, forbiddenTypes);
            }
            foreach (var p in modelType.GetProperties(BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance | BindingFlags.Static))
            {
                Assert.DoesNotContain(p.PropertyType, forbiddenTypes);
            }
            foreach (var m in modelType.GetMethods(BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance | BindingFlags.Static | BindingFlags.DeclaredOnly))
            {
                Assert.DoesNotContain(m.ReturnType, forbiddenTypes);
                foreach (var param in m.GetParameters())
                {
                    Assert.DoesNotContain(param.ParameterType, forbiddenTypes);
                }
            }
        }
    }

    [Fact]
    public void ReviewHardeningShimDelayedExpansionConsentResetUnreadableAutoOpenAndWindowsExampleCopyHold()
    {
        // 1. BatBadBut / DelayedExpansion shim hardening + strict metacharacter filter.
        var shim = CommandLinkModel.BuildWindowsCmdShimContent(@"C:\Program Files\Browxai\Resources\bin\browxai.exe");
        Assert.NotNull(shim);
        Assert.Contains("@echo off", shim, StringComparison.Ordinal);
        Assert.Contains(CommandLinkModel.WindowsManagedShimMarker, shim, StringComparison.Ordinal);
        Assert.Contains("setlocal DisableDelayedExpansion", shim, StringComparison.Ordinal);
        Assert.Contains("Interactive terminal use only", shim, StringComparison.Ordinal);
        Assert.True(CommandLinkModel.IsManagedWindowsCmdShim(shim));
        Assert.True(CommandLinkModel.IsCurrentManagedWindowsCmdShim(shim, @"C:\Program Files\Browxai\Resources\bin\browxai.exe"));
        Assert.False(CommandLinkModel.IsCurrentManagedWindowsCmdShim(shim, @"C:\Other\browxai.exe"));
        Assert.Null(CommandLinkModel.BuildWindowsCmdShimContent(@"C:\Bad!Path\browxai.exe"));
        Assert.Null(CommandLinkModel.BuildWindowsCmdShimContent(@"C:\Bad&Path\browxai.exe"));
        Assert.Null(CommandLinkModel.BuildWindowsCmdShimContent(@"C:\Bad%Path\browxai.exe"));

        // 2. Cancelled/Failed Consent resets Draft.DesktopApps back to committed state and toggle clears stale feedback.
        const string t1 = "2026-12-11T10:10:00Z";
        var initialConsent = new WindowsWizardSessionState(
            WindowsWizardStep.Consent,
            new WindowsWizardDraftState([], DesktopApps: true),
            ConsentFeedback: "Old feedback");
        var toggled = WizardStateModel.SetDraftDesktopApps(initialConsent, enabled: false, t1);
        Assert.Null(toggled.State.ConsentFeedback);

        var draftOn = new WindowsWizardSessionState(
            WindowsWizardStep.Consent,
            new WindowsWizardDraftState([], DesktopApps: true));
        var cancelled = WizardStateModel.ConfirmConsent(
            draftOn,
            desktopApps: true,
            WindowsWizardConsentOutcome.Cancelled(),
            t1,
            committedDesktopApps: false);
        Assert.Equal(WindowsWizardStep.Consent, cancelled.State.CurrentStep);
        Assert.Equal(false, cancelled.State.Draft.DesktopApps);
        Assert.NotNull(cancelled.Effect.RecordUpdate);

        var failed = WizardStateModel.ConfirmConsent(
            draftOn,
            desktopApps: true,
            WindowsWizardConsentOutcome.Failed("Save failed"),
            t1,
            committedDesktopApps: false);
        Assert.Equal(WindowsWizardStep.Consent, failed.State.CurrentStep);
        Assert.Equal(false, failed.State.Draft.DesktopApps);
        Assert.NotNull(failed.Effect.RecordUpdate);

        // 3. Corrupt/unreadable setup record MUST NOT silently reopen a completed wizard.
        Assert.False(WizardStateModel.ShouldAutoOpenWizard(
            record: null,
            finishedLaterLastRun: false,
            approvalPromptActive: false,
            setupRecordUnreadable: true));

        // 4. Windows-native example prompt uses Notepad / notepad.exe (never macOS Notes) and ES Rechazar parity!
        var enExample = new WizardExamplePromptSession(AppStrings.EnglishFallback);
        Assert.Contains("Notepad", enExample.ViewModel.Title, StringComparison.Ordinal);
        Assert.DoesNotContain("Notes", enExample.ViewModel.Title, StringComparison.Ordinal);
        Assert.Contains("Notepad", enExample.ViewModel.Informative, StringComparison.Ordinal);
        Assert.Contains("notepad.exe", enExample.ViewModel.CanonicalIdentityLine, StringComparison.Ordinal);
        Assert.Contains(enExample.ViewModel.DenyButtonTitle, enExample.PressDeny(), StringComparison.Ordinal);
        Assert.Contains(enExample.ViewModel.AllowButtonTitle, enExample.PressAllow(), StringComparison.Ordinal);

        var esReswPath = Path.Combine(GoldenFixtures.RepoRoot, "windows", "Browxai.App", "Strings", "es-ES", "Resources.resw");
        var esDoc = System.Xml.Linq.XDocument.Load(esReswPath);
        var esTable = esDoc.Root!.Elements("data")
            .ToDictionary(d => d.Attribute("name")!.Value, d => d.Element("value")!.Value, StringComparer.Ordinal);
        var esStrings = AppStrings.FromReswTable(esTable);
        var esExample = new WizardExamplePromptSession(esStrings);
        Assert.Contains("Bloc de notas", esExample.ViewModel.Title, StringComparison.Ordinal);
        Assert.DoesNotContain("Notes", esExample.ViewModel.Title, StringComparison.Ordinal);
        Assert.Equal("Rechazar", esExample.ViewModel.DenyButtonTitle);
        Assert.Contains("Rechazar", esExample.PressDeny(), StringComparison.Ordinal);
        Assert.Contains("Permitir", esExample.PressAllow(), StringComparison.Ordinal);
    }

    // --- Fixture Parsing Helpers ---

    private static SetupRecord ParseFixtureRecord(JsonElement el)
    {
        SetupAnswer<SetupDeviceKind>? dk = null;
        if (el.TryGetProperty("deviceKind", out var dkEl))
        {
            Assert.True(SetupRecordModel.TryParseDeviceKind(dkEl.GetProperty("value").GetString(), out var kind));
            dk = new SetupAnswer<SetupDeviceKind>(kind, ParseFixtureStamp(dkEl));
        }
        SetupAnswer<SetupLanguage>? lang = null;
        if (el.TryGetProperty("language", out var lEl))
        {
            Assert.True(SetupRecordModel.TryParseLanguage(lEl.GetProperty("value").GetString(), out var lv));
            lang = new SetupAnswer<SetupLanguage>(lv, ParseFixtureStamp(lEl));
        }
        SetupConsent? consent = null;
        if (el.TryGetProperty("consent", out var cEl))
        {
            consent = new SetupConsent(
                cEl.GetProperty("defaultsVersion").GetInt32(),
                cEl.GetProperty("desktopApps").GetBoolean(),
                ParseFixtureStamp(cEl));
        }
        Dictionary<SetupStepId, SetupStamp>? skipped = null;
        if (el.TryGetProperty("skipped", out var sEl))
        {
            skipped = new Dictionary<SetupStepId, SetupStamp>();
            foreach (var prop in sEl.EnumerateObject())
            {
                Assert.True(SetupRecordModel.TryParseStepId(prop.Name, out var step));
                skipped[step] = ParseFixtureStamp(prop.Value);
            }
        }
        SetupStamp? comp = el.TryGetProperty("completedOnce", out var coEl) ? ParseFixtureStamp(coEl) : null;
        Dictionary<SetupSurface, SetupDraft>? drafts = null;
        if (el.TryGetProperty("drafts", out var dEl))
        {
            drafts = new Dictionary<SetupSurface, SetupDraft>();
            foreach (var prop in dEl.EnumerateObject())
            {
                Assert.True(SetupRecordModel.TryParseSurface(prop.Name, out var surf));
                drafts[surf] = ParseFixtureDraft(prop.Value);
            }
        }
        return new SetupRecord(dk, lang, consent, skipped, comp, drafts);
    }

    private static SetupStamp ParseFixtureStamp(JsonElement el)
    {
        Assert.True(SetupRecordModel.TryParseWriter(el.GetProperty("by").GetString(), out var by));
        return new SetupStamp(by, el.GetProperty("at").GetString()!);
    }

    private static SetupDraft ParseFixtureDraft(JsonElement el)
    {
        Assert.True(SetupRecordModel.TryParseStepId(el.GetProperty("step").GetString(), out var step));
        List<string>? clients = null;
        if (el.TryGetProperty("selectedClients", out var cEl))
        {
            clients = cEl.EnumerateArray().Select(x => x.GetString()!).ToList();
        }
        SetupDeviceKind? dk = null;
        if (el.TryGetProperty("deviceKind", out var dkEl))
        {
            Assert.True(SetupRecordModel.TryParseDeviceKind(dkEl.GetString(), out var parsed));
            dk = parsed;
        }
        bool? da = el.TryGetProperty("desktopApps", out var daEl) ? daEl.GetBoolean() : null;
        return new SetupDraft(step, clients, dk, da);
    }

    private static SetupRecordUpdate ParseFixtureUpdate(JsonElement el)
    {
        Assert.True(SetupRecordModel.TryParseWriter(el.GetProperty("by").GetString(), out var by));
        var at = el.GetProperty("at").GetString()!;
        SetupDeviceKind? dk = null;
        if (el.TryGetProperty("deviceKind", out var dkEl))
        {
            Assert.True(SetupRecordModel.TryParseDeviceKind(dkEl.GetString(), out var parsed));
            dk = parsed;
        }
        SetupLanguageChange? lang = null;
        if (el.TryGetProperty("language", out var lEl))
        {
            if (lEl.ValueKind == JsonValueKind.Null)
            {
                lang = SetupLanguageChange.Clear;
            }
            else
            {
                Assert.True(SetupRecordModel.TryParseLanguage(lEl.GetString(), out var parsed));
                lang = SetupLanguageChange.Set(parsed);
            }
        }
        SetupConsentInput? consent = null;
        if (el.TryGetProperty("consent", out var cEl))
        {
            consent = new SetupConsentInput(
                cEl.GetProperty("defaultsVersion").GetInt32(),
                cEl.GetProperty("desktopApps").GetBoolean());
        }
        List<SetupStepId>? skip = null;
        if (el.TryGetProperty("skip", out var sEl))
        {
            skip = new List<SetupStepId>();
            foreach (var item in sEl.EnumerateArray())
            {
                Assert.True(SetupRecordModel.TryParseStepId(item.GetString(), out var step));
                skip.Add(step);
            }
        }
        var comp = el.TryGetProperty("completedOnce", out var coEl) && coEl.GetBoolean();
        SetupDraftChange? draft = null;
        if (el.TryGetProperty("draft", out var dEl))
        {
            draft = dEl.ValueKind == JsonValueKind.Null
                ? SetupDraftChange.Remove
                : SetupDraftChange.Set(ParseFixtureDraft(dEl));
        }
        return new SetupRecordUpdate(by, at, dk, lang, consent, skip, comp, draft);
    }

    private static CommandAtEntry ParseCommandAtEntry(JsonElement el)
    {
        var kind = el.GetProperty("kind").GetString()!;
        return kind switch
        {
            "none" => CommandAtEntry.None,
            "file" => CommandAtEntry.File,
            "link" => CommandAtEntry.Link(
                el.GetProperty("target").GetString()!,
                el.GetProperty("targetExists").GetBoolean(),
                el.GetProperty("targetKind").GetString()! switch
                {
                    "this" => CommandLinkTargetKind.This,
                    "browxai" => CommandLinkTargetKind.Browxai,
                    "foreign" => CommandLinkTargetKind.Foreign,
                    var other => throw new InvalidOperationException($"Unknown targetKind: {other}"),
                }),
            _ => throw new InvalidOperationException($"Unknown command kind: {kind}"),
        };
    }

    private static string? GetStringOverride(JsonElement caseEl, string section, string prop, JsonElement defaults)
    {
        if (caseEl.TryGetProperty(section, out var sec) && sec.TryGetProperty(prop, out var val) && val.ValueKind == JsonValueKind.String)
        {
            return val.GetString();
        }
        return defaults.TryGetProperty(prop, out var def) && def.ValueKind == JsonValueKind.String
            ? def.GetString()
            : null;
    }

    private static bool GetBoolOverride(JsonElement caseEl, string section, string prop, JsonElement defaults)
    {
        if (caseEl.TryGetProperty(section, out var sec) && sec.TryGetProperty(prop, out var val))
        {
            return val.GetBoolean();
        }
        return defaults.TryGetProperty(prop, out var def) && def.GetBoolean();
    }

    [Fact]
    public void RemoveDirectoryFromUserPathPreservesKeptEntriesOddSpacingAndEmptySegmentsVerbatim()
    {
        const string target = @"C:\Users\Ada\AppData\Local\Browxai\bin";
        const string rawWithOddSpacingAndEmpty =
            @"  C:\Tools ;; %USERPROFILE%\.local\bin ;C:\Users\Ada\AppData\Local\Browxai\bin\; C:\Other Tools  ;";
        var (updated, changed) = CommandLinkModel.RemoveDirectoryFromUserPath(rawWithOddSpacingAndEmpty, target);
        Assert.True(changed);
        Assert.Equal(
            @"  C:\Tools ;; %USERPROFILE%\.local\bin ; C:\Other Tools  ;",
            updated);

        // Unexpanded %LOCALAPPDATA%\Browxai\bin removed while surrounding empty segments and spacing stay verbatim.
        const string rawWithEnvVar = @";;  %LOCALAPPDATA%\Other ;%LOCALAPPDATA%\Browxai\bin;  C:\Keep  ;;";
        var (updatedEnv, changedEnv) = CommandLinkModel.RemoveDirectoryFromUserPath(
            rawWithEnvVar,
            target,
            s => s.Replace("%LOCALAPPDATA%", @"C:\Users\Ada\AppData\Local", StringComparison.OrdinalIgnoreCase));
        Assert.True(changedEnv);
        Assert.Equal(@";;  %LOCALAPPDATA%\Other ;  C:\Keep  ;;", updatedEnv);

        // No match returns exact original string untouched.
        const string noMatch = @"  C:\A ;; C:\B  ;";
        var (untouched, changedNone) = CommandLinkModel.RemoveDirectoryFromUserPath(noMatch, target);
        Assert.False(changedNone);
        Assert.Equal(noMatch, untouched);
    }

    [Fact]
    public void LanguageToApplyFollowsTheSavedLanguageChange()
    {
        const string at = "2026-12-11T15:00:00Z";
        foreach (var choice in new[]
        {
            WindowsWizardLanguageChoice.English,
            WindowsWizardLanguageChoice.Spanish,
            WindowsWizardLanguageChoice.System,
        })
        {
            var transition = WizardStateModel.SelectLanguage(WindowsWizardSessionState.Initial, choice, at);
            Assert.Equal(choice, WizardStateModel.LanguageToApply(transition.Effect));
        }
        Assert.Null(WizardStateModel.LanguageToApply(WindowsWizardRecordEffect.None));
        Assert.Null(WizardStateModel.LanguageToApply(
            WizardStateModel.FinishLater(WindowsWizardSessionState.Initial, at).Effect));
    }
}
