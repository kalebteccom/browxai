// Keystone proof for the android-app emulator-only serial gate (S1) and the
// emulator-only live keystone gate.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "../../src/server.js";
import { androidAppDeviceGate, type AdbRun } from "./android-device-gate.js";
import { gatedDescribe, hostGate } from "./keystone-gate.js";
import { createFakeAdb, type FakeAdbHandle } from "./support/fake-adb.js";

describe("androidAppDeviceGate: emulator-only default selection", () => {
  it("returns absent without probing when only a physical device is listed and serial is unset", () => {
    const calls: string[][] = [];
    const run: AdbRun = (args) => {
      calls.push([...args]);
      if (args[0] === "devices") {
        return "List of devices attached\n0123456789ABCDEF\tdevice\n\n";
      }
      throw new Error(`unexpected probe call: ${args.join(" ")}`);
    };
    expect(androidAppDeviceGate(undefined, run)).toEqual({ kind: "absent" });
    expect(calls).toEqual([["devices"]]);
  });

  it("ignores a physical device and probes only the emulator when serial is unset", () => {
    const calls: string[][] = [];
    const run: AdbRun = (args) => {
      calls.push([...args]);
      if (args[0] === "devices") {
        return "List of devices attached\n0123456789ABCDEF\tdevice\nemulator-5554\tdevice\n\n";
      }
      if (args[0] === "-s" && args[1] === "emulator-5554") {
        if (args.includes("sys.boot_completed")) return "1\n";
        if (args.includes("packages")) return "package:com.acme.app\n";
        if (args.includes("uiautomator")) return '<hierarchy rotation="0"><node /></hierarchy>\n';
      }
      throw new Error(`unexpected probe call: ${args.join(" ")}`);
    };
    expect(androidAppDeviceGate(undefined, run)).toEqual({
      kind: "ready",
      serial: "emulator-5554",
    });
    expect(calls.some((argv) => argv.includes("0123456789ABCDEF"))).toBe(false);
  });

  it("honours an explicit serial when BROWX_ANDROID_APP_SERIAL is set", () => {
    const run: AdbRun = (args) => {
      if (args[0] === "devices") {
        return "List of devices attached\nemulator-5554\tdevice\nemulator-5556\tdevice\n\n";
      }
      if (args[0] === "-s" && args[1] === "emulator-5556") {
        if (args.includes("sys.boot_completed")) return "1\n";
        if (args.includes("packages")) return "package:com.acme.app\n";
        if (args.includes("uiautomator")) return '<hierarchy rotation="0"><node /></hierarchy>\n';
      }
      throw new Error(`unexpected probe call: ${args.join(" ")}`);
    };
    expect(androidAppDeviceGate("emulator-5556", run)).toEqual({
      kind: "ready",
      serial: "emulator-5556",
    });
  });
});

const describePosix = gatedDescribe(
  hostGate(process.platform !== "win32", "the adb stand-in is a POSIX script"),
);

