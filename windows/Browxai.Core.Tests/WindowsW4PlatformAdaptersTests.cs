#nullable enable

using System;
using System.IO;
using System.Text;
using System.Threading.Tasks;
using Browxai.Core;
using Browxai.Platform.Windows;
using Xunit;

namespace Browxai.Core.Tests;

public sealed class WindowsW4PlatformAdaptersTests
{
    private sealed class StubUserPathStore(string machinePath, string userPath) : IWindowsUserPathStore
    {
        public string MachinePath { get; } = machinePath;
        public string UserPath { get; private set; } = userPath;
        public int UserPathWriteCount { get; private set; }

        public string GetMachinePath() => MachinePath;
        public string GetUserPath() => UserPath;
        public bool SetUserPath(string newUserPath)
        {
            UserPath = newUserPath;
            UserPathWriteCount++;
            return true;
        }
    }

    private sealed class StubPathResolver : IWindowsPathResolver
    {
        public PathResolutionResult ResolveFinalCanonicalPath(string rawPath) =>
            PathResolutionResult.Success(rawPath, traversedReparsePoint: false);

        public PathResolutionResult ResolveStrictNoReparsePath(string rawPath, int ancestorCheckDepth = 3) =>
            PathResolutionResult.Success(rawPath, traversedReparsePoint: false);
    }

    private static string CreateTempSandbox(string prefix)
    {
        var root = Path.Combine(GoldenFixtures.GetCanonicalTempPath(), $"browxai-w4-{prefix}-{Guid.NewGuid():N}");
        Directory.CreateDirectory(root);
        return root;
    }

    [Fact]
    public async Task SetupRecordFileAdapterCreatesMergesPreservesCliDraftsAndEnforcesDpAcl()
    {
        var sandbox = CreateTempSandbox("setup-record");
        try
        {
            var recordPath = Path.Combine(sandbox, "browxai", SetupRecordModel.FileName);
            var finishLaterPath = Path.Combine(sandbox, "state", SetupRecordFileAdapter.FinishLaterFileName);
            var adapter = new SetupRecordFileAdapter(recordPath, finishLaterPath);

            // Absent initially.
            Assert.Equal(SetupRecordReadState.Absent, adapter.ReadCurrent().State);
            Assert.False(adapter.ReadFinishLaterFlag());

            // First write from CLI writes deviceKind + cli draft.
            var cliWrite = await adapter.MergeAndWriteAsync(new SetupRecordUpdate(
                By: SetupWriter.Cli,
                At: "2026-12-11T10:00:00Z",
                DeviceKind: SetupDeviceKind.Personal,
                Draft: SetupDraftChange.Set(new SetupDraft(SetupStepId.Browser))));
            Assert.True(cliWrite.Ok, cliWrite.ErrorCode);

            // App write sets language + app draft while preserving CLI deviceKind and CLI draft!
            var appWrite = await adapter.MergeAndWriteAsync(new SetupRecordUpdate(
                By: SetupWriter.App,
                At: "2026-12-11T10:05:00Z",
                Language: SetupLanguageChange.Set(SetupLanguage.Es),
                Draft: SetupDraftChange.Set(new SetupDraft(SetupStepId.Clients, SelectedClients: ["claude-desktop"]))));
            Assert.True(appWrite.Ok, appWrite.ErrorCode);

            var readBack = adapter.ReadCurrent();
            Assert.Equal(SetupRecordReadState.Ok, readBack.State);
            Assert.Equal(SetupDeviceKind.Personal, readBack.Record!.DeviceKind!.Value);
            Assert.Equal(SetupLanguage.Es, readBack.Record.Language!.Value);
            Assert.Equal(SetupStepId.Browser, readBack.Record.Drafts![SetupSurface.Cli].Step);
            Assert.Equal(["claude-desktop"], readBack.Record.Drafts![SetupSurface.App].SelectedClients);

            // Finish-later flag round-trip.
            Assert.True(await adapter.WriteFinishLaterFlagAsync(true));
            Assert.True(adapter.ReadFinishLaterFlag());
            Assert.True(await adapter.WriteFinishLaterFlagAsync(false));
            Assert.False(adapter.ReadFinishLaterFlag());

            // Live Windows owner-only D:P ACL verification via Win32 EqualSid validators.
            if (OperatingSystem.IsWindows())
            {
                var sid = WindowsSecurityPrimitives.GetCurrentUserSid();
                Assert.True(WindowsSecurityPrimitives.VerifyPathNoReparseAndOwnerDacl(recordPath, sid));
                Assert.True(WindowsSecurityPrimitives.VerifyPathNoReparseAndOwnerDacl(finishLaterPath, sid));
            }
        }
        finally
        {
            try { Directory.Delete(sandbox, recursive: true); } catch { }
        }
    }

