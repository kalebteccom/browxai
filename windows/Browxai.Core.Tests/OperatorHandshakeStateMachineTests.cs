#nullable enable

using System;
using System.Collections.Generic;
using System.Linq;
using System.Text;
using System.Text.Json;
using Browxai.Core;
using Xunit;

namespace Browxai.Core.Tests;

public sealed class OperatorHandshakeStateMachineTests
{
    private const string TestToken = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    [Fact]
    public void CsprngNonceAndTokenGeneratorsEmitValidUniqueLowerHex()
    {
        var n1 = OperatorHandshakeStateMachine.GenerateCsprngNonceHex();
        var n2 = OperatorHandshakeStateMachine.GenerateCsprngNonceHex();
        var t1 = OperatorHandshakeStateMachine.GenerateCsprngTokenHex();
        var t2 = OperatorHandshakeStateMachine.GenerateCsprngTokenHex();

        Assert.Equal(32, n1.Length);
        Assert.True(OperatorChannelProtocol.IsValidNonce(n1));
        Assert.NotEqual(n1, n2);

        Assert.Equal(64, t1.Length);
        Assert.NotEqual(t1, t2);
        Assert.NotNull(OperatorChannelProtocol.DecodeLowerHex(t1));
    }

    [Fact]
    public void MutualHandshakeVerifyBeforeReplySucceedsAndEntersReady()
    {
        using var machine = new OperatorHandshakeStateMachine(TestToken);
        const string serverNonce = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        const string clientNonce = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

        var connectEffects = machine.Connect(nowMs: 1_000, peerPid: 4242, expectedDaemonPid: 4242, serverNonceOverride: serverNonce);
        Assert.Single(connectEffects);
        Assert.Equal(OperatorServerEventKind.Connected, connectEffects[0].Event?.Kind);
        Assert.Equal(OperatorHandshakePhase.AwaitingHello, machine.Phase);

        var helloBytes = OperatorChannelProtocol.EncodeFrame(new Dictionary<string, object?>
        {
            ["type"] = "hello",
            ["nonce"] = clientNonce,
            ["browxai"] = "0.29.1",
            ["pid"] = 4242,
        })!;

        var welcomeEffects = machine.Received(helloBytes, nowMs: 1_100);
        Assert.Single(welcomeEffects);
        Assert.Equal(OperatorServerEffectKind.Send, welcomeEffects[0].Kind);
        Assert.Equal(OperatorHandshakePhase.AwaitingAuth, machine.Phase);
        Assert.False(machine.IsReady);

        using var welcomeDoc = JsonDocument.Parse(welcomeEffects[0].FrameBytes!.AsMemory(0, welcomeEffects[0].FrameBytes!.Length - 1));
        Assert.Equal("welcome", welcomeDoc.RootElement.GetProperty("type").GetString());
        Assert.Equal(serverNonce, welcomeDoc.RootElement.GetProperty("nonce").GetString());
        var expectedServerProof = OperatorChannelProtocol.ComputeHandshakeProof(TestToken, OperatorProofRole.Daemon, clientNonce, serverNonce);
        Assert.Equal(expectedServerProof, welcomeDoc.RootElement.GetProperty("proof").GetString());

        var clientProof = OperatorChannelProtocol.ComputeHandshakeProof(TestToken, OperatorProofRole.Browxai, clientNonce, serverNonce);
        var authBytes = OperatorChannelProtocol.EncodeFrame(new Dictionary<string, object?>
        {
            ["type"] = "auth",
            ["proof"] = clientProof,
        })!;

        var readyEffects = machine.Received(authBytes, nowMs: 1_200);
        Assert.Equal(2, readyEffects.Count);
        Assert.Equal(OperatorServerEffectKind.Send, readyEffects[0].Kind);
        Assert.Equal(OperatorServerEventKind.Ready, readyEffects[1].Event?.Kind);
        Assert.True(machine.IsReady);

        using var readyDoc = JsonDocument.Parse(readyEffects[0].FrameBytes!.AsMemory(0, readyEffects[0].FrameBytes!.Length - 1));
        Assert.Equal("ready", readyDoc.RootElement.GetProperty("type").GetString());
        Assert.Contains(
            OperatorChannelProtocol.DesktopPromptV2Feature,
            readyDoc.RootElement.GetProperty("features").EnumerateArray().Select(e => e.GetString()));
    }

