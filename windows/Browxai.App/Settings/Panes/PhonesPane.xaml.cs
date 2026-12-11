#nullable enable

using System;
using System.Collections.Generic;
using System.Linq;
using Browxai.App.Host;
using Browxai.Core;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;

namespace Browxai.App.Settings.Panes;

/// <summary>
/// WinUI 3 Settings &gt; Phones pane (RFC 0023 / RFC 0028 W3c2):
/// Explicitly marks iOS automation as macOS-only on Windows (disabled with plain EN/ES note),
/// and provides Android (ADB) target settings, device/app/scheme lists, and a Limits <see cref="Expander"/>.
/// </summary>
public sealed partial class PhonesPane : UserControl
{
    private readonly AppStrings _strings;
    private readonly TextBox _androidSerialBox;
    private readonly TextBox _androidAppIdBox;
    private readonly StringListEditorControl _androidAllowlistEditor;
    private readonly StringListEditorControl _androidAppsEditor;
    private readonly StringListEditorControl _androidSchemesEditor;
    private readonly Dictionary<string, TextBox> _limitBoxes = new(StringComparer.Ordinal);

    private SettingsHostSnapshot? _snapshot;
    private SettingsEditSession? _session;
    private bool _suppressEvents;

    public event Action? PendingStateChanged;

    public PhonesPane(ISettingsHostBridge bridge)
    {
        _strings = bridge.Strings;
        InitializeComponent();

        PaneTitleText.Text = LocalizedAppStrings.Render(_strings, "windows.settings.pane.phones");
        PaneIntroText.Text = LocalizedAppStrings.Render(_strings, "windows.settings.phones.intro");

        // iOS section: explicitly macOS-only on Windows (SettingsWindowModel.WindowsPhonesSupport.IosMacosOnly).
        var iosTitle = LocalizedAppStrings.Render(_strings, "windows.settings.phones.ios-title");
        var iosBody = LocalizedAppStrings.Render(_strings, "windows.settings.phones.ios-macos-only");
        var iosBar = new InfoBar
        {
            Severity = InfoBarSeverity.Informational,
            IsClosable = false,
            IsOpen = true,
            Title = iosTitle,
            Message = iosBody,
        };
        AutomationProperties.SetName(iosBar, $"{iosTitle}: {iosBody}");
        var iosCard = SettingsPaneHelpers.MakeSectionCard(iosTitle, null, iosBar);
        iosCard.Opacity = 0.85;
        SectionsPanel.Children.Add(iosCard);

        // Android section (ADB)
        var (serialRow, serialBox) = SettingsPaneHelpers.MakeTextRow(
            SettingsLocalizationModel.ResolveSettingTitle(_strings, "phones.androidAppSerial"),
            null,
            string.Empty,
            null,
            v => StageString("phones.androidAppSerial", v),
            maxWidth: 320);
        _androidSerialBox = serialBox;

        var (appIdRow, appIdBox) = SettingsPaneHelpers.MakeTextRow(
            SettingsLocalizationModel.ResolveSettingTitle(_strings, "phones.androidAppId"),
            null,
            "com.example.app",
            null,
            v => StageString("phones.androidAppId", v),
            maxWidth: 320);
        _androidAppIdBox = appIdBox;

        var limitsStack = new StackPanel { Spacing = 10, Padding = new Thickness(0, 8, 0, 0) };
        var limitIds = new[]
        {
            "phones.androidDeviceMaxInstalls",
            "phones.androidDeviceMaxLaunches",
            "phones.androidDeviceMaxDeepLinks",
            "phones.androidDeviceMaxInputs",
            "phones.androidDeviceMaxInputsPerSecond",
        };
        foreach (var limitId in limitIds)
        {
            var captured = limitId;
            var (row, box) = SettingsPaneHelpers.MakeTextRow(
                SettingsLocalizationModel.ResolveSettingTitle(_strings, captured),
                null,
                string.Empty,
                null,
                v => StageInt(captured, v),
                maxWidth: 200);
            _limitBoxes[captured] = box;
            limitsStack.Children.Add(row);
        }

        var limitsTitle = LocalizedAppStrings.Render(_strings, "windows.settings.phones.limits-expander");
        var limitsExpander = new Expander
        {
            Header = limitsTitle,
            HorizontalAlignment = HorizontalAlignment.Stretch,
            HorizontalContentAlignment = HorizontalAlignment.Stretch,
            Content = limitsStack,
        };
        AutomationProperties.SetName(limitsExpander, limitsTitle);

        SectionsPanel.Children.Add(SettingsPaneHelpers.MakeSectionCard(
            LocalizedAppStrings.Render(_strings, "windows.settings.phones.android-title"),
            LocalizedAppStrings.Render(_strings, "windows.settings.phones.android-risk"),
            serialRow, appIdRow, limitsExpander));

        var addLabel = LocalizedAppStrings.Render(_strings, "sites.button.add");
        var addPlaceholder = LocalizedAppStrings.Render(_strings, "windows.settings.common.add-placeholder");
        var emptyLabel = LocalizedAppStrings.Render(_strings, "windows.settings.common.list-empty");
        var androidRisk = LocalizedAppStrings.Render(_strings, "windows.settings.phones.android-risk");

        _androidAllowlistEditor = new StringListEditorControl(
            _strings,
            SettingsLocalizationModel.ResolveSettingTitle(_strings, "phones.androidDeviceAllowlist"),
            LocalizedAppStrings.Render(_strings, "windows.settings.phones.android-title"),
            addPlaceholder,
            addLabel,
            emptyLabel,
            androidRisk,
            (item, cur) => StageListAdd("phones.androidDeviceAllowlist", cur, item),
            (item, cur) => StageListRemove("phones.androidDeviceAllowlist", cur, item),
            isWarningRisk: true);
        SectionsPanel.Children.Add(_androidAllowlistEditor.RootCard);

        _androidAppsEditor = new StringListEditorControl(
            _strings,
            SettingsLocalizationModel.ResolveSettingTitle(_strings, "phones.androidDeviceApps"),
            LocalizedAppStrings.Render(_strings, "windows.settings.phones.android-title"),
            "com.example.app",
            addLabel,
            emptyLabel,
            androidRisk,
            (item, cur) => StageListAdd("phones.androidDeviceApps", cur, item),
            (item, cur) => StageListRemove("phones.androidDeviceApps", cur, item),
            isWarningRisk: true);
        SectionsPanel.Children.Add(_androidAppsEditor.RootCard);

        _androidSchemesEditor = new StringListEditorControl(
            _strings,
            SettingsLocalizationModel.ResolveSettingTitle(_strings, "phones.androidDeviceUrlSchemes"),
            LocalizedAppStrings.Render(_strings, "windows.settings.phones.android-title"),
            LocalizedAppStrings.Render(_strings, "sites.schemes.placeholder"),
            addLabel,
            emptyLabel,
            androidRisk,
            (item, cur) => StageListAdd("phones.androidDeviceUrlSchemes", cur, item),
            (item, cur) => StageListRemove("phones.androidDeviceUrlSchemes", cur, item),
            isWarningRisk: true);
        SectionsPanel.Children.Add(_androidSchemesEditor.RootCard);
    }

