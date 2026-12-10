#nullable enable

using System;
using System.Runtime.InteropServices;
using System.Threading.Tasks;
using Browxai.Core;
using Microsoft.UI.Windowing;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Windows.Graphics;
using Windows.System;
using WinRT.Interop;

namespace Browxai.App.Prompts;

/// <summary>
/// Modal Windows prompt for <c>await_human</c> requests (<see cref="OperatorPromptKind.Acknowledge"/>,
/// <see cref="OperatorPromptKind.Confirm"/>, <see cref="OperatorPromptKind.Choose"/>,
/// <see cref="OperatorPromptKind.Input"/>) driven strictly by <see cref="PromptContent"/>.
///
/// Secret inputs (<see cref="PromptAccessoryKind.SecretText"/>) stay masked inside a
/// <see cref="PasswordBox"/> (<see cref="PasswordRevealMode.Hidden"/>), are never logged
/// or placed in tooltips/notices, and are cleared immediately upon close.
/// </summary>
public sealed partial class AwaitHumanWindow : Window
{
    private const uint DwmwaWindowCornerPreference = 33;
    private const uint DwmwcpRound = 2;

    private readonly PromptContent _content;
    private readonly TaskCompletionSource<PromptReturn> _decisionTcs =
        new(TaskCreationOptions.RunContinuationsAsynchronously);
    private Button? _defaultButton;
    private bool _decisionDelivered;

    public string RequestId { get; }
    public nint WindowHandle => WindowNative.GetWindowHandle(this);
    public Task<PromptReturn> DecisionTask => _decisionTcs.Task;

    public AwaitHumanWindow(string requestId, PromptContent content)
    {
        ArgumentNullException.ThrowIfNull(requestId);
        ArgumentNullException.ThrowIfNull(content);

        RequestId = requestId;
        _content = content;

        InitializeComponent();
        ConfigureWindow();
        BindContent(content);

        RootPanel.Loaded += OnRootLoaded;
        AppWindow.Closing += OnAppWindowClosing;
    }

    public void CloseModal(bool abandoned = false)
    {
        if (abandoned)
        {
            CompleteDecision(new PromptReturn(PromptPress.Abandoned));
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

        AppWindow.Resize(new SizeInt32(480, 460));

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

        PlainInputBox.MaxLength = OperatorChannelProtocol.MaxInputChars;
        SecretInputBox.MaxLength = OperatorChannelProtocol.MaxInputChars;
        SecretInputBox.PasswordRevealMode = PasswordRevealMode.Hidden;

        switch (content.Accessory.Kind)
        {
            case PromptAccessoryKind.Choices when content.Accessory.Choices is { Count: > 0 } choices:
                ChoicesListView.ItemsSource = choices;
                ChoicesListView.SelectedIndex = 0;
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
        for (var i = 0; i < content.Buttons.Count; i++)
        {
            var idx = i;
            var btn = new Button
            {
                Content = content.Buttons[i],
                MinWidth = 96,
                MinHeight = 40,
            };
            btn.Click += (_, _) => OnActionButtonClick(idx);
            if (idx == content.DefaultButtonIndex)
            {
                _defaultButton = btn;
            }
            ButtonsPanel.Children.Add(btn);
        }
    }

    private void OnRootLoaded(object sender, RoutedEventArgs e)
    {
        if (_content.Accessory.Kind == PromptAccessoryKind.SecretText)
        {
            SecretInputBox.Focus(FocusState.Programmatic);
        }
        else if (_content.Accessory.Kind == PromptAccessoryKind.Text)
        {
            PlainInputBox.Focus(FocusState.Programmatic);
        }
        else if (_defaultButton is not null)
        {
            _defaultButton.Focus(FocusState.Programmatic);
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

    private void OnActionButtonClick(int buttonIndex)
    {
        int? selected = _content.Accessory.Kind == PromptAccessoryKind.Choices && ChoicesListView.SelectedIndex >= 0
            ? ChoicesListView.SelectedIndex
            : null;
        string? text = _content.Accessory.Kind switch
        {
            PromptAccessoryKind.Text => PlainInputBox.Text,
            PromptAccessoryKind.SecretText => SecretInputBox.Password,
            _ => null,
        };
        CompleteDecision(new PromptReturn(PromptPress.Button(buttonIndex), Selected: selected, Text: text));
    }

    private void OnAppWindowClosing(AppWindow sender, AppWindowClosingEventArgs args)
    {
        CompleteDecision(new PromptReturn(PromptPress.Abandoned));
        ClearSecretBuffer();
    }

    private void CompleteDecision(PromptReturn result)
    {
        if (_decisionDelivered)
        {
            return;
        }
        _decisionDelivered = true;
        ClearSecretBuffer();
        _decisionTcs.TrySetResult(result);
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
