#nullable enable

using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using Browxai.App.Host;
using Browxai.App.Settings;
using Browxai.Core;
using Browxai.Platform.Windows;
using Microsoft.UI.Windowing;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Windows.Graphics;
using WinRT.Interop;

namespace Browxai.App.Wizard;

/// <summary>
/// Single-instance WinUI 3 First-Run Experience Wizard window (RFC 0024 S11 to S13 parity;
/// RFC 0028 section 6.4, W4).
/// Uses the exact same flat solid <c>SolidBackgroundFillColorSecondaryBrush</c> shell as
/// <see cref="SettingsWindow"/> (zero Mica/Acrylic, zero WebView2), omits the macOS-only
/// <c>permissions</c> step cleanly (6 steps), routes widening <c>native-desktop</c> consent
/// strictly through S4 + <see cref="OwnerAuthProof"/> + compare-before-write, and presents
/// an isolated <see cref="WizardExamplePromptDialog"/>.
/// </summary>
public sealed partial class WizardWindow : Window
{
    private readonly IWizardHostBridge _bridge;
    private readonly WindowsWizardOpenMode _openMode;

    private AppStrings _strings;
    private WizardLiveSnapshot? _snapshot;
    private WindowsWizardSessionState _session = WindowsWizardSessionState.Initial;
    private bool _hasInitializedSession;
    private bool _busy;
    private bool _dialogOpen;

    public nint WindowHandle => WindowNative.GetWindowHandle(this);

    public WizardWindow(IWizardHostBridge bridge, WindowsWizardOpenMode openMode = WindowsWizardOpenMode.FirstLaunch)
    {
        ArgumentNullException.ThrowIfNull(bridge);
        _bridge = bridge;
        _openMode = openMode;
        _strings = bridge.Strings;
        InitializeComponent();

        _bridge.LanguageChanged += OnBridgeLanguageChanged;
        Closed += (_, _) => _bridge.LanguageChanged -= OnBridgeLanguageChanged;

        ConfigureWindow();
        BindStaticChrome();
        ObserveUiTask(ReloadAndRenderAsync(initializeSession: true));
    }

    public void ReopenWithMode(WindowsWizardOpenMode mode)
    {
        if (_snapshot is not null)
        {
            _session = WizardStateModel.OpenWizard(
                _snapshot.Facts,
                _snapshot.Record,
                mode,
                strings: _strings);
            _hasInitializedSession = true;
            RenderCurrentStep();
        }
        ObserveUiTask(ReloadAndRenderAsync(initializeSession: !_hasInitializedSession));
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
        var work = DisplayArea.GetFromWindowId(AppWindow.Id, DisplayAreaFallback.Primary).WorkArea;
        var width = Math.Clamp(680, 560, Math.Max(560, work.Width - 48));
        var height = Math.Clamp(640, 500, Math.Max(500, work.Height - 48));
        AppWindow.MoveAndResize(new RectInt32(
            work.X + Math.Max(0, (work.Width - width) / 2),
            work.Y + Math.Max(0, (work.Height - height) / 2),
            width,
            height));
    }

    private void BindStaticChrome()
    {
        var windowTitle = LocalizedAppStrings.Render(_strings, "wizard.window.title");
        Title = windowTitle;
        AutomationProperties.SetName(StepScrollViewer, windowTitle);
        AutomationProperties.SetName(BackButton, LocalizedAppStrings.Render(_strings, "wizard.footer.back"));
        AutomationProperties.SetName(FinishLaterButton, LocalizedAppStrings.Render(_strings, "wizard.footer.finish-later"));
        AutomationProperties.SetName(SkipButton, LocalizedAppStrings.Render(_strings, "wizard.footer.skip"));
        AutomationProperties.SetName(NextButton, LocalizedAppStrings.Render(_strings, "wizard.footer.continue"));
    }

    private void OnBridgeLanguageChanged()
    {
        _strings = _bridge.Strings;
        BindStaticChrome();
        RenderCurrentStep();
    }

    private async Task ReloadAndRenderAsync(bool initializeSession)
    {
        SetBusy(true);
        try
        {
            if (!_hasInitializedSession && initializeSession)
            {
                StepTitleText.Text = LocalizedAppStrings.Render(_strings, "wizard.loading");
            }
            var snap = await _bridge.LoadSnapshotAsync();
            _snapshot = snap;
            if (initializeSession || !_hasInitializedSession)
            {
                _session = WizardStateModel.OpenWizard(snap.Facts, snap.Record, _openMode, strings: _strings);
                _hasInitializedSession = true;
            }
            RenderCurrentStep();
        }
        catch (Exception)
        {
            FooterFeedbackText.Text = SettingsLocalizationModel.FormatUserFacingError(_strings, "generic");
        }
        finally
        {
            SetBusy(false);
        }
    }

