#nullable enable

using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;

namespace Browxai.Core;

/// <summary>
/// Centralized EN/ES (<c>tú</c>) localization helpers for W3 Settings:
/// - Maps all 93 Settable/HardLine <see cref="SettingsRegistry"/> IDs to catalog title keys (zero English leaks).
/// - Renders setting values in plain human words (zero raw JSON).
/// - Maps every internal error/warning code to a plain user-facing sentence saying what happened and what to do (zero raw kebab-case codes).
/// - Builds specific 1-sentence widening risk explanations and plain-language seal posture copy.
/// </summary>
public static class SettingsLocalizationModel
{
    public static readonly IReadOnlyDictionary<string, string> SettingTitleCatalogKeys =
        new Dictionary<string, string>(StringComparer.Ordinal)
        {
            ["capabilities.enabled"] = "windows.settings.title.capabilities-enabled",
            ["approvals.confirmRequired"] = "windows.settings.title.approvals-confirm-required",
            ["sites.allowedOrigins"] = "windows.settings.title.sites-allowed-origins",
            ["sites.blockedOrigins"] = "windows.settings.title.sites-blocked-origins",
            ["sites.extraSchemes"] = "windows.settings.title.sites-extra-schemes",
            ["browser.disableWebSecurity"] = "windows.settings.title.browser-disable-web-security",
            ["browser.chromiumSandbox"] = "windows.settings.title.browser-chromium-sandbox",
            ["tools.plugins"] = "windows.settings.title.tools-plugins",
            ["advanced.configReadonly"] = "windows.settings.title.advanced-config-readonly",
            ["browser.engine"] = "windows.settings.title.browser-engine",
            ["browser.channel"] = "windows.settings.title.browser-channel",
            ["browser.firefoxChannel"] = "windows.settings.title.browser-firefox-channel",
            ["browser.headless"] = "windows.settings.title.browser-headless",
            ["browser.automationSwitch"] = "windows.settings.title.browser-automation-switch",
            ["browser.testAttributes"] = "windows.settings.title.browser-test-attributes",
            ["browser.hideOverlaySelectors"] = "windows.settings.title.browser-hide-overlay-selectors",
            ["browser.actionTimeoutMs"] = "windows.settings.title.browser-action-timeout-ms",
            ["browser.defaultDevice"] = "windows.settings.title.browser-default-device",
            ["browser.defaultViewport"] = "windows.settings.title.browser-default-viewport",
            ["tools.extractStrict"] = "windows.settings.title.tools-extract-strict",
            ["tools.toolList"] = "windows.settings.title.tools-tool-list",
            ["tools.toolProfile"] = "windows.settings.title.tools-tool-profile",
            ["storage.workspace"] = "windows.settings.title.storage-workspace",
            ["storage.defaultProfile"] = "windows.settings.title.storage-default-profile",
            ["storage.extensionsDir"] = "windows.settings.title.storage-extensions-dir",
            ["diagnostics.retentionDays"] = "windows.settings.title.diagnostics-retention-days",
            ["attach.cdpEndpoint"] = "windows.settings.title.attach-cdp-endpoint",
            ["attach.claimExisting"] = "windows.settings.title.attach-claim-existing",
            ["attach.poolMax"] = "windows.settings.title.attach-pool-max",
            ["attach.leaseTtlMs"] = "windows.settings.title.attach-lease-ttl-ms",
            ["desktop.apps"] = "windows.settings.title.desktop-apps",
            ["desktop.permaban"] = "windows.settings.title.desktop-permaban",
            ["desktop.defaultApp"] = "windows.settings.title.desktop-default-app",
            ["desktop.axTreeApps"] = "windows.settings.title.desktop-ax-tree-apps",
            ["desktop.axEnhancedApps"] = "windows.settings.title.desktop-ax-enhanced-apps",
            ["desktop.quitOnClose"] = "windows.settings.title.desktop-quit-on-close",
            ["desktop.humanIdleMs"] = "windows.settings.title.desktop-human-idle-ms",
            ["desktop.maxInputsPerSecond"] = "windows.settings.title.desktop-max-inputs-per-second",
            ["desktop.maxInputs"] = "windows.settings.title.desktop-max-inputs",
            ["desktop.maxLaunches"] = "windows.settings.title.desktop-max-launches",
            ["desktop.maxFocus"] = "windows.settings.title.desktop-max-focus",
            ["desktop.maxNodes"] = "windows.settings.title.desktop-max-nodes",
            ["desktop.maxSnapshotMs"] = "windows.settings.title.desktop-max-snapshot-ms",
            ["phones.iosTarget"] = "windows.settings.title.phones-ios-target",
            ["phones.iosDevice"] = "windows.settings.title.phones-ios-device",
            ["phones.iosAppId"] = "windows.settings.title.phones-ios-app-id",
            ["phones.iosAppPath"] = "windows.settings.title.phones-ios-app-path",
            ["phones.iosWdaUrl"] = "windows.settings.title.phones-ios-wda-url",
            ["phones.iosDeviceAllowlist"] = "windows.settings.title.phones-ios-device-allowlist",
            ["phones.iosDeviceApps"] = "windows.settings.title.phones-ios-device-apps",
            ["phones.iosDeviceUrlSchemes"] = "windows.settings.title.phones-ios-device-url-schemes",
            ["phones.iosDeviceMaxInstalls"] = "windows.settings.title.phones-ios-device-max-installs",
            ["phones.iosDeviceMaxLaunches"] = "windows.settings.title.phones-ios-device-max-launches",
            ["phones.iosDeviceMaxDeepLinks"] = "windows.settings.title.phones-ios-device-max-deep-links",
            ["phones.iosDeviceMaxInputs"] = "windows.settings.title.phones-ios-device-max-inputs",
            ["phones.iosDeviceMaxInputsPerSecond"] = "windows.settings.title.phones-ios-device-max-inputs-per-second",
            ["phones.androidAppSerial"] = "windows.settings.title.phones-android-app-serial",
            ["attach.androidSerial"] = "windows.settings.title.attach-android-serial",
            ["phones.androidDeviceAllowlist"] = "windows.settings.title.phones-android-device-allowlist",
            ["phones.androidDeviceApps"] = "windows.settings.title.phones-android-device-apps",
            ["phones.androidAppId"] = "windows.settings.title.phones-android-app-id",
            ["phones.androidDeviceUrlSchemes"] = "windows.settings.title.phones-android-device-url-schemes",
            ["phones.androidDeviceMaxInstalls"] = "windows.settings.title.phones-android-device-max-installs",
            ["phones.androidDeviceMaxLaunches"] = "windows.settings.title.phones-android-device-max-launches",
            ["phones.androidDeviceMaxDeepLinks"] = "windows.settings.title.phones-android-device-max-deep-links",
            ["phones.androidDeviceMaxInputs"] = "windows.settings.title.phones-android-device-max-inputs",
            ["phones.androidDeviceMaxInputsPerSecond"] = "windows.settings.title.phones-android-device-max-inputs-per-second",
            ["attach.androidWebviewApp"] = "windows.settings.title.attach-android-webview-app",
            ["attach.androidTargetId"] = "windows.settings.title.attach-android-target-id",
            ["attach.androidTargetUrl"] = "windows.settings.title.attach-android-target-url",
            ["credentials.requireMaskedInput"] = "windows.settings.title.credentials-require-masked-input",
            ["credentials.provider"] = "windows.settings.title.credentials-provider",
            ["credentials.origins"] = "windows.settings.title.credentials-origins",
            ["credentials.oathtoolBin"] = "windows.settings.title.credentials-oathtool-bin",
            ["credentials.onePasswordBin"] = "windows.settings.title.credentials-one-password-bin",
            ["credentials.bitwardenBin"] = "windows.settings.title.credentials-bitwarden-bin",
            ["credentials.lastpassBin"] = "windows.settings.title.credentials-lastpass-bin",
            ["credentials.captchaProvider"] = "windows.settings.title.credentials-captcha-provider",
            ["credentials.captchaApiBase"] = "windows.settings.title.credentials-captcha-api-base",
            ["credentials.captchaPollMs"] = "windows.settings.title.credentials-captcha-poll-ms",
            ["credentials.captchaTimeoutMs"] = "windows.settings.title.credentials-captcha-timeout-ms",
            ["credentials.nativeSecretNames"] = "windows.settings.title.credentials-native-secret-names",
            ["credentials.oathtoolSeeds"] = "windows.settings.title.credentials-oathtool-seeds",
            ["credentials.captchaApiKey"] = "windows.settings.title.credentials-captcha-api-key",
            ["launcher.socket"] = "windows.settings.title.launcher-socket",
            ["launcher.operatorSocket"] = "windows.settings.title.launcher-operator-socket",
            ["launcher.operatorToken"] = "windows.settings.title.launcher-operator-token",
            ["trust.desktopHelperSocket"] = "windows.settings.title.trust-desktop-helper-socket",
            ["trust.desktopHelperPath"] = "windows.settings.title.trust-desktop-helper-path",
            ["trust.desktopHelperDir"] = "windows.settings.title.trust-desktop-helper-dir",
            ["trust.desktopHelperPipe"] = "windows.settings.title.trust-desktop-helper-pipe",
            ["trust.desktopHelperAllowUnsignedPeer"] = "windows.settings.title.trust-desktop-helper-allow-unsigned-peer",
            ["trust.androidPinchDexPath"] = "windows.settings.title.trust-android-pinch-dex-path",
        };

