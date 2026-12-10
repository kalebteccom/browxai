// Drift guard for the Browxai.app capability settings (RFC 0020). The app's
// Swift model copies a few daemon facts for display and validation: the
// capability list and tiers, the macOS bundle id rule, the high-reach list,
// Browxai's own bundle ids, the config.json shape check and the get_config
// document. Each copy is pinned to a golden file under test/fixtures/app-settings/.
//
// This file holds each golden to the TypeScript source of the fact.
// macos/launcher/status-capability-check.swift (local, not in CI) holds the Swift
// copies to the same files, so neither side drifts without a failure.

import { afterAll, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import "../../src/tools/tool-metadata.js";
import {
  ALL_CAPABILITIES,
  DEFAULT_CAPABILITIES,
  RETIRED_CAPABILITIES,
  resolveCapabilities,
} from "../../src/util/capabilities.js";
import { BUILTIN_DEFAULTS, ConfigStore } from "../../src/util/config-store.js";
import { TOOL_LIST_MODES } from "../../src/util/tool-list.js";
import { TOOL_PROFILES } from "../../src/util/tool-profile.js";
import { CHROMIUM_SANDBOX_MODES } from "../../src/util/chromium-sandbox.js";
import {
  BROWXAI_SELF_BUNDLE_IDS,
  isBrowxaiSelf,
} from "../../src/engine/adapters/desktop/desktop-app-policy.js";
import {
  axTreeAppsFrom,
  desktopAppsFrom,
  desktopTargetFrom,
} from "../../src/engine/adapters/desktop/desktop-config.js";
import { highReachEntries } from "../../src/engine/adapters/desktop/desktop-high-reach.js";
import { parseIdentity } from "../../src/engine/adapters/desktop/desktop-identity.js";
import { buildDocument } from "../../src/cli/shell-result.js";
import { createServer } from "../../src/server.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const GOLDEN = join(ROOT, "test", "fixtures", "app-settings");

function golden<T>(name: string): T {
  return JSON.parse(readFileSync(join(GOLDEN, name), "utf8")) as T;
}

/** A case's bytes: `text`, after a UTF-8 byte order mark when `bom` is set. */
function caseText(c: { text: string; bom?: boolean }): string {
  return (c.bom ? "﻿" : "") + c.text;
}

const temps: string[] = [];
afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "browxai-app-settings-"));
  temps.push(dir);
  return dir;
}

describe("capabilities.json", () => {
  const caps = golden<{
    all: string[];
    defaults: string[];
    retired: string[];
    tiers: Record<string, string[]>;
    offeredInPane: string[];
    authenticateToTurnOn: string[];
  }>("capabilities.json");

  it("lists ALL_CAPABILITIES in order, the defaults and the retired names", () => {
    expect(caps.all).toEqual([...ALL_CAPABILITIES]);
    expect(caps.defaults).toEqual([...DEFAULT_CAPABILITIES]);
    expect(caps.retired).toEqual(Object.keys(RETIRED_CAPABILITIES));
  });

  it("puts every capability in exactly one tier, the defaults in their own", () => {
    expect(Object.keys(caps.tiers).sort()).toEqual(
      ["default", "highReach", "humanGate", "needsSetup", "standard"].sort(),
    );
    const flat = Object.values(caps.tiers).flat();
    expect(flat.length).toBe(ALL_CAPABILITIES.length);
    expect([...flat].sort()).toEqual([...ALL_CAPABILITIES].sort());
    expect(caps.tiers.default).toEqual([...DEFAULT_CAPABILITIES]);
  });

  it("offers every capability but the needs-setup tier, and gates the human-gate tier", () => {
    expect(caps.tiers.humanGate).toEqual(["self-approval", "human-gate-override"]);
    const needsSetup = new Set(caps.tiers.needsSetup);
    expect(caps.offeredInPane).toEqual(ALL_CAPABILITIES.filter((c) => !needsSetup.has(c)));
    // Turning one of these on in the pane asks the Mac's owner to authenticate first.
    expect(caps.authenticateToTurnOn).toEqual(caps.tiers.humanGate);
    for (const name of caps.authenticateToTurnOn) expect(caps.offeredInPane).toContain(name);
  });
});

