// Egress guard keystone. Real headless Chromium against a local server.
//
// The first block drives the MCP tool handlers with the private network denied
// (BROWX_DENY_PRIVATE_NETWORK=1) and 127.0.0.1 allowed, so `localhost` on the
// same server stands in for an internal address: each case checks the agent's
// refusal and the server's hit count, which shows whether a request left the
// browser at all. Metadata (169.254.169.254) is refused with nothing set.
//
// The second block drives the guard on a Playwright context whose Chromium maps
// `rebind.test` to 127.0.0.1 (`--host-resolver-rules`). The guard's own lookup
// cannot resolve that name, so the pre-flight lets it through, exactly as a DNS
// answer that changes between the guard's lookup and the browser's would. The
// connection check has to catch it from the address the browser connected to.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer as createHttpServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser, type BrowserContext } from "playwright-core";
import { createServer } from "../../src/server.js";
import { EgressLog } from "../../src/policy/egress-log.js";
import { resolveEgressPolicy } from "../../src/policy/egress-policy.js";
import { installEgressGuard } from "../../src/session/egress-guard.js";
import { waitFor } from "./fixture.js";

const KEYSTONE_TIMEOUT = 120_000;
const SECRET = "egress-secret-marker";

type Booted = Awaited<ReturnType<typeof createServer>>;
interface Result {
  ok: boolean;
  error?: string;
  warnings?: string[];
}

const hits: Record<string, number> = {};
let server: Server;
let port = 0;
let workspace: string;
const savedEnv: Record<string, string | undefined> = {};

const html = (body: string) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>egress</title></head><body>${body}</body></html>`;

function handle(
  path: string,
  q: URLSearchParams,
): { status: number; headers: Record<string, string>; body: string } {
  const target = q.get("target") ?? "";
  const page = (body: string) => ({
    status: 200,
    headers: { "content-type": "text/html" },
    body: html(body),
  });
  if (path.startsWith("/hit/")) {
    const name = path.slice(5);
    hits[name] = (hits[name] ?? 0) + 1;
    return page(`<p>${SECRET}</p>`);
  }
  switch (path) {
    case "/redir":
      return { status: 302, headers: { location: target }, body: "" };
    case "/mocked":
      hits.mocked = (hits.mocked ?? 0) + 1;
      return page("<p>the real network answered</p>");
    case "/fetcher":
      // The outcome words are built at run time, so the page source never
      // carries the text the test waits for.
      return page(
        `<p id="out">egress-fetcher-page</p><button id="go">go</button><script>
document.getElementById("go").addEventListener("click", () => {
  const out = document.getElementById("out");
  fetch(${JSON.stringify(target)}, { mode: "no-cors" }).then(
    () => { out.textContent = ["fetch", "done"].join("-"); },
    () => { out.textContent = ["fetch", "failed"].join("-"); });
});
</script>`,
      );
    case "/framer":
      return page(`<p>egress-framer-page</p><iframe src="${target}"></iframe>`);
    case "/ws":
      return page(
        `<p>egress-ws-page</p><script>try{new WebSocket(${JSON.stringify(target)})}catch(e){}</script>`,
      );
    case "/popup":
      return page(
        `<button id="open">open</button><script>
document.getElementById("open").addEventListener("click", () => window.open(${JSON.stringify(target)}));
</script>`,
      );
    default:
      return page("<p>egress-ok-page</p>");
  }
}

beforeAll(async () => {
  for (const k of Object.keys(process.env)) {
    if (k.startsWith("BROWX_") && k !== "BROWX_CHANNEL") {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
  }
  workspace = mkdtempSync(join(tmpdir(), "browx-egress-"));
  process.env.BROWX_WORKSPACE = workspace;
  server = createHttpServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    const r = handle(u.pathname, u.searchParams);
    res.writeHead(r.status, r.headers);
    res.end(r.body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
}, KEYSTONE_TIMEOUT);

afterAll(async () => {
  await new Promise<void>((resolve) => server?.close(() => resolve()));
  for (const k of Object.keys(process.env))
    if (k.startsWith("BROWX_") && k !== "BROWX_CHANNEL") delete process.env[k];
  for (const [k, v] of Object.entries(savedEnv)) if (v !== undefined) process.env[k] = v;
  if (workspace) rmSync(workspace, { recursive: true, force: true });
}, KEYSTONE_TIMEOUT);

const allowed = (path: string) => `http://127.0.0.1:${port}${path}`;
const internal = (path: string) => `http://localhost:${port}${path}`;
const enc = encodeURIComponent;

