// Windows .resw and C# AppStrings.generated.cs emitters and XML/C# escapers
// shared by scripts/gen-app-strings.ts.

export type AppStringsLang = "en" | "es";

export interface AppStringsKeyPlan {
  readonly keys: readonly string[];
  readonly collidingParentKeys: readonly string[];
  readonly catalogToReswKey: ReadonlyMap<string, string>;
  readonly catalogToLoaderKey: ReadonlyMap<string, string>;
}

/** True when value contains XML 1.0 illegal control chars, DEL, lone UTF-16 surrogates,
 *  or U+FFFE/U+FFFF non-characters. */
function hasDisallowedXmlOrCSharpChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code === 0x09 || code === 0x0a || code === 0x0d) continue;
    if (code < 0x20 || code === 0x7f) return true;
    if (code === 0xfffe || code === 0xffff) return true;
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i++;
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) return true;
  }
  return false;
}

/** Escape text for XML 1.0 element content, refusing illegal control characters and lone surrogates. */
export function escapeXmlText(value: string): string {
  if (hasDisallowedXmlOrCSharpChar(value)) {
    throw new Error(`gen-app-strings: cannot write ${JSON.stringify(value)} as XML text`);
  }
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("\r", "&#xD;");
}

/** Escape text for an XML 1.0 double-quoted attribute value. */
export function escapeXmlAttr(value: string): string {
  return escapeXmlText(value).replaceAll('"', "&quot;").replaceAll("'", "&apos;");
}

