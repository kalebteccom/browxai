// Drift guard for the two files the Browxai.app capability settings write
// (RFC 0020 section 6). The app's Swift writer is held to the golden files under
// test/fixtures/app-settings/ by macos/launcher/status-capability-write-check.swift
// (local, not in CI); this file holds the same goldens to the daemon's own code:
//
// - config-json-repair.json: every file the repair writes still loads, changes
//   only `user.capabilities`, adds back only ceiling names and restores the
//   ceiling when no project list narrows it.
// - daemon-settings-write.json: every settings file the app writes becomes
//   environment the daemon accepts.
// - capability-warnings.json: the warning text the confirmation sheet quotes.
//
// It also drives `set_config` and `reset_config` against a file another writer
// changed, which is the race the app's repair and a running server share.

import { afterAll, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import "../../src/tools/tool-metadata.js";
import { CAPABILITY_WARNINGS, resolveCapabilities } from "../../src/util/capabilities.js";
import { ConfigStore } from "../../src/util/config-store.js";
import { isBrowxaiSelf } from "../../src/engine/adapters/desktop/desktop-app-policy.js";
import {
  desktopAppsFrom,
  desktopTargetFrom,
} from "../../src/engine/adapters/desktop/desktop-config.js";
import { createServer } from "../../src/server.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const GOLDEN = join(ROOT, "test", "fixtures", "app-settings");

function golden<T>(name: string): T {
  return JSON.parse(readFileSync(join(GOLDEN, name), "utf8")) as T;
}

const temps: string[] = [];
afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "browxai-app-settings-write-"));
  temps.push(dir);
  return dir;
}

type Json = Record<string, unknown>;

/** The parsed file with `user.capabilities` taken out. */
function withoutUserCapabilities(text: string): Json {
  const root = JSON.parse(text) as Json;
  const user = root.user as Json | undefined;
  if (user) {
    const rest = { ...user };
    delete rest.capabilities;
    root.user = rest;
  }
  return root;
}

interface RepairCase {
  name: string;
  text: string;
  bom?: boolean;
  ceiling: string[];
  mode: "addMissing" | "removeList";
  configReadonly: boolean;
  accepted: boolean;
  expected?: string;
  added?: string[];
  user?: string[] | null;
  projectListWins?: boolean;
  error?: string;
}

describe("config-json-repair.json", () => {
  const cases = golden<{ cases: RepairCase[] }>("config-json-repair.json").cases;
  const accepted = cases.filter((c) => c.accepted);

  it("covers both modes and every refusal code", () => {
    expect(new Set(accepted.map((c) => c.mode))).toEqual(new Set(["addMissing", "removeList"]));
    expect(new Set(cases.filter((c) => !c.accepted).map((c) => c.error))).toEqual(
      new Set([
        "malformed",
        "config-readonly",
        "nothing-to-repair",
        "duplicate-key",
        "unknown-ceiling-name",
      ]),
    );
  });

  it.each(accepted.map((c) => [c.name, c] as const))("%s", (_name, c) => {
    const ws = tempDir();
    writeFileSync(join(ws, "config.json"), c.expected!, "utf8");
    const env = { BROWX_CAPABILITIES: c.ceiling.join(",") };
    const store = new ConfigStore(ws, env);
    const user = store.getLayer("user") as { capabilities?: string[] };
    expect(user.capabilities ?? null).toEqual(c.user ?? null);

    // W9: nothing but user.capabilities changed.
    expect(withoutUserCapabilities(c.expected!)).toEqual(withoutUserCapabilities(c.text));
    const before = (JSON.parse(c.text) as { project?: unknown }).project;
    expect(store.getLayer("project")).toEqual(before ?? {});

    // W13: added names come from the ceiling, and the saved list now holds them.
    for (const name of c.added ?? []) expect(c.ceiling).toContain(name);
    if (c.user) for (const name of c.added ?? []) expect(c.user).toContain(name);

    // With no project list the repaired file narrows nothing below the ceiling.
    const project = (JSON.parse(c.text) as { project?: { capabilities?: unknown } }).project;
    expect(c.projectListWins).toBe(project?.capabilities !== undefined);
    if (!c.projectListWins)
      expect(new Set(store.resolve().capabilities)).toEqual(new Set(c.ceiling));
  });

  it("refuses the files the daemon refuses, and names a list twice where JSON.parse takes the last", () => {
    for (const c of cases.filter((x) => x.error === "malformed")) {
      const ws = tempDir();
      writeFileSync(join(ws, "config.json"), (c.bom ? "﻿" : "") + c.text, "utf8");
      expect(() => new ConfigStore(ws, {}), c.name).toThrow(/is malformed/);
    }
    for (const c of cases.filter((x) => x.error === "duplicate-key")) {
      const ws = tempDir();
      writeFileSync(join(ws, "config.json"), c.text, "utf8");
      const user = new ConfigStore(ws, {}).getLayer("user") as { capabilities?: string[] };
      // The daemon reads the last `capabilities`; the app does not guess.
      expect(user.capabilities, c.name).toEqual(["read"]);
    }
  });
});

interface WriteCase {
  name: string;
  settings: {
    capabilities: string[] | null;
    desktopApps: string[] | null;
    desktopApp: string | null;
  };
  accepted: boolean;
  text?: string;
  error?: string;
  detail?: string;
}

