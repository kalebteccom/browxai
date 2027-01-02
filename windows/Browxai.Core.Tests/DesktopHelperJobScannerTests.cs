#nullable enable

using System;
using System.Collections;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Runtime.Versioning;
using System.Text;
using System.Threading.Tasks;
using Browxai.Core;
using Browxai.Platform.Windows;
using Xunit;

namespace Browxai.Core.Tests;

/// <summary>Which processes in the supervisor's job count as desktop helpers.</summary>
public sealed class DesktopHelperJobScannerTests
{
    private const uint DaemonPid = 100;
    private const ulong DaemonStart = 5_000;
    private const string Pipe = @"\\.\pipe\browxai-desktop-0123";
    private const string HelperPath = @"C:\Users\Ana Ruiz\Temp\browxai-helper-run-x\browxai-desktop-helper.exe";

    private static HelperJobMatch? Classify(
        string arguments,
        string? imagePath = HelperPath,
        bool inJob = true,
        uint parentPid = DaemonPid,
        ulong start = DaemonStart + 1) =>
        DesktopHelperJobScanner.Classify(
            new HelperProcessFacts(
                imagePath,
                new RelayPeerFacts(inJob, parentPid, DaemonStart, start),
                $"\"{HelperPath}\" {arguments}"),
            DaemonPid,
            DaemonStart);

    [Fact]
    public void HelperAndRelayAreToldApartByTheirArguments()
    {
        Assert.Equal(new HelperJobMatch(DesktopHelperJobRole.DesktopHelper, Pipe), Classify($"--socket {Pipe}"));
        Assert.Equal(new HelperJobMatch(DesktopHelperJobRole.PipeRelay, Pipe), Classify($"pipe-connect --pipe {Pipe}"));
        Assert.Equal(
            new HelperJobMatch(DesktopHelperJobRole.PipeRelay, Pipe),
            Classify($"pipe-connect --pipe {Pipe} --expected-pid 42"));
    }

    [Theory]
    [InlineData("")]
    [InlineData("--socket")]
    [InlineData("--socket \"\"")]
    [InlineData("seal-read")]
    [InlineData("pipe-connect")]
    [InlineData("pipe-read-endpoint --path --socket")]
    [InlineData("pipe-listen --pipe x --daemon-pid 1")]
    [InlineData("--version --socket x")]
    public void OtherArgumentsAreIgnored(string arguments) => Assert.Null(Classify(arguments));

    [Fact]
    public void HelperNeedsTheImageTheJobAndTheDaemonAsParent()
    {
        var arguments = $"--socket {Pipe}";
        Assert.NotNull(Classify(arguments, imagePath: @"C:\x\BROWXAI-Desktop-Helper.EXE"));
        Assert.Null(Classify(arguments, imagePath: @"C:\x\node.exe"));
        Assert.Null(Classify(arguments, imagePath: @"C:\x\not-browxai-desktop-helper.exe"));
        Assert.Null(Classify(arguments, imagePath: null));
        Assert.Null(Classify(arguments, inJob: false));
        Assert.Null(Classify(arguments, parentPid: DaemonPid + 1));
        Assert.Null(Classify(arguments, start: DaemonStart - 1));
    }

    [Fact]
    public void UnreadableCommandLineIsIgnored()
    {
        var peer = new RelayPeerFacts(true, DaemonPid, DaemonStart, DaemonStart + 1);
        Assert.Null(DesktopHelperJobScanner.Classify(new HelperProcessFacts(HelperPath, peer, null), DaemonPid, DaemonStart));
    }

    [Fact]
    public void ArgumentsSplitTheWayTheLauncherQuotesThem()
    {
        string[] arguments = ["--socket", Pipe, "two words", @"ends with slash\", "say \"hi\"", string.Empty];
        var commandLine = DefaultDaemonProcessLauncher.BuildWindowsCommandLine(HelperPath, arguments);
        Assert.Equal(arguments, DesktopHelperJobScanner.SplitArguments(commandLine));
        Assert.Empty(DesktopHelperJobScanner.SplitArguments(null));
        Assert.Empty(DesktopHelperJobScanner.SplitArguments(HelperPath.Replace(" ", string.Empty, StringComparison.Ordinal)));
    }

