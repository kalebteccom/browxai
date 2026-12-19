// Egress guard keystone for what a page starts: out-of-process iframes,
// dedicated, shared and service workers, popups, and DNS rebinding. Real
// headless Chromium with site isolation forced on, driving the guard on a
// Playwright context directly.
//
// Chromium maps three names to the local server (`--host-resolver-rules`):
//   allowed.test  listed in the allow list, a second site for cross-site frames;
//   denied.test   the guard's lookup says 10.0.0.1, so the pre-flight refuses it;
//   rebind.test, rebind2.test
//                 the guard's lookup finds nothing, so the pre-flight lets it
//                 through, as a DNS answer that changed between the guard's
//                 lookup and the browser's would. Only the connection check,
//                 which sees 127.0.0.1, can catch it.
// The server counts each `/hit/<name>`, which shows whether a request left the
// browser at all.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer as createHttpServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { EgressLog } from "../../src/policy/egress-log.js";
import { resolveEgressPolicy } from "../../src/policy/egress-policy.js";
import { installEgressGuard } from "../../src/session/egress-guard.js";
import { waitFor } from "./fixture.js";

const KEYSTONE_TIMEOUT = 120_000;
const hits: Record<string, number> = {};
let server: Server;
let port = 0;
let browser: Browser;
let context: BrowserContext;
let page: Page;
let egress: EgressLog;

const enc = encodeURIComponent;
const url = (host: string, path: string) => `http://${host}:${port}${path}`;
const js = (body: string) => ({ type: "text/javascript", body });
const doc = (body: string) => ({
  type: "text/html",
  body: `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>w</title></head><body>${body}</body></html>`,
});

function route(path: string, t: string): { type: string; body: string } {
  const T = JSON.stringify(t);
  if (path.startsWith("/hit/")) {
    const name = path.slice(5);
    hits[name] = (hits[name] ?? 0) + 1;
    return doc("<p>egress-secret-marker</p>");
  }
  switch (path) {
    case "/fetch.js":
      return js(`fetch(${T}, { mode: "no-cors" }).catch(() => undefined);`);
    case "/ws.js":
      return js(`try { new WebSocket(${T}); } catch (e) {}`);
    case "/sw.js":
      return js(`
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
self.addEventListener("message", (e) => {
  fetch(${T}, { mode: "no-cors" }).then(() => e.source.postMessage("sw-fetched"), () => e.source.postMessage("sw-failed"));
});`);
    case "/frame":
      return doc(`<script>fetch(${T}, { mode: "no-cors" }).catch(() => undefined)</script>`);
    case "/dedicated":
      return doc(`<script>new Worker("/fetch.js?t=${enc(t)}")</script>`);
    case "/shared":
      return doc(`<script>new SharedWorker("/fetch.js?t=${enc(t)}&s=1")</script>`);
    case "/worker-ws":
      return doc(`<script>new Worker("/ws.js?t=${enc(t)}")</script>`);
    case "/oopif":
      return doc(`<iframe src="${url("allowed.test", `/frame?t=${enc(t)}`)}"></iframe>`);
    case "/sw":
      return doc(`<p id="out">sw-page</p><script>
navigator.serviceWorker.addEventListener("message", (e) => { document.getElementById("out").textContent = e.data; });
navigator.serviceWorker.register("/sw.js?t=${enc(t)}").then(() => navigator.serviceWorker.ready)
  .then((r) => r.active.postMessage("go"));
</script>`);
    case "/redir":
      return { type: "redirect", body: t };
    case "/popup":
      return doc(`<button id="open">open</button><script>
document.getElementById("open").addEventListener("click", () => window.open(${T}));
</script>`);
    default:
      return doc("<p>ok</p>");
  }
}

