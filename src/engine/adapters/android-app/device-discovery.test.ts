// Unit tests for Android physical-device discovery and allowlist partitioning (RFC 0017 D12).

import { describe, expect, it } from "vitest";
import type { AndroidDeviceIO } from "./device.js";
import { partitionAndroidDevices } from "./device-discovery.js";
import { AndroidEmulatorAdapter } from "./emulator.js";

describe("partitionAndroidDevices", () => {
  it("separates emulators, allowlisted physical devices, and counts unlisted physical devices", () => {
    const res = partitionAndroidDevices(
      [
        { serial: "emulator-5554", state: "device" },
        { serial: "0123456789ABCDEF", state: "device" },
        { serial: "192.168.1.9:5555", state: "unauthorized" },
      ],
      ["0123456789ABCDEF"],
    );
    expect(res.emulators.map((d) => d.serial)).toEqual(["emulator-5554"]);
    expect(res.allowedPhysical.map((d) => d.serial)).toEqual(["0123456789ABCDEF"]);
    expect(res.notAllowedCount).toBe(1);
  });
});

describe("AndroidEmulatorAdapter.listDevices with BROWX_ANDROID_DEVICE_ALLOWLIST", () => {
  it("lists emulators and allowlisted physical devices while never running getprop on unlisted ones", async () => {
    const calls: string[][] = [];
    const io: AndroidDeviceIO = {
      text: async (args) => {
        calls.push([...args]);
        if (args[0] === "devices") {
          return [
            "List of devices attached",
            "emulator-5554\tdevice",
            "ALLOWLISTED_PHONE\tdevice",
            "UNLISTED_PHONE\tdevice",
            "",
          ].join("\n");
        }
        if (args.includes("'ro.product.model'")) return "Pixel 9\n";
        if (args.includes("'ro.build.version.release'")) return "15\n";
        if (args.includes("'ro.build.version.sdk'")) return "35\n";
        return "";
      },
      binary: async () => Buffer.alloc(0),
    };

    const adapter = new AndroidEmulatorAdapter({ io });
    const listing = await adapter.listDevices({
      BROWX_ANDROID_DEVICE_ALLOWLIST: "ALLOWLISTED_PHONE",
    });

    expect(listing.androidDevicesNotAllowed).toBe(1);
    expect(
      listing.devices.map((d) => ({ serial: d.serial, emulator: d.emulator, model: d.model })),
    ).toEqual([
      { serial: "emulator-5554", emulator: true, model: "Pixel 9" },
      { serial: "ALLOWLISTED_PHONE", emulator: false, model: "Pixel 9" },
    ]);
    expect(calls.some((argv) => argv.includes("UNLISTED_PHONE"))).toBe(false);
  });
});