    public static string ResolveSettingTitle(AppStrings strings, string settingId, string? fallbackTitle = null)
    {
        ArgumentNullException.ThrowIfNull(strings);
        if (SettingTitleCatalogKeys.TryGetValue(settingId, out var key))
        {
            return strings.Text(key);
        }
        return OperatorPromptModel.SanitizeOneLine(fallbackTitle ?? settingId, 120);
    }

    public static string FormatSettingValueForUser(
        AppStrings strings,
        SettingSpec? spec,
        SettingValue? value,
        bool redacted)
    {
        ArgumentNullException.ThrowIfNull(strings);
        if (redacted)
        {
            return value is not null
                ? strings.Text("windows.settings.advanced.value-set")
                : strings.Text("windows.settings.advanced.value-not-set");
        }
        if (value is null)
        {
            return strings.Text("settings-write.source.default");
        }
        return value.Kind switch
        {
            SettingValueKind.Bool => value.BoolValue
                ? strings.Text("tray.a11y.toggle-on")
                : strings.Text("tray.a11y.toggle-off"),
            SettingValueKind.Int => value.IntValue.ToString(CultureInfo.CurrentCulture),
            SettingValueKind.String => string.IsNullOrWhiteSpace(value.StringValue)
                ? strings.Text("settings-write.sheet.empty-value")
                : OperatorPromptModel.SanitizeOneLine(value.StringValue, 200),
            SettingValueKind.StringList => value.StringListValue is { Count: > 0 }
                ? string.Join(", ", value.StringListValue.Select(v => FormatListElement(strings, spec?.Id, v)))
                : strings.Text("settings-write.sheet.empty-value"),
            SettingValueKind.Viewport => $"{value.ViewportWidth} x {value.ViewportHeight}",
            SettingValueKind.OriginMap => value.OriginMapValue is { Count: > 0 }
                ? string.Join(", ", value.OriginMapValue.Keys.OrderBy(k => k, StringComparer.Ordinal).Select(k => OperatorPromptModel.SanitizeOneLine(k, 80)))
                : strings.Text("settings-write.sheet.empty-value"),
            _ => strings.Text("settings-write.source.default"),
        };
    }

