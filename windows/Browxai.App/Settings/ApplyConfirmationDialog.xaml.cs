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

    private bool _applying;

    public SettingsSaveOutcome? SaveOutcome { get; private set; }
    public DaemonSettingsWriteResult? WriteResult => SaveOutcome?.WriteResult;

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
        // Cancel and Esc cannot dismiss a write already in flight; its result would be lost.
        Closing += (_, args) => { if (_applying) args.Cancel = true; };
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
        var widening = _diffs.Where(d => d.IsWidening).ToList();
        var other = _diffs.Where(d => !d.IsWidening).ToList();

        if (widening.Count > 0)
        {
            DiffListPanel.Children.Add(BuildSectionHeading("windows.settings.apply.section-widening", isWarning: true));
            foreach (var diff in widening) DiffListPanel.Children.Add(BuildDiffRow(diff));
        }

        if (other.Count > 0)
        {
            if (widening.Count > 0)
                DiffListPanel.Children.Add(BuildSectionHeading("windows.settings.apply.section-other", isWarning: false));
            foreach (var diff in other) DiffListPanel.Children.Add(BuildDiffRow(diff));
        }

        if (_gateDecision.NeedsOwnerAuthentication)
        {
            OwnerAuthNoticeText.Text = LocalizedAppStrings.Render(_strings, "windows.settings.apply.owner-auth-note");
            OwnerAuthNoticeText.Visibility = Visibility.Visible;
        }

        RestartNoticeText.Text = LocalizedAppStrings.Render(
            _strings,
            _requiresDaemonRestart ? "windows.settings.apply.restart-daemon" : "windows.settings.apply.restart-session");
    }

    private TextBlock BuildSectionHeading(string catalogKey, bool isWarning) =>
        new()
        {
            Text = LocalizedAppStrings.Render(_strings, catalogKey),
            Style = SettingsUiHelpers.ResolveStyle("BodyStrongTextBlockStyle"),
            Foreground = SettingsUiHelpers.ResolveBrush(isWarning ? "BrowxaiStatusWarningBrush" : "TextFillColorSecondaryBrush"),
            TextWrapping = TextWrapping.Wrap,
            Margin = new Thickness(0, 4, 0, 0),
        };

    private Border BuildDiffRow(SettingsDiffItem diff)
    {
        var stack = new StackPanel { Spacing = 4 };
        stack.Children.Add(new TextBlock
        {
            Text = OperatorPromptModel.SanitizeOneLine(diff.Title, 256),
            TextWrapping = TextWrapping.Wrap,
            Style = SettingsUiHelpers.ResolveStyle("BodyStrongTextBlockStyle"),
        });

        if (diff.IsWidening)
        {
            stack.Children.Add(new TextBlock
            {
                Text = SettingsLocalizationModel.FormatWideningExplanation(_strings, diff),
                TextWrapping = TextWrapping.Wrap,
                Style = SettingsUiHelpers.ResolveStyle("CaptionTextBlockStyle"),
                Foreground = SettingsUiHelpers.ResolveBrush("BrowxaiStatusWarningBrush"),
            });
        }

        if (diff.AddedList.Count > 0 || diff.RemovedList.Count > 0)
        {
            var showHighReachAllowRisk = string.Equals(diff.SettingId, "desktop.apps", StringComparison.Ordinal);
            // Render EVERY added and removed item individually with zero truncation and zero cap.
            foreach (var added in diff.AddedList)
                stack.Children.Add(BuildListChangeLine(added, isAdded: true, showHighReachRisk: showHighReachAllowRisk));
            foreach (var removed in diff.RemovedList)
                stack.Children.Add(BuildListChangeLine(removed, isAdded: false, showHighReachRisk: false));
        }
        else
        {
            var changeLine = LocalizedAppStrings.Render(
                _strings,
                "windows.settings.apply.diff-row",
                new Dictionary<string, string>(StringComparer.Ordinal)
                {
                    ["before"] = FormatDiffEndpoint(diff.BeforeDisplay, diff.Redacted),
                    ["after"] = FormatDiffEndpoint(diff.AfterDisplay, diff.Redacted),
                },
                maxCharsPerParam: 512);
            stack.Children.Add(new TextBlock
            {
                Text = changeLine,
                TextWrapping = TextWrapping.Wrap,
                Style = SettingsUiHelpers.ResolveStyle("CaptionTextBlockStyle"),
                Foreground = SettingsUiHelpers.ResolveBrush("TextFillColorSecondaryBrush"),
            });
        }

        return SettingsUiHelpers.MakeFlatRow(stack, "CardBackgroundFillColorDefaultBrush");
    }

    private FrameworkElement BuildListChangeLine(SettingsListDiffLine item, bool isAdded, bool showHighReachRisk)
    {
        var safeLabel = OperatorPromptModel.SanitizeOneLine(item.DisplayName, SettingsWindowModel.MaxCanonicalIdentityDisplayChars);
        var line = LocalizedAppStrings.Render(
            _strings,
            isAdded ? "windows.settings.apply.item-added" : "windows.settings.apply.item-removed",
            new Dictionary<string, string>(StringComparer.Ordinal) { ["item"] = safeLabel },
            maxCharsPerParam: SettingsWindowModel.MaxCanonicalIdentityDisplayChars);

        TextBlock primaryText;
        if (!item.IsHighReach)
        {
            primaryText = new TextBlock
            {
                Text = line,
                TextWrapping = TextWrapping.Wrap,
                Style = SettingsUiHelpers.ResolveStyle("CaptionTextBlockStyle"),
                Foreground = SettingsUiHelpers.ResolveBrush("TextFillColorSecondaryBrush"),
            };
        }
        else
        {
            var tag = LocalizedAppStrings.Render(_strings, "windows.settings.apply.high-reach-tag");
            primaryText = new TextBlock
            {
                Text = $"{line} ({tag})",
                TextWrapping = TextWrapping.Wrap,
                Style = SettingsUiHelpers.ResolveStyle("CaptionTextBlockStyle"),
                Foreground = SettingsUiHelpers.ResolveBrush("BrowxaiStatusWarningBrush"),
            };
        }

        var highReachRisk = showHighReachRisk && isAdded && item.IsHighReach
            ? SettingsLocalizationModel.FormatHighReachRiskWarning(_strings, item.DisplayName, item.HighReachCategory)
            : null;

        if (!item.IsDesktopIdentity || string.IsNullOrWhiteSpace(item.CanonicalId))
        {
            if (string.IsNullOrEmpty(highReachRisk))
            {
                return primaryText;
            }
            var riskStack = new StackPanel { Spacing = 2 };
            riskStack.Children.Add(primaryText);
            riskStack.Children.Add(new TextBlock
            {
                Text = highReachRisk,
                TextWrapping = TextWrapping.Wrap,
                Style = SettingsUiHelpers.ResolveStyle("CaptionTextBlockStyle"),
                Foreground = SettingsUiHelpers.ResolveBrush("BrowxaiStatusWarningBrush"),
            });
            return riskStack;
        }

        // Security invariant: always display the full untruncated canonical identity (path: or aumid:)
        // on a second selectable wrapped line so basename or package spoofing cannot hide the real target.
        var fullIdentity = OperatorPromptModel.SanitizeOneLine(
            item.CanonicalId,
            SettingsWindowModel.MaxCanonicalIdentityDisplayChars);
        var stack = new StackPanel { Spacing = 2 };
        stack.Children.Add(primaryText);
        if (!string.IsNullOrEmpty(highReachRisk))
        {
            stack.Children.Add(new TextBlock
            {
                Text = highReachRisk,
                TextWrapping = TextWrapping.Wrap,
                Style = SettingsUiHelpers.ResolveStyle("CaptionTextBlockStyle"),
                Foreground = SettingsUiHelpers.ResolveBrush("BrowxaiStatusWarningBrush"),
            });
        }
        stack.Children.Add(new TextBlock
        {
            Text = fullIdentity,
            TextWrapping = TextWrapping.Wrap,
            IsTextSelectionEnabled = true,
            Style = SettingsUiHelpers.ResolveStyle("CaptionTextBlockStyle"),
            Foreground = SettingsUiHelpers.ResolveBrush("TextFillColorSecondaryBrush"),
        });
        return stack;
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
        return OperatorPromptModel.SanitizeOneLine(raw, 512);
    }

    private async void OnPrimaryButtonClick(ContentDialog sender, ContentDialogButtonClickEventArgs args)
    {
        var deferral = args.GetDeferral();
        IsPrimaryButtonEnabled = false;
        _applying = true;
        StatusText.Text = string.Empty;
        try
        {
            if (_bridge.IsConfigReadOnly)
            {
                StatusText.Text = SettingsLocalizationModel.FormatUserFacingError(_strings, "config-readonly");
                args.Cancel = true;
                return;
            }

            var encoded = DaemonSettingsWriteModel.EncodeDaemonSettingsV2Only(
                _proposed, DoctorFindingPlatform.Windows, _bridge.SelfIdentity);
            if (!encoded.IsSuccess || encoded.Bytes is null)
            {
                StatusText.Text = SettingsLocalizationModel.FormatUserFacingError(_strings, encoded.Error?.Code ?? "invalid-proposal");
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

            StatusText.Text = LocalizedAppStrings.Render(_strings, "windows.settings.common.loading");
            var outcome = await _bridge.WriteSettingsAsync(_expectedBeforeBytes, _proposed, proof, _requiresDaemonRestart);
            if (!outcome.WriteResult.Ok)
            {
                StatusText.Text = SettingsLocalizationModel.FormatUserFacingError(_strings, outcome.WriteResult.ErrorCode ?? "write-failed");
                args.Cancel = true;
                return;
            }
            SaveOutcome = outcome;
        }
        catch (Exception)
        {
            StatusText.Text = SettingsLocalizationModel.FormatUserFacingError(_strings, "write-failed");
            args.Cancel = true;
        }
        finally
        {
            IsPrimaryButtonEnabled = true;
            _applying = false;
            deferral.Complete();
        }
    }
}
