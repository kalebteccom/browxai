// Drift and wiring guard for the generated macOS .strings catalogs, Windows
// MakePRI-safe en-US/es-ES .resw catalogs, and Browxai.Core AppStrings.generated.cs
// (RFC 0024 section 6.4, RFC 0025 section 5.1, RFC 0028 section 6.5).
//
// CI compares text: the checked-in macos/launcher/{en,es}.lproj/Localizable.strings,
// windows/Browxai.App/Strings/{en-US,es-ES}/Resources.resw, and
// windows/Browxai.Core/AppStrings.generated.cs must equal a fresh run of
// scripts/gen-app-strings.ts over the TS catalogs, with zero MakePRI dotted
// parent/leaf collisions.
//
// Fix a failure with `pnpm exec tsx scripts/gen-app-strings.ts` and commit.

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  CSHARP_APP_STRINGS_PATH,
  RESW_PATHS,
  STRINGS_PATHS,
  buildWindowsKeyPlan,
  escapeCSharpStringLiteral,
  escapeStringsLiteral,
  escapeXmlAttr,
  escapeXmlText,
  findMakePriCollisions,
  generateAppStringsCSharp,
  generateReswFile,
  generateStringsFile,
  isAppStringKey,
} from "../../scripts/gen-app-strings.js";
import { DESKTOP_EN } from "../../src/i18n/catalog-desktop-en.js";
import { EN } from "../../src/i18n/catalog-en.js";
import { ES } from "../../src/i18n/catalog-es.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (rel: string): string => readFileSync(join(ROOT, rel), "utf8");

function parseReswDataEntries(xml: string): Array<{ name: string; value: string }> {
  const entries: Array<{ name: string; value: string }> = [];
  const dataPattern =
    /<data name="([^"]+)" xml:space="preserve">\n\s*<value>([\s\S]*?)<\/value>(?:\n\s*<comment>[\s\S]*?<\/comment>)?\n\s*<\/data>/g;
  for (const match of xml.matchAll(dataPattern)) {
    const rawValue = match[2]!
      .replaceAll("&#xD;", "\r")
      .replaceAll("&gt;", ">")
      .replaceAll("&lt;", "<")
      .replaceAll("&quot;", '"')
      .replaceAll("&apos;", "'")
      .replaceAll("&amp;", "&");
    entries.push({ name: match[1]!, value: rawValue });
  }
  return entries;
}

function placeholdersOf(text: string): string[] {
  const names = new Set<string>();
  for (const match of text.matchAll(/\{([A-Za-z][A-Za-z0-9]*)\}/g)) {
    names.add(match[1]!);
  }
  return [...names].sort();
}

