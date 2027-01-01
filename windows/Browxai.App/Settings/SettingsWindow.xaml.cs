#nullable enable

using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using Browxai.App.Host;
using Browxai.App.Settings.Panes;
using Browxai.Core;
using Microsoft.UI.Windowing;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Windows.Graphics;
using WinRT.Interop;

namespace Browxai.App.Settings;

/// <summary>
/// Single-instance WinUI 3 Companion Settings window (RFC 0023 / RFC 0025 / RFC 0028 W3c1 + W3c2).
/// Flat solid <c>SolidBackgroundFillColorSecondaryBrush</c> shell (zero backdrop blur, zero embedded browser),
/// all 16 live <see cref="SettingsWindowModel.Panes"/>, sidebar search, H5 <c>BROWX_CONFIG_READONLY</c> banner,
/// batched Apply/Discard via <see cref="SettingsEditSession"/>, in-memory EN/ES switching, and real Win32
/// <see cref="WindowHandle"/>.
/// </summary>
public sealed partial class SettingsWindow : Window
{
    private sealed record SearchSuggestionEntry(SettingsSearchHit Hit, string DisplayText)
    {
        public override string ToString() => DisplayText;
    }

    private static readonly IReadOnlyDictionary<SettingsWindowPane, string> PaneTitleKeys = new Dictionary<SettingsWindowPane, string>
    {
        [SettingsWindowPane.Overview] = "windows.settings.pane.overview",
        [SettingsWindowPane.Health] = "windows.settings.pane.health",
        [SettingsWindowPane.Capabilities] = "windows.settings.pane.capabilities",
        [SettingsWindowPane.DesktopApps] = "windows.settings.pane.desktop-apps",
        [SettingsWindowPane.Approvals] = "approvals.pane.title",
        [SettingsWindowPane.Sites] = "sites.pane.title",
        [SettingsWindowPane.Browser] = "windows.settings.pane.browser",
        [SettingsWindowPane.Attach] = "windows.settings.pane.attach",
        [SettingsWindowPane.Phones] = "windows.settings.pane.phones",
        [SettingsWindowPane.Credentials] = "windows.settings.pane.credentials",
        [SettingsWindowPane.Storage] = "windows.settings.pane.storage",
        [SettingsWindowPane.Diagnostics] = "windows.settings.pane.diagnostics",
        [SettingsWindowPane.Tools] = "windows.settings.pane.tools",
        [SettingsWindowPane.McpClients] = "windows.settings.pane.mcp-clients",
        [SettingsWindowPane.GeneralSettings] = "windows.settings.pane.general",
        [SettingsWindowPane.Advanced] = "windows.settings.pane.advanced",
    };

    private readonly ISettingsHostBridge _bridge;
    private readonly Dictionary<SettingsWindowPane, NavigationViewItem> _navItems = new();
    private readonly Dictionary<SettingsWindowPane, UserControl> _paneControls = new();

    private AppStrings _strings;
    private OverviewPane _overviewPane = null!;
    private HealthPane _healthPane = null!;
    private CapabilitiesPane _capabilitiesPane = null!;
    private DesktopAppsPane _desktopAppsPane = null!;
    private ApprovalsPane _approvalsPane = null!;
    private SitesPane _sitesPane = null!;
    private BrowserPane _browserPane = null!;
    private AttachPane _attachPane = null!;
    private PhonesPane _phonesPane = null!;
    private CredentialsPane _credentialsPane = null!;
    private StoragePane _storagePane = null!;
    private DiagnosticsPane _diagnosticsPane = null!;
    private ToolsPane _toolsPane = null!;
    private McpClientsPane _mcpClientsPane = null!;
    private GeneralSettingsPane _generalSettingsPane = null!;
    private AdvancedPane _advancedPane = null!;

    private SettingsHostSnapshot? _snapshot;
    private SettingsEditSession? _session;
    private SettingsWindowPane _currentPane;
    private bool _dialogOpen;
    private bool _allowCloseNow;
    private int _busyPaneCount;

    private bool IsAnyPaneBusy => _busyPaneCount > 0;

