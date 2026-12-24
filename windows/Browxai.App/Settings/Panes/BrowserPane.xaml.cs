#nullable enable

using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Threading.Tasks;
using Browxai.App.Host;
using Browxai.Core;
using Microsoft.UI.Xaml.Controls;

namespace Browxai.App.Settings.Panes;

/// <summary>
/// WinUI 3 Settings &gt; Browser pane (RFC 0023 / RFC 0028 W3c2):
/// Plain localized dropdown labels for engine/channel/isolation, reserved widening InfoBars,
/// helpful selector descriptions, plus the 3 store-only operational keys (<c>actionTimeoutMs</c>,
/// <c>defaultDevice</c>, <c>defaultViewport</c>) in a clearly explained immediate-save card
/// backed by <see cref="Browxai.Platform.Windows.ConfigJsonRepairAdapter"/>.
/// </summary>
public sealed partial class BrowserPane : UserControl
{
    private readonly ISettingsHostBridge _bridge;
    private readonly AppStrings _strings;

    private readonly ComboBox _engineCombo;
    private readonly TextBox _channelBox;
    private readonly ComboBox _firefoxChannelCombo;
    private readonly ToggleSwitch _headlessToggle;
    private readonly ToggleSwitch _automationToggle;
    private readonly ComboBox _sandboxCombo;
    private readonly ToggleSwitch _disableWebSecToggle;
    private readonly StringListEditorControl _testAttrsEditor;
    private readonly StringListEditorControl _overlaysEditor;

    private readonly TextBox _timeoutBox;
    private readonly Button _saveTimeoutBtn;
    private readonly TextBox _deviceBox;
    private readonly Button _saveDeviceBtn;
    private readonly TextBox _vpWidthBox;
    private readonly TextBox _vpHeightBox;
    private readonly Button _saveViewportBtn;
    private readonly TextBlock _sessionFeedbackText;

    private SettingsHostSnapshot? _snapshot;
    private SettingsEditSession? _session;
    private bool _suppressEvents;
    private bool _storeWriteBusy;
    private readonly Dictionary<TextBox, string> _boundDrafts = new();

    public event Action? PendingStateChanged;
    public event Action? ReloadRequested;
    public event Action<bool>? BusyChanged;

