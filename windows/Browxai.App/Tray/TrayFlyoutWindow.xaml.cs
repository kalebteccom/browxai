#nullable enable

using System;
using System.Runtime.InteropServices;
using Browxai.App.Host;
using Browxai.Core;
using Microsoft.UI.Windowing;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Automation.Peers;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Media;
using Windows.Graphics;
using Windows.System;
using WinRT.Interop;

namespace Browxai.App.Tray;

/// <summary>
/// WinUI 3 tray flyout window driven strictly by <see cref="TrayFlyoutModel"/> and
/// <see cref="TrayFlyoutVisibilityController"/> (RFC 0028 sections 6.1, 6.2; S14, S15).
///
/// Security &amp; UX invariants:
/// - Deactivation-first dismissal (<see cref="WindowActivationState.Deactivated"/>,
///   <c>Escape</c>, tray icon left-click toggle); <c>UseMouseDismissHook</c> is strictly
///   <c>false</c> (zero <c>WH_MOUSE_LL</c> global input hooks installed).
/// - Never uses persistent <c>HWND_TOPMOST</c> (<see cref="TrayFlyoutVisibilityController.AllowTopmost"/>
///   is false); hands off cleanly via <see cref="BeginModalPrompt"/> before any approval
///   or <c>await_human</c> modal opens, and keeps its visible foreground HWND during
///   flyout-initiated Windows Hello owner auth (<see cref="BeginOwnerAuthHosting"/>).
/// - Flat solid Fluent surface with 1 px border and Light/Dark/HighContrast theme resources.
/// - Re-measures height and clamps bounds on every <see cref="ApplyViewModel"/> update across 100%-250% DPI.
/// - Non-truncating version footer (<c>TextTrimming="None"</c>, <c>TextWrapping="Wrap"</c>)
///   with full sanitized tooltip.
/// </summary>
public sealed partial class TrayFlyoutWindow : Window
{
    private const int GwlExStyle = -20;
    private const nint WsExToolWindow = 0x00000080;
    private const nint WsExAppWindow = 0x00040000;
    private const uint DwmwaWindowCornerPreference = 33;
    private const uint DwmwcpRound = 2;

    private AppStrings _strings;
    private readonly TrayFlyoutVisibilityController _visibility = new(useMouseDismissHook: false);
    private TrayFlyoutViewModel _viewModel;
    private TrayAnchorMetrics? _lastAnchor;
    private bool _suppressControlEvents;
    private bool _hostingOwnerAuth;
    private bool _isClosingForShutdown;

    public event Action<TrayActionKind, string?>? ActionRequested;

    public nint WindowHandle => WindowNative.GetWindowHandle(this);

    public TrayFlyoutVisibilityController VisibilityController => _visibility;

    public TrayFlyoutWindow(AppStrings? strings = null)
    {
        _strings = strings ?? AppStrings.EnglishFallback;
        _viewModel = TrayFlyoutModel.BuildLoadingModel(strings: _strings);

        InitializeComponent();
        ApplyLocalizedStaticLabels();
        ConfigureWindowChrome();

        Activated += OnWindowActivated;
        AppWindow.Closing += OnAppWindowClosing;

        ApplyViewModel(_viewModel);
        AppWindow.Hide();
    }

    /// <summary>Switch the fixed labels to another language. Rows follow on the next view model.</summary>
    public void SetStrings(AppStrings strings)
    {
        ArgumentNullException.ThrowIfNull(strings);
        _strings = strings;
        ApplyLocalizedStaticLabels();
    }

    private void ApplyLocalizedStaticLabels()
    {
        Title = LocalizedAppStrings.Render(_strings, "tray.app-name");
        AutomationProperties.SetName(ServiceToggle, LocalizedAppStrings.Render(_strings, "tray.a11y.service-toggle"));
        ServiceToggle.OnContent = LocalizedAppStrings.Render(_strings, "tray.a11y.toggle-on");
        ServiceToggle.OffContent = LocalizedAppStrings.Render(_strings, "tray.a11y.toggle-off");
    }

