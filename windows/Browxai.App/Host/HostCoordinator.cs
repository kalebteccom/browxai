#nullable enable

using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Win32.SafeHandles;
using Browxai.App.Prompts;
using Browxai.App.Settings;
using Browxai.App.Tray;
using Browxai.App.Wizard;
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
/// <see cref="AppStrings.Render"/> calls), and zero fire-and-forget async discards remain.
/// </summary>
public sealed class HostCoordinator : IAsyncDisposable, IDisposable
{
    private readonly DispatcherQueue _dispatcher;
    private AppStrings _strings;
    private string _languageCode;
    private readonly StartupRegistrationMode _packagingMode;
    private readonly WindowsRuntimeSelfIdentity? _selfIdentity;
    private readonly string _appVersion;
    private readonly string _stateDirectory;

    private SingleInstanceGuard? _singleInstance;
    private DaemonSupervisor? _supervisor;
    private OperatorPipeServer? _boundOperatorServer;
    private readonly ManagedSettingsWriterSlot _settingsWriterSlot = new();
    private readonly DesktopListsSyncTracker _desktopListsSyncTracker = new();
    private DesktopUsageStore? _usageStore;
    private StartupRegistration? _startupRegistration;
    private WindowsOwnerAuthenticator? _authenticator;
    private OperatorPromptFlow? _promptFlow;
    private PassiveToastAdapter? _toastAdapter;
    private TrayIconHost? _trayIcon;
    private TrayFlyoutWindow? _flyoutWindow;

    private ApprovalPromptWindow? _activeApprovalWindow;
    private AwaitHumanWindow? _activeHumanWindow;
    private SettingsWindow? _settingsWindow;
    private SettingsHostBridge? _settingsBridge;
    private WizardWindow? _wizardWindow;
    private WizardHostBridge? _wizardBridge;
    private readonly SetupRecordFileAdapter _setupRecordAdapter = new();
    private readonly WindowsCommandLinkAdapter _commandLinkAdapter;
    private SetupRecord? _setupRecord;
    private string? _setupRecordIgnoredReason;
    private bool _wizardFinishedLater;
    private CancellationTokenSource? _activeFactsCts;
    private readonly DesktopPromptProbeGate _promptProbeGate = new();
    private readonly SingleFlightSealHealthProber _liveSealProber = new();
    private SealStoreHealthState _liveSealStoreHealth = SealStoreHealthState.MissingOrUnreadableFailClosed;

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
    public bool DesktopListsOutOfSync =>
        _desktopListsSyncTracker.DesktopListsOutOfSync || (_boundOperatorServer?.DesktopListsOutOfSync == true);
    public string? LastPersistWarningCode { get; private set; }
    public string? LastRollbackErrorCode { get; private set; }

