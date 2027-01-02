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
/// safe local one-click navigation/service fixes, fallback-read guard (never showing "all clear"
/// when saved settings could not be verified), and value-free redacted report copy
/// via <see cref="SettingsWindowModel.BuildRedactedHealthReport"/> (usable under H5 read-only).
/// </summary>
public sealed partial class HealthPane : UserControl
{
    private readonly ISettingsHostBridge _bridge;
    private readonly AppStrings _strings;
    private readonly Button _refreshButton;
    private SettingsHostSnapshot? _snapshot;
    private bool _busy;
    private bool _refreshing;

    public event Action<SettingsWindowPane>? NavigateRequested;
    public event Action? ReloadRequested;
    public event Action<bool>? BusyChanged;

    public HealthPane(ISettingsHostBridge bridge)
    {
        _bridge = bridge;
        _strings = bridge.Strings;
        InitializeComponent();

        var paneTitle = LocalizedAppStrings.Render(_strings, "windows.settings.pane.health");
        PaneTitleText.Text = paneTitle;
        SettingsPaneHelpers.SetHelp(PaneTitleText, LocalizedAppStrings.Render(_strings, "windows.settings.health.intro"));
        CopyNoteText.Text = LocalizedAppStrings.Render(_strings, "windows.settings.health.copy-note");
        SettingsPaneHelpers.ConfigurePaneScrollViewer(PaneScrollViewer, paneTitle);
        SettingsPaneHelpers.SetFeedback(FeedbackText, string.Empty, isWarningOrError: false);

        _refreshButton = SettingsPaneHelpers.MakeButton(
            LocalizedAppStrings.Render(_strings, "windows.settings.health.refresh"),
            () =>
            {
                if (_refreshing) return;
                _refreshing = true;
                _refreshButton!.IsEnabled = false;
                SettingsPaneHelpers.SetFeedback(FeedbackText, LocalizedAppStrings.Render(_strings, "windows.settings.common.loading"), isWarningOrError: false);
                ReloadRequested?.Invoke();
            });
        ActionsPanel.Children.Add(_refreshButton);
        var copyButton = SettingsPaneHelpers.MakeButton(
            LocalizedAppStrings.Render(_strings, "windows.settings.health.copy-report"),
            OnCopyRedactedReport);
        ActionsPanel.Children.Add(copyButton);
    }

