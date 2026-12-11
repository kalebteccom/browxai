#nullable enable

using System;
using Browxai.App.Host;
using Browxai.Core;
using Microsoft.UI.Xaml.Controls;

namespace Browxai.App.Settings.Panes;

/// <summary>
/// WinUI 3 Settings &gt; Storage pane (RFC 0023 / RFC 0028 W3c2, S10):
/// Manages workspace path (validated via <see cref="Browxai.Platform.Windows.SafeLogRevealAdapter.ResolveAndValidateStorageWorkspacePath"/>
/// + <see cref="StorageWorkspaceGuard"/> refusing Browxai state, user-profile overlap, and junctions),
/// default profile path, and extensions directory (with widening warnings).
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

        PaneTitleText.Text = LocalizedAppStrings.Render(_strings, "windows.settings.pane.storage");
        PaneIntroText.Text = LocalizedAppStrings.Render(_strings, "windows.settings.storage.intro");

        var (wsRow, wsBox) = SettingsPaneHelpers.MakeTextRow(
            SettingsLocalizationModel.ResolveSettingTitle(_strings, "storage.workspace"),
            LocalizedAppStrings.Render(_strings, "windows.settings.storage.workspace-hint"),
            string.Empty,
            LocalizedAppStrings.Render(_strings, "windows.settings.storage.workspace-risk"),
            StageWorkspacePath,
            isWarningRisk: true);
        _workspaceBox = wsBox;

        var (profRow, profBox) = SettingsPaneHelpers.MakeTextRow(
            SettingsLocalizationModel.ResolveSettingTitle(_strings, "storage.defaultProfile"),
            LocalizedAppStrings.Render(_strings, "windows.settings.storage.profile-hint"),
            string.Empty,
            null,
            v => StagePathSetting("storage.defaultProfile", v));
        _profileBox = profBox;

        var (extRow, extBox) = SettingsPaneHelpers.MakeTextRow(
            SettingsLocalizationModel.ResolveSettingTitle(_strings, "storage.extensionsDir"),
            null,
            string.Empty,
            LocalizedAppStrings.Render(_strings, "windows.settings.storage.extensions-risk"),
            v => StagePathSetting("storage.extensionsDir", v),
            isWarningRisk: true);
        _extensionsBox = extBox;

        SectionsPanel.Children.Add(SettingsPaneHelpers.MakeSectionCard(null, null, wsRow, profRow, extRow));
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

            _workspaceBox.Text = SettingsPaneHelpers.GetStringSetting(proposed, "storage.workspace");
            _profileBox.Text = SettingsPaneHelpers.GetStringSetting(proposed, "storage.defaultProfile");
            _extensionsBox.Text = SettingsPaneHelpers.GetStringSetting(proposed, "storage.extensionsDir");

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
            FeedbackText.Text = reset.Accepted ? string.Empty : SettingsLocalizationModel.FormatUserFacingError(_strings, reset.ErrorCode);
            if (reset.Accepted) PendingStateChanged?.Invoke();
            return;
        }

        // Enforce SafeLogRevealAdapter + StorageWorkspaceGuard BEFORE staging so junctions and
        // Browxai-state / user-profile overlaps are refused fail-closed with plain localized feedback.
        var guard = _bridge.ValidateStorageWorkspacePath(trimmed);
        if (!guard.Allowed || string.IsNullOrEmpty(guard.CanonicalPath))
        {
            FeedbackText.Text = SettingsLocalizationModel.FormatUserFacingError(_strings, guard.ErrorCode);
            return;
        }

        var res = _session.StageSetting("storage.workspace", SettingValue.FromString(guard.CanonicalPath));
        FeedbackText.Text = res.Accepted ? string.Empty : SettingsLocalizationModel.FormatUserFacingError(_strings, res.ErrorCode);
        if (res.Accepted) PendingStateChanged?.Invoke();
    }

    private void StagePathSetting(string id, string raw)
    {
        if (_suppressEvents || _session is null || _snapshot is null || _snapshot.IsConfigReadOnly || _snapshot.IsFallbackRead) return;
        var res = SettingsPaneHelpers.StageOptionalString(_session, id, raw);
        FeedbackText.Text = res.Accepted ? string.Empty : SettingsLocalizationModel.FormatUserFacingError(_strings, res.ErrorCode);
        if (res.Accepted) PendingStateChanged?.Invoke();
    }
}