    public HostCoordinator(DispatcherQueue dispatcher)
    {
        ArgumentNullException.ThrowIfNull(dispatcher);
        _dispatcher = dispatcher;
        _languageCode = LocalizedAppStrings.DetectInitialLanguageCode();
        _strings = LocalizedAppStrings.CreateDefault();
        (_packagingMode, _selfIdentity) = MsixStartupTaskBackend.DetectPackagingAndSelfIdentity();
        _commandLinkAdapter = new WindowsCommandLinkAdapter(ownPackageFamilyName: _selfIdentity?.PackageFamilyName);
        _appVersion = ResolveAppVersion();
        _stateDirectory = OperatingSystem.IsWindows()
            ? WindowsPathResolver.GetCanonicalLocalAppDataBrowxaiDir()
            : Path.Combine(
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

        // Dynamic runtime P8 offer gate: DesktopAppsPane.xaml removal UI is wired in W3c1
        // (desktopAppsPaneWired: true in EvaluateAlwaysAllowOfferEnabled; fallback stays false).
        _usageStore = new DesktopUsageStore(_stateDirectory, windowsSelf: _selfIdentity);
        _promptFlow = new OperatorPromptFlow(
            platform: DoctorFindingPlatform.Windows,
            windowsSelf: _selfIdentity,
            alwaysAllowOfferEnabled: false,
            highReachAlwaysAllowEnabled: OperatorPromptModel.DesktopHighReachAlwaysAllowEnabled,
            asyncDesktopFacts: true,
            alwaysAllowOfferEnabledProvider: EvaluateAlwaysAllowOfferEnabled,
            stringsProvider: () => _strings);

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

        _flyoutWindow = new TrayFlyoutWindow(_strings);
        _flyoutWindow.ActionRequested += (action, uri) => ObserveTask(HandleTrayActionAsync(action, uri));

        _trayIcon = new TrayIconHost(() => TrayFlyoutModel.BuildNativeContextMenu(BuildSnapshot(), _pendingAction, _strings));
        _trayIcon.LeftClicked += () => EnqueueUi(ToggleFlyout);
        _trayIcon.ContextMenuActionSelected += action => EnqueueUi(() => ObserveTask(HandleTrayActionAsync(action, null)));

        RefreshTrayUi();
        ObserveTask(InitializeBackgroundAsync());
        return true;
    }

    private async Task InitializeBackgroundAsync()
    {
        try
        {
            var recordRead = await Task.Run(() => _setupRecordAdapter.ReadCurrent()).ConfigureAwait(false);
            var finishedLater = await Task.Run(() => _setupRecordAdapter.ReadFinishLaterFlag()).ConfigureAwait(false);
            var loadedRecord = recordRead.State == SetupRecordReadState.Ok ? recordRead.Record : null;
            var ignoredReason = recordRead.State == SetupRecordReadState.Ignored ? recordRead.IgnoredReason : null;

            EnqueueUi(() =>
            {
                _setupRecord = loadedRecord;
                _setupRecordIgnoredReason = ignoredReason;
                _wizardFinishedLater = finishedLater;
                if (ignoredReason is "malformed" or "invalid")
                {
                    _feedback = new TrayActionFeedback(
                        LocalizedAppStrings.Render(_strings, "tray.feedback.setup-record-corrupt"),
                        ActionTitle: LocalizedAppStrings.Render(_strings, "tray.action.open-wizard"),
                        Action: TrayActionKind.OpenWizard);
                }
                if (loadedRecord?.Language?.Value is { } savedLang)
                {
                    SetLanguageForUi(savedLang.WireValue());
                }
                else
                {
                    RefreshTrayUi();
                }
            });
        }
        catch
        {
            // Fail cleanly to facts-only startup if setup-record cannot be read.
        }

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

        // Default-on first-run wizard auto-open (RFC 0024 section 3 / RFC 0028 W4):
        // opens only when !completedOnce && !finishedLater/skipped && no approval prompt active.
        EnqueueUi(() =>
        {
            if (_disposed || _isShuttingDown)
            {
                return;
            }
            var approvalActive = _activeApprovalWindow is not null || _activeHumanWindow is not null;
            if (WizardStateModel.ShouldAutoOpenWizard(
                    _setupRecord,
                    _wizardFinishedLater,
                    approvalActive,
                    setupRecordUnreadable: _setupRecordIgnoredReason is not null))
            {
                try
                {
                    OpenOrActivateWizardWindow(WindowsWizardOpenMode.FirstLaunch);
                }
                catch
                {
                    // Never break headless or tray startup if the wizard window cannot open.
                }
            }
        });
    }

    private DaemonSupervisorConfig BuildSupervisorConfig()
    {
        var baseDir = AppContext.BaseDirectory;
        var nodePath = Path.Combine(baseDir, "Resources", "node", "node.exe");
        var cliPath = Path.Combine(baseDir, "Resources", "app", "dist", "cli.js");
        var helperPath = Path.Combine(baseDir, "Resources", "helpers", HelperBinaryVerifier.HelperExecutableFileName);
        var helperPin = TryReadBundledHelperPin(baseDir, requireSingleLink: _packagingMode != StartupRegistrationMode.MsixStartupTask);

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

    private const int MaxHelperPinFileBytes = 512;
    private const uint PinGenericRead = 0x80000000;
    private const uint PinFileShareRead = 0x00000001;
    private const uint PinOpenExisting = 3;
    private const uint PinFileFlagOpenReparsePoint = 0x00200000;
    private const uint PinFileAttributeDirectory = 0x00000010;
    private const uint PinFileAttributeReparsePoint = 0x00000400;
    private const uint PinFileTypeDisk = 0x0001;

    private static HelperBinaryPin? TryReadBundledHelperPin(string baseDir, bool requireSingleLink = true)
    {
        // Follow-up: embed the helper SHA-256 and byte-length pin at build time so no runtime file read is needed.
        // Note: Unpackaged builds enforce a single link, while TrustedInstaller-owned MSIX WindowsApps packages
        // allow NTFS single-instanced hardlinks (AppxDeploymentService deduplication across updates). Always enforce
        // strict non-reparse resolution, regular disk file, and a 512-byte cap via the open handle.
        if (!OperatingSystem.IsWindows())
        {
            return null;
        }
        try
        {
            var pinFile = Path.Combine(baseDir, "Resources", "helpers", "helper-pin.txt");
            var resolved = WindowsPathResolver.Default.ResolveStrictNoReparsePath(pinFile);
            if (!resolved.Ok || string.IsNullOrEmpty(resolved.CanonicalPath))
            {
                return null;
            }

            var rawHandle = CreateFileW(
                resolved.CanonicalPath,
                PinGenericRead,
                PinFileShareRead,
                IntPtr.Zero,
                PinOpenExisting,
                PinFileFlagOpenReparsePoint,
                IntPtr.Zero);
            if (rawHandle == IntPtr.Zero || rawHandle == new IntPtr(-1))
            {
                return null;
            }

            using var safeFile = new SafeFileHandle(rawHandle, ownsHandle: true);
            if (GetFileType(safeFile) != PinFileTypeDisk)
            {
                return null;
            }
            if (!GetFileInformationByHandle(safeFile, out var fileInfo))
            {
                return null;
            }
            if ((fileInfo.dwFileAttributes & PinFileAttributeReparsePoint) != 0
                || (fileInfo.dwFileAttributes & PinFileAttributeDirectory) != 0
                || (requireSingleLink && fileInfo.nNumberOfLinks != 1))
            {
                return null;
            }

            var reportedSize = ((ulong)fileInfo.nFileSizeHigh << 32) | fileInfo.nFileSizeLow;
            if (reportedSize == 0 || reportedSize > MaxHelperPinFileBytes)
            {
                return null;
            }

            var buf = new byte[MaxHelperPinFileBytes + 1];
            var chunk = new byte[MaxHelperPinFileBytes + 1];
            var total = 0;
            while (total < buf.Length)
            {
                var remaining = (uint)(buf.Length - total);
                if (!ReadFile(safeFile, chunk, remaining, out var bytesRead, IntPtr.Zero))
                {
                    return null;
                }
                if (bytesRead == 0)
                {
                    break;
                }
                if (bytesRead > remaining)
                {
                    return null;
                }
                Buffer.BlockCopy(chunk, 0, buf, total, (int)bytesRead);
                total += (int)bytesRead;
            }
            if (total == 0 || total > MaxHelperPinFileBytes)
            {
                return null;
            }

            var text = Encoding.UTF8.GetString(buf, 0, total);
            var lines = text.Split(["\r\n", "\n", "\r"], StringSplitOptions.None);
            if (lines.Length >= 2
                && long.TryParse(lines[1].Trim(), NumberStyles.None, CultureInfo.InvariantCulture, out var byteLen))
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

    [StructLayout(LayoutKind.Sequential)]
    private struct PinFileInformation
    {
        public uint dwFileAttributes;
        public System.Runtime.InteropServices.ComTypes.FILETIME ftCreationTime;
        public System.Runtime.InteropServices.ComTypes.FILETIME ftLastAccessTime;
        public System.Runtime.InteropServices.ComTypes.FILETIME ftLastWriteTime;
        public uint dwVolumeSerialNumber;
        public uint nFileSizeHigh;
        public uint nFileSizeLow;
        public uint nNumberOfLinks;
        public uint nFileIndexHigh;
        public uint nFileIndexLow;
    }

    [DllImport("kernel32.dll", ExactSpelling = true, SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr CreateFileW(
        string lpFileName,
        uint dwDesiredAccess,
        uint dwShareMode,
        IntPtr lpSecurityAttributes,
        uint dwCreationDisposition,
        uint dwFlagsAndAttributes,
        IntPtr hTemplateFile);

    [DllImport("kernel32.dll", ExactSpelling = true, SetLastError = true)]
    private static extern uint GetFileType(SafeFileHandle hFile);

    [DllImport("kernel32.dll", ExactSpelling = true, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetFileInformationByHandle(
        SafeFileHandle hFile,
        out PinFileInformation lpFileInformation);

    [DllImport("kernel32.dll", ExactSpelling = true, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool ReadFile(
        SafeFileHandle hFile,
        [Out] byte[] lpBuffer,
        uint nNumberOfBytesToRead,
        out uint lpNumberOfBytesRead,
        IntPtr lpOverlapped);

    private TrayStatusSnapshot BuildSnapshot()
    {
        var summary = WizardStateModel.BuildFirstRunTraySummary(
            new WindowsWizardFacts
            {
                Daemon = _daemonState,
                ServiceAnswering = _daemonState.Status == DaemonRuntimeStatus.Running,
                StartupMode = _packagingMode,
                StartupState = _startupState,
            },
            _setupRecord);
        return new TrayStatusSnapshot(
            Daemon: _daemonState,
            Helper: _helperState,
            StartupMode: _packagingMode,
            StartupState: _startupState,
            AppVersion: _appVersion,
            ReleaseChannel: _packagingMode == StartupRegistrationMode.MsixStartupTask ? "store" : "dev",
            FirstRunCompleted: summary.FirstRunCompleted,
            FirstRunCurrentStep: summary.CurrentStep,
            FirstRunTotalSteps: summary.TotalSteps,
            SealKeyStrength: _sealKeyStrength,
            SealFailureCode: _sealFailureCode,
            ConfigReadOnly: _supervisor?.IsConfigReadOnly == true);
    }

    private void RefreshTrayUi()
    {
        if (_disposed || _isShuttingDown)
        {
            return;
        }
        var snapshot = BuildSnapshot();
        var model = TrayFlyoutModel.BuildFlyoutModel(snapshot, _pendingAction, _feedback, _strings);
        _flyoutWindow?.ApplyViewModel(model);
        _trayIcon?.UpdateStatus(model.IconStatus, $"{model.FooterVersionText}: {model.Headline}");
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
        try
        {
            await DispatchTrayActionAsync(action, settingsUri).ConfigureAwait(false);
        }
        catch (Exception)
        {
            EnqueueUi(() =>
            {
                _pendingAction = null;
                _feedback = new TrayActionFeedback(
                    SettingsLocalizationModel.FormatUserFacingError(_strings, "generic"));
                RefreshTrayUi();
            });
        }
    }

    /// <summary>Re-enables the tray controls when a pending operation throws.</summary>
    private async Task<T> ClearPendingOnFaultAsync<T>(Task<T> operation)
    {
        await ClearPendingOnFaultAsync((Task)operation).ConfigureAwait(false);
        return await operation.ConfigureAwait(false);
    }

    private async Task ClearPendingOnFaultAsync(Task operation)
    {
        try
        {
            await operation.ConfigureAwait(false);
        }
        catch
        {
            EnqueueUi(() =>
            {
                _pendingAction = null;
                RefreshTrayUi();
            });
            throw;
        }
    }

    private async Task DispatchTrayActionAsync(TrayActionKind action, string? settingsUri)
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
                await StopDesktopHelperActionAsync().ConfigureAwait(false);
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
                EnqueueUi(() => OpenOrActivateSettingsWindow(SettingsWindowPane.DesktopApps));
                break;

            case TrayActionKind.OpenWizard:
                EnqueueUi(() => OpenOrActivateWizardWindow(WindowsWizardOpenMode.Resume));
                break;

            case TrayActionKind.Quit:
                await ShutdownAsync().ConfigureAwait(false);
                break;
        }
    }

    private async Task<DaemonStartResult> StartDaemonActionAsync()
    {
        if (_supervisor is not { } supervisor)
        {
            return DaemonStartResult.Failed;
        }
        EnqueueUi(() =>
        {
            _liveSealStoreHealth = SealStoreHealthState.MissingOrUnreadableFailClosed;
            _pendingAction = TrayPendingAction.StartDaemon;
            _feedback = null;
            RefreshTrayUi();
        });

        var outcome = await ClearPendingOnFaultAsync(supervisor.StartDaemonAsync()).ConfigureAwait(false);
        EnqueueUi(() =>
        {
            if (_pendingAction == TrayPendingAction.StartDaemon)
            {
                _pendingAction = null;
            }
            // A stop can finish before this update runs, so show the state the service has now.
            _daemonState = supervisor.DaemonState;
            _liveSealStoreHealth = supervisor.LastSealStoreHealth;
            _sealKeyStrength = outcome.EffectiveRecord?.SettingsFile.SealKeyStrength?.RawValue();
            _sealFailureCode = outcome.EffectiveRecord?.SettingsFile.SealFailureCode;
            if (outcome.Ok)
            {
                // Restarted daemon loads fresh verified lists from disk/TPM; clear any prior stale pending lists.
                _desktopListsSyncTracker.Clear();
                RefreshSettingsWriter();
                BindOperatorPipeServer(supervisor.OperatorServer);
                _feedback = null;
                _settingsBridge?.NotifyDesktopListsOutOfSyncChanged(DesktopListsOutOfSync);
            }
            else if (DaemonStartFeedbackModel.FailureKey(outcome.Result) is { } failureKey)
            {
                _feedback = new TrayActionFeedback(LocalizedAppStrings.Render(_strings, failureKey));
            }
            RefreshTrayUi();
        });
        return outcome.Result;
    }

    private async Task StopDaemonActionAsync()
    {
        if (_supervisor is null)
        {
            return;
        }

        // Security item 6: dismiss any open prompt cleanly BEFORE unbinding so the cooldown lease is released.
        await InvokeOnUiAsync(() =>
        {
            _pendingAction = TrayPendingAction.StopDaemon;
            _feedback = null;
            _desktopListsSyncTracker.Clear();
            _promptProbeGate.OnConnectionReset();
            DismissActivePromptOnDisconnect();
            UnbindOperatorPipeServer();
            RefreshTrayUi();
            return true;
        }).ConfigureAwait(false);

        await ClearPendingOnFaultAsync(_supervisor.StopDaemonAsync()).ConfigureAwait(false);
        EnqueueUi(() =>
        {
            _pendingAction = null;
            _daemonState = _supervisor.DaemonState;
            if (_supervisor.OperatorServer is null)
            {
                // A start that finished during the stop can have bound its server again.
                UnbindOperatorPipeServer();
            }
            RefreshTrayUi();
        });
    }

    private async Task StopDesktopHelperActionAsync()
    {
        if (_supervisor is not { } supervisor)
        {
            return;
        }
        EnqueueUi(() =>
        {
            _pendingAction = TrayPendingAction.StopDesktopHelper;
            _feedback = null;
            RefreshTrayUi();
        });

        // Waits for the helpers to exit, so it runs off the UI thread.
        var outcome = await ClearPendingOnFaultAsync(Task.Run(() => supervisor.StopDesktopHelper())).ConfigureAwait(false);
        EnqueueUi(() =>
        {
            if (_pendingAction == TrayPendingAction.StopDesktopHelper)
            {
                _pendingAction = null;
            }
            _helperState = supervisor.HelperState;
            _feedback = outcome.Stopped
                ? new TrayActionFeedback(
                    LocalizedAppStrings.Render(_strings, "tray.feedback.helper-stopped"))
                : outcome.HelperState.IsStoppable
                    ? new TrayActionFeedback(SettingsLocalizationModel.FormatUserFacingError(_strings, "generic"))
                    : null;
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
                    _feedback = new TrayActionFeedback(
                        LocalizedAppStrings.Render(_strings, "tray.startup.invalid-path"));
                    RefreshTrayUi();
                });
                return;
            }
            exePath = resolved.CanonicalPath;

            // Security item 6: keep the flyout visible as a real foreground owner HWND while Windows Hello runs
            // (do NOT hide it before AuthenticateForOwnerProof).
            parentHwnd = await InvokeOnUiAsync(() =>
            {
                _flyoutWindow?.BeginOwnerAuthHosting();
                return _flyoutWindow?.WindowHandle ?? 0;
            }).ConfigureAwait(false);

            try
            {
                if (parentHwnd == 0)
                {
                    EnqueueUi(() =>
                    {
                        _pendingAction = null;
                        _feedback = new TrayActionFeedback(
                            LocalizedAppStrings.Render(_strings, "tray.startup.auth-required"));
                        RefreshTrayUi();
                    });
                    return;
                }

                var digest = StartupTaskModel.ComputeUnpackagedEnableDigest(exePath);
                var authResult = await ClearPendingOnFaultAsync(Task.Run(() => _authenticator.AuthenticateForOwnerProof(
                    parentHwnd,
                    StartupTaskModel.UnpackagedEnableAuthReason,
                    digest))).ConfigureAwait(false);
                if (!authResult.IsAuthenticated || authResult.Proof is null)
                {
                    EnqueueUi(() =>
                    {
                        _pendingAction = null;
                        _feedback = new TrayActionFeedback(
                            LocalizedAppStrings.Render(_strings, "tray.startup.auth-required"));
                        RefreshTrayUi();
                    });
                    return;
                }
                proof = authResult.Proof;
            }
            finally
            {
                EnqueueUi(() => _flyoutWindow?.EndOwnerAuthHosting());
            }
        }

        var result = await ClearPendingOnFaultAsync(_startupRegistration.ApplyToggleAsync(
            desiredEnabled: desiredEnabled,
            explicitUserOptIn: true,
            unpackagedExecutablePath: exePath,
            ownerAuthProof: proof)).ConfigureAwait(false);

        EnqueueUi(() =>
        {
            _pendingAction = null;
            _startupState = result.ResultingState;
            if (!result.Succeeded)
            {
                var actionTitle = result.Decision.SettingsUri is not null
                    ? LocalizedAppStrings.Render(_strings, "tray.action.open-startup-settings")
                    : null;
                _feedback = new TrayActionFeedback(
                    result.Decision.Message,
                    ActionTitle: actionTitle,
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
        // Throws on refusal so the tray, Settings and wizard callers can say the page did not open.
        if (!await Windows.System.Launcher.LaunchUriAsync(new Uri(StartupTaskModel.WindowsStartupSettingsUri)))
        {
            throw new InvalidOperationException("Windows Settings did not open.");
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
        server.Ready += OnOperatorServerReady;
        server.RequestPresented += OnOperatorRequestPresented;
        server.RequestDismissed += OnOperatorRequestDismissed;
        server.DesktopOpenNoticeReceived += OnDesktopOpenNoticeReceived;
        server.ConnectionClosed += OnOperatorConnectionClosed;
        server.ChannelAttacked += OnOperatorChannelAttacked;
        server.DesktopListsOutOfSyncChanged += OnDesktopListsOutOfSyncChanged;
    }

    private void UnbindOperatorPipeServer()
    {
        _promptProbeGate.OnConnectionReset();
        if (_boundOperatorServer is null)
        {
            return;
        }
        _boundOperatorServer.Ready -= OnOperatorServerReady;
        _boundOperatorServer.RequestPresented -= OnOperatorRequestPresented;
        _boundOperatorServer.RequestDismissed -= OnOperatorRequestDismissed;
        _boundOperatorServer.DesktopOpenNoticeReceived -= OnDesktopOpenNoticeReceived;
        _boundOperatorServer.ConnectionClosed -= OnOperatorConnectionClosed;
        _boundOperatorServer.ChannelAttacked -= OnOperatorChannelAttacked;
        _boundOperatorServer.DesktopListsOutOfSyncChanged -= OnDesktopListsOutOfSyncChanged;
        _boundOperatorServer = null;
    }

    private void OnOperatorServerReady() =>
        EnqueueUi(() => ObserveTask(FlushPendingDesktopListsAsync()));

    private void OnDesktopListsOutOfSyncChanged(bool outOfSync) =>
        EnqueueUi(() =>
        {
            _settingsBridge?.NotifyDesktopListsOutOfSyncChanged(DesktopListsOutOfSync);
            RefreshTrayUi();
        });

    private async Task FlushPendingDesktopListsAsync()
    {
        var server = _boundOperatorServer;
        if (server is null)
        {
            return;
        }
        var flushed = await _desktopListsSyncTracker
            .FlushPendingAsync(
                server,
                resolveFreshLists: ResolveFreshVerifiedDesktopListsAsync,
                writeTimeout: OperatorPipeServer.DefaultWriteTimeout)
            .ConfigureAwait(false);
        if (flushed)
        {
            EnqueueUi(() =>
            {
                _settingsBridge?.NotifyDesktopListsOutOfSyncChanged(DesktopListsOutOfSync);
                RefreshTrayUi();
            });
        }
    }

    private async Task<OperatorDesktopLists?> ResolveFreshVerifiedDesktopListsAsync(CancellationToken ct)
    {
        using var lease = _settingsWriterSlot.AcquireLease();
        if (lease is null)
        {
            return null;
        }
        var read = await lease.Writer.ReadSettingsWithSealAsync(ct).ConfigureAwait(false);
        if (!read.Ok || read.ParsedSettings is null || !read.SealVerification.AllowsFileDesktopAllows)
        {
            return null;
        }
        var enforced = DaemonEnvHandoffModel.UnionDesktopLists(
            read.EnforcedPermaban,
            _supervisor?.LastEnforcedPermaban ?? []);
        return DaemonSettingsWriter.BuildOperatorDesktopLists(read.ParsedSettings, enforced);
    }

    private void OnOperatorRequestPresented(OperatorRequest request) =>
        EnqueueUi(() =>
        {
            if (_promptFlow is null)
            {
                return;
            }
            if (request.Kind == OperatorPromptKind.Approval
                && request.Rememberable
                && !string.IsNullOrWhiteSpace(request.App))
            {
                var capturedGeneration = _promptProbeGate.BeginProbe(request.Id);
                ObserveTask(PresentDesktopRequestWithLiveSealProbeAsync(request, capturedGeneration));
                return;
            }
            var effects = _promptFlow.Present(request);
            ApplyPromptEffects(effects);
        });

    private async Task PresentDesktopRequestWithLiveSealProbeAsync(OperatorRequest request, long capturedGeneration)
    {
        var liveHealth = await ProbeLiveSealHealthAsync().ConfigureAwait(false);
        EnqueueUi(() =>
        {
            if (_disposed || _isShuttingDown || _promptFlow is null)
            {
                return;
            }
            if (!_promptProbeGate.TryCompleteProbe(request.Id, capturedGeneration))
            {
                return;
            }
            _liveSealStoreHealth = liveHealth;
            var effects = _promptFlow.Present(request);
            ApplyPromptEffects(effects);
        });
    }

    private Task<SealStoreHealthState> ProbeLiveSealHealthAsync() =>
        _liveSealProber.ProbeAsync(() => _supervisor?.CreateSealClient());

    private void OnOperatorRequestDismissed(string requestId, OperatorAbandonCause cause) =>
        EnqueueUi(() =>
        {
            _promptProbeGate.MarkDismissed(requestId);
            if (_promptFlow is null)
            {
                return;
            }
            var effects = _promptFlow.Dismissed(requestId, cause);
            ApplyPromptEffects(effects);
        });

    private void OnOperatorConnectionClosed(OperatorCloseReason reason) =>
        EnqueueUi(() =>
        {
            _promptProbeGate.OnConnectionReset();
            DismissActivePromptOnDisconnect();
            RefreshTrayUi();
        });

    private void DismissActivePromptOnDisconnect()
    {
        CancelActiveFactsResolution();
        if (_promptFlow is null)
        {
            return;
        }
        var effects = PromptFactsResolutionCoordinator.DismissActiveOnDisconnect(_promptFlow);
        if (effects.Count > 0)
        {
            ApplyPromptEffects(effects);
        }
    }

    private void OnDesktopOpenNoticeReceived(OperatorDesktopOpenNotice notice) =>
        EnqueueUi(() =>
        {
            ObserveTask(Task.Run(() => RecordNoticeUsage(notice.App)));
            var rawLabel = OperatorPromptModel.FormatWindowsCanonicalIdentity(notice.App) ?? notice.App;
            var toast = HostStringRenderer.FormatDesktopOpenNotice(_strings, rawLabel);
            _toastAdapter?.TryShow(toast);
            _feedback = new TrayActionFeedback(toast.Body);
            RefreshTrayUi();
        });

    private void OnOperatorChannelAttacked(string errorCode) =>
        EnqueueUi(() =>
        {
            var msg = LocalizedAppStrings.Render(_strings, "tray.feedback.channel-rejected");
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
                    ObserveTask(RunOwnerAuthenticationAsync(effect.Id, effect.AuthReason, effect.AuthChangeDigest));
                    break;

                case PromptUIEffectKind.CancelAuthentication:
                    CloseActiveModals(abandoned: false);
                    _flyoutWindow?.EndModalPrompt();
                    break;

                case PromptUIEffectKind.PersistAlwaysAllow when effect.Id is not null && effect.AppIdentity is not null:
                    ObserveTask(PersistAlwaysAllowAsync(effect.Id, effect.AppIdentity, effect.PersistGrant));
                    break;

                case PromptUIEffectKind.CancelPersistence:
                    CloseActiveModals(abandoned: false);
                    _flyoutWindow?.EndModalPrompt();
                    break;

                case PromptUIEffectKind.Answer when effect.Id is not null && effect.Answer is not null:
                    CloseActiveModals(abandoned: false);
                    _flyoutWindow?.EndModalPrompt();
                    ObserveTask(SendOperatorAnswerAsync(effect.Id, effect.Answer));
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
        if (_promptFlow is null)
        {
            return;
        }
        var cts = new CancellationTokenSource();
        var token = cts.Token;
        var prior = Interlocked.Exchange(ref _activeFactsCts, cts);
        if (prior is not null)
        {
            try
            {
                prior.Cancel();
            }
            catch (ObjectDisposedException)
            {
                // Ignore race with ReleaseFactsCts disposing prior.
            }
        }
        ObserveTask(ResolveFactsAndApplyAsync(requestId, appIdentity, cts, token));
    }

    private async Task ResolveFactsAndApplyAsync(
        string requestId,
        string appIdentity,
        CancellationTokenSource cts,
        CancellationToken token)
    {
        var queued = false;
        try
        {
            if (_promptFlow is null)
            {
                return;
            }
            var effects = await PromptFactsResolutionCoordinator.ResolveWithTimeoutAsync(
                _promptFlow,
                requestId,
                appIdentity,
                DesktopAppFactsResolver.ResolveAsync,
                PromptFactsResolutionCoordinator.DefaultFactsTimeout,
                token,
                dispatchFlowTransition: InvokeOnUiAsync).ConfigureAwait(false);
            if (token.IsCancellationRequested || effects.Count == 0)
            {
                return;
            }
            // The callback owns cts from here, so a cancel that arrives before it runs still reaches the token.
            queued = true;
            EnqueueUi(() =>
            {
                var cancelled = token.IsCancellationRequested;
                ReleaseFactsCts(cts);
                if (!cancelled)
                {
                    ApplyPromptEffects(effects);
                }
            });
        }
        finally
        {
            if (!queued)
            {
                ReleaseFactsCts(cts);
            }
        }
    }

    private void ReleaseFactsCts(CancellationTokenSource cts)
    {
        Interlocked.CompareExchange(ref _activeFactsCts, null, cts);
        cts.Dispose();
    }

    private void CancelActiveFactsResolution()
    {
        var cts = Interlocked.Exchange(ref _activeFactsCts, null);
        if (cts is null)
        {
            return;
        }
        try
        {
            cts.Cancel();
        }
        catch (ObjectDisposedException)
        {
            // Ignore race with ReleaseFactsCts disposing cts.
        }
    }

    private void ShowPromptModal(string requestId, PromptContent content)
    {
        // S14 invariant: always dismiss the tray flyout cleanly before presenting a modal prompt.
        _flyoutWindow?.BeginModalPrompt();
        CloseActiveModals(abandoned: false);

        if (content.Kind == OperatorPromptKind.Approval)
        {
            var modal = new ApprovalPromptWindow(requestId, content, _strings);
            _activeApprovalWindow = modal;
            modal.Activate();

            // S3: passive click-to-focus reminder toast only (zero Allow/Approve buttons).
            var reminder = OperatorPromptModel.BuildPendingApprovalReminderToast(content.Title, _strings);
            _toastAdapter?.TryShow(reminder);

            ObserveTask(WaitForApprovalDecisionAsync(requestId, modal));
            return;
        }

        var humanModal = new AwaitHumanWindow(requestId, content, _strings);
        _activeHumanWindow = humanModal;
        humanModal.Activate();
        ObserveTask(WaitForHumanDecisionAsync(requestId, humanModal));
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

        OwnerAuthProofResult proofResult;
        try
        {
            // Pass the approval modal's real Win32 HWND so Windows Hello / CredUI parents over it (S4).
            nint parentHwnd = 0;
            if (_activeApprovalWindow is { } modal)
            {
                parentHwnd = modal.WindowHandle;
                modal.BeginAuthenticating(LocalizedAppStrings.Render(_strings, "windows.prompt.waiting-verification"));
            }

            proofResult = await Task.Run(() =>
                _authenticator.AuthenticateForOwnerProof(parentHwnd, reason, changeDigest)).ConfigureAwait(false);
        }
        catch
        {
            // Fail closed so AuthenticationFinished always runs, denies the request, and closes the modal.
            proofResult = new OwnerAuthProofResult(OwnerAuthenticationResult.Failed, null);
        }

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

    private bool EvaluateAlwaysAllowOfferEnabled() =>
        AlwaysAllowOfferRuntimeGate.Evaluate(
            desktopAppsPaneWired: true,
            sealStoreHealth: _liveSealStoreHealth,
            isConfigReadOnly: _supervisor?.IsConfigReadOnly == true);

    private void OpenOrActivateSettingsWindow(SettingsWindowPane initialPane)
    {
        if (_disposed || _isShuttingDown)
        {
            return;
        }

        // S14 invariant: dismiss tray flyout cleanly before showing/focusing SettingsWindow.
        _flyoutWindow?.BeginModalPrompt();
        _flyoutWindow?.EndModalPrompt();

        if (_settingsWindow is { } existing)
        {
            existing.SelectPane(initialPane);
            existing.Activate();
            ObserveTask(existing.ReloadSnapshotIfCleanAsync());
            return;
        }

        var bridge = new SettingsHostBridge(
            getStrings: () => _strings,
            getLanguageCode: () => _languageCode,
            setLanguageCode: SetLanguageForUi,
            stateDirectory: _stateDirectory,
            selfIdentity: _selfIdentity,
            appVersion: _appVersion,
            startupMode: _packagingMode,
            isConfigReadOnly: () => _supervisor?.IsConfigReadOnly == true,
            desktopListsOutOfSync: () => DesktopListsOutOfSync,
            lastPersistWarningCode: () => LastPersistWarningCode,
            lastRollbackErrorCode: () => LastRollbackErrorCode,
            enforcedPermaban: () => _supervisor?.LastEnforcedPermaban ?? [],
            getDaemonState: () => _daemonState,
            getHelperState: () => _helperState,
            isServiceRegistered: () => _startupState is WindowsStartupState.Enabled or WindowsStartupState.EnabledByPolicy,
            getOperatorChannelState: () => (_boundOperatorServer?.IsReady == true, _boundOperatorServer is not null),
            queryStartupState: QueryStartupStateForUiAsync,
            applyStartupToggle: ApplyStartupToggleForSettingsAsync,
            openWindowsStartupSettings: _ => OpenWindowsSettingsUriAsync(StartupTaskModel.WindowsStartupSettingsUri),
            startDaemon: _ => StartDaemonActionAsync(),
            readSettings: ReadSettingsForUiAsync,
            probeSealStatus: ProbeSealStatusForUiAsync,
            writeSettings: WriteSettingsForUiAsync,
            resetKeyFamily: ResetTpmKeyFamilyForUiAsync,
            authenticateOwner: AuthenticateOwnerForUi,
            readUsage: () => _usageStore?.Read().Usage ?? DesktopAppUsage.Empty,
            repairUserConfig: RepairUserConfigCapabilitiesForUiAsync,
            openSetupWizard: review => EnqueueUi(() => OpenOrActivateWizardWindow(
                review ? WindowsWizardOpenMode.Review : WindowsWizardOpenMode.Resume)),
            commandLinkAdapter: _commandLinkAdapter,
            setupRecordAdapter: _setupRecordAdapter);

        var window = new SettingsWindow(bridge, initialPane);
        window.Closed += (_, _) =>
        {
            if (ReferenceEquals(_settingsWindow, window))
            {
                _settingsWindow = null;
                _settingsBridge = null;
            }
        };
        _settingsBridge = bridge;
        _settingsWindow = window;
        window.Activate();
    }

    private void OpenOrActivateWizardWindow(WindowsWizardOpenMode mode)
    {
        if (_disposed || _isShuttingDown)
        {
            return;
        }

        _flyoutWindow?.BeginModalPrompt();
        _flyoutWindow?.EndModalPrompt();

        if (_wizardWindow is { } existing)
        {
            existing.ReopenWithMode(mode);
            existing.Activate();
            return;
        }

        var bridge = new WizardHostBridge(
            getStrings: () => _strings,
            getLanguageCode: () => _languageCode,
            setLanguageCode: SetLanguageForUi,
            setupRecordAdapter: _setupRecordAdapter,
            commandLinkAdapter: _commandLinkAdapter,
            selfIdentity: _selfIdentity,
            startupMode: _packagingMode,
            isConfigReadOnly: () => _supervisor?.IsConfigReadOnly == true,
            getDaemonState: () => _daemonState,
            getOperatorChannelState: () => (_boundOperatorServer?.IsReady == true, _boundOperatorServer is not null),
            queryStartupState: QueryStartupStateForUiAsync,
            applyStartupToggle: ApplyStartupToggleForSettingsAsync,
            openWindowsStartupSettings: _ => OpenWindowsSettingsUriAsync(StartupTaskModel.WindowsStartupSettingsUri),
            startDaemon: _ => StartDaemonActionAsync(),
            readSettings: ReadSettingsForUiAsync,
            writeSettings: WriteSettingsForUiAsync,
            authenticateOwner: AuthenticateOwnerForUi,
            onSetupStateChanged: () => ObserveTask(RefreshSetupRecordStateAsync()));

        var window = new WizardWindow(bridge, mode);
        window.Closed += (_, _) =>
        {
            if (ReferenceEquals(_wizardWindow, window))
            {
                _wizardWindow = null;
                _wizardBridge = null;
            }
            ObserveTask(RefreshSetupRecordStateAsync());
        };
        _wizardBridge = bridge;
        _wizardWindow = window;
        window.Activate();
    }

    private async Task RefreshSetupRecordStateAsync()
    {
        try
        {
            var recordRead = await Task.Run(() => _setupRecordAdapter.ReadCurrent()).ConfigureAwait(false);
            var finishedLater = await Task.Run(() => _setupRecordAdapter.ReadFinishLaterFlag()).ConfigureAwait(false);
            EnqueueUi(() =>
            {
                _setupRecord = recordRead.State == SetupRecordReadState.Ok ? recordRead.Record : null;
                _setupRecordIgnoredReason = recordRead.State == SetupRecordReadState.Ignored ? recordRead.IgnoredReason : null;
                _wizardFinishedLater = finishedLater;
                RefreshTrayUi();
            });
        }
        catch
        {
            // Keep prior cached setup state on transient read error.
        }
    }

    private void SetLanguageForUi(string languageCode)
    {
        var normalized = string.Equals(languageCode, "es", StringComparison.OrdinalIgnoreCase) ? "es" : "en";
        _languageCode = normalized;
        _strings = LocalizedAppStrings.CreateForLanguage(normalized);
        _flyoutWindow?.SetStrings(_strings);
        _wizardBridge?.NotifyLanguageChanged();
        RefreshTrayUi();
    }

    private async Task<WindowsStartupState> QueryStartupStateForUiAsync(CancellationToken ct)
    {
        if (_startupRegistration is null)
        {
            return _startupState;
        }
        var state = await _startupRegistration.QueryStateAsync(ct).ConfigureAwait(false);
        EnqueueUi(() =>
        {
            _startupState = state;
            RefreshTrayUi();
        });
        return state;
    }

    private async Task<StartupApplyResult> ApplyStartupToggleForSettingsAsync(
        bool desiredEnabled,
        nint parentHwnd,
        CancellationToken ct)
    {
        if (_startupRegistration is null || _authenticator is null)
        {
            var unavailableDecision = StartupTaskModel.PlanToggle(_packagingMode, _startupState, desiredEnabled, strings: _strings);
            return new StartupApplyResult(false, _startupState, unavailableDecision, "msix-backend-unavailable");
        }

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
                var pathDecision = StartupTaskModel.PlanToggle(_packagingMode, _startupState, desiredEnabled, explicitUserOptIn: true, unpackagedExecutablePath: null, strings: _strings);
                return new StartupApplyResult(false, _startupState, pathDecision, "invalid-executable-path");
            }
            exePath = resolved.CanonicalPath;

            var digest = StartupTaskModel.ComputeUnpackagedEnableDigest(exePath);
            var authResult = await Task.Run(() => _authenticator.AuthenticateForOwnerProof(
                parentHwnd,
                StartupTaskModel.UnpackagedEnableAuthReason,
                digest), ct).ConfigureAwait(false);
            if (!authResult.IsAuthenticated || authResult.Proof is null)
            {
                var authDecision = StartupTaskModel.PlanToggle(_packagingMode, _startupState, desiredEnabled, explicitUserOptIn: true, unpackagedExecutablePath: exePath, ownerAuthProof: null, strings: _strings);
                return new StartupApplyResult(false, _startupState, authDecision, "owner-auth-required");
            }
            proof = authResult.Proof;
        }

        var result = await _startupRegistration.ApplyToggleAsync(
            desiredEnabled: desiredEnabled,
            explicitUserOptIn: true,
            unpackagedExecutablePath: exePath,
            ownerAuthProof: proof,
            ct: ct).ConfigureAwait(false);

        EnqueueUi(() =>
        {
            _startupState = result.ResultingState;
            RefreshTrayUi();
        });
        return result;
    }

    private OwnerAuthProofResult AuthenticateOwnerForUi(nint parentHwnd, string reason, string changeDigest)
    {
        if (_authenticator is null)
        {
            return new OwnerAuthProofResult(OwnerAuthenticationResult.Unavailable, null);
        }
        return _authenticator.AuthenticateForOwnerProof(parentHwnd, reason, changeDigest);
    }

    private async Task<(DaemonSettingsReadOutcome? Outcome, bool IsFallbackRead)> ReadSettingsForUiAsync(CancellationToken ct)
    {
        using var lease = _settingsWriterSlot.AcquireLease();
        if (lease is not null)
        {
            var read = await lease.Writer.ReadSettingsWithSealAsync(ct).ConfigureAwait(false);
            EnqueueUi(() => _liveSealStoreHealth = read.SealStoreHealth);
            return (read, !read.Ok);
        }

        var path = Path.Combine(_stateDirectory, "daemon-settings.json");
        var fileRead = WindowsPrivateSettingsFileStore.Default.ReadBounded(path, DaemonSettingsWriter.MaxSettingsFileBytes);
        if (!fileRead.Ok)
        {
            return (
                new DaemonSettingsReadOutcome(
                    Ok: false,
                    FileExists: fileRead.Exists,
                    RawBytes: null,
                    ParsedSettings: null,
                    SealVerification: DesktopSealVerification.Failed(DesktopSealFailureReason.KeychainUnreadable),
                    ScrubbedBaseline: new DaemonSettings { Version = DaemonSettings.VersionV2 },
                    SealStoreHealth: _supervisor?.LastSealStoreHealth ?? SealStoreHealthState.MissingOrUnreadableFailClosed,
                    SealKeyStrength: null,
                    StoreGeneration: null,
                    VerifiedPermaban: VerifiedPermabanSet.Empty,
                    UnverifiedPermaban: [],
                    EnforcedPermaban: _supervisor?.LastEnforcedPermaban ?? [],
                    ErrorCode: fileRead.ErrorCode ?? "file-read-failed"),
                IsFallbackRead: true);
        }
        if (!fileRead.Exists || fileRead.Bytes is null || fileRead.Bytes.Length == 0)
        {
            return (
                new DaemonSettingsReadOutcome(
                    Ok: true,
                    FileExists: fileRead.Exists,
                    RawBytes: fileRead.Exists ? (fileRead.Bytes ?? []) : null,
                    ParsedSettings: null,
                    SealVerification: DesktopSealVerification.NoAllowsToSeal,
                    ScrubbedBaseline: new DaemonSettings { Version = DaemonSettings.VersionV2 },
                    SealStoreHealth: _supervisor?.LastSealStoreHealth ?? SealStoreHealthState.MissingOrUnreadableFailClosed,
                    SealKeyStrength: null,
                    StoreGeneration: null,
                    VerifiedPermaban: VerifiedPermabanSet.Empty,
                    UnverifiedPermaban: [],
                    EnforcedPermaban: _supervisor?.LastEnforcedPermaban ?? [],
                    ErrorCode: null),
                IsFallbackRead: true);
        }

        var parsed = DaemonSettingsParser.Parse(fileRead.Bytes, DoctorFindingPlatform.Windows, _selfIdentity);
        return (
            new DaemonSettingsReadOutcome(
                Ok: parsed.IsSuccess,
                FileExists: true,
                RawBytes: fileRead.Bytes,
                ParsedSettings: parsed.Settings,
                SealVerification: DesktopSealVerification.Failed(DesktopSealFailureReason.KeychainUnreadable),
                ScrubbedBaseline: DaemonSettingsWriteModel.ScrubUnverifiedSettings(
                    parsed.Settings,
                    DesktopSealVerification.Failed(DesktopSealFailureReason.KeychainUnreadable)),
                SealStoreHealth: _supervisor?.LastSealStoreHealth ?? SealStoreHealthState.MissingOrUnreadableFailClosed,
                SealKeyStrength: null,
                StoreGeneration: null,
                VerifiedPermaban: VerifiedPermabanSet.Empty,
                UnverifiedPermaban: [],
                EnforcedPermaban: _supervisor?.LastEnforcedPermaban ?? [],
                ErrorCode: parsed.Error?.Code),
            IsFallbackRead: true);
    }

    private async Task<HelperSealStatusOutcome?> ProbeSealStatusForUiAsync(CancellationToken ct)
    {
        var sealClient = _supervisor?.CreateSealClient();
        if (sealClient is null)
        {
            return null;
        }
        return await sealClient.GetStatusAsync(ct).ConfigureAwait(false);
    }

    private Task<ConfigJsonRepairWriteResult> RepairUserConfigCapabilitiesForUiAsync(
        byte[]? expectedBeforeBytes,
        IReadOnlyList<string> ceiling,
        CapabilityRepairMode mode,
        OwnerAuthProof? ownerAuthProof,
        CancellationToken ct)
    {
        if (_supervisor?.IsConfigReadOnly == true)
        {
            return Task.FromResult(ConfigJsonRepairWriteResult.Fail("config-readonly"));
        }
        var defaultConfigPath = ConfigJsonRepairAdapter.ResolveDefaultUserConfigPath();
        if (string.IsNullOrWhiteSpace(defaultConfigPath))
        {
            return Task.FromResult(ConfigJsonRepairWriteResult.Fail("missing-config-root"));
        }
        var adapter = new ConfigJsonRepairAdapter(
            defaultConfigPath,
            isConfigReadOnlyProvider: () => _supervisor?.IsConfigReadOnly == true);
        return adapter.RepairCapabilitiesAsync(expectedBeforeBytes, ceiling, mode, ct, ownerAuthProof);
    }

    private async Task<SettingsSaveOutcome> WriteSettingsForUiAsync(
        byte[]? expectedBeforeBytes,
        DaemonSettings proposed,
        OwnerAuthProof? ownerProof,
        bool restartDaemon,
        CancellationToken ct)
    {
        // Item #5 / S10: Apply-time re-validation of changed storage paths (catches imported UNC/overlap paths
        // and junctions swapped between staging and Apply without blocking unrelated Applies on unchanged CLI paths).
        var baseline = SafeLogRevealAdapter.TryParseBaselineSettings(expectedBeforeBytes);
        var storageCheck = SafeLogRevealAdapter.ValidateProposedStorageSettingsForApply(
            proposed,
            fallbackLocalAppDataBrowxaiDir: _stateDirectory,
            baselineSettings: baseline);
        if (!storageCheck.Allowed)
        {
            return new SettingsSaveOutcome(
                DaemonSettingsWriteResult.Fail(storageCheck.ToUserFacingErrorCode()),
                DaemonRestarted: false,
                LivePushed: false);
        }

        using var lease = _settingsWriterSlot.AcquireLease();
        if (lease is null)
        {
            return new SettingsSaveOutcome(
                DaemonSettingsWriteResult.Fail("seal-client-unavailable"),
                DaemonRestarted: false,
                LivePushed: false);
        }

        var result = await lease.Writer
            .WriteSettingsAsync(expectedBeforeBytes, proposed, ownerProof, ct: ct)
            .ConfigureAwait(false);
        if (!result.Ok)
        {
            EnqueueUi(() =>
            {
                if (string.Equals(result.ErrorCode, "post-replace-dacl-rolled-back", StringComparison.Ordinal))
                {
                    LastRollbackErrorCode = result.ErrorCode;
                }
                RefreshTrayUi();
            });
            return new SettingsSaveOutcome(result, DaemonRestarted: false, LivePushed: false);
        }

        EnqueueUi(() =>
        {
            LastPersistWarningCode = result.WarningCode;
            LastRollbackErrorCode = null;
            RefreshTrayUi();
        });

        // Once WriteSettingsAsync succeeds on disk, isolate all post-write actions so a restart or
        // live-push failure NEVER reports "write failed" and instead reports Saved + restart-needed.
        var opServer = _boundOperatorServer;
        var postOutcome = await SettingsSavePostActionCoordinator.ExecuteAsync(
            restartDaemon: restartDaemon,
            isDaemonRunning: () => _daemonState.Status == DaemonRuntimeStatus.Running,
            isShuttingDown: () => _isShuttingDown || _disposed,
            stopDaemonAsync: StopDaemonActionAsync,
            startDaemonAsync: StartDaemonActionAsync,
            updatedDesktopLists: result.UpdatedDesktopLists,
            sendDesktopListsAsync: opServer is null ? null : opServer.SendDesktopListsAsync,
            syncTracker: _desktopListsSyncTracker,
            onSyncStateChanged: () => EnqueueUi(() =>
            {
                _settingsBridge?.NotifyDesktopListsOutOfSyncChanged(DesktopListsOutOfSync);
                RefreshTrayUi();
            }),
            sendTimeout: OperatorPipeServer.DefaultWriteTimeout,
            ct: ct).ConfigureAwait(false);

        return new SettingsSaveOutcome(
            result,
            DaemonRestarted: postOutcome.DaemonRestarted,
            LivePushed: postOutcome.LivePushed);
    }

    private async Task<SealResetResult> ResetTpmKeyFamilyForUiAsync(
        OwnerAuthProof ownerProof,
        TpmResetAuthorizationPlan plan,
        CancellationToken ct)
    {
        if (_supervisor?.IsConfigReadOnly == true)
        {
            return new SealResetResult(Ok: false, ErrorCode: "config-readonly");
        }
        var sealClient = _supervisor?.CreateSealClient();
        if (sealClient is null)
        {
            return new SealResetResult(Ok: false, ErrorCode: "seal-client-unavailable");
        }

        var result = await sealClient
            .ResetKeyFamilyAsync(ownerProof, plan, isConfigReadOnly: _supervisor?.IsConfigReadOnly == true, ct: ct)
            .ConfigureAwait(false);
        if (result.Ok && _daemonState.Status == DaemonRuntimeStatus.Running && !_isShuttingDown && !_disposed)
        {
            await StopDaemonActionAsync().ConfigureAwait(false);
            if (!_isShuttingDown && !_disposed)
            {
                await StartDaemonActionAsync().ConfigureAwait(false);
            }
        }
        return result;
    }

    private void RefreshSettingsWriter()
    {
        var sealClient = _supervisor?.CreateSealClient();
        if (sealClient is null)
        {
            _settingsWriterSlot.Swap(null);
            return;
        }
        var nextWriter = new DaemonSettingsWriter(
            stateDirectory: _stateDirectory,
            sealClient: sealClient,
            isConfigReadOnlyProvider: () => _supervisor?.IsConfigReadOnly == true,
            pathResolver: WindowsPathResolver.Default,
            windowsSelf: _selfIdentity,
            sharedWriteLock: _settingsWriterSlot.SharedWriteLock);
        // Never dispose a previous writer while a write is in flight; swap drains retired leases cleanly.
        _settingsWriterSlot.Swap(nextWriter);
    }

    private void RecordNoticeUsage(string appIdentity)
    {
        var store = _usageStore;
        if (store is null || string.IsNullOrWhiteSpace(appIdentity))
        {
            return;
        }
        var outcome = store.RecordUse(appIdentity, forceWrite: false);
        if (!outcome.Ok)
        {
            // Usage cache is advisory only; never fail an R5 open notice on usage write errors.
        }
    }

    private async Task PersistAlwaysAllowAsync(
        string requestId,
        string appIdentity,
        AlwaysAllowPersistGrant? persistGrant)
    {
        AlwaysAllowCoordinationOutcome outcome;
        try
        {
            using var lease = _settingsWriterSlot.AcquireLease();
            outcome = await AlwaysAllowPersistenceCoordinator
                .ExecuteAsync(
                    grant: persistGrant,
                    requestId: requestId,
                    appIdentity: appIdentity,
                    writer: lease?.Writer,
                    operatorSender: _boundOperatorServer,
                    usageStore: _usageStore,
                    effectivePermabanIds: _supervisor?.LastEnforcedPermaban,
                    syncTracker: _desktopListsSyncTracker,
                    sendDesktopListsTimeout: OperatorPipeServer.DefaultWriteTimeout)
                .ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            // Do not clear sync tracker on failure; only clear on confirmed delivery or clean daemon restart.
            outcome = new AlwaysAllowCoordinationOutcome(
                DesktopAlwaysAllowPersistResult.Failed,
                SentDesktopLists: false,
                RecordedUsage: false,
                ErrorCode: DaemonSettingsWriter.MapExceptionToValueFreeErrorCode(ex));
        }

        EnqueueUi(() =>
        {
            if (_promptFlow is null)
            {
                return;
            }
            LastPersistWarningCode = outcome.WarningCode;
            LastRollbackErrorCode = outcome.RolledBackToBackup ? outcome.ErrorCode : null;

            var effects = _promptFlow.PersistenceFinished(requestId, outcome.PersistResult);
            string? overrideNotice = null;
            if (outcome.RolledBackToBackup && !string.IsNullOrWhiteSpace(outcome.ErrorCode))
            {
                overrideNotice = HostStringRenderer.FormatInvalidSettingsProposal(_strings, outcome.ErrorCode);
            }
            else if (outcome.PersistResult == DesktopAlwaysAllowPersistResult.Saved && !string.IsNullOrWhiteSpace(outcome.WarningCode))
            {
                overrideNotice = HostStringRenderer.FormatInvalidSettingsProposal(_strings, outcome.WarningCode);
            }
            else if (outcome.PersistResult == DesktopAlwaysAllowPersistResult.Saved && outcome.DesktopListsOutOfSync)
            {
                overrideNotice = LocalizedAppStrings.Render(_strings, "settings-write.saved-after-restart");
            }

            if (overrideNotice is not null)
            {
                var adjusted = new List<PromptUIEffect>(effects.Count);
                foreach (var effect in effects)
                {
                    adjusted.Add(effect.Kind == PromptUIEffectKind.Notice
                        ? PromptUIEffect.FromNotice(overrideNotice)
                        : effect);
                }
                effects = adjusted;
            }
            ApplyPromptEffects(effects);
            _settingsBridge?.NotifyDesktopListsOutOfSyncChanged(DesktopListsOutOfSync);
            RefreshTrayUi();
        });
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
        _toastAdapter?.TryShow(new PassiveToastNotice(
            LocalizedAppStrings.Render(_strings, "tray.app-name"),
            safeNotice,
            ToastClickAction.None));
    }

    private void OnToastActivated(ToastClickAction action)
    {
        switch (action)
        {
            case ToastClickAction.FocusApprovalWindow:
                _activeApprovalWindow?.Activate();
                _activeHumanWindow?.Activate();
                break;
            case ToastClickAction.FocusApp:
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

    private void ObserveTask(Task task)
    {
        task.ContinueWith(
            static t =>
            {
                // Observe any faulted task exception cleanly so unobserved exceptions never terminate the host.
                var ignored = t.Exception;
                if (ignored is not null)
                {
                    ignored.Handle(static _ => true);
                }
            },
            CancellationToken.None,
            TaskContinuationOptions.OnlyOnFaulted | TaskContinuationOptions.ExecuteSynchronously,
            TaskScheduler.Default);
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
            var enqueued = _dispatcher.TryEnqueue(() =>
            {
                if (!_disposed)
                {
                    action();
                }
            });
            if (!enqueued)
            {
                // Dispatcher shutting down.
            }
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
    /// Deterministic teardown order: dismiss active prompts &amp; flyout, close modals, remove tray icon
    /// (<c>NIM_DELETE</c>), unregister toasts, stop daemon &amp; Job Object, release mutex.
    /// </summary>
    public async Task ShutdownAsync()
    {
        if (_isShuttingDown)
        {
            return;
        }
        _isShuttingDown = true;

        EnqueueUi(() =>
        {
            DismissActivePromptOnDisconnect();
            UnbindOperatorPipeServer();
            CloseActiveModals(abandoned: true);
            _wizardWindow?.Close();
            _wizardWindow = null;
            _wizardBridge = null;
            _settingsWindow?.Close();
            _settingsWindow = null;
            _flyoutWindow?.PrepareForShutdown();
            _flyoutWindow?.Close();
            _flyoutWindow = null;
        });

        _trayIcon?.Dispose();
        _trayIcon = null;

        _toastAdapter?.Dispose();
        _toastAdapter = null;

        _settingsWriterSlot.Dispose();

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
        _settingsWriterSlot.Dispose();
        _supervisor?.Dispose();
        _supervisor = null;
        _singleInstance?.Dispose();
        _singleInstance = null;
    }
}
