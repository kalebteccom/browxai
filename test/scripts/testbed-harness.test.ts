// The capability testbed runs on demand, outside this suite. These cases cover the
// parts of its harness that need no browser.

import { expect, it } from "vitest";
import {
  buildContext,
  callFailure,
  runExercise,
} from "../../packages/capability-testbed/src/harness/driver.js";
import {
  MANIFEST,
  NATIVE_TOOLS,
  uncoveredTools,
} from "../../packages/capability-testbed/src/harness/manifest.js";
import {
  cleanChildEnv,
  stripBrowxEnv,
} from "../../packages/capability-testbed/src/harness/mcp-client.js";
import { EXERCISES } from "../../packages/capability-testbed/src/harness/exercises/index.js";
import type {
  BrowxaiResult,
  Client,
  ManifestRow,
} from "../../packages/capability-testbed/src/harness/types.js";
import { registeredToolNames } from "../architecture/_surface.js";

const ROW: ManifestRow = { tool: "navigate", capability: "navigation", intent: "test row" };

function recordingClient(calls: string[]): Client {
  const callTool = async (name: string): Promise<BrowxaiResult> => {
    calls.push(name);
    return { content: [], data: { ok: true } };
  };
  return {
    callTool,
    open_session: () => callTool("open_session"),
    close_session: () => callTool("close_session"),
    close_sessions: () => callTool("close_sessions"),
    list_sessions: () => callTool("list_sessions"),
    close: async () => undefined,
  };
}

it("the harness child gets the browser channel and the chosen engine, and no other setting", () => {
  const parent: NodeJS.ProcessEnv = {
    PATH: "/bin",
    BROWX_CHANNEL: "chromium",
    BROWX_ENGINE: "webkit",
    BROWX_ALLOWED_ORIGINS: "https://example.test",
  };
  stripBrowxEnv(parent);
  expect(parent).toEqual({ PATH: "/bin", BROWX_CHANNEL: "chromium" });
  const child = cleanChildEnv(
    { workspace: "/ws", capabilities: ["read"], headless: true, engine: "firefox" },
    parent,
  );
  expect(child).toMatchObject({ BROWX_CHANNEL: "chromium", BROWX_ENGINE: "firefox" });
  expect(child).not.toHaveProperty("BROWX_ALLOWED_ORIGINS");
});

it("a timed-out exercise sends nothing more except its cleanup", async () => {
  const calls: string[] = [];
  const ctx = await buildContext(recordingClient(calls), "s", "http://localhost:1", "/ws");
  const report = await runExercise(ROW, ctx, 10, async () => {
    try {
      await new Promise((resolve) => setTimeout(resolve, 60));
      await ctx.call("click", { selector: "#late" });
      return { outcome: "pass" };
    } finally {
      await ctx.client.close_session({ session: "helper" });
    }
  });
  expect(report).toMatchObject({ outcome: "error", detail: "exercise timed out after 10ms" });
  expect(calls).toEqual(["close_session"]);
});

it("a tool answer counts as a failure unless it says ok", () => {
  const text = (body: unknown): BrowxaiResult => ({
    content: [{ type: "text", text: JSON.stringify(body) }],
  });
  expect(callFailure(text({ ok: true, session: "s" }))).toBeUndefined();
  expect(callFailure({ content: [], data: { ok: true } })).toBeUndefined();
  expect(callFailure(text({ ok: false, error: "no browser" }))).toBe("no browser");
  expect(callFailure({ ...text({ ok: true }), isError: true })).toBeDefined();
  expect(callFailure({ content: [{ type: "text", text: "not json" }] })).toBeDefined();
});

it("every registered tool has a manifest row with an exercise, or is a native tool", async () => {
  const live = await registeredToolNames();
  expect(uncoveredTools(live)).toEqual([]);
  const rows = MANIFEST.map((row) => row.tool);
  expect([...rows, ...NATIVE_TOOLS].filter((tool) => !live.includes(tool))).toEqual([]);
  expect(rows.filter((tool) => EXERCISES[tool] === undefined)).toEqual([]);
  expect(uncoveredTools([...live, "brand_new_tool"])).toEqual(["brand_new_tool"]);
});
