#nullable enable

using System;
using System.Runtime.InteropServices;
using Browxai.Core;
using Microsoft.UI;
using Microsoft.UI.Composition.SystemBackdrops;
using Microsoft.UI.Windowing;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Media;
using Windows.Graphics;
using Windows.System;
using Windows.UI;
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
///   modal, <c>await_human</c> prompt, or Windows Hello prompt opens.
/// - Non-truncating version footer (<c>TextTrimming="None"</c>, <c>TextWrapping="Wrap"</c>)
///   with full sanitized tooltip.
/// - Zero decorative transitions on open/close (UI rules M1, M2).
/// </summary>
public sealed partial class TrayFlyoutWindow : Window
{
    private const int GwlExStyle = -20;
    private const nint WsExToolWindow = 0x00000080;
    private const nint WsExAppWindow = 0x00040000;
    private const uint DwmwaWindowCornerPreference = 33;
    private const uint DwmwcpRound = 2;

    private readonly TrayFlyoutVisibilityController _visibility = new(useMouseDismissHook: false);
    private TrayFlyoutViewModel _viewModel = TrayFlyoutModel.BuildLoadingModel();
    private bool _suppressControlEvents;
    private bool _isClosingForShutdown;

    public event Action<TrayActionKind, string?>? ActionRequested;

    public nint WindowHandle => WindowNative.GetWindowHandle(this);

    public TrayFlyoutVisibilityController VisibilityController => _visibility;

    public TrayFlyoutWindow()
    {
        InitializeComponent();
        ConfigureWindowChrome();
        Activated += OnWindowActivated;
        AppWindow.Closing += OnAppWindowClosing;
        ApplyViewModel(_viewModel);
        AppWindow.Hide();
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
            HeaderStatusDot.Background = CreateStatusBrush(viewModel.IconStatus);

            ServiceToggle.IsOn = viewModel.ServiceOn;
            ServiceToggle.IsEnabled = viewModel.ServiceToggleEnabled;

            if (!string.IsNullOrEmpty(viewModel.FinishSetupLine) && viewModel.FinishSetupAction != TrayActionKind.None)
            {
                FinishSetupText.Text = viewModel.FinishSetupLine;
                FinishSetupButton.Visibility = Visibility.Visible;
            }
            else
            {
                FinishSetupButton.Visibility = Visibility.Collapsed;
            }

            RebuildRows(viewModel);

            if (!string.IsNullOrEmpty(viewModel.Feedback))
            {
                FeedbackText.Text = viewModel.Feedback;
                FeedbackCard.Visibility = Visibility.Visible;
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
                FeedbackCard.Visibility = Visibility.Collapsed;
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
    }

    public void ToggleFromTrayClick(TrayAnchorMetrics anchor)
    {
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

    public void PrepareForShutdown()
    {
        _isClosingForShutdown = true;
        _visibility.OnCrashOrExit();
        HideFlyoutInternal();
    }

    private void ShowAnchored(TrayAnchorMetrics anchor)
    {
        var desiredWidthDip = Math.Max(TrayFlyoutModel.DefaultFlyoutWidthDip, _viewModel.MinimumFooterWidthDip + 32);
        RootPanel.Width = desiredWidthDip;
        RootPanel.Measure(new Windows.Foundation.Size(desiredWidthDip, double.PositiveInfinity));
        var desiredHeightDip = Math.Clamp((int)Math.Ceiling(RootPanel.DesiredSize.Height) + 4, 240, 640);

        var bounds = TrayFlyoutModel.ComputeFlyoutBounds(
            anchor.TrayIconRect,
            desiredWidthDip,
            desiredHeightDip,
            anchor.MonitorWorkArea,
            anchor.DpiScale);

        AppWindow.MoveAndResize(new RectInt32(bounds.Left, bounds.Top, bounds.Width, bounds.Height));
        AppWindow.Show();
        Activate();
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
        if (DesktopAcrylicController.IsSupported())
        {
            SystemBackdrop = new DesktopAcrylicBackdrop();
        }
        else if (MicaController.IsSupported())
        {
            SystemBackdrop = new MicaBackdrop();
        }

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
        foreach (var row in viewModel.Rows)
        {
            var card = new Border
            {
                Padding = new Thickness(10, 8, 10, 8),
                CornerRadius = new CornerRadius(6),
                BorderThickness = new Thickness(1),
                BorderBrush = ResolveThemeBrush("CardStrokeColorDefaultBrush", Color.FromArgb(40, 128, 128, 128)),
                Background = ResolveThemeBrush("CardBackgroundFillColorDefaultBrush", Color.FromArgb(24, 128, 128, 128)),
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
                Background = CreateRowStateBrush(row.State),
            };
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
                FontSize = 12,
                Foreground = ResolveThemeBrush("TextFillColorSecondaryBrush", Color.FromArgb(200, 110, 110, 110)),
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
                    OnContent = string.Empty,
                    OffContent = string.Empty,
                    IsOn = row.ToggleIsOn,
                    IsEnabled = row.ActionEnabled,
                    VerticalAlignment = VerticalAlignment.Center,
                };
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
                    MinHeight = 32,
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
        if (args.WindowActivationState == WindowActivationState.Deactivated)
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
            _visibility.OnDeactivated();
            HideFlyoutInternal();
        }
    }

    private void OnRootKeyDown(object sender, KeyRoutedEventArgs e)
    {
        if (e.Key == VirtualKey.Escape && _visibility.OnEscapePressed())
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

    private static SolidColorBrush CreateStatusBrush(TrayIconStatus status) => status switch
    {
        TrayIconStatus.Active => new SolidColorBrush(Color.FromArgb(255, 22, 163, 74)),
        TrayIconStatus.Warning => new SolidColorBrush(Color.FromArgb(255, 217, 119, 6)),
        TrayIconStatus.Stopped => new SolidColorBrush(Color.FromArgb(255, 220, 38, 38)),
        _ => new SolidColorBrush(Color.FromArgb(255, 148, 163, 184)),
    };

    private static SolidColorBrush CreateRowStateBrush(TrayRowVisualState state) => state switch
    {
        TrayRowVisualState.Ok => new SolidColorBrush(Color.FromArgb(255, 22, 163, 74)),
        TrayRowVisualState.Warning => new SolidColorBrush(Color.FromArgb(255, 217, 119, 6)),
        TrayRowVisualState.Off => new SolidColorBrush(Color.FromArgb(255, 148, 163, 184)),
        _ => new SolidColorBrush(Color.FromArgb(255, 100, 116, 139)),
    };

    private static Brush ResolveThemeBrush(string key, Color fallback)
    {
        if (Application.Current?.Resources is { } res && res.TryGetValue(key, out var val) && val is Brush brush)
        {
            return brush;
        }
        return new SolidColorBrush(fallback);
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
