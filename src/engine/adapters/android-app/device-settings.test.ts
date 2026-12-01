// Unit tests for step-1 physical-device settings validation (RFC 0017 section 3).

import { describe, expect, it } from "vitest";
import { NativeDeviceError } from "./device.js";
import {
  androidDeviceSettingsFrom,
  isSystemAppPrefix,
  resolveAndroidSessionTarget,
} from "./device-settings.js";

const VALID_ENV: NodeJS.ProcessEnv = {
  BROWX_ANDROID_DEVICE_ALLOWLIST: "0123456789ABCDEF",
  BROWX_ANDROID_DEVICE_APPS: "com.acme.app,com.acme.other",
  BROWX_ANDROID_APP_ID: "com.acme.app",
};

function expectCode(fn: () => unknown, code: string): NativeDeviceError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(NativeDeviceError);
    expect((err as NativeDeviceError).code).toBe(code);
    return err as NativeDeviceError;
  }
  throw new Error(`expected NativeDeviceError(${code})`);
}

describe("isSystemAppPrefix", () => {
  it.each([
    ["android", true],
    ["android.ext.services", true],
    ["com.android.settings", true],
    ["com.google.android.gms", true],
    ["com.acme.app", false],
    ["COM.ANDROID.settings", false],
  ] as const)("classifies %j as %s", (pkg, expected) => {
    expect(isSystemAppPrefix(pkg)).toBe(expected);
  });
});

describe("androidDeviceSettingsFrom", () => {
  it("parses valid settings with the single-entry allowlist shortcut", () => {
    const s = androidDeviceSettingsFrom({
      ...VALID_ENV,
      BROWX_ANDROID_DEVICE_URL_SCHEMES: "MyApp:, https",
    });
    expect(s.serial).toBe("0123456789ABCDEF");
    expect(s.apps).toEqual(["com.acme.app", "com.acme.other"]);
    expect(s.appId).toBe("com.acme.app");
    expect(s.schemes).toEqual(["myapp", "https"]);
    expect(s.limits.input).toBe(3_000);
  });

  it("refuses empty allowlist without echoing any requested physical serial", () => {
    const err = expectCode(
      () =>
        androidDeviceSettingsFrom({
          ...VALID_ENV,
          BROWX_ANDROID_DEVICE_ALLOWLIST: "",
          BROWX_ANDROID_APP_SERIAL: "192.168.1.9:5555",
        }),
      "android-device-not-allowlisted",
    );
    expect(err.message).not.toContain("192.168.1.9:5555");
  });

  it("refuses a multi-entry allowlist when BROWX_ANDROID_APP_SERIAL is unset", () => {
    expectCode(
      () =>
        androidDeviceSettingsFrom({
          ...VALID_ENV,
          BROWX_ANDROID_DEVICE_ALLOWLIST: "0123456789ABCDEF,FEDCBA9876543210",
        }),
      "android-device-not-allowlisted",
    );
  });

  it("refuses a requested serial not on the allowlist without echoing it", () => {
    const err = expectCode(
      () =>
        androidDeviceSettingsFrom({
          ...VALID_ENV,
          BROWX_ANDROID_APP_SERIAL: "OFFLIST_SERIAL",
        }),
      "android-device-not-allowlisted",
    );
    expect(err.message).not.toContain("OFFLIST_SERIAL");
  });

  it("refuses an emulator serial listed in BROWX_ANDROID_DEVICE_ALLOWLIST", () => {
    expectCode(
      () =>
        androidDeviceSettingsFrom({
          ...VALID_ENV,
          BROWX_ANDROID_DEVICE_ALLOWLIST: "emulator-5554",
        }),
      "android-device-not-allowlisted",
    );
  });

  it("refuses a mixed allowlist containing any emulator serial even when BROWX_ANDROID_APP_SERIAL names a physical serial", () => {
    expectCode(
      () =>
        androidDeviceSettingsFrom({
          ...VALID_ENV,
          BROWX_ANDROID_DEVICE_ALLOWLIST: "emulator-5554,0123456789ABCDEF",
          BROWX_ANDROID_APP_SERIAL: "0123456789ABCDEF",
        }),
      "android-device-not-allowlisted",
    );
  });

  it("refuses missing BROWX_ANDROID_APP_ID", () => {
    expectCode(
      () => androidDeviceSettingsFrom({ ...VALID_ENV, BROWX_ANDROID_APP_ID: "" }),
      "android-app-no-package",
    );
  });

  it("refuses a system app prefix as BROWX_ANDROID_APP_ID even if listed", () => {
    expectCode(
      () =>
        androidDeviceSettingsFrom({
          ...VALID_ENV,
          BROWX_ANDROID_DEVICE_APPS: "com.android.settings",
          BROWX_ANDROID_APP_ID: "com.android.settings",
        }),
      "android-device-system-app",
    );
  });

  it("enforces exact case-sensitive match between BROWX_ANDROID_APP_ID and BROWX_ANDROID_DEVICE_APPS", () => {
    expectCode(
      () =>
        androidDeviceSettingsFrom({
          ...VALID_ENV,
          BROWX_ANDROID_DEVICE_APPS: "com.Acme.App",
          BROWX_ANDROID_APP_ID: "com.acme.app",
        }),
      "android-device-app-not-allowed",
    );
    expectCode(
      () =>
        androidDeviceSettingsFrom({
          ...VALID_ENV,
          BROWX_ANDROID_DEVICE_APPS: "com.acme",
          BROWX_ANDROID_APP_ID: "com.acme.app",
        }),
      "android-device-app-not-allowed",
    );
  });

  it("refuses mistyped rate limits at step 1", () => {
    expectCode(
      () =>
        androidDeviceSettingsFrom({
          ...VALID_ENV,
          BROWX_ANDROID_DEVICE_MAX_INPUTS: "lots",
        }),
      "android-device-rate-limit-invalid",
    );
  });
});

describe("resolveAndroidSessionTarget", () => {
  it("selects emulator with zero physical-device env vars set", () => {
    expect(resolveAndroidSessionTarget({})).toEqual({ kind: "emulator" });
    expect(resolveAndroidSessionTarget({ BROWX_ANDROID_APP_SERIAL: "emulator-5554" })).toEqual({
      kind: "emulator",
      serial: "emulator-5554",
    });
  });

  it("keeps explicit emulator serial on emulator lane even when a physical allowlist is present", () => {
    expect(
      resolveAndroidSessionTarget({
        BROWX_ANDROID_APP_SERIAL: "emulator-5554",
        BROWX_ANDROID_DEVICE_ALLOWLIST: "0123456789ABCDEF",
      }),
    ).toEqual({ kind: "emulator", serial: "emulator-5554" });
  });

  it("refuses an explicit physical serial when allowlist is missing", () => {
    expectCode(
      () => resolveAndroidSessionTarget({ BROWX_ANDROID_APP_SERIAL: "0123456789ABCDEF" }),
      "android-device-not-allowlisted",
    );
  });

  it("selects physical device lane when allowlist and required env vars are set", () => {
    const target = resolveAndroidSessionTarget(VALID_ENV);
    expect(target.kind).toBe("device");
    if (target.kind === "device") {
      expect(target.settings.serial).toBe("0123456789ABCDEF");
      expect(target.settings.appId).toBe("com.acme.app");
    }
  });
});