    [Fact]
    public void DoctorDoesNotWarnOnWindowsWhenNoHelperRuns()
    {
        var facts = new DoctorFacts
        {
            Platform = DoctorFindingPlatform.Windows,
            CapabilitiesEffective = ["native-desktop"],
            HelperRunning = false,
        };
        Assert.DoesNotContain(
            DoctorFindingsModel.FindingsFrom(facts, DoctorFindingSurface.App),
            f => f.Code == "helper.not-running");
    }

    [WindowsOnlyFact]
    [SupportedOSPlatform("windows")]
    public async Task LiveScanFindsTheHelpersAndTheRelayOfTheDaemon()
    {
        var root = Path.Combine(GoldenFixtures.GetCanonicalTempPath(), $"browxai-helper-scan-{Guid.NewGuid():N}");
        Directory.CreateDirectory(root);
        var job = JobObjectHandle.CreateKillOnClose();
        List<IDesktopHelperJobProcess> found = [];
        ISupervisedProcess? daemon = null;
        try
        {
            // The command interpreter ignores these arguments and waits on its open standard input.
            var helper = Path.Combine(root, HelperBinaryVerifier.HelperExecutableFileName);
            File.Copy(Path.Combine(Environment.SystemDirectory, "cmd.exe"), helper);
            var script = $$"""
                $started = foreach ($arguments in @('--socket {{Pipe}}', '--socket {{Pipe}}4', 'pipe-connect --pipe {{Pipe}}', 'pipe-read-endpoint')) {
                    $info = New-Object System.Diagnostics.ProcessStartInfo
                    $info.FileName = '{{helper.Replace("'", "''", StringComparison.Ordinal)}}'
                    $info.Arguments = $arguments
                    $info.UseShellExecute = $false
                    $info.RedirectStandardInput = $true
                    $info.CreateNoWindow = $true
                    [System.Diagnostics.Process]::Start($info)
                }
                Start-Sleep -Seconds 120
                """;
            var environment = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            foreach (DictionaryEntry entry in Environment.GetEnvironmentVariables())
            {
                environment[(string)entry.Key] = (string?)entry.Value ?? string.Empty;
            }
            daemon = DefaultDaemonProcessLauncher.Instance.LaunchProcess(
                Path.Combine(Environment.SystemDirectory, "WindowsPowerShell", "v1.0", "powershell.exe"),
                ["-NoProfile", "-NonInteractive", "-EncodedCommand", Convert.ToBase64String(Encoding.Unicode.GetBytes(script))],
                environment,
                workingDirectory: null,
                job);

            // Processes already found are held by PID, so each pass returns only new ones.
            var deadline = Environment.TickCount64 + 30_000;
            while (found.Count < 3 && Environment.TickCount64 < deadline)
            {
                found.AddRange(Scan(job, daemon, found));
                await Task.Delay(100);
            }

            string[] expected = [$"DesktopHelper {Pipe}", $"DesktopHelper {Pipe}4", $"PipeRelay {Pipe}"];
            Assert.Equal(expected, found.Select(p => $"{p.Role} {p.PipeName}").Order(StringComparer.Ordinal));
            Assert.Empty(Scan(job, daemon, found));

            using var otherJob = JobObjectHandle.CreateKillOnClose();
            Assert.Empty(Scan(otherJob, daemon, []));

            Assert.All(found, p => Assert.False(p.HasExited));
            found[0].Terminate();
            while (!found[0].HasExited && Environment.TickCount64 < deadline)
            {
                await Task.Delay(25);
            }
            Assert.True(found[0].HasExited);
            Assert.False(found[1].HasExited);
        }
        finally
        {
            foreach (var process in found)
            {
                process.Dispose();
            }
            daemon?.Dispose();
            job.TerminateAll();
            job.Dispose();
            await DeleteWhenUnlockedAsync(root);
        }
    }

    private static IReadOnlyList<IDesktopHelperJobProcess> Scan(
        JobObjectHandle job,
        ISupervisedProcess daemon,
        IEnumerable<IDesktopHelperJobProcess> held) =>
        DesktopHelperJobScanner.Instance.Scan(job, daemon.Pid, daemon.CreationTime100ns, held.Select(p => p.Pid).ToHashSet());

    /// <summary>An ended process can keep its executable locked for a moment.</summary>
    private static async Task DeleteWhenUnlockedAsync(string directory)
    {
        for (var attempt = 0; attempt < 50; attempt++)
        {
            try
            {
                Directory.Delete(directory, recursive: true);
                return;
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                await Task.Delay(100);
            }
        }
    }
}