describe("egress guard through the tools, private network denied", () => {
  let booted: Booted;
  const session = "ks-egress";
  const call = async (
    name: string,
    args: Record<string, unknown>,
  ): Promise<Result & Record<string, unknown>> => {
    const fn = booted.handlers[name];
    if (!fn) throw new Error(`egress keystone: no handler "${name}"`);
    const res = await fn({ session, ...args });
    return JSON.parse((res.content[0] as { text: string }).text);
  };
  const pageHas = async (text: string) =>
    ((await call("text_search", { text, includeHidden: true })) as { count: number }).count >= 1;

  beforeAll(async () => {
    process.env.BROWX_CAPABILITIES = "read,navigation,action,human";
    process.env.BROWX_DENY_PRIVATE_NETWORK = "1";
    process.env.BROWX_EGRESS_ALLOW_HOSTS = "127.0.0.1";
    booted = await createServer({ headless: true });
    expect((await call("open_session", { mode: "incognito" })).ok).toBe(true);
  }, KEYSTONE_TIMEOUT);

  afterAll(async () => {
    await booted?.shutdown().catch(() => undefined);
  }, KEYSTONE_TIMEOUT);

  it("refuses metadata before the browser is asked, in any spelling", async () => {
    for (const url of [
      "http://169.254.169.254/latest/meta-data/",
      "http://2852039166/",
      "http://user@[::ffff:169.254.169.254]/",
      "http://metadata.google.internal./",
    ]) {
      const r = await call("navigate", { url });
      expect(r.ok).toBe(false);
      expect(r.error).toMatch(
        /^egress-guard: refused http:\/\/\S+, which is a cloud-metadata or link-local address/,
      );
    }
  });

  it("refuses an internal host the agent names, and the browser never sends it", async () => {
    const r = await call("navigate", { url: internal("/hit/named") });
    expect(r.ok).toBe(false);
    expect(r.error).toContain(
      `refused http://localhost:${port}, which is a loopback, private-network or CGNAT address`,
    );
    expect(hits.named ?? 0).toBe(0);
  });

  it("refuses a redirect hop to an internal host before it is sent", async () => {
    const r = await call("navigate", {
      url: allowed(`/redir?target=${enc(internal("/hit/redirect"))}`),
    });
    expect(r.ok).toBe(false);
    expect(r.error).toContain(`egress-guard: refused http://localhost:${port}`);
    expect(hits.redirect ?? 0).toBe(0);
  });

  it("refuses a redirect hop to metadata before it is sent", async () => {
    const r = await call("navigate", {
      url: allowed(`/redir?target=${enc("http://169.254.169.254/latest/meta-data/")}`),
    });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(
      /^egress-guard: refused http:\/\/169\.254\.169\.254, which is a cloud-metadata/,
    );
  });

  it("refuses a page's fetch to an internal host and tells the agent in a warning", async () => {
    const opened = await call("navigate", {
      url: allowed(`/fetcher?target=${enc(internal("/hit/fetch"))}`),
    });
    expect(opened.ok).toBe(true);
    const clicked = await call("click", { selector: "#go" });
    await waitFor(() => pageHas("fetch-failed"), { what: "the refused fetch to fail" });
    expect(hits.fetch ?? 0).toBe(0);
    expect(
      clicked.warnings?.some((w) => w.startsWith(`egress-guard: refused http://localhost:${port}`)),
    ).toBe(true);
  });

  it("keeps the route tool working beside the guard", async () => {
    const routed = await call("route", {
      urlPattern: "**/mocked",
      body: "mocked-by-route",
      contentType: "text/plain",
    });
    expect(routed.ok).toBe(true);
    await call("navigate", { url: allowed(`/fetcher?target=${enc(allowed("/mocked"))}`) });
    await call("click", { selector: "#go" });
    await waitFor(() => pageHas("fetch-done"), { what: "the routed fetch to finish" });
    expect(hits.mocked ?? 0).toBe(0);
    await call("unroute", {});
  });

  it("refuses a cross-site iframe's document to an internal host before it is sent", async () => {
    // 127.0.0.1 and localhost are different sites, so the frame is out of process.
    const r = await call("navigate", {
      url: allowed(`/framer?target=${enc(internal("/hit/frame"))}`),
    });
    expect(r.ok).toBe(true);
    expect(hits.frame ?? 0).toBe(0);
    expect(await pageHas(SECRET)).toBe(false);
    expect(r.warnings).toContain(
      `egress-guard: refused http://localhost:${port}, which is a loopback, private-network or CGNAT address (BROWX_DENY_PRIVATE_NETWORK is on; the operator can list the host in BROWX_EGRESS_ALLOW_HOSTS)`,
    );
  });

  it("resets the page when it opens a WebSocket to an internal host", async () => {
    await call("navigate", { url: allowed(`/ws?target=${enc(`ws://localhost:${port}/hit/ws`)}`) });
    await waitFor(async () => !(await pageHas("egress-ws-page")), { what: "the page reset" });
  });

  it("lets allowed and public-shaped hosts load", async () => {
    const r = await call("navigate", { url: allowed("/") });
    expect(r.ok).toBe(true);
    expect(await pageHas("egress-ok-page")).toBe(true);
  });
});

describe("egress guard with nothing set: metadata refused, localhost reachable", () => {
  let booted: Booted;
  const session = "ks-egress-default";
  const call = async (name: string, args: Record<string, unknown>): Promise<Result> => {
    const res = await booted.handlers[name]!({ session, ...args });
    return JSON.parse((res.content[0] as { text: string }).text) as Result;
  };

  beforeAll(async () => {
    delete process.env.BROWX_DENY_PRIVATE_NETWORK;
    delete process.env.BROWX_EGRESS_ALLOW_HOSTS;
    process.env.BROWX_CAPABILITIES = "read,navigation,action,human";
    booted = await createServer({ headless: true });
    expect((await call("open_session", { mode: "incognito" })).ok).toBe(true);
  }, KEYSTONE_TIMEOUT);

  afterAll(async () => {
    await booted?.shutdown().catch(() => undefined);
  }, KEYSTONE_TIMEOUT);

  it("refuses a redirect to metadata and loads a localhost dev server", async () => {
    const meta = await call("navigate", {
      url: internal(`/redir?target=${enc("http://169.254.169.254/latest/meta-data/")}`),
    });
    expect(meta.ok).toBe(false);
    expect(meta.error).toMatch(
      /^egress-guard: refused http:\/\/169\.254\.169\.254, which is a cloud-metadata/,
    );
    const local = await call("navigate", { url: internal("/hit/local") });
    expect(local.ok).toBe(true);
    expect(hits.local).toBe(1);
  });
});

describe("egress guard: connected address and popups, Chromium resolving a name the guard cannot", () => {
  let browser: Browser;
  let context: BrowserContext;
  let egress: EgressLog;

  beforeAll(async () => {
    browser = await chromium.launch({
      headless: true,
      args: ["--host-resolver-rules=MAP rebind.test 127.0.0.1"],
    });
    context = await browser.newContext();
    await context.newPage();
    egress = new EgressLog(
      resolveEgressPolicy({
        BROWX_DENY_PRIVATE_NETWORK: "1",
        BROWX_EGRESS_ALLOW_HOSTS: "localhost",
      }),
      async () => [],
    );
    await installEgressGuard(egress, { context, cdpFor: (p) => context.newCDPSession(p) });
  }, KEYSTONE_TIMEOUT);

  afterAll(async () => {
    await browser?.close().catch(() => undefined);
  }, KEYSTONE_TIMEOUT);

  it("resets a page whose document came from a refused address", async () => {
    const page = context.pages()[0]!;
    const t0 = Date.now();
    await page.goto(`http://rebind.test:${port}/hit/rebind`).catch(() => undefined);
    await egress.idle();
    await waitFor(() => page.url() === "about:blank", { what: "the page reset" });
    expect(hits.rebind).toBe(1);
    expect(egress.navigationSince(t0)).toBe(
      `egress-guard: refused http://rebind.test:${port}, which connected to a loopback, private-network or CGNAT address (BROWX_DENY_PRIVATE_NETWORK is on; the operator can list the host in BROWX_EGRESS_ALLOW_HOSTS); the page was reset to about:blank`,
    );
    expect(egress.since(t0).join("\n")).not.toContain("127.0.0.1");
  });

  it("resets a popup whose page came from a refused address", async () => {
    const page = context.pages()[0]!;
    await page.goto(
      `http://localhost:${port}/popup?target=${enc(`http://rebind.test:${port}/hit/popup`)}`,
    );
    const t0 = Date.now();
    const [popup] = await Promise.all([context.waitForEvent("page"), page.click("#open")]);
    await waitFor(() => egress.since(t0).some((l) => l.includes("rebind.test")), {
      what: "the popup's refusal",
    });
    await egress.idle();
    await waitFor(() => popup.url() === "about:blank", { what: "the popup reset" });
    expect(await popup.content()).not.toContain(SECRET);
  });

  it("refuses a redirect to metadata in a page the pre-flight watches", async () => {
    const page = context.pages()[0]!;
    const t0 = Date.now();
    const err = await page
      .goto(
        `http://localhost:${port}/redir?target=${enc("http://169.254.169.254/latest/meta-data/")}`,
      )
      .then(
        () => null,
        (e: Error) => e.message,
      );
    expect(err).toContain("ERR_BLOCKED_BY_CLIENT");
    expect(egress.since(t0)[0]).toMatch(
      /^egress-guard: refused http:\/\/169\.254\.169\.254, which is a cloud-metadata/,
    );
  });
});
