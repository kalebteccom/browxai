#nullable enable

using System;
using System.Collections.Generic;
using System.Linq;

namespace Browxai.Core;

public enum CommandLinkDirOwner
{
    User,
    Root,
    Other,
}

public enum CommandLinkTargetKind
{
    This,
    Browxai,
    Foreign,
}

public enum CommandAtEntryKind
{
    None,
    Link,
    File,
}

public sealed record CommandAtEntry(
    CommandAtEntryKind Kind,
    string? Target = null,
    bool TargetExists = false,
    CommandLinkTargetKind TargetKind = CommandLinkTargetKind.Foreign)
{
    public static readonly CommandAtEntry None = new(CommandAtEntryKind.None);
    public static readonly CommandAtEntry File = new(CommandAtEntryKind.File);
    public static CommandAtEntry Link(string target, bool targetExists, CommandLinkTargetKind targetKind) =>
        new(CommandAtEntryKind.Link, target, targetExists, targetKind);
}

public sealed record PathEntryFacts(
    string Entry,
    bool Exists,
    bool IsDirectory,
    string Resolved,
    CommandLinkDirOwner Owner,
    int Mode,
    bool Writable,
    bool AncestorWritableByOther,
    bool HomebrewBin,
    CommandAtEntry Command);

public sealed record CommandLinkInput(
    IReadOnlyList<PathEntryFacts> Entries,
    string Home,
    string? Workspace,
    string? Bundle,
    bool CaskManaged);

public enum CommandLinkIneligibleReason
{
    EmptyEntry,
    RelativeEntry,
    Missing,
    NotDirectory,
    TempDirectory,
    AppBundle,
    Workspace,
    OtherOwner,
    WorldWritable,
    GroupWritable,
    AncestorWritable,
    NotWritable,
}

public sealed record CommandLinkEligibility(bool IsEligible, CommandLinkIneligibleReason? Reason = null)
{
    public static readonly CommandLinkEligibility Eligible = new(true, null);
    public static CommandLinkEligibility Ineligible(CommandLinkIneligibleReason reason) => new(false, reason);

    public string VerdictString => IsEligible ? "eligible" : Reason!.Value.WireValue();
}

public sealed record CommandLinkEntryVerdict(string Entry, CommandLinkEligibility Eligibility);

public enum CommandLinkShadowReason
{
    ShadowedByFile,
    ShadowedByForeignLink,
    ShadowedInUnsafeDirectory,
}

public enum CommandLinkPlacementReason
{
    LinkHomeDirectory,
    LinkPathDirectory,
    LinkHomebrewDirectory,
}

public enum CommandLinkDecisionKind
{
    AlreadyLinked,
    Replace,
    Shadowed,
    CaskManaged,
    Link,
    NoSafeDirectory,
}

public sealed record CommandLinkDecision(
    CommandLinkDecisionKind Kind,
    string ResultString,
    string ReasonString,
    string? Dir = null,
    string? OldTarget = null,
    string? Fallback = null,
    string? ExportLine = null)
{
    public static CommandLinkDecision AlreadyLinked(string dir) =>
        new(CommandLinkDecisionKind.AlreadyLinked, "alreadyLinked", "already-linked", Dir: dir);

    public static CommandLinkDecision Replace(string dir, string oldTarget) =>
        new(CommandLinkDecisionKind.Replace, "replace", "replace-browxai", Dir: dir, OldTarget: oldTarget);

    public static CommandLinkDecision Shadowed(CommandLinkShadowReason reason, string dir) =>
        new(CommandLinkDecisionKind.Shadowed, "shadowed", reason.WireValue(), Dir: dir);

    public static readonly CommandLinkDecision CaskManaged =
        new(CommandLinkDecisionKind.CaskManaged, "caskManaged", "cask-managed");

    public static CommandLinkDecision Link(CommandLinkPlacementReason reason, string dir) =>
        new(CommandLinkDecisionKind.Link, "link", reason.WireValue(), Dir: dir);

    public static CommandLinkDecision NoSafeDirectory(string fallback, string exportLine) =>
        new(CommandLinkDecisionKind.NoSafeDirectory, "noSafeDirectory", "no-safe-directory", Fallback: fallback, ExportLine: exportLine);
}

public sealed record CommandLinkOutcome(
    CommandLinkDecision Decision,
    IReadOnlyList<CommandLinkEntryVerdict> Entries);

