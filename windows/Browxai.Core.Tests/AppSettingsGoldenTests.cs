#nullable enable

using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.Json;
using Xunit;

namespace Browxai.Core.Tests;

public sealed class AppSettingsGoldenTests
{
    [Fact]
    public void CapabilitiesGoldenMatchesCoreTable()
    {
        using var doc = GoldenFixtures.Load("app-settings", "capabilities.json");
        var root = doc.RootElement;
        var all = root.GetProperty("all").EnumerateArray().Select(e => e.GetString()!).ToList();
        var defaults = root.GetProperty("defaults").EnumerateArray().Select(e => e.GetString()!).ToList();
        var retired = root.GetProperty("retired").EnumerateArray().Select(e => e.GetString()!).ToList();
        var offered = root.GetProperty("offeredInPane").EnumerateArray().Select(e => e.GetString()!).ToList();
        var authToTurnOn = root.GetProperty("authenticateToTurnOn").EnumerateArray().Select(e => e.GetString()!).ToList();

        Assert.Equal(all, Capabilities.TierTable.Select(e => e.Name).ToList());
        Assert.Equal(defaults, Capabilities.Defaults.ToList());
        Assert.Equal(retired, Capabilities.Retired.ToList());
        Assert.Equal(offered, Capabilities.TierTable.Where(e => e.Tier.OfferedInPane()).Select(e => e.Name).ToList());
        Assert.Equal(authToTurnOn, Capabilities.TierTable.Where(e => e.Tier.TurningOnNeedsOwnerAuth()).Select(e => e.Name).ToList());
    }

    [Fact]
    public void BundleIdsGoldenMatchesCoreRules()
    {
        using var doc = GoldenFixtures.Load("app-settings", "bundle-ids.json");
        var root = doc.RootElement;
        var selfIds = root.GetProperty("self").EnumerateArray().Select(e => e.GetString()!).ToList();
        Assert.Equal(selfIds, DesktopIdentity.BrowxaiSelfBundleIds.ToList());
        foreach (var id in selfIds)
        {
            Assert.True(DesktopIdentity.IsBrowxaiSelf(id, DoctorFindingPlatform.Macos), id);
        }
        foreach (var id in root.GetProperty("valid").EnumerateArray().Select(e => e.GetString()!))
        {
            Assert.True(DesktopIdentity.IsValidBundleId(id), $"expected valid bundle id: {id}");
        }
        foreach (var id in root.GetProperty("invalid").EnumerateArray().Select(e => e.GetString()!))
        {
            Assert.False(DesktopIdentity.IsValidBundleId(id), $"expected invalid bundle id: {id}");
        }
    }

    [Fact]
    public void HighReachMacosAndWindowsGoldensMatchCoreTablesInExactOrder()
    {
        AssertHighReachGolden("high-reach-macos.json", DesktopHighReach.Macos);
        AssertHighReachGolden("high-reach-windows.json", DesktopHighReach.Windows);
    }

    private static void AssertHighReachGolden(string fixtureName, IReadOnlyList<HighReachCategoryRow> actual)
    {
        using var doc = GoldenFixtures.Load("app-settings", fixtureName);
        var props = doc.RootElement.EnumerateObject().ToList();
        Assert.Equal(props.Select(p => p.Name).ToList(), actual.Select(r => r.Category).ToList());
        for (var i = 0; i < props.Count; i++)
        {
            var expectedEntries = props[i].Value.EnumerateArray().Select(e => e.GetString()!).ToList();
            Assert.Equal(expectedEntries, actual[i].Entries.ToList());
        }
    }

    [Fact]
    public void DesktopPermabanSeedGoldenMatchesAllPlatforms()
    {
        using var doc = GoldenFixtures.Load("desktop-permabans", "seed.json");
        var root = doc.RootElement;
        var entries = root.GetProperty("entries");

        AssertSeedTable(entries.GetProperty("macos"), DesktopIdentity.BuiltInPermabanMacos);
        AssertSeedTable(entries.GetProperty("windows"), DesktopIdentity.BuiltInPermabanWindows);
        AssertSeedTable(entries.GetProperty("linux"), DesktopIdentity.BuiltInPermabanLinux);

        foreach (var item in root.GetProperty("refuses").EnumerateArray())
        {
            var platform = item.GetProperty("platform").GetString()! switch
            {
                "macos" => DoctorFindingPlatform.Macos,
                "windows" => DoctorFindingPlatform.Windows,
                "linux" => DoctorFindingPlatform.Linux,
                var p => throw new InvalidOperationException($"Unknown platform {p}"),
            };
            var identity = item.GetProperty("identity").GetString()!;
            var expectedCode = item.GetProperty("code").GetString()!;
            var match = DesktopIdentity.MatchBuiltInPermaban(identity, platform);
            Assert.NotNull(match);
            var actualCode = match!.IsSelf ? "desktop-app-self" : "desktop-app-permabanned";
            Assert.Equal(expectedCode, actualCode);
        }
    }

    private static void AssertSeedTable(JsonElement expectedArr, IReadOnlyList<BuiltInPermabanEntry> actual)
    {
        var expected = expectedArr.EnumerateArray().ToList();
        Assert.Equal(expected.Count, actual.Count);
        for (var i = 0; i < expected.Count; i++)
        {
            Assert.Equal(expected[i].GetProperty("key").GetString(), actual[i].Key);
            Assert.Equal(expected[i].GetProperty("family").GetBoolean(), actual[i].Family);
            Assert.Equal(expected[i].GetProperty("self").GetBoolean(), actual[i].IsSelf);
        }
    }

