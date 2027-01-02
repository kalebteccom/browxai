// Attached-target pool keystone (RFC 0005) — the regression gate for the
// silent-wrong-write defect. A real Chrome is spawned with an open CDP port and
// two attached sessions are opened against it; before the pool both resolved
// `contexts()[0].pages()[0]`, so one agent's fill landed on the other's form with
// no error. Mocks cannot prove this: the target identity only exists over CDP.

import { it, expect, beforeAll, afterAll } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer as createSocket } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { createServer } from "../../src/server.js";
import { attachByobDesktop } from "../../src/session/byob-attach.js";
import { requirePlaywrightPage } from "../../src/engine/index.js";
import { startFixture, waitFor, type Fixture } from "./fixture.js";
import { engineGate, gatedDescribe } from "./keystone-gate.js";

const KEYSTONE_TIMEOUT = 120_000;
const TASK_INPUT = '[data-testid="task-input"]';

const chromeGate = engineGate("chromium");
const chromePath = chromeGate.path;
const describePool = gatedDescribe(chromeGate);

let fixture: Fixture;
let chrome: ChildProcess;
let endpoint: string;
let workspace: string;
let profileDir: string;
const savedEnv: Record<string, string | undefined> = {};

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createSocket();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
}

async function waitForCdp(url: string, proc: ChildProcess, stderr: () => string): Promise<void> {
  let exitedError: Error | undefined;
  try {
    await waitFor(
      async () => {
        try {
          const res = await fetch(`${url}/json/version`);
          if (res.ok) return true;
        } catch {
          /* not up yet */
        }
        // A Chrome that died is the common failure and it never recovers, so report
        // its exit code and stderr instead of burning the full deadline on a
        // timeout that says nothing about why.
        if (proc.exitCode !== null) {
          exitedError = new Error(
            `Chrome exited with code ${proc.exitCode} before opening ${url}: ${stderr().trim() || "(no stderr)"}`,
          );
          throw exitedError;
        }
        return false;
      },
      { timeoutMs: 30_000, intervalMs: 50, what: `CDP endpoint ${url}` },
    );
  } catch {
    if (exitedError) throw exitedError;
    throw new Error(`CDP endpoint ${url} never came up: ${stderr().trim() || "(no stderr)"}`);
  }
}

async function openPageUrls(): Promise<string[]> {
  const browser = await chromium.connectOverCDP(endpoint);
  try {
    return browser
      .contexts()
      .flatMap((c) => c.pages())
      .map((p) => p.url());
  } finally {
    await browser.close();
  }
}

