#nullable enable

using System;
using System.Collections.Generic;
using System.Linq;
using Browxai.App.Host;
using Browxai.Core;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;

namespace Browxai.App.Settings.Panes;

/// <summary>
/// WinUI 3 Settings &gt; Credentials pane (RFC 0023 H3 / RFC 0028 W3c2, S9/S16):
/// Plain localized dropdown labels, provider-scoped widening InfoBars, distinct <c>nativeSecretNames</c>
/// description, and strictly H3 <c>"set"</c> / <c>"not set"</c> (or localized <c>"unknown"</c> when
/// <see cref="SettingsHostSnapshot.EffectiveRecord"/> is unavailable) for the 2 hard-line secrets.
/// </summary>
public sealed partial class CredentialsPane : UserControl
{
    private readonly AppStrings _strings;
    private readonly ComboBox _providerCombo;
    private readonly ToggleSwitch _requireMaskedToggle;
    private readonly TextBox _originsBox;
    private readonly TextBox _oathtoolBinBox;
    private readonly TextBox _onePasswordBinBox;
    private readonly TextBox _bitwardenBinBox;
    private readonly TextBox _lastpassBinBox;
    private readonly ComboBox _captchaProviderCombo;
    private readonly TextBox _captchaApiBaseBox;
    private readonly TextBox _captchaPollMsBox;
    private readonly TextBox _captchaTimeoutMsBox;
    private readonly StringListEditorControl _secretNamesEditor;
    private readonly StackPanel _secretsPresencePanel;

    private SettingsHostSnapshot? _snapshot;
    private SettingsEditSession? _session;
    private bool _suppressEvents;

    public event Action? PendingStateChanged;

