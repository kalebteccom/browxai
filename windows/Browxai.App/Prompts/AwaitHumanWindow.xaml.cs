#nullable enable

using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Threading.Tasks;
using Browxai.App.Host;
using Browxai.Core;
using Microsoft.UI.Dispatching;
using Microsoft.UI.Windowing;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Windows.Graphics;
using Windows.System;
using WinRT.Interop;
using DispatcherQueueTimer = Microsoft.UI.Dispatching.DispatcherQueueTimer;

namespace Browxai.App.Prompts;

/// <summary>
/// Modal Windows prompt for <c>await_human</c> requests (<see cref="OperatorPromptKind.Acknowledge"/>,
/// <see cref="OperatorPromptKind.Confirm"/>, <see cref="OperatorPromptKind.Choose"/>,
/// <see cref="OperatorPromptKind.Input"/>) driven strictly by <see cref="PromptContent"/>
/// and <see cref="PromptModalController"/>.
///
/// Security &amp; UX invariants:
/// - 750 ms monotonic clickjacking activation guard disables affirmative/submit buttons for
///   750 ms after EVERY activation while keeping Cancel/Stop/No and Escape live at t = 0 ms.
/// - Secret inputs (<see cref="PromptAccessoryKind.SecretText"/>) stay masked inside a
///   <see cref="PasswordBox"/> (<see cref="PasswordRevealMode.Hidden"/>), are never logged
///   or placed in tooltips/notices, and are cleared immediately upon close.
/// - DPI-scaled measured sizing clamped to active monitor work area with pinned bottom button row.
/// </summary>
public sealed partial class AwaitHumanWindow : Window
{
    private const uint DwmwaWindowCornerPreference = 33;
    private const uint DwmwcpRound = 2;

    private readonly AppStrings _strings;
    private readonly PromptModalController _controller;
    private readonly DispatcherQueueTimer _activationGuardTimer;
    private readonly List<Button> _actionButtons = [];
    private readonly TaskCompletionSource<PromptReturn> _decisionTcs =
        new(TaskCreationOptions.RunContinuationsAsynchronously);
    private Button? _defaultButton;

    public string RequestId { get; }
    public nint WindowHandle => WindowNative.GetWindowHandle(this);
    public Task<PromptReturn> DecisionTask => _decisionTcs.Task;

    public AwaitHumanWindow(string requestId, PromptContent content, AppStrings? strings = null)
    {
        ArgumentNullException.ThrowIfNull(requestId);
        ArgumentNullException.ThrowIfNull(content);

        RequestId = requestId;
        _strings = strings ?? AppStrings.EnglishFallback;
        _controller = new PromptModalController(content);

        InitializeComponent();
        _activationGuardTimer = DispatcherQueue.CreateTimer();
        _activationGuardTimer.IsRepeating = false;
        _activationGuardTimer.Tick += OnActivationGuardTick;

        ConfigureWindow();
        BindContent(content);

        RootPanel.Loaded += OnRootLoaded;
        Activated += OnWindowActivated;
        AppWindow.Closing += OnAppWindowClosing;
    }

    public void CloseModal(bool abandoned = false)
    {
        _activationGuardTimer.Stop();
        if (abandoned && _controller.OnWindowClosed() is { } ret)
        {
            _decisionTcs.TrySetResult(ret);
        }
        ClearSecretBuffer();
        try
        {
            Close();
        }
        catch
        {
            // Ignore close races during shutdown.
        }
    }

    private void ConfigureWindow()
    {
        if (AppWindow.Presenter is OverlappedPresenter presenter)
        {
            presenter.IsResizable = false;
            presenter.IsMaximizable = false;
            presenter.IsMinimizable = false;
            presenter.IsAlwaysOnTop = false;
        }

        var hwnd = WindowHandle;
        if (hwnd != 0)
        {
            var cornerPref = DwmwcpRound;
            _ = DwmSetWindowAttribute(hwnd, DwmwaWindowCornerPreference, ref cornerPref, sizeof(uint));
        }
    }

