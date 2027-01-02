#nullable enable

using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using Browxai.App.Host;
using Browxai.Core;
using Browxai.Platform.Windows;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;

namespace Browxai.App.Settings.Panes;

/// <summary>
/// WinUI 3 Settings &gt; Desktop Apps pane (RFC 0025 P7/P8, RFC 0028 W3c1, S1, S2, S7, S8).
/// Manages Permanent Allow and Permaban lists, default target, AX tree apps, quit-on-close,
/// idle pause, rate limits disclosure, seal status, notices, and delete-both-only TPM reset.
/// </summary>
public sealed partial class DesktopAppsPane : UserControl
{
    private static readonly (string SettingId, string LabelKey)[] LimitSpecs =
    [
        ("desktop.maxInputsPerSecond", "windows.settings.desktop.max-inputs-sec"),
        ("desktop.maxInputs", "windows.settings.desktop.max-inputs"),
        ("desktop.maxLaunches", "windows.settings.desktop.max-launches"),
        ("desktop.maxFocus", "windows.settings.desktop.max-focus"),
        ("desktop.maxNodes", "windows.settings.desktop.max-nodes"),
        ("desktop.maxSnapshotMs", "windows.settings.desktop.max-snapshot-ms"),
    ];

    private readonly ISettingsHostBridge _bridge;
    private readonly AppStrings _strings;
    private readonly Dictionary<TextBox, string> _numericBoxes = new();
    private SettingsHostSnapshot? _snapshot;
    private SettingsEditSession? _session;
    private bool _suppressEvents;

    public event Action? PendingStateChanged;
    public event Action? OpenTpmResetRequested;
    public event Action<string>? FeedbackRequested;

    public DesktopAppsPane(ISettingsHostBridge bridge)
    {
        _bridge = bridge;
        _strings = bridge.Strings;
        InitializeComponent();
        BuildStaticUi();
        Loaded += OnPaneLoaded;
        Unloaded += OnPaneUnloaded;
    }

    private void OnPaneLoaded(object sender, RoutedEventArgs e)
    {
        _bridge.DesktopListsOutOfSyncChanged -= OnDesktopListsOutOfSyncChanged;
        _bridge.DesktopListsOutOfSyncChanged += OnDesktopListsOutOfSyncChanged;
    }

    private void OnPaneUnloaded(object sender, RoutedEventArgs e) =>
        _bridge.DesktopListsOutOfSyncChanged -= OnDesktopListsOutOfSyncChanged;

    private void OnDesktopListsOutOfSyncChanged(bool outOfSync)
    {
        DispatcherQueue?.TryEnqueue(() =>
        {
            ConfigureInfoBar(
                OutOfSyncInfoBar,
                outOfSync,
                LocalizedAppStrings.Render(_strings, "windows.settings.desktop.out-of-sync"));
        });
    }

