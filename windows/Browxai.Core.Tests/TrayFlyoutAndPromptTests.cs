#nullable enable

using System;
using System.Collections.Generic;
using System.Linq;
using Xunit;

namespace Browxai.Core.Tests;

public sealed class TrayFlyoutAndPromptTests
{
    private sealed class StubOwnerAuthenticator : IOwnerAuthenticator
    {
        private readonly OwnerAuthenticationResult _result;
        public StubOwnerAuthenticator(OwnerAuthenticationResult result) => _result = result;
        public OwnerAuthenticationResult Authenticate(string reason) => _result;
    }

    private static OperatorRequest MakeWindowsDesktopRequest(
        string app = @"path:C:\Program Files\Notepad++\notepad++.exe",
        string tool = "open_session",
        string category = "",
        bool rememberable = false,
        bool axTree = false,
        bool backgroundAx = false,
        string session = "agent-1")
    {
        return new OperatorRequest(
            Id: "req_win_1",
            Session: session,
            Kind: OperatorPromptKind.Approval,
            Scope: "native_desktop_app",
            Tool: tool,
            Summary: $"open {app}",
            Prompt: "",
            Choices: [],
            Answers: [OperatorDecision.Approve, OperatorDecision.Deny],
            GrantScopes: ["session", "workspace"],
            Truncated: false,
            OmittedChoices: 0,
            DaemonTimeoutMs: 90_000,
            App: app,
            Category: category,
            Rememberable: rememberable,
            AxTree: axTree,
            BackgroundAx: backgroundAx);
    }

    // --- S2: Display-name spoofing defense, canonical identity + signer line ---

    [Fact]
    public void SanitizerStripsBidiOverridesIsolatesControlsEscapesAndCapsAt60Chars()
    {
        // All S2 bidi overrides/isolates/marks + Cc controls + ANSI CSI/OSC.
        var hostile =
            "\u202A\u202B\u202C\u202D\u202E" +
            "\u2066\u2067\u2068\u2069" +
            "\u200E\u200F\u061C" +
            "\u0000\u0007\u001B[31mEvil\u001B[0m\u001B]0;SpoofTitle\u0007" +
            "\tApp\r\n\"Name\"\u007F\u008F";

        var clean = OperatorPromptModel.SanitizeOneLine(hostile, OperatorPromptModel.AppNameMaxChars);
        Assert.Equal("Evil App 'Name'", clean);

        foreach (var rune in clean.EnumerateRunes())
        {
            Assert.False(OperatorPromptModel.IsRemovedUnsafeScalar(rune));
        }

        // Strict 60-char cap.
        var overlong = new string('A', 95);
        var capped = OperatorPromptModel.SanitizeOneLine(overlong, OperatorPromptModel.AppNameMaxChars);
        Assert.Equal(OperatorPromptModel.AppNameMaxChars, capped.Length);
        Assert.EndsWith("...", capped, StringComparison.Ordinal);

        // Leading and post-space combining marks are stripped; stacked combining marks capped at 8.
        var combining = "\u0301Hello \u0308World" + new string('\u0301', 20);
        var cleanCombining = OperatorPromptModel.SanitizeOneLine(combining, OperatorPromptModel.AppNameMaxChars);
        Assert.StartsWith("Hello World", cleanCombining, StringComparison.Ordinal);
        Assert.Equal("Hello World".Length + OperatorPromptModel.MaxCombiningRun, cleanCombining.Length);
    }

    [Fact]
    public void WindowsApprovalPromptShowsCanonicalIdentityAndSignerAndHidesAlwaysAllowWhenUnsigned()
    {
        var req = MakeWindowsDesktopRequest(
            app: @"path:C:\Tools\MyEditor\editor.exe",
            rememberable: true);

        // Signed Windows app: canonical basename + Signed by <Publisher> + Always Allow offered (unchecked, unfocused).
        var signedFacts = new DesktopAppFacts(
            DisplayName: "\u202ETrusted\tEditor\r\n" + new string('x', 80),
            Signer: DesktopAppSigner.Authenticode("Contoso \u202ELtd", "CN=Contoso"));

        var signedContent = OperatorPromptModel.BuildPromptContent(req, signedFacts, DoctorFindingPlatform.Windows);
        Assert.Equal(["Deny", "Allow"], signedContent.Buttons);
        Assert.Equal(0, signedContent.DefaultButtonIndex);
        Assert.Equal(PromptAction.Deny, signedContent.Escape);
        Assert.True(signedContent.NeedsOwnerAuthentication);
        Assert.True(signedContent.CanRemember);
        Assert.Equal(PromptAccessoryKind.AlwaysAllow, signedContent.Accessory.Kind);
        Assert.False(signedContent.AlwaysAllowCheckedByDefault);
        Assert.False(signedContent.AlwaysAllowInitialFocus);
        Assert.NotNull(signedContent.AppName);
        Assert.True(signedContent.AppName!.Length <= OperatorPromptModel.AppNameMaxChars);
        Assert.DoesNotContain("\u202E", signedContent.Title, StringComparison.Ordinal);
        Assert.Equal("editor.exe (Signed by Contoso Ltd)", signedContent.CanonicalIdentityLine);
        Assert.Contains("App identity: editor.exe (Signed by Contoso Ltd)", signedContent.Informative, StringComparison.Ordinal);

        // MSIX AUMID app shows Package Family Name + Store signer.
        var aumidReq = MakeWindowsDesktopRequest(
            app: "aumid:TestVendor.Notes_0000000000000!App",
            rememberable: true);
        var storeFacts = new DesktopAppFacts(
            DisplayName: "Notepad",
            Signer: DesktopAppSigner.Store("Example Vendor", "TestVendor.Notes_0000000000000"));
        var storeContent = OperatorPromptModel.BuildPromptContent(aumidReq, storeFacts, DoctorFindingPlatform.Windows);
        Assert.Equal("TestVendor.Notes_0000000000000 (Signed by Example Vendor)", storeContent.CanonicalIdentityLine);
        Assert.True(storeContent.CanRemember);

        // Unsigned Windows app: shows Unsigned + warning slot + strictly hides Always Allow even when rememberable=true.
        var unsignedFacts = new DesktopAppFacts(
            DisplayName: "Mystery Tool",
            Signer: DesktopAppSigner.Unsigned);
        var unsignedContent = OperatorPromptModel.BuildPromptContent(req, unsignedFacts, DoctorFindingPlatform.Windows);
        Assert.Equal("editor.exe (Unsigned)", unsignedContent.CanonicalIdentityLine);
        Assert.Contains("isn't signed", unsignedContent.Informative, StringComparison.Ordinal);
        Assert.False(unsignedContent.CanRemember);
        Assert.Equal(PromptAccessoryKind.None, unsignedContent.Accessory.Kind);
    }