    [Fact]
    public void RejectsBadAuthProofAndRoleReflectionBeforeEmittingReady()
    {
        const string serverNonce = "11111111111111111111111111111111";
        const string clientNonce = "22222222222222222222222222222222";
        var serverOwnProof = OperatorChannelProtocol.ComputeHandshakeProof(TestToken, OperatorProofRole.Daemon, clientNonce, serverNonce);

        foreach (var badProof in new[]
        {
            serverOwnProof, // role-reflection attack: replaying server proof as client proof!
            new string('0', 64),
            serverOwnProof.ToUpperInvariant(),
            "short",
        })
        {
            using var machine = new OperatorHandshakeStateMachine(TestToken);
            machine.Connect(nowMs: 100, peerPid: 10, expectedDaemonPid: 10, serverNonceOverride: serverNonce);
            var hello = OperatorChannelProtocol.EncodeFrame(new Dictionary<string, object?>
            {
                ["type"] = "hello",
                ["nonce"] = clientNonce,
                ["pid"] = 10,
            })!;
            machine.Received(hello, nowMs: 110);

            var auth = OperatorChannelProtocol.EncodeFrame(new Dictionary<string, object?>
            {
                ["type"] = "auth",
                ["proof"] = badProof,
            })!;
            var effects = machine.Received(auth, nowMs: 120);

            Assert.False(machine.IsReady);
            Assert.False(machine.HasConnection);
            Assert.DoesNotContain(effects, e => e.Kind == OperatorServerEffectKind.Send);
            Assert.Contains(effects, e => e.Event?.Kind == OperatorServerEventKind.Closed && e.Event.CloseReason == OperatorCloseReason.AuthFailed);
            Assert.Contains(effects, e => e.Kind == OperatorServerEffectKind.Close);
        }
    }

    [Fact]
    public void RejectsUnauthenticatedRequestBeforeHelloOrBeforeAuth()
    {
        var reqFrame = OperatorChannelProtocol.EncodeFrame(new Dictionary<string, object?>
        {
            ["type"] = "request",
            ["id"] = "req_early",
            ["kind"] = "approval",
            ["session"] = "s1",
            ["scope"] = "native_desktop_app",
            ["tool"] = "desktop_open",
            ["summary"] = "open",
            ["answers"] = new[] { "approve", "deny" },
            ["createdAt"] = 1_000,
            ["expiresAt"] = 10_000,
        })!;

        // 1. Before hello
        using (var m1 = new OperatorHandshakeStateMachine(TestToken))
        {
            m1.Connect(1_000, peerPid: 77, expectedDaemonPid: 77);
            var effects = m1.Received(reqFrame, 1_050);
            Assert.False(m1.HasConnection);
            Assert.DoesNotContain(effects, e => e.Kind == OperatorServerEffectKind.Present);
            Assert.Contains(effects, e => e.Event?.CloseReason == OperatorCloseReason.HandshakeOutOfOrder);
            Assert.Contains(effects, e => e.Kind == OperatorServerEffectKind.Close);
        }

        // 2. Pipelined hello + unauthenticated request in same chunk
        using (var m2 = new OperatorHandshakeStateMachine(TestToken))
        {
            m2.Connect(1_000, peerPid: 77, expectedDaemonPid: 77);
            var hello = OperatorChannelProtocol.EncodeFrame(new Dictionary<string, object?>
            {
                ["type"] = "hello",
                ["nonce"] = "cccccccccccccccccccccccccccccccc",
                ["pid"] = 77,
            })!;
            var combined = hello.Concat(reqFrame).ToArray();
            var effects = m2.Received(combined, 1_050);
            Assert.False(m2.HasConnection);
            Assert.DoesNotContain(effects, e => e.Kind == OperatorServerEffectKind.Present);
            Assert.Contains(effects, e => e.Event?.CloseReason == OperatorCloseReason.HandshakeOutOfOrder);
            Assert.Contains(effects, e => e.Kind == OperatorServerEffectKind.Close);
        }
    }

    [Fact]
    public void EnforcesExpectedDaemonPidAndClaimedHelloPidMatch()
    {
        using var m1 = new OperatorHandshakeStateMachine(TestToken);
        var mismatchAtConnect = m1.Connect(1_000, peerPid: 999, expectedDaemonPid: 4242);
        Assert.False(m1.HasConnection);
        Assert.Contains(mismatchAtConnect, e => e.Event?.CloseReason == OperatorCloseReason.PidMismatch);
        Assert.Contains(mismatchAtConnect, e => e.Kind == OperatorServerEffectKind.Close);

        using var m2 = new OperatorHandshakeStateMachine(TestToken);
        m2.Connect(1_000, peerPid: 4242, expectedDaemonPid: 4242);
        var spoofedHello = OperatorChannelProtocol.EncodeFrame(new Dictionary<string, object?>
        {
            ["type"] = "hello",
            ["nonce"] = "dddddddddddddddddddddddddddddddd",
            ["pid"] = 1234,
        })!;
        var effects = m2.Received(spoofedHello, 1_050);
        Assert.False(m2.HasConnection);
        Assert.Contains(effects, e => e.Event?.CloseReason == OperatorCloseReason.PidMismatch);
        Assert.Contains(effects, e => e.Kind == OperatorServerEffectKind.Close);
    }

