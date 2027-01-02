#nullable enable

using System;
using System.Collections.Generic;

namespace Browxai.Platform.Windows;

/// <summary>
/// Windows and Node match environment names without regard to case. Every <c>BROWX_*</c> name is
/// upper-cased once here so later exact lookups see the variable however it was typed.
/// </summary>
internal static class InheritedBrowxEnvironment
{
    private const string Prefix = "BROWX_";

    internal static Dictionary<string, string> Snapshot()
    {
        var env = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (System.Collections.DictionaryEntry entry in Environment.GetEnvironmentVariables())
        {
            if (entry.Key is string k && entry.Value is string v)
            {
                env[k] = v;
            }
        }
        return Normalize(env);
    }

    /// <summary>Copy <paramref name="source"/> with upper-case <c>BROWX_*</c> names. An exact upper-case entry wins.</summary>
    internal static Dictionary<string, string> Normalize(IReadOnlyDictionary<string, string> source)
    {
        var env = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var (key, value) in source)
        {
            var name = key.StartsWith(Prefix, StringComparison.OrdinalIgnoreCase) ? key.ToUpperInvariant() : key;
            if (string.Equals(name, key, StringComparison.Ordinal))
            {
                env[name] = value;
            }
            else
            {
                env.TryAdd(name, value);
            }
        }
        return env;
    }
}
