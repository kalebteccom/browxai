#nullable enable

using System;
using System.Collections.Generic;
using System.Linq;
using System.Text;
using System.Text.Json;
using Xunit;

namespace Browxai.Core.Tests;

public sealed class SettingsAndSealGoldenTests
{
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
    public void DaemonSettingsV1GoldenParserCasesMatch()
    {
        using var doc = GoldenFixtures.Load("app-settings", "daemon-settings.json");
        var cases = doc.RootElement.GetProperty("cases").EnumerateArray().ToList();
        Assert.NotEmpty(cases);
        foreach (var c in cases)
        {
            var name = c.GetProperty("name").GetString()!;
            var accepted = c.GetProperty("accepted").GetBoolean();
            var res = DaemonSettingsParser.Parse(CaseBytes(c));
            if (accepted)
            {
                Assert.True(res.IsSuccess, $"{name}: expected accepted, got {res.Error?.Code}:{res.Error?.Detail}");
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
    public void DaemonSettingsV2GoldenSealVectorsAndParserCasesMatch()
    {
        using var doc = GoldenFixtures.Load("app-settings", "daemon-settings-v2.json");
        var root = doc.RootElement;
        var key = Convert.FromBase64String(root.GetProperty("testKeyBase64").GetString()!);
        Assert.Equal(root.GetProperty("testKeyCheckValue").GetString(), DesktopSealModel.ComputeKeyCheckValue(key));

        foreach (var vec in root.GetProperty("sealVectors").EnumerateArray())
        {
            var name = vec.GetProperty("name").GetString()!;
            var gen = vec.GetProperty("generation").GetUInt64();
            var allow = ParseAllowArray(vec.GetProperty("desktopAlwaysAllow"));
            var ban = ParseBanArray(vec.GetProperty("desktopPermaban"));
            var desktopApp = vec.GetProperty("desktopApp").ValueKind == JsonValueKind.String
                ? vec.GetProperty("desktopApp").GetString()
                : null;
            var axTree = vec.GetProperty("axTreeApps").ValueKind == JsonValueKind.Array
                ? vec.GetProperty("axTreeApps").EnumerateArray().Select(e => e.GetString()!).ToList()
                : null;
            var settingsMap = ParseSettingsMap(vec.GetProperty("settings"));

            var canonical = DesktopSealModel.CanonicalDesktopListsPayloadString(
                gen, allow, ban, desktopApp, axTree, settingsMap);
            Assert.True(
                canonical == vec.GetProperty("canonical").GetString(),
                $"{name}: canonical mismatch\nExpected:\n{vec.GetProperty("canonical").GetString()}\nActual:\n{canonical}");

            var seal = DesktopSealModel.ComputeDesktopListsSeal(
                gen, allow, ban, key, desktopApp, axTree, settingsMap);
            Assert.Equal(vec.GetProperty("seal").GetString(), seal);
        }

        var parserCases = root.GetProperty("parserCases").EnumerateArray().ToList();
        Assert.Equal(46, parserCases.Count);
        foreach (var c in parserCases)
        {
            var name = c.GetProperty("name").GetString()!;
            var accepted = c.GetProperty("accepted").GetBoolean();
            var res = DaemonSettingsParser.Parse(CaseBytes(c));
            if (accepted)
            {
                Assert.True(res.IsSuccess, $"{name}: expected accepted, got {res.Error?.Code}:{res.Error?.Detail}");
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
    public void DaemonSettingsHandoffGoldenMatches()
    {
        using var doc = GoldenFixtures.Load("app-settings", "daemon-settings-handoff.json");
        var root = doc.RootElement;
        var key = Convert.FromBase64String(root.GetProperty("testKeyBase64").GetString()!);
        foreach (var c in root.GetProperty("cases").EnumerateArray())
        {
            AssertHandoffCase(c, key, includeSignerTeams: true);
        }
    }

    [Fact]
    public void SettingsV2HandoffGoldenParserAndHandoffCasesMatch()
    {
        using var doc = GoldenFixtures.Load("app-settings", "settings-v2-handoff.json");
        var root = doc.RootElement;
        var key = Convert.FromBase64String(root.GetProperty("testKeyBase64").GetString()!);

        var parserCases = root.GetProperty("parserCases").EnumerateArray().ToList();
        Assert.Equal(44, parserCases.Count);
        foreach (var c in parserCases)
        {
            var name = c.GetProperty("name").GetString()!;
            var accepted = c.GetProperty("accepted").GetBoolean();
            var res = DaemonSettingsParser.Parse(CaseBytes(c));
            if (accepted)
            {
                Assert.True(res.IsSuccess, $"{name}: expected accepted, got {res.Error?.Code}:{res.Error?.Detail}");
                Assert.Equal(c.GetProperty("expectedVersion").GetInt32(), res.Settings!.Version);
                var expectedDiags = c.GetProperty("expectedDiagnostics").EnumerateArray().ToList();
                Assert.Equal(expectedDiags.Count, res.Settings.SettingDiagnostics.Count);
                for (var i = 0; i < expectedDiags.Count; i++)
                {
                    Assert.Equal(expectedDiags[i].GetProperty("id").GetString(), res.Settings.SettingDiagnostics[i].Id);
                    Assert.Equal(expectedDiags[i].GetProperty("code").GetString(), res.Settings.SettingDiagnostics[i].Code);
                    var expectedAct = expectedDiags[i].GetProperty("action").GetString() == "ignored"
                        ? SettingDiagnosticAction.Ignored
                        : SettingDiagnosticAction.Strictest;
                    Assert.Equal(expectedAct, res.Settings.SettingDiagnostics[i].Action);
                }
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

        var handoffCases = root.GetProperty("handoffCases").EnumerateArray().ToList();
        Assert.Equal(16, handoffCases.Count);
        foreach (var c in handoffCases)
        {
            AssertHandoffCase(c, key, includeSignerTeams: true);
        }
    }

    [Fact]
    public void WindowsDefaultHandoffGoldensStripSignerTeamsPerRfc0028Q7()
    {
        using var v2Doc = GoldenFixtures.Load("app-settings", "settings-v2-handoff.json");
        var v2Root = v2Doc.RootElement;
        var v2Key = Convert.FromBase64String(v2Root.GetProperty("testKeyBase64").GetString()!);
        var v2Cases = v2Root.GetProperty("handoffCases").EnumerateArray().ToList();
        Assert.Equal(16, v2Cases.Count);
        foreach (var c in v2Cases)
        {
            AssertHandoffCase(c, v2Key, includeSignerTeams: false);
        }

        using var v1Doc = GoldenFixtures.Load("app-settings", "daemon-settings-handoff.json");
        var v1Root = v1Doc.RootElement;
        var v1Key = Convert.FromBase64String(v1Root.GetProperty("testKeyBase64").GetString()!);
        var v1Cases = v1Root.GetProperty("cases").EnumerateArray().ToList();
        Assert.NotEmpty(v1Cases);
        foreach (var c in v1Cases)
        {
            AssertHandoffCase(c, v1Key, includeSignerTeams: false);
        }
    }

    [Fact]
    public void SettingsGateGoldenAll108BytesGateCasesMatch()
    {
        using var doc = GoldenFixtures.Load("app-settings", "settings-gate.json");
        var cases = doc.RootElement.GetProperty("cases").EnumerateArray().ToList();
        Assert.True(cases.Count >= 100);

        foreach (var c in cases)
        {
            var name = c.GetProperty("name").GetString()!;
            var beforeEl = c.GetProperty("before");
            byte[]? beforeBytes = beforeEl.ValueKind == JsonValueKind.String
                ? Encoding.UTF8.GetBytes(beforeEl.GetString()!)
                : null;
            var afterBytes = Encoding.UTF8.GetBytes(c.GetProperty("after").GetString()!);

            var decision = OwnerAuthAndGateModel.EvaluateSettingsBytesGate(beforeBytes, afterBytes);
            var expectedGate = c.GetProperty("expectedGate").GetString()! switch
            {
                "none" => SettingGate.None,
                "sheet" => SettingGate.Sheet,
                "owner" => SettingGate.Owner,
                var g => throw new InvalidOperationException(g),
            };
            Assert.True(
                decision.Gate == expectedGate,
                $"{name}: expected gate {expectedGate}, got {decision.Gate} (invalid={decision.InvalidCode})");

            var expectedIds = c.GetProperty("expectedWideningIds").EnumerateArray().Select(e => e.GetString()!).ToList();
            Assert.Equal(expectedIds, decision.WideningChanges.Select(w => w.Id).ToList());
            Assert.Equal(c.GetProperty("expectedInvalid").GetBoolean(), decision.InvalidCode is not null);

            var expectedReasonEl = c.GetProperty("expectedReason");
            if (expectedReasonEl.ValueKind == JsonValueKind.String)
            {
                Assert.Equal(expectedReasonEl.GetString(), OwnerAuthAndGateModel.SettingsOwnerAuthenticationReason(decision));
            }
        }
    }

    private static void AssertHandoffCase(JsonElement c, byte[] testKey, bool includeSignerTeams)
    {
        var name = c.GetProperty("name").GetString()!;
        var fileEl = c.GetProperty("fileText");
        DaemonSettingsState state;
        if (fileEl.ValueKind == JsonValueKind.Null)
        {
            state = DaemonSettingsState.Absent;
        }
        else
        {
            var parsed = DaemonSettingsParser.Parse(fileEl.GetString()!);
            state = parsed.IsSuccess
                ? DaemonSettingsState.Valid(parsed.Settings!)
                : DaemonSettingsState.Invalid(parsed.Error!);
        }

        var kc = ParseKeyStoreRead(c.GetProperty("keychain"), testKey);
        var inherited = c.GetProperty("inheritedEnv")
            .EnumerateObject()
            .ToDictionary(p => p.Name, p => p.Value.GetString()!, StringComparer.Ordinal);

        var handoff = DaemonEnvHandoffModel.BuildHandoff(state, kc);
        var actualOutcome = handoff.Kind switch
        {
            DaemonSettingsHandoffKind.NoFile => "noFile",
            DaemonSettingsHandoffKind.Apply => "apply",
            DaemonSettingsHandoffKind.FailClosed => $"failClosed:{handoff.FailClosedCode}",
            _ => throw new InvalidOperationException(),
        };
        Assert.True(
            actualOutcome == c.GetProperty("expectedOutcome").GetString(),
            $"{name}: expected outcome {c.GetProperty("expectedOutcome").GetString()}, got {actualOutcome} ({handoff.FailClosedCode})");

        if (c.TryGetProperty("expectedSeal", out var sealEl) && sealEl.ValueKind == JsonValueKind.String)
        {
            var actualSeal = handoff.Seal!.Kind switch
            {
                DesktopSealVerificationKind.Verified => "verified",
                DesktopSealVerificationKind.NoAllowsToSeal => "noAllowsToSeal",
                DesktopSealVerificationKind.LegacyUnmigratedV1 => "legacyUnmigratedV1",
                DesktopSealVerificationKind.Failed => $"failed:{handoff.Seal.FailureReason!.Value.RawValue()}",
                _ => throw new InvalidOperationException(),
            };
            Assert.Equal(sealEl.GetString(), actualSeal);
        }

        // Shared golden fixtures exercise macOS signer-team handoff when includeSignerTeams=true;
        // Windows default (includeSignerTeams=false) strips BROWX_DESKTOP_APPS_TEAMS per RFC 0028 Q7.
        var actualEnv = DaemonEnvHandoffModel.ApplyHandoff(handoff, inherited, includeSignerTeams: includeSignerTeams);
        var expectedEnv = c.GetProperty("expectedEnv")
            .EnumerateObject()
            .ToDictionary(p => p.Name, p => p.Value.GetString()!, StringComparer.Ordinal);
        if (!includeSignerTeams)
        {
            expectedEnv.Remove(DaemonEnvHandoffModel.DesktopAppsTeamsEnvKey);
            Assert.False(actualEnv.ContainsKey(DaemonEnvHandoffModel.DesktopAppsTeamsEnvKey));
        }
        Assert.True(
            expectedEnv.Count == actualEnv.Count
            && expectedEnv.All(kv => actualEnv.TryGetValue(kv.Key, out var v) && v == kv.Value),
            $"{name}: env mismatch.\nExpected: {JsonSerializer.Serialize(expectedEnv)}\nActual:   {JsonSerializer.Serialize(actualEnv)}");

        if (c.TryGetProperty("expectedLogLines", out var logsEl) && logsEl.ValueKind == JsonValueKind.Array)
        {
            var expectedLogs = logsEl.EnumerateArray().Select(e => e.GetString()!).ToList();
            Assert.Equal(expectedLogs, DaemonEnvHandoffModel.HandoffLogLines(handoff));
        }
    }

    private static SealKeyStoreRead ParseKeyStoreRead(JsonElement kc, byte[] testKey)
    {
        var state = kc.GetProperty("state").GetString()!;
        return state switch
        {
            "missing" => SealKeyStoreRead.Missing,
            "locked" => SealKeyStoreRead.Locked,
            "unreadable" => SealKeyStoreRead.Unreadable(
                kc.TryGetProperty("reason", out var r) ? r.GetString()! : "unreadable"),
            "present" => SealKeyStoreRead.Present(new SealKeyStoreRecord(
                kc.TryGetProperty("keyBase64", out var kb) && kb.ValueKind == JsonValueKind.String
                    ? Convert.FromBase64String(kb.GetString()!)
                    : testKey,
                kc.GetProperty("generation").GetUInt64(),
                kc.TryGetProperty("lastGoodPermaban", out var bans)
                    ? bans.EnumerateArray().Select(e => e.GetString()!).ToList()
                    : [])),
            _ => throw new InvalidOperationException($"Unknown keychain state {state}"),
        };
    }

    private static List<DesktopAlwaysAllowEntry>? ParseAllowArray(JsonElement el)
    {
        if (el.ValueKind != JsonValueKind.Array) return null;
        return el.EnumerateArray().Select(e => new DesktopAlwaysAllowEntry(
            e.GetProperty("id").GetString()!,
            e.GetProperty("added").GetString()!,
            DesktopAllowViaExtensions.Parse(e.GetProperty("via").GetString()!)!.Value,
            e.TryGetProperty("teamId", out var t) && t.ValueKind == JsonValueKind.String ? t.GetString() : null))
            .ToList();
    }

    private static List<DesktopPermabanEntry>? ParseBanArray(JsonElement el)
    {
        if (el.ValueKind != JsonValueKind.Array) return null;
        return el.EnumerateArray().Select(e => new DesktopPermabanEntry(
            e.GetProperty("id").GetString()!,
            e.GetProperty("added").GetString()!))
            .ToList();
    }

    private static Dictionary<string, SettingValue>? ParseSettingsMap(JsonElement el)
    {
        if (el.ValueKind != JsonValueKind.Object) return null;
        var map = new Dictionary<string, SettingValue>(StringComparer.Ordinal);
        foreach (var prop in el.EnumerateObject())
        {
            var spec = SettingsRegistry.BySettingId(prop.Name)!;
            var res = SettingsValidators.ValidateJsonValue(spec.Validator!, prop.Value);
            Assert.True(res.IsValid, $"seal vector setting {prop.Name} failed validation: {res.ErrorCode}");
            map[prop.Name] = res.Value!;
        }
        return map;
    }
}
