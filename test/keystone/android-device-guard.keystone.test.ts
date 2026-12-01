// Keystone proof for the android-app emulator-only serial gate (S1) and the
// emulator-only live keystone gate.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

  it("refuses an explicit non-emulator BROWX_ANDROID_APP_SERIAL without allowlist before running adb", async () => {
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
      expect(body.ok, text).toBe(false);
      expect(body.error, text).toContain("android-device-not-allowlisted");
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

describePosix("android-device-guard keystone: S2 guarded physical Android device lane", () => {
  const ALLOWED_SERIAL = "0123456789ABCDEF";
  const UNLISTED_SERIAL = "192.168.1.99:5555";
  const APP_ID = "com.acme.app";

  let fakeAdb: FakeAdbHandle;
  let workspace: string;
  let server: Awaited<ReturnType<typeof createServer>>;
  const savedEnv: Record<string, string | undefined> = {};

  const parseJson = (res: { content: Array<{ type: string; text?: string }> }) => {
    const text = (res.content[0] as { text: string }).text;
    return { text, body: JSON.parse(text) as Record<string, unknown> };
  };

  beforeAll(async () => {
    for (const k of Object.keys(process.env)) {
      if (k.startsWith("BROWX_")) {
        savedEnv[k] = process.env[k];
        delete process.env[k];
      }
    }
    fakeAdb = createFakeAdb({
      devices: [
        { serial: ALLOWED_SERIAL, model: "Pixel 8", release: "14", sdk: 34 },
        { serial: UNLISTED_SERIAL, model: "Private Phone", release: "15", sdk: 35 },
      ],
      foreground: `${APP_ID}/.MainActivity`,
      packages: [APP_ID, "com.bank.private"],
      systemPackages: ["com.android.settings", "com.vendor.sys"],
      aapt2Packages: {
        "allowed.apk": APP_ID,
        "other.apk": "com.bank.private",
      },
    });
    fakeAdb.installOnPath();
    workspace = mkdtempSync(join(tmpdir(), "browx-android-s2-ks-"));
    writeFileSync(join(workspace, "allowed.apk"), "fake-apk");
    writeFileSync(join(workspace, "other.apk"), "fake-apk");
    writeFileSync(join(workspace, "unreadable.apk"), "bad-apk");

    process.env.BROWX_WORKSPACE = workspace;
    process.env.BROWX_CAPABILITIES =
      "read,navigation,action,human,native-device,secrets,self-approval";
    process.env.BROWX_ANDROID_DEVICE_ALLOWLIST = ALLOWED_SERIAL;
    process.env.BROWX_ANDROID_DEVICE_APPS = APP_ID;
    process.env.BROWX_ANDROID_APP_ID = APP_ID;
    process.env.BROWX_ANDROID_DEVICE_URL_SCHEMES = "myapp";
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
    if (workspace) rmSync(workspace, { recursive: true, force: true });
  });

  it("device_list lists the allowlisted phone, counts unlisted phones, and runs zero getprop on unlisted serials", async () => {
    fakeAdb.clearLog();
    const { text, body } = parseJson(await server.handlers.device_list!({}));
    expect(body.ok, text).toBe(true);
    expect(body.androidDevicesNotAllowed, text).toBe(1);
    const devices = body.devices as Array<{ serial: string; emulator: boolean }>;
    expect(
      devices.map((d) => d.serial),
      text,
    ).toEqual([ALLOWED_SERIAL]);
    expect(devices[0]!.emulator, text).toBe(false);
    expect(text).not.toContain(UNLISTED_SERIAL);
    expect(fakeAdb.readLogLines().some((l) => l.includes(UNLISTED_SERIAL))).toBe(false);
  });

  it("opens an allowlisted physical session and enforces G2-G14, APK check, secure-field, and secret-alias refusals", async () => {
    const session = "phys-s2";
    fakeAdb.update({ foreground: `${APP_ID}/.MainActivity` });
    fakeAdb.clearLog();

    const open = parseJson(await server.handlers.open_session!({ session, engine: "android-app" }));
    expect(open.body.ok, open.text).toBe(true);

    // G2: app_list returns only allowlisted packages.
    const listApps = parseJson(await server.handlers.app_list!({ session, includeSystem: true }));
    expect(listApps.body.ok, listApps.text).toBe(true);
    expect(listApps.body.apps, listApps.text).toEqual([APP_ID]);

    // G3: approve_actions refuses native_device_app, and off-list app_launch refuses without human channel.
    const approve = parseJson(
      await server.handlers.approve_actions!({
        scopes: ["native_device_app"],
        ttlSeconds: 300,
      }),
    );
    expect(approve.body.ok, approve.text).toBe(false);

    fakeAdb.clearLog();
    const offLaunch = parseJson(
      await server.handlers.app_launch!({ session, appId: "com.bank.private" }),
    );
    expect(offLaunch.body.ok, offLaunch.text).toBe(false);
    expect(String(offLaunch.body.error), offLaunch.text).toContain("native_device_app");
    expect(fakeAdb.readLogLines().some((l) => l.includes("am start"))).toBe(false);

    // G4: unlisted system app refuses with android-device-system-app.
    const sysLaunch = parseJson(
      await server.handlers.app_launch!({ session, appId: "com.android.settings" }),
    );
    expect(sysLaunch.body.ok, sysLaunch.text).toBe(false);
    expect(String(sysLaunch.body.error), sysLaunch.text).toContain("android-device-system-app");

    // G8: press power and raw KEYCODE_BACK refuse with zero dispatched input.
    fakeAdb.clearLog();
    const powerRes = parseJson(await server.handlers.press!({ session, key: "power" }));
    expect(powerRes.body.ok, powerRes.text).toBe(false);
    expect(String(powerRes.body.error), powerRes.text).toContain("android-device-key-refused");
    const rawKeyRes = parseJson(await server.handlers.press!({ session, key: "KEYCODE_BACK" }));
    expect(rawKeyRes.body.ok, rawKeyRes.text).toBe(false);
    expect(String(rawKeyRes.body.error), rawKeyRes.text).toContain("android-device-key-refused");
    expect(fakeAdb.readLogLines().some((l) => l.includes("input"))).toBe(false);

    // G7: unlisted scheme refuses; allowlisted scheme pins -p <appId>.
    fakeAdb.clearLog();
    const badLink = parseJson(await server.handlers.navigate!({ session, url: "tel:5551234" }));
    expect(badLink.body.ok, badLink.text).toBe(false);
    expect(String(badLink.body.error), badLink.text).toContain("android-device-scheme-not-allowed");
    expect(fakeAdb.readLogLines().some((l) => l.includes("am start"))).toBe(false);

    const okLink = parseJson(await server.handlers.navigate!({ session, url: "myapp://home" }));
    expect(okLink.body.ok, okLink.text).toBe(true);
    expect(
      fakeAdb
        .readLogLines()
        .some((l) => l.includes("-p 'com.acme.app'") && l.includes("myapp://home")),
    ).toBe(true);

    // G12: app_uninstall and app_reset refuse with zero adb calls.
    fakeAdb.clearLog();
    const uninst = parseJson(await server.handlers.app_uninstall!({ session, appId: APP_ID }));
    expect(uninst.body.ok, uninst.text).toBe(false);
    expect(String(uninst.body.error), uninst.text).toContain("android-device-uninstall-refused");
    const reset = parseJson(await server.handlers.app_reset!({ session, appId: APP_ID }));
    expect(reset.body.ok, reset.text).toBe(false);
    expect(String(reset.body.error), reset.text).toContain("android-device-reset-refused");
    expect(fakeAdb.readLog()).toEqual([]);

    // Install verification (D13): unreadable APK refuses; allowlisted APK installs cleanly.
    fakeAdb.clearLog();
    const badApk = parseJson(
      await server.handlers.app_install!({ session, apkPath: "unreadable.apk" }),
    );
    expect(badApk.body.ok, badApk.text).toBe(false);
    expect(String(badApk.body.error), badApk.text).toContain("android-device-install-unverifiable");
    expect(fakeAdb.readLog()).toEqual([]);

    const okApk = parseJson(
      await server.handlers.app_install!({ session, apkPath: "allowed.apk", reinstall: true }),
    );
    expect(okApk.body.ok, okApk.text).toBe(true);
    const installLog = fakeAdb.readLog().find((argv) => argv.includes("install"));
    expect(installLog, JSON.stringify(fakeAdb.readLog())).toBeDefined();
    expect(installLog).not.toContain("-g");
    expect(installLog).not.toContain("-d");
    expect(installLog).not.toContain("-t");

    // Secure-field refusal and secret-alias refusal on fill.
    const snapText = ((await server.handlers.snapshot!({ session })).content[0] as { text: string })
      .text;
    const pwdRef = /textbox "Password"[^\n]*\[ref=(e\d+)]/.exec(snapText)?.[1];
    expect(pwdRef, snapText).toBeTruthy();

    const regRes = parseJson(
      await server.handlers.register_secret!({ session, name: "PASSWORD", value: "s3cr3t-phone" }),
    );
    expect(regRes.body.ok, regRes.text).toBe(true);

    fakeAdb.clearLog();
    const aliasFill = parseJson(
      await server.handlers.fill!({ session, ref: pwdRef, value: "<PASSWORD>" }),
    );
    expect(aliasFill.body.ok, aliasFill.text).toBe(false);
    expect(String(aliasFill.body.error), aliasFill.text).toContain("native-secret-unsupported");
    expect(aliasFill.text).not.toContain("s3cr3t-phone");

    const secFill = parseJson(
      await server.handlers.fill!({ session, ref: pwdRef, value: "plain-password" }),
    );
    expect(secFill.body.ok, secFill.text).toBe(false);
    expect(String(secFill.body.error), secFill.text).toContain("android-device-secure-field");
    expect(
      fakeAdb.readLogLines().some((l) => l.includes("input tap") || l.includes("input text")),
    ).toBe(false);

    // G5: off-list foreground blocks click and snapshot with zero dispatched input.
    fakeAdb.update({ foreground: "com.bank.private/.VaultActivity" });
    fakeAdb.clearLog();
    const fencedClick = parseJson(
      await server.handlers.click!({ session, coords: { x: 200, y: 250 } }),
    );
    expect(fencedClick.body.ok, fencedClick.text).toBe(false);
    expect(String(fencedClick.body.error), fencedClick.text).toContain(
      "android-device-foreground-not-allowed",
    );
    expect(fakeAdb.readLogLines().some((l) => l.includes("input tap"))).toBe(false);

    // G14: closing the session force-stops the allowlisted app under test.
    fakeAdb.clearLog();
    const closed = parseJson(await server.handlers.close_session!({ session }));
    expect(closed.body.ok, closed.text).toBe(true);
    expect(
      fakeAdb.readLogLines().some((l) => l.includes("am force-stop") && l.includes(APP_ID)),
    ).toBe(true);
  });
});
