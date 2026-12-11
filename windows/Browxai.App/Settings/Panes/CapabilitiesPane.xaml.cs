#nullable enable

using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Threading.Tasks;
using Browxai.App.Host;
using Browxai.Core;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;

namespace Browxai.App.Settings.Panes;

/// <summary>
/// WinUI 3 Settings &gt; Capabilities pane (RFC 0020 / RFC 0023 / RFC 0028 W3c2):
/// Renders offered capability switches with risk tiers (<see cref="Microsoft.UI.Xaml.Automation.AutomationProperties.HelpTextProperty"/>
/// on widening capabilities) plus surgical <c>config.json</c> narrowing repair wired to
/// <see cref="Browxai.Platform.Windows.ConfigJsonRepairAdapter"/> honoring H5 read-only mode.
/// </summary>
public sealed partial class CapabilitiesPane : UserControl
{
    private readonly ISettingsHostBridge _bridge;
    private readonly AppStrings _strings;
    private readonly Dictionary<string, ToggleSwitch> _toggles = new(StringComparer.Ordinal);
    private readonly TextBlock _repairStatusText;
    private readonly TextBlock _repairProjectNoteText;
    private readonly Button _repairAddButton;
    private readonly Button _repairRemoveButton;

    private SettingsHostSnapshot? _snapshot;
    private SettingsEditSession? _session;
    private bool _suppressEvents;
    private bool _repairBusy;

    public event Action? PendingStateChanged;
    public event Action? ReloadRequested;

    public CapabilitiesPane(ISettingsHostBridge bridge)
    {
        _bridge = bridge;
        _strings = bridge.Strings;
        InitializeComponent();

        PaneTitleText.Text = LocalizedAppStrings.Render(_strings, "windows.settings.pane.capabilities");
        PaneIntroText.Text = LocalizedAppStrings.Render(_strings, "windows.settings.capabilities.intro");

        _repairStatusText = new TextBlock
        {
            Style = SettingsUiHelpers.ResolveStyle("BodyTextBlockStyle"),
            TextWrapping = TextWrapping.Wrap,
        };
        _repairProjectNoteText = new TextBlock
        {
            Style = SettingsUiHelpers.ResolveStyle("CaptionTextBlockStyle"),
            Foreground = SettingsUiHelpers.ResolveBrush("BrowxaiStatusWarningBrush"),
            TextWrapping = TextWrapping.Wrap,
            Visibility = Visibility.Collapsed,
        };
        _repairAddButton = SettingsPaneHelpers.MakeButton(
            LocalizedAppStrings.Render(_strings, "windows.settings.capabilities.repair-add-missing"),
            () => SettingsPaneHelpers.ObserveUiTask(RunRepairAsync(CapabilityRepairMode.AddMissing)));
        _repairRemoveButton = SettingsPaneHelpers.MakeButton(
            LocalizedAppStrings.Render(_strings, "windows.settings.capabilities.repair-remove-list"),
            () => SettingsPaneHelpers.ObserveUiTask(RunRepairAsync(CapabilityRepairMode.RemoveList)));

        var repairButtons = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 10 };
        repairButtons.Children.Add(_repairAddButton);
        repairButtons.Children.Add(_repairRemoveButton);

        RepairHostPanel.Children.Add(SettingsPaneHelpers.MakeSectionCard(
            LocalizedAppStrings.Render(_strings, "windows.settings.capabilities.repair-title"),
            LocalizedAppStrings.Render(_strings, "windows.settings.capabilities.repair-desc"),
            _repairStatusText,
            _repairProjectNoteText,
            repairButtons));