    public CredentialsPane(ISettingsHostBridge bridge)
    {
        _strings = bridge.Strings;
        InitializeComponent();

        var paneTitle = LocalizedAppStrings.Render(_strings, "windows.settings.pane.credentials");
        PaneTitleText.Text = paneTitle;
        SettingsPaneHelpers.SetHelp(PaneTitleText, LocalizedAppStrings.Render(_strings, "windows.settings.credentials.intro"));
        SettingsPaneHelpers.ConfigurePaneScrollViewer(PaneScrollViewer, paneTitle);
        SettingsPaneHelpers.SetFeedback(FeedbackText, string.Empty, isWarningOrError: false);

        var defaultOpt = LocalizedAppStrings.Render(_strings, "windows.settings.common.default-option");
        var providerRisk = LocalizedAppStrings.Render(_strings, "windows.settings.credentials.provider-risk");
        var maskedRisk = LocalizedAppStrings.Render(_strings, "windows.settings.credentials.masked-risk");

        var (providerRow, providerCombo) = SettingsPaneHelpers.MakeComboRow(
            SettingsLocalizationModel.ResolveSettingTitle(_strings, "credentials.provider"),
            null,
            [
                new(null, defaultOpt),
                new("none", LocalizedAppStrings.Render(_strings, "windows.settings.credentials.provider-none")),
                new("oathtool", LocalizedAppStrings.Render(_strings, "windows.settings.credentials.provider-oathtool")),
                new("1password", LocalizedAppStrings.Render(_strings, "windows.settings.credentials.provider-1password")),
                new("bitwarden", LocalizedAppStrings.Render(_strings, "windows.settings.credentials.provider-bitwarden")),
                new("lastpass", LocalizedAppStrings.Render(_strings, "windows.settings.credentials.provider-lastpass")),
            ],
            v => StageString("credentials.provider", v ?? string.Empty));
        AutomationProperties.SetHelpText(providerCombo, providerRisk);
        _providerCombo = providerCombo;

        var (maskedRow, maskedToggle) = SettingsPaneHelpers.MakeToggleRow(
            _strings,
            SettingsLocalizationModel.ResolveSettingTitle(_strings, "credentials.requireMaskedInput"),
            null,
            maskedRisk,
            v => StageBool("credentials.requireMaskedInput", v),
            isWarningRisk: true);
        _requireMaskedToggle = maskedToggle;

        var originsHint = LocalizedAppStrings.Render(_strings, "windows.settings.credentials.origins-hint");
        var (originsRow, originsBox) = SettingsPaneHelpers.MakeTextRow(
            SettingsLocalizationModel.ResolveSettingTitle(_strings, "credentials.origins"),
            originsHint,
            LocalizedAppStrings.Render(_strings, "windows.settings.credentials.origins-placeholder"),
            StageOriginsMap,
            acceptsReturn: true);
        _originsBox = originsBox;

        SectionsPanel.Children.Add(SettingsPaneHelpers.MakeSectionCard(
            LocalizedAppStrings.Render(_strings, "windows.settings.credentials.vault-section"),
            null,
            SettingsPaneHelpers.MakeRiskText(providerRisk),
            providerRow, maskedRow, originsRow,
            SettingsPaneHelpers.MakeDisclosureText(originsHint)));

        var (oathRow, oathBox) = SettingsPaneHelpers.MakeTextRow(
            SettingsLocalizationModel.ResolveSettingTitle(_strings, "credentials.oathtoolBin"),
            null, string.Empty, v => StageString("credentials.oathtoolBin", v));
        _oathtoolBinBox = oathBox;

        var (opRow, opBox) = SettingsPaneHelpers.MakeTextRow(
            SettingsLocalizationModel.ResolveSettingTitle(_strings, "credentials.onePasswordBin"),
            null, string.Empty, v => StageString("credentials.onePasswordBin", v));
        _onePasswordBinBox = opBox;

        var (bwRow, bwBox) = SettingsPaneHelpers.MakeTextRow(
            SettingsLocalizationModel.ResolveSettingTitle(_strings, "credentials.bitwardenBin"),
            null, string.Empty, v => StageString("credentials.bitwardenBin", v));
        _bitwardenBinBox = bwBox;

        var (lpRow, lpBox) = SettingsPaneHelpers.MakeTextRow(
            SettingsLocalizationModel.ResolveSettingTitle(_strings, "credentials.lastpassBin"),
            null, string.Empty, v => StageString("credentials.lastpassBin", v));
        _lastpassBinBox = lpBox;

        SectionsPanel.Children.Add(SettingsPaneHelpers.MakeSectionCard(
            LocalizedAppStrings.Render(_strings, "windows.settings.credentials.binaries-section"),
            null,
            oathRow, opRow, bwRow, lpRow));

        var (capProvRow, capProvCombo) = SettingsPaneHelpers.MakeComboRow(
            SettingsLocalizationModel.ResolveSettingTitle(_strings, "credentials.captchaProvider"),
            null,
            [
                new(null, defaultOpt),
                new("2captcha", LocalizedAppStrings.Render(_strings, "windows.settings.credentials.captcha-2captcha")),
                new("capmonster", LocalizedAppStrings.Render(_strings, "windows.settings.credentials.captcha-capmonster")),
            ],
            v => StageString("credentials.captchaProvider", v ?? string.Empty));
        AutomationProperties.SetHelpText(capProvCombo, providerRisk);
        _captchaProviderCombo = capProvCombo;

        var (capBaseRow, capBaseBox) = SettingsPaneHelpers.MakeTextRow(
            SettingsLocalizationModel.ResolveSettingTitle(_strings, "credentials.captchaApiBase"),
            null, "https://api.2captcha.com", v => StageString("credentials.captchaApiBase", v));
        _captchaApiBaseBox = capBaseBox;

        var (capPollRow, capPollBox) = SettingsPaneHelpers.MakeTextRow(
            SettingsLocalizationModel.ResolveSettingTitle(_strings, "credentials.captchaPollMs"),
            null, "5000", v => StageInt("credentials.captchaPollMs", v), maxWidth: 200);
        _captchaPollMsBox = capPollBox;

        var (capTimeoutRow, capTimeoutBox) = SettingsPaneHelpers.MakeTextRow(
            SettingsLocalizationModel.ResolveSettingTitle(_strings, "credentials.captchaTimeoutMs"),
            null, "120000", v => StageInt("credentials.captchaTimeoutMs", v), maxWidth: 200);
        _captchaTimeoutMsBox = capTimeoutBox;

        SectionsPanel.Children.Add(SettingsPaneHelpers.MakeSectionCard(
            LocalizedAppStrings.Render(_strings, "windows.settings.credentials.captcha-section"),
            null,
            SettingsPaneHelpers.MakeRiskText(providerRisk),
            capProvRow, capBaseRow, capPollRow, capTimeoutRow));

        _secretNamesEditor = new StringListEditorControl(
            _strings,
            SettingsLocalizationModel.ResolveSettingTitle(_strings, "credentials.nativeSecretNames"),
            LocalizedAppStrings.Render(_strings, "windows.settings.credentials.native-names-desc"),
            LocalizedAppStrings.Render(_strings, "windows.settings.common.add-placeholder"),
            LocalizedAppStrings.Render(_strings, "sites.button.add"),
            LocalizedAppStrings.Render(_strings, "windows.settings.common.list-empty"),
            null,
            (item, cur) => StageListAdd("credentials.nativeSecretNames", cur, item),
            (item, cur) => StageListRemove("credentials.nativeSecretNames", cur, item));
        SectionsPanel.Children.Add(_secretNamesEditor.RootCard);

        _secretsPresencePanel = new StackPanel { Spacing = 6 };
        SectionsPanel.Children.Add(SettingsPaneHelpers.MakeSectionCard(
            LocalizedAppStrings.Render(_strings, "windows.settings.credentials.secrets-section"),
            null,
            SettingsPaneHelpers.MakeDisclosureText(LocalizedAppStrings.Render(_strings, "windows.settings.credentials.secrets-presence-note")),
            _secretsPresencePanel));
        foreach (var box in new[] { _originsBox, _oathtoolBinBox, _onePasswordBinBox, _bitwardenBinBox, _lastpassBinBox, _captchaApiBaseBox, _captchaPollMsBox, _captchaTimeoutMsBox })
        {
            SettingsPaneHelpers.TrackDraft(box, () => PendingStateChanged?.Invoke());
        }
    }

