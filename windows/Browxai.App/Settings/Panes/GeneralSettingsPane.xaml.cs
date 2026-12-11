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
/// Wires Start-at-logon to <see cref="Browxai.Platform.Windows.StartupRegistration"/> (stays outside
/// H5 config-readonly lock per design §2.5, documented in plain copy; explicit consent dialog inside
/// try/catch before standalone Task Scheduler registration; single-flight guard; always resets UI
/// toggle to real observed state on cancel/failure; <c>ms-settings:startupapps</c> link),
/// in-memory EN/ES (<c>tú</c>) language selector (disabled while any pane has an in-flight operation),
/// and honest non-promising rows for guided setup and updates.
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
    private bool _startupToggleInFlight;
    private bool _languageSwitchAllowed = true;

    public event Action<bool>? BusyChanged;

    public GeneralSettingsPane(ISettingsHostBridge bridge)
    {
        _bridge = bridge;
        _strings = bridge.Strings;
        InitializeComponent();

        var paneTitle = LocalizedAppStrings.Render(_strings, "windows.settings.pane.general");
        PaneTitleText.Text = paneTitle;
        PaneIntroText.Text = LocalizedAppStrings.Render(_strings, "windows.settings.general.intro");
        SettingsPaneHelpers.ConfigurePaneScrollViewer(PaneScrollViewer, paneTitle);
        SettingsPaneHelpers.SetFeedback(FeedbackText, string.Empty, isWarningOrError: false);

        var (startupRow, startupToggle) = SettingsPaneHelpers.MakeToggleRow(
            _strings,
            LocalizedAppStrings.Render(_strings, "windows.settings.general.startup-title"),
            LocalizedAppStrings.Render(_strings, "windows.settings.general.startup-desc"),
            LocalizedAppStrings.Render(_strings, "windows.settings.general.startup-readonly-note"),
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

        var openWizardBtn = SettingsPaneHelpers.MakeButton(
            LocalizedAppStrings.Render(_strings, "windows.settings.general.setup-button"),
            () => _bridge.OpenSetupWizard(reviewMode: true));
        SectionsPanel.Children.Add(SettingsPaneHelpers.MakeSectionCard(
            LocalizedAppStrings.Render(_strings, "windows.settings.general.setup-title"),
            LocalizedAppStrings.Render(_strings, "windows.settings.general.setup-desc"),
            openWizardBtn));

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
            var presentation = StartupTaskModel.MapState(snapshot.StartupMode, snapshot.StartupState, _startupToggleInFlight, strings: _strings);
            _startupToggle.IsOn = presentation.IsEnabled;
            // Design §2.5 / Item #6: Start at logon controls Windows sign-in startup directly and
            // remains available outside the H5 BROWX_CONFIG_READONLY config lock.
            _startupToggle.IsEnabled = presentation.ToggleInteractive;
            _startupDetailText.Text = OperatorPromptModel.SanitizeOneLine(presentation.DetailText, 240);
            _openStartupSettingsBtn.IsEnabled = true;

            // H5 invariant: in-memory language selection stays usable even under read-only mode,
            // disabled only while an async pane operation is in flight (Item #7).
            SettingsPaneHelpers.SelectComboOption(_languageCombo, _bridge.CurrentLanguageCode);
            _languageCombo.IsEnabled = _languageSwitchAllowed && !_startupToggleInFlight;
        }
        finally { _suppressEvents = false; }
    }

    public void SetLanguageSwitchEnabled(bool enabled)
    {
        _languageSwitchAllowed = enabled;
        _languageCombo.IsEnabled = _languageSwitchAllowed && !_startupToggleInFlight;
    }

    private void OnLanguageChanged(string? code)
    {
        if (_suppressEvents || !_languageSwitchAllowed || _startupToggleInFlight || string.IsNullOrWhiteSpace(code)) return;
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
            SettingsPaneHelpers.SetFeedback(FeedbackText, SettingsLocalizationModel.FormatUserFacingError(_strings, "generic"), isWarningOrError: true);
        }
    }

    private async Task HandleStartupToggledAsync(bool desiredEnabled)
    {
        if (_suppressEvents || _snapshot is null) return;
        // Security item #7: single-flight guard against overlapping toggle invocations.
        if (_startupToggleInFlight)
        {
            RevertStartupToggleToObserved();
            return;
        }

        _startupToggleInFlight = true;
        BusyChanged?.Invoke(true);
        _startupToggle.IsEnabled = false;
        _languageCombo.IsEnabled = false;
        try
        {
            // S17 / Item #6: explicit consent dialog INSIDE try block so any failure cleanly resets UI.
            if (desiredEnabled && _snapshot.StartupMode == StartupRegistrationMode.UnpackagedTaskScheduler)
            {
                var consented = await ConfirmUnpackagedStartupConsentAsync();
                if (!consented)
                {
                    RevertStartupToggleToObserved();
                    return;
                }
            }

            SettingsPaneHelpers.SetFeedback(FeedbackText, LocalizedAppStrings.Render(_strings, "windows.settings.common.loading"), isWarningOrError: false);
            var result = await _bridge.ApplyStartupToggleAsync(desiredEnabled, _parentHwnd);
            _snapshot = _snapshot with { StartupState = result.ResultingState };
            if (result.Succeeded)
            {
                SettingsPaneHelpers.SetFeedback(FeedbackText, string.Empty, isWarningOrError: false);
            }
            else
            {
                var errMsg = !string.IsNullOrWhiteSpace(result.ErrorCode)
                    ? SettingsLocalizationModel.FormatUserFacingError(_strings, result.ErrorCode)
                    : OperatorPromptModel.SanitizeOneLine(result.Decision.Message, 240);
                SettingsPaneHelpers.SetFeedback(FeedbackText, errMsg, isWarningOrError: true);
            }
        }
        catch (Exception)
        {
            RevertStartupToggleToObserved();
            SettingsPaneHelpers.SetFeedback(FeedbackText, SettingsLocalizationModel.FormatUserFacingError(_strings, "task-scheduler-register-failed"), isWarningOrError: true);
        }
        finally
        {
            _startupToggleInFlight = false;
            BusyChanged?.Invoke(false);
            if (_snapshot is not null)
            {
                BindState(_snapshot, _parentHwnd);
            }
        }
    }

    private void RevertStartupToggleToObserved()
    {
        if (_snapshot is null) return;
        _suppressEvents = true;
        try
        {
            var observed = StartupTaskModel.MapState(_snapshot.StartupMode, _snapshot.StartupState, busy: false, strings: _strings);
            _startupToggle.IsOn = observed.IsEnabled;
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