describe("bundle-ids.json", () => {
  const ids = golden<{ self: string[]; valid: string[]; invalid: string[] }>("bundle-ids.json");

  it("names Browxai's own ids as desktop-app-policy.ts does", () => {
    expect(ids.self).toEqual([...BROWXAI_SELF_BUNDLE_IDS]);
    for (const id of ids.self) expect(isBrowxaiSelf(parseIdentity("macos", id)), id).toBe(true);
  });

  it.each(golden<{ valid: string[] }>("bundle-ids.json").valid)(
    "%s parses as a bundle id",
    (id) => {
      expect(parseIdentity("macos", id).value).toBe(id);
    },
  );

  it.each(golden<{ invalid: string[] }>("bundle-ids.json").invalid)(
    "%j is refused as a bundle id",
    (id) => {
      expect(() => parseIdentity("macos", id)).toThrow(/^desktop-app-list-invalid: /);
    },
  );

  it("holds no entry with surrounding space, which the daemon would trim and Swift refuses", () => {
    for (const id of [...ids.valid, ...ids.invalid]) expect(id.trim(), id).toBe(id);
  });
});

describe("high-reach-macos.json", () => {
  it("equals the macOS table in desktop-high-reach.ts, category order included", () => {
    const table = golden<Record<string, string[]>>("high-reach-macos.json");
    const source = highReachEntries("macos");
    expect(Object.keys(table)).toEqual(Object.keys(source));
    expect(table).toEqual(source);
  });
});

describe("high-reach-windows.json", () => {
  it("equals the Windows table in desktop-high-reach.ts, category order included", () => {
    const table = golden<Record<string, string[]>>("high-reach-windows.json");
    const source = highReachEntries("windows");
    expect(Object.keys(table)).toEqual(Object.keys(source));
    expect(table).toEqual(source);
  });
});

interface ShapeCase {
  name: string;
  text: string;
  bom?: boolean;
  accepted: boolean;
  user?: string[] | null;
  project?: string[] | null;
  error?: string;
  where?: string;
}

describe("config-json-shapes.json", () => {
  const shapes = golden<{
    listKeys: string[];
    modes: Record<string, string[]>;
    cases: ShapeCase[];
  }>("config-json-shapes.json");

  it("names every list key and mode the shape check knows", () => {
    const arrayKeys = Object.entries(BUILTIN_DEFAULTS)
      .filter(([, v]) => Array.isArray(v))
      .map(([k]) => k);
    expect([...shapes.listKeys].sort()).toEqual(arrayKeys.sort());
    expect(shapes.modes).toEqual({
      toolList: [...TOOL_LIST_MODES],
      toolProfile: [...TOOL_PROFILES],
      chromiumSandbox: [...CHROMIUM_SANDBOX_MODES],
    });
  });

  it.each(shapes.listKeys)("a %s that is not a list of strings stops the server", (key) => {
    const ws = tempDir();
    writeFileSync(join(ws, "config.json"), JSON.stringify({ user: { [key]: "x" } }));
    expect(() => new ConfigStore(ws, {})).toThrow(new RegExp(`"user\\.${key}" is not a list`));
  });

  it("covers every refusal code at least once", () => {
    const codes = new Set(shapes.cases.filter((c) => !c.accepted).map((c) => c.error));
    expect([...codes].sort()).toEqual(
      [
        "bad-mode",
        "invalid-json",
        "list-not-strings",
        "root-not-object",
        "scope-not-object",
      ].sort(),
    );
  });

  it.each(shapes.cases.map((c) => [c.name, c] as const))("%s", (_name, c) => {
    const ws = tempDir();
    writeFileSync(join(ws, "config.json"), caseText(c), "utf8");
    if (!c.accepted) {
      expect(() => new ConfigStore(ws, {})).toThrow(/is malformed/);
      if (c.where) expect(() => new ConfigStore(ws, {})).toThrow(`"${c.where}"`);
      return;
    }
    const store = new ConfigStore(ws, {});
    const user = store.getLayer("user") as { capabilities?: string[] };
    const project = store.getLayer("project") as { capabilities?: string[] };
    expect(user.capabilities ?? null).toEqual(c.user ?? null);
    expect(project.capabilities ?? null).toEqual(c.project ?? null);
  });
});