    public void BindState(SettingsHostSnapshot snapshot, SettingsEditSession session)
    {
        _snapshot = snapshot;
        _session = session;
        _suppressEvents = true;
        try
        {
            var canEdit = !snapshot.IsConfigReadOnly && !snapshot.IsFallbackRead;
            var proposed = session.BuildProposedSettings();

            SettingsPaneHelpers.SelectComboOption(_providerCombo, proposed.Settings.TryGetValue("credentials.provider", out var prov) ? prov.StringValue : null);
            _requireMaskedToggle.IsOn = SettingsPaneHelpers.GetBoolSetting(proposed, "credentials.requireMaskedInput", fallback: true);
            SettingsPaneHelpers.SetBoundText(_originsBox, FormatOriginsMap(proposed));
            SettingsPaneHelpers.SetBoundText(_oathtoolBinBox, SettingsPaneHelpers.GetStringSetting(proposed, "credentials.oathtoolBin"));
            SettingsPaneHelpers.SetBoundText(_onePasswordBinBox, SettingsPaneHelpers.GetStringSetting(proposed, "credentials.onePasswordBin"));
            SettingsPaneHelpers.SetBoundText(_bitwardenBinBox, SettingsPaneHelpers.GetStringSetting(proposed, "credentials.bitwardenBin"));
            SettingsPaneHelpers.SetBoundText(_lastpassBinBox, SettingsPaneHelpers.GetStringSetting(proposed, "credentials.lastpassBin"));
            SettingsPaneHelpers.SelectComboOption(_captchaProviderCombo, proposed.Settings.TryGetValue("credentials.captchaProvider", out var cp) ? cp.StringValue : null);
            SettingsPaneHelpers.SetBoundText(_captchaApiBaseBox, SettingsPaneHelpers.GetStringSetting(proposed, "credentials.captchaApiBase"));
            SettingsPaneHelpers.SetBoundText(_captchaPollMsBox, SettingsPaneHelpers.GetIntSettingText(proposed, "credentials.captchaPollMs"));
            SettingsPaneHelpers.SetBoundText(_captchaTimeoutMsBox, SettingsPaneHelpers.GetIntSettingText(proposed, "credentials.captchaTimeoutMs"));

            _providerCombo.IsEnabled = canEdit;
            _requireMaskedToggle.IsEnabled = canEdit;
            _originsBox.IsEnabled = canEdit;
            _oathtoolBinBox.IsEnabled = canEdit;
            _onePasswordBinBox.IsEnabled = canEdit;
            _bitwardenBinBox.IsEnabled = canEdit;
            _lastpassBinBox.IsEnabled = canEdit;
            _captchaProviderCombo.IsEnabled = canEdit;
            _captchaApiBaseBox.IsEnabled = canEdit;
            _captchaPollMsBox.IsEnabled = canEdit;
            _captchaTimeoutMsBox.IsEnabled = canEdit;

            _secretNamesEditor.Bind(SettingsPaneHelpers.GetStringListSetting(proposed, "credentials.nativeSecretNames"), canEdit);
            BindSecretPresenceRows(snapshot);
        }
        finally { _suppressEvents = false; }
    }