    public static readonly IReadOnlyDictionary<string, (string TitleKey, string DescKey)> CapabilityCatalogKeys =
        new Dictionary<string, (string TitleKey, string DescKey)>(StringComparer.Ordinal)
        {
            ["read"] = ("windows.settings.cap.read.title", "windows.settings.cap.read.desc"),
            ["navigation"] = ("windows.settings.cap.navigation.title", "windows.settings.cap.navigation.desc"),
            ["action"] = ("windows.settings.cap.action.title", "windows.settings.cap.action.desc"),
            ["human"] = ("windows.settings.cap.human.title", "windows.settings.cap.human.desc"),
            ["eval"] = ("windows.settings.cap.eval.title", "windows.settings.cap.eval.desc"),
            ["byob-attach"] = ("windows.settings.cap.byob-attach.title", "windows.settings.cap.byob-attach.desc"),
            ["file-io"] = ("windows.settings.cap.file-io.title", "windows.settings.cap.file-io.desc"),
            ["network-body"] = ("windows.settings.cap.network-body.title", "windows.settings.cap.network-body.desc"),
            ["clipboard"] = ("windows.settings.cap.clipboard.title", "windows.settings.cap.clipboard.desc"),
            ["secrets"] = ("windows.settings.cap.secrets.title", "windows.settings.cap.secrets.desc"),
            ["extensions"] = ("windows.settings.cap.extensions.title", "windows.settings.cap.extensions.desc"),
            ["stealth"] = ("windows.settings.cap.stealth.title", "windows.settings.cap.stealth.desc"),
            ["device-emulation"] = ("windows.settings.cap.device-emulation.title", "windows.settings.cap.device-emulation.desc"),
            ["diagnostics"] = ("windows.settings.cap.diagnostics.title", "windows.settings.cap.diagnostics.desc"),
            ["canvas"] = ("windows.settings.cap.canvas.title", "windows.settings.cap.canvas.desc"),
            ["replay"] = ("windows.settings.cap.replay.title", "windows.settings.cap.replay.desc"),
            ["native-device"] = ("windows.settings.cap.native-device.title", "windows.settings.cap.native-device.desc"),
            ["native-desktop"] = ("windows.settings.cap.native-desktop.title", "windows.settings.cap.native-desktop.desc"),
            ["self-approval"] = ("windows.settings.cap.self-approval.title", "windows.settings.cap.self-approval.desc"),
            ["human-gate-override"] = ("windows.settings.cap.human-gate-override.title", "windows.settings.cap.human-gate-override.desc"),
        };

