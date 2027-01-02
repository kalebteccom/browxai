#nullable enable

using System;
using System.IO;
using System.Linq;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using Browxai.Platform.Windows;
using Xunit;

namespace Browxai.Core.Tests;

/// <summary>
/// Regression tests for Track B5 Windows C#/.NET concurrency and lifecycle fixes:
/// CTS use-after-dispose prevention in HostCoordinator and InstalledAppPickerDialog,
/// atomic disposal guards and UI-thread-safe sync Dispose in OperatorPipeServer and
/// DaemonSupervisor, and writer/shutdown race safety in OperatorPipeServer.
/// </summary>
public sealed class WindowsConcurrencyLifecycleTests
{
    private sealed class RejectingSyncContext : SynchronizationContext
    {
        public override void Post(SendOrPostCallback d, object? state) =>
            throw new InvalidOperationException("Sync Dispose must not post back onto the caller SynchronizationContext.");

        public override void Send(SendOrPostCallback d, object? state) =>
            throw new InvalidOperationException("Sync Dispose must not send back onto the caller SynchronizationContext.");
    }

    private static string ReadNormalizedCode(params string[] relativeParts)
    {
        var fullPath = Path.Combine(new[] { GoldenFixtures.RepoRoot }.Concat(relativeParts).ToArray());
        var normalized = File.ReadAllText(fullPath)
            .Replace("\r\n", "\n", StringComparison.Ordinal)
            .Replace('\r', '\n');
        return Regex.Replace(normalized, @"//[^\n]*|/\*[\s\S]*?\*/", string.Empty);
    }

    private static string ExtractBraceBalancedBody(string code, int methodSignatureIndex)
    {
        var openBrace = code.IndexOf('{', methodSignatureIndex);
        Assert.True(openBrace >= 0, "Expected method body opening brace.");
        var depth = 0;
        for (var i = openBrace; i < code.Length; i++)
        {
            if (code[i] == '{')
            {
                depth++;
            }
            else if (code[i] == '}')
            {
                depth--;
                if (depth == 0)
                {
                    return code.Substring(openBrace, i - openBrace + 1);
                }
            }
        }
        return code.Substring(openBrace);
    }

    [Fact]
    public void HostCoordinatorFactsResolutionReleasesCtsInsideQueuedCallback()
    {
        var code = ReadNormalizedCode("windows", "Browxai.App", "Host", "HostCoordinator.cs");

        var startIdx = code.IndexOf("private void StartResolveAppFacts(", StringComparison.Ordinal);
        var resolveIdx = code.IndexOf("private async Task ResolveFactsAndApplyAsync(", StringComparison.Ordinal);
        var releaseIdx = code.IndexOf("private void ReleaseFactsCts(", StringComparison.Ordinal);
        var cancelIdx = code.IndexOf("private void CancelActiveFactsResolution(", StringComparison.Ordinal);
        Assert.True(startIdx >= 0 && resolveIdx > startIdx && releaseIdx > resolveIdx && cancelIdx > releaseIdx);

        var startBody = ExtractBraceBalancedBody(code, startIdx);
        var resolveBody = ExtractBraceBalancedBody(code, resolveIdx);
        var releaseBody = ExtractBraceBalancedBody(code, releaseIdx);
        var cancelBody = ExtractBraceBalancedBody(code, cancelIdx);

        Assert.Contains("var token = cts.Token;", startBody, StringComparison.Ordinal);
        Assert.DoesNotContain("cts.IsCancellationRequested", resolveBody, StringComparison.Ordinal);
        Assert.Contains("token.IsCancellationRequested", resolveBody, StringComparison.Ordinal);

        var enqueueIdx = resolveBody.IndexOf("EnqueueUi(", StringComparison.Ordinal);
        var queuedIdx = resolveBody.IndexOf("queued = true;", StringComparison.Ordinal);
        Assert.True(queuedIdx >= 0 && enqueueIdx > queuedIdx);
        var callbackBody = ExtractBraceBalancedBody(resolveBody, enqueueIdx);
        var readIdx = callbackBody.IndexOf("token.IsCancellationRequested", StringComparison.Ordinal);
        var callbackReleaseIdx = callbackBody.IndexOf("ReleaseFactsCts(cts);", StringComparison.Ordinal);
        var applyIdx = callbackBody.IndexOf("ApplyPromptEffects(effects);", StringComparison.Ordinal);
        Assert.True(readIdx >= 0 && callbackReleaseIdx > readIdx && applyIdx > callbackReleaseIdx);

        var finallyBody = ExtractBraceBalancedBody(resolveBody, resolveBody.LastIndexOf("finally", StringComparison.Ordinal));
        Assert.Matches(@"if \(!queued\)\s*\{\s*ReleaseFactsCts\(cts\);\s*\}", finallyBody);
        Assert.DoesNotContain("cts.Dispose()", resolveBody, StringComparison.Ordinal);
        Assert.Contains("Interlocked.CompareExchange(ref _activeFactsCts, null, cts)", releaseBody, StringComparison.Ordinal);
        Assert.Contains("cts.Dispose()", releaseBody, StringComparison.Ordinal);

        Assert.Contains("Interlocked.Exchange(ref _activeFactsCts, null)", cancelBody, StringComparison.Ordinal);
        Assert.Contains("catch (ObjectDisposedException)", cancelBody, StringComparison.Ordinal);
        Assert.DoesNotContain(".Dispose()", cancelBody, StringComparison.Ordinal);
    }

