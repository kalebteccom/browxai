import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  exportSettingsText,
  planSettingsAdoption,
  planSettingsImport,
  type AdoptionEntryRef,
  type AdoptionInvalidEntry,
  type AdoptionSkippedEntry,
} from "./settings-portability.js";
import { loadSettingsRegistry, type SettingGate } from "./settings-registry.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const GOLDEN_PATH = join(ROOT, "test", "fixtures", "app-settings", "settings-portability.json");

interface ExportGoldenCase {
  name: string;
  currentFile: string;
  configReadOnly: boolean;
  expectedOk: boolean;
  expectedCode?: string;
  expectedRefusedKey?: string;
  expectedOmittedKeys?: string[];
  expectedExportedObject?: Record<string, unknown>;
  forbiddenSubstrings?: string[];
}

interface ImportGoldenCase {
  name: string;
  currentFile: string | null;
  importFile: string;
  configReadOnly: boolean;
  expectedOk: boolean;
  expectedCode?: string;
  expectedRefusedKey?: string;
  expectedValidationCode?: string;
  expectedGate?: SettingGate;
  expectedWideningIds?: string[];
  expectedOwnerAuthReason?: string | null;
  expectedImportedKeys?: string[];
  expectedPreservedLocalKeys?: string[];
  expectedRemovedKeys?: string[];
  forbiddenSubstrings?: string[];
}

interface AdoptionGoldenCase {
  name: string;
  currentFile: string | null;
  settingIds?: string[];
  inheritedEnv: Record<string, string | undefined>;
  expectedOk: boolean;
  expectedCode?: string;
  expectedGate?: SettingGate;
  expectedWideningIds?: string[];
  expectedOwnerAuthReason?: string | null;
  expectedAdopted?: AdoptionEntryRef[];
  expectedSkipped?: AdoptionSkippedEntry[];
  expectedInvalidInherited?: AdoptionInvalidEntry[];
  expectedUnsetHints?: string[];
  forbiddenSubstrings?: string[];
}

interface PortabilityGoldenDoc {
  version: number;
  exportCases: ExportGoldenCase[];
  importCases: ImportGoldenCase[];
  adoptionCases: AdoptionGoldenCase[];
}

const GOLDEN = JSON.parse(readFileSync(GOLDEN_PATH, "utf8")) as PortabilityGoldenDoc;
const REGISTRY = loadSettingsRegistry();

