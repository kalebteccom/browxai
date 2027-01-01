#nullable enable

using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Runtime.Versioning;
using System.Text;
using System.Text.Json;
using System.Threading.Tasks;
using Browxai.Core;
using Browxai.Platform.Windows;
using Xunit;

namespace Browxai.Core.Tests;

/// <summary>Who may connect to the operator pipe on the daemon's behalf, and reconnects on it.</summary>
public sealed class OperatorRelayPeerTests
{
    private const string Token = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    private const uint DaemonPid = 100;
    private const ulong DaemonStart = 5_000;

    [Theory]
    [InlineData(true, 100u, 5_000ul, 5_001ul, null)]
    [InlineData(false, 100u, 5_000ul, 5_001ul, OperatorRelayPeerCheck.NotInJobCode)]
    [InlineData(true, 101u, 5_000ul, 5_001ul, OperatorRelayPeerCheck.ParentMismatchCode)]
    [InlineData(true, 100u, 4_999ul, 5_001ul, OperatorRelayPeerCheck.ParentStartMismatchCode)]
    [InlineData(true, 100u, 5_000ul, 4_999ul, OperatorRelayPeerCheck.ParentStartMismatchCode)]
    public void RelayNeedsTheSupervisorJobAndThePinnedDaemonAsParent(
        bool inJob,
        uint parentPid,
        ulong daemonStart,
        ulong relayStart,
        string? expected)
    {
        var facts = new RelayPeerFacts(inJob, parentPid, daemonStart, relayStart);
        Assert.Equal(expected, OperatorRelayPeerCheck.Evaluate(facts, DaemonPid, DaemonStart));
    }

    [Fact]
    public void RelayWithUnreadableFactsIsRefused()
    {
        Assert.Equal(
            OperatorRelayPeerCheck.ParentMismatchCode,
            OperatorRelayPeerCheck.Evaluate(new RelayPeerFacts(true, null, DaemonStart, DaemonStart), DaemonPid, DaemonStart));
        Assert.Equal(
            OperatorRelayPeerCheck.ParentStartMismatchCode,
            OperatorRelayPeerCheck.Evaluate(new RelayPeerFacts(true, DaemonPid, null, DaemonStart), DaemonPid, DaemonStart));
    }

    [Theory]
    [InlineData(false, false, false, false)]
    [InlineData(false, true, true, false)]
    [InlineData(false, true, false, true)]
    [InlineData(false, false, true, false)]
    [InlineData(true, true, true, true)]
    [InlineData(true, false, false, true)]
    public void FilteredPeerTokenIsAcceptedOnlyWhenOursIsFilteredToo(
        bool restrictingSids,
        bool peerRestrictions,
        bool ownRestrictions,
        bool refused)
    {
        Assert.Equal(
            refused,
            WindowsSecurityPrimitives.IsPeerRestrictionRefused(restrictingSids, peerRestrictions, ownRestrictions));
    }

    [Fact]
    public void TokenQueryThatFailsRefusesThePeer()
    {
        Assert.Equal(
            "peer-token-query-failed",
            WindowsSecurityPrimitives.RefuseWhenTokenQueryFails(() => throw new InvalidOperationException("query")));
        Assert.Equal("peer-sid-mismatch", WindowsSecurityPrimitives.RefuseWhenTokenQueryFails(() => "peer-sid-mismatch"));
        Assert.Null(WindowsSecurityPrimitives.RefuseWhenTokenQueryFails(() => null));
    }

    [WindowsOnlyFact]
    [SupportedOSPlatform("windows")]
    public async Task ChildInTheSupervisorJobConnectsForTheDaemon()
    {
        using var job = JobObjectHandle.CreateKillOnClose();
        // The closing reason comes from the refused proof, which is read only after peer and hello pass.
        var (rejected, closed) = await ConnectFromChildAsync(childJob: job, supervisorJob: job);
        Assert.Null(rejected);
        Assert.Equal(OperatorCloseReason.AuthFailed, closed);
    }

    [WindowsOnlyFact]
    [SupportedOSPlatform("windows")]
    public async Task ChildOutsideTheSupervisorJobIsRefused()
    {
        using var childJob = JobObjectHandle.CreateKillOnClose();
        using var supervisorJob = JobObjectHandle.CreateKillOnClose();
        var (rejected, _) = await ConnectFromChildAsync(childJob, supervisorJob);
        Assert.Equal(OperatorRelayPeerCheck.NotInJobCode, rejected);

        var (withoutJob, _) = await ConnectFromChildAsync(childJob, supervisorJob: null);
        Assert.Equal("peer-pid-mismatch", withoutJob);
    }