    private void SetBusy(bool busy)
    {
        _busy = busy;
        UpdateFooterInteractivity();
    }

    private void UpdateFooterInteractivity()
    {
        if (_snapshot is null)
        {
            BackButton.IsEnabled = false;
            FinishLaterButton.IsEnabled = !_busy;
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

    private void RenderCurrentStep()
    {
        if (_snapshot is null)
        {
            return;
        }

        var vm = WizardStateModel.BuildViewModel(_session, _snapshot.Facts, _snapshot.Record, strings: _strings);

        StepPositionText.Text = vm.Footer.PositionText;
        StepTitleText.Text = vm.CurrentStepTitle;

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
        SkipButton.Visibility = vm.Footer.CanSkip ? Visibility.Visible : Visibility.Collapsed;
        UpdateFooterInteractivity();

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
    }

    private void RenderWelcomeStep(WindowsWizardViewModel vm)
    {
        StepContentPanel.Children.Add(new TextBlock
        {
            Text = LocalizedAppStrings.Render(_strings, "wizard.welcome.title"),
            Style = SettingsUiHelpers.ResolveStyle("SubtitleTextBlockStyle"),
            TextWrapping = TextWrapping.Wrap,
        });
        StepContentPanel.Children.Add(new TextBlock
        {
            Text = LocalizedAppStrings.Render(_strings, "windows.wizard.welcome.summary"),
            Style = SettingsUiHelpers.ResolveStyle("BodyTextBlockStyle"),
            TextWrapping = TextWrapping.Wrap,
        });

        var updatesStack = new StackPanel { Spacing = 4 };
        updatesStack.Children.Add(new TextBlock
        {
            Text = LocalizedAppStrings.Render(_strings, "windows.wizard.welcome.updates-title"),
            Style = SettingsUiHelpers.ResolveStyle("BodyStrongTextBlockStyle"),
            TextWrapping = TextWrapping.Wrap,
        });
        updatesStack.Children.Add(new TextBlock
        {
            Text = LocalizedAppStrings.Render(_strings, "windows.wizard.welcome.updates-note"),
            Style = SettingsUiHelpers.ResolveStyle("CaptionTextBlockStyle"),
            Foreground = SettingsUiHelpers.ResolveBrush("TextFillColorSecondaryBrush"),
            TextWrapping = TextWrapping.Wrap,
        });
        StepContentPanel.Children.Add(SettingsUiHelpers.MakeFlatCard(updatesStack, "CardBackgroundFillColorDefaultBrush"));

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
        cardStack.Children.Add(new TextBlock
        {
            Text = LocalizedAppStrings.Render(_strings, running ? "wizard.service.status.running" : "wizard.service.status.not-running"),
            Style = SettingsUiHelpers.ResolveStyle("BodyTextBlockStyle"),
            Foreground = SettingsUiHelpers.ResolveBrush(running ? "BrowxaiStatusActiveBrush" : "TextFillColorSecondaryBrush"),
            TextWrapping = TextWrapping.Wrap,
        });
        cardStack.Children.Add(new TextBlock
        {
            Text = LocalizedAppStrings.Render(_strings, running ? "wizard.service.detail.running" : "wizard.service.detail.not-running"),
            Style = SettingsUiHelpers.ResolveStyle("CaptionTextBlockStyle"),
            Foreground = SettingsUiHelpers.ResolveBrush("TextFillColorSecondaryBrush"),
            TextWrapping = TextWrapping.Wrap,
        });

        if (!running)
        {
            var startTitle = LocalizedAppStrings.Render(_strings, "wizard.service.action.start");
            var startBtn = new Button
            {
                Content = startTitle,
                MinHeight = 44,
                IsEnabled = !_busy,
                Style = SettingsUiHelpers.ResolveStyle("BrowxaiBrandButtonStyle"),
            };
            AutomationProperties.SetName(startBtn, startTitle);
            startBtn.Click += (_, _) => ObserveUiTask(HandleStartServiceAsync());
            cardStack.Children.Add(startBtn);
        }

        if (!string.IsNullOrWhiteSpace(_session.ServiceFeedback))
        {
            cardStack.Children.Add(new TextBlock
            {
                Text = OperatorPromptModel.SanitizeOneLine(_session.ServiceFeedback, 200),
                Style = SettingsUiHelpers.ResolveStyle("CaptionTextBlockStyle"),
                Foreground = SettingsUiHelpers.ResolveBrush("BrowxaiStatusWarningBrush"),
                TextWrapping = TextWrapping.Wrap,
            });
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
            openBtn.Click += (_, _) => ObserveUiTask(_bridge.OpenWindowsStartupSettingsAsync());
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

        var sortedClients = snap.McpClients
            .OrderByDescending(c => c.Detected)
            .ThenBy(c => c.Descriptor.DisplayName, StringComparer.Ordinal)
            .ToList();

        foreach (var client in sortedClients)
        {
            var stack = new StackPanel { Spacing = 6 };
            stack.Children.Add(new TextBlock
            {
                Text = OperatorPromptModel.SanitizeOneLine(client.Descriptor.DisplayName, 64),
                Style = SettingsUiHelpers.ResolveStyle("BodyStrongTextBlockStyle"),
                TextWrapping = TextWrapping.Wrap,
            });
            var statusKey = client.Status.Kind switch
            {
                McpClientConfigStatusKind.Connected => "first-run.status.done",
                McpClientConfigStatusKind.NotConnected => "first-run.client.not-added",
                McpClientConfigStatusKind.NotInstalled => "first-run.client.not-added",
                _ => "first-run.status.needs-attention",
            };
            stack.Children.Add(new TextBlock
            {
                Text = LocalizedAppStrings.Render(_strings, statusKey),
                Style = SettingsUiHelpers.ResolveStyle("CaptionTextBlockStyle"),
                Foreground = SettingsUiHelpers.ResolveBrush(
                    client.Status.Kind == McpClientConfigStatusKind.Connected
                        ? "BrowxaiStatusActiveBrush"
                        : "TextFillColorSecondaryBrush"),
                TextWrapping = TextWrapping.Wrap,
            });

            var isConnected = client.Status.Kind == McpClientConfigStatusKind.Connected;
            var btnKey = isConnected ? "windows.settings.mcp.remove" : "windows.settings.mcp.connect";
            var btnLabel = LocalizedAppStrings.Render(_strings, btnKey);
            var captured = client;
            var actionBtn = new Button
            {
                Content = btnLabel,
                MinHeight = 44,
                IsEnabled = !_busy && !_bridge.IsConfigReadOnly && (isConnected || !string.IsNullOrEmpty(snap.BridgeExecutablePath)),
            };
            AutomationProperties.SetName(actionBtn, $"{btnLabel} {captured.Descriptor.DisplayName}");
            actionBtn.Click += (_, _) => ObserveUiTask(HandleMcpClientActionAsync(
                captured,
                isConnected ? McpConfigOperation.Remove : McpConfigOperation.Add));
            stack.Children.Add(actionBtn);

            StepContentPanel.Children.Add(SettingsUiHelpers.MakeFlatCard(stack, "CardBackgroundFillColorDefaultBrush"));
        }

        if (!string.IsNullOrWhiteSpace(_session.ClientsFeedback))
        {
            StepContentPanel.Children.Add(new TextBlock
            {
                Text = OperatorPromptModel.SanitizeOneLine(_session.ClientsFeedback, 200),
                Style = SettingsUiHelpers.ResolveStyle("CaptionTextBlockStyle"),
                Foreground = SettingsUiHelpers.ResolveBrush("BrowxaiStatusWarningBrush"),
                TextWrapping = TextWrapping.Wrap,
            });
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
        desktopStack.Children.Add(desktopToggle);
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
        approvalsStack.Children.Add(exampleBtn);
        StepContentPanel.Children.Add(SettingsUiHelpers.MakeFlatCard(approvalsStack, "CardBackgroundFillColorDefaultBrush"));

        if (!string.IsNullOrWhiteSpace(_session.ConsentFeedback))
        {
            StepContentPanel.Children.Add(new TextBlock
            {
                Text = OperatorPromptModel.SanitizeOneLine(_session.ConsentFeedback, 240),
                Style = SettingsUiHelpers.ResolveStyle("CaptionTextBlockStyle"),
                Foreground = SettingsUiHelpers.ResolveBrush("BrowxaiStatusWarningBrush"),
                TextWrapping = TextWrapping.Wrap,
            });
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
        else if (inspect.Kind == WindowsCommandLinkStatusKind.CanInstallUserBinShim)
        {
            var installTitle = LocalizedAppStrings.Render(_strings, "wizard.command.action.install");
            var installBtn = new Button
            {
                Content = installTitle,
                MinHeight = 44,
                IsEnabled = !_busy,
                Style = SettingsUiHelpers.ResolveStyle("BrowxaiBrandButtonStyle"),
            };
            AutomationProperties.SetName(installBtn, installTitle);
            installBtn.Click += (_, _) => ObserveUiTask(HandleInstallCommandLinkAsync());
            cardStack.Children.Add(installBtn);
        }

        if (!string.IsNullOrWhiteSpace(_session.CommandFeedback))
        {
            cardStack.Children.Add(new TextBlock
            {
                Text = OperatorPromptModel.SanitizeOneLine(_session.CommandFeedback, 240),
                Style = SettingsUiHelpers.ResolveStyle("CaptionTextBlockStyle"),
                Foreground = SettingsUiHelpers.ResolveBrush("TextFillColorSecondaryBrush"),
                TextWrapping = TextWrapping.Wrap,
            });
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
        StepContentPanel.Children.Add(reviewBtn);
    }

    private async Task ApplyTransitionAsync(WindowsWizardTransition transition)
    {
        _session = transition.State;
        if (transition.Effect.RecordUpdate is { } update)
        {
            var write = await _bridge.WriteRecordUpdateAsync(update);
            if (write.Ok && _snapshot is not null)
            {
                _snapshot = _snapshot with { Record = write.Record };
            }
        }
        if (transition.Effect.SetFinishLaterFlag is { } flag)
        {
            await _bridge.SetFinishLaterFlagAsync(flag);
        }
        if (transition.Effect.ShouldClose)
        {
            Close();
            return;
        }
        RenderCurrentStep();
    }

    private async Task HandleLanguageSelectedAsync(WindowsWizardLanguageChoice choice)
    {
        var at = SetupRecordModel.FormatStamp(DateTimeOffset.UtcNow);
        var tr = WizardStateModel.SelectLanguage(_session, choice, at);
        await ApplyTransitionAsync(tr);
        _bridge.ApplyLanguageSelection(choice);
    }

    private async Task HandleStartServiceAsync()
    {
        SetBusy(true);
        try
        {
            var ok = await _bridge.StartOrRestartDaemonAsync();
            _session = _session with
            {
                ServiceFeedback = ok ? null : LocalizedAppStrings.Render(_strings, "tray.feedback.service-start-failed"),
            };
            await ReloadAndRenderAsync(initializeSession: false);
        }
        catch (Exception)
        {
            _session = _session with
            {
                ServiceFeedback = LocalizedAppStrings.Render(_strings, "tray.feedback.service-start-failed"),
            };
            RenderCurrentStep();
        }
        finally
        {
            SetBusy(false);
        }
    }

    private async Task HandleStartupToggledAsync(bool desiredEnabled)
    {
        if (_busy || _snapshot is null) return;
        SetBusy(true);
        try
        {
            if (desiredEnabled && _bridge.StartupMode == StartupRegistrationMode.UnpackagedTaskScheduler)
            {
                var confirmed = await ConfirmUnpackagedStartupConsentAsync();
                if (!confirmed)
                {
                    RenderCurrentStep();
                    return;
                }
            }
            var result = await _bridge.ApplyStartupToggleAsync(desiredEnabled, WindowHandle);
            _session = _session with
            {
                ServiceFeedback = result.Succeeded ? null : result.Decision.Message,
            };
            await ReloadAndRenderAsync(initializeSession: false);
        }
        catch (Exception)
        {
            _session = _session with
            {
                ServiceFeedback = SettingsLocalizationModel.FormatUserFacingError(_strings, "task-scheduler-register-failed"),
            };
            RenderCurrentStep();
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

    private async Task HandleMcpClientActionAsync(McpClientInspectionOutcome client, McpConfigOperation op)
    {
        if (_busy) return;
        SetBusy(true);
        try
        {
            var res = await _bridge.ApplyMcpClientOperationAsync(client.Descriptor.Id, op, client.ContentSha256Hex);
            var slug = WizardHostBridge.ToClientSlug(client.Descriptor.Id);
            if (res.Ok && op == McpConfigOperation.Add)
            {
                var nextSelected = _session.Draft.SelectedClients.Append(slug).Distinct(StringComparer.Ordinal).ToList();
                var tr = WizardStateModel.UpdateSelectedClients(_session, nextSelected, SetupRecordModel.FormatStamp(DateTimeOffset.UtcNow));
                await ApplyTransitionAsync(tr);
            }
            _session = _session with
            {
                ClientsFeedback = res.Ok
                    ? null
                    : SettingsLocalizationModel.FormatUserFacingError(_strings, res.ErrorCode ?? "write-failed"),
            };
            await ReloadAndRenderAsync(initializeSession: false);
        }
        catch (Exception)
        {
            _session = _session with
            {
                ClientsFeedback = SettingsLocalizationModel.FormatUserFacingError(_strings, "write-failed"),
            };
            RenderCurrentStep();
        }
        finally
        {
            SetBusy(false);
        }
    }

    private async Task HandleDraftDesktopAppsChangedAsync(bool enabled)
    {
        var tr = WizardStateModel.SetDraftDesktopApps(_session, enabled, SetupRecordModel.FormatStamp(DateTimeOffset.UtcNow));
        await ApplyTransitionAsync(tr);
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
        finally { _dialogOpen = false; }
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

    private async Task HandleInstallCommandLinkAsync()
    {
        if (_busy) return;
        SetBusy(true);
        try
        {
            var res = await _bridge.InstallCommandLinkAsync();
            _session = _session with
            {
                CommandFeedback = res.Ok
                    ? LocalizedAppStrings.Render(_strings, "windows.wizard.command.installed")
                    : LocalizedAppStrings.Render(_strings, "wizard.command.install-failed"),
            };
            await ReloadAndRenderAsync(initializeSession: false);
        }
        catch (Exception)
        {
            _session = _session with
            {
                CommandFeedback = LocalizedAppStrings.Render(_strings, "wizard.command.install-failed"),
            };
            RenderCurrentStep();
        }
        finally
        {
            SetBusy(false);
        }
    }

    private async Task HandleJumpToStepAsync(WindowsWizardStep step)
    {
        var tr = WizardStateModel.JumpToStep(_session, step, SetupRecordModel.FormatStamp(DateTimeOffset.UtcNow));
        await ApplyTransitionAsync(tr);
    }

    private async Task HandleReviewSetupAsync()
    {
        var tr = WizardStateModel.ReviewSetup(_session, SetupRecordModel.FormatStamp(DateTimeOffset.UtcNow));
        await ApplyTransitionAsync(tr);
    }

    private async void OnBackClick(object sender, RoutedEventArgs e)
    {
        try
        {
            if (_busy) return;
            var tr = WizardStateModel.GoBack(_session, SetupRecordModel.FormatStamp(DateTimeOffset.UtcNow));
            await ApplyTransitionAsync(tr);
        }
        catch (Exception)
        {
            FooterFeedbackText.Text = SettingsLocalizationModel.FormatUserFacingError(_strings, "generic");
        }
    }

    private async void OnFinishLaterClick(object sender, RoutedEventArgs e)
    {
        try
        {
            if (_busy) return;
            var tr = WizardStateModel.FinishLater(_session, SetupRecordModel.FormatStamp(DateTimeOffset.UtcNow));
            await ApplyTransitionAsync(tr);
        }
        catch (Exception)
        {
            Close();
        }
    }

    private async void OnSkipClick(object sender, RoutedEventArgs e)
    {
        try
        {
            if (_busy) return;
            var tr = WizardStateModel.SkipCurrentStep(_session, SetupRecordModel.FormatStamp(DateTimeOffset.UtcNow));
            await ApplyTransitionAsync(tr);
        }
        catch (Exception)
        {
            FooterFeedbackText.Text = SettingsLocalizationModel.FormatUserFacingError(_strings, "generic");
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
            await ApplyTransitionAsync(tr);
        }
        catch (Exception)
        {
            FooterFeedbackText.Text = SettingsLocalizationModel.FormatUserFacingError(_strings, "generic");
        }
    }

    private async Task HandleConsentContinueAsync(string at)
    {
        var snap = _snapshot!;
        var desiredDesktopApps = WizardStateModel.EffectiveConsentSwitchState(snap.Facts, _session.Draft);
        SetBusy(true);
        try
        {
            WindowsWizardConsentOutcome outcome = WindowsWizardConsentOutcome.Proceed;
            if (desiredDesktopApps != snap.Facts.EffectiveDesktopAppsEnabled)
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

            var tr = WizardStateModel.ConfirmConsent(_session, desiredDesktopApps, outcome, at, strings: _strings);
            await ApplyTransitionAsync(tr);
            if (outcome.Kind == WindowsWizardConsentOutcomeKind.Proceed)
            {
                await ReloadAndRenderAsync(initializeSession: false);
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