    public void BindState(SettingsHostSnapshot snapshot)
    {
        _snapshot = snapshot;
        CompleteRefresh();
        FindingsPanel.Children.Clear();

        if (snapshot.IsFallbackRead)
        {
            FindingsPanel.Children.Add(SettingsPaneHelpers.MakeRiskText(
                LocalizedAppStrings.Render(_strings, "windows.settings.health.fallback-notice")));
        }

        if (HealthPaneModel.ShowsServiceStopped(snapshot.DaemonState.Status))
        {
            FindingsPanel.Children.Add(BuildServiceStoppedCard());
        }

        if (HealthPaneModel.ShowsAllClear(snapshot.HealthFindings.Count, snapshot.IsFallbackRead, snapshot.DaemonState.Status))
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

    /// <summary>Ends the Refresh pending state, whether or not the reload succeeded.</summary>
    public void CompleteRefresh()
    {
        if (!_refreshing) return;
        _refreshing = false;
        _refreshButton.IsEnabled = !_busy;
        SettingsPaneHelpers.SetFeedback(FeedbackText, string.Empty, isWarningOrError: false);
    }

    /// <summary>
    /// The shared service findings cover macOS only, so a stopped Windows service gets its own card.
    /// </summary>
    private Border BuildServiceStoppedCard()
    {
        var items = new List<UIElement>
        {
            new TextBlock
            {
                Text = LocalizedAppStrings.Render(_strings, "windows.settings.health.severity-blocking"),
                Style = SettingsUiHelpers.ResolveStyle("CaptionTextBlockStyle"),
                Foreground = SettingsUiHelpers.ResolveBrush("BrowxaiStatusStoppedBrush"),
                TextWrapping = TextWrapping.Wrap,
            },
            new TextBlock
            {
                Text = LocalizedAppStrings.Render(_strings, "tray.status.stopped-subline"),
                Style = SettingsUiHelpers.ResolveStyle("BodyTextBlockStyle"),
                Foreground = SettingsUiHelpers.ResolveBrush("TextFillColorSecondaryBrush"),
                TextWrapping = TextWrapping.Wrap,
            },
        };
        if (BuildSafeFixButton(DoctorAppFixAction.ServiceStart) is { } startButton)
        {
            items.Add(startButton);
        }
        return SettingsPaneHelpers.MakeSectionCard(
            LocalizedAppStrings.Render(_strings, "doctor.service.not-running.title"),
            null,
            items.ToArray());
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

        var items = new List<UIElement>();
        if (finding.Severity is DoctorFindingSeverity.Blocking or DoctorFindingSeverity.Attention)
        {
            items.Add(new TextBlock
            {
                Text = severityText,
                Style = SettingsUiHelpers.ResolveStyle("CaptionTextBlockStyle"),
                Foreground = SettingsUiHelpers.ResolveBrush(
                    finding.Severity == DoctorFindingSeverity.Blocking
                        ? "BrowxaiStatusStoppedBrush"
                        : "BrowxaiStatusWarningBrush"),
                TextWrapping = TextWrapping.Wrap,
            });
        }
        items.Add(new TextBlock
        {
            Text = bodyText,
            Style = SettingsUiHelpers.ResolveStyle("BodyTextBlockStyle"),
            Foreground = SettingsUiHelpers.ResolveBrush("TextFillColorSecondaryBrush"),
            TextWrapping = TextWrapping.Wrap,
        });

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
            Button? btn = null;
            btn = SettingsPaneHelpers.MakeButton(
                LocalizedAppStrings.Render(_strings, "windows.settings.health.fix-start-service"),
                () => SettingsPaneHelpers.ObserveUiTask(StartServiceFromHealthAsync(btn!)));
            btn.IsEnabled = !_busy;
            return btn;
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

    private async Task StartServiceFromHealthAsync(Button source)
    {
        if (_busy) return;
        _busy = true;
        source.IsEnabled = false;
        _refreshButton.IsEnabled = false;
        BusyChanged?.Invoke(true);
        SettingsPaneHelpers.SetFeedback(FeedbackText, LocalizedAppStrings.Render(_strings, "windows.settings.common.loading"), isWarningOrError: false);
        try
        {
            var result = await _bridge.StartDaemonAsync();
            var failureKey = DaemonStartFeedbackModel.FailureKey(result);
            // A cancelled start leaves no message. The reload below shows the state the service has now.
            var messageKey = result == DaemonStartResult.Started ? "tray.status.running" : failureKey;
            SettingsPaneHelpers.SetFeedback(
                FeedbackText,
                messageKey is null ? null : LocalizedAppStrings.Render(_strings, messageKey),
                isWarningOrError: failureKey is not null);
            ReloadRequested?.Invoke();
        }
        catch (Exception)
        {
            SettingsPaneHelpers.SetFeedback(FeedbackText, SettingsLocalizationModel.FormatUserFacingError(_strings, "generic"), isWarningOrError: true);
        }
        finally
        {
            _busy = false;
            source.IsEnabled = true;
            _refreshButton.IsEnabled = !_refreshing;
            BusyChanged?.Invoke(false);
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
            SettingsPaneHelpers.SetFeedback(FeedbackText, LocalizedAppStrings.Render(_strings, "windows.settings.health.copied"), isWarningOrError: false);
        }
        catch (Exception)
        {
            SettingsPaneHelpers.SetFeedback(FeedbackText, SettingsLocalizationModel.FormatUserFacingError(_strings, "generic"), isWarningOrError: true);
        }
    }
}