    // --- S1: High-reach, R4-R7 checkbox rules, Deny default, single-pending & 10-min cooldown ---

    [Fact]
    public void WindowsHighReachAndR7AndBuiltInPermabanRulesEnforced()
    {
        var runtimeSelf = new WindowsRuntimeSelfIdentity(
            PackageFamilyName: "Example.Browxai_0000000000000",
            PackageRootPath: @"C:\Program Files\WindowsApps\Example.Browxai_1.0.0.0_x64__0000000000000",
            InstallRootPath: @"C:\Apps\BrowxaiUnpackaged");

        // R7: high-reach env-listed app arrives with rememberable=false -> prompts with risk warning, box hidden.
        var r7Terminal = MakeWindowsDesktopRequest(
            app: @"path:C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe",
            rememberable: false);
        var signedMs = new DesktopAppFacts("Windows PowerShell", DesktopAppSigner.Authenticode("Example OS Vendor", "CN=ExampleOS"));

        var r7Content = OperatorPromptModel.BuildPromptContent(r7Terminal, signedMs, DoctorFindingPlatform.Windows, runtimeSelf);
        Assert.False(r7Terminal.GrantAllowed); // Person-only scope never allows approve_actions grant!
        Assert.True(r7Content.NeedsOwnerAuthentication);
        Assert.Contains("is a terminal", r7Content.Informative, StringComparison.Ordinal);
        Assert.False(r7Content.CanRemember);
        Assert.Equal(PromptAccessoryKind.None, r7Content.Accessory.Kind);

        // RFC 0025 Slice P8 (owner ruling 2026-12-07, macOS parity): a signed high-reach app
        // with daemon `rememberable=true` (not R7 env-only) prompts with the category risk
        // warning, requires owner auth, and offers the unchecked Always Allow checkbox with
        // high-reach notice-on-use copy.
        var p8Terminal = r7Terminal with { Rememberable = true };
        var p8Content = OperatorPromptModel.BuildPromptContent(p8Terminal, signedMs, DoctorFindingPlatform.Windows, runtimeSelf);
        Assert.Contains("is a terminal", p8Content.Informative, StringComparison.Ordinal);
        Assert.True(p8Content.CanRemember);
        Assert.Contains("permanently lets AI open", p8Content.Accessory.AlwaysAllowHelp!, StringComparison.Ordinal);
        Assert.Contains("every future request", p8Content.Accessory.AlwaysAllowHelp!, StringComparison.Ordinal);
        Assert.Contains("notice on each use", p8Content.Accessory.AlwaysAllowHelp!, StringComparison.Ordinal);

        // Pre-P8 mode (highReachAlwaysAllowEnabled: false) hides checkbox for high-reach.
        var preP8Content = OperatorPromptModel.BuildPromptContent(
            p8Terminal, signedMs, DoctorFindingPlatform.Windows, runtimeSelf, highReachAlwaysAllowEnabled: false);
        Assert.False(preP8Content.CanRemember);

        // Active cooldown always hides Always Allow even on signed rememberable apps.
        var cooldownContent = OperatorPromptModel.BuildPromptContent(
            p8Terminal, signedMs, DoctorFindingPlatform.Windows, runtimeSelf, inCooldown: true);
        Assert.False(cooldownContent.CanRemember);
        Assert.Equal(PromptAccessoryKind.None, cooldownContent.Accessory.Kind);

        // Self-app (packaged PFN, unpackaged node.exe) and built-in Permaban entries can NEVER offer Always Allow.
        var selfReq = MakeWindowsDesktopRequest(app: "aumid:Example.Browxai_0000000000000!App", rememberable: true);
        Assert.False(OperatorPromptModel.CanOfferAlwaysAllow(selfReq, signedMs, DoctorFindingPlatform.Windows, runtimeSelf));

        var bundledNodeReq = MakeWindowsDesktopRequest(app: @"path:C:\Apps\BrowxaiUnpackaged\Resources\node\node.exe", rememberable: true);
        Assert.False(OperatorPromptModel.CanOfferAlwaysAllow(bundledNodeReq, signedMs, DoctorFindingPlatform.Windows, runtimeSelf));

        var uacReq = MakeWindowsDesktopRequest(app: @"path:C:\Windows\System32\consent.exe", rememberable: true);
        Assert.False(OperatorPromptModel.CanOfferAlwaysAllow(uacReq, signedMs, DoctorFindingPlatform.Windows, runtimeSelf));
    }

    [Fact]
    public void DesktopPromptCooldownEnforcesSinglePendingAndThreeDenialsTenMinuteCooldown()
    {
        var now = 1_000_000L;
        var cooldown = new DesktopPromptCooldown(() => now);
        const string key = @"windows:path:c:\tools\app.exe";

        // Single-pending gate.
        var first = cooldown.BeginPrompt(key);
        Assert.Equal(PromptBeginStatus.Acquired, first.Status);
        Assert.True(cooldown.IsPending);

        var second = cooldown.BeginPrompt(@"windows:path:c:\tools\other.exe");
        Assert.Equal(PromptBeginStatus.Busy, second.Status);
        Assert.Equal(DesktopPromptCooldown.PromptBusyCode, second.ErrorCode);

        cooldown.ReleasePrompt(first.LeaseToken!.Value);
        Assert.False(cooldown.IsPending);

        // Two denials do not trigger cooldown.
        var d1 = cooldown.RecordDenial(key);
        Assert.False(d1.InCooldown);
        Assert.Equal(1, d1.DenialsInWindow);

        now += 60_000;
        var d2 = cooldown.RecordDenial(key);
        Assert.False(d2.InCooldown);
        Assert.Equal(2, d2.DenialsInWindow);

        // Third denial within 10 minutes engages 10-minute cooldown.
        now += 60_000;
        var d3 = cooldown.RecordDenial(key);
        Assert.True(d3.InCooldown);
        Assert.Equal(3, d3.DenialsInWindow);
        Assert.Equal(now + DesktopPromptCooldown.DurationMs, d3.CooldownUntilMs);
        Assert.True(cooldown.IsInCooldown(key));

        var blocked = cooldown.BeginPrompt(key);
        Assert.Equal(PromptBeginStatus.Cooldown, blocked.Status);
        Assert.Equal(DesktopPromptCooldown.PromptCooldownCode, blocked.ErrorCode);
        Assert.Equal(10, blocked.CooldownRemainingMinutes);

        // After 10 minutes cooldown expires cleanly and starts fresh (single denial doesn't re-trigger).
        now += DesktopPromptCooldown.DurationMs;
        Assert.False(cooldown.IsInCooldown(key));
        var afterExpiry = cooldown.BeginPrompt(key);
        Assert.Equal(PromptBeginStatus.Acquired, afterExpiry.Status);
        cooldown.ReleasePrompt(afterExpiry.LeaseToken!.Value);

        var freshDenial = cooldown.RecordDenial(key);
        Assert.False(freshDenial.InCooldown);
        Assert.Equal(1, freshDenial.DenialsInWindow);

        // Explicit approval clears prior denial history.
        cooldown.RecordDenial(key);
        cooldown.RecordApproval(key);
        var postApproval = cooldown.RecordDenial(key);
        Assert.False(postApproval.InCooldown);
        Assert.Equal(1, postApproval.DenialsInWindow);
    }