public enum WindowsCommandLinkStatusKind
{
    AppExecutionAliasReady,
    UserBinShimReady,
    UserBinShimNeedsRepair,
    CanInstallUserBinShim,
    Shadowed,
    Unavailable,
}

public sealed record WindowsAppExecLinkData(
    uint Version,
    string PackageFamilyName,
    string AppUserModelId,
    string TargetExecutablePath);

public sealed record WindowsCommandLinkInspection(
    WindowsCommandLinkStatusKind Kind,
    bool CommandOnPath,
    bool CommandShadowed,
    string? ResolvedCommandPath,
    string? TargetBinDirectory,
    string? ShadowingDirectory,
    string? ErrorCode = null);

/// <summary>
/// Pure PATH command-link decision rule matching <c>src/setup/command-link.ts</c>,
/// <c>macos/launcher/status-command-link-model.swift</c>, and all 20 shared golden cases
/// (<c>L1</c>..`L20`) in <c>test/fixtures/command-link/cases.json</c>, plus pure Windows
/// <c>AppExecutionAlias</c> / user-owned <c>%LOCALAPPDATA%\Browxai\bin</c> shim helpers
/// (RFC 0024 section 9; RFC 0028 section 6.4, W4).
/// </summary>
public static class CommandLinkModel
{
    public const string BinaryName = "browxai";
    public const string WindowsShimFileName = "browxai.cmd";
    public const string WindowsAliasFileName = "browxai.exe";
    public const string WindowsManagedShimMarker = ":: browxai-managed-shim-v1";
    public const string WindowsManagedShimWarningComment =
        ":: Interactive terminal use only. MCP client configs must invoke the .exe directly.";
    public const uint IoReparseTagAppExecLink = 0x8000001Bu;
    public const uint AppExecLinkVersion3 = 3u;
    public const string FallbackExportLine = "export PATH=\"$HOME/.local/bin:$PATH\"";
    public static readonly IReadOnlyList<string> DefaultWindowsPathExt = [".COM", ".EXE", ".BAT", ".CMD"];

    private static readonly string[] PosixTempRoots =
    [
        "/tmp",
        "/private/tmp",
        "/var/folders",
        "/private/var/folders",
    ];

    private const string AppWrapperSuffix = ".app/Contents/Resources/bin/browxai";
    private const string RuntimeLauncherSuffix = "/.browxai-runtime/bin/browxai";
    private const string NpmBinSuffix = "/node_modules/browxai/dist/cli.js";

    public static string WireValue(this CommandLinkIneligibleReason reason) => reason switch
    {
        CommandLinkIneligibleReason.EmptyEntry => "empty-entry",
        CommandLinkIneligibleReason.RelativeEntry => "relative-entry",
        CommandLinkIneligibleReason.Missing => "missing",
        CommandLinkIneligibleReason.NotDirectory => "not-directory",
        CommandLinkIneligibleReason.TempDirectory => "temp-directory",
        CommandLinkIneligibleReason.AppBundle => "app-bundle",
        CommandLinkIneligibleReason.Workspace => "workspace",
        CommandLinkIneligibleReason.OtherOwner => "other-owner",
        CommandLinkIneligibleReason.WorldWritable => "world-writable",
        CommandLinkIneligibleReason.GroupWritable => "group-writable",
        CommandLinkIneligibleReason.AncestorWritable => "ancestor-writable",
        CommandLinkIneligibleReason.NotWritable => "not-writable",
        _ => throw new ArgumentOutOfRangeException(nameof(reason)),
    };

    public static string WireValue(this CommandLinkShadowReason reason) => reason switch
    {
        CommandLinkShadowReason.ShadowedByFile => "shadowed-by-file",
        CommandLinkShadowReason.ShadowedByForeignLink => "shadowed-by-foreign-link",
        CommandLinkShadowReason.ShadowedInUnsafeDirectory => "shadowed-in-unsafe-directory",
        _ => throw new ArgumentOutOfRangeException(nameof(reason)),
    };

    public static string WireValue(this CommandLinkPlacementReason reason) => reason switch
    {
        CommandLinkPlacementReason.LinkHomeDirectory => "link-home-directory",
        CommandLinkPlacementReason.LinkPathDirectory => "link-path-directory",
        CommandLinkPlacementReason.LinkHomebrewDirectory => "link-homebrew-directory",
        _ => throw new ArgumentOutOfRangeException(nameof(reason)),
    };

