#nullable enable

using System;
using System.IO;
using System.Text.Json;

namespace Browxai.Core.Tests;

internal static class GoldenFixtures
{
    private static readonly Lazy<string> RepoRootLazy = new(FindRepoRoot);

    public static string RepoRoot => RepoRootLazy.Value;

    public static string FixturePath(params string[] parts)
    {
        var all = new string[parts.Length + 3];
        all[0] = RepoRoot;
        all[1] = "test";
        all[2] = "fixtures";
        Array.Copy(parts, 0, all, 3, parts.Length);
        return Path.Combine(all);
    }

    public static JsonDocument Load(params string[] parts)
    {
        var path = FixturePath(parts);
        return JsonDocument.Parse(File.ReadAllText(path));
    }

    private static string FindRepoRoot()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null)
        {
            var probe = Path.Combine(dir.FullName, "test", "fixtures", "app-settings", "settings-registry.json");
            if (File.Exists(probe))
            {
                return dir.FullName;
            }
            dir = dir.Parent;
        }
        throw new InvalidOperationException("Could not locate repository root containing test/fixtures/app-settings/settings-registry.json.");
    }
}