    public void ApplyViewModel(TrayFlyoutViewModel viewModel)
    {
        ArgumentNullException.ThrowIfNull(viewModel);
        _viewModel = viewModel;
        _suppressControlEvents = true;
        try
        {
            HeadlineText.Text = viewModel.Headline;
            SublineText.Text = viewModel.Subline;
            HeaderStatusDot.Background = ResolveStatusBrush(viewModel.IconStatus);

            ServiceToggle.IsOn = viewModel.ServiceOn;
            ServiceToggle.IsEnabled = viewModel.ServiceToggleEnabled;

            if (!string.IsNullOrEmpty(viewModel.FinishSetupLine) && viewModel.FinishSetupAction != TrayActionKind.None)
            {
                FinishSetupText.Text = viewModel.FinishSetupLine;
                AutomationProperties.SetName(FinishSetupButton, viewModel.FinishSetupLine);
                FinishSetupButton.Visibility = Visibility.Visible;
            }
            else
            {
                FinishSetupButton.Visibility = Visibility.Collapsed;
            }

            RebuildRows(viewModel);

            // L3 stability: reserve steady space for feedback slot instead of collapsing layout height.
            if (!string.IsNullOrEmpty(viewModel.Feedback))
            {
                FeedbackText.Text = viewModel.Feedback;
                FeedbackCard.Opacity = 1;
                FeedbackCard.IsHitTestVisible = true;
                AutomationProperties.SetAccessibilityView(FeedbackCard, AccessibilityView.Content);
                if (!string.IsNullOrEmpty(viewModel.FeedbackActionTitle) && viewModel.FeedbackAction != TrayActionKind.None)
                {
                    FeedbackActionButton.Content = viewModel.FeedbackActionTitle;
                    FeedbackActionButton.Visibility = Visibility.Visible;
                }
                else
                {
                    FeedbackActionButton.Visibility = Visibility.Collapsed;
                }
            }
            else
            {
                FeedbackText.Text = string.Empty;
                FeedbackCard.Opacity = 0;
                FeedbackCard.IsHitTestVisible = false;
                AutomationProperties.SetAccessibilityView(FeedbackCard, AccessibilityView.Raw);
                FeedbackActionButton.Visibility = Visibility.Collapsed;
            }

            OpenBrowxaiButton.Content = viewModel.OpenButtonTitle;
            QuitButton.Content = viewModel.QuitButtonTitle;

            // S14 invariant: non-truncating footer with explicit minimum width and full tooltip.
            FooterVersionText.Text = viewModel.FooterVersionText;
            FooterVersionText.MinWidth = viewModel.MinimumFooterWidthDip;
            FooterVersionText.TextTrimming = TextTrimming.None;
            FooterVersionText.TextWrapping = TextWrapping.Wrap;
            ToolTipService.SetToolTip(FooterVersionText, viewModel.FooterTooltipText);
        }
        finally
        {
            _suppressControlEvents = false;
        }

        if (_visibility.IsVisible && _lastAnchor is { } anchor)
        {
            RepositionAndResize(anchor);
        }
    }

    public void ToggleFromTrayClick(TrayAnchorMetrics anchor)
    {
        _lastAnchor = anchor;
        var shouldShow = _visibility.OnTrayIconLeftClick();
        if (shouldShow)
        {
            ShowAnchored(anchor);
        }
        else
        {
            HideFlyoutInternal();
        }
    }

    public void BeginModalPrompt()
    {
        _visibility.OnModalPresenting();
        HideFlyoutInternal();
    }

    public void EndModalPrompt()
    {
        _visibility.OnModalClosed();
    }

