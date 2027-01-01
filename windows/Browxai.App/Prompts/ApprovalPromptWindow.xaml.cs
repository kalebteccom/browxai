#nullable enable

using System;
using System.Runtime.InteropServices;
using System.Threading.Tasks;
using Browxai.App.Host;
using Browxai.Core;
using Microsoft.UI.Dispatching;
using Microsoft.UI.Windowing;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Input;
using Windows.Graphics;
using Windows.System;
using WinRT.Interop;
using DispatcherQueueTimer = Microsoft.UI.Dispatching.DispatcherQueueTimer;

namespace Browxai.App.Prompts;

/// <summary>
/// Modal Windows approval window driven strictly by <see cref="PromptContent"/> and
/// <see cref="PromptModalController"/> (RFC 0028 sections 4.1, 4.2; S1, S2, S4, S5, S14).
///
/// Security &amp; UX invariants:
/// - Deny (index 0, <see cref="PromptContent.DefaultButtonIndex"/>) is ALWAYS the default
///   focused button on open, styled with <c>BrowxaiBrandButtonStyle</c>, and enabled at t = 0 ms.
/// - Clickjacking 750 ms activation guard: Allow and Always Allow checkbox are disabled for
///   750 ms monotonic after EVERY activation event, re-enabled only once the guard expires.
/// - <c>Escape</c> always triggers <see cref="PromptPress.Escape"/> (Deny); closing yields
///   <see cref="PromptPress.Abandoned"/> (Deny).
/// - DPI-scaled measured sizing clamped to active monitor work area with pinned bottom button row.
/// - Non-topmost (<c>IsAlwaysOnTop = false</c>) and exposes <see cref="WindowHandle"/> so
///   <c>WindowsOwnerAuthenticator.AuthenticateForOwnerProof(hwnd, ...)</c> parents Windows Hello
///   or CredUI directly over this window.
/// </summary>
public sealed partial class ApprovalPromptWindow : Window
{
    private const uint DwmwaWindowCornerPreference = 33;
    private const uint DwmwcpRound = 2;

    private readonly AppStrings _strings;
    private readonly PromptModalController _controller;
    private readonly DispatcherQueueTimer _activationGuardTimer;
    private readonly TaskCompletionSource<PromptReturn> _decisionTcs =
        new(TaskCreationOptions.RunContinuationsAsynchronously);
    private bool _allowCloseNow;
    private bool _authenticating;

    public string RequestId { get; }
    public nint WindowHandle => WindowNative.GetWindowHandle(this);
    public Task<PromptReturn> DecisionTask => _decisionTcs.Task;

    public ApprovalPromptWindow(string requestId, PromptContent content, AppStrings? strings = null)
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

    /// <summary>
    /// Transition the open modal into owner-verification state while keeping its Win32
    /// <see cref="WindowHandle"/> alive as the parent HWND for Windows Hello / CredUI.
    /// </summary>
    public void BeginAuthenticating(string statusText)
    {
        _authenticating = true;
        _activationGuardTimer.Stop();
        DenyButton.IsEnabled = false;
        AllowButton.IsEnabled = false;
        AlwaysAllowCheckBox.IsEnabled = false;
        AuthStatusText.Text = OperatorPromptModel.SanitizeOneLine(statusText, 120);
        AuthStatusText.Visibility = Visibility.Visible;
        ResizeToMeasuredContent();
    }

    /// <summary>
    /// Close the approval modal cleanly after authentication completes or when the daemon
    /// cancels/times out the request.
    /// </summary>
    public void CloseModal(bool abandoned = false)
    {
        _activationGuardTimer.Stop();
        if (abandoned && _controller.OnWindowClosed() is { } ret)
        {
            _decisionTcs.TrySetResult(ret);
        }
        _allowCloseNow = true;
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
            // S14 invariant: never cover UAC or Windows Hello with persistent topmost.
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
            ? LocalizedAppStrings.Render(_strings, "windows.prompt.approval-window-title")
            : content.Title;
        TitleText.Text = content.Title;
        InformativeText.Text = content.Informative;

        var fullPath = !string.IsNullOrWhiteSpace(content.CanonicalPathLine)
            ? content.CanonicalPathLine
            : content.IconPath;
        if (!string.IsNullOrEmpty(content.CanonicalIdentityLine)
            || !string.IsNullOrEmpty(fullPath)
            || !string.IsNullOrEmpty(content.SignerLine))
        {
            var identityLine = content.CanonicalIdentityLine ?? content.AppName ?? string.Empty;
            if (!string.IsNullOrEmpty(content.SignerLine))
            {
                var duplicateSuffix = $" ({content.SignerLine})";
                if (identityLine.EndsWith(duplicateSuffix, StringComparison.Ordinal))
                {
                    identityLine = identityLine[..^duplicateSuffix.Length];
                }
            }
            CanonicalIdentityText.Text = identityLine;
            if (!string.IsNullOrWhiteSpace(fullPath))
            {
                CanonicalPathText.Text = OperatorPromptModel.SanitizeOneLine(fullPath, 4096);
                CanonicalPathText.Visibility = Visibility.Visible;
            }
            else
            {
                CanonicalPathText.Text = string.Empty;
                CanonicalPathText.Visibility = Visibility.Collapsed;
            }
            SignerLineText.Text = content.SignerLine ?? string.Empty;
            SignerLineText.Visibility = string.IsNullOrEmpty(content.SignerLine)
                ? Visibility.Collapsed
                : Visibility.Visible;
            IdentityCard.Visibility = Visibility.Visible;
        }
        else
        {
            IdentityCard.Visibility = Visibility.Collapsed;
        }

        // S1 hard invariant: Always Allow checkbox is ALWAYS unchecked and never initially focused,
        // and hidden unless content.CanRemember && PromptAccessoryKind.AlwaysAllow.
        AlwaysAllowCheckBox.IsChecked = _controller.IsAlwaysAllowCheckedInitially;
        AlwaysAllowCheckBox.IsEnabled = false;
        if (_controller.IsAlwaysAllowVisible)
        {
            AlwaysAllowCheckBox.Content = content.Accessory.AlwaysAllowLabel ?? string.Empty;
            AlwaysAllowHelpText.Text = content.Accessory.AlwaysAllowHelp ?? string.Empty;
            AutomationProperties.SetHelpText(AlwaysAllowCheckBox, AlwaysAllowHelpText.Text);
            AlwaysAllowContainer.Visibility = Visibility.Visible;
        }
        else
        {
            AutomationProperties.SetHelpText(AlwaysAllowCheckBox, string.Empty);
            AlwaysAllowContainer.Visibility = Visibility.Collapsed;
        }

        DenyButton.Content = content.Buttons.Count > 0
            ? content.Buttons[0]
            : LocalizedAppStrings.Render(_strings, "prompt.button.deny");
        AllowButton.Content = content.Buttons.Count > 1
            ? content.Buttons[1]
            : LocalizedAppStrings.Render(_strings, "prompt.button.allow");
        AllowButton.IsEnabled = false;
    }

