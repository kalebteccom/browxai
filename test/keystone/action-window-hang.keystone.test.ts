// A page that starts a busy loop after a click must not hold the tool call.
//
// The loop starts after the click was dispatched and before the accessibility
// tree is read back, so the read has no answer coming. Only a real renderer
// proves the CDP call hangs and the window still returns.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "../../src/server.js";

const KEYSTONE_TIMEOUT = 120_000;
const SESSION = "ks-window-hang";
const PAGE =
  "data:text/html," +
  encodeURIComponent(
    '<button onclick="setTimeout(() => { for (;;) {} }, 300)">Spin</button><p>still here</p>',
  );

let server: Awaited<ReturnType<typeof createServer>>;
let workspace: string;
const savedEnv: Record<string, string | undefined> = {};

async function call<T>(name: string, args: Record<string, unknown>): Promise<T> {
  const res = await server.handlers[name]!({ session: SESSION, ...args });
  return JSON.parse((res.content[0] as { text: string }).text) as T;
}

beforeAll(async () => {
  for (const k of Object.keys(process.env)) {
    if (k.startsWith("BROWX_") && k !== "BROWX_CHANNEL") {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
  }
  workspace = mkdtempSync(join(tmpdir(), "browx-window-hang-ks-"));
  process.env.BROWX_WORKSPACE = workspace;
  server = await createServer({ headless: true });
  await call("open_session", { mode: "incognito" });
}, KEYSTONE_TIMEOUT);

afterAll(async () => {
  await server?.shutdown().catch(() => undefined);
  delete process.env.BROWX_WORKSPACE;
  for (const [k, v] of Object.entries(savedEnv)) if (v !== undefined) process.env[k] = v;
  if (workspace) rmSync(workspace, { recursive: true, force: true });
}, KEYSTONE_TIMEOUT);

describe("action window on a page that spins", () => {
  it(
    "returns the click with a post-state warning",
    async () => {
      expect((await call<{ ok: boolean }>("navigate", { url: PAGE })).ok).toBe(true);
      const started = Date.now();
      const r = await call<{ warnings: string[]; structure: unknown }>("click", {
        selector: "button",
      });
      expect(Date.now() - started).toBeLessThan(45_000);
      expect(r.warnings.join("\n")).toMatch(/post-state unavailable/);
      expect(r.structure).toEqual({ appeared: [], removed: [], newTabs: [] });
    },
    KEYSTONE_TIMEOUT,
  );
});
