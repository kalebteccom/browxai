#nullable enable

using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading.Tasks;
using Browxai.App.Host;
using Browxai.Core;
using Browxai.Platform.Windows;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;

namespace Browxai.App.Settings;

/// <summary>
/// Batched Apply / Import / Adopt confirmation dialog (RFC 0023 / RFC 0028 W3c1, S4, S5, S14).
/// Displays redacted diffs, widening risk copy, restart vs session notice, Cancel default (<c>Esc</c>),
/// and HWND-parented <see cref="WindowsOwnerAuthenticator"/> bound to <see cref="OwnerAuthAndGateModel.ComputeChangeDigest"/>.
/// </summary>
public sealed partial class ApplyConfirmationDialog : ContentDialog
{
    private readonly ISettingsHostBridge _bridge;
    private readonly AppStrings _strings;
    private readonly nint _parentHwnd;
    private readonly byte[]? _expectedBeforeBytes;
    private readonly DaemonSettings _proposed;
    private readonly SettingsGateDecision _gateDecision;
    private readonly IReadOnlyList<SettingsDiffItem> _diffs;
    private readonly bool _requiresDaemonRestart;

    public DaemonSettingsWriteResult? WriteResult { get; private set; }

    public ApplyConfirmationDialog(
        ISettingsHostBridge bridge,
        nint parentHwnd,
        byte[]? expectedBeforeBytes,
        DaemonSettings proposed,
        SettingsGateDecision gateDecision,
        IReadOnlyList<SettingsDiffItem> diffs)
    {
        _bridge = bridge;
        _strings = bridge.Strings;
        _parentHwnd = parentHwnd;
        _expectedBeforeBytes = expectedBeforeBytes;
        _proposed = proposed;
        _gateDecision = gateDecision;
        _diffs = diffs;
        _requiresDaemonRestart = diffs.Count == 0 || diffs.Any(d => d.Restart == SettingRestart.Daemon);

        InitializeComponent();
        BindLocalizedContent();
    }

    private void BindLocalizedContent()
    {
        var title = LocalizedAppStrings.Render(_strings, "windows.settings.apply.title");
        Title = title;
        PrimaryButtonText = LocalizedAppStrings.Render(_strings, "windows.settings.apply.confirm");
        CloseButtonText = LocalizedAppStrings.Render(_strings, "settings-write.sheet.cancel");
        AutomationProperties.SetName(this, title);

        SubtitleText.Text = LocalizedAppStrings.Render(
            _strings,
            _diffs.Count == 1 ? "windows.settings.apply.subtitle.one" : "windows.settings.apply.subtitle.other",
            new Dictionary<string, string>(StringComparer.Ordinal) { ["count"] = _diffs.Count.ToString() });

        DiffListPanel.Children.Clear();
        foreach (var diff in _diffs) DiffListPanel.Children.Add(BuildDiffRow(diff));

        if (_gateDecision.WideningChanges.Count > 0 || _gateDecision.NeedsOwnerAuthentication)
        {
            WideningNoticeText.Text = LocalizedAppStrings.Render(_strings, "windows.settings.apply.widening-note");
            WideningNoticeCard.Visibility = Visibility.Visible;
            if (_gateDecision.NeedsOwnerAuthentication)
            {
                OwnerAuthNoticeText.Text = LocalizedAppStrings.Render(_strings, "windows.settings.apply.owner-auth-note");
                OwnerAuthNoticeText.Visibility = Visibility.Visible;
            }
        }

        RestartNoticeText.Text = LocalizedAppStrings.Render(
            _strings,
            _requiresDaemonRestart ? "windows.settings.apply.restart-daemon" : "windows.settings.apply.restart-session");
    }

    private Border BuildDiffRow(SettingsDiffItem diff)
    {
        var changeLine = LocalizedAppStrings.Render(
            _strings,
            "windows.settings.apply.diff-row",
            new Dictionary<string, string>(StringComparer.Ordinal)
            {
                ["before"] = FormatDiffEndpoint(diff.BeforeDisplay, diff.Redacted),
                ["after"] = FormatDiffEndpoint(diff.AfterDisplay, diff.Redacted),
            },
            maxCharsPerParam: 120);

        var stack = new StackPanel { Spacing = 2 };
        stack.Children.Add(new TextBlock
        {
            Text = OperatorPromptModel.SanitizeOneLine(diff.Title, 80),
            TextWrapping = TextWrapping.Wrap,
            Style = SettingsUiHelpers.ResolveStyle("BodyStrongTextBlockStyle"),
        });
        stack.Children.Add(new TextBlock
        {
            Text = changeLine,
            TextWrapping = TextWrapping.Wrap,
            Style = SettingsUiHelpers.ResolveStyle("CaptionTextBlockStyle"),
            Foreground = SettingsUiHelpers.ResolveBrush("TextFillColorSecondaryBrush"),
        });
        return SettingsUiHelpers.MakeFlatCard(stack, "CardBackgroundFillColorDefaultBrush");
    }

