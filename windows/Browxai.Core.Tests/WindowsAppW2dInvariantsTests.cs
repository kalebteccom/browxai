#nullable enable

using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Xml.Linq;
using Browxai.Core;
using Browxai.Platform.Windows;
using Xunit;

namespace Browxai.Core.Tests;

public sealed class WindowsAppW2dInvariantsTests
{
    private sealed class RecordingOwnerAuthBackend : IWindowsOwnerAuthBackend
    {
        public nint LastHelloHwnd { get; private set; }
        public nint LastCredHwnd { get; private set; }
        public WindowsHelloAvailability Availability { get; set; } = WindowsHelloAvailability.Available;
        public WindowsHelloVerificationResult HelloResult { get; set; } = WindowsHelloVerificationResult.Verified;
        public CredentialFallbackStatus CredResult { get; set; } = CredentialFallbackStatus.Verified;

        public WindowsHelloAvailability CheckHelloAvailability() => Availability;

        public WindowsHelloVerificationResult RequestHelloVerification(nint parentHwnd, string reason)
        {
            LastHelloHwnd = parentHwnd;
            return HelloResult;
        }

        public CredentialFallbackStatus PromptAndVerifyOsCredentials(nint parentHwnd, string reason)
        {
            LastCredHwnd = parentHwnd;
            return CredResult;
        }
    }

    private static string RepoRoot
    {
        get
        {
            var dir = new DirectoryInfo(AppContext.BaseDirectory);
            while (dir is not null)
            {
                if (Directory.Exists(Path.Combine(dir.FullName, "windows", "Browxai.App")))
                {
                    return dir.FullName;
                }
                dir = dir.Parent;
            }
            throw new DirectoryNotFoundException("Could not locate repository root containing windows/Browxai.App.");
        }
    }

    private static string AppDir => Path.Combine(RepoRoot, "windows", "Browxai.App");

    private static string ReadNormalizedText(string path) =>
        File.ReadAllText(path).Replace("\r\n", "\n", StringComparison.Ordinal).Replace('\r', '\n');

    private static string StripComments(string text, bool includeXmlComments = false) =>
        Regex.Replace(
            text.Replace("\r\n", "\n", StringComparison.Ordinal).Replace('\r', '\n'),
            includeXmlComments ? @"//[^\n]*|/\*[\s\S]*?\*/|<!--[\s\S]*?-->" : @"//[^\n]*|/\*[\s\S]*?\*/",
            string.Empty);

    private static IEnumerable<string> AppSourceFiles()
    {
        return Directory.EnumerateFiles(AppDir, "*.*", SearchOption.AllDirectories)
            .Where(path =>
            {
                var rel = Path.GetRelativePath(AppDir, path).Replace('\\', '/');
                if (rel.StartsWith("bin/", StringComparison.OrdinalIgnoreCase)
                    || rel.StartsWith("obj/", StringComparison.OrdinalIgnoreCase)
                    || rel.StartsWith("Strings/", StringComparison.OrdinalIgnoreCase))
                {
                    return false;
                }
                return path.EndsWith(".cs", StringComparison.OrdinalIgnoreCase)
                    || path.EndsWith(".xaml", StringComparison.OrdinalIgnoreCase);
            });
    }

    private static OperatorRequest MakeDesktopRequest(string id = "req_w2d_1", bool rememberable = true) =>
        new(
            Id: id,
            Session: "agent-w2d",
            Kind: OperatorPromptKind.Approval,
            Scope: "native_desktop_app",
            Tool: "open_session",
            Summary: "open editor",
            Prompt: "",
            Choices: [],
            Answers: [OperatorDecision.Approve, OperatorDecision.Deny],
            GrantScopes: ["session"],
            Truncated: false,
            OmittedChoices: 0,
            DaemonTimeoutMs: 90_000,
            App: @"path:C:\Tools\Editor\editor.exe",
            Category: "",
            Rememberable: rememberable,
            AxTree: false,
            BackgroundAx: false);

    // --- Item 3 & Item 8: 750 ms clickjacking guard, Deny default at t=0, close=Abandoned behavior ---

    [Fact]
    public void PromptModalControllerBlocksAllowFor750MsWhileKeepingDenyAndEscapeImmediate()
    {
        var tickMs = 10_000L;
        var req = MakeDesktopRequest();
        var facts = new DesktopAppFacts("Editor", DesktopAppSigner.Authenticode("Example Vendor", new string('a', 64)));
        var content = OperatorPromptModel.BuildPromptContent(req, facts, DoctorFindingPlatform.Windows);

        // 1. Initial focus is Deny (index 0); Allow and AlwaysAllow are blocked during 750 ms after activation.
        var ctrl = new PromptModalController(content, () => tickMs);
        Assert.Equal(0, ctrl.InitialFocusButtonIndex);
        Assert.False(ctrl.IsAlwaysAllowCheckedInitially);
        Assert.False(ctrl.IsAllowOrConfirmEnabledNow);

        ctrl.OnActivated();
        Assert.True(ctrl.IsButtonEnabledNow(0));  // Deny live at t = 0 ms
        Assert.False(ctrl.IsButtonEnabledNow(1)); // Allow blocked at t = 0 ms
        Assert.False(ctrl.IsAlwaysAllowEnabledNow);
        Assert.Null(ctrl.TryPressButton(1, rememberAlways: true));

        tickMs += 500;
        Assert.False(ctrl.IsButtonEnabledNow(1));
        Assert.Null(ctrl.TryPressButton(1));

        tickMs += 249; // t = 749 ms
        Assert.False(ctrl.IsButtonEnabledNow(1));
        Assert.Null(ctrl.TryPressButton(1));

        // Re-activating at t = 749 ms resets the full 750 ms window!
        ctrl.OnActivated();
        tickMs += 500;
        Assert.False(ctrl.IsButtonEnabledNow(1));
        Assert.Null(ctrl.TryPressButton(1));

        tickMs += 250; // 750 ms since second activation
        Assert.True(ctrl.IsButtonEnabledNow(1));
        Assert.True(ctrl.IsAlwaysAllowEnabledNow);
        var allowed = ctrl.TryPressButton(1, rememberAlways: true);
        Assert.NotNull(allowed);
        Assert.Equal(PromptPressKind.Button, allowed!.Press.Kind);
        Assert.Equal(1, allowed.Press.ButtonIndex);
        Assert.True(allowed.RememberAlways);

        // 2. Deny works immediately at t = 0 ms!
        var denyCtrl = new PromptModalController(content, () => tickMs);
        denyCtrl.OnActivated();
        var denied = denyCtrl.TryPressButton(0);
        Assert.NotNull(denied);
        var denyOutcome = OperatorPromptModel.EvaluateOutcome(req, content, denied!);
        Assert.Equal(OperatorDecision.Deny, denyOutcome.Answer!.Decision);

        // 3. Escape works immediately at t = 0 ms and evaluates to Deny!
        var escCtrl = new PromptModalController(content, () => tickMs);
        escCtrl.OnActivated();
        var escaped = escCtrl.TryPressEscape();
        Assert.NotNull(escaped);
        var escOutcome = OperatorPromptModel.EvaluateOutcome(req, content, escaped!);
        Assert.Equal(OperatorDecision.Deny, escOutcome.Answer!.Decision);

        // 4. Closing the window without pressing a button yields Abandoned -> refusal (Deny)!
        var closeCtrl = new PromptModalController(content, () => tickMs);
        closeCtrl.OnActivated();
        var abandoned = closeCtrl.OnWindowClosed();
        Assert.NotNull(abandoned);
        Assert.Equal(PromptPressKind.Abandoned, abandoned!.Press.Kind);
        var abandonOutcome = OperatorPromptModel.EvaluateOutcome(req, content, abandoned);
        Assert.Equal(OperatorDecision.Deny, abandonOutcome.Answer!.Decision);
    }

