// Unit tests for the 5-step physical-device session open order (RFC 0017 section 3).

import { describe, expect, it, vi } from "vitest";
import { leaseAndroidSerial } from "../android-app.engine.js";
import { NativeDeviceError, type AndroidDeviceIO } from "./device.js";
import { launchAndroidDeviceSession } from "./device-session.js";
import type { AndroidPhoneDevice } from "./phone-device.js";

const SERIAL = "192.168.1.77:5555";
const BASE_ENV: NodeJS.ProcessEnv = {
  BROWX_ANDROID_DEVICE_ALLOWLIST: SERIAL,
  BROWX_ANDROID_DEVICE_APPS: "com.acme.app",
  BROWX_ANDROID_APP_ID: "com.acme.app",
};

function makeIO(opts: {
  devicesOut?: string;
  foreground?: string | null;
  systemPackages?: string[];
  resolveActivity?: string;
}) {
  const calls: string[][] = [];
  const io: AndroidDeviceIO = {
    text: async (args) => {
      calls.push([...args]);
      if (args[0] === "devices") {
        return opts.devicesOut ?? `List of devices attached\n${SERIAL}\tdevice\n\n`;
      }
      const rest = args[0] === "-s" ? args.slice(2) : args;
      if (rest.includes("pm") && rest.includes("-s")) {
        return (opts.systemPackages ?? ["com.android.settings"])
          .map((p) => `package:${p}`)
          .join("\n");
      }
      if (args.includes("resolve-activity")) {
        return opts.resolveActivity ?? "priority=0\ncom.acme.app/.MainActivity\n";
      }
      if (args.includes("dumpsys") && args.includes("window")) {
        return opts.foreground === null
          ? "  mCurrentFocus=null\n"
          : `  mCurrentFocus=Window{1 u0 ${opts.foreground ?? "com.acme.app/.MainActivity"}}\n`;
      }
      return "";
    },
    binary: async () => Buffer.alloc(0),
  };
  return { io, calls };
}

function makeLeaseTracker() {
  const held = new Map<string, string>();
  const released: string[] = [];
  const lease = (serial: string, sessionId: string) => {
    const cur = held.get(serial);
    if (cur && cur !== sessionId) {
      throw new NativeDeviceError("native-device-leased", "already leased");
    }
    held.set(serial, sessionId);
    return async () => {
      if (held.get(serial) === sessionId) {
        held.delete(serial);
        released.push(serial);
      }
    };
  };
  return { held, released, lease };
}

async function expectCode(p: Promise<unknown>, code: string): Promise<NativeDeviceError> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(NativeDeviceError);
    expect((err as NativeDeviceError).code).toBe(code);
    return err as NativeDeviceError;
  }
  throw new Error(`expected NativeDeviceError(${code})`);
}

