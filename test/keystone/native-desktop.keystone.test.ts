// `native-desktop` against real Chromium (RFC 0016 section 12.1). With the
// capability on, each `desktop_*` tool on a browser session refuses with
// `desktop-engine-required` and leaves the page alone, and with it off the same
// call is refused by the capability gate before any session is touched.
//
// The denials that need no browser (the five tools and `open_session` on each
// desktop kind, with the capability off and on) run in the default lane, in
// `test/architecture/native-desktop-denials.test.ts`. The success path needs a
// desktop helper, which this build does not ship; the manual keystones RFC 0016
// section 12.3 describes land with the helpers.

import { afterAll, beforeAll, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "../../src/server.js";
import { engineGate, gatedDescribe } from "./keystone-gate.js";

const KEYSTONE_TIMEOUT = 120_000;
const DEFAULT_SET = "read,navigation,action,human";

type Booted = Awaited<ReturnType<typeof createServer>>;

const TOOLS: ReadonlyArray<[string, Record<string, unknown>]> = [
  ["desktop_app_list", {}],
  ["desktop_app_launch", { id: "com.example.mail" }],
  ["desktop_app_quit", { id: "com.example.mail" }],
  ["desktop_window_list", {}],
  ["desktop_window_focus", {}],
];

const describeChromium = gatedDescribe(engineGate("chromium"));

let workspace: string;
const saved: Record<string, string | undefined> = {};

function call(server: Booted) {
  return async (name: string, args: Record<string, unknown>) =>
    JSON.parse(
      ((await server.handlers[name]!(args)).content[0] as { text: string }).text,
    ) as Record<string, unknown>;
}

async function boot(capabilities: string): Promise<Booted> {
  process.env.BROWX_CAPABILITIES = capabilities;
  return createServer({ headless: true });
}

beforeAll(() => {
  for (const k of ["BROWX_CAPABILITIES", "BROWX_WORKSPACE", "BROWX_DESKTOP_APPS"]) {
    saved[k] = process.env[k];
  }
  workspace = mkdtempSync(join(tmpdir(), "browxai-desktop-keystone-"));
  process.env.BROWX_WORKSPACE = workspace;
  delete process.env.BROWX_DESKTOP_APPS;
});

afterAll(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(workspace, { recursive: true, force: true });
});

describeChromium("native-desktop on a chromium session", () => {
  let server: Booted;

  beforeAll(async () => {
    server = await boot(`${DEFAULT_SET},native-desktop`);
    const opened = await call(server)("navigate", {
      url: "data:text/html,<p>desktop-keystone-marker</p>",
    });
    expect(opened.ok).toBe(true);
  }, KEYSTONE_TIMEOUT);

  afterAll(async () => {
    await server?.shutdown().catch(() => undefined);
  }, KEYSTONE_TIMEOUT);

  it.each(TOOLS)(
    "%s refuses with desktop-engine-required and leaves the page alone",
    async (tool, args) => {
      const c = call(server);
      const body = await c(tool, args);
      expect(body.ok).toBe(false);
      expect(String(body.error)).toMatch(/^desktop-engine-required: engine "chromium"/);
      const still = await c("text_search", {
        text: "desktop-keystone-marker",
        includeHidden: true,
      });
      expect(still.count).toBeGreaterThanOrEqual(1);
    },
    KEYSTONE_TIMEOUT,
  );
});

describeChromium("native-desktop off", () => {
  let server: Booted;

  beforeAll(async () => {
    server = await boot(DEFAULT_SET);
  }, KEYSTONE_TIMEOUT);

  afterAll(async () => {
    await server?.shutdown().catch(() => undefined);
  }, KEYSTONE_TIMEOUT);

  it.each(TOOLS)(
    "%s is refused by the capability gate and opens no session",
    async (tool, args) => {
      const c = call(server);
      const body = await c(tool, args);
      expect(body.ok).toBe(false);
      expect(body.requiredCapability).toBe("native-desktop");
      const listed = (await c("list_sessions", {})) as { sessions?: Array<{ id: string }> };
      expect((listed.sessions ?? []).map((x) => x.id)).not.toContain("default");
    },
    KEYSTONE_TIMEOUT,
  );
});
