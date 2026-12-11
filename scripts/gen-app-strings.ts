#!/usr/bin/env tsx
// Generates the macOS app's localized .strings files, the Windows app's
// MakePRI-safe en-US/es-ES .resw files, and windows/Browxai.Core/AppStrings.generated.cs
// from the shared TS catalogs (RFC 0024 section 6.4, RFC 0025 section 5.1,
// RFC 0028 section 6.5).
//
//   pnpm exec tsx scripts/gen-app-strings.ts          write all generated files
//   pnpm exec tsx scripts/gen-app-strings.ts --check  exit 1 when checked-in files differ
//
// Source: src/i18n/catalog-en.ts and src/i18n/catalog-es.ts.
// Output:
//   macos/launcher/en.lproj/Localizable.strings
//   macos/launcher/es.lproj/Localizable.strings
//   windows/Browxai.App/Strings/en-US/Resources.resw
//   windows/Browxai.App/Strings/es-ES/Resources.resw
//   windows/Browxai.Core/AppStrings.generated.cs
//
// CI compares text via test/architecture/app-strings-generated.test.ts, which
// regenerates every file in memory and fails on any drift or MakePRI dotted
// parent/leaf collision. On macOS, status-strings-check.swift parses the
// .strings files with Foundation; on Windows/.NET, Browxai.Core.Tests parses
// both .resw files with System.Xml.Linq and verifies AppStrings.generated.cs.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { DESKTOP_EN } from "../src/i18n/catalog-desktop-en.js";
import { EN } from "../src/i18n/catalog-en.js";
import { ES } from "../src/i18n/catalog-es.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export type AppStringsLang = "en" | "es";

export const STRINGS_PATHS: Readonly<Record<AppStringsLang, string>> = {
  en: "macos/launcher/en.lproj/Localizable.strings",
  es: "macos/launcher/es.lproj/Localizable.strings",
};

export const RESW_PATHS: Readonly<Record<AppStringsLang, string>> = {
  en: "windows/Browxai.App/Strings/en-US/Resources.resw",
  es: "windows/Browxai.App/Strings/es-ES/Resources.resw",
};

export const CSHARP_APP_STRINGS_PATH = "windows/Browxai.Core/AppStrings.generated.cs";

const DESKTOP_KEYS: ReadonlySet<string> = new Set(Object.keys(DESKTOP_EN));

const VALID_CATALOG_KEY = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/;

export interface AppStringsKeyPlan {
  readonly keys: readonly string[];
  readonly collidingParentKeys: readonly string[];
  readonly catalogToReswKey: ReadonlyMap<string, string>;
  readonly catalogToLoaderKey: ReadonlyMap<string, string>;
}

/** True for every catalog key the native apps read: doctor findings/text,
 *  app wizard sheet/feedback keys, and all person-facing prompt, notice,
 *  and Settings slots (agent.* stays TS-only). */
export function isAppStringKey(key: string): boolean {
  if (key.startsWith("doctor.")) return true;
  if (key.startsWith("wizard.")) return true;
  if (key.startsWith("first-run.")) return true;
  if (key.startsWith("health.")) return true;
  if (key.startsWith("approvals.")) return true;
  if (key.startsWith("sites.")) return true;
  if (key.startsWith("diagnostics.")) return true;
  if (key.startsWith("tools.")) return true;
  if (key.startsWith("settings-write.")) return true;
  if (key.startsWith("popover.")) return true;
  if (key.startsWith("updates.")) return true;
  if (key.startsWith("tray.")) return true;
  if (key.startsWith("windows.")) return true;
  if (DESKTOP_KEYS.has(key) && !key.startsWith("agent.")) return true;
  return false;
}

function hasDisallowedControl(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code === 0x09 || code === 0x0a || code === 0x0d) continue;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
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

