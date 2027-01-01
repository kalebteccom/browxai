#nullable enable

using System;
using Browxai.App.Host;
using Browxai.Core;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;

namespace Browxai.App.Settings.Panes;

/// <summary>
/// WinUI 3 Settings &gt; Storage pane (RFC 0023 / RFC 0028 W3c2, S10):
/// Manages workspace path (validated via <see cref="Browxai.Platform.Windows.SafeLogRevealAdapter.ResolveAndValidateWindowsStorageWorkspacePath"/>
/// + <see cref="StorageWorkspaceGuard"/> refusing Browxai state, user-profile overlap, and junctions,
/// clearing any refused path from the input box), default profile path, and extensions directory
/// with consistent widening <see cref="InfoBar"/> notices.
/// </summary>
public sealed partial class StoragePane : UserControl
{
    private readonly ISettingsHostBridge _bridge;
    private readonly AppStrings _strings;
    private readonly TextBox _workspaceBox;
    private readonly TextBox _profileBox;
    private readonly TextBox _extensionsBox;

    private SettingsHostSnapshot? _snapshot;
    private SettingsEditSession? _session;
    private bool _suppressEvents;

    public event Action? PendingStateChanged;

    public StoragePane(ISettingsHostBridge bridge)
    {
        _bridge = bridge;
        _strings = bridge.Strings;
        InitializeComponent();

        var paneTitle = LocalizedAppStrings.Render(_strings, "windows.settings.pane.storage");
        PaneTitleText.Text = paneTitle;
        SettingsPaneHelpers.SetHelp(PaneTitleText, LocalizedAppStrings.Render(_strings, "windows.settings.storage.intro"));
        SettingsPaneHelpers.ConfigurePaneScrollViewer(PaneScrollViewer, paneTitle);
        SettingsPaneHelpers.SetFeedback(FeedbackText, string.Empty, isWarningOrError: false);

        var wsRisk = LocalizedAppStrings.Render(_strings, "windows.settings.storage.workspace-risk");
        var wsHint = LocalizedAppStrings.Render(_strings, "windows.settings.storage.workspace-hint");
        var (wsRow, wsBox) = SettingsPaneHelpers.MakeTextRow(
            SettingsLocalizationModel.ResolveSettingTitle(_strings, "storage.workspace"),
            wsHint,
            string.Empty,
            StageWorkspacePath);
        AutomationProperties.SetHelpText(wsBox, wsRisk);
        _workspaceBox = wsBox;

        var profHint = LocalizedAppStrings.Render(_strings, "windows.settings.storage.profile-hint");
        var (profRow, profBox) = SettingsPaneHelpers.MakeTextRow(
            SettingsLocalizationModel.ResolveSettingTitle(_strings, "storage.defaultProfile"),
            profHint,
            string.Empty,
            v => StagePathSetting("storage.defaultProfile", v, _profileBox!));
        _profileBox = profBox;

        var extRisk = LocalizedAppStrings.Render(_strings, "windows.settings.storage.extensions-risk");
        var (extRow, extBox) = SettingsPaneHelpers.MakeTextRow(
            SettingsLocalizationModel.ResolveSettingTitle(_strings, "storage.extensionsDir"),
            null,
            string.Empty,
            v => StagePathSetting("storage.extensionsDir", v, _extensionsBox!));
        AutomationProperties.SetHelpText(extBox, extRisk);
        _extensionsBox = extBox;

        SectionsPanel.Children.Add(SettingsPaneHelpers.MakeSectionCard(
            null,
            null,
            SettingsPaneHelpers.MakeRiskText(wsRisk),
            wsRow,
            SettingsPaneHelpers.MakeDisclosureText(wsHint),
            profRow,
            SettingsPaneHelpers.MakeDisclosureText(profHint),
            SettingsPaneHelpers.MakeRiskText(extRisk),
            extRow));
        foreach (var box in new[] { _workspaceBox, _profileBox, _extensionsBox })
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

            SettingsPaneHelpers.SetBoundText(_workspaceBox, SettingsPaneHelpers.GetStringSetting(proposed, "storage.workspace"));
            SettingsPaneHelpers.SetBoundText(_profileBox, SettingsPaneHelpers.GetStringSetting(proposed, "storage.defaultProfile"));
            SettingsPaneHelpers.SetBoundText(_extensionsBox, SettingsPaneHelpers.GetStringSetting(proposed, "storage.extensionsDir"));

            _workspaceBox.IsEnabled = canEdit;
            _profileBox.IsEnabled = canEdit;
            _extensionsBox.IsEnabled = canEdit;
        }
        finally { _suppressEvents = false; }
    }

    private void StageWorkspacePath(string raw)
    {
        if (_suppressEvents || _session is null || _snapshot is null || _snapshot.IsConfigReadOnly || _snapshot.IsFallbackRead) return;
        var trimmed = raw.Trim();
        if (trimmed.Length == 0)
        {
            var reset = _session.StageResetSettingToDefault("storage.workspace");
            SettingsPaneHelpers.SetFeedback(FeedbackText, reset.Accepted ? string.Empty : SettingsLocalizationModel.FormatUserFacingError(_strings, reset.ErrorCode), isWarningOrError: !reset.Accepted);
            if (reset.Accepted) PendingStateChanged?.Invoke();
            return;
        }

        // Enforce SafeLogRevealAdapter + StorageWorkspaceGuard BEFORE staging so junctions and
        // Browxai-state / user-profile overlaps are refused fail-closed and cleared from the box.
        var guard = _bridge.ValidateStorageWorkspacePath(trimmed);
        if (!guard.Allowed || string.IsNullOrEmpty(guard.CanonicalPath))
        {
            ClearRefusedInput(_workspaceBox);
            SettingsPaneHelpers.SetFeedback(FeedbackText, SettingsLocalizationModel.FormatUserFacingError(_strings, guard.ErrorCode), isWarningOrError: true);
            return;
        }

        var res = _session.StageSetting("storage.workspace", SettingValue.FromString(guard.CanonicalPath));
        if (!res.Accepted)
        {
            ClearRefusedInput(_workspaceBox);
            SettingsPaneHelpers.SetFeedback(FeedbackText, SettingsLocalizationModel.FormatUserFacingError(_strings, res.ErrorCode), isWarningOrError: true);
            return;
        }
        SettingsPaneHelpers.SetFeedback(FeedbackText, string.Empty, isWarningOrError: false);
        PendingStateChanged?.Invoke();
    }

    private void StagePathSetting(string id, string raw, TextBox box)
    {
        if (_suppressEvents || _session is null || _snapshot is null || _snapshot.IsConfigReadOnly || _snapshot.IsFallbackRead) return;
        var trimmed = raw.Trim();
        if (trimmed.Length > 0 && string.Equals(id, "storage.extensionsDir", StringComparison.Ordinal))
        {
            var guard = _bridge.ValidateStorageWorkspacePath(trimmed);
            if (!guard.Allowed)
            {
                ClearRefusedInput(box);
                SettingsPaneHelpers.SetFeedback(FeedbackText, SettingsLocalizationModel.FormatUserFacingError(_strings, guard.ErrorCode), isWarningOrError: true);
                return;
            }
        }
        var res = SettingsPaneHelpers.StageOptionalString(_session, id, raw);
        if (!res.Accepted)
        {
            ClearRefusedInput(box);
            SettingsPaneHelpers.SetFeedback(FeedbackText, SettingsLocalizationModel.FormatUserFacingError(_strings, res.ErrorCode), isWarningOrError: true);
            return;
        }
        SettingsPaneHelpers.SetFeedback(FeedbackText, string.Empty, isWarningOrError: false);
        PendingStateChanged?.Invoke();
    }

    private void ClearRefusedInput(TextBox box)
    {
        _suppressEvents = true;
        try { box.Text = string.Empty; }
        finally { _suppressEvents = false; }
    }
}