    private void BuildStaticUi()
    {
        var paneTitle = LocalizedAppStrings.Render(_strings, "windows.settings.pane.desktop-apps");
        PaneTitleText.Text = paneTitle;
        SettingsPaneHelpers.ConfigurePaneScrollViewer(PaneScrollViewer, paneTitle);
        AllowTitleText.Text = LocalizedAppStrings.Render(_strings, "windows.settings.title.desktop-apps");
        AllowSubtitleText.Text = LocalizedAppStrings.Render(_strings, "windows.settings.desktop.allow-subtitle");
        AllowEmptyText.Text = LocalizedAppStrings.Render(_strings, "settings.desktopApps.allow.empty");
        var addAllow = LocalizedAppStrings.Render(_strings, "windows.settings.desktop.add-allow");
        var revokeAll = LocalizedAppStrings.Render(_strings, "windows.settings.desktop.revoke-all");
        AddAllowButton.Content = addAllow;
        RevokeAllButton.Content = revokeAll;
        AutomationProperties.SetName(AddAllowButton, addAllow);
        AutomationProperties.SetName(RevokeAllButton, revokeAll);
        var revokeScope = string.Join(
            ", ",
            LocalizedAppStrings.Render(_strings, "windows.settings.title.desktop-apps"),
            LocalizedAppStrings.Render(_strings, "windows.settings.desktop.default-app-title"),
            LocalizedAppStrings.Render(_strings, "windows.settings.desktop.ax-tree-title"));
        ToolTipService.SetToolTip(RevokeAllButton, revokeScope);
        AutomationProperties.SetHelpText(RevokeAllButton, revokeScope);

        BanTitleText.Text = LocalizedAppStrings.Render(_strings, "settings.desktopApps.ban.title");
        BanSubtitleText.Text = LocalizedAppStrings.Render(_strings, "settings.desktopApps.ban.subtitle");
        BanEmptyText.Text = LocalizedAppStrings.Render(_strings, "settings.desktopApps.ban.empty");
        BuiltInBanSummaryText.Text = LocalizedAppStrings.Render(_strings, "windows.settings.desktop.builtin-line");
        var addBan = LocalizedAppStrings.Render(_strings, "windows.settings.desktop.add-ban");
        AddBanButton.Content = addBan;
        AutomationProperties.SetName(AddBanButton, addBan);

        DefaultAppLabel.Text = LocalizedAppStrings.Render(_strings, "windows.settings.desktop.default-app-title");
        AutomationProperties.SetName(DefaultAppComboBox, DefaultAppLabel.Text);
        AxTreeTitleText.Text = LocalizedAppStrings.Render(_strings, "windows.settings.desktop.ax-tree-title");
        AxTreeDescText.Text = LocalizedAppStrings.Render(_strings, "windows.settings.desktop.ax-tree-desc");

        BehaviorTitleText.Text = LocalizedAppStrings.Render(_strings, "windows.settings.desktop.behavior-title");
        var quitText = LocalizedAppStrings.Render(_strings, "windows.settings.desktop.quit-on-close");
        QuitOnCloseToggle.Header = quitText;
        QuitOnCloseToggle.OnContent = LocalizedAppStrings.Render(_strings, "tray.a11y.toggle-on");
        QuitOnCloseToggle.OffContent = LocalizedAppStrings.Render(_strings, "tray.a11y.toggle-off");
        AutomationProperties.SetName(QuitOnCloseToggle, quitText);

        var idleLabel = LocalizedAppStrings.Render(_strings, "windows.settings.desktop.idle-pause");
        IdlePauseLabel.Text = idleLabel;
        AutomationProperties.SetName(IdlePauseBox, idleLabel);
        _numericBoxes[IdlePauseBox] = "desktop.humanIdleMs";

        var limitsHeader = LocalizedAppStrings.Render(_strings, "windows.settings.desktop.limits-expander");
        LimitsExpander.Header = limitsHeader;
        AutomationProperties.SetName(LimitsExpander, limitsHeader);
        foreach (var (settingId, labelKey) in LimitSpecs)
        {
            var labelText = LocalizedAppStrings.Render(_strings, labelKey);
            var box = new TextBox { MinHeight = 44, MaxWidth = 200, HorizontalAlignment = HorizontalAlignment.Left };
            AutomationProperties.SetName(box, labelText);
            box.LostFocus += OnNumericSettingLostFocus;
            _numericBoxes[box] = settingId;

            var row = new StackPanel { Spacing = 4 };
            row.Children.Add(new TextBlock { Text = labelText, TextWrapping = TextWrapping.Wrap, Style = SettingsUiHelpers.ResolveStyle("BodyTextBlockStyle") });
            row.Children.Add(box);
            LimitsFieldsPanel.Children.Add(row);
        }

        SealTitleText.Text = LocalizedAppStrings.Render(_strings, "windows.settings.desktop.seal-title");
        var techHeader = LocalizedAppStrings.Render(_strings, "windows.settings.technical-details");
        SealTechnicalExpander.Header = techHeader;
        AutomationProperties.SetName(SealTechnicalExpander, techHeader);
        TpmResetTitleText.Text = LocalizedAppStrings.Render(_strings, "windows.settings.tpm-reset.banner-title");
        TpmResetBodyText.Text = LocalizedAppStrings.Render(_strings, "windows.settings.tpm-reset.banner-body");
        var resetBtn = LocalizedAppStrings.Render(_strings, "windows.settings.tpm-reset.open-button");
        OpenTpmResetButton.Content = resetBtn;
        AutomationProperties.SetName(OpenTpmResetButton, resetBtn);

        foreach (var box in _numericBoxes.Keys)
        {
            SettingsPaneHelpers.TrackDraft(box, () => PendingStateChanged?.Invoke());
        }
    }

    public void BindState(SettingsHostSnapshot snapshot, SettingsEditSession session)
    {
        _snapshot = snapshot;
        _session = session;
        RefreshView();
    }

