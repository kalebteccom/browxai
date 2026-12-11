#nullable enable

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Formats.Asn1;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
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

    private static bool IsLiveHardwareRequired() =>
        string.Equals(Environment.GetEnvironmentVariable("BROWX_REQUIRE_LIVE_HARDWARE"), "1", StringComparison.Ordinal)
        || string.Equals(Environment.GetEnvironmentVariable("BROWX_REQUIRE_LIVE_TPM"), "1", StringComparison.Ordinal);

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

        // 2. Peer PID mismatch AND creation-time mismatch: server rejects before reading handshake!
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

        // 2b. Exact creation-time pin mismatch: even matching PID fails closed when start time differs!
        var ownCreationTime = WindowsSecurityPrimitives.GetProcessCreationTime100ns(Process.GetCurrentProcess().Handle);
        Assert.True(ownCreationTime.HasValue && ownCreationTime.Value > 0);
        await using (var server = OperatorPipeServer.CreateAndListen(new OperatorPipeServerOptions(
            Token: TestToken,
            ExpectedDaemonPid: ownPid,
            ExpectedDaemonStartTime100ns: ownCreationTime.Value + 1)))
        {
            var rejectedTcs = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
            server.PeerRejected += code => rejectedTcs.TrySetResult(code);

            var leaf = server.PipeName[WindowsSecurityPrimitives.PipePrefix.Length..];
            using var client = new NamedPipeClientStream(".", leaf, PipeDirection.InOut, PipeOptions.Asynchronous);
            await client.ConnectAsync(3_000);

            var code = await rejectedTcs.Task.WaitAsync(TimeSpan.FromSeconds(3));
            Assert.Equal("peer-start-time-mismatch", code);
            Assert.False(server.IsReady);
        }

        // 3. Resilient accept loop: bad auth proof fails closed BEFORE ready AND server stays alive
        //    so a subsequent valid daemon connection still completes mutual HMAC authentication!
        await using (var server = OperatorPipeServer.CreateAndListen(new OperatorPipeServerOptions(
            Token: TestToken,
            ExpectedDaemonPid: ownPid,
            ExpectedDaemonStartTime100ns: ownCreationTime.Value)))
        {
            var authFailedTcs = new TaskCompletionSource<OperatorCloseReason>(TaskCreationOptions.RunContinuationsAsynchronously);
            var readyTcs = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            server.ConnectionClosed += r =>
            {
                if (r == OperatorCloseReason.AuthFailed)
                {
                    authFailedTcs.TrySetResult(r);
                }
            };
            server.Ready += () => readyTcs.TrySetResult();

            var leaf = server.PipeName[WindowsSecurityPrimitives.PipePrefix.Length..];

            // Client 1: sends bad proof -> rejected cleanly.
            using (var badClient = new NamedPipeClientStream(".", leaf, PipeDirection.InOut, PipeOptions.Asynchronous))
            {
                await badClient.ConnectAsync(3_000);
                using var badReader = new StreamReader(badClient, Encoding.UTF8, false, 4096, leaveOpen: true);
                var hello1 = OperatorChannelProtocol.EncodeFrame(new Dictionary<string, object?>
                {
                    ["type"] = "hello",
                    ["nonce"] = OperatorHandshakeStateMachine.GenerateCsprngNonceHex(),
                    ["pid"] = (int)ownPid,
                })!;
                await badClient.WriteAsync(hello1);
                await badClient.FlushAsync();

                var welcome1 = await badReader.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(3));
                Assert.NotNull(welcome1);

                var badAuth = OperatorChannelProtocol.EncodeFrame(new Dictionary<string, object?>
                {
                    ["type"] = "auth",
                    ["proof"] = new string('0', 64),
                })!;
                await badClient.WriteAsync(badAuth);
                await badClient.FlushAsync();

                var reason = await authFailedTcs.Task.WaitAsync(TimeSpan.FromSeconds(3));
                Assert.Equal(OperatorCloseReason.AuthFailed, reason);
                Assert.False(server.IsReady);
            }

            // Client 2: valid daemon connects after the rejected probe and completes handshake!
            using (var goodClient = new NamedPipeClientStream(".", leaf, PipeDirection.InOut, PipeOptions.Asynchronous))
            {
                await goodClient.ConnectAsync(3_000);
                using var goodReader = new StreamReader(goodClient, Encoding.UTF8, false, 4096, leaveOpen: true);
                var cNonce = OperatorHandshakeStateMachine.GenerateCsprngNonceHex();
                var hello2 = OperatorChannelProtocol.EncodeFrame(new Dictionary<string, object?>
                {
                    ["type"] = "hello",
                    ["nonce"] = cNonce,
                    ["browxai"] = "0.29.1",
                    ["pid"] = (int)ownPid,
                })!;
                await goodClient.WriteAsync(hello2);
                await goodClient.FlushAsync();

                var welcome2 = await goodReader.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(3));
                Assert.NotNull(welcome2);
                using var wDoc = JsonDocument.Parse(welcome2!);
                var sNonce = wDoc.RootElement.GetProperty("nonce").GetString()!;
                var goodProof = OperatorChannelProtocol.ComputeHandshakeProof(TestToken, OperatorProofRole.Browxai, cNonce, sNonce);
                var auth2 = OperatorChannelProtocol.EncodeFrame(new Dictionary<string, object?>
                {
                    ["type"] = "auth",
                    ["proof"] = goodProof,
                })!;
                await goodClient.WriteAsync(auth2);
                await goodClient.FlushAsync();

                var readyLine = await goodReader.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(3));
                Assert.NotNull(readyLine);
                await readyTcs.Task.WaitAsync(TimeSpan.FromSeconds(3));
                Assert.True(server.IsReady);
            }
        }

        // 4. Bounded rejection budget: hitting MaxRejectionsPerWindow trips daemon-channel-attacked and closes listener!
        await using (var server = OperatorPipeServer.CreateAndListen(new OperatorPipeServerOptions(
            Token: TestToken,
            ExpectedDaemonPid: ownPid + 999_999,
            MaxRejectionsPerWindow: 2,
            RejectionWindowMs: 10_000)))
        {
            var attackedTcs = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
            server.ChannelAttacked += code => attackedTcs.TrySetResult(code);

            var leaf = server.PipeName[WindowsSecurityPrimitives.PipePrefix.Length..];
            for (var i = 0; i < 2; i++)
            {
                using var probe = new NamedPipeClientStream(".", leaf, PipeDirection.InOut, PipeOptions.Asynchronous);
                await probe.ConnectAsync(3_000);
                // Wait briefly for server to reject and disconnect before sending next probe.
                await Task.Delay(120);
            }

            var attackedCode = await attackedTcs.Task.WaitAsync(TimeSpan.FromSeconds(3));
            Assert.Equal(OperatorPipeServer.ChannelAttackedErrorCode, attackedCode);
            Assert.True(server.IsChannelAttacked);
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
        var env = new Dictionary<string, string>(StringComparer.Ordinal)
        {
            ["SYSTEMROOT"] = Environment.GetFolderPath(Environment.SpecialFolder.Windows),
        };

        // Launch via DefaultDaemonProcessLauncher (CreateProcessW(CREATE_SUSPENDED) -> AssignProcessHandle -> ResumeThread).
        ISupervisedProcess? supervised = null;
        try
        {
            using (var job = JobObjectHandle.CreateKillOnClose())
            {
                supervised = DefaultDaemonProcessLauncher.Instance.LaunchProcess(
                    pingExe,
                    ["-n", "30", "127.0.0.1"],
                    env,
                    workingDirectory: null,
                    jobObject: job);

                Assert.True(supervised.Pid > 0);
                Assert.True(supervised.CreationTime100ns.HasValue && supervised.CreationTime100ns.Value > 0);
                Assert.False(supervised.HasExited);
            }

            // Closing the Job Object handle MUST immediately terminate the child assigned while suspended!
            var deadline = Environment.TickCount64 + 3_000;
            while (!supervised!.HasExited && Environment.TickCount64 < deadline)
            {
                Thread.Sleep(25);
            }
            Assert.True(supervised.HasExited, "Child process survived JobObjectHandle disposal!");
        }
        finally
        {
            if (supervised is not null)
            {
                if (!supervised.HasExited)
                {
                    supervised.Terminate();
                }
                supervised.Dispose();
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
        var baseDir = Path.Combine(GoldenFixtures.GetCanonicalTempPath(), $"browxai-w2c-junc-{Guid.NewGuid():N}");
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

            // 4. Legitimate non-8.3 filename `backup~1` succeeds on real NTFS (not falsely rejected!).
            var tildeDir = Path.Combine(baseDir, "backup~1");
            Directory.CreateDirectory(tildeDir);
            var tildeFile = Path.Combine(tildeDir, "tool.exe");
            File.WriteAllBytes(tildeFile, "MZ"u8.ToArray());
            var tildeRes = WindowsPathResolver.Default.ResolveFinalCanonicalPath(tildeFile);
            Assert.True(tildeRes.Ok, $"Expected legitimate backup~1 path to resolve, got {tildeRes.ErrorCode}");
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
            Assert.Equal(SingleInstanceAcquireStatus.Primary, first.Status);
            Assert.True(first.ExistingOwnerMatchesCurrentUser);
            Assert.False(first.IsRefusedForeignOwner);
            using var second = SingleInstanceGuard.Acquire(suffix);
            Assert.False(second.IsPrimaryInstance);
            Assert.Equal(SingleInstanceAcquireStatus.SecondaryExistingSameUser, second.Status);
            Assert.True(second.ExistingOwnerMatchesCurrentUser);
            Assert.False(second.IsRefusedForeignOwner);
        }
        using (var third = SingleInstanceGuard.Acquire(suffix))
        {
            Assert.True(third.IsPrimaryInstance);
        }

        // Verify live locale-independent schtasks /Query /TN ... /XML returns Disabled for absent task (even on es-ES Windows!).
        var missingTaskState = WindowsSchtasksBackend.Instance
            .QueryTaskStateAsync($@"\Browxai\BrowxaiAbsentTest_{Guid.NewGuid():N}")
            .GetAwaiter()
            .GetResult();
        Assert.Equal(WindowsStartupState.Disabled, missingTaskState);

        // Verify C# SHGetKnownFolderPath(FOLDERID_LocalAppData)\Browxai matches canonical LocalApplicationData\Browxai
        // (same shell API used by Rust seal_cli::win32_cli::default_state_dir).
        var knownDir = WindowsPathResolver.GetCanonicalLocalAppDataBrowxaiDir();
        var envExpected = OperatorChannelProtocol.CanonicalizeWindowsPath(
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Browxai"));
        Assert.Equal(envExpected, knownDir, StringComparer.OrdinalIgnoreCase);

        var sid = WindowsSecurityPrimitives.GetCurrentUserSid();
        var dir = Path.Combine(GoldenFixtures.GetCanonicalTempPath(), $"browxai-w2c-acl-{Guid.NewGuid():N}");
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
        Assert.True(staged.VerifyHeldStreamMatchesPin());

        // Holding FileShare.Read on the staged helper MUST block same-user in-place overwrites while alive!
        Assert.Throws<IOException>(() =>
        {
            using var _ = File.Open(staged.StagedExecutablePath, FileMode.Open, FileAccess.Write, FileShare.None);
        });

        // And spawning the staged helper while FileShare.Read is held MUST succeed cleanly!
        var client = new HelperSealClient(staged);
        var status = await client.GetStatusAsync();
        Assert.NotNull(status.TpmProbeState);
        Assert.Contains(status.TpmProbeState, new[] { "available", "absent", "transient-error" });
    }

    [Fact]
    public void LiveWinRtOwnerAuthAvailabilityAndCanceledAsyncOperationInterop()
    {
        if (!OperatingSystem.IsWindows())
        {
            return;
        }

        RunLiveWinRtInteropSmokeWin32();
    }

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int ComQueryInterfaceDelegate(IntPtr self, ref Guid riid, out IntPtr ppvObject);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate uint ComAddRefReleaseDelegate(IntPtr self);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int ComNoArgDelegate(IntPtr self);

    [SupportedOSPlatform("windows")]
    private static void RunLiveWinRtInteropSmokeWin32()
    {
        // 1. Live Windows 11 WinRT CheckAvailabilityAsync smoke test: exercises real RoGetActivationFactory,
        //    IAsyncOperation<UserConsentVerifierAvailability> pIID, IAsyncInfo polling, and GetResults slot 8.
        //    On headless Windows Server CI runners without WinBio/NGC consent broker services, WinRT may
        //    fail closed to UnknownError (mapped to OwnerAuthenticationResult.Unavailable); require a live
        //    non-UnknownError status only when BROWX_REQUIRE_LIVE_HARDWARE=1 (or BROWX_REQUIRE_LIVE_TPM=1).
        var availability = Win32OwnerAuthBackend.Instance.CheckHelloAvailability();
        Assert.True(Enum.IsDefined(availability));
        if (availability == WindowsHelloAvailability.UnknownError)
        {
            if (IsLiveHardwareRequired())
            {
                Assert.Fail(
                    "LiveWinRtOwnerAuthAvailability: CheckHelloAvailability() returned UnknownError " +
                    "while BROWX_REQUIRE_LIVE_HARDWARE=1 or BROWX_REQUIRE_LIVE_TPM=1 is set.");
            }
            Console.Error.WriteLine(
                "SKIPPED (LiveWinRtOwnerAuthAvailability): WinRT UserConsentVerifier returned UnknownError " +
                "on this headless/Server host (fails closed to Unavailable; set BROWX_REQUIRE_LIVE_HARDWARE=1 to require).");
        }

        // 2. Real native COM vtable ABI test: IAsyncInfo returns Status=Completed(1) & ErrorCode=0(S_OK),
        //    while IAsyncOperation<UserConsentVerificationResult>::GetResults (slot 8) returns Canceled(6).
        //    Proves WaitAndReadWinRtAsyncOperationInt32 NEVER confuses IAsyncInfo::get_ErrorCode==0 with Verified!
        var opVtablePtr = Marshal.AllocHGlobal(9 * IntPtr.Size);
        var infoVtablePtr = Marshal.AllocHGlobal(11 * IntPtr.Size);
        var opObjPtr = Marshal.AllocHGlobal(IntPtr.Size);
        var infoObjPtr = Marshal.AllocHGlobal(IntPtr.Size);
        var keepAlive = new List<Delegate>();
        try
        {
            var closedCalled = false;
            var getResultsCalled = false;

            ComQueryInterfaceDelegate qi = (IntPtr _, ref Guid riid, out IntPtr ppv) =>
            {
                if (riid == Win32OwnerAuthBackend.IidAsyncOperationVerificationResult)
                {
                    ppv = opObjPtr;
                    return 0;
                }
                if (riid == Win32OwnerAuthBackend.IidAsyncInfo)
                {
                    ppv = infoObjPtr;
                    return 0;
                }
                ppv = IntPtr.Zero;
                return unchecked((int)0x80004002); // E_NOINTERFACE
            };
            ComAddRefReleaseDelegate addRef = _ => 2;
            ComAddRefReleaseDelegate release = _ => 1;
            ComNoArgDelegate stubNoop = _ => 0;
            Win32OwnerAuthBackend.GetAsyncStatusDelegate getStatus = (IntPtr _, out int st) =>
            {
                st = (int)WinRtAsyncStatus.Completed;
                return 0;
            };
            Win32OwnerAuthBackend.GetAsyncErrorCodeDelegate getErrorCode = (IntPtr _, out int ec) =>
            {
                ec = 0; // S_OK on normal completion!
                return 0;
            };
            Win32OwnerAuthBackend.CloseAsyncInfoDelegate closeFn = _ =>
            {
                closedCalled = true;
                return 0;
            };
            Win32OwnerAuthBackend.GetAsyncResultInt32Delegate getResults = (IntPtr _, out int res) =>
            {
                getResultsCalled = true;
                res = 6; // UserConsentVerificationResult.Canceled
                return 0;
            };

            keepAlive.AddRange([qi, addRef, release, stubNoop, getStatus, getErrorCode, closeFn, getResults]);

            var qiPtr = Marshal.GetFunctionPointerForDelegate(qi);
            var addRefPtr = Marshal.GetFunctionPointerForDelegate(addRef);
            var releasePtr = Marshal.GetFunctionPointerForDelegate(release);
            var noopPtr = Marshal.GetFunctionPointerForDelegate(stubNoop);

            // Populate IAsyncOperation<UserConsentVerificationResult> vtable (slots 0..8).
            Marshal.WriteIntPtr(opVtablePtr, 0 * IntPtr.Size, qiPtr);
            Marshal.WriteIntPtr(opVtablePtr, 1 * IntPtr.Size, addRefPtr);
            Marshal.WriteIntPtr(opVtablePtr, 2 * IntPtr.Size, releasePtr);
            Marshal.WriteIntPtr(opVtablePtr, 3 * IntPtr.Size, noopPtr);
            Marshal.WriteIntPtr(opVtablePtr, 4 * IntPtr.Size, noopPtr);
            Marshal.WriteIntPtr(opVtablePtr, 5 * IntPtr.Size, noopPtr);
            Marshal.WriteIntPtr(opVtablePtr, 6 * IntPtr.Size, noopPtr);
            Marshal.WriteIntPtr(opVtablePtr, 7 * IntPtr.Size, noopPtr);
            Marshal.WriteIntPtr(opVtablePtr, 8 * IntPtr.Size, Marshal.GetFunctionPointerForDelegate(getResults));
            Marshal.WriteIntPtr(opObjPtr, opVtablePtr);

            // Populate IAsyncInfo vtable (slots 0..10).
            Marshal.WriteIntPtr(infoVtablePtr, 0 * IntPtr.Size, qiPtr);
            Marshal.WriteIntPtr(infoVtablePtr, 1 * IntPtr.Size, addRefPtr);
            Marshal.WriteIntPtr(infoVtablePtr, 2 * IntPtr.Size, releasePtr);
            Marshal.WriteIntPtr(infoVtablePtr, 3 * IntPtr.Size, noopPtr);
            Marshal.WriteIntPtr(infoVtablePtr, 4 * IntPtr.Size, noopPtr);
            Marshal.WriteIntPtr(infoVtablePtr, 5 * IntPtr.Size, noopPtr);
            Marshal.WriteIntPtr(infoVtablePtr, 6 * IntPtr.Size, noopPtr);
            Marshal.WriteIntPtr(infoVtablePtr, 7 * IntPtr.Size, Marshal.GetFunctionPointerForDelegate(getStatus));
            Marshal.WriteIntPtr(infoVtablePtr, 8 * IntPtr.Size, Marshal.GetFunctionPointerForDelegate(getErrorCode));
            Marshal.WriteIntPtr(infoVtablePtr, 9 * IntPtr.Size, noopPtr);
            Marshal.WriteIntPtr(infoVtablePtr, 10 * IntPtr.Size, Marshal.GetFunctionPointerForDelegate(closeFn));
            Marshal.WriteIntPtr(infoObjPtr, infoVtablePtr);

            var (status, errorCode, getResultsHr, rawResult) = Win32OwnerAuthBackend.WaitAndReadWinRtAsyncOperationInt32(
                opObjPtr,
                Win32OwnerAuthBackend.IidAsyncOperationVerificationResult);

            Assert.True(getResultsCalled);
            Assert.True(closedCalled);
            Assert.Equal(WinRtAsyncStatus.Completed, status);
            Assert.Equal(0, errorCode);
            Assert.Equal(0, getResultsHr);
            Assert.Equal(6, rawResult);

            var decoded = Win32OwnerAuthBackend.DecodeVerificationOutcome(status, errorCode, getResultsHr, rawResult);
            Assert.Equal(WindowsHelloVerificationResult.Canceled, decoded);

            GC.KeepAlive(keepAlive);
        }
        finally
        {
            Marshal.FreeHGlobal(opObjPtr);
            Marshal.FreeHGlobal(infoObjPtr);
            Marshal.FreeHGlobal(opVtablePtr);
            Marshal.FreeHGlobal(infoVtablePtr);
        }
    }

    [Fact]
    public void LiveAuthenticodeVerifierResolvesSystem32SignedBinaryAndLocksHandleAgainstSwap()
    {
        if (!OperatingSystem.IsWindows())
        {
            return;
        }

        RunLiveAuthenticodeVerifierTestWin32();
    }

    [SupportedOSPlatform("windows")]
    private static void RunLiveAuthenticodeVerifierTestWin32()
    {
        // (a) Real signed Windows System32 binary (catalog-signed or embedded) resolves its verified
        // Microsoft publisher strictly from the open single-handle WinVerifyTrust + WTHelper state!
        var systemDir = Environment.GetFolderPath(Environment.SpecialFolder.System);
        var notepadExe = Path.Combine(systemDir, "notepad.exe");
        var targetExe = File.Exists(notepadExe) ? notepadExe : Path.Combine(systemDir, "cmd.exe");
        Assert.True(File.Exists(targetExe), $"Expected signed System32 binary at {targetExe}.");

        var sysResult = WindowsAuthenticodeVerifier.VerifyFile(targetExe);
        if (sysResult.Outcome == AuthenticodeTrustOutcome.RevocationCheckIncomplete)
        {
            if (IsLiveHardwareRequired())
            {
                Assert.Fail(
                    $"LiveAuthenticodeVerifier: expected Verified for {targetExe}, got RevocationCheckIncomplete " +
                    $"(hr=0x{sysResult.HResult:X8}, usedCatalog={sysResult.UsedCatalog}) while BROWX_REQUIRE_LIVE_HARDWARE=1 or BROWX_REQUIRE_LIVE_TPM=1 is set.");
            }
            Console.Error.WriteLine(
                $"NOTE (LiveAuthenticodeVerifier): cold CRL cache on this host returned RevocationCheckIncomplete for {targetExe} " +
                $"(hr=0x{sysResult.HResult:X8}, usedCatalog={sysResult.UsedCatalog}); verifying fail-closed signer, display name, handle lock, and unsigned refusal.");
            Assert.Equal(DesktopAppSignerKind.RevocationCheckIncomplete, sysResult.Signer.Kind);
            Assert.False(sysResult.Signer.IsRememberable);
        }
        else
        {
            Assert.True(
                sysResult.Outcome == AuthenticodeTrustOutcome.Verified,
                $"Expected Verified for {targetExe}, got {sysResult.Outcome} (hr=0x{sysResult.HResult:X8}, usedCatalog={sysResult.UsedCatalog}, signer={sysResult.Signer.Kind}).");
            Assert.Equal(DesktopAppSignerKind.AuthenticodeSigned, sysResult.Signer.Kind);
            Assert.NotNull(sysResult.Signer.PublisherName);
            Assert.Contains("Microsoft", sysResult.Signer.PublisherName!, StringComparison.OrdinalIgnoreCase);
            Assert.NotNull(sysResult.Signer.BoundSignerId);
            Assert.Equal(64, sysResult.Signer.BoundSignerId!.Length);
        }
        Assert.False(
            string.IsNullOrWhiteSpace(sysResult.DisplayName),
            $"Expected PE VS_VERSION_INFO DisplayName from the same locked handle for {targetExe}.");

        // (b) Handle-locking / swap-after-verify proof: copy a signed binary to a temp file and prove
        // that while VerifyFileInternal holds its FILE_SHARE_READ handle, any concurrent writer trying
        // to swap/overwrite the file fails with IOException (sharing violation), and both the returned
        // DisplayName and signer come strictly from the verified open handle state!
        var tempDir = Path.Combine(GoldenFixtures.GetCanonicalTempPath(), $"browxai-w2d-auth-{Guid.NewGuid():N}");
        Directory.CreateDirectory(tempDir);
        var tempExe = Path.Combine(tempDir, "signed-copy.exe");
        try
        {
            File.Copy(targetExe, tempExe, overwrite: true);
            var writerBlocked = false;
            var copyResult = WindowsAuthenticodeVerifier.VerifyFileInternal(
                tempExe,
                onHandleLockedBeforeVerify: _ =>
                {
                    try
                    {
                        using var rogueWriter = new FileStream(tempExe, FileMode.Open, FileAccess.Write, FileShare.ReadWrite);
                        rogueWriter.WriteByte(0x00);
                    }
                    catch (IOException)
                    {
                        writerBlocked = true;
                    }
                });

            Assert.True(writerBlocked, "FILE_SHARE_READ single handle MUST block concurrent writers during verification.");
            Assert.Equal(sysResult.Outcome, copyResult.Outcome);
            Assert.Equal(sysResult.DisplayName, copyResult.DisplayName);
            Assert.Equal(sysResult.Signer.Kind, copyResult.Signer.Kind);
            Assert.Equal(sysResult.Signer.PublisherName, copyResult.Signer.PublisherName);
            Assert.Equal(sysResult.Signer.BoundSignerId, copyResult.Signer.BoundSignerId);

            // (c) Unsigned dummy file fails closed to Unsigned (never verified).
            var unsignedExe = Path.Combine(tempDir, "unsigned.exe");
            File.WriteAllBytes(unsignedExe, "MZ-not-a-signed-pe"u8.ToArray());
            var unsignedResult = WindowsAuthenticodeVerifier.VerifyFile(unsignedExe);
            Assert.Equal(AuthenticodeTrustOutcome.UnsignedOrInvalid, unsignedResult.Outcome);
            Assert.Equal(DesktopAppSignerKind.Unsigned, unsignedResult.Signer.Kind);
            Assert.False(unsignedResult.Signer.IsRememberable);
        }
        finally
        {
            try
            {
                if (Directory.Exists(tempDir))
                {
                    Directory.Delete(tempDir, recursive: true);
                }
            }
            catch
            {
                // Best-effort temp cleanup.
            }
        }
    }

    [Fact]
    public void LiveAuthenticodeVerifierRejectsSelfSignedWithCrlTamperedAndExpiredCerts()
    {
        if (!OperatingSystem.IsWindows())
        {
            return;
        }

        RunLiveAuthenticodeNegativeCertTestsWin32();
    }

    [SupportedOSPlatform("windows")]
    private static void RunLiveAuthenticodeNegativeCertTestsWin32()
    {
        // Use a temp copy of our own unsigned PE (Browxai.Core.dll) so zero Windows catalog signature
        // can interfere with embedded self-signed / tampered / expired Authenticode verification.
        var sourcePe = typeof(OperatorPromptModel).Assembly.Location;
        Assert.True(File.Exists(sourcePe), $"Expected unsigned test PE binary at {sourcePe}.");

        var tempDir = Path.Combine(GoldenFixtures.GetCanonicalTempPath(), $"browxai-w2d-negcert-{Guid.NewGuid():N}");
        Directory.CreateDirectory(tempDir);
        var installedCerts = new List<X509Certificate2>();

        try
        {
            // 1. Self-signed code-signing cert WITH an uncached CRL Distribution Point (OID 2.5.29.31):
            //    MUST classify as Unsigned (NOT RevocationCheckIncomplete!) and display unsigned risk line.
            var crlCert = CreateAndInstallEphemeralCodeSignCert(
                subjectCn: $"BrowxaiTestCrl_{Guid.NewGuid():N}",
                notBefore: DateTimeOffset.UtcNow.AddHours(-1),
                notAfter: DateTimeOffset.UtcNow.AddHours(2),
                includeUncachedCrlDp: true);
            installedCerts.Add(crlCert);

            var selfSignedPe = Path.Combine(tempDir, "self-signed-crl.dll");
            File.Copy(sourcePe, selfSignedPe, overwrite: true);
            if (!TrySignPeWithInstalledCert(selfSignedPe, crlCert.Thumbprint, out var signUnavailableReason))
            {
                if (IsLiveHardwareRequired())
                {
                    Assert.Fail(
                        "LiveAuthenticodeVerifierRejectsSelfSignedWithCrlTamperedAndExpiredCerts: " +
                        "Authenticode signing prerequisites unavailable while BROWX_REQUIRE_LIVE_HARDWARE=1 or " +
                        $"BROWX_REQUIRE_LIVE_TPM=1 is set: {signUnavailableReason}");
                }
                Console.Error.WriteLine(
                    "SKIPPED (LiveAuthenticodeVerifierRejectsSelfSignedWithCrlTamperedAndExpiredCerts): " +
                    $"{signUnavailableReason} (set BROWX_REQUIRE_LIVE_HARDWARE=1 to require).");
                return;
            }

            var crlResult = WindowsAuthenticodeVerifier.VerifyFile(selfSignedPe);
            Assert.Equal(AuthenticodeTrustOutcome.UnsignedOrInvalid, crlResult.Outcome);
            Assert.Equal(DesktopAppSignerKind.Unsigned, crlResult.Signer.Kind);
            Assert.False(crlResult.Signer.IsRememberable);

            var req = new OperatorRequest(
                Id: "req_neg_crl",
                Session: "agent-neg",
                Kind: OperatorPromptKind.Approval,
                Scope: "native_desktop_app",
                Tool: "open_session",
                Summary: "open self-signed app",
                Prompt: "",
                Choices: [],
                Answers: [OperatorDecision.Approve, OperatorDecision.Deny],
                GrantScopes: ["session"],
                Truncated: false,
                OmittedChoices: 0,
                DaemonTimeoutMs: 90_000,
                App: $"path:{selfSignedPe}",
                Category: "",
                Rememberable: true);
            var promptContent = OperatorPromptModel.BuildPromptContent(
                req,
                new DesktopAppFacts(crlResult.DisplayName ?? "self-signed-crl", crlResult.Signer, selfSignedPe),
                DoctorFindingPlatform.Windows);
            Assert.False(promptContent.CanRemember);
            Assert.Contains("isn't signed", promptContent.Informative, StringComparison.Ordinal);

            // 2. Tampered digest: flip a byte inside the DOS stub of the signed PE -> MUST classify as Unsigned!
            var tamperedPe = Path.Combine(tempDir, "tampered.dll");
            File.Copy(selfSignedPe, tamperedPe, overwrite: true);
            using (var fs = new FileStream(tamperedPe, FileMode.Open, FileAccess.ReadWrite, FileShare.None))
            {
                fs.Position = 0x48;
                var b = fs.ReadByte();
                fs.Position = 0x48;
                fs.WriteByte((byte)(b ^ 0xFF));
            }
            var tamperedResult = WindowsAuthenticodeVerifier.VerifyFile(tamperedPe);
            Assert.Equal(AuthenticodeTrustOutcome.UnsignedOrInvalid, tamperedResult.Outcome);
            Assert.Equal(DesktopAppSignerKind.Unsigned, tamperedResult.Signer.Kind);
            Assert.Equal(WindowsAuthenticodeVerifier.TrustEBadDigest, tamperedResult.HResult);

            // 3. Expired self-signed code-signing cert: create short-lived cert, sign while valid,
            //    wait past NotAfter, and confirm verifier rejects expired embedded signature as Unsigned!
            var expiresAt = DateTimeOffset.UtcNow.AddSeconds(12);
            var expiredCert = CreateAndInstallEphemeralCodeSignCert(
                subjectCn: $"BrowxaiTestExp_{Guid.NewGuid():N}",
                notBefore: DateTimeOffset.UtcNow.AddMinutes(-10),
                notAfter: expiresAt,
                includeUncachedCrlDp: false);
            installedCerts.Add(expiredCert);

            var expiredPe = Path.Combine(tempDir, "expired.dll");
            File.Copy(sourcePe, expiredPe, overwrite: true);
            Assert.True(
                TrySignPeWithInstalledCert(expiredPe, expiredCert.Thumbprint, out var expSignUnavailable),
                $"Authenticode signing prerequisites unexpectedly became unavailable: {expSignUnavailable}");

            var waitMs = (int)Math.Ceiling((expiresAt.AddSeconds(1) - DateTimeOffset.UtcNow).TotalMilliseconds);
            if (waitMs > 0)
            {
                Thread.Sleep(waitMs);
            }

            var expiredResult = WindowsAuthenticodeVerifier.VerifyFile(expiredPe);
            Assert.Equal(AuthenticodeTrustOutcome.UnsignedOrInvalid, expiredResult.Outcome);
            Assert.Equal(DesktopAppSignerKind.Unsigned, expiredResult.Signer.Kind);
        }
        finally
        {
            try
            {
                using var store = new X509Store(StoreName.My, StoreLocation.CurrentUser);
                store.Open(OpenFlags.ReadWrite);
                foreach (var cert in installedCerts)
                {
                    try
                    {
                        store.Remove(cert);
                    }
                    catch
                    {
                        // Best-effort cert removal.
                    }
                    try
                    {
                        if (cert.GetRSAPrivateKey() is RSACng rsaCng)
                        {
                            rsaCng.Key.Delete();
                        }
                    }
                    catch
                    {
                        // Best-effort CNG key cleanup.
                    }
                    cert.Dispose();
                }
            }
            catch
            {
                // Best-effort store cleanup.
            }

            try
            {
                if (Directory.Exists(tempDir))
                {
                    Directory.Delete(tempDir, recursive: true);
                }
            }
            catch
            {
                // Best-effort temp dir cleanup.
            }
        }
    }

    [SupportedOSPlatform("windows")]
    private static X509Certificate2 CreateAndInstallEphemeralCodeSignCert(
        string subjectCn,
        DateTimeOffset notBefore,
        DateTimeOffset notAfter,
        bool includeUncachedCrlDp)
    {
        using var rsa = RSA.Create(2048);
        var certReq = new CertificateRequest(
            $"CN={subjectCn}",
            rsa,
            HashAlgorithmName.SHA256,
            RSASignaturePadding.Pkcs1);
        certReq.CertificateExtensions.Add(new X509BasicConstraintsExtension(false, false, 0, true));
        certReq.CertificateExtensions.Add(new X509KeyUsageExtension(X509KeyUsageFlags.DigitalSignature, true));
        certReq.CertificateExtensions.Add(new X509EnhancedKeyUsageExtension(
            new OidCollection { new Oid("1.3.6.1.5.5.7.3.3") },
            critical: true));

        if (includeUncachedCrlDp)
        {
            var asn = new AsnWriter(AsnEncodingRules.DER);
            using (asn.PushSequence())
            using (asn.PushSequence())
            using (asn.PushSequence(new Asn1Tag(TagClass.ContextSpecific, 0, isConstructed: true)))
            using (asn.PushSequence(new Asn1Tag(TagClass.ContextSpecific, 0, isConstructed: true)))
            {
                asn.WriteCharacterString(
                    UniversalTagNumber.IA5String,
                    "http://crl.invalid/browxai-test.crl",
                    new Asn1Tag(TagClass.ContextSpecific, 6, isConstructed: false));
            }
            certReq.CertificateExtensions.Add(new X509Extension("2.5.29.31", asn.Encode(), critical: false));
        }

        using var ephemeral = certReq.CreateSelfSigned(notBefore, notAfter);
        var pkcs12Bytes = ephemeral.Export(X509ContentType.Pkcs12);
        var persisted = X509CertificateLoader.LoadPkcs12(
            pkcs12Bytes,
            password: null,
            keyStorageFlags: X509KeyStorageFlags.UserKeySet | X509KeyStorageFlags.PersistKeySet);

        using var store = new X509Store(StoreName.My, StoreLocation.CurrentUser);
        store.Open(OpenFlags.ReadWrite);
        store.Add(persisted);
        return persisted;
    }

    [SupportedOSPlatform("windows")]
    private static bool TrySignPeWithInstalledCert(string pePath, string thumbprint, out string? unavailableReason)
    {
        var systemDir = Environment.GetFolderPath(Environment.SpecialFolder.System);
        var ps51Dir = Path.Combine(systemDir, "WindowsPowerShell", "v1.0");
        var psExe = Path.Combine(ps51Dir, "powershell.exe");
        var ps51ModulesDir = Path.Combine(ps51Dir, "Modules");
        var escaped = pePath.Replace("'", "''");
        var script =
            "$ErrorActionPreference='Stop';" +
            "try { Import-Module Microsoft.PowerShell.Security -ErrorAction Stop } " +
            "catch { Write-Output ('BROWX_CERT_PROVIDER_UNAVAILABLE: ' + $_.Exception.Message); exit 42 };" +
            "if (-not (Test-Path 'Cert:\\CurrentUser\\My')) { " +
            "Write-Output 'BROWX_CERT_PROVIDER_UNAVAILABLE: Cert:\\CurrentUser\\My drive unavailable after importing Microsoft.PowerShell.Security'; exit 42 };" +
            $"$c = Get-Item 'Cert:\\CurrentUser\\My\\{thumbprint}';" +
            $"$before = (Get-Item '{escaped}').Length;" +
            $"$r = Set-AuthenticodeSignature -FilePath '{escaped}' -Certificate $c -HashAlgorithm SHA256 -IncludeChain Signer;" +
            $"$after = (Get-Item '{escaped}').Length;" +
            $"$g = Get-AuthenticodeSignature -FilePath '{escaped}';" +
            $"if ($after -le $before -or $null -eq $g.SignerCertificate -or $g.SignerCertificate.Thumbprint -ne '{thumbprint}') {{" +
            " throw ('Signing did not embed expected signature: status=' + $r.Status + ' msg=' + $r.StatusMessage + ' sz=' + $before + '->' + $after) }";
        var encoded = Convert.ToBase64String(Encoding.Unicode.GetBytes(script));

        var psi = new ProcessStartInfo
        {
            FileName = psExe,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
        };
        // Reset PSModulePath to Windows PowerShell 5.1's system Modules directory so a parent
        // pwsh 7 process (such as GitHub Actions `shell: pwsh`) never poisons module discovery
        // and prevents Microsoft.PowerShell.Security / Cert: provider from loading.
        var existingModuleKeys = new List<string>();
        foreach (var key in psi.Environment.Keys)
        {
            if (string.Equals(key, "PSModulePath", StringComparison.OrdinalIgnoreCase))
            {
                existingModuleKeys.Add(key);
            }
        }
        foreach (var key in existingModuleKeys)
        {
            psi.Environment.Remove(key);
        }
        psi.Environment["PSModulePath"] = ps51ModulesDir;

        psi.ArgumentList.Add("-NoProfile");
        psi.ArgumentList.Add("-NonInteractive");
        psi.ArgumentList.Add("-EncodedCommand");
        psi.ArgumentList.Add(encoded);

        using var proc = Process.Start(psi)!;
        var stderrTask = proc.StandardError.ReadToEndAsync();
        var stdout = proc.StandardOutput.ReadToEnd();
        var stderr = stderrTask.GetAwaiter().GetResult();
        Assert.True(proc.WaitForExit(30_000), "Set-AuthenticodeSignature timed out.");
        if (proc.ExitCode == 42)
        {
            unavailableReason = $"{stdout.Trim()} {stderr.Trim()}".Trim();
            return false;
        }

        Assert.True(proc.ExitCode == 0, $"Set-AuthenticodeSignature failed (rc={proc.ExitCode}): {stdout} {stderr}");
        unavailableReason = null;
        return true;
    }

    [Fact]
    public void LiveWin32SddlEqualSidResolvesLocalAdminLaAndWellKnownAliasesStrictly()
    {
        if (!OperatingSystem.IsWindows())
        {
            return;
        }

        RunLiveSddlAliasEqualSidTestsWin32();
    }

    [SupportedOSPlatform("windows")]
    private static void RunLiveSddlAliasEqualSidTestsWin32()
    {
        // Resolve the machine's actual local Administrator RID-500 numeric SID (S-1-5-21-...-500).
        Assert.True(
            WindowsSecurityPrimitives.NativeMethods.ConvertStringSidToSidW("LA", out var laSidPtr)
            && laSidPtr != IntPtr.Zero);
        using var laSidGuard = new SafeLocalAllocHandle(laSidPtr);
        Assert.True(
            WindowsSecurityPrimitives.NativeMethods.ConvertSidToStringSidW(laSidPtr, out var laStrPtr)
            && laStrPtr != IntPtr.Zero);
        using var laStrGuard = new SafeLocalAllocHandle(laStrPtr);
        var localAdminSid = Marshal.PtrToStringUni(laStrPtr)!;
        Assert.StartsWith("S-1-5-21-", localAdminSid, StringComparison.Ordinal);
        Assert.EndsWith("-500", localAdminSid, StringComparison.Ordinal);

        // Accepted when expectedSid matches this machine's real local Administrator RID-500 SID.
        Assert.True(WindowsSecurityPrimitives.ValidateUserOnlyPipeSddl("O:LAD:P(A;;0x12019b;;;LA)", localAdminSid, singleInstance: true));
        Assert.False(WindowsSecurityPrimitives.ValidateUserOnlyPipeSddl("O:LAD:P(A;;0x12019b;;;LA)", localAdminSid, singleInstance: false));
        Assert.True(WindowsSecurityPrimitives.ValidateUserOnlyPipeSddl("O:LAD:P(A;;0x12019f;;;LA)", localAdminSid, singleInstance: false));
        Assert.True(WindowsSecurityPrimitives.ValidateUserOnlyPipeSddl("O:LAD:P(A;;FRFW;;;LA)", localAdminSid, singleInstance: false));
        Assert.False(WindowsSecurityPrimitives.ValidateUserOnlyPipeSddl("O:LAD:P(A;;FRFW;;;LA)", localAdminSid, singleInstance: true));
        Assert.True(WindowsSecurityPrimitives.ValidateUserOnlyFsSddl("O:LAD:P(A;;FA;;;LA)", localAdminSid));
        Assert.True(WindowsSecurityPrimitives.ValidateUserOnlyFsSddl("O:LAD:P(A;;GA;;;LA)", localAdminSid));
        Assert.False(WindowsSecurityPrimitives.ValidateUserOnlyFsSddl("O:LAD:P(A;OICI;FA;;;LA)", localAdminSid));
        Assert.True(WindowsSecurityPrimitives.ValidateRequiredOwnerSid("O:LAD:P(A;;0x1f0001;;;LA)", localAdminSid));

        // Refused for any other user SID, including a foreign domain RID-500 SID, BA, SY, and current user if non-500.
        var currentSid = WindowsSecurityPrimitives.GetCurrentUserSid();
        var wrongSids = new List<string>
        {
            "S-1-5-21-3623811015-3361044348-30300820-1013",
            "S-1-5-21-111-222-333-500",
            "S-1-5-32-544",
            "S-1-5-18",
        };
        if (!string.Equals(currentSid, localAdminSid, StringComparison.OrdinalIgnoreCase))
        {
            wrongSids.Add(currentSid);
        }
        foreach (var wrong in wrongSids)
        {
            Assert.False(WindowsSecurityPrimitives.ValidateUserOnlyPipeSddl("O:LAD:P(A;;0x12019b;;;LA)", wrong, singleInstance: true));
            Assert.False(WindowsSecurityPrimitives.ValidateUserOnlyFsSddl("O:LAD:P(A;;FA;;;LA)", wrong));
            Assert.False(WindowsSecurityPrimitives.ValidateRequiredOwnerSid("O:LAD:P(A;;0x1f0001;;;LA)", wrong));
        }

        // Refused even for localAdminSid when unprotected, D:PAI, multi-ACE, OW/WD/AU, deny ACE, SACL, or wider mask.
        var badLaPipes = new[]
        {
            "O:LAD:P(A;;0x12019b;;;LA)(A;;0x12019b;;;WD)",
            "O:LAD:P(A;;0x12019b;;;LA)(A;;0x12019b;;;AU)",
            "O:LAD:P(A;;0x12019b;;;OW)",
            "O:LAD:(A;;0x12019b;;;LA)",
            "O:LAD:PAI(A;;0x12019b;;;LA)",
            "O:LAD:P(A;;GA;;;LA)",
            "O:LAD:P(A;;FA;;;LA)",
            "O:LAD:P(A;OICI;0x12019b;;;LA)",
            "O:LAD:P(D;;0x12019b;;;LA)",
            "O:LAD:P",
            "O:LAD:NO_ACCESS_CONTROL",
            "O:LAD:P(A;;0x12019b;;;LA)S:(AU;FA;GA;;;WD)",
        };
        foreach (var bad in badLaPipes)
        {
            Assert.False(WindowsSecurityPrimitives.ValidateUserOnlyPipeSddl(bad, localAdminSid, singleInstance: true));
            Assert.False(WindowsSecurityPrimitives.ValidateUserOnlyPipeSddl(bad, localAdminSid, singleInstance: false));
        }

        var badLaFs = new[]
        {
            "D:P(A;;FA;;;LA)",
            "O:LAD:P(A;OICI;FA;;;LA)",
            "O:LAD:P(A;;FA;;;LA)(A;;FA;;;WD)",
            "O:LAD:P(A;;FA;;;OW)",
            "O:LAD:(A;;FA;;;LA)",
            "O:LAD:PAI(A;;FA;;;LA)",
            "O:LAD:P(D;;FA;;;LA)",
            "O:LAD:P",
            "O:LAD:NO_ACCESS_CONTROL",
            "O:LAD:P(A;;FA;;;LA)S:(AU;FA;GA;;;WD)",
        };
        foreach (var bad in badLaFs)
        {
            Assert.False(WindowsSecurityPrimitives.ValidateUserOnlyFsSddl(bad, localAdminSid));
        }

        // Verify IsValidSecurityDescriptor rejects an invalid/corrupt binary SD fail-closed.
        var invalidSdBuf = Marshal.AllocHGlobal(64);
        try
        {
            for (var i = 0; i < 64; i++)
            {
                Marshal.WriteByte(invalidSdBuf, i, 0);
            }
            Assert.False(WindowsSecurityPrimitives.ValidateSecurityDescriptorWin32(
                invalidSdBuf,
                localAdminSid,
                [WindowsSecurityPrimitives.FsFileAllAccessMask]));
            Assert.False(WindowsSecurityPrimitives.ValidateRequiredOwnerSdWin32(
                invalidSdBuf,
                localAdminSid));
        }
        finally
        {
            Marshal.FreeHGlobal(invalidSdBuf);
        }
    }
}
