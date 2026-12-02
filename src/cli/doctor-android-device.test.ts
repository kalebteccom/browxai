// Unit tests for `browxai doctor` android-device rows (RFC 0017 section 5).

import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ANDROID_PINCH_DEX_PATH_ENV, type AndroidDeviceIO } from "../engine/index.js";
import { androidDeviceChecks, androidPinchChecks } from "./doctor-android-device.js";
import type { CommandRunner } from "./macos-app.js";

const SERIAL = "192.168.1.88:5555";
const OTHER_SERIAL = "0123456789UNLISTED";

const FULL_ENV: NodeJS.ProcessEnv = {
  BROWX_ANDROID_DEVICE_ALLOWLIST: SERIAL,
  BROWX_ANDROID_DEVICE_APPS: "com.acme.app",
  BROWX_ANDROID_APP_ID: "com.acme.app",
};

function okRun(opts: { adbMissing?: boolean; aapt2Missing?: boolean } = {}): CommandRunner {
  return (cmd) => {
    if (cmd === "adb") {
      return opts.adbMissing
        ? { status: 127, stdout: "", stderr: "not found" }
        : { status: 0, stdout: "Android Debug Bridge version 1.0.41\n", stderr: "" };
    }
    if (cmd.includes("aapt2")) {
      return opts.aapt2Missing
        ? { status: 127, stdout: "", stderr: "not found" }
        : { status: 0, stdout: "Android Asset Packaging Tool (aapt) 2:19-1234\n", stderr: "" };
    }
    return { status: 1, stdout: "", stderr: "" };
  };
}

function fakeIO(
  opts: {
    devicesOut?: string;
    model?: string;
    release?: string;
    sdk?: number;
    foreground?: string | null;
  } = {},
): AndroidDeviceIO {
  return {
    text: async (args) => {
      if (args[0] === "devices") {
        return (
          opts.devicesOut ??
          `List of devices attached\n${SERIAL}\tdevice\n${OTHER_SERIAL}\tdevice\n\n`
        );
      }
      if (args.includes("'ro.product.model'")) return `${opts.model ?? "Pixel 8"}\n`;
      if (args.includes("'ro.build.version.release'")) return `${opts.release ?? "14"}\n`;
      if (args.includes("'ro.build.version.sdk'")) return `${opts.sdk ?? 34}\n`;
      if (args.includes("dumpsys") && args.includes("window")) {
        return opts.foreground === null
          ? "  mCurrentFocus=null\n"
          : `  mCurrentFocus=Window{1 u0 ${opts.foreground ?? "com.acme.app/.MainActivity"}}\n`;
      }
      return "";
    },
    binary: async () => Buffer.alloc(0),
  };
}