    // --- S3: Zero Allow/Approve action buttons on Windows toast notifications ---

    [Fact]
    public void PassiveWindowsToastsHaveZeroAllowOrApproveActionButtons()
    {
        var r5Toast = OperatorPromptModel.BuildHighReachOpenToast("\u202EWindows Terminal\r\n");
        Assert.Empty(r5Toast.ActionButtons);
        Assert.Equal(ToastClickAction.FocusApp, r5Toast.ClickAction);
        Assert.DoesNotContain("\u202E", r5Toast.Body, StringComparison.Ordinal);
        Assert.Contains("Windows Terminal", r5Toast.Body, StringComparison.Ordinal);

        var reminder = OperatorPromptModel.BuildPendingApprovalReminderToast("Let AI use Notepad?");
        Assert.Empty(reminder.ActionButtons);
        Assert.Equal(ToastClickAction.FocusApprovalWindow, reminder.ClickAction);
    }

    // --- S5: Single-use, digest-bound OwnerAuthProof in OperatorPromptFlow ---

    [Fact]
    public void PromptFlowEnforcesSingleUseDigestBoundNonceScopedOwnerAuthProof()
    {
        var req = MakeWindowsDesktopRequest(rememberable: true);
        var facts = new DesktopAppFacts("Notepad++", DesktopAppSigner.Authenticode("Example Author", "CN=ExampleAuthor"));

        // 1. Forged Authenticated status with null proof fails closed to Deny (S5: no unproved approval).
        var flowNoProof = new OperatorPromptFlow(
            platform: DoctorFindingPlatform.Windows,
            contentBuilder: (r, _) => OperatorPromptModel.BuildPromptContent(r, facts, DoctorFindingPlatform.Windows));
        flowNoProof.Present(req);
        var authNoProof = flowNoProof.AlertReturned(req.Id, new PromptReturn(PromptPress.Button(1), RememberAlways: true));
        Assert.Single(authNoProof);
        var forgedResult = new OwnerAuthProofResult(OwnerAuthenticationResult.Authenticated, Proof: null);
        var forgedFinish = flowNoProof.AuthenticationFinished(req.Id, forgedResult);
        Assert.Equal(OperatorDecision.Deny, forgedFinish.First(e => e.Kind == PromptUIEffectKind.Answer).Answer!.Decision);
        Assert.DoesNotContain(forgedFinish, e => e.Kind == PromptUIEffectKind.PersistAlwaysAllow);

        // 2. Cross-flow proof isolation: proof minted for Flow A is rejected in Flow B even with identical request ID.
        var flowA = new OperatorPromptFlow(
            platform: DoctorFindingPlatform.Windows,
            contentBuilder: (r, _) => OperatorPromptModel.BuildPromptContent(r, facts, DoctorFindingPlatform.Windows));
        var flowB = new OperatorPromptFlow(
            platform: DoctorFindingPlatform.Windows,
            contentBuilder: (r, _) => OperatorPromptModel.BuildPromptContent(r, facts, DoctorFindingPlatform.Windows));
        flowA.Present(req);
        flowB.Present(req);
        var authA = flowA.AlertReturned(req.Id, new PromptReturn(PromptPress.Button(1), RememberAlways: true));
        var authB = flowB.AlertReturned(req.Id, new PromptReturn(PromptPress.Button(1), RememberAlways: true));
        Assert.NotEqual(authA[0].AuthChangeDigest, authB[0].AuthChangeDigest);

        var proofFromFlowA = OwnerAuthAndGateModel.AuthenticateForOwnerProof(
            new StubOwnerAuthenticator(OwnerAuthenticationResult.Authenticated),
            authA[0].AuthReason!,
            authA[0].AuthChangeDigest!);
        var crossFlowFinish = flowB.AuthenticationFinished(req.Id, proofFromFlowA);
        Assert.Equal(OperatorDecision.Deny, crossFlowFinish.First(e => e.Kind == PromptUIEffectKind.Answer).Answer!.Decision);
        Assert.DoesNotContain(crossFlowFinish, e => e.Kind == PromptUIEffectKind.PersistAlwaysAllow);
        Assert.False(proofFromFlowA.Proof!.IsConsumed);

        // 3. Dismissed during Authenticating invalidates in-flight proof even if the same request ID is reused.
        var flowDismiss = new OperatorPromptFlow(
            platform: DoctorFindingPlatform.Windows,
            contentBuilder: (r, _) => OperatorPromptModel.BuildPromptContent(r, facts, DoctorFindingPlatform.Windows));
        flowDismiss.Present(req);
        var authBeforeDismiss = flowDismiss.AlertReturned(req.Id, new PromptReturn(PromptPress.Button(1), RememberAlways: true));
        var staleProof = OwnerAuthAndGateModel.AuthenticateForOwnerProof(
            new StubOwnerAuthenticator(OwnerAuthenticationResult.Authenticated),
            authBeforeDismiss[0].AuthReason!,
            authBeforeDismiss[0].AuthChangeDigest!);

        var dismissEffects = flowDismiss.Dismissed(req.Id, OperatorAbandonCause.Cancelled);
        Assert.Contains(dismissEffects, e => e.Kind == PromptUIEffectKind.CancelAuthentication);
        Assert.Equal(PromptFlowPhaseKind.Idle, flowDismiss.Phase);

        // Late proof arriving after cancel does nothing.
        Assert.Empty(flowDismiss.AuthenticationFinished(req.Id, staleProof));

        // Re-presenting a new prompt with the exact same request ID gets a new nonce; stale proof fails closed.
        flowDismiss.Present(req);
        var authReused = flowDismiss.AlertReturned(req.Id, new PromptReturn(PromptPress.Button(1), RememberAlways: true));
        Assert.NotEqual(authBeforeDismiss[0].AuthChangeDigest, authReused[0].AuthChangeDigest);
        var staleOnReused = flowDismiss.AuthenticationFinished(req.Id, staleProof);
        Assert.Equal(OperatorDecision.Deny, staleOnReused.First(e => e.Kind == PromptUIEffectKind.Answer).Answer!.Decision);
        Assert.DoesNotContain(staleOnReused, e => e.Kind == PromptUIEffectKind.PersistAlwaysAllow);

        // 4. Valid proof is consumed once, persists Always Allow, and cannot be replayed.
        var flowGood = new OperatorPromptFlow(
            platform: DoctorFindingPlatform.Windows,
            contentBuilder: (r, _) => OperatorPromptModel.BuildPromptContent(r, facts, DoctorFindingPlatform.Windows));
        flowGood.Present(req);
        var authGood = flowGood.AlertReturned(req.Id, new PromptReturn(PromptPress.Button(1), RememberAlways: true));
        var validProof = OwnerAuthAndGateModel.AuthenticateForOwnerProof(
            new StubOwnerAuthenticator(OwnerAuthenticationResult.Authenticated),
            authGood[0].AuthReason!,
            authGood[0].AuthChangeDigest!);
        Assert.True(validProof.IsAuthenticated);

        var persistEffects = flowGood.AuthenticationFinished(req.Id, validProof);
        Assert.Single(persistEffects);
        Assert.Equal(PromptUIEffectKind.PersistAlwaysAllow, persistEffects[0].Kind);
        Assert.True(validProof.Proof!.IsConsumed);

        var doneEffects = flowGood.PersistenceFinished(req.Id, DesktopAlwaysAllowPersistResult.Saved);
        var savedAns = doneEffects.First(e => e.Kind == PromptUIEffectKind.Answer).Answer!;
        Assert.Equal(OperatorDecision.Approve, savedAns.Decision);
        Assert.Equal(OperatorRemember.Saved, savedAns.Remember);

        // Replay of already-consumed proof on a second prompt fails closed to Deny.
        flowGood.Present(req);
        flowGood.AlertReturned(req.Id, new PromptReturn(PromptPress.Button(1), RememberAlways: true));
        var replayEffects = flowGood.AuthenticationFinished(req.Id, validProof);
        Assert.Equal(OperatorDecision.Deny, replayEffects.First(e => e.Kind == PromptUIEffectKind.Answer).Answer!.Decision);
    }