    [Fact]
    public void AwaitHumanPromptControllerBlocksSubmitFor750MsWhileKeepingCancelImmediate()
    {
        var tickMs = 50_000L;
        var inputReq = new OperatorRequest(
            Id: "req_human_1",
            Session: "agent-w2d",
            Kind: OperatorPromptKind.Input,
            Scope: "",
            Tool: "",
            Summary: "",
            Prompt: "Enter code",
            Choices: [],
            Answers: [OperatorDecision.Done, OperatorDecision.Abort],
            GrantScopes: [],
            Truncated: false,
            OmittedChoices: 0,
            DaemonTimeoutMs: 60_000,
            Secret: true);
        var content = OperatorPromptModel.BuildPromptContent(inputReq, platform: DoctorFindingPlatform.Windows);
        var ctrl = new PromptModalController(content, () => tickMs);
        ctrl.OnActivated();

        // Button 0 is OK (SubmitText) -> blocked for 750 ms; Button 1 is Cancel (Abort) -> enabled at t = 0 ms!
        Assert.False(ctrl.IsButtonEnabledNow(0));
        Assert.True(ctrl.IsButtonEnabledNow(1));
        Assert.Null(ctrl.TryPressButton(0, text: "secret-code"));

        tickMs += PromptActivationGuard.ActivationGuardMs;
        Assert.True(ctrl.IsButtonEnabledNow(0));
        var submitted = ctrl.TryPressButton(0, text: "secret-code");
        Assert.NotNull(submitted);
        Assert.Equal("secret-code", submitted!.Text);

        // Closing without submitting yields Abandoned -> Abort.
        var closeCtrl = new PromptModalController(content, () => tickMs);
        closeCtrl.OnActivated();
        var abandoned = closeCtrl.OnWindowClosed();
        Assert.NotNull(abandoned);
        var outcome = OperatorPromptModel.EvaluateOutcome(inputReq, content, abandoned!);
        Assert.Equal(OperatorDecision.Abort, outcome.Answer!.Decision);
    }

    // --- Item 2 & Delta Items 3, 4: Cache-only whole-chain revocation, untrusted-root precedence, & Revoked ---