    private void RefreshView()
    {
        if (_snapshot is null || _session is null) return;
        _suppressEvents = true;
        try
        {
            var canEdit = !_snapshot.IsConfigReadOnly && !_snapshot.IsFallbackRead;
            var proposed = _session.BuildProposedSettings();
            var paneSnap = SettingsWindowModel.BuildDesktopAppsSnapshot(
                proposed, _snapshot.VerifiedPermaban.Entries, _snapshot.InheritedEnvPermaban,
                _snapshot.TpmResetObserved, DoctorFindingPlatform.Windows);

            ConfigureInfoBar(OutOfSyncInfoBar, _snapshot.DesktopListsOutOfSync, LocalizedAppStrings.Render(_strings, "windows.settings.desktop.out-of-sync"));
            ConfigureInfoBar(
                DegradedSealInfoBar,
                _snapshot.SealStoreHealth != SealStoreHealthState.HealthyCngKsp,
                LocalizedAppStrings.Render(_strings, "windows.settings.seal.always-allow-hidden-banner"));
            ConfigureInfoBar(PersistWarningInfoBar, !string.IsNullOrWhiteSpace(_snapshot.LastPersistWarningCode),
                !string.IsNullOrWhiteSpace(_snapshot.LastPersistWarningCode)
                    ? LocalizedAppStrings.Render(_strings, "windows.settings.desktop.persist-warning")
                    : string.Empty);
            ConfigureInfoBar(RollbackWarningInfoBar, !string.IsNullOrWhiteSpace(_snapshot.LastRollbackErrorCode),
                !string.IsNullOrWhiteSpace(_snapshot.LastRollbackErrorCode)
                    ? LocalizedAppStrings.Render(_strings, "windows.settings.desktop.rollback-warning")
                    : string.Empty);

            TpmResetCard.Visibility = paneSnap.ShowDeleteBothTpmReset ? Visibility.Visible : Visibility.Collapsed;
            OpenTpmResetButton.IsEnabled = canEdit;

            RebuildAllowRows(paneSnap, canEdit);
            AddAllowButton.IsEnabled = canEdit;
            RevokeAllButton.IsEnabled = canEdit && paneSnap.AlwaysAllowEntries.Count > 0;

            RebuildBanRows(proposed, paneSnap, canEdit);
            AddBanButton.IsEnabled = canEdit;

            RebuildDefaultAppPicker(proposed, canEdit);
            RebuildAxTreeSwitches(proposed, canEdit);

            QuitOnCloseToggle.IsEnabled = canEdit;
            QuitOnCloseToggle.IsOn = proposed.Settings.TryGetValue("desktop.quitOnClose", out var qv) && qv.BoolValue;
            foreach (var (box, settingId) in _numericBoxes)
            {
                box.IsEnabled = canEdit;
                SettingsPaneHelpers.SetBoundText(box, ReadIntDisplay(proposed, settingId));
            }

            SealSummaryText.Text = SettingsLocalizationModel.FormatSealProtectionSummary(
                _strings,
                _snapshot.SealStoreHealth,
                _snapshot.SealKeyStrength);
            var unknownLabel = LocalizedAppStrings.Render(_strings, "tray.row.detail.unknown");
            SealTechnicalDetailsText.Text = LocalizedAppStrings.Render(
                _strings,
                "windows.settings.desktop.seal-summary",
                new Dictionary<string, string>(StringComparer.Ordinal)
                {
                    ["strength"] = _snapshot.SealKeyStrength?.RawValue() ?? unknownLabel,
                    ["acl"] = string.IsNullOrWhiteSpace(_snapshot.SealKeyAclPosture) ? unknownLabel : _snapshot.SealKeyAclPosture,
                });
        }
        finally { _suppressEvents = false; }
    }

    private static void ConfigureInfoBar(InfoBar bar, bool show, string message)
    {
        bar.IsOpen = show;
        bar.Visibility = show ? Visibility.Visible : Visibility.Collapsed;
        bar.Message = message;
        if (show) AutomationProperties.SetName(bar, message);
    }