    private void BindContent(PromptContent content)
    {
        Title = string.IsNullOrWhiteSpace(content.Title)
            ? LocalizedAppStrings.Render(_strings, "tray.app-name")
            : content.Title;
        TitleText.Text = content.Title;
        InformativeText.Text = content.Informative;

        AutomationProperties.SetName(ChoicesListView, LocalizedAppStrings.Render(_strings, "windows.prompt.a11y.choices"));
        AutomationProperties.SetName(PlainInputBox, LocalizedAppStrings.Render(_strings, "windows.prompt.a11y.plain-input"));
        AutomationProperties.SetName(SecretInputBox, LocalizedAppStrings.Render(_strings, "windows.prompt.a11y.secret-input"));

        PlainInputBox.MaxLength = OperatorChannelProtocol.MaxInputChars;
        SecretInputBox.MaxLength = OperatorChannelProtocol.MaxInputChars;
        SecretInputBox.PasswordRevealMode = PasswordRevealMode.Hidden;

        switch (content.Accessory.Kind)
        {
            case PromptAccessoryKind.Choices when content.Accessory.Choices is { Count: > 0 } choices:
                ChoicesListView.ItemsSource = choices;
                ChoicesListView.SelectionChanged += (_, _) => SyncButtonEnabledStates();
                ChoicesListView.Visibility = Visibility.Visible;
                break;
            case PromptAccessoryKind.Text:
                PlainInputBox.Visibility = Visibility.Visible;
                break;
            case PromptAccessoryKind.SecretText:
                SecretInputBox.Visibility = Visibility.Visible;
                break;
        }

        ButtonsPanel.Children.Clear();
        _actionButtons.Clear();
        for (var i = 0; i < content.Buttons.Count; i++)
        {
            var idx = i;
            var btn = new Button
            {
                Content = content.Buttons[i],
                MinWidth = 96,
                MinHeight = 44,
                IsEnabled = _controller.IsButtonEnabledNow(idx),
            };
            btn.Click += (_, _) => OnActionButtonClick(idx);
            if (idx == content.DefaultButtonIndex)
            {
                _defaultButton = btn;
            }
            _actionButtons.Add(btn);
            ButtonsPanel.Children.Add(btn);
        }
    }

    private void OnRootLoaded(object sender, RoutedEventArgs e)
    {
        ResizeToMeasuredContent();
        if (RootPanel.XamlRoot is { } root)
        {
            root.Changed += OnXamlRootChanged;
        }
        if (_controller.Content.Accessory.Kind == PromptAccessoryKind.SecretText)
        {
            SecretInputBox.Focus(FocusState.Programmatic);
        }
        else if (_controller.Content.Accessory.Kind == PromptAccessoryKind.Text)
        {
            PlainInputBox.Focus(FocusState.Programmatic);
        }
        else if (_defaultButton is not null)
        {
            _defaultButton.Focus(FocusState.Programmatic);
        }
    }

    private void OnXamlRootChanged(XamlRoot sender, XamlRootChangedEventArgs args)
    {
        ResizeToMeasuredContent();
    }

    private void ResizeToMeasuredContent()
    {
        var scale = RootPanel.XamlRoot is { RasterizationScale: > 0 } root ? root.RasterizationScale : 1.0;
        var displayArea = DisplayArea.GetFromWindowId(AppWindow.Id, DisplayAreaFallback.Primary);
        var workArea = displayArea.WorkArea;

        var maxWidthDip = Math.Max(320, (int)Math.Floor((workArea.Width / scale) * 0.9) - 24);
        var maxHeightDip = Math.Max(280, (int)Math.Floor((workArea.Height / scale) * 0.85) - 48);
        var widthDip = Math.Min(460, maxWidthDip);

        RootPanel.Width = widthDip;
        RootPanel.Measure(new Windows.Foundation.Size(widthDip, maxHeightDip));
        var heightDip = Math.Clamp((int)Math.Ceiling(RootPanel.DesiredSize.Height) + 44, 260, maxHeightDip);

        var pxWidth = Math.Clamp((int)Math.Round((widthDip + 16) * scale), 320, workArea.Width);
        var pxHeight = Math.Clamp((int)Math.Round(heightDip * scale), 260, workArea.Height);
        var x = workArea.X + Math.Max(0, (workArea.Width - pxWidth) / 2);
        var y = workArea.Y + Math.Max(0, (workArea.Height - pxHeight) / 2);
        AppWindow.MoveAndResize(new RectInt32(x, y, pxWidth, pxHeight));
    }