    [Fact]
    public void ColdCacheRevocationAndUncheckedCatalogMapHonestlyAndNeverRemember()
    {
        Assert.Equal(
            AuthenticodeTrustOutcome.Verified,
            WindowsAuthenticodeVerifier.ClassifyTrustStatus(WindowsAuthenticodeVerifier.ErrorSuccess));
        Assert.Equal(
            AuthenticodeTrustOutcome.Revoked,
            WindowsAuthenticodeVerifier.ClassifyTrustStatus(WindowsAuthenticodeVerifier.CertERevoked));
        Assert.Equal(
            AuthenticodeTrustOutcome.Revoked,
            WindowsAuthenticodeVerifier.ClassifyTrustStatus(
                WindowsAuthenticodeVerifier.CertERevocationFailure,
                chainErrorStatus: WindowsAuthenticodeVerifier.CertTrustIsRevoked));
        Assert.Equal(
            AuthenticodeTrustOutcome.RevocationCheckIncomplete,
            WindowsAuthenticodeVerifier.ClassifyTrustStatus(WindowsAuthenticodeVerifier.CertERevocationFailure));
        Assert.Equal(
            AuthenticodeTrustOutcome.RevocationCheckIncomplete,
            WindowsAuthenticodeVerifier.ClassifyTrustStatus(
                WindowsAuthenticodeVerifier.CertERevocationFailure,
                chainErrorStatus: WindowsAuthenticodeVerifier.CertTrustRevocationStatusUnknown
                    | WindowsAuthenticodeVerifier.CertTrustIsOfflineRevocation));
        Assert.Equal(
            AuthenticodeTrustOutcome.RevocationCheckIncomplete,
            WindowsAuthenticodeVerifier.ClassifyTrustStatus(WindowsAuthenticodeVerifier.CryptENoRevocationCheck));
        Assert.Equal(
            AuthenticodeTrustOutcome.RevocationCheckIncomplete,
            WindowsAuthenticodeVerifier.ClassifyTrustStatus(WindowsAuthenticodeVerifier.CryptERevocationOffline));

        // Delta item 3: Untrusted-root, expired, or partial-chain errors ALWAYS take precedence over revocation errors!
        Assert.Equal(
            AuthenticodeTrustOutcome.UnsignedOrInvalid,
            WindowsAuthenticodeVerifier.ClassifyTrustStatus(
                WindowsAuthenticodeVerifier.CertERevocationFailure,
                chainErrorStatus: WindowsAuthenticodeVerifier.CertTrustIsUntrustedRoot
                    | WindowsAuthenticodeVerifier.CertTrustRevocationStatusUnknown));
        Assert.Equal(
            AuthenticodeTrustOutcome.UnsignedOrInvalid,
            WindowsAuthenticodeVerifier.ClassifyTrustStatus(
                WindowsAuthenticodeVerifier.CryptERevocationOffline,
                chainErrorStatus: WindowsAuthenticodeVerifier.CertTrustIsNotTimeValid
                    | WindowsAuthenticodeVerifier.CertTrustIsOfflineRevocation));
        Assert.Equal(
            AuthenticodeTrustOutcome.UnsignedOrInvalid,
            WindowsAuthenticodeVerifier.ClassifyTrustStatus(
                WindowsAuthenticodeVerifier.CryptENoRevocationCheck,
                chainErrorStatus: WindowsAuthenticodeVerifier.CertTrustIsPartialChain));
        Assert.Equal(
            AuthenticodeTrustOutcome.UnsignedOrInvalid,
            WindowsAuthenticodeVerifier.ClassifyTrustStatus(WindowsAuthenticodeVerifier.TrustEBadDigest));

        Assert.Equal(
            AuthenticodeTrustOutcome.SignatureNotChecked,
            WindowsAuthenticodeVerifier.ClassifyTrustStatus(WindowsAuthenticodeVerifier.TrustENoSignature, catalogResolutionFailed: true));
        Assert.Equal(
            AuthenticodeTrustOutcome.UnsignedOrInvalid,
            WindowsAuthenticodeVerifier.ClassifyTrustStatus(WindowsAuthenticodeVerifier.TrustENoSignature, catalogResolutionFailed: false));

        // Revoked, RevocationCheckIncomplete, and SignatureNotChecked are NEVER rememberable and NEVER render "Signed by ...".
        Assert.False(DesktopAppSigner.Revoked.IsRememberable);
        Assert.False(DesktopAppSigner.RevocationIncomplete.IsRememberable);
        Assert.False(DesktopAppSigner.SignatureNotChecked.IsRememberable);

        var enRevokedLine = OperatorPromptModel.FormatSignerLine(
            DesktopAppSigner.Revoked,
            DoctorFindingPlatform.Windows,
            AppStrings.EnglishFallback);
        Assert.Equal("This app's signature was revoked.", enRevokedLine);
        Assert.DoesNotContain("Signed by", enRevokedLine, StringComparison.OrdinalIgnoreCase);

        var enRevLine = OperatorPromptModel.FormatSignerLine(
            DesktopAppSigner.RevocationIncomplete,
            DoctorFindingPlatform.Windows,
            AppStrings.EnglishFallback);
        Assert.Equal("Signature could not be fully checked", enRevLine);
        Assert.DoesNotContain("Signed by", enRevLine, StringComparison.OrdinalIgnoreCase);

        var enNotChecked = OperatorPromptModel.FormatSignerLine(
            DesktopAppSigner.SignatureNotChecked,
            DoctorFindingPlatform.Windows,
            AppStrings.EnglishFallback);
        Assert.Equal("Signature not checked", enNotChecked);

        // Verify Spanish localized strings from generated .resw.
        var esResw = ParseResw("es-ES");
        var esStrings = AppStrings.FromReswTable(esResw);
        Assert.Equal(
            "Se revocó la firma de esta app.",
            OperatorPromptModel.FormatSignerLine(DesktopAppSigner.Revoked, DoctorFindingPlatform.Windows, esStrings));
        Assert.Equal(
            "No se pudo comprobar la firma por completo",
            OperatorPromptModel.FormatSignerLine(DesktopAppSigner.RevocationIncomplete, DoctorFindingPlatform.Windows, esStrings));
        Assert.Equal(
            "Firma sin comprobar",
            OperatorPromptModel.FormatSignerLine(DesktopAppSigner.SignatureNotChecked, DoctorFindingPlatform.Windows, esStrings));
    }

    [Fact]
    public void AuthenticodeCatalogVerificationEnforcesSha256PlusWithoutSha1Fallback()
    {
        Assert.True(WindowsAuthenticodeVerifier.IsAcceptedCatalogHashAlgorithm("SHA256"));
        Assert.True(WindowsAuthenticodeVerifier.IsAcceptedCatalogHashAlgorithm("sha256"));
        Assert.True(WindowsAuthenticodeVerifier.IsAcceptedCatalogHashAlgorithm("SHA384"));
        Assert.True(WindowsAuthenticodeVerifier.IsAcceptedCatalogHashAlgorithm("SHA512"));

        Assert.False(WindowsAuthenticodeVerifier.IsAcceptedCatalogHashAlgorithm(null));
        Assert.False(WindowsAuthenticodeVerifier.IsAcceptedCatalogHashAlgorithm(""));
        Assert.False(WindowsAuthenticodeVerifier.IsAcceptedCatalogHashAlgorithm("   "));
        Assert.False(WindowsAuthenticodeVerifier.IsAcceptedCatalogHashAlgorithm("SHA1"));
        Assert.False(WindowsAuthenticodeVerifier.IsAcceptedCatalogHashAlgorithm("SHA-1"));
        Assert.False(WindowsAuthenticodeVerifier.IsAcceptedCatalogHashAlgorithm("MD5"));
        Assert.False(WindowsAuthenticodeVerifier.IsAcceptedCatalogHashAlgorithm("SHA224"));

        var verifierPath = Path.Combine(RepoRoot, "windows", "Browxai.Platform.Windows", "WindowsAuthenticodeVerifier.cs");
        var code = StripComments(ReadNormalizedText(verifierPath));
        Assert.Contains("CryptCATAdminAcquireContext2(", code, StringComparison.Ordinal);
        Assert.DoesNotContain("CryptCATAdminAcquireContext(", code, StringComparison.Ordinal);
        Assert.DoesNotContain("hashAlgorithm: null", code, StringComparison.Ordinal);
        Assert.Contains("hashAlgorithm: \"SHA256\"", code, StringComparison.Ordinal);
    }

    // --- Delta Item 2: Pure PE VS_VERSION_INFO parser bound to open handle ---

