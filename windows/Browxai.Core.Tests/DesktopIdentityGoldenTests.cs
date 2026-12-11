#nullable enable

using System;
using System.Text.Json;
using Xunit;

namespace Browxai.Core.Tests;

public sealed class DesktopIdentityGoldenTests
{
    private const int ExpectedTotalValid = 10;
    private const int ExpectedTotalEquivalence = 12;
    private const int ExpectedTotalInvalid = 55;
    private const int ExpectedWindowsValid = 6;
    private const int ExpectedWindowsEquivalence = 7;
    private const int ExpectedWindowsInvalid = 42;

    [Fact]
    public void ValidWindowsIdentitiesMatchSharedGolden()
    {
        using var doc = GoldenFixtures.Load("desktop-identity", "cases.json");
        var root = doc.RootElement;
        var validArray = root.GetProperty("valid");
        Assert.Equal(ExpectedTotalValid, validArray.GetArrayLength());
        var checkedCount = 0;

        foreach (var entry in validArray.EnumerateArray())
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

        Assert.Equal(ExpectedWindowsValid, checkedCount);
    }

    [Fact]
    public void WindowsEquivalencePairsMatchSharedGolden()
    {
        using var doc = GoldenFixtures.Load("desktop-identity", "cases.json");
        var root = doc.RootElement;
        var equivArray = root.GetProperty("equivalence");
        Assert.Equal(ExpectedTotalEquivalence, equivArray.GetArrayLength());
        var checkedCount = 0;

        foreach (var entry in equivArray.EnumerateArray())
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

        Assert.Equal(ExpectedWindowsEquivalence, checkedCount);
    }

    [Fact]
    public void InvalidWindowsIdentitiesFailClosedAgainstSharedGolden()
    {
        using var doc = GoldenFixtures.Load("desktop-identity", "cases.json");
        var root = doc.RootElement;
        var invalidArray = root.GetProperty("invalid");
        Assert.Equal(ExpectedTotalInvalid, invalidArray.GetArrayLength());
        var checkedCount = 0;

        foreach (var entry in invalidArray.EnumerateArray())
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

        Assert.Equal(ExpectedWindowsInvalid, checkedCount);
    }

    [Fact]
    public void WindowsAumidRejectsLoneSurrogates()
    {
        Assert.Null(OperatorChannelProtocol.TryParseWindowsDesktopIdentity("aumid:Contoso.Mail_0000000000000!App\uD800"));
        Assert.Null(OperatorChannelProtocol.TryParseWindowsDesktopIdentity("aumid:Contoso\uD800.Mail_0000000000000!App"));
        Assert.Null(OperatorChannelProtocol.TryParseWindowsDesktopIdentity("aumid:Contoso.Mail_0000000000000!App\uDC00"));
    }

    [Fact]
    public void ToAsciiLowerFoldsAsciiUppercaseOnly()
    {
        Assert.Equal(
            "contoso.mail_1234567890abc!app.main",
            OperatorChannelProtocol.ToAsciiLower("Contoso.Mail_1234567890ABC!App.Main"));
        Assert.Equal(
            "already.lower_0000000000000!app",
            OperatorChannelProtocol.ToAsciiLower("already.lower_0000000000000!app"));
        // Kelvin sign U+212A, Turkish dotted U+0130, dotless U+0131, long s U+017F, and U+00D6 stay untouched.
        Assert.Equal(
            "\u212A\u0130\u0131\u017F\u00D6",
            OperatorChannelProtocol.ToAsciiLower("\u212A\u0130\u0131\u017F\u00D6"));
    }

    [Fact]
    public void SameDesktopIdAgreesWithOperatorChannelProtocolComparisonKey()
    {
        using var doc = GoldenFixtures.Load("desktop-identity", "cases.json");
        var root = doc.RootElement;
        var checkedPairs = 0;

        foreach (var entry in root.GetProperty("equivalence").EnumerateArray())
        {
            if (!string.Equals(entry.GetProperty("platform").GetString(), "windows", StringComparison.Ordinal))
            {
                continue;
            }

            checkedPairs++;
            var a = entry.GetProperty("a").GetString()!;
            var b = entry.GetProperty("b").GetString()!;
            var expectedSame = entry.GetProperty("same").GetBoolean();

            var parsedA = OperatorChannelProtocol.TryParseWindowsDesktopIdentity(a);
            var parsedB = OperatorChannelProtocol.TryParseWindowsDesktopIdentity(b);
            Assert.NotNull(parsedA);
            Assert.NotNull(parsedB);

            var keyEqual = string.Equals(parsedA!.ComparisonKey, parsedB!.ComparisonKey, StringComparison.Ordinal);
            var sameAB = DaemonSettingsParser.SameDesktopId(a, b, DoctorFindingPlatform.Windows);
            var sameBA = DaemonSettingsParser.SameDesktopId(b, a, DoctorFindingPlatform.Windows);

            Assert.Equal(expectedSame, keyEqual);
            Assert.Equal(keyEqual, sameAB);
            Assert.Equal(keyEqual, sameBA);
        }

        Assert.Equal(ExpectedWindowsEquivalence, checkedPairs);

        // Additional explicit mixed-case AUMID, path, non-matching, and fail-closed invalid pairs.
        (string A, string B, bool Expected)[] extraPairs =
        [
            ("aumid:Contoso.Mail_1234567890ABC!App", "aumid:contoso.mail_1234567890abc!app", true),
            ("aumid:Contoso.Mail_0000000000000!App", "aumid:Contoso.Mail_0000000000000!Other", false),
            (@"path:C:\Apps\.\Sub\\Mail.EXE", @"path:c:\apps\sub\mail.exe", true),
            (@"path:C:\Apps\Mail.exe", @"path:C:\Apps\Notes.exe", false),
            ("aumid:Contoso.Mail_0000000000000!App", @"path:C:\Apps\Mail.exe", false),
            ("aumid:A.B_x!App", "aumid:a.b_x!app", false),
            ("aumid:Contoso.Mail_0000000000000!\u212App", "aumid:Contoso.Mail_0000000000000!\u212App", false),
        ];

        foreach (var (a, b, expected) in extraPairs)
        {
            var parsedA = OperatorChannelProtocol.TryParseWindowsDesktopIdentity(a);
            var parsedB = OperatorChannelProtocol.TryParseWindowsDesktopIdentity(b);
            var expectedFromProtocol = parsedA is not null
                && parsedB is not null
                && string.Equals(parsedA.ComparisonKey, parsedB.ComparisonKey, StringComparison.Ordinal);

            Assert.Equal(expected, expectedFromProtocol);
            Assert.Equal(expectedFromProtocol, DaemonSettingsParser.SameDesktopId(a, b, DoctorFindingPlatform.Windows));
            Assert.Equal(expectedFromProtocol, DaemonSettingsParser.SameDesktopId(b, a, DoctorFindingPlatform.Windows));
        }
    }
}
