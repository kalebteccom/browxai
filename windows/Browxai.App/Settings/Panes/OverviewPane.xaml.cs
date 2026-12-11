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
/// Displays background service, desktop helper, approval channel (H1: never showing tokens or secrets),
/// pending edits summary, app version, and quick navigation/apply buttons.
/// </summary>
public sealed partial class OverviewPane : UserControl
{
    private readonly ISettingsHostBridge _bridge;
    private readonly AppStrings _strings;

    public event Action<SettingsWindowPane>? NavigateRequested;
    public event Action? ApplyRequested;

    public OverviewPane(ISettingsHostBridge bridge)
    {
        _bridge = bridge;
        _strings = bridge.Strings;
        InitializeComponent();
        PaneTitleText.Text = LocalizedAppStrings.Render(_strings, "windows.settings.pane.overview");
        PaneIntroText.Text = LocalizedAppStrings.Render(_strings, "windows.settings.overview.intro");
    }

    public void BindState(SettingsHostSnapshot snapshot, SettingsEditSession session)
    {
        ContentPanel.Children.Clear();

        var serviceText = snapshot.DaemonState.Status switch
        {
            DaemonRuntimeStatus.Running => LocalizedAppStrings.Render(_strings, "tray.row.detail.running"),
            DaemonRuntimeStatus.Error => LocalizedAppStrings.Render(_strings, "tray.row.detail.needs-attention"),
            DaemonRuntimeStatus.Unknown => LocalizedAppStrings.Render(_strings, "tray.row.detail.unknown"),
            _ => LocalizedAppStrings.Render(_strings, "tray.row.detail.stopped"),
        };

        var helperText = snapshot.HelperState.Status switch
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
        var channelText = LocalizedAppStrings.Render(_strings, channelKey);

        var diffs = session.BuildDiffSummary(_strings, DoctorFindingPlatform.Windows, _bridge.SelfIdentity);
        var pendingText = !session.HasPendingChanges
            ? LocalizedAppStrings.Render(_strings, "windows.settings.overview.pending-none")
            : LocalizedAppStrings.Render(
                _strings,
                diffs.Count == 1 ? "windows.settings.pending.summary.one" : "windows.settings.pending.summary.other",
                new Dictionary<string, string>(StringComparer.Ordinal)
                {
                    ["count"] = Math.Max(1, diffs.Count).ToString(CultureInfo.CurrentCulture),
                });

        ContentPanel.Children.Add(SettingsPaneHelpers.MakeSectionCard(
            null,
            null,
            SettingsPaneHelpers.MakeKeyValueRow(LocalizedAppStrings.Render(_strings, "windows.settings.overview.service-label"), serviceText),
            SettingsPaneHelpers.MakeKeyValueRow(LocalizedAppStrings.Render(_strings, "windows.settings.overview.helper-label"), helperText),
            SettingsPaneHelpers.MakeKeyValueRow(LocalizedAppStrings.Render(_strings, "windows.settings.overview.channel-label"), channelText),
            SettingsPaneHelpers.MakeKeyValueRow(LocalizedAppStrings.Render(_strings, "windows.settings.overview.pending-label"), pendingText),
            SettingsPaneHelpers.MakeKeyValueRow(LocalizedAppStrings.Render(_strings, "windows.settings.overview.version-label"), snapshot.AppVersion)));

        var actionsPanel = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 10 };
        actionsPanel.Children.Add(SettingsPaneHelpers.MakeButton(
            LocalizedAppStrings.Render(_strings, "windows.settings.overview.open-health"),
            () => NavigateRequested?.Invoke(SettingsWindowPane.Health)));
        actionsPanel.Children.Add(SettingsPaneHelpers.MakeButton(
            LocalizedAppStrings.Render(_strings, "windows.settings.overview.open-desktop"),
            () => NavigateRequested?.Invoke(SettingsWindowPane.DesktopApps)));

        var applyBtn = SettingsPaneHelpers.MakeButton(
            LocalizedAppStrings.Render(_strings, "windows.settings.button.apply"),
            () => ApplyRequested?.Invoke(),
            brand: true);
        applyBtn.IsEnabled = session.CanMutate && !snapshot.IsFallbackRead && session.HasPendingChanges;
        actionsPanel.Children.Add(applyBtn);

        ContentPanel.Children.Add(SettingsPaneHelpers.MakeSectionCard(
            LocalizedAppStrings.Render(_strings, "windows.settings.overview.quick-actions"),
            null,
            actionsPanel));
    }
}
