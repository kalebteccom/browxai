#nullable enable

using System;
using System.IO;
using System.Linq;
using System.Runtime.Versioning;
using System.Security.AccessControl;
using System.Security.Principal;
using Browxai.Platform.Windows;
using Xunit;

namespace Browxai.Core.Tests;

/// <summary>
/// <c>ReplaceFileW</c> documents two failures (1176, 1177) that leave nothing at the target path.
/// Each test puts the disk in that state and checks that the content is still there afterwards.
/// </summary>
public sealed class PrivateFileReplaceRecoveryTests
{
    private const int UnableToMoveReplacement = 1176;
    private const int UnableToMoveReplacement2 = 1177;

    [WindowsOnlyFact]
    [SupportedOSPlatform("windows")]
    public void CompletesTheReplacementWhenTheTargetWasMovedAway() => WithFiles((target, backup, sid) =>
    {
        var result = WindowsSecurityPrimitives.WritePrivateFileAtomicWithBackupInternal(
            target,
            backup,
            "new"u8,
            sid,
            replaceFileOverride: (current, _, to) =>
            {
                File.Move(current, to!);
                return UnableToMoveReplacement2;
            });

        Assert.Equal(PostReplaceDaclOutcomeKind.Succeeded, result.Kind);
        Assert.Equal("new", File.ReadAllText(target));
        Assert.Equal("old", File.ReadAllText(backup));
    });

    [WindowsOnlyFact]
    [SupportedOSPlatform("windows")]
    public void RestoresTheExplicitBackupWhenTheReplacementCannotMove() => WithFiles((target, backup, sid) =>
    {
        FileStream? held = null;
        try
        {
            Assert.Throws<IOException>(() => WindowsSecurityPrimitives.WritePrivateFileAtomicWithBackupInternal(
                target,
                backup,
                "new"u8,
                sid,
                requireParentDpDacl: false,
                explicitDpBackupBytes: "old"u8.ToArray(),
                preserveTargetDacl: true,
                replaceFileOverride: (current, replacement, _) =>
                {
                    File.Delete(current);
                    held = new FileStream(replacement, FileMode.Open, FileAccess.Read, FileShare.Read);
                    return UnableToMoveReplacement;
                }));
        }
        finally
        {
            held?.Dispose();
        }

        Assert.Equal("old", File.ReadAllText(target));
    });

    [WindowsOnlyFact]
    [SupportedOSPlatform("windows")]
    public void KeepsTheNewContentWhenThereIsNoBackupToRestore() => WithFiles((target, _, sid) =>
    {
        FileStream? held = null;
        try
        {
            Assert.Throws<IOException>(() => WindowsSecurityPrimitives.WritePrivateFileAtomicWithBackupInternal(
                target,
                null,
                "new"u8,
                sid,
                replaceFileOverride: (current, replacement, _) =>
                {
                    File.Delete(current);
                    held = new FileStream(replacement, FileMode.Open, FileAccess.Read, FileShare.Read);
                    return UnableToMoveReplacement;
                }));
        }
        finally
        {
            held?.Dispose();
        }

        var kept = Assert.Single(Directory.EnumerateFiles(Path.GetDirectoryName(target)!).ToList());
        Assert.Equal("new", File.ReadAllText(kept));
    });

    [WindowsOnlyFact]
    [SupportedOSPlatform("windows")]
    public void KeepsTheOriginalDaclWhenAMoveCompletesTheReplacement() => WithFiles((target, backup, sid) =>
    {
        // A file made by another app: readable by Users, unlike the owner-only temp file.
        File.Delete(target);
        var shared = new FileSecurity();
        shared.SetOwner(new SecurityIdentifier(sid));
        shared.SetAccessRuleProtection(isProtected: true, preserveInheritance: false);
        shared.AddAccessRule(new FileSystemAccessRule(new SecurityIdentifier(sid), FileSystemRights.FullControl, AccessControlType.Allow));
        shared.AddAccessRule(new FileSystemAccessRule(
            new SecurityIdentifier(WellKnownSidType.BuiltinUsersSid, null),
            FileSystemRights.Read,
            AccessControlType.Allow));
        using (var stream = new FileInfo(target).Create(
            FileMode.CreateNew,
            FileSystemRights.FullControl,
            FileShare.None,
            4096,
            FileOptions.None,
            shared))
        {
            stream.Write("old"u8);
        }
        var before = WindowsSecurityPrimitives.ReadPathOwnerAndDaclSddl(target);

        var result = WindowsSecurityPrimitives.WritePrivateFileAtomicWithBackupInternal(
            target,
            backup,
            "new"u8,
            sid,
            requireParentDpDacl: false,
            explicitDpBackupBytes: "old"u8.ToArray(),
            preserveTargetDacl: true,
            replaceFileOverride: (current, _, _) =>
            {
                File.Delete(current);
                return UnableToMoveReplacement;
            });

        Assert.Equal(PostReplaceDaclOutcomeKind.Succeeded, result.Kind);
        Assert.Equal("new", File.ReadAllText(target));
        Assert.Equal(before, WindowsSecurityPrimitives.ReadPathOwnerAndDaclSddl(target));
    });

    [SupportedOSPlatform("windows")]
    private static void WithFiles(Action<string, string, string> body)
    {
        var root = Path.Combine(GoldenFixtures.GetCanonicalTempPath(), $"browxai-replace-{Guid.NewGuid():N}");
        var sid = WindowsSecurityPrimitives.GetCurrentUserSid();
        WindowsSecurityPrimitives.CreatePrivateDirectory(root, sid);
        try
        {
            var target = Path.Combine(root, "settings.json");
            WindowsSecurityPrimitives.WritePrivateFileAtomic(target, "old"u8, sid);
            body(target, target + ".bak", sid);
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }
}
