// Keystone for blind secret typing on `ios-app` (RFC 0019), through the real MCP
// tool handlers, a stand-in `xcrun` and a local WebDriverAgent stand-in that
// records every request path and body.
//
// What it proves with a canary secret built at runtime:
//   - a `<NAME>` fill into a SecureTextField types the value only in the bodies
//     of `/wda/keys` requests, in chunks of at most 16 characters, and nowhere
//     else: no request URL, no other request body, no `xcrun` argument, no
//     server log line and no tool result holds it;
//   - focus leaving the field after the first chunk stops the fill with
//     `native-secret-focus-lost`, and no later chunk is sent;
//   - another app coming to the front after the scope gate (while a confirm
//     prompt would wait) stops the fill with `native-secret-focus-lost` before
//     the field is tapped;
//   - a WebDriverAgent refusal that echoes the typed text reaches the agent
//     with no part of the value in it;
//   - the field gate, the literal refusal and `press` stay closed, and the
//     sixth fill inside 60 seconds refuses with `native-secret-rate-limited`.
//
// What it does not prove: that a real WebDriverAgent types into a real
// SecureTextField, or what WebDriverAgent itself logs on the device. Those
// need a simulator and a phone.

import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "../../src/server.js";
import { gatedDescribe, hostGate } from "./keystone-gate.js";
import { createFakeXcrun, type FakeXcrunHandle } from "./support/fake-xcrun.js";

const describePosix = gatedDescribe(
  hostGate(process.platform !== "win32", "the xcrun stand-in is a POSIX script"),
);

const IOS_APP = "com.acme.ios";
const OTHER_APP = "com.other.ios";
const WDA_SESSION = "wda-secret-1";

/** 40 characters, built from pieces so no credential literal sits in the file. */
const CANARY = ["CANARY", "-9x7kQ", "-2026"].join("").padEnd(40, "z");

interface WdaRequest {
  method: string;
  url: string;
  body: string;
}

interface FakeWda {
  url: string;
  requests: WdaRequest[];
  /** Drop focus from the password field after this many `/wda/keys` calls. */
  dropFocusAfterKeys: number | undefined;
  /** Answer `/wda/keys` with an error whose message echoes the typed text. */
  echoKeysError: boolean;
  /** From this `/wda/activeAppInfo` read on (1-based, counted over `requests`),
   *  report another app in front. */
  otherAppFromRead: number | undefined;
  reset(): void;
  keyBodies(): string[];
  close(): Promise<void>;
}

