#nullable enable

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Threading;
using System.Threading.Tasks;
using Browxai.App.Prompts;
using Browxai.App.Tray;
using Browxai.Core;
using Browxai.Platform.Windows;
using Microsoft.UI.Dispatching;

namespace Browxai.App.Host;

/// <summary>
/// Central W2d host coordinator wiring <see cref="SingleInstanceGuard"/>,
/// <see cref="DaemonSupervisor"/>, <see cref="OperatorPipeServer"/>,
/// <see cref="OperatorPromptFlow"/>, <see cref="WindowsOwnerAuthenticator"/>,
/// <see cref="StartupRegistration"/>, <see cref="PassiveToastAdapter"/>,
/// <see cref="TrayIconHost"/>, <see cref="TrayFlyoutWindow"/>, and modal prompt windows.
///
/// Every UI string parameter flows through <see cref="HostStringRenderer"/> (zero direct
/// <see cref="AppStrings.Render"/> calls).
/// </summary>
public sealed class HostCoordinator : IAsyncDisposable, IDisposable
{
    private readonly DispatcherQueue _dispatcher;
    private readonly AppStrings _strings;
    private readonly StartupRegistrationMode _packagingMode;
    private readonly WindowsRuntimeSelfIdentity? _selfIdentity;
    private readonly string _appVersion;
    private readonly string _stateDirectory;

    private SingleInstanceGuard? _singleInstance;
    private DaemonSupervisor? _supervisor;
    private OperatorPipeServer? _boundOperatorServer;
    private StartupRegistration? _startupRegistration;
    private WindowsOwnerAuthenticator? _authenticator;
    private OperatorPromptFlow? _promptFlow;
    private PassiveToastAdapter? _toastAdapter;
    private TrayIconHost? _trayIcon;
    private TrayFlyoutWindow? _flyoutWindow;

    private ApprovalPromptWindow? _activeApprovalWindow;
    private AwaitHumanWindow? _activeHumanWindow;
    private CancellationTokenSource? _activeFactsCts;

    private DaemonRuntimeState _daemonState = DaemonRuntimeState.Stopped;
    private DesktopHelperRuntimeState _helperState = DesktopHelperRuntimeState.Off;
    private WindowsStartupState _startupState = WindowsStartupState.Disabled;
    private TrayPendingAction? _pendingAction;
    private TrayActionFeedback? _feedback;
    private string? _sealKeyStrength;
    private string? _sealFailureCode;
    private bool _isShuttingDown;
    private bool _disposed;

    public event Action? ShutdownRequested;

    public bool IsPrimaryInstance => _singleInstance?.IsPrimaryInstance == true;

