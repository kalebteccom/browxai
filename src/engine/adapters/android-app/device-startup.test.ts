// Unit tests for the physical-device startup warning (RFC 0017 G13).

import { describe, expect, it } from "vitest";
import type { AndroidDeviceIO } from "./device.js";
import { androidDeviceTargetWarning } from "./device-startup.js";

describe("androidDeviceTargetWarning", () => {
  it("returns undefined and never calls adb when BROWX_ANDROID_DEVICE_ALLOWLIST is empty", async () => {
    const calls: string[][] = [];
    const io: AndroidDeviceIO = {
      text: async (args) => {
        calls.push([...args]);
        return "";
      },
      binary: async () => Buffer.alloc(0),
    };
    expect(await androidDeviceTargetWarning({}, io)).toBeUndefined();
    expect(calls).toEqual([]);
  });

  it("prints model, Android release, and allowlisted app count without leaking serial or host:port", async () => {
    const serial = "192.168.1.55:5555";
    const io: AndroidDeviceIO = {
      text: async (args) => {
        if (args[0] === "devices") return `List of devices attached\n${serial}\tdevice\n\n`;
        if (args.includes("'ro.product.model'")) return "Pixel 8\n";
        if (args.includes("'ro.build.version.release'")) return "14\n";
        return "";
      },
      binary: async () => Buffer.alloc(0),
    };
    const line = await androidDeviceTargetWarning(
      {
        BROWX_ANDROID_DEVICE_ALLOWLIST: serial,
        BROWX_ANDROID_DEVICE_APPS: "com.acme.a,com.acme.b",
      },
      io,
    );
    expect(line).toBeDefined();
    expect(line).toContain("Pixel 8");
    expect(line).toContain("Android 14");
    expect(line).toContain("2 allowlisted apps");
    expect(line).not.toContain(serial);
    expect(line).not.toContain("192.168.1.55");
  });

  it("handles absent device cleanly without failing", async () => {
    const io: AndroidDeviceIO = {
      text: async () => "List of devices attached\n\n",
      binary: async () => Buffer.alloc(0),
    };
    const line = await androidDeviceTargetWarning(
      {
        BROWX_ANDROID_DEVICE_ALLOWLIST: "0123456789ABCDEF",
        BROWX_ANDROID_DEVICE_APPS: "com.acme.a",
      },
      io,
    );
    expect(line).toContain("no allowlisted physical device ready right now");
    expect(line).toContain("1 allowlisted app");
    expect(line).not.toContain("0123456789ABCDEF");
  });
});