    public nint WindowHandle => WindowNative.GetWindowHandle(this);

    public SettingsWindow(ISettingsHostBridge bridge, SettingsWindowPane initialPane = SettingsWindowPane.DesktopApps)
    {
        _bridge = bridge;
        _strings = bridge.Strings;
        _currentPane = initialPane;
        InitializeComponent();

        _bridge.LanguageChanged += OnBridgeLanguageChanged;
        Closed += (_, _) => _bridge.LanguageChanged -= OnBridgeLanguageChanged;

        BuildAllPanes();
        ConfigureWindow();
        AppWindow.Closing += OnAppWindowClosing;
        BindLocalizedChrome();
        BuildNavigationItems();
        SelectPane(_currentPane);
        ObserveUiTask(ReloadSnapshotAsync());
    }

    private void BuildAllPanes()
    {
        PaneHostGrid.Children.Clear();
        _paneControls.Clear();

        _overviewPane = new OverviewPane(_bridge);
        _overviewPane.NavigateRequested += SelectPane;

        _healthPane = new HealthPane(_bridge);
        _healthPane.NavigateRequested += SelectPane;
        _healthPane.ReloadRequested += () => ObserveUiTask(RefreshNonEditSnapshotAsync());
        _healthPane.BusyChanged += OnPaneBusyChanged;

        // Panes that write outside the edit session patch the shared snapshot, so a later rebind
        // (Discard, language switch, another pane) does not restore the pre-write state.
        void PatchSnapshot(Func<SettingsHostSnapshot, SettingsHostSnapshot> patch)
        {
            if (_snapshot is not null) _snapshot = patch(_snapshot);
        }

        _capabilitiesPane = new CapabilitiesPane(_bridge);
        _capabilitiesPane.PendingStateChanged += UpdatePendingBar;
        _capabilitiesPane.ReloadRequested += () => ObserveUiTask(RefreshNonEditSnapshotAsync());
        _capabilitiesPane.BusyChanged += OnPaneBusyChanged;

        _desktopAppsPane = new DesktopAppsPane(_bridge);
        _desktopAppsPane.PendingStateChanged += UpdatePendingBar;
        _desktopAppsPane.OpenTpmResetRequested += () => ObserveUiTask(OpenTpmResetDialogAsync());
        _desktopAppsPane.FeedbackRequested += msg => StatusBannerText.Text = OperatorPromptModel.SanitizeOneLine(msg, 180);

        _approvalsPane = new ApprovalsPane(_bridge);
        _approvalsPane.PendingStateChanged += UpdatePendingBar;

        _sitesPane = new SitesPane(_bridge);
        _sitesPane.PendingStateChanged += UpdatePendingBar;

        _browserPane = new BrowserPane(_bridge);
        _browserPane.PendingStateChanged += UpdatePendingBar;
        _browserPane.ReloadRequested += () => ObserveUiTask(RefreshNonEditSnapshotAsync());
        _browserPane.BusyChanged += OnPaneBusyChanged;

        _attachPane = new AttachPane(_bridge);
        _attachPane.PendingStateChanged += UpdatePendingBar;

        _phonesPane = new PhonesPane(_bridge);
        _phonesPane.PendingStateChanged += UpdatePendingBar;

        _credentialsPane = new CredentialsPane(_bridge);
        _credentialsPane.PendingStateChanged += UpdatePendingBar;

        _storagePane = new StoragePane(_bridge);
        _storagePane.PendingStateChanged += UpdatePendingBar;

        _diagnosticsPane = new DiagnosticsPane(_bridge);
        _diagnosticsPane.PendingStateChanged += UpdatePendingBar;

        _toolsPane = new ToolsPane(_bridge);
        _toolsPane.PendingStateChanged += UpdatePendingBar;

        _mcpClientsPane = new McpClientsPane(_bridge);
        _mcpClientsPane.BusyChanged += OnPaneBusyChanged;
        _mcpClientsPane.SnapshotChanged += PatchSnapshot;

        _generalSettingsPane = new GeneralSettingsPane(_bridge);
        _generalSettingsPane.BusyChanged += OnPaneBusyChanged;
        _generalSettingsPane.SnapshotChanged += PatchSnapshot;
        _generalSettingsPane.SetLanguageSwitchEnabled(!IsAnyPaneBusy);

        _advancedPane = new AdvancedPane(_bridge);
        // Import and Adopt stage values owned by other panes, so every pane rebinds from the session.
        _advancedPane.PendingStateChanged += () =>
        {
            BindActivePanes();
            UpdatePendingBar();
        };
        _advancedPane.OpenTpmResetRequested += () => ObserveUiTask(OpenTpmResetDialogAsync());
        _advancedPane.ApplyRequested += () => ObserveUiTask(OpenApplyDialogAsync());
        _advancedPane.ConfirmDiscardBeforeImportAsync = ConfirmDiscardUnsavedChangesAsync;

        RegisterPane(SettingsWindowPane.Overview, _overviewPane);
        RegisterPane(SettingsWindowPane.Health, _healthPane);
        RegisterPane(SettingsWindowPane.Capabilities, _capabilitiesPane);
        RegisterPane(SettingsWindowPane.DesktopApps, _desktopAppsPane);
        RegisterPane(SettingsWindowPane.Approvals, _approvalsPane);
        RegisterPane(SettingsWindowPane.Sites, _sitesPane);
        RegisterPane(SettingsWindowPane.Browser, _browserPane);
        RegisterPane(SettingsWindowPane.Attach, _attachPane);
        RegisterPane(SettingsWindowPane.Phones, _phonesPane);
        RegisterPane(SettingsWindowPane.Credentials, _credentialsPane);
        RegisterPane(SettingsWindowPane.Storage, _storagePane);
        RegisterPane(SettingsWindowPane.Diagnostics, _diagnosticsPane);
        RegisterPane(SettingsWindowPane.Tools, _toolsPane);
        RegisterPane(SettingsWindowPane.McpClients, _mcpClientsPane);
        RegisterPane(SettingsWindowPane.GeneralSettings, _generalSettingsPane);
        RegisterPane(SettingsWindowPane.Advanced, _advancedPane);
    }

