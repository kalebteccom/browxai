#nullable enable

using System;
using System.Collections.Generic;
using System.Linq;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Browxai.Core;

public enum WindowsMcpClientId { ClaudeDesktop, ClaudeCode, Cursor, Codex, Antigravity }
public enum McpConfigFormat { Json, Toml }
public enum McpConfigOperation { Add, Update, Remove }
public enum McpClientConfigStatusKind { NotInstalled, NotConnected, Connected, OwnServer, DifferentPath, Disabled, Unreadable }

public sealed record McpClientConfigStatus(McpClientConfigStatusKind Kind, string? Detail = null);

public sealed record WindowsMcpClientDescriptor(
    WindowsMcpClientId Id,
    string DisplayName,
    McpConfigFormat Format,
    string DisplayConfigPath,
    bool OmitWhenNotDetected,
    string? RecommendedToolProfile,
    bool SpawnsCliFromPath,
    int MaxRetainedBackups);

public sealed record McpConfigTransformResult(bool IsSuccess, bool Changed, byte[]? OutputBytes, string? ErrorCode = null)
{
    public string? OutputText => OutputBytes is not null ? Encoding.UTF8.GetString(OutputBytes) : null;
    public static McpConfigTransformResult NoChange() => new(true, false, null, null);
    public static McpConfigTransformResult Updated(byte[] bytes) => new(true, true, bytes, null);
    public static McpConfigTransformResult Fail(string code) => new(false, false, null, code);
}

/// <summary>
/// Pure Windows MCP client descriptors and bridge-only config transformers for
/// Claude Desktop, Claude Code, Cursor, Codex, and Antigravity (+ <c>agy-compact</c>).
/// Enforces direct file editing with zero <c>PATH</c> spawns, strict absolute <c>.exe</c>
/// validation (refusing <c>.cmd</c>/<c>.bat</c> shims), malformed JSON/TOML refusal,
/// and H5 <c>BROWX_CONFIG_READONLY</c> (RFC 0028 W3 §2.6 / S10).
/// </summary>
public static class McpClientsWindowsModel
{
    public const string McpServerName = "browxai";
    public static readonly IReadOnlyList<string> BridgeArgs = ["bridge"];

    public static readonly IReadOnlyList<WindowsMcpClientDescriptor> Clients =
    [
        new(WindowsMcpClientId.ClaudeDesktop, "Claude Desktop", McpConfigFormat.Json,
            "%APPDATA%\\Claude\\claude_desktop_config.json", false, null, false, BackupRetentionPolicy.DefaultMaxRetainedBackups),
        new(WindowsMcpClientId.ClaudeCode, "Claude Code", McpConfigFormat.Json,
            "%USERPROFILE%\\.claude.json", false, null, false, BackupRetentionPolicy.DefaultMaxRetainedBackups),
        new(WindowsMcpClientId.Cursor, "Cursor", McpConfigFormat.Json,
            "%USERPROFILE%\\.cursor\\mcp.json", false, null, false, BackupRetentionPolicy.DefaultMaxRetainedBackups),
        new(WindowsMcpClientId.Codex, "Codex", McpConfigFormat.Toml,
            "%CODEX_HOME%\\config.toml", false, null, false, BackupRetentionPolicy.DefaultMaxRetainedBackups),
        new(WindowsMcpClientId.Antigravity, "Antigravity", McpConfigFormat.Json,
            "%USERPROFILE%\\.gemini\\config\\mcp_config.json", true, "agy-compact", false, BackupRetentionPolicy.DefaultMaxRetainedBackups),
    ];

    public static WindowsMcpClientDescriptor GetDescriptor(WindowsMcpClientId id) => Clients.First(c => c.Id == id);

    /// <summary>
    /// Validate an optional <c>CODEX_HOME</c> directory path: strictly requires an absolute local
    /// Windows drive path (<c>X:\...</c>) with no UNC, <c>\\?\</c>/<c>\\.\</c> device prefixes,
    /// relative segments, forward slashes, ADS colons, 8.3 short names, or bidi/control chars.
    /// Returns <c>null</c> if invalid so callers fall back to <c>%USERPROFILE%\.codex</c>.
    /// </summary>
    public static string? ValidateCodexHomePath(string? codexHomeDir)
    {
        if (string.IsNullOrWhiteSpace(codexHomeDir)) return null;
        var trimmed = codexHomeDir.Trim();
        if (trimmed.StartsWith(@"\\", StringComparison.Ordinal) || trimmed.IndexOf('/') >= 0) return null;
        if (trimmed.Length < 4 || !char.IsAsciiLetter(trimmed[0]) || trimmed[1] != ':' || trimmed[2] != '\\') return null;
        if (trimmed.IndexOf(':', 2) >= 0) return null;
        var canonical = OperatorChannelProtocol.CanonicalizeWindowsPath(trimmed.TrimEnd('\\'));
        if (canonical is null || IsForbiddenCodexHomeDirectory(canonical)) return null;
        return canonical;
    }

