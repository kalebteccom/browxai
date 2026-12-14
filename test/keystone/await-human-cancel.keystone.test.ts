// await_human cancel keystone. Real Chromium, real MCP wire.
//
//   1. The bridge on a real page: `__browx.abort(reason, ticket)` from the
//      isolated world (the DevTools path) ends an abortable wait with
//      `human-aborted`. Before, the `abort` signal was dropped and the wait ran
//      to its timeout. The page's own `__browx.abort` and forged binding calls
//      end nothing, and a confirm-hook wait ignores abort.
//   2. The caller's signal ends a DevTools wait, leaves no waiter, and a late
//      answer with the old ticket is dropped. A person's answer carries
//      `via: "devtools"`.
//   3. Over the MCP wire on a managed session: a client that cancels the call
//      (`notifications/cancelled`, what Escape in Claude Code sends) ends the
//      wait at once, and the session takes the next prompt.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createServer as createHttp, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../../src/server.js";
import { BrowxBridge, HUMAN_ABORTED, HUMAN_CANCELLED } from "../../src/helper/bridge.js";
import { waitFor } from "./fixture.js";

const KEYSTONE_TIMEOUT = 120_000;

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>sign in</title></head>
<body><form><input type="password" id="pw"><button id="go" type="button">Sign in</button></form>
<script>
  // A hostile page tries every abort it can reach, on an interval.
  setInterval(function () {
    try { window.__browx && window.__browx.abort("page says stop", "000000"); } catch (_) {}
    try {
      Object.getOwnPropertyNames(window).forEach(function (k) {
        if (k.indexOf("__browx") === 0 && typeof window[k] === "function")
          try { window[k](JSON.stringify({ kind: "signal", name: "abort", data: "forged" })); } catch (_) {}
      });
    } catch (_) {}
    window.__forgeCount = (window.__forgeCount || 0) + 1;
  }, 100);
