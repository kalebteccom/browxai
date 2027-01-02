// CI POSIX stand-in keystone for RFC 0018 Slice S2 (`gesture_pinch` on `android-app`).
//
// Drives the real `createServer` with `native-device` enabled against the
// stand-in `adb` fixture (no Android SDK or hardware required). Proves:
//   1. Unconfigured release pin (`null`, override unset) keeps the exact
//      `native-pinch-needs-multitouch-driver` refusal with zero staging/exec.
//   2. Valid `BROWX_ANDROID_PINCH_DEX_PATH` stages into `/data/local/tmp/browx-pinch-<16hex>/pinch.dex`,
//      runs the combined verify+exec `app_process` with exact 10 rounded integer args,
//      returns `PinchReport`, reuses the stage on a second pinch, and cleans up on close.
//   3. System-edge coordinates refuse with `android-pinch-system-edge-refused` before staging.
//   4. Tampering with the staged DEX on device refuses with `android-pinch-digest-mismatch`,
//      never executes `app_process`, and removes the staged directory.
//   5. Physical Android device session enforces pre-launch G2 focus fence, mid-gesture G3
//      focus abort (driven by a ready sentinel, no blind sleep) with `/proc/$pid/cmdline`
//      TERM -> KILL, zero serial leaks, and guarded `rm -rf` cleanup on close.

