// Unit tests for Android serial classification and the emulator-only gate.

import { describe, expect, it } from "vitest";
import { NativeDeviceError } from "./device.js";
import {
  androidDeviceAllowlistFrom,
  androidDeviceAppsFrom,
  androidDeviceUrlSchemesFrom,
  assertRequestedEmulatorSerial,
  deviceClassOf,
  isAndroidDeviceAllowlisted,
  namedAndroidDeviceSerial,
  onAndroidAppList,
  pickEmulatorSerial,
} from "./device-config.js";

function expectNativeCode(fn: () => unknown, code: string): NativeDeviceError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(NativeDeviceError);
    expect((err as NativeDeviceError).code).toBe(code);
    return err as NativeDeviceError;
  }
  throw new Error(`expected NativeDeviceError(${code})`);
}

describe("deviceClassOf", () => {
  it.each([
    ["emulator-5554", "emulator"],
    ["emulator-5556", "emulator"],
    ["0123456789ABCDEF", "device"],
    ["192.168.1.5:5555", "device"],
    ["localhost:5555", "device"],
    ["adb-XXXX._adb-tls-connect._tcp", "device"],
    ["emulator-5554x", "device"],
    ["emulator-", "device"],
    ["", "device"],
  ] as const)("classifies %j as %s", (serial, expected) => {
    expect(deviceClassOf(serial)).toBe(expected);
  });
});

describe("assertRequestedEmulatorSerial", () => {
  it("returns undefined for empty or unset values", () => {
    expect(assertRequestedEmulatorSerial(undefined)).toBeUndefined();
    expect(assertRequestedEmulatorSerial("")).toBeUndefined();
    expect(assertRequestedEmulatorSerial("   ")).toBeUndefined();
  });

  it("accepts and trims an emulator serial", () => {
    expect(assertRequestedEmulatorSerial("  emulator-5554  ")).toBe("emulator-5554");
  });

  it.each(["0123456789ABCDEF", "192.168.1.5:5555", "emulator-5554x"])(
    "refuses non-emulator requested serial %s without echoing it",
    (serial) => {
      const err = expectNativeCode(
        () => assertRequestedEmulatorSerial(serial),
        "android-device-real-refused",
      );
      expect(err.message).not.toContain(serial);
    },
  );
});

describe("pickEmulatorSerial", () => {
  it("refuses with android-device-real-refused when only physical devices are attached", () => {
    const err = expectNativeCode(
      () => pickEmulatorSerial([{ serial: "0123456789ABCDEF", state: "device" }]),
      "android-device-real-refused",
    );
    expect(err.message).not.toContain("0123456789ABCDEF");
  });

  it("refuses with android-device-real-refused even when the physical device is unauthorized", () => {
    const err = expectNativeCode(
      () => pickEmulatorSerial([{ serial: "192.168.1.5:5555", state: "unauthorized" }]),
      "android-device-real-refused",
    );
    expect(err.message).not.toContain("192.168.1.5:5555");
  });

  it("refuses with android-device-real-refused when a physical serial is explicitly requested", () => {
    const err = expectNativeCode(
      () =>
        pickEmulatorSerial(
          [
            { serial: "0123456789ABCDEF", state: "device" },
            { serial: "emulator-5554", state: "device" },
          ],
          "0123456789ABCDEF",
        ),
      "android-device-real-refused",
    );
    expect(err.message).not.toContain("0123456789ABCDEF");
  });

  it("picks the single ready emulator when a physical device is also attached", () => {
    expect(
      pickEmulatorSerial([
        { serial: "0123456789ABCDEF", state: "device" },
        { serial: "emulator-5554", state: "device" },
      ]),
    ).toBe("emulator-5554");
  });

  it("picks the named emulator when several emulators are attached", () => {
    expect(
      pickEmulatorSerial(
        [
          { serial: "emulator-5554", state: "device" },
          { serial: "emulator-5556", state: "device" },
        ],
        "emulator-5556",
      ),
    ).toBe("emulator-5556");
  });

  it("refuses with native-device-not-found when no devices are attached", () => {
    expectNativeCode(() => pickEmulatorSerial([]), "native-device-not-found");
  });

  it("refuses with native-device-not-found when a named emulator is absent, without naming physical serials", () => {
    const err = expectNativeCode(
      () => pickEmulatorSerial([{ serial: "0123456789ABCDEF", state: "device" }], "emulator-5554"),
      "native-device-not-found",
    );
    expect(err.message).not.toContain("0123456789ABCDEF");
  });

  it("refuses with native-device-ambiguous when multiple emulators are ready and none is named", () => {
    const err = expectNativeCode(
      () =>
        pickEmulatorSerial([
          { serial: "0123456789ABCDEF", state: "device" },
          { serial: "emulator-5554", state: "device" },
          { serial: "emulator-5556", state: "device" },
        ]),
      "native-device-ambiguous",
    );
    expect(err.message).toContain("emulator-5554");
    expect(err.message).toContain("emulator-5556");
    expect(err.message).not.toContain("0123456789ABCDEF");
  });
});

describe("physical-device allowlist and app-list helpers", () => {
  it("parses exact comma-separated allowlist, case-sensitive apps, and lowercased schemes", () => {
    expect(
      androidDeviceAllowlistFrom({
        BROWX_ANDROID_DEVICE_ALLOWLIST: " 0123456789ABCDEF , 192.168.1.5:5555 , 0123456789ABCDEF ",
      }),
    ).toEqual(["0123456789ABCDEF", "192.168.1.5:5555"]);
    expect(
      androidDeviceAppsFrom({
        BROWX_ANDROID_DEVICE_APPS: " com.acme.App , com.acme.app ",
      }),
    ).toEqual(["com.acme.App", "com.acme.app"]);
    expect(
      androidDeviceUrlSchemesFrom({
        BROWX_ANDROID_DEVICE_URL_SCHEMES: " MyApp:, HTTPS ",
      }),
    ).toEqual(["myapp", "https"]);
  });

  it("matches packages case-sensitively and serials exactly", () => {
    expect(onAndroidAppList(["com.acme.app"], "com.acme.app")).toBe(true);
    expect(onAndroidAppList(["com.acme.app"], "com.Acme.app")).toBe(false);
    expect(isAndroidDeviceAllowlisted("0123456789ABCDEF", ["0123456789ABCDEF"])).toBe(true);
    expect(isAndroidDeviceAllowlisted("0123456789abcdef", ["0123456789ABCDEF"])).toBe(false);
  });

  it("uses single-entry allowlist shortcut only when BROWX_ANDROID_APP_SERIAL is unset", () => {
    expect(namedAndroidDeviceSerial({ BROWX_ANDROID_DEVICE_ALLOWLIST: "0123456789ABCDEF" })).toBe(
      "0123456789ABCDEF",
    );
    expect(
      namedAndroidDeviceSerial({
        BROWX_ANDROID_DEVICE_ALLOWLIST: "0123456789ABCDEF,FEDCBA9876543210",
      }),
    ).toBeUndefined();
    expect(
      namedAndroidDeviceSerial({
        BROWX_ANDROID_DEVICE_ALLOWLIST: "0123456789ABCDEF,FEDCBA9876543210",
        BROWX_ANDROID_APP_SERIAL: "FEDCBA9876543210",
      }),
    ).toBe("FEDCBA9876543210");
    expect(
      namedAndroidDeviceSerial({
        BROWX_ANDROID_DEVICE_ALLOWLIST: "0123456789ABCDEF",
        BROWX_ANDROID_APP_SERIAL: "OFFLIST",
      }),
    ).toBeUndefined();
  });
});