describe("generated macOS Localizable.strings", () => {
  it("checked-in en and es Localizable.strings equal a fresh generation", () => {
    expect(read(STRINGS_PATHS.en)).toBe(generateStringsFile(EN, "en"));
    expect(read(STRINGS_PATHS.es)).toBe(generateStringsFile(ES, "es"));
  });

  it("includes every doctor.* key, wizard.* key, and every person-facing RFC 0025 key, and excludes agent.*", () => {
    const enGenerated = generateStringsFile(EN, "en");
    const doctorKeys = Object.keys(EN).filter((k) => k.startsWith("doctor."));
    const wizardKeys = Object.keys(EN).filter((k) => k.startsWith("wizard."));
    const firstRunKeys = Object.keys(EN).filter((k) => k.startsWith("first-run."));
    const healthKeys = Object.keys(EN).filter((k) => k.startsWith("health."));
    const approvalsKeys = Object.keys(EN).filter((k) => k.startsWith("approvals."));
    const sitesKeys = Object.keys(EN).filter((k) => k.startsWith("sites."));
    const diagnosticsKeys = Object.keys(EN).filter((k) => k.startsWith("diagnostics."));
    const toolsKeys = Object.keys(EN).filter((k) => k.startsWith("tools."));
    const settingsWriteKeys = Object.keys(EN).filter((k) => k.startsWith("settings-write."));
    const popoverKeys = Object.keys(EN).filter((k) => k.startsWith("popover."));
    const trayKeys = Object.keys(EN).filter((k) => k.startsWith("tray."));
    const windowsKeys = Object.keys(EN).filter((k) => k.startsWith("windows."));
    const personDesktopKeys = Object.keys(DESKTOP_EN).filter((k) => !k.startsWith("agent."));
    const agentKeys = Object.keys(DESKTOP_EN).filter((k) => k.startsWith("agent."));

    expect(doctorKeys.length).toBeGreaterThan(0);
    expect(wizardKeys.length).toBe(157);
    expect(firstRunKeys.length).toBe(28);
    expect(healthKeys.length).toBe(30);
    expect(approvalsKeys.length).toBe(25);
    expect(sitesKeys.length).toBe(34);
    expect(diagnosticsKeys.length).toBe(17);
    expect(toolsKeys.length).toBe(35);
    expect(settingsWriteKeys.length).toBe(42);
    expect(popoverKeys.length).toBe(4);
    expect(trayKeys.length).toBe(58);
    expect(windowsKeys.length).toBe(542);
    expect(personDesktopKeys.length).toBe(215);
    expect(agentKeys.length).toBe(9);

    for (const k of [
      ...doctorKeys,
      ...wizardKeys,
      ...firstRunKeys,
      ...healthKeys,
      ...approvalsKeys,
      ...sitesKeys,
      ...diagnosticsKeys,
      ...toolsKeys,
      ...settingsWriteKeys,
      ...popoverKeys,
      ...trayKeys,
      ...windowsKeys,
      ...personDesktopKeys,
    ]) {
      expect(isAppStringKey(k), k).toBe(true);
      expect(enGenerated).toContain(`"${k}" = `);
    }
    for (const k of agentKeys) {
      expect(isAppStringKey(k), k).toBe(false);
      expect(enGenerated).not.toContain(`"${k}" = `);
    }
  });

  it("escapes quotes, backslashes, and newlines, and refuses control characters", () => {
    expect(escapeStringsLiteral('Say "hi" \\ now\nnext')).toBe('Say \\"hi\\" \\\\ now\\nnext');
    expect(() => escapeStringsLiteral("bad\u0000byte")).toThrow(/\.strings literal/);
  });

  it("macos/Info.plist.in declares CFBundleLocalizations with en and es", () => {
    const plist = read("macos/Info.plist.in");
    expect(plist).toContain("<key>CFBundleLocalizations</key>");
    expect(plist).toMatch(
      /<key>CFBundleLocalizations<\/key>\s*<array>\s*<string>en<\/string>\s*<string>es<\/string>\s*<\/array>/,
    );
  });

  it("build-app.sh checks for, copies, and verifies both Localizable.strings files", () => {
    const script = read("scripts/macos/build-app.sh");
    const required = /for f in ([^;]*); do\n\s+\[ -f "\$MACOS_DIR\/\$f" \]/.exec(script)?.[1] ?? "";
    expect(required.split(/\s+/)).toContain("launcher/en.lproj/Localizable.strings");
    expect(required.split(/\s+/)).toContain("launcher/es.lproj/Localizable.strings");
    expect(script).toContain('cp "$MACOS_DIR/launcher/$lang.lproj/Localizable.strings"');
    expect(script).toContain('"$RES/en.lproj/Localizable.strings"');
    expect(script).toContain('"$RES/es.lproj/Localizable.strings"');
  });

  it("the Swift self-check compiles status-strings-check.swift and calls checkAppStrings()", () => {
    const header = read("macos/launcher/status-model-check.swift");
    const command = /\/\/ Run on macOS:\n([\s\S]*?)\n\nimport/.exec(header)?.[1] ?? "";
    expect(command).toContain("macos/launcher/status-strings-check.swift");
    expect(header).toMatch(/\n\s+checkAppStrings\(\)\n/);
  });
});

