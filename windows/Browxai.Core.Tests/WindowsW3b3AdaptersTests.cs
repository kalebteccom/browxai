#nullable enable

using System;
using System.Buffers.Binary;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Runtime.Versioning;
using System.Text;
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
    private const string AltBridgeExe = @"C:\Program Files\Browxai\v2\browxai.exe";

    private sealed class PassThroughPathResolver : IWindowsPathResolver
    {
        public bool FailAll { get; set; }
        public string? FailErrorCode { get; set; }
        public Dictionary<string, PathResolutionResult> Overrides { get; } = new(StringComparer.OrdinalIgnoreCase);

        public PathResolutionResult ResolveFinalCanonicalPath(string rawPath)
        {
            if (Overrides.TryGetValue(rawPath, out var hit))
            {
                return hit;
            }
            if (FailAll)
            {
                return PathResolutionResult.Failure(FailErrorCode ?? "reparse-point-refused");
            }
            var check = WindowsPathResolver.ValidateInputPath(rawPath);
            return check.Ok && check.CanonicalPath is not null
                ? PathResolutionResult.Success(check.CanonicalPath, traversedReparsePoint: false)
                : check;
        }

        public PathResolutionResult ResolveStrictNoReparsePath(string rawPath, int ancestorCheckDepth = 3)
        {
            var res = ResolveFinalCanonicalPath(rawPath);
            if (!res.Ok)
            {
                return res;
            }
            return res.TraversedReparsePoint
                ? PathResolutionResult.Failure("reparse-point-refused")
                : res;
        }
    }

    private sealed class RecordingShellRevealInvoker : IShellRevealInvoker
    {
        public List<(string Path, SafeLogRevealTargetKind Kind)> Invocations { get; } = [];
        public ShellRevealInvokeResult ResultToReturn { get; set; } = ShellRevealInvokeResult.Success;

        public ShellRevealInvokeResult RevealInExplorer(string canonicalPath, SafeLogRevealTargetKind targetKind)
        {
            Invocations.Add((canonicalPath, targetKind));
            return ResultToReturn;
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
            var sid = WindowsSecurityPrimitives.GetCurrentUserSid();
            WindowsSecurityPrimitives.CreatePrivateDirectory(dirPath, sid);
        }
        else
        {
            Directory.CreateDirectory(dirPath);
        }
    }

    private static void WriteUserOwnedFile(string filePath, byte[] bytes)
    {
        var store = new WindowsPrivateSettingsFileStore(
            ownerSidProvider: null,
            afterReplaceBeforePostDaclHook: null,
            rollbackOverride: null,
            requireParentDpDacl: false);
        store.WriteAtomicWithBackup(filePath, backupPath: null, bytes);
    }

    private static void WriteUserOwnedText(string filePath, string text) =>
        WriteUserOwnedFile(filePath, Encoding.UTF8.GetBytes(text));

    private static void CleanupDir(string dir)
    {
        try
        {
            if (Directory.Exists(dir))
            {
                Directory.Delete(dir, recursive: true);
            }
        }
        catch
        {
            // Best-effort temp cleanup.
        }
    }

    [SupportedOSPlatform("windows")]
    private static void CreateNtfsJunction(string junctionPath, string targetDir)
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
        psi.ArgumentList.Add("/J");
        psi.ArgumentList.Add(junctionPath);
        psi.ArgumentList.Add(targetDir);
        using var proc = Process.Start(psi)!;
        proc.WaitForExit(5_000);
        Assert.Equal(0, proc.ExitCode);
    }

    /// <summary>
    /// Construct a minimal valid MS-SHLLINK (<c>.lnk</c>) binary with <c>HasLinkInfo</c> and
    /// <c>VolumeIDAndLocalBasePath</c> pointing to <paramref name="targetPath"/>.
    /// </summary>
    private static byte[] BuildMinimalShellLinkBytes(string targetPath, bool useUnicode = true)
    {
        using var ms = new MemoryStream();
        using var bw = new BinaryWriter(ms, Encoding.UTF8, leaveOpen: true);

        // 76-byte ShellLinkHeader
        bw.Write(0x0000004Cu); // HeaderSize
        bw.Write(new byte[]
        {
            0x01, 0x14, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00,
            0xC0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46,
        }); // LinkCLSID
        bw.Write(0x00000002u); // LinkFlags = HasLinkInfo
        bw.Write(new byte[52]); // Remaining header fields zeroed

        // LinkInfo
        var asciiPathBytes = Encoding.ASCII.GetBytes(targetPath + "\0");
        var emptyAscii = new byte[] { 0 };
        var utf16PathBytes = Encoding.Unicode.GetBytes(targetPath + "\0");
        var emptyUtf16 = new byte[] { 0, 0 };
        var volumeIdBytes = new byte[16];
        BinaryPrimitives.WriteUInt32LittleEndian(volumeIdBytes.AsSpan(0, 4), 16u);

        var headerSize = useUnicode ? 36u : 28u;
        var volumeIdOffset = headerSize;
        var localBaseAnsiOffset = volumeIdOffset + (uint)volumeIdBytes.Length;
        var commonSuffixAnsiOffset = localBaseAnsiOffset + (uint)asciiPathBytes.Length;
        var localBaseUnicodeOffset = commonSuffixAnsiOffset + (uint)emptyAscii.Length;
        var commonSuffixUnicodeOffset = localBaseUnicodeOffset + (uint)utf16PathBytes.Length;
        var totalSize = useUnicode
            ? commonSuffixUnicodeOffset + (uint)emptyUtf16.Length
            : commonSuffixAnsiOffset + (uint)emptyAscii.Length;

        bw.Write(totalSize);
        bw.Write(headerSize);
        bw.Write(0x00000001u); // VolumeIDAndLocalBasePath
        bw.Write(volumeIdOffset);
        bw.Write(localBaseAnsiOffset);
        bw.Write(0u); // CommonNetworkRelativeLinkOffset
        bw.Write(commonSuffixAnsiOffset);
        if (useUnicode)
        {
            bw.Write(localBaseUnicodeOffset);
            bw.Write(commonSuffixUnicodeOffset);
        }

        bw.Write(volumeIdBytes);
        bw.Write(asciiPathBytes);
        bw.Write(emptyAscii);
        if (useUnicode)
        {
            bw.Write(utf16PathBytes);
            bw.Write(emptyUtf16);
        }

        bw.Flush();
        return ms.ToArray();
    }

    // =========================================================================
    // 1. ConfigJsonRepairAdapter tests
    // =========================================================================

    [Fact]
    public async Task ConfigJsonRepairAdapterSurgicalAddMissingAndRemoveListAndOperationalKeys()
    {
        var root = CreateTempRoot("browxai-w3b3-cfg");
        try
        {
            var cfgPath = Path.Combine(root, "browxai", "config.json");
            CreateUserOwnedDir(Path.GetDirectoryName(cfgPath)!);
            var initial = """
                {
                  "futureKey": 42,
                  "user": {
                    "capabilities": ["read", "navigation"],
                    "toolProfile": "core"
                  }
                }
                """;
            var initialBytes = Encoding.UTF8.GetBytes(initial);
            WriteUserOwnedFile(cfgPath, initialBytes);

            var adapter = new ConfigJsonRepairAdapter(cfgPath);
            var read = adapter.ReadCurrent();
            Assert.True(read.Ok);
            Assert.True(read.FileExists);
            Assert.Equal(["read", "navigation"], read.Lists!.User);

            // 1. Surgical AddMissing preserves futureKey and toolProfile.
            var addRes = await adapter.RepairCapabilitiesAsync(
                expectedBeforeBytes: read.RawBytes,
                ceiling: ["read", "navigation", "action", "human"],
                mode: CapabilityRepairMode.AddMissing);
            Assert.True(addRes.Ok, addRes.ErrorCode);
            Assert.Equal(["action", "human"], addRes.Plan!.Added);
            Assert.Contains("\"futureKey\": 42", addRes.Plan.Text);
            Assert.Contains("\"toolProfile\": \"core\"", addRes.Plan.Text);

            // 2. Store-only operational key update: browser.actionTimeoutMs + defaultDevice + defaultViewport.
            var afterAdd = adapter.ReadCurrent().RawBytes!;
            var timeoutRes = await adapter.WriteStoreOnlyOperationalKeyAsync(
                afterAdd,
                StoreOnlyOperationalKey.ActionTimeoutMs,
                SettingValue.FromInt(15_000));
            Assert.True(timeoutRes.Ok, timeoutRes.ErrorCode);
            Assert.Equal(SettingRestart.Session, timeoutRes.Plan!.Restart);
            Assert.Contains("\"actionTimeoutMs\": 15000", timeoutRes.Plan.Text);

            var deviceRes = await adapter.WriteStoreOnlyOperationalKeyAsync(
                timeoutRes.WrittenBytes,
                StoreOnlyOperationalKey.DefaultDevice,
                SettingValue.FromString("iPhone 15"));
            Assert.True(deviceRes.Ok, deviceRes.ErrorCode);
            Assert.Contains("\"defaultDevice\": \"iPhone 15\"", deviceRes.Plan!.Text);

            var vpRes = await adapter.WriteStoreOnlyOperationalKeyAsync(
                deviceRes.WrittenBytes,
                StoreOnlyOperationalKey.DefaultViewport,
                SettingValue.FromViewport(1280, 720));
            Assert.True(vpRes.Ok, vpRes.ErrorCode);
            Assert.Contains("\"defaultViewport\"", vpRes.Plan!.Text);
            Assert.Contains("1280", vpRes.Plan.Text);
            Assert.Contains("720", vpRes.Plan.Text);

            // Invalid operational key value is refused with zero disk change.
            var badTimeout = await adapter.WriteStoreOnlyOperationalKeyAsync(
                vpRes.WrittenBytes,
                StoreOnlyOperationalKey.ActionTimeoutMs,
                SettingValue.FromInt(0));
            Assert.False(badTimeout.Ok);
            Assert.Equal("invalid-setting-value", badTimeout.ErrorCode);

            // 3. Surgical RemoveList removes user.capabilities while keeping operational keys intact.
            var removeRes = await adapter.RepairCapabilitiesAsync(
                vpRes.WrittenBytes,
                ceiling: ["read", "navigation", "action", "human"],
                mode: CapabilityRepairMode.RemoveList);
            Assert.True(removeRes.Ok, removeRes.ErrorCode);
            Assert.DoesNotContain("\"capabilities\"", removeRes.Plan!.Text);
            Assert.Contains("\"actionTimeoutMs\": 15000", removeRes.Plan.Text);
            Assert.Contains("\"futureKey\": 42", removeRes.Plan.Text);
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

            // H5 read-only fails closed BEFORE touching disk (hook never runs).
            var hookRan = false;
            var roAdapter = new ConfigJsonRepairAdapter(
                cfgPath,
                isConfigReadOnlyProvider: () => true,
                beforeToctouReReadHook: () => hookRan = true);

            var roRepair = await roAdapter.RepairCapabilitiesAsync(
                initialBytes,
                ["read", "action"],
                CapabilityRepairMode.AddMissing);
            Assert.False(roRepair.Ok);
            Assert.Equal("config-readonly", roRepair.ErrorCode);
            Assert.False(hookRan);

            var roOpKey = await roAdapter.WriteStoreOnlyOperationalKeyAsync(
                initialBytes,
                StoreOnlyOperationalKey.ActionTimeoutMs,
                SettingValue.FromInt(10_000));
            Assert.False(roOpKey.Ok);
            Assert.Equal("config-readonly", roOpKey.ErrorCode);
            Assert.False(hookRan);

            // Compare-before-write TOCTOU: concurrent change detected before committing.
            var concurrentBytes = Encoding.UTF8.GetBytes("{\"user\":{\"capabilities\":[\"read\",\"human\"]}}\n");
            var toctouAdapter = new ConfigJsonRepairAdapter(
                cfgPath,
                beforeToctouReReadHook: () => WriteUserOwnedFile(cfgPath, concurrentBytes));

            var toctouRes = await toctouAdapter.RepairCapabilitiesAsync(
                initialBytes,
                ["read", "action"],
                CapabilityRepairMode.AddMissing);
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
    public async Task LiveWin32ConfigJsonRepairEnforcesDpAclsJunctionRefusalAndPostReplaceRollback()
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

            CreateNtfsJunction(juncDir, realDir);

            // 1. Live NTFS junction parent MUST be refused with zero mutation.
            var juncAdapter = new ConfigJsonRepairAdapter(Path.Combine(juncDir, "config.json"));
            var juncRes = await juncAdapter.RepairCapabilitiesAsync(
                initialBytes,
                ["read", "navigation"],
                CapabilityRepairMode.AddMissing);
            Assert.False(juncRes.Ok);
            Assert.Equal("reparse-point-refused", juncRes.ErrorCode);
            Assert.Equal(initialBytes, File.ReadAllBytes(realCfg));

            // 2. Real non-junction write succeeds and stamps O:<sid>D:P on BOTH target and .bak.
            var sid = WindowsSecurityPrimitives.GetCurrentUserSid();
            var realAdapter = new ConfigJsonRepairAdapter(realCfg);
            var okRes = await realAdapter.RepairCapabilitiesAsync(
                initialBytes,
                ["read", "navigation"],
                CapabilityRepairMode.AddMissing);
            Assert.True(okRes.Ok, okRes.ErrorCode);
            Assert.True(WindowsSecurityPrimitives.VerifyPathNoReparseAndOwnerDacl(realCfg, sid));
            Assert.True(WindowsSecurityPrimitives.VerifyPathNoReparseAndOwnerDacl(realAdapter.BackupPath, sid));

            // 3. Injected post-replace DACL failure deterministically rolls back to prior bytes.
            var beforeRollbackBytes = File.ReadAllBytes(realCfg);
            var rollbackStore = new WindowsPrivateSettingsFileStore(
                ownerSidProvider: null,
                afterReplaceBeforePostDaclHook: (_, _) =>
                    throw new UnauthorizedAccessException("Injected post-replace DACL verification failure."),
                rollbackOverride: null,
                requireParentDpDacl: false);
            var rollbackAdapter = new ConfigJsonRepairAdapter(realCfg, fileStore: rollbackStore);
            var rbRes = await rollbackAdapter.WriteStoreOnlyOperationalKeyAsync(
                beforeRollbackBytes,
                StoreOnlyOperationalKey.ActionTimeoutMs,
                SettingValue.FromInt(20_000));
            Assert.False(rbRes.Ok);
            Assert.Equal("post-replace-dacl-rolled-back", rbRes.ErrorCode);
            Assert.Equal(beforeRollbackBytes, File.ReadAllBytes(realCfg));
            Assert.True(WindowsSecurityPrimitives.VerifyPathNoReparseAndOwnerDacl(realCfg, sid));
        }
        finally
        {
            try
            {
                if (Directory.Exists(juncDir))
                {
                    Directory.Delete(juncDir, recursive: false);
                }
            }
            catch
            {
                // Best-effort junction cleanup.
            }
            CleanupDir(root);
        }
    }

    // =========================================================================
    // 2. McpClientConfigAdapter tests
    // =========================================================================

    [Fact]
    public async Task McpClientConfigAdapterRoundTripsJsonAndCodexTomlAndEnforcesGuards()
    {
        var root = CreateTempRoot("browxai-w3b3-mcp");
        try
        {
            var userProfile = Path.Combine(root, "profile");
            var appData = Path.Combine(root, "roaming");
            var codexHome = Path.Combine(root, "codex-home");
            Directory.CreateDirectory(userProfile);
            Directory.CreateDirectory(Path.Combine(appData, "Claude"));
            Directory.CreateDirectory(Path.Combine(userProfile, ".cursor"));
            Directory.CreateDirectory(codexHome);

            var resolver = new PassThroughPathResolver();
            var tick = new DateTimeOffset(2026, 4, 20, 12, 0, 0, TimeSpan.Zero);
            var adapter = new McpClientConfigAdapter(
                userProfileDir: userProfile,
                appDataDir: appData,
                codexHomeDir: codexHome,
                pathResolver: resolver,
                utcNowProvider: () =>
                {
                    tick = tick.AddSeconds(1);
                    return tick;
                });

            // Antigravity is omitted when not detected; the other 4 clients are visible.
            var visibleBefore = adapter.InspectAllClients(SampleBridgeExe);
            Assert.Equal(4, visibleBefore.Count);
            Assert.DoesNotContain(visibleBefore, c => c.Descriptor.Id == WindowsMcpClientId.Antigravity);

            // Seed Claude Desktop with another server holding a secret token (must be preserved).
            var claudePath = adapter.ResolveClientConfigPath(WindowsMcpClientId.ClaudeDesktop)!;
            var claudeInitial = Encoding.UTF8.GetBytes("""
                {
                  "mcpServers": {
                    "other": {
                      "command": "C:\\Tools\\other.exe",
                      "env": { "API_TOKEN": "keep-me-intact" }
                    }
                  }
                }
                """);
            WriteUserOwnedFile(claudePath, claudeInitial);

            // Add browxai bridge to Claude Desktop.
            var claudeAdd = await adapter.ApplyOperationAsync(
                WindowsMcpClientId.ClaudeDesktop,
                McpConfigOperation.Add,
                SampleBridgeExe,
                claudeInitial);
            Assert.True(claudeAdd.Ok, claudeAdd.ErrorCode);
            Assert.True(claudeAdd.Changed);
            Assert.NotNull(claudeAdd.BackupPath);
            Assert.True(File.Exists(claudeAdd.BackupPath!));
            Assert.Equal(Path.GetDirectoryName(claudePath), Path.GetDirectoryName(claudeAdd.BackupPath));

            var claudeInspect = adapter.InspectClient(WindowsMcpClientId.ClaudeDesktop, SampleBridgeExe);
            Assert.Equal(McpClientConfigStatusKind.Connected, claudeInspect.Status.Kind);
            var claudeText = Encoding.UTF8.GetString(claudeInspect.RawBytes!);
            Assert.Contains("keep-me-intact", claudeText);
            Assert.Contains("\"bridge\"", claudeText);

            // Idempotent re-add produces NoChange and creates zero extra backups.
            var claudeNoOp = await adapter.ApplyOperationAsync(
                WindowsMcpClientId.ClaudeDesktop,
                McpConfigOperation.Add,
                SampleBridgeExe,
                claudeInspect.RawBytes);
            Assert.True(claudeNoOp.Ok);
            Assert.False(claudeNoOp.Changed);
            Assert.Null(claudeNoOp.BackupPath);

            // Claude Code (%USERPROFILE%\.claude.json) create + remove.
            var ccAdd = await adapter.ApplyOperationAsync(
                WindowsMcpClientId.ClaudeCode,
                McpConfigOperation.Add,
                SampleBridgeExe,
                expectedBeforeBytes: null);
            Assert.True(ccAdd.Ok, ccAdd.ErrorCode);
            Assert.Equal(McpClientConfigStatusKind.Connected, adapter.InspectClient(WindowsMcpClientId.ClaudeCode, SampleBridgeExe).Status.Kind);
            var ccRemove = await adapter.ApplyOperationAsync(
                WindowsMcpClientId.ClaudeCode,
                McpConfigOperation.Remove,
                null,
                ccAdd.WrittenBytes);
            Assert.True(ccRemove.Ok, ccRemove.ErrorCode);
            Assert.Equal(McpClientConfigStatusKind.NotConnected, adapter.InspectClient(WindowsMcpClientId.ClaudeCode, SampleBridgeExe).Status.Kind);

            // Cursor create.
            var cursorAdd = await adapter.ApplyOperationAsync(
                WindowsMcpClientId.Cursor,
                McpConfigOperation.Add,
                SampleBridgeExe,
                expectedBeforeBytes: null);
            Assert.True(cursorAdd.Ok, cursorAdd.ErrorCode);
            Assert.Equal(McpClientConfigStatusKind.Connected, adapter.InspectClient(WindowsMcpClientId.Cursor, SampleBridgeExe).Status.Kind);

            // Antigravity becomes visible when detected (with RecommendedToolProfile = "agy-compact").
            var agyDir = Path.Combine(userProfile, ".gemini", "config");
            Directory.CreateDirectory(agyDir);
            var visibleAfterAgy = adapter.InspectAllClients(SampleBridgeExe);
            var agyOutcome = Assert.Single(visibleAfterAgy, c => c.Descriptor.Id == WindowsMcpClientId.Antigravity);
            Assert.Equal("agy-compact", agyOutcome.Descriptor.RecommendedToolProfile);
            var agyAdd = await adapter.ApplyOperationAsync(
                WindowsMcpClientId.Antigravity,
                McpConfigOperation.Add,
                SampleBridgeExe,
                expectedBeforeBytes: null);
            Assert.True(agyAdd.Ok, agyAdd.ErrorCode);
            Assert.Equal(McpClientConfigStatusKind.Connected, adapter.InspectClient(WindowsMcpClientId.Antigravity, SampleBridgeExe).Status.Kind);

            // Codex TOML round-trip preserving existing sections.
            var codexPath = adapter.ResolveClientConfigPath(WindowsMcpClientId.Codex)!;
            var codexInitial = Encoding.UTF8.GetBytes("model = \"gpt-5\"\n\n[mcp_servers.other]\ncommand = \"C:\\\\other.exe\"\n");
            WriteUserOwnedFile(codexPath, codexInitial);
            var codexAdd = await adapter.ApplyOperationAsync(
                WindowsMcpClientId.Codex,
                McpConfigOperation.Add,
                SampleBridgeExe,
                codexInitial);
            Assert.True(codexAdd.Ok, codexAdd.ErrorCode);
            Assert.Equal(McpClientConfigStatusKind.Connected, adapter.InspectClient(WindowsMcpClientId.Codex, SampleBridgeExe).Status.Kind);
            var codexText = Encoding.UTF8.GetString(codexAdd.WrittenBytes!);
            Assert.Contains("model = \"gpt-5\"", codexText);
            Assert.Contains("[mcp_servers.other]", codexText);
            Assert.Contains("[mcp_servers.browxai]", codexText);

            var codexRemove = await adapter.ApplyOperationAsync(
                WindowsMcpClientId.Codex,
                McpConfigOperation.Remove,
                null,
                codexAdd.WrittenBytes);
            Assert.True(codexRemove.Ok, codexRemove.ErrorCode);
            Assert.DoesNotContain("[mcp_servers.browxai]", Encoding.UTF8.GetString(codexRemove.WrittenBytes!));
            Assert.Contains("[mcp_servers.other]", Encoding.UTF8.GetString(codexRemove.WrittenBytes!));
        }
        finally
        {
            CleanupDir(root);
        }
    }

    [Fact]
    public async Task McpClientConfigAdapterRefusesReadOnlyMalformedShimsAndZeroPathSpawns()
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

            // 1. H5 BROWX_CONFIG_READONLY fails closed before touching disk.
            var roAdapter = new McpClientConfigAdapter(
                userProfileDir: userProfile,
                appDataDir: appData,
                isConfigReadOnlyProvider: () => true,
                pathResolver: resolver);
            var roRes = await roAdapter.ApplyOperationAsync(
                WindowsMcpClientId.ClaudeDesktop,
                McpConfigOperation.Add,
                SampleBridgeExe,
                expectedBeforeBytes: null);
            Assert.False(roRes.Ok);
            Assert.Equal("config-readonly", roRes.ErrorCode);

            // 2. .cmd / .bat / .ps1 shims and relative PATH binaries are strictly refused.
            var adapter = new McpClientConfigAdapter(
                userProfileDir: userProfile,
                appDataDir: appData,
                pathResolver: resolver);
            foreach (var badShim in new[]
            {
                @"C:\Program Files\Browxai\browxai.cmd",
                @"C:\Program Files\Browxai\browxai.bat",
                @"C:\Program Files\Browxai\browxai.ps1",
            })
            {
                var shimRes = await adapter.ApplyOperationAsync(
                    WindowsMcpClientId.ClaudeDesktop,
                    McpConfigOperation.Add,
                    badShim,
                    expectedBeforeBytes: null);
                Assert.False(shimRes.Ok);
                Assert.Equal("script-shim-refused", shimRes.ErrorCode);
            }

            var bareCmdRes = await adapter.ApplyOperationAsync(
                WindowsMcpClientId.ClaudeDesktop,
                McpConfigOperation.Add,
                "browxai.exe",
                expectedBeforeBytes: null);
            Assert.False(bareCmdRes.Ok);
            Assert.Equal("invalid-launcher-path", bareCmdRes.ErrorCode);

            // 3. Malformed JSON and malformed TOML refused with ZERO disk mutation and ZERO backups.
            var claudePath = adapter.ResolveClientConfigPath(WindowsMcpClientId.ClaudeDesktop)!;
            var malformedJson = Encoding.UTF8.GetBytes("{ \"mcpServers\": [broken");
            WriteUserOwnedFile(claudePath, malformedJson);
            var badJsonRes = await adapter.ApplyOperationAsync(
                WindowsMcpClientId.ClaudeDesktop,
                McpConfigOperation.Add,
                SampleBridgeExe,
                malformedJson);
            Assert.False(badJsonRes.Ok);
            Assert.Equal("invalid-json", badJsonRes.ErrorCode);
            Assert.Equal(malformedJson, File.ReadAllBytes(claudePath));
            Assert.Single(Directory.GetFiles(Path.GetDirectoryName(claudePath)!));

            var codexPath = adapter.ResolveClientConfigPath(WindowsMcpClientId.Codex)!;
            var malformedToml = Encoding.UTF8.GetBytes("[mcp_servers.browxai\ncommand = \"C:\\\\a.exe\"\n");
            WriteUserOwnedFile(codexPath, malformedToml);
            var badTomlRes = await adapter.ApplyOperationAsync(
                WindowsMcpClientId.Codex,
                McpConfigOperation.Add,
                SampleBridgeExe,
                malformedToml);
            Assert.False(badTomlRes.Ok);
            Assert.Equal("invalid-toml", badTomlRes.ErrorCode);
            Assert.Equal(malformedToml, File.ReadAllBytes(codexPath));
            Assert.Single(Directory.GetFiles(Path.GetDirectoryName(codexPath)!));

            // 4. Static invariant: McpClientConfigAdapter NEVER spawns any child process.
            var adapterSource = File.ReadAllText(
                Path.Combine(GoldenFixtures.RepoRoot, "windows", "Browxai.Platform.Windows", "McpClientConfigAdapter.cs"));
            Assert.DoesNotContain("Process.Start", adapterSource, StringComparison.Ordinal);
            Assert.DoesNotContain("ProcessStartInfo", adapterSource, StringComparison.Ordinal);
        }
        finally
        {
            CleanupDir(root);
        }
    }

    [WindowsOnlyFact]
    [SupportedOSPlatform("windows")]
    public async Task LiveWin32McpClientConfigAdapterEnforcesJunctionRefusalAndSameDirDpBackupRetention()
    {
        var root = CreateTempRoot("browxai-w3b3-mcp-win");
        var realAppData = Path.Combine(root, "roaming");
        var realClaudeDir = Path.Combine(realAppData, "Claude");
        var juncAppData = Path.Combine(root, "roaming-junc");
        var juncClaudeDir = Path.Combine(juncAppData, "Claude");
        var binDir = Path.Combine(root, "bin");
        var juncBinDir = Path.Combine(root, "bin-junc");
        Directory.CreateDirectory(realClaudeDir);
        Directory.CreateDirectory(juncAppData);
        Directory.CreateDirectory(binDir);
        try
        {
            var bridgeExeA = Path.Combine(binDir, "browxai-a.exe");
            var bridgeExeB = Path.Combine(binDir, "browxai-b.exe");
            File.WriteAllBytes(bridgeExeA, "MZ"u8.ToArray());
            File.WriteAllBytes(bridgeExeB, "MZ"u8.ToArray());

            CreateNtfsJunction(juncClaudeDir, realClaudeDir);
            CreateNtfsJunction(juncBinDir, binDir);

            var realCfgPath = Path.Combine(realClaudeDir, "claude_desktop_config.json");
            var seedBytes = Encoding.UTF8.GetBytes("{\"mcpServers\":{\"other\":{\"command\":\"C:\\\\x.exe\"}}}\n");
            WriteUserOwnedFile(realCfgPath, seedBytes);

            // 1. Live junction parent dir MUST be refused with zero mutation.
            var juncAdapter = new McpClientConfigAdapter(
                userProfileDir: root,
                appDataDir: juncAppData);
            var juncRes = await juncAdapter.ApplyOperationAsync(
                WindowsMcpClientId.ClaudeDesktop,
                McpConfigOperation.Add,
                bridgeExeA,
                seedBytes);
            Assert.False(juncRes.Ok);
            Assert.Equal("reparse-point-refused", juncRes.ErrorCode);
            Assert.Equal(seedBytes, File.ReadAllBytes(realCfgPath));

            // 2. Live bridge .exe inside a junction dir MUST be refused.
            var realAdapter = new McpClientConfigAdapter(
                userProfileDir: root,
                appDataDir: realAppData,
                maxRetainedBackups: 2);
            var juncBinRes = await realAdapter.ApplyOperationAsync(
                WindowsMcpClientId.ClaudeDesktop,
                McpConfigOperation.Add,
                Path.Combine(juncBinDir, "browxai-a.exe"),
                seedBytes);
            Assert.False(juncBinRes.Ok);
            Assert.Equal("reparse-point-refused", juncBinRes.ErrorCode);

            // 3. Same-directory O:<sid>D:P bounded backups + retention pruning (cap = 2 across 4 writes).
            var unrelatedSibling = Path.Combine(realClaudeDir, "user-notes.txt");
            File.WriteAllText(unrelatedSibling, "do-not-delete");

            var sid = WindowsSecurityPrimitives.GetCurrentUserSid();
            var stamp = new DateTimeOffset(2026, 4, 20, 14, 0, 0, TimeSpan.Zero);
            var boundedAdapter = new McpClientConfigAdapter(
                userProfileDir: root,
                appDataDir: realAppData,
                utcNowProvider: () =>
                {
                    stamp = stamp.AddSeconds(5);
                    return stamp;
                },
                maxRetainedBackups: 2);

            byte[]? currentBytes = seedBytes;
            var allCreatedBackups = new List<string>();
            for (var i = 0; i < 4; i++)
            {
                var exe = (i % 2 == 0) ? bridgeExeA : bridgeExeB;
                var res = await boundedAdapter.ApplyOperationAsync(
                    WindowsMcpClientId.ClaudeDesktop,
                    McpConfigOperation.Update,
                    exe,
                    currentBytes);
                Assert.True(res.Ok, $"Write {i} failed: {res.ErrorCode}");
                Assert.True(res.Changed);
                Assert.NotNull(res.BackupPath);
                allCreatedBackups.Add(Path.GetFileName(res.BackupPath!));
                currentBytes = res.WrittenBytes;
            }

            // Exactly 2 newest Browxai backups retained in same directory; 2 oldest pruned; unrelated sibling intact.
            var remainingBackups = Directory.EnumerateFiles(realClaudeDir)
                .Select(Path.GetFileName)
                .Where(n => n is not null && n.StartsWith("claude_desktop_config.json.browxai.bak.", StringComparison.OrdinalIgnoreCase))
                .Cast<string>()
                .OrderBy(n => n, StringComparer.OrdinalIgnoreCase)
                .ToList();
            Assert.Equal(2, remainingBackups.Count);
            Assert.Equal(allCreatedBackups.Skip(2).OrderBy(n => n, StringComparer.OrdinalIgnoreCase).ToList(), remainingBackups);
            Assert.True(File.Exists(unrelatedSibling));

            // Both target file AND every retained backup carry strict O:<sid>D:P ACLs!
            Assert.True(WindowsSecurityPrimitives.VerifyPathNoReparseAndOwnerDacl(realCfgPath, sid));
            foreach (var bakName in remainingBackups)
            {
                var bakPath = Path.Combine(realClaudeDir, bakName);
                Assert.True(WindowsSecurityPrimitives.VerifyPathNoReparseAndOwnerDacl(bakPath, sid));
            }
        }
        finally
        {
            foreach (var j in new[] { juncClaudeDir, juncBinDir })
            {
                try
                {
                    if (Directory.Exists(j))
                    {
                        Directory.Delete(j, recursive: false);
                    }
                }
                catch
                {
                    // Best-effort junction cleanup.
                }
            }
            CleanupDir(root);
        }
    }

    // =========================================================================
    // 3. SafeLogRevealAdapter + StorageWorkspaceGuard bridge tests
    // =========================================================================

    [Fact]
    public void SafeLogRevealAdapterStaticInvariantZeroShellExecuteAndWorkspaceBridgeChecks()
    {
        // Static invariant: SafeLogRevealAdapter MUST NOT invoke ShellExecute or Process.Start.
        var srcLines = File.ReadAllLines(
            Path.Combine(GoldenFixtures.RepoRoot, "windows", "Browxai.Platform.Windows", "SafeLogRevealAdapter.cs"));
        var codeOnly = string.Join('\n', srcLines.Where(l => !l.TrimStart().StartsWith("//", StringComparison.Ordinal)));
        Assert.DoesNotContain("ShellExecute", codeOnly, StringComparison.Ordinal);
        Assert.DoesNotContain("UseShellExecute", codeOnly, StringComparison.Ordinal);
        Assert.DoesNotContain("Process.Start", codeOnly, StringComparison.Ordinal);
        Assert.Contains("SHOpenFolderAndSelectItems", codeOnly, StringComparison.Ordinal);

        // Pure StorageWorkspaceGuard bridge checks using stubbed IWindowsPathResolver.
        var resolver = new PassThroughPathResolver();
        const string localBrowxai = @"C:\Users\Alice\AppData\Local\Browxai";
        const string roamingBrowxai = @"C:\Users\Alice\AppData\Roaming\browxai";
        const string profile = @"C:\Users\Alice";

        var okWs = SafeLogRevealAdapter.ResolveAndValidateStorageWorkspacePath(
            @"C:\Users\Alice\Projects\demo",
            localBrowxai,
            roamingBrowxai,
            profile,
            resolver);
        Assert.True(okWs.Allowed);
        Assert.Equal(@"C:\Users\Alice\Projects\demo", okWs.CanonicalPath);

        // Simulated junction pointing into %LOCALAPPDATA%\Browxai is refused.
        resolver.Overrides[@"C:\Work\tricky"] = PathResolutionResult.Success(localBrowxai, traversedReparsePoint: true);
        var juncWs = SafeLogRevealAdapter.ResolveAndValidateStorageWorkspacePath(
            @"C:\Work\tricky",
            localBrowxai,
            roamingBrowxai,
            profile,
            resolver);
        Assert.False(juncWs.Allowed);
        Assert.Equal("reparse-point-refused", juncWs.ErrorCode);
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

            CreateNtfsJunction(escapeJunc, outsideDir);
            CreateNtfsJunction(wsJuncToBrowxai, allowedRoot);

            var invoker = new RecordingShellRevealInvoker();
            var adapter = new SafeLogRevealAdapter(allowedRoot, invoker);

            // 1. Valid .log file passes and invokes IShellRevealInvoker with resolved canonical path.
            var logOutcome = adapter.RevealLogTarget(validLog);
            Assert.True(logOutcome.Ok, logOutcome.ErrorCode);
            Assert.Equal(SafeLogRevealTargetKind.RegularFile, logOutcome.TargetKind);
            Assert.Single(invoker.Invocations);
            Assert.Equal(validLog, invoker.Invocations[0].Path, StringComparer.OrdinalIgnoreCase);

            // 2. Valid Logs directory passes and invokes IShellRevealInvoker as Directory.
            var dirOutcome = adapter.RevealLogTarget(logsDir);
            Assert.True(dirOutcome.Ok, dirOutcome.ErrorCode);
            Assert.Equal(SafeLogRevealTargetKind.Directory, dirOutcome.TargetKind);
            Assert.Equal(2, invoker.Invocations.Count);

            // 3. Live junction escaping %LOCALAPPDATA%\Browxai is refused (both dir and file through junction).
            var juncDirRes = adapter.RevealLogTarget(escapeJunc);
            Assert.False(juncDirRes.Ok);
            Assert.Equal("reparse-point-refused", juncDirRes.ErrorCode);

            var juncFileRes = adapter.RevealLogTarget(Path.Combine(escapeJunc, "secret.log"));
            Assert.False(juncFileRes.Ok);
            Assert.Equal("reparse-point-refused", juncFileRes.ErrorCode);

            // 4. Non-allowlisted targets (.exe, .lnk, .bat, .txt, bare .log) are all refused.
            foreach (var badTarget in new[] { plantedExe, plantedLnk, plantedBat, plantedTxt, emptyStemLog })
            {
                var badRes = adapter.RevealLogTarget(badTarget);
                Assert.False(badRes.Ok, $"Expected refusal for {badTarget}");
                Assert.Equal("target-not-allowlisted", badRes.ErrorCode);
            }

            // 5. Target outside allowed root is refused.
            var outsideRes = adapter.RevealLogTarget(outsideLog);
            Assert.False(outsideRes.Ok);
            Assert.Equal("outside-log-root", outsideRes.ErrorCode);

            // 6. Owner SID mismatch is refused.
            var wrongOwnerAdapter = new SafeLogRevealAdapter(
                allowedRoot,
                invoker,
                ownerSidProvider: () => "S-1-5-21-999999999-888888888-777777777-1001");
            var ownerRes = wrongOwnerAdapter.RevealLogTarget(validLog);
            Assert.False(ownerRes.Ok);
            Assert.Equal("owner-mismatch", ownerRes.ErrorCode);

            // Invoker was NEVER called for any refused target (still exactly 2 calls!).
            Assert.Equal(2, invoker.Invocations.Count);

            // 7. StorageWorkspaceGuard live NTFS junction refusal (direct junction + child subdir under junction).
            var roamingBrowxai = Path.Combine(root, "Roaming", "browxai");
            var cleanWs = Path.Combine(root, "CleanWorkspace");
            Directory.CreateDirectory(cleanWs);

            var wsDirectJunc = SafeLogRevealAdapter.ResolveAndValidateStorageWorkspacePath(
                wsJuncToBrowxai,
                allowedRoot,
                roamingBrowxai,
                @"C:\Users\NonOverlappingSyntheticProfile");
            Assert.False(wsDirectJunc.Allowed);
            Assert.Equal("reparse-point-refused", wsDirectJunc.ErrorCode);

            var wsChildUnderJunc = SafeLogRevealAdapter.ResolveAndValidateStorageWorkspacePath(
                Path.Combine(wsJuncToBrowxai, "future-subdir"),
                allowedRoot,
                roamingBrowxai,
                @"C:\Users\NonOverlappingSyntheticProfile");
            Assert.False(wsChildUnderJunc.Allowed);
            Assert.Equal("reparse-point-refused", wsChildUnderJunc.ErrorCode);

            var wsClean = SafeLogRevealAdapter.ResolveAndValidateStorageWorkspacePath(
                cleanWs,
                allowedRoot,
                roamingBrowxai,
                @"C:\Users\NonOverlappingSyntheticProfile");
            Assert.True(wsClean.Allowed, wsClean.ErrorCode);
        }
        finally
        {
            foreach (var j in new[] { escapeJunc, wsJuncToBrowxai })
            {
                try
                {
                    if (Directory.Exists(j))
                    {
                        Directory.Delete(j, recursive: false);
                    }
                }
                catch
                {
                    // Best-effort junction cleanup.
                }
            }
            CleanupDir(root);
        }
    }

    // =========================================================================
    // 4. WindowsInstalledAppsEnumerator tests
    // =========================================================================

    [Fact]
    public void WindowsInstalledAppsEnumeratorSanitizesExcludesSelfRefusesShimsAndMarksConflicts()
    {
        var root = CreateTempRoot("browxai-w3b3-apps");
        try
        {
            var startMenu = Path.Combine(root, "StartMenu");
            Directory.CreateDirectory(startMenu);

            const string editorExe = @"C:\Apps\Editor\editor.exe";
            const string bannedExe = @"C:\Apps\Blocked\blocked.exe";
            const string consentExe = @"C:\Windows\System32\consent.exe";
            const string selfInstallExe = @"C:\Program Files\Browxai\helper\tool.exe";
            const string cmdShim = @"C:\Apps\Tools\runner.cmd";
            const string batShim = @"C:\Apps\Tools\launch.bat";

            File.WriteAllBytes(Path.Combine(startMenu, "Editor.lnk"), BuildMinimalShellLinkBytes(editorExe));
            File.WriteAllBytes(Path.Combine(startMenu, "Blocked.lnk"), BuildMinimalShellLinkBytes(bannedExe));
            File.WriteAllBytes(Path.Combine(startMenu, "Consent.lnk"), BuildMinimalShellLinkBytes(consentExe));
            File.WriteAllBytes(Path.Combine(startMenu, "SelfTool.lnk"), BuildMinimalShellLinkBytes(selfInstallExe));
            File.WriteAllBytes(Path.Combine(startMenu, "CmdShim.lnk"), BuildMinimalShellLinkBytes(cmdShim));
            File.WriteAllBytes(Path.Combine(startMenu, "BatShim.lnk"), BuildMinimalShellLinkBytes(batShim));
            File.WriteAllBytes(Path.Combine(startMenu, "Corrupt.lnk"), [0x01, 0x02, 0x03]);

            var metadata = new StubExecutableMetadataInspector(new Dictionary<string, ExecutableMetadataSnapshot>(StringComparer.OrdinalIgnoreCase)
            {
                [editorExe] = new("\u202EBad\tEditor\r\nName" + new string('x', 80), DesktopAppSigner.Authenticode("Trusted\u202EPub", "abcd")),
                [bannedExe] = new("Blocked App", DesktopAppSigner.Unsigned),
                [consentExe] = new("Consent UI", DesktopAppSigner.Unsigned),
            });

            var msix = new StubMsixAppsSource(
            [
                new("Contoso.Reader_8wekyb3d8bbwe", "App", "Contoso\u2066Reader", "Contoso Corp"),
                new("Kalebtec.Browxai_1234567890abc", "App", "Browxai Self", "Kalebtec"),
                new("Microsoft.WindowsTerminal_8wekyb3d8bbwe", "App", "ms-resource:AppDisplayName", "Microsoft"),
            ]);

            var self = new WindowsRuntimeSelfIdentity(
                PackageFamilyName: "Kalebtec.Browxai_1234567890abc",
                InstallRootPath: @"C:\Program Files\Browxai");

            var enumerator = new WindowsInstalledAppsEnumerator(
                startMenuRoots: [startMenu],
                pathResolver: new PassThroughPathResolver(),
                metadataInspector: metadata,
                msixSource: msix);

            var result = enumerator.Enumerate(
                windowsSelf: self,
                existingAlwaysAllowIds: [$"path:{editorExe}"],
                existingPermabanIds: [$"path:{bannedExe}"]);

            // Self install root exe, self MSIX PFN, .cmd/.bat shims, and corrupt .lnk are all excluded!
            Assert.DoesNotContain(result.Apps, a => a.CanonicalIdentity.Contains("Browxai", StringComparison.OrdinalIgnoreCase));
            Assert.DoesNotContain(result.Apps, a => a.CanonicalIdentity.EndsWith(".cmd", StringComparison.OrdinalIgnoreCase));
            Assert.DoesNotContain(result.Apps, a => a.CanonicalIdentity.EndsWith(".bat", StringComparison.OrdinalIgnoreCase));

            // Editor: sanitized (no bidi/control, <= 60 chars), conflict = AlreadyAlwaysAllowed, teamId = null.
            var editor = Assert.Single(result.Apps, a => a.CanonicalIdentity.Equals($"path:{editorExe}", StringComparison.OrdinalIgnoreCase));
            Assert.Equal(InstalledAppConflictKind.AlreadyAlwaysAllowed, editor.Conflict);
            Assert.Null(editor.TeamId);
            Assert.DoesNotContain('\u202E', editor.DisplayName);
            Assert.DoesNotContain('\r', editor.DisplayName);
            Assert.DoesNotContain('\n', editor.DisplayName);
            Assert.True(editor.DisplayName.Length <= OperatorPromptModel.AppNameMaxChars);
            Assert.DoesNotContain('\u202E', editor.Publisher!);

            // Permabanned app flagged as Permabanned.
            var banned = Assert.Single(result.Apps, a => a.CanonicalIdentity.Equals($"path:{bannedExe}", StringComparison.OrdinalIgnoreCase));
            Assert.Equal(InstalledAppConflictKind.Permabanned, banned.Conflict);

            // Built-in permabanned app flagged as BuiltInPermabanned.
            var consent = Assert.Single(result.Apps, a => a.CanonicalIdentity.Equals($"path:{consentExe}", StringComparison.OrdinalIgnoreCase));
            Assert.Equal(InstalledAppConflictKind.BuiltInPermabanned, consent.Conflict);

            // MSIX Contoso Reader sanitized + canonical aumid: + TeamId == null.
            var contoso = Assert.Single(result.Apps, a => a.CanonicalIdentity == "aumid:Contoso.Reader_8wekyb3d8bbwe!App");
            Assert.Equal(WindowsDesktopIdentityForm.Aumid, contoso.IdentityForm);
            Assert.DoesNotContain('\u2066', contoso.DisplayName);
            Assert.Null(contoso.TeamId);

            // MSIX unresolved ms-resource: falls back cleanly to package name prefix.
            var terminal = Assert.Single(result.Apps, a => a.CanonicalIdentity == "aumid:Microsoft.WindowsTerminal_8wekyb3d8bbwe!App");
            Assert.Equal("Microsoft.WindowsTerminal", terminal.DisplayName);
            Assert.NotNull(terminal.HighReachCategory);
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

        var parsed = WindowsRegistryMsixAppsSource.ParseAppxManifestXml(
            "Sample.Pkg_8wekyb3d8bbwe",
            Encoding.UTF8.GetBytes(validXml));
        var app = Assert.Single(parsed);
        Assert.Equal("Sample.Pkg_8wekyb3d8bbwe", app.PackageFamilyName);
        Assert.Equal("App", app.ApplicationId);
        Assert.Equal("Sample App", app.DisplayName);
        Assert.Equal("Sample Publisher", app.PublisherDisplayName);

        // DTD / XXE payload MUST fail closed cleanly.
        const string xxeXml = """
            <?xml version="1.0"?>
            <!DOCTYPE foo [ <!ENTITY xxe SYSTEM "file:///C:/Windows/win.ini"> ]>
            <Package><Applications><Application Id="App" /></Applications></Package>
            """;
        var xxeParsed = WindowsRegistryMsixAppsSource.ParseAppxManifestXml(
            "Sample.Pkg_8wekyb3d8bbwe",
            Encoding.UTF8.GetBytes(xxeXml));
        Assert.Empty(xxeParsed);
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

            CreateNtfsJunction(juncBin, realBin);

            // Shortcut pointing through NTFS junction MUST resolve to realExe via GetFinalPathNameByHandle!
            File.WriteAllBytes(
                Path.Combine(startMenu, "SampleTool.lnk"),
                BuildMinimalShellLinkBytes(Path.Combine(juncBin, "sample-tool.exe")));
            File.WriteAllBytes(
                Path.Combine(startMenu, "BadCmd.lnk"),
                BuildMinimalShellLinkBytes(realCmd));

            var localEnum = new WindowsInstalledAppsEnumerator(
                startMenuRoots: [startMenu],
                msixSource: new StubMsixAppsSource([]));
            var localRes = localEnum.Enumerate();
            var item = Assert.Single(localRes.Apps);
            Assert.Equal($"path:{realExe}", item.CanonicalIdentity, StringComparer.OrdinalIgnoreCase);
            Assert.Equal(realExe, item.ExecutablePath, StringComparer.OrdinalIgnoreCase);
            Assert.Null(item.TeamId);

            // Live Windows 11 host smoke test: bounded latency, zero crash, valid canonical identities.
            var sw = Stopwatch.StartNew();
            var hostEnum = new WindowsInstalledAppsEnumerator(
                maxShortcutsToScan: 64,
                maxMsixPackagesToScan: 64,
                maxReturnedApps: 64,
                timeout: TimeSpan.FromSeconds(5));
            var hostRes = hostEnum.Enumerate();
            sw.Stop();

            Assert.True(sw.Elapsed < TimeSpan.FromSeconds(8), $"Host enumeration exceeded bound: {sw.Elapsed}");
            Assert.True(hostRes.Apps.Count <= 64);
            foreach (var app in hostRes.Apps)
            {
                Assert.NotNull(OperatorChannelProtocol.TryParseWindowsDesktopIdentity(app.CanonicalIdentity));
                Assert.False(string.IsNullOrWhiteSpace(app.DisplayName));
                Assert.True(app.DisplayName.Length <= OperatorPromptModel.AppNameMaxChars);
                Assert.DoesNotContain('\n', app.DisplayName);
                Assert.DoesNotContain('\r', app.DisplayName);
                Assert.Null(app.TeamId);
            }
        }
        finally
        {
            try
            {
                if (Directory.Exists(juncBin))
                {
                    Directory.Delete(juncBin, recursive: false);
                }
            }
            catch
            {
                // Best-effort junction cleanup.
            }
            CleanupDir(root);
        }
    }
}