    [Fact]
    public void PromptFlowWiresCooldownHidesAlwaysAllowAndSharesCaseInsensitiveAumidBucket()
    {
        var tickMs = 500_000L;
        var cooldown = new DesktopPromptCooldown(() => tickMs);
        var facts = new DesktopAppFacts(
            DisplayName: "Notes",
            Signer: DesktopAppSigner.Store("Example Vendor", "TestVendor.Notes_0000000000000"));
        var flow = new OperatorPromptFlow(
            platform: DoctorFindingPlatform.Windows,
            contentBuilder: (r, _) => OperatorPromptModel.BuildPromptContent(r, facts, DoctorFindingPlatform.Windows),
            cooldown: cooldown);

        var reqLower = MakeWindowsDesktopRequest(app: "aumid:testvendor.notes_0000000000000!app", rememberable: true) with { Id = "req_cd_1" };
        var reqUpper = MakeWindowsDesktopRequest(app: "aumid:TESTVENDOR.NOTES_0000000000000!APP", rememberable: true) with { Id = "req_cd_2" };
        var reqMixed = MakeWindowsDesktopRequest(app: "aumid:TestVendor.Notes_0000000000000!App", rememberable: true) with { Id = "req_cd_3" };
        var reqBlocked = MakeWindowsDesktopRequest(app: "aumid:TestVendor.Notes_0000000000000!App", rememberable: true) with { Id = "req_cd_4" };

        Assert.True(flow.AlwaysAllowEligible(reqLower, facts));

        // 3 explicit denials across case-variant AUMIDs engage the shared 10-min cooldown.
        foreach (var r in new[] { reqLower, reqUpper, reqMixed })
        {
            var shown = flow.Present(r);
            Assert.Contains(shown, e => e.Kind == PromptUIEffectKind.Show);
            var denied = flow.AlertReturned(r.Id, new PromptReturn(PromptPress.Button(0)));
            Assert.Equal(OperatorDecision.Deny, denied.First(e => e.Kind == PromptUIEffectKind.Answer).Answer!.Decision);
            tickMs += 30_000;
        }

        Assert.False(flow.AlwaysAllowEligible(reqBlocked, facts));

        // 4th prompt is immediately denied without showing an alert, with a cooldown notice.
        var fourth = flow.Present(reqBlocked);
        Assert.DoesNotContain(fourth, e => e.Kind == PromptUIEffectKind.Show);
        Assert.Equal(OperatorDecision.Deny, fourth.First(e => e.Kind == PromptUIEffectKind.Answer).Answer!.Decision);
        Assert.Contains(fourth, e => e.Kind == PromptUIEffectKind.Notice && e.Notice!.Contains("Paused requests", StringComparison.Ordinal));
        Assert.Equal(PromptFlowPhaseKind.Idle, flow.Phase);

        // Advance monotonic clock past 10 minutes: cooldown expires and Always Allow is eligible again.
        tickMs += DesktopPromptCooldown.DurationMs;
        Assert.True(flow.AlwaysAllowEligible(reqBlocked, facts));
        var fifth = flow.Present(reqBlocked with { Id = "req_cd_5" });
        Assert.Contains(fifth, e => e.Kind == PromptUIEffectKind.Show);
    }

