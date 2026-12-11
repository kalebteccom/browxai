#nullable enable

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.Versioning;
using System.Text;
using System.Threading.Tasks;
using Browxai.Core;
using Browxai.Platform.Windows;
using Xunit;

namespace Browxai.Core.Tests;

public sealed class WindowsW4PlatformAdaptersTests
{
    private const string SyntheticOwnPfn = "Browxai.Companion_0000000000000";
    private const string SyntheticForeignPfn = "Contoso.OtherTool_0000000000000";

    private sealed class FakeUserEnvironmentPathStore : IUserEnvironmentPathStore
    {
        public string MachinePath { get; set; }
        public bool MachinePathReadable { get; set; } = true;
        public string PathExt { get; set; }
        public bool UserPathExists { get; set; }
        public string UserPathRaw { get; set; }
        public UserEnvironmentPathValueKind UserPathKind { get; set; }
        public bool UserPathReadable { get; set; } = true;
        public int UserPathWriteCount { get; private set; }
        public int BroadcastCount { get; private set; }
        public bool FailWrites { get; set; }
        public string? FailErrorCode { get; set; }
        public int RemainingConcurrentInterruptions { get; set; }
        public string ConcurrentMutationSuffix { get; set; } = @";C:\ConcurrentTool";
        public UserEnvironmentPathValueKind? LastWrittenKind { get; private set; }

        public FakeUserEnvironmentPathStore(
            string machinePath = "",
            string userPath = "",
            bool userPathExists = true,
            UserEnvironmentPathValueKind valueKind = UserEnvironmentPathValueKind.ExpandString,
            string pathExt = ".COM;.EXE;.BAT;.CMD")
        {
            MachinePath = machinePath;
            UserPathRaw = userPath;
            UserPathExists = userPathExists;
            UserPathKind = valueKind;
            PathExt = pathExt;
        }

        public string GetMachinePath() => MachinePathReadable ? MachinePath : string.Empty;
        public UserEnvironmentPathSnapshot ReadMachinePathRaw() =>
            new(
                Exists: MachinePathReadable && !string.IsNullOrEmpty(MachinePath),
                RawValue: MachinePathReadable ? MachinePath : string.Empty,
                ValueKind: UserEnvironmentPathValueKind.ExpandString,
                Readable: MachinePathReadable);
        public string GetPathExt() => PathExt;

        public UserEnvironmentPathSnapshot ReadUserPathRaw() =>
            new(UserPathExists, UserPathRaw, UserPathKind, UserPathReadable);

        public UserEnvironmentPathWriteResult CompareAndWriteUserPath(
            UserEnvironmentPathSnapshot expectedSnapshot,
            string newRawValue,
            UserEnvironmentPathValueKind valueKind)
        {
            if (RemainingConcurrentInterruptions > 0)
            {
                RemainingConcurrentInterruptions--;
                UserPathRaw = string.IsNullOrEmpty(UserPathRaw)
                    ? ConcurrentMutationSuffix.TrimStart(';')
                    : UserPathRaw + ConcurrentMutationSuffix;
                UserPathExists = true;
                return UserEnvironmentPathWriteResult.ConcurrentModification;
            }
            if (FailWrites)
            {
                return UserEnvironmentPathWriteResult.Fail(FailErrorCode ?? "user-path-update-failed");
            }
            if (!UserPathReadable)
            {
                return UserEnvironmentPathWriteResult.Fail("user-path-unreadable");
            }
            if (UserPathExists != expectedSnapshot.Exists
                || UserPathKind != expectedSnapshot.ValueKind
                || !string.Equals(UserPathRaw, expectedSnapshot.RawValue, StringComparison.Ordinal))
            {
                return UserEnvironmentPathWriteResult.ConcurrentModification;
            }

            UserPathExists = true;
            UserPathRaw = newRawValue;
            UserPathKind = valueKind;
            LastWrittenKind = valueKind;
            UserPathWriteCount++;
            return UserEnvironmentPathWriteResult.Success;
        }

        public void BroadcastEnvironmentChange() => BroadcastCount++;
    }

    private sealed class FakeAppExecAliasInspector(Func<string, WindowsAppExecLinkData?> handler)
        : IWindowsAppExecutionAliasInspector
    {
        public WindowsAppExecLinkData? TryReadAppExecLink(string filePath) => handler(filePath);
    }

    private sealed class StubPathResolver : IWindowsPathResolver
    {
        public PathResolutionResult ResolveFinalCanonicalPath(string rawPath) =>
            PathResolutionResult.Success(rawPath, traversedReparsePoint: false);

        public PathResolutionResult ResolveStrictNoReparsePath(string rawPath, int ancestorCheckDepth = 3) =>
            PathResolutionResult.Success(rawPath, traversedReparsePoint: false);
    }

    private sealed class RefusingPrivateFileStore(string readErrorCode) : IPrivateSettingsFileStore
    {
        public int WriteCalls { get; private set; }

        public PrivateFileReadResult ReadBounded(string filePath, int maxBytes) =>
            PrivateFileReadResult.Failure(readErrorCode);

        public PrivateFileWriteResult WriteAtomicWithBackup(string filePath, string? backupPath, ReadOnlySpan<byte> data)
        {
            WriteCalls++;
            throw new UnauthorizedAccessException($"Write refused ({readErrorCode}).");
        }
    }

    private static string CreateTempSandbox(string prefix)
    {
        var root = Path.Combine(GoldenFixtures.GetCanonicalTempPath(), $"browxai-w4-{prefix}-{Guid.NewGuid():N}");
        Directory.CreateDirectory(root);
        return root;
    }