    private static bool IsWindowsDrivePath(string? value) =>
        !string.IsNullOrWhiteSpace(value)
        && value.Length >= 3
        && char.IsAsciiLetter(value[0])
        && value[1] == ':'
        && value[2] == '\\';

    private static bool MatchesWindowsRootSubtree(string canonical, string folderName)
    {
        var rest = canonical.AsSpan(2);
        return rest.Equals(folderName.AsSpan(), StringComparison.OrdinalIgnoreCase)
            || (rest.Length > folderName.Length
                && rest.StartsWith(folderName.AsSpan(), StringComparison.OrdinalIgnoreCase)
                && rest[folderName.Length] == '\\');
    }

    private static bool MatchesWindowsRelativeSubtree(string canonical, string segment)
    {
        var idx = canonical.IndexOf(segment, StringComparison.OrdinalIgnoreCase);
        while (idx >= 0)
        {
            var end = idx + segment.Length;
            if (end == canonical.Length || canonical[end] == '\\')
            {
                return true;
            }
            idx = canonical.IndexOf(segment, end, StringComparison.OrdinalIgnoreCase);
        }
        return false;
    }

    private static bool IsForbiddenCodexHomeDirectory(string canonical)
    {
        var systemRoot = Environment.GetEnvironmentVariable("SystemRoot");
        var winDir = Environment.GetEnvironmentVariable("WINDIR");
        var programFiles = Environment.GetEnvironmentVariable("ProgramFiles");
        var programFilesX86 = Environment.GetEnvironmentVariable("ProgramFiles(x86)");
        var localAppData = Environment.GetEnvironmentVariable("LOCALAPPDATA");
        var appData = Environment.GetEnvironmentVariable("APPDATA");

        var effectiveWinDir = IsWindowsDrivePath(systemRoot) ? systemRoot : (IsWindowsDrivePath(winDir) ? winDir : null);
        var effectiveProgramFiles = IsWindowsDrivePath(programFiles) ? programFiles : null;
        if ((effectiveWinDir is not null || effectiveProgramFiles is not null)
            && CommandLinkModel.IsForbiddenWindowsTargetDirectory(
                canonical, effectiveWinDir, effectiveProgramFiles, tempDir: null, workspaceDir: null))
        {
            return true;
        }
        if (IsWindowsDrivePath(winDir) && CommandLinkModel.WithinWindowsPath(canonical, winDir!))
        {
            return true;
        }
        if (IsWindowsDrivePath(programFilesX86) && CommandLinkModel.WithinWindowsPath(canonical, programFilesX86!))
        {
            return true;
        }
        if (IsWindowsDrivePath(localAppData)
            && CommandLinkModel.WithinWindowsPath(canonical, $"{localAppData!.TrimEnd('\\')}\\Browxai"))
        {
            return true;
        }
        if (IsWindowsDrivePath(appData)
            && CommandLinkModel.WithinWindowsPath(canonical, $"{appData!.TrimEnd('\\')}\\browxai"))
        {
            return true;
        }

        return MatchesWindowsRootSubtree(canonical, @"\Windows")
            || MatchesWindowsRootSubtree(canonical, @"\Program Files")
            || MatchesWindowsRootSubtree(canonical, @"\Program Files (x86)")
            || MatchesWindowsRelativeSubtree(canonical, @"\AppData\Local\Browxai")
            || MatchesWindowsRelativeSubtree(canonical, @"\AppData\Roaming\browxai");
    }