    public void BindState(SettingsHostSnapshot snapshot, SettingsEditSession session)
    {
        _snapshot = snapshot;
        _session = session;
        _suppressEvents = true;
        try
        {
            FeedbackText.Text = string.Empty;
            var canEdit = !snapshot.IsConfigReadOnly && !snapshot.IsFallbackRead;
            var proposed = session.BuildProposedSettings();

            _androidSerialBox.Text = SettingsPaneHelpers.GetStringSetting(proposed, "phones.androidAppSerial");
            _androidAppIdBox.Text = SettingsPaneHelpers.GetStringSetting(proposed, "phones.androidAppId");
            _androidSerialBox.IsEnabled = canEdit;
            _androidAppIdBox.IsEnabled = canEdit;

            foreach (var (id, box) in _limitBoxes)
            {
                box.Text = SettingsPaneHelpers.GetIntSettingText(proposed, id);
                box.IsEnabled = canEdit;
            }

            _androidAllowlistEditor.Bind(SettingsPaneHelpers.GetStringListSetting(proposed, "phones.androidDeviceAllowlist"), canEdit);
            _androidAppsEditor.Bind(SettingsPaneHelpers.GetStringListSetting(proposed, "phones.androidDeviceApps"), canEdit);
            _androidSchemesEditor.Bind(SettingsPaneHelpers.GetStringListSetting(proposed, "phones.androidDeviceUrlSchemes"), canEdit);
        }
        finally { _suppressEvents = false; }
    }

    private void StageString(string id, string raw)
    {
        if (_suppressEvents || _session is null || _snapshot is null || _snapshot.IsConfigReadOnly || _snapshot.IsFallbackRead) return;
        var res = SettingsPaneHelpers.StageOptionalString(_session, id, raw);
        FeedbackText.Text = res.Accepted ? string.Empty : SettingsLocalizationModel.FormatUserFacingError(_strings, res.ErrorCode);
        if (res.Accepted) PendingStateChanged?.Invoke();
    }

    private void StageInt(string id, string raw)
    {
        if (_suppressEvents || _session is null || _snapshot is null || _snapshot.IsConfigReadOnly || _snapshot.IsFallbackRead) return;
        var res = SettingsPaneHelpers.StageOptionalInt(_session, id, raw);
        FeedbackText.Text = res.Accepted ? string.Empty : SettingsLocalizationModel.FormatUserFacingError(_strings, res.ErrorCode);
        if (res.Accepted) PendingStateChanged?.Invoke();
    }

    private (bool Accepted, string? ErrorCode) StageListAdd(string settingId, IReadOnlyList<string> cur, string candidate)
    {
        if (_session is null || _snapshot is null) return (false, "generic");
        if (cur.Contains(candidate, StringComparer.OrdinalIgnoreCase)) return (false, "duplicate-item");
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
}
