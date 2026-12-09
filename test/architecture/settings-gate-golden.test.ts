// Drift guard and shared golden suite for RFC 0023 Slice S4:
// - pure registry-driven gate function (section 2.6), replacing RFC 0020's
//   `humanGateCapabilitiesTurnedOn` and the section 10.3 web accessibility tree rule,
// - every widening direction (`add`, `remove`, `up`, `down`, `true`, `false`,
//   `set`, `order`, `none`), `emptyWidens`, `widensExceptions`, `ownerValues`,
//   `map`, case-insensitive macOS `bundleIdList`, RFC 0025 high-reach migrated
//   promotion, multi-key batched edits (`owner > sheet > none`), owner auth
//   reason formatting, and fail-closed invalid/unknown handling,
// - Swift source parity checks proving `humanGateCapabilitiesTurnedOn` is gone
//   and `status-owner-auth-check.swift` drives the exact same golden file.

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { highReachEntries } from "../../src/engine/adapters/desktop/desktop-high-reach.js";
import {
  evaluateSettingsTextGate,
  settingsOwnerAuthReason,
} from "../../src/settings/settings-gate.js";
import { loadSettingsRegistry, type SettingGate } from "../../src/settings/settings-registry.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const GOLDEN_PATH = join(ROOT, "test", "fixtures", "app-settings", "settings-gate.json");

interface GateGoldenCase {
  name: string;
  before: string | null;
  after: string;
  expectedGate: SettingGate;
  expectedWideningIds: string[];
  expectedInvalid: boolean;
  expectedReason: string | null;
}

interface GateGoldenDoc {
  version: number;
  cases: GateGoldenCase[];
}

const GOLDEN = JSON.parse(readFileSync(GOLDEN_PATH, "utf8")) as GateGoldenDoc;
const REGISTRY = loadSettingsRegistry();
const MACOS_HIGH_REACH_IDS = new Set(
  Object.values(highReachEntries("macos"))
    .flat()
    .map((id) => id.toLowerCase()),
);
const IS_HIGH_REACH = (bundleId: string): boolean =>
  MACOS_HIGH_REACH_IDS.has(bundleId.toLowerCase());

const BANNED_REASON_WORDS = [
  "secure",
  "security",
  "verify",
  "required",
  "must",
  "please",
  "!",
  "\u2013",
  "\u2014",
  "apple",
  "touch id",
  "password",
  "browxai",
];

describe("settings-gate.json shared gate goldens (RFC 0023 S4)", () => {
  it("covers all gate levels, widening directions, critical settings, batching, and fail-closed cases", () => {
    expect(GOLDEN.version).toBe(1);
    expect(GOLDEN.cases.length).toBeGreaterThanOrEqual(50);

    const gates = new Set(GOLDEN.cases.map((c) => c.expectedGate));
    expect(gates).toEqual(new Set(["none", "sheet", "owner"]));

    const coveredIds = new Set(GOLDEN.cases.flatMap((c) => c.expectedWideningIds));
    for (const requiredId of [
      "capabilities.enabled",
      "approvals.confirmRequired",
      "sites.allowedOrigins",
      "sites.blockedOrigins",
      "sites.extraSchemes",
      "browser.disableWebSecurity",
      "browser.chromiumSandbox",
      "tools.plugins",
      "attach.cdpEndpoint",
      "attach.claimExisting",
      "desktop.apps",
      "desktop.permaban",
      "desktop.axTreeApps",
      "desktop.axEnhancedApps",
      "desktop.humanIdleMs",
      "desktop.maxInputsPerSecond",
      "phones.iosTarget",
      "phones.iosWdaUrl",
      "credentials.requireMaskedInput",
      "credentials.origins",
      "credentials.oathtoolBin",
      "credentials.onePasswordBin",
      "credentials.bitwardenBin",
      "credentials.lastpassBin",
    ]) {
      expect(coveredIds.has(requiredId), `missing golden coverage for ${requiredId}`).toBe(true);
    }

    expect(GOLDEN.cases.some((c) => c.expectedInvalid)).toBe(true);
    expect(GOLDEN.cases.some((c) => c.expectedWideningIds.length >= 4)).toBe(true);
    expect(
      GOLDEN.cases.some(
        (c) =>
          c.expectedReason === "change Approvals, Sites and 2 more settings in its settings file",
      ),
    ).toBe(true);
  });

  it.each(GOLDEN.cases.map((c) => [c.name, c] as const))(
    "evaluates expected gate, widening ids, invalid state, and auth reason: %s",
    (_name, c) => {
      const decision = evaluateSettingsTextGate(REGISTRY, c.before, c.after, {
        isHighReachDesktopApp: IS_HIGH_REACH,
      });

      expect(decision.gate, c.name).toBe(c.expectedGate);
      expect(
        decision.wideningChanges.map((ch) => ch.id),
        c.name,
      ).toEqual(c.expectedWideningIds);
      expect(decision.invalidCode !== null, c.name).toBe(c.expectedInvalid);

      const reason = settingsOwnerAuthReason(decision);
      expect(reason, c.name).toBe(c.expectedReason);

      if (reason !== null) {
        expect(reason[0], c.name).toMatch(/^[a-z]$/);
        expect(reason.endsWith("."), c.name).toBe(false);
        expect(reason.length, c.name).toBeLessThanOrEqual(80);
        const lower = reason.toLowerCase();
        for (const word of BANNED_REASON_WORDS) {
          expect(lower.includes(word), `${c.name}: banned word "${word}" in "${reason}"`).toBe(
            false,
          );
        }
        // Auth reason must never leak user values (paths, URLs, bundle IDs, origins).
        expect(reason, c.name).not.toMatch(/\/opt\/|http:\/\/|https:\/\/|com\.|company\./);
      }
    },
  );
});

describe("RFC 0023 S4 Swift replacement and self-check wiring", () => {
  const read = (rel: string): string => readFileSync(join(ROOT, rel), "utf8");

  it("replaces humanGateCapabilitiesTurnedOn with the registry-driven gate in Swift", () => {
    const ownerAuth = read("macos/launcher/status-owner-auth-model.swift");
    expect(ownerAuth).not.toContain("func humanGateCapabilitiesTurnedOn");
    expect(ownerAuth).toContain("func evaluateSettingChange(");
    expect(ownerAuth).toContain("func evaluateSettingsGate(");
    expect(ownerAuth).toContain("func evaluateSettingsWriteGate(");
    expect(ownerAuth).toContain("func evaluateSettingsBytesGate(");
    expect(ownerAuth).toContain("func evaluateCapabilityWriteGate(");
    expect(ownerAuth).toContain("func settingsOwnerAuthenticationReason(");
  });

  it("wires settings-gate.json into status-owner-auth-check.swift and status-model-check.swift", () => {
    const check = read("macos/launcher/status-owner-auth-check.swift");
    const runner = read("macos/launcher/status-model-check.swift");
    expect(check).toContain("settings-gate.json");
    expect(check).toContain("checkSettingsGateGoldens()");
    expect(runner).toMatch(/\n\s+checkOwnerAuthentication\(\)\n/);
  });
});
