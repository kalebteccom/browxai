#nullable enable

using System;
using System.Collections.Generic;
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
