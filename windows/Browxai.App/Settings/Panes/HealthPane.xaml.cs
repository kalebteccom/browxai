#nullable enable

using System;
using System.Collections.Generic;
using System.Threading.Tasks;
using Browxai.App.Host;
using Browxai.Core;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Windows.ApplicationModel.DataTransfer;

namespace Browxai.App.Settings.Panes;

/// <summary>
/// WinUI 3 Settings &gt; Health pane (RFC 0024 / RFC 0028 W3c2):
/// Displays live <see cref="DoctorFindingsModel"/> rows with localized titles/guidance,
/// safe local one-click navigation/service fixes, and value-free redacted Health report copy
/// via <see cref="SettingsWindowModel.BuildRedactedHealthReport"/> (remains usable under H5 read-only).
/// </summary>
public sealed partial class HealthPane : UserControl
{
    private readonly ISettingsHostBridge _bridge;
    private readonly AppStrings _strings;
    private SettingsHostSnapshot? _snapshot;

    public event Action<SettingsWindowPane>? NavigateRequested;
    public event Action? ReloadRequested;

    public HealthPane(ISettingsHostBridge bridge)
    {
        _bridge = bridge;
        _strings = bridge.Strings;
        InitializeComponent();

        PaneTitleText.Text = LocalizedAppStrings.Render(_strings, "windows.settings.pane.health");
        PaneIntroText.Text = LocalizedAppStrings.Render(_strings, "windows.settings.health.intro");
        CopyNoteText.Text = LocalizedAppStrings.Render(_strings, "windows.settings.health.copy-note");

        ActionsPanel.Children.Add(SettingsPaneHelpers.MakeButton(
            LocalizedAppStrings.Render(_strings, "windows.settings.health.refresh"),
            () => ReloadRequested?.Invoke()));
        ActionsPanel.Children.Add(SettingsPaneHelpers.MakeButton(
            LocalizedAppStrings.Render(_strings, "windows.settings.health.copy-report"),
            OnCopyRedactedReport,
            brand: true));
    }

    public void BindState(SettingsHostSnapshot snapshot)
    {
        _snapshot = snapshot;
        FindingsPanel.Children.Clear();

        if (snapshot.HealthFindings.Count == 0)
        {
            FindingsPanel.Children.Add(SettingsPaneHelpers.MakeSectionCard(
                null,
                null,
                new TextBlock
                {
                    Text = LocalizedAppStrings.Render(_strings, "windows.settings.health.all-clear"),
                    Style = SettingsUiHelpers.ResolveStyle("BodyStrongTextBlockStyle"),
                    TextWrapping = TextWrapping.Wrap,
                }));
            return;
        }

        foreach (var finding in snapshot.HealthFindings)
        {
            FindingsPanel.Children.Add(BuildFindingCard(finding));
        }
    }

    private Border BuildFindingCard(DoctorFindingSpec finding)
    {
        var severityKey = finding.Severity switch
        {
            DoctorFindingSeverity.Blocking => "windows.settings.health.severity-blocking",
            DoctorFindingSeverity.Attention => "windows.settings.health.severity-attention",
            _ => "windows.settings.health.severity-info",
        };
        var severityText = LocalizedAppStrings.Render(_strings, severityKey);
        var titleText = LocalizedAppStrings.Render(_strings, finding.TitleKey);
        var bodyText = LocalizedAppStrings.Render(_strings, finding.BodyKey);

        var items = new List<UIElement>
        {
            new TextBlock
            {
                Text = severityText,
                Style = SettingsUiHelpers.ResolveStyle("CaptionTextBlockStyle"),
                Foreground = SettingsUiHelpers.ResolveBrush(
                    finding.Severity == DoctorFindingSeverity.Blocking
                        ? "BrowxaiStatusErrorBrush"
                        : finding.Severity == DoctorFindingSeverity.Attention
                            ? "BrowxaiStatusWarningBrush"
                            : "TextFillColorSecondaryBrush"),
                TextWrapping = TextWrapping.Wrap,
            },
            new TextBlock
            {
                Text = bodyText,
                Style = SettingsUiHelpers.ResolveStyle("BodyTextBlockStyle"),
                Foreground = SettingsUiHelpers.ResolveBrush("TextFillColorSecondaryBrush"),
                TextWrapping = TextWrapping.Wrap,
            },
        };

        var fixButton = BuildSafeFixButton(finding.AppFix);
        if (fixButton is not null)
        {
            items.Add(fixButton);
        }

        return SettingsPaneHelpers.MakeSectionCard(titleText, null, items.ToArray());
    }

