// Unit tests for AndroidEmulatorAdapter device discovery: emulators are
// described via getprop, while non-emulator devices are counted only and never
// probed.

import { EventEmitter } from "node:events";
import type { spawn } from "node:child_process";
import { describe, expect, it } from "vitest";
import type { AndroidDeviceIO } from "./device.js";
import { AndroidEmulatorAdapter, emulatorCandidates, startEmulatorDetached } from "./emulator.js";

function fakeIO(devicesOutput: string): { io: AndroidDeviceIO; calls: string[][] } {
  const calls: string[][] = [];
  const io: AndroidDeviceIO = {
    text: async (args) => {
      calls.push([...args]);
      if (args[0] === "devices") return devicesOutput;
      if (args[0] === "-s" && args[2] === "shell" && args[3] === "getprop") {
        const prop = args[4];
        if (prop === "'ro.product.model'") return "sdk_gphone64_arm64\n";
        if (prop === "'ro.build.version.release'") return "14\n";
        if (prop === "'ro.build.version.sdk'") return "34\n";
      }
      return "";
    },
    binary: async (args) => {
      calls.push([...args]);
      return Buffer.alloc(0);
    },
  };
  return { io, calls };
}

describe("AndroidEmulatorAdapter.listDevices", () => {
  it("lists emulators only, counts physical devices, and never runs getprop on physical serials", async () => {
    const { io, calls } = fakeIO(
      [
        "List of devices attached",
        "emulator-5554\tdevice",
        "0123456789ABCDEF\tdevice",
        "192.168.1.5:5555\tunauthorized",
        "",
      ].join("\n"),
    );
    const adapter = new AndroidEmulatorAdapter({ io });
    const listing = await adapter.listDevices();

    expect(listing).toEqual({
      devices: [
        {
          serial: "emulator-5554",
          state: "device",
          emulator: true,
          model: "sdk_gphone64_arm64",
          release: "14",
          sdk: 34,
        },
      ],
      androidDevicesNotAllowed: 2,
    });
    expect(calls.some((argv) => argv.includes("0123456789ABCDEF"))).toBe(false);
    expect(calls.some((argv) => argv.includes("192.168.1.5:5555"))).toBe(false);
  });

  it("returns empty devices and count 1 with only adb devices called when only a physical device is attached", async () => {
    const { io, calls } = fakeIO("List of devices attached\n0123456789ABCDEF\tdevice\n\n");
    const adapter = new AndroidEmulatorAdapter({ io });
    const listing = await adapter.listDevices();

    expect(listing).toEqual({ devices: [], androidDevicesNotAllowed: 1 });
    expect(calls).toEqual([["devices"]]);
  });

  it("lists offline emulators with their state without calling getprop", async () => {
    const { io, calls } = fakeIO("List of devices attached\nemulator-5554\toffline\n\n");
    const adapter = new AndroidEmulatorAdapter({ io });
    const listing = await adapter.listDevices();

    expect(listing).toEqual({
      devices: [{ serial: "emulator-5554", state: "offline", emulator: true }],
      androidDevicesNotAllowed: 0,
    });
    expect(calls).toEqual([["devices"]]);
  });

  it("refuses shutdown on a non-emulator serial", async () => {
    const { io, calls } = fakeIO("List of devices attached\n");
    const adapter = new AndroidEmulatorAdapter({ io });
    await expect(adapter.shutdown("0123456789ABCDEF")).rejects.toThrow(/native-shutdown-refused/);
    expect(calls).toEqual([]);
  });
});

describe("emulatorCandidates", () => {
  it("uses emulator.exe and case-insensitive SDK env vars on win32", () => {
    expect(
      emulatorCandidates(
        {
          Android_Home: "C:\\Users\\demo\\AppData\\Local\\Android\\Sdk",
          ANDROID_SDK_ROOT: "D:\\Android\\Sdk",
        },
        "win32",
      ),
    ).toEqual([
      "emulator.exe",
      "C:\\Users\\demo\\AppData\\Local\\Android\\Sdk\\emulator\\emulator.exe",
      "D:\\Android\\Sdk\\emulator\\emulator.exe",
    ]);
  });

  it("keeps POSIX emulator candidates unchanged on linux", () => {
    expect(emulatorCandidates({ ANDROID_HOME: "/opt/android" }, "linux")).toEqual([
      "emulator",
      "/opt/android/emulator/emulator",
    ]);
  });
});