    [Fact]
    public void RejectsReplayedClientNonceAndReflectedServerNonce()
    {
        using var machine = new OperatorHandshakeStateMachine(TestToken);
        const string serverNonce = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        const string clientNonce = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";

        // Reflection: client sends server's own nonce
        machine.Connect(1_000, peerPid: 50, expectedDaemonPid: 50, serverNonceOverride: serverNonce);
        var reflected = OperatorChannelProtocol.EncodeFrame(new Dictionary<string, object?>
        {
            ["type"] = "hello",
            ["nonce"] = serverNonce,
            ["pid"] = 50,
        })!;
        var eff1 = machine.Received(reflected, 1_010);
        Assert.Contains(eff1, e => e.Event?.CloseReason == OperatorCloseReason.ReplayDetected);

        // First legitimate use of clientNonce
        machine.Connect(2_000, peerPid: 50, expectedDaemonPid: 50, serverNonceOverride: serverNonce);
        var hello = OperatorChannelProtocol.EncodeFrame(new Dictionary<string, object?>
        {
            ["type"] = "hello",
            ["nonce"] = clientNonce,
            ["pid"] = 50,
        })!;
        Assert.Single(machine.Received(hello, 2_010));
        machine.Disconnected();

        // Replay of clientNonce on second connection fails closed
        machine.Connect(3_000, peerPid: 50, expectedDaemonPid: 50, serverNonceOverride: "ffffffffffffffffffffffffffffffff");
        var eff2 = machine.Received(hello, 3_010);
        Assert.False(machine.HasConnection);
        Assert.Contains(eff2, e => e.Event?.CloseReason == OperatorCloseReason.ReplayDetected);
        Assert.Contains(eff2, e => e.Kind == OperatorServerEffectKind.Close);
    }

    [Fact]
    public void ClosesOnOversizedFrameMalformedJsonWrongVersionAndHandshakeTimeout()
    {
        // Oversized (> 64 KiB)
        using (var m = new OperatorHandshakeStateMachine(TestToken))
        {
            m.Connect(1_000, peerPid: 1);
            var huge = new byte[OperatorChannelProtocol.MaxFrameBytes + 16];
            Array.Fill(huge, (byte)'a');
            var eff = m.Received(huge, 1_010);
            Assert.False(m.HasConnection);
            Assert.Contains(eff, e => e.Event?.CloseReason == OperatorCloseReason.OversizedFrame);
        }

        // Wrong version
        using (var m = new OperatorHandshakeStateMachine(TestToken))
        {
            m.Connect(1_000, peerPid: 1);
            var badVer = Encoding.UTF8.GetBytes("{\"v\":2,\"type\":\"hello\",\"nonce\":\"1234567890abcdef\"}\n");
            var eff = m.Received(badVer, 1_010);
            Assert.Contains(eff, e => e.Event?.CloseReason == OperatorCloseReason.WrongVersion);
        }

        // Handshake timeout (5,000 ms monotonic)
        using (var m = new OperatorHandshakeStateMachine(TestToken))
        {
            m.Connect(1_000, peerPid: 1);
            Assert.Empty(m.Tick(5_999));
            var eff = m.Tick(6_000);
            Assert.False(m.HasConnection);
            Assert.Contains(eff, e => e.Event?.CloseReason == OperatorCloseReason.HandshakeTimeout);
            Assert.Contains(eff, e => e.Kind == OperatorServerEffectKind.Close);
        }
    }

    private static OperatorHandshakeStateMachine CreateReadyMachine()
    {
        const string serverNonce = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        const string clientNonce = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
        var machine = new OperatorHandshakeStateMachine(TestToken);
        machine.Connect(nowMs: 1_000, peerPid: 4242, expectedDaemonPid: 4242, serverNonceOverride: serverNonce);
        machine.Received(
            OperatorChannelProtocol.EncodeFrame(new Dictionary<string, object?> { ["type"] = "hello", ["nonce"] = clientNonce })!,
            nowMs: 1_100);
        machine.Received(
            OperatorChannelProtocol.EncodeFrame(new Dictionary<string, object?>
            {
                ["type"] = "auth",
                ["proof"] = OperatorChannelProtocol.ComputeHandshakeProof(TestToken, OperatorProofRole.Browxai, clientNonce, serverNonce),
            })!,
            nowMs: 1_200);
        Assert.True(machine.IsReady);
        return machine;
    }

