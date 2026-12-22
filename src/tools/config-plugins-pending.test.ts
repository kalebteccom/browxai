// `get_config` reports `pluginsPendingRestart` only when a restart would change
// which plugins the server tries to load.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import type { PluginRecord, PluginStatus } from "../plugin/types.js";
import { registerConfigApprovalTools } from "./config-approval-tools.js";
import type { ToolHost, ToolResponse } from "./host.js";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "browxai-pending-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const rec = (name: string, status: PluginStatus = "loaded"): PluginRecord =>
  ({ manifest: { name }, status }) as unknown as PluginRecord;

async function getConfig(opts: {
  records: PluginRecord[];
  config: string[];
  file: Record<string, { enabled?: boolean }>;
}): Promise<{ pluginsPendingRestart?: { active: string[]; persisted: string[] } }> {
  writeFileSync(join(root, "plugins.json"), JSON.stringify({ plugins: opts.file }));
  const tools = new Map<string, (args: unknown) => Promise<ToolResponse>>();
  registerConfigApprovalTools({
    z,
    register: (name: string, _def: unknown, handler: (args: unknown) => Promise<ToolResponse>) =>
      tools.set(name, handler),
    caps: { enabled: new Set(["read"]) },
    configStore: {
      readonly: true,
      resolve: () => ({ capabilities: ["read"], plugins: opts.config }),
    },
    approvals: {},
    gateCheck: () => null,
    workspace: { root },
    resolvedConfig: {},
    pluginRecords: opts.records,
  } as unknown as ToolHost);
  const res = await tools.get("get_config")!({});
  return JSON.parse((res.content[0] as { text: string }).text) as Awaited<
    ReturnType<typeof getConfig>
  >;
}

describe("get_config pluginsPendingRestart", () => {
  it.each([
    [
      "a plugin the file disables and the config names",
      { records: [], config: ["a"], file: { a: { enabled: false } } },
    ],
    ["a plugin only the file names", { records: [rec("a")], config: [], file: { a: {} } }],
    [
      "a plugin that failed to load",
      { records: [rec("a", "load-error")], config: ["a"], file: {} },
    ],
  ])("is absent for %s", async (_what, opts) => {
    expect((await getConfig(opts)).pluginsPendingRestart).toBeUndefined();
  });

  it("is set when a running plugin was disabled in the file since the start", async () => {
    const body = await getConfig({
      records: [rec("a"), rec("b")],
      config: ["a", "b"],
      file: { a: { enabled: false } },
    });
    expect(body.pluginsPendingRestart).toMatchObject({ active: ["a", "b"], persisted: ["b"] });
  });

  it("is set when the config names a plugin the server did not start with", async () => {
    const body = await getConfig({ records: [], config: ["c"], file: {} });
    expect(body.pluginsPendingRestart).toMatchObject({ active: [], persisted: ["c"] });
  });
});
