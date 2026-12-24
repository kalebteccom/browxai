#nullable enable

using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text.RegularExpressions;
using System.Xml.Linq;
using Xunit;

namespace Browxai.Core.Tests;

public sealed class AppStringsTests
{
    private static readonly Regex PlaceholderPattern = new(@"\{([A-Za-z][A-Za-z0-9]*)\}", RegexOptions.Compiled);
    private static readonly Regex ValidReswKeyPattern = new(@"^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$", RegexOptions.Compiled);

    private static (IReadOnlyDictionary<string, string> Headers, IReadOnlyList<(string Name, string Value)> Entries) ParseResw(
        string localeFolder)
    {
        var path = Path.Combine(
            GoldenFixtures.RepoRoot,
            "windows",
            "Browxai.App",
            "Strings",
            localeFolder,
            "Resources.resw");
        Assert.True(File.Exists(path), $"Expected generated .resw file at {path}");

        var doc = XDocument.Load(path);
        var root = doc.Root;
        Assert.NotNull(root);
        Assert.Equal("root", root!.Name.LocalName);

        var headers = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var header in root.Elements("resheader"))
        {
            var name = header.Attribute("name")?.Value;
            var value = header.Element("value")?.Value;
            Assert.False(string.IsNullOrEmpty(name));
            Assert.NotNull(value);
            headers[name!] = value!;
        }

        var entries = new List<(string Name, string Value)>();
        foreach (var data in root.Elements("data"))
        {
            var name = data.Attribute("name")?.Value;
            var valueElem = data.Element("value");
            Assert.False(string.IsNullOrEmpty(name));
            Assert.NotNull(valueElem);
            entries.Add((name!, valueElem!.Value));
        }