    private static byte[] RequestLine(string id, string kind, string promptJson = "\"sign in\"")
    {
        var body = kind == "approval"
            ? "\"kind\":\"approval\",\"scope\":\"byob_action\",\"tool\":\"click\",\"summary\":\"click\",\"answers\":[\"approve\",\"deny\"]"
            : $"\"kind\":\"human\",\"humanKind\":\"{kind}\",\"prompt\":{promptJson},\"choices\":[\"a\",\"b\"],\"answers\":[\"done\",\"abort\"]";
        return Encoding.UTF8.GetBytes(
            $"{{\"v\":1,\"type\":\"request\",\"id\":\"{id}\",\"session\":\"s\",\"createdAt\":0,\"expiresAt\":60000,{body}}}\n");
    }

    [Theory]
    [InlineData("{\"a\":\"\\ud83d\"}")]
    [InlineData("{\"a\":[\"x\",\"\\ude00y\"]}")]
    [InlineData("{\"\\ud83d\":1}")]
    public void StrictJsonRefusesStringsWithoutAWellFormedUtf16Form(string json) =>
        Assert.Null(StrictJson.ParseStrict(json));

    [Fact]
    public void StrictJsonKeepsEscapedSurrogatePairs()
    {
        using var doc = StrictJson.ParseStrict("{\"a\":\"\\ud83d\\ude00\"}");
        Assert.NotNull(doc);
        Assert.Equal("\U0001F600", doc.RootElement.GetProperty("a").GetString());
    }

    [Fact]
    public void RequestWithALoneSurrogateIsSkippedAndTheNextRequestStillShows()
    {
        using var machine = CreateReadyMachine();

        Assert.Empty(machine.Received(RequestLine("req_1", "acknowledge", "\"hi \\ud83d\""), nowMs: 2_000));
        Assert.True(machine.IsReady);

        var effects = machine.Received(RequestLine("req_2", "acknowledge"), nowMs: 2_100);
        var present = Assert.Single(effects);
        Assert.Equal(OperatorServerEffectKind.Present, present.Kind);
        Assert.Equal("req_2", present.Request?.Id);
    }

    [Fact]
    public void ResolvedGoldenMatchesDismissCauseAndNotice()
    {
        using var golden = GoldenFixtures.Load("operator-channel", "resolved.json");
        foreach (var testCase in golden.RootElement.GetProperty("cases").EnumerateArray())
        {
            var name = testCase.GetProperty("name").GetString();
            var kindText = testCase.GetProperty("kind").GetString()!;
            var outcome = testCase.GetProperty("outcome").GetString();
            var expectedCause = testCase.GetProperty("cause").GetString() switch
            {
                "detected" => OperatorAbandonCause.Detected,
                "cancelled" => OperatorAbandonCause.Cancelled,
                "daemon-timeout" => OperatorAbandonCause.DaemonTimeout,
                var other => throw new InvalidOperationException($"Unmapped cause '{other}' in '{name}'."),
            };
            Assert.True(OperatorChannelProtocol.TryParsePromptKind(kindText, out var kind), name);

            using var machine = CreateReadyMachine();
            machine.Received(RequestLine("req_1", kindText), nowMs: 2_000);
            Assert.Equal("req_1", machine.ActiveRequestId);

            var resolved = new Dictionary<string, object?> { ["type"] = "resolved", ["id"] = "req_1", ["by"] = "browxai" };
            if (outcome is not null) resolved["outcome"] = outcome;
            var effects = machine.Received(OperatorChannelProtocol.EncodeFrame(resolved)!, nowMs: 2_100);

            var dismiss = Assert.Single(effects);
            Assert.Equal(OperatorServerEffectKind.Dismiss, dismiss.Kind);
            Assert.Equal((name, (OperatorAbandonCause?)expectedCause), (name, dismiss.AbandonCause));
            Assert.Equal(
                AppStrings.EnglishFallback.Text(testCase.GetProperty("noticeKey").GetString()!),
                OperatorPromptModel.AbandonNotice(kind, expectedCause));
        }
    }
}