    private string FormatDiffEndpoint(string? raw, bool redacted)
    {
        if (redacted)
        {
            return string.Equals(raw, "set", StringComparison.OrdinalIgnoreCase)
                ? LocalizedAppStrings.Render(_strings, "windows.settings.advanced.value-set")
                : LocalizedAppStrings.Render(_strings, "windows.settings.advanced.value-not-set");
        }
        if (string.IsNullOrWhiteSpace(raw) || string.Equals(raw, "default", StringComparison.OrdinalIgnoreCase))
            return LocalizedAppStrings.Render(_strings, "settings-write.source.default");
        if (string.Equals(raw, "none", StringComparison.OrdinalIgnoreCase))
            return LocalizedAppStrings.Render(_strings, "settings-write.sheet.empty-value");
        return OperatorPromptModel.SanitizeOneLine(raw, 120);
    }

    private async void OnPrimaryButtonClick(ContentDialog sender, ContentDialogButtonClickEventArgs args)
    {
        var deferral = args.GetDeferral();
        IsPrimaryButtonEnabled = false;
        StatusText.Text = string.Empty;
        try
        {
            if (_bridge.IsConfigReadOnly)
            {
                StatusText.Text = LocalizedAppStrings.Render(_strings, "settings-write.readonly.refused");
                args.Cancel = true;
                return;
            }

            var encoded = DaemonSettingsWriteModel.EncodeDaemonSettingsV2Only(
                _proposed, DoctorFindingPlatform.Windows, _bridge.SelfIdentity);
            if (!encoded.IsSuccess || encoded.Bytes is null)
            {
                StatusText.Text = HostStringRenderer.FormatInvalidSettingsProposal(_strings, encoded.Error?.Code ?? "invalid-proposal");
                args.Cancel = true;
                return;
            }

            OwnerAuthProof? proof = null;
            if (_gateDecision.NeedsOwnerAuthentication)
            {
                StatusText.Text = LocalizedAppStrings.Render(_strings, "windows.prompt.waiting-verification");
                var digest = OwnerAuthAndGateModel.ComputeChangeDigest(_expectedBeforeBytes ?? [], encoded.Bytes);
                var reason = LocalizedAppStrings.Render(_strings, "windows.settings.apply.auth-reason");
                var authResult = await Task.Run(() => _bridge.AuthenticateOwner(_parentHwnd, reason, digest));
                if (!authResult.IsAuthenticated || authResult.Proof is null)
                {
                    StatusText.Text = authResult.Status switch
                    {
                        OwnerAuthenticationResult.Cancelled => LocalizedAppStrings.Render(_strings, "settings-write.auth.cancelled"),
                        OwnerAuthenticationResult.Unavailable => LocalizedAppStrings.Render(_strings, "windows.settings.apply.auth-unavailable"),
                        _ => LocalizedAppStrings.Render(_strings, "settings-write.auth.failed"),
                    };
                    args.Cancel = true;
                    return;
                }
                proof = authResult.Proof;
            }

            var result = await _bridge.WriteSettingsAsync(_expectedBeforeBytes, _proposed, proof, _requiresDaemonRestart);
            if (!result.Ok)
            {
                StatusText.Text = result.ErrorCode switch
                {
                    "file-changed-concurrently" => LocalizedAppStrings.Render(_strings, "settings-write.changed-on-disk"),
                    "config-readonly" => LocalizedAppStrings.Render(_strings, "settings-write.readonly.refused"),
                    _ => HostStringRenderer.FormatInvalidSettingsProposal(_strings, result.ErrorCode ?? "write-failed"),
                };
                args.Cancel = true;
                return;
            }
            WriteResult = result;
        }
        finally
        {
            IsPrimaryButtonEnabled = true;
            deferral.Complete();
        }
    }
}
