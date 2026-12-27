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
import {
  emitAppStringsCSharp,
  emitReswFile,
  escapeCSharpStringLiteral,
  escapeXmlAttr,
  escapeXmlText,
  type AppStringsKeyPlan,
  type AppStringsLang,
} from "./gen-app-strings-emit.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export {
  escapeCSharpStringLiteral,
  escapeXmlAttr,
  escapeXmlText,
  type AppStringsKeyPlan,
  type AppStringsLang,
};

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

/** Generate a MakePRI-safe Windows .resw XML resource file for one locale. */
export function generateReswFile(
  catalog: Readonly<Record<string, string>>,
  lang: AppStringsLang,
): string {
  return emitReswFile(catalog, buildWindowsKeyPlan(appKeysOf(catalog)), lang);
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
  return emitAppStringsCSharp(enCatalog, buildWindowsKeyPlan(enKeys));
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