    [Fact]
    public void WindowsPlatformPromptEndToEndSuiteCoversDesktopAndHumanKinds()
    {
        var runtimeSelf = new WindowsRuntimeSelfIdentity(
            PackageFamilyName: "Example.Browxai_0000000000000",
            InstallRootPath: @"C:\Apps\BrowxaiUnpackaged");
        var signedFacts = new DesktopAppFacts(
            DisplayName: "Contoso Writer",
            Signer: DesktopAppSigner.Authenticode("Contoso Ltd", "CN=Contoso"));

        // 1. Windows desktop launch approval (Allow once via real OwnerAuthProof).
        var launchReq = MakeWindowsDesktopRequest(
            app: @"path:C:\Program Files\Contoso\writer.exe",
            tool: "desktop_app_launch",
            rememberable: true);
        var flow = new OperatorPromptFlow(
            platform: DoctorFindingPlatform.Windows,
            windowsSelf: runtimeSelf,
            contentBuilder: (r, _) => OperatorPromptModel.BuildPromptContent(r, signedFacts, DoctorFindingPlatform.Windows, runtimeSelf));

        var showLaunch = flow.Present(launchReq);
        var launchContent = showLaunch.Single(e => e.Kind == PromptUIEffectKind.Show).Content!;
        Assert.Equal("Let AI open Contoso Writer?", launchContent.Title);
        Assert.Contains("writer.exe (Signed by Contoso Ltd)", launchContent.Informative, StringComparison.Ordinal);
        Assert.Contains("Windows Hello or your Windows password confirms Allow.", launchContent.Informative, StringComparison.Ordinal);
        Assert.True(launchContent.CanRemember);

        var authReq = flow.AlertReturned(launchReq.Id, new PromptReturn(PromptPress.Button(1), RememberAlways: false));
        var proof = OwnerAuthAndGateModel.AuthenticateForOwnerProof(
            new StubOwnerAuthenticator(OwnerAuthenticationResult.Authenticated),
            authReq[0].AuthReason!,
            authReq[0].AuthChangeDigest!);
        var approved = flow.AuthenticationFinished(launchReq.Id, proof);
        var ans = approved.Single(e => e.Kind == PromptUIEffectKind.Answer).Answer!;
        Assert.Equal(OperatorDecision.Approve, ans.Decision);
        Assert.Null(ans.Remember);
        Assert.Null(ans.Grant);

        // 2. Windows await_human secret input: typed secret passes to Answer and never appears in shown text or notices.
        const string typedSecret = "994-821-secret";
        var secretInputReq = new OperatorRequest(
            Id: "req_win_secret",
            Session: "win-agent",
            Kind: OperatorPromptKind.Input,
            Scope: "",
            Tool: "",
            Summary: "",
            Prompt: "Enter one-time code",
            Choices: [],
            Answers: [OperatorDecision.Done, OperatorDecision.Abort],
            GrantScopes: [],
            Truncated: false,
            OmittedChoices: 0,
            DaemonTimeoutMs: 120_000,
            Secret: true);

        var secretShow = flow.Present(secretInputReq);
        var secretContent = secretShow.Single(e => e.Kind == PromptUIEffectKind.Show).Content!;
        Assert.Equal(PromptAccessoryKind.SecretText, secretContent.Accessory.Kind);
        Assert.Contains("Your text stays hidden as you type.", secretContent.Informative, StringComparison.Ordinal);

        var secretDone = flow.AlertReturned(secretInputReq.Id, new PromptReturn(PromptPress.Button(0), Text: typedSecret));
        var secretAns = secretDone.Single(e => e.Kind == PromptUIEffectKind.Answer).Answer!;
        Assert.Equal(OperatorDecision.Done, secretAns.Decision);
        Assert.Equal(typedSecret, secretAns.EffectiveValue.TextValue);
        Assert.DoesNotContain(secretDone, e => e.Kind == PromptUIEffectKind.Notice && e.Notice!.Contains(typedSecret, StringComparison.Ordinal));
        Assert.DoesNotContain(typedSecret, secretContent.Informative, StringComparison.Ordinal);

        // 3. Windows await_human choose (> 3 choices uses dropdown accessory) and confirm.
        var chooseReq = new OperatorRequest(
            Id: "req_win_choose",
            Session: "win-agent",
            Kind: OperatorPromptKind.Choose,
            Scope: "",
            Tool: "",
            Summary: "",
            Prompt: "Pick environment",
            Choices: ["Dev", "Stage", "Prod", "DR"],
            Answers: [OperatorDecision.Done, OperatorDecision.Abort],
            GrantScopes: [],
            Truncated: false,
            OmittedChoices: 0,
            DaemonTimeoutMs: 60_000);
        var chooseShow = flow.Present(chooseReq);
        var chooseContent = chooseShow.Single(e => e.Kind == PromptUIEffectKind.Show).Content!;
        Assert.Equal(PromptAccessoryKind.Choices, chooseContent.Accessory.Kind);
        var clock = 0L;
        var chooseController = new PromptModalController(chooseContent, () => clock);
        chooseController.OnActivated();
        clock = PromptActivationGuard.ActivationGuardMs;
        Assert.True(chooseController.IsButtonEnabledNow(0, selected: -1));
        Assert.False(chooseController.IsButtonEnabledNow(1, selected: -1));
        Assert.Null(chooseController.TryPressButton(1));
        Assert.True(chooseController.IsButtonEnabledNow(1, selected: 2));
        Assert.NotNull(chooseController.TryPressButton(1, selected: 2));
        var chooseDone = flow.AlertReturned(chooseReq.Id, new PromptReturn(PromptPress.Button(1), Selected: 2));
        var chooseAns = chooseDone.Single(e => e.Kind == PromptUIEffectKind.Answer).Answer!;
        Assert.Equal(OperatorDecision.Done, chooseAns.Decision);
        Assert.Equal(2, chooseAns.EffectiveValue.IndexValue);
        var outgoing = OperatorChannelProtocol.BuildOutgoingAnswer(chooseReq, chooseAns);
        Assert.Equal(OperatorDecision.Done, outgoing.Decision);
    }

    // --- S12 & S17: StartupTaskModel ---

