// `headless`, `defaultDevice` and `defaultViewport` are read when a session
// opens, so a `set_config` after the server started reaches the next session.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import "./tool-metadata.js";
import type { EngineKind } from "../engine/index.js";
import { hasEngine, registerEngine, type SubstrateBundle } from "../engine/registry.js";
import "../engine/register-engines.js";
import type { SessionRegistry } from "../session/registry.js";
import type { BrowserSession, DeviceConfig } from "../session/types.js";
import { resolveCapabilities } from "../util/capabilities.js";
import { ConfigStore, type ConfigLayer } from "../util/config-store.js";
import { resolveWorkspace } from "../util/workspace.js";
import { buildSessionRegistry } from "./session-registry.js";

const ENGINE = "synthetic-launch-config" as EngineKind;
const launches: Array<{ headless?: boolean; device?: DeviceConfig }> = [];

if (!hasEngine(ENGINE)) {
  registerEngine({
    kind: ENGINE,
    capabilities: {
      engine: ENGINE,
      subInterfaces: new Set(["lifecycle", "navigation", "snapshot", "input"]),
      deep: false,
    },
    makeAdapter: async (opts): Promise<BrowserSession> => {
      launches.push({ headless: opts.headless, device: opts.device });
      return {
        mode: "managed",
        ownsBrowser: true,
        engine: ENGINE,
        close: async () => undefined,
      };
    },
    makeSubstrates: () =>
      ({
        snapshot: () => ({}),
        network: () => ({ attach: async () => undefined, setSecrets: () => undefined }),
        events: () => ({ engine: ENGINE, subscribe: () => () => undefined }),
      }) as unknown as SubstrateBundle,
    postWire: () => {},
  });
}

let ws: string;
let registry: SessionRegistry | undefined;
beforeEach(() => {
  launches.length = 0;
  ws = mkdtempSync(join(tmpdir(), "browx-launch-config-"));
});
afterEach(async () => {
  await registry?.closeAll();
  rmSync(ws, { recursive: true, force: true });
});

/** A server that started before `saved` was written. */
async function openAfterSave(
  saved: ConfigLayer,
  env: NodeJS.ProcessEnv = {},
  opts: { headless?: boolean } = {},
) {
  const workspace = resolveWorkspace({ BROWX_WORKSPACE: ws });
  const configStore = new ConfigStore(workspace.root, env);
  registry = buildSessionRegistry({
    opts,
    resolvedConfig: configStore.resolve(),
    configStore,
    caps: resolveCapabilities({}),
    workspace,
    serverEngine: ENGINE,
    serverDefaultMode: "incognito",
  });
  configStore.setLayer("user", saved);
  return registry.get("s");
}

describe("launch settings saved after the server started", () => {
  it("apply to the next session, and the session records them", async () => {
    const viewport = { width: 640, height: 480 };
    const entry = await openAfterSave({
      headless: true,
      defaultDevice: "Pixel 7",
      defaultViewport: viewport,
    });
    expect(launches[0]).toMatchObject({ headless: true, device: { viewport, isMobile: true } });
    expect(entry.launchHeadless).toBe(true);
    expect(entry.launchDevice).toEqual(launches[0]!.device);
  });

  it("BROWX_HEADLESS holds when no saved layer sets headless", async () => {
    await openAfterSave({}, { BROWX_HEADLESS: "1" });
    expect(launches[0]!.headless).toBe(true);
  });

  it("a saved layer outranks BROWX_HEADLESS", async () => {
    await openAfterSave({ headless: false }, { BROWX_HEADLESS: "1" });
    expect(launches[0]!.headless).toBe(false);
  });

  it("a headless start option outranks every layer", async () => {
    await openAfterSave({ headless: false }, {}, { headless: true });
    expect(launches[0]!.headless).toBe(true);
  });
});
