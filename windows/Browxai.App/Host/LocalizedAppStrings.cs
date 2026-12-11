#nullable enable

using System;
using System.Collections.Generic;
using System.Globalization;
using Browxai.Core;
using Browxai.Platform.Windows;
using Microsoft.Windows.ApplicationModel.Resources;

namespace Browxai.App.Host;

/// <summary>
/// WinUI 3 / MRT Core bridge for <see cref="AppStrings"/> backed by compiled
/// <c>resources.pri</c> (<c>en-US</c> and <c>es-ES</c> <c>.resw</c> files from W2b).
///
/// Every parameterized string MUST flow through <see cref="HostStringRenderer"/>
/// so daemon/helper/app values are sanitized before substitution (RFC 0028 S2).
/// </summary>
public static class LocalizedAppStrings
{
    public static string DetectInitialLanguageCode() =>
        CultureInfo.CurrentUICulture.TwoLetterISOLanguageName.Equals("es", StringComparison.OrdinalIgnoreCase)
            ? "es"
            : "en";

    /// <summary>
    /// Create an <see cref="AppStrings"/> instance backed by MRT Core <see cref="ResourceLoader"/>,
    /// falling back gracefully to <see cref="AppStrings.EnglishFallback"/> when PRI resources are
    /// unavailable (for example during headless tests).
    /// </summary>
    public static AppStrings CreateDefault()
    {
        try
        {
            var loader = new ResourceLoader();
            return AppStrings.FromResourceLoader(loaderKey =>
            {
                try
                {
                    var value = loader.GetString(loaderKey);
                    return string.IsNullOrEmpty(value) ? null : value;
                }
                catch
                {
                    return null;
                }
            });
        }
        catch
        {
            return AppStrings.EnglishFallback;
        }
    }

    /// <summary>
    /// Create an in-memory <see cref="AppStrings"/> bound to an explicit language (<c>"en"</c> or <c>"es"</c>)
    /// via MRT Core <see cref="ResourceManager"/> + <see cref="ResourceContext"/> so the General pane
    /// language switch takes effect immediately in memory even under H5 read-only mode.
    /// </summary>
    public static AppStrings CreateForLanguage(string languageCode)
    {
        var normalized = string.Equals(languageCode, "es", StringComparison.OrdinalIgnoreCase) ? "es-ES" : "en-US";
        try
        {
            var manager = new ResourceManager();
            var context = manager.CreateResourceContext();
            context.QualifierValues["Language"] = normalized;
            var map = manager.MainResourceMap.GetSubtree("Resources");
            return AppStrings.FromResourceLoader(loaderKey =>
            {
                try
                {
                    var candidate = map.TryGetValue(loaderKey, context);
                    var value = candidate?.ValueAsString;
                    return string.IsNullOrEmpty(value) ? null : value;
                }
                catch
                {
                    return null;
                }
            });
        }
        catch
        {
            return normalized == "en-US" ? AppStrings.EnglishFallback : CreateDefault();
        }
    }

    /// <summary>
    /// Lookup and render a localized catalog string strictly through
    /// <see cref="HostStringRenderer.RenderSanitized"/> so untrusted values are always sanitized.
    /// </summary>
    public static string Render(
        AppStrings strings,
        string catalogKey,
        IReadOnlyDictionary<string, string>? untrustedParameters = null,
        int maxCharsPerParam = HostStringRenderer.DefaultParamMaxChars) =>
        HostStringRenderer.RenderSanitized(strings, catalogKey, untrustedParameters, maxCharsPerParam);
}
