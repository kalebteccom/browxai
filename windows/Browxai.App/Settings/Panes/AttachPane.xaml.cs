#nullable enable

using System;
using Browxai.App.Host;
using Browxai.Core;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;

namespace Browxai.App.Settings.Panes;

/// <summary>
/// WinUI 3 Settings &gt; Attach pane (RFC 0023 / RFC 0028 W3c2):
/// Manages CDP endpoint (<c>attach.cdpEndpoint</c>), claim existing (<c>attach.claimExisting</c>),
/// connection reuse/timeout limits (default placeholders: 8 and 300000), and Android attach targets
/// validated via <see cref="SettingsValidators"/>.
/// </summary>
public sealed partial class AttachPane : UserControl
{
    private readonly AppStrings _strings;
    private readonly TextBox _cdpEndpointBox;
    private readonly ToggleSwitch _claimExistingToggle;
    private readonly TextBox _poolMaxBox;
    private readonly TextBox _leaseTtlBox;
    private readonly TextBox _androidSerialBox;
    private readonly TextBox _androidWebviewBox;
    private readonly TextBox _androidTargetIdBox;
    private readonly TextBox _androidTargetUrlBox;

    private SettingsHostSnapshot? _snapshot;
    private SettingsEditSession? _session;
    private bool _suppressEvents;

    public event Action? PendingStateChanged;