    [SupportedOSPlatform("windows")]
    private static void RunMklink(string flag, string linkPath, string targetPath)
    {
        var psi = new ProcessStartInfo("cmd.exe", $"/c mklink {flag} \"{linkPath}\" \"{targetPath}\"")
        {
            UseShellExecute = false,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            CreateNoWindow = true,
        };
        using var proc = Process.Start(psi)!;
        proc.WaitForExit(15000);
        Assert.Equal(0, proc.ExitCode);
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
    public async Task SetupRecordFileAdapterCrossProcessCompareBeforeWriteRetriesAndFailsClosedOnContention()
    {
        var sandbox = CreateTempSandbox("setup-cbw");
        try
        {
            var recordPath = Path.Combine(sandbox, "browxai", SetupRecordModel.FileName);
            var finishLaterPath = Path.Combine(sandbox, "state", SetupRecordFileAdapter.FinishLaterFileName);
            var baseAdapter = new SetupRecordFileAdapter(recordPath, finishLaterPath);

            // Seed initial record.
            Assert.True((await baseAdapter.MergeAndWriteAsync(new SetupRecordUpdate(
                By: SetupWriter.App,
                At: "2026-12-11T10:00:00Z"))).Ok);

            // 1. Concurrent CLI write occurs on attempt 0 right before compare-before-write:
            //    adapter detects SHA-256 change, retries, re-merges, and preserves BOTH CLI and App fields!
            var cliInjected = false;
            var retryAdapter = new SetupRecordFileAdapter(
                recordPath,
                finishLaterPath,
                fileStore: null,
                utcNowProvider: null,
                beforeCompareBeforeWriteHook: attempt =>
                {
                    if (attempt == 0 && !cliInjected)
                    {
                        cliInjected = true;
                        var cliRec = SetupRecordModel.Merge(
                            baseAdapter.ReadCurrent().Record,
                            new SetupRecordUpdate(
                                By: SetupWriter.Cli,
                                At: "2026-12-11T10:01:00Z",
                                DeviceKind: SetupDeviceKind.Server));
                        File.WriteAllBytes(recordPath, SetupRecordModel.Encode(cliRec));
                    }
                });

            var mergedRes = await retryAdapter.MergeAndWriteAsync(new SetupRecordUpdate(
                By: SetupWriter.App,
                At: "2026-12-11T10:02:00Z",
                Language: SetupLanguageChange.Set(SetupLanguage.Es)));
            Assert.True(mergedRes.Ok, mergedRes.ErrorCode);
            Assert.Equal(SetupDeviceKind.Server, mergedRes.Record!.DeviceKind!.Value);
            Assert.Equal(SetupLanguage.Es, mergedRes.Record.Language!.Value);

            // 2. Perpetual concurrent writes exhaust bounded retries and fail closed with file-changed-concurrently.
            var contendedAdapter = new SetupRecordFileAdapter(
                recordPath,
                finishLaterPath,
                fileStore: null,
                utcNowProvider: null,
                beforeCompareBeforeWriteHook: attempt =>
                {
                    var stamp = $"2026-12-11T10:03:0{attempt}Z";
                    var cliRec = SetupRecordModel.Merge(
                        baseAdapter.ReadCurrent().Record,
                        new SetupRecordUpdate(By: SetupWriter.Cli, At: stamp, DeviceKind: SetupDeviceKind.Personal));
                    File.WriteAllBytes(recordPath, SetupRecordModel.Encode(cliRec));
                });

            var failedRes = await contendedAdapter.MergeAndWriteAsync(new SetupRecordUpdate(
                By: SetupWriter.App,
                At: "2026-12-11T10:04:00Z",
                Language: SetupLanguageChange.Set(SetupLanguage.En)));
            Assert.False(failedRes.Ok);
            Assert.Equal("file-changed-concurrently", failedRes.ErrorCode);
        }
        finally
        {
            try { Directory.Delete(sandbox, recursive: true); } catch { }
        }
    }

    [Fact]
    public async Task SetupRecordFileAdapterFailsClosedOnUnsupportedVersionOversizeReparseHardlinkAndForeignOwner()
    {
        var sandbox = CreateTempSandbox("setup-failclosed");
        try
        {
            var dir = Path.Combine(sandbox, "browxai");
            var recordPath = Path.Combine(dir, SetupRecordModel.FileName);
            var finishLaterPath = Path.Combine(sandbox, "state", SetupRecordFileAdapter.FinishLaterFileName);
            var adapter = new SetupRecordFileAdapter(recordPath, finishLaterPath);

            // 1. Unsupported future version is never overwritten.
            Assert.True((await adapter.MergeAndWriteAsync(new SetupRecordUpdate(
                By: SetupWriter.App, At: "2026-12-11T10:00:00Z"))).Ok);
            var futureBytes = Encoding.UTF8.GetBytes("{\"version\":99,\"futureField\":true}\n");
            File.WriteAllBytes(recordPath, futureBytes);

            var futureRead = adapter.ReadCurrent();
            Assert.Equal(SetupRecordReadState.Ignored, futureRead.State);
            Assert.Equal("unsupported-version", futureRead.IgnoredReason);

            var refused = await adapter.MergeAndWriteAsync(new SetupRecordUpdate(
                By: SetupWriter.App,
                At: "2026-12-11T10:01:00Z",
                Language: SetupLanguageChange.Set(SetupLanguage.En)));
            Assert.False(refused.Ok);
            Assert.Equal("unsupported-version", refused.ErrorCode);
            Assert.Equal(futureBytes, File.ReadAllBytes(recordPath));

            // 2. Oversize file (> 64 KiB) fails closed without overwriting!
            var oversizeBytes = new byte[SetupRecordModel.MaxBytes + 128];
            Array.Fill(oversizeBytes, (byte)'x');
            File.WriteAllBytes(recordPath, oversizeBytes);
            var oversizeRead = adapter.ReadCurrent();
            Assert.Equal(SetupRecordReadState.Ignored, oversizeRead.State);
            Assert.Equal("file-too-large", oversizeRead.IgnoredReason);
            var oversizeWrite = await adapter.MergeAndWriteAsync(new SetupRecordUpdate(
                By: SetupWriter.App,
                At: "2026-12-11T10:01:30Z",
                Language: SetupLanguageChange.Set(SetupLanguage.En)));
            Assert.False(oversizeWrite.Ok);
            Assert.Equal("file-too-large", oversizeWrite.ErrorCode);
            Assert.Equal(oversizeBytes.Length, new FileInfo(recordPath).Length);

            // 3. Reparse point, hardlink, and foreign owner errors fail closed with zero writes!
            foreach (var secErr in new[] { "reparse-point-refused", "hardlink-refused", "file-owner-mismatch" })
            {
                var refusingStore = new RefusingPrivateFileStore(secErr);
                var guarded = new SetupRecordFileAdapter(recordPath, finishLaterPath, fileStore: refusingStore);
                var secRead = guarded.ReadCurrent();
                Assert.Equal(SetupRecordReadState.Ignored, secRead.State);
                Assert.Equal(secErr, secRead.IgnoredReason);
                var secWrite = await guarded.MergeAndWriteAsync(new SetupRecordUpdate(
                    By: SetupWriter.App,
                    At: "2026-12-11T10:01:45Z",
                    Language: SetupLanguageChange.Set(SetupLanguage.En)));
                Assert.False(secWrite.Ok);
                Assert.Equal(secErr, secWrite.ErrorCode);
                Assert.Equal(0, refusingStore.WriteCalls);
            }

            // 4. Corrupt JSON is ignored on read, backed up, and cleanly replaced on next write.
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

    [WindowsOnlyFact]
    [SupportedOSPlatform("windows")]
    public async Task LiveWin32SetupRecordAdapterRefusesJunctionHardlinkForeignOwnerAndOversize()
    {
        var sandbox = CreateTempSandbox("setup-win-sec");
        var realDir = Path.Combine(sandbox, "real");
        var juncDir = Path.Combine(sandbox, "junc");
        try
        {
            var realRecord = Path.Combine(realDir, SetupRecordModel.FileName);
            var finishLater = Path.Combine(sandbox, "state", SetupRecordFileAdapter.FinishLaterFileName);
            var realAdapter = new SetupRecordFileAdapter(realRecord, finishLater);

            var seedWrite = await realAdapter.MergeAndWriteAsync(new SetupRecordUpdate(
                By: SetupWriter.App,
                At: "2026-12-11T10:00:00Z"));
            Assert.True(seedWrite.Ok, seedWrite.ErrorCode);
            var baselineBytes = File.ReadAllBytes(realRecord);

            // 1. Live NTFS junction parent refused fail-closed without mutation.
            RunMklink("/J", juncDir, realDir);
            var juncAdapter = new SetupRecordFileAdapter(Path.Combine(juncDir, SetupRecordModel.FileName), finishLater);
            var juncRes = await juncAdapter.MergeAndWriteAsync(new SetupRecordUpdate(
                By: SetupWriter.App,
                At: "2026-12-11T10:01:00Z",
                Language: SetupLanguageChange.Set(SetupLanguage.Es)));
            Assert.False(juncRes.Ok);
            Assert.Equal("reparse-point-refused", juncRes.ErrorCode);
            Assert.Equal(baselineBytes, File.ReadAllBytes(realRecord));

            // 2. Live NTFS hardlink (nNumberOfLinks == 2) refused fail-closed without mutation.
            var hardlinkPath = Path.Combine(realDir, "setup-record-hardlink.json");
            RunMklink("/H", hardlinkPath, realRecord);
            try
            {
                var hlRes = await realAdapter.MergeAndWriteAsync(new SetupRecordUpdate(
                    By: SetupWriter.App,
                    At: "2026-12-11T10:02:00Z",
                    Language: SetupLanguageChange.Set(SetupLanguage.Es)));
                Assert.False(hlRes.Ok);
                Assert.Equal("hardlink-refused", hlRes.ErrorCode);
                Assert.Equal(baselineBytes, File.ReadAllBytes(realRecord));
            }
            finally
            {
                if (File.Exists(hardlinkPath)) File.Delete(hardlinkPath);
            }

            // 3. Live foreign owner SID mismatch refused fail-closed without mutation.
            var foreignStore = new WindowsPrivateSettingsFileStore(
                ownerSidProvider: () => "S-1-5-21-999999999-888888888-777777777-1001");
            var foreignAdapter = new SetupRecordFileAdapter(realRecord, finishLater, fileStore: foreignStore);
            var foreignRes = await foreignAdapter.MergeAndWriteAsync(new SetupRecordUpdate(
                By: SetupWriter.App,
                At: "2026-12-11T10:03:00Z",
                Language: SetupLanguageChange.Set(SetupLanguage.Es)));
            Assert.False(foreignRes.Ok);
            Assert.Equal("file-owner-mismatch", foreignRes.ErrorCode);
            Assert.Equal(baselineBytes, File.ReadAllBytes(realRecord));
        }
        finally
        {
            try
            {
                if (Directory.Exists(juncDir)) Directory.Delete(juncDir, recursive: false);
            }
            catch { }
            try { Directory.Delete(sandbox, recursive: true); } catch { }
        }
    }

    [Fact]
    public void WindowsCommandLinkRegistryPathPreservesExpandSzHandlesLongEmptyTrailingSemisAndConcurrency()
    {
        var sandbox = CreateTempSandbox("cmd-reg");
        try
        {
            var localAppData = Path.Combine(sandbox, "LocalAppData");
            var localAppDataExpand = Path.Combine(sandbox, "LocalAppDataExpand");
            var localAppDataSz = Path.Combine(sandbox, "LocalAppDataSz");
            var localAppDataRetry = Path.Combine(sandbox, "LocalAppDataRetry");
            var localAppDataContended = Path.Combine(sandbox, "LocalAppDataContended");
            var appBin = Path.Combine(sandbox, "App", "Resources", "bin");
            Directory.CreateDirectory(localAppData);
            Directory.CreateDirectory(localAppDataExpand);
            Directory.CreateDirectory(localAppDataSz);
            Directory.CreateDirectory(localAppDataRetry);
            Directory.CreateDirectory(localAppDataContended);
            Directory.CreateDirectory(appBin);
            var launcherExe = Path.Combine(appBin, "browxai.exe");
            File.WriteAllBytes(launcherExe, [0x4D, 0x5A]);

            // 1. Empty absent User PATH creates REG_EXPAND_SZ and broadcasts once.
            var emptyStore = new FakeUserEnvironmentPathStore(
                machinePath: @"C:\Windows\System32",
                userPath: "",
                userPathExists: false,
                valueKind: UserEnvironmentPathValueKind.String);
            var emptyAdapter = new WindowsCommandLinkAdapter(
                localAppDataDir: localAppData,
                windowsDir: @"C:\Windows",
                programFilesDir: @"C:\Program Files",
                tempDir: @"C:\NonMatchingTempRoot",
                pathStore: emptyStore,
                pathResolver: new StubPathResolver());
            var emptyInstall = emptyAdapter.InstallUserCommandLink(launcherExe);
            Assert.True(emptyInstall.Ok, emptyInstall.ErrorCode);
            Assert.Equal(UserEnvironmentPathValueKind.ExpandString, emptyStore.LastWrittenKind);
            Assert.Equal(emptyAdapter.UserBinDir, emptyStore.UserPathRaw);
            Assert.Equal(1, emptyStore.BroadcastCount);

            // Idempotent re-install does 0 extra writes and 0 extra broadcasts!
            var dupInstall = emptyAdapter.InstallUserCommandLink(launcherExe);
            Assert.True(dupInstall.Ok);
            Assert.True(dupInstall.AlreadyInstalled);
            Assert.Equal(1, emptyStore.UserPathWriteCount);
            Assert.Equal(1, emptyStore.BroadcastCount);

            // 2. Preserves REG_EXPAND_SZ with unexpanded %VAR%, long PATH (> 3000 chars), and trailing semicolons!
            var longPrefix = string.Join(';', System.Linq.Enumerable.Range(1, 140).Select(i => $@"C:\Tools\Package{i:D3}\bin"));
            var rawWithExpandAndTrailing = $@"%USERPROFILE%\.local\bin;{longPrefix};;;";
            Assert.True(rawWithExpandAndTrailing.Length > 3000);
            var expandStore = new FakeUserEnvironmentPathStore(
                machinePath: @"C:\Windows\System32",
                userPath: rawWithExpandAndTrailing,
                userPathExists: true,
                valueKind: UserEnvironmentPathValueKind.ExpandString);
            var expandAdapter = new WindowsCommandLinkAdapter(
                localAppDataDir: localAppDataExpand,
                windowsDir: @"C:\Windows",
                programFilesDir: @"C:\Program Files",
                tempDir: @"C:\NonMatchingTempRoot",
                pathStore: expandStore,
                pathResolver: new StubPathResolver());
            var expandInstall = expandAdapter.InstallUserCommandLink(launcherExe);
            Assert.True(expandInstall.Ok, expandInstall.ErrorCode);
            Assert.Equal("combined-path-exceeds-2048", expandInstall.WarningCode);
            Assert.Equal(UserEnvironmentPathValueKind.ExpandString, expandStore.LastWrittenKind);
            Assert.StartsWith(@"%USERPROFILE%\.local\bin;", expandStore.UserPathRaw, StringComparison.Ordinal);
            Assert.DoesNotContain(";;", expandStore.UserPathRaw, StringComparison.Ordinal);
            Assert.EndsWith($";{expandAdapter.UserBinDir}", expandStore.UserPathRaw, StringComparison.OrdinalIgnoreCase);

            // 3. Preserves REG_SZ kind when existing key is REG_SZ.
            var szStore = new FakeUserEnvironmentPathStore(
                machinePath: @"C:\Windows\System32",
                userPath: @"C:\UserTools",
                userPathExists: true,
                valueKind: UserEnvironmentPathValueKind.String);
            var szAdapter = new WindowsCommandLinkAdapter(
                localAppDataDir: localAppDataSz,
                windowsDir: @"C:\Windows",
                programFilesDir: @"C:\Program Files",
                tempDir: @"C:\NonMatchingTempRoot",
                pathStore: szStore,
                pathResolver: new StubPathResolver());
            Assert.True(szAdapter.InstallUserCommandLink(launcherExe).Ok);
            Assert.Equal(UserEnvironmentPathValueKind.String, szStore.LastWrittenKind);

            // 4. Concurrent modification retries cleanly when contention clears, preserving concurrent entry!
            var retryStore = new FakeUserEnvironmentPathStore(
                machinePath: @"C:\Windows\System32",
                userPath: @"%USERPROFILE%\bin",
                valueKind: UserEnvironmentPathValueKind.ExpandString)
            {
                RemainingConcurrentInterruptions = 2,
                ConcurrentMutationSuffix = @";C:\OtherInstaller\bin",
            };
            var retryAdapter = new WindowsCommandLinkAdapter(
                localAppDataDir: localAppDataRetry,
                windowsDir: @"C:\Windows",
                programFilesDir: @"C:\Program Files",
                tempDir: @"C:\NonMatchingTempRoot",
                pathStore: retryStore,
                pathResolver: new StubPathResolver());
            var retryRes = retryAdapter.InstallUserCommandLink(launcherExe);
            Assert.True(retryRes.Ok, retryRes.ErrorCode);
            Assert.Contains(@"%USERPROFILE%\bin", retryStore.UserPathRaw, StringComparison.Ordinal);
            Assert.Contains(@"C:\OtherInstaller\bin", retryStore.UserPathRaw, StringComparison.Ordinal);
            Assert.Contains(retryAdapter.UserBinDir!, retryStore.UserPathRaw, StringComparison.OrdinalIgnoreCase);
            Assert.Equal(1, retryStore.BroadcastCount);

            // 5. Exhausted concurrent contention fails closed AND rolls back newly created shim!
            var exhaustedStore = new FakeUserEnvironmentPathStore(
                machinePath: @"C:\Windows\System32",
                userPath: @"%USERPROFILE%\bin",
                valueKind: UserEnvironmentPathValueKind.ExpandString)
            {
                RemainingConcurrentInterruptions = 10,
            };
            var exhaustedAdapter = new WindowsCommandLinkAdapter(
                localAppDataDir: localAppDataContended,
                windowsDir: @"C:\Windows",
                programFilesDir: @"C:\Program Files",
                tempDir: @"C:\NonMatchingTempRoot",
                pathStore: exhaustedStore,
                pathResolver: new StubPathResolver());
            var contendedRes = exhaustedAdapter.InstallUserCommandLink(launcherExe);
            Assert.False(contendedRes.Ok);
            Assert.Equal("user-path-changed-concurrently", contendedRes.ErrorCode);
            Assert.Equal(0, exhaustedStore.BroadcastCount);
            Assert.False(File.Exists(Path.Combine(exhaustedAdapter.UserBinDir!, CommandLinkModel.WindowsShimFileName)));
        }
        finally
        {
            try { Directory.Delete(sandbox, recursive: true); } catch { }
        }
    }

    [Fact]
    public void WindowsCommandLinkVerifiesAppExecLinkReparsePfnPathExtShadowStaleShimRepairAndUninstall()
    {
        var sandbox = CreateTempSandbox("cmd-link-sec");
        try
        {
            var localAppData = Path.Combine(sandbox, "LocalAppData");
            var windowsApps = Path.Combine(localAppData, "Microsoft", "WindowsApps");
            var appBinV1 = Path.Combine(sandbox, "AppV1", "Resources", "bin");
            var appBinV2 = Path.Combine(sandbox, "AppV2", "Resources", "bin");
            Directory.CreateDirectory(windowsApps);
            Directory.CreateDirectory(appBinV1);
            Directory.CreateDirectory(appBinV2);
            var launcherV1 = Path.Combine(appBinV1, "browxai.exe");
            var launcherV2 = Path.Combine(appBinV2, "browxai.exe");
            File.WriteAllBytes(launcherV1, [0x4D, 0x5A]);
            File.WriteAllBytes(launcherV2, [0x4D, 0x5A]);

            // 1. AppExecLink binary reparse buffer round-trip parser.
            var ownBuf = CommandLinkModel.BuildAppExecLinkReparseBuffer(
                SyntheticOwnPfn,
                $"{SyntheticOwnPfn}!App",
                launcherV2);
            Assert.True(CommandLinkModel.TryParseAppExecLinkReparseBuffer(ownBuf, out var parsedAlias));
            Assert.Equal(SyntheticOwnPfn, parsedAlias!.PackageFamilyName);
            Assert.Equal(launcherV2, parsedAlias.TargetExecutablePath);

            // Wrong reparse tag is refused.
            var badTagBuf = (byte[])ownBuf.Clone();
            badTagBuf[0] ^= 0xFF;
            Assert.False(CommandLinkModel.TryParseAppExecLinkReparseBuffer(badTagBuf, out _));

            // 2. AppExecutionAlias detection: ONLY passes when packaged (own PFN set) AND reparse PFN matches!
            var aliasPath = Path.Combine(windowsApps, "browxai.exe");
            File.WriteAllBytes(aliasPath, [0x4D, 0x5A]);
            var aliasStore = new FakeUserEnvironmentPathStore(machinePath: @"C:\Windows\System32", userPath: windowsApps);

            // 2a. Packaged with matching PFN -> AppExecutionAliasReady.
            var packagedOwnAdapter = new WindowsCommandLinkAdapter(
                localAppDataDir: localAppData,
                windowsDir: @"C:\Windows",
                programFilesDir: @"C:\Program Files",
                tempDir: @"C:\NonMatchingTempRoot",
                ownPackageFamilyName: SyntheticOwnPfn,
                pathStore: aliasStore,
                aliasInspector: new FakeAppExecAliasInspector(_ => parsedAlias),
                pathResolver: new StubPathResolver());
            Assert.Equal(WindowsCommandLinkStatusKind.AppExecutionAliasReady, packagedOwnAdapter.Inspect(launcherV2).Kind);

            // 2b. Packaged with FOREIGN PFN -> Shadowed (never falsely claimed!).
            var foreignAlias = new WindowsAppExecLinkData(3, SyntheticForeignPfn, $"{SyntheticForeignPfn}!App", @"C:\Foreign\browxai.exe");
            var packagedForeignAdapter = new WindowsCommandLinkAdapter(
                localAppDataDir: localAppData,
                windowsDir: @"C:\Windows",
                programFilesDir: @"C:\Program Files",
                tempDir: @"C:\NonMatchingTempRoot",
                ownPackageFamilyName: SyntheticOwnPfn,
                pathStore: aliasStore,
                aliasInspector: new FakeAppExecAliasInspector(_ => foreignAlias),
                pathResolver: new StubPathResolver());
            Assert.Equal(WindowsCommandLinkStatusKind.Shadowed, packagedForeignAdapter.Inspect(launcherV2).Kind);

            // 2c. Unpackaged (ownPackageFamilyName == null) -> NEVER falsely claims WindowsApps\browxai.exe as own alias!
            var unpackagedAdapter = new WindowsCommandLinkAdapter(
                localAppDataDir: localAppData,
                windowsDir: @"C:\Windows",
                programFilesDir: @"C:\Program Files",
                tempDir: @"C:\NonMatchingTempRoot",
                ownPackageFamilyName: null,
                pathStore: aliasStore,
                aliasInspector: new FakeAppExecAliasInspector(_ => parsedAlias),
                pathResolver: new StubPathResolver());
            Assert.Equal(WindowsCommandLinkStatusKind.Shadowed, unpackagedAdapter.Inspect(launcherV2).Kind);

            // 2d. Plain non-reparse file (inspector returns null) -> Shadowed!
            var plainAliasAdapter = new WindowsCommandLinkAdapter(
                localAppDataDir: localAppData,
                windowsDir: @"C:\Windows",
                programFilesDir: @"C:\Program Files",
                tempDir: @"C:\NonMatchingTempRoot",
                ownPackageFamilyName: SyntheticOwnPfn,
                pathStore: aliasStore,
                aliasInspector: new FakeAppExecAliasInspector(_ => null),
                pathResolver: new StubPathResolver());
            Assert.Equal(WindowsCommandLinkStatusKind.Shadowed, plainAliasAdapter.Inspect(launcherV2).Kind);
            File.Delete(aliasPath);

            // 3. Stale managed shim detection (old exe path or old format without DisableDelayedExpansion) + Repair!
            var shimStore = new FakeUserEnvironmentPathStore(
                machinePath: @"C:\Windows\System32",
                userPath: @"%USERPROFILE%\.local\bin",
                valueKind: UserEnvironmentPathValueKind.ExpandString);
            var shimAdapter = new WindowsCommandLinkAdapter(
                localAppDataDir: localAppData,
                windowsDir: @"C:\Windows",
                programFilesDir: @"C:\Program Files",
                tempDir: @"C:\NonMatchingTempRoot",
                pathStore: shimStore,
                pathResolver: new StubPathResolver());

            var v1Install = shimAdapter.InstallUserCommandLink(launcherV1);
            Assert.True(v1Install.Ok, v1Install.ErrorCode);
            Assert.Equal(WindowsCommandLinkStatusKind.UserBinShimReady, shimAdapter.Inspect(launcherV1).Kind);

            // App moved to V2 -> Inspect MUST report UserBinShimNeedsRepair!
            var staleInspect = shimAdapter.Inspect(launcherV2);
            Assert.Equal(WindowsCommandLinkStatusKind.UserBinShimNeedsRepair, staleInspect.Kind);
            Assert.False(staleInspect.CommandOnPath);
            Assert.Equal("shim-needs-repair", staleInspect.ErrorCode);

            // Repair rewrites shim cleanly to V2 with setlocal DisableDelayedExpansion!
            var repaired = shimAdapter.RepairUserCommandLink(launcherV2);
            Assert.True(repaired.Ok, repaired.ErrorCode);
            Assert.True(repaired.Repaired);
            Assert.Equal(WindowsCommandLinkStatusKind.UserBinShimReady, shimAdapter.Inspect(launcherV2).Kind);
            var repairedText = File.ReadAllText(v1Install.InstalledPath!);
            Assert.Contains("setlocal DisableDelayedExpansion", repairedText, StringComparison.Ordinal);
            Assert.Contains(launcherV2, repairedText, StringComparison.OrdinalIgnoreCase);

            // Legacy v1 shim without setlocal DisableDelayedExpansion also triggers UserBinShimNeedsRepair.
            File.WriteAllText(v1Install.InstalledPath!, $"@echo off\r\n{CommandLinkModel.WindowsManagedShimMarker}\r\n\"{launcherV2}\" %*\r\n");
            Assert.Equal(WindowsCommandLinkStatusKind.UserBinShimNeedsRepair, shimAdapter.Inspect(launcherV2).Kind);
            Assert.True(shimAdapter.RepairUserCommandLink(launcherV2).Ok);

            // 4. PATHEXT shadow detection: foreign browxai.com earlier on PATH shadows our .cmd shim!
            var comShadowDir = Path.Combine(sandbox, "ComTools");
            Directory.CreateDirectory(comShadowDir);
            File.WriteAllBytes(Path.Combine(comShadowDir, "browxai.com"), [0xC3]);
            var comStore = new FakeUserEnvironmentPathStore(
                machinePath: comShadowDir,
                userPath: shimStore.UserPathRaw,
                pathExt: ".COM;.EXE;.BAT;.CMD");
            var comAdapter = new WindowsCommandLinkAdapter(
                localAppDataDir: localAppData,
                windowsDir: @"C:\Windows",
                programFilesDir: @"C:\Program Files",
                tempDir: @"C:\NonMatchingTempRoot",
                pathStore: comStore,
                pathResolver: new StubPathResolver());
            var comInspect = comAdapter.Inspect(launcherV2);
            Assert.Equal(WindowsCommandLinkStatusKind.Shadowed, comInspect.Kind);
            Assert.True(comInspect.CommandShadowed);
            Assert.Equal(comShadowDir, comInspect.ShadowingDirectory);
            Assert.EndsWith("browxai.com", comInspect.ResolvedCommandPath, StringComparison.OrdinalIgnoreCase);

            // 5. Uninstall removes ONLY our managed shim and ONLY our UserBinDir from User PATH,
            //    preserving foreign %USERPROFILE%\.local\bin entry and REG_EXPAND_SZ intact!
            var uninstallRes = shimAdapter.UninstallUserCommandLink();
            Assert.True(uninstallRes.Ok, uninstallRes.ErrorCode);
            Assert.True(uninstallRes.RemovedShim);
            Assert.True(uninstallRes.UserPathUpdated);
            Assert.False(File.Exists(v1Install.InstalledPath!));
            Assert.Equal(@"%USERPROFILE%\.local\bin", shimStore.UserPathRaw);
            Assert.Equal(UserEnvironmentPathValueKind.ExpandString, shimStore.LastWrittenKind);

            // Foreign script in UserBinDir is NEVER deleted by Uninstall!
            const string foreignScript = "@echo off\r\necho keep me\r\n";
            File.WriteAllText(v1Install.InstalledPath!, foreignScript);
            var foreignUninstall = shimAdapter.UninstallUserCommandLink();
            Assert.False(foreignUninstall.Ok);
            Assert.Equal("foreign-file-refused", foreignUninstall.ErrorCode);
            Assert.Equal(foreignScript, File.ReadAllText(v1Install.InstalledPath!));
        }
        finally
        {
            try { Directory.Delete(sandbox, recursive: true); } catch { }
        }
    }

    private sealed class FailRestoreFileStore(
        IPrivateSettingsFileStore inner,
        bool throwOnSecondWrite,
        bool rollbackOutcomeOnSecondWrite) : IPrivateSettingsFileStore
    {
        private int _writes;

        public PrivateFileReadResult ReadBounded(string filePath, int maxBytes) =>
            inner.ReadBounded(filePath, maxBytes);

        public PrivateFileWriteResult WriteAtomicWithBackup(string filePath, string? backupPath, ReadOnlySpan<byte> data)
        {
            _writes++;
            if (_writes >= 2)
            {
                if (throwOnSecondWrite)
                {
                    throw new IOException("Simulated restore failure.");
                }
                if (rollbackOutcomeOnSecondWrite)
                {
                    return new PrivateFileWriteResult(PostReplaceDaclOutcomeKind.RolledBackToBackup, "post-replace-dacl-rolled-back");
                }
            }
            return inner.WriteAtomicWithBackup(filePath, backupPath, data);
        }
    }

    [Fact]
    public void WindowsCommandLinkHandlesUninstallOrderRollbackErrorsMoreDataUnreadableMachinePathAndLengthLimits()
    {
        var sandbox = CreateTempSandbox("cmd-r2-delta");
        try
        {
            var appBin = Path.Combine(sandbox, "App", "Resources", "bin");
            Directory.CreateDirectory(appBin);
            var launcherV1 = Path.Combine(appBin, "browxai-v1.exe");
            var launcherV2 = Path.Combine(appBin, "browxai-v2.exe");
            File.WriteAllBytes(launcherV1, [0x4D, 0x5A]);
            File.WriteAllBytes(launcherV2, [0x4D, 0x5A]);

            // 1a. Uninstall updates User PATH FIRST: if PATH update fails, the managed shim stays intact on disk.
            var localAppData1 = Path.Combine(sandbox, "Local1");
            Directory.CreateDirectory(localAppData1);
            var uninstallFailPathStore = new FakeUserEnvironmentPathStore(
                machinePath: @"C:\Windows\System32",
                userPath: @"%USERPROFILE%\bin");
            var uninstallAdapter1 = new WindowsCommandLinkAdapter(
                localAppDataDir: localAppData1,
                windowsDir: @"C:\Windows",
                programFilesDir: @"C:\Program Files",
                tempDir: @"C:\NonMatchingTempRoot",
                pathStore: uninstallFailPathStore,
                pathResolver: new StubPathResolver());
            var inst1 = uninstallAdapter1.InstallUserCommandLink(launcherV1);
            Assert.True(inst1.Ok, inst1.ErrorCode);

            uninstallFailPathStore.FailWrites = true;
            var failUninstall = uninstallAdapter1.UninstallUserCommandLink();
            Assert.False(failUninstall.Ok);
            Assert.False(failUninstall.RemovedShim);
            Assert.False(failUninstall.UserPathUpdated);
            Assert.Equal("user-path-update-failed", failUninstall.ErrorCode);
            Assert.True(File.Exists(inst1.InstalledPath!));

            // 1b. Uninstall: if User PATH removal succeeds but shim deletion fails, report partial state accurately!
            uninstallFailPathStore.FailWrites = false;
            var partialUninstallAdapter = new WindowsCommandLinkAdapter(
                localAppDataDir: localAppData1,
                windowsDir: @"C:\Windows",
                programFilesDir: @"C:\Program Files",
                tempDir: @"C:\NonMatchingTempRoot",
                pathStore: uninstallFailPathStore,
                pathResolver: new StubPathResolver(),
                deleteOwnedShimFile: _ => false);
            var partialUninstall = partialUninstallAdapter.UninstallUserCommandLink();
            Assert.False(partialUninstall.Ok);
            Assert.True(partialUninstall.UserPathUpdated);
            Assert.False(partialUninstall.RemovedShim);
            Assert.Equal("shim-remove-partial", partialUninstall.ErrorCode);
            Assert.Equal(@"%USERPROFILE%\bin", uninstallFailPathStore.UserPathRaw);

            // 2a. Install rollback failure when deleting newly created shim surfaces explicit rollback-incomplete!
            var localAppData2a = Path.Combine(sandbox, "Local2a");
            Directory.CreateDirectory(localAppData2a);
            var failStore2a = new FakeUserEnvironmentPathStore(machinePath: @"C:\Windows\System32", userPath: @"C:\Tools")
            {
                FailWrites = true,
            };
            var rollbackDeleteFailAdapter = new WindowsCommandLinkAdapter(
                localAppDataDir: localAppData2a,
                windowsDir: @"C:\Windows",
                programFilesDir: @"C:\Program Files",
                tempDir: @"C:\NonMatchingTempRoot",
                pathStore: failStore2a,
                pathResolver: new StubPathResolver(),
                deleteOwnedShimFile: _ => false);
            var rbDeleteRes = rollbackDeleteFailAdapter.InstallUserCommandLink(launcherV1);
            Assert.False(rbDeleteRes.Ok);
            Assert.Equal("rollback-incomplete", rbDeleteRes.ErrorCode);

            // 2b. Repair rollback failure when restore throws surfaces rollback-incomplete!
            var localAppData2b = Path.Combine(sandbox, "Local2b");
            Directory.CreateDirectory(localAppData2b);
            var store2b = new FakeUserEnvironmentPathStore(machinePath: @"C:\Windows\System32", userPath: @"C:\Tools");
            var seedAdapter2b = new WindowsCommandLinkAdapter(
                localAppDataDir: localAppData2b,
                windowsDir: @"C:\Windows",
                programFilesDir: @"C:\Program Files",
                tempDir: @"C:\NonMatchingTempRoot",
                pathStore: store2b,
                pathResolver: new StubPathResolver());
            Assert.True(seedAdapter2b.InstallUserCommandLink(launcherV1).Ok);
            // Force UserBinDir off PATH so repair needs a registry write, then fail registry write AND restore write!
            store2b.UserPathRaw = @"C:\Tools";
            store2b.FailWrites = true;
            var repairThrowAdapter = new WindowsCommandLinkAdapter(
                localAppDataDir: localAppData2b,
                windowsDir: @"C:\Windows",
                programFilesDir: @"C:\Program Files",
                tempDir: @"C:\NonMatchingTempRoot",
                pathStore: store2b,
                fileStore: new FailRestoreFileStore(WindowsPrivateSettingsFileStore.Default, throwOnSecondWrite: true, rollbackOutcomeOnSecondWrite: false),
                pathResolver: new StubPathResolver());
            var rbThrowRes = repairThrowAdapter.RepairUserCommandLink(launcherV2);
            Assert.False(rbThrowRes.Ok);
            Assert.Equal("rollback-incomplete", rbThrowRes.ErrorCode);

            // 2c. Repair rollback failure when restore returns RolledBackToBackup surfaces rollback-incomplete!
            var repairRbOutcomeAdapter = new WindowsCommandLinkAdapter(
                localAppDataDir: localAppData2b,
                windowsDir: @"C:\Windows",
                programFilesDir: @"C:\Program Files",
                tempDir: @"C:\NonMatchingTempRoot",
                pathStore: store2b,
                fileStore: new FailRestoreFileStore(WindowsPrivateSettingsFileStore.Default, throwOnSecondWrite: false, rollbackOutcomeOnSecondWrite: true),
                pathResolver: new StubPathResolver());
            var rbOutcomeRes = repairRbOutcomeAdapter.RepairUserCommandLink(launcherV2);
            Assert.False(rbOutcomeRes.Ok);
            Assert.Equal("rollback-incomplete", rbOutcomeRes.ErrorCode);

            // 3. RegQueryValueExW ERROR_MORE_DATA (234) retry loop + raw byte compare-before-write!
            var grownPayload = Encoding.Unicode.GetBytes(@"%USERPROFILE%\bin;C:\GrownTool\bin" + "\0");
            var callIndex = 0;
            var moreDataSnap = WindowsRegistryUserEnvironmentPathStore.ReadRegistryPathWithRetry(
                (out uint valueType, byte[]? buffer, ref uint byteLen) =>
                {
                    callIndex++;
                    valueType = 2u; // REG_EXPAND_SZ
                    if (buffer is null)
                    {
                        byteLen = 16; // initial smaller size before concurrent growth
                        return 0; // ERROR_SUCCESS
                    }
                    if (buffer.Length < grownPayload.Length)
                    {
                        byteLen = (uint)grownPayload.Length;
                        return 234; // ERROR_MORE_DATA
                    }
                    grownPayload.CopyTo(buffer, 0);
                    byteLen = (uint)grownPayload.Length;
                    return 0; // ERROR_SUCCESS
                });
            Assert.True(moreDataSnap.Readable);
            Assert.True(moreDataSnap.Exists);
            Assert.Equal(UserEnvironmentPathValueKind.ExpandString, moreDataSnap.ValueKind);
            Assert.Equal(@"%USERPROFILE%\bin;C:\GrownTool\bin", moreDataSnap.RawValue);
            Assert.Equal(grownPayload, moreDataSnap.RawBytes);
            Assert.Equal(3, callIndex);

            // Perpetual ERROR_MORE_DATA exhausts retries cleanly -> Readable = false.
            var perpetualMoreData = WindowsRegistryUserEnvironmentPathStore.ReadRegistryPathWithRetry(
                (out uint valueType, byte[]? buffer, ref uint byteLen) =>
                {
                    valueType = 2u;
                    byteLen = (buffer?.Length ?? 0) == 0 ? 16u : (uint)(buffer!.Length + 32);
                    return buffer is null ? 0 : 234;
                },
                maxAttempts: 3);
            Assert.False(perpetualMoreData.Readable);

            // Byte-exact compare-before-write detects raw NUL/byte differences AND value kind differences!
            var rawOneNull = Encoding.Unicode.GetBytes(@"C:\Tools" + "\0");
            var rawTwoNulls = Encoding.Unicode.GetBytes(@"C:\Tools" + "\0\0");
            var snapA = new UserEnvironmentPathSnapshot(true, @"C:\Tools", UserEnvironmentPathValueKind.ExpandString, true, rawOneNull);
            var snapB = new UserEnvironmentPathSnapshot(true, @"C:\Tools", UserEnvironmentPathValueKind.ExpandString, true, rawTwoNulls);
            var snapKindDiff = new UserEnvironmentPathSnapshot(true, @"C:\Tools", UserEnvironmentPathValueKind.String, true, rawOneNull);
            Assert.True(snapA.MatchesForCompareBeforeWrite(snapA));
            Assert.False(snapA.MatchesForCompareBeforeWrite(snapB));
            Assert.False(snapA.MatchesForCompareBeforeWrite(snapKindDiff));

            // 4. Unreadable HKLM Machine PATH never silently skips shadow check; surfaces cannot-verify-shadowing warning!
            var localAppData4 = Path.Combine(sandbox, "Local4");
            Directory.CreateDirectory(localAppData4);
            var unreadableMachineStore = new FakeUserEnvironmentPathStore(
                machinePath: @"C:\Windows\System32",
                userPath: @"C:\UserTools")
            {
                MachinePathReadable = false,
            };
            var unreadableMachineAdapter = new WindowsCommandLinkAdapter(
                localAppDataDir: localAppData4,
                windowsDir: @"C:\Windows",
                programFilesDir: @"C:\Program Files",
                tempDir: @"C:\NonMatchingTempRoot",
                pathStore: unreadableMachineStore,
                pathResolver: new StubPathResolver());
            var unreadableInspect = unreadableMachineAdapter.Inspect(launcherV1);
            Assert.Equal(WindowsCommandLinkStatusKind.CanInstallUserBinShim, unreadableInspect.Kind);
            Assert.Equal("cannot-verify-shadowing", unreadableInspect.WarningCode);
            var unreadableInstall = unreadableMachineAdapter.InstallUserCommandLink(launcherV1);
            Assert.True(unreadableInstall.Ok, unreadableInstall.ErrorCode);
            Assert.Equal("cannot-verify-shadowing", unreadableInstall.WarningCode);

            // 5. Combined PATH length > 32767 refuses fail-closed and rolls back the newly created shim!
            var localAppData5 = Path.Combine(sandbox, "Local5");
            Directory.CreateDirectory(localAppData5);
            var hugeMachinePath = string.Join(';', System.Linq.Enumerable.Range(1, 1300).Select(i => $@"C:\SystemPackages\LongSegment{i:D4}\bin"));
            Assert.True(hugeMachinePath.Length > WindowsCommandLinkAdapter.CombinedPathHardLimitLength);
            var hugeStore = new FakeUserEnvironmentPathStore(
                machinePath: hugeMachinePath,
                userPath: @"C:\UserTools");
            var hugeAdapter = new WindowsCommandLinkAdapter(
                localAppDataDir: localAppData5,
                windowsDir: @"C:\Windows",
                programFilesDir: @"C:\Program Files",
                tempDir: @"C:\NonMatchingTempRoot",
                pathStore: hugeStore,
                pathResolver: new StubPathResolver());
            var hugeRes = hugeAdapter.InstallUserCommandLink(launcherV1);
            Assert.False(hugeRes.Ok);
            Assert.Equal("combined-path-too-long", hugeRes.ErrorCode);
            Assert.Equal(0, hugeStore.UserPathWriteCount);
            Assert.False(File.Exists(Path.Combine(hugeAdapter.UserBinDir!, CommandLinkModel.WindowsShimFileName)));

            // Verify EN and ES plain user-facing strings for all new error/warning codes (zero raw codes or PATH jargon).
            var esReswPath = Path.Combine(GoldenFixtures.RepoRoot, "windows", "Browxai.App", "Strings", "es-ES", "Resources.resw");
            var esDoc = System.Xml.Linq.XDocument.Load(esReswPath);
            var esDict = new Dictionary<string, string>(StringComparer.Ordinal);
            foreach (var dataEl in esDoc.Root!.Elements("data"))
            {
                var name = dataEl.Attribute("name")?.Value;
                var val = dataEl.Element("value")?.Value;
                if (!string.IsNullOrEmpty(name) && val is not null)
                {
                    esDict[name] = val;
                }
            }
            var esStrings = AppStrings.FromReswTable(esDict);
            foreach (var code in new[]
            {
                "rollback-incomplete",
                "shim-remove-partial",
                "cannot-verify-shadowing",
                "combined-path-exceeds-2048",
                "combined-path-too-long",
            })
            {
                var enMsg = SettingsLocalizationModel.FormatUserFacingError(AppStrings.EnglishFallback, code);
                var esMsg = SettingsLocalizationModel.FormatUserFacingError(esStrings, code);
                Assert.NotEqual(AppStrings.EnglishFallback.Text("windows.settings.err.generic"), enMsg);
                Assert.NotEqual(esStrings.Text("windows.settings.err.generic"), esMsg);
                Assert.DoesNotContain(code, enMsg, StringComparison.OrdinalIgnoreCase);
                Assert.DoesNotContain("PATH", enMsg, StringComparison.Ordinal);
                Assert.DoesNotContain("PATH", esMsg, StringComparison.Ordinal);
            }
        }
        finally
        {
            try { Directory.Delete(sandbox, recursive: true); } catch { }
        }
    }
}