    /// <summary>
    /// Keep the flyout visible as a real foreground owner HWND while Windows Hello or
    /// CredUI runs for a flyout-initiated action (security item 6).
    /// </summary>
    public void BeginOwnerAuthHosting()
    {
        _hostingOwnerAuth = true;
        if (_lastAnchor is { } anchor && !_visibility.IsVisible)
        {
            RepositionAndResize(anchor);
            AppWindow.Show();
        }
        Activate();
    }

    public void EndOwnerAuthHosting()
    {
        _hostingOwnerAuth = false;
    }

    public void PrepareForShutdown()
    {
        _isClosingForShutdown = true;
        _hostingOwnerAuth = false;
        _visibility.OnCrashOrExit();
        HideFlyoutInternal();
    }

    private void ShowAnchored(TrayAnchorMetrics anchor)
    {
        _lastAnchor = anchor;
        RepositionAndResize(anchor);
        AppWindow.Show();
        Activate();
    }

    private void RepositionAndResize(TrayAnchorMetrics anchor)
    {
        var dpiScale = RootPanel.XamlRoot is { RasterizationScale: > 0 } root
            ? root.RasterizationScale
            : anchor.DpiScale;
        if (!double.IsFinite(dpiScale) || dpiScale < 1.0)
        {
            dpiScale = 1.0;
        }

        var maxWorkHeightDip = Math.Max(280, (int)Math.Floor((anchor.MonitorWorkArea.Height / dpiScale) - 24));
        var maxWorkWidthDip = Math.Max(320, (int)Math.Floor((anchor.MonitorWorkArea.Width / dpiScale) - 16));
        var desiredWidthDip = Math.Min(
            maxWorkWidthDip,
            Math.Max(TrayFlyoutModel.DefaultFlyoutWidthDip, _viewModel.MinimumFooterWidthDip + 32));

        RootPanel.Width = desiredWidthDip;
        RootPanel.Measure(new Windows.Foundation.Size(desiredWidthDip, maxWorkHeightDip));
        var measuredHeightDip = (int)Math.Ceiling(RootPanel.DesiredSize.Height) + 8;
        var desiredHeightDip = Math.Clamp(measuredHeightDip, 260, maxWorkHeightDip);

        var bounds = TrayFlyoutModel.ComputeFlyoutBounds(
            anchor.TrayIconRect,
            desiredWidthDip,
            desiredHeightDip,
            anchor.MonitorWorkArea,
            dpiScale);

        AppWindow.MoveAndResize(new RectInt32(bounds.Left, bounds.Top, bounds.Width, bounds.Height));
    }

    private void HideFlyoutInternal()
    {
        try
        {
            AppWindow.Hide();
        }
        catch
        {
            // Ignore hide errors during shutdown.
        }
    }

    private void ConfigureWindowChrome()
    {
        if (AppWindow.Presenter is OverlappedPresenter presenter)
        {
            presenter.IsResizable = false;
            presenter.IsMaximizable = false;
            presenter.IsMinimizable = false;
            // S14 invariant: never use persistent HWND_TOPMOST over UAC, Windows Hello, or modals.
            presenter.IsAlwaysOnTop = _visibility.AllowTopmost;
            presenter.SetBorderAndTitleBar(hasBorder: true, hasTitleBar: false);
        }

        AppWindow.IsShownInSwitchers = false;

        var hwnd = WindowHandle;
        if (hwnd != 0)
        {
            var exStyle = GetWindowLongPtrW(hwnd, GwlExStyle);
            exStyle = (exStyle | WsExToolWindow) & ~WsExAppWindow;
            _ = SetWindowLongPtrW(hwnd, GwlExStyle, exStyle);

            var cornerPref = DwmwcpRound;
            _ = DwmSetWindowAttribute(hwnd, DwmwaWindowCornerPreference, ref cornerPref, sizeof(uint));
        }
    }