import { afterAll, beforeAll, expect, it } from "vitest";
import { chmodSync, existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "../../src/server.js";
import { waitFor } from "./fixture.js";
import { gatedDescribe, hostGate } from "./keystone-gate.js";
import { createFakeAdb, type FakeAdbHandle } from "./support/fake-adb.js";

const describePosix = gatedDescribe(
  hostGate(process.platform !== "win32", "the adb stand-in is a POSIX script"),
);

async function callJson<T = Record<string, unknown>>(
  server: Awaited<ReturnType<typeof createServer>>,
  tool: string,
  args: Record<string, unknown>,
): Promise<{ raw: string; body: T }> {
  const res = await server.handlers[tool]!(args);
  const raw = (res.content[0] as { text: string }).text;
  return { raw, body: JSON.parse(raw) as T };
}

async function waitForFile(filePath: string, timeoutMs = 30_000): Promise<void> {
  await waitFor(() => existsSync(filePath), {
    timeoutMs,
    intervalMs: 25,
    what: `sentinel file ${filePath}`,
  });
}

describePosix("android-pinch keystone (RFC 0018 S2 stand-in adb)", () => {
  const EMULATOR_SERIAL = "emulator-5554";
  const PHYSICAL_SERIAL = "0123456789PINCH";

  let fakeAdb: FakeAdbHandle;
  let workspace: string;
  let dexDir: string;
  let dexPath: string;
  let sentinelDir: string;
  let server: Awaited<ReturnType<typeof createServer>>;
  const savedEnv: Record<string, string | undefined> = {};

  beforeAll(async () => {
    for (const k of Object.keys(process.env)) {
      if (k.startsWith("BROWX_")) {
        savedEnv[k] = process.env[k];
        delete process.env[k];
      }
    }
    fakeAdb = createFakeAdb({
      devices: [{ serial: EMULATOR_SERIAL, sdk: 34 }],
      screenSize: "1080x2220",
      foreground: "com.acme.app/.MainActivity",
    });
    fakeAdb.installOnPath();

    workspace = mkdtempSync(join(tmpdir(), "browx-pinch-ks-ws-"));
    dexDir = mkdtempSync(join(tmpdir(), "browx-pinch-ks-dex-"));
    chmodSync(dexDir, 0o700);
    dexPath = join(dexDir, "browxai-pinch.dex");
    writeFileSync(dexPath, Buffer.from("dex\n035\0keystone-pinch-helper", "utf8"));
    chmodSync(dexPath, 0o400);

    sentinelDir = mkdtempSync(join(tmpdir(), "browx-pinch-ks-sentinel-"));

    process.env.BROWX_WORKSPACE = workspace;
    process.env.BROWX_CAPABILITIES = "read,navigation,action,human,native-device";
    server = await createServer({ headless: true, browserType: "android-app" });
  });

  afterAll(async () => {
    await server?.shutdown().catch(() => undefined);
    fakeAdb?.cleanup();
    for (const k of Object.keys(process.env)) {
      if (k.startsWith("BROWX_")) delete process.env[k];
    }
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v !== undefined) process.env[k] = v;
    }
    for (const d of [workspace, dexDir, sentinelDir]) {
      if (d) rmSync(d, { recursive: true, force: true });
    }
  });

  it("preserves native-pinch-needs-multitouch-driver by default when pin is null and override unset", async () => {
    delete process.env.BROWX_ANDROID_PINCH_DEX_PATH;
    const open = await callJson<{ ok?: boolean }>(server, "open_session", {
      session: "emu-default",
      engine: "android-app",
    });
    expect(open.body.ok, open.raw).toBe(true);

    fakeAdb.clearLog();
    try {
      const pinch = await callJson<{ ok?: boolean; error?: string; hint?: string }>(
        server,
        "gesture_pinch",
        { session: "emu-default", coords: { x: 540, y: 1100 }, scale: 2 },
      );
      expect(pinch.body.ok, pinch.raw).toBe(false);
      expect(pinch.body.hint, pinch.raw).toContain("native-pinch-needs-multitouch-driver");
      const lines = fakeAdb.readLogLines();
      expect(
        lines.some((l) => l.includes("push") || l.includes("PinchMain")),
        lines.join("\n"),
      ).toBe(false);
    } finally {
      await callJson(server, "close_session", { session: "emu-default" });
    }
  });

  it("stages, verifies, executes rounded 10-arg pinch, refuses edge strips and tampered DEX, and cleans up on close", async () => {
    process.env.BROWX_ANDROID_PINCH_DEX_PATH = dexPath;
    const open = await callJson<{ ok?: boolean }>(server, "open_session", {
      session: "emu-pinch",
      engine: "android-app",
    });
    expect(open.body.ok, open.raw).toBe(true);

    try {
      // 1. System-edge coordinate refuses BEFORE staging or pushing to device.
      fakeAdb.clearLog();
      const edge = await callJson<{ ok?: boolean; error?: string }>(server, "gesture_pinch", {
        session: "emu-pinch",
        coords: { x: 540, y: 100 },
        scale: 1.5,
      });
      expect(edge.body.ok, edge.raw).toBe(false);
      expect(edge.body.error, edge.raw).toContain("android-pinch-system-edge-refused");
      expect(
        fakeAdb.readLogLines().some((l) => l.includes("push") || l.includes("PinchMain")),
        fakeAdb.readLogLines().join("\n"),
      ).toBe(false);

      // 2. Valid pinch stages once and returns PinchReport with rounded coords.
      fakeAdb.clearLog();
      const ok1 = await callJson<{
        ok?: boolean;
        coords?: { x: number; y: number };
        scale?: number;
        steps?: number;
        startOffset?: number;
        endOffset?: number;
      }>(server, "gesture_pinch", {
        session: "emu-pinch",
        coords: { x: 540.4, y: 1100.6 },
        scale: 2,
      });
      expect(ok1.body.ok, ok1.raw).toBe(true);
      expect(ok1.body.coords, ok1.raw).toEqual({ x: 540, y: 1101 });
      expect(ok1.body.startOffset, ok1.raw).toBe(40);
      expect(ok1.body.endOffset, ok1.raw).toBe(80);
      expect(ok1.body.steps, ok1.raw).toBe(12);

      const log1 = fakeAdb.readLog();
      expect(
        log1.some((a) => a.includes("push")),
        JSON.stringify(log1),
      ).toBe(true);
      expect(
        log1.some((a) => a.includes("chmod") && a.includes("0444")),
        JSON.stringify(log1),
      ).toBe(true);
      const execCall = log1.find((a) => a.join(" ").includes("PinchMain"));
      expect(execCall, JSON.stringify(log1)).toBeDefined();
      expect(execCall!.slice(-10), JSON.stringify(execCall)).toEqual([
        "500",
        "1101",
        "460",
        "1101",
        "580",
        "1101",
        "620",
        "1101",
        "240",
        "12",
      ]);

      // 3. Second pinch reuses staged dir (no second push).
      fakeAdb.clearLog();
      const ok2 = await callJson<{ ok?: boolean }>(server, "gesture_pinch", {
        session: "emu-pinch",
        coords: { x: 540, y: 1100 },
        scale: 0.5,
      });
      expect(ok2.body.ok, ok2.raw).toBe(true);
      expect(fakeAdb.readLog().some((a) => a.includes("push"))).toBe(false);

      // 4. Tampering with the staged DEX on device triggers android-pinch-digest-mismatch
      //    and deletes the staged directory without executing app_process.
      const tmpRoot = join(fakeAdb.deviceFsDir, "data", "local", "tmp");
      const stagedNames = readdirSync(tmpRoot).filter((n) => n.startsWith("browx-pinch-"));
      expect(stagedNames.length, JSON.stringify(stagedNames)).toBe(1);
      const stagedDexHost = join(tmpRoot, stagedNames[0]!, "pinch.dex");
      chmodSync(stagedDexHost, 0o644);
      writeFileSync(stagedDexHost, Buffer.from("dex\n035\0TAMPERED-pinch-helpr!", "utf8"));
      chmodSync(stagedDexHost, 0o444);

      fakeAdb.clearLog();
      const tampered = await callJson<{ ok?: boolean; error?: string }>(server, "gesture_pinch", {
        session: "emu-pinch",
        coords: { x: 540, y: 1100 },
        scale: 1.5,
      });
      expect(tampered.body.ok, tampered.raw).toBe(false);
      expect(tampered.body.error, tampered.raw).toContain("android-pinch-digest-mismatch");
      expect(existsSync(join(tmpRoot, stagedNames[0]!))).toBe(false);

      // Re-stage cleanly so close_session cleanup is also verified on an active stage.
      const ok3 = await callJson<{ ok?: boolean }>(server, "gesture_pinch", {
        session: "emu-pinch",
        coords: { x: 540, y: 1100 },
        scale: 1.5,
      });
      expect(ok3.body.ok, ok3.raw).toBe(true);
      const restaged = readdirSync(tmpRoot).filter((n) => n.startsWith("browx-pinch-"));
      expect(restaged.length).toBe(1);

      await callJson(server, "close_session", { session: "emu-pinch" });
      const remaining = readdirSync(tmpRoot).filter((n) => n.startsWith("browx-pinch-"));
      expect(remaining).toEqual([]);
    } finally {
      await callJson(server, "close_session", { session: "emu-pinch" }).catch(() => undefined);
      delete process.env.BROWX_ANDROID_PINCH_DEX_PATH;
    }
  });

  it("enforces physical phone G2 pre-launch focus, G3 mid-gesture abort + PID-verified TERM/KILL, zero serial leaks, and close cleanup", async () => {
    fakeAdb.update({
      devices: [{ serial: PHYSICAL_SERIAL, sdk: 34 }],
      foreground: "com.acme.app/.MainActivity",
      pinchDelayMs: 0,
      pinchStartedSentinelPath: null,
    });
    process.env.BROWX_ANDROID_DEVICE_ALLOWLIST = PHYSICAL_SERIAL;
    process.env.BROWX_ANDROID_DEVICE_APPS = "com.acme.app";
    process.env.BROWX_ANDROID_APP_ID = "com.acme.app";
    process.env.BROWX_ANDROID_PINCH_DEX_PATH = dexPath;

    // Each adb call starts a Node process, and on a busy CI host a pinch makes enough of
    // them to pass the default 5 s deadline. That would end it before the focus check does.
    const config = await callJson<{ ok?: boolean }>(server, "set_config", {
      scope: "user",
      patch: { actionTimeoutMs: 60_000 },
    });
    expect(config.body.ok, config.raw).toBe(true);

    const open = await callJson<{ ok?: boolean }>(server, "open_session", {
      session: "phys-pinch",
      engine: "android-app",
    });
    expect(open.body.ok, open.raw).toBe(true);

    try {
      // 1. Pre-launch off-list focus refuses before staging.
      fakeAdb.update({ foreground: "com.other.app/.Home" });
      fakeAdb.clearLog();
      const preRefused = await callJson<{ ok?: boolean; error?: string }>(server, "gesture_pinch", {
        session: "phys-pinch",
        coords: { x: 540, y: 1100 },
        scale: 2,
      });
      expect(preRefused.body.ok, preRefused.raw).toBe(false);
      expect(preRefused.body.error, preRefused.raw).toContain(
        "android-device-foreground-not-allowed",
      );
      expect(preRefused.raw).not.toContain(PHYSICAL_SERIAL);
      expect(fakeAdb.readLog().some((a) => a.includes("push"))).toBe(false);

      // 2. Mid-gesture focus switch aborts active pinch via ready sentinel (no blind sleep).
      const sentinelPath = join(sentinelDir, "pinch-started.pid");
      rmSync(sentinelPath, { force: true });
      fakeAdb.update({
        foreground: "com.acme.app/.MainActivity",
        pinchDelayMs: 30_000,
        pinchFakePid: 9393,
        pinchStartedSentinelPath: sentinelPath,
      });
      fakeAdb.clearLog();

      const inflight = callJson<{ ok?: boolean; error?: string }>(server, "gesture_pinch", {
        session: "phys-pinch",
        coords: { x: 540, y: 1100 },
        scale: 2,
        steps: 20,
      });

      await waitForFile(sentinelPath);
      fakeAdb.update({ foreground: "com.android.settings/.Settings" });

      const aborted = await inflight;
      expect(aborted.body.ok, aborted.raw).toBe(false);
      expect(aborted.body.error, aborted.raw).toContain("android-device-foreground-not-allowed");
      expect(aborted.raw).not.toContain(PHYSICAL_SERIAL);

      const lines = fakeAdb.readLogLines();
      expect(
        lines.some(
          (l) => l.includes("/proc/$pid/cmdline") && l.includes("kill -TERM") && l.endsWith("9393"),
        ),
        lines.join("\n"),
      ).toBe(true);
      expect(
        lines.some(
          (l) => l.includes("/proc/$pid/cmdline") && l.includes("kill -9") && l.endsWith("9393"),
        ),
        lines.join("\n"),
      ).toBe(true);
    } finally {
      fakeAdb.update({ pinchDelayMs: 0, pinchStartedSentinelPath: null });
      await callJson(server, "close_session", { session: "phys-pinch" }).catch(() => undefined);
      delete process.env.BROWX_ANDROID_DEVICE_ALLOWLIST;
      delete process.env.BROWX_ANDROID_DEVICE_APPS;
      delete process.env.BROWX_ANDROID_APP_ID;
      delete process.env.BROWX_ANDROID_PINCH_DEX_PATH;
    }

    // Confined staged directory is gone after close_session.
    const tmpRoot = join(fakeAdb.deviceFsDir, "data", "local", "tmp");
    const leftover = existsSync(tmpRoot)
      ? readdirSync(tmpRoot).filter((n) => n.startsWith("browx-pinch-"))
      : [];
    expect(leftover).toEqual([]);
  });
});