    private void BindSecretPresenceRows(SettingsHostSnapshot snapshot)
    {
        // H3 invariant: display ONLY "set" / "not set" when EffectiveRecord is live,
        // or localized "unknown" when the service is stopped (EffectiveRecord == null).
        _secretsPresencePanel.Children.Clear();
        var secretSettingIds = new[] { "credentials.oathtoolSeeds", "credentials.captchaApiKey" };
        foreach (var id in secretSettingIds)
        {
            string statusText;
            if (snapshot.EffectiveRecord is null)
            {
                statusText = LocalizedAppStrings.Render(_strings, "windows.settings.credentials.value-unknown");
            }
            else
            {
                var isSet = snapshot.EffectiveRecord.Entries.TryGetValue(id, out var entry) && entry.IsSet == true;
                var statusKey = SettingsWindowModel.FormatCredentialPresence(isSet) == "set"
                    ? "windows.settings.advanced.value-set"
                    : "windows.settings.advanced.value-not-set";
                statusText = LocalizedAppStrings.Render(_strings, statusKey);
            }

            var line = LocalizedAppStrings.Render(
                _strings,
                "windows.settings.credentials.status-format",
                new Dictionary<string, string>(StringComparer.Ordinal)
                {
                    ["name"] = SettingsLocalizationModel.ResolveSettingTitle(_strings, id),
                    ["status"] = statusText,
                });
            _secretsPresencePanel.Children.Add(SettingsUiHelpers.MakeFlatRow(new TextBlock
            {
                Text = line,
                Style = SettingsUiHelpers.ResolveStyle("BodyStrongTextBlockStyle"),
                TextWrapping = TextWrapping.Wrap,
            }));
        }
    }

    private static string FormatOriginsMap(DaemonSettings proposed)
    {
        if (!proposed.Settings.TryGetValue("credentials.origins", out var val) || val.OriginMapValue is null || val.OriginMapValue.Count == 0)
            return string.Empty;
        return string.Join(
            Environment.NewLine,
            val.OriginMapValue
                .OrderBy(kv => kv.Key, StringComparer.Ordinal)
                .Select(kv => $"{kv.Key}={string.Join(" ", kv.Value)}"));
    }