    private void RegisterPane(SettingsWindowPane pane, UserControl control)
    {
        _paneControls[pane] = control;
        PaneHostGrid.Children.Add(control);
    }

    private void OnPaneBusyChanged(bool isBusy)
    {
        _busyPaneCount = Math.Max(0, _busyPaneCount + (isBusy ? 1 : -1));
        _generalSettingsPane?.SetLanguageSwitchEnabled(!IsAnyPaneBusy);
    }

    private void OnBridgeLanguageChanged()
    {
        if (IsAnyPaneBusy) return;
        _strings = _bridge.Strings;
        BindLocalizedChrome();
        BuildNavigationItems();
        BuildAllPanes();
        if (_snapshot is not null)
        {
            UpdateReadOnlyBanner(_snapshot.IsConfigReadOnly);
            UpdateFallbackBanner(_snapshot.IsFallbackRead);
        }
        BindActivePanes();
        UpdatePendingBar();
        SelectPane(_currentPane);
    }

    public void SelectPane(SettingsWindowPane pane)
    {
        _currentPane = pane;
        if (_navItems.TryGetValue(pane, out var item)) NavView.SelectedItem = item;
        ShowActivePane(pane);
    }

    public Task ReloadSnapshotIfCleanAsync() =>
        _session is { HasPendingChanges: true } ? Task.CompletedTask : RefreshNonEditSnapshotAsync();