    public static string FormatCapabilityDisplayName(AppStrings strings, string capName)
    {
        ArgumentNullException.ThrowIfNull(strings);
        return CapabilityCatalogKeys.TryGetValue(capName, out var keys)
            ? strings.Text(keys.TitleKey)
            : OperatorPromptModel.SanitizeOneLine(capName, 80);
    }

    public static string FormatCapabilityDescription(AppStrings strings, string capName)
    {
        ArgumentNullException.ThrowIfNull(strings);
        return CapabilityCatalogKeys.TryGetValue(capName, out var keys)
            ? strings.Text(keys.DescKey)
            : string.Empty;
    }

    public static string FormatToolProfileDisplayName(AppStrings strings, string? profile)
    {
        ArgumentNullException.ThrowIfNull(strings);
        return profile switch
        {
            "full" => strings.Text("windows.settings.tools.profile-full"),
            "core" => strings.Text("windows.settings.tools.profile-core"),
            "agy-compact" => strings.Text("windows.settings.tools.profile-agy-compact"),
            _ => OperatorPromptModel.SanitizeOneLine(profile ?? string.Empty, 80),
        };
    }

    public static string FormatListElement(AppStrings strings, string? settingId, string rawValue)
    {
        if (string.Equals(settingId, "capabilities.enabled", StringComparison.Ordinal))
        {
            return FormatCapabilityDisplayName(strings, rawValue);
        }
        if (string.Equals(settingId, "approvals.confirmRequired", StringComparison.Ordinal))
        {
            return rawValue switch
            {
                "navigate_off_allowlist" => strings.Text("approvals.hook.navigate-off-allowlist.title"),
                "byob_action" => strings.Text("approvals.hook.byob-action.title"),
                "native_desktop_app" => strings.Text("windows.settings.approvals.desktop-title"),
                "native_device_app" => strings.Text("approvals.hook.native-device-app.title"),
                "native_secret_type" => strings.Text("approvals.hook.native-secret-type.title"),
                "file_download" => strings.Text("approvals.hook.file-download.title"),
                "file_upload" => strings.Text("approvals.hook.file-upload.title"),
                _ => OperatorPromptModel.SanitizeOneLine(rawValue, 80),
            };
        }
        return OperatorPromptModel.SanitizeOneLine(rawValue, 160);
    }