    public AttachPane(ISettingsHostBridge bridge)
    {
        _strings = bridge.Strings;
        InitializeComponent();

        var paneTitle = LocalizedAppStrings.Render(_strings, "windows.settings.pane.attach");
        PaneTitleText.Text = paneTitle;
        SettingsPaneHelpers.SetHelp(PaneTitleText, LocalizedAppStrings.Render(_strings, "windows.settings.attach.intro"));
        SettingsPaneHelpers.ConfigurePaneScrollViewer(PaneScrollViewer, paneTitle);
        SettingsPaneHelpers.SetFeedback(FeedbackText, string.Empty, isWarningOrError: false);

        var (cdpRow, cdpBox) = SettingsPaneHelpers.MakeTextRow(
            SettingsLocalizationModel.ResolveSettingTitle(_strings, "attach.cdpEndpoint"),
            null,
            "http://127.0.0.1:9222",
            v => StageString("attach.cdpEndpoint", v));
        _cdpEndpointBox = cdpBox;

        var claimRisk = LocalizedAppStrings.Render(_strings, "windows.settings.attach.claim-risk");
        var (claimRow, claimToggle) = SettingsPaneHelpers.MakeToggleRow(
            _strings,
            SettingsLocalizationModel.ResolveSettingTitle(_strings, "attach.claimExisting"),
            null,
            null,
            v => StageBool("attach.claimExisting", v));
        AutomationProperties.SetHelpText(claimToggle, claimRisk);
        _claimExistingToggle = claimToggle;

        SectionsPanel.Children.Add(SettingsPaneHelpers.MakeSectionCard(
            LocalizedAppStrings.Render(_strings, "windows.settings.attach.cdp-section"),
            null,
            cdpRow,
            SettingsPaneHelpers.MakeRiskText(claimRisk),
            claimRow));

        var (poolRow, poolBox) = SettingsPaneHelpers.MakeTextRow(
            SettingsLocalizationModel.ResolveSettingTitle(_strings, "attach.poolMax"),
            null,
            "8",
            v => StageInt("attach.poolMax", v),
            maxWidth: 200);
        _poolMaxBox = poolBox;

        var (leaseRow, leaseBox) = SettingsPaneHelpers.MakeTextRow(
            SettingsLocalizationModel.ResolveSettingTitle(_strings, "attach.leaseTtlMs"),
            null,
            "300000",
            v => StageInt("attach.leaseTtlMs", v),
            maxWidth: 200);
        _leaseTtlBox = leaseBox;

        SectionsPanel.Children.Add(SettingsPaneHelpers.MakeSectionCard(
            LocalizedAppStrings.Render(_strings, "windows.settings.attach.pool-section"),
            null,
            poolRow, leaseRow));

        var (serialRow, serialBox) = SettingsPaneHelpers.MakeTextRow(
            SettingsLocalizationModel.ResolveSettingTitle(_strings, "attach.androidSerial"),
            null,
            string.Empty,
            v => StageString("attach.androidSerial", v),
            maxWidth: 320);
        _androidSerialBox = serialBox;

        var (webviewRow, webviewBox) = SettingsPaneHelpers.MakeTextRow(
            SettingsLocalizationModel.ResolveSettingTitle(_strings, "attach.androidWebviewApp"),
            null,
            "com.example.app",
            v => StageString("attach.androidWebviewApp", v),
            maxWidth: 320);
        _androidWebviewBox = webviewBox;

        var (targetIdRow, targetIdBox) = SettingsPaneHelpers.MakeTextRow(
            SettingsLocalizationModel.ResolveSettingTitle(_strings, "attach.androidTargetId"),
            null,
            string.Empty,
            v => StageString("attach.androidTargetId", v),
            maxWidth: 320);
        _androidTargetIdBox = targetIdBox;

        var (targetUrlRow, targetUrlBox) = SettingsPaneHelpers.MakeTextRow(
            SettingsLocalizationModel.ResolveSettingTitle(_strings, "attach.androidTargetUrl"),
            null,
            "https://example.com",
            v => StageString("attach.androidTargetUrl", v));
        _androidTargetUrlBox = targetUrlBox;

        SectionsPanel.Children.Add(SettingsPaneHelpers.MakeSectionCard(
            LocalizedAppStrings.Render(_strings, "windows.settings.attach.android-section"),
            null,
            serialRow, webviewRow, targetIdRow, targetUrlRow));
        foreach (var box in new[] { _cdpEndpointBox, _poolMaxBox, _leaseTtlBox, _androidSerialBox, _androidWebviewBox, _androidTargetIdBox, _androidTargetUrlBox })
        {
            SettingsPaneHelpers.TrackDraft(box, () => PendingStateChanged?.Invoke());
        }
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

            SettingsPaneHelpers.SetBoundText(_cdpEndpointBox, SettingsPaneHelpers.GetStringSetting(proposed, "attach.cdpEndpoint"));
            _claimExistingToggle.IsOn = SettingsPaneHelpers.GetBoolSetting(proposed, "attach.claimExisting");
            SettingsPaneHelpers.SetBoundText(_poolMaxBox, SettingsPaneHelpers.GetIntSettingText(proposed, "attach.poolMax"));
            SettingsPaneHelpers.SetBoundText(_leaseTtlBox, SettingsPaneHelpers.GetIntSettingText(proposed, "attach.leaseTtlMs"));
            SettingsPaneHelpers.SetBoundText(_androidSerialBox, SettingsPaneHelpers.GetStringSetting(proposed, "attach.androidSerial"));
            SettingsPaneHelpers.SetBoundText(_androidWebviewBox, SettingsPaneHelpers.GetStringSetting(proposed, "attach.androidWebviewApp"));
            SettingsPaneHelpers.SetBoundText(_androidTargetIdBox, SettingsPaneHelpers.GetStringSetting(proposed, "attach.androidTargetId"));
            SettingsPaneHelpers.SetBoundText(_androidTargetUrlBox, SettingsPaneHelpers.GetStringSetting(proposed, "attach.androidTargetUrl"));

            _cdpEndpointBox.IsEnabled = canEdit;
            _claimExistingToggle.IsEnabled = canEdit;
            _poolMaxBox.IsEnabled = canEdit;
            _leaseTtlBox.IsEnabled = canEdit;
            _androidSerialBox.IsEnabled = canEdit;
            _androidWebviewBox.IsEnabled = canEdit;
            _androidTargetIdBox.IsEnabled = canEdit;
            _androidTargetUrlBox.IsEnabled = canEdit;
        }
        finally { _suppressEvents = false; }
    }

    private void StageBool(string id, bool value)
    {
        if (_suppressEvents || _session is null || _snapshot is null || _snapshot.IsConfigReadOnly || _snapshot.IsFallbackRead) return;
        var res = _session.StageSetting(id, SettingValue.FromBool(value));
        SettingsPaneHelpers.SetFeedback(FeedbackText, res.Accepted ? string.Empty : SettingsLocalizationModel.FormatUserFacingError(_strings, res.ErrorCode), isWarningOrError: !res.Accepted);
        if (res.Accepted) PendingStateChanged?.Invoke();
    }

    private void StageString(string id, string raw)
    {
        if (_suppressEvents || _session is null || _snapshot is null || _snapshot.IsConfigReadOnly || _snapshot.IsFallbackRead) return;
        var res = SettingsPaneHelpers.StageOptionalString(_session, id, raw);
        SettingsPaneHelpers.SetFeedback(FeedbackText, res.Accepted ? string.Empty : SettingsLocalizationModel.FormatUserFacingError(_strings, res.ErrorCode), isWarningOrError: !res.Accepted);
        if (res.Accepted) PendingStateChanged?.Invoke();
    }

    private void StageInt(string id, string raw)
    {
        if (_suppressEvents || _session is null || _snapshot is null || _snapshot.IsConfigReadOnly || _snapshot.IsFallbackRead) return;
        var res = SettingsPaneHelpers.StageOptionalInt(_session, id, raw);
        SettingsPaneHelpers.SetFeedback(FeedbackText, res.Accepted ? string.Empty : SettingsLocalizationModel.FormatUserFacingError(_strings, res.ErrorCode), isWarningOrError: !res.Accepted);
        if (res.Accepted) PendingStateChanged?.Invoke();
    }
}
