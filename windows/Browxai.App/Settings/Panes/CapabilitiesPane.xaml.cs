#nullable enable

using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Threading.Tasks;
using Browxai.App.Host;
using Browxai.Core;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;

namespace Browxai.App.Settings.Panes;

/// <summary>
/// WinUI 3 Settings &gt; Capabilities pane (RFC 0020 / RFC 0023 / RFC 0028 W3c2):
/// Renders all 20 offered capabilities with localized EN/ES (<c>tú</c>) display names,
/// one plain sentence explaining what each capability allows, and a warning line for the risky tiers.
/// Surgical <c>config.json</c> narrowing repair uses strictly <see cref="SettingsEditSession.SeededBaseline"/>
/// (never unsaved toggles), requires RFC 0020 §5.2 confirmation, and enforces RFC 0020 §9.1
/// HWND-parented Windows Hello / password authentication when unmasking a human-gate capability.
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
    private nint _parentHwnd;
    private bool _suppressEvents;
    private bool _repairBusy;

    public event Action? PendingStateChanged;
    public event Action? ReloadRequested;
    public event Action<bool>? BusyChanged;

    public CapabilitiesPane(ISettingsHostBridge bridge)
    {
        _bridge = bridge;
        _strings = bridge.Strings;
        InitializeComponent();

        var paneTitle = LocalizedAppStrings.Render(_strings, "windows.settings.pane.capabilities");
        PaneTitleText.Text = paneTitle;
        PaneIntroText.Text = LocalizedAppStrings.Render(_strings, "windows.settings.capabilities.intro");
        SettingsPaneHelpers.ConfigurePaneScrollViewer(PaneScrollViewer, paneTitle);
        SettingsPaneHelpers.SetFeedback(FeedbackText, string.Empty, isWarningOrError: false);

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
            null,
            SettingsPaneHelpers.MakeDisclosureText(LocalizedAppStrings.Render(_strings, "windows.settings.capabilities.repair-desc")),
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

            var capName = entry.Name;
            var displayName = SettingsLocalizationModel.FormatCapabilityDisplayName(_strings, capName);
            var plainDesc = SettingsLocalizationModel.FormatCapabilityDescription(_strings, capName);
            var tierLabel = LocalizedAppStrings.Render(_strings, tierKey);
            var isRisky = entry.Tier is CapabilityTier.HighReach or CapabilityTier.HumanGate;

            var (row, toggle) = SettingsPaneHelpers.MakeToggleRow(
                _strings,
                displayName,
                plainDesc,
                tierLabel,
                isOn => OnCapabilityToggled(capName, isOn),
                isWarningRisk: isRisky);
            AutomationProperties.SetHelpText(toggle, $"{tierLabel}. {plainDesc}");
            _toggles[capName] = toggle;
            CapabilitiesPanel.Children.Add(SettingsUiHelpers.MakeFlatCard(row, "CardBackgroundFillColorDefaultBrush"));
        }
    }

    public void BindState(SettingsHostSnapshot snapshot, SettingsEditSession session, nint parentHwnd)
    {
        _snapshot = snapshot;
        _session = session;
        _parentHwnd = parentHwnd;
        _suppressEvents = true;
        try
        {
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
            SettingsPaneHelpers.SetFeedback(FeedbackText, SettingsLocalizationModel.FormatUserFacingError(_strings, "empty-list"), isWarningOrError: true);
            return;
        }

        var ordered = Capabilities.TierTable.Select(e => e.Name).Where(current.Contains).ToList();
        var stage = _session.StageCapabilities(ordered);
        if (!stage.Accepted)
        {
            _suppressEvents = true;
            if (_toggles.TryGetValue(capabilityName, out var rejected)) rejected.IsOn = !isOn;
            _suppressEvents = false;
            SettingsPaneHelpers.SetFeedback(FeedbackText, SettingsLocalizationModel.FormatUserFacingError(_strings, stage.ErrorCode), isWarningOrError: true);
            return;
        }
        SettingsPaneHelpers.SetFeedback(FeedbackText, string.Empty, isWarningOrError: false);
        PendingStateChanged?.Invoke();
    }

    private async Task RunRepairAsync(CapabilityRepairMode mode)
    {
        if (_repairBusy || _snapshot is null || _session is null) return;
        if (_snapshot.IsConfigReadOnly)
        {
            SettingsPaneHelpers.SetFeedback(FeedbackText, SettingsLocalizationModel.FormatUserFacingError(_strings, "config-readonly"), isWarningOrError: true);
            return;
        }

        // Security item #3: use strictly the verified/scrubbed on-disk baseline capabilities
        // (NEVER unsaved BuildProposedSettings toggles!).
        var savedBaselineCeiling = _session.SeededBaseline.Capabilities ?? Capabilities.Defaults;
        var currentUserList = _snapshot.UserConfig?.Lists?.User;
        var missingNames = ConfigJsonRepairModel.ComputeUnmaskedCapabilities(currentUserList, savedBaselineCeiling);
        var unmaskedHumanGates = ConfigJsonRepairModel.ComputeUnmaskedHumanGateCapabilities(currentUserList, savedBaselineCeiling);

        if (mode == CapabilityRepairMode.AddMissing && missingNames.Count == 0)
        {
            SettingsPaneHelpers.SetFeedback(FeedbackText, SettingsLocalizationModel.FormatUserFacingError(_strings, "nothing-to-repair"), isWarningOrError: false);
            return;
        }

        _repairBusy = true;
        BusyChanged?.Invoke(true);
        BindRepairSection(_snapshot, canEdit: false);
        try
        {
            // RFC 0020 §5.2: confirm before modifying/removing user.capabilities in %USERPROFILE%\.browxai\config.json,
            // including verbatim risk warnings for any unmasked HumanGate capabilities.
            var confirmed = await ConfirmRepairDialogAsync(mode, missingNames, unmaskedHumanGates);
            if (!confirmed)
            {
                return;
            }

            // RFC 0020 §9.1: obtain an owner proof bound to the canonical repair digest and pass it
            // unconsumed to the host/bridge so HostCoordinator + ConfigJsonRepairAdapter enforce and
            // atomically consume the proof under the write lock before modifying config.json.
            OwnerAuthProof? ownerProof = null;
            if (unmaskedHumanGates.Count > 0)
            {
                var configPath = _bridge.UserConfigPath ?? ConfigDisplayPath;
                var repairDigest = ConfigJsonRepairModel.ComputeCapabilityRepairDigest(configPath, mode, missingNames);
                var authReason = LocalizedAppStrings.Render(_strings, "windows.settings.capabilities.repair-auth-reason");
                var auth = await Task.Run(() => _bridge.AuthenticateOwner(_parentHwnd, authReason, repairDigest));
                if (!auth.IsAuthenticated || auth.Proof is null)
                {
                    SettingsPaneHelpers.SetFeedback(FeedbackText, SettingsLocalizationModel.FormatUserFacingError(_strings, "owner-auth-required"), isWarningOrError: true);
                    return;
                }
                ownerProof = auth.Proof;
            }

            SettingsPaneHelpers.SetFeedback(FeedbackText, LocalizedAppStrings.Render(_strings, "windows.settings.common.loading"), isWarningOrError: false);
            var result = await _bridge.RepairUserConfigCapabilitiesAsync(
                _snapshot.UserConfig?.RawBytes,
                savedBaselineCeiling,
                mode,
                ownerProof);
            if (!result.Ok)
            {
                SettingsPaneHelpers.SetFeedback(FeedbackText, SettingsLocalizationModel.FormatUserFacingError(_strings, result.ErrorCode), isWarningOrError: true);
                return;
            }
            SettingsPaneHelpers.SetFeedback(FeedbackText, LocalizedAppStrings.Render(_strings, "windows.settings.capabilities.repair-done"), isWarningOrError: false);
            ReloadRequested?.Invoke();
        }
        catch (Exception)
        {
            SettingsPaneHelpers.SetFeedback(FeedbackText, SettingsLocalizationModel.FormatUserFacingError(_strings, "repair-failed"), isWarningOrError: true);
        }
        finally
        {
            _repairBusy = false;
            BusyChanged?.Invoke(false);
            if (_snapshot is not null)
            {
                BindRepairSection(_snapshot, !_snapshot.IsConfigReadOnly && !_snapshot.IsFallbackRead);
            }
        }
    }

    private const string ConfigDisplayPath = @"%USERPROFILE%\.browxai\config.json";

    private async Task<bool> ConfirmRepairDialogAsync(
        CapabilityRepairMode mode,
        IReadOnlyList<string> missingNames,
        IReadOnlyList<string> unmaskedHumanGates)
    {
        if (XamlRoot is null) return false;

        var title = LocalizedAppStrings.Render(
            _strings,
            mode == CapabilityRepairMode.AddMissing
                ? "windows.settings.capabilities.repair-confirm-add-title"
                : "windows.settings.capabilities.repair-confirm-remove-title");

        var displayItems = string.Join(
            ", ",
            missingNames.Select(n => SettingsLocalizationModel.FormatCapabilityDisplayName(_strings, n)));

        var configPath = _bridge.UserConfigPath ?? ConfigDisplayPath;
        string body;
        if (mode == CapabilityRepairMode.AddMissing)
        {
            body = LocalizedAppStrings.Render(
                _strings,
                "windows.settings.capabilities.repair-confirm-add-body",
                new Dictionary<string, string>(StringComparer.Ordinal)
                {
                    ["path"] = configPath,
                    ["items"] = displayItems,
                },
                maxCharsPerParam: 320);
        }
        else if (missingNames.Count > 0)
        {
            body = LocalizedAppStrings.Render(
                _strings,
                "windows.settings.capabilities.repair-confirm-remove-body",
                new Dictionary<string, string>(StringComparer.Ordinal)
                {
                    ["path"] = configPath,
                    ["items"] = displayItems,
                },
                maxCharsPerParam: 320);
        }
        else
        {
            body = LocalizedAppStrings.Render(
                _strings,
                "windows.settings.capabilities.repair-confirm-remove-empty-body",
                new Dictionary<string, string>(StringComparer.Ordinal) { ["path"] = configPath },
                maxCharsPerParam: 320);
        }

        var content = new StackPanel { Spacing = 8 };
        content.Children.Add(new TextBlock { Text = body, TextWrapping = TextWrapping.Wrap });
        foreach (var cap in unmaskedHumanGates)
        {
            var capName = SettingsLocalizationModel.FormatCapabilityDisplayName(_strings, cap);
            var capWarning = SettingsLocalizationModel.FormatCapabilityDescription(_strings, cap);
            content.Children.Add(SettingsPaneHelpers.MakeRiskText($"{capName}: {capWarning}"));
        }
        if (unmaskedHumanGates.Count > 0)
        {
            content.Children.Add(SettingsPaneHelpers.MakeRiskText(
                LocalizedAppStrings.Render(_strings, "windows.settings.capabilities.repair-confirm-auth-note")));
        }

        var dialog = new ContentDialog
        {
            XamlRoot = XamlRoot,
            Title = title,
            Content = content,
            PrimaryButtonText = LocalizedAppStrings.Render(_strings, "windows.settings.capabilities.repair-confirm-button"),
            CloseButtonText = LocalizedAppStrings.Render(_strings, "settings-write.sheet.cancel"),
            PrimaryButtonStyle = SettingsUiHelpers.ResolveStyle("BrowxaiBrandButtonStyle"),
            CloseButtonStyle = SettingsUiHelpers.ResolveStyle("BrowxaiDialogButtonStyle"),
            DefaultButton = ContentDialogButton.Close,
            Background = SettingsUiHelpers.ResolveBrush("SolidBackgroundFillColorSecondaryBrush"),
            BorderBrush = SettingsUiHelpers.ResolveBrush("CardStrokeColorDefaultBrush"),
            BorderThickness = new Thickness(1),
        };
        AutomationProperties.SetName(dialog, title);
        return await dialog.ShowAsync() == ContentDialogResult.Primary;
    }
}