    [Fact]
    public async Task SetupRecordFileAdapterFailsClosedOnUnsupportedVersionAndBacksUpCorruptFile()
    {
        var sandbox = CreateTempSandbox("setup-failclosed");
        try
        {
            var dir = Path.Combine(sandbox, "browxai");
            var recordPath = Path.Combine(dir, SetupRecordModel.FileName);
            var finishLaterPath = Path.Combine(sandbox, "state", SetupRecordFileAdapter.FinishLaterFileName);
            var adapter = new SetupRecordFileAdapter(recordPath, finishLaterPath);

            // 1. Seed a valid v1 record first so directory has owner-only D:P ACL, then write future v99 bytes.
            Assert.True((await adapter.MergeAndWriteAsync(new SetupRecordUpdate(
                By: SetupWriter.App, At: "2026-12-11T10:00:00Z"))).Ok);
            var futureBytes = Encoding.UTF8.GetBytes("{\"version\":99,\"futureField\":true}\n");
            File.WriteAllBytes(recordPath, futureBytes);

            var futureRead = adapter.ReadCurrent();
            Assert.Equal(SetupRecordReadState.Ignored, futureRead.State);
            Assert.Equal("unsupported-version", futureRead.IgnoredReason);

            // Writing refuses fail-closed and preserves the future-version file untouched!
            var refused = await adapter.MergeAndWriteAsync(new SetupRecordUpdate(
                By: SetupWriter.App,
                At: "2026-12-11T10:01:00Z",
                Language: SetupLanguageChange.Set(SetupLanguage.En)));
            Assert.False(refused.Ok);
            Assert.Equal("unsupported-version", refused.ErrorCode);
            Assert.Equal(futureBytes, File.ReadAllBytes(recordPath));

            // 2. Corrupt JSON is ignored on read, backed up, and cleanly replaced on next write.
            File.WriteAllBytes(recordPath, Encoding.UTF8.GetBytes("{corrupt-json"));
            var badRead = adapter.ReadCurrent();
            Assert.Equal(SetupRecordReadState.Ignored, badRead.State);
            Assert.Equal("malformed", badRead.IgnoredReason);

            var recovered = await adapter.MergeAndWriteAsync(new SetupRecordUpdate(
                By: SetupWriter.App,
                At: "2026-12-11T10:02:00Z",
                Language: SetupLanguageChange.Set(SetupLanguage.En)));
            Assert.True(recovered.Ok, recovered.ErrorCode);
            Assert.NotNull(recovered.BackupPath);
            Assert.True(File.Exists(recovered.BackupPath!));
            Assert.Equal(SetupRecordReadState.Ok, adapter.ReadCurrent().State);
        }
        finally
        {
            try { Directory.Delete(sandbox, recursive: true); } catch { }
        }
    }

