// The origin policy, confirm hooks and test attributes are built once at start.
// A saved change to one is reported as pending, not as in force.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { ConfigStore } from "../util/config-store.js";
import { registerConfigApprovalTools } from "./config-approval-tools.js";
import type { ToolHost, ToolResponse } from "./host.js";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "browxai-start-pending-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

type Body = Record<string, unknown>;

function server() {
  const configStore = new ConfigStore(root, {});
  const tools = new Map<string, (args: unknown) => Promise<ToolResponse>>();
  registerConfigApprovalTools({
    z,
    register: (name: string, _def: unknown, handler: (args: unknown) => Promise<ToolResponse>) =>
      tools.set(name, handler),
    caps: { enabled: new Set(configStore.resolve().capabilities) },
    configStore,
    approvals: {},
    gateCheck: () => null,
    workspace: { root },
    resolvedConfig: configStore.resolve(),
    pluginRecords: [],
  } as unknown as ToolHost);
  return async (name: string, args: unknown = {}): Promise<Body> => {
    const res = await tools.get(name)!(args);
    return JSON.parse((res.content[0] as { text: string }).text) as Body;
  };
}

describe("keys the server reads once at start", () => {
  it.each([
    ["blockedOrigins", ["https://blocked.test"]],
    ["allowedOrigins", ["https://allowed.test"]],
    ["confirmRequired", ["navigate_off_allowlist", "byob_action", "file_download"]],
    ["testAttributes", ["data-qa"]],
  ])("reports a saved %s as pending a restart", async (key, value) => {
    const call = server();
    const before = (await call("get_config")).config as Body;
    const expected = { active: before[key], persisted: expect.arrayContaining(value) };

    const set = await call("set_config", { scope: "user", patch: { [key]: value } });
    expect(set[`${key}PendingRestart`]).toMatchObject(expected);

    const got = await call("get_config");
    expect((got.config as Body)[key]).toEqual(before[key]);
    expect(got[`${key}PendingRestart`]).toMatchObject(expected);

    const reset = await call("reset_config", { scope: "user" });
    expect(reset).not.toHaveProperty(`${key}PendingRestart`);
  });
});
