#nullable enable

using System;
using System.Collections.Generic;
using System.Linq;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;
using Browxai.App.Host;
using Browxai.App.Settings;
using Browxai.Core;
using Browxai.Platform.Windows;
using Microsoft.UI.Dispatching;
using Microsoft.UI.Windowing;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Automation.Peers;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Windows.ApplicationModel.DataTransfer;
using Windows.Graphics;
using Windows.System;
using WinRT.Interop;

namespace Browxai.App.Wizard;

/// <summary>
/// Single-instance WinUI 3 First-Run Experience Wizard window (RFC 0024 S11 to S13 parity;
/// RFC 0028 section 6.4, W4).
/// Uses the exact same flat solid <c>SolidBackgroundFillColorSecondaryBrush</c> shell as
/// <see cref="SettingsWindow"/> (zero Mica/Acrylic, zero WebView2), omits the macOS-only
/// <c>permissions</c> step cleanly (6 steps), scales from DIPs using
/// <c>Content.XamlRoot.RasterizationScale</c>, preserves keyboard focus on in-step actions,
/// routes widening <c>native-desktop</c> consent strictly through S4 + <see cref="OwnerAuthProof"/>
/// + compare-before-write, and presents an isolated <see cref="WizardExamplePromptDialog"/>.
/// </summary>
public sealed partial class WizardWindow : Window
{
    private const int TargetWidthDip = 680;
    private const int TargetHeightDip = 640;
    private const int MinWidthDip = 560;
    private const int MinHeightDip = 500;
    private const int WorkAreaMarginDip = 48;
    private const int MaxServicePollTicks = 15;

    private readonly IWizardHostBridge _bridge;
    private WindowsWizardOpenMode _openMode;
    private readonly Dictionary<string, Control> _stepFocusTargets = new(StringComparer.Ordinal);
    private readonly Microsoft.UI.Dispatching.DispatcherQueueTimer _servicePollTimer;

    private AppStrings _strings;
    private WizardLiveSnapshot? _snapshot;
    private WindowsWizardSessionState _session = WindowsWizardSessionState.Initial;
    private bool _hasInitializedSession;
    private readonly BusyRenderGate _busyGate = new();
    private bool _busy => _busyGate.IsBusy;
    private bool _dialogOpen;
    private bool _startingService;
    private int _servicePollTicks;
    private bool _loadFailed;
    private bool _closed;
    private double _lastAppliedScale;
    private XamlRoot? _subscribedXamlRoot;
    private string? _lastFocusedStepControlKey;
    private WindowsWizardTransition? _pendingRetryTransition;
    private bool _pendingRetryMoveFocusToHeading;
    private string? _pendingRetryFocusKey;

    public nint WindowHandle => WindowNative.GetWindowHandle(this);

    public WizardWindow(IWizardHostBridge bridge, WindowsWizardOpenMode openMode = WindowsWizardOpenMode.FirstLaunch)
    {
        ArgumentNullException.ThrowIfNull(bridge);
        _bridge = bridge;
        _openMode = openMode;
        _strings = bridge.Strings;
        InitializeComponent();

        _servicePollTimer = DispatcherQueue.CreateTimer();
        _servicePollTimer.Interval = TimeSpan.FromSeconds(2);
        _servicePollTimer.IsRepeating = true;
        _servicePollTimer.Tick += OnServicePollTick;

        _bridge.LanguageChanged += OnBridgeLanguageChanged;
        Closed += OnWindowClosed;

        ConfigureWindow();
        BindStaticChrome();
        ObserveUiTask(ReloadAndRenderAsync(initializeSession: true, moveFocusToHeading: true));
    }

    public void ReopenWithMode(WindowsWizardOpenMode mode)
    {
        _openMode = mode;
        BindStaticChrome();
        if (_snapshot is not null)
        {
            _session = WizardStateModel.OpenWizard(
                _snapshot.Facts,
                _snapshot.Record,
                mode,
                strings: _strings);
            _hasInitializedSession = true;
            RenderCurrentStep(moveFocusToHeading: true);
        }
        ObserveUiTask(ReloadAndRenderAsync(initializeSession: !_hasInitializedSession, moveFocusToHeading: true));
    }

    private void OnWindowClosed(object sender, WindowEventArgs args)
    {
        _closed = true;
        StopServicePolling();
        _bridge.LanguageChanged -= OnBridgeLanguageChanged;
        if (_subscribedXamlRoot is not null)
        {
            _subscribedXamlRoot.Changed -= OnXamlRootChanged;
            _subscribedXamlRoot = null;
        }
    }

    private void ConfigureWindow()
    {
        if (AppWindow.Presenter is OverlappedPresenter p)
        {
            p.IsResizable = true;
            p.IsMaximizable = false;
            p.IsMinimizable = true;
            p.IsAlwaysOnTop = false;
        }
        ApplyDpiAwareWindowSize(force: true);
    }

    private void OnRootGridLoaded(object sender, RoutedEventArgs e)
    {
        var root = Content?.XamlRoot ?? RootGrid.XamlRoot;
        if (root is not null && !ReferenceEquals(_subscribedXamlRoot, root))
        {
            if (_subscribedXamlRoot is not null)
            {
                _subscribedXamlRoot.Changed -= OnXamlRootChanged;
            }
            _subscribedXamlRoot = root;
            _subscribedXamlRoot.Changed += OnXamlRootChanged;
        }
        ApplyDpiAwareWindowSize(force: false);
    }

    private void OnXamlRootChanged(XamlRoot sender, XamlRootChangedEventArgs args)
    {
        ApplyDpiAwareWindowSize(force: false);
    }

    private void ApplyDpiAwareWindowSize(bool force)
    {
        if (_closed) return;
        var scale = ResolveCurrentDpiScale();
        if (!force && Math.Abs(scale - _lastAppliedScale) < 0.01)
        {
            return;
        }
        _lastAppliedScale = scale;

        var work = DisplayArea.GetFromWindowId(AppWindow.Id, DisplayAreaFallback.Primary).WorkArea;
        var marginPx = (int)Math.Round(WorkAreaMarginDip * scale);
        var minW = (int)Math.Round(MinWidthDip * scale);
        var minH = (int)Math.Round(MinHeightDip * scale);
        var targetW = (int)Math.Round(TargetWidthDip * scale);
        var targetH = (int)Math.Round(TargetHeightDip * scale);

        var maxW = Math.Max(320, work.Width - marginPx);
        var maxH = Math.Max(320, work.Height - marginPx);
        var width = Math.Clamp(targetW, Math.Min(minW, maxW), maxW);
        var height = Math.Clamp(targetH, Math.Min(minH, maxH), maxH);

        AppWindow.MoveAndResize(new RectInt32(
            work.X + Math.Max(0, (work.Width - width) / 2),
            work.Y + Math.Max(0, (work.Height - height) / 2),
            width,
            height));
    }

    private double ResolveCurrentDpiScale()
    {
        var xamlRoot = Content?.XamlRoot ?? RootGrid.XamlRoot;
        if (xamlRoot is { RasterizationScale: > 0 } root)
        {
            return Math.Clamp(root.RasterizationScale, 1.0, 4.0);
        }
        var hwnd = WindowHandle;
        if (hwnd != 0)
        {
            var dpi = GetDpiForWindow(hwnd);
            if (dpi >= 96)
            {
                return Math.Clamp(dpi / 96.0, 1.0, 4.0);
            }
        }
        return 1.0;
    }

    [DllImport("user32.dll", ExactSpelling = true)]
    private static extern uint GetDpiForWindow(nint hwnd);

    private void BindStaticChrome()
    {
        var titleKey = _openMode == WindowsWizardOpenMode.Review
            ? "windows.wizard.window-title-review"
            : "wizard.window.title";
        var windowTitle = LocalizedAppStrings.Render(_strings, titleKey);
        Title = windowTitle;
        AutomationProperties.SetName(StepScrollViewer, windowTitle);
        AutomationProperties.SetName(BackButton, LocalizedAppStrings.Render(_strings, "wizard.footer.back"));
        AutomationProperties.SetName(FinishLaterButton, LocalizedAppStrings.Render(_strings, "wizard.footer.finish-later"));
        AutomationProperties.SetName(SkipButton, LocalizedAppStrings.Render(_strings, "wizard.footer.skip"));
        AutomationProperties.SetName(NextButton, LocalizedAppStrings.Render(_strings, "wizard.footer.continue"));
        var retryText = LocalizedAppStrings.Render(_strings, "windows.wizard.write-retry");
        RetryWriteButton.Content = retryText;
        AutomationProperties.SetName(RetryWriteButton, retryText);
    }

    private void OnBridgeLanguageChanged()
    {
        _strings = _bridge.Strings;
        BindStaticChrome();
        if (_loadFailed && _snapshot is null)
        {
            RenderLoadFailedState();
            return;
        }
        RenderCurrentStep(moveFocusToHeading: false, preserveFocusKey: "welcome.language");
    }

