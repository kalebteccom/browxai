// Egress guard keystone for what a page starts: out-of-process iframes,
// dedicated, shared and service workers, popups, DNS rebinding, an attached
// session's tab tree, and giving that tab back. Real headless Chromium with
// site isolation forced on, driving the guard on Playwright contexts directly,
// with the private network denied.
//
// Chromium maps these names to the local server (`--host-resolver-rules`):
//   allowed.test   listed in the allow list, a second site for cross-site frames;
//   denied.test    the guard's lookup says 10.0.0.1, so the pre-flight refuses it;
//   rebind*.test   the guard's lookup says 93.184.216.34, so the pre-flight lets
//                  it through, and Chromium connects to 127.0.0.1: a DNS answer
//                  that changed between the guard's lookup and the browser's.
//                  Only the connection check can catch it.
// The server counts each `/hit/<name>`, which shows whether a request left the
// browser at all. Where a case is about the guard holding a target before it
// runs, the guard waits 500 ms before arming each frame and worker, so a
// target that ran before it was held would have sent its first line by then.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer as createHttpServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { EgressLog } from "../../src/policy/egress-log.js";
import { resolveEgressPolicy } from "../../src/policy/egress-policy.js";
import {
  egressGuardTestHooks,
  installEgressGuard,
  type EgressGuardHandle,
} from "../../src/session/egress-guard.js";
import { waitFor } from "./fixture.js";

const KEYSTONE_TIMEOUT = 120_000;
const hits: Record<string, number> = {};
let server: Server;
let port = 0;
let browser: Browser;

const enc = encodeURIComponent;
const url = (host: string, path: string) => `http://${host}:${port}${path}`;
const js = (body: string) => ({ type: "text/javascript", body });
const doc = (body: string) => ({
  type: "text/html",
  body: `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>w</title></head><body>${body}</body></html>`,
});
const policy = () =>
  resolveEgressPolicy({
    BROWX_DENY_PRIVATE_NETWORK: "1",
    BROWX_EGRESS_ALLOW_HOSTS: "localhost,allowed.test",
  });
const lookup = async (host: string): Promise<string[]> =>
  host.startsWith("denied.test") ? ["10.0.0.1"] : ["93.184.216.34"];

