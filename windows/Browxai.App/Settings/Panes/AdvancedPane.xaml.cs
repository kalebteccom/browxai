#nullable enable

using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using Browxai.App.Host;
using Browxai.Core;
using Browxai.Platform.Windows;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Windows.Storage.Pickers;
using WinRT.Interop;

namespace Browxai.App.Settings.Panes;

/// <summary>
/// WinUI 3 Settings &gt; Advanced pane (RFC 0023 H4/H5/S6, RFC 0028 W3c1, S7, S8, S9, S16).
/// Renders redacted effective values from <c>daemon-effective.json</c> (<c>sealKeyStrength</c>,
/// <c>sealKeyAclPosture</c>), H4 override warnings + PowerShell unset hints, gated Adopt / Adopt all,
/// safe Import / Export (omitting secrets &amp; disabled under H5), and delete-both TPM recovery.
/// </summary>
public sealed partial class AdvancedPane : UserControl
{
    private readonly ISettingsHostBridge _bridge;
    private readonly AppStrings _strings;
    private SettingsHostSnapshot? _snapshot;
    private SettingsEditSession? _session;
    private AdvancedPaneSnapshot? _advSnapshot;
    private nint _parentHwnd;

    public event Action? PendingStateChanged;
    public event Action? OpenTpmResetRequested;
    public event Action? ApplyRequested;

    public AdvancedPane(ISettingsHostBridge bridge)
    {
        _bridge = bridge;
        _strings = bridge.Strings;
        InitializeComponent();
        ApplyLocalizedStaticLabels();
    }

    private void ApplyLocalizedStaticLabels()
    {
        PaneTitleText.Text = LocalizedAppStrings.Render(_strings, "windows.settings.pane.advanced");
        PaneIntroText.Text = LocalizedAppStrings.Render(_strings, "windows.settings.advanced.intro");
        TpmResetTitleText.Text = LocalizedAppStrings.Render(_strings, "windows.settings.tpm-reset.banner-title");
        TpmResetBodyText.Text = LocalizedAppStrings.Render(_strings, "windows.settings.tpm-reset.banner-body");
        var resetBtn = LocalizedAppStrings.Render(_strings, "windows.settings.tpm-reset.open-button");
        OpenTpmResetButton.Content = resetBtn;
        AutomationProperties.SetName(OpenTpmResetButton, resetBtn);

        MetaTitleText.Text = LocalizedAppStrings.Render(_strings, "windows.settings.advanced.meta-title");
        TransferTitleText.Text = LocalizedAppStrings.Render(_strings, "windows.settings.advanced.transfer-title");
        TransferDescText.Text = LocalizedAppStrings.Render(_strings, "windows.settings.advanced.transfer-desc");
        var exportText = LocalizedAppStrings.Render(_strings, "windows.settings.advanced.export-button");
        var importText = LocalizedAppStrings.Render(_strings, "windows.settings.advanced.import-button");
        ExportButton.Content = exportText;
        ImportButton.Content = importText;
        AutomationProperties.SetName(ExportButton, exportText);
        AutomationProperties.SetName(ImportButton, importText);

        TableTitleText.Text = LocalizedAppStrings.Render(_strings, "windows.settings.advanced.table-title");
        var adoptAllText = LocalizedAppStrings.Render(_strings, "windows.settings.advanced.adopt-all");
        AdoptAllButton.Content = adoptAllText;
        AutomationProperties.SetName(AdoptAllButton, adoptAllText);

        var filterPh = LocalizedAppStrings.Render(_strings, "windows.settings.advanced.filter-placeholder");
        FilterBox.PlaceholderText = filterPh;
        AutomationProperties.SetName(FilterBox, filterPh);
    }

    public void BindState(SettingsHostSnapshot snapshot, SettingsEditSession session, nint parentHwnd)
    {
        _snapshot = snapshot;
        _session = session;
        _parentHwnd = parentHwnd;
        _advSnapshot = SettingsWindowModel.BuildAdvancedSnapshot(snapshot.EffectiveRecord, snapshot.IsConfigReadOnly, snapshot.TpmResetObserved);
        RefreshView();
    }