    private void RebuildRows(TrayFlyoutViewModel viewModel)
    {
        RowsPanel.Children.Clear();
        var toggleOnText = LocalizedAppStrings.Render(_strings, "tray.a11y.toggle-on");
        var toggleOffText = LocalizedAppStrings.Render(_strings, "tray.a11y.toggle-off");

        foreach (var row in viewModel.Rows)
        {
            var card = new Border
            {
                Padding = new Thickness(10, 8, 10, 8),
                CornerRadius = new CornerRadius(6),
                Background = ResolveThemeBrush("CardBackgroundFillColorDefaultBrush"),
            };

            var grid = new Grid { ColumnSpacing = 10 };
            grid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            grid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            grid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });

            var dot = new Border
            {
                Width = 8,
                Height = 8,
                CornerRadius = new CornerRadius(4),
                VerticalAlignment = VerticalAlignment.Center,
                Background = ResolveRowStateBrush(row.State),
            };
            AutomationProperties.SetAccessibilityView(dot, AccessibilityView.Raw);
            Grid.SetColumn(dot, 0);
            grid.Children.Add(dot);

            var textStack = new StackPanel { Spacing = 1, VerticalAlignment = VerticalAlignment.Center };
            textStack.Children.Add(new TextBlock
            {
                Text = row.Title,
                FontWeight = Microsoft.UI.Text.FontWeights.SemiBold,
                TextWrapping = TextWrapping.Wrap,
            });
            textStack.Children.Add(new TextBlock
            {
                Text = row.Detail,
                Style = ResolveThemeStyle("CaptionTextBlockStyle"),
                Foreground = ResolveThemeBrush("TextFillColorSecondaryBrush"),
                TextWrapping = TextWrapping.Wrap,
            });
            Grid.SetColumn(textStack, 1);
            grid.Children.Add(textStack);

            if (row.ControlKind == TrayRowControlKind.Toggle && row.Action != TrayActionKind.None)
            {
                var capturedAction = row.Action;
                var capturedUri = row.SettingsUri;
                var toggle = new ToggleSwitch
                {
                    MinWidth = 0,
                    OnContent = toggleOnText,
                    OffContent = toggleOffText,
                    IsOn = row.ToggleIsOn,
                    IsEnabled = row.ActionEnabled,
                    VerticalAlignment = VerticalAlignment.Center,
                };
                AutomationProperties.SetName(toggle, row.Title);
                toggle.Toggled += (_, _) =>
                {
                    if (_suppressControlEvents)
                    {
                        return;
                    }
                    ActionRequested?.Invoke(capturedAction, capturedUri);
                };
                Grid.SetColumn(toggle, 2);
                grid.Children.Add(toggle);
            }
            else if (row.ControlKind == TrayRowControlKind.Button
                && !string.IsNullOrEmpty(row.ActionTitle)
                && row.Action != TrayActionKind.None)
            {
                var capturedAction = row.Action;
                var capturedUri = row.SettingsUri;
                var button = new Button
                {
                    Content = row.ActionTitle,
                    IsEnabled = row.ActionEnabled,
                    MinHeight = 44,
                    VerticalAlignment = VerticalAlignment.Center,
                };
                button.Click += (_, _) =>
                {
                    if (_suppressControlEvents)
                    {
                        return;
                    }
                    ActionRequested?.Invoke(capturedAction, capturedUri);
                };
                Grid.SetColumn(button, 2);
                grid.Children.Add(button);
            }