    [Fact]
    public void PeVersionInfoReaderExtractsFileDescriptionOrProductNameAndFailsClosedOnMalformedBytes()
    {
        static byte[] BuildBlock(string key, ushort type, byte[]? valueBytes, ushort? explicitValueLen, params byte[][] children)
        {
            using var ms = new MemoryStream();
            using var bw = new BinaryWriter(ms, System.Text.Encoding.Unicode, leaveOpen: true);
            bw.Write((ushort)0); // placeholder wLength
            bw.Write(explicitValueLen ?? (ushort)(valueBytes?.Length ?? 0));
            bw.Write(type);
            bw.Write(System.Text.Encoding.Unicode.GetBytes(key + "\0"));
            while ((ms.Length & 3) != 0) bw.Write((byte)0);
            if (valueBytes is { Length: > 0 })
            {
                bw.Write(valueBytes);
                while ((ms.Length & 3) != 0) bw.Write((byte)0);
            }
            foreach (var child in children)
            {
                bw.Write(child);
                while ((ms.Length & 3) != 0) bw.Write((byte)0);
            }
            var bytes = ms.ToArray();
            System.Buffers.Binary.BinaryPrimitives.WriteUInt16LittleEndian(bytes.AsSpan(0, 2), (ushort)bytes.Length);
            return bytes;
        }

        static byte[] BuildStringEntry(string key, string value)
        {
            var valBytes = System.Text.Encoding.Unicode.GetBytes(value + "\0");
            return BuildBlock(key, type: 1, valBytes, explicitValueLen: (ushort)(value.Length + 1));
        }

        var enTable = BuildBlock(
            "040904B0",
            type: 1,
            valueBytes: null,
            explicitValueLen: 0,
            BuildStringEntry("ProductName", "Example Suite"),
            BuildStringEntry("FileDescription", "Example Editor"));
        var frTable = BuildBlock(
            "040C04B0",
            type: 1,
            valueBytes: null,
            explicitValueLen: 0,
            BuildStringEntry("FileDescription", "Editeur Exemple"));
        var sfi = BuildBlock("StringFileInfo", type: 1, valueBytes: null, explicitValueLen: 0, frTable, enTable);
        var root = BuildBlock("VS_VERSION_INFO", type: 0, valueBytes: new byte[52], explicitValueLen: 52, sfi);

        // Prefers en-US (0409) FileDescription over non-English tables and over ProductName.
        Assert.Equal("Example Editor", PeVersionInfoReader.TryParseVersionInfoResource(root));

        // Falls back to ProductName when FileDescription is absent.
        var prodOnlyTable = BuildBlock(
            "040904B0",
            type: 1,
            valueBytes: null,
            explicitValueLen: 0,
            BuildStringEntry("ProductName", "Fallback Product"));
        var prodOnlyRoot = BuildBlock(
            "VS_VERSION_INFO",
            type: 0,
            valueBytes: new byte[52],
            explicitValueLen: 52,
            BuildBlock("StringFileInfo", type: 1, valueBytes: null, explicitValueLen: 0, prodOnlyTable));
        Assert.Equal("Fallback Product", PeVersionInfoReader.TryParseVersionInfoResource(prodOnlyRoot));

        // Malformed / truncated / non-PE inputs fail closed to null.
        Assert.Null(PeVersionInfoReader.TryParseVersionInfoResource(ReadOnlySpan<byte>.Empty));
        Assert.Null(PeVersionInfoReader.TryParseVersionInfoResource(new byte[] { 0xFF, 0xFF, 0x00, 0x00, 0x01, 0x00 }));
        using var notPe = new MemoryStream("not-a-pe-binary"u8.ToArray());
        Assert.Null(PeVersionInfoReader.TryReadDisplayName(notPe));
    }

    // --- Item 6: 5-second resolver timeout/fault fail-closed & StopDaemon/ConnectionClosed lease release ---

    [Fact]
    public async Task FactsResolverTimeoutAndFaultFailClosedToDenyAndReleaseCooldownLease()
    {
        var req = MakeDesktopRequest("req_timeout_1");
        var flow = new OperatorPromptFlow(platform: DoctorFindingPlatform.Windows, asyncDesktopFacts: true);
        var presentEffects = flow.Present(req);
        Assert.Contains(presentEffects, e => e.Kind == PromptUIEffectKind.ResolveAppFacts);
        Assert.True(flow.Cooldown.IsPending);

        // 1. Slow resolver exceeds timeout -> fails closed to Deny and releases cooldown lease!
        var timeoutEffects = await PromptFactsResolutionCoordinator.ResolveWithTimeoutAsync(
            flow,
            req.Id,
            req.App,
            async (_, ct) =>
            {
                await Task.Delay(TimeSpan.FromSeconds(5), ct);
                return DesktopAppFacts.Empty;
            },
            timeout: TimeSpan.FromMilliseconds(40));

        Assert.Contains(timeoutEffects, e => e.Kind == PromptUIEffectKind.Answer && e.Answer!.Decision == OperatorDecision.Deny);
        Assert.DoesNotContain(timeoutEffects, e => e.Kind == PromptUIEffectKind.Show);
        Assert.Equal(PromptFlowPhaseKind.Idle, flow.Phase);
        Assert.False(flow.Cooldown.IsPending);

        // 2. Throwing resolver fails closed to Deny and releases cooldown lease!
        var req2 = MakeDesktopRequest("req_throw_2");
        flow.Present(req2);
        Assert.True(flow.Cooldown.IsPending);
        var throwEffects = await PromptFactsResolutionCoordinator.ResolveWithTimeoutAsync(
            flow,
            req2.Id,
            req2.App,
            (_, _) => throw new IOException("simulated disk failure"),
            timeout: TimeSpan.FromSeconds(5));

        Assert.Contains(throwEffects, e => e.Kind == PromptUIEffectKind.Answer && e.Answer!.Decision == OperatorDecision.Deny);
        Assert.Equal(PromptFlowPhaseKind.Idle, flow.Phase);
        Assert.False(flow.Cooldown.IsPending);

        // 3. Disconnect / StopDaemon dismisses active prompt cleanly and releases cooldown lease!
        var req3 = MakeDesktopRequest("req_disc_3");
        flow.Present(req3);
        Assert.Equal(req3.Id, flow.ActiveRequestId);
        Assert.True(flow.Cooldown.IsPending);

        var discEffects = PromptFactsResolutionCoordinator.DismissActiveOnDisconnect(flow);
        Assert.Contains(discEffects, e => e.Kind == PromptUIEffectKind.CancelAppFacts);
        Assert.Null(flow.ActiveRequestId);
        Assert.Equal(PromptFlowPhaseKind.Idle, flow.Phase);
        Assert.False(flow.Cooldown.IsPending);
    }