    /// <summary>
    /// Map any internal error or warning code to a plain EN/ES (<c>tú</c>) user-facing sentence
    /// stating what happened and what to do next (zero raw kebab-case codes).
    /// </summary>
    public static string FormatUserFacingError(AppStrings strings, string? errorCode)
    {
        ArgumentNullException.ThrowIfNull(strings);
        var trimmed = (errorCode ?? string.Empty).Trim();
        const string StorageSettingPrefix = "storage-setting:";
        if (trimmed.StartsWith(StorageSettingPrefix, StringComparison.OrdinalIgnoreCase))
        {
            var rest = trimmed[StorageSettingPrefix.Length..];
            var sep = rest.IndexOf(':');
            if (sep > 0 && sep + 1 < rest.Length)
            {
                var settingId = rest[..sep];
                var innerCode = rest[(sep + 1)..];
                var settingTitle = ResolveSettingTitle(strings, settingId);
                var reason = FormatUserFacingError(strings, innerCode);
                return strings.Text(
                    "windows.settings.storage.err-setting-failed",
                    new Dictionary<string, string>(StringComparer.Ordinal)
                    {
                        ["setting"] = settingTitle,
                        ["reason"] = reason,
                    });
            }
        }

        var normalized = trimmed.ToLowerInvariant();
        return normalized switch
        {
            "config-readonly" => strings.Text("settings-write.readonly.refused"),
            "file-changed-concurrently" => strings.Text("settings-write.changed-on-disk"),
            "owner-auth-required" => strings.Text("settings-write.auth-required"),
            "owner-auth-invalid" => strings.Text("settings-write.auth.failed"),
            "seal-store-locked" => strings.Text("windows.settings.err.seal-locked"),
            "seal-store-unreadable" or "seal-unreadable" or "seal-store-unhealthy" or "seal-client-unavailable" =>
                strings.Text("windows.settings.err.seal-unreadable"),
            "seal-dpapi-fallback-degraded" => strings.Text("windows.settings.err.seal-degraded"),
            "seal-delete-both-reset-required" => strings.Text("windows.settings.err.seal-needs-reset"),
            "seal-stale-generation" => strings.Text("windows.settings.err.seal-stale"),
            "seal-user-presence-required" => strings.Text("windows.settings.err.user-presence"),
            "seal-reset-not-required" => strings.Text("windows.settings.tpm-reset.not-eligible"),
            "seal-provider-unavailable" or "seal-status-unavailable" =>
                strings.Text("windows.settings.err.security-chip-unavailable"),
            "seal-reset-indeterminate-timeout" => strings.Text("windows.settings.tpm-reset.indeterminate"),
            "post-replace-dacl-rolled-back" => strings.Text("windows.settings.desktop.rollback-warning"),
            "post-replace-dacl-warning" => strings.Text("windows.settings.desktop.persist-warning"),
            "reparse-point-refused" or "file-acl-or-reparse-refused" or "file-owner-mismatch" or "hardlink-refused" or "owner-mismatch" =>
                strings.Text("windows.settings.err.file-safety"),
            "file-too-large" or "invalid-json" or "invalid-file" or "invalid-import" or "unsupported-version" or "unknown-key" or "malformed" or "root-not-object" or "servers-not-object" or "duplicate-key" =>
                strings.Text("windows.settings.err.import-invalid"),
            "invalid-toml" or "unsupported-toml-layout" or "duplicate-section" =>
                strings.Text("windows.settings.err.mcp-toml-invalid"),
            "script-shim-refused" or "non-exe-launcher-refused" or "invalid-launcher-path" or "missing-launcher" =>
                strings.Text("windows.settings.err.mcp-launcher-invalid"),
            "missing-config-root" or "invalid-config-path" =>
                strings.Text("windows.settings.err.config-path-missing"),
            "nothing-to-repair" or "nothing-to-change" =>
                strings.Text("windows.settings.err.nothing-to-repair"),
            "unknown-ceiling-name" or "edit-failed" or "transform-failed" or "repair-failed" =>
                strings.Text("windows.settings.err.repair-failed"),
            "workspace-overlaps-browxai-state" =>
                strings.Text("windows.settings.storage.err-overlap-state"),
            "workspace-overlaps-user-profile" =>
                strings.Text("windows.settings.storage.err-overlap-profile"),
            "invalid-workspace-path" or "path-not-absolute" or "path-not-normalized" or "path-too-broad" or "invalid-path" =>
                strings.Text("windows.settings.storage.err-invalid-path"),
            "invalid-log-path" or "target-not-found" or "target-open-failed" or "target-stat-failed" =>
                strings.Text("windows.settings.diagnostics.err-log-missing"),
            "outside-log-root" or "target-not-allowlisted" or "invalid-target-kind" or "reveal-refused" =>
                strings.Text("windows.settings.diagnostics.err-log-refused"),
            "shell-open-failed" or "com-init-failed" or "pidl-create-failed" or "pidl-child-failed" or "final-path-query-failed" =>
                strings.Text("windows.settings.diagnostics.err-explorer-failed"),
            "invalid-scope-origin" =>
                strings.Text("sites.validation.invalid-origin"),
            "url-userinfo-not-allowed" =>
                strings.Text("sites.validation.userinfo"),
            "invalid-scheme" =>
                strings.Text("sites.validation.invalid-scheme"),
            "invalid-url" or "non-loopback-host" or "loopback-host" or "https-required" =>
                strings.Text("windows.settings.err.invalid-url"),
            "duplicate-item" =>
                strings.Text("sites.validation.duplicate"),
            "too-many-items" =>
                strings.Text("sites.validation.too-many"),
            "invalid-npm-package-name" =>
                strings.Text("windows.settings.tools.err-invalid-plugin"),
            "invalid-action-timeout" or "invalid-viewport" or "invalid-positive-int" or "invalid-non-negative-int" =>
                strings.Text("windows.settings.err.invalid-number"),
            "invalid-android-package" or "invalid-secret-name" or "invalid-account" or "invalid-channel" or "invalid-firefox-channel" or "empty-string" or "empty-list" or "string-too-long" or "invalid-list-item" or "not-a-list" or "not-an-object" or "not-a-boolean" =>
                strings.Text("windows.settings.err.invalid-value"),
            "task-scheduler-register-failed" or "task-scheduler-remove-failed" or "msix-backend-unavailable" or "invalid-executable-path" or "elevation-refused" or "invalid-user-sid" =>
                strings.Text("windows.settings.general.err-startup-failed"),
            "hard-line-key" or "non-exportable-key" =>
                strings.Text("windows.settings.err.import-restricted"),
            "invalid-int" or "invalid-setting-value" or "invalid-proposal" =>
                strings.Text("windows.settings.err.invalid-value"),
            "export-write-failed" or "export-failed" =>
                strings.Text("windows.settings.err.export-failed"),
            "file-replace-failed" or "file-read-failed" or "write-failed" =>
                strings.Text("windows.settings.err.file-io"),
            "rollback-incomplete" =>
                strings.Text("windows.wizard.command.rollback-incomplete"),
            "shim-remove-partial" =>
                strings.Text("windows.wizard.command.remove-partial"),
            "cannot-verify-shadowing" =>
                strings.Text("windows.wizard.command.machine-path-unreadable"),
            "combined-path-exceeds-2048" =>
                strings.Text("windows.wizard.command.path-length-warning"),
            "combined-path-too-long" =>
                strings.Text("windows.wizard.command.path-too-long"),
            _ => strings.Text("windows.settings.err.generic"),
        };
    }

