#nullable enable

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using System.Text;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using Browxai.Core;
using Browxai.Platform.Windows;
using Xunit;

namespace Browxai.Core.Tests;

/// <summary>
/// Live Windows 11 Win32 kernel integration tests exercising real named-pipe
/// <c>D:P</c> SDDL, <c>FILE_FLAG_FIRST_PIPE_INSTANCE</c>, peer PID/SID verification,
/// full mutual HMAC handshake, Job Object <c>KILL_ON_JOB_CLOSE</c>, NTFS junction
/// resolution via <c>GetFinalPathNameByHandleW</c>, <c>SingleInstanceGuard</c>,
/// private NTFS atomic writes, and the compiled Rust helper seal seam.
/// No-ops cleanly on non-Windows hosts so Linux/macOS CI runs stay green.
/// </summary>
public sealed class WindowsLiveIntegrationTests
{
    private const string TestToken = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";

    [Fact]
    public async Task LiveOperatorPipeEnforcesSddlFirstInstancePidAndMutualHandshake()
    {
        if (!OperatingSystem.IsWindows())
        {
            return;
        }

        await RunLiveOperatorPipeTestsWin32();
    }

    [SupportedOSPlatform("windows")]
    private static async Task RunLiveOperatorPipeTestsWin32()
    {
        var ownPid = (uint)Environment.ProcessId;
        var ownSid = WindowsSecurityPrimitives.GetCurrentUserSid();

        // 1. Happy path: kernel SDDL read-back, no squatting, matching PID, full mutual HMAC handshake, live notice.
        await using (var server = OperatorPipeServer.CreateAndListen(new OperatorPipeServerOptions(
            Token: TestToken,
            ExpectedDaemonPid: ownPid)))
        {
            Assert.True(WindowsSecurityPrimitives.ValidateUserOnlyPipeSddl(
                server.VerifiedKernelSddl,
                ownSid,
                singleInstance: true));

            // 1a. Verify FILE_FLAG_FIRST_PIPE_INSTANCE defeats pipe squatting on the same pipe name.
            Assert.Throws<IOException>(() =>
                OperatorPipeServer.CreateAndListen(new OperatorPipeServerOptions(
                    Token: TestToken,
                    PipeNameOverride: server.PipeName)));

            var readyTcs = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var noticeTcs = new TaskCompletionSource<OperatorDesktopOpenNotice>(TaskCreationOptions.RunContinuationsAsynchronously);
            string? rejectedCode = null;
            OperatorCloseReason? closedReason = null;
            server.Ready += () => readyTcs.TrySetResult();
            server.DesktopOpenNoticeReceived += n => noticeTcs.TrySetResult(n);
            server.PeerRejected += c => rejectedCode = c;
            server.ConnectionClosed += r => closedReason = r;

            var leaf = server.PipeName[WindowsSecurityPrimitives.PipePrefix.Length..];
            using var client = new NamedPipeClientStream(".", leaf, PipeDirection.InOut, PipeOptions.Asynchronous);
            await client.ConnectAsync(3_000);

            using var reader = new StreamReader(client, Encoding.UTF8, detectEncodingFromByteOrderMarks: false, bufferSize: 4096, leaveOpen: true);

            var clientNonce = OperatorHandshakeStateMachine.GenerateCsprngNonceHex();
            var hello = OperatorChannelProtocol.EncodeFrame(new Dictionary<string, object?>
            {
                ["type"] = "hello",
                ["nonce"] = clientNonce,
                ["browxai"] = "0.29.1",
                ["pid"] = (int)ownPid,
            })!;
            await client.WriteAsync(hello);
            await client.FlushAsync();

            var welcomeLine = await reader.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(3));
            Assert.True(
                welcomeLine is not null,
                $"Expected welcome frame but got EOF (rejected={rejectedCode}, closed={closedReason}, internalErr={server.LastInternalError}).");
            using var welcomeDoc = JsonDocument.Parse(welcomeLine!);
            Assert.Equal("welcome", welcomeDoc.RootElement.GetProperty("type").GetString());
            var serverNonce = welcomeDoc.RootElement.GetProperty("nonce").GetString()!;
            var expectedServerProof = OperatorChannelProtocol.ComputeHandshakeProof(TestToken, OperatorProofRole.Daemon, clientNonce, serverNonce);
            Assert.True(OperatorChannelProtocol.ProofMatches(expectedServerProof, welcomeDoc.RootElement.GetProperty("proof")));

            var clientProof = OperatorChannelProtocol.ComputeHandshakeProof(TestToken, OperatorProofRole.Browxai, clientNonce, serverNonce);
            var auth = OperatorChannelProtocol.EncodeFrame(new Dictionary<string, object?>
            {
                ["type"] = "auth",
                ["proof"] = clientProof,
            })!;
            await client.WriteAsync(auth);
            await client.FlushAsync();

            var readyLine = await reader.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(3));
            Assert.NotNull(readyLine);
            using var readyDoc = JsonDocument.Parse(readyLine!);
            Assert.Equal("ready", readyDoc.RootElement.GetProperty("type").GetString());
            await readyTcs.Task.WaitAsync(TimeSpan.FromSeconds(3));
            Assert.True(server.IsReady);