    private void RefreshView()
    {
        if (_snapshot is null || _advSnapshot is null) return;
        var canEdit = _advSnapshot.CanMutateSettings;
        TpmResetCard.Visibility = _advSnapshot.ShowDeleteBothTpmReset ? Visibility.Visible : Visibility.Collapsed;
        OpenTpmResetButton.IsEnabled = canEdit;
        ExportButton.IsEnabled = canEdit;
        ImportButton.IsEnabled = canEdit;
        AdoptAllButton.IsEnabled = canEdit && _advSnapshot.Rows.Any(r => r.CanAdopt);

        if (_advSnapshot.SettingsFile is { } meta)
        {
            MetaSummaryText.Text = LocalizedAppStrings.Render(_strings, "windows.settings.advanced.meta-summary", new Dictionary<string, string>(StringComparer.Ordinal)
            {
                ["status"] = meta.HandoffStatus.RawValue(),
                ["version"] = meta.Version?.ToString() ?? "-",
                ["strength"] = meta.SealKeyStrength?.RawValue() ?? _snapshot.SealKeyStrength?.RawValue() ?? "unknown",
                ["acl"] = meta.SealKeyAclPosture ?? _snapshot.SealKeyAclPosture,
            });
            MetaPathText.Text = LocalizedAppStrings.Render(_strings, "windows.settings.advanced.meta-path", new Dictionary<string, string>(StringComparer.Ordinal) { ["path"] = meta.Path }, 140);
            MetaLastWriteText.Text = LocalizedAppStrings.Render(_strings, "windows.settings.advanced.meta-last-write", new Dictionary<string, string>(StringComparer.Ordinal)
            {
                ["timestamp"] = string.IsNullOrWhiteSpace(meta.LastWrite) ? LocalizedAppStrings.Render(_strings, "settings-write.sheet.empty-value") : meta.LastWrite!,
            });
            MetaPathText.Visibility = Visibility.Visible;
            MetaLastWriteText.Visibility = Visibility.Visible;
        }
        else
        {
            MetaSummaryText.Text = LocalizedAppStrings.Render(_strings, "windows.settings.advanced.meta-unavailable");
            MetaPathText.Visibility = Visibility.Collapsed;
            MetaLastWriteText.Visibility = Visibility.Collapsed;
        }
        RebuildEffectiveRows(FilterBox.Text);
    }

    private void RebuildEffectiveRows(string? rawFilter)
    {
        EffectiveRowsPanel.Children.Clear();
        if (_advSnapshot is null) return;
        var q = rawFilter?.Trim() ?? string.Empty;
        var rows = string.IsNullOrEmpty(q)
            ? _advSnapshot.Rows
            : _advSnapshot.Rows.Where(r => r.Id.Contains(q, StringComparison.OrdinalIgnoreCase)
                || r.Title.Contains(q, StringComparison.OrdinalIgnoreCase)
                || (r.EnvVar?.Contains(q, StringComparison.OrdinalIgnoreCase) == true)).ToList();

        var adoptLabel = LocalizedAppStrings.Render(_strings, "windows.settings.advanced.adopt");
        foreach (var row in rows) EffectiveRowsPanel.Children.Add(BuildEffectiveRowCard(row, adoptLabel));
    }

