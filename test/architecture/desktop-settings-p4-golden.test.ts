// Drift guard and end-to-end golden suite for RFC 0025 Slice P4:
// - version 2 settings file keys (`desktopAlwaysAllow`, `desktopPermaban`,
//   `desktopListsGeneration`, `desktopListsSeal`),
// - canonical HMAC-SHA-256 seal vectors (covering generation, lists, `desktopApp`
//   and `axTreeApps`) and `keyCheckValue` pinned against `node:crypto`,
// - legacy v1 `desktopApps` migration golden cases,
// - launcher handoff goldens (`BROWX_DESKTOP_APPS`, `BROWX_DESKTOP_APPS_SOURCE`,
//   `BROWX_DESKTOP_PERMABAN`) including replay / stale-generation and untrusted
//   keychain ACL cases verified through the real daemon readers and `desktopAppVerdict()`,
// - build-app.sh and status-model-check.swift wiring for the new Swift modules.

import { createHash, createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import "../../src/tools/tool-metadata.js";
import {
  desktopAppVerdict,
  isBrowxaiSelf,
} from "../../src/engine/adapters/desktop/desktop-app-policy.js";
import {
  axTreeAppsFrom,
  desktopAppsFrom,
  desktopAppsSourceFrom,
  desktopAppsTeamsFrom,
  desktopPermabanFrom,
  desktopTargetFrom,
} from "../../src/engine/adapters/desktop/desktop-config.js";
import { parseIdentity } from "../../src/engine/adapters/desktop/desktop-identity.js";
import { builtInBan } from "../../src/engine/adapters/desktop/desktop-permaban.js";
import { validateSettingValue } from "../../src/settings/settings-validators.js";
import { resolveCapabilities } from "../../src/util/capabilities.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const GOLDEN = join(ROOT, "test", "fixtures", "app-settings");

function readJson<T>(name: string): T {
  return JSON.parse(readFileSync(join(GOLDEN, name), "utf8")) as T;
}

interface AlwaysAllowEntry {
  id: string;
  added: string;
  via: "prompt" | "settings" | "migrated";
  teamId?: string;
}

interface PermabanEntry {
  id: string;
  added: string;
}

interface SealVector {
  name: string;
  generation: number;
  desktopAlwaysAllow: AlwaysAllowEntry[] | null;
  desktopPermaban: PermabanEntry[] | null;
  desktopApp: string | null;
  axTreeApps: string[] | null;
  settings?: Record<string, unknown> | null;
  canonical: string;
  seal: string;
}

interface V2ParserCase {
  name: string;
  text: string;
  accepted: boolean;
  version?: number;
  capabilities?: string[] | null;
  desktopAlwaysAllow?: AlwaysAllowEntry[] | null;
  desktopPermaban?: PermabanEntry[] | null;
  desktopListsGeneration?: number | null;
  desktopListsSeal?: string | null;
  desktopApp?: string | null;
  axTreeApps?: string[] | null;
  error?: string;
  detail?: string;
}

interface MigrationCase {
  name: string;
  addedTimestamp: string;
  generation: number;
  v1Text: string;
  expectedAlwaysAllow: AlwaysAllowEntry[] | null;
  expectedDesktopApp: string | null;
  expectedAxTreeApps: string[] | null;
  expectedSeal?: string;
}

interface V2Golden {
  version: number;
  maxDesktopListEntries: number;
  maxDesktopIdLength: number;
  domainSeparator: string;
  kcvPrefix: string;
  testKeyBase64: string;
  testKeyCheckValue: string;
  sealVectors: SealVector[];
  parserCases: V2ParserCase[];
  migrationCases: MigrationCase[];
}

interface VerdictCheck {
  app: string;
  highReachAlwaysAllow?: boolean;
  expectedKind: "allow" | "confirm" | "refuse";
  expectedCode?: string;
}

interface HandoffCase {
  name: string;
  fileText: string | null;
  keychain: {
    state: "present" | "missing" | "locked" | "unreadable";
    generation?: number;
    lastGoodPermaban?: string[];
    reason?: string;
  };
  inheritedEnv: Record<string, string>;
  expectedOutcome: string;
  expectedSeal?: string;
  expectedEnv: Record<string, string>;
  verdictChecks: VerdictCheck[];
}

interface HandoffGolden {
  testKeyBase64: string;
  cases: HandoffCase[];
}

function canonicalSettingValue(v: unknown): string {
  if (typeof v === "boolean" || typeof v === "number" || typeof v === "string") {
    return JSON.stringify(v);
  }
  if (Array.isArray(v)) {
    return `[${v.map((item) => JSON.stringify(item)).join(", ")}]`;
  }
  if (v && typeof v === "object") {
    const entries = Object.entries(v as Record<string, string[]>).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    if (entries.length === 0) return "{}";
    return `{ ${entries.map(([k, list]) => `${JSON.stringify(k)}: [${list.map((s) => JSON.stringify(s)).join(", ")}]`).join(", ")} }`;
  }
  return JSON.stringify(v);
}

function canonicalPayload(
  domainSeparator: string,
  generation: number,
  allow: AlwaysAllowEntry[] | null,
  ban: PermabanEntry[] | null,
  desktopApp: string | null,
  axTreeApps: string[] | null,
  settings: Record<string, unknown> | null = null,
): string {
  const lines: string[] = [domainSeparator, `gen:${generation}`];
  if (allow === null) {
    lines.push("allow:absent");
  } else {
    lines.push(`allow:${allow.length}`);
    for (const e of allow) lines.push(`${e.id}\t${e.added}\t${e.via}\t${e.teamId ?? ""}`);
  }
  if (ban === null) {
    lines.push("ban:absent");
  } else {
    lines.push(`ban:${ban.length}`);
    for (const e of ban) lines.push(`${e.id}\t${e.added}`);
  }
  lines.push(desktopApp === null ? "default:absent" : `default:${desktopApp}`);
  if (axTreeApps === null) {
    lines.push("axTree:absent");
  } else {
    lines.push(`axTree:${axTreeApps.length}`);
    for (const id of axTreeApps) lines.push(id);
  }
  if (settings === null) {
    lines.push("settings:absent");
  } else {
    const keys = Object.keys(settings).sort();
    lines.push(`settings:${keys.length}`);
    for (const key of keys) lines.push(`${key}\t${canonicalSettingValue(settings[key])}`);
  }
  return `${lines.join("\n")}\n`;
}

describe("daemon-settings-v2.json (RFC 0025 P4)", () => {
  const v2 = readJson<V2Golden>("daemon-settings-v2.json");
  const testKey = Buffer.from(v2.testKeyBase64, "base64");

  it("uses a 256-bit test key, verified keyCheckValue, and RFC 0025 section 3.2 caps", () => {
    expect(v2.version).toBe(2);
    expect(v2.maxDesktopListEntries).toBe(256);
    expect(v2.maxDesktopIdLength).toBe(1024);
    expect(testKey.length).toBe(32);
    const kcv = createHash("sha256")
      .update(Buffer.concat([Buffer.from(v2.kcvPrefix, "utf8"), testKey]))
      .digest("base64");
    expect(kcv).toBe(v2.testKeyCheckValue);
  });

  it.each(v2.sealVectors.map((v) => [v.name, v] as const))(
    "HMAC-SHA-256 vector: %s",
    (_name, vec) => {
      const payload = canonicalPayload(
        v2.domainSeparator,
        vec.generation,
        vec.desktopAlwaysAllow,
        vec.desktopPermaban,
        vec.desktopApp,
        vec.axTreeApps,
        vec.settings ?? null,
      );
      expect(payload).toBe(vec.canonical);
      const mac = createHmac("sha256", testKey).update(payload, "utf8").digest("base64");
      expect(mac).toBe(vec.seal);
    },
  );

  it("reordered allow list, generation bump, desktopApp/axTreeApps, and settings map each change the HMAC seal", () => {
    const base = v2.sealVectors.find(
      (x) => x.name === "notes and browser allow with bank ban at generation 1",
    );
    const gen2 = v2.sealVectors.find(
      (x) => x.name === "same lists at generation 2 produce a distinct seal",
    );
    const reordered = v2.sealVectors.find(
      (x) => x.name === "reordered allows produce a distinct seal",
    );
    const withAx = v2.sealVectors.find(
      (x) => x.name === "desktopApp and axTreeApps are covered by the seal",
    );
    const withSettings = v2.sealVectors.find(
      (x) => x.name === "normalized settings map is covered by the v3 seal",
    );
    const swappedTeam = v2.sealVectors.find(
      (x) => x.name === "swapping teamId produces a distinct seal",
    );
    expect(
      new Set([
        base?.seal,
        gen2?.seal,
        reordered?.seal,
        withAx?.seal,
        withSettings?.seal,
        swappedTeam?.seal,
      ]).size,
    ).toBe(6);
  });

  const accepted = v2.parserCases.filter((c) => c.accepted);
  const refused = v2.parserCases.filter((c) => !c.accepted);

  it("covers accepted and refused v2 parser cases including generation, built-in bans, and expires", () => {
    expect(accepted.length).toBeGreaterThanOrEqual(6);
    expect(refused.length).toBeGreaterThanOrEqual(25);
    const codes = new Set(refused.map((c) => c.error));
    for (const required of [
      "unsupported-version",
      "invalid-file",
      "unknown-key",
      "invalid-entry",
      "self-app",
      "built-in-ban",
      "invalid-bundle-id",
      "duplicate-app",
      "default-not-listed",
      "ax-tree-app-not-listed",
      "wrong-type",
      "invalid-json",
    ]) {
      expect(codes.has(required), required).toBe(true);
    }
    expect(refused.some((c) => c.error === "invalid-entry" && c.detail === "expires")).toBe(true);
    expect(
      refused.some((c) => c.error === "invalid-entry" && c.detail === "desktopListsGeneration"),
    ).toBe(true);
  });

  it.each(accepted.map((c) => [c.name, c] as const))(
    "accepted v2 case %s passes TS validators and daemon readers",
    (_name, c) => {
      const allowIds = (c.desktopAlwaysAllow ?? []).map((e) => e.id);
      const banIds = (c.desktopPermaban ?? []).map((e) => e.id);
      expect(validateSettingValue("macos-bundle-id-list", allowIds)).toEqual({ ok: true });
      expect(validateSettingValue("macos-bundle-id-list", banIds)).toEqual({ ok: true });

      const env: NodeJS.ProcessEnv = {};
      if (c.capabilities) env.BROWX_CAPABILITIES = c.capabilities.join(",");
      if (allowIds.length > 0) env.BROWX_DESKTOP_APPS = allowIds.join(",");
      if (banIds.length > 0) env.BROWX_DESKTOP_PERMABAN = banIds.join(",");
      if (c.desktopApp) env.BROWX_DESKTOP_APP = c.desktopApp;
      if (c.axTreeApps && c.axTreeApps.length > 0) {
        env.BROWX_DESKTOP_AX_TREE_APPS = c.axTreeApps.join(",");
      }

      const caps = resolveCapabilities(env);
      expect(caps.warnings).toEqual([]);
      const apps = desktopAppsFrom(env, "macos");
      const bans = desktopPermabanFrom(env, "macos");
      expect(apps.length).toBe(allowIds.length);
      expect(bans.length).toBe(banIds.length);
      for (const app of [...apps, ...bans]) {
        expect(isBrowxaiSelf(app)).toBe(false);
        expect(builtInBan(app)).toBeUndefined();
      }
      if (c.desktopApp) {
        expect(() => desktopTargetFrom(env, "macos", apps, { permaban: bans })).not.toThrow();
      }
      const tree = axTreeAppsFrom(env, "macos", apps);
      expect(tree.length).toBe(c.axTreeApps?.length ?? 0);
    },
  );

  it("refused self-app and built-in-ban cases match desktop-permaban.ts and settings-validators.ts", () => {
    for (const c of refused) {
      if (c.error !== "self-app" && c.error !== "built-in-ban") continue;
      expect(c.detail).toBeDefined();
      const id = parseIdentity("macos", c.detail!);
      const ban = builtInBan(id);
      expect(ban, c.name).toBeDefined();
      expect(ban!.self, c.name).toBe(c.error === "self-app");
      const val = validateSettingValue("macos-bundle-id", c.detail!);
      expect(val, c.name).toEqual({
        ok: false,
        code: c.error === "self-app" ? "self-bundle-id" : "built-in-ban",
      });
    }
  });

  it.each(v2.migrationCases.map((c) => [c.name, c] as const))(
    "migration case %s produces valid sealed v2 entries",
    (_name, c) => {
      const parsedV1 = JSON.parse(c.v1Text) as {
        version: number;
        desktopApps?: string[];
        desktopApp?: string;
        axTreeApps?: string[];
      };
      expect(parsedV1.version).toBe(1);
      const migrated = parsedV1.desktopApps
        ? parsedV1.desktopApps.map((id) => ({
            id,
            added: c.addedTimestamp,
            via: "migrated" as const,
          }))
        : null;
      expect(migrated).toEqual(c.expectedAlwaysAllow);
      expect(parsedV1.desktopApp ?? null).toBe(c.expectedDesktopApp);
      expect(parsedV1.axTreeApps ?? null).toEqual(c.expectedAxTreeApps);
      if (c.expectedSeal) {
        const payload = canonicalPayload(
          v2.domainSeparator,
          c.generation,
          migrated,
          null,
          c.expectedDesktopApp,
          c.expectedAxTreeApps,
        );
        const mac = createHmac("sha256", testKey).update(payload, "utf8").digest("base64");
        expect(mac).toBe(c.expectedSeal);
      }
    },
  );
});

describe("daemon-settings-handoff.json (RFC 0025 P4)", () => {
  const handoff = readJson<HandoffGolden>("daemon-settings-handoff.json");

  it("covers verified, migrated, replay/stale-generation, axTree/desktopApp tamper, ACL, locked and fail-closed handoffs", () => {
    expect(handoff.cases.length).toBeGreaterThanOrEqual(20);
    const seals = new Set(handoff.cases.map((c) => c.expectedSeal).filter(Boolean));
    for (const expected of [
      "verified",
      "legacyUnmigratedV1",
      "failed:seal-mismatch",
      "failed:seal-missing",
      "failed:seal-malformed",
      "failed:generation-missing",
      "failed:stale-generation",
      "failed:key-missing",
      "failed:keychain-locked",
      "failed:keychain-unreadable",
      "failed:unsealed-legacy-downgrade",
    ]) {
      expect(seals.has(expected), expected).toBe(true);
    }
  });

  it.each(handoff.cases.map((c) => [c.name, c] as const))(
    "handed-off env parses cleanly and enforces expected verdicts: %s",
    (_name, c) => {
      const env: NodeJS.ProcessEnv = { ...c.expectedEnv };
      const caps = resolveCapabilities(env);
      expect(caps.warnings).toEqual([]);
      const apps = desktopAppsFrom(env, "macos");
      const fileAllows = desktopAppsSourceFrom(env, "macos", apps);
      const fileAllowTeams = desktopAppsTeamsFrom(env, "macos", fileAllows);
      expect(fileAllowTeams.size).toBeLessThanOrEqual(fileAllows.length);
      const permaban = desktopPermabanFrom(env, "macos");
      const axTree = axTreeAppsFrom(env, "macos", apps);
      expect(axTree.length).toBeGreaterThanOrEqual(0);
      if (env.BROWX_DESKTOP_APP) {
        expect(() => desktopTargetFrom(env, "macos", apps, { permaban })).not.toThrow();
      }
      for (const vc of c.verdictChecks) {
        const verdict = desktopAppVerdict("open", parseIdentity("macos", vc.app), apps, "macos", {
          permaban,
          fileAllows,
          appChannel: true,
          highReachAlwaysAllow: vc.highReachAlwaysAllow === true,
        });
        expect(verdict.kind, `${c.name} -> ${vc.app}`).toBe(vc.expectedKind);
        if (vc.expectedCode) {
          expect(
            verdict.kind === "refuse" ? verdict.code : undefined,
            `${c.name} -> ${vc.app}`,
          ).toBe(vc.expectedCode);
        }
      }
    },
  );
});

describe("macOS build and self-check wiring for P4 seal modules", () => {
  const read = (rel: string): string => readFileSync(join(ROOT, rel), "utf8");

  it("build-app.sh checks and compiles status-desktop-seal-model.swift and status-desktop-seal-io.swift", () => {
    const script = read("scripts/macos/build-app.sh");
    const required = /for f in ([^;]*); do\n\s+\[ -f "\$MACOS_DIR\/\$f" \]/.exec(script)?.[1] ?? "";
    const reqList = required.split(/\s+/);
    const sources = /LAUNCHER_SOURCES=\(\n([\s\S]*?)\n\)/.exec(script)?.[1] ?? "";
    for (const file of [
      "launcher/status-desktop-seal-model.swift",
      "launcher/status-desktop-seal-io.swift",
    ]) {
      expect(reqList, file).toContain(file);
      expect(sources, file).toContain(`"$MACOS_DIR/${file}"`);
    }
  });

  it("status-model-check.swift compiles the seal model, IO and check, and invokes checkDesktopSealAndHandoff()", () => {
    const header = read("macos/launcher/status-model-check.swift");
    const command = /\/\/ Run on macOS:\n([\s\S]*?)\n\nimport/.exec(header)?.[1] ?? "";
    for (const file of [
      "macos/launcher/status-desktop-seal-model.swift",
      "macos/launcher/status-desktop-seal-io.swift",
      "macos/launcher/status-desktop-seal-check.swift",
    ]) {
      expect(command, file).toContain(file);
    }
    expect(header).toMatch(/\n\s+checkDesktopSealAndHandoff\(\)\n/);
  });
});