interface SettingsCase {
  name: string;
  text: string;
  bom?: boolean;
  accepted: boolean;
  capabilities?: string[] | null;
  desktopApps?: string[] | null;
  desktopApp?: string | null;
  axTreeApps?: string[] | null;
  error?: string;
  detail?: string;
}

describe("daemon-settings.json", () => {
  const settings = golden<{ maxDesktopApps: number; version: number; cases: SettingsCase[] }>(
    "daemon-settings.json",
  );
  const accepted = settings.cases.filter((c) => c.accepted);

  it("has accepted and refused cases", () => {
    expect(accepted.length).toBeGreaterThanOrEqual(5);
    expect(settings.cases.length - accepted.length).toBeGreaterThanOrEqual(20);
  });

  // The launcher turns an accepted file into BROWX_CAPABILITIES, BROWX_DESKTOP_APPS,
  // BROWX_DESKTOP_APP and BROWX_DESKTOP_AX_TREE_APPS. The daemon's own readers must
  // take each one, so a file the app accepts never stops the daemon or every desktop
  // session.
  it.each(accepted.map((c) => [c.name, c] as const))("%s is accepted by the daemon", (_n, c) => {
    expect("axTreeApps" in c, c.name).toBe(true);
    const env: NodeJS.ProcessEnv = {};
    if (c.capabilities) env.BROWX_CAPABILITIES = c.capabilities.join(",");
    if (c.desktopApps) env.BROWX_DESKTOP_APPS = c.desktopApps.join(",");
    if (c.desktopApp) env.BROWX_DESKTOP_APP = c.desktopApp;
    if (c.axTreeApps) env.BROWX_DESKTOP_AX_TREE_APPS = c.axTreeApps.join(",");
    const caps = resolveCapabilities(env);
    expect(caps.warnings).toEqual([]);
    if (c.capabilities) expect([...caps.enabled].sort()).toEqual([...c.capabilities].sort());
    const apps = desktopAppsFrom(env, "macos");
    expect(apps.length).toBe(c.desktopApps?.length ?? 0);
    expect(apps.length).toBeLessThanOrEqual(settings.maxDesktopApps);
    for (const app of apps) expect(isBrowxaiSelf(app)).toBe(false);
    if (apps.length > 0) expect(() => desktopTargetFrom(env, "macos", apps)).not.toThrow();
    const treeApps = axTreeAppsFrom(env, "macos", apps);
    expect(treeApps.length).toBe(c.axTreeApps?.length ?? 0);
    for (const app of treeApps) expect(isBrowxaiSelf(app)).toBe(false);
  });

  it("refuses each ax-tree-app-not-listed case the same way axTreeAppsFrom does", () => {
    const offList = settings.cases.filter((c) => c.error === "ax-tree-app-not-listed");
    expect(offList.length).toBeGreaterThanOrEqual(2);
    for (const c of offList) {
      const parsed = JSON.parse(c.text) as { desktopApps?: string[]; axTreeApps: string[] };
      const env: NodeJS.ProcessEnv = {
        BROWX_DESKTOP_AX_TREE_APPS: parsed.axTreeApps.join(","),
      };
      if (parsed.desktopApps) env.BROWX_DESKTOP_APPS = parsed.desktopApps.join(",");
      const apps = desktopAppsFrom(env, "macos");
      expect(() => axTreeAppsFrom(env, "macos", apps), c.name).toThrow(
        /^desktop-setting-invalid: /,
      );
    }
  });

  it("refuses the capabilities the pane never offers, and accepts none of them", () => {
    const tiers = golden<{ tiers: Record<string, string[]> }>("capabilities.json").tiers;
    const notOffered = new Set(tiers.needsSetup);
    const refused = settings.cases.filter((c) => c.error === "capability-not-offered");
    expect(refused.map((c) => c.detail).sort()).toEqual([...notOffered].sort());
    for (const c of accepted) {
      for (const name of c.capabilities ?? []) expect(notOffered.has(name), c.name).toBe(false);
    }
  });

  it("accepts each human-gate capability, which the pane writes only after owner authentication", () => {
    const tiers = golden<{ tiers: Record<string, string[]> }>("capabilities.json").tiers;
    for (const name of tiers.humanGate!) {
      expect(
        accepted.some((c) => c.capabilities?.includes(name)),
        name,
      ).toBe(true);
    }
  });

  it("refuses each capability the daemon would refuse or ignore", () => {
    // A name with surrounding space is left out: the daemon trims it, the app refuses it.
    const named = settings.cases.filter(
      (c) =>
        (c.error === "unknown-capability" || c.error === "retired-capability") &&
        c.detail?.trim() === c.detail,
    );
    expect(named.length).toBeGreaterThanOrEqual(2);
    for (const c of named) {
      const list = (JSON.parse(c.text) as { capabilities: string[] }).capabilities.join(",");
      const resolved = (() => {
        try {
          return resolveCapabilities({ BROWX_CAPABILITIES: list });
        } catch {
          return undefined;
        }
      })();
      // Unknown throws; retired is dropped with a warning.
      expect(resolved === undefined || resolved.warnings.length > 0, c.name).toBe(true);
    }
  });
});