    private void StageOriginsMap(string raw)
    {
        if (_suppressEvents || _session is null || _snapshot is null || _snapshot.IsConfigReadOnly || _snapshot.IsFallbackRead) return;
        var trimmed = raw.Trim();
        if (trimmed.Length == 0)
        {
            var reset = _session.StageResetSettingToDefault("credentials.origins");
            SettingsPaneHelpers.SetFeedback(FeedbackText, reset.Accepted ? string.Empty : SettingsLocalizationModel.FormatUserFacingError(_strings, reset.ErrorCode), isWarningOrError: !reset.Accepted);
            if (reset.Accepted) PendingStateChanged?.Invoke();
            return;
        }

        var map = new Dictionary<string, IReadOnlyList<string>>(StringComparer.Ordinal);
        var lines = trimmed.Split(['\r', '\n'], StringSplitOptions.RemoveEmptyEntries);
        foreach (var line in lines)
        {
            var eq = line.IndexOf('=');
            if (eq <= 0 || eq >= line.Length - 1)
            {
                SettingsPaneHelpers.SetFeedback(FeedbackText, SettingsLocalizationModel.FormatUserFacingError(_strings, "invalid-account"), isWarningOrError: true);
                return;
            }
            var account = line[..eq].Trim();
            var origins = line[(eq + 1)..]
                .Split([' ', ',', ';'], StringSplitOptions.RemoveEmptyEntries)
                .Select(s => s.Trim())
                .Where(s => s.Length > 0)
                .ToList();
            if (account.Length == 0 || origins.Count == 0)
            {
                SettingsPaneHelpers.SetFeedback(FeedbackText, SettingsLocalizationModel.FormatUserFacingError(_strings, "invalid-scope-origin"), isWarningOrError: true);
                return;
            }
            map[account] = origins;
        }

        var res = _session.StageSetting("credentials.origins", SettingValue.FromOriginMap(map));
        SettingsPaneHelpers.SetFeedback(FeedbackText, res.Accepted ? string.Empty : SettingsLocalizationModel.FormatUserFacingError(_strings, res.ErrorCode), isWarningOrError: !res.Accepted);
        if (res.Accepted) PendingStateChanged?.Invoke();
    }

    private void StageBool(string id, bool value)
    {
        if (_suppressEvents || _session is null || _snapshot is null || _snapshot.IsConfigReadOnly || _snapshot.IsFallbackRead) return;
        var res = _session.StageSetting(id, SettingValue.FromBool(value));
        SettingsPaneHelpers.SetFeedback(FeedbackText, res.Accepted ? string.Empty : SettingsLocalizationModel.FormatUserFacingError(_strings, res.ErrorCode), isWarningOrError: !res.Accepted);
        if (res.Accepted) PendingStateChanged?.Invoke();
    }

    private void StageString(string id, string raw)
    {
        if (_suppressEvents || _session is null || _snapshot is null || _snapshot.IsConfigReadOnly || _snapshot.IsFallbackRead) return;
        var res = SettingsPaneHelpers.StageOptionalString(_session, id, raw);
        SettingsPaneHelpers.SetFeedback(FeedbackText, res.Accepted ? string.Empty : SettingsLocalizationModel.FormatUserFacingError(_strings, res.ErrorCode), isWarningOrError: !res.Accepted);
        if (res.Accepted) PendingStateChanged?.Invoke();
    }

    private void StageInt(string id, string raw)
    {
        if (_suppressEvents || _session is null || _snapshot is null || _snapshot.IsConfigReadOnly || _snapshot.IsFallbackRead) return;
        var res = SettingsPaneHelpers.StageOptionalInt(_session, id, raw);
        SettingsPaneHelpers.SetFeedback(FeedbackText, res.Accepted ? string.Empty : SettingsLocalizationModel.FormatUserFacingError(_strings, res.ErrorCode), isWarningOrError: !res.Accepted);
        if (res.Accepted) PendingStateChanged?.Invoke();
    }

    private (bool Accepted, string? ErrorCode) StageListAdd(string settingId, IReadOnlyList<string> cur, string candidate)
    {
        if (_session is null || _snapshot is null) return (false, "generic");
        if (cur.Contains(candidate, StringComparer.Ordinal)) return (false, "duplicate-item");
        var res = _session.StageSetting(settingId, SettingValue.FromStringList(cur.Append(candidate).ToList()));
        if (!res.Accepted) return (false, res.ErrorCode);
        BindState(_snapshot, _session);
        PendingStateChanged?.Invoke();
        return (true, null);
    }

    private (bool Accepted, string? ErrorCode) StageListRemove(string settingId, IReadOnlyList<string> cur, string item)
    {
        if (_session is null || _snapshot is null) return (false, "generic");
        var next = cur.Where(v => !string.Equals(v, item, StringComparison.Ordinal)).ToList();
        var res = next.Count == 0
            ? _session.StageResetSettingToDefault(settingId)
            : _session.StageSetting(settingId, SettingValue.FromStringList(next));
        if (!res.Accepted) return (false, res.ErrorCode);
        BindState(_snapshot, _session);
        PendingStateChanged?.Invoke();
        return (true, null);
    }
}
