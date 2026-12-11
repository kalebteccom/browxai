#nullable enable

using System;
using System.IO;
using System.Text.Json;
using Browxai.Platform.Windows;

namespace Browxai.Core.Tests;

internal static class GoldenFixtures
{
    private static readonly Lazy<string> RepoRootLazy = new(FindRepoRoot);

    public static string RepoRoot => RepoRootLazy.Value;

    /// <summary>
    /// Return the process temp directory expanded to its long NTFS path on Windows
    /// so accounts with usernames longer than 8 characters (such as CI runners whose
    /// TEMP contains an 8.3 alias) produce canonical local paths for path-resolver tests.
    /// </summary>
    public static string GetCanonicalTempPath()
    {
        var raw = Path.GetTempPath();
        return OperatingSystem.IsWindows()
            ? WindowsPathResolver.GetLongPathOrOriginalWin32(raw)
            : raw;
    }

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
