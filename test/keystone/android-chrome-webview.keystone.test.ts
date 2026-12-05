// Android Chrome and WebView lane keystone (CI-provable).
//
// Drives the real `createServer` and `android` engine end-to-end against a
// real headless Chromium spawned with `--remote-debugging-port`, reached
// through `fake-adb`'s `adb forward tcp:<port> localabstract:<socket>` TCP
// proxy. Proves:
//   - `byob-attach` capability gate refuses before any `adb` call
//   - Chrome default opens a fresh non-incognito tab, leaves user tabs
//     untouched, enforces `byob_action` holds (including `cookies_get`), and
//     runs `navigate` -> `snapshot` -> `find` over the real CDP substrate
//   - Explicit tab selection (`BROWX_ANDROID_TARGET_URL`), incognito refusal
//     (`android-incognito-refused`), and zero enumeration of unrelated tabs
//   - WebView discovery (`pidof` + `/proc/net/unix` ->
//     `localabstract:webview_devtools_remote_<pid>`) and hybrid coexistence
//     with `android-app` on the same serial
//   - Physical-phone RFC 0017 allowlist + G5 foreground fence + serial masking
//   - Zero leaked `adb forward`s on normal close AND on every refusal path

import { it, expect, beforeAll, afterAll } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { createServer as createSocket } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { createServer } from "../../src/server.js";
import {
  startFakeDaemon,
  type FakeDaemon,
  type Frame,
} from "../../src/helper/__fixtures__/operator-daemon.js";
import { waitFor } from "./fixture.js";
import { engineGate, gatedDescribe } from "./keystone-gate.js";
import { createFakeAdb, type FakeAdbHandle } from "./support/fake-adb.js";

type Handlers = Awaited<ReturnType<typeof createServer>>["handlers"];

const KEYSTONE_TIMEOUT = 120_000;
const chromeGate = engineGate("chromium");
const chromePath = chromeGate.path;
const describeAndroidCdp = gatedDescribe(chromeGate);

let httpServer: HttpServer;
let baseUrl: string;
let chrome: ChildProcess;
let cdpPort: number;
let cdpEndpoint: string;
let incognitoTargetId: string;
let workspace: string;
let profileDir: string;
let fakeAdb: FakeAdbHandle;
let daemon: FakeDaemon;
const asked: Frame[] = [];
let server: Awaited<ReturnType<typeof createServer>>;
let handlers: Handlers;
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
  let exitedCode: number | null = null;
  try {
    await waitFor(
      async () => {
        try {
          const res = await fetch(`${url}/json/version`);
          if (res.ok) return true;
        } catch {
          /* not up yet */
        }
        if (proc.exitCode !== null) {
          exitedCode = proc.exitCode;
          throw new Error("chrome exited");
        }
        return false;
      },
      { timeoutMs: 30_000, intervalMs: 50, what: `CDP endpoint ${url}` },
    );
  } catch {
    if (exitedCode !== null) {
      throw new Error(
        `Chrome exited with code ${exitedCode} before opening ${url}: ${stderr().trim() || "(no stderr)"}`,
      );
    }
    throw new Error(`CDP endpoint ${url} never came up: ${stderr().trim() || "(no stderr)"}`);
  }
}

async function callJson<T = Record<string, unknown>>(
  h: Handlers,
  name: string,
  args: Record<string, unknown>,
): Promise<T> {
  const fn = h[name];
  if (!fn) throw new Error(`missing tool handler "${name}"`);
  const res = await fn(args);
  return JSON.parse((res.content[0] as { text: string }).text) as T;
}

async function callText(h: Handlers, name: string, args: Record<string, unknown>): Promise<string> {
  const fn = h[name];
  if (!fn) throw new Error(`missing tool handler "${name}"`);
  const res = await fn(args);
  return (res.content[0] as { text: string }).text;
}

async function openChromePageUrls(): Promise<string[]> {
  const browser = await chromium.connectOverCDP(cdpEndpoint);
  try {
    return browser
      .contexts()
      .flatMap((c) => c.pages())
      .map((p) => p.url());
  } finally {
    await browser.close();
  }
}