    public static string? ResolveConfigPath(
        WindowsMcpClientId clientId, string? userProfileDir, string? appDataDir, string? codexHomeDir = null)
    {
        var user = TrimTrailingSlash(userProfileDir);
        var appData = TrimTrailingSlash(appDataDir);
        var codexHome = ValidateCodexHomePath(codexHomeDir);
        return clientId switch
        {
            WindowsMcpClientId.ClaudeDesktop => string.IsNullOrEmpty(appData) ? null : $"{appData}\\Claude\\claude_desktop_config.json",
            WindowsMcpClientId.ClaudeCode => string.IsNullOrEmpty(user) ? null : $"{user}\\.claude.json",
            WindowsMcpClientId.Cursor => string.IsNullOrEmpty(user) ? null : $"{user}\\.cursor\\mcp.json",
            WindowsMcpClientId.Codex => !string.IsNullOrEmpty(codexHome)
                ? $"{codexHome}\\config.toml"
                : string.IsNullOrEmpty(user) ? null : $"{user}\\.codex\\config.toml",
            WindowsMcpClientId.Antigravity => string.IsNullOrEmpty(user) ? null : $"{user}\\.gemini\\config\\mcp_config.json",
            _ => null,
        };
    }

    public static (string? CanonicalPath, string? ErrorCode) ValidateBridgeExecutablePath(string? rawPath)
    {
        if (string.IsNullOrWhiteSpace(rawPath)) return (null, "missing-launcher");
        var trimmed = rawPath.Trim();
        if (trimmed.EndsWith(".cmd", StringComparison.OrdinalIgnoreCase)
            || trimmed.EndsWith(".bat", StringComparison.OrdinalIgnoreCase)
            || trimmed.EndsWith(".ps1", StringComparison.OrdinalIgnoreCase))
            return (null, "script-shim-refused");
        var canonical = OperatorChannelProtocol.CanonicalizeWindowsPath(trimmed);
        if (canonical is null) return (null, "invalid-launcher-path");
        return canonical.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)
            ? (canonical, null)
            : (null, "non-exe-launcher-refused");
    }

    public static McpClientConfigStatus InspectMcpJsonConfig(byte[]? existingBytes, bool clientInstalled, string? expectedBridgeExePath)
    {
        if (existingBytes is null)
            return new McpClientConfigStatus(clientInstalled ? McpClientConfigStatusKind.NotConnected : McpClientConfigStatusKind.NotInstalled);
        using var doc = StrictJson.ParseStrict(existingBytes);
        if (doc is null) return new McpClientConfigStatus(McpClientConfigStatusKind.Unreadable, "invalid-json");
        if (doc.RootElement.ValueKind != JsonValueKind.Object) return new McpClientConfigStatus(McpClientConfigStatusKind.Unreadable, "root-not-object");
        if (!doc.RootElement.TryGetProperty("mcpServers", out var servers)) return new McpClientConfigStatus(McpClientConfigStatusKind.NotConnected);
        if (servers.ValueKind != JsonValueKind.Object) return new McpClientConfigStatus(McpClientConfigStatusKind.Unreadable, "servers-not-object");
        if (!servers.TryGetProperty(McpServerName, out var entry) || entry.ValueKind != JsonValueKind.Object)
            return new McpClientConfigStatus(McpClientConfigStatusKind.NotConnected);
        if (entry.TryGetProperty("disabled", out var dis) && dis.ValueKind == JsonValueKind.True)
            return new McpClientConfigStatus(McpClientConfigStatusKind.Disabled);
        var cmd = entry.TryGetProperty("command", out var cmdEl) && cmdEl.ValueKind == JsonValueKind.String ? cmdEl.GetString() : null;
        if (string.IsNullOrEmpty(cmd)) return new McpClientConfigStatus(McpClientConfigStatusKind.NotConnected);

        List<string>? args = null;
        if (entry.TryGetProperty("args", out var argsEl) && argsEl.ValueKind == JsonValueKind.Array)
        {
            args = [];
            foreach (var item in argsEl.EnumerateArray())
            {
                if (item.ValueKind != JsonValueKind.String) { args = null; break; }
                args.Add(item.GetString()!);
            }
        }
        return ClassifyEntry(cmd, args, expectedBridgeExePath);
    }

    public static McpConfigTransformResult TransformMcpJsonConfig(
        byte[]? existingBytes, McpConfigOperation operation, string? bridgeExecutablePath, bool isConfigReadOnly)
    {
        if (isConfigReadOnly) return McpConfigTransformResult.Fail("config-readonly");

        JsonObject rootObj;
        if (existingBytes is not null)
        {
            using var strictCheck = StrictJson.ParseStrict(existingBytes);
            if (strictCheck is null) return McpConfigTransformResult.Fail("invalid-json");
            if (strictCheck.RootElement.ValueKind != JsonValueKind.Object) return McpConfigTransformResult.Fail("root-not-object");
            try
            {
                var docOptions = new JsonDocumentOptions
                {
                    AllowTrailingCommas = false,
                    CommentHandling = JsonCommentHandling.Disallow,
                    MaxDepth = StrictJson.DefaultMaxDepth,
                };
                if (JsonNode.Parse(existingBytes, documentOptions: docOptions) is not JsonObject obj)
                    return McpConfigTransformResult.Fail("root-not-object");
                rootObj = obj;
            }
            catch (JsonException)
            {
                return McpConfigTransformResult.Fail("invalid-json");
            }
        }
        else
        {
            if (operation == McpConfigOperation.Remove) return McpConfigTransformResult.NoChange();
            rootObj = new JsonObject();
        }

        JsonObject serversObj;
        if (rootObj.TryGetPropertyValue("mcpServers", out var existingServers))
        {
            if (existingServers is not JsonObject obj) return McpConfigTransformResult.Fail("servers-not-object");
            serversObj = obj;
        }
        else
        {
            if (operation == McpConfigOperation.Remove) return McpConfigTransformResult.NoChange();
            serversObj = new JsonObject();
            rootObj["mcpServers"] = serversObj;
        }

        if (operation == McpConfigOperation.Remove)
        {
            if (!serversObj.ContainsKey(McpServerName)) return McpConfigTransformResult.NoChange();
            serversObj.Remove(McpServerName);
        }
        else
        {
            var (canonicalExe, pathErr) = ValidateBridgeExecutablePath(bridgeExecutablePath);
            if (pathErr is not null || canonicalExe is null) return McpConfigTransformResult.Fail(pathErr ?? "missing-launcher");
            if (serversObj.TryGetPropertyValue(McpServerName, out var currentNode)
                && currentNode is JsonObject currentObj
                && IsExactBridgeJsonEntry(currentObj, canonicalExe))
                return McpConfigTransformResult.NoChange();
            serversObj[McpServerName] = new JsonObject
            {
                ["command"] = canonicalExe,
                ["args"] = new JsonArray("bridge"),
            };
        }

        var options = new JsonSerializerOptions { WriteIndented = true, Encoder = StrictJson.RelaxedEscapingOptions.Encoder };
        var outBytes = Encoding.UTF8.GetBytes(rootObj.ToJsonString(options).Replace("\r\n", "\n") + "\n");
        using var verify = StrictJson.ParseStrict(outBytes);
        return verify is null ? McpConfigTransformResult.Fail("invalid-json") : McpConfigTransformResult.Updated(outBytes);
    }

    public static McpClientConfigStatus InspectCodexTomlConfig(byte[]? existingBytes, bool clientInstalled, string? expectedBridgeExePath)
    {
        if (existingBytes is null)
            return new McpClientConfigStatus(clientInstalled ? McpClientConfigStatusKind.NotConnected : McpClientConfigStatusKind.NotInstalled);
        var parsed = ParseCodexTomlSections(existingBytes);
        if (!parsed.IsSuccess) return new McpClientConfigStatus(McpClientConfigStatusKind.Unreadable, parsed.ErrorCode);
        if (parsed.BrowxaiSection is null) return new McpClientConfigStatus(McpClientConfigStatusKind.NotConnected);
        if (parsed.BrowxaiSection.Disabled) return new McpClientConfigStatus(McpClientConfigStatusKind.Disabled);
        return string.IsNullOrEmpty(parsed.BrowxaiSection.Command)
            ? new McpClientConfigStatus(McpClientConfigStatusKind.NotConnected)
            : ClassifyEntry(parsed.BrowxaiSection.Command, parsed.BrowxaiSection.Args, expectedBridgeExePath);
    }

    public static McpConfigTransformResult TransformCodexTomlConfig(
        byte[]? existingBytes, McpConfigOperation operation, string? bridgeExecutablePath, bool isConfigReadOnly)
    {
        if (isConfigReadOnly) return McpConfigTransformResult.Fail("config-readonly");

        if (existingBytes is null)
        {
            if (operation == McpConfigOperation.Remove) return McpConfigTransformResult.NoChange();
            var (canonicalExe, pathErr) = ValidateBridgeExecutablePath(bridgeExecutablePath);
            if (pathErr is not null || canonicalExe is null) return McpConfigTransformResult.Fail(pathErr ?? "missing-launcher");
            return McpConfigTransformResult.Updated(Encoding.UTF8.GetBytes(BuildCodexBrowxaiBlock(canonicalExe) + "\n"));
        }

        var parsed = ParseCodexTomlSections(existingBytes);
        if (!parsed.IsSuccess) return McpConfigTransformResult.Fail(parsed.ErrorCode ?? "invalid-toml");

        var lines = parsed.Lines!;
        var section = parsed.BrowxaiSection;

        if (operation == McpConfigOperation.Remove)
        {
            if (section is null) return McpConfigTransformResult.NoChange();
            var kept = lines.Where((_, idx) => idx < section.StartLine || idx >= section.EndLineExclusive).ToList();
            return McpConfigTransformResult.Updated(Encoding.UTF8.GetBytes(TrimTrailingBlankLines(kept)));
        }

        var (exe, err) = ValidateBridgeExecutablePath(bridgeExecutablePath);
        if (err is not null || exe is null) return McpConfigTransformResult.Fail(err ?? "missing-launcher");
        if (section is not null && !section.Disabled && !section.HasExtraKeys
            && string.Equals(section.Command, exe, StringComparison.OrdinalIgnoreCase)
            && section.Args is { Count: 1 } && string.Equals(section.Args[0], "bridge", StringComparison.Ordinal))
            return McpConfigTransformResult.NoChange();

        var blockLines = BuildCodexBrowxaiBlock(exe).Split('\n');
        var nextLines = new List<string>(lines.Count + 4);
        if (section is not null)
        {
            nextLines.AddRange(lines.Take(section.StartLine));
            nextLines.AddRange(blockLines);
            nextLines.AddRange(lines.Skip(section.EndLineExclusive));
        }
        else
        {
            nextLines.AddRange(lines);
            while (nextLines.Count > 0 && string.IsNullOrWhiteSpace(nextLines[^1])) nextLines.RemoveAt(nextLines.Count - 1);
            if (nextLines.Count > 0) nextLines.Add("");
            nextLines.AddRange(blockLines);
        }
        return McpConfigTransformResult.Updated(Encoding.UTF8.GetBytes(TrimTrailingBlankLines(nextLines)));
    }

    private static McpClientConfigStatus ClassifyEntry(string configuredCommand, IReadOnlyList<string>? configuredArgs, string? expectedBridgeExePath)
    {
        if (string.IsNullOrEmpty(expectedBridgeExePath)
            || !string.Equals(configuredCommand, expectedBridgeExePath, StringComparison.OrdinalIgnoreCase))
            return new McpClientConfigStatus(McpClientConfigStatusKind.DifferentPath, configuredCommand);
        if (configuredArgs is { Count: 1 } && string.Equals(configuredArgs[0], "bridge", StringComparison.Ordinal))
            return new McpClientConfigStatus(McpClientConfigStatusKind.Connected);
        return configuredArgs is null || configuredArgs.Count == 0
            ? new McpClientConfigStatus(McpClientConfigStatusKind.OwnServer)
            : new McpClientConfigStatus(McpClientConfigStatusKind.DifferentPath, configuredCommand);
    }

    private static bool IsExactBridgeJsonEntry(JsonObject entry, string canonicalExe) =>
        entry.Count == 2
        && entry.TryGetPropertyValue("command", out var cmdNode) && cmdNode is JsonValue cv
        && cv.TryGetValue<string>(out var cmd) && string.Equals(cmd, canonicalExe, StringComparison.OrdinalIgnoreCase)
        && entry.TryGetPropertyValue("args", out var argsNode) && argsNode is JsonArray arr
        && arr.Count == 1 && arr[0] is JsonValue av && av.TryGetValue<string>(out var arg)
        && string.Equals(arg, "bridge", StringComparison.Ordinal);

    private static string BuildCodexBrowxaiBlock(string canonicalExe) =>
        $"[mcp_servers.{McpServerName}]\ncommand = {StrictJson.EncodeStringLiteral(canonicalExe)}\nargs = [\"bridge\"]";

    private static string TrimTrailingBlankLines(List<string> lines)
    {
        while (lines.Count > 0 && string.IsNullOrWhiteSpace(lines[^1])) lines.RemoveAt(lines.Count - 1);
        return lines.Count == 0 ? "" : string.Join("\n", lines) + "\n";
    }

    private sealed record CodexBrowxaiSection(int StartLine, int EndLineExclusive, string? Command, IReadOnlyList<string>? Args, bool Disabled, bool HasExtraKeys);
    private sealed record CodexTomlParseResult(bool IsSuccess, List<string>? Lines, CodexBrowxaiSection? BrowxaiSection, string? ErrorCode = null);

    private static CodexTomlParseResult ParseCodexTomlSections(byte[] bytes)
    {
        if (bytes.Length >= 3 && bytes[0] == 0xEF && bytes[1] == 0xBB && bytes[2] == 0xBF)
            return new(false, null, null, "invalid-toml");
        string text;
        try { text = new UTF8Encoding(false, true).GetString(bytes); }
        catch (DecoderFallbackException) { return new(false, null, null, "invalid-toml"); }

        var lines = text.Replace("\r\n", "\n").Split('\n').ToList();
        int sectionStart = -1, sectionEnd = -1;
        bool inBrowxai = false, disabled = false, hasExtraKeys = false;
        string? command = null;
        List<string>? args = null;
        IReadOnlyList<string> currentHeaderPath = [];

        for (var i = 0; i < lines.Count; i++)
        {
            var trimmed = StripTomlComment(lines[i]).Trim();
            if (trimmed.Length == 0) continue;
            if (trimmed.StartsWith('['))
            {
                var isArrayTable = trimmed.StartsWith("[[", StringComparison.Ordinal);
                if (isArrayTable
                    ? (!trimmed.EndsWith("]]", StringComparison.Ordinal) || trimmed.Length < 5)
                    : (!trimmed.EndsWith(']') || trimmed.Length < 3))
                    return new(false, null, null, "invalid-toml");
                if (inBrowxai) { sectionEnd = i; inBrowxai = false; }
                var inner = isArrayTable ? trimmed[2..^2] : trimmed[1..^1];
                var headerPath = ParseTomlKeyPath(inner);
                if (headerPath is null || headerPath.Count == 0) return new(false, null, null, "invalid-toml");
                currentHeaderPath = headerPath;

                if (StartsWithBrowxaiServerPath(headerPath))
                {
                    var isExactOwnedHeader = !isArrayTable
                        && headerPath.Count == 2
                        && string.Equals(trimmed, $"[mcp_servers.{McpServerName}]", StringComparison.Ordinal);
                    if (!isExactOwnedHeader) return new(false, null, null, "unsupported-toml-layout");
                    if (sectionStart >= 0) return new(false, null, null, "duplicate-section");
                    sectionStart = i;
                    inBrowxai = true;
                }
                continue;
            }
            var eqIdx = FindUnquotedChar(trimmed, '=');
            if (eqIdx <= 0) return new(false, null, null, "invalid-toml");
            var rawKey = trimmed[..eqIdx].Trim();
            // The value may run over several lines. This leaves i on its last line.
            var rawVal = ReadTomlValue(lines, ref i, FindUnquotedChar(lines[i], '=') + 1);
            if (string.IsNullOrEmpty(rawKey) || string.IsNullOrEmpty(rawVal)) return new(false, null, null, "invalid-toml");

            var keyPath = ParseTomlKeyPath(rawKey);
            if (keyPath is null || keyPath.Count == 0) return new(false, null, null, "invalid-toml");
            var fullPath = currentHeaderPath.Concat(keyPath).ToList();

            if (!inBrowxai)
            {
                if (StartsWithBrowxaiServerPath(fullPath))
                    return new(false, null, null, "unsupported-toml-layout");
                if (fullPath.Count == 1
                    && string.Equals(fullPath[0], "mcp_servers", StringComparison.Ordinal)
                    && rawVal.StartsWith('{')
                    && InlineTableReferencesKey(rawVal, McpServerName))
                    return new(false, null, null, "unsupported-toml-layout");
                continue;
            }

            // Inside our exact [mcp_servers.browxai] table, refuse dotted sub-keys or inline tables.
            if (keyPath.Count > 1 || rawVal.StartsWith('{'))
                return new(false, null, null, "unsupported-toml-layout");
            var key = keyPath[0];
            if (key == "command")
            {
                command = ParseTomlString(rawVal);
                if (command is null) return new(false, null, null, "invalid-toml");
            }
            else if (key == "args")
            {
                args = ParseTomlStringArray(rawVal);
                if (args is null) return new(false, null, null, "invalid-toml");
            }
            else if (key == "enabled")
            {
                if (rawVal == "false") disabled = true;
                else if (rawVal != "true") return new(false, null, null, "invalid-toml");
                hasExtraKeys = true;
            }
            else hasExtraKeys = true;
        }
        if (inBrowxai) sectionEnd = lines.Count;
        var found = sectionStart >= 0 ? new CodexBrowxaiSection(sectionStart, sectionEnd, command, args, disabled, hasExtraKeys) : null;
        return new(true, lines, found, null);
    }

    private static bool StartsWithBrowxaiServerPath(IReadOnlyList<string> path) =>
        path.Count >= 2
        && string.Equals(path[0], "mcp_servers", StringComparison.Ordinal)
        && string.Equals(path[1], McpServerName, StringComparison.Ordinal);

    private static int FindUnquotedChar(string s, char target)
    {
        bool inDouble = false, inSingle = false, escaped = false;
        for (var i = 0; i < s.Length; i++)
        {
            var ch = s[i];
            if (inDouble) { if (escaped) escaped = false; else if (ch == '\\') escaped = true; else if (ch == '"') inDouble = false; }
            else if (inSingle) { if (ch == '\'') inSingle = false; }
            else if (ch == '"') inDouble = true;
            else if (ch == '\'') inSingle = true;
            else if (ch == target) return i;
        }
        return -1;
    }

    /// <summary>
    /// Read one TOML value from <paramref name="start"/> on line <paramref name="index"/>, following
    /// open brackets and triple-quoted strings onto later lines, with comments dropped. Returns null
    /// when a string or bracket never closes.
    /// </summary>
    private static string? ReadTomlValue(List<string> lines, ref int index, int start)
    {
        var text = new StringBuilder();
        var depth = 0;
        var quote = "";
        var pos = start;
        while (true)
        {
            var line = lines[index];
            while (pos < line.Length)
            {
                var ch = line[pos];
                if (quote.Length > 0)
                {
                    if (quote[0] == '"' && ch == '\\' && pos + 1 < line.Length)
                    {
                        text.Append(line, pos, 2);
                        pos += 2;
                    }
                    else if (string.CompareOrdinal(line, pos, quote, 0, quote.Length) == 0)
                    {
                        text.Append(quote);
                        pos += quote.Length;
                        // Up to two quotes may sit right before the closing three.
                        for (var extra = 0; quote.Length == 3 && extra < 2 && pos < line.Length && line[pos] == quote[0]; extra++)
                        {
                            text.Append(line[pos]);
                            pos++;
                        }
                        quote = "";
                    }
                    else
                    {
                        text.Append(ch);
                        pos++;
                    }
                    continue;
                }
                if (ch == '#') break;
                if (ch is '"' or '\'')
                {
                    var triple = new string(ch, 3);
                    quote = string.CompareOrdinal(line, pos, triple, 0, 3) == 0 ? triple : ch.ToString();
                    text.Append(quote);
                    pos += quote.Length;
                    continue;
                }
                if (ch is '[' or '{') depth++;
                else if (ch is ']' or '}') depth--;
                text.Append(ch);
                pos++;
            }
            if (depth < 0 || quote.Length == 1) return null;
            if (depth == 0 && quote.Length == 0) return text.ToString().Trim();
            if (index + 1 >= lines.Count) return null;
            index++;
            pos = 0;
            text.Append('\n');
        }
    }

    private static List<string>? ParseTomlKeyPath(string raw)
    {
        var segments = new List<string>();
        var i = 0;
        while (i < raw.Length)
        {
            while (i < raw.Length && (raw[i] == ' ' || raw[i] == '\t')) i++;
            if (i >= raw.Length) return null;
            if (raw[i] == '"' || raw[i] == '\'')
            {
                var quote = raw[i];
                var start = i++;
                var escaped = false;
                while (i < raw.Length)
                {
                    if (quote == '"' && escaped) { escaped = false; i++; continue; }
                    if (quote == '"' && raw[i] == '\\') { escaped = true; i++; continue; }
                    if (raw[i] == quote) { i++; break; }
                    i++;
                }
                if (i <= start + 1 || raw[i - 1] != quote) return null;
                var parsed = ParseTomlString(raw[start..i]);
                if (parsed is null) return null;
                segments.Add(parsed);
            }
            else
            {
                var start = i;
                while (i < raw.Length && (char.IsLetterOrDigit(raw[i]) || raw[i] == '_' || raw[i] == '-')) i++;
                if (i == start) return null;
                segments.Add(raw[start..i]);
            }
            while (i < raw.Length && (raw[i] == ' ' || raw[i] == '\t')) i++;
            if (i == raw.Length) break;
            if (raw[i] != '.') return null;
            i++;
            while (i < raw.Length && (raw[i] == ' ' || raw[i] == '\t')) i++;
            if (i >= raw.Length) return null;
        }
        return segments;
    }

    private static bool InlineTableReferencesKey(string rawVal, string targetKey)
    {
        // Fail closed if an inline table assigns `mcp_servers = { ... }` referencing `browxai`
        // (or is malformed/unclosed).
        if (!rawVal.StartsWith('{') || !rawVal.EndsWith('}')) return true;
        var inner = rawVal[1..^1];
        var depth = 0;
        bool inDouble = false, inSingle = false, escaped = false;
        var entryStart = 0;
        for (var i = 0; i <= inner.Length; i++)
        {
            var atEnd = i == inner.Length;
            var ch = atEnd ? ',' : inner[i];
            if (!atEnd)
            {
                if (inDouble) { if (escaped) escaped = false; else if (ch == '\\') escaped = true; else if (ch == '"') inDouble = false; continue; }
                if (inSingle) { if (ch == '\'') inSingle = false; continue; }
                if (ch == '"') { inDouble = true; continue; }
                if (ch == '\'') { inSingle = true; continue; }
                if (ch is '{' or '[') { depth++; continue; }
                if (ch is '}' or ']') { depth--; continue; }
            }
            if (depth == 0 && ch == ',')
            {
                var entry = inner[entryStart..i].Trim();
                entryStart = i + 1;
                if (entry.Length == 0) continue;
                var eq = FindUnquotedChar(entry, '=');
                if (eq <= 0) return true;
                var kp = ParseTomlKeyPath(entry[..eq].Trim());
                if (kp is null || kp.Count == 0) return true;
                if (string.Equals(kp[0], targetKey, StringComparison.Ordinal)) return true;
            }
        }
        return depth != 0 || inDouble || inSingle;
    }

    private static string StripTomlComment(string line)
    {
        bool inDouble = false, inSingle = false, escaped = false;
        for (var i = 0; i < line.Length; i++)
        {
            var ch = line[i];
            if (inDouble) { if (escaped) escaped = false; else if (ch == '\\') escaped = true; else if (ch == '"') inDouble = false; }
            else if (inSingle) { if (ch == '\'') inSingle = false; }
            else if (ch == '"') inDouble = true;
            else if (ch == '\'') inSingle = true;
            else if (ch == '#') return line[..i];
        }
        return line;
    }

    private static string? ParseTomlString(string raw)
    {
        if (raw.Length >= 2 && raw[0] == '"' && raw[^1] == '"')
        {
            try { return JsonSerializer.Deserialize<string>(raw); }
            catch (JsonException) { return null; }
        }
        return raw.Length >= 2 && raw[0] == '\'' && raw[^1] == '\'' && !raw[1..^1].Contains('\'') ? raw[1..^1] : null;
    }

    private static List<string>? ParseTomlStringArray(string raw)
    {
        if (raw.Length < 2 || raw[0] != '[' || raw[^1] != ']') return null;
        // TOML allows one comma after the last item.
        var items = raw[1..^1].TrimEnd();
        if (items.EndsWith(',')) items = items[..^1];
        using var doc = StrictJson.ParseStrict($"[{items}]");
        if (doc is null || doc.RootElement.ValueKind != JsonValueKind.Array) return null;
        var list = new List<string>();
        foreach (var item in doc.RootElement.EnumerateArray())
        {
            if (item.ValueKind != JsonValueKind.String) return null;
            list.Add(item.GetString()!);
        }
        return list;
    }

    private static string? TrimTrailingSlash(string? path) =>
        string.IsNullOrWhiteSpace(path) ? null : path.Trim().TrimEnd('\\', '/');
}