beforeAll(async () => {
  for (const k of Object.keys(process.env)) {
    if (k.startsWith("BROWX_") && k !== "BROWX_CHANNEL") {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
  }
  workspace = mkdtempSync(join(tmpdir(), "browx-attach-pool-"));
  process.env.BROWX_WORKSPACE = workspace;
  process.env.BROWX_CAPABILITIES = "read,navigation,action,human,byob-attach,self-approval";

  fixture = await startFixture();
  if (!chromeGate.run) return;

  profileDir = mkdtempSync(join(tmpdir(), "browx-attach-pool-profile-"));
  const port = await freePort();
  endpoint = `http://127.0.0.1:${port}`;
  chrome = spawn(
    chromePath,
    [
      "--headless=new",
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profileDir}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--remote-allow-origins=*",
      // CI runners have no user namespaces and a small /dev/shm; without these
      // Chrome exits before it ever opens the debug port.
      "--no-sandbox",
      "--disable-dev-shm-usage",
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  let stderr = "";
  chrome.stderr?.on("data", (c: Buffer) => {
    stderr += c.toString();
  });
  await waitForCdp(endpoint, chrome, () => stderr);
}, KEYSTONE_TIMEOUT);

afterAll(async () => {
  if (chrome && chrome.exitCode === null) {
    const exited = new Promise((r) => chrome.once("exit", r));
    chrome.kill();
    await exited;
  }
  await fixture?.close();
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  delete process.env.BROWX_CAPABILITIES;
  if (workspace) rmSync(workspace, { recursive: true, force: true });
  // The profile dir is Chrome's, not ours — it may still be flushing on exit.
  if (profileDir) rmSync(profileDir, { recursive: true, force: true, maxRetries: 5 });
}, KEYSTONE_TIMEOUT);

describePool("byob-attach capability gate — real Chrome, capability unset", () => {
  it(
    "refuses every attached session and never touches the Chrome",
    async () => {
      const before = await openPageUrls();
      const granted = process.env.BROWX_CAPABILITIES;
      // The DEFAULT set. Not naming `byob-attach` is the point.
      process.env.BROWX_CAPABILITIES = "read,navigation,action,human";
      const server = await createServer({ attachCdp: endpoint, headless: true });
      const call = (name: string, args: Record<string, unknown>): Promise<string> => {
        const fn = server.handlers[name];
        if (!fn) throw new Error(`attached-pool keystone: no handler "${name}"`);
        return fn(args)
          .then((r) => (r.content[0] as { text: string }).text)
          .catch((err: unknown) => String(err));
      };
      try {
        // An agent asking for an attach gets the standard gate refusal.
        const opened = JSON.parse(
          await call("open_session", { session: "gated", mode: "attached" }),
        ) as { ok: boolean; requiredCapability?: string; error?: string; reason?: string };
        expect(opened.ok).toBe(false);
        expect(opened.requiredCapability).toBe("byob-attach");
        expect(opened.error).toMatch(/capability "byob-attach" is not enabled on this server/);
        expect(opened.reason).toMatch(/capability-required/);

        // The default session a BROWX_ATTACH_CDP server creates lazily is
        // attached too, and is refused with the same envelope.
        const lazy = JSON.parse(await call("snapshot", {})) as typeof opened;
        expect(lazy.ok).toBe(false);
        expect(lazy.requiredCapability).toBe("byob-attach");
        expect(lazy.error).toMatch(/capability "byob-attach" is not enabled on this server/);
        expect(lazy.reason).toMatch(/capability-required/);

        const listed = JSON.parse(await call("list_sessions", {})) as unknown;
        expect(JSON.stringify(listed)).not.toMatch(/"gated"/);
      } finally {
        await server.shutdown();
        if (granted === undefined) delete process.env.BROWX_CAPABILITIES;
        else process.env.BROWX_CAPABILITIES = granted;
      }
      // The refusal lands before any connection, so no tab was claimed or opened.
      expect(await openPageUrls()).toEqual(before);
    },
    KEYSTONE_TIMEOUT,
  );
});

describePool("attached-target pool — two sessions, one Chrome", () => {
  it(
    "opens a fresh tab per session, keeps writes apart and leaves the operator's tab alone",
    async () => {
      const before = await openPageUrls();
      const a = await attachByobDesktop({ attachCdp: endpoint, sessionId: "pool-a" });
      const b = await attachByobDesktop({ attachCdp: endpoint, sessionId: "pool-b" });

      expect(a.targetId?.()).toBeTruthy();
      expect(b.targetId?.()).toBeTruthy();
      expect(a.targetId?.()).not.toBe(b.targetId?.());
      const pageA = requirePlaywrightPage(a);
      const pageB = requirePlaywrightPage(b);
      expect(pageA).not.toBe(pageB);
      // Neither session claimed the tab that was already open: each created one.
      expect((await openPageUrls()).length).toBe(before.length + 2);

      await pageA.goto(`${fixture.url}/`);
      await pageB.goto(`${fixture.url}/`);
      await pageA.fill(TASK_INPUT, "FROM-A");

      expect(await pageA.inputValue(TASK_INPUT)).toBe("FROM-A");
      expect(await pageB.inputValue(TASK_INPUT)).toBe("");

      // Both sessions own the tabs they created and close them; the operator's
      // tab is exactly where it was.
      await b.close();
      await a.close();
      expect(await openPageUrls()).toEqual(before);
    },
    KEYSTONE_TIMEOUT,
  );

  it(
    "opens its own tab when electron is requested for a Chrome endpoint",
    async () => {
      const before = await openPageUrls();
      const s = await attachByobDesktop({
        attachCdp: endpoint,
        sessionId: "pool-declared",
        browserType: "electron",
      });
      try {
        expect(s.engine).toBe("chromium");
        expect((await openPageUrls()).length).toBe(before.length + 1);
      } finally {
        await s.close();
      }
      expect(await openPageUrls()).toEqual(before);
    },
    KEYSTONE_TIMEOUT,
  );

  it(
    "claims the pre-existing tab only under BROWX_ATTACH_CLAIM_EXISTING=1, and leaves it open",
    async () => {
      const before = await openPageUrls();
      process.env.BROWX_ATTACH_CLAIM_EXISTING = "1";
      try {
        const c = await attachByobDesktop({ attachCdp: endpoint, sessionId: "pool-claim" });
        // No tab was created: the session took the one that was open.
        expect((await openPageUrls()).length).toBe(before.length);
        const pageC = requirePlaywrightPage(c);
        await pageC.goto(`${fixture.url}/`);
        const claimedUrl = pageC.url();
        await c.close();
        const remaining = await openPageUrls();
        expect(remaining.length).toBe(before.length);
        expect(remaining).toContain(claimedUrl);
      } finally {
        delete process.env.BROWX_ATTACH_CLAIM_EXISTING;
      }
    },
    KEYSTONE_TIMEOUT,
  );

  it(
    "keeps a fill in one MCP session off the other session's form",
    async () => {
      const server = await createServer({ attachCdp: endpoint, headless: true });
      const call = async <T>(name: string, args: Record<string, unknown>): Promise<T> => {
        const fn = server.handlers[name];
        if (!fn) throw new Error(`attached-pool keystone: no handler "${name}"`);
        const res = await fn(args);
        return JSON.parse((res.content[0] as { text: string }).text) as T;
      };
      try {
        await call("approve_actions", { scopes: ["byob_action"], ttlSeconds: 600 });
        await call("open_session", { session: "agent-a", mode: "attached" });
        await call("open_session", { session: "agent-b", mode: "attached" });
        await call("navigate", { session: "agent-a", url: `${fixture.url}/` });
        await call("navigate", { session: "agent-b", url: `${fixture.url}/` });

        const filled = await call<{ ok: boolean; element?: { value?: string | null } }>("fill", {
          session: "agent-a",
          selector: TASK_INPUT,
          value: "ONLY-A",
        });
        expect(filled.ok).toBe(true);
        expect(filled.element?.value).toBe("ONLY-A");

        const bBlank = await call<{ ok: boolean }>("verify_value", {
          session: "agent-b",
          selector: TASK_INPUT,
          value: "",
        });
        expect(bBlank.ok).toBe(true);

        const aKept = await call<{ ok: boolean }>("verify_value", {
          session: "agent-a",
          selector: TASK_INPUT,
          value: "ONLY-A",
        });
        expect(aKept.ok).toBe(true);
      } finally {
        await server.shutdown();
      }
    },
    KEYSTONE_TIMEOUT,
  );

  it(
    "keeps set_locale and seed_random on the tab of the session that called them",
    async () => {
      const server = await createServer({ attachCdp: endpoint, headless: true });
      const call = async <T>(name: string, args: Record<string, unknown>): Promise<T> => {
        const res = await server.handlers[name]!(args);
        return JSON.parse((res.content[0] as { text: string }).text) as T;
      };
      const html =
        "<p></p><script>document.querySelector('p').textContent=" +
        "'seen '+navigator.language+' '+Math.random()</script>";
      const url = `data:text/html,${encodeURIComponent(html)}`;
      /** Load the page in `session` and read back what its script saw. */
      const seen = async (session: string): Promise<string> => {
        await call("navigate", { session, url });
        const r = await call<{ matches: Array<{ text: string }> }>("text_search", {
          session,
          text: "seen ",
        });
        return r.matches[0]?.text ?? "";
      };
      try {
        await call("approve_actions", { scopes: ["byob_action"], ttlSeconds: 600 });
        for (const session of ["loc-a", "loc-b", "loc-c"]) {
          await call("open_session", { session, mode: "attached" });
        }
        const untouched = (await seen("loc-c")).split(" ")[1];
        await call("set_locale", { session: "loc-a", locale: "fr-FR" });
        await call("seed_random", { session: "loc-a", seed: 1 });
        const a = await seen("loc-a");
        expect(a).toContain("fr-FR");

        await call("set_locale", { session: "loc-b", locale: "ja-JP" });
        await call("seed_random", { session: "loc-b", seed: 2 });
        expect(await seen("loc-b")).toContain("ja-JP");
        expect(await seen("loc-a")).toBe(a);
        const c = await seen("loc-c");
        expect(c.split(" ")[1]).toBe(untouched);
        expect(await seen("loc-c")).not.toBe(c);
      } finally {
        await server.shutdown();
      }
    },
    KEYSTONE_TIMEOUT,
  );

  it(
    "applies set_locale and seed_random to a popup the session opened before the call",
    async () => {
      const server = await createServer({ attachCdp: endpoint, headless: true });
      const call = async <T>(name: string, args: Record<string, unknown>): Promise<T> => {
        const res = await server.handlers[name]!(args);
        return JSON.parse((res.content[0] as { text: string }).text) as T;
      };
      // A second connection reads the popup and holds a tab the session did not open.
      const person = await chromium.connectOverCDP(endpoint);
      try {
        const context = person.contexts()[0]!;
        const other = await context.newPage();
        await other.goto(`${fixture.url}/`);
        const language = (): string => navigator.language;
        const before = await other.evaluate(language);

        await call("approve_actions", { scopes: ["byob_action"], ttlSeconds: 600 });
        await call("open_session", { session: "pop", mode: "attached" });
        const html = `<button onclick="window.open('${fixture.url}/?popup=1')">Open</button>`;
        const url = `data:text/html,${encodeURIComponent(html)}`;
        await call("navigate", { session: "pop", url });
        const opened = context.waitForEvent("page", {
          predicate: async (p) => {
            await p.waitForURL(/popup=1/);
            return true;
          },
        });
        expect(await call("click", { session: "pop", selector: "button" })).toMatchObject({
          ok: true,
        });
        const popup = await opened;
        await popup.waitForLoadState();

        await call("set_locale", { session: "pop", locale: "fr-FR" });
        await waitFor(async () => (await popup.evaluate(language)) === "fr-FR", {
          timeoutMs: 10_000,
          intervalMs: 50,
          what: "the popup's language",
        });
        const intl = (): string => new Intl.NumberFormat().resolvedOptions().locale;
        expect(await popup.evaluate(intl)).toBe("fr-FR");

        const draw = async (): Promise<number> => {
          await call("seed_random", { session: "pop", seed: 7 });
          return popup.evaluate(() => Math.random());
        };
        expect(await draw()).toBe(await draw());
        expect(await other.evaluate(language)).toBe(before);
        expect(await other.evaluate(() => "__browxSeed" in globalThis)).toBe(false);

        await call("set_locale", { session: "pop", locale: null });
        expect(await popup.evaluate(language)).toBe(before);
        await popup.close();
        await other.close();
      } finally {
        await person.close();
        await server.shutdown();
      }
    },
    KEYSTONE_TIMEOUT,
  );
});
