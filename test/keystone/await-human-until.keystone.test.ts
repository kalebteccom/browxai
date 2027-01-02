// await_human `until` keystone (RFC 0029 slice S3). Real Chromium.
//
// The fixture pages play the person: each one signs itself in, sets a cookie,
// shows or hides an element, or leaves the page on a timer, so the server's
// hold on the session's input tools stays in force and no tool acts for them.
//
//   1. MCP handlers on a managed session: a redirect-chain login completes as
//      detected under the default `until:"auto"`; an MFA step stays pending to
//      the timeout; `until` with confirm, choose or input is refused before
//      anyone is asked; cookie, selector and urlLeft conditions complete; a
//      selector that does not parse is refused; cancel and timeout end armed
//      waits as before; `until:"none"` and a page with no sign-in surface are
//      never ended by detection. No query, cookie value or field value reaches
//      a result or stderr.
//   2. The bridge on a Playwright page: the person's Done wins while a
//      detection waits out the in-page countdown, and Not yet keeps the wait
//      open.
//   3. The operator channel over a real socket: detection withdraws the
//      request with `resolved` outcome `detected`, and `until` on a confirm is
//      refused with no request sent.

import { it, expect, beforeAll, afterAll } from "vitest";
import { createServer as createHttp, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";
import { createServer } from "../../src/server.js";
import { BrowxBridge, type PendingDetection } from "../../src/helper/bridge.js";
import { startUntilWatch } from "../../src/page/until-watch.js";
import { startFakeDaemon, type FakeDaemon } from "../../src/helper/__fixtures__/operator-daemon.js";
import { waitFor } from "./fixture.js";
import { useMemoryTmp } from "./support/memory-tmp.js";
import { engineGate, gatedDescribe } from "./keystone-gate.js";

const KEYSTONE_TIMEOUT = 120_000;
const describeChromium = gatedDescribe(engineGate("chromium"));

// Values that must never leave the page: in a result, in stderr.
const SECRET_QUERY = "code-never-in-a-result";
const COOKIE_VALUE = "cookie-value-never-logged";
const PASSWORD = "hunter2-never-logged";

// The page signs itself in after this long, so the ask-time probe sees the form.
const SELF_SUBMIT_MS = 2_500;

// The page changes what an `until` condition watches after this long, so the watch
// starts on the page as it was, also while other sessions launch beside it.
const CHANGE_MS = 3_000;

// For a sign-in that must still be on the page when the ask starts, in the cases
// that launch beside others. Too late an ask would pass without testing anything.
const SLOW_SUBMIT_MS = 5_000;

const page = (title: string, body: string): string =>
  `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body>${body}</body></html>`;

const selfSubmitting = (action: string, ms = SELF_SUBMIT_MS): string =>
  page(
    "Sign in",
    `<form id="f" method="post" action="${action}">
       <input name="user" autocomplete="username" value="person@example.com">
       <input id="pw" name="pw" type="password">
     </form>
     <script>setTimeout(() => {
       document.getElementById("pw").value = ${JSON.stringify(PASSWORD)};
       document.getElementById("f").submit();
     }, ${ms});</script>`,
  );

const later = (ms: number, js: string, body = ""): string =>
  page("Later", `${body}<script>setTimeout(() => { ${js} }, ${ms});</script>`);

const ROUTES: Record<string, (res: ServerResponse) => void> = {
  "GET /auto-login": (r) => html(r, selfSubmitting("/auto-login")),
  "GET /slow-login": (r) => html(r, selfSubmitting("/auto-login", SLOW_SUBMIT_MS)),
  "POST /auto-login": (r) => redirect(r, "/hop1"),
  "GET /hop1": (r) => redirect(r, `/hop2?code=${SECRET_QUERY}`),
  "GET /hop2": (r) => redirect(r, "/home"),
  "GET /home": (r) => html(r, page("Home", "<h1>Welcome back</h1>")),
  "GET /mfa-login": (r) => html(r, selfSubmitting("/mfa-login", SLOW_SUBMIT_MS)),
  "POST /mfa-login": (r) => redirect(r, "/mfa"),
  "GET /mfa": (r) =>
    html(
      r,
      page(
        "Two-factor",
        `<input id="code" autocomplete="one-time-code" inputmode="numeric" maxlength="6">`,
      ),
    ),
  "GET /plain-nav": (r) =>
    html(r, later(CHANGE_MS, `location.href = "/home";`, "<p>Pick an account</p>")),
  "GET /cookie-later": (r) =>
    html(r, later(CHANGE_MS, `document.cookie = "sid=${COOKIE_VALUE}; path=/";`, "<p>waiting</p>")),
  // The cookie exists in the context but a request to this page would not carry it.
  "GET /cookie-elsewhere": (r) =>
    html(
      r,
      later(
        CHANGE_MS,
        `document.cookie = "other=${COOKIE_VALUE}; path=/elsewhere";`,
        "<p>wait</p>",
      ),
    ),
  "GET /selectors": (r) =>
    html(
      r,
      later(
        CHANGE_MS,
        `document.getElementById("spinner").remove();
         const a = document.createElement("div"); a.id = "avatar"; a.textContent = "P";
         document.body.appendChild(a);`,
        `<div id="spinner">Loading</div>`,
      ),
    ),
  "GET /leave": (r) =>
    html(r, later(CHANGE_MS, `location.href = "/elsewhere?token=${SECRET_QUERY}";`, "<p>bye</p>")),
  "GET /elsewhere": (r) => html(r, page("Elsewhere", "<p>here</p>")),
};

function html(res: ServerResponse, body: string): void {
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(body);
}
function redirect(res: ServerResponse, to: string): void {
  res.writeHead(302, { location: to });
  res.end();
}

const stderrLog: string[] = [];
const realStderrWrite = process.stderr.write.bind(process.stderr);
const savedEnv = Object.fromEntries(
  Object.entries(process.env).filter(([k]) => k.startsWith("BROWX_") && k !== "BROWX_CHANNEL"),
);

let http: Server;
let base: string;
let restoreTmp: () => void = () => undefined;

function isolateEnv(prefix: string): string {
  for (const k of Object.keys(process.env))
    if (k.startsWith("BROWX_") && k !== "BROWX_CHANNEL") delete process.env[k];
  const ws = mkdtempSync(join(tmpdir(), prefix));
  process.env.BROWX_WORKSPACE = ws;
  return ws;
}

function expectNothingLeaked(text: string): void {
  expect(text).not.toContain(SECRET_QUERY);
  expect(text).not.toContain(COOKIE_VALUE);
  expect(text).not.toContain(PASSWORD);
}

type Server_ = Awaited<ReturnType<typeof createServer>>;
type Json = Record<string, unknown>;

function caller(server: Server_) {
  return async (name: string, args: Json, signal?: AbortSignal): Promise<Json> => {
    const fn = server.wireHandlers[name];
    if (!fn) throw new Error(`await-human-until keystone: no handler "${name}"`);
    const res = await fn(args, { signal });
    return JSON.parse((res.content[0] as { text: string }).text) as Json;
  };
}

beforeAll(async () => {
  restoreTmp = useMemoryTmp();
  process.stderr.write = (chunk: unknown, ...rest: unknown[]) => {
    stderrLog.push(String(chunk));
    return (realStderrWrite as (...a: unknown[]) => boolean)(chunk, ...rest);
  };
  http = createHttp((req, res) => {
    req.resume();
    const path = (req.url ?? "/").split("?")[0]!;
    const route = ROUTES[`${req.method} ${path}`];
    if (route) return route(res);
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
}, KEYSTONE_TIMEOUT);

afterAll(async () => {
  restoreTmp();
  process.stderr.write = realStderrWrite;
  http.closeAllConnections();
  await new Promise<void>((r) => http.close(() => r()));
  for (const k of Object.keys(process.env))
    if (k.startsWith("BROWX_") && k !== "BROWX_CHANNEL") delete process.env[k];
  Object.assign(process.env, savedEnv);
}, KEYSTONE_TIMEOUT);

// ---------------------------------------------------------------------------
// 1. The MCP handlers on a managed session.
// ---------------------------------------------------------------------------

describeChromium("await_human until: the MCP handlers", () => {
  let workspace: string;
  let server: Server_;
  let call: ReturnType<typeof caller>;
  let n = 0;

  beforeAll(async () => {
    workspace = isolateEnv("browx-until-");
    server = await createServer({ headless: true });
    call = caller(server);
  }, KEYSTONE_TIMEOUT);

  afterAll(async () => {
    await server?.shutdown().catch(() => undefined);
    if (workspace) rmSync(workspace, { recursive: true, force: true });
  }, KEYSTONE_TIMEOUT);

  /** A fresh incognito session on `path`. */
  async function on(path: string): Promise<string> {
    const session = `until-${++n}`;
    await call("open_session", { session, mode: "incognito" });
    expect((await call("navigate", { session, url: `${base}${path}` })).ok).toBe(true);
    return session;
  }

  it(
    "a redirect-chain login completes as detected under the default, on the last page",
    async () => {
      const session = await on("/auto-login");
      const started = Date.now();
      const r = await call("await_human", { session, prompt: "Sign in", timeoutMs: 60_000 });
      expect(r).toMatchObject({
        kind: "acknowledge",
        value: null,
        timedOut: false,
        completedBy: "detected",
        detected: { rule: "auto", url: `${base}/home` },
      });
      expect(r.via).toBeUndefined();
      // Not before the page signed in (at least 2 s after the ask, the rest of
      // SELF_SUBMIT_MS went on the navigate) and then settled for 2 s.
      expect(Date.now() - started).toBeGreaterThanOrEqual(3_500);
      expect(stderrLog.join("")).toContain("await_human: ended as detected (rule auto)");
      expectNothingLeaked(JSON.stringify(r));
    },
    KEYSTONE_TIMEOUT,
  );

  it(
    "until on confirm, choose or input is refused before anyone is asked",
    async () => {
      const session = await on("/home");
      const logged = stderrLog.length;
      for (const [kind, extra] of [
        ["confirm", {}],
        ["choose", { choices: ["a", "b"] }],
        ["input", {}],
      ] as const) {
        for (const until of ["auto", "none", { urlLeft: true }]) {
          const r = await call("await_human", { session, kind, prompt: "Decide", until, ...extra });
          expect(r, `${kind} ${JSON.stringify(until)}`).toMatchObject({
            kind,
            value: null,
            timedOut: false,
          });
          expect(String(r.error)).toContain(`not "${kind}"`);
        }
      }
      expect(stderrLog.slice(logged).join("")).not.toContain("await_human (");
      // A refusal holds nothing: the session takes the agent's input again.
      expect((await call("navigate", { session, url: `${base}/elsewhere` })).ok).toBe(true);
    },
    KEYSTONE_TIMEOUT,
  );

  it(
    "a selector that does not parse is refused before anyone is asked",
    async () => {
      const session = await on("/home");
      const logged = stderrLog.length;
      const r = await call("await_human", {
        session,
        prompt: "x",
        until: { selectorVisible: "div[[[" },
      });
      expect(String(r.error)).toBe("await_human: until.selectorVisible is not a valid selector");
      expect(stderrLog.slice(logged).join("")).not.toContain("await_human (");
    },
    KEYSTONE_TIMEOUT,
  );

  it(
    "a cookie condition for another site is refused before anyone is asked",
    async () => {
      const off = await on("/home");
      const logged = stderrLog.length;
      const refused = await call("await_human", {
        session: off,
        prompt: "x",
        until: { cookie: { name: "sid", domain: "example.com" } },
      });
      expect(String(refused.error)).toContain("until.cookie.domain must be the asking page's site");
      expect(stderrLog.slice(logged).join("")).not.toContain("await_human (");
    },
    KEYSTONE_TIMEOUT,
  );

  // These hold a session of their own for seconds and read nothing shared, so
  // they run side by side. The cases above and below slice the shared stderr log
  // or bound a duration, so they run alone.
  it.concurrent(
    "an MFA step stays pending until the timeout",
    async () => {
      const session = await on("/mfa-login");
      const r = await call("await_human", {
        session,
        prompt: "Sign in",
        timeoutMs: SLOW_SUBMIT_MS + 8_000,
      });
      expect(r).toMatchObject({ value: null, timedOut: true });
      expect(r.completedBy).toBeUndefined();
      expect(r.detected).toBeUndefined();
    },
    KEYSTONE_TIMEOUT,
  );

  it.concurrent(
    "a cookie condition completes by name, and the value goes nowhere",
    async () => {
      const session = await on("/cookie-later");
      const r = await call("await_human", {
        session,
        prompt: "Sign in",
        timeoutMs: 30_000,
        until: { cookie: { name: "sid", domain: "127.0.0.1" }, settleMs: 500 },
      });
      expect(r).toMatchObject({
        completedBy: "detected",
        detected: { rule: "until", url: `${base}/cookie-later` },
      });
      expectNothingLeaked(JSON.stringify(r));
    },
    KEYSTONE_TIMEOUT,
  );

  it.concurrent(
    "selectorVisible and selectorGone complete together",
    async () => {
      const session = await on("/selectors");
      const r = await call("await_human", {
        session,
        prompt: "Wait for the app",
        timeoutMs: 30_000,
        until: { selectorVisible: "#avatar", selectorGone: "#spinner", settleMs: 500 },
      });
      expect(r).toMatchObject({ completedBy: "detected", detected: { rule: "until" } });
    },
    KEYSTONE_TIMEOUT,
  );

  it.concurrent(
    "urlLeft completes on the new page, with the query dropped",
    async () => {
      const session = await on("/leave");
      const r = await call("await_human", {
        session,
        prompt: "Continue",
        timeoutMs: 30_000,
        until: { urlLeft: true, settleMs: 500 },
      });
      expect(r).toMatchObject({
        completedBy: "detected",
        detected: { rule: "until", url: `${base}/elsewhere` },
      });
      expectNothingLeaked(JSON.stringify(r));
    },
    KEYSTONE_TIMEOUT,
  );

  it.concurrent(
    "a cookie condition sees only what the page's own requests would carry",
    async () => {
      // The cookie lands in the context on another path: never seen from here.
      const session = await on("/cookie-elsewhere");
      const r = await call("await_human", {
        session,
        prompt: "Sign in",
        timeoutMs: 10_000,
        until: { cookie: { name: "other" }, settleMs: 500 },
      });
      expect(r).toMatchObject({ timedOut: true });
      expect(r.completedBy).toBeUndefined();
    },
    KEYSTONE_TIMEOUT,
  );

  it.concurrent(
    "until none is never ended by detection",
    async () => {
      const none = await on("/slow-login");
      const off = await call("await_human", {
        session: none,
        prompt: "Sign in",
        timeoutMs: SLOW_SUBMIT_MS + 8_000,
        until: "none",
      });
      expect(off).toMatchObject({ timedOut: true });
    },
    KEYSTONE_TIMEOUT,
  );

  it.concurrent(
    "a page with no sign-in surface is never ended by detection",
    async () => {
      const plain = await on("/plain-nav");
      const notArmed = await call("await_human", {
        session: plain,
        prompt: "Pick the right account, then press Done",
        timeoutMs: 11_000,
      });
      expect(notArmed).toMatchObject({ timedOut: true });
      expect(notArmed.completedBy).toBeUndefined();
    },
    KEYSTONE_TIMEOUT,
  );

  it(
    "a cancel ends an armed wait at once and lifts the hold",
    async () => {
      const session = await on("/mfa-login");
      const ac = new AbortController();
      const logged = stderrLog.length;
      const waiting = call(
        "await_human",
        { session, prompt: "Sign in", timeoutMs: 600_000, until: { selectorVisible: "#never" } },
        ac.signal,
      );
      await waitFor(
        () => stderrLog.slice(logged).some((l) => l.includes("ends on its own once the page")),
        { timeoutMs: 10_000, what: "the armed prompt on stderr" },
      );
      const started = Date.now();
      ac.abort();
      const r = await waiting;
      expect(String(r.error)).toMatch(/^human-cancelled:/);
      expect(Date.now() - started).toBeLessThan(5_000);
      expect((await call("navigate", { session, url: `${base}/home` })).ok).toBe(true);
    },
    KEYSTONE_TIMEOUT,
  );

  it("put no query, cookie value or password on stderr", () => {
    expectNothingLeaked(stderrLog.join(""));
  });
});

// ---------------------------------------------------------------------------
// 2. The bridge on a Playwright page: the countdown hook.
// ---------------------------------------------------------------------------

describeChromium("await_human until: Done during the countdown", () => {
  let browser: Browser;

  beforeAll(async () => {
    browser = await chromium.launch({ headless: true });
  }, KEYSTONE_TIMEOUT);

  afterAll(async () => {
    await browser?.close().catch(() => undefined);
  }, KEYSTONE_TIMEOUT);

  async function pageWith(bridge: BrowxBridge, path: string): Promise<Page> {
    const context = await browser.newContext();
    await bridge.attach(context);
    const p = await context.newPage();
    await p.goto(`${base}${path}`);
    await waitFor(() => bridge.humanChannelAvailable(), { what: "the human channel" });
    return p;
  }

  /** Evaluate `expression` in the bridge's isolated world: what a person does
   *  from DevTools (and what the in-page control's click does). */
  async function asHuman(p: Page, bridge: BrowxBridge, expression: string): Promise<void> {
    const cdp = await p.context().newCDPSession(p);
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

  /** Ask on `p`, watch with "auto", and hand detection to the bridge, the way
   *  await_human does. Resolves the pending detection once the control would
   *  show its countdown. */
  async function armed(bridge: BrowxBridge, p: Page, ticket: string) {
    const pendings: PendingDetection[] = [];
    bridge.onDetectionPending((pd) => {
      pendings.push(pd);
      return true;
    });
    const waiting = bridge.awaitSignal(
      "proceed",
      60_000,
      ticket,
      { kind: "human", humanKind: "acknowledge", prompt: "Sign in" },
      { abortable: true },
    );
    const watch = await startUntilWatch(p, "auto", { pollMs: 100 });
    expect(watch.armed).toBe(true);
    const outcome = watch.settled.then((d) => bridge.completeDetected(ticket, d));
    await waitFor(() => pendings.length > 0, {
      timeoutMs: 20_000,
      what: "the countdown to start",
    });
    return { waiting, watch, outcome, pending: pendings[0]! };
  }

  it.concurrent(
    "the person's Done wins while detection waits out the countdown",
    async () => {
      const bridge = new BrowxBridge();
      const p = await pageWith(bridge, "/auto-login");
      const { waiting, watch, outcome, pending } = await armed(bridge, p, "d0ne01");
      expect(pending.detected).toEqual({ rule: "auto", url: `${base}/home` });
      await asHuman(p, bridge, `__browx.proceed("d0ne01")`);
      const sig = await waiting;
      expect(sig.via).toBe("devtools");
      expect(sig.detected).toBeUndefined();
      await expect(outcome).resolves.toBe("no-wait");
      await expect(pending.outcome).resolves.toBe("no-wait");
      await watch.stop();
      await bridge.detach();
      await p.context().close();
    },
    KEYSTONE_TIMEOUT,
  );

  it.concurrent(
    "Not yet keeps the wait open; only Done ends it",
    async () => {
      const bridge = new BrowxBridge();
      const p = await pageWith(bridge, "/auto-login");
      const { waiting, watch, outcome, pending } = await armed(bridge, p, "n0tyet");
      pending.veto();
      await expect(outcome).resolves.toBe("vetoed");
      await watch.stop();
      expect(bridge.pendingWaiters()).toBe(1);
      await asHuman(p, bridge, `__browx.proceed("n0tyet")`);
      await expect(waiting).resolves.toMatchObject({ via: "devtools" });
      await bridge.detach();
      await p.context().close();
    },
    KEYSTONE_TIMEOUT,
  );
});

// ---------------------------------------------------------------------------
// 3. The operator channel over a real socket.
// ---------------------------------------------------------------------------

describeChromium("await_human until: the operator channel", () => {
  let daemon: FakeDaemon;
  let workspace: string;
  let server: Server_;
  let call: ReturnType<typeof caller>;

  beforeAll(async () => {
    workspace = isolateEnv("browx-until-operator-");
    daemon = await startFakeDaemon();
    process.env.BROWX_CAPABILITIES = "read,navigation,action,human,operator-channel";
    process.env.BROWX_OPERATOR_SOCKET = daemon.socketPath;
    process.env.BROWX_OPERATOR_TOKEN = daemon.token;
    server = await createServer({ headless: true });
    call = caller(server);
    await waitFor(() => daemon.authenticated === 1, { what: "the daemon handshake" });
  }, KEYSTONE_TIMEOUT);

  afterAll(async () => {
    await server?.shutdown().catch(() => undefined);
    await daemon?.close();
    if (workspace) rmSync(workspace, { recursive: true, force: true });
  }, KEYSTONE_TIMEOUT);

  it(
    "detection withdraws the request with resolved detected",
    async () => {
      await call("open_session", { session: "op", mode: "incognito" });
      await call("navigate", { session: "op", url: `${base}/auto-login` });
      const waiting = call("await_human", { session: "op", prompt: "Sign in", timeoutMs: 60_000 });
      const req = await daemon.nextRequest();
      expect(req).toMatchObject({ kind: "human", humanKind: "acknowledge" });
      const r = await waiting;
      expect(r).toMatchObject({
        completedBy: "detected",
        detected: { rule: "auto", url: `${base}/home` },
      });
      expect(r.via).toBeUndefined();
      await waitFor(() =>
        daemon.frames.some(
          (f) =>
            f.type === "resolved" &&
            f.id === req.id &&
            f.outcome === "detected" &&
            f.by === "browxai",
        ),
      );
    },
    KEYSTONE_TIMEOUT,
  );

  it(
    "until on a confirm is refused and sends the daemon nothing",
    async () => {
      const before = daemon.frames.filter((f) => f.type === "request").length;
      const r = await call("await_human", {
        session: "op",
        kind: "confirm",
        prompt: "Proceed?",
        until: { urlLeft: true },
      });
      expect(String(r.error)).toContain('not "confirm"');
      expect(daemon.frames.filter((f) => f.type === "request").length).toBe(before);
    },
    KEYSTONE_TIMEOUT,
  );
});
