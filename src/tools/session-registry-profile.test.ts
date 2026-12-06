// Which engines open a browser profile, and what that means for the profile
// guards. A desktop-app or native device session opens none, so it neither
// collides with a browser session on the workspace default profile nor holds
// one for a later browser session to collide with. Two browser sessions on one
// profile still refuse with `profile-in-use`, and two desktop sessions on one
// app refuse by the desktop lease rule.
//
// The browser side is a synthetic engine that records the profile directory it
// was given, as the Playwright engines do, so no browser starts. The desktop
// side is the real `linux-app` engine over the in-memory fake helper.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "./tool-metadata.js";
import { ENGINE_KINDS, type EngineKind } from "../engine/index.js";
import {
  engineUsesBrowserProfile,
  hasEngine,
  registerEngine,
  type SubstrateBundle,
} from "../engine/registry.js";
import "../engine/register-engines.js";
import type { DesktopEngineKind } from "../engine/desktop-types.js";
import type { DesktopLaunchDeps } from "../engine/adapters/desktop/desktop-launch.js";
import { DesktopHelperClient } from "../engine/adapters/desktop/desktop-client.js";
import { fakeHelper } from "../engine/adapters/desktop/__fixtures__/fake-helper.js";
import type { SessionRegistry } from "../session/registry.js";
import type { BrowserSession } from "../session/types.js";
import { resolveCapabilities } from "../util/capabilities.js";
import { ConfigStore } from "../util/config-store.js";
import { resolveWorkspace } from "../util/workspace.js";
import { buildSessionRegistry } from "./session-registry.js";

vi.mock("../engine/adapters/desktop/desktop-connect.js", () => ({
  connectorFor: (_kind: DesktopEngineKind) => async () =>
    new DesktopHelperClient(fakeHelper().transport),
}));

vi.mock("../engine/adapters/desktop/desktop-launch.js", async (importOriginal) => {
  const real =
    await importOriginal<typeof import("../engine/adapters/desktop/desktop-launch.js")>();
  return {
    ...real,
    launchDesktopSession: (
      kind: DesktopEngineKind,
      opts: Parameters<typeof real.launchDesktopSession>[1],
      deps: DesktopLaunchDeps = {},
    ) => real.launchDesktopSession(kind, opts, { ...deps, hostPlatform: "linux" }),
  };
});

/** Every engine kind, and whether a persistent session on it opens a browser
 *  profile directory. */
const USES_BROWSER_PROFILE: Readonly<Record<EngineKind, boolean>> = {
  chromium: true,
  firefox: true,
  webkit: true,
  android: true,
  safari: true,
  electron: true,
  "ios-app": false,
  "android-app": false,
  "macos-app": false,
  "windows-app": false,
  "linux-app": false,
};

describe("the engine fact: which engines open a browser profile", () => {
  it("covers every engine kind", () => {
    expect(Object.keys(USES_BROWSER_PROFILE).sort()).toEqual([...ENGINE_KINDS].sort());
  });

  it.each(Object.entries(USES_BROWSER_PROFILE))("%s: %s", (kind, expected) => {
    expect(engineUsesBrowserProfile(kind as EngineKind)).toBe(expected);
  });
});

const BROWSER = "synthetic-profile-browser" as EngineKind;

function stubSubstrates(): SubstrateBundle {
  return {
    actions: () => ({}) as never,
    capture: () => ({}) as never,
    storage: () => ({}) as never,
    script: () => ({}) as never,
    emulation: () => ({}) as never,
    snapshot: () => ({}) as never,
    network: () =>
      ({
        http: {} as never,
        ws: {} as never,
        attach: async () => undefined,
        setSecrets: () => undefined,
      }) as never,
    target: () => ({}) as never,
    element: () => ({}) as never,
  };
}

if (!hasEngine(BROWSER)) {
  registerEngine({
    kind: BROWSER,
    capabilities: {
      engine: BROWSER,
      subInterfaces: new Set(["lifecycle", "navigation", "snapshot", "input"]),
      deep: false,
    },
    // Records the directory it launched on, as a Playwright managed launch does.
    makeAdapter: async (opts): Promise<BrowserSession> => ({
      mode: "managed",
      ownsBrowser: true,
      engine: BROWSER,
      ...(opts.profileDir ? { profileDir: opts.profileDir } : {}),
      close: async () => undefined,
    }),
    makeSubstrates: () => stubSubstrates(),
    postWire: () => {},
  });
}

