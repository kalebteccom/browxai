import { describe, it, expect, vi } from "vitest";
import { NoAndroidDeviceError } from "./adb.js";
import { NativeDeviceError } from "./android-app/device-error.js";
import { discoverWebViewSocket, selectAndroidCdpDevice } from "./android-cdp-policy.js";

describe("selectAndroidCdpDevice — requested emulator diagnostics", () => {
  it("preserves NoAndroidDeviceError, names requestedSerial, and lists seen/ready emulators", () => {
    const rows = [
      { serial: "emulator-5554", state: "offline" },
      { serial: "emulator-5556", state: "device" },
    ];
    let caught: unknown;
    try {
      selectAndroidCdpDevice(rows, {}, "emulator-5558");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(NoAndroidDeviceError);
    expect((caught as NoAndroidDeviceError).devices).toEqual(rows);
    const message = (caught as Error).message;
    expect(message).toContain("no-device:");
    expect(message).toContain("emulator-5558");
    expect(message).toContain("emulator-5554 (offline)");
    expect(message).toContain("emulator-5556 (device)");
    expect(message).toContain("Ready emulators: emulator-5556");
  });

  it("reports 'none' when no emulators are seen or ready", () => {
    let caught: unknown;
    try {
      selectAndroidCdpDevice([], {}, "emulator-5554");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(NoAndroidDeviceError);
    const message = (caught as Error).message;
    expect(message).toContain("emulator-5554");
    expect(message).toContain("Seen emulators: none");
    expect(message).toContain("Ready emulators: none");
  });
});

describe("discoverWebViewSocket — pidof error classification", () => {
  it.each([
    "adb: device offline",
    "adb: device unauthorized",
    "adb: device 'emulator-5554' not found",
    "adb: no devices/emulators found",
    "adb shell pidof com.acme.app failed: error: protocol fault (couldn't read status)",
    "adb: cannot connect to daemon",
    "adb: device still authorizing",
    "adb shell pidof com.acme.app timed out after 10000ms",
    "error: closed",
    "adb-failed: ECONNRESET",
    "adb-failed: ECONNREFUSED",
    "adb-failed: ETIMEDOUT",
    "adb-failed: operation aborted",
  ])("rethrows transport/auth/timeout error instead of masking: %s", async (msg) => {
    const runAdb = vi.fn(async () => {
      throw new Error(msg);
    });
    await expect(discoverWebViewSocket(runAdb, "emulator-5554", "com.acme.app")).rejects.toThrow(
      msg,
    );
  });

  it("rethrows NativeDeviceError from pidof unchanged", async () => {
    const runAdb = vi.fn(async () => {
      throw new NativeDeviceError("custom-native", "policy refused");
    });
    await expect(discoverWebViewSocket(runAdb, "emulator-5554", "com.acme.app")).rejects.toThrow(
      /custom-native/,
    );
  });

  it("strips echoed adb command prefix so package names containing 'offline' do not false-positive", async () => {
    const runAdb = vi.fn(async () => {
      throw new Error("adb shell pidof com.offline.reader failed: exit 1");
    });
    await expect(
      discoverWebViewSocket(runAdb, "emulator-5554", "com.offline.reader"),
    ).rejects.toThrow(/android-webview-not-running/);

    const runPhysical = vi.fn(async () => {
      throw new Error("adb -s ZY223ALLOW shell pidof 'com.offline.reader' failed: exit 1");
    });
    await expect(
      discoverWebViewSocket(runPhysical, "ZY223ALLOW", "com.offline.reader"),
    ).rejects.toThrow(/android-webview-not-running/);

    const runEmptyStderr = vi.fn(async () => {
      throw new Error(
        "adb -s emulator-5554 shell pidof 'com.offline.reader' failed: " +
          "Command failed: adb -s emulator-5554 shell pidof 'com.offline.reader'\n",
      );
    });
    await expect(
      discoverWebViewSocket(runEmptyStderr, "emulator-5554", "com.offline.reader"),
    ).rejects.toThrow(/android-webview-not-running/);
  });

  it("rethrows masked physical offline error without leaking serial", async () => {
    const runPhysicalOffline = vi.fn(async () => {
      throw new Error(
        "adb -s ZY223ALLOW shell pidof 'com.offline.reader' failed: error: device offline",
      );
    });
    let caught: unknown;
    try {
      await discoverWebViewSocket(runPhysicalOffline, "ZY223ALLOW", "com.offline.reader");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    const msg = (caught as Error).message;
    expect(msg).toContain("offline");
    expect(msg).toContain("<device>");
    expect(msg).not.toContain("ZY223ALLOW");
  });

  it("still maps plain non-zero exit (no PID) to android-webview-not-running", async () => {
    const runAdb = vi.fn(async () => {
      throw new Error("adb shell pidof com.acme.app failed: exit 1");
    });
    await expect(discoverWebViewSocket(runAdb, "emulator-5554", "com.acme.app")).rejects.toThrow(
      /android-webview-not-running/,
    );
  });
});