async function startFakeWda(): Promise<FakeWda> {
  let focused = false;
  let keysCalls = 0;
  const state: FakeWda = {
    url: "",
    requests: [],
    dropFocusAfterKeys: undefined,
    echoKeysError: false,
    otherAppFromRead: undefined,
    reset() {
      state.requests.length = 0;
      state.dropFocusAfterKeys = undefined;
      state.echoKeysError = false;
      state.otherAppFromRead = undefined;
      focused = false;
      keysCalls = 0;
    },
    keyBodies: () => state.requests.filter((r) => r.url.endsWith("/wda/keys")).map((r) => r.body),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
  const source = (): unknown => ({
    type: "XCUIElementTypeApplication",
    name: "Acme",
    label: "Acme",
    rect: { x: 0, y: 0, width: 393, height: 852 },
    isEnabled: "true",
    isVisible: "1",
    children: [
      {
        type: "XCUIElementTypeTextField",
        rawIdentifier: "login-user",
        name: "login-user",
        label: "User",
        rect: { x: 20, y: 100, width: 353, height: 44 },
        isEnabled: "true",
        isVisible: "1",
        children: [],
      },
      {
        type: "XCUIElementTypeSecureTextField",
        rawIdentifier: "login-password",
        name: "login-password",
        label: "Password",
        rect: { x: 20, y: 200, width: 353, height: 44 },
        isEnabled: "true",
        isVisible: "1",
        isFocused: focused ? "1" : "0",
        children: [],
      },
    ],
  });
  const server: HttpServer = createHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const url = req.url ?? "";
      const body = Buffer.concat(chunks).toString();
      state.requests.push({ method: req.method ?? "", url, body });
      res.setHeader("content-type", "application/json");
      const reply = (value: unknown): void => {
        res.end(JSON.stringify({ value }));
      };
      if (url === "/status") return reply({ ready: true });
      if (req.method === "POST" && url === "/session") {
        return res.end(
          JSON.stringify({ sessionId: WDA_SESSION, value: { sessionId: WDA_SESSION } }),
        );
      }
      if (url.endsWith("/source?format=json")) return reply(source());
      if (url.endsWith("/wda/activeAppInfo")) {
        const read = state.requests.filter((r) => r.url.endsWith("/wda/activeAppInfo")).length;
        if (state.otherAppFromRead !== undefined && read >= state.otherAppFromRead) {
          return reply({ bundleId: OTHER_APP, pid: 8765, name: "Other" });
        }
        return reply({ bundleId: IOS_APP, pid: 4321, name: "Acme" });
      }
      if (url.endsWith("/wda/tap/0")) {
        const at = JSON.parse(body) as { y: number };
        focused = at.y >= 200 && at.y <= 244;
        return reply(null);
      }
      if (url.endsWith("/wda/keys")) {
        keysCalls++;
        if (state.echoKeysError) {
          res.statusCode = 500;
          return reply({ error: "unknown error", message: `could not type ${typedText(body)}` });
        }
        if (state.dropFocusAfterKeys !== undefined && keysCalls >= state.dropFocusAfterKeys) {
          focused = false;
        }
        return reply(null);
      }
      return reply(null);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  state.url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return state;
}

/** The characters a `/wda/keys` body carries, joined back into text. */
function typedText(body: string): string {
  return (JSON.parse(body) as { value: string[] }).value.join("");
}

describePosix("ios-app blind secret typing keystone (native-secrets on)", () => {
  let fakeXcrun: FakeXcrunHandle;
  let wda: FakeWda;
  let workspace: string;
  let server: Awaited<ReturnType<typeof createServer>>;
  const stderr: string[] = [];
  const savedEnv: Record<string, string | undefined> = {};
  const leakForms = [
    CANARY,
    encodeURIComponent(CANARY),
    Buffer.from(CANARY).toString("base64"),
    CANARY.slice(0, 16),
    CANARY.slice(16, 32),
  ];

  beforeAll(async () => {
    for (const k of Object.keys(process.env)) {
      if (k.startsWith("BROWX_") && k !== "BROWX_CHANNEL") {
        savedEnv[k] = process.env[k];
        delete process.env[k];
      }
    }
    wda = await startFakeWda();
    fakeXcrun = createFakeXcrun({ udid: "SIM-UDID-5150-6060" });
    fakeXcrun.installOnPath();
    workspace = mkdtempSync(join(tmpdir(), "browx-ios-secrets-ks-"));
    process.env.BROWX_WORKSPACE = workspace;
    process.env.BROWX_CAPABILITIES =
      "read,navigation,action,human,native-device,secrets,native-secrets";
    process.env.BROWX_NATIVE_SECRET_NAMES = "APP_PASSWORD";
    process.env.BROWX_IOS_APP_ID = IOS_APP;
    process.env.BROWX_IOS_WDA_URL = wda.url;
    // Every server log line, kept so the leak check can read it.
    const write = process.stderr.write.bind(process.stderr) as (...a: unknown[]) => boolean;
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown, ...rest: unknown[]) => {
      stderr.push(String(chunk));
      return write(chunk, ...rest);
    });
    server = await createServer({ headless: true });
  });

  afterEach(() => {
    wda.reset();
  });

  afterAll(async () => {
    await server?.shutdown().catch(() => undefined);
    vi.restoreAllMocks();
    fakeXcrun?.cleanup();
    await wda?.close();
    for (const k of Object.keys(process.env)) {
      if (k.startsWith("BROWX_") && k !== "BROWX_CHANNEL") delete process.env[k];
    }
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v !== undefined) process.env[k] = v;
    }
    if (workspace) rmSync(workspace, { recursive: true, force: true });
  });

  async function call(
    tool: string,
    args: Record<string, unknown>,
  ): Promise<{ raw: string; body: { ok?: boolean; error?: string; warnings?: string[] } }> {
    const res = await server.handlers[tool]!(args);
    const raw = (res.content[0] as { text: string }).text;
    return { raw, body: JSON.parse(raw) as { ok?: boolean; error?: string } };
  }

  /** Open a session and register the canary scoped to the app under test. */
  async function openWithSecret(session: string): Promise<void> {
    const opened = await call("open_session", { session, engine: "ios-app" });
    expect(opened.body.ok, opened.raw).toBe(true);
    const reg = await call("register_secret", {
      session,
      name: "APP_PASSWORD",
      value: CANARY,
      scope: `app://${IOS_APP}`,
    });
    expect(reg.body.ok, reg.raw).toBe(true);
    wda.requests.length = 0;
  }

  const fill = (session: string, selector: string, value: string) =>
    call("fill", { session, selector, value });

  /** No form of the canary in any WebDriverAgent URL, any body other than a
   *  `/wda/keys` body, any `xcrun` argument, any log line or any raw result. */
  function expectNoLeak(raws: string[]): void {
    const urls = wda.requests.map((r) => r.url).join("\n");
    const otherBodies = wda.requests
      .filter((r) => !r.url.endsWith("/wda/keys"))
      .map((r) => r.body)
      .join("\n");
    const sinks = {
      urls,
      otherBodies,
      xcrun: fakeXcrun.readLogLines().join("\n"),
      stderr: stderr.join(""),
      results: raws.join("\n"),
    };
    for (const [sink, text] of Object.entries(sinks)) {
      for (const form of leakForms)
        expect(text.includes(form), `${sink} holds the canary`).toBe(false);
    }
  }

  it("types the value only in /wda/keys bodies, in chunks of at most 16 characters", async () => {
    const session = "ios-secret-typed";
    await openWithSecret(session);
    const res = await fill(session, "~login-password", "<APP_PASSWORD>");
    expect(res.body.ok, res.raw).toBe(true);
    const bodies = wda.keyBodies();
    expect(bodies.map((b) => typedText(b).length)).toEqual([16, 16, 8]);
    expect(bodies.map(typedText).join("")).toBe(CANARY);
    for (const r of wda.requests.filter((q) => q.url.endsWith("/wda/keys"))) {
      expect(r.method).toBe("POST");
      expect(r.url).toBe(`/session/${WDA_SESSION}/wda/keys`);
    }
    expect(wda.requests.some((r) => r.url.endsWith("/value"))).toBe(false);
    expectNoLeak([res.raw]);
    await call("close_session", { session });
  });

  it("stops at native-secret-focus-lost when focus leaves after the first chunk", async () => {
    const session = "ios-secret-focus";
    await openWithSecret(session);
    wda.dropFocusAfterKeys = 1;
    const res = await fill(session, "~login-password", "<APP_PASSWORD>");
    expect(res.body.ok).toBe(false);
    expect(res.body.error).toMatch(/^native-secret-focus-lost:/);
    expect(wda.keyBodies()).toHaveLength(1);
    expectNoLeak([res.raw]);
    await call("close_session", { session });
  });

  it("does not tap the field when another app comes to the front during the confirm wait", async () => {
    const session = "ios-secret-front";
    await openWithSecret(session);
    // A clean fill first, to count the foreground reads up to the tap: the last
    // of them is the pre-tap fence, every earlier one precedes the confirm.
    const clean = await fill(session, "~login-password", "<APP_PASSWORD>");
    expect(clean.body.ok, clean.raw).toBe(true);
    const tapAt = wda.requests.findIndex((r) => r.url.endsWith("/wda/tap/0"));
    expect(tapAt).toBeGreaterThan(0);
    const readsToTap = wda.requests
      .slice(0, tapAt)
      .filter((r) => r.url.endsWith("/wda/activeAppInfo")).length;
    expect(readsToTap).toBeGreaterThanOrEqual(2);

    wda.requests.length = 0;
    wda.otherAppFromRead = readsToTap;
    const res = await fill(session, "~login-password", "<APP_PASSWORD>");
    expect(res.body.ok).toBe(false);
    expect(res.body.error).toMatch(/^native-secret-focus-lost: .*nothing was sent/);
    expect(wda.requests.some((r) => r.url.endsWith("/wda/tap/0"))).toBe(false);
    expect(wda.keyBodies()).toEqual([]);
    expectNoLeak([clean.raw, res.raw]);
    await call("close_session", { session });
  });

  it("keeps a WebDriverAgent reply that echoes the typed text out of the result", async () => {
    const session = "ios-secret-echo";
    await openWithSecret(session);
    wda.echoKeysError = true;
    const res = await fill(session, "~login-password", "<APP_PASSWORD>");
    expect(res.body.ok).toBe(false);
    expect(res.body.error).toMatch(/^wda-error \[unknown error\]: /);
    expect(res.body.error).toContain("does not retry");
    expect(wda.keyBodies()).toHaveLength(1);
    expectNoLeak([res.raw]);
    await call("close_session", { session });
  });

  it("keeps the field gate, the literal refusal and press closed, and caps fills at 5 a minute", async () => {
    const session = "ios-secret-gates";
    await openWithSecret(session);
    const raws: string[] = [];
    const plain = await fill(session, "~login-user", "<APP_PASSWORD>");
    raws.push(plain.raw);
    expect(plain.body.error).toMatch(/^native-secret-non-secure-field:/);
    const literal = await fill(session, "~login-password", "plain-text-1");
    raws.push(literal.raw);
    expect(literal.body.error).toMatch(/^ios-secure-field:/);
    const press = await call("press", { session, key: "<APP_PASSWORD>" });
    raws.push(press.raw);
    expect(press.body.error).toMatch(/^native-secret-press-unsupported:/);
    expect(wda.keyBodies()).toEqual([]);

    for (let i = 0; i < 5; i++) {
      const ok = await fill(session, "~login-password", "<APP_PASSWORD>");
      raws.push(ok.raw);
      expect(ok.body.ok, ok.raw).toBe(true);
    }
    const sent = wda.keyBodies().length;
    const sixth = await fill(session, "~login-password", "<APP_PASSWORD>");
    raws.push(sixth.raw);
    expect(sixth.body.error).toMatch(/^native-secret-rate-limited:/);
    expect(wda.keyBodies()).toHaveLength(sent);
    expectNoLeak(raws);
    await call("close_session", { session });
  });
});