let ws: string;
let registry: SessionRegistry;
const savedEnv: Record<string, string | undefined> = {};

function build(opts: { caps?: string; attachCdp?: string } = {}): SessionRegistry {
  const workspace = resolveWorkspace({ BROWX_WORKSPACE: ws });
  const configStore = new ConfigStore(workspace.root);
  return buildSessionRegistry({
    opts: { headless: true, ...(opts.attachCdp ? { attachCdp: opts.attachCdp } : {}) },
    resolvedConfig: configStore.resolve(),
    configStore,
    caps: resolveCapabilities({
      BROWX_CAPABILITIES: opts.caps ?? "read,navigation,action,human,native-desktop",
    }),
    workspace,
    serverEngine: BROWSER,
    serverDefaultMode: "persistent",
  });
}

beforeEach(() => {
  ws = mkdtempSync(join(tmpdir(), "browx-profile-engines-"));
  for (const k of ["BROWX_DESKTOP_APPS", "BROWX_DESKTOP_APP", "BROWX_DEFAULT_PROFILE"]) {
    savedEnv[k] = process.env[k];
  }
  delete process.env.BROWX_DEFAULT_PROFILE;
  process.env.BROWX_DESKTOP_APPS = "exe:/usr/bin/fixture-app";
  delete process.env.BROWX_DESKTOP_APP;
  registry = build();
});

afterEach(async () => {
  await registry.closeAll();
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(ws, { recursive: true, force: true });
});

describe("a desktop session and a browser session on the default profile", () => {
  it("coexist when the desktop session opens first", async () => {
    const desk = await registry.get("desk", { engine: "linux-app" });
    expect(desk.session.profileDir).toBeUndefined();
    const web = await registry.get("web", { engine: BROWSER });
    expect(web.session.profileDir).toBeTruthy();
  });

  it("coexist when the browser session opens first", async () => {
    const web = await registry.get("web", { engine: BROWSER });
    expect(web.session.profileDir).toBeTruthy();
    const desk = await registry.get("desk", { engine: "linux-app" });
    expect(desk.session.profileDir).toBeUndefined();
    expect(desk.launchProfile).toBeUndefined();
  });

  it("a desktop session ignores a profile name and records none", async () => {
    const desk = await registry.get("desk", { engine: "linux-app", profile: "work" });
    expect(desk.session.profileDir).toBeUndefined();
    expect(desk.launchProfile).toBeUndefined();
    // The browser session that asks for that profile is not refused for it.
    await expect(registry.get("web", { engine: BROWSER, profile: "work" })).resolves.toBeTruthy();
  });
});

describe("the refusals that stay", () => {
  it("two desktop sessions on one app refuse by the lease rule", async () => {
    await registry.get("desk-1", { engine: "linux-app" });
    await expect(registry.get("desk-2", { engine: "linux-app" })).rejects.toThrow(
      /^desktop-app-leased: .*already driven by session "desk-1"/,
    );
  });

  it("two browser sessions on the default profile refuse with profile-in-use", async () => {
    await registry.get("web-1", { engine: BROWSER });
    await expect(registry.get("web-2", { engine: BROWSER })).rejects.toThrow(
      /^profile-in-use: session "web-2" cannot launch on the workspace default profile/,
    );
  });

  it("incognito on a desktop engine keeps its named refusal", async () => {
    await expect(
      registry.get("desk-i", { engine: "linux-app", mode: "incognito" }),
    ).rejects.toThrow(/^linux-app-incognito-not-supported: /);
  });

  it("attached on a desktop engine keeps its named refusal", async () => {
    const attaching = build({
      caps: "read,navigation,action,human,native-desktop,byob-attach",
      attachCdp: "http://127.0.0.1:9222",
    });
    try {
      await expect(
        attaching.get("desk-a", { engine: "linux-app", mode: "attached" }),
      ).rejects.toThrow(/^linux-app-attach-not-supported: /);
    } finally {
      await attaching.closeAll();
    }
  });
});
