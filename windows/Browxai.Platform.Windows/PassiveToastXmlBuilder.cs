#nullable enable

using System;
using System.Collections.Generic;
using System.IO;
using System.Text;
using System.Xml;
using Browxai.Core;

namespace Browxai.Platform.Windows;

/// <summary>
/// Pure, fail-closed XML payload builder for passive Windows toast notifications
/// (RFC 0028 section 4.1 S3, RFC 0025 P8).
///
/// Hard invariants:
/// - Accepts ONLY <see cref="PassiveToastNotice"/> (whose <see cref="PassiveToastNotice.ActionButtons"/>
///   is structurally empty).
/// - Emits strictly <c>&lt;toast&gt;&lt;visual&gt;&lt;binding template="ToastGeneric"&gt;</c>
///   with sanitized title and body text.
/// - Emits ZERO <c>&lt;actions&gt;</c> elements and ZERO <c>&lt;action&gt;</c> buttons
///   (never an Allow or Approve button on any toast).
/// - Launch argument is restricted to passive click actions (<c>none</c>,
///   <c>open-settings</c>, or <c>focus-approval</c>) and never approves any request.
/// </summary>
public static class PassiveToastXmlBuilder
{
    public const int MaxTitleChars = 80;
    public const int MaxBodyChars = 240;

    public const string LaunchNone = "action=none";
    public const string LaunchOpenSettings = "action=open-settings";
    public const string LaunchFocusApproval = "action=focus-approval";

    /// <summary>
    /// Map <see cref="ToastClickAction"/> strictly to a passive launch argument.
    /// </summary>
    public static string MapLaunchArgument(ToastClickAction clickAction) => clickAction switch
    {
        ToastClickAction.OpenSettings => LaunchOpenSettings,
        ToastClickAction.FocusApprovalWindow => LaunchFocusApproval,
        _ => LaunchNone,
    };

    /// <summary>
    /// Parse a toast activation argument back into a passive <see cref="ToastClickAction"/>.
    /// Unknown or tampered arguments fail closed to <see cref="ToastClickAction.None"/>.
    /// </summary>
    public static ToastClickAction ParseLaunchArgument(string? launchArgument) => launchArgument?.Trim() switch
    {
        LaunchOpenSettings => ToastClickAction.OpenSettings,
        LaunchFocusApproval => ToastClickAction.FocusApprovalWindow,
        _ => ToastClickAction.None,
    };

    /// <summary>
    /// Build a strictly passive Windows App SDK toast XML payload with zero action buttons.
    /// </summary>
    public static string BuildXml(PassiveToastNotice notice)
    {
        ArgumentNullException.ThrowIfNull(notice);
        if (notice.ActionButtons.Count > 0)
        {
            throw new InvalidOperationException("Passive Windows toasts must never carry action buttons (RFC 0028 S3).");
        }

        var safeTitle = OperatorPromptModel.SanitizeOneLine(notice.Title, MaxTitleChars);
        if (string.IsNullOrEmpty(safeTitle))
        {
            safeTitle = "Browxai";
        }
        var safeBody = OperatorPromptModel.SanitizeOneLine(notice.Body, MaxBodyChars);
        var launchArg = MapLaunchArgument(notice.ClickAction);

        var sb = new StringBuilder(256);
        var settings = new XmlWriterSettings
        {
            OmitXmlDeclaration = true,
            Indent = false,
            CheckCharacters = true,
        };
        using (var writer = XmlWriter.Create(sb, settings))
        {
            writer.WriteStartElement("toast");
            writer.WriteAttributeString("launch", launchArg);
            writer.WriteAttributeString("activationType", "foreground");

            writer.WriteStartElement("visual");
            writer.WriteStartElement("binding");
            writer.WriteAttributeString("template", "ToastGeneric");

            writer.WriteElementString("text", safeTitle);
            if (!string.IsNullOrEmpty(safeBody))
            {
                writer.WriteElementString("text", safeBody);
            }

            writer.WriteEndElement(); // binding
            writer.WriteEndElement(); // visual
            // S3 invariant: intentionally zero <actions> element and zero <action> buttons.
            writer.WriteEndElement(); // toast
        }

        return sb.ToString();
    }

    /// <summary>
    /// Verify a candidate toast XML document strictly conforms to RFC 0028 S3:
    /// well-formed XML with DTD prohibited, root <c>&lt;toast&gt;</c>, zero
    /// <c>&lt;actions&gt;</c> / <c>&lt;action&gt;</c> / <c>&lt;input&gt;</c> elements,
    /// and a valid passive launch argument.
    /// </summary>
    public static bool ValidatePassiveToastXml(string xml)
    {
        if (string.IsNullOrWhiteSpace(xml))
        {
            return false;
        }
        try
        {
            var settings = new XmlReaderSettings
            {
                DtdProcessing = DtdProcessing.Prohibit,
                XmlResolver = null,
                IgnoreComments = true,
                IgnoreProcessingInstructions = true,
            };
            using var sr = new StringReader(xml);
            using var reader = XmlReader.Create(sr, settings);
            var sawRoot = false;
            var sawVisual = false;
            while (reader.Read())
            {
                if (reader.NodeType != XmlNodeType.Element)
                {
                    continue;
                }
                var name = reader.LocalName;
                if (!sawRoot)
                {
                    if (!string.Equals(name, "toast", StringComparison.Ordinal))
                    {
                        return false;
                    }
                    var launch = reader.GetAttribute("launch");
                    if (launch is not (LaunchNone or LaunchOpenSettings or LaunchFocusApproval))
                    {
                        return false;
                    }
                    sawRoot = true;
                    continue;
                }

                // S3: prohibit any interactive action or input elements on toast notifications.
                if (string.Equals(name, "actions", StringComparison.OrdinalIgnoreCase)
                    || string.Equals(name, "action", StringComparison.OrdinalIgnoreCase)
                    || string.Equals(name, "input", StringComparison.OrdinalIgnoreCase))
                {
                    return false;
                }

                if (string.Equals(name, "visual", StringComparison.Ordinal))
                {
                    sawVisual = true;
                }
            }
            return sawRoot && sawVisual;
        }
        catch
        {
            return false;
        }
    }
}