describe("startEmulatorDetached", () => {
  /** A spawn whose child fails with an `error` event unless `runs(bin)`. */
  function fakeSpawn(runs: (bin: string) => boolean) {
    const tried: string[] = [];
    const spawnFn = ((bin: string) => {
      tried.push(bin);
      const child = Object.assign(new EventEmitter(), { unref: () => undefined });
      queueMicrotask(() =>
        runs(bin) ? child.emit("spawn") : child.emit("error", new Error("spawn ENOENT")),
      );
      return child;
    }) as unknown as typeof spawn;
    return { spawnFn, tried };
  }

  it("moves to the SDK copy when the one on PATH is missing", async () => {
    const { spawnFn, tried } = fakeSpawn((bin) => bin.includes("sdk"));
    await startEmulatorDetached(["-avd", "a"], spawnFn, { ANDROID_HOME: "/sdk" });
    expect(tried).toHaveLength(2);
  });

  it("refuses when no candidate starts", async () => {
    const { spawnFn } = fakeSpawn(() => false);
    await expect(startEmulatorDetached([], spawnFn, {})).rejects.toThrow(/emulator-missing/);
  });
});

describe("AndroidEmulatorAdapter.boot", () => {
  it("stops waiting when the emulator process fails", async () => {
    const { io } = fakeIO("List of devices attached\n");
    const child = Object.assign(new EventEmitter(), { unref: () => undefined });
    const spawnFn = (() => {
      queueMicrotask(() => child.emit("spawn"));
      return child;
    }) as unknown as typeof spawn;
    let polls = 0;
    const adapter = new AndroidEmulatorAdapter({
      io,
      runEmulator: async () => "pixel\n",
      startEmulator: (args) => startEmulatorDetached(args, spawnFn, {}),
      portFree: async () => true,
      sleep: async () => {
        polls += 1;
        if (polls === 2) child.emit("exit", 1, null);
      },
      now: () => polls * 2_000,
    });
    await expect(adapter.boot("pixel")).rejects.toThrow(/^native-boot-failed: .*exit code 1/);
    expect(polls).toBe(2);
  });

  /** A machine where a started emulator is listed at its port and booted, unless
   *  its AVD already runs: that process ends with an error, as the real one does. */
  function machine(opts: { attached?: string[]; busy?: number[]; neverBoots?: boolean } = {}) {
    const attached = new Set(opts.attached);
    const running = new Set<string>();
    const ports: number[] = [];
    let clock = 0;
    const adapter = () =>
      new AndroidEmulatorAdapter({
        io: {
          text: async (args) => {
            if (args[0] === "devices") {
              return ["List of devices attached", ...[...attached].map((s) => `${s}\tdevice`)].join(
                "\n",
              );
            }
            const command = args.join(" ");
            if (command.includes("sys.boot_completed")) return opts.neverBoots ? "0" : "1";
            return command.includes("packages") ? "package:com.demo\n" : "";
          },
          binary: async () => Buffer.alloc(0),
        },
        runEmulator: async () => "pixel\ntablet\n",
        startEmulator: async (args) => {
          const avd = args[args.indexOf("-avd") + 1]!;
          const port = Number(args[args.indexOf("-port") + 1]);
          ports.push(port);
          if (running.has(avd)) return { failure: () => "exit code 1" };
          running.add(avd);
          attached.add(`emulator-${port}`);
          return { failure: () => undefined };
        },
        portFree: async (port) => !opts.busy?.includes(port),
        sleep: async () => void (clock += 2_000),
        now: () => clock,
      });
    return { adapter, attached, ports };
  }

  it("gives each of two boots at once its own device", async () => {
    const { adapter, ports } = machine();
    const booted = await Promise.all([adapter().boot("pixel"), adapter().boot("tablet")]);
    expect(booted.map((d) => d.serial)).toEqual(ports.map((port) => `emulator-${port}`));
    expect(new Set(ports).size).toBe(2);
  });

  it("boots one AVD once when it is asked for twice at once", async () => {
    const { adapter } = machine();
    const [first, second] = await Promise.allSettled([
      adapter().boot("pixel"),
      adapter().boot("pixel"),
    ]);
    expect(first).toMatchObject({ status: "fulfilled", value: { serial: "emulator-5554" } });
    expect(String((second as PromiseRejectedResult).reason)).toMatch(/native-boot-failed: /);
  });

  it("skips ports of listed devices and ports in use, also for adb", async () => {
    const { adapter } = machine({ attached: ["emulator-5554"], busy: [5556, 5559] });
    expect((await adapter().boot("pixel")).serial).toBe("emulator-5560");
  });

  it("gives the port back after a boot that failed or ran out of time", async () => {
    const stuck = machine({ neverBoots: true });
    await expect(stuck.adapter().boot("pixel")).rejects.toThrow(/^native-boot-timeout: /);
    await expect(stuck.adapter().boot("pixel")).rejects.toThrow(/^native-boot-failed: /);
    expect((await machine().adapter().boot("pixel")).serial).toBe("emulator-5554");
  });

  it("refuses when every port is taken", async () => {
    const all = Array.from({ length: 16 }, (_, i) => `emulator-${5554 + i * 2}`);
    const { adapter, ports } = machine({ attached: all });
    await expect(adapter().boot("pixel")).rejects.toThrow(/^native-boot-failed: no free emulator/);
    expect(ports).toEqual([]);
  });
});