    // --- Item 7: NOTIFYICON_VERSION_4 callback payload validation ---

    [Fact]
    public void TrayCallbackValidatorEnforcesRegisteredUidAndKnownEvents()
    {
        const ushort registeredUid = 1;
        var validLeft = TrayCallbackValidator.PackVersion4LParam(registeredUid, (ushort)TrayCallbackValidator.NinSelect);
        Assert.True(TrayCallbackValidator.TryExtractNotifyIconEvent(0, validLeft, registeredUid, out var leftEvt));
        Assert.True(TrayCallbackValidator.IsLeftClickEvent(leftEvt));

        var validRight = TrayCallbackValidator.PackVersion4LParam(registeredUid, (ushort)TrayCallbackValidator.WmContextMenu);
        Assert.True(TrayCallbackValidator.TryExtractNotifyIconEvent(0, validRight, registeredUid, out var rightEvt));
        Assert.True(TrayCallbackValidator.IsContextMenuEvent(rightEvt));

        // Mismatched HIWORD(lParam) icon ID MUST be rejected!
        var wrongUid = TrayCallbackValidator.PackVersion4LParam(2, (ushort)TrayCallbackValidator.WmLButtonUp);
        Assert.False(TrayCallbackValidator.TryExtractNotifyIconEvent(0, wrongUid, registeredUid, out _));

        var zeroUid = TrayCallbackValidator.PackVersion4LParam(0, (ushort)TrayCallbackValidator.WmLButtonUp);
        Assert.False(TrayCallbackValidator.TryExtractNotifyIconEvent(0, zeroUid, registeredUid, out _));

        // Unknown event code MUST be rejected!
        var unknownEvt = TrayCallbackValidator.PackVersion4LParam(registeredUid, 0x0999);
        Assert.False(TrayCallbackValidator.TryExtractNotifyIconEvent(0, unknownEvt, registeredUid, out _));
    }

    // --- Item 8: Non-zero parentHwnd forwarded to WindowsOwnerAuthenticator ---

    [Fact]
    public void WindowsOwnerAuthenticatorForwardsNonZeroParentHwndToHelloAndCredUi()
    {
        var expectedHwnd = (nint)0x00123456;
        var digest = new string('b', 64);

        var helloBackend = new RecordingOwnerAuthBackend { Availability = WindowsHelloAvailability.Available };
        var helloAuth = new WindowsOwnerAuthenticator(backend: helloBackend);
        var helloProof = helloAuth.AuthenticateForOwnerProof(expectedHwnd, "let AI open Editor", digest);
        Assert.True(helloProof.IsAuthenticated);
        Assert.Equal(expectedHwnd, helloBackend.LastHelloHwnd);
        Assert.NotEqual(IntPtr.Zero, helloBackend.LastHelloHwnd);

        var credBackend = new RecordingOwnerAuthBackend { Availability = WindowsHelloAvailability.DeviceNotPresent };
        var credAuth = new WindowsOwnerAuthenticator(backend: credBackend);
        var credProof = credAuth.AuthenticateForOwnerProof(expectedHwnd, "let AI open Editor", digest);
        Assert.True(credProof.IsAuthenticated);
        Assert.Equal(expectedHwnd, credBackend.LastCredHwnd);
        Assert.NotEqual(IntPtr.Zero, credBackend.LastCredHwnd);
    }

    // --- S3: Passive Windows toast XML invariants ---