    /// <summary>
    /// Build a specific plain 1-sentence widening risk description for a staged diff item.
    /// </summary>
    public static string FormatWideningExplanation(AppStrings strings, SettingsDiffItem diff)
    {
        ArgumentNullException.ThrowIfNull(strings);
        ArgumentNullException.ThrowIfNull(diff);

        return diff.SettingId switch
        {
            "desktop.apps" when diff.AddedList.Count == 1 => strings.Text(
                "windows.settings.widen.allow-app-one",
                new Dictionary<string, string>(StringComparer.Ordinal)
                {
                    ["appName"] = OperatorPromptModel.SanitizeOneLine(diff.AddedList[0].DisplayName, 80),
                }),
            "desktop.apps" when diff.AddedList.Count > 1 => strings.Text(
                "windows.settings.widen.allow-app-many",
                new Dictionary<string, string>(StringComparer.Ordinal)
                {
                    ["count"] = diff.AddedList.Count.ToString(CultureInfo.CurrentCulture),
                }),
            "desktop.permaban" when diff.RemovedList.Count == 1 => strings.Text(
                "windows.settings.widen.unblock-app-one",
                new Dictionary<string, string>(StringComparer.Ordinal)
                {
                    ["appName"] = OperatorPromptModel.SanitizeOneLine(diff.RemovedList[0].DisplayName, 80),
                }),
            "desktop.permaban" => strings.Text("windows.settings.widen.unblock-app-many"),
            "desktop.axTreeApps" => strings.Text("windows.settings.widen.ax-tree"),
            "approvals.confirmRequired" => strings.Text("windows.settings.widen.approvals"),
            "capabilities.enabled" => strings.Text("windows.settings.widen.capabilities"),
            "browser.disableWebSecurity" => strings.Text("windows.settings.widen.web-security"),
            "browser.chromiumSandbox" => strings.Text("windows.settings.widen.sandbox"),
            "sites.allowedOrigins" or "sites.blockedOrigins" or "sites.extraSchemes" =>
                strings.Text("windows.settings.widen.sites"),
            "desktop.humanIdleMs" or "desktop.maxInputsPerSecond" or "desktop.maxInputs" or "desktop.maxLaunches" or "desktop.maxFocus" =>
                strings.Text("windows.settings.widen.desktop-limits"),
            "tools.plugins" => strings.Text("windows.settings.widen.plugins"),
            "storage.workspace" or "storage.extensionsDir" => strings.Text("windows.settings.widen.storage"),
            "credentials.provider" or "credentials.origins" or "credentials.oathtoolBin" or "credentials.onePasswordBin" or "credentials.bitwardenBin" or "credentials.lastpassBin" or "credentials.captchaProvider" or "credentials.captchaApiBase" or "credentials.nativeSecretNames" or "credentials.requireMaskedInput" =>
                strings.Text("windows.settings.widen.credentials"),
            "attach.cdpEndpoint" or "attach.claimExisting" or "attach.androidWebviewApp" =>
                strings.Text("windows.settings.widen.attach"),
            "phones.androidDeviceAllowlist" or "phones.androidDeviceApps" or "phones.androidDeviceUrlSchemes" or "phones.androidDeviceMaxInstalls" or "phones.androidDeviceMaxLaunches" or "phones.androidDeviceMaxDeepLinks" or "phones.androidDeviceMaxInputs" or "phones.androidDeviceMaxInputsPerSecond" =>
                strings.Text("windows.settings.widen.phones"),
            _ => strings.Text(
                "windows.settings.widen.generic-setting",
                new Dictionary<string, string>(StringComparer.Ordinal)
                {
                    ["setting"] = OperatorPromptModel.SanitizeOneLine(diff.Title, 80),
                }),
        };
    }