    private void RebuildAllowRows(DesktopAppsPaneSnapshot paneSnap, bool canEdit)
    {
        AllowListPanel.Children.Clear();
        var conflicts = new HashSet<string>(paneSnap.ConflictingAllowIds, StringComparer.OrdinalIgnoreCase);
        var removeLabel = LocalizedAppStrings.Render(_strings, "settings.desktopApps.allow.remove.confirm");

        foreach (var entry in paneSnap.AlwaysAllowEntries)
        {
            var subParts = new List<string> { FormatLastUsed(entry.Id) };
            if (!string.IsNullOrEmpty(DesktopHighReach.CategoryForWindows(entry.Id)))
                subParts.Add(LocalizedAppStrings.Render(_strings, "windows.settings.picker.badge-high-reach"));
            if (conflicts.Contains(entry.Id)) subParts.Add(LocalizedAppStrings.Render(_strings, "settings.desktopApps.allow.conflictTag"));
            if (entry.Via == DesktopAllowVia.Migrated) subParts.Add(LocalizedAppStrings.Render(_strings, "settings.desktopApps.allow.needsVerifyTag"));
            var id = entry.Id;
            AllowListPanel.Children.Add(BuildAppRow(FormatAppLabel(id), string.Join(", ", subParts), removeLabel, canEdit, null, () => RemoveAlwaysAllowEntry(id)));
        }
        foreach (var envId in _snapshot!.InheritedEnvAllows)
        {
            AllowListPanel.Children.Add(BuildAppRow(FormatAppLabel(envId), LocalizedAppStrings.Render(_strings, "settings.desktopApps.allow.envTag"), null, false, null, null));
        }
        AllowEmptyText.Visibility = AllowListPanel.Children.Count == 0 ? Visibility.Visible : Visibility.Collapsed;
    }

    private void RebuildBanRows(DaemonSettings proposed, DesktopAppsPaneSnapshot paneSnap, bool canEdit)
    {
        BanListPanel.Children.Clear();
        var unverified = new HashSet<string>(paneSnap.UnverifiedOnDiskPermabanIds, StringComparer.OrdinalIgnoreCase);
        var unblockLabel = LocalizedAppStrings.Render(_strings, "settings.desktopApps.ban.remove.confirm");
        var authNote = LocalizedAppStrings.Render(_strings, "windows.settings.apply.owner-auth-note");

        foreach (var entry in proposed.DesktopPermaban ?? [])
        {
            var sub = unverified.Contains(entry.Id)
                ? LocalizedAppStrings.Render(_strings, "windows.settings.desktop.unverified-ban-tag")
                : FormatLocalTimestamp(entry.Added);
            var id = entry.Id;
            BanListPanel.Children.Add(BuildAppRow(FormatAppLabel(id), sub, unblockLabel, canEdit, authNote, () => RemovePermabanEntry(id)));
        }
        foreach (var envId in paneSnap.InheritedEnvPermabanIds)
        {
            BanListPanel.Children.Add(BuildAppRow(FormatAppLabel(envId), LocalizedAppStrings.Render(_strings, "settings.desktopApps.ban.envTag"), null, false, null, null));
        }
        BanEmptyText.Visibility = BanListPanel.Children.Count == 0 ? Visibility.Visible : Visibility.Collapsed;
    }