describe("generated Windows .resw catalogs and AppStrings.generated.cs", () => {
  it("checked-in en-US/es-ES Resources.resw and AppStrings.generated.cs equal a fresh generation", () => {
    expect(read(RESW_PATHS.en)).toBe(generateReswFile(EN, "en"));
    expect(read(RESW_PATHS.es)).toBe(generateReswFile(ES, "es"));
    expect(read(CSHARP_APP_STRINGS_PATH)).toBe(generateAppStringsCSharp(EN, ES));
  });

  it("has zero MakePRI dotted parent/leaf collisions, exact 1356-key parity, and excludes agent.*", () => {
    const enXml = read(RESW_PATHS.en);
    const esXml = read(RESW_PATHS.es);
    const cs = read(CSHARP_APP_STRINGS_PATH);

    const enEntries = parseReswDataEntries(enXml);
    const esEntries = parseReswDataEntries(esXml);
    const enKeys = enEntries.map((entry) => entry.name);
    const esKeys = esEntries.map((entry) => entry.name);

    expect(enEntries.length).toBe(1356);
    expect(esEntries.length).toBe(1356);
    expect(enKeys).toEqual(esKeys);
    expect(findMakePriCollisions(enKeys)).toEqual([]);
    expect(findMakePriCollisions(esKeys)).toEqual([]);

    // Colliding parent key prompt.desktop.alwaysUsed is rewritten to .self while its child stays intact.
    expect(enKeys).toContain("prompt.desktop.alwaysUsed.self");
    expect(enKeys).toContain("prompt.desktop.alwaysUsed.action");
    expect(enKeys).not.toContain("prompt.desktop.alwaysUsed");
    expect(cs).toContain("public const int KeyCount = 1356;");
    expect(cs).toContain('["prompt.desktop.alwaysUsed"] = "prompt.desktop.alwaysUsed.self",');
    expect(cs).toContain('["prompt.desktop.alwaysUsed"] = "prompt/desktop/alwaysUsed/self",');
    expect(cs).toContain(
      '["prompt.desktop.alwaysUsed.action"] = "prompt.desktop.alwaysUsed.action",',
    );
    expect(cs).toContain(
      '["prompt.desktop.alwaysUsed.action"] = "prompt/desktop/alwaysUsed/action",',
    );

    for (const agentKey of Object.keys(DESKTOP_EN).filter((k) => k.startsWith("agent."))) {
      expect(enXml).not.toContain(`name="${agentKey}"`);
      expect(esXml).not.toContain(`name="${agentKey}"`);
      expect(cs).not.toContain(`"${agentKey}"`);
    }

    // Verify placeholder parity and XML-escaped special characters round-trip cleanly.
    const enByName = new Map(enEntries.map((entry) => [entry.name, entry.value]));
    const esByName = new Map(esEntries.map((entry) => [entry.name, entry.value]));
    for (const name of enKeys) {
      expect(placeholdersOf(enByName.get(name)!), name).toEqual(
        placeholdersOf(esByName.get(name)!),
      );
    }
    expect(enXml).toContain("<value>Settings &gt; Desktop Apps</value>");
    expect(enXml).toContain("<value>Turn off and restart</value>");
    // No catalog string holds an ampersand now, so the escape is proved on a planted one.
    const planted = { ...EN, "settings.capability.button.turnOffRestart": "Turn off & restart" };
    expect(generateReswFile(planted, "en")).toContain("<value>Turn off &amp; restart</value>");
    expect(esXml).toContain("<value>Ajustes &gt; Apps de escritorio</value>");
  });

  it("rewrites multi-level and case-insensitive dotted parent collisions to .self", () => {
    const nested = buildWindowsKeyPlan([
      "wizard.step",
      "wizard.step.title",
      "wizard.step.title.sub",
    ]);
    expect(nested.collidingParentKeys).toEqual(["wizard.step", "wizard.step.title"]);
    expect(nested.catalogToReswKey.get("wizard.step")).toBe("wizard.step.self");
    expect(nested.catalogToReswKey.get("wizard.step.title")).toBe("wizard.step.title.self");
    expect(nested.catalogToReswKey.get("wizard.step.title.sub")).toBe("wizard.step.title.sub");
    expect(nested.catalogToLoaderKey.get("wizard.step")).toBe("wizard/step/self");
    expect(findMakePriCollisions([...nested.catalogToReswKey.values()])).toEqual([]);

    const ciParent = buildWindowsKeyPlan(["Prompt.Desktop", "prompt.desktop.title"]);
    expect(ciParent.collidingParentKeys).toEqual(["Prompt.Desktop"]);
    expect(ciParent.catalogToReswKey.get("Prompt.Desktop")).toBe("Prompt.Desktop.self");
    expect(findMakePriCollisions([...ciParent.catalogToReswKey.values()])).toEqual([]);
  });

  it("fails closed on residual .self collisions, case-insensitive duplicates, invalid keys, and locale drift", () => {
    expect(() => buildWindowsKeyPlan([])).toThrow(/must not be empty/);
    expect(() => buildWindowsKeyPlan(["a", "a.b", "a.self"])).toThrow(
      /MakePRI collision remains after \.self rewrite/,
    );
    expect(() => buildWindowsKeyPlan(["a", "a.b", "a.self.sub"])).toThrow(
      /MakePRI collision remains after \.self rewrite/,
    );
    expect(() => buildWindowsKeyPlan(["foo.Bar", "foo.bar"])).toThrow(
      /case-insensitive duplicate catalog key/,
    );
    for (const badKey of [
      "",
      ".leading",
      "trailing.",
      "double..dot",
      "slash/key",
      "space key",
      'q"uote',
    ]) {
      expect(() => buildWindowsKeyPlan([badKey]), badKey).toThrow(/invalid catalog key/);
    }
    expect(findMakePriCollisions(["a.b", "a.b.c"])).toEqual([
      'dotted parent/leaf collision on key: "a.b"',
    ]);
    expect(() =>
      generateAppStringsCSharp({ "wizard.a": "One", "wizard.b": "Two" }, { "wizard.a": "Uno" }),
    ).toThrow(/en\/es app key mismatch/);
  });

  it("escapes XML and C# literals and refuses illegal control bytes and lone surrogates", () => {
    expect(escapeXmlText("A & B < C > D\r")).toBe("A &amp; B &lt; C &gt; D&#xD;");
    expect(escapeXmlAttr(`"a" & 'b'`)).toBe("&quot;a&quot; &amp; &apos;b&apos;");
    expect(escapeCSharpStringLiteral('Say "hi" \\ now\n\t\u2028\u2029')).toBe(
      'Say \\"hi\\" \\\\ now\\n\\t\\u2028\\u2029',
    );
    for (const bad of [
      "bad\u0000byte",
      "del\u007fchar",
      "lone\ud800high",
      "lone\udc00low",
      "non\uffffchar",
    ]) {
      expect(() => escapeXmlText(bad)).toThrow(/XML text/);
      expect(() => escapeCSharpStringLiteral(bad)).toThrow(/C# string literal/);
    }
  });
});