    public static bool Within(string path, string root)
    {
        if (string.IsNullOrEmpty(root)) return false;
        if (root == "/") return true;
        return string.Equals(path, root, StringComparison.Ordinal)
            || path.StartsWith(root + "/", StringComparison.Ordinal);
    }

    public static bool WithinWindowsPath(string path, string root)
    {
        if (string.IsNullOrEmpty(path) || string.IsNullOrEmpty(root)) return false;
        var normPath = path.Trim().TrimEnd('\\');
        var normRoot = root.Trim().TrimEnd('\\');
        if (normRoot.Length == 0) return false;
        return string.Equals(normPath, normRoot, StringComparison.OrdinalIgnoreCase)
            || normPath.StartsWith(normRoot + "\\", StringComparison.OrdinalIgnoreCase);
    }

    public static CommandLinkEligibility EvaluateEntryEligibility(
        PathEntryFacts facts,
        string home,
        string? workspace = null,
        string? bundle = null)
    {
        _ = home;
        if (string.IsNullOrEmpty(facts.Entry))
        {
            return CommandLinkEligibility.Ineligible(CommandLinkIneligibleReason.EmptyEntry);
        }
        if (!facts.Entry.StartsWith('/'))
        {
            return CommandLinkEligibility.Ineligible(CommandLinkIneligibleReason.RelativeEntry);
        }
        if (!facts.Exists)
        {
            return CommandLinkEligibility.Ineligible(CommandLinkIneligibleReason.Missing);
        }
        if (!facts.IsDirectory)
        {
            return CommandLinkEligibility.Ineligible(CommandLinkIneligibleReason.NotDirectory);
        }
        var dir = facts.Resolved;
        foreach (var tempRoot in PosixTempRoots)
        {
            if (Within(dir, tempRoot))
            {
                return CommandLinkEligibility.Ineligible(CommandLinkIneligibleReason.TempDirectory);
            }
        }
        if (!string.IsNullOrEmpty(bundle) && Within(dir, bundle))
        {
            return CommandLinkEligibility.Ineligible(CommandLinkIneligibleReason.AppBundle);
        }
        if (!string.IsNullOrEmpty(workspace) && Within(dir, workspace))
        {
            return CommandLinkEligibility.Ineligible(CommandLinkIneligibleReason.Workspace);
        }
        if (facts.Owner == CommandLinkDirOwner.Other)
        {
            return CommandLinkEligibility.Ineligible(CommandLinkIneligibleReason.OtherOwner);
        }
        if ((facts.Mode & 0b000_000_010) != 0) // 0o002
        {
            return CommandLinkEligibility.Ineligible(CommandLinkIneligibleReason.WorldWritable);
        }
        if ((facts.Mode & 0b000_010_000) != 0) // 0o020
        {
            return CommandLinkEligibility.Ineligible(CommandLinkIneligibleReason.GroupWritable);
        }
        if (facts.AncestorWritableByOther)
        {
            return CommandLinkEligibility.Ineligible(CommandLinkIneligibleReason.AncestorWritable);
        }
        if (!facts.Writable)
        {
            return CommandLinkEligibility.Ineligible(CommandLinkIneligibleReason.NotWritable);
        }
        return CommandLinkEligibility.Eligible;
    }

    public static CommandLinkOutcome DecideCommandLink(CommandLinkInput input)
    {
        ArgumentNullException.ThrowIfNull(input);
        var judged = new List<(PathEntryFacts Facts, CommandLinkEligibility Eligibility)>(input.Entries.Count);
        foreach (var entry in input.Entries)
        {
            judged.Add((entry, EvaluateEntryEligibility(entry, input.Home, input.Workspace, input.Bundle)));
        }

        var decision = FindFirstCommandDecision(judged)
            ?? (input.CaskManaged ? CommandLinkDecision.CaskManaged : null)
            ?? PickEligibleDirectory(judged, input.Home)
            ?? CommandLinkDecision.NoSafeDirectory(
                fallback: $"{input.Home}/.local/bin",
                exportLine: FallbackExportLine);

        var verdicts = judged
            .Select(j => new CommandLinkEntryVerdict(j.Facts.Entry, j.Eligibility))
            .ToList();
        return new CommandLinkOutcome(decision, verdicts);
    }

    public static bool IsOnPath(CommandLinkDecision decision) =>
        decision.Kind == CommandLinkDecisionKind.AlreadyLinked;

