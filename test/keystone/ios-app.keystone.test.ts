// ios-app keystone — RFC 0008's first native-app engine, driven end to end
// through the real MCP tool handlers.
//
// WHAT IS REAL AND WHAT IS FAKED, stated up front because the distinction is the
// whole value of this file:
//
//   REAL — `xcrun simctl` against a real iOS Simulator on this machine. The boot,
//   the boot-completion wait, the app launch, the PNG screenshot and the
//   terminate all run. If the simulator is absent, every describe here skips
//   cleanly, the way the android and safari keystones skip on a missing device.
//
//   FAKED — WebDriverAgent. It is an Xcode project the OPERATOR builds and runs;
//   browxai does not bundle, build or fetch it, and a machine without one cannot
//   read an XCUITest hierarchy at all. So this file stands a small HTTP server in
//   its place, serving a fixed hierarchy at the endpoints `WdaClient` calls. What
//   that proves is the whole browxai stack above the transport: the engine
//   registration, the session build, the substrate bundle, ref minting, ref
//   re-resolution, the action verbs and the tool handlers. What it does NOT prove
//   is that a real WebDriverAgent answers those endpoints with these shapes. That
//   claim needs a WebDriverAgent build and it is NOT made here.
//
//   ALWAYS — the capability gate. `native-device` is off by default, and the
//   refusal at session creation needs no simulator, so it runs everywhere.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createServer as createHttpServer, type Server } from "node:http";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { createServer } from "../../src/server.js";
import { IosSimulator, listSimulators } from "../../src/engine/adapters/ios/simulator.js";
import { pngSize } from "../../src/page/native-png-crop.js";
import { waitFor } from "./fixture.js";
import { gatedDescribe, hostGate } from "./keystone-gate.js";

type Handlers = Awaited<ReturnType<typeof createServer>>["handlers"];

const KEYSTONE_TIMEOUT = 180_000;

/** An app on every iOS runtime, so the lifecycle assertions need no build. */
const SYSTEM_APP = "com.apple.Preferences";

/** A real, available iOS simulator on this machine? Probed synchronously at
 *  module load, the same honest device-gate the android keystone uses. */
const simulator = (() => {
  if (process.platform !== "darwin") return null;
  try {
    execFileSync("xcode-select", ["-p"], { timeout: 5000, stdio: "ignore" });
    const out = execFileSync("xcrun", ["simctl", "list", "devices", "--json"], {
      timeout: 20_000,
      encoding: "utf8",
      maxBuffer: 8 * 1024 * 1024,
    });
    const devices = JSON.parse(out) as {
      devices?: Record<string, Array<{ udid?: string; name?: string; isAvailable?: boolean }>>;
    };
    for (const [runtime, rows] of Object.entries(devices.devices ?? {})) {
      if (!/SimRuntime\.iOS-/.test(runtime)) continue;
      const row = rows.find((r) => r.isAvailable !== false && r.udid);
      if (row?.udid) return { udid: row.udid, name: row.name ?? "" };
    }
    return null;
  } catch {
    return null;
  }
})();
const describeSim = gatedDescribe(
  hostGate(simulator !== null, "no available iOS simulator (needs macOS with Xcode)"),
);

// ─── the fake WebDriverAgent ──────────────────────────────────────────────────

/** The hierarchy the fake serves. `submitY` moves the identified button, which is
 *  what the re-resolution assertion needs: a ref minted at one position must
 *  resolve at the other. */
function sourceTree(submitY: number): unknown {
  return {
    type: "XCUIElementTypeApplication",
    name: "Preferences",
    label: "Preferences",
    rect: { x: 0, y: 0, width: 393, height: 852 },
    isEnabled: "true",
    isVisible: "1",
    children: [
      {
        type: "XCUIElementTypeStaticText",
        name: "Checkout",
        label: "Checkout",
        rect: { x: 20, y: 80, width: 200, height: 24 },
        isEnabled: "true",
        isVisible: "1",
        children: [],
      },
      {
        type: "XCUIElementTypeSecureTextField",
        rawIdentifier: "checkout-pin",
        name: "checkout-pin",
        label: "Security PIN",
        value: "987654",
        placeholderValue: "Enter PIN",
        rect: { x: 20, y: 200, width: 353, height: 44 },
        isEnabled: "true",
        isVisible: "1",
        children: [],
      },
      {
        type: "XCUIElementTypeButton",
        rawIdentifier: "checkout-submit",
        name: "checkout-submit",
        label: "Pay now",
        rect: { x: 20, y: submitY, width: 353, height: 48 },
        isEnabled: "true",
        isVisible: "1",
        children: [],
      },
    ],
  };
}