    private void OnWindowActivated(object sender, WindowActivatedEventArgs args)
    {
        if (args.WindowActivationState == WindowActivationState.Deactivated || _controller.IsCompleted)
        {
            return;
        }

        // Security item 3: restart 750 ms monotonic clickjacking guard on EVERY activation.
        _controller.OnActivated();
        SyncButtonEnabledStates();
        _activationGuardTimer.Stop();
        _activationGuardTimer.Interval = TimeSpan.FromMilliseconds(Math.Max(1, _controller.Guard.RemainingGuardMs));
        _activationGuardTimer.Start();
    }

    private void OnActivationGuardTick(DispatcherQueueTimer sender, object args)
    {
        if (_controller.IsCompleted)
        {
            return;
        }
        var remaining = _controller.Guard.RemainingGuardMs;
        if (remaining > 0)
        {
            _activationGuardTimer.Interval = TimeSpan.FromMilliseconds(remaining);
            _activationGuardTimer.Start();
            return;
        }
        SyncButtonEnabledStates();
    }

    private void SyncButtonEnabledStates()
    {
        for (var i = 0; i < _actionButtons.Count; i++)
        {
            _actionButtons[i].IsEnabled = _controller.IsButtonEnabledNow(i, ChoicesListView.SelectedIndex);
        }
    }

    private void OnRootKeyDown(object sender, KeyRoutedEventArgs e)
    {
        if (e.Key == VirtualKey.Escape && !_controller.IsCompleted)
        {
            e.Handled = true;
            if (_controller.TryPressEscape() is { } ret)
            {
                _activationGuardTimer.Stop();
                ClearSecretBuffer();
                _decisionTcs.TrySetResult(ret);
            }
        }
    }

    private void OnActionButtonClick(int buttonIndex)
    {
        int? selected = _controller.Content.Accessory.Kind == PromptAccessoryKind.Choices && ChoicesListView.SelectedIndex >= 0
            ? ChoicesListView.SelectedIndex
            : null;
        string? text = _controller.Content.Accessory.Kind switch
        {
            PromptAccessoryKind.Text => PlainInputBox.Text,
            PromptAccessoryKind.SecretText => SecretInputBox.Password,
            _ => null,
        };
        if (_controller.TryPressButton(buttonIndex, selected: selected, text: text) is { } ret)
        {
            _activationGuardTimer.Stop();
            ClearSecretBuffer();
            _decisionTcs.TrySetResult(ret);
        }
    }

    private void OnAppWindowClosing(AppWindow sender, AppWindowClosingEventArgs args)
    {
        _activationGuardTimer.Stop();
        if (_controller.OnWindowClosed() is { } ret)
        {
            _decisionTcs.TrySetResult(ret);
        }
        ClearSecretBuffer();
    }

    private void ClearSecretBuffer()
    {
        try
        {
            SecretInputBox.Password = string.Empty;
        }
        catch
        {
            // Ignore if visual tree already torn down.
        }
    }

    [DllImport("dwmapi.dll", ExactSpelling = true)]
    private static extern int DwmSetWindowAttribute(
        nint hwnd,
        uint dwAttribute,
        ref uint pvAttribute,
        uint cbAttribute);
}
