#nullable enable

using System;
using System.Collections.Generic;
using System.Globalization;
using Browxai.App.Host;
using Browxai.Core;
using Microsoft.UI.Xaml.Controls;

namespace Browxai.App.Settings.Panes;

/// <summary>
/// WinUI 3 Settings &gt; Overview pane (RFC 0023 / RFC 0028 W3c2):
/// Displays background service, desktop helper, approval channel (H1: connection state only,
/// never tokens or secrets), pending edits summary, app version, and quick navigation actions.
/// Updates status TextBlocks in place so keyboard focus is preserved across rebinds.
/// </summary>
public sealed partial class OverviewPane : UserControl
{
    private readonly ISettingsHostBridge _bridge;
    private readonly AppStrings _strings;
    private readonly TextBlock _serviceValue;
    private readonly TextBlock _helperValue;
    private readonly TextBlock _channelValue;
    private readonly TextBlock _pendingValue;
    private readonly TextBlock _versionValue;

    public event Action<SettingsWindowPane>? NavigateRequested;

    public OverviewPane(ISettingsHostBridge bridge)
    {
        _bridge = bridge;
        _strings = bridge.Strings;
        InitializeComponent();

        var paneTitle = LocalizedAppStrings.Render(_strings, "windows.settings.pane.overview");
        PaneTitleText.Text = paneTitle;
        PaneIntroText.Text = LocalizedAppStrings.Render(_strings, "windows.settings.overview.intro");
        SettingsPaneHelpers.ConfigurePaneScrollViewer(PaneScrollViewer, paneTitle);

        var (svcRow, svcVal) = SettingsPaneHelpers.MakeKeyValueRow(
            LocalizedAppStrings.Render(_strings, "windows.settings.overview.service-label"), string.Empty);
        var (hlpRow, hlpVal) = SettingsPaneHelpers.MakeKeyValueRow(
            LocalizedAppStrings.Render(_strings, "windows.settings.overview.helper-label"), string.Empty);
        var (chnRow, chnVal) = SettingsPaneHelpers.MakeKeyValueRow(
            LocalizedAppStrings.Render(_strings, "windows.settings.overview.channel-label"), string.Empty);
        var (pndRow, pndVal) = SettingsPaneHelpers.MakeKeyValueRow(
            LocalizedAppStrings.Render(_strings, "windows.settings.overview.pending-label"), string.Empty);
        var (verRow, verVal) = SettingsPaneHelpers.MakeKeyValueRow(
            LocalizedAppStrings.Render(_strings, "windows.settings.overview.version-label"), string.Empty);

        _serviceValue = svcVal;
        _helperValue = hlpVal;
        _channelValue = chnVal;
        _pendingValue = pndVal;
        _versionValue = verVal;

        ContentPanel.Children.Add(SettingsPaneHelpers.MakeSectionCard(
            null,
            null,
            svcRow, hlpRow, chnRow, pndRow, verRow));

        // Quick navigation actions only (single Apply action lives in the window footer bar).
        var actionsPanel = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 10 };
        actionsPanel.Children.Add(SettingsPaneHelpers.MakeButton(
            LocalizedAppStrings.Render(_strings, "windows.settings.overview.open-health"),
            () => NavigateRequested?.Invoke(SettingsWindowPane.Health)));
        actionsPanel.Children.Add(SettingsPaneHelpers.MakeButton(
            LocalizedAppStrings.Render(_strings, "windows.settings.overview.open-desktop"),
            () => NavigateRequested?.Invoke(SettingsWindowPane.DesktopApps)));

        ContentPanel.Children.Add(SettingsPaneHelpers.MakeSectionCard(
            LocalizedAppStrings.Render(_strings, "windows.settings.overview.quick-actions"),
            null,
            actionsPanel));
    }

    public void BindState(SettingsHostSnapshot snapshot, SettingsEditSession session)
    {
        _serviceValue.Text = snapshot.DaemonState.Status switch
        {
            DaemonRuntimeStatus.Running => LocalizedAppStrings.Render(_strings, "tray.row.detail.running"),
            DaemonRuntimeStatus.Error => LocalizedAppStrings.Render(_strings, "tray.row.detail.needs-attention"),
            DaemonRuntimeStatus.Unknown => LocalizedAppStrings.Render(_strings, "tray.row.detail.unknown"),
            _ => LocalizedAppStrings.Render(_strings, "tray.row.detail.stopped"),
        };

        _helperValue.Text = snapshot.HelperState.Status switch
        {
            DesktopHelperStatus.Running => LocalizedAppStrings.Render(_strings, "tray.row.detail.running"),
            DesktopHelperStatus.Paused => LocalizedAppStrings.Render(_strings, "tray.row.detail.off"),
            DesktopHelperStatus.Unreachable => LocalizedAppStrings.Render(_strings, "tray.row.detail.needs-attention"),
            _ => LocalizedAppStrings.Render(_strings, "tray.row.detail.off"),
        };

        // H1 invariant: show only connection state for the approval channel, NEVER any token or secret.
        var channelKey = !snapshot.OperatorChannelEnabled
            ? "windows.settings.overview.channel-off"
            : snapshot.OperatorChannelConnected
                ? "windows.settings.overview.channel-connected"
                : "windows.settings.overview.channel-waiting";
        _channelValue.Text = LocalizedAppStrings.Render(_strings, channelKey);

        var diffs = session.BuildDiffSummary(_strings, DoctorFindingPlatform.Windows, _bridge.SelfIdentity);
        _pendingValue.Text = !session.HasPendingChanges
            ? LocalizedAppStrings.Render(_strings, "windows.settings.overview.pending-none")
            : LocalizedAppStrings.Render(
                _strings,
                diffs.Count == 1 ? "windows.settings.pending.summary.one" : "windows.settings.pending.summary.other",
                new Dictionary<string, string>(StringComparer.Ordinal)
                {
                    ["count"] = Math.Max(1, diffs.Count).ToString(CultureInfo.CurrentCulture),
                });

        _versionValue.Text = OperatorPromptModel.SanitizeOneLine(snapshot.AppVersion, 64);
    }
}