beforeAll(async () => {
  server = createHttpServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    const r = route(u.pathname, u.searchParams.get("t") ?? "");
    if (r.type === "redirect") {
      res.writeHead(302, { location: r.body });
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": r.type });
    res.end(r.body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
  browser = await chromium.launch({
    headless: true,
    args: [
      "--site-per-process",
      "--host-resolver-rules=MAP allowed.test 127.0.0.1, MAP denied.test 127.0.0.1, MAP rebind.test 127.0.0.1, MAP rebind2.test 127.0.0.1",
    ],
  });
  context = await browser.newContext();
  page = await context.newPage();
  egress = new EgressLog(
    resolveEgressPolicy({
      BROWX_DENY_PRIVATE_NETWORK: "1",
      BROWX_EGRESS_ALLOW_HOSTS: "localhost,allowed.test",
    }),
    async (host) => (host.startsWith("denied.test") ? ["10.0.0.1"] : []),
  );
  await installEgressGuard(egress, { context, cdp: true });
}, KEYSTONE_TIMEOUT);

afterAll(async () => {
  await browser?.close().catch(() => undefined);
  await new Promise<void>((resolve) => server?.close(() => resolve()));
}, KEYSTONE_TIMEOUT);

/** Load `path` on the allowed origin, then give the page's workers time to run. */
async function load(path: string, t: string, settleOn: () => boolean): Promise<void> {
  await page.goto(url("localhost", `${path}?t=${enc(t)}`));
  await waitFor(settleOn, { what: `${path} to settle`, timeoutMs: 10_000 });
}

const refusedSince = (t0: number, host: string) =>
  egress.since(t0).some((l) => l.startsWith(`egress-guard: refused http://${host}:${port}`));

describe("egress guard on what a page starts", () => {
  it("refuses an out-of-process iframe's own request before it is sent", async () => {
    const t0 = Date.now();
    await load("/oopif", url("denied.test", "/hit/oopif"), () => refusedSince(t0, "denied.test"));
    expect(page.frames().some((f) => f.url().startsWith(url("allowed.test", "/frame")))).toBe(true);
    expect(hits.oopif ?? 0).toBe(0);
  });

  it("refuses a dedicated worker's request before it is sent", async () => {
    const t0 = Date.now();
    await load("/dedicated", url("denied.test", "/hit/dedicated"), () =>
      refusedSince(t0, "denied.test"),
    );
    expect(hits.dedicated ?? 0).toBe(0);
  });

  it("refuses a shared worker's request before it is sent", async () => {
    const t0 = Date.now();
    await load("/shared", url("denied.test", "/hit/shared"), () => refusedSince(t0, "denied.test"));
    expect(hits.shared ?? 0).toBe(0);
  });

  it("refuses a service worker's request before it is sent", async () => {
    const t0 = Date.now();
    await page.goto(url("localhost", `/sw?t=${enc(url("denied.test", "/hit/sw"))}`));
    await waitFor(async () => (await page.textContent("#out")) === "sw-failed", {
      what: "the service worker's refused fetch",
    });
    expect(refusedSince(t0, "denied.test")).toBe(true);
    expect(hits.sw ?? 0).toBe(0);
    await page.evaluate(async () => {
      for (const r of await navigator.serviceWorker.getRegistrations()) await r.unregister();
    });
  });

  it("catches a service worker that rebinds, unregisters it, and refuses the host from then on", async () => {
    const t0 = Date.now();
    await page.goto(url("localhost", `/sw?t=${enc(url("rebind.test", "/hit/swrebind"))}`));
    await waitFor(
      () => egress.since(t0).some((l) => l.includes(`rebind.test:${port}, which connected to`)),
      { what: "the connection check on the worker's response" },
    );
    expect(hits.swrebind).toBe(1);
    await egress.idle();
    await page.goto(url("localhost", "/"));
    await waitFor(
      async () =>
        (await page.evaluate(() => navigator.serviceWorker.getRegistrations())).length === 0,
      { what: "the service worker to be unregistered" },
    );
    // The host is now refused before any lookup, so the next try never leaves.
    const again = await page.evaluate(
      (t) =>
        fetch(t, { mode: "no-cors" }).then(
          () => "sent",
          () => "refused",
        ),
      url("rebind.test", "/hit/swrebind"),
    );
    expect(again).toBe("refused");
    expect(hits.swrebind).toBe(1);
  });

  it("stops a worker, or resets its page, when it opens a WebSocket to a refused host", async () => {
    // Chromium reports a dedicated worker's socket on the worker's session or
    // on its page's, so either the worker is stopped or the page is reset.
    const t0 = Date.now();
    await load("/worker-ws", `ws://denied.test:${port}/hit/ws`, () =>
      egress
        .since(t0)
        .some(
          (l) =>
            l.startsWith(`egress-guard: refused ws://denied.test:${port}`) &&
            (l.endsWith("the worker was stopped") || l.endsWith("reset to about:blank")),
        ),
    );
  });

  it("resets a page whose document came from a refused address", async () => {
    const t0 = Date.now();
    // A second rebinding name: the first one is already caught.
    await page.goto(url("rebind2.test", "/hit/rebind")).catch(() => undefined);
    await egress.idle();
    await waitFor(() => page.url() === "about:blank", { what: "the page reset" });
    expect(hits.rebind).toBe(1);
    expect(egress.navigationSince(t0, page)).toBe(
      `egress-guard: refused http://rebind2.test:${port}, which connected to a loopback, private-network or CGNAT address (BROWX_DENY_PRIVATE_NETWORK is on; the operator can list the host in BROWX_EGRESS_ALLOW_HOSTS); the page was reset to about:blank`,
    );
    expect(egress.since(t0).join("\n")).not.toContain("127.0.0.1");
  });

  it("refuses a redirect to metadata", async () => {
    const t0 = Date.now();
    const err = await page
      .goto(url("localhost", `/redir?t=${enc("http://169.254.169.254/latest/meta-data/")}`))
      .then(
        () => null,
        (e: Error) => e.message,
      );
    expect(err).toContain("ERR_BLOCKED_BY_CLIENT");
    expect(egress.since(t0)[0]).toMatch(
      /^egress-guard: refused http:\/\/169\.254\.169\.254, which is a cloud-metadata/,
    );
    // The browser's error page commits after the refusal; let it land first.
    await waitFor(() => page.url().startsWith("chrome-error:"), { what: "the error page" });
  });

  it("refuses or resets a popup that goes to a refused host, and does not count it as the opener's navigation", async () => {
    await page.goto(url("localhost", `/popup?t=${enc(url("denied.test", "/hit/popup"))}`));
    const t0 = Date.now();
    const [popup] = await Promise.all([context.waitForEvent("page"), page.click("#open")]);
    await waitFor(() => refusedSince(t0, "denied.test") || (hits.popup ?? 0) > 0, {
      what: "the popup's request to be refused or answered",
    });
    if ((hits.popup ?? 0) > 0) {
      // Its first request beat the guard's attach: the connection check resets it.
      await egress.idle();
      await waitFor(() => popup.url() === "about:blank", { what: "the popup reset" });
    }
    expect(await popup.content()).not.toContain("egress-secret-marker");
    expect(egress.navigationSince(t0, page)).toBeNull();
  });
});
