// What `click`, `choose_option` and `wait_for` report against a real headless
// Chromium: a disabled or covered target fails, a target that never settles is
// still clicked, a late option beats matching page text, and a hidden first
// match does not hide a visible one. Playwright's call log, which the click
// refusal reads, only exists here.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "../../src/server.js";

const KEYSTONE_TIMEOUT = 120_000;
const SESSION = "ks-action-outcomes";

const PAGE = `<!doctype html><title>action outcomes</title>
<style>
  @keyframes drift { from { margin-left: 0 } to { margin-left: 200px } }
  #moving { animation: drift 0.4s linear infinite alternate; }
  #wrap { position: relative; width: 200px; height: 40px; }
  #cover { position: absolute; inset: 0; background: #000; }
</style>
<button id="off" disabled onclick="out('off')">Off</button>
<div id="wrap"><button id="under" onclick="out('under')">Under</button><div id="cover"></div></div>
<button id="moving" onclick="out('moving')">Moving</button>
<p id="copy" onclick="out('copy')">Beta</p>
<button id="trigger" aria-expanded="false">Pick</button>
<span style="display:none">Saved</span><span>Saved</span>
<output id="log"></output>
<script>
  function out(t) { document.getElementById('log').textContent += t + ';'; }
  document.getElementById('trigger').onclick = () => setTimeout(() => {
    const li = document.createElement('div');
    li.setAttribute('role', 'option');
    li.textContent = 'Beta';
    li.onclick = () => out('option');
    document.body.append(li);
  }, 400);
</script>`;

type Handlers = Awaited<ReturnType<typeof createServer>>["handlers"];
interface Result {
  ok: boolean;
  error?: string;
  warnings?: string[];
}

let server: Awaited<ReturnType<typeof createServer>>;
let handlers: Handlers;
let workspace: string;
const savedEnv: Record<string, string | undefined> = {};

async function callText(name: string, args: Record<string, unknown>): Promise<string> {
  const res = await handlers[name]!({ session: SESSION, ...args });
  return (res.content[0] as { text: string }).text;
}
const call = async <T = Result>(name: string, args: Record<string, unknown>): Promise<T> =>
  JSON.parse(await callText(name, args)) as T;

beforeAll(async () => {
  for (const k of Object.keys(process.env)) {
    if (k.startsWith("BROWX_") && k !== "BROWX_CHANNEL") {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
  }
  workspace = mkdtempSync(join(tmpdir(), "browx-action-outcomes-"));
  process.env.BROWX_WORKSPACE = workspace;
  server = await createServer({ headless: true });
  handlers = server.handlers;
  await call("open_session", { mode: "incognito" });
  await call("navigate", { url: `data:text/html,${encodeURIComponent(PAGE)}` });
}, KEYSTONE_TIMEOUT);

afterAll(async () => {
  await server?.shutdown().catch(() => undefined);
  delete process.env.BROWX_WORKSPACE;
  for (const [k, v] of Object.entries(savedEnv)) if (v !== undefined) process.env[k] = v;
  if (workspace) rmSync(workspace, { recursive: true, force: true });
}, KEYSTONE_TIMEOUT);

const logged = async (entry: string): Promise<boolean> =>
  (await call("verify_text", { selector: "#log", text: entry })).ok;

describe("action outcomes keystone", () => {
  it(
    "click fails on a disabled or covered target",
    async () => {
      const off = await call("click", { selector: "#off", timeoutMs: 3000 });
      expect(off.ok).toBe(false);
      expect(off.error).toMatch(/element is disabled/);
      const under = await call("click", { selector: "#under", timeoutMs: 3000 });
      expect(under.ok).toBe(false);
      expect(under.error).toMatch(/covers the target/);
      expect(await logged("under")).toBe(false);
    },
    KEYSTONE_TIMEOUT,
  );

  it(
    "click still recovers on a target that never settles",
    async () => {
      const r = await call("click", { selector: "#moving", timeoutMs: 4000 });
      expect(r.ok).toBe(true);
      expect(r.warnings?.join(" ")).toMatch(/recovered via `force: true`/);
    },
    KEYSTONE_TIMEOUT,
  );

  it(
    "choose_option picks the late option over matching page text",
    async () => {
      expect((await call("choose_option", { selector: "#trigger", option: "Beta" })).ok).toBe(true);
      expect(await logged("option")).toBe(true);
      expect(await logged("copy")).toBe(false);
    },
    KEYSTONE_TIMEOUT,
  );

  it(
    "wait_for text succeeds on a visible match behind a hidden one",
    async () => {
      expect((await call("wait_for", { text: "Saved", timeoutMs: 3000 })).ok).toBe(true);
    },
    KEYSTONE_TIMEOUT,
  );
});
