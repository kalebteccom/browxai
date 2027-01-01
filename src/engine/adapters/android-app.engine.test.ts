import { describe, it, expect } from "vitest";
import {
  engineEntry,
  engineRequiresCapability,
  engineStartTimeoutMs,
  engineUsesBrowserProfile,
} from "../registry.js";
import { NativeDeviceError } from "./android-app/device-error.js";
import { leaseAndroidSerial } from "./android-app.engine.js";

describe("android-app.engine registration and contract", () => {
  it("registers android-app as attach-only native-device engine with 60s startTimeoutMs", () => {
    const entry = engineEntry("android-app");
    expect(entry.kind).toBe("android-app");
    expect(engineRequiresCapability("android-app")).toBe("native-device");
    expect(engineUsesBrowserProfile("android-app")).toBe(false);
    expect(engineStartTimeoutMs("android-app")).toBe(60_000);
  });

  it("refuses incognito launchMode with native-incognito-not-supported", async () => {
    const entry = engineEntry("android-app");
    let caught: unknown;
    try {
      await entry.makeAdapter({ launchMode: "incognito" });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(NativeDeviceError);
    expect((caught as NativeDeviceError).code).toBe("native-incognito-not-supported");
  });

  it("leases and releases emulator serials cleanly", async () => {
    const leases = new Map<string, string>();
    const release = leaseAndroidSerial(leases, "emulator-5554", "s1");
    expect(() => leaseAndroidSerial(leases, "emulator-5554", "s2")).toThrow(/native-device-leased/);
    await release();
    const release2 = leaseAndroidSerial(leases, "emulator-5554", "s2");
    await release2();
    expect(leases.size).toBe(0);
  });
});
