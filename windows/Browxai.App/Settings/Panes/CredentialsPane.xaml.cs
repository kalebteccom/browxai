#nullable enable

using System;
using System.Collections.Generic;
using System.Linq;
using Browxai.App.Host;
using Browxai.Core;
using Microsoft.UI.Xaml.Controls;

namespace Browxai.App.Settings.Panes;

/// <summary>
/// WinUI 3 Settings &gt; Credentials pane (RFC 0023 H3 / RFC 0028 W3c2, S9/S16):
/// Vault provider, origins map, provider binaries, captcha settings, masked-input guard,
/// native secret names, and strictly H3 <c>"set"</c> / <c>"not set"</c> presence rows for
/// hard-line secrets (never displaying secret values or writing hard-line keys).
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

        PaneTitleText.Text = LocalizedAppStrings.Render(_strings, "windows.settings.pane.credentials");
        PaneIntroText.Text = LocalizedAppStrings.Render(_strings, "windows.settings.credentials.intro");

        var defaultOpt = LocalizedAppStrings.Render(_strings, "windows.settings.common.default-option");
        var providerRisk = LocalizedAppStrings.Render(_strings, "windows.settings.credentials.provider-risk");

        var (providerRow, providerCombo) = SettingsPaneHelpers.MakeComboRow(
            SettingsLocalizationModel.ResolveSettingTitle(_strings, "credentials.provider"),
            null,
            providerRisk,
            [
                new(null, defaultOpt),
                new("none", "none"),
                new("oathtool", "oathtool"),
                new("1password", "1password"),
                new("bitwarden", "bitwarden"),
                new("lastpass", "lastpass"),
            ],
            v => StageString("credentials.provider", v ?? string.Empty),
            isWarningRisk: true);
        _providerCombo = providerCombo;

        var (maskedRow, maskedToggle) = SettingsPaneHelpers.MakeToggleRow(
            _strings,
            SettingsLocalizationModel.ResolveSettingTitle(_strings, "credentials.requireMaskedInput"),
            null,
            LocalizedAppStrings.Render(_strings, "windows.settings.credentials.masked-risk"),
            v => StageBool("credentials.requireMaskedInput", v),
            isWarningRisk: true);
        _requireMaskedToggle = maskedToggle;

        var (originsRow, originsBox) = SettingsPaneHelpers.MakeTextRow(
            SettingsLocalizationModel.ResolveSettingTitle(_strings, "credentials.origins"),
            LocalizedAppStrings.Render(_strings, "windows.settings.credentials.origins-hint"),
            "account=https://example.com",
            providerRisk,
            StageOriginsMap,
            isWarningRisk: true,
            acceptsReturn: true);
        _originsBox = originsBox;

        SectionsPanel.Children.Add(SettingsPaneHelpers.MakeSectionCard(
            LocalizedAppStrings.Render(_strings, "windows.settings.credentials.vault-section"),
            null,
            providerRow, maskedRow, originsRow));

        var (oathRow, oathBox) = SettingsPaneHelpers.MakeTextRow(
            SettingsLocalizationModel.ResolveSettingTitle(_strings, "credentials.oathtoolBin"),
            null, string.Empty, providerRisk, v => StageString("credentials.oathtoolBin", v));
        _oathtoolBinBox = oathBox;

        var (opRow, opBox) = SettingsPaneHelpers.MakeTextRow(
            SettingsLocalizationModel.ResolveSettingTitle(_strings, "credentials.onePasswordBin"),
            null, string.Empty, providerRisk, v => StageString("credentials.onePasswordBin", v));
        _onePasswordBinBox = opBox;

        var (bwRow, bwBox) = SettingsPaneHelpers.MakeTextRow(
            SettingsLocalizationModel.ResolveSettingTitle(_strings, "credentials.bitwardenBin"),
            null, string.Empty, providerRisk, v => StageString("credentials.bitwardenBin", v));
        _bitwardenBinBox = bwBox;

        var (lpRow, lpBox) = SettingsPaneHelpers.MakeTextRow(
            SettingsLocalizationModel.ResolveSettingTitle(_strings, "credentials.lastpassBin"),
            null, string.Empty, providerRisk, v => StageString("credentials.lastpassBin", v));
        _lastpassBinBox = lpBox;

        SectionsPanel.Children.Add(SettingsPaneHelpers.MakeSectionCard(
            LocalizedAppStrings.Render(_strings, "windows.settings.credentials.binaries-section"),
            null,
            oathRow, opRow, bwRow, lpRow));

        var (capProvRow, capProvCombo) = SettingsPaneHelpers.MakeComboRow(
            SettingsLocalizationModel.ResolveSettingTitle(_strings, "credentials.captchaProvider"),
            null,
            providerRisk,
            [new(null, defaultOpt), new("2captcha", "2captcha"), new("capmonster", "capmonster")],
            v => StageString("credentials.captchaProvider", v ?? string.Empty),
            isWarningRisk: true);
        _captchaProviderCombo = capProvCombo;

        var (capBaseRow, capBaseBox) = SettingsPaneHelpers.MakeTextRow(
            SettingsLocalizationModel.ResolveSettingTitle(_strings, "credentials.captchaApiBase"),
            null, "https://api.2captcha.com", providerRisk, v => StageString("credentials.captchaApiBase", v));
        _captchaApiBaseBox = capBaseBox;

        var (capPollRow, capPollBox) = SettingsPaneHelpers.MakeTextRow(
            SettingsLocalizationModel.ResolveSettingTitle(_strings, "credentials.captchaPollMs"),
            null, "5000", null, v => StageInt("credentials.captchaPollMs", v), maxWidth: 200);
        _captchaPollMsBox = capPollBox;

        var (capTimeoutRow, capTimeoutBox) = SettingsPaneHelpers.MakeTextRow(
            SettingsLocalizationModel.ResolveSettingTitle(_strings, "credentials.captchaTimeoutMs"),
            null, "120000", null, v => StageInt("credentials.captchaTimeoutMs", v), maxWidth: 200);
        _captchaTimeoutMsBox = capTimeoutBox;

        SectionsPanel.Children.Add(SettingsPaneHelpers.MakeSectionCard(
            LocalizedAppStrings.Render(_strings, "windows.settings.credentials.captcha-section"),
            null,
            capProvRow, capBaseRow, capPollRow, capTimeoutRow));

        _secretNamesEditor = new StringListEditorControl(
            _strings,
            SettingsLocalizationModel.ResolveSettingTitle(_strings, "credentials.nativeSecretNames"),
            LocalizedAppStrings.Render(_strings, "windows.settings.credentials.secrets-note"),
            LocalizedAppStrings.Render(_strings, "windows.settings.common.add-placeholder"),
            LocalizedAppStrings.Render(_strings, "sites.button.add"),
            LocalizedAppStrings.Render(_strings, "windows.settings.common.list-empty"),
            providerRisk,
            (item, cur) => StageListAdd("credentials.nativeSecretNames", cur, item),
            (item, cur) => StageListRemove("credentials.nativeSecretNames", cur, item),
            isWarningRisk: true);
        SectionsPanel.Children.Add(_secretNamesEditor.RootCard);

        _secretsPresencePanel = new StackPanel { Spacing = 6 };
        SectionsPanel.Children.Add(SettingsPaneHelpers.MakeSectionCard(
            LocalizedAppStrings.Render(_strings, "windows.settings.credentials.secrets-section"),
            LocalizedAppStrings.Render(_strings, "windows.settings.credentials.secrets-note"),
            _secretsPresencePanel));
    }

    public void BindState(SettingsHostSnapshot snapshot, SettingsEditSession session)
    {
        _snapshot = snapshot;
        _session = session;
        _suppressEvents = true;
        try
        {
            FeedbackText.Text = string.Empty;
            var canEdit = !snapshot.IsConfigReadOnly && !snapshot.IsFallbackRead;
            var proposed = session.BuildProposedSettings();

            SettingsPaneHelpers.SelectComboOption(_providerCombo, proposed.Settings.TryGetValue("credentials.provider", out var prov) ? prov.StringValue : null);
            _requireMaskedToggle.IsOn = SettingsPaneHelpers.GetBoolSetting(proposed, "credentials.requireMaskedInput", fallback: true);
            _originsBox.Text = FormatOriginsMap(proposed);
            _oathtoolBinBox.Text = SettingsPaneHelpers.GetStringSetting(proposed, "credentials.oathtoolBin");
            _onePasswordBinBox.Text = SettingsPaneHelpers.GetStringSetting(proposed, "credentials.onePasswordBin");
            _bitwardenBinBox.Text = SettingsPaneHelpers.GetStringSetting(proposed, "credentials.bitwardenBin");
            _lastpassBinBox.Text = SettingsPaneHelpers.GetStringSetting(proposed, "credentials.lastpassBin");
            SettingsPaneHelpers.SelectComboOption(_captchaProviderCombo, proposed.Settings.TryGetValue("credentials.captchaProvider", out var cp) ? cp.StringValue : null);
            _captchaApiBaseBox.Text = SettingsPaneHelpers.GetStringSetting(proposed, "credentials.captchaApiBase");
            _captchaPollMsBox.Text = SettingsPaneHelpers.GetIntSettingText(proposed, "credentials.captchaPollMs");
            _captchaTimeoutMsBox.Text = SettingsPaneHelpers.GetIntSettingText(proposed, "credentials.captchaTimeoutMs");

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
        // H3 invariant: display ONLY "set" / "not set" for hard-line secrets (NEVER values!).
        _secretsPresencePanel.Children.Clear();
        var secretSettingIds = new[] { "credentials.oathtoolSeeds", "credentials.captchaApiKey" };
        foreach (var id in secretSettingIds)
        {
            var isSet = snapshot.EffectiveRecord is not null
                && snapshot.EffectiveRecord.Entries.TryGetValue(id, out var entry)
                && entry.IsSet == true;
            var statusKey = SettingsWindowModel.FormatCredentialPresence(isSet) == "set"
                ? "windows.settings.advanced.value-set"
                : "windows.settings.advanced.value-not-set";
            var line = LocalizedAppStrings.Render(
                _strings,
                "windows.settings.credentials.status-format",
                new Dictionary<string, string>(StringComparer.Ordinal)
                {
                    ["name"] = SettingsLocalizationModel.ResolveSettingTitle(_strings, id),
                    ["status"] = LocalizedAppStrings.Render(_strings, statusKey),
                });
            _secretsPresencePanel.Children.Add(SettingsUiHelpers.MakeFlatCard(new TextBlock
            {
                Text = line,
                Style = SettingsUiHelpers.ResolveStyle("BodyStrongTextBlockStyle"),
                TextWrapping = Microsoft.UI.Xaml.TextWrapping.Wrap,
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
            FeedbackText.Text = reset.Accepted ? string.Empty : SettingsLocalizationModel.FormatUserFacingError(_strings, reset.ErrorCode);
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
                FeedbackText.Text = SettingsLocalizationModel.FormatUserFacingError(_strings, "invalid-account");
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
                FeedbackText.Text = SettingsLocalizationModel.FormatUserFacingError(_strings, "invalid-scope-origin");
                return;
            }
            map[account] = origins;
        }

        var res = _session.StageSetting("credentials.origins", SettingValue.FromOriginMap(map));
        FeedbackText.Text = res.Accepted ? string.Empty : SettingsLocalizationModel.FormatUserFacingError(_strings, res.ErrorCode);
        if (res.Accepted) PendingStateChanged?.Invoke();
    }

    private void StageBool(string id, bool value)
    {
        if (_suppressEvents || _session is null || _snapshot is null || _snapshot.IsConfigReadOnly || _snapshot.IsFallbackRead) return;
        var res = _session.StageSetting(id, SettingValue.FromBool(value));
        FeedbackText.Text = res.Accepted ? string.Empty : SettingsLocalizationModel.FormatUserFacingError(_strings, res.ErrorCode);
        if (res.Accepted) PendingStateChanged?.Invoke();
    }

    private void StageString(string id, string raw)
    {
        if (_suppressEvents || _session is null || _snapshot is null || _snapshot.IsConfigReadOnly || _snapshot.IsFallbackRead) return;
        var res = SettingsPaneHelpers.StageOptionalString(_session, id, raw);
        FeedbackText.Text = res.Accepted ? string.Empty : SettingsLocalizationModel.FormatUserFacingError(_strings, res.ErrorCode);
        if (res.Accepted) PendingStateChanged?.Invoke();
    }

    private void StageInt(string id, string raw)
    {
        if (_suppressEvents || _session is null || _snapshot is null || _snapshot.IsConfigReadOnly || _snapshot.IsFallbackRead) return;
        var res = SettingsPaneHelpers.StageOptionalInt(_session, id, raw);
        FeedbackText.Text = res.Accepted ? string.Empty : SettingsLocalizationModel.FormatUserFacingError(_strings, res.ErrorCode);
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
