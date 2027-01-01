#nullable enable

using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading;
using Browxai.App.Host;
using Browxai.Core;
using Browxai.Platform.Windows;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;

namespace Browxai.App.Settings;

public enum InstalledAppPickerMode { AddAlwaysAllow, AddPermaban }

/// <summary>
/// Read-only installed Windows app picker dialog wired to <see cref="WindowsInstalledAppsEnumerator"/>
/// (RFC 0028 W3 §2.8, S2, S13). Zero free-text identity entry; sanitized display names, canonical
/// basename/PFN + Authenticode signer badges, and conflict badges.
/// </summary>
public sealed partial class InstalledAppPickerDialog : ContentDialog
{
    private readonly ISettingsHostBridge _bridge;
    private readonly AppStrings _strings;
    private readonly InstalledAppPickerMode _mode;
    private readonly IReadOnlyList<string> _existingAllows;
    private readonly IReadOnlyList<string> _existingBans;
    private CancellationTokenSource? _loadCts;
    private IReadOnlyList<InstalledWindowsAppCandidate> _allCandidates = [];
    private bool _loaded;

    public InstalledWindowsAppCandidate? SelectedApp { get; private set; }

    public InstalledAppPickerDialog(
        ISettingsHostBridge bridge,
        InstalledAppPickerMode mode,
        IReadOnlyList<string> existingAllows,
        IReadOnlyList<string> existingBans)
    {
        _bridge = bridge;
        _strings = bridge.Strings;
        _mode = mode;
        _existingAllows = existingAllows;
        _existingBans = existingBans;

        InitializeComponent();
        var title = LocalizedAppStrings.Render(
            _strings,
            _mode == InstalledAppPickerMode.AddAlwaysAllow
                ? "windows.settings.picker.title-allow"
                : "windows.settings.picker.title-ban");
        Title = title;
        PrimaryButtonText = LocalizedAppStrings.Render(
            _strings,
            _mode == InstalledAppPickerMode.AddAlwaysAllow
                ? "settings.desktopApps.allow.add.confirm"
                : "settings.desktopApps.ban.add.confirm");
        CloseButtonText = LocalizedAppStrings.Render(_strings, "settings-write.sheet.cancel");
        AutomationProperties.SetName(this, title);

        var placeholder = LocalizedAppStrings.Render(_strings, "windows.settings.picker.search-placeholder");
        FilterBox.PlaceholderText = placeholder;
        AutomationProperties.SetName(FilterBox, placeholder);
        AutomationProperties.SetName(AppsListView, title);
        AutomationProperties.SetName(HighReachWarningBar, LocalizedAppStrings.Render(_strings, "windows.settings.picker.badge-high-reach"));
        EmptyText.Text = LocalizedAppStrings.Render(_strings, "settings.desktopApps.pickerEmpty");

        Opened += OnDialogOpened;
        Closed += (_, _) => CancelActiveLoad();
    }

    private void CancelActiveLoad()
    {
        var cts = Interlocked.Exchange(ref _loadCts, null);
        if (cts is null)
        {
            return;
        }
        try
        {
            cts.Cancel();
        }
        catch (ObjectDisposedException)
        {
            // Already disposed by the owning OnDialogOpened finally block.
        }
    }

    private async void OnDialogOpened(ContentDialog sender, ContentDialogOpenedEventArgs args)
    {
        CancelActiveLoad();
        var cts = new CancellationTokenSource();
        var token = cts.Token;
        var prior = Interlocked.Exchange(ref _loadCts, cts);
        if (prior is not null)
        {
            try
            {
                prior.Cancel();
            }
            catch (ObjectDisposedException)
            {
                // Already disposed by its owning OnDialogOpened finally block.
            }
        }
        try
        {
            StatusText.Text = LocalizedAppStrings.Render(_strings, "windows.settings.picker.loading");
            EmptyText.Visibility = Visibility.Collapsed;
            HighReachWarningBar.IsOpen = false;
            HighReachWarningBar.Visibility = Visibility.Collapsed;
            IsPrimaryButtonEnabled = false;

            var result = await _bridge.EnumerateInstalledAppsAsync(_existingAllows, _existingBans, token);
            if (token.IsCancellationRequested)
            {
                return;
            }
            _allCandidates = result.Apps;
            _loaded = true;
            StatusText.Text = result.Truncated
                ? LocalizedAppStrings.Render(
                    _strings,
                    "windows.settings.picker.truncated",
                    new Dictionary<string, string>(StringComparer.Ordinal) { ["count"] = result.Apps.Count.ToString() })
                : string.Empty;
            ApplyFilter(FilterBox.Text);
        }
        catch (OperationCanceledException) { }
        catch (Exception)
        {
            if (token.IsCancellationRequested)
            {
                return;
            }
            _allCandidates = [];
            AppsListView.Items.Clear();
            EmptyText.Visibility = Visibility.Collapsed;
            StatusText.Text = LocalizedAppStrings.Render(_strings, "windows.settings.picker.load-error");
        }
        finally
        {
            Interlocked.CompareExchange(ref _loadCts, null, cts);
            cts.Dispose();
        }
    }

    private void OnFilterTextChanged(object sender, TextChangedEventArgs e) => ApplyFilter(FilterBox.Text);