/** Escape a string for a C# regular double-quoted string literal, refusing control chars. */
export function escapeCSharpStringLiteral(value: string): string {
  if (hasDisallowedXmlOrCSharpChar(value)) {
    throw new Error(
      `gen-app-strings: cannot write ${JSON.stringify(value)} as a C# string literal`,
    );
  }
  return value
    .replaceAll("\\", "\\\\")
    .replaceAll('"', '\\"')
    .replaceAll("\n", "\\n")
    .replaceAll("\r", "\\r")
    .replaceAll("\t", "\\t")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

const RESW_SCHEMA_AND_HEADERS = `  <xsd:schema id="root" xmlns="" xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:msdata="urn:schemas-microsoft-com:xml-msdata">
    <xsd:import namespace="http://www.w3.org/XML/1998/namespace" />
    <xsd:element name="root" msdata:IsDataSet="true">
      <xsd:complexType>
        <xsd:choice maxOccurs="unbounded">
          <xsd:element name="metadata">
            <xsd:complexType>
              <xsd:sequence>
                <xsd:element name="value" type="xsd:string" minOccurs="0" />
              </xsd:sequence>
              <xsd:attribute name="name" use="required" type="xsd:string" />
              <xsd:attribute name="type" type="xsd:string" />
              <xsd:attribute name="mimetype" type="xsd:string" />
              <xsd:attribute ref="xml:space" />
            </xsd:complexType>
          </xsd:element>
          <xsd:element name="assembly">
            <xsd:complexType>
              <xsd:attribute name="alias" type="xsd:string" />
              <xsd:attribute name="name" type="xsd:string" />
            </xsd:complexType>
          </xsd:element>
          <xsd:element name="data">
            <xsd:complexType>
              <xsd:sequence>
                <xsd:element name="value" type="xsd:string" minOccurs="0" msdata:Ordinal="1" />
                <xsd:element name="comment" type="xsd:string" minOccurs="0" msdata:Ordinal="2" />
              </xsd:sequence>
              <xsd:attribute name="name" type="xsd:string" use="required" msdata:Ordinal="1" />
              <xsd:attribute name="type" type="xsd:string" msdata:Ordinal="3" />
              <xsd:attribute name="mimetype" type="xsd:string" msdata:Ordinal="4" />
              <xsd:attribute ref="xml:space" />
            </xsd:complexType>
          </xsd:element>
          <xsd:element name="resheader">
            <xsd:complexType>
              <xsd:sequence>
                <xsd:element name="value" type="xsd:string" minOccurs="0" msdata:Ordinal="1" />
              </xsd:sequence>
              <xsd:attribute name="name" type="xsd:string" use="required" />
            </xsd:complexType>
          </xsd:element>
        </xsd:choice>
      </xsd:complexType>
    </xsd:element>
  </xsd:schema>
  <resheader name="resmimetype">
    <value>text/microsoft-resx</value>
  </resheader>
  <resheader name="version">
    <value>2.0</value>
  </resheader>
  <resheader name="reader">
    <value>System.Resources.ResXResourceReader, System.Windows.Forms, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b77a5c561934e089</value>
  </resheader>
  <resheader name="writer">
    <value>System.Resources.ResXResourceWriter, System.Windows.Forms, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b77a5c561934e089</value>
  </resheader>`;

/** Emit a MakePRI-safe Windows .resw XML resource file from a resolved key plan. */
export function emitReswFile(
  catalog: Readonly<Record<string, string>>,
  plan: AppStringsKeyPlan,
  lang: AppStringsLang,
): string {
  const sourceFile = lang === "en" ? "src/i18n/catalog-en.ts" : "src/i18n/catalog-es.ts";
  const lines: string[] = [
    '<?xml version="1.0" encoding="utf-8"?>',
    `<!-- Generated by scripts/gen-app-strings.ts from ${sourceFile}. Do not edit. -->`,
    "<!-- Change the TS catalog and run pnpm exec tsx scripts/gen-app-strings.ts. -->",
    "<root>",
    RESW_SCHEMA_AND_HEADERS,
  ];

  for (const key of plan.keys) {
    const reswKey = plan.catalogToReswKey.get(key)!;
    const value = catalog[key]!;
    lines.push(`  <data name="${escapeXmlAttr(reswKey)}" xml:space="preserve">`);
    lines.push(`    <value>${escapeXmlText(value)}</value>`);
    if (reswKey !== key) {
      lines.push(
        `    <comment>MakePRI .self suffix for colliding parent key ${escapeXmlText(key)}</comment>`,
      );
    }
    lines.push("  </data>");
  }

  lines.push("</root>");
  return `${lines.join("\n")}\n`;
}

/** Emit windows/Browxai.Core/AppStrings.generated.cs from a resolved key plan. */
export function emitAppStringsCSharp(
  enCatalog: Readonly<Record<string, string>>,
  plan: AppStringsKeyPlan,
): string {
  const reswEntries = plan.keys.map((key) => {
    const reswKey = plan.catalogToReswKey.get(key)!;
    return `            ["${escapeCSharpStringLiteral(key)}"] = "${escapeCSharpStringLiteral(reswKey)}",`;
  });

  const loaderEntries = plan.keys.map((key) => {
    const loaderKey = plan.catalogToLoaderKey.get(key)!;
    return `            ["${escapeCSharpStringLiteral(key)}"] = "${escapeCSharpStringLiteral(loaderKey)}",`;
  });

  const parentEntries = plan.collidingParentKeys.map(
    (key) => `            "${escapeCSharpStringLiteral(key)}",`,
  );

  const englishEntries = plan.keys.map((key) => {
    const value = enCatalog[key]!;
    return `            ["${escapeCSharpStringLiteral(key)}"] = "${escapeCSharpStringLiteral(value)}",`;
  });

  const parentListExpr =
    parentEntries.length === 0
      ? "Array.Empty<string>()"
      : `Array.AsReadOnly(new string[]\n        {\n${parentEntries.join("\n")}\n        })`;

  return `// Generated by scripts/gen-app-strings.ts from src/i18n/catalog-en.ts and src/i18n/catalog-es.ts. Do not edit.
// Change the TS catalog and run \`pnpm exec tsx scripts/gen-app-strings.ts\`. CI regenerates this
// text and fails when it differs from the checked-in file.

#nullable enable

using System;
using System.Collections.Frozen;
using System.Collections.Generic;
using System.Diagnostics.CodeAnalysis;
using System.Text;

namespace Browxai.Core;

/// <summary>
/// MakePRI-safe localized string lookup and single-pass placeholder renderer for the Windows app.
/// Catalog IDs that are dotted prefixes of another key map transparently to "&lt;key&gt;.self" in
/// .resw files and "&lt;key&gt;/self" in MRT Core ResourceLoader.GetString calls.
/// </summary>
public sealed class AppStrings
{
    public const int KeyCount = ${plan.keys.length};

    /// <summary>
    /// Maps each original catalog ID to its MakePRI-safe .resw &lt;data name="..."&gt; key.
    /// </summary>
    public static readonly IReadOnlyDictionary<string, string> CatalogToReswKey =
        new Dictionary<string, string>(${plan.keys.length}, StringComparer.Ordinal)
        {
${reswEntries.join("\n")}
        }.ToFrozenDictionary(StringComparer.Ordinal);

    /// <summary>
    /// Maps each original catalog ID to its MRT Core ResourceLoader.GetString(...) forward-slash key.
    /// </summary>
    public static readonly IReadOnlyDictionary<string, string> CatalogToResourceLoaderKey =
        new Dictionary<string, string>(${plan.keys.length}, StringComparer.Ordinal)
        {
${loaderEntries.join("\n")}
        }.ToFrozenDictionary(StringComparer.Ordinal);

    /// <summary>
    /// Catalog IDs that are dotted prefixes of another key and therefore emit "&lt;key&gt;.self" in .resw.
    /// </summary>
    public static readonly IReadOnlyList<string> CollidingParentKeys =
        ${parentListExpr};

    /// <summary>
    /// Generated English fallback table keyed by original catalog ID.
    /// Always matches windows/Browxai.App/Strings/en-US/Resources.resw 1:1.
    /// </summary>
    public static readonly IReadOnlyDictionary<string, string> EnglishFallbackTable =
        new Dictionary<string, string>(${plan.keys.length}, StringComparer.Ordinal)
        {
${englishEntries.join("\n")}
        }.ToFrozenDictionary(StringComparer.Ordinal);

    /// <summary>
    /// Standalone English catalog backed by <see cref="EnglishFallbackTable"/>.
    /// </summary>
    public static readonly AppStrings EnglishFallback = FromCatalogTable(EnglishFallbackTable);

    private readonly Func<string, string?> _lookup;

    private AppStrings(Func<string, string?> lookup)
    {
        _lookup = lookup ?? throw new ArgumentNullException(nameof(lookup));
    }

    public static bool TryGetReswKey(string catalogKey, [NotNullWhen(true)] out string? reswKey)
    {
        ArgumentNullException.ThrowIfNull(catalogKey);
        return CatalogToReswKey.TryGetValue(catalogKey, out reswKey);
    }

    public static string GetReswKey(string catalogKey)
    {
        ArgumentNullException.ThrowIfNull(catalogKey);
        if (CatalogToReswKey.TryGetValue(catalogKey, out var reswKey))
        {
            return reswKey;
        }
        throw new KeyNotFoundException($"Unknown app string catalog key: '{catalogKey}'.");
    }

    public static bool TryGetResourceLoaderKey(string catalogKey, [NotNullWhen(true)] out string? loaderKey)
    {
        ArgumentNullException.ThrowIfNull(catalogKey);
        return CatalogToResourceLoaderKey.TryGetValue(catalogKey, out loaderKey);
    }

    public static string GetResourceLoaderKey(string catalogKey)
    {
        ArgumentNullException.ThrowIfNull(catalogKey);
        if (CatalogToResourceLoaderKey.TryGetValue(catalogKey, out var loaderKey))
        {
            return loaderKey;
        }
        throw new KeyNotFoundException($"Unknown app string catalog key: '{catalogKey}'.");
    }

    /// <summary>
    /// Creates a catalog backed by a dictionary keyed by original catalog IDs.
    /// </summary>
    public static AppStrings FromCatalogTable(IReadOnlyDictionary<string, string> catalogTable)
    {
        ArgumentNullException.ThrowIfNull(catalogTable);
        return new AppStrings(catalogKey =>
            catalogTable.TryGetValue(catalogKey, out var value) && value.Length > 0 ? value : null);
    }

    /// <summary>
    /// Creates a catalog backed by parsed .resw entries keyed by MakePRI-safe .resw &lt;data name&gt; keys.
    /// </summary>
    public static AppStrings FromReswTable(IReadOnlyDictionary<string, string> reswTable)
    {
        ArgumentNullException.ThrowIfNull(reswTable);
        return new AppStrings(catalogKey =>
        {
            if (!CatalogToReswKey.TryGetValue(catalogKey, out var reswKey))
            {
                return null;
            }
            return reswTable.TryGetValue(reswKey, out var value) && value.Length > 0 ? value : null;
        });
    }

    /// <summary>
    /// Creates a catalog backed by WinUI 3 / MRT Core ResourceLoader.GetString (which expects
    /// forward-slash resource paths). Unknown catalog keys never invoke the loader.
    /// </summary>
    public static AppStrings FromResourceLoader(Func<string, string?> lookupByLoaderKey)
    {
        ArgumentNullException.ThrowIfNull(lookupByLoaderKey);
        return new AppStrings(catalogKey =>
        {
            if (!CatalogToResourceLoaderKey.TryGetValue(catalogKey, out var loaderKey))
            {
                return null;
            }
            var value = lookupByLoaderKey(loaderKey);
            return string.IsNullOrEmpty(value) ? null : value;
        });
    }

    /// <summary>
    /// Looks up <paramref name="catalogKey"/> (falling back to English, then the key itself)
    /// and substitutes placeholders in a single forward pass.
    /// </summary>
    public string Text(string catalogKey, IReadOnlyDictionary<string, string>? parameters = null)
    {
        ArgumentNullException.ThrowIfNull(catalogKey);
        var template = _lookup(catalogKey)
            ?? (EnglishFallbackTable.TryGetValue(catalogKey, out var fallback) ? fallback : catalogKey);
        return Render(template, parameters);
    }

    /// <summary>
    /// Single-pass {name} placeholder substitution over <paramref name="template"/>.
    /// Scans the template once left-to-right so untrusted parameter values containing "{other}"
    /// are never re-interpolated.
    /// </summary>
    public static string Render(string template, IReadOnlyDictionary<string, string>? parameters)
    {
        ArgumentNullException.ThrowIfNull(template);
        if (parameters is null || parameters.Count == 0 || template.IndexOf('{') < 0)
        {
            return template;
        }

        var sb = new StringBuilder(template.Length + 32);
        var i = 0;
        while (i < template.Length)
        {
            if (template[i] == '{')
            {
                var close = template.IndexOf('}', i + 1);
                if (close > i + 1)
                {
                    var name = template.Substring(i + 1, close - i - 1);
                    if (parameters.TryGetValue(name, out var replacement))
                    {
                        sb.Append(replacement);
                        i = close + 1;
                        continue;
                    }
                }
            }
            sb.Append(template[i]);
            i++;
        }
        return sb.ToString();
    }
}
`;
}