    [Fact]
    public void InstalledAppPickerDialogAllocatesFreshCtsAndDisposesOnlyInOwningFinally()
    {
        var code = ReadNormalizedCode("windows", "Browxai.App", "Settings", "InstalledAppPickerDialog.xaml.cs");

        Assert.Contains("private CancellationTokenSource? _loadCts;", code, StringComparison.Ordinal);
        Assert.DoesNotContain("Closed += (_, _) => { try { _loadCts.Cancel(); } catch { } _loadCts.Dispose(); }", code, StringComparison.Ordinal);

        var openIdx = code.IndexOf("private async void OnDialogOpened(", StringComparison.Ordinal);
        var cancelIdx = code.IndexOf("private void CancelActiveLoad(", StringComparison.Ordinal);
        Assert.True(openIdx >= 0 && cancelIdx >= 0);

        var openBody = ExtractBraceBalancedBody(code, openIdx);
        var cancelBody = ExtractBraceBalancedBody(code, cancelIdx);

        Assert.Contains("new CancellationTokenSource()", openBody, StringComparison.Ordinal);
        Assert.Contains("var token = cts.Token;", openBody, StringComparison.Ordinal);
        Assert.Contains("if (token.IsCancellationRequested)", openBody, StringComparison.Ordinal);
        Assert.Contains("finally", openBody, StringComparison.Ordinal);
        Assert.Contains("Interlocked.CompareExchange(ref _loadCts, null, cts)", openBody, StringComparison.Ordinal);
        Assert.Contains("cts.Dispose()", openBody, StringComparison.Ordinal);

        Assert.Contains("Interlocked.Exchange(ref _loadCts, null)", cancelBody, StringComparison.Ordinal);
        Assert.Contains("catch (ObjectDisposedException)", cancelBody, StringComparison.Ordinal);
        Assert.DoesNotContain(".Dispose()", cancelBody, StringComparison.Ordinal);
    }

    [Fact]
    public void HostCoordinatorShowsTheServiceStateAtTheTimeOfTheUiUpdate()
    {
        var code = ReadNormalizedCode("windows", "Browxai.App", "Host", "HostCoordinator.cs");
        var startIdx = code.IndexOf("private async Task<DaemonStartResult> StartDaemonActionAsync()", StringComparison.Ordinal);
        Assert.True(startIdx >= 0);
        var body = ExtractBraceBalancedBody(code, startIdx);

        Assert.Contains("_daemonState = supervisor.DaemonState;", body, StringComparison.Ordinal);
        Assert.DoesNotContain("outcome.RuntimeState", body, StringComparison.Ordinal);
        Assert.Contains("DaemonStartFeedbackModel.FailureKey(outcome.Result)", body, StringComparison.Ordinal);
        Assert.Contains("return outcome.Result;", body, StringComparison.Ordinal);
    }

    [Fact]
    public void HostCoordinatorStopsTheDesktopHelperOffTheUiThread()
    {
        var code = ReadNormalizedCode("windows", "Browxai.App", "Host", "HostCoordinator.cs");
        var stopIdx = code.IndexOf("private async Task StopDesktopHelperActionAsync()", StringComparison.Ordinal);
        Assert.True(stopIdx >= 0);
        var body = ExtractBraceBalancedBody(code, stopIdx);

        Assert.Contains("Task.Run(() => supervisor.StopDesktopHelper())", body, StringComparison.Ordinal);
    }

    [Fact]
    public void WizardAndHealthTakeTheStartFailureMessageFromTheStartResult()
    {
        var wizard = ReadNormalizedCode("windows", "Browxai.App", "Wizard", "WizardWindow.xaml.cs");
        var health = ReadNormalizedCode("windows", "Browxai.App", "Settings", "Panes", "HealthPane.xaml.cs");

        Assert.Contains("DaemonStartFeedbackModel.FailureKey(result)", wizard, StringComparison.Ordinal);
        Assert.Contains("DaemonStartFeedbackModel.FailureKey(result)", health, StringComparison.Ordinal);
    }

