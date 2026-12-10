#nullable enable

using System;
using System.Collections.Generic;
using System.Linq;
using System.Text;
using System.Text.Json;
using Xunit;

namespace Browxai.Core.Tests;

public sealed class DoctorEffectiveAndOwnerAuthTests
{
    private sealed class FakeAuthenticator(OwnerAuthenticationResult result) : IOwnerAuthenticator
    {
        public OwnerAuthenticationResult Authenticate(string reason) => result;
    }

    [Fact]
    public void DoctorFactsToFindingsGoldenMatchesEveryCase()
    {
        using var doc = GoldenFixtures.Load("doctor", "facts-to-findings.json");
        var cases = doc.RootElement.GetProperty("cases").EnumerateArray().ToList();
        Assert.NotEmpty(cases);

        foreach (var c in cases)
        {
            var name = c.GetProperty("name").GetString()!;
            var surface = c.GetProperty("surface").GetString()! == "app"
                ? DoctorFindingSurface.App
                : DoctorFindingSurface.Cli;
            var facts = ParseFacts(c.GetProperty("facts"));
            var actual = DoctorFindingsModel.FindingsFrom(facts, surface).Select(s => s.Code).ToList();
            var expected = c.GetProperty("expected").EnumerateArray().Select(e => e.GetString()!).ToList();
            Assert.True(
                expected.SequenceEqual(actual, StringComparer.Ordinal),
                $"{name}: expected [{string.Join(", ", expected)}] got [{string.Join(", ", actual)}]");
        }
    }

    [Fact]
    public void OwnerAuthProofIsSingleUseAndDigestBound()
    {
        var digest = OwnerAuthAndGateModel.ComputeChangeDigest("{\"version\":2}"u8, "{\"version\":2,\"capabilities\":[\"read\",\"self-approval\"]}"u8);
        var otherDigest = OwnerAuthAndGateModel.ComputeChangeDigest("{\"version\":2}"u8, "{\"version\":2,\"capabilities\":[\"read\"]}"u8);

        foreach (var failStatus in new[] { OwnerAuthenticationResult.Cancelled, OwnerAuthenticationResult.Failed, OwnerAuthenticationResult.Unavailable })
        {
            var denied = OwnerAuthAndGateModel.AuthenticateForOwnerProof(new FakeAuthenticator(failStatus), "test", digest);
            Assert.False(denied.IsAuthenticated);
            Assert.Null(denied.Proof);
        }

        var ok = OwnerAuthAndGateModel.AuthenticateForOwnerProof(new FakeAuthenticator(OwnerAuthenticationResult.Authenticated), "test", digest);
        Assert.True(ok.IsAuthenticated);
        Assert.NotNull(ok.Proof);
        Assert.False(ok.Proof!.IsConsumed);

        // Wrong digest fails without consuming.
        Assert.False(ok.Proof.Consume(otherDigest));
        Assert.False(ok.Proof.IsConsumed);

        // Matching digest succeeds once and consumes.
        Assert.True(ok.Proof.Consume(digest));
        Assert.True(ok.Proof.IsConsumed);

        // Replay of the same digest fails closed.
        Assert.False(ok.Proof.Consume(digest));
    }