    public BrowserPane(ISettingsHostBridge bridge)
    {
        _bridge = bridge;
        _strings = bridge.Strings;
        InitializeComponent();

        var paneTitle = LocalizedAppStrings.Render(_strings, "windows.settings.pane.browser");
        PaneTitleText.Text = paneTitle;
        SettingsPaneHelpers.SetHelp(PaneTitleText, LocalizedAppStrings.Render(_strings, "windows.settings.browser.intro"));
        SettingsPaneHelpers.ConfigurePaneScrollViewer(PaneScrollViewer, paneTitle);
        SettingsPaneHelpers.SetFeedback(FeedbackText, string.Empty, isWarningOrError: false);

        var defaultOpt = LocalizedAppStrings.Render(_strings, "windows.settings.common.default-option");
        var saveNowLabel = LocalizedAppStrings.Render(_strings, "windows.settings.common.save-now");

        var (engineRow, engineCombo) = SettingsPaneHelpers.MakeComboRow(
            SettingsLocalizationModel.ResolveSettingTitle(_strings, "browser.engine"),
            null,
            [
                new(null, defaultOpt),
                new("chromium", LocalizedAppStrings.Render(_strings, "windows.settings.browser.engine-chromium")),
                new("firefox", LocalizedAppStrings.Render(_strings, "windows.settings.browser.engine-firefox")),
                new("webkit", LocalizedAppStrings.Render(_strings, "windows.settings.browser.engine-webkit")),
                new("electron", LocalizedAppStrings.Render(_strings, "windows.settings.browser.engine-electron")),
            ],
            val => StageOptionalString("browser.engine", val ?? string.Empty));
        _engineCombo = engineCombo;

        var (channelRow, channelBox) = SettingsPaneHelpers.MakeTextRow(
            SettingsLocalizationModel.ResolveSettingTitle(_strings, "browser.channel"),
            null,
            "msedge",
            val => StageOptionalString("browser.channel", val),
            maxWidth: 280);
        _channelBox = channelBox;

        var (ffRow, ffCombo) = SettingsPaneHelpers.MakeComboRow(
            SettingsLocalizationModel.ResolveSettingTitle(_strings, "browser.firefoxChannel"),
            null,
            [
                new(null, defaultOpt),
                new("moz-firefox", LocalizedAppStrings.Render(_strings, "windows.settings.browser.ff-channel-moz")),
            ],
            val => StageOptionalString("browser.firefoxChannel", val ?? string.Empty));
        _firefoxChannelCombo = ffCombo;

        var (headlessRow, headlessToggle) = SettingsPaneHelpers.MakeToggleRow(
            _strings,
            SettingsLocalizationModel.ResolveSettingTitle(_strings, "browser.headless"),
            null,
            null,
            val => StageBool("browser.headless", val));
        _headlessToggle = headlessToggle;

        var (autoRow, autoToggle) = SettingsPaneHelpers.MakeToggleRow(
            _strings,
            SettingsLocalizationModel.ResolveSettingTitle(_strings, "browser.automationSwitch"),
            null,
            null,
            val => StageBool("browser.automationSwitch", val));
        _automationToggle = autoToggle;

        SectionsPanel.Children.Add(SettingsPaneHelpers.MakeSectionCard(
            LocalizedAppStrings.Render(_strings, "windows.settings.browser.core-section"),
            null,
            engineRow, channelRow, ffRow, headlessRow, autoRow));

        var sandboxRisk = LocalizedAppStrings.Render(_strings, "windows.settings.browser.sandbox-warning");
        var (sandboxRow, sandboxCombo) = SettingsPaneHelpers.MakeComboRow(
            SettingsLocalizationModel.ResolveSettingTitle(_strings, "browser.chromiumSandbox"),
            null,
            [
                new("auto", LocalizedAppStrings.Render(_strings, "windows.settings.browser.sandbox-auto")),
                new("on", LocalizedAppStrings.Render(_strings, "windows.settings.browser.sandbox-on")),
                new("off", LocalizedAppStrings.Render(_strings, "windows.settings.browser.sandbox-off")),
            ],
            val => StageOptionalString("browser.chromiumSandbox", val ?? "auto"));
        Microsoft.UI.Xaml.Automation.AutomationProperties.SetHelpText(sandboxCombo, sandboxRisk);
        _sandboxCombo = sandboxCombo;

        var webSecRisk = LocalizedAppStrings.Render(_strings, "windows.settings.browser.web-security-warning");
        var (webSecRow, webSecToggle) = SettingsPaneHelpers.MakeToggleRow(
            _strings,
            SettingsLocalizationModel.ResolveSettingTitle(_strings, "browser.disableWebSecurity"),
            null,
            null,
            val => StageBool("browser.disableWebSecurity", val));
        Microsoft.UI.Xaml.Automation.AutomationProperties.SetHelpText(webSecToggle, webSecRisk);
        _disableWebSecToggle = webSecToggle;

        SectionsPanel.Children.Add(SettingsPaneHelpers.MakeSectionCard(
            LocalizedAppStrings.Render(_strings, "windows.settings.browser.security-section"),
            null,
            SettingsPaneHelpers.MakeRiskText(sandboxRisk),
            sandboxRow,
            SettingsPaneHelpers.MakeRiskText(webSecRisk),
            webSecRow));

        var addLabel = LocalizedAppStrings.Render(_strings, "sites.button.add");
        var addPlaceholder = LocalizedAppStrings.Render(_strings, "windows.settings.common.add-placeholder");
        var emptyLabel = LocalizedAppStrings.Render(_strings, "windows.settings.common.list-empty");

        _testAttrsEditor = new StringListEditorControl(
            _strings,
            SettingsLocalizationModel.ResolveSettingTitle(_strings, "browser.testAttributes"),
            LocalizedAppStrings.Render(_strings, "windows.settings.browser.test-attrs-desc"),
            addPlaceholder,
            addLabel,
            emptyLabel,
            null,
            (item, cur) => StageListAdd("browser.testAttributes", cur, item),
            (item, cur) => StageListRemove("browser.testAttributes", cur, item),
            descriptionIsDisclosure: false);
        SectionsPanel.Children.Add(_testAttrsEditor.RootCard);

        _overlaysEditor = new StringListEditorControl(
            _strings,
            SettingsLocalizationModel.ResolveSettingTitle(_strings, "browser.hideOverlaySelectors"),
            LocalizedAppStrings.Render(_strings, "windows.settings.browser.overlays-desc"),
            addPlaceholder,
            addLabel,
            emptyLabel,
            null,
            (item, cur) => StageListAdd("browser.hideOverlaySelectors", cur, item),
            (item, cur) => StageListRemove("browser.hideOverlaySelectors", cur, item),
            descriptionIsDisclosure: false);
        SectionsPanel.Children.Add(_overlaysEditor.RootCard);

        // 3 store-only operational keys persisted directly to config.json (restart: session).
        var (timeoutRow, timeoutBox) = SettingsPaneHelpers.MakeTextRow(
            SettingsLocalizationModel.ResolveSettingTitle(_strings, "browser.actionTimeoutMs"),
            null,
            "10000",
            _ => { },
            maxWidth: 220);
        _timeoutBox = timeoutBox;
        _saveTimeoutBtn = SettingsPaneHelpers.MakeButton(
            $"{saveNowLabel}: {SettingsLocalizationModel.ResolveSettingTitle(_strings, "browser.actionTimeoutMs")}",
            () => SettingsPaneHelpers.ObserveUiTask(SaveTimeoutAsync()));
        _saveTimeoutBtn.Content = saveNowLabel;

        var (deviceRow, deviceBox) = SettingsPaneHelpers.MakeTextRow(
            SettingsLocalizationModel.ResolveSettingTitle(_strings, "browser.defaultDevice"),
            null,
            "Desktop Chrome",
            _ => { },
            maxWidth: 280);
        _deviceBox = deviceBox;
        _saveDeviceBtn = SettingsPaneHelpers.MakeButton(
            $"{saveNowLabel}: {SettingsLocalizationModel.ResolveSettingTitle(_strings, "browser.defaultDevice")}",
            () => SettingsPaneHelpers.ObserveUiTask(SaveDeviceAsync()));
        _saveDeviceBtn.Content = saveNowLabel;

        var (vpWRow, vpWBox) = SettingsPaneHelpers.MakeTextRow(
            LocalizedAppStrings.Render(_strings, "windows.settings.browser.viewport-width"),
            null,
            "1280",
            _ => { },
            maxWidth: 160);
        _vpWidthBox = vpWBox;

        var (vpHRow, vpHBox) = SettingsPaneHelpers.MakeTextRow(
            LocalizedAppStrings.Render(_strings, "windows.settings.browser.viewport-height"),
            null,
            "720",
            _ => { },
            maxWidth: 160);
        _vpHeightBox = vpHBox;

        var vpInputs = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 12 };
        vpInputs.Children.Add(vpWRow);
        vpInputs.Children.Add(vpHRow);