    private Button? BuildSafeFixButton(DoctorAppFixAction? fix)
    {
        if (fix is null) return null;
        if (fix is DoctorAppFixAction.ServiceStart or DoctorAppFixAction.ServiceRestart)
        {
            return SettingsPaneHelpers.MakeButton(
                LocalizedAppStrings.Render(_strings, "windows.settings.health.fix-start-service"),
                () => SettingsPaneHelpers.ObserveUiTask(StartServiceFromHealthAsync()));
        }

        var target = fix switch
        {
            DoctorAppFixAction.RepairSavedList => (SettingsWindowPane?)SettingsWindowPane.Capabilities,
            DoctorAppFixAction.ConnectClient or DoctorAppFixAction.RepairClientEntry or DoctorAppFixAction.UseServiceEntry => SettingsWindowPane.McpClients,
            DoctorAppFixAction.OpenStorage => SettingsWindowPane.Storage,
            DoctorAppFixAction.OpenDesktopApps => SettingsWindowPane.DesktopApps,
            DoctorAppFixAction.OpenCredentials => SettingsWindowPane.Credentials,
            DoctorAppFixAction.OpenAdvanced => SettingsWindowPane.Advanced,
            DoctorAppFixAction.OpenChromeDownload => SettingsWindowPane.Browser,
            _ => null,
        };
        if (target is null) return null;

        var paneKey = target.Value switch
        {
            SettingsWindowPane.Capabilities => "windows.settings.pane.capabilities",
            SettingsWindowPane.McpClients => "windows.settings.pane.mcp-clients",
            SettingsWindowPane.Storage => "windows.settings.pane.storage",
            SettingsWindowPane.DesktopApps => "windows.settings.pane.desktop-apps",
            SettingsWindowPane.Credentials => "windows.settings.pane.credentials",
            SettingsWindowPane.Browser => "windows.settings.pane.browser",
            _ => "windows.settings.pane.advanced",
        };
        var paneTitle = LocalizedAppStrings.Render(_strings, paneKey);
        var btnText = LocalizedAppStrings.Render(
            _strings,
            "windows.settings.health.fix-open-pane",
            new Dictionary<string, string>(StringComparer.Ordinal) { ["pane"] = paneTitle });
        var capturedTarget = target.Value;
        return SettingsPaneHelpers.MakeButton(btnText, () => NavigateRequested?.Invoke(capturedTarget));
    }

    private async Task StartServiceFromHealthAsync()
    {
        try
        {
            var ok = await _bridge.StartDaemonAsync();
            FeedbackText.Text = ok
                ? LocalizedAppStrings.Render(_strings, "tray.row.detail.running")
                : LocalizedAppStrings.Render(_strings, "tray.feedback.service-start-failed");
            ReloadRequested?.Invoke();
        }
        catch (Exception)
        {
            FeedbackText.Text = SettingsLocalizationModel.FormatUserFacingError(_strings, "generic");
        }
    }

    private void OnCopyRedactedReport()
    {
        if (_snapshot is null) return;
        try
        {
            var statusTag = _snapshot.DaemonState.Status.ToString().ToLowerInvariant();
            var report = SettingsWindowModel.BuildRedactedHealthReport(
                _snapshot.AppVersion,
                statusTag,
                _snapshot.SealKeyStrength,
                _snapshot.IsConfigReadOnly,
                _snapshot.HealthFindings);
            var pkg = new DataPackage();
            pkg.SetText(report);
            Clipboard.SetContent(pkg);
            FeedbackText.Text = LocalizedAppStrings.Render(_strings, "windows.settings.health.copied");
        }
        catch (Exception)
        {
            FeedbackText.Text = SettingsLocalizationModel.FormatUserFacingError(_strings, "generic");
        }
    }
}