    public static string FormatSealProtectionSummary(
        AppStrings strings,
        SealStoreHealthState health,
        SealKeyStrength? strength)
    {
        ArgumentNullException.ThrowIfNull(strings);
        if (health == SealStoreHealthState.HealthyCngKsp || strength == SealKeyStrength.CngKsp && health == SealStoreHealthState.HealthyCngKsp)
            return strings.Text("windows.settings.seal.plain-healthy");
        if (health == SealStoreHealthState.DeleteBothFailClosed)
            return strings.Text("windows.settings.seal.plain-needs-reset");
        if (health == SealStoreHealthState.DpapiFallbackDegraded || strength == SealKeyStrength.DpapiFallback)
            return strings.Text("windows.settings.seal.plain-degraded");
        if (health == SealStoreHealthState.LockedFailClosed)
            return strings.Text("windows.settings.seal.plain-locked");
        return strings.Text("windows.settings.seal.plain-unavailable");
    }

    private static string? TryResolvePlatformNeutralHighReachRiskKey(string? highReachCategory) =>
        highReachCategory switch
        {
            "browser" => "prompt.desktop.risk.browser",
            "terminal" => "prompt.desktop.risk.terminal",
            "script-editor" => "prompt.desktop.risk.scriptEditor",
            "password-manager" => "prompt.desktop.risk.passwordManager",
            "installer" => "prompt.desktop.risk.installer",
            "remote-access" => "prompt.desktop.risk.remoteAccess",
            "file-manager" => "prompt.desktop.risk.fileManager",
            "unsigned" => "prompt.desktop.risk.unsigned",
            _ => null,
        };