interface FakeWda {
  url: string;
  taps: Array<{ x: number; y: number }>;
  pinches: Array<{ scale: number; velocity: number }>;
  setValues: string[];
  keys: string[];
  setSubmitY(y: number): void;
  close(): Promise<void>;
}

async function startFakeWda(): Promise<FakeWda> {
  const taps: Array<{ x: number; y: number }> = [];
  const pinches: Array<{ scale: number; velocity: number }> = [];
  const setValues: string[] = [];
  const keys: string[] = [];
  let submitY = 700;
  const server: Server = createHttpServer((req, res) => {
    const url = req.url ?? "";
    const body: unknown[] = [];
    req.on("data", (c) => body.push(c));
    req.on("end", () => {
      const text = Buffer.concat(body as Buffer[]).toString();
      res.setHeader("content-type", "application/json");
      if (url === "/status") return res.end(JSON.stringify({ value: { ready: true } }));
      if (url === "/session") {
        return res.end(JSON.stringify({ value: { sessionId: "WDA-1" }, sessionId: "WDA-1" }));
      }
      if (url.includes("/source")) {
        return res.end(JSON.stringify({ value: sourceTree(submitY) }));
      }
      if (url.includes("/wda/activeAppInfo")) {
        return res.end(
          JSON.stringify({ value: { bundleId: SYSTEM_APP, name: "Preferences", pid: 1 } }),
        );
      }
      if (url.includes("/wda/tap")) {
        taps.push(JSON.parse(text) as { x: number; y: number });
        return res.end(JSON.stringify({ value: null }));
      }
      if (url.includes("/wda/keys")) {
        keys.push(text);
        return res.end(JSON.stringify({ value: null }));
      }
      // Pinch is served only under `/wda/element/:id/pinch`. The plain
      // `/element/:id/pinch` answers "unknown command", as a real WebDriverAgent
      // does, so a client posting to the wrong route fails here as it would on a
      // device.
      const pinch = /\/session\/[^/]+\/(wda\/)?element\/[^/]+\/pinch$/.exec(url);
      if (pinch) {
        if (!pinch[1]) {
          res.statusCode = 404;
          return res.end(
            JSON.stringify({
              value: { error: "unknown command", message: "Unhandled endpoint", traceback: "" },
            }),
          );
        }
        pinches.push(JSON.parse(text) as { scale: number; velocity: number });
        return res.end(JSON.stringify({ value: null }));
      }
      if (url.includes("/value")) {
        setValues.push(text);
        return res.end(JSON.stringify({ value: null }));
      }
      if (url.includes("/element")) {
        return res.end(JSON.stringify({ value: { "element-6066-11e4-a52e-4f735466cecf": "E1" } }));
      }
      return res.end(JSON.stringify({ value: null }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    taps,
    pinches,
    setValues,
    keys,
    setSubmitY: (y) => {
      submitY = y;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function makeFixturePng(width: number, height: number): Buffer {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    for (let x = 0; x < width; x++) {
      const o = y * (stride + 1) + 1 + x * 4;
      raw[o] = x % 256;
      raw[o + 1] = y % 256;
      raw[o + 2] = 64;
      raw[o + 3] = 255;
    }
  }
  const makeChunk = (type: string, body: Buffer): Buffer => {
    const out = Buffer.alloc(12 + body.length);
    out.writeUInt32BE(body.length, 0);
    out.write(type, 4, "ascii");
    body.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + body.length)), 8 + body.length);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.writeUInt8(8, 8);
  ihdr.writeUInt8(6, 9);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    makeChunk("IHDR", ihdr),
    makeChunk("IDAT", deflateSync(raw)),
    makeChunk("IEND", Buffer.alloc(0)),
  ]);
}

// ─── shared server harness ────────────────────────────────────────────────────

let server: Awaited<ReturnType<typeof createServer>>;
let handlers: Handlers;
let wda: FakeWda;
let workspace: string;
const savedEnv: Record<string, string | undefined> = {};

function clearBrowxEnv(): void {
  for (const k of Object.keys(process.env)) {
    if (k.startsWith("BROWX_") && k !== "BROWX_CHANNEL") {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
  }
}

function restoreEnv(): void {
  for (const k of Object.keys(process.env))
    if (k.startsWith("BROWX_") && k !== "BROWX_CHANNEL") delete process.env[k];
  for (const [k, v] of Object.entries(savedEnv)) if (v !== undefined) process.env[k] = v;
}

async function callJson<T = Record<string, unknown>>(
  name: string,
  args: Record<string, unknown>,
): Promise<T> {
  const fn = handlers[name];
  if (!fn) throw new Error(`ios keystone: no handler "${name}"`);
  const res = await fn(args);
  return JSON.parse((res.content[0] as { text: string }).text) as T;
}

// ─── the capability gate: no simulator needed ─────────────────────────────────

describe("ios-app keystone — the native-device capability gate", () => {
  it(
    "refuses to open an ios-app session when `native-device` is not granted",
    async () => {
      clearBrowxEnv();
      const ws = mkdtempSync(join(tmpdir(), "browx-ios-gate-"));
      process.env.BROWX_WORKSPACE = ws;
      // The DEFAULT set. Not naming `native-device` is the point.
      process.env.BROWX_CAPABILITIES = "read,navigation,action,human";
      const gated = await createServer({ browserType: "ios-app" });
      try {
        const opened = await gated.handlers
          .open_session({ session: "ios-gated" })
          .then(
            (r) =>
              JSON.parse((r.content[0] as { text: string }).text) as {
                ok?: boolean;
                requiredCapability?: string;
              },
          )
          .catch((err: unknown) => ({ ok: false, error: String(err) }));
        expect(opened.ok, JSON.stringify(opened)).not.toBe(true);
        expect(opened).toMatchObject({ requiredCapability: "native-device" });
        expect(JSON.stringify(opened)).toMatch(/native-device/);
        // And it refuses at SESSION CREATION, so nothing was booted, installed or
        // launched before the gate ran.
        expect(JSON.stringify(opened)).toMatch(/capability-required/);
      } finally {
        await gated.shutdown().catch(() => undefined);
        rmSync(ws, { recursive: true, force: true });
        restoreEnv();
      }
    },
    KEYSTONE_TIMEOUT,
  );

  it(
    "refuses a device-target session with no allowlist, before simctl runs",
    async () => {
      clearBrowxEnv();
      const ws = mkdtempSync(join(tmpdir(), "browx-ios-device-"));
      process.env.BROWX_WORKSPACE = ws;
      process.env.BROWX_CAPABILITIES = "read,navigation,action,human,native-device";
      process.env.BROWX_IOS_TARGET = "device";
      process.env.BROWX_IOS_APP_ID = SYSTEM_APP;
      const server = await createServer({ browserType: "ios-app" });
      try {
        const opened = await server.handlers
          .open_session({ session: "ios-device" })
          .then((r) => JSON.parse((r.content[0] as { text: string }).text) as { ok?: boolean })
          .catch((err: unknown) => ({ ok: false, error: String(err) }));
        expect(opened.ok, JSON.stringify(opened)).not.toBe(true);
        expect(JSON.stringify(opened)).toMatch(/ios-device-not-allowlisted/);
      } finally {
        await server.shutdown().catch(() => undefined);
        rmSync(ws, { recursive: true, force: true });
        restoreEnv();
      }
    },
    KEYSTONE_TIMEOUT,
  );
});

// ─── the simulator lifecycle: real simctl ─────────────────────────────────────

describeSim("ios-app keystone — real simulator lifecycle through simctl", () => {
  it(
    "lists, boots, launches, screenshots and terminates on a REAL simulator",
    async () => {
      const devices = await listSimulators();
      expect(devices.length, "simctl listed no iOS simulators").toBeGreaterThan(0);
      expect(devices.every((d) => d.platform === "ios")).toBe(true);

      const sim = new IosSimulator(simulator!.udid);
      await sim.boot();
      const booted = (await listSimulators()).find((d) => d.id === simulator!.udid);
      expect(booted?.state, "the device reports itself booted after bootstatus").toBe("booted");

      // Idempotent: booting a booted device is success, not an error.
      await sim.boot();

      const apps = await sim.listApps();
      expect(apps.map((a) => a.bundleId)).toContain(SYSTEM_APP);

      const launched = await sim.launch(SYSTEM_APP);
      expect(launched.bundleId).toBe(SYSTEM_APP);
      expect(launched.pid, "simctl launch reported no pid").toBeGreaterThan(0);

      const png = await sim.screenshot();
      // A real PNG, not an empty buffer: the 8-byte signature plus real bytes.
      expect(png.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
      expect(png.length).toBeGreaterThan(10_000);

      await sim.terminate(SYSTEM_APP);
    },
    KEYSTONE_TIMEOUT,
  );
});

// ─── the full tool surface: real simctl, faked WebDriverAgent ─────────────────

describeSim("ios-app keystone — the tool surface over a faked WebDriverAgent", () => {
  const SESSION = "ios-main";

  beforeAll(async () => {
    if (!simulator) return;
    clearBrowxEnv();
    workspace = mkdtempSync(join(tmpdir(), "browx-ios-keystone-"));
    process.env.BROWX_WORKSPACE = workspace;
    process.env.BROWX_CAPABILITIES = "read,navigation,action,human,native-device";
    wda = await startFakeWda();
    process.env.BROWX_IOS_DEVICE = simulator.udid;
    process.env.BROWX_IOS_APP_ID = SYSTEM_APP;
    process.env.BROWX_IOS_WDA_URL = wda.url;
    server = await createServer({ browserType: "ios-app" });
    handlers = server.handlers;
  }, KEYSTONE_TIMEOUT);

  afterAll(async () => {
    if (!simulator) return;
    await server?.shutdown().catch(() => undefined);
    await wda?.close().catch(() => undefined);
    if (workspace) rmSync(workspace, { recursive: true, force: true });
    restoreEnv();
  }, KEYSTONE_TIMEOUT);

  it(
    "opens a session tagged engine:ios-app with an app:// target, and snapshot renders the XCUITest hierarchy as role/name/[ref=eN]",
    async () => {
      const opened = await callJson<{ ok: boolean }>("open_session", { session: SESSION });
      expect(opened.ok, JSON.stringify(opened)).toBe(true);
      const listed = await callJson<{
        sessions: Array<{ id: string; engine: string; url: string }>;
      }>("list_sessions", {});
      const row = listed.sessions.find((s) => s.id === SESSION);
      expect(row?.engine).toBe("ios-app");
      // The TargetSubstrate's `app://` scope, which is also what the secret-scope
      // containment check reads.
      expect(row?.url).toContain(`app://${SYSTEM_APP}`);

      const res = await handlers.snapshot({ session: SESSION });
      const text = (res.content[0] as { text: string }).text;
      expect(text).toMatch(/button/);
      expect(text).toMatch(/Pay now/);
      expect(text).toMatch(/\[ref=e\d+\]/);
      // The identifier reaches the agent as a tier-1 selector naming its source.
      expect(text).toMatch(/checkout-submit/);
      // SecureTextField value is scrubbed to <secure> and never leaks raw WDA values.
      expect(text).toContain("<secure>");
      expect(text).not.toContain("987654");
    },
    KEYSTONE_TIMEOUT,
  );

  it(
    "screenshot returns a REAL simulator frame and supports region and element crops",
    async () => {
      // simctl, not the fake: this image is a genuine photograph of the booted
      // device, whatever the faked hierarchy says.
      const res = await handlers.screenshot({ session: SESSION });
      const image = res.content.find((c) => (c as { type: string }).type === "image") as
        { type: string; data: string; mimeType: string } | undefined;
      expect(image, JSON.stringify(res.content).slice(0, 300)).toBeTruthy();
      expect(image!.mimeType).toBe("image/png");
      const fullBuf = Buffer.from(image!.data, "base64");
      expect(fullBuf.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
      const fullSize = pngSize(fullBuf);

      const regionRes = await handlers.screenshot_region({
        session: SESSION,
        box: { x: 10, y: 10, width: 120, height: 80 },
      });
      const regionImg = regionRes.content.find((c) => (c as { type: string }).type === "image") as
        { type: string; data: string; mimeType: string } | undefined;
      expect(regionImg, JSON.stringify(regionRes.content).slice(0, 300)).toBeTruthy();
      expect(pngSize(Buffer.from(regionImg!.data, "base64"))).toEqual({ width: 120, height: 80 });

      const elRes = await handlers.screenshot({
        session: SESSION,
        selector: "~checkout-submit",
      });
      const elImg = elRes.content.find((c) => (c as { type: string }).type === "image") as
        { type: string; data: string; mimeType: string } | undefined;
      expect(elImg, JSON.stringify(elRes.content).slice(0, 300)).toBeTruthy();
      const elSize = pngSize(Buffer.from(elImg!.data, "base64"));
      expect(elSize.width).toBeGreaterThan(0);
      expect(elSize.height).toBeGreaterThan(0);
      expect(elSize.height).toBeLessThan(fullSize.height);
    },
    KEYSTONE_TIMEOUT,
  );

  it(
    "refuses fill on a SecureTextField with ios-secure-field and dispatches zero writes",
    async () => {
      const beforeValues = wda.setValues.length;
      const beforeTaps = wda.taps.length;
      const beforeKeys = wda.keys.length;
      const filled = await callJson<{ ok: boolean; error?: string }>("fill", {
        session: SESSION,
        selector: "~checkout-pin",
        value: "123456",
      });
      expect(filled.ok, JSON.stringify(filled)).toBe(false);
      expect(filled.error).toMatch(/^ios-secure-field:/);
      expect(JSON.stringify(filled)).not.toContain("123456");
      expect(wda.setValues.length).toBe(beforeValues);
      expect(wda.taps.length).toBe(beforeTaps);
      expect(wda.keys.length).toBe(beforeKeys);
    },
    KEYSTONE_TIMEOUT,
  );

  it(
    "gesture_pinch posts to the /wda/element pinch route, the one a real WebDriverAgent serves",
    async () => {
      const pinched = await callJson<{ ok: boolean; error?: string }>("gesture_pinch", {
        session: SESSION,
        coords: { x: 200, y: 400 },
        scale: 2,
      });
      expect(pinched.error, "the stand-in answers the plain /element pinch route with 404").toBe(
        undefined,
      );
      expect(pinched.ok).toBe(true);
      expect(wda.pinches).toEqual([{ scale: 2, velocity: 1 }]);
    },
    KEYSTONE_TIMEOUT,
  );

  it(
    "gesture_swipe dispatches, and the three CDP-deep tools structured-refuse",
    async () => {
      const swiped = await callJson<{ ok: boolean; error?: string }>("gesture_swipe", {
        session: SESSION,
        from: { x: 200, y: 700 },
        to: { x: 200, y: 200 },
      });
      expect(
        swiped.error,
        "gesture_swipe must reach the substrate on a deep:false engine",
      ).toBeUndefined();
      expect(swiped.ok).toBe(true);
      // deep:false ⇒ the CDP-hard family refuses through the existing gate, with
      // no per-engine edit.
      for (const tool of ["perf_start", "heap_snapshot"]) {
        const refused = await callJson<{ ok: boolean; error?: string }>(tool, { session: SESSION });
        expect(refused.ok).toBe(false);
        expect(refused.error).toMatch(/not supported on the "ios-app" engine/);
      }
    },
    KEYSTONE_TIMEOUT,
  );
});

// ─── POSIX stand-in xcrun + faked WDA: runs in Linux CI without Xcode ────────

const describePosix = gatedDescribe(
  hostGate(process.platform !== "win32", "the xcrun stand-in is a POSIX shell script"),
);

describePosix("ios-app keystone (POSIX stand-in xcrun + faked WDA): crops and secure scrub", () => {
  const SESSION = "ios-posix";
  let posixServer: Awaited<ReturnType<typeof createServer>>;
  let posixHandlers: Handlers;
  let posixWda: FakeWda;
  let posixWorkspace: string;
  let fakeBinDir: string;
  let spawnLogPath: string;
  let recordReadyPath: string;
  let savedPath: string | undefined;
  const savedPosixEnv: Record<string, string | undefined> = {};
  const IOS_SECRET = "ios-live-secret-554433";

  beforeAll(async () => {
    for (const k of Object.keys(process.env)) {
      if (k.startsWith("BROWX_") && k !== "BROWX_CHANNEL") {
        savedPosixEnv[k] = process.env[k];
        delete process.env[k];
      }
    }
    fakeBinDir = mkdtempSync(join(tmpdir(), "browx-ios-xcrun-"));
    const devicesJson = join(fakeBinDir, "devices.json");
    writeFileSync(
      devicesJson,
      JSON.stringify({
        devices: {
          "com.apple.CoreSimulator.SimRuntime.iOS-18-0": [
            {
              udid: "SIM-FAKE-1",
              name: "iPhone 16",
              state: "Booted",
              isAvailable: true,
            },
          ],
        },
      }),
    );
    // 2x Retina PNG matching sourceTree root rect {0, 0, 393, 852}.
    const fixturePng = join(fakeBinDir, "screen.png");
    writeFileSync(fixturePng, makeFixturePng(786, 1704));

    spawnLogPath = join(fakeBinDir, "spawn.log");
    const logStreamNdjson = join(fakeBinDir, "ios-log.ndjson");
    const userinfo = ["u", "p"].join(":");
    writeFileSync(
      logStreamNdjson,
      [
        'Filtering the log data using "process == \\"Preferences\\""',
        JSON.stringify({
          timestamp: "2026-12-01T18:00:00.000Z",
          messageType: "Default",
          eventMessage: `Sync https://${userinfo}@api.example.com/item/999?key=${IOS_SECRET}`,
        }),
        JSON.stringify({
          timestamp: "2026-12-01T18:00:01.000Z",
          messageType: "Error",
          eventMessage: `Auth failed with ${IOS_SECRET}`,
        }),
      ].join("\n") + "\n",
    );

    const fixtureMp4 = join(fakeBinDir, "fixture.mp4");
    writeFileSync(
      fixtureMp4,
      Buffer.from("AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDE=", "base64"),
    );
    recordReadyPath = join(fakeBinDir, "record-ready");
    const recordHelper = join(fakeBinDir, "record-video.mjs");
    writeFileSync(
      recordHelper,
      [
        'import { copyFileSync, writeFileSync } from "node:fs";',
        `const src = ${JSON.stringify(fixtureMp4)};`,
        `const readyFile = ${JSON.stringify(recordReadyPath)};`,
        "const dst = process.argv[2];",
        "let done = false;",
        "const finish = () => {",
        "  if (done) return;",
        "  done = true;",
        "  if (dst) copyFileSync(src, dst);",
        "  process.exit(0);",
        "};",
        'process.on("SIGINT", finish);',
        'process.on("SIGTERM", finish);',
        'writeFileSync(readyFile, "ready");',
        "// Safety exit cap so the fake recorder exits if SIGINT never arrives.",
        "setTimeout(finish, 15_000);",
        "",
      ].join("\n"),
    );

    const fakeXcrun = join(fakeBinDir, "xcrun");
    writeFileSync(
      fakeXcrun,
      [
        "#!/bin/sh",
        'if [ "$1" != "simctl" ]; then exit 1; fi',
        'case "$2" in',
        "  list)",
        `    cat '${devicesJson}'`,
        "    exit 0",
        "    ;;",
        "  boot|bootstatus|terminate)",
        "    exit 0",
        "    ;;",
        "  launch)",
        '    printf "%s: 4242\\n" "$4"',
        "    exit 0",
        "    ;;",
        "  io)",
        "    for last; do :; done",
        '    if [ "$4" = "recordVideo" ]; then',
        `      printf '%s\\n' "$*" >> '${spawnLogPath}'`,
        `      exec '${process.execPath}' '${recordHelper}' "$last"`,
        "    fi",
        `    cp '${fixturePng}' "$last"`,
        "    exit 0",
        "    ;;",
        "  spawn)",
        `    printf '%s\\n' "$*" >> '${spawnLogPath}'`,
        `    cat '${logStreamNdjson}'`,
        "    exit 0",
        "    ;;",
        "esac",
        "exit 1",
        "",
      ].join("\n"),
    );
    chmodSync(fakeXcrun, 0o755);

    savedPath = process.env.PATH;
    process.env.PATH = savedPath ? `${fakeBinDir}${delimiter}${savedPath}` : fakeBinDir;

    posixWorkspace = mkdtempSync(join(tmpdir(), "browx-ios-posix-ws-"));
    process.env.BROWX_WORKSPACE = posixWorkspace;
    process.env.BROWX_CAPABILITIES = "read,navigation,action,human,native-device,secrets,file-io";
    posixWda = await startFakeWda();
    process.env.BROWX_IOS_DEVICE = "SIM-FAKE-1";
    process.env.BROWX_IOS_APP_ID = SYSTEM_APP;
    process.env.BROWX_IOS_WDA_URL = posixWda.url;
    posixServer = await createServer({ browserType: "ios-app" });
    posixHandlers = posixServer.handlers;
  }, KEYSTONE_TIMEOUT);

  afterAll(async () => {
    await posixServer?.shutdown().catch(() => undefined);
    await posixWda?.close().catch(() => undefined);
    if (savedPath === undefined) delete process.env.PATH;
    else process.env.PATH = savedPath;
    for (const k of Object.keys(process.env)) {
      if (k.startsWith("BROWX_") && k !== "BROWX_CHANNEL") delete process.env[k];
    }
    for (const [k, v] of Object.entries(savedPosixEnv)) {
      if (v !== undefined) process.env[k] = v;
    }
    if (fakeBinDir) rmSync(fakeBinDir, { recursive: true, force: true });
    if (posixWorkspace) rmSync(posixWorkspace, { recursive: true, force: true });
  }, KEYSTONE_TIMEOUT);

  async function callPosixJson<T = Record<string, unknown>>(
    name: string,
    args: Record<string, unknown>,
  ): Promise<T> {
    const fn = posixHandlers[name];
    if (!fn) throw new Error(`ios posix keystone: no handler "${name}"`);
    const res = await fn(args);
    return JSON.parse((res.content[0] as { text: string }).text) as T;
  }

  it("scrubs SecureTextField values across snapshot and verify_* and blocks value-oracle selectors", async () => {
    const opened = await callPosixJson<{ ok: boolean }>("open_session", { session: SESSION });
    expect(opened.ok, JSON.stringify(opened)).toBe(true);

    const snapRes = await posixHandlers.snapshot({ session: SESSION });
    const snapText = (snapRes.content[0] as { text: string }).text;
    expect(snapText).toContain("Security PIN");
    expect(snapText).toContain("<secure>");
    expect(snapText).not.toContain("987654");

    const valOk = await callPosixJson<{ ok: boolean }>("verify_value", {
      session: SESSION,
      selector: "~checkout-pin",
      value: "<secure>",
    });
    expect(valOk.ok, JSON.stringify(valOk)).toBe(true);

    const valMiss = await callPosixJson<{ ok: boolean; failure?: { actual?: string } }>(
      "verify_value",
      {
        session: SESSION,
        selector: "~checkout-pin",
        value: "987654",
      },
    );
    expect(valMiss.ok, JSON.stringify(valMiss)).toBe(false);
    expect(valMiss.failure?.actual).toBe("<secure>");

    const attrOk = await callPosixJson<{ ok: boolean }>("verify_attribute", {
      session: SESSION,
      selector: "~checkout-pin",
      attr: "value",
      value: "<secure>",
    });
    expect(attrOk.ok, JSON.stringify(attrOk)).toBe(true);

    const oracleMiss = await callPosixJson<{ ok: boolean }>("verify_visible", {
      session: SESSION,
      selector: '[value="987654"]',
    });
    expect(oracleMiss.ok, JSON.stringify(oracleMiss)).toBe(false);

    const scrubbedMatch = await callPosixJson<{ ok: boolean }>("verify_visible", {
      session: SESSION,
      selector: '[value="<secure>"]',
    });
    expect(scrubbedMatch.ok, JSON.stringify(scrubbedMatch)).toBe(true);
  });

  it("refuses fill and typed press on SecureTextField with ios-secure-field and zero WDA writes", async () => {
    const fillRes = await posixHandlers.fill({
      session: SESSION,
      selector: "~checkout-pin",
      value: "123456",
    });
    const fillText = (fillRes.content[0] as { text: string }).text;
    const fillBody = JSON.parse(fillText) as { ok?: boolean; error?: string };
    expect(fillBody.ok, fillText).toBe(false);
    expect(fillBody.error).toMatch(/^ios-secure-field:/);
    expect(fillText).not.toContain("123456");

    const pressBody = await callPosixJson<{ ok: boolean; error?: string }>("press", {
      session: SESSION,
      selector: "~checkout-pin",
      key: "9",
    });
    expect(pressBody.ok, JSON.stringify(pressBody)).toBe(false);
    expect(pressBody.error).toMatch(/^ios-secure-field:/);

    expect(posixWda.setValues).toEqual([]);
    expect(posixWda.taps).toEqual([]);
    expect(posixWda.keys).toEqual([]);
  });

  it("crops screenshot_region and Retina 2x element screenshot losslessly and refuses jpeg", async () => {
    const regionRes = await posixHandlers.screenshot_region({
      session: SESSION,
      box: { x: 20, y: 40, width: 120, height: 80 },
    });
    const regionImg = regionRes.content.find((c) => (c as { type: string }).type === "image") as
      { type: string; data: string; mimeType: string } | undefined;
    expect(regionImg, JSON.stringify(regionRes.content).slice(0, 300)).toBeTruthy();
    expect(regionImg!.mimeType).toBe("image/png");
    expect(pngSize(Buffer.from(regionImg!.data, "base64"))).toEqual({ width: 120, height: 80 });

    const elRes = await posixHandlers.screenshot({
      session: SESSION,
      selector: "~checkout-submit",
    });
    const elImg = elRes.content.find((c) => (c as { type: string }).type === "image") as
      { type: string; data: string; mimeType: string } | undefined;
    expect(elImg, JSON.stringify(elRes.content).slice(0, 300)).toBeTruthy();
    // Button rect is {x:20, y:700, width:353, height:48} in 393x852 points -> 706x96 on 786x1704 @2x PNG.
    expect(pngSize(Buffer.from(elImg!.data, "base64"))).toEqual({ width: 706, height: 96 });

    const jpegBody = await callPosixJson<{ ok: boolean; error?: string }>("screenshot", {
      session: SESSION,
      format: "jpeg",
    });
    expect(jpegBody.ok, JSON.stringify(jpegBody)).toBe(false);
    expect(jpegBody.error).toMatch(/PNG only/);
  });

  it("tails simulator unified logs via console_read with process predicate, URL redaction, and secret masking", async () => {
    const reg = await callPosixJson<{ ok: boolean }>("register_secret", {
      session: SESSION,
      name: "IOS_KEY",
      value: IOS_SECRET,
    });
    expect(reg.ok, JSON.stringify(reg)).toBe(true);

    // The log tail is a child process that streams on its own clock, so one read
    // right after register_secret can run before it has emitted both rows.
    const readRows = async (): Promise<{
      rawText: string;
      rows: Array<{ ts: number; type: string; text: string }>;
    }> => {
      const rowsRes = await posixHandlers.console_read({ session: SESSION, limit: 10 });
      const rawText = (rowsRes.content[0] as { text: string }).text;
      return {
        rawText,
        rows: JSON.parse(rawText) as Array<{ ts: number; type: string; text: string }>,
      };
    };
    let seen = await readRows();
    await waitFor(
      async () => {
        seen = await readRows();
        return Array.isArray(seen.rows) && seen.rows.length >= 2;
      },
      { timeoutMs: 10_000, intervalMs: 50, what: "two simulator log rows from the tail" },
    ).catch(() => undefined);
    const { rawText, rows } = seen;
    expect(Array.isArray(rows), rawText).toBe(true);
    // The stand-in stream prints its two lines and exits, and a later read restarts
    // the tail, so a polled read can hold the pair more than once. The first pair is
    // the one the first stream wrote, and every row must be one of the two lines.
    expect(rows.length, rawText).toBeGreaterThanOrEqual(2);
    expect(rows.slice(0, 2).map((r) => r.type)).toEqual(["log", "error"]);
    expect(rows[0]!.text).toBe("Sync https://api.example.com/item/:id?…");
    expect(rows[1]!.text).toBe("Auth failed with <IOS_KEY>");
    const allowed = new Set([
      "Sync https://api.example.com/item/:id?…",
      "Auth failed with <IOS_KEY>",
    ]);
    expect(
      rows.every((r) => allowed.has(r.text)),
      rawText,
    ).toBe(true);
    expect(rawText).not.toContain(IOS_SECRET);

    const spawnLog = readFileSync(spawnLogPath, "utf8");
    expect(spawnLog).toContain(
      'simctl spawn SIM-FAKE-1 log stream --style ndjson --predicate process == "Preferences"',
    );
  });

  it("records iOS Simulator H.264 video via simctl io recordVideo and finalizes on SIGINT", async () => {
    rmSync(recordReadyPath, { force: true });
    const vidSession = "ios-posix-video";
    const opened = await callPosixJson<{
      ok: boolean;
      video?: { relativePath?: string; codec?: string; native?: boolean; finalizesOn?: string };
    }>("open_session", {
      session: vidSession,
      profile: vidSession,
      recordVideo: { path: "videos/ios-sim.mp4" },
    });
    expect(opened.ok, JSON.stringify(opened)).toBe(true);
    expect(opened.video?.native, JSON.stringify(opened)).toBe(true);
    expect(opened.video?.codec, JSON.stringify(opened)).toBe("mp4/h264");
    expect(opened.video?.relativePath, JSON.stringify(opened)).toBe("videos/ios-sim.mp4");
    expect(opened.video?.finalizesOn, JSON.stringify(opened)).toBe("stop_video");

    // Wait for the stand-in recorder process to finish Node startup and register
    // its SIGINT handler before sending stop_video (avoids cold-start flake under CI load).
    await waitFor(() => existsSync(recordReadyPath), {
      timeoutMs: 5_000,
      intervalMs: 25,
      what: "record-video helper SIGINT readiness",
    }).catch(() => undefined);
    expect(existsSync(recordReadyPath), "record-video helper never signaled SIGINT readiness").toBe(
      true,
    );

    const stopped = await callPosixJson<{
      ok: boolean;
      finalized?: boolean;
      segmentCount?: number;
      segments?: Array<{ relativePath: string; bytes: number; codec: string }>;
    }>("stop_video", { session: vidSession });
    expect(stopped.ok, JSON.stringify(stopped)).toBe(true);
    expect(stopped.finalized, JSON.stringify(stopped)).toBe(true);
    expect(stopped.segmentCount, JSON.stringify(stopped)).toBe(1);
    expect(stopped.segments?.[0]?.relativePath, JSON.stringify(stopped)).toBe("videos/ios-sim.mp4");
    expect(stopped.segments?.[0]?.bytes, JSON.stringify(stopped)).toBeGreaterThan(0);

    const got = await callPosixJson<{ ok: boolean; videoBase64?: string; bytes?: number }>(
      "get_video",
      { session: vidSession, format: "bytes" },
    );
    expect(got.ok, JSON.stringify(got)).toBe(true);
    expect(got.videoBase64, JSON.stringify(got)).toBeTruthy();
    expect(Buffer.from(got.videoBase64!, "base64").includes(Buffer.from("ftyp"))).toBe(true);

    const spawnLog = readFileSync(spawnLogPath, "utf8");
    expect(spawnLog).toContain("simctl io SIM-FAKE-1 recordVideo --codec=h264 --force");

    await callPosixJson("close_session", { session: vidSession });
  });
});
