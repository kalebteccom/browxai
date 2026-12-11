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
/// Displays Windows MCP client cards (Claude Desktop, Claude Code, Cursor, Codex, and Antigravity
/// when detected) backed strictly by <see cref="McpClientConfigAdapter"/> using SHA-256 TOCTOU checks
/// (never exposing raw secret-bearing client config bytes), zero PATH process spawning,
/// .cmd/.bat refusal, and H5 read-only enforcement.
/// </summary>
public sealed partial class McpClientsPane : UserControl
{
    private readonly ISettingsHostBridge _bridge;
    private readonly AppStrings _strings;
    private SettingsHostSnapshot? _snapshot;
    private IReadOnlyList<McpClientInspectionOutcome> _clients = [];
    private bool _busy;

    public McpClientsPane(ISettingsHostBridge bridge)
    {
        _bridge = bridge;
        _strings = bridge.Strings;
        InitializeComponent();

        PaneTitleText.Text = LocalizedAppStrings.Render(_strings, "windows.settings.pane.mcp-clients");
        PaneIntroText.Text = LocalizedAppStrings.Render(_strings, "windows.settings.mcp.intro");

        TopActionsPanel.Children.Add(SettingsPaneHelpers.MakeButton(
            LocalizedAppStrings.Render(_strings, "windows.settings.mcp.refresh"),
            () => SettingsPaneHelpers.ObserveUiTask(RefreshClientsAsync())));
    }

    public void BindState(SettingsHostSnapshot snapshot)
    {
        _snapshot = snapshot;
        _clients = snapshot.McpClients;
        RenderCards();
    }

    private void RenderCards()
    {
        ClientsPanel.Children.Clear();
        var canMutate = _snapshot is not null && !_snapshot.IsConfigReadOnly && !_snapshot.IsFallbackRead && !_busy;

        foreach (var client in _clients)
        {
            ClientsPanel.Children.Add(BuildClientCard(client, canMutate));
        }
    }

    private Border BuildClientCard(McpClientInspectionOutcome outcome, bool canMutate)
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
                            ? "BrowxaiStatusErrorBrush"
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
            items.Add(new TextBlock
            {
                Text = LocalizedAppStrings.Render(
                    _strings,
                    "windows.settings.mcp.profile-tip",
                    new Dictionary<string, string>(StringComparer.Ordinal)
                    {
                        ["profile"] = outcome.Descriptor.RecommendedToolProfile,
                    }),
                Style = SettingsUiHelpers.ResolveStyle("CaptionTextBlockStyle"),
                Foreground = SettingsUiHelpers.ResolveBrush("TextFillColorSecondaryBrush"),
                TextWrapping = TextWrapping.Wrap,
            });
        }

        if (outcome.Status.Kind == McpClientConfigStatusKind.Unreadable && !string.IsNullOrWhiteSpace(outcome.ErrorCode))
        {
            items.Add(new TextBlock
            {
                Text = SettingsLocalizationModel.FormatUserFacingError(_strings, outcome.ErrorCode),
                Style = SettingsUiHelpers.ResolveStyle("CaptionTextBlockStyle"),
                Foreground = SettingsUiHelpers.ResolveBrush("BrowxaiStatusErrorBrush"),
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
                isUpdate ? McpConfigOperation.Update : McpConfigOperation.Add)),
            brand: outcome.Status.Kind != McpClientConfigStatusKind.Connected);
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
        return SettingsPaneHelpers.MakeSectionCard(outcome.Descriptor.DisplayName, null, items.ToArray());
    }

    private async Task RefreshClientsAsync()
    {
        if (_busy) return;
        _busy = true;
        RenderCards();
        try
        {
            _clients = await _bridge.InspectMcpClientsAsync();
            FeedbackText.Text = string.Empty;
        }
        catch (Exception)
        {
            FeedbackText.Text = SettingsLocalizationModel.FormatUserFacingError(_strings, "file-read-failed");
        }
        finally
        {
            _busy = false;
            RenderCards();
        }
    }

    private async Task ApplyClientActionAsync(McpClientInspectionOutcome outcome, McpConfigOperation operation)
    {
        if (_busy || _snapshot is null) return;
        if (_snapshot.IsConfigReadOnly)
        {
            FeedbackText.Text = SettingsLocalizationModel.FormatUserFacingError(_strings, "config-readonly");
            return;
        }
        _busy = true;
        RenderCards();
        try
        {
            var result = await _bridge.ApplyMcpClientOperationAsync(
                outcome.Descriptor.Id,
                operation,
                outcome.ContentSha256Hex);
            if (!result.Ok)
            {
                FeedbackText.Text = SettingsLocalizationModel.FormatUserFacingError(_strings, result.ErrorCode);
            }
            else if (!result.Changed)
            {
                FeedbackText.Text = LocalizedAppStrings.Render(
                    _strings,
                    "windows.settings.mcp.action-no-change",
                    new Dictionary<string, string>(StringComparer.Ordinal) { ["client"] = outcome.Descriptor.DisplayName });
            }
            else
            {
                var key = operation == McpConfigOperation.Remove
                    ? "windows.settings.mcp.action-removed"
                    : "windows.settings.mcp.action-updated";
                FeedbackText.Text = LocalizedAppStrings.Render(
                    _strings,
                    key,
                    new Dictionary<string, string>(StringComparer.Ordinal) { ["client"] = outcome.Descriptor.DisplayName });
            }

            _clients = await _bridge.InspectMcpClientsAsync();
        }
        catch (Exception)
        {
            FeedbackText.Text = SettingsLocalizationModel.FormatUserFacingError(_strings, "file-replace-failed");
        }
        finally
        {
            _busy = false;
            RenderCards();
        }
    }
}
