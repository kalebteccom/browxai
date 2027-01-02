#nullable enable

using System;
using System.Buffers.Binary;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using Browxai.Core;
using Browxai.Platform.Windows;
using Xunit;

namespace Browxai.Core.Tests;

/// <summary>
/// Cross-platform unit and live Windows NTFS/Win32 tests for RFC 0028 Slice W3b3:
/// <see cref="ConfigJsonRepairAdapter"/>, <see cref="McpClientConfigAdapter"/>,
/// <see cref="SafeLogRevealAdapter"/> (+ <see cref="StorageWorkspaceGuard"/> bridge), and
/// <see cref="WindowsInstalledAppsEnumerator"/> (S2, S6, S8, S10, S12, S13, S18).
/// </summary>
public sealed class WindowsW3b3AdaptersTests
{
    private const string SampleBridgeExe = @"C:\Program Files\Browxai\browxai.exe";

    private sealed class PassThroughPathResolver : IWindowsPathResolver
    {
        public Dictionary<string, PathResolutionResult> Overrides { get; } = new(StringComparer.OrdinalIgnoreCase);

        public PathResolutionResult ResolveFinalCanonicalPath(string rawPath)
        {
            if (Overrides.TryGetValue(rawPath, out var hit)) return hit;
            var check = WindowsPathResolver.ValidateInputPath(rawPath);
            return check.Ok && check.CanonicalPath is not null
                ? PathResolutionResult.Success(check.CanonicalPath, traversedReparsePoint: false)
                : check;
        }

        public PathResolutionResult ResolveStrictNoReparsePath(string rawPath, int ancestorCheckDepth = 3)
        {
            var res = ResolveFinalCanonicalPath(rawPath);
            return res.Ok && res.TraversedReparsePoint
                ? PathResolutionResult.Failure("reparse-point-refused")
                : res;
        }
    }

    private sealed class RecordingShellRevealInvoker : IShellRevealInvoker
    {
        public List<(string Path, SafeLogRevealTargetKind Kind)> Invocations { get; } = [];
        public ShellRevealInvokeResult RevealInExplorer(string canonicalPath, SafeLogRevealTargetKind targetKind)
        {
            Invocations.Add((canonicalPath, targetKind));
            return ShellRevealInvokeResult.Success;
        }
    }

    private sealed class StubExecutableMetadataInspector(
        Dictionary<string, ExecutableMetadataSnapshot>? map = null) : IExecutableMetadataInspector
    {
        private readonly Dictionary<string, ExecutableMetadataSnapshot> _map =
            map ?? new(StringComparer.OrdinalIgnoreCase);

        public ExecutableMetadataSnapshot Inspect(string canonicalExecutablePath) =>
            _map.TryGetValue(canonicalExecutablePath, out var snap)
                ? snap
                : new ExecutableMetadataSnapshot(null, DesktopAppSigner.Unsigned);
    }

    private sealed class SlowExecutableMetadataInspector(int delayMs) : IExecutableMetadataInspector
    {
        public int CallCount;

        public ExecutableMetadataSnapshot Inspect(string canonicalExecutablePath)
        {
            Interlocked.Increment(ref CallCount);
            Thread.Sleep(delayMs);
            return new ExecutableMetadataSnapshot(Path.GetFileNameWithoutExtension(canonicalExecutablePath), DesktopAppSigner.Unsigned);
        }
    }

    private sealed class StubMsixAppsSource(IReadOnlyList<RawMsixInstalledApp> apps) : IMsixInstalledAppsSource
    {
        public IReadOnlyList<RawMsixInstalledApp> Enumerate(
            int maxPackages,
            TimeSpan remainingBudget,
            System.Threading.CancellationToken ct,
            out int packagesScanned,
            out bool timedOut)
        {
            timedOut = false;
            var taken = apps.Take(maxPackages).ToList();
            packagesScanned = taken.Count;
            return taken;
        }
    }

    private static string CreateTempRoot(string prefix)
    {
        var dir = Path.Combine(GoldenFixtures.GetCanonicalTempPath(), $"{prefix}-{Guid.NewGuid():N}");
        Directory.CreateDirectory(dir);
        return dir;
    }

    private static void CreateUserOwnedDir(string dirPath)
    {
        if (OperatingSystem.IsWindows())
        {
            WindowsSecurityPrimitives.CreatePrivateDirectory(dirPath, WindowsSecurityPrimitives.GetCurrentUserSid());
        }
        else
        {
            Directory.CreateDirectory(dirPath);
        }
    }

    private static void WriteUserOwnedFile(string filePath, byte[] bytes)
    {
        var store = new WindowsPrivateSettingsFileStore(null, null, null, requireParentDpDacl: false);
        store.WriteAtomicWithBackup(filePath, backupPath: null, bytes);
    }

    private static void WriteUserOwnedText(string filePath, string text) =>
        WriteUserOwnedFile(filePath, Encoding.UTF8.GetBytes(text));

    private static void CleanupDir(string dir, params string[] junctionsToRemoveFirst)
    {
        foreach (var j in junctionsToRemoveFirst)
        {
            try { if (Directory.Exists(j)) Directory.Delete(j, recursive: false); } catch { }
        }
        try { if (Directory.Exists(dir)) Directory.Delete(dir, recursive: true); } catch { }
    }