    [Fact]
    public void WindowsCommandLinkAdapterDetectsAliasInstallsSafeUserShimAndRefusesForeignOverwrite()
    {
        var sandbox = CreateTempSandbox("cmd-link");
        try
        {
            var localAppData = Path.Combine(sandbox, "LocalAppData");
            var windowsApps = Path.Combine(localAppData, "Microsoft", "WindowsApps");
            var appBin = Path.Combine(sandbox, "App", "Resources", "bin");
            Directory.CreateDirectory(windowsApps);
            Directory.CreateDirectory(appBin);
            var fakeLauncherExe = Path.Combine(appBin, "browxai.exe");
            File.WriteAllBytes(fakeLauncherExe, [0x4D, 0x5A]);

            // Use explicit non-overlapping system/temp roots so the sandbox simulates real %LOCALAPPDATA%.
            var pathStore = new StubUserPathStore(machinePath: @"C:\Windows\System32", userPath: windowsApps);
            var adapter = new WindowsCommandLinkAdapter(
                localAppDataDir: localAppData,
                windowsDir: @"C:\Windows",
                programFilesDir: @"C:\Program Files",
                tempDir: @"C:\NonMatchingTempRoot",
                pathStore: pathStore,
                pathResolver: new StubPathResolver());

            // 1. Fresh state: no alias and no shim -> CanInstallUserBinShim.
            var fresh = adapter.Inspect(fakeLauncherExe);
            Assert.Equal(WindowsCommandLinkStatusKind.CanInstallUserBinShim, fresh.Kind);
            Assert.False(fresh.CommandOnPath);
            Assert.False(fresh.CommandShadowed);

            // 2. Install creates managed browxai.cmd under %LOCALAPPDATA%\Browxai\bin and updates ONLY User PATH.
            var installed = adapter.InstallUserCommandLink(fakeLauncherExe);
            Assert.True(installed.Ok, installed.ErrorCode);
            Assert.True(installed.Changed);
            Assert.True(installed.UserPathUpdated);
            Assert.Equal(1, pathStore.UserPathWriteCount);
            Assert.True(CommandLinkModel.WindowsPathContainsDirectory(pathStore.UserPath, adapter.UserBinDir!));
            Assert.True(CommandLinkModel.IsManagedWindowsCmdShim(File.ReadAllText(installed.InstalledPath!)));

            if (OperatingSystem.IsWindows())
            {
                var sid = WindowsSecurityPrimitives.GetCurrentUserSid();
                Assert.True(WindowsSecurityPrimitives.VerifyPathNoReparseAndOwnerDacl(installed.InstalledPath!, sid));
            }

            // Re-inspecting reports UserBinShimReady; re-installing is an idempotent no-op.
            var afterInstall = adapter.Inspect(fakeLauncherExe);
            Assert.Equal(WindowsCommandLinkStatusKind.UserBinShimReady, afterInstall.Kind);
            Assert.True(afterInstall.CommandOnPath);
            var secondInstall = adapter.InstallUserCommandLink(fakeLauncherExe);
            Assert.True(secondInstall.Ok);
            Assert.True(secondInstall.AlreadyInstalled);
            Assert.False(secondInstall.Changed);

            // 3. AppExecutionAlias in WindowsApps takes precedence when present.
            File.WriteAllBytes(Path.Combine(windowsApps, "browxai.exe"), [0x4D, 0x5A]);
            var withAlias = adapter.Inspect(fakeLauncherExe);
            Assert.Equal(WindowsCommandLinkStatusKind.AppExecutionAliasReady, withAlias.Kind);
            Assert.True(withAlias.CommandOnPath);
            File.Delete(Path.Combine(windowsApps, "browxai.exe"));

            // 4. Foreign script in UserBinDir is NEVER overwritten!
            const string foreignScript = "@echo off\r\necho custom user script\r\n";
            File.WriteAllText(installed.InstalledPath!, foreignScript);
            var foreignInspect = adapter.Inspect(fakeLauncherExe);
            Assert.Equal(WindowsCommandLinkStatusKind.Shadowed, foreignInspect.Kind);
            Assert.True(foreignInspect.CommandShadowed);

            var foreignAttempt = adapter.InstallUserCommandLink(fakeLauncherExe);
            Assert.False(foreignAttempt.Ok);
            Assert.Equal(foreignScript, File.ReadAllText(installed.InstalledPath!));

            // 5. Foreign binary earlier on PATH shadows and refuses install.
            var foreignDir = Path.Combine(sandbox, "ForeignTools");
            Directory.CreateDirectory(foreignDir);
            File.WriteAllBytes(Path.Combine(foreignDir, "browxai.exe"), [0x4D, 0x5A]);
            var shadowedStore = new StubUserPathStore(machinePath: foreignDir, userPath: windowsApps);
            var shadowedAdapter = new WindowsCommandLinkAdapter(
                localAppDataDir: Path.Combine(sandbox, "LocalAppData2"),
                windowsDir: @"C:\Windows",
                programFilesDir: @"C:\Program Files",
                tempDir: @"C:\NonMatchingTempRoot",
                pathStore: shadowedStore,
                pathResolver: new StubPathResolver());
            var shadowed = shadowedAdapter.Inspect(fakeLauncherExe);
            Assert.Equal(WindowsCommandLinkStatusKind.Shadowed, shadowed.Kind);
            Assert.Equal(foreignDir, shadowed.ShadowingDirectory);
            var shadowedInstall = shadowedAdapter.InstallUserCommandLink(fakeLauncherExe);
            Assert.False(shadowedInstall.Ok);
            Assert.Equal("command-shadowed", shadowedInstall.ErrorCode);
            Assert.Equal(0, shadowedStore.UserPathWriteCount);

            // 6. Target inside tempDir or workspace is refused as unsafe-target-directory.
            var unsafeAdapter = new WindowsCommandLinkAdapter(
                localAppDataDir: localAppData,
                windowsDir: @"C:\Windows",
                programFilesDir: @"C:\Program Files",
                tempDir: sandbox,
                pathStore: new StubUserPathStore("", ""),
                pathResolver: new StubPathResolver());
            var unsafeInspect = unsafeAdapter.Inspect(fakeLauncherExe);
            Assert.Equal(WindowsCommandLinkStatusKind.Unavailable, unsafeInspect.Kind);
            Assert.Equal("unsafe-target-directory", unsafeInspect.ErrorCode);
        }
        finally
        {
            try { Directory.Delete(sandbox, recursive: true); } catch { }
        }
    }
}