describe("settings portability contract and golden fixture (RFC 0023 S13/S14)", () => {
  it("golden fixture covers export, import, and adoption invariants", () => {
    expect(GOLDEN.version).toBe(1);
    expect(GOLDEN.exportCases.length).toBeGreaterThanOrEqual(8);
    expect(GOLDEN.importCases.length).toBeGreaterThanOrEqual(18);
    expect(GOLDEN.adoptionCases.length).toBeGreaterThanOrEqual(8);
  });

  it.each(GOLDEN.exportCases.map((c) => [c.name, c] as const))(
    "exportSettingsText: %s",
    (_name, c) => {
      const res = exportSettingsText(c.currentFile, REGISTRY, {
        configReadOnly: c.configReadOnly,
      });
      expect(res.ok, c.name).toBe(c.expectedOk);
      const serialized = JSON.stringify(res);
      for (const secret of c.forbiddenSubstrings ?? []) {
        expect(serialized, `${c.name} leaked forbidden substring`).not.toContain(secret);
      }
      if (!res.ok) {
        expect(res.code, c.name).toBe(c.expectedCode);
        if (c.expectedRefusedKey !== undefined) {
          expect(res.refusedKey, c.name).toBe(c.expectedRefusedKey);
        }
        return;
      }
      expect(res.omittedKeys, c.name).toEqual(c.expectedOmittedKeys);
      expect(JSON.parse(res.exportedJson), c.name).toEqual(c.expectedExportedObject);
      // Exported JSON is deterministic and re-imports cleanly against the same file.
      const again = exportSettingsText(res.exportedJson, REGISTRY);
      expect(again, c.name).toEqual({ ok: true, exportedJson: res.exportedJson, omittedKeys: [] });
      const reimport = planSettingsImport(res.exportedJson, res.exportedJson, REGISTRY);
      expect(reimport.ok, `${c.name} round-trip import`).toBe(true);
      if (reimport.ok) expect(reimport.gate, c.name).toBe("none");
    },
  );

  it.each(GOLDEN.importCases.map((c) => [c.name, c] as const))(
    "planSettingsImport: %s",
    (_name, c) => {
      const res = planSettingsImport(c.currentFile, c.importFile, REGISTRY, {
        configReadOnly: c.configReadOnly,
      });
      expect(res.ok, c.name).toBe(c.expectedOk);
      const serialized = JSON.stringify(res);
      for (const secret of c.forbiddenSubstrings ?? []) {
        expect(serialized, `${c.name} leaked forbidden substring`).not.toContain(secret);
      }
      if (!res.ok) {
        expect(res.code, c.name).toBe(c.expectedCode);
        if (c.expectedRefusedKey !== undefined) {
          expect(res.refusedKey, c.name).toBe(c.expectedRefusedKey);
        }
        if (c.expectedValidationCode !== undefined) {
          expect(res.validationCode, c.name).toBe(c.expectedValidationCode);
        }
        return;
      }
      expect(res.gate, c.name).toBe(c.expectedGate);
      expect(
        res.wideningChanges.map((w) => w.id),
        c.name,
      ).toEqual(c.expectedWideningIds);
      expect(res.ownerAuthReason, c.name).toBe(c.expectedOwnerAuthReason);
      expect(res.importedKeys, c.name).toEqual(c.expectedImportedKeys);
      expect(res.preservedLocalKeys, c.name).toEqual(c.expectedPreservedLocalKeys);
      expect(res.removedKeys, c.name).toEqual(c.expectedRemovedKeys);
    },
  );

  it.each(GOLDEN.adoptionCases.map((c) => [c.name, c] as const))(
    "planSettingsAdoption: %s",
    (_name, c) => {
      const res = planSettingsAdoption(c.currentFile, c.inheritedEnv, REGISTRY, {
        settingIds: c.settingIds,
      });
      expect(res.ok, c.name).toBe(c.expectedOk);
      const serialized = JSON.stringify(res);
      for (const secret of c.forbiddenSubstrings ?? []) {
        expect(serialized, `${c.name} leaked forbidden substring`).not.toContain(secret);
      }
      if (!res.ok) {
        expect(res.code, c.name).toBe(c.expectedCode);
        return;
      }
      expect(res.gate, c.name).toBe(c.expectedGate);
      expect(
        res.wideningChanges.map((w) => w.id),
        c.name,
      ).toEqual(c.expectedWideningIds);
      expect(res.ownerAuthReason, c.name).toBe(c.expectedOwnerAuthReason);
      expect(res.adopted, c.name).toEqual(c.expectedAdopted);
      expect(res.skipped, c.name).toEqual(c.expectedSkipped);
      expect(res.invalidInherited, c.name).toEqual(c.expectedInvalidInherited);
      expect(res.unsetHints, c.name).toEqual(c.expectedUnsetHints);
      for (const hint of res.unsetHints) {
        expect(hint, c.name).toMatch(/^launchctl unsetenv BROWX_[A-Z0-9_]+$/);
      }
    },
  );

  it("refuses every registry export=false and hard-line setting on import and skips all of them on adoption", () => {
    const nonExportableSettable = REGISTRY.entries.filter(
      (e) => e.status === "settable" && !e.export && e.fileKey === null && e.env !== null,
    );
    expect(nonExportableSettable.length).toBeGreaterThan(0);
    for (const spec of nonExportableSettable) {
      const imp = planSettingsImport(
        '{"version":2}',
        JSON.stringify({ version: 2, settings: { [spec.id]: "placeholder" } }),
        REGISTRY,
      );
      expect(imp.ok, spec.id).toBe(false);
      if (!imp.ok) {
        expect(imp.code, spec.id).toBe("secret-adjacent-import-refused");
        expect(imp.refusedKey, spec.id).toBe(spec.id);
      }
      const adopt = planSettingsAdoption('{"version":2}', { [spec.env!]: "placeholder" }, REGISTRY);
      expect(adopt.ok, spec.id).toBe(true);
      if (adopt.ok) {
        expect(adopt.adopted, spec.id).toEqual([]);
        expect(adopt.skipped, spec.id).toEqual([
          { id: spec.id, env: spec.env!, reason: "secret-adjacent" },
        ]);
      }
    }

    const hardLines = REGISTRY.entries.filter((e) => e.status === "hard-line" && e.env !== null);
    expect(hardLines.length).toBeGreaterThan(0);
    for (const spec of hardLines) {
      const imp = planSettingsImport(
        '{"version":2}',
        JSON.stringify({ version: 2, settings: { [spec.id]: "secret-val" } }),
        REGISTRY,
      );
      expect(imp.ok, spec.id).toBe(false);
      if (!imp.ok) {
        expect(imp.code, spec.id).toBe("hard-line-key");
        expect(imp.refusedKey, spec.id).toBe(spec.id);
        expect(JSON.stringify(imp)).not.toContain("secret-val");
      }
      const adopt = planSettingsAdoption('{"version":2}', { [spec.env!]: "secret-val" }, REGISTRY);
      expect(adopt.ok, spec.id).toBe(true);
      if (adopt.ok) {
        expect(adopt.adopted, spec.id).toEqual([]);
        expect(adopt.skipped, spec.id).toEqual([
          { id: spec.id, env: spec.env!, reason: "hard-line" },
        ]);
        expect(JSON.stringify(adopt)).not.toContain("secret-val");
      }
    }
  });

  it("refuses to import over a current file it cannot validate", () => {
    const current = JSON.stringify({
      version: 2,
      desktopPermaban: [{ id: "com.example.Blocked" }],
      notASetting: true,
    });
    const res = planSettingsImport(current, '{"version":2}', REGISTRY);
    expect(res).toMatchObject({ ok: false, code: "unknown-key" });
    expect(planSettingsImport("{", '{"version":2}', REGISTRY)).toMatchObject({
      ok: false,
      code: "invalid-json",
    });
  });

  it("never echoes URL password credentials when refusing invalid import or adoption URLs", () => {
    const withCreds = ["http://user", "pw-token"].join(":") + "@127.0.0.1:9222";
    const imp = planSettingsImport(
      '{"version":2}',
      JSON.stringify({ version: 2, settings: { "attach.cdpEndpoint": withCreds } }),
      REGISTRY,
    );
    expect(imp.ok).toBe(false);
    expect(JSON.stringify(imp)).not.toContain("pw-token");

    const adopt = planSettingsAdoption('{"version":2}', { BROWX_ATTACH_CDP: withCreds }, REGISTRY);
    expect(adopt.ok).toBe(true);
    if (adopt.ok) {
      expect(adopt.invalidInherited).toEqual([
        { id: "attach.cdpEndpoint", env: "BROWX_ATTACH_CDP", code: "url-userinfo-not-allowed" },
      ]);
      expect(JSON.stringify(adopt)).not.toContain("pw-token");
    }
  });

  it("migrates pre-migration v1 desktopApps into candidate desktopAlwaysAllow on import", () => {
    const v1Current = JSON.stringify({
      version: 1,
      capabilities: ["read", "navigation", "action", "human"],
      desktopApps: ["com.example.Notes"],
      desktopApp: "com.example.Notes",
      axTreeApps: ["com.example.Notes"],
    });
    const imp = planSettingsImport(
      v1Current,
      JSON.stringify({
        version: 2,
        capabilities: ["read", "navigation", "action", "human"],
        settings: { "browser.headless": true },
      }),
      REGISTRY,
      {
        migratedAtIso: "2026-12-25T00:00:00Z",
        isHighReachDesktopApp: () => true,
      },
    );
    expect(imp.ok).toBe(true);
    if (!imp.ok) return;
    expect(imp.gate).toBe("none");
    expect(imp.wideningChanges).toEqual([]);
    expect(imp.preservedLocalKeys).toEqual([
      "desktop.apps",
      "desktop.axTreeApps",
      "desktop.defaultApp",
    ]);
    expect(JSON.parse(imp.candidateJson)).toEqual({
      version: 2,
      capabilities: ["read", "navigation", "action", "human"],
      desktopAlwaysAllow: [
        { id: "com.example.Notes", added: "2026-12-25T00:00:00Z", via: "migrated" },
      ],
      desktopApp: "com.example.Notes",
      axTreeApps: ["com.example.Notes"],
      settings: { "browser.headless": true },
    });
  });

  it("refuses retired and not-offered capabilities fail-closed on both export and import", () => {
    const retired = JSON.stringify({ version: 2, capabilities: ["read", "unstable"] });
    for (const res of [
      exportSettingsText(retired, REGISTRY),
      planSettingsImport('{"version":2}', retired, REGISTRY),
    ]) {
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.code).toBe("retired-capability");
        expect(res.refusedKey).toBe("capabilities.enabled");
      }
    }

    for (const cap of [
      "credentials",
      "captcha",
      "native-secrets",
      "operator-channel",
      "live-view",
    ]) {
      const doc = JSON.stringify({ version: 2, capabilities: ["read", cap] });
      for (const res of [
        exportSettingsText(doc, REGISTRY),
        planSettingsImport('{"version":2}', doc, REGISTRY),
      ]) {
        expect(res.ok, cap).toBe(false);
        if (!res.ok) {
          expect(res.code, cap).toBe("capability-not-offered");
          expect(res.refusedKey, cap).toBe("capabilities.enabled");
        }
      }
    }
  });

  it("refuses __proto__ top-level and settings keys without prototype mutation", () => {
    const topProto = '{"version":2,"__proto__":{"polluted":true}}';
    const settingsProto = '{"version":2,"settings":{"__proto__":{"polluted":true}}}';
    for (const bad of [topProto, settingsProto]) {
      const exp = exportSettingsText(bad, REGISTRY);
      const imp = planSettingsImport('{"version":2}', bad, REGISTRY);
      expect(exp.ok).toBe(false);
      expect(imp.ok).toBe(false);
      if (!exp.ok) expect(exp.code).toBe("unknown-key");
      if (!imp.ok) expect(imp.code).toBe("unknown-key");
    }
    expect(({} as { polluted?: unknown }).polluted).toBeUndefined();
  });

  it("forwards options.platform consistently through import and adoption gate validation", () => {
    const winImport = JSON.stringify({
      version: 2,
      settings: { "storage.workspace": "C:\\Users\\alice\\browxai-work" },
    });
    const imp = planSettingsImport(null, winImport, REGISTRY, { platform: "win32" });
    expect(imp.ok).toBe(true);
    if (imp.ok) {
      expect(imp.gate).toBe("owner");
      expect(imp.wideningChanges.map((w) => w.id)).toEqual(["storage.workspace"]);
    }
    const adopt = planSettingsAdoption(
      null,
      { BROWX_WORKSPACE: "C:\\Users\\alice\\browxai-work" },
      REGISTRY,
      { platform: "win32" },
    );
    expect(adopt.ok).toBe(true);
    if (adopt.ok) {
      expect(adopt.adopted).toEqual([{ id: "storage.workspace", env: "BROWX_WORKSPACE" }]);
      expect(adopt.gate).toBe("owner");
    }
  });

  it("refuses oversized settings documents before JSON parsing", () => {
    const oversized = " ".repeat(8 * 1024 * 1024 + 1) + "{}";
    expect(exportSettingsText(oversized, REGISTRY)).toEqual({ ok: false, code: "too-large" });
    expect(planSettingsImport(null, oversized, REGISTRY)).toEqual({ ok: false, code: "too-large" });
  });
});
