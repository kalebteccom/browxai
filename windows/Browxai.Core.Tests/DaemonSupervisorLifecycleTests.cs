#nullable enable

using System;
using System.Collections.Generic;
using System.IO;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using Browxai.Core;
using Browxai.Platform.Windows;
using Xunit;

namespace Browxai.Core.Tests;

/// <summary>Start, stop and early-exit ordering of <see cref="DaemonSupervisor"/> with a fake process.</summary>
public sealed class DaemonSupervisorLifecycleTests
{
    private const string SampleSid = "S-1-5-21-1111111111-2222222222-3333333333-1001";
    private const string MissingSealJson =
        """{"version":1,"command":"seal-read","status":"missing","verifiedPermaban":[],"unverifiedPermaban":[]}""";

    private sealed class FakeProcess : ISupervisedProcess
    {
        public int Pid => 4321;
        public ulong? CreationTime100ns => 133_000_000_000_000_000UL;
        public bool HasExited { get; private set; }
        public int? ExitCode { get; private set; }
        public event Action<int>? Exited;

        public void Exit(int code)
        {
            HasExited = true;
            ExitCode = code;
            Exited?.Invoke(code);
        }

        public void Terminate()
        {
            if (!HasExited)
            {
                Exit(1);
            }
        }

        public void Dispose() { }
    }

    private sealed class FakeLauncher : IDaemonProcessLauncher
    {
        public List<FakeProcess> Launched { get; } = [];
        public Dictionary<string, string> LastEnvironment { get; private set; } = [];

        public ISupervisedProcess LaunchProcess(
            string executablePath,
            IReadOnlyList<string> arguments,
            IReadOnlyDictionary<string, string> environment,
            string? workingDirectory,
            JobObjectHandle? jobObject)
        {
            LastEnvironment = new Dictionary<string, string>(environment, StringComparer.Ordinal);
            var process = new FakeProcess();
            Launched.Add(process);
            return process;
        }
    }

    private sealed class GatedSealRunner(Task gate) : IHelperSealProcessRunner
    {
        public TaskCompletionSource FirstCall { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public async Task<HelperCommandExecutionResult> RunFixedCommandAsync(
            string stagedHelperPath,
            string fixedSubcommand,
            string stdinJson,
            IReadOnlyDictionary<string, string> scrubbedEnv,
            TimeSpan timeout,
            CancellationToken ct = default)
        {
            FirstCall.TrySetResult();
            await gate.WaitAsync(ct);
            return new HelperCommandExecutionResult(0, MissingSealJson, string.Empty);
        }
    }

    private sealed class SamePathResolver : IWindowsPathResolver
    {
        public PathResolutionResult ResolveFinalCanonicalPath(string rawPath) =>
            PathResolutionResult.Success(rawPath, traversedReparsePoint: false);

        public PathResolutionResult ResolveStrictNoReparsePath(string rawPath, int ancestorCheckDepth = 32) =>
            PathResolutionResult.Success(rawPath, traversedReparsePoint: false);
    }

