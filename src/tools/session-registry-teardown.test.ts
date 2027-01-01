// The order a session's teardown runs in. The egress guard has to hold the page
// for as long as the page can send a request: on a browser browxai launched,
// until the browser has closed. An attached tab outlives the session, so there
// the guard comes off right before the detach. A running HAR recording is
// stopped and scrubbed before either, because a context that closes under a
// recorder writes the raw file late. A synthetic engine records each step, so no
// browser starts.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserContext } from "playwright-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import "./tool-metadata.js";
import type { EngineKind } from "../engine/index.js";
import { hasEngine, registerEngine, type SubstrateBundle } from "../engine/registry.js";
import "../engine/register-engines.js";
import { startHar } from "../page/har.js";
import type { SessionEntry, SessionMode, SessionRegistry } from "../session/registry.js";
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
    events: () => ({ engine: ENGINE, subscribe: () => () => undefined }),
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

/** Start a HAR recording on `entry` over a context that writes the raw file when
 *  it stops, as Playwright does. */
async function recordHar(entry: SessionEntry): Promise<void> {
  let target = "";
  const context = {
    tracing: {
      startHar: async (path: string) => {
        target = path;
      },
      stopHar: async () => {
        steps.push("stop-har");
        const headers = [{ name: "Cookie", value: "sid=abc123" }];
        writeFileSync(target, JSON.stringify({ log: { entries: [{ request: { headers } }] } }));
      },
    },
    on: () => undefined,
    off: () => undefined,
  } as unknown as BrowserContext;
  const scrub = entry.har.finalize!;
  entry.har.finalize = (path) => {
    const outcome = scrub(path);
    // Read back here, so the step says the file was clean before the close.
    const clean = !readFileSync(path, "utf8").includes("abc123");
    steps.push(clean ? "scrub-har" : "har-left-raw");
    return outcome;
  };
  await startHar(context, entry.har, ws, "s");
}

async function teardownSteps(
  mode: SessionMode,
  prepare?: (entry: SessionEntry) => Promise<void>,
): Promise<string[]> {
  const entry = await registry.get("s", { mode });
  await prepare?.(entry);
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

describe("teardown with a HAR recording running", () => {
  it.each(["persistent", "incognito"] as const)(
    "%s: the HAR is stopped and scrubbed, the browser closes, then the guard comes off",
    async (mode) => {
      expect(await teardownSteps(mode, recordHar)).toEqual([
        "replay",
        "stop-har",
        "scrub-har",
        "close",
        "guard",
      ]);
    },
  );

  it("attached: the HAR is stopped and scrubbed, the guard comes off, then the detach", async () => {
    expect(await teardownSteps("attached", recordHar)).toEqual([
      "replay",
      "stop-har",
      "scrub-har",
      "guard",
      "close",
    ]);
  });
});

describe("teardown fault isolation", () => {
  it("still scrubs HAR, closes browser, and disposes guard when cdp() throws and prepareVideoSave fails", async () => {
    const entry = await registry.get("s", { mode: "persistent" });
    await recordHar(entry);
    entry.session.cdp = () => {
      throw new Error("cdp gone");
    };
    entry.video.active = true;
    entry.egressGuard = {
      dispose: async () => {
        steps.push("guard");
      },
    };
    const origReplay = entry.replay.abort.bind(entry.replay);
    entry.replay.abort = async () => {
      steps.push("replay");
      await origReplay();
    };
    await registry.close("s");
    expect(entry.egressGuard).toBeUndefined();
    expect(steps).toEqual(["replay", "stop-har", "scrub-har", "close", "guard"]);
  });
});