    private Border BuildEffectiveRowCard(AdvancedEffectiveRow row, string adoptLabel)
    {
        var grid = new Grid { ColumnSpacing = 10 };
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });

        var stack = new StackPanel { Spacing = 3 };
        stack.Children.Add(new TextBlock { Text = OperatorPromptModel.SanitizeOneLine(row.Title, 80), Style = SettingsUiHelpers.ResolveStyle("BodyStrongTextBlockStyle"), TextWrapping = TextWrapping.Wrap });
        var detail = LocalizedAppStrings.Render(_strings, "settings-write.source.label", new Dictionary<string, string>(StringComparer.Ordinal) { ["source"] = FormatSourceLabel(row.Source) })
            + $" | {FormatRowValue(row)}";
        stack.Children.Add(new TextBlock { Text = detail, Style = SettingsUiHelpers.ResolveStyle("CaptionTextBlockStyle"), Foreground = SettingsUiHelpers.ResolveBrush("TextFillColorSecondaryBrush"), TextWrapping = TextWrapping.Wrap });

        if (row.IsLaunchEnvOverride)
        {
            var tag = LocalizedAppStrings.Render(_strings, "windows.settings.advanced.override-tag");
            var hint = !string.IsNullOrEmpty(row.PowerShellUnsetHint)
                ? LocalizedAppStrings.Render(_strings, "windows.settings.advanced.ps-unset-hint", new Dictionary<string, string>(StringComparer.Ordinal) { ["command"] = row.PowerShellUnsetHint }, 120)
                : tag;
            stack.Children.Add(new TextBlock { Text = $"{tag} | {hint}", Style = SettingsUiHelpers.ResolveStyle("CaptionTextBlockStyle"), Foreground = SettingsUiHelpers.ResolveBrush("BrowxaiStatusWarningBrush"), TextWrapping = TextWrapping.Wrap });
        }

        Grid.SetColumn(stack, 0);
        grid.Children.Add(stack);

        if (row.CanAdopt)
        {
            var captured = row;
            var btn = new Button { Content = adoptLabel, MinHeight = 44, VerticalAlignment = VerticalAlignment.Center };
            AutomationProperties.SetName(btn, $"{adoptLabel}: {OperatorPromptModel.SanitizeOneLine(row.Title, 60)}");
            btn.Click += (_, _) => AdoptRows(new[] { captured });
            Grid.SetColumn(btn, 1);
            grid.Children.Add(btn);
        }
        return SettingsUiHelpers.MakeFlatCard(grid);
    }

    private string FormatSourceLabel(EffectiveSettingSource source) => source switch
    {
        EffectiveSettingSource.File => LocalizedAppStrings.Render(_strings, "settings-write.source.file"),
        EffectiveSettingSource.LaunchEnvironment => LocalizedAppStrings.Render(_strings, "settings-write.source.env"),
        EffectiveSettingSource.Default => LocalizedAppStrings.Render(_strings, "settings-write.source.default"),
        _ => OperatorPromptModel.SanitizeOneLine(source.RawValue(), 32),
    };

    private string FormatRowValue(AdvancedEffectiveRow row)
    {
        if (row.Redacted)
            return string.Equals(row.DisplayValue, "set", StringComparison.OrdinalIgnoreCase)
                ? LocalizedAppStrings.Render(_strings, "windows.settings.advanced.value-set")
                : LocalizedAppStrings.Render(_strings, "windows.settings.advanced.value-not-set");
        return string.Equals(row.DisplayValue, "default", StringComparison.OrdinalIgnoreCase)
            ? LocalizedAppStrings.Render(_strings, "settings-write.source.default")
            : OperatorPromptModel.SanitizeOneLine(row.DisplayValue, 120);
    }

    private void OnFilterChanged(object sender, TextChangedEventArgs e) => RebuildEffectiveRows(FilterBox.Text);

    private void OnAdoptAllClick(object sender, RoutedEventArgs e)
    {
        var adoptable = _advSnapshot?.Rows.Where(r => r.CanAdopt).ToList() ?? [];
        if (adoptable.Count == 0) { FeedbackText.Text = LocalizedAppStrings.Render(_strings, "windows.settings.advanced.adopt-none"); return; }
        AdoptRows(adoptable);
    }

    private void AdoptRows(IReadOnlyList<AdvancedEffectiveRow> rows)
    {
        if (_snapshot is null || _session is null || _snapshot.IsConfigReadOnly)
        {
            FeedbackText.Text = LocalizedAppStrings.Render(_strings, "settings-write.readonly.refused");
            return;
        }
        var staged = 0;
        foreach (var row in rows)
        {
            var spec = SettingsRegistry.BySettingId(row.Id);
            if (spec is null || row.Redacted) continue;
            var parsed = SettingsWindowModel.TryParseAdoptSettingValue(spec, row.DisplayValue, _snapshot.IsConfigReadOnly);
            if (parsed.IsValid && parsed.Value is not null && _session.StageSetting(spec.Id, parsed.Value).Accepted) staged++;
        }
        FeedbackText.Text = staged == 0
            ? LocalizedAppStrings.Render(_strings, "windows.settings.advanced.adopt-none")
            : LocalizedAppStrings.Render(_strings, staged == 1 ? "windows.settings.advanced.adopt-staged.one" : "windows.settings.advanced.adopt-staged.other",
                new Dictionary<string, string>(StringComparer.Ordinal) { ["count"] = staged.ToString() });
        if (staged > 0) PendingStateChanged?.Invoke();
    }

    private async void OnExportClick(object sender, RoutedEventArgs e)
    {
        if (_snapshot is null || _session is null || _snapshot.IsConfigReadOnly)
        {
            FeedbackText.Text = LocalizedAppStrings.Render(_strings, "settings-write.readonly.refused");
            return;
        }
        var exportRes = SettingsWindowModel.ExportSettings(_session.SeededBaseline, _snapshot.IsConfigReadOnly);
        var encoded = exportRes.IsSuccess && exportRes.Exported is not null
            ? DaemonSettingsWriteModel.EncodeDaemonSettingsV2Only(exportRes.Exported, DoctorFindingPlatform.Windows, _bridge.SelfIdentity)
            : null;
        if (encoded is null || !encoded.IsSuccess || encoded.Bytes is null)
        {
            FeedbackText.Text = HostStringRenderer.FormatInvalidSettingsProposal(_strings, exportRes.ErrorCode ?? encoded?.Error?.Code ?? "export-failed");
            return;
        }

        var picker = new FileSavePicker { SuggestedFileName = "browxai-settings-export" };
        picker.FileTypeChoices.Add("JSON", [".json"]);
        if (_parentHwnd != 0) InitializeWithWindow.Initialize(picker, _parentHwnd);
        var file = await picker.PickSaveFileAsync();
        if (file is null) return;

        try
        {
            await File.WriteAllBytesAsync(file.Path, encoded.Bytes);
            FeedbackText.Text = LocalizedAppStrings.Render(_strings, "windows.settings.advanced.export-ok", new Dictionary<string, string>(StringComparer.Ordinal)
            {
                ["file"] = Path.GetFileName(file.Path),
                ["count"] = exportRes.OmittedSettingIds.Count.ToString(),
            });
        }
        catch { FeedbackText.Text = HostStringRenderer.FormatInvalidSettingsProposal(_strings, "export-write-failed"); }
    }

    private async void OnImportClick(object sender, RoutedEventArgs e)
    {
        if (_snapshot is null || _session is null || _snapshot.IsConfigReadOnly)
        {
            FeedbackText.Text = LocalizedAppStrings.Render(_strings, "settings-write.readonly.refused");
            return;
        }
        var picker = new FileOpenPicker();
        picker.FileTypeFilter.Add(".json");
        if (_parentHwnd != 0) InitializeWithWindow.Initialize(picker, _parentHwnd);
        var file = await picker.PickSingleFileAsync();
        if (file is null) return;

        var read = WindowsPrivateSettingsFileStore.Default.ReadBounded(file.Path, DaemonSettingsWriter.MaxSettingsFileBytes);
        if (!read.Ok || !read.Exists || read.Bytes is null) { ShowImportFailed(read.ErrorCode ?? "file-read-failed"); return; }

        var parsed = DaemonSettingsParser.Parse(read.Bytes, DoctorFindingPlatform.Windows, _bridge.SelfIdentity);
        if (!parsed.IsSuccess || parsed.Settings is null) { ShowImportFailed(parsed.Error?.Code ?? "invalid-file"); return; }

        var validation = SettingsWindowModel.ValidateImportSettings(parsed.Settings, _snapshot.IsConfigReadOnly);
        if (!validation.Accepted) { ShowImportFailed(validation.ErrorCode ?? "invalid-import"); return; }

        _session.Discard();
        if (parsed.Settings.Capabilities is not null) _session.StageCapabilities(parsed.Settings.Capabilities);
        if (parsed.Settings.DesktopAlwaysAllow is not null) _session.StageDesktopAlwaysAllow(parsed.Settings.DesktopAlwaysAllow);
        if (parsed.Settings.DesktopPermaban is not null) _session.StageDesktopPermaban(parsed.Settings.DesktopPermaban);
        if (parsed.Settings.DesktopApp is not null) _session.StageDesktopDefaultApp(parsed.Settings.DesktopApp);
        if (parsed.Settings.AxTreeApps is not null) _session.StageDesktopAxTreeApps(parsed.Settings.AxTreeApps);
        foreach (var (id, value) in parsed.Settings.Settings)
        {
            var stage = _session.StageSetting(id, value);
            if (!stage.Accepted) { _session.Discard(); ShowImportFailed(stage.ErrorCode ?? "invalid-setting-value"); return; }
        }

        FeedbackText.Text = LocalizedAppStrings.Render(_strings, "windows.settings.advanced.import-staged", new Dictionary<string, string>(StringComparer.Ordinal) { ["file"] = Path.GetFileName(file.Path) });
        PendingStateChanged?.Invoke();
        if (_session.HasPendingChanges) ApplyRequested?.Invoke();
    }

    private void ShowImportFailed(string code) =>
        FeedbackText.Text = LocalizedAppStrings.Render(_strings, "windows.settings.advanced.import-failed", new Dictionary<string, string>(StringComparer.Ordinal) { ["code"] = code });

    private void OnOpenTpmResetClick(object sender, RoutedEventArgs e) => OpenTpmResetRequested?.Invoke();
}
