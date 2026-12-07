import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  SettingsRegistryError,
  loadSettingsRegistry,
  parseSettingsRegistry,
  validateSettingsRegistry,
  type SettingsRegistry,
} from "./settings-registry.js";
import {
  SETTING_VALIDATORS,
  serializeSettingForEnv,
  validateSettingValue,
} from "./settings-validators.js";

const TEXT = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "registry.json"), "utf8");
const fresh = (): SettingsRegistry => JSON.parse(TEXT) as SettingsRegistry;

function problemsAfter(edit: (r: SettingsRegistry) => void): string[] {
  const r = fresh();
  edit(r);
  return validateSettingsRegistry(r);
}

describe("settings registry loader and validator", () => {
  it("validates and loads the checked-in registry.json cleanly", () => {
    expect(validateSettingsRegistry(JSON.parse(TEXT))).toEqual([]);
    const loaded = loadSettingsRegistry();
    expect(loaded.version).toBe(1);
    expect(loaded.entries.length).toBe(113);
    expect(loaded.entries.filter((e) => e.status === "settable")).toHaveLength(80);
    expect(loaded.entries.filter((e) => e.status === "hard-line")).toHaveLength(12);
    expect(loaded.entries.filter((e) => e.status === "not-app")).toHaveLength(9);
    expect(loaded.entries.filter((e) => e.status === "not-a-setting")).toHaveLength(12);
  });

  it("every named validator is referenced by at least one settable entry", () => {
    const used = new Set(
      loadSettingsRegistry()
        .entries.map((e) => e.validator)
        .filter(Boolean),
    );
    expect([...used].sort()).toEqual([...SETTING_VALIDATORS].sort());
  });

  const refused: ReadonlyArray<readonly [string, (r: SettingsRegistry) => void, RegExp]> = [
    ["unknown top-level field", (r) => Object.assign(r, { extra: 1 }), /unknown field "extra"/],
    ["version other than 1", (r) => Object.assign(r, { version: 2 }), /version: must be 1/],
    [
      "unknown entry field",
      (r) => Object.assign(r.entries[0]!, { bogus: true }),
      /unknown field "bogus"/,
    ],
    ["duplicate id", (r) => (r.entries[1]!.id = r.entries[0]!.id), /duplicate id/],
    ["duplicate env", (r) => (r.entries[1]!.env = r.entries[0]!.env), /duplicate env/],
    [
      "duplicate configKey",
      (r) => (r.entries[1]!.configKey = r.entries[0]!.configKey),
      /duplicate configKey/,
    ],
    [
      "duplicate fileKey",
      (r) => (r.entries[1]!.fileKey = r.entries[0]!.fileKey),
      /duplicate fileKey/,
    ],
    ["invalid entry id format", (r) => (r.entries[0]!.id = "bad-id"), /must match area\.name/],
    ["invalid env name", (r) => (r.entries[0]!.env = "NOT_BROWX"), /BROWX_\*/],
    [
      "entry with neither env nor configKey",
      (r) => {
        r.entries[0]!.env = null;
        r.entries[0]!.configKey = null;
      },
      /must name an env variable or a configKey/,
    ],
    [
      "kinds out of canonical order",
      (r) => {
        const ws = r.entries.find((e) => e.env === "BROWX_WORKSPACE")!;
        ws.kind = ["path", "widening"];
      },
      /in that order/,
    ],
    [
      "unknown validator",
      (r) => Object.assign(r.entries[0]!, { validator: "nope" }),
      /unknown validator/,
    ],
    [
      "settable entry missing validator",
      (r) => (r.entries[0]!.validator = null),
      /validator: required for settable/,
    ],
    [
      "widening settable entry with ignore onInvalid",
      (r) => (r.entries[0]!.onInvalid = "ignore"),
      /widening entries must be fail-closed/,
    ],
    [
      "narrowing settable entry with ignore onInvalid",
      (r) => {
        const masked = r.entries.find((e) => e.id === "credentials.requireMaskedInput")!;
        masked.onInvalid = "ignore";
      },
      /narrowing entries must be strictest/,
    ],
    [
      "secret-adjacent entry with export true",
      (r) => {
        const prov = r.entries.find((e) => e.id === "credentials.provider")!;
        prov.export = true;
      },
      /secret and secret-adjacent entries must set export to false/,
    ],
    [
      "hard-line entry missing hardLine metadata",
      (r) => {
        const ro = r.entries.find((e) => e.env === "BROWX_CONFIG_READONLY")!;
        ro.hardLine = null;
      },
      /hardLine: required object/,
    ],
    [
      "settable entry carrying hardLine metadata",
      (r) =>
        (r.entries[0]!.hardLine = {
          rule: "H1",
          reason: "bad",
          showReadOnly: true,
        }),
      /hardLine: must be null/,
    ],
    [
      "hard-line entry with non-none gate",
      (r) => {
        const ro = r.entries.find((e) => e.env === "BROWX_CONFIG_READONLY")!;
        ro.gate = "owner";
      },
      /non-settable entries must use gate "none"/,
    ],
    [
      "default value failing its own validator",
      (r) => {
        const pool = r.entries.find((e) => e.id === "attach.poolMax")!;
        pool.default = 0;
      },
      /fails validator "positive-int"/,
    ],
    [
      "title with double quote rejected",
      (r) => (r.entries[0]!.title = 'Bad "quote"'),
      /plain ASCII text/,
    ],
    [
      "widens order with fewer than two items",
      (r) => (r.entries[0]!.widens = { order: ["only"] }),
      /at least two distinct plain strings/,
    ],
  ];

  it.each(refused)("refuses %s", (_name, edit, pattern) => {
    expect(problemsAfter(edit).join("\n")).toMatch(pattern);
  });

  it("parseSettingsRegistry collects all problems and rejects malformed JSON", () => {
    const broken = fresh();
    broken.entries[0]!.id = "bad";
    broken.entries[1]!.gate = "owner";
    broken.entries[1]!.onInvalid = "ignore";
    let caught: unknown;
    try {
      parseSettingsRegistry(JSON.stringify(broken));
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(SettingsRegistryError);
    expect((caught as SettingsRegistryError).problems.length).toBeGreaterThanOrEqual(2);
    expect(() => parseSettingsRegistry("{")).toThrow(/not JSON/);
  });

  it("serialises validated typed values to their expected env strings", () => {
    expect(serializeSettingForEnv(true)).toBe("1");
    expect(serializeSettingForEnv(false)).toBe("0");
    expect(serializeSettingForEnv(1500)).toBe("1500");
    expect(serializeSettingForEnv("chromium")).toBe("chromium");
    expect(serializeSettingForEnv(["a", "b"])).toBe("a,b");
    expect(
      serializeSettingForEnv({ acme: ["https://a.example.com", "https://b.example.com"] }),
    ).toBe("acme=https://a.example.com|https://b.example.com");
    expect(validateSettingValue("positive-int", 8)).toEqual({ ok: true });
    expect(validateSettingValue("positive-int", 0)).toEqual({
      ok: false,
      code: "invalid-positive-int",
    });
  });
});