    public async Task RefreshNonEditSnapshotAsync()
    {
        try
        {
            var fresh = await _bridge.LoadSnapshotAsync();
            if (_snapshot is not null && SettingsWindowModel.ShouldPreservePendingSessionOnPaneRefresh(_session))
            {
                _snapshot = fresh with
                {
                    FileSettings = _snapshot.FileSettings,
                    ExpectedBeforeBytes = _snapshot.ExpectedBeforeBytes,
                };
            }
            else
            {
                _snapshot = fresh;
                _session = new SettingsEditSession(
                    fresh.FileSettings,
                    fresh.SealVerification,
                    fresh.IsConfigReadOnly || fresh.IsFallbackRead);
            }

            UpdateReadOnlyBanner(_snapshot.IsConfigReadOnly);
            UpdateFallbackBanner(_snapshot.IsFallbackRead);
            if (!string.IsNullOrWhiteSpace(_snapshot.ReadErrorCode))
                StatusBannerText.Text = SettingsLocalizationModel.FormatUserFacingError(_strings, _snapshot.ReadErrorCode);
            BindActivePanes();
            UpdatePendingBar();
        }
        catch (Exception)
        {
            UpdateFallbackBanner(isFallback: true);
            StatusBannerText.Text = LocalizedAppStrings.Render(_strings, "settings-write.file-unusable");
            _healthPane.CompleteRefresh();
        }
    }

    public async Task ReloadSnapshotAsync()
    {
        try
        {
            var snap = await _bridge.LoadSnapshotAsync();
            _snapshot = snap;
            _session = new SettingsEditSession(
                snap.FileSettings,
                snap.SealVerification,
                snap.IsConfigReadOnly || snap.IsFallbackRead);
            UpdateReadOnlyBanner(snap.IsConfigReadOnly);
            UpdateFallbackBanner(snap.IsFallbackRead);
            if (!string.IsNullOrWhiteSpace(snap.ReadErrorCode))
                StatusBannerText.Text = SettingsLocalizationModel.FormatUserFacingError(_strings, snap.ReadErrorCode);
            BindActivePanes();
            UpdatePendingBar();
        }
        catch (Exception)
        {
            UpdateFallbackBanner(isFallback: true);
            StatusBannerText.Text = LocalizedAppStrings.Render(_strings, "settings-write.file-unusable");
        }
    }

    private void ConfigureWindow()
    {
        if (AppWindow.Presenter is OverlappedPresenter p)
        {
            p.IsResizable = true;
            p.IsMaximizable = true;
            p.IsMinimizable = true;
            p.IsAlwaysOnTop = false;
        }
        var work = DisplayArea.GetFromWindowId(AppWindow.Id, DisplayAreaFallback.Primary).WorkArea;
        var width = Math.Clamp(1040, 720, Math.Max(720, work.Width - 48));
        var height = Math.Clamp(740, 540, Math.Max(540, work.Height - 48));
        AppWindow.MoveAndResize(new RectInt32(work.X + Math.Max(0, (work.Width - width) / 2), work.Y + Math.Max(0, (work.Height - height) / 2), width, height));
    }

    private void BindLocalizedChrome()
    {
        var windowTitle = LocalizedAppStrings.Render(_strings, "windows.settings.window-title");
        Title = windowTitle;
        AutomationProperties.SetName(NavView, windowTitle);

        var searchPh = LocalizedAppStrings.Render(_strings, "windows.settings.search.placeholder");
        SidebarSearchBox.PlaceholderText = searchPh;
        AutomationProperties.SetName(SidebarSearchBox, searchPh);

        var reloadText = LocalizedAppStrings.Render(_strings, "settings-write.reload");
        var discardText = LocalizedAppStrings.Render(_strings, "windows.settings.button.discard");
        var applyText = LocalizedAppStrings.Render(_strings, "windows.settings.button.apply");
        ReloadButton.Content = reloadText;
        DiscardButton.Content = discardText;
        ApplyButton.Content = applyText;
        AutomationProperties.SetName(ReloadButton, reloadText);
        AutomationProperties.SetName(DiscardButton, discardText);
        AutomationProperties.SetName(ApplyButton, applyText);

        UpdateReadOnlyBanner(_bridge.IsConfigReadOnly);
    }

    private void UpdateReadOnlyBanner(bool isReadOnly)
    {
        var roTitle = LocalizedAppStrings.Render(_strings, "windows.settings.readonly.title");
        var roMsg = LocalizedAppStrings.Render(_strings, "windows.settings.readonly.banner",
            new Dictionary<string, string>(StringComparer.Ordinal) { ["envVar"] = SettingsWindowModel.ConfigReadOnlyEnvKey });
        ReadOnlyInfoBar.Title = roTitle;
        ReadOnlyInfoBar.Message = roMsg;
        ReadOnlyInfoBar.IsOpen = isReadOnly;
        ReadOnlyInfoBar.Visibility = isReadOnly ? Visibility.Visible : Visibility.Collapsed;
        AutomationProperties.SetName(ReadOnlyInfoBar, $"{roTitle}: {roMsg}");
    }