    private void OnRootGridKeyDown(object sender, KeyRoutedEventArgs e)
    {
        if (e.Key != VirtualKey.Enter || _busy || _dialogOpen)
        {
            return;
        }
        if (NextButton.Visibility != Visibility.Visible || !NextButton.IsEnabled)
        {
            return;
        }
        if (IsInteractiveEnterOwner(e.OriginalSource as DependencyObject))
        {
            return;
        }
        e.Handled = true;
        OnNextClick(NextButton, new RoutedEventArgs());
    }

    private static bool IsInteractiveEnterOwner(DependencyObject? source)
    {
        var current = source;
        while (current is not null)
        {
            if (current is Button or ComboBox or ComboBoxItem or ToggleSwitch or CheckBox or TextBox)
            {
                return true;
            }
            current = Microsoft.UI.Xaml.Media.VisualTreeHelper.GetParent(current);
        }
        return false;
    }

    private async Task ReloadAndRenderAsync(
        bool initializeSession,
        bool moveFocusToHeading = false,
        string? preserveFocusKey = null)
    {
        SetBusy(true);
        try
        {
            if (!_hasInitializedSession && initializeSession && _snapshot is null)
            {
                StepPositionText.Text = string.Empty;
                StepTitleText.Text = LocalizedAppStrings.Render(_strings, "wizard.loading");
                AutomationProperties.SetName(StepHeadingHost, StepTitleText.Text);
                HideNavigationButtons();
            }
            var snap = await _bridge.LoadSnapshotAsync();
            _snapshot = snap;
            _loadFailed = false;
            if (snap.Facts.Daemon.Status == DaemonRuntimeStatus.Running)
            {
                _startingService = false;
                StopServicePolling();
            }
            if (initializeSession || !_hasInitializedSession)
            {
                _session = WizardStateModel.OpenWizard(snap.Facts, snap.Record, _openMode, strings: _strings);
                _hasInitializedSession = true;
            }
            RenderCurrentStep(moveFocusToHeading: moveFocusToHeading, preserveFocusKey: preserveFocusKey);
        }
        catch (Exception)
        {
            if (_snapshot is null)
            {
                _loadFailed = true;
                RenderLoadFailedState();
            }
            else
            {
                SetFooterFeedback(SettingsLocalizationModel.FormatUserFacingError(_strings, "generic"));
            }
        }
        finally
        {
            SetBusy(false);
        }
    }

    private void HideNavigationButtons()
    {
        BackButton.Visibility = Visibility.Collapsed;
        FinishLaterButton.Visibility = Visibility.Collapsed;
        SkipButton.Visibility = Visibility.Collapsed;
        NextButton.Visibility = Visibility.Collapsed;
    }

    private void RenderLoadFailedState()
    {
        _busyGate.NoteRender();
        StopServicePolling();
        _stepFocusTargets.Clear();
        HideNavigationButtons();
        RecordRepairInfoBar.IsOpen = false;
        RecordRepairInfoBar.Visibility = Visibility.Collapsed;
        ResumeInfoBar.IsOpen = false;
        ResumeInfoBar.Visibility = Visibility.Collapsed;
        ClearWriteErrorBanner();

        var errTitle = LocalizedAppStrings.Render(_strings, "windows.wizard.load-error.title");
        StepPositionText.Text = string.Empty;
        StepTitleText.Text = errTitle;
        AutomationProperties.SetName(StepHeadingHost, errTitle);

        StepContentPanel.Children.Clear();
        var stack = new StackPanel { Spacing = 10 };
        var body = LocalizedAppStrings.Render(_strings, "windows.wizard.load-error.body");
        stack.Children.Add(new TextBlock
        {
            Text = body,
            Style = SettingsUiHelpers.ResolveStyle("BodyTextBlockStyle"),
            TextWrapping = TextWrapping.Wrap,
        });

        var actionsRow = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 10 };
        var retryLabel = LocalizedAppStrings.Render(_strings, "windows.wizard.load-error.retry");
        var retryBtn = new Button
        {
            Content = retryLabel,
            MinHeight = 44,
            IsEnabled = !_busy,
            Style = SettingsUiHelpers.ResolveStyle("BrowxaiBrandButtonStyle"),
        };
        AutomationProperties.SetName(retryBtn, retryLabel);
        retryBtn.Click += (_, _) => ObserveUiTask(ReloadAndRenderAsync(initializeSession: true, moveFocusToHeading: true));
        RegisterFocusTarget("load-error.retry", retryBtn);
        actionsRow.Children.Add(retryBtn);

        var closeLabel = LocalizedAppStrings.Render(_strings, "wizard.done.close");
        var closeBtn = new Button
        {
            Content = closeLabel,
            MinHeight = 44,
        };
        AutomationProperties.SetName(closeBtn, closeLabel);
        closeBtn.Click += (_, _) => Close();
        RegisterFocusTarget("load-error.close", closeBtn);
        actionsRow.Children.Add(closeBtn);

        stack.Children.Add(actionsRow);
        StepContentPanel.Children.Add(SettingsUiHelpers.MakeFlatCard(stack, "CardBackgroundFillColorDefaultBrush"));