</script></body></html>`;

const stderrLog: string[] = [];
const realStderrWrite = process.stderr.write.bind(process.stderr);
const savedEnv = Object.fromEntries(
  Object.entries(process.env).filter(([k]) => k.startsWith("BROWX_") && k !== "BROWX_CHANNEL"),
);

let http: Server;
let base: string;

/** Observation window for a negative assertion: "pending" if `p` has not
 *  settled within `ms`. */
async function stillPending<T>(p: Promise<T>, ms: number): Promise<"pending" | T> {
  return Promise.race([p, new Promise<"pending">((r) => setTimeout(() => r("pending"), ms))]);
}

beforeAll(async () => {
  process.stderr.write = (chunk: unknown, ...rest: unknown[]) => {
    stderrLog.push(String(chunk));
    return (realStderrWrite as (...a: unknown[]) => boolean)(chunk, ...rest);
  };
  http = createHttp((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(PAGE);
  });
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
}, KEYSTONE_TIMEOUT);

afterAll(async () => {
  process.stderr.write = realStderrWrite;
  await new Promise<void>((r) => http.close(() => r()));
  for (const k of Object.keys(process.env))
    if (k.startsWith("BROWX_") && k !== "BROWX_CHANNEL") delete process.env[k];
  Object.assign(process.env, savedEnv);
}, KEYSTONE_TIMEOUT);

describe("await_human cancel: the bridge on a real page", () => {
  let browser: Browser;

  beforeAll(async () => {
    browser = await chromium.launch({ headless: true });
  }, KEYSTONE_TIMEOUT);

  afterAll(async () => {
    await browser?.close().catch(() => undefined);
  }, KEYSTONE_TIMEOUT);

  async function pageWith(bridge: BrowxBridge): Promise<Page> {
    const context = await browser.newContext();
    await bridge.attach(context);
    const page = await context.newPage();
    await page.goto(`${base}/login`);
    await waitFor(() => bridge.humanChannelAvailable(), { what: "the human channel" });
    return page;
  }

  /** Evaluate `expression` in the bridge's isolated world of `page`, over a
   *  CDP session of the test's own: what a person does from DevTools. */
  async function asHuman(page: Page, bridge: BrowxBridge, expression: string): Promise<void> {
    const cdp = await page.context().newCDPSession(page);
    const worlds: number[] = [];
    cdp.on(
      "Runtime.executionContextCreated",
      (ev: { context: { id: number; name: string; origin: string } }) => {
        if (ev.context.name === bridge.world && !ev.context.origin.includes("-extension://"))
          worlds.push(ev.context.id);
      },
    );
    await cdp.send("Runtime.enable");
    await waitFor(() => worlds.length > 0, { timeoutMs: 5_000, what: "the isolated world" });
    const res = await cdp.send("Runtime.evaluate", {
      expression,
      contextId: worlds[worlds.length - 1]!,
    });
    expect(res.exceptionDetails, JSON.stringify(res.exceptionDetails)).toBeUndefined();
    await cdp.detach();
  }

  it(
    "__browx.abort from the isolated world ends the wait; the page's abort does not",
    async () => {
      const bridge = new BrowxBridge();
      const page = await pageWith(bridge);
      const waiting = bridge.awaitSignal("proceed", 60_000, "a1b2c3", undefined, {
        abortable: true,
      });
      // The page also aborts with the right ticket from its own world.
      await page.evaluate(() =>
        (window as unknown as { __browx: { abort(r: string, t: string): boolean } }).__browx.abort(
          "page",
          "a1b2c3",
        ),
      );
      expect(await stillPending(waiting, 1_500), "page-world abort ends nothing").toBe("pending");
      expect(
        await page.evaluate(() => (window as unknown as { __forgeCount: number }).__forgeCount),
      ).toBeGreaterThan(5);
      await asHuman(page, bridge, `__browx.abort("wrong account", "a1b2c3")`);
      await expect(waiting).rejects.toThrow(`${HUMAN_ABORTED}: wrong account`);
      expect(bridge.pendingWaiters()).toBe(0);
      await bridge.detach();
      await page.context().close();
    },
    KEYSTONE_TIMEOUT,
  );

  it(
    "a confirm-hook wait ignores abort and still takes the person's answer",
    async () => {
      const bridge = new BrowxBridge();
      const page = await pageWith(bridge);
      const hook = bridge.awaitSignal("respond", 60_000, "c0ffee");
      await asHuman(page, bridge, `__browx.abort("no", "c0ffee")`);
      expect(await stillPending(hook, 500)).toBe("pending");
      await asHuman(page, bridge, `__browx.confirm(false, "c0ffee")`);
      await expect(hook).resolves.toMatchObject({
        data: { kind: "confirm", value: false },
        via: "devtools",
      });
      await bridge.detach();
      await page.context().close();
    },
    KEYSTONE_TIMEOUT,
  );

  it(
    "the caller's signal ends the wait and leaves no waiter; the old ticket answers nothing",
    async () => {
      const bridge = new BrowxBridge();
      const page = await pageWith(bridge);
      const ac = new AbortController();
      const waiting = bridge.awaitSignal("proceed", 600_000, "dead01", undefined, {
        signal: ac.signal,
        abortable: true,
      });
      expect(bridge.pendingWaiters()).toBe(1);
      ac.abort();
      await expect(waiting).rejects.toThrow(HUMAN_CANCELLED);
      expect(bridge.pendingWaiters()).toBe(0);
      const logged = stderrLog.length;
      await asHuman(page, bridge, `__browx.proceed("dead01")`);
      await waitFor(
        () =>
          stderrLog
            .slice(logged)
            .some((l) => l.includes("matches no pending prompt") && l.includes("dead01")),
        { timeoutMs: 5_000, what: "the late answer to be dropped" },
      );
      await bridge.detach();
      await page.context().close();
    },
    KEYSTONE_TIMEOUT,
  );
});

describe("await_human cancel: the MCP wire on a managed session", () => {
  let workspace: string;
  let server: Awaited<ReturnType<typeof createServer>>;
  let client: Client;

  beforeAll(async () => {
    for (const k of Object.keys(process.env))
      if (k.startsWith("BROWX_") && k !== "BROWX_CHANNEL") delete process.env[k];
    workspace = mkdtempSync(join(tmpdir(), "browx-human-cancel-"));
    process.env.BROWX_WORKSPACE = workspace;
    server = await createServer({ headless: true });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.start(serverSide);
    client = new Client({ name: "await-human-cancel-keystone", version: "0.0.0" });
    await client.connect(clientSide);
  }, KEYSTONE_TIMEOUT);

  afterAll(async () => {
    await client?.close().catch(() => undefined);
    await server?.shutdown().catch(() => undefined);
    if (workspace) rmSync(workspace, { recursive: true, force: true });
  }, KEYSTONE_TIMEOUT);

  it(
    "a cancelled call ends the wait at once, and the session takes the next prompt",
    async () => {
      await client.callTool({
        name: "open_session",
        arguments: { session: "cancel", mode: "incognito" },
      });
      await client.callTool({
        name: "navigate",
        arguments: { session: "cancel", url: `${base}/login` },
      });
      const ac = new AbortController();
      const started = Date.now();
      const waiting = client.callTool(
        {
          name: "await_human",
          arguments: { session: "cancel", prompt: "Sign in", timeoutMs: 600_000 },
        },
        undefined,
        { signal: ac.signal, timeout: 600_000 },
      );
      await waitFor(() => stderrLog.some((l) => l.includes("await_human (acknowledge): Sign in")), {
        timeoutMs: 10_000,
        what: "the prompt on stderr",
      });
      ac.abort("the agent was interrupted");
      await expect(waiting).rejects.toThrow();
      expect(Date.now() - started, "ended long before the timeout").toBeLessThan(30_000);

      const res = (await client.callTool({
        name: "await_human",
        arguments: { session: "cancel", prompt: "Again", timeoutMs: 1_000 },
      })) as { content: Array<{ text: string }> };
      expect(JSON.parse(res.content[0]!.text)).toMatchObject({ timedOut: true, value: null });
    },
    KEYSTONE_TIMEOUT,
  );
});
