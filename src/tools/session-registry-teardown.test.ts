// The order a session's teardown runs in. The egress guard has to hold the page
// for as long as the page can send a request: on a browser browxai launched,
// until the browser has closed. An attached tab outlives the session, so there
// the guard comes off right before the detach. A synthetic engine records each
// step, so no browser starts.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import "./tool-metadata.js";
import type { EngineKind } from "../engine/index.js";
import { hasEngine, registerEngine, type SubstrateBundle } from "../engine/registry.js";
import "../engine/register-engines.js";
import type { SessionMode, SessionRegistry } from "../session/registry.js";
import type { BrowserSession } from "../session/types.js";
import { resolveCapabilities } from "../util/capabilities.js";
import { ConfigStore } from "../util/config-store.js";
import { resolveWorkspace } from "../util/workspace.js";
import { buildSessionRegistry } from "./session-registry.js";

const ENGINE = "synthetic-teardown-browser" as EngineKind;
let steps: string[] = [];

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

if (!hasEngine(ENGINE)) {
  registerEngine({
    kind: ENGINE,
    capabilities: {
      engine: ENGINE,
      subInterfaces: new Set(["lifecycle", "navigation", "snapshot", "input"]),
      deep: false,
    },
    makeAdapter: async (opts): Promise<BrowserSession> => ({
      mode: opts.launchMode === "byob" ? "byob" : "managed",
      ownsBrowser: opts.launchMode !== "byob",
      engine: ENGINE,
      ...(opts.profileDir ? { profileDir: opts.profileDir } : {}),
      close: async () => {
        steps.push("close");
      },
    }),
    makeSubstrates: () => stubSubstrates(),
    postWire: () => {},
  });
}

let ws: string;
let registry: SessionRegistry;

beforeEach(() => {
  steps = [];
  ws = mkdtempSync(join(tmpdir(), "browx-teardown-"));
  const workspace = resolveWorkspace({ BROWX_WORKSPACE: ws });
  const configStore = new ConfigStore(workspace.root);
  registry = buildSessionRegistry({
    opts: { headless: true, attachCdp: "http://127.0.0.1:9222" },
    resolvedConfig: configStore.resolve(),
    configStore,
    caps: resolveCapabilities({ BROWX_CAPABILITIES: "read,navigation,action,human,byob-attach" }),
    workspace,
    serverEngine: ENGINE,
    serverDefaultMode: "persistent",
  });
});

afterEach(async () => {
  await registry.closeAll();
  rmSync(ws, { recursive: true, force: true });
});

async function teardownSteps(mode: SessionMode): Promise<string[]> {
  const entry = await registry.get("s", { mode });
  const abortReplay = entry.replay.abort.bind(entry.replay);
  entry.replay.abort = async () => {
    steps.push("replay");
    await abortReplay();
  };
  entry.egressGuard = {
    dispose: async () => {
      steps.push("guard");
    },
  };
  await registry.close("s");
  expect(entry.egressGuard).toBeUndefined();
  return steps;
}

describe("teardown and the egress guard", () => {
  it.each(["persistent", "incognito"] as const)(
    "%s: the guard stays on until the browser has closed",
    async (mode) => {
      expect(await teardownSteps(mode)).toEqual(["replay", "close", "guard"]);
    },
  );

  it("attached: the guard comes off right before the detach, once", async () => {
    expect(await teardownSteps("attached")).toEqual(["replay", "guard", "close"]);
  });
});