    private void OnRootLoaded(object sender, RoutedEventArgs e)
    {
        ResizeToMeasuredContent();
        if (RootPanel.XamlRoot is { } root)
        {
            root.Changed += OnXamlRootChanged;
        }
        // S1 hard invariant: Deny (default button index 0) always takes initial keyboard focus.
        DenyButton.Focus(FocusState.Programmatic);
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
        var maxHeightDip = Math.Max(300, (int)Math.Floor((workArea.Height / scale) * 0.85) - 48);
        var widthDip = Math.Min(460, maxWidthDip);

        RootPanel.Width = widthDip;
        RootPanel.Measure(new Windows.Foundation.Size(widthDip, maxHeightDip));
        var heightDip = Math.Clamp((int)Math.Ceiling(RootPanel.DesiredSize.Height) + 44, 280, maxHeightDip);

        var pxWidth = Math.Clamp((int)Math.Round((widthDip + 16) * scale), 320, workArea.Width);
        var pxHeight = Math.Clamp((int)Math.Round(heightDip * scale), 280, workArea.Height);
        var x = workArea.X + Math.Max(0, (workArea.Width - pxWidth) / 2);
        var y = workArea.Y + Math.Max(0, (workArea.Height - pxHeight) / 2);
        AppWindow.MoveAndResize(new RectInt32(x, y, pxWidth, pxHeight));
    }

    private void OnWindowActivated(object sender, WindowActivatedEventArgs args)
    {
        if (args.WindowActivationState == WindowActivationState.Deactivated || _controller.IsCompleted || _authenticating)
        {
            return;
        }

        // Security item 3: restart 750 ms monotonic clickjacking guard on EVERY activation.
        _controller.OnActivated();
        AllowButton.IsEnabled = false;
        AlwaysAllowCheckBox.IsEnabled = false;
        _activationGuardTimer.Stop();
        _activationGuardTimer.Interval = TimeSpan.FromMilliseconds(Math.Max(1, _controller.Guard.RemainingGuardMs));
        _activationGuardTimer.Start();

        DenyButton.Focus(FocusState.Programmatic);
    }

    private void OnActivationGuardTick(DispatcherQueueTimer sender, object args)
    {
        if (_controller.IsCompleted || _authenticating)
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
        AllowButton.IsEnabled = _controller.IsAllowOrConfirmEnabledNow;
        AlwaysAllowCheckBox.IsEnabled = _controller.IsAlwaysAllowEnabledNow;
    }

    private void OnRootKeyDown(object sender, KeyRoutedEventArgs e)
    {
        if (e.Key == VirtualKey.Escape && !_controller.IsCompleted)
        {
            e.Handled = true;
            if (_controller.TryPressEscape() is { } ret)
            {
                _activationGuardTimer.Stop();
                _decisionTcs.TrySetResult(ret);
            }
        }
    }

    private void OnDenyClick(object sender, RoutedEventArgs e)
    {
        if (_controller.TryPressButton(0) is { } ret)
        {
            _activationGuardTimer.Stop();
            _decisionTcs.TrySetResult(ret);
        }
    }

    private void OnAllowClick(object sender, RoutedEventArgs e)
    {
        var rememberAlways = _controller.IsAlwaysAllowVisible && AlwaysAllowCheckBox.IsChecked == true;
        if (_controller.TryPressButton(1, rememberAlways: rememberAlways) is { } ret)
        {
            _activationGuardTimer.Stop();
            _decisionTcs.TrySetResult(ret);
        }
    }

    private void OnAppWindowClosing(AppWindow sender, AppWindowClosingEventArgs args)
    {
        if (!_controller.IsCompleted)
        {
            _activationGuardTimer.Stop();
            if (_controller.OnWindowClosed() is { } ret)
            {
                _decisionTcs.TrySetResult(ret);
            }
        }
        else if (!_allowCloseNow)
        {
            // Keep HWND intact while Windows Hello / CredUI is active over this window.
            args.Cancel = true;
        }
    }

    [DllImport("dwmapi.dll", ExactSpelling = true)]
    private static extern int DwmSetWindowAttribute(
        nint hwnd,
        uint dwAttribute,
        ref uint pvAttribute,
        uint cbAttribute);
}
