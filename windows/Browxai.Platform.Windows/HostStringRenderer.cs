#nullable enable

using System;
using System.Collections.Generic;
using Browxai.Core;

namespace Browxai.Platform.Windows;

/// <summary>
/// Centralized W2c renderer wrapping <see cref="AppStrings"/> so EVERY daemon,
/// helper, or app-supplied parameter value is sanitized through
/// <see cref="OperatorPromptModel.SanitizeOneLine"/> BEFORE calling
/// <see cref="AppStrings.Render"/> or <see cref="AppStrings.Text"/>.
///
/// <see cref="AppStrings.Render"/> intentionally performs single-pass placeholder
/// substitution without stripping bidi overrides, ANSI escapes, or control
/// characters; every W2c call site MUST route untrusted values through this
/// renderer (RFC 0028 section 4.1 S2).
/// </summary>
public static class HostStringRenderer
{
    public const int DefaultParamMaxChars = OperatorPromptModel.AppNameMaxChars;

    /// <summary>
    /// Sanitize all parameter values with <see cref="OperatorPromptModel.SanitizeOneLine"/>
    /// before looking up and rendering <paramref name="catalogKey"/> through
    /// <see cref="AppStrings.Text"/>.
    /// </summary>
    public static string RenderSanitized(
        AppStrings strings,
        string catalogKey,
        IReadOnlyDictionary<string, string>? untrustedParameters,
        int maxCharsPerParam = DefaultParamMaxChars)
    {
        ArgumentNullException.ThrowIfNull(strings);
        ArgumentNullException.ThrowIfNull(catalogKey);

        if (untrustedParameters is null || untrustedParameters.Count == 0)
        {
            return strings.Text(catalogKey);
        }

        var clean = new Dictionary<string, string>(untrustedParameters.Count, StringComparer.Ordinal);
        foreach (var (key, rawValue) in untrustedParameters)
        {
            clean[key] = OperatorPromptModel.SanitizeOneLine(rawValue, maxCharsPerParam);
        }
        return strings.Text(catalogKey, clean);
    }

    /// <summary>
    /// Sanitize all parameter values before calling <see cref="AppStrings.Render"/>
    /// on an explicit template string.
    /// </summary>
    public static string RenderTemplateSanitized(
        string template,
        IReadOnlyDictionary<string, string>? untrustedParameters,
        int maxCharsPerParam = DefaultParamMaxChars)
    {
        ArgumentNullException.ThrowIfNull(template);
        if (untrustedParameters is null || untrustedParameters.Count == 0)
        {
            return template;
        }

        var clean = new Dictionary<string, string>(untrustedParameters.Count, StringComparer.Ordinal);
        foreach (var (key, rawValue) in untrustedParameters)
        {
            clean[key] = OperatorPromptModel.SanitizeOneLine(rawValue, maxCharsPerParam);
        }
        return AppStrings.Render(template, clean);
    }

    /// <summary>
    /// Format a passive RFC 0025 R5/R4 desktop-open notice using a daemon-supplied
    /// app label or identity, stripping bidi/ANSI/control scalars before rendering.
    /// </summary>
    public static PassiveToastNotice FormatDesktopOpenNotice(
        AppStrings strings,
        string rawAppDisplayName)
    {
        var safeApp = OperatorPromptModel.SanitizeOneLine(rawAppDisplayName, OperatorPromptModel.AppNameMaxChars);
        if (string.IsNullOrEmpty(safeApp))
        {
            safeApp = strings.Text("prompt.appNameFallback");
        }
        var body = RenderSanitized(
            strings,
            "windows.toast.opened-body",
            new Dictionary<string, string>(StringComparer.Ordinal) { ["appName"] = safeApp });
        var title = strings.Text("windows.toast.opened-title");
        return new PassiveToastNotice(title, body, ToastClickAction.FocusApp);
    }

    /// <summary>
    /// Format a version footer containing a daemon/helper-reported Node version,
    /// sanitizing every value before <see cref="AppStrings.Render"/>.
    /// </summary>
    public static string FormatVersionFooter(
        AppStrings strings,
        string appVersion,
        string? rawNodeVersion)
    {
        var safeVersion = OperatorPromptModel.SanitizeOneLine(appVersion, 32);
        var safeNode = OperatorPromptModel.SanitizeOneLine(rawNodeVersion, 32);
        if (string.IsNullOrEmpty(safeNode))
        {
            return RenderSanitized(
                strings,
                "popover.footer.version",
                new Dictionary<string, string>(StringComparer.Ordinal) { ["version"] = safeVersion });
        }
        return RenderSanitized(
            strings,
            "popover.footer.version-with-node",
            new Dictionary<string, string>(StringComparer.Ordinal)
            {
                ["version"] = safeVersion,
                ["node"] = safeNode,
            });
    }

    /// <summary>
    /// Format a daemon/helper-reported error code into an operator-visible message,
    /// sanitizing the code through <see cref="OperatorPromptModel.SanitizeOneLine"/> first.
    /// </summary>
    public static string FormatInvalidSettingsProposal(
        AppStrings strings,
        string rawHelperOrDaemonCode)
    {
        var safeCode = OperatorPromptModel.SanitizeOneLine(rawHelperOrDaemonCode, 60);
        if (string.IsNullOrEmpty(safeCode))
        {
            safeCode = "unknown-error";
        }
        return RenderSanitized(
            strings,
            "settings-write.invalid-proposal",
            new Dictionary<string, string>(StringComparer.Ordinal) { ["code"] = safeCode });
    }
}
