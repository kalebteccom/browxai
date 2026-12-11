#nullable enable

using System;
using System.Text.Json;
using Xunit;

namespace Browxai.Core.Tests;

public sealed class DesktopIdentityGoldenTests
{
    [Fact]
    public void ValidWindowsIdentitiesMatchSharedGolden()
    {
        using var doc = GoldenFixtures.Load("desktop-identity", "cases.json");
        var root = doc.RootElement;
        var checkedCount = 0;

        foreach (var entry in root.GetProperty("valid").EnumerateArray())
        {
            if (!string.Equals(entry.GetProperty("platform").GetString(), "windows", StringComparison.Ordinal))
            {
                continue;
            }

            checkedCount++;
            var name = entry.GetProperty("name").GetString()!;
            var raw = entry.GetProperty("raw").GetString()!;
            var expectedForm = entry.GetProperty("form").GetString()! switch
            {
                "aumid" => WindowsDesktopIdentityForm.Aumid,
                "path" => WindowsDesktopIdentityForm.Path,
                var other => throw new InvalidOperationException($"Unexpected Windows identity form '{other}' in '{name}'."),
            };
            var expectedFormatted = entry.GetProperty("canonicalFormatted").GetString()!;
            var expectedComparisonKey = entry.GetProperty("comparisonKey").GetString()!;
            var expectedMatchKey = entry.GetProperty("matchKey").GetString()!;

            var parsed = OperatorChannelProtocol.TryParseWindowsDesktopIdentity(raw);
            Assert.NotNull(parsed);
            Assert.Equal(expectedForm, parsed!.Form);
            Assert.Equal(expectedFormatted, parsed.CanonicalFormatted);
            Assert.Equal(expectedComparisonKey, parsed.ComparisonKey);
            Assert.Equal(expectedMatchKey, parsed.MatchKey);
        }

        Assert.True(checkedCount > 0, "Expected at least one Windows entry in valid cases.");
    }

    [Fact]
    public void WindowsEquivalencePairsMatchSharedGolden()
    {
        using var doc = GoldenFixtures.Load("desktop-identity", "cases.json");
        var root = doc.RootElement;
        var checkedCount = 0;

        foreach (var entry in root.GetProperty("equivalence").EnumerateArray())
        {
            if (!string.Equals(entry.GetProperty("platform").GetString(), "windows", StringComparison.Ordinal))
            {
                continue;
            }

            checkedCount++;
            var name = entry.GetProperty("name").GetString()!;
            var a = entry.GetProperty("a").GetString()!;
            var b = entry.GetProperty("b").GetString()!;
            var expectedSame = entry.GetProperty("same").GetBoolean();

            var parsedA = OperatorChannelProtocol.TryParseWindowsDesktopIdentity(a);
            var parsedB = OperatorChannelProtocol.TryParseWindowsDesktopIdentity(b);
            Assert.NotNull(parsedA);
            Assert.NotNull(parsedB);

            var actualSame = string.Equals(parsedA!.ComparisonKey, parsedB!.ComparisonKey, StringComparison.Ordinal);
            Assert.True(
                actualSame == expectedSame,
                $"{name}: expected same={expectedSame}, got {actualSame} ('{parsedA.ComparisonKey}' vs '{parsedB.ComparisonKey}').");
        }

        Assert.True(checkedCount > 0, "Expected at least one Windows entry in equivalence cases.");
    }

    [Fact]
    public void InvalidWindowsIdentitiesFailClosedAgainstSharedGolden()
    {
        using var doc = GoldenFixtures.Load("desktop-identity", "cases.json");
        var root = doc.RootElement;
        var checkedCount = 0;

        foreach (var entry in root.GetProperty("invalid").EnumerateArray())
        {
            if (!string.Equals(entry.GetProperty("platform").GetString(), "windows", StringComparison.Ordinal))
            {
                continue;
            }

            checkedCount++;
            var name = entry.GetProperty("name").GetString()!;
            var raw = entry.GetProperty("raw").GetString()!;
            var parsed = OperatorChannelProtocol.TryParseWindowsDesktopIdentity(raw);
            Assert.True(
                parsed is null,
                $"Expected null for invalid Windows identity '{name}' ({raw}), got '{parsed?.CanonicalFormatted}'.");
        }

        Assert.True(checkedCount > 0, "Expected at least one Windows entry in invalid cases.");
    }
}