    public static string FormatHighReachPickerWarning(
        AppStrings strings,
        string rawAppName,
        string? highReachCategory)
    {
        ArgumentNullException.ThrowIfNull(strings);
        var safeName = OperatorPromptModel.SanitizeOneLine(rawAppName, OperatorPromptModel.AppNameMaxChars);
        var riskKey = TryResolvePlatformNeutralHighReachRiskKey(highReachCategory);
        if (riskKey is not null)
        {
            var appParams = new Dictionary<string, string>(StringComparer.Ordinal)
            {
                ["appName"] = safeName,
            };
            return $"{strings.Text(riskKey, appParams)} {strings.Text("windows.settings.widen.allow-app-one", appParams)}";
        }
        var catKey = highReachCategory switch
        {
            "browser" => "prompt.desktop.category.browser",
            "terminal" => "prompt.desktop.category.terminal",
            "script-editor" => "prompt.desktop.category.scriptEditor",
            "password-manager" => "prompt.desktop.category.passwordManager",
            "system-settings" or "system-tool" => "prompt.desktop.category.systemTool",
            "installer" => "prompt.desktop.category.installer",
            "remote-access" => "prompt.desktop.category.remoteAccess",
            "security" => "prompt.desktop.category.security",
            "file-manager" => "prompt.desktop.category.fileManager",
            "unsigned" => "prompt.desktop.category.unsigned",
            _ => "prompt.desktop.category.unknown",
        };
        return strings.Text(
            "windows.settings.picker.high-reach-warning",
            new Dictionary<string, string>(StringComparer.Ordinal)
            {
                ["appName"] = safeName,
                ["category"] = strings.Text(catKey),
            });
    }

    public static string FormatHighReachRiskWarning(
        AppStrings strings,
        string rawAppName,
        string? highReachCategory)
    {
        ArgumentNullException.ThrowIfNull(strings);
        var safeName = OperatorPromptModel.SanitizeOneLine(rawAppName, OperatorPromptModel.AppNameMaxChars);
        var riskKey = TryResolvePlatformNeutralHighReachRiskKey(highReachCategory);
        if (riskKey is not null)
        {
            return strings.Text(
                riskKey,
                new Dictionary<string, string>(StringComparer.Ordinal)
                {
                    ["appName"] = safeName,
                });
        }
        return FormatHighReachPickerWarning(strings, safeName, highReachCategory);
    }
}
