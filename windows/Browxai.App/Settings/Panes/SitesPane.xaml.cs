#nullable enable

using System;
using System.Collections.Generic;
using System.Linq;
using Browxai.App.Host;
using Browxai.Core;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;

namespace Browxai.App.Settings.Panes;

/// <summary>
/// WinUI 3 Settings &gt; Sites pane (RFC 0023 / RFC 0028 W3c2):
/// Manages <c>sites.allowedOrigins</c> (with reserved-space <c>emptyWidens</c> warning InfoBar),
/// <c>sites.blockedOrigins</c>, and <c>sites.extraSchemes</c> validated via <see cref="SettingsValidators"/>.
/// </summary>
public sealed partial class SitesPane : UserControl
{
    private readonly AppStrings _strings;
    private readonly StringListEditorControl _allowedEditor;
    private readonly StringListEditorControl _blockedEditor;
    private readonly StringListEditorControl _schemesEditor;

    private SettingsHostSnapshot? _snapshot;
    private SettingsEditSession? _session;

    public event Action? PendingStateChanged;

    public SitesPane(ISettingsHostBridge bridge)
    {
        _strings = bridge.Strings;
        InitializeComponent();

        var paneTitle = LocalizedAppStrings.Render(_strings, "sites.pane.title");
        PaneTitleText.Text = paneTitle;
        SettingsPaneHelpers.SetHelp(PaneTitleText, LocalizedAppStrings.Render(_strings, "sites.pane.intro"));
        SettingsPaneHelpers.ConfigurePaneScrollViewer(PaneScrollViewer, paneTitle);

        var emptyWidenText = LocalizedAppStrings.Render(_strings, "sites.allowed.empty-widen-risk");
        EmptyAllowlistWarningBar.Message = emptyWidenText;
        AutomationProperties.SetName(EmptyAllowlistWarningBar, emptyWidenText);

        _allowedEditor = new StringListEditorControl(
            _strings,
            LocalizedAppStrings.Render(_strings, "sites.allowed.title"),
            LocalizedAppStrings.Render(_strings, "sites.allowed.desc"),
            LocalizedAppStrings.Render(_strings, "sites.allowed.placeholder"),
            LocalizedAppStrings.Render(_strings, "sites.button.add"),
            LocalizedAppStrings.Render(_strings, "sites.allowed.empty"),
            LocalizedAppStrings.Render(_strings, "sites.allowed.widen-risk"),
            (item, current) => StageListAdd("sites.allowedOrigins", current, item),
            (item, current) => StageListRemove("sites.allowedOrigins", current, item),
            isWarningRisk: true);

        _blockedEditor = new StringListEditorControl(
            _strings,
            LocalizedAppStrings.Render(_strings, "sites.blocked.title"),
            LocalizedAppStrings.Render(_strings, "sites.blocked.desc"),
            LocalizedAppStrings.Render(_strings, "sites.allowed.placeholder"),
            LocalizedAppStrings.Render(_strings, "sites.button.add"),
            LocalizedAppStrings.Render(_strings, "sites.blocked.empty"),
            LocalizedAppStrings.Render(_strings, "sites.blocked.widen-risk"),
            (item, current) => StageListAdd("sites.blockedOrigins", current, item),
            (item, current) => StageListRemove("sites.blockedOrigins", current, item));

        _schemesEditor = new StringListEditorControl(
            _strings,
            LocalizedAppStrings.Render(_strings, "sites.schemes.title"),
            LocalizedAppStrings.Render(_strings, "sites.schemes.desc"),
            LocalizedAppStrings.Render(_strings, "sites.schemes.placeholder"),
            LocalizedAppStrings.Render(_strings, "sites.button.add"),
            LocalizedAppStrings.Render(_strings, "sites.schemes.empty"),
            LocalizedAppStrings.Render(_strings, "sites.schemes.widen-risk"),
            (item, current) => StageListAdd("sites.extraSchemes", current, item),
            (item, current) => StageListRemove("sites.extraSchemes", current, item),
            isWarningRisk: true);

        SectionsPanel.Children.Add(_allowedEditor.RootCard);
        SectionsPanel.Children.Add(_blockedEditor.RootCard);
        SectionsPanel.Children.Add(_schemesEditor.RootCard);
    }

    public void BindState(SettingsHostSnapshot snapshot, SettingsEditSession session)
    {
        _snapshot = snapshot;
        _session = session;
        var canEdit = !snapshot.IsConfigReadOnly && !snapshot.IsFallbackRead;
        var proposed = session.BuildProposedSettings();

        var allowed = SettingsPaneHelpers.GetStringListSetting(proposed, "sites.allowedOrigins");
        var blocked = SettingsPaneHelpers.GetStringListSetting(proposed, "sites.blockedOrigins");
        var schemes = SettingsPaneHelpers.GetStringListSetting(proposed, "sites.extraSchemes");

        _allowedEditor.Bind(allowed, canEdit);
        _blockedEditor.Bind(blocked, canEdit);
        _schemesEditor.Bind(schemes, canEdit);

        var baselineHadAllowed = session.SeededBaseline.Settings.TryGetValue("sites.allowedOrigins", out var baseVal)
            && baseVal.StringListValue is { Count: > 0 };
        // Keep the container slot reserved (no Visibility collapse jump) and toggle InfoBar.IsOpen.
        EmptyAllowlistWarningBar.IsOpen = baselineHadAllowed && allowed.Count == 0;
    }

    private (bool Accepted, string? ErrorCode) StageListAdd(string settingId, IReadOnlyList<string> current, string candidate)
    {
        if (_session is null || _snapshot is null) return (false, "generic");
        if (current.Contains(candidate, StringComparer.OrdinalIgnoreCase))
        {
            return (false, "duplicate-item");
        }
        var next = current.Append(candidate).ToList();
        var res = _session.StageSetting(settingId, SettingValue.FromStringList(next));
        if (!res.Accepted) return (false, res.ErrorCode);
        BindState(_snapshot, _session);
        PendingStateChanged?.Invoke();
        return (true, null);
    }

    private (bool Accepted, string? ErrorCode) StageListRemove(string settingId, IReadOnlyList<string> current, string item)
    {
        if (_session is null || _snapshot is null) return (false, "generic");
        var next = current.Where(v => !string.Equals(v, item, StringComparison.Ordinal)).ToList();
        var res = next.Count == 0
            ? _session.StageResetSettingToDefault(settingId)
            : _session.StageSetting(settingId, SettingValue.FromStringList(next));
        if (!res.Accepted) return (false, res.ErrorCode);
        BindState(_snapshot, _session);
        PendingStateChanged?.Invoke();
        return (true, null);
    }
}