    public HostCoordinator(DispatcherQueue dispatcher)
    {
        ArgumentNullException.ThrowIfNull(dispatcher);
        _dispatcher = dispatcher;
        _strings = LocalizedAppStrings.CreateDefault();
        (_packagingMode, _selfIdentity) = MsixStartupTaskBackend.DetectPackagingAndSelfIdentity();
        _appVersion = ResolveAppVersion();
        _stateDirectory = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "Browxai");
    }

    /// <summary>
    /// Acquire the single-instance mutex (refusing foreign-owner squats fail-closed),
    /// initialize tray/flyout/toast/startup/supervisor components, and begin status polling.
    /// Returns false if this instance should exit immediately.
    /// </summary>
    public bool TryStart()
    {
        ThrowIfDisposed();

        _singleInstance = SingleInstanceGuard.Acquire();
        if (_singleInstance.IsRefusedForeignOwner)
        {
            // S13/W2c fail-closed: foreign-owner mutex squat MUST NOT be treated as benign secondary launch.
            return false;
        }
        if (!_singleInstance.IsPrimaryInstance)
        {
            // Benign secondary launch for the same user: exit cleanly without starting a duplicate daemon.
            return false;
        }

        _authenticator = new WindowsOwnerAuthenticator();
        _startupRegistration = new StartupRegistration(
            _packagingMode,
            msixBackend: _packagingMode == StartupRegistrationMode.MsixStartupTask
                ? MsixStartupTaskBackend.Instance
                : null);

        _promptFlow = new OperatorPromptFlow(
            platform: DoctorFindingPlatform.Windows,
            windowsSelf: _selfIdentity,
            asyncDesktopFacts: true);

        _supervisor = new DaemonSupervisor(
            BuildSupervisorConfig(),
            strings: _strings);
        _supervisor.DaemonStateChanged += state => EnqueueUi(() =>
        {
            _daemonState = state;
            RefreshTrayUi();
        });
        _supervisor.HelperStateChanged += state => EnqueueUi(() =>
        {
            _helperState = state;
            RefreshTrayUi();
        });

        _toastAdapter = new PassiveToastAdapter();
        _toastAdapter.ToastActivated += action => EnqueueUi(() => OnToastActivated(action));
        _toastAdapter.TryRegister();

        _flyoutWindow = new TrayFlyoutWindow();
        _flyoutWindow.ActionRequested += (action, uri) => _ = HandleTrayActionAsync(action, uri);

        _trayIcon = new TrayIconHost(() => TrayFlyoutModel.BuildNativeContextMenu(BuildSnapshot(), _pendingAction));
        _trayIcon.LeftClicked += () => EnqueueUi(ToggleFlyout);
        _trayIcon.ContextMenuActionSelected += action => EnqueueUi(() => _ = HandleTrayActionAsync(action, null));

        RefreshTrayUi();
        _ = InitializeBackgroundAsync();
        return true;
    }

    private async Task InitializeBackgroundAsync()
    {
        if (_startupRegistration is not null)
        {
            var state = await _startupRegistration.QueryStateAsync().ConfigureAwait(false);
            EnqueueUi(() =>
            {
                _startupState = state;
                RefreshTrayUi();
            });
        }

        // Auto-start managed daemon only when bundled runtime artifacts are staged beside the app.
        if (HasBundledRuntime())
        {
            await StartDaemonActionAsync().ConfigureAwait(false);
        }
    }

    private DaemonSupervisorConfig BuildSupervisorConfig()
    {
        var baseDir = AppContext.BaseDirectory;
        var nodePath = Path.Combine(baseDir, "Resources", "node", "node.exe");
        var cliPath = Path.Combine(baseDir, "Resources", "app", "dist", "cli.js");
        var helperPath = Path.Combine(baseDir, "Resources", "helpers", HelperBinaryVerifier.HelperExecutableFileName);
        var helperPin = TryReadBundledHelperPin(baseDir);

        return new DaemonSupervisorConfig(
            NodeExecutablePath: nodePath,
            CliEntryScriptPath: cliPath,
            HelperSourceBinaryPath: helperPath,
            HelperPin: helperPin,
            StateDirectory: _stateDirectory,
            AppVersion: _appVersion,
            WindowsSelfIdentity: _selfIdentity,
            EnableOperatorPipe: true);
    }

    private bool HasBundledRuntime()
    {
        var baseDir = AppContext.BaseDirectory;
        var nodePath = Path.Combine(baseDir, "Resources", "node", "node.exe");
        var cliPath = Path.Combine(baseDir, "Resources", "app", "dist", "cli.js");
        var helperPath = Path.Combine(baseDir, "Resources", "helpers", HelperBinaryVerifier.HelperExecutableFileName);
        return File.Exists(nodePath) && File.Exists(cliPath) && File.Exists(helperPath);
    }

    private static HelperBinaryPin? TryReadBundledHelperPin(string baseDir)
    {
        var pinFile = Path.Combine(baseDir, "Resources", "helpers", "helper-pin.txt");
        if (!File.Exists(pinFile))
        {
            return null;
        }
        try
        {
            var lines = File.ReadAllLines(pinFile);
            if (lines.Length >= 2
                && long.TryParse(lines[1].Trim(), out var byteLen))
            {
                var pin = new HelperBinaryPin(lines[0].Trim().ToLowerInvariant(), byteLen);
                return pin.IsValid ? pin : null;
            }
        }
        catch
        {
            // Fail closed: null pin causes HelperBinaryVerifier to refuse spawn.
        }
        return null;
    }

    private TrayStatusSnapshot BuildSnapshot() => new(
        Daemon: _daemonState,
        Helper: _helperState,
        StartupMode: _packagingMode,
        StartupState: _startupState,
        AppVersion: _appVersion,
        ReleaseChannel: _packagingMode == StartupRegistrationMode.MsixStartupTask ? "store" : "dev",
        FirstRunCompleted: true,
        SealKeyStrength: _sealKeyStrength,
        SealFailureCode: _sealFailureCode,
        ConfigReadOnly: _supervisor?.IsConfigReadOnly == true);

    private void RefreshTrayUi()
    {
        if (_disposed || _isShuttingDown)
        {
            return;
        }
        var snapshot = BuildSnapshot();
        var model = TrayFlyoutModel.BuildFlyoutModel(snapshot, _pendingAction, _feedback);
        _flyoutWindow?.ApplyViewModel(model);
        _trayIcon?.UpdateStatus(model.IconStatus, $"{model.FooterVersionText} - {model.Headline}");
    }

    private void ToggleFlyout()
    {
        if (_disposed || _isShuttingDown || _trayIcon is null || _flyoutWindow is null)
        {
            return;
        }
        var anchor = _trayIcon.MeasureAnchorMetrics();
        _flyoutWindow.ToggleFromTrayClick(anchor);
    }

    private async Task HandleTrayActionAsync(TrayActionKind action, string? settingsUri)
    {
        if (_disposed || _isShuttingDown)
        {
            return;
        }

        switch (action)
        {
            case TrayActionKind.StartDaemon:
                await StartDaemonActionAsync().ConfigureAwait(false);
                break;

            case TrayActionKind.StopDaemon:
                await StopDaemonActionAsync().ConfigureAwait(false);
                break;

            case TrayActionKind.StopDesktopHelper:
                StopDesktopHelperAction();
                break;

            case TrayActionKind.EnableStartup:
                await ToggleStartupActionAsync(desiredEnabled: true).ConfigureAwait(false);
                break;

            case TrayActionKind.DisableStartup:
                await ToggleStartupActionAsync(desiredEnabled: false).ConfigureAwait(false);
                break;

            case TrayActionKind.OpenWindowsStartupSettings:
                await OpenWindowsSettingsUriAsync(settingsUri ?? StartupTaskModel.WindowsStartupSettingsUri).ConfigureAwait(false);
                break;

            case TrayActionKind.OpenBrowxai:
            case TrayActionKind.OpenWizard:
                EnqueueUi(() =>
                {
                    var label = HostStringRenderer.RenderTemplateSanitized(
                        "{action} is available once Companion Settings lands in W3.",
                        new Dictionary<string, string>(StringComparer.Ordinal)
                        {
                            ["action"] = LocalizedAppStrings.Render(_strings, "popover.footer.open"),
                        });
                    _feedback = new TrayActionFeedback(label);
                    RefreshTrayUi();
                });
                break;

            case TrayActionKind.Quit:
                await ShutdownAsync().ConfigureAwait(false);
                break;
        }
    }

    private async Task StartDaemonActionAsync()
    {
        if (_supervisor is null)
        {
            return;
        }
        EnqueueUi(() =>
        {
            _pendingAction = TrayPendingAction.StartDaemon;
            _feedback = null;
            RefreshTrayUi();
        });

        var outcome = await _supervisor.StartDaemonAsync().ConfigureAwait(false);
        EnqueueUi(() =>
        {
            _pendingAction = null;
            _daemonState = outcome.RuntimeState;
            _sealKeyStrength = outcome.EffectiveRecord?.SettingsFile.SealKeyStrength?.RawValue();
            _sealFailureCode = outcome.EffectiveRecord?.SettingsFile.SealFailureCode;
            if (outcome.Ok)
            {
                BindOperatorPipeServer(_supervisor.OperatorServer);
                _feedback = null;
            }
            else
            {
                var msg = outcome.SanitizedUserMessage
                    ?? HostStringRenderer.FormatInvalidSettingsProposal(_strings, outcome.ErrorCode ?? "daemon-launch-failed");
                _feedback = new TrayActionFeedback(msg);
            }
            RefreshTrayUi();
        });
    }

    private async Task StopDaemonActionAsync()
    {
        if (_supervisor is null)
        {
            return;
        }
        EnqueueUi(() =>
        {
            _pendingAction = TrayPendingAction.StopDaemon;
            _feedback = null;
            RefreshTrayUi();
        });

        UnbindOperatorPipeServer();
        await _supervisor.StopDaemonAsync().ConfigureAwait(false);
        EnqueueUi(() =>
        {
            _pendingAction = null;
            _daemonState = _supervisor.DaemonState;
            RefreshTrayUi();
        });
    }

    private void StopDesktopHelperAction()
    {
        if (_supervisor is null)
        {
            return;
        }
        var outcome = _supervisor.StopDesktopHelper();
        EnqueueUi(() =>
        {
            _helperState = outcome.HelperState;
            var msg = HostStringRenderer.RenderTemplateSanitized(
                "Desktop helper stopped ({code}).",
                new Dictionary<string, string>(StringComparer.Ordinal) { ["code"] = outcome.ReasonCode });
            _feedback = new TrayActionFeedback(msg);
            RefreshTrayUi();
        });
    }

    private async Task ToggleStartupActionAsync(bool desiredEnabled)
    {
        if (_startupRegistration is null || _authenticator is null)
        {
            return;
        }

        var parentHwnd = await InvokeOnUiAsync(() =>
        {
            _pendingAction = TrayPendingAction.ToggleStartup;
            _feedback = null;
            RefreshTrayUi();
            return _flyoutWindow?.WindowHandle ?? 0;
        }).ConfigureAwait(false);

        OwnerAuthProof? proof = null;
        string? exePath = null;
        if (_packagingMode == StartupRegistrationMode.UnpackagedTaskScheduler && desiredEnabled)
        {
            exePath = Environment.ProcessPath;
            var resolved = string.IsNullOrWhiteSpace(exePath)
                ? null
                : WindowsPathResolver.Default.ResolveFinalCanonicalPath(exePath);
            if (resolved is null || !resolved.Ok || string.IsNullOrEmpty(resolved.CanonicalPath))
            {
                EnqueueUi(() =>
                {
                    _pendingAction = null;
                    _feedback = new TrayActionFeedback("Cannot register Start at logon without a valid executable path.");
                    RefreshTrayUi();
                });
                return;
            }
            exePath = resolved.CanonicalPath;

            // S14: close flyout before presenting Windows Hello / CredUI so it never covers system auth.
            EnqueueUi(() => _flyoutWindow?.BeginModalPrompt());
            try
            {
                var digest = StartupTaskModel.ComputeUnpackagedEnableDigest(exePath);
                var authResult = await Task.Run(() => _authenticator.AuthenticateForOwnerProof(
                    parentHwnd,
                    StartupTaskModel.UnpackagedEnableAuthReason,
                    digest)).ConfigureAwait(false);
                if (!authResult.IsAuthenticated || authResult.Proof is null)
                {
                    EnqueueUi(() =>
                    {
                        _pendingAction = null;
                        _feedback = new TrayActionFeedback("Owner verification is required to register Start at logon. Nothing was changed.");
                        RefreshTrayUi();
                    });
                    return;
                }
                proof = authResult.Proof;
            }
            finally
            {
                EnqueueUi(() => _flyoutWindow?.EndModalPrompt());
            }
        }

        var result = await _startupRegistration.ApplyToggleAsync(
            desiredEnabled: desiredEnabled,
            explicitUserOptIn: true,
            unpackagedExecutablePath: exePath,
            ownerAuthProof: proof).ConfigureAwait(false);

        EnqueueUi(() =>
        {
            _pendingAction = null;
            _startupState = result.ResultingState;
            if (!result.Succeeded)
            {
                _feedback = new TrayActionFeedback(
                    result.Decision.Message,
                    ActionTitle: result.Decision.SettingsUri is not null ? "Open Startup Settings" : null,
                    Action: result.Decision.SettingsUri is not null
                        ? TrayActionKind.OpenWindowsStartupSettings
                        : TrayActionKind.None,
                    SettingsUri: result.Decision.SettingsUri);
            }
            RefreshTrayUi();
        });
    }

    private static async Task OpenWindowsSettingsUriAsync(string rawUri)
    {
        if (!string.Equals(rawUri, StartupTaskModel.WindowsStartupSettingsUri, StringComparison.OrdinalIgnoreCase))
        {
            return;
        }
        try
        {
            _ = await Windows.System.Launcher.LaunchUriAsync(new Uri(StartupTaskModel.WindowsStartupSettingsUri));
        }
        catch
        {
            // Ignore launcher failures on headless sessions.
        }
    }

    // --- Operator channel & modal prompt flow wiring (S1, S2, S3, S4, S5, S14) ---

    private void BindOperatorPipeServer(OperatorPipeServer? server)
    {
        UnbindOperatorPipeServer();
        if (server is null)
        {
            return;
        }
        _boundOperatorServer = server;
        server.RequestPresented += OnOperatorRequestPresented;
        server.RequestDismissed += OnOperatorRequestDismissed;
        server.DesktopOpenNoticeReceived += OnDesktopOpenNoticeReceived;
        server.ChannelAttacked += OnOperatorChannelAttacked;
    }

    private void UnbindOperatorPipeServer()
    {
        if (_boundOperatorServer is null)
        {
            return;
        }
        _boundOperatorServer.RequestPresented -= OnOperatorRequestPresented;
        _boundOperatorServer.RequestDismissed -= OnOperatorRequestDismissed;
        _boundOperatorServer.DesktopOpenNoticeReceived -= OnDesktopOpenNoticeReceived;
        _boundOperatorServer.ChannelAttacked -= OnOperatorChannelAttacked;
        _boundOperatorServer = null;
    }

    private void OnOperatorRequestPresented(OperatorRequest request) =>
        EnqueueUi(() =>
        {
            if (_promptFlow is null)
            {
                return;
            }
            var effects = _promptFlow.Present(request);
            ApplyPromptEffects(effects);
        });

    private void OnOperatorRequestDismissed(string requestId, OperatorAbandonCause cause) =>
        EnqueueUi(() =>
        {
            if (_promptFlow is null)
            {
                return;
            }
            var effects = _promptFlow.Dismissed(requestId, cause);
            ApplyPromptEffects(effects);
        });

    private void OnDesktopOpenNoticeReceived(OperatorDesktopOpenNotice notice) =>
        EnqueueUi(() =>
        {
            var rawLabel = OperatorPromptModel.FormatWindowsCanonicalIdentity(notice.App) ?? notice.App;
            var toast = HostStringRenderer.FormatDesktopOpenNotice(_strings, rawLabel);
            _toastAdapter?.TryShow(toast);
            _feedback = new TrayActionFeedback(toast.Body);
            RefreshTrayUi();
        });

    private void OnOperatorChannelAttacked(string errorCode) =>
        EnqueueUi(() =>
        {
            var msg = HostStringRenderer.FormatInvalidSettingsProposal(_strings, errorCode);
            _feedback = new TrayActionFeedback(msg);
            RefreshTrayUi();
        });

    private void ApplyPromptEffects(IReadOnlyList<PromptUIEffect> effects)
    {
        foreach (var effect in effects)
        {
            switch (effect.Kind)
            {
                case PromptUIEffectKind.ResolveAppFacts when effect.Id is not null && effect.AppIdentity is not null:
                    StartResolveAppFacts(effect.Id, effect.AppIdentity);
                    break;

                case PromptUIEffectKind.CancelAppFacts:
                    CancelActiveFactsResolution();
                    break;

                case PromptUIEffectKind.Show when effect.Id is not null && effect.Content is not null:
                    ShowPromptModal(effect.Id, effect.Content);
                    break;

                case PromptUIEffectKind.AbortAlert:
                    CloseActiveModals(abandoned: true);
                    _flyoutWindow?.EndModalPrompt();
                    break;

                case PromptUIEffectKind.Authenticate
                    when effect.Id is not null && effect.AuthReason is not null && effect.AuthChangeDigest is not null:
                    _ = RunOwnerAuthenticationAsync(effect.Id, effect.AuthReason, effect.AuthChangeDigest);
                    break;

                case PromptUIEffectKind.CancelAuthentication:
                    CloseActiveModals(abandoned: false);
                    _flyoutWindow?.EndModalPrompt();
                    break;

                case PromptUIEffectKind.PersistAlwaysAllow when effect.Id is not null && effect.AppIdentity is not null:
                    _ = PersistAlwaysAllowAsync(effect.Id, effect.AppIdentity);
                    break;

                case PromptUIEffectKind.CancelPersistence:
                    CloseActiveModals(abandoned: false);
                    _flyoutWindow?.EndModalPrompt();
                    break;

                case PromptUIEffectKind.Answer when effect.Id is not null && effect.Answer is not null:
                    CloseActiveModals(abandoned: false);
                    _flyoutWindow?.EndModalPrompt();
                    _ = SendOperatorAnswerAsync(effect.Id, effect.Answer);
                    break;

                case PromptUIEffectKind.Notice when !string.IsNullOrWhiteSpace(effect.Notice):
                    ShowPassiveNotice(effect.Notice);
                    break;
            }
        }
    }

    private void StartResolveAppFacts(string requestId, string appIdentity)
    {
        CancelActiveFactsResolution();
        var cts = new CancellationTokenSource();
        _activeFactsCts = cts;
        _ = Task.Run(async () =>
        {
            var facts = await DesktopAppFactsResolver.ResolveAsync(appIdentity, cts.Token).ConfigureAwait(false);
            if (cts.IsCancellationRequested)
            {
                return;
            }
            EnqueueUi(() =>
            {
                if (_promptFlow is null || cts.IsCancellationRequested)
                {
                    return;
                }
                var effects = _promptFlow.FactsResolved(requestId, facts);
                ApplyPromptEffects(effects);
            });
        }, cts.Token);
    }

    private void CancelActiveFactsResolution()
    {
        if (_activeFactsCts is not null)
        {
            try
            {
                _activeFactsCts.Cancel();
            }
            catch
            {
                // Ignore cancellation race.
            }
            _activeFactsCts.Dispose();
            _activeFactsCts = null;
        }
    }

    private void ShowPromptModal(string requestId, PromptContent content)
    {
        // S14 invariant: always dismiss the tray flyout cleanly before presenting a modal prompt.
        _flyoutWindow?.BeginModalPrompt();
        CloseActiveModals(abandoned: false);

        if (content.Kind == OperatorPromptKind.Approval)
        {
            var modal = new ApprovalPromptWindow(requestId, content);
            _activeApprovalWindow = modal;
            modal.Activate();

            // S3: passive click-to-focus reminder toast only (zero Allow/Approve buttons).
            var reminder = OperatorPromptModel.BuildPendingApprovalReminderToast(content.Title);
            _toastAdapter?.TryShow(reminder);

            _ = WaitForApprovalDecisionAsync(requestId, modal);
            return;
        }

        var humanModal = new AwaitHumanWindow(requestId, content);
        _activeHumanWindow = humanModal;
        humanModal.Activate();
        _ = WaitForHumanDecisionAsync(requestId, humanModal);
    }

    private async Task WaitForApprovalDecisionAsync(string requestId, ApprovalPromptWindow modal)
    {
        var ret = await modal.DecisionTask.ConfigureAwait(false);
        EnqueueUi(() =>
        {
            if (_promptFlow is null)
            {
                return;
            }
            var effects = _promptFlow.AlertReturned(requestId, ret);
            ApplyPromptEffects(effects);
        });
    }

    private async Task WaitForHumanDecisionAsync(string requestId, AwaitHumanWindow modal)
    {
        var ret = await modal.DecisionTask.ConfigureAwait(false);
        EnqueueUi(() =>
        {
            if (_promptFlow is null)
            {
                return;
            }
            var effects = _promptFlow.AlertReturned(requestId, ret);
            ApplyPromptEffects(effects);
        });
    }

    private async Task RunOwnerAuthenticationAsync(string requestId, string reason, string changeDigest)
    {
        if (_authenticator is null || _promptFlow is null)
        {
            return;
        }

        // Pass the approval modal's real Win32 HWND so Windows Hello / CredUI parents over it (S4).
        nint parentHwnd = 0;
        if (_activeApprovalWindow is { } modal)
        {
            parentHwnd = modal.WindowHandle;
            modal.BeginAuthenticating("Waiting for Windows Hello or Windows password verification...");
        }

        var proofResult = await Task.Run(() =>
            _authenticator.AuthenticateForOwnerProof(parentHwnd, reason, changeDigest)).ConfigureAwait(false);

        EnqueueUi(() =>
        {
            if (_promptFlow is null)
            {
                return;
            }
            var effects = _promptFlow.AuthenticationFinished(requestId, proofResult);
            ApplyPromptEffects(effects);
        });
    }

    private Task PersistAlwaysAllowAsync(string requestId, string appIdentity)
    {
        // Enforce H5 (BROWX_CONFIG_READONLY) fail-closed; sealed settings file mutation lands in W3,
        // so report Failed honestly (one-time Allow succeeds with "couldn't save it. Next time will ask.").
        _ = _supervisor?.CanMutateSettings();
        _ = appIdentity;

        EnqueueUi(() =>
        {
            if (_promptFlow is null)
            {
                return;
            }
            var effects = _promptFlow.PersistenceFinished(requestId, DesktopAlwaysAllowPersistResult.Failed);
            ApplyPromptEffects(effects);
        });
        return Task.CompletedTask;
    }

    private async Task SendOperatorAnswerAsync(string requestId, OperatorUIAnswer answer)
    {
        var server = _boundOperatorServer;
        if (server is null)
        {
            return;
        }
        try
        {
            await server.AnswerAsync(requestId, answer).ConfigureAwait(false);
        }
        catch
        {
            // Pipe closed concurrently; daemon enforces fail-closed denial.
        }
    }

    private void ShowPassiveNotice(string notice)
    {
        var safeNotice = TrayFlyoutModel.SanitizeSafeStatusDetail(notice, 200);
        if (string.IsNullOrEmpty(safeNotice))
        {
            return;
        }
        _feedback = new TrayActionFeedback(safeNotice);
        RefreshTrayUi();
        _toastAdapter?.TryShow(new PassiveToastNotice("Browxai", safeNotice, ToastClickAction.None));
    }

    private void OnToastActivated(ToastClickAction action)
    {
        switch (action)
        {
            case ToastClickAction.FocusApprovalWindow:
                _activeApprovalWindow?.Activate();
                _activeHumanWindow?.Activate();
                break;
            case ToastClickAction.OpenSettings:
                ToggleFlyout();
                break;
        }
    }

    private void CloseActiveModals(bool abandoned)
    {
        if (_activeApprovalWindow is { } approval)
        {
            _activeApprovalWindow = null;
            approval.CloseModal(abandoned);
        }
        if (_activeHumanWindow is { } human)
        {
            _activeHumanWindow = null;
            human.CloseModal(abandoned);
        }
    }

    private void EnqueueUi(Action action)
    {
        if (_disposed)
        {
            return;
        }
        if (_dispatcher.HasThreadAccess)
        {
            action();
        }
        else
        {
            _ = _dispatcher.TryEnqueue(() =>
            {
                if (!_disposed)
                {
                    action();
                }
            });
        }
    }

    private Task<T> InvokeOnUiAsync<T>(Func<T> func)
    {
        if (_disposed)
        {
            return Task.FromResult(default(T)!);
        }
        if (_dispatcher.HasThreadAccess)
        {
            return Task.FromResult(func());
        }
        var tcs = new TaskCompletionSource<T>(TaskCreationOptions.RunContinuationsAsynchronously);
        if (!_dispatcher.TryEnqueue(() =>
        {
            if (_disposed)
            {
                tcs.TrySetResult(default!);
                return;
            }
            try
            {
                tcs.TrySetResult(func());
            }
            catch (Exception ex)
            {
                tcs.TrySetException(ex);
            }
        }))
        {
            tcs.TrySetResult(default!);
        }
        return tcs.Task;
    }

    private static string ResolveAppVersion()
    {
        var attr = Assembly.GetExecutingAssembly()
            .GetCustomAttribute<AssemblyInformationalVersionAttribute>()?.InformationalVersion;
        if (!string.IsNullOrWhiteSpace(attr))
        {
            var plus = attr.IndexOf('+');
            return plus > 0 ? attr[..plus] : attr;
        }
        var ver = Assembly.GetExecutingAssembly().GetName().Version;
        return ver is not null ? $"{ver.Major}.{ver.Minor}.{ver.Build}" : "0.0.0";
    }

    private void ThrowIfDisposed()
    {
        if (_disposed)
        {
            throw new ObjectDisposedException(nameof(HostCoordinator));
        }
    }

    /// <summary>
    /// Deterministic teardown order: dismiss flyout, close modals, remove tray icon
    /// (<c>NIM_DELETE</c>), unregister toasts, stop daemon &amp; Job Object, release mutex.
    /// </summary>
    public async Task ShutdownAsync()
    {
        if (_isShuttingDown)
        {
            return;
        }
        _isShuttingDown = true;

        CancelActiveFactsResolution();
        UnbindOperatorPipeServer();

        EnqueueUi(() =>
        {
            CloseActiveModals(abandoned: true);
            _flyoutWindow?.PrepareForShutdown();
            _flyoutWindow?.Close();
            _flyoutWindow = null;
        });

        _trayIcon?.Dispose();
        _trayIcon = null;

        _toastAdapter?.Dispose();
        _toastAdapter = null;

        if (_supervisor is not null)
        {
            await _supervisor.DisposeAsync().ConfigureAwait(false);
            _supervisor = null;
        }

        _singleInstance?.Dispose();
        _singleInstance = null;

        ShutdownRequested?.Invoke();
    }

    public async ValueTask DisposeAsync()
    {
        if (_disposed)
        {
            return;
        }
        await ShutdownAsync().ConfigureAwait(false);
        _disposed = true;
    }

    public void Dispose()
    {
        if (_disposed)
        {
            return;
        }
        _disposed = true;
        CancelActiveFactsResolution();
        UnbindOperatorPipeServer();
        _trayIcon?.Dispose();
        _trayIcon = null;
        _toastAdapter?.Dispose();
        _toastAdapter = null;
        _supervisor?.Dispose();
        _supervisor = null;
        _singleInstance?.Dispose();
        _singleInstance = null;
    }
}
