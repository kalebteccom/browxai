#nullable enable

using System;
using System.Collections.Generic;
using System.Threading.Tasks;
using Browxai.App.Host;
using Browxai.Core;
using Browxai.Platform.Windows;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;

namespace Browxai.App.Settings.Panes;

/// <summary>
/// WinUI 3 Settings &gt; MCP Clients pane (RFC 0023 / RFC 0028 W3c2, S8/S10/S13):
/// Displays Windows MCP client cards backed strictly by <see cref="McpClientConfigAdapter"/>
/// using SHA-256 TOCTOU checks, isolated post-write re-inspection error handling (so a refresh
/// failure never masks a committed write), explicit loading/empty states, focus restoration,
/// localized tool profile tips, and H5 read-only enforcement.
/// </summary>
public sealed partial class McpClientsPane : UserControl
{
    private readonly ISettingsHostBridge _bridge;
    private readonly AppStrings _strings;
    private readonly Button _refreshButton;
    private SettingsHostSnapshot? _snapshot;
    private IReadOnlyList<McpClientInspectionOutcome> _clients = [];
    private bool _busy;

    public event Action<bool>? BusyChanged;
    public event Action<Func<SettingsHostSnapshot, SettingsHostSnapshot>>? SnapshotChanged;

    public McpClientsPane(ISettingsHostBridge bridge)
    {
        _bridge = bridge;
        _strings = bridge.Strings;
        InitializeComponent();

        var paneTitle = LocalizedAppStrings.Render(_strings, "windows.settings.pane.mcp-clients");
        PaneTitleText.Text = paneTitle;
        SettingsPaneHelpers.SetHelp(PaneTitleText, LocalizedAppStrings.Render(_strings, "windows.settings.mcp.intro"));
        SettingsPaneHelpers.ConfigurePaneScrollViewer(PaneScrollViewer, paneTitle);
        SettingsPaneHelpers.SetFeedback(FeedbackText, string.Empty, isWarningOrError: false);

        _refreshButton = SettingsPaneHelpers.MakeButton(
            LocalizedAppStrings.Render(_strings, "windows.settings.mcp.refresh"),
            () => SettingsPaneHelpers.ObserveUiTask(RefreshClientsAsync()));
        TopActionsPanel.Children.Add(_refreshButton);
    }

    public void BindState(SettingsHostSnapshot snapshot)
    {
        _snapshot = snapshot;
        _clients = snapshot.McpClients;
        RenderCards();
    }

    private void RenderCards(WindowsMcpClientId? restoreFocusClient = null)
    {
        ClientsPanel.Children.Clear();
        _refreshButton.IsEnabled = !_busy;
        var canMutate = _snapshot is not null && !_snapshot.IsConfigReadOnly && !_snapshot.IsFallbackRead && !_busy;

        if (_clients.Count == 0)
        {
            ClientsPanel.Children.Add(SettingsPaneHelpers.MakeSectionCard(
                null,
                null,
                new TextBlock
                {
                    Text = LocalizedAppStrings.Render(_strings, "windows.settings.mcp.empty"),
                    Style = SettingsUiHelpers.ResolveStyle("BodyTextBlockStyle"),
                    Foreground = SettingsUiHelpers.ResolveBrush("TextFillColorSecondaryBrush"),
                    TextWrapping = TextWrapping.Wrap,
                }));
            return;
        }

        Button? focusTarget = null;
        foreach (var client in _clients)
        {
            var (card, primaryBtn) = BuildClientCard(client, canMutate);
            ClientsPanel.Children.Add(card);
            if (restoreFocusClient.HasValue && client.Descriptor.Id == restoreFocusClient.Value)
            {
                focusTarget = primaryBtn;
            }
        }
        if (focusTarget is { IsEnabled: true })
        {
            focusTarget.Focus(FocusState.Programmatic);
        }
    }

