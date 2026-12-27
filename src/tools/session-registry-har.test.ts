// An `open_session({har})` whose wiring fails after the recording started. The
// browser is closed, and Playwright writes the raw HAR of any recorder still
// registered at that point, so the recording is stopped and scrubbed first.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import "./tool-metadata.js";
import type { EngineKind } from "../engine/index.js";
import { hasEngine, registerEngine, type SubstrateBundle } from "../engine/registry.js";
import type { BrowserSession } from "../session/types.js";
import { resolveCapabilities } from "../util/capabilities.js";
import { ConfigStore } from "../util/config-store.js";
import { resolveWorkspace } from "../util/workspace.js";
import { buildOpenSessionResultFields } from "./session-lifecycle-format.js";
import { buildSessionRegistry } from "./session-registry.js";

const ENGINE = "synthetic-har-browser" as EngineKind;
const RAW = JSON.stringify({
  log: {
    entries: [
      { request: { url: "https://a.test/", headers: [{ name: "Cookie", value: "sid=abc123" }] } },
    ],
  },
});

const calls: string[] = [];

/** A context whose recorder writes the raw file on stop, or on close when it
 *  is still registered, as Playwright's does. */
function fakeSession(): BrowserSession {
  let recording: string | null = null;
  const write = () => {
    if (recording) writeFileSync(recording, RAW);
    recording = null;
  };
  const context = {
    tracing: {
      startHar: async (path: string) => {
        recording = path;
      },
      stopHar: async () => {
        calls.push("stopHar");
        write();
      },
    },
    on: () => undefined,
    off: () => undefined,
  };
  return {
    mode: "managed",
    ownsBrowser: true,
    engine: ENGINE,
    playwright: () => ({ page: { context: () => context }, context }),
    close: async () => {
      calls.push("close");
      write();
    },
  } as unknown as BrowserSession;
}

function stubSubstrates(): SubstrateBundle {
  const stub = () => ({}) as never;
  return {
    actions: stub,
    capture: stub,
    storage: stub,
    script: stub,
    emulation: stub,
    snapshot: stub,
    network: () =>
      ({
        http: {},
        ws: {},
        attach: async () => undefined,
        setSecrets: () => undefined,
      }) as never,
    target: stub,
    element: stub,
    events: () => ({ engine: ENGINE, subscribe: () => () => undefined }),
  };
}

if (!hasEngine(ENGINE)) {
  registerEngine({
    kind: ENGINE,
    capabilities: {
      engine: ENGINE,
      subInterfaces: new Set(["lifecycle", "navigation", "snapshot", "input", "page"]),
      deep: false,
    },
    makeAdapter: async () => fakeSession(),
    makeSubstrates: () => stubSubstrates(),
    postWire: () => {
      throw new Error("wiring failed");
    },
  });
}

let ws: string;
beforeEach(() => {
  calls.length = 0;
  ws = mkdtempSync(join(tmpdir(), "browx-registry-har-"));
});
afterEach(() => {
  rmSync(ws, { recursive: true, force: true });
});

describe("open_session({har}) whose wiring fails", () => {
  it("stops and scrubs the recording before the browser closes", async () => {
    const workspace = resolveWorkspace({ BROWX_WORKSPACE: ws });
    const configStore = new ConfigStore(workspace.root);
    const registry = buildSessionRegistry({
      opts: { headless: true },
      resolvedConfig: configStore.resolve(),
      configStore,
      caps: resolveCapabilities({ BROWX_CAPABILITIES: "read,navigation,action,human,file-io" }),
      workspace,
      serverEngine: ENGINE,
      serverDefaultMode: "persistent",
    });
    await expect(registry.get("s", { har: { path: "run.har" } })).rejects.toThrow("wiring failed");
    expect(calls).toEqual(["stopHar", "close"]);
    const text = readFileSync(join(workspace.root, "run.har"), "utf8");
    expect(text).toContain("https://a.test/");
    expect(text).not.toContain("abc123");
  });
});

const ATTACH_ENGINE = "synthetic-har-attach" as EngineKind;

if (!hasEngine(ATTACH_ENGINE)) {
  const context = {
    routeFromHAR: async () => void calls.push("routeFromHAR"),
    route: async () => void calls.push("route"),
  };
  registerEngine({
    kind: ATTACH_ENGINE,
    capabilities: {
      engine: ATTACH_ENGINE,
      subInterfaces: new Set(["lifecycle", "navigation", "snapshot", "input", "page"]),
      deep: false,
    },
    makeAdapter: async () =>
      ({
        ...fakeSession(),
        engine: ATTACH_ENGINE,
        playwright: () => ({ page: { context: () => context }, context }),
      }) as unknown as BrowserSession,
    makeSubstrates: () => stubSubstrates(),
    postWire: async () => undefined,
  });
}

describe("open_session({hars}) on an attached session", () => {
  async function open(mode: "attached" | "incognito") {
    const workspace = resolveWorkspace({ BROWX_WORKSPACE: ws });
    const configStore = new ConfigStore(workspace.root);
    const registry = buildSessionRegistry({
      opts: { headless: true, attachCdp: "http://127.0.0.1:9222" },
      resolvedConfig: configStore.resolve(),
      configStore,
      caps: resolveCapabilities({
        BROWX_CAPABILITIES: "read,navigation,action,human,byob-attach",
      }),
      workspace,
      serverEngine: ATTACH_ENGINE,
      serverDefaultMode: "persistent",
    });
    const hars = [join(workspace.root, "a.har")];
    writeFileSync(hars[0]!, RAW);
    const entry = await registry.get("s", { mode, hars: ["a.har"] });
    return buildOpenSessionResultFields(entry, hars, "data");
  }

  it("installs no replay route and says so in the result", async () => {
    const fields = await open("attached");
    expect(calls).toEqual([]);
    expect(fields).not.toHaveProperty("harsReplay");
    expect(fields.warnings).toEqual([expect.stringContaining("ignoring `hars`")]);
  });

  it("still replays on a session browxai created", async () => {
    const fields = await open("incognito");
    expect(calls).toEqual(["routeFromHAR", "route"]);
    expect(fields.harsReplay).toBe(1);
    expect(fields).not.toHaveProperty("warnings");
  });
});