    public static bool IsShadowed(CommandLinkDecision decision) =>
        decision.Kind == CommandLinkDecisionKind.Shadowed;

    public static bool IsBrowxaiLinkTarget(string target, IReadOnlyList<string>? runtimeDirs = null)
    {
        if (string.IsNullOrEmpty(target)) return false;
        if (target.EndsWith(AppWrapperSuffix, StringComparison.Ordinal)) return true;
        if (target.EndsWith(RuntimeLauncherSuffix, StringComparison.Ordinal)) return true;
        if (target.EndsWith(NpmBinSuffix, StringComparison.Ordinal)) return true;
        if (runtimeDirs is not null)
        {
            foreach (var dir in runtimeDirs)
            {
                var clean = dir.TrimEnd('/');
                if (!string.IsNullOrEmpty(clean) && string.Equals(target, $"{clean}/bin/browxai", StringComparison.Ordinal))
                {
                    return true;
                }
            }
        }
        return false;
    }

    /// <summary>
    /// Build deterministic Windows <c>browxai.cmd</c> shim contents invoking a validated
    /// canonical absolute <c>.exe</c> path, stamped with <see cref="WindowsManagedShimMarker"/>
    /// and guarded with <c>setlocal DisableDelayedExpansion</c> so user-profile
    /// <c>DelayedExpansion=1</c> settings cannot expand <c>!VAR!</c> tokens in arguments.
    ///
    /// Security boundary (BatBadBut class): this <c>.cmd</c> shim is strictly for interactive
    /// terminal use because <c>cmd.exe</c> re-parses <c>%*</c>. MCP client configs MUST NEVER
    /// point at <c>.cmd</c>/<c>.bat</c> shims; they always point directly at the canonical
    /// <c>.exe</c> (<see cref="McpClientsWindowsModel.ValidateBridgeExecutablePath"/> refuses scripts).
    /// Returns null if <paramref name="canonicalBridgeExePath"/> is invalid or contains unsafe cmd chars.
    /// </summary>
    public static string? BuildWindowsCmdShimContent(string? canonicalBridgeExePath)
    {
        var (canonical, err) = McpClientsWindowsModel.ValidateBridgeExecutablePath(canonicalBridgeExePath);
        if (err is not null || string.IsNullOrEmpty(canonical))
        {
            return null;
        }
        if (canonical.IndexOfAny(['"', '%', '!', '&', '|', '<', '>', '^', '\r', '\n']) >= 0)
        {
            return null;
        }
        return $"@echo off\r\n{WindowsManagedShimMarker}\r\n{WindowsManagedShimWarningComment}\r\nsetlocal DisableDelayedExpansion\r\n\"{canonical}\" %*\r\n";
    }

    /// <summary>
    /// True ONLY when <paramref name="content"/> is a Browxai-managed <c>browxai.cmd</c> shim
    /// carrying <see cref="WindowsManagedShimMarker"/>. Foreign scripts never match, so
    /// Browxai never overwrites or removes them.
    /// </summary>
    public static bool IsManagedWindowsCmdShim(string? content)
    {
        if (string.IsNullOrEmpty(content)) return false;
        var normalized = NormalizeLineEndings(content);
        var lines = normalized.Split('\n');
        return lines.Length >= 3
            && string.Equals(lines[0].Trim(), "@echo off", StringComparison.OrdinalIgnoreCase)
            && string.Equals(lines[1].Trim(), WindowsManagedShimMarker, StringComparison.Ordinal);
    }

    /// <summary>
    /// True ONLY when <paramref name="content"/> is a Browxai-managed <c>browxai.cmd</c> shim
    /// whose full normalized content matches <see cref="BuildWindowsCmdShimContent"/> for
    /// <paramref name="canonicalBridgeExePath"/>. Stale shims pointing at an older/moved copy
    /// or missing <c>setlocal DisableDelayedExpansion</c> return false so inspection reports
    /// repair needed.
    /// </summary>
    public static bool IsCurrentManagedWindowsCmdShim(string? content, string? canonicalBridgeExePath)
    {
        if (string.IsNullOrEmpty(content)) return false;
        var expected = BuildWindowsCmdShimContent(canonicalBridgeExePath);
        if (string.IsNullOrEmpty(expected)) return false;
        return string.Equals(
            NormalizeLineEndings(content),
            NormalizeLineEndings(expected),
            StringComparison.Ordinal);
    }