    private void UpdateFallbackBanner(bool isFallback)
    {
        var msg = LocalizedAppStrings.Render(_strings, "windows.settings.fallback.banner");
        FallbackInfoBar.Message = msg;
        FallbackInfoBar.IsOpen = isFallback;
        FallbackInfoBar.Visibility = isFallback ? Visibility.Visible : Visibility.Collapsed;
        if (isFallback) AutomationProperties.SetName(FallbackInfoBar, msg);
    }

    private void BuildNavigationItems()
    {
        NavView.MenuItems.Clear();
        _navItems.Clear();
        foreach (var desc in SettingsWindowModel.Panes)
        {
            var title = LocalizedPaneTitle(desc.Pane);
            var item = new NavigationViewItem { Content = title, Tag = desc.Pane, MinHeight = 44 };
            AutomationProperties.SetName(item, title);
            NavView.MenuItems.Add(item);
            _navItems[desc.Pane] = item;
        }
    }

    private string LocalizedPaneTitle(SettingsWindowPane pane) =>
        LocalizedAppStrings.Render(_strings, PaneTitleKeys.TryGetValue(pane, out var k) ? k : "windows.settings.pane.advanced");

    private void OnNavSelectionChanged(NavigationView sender, NavigationViewSelectionChangedEventArgs args)
    {
        if (args.SelectedItem is NavigationViewItem { Tag: SettingsWindowPane pane })
        {
            _currentPane = pane;
            ShowActivePane(pane);
        }
    }

    private void ShowActivePane(SettingsWindowPane pane)
    {
        foreach (var (key, control) in _paneControls)
        {
            control.Visibility = key == pane ? Visibility.Visible : Visibility.Collapsed;
        }
    }

    private void BindActivePanes()
    {
        if (_snapshot is null || _session is null) return;
        _overviewPane.BindState(_snapshot);
        _healthPane.BindState(_snapshot);
        _capabilitiesPane.BindState(_snapshot, _session, WindowHandle);
        _desktopAppsPane.BindState(_snapshot, _session);
        _approvalsPane.BindState(_snapshot, _session);
        _sitesPane.BindState(_snapshot, _session);
        _browserPane.BindState(_snapshot, _session);
        _attachPane.BindState(_snapshot, _session);
        _phonesPane.BindState(_snapshot, _session);
        _credentialsPane.BindState(_snapshot, _session);
        _storagePane.BindState(_snapshot, _session);
        _diagnosticsPane.BindState(_snapshot, _session);
        _toolsPane.BindState(_snapshot, _session);
        _mcpClientsPane.BindState(_snapshot);
        _generalSettingsPane.BindState(_snapshot, WindowHandle);
        _advancedPane.BindState(_snapshot, _session, WindowHandle);
    }

    private bool CanMutateSettings => _session is { CanMutate: true } && _snapshot is { IsFallbackRead: false };

    private TextBox? FocusedTextBox() =>
        RootGrid.XamlRoot is { } root ? FocusManager.GetFocusedElement(root) as TextBox : null;

    /// <summary>
    /// True with a staged change, or with text typed in the focused box that is not staged yet:
    /// the title bar's close button does not move focus.
    /// </summary>
    private bool HasUnsavedEdits()
    {
        var focused = FocusedTextBox();
        return SettingsDraftModel.HasUnsaved(
            CanMutateSettings, _session is { HasPendingChanges: true }, focused?.Text, focused?.Tag as string);
    }