interface CallCase {
  name: string;
  document: Record<string, unknown>;
  live: string[] | null;
}

describe("get-config-call.json", () => {
  const cases = golden<{ cases: CallCase[] }>("get-config-call.json").cases;

  it("matches the document `browxai call get_config` prints for a real server", async () => {
    const saved = ["BROWX_CAPABILITIES", "BROWX_WORKSPACE"].map((k) => [k, process.env[k]]);
    process.env.BROWX_CAPABILITIES = "read,navigation,action,human,native-desktop";
    process.env.BROWX_WORKSPACE = tempDir();
    const server = await createServer({ headless: true }).finally(() => {
      for (const [k, v] of saved) {
        if (v === undefined) delete process.env[k!];
        else process.env[k!] = v;
      }
    });
    try {
      const result = await server.handlers.get_config!({});
      const { doc } = buildDocument(result, 40_000);
      const data = doc.data as { scope: string; config: { capabilities: string[] } };
      expect(doc.isError).toBe(false);
      expect(doc.truncated).toBeUndefined();
      expect(data.scope).toBe("resolved");
      expect(data.config.capabilities).toEqual(
        ["action", "human", "native-desktop", "navigation", "read"].sort(),
      );
      // The first golden case is this same document's shape.
      const first = cases[0]!;
      const goldenData = first.document.data as typeof data;
      expect(first.live).toEqual(data.config.capabilities);
      expect(goldenData.scope).toBe(data.scope);
      expect(goldenData.config.capabilities).toEqual(data.config.capabilities);
      expect(Object.keys(first.document).sort()).toEqual(Object.keys(doc).sort());
    } finally {
      await server.shutdown().catch(() => undefined);
    }
  });

  it("names a live set only for an uncut resolved view", () => {
    for (const c of cases) {
      const data = c.document.data as { scope?: string } | undefined;
      const readable =
        c.document.isError === false &&
        c.document.truncated === undefined &&
        data?.scope === "resolved";
      if (c.live !== null) expect(readable, c.name).toBe(true);
    }
    expect(cases.filter((c) => c.live === null).length).toBeGreaterThanOrEqual(4);
  });
});