describe("androidDeviceChecks", () => {
  it("returns no rows when allowlist is empty and android-app is not selected", async () => {
    expect(await androidDeviceChecks({ env: {}, androidAppEngineSelected: false })).toEqual([]);
  });

  it("returns one informational row when android-app is selected with no allowlist", async () => {
    const rows = await androidDeviceChecks({ env: {}, androidAppEngineSelected: true });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ name: "android-device", ok: true, info: true });
    expect(rows[0]!.enable).toContain("BROWX_ANDROID_DEVICE_ALLOWLIST");
  });

  it("passes all 8 rows when healthy and never leaks any serial or host:port", async () => {
    const rows = await androidDeviceChecks({ env: FULL_ENV, run: okRun(), io: fakeIO() });
    expect(rows).toHaveLength(8);
    expect(rows.every((r) => r.ok && !r.warn)).toBe(true);
    const dumped = JSON.stringify(rows);
    expect(dumped).not.toContain(SERIAL);
    expect(dumped).not.toContain("192.168.1.88");
    expect(dumped).not.toContain(OTHER_SERIAL);
    expect(dumped).toContain("Pixel 8");
    expect(dumped).toContain("Android 14");
    expect(dumped).toContain("API 34");
  });

  it("warns without failing doctor on missing adb, missing aapt2, emulator allowlist, unauthorized state, low API, and wrong foreground", async () => {
    const missingAdb = await androidDeviceChecks({
      env: { BROWX_ANDROID_DEVICE_ALLOWLIST: "emulator-5554" },
      run: okRun({ adbMissing: true, aapt2Missing: true }),
      io: fakeIO(),
    });
    expect(missingAdb.every((r) => r.ok)).toBe(true);
    expect(missingAdb.some((r) => r.warn && /adb not found/.test(r.detail))).toBe(true);
    expect(missingAdb.some((r) => r.warn && /emulator-<port>/.test(r.detail))).toBe(true);
    expect(missingAdb.some((r) => r.warn && /aapt2 not found/.test(r.detail))).toBe(true);

    const unauth = await androidDeviceChecks({
      env: FULL_ENV,
      run: okRun(),
      io: fakeIO({ devicesOut: `List of devices attached\n${SERIAL}\tunauthorized\n\n` }),
    });
    expect(unauth.every((r) => r.ok)).toBe(true);
    expect(unauth.some((r) => r.warn && /unauthorized/.test(r.detail))).toBe(true);

    const lowApiAndLocked = await androidDeviceChecks({
      env: FULL_ENV,
      run: okRun(),
      io: fakeIO({ sdk: 29, foreground: null }),
    });
    expect(lowApiAndLocked.every((r) => r.ok)).toBe(true);
    expect(lowApiAndLocked.some((r) => r.warn && /API 29/.test(r.detail))).toBe(true);
    expect(lowApiAndLocked.some((r) => r.warn && /no focus window/.test(r.detail))).toBe(true);

    const shadeOverApp = await androidDeviceChecks({
      env: FULL_ENV,
      run: okRun(),
      io: {
        text: async (args) => {
          if (args[0] === "devices") return `List of devices attached\n${SERIAL}\tdevice\n\n`;
          if (args.includes("dumpsys") && args.includes("window")) {
            return (
              "  mCurrentFocus=Window{1 u0 NotificationShade}\n" +
              "  mFocusedApp=ActivityRecord{2 u0 com.acme.app/.MainActivity t1}\n"
            );
          }
          if (args.includes("'ro.build.version.sdk'")) return "34\n";
          return "Pixel 8\n";
        },
        binary: async () => Buffer.alloc(0),
      },
    });
    expect(shadeOverApp.every((r) => r.ok)).toBe(true);
    expect(shadeOverApp.some((r) => r.warn && /no focus window/.test(r.detail))).toBe(true);
  });
});

describe("androidPinchChecks", () => {
  const dirs: string[] = [];
  afterEach(() => {
    while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  it("returns no rows when android-app is unselected and no override or allowlist is set", () => {
    expect(androidPinchChecks({ env: {}, androidAppEngineSelected: false })).toEqual([]);
  });

  it("returns an informational row when android-app is selected and the release pin is null", () => {
    const rows = androidPinchChecks({ env: {}, androidAppEngineSelected: true });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ name: "android-pinch", ok: true, info: true });
    expect(rows[0]!.detail).toContain("native-pinch-needs-multitouch-driver");
    expect(rows[0]!.detail).toContain("helpers/android/pinch/fetch-d8.sh");
    expect(rows[0]!.enable).toContain(ANDROID_PINCH_DEX_PATH_ENV);
    expect(rows[0]!.enable).toContain("helpers/android/pinch/build.sh");
  });

  it("reports ok for a valid read-only override and warns without failing on an unsafe path", () => {
    const dir = mkdtempSync(join(tmpdir(), "browx-doctor-pinch-"));
    chmodSync(dir, 0o700);
    dirs.push(dir);
    const dex = join(dir, "pinch.dex");
    writeFileSync(dex, Buffer.from("fake-dex"));
    chmodSync(dex, 0o400);

    const okRows = androidPinchChecks({ env: { [ANDROID_PINCH_DEX_PATH_ENV]: dex } });
    expect(okRows).toHaveLength(1);
    expect(okRows[0]).toMatchObject({ name: "android-pinch", ok: true });
    expect(okRows[0]!.warn).toBeUndefined();
    expect(okRows[0]!.detail).toContain("pinch helper override valid");

    const badRows = androidPinchChecks({
      env: { [ANDROID_PINCH_DEX_PATH_ENV]: "relative/pinch.dex" },
    });
    expect(badRows).toHaveLength(1);
    expect(badRows[0]).toMatchObject({ name: "android-pinch", ok: true, warn: true });
    expect(badRows[0]!.detail).toContain("android-pinch-unsafe-path");
  });
});