describePosix("android-device-guard keystone: S1 emulator-only serial gate", () => {
  const PHYSICAL_SERIAL = "0123456789ABCDEF";
  const EMULATOR_SERIAL = "emulator-5554";

  let fakeAdb: FakeAdbHandle;
  let workspace: string;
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
      devices: [{ serial: PHYSICAL_SERIAL }],
    });
    fakeAdb.installOnPath();
    workspace = mkdtempSync(join(tmpdir(), "browx-android-guard-ks-"));
    process.env.BROWX_WORKSPACE = workspace;
    process.env.BROWX_CAPABILITIES = "read,navigation,action,human,native-device";
    server = await createServer({ headless: true, browserType: "android-app" });
  });

  afterAll(async () => {
    await server?.shutdown().catch(() => undefined);
    fakeAdb?.cleanup();
    delete process.env.BROWX_WORKSPACE;
    delete process.env.BROWX_CAPABILITIES;
    delete process.env.BROWX_ANDROID_APP_SERIAL;
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v !== undefined) process.env[k] = v;
    }
    if (workspace) rmSync(workspace, { recursive: true, force: true });
  });

  it("refuses open_session with android-device-real-refused when only a physical serial is attached", async () => {
    fakeAdb.update({ devices: [{ serial: PHYSICAL_SERIAL }] });
    delete process.env.BROWX_ANDROID_APP_SERIAL;
    fakeAdb.clearLog();

    const res = await server.handlers.open_session!({
      session: "phys-refused",
      engine: "android-app",
    });
    const text = (res.content[0] as { text: string }).text;
    const body = JSON.parse(text) as { ok?: boolean; error?: string };
    expect(body.ok).toBe(false);
    expect(body.error).toContain("android-device-real-refused");
    expect(text).not.toContain(PHYSICAL_SERIAL);

    const log = fakeAdb.readLog();
    expect(log).toEqual([["devices"]]);
  });

  it("hides physical devices in device_list as androidDevicesNotAllowed count only with no getprop", async () => {
    fakeAdb.update({ devices: [{ serial: PHYSICAL_SERIAL }] });
    fakeAdb.clearLog();

    const res = await server.handlers.device_list!({});
    const text = (res.content[0] as { text: string }).text;
    const body = JSON.parse(text) as {
      ok?: boolean;
      devices?: unknown[];
      ready?: number;
      androidDevicesNotAllowed?: number;
    };
    expect(body.ok).toBe(true);
    expect(body.devices).toEqual([]);
    expect(body.ready).toBe(0);
    expect(body.androidDevicesNotAllowed).toBe(1);
    expect(text).not.toContain(PHYSICAL_SERIAL);

    const log = fakeAdb.readLog();
    expect(log).toEqual([["devices"]]);
  });

  it("refuses an explicit non-emulator BROWX_ANDROID_APP_SERIAL before running adb", async () => {
    fakeAdb.update({
      devices: [{ serial: PHYSICAL_SERIAL }, { serial: EMULATOR_SERIAL }],
    });
    process.env.BROWX_ANDROID_APP_SERIAL = PHYSICAL_SERIAL;
    fakeAdb.clearLog();
    try {
      const res = await server.handlers.open_session!({
        session: "phys-named",
        engine: "android-app",
      });
      const text = (res.content[0] as { text: string }).text;
      const body = JSON.parse(text) as { ok?: boolean; error?: string };
      expect(body.ok).toBe(false);
      expect(body.error).toContain("android-device-real-refused");
      expect(text).not.toContain(PHYSICAL_SERIAL);
      expect(fakeAdb.readLog()).toEqual([]);
    } finally {
      delete process.env.BROWX_ANDROID_APP_SERIAL;
    }
  });

  it("opens an emulator session and keeps press({key:'power'}) working while ignoring an attached phone", async () => {
    fakeAdb.update({
      devices: [{ serial: PHYSICAL_SERIAL }, { serial: EMULATOR_SERIAL }],
    });
    delete process.env.BROWX_ANDROID_APP_SERIAL;
    fakeAdb.clearLog();

    const listRes = await server.handlers.device_list!({});
    const listBody = JSON.parse((listRes.content[0] as { text: string }).text) as {
      ok?: boolean;
      devices?: Array<{ serial: string; emulator: boolean }>;
      ready?: number;
      androidDevicesNotAllowed?: number;
    };
    expect(listBody.ok).toBe(true);
    expect(listBody.devices?.map((d) => d.serial)).toEqual([EMULATOR_SERIAL]);
    expect(listBody.ready).toBe(1);
    expect(listBody.androidDevicesNotAllowed).toBe(1);

    const session = "emu-ok";
    const openRes = await server.handlers.open_session!({ session, engine: "android-app" });
    const openBody = JSON.parse((openRes.content[0] as { text: string }).text) as { ok?: boolean };
    expect(openBody.ok).toBe(true);

    const pressRes = await server.handlers.press!({ session, key: "power" });
    const pressBody = JSON.parse((pressRes.content[0] as { text: string }).text) as {
      ok?: boolean;
    };
    expect(pressBody.ok).toBe(true);

    const lines = fakeAdb.readLogLines();
    expect(
      lines.some((l) => l.includes(`-s ${EMULATOR_SERIAL}`) && l.includes("KEYCODE_POWER")),
    ).toBe(true);
    expect(lines.some((l) => l.includes(PHYSICAL_SERIAL))).toBe(false);

    await server.handlers.close_session!({ session });
  });
});
