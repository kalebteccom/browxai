// Verify `host-build` exposes `SubstrateDeps.secretsFor` only when the
// `secrets` capability is active on the server.

import { describe, expect, it } from "vitest";
import { registerEngine, type SubstrateDeps } from "../engine/registry.js";
import type { EngineKind } from "../engine/types.js";
import type { SessionEntry } from "../session/registry.js";
import type { Capability } from "../util/capabilities.js";
import { SecretRegistry } from "../util/secrets.js";
import { buildHost, type HostDeps } from "./host-build.js";

const PROBE_ENGINE = "probe-secrets-for" as EngineKind;
let capturedDeps: SubstrateDeps | undefined;

registerEngine({
  kind: PROBE_ENGINE,
  capabilities: {
    engine: PROBE_ENGINE,
    subInterfaces: new Set(["lifecycle", "navigation", "snapshot", "input"]),
    deep: false,
  },
  makeAdapter: async () => {
    throw new Error("not used");
  },
  makeSubstrates: (deps) => {
    capturedDeps = deps;
    return {
      actions: () => ({}) as never,
      capture: () => ({}) as never,
      storage: () => ({}) as never,
      script: () => ({}) as never,
      emulation: () => ({}) as never,
      snapshot: () => ({}) as never,
      network: () => ({}) as never,
      target: () => ({}) as never,
      element: () => ({}) as never,
      events: () => ({ engine: PROBE_ENGINE, subscribe: () => () => undefined }),
    };
  },
  postWire: () => {},
});

function buildWithCaps(enabled: Capability[]) {
  capturedDeps = undefined;
  const host = buildHost({
    server: { registerTool: () => undefined },
    toolHandlers: {},
    registry: { list: () => [], peek: () => undefined },
    config: { testAttributes: [] },
    caps: { enabled: new Set(enabled) },
    confirmHooks: new Set(),
    originPolicy: { allowed: [], blocked: [] },
    diagnostics: { enabled: false },
    pluginRecords: () => [],
    startOptions: { headless: true },
    workspace: { root: "/tmp" },
  } as unknown as HostDeps);
  const secrets = new SecretRegistry();
  const entry = {
    id: "s1",
    mode: "persistent",
    session: { engine: PROBE_ENGINE },
    secrets,
  } as unknown as SessionEntry;
  host.actionsFor(entry);
  return { deps: capturedDeps!, entry, secrets };
}

describe("host-build SubstrateDeps.secretsFor", () => {
  it("returns the session SecretRegistry when the secrets capability is enabled", () => {
    const { deps, entry, secrets } = buildWithCaps(["read", "action", "secrets"]);
    expect(deps.secretsFor).toBeTypeOf("function");
    expect(deps.secretsFor!(entry)).toBe(secrets);
  });

  it("returns undefined when the secrets capability is off", () => {
    const { deps, entry } = buildWithCaps(["read", "action"]);
    expect(deps.secretsFor).toBeTypeOf("function");
    expect(deps.secretsFor!(entry)).toBeUndefined();
  });
});