describe("launchAndroidDeviceSession (RFC 0017 section 3)", () => {
  it("refuses step 1 invalid settings before calling adb", async () => {
    const { io, calls } = makeIO({});
    const { lease } = makeLeaseTracker();
    await expectCode(
      launchAndroidDeviceSession({
        env: { ...BASE_ENV, BROWX_ANDROID_APP_ID: "" },
        sessionId: "s1",
        lease,
        io,
      }),
      "android-app-no-package",
    );
    expect(calls).toEqual([]);
  });

  it("refuses unauthorized and offline/absent devices at step 2 without leaking serial", async () => {
    const { lease, held } = makeLeaseTracker();

    const unauth = makeIO({ devicesOut: `List of devices attached\n${SERIAL}\tunauthorized\n\n` });
    const err1 = await expectCode(
      launchAndroidDeviceSession({ env: BASE_ENV, sessionId: "s1", lease, io: unauth.io }),
      "android-device-unauthorized",
    );
    expect(err1.message).not.toContain(SERIAL);
    expect(held.size).toBe(0);

    const offline = makeIO({ devicesOut: `List of devices attached\n${SERIAL}\toffline\n\n` });
    const err2 = await expectCode(
      launchAndroidDeviceSession({ env: BASE_ENV, sessionId: "s1", lease, io: offline.io }),
      "android-device-disconnected",
    );
    expect(err2.message).not.toContain(SERIAL);
    expect(held.size).toBe(0);

    const absent = makeIO({ devicesOut: "List of devices attached\n\n" });
    await expectCode(
      launchAndroidDeviceSession({ env: BASE_ENV, sessionId: "s1", lease, io: absent.io }),
      "android-device-disconnected",
    );
    expect(held.size).toBe(0);
  });

  it("releases the lease if step 4 launch is not frontmost (locked screen / obscured)", async () => {
    const { io } = makeIO({ foreground: null });
    const { lease, held, released } = makeLeaseTracker();
    await expectCode(
      launchAndroidDeviceSession({ env: BASE_ENV, sessionId: "s1", lease, io }),
      "android-device-launch-not-frontmost",
    );
    expect(held.size).toBe(0);
    expect(released).toEqual([SERIAL]);
  });

  it("refuses if BROWX_ANDROID_APP_ID is reported as a system app by pm list packages -s and releases lease", async () => {
    const { io } = makeIO({ systemPackages: ["com.acme.app"] });
    const { lease, held, released } = makeLeaseTracker();
    await expectCode(
      launchAndroidDeviceSession({ env: BASE_ENV, sessionId: "s1", lease, io }),
      "android-device-app-not-allowed",
    );
    expect(held.size).toBe(0);
    expect(released).toEqual([SERIAL]);
  });

  it("wires appGuard on open and force-stops the allowlisted app then releases lease on close (G14)", async () => {
    const { io, calls } = makeIO({});
    const { lease, held, released } = makeLeaseTracker();
    const handle = await launchAndroidDeviceSession({
      env: BASE_ENV,
      sessionId: "s1",
      lease,
      io,
    });
    expect(handle.appGuard).toBeDefined();
    expect(handle.app).toEqual({ appId: "com.acme.app", activity: "com.acme.app/.MainActivity" });
    expect(held.get(SERIAL)).toBe("s1");

    // Second session contending on the same serial gets native-device-leased.
    await expectCode(
      launchAndroidDeviceSession({ env: BASE_ENV, sessionId: "s2", lease, io }),
      "native-device-leased",
    );

    await handle.close();
    expect(calls).toContainEqual(["-s", SERIAL, "shell", "am", "force-stop", "'com.acme.app'"]);
    expect(held.size).toBe(0);
    expect(released).toEqual([SERIAL]);
  });

  it("deduplicates concurrent close() calls", async () => {
    let forceStops = 0;
    const { io } = makeIO({});
    const wrappedIO: AndroidDeviceIO = {
      text: async (args) => {
        if (args.includes("force-stop")) {
          forceStops += 1;
          await new Promise((r) => setTimeout(r, 10));
          return "";
        }
        return io.text(args);
      },
      binary: io.binary,
    };
    const { lease, held, released } = makeLeaseTracker();
    const handle = await launchAndroidDeviceSession({
      env: BASE_ENV,
      sessionId: "s-close-once",
      lease,
      io: wrappedIO,
    });

    await Promise.all([handle.close(), handle.close()]);
    expect(forceStops).toBe(1);
    expect(held.size).toBe(0);
    expect(released).toEqual([SERIAL]);
  });

  it("still releases lease via finally when terminateOnClose rejects", async () => {
    const { io } = makeIO({});
    const { lease, held, released } = makeLeaseTracker();
    const handle = await launchAndroidDeviceSession({
      env: BASE_ENV,
      sessionId: "s-close-throw",
      lease,
      io,
    });
    const spy = vi
      .spyOn(handle.device as AndroidPhoneDevice, "terminateOnClose")
      .mockRejectedValueOnce(new Error("terminate failed"));

    await expect(Promise.all([handle.close(), handle.close()])).rejects.toThrow(/terminate failed/);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(held.size).toBe(0);
    expect(released).toEqual([SERIAL]);
  });

  it("leaseAndroidSerial masks physical serials and host:port on contention while keeping emulator serials named", async () => {
    const leases = new Map<string, string>();
    const releasePhone = leaseAndroidSerial(leases, SERIAL, "owner-session");
    try {
      let caught: unknown;
      try {
        leaseAndroidSerial(leases, SERIAL, "other-session");
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(NativeDeviceError);
      expect((caught as NativeDeviceError).code).toBe("native-device-leased");
      expect((caught as NativeDeviceError).message).toContain("the allowlisted physical device");
      expect((caught as NativeDeviceError).message).toContain("owner-session");
      expect((caught as NativeDeviceError).message).not.toContain(SERIAL);
      expect((caught as NativeDeviceError).message).not.toContain("192.168.1.77");
    } finally {
      await releasePhone();
    }

    const releaseEmu = leaseAndroidSerial(leases, "emulator-5554", "emu-owner");
    try {
      expect(() => leaseAndroidSerial(leases, "emulator-5554", "emu-other")).toThrow(
        /device "emulator-5554" is already leased by session "emu-owner"/,
      );
    } finally {
      await releaseEmu();
    }
  });
});