    [Fact]
    public void StartupTaskModelMapsAllMsixStatesAndEnforcesUnpackagedOptInAndOwnerAuth()
    {
        // S17: unpackaged fallback is OFF by default.
        Assert.False(StartupTaskModel.DefaultUnpackagedEnabled);

        // MSIX states.
        var enabled = StartupTaskModel.MapState(StartupRegistrationMode.MsixStartupTask, WindowsStartupState.Enabled);
        Assert.True(enabled.IsEnabled);
        Assert.True(enabled.ToggleInteractive);
        Assert.False(enabled.RequiresElevation);
        Assert.Equal(StartupRowActionKind.DisableMsixStartupTask, enabled.Action);

        var disabledByUser = StartupTaskModel.MapState(StartupRegistrationMode.MsixStartupTask, WindowsStartupState.DisabledByUser);
        Assert.False(disabledByUser.IsEnabled);
        Assert.False(disabledByUser.ToggleVisible);
        Assert.Equal(StartupRowActionKind.OpenWindowsStartupSettings, disabledByUser.Action);
        Assert.Equal(StartupTaskModel.WindowsStartupSettingsUri, disabledByUser.SettingsUri);

        var disabledByPolicy = StartupTaskModel.MapState(StartupRegistrationMode.MsixStartupTask, WindowsStartupState.DisabledByPolicy);
        Assert.Equal(StartupRowVisualState.Locked, disabledByPolicy.VisualState);
        Assert.Equal("Your administrator turned this off", disabledByPolicy.DetailText);
        Assert.Null(disabledByPolicy.ActionTitle);
        Assert.Equal(StartupRowActionKind.None, disabledByPolicy.Action);
        Assert.Null(disabledByPolicy.SettingsUri);
        var policyAttempt = StartupTaskModel.PlanToggle(
            StartupRegistrationMode.MsixStartupTask, WindowsStartupState.DisabledByPolicy, desiredEnabled: true);
        Assert.Equal(StartupTransitionStatus.BlockedByPolicy, policyAttempt.Status);
        Assert.Equal("Your administrator turned this off", policyAttempt.Message);
        Assert.Null(policyAttempt.SettingsUri);

        var enabledByPolicy = StartupTaskModel.MapState(StartupRegistrationMode.MsixStartupTask, WindowsStartupState.EnabledByPolicy);
        Assert.True(enabledByPolicy.IsEnabled);
        Assert.False(enabledByPolicy.ToggleInteractive);
        Assert.Equal(StartupTransitionStatus.BlockedByPolicy,
            StartupTaskModel.PlanToggle(StartupRegistrationMode.MsixStartupTask, WindowsStartupState.EnabledByPolicy, desiredEnabled: false).Status);

        // Unpackaged Task Scheduler fallback: requires explicit opt-in + valid exe path + single-use OwnerAuthProof.
        const string exePath = @"C:\Tools\Browxai\Browxai.exe";
        var noOptIn = StartupTaskModel.PlanToggle(
            StartupRegistrationMode.UnpackagedTaskScheduler,
            WindowsStartupState.Disabled,
            desiredEnabled: true,
            explicitUserOptIn: false,
            unpackagedExecutablePath: exePath);
        Assert.Equal(StartupTransitionStatus.RequiresExplicitOptIn, noOptIn.Status);
        Assert.Null(noOptIn.TaskSpec);

        var badExe = StartupTaskModel.PlanToggle(
            StartupRegistrationMode.UnpackagedTaskScheduler,
            WindowsStartupState.Disabled,
            desiredEnabled: true,
            explicitUserOptIn: true,
            unpackagedExecutablePath: @"C:\Tools\..\Browxai.exe");
        Assert.Equal(StartupTransitionStatus.InvalidExecutablePath, badExe.Status);

        var noAuth = StartupTaskModel.PlanToggle(
            StartupRegistrationMode.UnpackagedTaskScheduler,
            WindowsStartupState.Disabled,
            desiredEnabled: true,
            explicitUserOptIn: true,
            unpackagedExecutablePath: exePath,
            ownerAuthProof: null);
        Assert.Equal(StartupTransitionStatus.RequiresOwnerAuth, noAuth.Status);

        var digest = StartupTaskModel.ComputeUnpackagedEnableDigest(exePath);
        var authResult = OwnerAuthAndGateModel.AuthenticateForOwnerProof(
            new StubOwnerAuthenticator(OwnerAuthenticationResult.Authenticated),
            StartupTaskModel.UnpackagedEnableAuthReason,
            digest);

        var allowed = StartupTaskModel.PlanToggle(
            StartupRegistrationMode.UnpackagedTaskScheduler,
            WindowsStartupState.Disabled,
            desiredEnabled: true,
            explicitUserOptIn: true,
            unpackagedExecutablePath: exePath,
            ownerAuthProof: authResult.Proof);
        Assert.True(allowed.IsAllowed);
        Assert.NotNull(allowed.TaskSpec);
        Assert.Equal(TaskSchedulerRunLevel.LeastPrivilege, allowed.TaskSpec!.RunLevel);
        Assert.False(allowed.TaskSpec.IsElevated);
        Assert.True(allowed.TaskSpec.PerUserLogonTrigger);
        Assert.True(authResult.Proof!.IsConsumed);

        // Replaying the consumed proof fails closed.
        var replayed = StartupTaskModel.PlanToggle(
            StartupRegistrationMode.UnpackagedTaskScheduler,
            WindowsStartupState.Disabled,
            desiredEnabled: true,
            explicitUserOptIn: true,
            unpackagedExecutablePath: exePath,
            ownerAuthProof: authResult.Proof);
        Assert.Equal(StartupTransitionStatus.RequiresOwnerAuth, replayed.Status);

        // Removing an enabled unpackaged task works cleanly without elevation.
        var remove = StartupTaskModel.PlanToggle(
            StartupRegistrationMode.UnpackagedTaskScheduler,
            WindowsStartupState.Enabled,
            desiredEnabled: false);
        Assert.True(remove.IsAllowed);
        Assert.Equal(StartupRowActionKind.RemoveUnpackagedScheduledTask, remove.PlannedAction);
    }

    // --- S14, S15, G13: TrayFlyoutModel & TrayFlyoutVisibilityController ---

    [Fact]
    public void TrayFlyoutTransitionsNativeMenuAndNonTruncatingFooterMatchSpec()
    {
        // First run incomplete -> Neutral icon + Finish setup row.
        var firstRunSnap = new TrayStatusSnapshot(
            Daemon: DaemonRuntimeState.Stopped,
            Helper: DesktopHelperRuntimeState.Off,
            StartupMode: StartupRegistrationMode.MsixStartupTask,
            StartupState: WindowsStartupState.Disabled,
            AppVersion: "0.30.0-beta.1",
            NodeVersion: "26.13.1",
            FirstRunCompleted: false,
            FirstRunCurrentStep: 2,
            FirstRunTotalSteps: 5);
        var firstRunVm = TrayFlyoutModel.BuildFlyoutModel(firstRunSnap);
        Assert.Equal(TrayIconStatus.Neutral, firstRunVm.IconStatus);
        Assert.Equal("Finish setting up Browxai", firstRunVm.Headline);
        Assert.Equal("Finish setup (step 2 of 5)", firstRunVm.FinishSetupLine);
        Assert.Equal(TrayActionKind.OpenWizard, firstRunVm.FinishSetupAction);

        // Running & healthy -> Active green icon, Stop Desktop Helper (G13), non-truncating footer.
        var runningSnap = new TrayStatusSnapshot(
            Daemon: DaemonRuntimeState.Running(pid: 4242),
            Helper: DesktopHelperRuntimeState.Running("0.30.0"),
            StartupMode: StartupRegistrationMode.MsixStartupTask,
            StartupState: WindowsStartupState.Enabled,
            AppVersion: "0.30.0",
            ReleaseChannel: "store",
            NodeVersion: "26.13.1",
            FirstRunCompleted: true,
            SealKeyStrength: "cng-ksp");
        var runningVm = TrayFlyoutModel.BuildFlyoutModel(
            runningSnap,
            feedback: new TrayActionFeedback("Browxai service started"));
        Assert.Equal(TrayIconStatus.Active, runningVm.IconStatus);
        Assert.True(runningVm.ServiceOn);
        Assert.Equal(TrayActionKind.StopDaemon, runningVm.ServiceToggleAction);
        Assert.Equal("Browxai service started", runningVm.Feedback);

        var helperRow = runningVm.Rows.Single(r => r.Title == "Desktop helper");
        Assert.Equal("Stop", helperRow.ActionTitle);
        Assert.Equal(TrayActionKind.StopDesktopHelper, helperRow.Action);
        Assert.True(helperRow.ActionEnabled);

        // Non-truncating footer version + full tooltip.
        Assert.Equal("Browxai v0.30.0", runningVm.FooterVersionText);
        Assert.False(runningVm.FooterAllowsTruncation);
        Assert.True(runningVm.MinimumFooterWidthDip >= 100);
        Assert.Contains("Browxai v0.30.0", runningVm.FooterTooltipText, StringComparison.Ordinal);
        Assert.Contains("Bundled Node: 26.13.1", runningVm.FooterTooltipText, StringComparison.Ordinal);
        Assert.Contains("Service: Running (PID 4242)", runningVm.FooterTooltipText, StringComparison.Ordinal);
        Assert.Contains("Seal store: cng-ksp", runningVm.FooterTooltipText, StringComparison.Ordinal);

        // Right-click native fallback menu includes Stop Service, Open Browxai, Set up again, Stop Desktop Helper (G13), Quit.
        var menu = TrayFlyoutModel.BuildNativeContextMenu(runningSnap);
        Assert.Equal(
            [TrayActionKind.StopDaemon, TrayActionKind.OpenBrowxai, TrayActionKind.OpenWizard, TrayActionKind.StopDesktopHelper, TrayActionKind.Quit],
            menu.Select(m => m.Action).ToArray());
        Assert.Equal("Set up again", menu[2].Label);

        // Stopped daemon + helper off -> Stopped red icon, Start Service, no Stop Desktop Helper item.
        var stoppedSnap = runningSnap with
        {
            Daemon = DaemonRuntimeState.Stopped,
            Helper = DesktopHelperRuntimeState.Off,
        };
        Assert.Equal(TrayIconStatus.Stopped, TrayFlyoutModel.ComputeIconStatus(stoppedSnap));
        var stoppedMenu = TrayFlyoutModel.BuildNativeContextMenu(stoppedSnap);
        Assert.Equal(
            [TrayActionKind.StartDaemon, TrayActionKind.OpenBrowxai, TrayActionKind.OpenWizard, TrayActionKind.Quit],
            stoppedMenu.Select(m => m.Action).ToArray());

        // Seal failure triggers Warning amber icon.
        var sealBrokenSnap = runningSnap with { SealFailureCode = "seal-mismatch" };
        var sealBrokenVm = TrayFlyoutModel.BuildFlyoutModel(sealBrokenSnap);
        Assert.Equal(TrayIconStatus.Warning, sealBrokenVm.IconStatus);
        Assert.Equal("Saved app permissions were paused", sealBrokenVm.Subline);
    }

