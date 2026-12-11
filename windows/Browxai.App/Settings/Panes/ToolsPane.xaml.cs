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
/// Manages tool list, tool profile, extract strict toggle, and plugins editor (validated via
/// <see cref="SettingsValidators"/> with explicit npm package name guidance, read-only workspace
/// <c>plugins.json</c> summary when present, and inherited launch-environment plugin labels).
/// </summary>
public sealed partial class ToolsPane : UserControl
{
    private readonly AppStrings _strings;
    private readonly ComboBox _toolListCombo;
    private readonly ComboBox _toolProfileCombo;
    private readonly ToggleSwitch _extractStrictToggle;
    private readonly StringListEditorControl _pluginsEditor;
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

        PaneTitleText.Text = LocalizedAppStrings.Render(_strings, "windows.settings.pane.tools");
        PaneIntroText.Text = LocalizedAppStrings.Render(_strings, "windows.settings.tools.intro");

        var (listRow, listCombo) = SettingsPaneHelpers.MakeComboRow(
            SettingsLocalizationModel.ResolveSettingTitle(_strings, "tools.toolList"),
            null,
            null,
            [new("all", "all"), new("enabled", "enabled")],
            v => StageString("tools.toolList", v ?? "all"));
        _toolListCombo = listCombo;

        var (profRow, profCombo) = SettingsPaneHelpers.MakeComboRow(
            SettingsLocalizationModel.ResolveSettingTitle(_strings, "tools.toolProfile"),
            null,
            null,
            [new("full", "full"), new("core", "core"), new("agy-compact", "agy-compact")],
            v => StageString("tools.toolProfile", v ?? "full"));
        _toolProfileCombo = profCombo;

        var (strictRow, strictToggle) = SettingsPaneHelpers.MakeToggleRow(
            _strings,
            SettingsLocalizationModel.ResolveSettingTitle(_strings, "tools.extractStrict"),
            null,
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
            isWarningRisk: true);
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
        SectionsPanel.Children.Add(_workspacePluginsNote);
        SectionsPanel.Children.Add(_inheritedPluginsNote);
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

            SettingsPaneHelpers.SelectComboOption(_toolListCombo, proposed.Settings.TryGetValue("tools.toolList", out var tl) ? tl.StringValue : "all");
            SettingsPaneHelpers.SelectComboOption(_toolProfileCombo, proposed.Settings.TryGetValue("tools.toolProfile", out var tp) ? tp.StringValue : "full");
            _extractStrictToggle.IsOn = SettingsPaneHelpers.GetBoolSetting(proposed, "tools.extractStrict");

            _toolListCombo.IsEnabled = canEdit;
            _toolProfileCombo.IsEnabled = canEdit;
            _extractStrictToggle.IsEnabled = canEdit;

            _pluginsEditor.Bind(SettingsPaneHelpers.GetStringListSetting(proposed, "tools.plugins"), canEdit);

            var ws = snapshot.WorkspacePlugins;
            if (ws.Exists)
            {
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
        }
        finally { _suppressEvents = false; }
    }

    private void StageBool(string id, bool value)
    {
        if (_suppressEvents || _session is null || _snapshot is null || _snapshot.IsConfigReadOnly || _snapshot.IsFallbackRead) return;
        var res = _session.StageSetting(id, SettingValue.FromBool(value));
        FeedbackText.Text = res.Accepted ? string.Empty : SettingsLocalizationModel.FormatUserFacingError(_strings, res.ErrorCode);
        if (res.Accepted) PendingStateChanged?.Invoke();
    }

    private void StageString(string id, string raw)
    {
        if (_suppressEvents || _session is null || _snapshot is null || _snapshot.IsConfigReadOnly || _snapshot.IsFallbackRead) return;
        var res = SettingsPaneHelpers.StageOptionalString(_session, id, raw);
        FeedbackText.Text = res.Accepted ? string.Empty : SettingsLocalizationModel.FormatUserFacingError(_strings, res.ErrorCode);
        if (res.Accepted) PendingStateChanged?.Invoke();
    }

    private (bool Accepted, string? ErrorCode) StageListAdd(string settingId, IReadOnlyList<string> cur, string candidate)
    {
        if (_session is null || _snapshot is null) return (false, "generic");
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