        SetFooterFeedback(string.Empty);
        RaiseLiveRegionChanged(StepHeadingHost);
        retryBtn.Focus(FocusState.Programmatic);
    }

    private void SetBusy(bool busy)
    {
        if (busy)
        {
            _busyGate.Enter();
        }
        else if (_busyGate.Exit() && !_closed)
        {
            // Step controls built during the operation were created disabled.
            if (_loadFailed && _snapshot is null) RenderLoadFailedState();
            else RenderCurrentStep();
        }
        if (!_closed) UpdateFooterInteractivity();
    }

    private void UpdateFooterInteractivity()
    {
        RetryWriteButton.IsEnabled = !_busy && _pendingRetryTransition is not null;
        if (_snapshot is null)
        {
            BackButton.IsEnabled = false;
            FinishLaterButton.IsEnabled = false;
            SkipButton.IsEnabled = false;
            NextButton.IsEnabled = false;
            return;
        }
        var vm = WizardStateModel.BuildViewModel(_session, _snapshot.Facts, _snapshot.Record, strings: _strings);
        BackButton.IsEnabled = !_busy && vm.Footer.CanGoBack;
        FinishLaterButton.IsEnabled = !_busy && vm.Footer.CanFinishLater;
        SkipButton.IsEnabled = !_busy && vm.Footer.CanSkip;
        NextButton.IsEnabled = !_busy && vm.Footer.CanGoNext;
    }

    private void RenderCurrentStep(bool moveFocusToHeading = false, string? preserveFocusKey = null)
    {
        if (_snapshot is null)
        {
            return;
        }
        _busyGate.NoteRender();

        var targetFocusKey = preserveFocusKey ?? _lastFocusedStepControlKey;
        var vm = WizardStateModel.BuildViewModel(_session, _snapshot.Facts, _snapshot.Record, strings: _strings);

        StepPositionText.Text = vm.Footer.PositionText;
        AutomationProperties.SetName(StepPositionText, vm.Footer.PositionText);
        StepTitleText.Text = vm.CurrentStepTitle;
        AutomationProperties.SetName(StepHeadingHost, $"{vm.Footer.PositionText}: {vm.CurrentStepTitle}");

        BindRecordRepairBanner(_snapshot.SetupRecordIgnoredReason);

        if (!string.IsNullOrWhiteSpace(vm.ResumeNotice))
        {
            ResumeInfoBar.Message = vm.ResumeNotice;
            ResumeInfoBar.IsOpen = true;
            ResumeInfoBar.Visibility = Visibility.Visible;
            AutomationProperties.SetName(ResumeInfoBar, vm.ResumeNotice);
        }
        else
        {
            ResumeInfoBar.IsOpen = false;
            ResumeInfoBar.Visibility = Visibility.Collapsed;
        }

        BackButton.Content = vm.Footer.BackTitle;
        FinishLaterButton.Content = vm.Footer.FinishLaterTitle;
        SkipButton.Content = vm.Footer.SkipTitle;
        NextButton.Content = vm.Footer.NextTitle;
        AutomationProperties.SetName(BackButton, vm.Footer.BackTitle);
        AutomationProperties.SetName(FinishLaterButton, vm.Footer.FinishLaterTitle);
        AutomationProperties.SetName(SkipButton, vm.Footer.SkipTitle);
        AutomationProperties.SetName(NextButton, vm.Footer.NextTitle);

        BackButton.Visibility = vm.Footer.CanGoBack ? Visibility.Visible : Visibility.Collapsed;
        FinishLaterButton.Visibility = vm.Footer.CanFinishLater ? Visibility.Visible : Visibility.Collapsed;
        SkipButton.Visibility = vm.Footer.CanSkip ? Visibility.Visible : Visibility.Collapsed;
        NextButton.Visibility = Visibility.Visible;
        UpdateFooterInteractivity();

        if (vm.CurrentStep != WindowsWizardStep.Service)
        {
            StopServicePolling();
        }

        _stepFocusTargets.Clear();
        StepContentPanel.Children.Clear();
        switch (vm.CurrentStep)
        {
            case WindowsWizardStep.Welcome:
                RenderWelcomeStep(vm);
                break;
            case WindowsWizardStep.Service:
                RenderServiceStep();
                break;
            case WindowsWizardStep.Clients:
                RenderClientsStep();
                break;
            case WindowsWizardStep.Consent:
                RenderConsentStep(vm);
                break;
            case WindowsWizardStep.Command:
                RenderCommandStep();
                break;
            case WindowsWizardStep.Done:
                RenderDoneStep(vm);
                break;
        }

        // A step with its own filled button leaves Next unfilled.
        if (_stepFocusTargets.ContainsKey("service.start") || _stepFocusTargets.ContainsKey("command.install-or-repair"))
        {
            NextButton.ClearValue(FrameworkElement.StyleProperty);
        }
        else
        {
            NextButton.Style = SettingsUiHelpers.ResolveStyle("BrowxaiBrandButtonStyle");
        }

        ApplyPostRenderFocus(moveFocusToHeading, targetFocusKey);
    }

    private void BindRecordRepairBanner(string? ignoredReason)
    {
        if (ignoredReason is "malformed" or "invalid")
        {
            var msg = LocalizedAppStrings.Render(_strings, "windows.wizard.record.corrupt-notice");
            RecordRepairInfoBar.Message = msg;
            RecordRepairInfoBar.IsOpen = true;
            RecordRepairInfoBar.Visibility = Visibility.Visible;
            AutomationProperties.SetName(RecordRepairInfoBar, msg);
        }
        else if (string.Equals(ignoredReason, "unsupported-version", StringComparison.Ordinal))
        {
            var msg = LocalizedAppStrings.Render(_strings, "windows.wizard.record.newer-version-notice");
            RecordRepairInfoBar.Message = msg;
            RecordRepairInfoBar.IsOpen = true;
            RecordRepairInfoBar.Visibility = Visibility.Visible;
            AutomationProperties.SetName(RecordRepairInfoBar, msg);
        }
        else
        {
            RecordRepairInfoBar.IsOpen = false;
            RecordRepairInfoBar.Visibility = Visibility.Collapsed;
        }
    }

    private void ApplyPostRenderFocus(bool moveFocusToHeading, string? targetFocusKey)
    {
        if (moveFocusToHeading)
        {
            _lastFocusedStepControlKey = null;
            RaiseLiveRegionChanged(StepPositionText);
            StepHeadingHost.Focus(FocusState.Programmatic);
            return;
        }

        if (!string.IsNullOrEmpty(targetFocusKey)
            && _stepFocusTargets.TryGetValue(targetFocusKey, out var control)
            && control.IsEnabled
            && control.Visibility == Visibility.Visible)
        {
            control.Focus(FocusState.Programmatic);
        }
    }

    private void RegisterFocusTarget(string key, Control control)
    {
        _stepFocusTargets[key] = control;
        control.GotFocus += (_, _) => _lastFocusedStepControlKey = key;
    }

    private static TextBlock CreateReservedFeedbackBlock(string? message, bool isWarning)
    {
        var safeText = string.IsNullOrWhiteSpace(message)
            ? string.Empty
            : OperatorPromptModel.SanitizeOneLine(message, 240);
        var tb = new TextBlock
        {
            Text = safeText,
            MinHeight = 36,
            Style = SettingsUiHelpers.ResolveStyle("CaptionTextBlockStyle"),
            Foreground = SettingsUiHelpers.ResolveBrush(
                isWarning && !string.IsNullOrEmpty(safeText)
                    ? "BrowxaiStatusWarningBrush"
                    : "TextFillColorSecondaryBrush"),
            TextWrapping = TextWrapping.Wrap,
        };
        AutomationProperties.SetLiveSetting(tb, AutomationLiveSetting.Polite);
        return tb;
    }

    private void SetFooterFeedback(string message)
    {
        FooterFeedbackText.Text = string.IsNullOrWhiteSpace(message)
            ? string.Empty
            : OperatorPromptModel.SanitizeOneLine(message, 220);
        if (!string.IsNullOrWhiteSpace(FooterFeedbackText.Text))
        {
            RaiseLiveRegionChanged(FooterFeedbackText);
        }
    }

    private void ShowWriteErrorBanner(string message)
    {
        var safe = OperatorPromptModel.SanitizeOneLine(message, 240);
        WriteErrorInfoBar.Message = safe;
        WriteErrorInfoBar.IsOpen = true;
        WriteErrorInfoBar.Visibility = Visibility.Visible;
        AutomationProperties.SetName(WriteErrorInfoBar, safe);
        RetryWriteButton.IsEnabled = !_busy && _pendingRetryTransition is not null;
        SetFooterFeedback(safe);
    }

    private void ClearWriteErrorBanner()
    {
        _pendingRetryTransition = null;
        WriteErrorInfoBar.IsOpen = false;
        WriteErrorInfoBar.Visibility = Visibility.Collapsed;
    }

    private static void RaiseLiveRegionChanged(UIElement element)
    {
        var peer = FrameworkElementAutomationPeer.FromElement(element);
        peer?.RaiseAutomationEvent(AutomationEvents.LiveRegionChanged);
    }

    private void StartServicePolling()
    {
        if (_closed) return;
        _servicePollTicks = 0;
        if (!_servicePollTimer.IsRunning)
        {
            _servicePollTimer.Start();
        }
    }

    private void StopServicePolling()
    {
        if (_servicePollTimer.IsRunning)
        {
            _servicePollTimer.Stop();
        }
        _servicePollTicks = 0;
    }

    private void OnServicePollTick(Microsoft.UI.Dispatching.DispatcherQueueTimer sender, object args)
    {
        if (_closed || _session.CurrentStep != WindowsWizardStep.Service)
        {
            StopServicePolling();
            return;
        }
        _servicePollTicks++;
        if (_servicePollTicks > MaxServicePollTicks)
        {
            _startingService = false;
            StopServicePolling();
            RenderCurrentStep(moveFocusToHeading: false);
            return;
        }
        if (!_busy)
        {
            ObserveUiTask(ReloadAndRenderAsync(initializeSession: false));
        }
    }

    private void RenderWelcomeStep(WindowsWizardViewModel vm)
    {
        StepContentPanel.Children.Add(new TextBlock
        {
            Text = LocalizedAppStrings.Render(_strings, "windows.wizard.welcome.summary"),
            Style = SettingsUiHelpers.ResolveStyle("BodyTextBlockStyle"),
            TextWrapping = TextWrapping.Wrap,
        });

        var langLabel = LocalizedAppStrings.Render(_strings, "wizard.welcome.language-label");
        var langCombo = new ComboBox { MinHeight = 44, MinWidth = 220 };
        AutomationProperties.SetName(langCombo, langLabel);
        langCombo.Items.Add(new ComboBoxItem { Content = LocalizedAppStrings.Render(_strings, "wizard.language.system"), Tag = WindowsWizardLanguageChoice.System });
        langCombo.Items.Add(new ComboBoxItem { Content = LocalizedAppStrings.Render(_strings, "wizard.language.english"), Tag = WindowsWizardLanguageChoice.English });
        langCombo.Items.Add(new ComboBoxItem { Content = LocalizedAppStrings.Render(_strings, "wizard.language.spanish"), Tag = WindowsWizardLanguageChoice.Spanish });
        langCombo.SelectedIndex = vm.SelectedLanguage switch
        {
            WindowsWizardLanguageChoice.English => 1,
            WindowsWizardLanguageChoice.Spanish => 2,
            _ => 0,
        };
        langCombo.SelectionChanged += (_, _) =>
        {
            if (langCombo.SelectedItem is ComboBoxItem { Tag: WindowsWizardLanguageChoice choice })
            {
                ObserveUiTask(HandleLanguageSelectedAsync(choice));
            }
        };
        RegisterFocusTarget("welcome.language", langCombo);

        var langStack = new StackPanel { Spacing = 6 };
        langStack.Children.Add(new TextBlock
        {
            Text = langLabel,
            Style = SettingsUiHelpers.ResolveStyle("BodyStrongTextBlockStyle"),
            TextWrapping = TextWrapping.Wrap,
        });
        langStack.Children.Add(langCombo);
        StepContentPanel.Children.Add(SettingsUiHelpers.MakeFlatCard(langStack, "CardBackgroundFillColorDefaultBrush"));
    }

    private void RenderServiceStep()
    {
        var snap = _snapshot!;
        var running = snap.Facts.Daemon.Status == DaemonRuntimeStatus.Running;
        var cardStack = new StackPanel { Spacing = 8 };
        cardStack.Children.Add(new TextBlock
        {
            Text = LocalizedAppStrings.Render(_strings, "wizard.service.card-title"),
            Style = SettingsUiHelpers.ResolveStyle("BodyStrongTextBlockStyle"),
            TextWrapping = TextWrapping.Wrap,
        });

        var statusKey = running
            ? "wizard.service.status.running"
            : _startingService
                ? "wizard.service.status.starting"
                : "wizard.service.status.not-running";
        cardStack.Children.Add(new TextBlock
        {
            Text = LocalizedAppStrings.Render(_strings, statusKey),
            Style = SettingsUiHelpers.ResolveStyle("BodyTextBlockStyle"),
            Foreground = SettingsUiHelpers.ResolveBrush(running ? "BrowxaiStatusActiveBrush" : "TextFillColorSecondaryBrush"),
            TextWrapping = TextWrapping.Wrap,
        });

        var detailText = running
            ? LocalizedAppStrings.Render(_strings, "wizard.service.detail.running")
            : _startingService
                ? LocalizedAppStrings.Render(_strings, "wizard.service.polling-note")
                : LocalizedAppStrings.Render(_strings, "wizard.service.detail.not-running");
        cardStack.Children.Add(new TextBlock
        {
            Text = detailText,
            Style = SettingsUiHelpers.ResolveStyle("CaptionTextBlockStyle"),
            Foreground = SettingsUiHelpers.ResolveBrush("TextFillColorSecondaryBrush"),
            TextWrapping = TextWrapping.Wrap,
        });

        if (!running)
        {
            var startTitle = LocalizedAppStrings.Render(
                _strings,
                _startingService ? "wizard.service.status.starting" : "wizard.service.action.start");
            var startBtn = new Button
            {
                Content = startTitle,
                MinHeight = 44,
                IsEnabled = !_busy && !_startingService,
                Style = SettingsUiHelpers.ResolveStyle("BrowxaiBrandButtonStyle"),
            };
            AutomationProperties.SetName(startBtn, startTitle);
            startBtn.Click += (_, _) =>
            {
                if (!_busy) ObserveUiTask(HandleStartServiceAsync());
            };
            RegisterFocusTarget("service.start", startBtn);
            cardStack.Children.Add(startBtn);

            cardStack.Children.Add(new TextBlock
            {
                Text = LocalizedAppStrings.Render(_strings, "windows.wizard.service.next-disabled-hint"),
                Style = SettingsUiHelpers.ResolveStyle("CaptionTextBlockStyle"),
                Foreground = SettingsUiHelpers.ResolveBrush("TextFillColorSecondaryBrush"),
                TextWrapping = TextWrapping.Wrap,
            });
        }

        var serviceFeedback = CreateReservedFeedbackBlock(_session.ServiceFeedback, isWarning: true);
        cardStack.Children.Add(serviceFeedback);
        if (!string.IsNullOrWhiteSpace(serviceFeedback.Text))
        {
            RaiseLiveRegionChanged(serviceFeedback);
        }
        StepContentPanel.Children.Add(SettingsUiHelpers.MakeFlatCard(cardStack, "CardBackgroundFillColorDefaultBrush"));

        // Optional Start at logon card (MSIX StartupTask or unpackaged Task Scheduler with opt-in + OwnerAuthProof).
        var startupPresentation = StartupTaskModel.MapState(snap.Facts.StartupMode, snap.Facts.StartupState, _busy, strings: _strings);
        var startupStack = new StackPanel { Spacing = 8 };
        var startupTitle = LocalizedAppStrings.Render(_strings, "tray.row.startup");
        startupStack.Children.Add(new TextBlock
        {
            Text = startupTitle,
            Style = SettingsUiHelpers.ResolveStyle("BodyStrongTextBlockStyle"),
            TextWrapping = TextWrapping.Wrap,
        });
        startupStack.Children.Add(new TextBlock
        {
            Text = LocalizedAppStrings.Render(_strings, "windows.wizard.service.startup-note"),
            Style = SettingsUiHelpers.ResolveStyle("CaptionTextBlockStyle"),
            Foreground = SettingsUiHelpers.ResolveBrush("TextFillColorSecondaryBrush"),
            TextWrapping = TextWrapping.Wrap,
        });
        var startupToggle = new ToggleSwitch
        {
            MinHeight = 44,
            IsOn = startupPresentation.IsEnabled,
            IsEnabled = !_busy && startupPresentation.ToggleInteractive,
            OnContent = LocalizedAppStrings.Render(_strings, "tray.a11y.toggle-on"),
            OffContent = LocalizedAppStrings.Render(_strings, "tray.a11y.toggle-off"),
        };
        AutomationProperties.SetName(startupToggle, startupTitle);
        startupToggle.Toggled += (_, _) => ObserveUiTask(HandleStartupToggledAsync(startupToggle.IsOn));
        RegisterFocusTarget("service.startup-toggle", startupToggle);
        startupStack.Children.Add(startupToggle);
        startupStack.Children.Add(new TextBlock
        {
            Text = OperatorPromptModel.SanitizeOneLine(startupPresentation.DetailText, 240),
            Style = SettingsUiHelpers.ResolveStyle("CaptionTextBlockStyle"),
            Foreground = SettingsUiHelpers.ResolveBrush("TextFillColorSecondaryBrush"),
            TextWrapping = TextWrapping.Wrap,
        });
        if (startupPresentation.Action == StartupRowActionKind.OpenWindowsStartupSettings)
        {
            var openTitle = LocalizedAppStrings.Render(_strings, "windows.settings.general.startup-open-windows");
            var openBtn = new Button { Content = openTitle, MinHeight = 44 };
            AutomationProperties.SetName(openBtn, openTitle);
            openBtn.Click += (_, _) => ObserveUiTask(HandleOpenStartupSettingsAsync());
            RegisterFocusTarget("service.startup-open-windows", openBtn);
            startupStack.Children.Add(openBtn);
        }
        StepContentPanel.Children.Add(SettingsUiHelpers.MakeFlatCard(startupStack, "CardBackgroundFillColorDefaultBrush"));
    }

    private void RenderClientsStep()
    {
        var snap = _snapshot!;
        StepContentPanel.Children.Add(new TextBlock
        {
            Text = LocalizedAppStrings.Render(_strings, "windows.wizard.clients.intro"),
            Style = SettingsUiHelpers.ResolveStyle("BodyTextBlockStyle"),
            TextWrapping = TextWrapping.Wrap,
        });

        if (_bridge.IsConfigReadOnly)
        {
            StepContentPanel.Children.Add(new TextBlock
            {
                Text = LocalizedAppStrings.Render(_strings, "windows.wizard.clients.disabled-readonly"),
                Style = SettingsUiHelpers.ResolveStyle("CaptionTextBlockStyle"),
                Foreground = SettingsUiHelpers.ResolveBrush("BrowxaiStatusWarningBrush"),
                TextWrapping = TextWrapping.Wrap,
            });
        }
        else if (string.IsNullOrEmpty(snap.BridgeExecutablePath))
        {
            StepContentPanel.Children.Add(new TextBlock
            {
                Text = LocalizedAppStrings.Render(_strings, "windows.wizard.clients.disabled-no-launcher"),
                Style = SettingsUiHelpers.ResolveStyle("CaptionTextBlockStyle"),
                Foreground = SettingsUiHelpers.ResolveBrush("BrowxaiStatusWarningBrush"),
                TextWrapping = TextWrapping.Wrap,
            });
        }

        var sortedClients = snap.McpClients
            .OrderByDescending(c => c.Detected)
            .ThenBy(c => c.Descriptor.DisplayName, StringComparer.Ordinal)
            .ToList();

        var hasUndetected = false;
        foreach (var client in sortedClients)
        {
            var stack = new StackPanel { Spacing = 6 };
            stack.Children.Add(new TextBlock
            {
                Text = OperatorPromptModel.SanitizeOneLine(client.Descriptor.DisplayName, 64),
                Style = SettingsUiHelpers.ResolveStyle("BodyStrongTextBlockStyle"),
                TextWrapping = TextWrapping.Wrap,
            });

            var isConnected = client.Status.Kind == McpClientConfigStatusKind.Connected;
            var isNotFound = !client.Detected || client.Status.Kind == McpClientConfigStatusKind.NotInstalled;
            if (isNotFound)
            {
                hasUndetected = true;
            }

            var statusKey = client.Status.Kind switch
            {
                McpClientConfigStatusKind.Connected => "windows.settings.mcp.status-connected",
                McpClientConfigStatusKind.NotInstalled => "windows.wizard.clients.status-not-found",
                McpClientConfigStatusKind.NotConnected => client.Detected
                    ? "first-run.client.not-added"
                    : "windows.wizard.clients.status-not-found",
                _ => "first-run.status.needs-attention",
            };
            stack.Children.Add(new TextBlock
            {
                Text = LocalizedAppStrings.Render(_strings, statusKey),
                Style = SettingsUiHelpers.ResolveStyle("CaptionTextBlockStyle"),
                Foreground = SettingsUiHelpers.ResolveBrush(
                    isConnected
                        ? "BrowxaiStatusActiveBrush"
                        : "TextFillColorSecondaryBrush"),
                TextWrapping = TextWrapping.Wrap,
            });

            // First-run wizard connects or updates only; Remove stays in Settings > MCP clients.
            if (!isConnected)
            {
                var isUpdate = client.Status.Kind is McpClientConfigStatusKind.DifferentPath
                    or McpClientConfigStatusKind.OwnServer;
                var btnKey = isUpdate ? "windows.settings.mcp.update" : "windows.settings.mcp.connect";
                var btnLabel = LocalizedAppStrings.Render(_strings, btnKey);
                var captured = client;
                var op = isUpdate ? McpConfigOperation.Update : McpConfigOperation.Add;
                var focusKey = $"clients.connect.{WizardHostBridge.ToClientSlug(captured.Descriptor.Id)}";
                var actionBtn = new Button
                {
                    Content = btnLabel,
                    MinHeight = 44,
                    IsEnabled = !_busy && !_bridge.IsConfigReadOnly && !string.IsNullOrEmpty(snap.BridgeExecutablePath),
                };
                AutomationProperties.SetName(actionBtn, $"{btnLabel} {captured.Descriptor.DisplayName}");
                actionBtn.Click += (_, _) =>
                {
                    if (_busy) return;
                    actionBtn.IsEnabled = false;
                    ObserveUiTask(HandleMcpClientActionAsync(captured, op, focusKey));
                };
                RegisterFocusTarget(focusKey, actionBtn);
                stack.Children.Add(actionBtn);
            }

            StepContentPanel.Children.Add(SettingsUiHelpers.MakeFlatCard(stack, "CardBackgroundFillColorDefaultBrush"));
        }

        if (hasUndetected)
        {
            var fallbackStack = new StackPanel { Spacing = 6 };
            fallbackStack.Children.Add(new TextBlock
            {
                Text = LocalizedAppStrings.Render(_strings, "windows.wizard.clients.terminal-fallback-title"),
                Style = SettingsUiHelpers.ResolveStyle("BodyStrongTextBlockStyle"),
                TextWrapping = TextWrapping.Wrap,
            });
            fallbackStack.Children.Add(new TextBlock
            {
                Text = LocalizedAppStrings.Render(_strings, "windows.wizard.clients.terminal-fallback-body"),
                Style = SettingsUiHelpers.ResolveStyle("CaptionTextBlockStyle"),
                Foreground = SettingsUiHelpers.ResolveBrush("TextFillColorSecondaryBrush"),
                TextWrapping = TextWrapping.Wrap,
            });
            const string terminalFallbackCmd = "claude mcp add --scope user browxai -- browxai bridge";
            fallbackStack.Children.Add(new TextBlock
            {
                Text = terminalFallbackCmd,
                IsTextSelectionEnabled = true,
                Style = SettingsUiHelpers.ResolveStyle("CaptionTextBlockStyle"),
                TextWrapping = TextWrapping.Wrap,
            });
            var copyLabel = LocalizedAppStrings.Render(_strings, "wizard.action.copy");
            var copyBtn = new Button
            {
                Content = copyLabel,
                MinHeight = 44,
            };
            AutomationProperties.SetName(copyBtn, copyLabel);
            AutomationProperties.SetHelpText(copyBtn, terminalFallbackCmd);
            copyBtn.Click += (_, _) => CopyTextToClipboard(terminalFallbackCmd, "clients.copy-fallback");
            RegisterFocusTarget("clients.copy-fallback", copyBtn);
            fallbackStack.Children.Add(copyBtn);
            StepContentPanel.Children.Add(SettingsUiHelpers.MakeFlatCard(fallbackStack, "CardBackgroundFillColorDefaultBrush"));
        }

        var clientsFeedback = CreateReservedFeedbackBlock(_session.ClientsFeedback, isWarning: true);
        StepContentPanel.Children.Add(clientsFeedback);
        if (!string.IsNullOrWhiteSpace(clientsFeedback.Text))
        {
            RaiseLiveRegionChanged(clientsFeedback);
        }
    }

    private void CopyTextToClipboard(string text, string focusKey)
    {
        try
        {
            var pkg = new DataPackage();
            pkg.SetText(text);
            Clipboard.SetContent(pkg);
            _session = _session with
            {
                ClientsFeedback = LocalizedAppStrings.Render(_strings, "wizard.action.copied"),
            };
            RenderCurrentStep(moveFocusToHeading: false, preserveFocusKey: focusKey);
        }
        catch (Exception)
        {
            SetFooterFeedback(SettingsLocalizationModel.FormatUserFacingError(_strings, "generic"));
        }
    }

    private void RenderConsentStep(WindowsWizardViewModel vm)
    {
        var defaultsStack = new StackPanel { Spacing = 4 };
        defaultsStack.Children.Add(new TextBlock
        {
            Text = LocalizedAppStrings.Render(_strings, "wizard.consent.defaults-title"),
            Style = SettingsUiHelpers.ResolveStyle("BodyStrongTextBlockStyle"),
            TextWrapping = TextWrapping.Wrap,
        });
        defaultsStack.Children.Add(new TextBlock
        {
            Text = LocalizedAppStrings.Render(_strings, "wizard.consent.defaults-summary"),
            Style = SettingsUiHelpers.ResolveStyle("CaptionTextBlockStyle"),
            Foreground = SettingsUiHelpers.ResolveBrush("TextFillColorSecondaryBrush"),
            TextWrapping = TextWrapping.Wrap,
        });
        StepContentPanel.Children.Add(SettingsUiHelpers.MakeFlatCard(defaultsStack, "CardBackgroundFillColorDefaultBrush"));

        var desktopTitle = LocalizedAppStrings.Render(_strings, "wizard.consent.desktop-title");
        var desktopStack = new StackPanel { Spacing = 6 };
        desktopStack.Children.Add(new TextBlock
        {
            Text = desktopTitle,
            Style = SettingsUiHelpers.ResolveStyle("BodyStrongTextBlockStyle"),
            TextWrapping = TextWrapping.Wrap,
        });
        desktopStack.Children.Add(new TextBlock
        {
            Text = LocalizedAppStrings.Render(_strings, "windows.wizard.consent.desktop-subtitle"),
            Style = SettingsUiHelpers.ResolveStyle("CaptionTextBlockStyle"),
            Foreground = SettingsUiHelpers.ResolveBrush("TextFillColorSecondaryBrush"),
            TextWrapping = TextWrapping.Wrap,
        });
        var desktopToggle = new ToggleSwitch
        {
            MinHeight = 44,
            IsOn = vm.ConsentDesktopAppsSwitchOn,
            IsEnabled = !_busy && !_bridge.IsConfigReadOnly,
            OnContent = LocalizedAppStrings.Render(_strings, "tray.a11y.toggle-on"),
            OffContent = LocalizedAppStrings.Render(_strings, "tray.a11y.toggle-off"),
        };
        AutomationProperties.SetName(desktopToggle, desktopTitle);
        desktopToggle.Toggled += (_, _) => ObserveUiTask(HandleDraftDesktopAppsChangedAsync(desktopToggle.IsOn));
        RegisterFocusTarget("consent.desktop-toggle", desktopToggle);
        desktopStack.Children.Add(desktopToggle);
        desktopStack.Children.Add(new TextBlock
        {
            Text = LocalizedAppStrings.Render(_strings, "windows.wizard.consent.applies-on-continue"),
            Style = SettingsUiHelpers.ResolveStyle("CaptionTextBlockStyle"),
            Foreground = SettingsUiHelpers.ResolveBrush("TextFillColorSecondaryBrush"),
            TextWrapping = TextWrapping.Wrap,
        });
        if (!string.IsNullOrWhiteSpace(vm.RecordedConsentLabel))
        {
            desktopStack.Children.Add(new TextBlock
            {
                Text = vm.RecordedConsentLabel,
                Style = SettingsUiHelpers.ResolveStyle("CaptionTextBlockStyle"),
                Foreground = SettingsUiHelpers.ResolveBrush("BrowxaiStatusActiveBrush"),
                TextWrapping = TextWrapping.Wrap,
            });
        }
        StepContentPanel.Children.Add(SettingsUiHelpers.MakeFlatCard(desktopStack, "CardBackgroundFillColorDefaultBrush"));

        var approvalsStack = new StackPanel { Spacing = 6 };
        approvalsStack.Children.Add(new TextBlock
        {
            Text = LocalizedAppStrings.Render(_strings, "wizard.consent.approvals-title"),
            Style = SettingsUiHelpers.ResolveStyle("BodyStrongTextBlockStyle"),
            TextWrapping = TextWrapping.Wrap,
        });
        approvalsStack.Children.Add(new TextBlock
        {
            Text = LocalizedAppStrings.Render(_strings, "wizard.consent.approvals-line-1"),
            Style = SettingsUiHelpers.ResolveStyle("CaptionTextBlockStyle"),
            Foreground = SettingsUiHelpers.ResolveBrush("TextFillColorSecondaryBrush"),
            TextWrapping = TextWrapping.Wrap,
        });
        approvalsStack.Children.Add(new TextBlock
        {
            Text = LocalizedAppStrings.Render(_strings, "windows.wizard.consent.approvals-line-2"),
            Style = SettingsUiHelpers.ResolveStyle("CaptionTextBlockStyle"),
            Foreground = SettingsUiHelpers.ResolveBrush("TextFillColorSecondaryBrush"),
            TextWrapping = TextWrapping.Wrap,
        });
        var exampleBtnTitle = LocalizedAppStrings.Render(_strings, "wizard.consent.show-example");
        var exampleBtn = new Button
        {
            Content = exampleBtnTitle,
            MinHeight = 44,
            IsEnabled = !_busy && !_dialogOpen,
        };
        AutomationProperties.SetName(exampleBtn, exampleBtnTitle);
        exampleBtn.Click += (_, _) => ObserveUiTask(ShowExamplePromptAsync());
        RegisterFocusTarget("consent.show-example", exampleBtn);
        approvalsStack.Children.Add(exampleBtn);
        StepContentPanel.Children.Add(SettingsUiHelpers.MakeFlatCard(approvalsStack, "CardBackgroundFillColorDefaultBrush"));

        var consentFeedback = CreateReservedFeedbackBlock(_session.ConsentFeedback, isWarning: true);
        StepContentPanel.Children.Add(consentFeedback);
        if (!string.IsNullOrWhiteSpace(consentFeedback.Text))
        {
            RaiseLiveRegionChanged(consentFeedback);
        }
    }

    private void RenderCommandStep()
    {
        var inspect = _snapshot!.CommandInspection;
        var cardStack = new StackPanel { Spacing = 8 };
        cardStack.Children.Add(new TextBlock
        {
            Text = LocalizedAppStrings.Render(_strings, "windows.wizard.command.headline"),
            Style = SettingsUiHelpers.ResolveStyle("BodyStrongTextBlockStyle"),
            TextWrapping = TextWrapping.Wrap,
        });

        var summaryKey = inspect.Kind switch
        {
            WindowsCommandLinkStatusKind.AppExecutionAliasReady => "windows.wizard.command.status-alias",
            WindowsCommandLinkStatusKind.UserBinShimReady => "windows.wizard.command.status-user-bin",
            WindowsCommandLinkStatusKind.UserBinShimNeedsRepair => "windows.wizard.command.needs-repair",
            WindowsCommandLinkStatusKind.CanInstallUserBinShim => "windows.wizard.command.can-install",
            WindowsCommandLinkStatusKind.Shadowed => "windows.wizard.command.shadowed-summary",
            _ => "windows.wizard.command.unavailable",
        };
        cardStack.Children.Add(new TextBlock
        {
            Text = LocalizedAppStrings.Render(_strings, summaryKey),
            Style = SettingsUiHelpers.ResolveStyle("BodyTextBlockStyle"),
            Foreground = SettingsUiHelpers.ResolveBrush(
                inspect.CommandOnPath ? "BrowxaiStatusActiveBrush" : "TextFillColorSecondaryBrush"),
            TextWrapping = TextWrapping.Wrap,
        });

        if (!string.IsNullOrWhiteSpace(inspect.WarningCode))
        {
            cardStack.Children.Add(new TextBlock
            {
                Text = SettingsLocalizationModel.FormatUserFacingError(_strings, inspect.WarningCode),
                Style = SettingsUiHelpers.ResolveStyle("CaptionTextBlockStyle"),
                Foreground = SettingsUiHelpers.ResolveBrush("BrowxaiStatusWarningBrush"),
                TextWrapping = TextWrapping.Wrap,
            });
        }

        if (inspect.Kind == WindowsCommandLinkStatusKind.Shadowed)
        {
            cardStack.Children.Add(new TextBlock
            {
                Text = LocalizedAppStrings.Render(_strings, "wizard.command.step.shadowed-detail"),
                Style = SettingsUiHelpers.ResolveStyle("CaptionTextBlockStyle"),
                Foreground = SettingsUiHelpers.ResolveBrush("TextFillColorSecondaryBrush"),
                TextWrapping = TextWrapping.Wrap,
            });
        }
        else if (inspect.Kind is WindowsCommandLinkStatusKind.CanInstallUserBinShim
                 or WindowsCommandLinkStatusKind.UserBinShimNeedsRepair)
        {
            var isRepair = inspect.Kind == WindowsCommandLinkStatusKind.UserBinShimNeedsRepair;
            var actionTitle = LocalizedAppStrings.Render(
                _strings,
                isRepair ? "windows.wizard.command.action-repair" : "wizard.command.action.install");
            var installBtn = new Button
            {
                Content = actionTitle,
                MinHeight = 44,
                IsEnabled = !_busy,
                Style = SettingsUiHelpers.ResolveStyle("BrowxaiBrandButtonStyle"),
            };
            AutomationProperties.SetName(installBtn, actionTitle);
            installBtn.Click += (_, _) =>
            {
                if (_busy) return;
                installBtn.IsEnabled = false;
                ObserveUiTask(HandleInstallOrRepairCommandLinkAsync(isRepair));
            };
            RegisterFocusTarget("command.install-or-repair", installBtn);
            cardStack.Children.Add(installBtn);
        }

        var cmdFeedback = CreateReservedFeedbackBlock(_session.CommandFeedback, isWarning: false);
        cardStack.Children.Add(cmdFeedback);
        if (!string.IsNullOrWhiteSpace(cmdFeedback.Text))
        {
            RaiseLiveRegionChanged(cmdFeedback);
        }

        StepContentPanel.Children.Add(SettingsUiHelpers.MakeFlatCard(cardStack, "CardBackgroundFillColorDefaultBrush"));
    }

    private void RenderDoneStep(WindowsWizardViewModel vm)
    {
        StepContentPanel.Children.Add(new TextBlock
        {
            Text = vm.DoneSubtitle,
            Style = SettingsUiHelpers.ResolveStyle("BodyTextBlockStyle"),
            TextWrapping = TextWrapping.Wrap,
        });

        foreach (var item in vm.OpenItems)
        {
            var stack = new StackPanel { Spacing = 6 };
            stack.Children.Add(new TextBlock
            {
                Text = OperatorPromptModel.SanitizeOneLine(item.Title, 120),
                Style = SettingsUiHelpers.ResolveStyle("BodyStrongTextBlockStyle"),
                TextWrapping = TextWrapping.Wrap,
            });
            stack.Children.Add(new TextBlock
            {
                Text = OperatorPromptModel.SanitizeOneLine(item.Body, 240),
                Style = SettingsUiHelpers.ResolveStyle("CaptionTextBlockStyle"),
                Foreground = SettingsUiHelpers.ResolveBrush("TextFillColorSecondaryBrush"),
                TextWrapping = TextWrapping.Wrap,
            });
            var capturedStep = item.Step;
            var jumpBtn = new Button
            {
                Content = item.ActionTitle,
                MinHeight = 44,
                IsEnabled = !_busy,
            };
            AutomationProperties.SetName(jumpBtn, item.ActionTitle);
            jumpBtn.Click += (_, _) => ObserveUiTask(HandleJumpToStepAsync(capturedStep));
            RegisterFocusTarget($"done.jump.{capturedStep}", jumpBtn);
            stack.Children.Add(jumpBtn);
            StepContentPanel.Children.Add(SettingsUiHelpers.MakeFlatCard(stack, "CardBackgroundFillColorDefaultBrush"));
        }

        var reviewTitle = LocalizedAppStrings.Render(_strings, "wizard.done.review-setup");
        var reviewBtn = new Button
        {
            Content = reviewTitle,
            MinHeight = 44,
            IsEnabled = !_busy,
        };
        AutomationProperties.SetName(reviewBtn, reviewTitle);
        reviewBtn.Click += (_, _) => ObserveUiTask(HandleReviewSetupAsync());
        RegisterFocusTarget("done.review", reviewBtn);
        StepContentPanel.Children.Add(reviewBtn);
    }

    private async Task<bool> ApplyTransitionAsync(
        WindowsWizardTransition transition,
        bool moveFocusToHeading = false,
        string? preserveFocusKey = null)
    {
        var remainingUpdate = transition.Effect.RecordUpdate;
        if (remainingUpdate is { } update)
        {
            var write = await _bridge.WriteRecordUpdateAsync(update);
            if (!write.Ok)
            {
                _pendingRetryTransition = transition;
                _pendingRetryMoveFocusToHeading = moveFocusToHeading;
                _pendingRetryFocusKey = preserveFocusKey;
                ShowWriteErrorBanner(LocalizedAppStrings.Render(_strings, "windows.wizard.write-error"));
                UpdateFooterInteractivity();
                return false;
            }
            if (_snapshot is not null)
            {
                _snapshot = _snapshot with
                {
                    Record = write.Record,
                    SetupRecordIgnoredReason = null,
                };
            }
        }

        if (transition.Effect.SetFinishLaterFlag is { } flag)
        {
            var flagOk = await _bridge.SetFinishLaterFlagAsync(flag);
            if (!flagOk)
            {
                _pendingRetryTransition = transition with
                {
                    Effect = transition.Effect with { RecordUpdate = null },
                };
                _pendingRetryMoveFocusToHeading = moveFocusToHeading;
                _pendingRetryFocusKey = preserveFocusKey;
                ShowWriteErrorBanner(LocalizedAppStrings.Render(_strings, "windows.wizard.write-error"));
                UpdateFooterInteractivity();
                return false;
            }
        }

        ClearWriteErrorBanner();
        SetFooterFeedback(string.Empty);
        _session = transition.State;
        if (transition.Effect.ShouldClose)
        {
            Close();
            return true;
        }
        // Here, so a saved language also takes effect when the write succeeds on Retry.
        if (WizardStateModel.LanguageToApply(transition.Effect) is { } language)
        {
            _bridge.ApplyLanguageSelection(language);
        }
        RenderCurrentStep(moveFocusToHeading: moveFocusToHeading, preserveFocusKey: preserveFocusKey);
        return true;
    }

    private async Task<bool> ApplyExclusiveAsync(
        WindowsWizardTransition transition,
        bool moveFocusToHeading = false,
        string? preserveFocusKey = null)
    {
        SetBusy(true);
        try
        {
            return await ApplyTransitionAsync(transition, moveFocusToHeading, preserveFocusKey);
        }
        catch (Exception)
        {
            ShowWriteErrorBanner(LocalizedAppStrings.Render(_strings, "windows.wizard.write-error"));
            return false;
        }
        finally
        {
            SetBusy(false);
        }
    }

    private async Task HandleOpenStartupSettingsAsync()
    {
        try
        {
            await _bridge.OpenWindowsStartupSettingsAsync();
        }
        catch (Exception)
        {
            SetFooterFeedback(SettingsLocalizationModel.FormatUserFacingError(_strings, "generic"));
        }
    }

    private async void OnRetryWriteClick(object sender, RoutedEventArgs e)
    {
        try
        {
            if (_busy || _pendingRetryTransition is null) return;
            var retryTransition = _pendingRetryTransition;
            var retryMoveHeading = _pendingRetryMoveFocusToHeading;
            var retryFocusKey = _pendingRetryFocusKey;
            SetBusy(true);
            try
            {
                await ApplyTransitionAsync(retryTransition, moveFocusToHeading: retryMoveHeading, preserveFocusKey: retryFocusKey);
            }
            finally
            {
                SetBusy(false);
            }
        }
        catch (Exception)
        {
            ShowWriteErrorBanner(LocalizedAppStrings.Render(_strings, "windows.wizard.write-error"));
        }
    }

    private async Task HandleLanguageSelectedAsync(WindowsWizardLanguageChoice choice)
    {
        if (_busy)
        {
            RenderCurrentStep(preserveFocusKey: "welcome.language");
            return;
        }
        var at = SetupRecordModel.FormatStamp(DateTimeOffset.UtcNow);
        var tr = WizardStateModel.SelectLanguage(_session, choice, at);
        if (!await ApplyExclusiveAsync(tr, preserveFocusKey: "welcome.language"))
        {
            RenderCurrentStep(preserveFocusKey: "welcome.language");
        }
    }

    private async Task HandleStartServiceAsync()
    {
        _startingService = true;
        _session = _session with { ServiceFeedback = null };
        RenderCurrentStep(moveFocusToHeading: false, preserveFocusKey: "service.start");
        StartServicePolling();
        SetBusy(true);
        try
        {
            var result = await _bridge.StartOrRestartDaemonAsync();
            var failureKey = DaemonStartFeedbackModel.FailureKey(result);
            _startingService = false;
            if (result == DaemonStartResult.Started)
            {
                StopServicePolling();
            }
            _session = _session with
            {
                ServiceFeedback = failureKey is null ? null : LocalizedAppStrings.Render(_strings, failureKey),
            };
            await ReloadAndRenderAsync(initializeSession: false, preserveFocusKey: "service.start");
        }
        catch (Exception)
        {
            _startingService = false;
            StopServicePolling();
            _session = _session with
            {
                ServiceFeedback = LocalizedAppStrings.Render(_strings, "tray.feedback.service-start-failed"),
            };
            RenderCurrentStep(moveFocusToHeading: false, preserveFocusKey: "service.start");
        }
        finally
        {
            SetBusy(false);
        }
    }

    private async Task HandleStartupToggledAsync(bool desiredEnabled)
    {
        if (_snapshot is null) return;
        if (_busy)
        {
            RenderCurrentStep(preserveFocusKey: "service.startup-toggle");
            return;
        }
        SetBusy(true);
        try
        {
            if (desiredEnabled && _bridge.StartupMode == StartupRegistrationMode.UnpackagedTaskScheduler)
            {
                var confirmed = await ConfirmUnpackagedStartupConsentAsync();
                if (!confirmed)
                {
                    RenderCurrentStep(moveFocusToHeading: false, preserveFocusKey: "service.startup-toggle");
                    return;
                }
            }
            var result = await _bridge.ApplyStartupToggleAsync(desiredEnabled, WindowHandle);
            _session = _session with
            {
                ServiceFeedback = result.Succeeded
                    ? null
                    : !string.IsNullOrWhiteSpace(result.ErrorCode)
                        ? SettingsLocalizationModel.FormatUserFacingError(_strings, result.ErrorCode)
                        : OperatorPromptModel.SanitizeOneLine(result.Decision.Message, 240),
            };
            await ReloadAndRenderAsync(initializeSession: false, preserveFocusKey: "service.startup-toggle");
        }
        catch (Exception)
        {
            _session = _session with
            {
                ServiceFeedback = SettingsLocalizationModel.FormatUserFacingError(_strings, "task-scheduler-register-failed"),
            };
            RenderCurrentStep(moveFocusToHeading: false, preserveFocusKey: "service.startup-toggle");
        }
        finally
        {
            SetBusy(false);
        }
    }

    private async Task<bool> ConfirmUnpackagedStartupConsentAsync()
    {
        if (_dialogOpen || RootGrid.XamlRoot is null) return false;
        _dialogOpen = true;
        try
        {
            var title = LocalizedAppStrings.Render(_strings, "windows.settings.general.startup-consent-title");
            var dialog = new ContentDialog
            {
                XamlRoot = RootGrid.XamlRoot,
                Title = title,
                Content = new TextBlock
                {
                    Text = LocalizedAppStrings.Render(_strings, "windows.settings.general.startup-consent-body"),
                    TextWrapping = TextWrapping.Wrap,
                },
                PrimaryButtonText = LocalizedAppStrings.Render(_strings, "windows.settings.general.startup-consent-confirm"),
                CloseButtonText = LocalizedAppStrings.Render(_strings, "settings-write.sheet.cancel"),
                PrimaryButtonStyle = SettingsUiHelpers.ResolveStyle("BrowxaiBrandButtonStyle"),
                CloseButtonStyle = SettingsUiHelpers.ResolveStyle("BrowxaiDialogButtonStyle"),
                DefaultButton = ContentDialogButton.Close,
                Background = SettingsUiHelpers.ResolveBrush("SolidBackgroundFillColorSecondaryBrush"),
                BorderBrush = SettingsUiHelpers.ResolveBrush("CardStrokeColorDefaultBrush"),
                BorderThickness = new Thickness(1),
            };
            AutomationProperties.SetName(dialog, title);
            return await dialog.ShowAsync() == ContentDialogResult.Primary;
        }
        finally { _dialogOpen = false; }
    }

    private async Task HandleMcpClientActionAsync(McpClientInspectionOutcome client, McpConfigOperation op, string focusKey)
    {
        if (_busy) return;
        SetBusy(true);
        try
        {
            var res = await _bridge.ApplyMcpClientOperationAsync(client.Descriptor.Id, op, client.ContentSha256Hex);
            var slug = WizardHostBridge.ToClientSlug(client.Descriptor.Id);
            if (res.Ok)
            {
                var nextSelected = _session.Draft.SelectedClients.Append(slug).Distinct(StringComparer.Ordinal).ToList();
                var tr = WizardStateModel.UpdateSelectedClients(_session, nextSelected, SetupRecordModel.FormatStamp(DateTimeOffset.UtcNow));
                await ApplyTransitionAsync(tr, moveFocusToHeading: false, preserveFocusKey: focusKey);
            }
            _session = _session with
            {
                ClientsFeedback = res.Ok
                    ? null
                    : SettingsLocalizationModel.FormatUserFacingError(_strings, res.ErrorCode ?? "write-failed"),
            };
            await ReloadAndRenderAsync(initializeSession: false, preserveFocusKey: focusKey);
        }
        catch (Exception)
        {
            _session = _session with
            {
                ClientsFeedback = SettingsLocalizationModel.FormatUserFacingError(_strings, "write-failed"),
            };
            RenderCurrentStep(moveFocusToHeading: false, preserveFocusKey: focusKey);
        }
        finally
        {
            SetBusy(false);
        }
    }

    private async Task HandleDraftDesktopAppsChangedAsync(bool enabled)
    {
        if (_busy)
        {
            RenderCurrentStep(preserveFocusKey: "consent.desktop-toggle");
            return;
        }
        var tr = WizardStateModel.SetDraftDesktopApps(_session, enabled, SetupRecordModel.FormatStamp(DateTimeOffset.UtcNow));
        if (!await ApplyExclusiveAsync(tr, preserveFocusKey: "consent.desktop-toggle"))
        {
            RenderCurrentStep(preserveFocusKey: "consent.desktop-toggle");
        }
    }

    private async Task ShowExamplePromptAsync()
    {
        if (_dialogOpen || RootGrid.XamlRoot is null) return;
        _dialogOpen = true;
        try
        {
            var dialog = new WizardExamplePromptDialog(_strings) { XamlRoot = RootGrid.XamlRoot };
            await dialog.ShowAsync();
        }
        finally
        {
            _dialogOpen = false;
            if (_stepFocusTargets.TryGetValue("consent.show-example", out var btn))
            {
                btn.Focus(FocusState.Programmatic);
            }
        }
    }

    private async Task<bool> ConfirmDesktopAppsChangeAsync(bool enabling)
    {
        if (_dialogOpen || RootGrid.XamlRoot is null) return false;
        _dialogOpen = true;
        try
        {
            var title = LocalizedAppStrings.Render(_strings, enabling ? "wizard.consent.confirm-on.title" : "wizard.consent.confirm-off.title");
            var body = LocalizedAppStrings.Render(_strings, enabling ? "windows.wizard.consent.confirm-on-body" : "wizard.consent.confirm-off.body");
            var confirmBtn = LocalizedAppStrings.Render(_strings, enabling ? "wizard.consent.confirm-on.confirm" : "wizard.consent.confirm-off.confirm");
            var dialog = new ContentDialog
            {
                XamlRoot = RootGrid.XamlRoot,
                Title = title,
                Content = new TextBlock { Text = body, TextWrapping = TextWrapping.Wrap },
                PrimaryButtonText = confirmBtn,
                CloseButtonText = LocalizedAppStrings.Render(_strings, "wizard.consent.confirm.cancel"),
                PrimaryButtonStyle = SettingsUiHelpers.ResolveStyle("BrowxaiBrandButtonStyle"),
                CloseButtonStyle = SettingsUiHelpers.ResolveStyle("BrowxaiDialogButtonStyle"),
                DefaultButton = ContentDialogButton.Close,
                Background = SettingsUiHelpers.ResolveBrush("SolidBackgroundFillColorSecondaryBrush"),
                BorderBrush = SettingsUiHelpers.ResolveBrush("CardStrokeColorDefaultBrush"),
                BorderThickness = new Thickness(1),
            };
            AutomationProperties.SetName(dialog, title);
            return await dialog.ShowAsync() == ContentDialogResult.Primary;
        }
        finally { _dialogOpen = false; }
    }

    private async Task HandleInstallOrRepairCommandLinkAsync(bool isRepair)
    {
        if (_busy) return;
        SetBusy(true);
        try
        {
            var res = isRepair
                ? await _bridge.RepairCommandLinkAsync()
                : await _bridge.InstallCommandLinkAsync();
            var okKey = isRepair ? "windows.wizard.command.repaired" : "windows.wizard.command.installed";
            string feedback;
            if (res.Ok)
            {
                feedback = !string.IsNullOrWhiteSpace(res.WarningCode)
                    ? SettingsLocalizationModel.FormatUserFacingError(_strings, res.WarningCode)
                    : LocalizedAppStrings.Render(_strings, okKey);
            }
            else if (res.ErrorCode is "rollback-incomplete" or "combined-path-too-long")
            {
                feedback = SettingsLocalizationModel.FormatUserFacingError(_strings, res.ErrorCode);
            }
            else
            {
                feedback = LocalizedAppStrings.Render(_strings, "wizard.command.install-failed");
            }
            _session = _session with
            {
                CommandFeedback = feedback,
            };
            await ReloadAndRenderAsync(initializeSession: false, preserveFocusKey: "command.install-or-repair");
        }
        catch (Exception)
        {
            _session = _session with
            {
                CommandFeedback = LocalizedAppStrings.Render(_strings, "wizard.command.install-failed"),
            };
            RenderCurrentStep(moveFocusToHeading: false, preserveFocusKey: "command.install-or-repair");
        }
        finally
        {
            SetBusy(false);
        }
    }

    private async Task HandleJumpToStepAsync(WindowsWizardStep step)
    {
        if (_busy) return;
        var tr = WizardStateModel.JumpToStep(_session, step, SetupRecordModel.FormatStamp(DateTimeOffset.UtcNow));
        await ApplyExclusiveAsync(tr, moveFocusToHeading: true);
    }

    private async Task HandleReviewSetupAsync()
    {
        if (_busy) return;
        var tr = WizardStateModel.ReviewSetup(_session, SetupRecordModel.FormatStamp(DateTimeOffset.UtcNow));
        await ApplyExclusiveAsync(tr, moveFocusToHeading: true);
    }

    private async void OnBackClick(object sender, RoutedEventArgs e)
    {
        try
        {
            if (_busy) return;
            var tr = WizardStateModel.GoBack(_session, SetupRecordModel.FormatStamp(DateTimeOffset.UtcNow));
            await ApplyExclusiveAsync(tr, moveFocusToHeading: true);
        }
        catch (Exception)
        {
            SetFooterFeedback(SettingsLocalizationModel.FormatUserFacingError(_strings, "generic"));
        }
    }

    private async void OnFinishLaterClick(object sender, RoutedEventArgs e)
    {
        try
        {
            if (_busy) return;
            var tr = WizardStateModel.FinishLater(_session, SetupRecordModel.FormatStamp(DateTimeOffset.UtcNow));
            await ApplyExclusiveAsync(tr, moveFocusToHeading: false);
        }
        catch (Exception)
        {
            ShowWriteErrorBanner(LocalizedAppStrings.Render(_strings, "windows.wizard.write-error"));
        }
    }

    private async void OnSkipClick(object sender, RoutedEventArgs e)
    {
        try
        {
            if (_busy) return;
            var tr = WizardStateModel.SkipCurrentStep(_session, SetupRecordModel.FormatStamp(DateTimeOffset.UtcNow));
            await ApplyExclusiveAsync(tr, moveFocusToHeading: true);
        }
        catch (Exception)
        {
            SetFooterFeedback(SettingsLocalizationModel.FormatUserFacingError(_strings, "generic"));
        }
    }

    private async void OnNextClick(object sender, RoutedEventArgs e)
    {
        try
        {
            if (_busy || _snapshot is null) return;
            var at = SetupRecordModel.FormatStamp(DateTimeOffset.UtcNow);
            if (_session.CurrentStep == WindowsWizardStep.Consent)
            {
                await HandleConsentContinueAsync(at);
                return;
            }
            var tr = WizardStateModel.GoNext(_session, _snapshot.Facts, _snapshot.Record, at);
            await ApplyExclusiveAsync(tr, moveFocusToHeading: true);
        }
        catch (Exception)
        {
            SetFooterFeedback(SettingsLocalizationModel.FormatUserFacingError(_strings, "generic"));
        }
    }

    private async Task HandleConsentContinueAsync(string at)
    {
        var snap = _snapshot!;
        var committedDesktopApps = snap.Facts.EffectiveDesktopAppsEnabled;
        var desiredDesktopApps = WizardStateModel.EffectiveConsentSwitchState(snap.Facts, _session.Draft);
        SetBusy(true);
        try
        {
            WindowsWizardConsentOutcome outcome = WindowsWizardConsentOutcome.Proceed;
            if (desiredDesktopApps != committedDesktopApps)
            {
                var confirmed = await ConfirmDesktopAppsChangeAsync(desiredDesktopApps);
                if (!confirmed)
                {
                    outcome = WindowsWizardConsentOutcome.Cancelled();
                }
                else
                {
                    outcome = await _bridge.ApplyDesktopAppsToggleAsync(snap.Facts, desiredDesktopApps, WindowHandle);
                }
            }

            var tr = WizardStateModel.ConfirmConsent(
                _session,
                desiredDesktopApps,
                outcome,
                at,
                strings: _strings,
                committedDesktopApps: committedDesktopApps);

            if (outcome.Kind == WindowsWizardConsentOutcomeKind.Proceed)
            {
                var applied = await ApplyTransitionAsync(tr, moveFocusToHeading: true);
                if (applied)
                {
                    await ReloadAndRenderAsync(initializeSession: false, moveFocusToHeading: true);
                }
            }
            else
            {
                // Always reset in-memory draft back to committed state honestly on cancel/failure,
                // and also clear any stale draft choice on disk without advancing or closing.
                _session = tr.State;
                if (tr.Effect.RecordUpdate is { } resetUpdate)
                {
                    var resetWrite = await _bridge.WriteRecordUpdateAsync(resetUpdate);
                    if (resetWrite.Ok && _snapshot is not null)
                    {
                        _snapshot = _snapshot with { Record = resetWrite.Record };
                    }
                }
                RenderCurrentStep(moveFocusToHeading: false, preserveFocusKey: "consent.desktop-toggle");
            }
        }
        finally
        {
            SetBusy(false);
        }
    }

    private static void ObserveUiTask(Task task) =>
        task.ContinueWith(
            static t => t.Exception?.Handle(static _ => true),
            CancellationToken.None,
            TaskContinuationOptions.OnlyOnFaulted | TaskContinuationOptions.ExecuteSynchronously,
            TaskScheduler.Default);
}
