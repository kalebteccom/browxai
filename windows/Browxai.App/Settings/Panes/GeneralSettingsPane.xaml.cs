#nullable enable

using System;
using System.Threading.Tasks;
using Browxai.App.Host;
using Browxai.Core;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;

namespace Browxai.App.Settings.Panes;

/// <summary>
/// WinUI 3 Settings &gt; General pane (RFC 0023 / RFC 0028 W3c2, S17):
/// Pane title is "General" (never "Settings" inside "Browxai Settings").
/// Wires Start-at-logon to <see cref="Browxai.Platform.Windows.StartupRegistration"/> (explicit consent
/// before unpackaged Task Scheduler registration + <c>ms-settings:startupapps</c> link),
/// in-memory EN/ES (<c>tú</c>) language selector (usable even under H5 read-only), and honest
/// non-promising rows for guided setup and Store-managed updates.
/// </summary>
public sealed partial class GeneralSettingsPane : UserControl
{
    private readonly ISettingsHostBridge _bridge;
    private readonly AppStrings _strings;
    private readonly ToggleSwitch _startupToggle;
    private readonly TextBlock _startupDetailText;
    private readonly Button _openStartupSettingsBtn;
    private readonly ComboBox _languageCombo;

    private SettingsHostSnapshot? _snapshot;
    private nint _parentHwnd;
    private bool _suppressEvents;
    private bool _startupBusy;

    public GeneralSettingsPane(ISettingsHostBridge bridge)
    {
        _bridge = bridge;
        _strings = bridge.Strings;
        InitializeComponent();

        PaneTitleText.Text = LocalizedAppStrings.Render(_strings, "windows.settings.pane.general");
        PaneIntroText.Text = LocalizedAppStrings.Render(_strings, "windows.settings.general.intro");

        var (startupRow, startupToggle) = SettingsPaneHelpers.MakeToggleRow(
            _strings,
            LocalizedAppStrings.Render(_strings, "windows.settings.general.startup-title"),
            LocalizedAppStrings.Render(_strings, "windows.settings.general.startup-desc"),
            null,
            desired => SettingsPaneHelpers.ObserveUiTask(HandleStartupToggledAsync(desired)));
        _startupToggle = startupToggle;

        _startupDetailText = new TextBlock
        {
            Style = SettingsUiHelpers.ResolveStyle("CaptionTextBlockStyle"),
            Foreground = SettingsUiHelpers.ResolveBrush("TextFillColorSecondaryBrush"),
            TextWrapping = TextWrapping.Wrap,
        };
        _openStartupSettingsBtn = SettingsPaneHelpers.MakeButton(
            LocalizedAppStrings.Render(_strings, "windows.settings.general.startup-open-windows"),
            () => SettingsPaneHelpers.ObserveUiTask(OpenStartupAppsSettingsAsync()));

        SectionsPanel.Children.Add(SettingsPaneHelpers.MakeSectionCard(
            LocalizedAppStrings.Render(_strings, "windows.settings.general.startup-title"),
            null,
            startupRow,
            _startupDetailText,
            _openStartupSettingsBtn));

        var (langRow, langCombo) = SettingsPaneHelpers.MakeComboRow(
            LocalizedAppStrings.Render(_strings, "windows.settings.general.language-title"),
            LocalizedAppStrings.Render(_strings, "windows.settings.general.language-desc"),
            null,
            [
                new("en", LocalizedAppStrings.Render(_strings, "windows.settings.general.language-en")),
                new("es", LocalizedAppStrings.Render(_strings, "windows.settings.general.language-es")),
            ],
            OnLanguageChanged);
        _languageCombo = langCombo;

        SectionsPanel.Children.Add(SettingsPaneHelpers.MakeSectionCard(
            LocalizedAppStrings.Render(_strings, "windows.settings.general.language-title"),
            null,
            langRow));

        SectionsPanel.Children.Add(SettingsPaneHelpers.MakeSectionCard(
            LocalizedAppStrings.Render(_strings, "windows.settings.general.setup-title"),
            LocalizedAppStrings.Render(_strings, "windows.settings.general.setup-desc")));

        SectionsPanel.Children.Add(SettingsPaneHelpers.MakeSectionCard(
            LocalizedAppStrings.Render(_strings, "windows.settings.general.updates-title"),
            LocalizedAppStrings.Render(_strings, "windows.settings.general.updates-desc")));
    }