function clearAndroidEnv(): void {
  delete process.env.BROWX_ANDROID_SERIAL;
  delete process.env.BROWX_ANDROID_APP_SERIAL;
  delete process.env.BROWX_ANDROID_DEVICE_ALLOWLIST;
  delete process.env.BROWX_ANDROID_DEVICE_APPS;
  delete process.env.BROWX_ANDROID_APP_ID;
  delete process.env.BROWX_ANDROID_WEBVIEW_APP;
  delete process.env.BROWX_ANDROID_TARGET_URL;
  delete process.env.BROWX_ANDROID_TARGET_ID;
}

beforeAll(async () => {
  if (!chromeGate.run) return;

  for (const k of Object.keys(process.env)) {
    if (k.startsWith("BROWX_") && k !== "BROWX_CHANNEL") {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
  }

  httpServer = createHttpServer((req, res) => {
    res.setHeader("content-type", "text/html; charset=utf-8");
    if (req.url === "/banking") {
      res.end("<!doctype html><title>Acme Bank Vault</title><h1>BALANCE-SECRET-99999</h1>");
      return;
    }
    if (req.url === "/named") {
      res.end(
        '<!doctype html><title>Operator Named Tab</title><h1>Named Tab Ready</h1><a href="/hello">Go Hello</a>',
      );
      return;
    }
    if (req.url === "/incognito") {
      res.end("<!doctype html><title>Private Session</title><h1>INCOGNITO-SECRET-77777</h1>");
      return;
    }
    res.end(
      "<!doctype html><title>Hello Android</title><h1>Hello Android Chrome</h1><button>Continue</button>",
    );
  });
  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const addr = httpServer.address() as { port: number };
  baseUrl = `http://127.0.0.1:${addr.port}`;

  profileDir = mkdtempSync(join(tmpdir(), "browx-android-cdp-profile-"));
  workspace = mkdtempSync(join(tmpdir(), "browx-android-cdp-ws-"));
  cdpPort = await freePort();
  cdpEndpoint = `http://127.0.0.1:${cdpPort}`;

  chrome = spawn(
    chromePath,
    [
      "--headless=new",
      `--remote-debugging-port=${cdpPort}`,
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
  let stderr = "";
  chrome.stderr?.on("data", (c: Buffer) => {
    stderr += c.toString();
  });
  await waitForCdp(cdpEndpoint, chrome, () => stderr);

  // Seed realistic phone Chrome tabs with ZERO incognito contexts open first so
  // the default attach test exercises Target.getBrowserContexts() === [].
  const setupBrowser = await chromium.connectOverCDP(cdpEndpoint);
  try {
    const defaultCtx = setupBrowser.contexts()[0]!;
    const firstPage = defaultCtx.pages()[0] ?? (await defaultCtx.newPage());
    await firstPage.goto(`${baseUrl}/banking`, { waitUntil: "domcontentloaded" });
    const namedPage = await defaultCtx.newPage();
    await namedPage.goto(`${baseUrl}/named`, { waitUntil: "domcontentloaded" });
  } finally {
    await setupBrowser.close();
  }

  fakeAdb = createFakeAdb({
    devices: [{ serial: "emulator-5554", state: "device" }],
    foreground: "com.acme.hybrid/.MainActivity",
    packages: ["com.acme.hybrid"],
    pids: { "com.acme.hybrid": 4242 },
    unixSockets: [
      "0000000000000000: 00000002 00000000 00010000 0001 01 12345 @webview_devtools_remote_4242",
    ],
    forwardTargets: {
      "localabstract:chrome_devtools_remote": cdpPort,
      "localabstract:webview_devtools_remote_4242": cdpPort,
    },
  });
  fakeAdb.installOnPath();

  daemon = await startFakeDaemon();
  process.env.BROWX_OPERATOR_SOCKET = daemon.socketPath;
  process.env.BROWX_OPERATOR_TOKEN = daemon.token;
  process.env.BROWX_WORKSPACE = workspace;
  process.env.BROWX_CAPABILITIES =
    "read,navigation,action,human,byob-attach,native-device,operator-channel,self-approval";
  server = await createServer({ headless: true });
  handlers = server.handlers;
  await waitFor(() => daemon.authenticated === 1, {
    timeoutMs: 5_000,
    intervalMs: 25,
    what: "operator daemon authentication",
  });
  // Operator answers deny immediately so held calls never wait 5 minutes.
  void (async () => {
    try {
      for (;;) {
        const req = await daemon.nextRequest();
        asked.push(req);
        daemon.answer(req.id, { decision: "deny" });
      }
    } catch {
      /* daemon closed on teardown */
    }
  })();
}, KEYSTONE_TIMEOUT);

afterAll(async () => {
  if (!chromeGate.run) return;
  await server?.shutdown().catch(() => undefined);
  await daemon?.close().catch(() => undefined);
  fakeAdb?.cleanup();
  if (chrome && chrome.exitCode === null) {
    const exited = new Promise((r) => chrome.once("exit", r));
    chrome.kill();
    await exited;
  }
  await new Promise<void>((resolve) => httpServer?.close(() => resolve()));
  for (const k of Object.keys(process.env)) {
    if (k.startsWith("BROWX_") && k !== "BROWX_CHANNEL") delete process.env[k];
  }
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v !== undefined) process.env[k] = v;
  }
  if (workspace) rmSync(workspace, { recursive: true, force: true });
  if (profileDir) rmSync(profileDir, { recursive: true, force: true, maxRetries: 5 });
}, KEYSTONE_TIMEOUT);

describeAndroidCdp("Android Chrome + WebView lane (fake-adb + real Chromium)", () => {
  it(
    "refuses android attach without byob-attach before invoking adb",
    async () => {
      fakeAdb.clearLog();
      const prevCaps = process.env.BROWX_CAPABILITIES;
      process.env.BROWX_CAPABILITIES = "read,navigation,action,human";
      const restricted = await createServer({ headless: true });
      try {
        const res = await callJson<{ ok: boolean; requiredCapability?: string }>(
          restricted.handlers,
          "open_session",
          { session: "gated", engine: "android" },
        );
        expect(res.ok).toBe(false);
        expect(res.requiredCapability).toBe("byob-attach");
        expect(fakeAdb.readLog()).toEqual([]);
      } finally {
        await restricted.shutdown().catch(() => undefined);
        process.env.BROWX_CAPABILITIES = prevCaps;
      }
    },
    KEYSTONE_TIMEOUT,
  );

  it(
    "opens a fresh Chrome tab, holds cookies_get and navigate under byob_action, drives CDP, and removes adb forward on close",
    async () => {
      clearAndroidEnv();
      fakeAdb.clearLog();
      const session = "chrome-fresh";

      const opened = await callJson<{ ok: boolean }>(handlers, "open_session", {
        session,
        engine: "android",
      });
      expect(opened, JSON.stringify(opened)).toMatchObject({ ok: true });

      // Existing attached-session holds stay armed before approval and reach the operator daemon.
      const askedBefore = asked.length;
      const heldCookie = await callJson<{ ok: boolean; error?: string }>(handlers, "cookies_get", {
        session,
        name: "sid",
      });
      expect(heldCookie.ok).toBe(false);
      expect(heldCookie.error).toMatch(/^policy: /);
      expect(asked.at(-1)).toMatchObject({
        kind: "approval",
        scope: "byob_action",
        tool: "cookies_get",
        session,
      });

      const heldNav = await callJson<{ ok: boolean; error?: string }>(handlers, "navigate", {
        session,
        url: `${baseUrl}/hello`,
      });
      expect(heldNav.ok).toBe(false);
      expect(heldNav.error).toMatch(/^policy: /);
      expect(asked.length).toBe(askedBefore + 2);
      expect(asked.at(-1)).toMatchObject({
        kind: "approval",
        scope: "byob_action",
        tool: "navigate",
        session,
      });

      await callJson(handlers, "approve_actions", { scopes: ["byob_action"], ttlSeconds: 600 });

      const nav = await callJson<{ ok: boolean }>(handlers, "navigate", {
        session,
        url: `${baseUrl}/hello`,
      });
      expect(nav.ok).toBe(true);

      const snap = await callText(handlers, "snapshot", { session });
      expect(snap).toContain("Hello Android Chrome");
      expect(snap).not.toContain("BALANCE-SECRET-99999");
      expect(snap).not.toContain("INCOGNITO-SECRET-77777");

      const found = await callJson<{ candidates: Array<{ selectorHint: string }> }>(
        handlers,
        "find",
        { session, query: "Continue button" },
      );
      expect(found.candidates.length).toBeGreaterThan(0);

      await callJson(handlers, "close_session", { session });

      // Forward removed and fresh tab closed; banking & named tabs remain intact.
      expect(fakeAdb.activeForwards()).toEqual([]);
      const adbLines = fakeAdb.readLogLines();
      expect(
        adbLines.some(
          (l) =>
            l.includes("-s emulator-5554 forward") &&
            l.includes("localabstract:chrome_devtools_remote"),
        ),
      ).toBe(true);
      expect(adbLines.some((l) => l.includes("-s emulator-5554 forward --remove tcp:"))).toBe(true);

      const urlsAfter = await openChromePageUrls();
      expect(urlsAfter).toContain(`${baseUrl}/banking`);
      expect(urlsAfter).toContain(`${baseUrl}/named`);
      expect(urlsAfter).not.toContain(`${baseUrl}/hello`);
    },
    KEYSTONE_TIMEOUT,
  );

  it(
    "opens an incognito context, attaches to an explicitly named tab without closing it, refuses incognito, and never enumerates other tabs",
    async () => {
      clearAndroidEnv();
      // Create an incognito context now so this suite exercises BOTH zero-incognito
      // (previous test) and with-incognito real Chromium states.
      const setupBrowser = await chromium.connectOverCDP(cdpEndpoint);
      try {
        const browserCdp = await setupBrowser.newBrowserCDPSession();
        try {
          const { browserContextId } = await browserCdp.send("Target.createBrowserContext");
          const { targetId } = await browserCdp.send("Target.createTarget", {
            url: `${baseUrl}/incognito`,
            browserContextId,
          });
          incognitoTargetId = targetId;
        } finally {
          await browserCdp.detach().catch(() => undefined);
        }
      } finally {
        await setupBrowser.close();
      }
      try {
        // 1. Explicitly named non-incognito tab attaches and outlives session close.
        process.env.BROWX_ANDROID_TARGET_URL = `${baseUrl}/named`;
        const namedOpen = await callJson<{ ok: boolean }>(handlers, "open_session", {
          session: "named-tab",
          engine: "android",
        });
        expect(namedOpen, JSON.stringify(namedOpen)).toMatchObject({ ok: true });

        const snap = await callText(handlers, "snapshot", { session: "named-tab" });
        expect(snap).toContain("Named Tab Ready");
        expect(snap).not.toContain("BALANCE-SECRET-99999");

        await callJson(handlers, "close_session", { session: "named-tab" });
        expect(fakeAdb.activeForwards()).toEqual([]);
        expect(await openChromePageUrls()).toContain(`${baseUrl}/named`);

        // 2. Explicitly targeting an incognito tab is refused with zero enumeration & forward cleanup.
        clearAndroidEnv();
        process.env.BROWX_ANDROID_TARGET_ID = incognitoTargetId;
        const incogRes = await callJson<{ ok: boolean; error?: string }>(handlers, "open_session", {
          session: "incog-attempt",
          engine: "android",
        });
        expect(incogRes.ok).toBe(false);
        expect(incogRes.error).toContain("android-incognito-refused");
        expect(incogRes.error).not.toContain("/banking");
        expect(incogRes.error).not.toContain("Acme Bank");
        expect(incogRes.error).not.toContain("/named");
        expect(incogRes.error).not.toContain("/incognito");
        expect(fakeAdb.activeForwards()).toEqual([]);

        // 3. Unmatched URL selector refuses without enumerating open tabs & cleans up forward.
        clearAndroidEnv();
        process.env.BROWX_ANDROID_TARGET_URL = `${baseUrl}/missing-tab`;
        const missRes = await callJson<{ ok: boolean; error?: string }>(handlers, "open_session", {
          session: "miss-attempt",
          engine: "android",
        });
        expect(missRes.ok).toBe(false);
        expect(missRes.error).toContain("android-target-not-found");
        expect(missRes.error).not.toContain("/banking");
        expect(missRes.error).not.toContain("Acme Bank");
        expect(missRes.error).not.toContain("/named");
        expect(missRes.error).not.toContain("/incognito");
        expect(fakeAdb.activeForwards()).toEqual([]);
      } finally {
        clearAndroidEnv();
      }
    },
    KEYSTONE_TIMEOUT,
  );

  it(
    "discovers WebView socket via pidof + /proc/net/unix and coexists with android-app on the same serial",
    async () => {
      clearAndroidEnv();
      fakeAdb.clearLog();
      try {
        process.env.BROWX_ANDROID_WEBVIEW_APP = "com.acme.hybrid";

        const nativeOpen = await callJson<{ ok: boolean }>(handlers, "open_session", {
          session: "hybrid-native",
          engine: "android-app",
        });
        expect(nativeOpen, JSON.stringify(nativeOpen)).toMatchObject({ ok: true });

        const wvOpen = await callJson<{ ok: boolean }>(handlers, "open_session", {
          session: "hybrid-wv",
          engine: "android",
        });
        expect(wvOpen, JSON.stringify(wvOpen)).toMatchObject({ ok: true });

        const adbLines = fakeAdb.readLogLines();
        expect(adbLines.some((l) => l.includes("shell pidof 'com.acme.hybrid'"))).toBe(true);
        expect(adbLines.some((l) => l.includes("shell cat /proc/net/unix"))).toBe(true);
        expect(adbLines.some((l) => l.includes("localabstract:webview_devtools_remote_4242"))).toBe(
          true,
        );

        await callJson(handlers, "close_session", { session: "hybrid-wv" });
        await callJson(handlers, "close_session", { session: "hybrid-native" });
        expect(fakeAdb.activeForwards()).toEqual([]);
      } finally {
        clearAndroidEnv();
      }
    },
    KEYSTONE_TIMEOUT,
  );

  it(
    "enforces physical-device allowlist, G5 foreground fence, and serial masking before forwarding",
    async () => {
      clearAndroidEnv();
      const PHONE_SERIAL = "ZY223PHONE";
      try {
        fakeAdb.update({
          devices: [{ serial: PHONE_SERIAL, state: "device" }],
          foreground: null,
        });
        fakeAdb.clearLog();

        // 1. Un-allowlisted physical phone refused before any forward; serial never echoed.
        const noAllow = await callJson<{ ok: boolean; error?: string }>(handlers, "open_session", {
          session: "phone-unlisted",
          engine: "android",
        });
        expect(noAllow.ok).toBe(false);
        expect(noAllow.error).toContain("android-device-not-allowlisted");
        expect(noAllow.error).not.toContain(PHONE_SERIAL);
        expect(fakeAdb.readLogLines().some((l) => l.includes("forward"))).toBe(false);

        // 2. Allowlisted phone while locked refused by G5 foreground fence before any forward.
        process.env.BROWX_ANDROID_DEVICE_ALLOWLIST = PHONE_SERIAL;
        fakeAdb.clearLog();
        const locked = await callJson<{ ok: boolean; error?: string }>(handlers, "open_session", {
          session: "phone-locked",
          engine: "android",
        });
        expect(locked.ok).toBe(false);
        expect(locked.error).toContain("android-device-foreground-not-allowed");
        expect(locked.error).not.toContain(PHONE_SERIAL);
        expect(fakeAdb.readLogLines().some((l) => l.includes("forward"))).toBe(false);

        // 3. Allowlisted phone with Chrome frontmost attaches and removes forward on close.
        fakeAdb.update({
          foreground: "com.android.chrome/org.chromium.chrome.browser.ChromeTabbedActivity",
        });
        const okPhone = await callJson<{ ok: boolean; error?: string }>(handlers, "open_session", {
          session: "phone-chrome",
          engine: "android",
        });
        expect(okPhone, JSON.stringify(okPhone)).toMatchObject({ ok: true });
        await callJson(handlers, "close_session", { session: "phone-chrome" });
        expect(fakeAdb.activeForwards()).toEqual([]);
      } finally {
        clearAndroidEnv();
        fakeAdb.update({
          devices: [{ serial: "emulator-5554", state: "device" }],
          foreground: "com.acme.hybrid/.MainActivity",
        });
      }
    },
    KEYSTONE_TIMEOUT,
  );
});