    [Fact]
    public void SettingsRegistryGoldenMatchesGeneratedCSharpAndAll36Validators()
    {
        using var doc = GoldenFixtures.Load("app-settings", "settings-registry.json");
        var root = doc.RootElement;
        var counts = root.GetProperty("counts");

        Assert.Equal(counts.GetProperty("total").GetInt32(), SettingsRegistry.Specs.Count);
        Assert.Equal(counts.GetProperty("settable").GetInt32(), SettingsRegistry.Specs.Count(s => s.Status == SettingStatus.Settable));
        Assert.Equal(counts.GetProperty("hardLine").GetInt32(), SettingsRegistry.Specs.Count(s => s.Status == SettingStatus.HardLine));
        Assert.Equal(counts.GetProperty("notApp").GetInt32(), SettingsRegistry.Specs.Count(s => s.Status == SettingStatus.NotApp));
        Assert.Equal(counts.GetProperty("notASetting").GetInt32(), SettingsRegistry.Specs.Count(s => s.Status == SettingStatus.NotASetting));
        Assert.Equal(counts.GetProperty("envVars").GetInt32(), SettingsRegistry.Specs.Count(s => s.Env is not null));
        Assert.Equal(counts.GetProperty("configKeys").GetInt32(), SettingsRegistry.Specs.Count(s => s.ConfigKey is not null));

        // Verify all gateTransitions.
        foreach (var tr in root.GetProperty("gateTransitions").EnumerateArray())
        {
            var label = tr.GetProperty("label").GetString()!;
            var id = tr.GetProperty("id").GetString()!;
            var spec = SettingsRegistry.BySettingId(id);
            Assert.NotNull(spec);
            var before = ToSettingValue(tr.GetProperty("before"), spec!.Type);
            var after = ToSettingValue(tr.GetProperty("after"), spec.Type);
            var eval = OwnerAuthAndGateModel.EvaluateSettingChange(spec, before, after);
            Assert.True(eval.Widens == tr.GetProperty("widens").GetBoolean(), $"{label}: widens mismatch");
            var expectedGate = tr.GetProperty("gate").GetString()! switch
            {
                "none" => SettingGate.None,
                "sheet" => SettingGate.Sheet,
                "owner" => SettingGate.Owner,
                var g => throw new InvalidOperationException(g),
            };
            Assert.True(eval.Gate == expectedGate, $"{label}: gate expected {expectedGate} got {eval.Gate}");
        }

        // Verify all 36 named validators' accepted and refused cases.
        var validatorsObj = root.GetProperty("validators");
        var validatorCount = 0;
        foreach (var prop in validatorsObj.EnumerateObject())
        {
            validatorCount++;
            var name = prop.Name;
            foreach (var acc in prop.Value.GetProperty("accepted").EnumerateArray())
            {
                var val = acc.GetProperty("value");
                var res = SettingsValidators.ValidateJsonValue(name, val);
                Assert.True(res.IsValid, $"validator {name} rejected accepted value {val}: {res.ErrorCode}");
                var expectedEnvEl = acc.GetProperty("env");
                var serialized = SettingsValidators.SerializeSettingValueForEnv(res.Value!);
                if (expectedEnvEl.ValueKind == JsonValueKind.Null)
                {
                    Assert.Equal("", serialized);
                }
                else
                {
                    Assert.Equal(expectedEnvEl.GetString(), serialized);
                }
            }
            foreach (var rej in prop.Value.GetProperty("refused").EnumerateArray())
            {
                var val = rej.GetProperty("value");
                var expectedCode = rej.GetProperty("code").GetString()!;
                var res = SettingsValidators.ValidateJsonValue(name, val);
                Assert.False(res.IsValid, $"validator {name} accepted refused value {val}");
                Assert.True(
                    res.ErrorCode == expectedCode,
                    $"validator {name} on {val}: expected {expectedCode} got {res.ErrorCode}");
            }
        }
        Assert.Equal(36, validatorCount);
    }

    private static SettingValue? ToSettingValue(JsonElement el, SettingType type)
    {
        if (el.ValueKind == JsonValueKind.Null) return null;
        return el.ValueKind switch
        {
            JsonValueKind.True or JsonValueKind.False => SettingValue.FromBool(el.GetBoolean()),
            JsonValueKind.Number => SettingValue.FromInt(el.GetInt32()),
            JsonValueKind.String => SettingValue.FromString(el.GetString()!),
            JsonValueKind.Array => SettingValue.FromStringList(el.EnumerateArray().Select(e => e.GetString()!).ToList()),
            JsonValueKind.Object when type == SettingType.Map => SettingValue.FromOriginMap(
                el.EnumerateObject().ToDictionary(
                    p => p.Name,
                    p => (IReadOnlyList<string>)p.Value.EnumerateArray().Select(e => e.GetString()!).ToList(),
                    StringComparer.Ordinal)),
            _ => throw new InvalidOperationException($"Unsupported JSON value in gateTransition: {el}"),
        };
    }
}
