#nullable enable

using System;
using System.Collections.Generic;
using System.Linq;
using Browxai.App.Host;
using Browxai.Core;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;

namespace Browxai.App.Settings.Panes;

/// <summary>
/// WinUI 3 Settings &gt; Approvals pane (RFC 0023 / RFC 0028 W3c1).
/// Renders per-hook <c>approvals.confirmRequired</c> switches with widening risk descriptions
/// (<see cref="AutomationProperties.HelpTextProperty"/>) and reverse-widening semantics for
/// <c>native_desktop_app</c> and <c>native_device_app</c>.
/// </summary>
public sealed partial class ApprovalsPane : UserControl
{
    private sealed record HookRowDescriptor(string HookId, string TitleKey, string DescKey, string RiskKey, bool ReverseWidening);

    private static readonly HookRowDescriptor[] HookRows =
    [
        new("navigate_off_allowlist", "approvals.hook.navigate-off-allowlist.title", "approvals.hook.navigate-off-allowlist.desc", "approvals.hook.navigate-off-allowlist.off-risk", false),
        new("byob_action", "approvals.hook.byob-action.title", "approvals.hook.byob-action.desc", "approvals.hook.byob-action.off-risk", false),
        new("native_desktop_app", "windows.settings.approvals.desktop-title", "windows.settings.approvals.desktop-desc", "windows.settings.approvals.desktop-on-risk", true),
        new("native_device_app", "approvals.hook.native-device-app.title", "approvals.hook.native-device-app.desc", "approvals.hook.native-device-app.on-risk", true),
        new("native_secret_type", "approvals.hook.native-secret-type.title", "windows.settings.approvals.secret-desc", "approvals.hook.native-secret-type.off-risk", false),
        new("file_download", "approvals.hook.file-download.title", "approvals.hook.file-download.desc", "approvals.hook.file-download.off-risk", false),
        new("file_upload", "approvals.hook.file-upload.title", "approvals.hook.file-upload.desc", "approvals.hook.file-upload.off-risk", false),
    ];

    private static readonly IReadOnlyList<string> DefaultHooks =
        SettingsRegistry.BySettingId("approvals.confirmRequired")?.DefaultValue.StringListValue
        ?? (string[])["navigate_off_allowlist", "byob_action", "native_device_app", "native_desktop_app"];

    private readonly AppStrings _strings;
    private readonly Dictionary<string, ToggleSwitch> _toggles = new(StringComparer.Ordinal);
    private SettingsHostSnapshot? _snapshot;
    private SettingsEditSession? _session;
    private bool _suppressEvents;

    public event Action? PendingStateChanged;

    public ApprovalsPane(ISettingsHostBridge bridge)
    {
        _strings = bridge.Strings;
        InitializeComponent();
        BuildStaticUi();
    }

    private void BuildStaticUi()
    {
        var paneTitle = LocalizedAppStrings.Render(_strings, "approvals.pane.title");
        PaneTitleText.Text = paneTitle;
        SettingsPaneHelpers.ConfigurePaneScrollViewer(PaneScrollViewer, paneTitle);
        PaneIntroText.Text = LocalizedAppStrings.Render(_strings, "approvals.pane.intro");
        var onText = LocalizedAppStrings.Render(_strings, "tray.a11y.toggle-on");
        var offText = LocalizedAppStrings.Render(_strings, "tray.a11y.toggle-off");
        var reverseBadge = LocalizedAppStrings.Render(_strings, "windows.settings.approvals.reverse-badge");

        foreach (var row in HookRows)
        {
            var title = LocalizedAppStrings.Render(_strings, row.TitleKey);
            var desc = LocalizedAppStrings.Render(_strings, row.DescKey);
            var risk = LocalizedAppStrings.Render(_strings, row.RiskKey);

            var grid = new Grid { ColumnSpacing = 12 };
            grid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            grid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });

            var stack = new StackPanel { Spacing = 4 };
            stack.Children.Add(new TextBlock { Text = title, Style = SettingsUiHelpers.ResolveStyle("BodyStrongTextBlockStyle"), TextWrapping = TextWrapping.Wrap });
            stack.Children.Add(new TextBlock { Text = desc, Style = SettingsUiHelpers.ResolveStyle("BodyTextBlockStyle"), Foreground = SettingsUiHelpers.ResolveBrush("TextFillColorSecondaryBrush"), TextWrapping = TextWrapping.Wrap });
            if (row.ReverseWidening)
            {
                stack.Children.Add(new TextBlock { Text = reverseBadge, Style = SettingsUiHelpers.ResolveStyle("CaptionTextBlockStyle"), Foreground = SettingsUiHelpers.ResolveBrush("BrowxaiStatusWarningBrush"), TextWrapping = TextWrapping.Wrap });
            }
            stack.Children.Add(SettingsPaneHelpers.MakeDisclosureText(risk));
            Grid.SetColumn(stack, 0);
            grid.Children.Add(stack);

            var hookId = row.HookId;
            var toggle = new ToggleSwitch { MinWidth = 0, MinHeight = 44, OnContent = onText, OffContent = offText, VerticalAlignment = VerticalAlignment.Center };
            AutomationProperties.SetName(toggle, title);
            AutomationProperties.SetHelpText(toggle, risk);
            toggle.Toggled += (_, _) => OnHookToggled(hookId, toggle);
            Grid.SetColumn(toggle, 1);
            grid.Children.Add(toggle);
            _toggles[row.HookId] = toggle;

            HooksPanel.Children.Add(SettingsUiHelpers.MakeFlatCard(grid, "CardBackgroundFillColorDefaultBrush"));
        }
    }

    public void BindState(SettingsHostSnapshot snapshot, SettingsEditSession session)
    {
        _snapshot = snapshot;
        _session = session;
        _suppressEvents = true;
        try
        {
            ValidationText.Text = string.Empty;
            var canEdit = !_snapshot.IsConfigReadOnly && !_snapshot.IsFallbackRead;
            var active = GetActiveHooks(_session.BuildProposedSettings());
            foreach (var (hookId, toggle) in _toggles)
            {
                toggle.IsEnabled = canEdit;
                toggle.IsOn = active.Contains(hookId);
            }
        }
        finally { _suppressEvents = false; }
    }

    private static HashSet<string> GetActiveHooks(DaemonSettings proposed) =>
        proposed.Settings.TryGetValue("approvals.confirmRequired", out var val) && val.StringListValue is not null
            ? new HashSet<string>(val.StringListValue, StringComparer.Ordinal)
            : new HashSet<string>(DefaultHooks, StringComparer.Ordinal);

    private void OnHookToggled(string hookId, ToggleSwitch toggle)
    {
        if (_suppressEvents || _session is null || _snapshot is null || _snapshot.IsConfigReadOnly || _snapshot.IsFallbackRead) return;
        var active = GetActiveHooks(_session.BuildProposedSettings());
        if (toggle.IsOn) active.Add(hookId);
        else
        {
            if (active.Count <= 1 && active.Contains(hookId))
            {
                _suppressEvents = true;
                toggle.IsOn = true;
                _suppressEvents = false;
                ValidationText.Text = LocalizedAppStrings.Render(_strings, "approvals.error.last-hook");
                return;
            }
            active.Remove(hookId);
        }

        ValidationText.Text = string.Empty;
        var ordered = HookRows.Select(r => r.HookId).Where(active.Contains).ToList();
        var stage = _session.StageSetting("approvals.confirmRequired", SettingValue.FromStringList(ordered));
        if (!stage.Accepted)
        {
            _suppressEvents = true;
            toggle.IsOn = !toggle.IsOn;
            _suppressEvents = false;
            ValidationText.Text = SettingsLocalizationModel.FormatUserFacingError(_strings, stage.ErrorCode);
            return;
        }
        PendingStateChanged?.Invoke();
    }
}