        return (headers, entries);
    }

    private static IReadOnlyList<string> PlaceholdersOf(string text)
    {
        var names = new SortedSet<string>(StringComparer.Ordinal);
        foreach (Match match in PlaceholderPattern.Matches(text))
        {
            names.Add(match.Groups[1].Value);
        }
        return names.ToList();
    }

    private static void AssertZeroMakePriCollisions(IReadOnlyList<string> reswKeys)
    {
        var seenLower = new HashSet<string>(StringComparer.Ordinal);
        var parentPrefixes = new HashSet<string>(StringComparer.Ordinal);

        foreach (var key in reswKeys)
        {
            Assert.Matches(ValidReswKeyPattern, key);
            var lower = key.ToLowerInvariant();
            Assert.True(seenLower.Add(lower), $"Case-insensitive duplicate MakePRI key: {key}");

            var segments = lower.Split('.');
            for (var i = 1; i < segments.Length; i++)
            {
                parentPrefixes.Add(string.Join('.', segments, 0, i));
            }
        }

        foreach (var lower in seenLower)
        {
            Assert.False(parentPrefixes.Contains(lower), $"MakePRI dotted parent/leaf collision on key: {lower}");
        }
    }

    [Fact]
    public void ReswFilesParseCleanlyWithExactParityAndZeroMakePriCollisions()
    {
        var (enHeaders, enEntries) = ParseResw("en-US");
        var (esHeaders, esEntries) = ParseResw("es-ES");

        Assert.Equal("text/microsoft-resx", enHeaders["resmimetype"]);
        Assert.Equal("2.0", enHeaders["version"]);
        Assert.Equal("text/microsoft-resx", esHeaders["resmimetype"]);
        Assert.Equal("2.0", esHeaders["version"]);

        Assert.Equal(1360, AppStrings.KeyCount);
        Assert.Equal(AppStrings.KeyCount, AppStrings.CatalogToReswKey.Count);
        Assert.Equal(AppStrings.KeyCount, AppStrings.CatalogToResourceLoaderKey.Count);
        Assert.Equal(AppStrings.KeyCount, AppStrings.EnglishFallbackTable.Count);
        Assert.Equal(AppStrings.KeyCount, enEntries.Count);
        Assert.Equal(AppStrings.KeyCount, esEntries.Count);

        var enKeys = enEntries.Select(e => e.Name).ToList();
        var esKeys = esEntries.Select(e => e.Name).ToList();
        Assert.Equal(enKeys, esKeys);

        AssertZeroMakePriCollisions(enKeys);
        AssertZeroMakePriCollisions(esKeys);

        // Zero agent.* keys leak into native app .resw or C# tables.
        Assert.DoesNotContain(enKeys, k => k.StartsWith("agent.", StringComparison.OrdinalIgnoreCase));
        Assert.DoesNotContain(AppStrings.CatalogToReswKey.Keys, k => k.StartsWith("agent.", StringComparison.OrdinalIgnoreCase));

        var enDict = enEntries.ToDictionary(e => e.Name, e => e.Value, StringComparer.Ordinal);
        var esDict = esEntries.ToDictionary(e => e.Name, e => e.Value, StringComparer.Ordinal);

        // Every generated English fallback value matches en-US/Resources.resw 1:1.
        foreach (var (catalogKey, reswKey) in AppStrings.CatalogToReswKey)
        {
            Assert.True(enDict.TryGetValue(reswKey, out var enValue), $"en-US missing {reswKey}");
            Assert.True(esDict.TryGetValue(reswKey, out var esValue), $"es-ES missing {reswKey}");
            Assert.Equal(enValue, AppStrings.EnglishFallbackTable[catalogKey]);

            Assert.False(string.IsNullOrEmpty(enValue));
            Assert.False(string.IsNullOrEmpty(esValue));
            Assert.Equal(enValue.Trim(), enValue);
            Assert.Equal(esValue.Trim(), esValue);
            Assert.Equal(PlaceholdersOf(enValue), PlaceholdersOf(esValue));

            foreach (var text in new[] { enValue, esValue })
            {
                Assert.DoesNotContain("\u2013", text, StringComparison.Ordinal);
                Assert.DoesNotContain("\u2014", text, StringComparison.Ordinal);
                Assert.DoesNotContain("\u2015", text, StringComparison.Ordinal);
                Assert.DoesNotContain("BROWX_", text, StringComparison.Ordinal);
                Assert.DoesNotContain(".app/Contents", text, StringComparison.Ordinal);
            }
        }
    }

    [Fact]
    public void CollidingParentKeysMapTransparentlyToSelfInReswAndResourceLoader()
    {
        Assert.Equal(["prompt.desktop.alwaysUsed"], AppStrings.CollidingParentKeys);
        Assert.Equal("prompt.desktop.alwaysUsed.self", AppStrings.GetReswKey("prompt.desktop.alwaysUsed"));
        Assert.Equal("prompt/desktop/alwaysUsed/self", AppStrings.GetResourceLoaderKey("prompt.desktop.alwaysUsed"));
        Assert.Equal("prompt.desktop.alwaysUsed.action", AppStrings.GetReswKey("prompt.desktop.alwaysUsed.action"));
        Assert.Equal("prompt/desktop/alwaysUsed/action", AppStrings.GetResourceLoaderKey("prompt.desktop.alwaysUsed.action"));

        var (_, enEntries) = ParseResw("en-US");
        var (_, esEntries) = ParseResw("es-ES");
        var enDict = enEntries.ToDictionary(e => e.Name, e => e.Value, StringComparer.Ordinal);
        var esDict = esEntries.ToDictionary(e => e.Name, e => e.Value, StringComparer.Ordinal);

        Assert.False(enDict.ContainsKey("prompt.desktop.alwaysUsed"));
        Assert.True(enDict.ContainsKey("prompt.desktop.alwaysUsed.self"));
        Assert.True(enDict.ContainsKey("prompt.desktop.alwaysUsed.action"));

        var enStrings = AppStrings.FromReswTable(enDict);
        var esStrings = AppStrings.FromReswTable(esDict);

        Assert.Equal(
            "An AI agent opened Notes without asking (it is on your list).",
            enStrings.Text("prompt.desktop.alwaysUsed", new Dictionary<string, string> { ["appName"] = "Notes" }));
        Assert.Equal("Open Settings", enStrings.Text("prompt.desktop.alwaysUsed.action"));
        Assert.Equal("Abrir Ajustes", esStrings.Text("prompt.desktop.alwaysUsed.action"));

        // XML-escaped characters round-trip cleanly.
        Assert.Equal("Settings > Desktop Apps", enStrings.Text("settings.desktopApps.settingsPlace"));
        Assert.Equal("Turn off and restart", enStrings.Text("settings.capability.button.turnOffRestart"));
        Assert.Equal("Ajustes > Apps de escritorio", esStrings.Text("settings.desktopApps.settingsPlace"));

        // Simulated MRT Core ResourceLoader receives forward-slash paths only.
        var loaderBackedEs = esEntries.ToDictionary(
            e => e.Name.Replace('.', '/'),
            e => e.Value,
            StringComparer.Ordinal);
        var seenLoaderPaths = new List<string>();
        var viaLoader = AppStrings.FromResourceLoader(path =>
        {
            seenLoaderPaths.Add(path);
            return loaderBackedEs.TryGetValue(path, out var v) ? v : null;
        });

        Assert.Equal(
            esStrings.Text("prompt.desktop.alwaysUsed", new Dictionary<string, string> { ["appName"] = "Notes" }),
            viaLoader.Text("prompt.desktop.alwaysUsed", new Dictionary<string, string> { ["appName"] = "Notes" }));
        Assert.Equal(["prompt/desktop/alwaysUsed/self"], seenLoaderPaths);

        // Unknown catalog key never invokes the ResourceLoader and falls back to the key itself.
        Assert.Equal("unknown.catalog.key", viaLoader.Text("unknown.catalog.key"));
        Assert.Single(seenLoaderPaths);
    }

    [Fact]
    public void DoctorFindingTitleAndBodyKeysExistInAppStrings()
    {
        var (_, enEntries) = ParseResw("en-US");
        var (_, esEntries) = ParseResw("es-ES");
        var enStrings = AppStrings.FromReswTable(enEntries.ToDictionary(e => e.Name, e => e.Value, StringComparer.Ordinal));
        var esStrings = AppStrings.FromReswTable(esEntries.ToDictionary(e => e.Name, e => e.Value, StringComparer.Ordinal));

        Assert.NotEmpty(DoctorFindingsRegistry.Specs);
        foreach (var spec in DoctorFindingsRegistry.Specs)
        {
            Assert.True(AppStrings.TryGetReswKey(spec.TitleKey, out _), $"Missing doctor title key {spec.TitleKey}");
            Assert.True(AppStrings.TryGetReswKey(spec.BodyKey, out _), $"Missing doctor body key {spec.BodyKey}");
            Assert.NotEqual(spec.TitleKey, enStrings.Text(spec.TitleKey));
            Assert.NotEqual(spec.BodyKey, enStrings.Text(spec.BodyKey));
            Assert.NotEqual(spec.TitleKey, esStrings.Text(spec.TitleKey));
            Assert.NotEqual(spec.BodyKey, esStrings.Text(spec.BodyKey));
        }
    }

    [Fact]
    public void RenderIsSinglePassAndUnknownKeyAccessFailsClosed()
    {
        // Single-pass interpolation: untrusted param value containing "{b}" is NEVER re-interpolated.
        var rendered = AppStrings.Render(
            "{a} and {b}",
            new Dictionary<string, string> { ["a"] = "{b}", ["b"] = "SAFE" });
        Assert.Equal("{b} and SAFE", rendered);

        // Unknown placeholders stay intact; unmatched braces do not swallow later valid placeholders.
        Assert.Equal("Keep {missing} and SAFE", AppStrings.Render("Keep {missing} and {b}", new Dictionary<string, string> { ["b"] = "SAFE" }));
        Assert.Equal("{unclosed SAFE", AppStrings.Render("{unclosed {b}", new Dictionary<string, string> { ["b"] = "SAFE" }));

        // Empty or null ResourceLoader results fall back to EnglishFallbackTable.
        var emptyLoader = AppStrings.FromResourceLoader(_ => "");
        Assert.Equal("Deny", emptyLoader.Text("prompt.button.deny"));

        // Direct key resolvers fail closed on unknown catalog IDs.
        Assert.False(AppStrings.TryGetReswKey("not.a.real.key", out _));
        Assert.False(AppStrings.TryGetResourceLoaderKey("not.a.real.key", out _));
        Assert.Throws<KeyNotFoundException>(() => AppStrings.GetReswKey("not.a.real.key"));
        Assert.Throws<KeyNotFoundException>(() => AppStrings.GetResourceLoaderKey("not.a.real.key"));
    }
}