        _saveViewportBtn = SettingsPaneHelpers.MakeButton(
            $"{saveNowLabel}: {SettingsLocalizationModel.ResolveSettingTitle(_strings, "browser.defaultViewport")}",
            () => SettingsPaneHelpers.ObserveUiTask(SaveViewportAsync()));
        _saveViewportBtn.Content = saveNowLabel;

        _sessionFeedbackText = new TextBlock
        {
            MinHeight = 36,
            Style = SettingsUiHelpers.ResolveStyle("CaptionTextBlockStyle"),
            Foreground = SettingsUiHelpers.ResolveBrush("TextFillColorSecondaryBrush"),
            TextWrapping = Microsoft.UI.Xaml.TextWrapping.Wrap,
        };

        SectionsPanel.Children.Add(SettingsPaneHelpers.MakeSectionCard(
            LocalizedAppStrings.Render(_strings, "windows.settings.browser.session-section"),
            null,
            SettingsPaneHelpers.MakeDisclosureText(LocalizedAppStrings.Render(_strings, "windows.settings.browser.session-note")),
            _sessionFeedbackText,
            timeoutRow, _saveTimeoutBtn,
            deviceRow, _saveDeviceBtn,
            vpInputs, _saveViewportBtn));
        SettingsPaneHelpers.TrackDraft(_channelBox, () => PendingStateChanged?.Invoke());
    }

    public void BindState(SettingsHostSnapshot snapshot, SettingsEditSession session)
    {
        _snapshot = snapshot;
        _session = session;
        _suppressEvents = true;
        try
        {
            var canEdit = !snapshot.IsConfigReadOnly && !snapshot.IsFallbackRead;
            var proposed = session.BuildProposedSettings();

            SettingsPaneHelpers.SelectComboOption(_engineCombo, proposed.Settings.TryGetValue("browser.engine", out var eng) ? eng.StringValue : null);
            SettingsPaneHelpers.SetBoundText(_channelBox, SettingsPaneHelpers.GetStringSetting(proposed, "browser.channel"));
            SettingsPaneHelpers.SelectComboOption(_firefoxChannelCombo, proposed.Settings.TryGetValue("browser.firefoxChannel", out var ff) ? ff.StringValue : null);
            _headlessToggle.IsOn = SettingsPaneHelpers.GetBoolSetting(proposed, "browser.headless");
            _automationToggle.IsOn = SettingsPaneHelpers.GetBoolSetting(proposed, "browser.automationSwitch");
            SettingsPaneHelpers.SelectComboOption(_sandboxCombo, proposed.Settings.TryGetValue("browser.chromiumSandbox", out var sb) ? sb.StringValue : "auto");
            _disableWebSecToggle.IsOn = SettingsPaneHelpers.GetBoolSetting(proposed, "browser.disableWebSecurity");

            _engineCombo.IsEnabled = canEdit;
            _channelBox.IsEnabled = canEdit;
            _firefoxChannelCombo.IsEnabled = canEdit;
            _headlessToggle.IsEnabled = canEdit;
            _automationToggle.IsEnabled = canEdit;
            _sandboxCombo.IsEnabled = canEdit;
            _disableWebSecToggle.IsEnabled = canEdit;

            _testAttrsEditor.Bind(SettingsPaneHelpers.GetStringListSetting(proposed, "browser.testAttributes"), canEdit);
            _overlaysEditor.Bind(SettingsPaneHelpers.GetStringListSetting(proposed, "browser.hideOverlaySelectors"), canEdit);

            var storeCanEdit = canEdit && !_storeWriteBusy;
            var sv = snapshot.StoreOnlyValues;
            BindDraft(_timeoutBox, sv.ActionTimeoutMs?.ToString(CultureInfo.InvariantCulture));
            BindDraft(_deviceBox, sv.DefaultDevice);
            BindDraft(_vpWidthBox, sv.DefaultViewportWidth?.ToString(CultureInfo.InvariantCulture));
            BindDraft(_vpHeightBox, sv.DefaultViewportHeight?.ToString(CultureInfo.InvariantCulture));

            SetStoreControlsEnabled(storeCanEdit);
        }
        finally { _suppressEvents = false; }
    }

    private void BindDraft(TextBox box, string? saved)
    {
        var lastBound = _boundDrafts.TryGetValue(box, out var previous) ? previous : string.Empty;
        box.Text = DraftTextModel.Rebind(box.Text, lastBound, saved ?? string.Empty);
        _boundDrafts[box] = saved ?? string.Empty;
    }

    private void SetStoreControlsEnabled(bool enabled)
    {
        _timeoutBox.IsEnabled = enabled;
        _saveTimeoutBtn.IsEnabled = enabled;
        _deviceBox.IsEnabled = enabled;
        _saveDeviceBtn.IsEnabled = enabled;
        _vpWidthBox.IsEnabled = enabled;
        _vpHeightBox.IsEnabled = enabled;
        _saveViewportBtn.IsEnabled = enabled;
    }

    private void StageBool(string settingId, bool value)
    {
        if (_suppressEvents || _session is null || _snapshot is null || _snapshot.IsConfigReadOnly || _snapshot.IsFallbackRead) return;
        var res = _session.StageSetting(settingId, SettingValue.FromBool(value));
        SettingsPaneHelpers.SetFeedback(FeedbackText, res.Accepted ? string.Empty : SettingsLocalizationModel.FormatUserFacingError(_strings, res.ErrorCode), isWarningOrError: !res.Accepted);
        if (res.Accepted) PendingStateChanged?.Invoke();
    }

    private void StageOptionalString(string settingId, string value)
    {
        if (_suppressEvents || _session is null || _snapshot is null || _snapshot.IsConfigReadOnly || _snapshot.IsFallbackRead) return;
        var res = SettingsPaneHelpers.StageOptionalString(_session, settingId, value);
        SettingsPaneHelpers.SetFeedback(FeedbackText, res.Accepted ? string.Empty : SettingsLocalizationModel.FormatUserFacingError(_strings, res.ErrorCode), isWarningOrError: !res.Accepted);
        if (res.Accepted) PendingStateChanged?.Invoke();
    }

    private (bool Accepted, string? ErrorCode) StageListAdd(string settingId, IReadOnlyList<string> cur, string candidate)
    {
        if (_session is null || _snapshot is null) return (false, "generic");
        if (cur.Contains(candidate, StringComparer.Ordinal)) return (false, "duplicate-item");
        var res = _session.StageSetting(settingId, SettingValue.FromStringList(cur.Append(candidate).ToList()));
        if (!res.Accepted) return (false, res.ErrorCode);
        BindState(_snapshot, _session);
        PendingStateChanged?.Invoke();
        return (true, null);
    }

    private (bool Accepted, string? ErrorCode) StageListRemove(string settingId, IReadOnlyList<string> cur, string item)
    {
        if (_session is null || _snapshot is null) return (false, "generic");
        var next = cur.Where(v => !string.Equals(v, item, StringComparison.Ordinal)).ToList();
        var res = next.Count == 0
            ? _session.StageResetSettingToDefault(settingId)
            : _session.StageSetting(settingId, SettingValue.FromStringList(next));
        if (!res.Accepted) return (false, res.ErrorCode);
        BindState(_snapshot, _session);
        PendingStateChanged?.Invoke();
        return (true, null);
    }

    private async Task SaveTimeoutAsync()
    {
        var raw = _timeoutBox.Text.Trim();
        SettingValue? value = null;
        if (raw.Length > 0)
        {
            if (!int.TryParse(raw, NumberStyles.None, CultureInfo.InvariantCulture, out var ms))
            {
                SettingsPaneHelpers.SetFeedback(_sessionFeedbackText, SettingsLocalizationModel.FormatUserFacingError(_strings, "invalid-action-timeout"), isWarningOrError: true);
                return;
            }
            value = SettingValue.FromInt(ms);
        }
        await SaveStoreOnlyAsync(StoreOnlyOperationalKey.ActionTimeoutMs, value);
    }

    private async Task SaveDeviceAsync()
    {
        var raw = _deviceBox.Text.Trim();
        var value = raw.Length > 0 ? SettingValue.FromString(raw) : null;
        await SaveStoreOnlyAsync(StoreOnlyOperationalKey.DefaultDevice, value);
    }

    private async Task SaveViewportAsync()
    {
        var rawW = _vpWidthBox.Text.Trim();
        var rawH = _vpHeightBox.Text.Trim();
        SettingValue? value = null;
        if (rawW.Length > 0 || rawH.Length > 0)
        {
            if (!int.TryParse(rawW, NumberStyles.None, CultureInfo.InvariantCulture, out var w)
                || !int.TryParse(rawH, NumberStyles.None, CultureInfo.InvariantCulture, out var h))
            {
                SettingsPaneHelpers.SetFeedback(_sessionFeedbackText, SettingsLocalizationModel.FormatUserFacingError(_strings, "invalid-viewport"), isWarningOrError: true);
                return;
            }
            value = SettingValue.FromViewport(w, h);
        }
        await SaveStoreOnlyAsync(StoreOnlyOperationalKey.DefaultViewport, value);
    }

    private async Task SaveStoreOnlyAsync(StoreOnlyOperationalKey key, SettingValue? value)
    {
        if (_storeWriteBusy || _snapshot is null) return;
        if (_snapshot.IsConfigReadOnly)
        {
            SettingsPaneHelpers.SetFeedback(_sessionFeedbackText, SettingsLocalizationModel.FormatUserFacingError(_strings, "config-readonly"), isWarningOrError: true);
            return;
        }
        _storeWriteBusy = true;
        BusyChanged?.Invoke(true);
        SetStoreControlsEnabled(false);
        SettingsPaneHelpers.SetFeedback(_sessionFeedbackText, LocalizedAppStrings.Render(_strings, "windows.settings.common.loading"), isWarningOrError: false);
        try
        {
            var result = await _bridge.WriteStoreOnlyOperationalKeyAsync(_snapshot.UserConfig?.RawBytes, key, value);
            if (!result.Ok)
            {
                SettingsPaneHelpers.SetFeedback(_sessionFeedbackText, SettingsLocalizationModel.FormatUserFacingError(_strings, result.ErrorCode), isWarningOrError: true);
                return;
            }
            SettingsPaneHelpers.SetFeedback(_sessionFeedbackText, LocalizedAppStrings.Render(_strings, "windows.settings.browser.session-saved"), isWarningOrError: false);
            ReloadRequested?.Invoke();
        }
        catch (Exception)
        {
            SettingsPaneHelpers.SetFeedback(_sessionFeedbackText, SettingsLocalizationModel.FormatUserFacingError(_strings, "repair-failed"), isWarningOrError: true);
        }
        finally
        {
            _storeWriteBusy = false;
            SetStoreControlsEnabled(!_snapshot.IsConfigReadOnly && !_snapshot.IsFallbackRead);
            BusyChanged?.Invoke(false);
        }
    }
}
