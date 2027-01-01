#nullable enable

using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using Browxai.App.Host;
using Browxai.Core;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;

namespace Browxai.App.Settings.Panes;

/// <summary>
/// WinUI 3 Settings &gt; Tools pane (RFC 0023 / RFC 0028 W3c2, S10):
/// Plain localized dropdown labels for tool list &amp; tool profile, extract strict toggle,
/// strict defense-in-depth <see cref="SettingsValidators.ValidateNpmPackageName"/> validation on
/// <c>tools.plugins</c>, and a standard card displaying read-only workspace <c>plugins.json</c>
/// summary and inherited launch-environment plugin labels.
/// </summary>
public sealed partial class ToolsPane : UserControl
{
    private readonly AppStrings _strings;
    private readonly ComboBox _toolListCombo;
    private readonly ComboBox _toolProfileCombo;
    private readonly ToggleSwitch _extractStrictToggle;
    private readonly StringListEditorControl _pluginsEditor;
    private readonly Border _notesCard;
    private readonly TextBlock _workspacePluginsNote;
    private readonly TextBlock _inheritedPluginsNote;

    private SettingsHostSnapshot? _snapshot;
    private SettingsEditSession? _session;
    private bool _suppressEvents;

    public event Action? PendingStateChanged;

    public ToolsPane(ISettingsHostBridge bridge)
    {
        _strings = bridge.Strings;
        InitializeComponent();

        var paneTitle = LocalizedAppStrings.Render(_strings, "windows.settings.pane.tools");
        PaneTitleText.Text = paneTitle;
        SettingsPaneHelpers.SetHelp(PaneTitleText, LocalizedAppStrings.Render(_strings, "windows.settings.tools.intro"));
        SettingsPaneHelpers.ConfigurePaneScrollViewer(PaneScrollViewer, paneTitle);
        SettingsPaneHelpers.SetFeedback(FeedbackText, string.Empty, isWarningOrError: false);

        var (listRow, listCombo) = SettingsPaneHelpers.MakeComboRow(
            SettingsLocalizationModel.ResolveSettingTitle(_strings, "tools.toolList"),
            LocalizedAppStrings.Render(_strings, "tools.list.desc"),
            [
                new("all", LocalizedAppStrings.Render(_strings, "windows.settings.tools.list-all")),
                new("enabled", LocalizedAppStrings.Render(_strings, "windows.settings.tools.list-enabled")),
            ],
            v => StageString("tools.toolList", v ?? "all"));
        _toolListCombo = listCombo;

        var (profRow, profCombo) = SettingsPaneHelpers.MakeComboRow(
            SettingsLocalizationModel.ResolveSettingTitle(_strings, "tools.toolProfile"),
            LocalizedAppStrings.Render(_strings, "tools.profile.desc"),
            [
                new("full", LocalizedAppStrings.Render(_strings, "windows.settings.tools.profile-full")),
                new("core", LocalizedAppStrings.Render(_strings, "windows.settings.tools.profile-core")),
                new("agy-compact", LocalizedAppStrings.Render(_strings, "windows.settings.tools.profile-agy-compact")),
            ],
            v => StageString("tools.toolProfile", v ?? "full"));
        _toolProfileCombo = profCombo;

        var (strictRow, strictToggle) = SettingsPaneHelpers.MakeToggleRow(
            _strings,
            SettingsLocalizationModel.ResolveSettingTitle(_strings, "tools.extractStrict"),
            LocalizedAppStrings.Render(_strings, "tools.extract-strict.desc"),
            null,
            v => StageBool("tools.extractStrict", v));
        _extractStrictToggle = strictToggle;

        SectionsPanel.Children.Add(SettingsPaneHelpers.MakeSectionCard(
            LocalizedAppStrings.Render(_strings, "windows.settings.tools.profile-section"),
            null,
            listRow, profRow, strictRow));

        _pluginsEditor = new StringListEditorControl(
            _strings,
            LocalizedAppStrings.Render(_strings, "windows.settings.tools.plugins-section"),
            LocalizedAppStrings.Render(_strings, "windows.settings.tools.plugins-hint"),
            "@scope/plugin-name",
            LocalizedAppStrings.Render(_strings, "sites.button.add"),
            LocalizedAppStrings.Render(_strings, "windows.settings.common.list-empty"),
            LocalizedAppStrings.Render(_strings, "windows.settings.tools.plugins-risk"),
            (item, cur) => StageListAdd("tools.plugins", cur, item),
            (item, cur) => StageListRemove("tools.plugins", cur, item),
            isWarningRisk: true,
            descriptionIsDisclosure: false);
        SectionsPanel.Children.Add(_pluginsEditor.RootCard);

        _workspacePluginsNote = new TextBlock
        {
            Style = SettingsUiHelpers.ResolveStyle("CaptionTextBlockStyle"),
            Foreground = SettingsUiHelpers.ResolveBrush("TextFillColorSecondaryBrush"),
            TextWrapping = TextWrapping.Wrap,
            Visibility = Visibility.Collapsed,
        };
        _inheritedPluginsNote = new TextBlock
        {
            Style = SettingsUiHelpers.ResolveStyle("CaptionTextBlockStyle"),
            Foreground = SettingsUiHelpers.ResolveBrush("BrowxaiStatusWarningBrush"),
            TextWrapping = TextWrapping.Wrap,
            Visibility = Visibility.Collapsed,
        };
        _notesCard = SettingsPaneHelpers.MakeSectionCard(
            LocalizedAppStrings.Render(_strings, "windows.settings.tools.plugins-info-title"),
            null,
            _workspacePluginsNote,
            _inheritedPluginsNote);
        _notesCard.Visibility = Visibility.Collapsed;
        SectionsPanel.Children.Add(_notesCard);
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

            SettingsPaneHelpers.SelectComboOption(_toolListCombo, proposed.Settings.TryGetValue("tools.toolList", out var tl) ? tl.StringValue : "all");
            SettingsPaneHelpers.SelectComboOption(_toolProfileCombo, proposed.Settings.TryGetValue("tools.toolProfile", out var tp) ? tp.StringValue : "full");
            _extractStrictToggle.IsOn = SettingsPaneHelpers.GetBoolSetting(proposed, "tools.extractStrict");

            _toolListCombo.IsEnabled = canEdit;
            _toolProfileCombo.IsEnabled = canEdit;
            _extractStrictToggle.IsEnabled = canEdit;

            _pluginsEditor.Bind(SettingsPaneHelpers.GetStringListSetting(proposed, "tools.plugins"), canEdit);

            var ws = snapshot.WorkspacePlugins;
            var hasNotes = false;
            if (ws.Exists)
            {
                hasNotes = true;
                _workspacePluginsNote.Visibility = Visibility.Visible;
                _workspacePluginsNote.Text = ws.Readable
                    ? LocalizedAppStrings.Render(
                        _strings,
                        "windows.settings.tools.plugins-json-readable",
                        new Dictionary<string, string>(StringComparer.Ordinal)
                        {
                            ["count"] = ws.PluginCount.ToString(CultureInfo.CurrentCulture),
                        })
                    : LocalizedAppStrings.Render(_strings, "windows.settings.tools.plugins-json-unreadable");
            }
            else
            {
                _workspacePluginsNote.Visibility = Visibility.Collapsed;
            }

            if (snapshot.InheritedEnvPlugins.Count > 0)
            {
                hasNotes = true;
                _inheritedPluginsNote.Visibility = Visibility.Visible;
                var sanitized = string.Join(", ", snapshot.InheritedEnvPlugins.Select(p => OperatorPromptModel.SanitizeOneLine(p, 80)));
                _inheritedPluginsNote.Text = LocalizedAppStrings.Render(
                    _strings,
                    "windows.settings.tools.plugins-env-note",
                    new Dictionary<string, string>(StringComparer.Ordinal) { ["items"] = sanitized },
                    maxCharsPerParam: 320);
            }
            else
            {
                _inheritedPluginsNote.Visibility = Visibility.Collapsed;
            }

            _notesCard.Visibility = hasNotes ? Visibility.Visible : Visibility.Collapsed;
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

    private (bool Accepted, string? ErrorCode) StageListAdd(string settingId, IReadOnlyList<string> cur, string candidate)
    {
        if (_session is null || _snapshot is null) return (false, "generic");
        // Security item #1: fail-closed npm package name check before staging.
        var pkgErr = SettingsValidators.ValidateNpmPackageName(candidate);
        if (pkgErr is not null) return (false, pkgErr);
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
}
