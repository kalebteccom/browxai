#nullable enable

using System;
using System.Collections.Generic;
using Browxai.App.Host;
using Browxai.Core;
using Microsoft.UI.Xaml.Controls;

namespace Browxai.App.Settings.Panes;

/// <summary>
/// WinUI 3 Settings &gt; Diagnostics pane (RFC 0023 / RFC 0028 W3c2, S12):
/// Manages log retention days (<c>diagnostics.retentionDays</c>, default placeholder 30, bounded 0..3650),
/// displays the daemon log path, and provides containment-verified "Open in Explorer" strictly through
/// <see cref="Browxai.Platform.Windows.SafeLogRevealAdapter.RevealLogTarget"/> (never ShellExecute;
/// remains usable under H5 read-only mode).
/// </summary>
public sealed partial class DiagnosticsPane : UserControl
{
    private readonly ISettingsHostBridge _bridge;
    private readonly AppStrings _strings;
    private readonly TextBox _retentionBox;
    private readonly TextBlock _logPathText;
    private readonly Button _openExplorerButton;

    private SettingsHostSnapshot? _snapshot;
    private SettingsEditSession? _session;
    private bool _suppressEvents;

    public event Action? PendingStateChanged;

    public DiagnosticsPane(ISettingsHostBridge bridge)
    {
        _bridge = bridge;
        _strings = bridge.Strings;
        InitializeComponent();

        var paneTitle = LocalizedAppStrings.Render(_strings, "windows.settings.pane.diagnostics");
        PaneTitleText.Text = paneTitle;
        SettingsPaneHelpers.SetHelp(PaneTitleText, LocalizedAppStrings.Render(_strings, "windows.settings.diagnostics.intro"));
        SettingsPaneHelpers.ConfigurePaneScrollViewer(PaneScrollViewer, paneTitle);
        SettingsPaneHelpers.SetFeedback(FeedbackText, string.Empty, isWarningOrError: false);

        var (retRow, retBox) = SettingsPaneHelpers.MakeTextRow(
            SettingsLocalizationModel.ResolveSettingTitle(_strings, "diagnostics.retentionDays"),
            null,
            "30",
            StageRetentionDays,
            maxWidth: 200);
        _retentionBox = retBox;
        SectionsPanel.Children.Add(SettingsPaneHelpers.MakeSectionCard(
            null,
            null,
            retRow,
            SettingsPaneHelpers.MakeDisclosureText(LocalizedAppStrings.Render(_strings, "windows.settings.diagnostics.retention-hint"))));

        _logPathText = new TextBlock
        {
            Style = SettingsUiHelpers.ResolveStyle("BodyTextBlockStyle"),
            TextWrapping = Microsoft.UI.Xaml.TextWrapping.Wrap,
            IsTextSelectionEnabled = true,
        };
        _openExplorerButton = SettingsPaneHelpers.MakeButton(
            LocalizedAppStrings.Render(_strings, "windows.settings.diagnostics.open-explorer"),
            OnOpenInExplorerClicked,
            helpText: LocalizedAppStrings.Render(_strings, "windows.settings.diagnostics.open-explorer-help"));

        SectionsPanel.Children.Add(SettingsPaneHelpers.MakeSectionCard(
            LocalizedAppStrings.Render(_strings, "windows.settings.diagnostics.log-section"),
            null,
            _logPathText,
            _openExplorerButton));
        SettingsPaneHelpers.TrackDraft(_retentionBox, () => PendingStateChanged?.Invoke());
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

            SettingsPaneHelpers.SetBoundText(_retentionBox, SettingsPaneHelpers.GetIntSettingText(proposed, "diagnostics.retentionDays"));
            _retentionBox.IsEnabled = canEdit;

            _logPathText.Text = LocalizedAppStrings.Render(
                _strings,
                "windows.settings.diagnostics.log-path-label",
                new Dictionary<string, string>(StringComparer.Ordinal)
                {
                    ["path"] = OperatorPromptModel.SanitizeOneLine(snapshot.DaemonLogPath, 300),
                },
                maxCharsPerParam: 300);

            // H5 invariant: safe Explorer reveal stays usable even in read-only mode.
            _openExplorerButton.IsEnabled = true;
        }
        finally { _suppressEvents = false; }
    }

    private void StageRetentionDays(string raw)
    {
        if (_suppressEvents || _session is null || _snapshot is null || _snapshot.IsConfigReadOnly || _snapshot.IsFallbackRead) return;
        var res = SettingsPaneHelpers.StageOptionalInt(_session, "diagnostics.retentionDays", raw);
        SettingsPaneHelpers.SetFeedback(FeedbackText, res.Accepted ? string.Empty : SettingsLocalizationModel.FormatUserFacingError(_strings, res.ErrorCode), isWarningOrError: !res.Accepted);
        if (res.Accepted) PendingStateChanged?.Invoke();
    }

    private void OnOpenInExplorerClicked()
    {
        try
        {
            var outcome = _bridge.RevealDiagnosticsLog();
            if (outcome.Ok)
            {
                SettingsPaneHelpers.SetFeedback(FeedbackText, LocalizedAppStrings.Render(_strings, "windows.settings.diagnostics.explorer-opened"), isWarningOrError: false);
            }
            else
            {
                SettingsPaneHelpers.SetFeedback(FeedbackText, SettingsLocalizationModel.FormatUserFacingError(_strings, outcome.ErrorCode), isWarningOrError: true);
            }
        }
        catch (Exception)
        {
            SettingsPaneHelpers.SetFeedback(FeedbackText, SettingsLocalizationModel.FormatUserFacingError(_strings, "shell-open-failed"), isWarningOrError: true);
        }
    }
}