    private (Border Card, Button PrimaryButton) BuildClientCard(McpClientInspectionOutcome outcome, bool canMutate)
    {
        var statusKey = outcome.Status.Kind switch
        {
            McpClientConfigStatusKind.Connected => "windows.settings.mcp.status-connected",
            McpClientConfigStatusKind.NotConnected => "windows.settings.mcp.status-not-connected",
            McpClientConfigStatusKind.NotInstalled => "windows.settings.mcp.status-not-installed",
            McpClientConfigStatusKind.OwnServer => "windows.settings.mcp.status-own-server",
            McpClientConfigStatusKind.DifferentPath => "windows.settings.mcp.status-different-path",
            McpClientConfigStatusKind.Disabled => "windows.settings.mcp.status-disabled",
            _ => "windows.settings.mcp.status-unreadable",
        };
        var statusText = LocalizedAppStrings.Render(_strings, statusKey);
        var pathDisplay = outcome.ConfigPath ?? outcome.Descriptor.DisplayConfigPath;
        var pathLine = LocalizedAppStrings.Render(
            _strings,
            "windows.settings.mcp.config-path",
            new Dictionary<string, string>(StringComparer.Ordinal)
            {
                ["path"] = OperatorPromptModel.SanitizeOneLine(pathDisplay, 260),
            },
            maxCharsPerParam: 260);

        var items = new List<UIElement>
        {
            new TextBlock
            {
                Text = statusText,
                Style = SettingsUiHelpers.ResolveStyle("BodyStrongTextBlockStyle"),
                Foreground = SettingsUiHelpers.ResolveBrush(
                    outcome.Status.Kind == McpClientConfigStatusKind.Connected
                        ? "TextFillColorPrimaryBrush"
                        : outcome.Status.Kind == McpClientConfigStatusKind.Unreadable
                            ? "BrowxaiStatusStoppedBrush"
                            : "TextFillColorSecondaryBrush"),
                TextWrapping = TextWrapping.Wrap,
            },
            new TextBlock
            {
                Text = pathLine,
                Style = SettingsUiHelpers.ResolveStyle("CaptionTextBlockStyle"),
                Foreground = SettingsUiHelpers.ResolveBrush("TextFillColorSecondaryBrush"),
                TextWrapping = TextWrapping.Wrap,
                IsTextSelectionEnabled = true,
            },
        };

        if (!string.IsNullOrWhiteSpace(outcome.Descriptor.RecommendedToolProfile))
        {
            var friendlyProfile = SettingsLocalizationModel.FormatToolProfileDisplayName(_strings, outcome.Descriptor.RecommendedToolProfile);
            SettingsPaneHelpers.SetHelp(
                (TextBlock)items[0],
                LocalizedAppStrings.Render(
                    _strings,
                    "windows.settings.mcp.profile-tip",
                    new Dictionary<string, string>(StringComparer.Ordinal) { ["profile"] = friendlyProfile }));
        }

        if (outcome.Status.Kind == McpClientConfigStatusKind.Unreadable && !string.IsNullOrWhiteSpace(outcome.ErrorCode))
        {
            items.Add(new TextBlock
            {
                Text = SettingsLocalizationModel.FormatUserFacingError(_strings, outcome.ErrorCode),
                Style = SettingsUiHelpers.ResolveStyle("CaptionTextBlockStyle"),
                Foreground = SettingsUiHelpers.ResolveBrush("BrowxaiStatusStoppedBrush"),
                TextWrapping = TextWrapping.Wrap,
            });
        }

        var buttons = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 10 };
        var isUpdate = outcome.Status.Kind is McpClientConfigStatusKind.OwnServer or McpClientConfigStatusKind.DifferentPath or McpClientConfigStatusKind.Disabled;
        var primaryLabel = LocalizedAppStrings.Render(_strings, isUpdate ? "windows.settings.mcp.update" : "windows.settings.mcp.connect");
        var captured = outcome;

        var connectBtn = SettingsPaneHelpers.MakeButton(
            primaryLabel,
            () => SettingsPaneHelpers.ObserveUiTask(ApplyClientActionAsync(
                captured,
                isUpdate ? McpConfigOperation.Update : McpConfigOperation.Add)));
        AutomationProperties.SetName(connectBtn, $"{primaryLabel}: {captured.Descriptor.DisplayName}");
        connectBtn.IsEnabled = canMutate
            && outcome.Status.Kind != McpClientConfigStatusKind.Connected
            && outcome.Status.Kind != McpClientConfigStatusKind.Unreadable;
        buttons.Children.Add(connectBtn);

        var removeLabel = LocalizedAppStrings.Render(_strings, "windows.settings.mcp.remove");
        var removeBtn = SettingsPaneHelpers.MakeButton(
            removeLabel,
            () => SettingsPaneHelpers.ObserveUiTask(ApplyClientActionAsync(captured, McpConfigOperation.Remove)));
        AutomationProperties.SetName(removeBtn, $"{removeLabel}: {captured.Descriptor.DisplayName}");
        removeBtn.IsEnabled = canMutate
            && outcome.Status.Kind is McpClientConfigStatusKind.Connected
                or McpClientConfigStatusKind.OwnServer
                or McpClientConfigStatusKind.DifferentPath
                or McpClientConfigStatusKind.Disabled;
        buttons.Children.Add(removeBtn);