            // Send a live desktop-open-notice after ready and confirm server delivers it.
            var noticeFrame = OperatorChannelProtocol.EncodeFrame(new Dictionary<string, object?>
            {
                ["type"] = "desktop-open-notice",
                ["app"] = @"path:C:\Windows\System32\notepad.exe",
                ["via"] = "always-allow",
            })!;
            await client.WriteAsync(noticeFrame);
            await client.FlushAsync();

            var receivedNotice = await noticeTcs.Task.WaitAsync(TimeSpan.FromSeconds(3));
            Assert.Equal(@"path:C:\Windows\System32\notepad.exe", receivedNotice.App);
            Assert.Equal(OperatorDesktopOpenVia.AlwaysAllow, receivedNotice.Via);
        }

        // 2. Peer PID mismatch: server rejects before reading handshake!
        await using (var server = OperatorPipeServer.CreateAndListen(new OperatorPipeServerOptions(
            Token: TestToken,
            ExpectedDaemonPid: ownPid + 123_456)))
        {
            var closedTcs = new TaskCompletionSource<OperatorCloseReason>(TaskCreationOptions.RunContinuationsAsynchronously);
            var rejectedTcs = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
            server.ConnectionClosed += r => closedTcs.TrySetResult(r);
            server.PeerRejected += code => rejectedTcs.TrySetResult(code);

            var leaf = server.PipeName[WindowsSecurityPrimitives.PipePrefix.Length..];
            using var client = new NamedPipeClientStream(".", leaf, PipeDirection.InOut, PipeOptions.Asynchronous);
            await client.ConnectAsync(3_000);

            var code = await rejectedTcs.Task.WaitAsync(TimeSpan.FromSeconds(3));
            var reason = await closedTcs.Task.WaitAsync(TimeSpan.FromSeconds(3));
            Assert.Equal("peer-pid-mismatch", code);
            Assert.Equal(OperatorCloseReason.PidMismatch, reason);
            Assert.False(server.IsReady);
        }

        // 3. Bad auth proof over live pipe: server fails closed BEFORE ready!
        await using (var server = OperatorPipeServer.CreateAndListen(new OperatorPipeServerOptions(
            Token: TestToken,
            ExpectedDaemonPid: ownPid)))
        {
            var closedTcs = new TaskCompletionSource<OperatorCloseReason>(TaskCreationOptions.RunContinuationsAsynchronously);
            server.ConnectionClosed += r => closedTcs.TrySetResult(r);

            var leaf = server.PipeName[WindowsSecurityPrimitives.PipePrefix.Length..];
            using var client = new NamedPipeClientStream(".", leaf, PipeDirection.InOut, PipeOptions.Asynchronous);
            await client.ConnectAsync(3_000);

            using var reader = new StreamReader(client, Encoding.UTF8, false, 4096, leaveOpen: true);
            var hello = OperatorChannelProtocol.EncodeFrame(new Dictionary<string, object?>
            {
                ["type"] = "hello",
                ["nonce"] = OperatorHandshakeStateMachine.GenerateCsprngNonceHex(),
                ["pid"] = (int)ownPid,
            })!;
            await client.WriteAsync(hello);
            await client.FlushAsync();

            var welcomeLine = await reader.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(3));
            Assert.NotNull(welcomeLine);

            var badAuth = OperatorChannelProtocol.EncodeFrame(new Dictionary<string, object?>
            {
                ["type"] = "auth",
                ["proof"] = new string('0', 64),
            })!;
            await client.WriteAsync(badAuth);
            await client.FlushAsync();

            var reason = await closedTcs.Task.WaitAsync(TimeSpan.FromSeconds(3));
            Assert.Equal(OperatorCloseReason.AuthFailed, reason);
            Assert.False(server.IsReady);
        }
    }

    [Fact]
    public void LiveJobObjectKillsAssignedChildProcessOnHandleClose()
    {
        if (!OperatingSystem.IsWindows())
        {
            return;
        }

        RunLiveJobObjectTestWin32();
    }

    [SupportedOSPlatform("windows")]
    private static void RunLiveJobObjectTestWin32()
    {
        var pingExe = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), "PING.EXE");
        var psi = new ProcessStartInfo
        {
            FileName = pingExe,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
        };
        psi.ArgumentList.Add("-n");
        psi.ArgumentList.Add("30");
        psi.ArgumentList.Add("127.0.0.1");

        using var child = Process.Start(psi);
        Assert.NotNull(child);

        try
        {
            using (var job = JobObjectHandle.CreateKillOnClose())
            {
                job.AssignProcess(child!);
                Assert.False(child!.HasExited);
            }

            // Closing the Job Object handle MUST immediately terminate the assigned child!
            Assert.True(child!.WaitForExit(3_000), "Child process survived JobObjectHandle disposal!");
        }
        finally
        {
            if (!child!.HasExited)
            {
                child.Kill(entireProcessTree: true);
            }
        }
    }

    [Fact]
    public void LivePathResolverResolvesNtfsJunctionAndRefusesReparseOnStrictMode()
    {
        if (!OperatingSystem.IsWindows())
        {
            return;
        }

        RunLiveNtfsJunctionTestWin32();
    }

    [SupportedOSPlatform("windows")]
    private static void RunLiveNtfsJunctionTestWin32()
    {
        var baseDir = Path.Combine(Path.GetTempPath(), $"browxai-w2c-junc-{Guid.NewGuid():N}");
        var realDir = Path.Combine(baseDir, "real");
        var junctionDir = Path.Combine(baseDir, "link");
        Directory.CreateDirectory(realDir);
        var realFile = Path.Combine(realDir, "sample.exe");
        File.WriteAllBytes(realFile, "MZ"u8.ToArray());

        try
        {
            // Create an NTFS junction without requiring elevation (`cmd /c mklink /J`).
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
            psi.ArgumentList.Add(junctionDir);
            psi.ArgumentList.Add(realDir);
            using var mk = Process.Start(psi)!;
            mk.WaitForExit(5_000);
            Assert.Equal(0, mk.ExitCode);

            var junctionFile = Path.Combine(junctionDir, "sample.exe");

            // 1. Open-handle GetFinalPathNameByHandleW resolves the junction to the real canonical path!
            var resolved = WindowsPathResolver.Default.ResolveFinalCanonicalPath(junctionFile);
            Assert.True(resolved.Ok);
            Assert.True(resolved.TraversedReparsePoint);
            var expectedReal = WindowsPathResolver.Default.ResolveFinalCanonicalPath(realFile);
            Assert.True(expectedReal.Ok);
            Assert.Equal(expectedReal.CanonicalPath, resolved.CanonicalPath, StringComparer.OrdinalIgnoreCase);

            // 2. Strict no-reparse mode MUST refuse the junction path!
            var strictJunction = WindowsPathResolver.Default.ResolveStrictNoReparsePath(junctionFile);
            Assert.False(strictJunction.Ok);

            // 3. Strict no-reparse mode accepts the real non-junction file!
            var strictReal = WindowsPathResolver.Default.ResolveStrictNoReparsePath(expectedReal.CanonicalPath!);
            Assert.True(strictReal.Ok);
            Assert.False(strictReal.TraversedReparsePoint);
        }
        finally
        {
            try
            {
                if (Directory.Exists(junctionDir))
                {
                    Directory.Delete(junctionDir, recursive: false);
                }
                if (Directory.Exists(baseDir))
                {
                    Directory.Delete(baseDir, recursive: true);
                }
            }
            catch
            {
                // Best-effort cleanup.
            }
        }
    }

    [Fact]
    public void LiveSingleInstanceGuardAndPrivateAtomicWriterEnforceOwnerOnlyDpAcls()
    {
        if (!OperatingSystem.IsWindows())
        {
            return;
        }

        RunLiveMutexAndPrivateFileTestWin32();
    }

    [SupportedOSPlatform("windows")]
    private static void RunLiveMutexAndPrivateFileTestWin32()
    {
        var suffix = Guid.NewGuid().ToString("N");
        using (var first = SingleInstanceGuard.Acquire(suffix))
        {
            Assert.True(first.IsPrimaryInstance);
            using var second = SingleInstanceGuard.Acquire(suffix);
            Assert.False(second.IsPrimaryInstance);
        }
        using (var third = SingleInstanceGuard.Acquire(suffix))
        {
            Assert.True(third.IsPrimaryInstance);
        }

        var sid = WindowsSecurityPrimitives.GetCurrentUserSid();
        var dir = Path.Combine(Path.GetTempPath(), $"browxai-w2c-acl-{Guid.NewGuid():N}");
        var file = Path.Combine(dir, "private.json");
        try
        {
            WindowsSecurityPrimitives.WritePrivateFileAtomic(file, "{\"ok\":true}\n"u8, sid);
            Assert.True(WindowsSecurityPrimitives.VerifyPathNoReparseAndOwnerDacl(dir, sid));
            Assert.True(WindowsSecurityPrimitives.VerifyPathNoReparseAndOwnerDacl(file, sid));
            var sddl = WindowsSecurityPrimitives.ReadPathOwnerAndDaclSddl(file);
            Assert.True(WindowsSecurityPrimitives.ValidateUserOnlyFsSddl(sddl, sid));
        }
        finally
        {
            if (Directory.Exists(dir))
            {
                Directory.Delete(dir, recursive: true);
            }
        }
    }

    [Fact]
    public async Task LiveCompiledHelperSealStatusRoundTripWhenBuilt()
    {
        if (!OperatingSystem.IsWindows())
        {
            return;
        }

        await RunLiveHelperSealStatusIfPresentWin32();
    }

    [SupportedOSPlatform("windows")]
    private static async Task RunLiveHelperSealStatusIfPresentWin32()
    {
        var repoRoot = GoldenFixtures.RepoRoot;
        var candidates = new[]
        {
            Path.Combine(repoRoot, "helpers", "desktop", "target", "debug", "browxai-desktop-helper.exe"),
            Path.Combine(repoRoot, "helpers", "desktop", "target", "release", "browxai-desktop-helper.exe"),
        };
        var helperPath = Array.Find(candidates, File.Exists);
        if (helperPath is null)
        {
            return;
        }

        var bytes = File.ReadAllBytes(helperPath);
        var pin = new HelperBinaryPin(HelperBinaryVerifier.ComputeSha256Hex(bytes), bytes.LongLength);
        var stagedRes = HelperBinaryVerifier.VerifyAndStage(helperPath, pin);
        Assert.True(stagedRes.Ok, $"Failed to verify/stage compiled helper: {stagedRes.ErrorCode}");

        using var staged = stagedRes.Staged!;
        var client = new HelperSealClient(staged);
        var status = await client.GetStatusAsync();
        Assert.NotNull(status.TpmProbeState);
        Assert.Contains(status.TpmProbeState, new[] { "available", "absent", "transient-error" });
    }
}