    [Fact]
    public void FlyoutAnchorMathClampsCleanlyAcrossDpiAndTaskbarPositions()
    {
        var workArea = new ScreenRect(0, 0, 1920, 1040);

        // Bottom taskbar at 100% DPI near right edge clamps inside right margin.
        var bottomTray = new ScreenRect(1880, 1040, 24, 40);
        var bottomBounds = TrayFlyoutModel.ComputeFlyoutBounds(bottomTray, 360, 420, workArea, dpiScale: 1.0);
        Assert.True(bottomBounds.Left >= workArea.Left + 8);
        Assert.True(bottomBounds.Right <= workArea.Right - 8);
        Assert.True(bottomBounds.Top >= workArea.Top + 8);
        Assert.True(bottomBounds.Bottom <= workArea.Bottom - 8);

        // 200% DPI scales dimensions cleanly and stays clamped in workArea.
        var work4k = new ScreenRect(0, 0, 3840, 2080);
        var bottomTray4k = new ScreenRect(3740, 2080, 48, 80);
        var hiDpiBounds = TrayFlyoutModel.ComputeFlyoutBounds(bottomTray4k, 360, 420, work4k, dpiScale: 2.0);
        Assert.Equal(720, hiDpiBounds.Width);
        Assert.Equal(840, hiDpiBounds.Height);
        Assert.True(hiDpiBounds.Right <= work4k.Right - 16);
        Assert.True(hiDpiBounds.Bottom <= work4k.Bottom - 16);

        // Top taskbar anchors below the tray icon.
        var topWork = new ScreenRect(0, 40, 1920, 1040);
        var topTray = new ScreenRect(1800, 0, 24, 40);
        var topBounds = TrayFlyoutModel.ComputeFlyoutBounds(topTray, 360, 420, topWork, dpiScale: 1.0);
        Assert.Equal(topWork.Top + 8, topBounds.Top);

        // Left taskbar anchors to the right of the tray icon.
        var leftWork = new ScreenRect(60, 0, 1860, 1080);
        var leftTray = new ScreenRect(0, 900, 60, 24);
        var leftBounds = TrayFlyoutModel.ComputeFlyoutBounds(leftTray, 360, 420, leftWork, dpiScale: 1.0);
        Assert.Equal(leftWork.Left + 8, leftBounds.Left);
    }

    [Fact]
    public void FlyoutVisibilityControllerEnforcesDeactivationModalHandoffAndHookContainment()
    {
        // Default controller uses deactivation-first with zero hooks installed (S14, S15).
        var defaultCtrl = new TrayFlyoutVisibilityController();
        Assert.False(defaultCtrl.UseMouseDismissHook);
        Assert.False(defaultCtrl.AllowTopmost);
        Assert.False(defaultCtrl.IsVisible);
        Assert.False(defaultCtrl.IsMouseHookInstalled);

        Assert.True(defaultCtrl.OnTrayIconLeftClick());
        Assert.True(defaultCtrl.IsVisible);
        Assert.False(defaultCtrl.IsMouseHookInstalled);

        // Escape dismisses cleanly.
        Assert.True(defaultCtrl.OnEscapePressed());
        Assert.False(defaultCtrl.IsVisible);

        // Deactivation dismisses cleanly.
        defaultCtrl.OnTrayIconLeftClick();
        defaultCtrl.OnDeactivated();
        Assert.False(defaultCtrl.IsVisible);

        // Modal handoff: presenting an approval prompt/Hello/UAC closes flyout and blocks reopen.
        defaultCtrl.OnTrayIconLeftClick();
        Assert.True(defaultCtrl.IsVisible);
        defaultCtrl.OnModalPresenting();
        Assert.False(defaultCtrl.IsVisible);
        Assert.True(defaultCtrl.IsModalActive);
        Assert.False(defaultCtrl.OnTrayIconLeftClick());
        Assert.False(defaultCtrl.IsVisible);
        defaultCtrl.OnModalClosed();
        Assert.True(defaultCtrl.OnTrayIconLeftClick());

        // Optional mouse-down hook containment (S15).
        var hookCtrl = new TrayFlyoutVisibilityController(useMouseDismissHook: true);
        Assert.False(hookCtrl.IsMouseHookInstalled);
        hookCtrl.OnTrayIconLeftClick();
        Assert.True(hookCtrl.IsMouseHookInstalled);

        var flyoutBounds = new ScreenRect(1500, 600, 360, 420);
        var anchorBounds = new ScreenRect(1840, 1040, 24, 40);

        // Keyboard events are NEVER captured/dismissed by the mouse hook.
        Assert.False(hookCtrl.ShouldDismissOnOutsideInput(isMouseDown: false, 10, 10, flyoutBounds, anchorBounds));
        // Inside flyout or inside tray icon anchor -> do not dismiss via outside hook.
        Assert.False(hookCtrl.ShouldDismissOnOutsideInput(isMouseDown: true, 1600, 700, flyoutBounds, anchorBounds));
        Assert.False(hookCtrl.ShouldDismissOnOutsideInput(isMouseDown: true, 1850, 1050, flyoutBounds, anchorBounds));
        // Outside mouse-down -> dismiss.
        Assert.True(hookCtrl.ShouldDismissOnOutsideInput(isMouseDown: true, 100, 100, flyoutBounds, anchorBounds));

        // Modal presenting or crash/exit immediately unhooks.
        hookCtrl.OnModalPresenting();
        Assert.False(hookCtrl.IsMouseHookInstalled);
        hookCtrl.OnModalClosed();
        hookCtrl.OnTrayIconLeftClick();
        Assert.True(hookCtrl.IsMouseHookInstalled);
        hookCtrl.OnCrashOrExit();
        Assert.False(hookCtrl.IsVisible);
        Assert.False(hookCtrl.IsMouseHookInstalled);
    }

