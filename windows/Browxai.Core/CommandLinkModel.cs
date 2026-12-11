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
    CanInstallUserBinShim,
    Shadowed,
    Unavailable,
}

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
    public const string FallbackExportLine = "export PATH=\"$HOME/.local/bin:$PATH\"";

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
    /// so later upgrades/checks distinguish Browxai-managed shims from foreign user scripts.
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
        return $"@echo off\r\n{WindowsManagedShimMarker}\r\n\"{canonical}\" %*\r\n";
    }

    /// <summary>
    /// True ONLY when <paramref name="content"/> is a Browxai-managed <c>browxai.cmd</c> shim
    /// carrying <see cref="WindowsManagedShimMarker"/>. Foreign scripts never match, so
    /// Browxai never overwrites them.
    /// </summary>
    public static bool IsManagedWindowsCmdShim(string? content)
    {
        if (string.IsNullOrEmpty(content)) return false;
        var normalized = content.Replace("\r\n", "\n", StringComparison.Ordinal);
        var lines = normalized.Split('\n');
        return lines.Length >= 3
            && string.Equals(lines[0].Trim(), "@echo off", StringComparison.OrdinalIgnoreCase)
            && string.Equals(lines[1].Trim(), WindowsManagedShimMarker, StringComparison.Ordinal);
    }

    /// <summary>
    /// Check whether <paramref name="targetDir"/> is already present in a semicolon-delimited
    /// Windows <c>PATH</c> string (case-insensitive, ignoring quotes and trailing backslashes).
    /// </summary>
    public static bool WindowsPathContainsDirectory(string? pathValue, string targetDir)
    {
        if (string.IsNullOrWhiteSpace(pathValue) || string.IsNullOrWhiteSpace(targetDir))
        {
            return false;
        }
        var cleanTarget = targetDir.Trim().Trim('"').TrimEnd('\\');
        if (cleanTarget.Length == 0) return false;
        foreach (var raw in pathValue.Split(';', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
        {
            var entry = raw.Trim().Trim('"').TrimEnd('\\');
            if (string.Equals(entry, cleanTarget, StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
        }
        return false;
    }

    /// <summary>
    /// Append <paramref name="targetDir"/> to a user-scoped Windows <c>PATH</c> string when absent,
    /// returning the updated string and whether it changed.
    /// </summary>
    public static (string UpdatedPath, bool Changed) AppendDirectoryToUserPath(string? currentUserPath, string targetDir)
    {
        var cleanTarget = targetDir.Trim().Trim('"').TrimEnd('\\');
        if (string.IsNullOrEmpty(cleanTarget))
        {
            return (currentUserPath ?? string.Empty, false);
        }
        if (WindowsPathContainsDirectory(currentUserPath, cleanTarget))
        {
            return (currentUserPath ?? string.Empty, false);
        }
        var existing = (currentUserPath ?? string.Empty).Trim();
        if (existing.Length == 0)
        {
            return (cleanTarget, true);
        }
        var separator = existing.EndsWith(';') ? string.Empty : ";";
        return ($"{existing}{separator}{cleanTarget}", true);
    }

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