/** Escape a string for an Apple UTF-8 .strings literal, refusing control bytes. */
export function escapeStringsLiteral(value: string): string {
  if (hasDisallowedControl(value)) {
    throw new Error(
      `gen-app-strings: cannot write ${JSON.stringify(value)} as an Apple .strings literal`,
    );
  }
  return value
    .replaceAll("\\", "\\\\")
    .replaceAll('"', '\\"')
    .replaceAll("\n", "\\n")
    .replaceAll("\r", "\\r")
    .replaceAll("\t", "\\t");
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

/** Return any MakePRI key conflicts across a list of .resw <data name="..."> keys:
 *  invalid syntax, case-insensitive duplicates, or dotted parent/leaf prefix collisions. */
export function findMakePriCollisions(reswKeys: readonly string[]): string[] {
  const errors: string[] = [];
  const seenLower = new Map<string, string>();
  const parentPrefixes = new Set<string>();

  for (const key of reswKeys) {
    if (!VALID_CATALOG_KEY.test(key)) {
      errors.push(`invalid MakePRI key: ${JSON.stringify(key)}`);
      continue;
    }
    const lower = key.toLowerCase();
    const prev = seenLower.get(lower);
    if (prev !== undefined) {
      errors.push(
        `case-insensitive duplicate key: ${JSON.stringify(prev)} vs ${JSON.stringify(key)}`,
      );
      continue;
    }
    seenLower.set(lower, key);

    const parts = lower.split(".");
    for (let i = 1; i < parts.length; i++) {
      parentPrefixes.add(parts.slice(0, i).join("."));
    }
  }

  for (const [lower, original] of seenLower.entries()) {
    if (parentPrefixes.has(lower)) {
      errors.push(`dotted parent/leaf collision on key: ${JSON.stringify(original)}`);
    }
  }

  return errors;
}

/** Build the deterministic MakePRI-safe key plan for Windows .resw and C# lookup tables.
 *  Detects every catalog key that is a case-insensitive dotted prefix of another key,
 *  rewrites it to `<key>.self`, and fails closed if any duplicate or collision remains. */
export function buildWindowsKeyPlan(keys: readonly string[]): AppStringsKeyPlan {
  if (keys.length === 0) {
    throw new Error("gen-app-strings: app string key list must not be empty");
  }

  const seenLower = new Map<string, string>();
  const parentPrefixes = new Set<string>();

  for (const key of keys) {
    if (!VALID_CATALOG_KEY.test(key)) {
      throw new Error(`gen-app-strings: invalid catalog key ${JSON.stringify(key)}`);
    }
    const lower = key.toLowerCase();
    const prev = seenLower.get(lower);
    if (prev !== undefined) {
      throw new Error(
        `gen-app-strings: case-insensitive duplicate catalog key ${JSON.stringify(prev)} and ${JSON.stringify(key)}`,
      );
    }
    seenLower.set(lower, key);

    const parts = lower.split(".");
    for (let i = 1; i < parts.length; i++) {
      parentPrefixes.add(parts.slice(0, i).join("."));
    }
  }

  const collidingParentKeys: string[] = [];
  const catalogToReswKey = new Map<string, string>();
  const catalogToLoaderKey = new Map<string, string>();
  const emittedReswKeys: string[] = [];

  for (const key of keys) {
    const isParent = parentPrefixes.has(key.toLowerCase());
    const reswKey = isParent ? `${key}.self` : key;
    if (isParent) {
      collidingParentKeys.push(key);
    }
    catalogToReswKey.set(key, reswKey);
    catalogToLoaderKey.set(key, reswKey.replaceAll(".", "/"));
    emittedReswKeys.push(reswKey);
  }

  const residualCollisions = findMakePriCollisions(emittedReswKeys);
  if (residualCollisions.length > 0) {
    throw new Error(
      `gen-app-strings: MakePRI collision remains after .self rewrite: ${residualCollisions.join("; ")}`,
    );
  }

  return {
    keys: [...keys],
    collidingParentKeys,
    catalogToReswKey,
    catalogToLoaderKey,
  };
}

function appKeysOf(catalog: Readonly<Record<string, string>>): string[] {
  return Object.keys(catalog).filter(isAppStringKey);
}

function assertCatalogKeyParity(enKeys: readonly string[], esKeys: readonly string[]): void {
  const enSet = new Set(enKeys);
  const esSet = new Set(esKeys);
  const missingInEs = enKeys.filter((k) => !esSet.has(k));
  const extraInEs = esKeys.filter((k) => !enSet.has(k));
  if (missingInEs.length > 0 || extraInEs.length > 0) {
    throw new Error(
      `gen-app-strings: en/es app key mismatch (missing in es: [${missingInEs.join(", ")}], extra in es: [${extraInEs.join(", ")}])`,
    );
  }
}

/** Generate the complete Apple UTF-8 .strings file for one locale. */
export function generateStringsFile(
  catalog: Readonly<Record<string, string>>,
  lang: AppStringsLang,
): string {
  const sourceFile = lang === "en" ? "src/i18n/catalog-en.ts" : "src/i18n/catalog-es.ts";
  const lines: string[] = [
    `/* Generated by scripts/gen-app-strings.ts from ${sourceFile}. Do not edit. */`,
    "/* Change the TS catalog and run `pnpm exec tsx scripts/gen-app-strings.ts`. */",
    "",
  ];

  for (const [key, value] of Object.entries(catalog)) {
    if (!isAppStringKey(key)) continue;
    lines.push(`"${escapeStringsLiteral(key)}" = "${escapeStringsLiteral(value)}";`);
  }

  return `${lines.join("\n")}\n`;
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

/** Generate a MakePRI-safe Windows .resw XML resource file for one locale. */
export function generateReswFile(
  catalog: Readonly<Record<string, string>>,
  lang: AppStringsLang,
): string {
  const sourceFile = lang === "en" ? "src/i18n/catalog-en.ts" : "src/i18n/catalog-es.ts";
  const keys = appKeysOf(catalog);
  const plan = buildWindowsKeyPlan(keys);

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

/** Generate windows/Browxai.Core/AppStrings.generated.cs with MakePRI-safe .resw and
 *  ResourceLoader lookup tables, generated English fallback, and single-pass rendering. */
export function generateAppStringsCSharp(
  enCatalog: Readonly<Record<string, string>>,
  esCatalog?: Readonly<Record<string, string>>,
): string {
  const enKeys = appKeysOf(enCatalog);
  if (esCatalog !== undefined) {
    assertCatalogKeyParity(enKeys, appKeysOf(esCatalog));
  }
  const plan = buildWindowsKeyPlan(enKeys);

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

function writeOrCheckTarget(relPath: string, expected: string, checkOnly: boolean): boolean {
  const absPath = join(ROOT, relPath);
  if (checkOnly) {
    const actual = existsSync(absPath) ? readFileSync(absPath, "utf8") : null;
    if (actual !== expected) {
      process.stderr.write(`${relPath} is stale. Run pnpm exec tsx scripts/gen-app-strings.ts\n`);
      return true;
    }
    return false;
  }

  mkdirSync(dirname(absPath), { recursive: true });
  writeFileSync(absPath, expected, "utf8");
  process.stdout.write(`wrote ${relPath} (${expected.split("\n").length - 1} lines)\n`);
  return false;
}

function main(argv: readonly string[]): void {
  if (argv.length > 1 || (argv.length === 1 && argv[0] !== "--check")) {
    throw new Error(
      `gen-app-strings: unsupported arguments ${JSON.stringify(argv)}; expected no arguments or --check`,
    );
  }
  const checkOnly = argv[0] === "--check";
  const catalogs: Readonly<Record<AppStringsLang, Readonly<Record<string, string>>>> = {
    en: EN,
    es: ES,
  };

  assertCatalogKeyParity(appKeysOf(EN), appKeysOf(ES));

  let stale = false;
  for (const lang of ["en", "es"] as const) {
    stale =
      writeOrCheckTarget(
        STRINGS_PATHS[lang],
        generateStringsFile(catalogs[lang], lang),
        checkOnly,
      ) || stale;
  }
  for (const lang of ["en", "es"] as const) {
    stale =
      writeOrCheckTarget(RESW_PATHS[lang], generateReswFile(catalogs[lang], lang), checkOnly) ||
      stale;
  }
  stale =
    writeOrCheckTarget(CSHARP_APP_STRINGS_PATH, generateAppStringsCSharp(EN, ES), checkOnly) ||
    stale;

  if (stale) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2));
}