describe("daemon-settings-write.json", () => {
  const cases = golden<{ cases: WriteCase[] }>("daemon-settings-write.json").cases;
  const accepted = cases.filter((c) => c.accepted);
  const refusalCodes = new Set(
    golden<{ cases: { accepted: boolean; error?: string }[] }>("daemon-settings.json")
      .cases.filter((c) => !c.accepted)
      .map((c) => c.error),
  );

  it.each(accepted.map((c) => [c.name, c] as const))(
    "%s becomes env the daemon accepts",
    (_n, c) => {
      const parsed = JSON.parse(c.text!) as Json;
      const expected: Json = { version: 1 };
      for (const [k, v] of Object.entries(c.settings)) if (v !== null) expected[k] = v;
      expect(parsed).toEqual(expected);
      expect(Object.keys(parsed)).toEqual(Object.keys(expected));

      const env: NodeJS.ProcessEnv = {};
      if (c.settings.capabilities) env.BROWX_CAPABILITIES = c.settings.capabilities.join(",");
      if (c.settings.desktopApps) env.BROWX_DESKTOP_APPS = c.settings.desktopApps.join(",");
      if (c.settings.desktopApp) env.BROWX_DESKTOP_APP = c.settings.desktopApp;
      const caps = resolveCapabilities(env);
      expect(caps.warnings).toEqual([]);
      if (c.settings.capabilities)
        expect([...caps.enabled].sort()).toEqual([...c.settings.capabilities].sort());
      const apps = desktopAppsFrom(env, "macos");
      expect(apps.length).toBe(c.settings.desktopApps?.length ?? 0);
      for (const app of apps) expect(isBrowxaiSelf(app)).toBe(false);
      if (apps.length > 0) expect(() => desktopTargetFrom(env, "macos", apps)).not.toThrow();
    },
  );

  it("refuses with the reader's own codes", () => {
    const refused = cases.filter((c) => !c.accepted);
    expect(refused.length).toBeGreaterThanOrEqual(10);
    for (const c of refused) expect(refusalCodes.has(c.error), c.name).toBe(true);
  });
});

describe("capability-warnings.json", () => {
  it("quotes the first sentence of each static warning for a capability the pane offers", () => {
    const tiers = golden<{ tiers: Record<string, string[]> }>("capabilities.json").tiers;
    const notOffered = new Set([...tiers.humanGate!, ...tiers.needsSetup!]);
    const expected: Record<string, string> = {};
    for (const { capability, message } of CAPABILITY_WARNINGS) {
      if (typeof message !== "string" || notOffered.has(capability)) continue;
      const cut = message.indexOf(" Remove ");
      expect(cut, capability).toBeGreaterThan(0);
      expected[capability] = message.slice(0, cut);
    }
    expect(
      golden<{ warnings: Record<string, string> }>("capability-warnings.json").warnings,
    ).toEqual(expected);
  });
});

describe("set_config and reset_config against a file another writer changed", () => {
  async function serverOn(ws: string) {
    const saved = ["BROWX_CAPABILITIES", "BROWX_WORKSPACE"].map((k) => [k, process.env[k]]);
    process.env.BROWX_CAPABILITIES = "read,navigation,action,human,native-desktop";
    process.env.BROWX_WORKSPACE = ws;
    return createServer({ headless: true }).finally(() => {
      for (const [k, v] of saved) {
        if (v === undefined) delete process.env[k!];
        else process.env[k!] = v;
      }
    });
  }
  const body = (r: unknown) =>
    JSON.parse((r as { content: { text: string }[] }).content[0]!.text) as Json;

  it("keeps the app's repair and unknown keys, and refuses a malformed file", async () => {
    const ws = tempDir();
    const cfg = join(ws, "config.json");
    writeFileSync(cfg, JSON.stringify({ user: { capabilities: ["read", "navigation"] } }));
    const server = await serverOn(ws);
    try {
      // The pane adds back what the saved list left out, after the server started.
      writeFileSync(
        cfg,
        JSON.stringify({
          user: { capabilities: ["read", "navigation", "action", "human", "native-desktop"] },
          paneNote: 1,
        }),
      );
      const set = body(
        await server.handlers.set_config!({ scope: "user", patch: { headless: true } }),
      );
      expect(set.ok).toBe(true);
      expect(JSON.parse(readFileSync(cfg, "utf8"))).toEqual({
        user: {
          capabilities: ["read", "navigation", "action", "human", "native-desktop"],
          headless: true,
        },
        paneNote: 1,
      });

      writeFileSync(cfg, "{ broken");
      const refused = body(
        await server.handlers.set_config!({ scope: "user", patch: { headless: false } }),
      );
      expect(refused).toMatchObject({ ok: false, error: "config-not-written" });
      expect(String(refused.path)).toMatch(/config\.json$/);
      expect(String(refused.reason)).toMatch(/malformed/);
      const reset = body(await server.handlers.reset_config!({ scope: "user" }));
      expect(reset).toMatchObject({ ok: false, error: "config-not-written" });
      expect(readFileSync(cfg, "utf8")).toBe("{ broken");
    } finally {
      await server.shutdown().catch(() => undefined);
    }
  });
});