    [WindowsOnlyFact]
    [SupportedOSPlatform("windows")]
    public async Task DaemonCanReconnectAfterLeavingBeforeAndAfterReady()
    {
        await using var server = OperatorPipeServer.CreateAndListen(new OperatorPipeServerOptions(
            Token: Token,
            ExpectedDaemonPid: (uint)Environment.ProcessId));

        // Leaves straight after hello.
        await using (var early = await ConnectAsync(server))
        {
            using var reader = new StreamReader(early, Encoding.UTF8, false, 4096, leaveOpen: true);
            await SendHelloAsync(early);
            Assert.NotNull(await reader.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(3)));
        }

        // Two full sessions, each left by the client.
        for (var session = 0; session < 2; session++)
        {
            await using var client = await ConnectAsync(server);
            using var reader = new StreamReader(client, Encoding.UTF8, false, 4096, leaveOpen: true);
            var nonce = await SendHelloAsync(client);
            using var welcome = JsonDocument.Parse((await reader.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(3)))!);
            await SendAsync(client, new Dictionary<string, object?>
            {
                ["type"] = "auth",
                ["proof"] = OperatorChannelProtocol.ComputeHandshakeProof(
                    Token,
                    OperatorProofRole.Browxai,
                    nonce,
                    welcome.RootElement.GetProperty("nonce").GetString()!),
            });
            using var ready = JsonDocument.Parse((await reader.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(3)))!);
            Assert.Equal("ready", ready.RootElement.GetProperty("type").GetString());
        }
    }

    [SupportedOSPlatform("windows")]
    private static async Task<(string? Rejected, OperatorCloseReason Closed)> ConnectFromChildAsync(
        JobObjectHandle childJob,
        JobObjectHandle? supervisorJob)
    {
        using var self = Process.GetCurrentProcess();
        await using var server = OperatorPipeServer.CreateAndListen(new OperatorPipeServerOptions(
            Token: Token,
            ExpectedDaemonPid: (uint)Environment.ProcessId,
            ExpectedDaemonStartTime100ns: WindowsSecurityPrimitives.GetProcessCreationTime100ns(self.Handle),
            SupervisorJob: supervisorJob));
        string? rejected = null;
        var closed = new TaskCompletionSource<OperatorCloseReason>(TaskCreationOptions.RunContinuationsAsynchronously);
        server.PeerRejected += code => rejected = code;
        server.ConnectionClosed += reason => closed.TrySetResult(reason);

        var leaf = server.PipeName[WindowsSecurityPrimitives.PipePrefix.Length..];
        var script = $$"""
            $p = New-Object System.IO.Pipes.NamedPipeClientStream('.', '{{leaf}}', [System.IO.Pipes.PipeDirection]::InOut)
            $p.Connect(5000)
            $w = New-Object System.IO.StreamWriter($p, (New-Object System.Text.UTF8Encoding($false)))
            $r = New-Object System.IO.StreamReader($p)
            $w.Write('{"type":"hello","nonce":"{{new string('a', 32)}}","pid":{{Environment.ProcessId}}}' + "`n"); $w.Flush()
            $null = $r.ReadLine()
            $w.Write('{"type":"auth","proof":"{{new string('0', 64)}}"}' + "`n"); $w.Flush()
            $null = $r.ReadLine()
            """;
        var environment = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (DictionaryEntry entry in Environment.GetEnvironmentVariables())
        {
            environment[(string)entry.Key] = (string?)entry.Value ?? string.Empty;
        }
        using var child = DefaultDaemonProcessLauncher.Instance.LaunchProcess(
            Path.Combine(Environment.SystemDirectory, "WindowsPowerShell", "v1.0", "powershell.exe"),
            ["-NoProfile", "-NonInteractive", "-EncodedCommand", Convert.ToBase64String(Encoding.Unicode.GetBytes(script))],
            environment,
            workingDirectory: null,
            childJob);
        try
        {
            var reason = await closed.Task.WaitAsync(TimeSpan.FromSeconds(30));
            return (rejected, reason);
        }
        finally
        {
            child.Terminate();
        }
    }

    private static async Task<NamedPipeClientStream> ConnectAsync(OperatorPipeServer server)
    {
        var leaf = server.PipeName[WindowsSecurityPrimitives.PipePrefix.Length..];
        var client = new NamedPipeClientStream(".", leaf, PipeDirection.InOut, PipeOptions.Asynchronous);
        await client.ConnectAsync(3_000);
        return client;
    }

    private static async Task<string> SendHelloAsync(Stream client)
    {
        var nonce = OperatorHandshakeStateMachine.GenerateCsprngNonceHex();
        await SendAsync(client, new Dictionary<string, object?>
        {
            ["type"] = "hello",
            ["nonce"] = nonce,
            ["pid"] = Environment.ProcessId,
        });
        return nonce;
    }

    private static async Task SendAsync(Stream client, Dictionary<string, object?> frame)
    {
        await client.WriteAsync(OperatorChannelProtocol.EncodeFrame(frame)!);
        await client.FlushAsync();
    }
}
