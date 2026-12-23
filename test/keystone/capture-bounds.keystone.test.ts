// Capture bounds on real Chromium: the re-apply CDP session and the HAR
// recorder. Fakes cannot show either: whether an override set on a reused
// session survives a cross-process navigation is Chromium's behaviour, and
// whether `tracing.stopHar` writes a file the scrub can read is Playwright's.
//
//   1. With `clock` frozen and `network_emulate` on (CPU throttling with a paused virtual clock stalls the page in Chromium, so it is left out), a page that calls `pushState`
//      200 times opens one re-apply session per registry, not one per call, and
//      the frozen clock holds across two cross-site (cross-process) navigations
//      on that reused session.
//   2. A clock released after the re-apply session opened stays released
//      through a cross-site navigation.
//   3. `stop_har` writes the HAR, the scrub empties the cookie value, and the
//      recorder is gone (a second stop is a no-op).
//   4. A HAR the scrub cannot parse is deleted with its sidecar file, and the
//      warning names the reason without the file's contents.

import { afterAll, beforeAll, expect, it } from "vitest";
import { createServer as createHttpServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { ClockRegistry } from "../../src/page/clock.js";
import { EmulationRegistry } from "../../src/page/emulation.js";
import {
  closeWithHar,
  newHarRecorderState,
  startHar,
  stopHar,
  drainHarWarnings,
} from "../../src/page/har.js";
import { harFinalizer } from "../../src/page/har-scrub.js";
import { engineGate, gatedDescribe } from "./keystone-gate.js";
import { waitFor } from "./fixture.js";

const KEYSTONE_TIMEOUT = 90_000;
const gate = engineGate("chromium");
const describeChromium = gatedDescribe(gate);

let server: Server;
let port = 0;
let browser: Browser;
let ws: string;

beforeAll(async () => {
  if (!gate.run) return;
  server = createHttpServer((req, res) => {
    res.writeHead(200, {
      "content-type": "text/html",
      "set-cookie": "sid=s3cr3t-cookie; Path=/",
    });
    res.end(`<!doctype html><title>${req.headers.host ?? ""}</title><p>ok</p>`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
  browser = await chromium.launch({
    headless: true,
    args: [
      "--site-per-process",
      "--host-resolver-rules=MAP a.test 127.0.0.1, MAP b.test 127.0.0.1",
    ],
  });
  ws = mkdtempSync(join(tmpdir(), "browx-capture-bounds-"));
}, KEYSTONE_TIMEOUT);

afterAll(async () => {
  await browser?.close().catch(() => undefined);
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  if (ws) rmSync(ws, { recursive: true, force: true });
}, KEYSTONE_TIMEOUT);

/** Count the CDP sessions opened through `context.newCDPSession`. */
function countSessions(context: BrowserContext): () => number {
  let n = 0;
  const open = context.newCDPSession.bind(context);
  context.newCDPSession = async (target) => {
    n++;
    return open(target);
  };
  return () => n;
}

describeChromium("re-apply CDP session on real Chromium", () => {
  let context: BrowserContext;
  let page: Page;

  beforeAll(async () => {
    context = await browser.newContext();
    page = await context.newPage();
    await page.goto(`http://a.test:${port}/`);
  }, KEYSTONE_TIMEOUT);

  afterAll(async () => {
    await context?.close().catch(() => undefined);
  });

  it(
    "opens one session per registry for a pushState flood, and the frozen clock survives cross-site navigations",
    async () => {
      const toolCdp = await context.newCDPSession(page);
      const sessions = countSessions(context);
      const clock = new ClockRegistry();
      const emulation = new EmulationRegistry();
      await clock.apply(toolCdp, page, { mode: "freeze", atIso: "2020-06-01T12:00:00Z" });
      await emulation.applyNetwork(toolCdp, page, { latencyMs: 5 });

      let navigations = 0;
      page.on("framenavigated", (f) => {
        if (!f.parentFrame()) navigations++;
      });
      await page.evaluate(() => {
        for (let i = 0; i < 200; i++) history.pushState({}, "", `?n=${i}`);
      });
      await waitFor(() => navigations >= 200, { what: "200 pushState navigations" });
      // Let the last re-apply sends settle on the reused sessions.
      await waitFor(async () => (await page.evaluate(() => new Date().getUTCFullYear())) === 2020, {
        what: "frozen clock after the flood",
      });
      expect(sessions()).toBe(2);

      for (const host of ["b.test", "a.test"]) {
        // A paused virtual clock holds the load event, so wait for the commit.
        await page.goto(`http://${host}:${port}/`, { waitUntil: "commit" });
        await waitFor(() => page.url().includes(host), { what: `navigation to ${host}` });
        await waitFor(
          async () => (await page.evaluate(() => new Date().getUTCFullYear())) === 2020,
          {
            what: `frozen clock on ${host}`,
          },
        );
      }
      expect(sessions()).toBe(2);
      await toolCdp.detach().catch(() => undefined);
    },
    KEYSTONE_TIMEOUT,
  );
});

describeChromium("a released clock stays released across navigations", () => {
  it(
    "freeze, navigate, release, then a cross-site navigation shows the real date",
    async () => {
      const context = await browser.newContext();
      try {
        const page = await context.newPage();
        await page.goto(`http://a.test:${port}/`);
        const toolCdp = await context.newCDPSession(page);
        const clock = new ClockRegistry();
        await clock.apply(toolCdp, page, { mode: "freeze", atIso: "2020-06-01T12:00:00Z" });
        // A navigation opens the re-apply session, which sets its own pause.
        await page.goto(`http://b.test:${port}/`, { waitUntil: "commit" });
        await waitFor(
          async () => (await page.evaluate(() => new Date().getUTCFullYear())) === 2020,
          {
            what: "frozen clock after the first navigation",
          },
        );
        await clock.apply(toolCdp, page, { mode: "release" });
        await page.goto(`http://a.test:${port}/`);
        expect(await page.evaluate(() => new Date().getUTCFullYear())).toBeGreaterThan(2020);
        await toolCdp.detach().catch(() => undefined);
      } finally {
        await context.close().catch(() => undefined);
      }
    },
    KEYSTONE_TIMEOUT,
  );
});

describeChromium("HAR recording on real Chromium", () => {
  it(
    "stop_har writes the file, the scrub drops the cookie value, and the recorder is gone",
    async () => {
      const context = await browser.newContext();
      try {
        const page = await context.newPage();
        const state = newHarRecorderState();
        state.finalize = harFinalizer(ws, null, false);
        const r = await startHar(context, state, ws, "k", { path: "run.har" });
        await page.goto(`http://a.test:${port}/`);
        const stopped = await stopHar(context, state);
        expect(stopped).toMatchObject({ wasActive: true, finalized: true });
        expect(drainHarWarnings(state)).toEqual([]);
        const text = readFileSync(r.path, "utf8");
        const har = JSON.parse(text) as {
          log: {
            entries: Array<{ response: { headers: Array<{ name: string; value: string }> } }>;
          };
        };
        expect(har.log.entries.length).toBeGreaterThan(0);
        const setCookie = har.log.entries[0]!.response.headers.find(
          (h) => h.name.toLowerCase() === "set-cookie",
        );
        expect(setCookie?.value).toBe("");
        expect(text).not.toContain("s3cr3t-cookie");
        if (process.platform !== "win32") expect(statSync(r.path).mode & 0o777).toBe(0o600);
        expect((await stopHar(context, state)).wasActive).toBe(false);
      } finally {
        await context.close().catch(() => undefined);
      }
    },
    KEYSTONE_TIMEOUT,
  );

  it(
    "a page stuck in a loop does not hold the teardown, and its HAR is scrubbed",
    async () => {
      const context = await browser.newContext();
      try {
        // The loop starts right after the DOM is ready, so the recorder's read of
        // the page title is left waiting.
        await context.route("**/stuck", (route) =>
          route.fulfill({
            contentType: "text/html",
            headers: { "set-cookie": "sid=s3cr3t-cookie" },
            body: `<title>stuck</title><script>addEventListener("DOMContentLoaded", () => setTimeout(() => { for (;;); }, 0));</script>`,
          }),
        );
        const page = await context.newPage();
        const state = newHarRecorderState();
        state.finalize = harFinalizer(ws, null, false);
        const r = await startHar(context, state, ws, "k", { path: "stuck.har" });
        await page.goto(`http://a.test:${port}/stuck`, { waitUntil: "domcontentloaded" });
        const warnings = await closeWithHar(state, () => context.close());
        expect(warnings).toEqual([]);
        expect(state.stopping).toBeUndefined();
        const text = readFileSync(r.path, "utf8");
        expect(() => JSON.parse(text) as unknown).not.toThrow();
        expect(text).toContain("/stuck");
        expect(text).not.toContain("s3cr3t-cookie");
      } finally {
        await context.close().catch(() => undefined);
      }
    },
    KEYSTONE_TIMEOUT,
  );

  it(
    "deletes a HAR it cannot parse with its sidecar file, and warns without its contents",
    async () => {
      const path = join(ws, "broken.har");
      writeFileSync(join(ws, "dd44.html"), "<p>body</p>");
      writeFileSync(
        path,
        '{"log":{"entries":[{"request":{"headers":[{"name":"Cookie","value":"sid=s3cr3t-cookie"}]},"response":{"content":{"_file":"dd44.html"}}}',
      );
      const { warning } = harFinalizer(ws, null, false)(path);
      expect(warning).toMatch(
        /could not be scrubbed \(not valid JSON\), so it was deleted, with 1 sidecar file\(s\)/,
      );
      expect(warning).not.toContain("s3cr3t");
      expect(existsSync(path)).toBe(false);
      expect(existsSync(join(ws, "dd44.html"))).toBe(false);
    },
    KEYSTONE_TIMEOUT,
  );
});