    private static Border BuildAppRow(string title, string subtitle, string? actionLabel, bool actionEnabled, string? helpText, Action? onAction)
    {
        var grid = new Grid { ColumnSpacing = 10 };
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });

        var stack = new StackPanel { Spacing = 2, VerticalAlignment = VerticalAlignment.Center };
        stack.Children.Add(new TextBlock { Text = title, TextWrapping = TextWrapping.Wrap, Style = SettingsUiHelpers.ResolveStyle("BodyStrongTextBlockStyle") });
        stack.Children.Add(new TextBlock { Text = subtitle, TextWrapping = TextWrapping.Wrap, Style = SettingsUiHelpers.ResolveStyle("CaptionTextBlockStyle"), Foreground = SettingsUiHelpers.ResolveBrush("TextFillColorSecondaryBrush") });
        Grid.SetColumn(stack, 0);
        grid.Children.Add(stack);

        if (!string.IsNullOrEmpty(actionLabel) && onAction is not null)
        {
            var btn = new Button { Content = actionLabel, MinHeight = 44, IsEnabled = actionEnabled, VerticalAlignment = VerticalAlignment.Center };
            AutomationProperties.SetName(btn, $"{actionLabel}: {title}");
            if (!string.IsNullOrEmpty(helpText)) AutomationProperties.SetHelpText(btn, helpText);
            btn.Click += (_, _) => onAction();
            Grid.SetColumn(btn, 1);
            grid.Children.Add(btn);
        }
        return SettingsUiHelpers.MakeFlatRow(grid);
    }

    private void RebuildDefaultAppPicker(DaemonSettings proposed, bool canEdit)
    {
        DefaultAppComboBox.Items.Clear();
        DefaultAppComboBox.Items.Add(new ComboBoxItem { Tag = string.Empty, Content = LocalizedAppStrings.Render(_strings, "windows.settings.desktop.default-app-none"), MinHeight = 44 });
        // A blocked app cannot be the default, so it is not offered.
        var allows = (proposed.DesktopAlwaysAllow ?? [])
            .Where(a => !proposed.PermabannedDesktopIds.Any(b => DaemonSettingsParser.SameDesktopId(b, a.Id, DoctorFindingPlatform.Windows)))
            .ToList();
        var selectedIdx = 0;
        for (var i = 0; i < allows.Count; i++)
        {
            DefaultAppComboBox.Items.Add(new ComboBoxItem { Tag = allows[i].Id, Content = FormatAppLabel(allows[i].Id), MinHeight = 44 });
            if (!string.IsNullOrEmpty(proposed.DesktopApp) && DaemonSettingsParser.SameDesktopId(proposed.DesktopApp, allows[i].Id, DoctorFindingPlatform.Windows))
                selectedIdx = i + 1;
        }
        DefaultAppComboBox.SelectedIndex = selectedIdx;
        DefaultAppComboBox.IsEnabled = canEdit && allows.Count > 0;
    }

    private void RebuildAxTreeSwitches(DaemonSettings proposed, bool canEdit)
    {
        AxTreePanel.Children.Clear();
        var axList = proposed.AxTreeApps ?? [];
        var onText = LocalizedAppStrings.Render(_strings, "tray.a11y.toggle-on");
        var offText = LocalizedAppStrings.Render(_strings, "tray.a11y.toggle-off");
        var helpText = LocalizedAppStrings.Render(_strings, "windows.settings.desktop.ax-tree-desc");
        foreach (var entry in proposed.DesktopAlwaysAllow ?? [])
        {
            var label = FormatAppLabel(entry.Id);
            var id = entry.Id;
            var toggle = new ToggleSwitch
            {
                Header = label,
                IsOn = axList.Any(a => DaemonSettingsParser.SameDesktopId(a, id, DoctorFindingPlatform.Windows)),
                IsEnabled = canEdit,
                MinHeight = 44,
                OnContent = onText,
                OffContent = offText,
            };
            AutomationProperties.SetName(toggle, label);
            AutomationProperties.SetHelpText(toggle, helpText);
            toggle.Toggled += (_, _) => { if (!_suppressEvents) ToggleAxTreeApp(id, toggle.IsOn); };
            AxTreePanel.Children.Add(toggle);
        }
    }

    private static string FormatAppLabel(string rawId) =>
        OperatorPromptModel.SanitizeOneLine(OperatorPromptModel.FormatWindowsCanonicalIdentity(rawId) ?? rawId, OperatorPromptModel.AppNameMaxChars);

    private string FormatLastUsed(string rawId) =>
        _snapshot is not null && _snapshot.Usage.Apps.TryGetValue(rawId.ToLowerInvariant(), out var iso) && !string.IsNullOrWhiteSpace(iso)
            ? LocalizedAppStrings.Render(_strings, "settings.desktopApps.allow.lastUsed", new Dictionary<string, string>(StringComparer.Ordinal) { ["date"] = FormatLocalTimestamp(iso) })
            : LocalizedAppStrings.Render(_strings, "settings.desktopApps.allow.lastUsedNever");

    private static string FormatLocalTimestamp(string iso) =>
        DateTimeOffset.TryParse(iso, CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind, out var dto)
            ? dto.ToLocalTime().ToString("g", CultureInfo.CurrentCulture)
            : OperatorPromptModel.SanitizeOneLine(iso, 32);

    private static string ReadIntDisplay(DaemonSettings proposed, string id) =>
        proposed.Settings.TryGetValue(id, out var v) && v.Kind == SettingValueKind.Int
            ? v.IntValue.ToString(CultureInfo.InvariantCulture)
            : SettingsRegistry.BySettingId(id)?.DefaultValue.IntValue?.ToString(CultureInfo.InvariantCulture) ?? string.Empty;

    private async void OnAddAllowClick(object sender, RoutedEventArgs e)
    {
        try { await OpenPickerAsync(InstalledAppPickerMode.AddAlwaysAllow); }
        catch (Exception) { FeedbackRequested?.Invoke(SettingsLocalizationModel.FormatUserFacingError(_strings, "generic")); }
    }

    private async void OnAddBanClick(object sender, RoutedEventArgs e)
    {
        try { await OpenPickerAsync(InstalledAppPickerMode.AddPermaban); }
        catch (Exception) { FeedbackRequested?.Invoke(SettingsLocalizationModel.FormatUserFacingError(_strings, "generic")); }
    }

    private async System.Threading.Tasks.Task OpenPickerAsync(InstalledAppPickerMode mode)
    {
        if (_snapshot is null || _session is null || _snapshot.IsConfigReadOnly || _snapshot.IsFallbackRead || XamlRoot is null) return;
        var proposed = _session.BuildProposedSettings();
        var bans = DaemonEnvHandoffModel.UnionDesktopLists(proposed.PermabannedDesktopIds, _snapshot.InheritedEnvPermaban);
        var dialog = new InstalledAppPickerDialog(_bridge, mode, proposed.AllowedDesktopIds, bans) { XamlRoot = XamlRoot };
        if (await dialog.ShowAsync() != ContentDialogResult.Primary || dialog.SelectedApp is not { } picked) return;

        var nowIso = DesktopIdentity.FormatDesktopTimestamp(DateTimeOffset.UtcNow);
        if (mode == InstalledAppPickerMode.AddAlwaysAllow)
        {
            var next = (proposed.DesktopAlwaysAllow ?? []).ToList();
            if (!next.Any(a => DaemonSettingsParser.SameDesktopId(a.Id, picked.CanonicalIdentity, DoctorFindingPlatform.Windows)))
            {
                next.Add(new DesktopAlwaysAllowEntry(picked.CanonicalIdentity, nowIso, DesktopAllowVia.Settings, TeamId: null));
                _session.StageDesktopAlwaysAllow(next);
                EnsureValidDefaultApp(next, proposed.DesktopApp);
            }
        }
        else
        {
            var next = (proposed.DesktopPermaban ?? []).ToList();
            if (!next.Any(b => DaemonSettingsParser.SameDesktopId(b.Id, picked.CanonicalIdentity, DoctorFindingPlatform.Windows)))
            {
                next.Add(new DesktopPermabanEntry(picked.CanonicalIdentity, nowIso));
                _session.StageDesktopPermaban(next);
                // A blocked app cannot stay the default.
                if (!string.IsNullOrEmpty(proposed.DesktopApp))
                    EnsureValidDefaultApp(proposed.DesktopAlwaysAllow ?? [], proposed.DesktopApp);
            }
        }
        RefreshView();
        PendingStateChanged?.Invoke();
    }

    private void RemoveAlwaysAllowEntry(string id)
    {
        if (_session is null || _snapshot is null || _snapshot.IsConfigReadOnly || _snapshot.IsFallbackRead) return;
        var proposed = _session.BuildProposedSettings();
        var next = (proposed.DesktopAlwaysAllow ?? []).Where(a => !DaemonSettingsParser.SameDesktopId(a.Id, id, DoctorFindingPlatform.Windows)).ToList();
        _session.StageDesktopAlwaysAllow(next);
        var nextAx = (proposed.AxTreeApps ?? []).Where(a => !DaemonSettingsParser.SameDesktopId(a, id, DoctorFindingPlatform.Windows)).ToList();
        if (proposed.AxTreeApps is not null && nextAx.Count != proposed.AxTreeApps.Count) _session.StageDesktopAxTreeApps(nextAx);
        EnsureValidDefaultApp(next, proposed.DesktopApp);
        RefreshView();
        PendingStateChanged?.Invoke();
    }

    private void OnRevokeAllClick(object sender, RoutedEventArgs e)
    {
        if (_session is null || _snapshot is null || _snapshot.IsConfigReadOnly || _snapshot.IsFallbackRead) return;
        _session.StageDesktopAlwaysAllow([]);
        _session.StageDesktopDefaultApp(null);
        _session.StageDesktopAxTreeApps([]);
        RefreshView();
        PendingStateChanged?.Invoke();
    }

    private void RemovePermabanEntry(string id)
    {
        if (_session is null || _snapshot is null || _snapshot.IsConfigReadOnly || _snapshot.IsFallbackRead) return;
        var next = (_session.BuildProposedSettings().DesktopPermaban ?? []).Where(b => !DaemonSettingsParser.SameDesktopId(b.Id, id, DoctorFindingPlatform.Windows)).ToList();
        _session.StageDesktopPermaban(next);
        RefreshView();
        PendingStateChanged?.Invoke();
    }

    private void EnsureValidDefaultApp(IReadOnlyList<DesktopAlwaysAllowEntry> allows, string? current)
    {
        if (_session is null) return;
        _session.StageDesktopDefaultApp(SettingsWindowModel.ResolveDefaultDesktopApp(
            allows.Select(a => a.Id).ToList(),
            _session.BuildProposedSettings().PermabannedDesktopIds,
            current));
    }

    private void OnDefaultAppSelectionChanged(object sender, SelectionChangedEventArgs e)
    {
        if (_suppressEvents || _session is null || _snapshot is null || _snapshot.IsConfigReadOnly || _snapshot.IsFallbackRead) return;
        if (DefaultAppComboBox.SelectedItem is ComboBoxItem item)
        {
            var tag = item.Tag as string;
            _session.StageDesktopDefaultApp(string.IsNullOrEmpty(tag) ? null : tag);
            PendingStateChanged?.Invoke();
        }
    }

    private void ToggleAxTreeApp(string id, bool enabled)
    {
        if (_session is null || _snapshot is null || _snapshot.IsConfigReadOnly || _snapshot.IsFallbackRead) return;
        var list = (_session.BuildProposedSettings().AxTreeApps ?? []).ToList();
        if (enabled && !list.Any(a => DaemonSettingsParser.SameDesktopId(a, id, DoctorFindingPlatform.Windows))) list.Add(id);
        else if (!enabled) list = list.Where(a => !DaemonSettingsParser.SameDesktopId(a, id, DoctorFindingPlatform.Windows)).ToList();
        _session.StageDesktopAxTreeApps(list);
        PendingStateChanged?.Invoke();
    }

    private void OnQuitOnCloseToggled(object sender, RoutedEventArgs e)
    {
        if (_suppressEvents || _session is null || _snapshot is null || _snapshot.IsConfigReadOnly || _snapshot.IsFallbackRead) return;
        _session.StageSetting("desktop.quitOnClose", SettingValue.FromBool(QuitOnCloseToggle.IsOn));
        PendingStateChanged?.Invoke();
    }

    private void OnNumericSettingLostFocus(object sender, RoutedEventArgs e)
    {
        if (_suppressEvents || _session is null || _snapshot is null || _snapshot.IsConfigReadOnly || _snapshot.IsFallbackRead) return;
        if (sender is not TextBox box || !_numericBoxes.TryGetValue(box, out var settingId)) return;
        // TrackDraft keeps the text at focus in Tag and clears it after this handler. The box shows the
        // built-in default for an unset limit, so leaving it untouched must not save that default.
        if (!SettingsDraftModel.ShouldStageOnBlur(box.Text, box.Tag as string)) return;
        var raw = box.Text?.Trim() ?? string.Empty;
        if (string.IsNullOrEmpty(raw))
        {
            _session.StageResetSettingToDefault(settingId);
            RefreshView();
            PendingStateChanged?.Invoke();
            return;
        }
        if (!int.TryParse(raw, NumberStyles.None, CultureInfo.InvariantCulture, out var parsed))
        {
            // "invalid-non-negative-int" maps to windows.settings.err.invalid-number in SettingsLocalizationModel.
            FeedbackRequested?.Invoke(SettingsLocalizationModel.FormatUserFacingError(_strings, "invalid-non-negative-int"));
            RefreshView();
            return;
        }
        var stageRes = _session.StageSetting(settingId, SettingValue.FromInt(parsed));
        if (!stageRes.Accepted)
        {
            FeedbackRequested?.Invoke(SettingsLocalizationModel.FormatUserFacingError(_strings, stageRes.ErrorCode ?? "invalid-non-negative-int"));
            RefreshView();
            return;
        }
        PendingStateChanged?.Invoke();
    }

    private void OnOpenTpmResetClick(object sender, RoutedEventArgs e) => OpenTpmResetRequested?.Invoke();
}