    private static async Task WithSupervisorAsync(
        IHelperSealProcessRunner sealRunner,
        Func<DaemonSupervisor, FakeLauncher, Task> body,
        Action<FakeLauncher>? onEffectiveWrite = null,
        Dictionary<string, string>? inherited = null)
    {
        var root = Path.Combine(GoldenFixtures.GetCanonicalTempPath(), $"browxai-lifecycle-{Guid.NewGuid():N}");
        Directory.CreateDirectory(root);
        try
        {
            var helper = Path.Combine(root, HelperBinaryVerifier.HelperExecutableFileName);
            var helperBytes = Encoding.UTF8.GetBytes("helper");
            File.WriteAllBytes(helper, helperBytes);
            var launcher = new FakeLauncher();
            await using var supervisor = new DaemonSupervisor(
                new DaemonSupervisorConfig(
                    NodeExecutablePath: "node",
                    CliEntryScriptPath: "cli.js",
                    HelperSourceBinaryPath: helper,
                    HelperPin: new HelperBinaryPin(HelperBinaryVerifier.ComputeSha256Hex(helperBytes), helperBytes.Length),
                    StateDirectory: root,
                    InheritedEnvironment: inherited ?? [],
                    EnableOperatorPipe: false),
                launcher: launcher,
                sealRunnerOverride: sealRunner,
                pathResolver: new SamePathResolver(),
                getUserSid: () => SampleSid,
                writePrivateFile: (_, _, _) => onEffectiveWrite?.Invoke(launcher),
                readSettingsFile: (_, _) => (DaemonSettingsState.Absent, null));
            await body(supervisor, launcher);
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }

    [Fact]
    public async Task ConcurrentStartsLaunchOneDaemon()
    {
        var gate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var runner = new GatedSealRunner(gate.Task);
        await WithSupervisorAsync(runner, async (supervisor, launcher) =>
        {
            var first = supervisor.StartDaemonAsync();
            await runner.FirstCall.Task.WaitAsync(TimeSpan.FromSeconds(5));
            var second = supervisor.StartDaemonAsync();
            gate.SetResult();

            Assert.True((await first).Ok);
            Assert.True((await second).Ok);
            Assert.Single(launcher.Launched);
            Assert.Equal(DaemonRuntimeStatus.Running, supervisor.DaemonState.Status);
        });
    }

    [Fact]
    public async Task StopCancelsAStartInProgressAndALaterStartStillWorks()
    {
        var gate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var runner = new GatedSealRunner(gate.Task);
        await WithSupervisorAsync(runner, async (supervisor, launcher) =>
        {
            var start = supervisor.StartDaemonAsync();
            await runner.FirstCall.Task.WaitAsync(TimeSpan.FromSeconds(5));
            // The helper never answers here, so the stop returns only because it cancels the start.
            await supervisor.StopDaemonAsync().WaitAsync(TimeSpan.FromSeconds(5));

            var outcome = await start.WaitAsync(TimeSpan.FromSeconds(5));
            Assert.False(outcome.Ok);
            Assert.Equal(DaemonSupervisor.StartCancelledCode, outcome.ErrorCode);
            Assert.Empty(launcher.Launched);
            Assert.Equal(DaemonRuntimeStatus.Stopped, supervisor.DaemonState.Status);

            gate.SetResult();
            Assert.True((await supervisor.StartDaemonAsync()).Ok);
            Assert.Single(launcher.Launched);
        });
    }

    [Fact]
    public async Task DisposeCancelsAStartInProgress()
    {
        var runner = new GatedSealRunner(new TaskCompletionSource().Task);
        await WithSupervisorAsync(runner, async (supervisor, launcher) =>
        {
            var start = supervisor.StartDaemonAsync();
            await runner.FirstCall.Task.WaitAsync(TimeSpan.FromSeconds(5));
            await supervisor.DisposeAsync().AsTask().WaitAsync(TimeSpan.FromSeconds(5));

            await Assert.ThrowsAnyAsync<OperationCanceledException>(() => start);
            Assert.Empty(launcher.Launched);
        });
    }

    [Fact]
    public async Task DaemonThatExitsDuringStartIsReportedAsAnError()
    {
        await WithSupervisorAsync(
            new GatedSealRunner(Task.CompletedTask),
            async (supervisor, _) =>
            {
                var outcome = await supervisor.StartDaemonAsync();

                Assert.False(outcome.Ok);
                Assert.Equal("daemon-exited-3", outcome.ErrorCode);
                Assert.Equal(DaemonRuntimeStatus.Error, outcome.RuntimeState.Status);
                Assert.Equal(DaemonRuntimeStatus.Error, supervisor.DaemonState.Status);
            },
            onEffectiveWrite: launcher => launcher.Launched[^1].Exit(3));
    }

    [Fact]
    public async Task BrowxEnvironmentNamesMatchInAnyCase()
    {
        var inherited = new Dictionary<string, string>(StringComparer.Ordinal)
        {
            ["browx_config_readonly"] = "1",
            ["Browx_Desktop_Permaban"] = @"path:C:\Blocked\app.exe",
        };
        await WithSupervisorAsync(
            new GatedSealRunner(Task.CompletedTask),
            async (supervisor, launcher) =>
            {
                Assert.True(supervisor.IsConfigReadOnly);
                Assert.True((await supervisor.StartDaemonAsync()).Ok);
                Assert.Equal("1", launcher.LastEnvironment["BROWX_CONFIG_READONLY"]);
                Assert.Contains(@"C:\Blocked\app.exe", launcher.LastEnvironment["BROWX_DESKTOP_PERMABAN"], StringComparison.OrdinalIgnoreCase);
                Assert.False(launcher.LastEnvironment.ContainsKey("browx_config_readonly"));
            },
            inherited: inherited);
    }

    [Fact]
    public async Task StoppingWithNoAttachedHelperReportsNothingStopped()
    {
        await WithSupervisorAsync(new GatedSealRunner(Task.CompletedTask), (supervisor, _) =>
        {
            var outcome = supervisor.StopDesktopHelper();
            Assert.False(outcome.Stopped);
            Assert.Equal(DaemonSupervisor.DesktopHelperNotAttachedCode, outcome.ReasonCode);
            return Task.CompletedTask;
        });
    }

    [Fact]
    public async Task HelperThatCannotStartGivesAFailedResult()
    {
        var missing = Path.Combine(GoldenFixtures.GetCanonicalTempPath(), $"browxai-absent-{Guid.NewGuid():N}.exe");
        var result = await DefaultHelperSealProcessRunner.Instance.RunFixedCommandAsync(
            missing,
            "seal-read",
            "{\"version\":1}",
            new Dictionary<string, string>(),
            TimeSpan.FromSeconds(5));

        Assert.Equal(-1, result.ExitCode);
        Assert.False(result.TimedOut);
        Assert.Equal(string.Empty, result.Stdout);
    }
}