    [Fact]
    public void TrayFlyoutMasksSecretShapesInDetailsFeedbackAndTooltips()
    {
        const string hexToken = "6f1c2a9e0b7d4c3f8a5e1d2c3b4a5f6e6f1c2a9e0b7d4c3f8a5e1d2c3b4a5f6e";
        const string bearerSecret = "Bearer superSecretTokenValue12345";
        const string jwtSecret = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signaturePayloadXYZ";
        // Construct a credential-bearing URL dynamically so no literal credential URI appears in source.
        var credUrl = "https://" + "acct" + ":" + "s3cr3t!" + "@proxy.example.com:8443/api?key=topsecret#frag";

        var errorSnap = new TrayStatusSnapshot(
            Daemon: DaemonRuntimeState.Error($"pipe failed token={hexToken} {bearerSecret}"),
            Helper: DesktopHelperRuntimeState.Unreachable($"rejected {credUrl}"),
            StartupMode: StartupRegistrationMode.MsixStartupTask,
            StartupState: WindowsStartupState.Unknown,
            AppVersion: "0.30.0",
            StartupUnknownDetail: $"jwt {jwtSecret}");

        var vm = TrayFlyoutModel.BuildFlyoutModel(
            errorSnap,
            feedback: new TrayActionFeedback($"Start failed password=hunter2 {hexToken}"));

        var allRendered = string.Join("\n", new[]
        {
            vm.Headline,
            vm.Subline,
            vm.Feedback ?? "",
            vm.FooterVersionText,
            vm.FooterTooltipText,
        }.Concat(vm.Rows.Select(r => r.Detail)));

        Assert.DoesNotContain(hexToken, allRendered, StringComparison.Ordinal);
        Assert.DoesNotContain("superSecretTokenValue12345", allRendered, StringComparison.Ordinal);
        Assert.DoesNotContain(jwtSecret, allRendered, StringComparison.Ordinal);
        Assert.DoesNotContain("s3cr3t!", allRendered, StringComparison.Ordinal);
        Assert.DoesNotContain("topsecret", allRendered, StringComparison.Ordinal);
        Assert.DoesNotContain("hunter2", allRendered, StringComparison.Ordinal);
        Assert.Contains("[redacted]", allRendered, StringComparison.Ordinal);
    }

    [Theory]
    [InlineData(TrayPendingAction.StartDaemon, false, true)]
    [InlineData(TrayPendingAction.StopDaemon, true, false)]
    public void Pending_Service_Toggle_Shows_The_Requested_Position(TrayPendingAction pending, bool running, bool expectedOn)
    {
        var snapshot = new TrayStatusSnapshot(
            Daemon: running ? DaemonRuntimeState.Running(pid: 4242) : DaemonRuntimeState.Stopped,
            Helper: DesktopHelperRuntimeState.Off,
            StartupMode: StartupRegistrationMode.MsixStartupTask,
            StartupState: WindowsStartupState.Disabled,
            AppVersion: "0.30.0");

        var vm = TrayFlyoutModel.BuildFlyoutModel(snapshot, pending);

        Assert.Equal(expectedOn, vm.ServiceOn);
        Assert.False(vm.ServiceToggleEnabled);
    }

    [Theory]
    [InlineData(WindowsStartupState.Disabled, true)]
    [InlineData(WindowsStartupState.Enabled, false)]
    public void Pending_Startup_Toggle_Shows_The_Requested_Position(WindowsStartupState state, bool expectedOn)
    {
        var snapshot = new TrayStatusSnapshot(
            Daemon: DaemonRuntimeState.Stopped,
            Helper: DesktopHelperRuntimeState.Off,
            StartupMode: StartupRegistrationMode.MsixStartupTask,
            StartupState: state,
            AppVersion: "0.30.0");

        var vm = TrayFlyoutModel.BuildFlyoutModel(snapshot, TrayPendingAction.ToggleStartup);
        var row = vm.Rows.Single(r => r.ControlKind == TrayRowControlKind.Toggle);

        Assert.Equal(expectedOn, row.ToggleIsOn);
        Assert.False(row.ActionEnabled);
    }

    [Fact]
    public void PromptFlowReadsTheCatalogInUseForEachPromptAndNotice()
    {
        static AppStrings Catalog(string tag) => AppStrings.FromCatalogTable(new Dictionary<string, string>(StringComparer.Ordinal)
        {
            ["prompt.button.deny"] = $"{tag}-deny",
            ["prompt.abandon.cancelled"] = $"{tag}-cancelled",
        });
        var current = Catalog("one");
        var flow = new OperatorPromptFlow(platform: DoctorFindingPlatform.Windows, stringsProvider: () => current);
        var request = MakeWindowsDesktopRequest();

        var first = Assert.Single(flow.Present(request));
        Assert.Equal("one-deny", first.Content?.Buttons[0]);

        current = Catalog("two");
        var dismissed = flow.Dismissed(request.Id, OperatorAbandonCause.Cancelled);
        Assert.Contains(dismissed, e => e.Kind == PromptUIEffectKind.Notice && e.Notice == "two-cancelled");
        flow.AlertReturned(request.Id, new PromptReturn(PromptPress.Abandoned));

        var second = Assert.Single(flow.Present(request));
        Assert.Equal("two-deny", second.Content?.Buttons[0]);
    }
}