function route(path: string, t: string): { type: string; body: string } {
  const T = JSON.stringify(t);
  if (path.startsWith("/hit/")) {
    const name = path.slice(5);
    hits[name] = (hits[name] ?? 0) + 1;
    return doc("<p>egress-secret-marker</p>");
  }
  switch (path) {
    case "/first-line.js":
      // The worker's very first statement is the request.
      return js(`fetch(${T}, { mode: "no-cors" }).catch(() => undefined);`);
    case "/ws.js":
      return js(`try { new WebSocket(${T}); } catch (e) {}`);
    case "/sw.js":
      return js(`
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
self.addEventListener("message", (e) => {
  fetch(e.data, { mode: "no-cors" }).then(() => e.source.postMessage("sw-fetched"), () => e.source.postMessage("sw-failed"));
});`);
    case "/frame":
      return doc(`<script>fetch(${T}, { mode: "no-cors" }).catch(() => undefined)</script>`);
    case "/frame-popup":
      return doc(`<script>window.open(${T})</script>`);
    case "/dedicated":
      return doc(`<script>new Worker("/first-line.js?t=${enc(t)}")</script>`);
    case "/shared":
      return doc(`<script>new SharedWorker("/first-line.js?t=${enc(t)}&s=1")</script>`);
    case "/worker-ws":
      return doc(`<script>new Worker("/ws.js?t=${enc(t)}")</script>`);
    case "/oopif":
      return doc(`<iframe src="${url("allowed.test", `/frame?t=${enc(t)}`)}"></iframe>`);
    case "/oopif-popup":
      return doc(`<iframe src="${url("allowed.test", `/frame-popup?t=${enc(t)}`)}"></iframe>`);
    case "/sw-register":
      return doc(`<p id="out">sw-page</p><script>
navigator.serviceWorker.register("/sw.js").then(() => navigator.serviceWorker.ready)
  .then(() => { document.getElementById("out").textContent = "sw-ready"; },
        (e) => { document.getElementById("out").textContent = String(e); });
</script>`);
    case "/sw-ask":
      return doc(`<p id="out">sw-page</p><script>
navigator.serviceWorker.addEventListener("message", (e) => { document.getElementById("out").textContent = e.data; });
navigator.serviceWorker.ready.then((r) => r.active.postMessage(${T}));
</script>`);
    case "/redir":
      return { type: "redirect", body: t };
    case "/popup":
      return doc(`<button id="open">open</button><script>
document.getElementById("open").addEventListener("click", () => window.open(${T}, "_blank", "noopener"));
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
  const map = ["allowed", "denied", "rebind", "rebind2", "rebind3", "rebind4"]
    .map((n) => `MAP ${n}.test 127.0.0.1`)
    .join(", ");
  browser = await chromium.launch({
    headless: true,
    args: ["--site-per-process", `--host-resolver-rules=${map}`],
  });
}, KEYSTONE_TIMEOUT);

afterAll(async () => {
  egressGuardTestHooks.beforeArm = undefined;
  await browser?.close().catch(() => undefined);
  await new Promise<void>((resolve) => server?.close(() => resolve()));
}, KEYSTONE_TIMEOUT);

const refusedSince = (egress: EgressLog, t0: number, host: string) =>
  egress.since(t0).some((l) => l.startsWith(`egress-guard: refused http://${host}:${port}`));

/** A popup's document. The refusal is logged before the error page commits, and
 *  `content()` throws while that navigation is under way. */
const contentOf = async (p: Page): Promise<string> => {
  let html = "";
  await waitFor(
    () =>
      p.content().then(
        (c) => {
          html = c;
          return true;
        },
        () => false,
      ),
    { what: "the popup's document" },
  );
  return html;
};

describe("a managed session's frames and workers, each held 500 ms before the guard arms it", () => {
  let context: BrowserContext;
  let page: Page;
  let egress: EgressLog;

  beforeAll(async () => {
    context = await browser.newContext();
    page = await context.newPage();
    egress = new EgressLog(policy(), lookup);
    await installEgressGuard(egress, { context, cdp: true });
    egressGuardTestHooks.beforeArm = async (type) => {
      if (type !== "page") await new Promise((r) => setTimeout(r, 500));
    };
  }, KEYSTONE_TIMEOUT);

  afterAll(async () => {
    egressGuardTestHooks.beforeArm = undefined;
    await context?.close().catch(() => undefined);
  }, KEYSTONE_TIMEOUT);

  const load = async (path: string, t: string, hit: string): Promise<void> => {
    const t0 = Date.now();
    await page.goto(url("localhost", `${path}?t=${enc(t)}`));
    await waitFor(() => refusedSince(egress, t0, "denied.test"), {
      what: `${path}: the refusal`,
    });
    expect(hits[hit] ?? 0).toBe(0);
  };

  it("an out-of-process iframe's first-line request never leaves", async () => {
    await load("/oopif", url("denied.test", "/hit/oopif"), "oopif");
    // The guard's refusal can be logged before Playwright learns the frame's URL.
    await waitFor(
      () => page.frames().some((f) => f.url().startsWith(url("allowed.test", "/frame"))),
      { what: "the out-of-process frame" },
    );
  });

  it("a dedicated worker's first-line request never leaves", async () => {
    await load("/dedicated", url("denied.test", "/hit/dedicated"), "dedicated");
  });

  it("a shared worker's first-line request never leaves", async () => {
    await load("/shared", url("denied.test", "/hit/shared"), "shared");
  });

  it("a shared worker from a blob: or data: URL is refused, in an about:blank frame too", async () => {
    await page.goto(url("localhost", "/"));
    const results = await page.evaluate(() => {
      const attempt = (make: () => unknown): string => {
        try {
          make();
          return "made";
        } catch (e) {
          return String(e);
        }
      };
      const frame = document.createElement("iframe");
      document.body.appendChild(frame);
      const inner = (frame.contentWindow as unknown as { SharedWorker: typeof SharedWorker })
        .SharedWorker;
      return [
        attempt(() => new SharedWorker(URL.createObjectURL(new Blob(["1"])))),
        attempt(() => new (SharedWorker.prototype.constructor as typeof SharedWorker)("data:,1")),
        attempt(() => new inner("data:text/javascript,1")),
      ];
    });
    for (const r of results) expect(r).toMatch(/SecurityError: egress-guard: a shared worker/);
  });

  it("does not register a service worker while the private network is denied", async () => {
    await page.goto(url("localhost", "/sw-register"));
    await waitFor(async () => (await page.textContent("#out")) !== "sw-page", {
      what: "the registration outcome",
    });
    expect(await page.textContent("#out")).toMatch(
      /SecurityError: egress-guard: service workers are not registered/,
    );
    const viaPrototype = await page.evaluate(() =>
      Object.getPrototypeOf(navigator.serviceWorker)
        .register.call(navigator.serviceWorker, "/sw.js")
        .then(
          () => "registered",
          (e: unknown) => String(e),
        ),
    );
    expect(viaPrototype).toMatch(/SecurityError/);
  });

  it("closes a worker, or resets its page, when it opens a WebSocket to a refused host", async () => {
    const t0 = Date.now();
    await page.goto(url("localhost", `/worker-ws?t=${enc(`ws://denied.test:${port}/hit/ws`)}`));
    await waitFor(
      () =>
        egress
          .since(t0)
          .some(
            (l) =>
              l.startsWith(`egress-guard: refused ws://denied.test:${port}`) &&
              (l.endsWith("its page reset") || l.endsWith("reset to about:blank")),
          ),
      { what: "the worker's socket refusal" },
    );
    // The reset starts after the line is logged. Left in flight, it interrupts
    // the next case's navigation.
    await waitFor(() => page.url() === "about:blank", { what: "the page reset" });
    await egress.idle();
  });

  it("resets a page whose document came from a refused address", async () => {
    const t0 = Date.now();
    await page.goto(url("rebind.test", "/hit/rebind")).catch(() => undefined);
    await egress.idle();
    await waitFor(() => page.url() === "about:blank", { what: "the page reset" });
    expect(hits.rebind).toBe(1);
    expect(egress.navigationSince(t0, page)).toBe(
      `egress-guard: refused http://rebind.test:${port}, which connected to a loopback, private-network or CGNAT address (BROWX_DENY_PRIVATE_NETWORK is on; the operator can list the host in BROWX_EGRESS_ALLOW_HOSTS); the page was reset to about:blank`,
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
    await waitFor(() => page.url().startsWith("chrome-error:"), { what: "the error page" });
  });

  it("refuses or resets a noopener popup to a refused host, and does not count it as the opener's", async () => {
    await page.goto(url("localhost", `/popup?t=${enc(url("denied.test", "/hit/popup"))}`));
    const t0 = Date.now();
    const [popup] = await Promise.all([context.waitForEvent("page"), page.click("#open")]);
    await waitFor(() => refusedSince(egress, t0, "denied.test") || (hits.popup ?? 0) > 0, {
      what: "the popup's request to be refused or answered",
    });
    if ((hits.popup ?? 0) > 0) {
      await egress.idle();
      await waitFor(() => popup.url() === "about:blank", { what: "the popup reset" });
    }
    expect(await contentOf(popup)).not.toContain("egress-secret-marker");
    expect(egress.navigationSince(t0, page)).toBeNull();
  });
});

describe("a service worker registered before the guard, as in a reused profile", () => {
  let context: BrowserContext;
  let page: Page;
  let egress: EgressLog;

  beforeAll(async () => {
    context = await browser.newContext();
    page = await context.newPage();
    await page.goto(url("localhost", "/sw-register"));
    await waitFor(async () => (await page.textContent("#out")) === "sw-ready", {
      what: "the worker to activate",
    });
    egress = new EgressLog(policy(), lookup);
    await installEgressGuard(egress, { context, cdp: true });
  }, KEYSTONE_TIMEOUT);

  afterAll(async () => {
    await context?.close().catch(() => undefined);
  }, KEYSTONE_TIMEOUT);

  it("refuses the worker's request before it is sent", async () => {
    const t0 = Date.now();
    await page.goto(url("localhost", `/sw-ask?t=${enc(url("denied.test", "/hit/sw"))}`));
    await waitFor(async () => (await page.textContent("#out")) === "sw-failed", {
      what: "the worker's refused fetch",
    });
    expect(refusedSince(egress, t0, "denied.test")).toBe(true);
    expect(hits.sw ?? 0).toBe(0);
  });

  it("closes and unregisters a worker that rebinds, resets the pages, and refuses the host from then on", async () => {
    const t0 = Date.now();
    await page.goto(url("localhost", `/sw-ask?t=${enc(url("rebind2.test", "/hit/swrebind"))}`));
    await waitFor(
      () => egress.since(t0).some((l) => l.includes(`rebind2.test:${port}, which connected to`)),
      { what: "the connection check on the worker's response" },
    );
    expect(hits.swrebind).toBe(1);
    await egress.idle();
    await waitFor(() => page.url() === "about:blank", { what: "the page reset" });
    // The response check and the worker's own session each reset the page, so a
    // late reset can interrupt any of these steps. Retry them as one.
    let again = "";
    await waitFor(
      async () => {
        try {
          await page.goto(url("localhost", "/"));
          const left = await page.evaluate(() =>
            navigator.serviceWorker.getRegistrations().then((r) => r.length),
          );
          if (left !== 0) return false;
          again = await page.evaluate(
            (t) =>
              fetch(t, { mode: "no-cors" }).then(
                () => "sent",
                () => "refused",
              ),
            url("rebind2.test", "/hit/swrebind"),
          );
          return page.url() !== "about:blank";
        } catch {
          return false;
        }
      },
      { what: "the service worker to be unregistered", timeoutMs: 30_000 },
    );
    expect(again).toBe("refused");
    expect(hits.swrebind).toBe(1);
  });
});

describe("an attached session's tab tree, and giving the tab back", () => {
  let context: BrowserContext;
  let root: Page;
  let other: Page;
  let egress: EgressLog;
  let handle: EgressGuardHandle;

  beforeAll(async () => {
    context = await browser.newContext();
    other = await context.newPage();
    root = await context.newPage();
    egress = new EgressLog(policy(), lookup);
    handle = await installEgressGuard(egress, { context, root, cdp: true });
  }, KEYSTONE_TIMEOUT);

  afterAll(async () => {
    await context?.close().catch(() => undefined);
  }, KEYSTONE_TIMEOUT);

  it("guards a popup that an out-of-process frame of the tab opened", async () => {
    const t0 = Date.now();
    const popupEvent = context.waitForEvent("page");
    await root.goto(
      url("localhost", `/oopif-popup?t=${enc(url("denied.test", "/hit/framepopup"))}`),
    );
    const popup = await popupEvent;
    await waitFor(() => refusedSince(egress, t0, "denied.test") || (hits.framepopup ?? 0) > 0, {
      what: "the frame's popup to be refused or answered",
    });
    if ((hits.framepopup ?? 0) > 0) {
      await waitFor(() => popup.url() === "about:blank", { what: "the popup reset" });
    }
    expect(await contentOf(popup)).not.toContain("egress-secret-marker");
  });

  it("resets a noopener popup of the tab that rebinds", async () => {
    await root.goto(url("localhost", `/popup?t=${enc(url("rebind3.test", "/hit/nooprebind"))}`));
    const t0 = Date.now();
    const [popup] = await Promise.all([context.waitForEvent("page"), root.click("#open")]);
    await waitFor(() => egress.since(t0).some((l) => l.includes(`rebind3.test:${port}`)), {
      what: "the connection check on the popup",
    });
    await egress.idle();
    await waitFor(() => popup.url() === "about:blank", { what: "the popup reset" });
  });

  it("leaves the user's other tabs alone", async () => {
    const t0 = Date.now();
    await other.goto(url("denied.test", "/hit/othertab"));
    expect(hits.othertab).toBe(1);
    expect(egress.since(t0)).toEqual([]);
  });

  it("gives the tab back on dispose, and a new lease does not stack a second guard", async () => {
    await handle.dispose();
    await root.goto(url("localhost", "/"));
    const sent = await root.evaluate(
      (t) =>
        fetch(t, { mode: "no-cors" }).then(
          () => "sent",
          () => "refused",
        ),
      url("denied.test", "/hit/released"),
    );
    expect(sent).toBe("sent");
    expect(hits.released).toBe(1);
    const before = egress.since(0).length;
    const second = new EgressLog(policy(), lookup);
    await installEgressGuard(second, { context, root, cdp: true });
    const t0 = Date.now();
    const again = await root.evaluate(
      (t) =>
        fetch(t, { mode: "no-cors" }).then(
          () => "sent",
          () => "refused",
        ),
      url("denied.test", "/hit/released"),
    );
    expect(again).toBe("refused");
    expect(refusedSince(second, t0, "denied.test")).toBe(true);
    expect(egress.since(0).length).toBe(before);
  });
});
