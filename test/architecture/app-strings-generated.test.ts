// Drift and wiring guard for the generated macOS .strings catalogs
// (RFC 0024 section 6.4, RFC 0025 section 5.1). CI builds no Swift, so it
// compares text: the checked-in macos/launcher/{en,es}.lproj/Localizable.strings
// must equal a fresh run of scripts/gen-app-strings.ts over the TS catalogs.
// Info.plist.in, scripts/macos/build-app.sh, and the local Swift self-check
// are also pinned so the bundle and self-check cannot silently drift apart.
//
// Fix a failure with `pnpm exec tsx scripts/gen-app-strings.ts` and commit.

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  STRINGS_PATHS,
  escapeStringsLiteral,
  generateStringsFile,
  isAppStringKey,
} from "../../scripts/gen-app-strings.js";
import { DESKTOP_EN } from "../../src/i18n/catalog-desktop-en.js";
import { EN } from "../../src/i18n/catalog-en.js";
import { ES } from "../../src/i18n/catalog-es.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (rel: string): string => readFileSync(join(ROOT, rel), "utf8");

describe("generated macOS Localizable.strings", () => {
  it("checked-in en and es Localizable.strings equal a fresh generation", () => {
    expect(read(STRINGS_PATHS.en)).toBe(generateStringsFile(EN, "en"));
    expect(read(STRINGS_PATHS.es)).toBe(generateStringsFile(ES, "es"));
  });

  it("includes every doctor.* key, wizard.* key, and every person-facing RFC 0025 key, and excludes agent.*", () => {
    const enGenerated = generateStringsFile(EN, "en");
    const doctorKeys = Object.keys(EN).filter((k) => k.startsWith("doctor."));
    const wizardKeys = Object.keys(EN).filter((k) => k.startsWith("wizard."));
    const approvalsKeys = Object.keys(EN).filter((k) => k.startsWith("approvals."));
    const sitesKeys = Object.keys(EN).filter((k) => k.startsWith("sites."));
    const settingsWriteKeys = Object.keys(EN).filter((k) => k.startsWith("settings-write."));
    const popoverKeys = Object.keys(EN).filter((k) => k.startsWith("popover."));
    const personDesktopKeys = Object.keys(DESKTOP_EN).filter((k) => !k.startsWith("agent."));
    const agentKeys = Object.keys(DESKTOP_EN).filter((k) => k.startsWith("agent."));

    expect(doctorKeys.length).toBeGreaterThan(0);
    expect(wizardKeys.length).toBe(44);
    expect(approvalsKeys.length).toBe(25);
    expect(sitesKeys.length).toBe(34);
    expect(settingsWriteKeys.length).toBe(42);
    expect(popoverKeys.length).toBe(4);
    expect(personDesktopKeys.length).toBe(199);
    expect(agentKeys.length).toBe(9);

    for (const k of [
      ...doctorKeys,
      ...wizardKeys,
      ...approvalsKeys,
      ...sitesKeys,
      ...settingsWriteKeys,
      ...popoverKeys,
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