        BuildCapabilitySwitches();
    }

    private void BuildCapabilitySwitches()
    {
        foreach (var entry in Capabilities.TierTable.Where(e => e.Tier.OfferedInPane()))
        {
            var tierKey = entry.Tier switch
            {
                CapabilityTier.Default => "windows.settings.capabilities.tier-default",
                CapabilityTier.Standard => "windows.settings.capabilities.tier-standard",
                CapabilityTier.HighReach => "windows.settings.capabilities.tier-high-reach",
                CapabilityTier.HumanGate => "windows.settings.capabilities.tier-human-gate",
                _ => "windows.settings.capabilities.tier-standard",
            };
            string? riskText = entry.Tier switch
            {
                CapabilityTier.HumanGate => LocalizedAppStrings.Render(_strings, "windows.settings.capabilities.risk-human-gate"),
                CapabilityTier.HighReach => LocalizedAppStrings.Render(_strings, "windows.settings.capabilities.risk-high-reach"),
                CapabilityTier.Standard => LocalizedAppStrings.Render(_strings, "windows.settings.capabilities.risk-standard"),
                _ => null,
            };

            var capName = entry.Name;
            var (row, toggle) = SettingsPaneHelpers.MakeToggleRow(
                _strings,
                capName,
                LocalizedAppStrings.Render(_strings, tierKey),
                riskText,
                isOn => OnCapabilityToggled(capName, isOn),
                isWarningRisk: entry.Tier is CapabilityTier.HighReach or CapabilityTier.HumanGate);
            _toggles[capName] = toggle;
            CapabilitiesPanel.Children.Add(SettingsUiHelpers.MakeFlatCard(row, "CardBackgroundFillColorDefaultBrush"));
        }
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
            var enabled = new HashSet<string>(proposed.Capabilities ?? Capabilities.Defaults, StringComparer.Ordinal);
            foreach (var (cap, toggle) in _toggles)
            {
                toggle.IsEnabled = canEdit;
                toggle.IsOn = enabled.Contains(cap);
            }
            BindRepairSection(snapshot, canEdit);
        }
        finally { _suppressEvents = false; }
    }

    private void BindRepairSection(SettingsHostSnapshot snapshot, bool canEdit)
    {
        var cfg = snapshot.UserConfig;
        var hasUserList = cfg is { Ok: true, Lists.User: not null };
        var hasProjectList = cfg is { Ok: true, Lists.Project: not null };

        if (cfg is { Ok: false })
        {
            _repairStatusText.Text = SettingsLocalizationModel.FormatUserFacingError(_strings, cfg.ErrorCode);
        }
        else if (hasUserList)
        {
            _repairStatusText.Text = LocalizedAppStrings.Render(
                _strings,
                "windows.settings.capabilities.repair-status-present",
                new Dictionary<string, string>(StringComparer.Ordinal)
                {
                    ["count"] = cfg!.Lists!.User!.Count.ToString(CultureInfo.CurrentCulture),
                });
        }
        else
        {
            _repairStatusText.Text = LocalizedAppStrings.Render(_strings, "windows.settings.capabilities.repair-status-none");
        }

        _repairProjectNoteText.Visibility = hasProjectList ? Visibility.Visible : Visibility.Collapsed;
        if (hasProjectList)
        {
            _repairProjectNoteText.Text = LocalizedAppStrings.Render(_strings, "windows.settings.capabilities.repair-status-project");
        }

        var repairAllowed = canEdit && !_repairBusy && hasUserList;
        _repairAddButton.IsEnabled = repairAllowed;
        _repairRemoveButton.IsEnabled = repairAllowed;
    }

    private void OnCapabilityToggled(string capabilityName, bool isOn)
    {
        if (_suppressEvents || _session is null || _snapshot is null || _snapshot.IsConfigReadOnly || _snapshot.IsFallbackRead)
        {
            return;
        }
        var current = new HashSet<string>(_session.BuildProposedSettings().Capabilities ?? Capabilities.Defaults, StringComparer.Ordinal);
        if (isOn) current.Add(capabilityName);
        else current.Remove(capabilityName);

        if (current.Count == 0)
        {
            _suppressEvents = true;
            if (_toggles.TryGetValue(capabilityName, out var t)) t.IsOn = true;
            _suppressEvents = false;
            FeedbackText.Text = SettingsLocalizationModel.FormatUserFacingError(_strings, "empty-list");
            return;
        }

        var ordered = Capabilities.TierTable.Select(e => e.Name).Where(current.Contains).ToList();
        var stage = _session.StageCapabilities(ordered);
        if (!stage.Accepted)
        {
            FeedbackText.Text = SettingsLocalizationModel.FormatUserFacingError(_strings, stage.ErrorCode);
            return;
        }
        FeedbackText.Text = string.Empty;
        PendingStateChanged?.Invoke();
    }

    private async Task RunRepairAsync(CapabilityRepairMode mode)
    {
        if (_repairBusy || _snapshot is null || _session is null) return;
        if (_snapshot.IsConfigReadOnly)
        {
            FeedbackText.Text = SettingsLocalizationModel.FormatUserFacingError(_strings, "config-readonly");
            return;
        }
        _repairBusy = true;
        BindRepairSection(_snapshot, canEdit: false);
        try
        {
            var ceiling = _session.BuildProposedSettings().Capabilities ?? Capabilities.Defaults;
            var result = await _bridge.RepairUserConfigCapabilitiesAsync(
                _snapshot.UserConfig?.RawBytes,
                ceiling,
                mode);
            if (!result.Ok)
            {
                FeedbackText.Text = SettingsLocalizationModel.FormatUserFacingError(_strings, result.ErrorCode);
                return;
            }
            FeedbackText.Text = LocalizedAppStrings.Render(_strings, "windows.settings.capabilities.repair-done");
            ReloadRequested?.Invoke();
        }
        catch (Exception)
        {
            FeedbackText.Text = SettingsLocalizationModel.FormatUserFacingError(_strings, "repair-failed");
        }
        finally
        {
            _repairBusy = false;
            if (_snapshot is not null)
            {
                BindRepairSection(_snapshot, !_snapshot.IsConfigReadOnly && !_snapshot.IsFallbackRead);
            }
        }
    }
}