    [SupportedOSPlatform("windows")]
    private static void RunMklink(string flag, string linkPath, string targetPath)
    {
        var cmdExe = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), "cmd.exe");
        var psi = new ProcessStartInfo
        {
            FileName = cmdExe,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
        };
        psi.ArgumentList.Add("/c");
        psi.ArgumentList.Add("mklink");
        psi.ArgumentList.Add(flag);
        psi.ArgumentList.Add(linkPath);
        psi.ArgumentList.Add(targetPath);
        using var proc = Process.Start(psi)!;
        proc.WaitForExit(5_000);
        Assert.Equal(0, proc.ExitCode);
    }

    [SupportedOSPlatform("windows")]
    private static void CreateFileWithSddlWin32(string path, byte[] bytes, string sddl)
    {
        using var sd = WindowsSecurityPrimitives.CreateSecurityDescriptorFromSddl(sddl);
        var sa = new WindowsSecurityPrimitives.NativeMethods.SECURITY_ATTRIBUTES
        {
            nLength = Marshal.SizeOf<WindowsSecurityPrimitives.NativeMethods.SECURITY_ATTRIBUTES>(),
            lpSecurityDescriptor = sd.DangerousGetHandle(),
            bInheritHandle = false,
        };
        var h = WindowsSecurityPrimitives.NativeMethods.CreateFileW(
            path,
            WindowsSecurityPrimitives.NativeMethods.GenericWrite | WindowsSecurityPrimitives.NativeMethods.WriteDac,
            0,
            ref sa,
            WindowsSecurityPrimitives.NativeMethods.CreateNew,
            WindowsSecurityPrimitives.NativeMethods.FileAttributeNormal,
            IntPtr.Zero);
        Assert.NotEqual(WindowsSecurityPrimitives.NativeMethods.InvalidHandleValue, h);
        using var sf = new Microsoft.Win32.SafeHandles.SafeFileHandle(h, ownsHandle: true);
        Assert.True(WindowsSecurityPrimitives.NativeMethods.WriteFile(sf.DangerousGetHandle(), bytes, (uint)bytes.Length, out var written, IntPtr.Zero));
        Assert.Equal((uint)bytes.Length, written);
        Assert.True(WindowsSecurityPrimitives.NativeMethods.FlushFileBuffers(sf.DangerousGetHandle()));
    }

    private static byte[] BuildMinimalShellLinkBytes(string targetPath, uint extraLinkFlags = 0, bool includeLinkInfo = true)
    {
        using var ms = new MemoryStream();
        using var bw = new BinaryWriter(ms, Encoding.UTF8, leaveOpen: true);

        bw.Write(0x0000004Cu);
        bw.Write(new byte[]
        {
            0x01, 0x14, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00,
            0xC0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46,
        });
        bw.Write((includeLinkInfo ? 0x00000002u : 0u) | extraLinkFlags);
        bw.Write(new byte[52]);

        if (includeLinkInfo)
        {
            var asciiPath = Encoding.ASCII.GetBytes(targetPath + "\0");
            var emptyAscii = new byte[] { 0 };
            var utf16Path = Encoding.Unicode.GetBytes(targetPath + "\0");
            var emptyUtf16 = new byte[] { 0, 0 };
            var volumeId = new byte[16];
            BinaryPrimitives.WriteUInt32LittleEndian(volumeId.AsSpan(0, 4), 16u);

            const uint headerSize = 36u;
            var localBaseAnsi = headerSize + (uint)volumeId.Length;
            var commonAnsi = localBaseAnsi + (uint)asciiPath.Length;
            var localBaseUni = commonAnsi + (uint)emptyAscii.Length;
            var commonUni = localBaseUni + (uint)utf16Path.Length;
            var totalSize = commonUni + (uint)emptyUtf16.Length;

            bw.Write(totalSize);
            bw.Write(headerSize);
            bw.Write(0x00000001u);
            bw.Write(headerSize);
            bw.Write(localBaseAnsi);
            bw.Write(0u);
            bw.Write(commonAnsi);
            bw.Write(localBaseUni);
            bw.Write(commonUni);
            bw.Write(volumeId);
            bw.Write(asciiPath);
            bw.Write(emptyAscii);
            bw.Write(utf16Path);
            bw.Write(emptyUtf16);
        }

        bw.Flush();
        return ms.ToArray();
    }

    // =========================================================================
    // 1. ConfigJsonRepairAdapter tests
    // =========================================================================

    [Fact]
    public async Task ConfigJsonRepairAdapterSurgicalRepairOperationalKeysBomCrlfAndFirstCreateRace()
    {
        var root = CreateTempRoot("browxai-w3b3-cfg");
        try
        {
            // Required H5 constructor parameter (no silent () => false default).
            Assert.Throws<ArgumentNullException>(() => new ConfigJsonRepairAdapter(Path.Combine(root, "a.json"), null!));

            // Default user config path helper resolves <.browxai\config.json>.
            var defaultPath = ConfigJsonRepairAdapter.ResolveDefaultUserConfigPath();
            Assert.NotNull(defaultPath);
            Assert.EndsWith(Path.Combine(".browxai", "config.json"), defaultPath, StringComparison.OrdinalIgnoreCase);

            var cfgPath = Path.Combine(root, "browxai", "config.json");
            CreateUserOwnedDir(Path.GetDirectoryName(cfgPath)!);

            // Preserve CRLF line endings through surgical AddMissing and operational key edits.
            var crlfInitial = "{\r\n  \"futureKey\": 42,\r\n  \"user\": {\r\n    \"capabilities\": [\"read\", \"navigation\"],\r\n    \"toolProfile\": \"core\"\r\n  }\r\n}\r\n";
            var initialBytes = Encoding.UTF8.GetBytes(crlfInitial);
            WriteUserOwnedFile(cfgPath, initialBytes);

            var adapter = new ConfigJsonRepairAdapter(cfgPath, isConfigReadOnlyProvider: () => false);
            var read = adapter.ReadCurrent();
            Assert.True(read.Ok);
            Assert.Equal(["read", "navigation"], read.Lists!.User);

            var addRes = await adapter.RepairCapabilitiesAsync(
                read.RawBytes, ["read", "navigation", "action", "human"], CapabilityRepairMode.AddMissing);
            Assert.True(addRes.Ok, addRes.ErrorCode);
            Assert.Equal(["action", "human"], addRes.Plan!.Added);
            Assert.Contains("\r\n", addRes.Plan.Text);
            Assert.Contains("\"futureKey\": 42", addRes.Plan.Text);
            Assert.Contains("\"toolProfile\": \"core\"", addRes.Plan.Text);

            var timeoutRes = await adapter.WriteStoreOnlyOperationalKeyAsync(
                addRes.WrittenBytes, StoreOnlyOperationalKey.ActionTimeoutMs, SettingValue.FromInt(15_000));
            Assert.True(timeoutRes.Ok, timeoutRes.ErrorCode);
            Assert.Equal(SettingRestart.Session, timeoutRes.Plan!.Restart);
            Assert.Contains("\"actionTimeoutMs\": 15000", timeoutRes.Plan.Text);

            var deviceRes = await adapter.WriteStoreOnlyOperationalKeyAsync(
                timeoutRes.WrittenBytes, StoreOnlyOperationalKey.DefaultDevice, SettingValue.FromString("iPhone 15"));
            Assert.True(deviceRes.Ok, deviceRes.ErrorCode);
            Assert.Contains("\"defaultDevice\": \"iPhone 15\"", deviceRes.Plan!.Text);

            var vpRes = await adapter.WriteStoreOnlyOperationalKeyAsync(
                deviceRes.WrittenBytes, StoreOnlyOperationalKey.DefaultViewport, SettingValue.FromViewport(1280, 720));
            Assert.True(vpRes.Ok, vpRes.ErrorCode);
            Assert.Contains("\"defaultViewport\"", vpRes.Plan!.Text);
            Assert.Contains("1280", vpRes.Plan.Text);

            var badTimeout = await adapter.WriteStoreOnlyOperationalKeyAsync(
                vpRes.WrittenBytes, StoreOnlyOperationalKey.ActionTimeoutMs, SettingValue.FromInt(0));
            Assert.False(badTimeout.Ok);
            Assert.Equal("invalid-setting-value", badTimeout.ErrorCode);

            var removeRes = await adapter.RepairCapabilitiesAsync(
                vpRes.WrittenBytes, ["read", "navigation", "action", "human"], CapabilityRepairMode.RemoveList);
            Assert.True(removeRes.Ok, removeRes.ErrorCode);
            Assert.DoesNotContain("\"capabilities\"", removeRes.Plan!.Text);
            Assert.Contains("\"actionTimeoutMs\": 15000", removeRes.Plan.Text);
            Assert.Contains("\r\n", removeRes.Plan.Text);

            // UTF-8 BOM config.json is refused as malformed with zero mutation.
            var bomPath = Path.Combine(root, "bom-config.json");
            var bomBytes = new byte[] { 0xEF, 0xBB, 0xBF }.Concat(Encoding.UTF8.GetBytes("{\"user\":{\"capabilities\":[\"read\"]}}\n")).ToArray();
            WriteUserOwnedFile(bomPath, bomBytes);
            var bomAdapter = new ConfigJsonRepairAdapter(bomPath, isConfigReadOnlyProvider: () => false);
            var bomRes = await bomAdapter.RepairCapabilitiesAsync(bomBytes, ["read", "action"], CapabilityRepairMode.AddMissing);
            Assert.False(bomRes.Ok);
            Assert.Equal("malformed", bomRes.ErrorCode);
            Assert.Equal(bomBytes, File.ReadAllBytes(bomPath));

            // First-time create race (without MOVEFILE_REPLACE_EXISTING) fails closed without clobbering.
            var racePath = Path.Combine(root, "race-config.json");
            var racerBytes = Encoding.UTF8.GetBytes("{\"user\":{\"defaultDevice\":\"Pixel 8\"}}\n");
            var raceStore = new WindowsPrivateSettingsFileStore(
                null, null, null, requireParentDpDacl: false,
                beforeFirstCreateMoveHook: p => WriteUserOwnedFile(p, racerBytes));
            var raceAdapter = new ConfigJsonRepairAdapter(racePath, isConfigReadOnlyProvider: () => false, fileStore: raceStore);
            var raceRes = await raceAdapter.WriteStoreOnlyOperationalKeyAsync(
                expectedBeforeBytes: null, StoreOnlyOperationalKey.ActionTimeoutMs, SettingValue.FromInt(9000));
            Assert.False(raceRes.Ok);
            Assert.Equal("file-changed-concurrently", raceRes.ErrorCode);
            Assert.Equal(racerBytes, File.ReadAllBytes(racePath));
        }
        finally
        {
            CleanupDir(root);
        }
    }

    [Fact]
    public async Task ConfigJsonRepairAdapterEnforcesH5ReadOnlyAndToctouConflict()
    {
        var root = CreateTempRoot("browxai-w3b3-cfg-h5");
        try
        {
            var cfgPath = Path.Combine(root, "config.json");
            var initialBytes = Encoding.UTF8.GetBytes("{\"user\":{\"capabilities\":[\"read\"]}}\n");
            WriteUserOwnedFile(cfgPath, initialBytes);

            var hookRan = false;
            var roAdapter = new ConfigJsonRepairAdapter(
                cfgPath, isConfigReadOnlyProvider: () => true, beforeToctouReReadHook: () => hookRan = true);

            Assert.Equal("config-readonly", (await roAdapter.RepairCapabilitiesAsync(initialBytes, ["read", "action"], CapabilityRepairMode.AddMissing)).ErrorCode);
            Assert.Equal("config-readonly", (await roAdapter.WriteStoreOnlyOperationalKeyAsync(initialBytes, StoreOnlyOperationalKey.ActionTimeoutMs, SettingValue.FromInt(10_000))).ErrorCode);
            Assert.False(hookRan);

            var concurrentBytes = Encoding.UTF8.GetBytes("{\"user\":{\"capabilities\":[\"read\",\"human\"]}}\n");
            var toctouAdapter = new ConfigJsonRepairAdapter(
                cfgPath, isConfigReadOnlyProvider: () => false,
                beforeToctouReReadHook: () => WriteUserOwnedFile(cfgPath, concurrentBytes));
            var toctouRes = await toctouAdapter.RepairCapabilitiesAsync(initialBytes, ["read", "action"], CapabilityRepairMode.AddMissing);
            Assert.False(toctouRes.Ok);
            Assert.Equal("file-changed-concurrently", toctouRes.ErrorCode);
            Assert.Equal(concurrentBytes, File.ReadAllBytes(cfgPath));
        }
        finally
        {
            CleanupDir(root);
        }
    }

    [WindowsOnlyFact]
    [SupportedOSPlatform("windows")]
    public async Task LiveWin32ConfigJsonRepairEnforcesDpAclsJunctionHardlinkRefusalAndRollback()
    {
        var root = CreateTempRoot("browxai-w3b3-cfg-win");
        var realDir = Path.Combine(root, "real");
        var juncDir = Path.Combine(root, "junc");
        Directory.CreateDirectory(realDir);
        try
        {
            var realCfg = Path.Combine(realDir, "config.json");
            var initialBytes = Encoding.UTF8.GetBytes("{\n  \"user\": {\n    \"capabilities\": [\"read\"]\n  }\n}\n");
            WriteUserOwnedFile(realCfg, initialBytes);

            RunMklink("/J", juncDir, realDir);

            // 1. Live NTFS junction parent refused with zero mutation.
            var juncAdapter = new ConfigJsonRepairAdapter(Path.Combine(juncDir, "config.json"), () => false);
            var juncRes = await juncAdapter.RepairCapabilitiesAsync(initialBytes, ["read", "navigation"], CapabilityRepairMode.AddMissing);
            Assert.False(juncRes.Ok);
            Assert.Equal("reparse-point-refused", juncRes.ErrorCode);
            Assert.Equal(initialBytes, File.ReadAllBytes(realCfg));

            // 2. Live NTFS hardlink (mklink /H, nNumberOfLinks == 2) refused fail-closed without mutation.
            var hardlinkedCfg = Path.Combine(realDir, "config-hardlink.json");
            RunMklink("/H", hardlinkedCfg, realCfg);
            try
            {
                var hlAdapter = new ConfigJsonRepairAdapter(realCfg, () => false);
                var hlRes = await hlAdapter.RepairCapabilitiesAsync(initialBytes, ["read", "navigation"], CapabilityRepairMode.AddMissing);
                Assert.False(hlRes.Ok);
                Assert.Equal("hardlink-refused", hlRes.ErrorCode);
                Assert.Equal(initialBytes, File.ReadAllBytes(realCfg));
            }
            finally
            {
                if (File.Exists(hardlinkedCfg)) File.Delete(hardlinkedCfg);
            }

            // 3. Real single-link write stamps O:<sid>D:P on BOTH target and .bak.
            var sid = WindowsSecurityPrimitives.GetCurrentUserSid();
            var realAdapter = new ConfigJsonRepairAdapter(realCfg, () => false);
            var okRes = await realAdapter.RepairCapabilitiesAsync(initialBytes, ["read", "navigation"], CapabilityRepairMode.AddMissing);
            Assert.True(okRes.Ok, okRes.ErrorCode);
            Assert.True(WindowsSecurityPrimitives.VerifyPathNoReparseAndOwnerDacl(realCfg, sid));
            Assert.True(WindowsSecurityPrimitives.VerifyPathNoReparseAndOwnerDacl(realAdapter.BackupPath, sid));

            // 4. Post-replace DACL failure deterministically rolls back to prior bytes.
            var beforeRollback = File.ReadAllBytes(realCfg);
            var rollbackStore = new WindowsPrivateSettingsFileStore(
                null,
                afterReplaceBeforePostDaclHook: (_, _) => throw new UnauthorizedAccessException("Injected post-replace failure."),
                rollbackOverride: null,
                requireParentDpDacl: false);
            var rbRes = await new ConfigJsonRepairAdapter(realCfg, () => false, fileStore: rollbackStore)
                .WriteStoreOnlyOperationalKeyAsync(beforeRollback, StoreOnlyOperationalKey.ActionTimeoutMs, SettingValue.FromInt(20_000));
            Assert.False(rbRes.Ok);
            Assert.Equal("post-replace-dacl-rolled-back", rbRes.ErrorCode);
            Assert.Equal(beforeRollback, File.ReadAllBytes(realCfg));
            Assert.True(WindowsSecurityPrimitives.VerifyPathNoReparseAndOwnerDacl(realCfg, sid));

            // 5. VerifyDirectoryChainNoReparse fails closed when depth cap is exceeded.
            Assert.False(WindowsSecurityPrimitives.VerifyDirectoryChainNoReparse(realDir, maxDepth: 1));
        }
        finally
        {
            CleanupDir(root, juncDir);
        }
    }

    // =========================================================================
    // 2. McpClientConfigAdapter tests
    // =========================================================================

    [Fact]
    public async Task McpClientConfigAdapterRoundTripsPreservesOrderAndCommentsAndHidesRawBytes()
    {
        var root = CreateTempRoot("browxai-w3b3-mcp");
        try
        {
            // Required H5 constructor parameter & zero byte[] properties on public MCP results.
            Assert.Throws<ArgumentNullException>(() => new McpClientConfigAdapter(null!));
            Assert.DoesNotContain(typeof(McpClientInspectionOutcome).GetProperties(), p => p.PropertyType == typeof(byte[]));
            Assert.DoesNotContain(typeof(McpClientWriteResult).GetProperties(), p => p.PropertyType == typeof(byte[]));

            var userProfile = Path.Combine(root, "profile");
            var appData = Path.Combine(root, "roaming");
            var codexHome = Path.Combine(root, "codex-home");
            Directory.CreateDirectory(userProfile);
            Directory.CreateDirectory(Path.Combine(appData, "Claude"));
            Directory.CreateDirectory(Path.Combine(userProfile, ".cursor"));
            Directory.CreateDirectory(codexHome);

            var tick = new DateTimeOffset(2026, 4, 20, 12, 0, 0, TimeSpan.Zero);
            var adapter = new McpClientConfigAdapter(
                isConfigReadOnlyProvider: () => false,
                userProfileDir: userProfile,
                appDataDir: appData,
                codexHomeDir: codexHome,
                pathResolver: new PassThroughPathResolver(),
                utcNowProvider: () => { tick = tick.AddSeconds(1); return tick; });

            // Antigravity omitted when absent; other 4 clients visible.
            var visibleBefore = adapter.InspectAllClients(SampleBridgeExe);
            Assert.Equal(4, visibleBefore.Count);
            Assert.DoesNotContain(visibleBefore, c => c.Descriptor.Id == WindowsMcpClientId.Antigravity);

            // Seed Claude Desktop with specific JSON key order (zFirst before aSecond) + sibling token.
            var claudePath = adapter.ResolveClientConfigPath(WindowsMcpClientId.ClaudeDesktop)!;
            var claudeInitial = Encoding.UTF8.GetBytes("""
                {
                  "zFirst": true,
                  "mcpServers": {
                    "zebra": { "command": "C:\\Tools\\z.exe", "env": { "API_TOKEN": "keep-me-intact" } },
                    "alpha": { "command": "C:\\Tools\\a.exe" }
                  },
                  "aSecond": 7
                }
                """);
            WriteUserOwnedFile(claudePath, claudeInitial);

            var claudeBefore = adapter.InspectClient(WindowsMcpClientId.ClaudeDesktop, SampleBridgeExe);
            Assert.Equal(claudeInitial.Length, claudeBefore.ContentLength);
            Assert.Equal(McpClientConfigAdapter.ComputeContentSha256Hex(claudeInitial), claudeBefore.ContentSha256Hex);

            var claudeAdd = await adapter.ApplyOperationAsync(
                WindowsMcpClientId.ClaudeDesktop, McpConfigOperation.Add, SampleBridgeExe, claudeBefore.ContentSha256Hex);
            Assert.True(claudeAdd.Ok, claudeAdd.ErrorCode);
            Assert.True(claudeAdd.Changed);
            Assert.NotNull(claudeAdd.BackupPath);
            Assert.Equal(Path.GetDirectoryName(claudePath), Path.GetDirectoryName(claudeAdd.BackupPath));

            var claudeText = File.ReadAllText(claudePath);
            Assert.Contains("keep-me-intact", claudeText);
            Assert.True(claudeText.IndexOf("\"zFirst\"", StringComparison.Ordinal) < claudeText.IndexOf("\"aSecond\"", StringComparison.Ordinal));
            Assert.True(claudeText.IndexOf("\"zebra\"", StringComparison.Ordinal) < claudeText.IndexOf("\"alpha\"", StringComparison.Ordinal));

            // Idempotent re-add produces NoChange with zero extra backups.
            var claudeNoOp = await adapter.ApplyOperationAsync(
                WindowsMcpClientId.ClaudeDesktop, McpConfigOperation.Add, SampleBridgeExe, claudeAdd.ContentSha256Hex);
            Assert.True(claudeNoOp.Ok);
            Assert.False(claudeNoOp.Changed);
            Assert.Null(claudeNoOp.BackupPath);

            // Claude Code create + remove, Cursor create, Antigravity detection + agy-compact.
            var ccAdd = await adapter.ApplyOperationAsync(WindowsMcpClientId.ClaudeCode, McpConfigOperation.Add, SampleBridgeExe, null);
            Assert.True(ccAdd.Ok, ccAdd.ErrorCode);
            var ccRem = await adapter.ApplyOperationAsync(WindowsMcpClientId.ClaudeCode, McpConfigOperation.Remove, null, ccAdd.ContentSha256Hex);
            Assert.True(ccRem.Ok, ccRem.ErrorCode);
            Assert.Equal(McpClientConfigStatusKind.NotConnected, adapter.InspectClient(WindowsMcpClientId.ClaudeCode, SampleBridgeExe).Status.Kind);

            Assert.True((await adapter.ApplyOperationAsync(WindowsMcpClientId.Cursor, McpConfigOperation.Add, SampleBridgeExe, null)).Ok);

            Directory.CreateDirectory(Path.Combine(userProfile, ".gemini", "config"));
            var agyOutcome = Assert.Single(adapter.InspectAllClients(SampleBridgeExe), c => c.Descriptor.Id == WindowsMcpClientId.Antigravity);
            Assert.Equal("agy-compact", agyOutcome.Descriptor.RecommendedToolProfile);
            Assert.True((await adapter.ApplyOperationAsync(WindowsMcpClientId.Antigravity, McpConfigOperation.Add, SampleBridgeExe, null)).Ok);

            // Codex TOML preserves comments and other servers verbatim across Add + Remove.
            var codexPath = adapter.ResolveClientConfigPath(WindowsMcpClientId.Codex)!;
            var codexInitial = Encoding.UTF8.GetBytes("# top user comment\nmodel = \"gpt-5\"\n\n# other server comment\n[mcp_servers.other]\ncommand = \"C:\\\\other.exe\" # inline comment\n");
            WriteUserOwnedFile(codexPath, codexInitial);
            var codexAdd = await adapter.ApplyOperationAsync(
                WindowsMcpClientId.Codex, McpConfigOperation.Add, SampleBridgeExe, McpClientConfigAdapter.ComputeContentSha256Hex(codexInitial));
            Assert.True(codexAdd.Ok, codexAdd.ErrorCode);
            var codexAfterAdd = File.ReadAllText(codexPath);
            Assert.Contains("# top user comment", codexAfterAdd);
            Assert.Contains("# other server comment", codexAfterAdd);
            Assert.Contains("command = \"C:\\\\other.exe\" # inline comment", codexAfterAdd);
            Assert.Contains("[mcp_servers.browxai]", codexAfterAdd);

            var codexRem = await adapter.ApplyOperationAsync(WindowsMcpClientId.Codex, McpConfigOperation.Remove, null, codexAdd.ContentSha256Hex);
            Assert.True(codexRem.Ok, codexRem.ErrorCode);
            var codexAfterRem = File.ReadAllText(codexPath);
            Assert.DoesNotContain("[mcp_servers.browxai]", codexAfterRem);
            Assert.Contains("# top user comment", codexAfterRem);
            Assert.Contains("# other server comment", codexAfterRem);
        }
        finally
        {
            CleanupDir(root);
        }
    }

    [Fact]
    public async Task McpClientConfigAdapterGuardsCodexHomeValidationBackupRegexAndAllFilesStaticScan()
    {
        var root = CreateTempRoot("browxai-w3b3-mcp-guard");
        try
        {
            var userProfile = Path.Combine(root, "profile");
            var appData = Path.Combine(root, "roaming");
            Directory.CreateDirectory(userProfile);
            Directory.CreateDirectory(Path.Combine(appData, "Claude"));
            Directory.CreateDirectory(Path.Combine(userProfile, ".codex"));

            var resolver = new PassThroughPathResolver();

            // 1. Bad CODEX_HOME values (relative, UNC, \\?\, \\.\) fall back to <profile>\.codex\config.toml.
            foreach (var badCodex in new[] { @"relative\codex", @"\\server\share\codex", @"\\?\C:\codex", @"\\.\C:\codex" })
            {
                Assert.Null(McpClientsWindowsModel.ValidateCodexHomePath(badCodex));
                var fallbackPath = McpClientsWindowsModel.ResolveConfigPath(
                    WindowsMcpClientId.Codex, @"C:\Users\Alice", @"C:\Users\Alice\AppData\Roaming", badCodex);
                Assert.Equal(@"C:\Users\Alice\.codex\config.toml", fallbackPath);
            }

            // 2. BackupRetentionPolicy exact stamp regex refuses loose suffixes while matching valid stamps.
            var looseSiblings = new[]
            {
                "mcp.json",
                "mcp.json.browxai.bak.manual",
                "mcp.json.browxai.bak.notes",
                "mcp.json.browxai.bak.20260420T120001000Z",
                "mcp.json.browxai.bak.20260420T120002000Z",
                "mcp.json.browxai.bak.20260420T120003000Z-001",
            };
            var pruned = BackupRetentionPolicy.SelectBackupsToPrune(looseSiblings, "mcp.json", maxRetained: 1);
            Assert.Equal(["mcp.json.browxai.bak.20260420T120002000Z", "mcp.json.browxai.bak.20260420T120001000Z"], pruned);
            Assert.DoesNotContain("mcp.json.browxai.bak.manual", pruned);

            // 3. H5 read-only, .cmd/.bat/.ps1 shims, bare PATH binary, malformed JSON/TOML refused.
            var roAdapter = new McpClientConfigAdapter(() => true, userProfile, appData, pathResolver: resolver);
            Assert.Equal("config-readonly", (await roAdapter.ApplyOperationAsync(WindowsMcpClientId.ClaudeDesktop, McpConfigOperation.Add, SampleBridgeExe, null)).ErrorCode);

            var adapter = new McpClientConfigAdapter(() => false, userProfile, appData, pathResolver: resolver);
            foreach (var badShim in new[] { @"C:\B\browxai.cmd", @"C:\B\browxai.bat", @"C:\B\browxai.ps1" })
            {
                Assert.Equal("script-shim-refused", (await adapter.ApplyOperationAsync(WindowsMcpClientId.ClaudeDesktop, McpConfigOperation.Add, badShim, null)).ErrorCode);
            }
            Assert.Equal("invalid-launcher-path", (await adapter.ApplyOperationAsync(WindowsMcpClientId.ClaudeDesktop, McpConfigOperation.Add, "browxai.exe", null)).ErrorCode);

            var claudePath = adapter.ResolveClientConfigPath(WindowsMcpClientId.ClaudeDesktop)!;
            var malformedJson = Encoding.UTF8.GetBytes("{ \"mcpServers\": [broken");
            WriteUserOwnedFile(claudePath, malformedJson);
            Assert.Equal("invalid-json", (await adapter.ApplyOperationAsync(
                WindowsMcpClientId.ClaudeDesktop, McpConfigOperation.Add, SampleBridgeExe, McpClientConfigAdapter.ComputeContentSha256Hex(malformedJson))).ErrorCode);
            Assert.Single(Directory.GetFiles(Path.GetDirectoryName(claudePath)!));

            var codexPath = adapter.ResolveClientConfigPath(WindowsMcpClientId.Codex)!;
            var malformedToml = Encoding.UTF8.GetBytes("[mcp_servers.browxai\ncommand = \"C:\\\\a.exe\"\n");
            WriteUserOwnedFile(codexPath, malformedToml);
            Assert.Equal("invalid-toml", (await adapter.ApplyOperationAsync(
                WindowsMcpClientId.Codex, McpConfigOperation.Add, SampleBridgeExe, McpClientConfigAdapter.ComputeContentSha256Hex(malformedToml))).ErrorCode);
            Assert.Single(Directory.GetFiles(Path.GetDirectoryName(codexPath)!));

            // 4. First-time create race refuses without clobbering.
            var raceStore = new WindowsMcpConfigFileStore(
                null, null, null,
                beforeFirstCreateMoveHook: p => WriteUserOwnedText(p, "{\"mcpServers\":{\"racer\":{\"command\":\"C:\\\\r.exe\"}}}\n"));
            var raceAdapter = new McpClientConfigAdapter(() => false, userProfile, appData, fileStore: raceStore, pathResolver: resolver);
            var raceRes = await raceAdapter.ApplyOperationAsync(WindowsMcpClientId.Cursor, McpConfigOperation.Add, SampleBridgeExe, null);
            Assert.False(raceRes.Ok);
            Assert.Equal("file-changed-concurrently", raceRes.ErrorCode);
            Assert.Contains("\"racer\"", File.ReadAllText(raceAdapter.ResolveClientConfigPath(WindowsMcpClientId.Cursor)!));

            // 5. Static invariant over ALL 4 W3b3 production files: ZERO Process.Start or ShellExecute.
            foreach (var prodFile in new[]
            {
                "ConfigJsonRepairAdapter.cs",
                "McpClientConfigAdapter.cs",
                "SafeLogRevealAdapter.cs",
                "WindowsInstalledAppsEnumerator.cs",
            })
            {
                var lines = File.ReadAllLines(Path.Combine(GoldenFixtures.RepoRoot, "windows", "Browxai.Platform.Windows", prodFile));
                var codeOnly = string.Join('\n', lines.Where(l => !l.TrimStart().StartsWith("//", StringComparison.Ordinal)));
                Assert.DoesNotContain("Process.Start", codeOnly, StringComparison.Ordinal);
                Assert.DoesNotContain("ProcessStartInfo", codeOnly, StringComparison.Ordinal);
                Assert.DoesNotContain("ShellExecute", codeOnly, StringComparison.Ordinal);
                Assert.DoesNotContain("UseShellExecute", codeOnly, StringComparison.Ordinal);
            }
        }
        finally
        {
            CleanupDir(root);
        }
    }

    [WindowsOnlyFact]
    [SupportedOSPlatform("windows")]
    public async Task LiveWin32McpClientPreservesCustomTargetDaclRefusesHardlinkJunctionAndPrunesSafely()
    {
        var root = CreateTempRoot("browxai-w3b3-mcp-win");
        var realAppData = Path.Combine(root, "roaming");
        var realClaudeDir = Path.Combine(realAppData, "Claude");
        var juncAppData = Path.Combine(root, "roaming-junc");
        var juncClaudeDir = Path.Combine(juncAppData, "Claude");
        var binDir = Path.Combine(root, "bin");
        var juncBinDir = Path.Combine(root, "bin-junc");
        var juncCodexHome = Path.Combine(root, "codex-junc");
        var realCodexTarget = Path.Combine(root, "codex-real");
        Directory.CreateDirectory(realClaudeDir);
        Directory.CreateDirectory(juncAppData);
        Directory.CreateDirectory(binDir);
        Directory.CreateDirectory(realCodexTarget);
        try
        {
            var bridgeExeA = Path.Combine(binDir, "browxai-a.exe");
            var bridgeExeB = Path.Combine(binDir, "browxai-b.exe");
            File.WriteAllBytes(bridgeExeA, "MZ"u8.ToArray());
            File.WriteAllBytes(bridgeExeB, "MZ"u8.ToArray());

            RunMklink("/J", juncClaudeDir, realClaudeDir);
            RunMklink("/J", juncBinDir, binDir);
            RunMklink("/J", juncCodexHome, realCodexTarget);

            // 1. Reparse-pointed CODEX_HOME falls back cleanly to <userProfile>\.codex\config.toml.
            var fallbackCodexAdapter = new McpClientConfigAdapter(() => false, userProfileDir: root, appDataDir: realAppData, codexHomeDir: juncCodexHome);
            Assert.Equal(Path.Combine(root, ".codex", "config.toml"), fallbackCodexAdapter.ResolveClientConfigPath(WindowsMcpClientId.Codex), StringComparer.OrdinalIgnoreCase);

            // 2. Seed MCP target file with custom DACL granting BOTH current user AND SYSTEM (S-1-5-18).
            var sid = WindowsSecurityPrimitives.GetCurrentUserSid();
            var customTargetSddl = $"O:{sid}D:P(A;;GA;;;{sid})(A;;GA;;;SY)";
            var realCfgPath = Path.Combine(realClaudeDir, "claude_desktop_config.json");
            var seedBytes = Encoding.UTF8.GetBytes("{\"mcpServers\":{\"other\":{\"command\":\"C:\\\\x.exe\"}}}\n");
            CreateFileWithSddlWin32(realCfgPath, seedBytes, customTargetSddl);
            var sddlBefore = WindowsSecurityPrimitives.ReadPathOwnerAndDaclSddl(realCfgPath);
            Assert.Contains("SY", sddlBefore, StringComparison.OrdinalIgnoreCase);

            // 3. Junction parent and bridge inside junction refused without mutating target.
            var juncAdapter = new McpClientConfigAdapter(() => false, root, juncAppData);
            Assert.Equal("reparse-point-refused", (await juncAdapter.ApplyOperationAsync(
                WindowsMcpClientId.ClaudeDesktop, McpConfigOperation.Add, bridgeExeA, McpClientConfigAdapter.ComputeContentSha256Hex(seedBytes))).ErrorCode);

            var plainAdapter = new McpClientConfigAdapter(() => false, root, realAppData, maxRetainedBackups: 2);
            Assert.Equal("reparse-point-refused", (await plainAdapter.ApplyOperationAsync(
                WindowsMcpClientId.ClaudeDesktop, McpConfigOperation.Add, Path.Combine(juncBinDir, "browxai-a.exe"), McpClientConfigAdapter.ComputeContentSha256Hex(seedBytes))).ErrorCode);

            // 4. Hardlinked MCP config (mklink /H) refused fail-closed without mutation.
            var hlMcp = Path.Combine(realClaudeDir, "claude-hl.json");
            RunMklink("/H", hlMcp, realCfgPath);
            try
            {
                var hlRes = await plainAdapter.ApplyOperationAsync(
                    WindowsMcpClientId.ClaudeDesktop, McpConfigOperation.Add, bridgeExeA, McpClientConfigAdapter.ComputeContentSha256Hex(seedBytes));
                Assert.False(hlRes.Ok);
                Assert.Equal("hardlink-refused", hlRes.ErrorCode);
                Assert.Equal(seedBytes, File.ReadAllBytes(realCfgPath));
            }
            finally
            {
                if (File.Exists(hlMcp)) File.Delete(hlMcp);
            }

            // 5. Same-dir D:P bounded backups + retention pruning (cap = 2 across 4 writes) WHILE
            //    preserving the target file's custom SYSTEM+owner DACL intact!
            var unrelatedSibling = Path.Combine(realClaudeDir, "user-notes.txt");
            File.WriteAllText(unrelatedSibling, "do-not-delete");

            // Plant an old hardlinked backup (nNumberOfLinks == 2) that pruning MUST skip cleanly!
            var oldBakPrimary = Path.Combine(realClaudeDir, "claude_desktop_config.json.browxai.bak.20200101T000000000Z");
            var oldBakLink = Path.Combine(realClaudeDir, "external-hardlink-pin.bak");
            WriteUserOwnedText(oldBakPrimary, "old-linked-backup");
            RunMklink("/H", oldBakLink, oldBakPrimary);

            var stamp = new DateTimeOffset(2026, 4, 20, 14, 0, 0, TimeSpan.Zero);
            var boundedAdapter = new McpClientConfigAdapter(
                () => false, root, realAppData,
                utcNowProvider: () => { stamp = stamp.AddSeconds(5); return stamp; },
                maxRetainedBackups: 2);

            var currentSha = McpClientConfigAdapter.ComputeContentSha256Hex(seedBytes);
            var createdBackups = new List<string>();
            for (var i = 0; i < 4; i++)
            {
                var exe = (i % 2 == 0) ? bridgeExeA : bridgeExeB;
                var res = await boundedAdapter.ApplyOperationAsync(WindowsMcpClientId.ClaudeDesktop, McpConfigOperation.Update, exe, currentSha);
                Assert.True(res.Ok, $"Write {i} failed: {res.ErrorCode}");
                Assert.NotNull(res.BackupPath);
                createdBackups.Add(Path.GetFileName(res.BackupPath!));
                currentSha = res.ContentSha256Hex!;
            }

            // Target STILL preserves its custom SYSTEM+owner DACL (never stripped to single-ACE D:P!).
            var sddlAfter = WindowsSecurityPrimitives.ReadPathOwnerAndDaclSddl(realCfgPath);
            Assert.Contains("SY", sddlAfter, StringComparison.OrdinalIgnoreCase);
            Assert.False(WindowsSecurityPrimitives.VerifyPathNoReparseAndOwnerDacl(realCfgPath, sid));

            // Newest 2 backups retained with strict owner-only O:<sid>D:P; older 2 normal backups pruned;
            // hardlinked old backup was safely skipped; unrelated sibling intact!
            Assert.True(File.Exists(unrelatedSibling));
            Assert.True(File.Exists(oldBakPrimary));
            Assert.False(File.Exists(Path.Combine(realClaudeDir, createdBackups[0])));
            Assert.False(File.Exists(Path.Combine(realClaudeDir, createdBackups[1])));
            foreach (var retained in createdBackups.Skip(2))
            {
                var bakPath = Path.Combine(realClaudeDir, retained);
                Assert.True(File.Exists(bakPath));
                Assert.True(WindowsSecurityPrimitives.VerifyPathNoReparseAndOwnerDacl(bakPath, sid));
            }
            if (File.Exists(oldBakLink)) File.Delete(oldBakLink);

            // 6. Foreign-owned backup and live reparse backup are skipped cleanly by TryDeleteOwnedNonReparseFile!
            var foreignStore = new WindowsMcpConfigFileStore(ownerSidProvider: () => "S-1-5-21-999999999-888888888-777777777-1001");
            Assert.False(foreignStore.TryDeleteOwnedNonReparseFile(Path.Combine(realClaudeDir, createdBackups[2])));
            Assert.True(File.Exists(Path.Combine(realClaudeDir, createdBackups[2])));
            var reparseBak = Path.Combine(realClaudeDir, "claude_desktop_config.json.browxai.bak.20190101T000000000Z");
            RunMklink("/J", reparseBak, realCodexTarget);
            Assert.False(WindowsMcpConfigFileStore.Default.TryDeleteOwnedNonReparseFile(reparseBak));
            Assert.True(Directory.Exists(reparseBak));
            Directory.Delete(reparseBak, recursive: false);

            // 7. Failed post-replace rolls back AND preserves the target file's custom SYSTEM+owner DACL!
            var preFailBytes = File.ReadAllBytes(realCfgPath);
            var failStore = new WindowsMcpConfigFileStore(
                null,
                afterReplaceBeforePostDaclHook: (_, _) => throw new UnauthorizedAccessException("Injected failure."));
            var failAdapter = new McpClientConfigAdapter(() => false, root, realAppData, fileStore: failStore, maxRetainedBackups: 2);
            var failRes = await failAdapter.ApplyOperationAsync(
                WindowsMcpClientId.ClaudeDesktop, McpConfigOperation.Update, bridgeExeA, McpClientConfigAdapter.ComputeContentSha256Hex(preFailBytes));
            Assert.False(failRes.Ok);
            Assert.Equal("post-replace-dacl-rolled-back", failRes.ErrorCode);
            Assert.Equal(preFailBytes, File.ReadAllBytes(realCfgPath));
            Assert.Contains("SY", WindowsSecurityPrimitives.ReadPathOwnerAndDaclSddl(realCfgPath), StringComparison.OrdinalIgnoreCase);
        }
        finally
        {
            CleanupDir(root, juncClaudeDir, juncBinDir, juncCodexHome);
        }
    }

    // =========================================================================
    // 3. SafeLogRevealAdapter + StorageWorkspaceGuard bridge tests
    // =========================================================================

    [Fact]
    public void SafeLogRevealAdapterWorkspaceBridgeAndMsixRootContainment()
    {
        var resolver = new PassThroughPathResolver();
        const string localBrowxai = @"C:\Users\Alice\AppData\Local\Browxai";
        const string roamingBrowxai = @"C:\Users\Alice\AppData\Roaming\browxai";
        const string profile = @"C:\Users\Alice";

        var okWs = SafeLogRevealAdapter.ResolveAndValidateStorageWorkspacePath(
            @"C:\Users\Alice\Projects\demo", localBrowxai, roamingBrowxai, profile, resolver);
        Assert.True(okWs.Allowed);
        Assert.Equal(@"C:\Users\Alice\Projects\demo", okWs.CanonicalPath);

        resolver.Overrides[@"C:\Work\tricky"] = PathResolutionResult.Success(localBrowxai, traversedReparsePoint: true);
        var juncWs = SafeLogRevealAdapter.ResolveAndValidateStorageWorkspacePath(
            @"C:\Work\tricky", localBrowxai, roamingBrowxai, profile, resolver);
        Assert.False(juncWs.Allowed);
        Assert.Equal("reparse-point-refused", juncWs.ErrorCode);

        // MSIX PackageRootFolder containment: strictly under %ProgramFiles%\WindowsApps\ or %SystemRoot%\SystemApps\.
        Assert.True(WindowsRegistryMsixAppsSource.IsAllowedMsixPackageRoot(
            @"C:\Program Files\WindowsApps\Contoso.App_1.0.0.0_x64__0000000000000", @"C:\Program Files", @"C:\Windows"));
        Assert.True(WindowsRegistryMsixAppsSource.IsAllowedMsixPackageRoot(
            @"C:\Windows\SystemApps\Microsoft.Windows.Search_cw5n1h2txyewy", @"C:\Program Files", @"C:\Windows"));
        Assert.False(WindowsRegistryMsixAppsSource.IsAllowedMsixPackageRoot(
            @"C:\Users\Alice\AppData\Local\EvilApp", @"C:\Program Files", @"C:\Windows"));
        Assert.False(WindowsRegistryMsixAppsSource.IsAllowedMsixPackageRoot(
            @"C:\Program Files\WindowsApps", @"C:\Program Files", @"C:\Windows"));
    }

    [WindowsOnlyFact]
    [SupportedOSPlatform("windows")]
    public void LiveWin32SafeLogRevealAndStorageWorkspaceJunctionContainment()
    {
        var root = CreateTempRoot("browxai-w3b3-reveal");
        var allowedRoot = Path.Combine(root, "Browxai");
        var logsDir = Path.Combine(allowedRoot, "Logs");
        var outsideDir = Path.Combine(root, "Outside");
        var escapeJunc = Path.Combine(allowedRoot, "EscapedLogs");
        var wsJuncToBrowxai = Path.Combine(root, "ws-junc");
        CreateUserOwnedDir(allowedRoot);
        CreateUserOwnedDir(logsDir);
        CreateUserOwnedDir(outsideDir);
        try
        {
            var validLog = Path.Combine(logsDir, "browxai.log");
            var outsideLog = Path.Combine(outsideDir, "secret.log");
            var plantedExe = Path.Combine(logsDir, "evil.exe");
            var plantedLnk = Path.Combine(logsDir, "evil.lnk");
            var plantedBat = Path.Combine(logsDir, "evil.bat");
            var plantedTxt = Path.Combine(logsDir, "notes.txt");
            var emptyStemLog = Path.Combine(logsDir, ".log");

            WriteUserOwnedText(validLog, "daemon log line\n");
            WriteUserOwnedText(outsideLog, "outside log\n");
            WriteUserOwnedFile(plantedExe, "MZ"u8.ToArray());
            WriteUserOwnedFile(plantedLnk, BuildMinimalShellLinkBytes(plantedExe));
            WriteUserOwnedText(plantedBat, "@echo off\n");
            WriteUserOwnedText(plantedTxt, "plain text\n");
            WriteUserOwnedText(emptyStemLog, "dot log\n");

            RunMklink("/J", escapeJunc, outsideDir);
            RunMklink("/J", wsJuncToBrowxai, allowedRoot);

            var invoker = new RecordingShellRevealInvoker();
            var adapter = new SafeLogRevealAdapter(allowedRoot, invoker);

            var logOutcome = adapter.RevealLogTarget(validLog);
            Assert.True(logOutcome.Ok, logOutcome.ErrorCode);
            Assert.Equal(SafeLogRevealTargetKind.RegularFile, logOutcome.TargetKind);
            Assert.Single(invoker.Invocations);
            Assert.Equal(validLog, invoker.Invocations[0].Path, StringComparer.OrdinalIgnoreCase);

            var dirOutcome = adapter.RevealLogTarget(logsDir);
            Assert.True(dirOutcome.Ok, dirOutcome.ErrorCode);
            Assert.Equal(SafeLogRevealTargetKind.Directory, dirOutcome.TargetKind);
            Assert.Equal(2, invoker.Invocations.Count);

            Assert.Equal("reparse-point-refused", adapter.RevealLogTarget(escapeJunc).ErrorCode);
            Assert.Equal("reparse-point-refused", adapter.RevealLogTarget(Path.Combine(escapeJunc, "secret.log")).ErrorCode);
            foreach (var badTarget in new[] { plantedExe, plantedLnk, plantedBat, plantedTxt, emptyStemLog })
            {
                Assert.Equal("target-not-allowlisted", adapter.RevealLogTarget(badTarget).ErrorCode);
            }
            Assert.Equal("outside-log-root", adapter.RevealLogTarget(outsideLog).ErrorCode);

            var wrongOwnerAdapter = new SafeLogRevealAdapter(allowedRoot, invoker, () => "S-1-5-21-999999999-888888888-777777777-1001");
            Assert.Equal("owner-mismatch", wrongOwnerAdapter.RevealLogTarget(validLog).ErrorCode);
            Assert.Equal(2, invoker.Invocations.Count);

            var roamingBrowxai = Path.Combine(root, "Roaming", "browxai");
            var cleanWs = Path.Combine(root, "CleanWorkspace");
            Directory.CreateDirectory(cleanWs);
            Assert.Equal("reparse-point-refused", SafeLogRevealAdapter.ResolveAndValidateStorageWorkspacePath(wsJuncToBrowxai, allowedRoot, roamingBrowxai, @"C:\Users\Synth").ErrorCode);
            Assert.Equal("reparse-point-refused", SafeLogRevealAdapter.ResolveAndValidateStorageWorkspacePath(Path.Combine(wsJuncToBrowxai, "future-sub"), allowedRoot, roamingBrowxai, @"C:\Users\Synth").ErrorCode);
            Assert.True(SafeLogRevealAdapter.ResolveAndValidateStorageWorkspacePath(cleanWs, allowedRoot, roamingBrowxai, @"C:\Users\Synth").Allowed);
        }
        finally
        {
            CleanupDir(root, escapeJunc, wsJuncToBrowxai);
        }
    }

    // =========================================================================
    // 4. WindowsInstalledAppsEnumerator tests
    // =========================================================================

    [Fact]
    public void WindowsInstalledAppsEnumeratorSanitizesExcludesSelfRefusesShimsAndDarwinMsiShortcuts()
    {
        var root = CreateTempRoot("browxai-w3b3-apps");
        try
        {
            var startMenu = Path.Combine(root, "StartMenu");
            Directory.CreateDirectory(startMenu);

            // SLDF_HAS_DARWINID (0x00001000) shortcut MUST be refused BEFORE IShellLinkW COM fallback!
            var darwinPath = Path.Combine(startMenu, "MsiAdvertised.lnk");
            File.WriteAllBytes(darwinPath, BuildMinimalShellLinkBytes("", WindowsInstalledAppsEnumerator.ShellLinkFlagHasDarwinId, includeLinkInfo: false));
            var comInvoked = false;
            var darwinResolver = new WindowsShortcutTargetResolver(_ => { comInvoked = true; return @"C:\Apps\msi.exe"; });
            Assert.Null(darwinResolver.TryResolveShortcutTargetPath(darwinPath, WindowsInstalledAppsEnumerator.DefaultMaxShortcutFileBytes));
            Assert.False(comInvoked);

            const string editorExe = @"C:\Apps\Editor\editor.exe";
            const string bannedExe = @"C:\Apps\Blocked\blocked.exe";
            const string consentExe = @"C:\Windows\System32\consent.exe";
            const string selfInstallExe = @"C:\Program Files\Browxai\helper\tool.exe";

            File.WriteAllBytes(Path.Combine(startMenu, "Editor.lnk"), BuildMinimalShellLinkBytes(editorExe));
            File.WriteAllBytes(Path.Combine(startMenu, "Blocked.lnk"), BuildMinimalShellLinkBytes(bannedExe));
            File.WriteAllBytes(Path.Combine(startMenu, "Consent.lnk"), BuildMinimalShellLinkBytes(consentExe));
            File.WriteAllBytes(Path.Combine(startMenu, "SelfTool.lnk"), BuildMinimalShellLinkBytes(selfInstallExe));
            File.WriteAllBytes(Path.Combine(startMenu, "CmdShim.lnk"), BuildMinimalShellLinkBytes(@"C:\Apps\Tools\runner.cmd"));
            File.WriteAllBytes(Path.Combine(startMenu, "BatShim.lnk"), BuildMinimalShellLinkBytes(@"C:\Apps\Tools\launch.bat"));
            File.WriteAllBytes(Path.Combine(startMenu, "Corrupt.lnk"), [0x01, 0x02, 0x03]);

            var metadata = new StubExecutableMetadataInspector(new Dictionary<string, ExecutableMetadataSnapshot>(StringComparer.OrdinalIgnoreCase)
            {
                [editorExe] = new("\u202EBad\tEditor\r\nName" + new string('x', 80), DesktopAppSigner.Authenticode("Trusted\u202EPub", "abcd")),
                [bannedExe] = new("Blocked App", DesktopAppSigner.Unsigned),
                [consentExe] = new("Consent UI", DesktopAppSigner.Unsigned),
            });

            var highReachTerminalPfn = HighReachTables.Windows
                .First(r => r.Category == "terminal").Entries
                .First(e => e.Contains('_', StringComparison.Ordinal));
            var msix = new StubMsixAppsSource(
            [
                new("Contoso.Reader_0000000000000", "App", "Contoso\u2066Reader", "Contoso Corp"),
                new("Kalebtec.Browxai_1234567890abc", "App", "Browxai Self", "Kalebtec"),
                new(highReachTerminalPfn, "App", "ms-resource:AppDisplayName", "Microsoft"),
            ]);

            var self = new WindowsRuntimeSelfIdentity(
                PackageFamilyName: "Kalebtec.Browxai_1234567890abc",
                InstallRootPath: @"C:\Program Files\Browxai");

            var result = new WindowsInstalledAppsEnumerator(
                startMenuRoots: [startMenu],
                pathResolver: new PassThroughPathResolver(),
                metadataInspector: metadata,
                msixSource: msix).Enumerate(
                    windowsSelf: self,
                    existingAlwaysAllowIds: [$"path:{editorExe}"],
                    existingPermabanIds: [$"path:{bannedExe}"]);

            Assert.DoesNotContain(result.Apps, a => a.CanonicalIdentity.Contains("Browxai", StringComparison.OrdinalIgnoreCase));
            Assert.DoesNotContain(result.Apps, a => a.CanonicalIdentity.EndsWith(".cmd", StringComparison.OrdinalIgnoreCase));
            Assert.DoesNotContain(result.Apps, a => a.CanonicalIdentity.EndsWith(".bat", StringComparison.OrdinalIgnoreCase));

            var editor = Assert.Single(result.Apps, a => a.CanonicalIdentity.Equals($"path:{editorExe}", StringComparison.OrdinalIgnoreCase));
            Assert.Equal(InstalledAppConflictKind.AlreadyAlwaysAllowed, editor.Conflict);
            Assert.Null(editor.TeamId);
            Assert.DoesNotContain('\u202E', editor.DisplayName);
            Assert.True(editor.DisplayName.Length <= OperatorPromptModel.AppNameMaxChars);
            Assert.DoesNotContain('\u202E', editor.Publisher!);

            Assert.Equal(InstalledAppConflictKind.Permabanned, Assert.Single(result.Apps, a => a.CanonicalIdentity.Equals($"path:{bannedExe}", StringComparison.OrdinalIgnoreCase)).Conflict);
            Assert.Equal(InstalledAppConflictKind.BuiltInPermabanned, Assert.Single(result.Apps, a => a.CanonicalIdentity.Equals($"path:{consentExe}", StringComparison.OrdinalIgnoreCase)).Conflict);

            var contoso = Assert.Single(result.Apps, a => a.CanonicalIdentity == "aumid:Contoso.Reader_0000000000000!App");
            Assert.DoesNotContain('\u2066', contoso.DisplayName);
            Assert.Null(contoso.TeamId);

            var terminal = Assert.Single(result.Apps, a => a.CanonicalIdentity.Equals($"aumid:{highReachTerminalPfn}!App", StringComparison.OrdinalIgnoreCase));
            Assert.Equal(highReachTerminalPfn.Split('_')[0], terminal.DisplayName, StringComparer.OrdinalIgnoreCase);
            Assert.Equal("terminal", terminal.HighReachCategory);
        }
        finally
        {
            CleanupDir(root);
        }
    }

    [Fact]
    public void AppxManifestParserRefusesDtdAndExtractsValidApplications()
    {
        const string validXml = """
            <?xml version="1.0" encoding="utf-8"?>
            <Package xmlns="http://schemas.microsoft.com/appx/manifest/foundation/windows10"
                     xmlns:uap="http://schemas.microsoft.com/appx/manifest/uap/windows10">
              <Properties>
                <DisplayName>Sample Package</DisplayName>
                <PublisherDisplayName>Sample Publisher</PublisherDisplayName>
              </Properties>
              <Applications>
                <Application Id="App">
                  <uap:VisualElements DisplayName="Sample App" />
                </Application>
              </Applications>
            </Package>
            """;
        var app = Assert.Single(WindowsRegistryMsixAppsSource.ParseAppxManifestXml("Sample.Pkg_0000000000000", Encoding.UTF8.GetBytes(validXml)));
        Assert.Equal("App", app.ApplicationId);
        Assert.Equal("Sample App", app.DisplayName);

        const string xxeXml = """
            <?xml version="1.0"?>
            <!DOCTYPE foo [ <!ENTITY xxe SYSTEM "file:///C:/Windows/win.ini"> ]>
            <Package><Applications><Application Id="App" /></Applications></Package>
            """;
        Assert.Empty(WindowsRegistryMsixAppsSource.ParseAppxManifestXml("Sample.Pkg_0000000000000", Encoding.UTF8.GetBytes(xxeXml)));
    }

    [Fact]
    public void ShortcutPathInALegacyCodePageIsLeftToTheShellLinkFallback()
    {
        static byte[] BuildLink(byte[] target)
        {
            var bytes = new byte[76 + 28 + target.Length + 2];
            bytes[0] = 0x4C;
            new byte[] { 0x01, 0x14, 0x02, 0, 0, 0, 0, 0, 0xC0, 0, 0, 0, 0, 0, 0, 0x46 }.CopyTo(bytes, 4);
            bytes[20] = 0x02; // HasLinkInfo
            var info = bytes.AsSpan(76);
            BinaryPrimitives.WriteUInt32LittleEndian(info, (uint)info.Length);
            info[4] = 28; // LinkInfoHeaderSize without the Unicode offsets
            info[8] = 1; // VolumeIDAndLocalBasePath
            info[16] = 28; // LocalBasePathOffset
            BinaryPrimitives.WriteUInt32LittleEndian(info[24..], (uint)(28 + target.Length + 1));
            target.CopyTo(info[28..]);
            return bytes;
        }

        const string asciiPath = @"C:\Apps\Music\app.exe";
        Assert.Equal(
            asciiPath,
            WindowsInstalledAppsEnumerator.TryParseShellLinkTargetPath(BuildLink(Encoding.ASCII.GetBytes(asciiPath))));
        Assert.Null(
            WindowsInstalledAppsEnumerator.TryParseShellLinkTargetPath(
                BuildLink(Encoding.Latin1.GetBytes("C:\\Apps\\M\u00FAsica\\app.exe"))));
    }

    [Fact]
    public void PackageScanThatReachesItsCapReportsTruncation()
    {
        var apps = Enumerable.Range(0, 3)
            .Select(i => new RawMsixInstalledApp($"Contoso.App{i}_8wekyb3d8bbwe", "App", $"App {i}", null))
            .ToList();

        WindowsInstalledAppsEnumerator Build(int cap) => new(
            startMenuRoots: [],
            msixSource: new StubMsixAppsSource(apps),
            maxMsixPackagesToScan: cap);

        Assert.True(Build(2).Enumerate().Truncated);
        Assert.False(Build(4).Enumerate().Truncated);
    }

    [Fact]
    public void WindowsInstalledAppsEnumeratorEnforcesCooperativeBudgetAndReturnsPartialTruncatedResults()
    {
        var root = CreateTempRoot("browxai-w3b3-apps-budget");
        try
        {
            var startMenu = Path.Combine(root, "StartMenu");
            Directory.CreateDirectory(startMenu);

            for (var i = 0; i < 12; i++)
            {
                var target = $@"C:\Apps\SlowApp{i:D2}\app{i:D2}.exe";
                File.WriteAllBytes(Path.Combine(startMenu, $"SlowApp{i:D2}.lnk"), BuildMinimalShellLinkBytes(target));
            }

            var slowInspector = new SlowExecutableMetadataInspector(delayMs: 60);
            var msix = new StubMsixAppsSource(
            [
                new("Contoso.One_0000000000000", "App", "Contoso One", "Contoso"),
                new("Contoso.Two_0000000000000", "App", "Contoso Two", "Contoso"),
            ]);

            var sw = Stopwatch.StartNew();
            var result = new WindowsInstalledAppsEnumerator(
                startMenuRoots: [startMenu],
                pathResolver: new PassThroughPathResolver(),
                metadataInspector: slowInspector,
                msixSource: msix,
                timeout: TimeSpan.FromMilliseconds(100)).Enumerate();
            sw.Stop();

            Assert.True(result.TimedOut, "Expected cooperative timeout when inspector exceeds budget.");
            Assert.True(result.Truncated, "Timed-out enumeration must report Truncated = true.");
            Assert.InRange(result.Apps.Count, 1, 11);
            Assert.Equal(0, result.MsixPackagesScanned);
            Assert.True(sw.Elapsed < TimeSpan.FromSeconds(2), $"Cooperative budget stop took too long: {sw.Elapsed}");

            // Verify COM fallback is also skipped when the cooperative stop predicate is already triggered.
            var noLinkInfoPath = Path.Combine(startMenu, "NoLinkInfo.lnk");
            File.WriteAllBytes(noLinkInfoPath, BuildMinimalShellLinkBytes("", extraLinkFlags: 0, includeLinkInfo: false));
            var comInvoked = false;
            var resolver = new WindowsShortcutTargetResolver(_ => { comInvoked = true; return @"C:\Apps\com.exe"; });
            Assert.Null(resolver.TryResolveShortcutTargetPath(
                noLinkInfoPath,
                WindowsInstalledAppsEnumerator.DefaultMaxShortcutFileBytes,
                shouldStopBeforeComFallback: () => true));
            Assert.False(comInvoked);
        }
        finally
        {
            CleanupDir(root);
        }
    }

    [WindowsOnlyFact]
    [SupportedOSPlatform("windows")]
    public void LiveWin32InstalledAppsEnumeratorResolvesJunctionsAndRunsBoundedHostSmoke()
    {
        var root = CreateTempRoot("browxai-w3b3-apps-win");
        var startMenu = Path.Combine(root, "StartMenu");
        var realBin = Path.Combine(root, "RealBin");
        var juncBin = Path.Combine(root, "JuncBin");
        Directory.CreateDirectory(startMenu);
        Directory.CreateDirectory(realBin);
        try
        {
            var realExe = Path.Combine(realBin, "sample-tool.exe");
            var realCmd = Path.Combine(realBin, "helper.cmd");
            File.WriteAllBytes(realExe, "MZ"u8.ToArray());
            File.WriteAllText(realCmd, "@echo hi\n");

            RunMklink("/J", juncBin, realBin);
            File.WriteAllBytes(Path.Combine(startMenu, "SampleTool.lnk"), BuildMinimalShellLinkBytes(Path.Combine(juncBin, "sample-tool.exe")));
            File.WriteAllBytes(Path.Combine(startMenu, "BadCmd.lnk"), BuildMinimalShellLinkBytes(realCmd));

            var item = Assert.Single(new WindowsInstalledAppsEnumerator(
                startMenuRoots: [startMenu], msixSource: new StubMsixAppsSource([])).Enumerate().Apps);
            Assert.Equal($"path:{realExe}", item.CanonicalIdentity, StringComparer.OrdinalIgnoreCase);
            Assert.Null(item.TeamId);

            // Product budget is 5 s; allow slack for a single in-flight synchronous WinVerifyTrust /
            // catalog-hash call on a cold 2-vCPU hosted runner while keeping total runtime bounded.
            var sw = Stopwatch.StartNew();
            var hostRes = new WindowsInstalledAppsEnumerator(
                maxShortcutsToScan: 64, maxMsixPackagesToScan: 64, maxReturnedApps: 64, timeout: TimeSpan.FromSeconds(5)).Enumerate();
            sw.Stop();

            Assert.True(sw.Elapsed < TimeSpan.FromSeconds(20), $"Host enumeration exceeded bound: {sw.Elapsed}");
            if (hostRes.TimedOut)
            {
                Assert.True(hostRes.Truncated, "Timed-out host enumeration must report Truncated = true.");
            }
            Assert.True(hostRes.Apps.Count <= 64);
            foreach (var app in hostRes.Apps)
            {
                Assert.NotNull(OperatorChannelProtocol.TryParseWindowsDesktopIdentity(app.CanonicalIdentity));
                Assert.False(string.IsNullOrWhiteSpace(app.DisplayName));
                Assert.True(app.DisplayName.Length <= OperatorPromptModel.AppNameMaxChars);
                Assert.Null(app.TeamId);
            }
        }
        finally
        {
            CleanupDir(root, juncBin);
        }
    }

    [WindowsOnlyFact]
    [SupportedOSPlatform("windows")]
    public void LiveWin32ApplyTimeStorageValidationRefusesSwappedJunctionIntoBrowxaiState()
    {
        var root = CreateTempRoot("browxai-w3c2-apply-storage");
        var localState = Path.Combine(root, "LocalBrowxaiState");
        var roamingState = Path.Combine(root, "RoamingBrowxaiState");
        var profileRoot = Path.Combine(root, "FakeUserProfile");
        var stagedWorkspace = Path.Combine(root, "StagedWorkspace");
        Directory.CreateDirectory(localState);
        Directory.CreateDirectory(roamingState);
        Directory.CreateDirectory(profileRoot);
        Directory.CreateDirectory(stagedWorkspace);
        try
        {
            var proposed = new DaemonSettings
            {
                Version = DaemonSettings.VersionV2,
                Settings = new Dictionary<string, SettingValue>(StringComparer.Ordinal)
                {
                    ["storage.workspace"] = SettingValue.FromString(stagedWorkspace),
                },
            };

            // 1. At staging time, the plain directory outside Browxai state / user profile passes.
            var beforeSwap = SafeLogRevealAdapter.ValidateProposedStorageSettingsForApply(
                proposed, localState, roamingState, profileRoot);
            Assert.True(beforeSwap.Allowed, beforeSwap.ErrorCode);

            // 2. Attacker swaps the staged directory for an NTFS junction into Browxai state before Apply.
            Directory.Delete(stagedWorkspace);
            RunMklink("/J", stagedWorkspace, localState);

            // 3. Apply-time re-validation refuses the swapped junction fail-closed.
            var afterSwap = SafeLogRevealAdapter.ValidateProposedStorageSettingsForApply(
                proposed, localState, roamingState, profileRoot);
            Assert.False(afterSwap.Allowed);
            Assert.True(
                afterSwap.ErrorCode is "reparse-point-refused" or "workspace-overlaps-browxai-state",
                $"Unexpected error code: {afterSwap.ErrorCode}");
        }
        finally
        {
            CleanupDir(root, stagedWorkspace);
        }
    }
}
