#nullable enable

using System;
using System.Runtime.InteropServices;
using System.Threading.Tasks;
using Browxai.Core;
using Microsoft.UI.Windowing;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Input;
using Windows.Graphics;
using Windows.System;
using WinRT.Interop;

namespace Browxai.App.Prompts;

/// <summary>
/// Modal Windows approval window driven strictly by <see cref="PromptContent"/>
/// (RFC 0028 sections 4.1, 4.2; S1, S2, S4, S5, S14).
///
/// Security invariants:
/// - Deny (index 0, <see cref="PromptContent.DefaultButtonIndex"/>) is ALWAYS the default
///   focused button on open, and <c>Escape</c> always triggers <see cref="PromptPress.Escape"/>
///   (evaluating to <see cref="OperatorDecision.Deny"/>).
/// - Always Allow checkbox is ALWAYS unchecked and unfocused on open, and collapsed whenever
///   <c>!Content.CanRemember</c> (R7 env allows, cooldown, unsigned, permabanned).
/// - Displays canonical Windows identity and verified signer line; never raw unsanitized strings.
/// - Non-topmost (<c>IsAlwaysOnTop = false</c>) and exposes <see cref="WindowHandle"/> so
///   <c>WindowsOwnerAuthenticator.AuthenticateForOwnerProof(hwnd, ...)</c> parents Windows Hello
///   or CredUI directly over this window.
/// </summary>
public sealed partial class ApprovalPromptWindow : Window
{
    private const uint DwmwaWindowCornerPreference = 33;
    private const uint DwmwcpRound = 2;

    private readonly PromptContent _content;
    private readonly TaskCompletionSource<PromptReturn> _decisionTcs =
        new(TaskCreationOptions.RunContinuationsAsynchronously);
    private bool _decisionDelivered;
    private bool _allowCloseNow;

    public string RequestId { get; }
    public nint WindowHandle => WindowNative.GetWindowHandle(this);
    public Task<PromptReturn> DecisionTask => _decisionTcs.Task;

    public ApprovalPromptWindow(string requestId, PromptContent content)
    {
        ArgumentNullException.ThrowIfNull(requestId);
        ArgumentNullException.ThrowIfNull(content);

        RequestId = requestId;
        _content = content;

        InitializeComponent();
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
        DenyButton.IsEnabled = false;
        AllowButton.IsEnabled = false;
        AlwaysAllowCheckBox.IsEnabled = false;
        AuthStatusText.Text = OperatorPromptModel.SanitizeOneLine(statusText, 120);
        AuthStatusText.Visibility = Visibility.Visible;
    }

    /// <summary>
    /// Close the approval modal cleanly after authentication completes or when the daemon
    /// cancels/times out the request.
    /// </summary>
    public void CloseModal(bool abandoned = false)
    {
        if (abandoned)
        {
            CompleteDecision(new PromptReturn(PromptPress.Abandoned));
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

        AppWindow.Resize(new SizeInt32(480, 520));

        var hwnd = WindowHandle;
        if (hwnd != 0)
        {
            var cornerPref = DwmwcpRound;
            _ = DwmSetWindowAttribute(hwnd, DwmwaWindowCornerPreference, ref cornerPref, sizeof(uint));
        }
    }

    private void BindContent(PromptContent content)
    {
        Title = content.Title;
        TitleText.Text = content.Title;
        InformativeText.Text = content.Informative;

        if (!string.IsNullOrEmpty(content.CanonicalIdentityLine) || !string.IsNullOrEmpty(content.SignerLine))
        {
            CanonicalIdentityText.Text = content.CanonicalIdentityLine ?? content.AppName ?? string.Empty;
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
        AlwaysAllowCheckBox.IsChecked = content.AlwaysAllowCheckedByDefault;
        if (content.CanRemember && content.Accessory.Kind == PromptAccessoryKind.AlwaysAllow)
        {
            AlwaysAllowCheckBox.Content = content.Accessory.AlwaysAllowLabel ?? string.Empty;
            AlwaysAllowHelpText.Text = content.Accessory.AlwaysAllowHelp ?? string.Empty;
            AlwaysAllowContainer.Visibility = Visibility.Visible;
        }
        else
        {
            AlwaysAllowContainer.Visibility = Visibility.Collapsed;
        }

        DenyButton.Content = content.Buttons.Count > 0 ? content.Buttons[0] : "Deny";
        AllowButton.Content = content.Buttons.Count > 1 ? content.Buttons[1] : "Allow";
    }

    private void OnRootLoaded(object sender, RoutedEventArgs e)
    {
        // S1 hard invariant: Deny (default button index 0) always takes initial keyboard focus.
        DenyButton.Focus(FocusState.Programmatic);
    }

    private void OnWindowActivated(object sender, WindowActivatedEventArgs args)
    {
        if (args.WindowActivationState != WindowActivationState.Deactivated && !_decisionDelivered)
        {
            DenyButton.Focus(FocusState.Programmatic);
        }
    }

    private void OnRootKeyDown(object sender, KeyRoutedEventArgs e)
    {
        if (e.Key == VirtualKey.Escape && !_decisionDelivered)
        {
            e.Handled = true;
            CompleteDecision(new PromptReturn(PromptPress.Escape));
        }
    }

    private void OnDenyClick(object sender, RoutedEventArgs e)
    {
        CompleteDecision(new PromptReturn(PromptPress.Button(0)));
    }

    private void OnAllowClick(object sender, RoutedEventArgs e)
    {
        var rememberAlways = _content.CanRemember
            && _content.Accessory.Kind == PromptAccessoryKind.AlwaysAllow
            && AlwaysAllowCheckBox.IsChecked == true;
        CompleteDecision(new PromptReturn(PromptPress.Button(1), RememberAlways: rememberAlways));
    }

    private void OnAppWindowClosing(AppWindow sender, AppWindowClosingEventArgs args)
    {
        if (!_decisionDelivered)
        {
            CompleteDecision(new PromptReturn(PromptPress.Abandoned));
        }
        else if (!_allowCloseNow)
        {
            // Keep HWND intact while Windows Hello / CredUI is active over this window.
            args.Cancel = true;
        }
    }

    private void CompleteDecision(PromptReturn result)
    {
        if (_decisionDelivered)
        {
            return;
        }
        _decisionDelivered = true;
        _decisionTcs.TrySetResult(result);
    }

    [DllImport("dwmapi.dll", ExactSpelling = true)]
    private static extern int DwmSetWindowAttribute(
        nint hwnd,
        uint dwAttribute,
        ref uint pvAttribute,
        uint cbAttribute);
}