    private void UpdatePendingBar()
    {
        var canMutate = CanMutateSettings;
        var diffs = _session?.BuildDiffSummary(_strings, DoctorFindingPlatform.Windows, _bridge.SelfIdentity) ?? [];
        var hasPending = _session is { HasPendingChanges: true };
        var focused = FocusedTextBox();
        var canApply = SettingsDraftModel.CanApply(canMutate, hasPending, focused?.Text, focused?.Tag as string);
        ApplyButton.IsEnabled = canApply;
        DiscardButton.IsEnabled = canApply;
        if (!hasPending) { PendingSummaryText.Text = string.Empty; return; }

        var count = Math.Max(1, diffs.Count);
        PendingSummaryText.Text = LocalizedAppStrings.Render(
            _strings,
            count == 1 ? "windows.settings.pending.summary.one" : "windows.settings.pending.summary.other",
            new Dictionary<string, string>(StringComparer.Ordinal) { ["count"] = count.ToString() });
    }

    private void OnSearchTextChanged(AutoSuggestBox sender, AutoSuggestBoxTextChangedEventArgs args)
    {
        if (args.Reason != AutoSuggestionBoxTextChangeReason.UserInput) return;
        var hits = SettingsWindowModel.SearchSettings(sender.Text, _strings, LocalizedPaneTitle);
        if (hits.Count == 0 && !string.IsNullOrWhiteSpace(sender.Text))
        {
            sender.ItemsSource = new[] { LocalizedAppStrings.Render(_strings, "windows.settings.search.no-results") };
            return;
        }
        sender.ItemsSource = hits.Take(12).Select(h => new SearchSuggestionEntry(h, $"{OperatorPromptModel.SanitizeOneLine(h.Title, 64)} ({LocalizedPaneTitle(h.Pane)})")).ToList();
    }

    private void OnSearchSuggestionChosen(AutoSuggestBox sender, AutoSuggestBoxSuggestionChosenEventArgs args)
    {
        if (args.SelectedItem is SearchSuggestionEntry entry) SelectPane(entry.Hit.Pane);
    }

    private void OnSearchQuerySubmitted(AutoSuggestBox sender, AutoSuggestBoxQuerySubmittedEventArgs args)
    {
        if (args.ChosenSuggestion is SearchSuggestionEntry chosen) { SelectPane(chosen.Hit.Pane); return; }
        var hits = SettingsWindowModel.SearchSettings(args.QueryText, _strings, LocalizedPaneTitle);
        if (hits.Count > 0) SelectPane(hits[0].Pane);
    }

    private void OnAppWindowClosing(AppWindow sender, AppWindowClosingEventArgs args)
    {
        if (_allowCloseNow || !HasUnsavedEdits()) return;
        args.Cancel = true;
        ObserveUiTask(ConfirmAndCloseWindowAsync());
    }

    private async Task ConfirmAndCloseWindowAsync()
    {
        try
        {
            if (await ConfirmDiscardUnsavedChangesAsync())
            {
                _allowCloseNow = true;
                Close();
            }
        }
        catch (Exception)
        {
            StatusBannerText.Text = SettingsLocalizationModel.FormatUserFacingError(_strings, "generic");
        }
    }