    [Fact]
    public void PassiveToastXmlBuilderEmitsZeroActionsAndSanitizesUntrustedPayloads()
    {
        var malicious = new PassiveToastNotice(
            Title: "\u202EBrowxai <script>\u001b[31m\r\nAlert",
            Body: "Opened \u2066\"Calc & Note\"\u0007\n<action content=\"Allow\"/>",
            ClickAction: ToastClickAction.FocusApp);

        var xml = PassiveToastXmlBuilder.BuildXml(malicious);

        Assert.True(PassiveToastXmlBuilder.ValidatePassiveToastXml(xml));
        Assert.DoesNotContain("<actions", xml, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("<action", xml, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("<input", xml, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("\u202E", xml, StringComparison.Ordinal);
        Assert.DoesNotContain("\u2066", xml, StringComparison.Ordinal);
        Assert.DoesNotContain("\u001b", xml, StringComparison.Ordinal);
        Assert.Contains($"launch=\"{PassiveToastXmlBuilder.LaunchFocusApp}\"", xml, StringComparison.Ordinal);

        var doc = XDocument.Parse(xml);
        Assert.Empty(doc.Descendants("actions"));
        Assert.Empty(doc.Descendants("action"));
        Assert.Empty(doc.Descendants("input"));

        Assert.Equal(ToastClickAction.FocusApp, PassiveToastXmlBuilder.ParseLaunchArgument(PassiveToastXmlBuilder.LaunchFocusApp));
        Assert.Equal(ToastClickAction.FocusApprovalWindow, PassiveToastXmlBuilder.ParseLaunchArgument(PassiveToastXmlBuilder.LaunchFocusApproval));
        Assert.Equal(ToastClickAction.None, PassiveToastXmlBuilder.ParseLaunchArgument(PassiveToastXmlBuilder.LaunchNone));
        Assert.Equal(ToastClickAction.None, PassiveToastXmlBuilder.ParseLaunchArgument("action=approve"));
        Assert.Equal(ToastClickAction.None, PassiveToastXmlBuilder.ParseLaunchArgument("action=allow"));
        Assert.Equal(ToastClickAction.None, PassiveToastXmlBuilder.ParseLaunchArgument(null));
    }

    [Fact]
    public void PassiveToastXmlValidatorRejectsActionButtonsAndDtd()
    {
        const string withAllowButton =
            "<toast launch=\"action=focus-approval\"><visual><binding template=\"ToastGeneric\"><text>Hi</text></binding></visual>" +
            "<actions><action content=\"Allow\" arguments=\"approve\"/></actions></toast>";
        Assert.False(PassiveToastXmlBuilder.ValidatePassiveToastXml(withAllowButton));

        const string withApproveLaunch =
            "<toast launch=\"action=approve\"><visual><binding template=\"ToastGeneric\"><text>Hi</text></binding></visual></toast>";
        Assert.False(PassiveToastXmlBuilder.ValidatePassiveToastXml(withApproveLaunch));

        const string withDtd =
            "<!DOCTYPE toast [<!ENTITY x \"y\">]><toast launch=\"action=none\"><visual><binding template=\"ToastGeneric\"><text>Hi</text></binding></visual></toast>";
        Assert.False(PassiveToastXmlBuilder.ValidatePassiveToastXml(withDtd));
    }

    // --- Item 5 (S11): Zero WebView2 usage and excluded runtime/native assets ---

    [Fact]
    public void BrowxaiAppExcludesWebView2RuntimeNativeAssetsAndHasZeroUsage()
    {
        var csprojPath = Path.Combine(AppDir, "Browxai.App.csproj");
        var csprojDoc = XDocument.Load(csprojPath);
        var webViewRefs = csprojDoc.Descendants("PackageReference")
            .Where(e => (e.Attribute("Include")?.Value ?? string.Empty).Contains("WebView2", StringComparison.OrdinalIgnoreCase))
            .ToList();

        // Only the explicit Microsoft.Web.WebView2 exclusion pin with ExcludeAssets="runtime;native" is allowed.
        foreach (var pkg in webViewRefs)
        {
            Assert.Equal("Microsoft.Web.WebView2", pkg.Attribute("Include")?.Value);
            var excluded = (pkg.Attribute("ExcludeAssets")?.Value ?? string.Empty)
                .Split(';', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
            Assert.Contains("runtime", excluded, StringComparer.OrdinalIgnoreCase);
            Assert.Contains("native", excluded, StringComparer.OrdinalIgnoreCase);
        }

        foreach (var file in AppSourceFiles())
        {
            var withoutComments = StripComments(File.ReadAllText(file), includeXmlComments: true);
            Assert.DoesNotContain("WebView2", withoutComments, StringComparison.OrdinalIgnoreCase);
            Assert.DoesNotContain("CoreWebView2", withoutComments, StringComparison.OrdinalIgnoreCase);
        }

        // If build output exists on disk (or when CI requires it via BROWX_REQUIRE_APP_BUILD_OUTPUT=1),
        // fail closed if Browxai.App.exe / Browxai.App.pri are missing or ANY WebView2 binary leaked!
        var binDir = Path.Combine(AppDir, "bin");
        var requireBuildOutput = string.Equals(
            Environment.GetEnvironmentVariable("BROWX_REQUIRE_APP_BUILD_OUTPUT"),
            "1",
            StringComparison.Ordinal);
        if (requireBuildOutput)
        {
            Assert.True(Directory.Exists(binDir), $"BROWX_REQUIRE_APP_BUILD_OUTPUT=1 requires {binDir} to exist.");
            Assert.NotEmpty(Directory.EnumerateFiles(binDir, "Browxai.App.exe", SearchOption.AllDirectories));
            Assert.NotEmpty(Directory.EnumerateFiles(binDir, "Browxai.App.pri", SearchOption.AllDirectories));
        }
        if (Directory.Exists(binDir))
        {
            var leaked = Directory.EnumerateFiles(binDir, "*WebView2*", SearchOption.AllDirectories).ToList();
            Assert.Empty(leaked);
        }
    }

    // --- Item 11: ZERO hardcoded English strings in any XAML attribute ---

    [Fact]
    public void BrowxaiAppXamlContainsZeroHardcodedDisplayLiterals()
    {
        var localizedAttributes = new HashSet<string>(StringComparer.Ordinal)
        {
            "Text",
            "Content",
            "Header",
            "Title",
            "PlaceholderText",
            "Name", // catches AutomationProperties.Name literals in XAML
        };

        foreach (var xamlFile in AppSourceFiles().Where(f => f.EndsWith(".xaml", StringComparison.OrdinalIgnoreCase)))
        {
            var doc = XDocument.Load(xamlFile);
            foreach (var elem in doc.Descendants())
            {
                foreach (var attr in elem.Attributes())
                {
                    // Skip x:Name (element identifier), x:Class, x:Key.
                    if (attr.Name.NamespaceName.Contains("schemas.microsoft.com/winfx/2006/xaml", StringComparison.Ordinal))
                    {
                        continue;
                    }
                    var localName = attr.Name.LocalName;
                    var isAutomationName = localName.Equals("AutomationProperties.Name", StringComparison.Ordinal)
                        || (localName.Equals("Name", StringComparison.Ordinal) && attr.Name.NamespaceName.Contains("Automation", StringComparison.Ordinal));
                    if (!localizedAttributes.Contains(localName) && !isAutomationName)
                    {
                        continue;
                    }
                    // Allow empty string or XAML markup extension ({Binding ...}, {StaticResource ...}, {ThemeResource ...}).
                    var val = attr.Value.Trim();
                    if (string.IsNullOrEmpty(val) || (val.StartsWith('{') && val.EndsWith('}')))
                    {
                        continue;
                    }
                    Assert.Fail($"Hardcoded XAML literal in {Path.GetFileName(xamlFile)}: <{elem.Name.LocalName} {attr.Name.LocalName}=\"{val}\" />");
                }
            }
        }
    }

    // --- Item 12 & Item 13: ThemeDictionaries (Light/Dark/HighContrast), brand Deny, 44px buttons, no dead backdrop ---

    [Fact]
    public void BrowxaiAppEnforcesThemeDictionariesHighContrastBrandDenyAndMin44Buttons()
    {
        var appXaml = XDocument.Load(Path.Combine(AppDir, "App.xaml"));
        var themeKeys = appXaml.Descendants()
            .Where(e => e.Name.LocalName == "ResourceDictionary")
            .Select(e => e.Attributes().FirstOrDefault(a => a.Name.LocalName == "Key")?.Value)
            .Where(k => !string.IsNullOrEmpty(k))
            .ToHashSet(StringComparer.Ordinal);
        Assert.Contains("Light", themeKeys);
        Assert.Contains("Dark", themeKeys);
        Assert.Contains("HighContrast", themeKeys);

        // Non-App XAML files must NEVER hardcode hex color literals (#RRGGBB).
        var hexColorRx = new Regex(@"#[0-9A-Fa-f]{6,8}\b", RegexOptions.CultureInvariant);
        foreach (var xamlFile in AppSourceFiles().Where(f =>
            f.EndsWith(".xaml", StringComparison.OrdinalIgnoreCase)
            && !Path.GetFileName(f).Equals("App.xaml", StringComparison.OrdinalIgnoreCase)))
        {
            var raw = ReadNormalizedText(xamlFile);
            Assert.False(hexColorRx.IsMatch(raw), $"Hardcoded hex color found in {Path.GetFileName(xamlFile)}. Use ThemeResource brushes from App.xaml.");

            var doc = XDocument.Load(xamlFile);
            // Every Button in XAML must declare MinHeight >= 44 (or use BrowxaiBrandButtonStyle which sets MinHeight=44).
            foreach (var btn in doc.Descendants().Where(e => e.Name.LocalName == "Button"))
            {
                var minHAttr = btn.Attribute("MinHeight")?.Value;
                var styleAttr = btn.Attribute("Style")?.Value ?? string.Empty;
                var ok = (double.TryParse(minHAttr, out var h) && h >= 44)
                    || styleAttr.Contains("BrowxaiBrandButtonStyle", StringComparison.Ordinal);
                Assert.True(ok, $"Button in {Path.GetFileName(xamlFile)} must enforce MinHeight >= 44.");
            }
            // Every ScrollViewer must be keyboard-focusable (IsTabStop="True").
            foreach (var sv in doc.Descendants().Where(e => e.Name.LocalName == "ScrollViewer"))
            {
                Assert.Equal("True", sv.Attribute("IsTabStop")?.Value);
            }
        }

        // Deny button uses BrowxaiBrandButtonStyle (NOT AccentButtonStyle).
        var approvalXaml = ReadNormalizedText(Path.Combine(AppDir, "Prompts", "ApprovalPromptWindow.xaml"));
        Assert.Contains("BrowxaiBrandButtonStyle", approvalXaml, StringComparison.Ordinal);
        Assert.DoesNotContain("AccentButtonStyle", approvalXaml, StringComparison.Ordinal);

        // No dead Acrylic/Mica backdrop call in TrayFlyoutWindow.xaml.cs.
        var flyoutCs = ReadNormalizedText(Path.Combine(AppDir, "Tray", "TrayFlyoutWindow.xaml.cs"));
        Assert.DoesNotContain("DesktopAcrylicBackdrop", flyoutCs, StringComparison.Ordinal);
        Assert.DoesNotContain("MicaBackdrop", flyoutCs, StringComparison.Ordinal);
    }

    // --- Item 1 & Item 10: No CryptQueryObject, no fire-and-forget `_ =` Task discards in HostCoordinator ---

    [Fact]
    public void NoCryptQueryObjectAndNoAsyncDiscardInHostCoordinator()
    {
        foreach (var file in AppSourceFiles().Where(f => f.EndsWith(".cs", StringComparison.OrdinalIgnoreCase)))
        {
            var code = StripComments(File.ReadAllText(file));
            Assert.DoesNotContain("CryptQueryObject", code, StringComparison.Ordinal);
            Assert.DoesNotContain("FileVersionInfo", code, StringComparison.Ordinal);
        }

        var coordCode = StripComments(File.ReadAllText(Path.Combine(AppDir, "Host", "HostCoordinator.cs")));
        Assert.DoesNotContain("_ = ", coordCode, StringComparison.Ordinal);
        Assert.Contains("alwaysAllowOfferEnabled: false", coordCode, StringComparison.Ordinal);
    }

    // --- S12: Zero elevation (asInvoker) and PerMonitorV2 DPI manifest ---

    [Fact]
    public void AppManifestDeclaresAsInvokerZeroElevationAndPerMonitorV2Dpi()
    {
        var manifestPath = Path.Combine(AppDir, "app.manifest");
        Assert.True(File.Exists(manifestPath), "app.manifest must exist.");

        var doc = XDocument.Load(manifestPath);
        var execLevel = doc.Descendants().SingleOrDefault(e => e.Name.LocalName == "requestedExecutionLevel");
        Assert.NotNull(execLevel);
        Assert.Equal("asInvoker", execLevel!.Attribute("level")?.Value);
        Assert.Equal("false", execLevel.Attribute("uiAccess")?.Value);

        var raw = ReadNormalizedText(manifestPath);
        Assert.DoesNotContain("requireAdministrator", raw, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("highestAvailable", raw, StringComparison.OrdinalIgnoreCase);

        var dpiAwareness = doc.Descendants().SingleOrDefault(e => e.Name.LocalName == "dpiAwareness");
        Assert.NotNull(dpiAwareness);
        Assert.Equal("PerMonitorV2", dpiAwareness!.Value.Trim());
    }

    // --- S2: 100% HostStringRenderer discipline (zero raw AppStrings.Render calls in Browxai.App) ---

    [Fact]
    public void BrowxaiAppNeverCallsAppStringsRenderDirectly()
    {
        var rawRenderCall = new Regex(@"\bAppStrings\.Render\s*\(", RegexOptions.CultureInvariant);
        foreach (var file in AppSourceFiles().Where(f => f.EndsWith(".cs", StringComparison.OrdinalIgnoreCase)))
        {
            var withoutComments = StripComments(File.ReadAllText(file));
            Assert.False(
                rawRenderCall.IsMatch(withoutComments),
                $"{Path.GetFileName(file)} must route parameterized string rendering through HostStringRenderer, never AppStrings.Render directly.");
        }
    }

    // --- S14 & S15: Zero global input hooks & non-truncating footer ---

    [Fact]
    public void TrayFlyoutEnforcesZeroMouseHookAndNonTruncatingFooter()
    {
        var flyoutXaml = ReadNormalizedText(Path.Combine(AppDir, "Tray", "TrayFlyoutWindow.xaml"));
        var flyoutCs = ReadNormalizedText(Path.Combine(AppDir, "Tray", "TrayFlyoutWindow.xaml.cs"));

        Assert.Contains("x:Name=\"FooterVersionText\"", flyoutXaml, StringComparison.Ordinal);
        Assert.Contains("TextTrimming=\"None\"", flyoutXaml, StringComparison.Ordinal);
        Assert.Contains("TextWrapping=\"Wrap\"", flyoutXaml, StringComparison.Ordinal);
        Assert.Contains("new(useMouseDismissHook: false)", flyoutCs, StringComparison.Ordinal);

        foreach (var file in AppSourceFiles())
        {
            var code = StripComments(File.ReadAllText(file), includeXmlComments: true);
            Assert.DoesNotContain("SetWindowsHookEx", code, StringComparison.Ordinal);
            Assert.DoesNotContain("WH_MOUSE_LL", code, StringComparison.Ordinal);
        }
    }

    // --- Item 4: Supply chain pinning, RestoreLockedMode, packages.lock.json, signatureValidationMode=require ---

    [Fact]
    public void BrowxaiAppPinsExactNuGetVersionsWithLockedModeAndRequiredSignatures()
    {
        var csprojPath = Path.Combine(AppDir, "Browxai.App.csproj");
        var doc = XDocument.Load(csprojPath);

        Assert.Equal("true", doc.Descendants("RestorePackagesWithLockFile").SingleOrDefault()?.Value);
        Assert.Equal("true", doc.Descendants("RestoreLockedMode").SingleOrDefault()?.Value);
        Assert.Equal("true", doc.Descendants("TreatWarningsAsErrors").SingleOrDefault()?.Value);
        Assert.Equal("true", doc.Descendants("UseWinUI").SingleOrDefault()?.Value);
        Assert.Equal("None", doc.Descendants("WindowsPackageType").SingleOrDefault()?.Value);

        var pkgRefs = doc.Descendants("PackageReference").ToList();
        Assert.NotEmpty(pkgRefs);
        var exactPinRegex = new Regex(@"^\[\d+\.\d+\.\d+(?:\.\d+)?\]$", RegexOptions.CultureInvariant);
        foreach (var pkg in pkgRefs)
        {
            var id = pkg.Attribute("Include")?.Value ?? "(missing)";
            var ver = pkg.Attribute("Version")?.Value ?? string.Empty;
            Assert.Matches(exactPinRegex, ver);
            Assert.DoesNotContain("*", ver, StringComparison.Ordinal);
            Assert.False(string.IsNullOrWhiteSpace(id));
        }

        var lockPath = Path.Combine(AppDir, "packages.lock.json");
        Assert.True(File.Exists(lockPath), "windows/Browxai.App/packages.lock.json must be checked in.");
        using var lockDoc = JsonDocument.Parse(File.ReadAllText(lockPath));
        Assert.Equal(1, lockDoc.RootElement.GetProperty("version").GetInt32());

        var nugetCfg = XDocument.Load(Path.Combine(RepoRoot, "windows", "nuget.config"));
        var sources = nugetCfg.Descendants("packageSources").Descendants("add")
            .Select(e => e.Attribute("value")?.Value)
            .ToList();
        Assert.Single(sources);
        Assert.Equal("https://api.nuget.org/v3/index.json", sources[0]);

        var sigMode = nugetCfg.Descendants("config").Descendants("add")
            .SingleOrDefault(e => string.Equals(e.Attribute("key")?.Value, "signatureValidationMode", StringComparison.OrdinalIgnoreCase))
            ?.Attribute("value")?.Value;
        Assert.Equal("require", sigMode);

        var repoSigner = nugetCfg.Descendants("trustedSigners").Descendants("repository")
            .SingleOrDefault(e => string.Equals(e.Attribute("name")?.Value, "nuget.org", StringComparison.OrdinalIgnoreCase));
        Assert.NotNull(repoSigner);
        Assert.Equal("https://api.nuget.org/v3/index.json", repoSigner!.Attribute("serviceIndex")?.Value);
        var trustedCerts = repoSigner.Descendants("certificate").ToList();
        Assert.True(trustedCerts.Count >= 3, "nuget.org trustedSigners must pin official repository certificate fingerprints.");
        Assert.All(trustedCerts, c =>
        {
            Assert.Equal("SHA256", c.Attribute("hashAlgorithm")?.Value);
            Assert.Equal("false", c.Attribute("allowUntrustedRoot")?.Value);
            Assert.Equal(64, (c.Attribute("fingerprint")?.Value ?? string.Empty).Length);
        });
    }

    // --- S18: Repository hygiene inside windows/Browxai.App/ ---

    [Fact]
    public void BrowxaiAppSatisfiesS18HygieneRules()
    {
        var filesToScan = AppSourceFiles()
            .Append(Path.Combine(AppDir, "Browxai.App.csproj"))
            .Append(Path.Combine(AppDir, "app.manifest"));

        var bannedPhrase = "rather " + "than";
        var bannedStorePub = "8wekyb3" + "d8bbwe";
        var bannedHomePrefix = "/" + "Users/";

        foreach (var file in filesToScan)
        {
            var text = ReadNormalizedText(file);
            Assert.DoesNotContain("\u2013", text, StringComparison.Ordinal);
            Assert.DoesNotContain("\u2014", text, StringComparison.Ordinal);
            Assert.DoesNotContain(bannedPhrase, text, StringComparison.OrdinalIgnoreCase);
            Assert.DoesNotContain(bannedStorePub, text, StringComparison.OrdinalIgnoreCase);
            Assert.DoesNotContain(bannedHomePrefix, text, StringComparison.Ordinal);
            Assert.DoesNotContain(".pfx", text, StringComparison.OrdinalIgnoreCase);
        }
    }

    private static IReadOnlyDictionary<string, string> ParseResw(string localeFolder)
    {
        var path = Path.Combine(AppDir, "Strings", localeFolder, "Resources.resw");
        var doc = XDocument.Load(path);
        var map = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var data in doc.Root!.Elements("data"))
        {
            var name = data.Attribute("name")?.Value;
            var value = data.Element("value")?.Value;
            if (!string.IsNullOrEmpty(name) && value is not null)
            {
                map[name] = value;
            }
        }
        return map;
    }
}