    private void ApplyFilter(string? rawQuery)
    {
        var q = rawQuery?.Trim() ?? string.Empty;
        var filtered = string.IsNullOrEmpty(q)
            ? _allCandidates
            : _allCandidates.Where(a =>
                a.DisplayName.Contains(q, StringComparison.OrdinalIgnoreCase)
                || a.Subtitle.Contains(q, StringComparison.OrdinalIgnoreCase)
                || (a.Publisher?.Contains(q, StringComparison.OrdinalIgnoreCase) == true)).ToList();

        AppsListView.Items.Clear();
        SelectedApp = null;
        IsPrimaryButtonEnabled = false;
        HighReachWarningBar.IsOpen = false;
        HighReachWarningBar.Visibility = Visibility.Collapsed;
        foreach (var candidate in filtered) AppsListView.Items.Add(BuildCandidateItem(candidate));
        if (_loaded && filtered.Count == 0)
        {
            EmptyText.Text = LocalizedAppStrings.Render(
                _strings,
                _allCandidates.Count == 0
                    ? "settings.desktopApps.pickerEmpty"
                    : "settings.desktopApps.searchNoMatches");
            EmptyText.Visibility = Visibility.Visible;
        }
        else
        {
            EmptyText.Visibility = Visibility.Collapsed;
        }
    }

    private ListViewItem BuildCandidateItem(InstalledWindowsAppCandidate candidate)
    {
        var safeName = OperatorPromptModel.SanitizeOneLine(candidate.DisplayName, OperatorPromptModel.AppNameMaxChars);
        var safeSubtitle = OperatorPromptModel.SanitizeOneLine(candidate.Subtitle, OperatorPromptModel.AppNameMaxChars);
        var signerLine = OperatorPromptModel.FormatSignerLine(candidate.Signer, DoctorFindingPlatform.Windows, _strings);

        var metaParts = new List<string> { safeSubtitle };
        if (!string.IsNullOrEmpty(signerLine)) metaParts.Add(OperatorPromptModel.SanitizeOneLine(signerLine, 80));
        if (!string.IsNullOrEmpty(candidate.HighReachCategory))
            metaParts.Add(LocalizedAppStrings.Render(_strings, "windows.settings.picker.badge-high-reach"));
        var conflictBadge = candidate.Conflict switch
        {
            InstalledAppConflictKind.BuiltInPermabanned => LocalizedAppStrings.Render(_strings, "settings.desktopApps.allow.conflictTag"),
            InstalledAppConflictKind.Permabanned => LocalizedAppStrings.Render(_strings, "windows.settings.picker.badge-banned"),
            InstalledAppConflictKind.AlreadyAlwaysAllowed => LocalizedAppStrings.Render(_strings, "windows.settings.picker.badge-allowed"),
            _ => null,
        };
        if (!string.IsNullOrEmpty(conflictBadge)) metaParts.Add(conflictBadge);

        var stack = new StackPanel { Spacing = 2, Padding = new Thickness(0, 6, 0, 6) };
        stack.Children.Add(new TextBlock { Text = safeName, TextWrapping = TextWrapping.Wrap, Style = SettingsUiHelpers.ResolveStyle("BodyStrongTextBlockStyle") });
        stack.Children.Add(new TextBlock
        {
            Text = string.Join(", ", metaParts),
            TextWrapping = TextWrapping.Wrap,
            Style = SettingsUiHelpers.ResolveStyle("CaptionTextBlockStyle"),
            Foreground = SettingsUiHelpers.ResolveBrush("TextFillColorSecondaryBrush"),
        });

        var item = new ListViewItem { Tag = candidate, IsEnabled = IsSelectable(candidate), MinHeight = 44, Content = stack };
        var a11yName = string.Join(", ", new[] { safeName }.Concat(metaParts.Where(p => !string.IsNullOrEmpty(p))));
        AutomationProperties.SetName(item, a11yName);
        if (!string.IsNullOrEmpty(conflictBadge)) AutomationProperties.SetHelpText(item, conflictBadge);
        return item;
    }

    private bool IsSelectable(InstalledWindowsAppCandidate c) => _mode switch
    {
        InstalledAppPickerMode.AddAlwaysAllow => c.Conflict == InstalledAppConflictKind.None,
        InstalledAppPickerMode.AddPermaban => c.Conflict is InstalledAppConflictKind.None or InstalledAppConflictKind.AlreadyAlwaysAllowed,
        _ => false,
    };

    private void OnSelectionChanged(object sender, SelectionChangedEventArgs e)
    {
        var picked = AppsListView.SelectedItem is ListViewItem { Tag: InstalledWindowsAppCandidate c } && IsSelectable(c) ? c : null;
        SelectedApp = picked;
        IsPrimaryButtonEnabled = picked is not null;

        if (_mode == InstalledAppPickerMode.AddAlwaysAllow
            && picked is not null
            && !string.IsNullOrEmpty(picked.HighReachCategory))
        {
            var warning = SettingsLocalizationModel.FormatHighReachPickerWarning(_strings, picked.DisplayName, picked.HighReachCategory);
            var barTitle = LocalizedAppStrings.Render(_strings, "windows.settings.picker.badge-high-reach");
            HighReachWarningBar.Title = barTitle;
            HighReachWarningBar.Message = warning;
            AutomationProperties.SetName(HighReachWarningBar, $"{barTitle}: {warning}");
            HighReachWarningBar.IsOpen = true;
            HighReachWarningBar.Visibility = Visibility.Visible;
        }
        else
        {
            HighReachWarningBar.IsOpen = false;
            HighReachWarningBar.Visibility = Visibility.Collapsed;
        }
    }
}