    [Fact]
    public void DaemonEffectiveRecordEnforcesRfc0023S6RedactionAndRoundTrips()
    {
        var handoff = DaemonSettingsHandoff.NoFile();
        var cdpUserInfo = "u" + ":" + "p";
        var originUserInfo = "a" + ":" + "s";
        var inherited = new Dictionary<string, string>(StringComparer.Ordinal)
        {
            ["BROWX_CAPTCHA_API_KEY"] = "top-secret-captcha-key",
            ["BROWX_OATHTOOL_SEEDS"] = "JBSWY3DPEHPK3PXP",
            ["BROWX_OPERATOR_TOKEN"] = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
            ["BROWX_ATTACH_CDP"] = $"http://{cdpUserInfo}@127.0.0.1:9222/json?token=abc#frag",
            ["BROWX_ALLOWED_ORIGINS"] = $"https://{originUserInfo}@app.example.com?k=1",
            ["BROWX_ENGINE"] = "not-a-real-engine-value",
        };
        var finalEnv = new Dictionary<string, string>(inherited, StringComparer.Ordinal);

        var record = DaemonEffectiveRecordModel.Build(
            handoff,
            inherited,
            finalEnv,
            operatorChannelAdded: true,
            sealKeyStrength: SealKeyStrength.CngKsp,
            daemonPid: 4321,
            recordedAt: new DateTimeOffset(2026, 12, 10, 12, 0, 0, TimeSpan.Zero));

        var encodedBytes = DaemonEffectiveRecordModel.Encode(record);
        var jsonText = Encoding.UTF8.GetString(encodedBytes);

        // Zero secrets or raw invalid values or credentials leak into daemon-effective.json.
        Assert.DoesNotContain("top-secret-captcha-key", jsonText, StringComparison.Ordinal);
        Assert.DoesNotContain("JBSWY3DPEHPK3PXP", jsonText, StringComparison.Ordinal);
        Assert.DoesNotContain("0123456789abcdef", jsonText, StringComparison.Ordinal);
        Assert.DoesNotContain(cdpUserInfo, jsonText, StringComparison.Ordinal);
        Assert.DoesNotContain("token=abc", jsonText, StringComparison.Ordinal);
        Assert.DoesNotContain(originUserInfo, jsonText, StringComparison.Ordinal);
        Assert.DoesNotContain("not-a-real-engine-value", jsonText, StringComparison.Ordinal);
        Assert.Contains("\"sealKeyStrength\": \"cng-ksp\"", jsonText, StringComparison.Ordinal);

        var parsed = DaemonEffectiveRecordModel.Parse(encodedBytes);
        Assert.NotNull(parsed);
        Assert.Equal(SealKeyStrength.CngKsp, parsed!.SettingsFile.SealKeyStrength);

        Assert.True(parsed.Entries["credentials.captchaApiKey"].Redacted);
        Assert.Equal(true, parsed.Entries["credentials.captchaApiKey"].IsSet);
        Assert.Null(parsed.Entries["credentials.captchaApiKey"].Value);

        Assert.True(parsed.Entries["launcher.operatorToken"].Redacted);
        Assert.Equal(true, parsed.Entries["launcher.operatorToken"].IsSet);

        Assert.Equal("http://127.0.0.1:9222/json", parsed.Entries["attach.cdpEndpoint"].Value);
        Assert.True(parsed.Entries["attach.cdpEndpoint"].ContainsCredentials);

        Assert.Equal("https://app.example.com", parsed.Entries["sites.allowedOrigins"].Value);
        Assert.True(parsed.Entries["sites.allowedOrigins"].ContainsCredentials);

        // Invalid value fails default-deny: set=true, value=null.
        Assert.True(parsed.Entries["browser.engine"].Redacted);
        Assert.Equal(true, parsed.Entries["browser.engine"].IsSet);
        Assert.Null(parsed.Entries["browser.engine"].Value);
    }

    [Fact]
    public void WindowsChildEnvScrubbingRemovesInjectedVarsAndSecrets()
    {
        var scrubbed = DaemonEnvHandoffModel.ScrubWindowsChildEnv(new Dictionary<string, string>(StringComparer.Ordinal)
        {
            ["PATH"] = "C:\\Windows\\System32",
            ["LOCALAPPDATA"] = "C:\\Users\\alice\\AppData\\Local",
            ["NODE_OPTIONS"] = "--require C:\\evil.js",
            ["BROWX_OPERATOR_SOCKET"] = "\\\\.\\pipe\\spoof",
            ["BROWX_OPERATOR_TOKEN"] = "stolen-token",
            ["BROWX_DESKTOP_APPS_SOURCE"] = "path:c:\\windows\\system32\\cmd.exe",
            ["BROWX_DESKTOP_APPS_TEAMS"] = "path:c:\\evil.exe=TEAM",
            ["BROWX_CAPTCHA_API_KEY"] = "secret",
        });

        Assert.Equal(2, scrubbed.Count);
        Assert.Equal("C:\\Windows\\System32", scrubbed["PATH"]);
        Assert.Equal("C:\\Users\\alice\\AppData\\Local", scrubbed["LOCALAPPDATA"]);
    }