    [Fact]
    public void OperatorPipeServerGuardsDisposalAtomicallyAndAvoidsWriterAndUiDeadlockRaces()
    {
        var code = ReadNormalizedCode("windows", "Browxai.Platform.Windows", "OperatorPipeServer.cs");

        Assert.Contains("private int _disposed;", code, StringComparison.Ordinal);
        Assert.Contains("private readonly CancellationToken _shutdownToken;", code, StringComparison.Ordinal);
        Assert.Contains("_shutdownToken = _cts.Token;", code, StringComparison.Ordinal);
        Assert.Contains("ServeAcceptLoopAsync(_shutdownToken)", code, StringComparison.Ordinal);

        var writeIdx = code.IndexOf("private async Task<bool> WriteFrameSerializedAsync(", StringComparison.Ordinal);
        var disposeAsyncIdx = code.IndexOf("public async ValueTask DisposeAsync()", StringComparison.Ordinal);
        var disposeIdx = code.IndexOf("public void Dispose()", StringComparison.Ordinal);
        Assert.True(writeIdx >= 0 && disposeAsyncIdx > writeIdx && disposeIdx > disposeAsyncIdx);

        var writeBody = ExtractBraceBalancedBody(code, writeIdx);
        var disposeAsyncBody = ExtractBraceBalancedBody(code, disposeAsyncIdx);
        var disposeBody = ExtractBraceBalancedBody(code, disposeIdx);

        Assert.Contains("catch (ObjectDisposedException)", writeBody, StringComparison.Ordinal);
        Assert.Contains("Interlocked.Exchange(ref _disposed, 1) != 0", disposeAsyncBody, StringComparison.Ordinal);
        Assert.Contains("allowDuringShutdown: true", disposeAsyncBody, StringComparison.Ordinal);
        Assert.DoesNotContain("_writeLock.Dispose()", disposeAsyncBody, StringComparison.Ordinal);
        Assert.Contains("SynchronizationContext.Current is not null", disposeBody, StringComparison.Ordinal);
        Assert.Contains("Task.Run(() => DisposeAsync().AsTask())", disposeBody, StringComparison.Ordinal);
    }

    [Fact]
    public void DaemonSupervisorGuardsDisposalAtomicallyAndOffloadsUiSyncDispose()
    {
        var code = ReadNormalizedCode("windows", "Browxai.Platform.Windows", "DaemonSupervisor.cs");

        var classStart = code.IndexOf("public sealed class DaemonSupervisor ", StringComparison.Ordinal);
        var disposeAsyncIdx = code.IndexOf("public async ValueTask DisposeAsync()", classStart, StringComparison.Ordinal);
        var disposeIdx = code.IndexOf("public void Dispose()", classStart, StringComparison.Ordinal);
        Assert.True(classStart >= 0 && disposeAsyncIdx > classStart && disposeIdx > disposeAsyncIdx);

        var supervisorHeader = code.Substring(classStart, disposeAsyncIdx - classStart);
        Assert.Contains("private int _disposed;", supervisorHeader, StringComparison.Ordinal);

        var disposeAsyncBody = ExtractBraceBalancedBody(code, disposeAsyncIdx);
        var disposeBody = ExtractBraceBalancedBody(code, disposeIdx);

        Assert.Contains("Interlocked.Exchange(ref _disposed, 1) != 0", disposeAsyncBody, StringComparison.Ordinal);
        Assert.Contains("SynchronizationContext.Current is not null", disposeBody, StringComparison.Ordinal);
        Assert.Contains("Task.Run(() => DisposeAsync().AsTask())", disposeBody, StringComparison.Ordinal);
    }

    [Fact]
    public async Task DaemonSupervisorDisposeIsIdempotentThreadSafeAndSafeWithSyncContext()
    {
        var config = new DaemonSupervisorConfig(
            NodeExecutablePath: "node",
            CliEntryScriptPath: "cli.js",
            HelperSourceBinaryPath: "helper.exe",
            HelperPin: null,
            StateDirectory: Path.GetTempPath(),
            EnableOperatorPipe: false);

        using var supervisor = new DaemonSupervisor(config, getUserSid: static () => "S-1-5-21-1-2-3-1000");
        var previousContext = SynchronizationContext.Current;
        SynchronizationContext.SetSynchronizationContext(new RejectingSyncContext());
        try
        {
            supervisor.Dispose();
            supervisor.Dispose();
        }
        finally
        {
            SynchronizationContext.SetSynchronizationContext(previousContext);
        }

        await Task.WhenAll(Enumerable.Range(0, 8).Select(_ => Task.Run(() => supervisor.Dispose())));
        await supervisor.DisposeAsync();
        await Assert.ThrowsAsync<ObjectDisposedException>(() => supervisor.StartDaemonAsync());
    }
}