        items.Add(buttons);
        return (SettingsPaneHelpers.MakeSectionCard(outcome.Descriptor.DisplayName, null, items.ToArray()), connectBtn);
    }

    private void PublishClients()
    {
        var clients = _clients;
        SnapshotChanged?.Invoke(s => s with { McpClients = clients });
    }

    private async Task RefreshClientsAsync()
    {
        if (_busy) return;
        _busy = true;
        BusyChanged?.Invoke(true);
        RenderCards();
        SettingsPaneHelpers.SetFeedback(FeedbackText, LocalizedAppStrings.Render(_strings, "windows.settings.common.loading"), isWarningOrError: false);
        try
        {
            _clients = await _bridge.InspectMcpClientsAsync();
            PublishClients();
            SettingsPaneHelpers.SetFeedback(FeedbackText, string.Empty, isWarningOrError: false);
        }
        catch (Exception)
        {
            SettingsPaneHelpers.SetFeedback(FeedbackText, SettingsLocalizationModel.FormatUserFacingError(_strings, "file-read-failed"), isWarningOrError: true);
        }
        finally
        {
            _busy = false;
            BusyChanged?.Invoke(false);
            RenderCards();
        }
    }

    private async Task ApplyClientActionAsync(McpClientInspectionOutcome outcome, McpConfigOperation operation)
    {
        if (_busy || _snapshot is null) return;
        if (_snapshot.IsConfigReadOnly)
        {
            SettingsPaneHelpers.SetFeedback(FeedbackText, SettingsLocalizationModel.FormatUserFacingError(_strings, "config-readonly"), isWarningOrError: true);
            return;
        }
        _busy = true;
        BusyChanged?.Invoke(true);
        RenderCards();
        SettingsPaneHelpers.SetFeedback(FeedbackText, LocalizedAppStrings.Render(_strings, "windows.settings.common.loading"), isWarningOrError: false);
        McpClientWriteResult? writeResult = null;
        try
        {
            try
            {
                writeResult = await _bridge.ApplyMcpClientOperationAsync(
                    outcome.Descriptor.Id,
                    operation,
                    outcome.ContentSha256Hex);
            }
            catch (Exception)
            {
                SettingsPaneHelpers.SetFeedback(FeedbackText, SettingsLocalizationModel.FormatUserFacingError(_strings, "file-replace-failed"), isWarningOrError: true);
                return;
            }

            // Security item #4: isolate post-write re-inspection in its own try/catch so a refresh
            // error NEVER falsely reports "file-replace-failed" after a committed write.
            var refreshFailed = false;
            try
            {
                _clients = await _bridge.InspectMcpClientsAsync();
                PublishClients();
            }
            catch (Exception)
            {
                refreshFailed = true;
            }

            if (!writeResult.Ok)
            {
                SettingsPaneHelpers.SetFeedback(FeedbackText, SettingsLocalizationModel.FormatUserFacingError(_strings, writeResult.ErrorCode), isWarningOrError: true);
            }
            else if (!writeResult.Changed)
            {
                SettingsPaneHelpers.SetFeedback(
                    FeedbackText,
                    LocalizedAppStrings.Render(
                        _strings,
                        "windows.settings.mcp.action-no-change",
                        new Dictionary<string, string>(StringComparer.Ordinal) { ["client"] = outcome.Descriptor.DisplayName }),
                    isWarningOrError: false);
            }
            else if (refreshFailed)
            {
                var key = operation == McpConfigOperation.Remove
                    ? "windows.settings.mcp.action-removed-refresh-failed"
                    : "windows.settings.mcp.action-updated-refresh-failed";
                SettingsPaneHelpers.SetFeedback(
                    FeedbackText,
                    LocalizedAppStrings.Render(
                        _strings,
                        key,
                        new Dictionary<string, string>(StringComparer.Ordinal) { ["client"] = outcome.Descriptor.DisplayName }),
                    isWarningOrError: true);
            }
            else
            {
                var key = operation == McpConfigOperation.Remove
                    ? "windows.settings.mcp.action-removed"
                    : "windows.settings.mcp.action-updated";
                SettingsPaneHelpers.SetFeedback(
                    FeedbackText,
                    LocalizedAppStrings.Render(
                        _strings,
                        key,
                        new Dictionary<string, string>(StringComparer.Ordinal) { ["client"] = outcome.Descriptor.DisplayName }),
                    isWarningOrError: false);
            }
        }
        finally
        {
            _busy = false;
            BusyChanged?.Invoke(false);
            RenderCards(restoreFocusClient: outcome.Descriptor.Id);
        }
    }
}