            card.Child = grid;
            RowsPanel.Children.Add(card);
        }
    }

    private void OnWindowActivated(object sender, WindowActivatedEventArgs args)
    {
        if (args.WindowActivationState == WindowActivationState.Deactivated && !_hostingOwnerAuth)
        {
            _visibility.OnDeactivated();
            HideFlyoutInternal();
        }
    }

    private void OnAppWindowClosing(AppWindow sender, AppWindowClosingEventArgs args)
    {
        if (!_isClosingForShutdown)
        {
            args.Cancel = true;
            if (!_hostingOwnerAuth)
            {
                _visibility.OnDeactivated();
                HideFlyoutInternal();
            }
        }
    }

    private void OnRootKeyDown(object sender, KeyRoutedEventArgs e)
    {
        if (e.Key == VirtualKey.Escape && !_hostingOwnerAuth && _visibility.OnEscapePressed())
        {
            e.Handled = true;
            HideFlyoutInternal();
        }
    }

    private void OnServiceToggleToggled(object sender, RoutedEventArgs e)
    {
        if (_suppressControlEvents || _viewModel.ServiceToggleAction == TrayActionKind.None)
        {
            return;
        }
        ActionRequested?.Invoke(_viewModel.ServiceToggleAction, null);
    }

    private void OnFinishSetupClick(object sender, RoutedEventArgs e)
    {
        if (_viewModel.FinishSetupAction == TrayActionKind.None)
        {
            return;
        }
        _visibility.OnDeactivated();
        HideFlyoutInternal();
        ActionRequested?.Invoke(_viewModel.FinishSetupAction, null);
    }

    private void OnFeedbackActionClick(object sender, RoutedEventArgs e)
    {
        if (_viewModel.FeedbackAction == TrayActionKind.None)
        {
            return;
        }
        ActionRequested?.Invoke(_viewModel.FeedbackAction, _viewModel.FeedbackSettingsUri);
    }

    private void OnOpenBrowxaiClick(object sender, RoutedEventArgs e)
    {
        _visibility.OnDeactivated();
        HideFlyoutInternal();
        ActionRequested?.Invoke(TrayActionKind.OpenBrowxai, null);
    }

    private void OnQuitClick(object sender, RoutedEventArgs e)
    {
        _visibility.OnDeactivated();
        HideFlyoutInternal();
        ActionRequested?.Invoke(TrayActionKind.Quit, null);
    }

    private Brush? ResolveStatusBrush(TrayIconStatus status) => status switch
    {
        TrayIconStatus.Active => ResolveThemeBrush("BrowxaiStatusActiveBrush"),
        TrayIconStatus.Warning => ResolveThemeBrush("BrowxaiStatusWarningBrush"),
        TrayIconStatus.Stopped => ResolveThemeBrush("BrowxaiStatusStoppedBrush"),
        _ => ResolveThemeBrush("BrowxaiStatusNeutralBrush"),
    };

    private Brush? ResolveRowStateBrush(TrayRowVisualState state) => state switch
    {
        TrayRowVisualState.Ok => ResolveThemeBrush("BrowxaiStatusActiveBrush"),
        TrayRowVisualState.Warning => ResolveThemeBrush("BrowxaiStatusWarningBrush"),
        _ => ResolveThemeBrush("BrowxaiStatusNeutralBrush"),
    };

    private Brush? ResolveThemeBrush(string key)
    {
        if (RootPanel.Resources.TryGetValue(key, out var local) && local is Brush lb)
        {
            return lb;
        }
        if (Application.Current?.Resources is { } res && res.TryGetValue(key, out var val) && val is Brush brush)
        {
            return brush;
        }
        return null;
    }

    private Style? ResolveThemeStyle(string key)
    {
        if (RootPanel.Resources.TryGetValue(key, out var local) && local is Style ls)
        {
            return ls;
        }
        if (Application.Current?.Resources is { } res && res.TryGetValue(key, out var val) && val is Style style)
        {
            return style;
        }
        return null;
    }

    [DllImport("user32.dll", SetLastError = true)]
    private static extern nint GetWindowLongPtrW(nint hWnd, int nIndex);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern nint SetWindowLongPtrW(nint hWnd, int nIndex, nint dwNewLong);

    [DllImport("dwmapi.dll", ExactSpelling = true)]
    private static extern int DwmSetWindowAttribute(
        nint hwnd,
        uint dwAttribute,
        ref uint pvAttribute,
        uint cbAttribute);
}