    private async Task<bool> ConfirmDiscardUnsavedChangesAsync()
    {
        if (!HasUnsavedEdits() || RootGrid.XamlRoot is null) return true;
        if (_dialogOpen) return false;
        _dialogOpen = true;
        try
        {
            var title = LocalizedAppStrings.Render(_strings, "windows.settings.unsaved.title");
            var dialog = new ContentDialog
            {
                XamlRoot = RootGrid.XamlRoot,
                Title = title,
                Content = new TextBlock
                {
                    Text = LocalizedAppStrings.Render(_strings, "windows.settings.unsaved.body"),
                    TextWrapping = TextWrapping.Wrap,
                },
                PrimaryButtonText = LocalizedAppStrings.Render(_strings, "windows.settings.unsaved.confirm"),
                CloseButtonText = LocalizedAppStrings.Render(_strings, "windows.settings.unsaved.stay"),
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
        finally { _dialogOpen = false; }
    }

    private async void OnReloadClick(object sender, RoutedEventArgs e)
    {
        try
        {
            if (!await ConfirmDiscardUnsavedChangesAsync()) return;
            var loading = LocalizedAppStrings.Render(_strings, "windows.settings.common.loading");
            ReloadButton.IsEnabled = false;
            StatusBannerText.Text = loading;
            await ReloadSnapshotAsync();
            if (StatusBannerText.Text == loading) StatusBannerText.Text = string.Empty;
        }
        catch (Exception)
        {
            StatusBannerText.Text = SettingsLocalizationModel.FormatUserFacingError(_strings, "file-read-failed");
        }
        finally { ReloadButton.IsEnabled = true; }
    }

    private void OnDiscardClick(object sender, RoutedEventArgs e)
    {
        if (_session is null) return;
        _session.Discard();
        StatusBannerText.Text = LocalizedAppStrings.Render(_strings, "settings-write.no-change");
        BindActivePanes();
        UpdatePendingBar();
    }

    private async void OnApplyClick(object sender, RoutedEventArgs e)
    {
        try { await OpenApplyDialogAsync(); }
        catch (Exception) { StatusBannerText.Text = SettingsLocalizationModel.FormatUserFacingError(_strings, "write-failed"); }
    }

    private async Task OpenApplyDialogAsync()
    {
        if (_dialogOpen || _snapshot is null || _session is null || !_session.HasPendingChanges || RootGrid.XamlRoot is null) return;
        if (_snapshot.IsConfigReadOnly)
        {
            StatusBannerText.Text = SettingsLocalizationModel.FormatUserFacingError(_strings, "config-readonly");
            return;
        }
        if (_snapshot.IsFallbackRead)
        {
            StatusBannerText.Text = LocalizedAppStrings.Render(_strings, "windows.settings.fallback.banner");
            return;
        }

        _dialogOpen = true;
        OnPaneBusyChanged(true);
        try
        {
            var dialog = new ApplyConfirmationDialog(
                _bridge, WindowHandle, _snapshot.ExpectedBeforeBytes,
                _session.BuildProposedSettings(),
                _session.EvaluatePendingGate(DoctorFindingPlatform.Windows, _bridge.SelfIdentity),
                _session.BuildDiffSummary(_strings, DoctorFindingPlatform.Windows, _bridge.SelfIdentity))
            { XamlRoot = RootGrid.XamlRoot };

            if (await dialog.ShowAsync() == ContentDialogResult.Primary && dialog.SaveOutcome is { WriteResult.Ok: true } outcome)
            {
                var savedKey = outcome.DaemonRestarted
                    ? "windows.settings.saved.restarted"
                    : outcome.LivePushed
                        ? "windows.settings.saved.live"
                        : "windows.settings.saved.restart-needed";
                StatusBannerText.Text = LocalizedAppStrings.Render(_strings, savedKey);
                await ReloadSnapshotAsync();
            }
        }
        finally
        {
            _dialogOpen = false;
            OnPaneBusyChanged(false);
        }
    }

    private async Task OpenTpmResetDialogAsync()
    {
        if (_dialogOpen || _snapshot is null || _snapshot.TpmResetObserved is null || RootGrid.XamlRoot is null) return;
        _dialogOpen = true;
        OnPaneBusyChanged(true);
        try
        {
            var dialog = new TpmResetDialog(
                _bridge, WindowHandle, _snapshot.TpmResetObserved,
                _snapshot.FileSettings.PermabannedDesktopIds, _snapshot.InheritedEnvPermaban)
            { XamlRoot = RootGrid.XamlRoot };

            var res = await dialog.ShowAsync();
            if (res == ContentDialogResult.Primary && dialog.ResetResult is { Ok: true })
            {
                StatusBannerText.Text = LocalizedAppStrings.Render(_strings, "windows.settings.tpm-reset.success");
                await ReloadSnapshotAsync();
            }
            else if (dialog.ResetResult is not null) await ReloadSnapshotAsync();
        }
        finally
        {
            _dialogOpen = false;
            OnPaneBusyChanged(false);
        }
    }

    private static void ObserveUiTask(Task task) =>
        task.ContinueWith(static t => t.Exception?.Handle(static _ => true), CancellationToken.None,
            TaskContinuationOptions.OnlyOnFaulted | TaskContinuationOptions.ExecuteSynchronously, TaskScheduler.Default);
}