    public void BindState(SettingsHostSnapshot snapshot, nint parentHwnd)
    {
        _snapshot = snapshot;
        _parentHwnd = parentHwnd;
        _suppressEvents = true;
        try
        {
            var presentation = StartupTaskModel.MapState(snapshot.StartupMode, snapshot.StartupState, _startupBusy, strings: _strings);
            _startupToggle.IsOn = presentation.IsEnabled;
            _startupToggle.IsEnabled = presentation.ToggleInteractive && !snapshot.IsConfigReadOnly && !snapshot.IsFallbackRead;
            _startupDetailText.Text = OperatorPromptModel.SanitizeOneLine(presentation.DetailText, 240);
            _openStartupSettingsBtn.IsEnabled = true;

            // H5 invariant: in-memory language selection stays usable even under read-only mode.
            SettingsPaneHelpers.SelectComboOption(_languageCombo, _bridge.CurrentLanguageCode);
            _languageCombo.IsEnabled = true;
        }
        finally { _suppressEvents = false; }
    }

    private void OnLanguageChanged(string? code)
    {
        if (_suppressEvents || string.IsNullOrWhiteSpace(code)) return;
        _bridge.SetLanguage(code);
    }

    private async Task OpenStartupAppsSettingsAsync()
    {
        try
        {
            await _bridge.OpenWindowsStartupSettingsAsync();
        }
        catch (Exception)
        {
            FeedbackText.Text = SettingsLocalizationModel.FormatUserFacingError(_strings, "generic");
        }
    }

    private async Task HandleStartupToggledAsync(bool desiredEnabled)
    {
        if (_suppressEvents || _startupBusy || _snapshot is null) return;
        if (_snapshot.IsConfigReadOnly)
        {
            RevertStartupToggle();
            FeedbackText.Text = SettingsLocalizationModel.FormatUserFacingError(_strings, "config-readonly");
            return;
        }

        // S17: explicit user consent dialog before unpackaged Task Scheduler registration.
        if (desiredEnabled && _snapshot.StartupMode == StartupRegistrationMode.UnpackagedTaskScheduler)
        {
            var consented = await ConfirmUnpackagedStartupConsentAsync();
            if (!consented)
            {
                RevertStartupToggle();
                return;
            }
        }

        _startupBusy = true;
        _startupToggle.IsEnabled = false;
        try
        {
            var result = await _bridge.ApplyStartupToggleAsync(desiredEnabled, _parentHwnd);
            _snapshot = _snapshot with { StartupState = result.ResultingState };
            FeedbackText.Text = result.Succeeded
                ? string.Empty
                : (!string.IsNullOrWhiteSpace(result.ErrorCode)
                    ? SettingsLocalizationModel.FormatUserFacingError(_strings, result.ErrorCode)
                    : OperatorPromptModel.SanitizeOneLine(result.Decision.Message, 240));
        }
        catch (Exception)
        {
            FeedbackText.Text = SettingsLocalizationModel.FormatUserFacingError(_strings, "task-scheduler-register-failed");
        }
        finally
        {
            _startupBusy = false;
            if (_snapshot is not null)
            {
                BindState(_snapshot, _parentHwnd);
            }
        }
    }

    private void RevertStartupToggle()
    {
        if (_snapshot is null) return;
        _suppressEvents = true;
        try
        {
            _startupToggle.IsOn = _snapshot.StartupState is WindowsStartupState.Enabled or WindowsStartupState.EnabledByPolicy;
        }
        finally { _suppressEvents = false; }
    }

    private async Task<bool> ConfirmUnpackagedStartupConsentAsync()
    {
        if (XamlRoot is null) return false;
        var title = LocalizedAppStrings.Render(_strings, "windows.settings.general.startup-consent-title");
        var dialog = new ContentDialog
        {
            XamlRoot = XamlRoot,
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
}