    /// <summary>
    /// Parse a Windows <c>PATHEXT</c> string into normalized uppercase extensions (with leading dot)
    /// in lookup precedence order, falling back to <see cref="DefaultWindowsPathExt"/> when absent.
    /// </summary>
    public static IReadOnlyList<string> ParseWindowsPathExt(string? rawPathExt)
    {
        var result = new List<string>();
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        if (!string.IsNullOrWhiteSpace(rawPathExt))
        {
            foreach (var part in rawPathExt.Split(';', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
            {
                var trimmed = part.Trim();
                if (trimmed.Length == 0) continue;
                var ext = trimmed.StartsWith('.') ? trimmed : "." + trimmed;
                if (ext.Length < 2 || ext.IndexOfAny(['\\', '/', ':', '*', '?', '"', '<', '>', '|']) >= 0)
                {
                    continue;
                }
                var upper = ext.ToUpperInvariant();
                if (seen.Add(upper))
                {
                    result.Add(upper);
                }
            }
        }
        return result.Count > 0 ? result : DefaultWindowsPathExt;
    }

    /// <summary>
    /// Parse a Win32 <c>REPARSE_DATA_BUFFER</c> returned by <c>FSCTL_GET_REPARSE_POINT</c>
    /// for an MSIX <c>IO_REPARSE_TAG_APPEXECLINK</c> (<c>0x8000001B</c>) execution alias.
    /// Returns false for any other reparse tag, truncated buffer, or unsupported version.
    /// </summary>
    public static bool TryParseAppExecLinkReparseBuffer(ReadOnlySpan<byte> buffer, out WindowsAppExecLinkData? data)
    {
        data = null;
        if (buffer.Length < 12)
        {
            return false;
        }
        var tag = System.Buffers.Binary.BinaryPrimitives.ReadUInt32LittleEndian(buffer[..4]);
        if (tag != IoReparseTagAppExecLink)
        {
            return false;
        }
        var dataLength = System.Buffers.Binary.BinaryPrimitives.ReadUInt16LittleEndian(buffer.Slice(4, 2));
        if (dataLength < 4 || 8 + dataLength > buffer.Length)
        {
            return false;
        }
        var payload = buffer.Slice(8, dataLength);
        var version = System.Buffers.Binary.BinaryPrimitives.ReadUInt32LittleEndian(payload[..4]);
        if (version != AppExecLinkVersion3)
        {
            return false;
        }
        var strBytes = payload[4..];
        if ((strBytes.Length & 1) != 0)
        {
            return false;
        }

        var parts = new List<string>(3);
        var offset = 0;
        while (offset < strBytes.Length && parts.Count < 3)
        {
            var start = offset;
            var foundNull = false;
            while (offset + 1 < strBytes.Length)
            {
                var ch = System.Buffers.Binary.BinaryPrimitives.ReadUInt16LittleEndian(strBytes.Slice(offset, 2));
                if (ch == 0)
                {
                    var seg = System.Text.Encoding.Unicode.GetString(strBytes.Slice(start, offset - start));
                    parts.Add(seg);
                    offset += 2;
                    foundNull = true;
                    break;
                }
                offset += 2;
            }
            if (!foundNull)
            {
                return false;
            }
        }

        if (parts.Count != 3
            || string.IsNullOrWhiteSpace(parts[0])
            || string.IsNullOrWhiteSpace(parts[1])
            || string.IsNullOrWhiteSpace(parts[2]))
        {
            return false;
        }

        data = new WindowsAppExecLinkData(version, parts[0], parts[1], parts[2]);
        return true;
    }

    /// <summary>
    /// Encode a synthetic <c>IO_REPARSE_TAG_APPEXECLINK</c> v3 reparse buffer for testing.
    /// </summary>
    public static byte[] BuildAppExecLinkReparseBuffer(
        string packageFamilyName,
        string appUserModelId,
        string targetExecutablePath)
    {
        var pfnBytes = System.Text.Encoding.Unicode.GetBytes(packageFamilyName + "\0");
        var aumidBytes = System.Text.Encoding.Unicode.GetBytes(appUserModelId + "\0");
        var targetBytes = System.Text.Encoding.Unicode.GetBytes(targetExecutablePath + "\0");
        var dataLen = 4 + pfnBytes.Length + aumidBytes.Length + targetBytes.Length;
        var buf = new byte[8 + dataLen];
        System.Buffers.Binary.BinaryPrimitives.WriteUInt32LittleEndian(buf.AsSpan(0, 4), IoReparseTagAppExecLink);
        System.Buffers.Binary.BinaryPrimitives.WriteUInt16LittleEndian(buf.AsSpan(4, 2), checked((ushort)dataLen));
        System.Buffers.Binary.BinaryPrimitives.WriteUInt16LittleEndian(buf.AsSpan(6, 2), 0);
        System.Buffers.Binary.BinaryPrimitives.WriteUInt32LittleEndian(buf.AsSpan(8, 4), AppExecLinkVersion3);
        var pos = 12;
        pfnBytes.CopyTo(buf, pos);
        pos += pfnBytes.Length;
        aumidBytes.CopyTo(buf, pos);
        pos += aumidBytes.Length;
        targetBytes.CopyTo(buf, pos);
        return buf;
    }

    /// <summary>
    /// Check whether <paramref name="targetDir"/> is already present in a semicolon-delimited
    /// Windows <c>PATH</c> string (case-insensitive, ignoring quotes and trailing backslashes).
    /// When <paramref name="expandEntry"/> is provided, also checks expanded entries so an
    /// existing <c>%LOCALAPPDATA%\Browxai\bin</c> entry is recognized without expanding it.
    /// </summary>
    public static bool WindowsPathContainsDirectory(
        string? pathValue,
        string targetDir,
        Func<string, string>? expandEntry = null)
    {
        if (string.IsNullOrWhiteSpace(pathValue) || string.IsNullOrWhiteSpace(targetDir))
        {
            return false;
        }
        var cleanTarget = NormalizeWindowsPathEntry(targetDir);
        if (cleanTarget.Length == 0) return false;
        foreach (var raw in pathValue.Split(';', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
        {
            var entry = NormalizeWindowsPathEntry(raw);
            if (string.Equals(entry, cleanTarget, StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
            if (expandEntry is not null && entry.Contains('%'))
            {
                var expanded = NormalizeWindowsPathEntry(expandEntry(entry));
                if (string.Equals(expanded, cleanTarget, StringComparison.OrdinalIgnoreCase))
                {
                    return true;
                }
            }
        }
        return false;
    }

    /// <summary>
    /// Append <paramref name="targetDir"/> to a user-scoped Windows <c>PATH</c> string when absent,
    /// preserving all existing raw <c>%VAR%</c> entries untouched and normalizing trailing semicolons.
    /// </summary>
    public static (string UpdatedPath, bool Changed) AppendDirectoryToUserPath(
        string? currentUserPath,
        string targetDir,
        Func<string, string>? expandEntry = null)
    {
        var cleanTarget = NormalizeWindowsPathEntry(targetDir);
        if (string.IsNullOrEmpty(cleanTarget))
        {
            return (currentUserPath ?? string.Empty, false);
        }
        if (WindowsPathContainsDirectory(currentUserPath, cleanTarget, expandEntry))
        {
            return (currentUserPath ?? string.Empty, false);
        }
        var existing = (currentUserPath ?? string.Empty).Trim();
        var trimmedTrailingSemis = existing.TrimEnd(';');
        if (trimmedTrailingSemis.Length == 0)
        {
            return (cleanTarget, true);
        }
        return ($"{trimmedTrailingSemis};{cleanTarget}", true);
    }

    /// <summary>
    /// Remove ONLY entries matching <paramref name="targetDir"/> from a user-scoped Windows
    /// <c>PATH</c> string, preserving every other entry (including unexpanded <c>%VAR%</c> entries)
    /// verbatim and in original order.
    /// </summary>
    public static (string UpdatedPath, bool Changed) RemoveDirectoryFromUserPath(
        string? currentUserPath,
        string targetDir,
        Func<string, string>? expandEntry = null)
    {
        if (string.IsNullOrWhiteSpace(currentUserPath) || string.IsNullOrWhiteSpace(targetDir))
        {
            return (currentUserPath ?? string.Empty, false);
        }
        var cleanTarget = NormalizeWindowsPathEntry(targetDir);
        if (cleanTarget.Length == 0)
        {
            return (currentUserPath, false);
        }

        var parts = currentUserPath.Split(';');
        var kept = new List<string>(parts.Length);
        var removedAny = false;
        foreach (var raw in parts)
        {
            var entry = NormalizeWindowsPathEntry(raw);
            var matches = entry.Length > 0 && string.Equals(entry, cleanTarget, StringComparison.OrdinalIgnoreCase);
            if (!matches && expandEntry is not null && entry.Contains('%'))
            {
                var expanded = NormalizeWindowsPathEntry(expandEntry(entry));
                matches = string.Equals(expanded, cleanTarget, StringComparison.OrdinalIgnoreCase);
            }
            if (matches)
            {
                removedAny = true;
                continue;
            }
            if (!string.IsNullOrWhiteSpace(raw))
            {
                kept.Add(raw.Trim());
            }
        }
        if (!removedAny)
        {
            return (currentUserPath, false);
        }
        return (string.Join(';', kept), true);
    }

    private static string NormalizeLineEndings(string text) =>
        text.Replace("\r\n", "\n", StringComparison.Ordinal).Replace('\r', '\n');

    private static string NormalizeWindowsPathEntry(string raw) =>
        raw.Trim().Trim('"').TrimEnd('\\');

    /// <summary>
    /// Reject system roots, temporary folders, and workspace paths as Windows command-link targets.
    /// </summary>
    public static bool IsForbiddenWindowsTargetDirectory(
        string candidateDir,
        string? windowsDir,
        string? programFilesDir,
        string? tempDir,
        string? workspaceDir)
    {
        var canonical = OperatorChannelProtocol.CanonicalizeWindowsPath(candidateDir.Trim().TrimEnd('\\'));
        if (canonical is null) return true;
        if (!string.IsNullOrWhiteSpace(windowsDir) && WithinWindowsPath(canonical, windowsDir)) return true;
        if (!string.IsNullOrWhiteSpace(programFilesDir) && WithinWindowsPath(canonical, programFilesDir)) return true;
        if (!string.IsNullOrWhiteSpace(tempDir) && WithinWindowsPath(canonical, tempDir)) return true;
        if (!string.IsNullOrWhiteSpace(workspaceDir) && WithinWindowsPath(canonical, workspaceDir)) return true;
        return false;
    }

    private static CommandLinkDecision? FindFirstCommandDecision(
        IReadOnlyList<(PathEntryFacts Facts, CommandLinkEligibility Eligibility)> judged)
    {
        foreach (var (facts, eligibility) in judged)
        {
            if (!facts.Entry.StartsWith('/') || !facts.Exists || !facts.IsDirectory) continue;
            var dir = facts.Resolved;
            switch (facts.Command.Kind)
            {
                case CommandAtEntryKind.None:
                    continue;
                case CommandAtEntryKind.File:
                    return CommandLinkDecision.Shadowed(CommandLinkShadowReason.ShadowedByFile, dir);
                case CommandAtEntryKind.Link:
                    switch (facts.Command.TargetKind)
                    {
                        case CommandLinkTargetKind.This:
                            return CommandLinkDecision.AlreadyLinked(dir);
                        case CommandLinkTargetKind.Foreign:
                            return CommandLinkDecision.Shadowed(CommandLinkShadowReason.ShadowedByForeignLink, dir);
                        case CommandLinkTargetKind.Browxai:
                            if (!eligibility.IsEligible)
                            {
                                return CommandLinkDecision.Shadowed(CommandLinkShadowReason.ShadowedInUnsafeDirectory, dir);
                            }
                            return CommandLinkDecision.Replace(dir, facts.Command.Target ?? string.Empty);
                    }
                    break;
            }
        }
        return null;
    }

    private static CommandLinkDecision? PickEligibleDirectory(
        IReadOnlyList<(PathEntryFacts Facts, CommandLinkEligibility Eligibility)> judged,
        string home)
    {
        var eligible = judged.Where(j => j.Eligibility.IsEligible).Select(j => j.Facts).ToList();
        var inHome = eligible.FirstOrDefault(f =>
            f.Owner == CommandLinkDirOwner.User && !f.HomebrewBin && Within(f.Resolved, home));
        if (inHome is not null)
        {
            return CommandLinkDecision.Link(CommandLinkPlacementReason.LinkHomeDirectory, inHome.Resolved);
        }
        var other = eligible.FirstOrDefault(f => !f.HomebrewBin);
        if (other is not null)
        {
            return CommandLinkDecision.Link(CommandLinkPlacementReason.LinkPathDirectory, other.Resolved);
        }
        var brew = eligible.FirstOrDefault();
        if (brew is not null)
        {
            return CommandLinkDecision.Link(CommandLinkPlacementReason.LinkHomebrewDirectory, brew.Resolved);
        }
        return null;
    }
}
