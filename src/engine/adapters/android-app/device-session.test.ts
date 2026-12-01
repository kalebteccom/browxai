// Unit tests for the 5-step physical-device session open order (RFC 0017 section 3).

import { describe, expect, it } from "vitest";
import { NativeDeviceError, type AndroidDeviceIO } from "./device.js";
import { launchAndroidDeviceSession } from "./device-session.js";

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
      if (args.includes("pm") && args.includes("-s")) {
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
});