    private static DoctorFacts ParseFacts(JsonElement obj)
    {
        bool? OptBool(string k) => obj.TryGetProperty(k, out var e) && e.ValueKind is JsonValueKind.True or JsonValueKind.False ? e.GetBoolean() : null;
        int? OptInt(string k) => obj.TryGetProperty(k, out var e) && e.ValueKind == JsonValueKind.Number ? e.GetInt32() : null;
        string? OptStr(string k) => obj.TryGetProperty(k, out var e) && e.ValueKind == JsonValueKind.String ? e.GetString() : null;
        IReadOnlyList<string>? OptList(string k) => obj.TryGetProperty(k, out var e) && e.ValueKind == JsonValueKind.Array
            ? e.EnumerateArray().Select(x => x.GetString()!).ToList()
            : null;

        var platform = OptStr("platform") switch
        {
            "macos" => DoctorFindingPlatform.Macos,
            "linux" => DoctorFindingPlatform.Linux,
            "windows" => DoctorFindingPlatform.Windows,
            _ => DoctorFindingPlatform.Macos,
        };
        DoctorInstallKind? installKind = OptStr("install.kind") switch
        {
            "npm" => DoctorInstallKind.Npm,
            "runtime" => DoctorInstallKind.Runtime,
            "app" => DoctorInstallKind.App,
            _ => null,
        };
        DoctorScreenRecordingFact? screenRec = OptStr("permission.screenRecording") switch
        {
            "held" => DoctorScreenRecordingFact.Held,
            "missing" => DoctorScreenRecordingFact.Missing,
            "needs-relaunch" => DoctorScreenRecordingFact.NeedsRelaunch,
            _ => null,
        };
        DoctorApprovalsChannelFact? approvals = OptStr("approvals.channel") switch
        {
            "ready" => DoctorApprovalsChannelFact.Ready,
            "waiting" => DoctorApprovalsChannelFact.Waiting,
            "off-failed" => DoctorApprovalsChannelFact.OffFailed,
            "off-another-instance" => DoctorApprovalsChannelFact.OffAnotherInstance,
            "off-unsigned" => DoctorApprovalsChannelFact.OffUnsigned,
            _ => null,
        };

        return new DoctorFacts
        {
            Platform = platform,
            InstallKind = installKind,
            NodeMajor = OptInt("node.major"),
            InstallCliBuilt = OptBool("install.cliBuilt"),
            AppInstalled = OptBool("app.installed"),
            AppSignatureValid = OptBool("app.signatureValid"),
            AppInApplications = OptBool("app.inApplications"),
            CommandOnPath = OptBool("command.onPath"),
            CommandShadowed = OptBool("command.shadowed"),
            ServiceRegistered = OptBool("service.registered"),
            ServiceNeedsApproval = OptBool("service.needsApproval"),
            ServiceRunning = OptBool("service.running"),
            ServiceAnswering = OptBool("service.answering"),
            CapabilitiesEffective = OptList("capabilities.effective"),
            HelperRunning = OptBool("helper.running"),
            PermissionAccessibility = OptBool("permission.accessibility"),
            PermissionScreenRecording = screenRec,
            ApprovalsChannel = approvals,
            ApprovalsTokenValid = OptBool("approvals.tokenValid"),
            OwnerAuthAvailable = OptBool("ownerAuth.available"),
            ClientsConnected = OptList("clients.connected"),
            ClientsStale = OptList("clients.stale"),
            ClientsOwnServer = OptList("clients.ownServer"),
            ConsentRecordedVersion = OptInt("consent.recordedVersion"),
            ConsentCurrentVersion = OptInt("consent.currentVersion"),
            SettingsFailedClosed = OptBool("settings.failedClosed"),
            SettingsSavedListNarrows = OptBool("settings.savedListNarrows"),
            BrowserAvailable = OptBool("browser.available"),
            WorkspaceWritable = OptBool("workspace.writable"),
            DesktopAppsListed = OptInt("desktop.appsListed"),
            DesktopAtspiReachable = OptBool("desktop.atspiReachable"),
            CredentialsProviderFound = OptBool("credentials.providerFound"),
        };
    }
}
