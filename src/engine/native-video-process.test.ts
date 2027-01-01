import { describe, expect, it } from "vitest";
import { EventEmitter } from "node:events";
import type { ChildProcess, spawn } from "node:child_process";
import {
  androidScreenrecordStopArgs,
  spawnNativeVideoProcess,
  wrapAndroidScreenrecordLaunchArgs,
} from "./native-video-process.js";

describe("wrapAndroidScreenrecordLaunchArgs and androidScreenrecordStopArgs", () => {
  it("wraps adb screenrecord to echo its on-device PID and builds targeted kill -INT <pid> args", () => {
    const args = ["-s", "emulator-5554", "shell", "screenrecord", "/sdcard/video.mp4"];
    expect(wrapAndroidScreenrecordLaunchArgs("C:\\Android\\platform-tools\\adb.exe", args)).toEqual(
      ["-s", "emulator-5554", "shell", "screenrecord /sdcard/video.mp4 & echo $!; wait $!"],
    );
    expect(androidScreenrecordStopArgs("C:\\Android\\platform-tools\\adb.exe", args, 9876)).toEqual(
      ["-s", "emulator-5554", "shell", "kill", "-INT", "9876"],
    );

    expect(
      androidScreenrecordStopArgs("adb", ["shell", "screenrecord", "/sdcard/v.mp4"], 4321),
    ).toEqual(["shell", "kill", "-INT", "4321"]);

    expect(androidScreenrecordStopArgs("adb", args, 0)).toBeUndefined();
    expect(androidScreenrecordStopArgs("adb", args, -5)).toBeUndefined();
    expect(
      wrapAndroidScreenrecordLaunchArgs("xcrun", ["simctl", "io", "booted", "recordVideo"]),
    ).toBeUndefined();
    expect(
      androidScreenrecordStopArgs("xcrun", ["simctl", "io", "booted", "recordVideo"], 123),
    ).toBeUndefined();
  });
});

describe("spawnNativeVideoProcess with adb screenrecord", () => {
  function makeFakeChild() {
    const stdout = Object.assign(new EventEmitter(), { setEncoding: () => undefined });
    const stderr = Object.assign(new EventEmitter(), { setEncoding: () => undefined });
    return Object.assign(new EventEmitter(), {
      stdout,
      stderr,
      kill: (_signal?: string): boolean => true,
      unref: () => undefined,
    });
  }

  it("captures the on-device screenrecord PID and stops ONLY that PID (never pkill)", async () => {
    const spawns: Array<{ cmd: string; args: readonly string[]; opts: Record<string, unknown> }> =
      [];
    const children: Array<ReturnType<typeof makeFakeChild>> = [];
    const fakeSpawn = ((cmd: string, args: readonly string[], opts: Record<string, unknown>) => {
      spawns.push({ cmd, args, opts });
      const child = makeFakeChild();
      children.push(child);
      if (args.includes("kill")) {
        // Simulate on-device screenrecord flushing MP4 and primary adb exiting cleanly.
        queueMicrotask(() => children[0]!.emit("close", 0, null));
      }
      return child as unknown as ChildProcess;
    }) as unknown as typeof spawn;

    const proc = spawnNativeVideoProcess(
      "C:\\Android\\adb.exe",
      ["-s", "emulator-5554", "shell", "screenrecord", "/sdcard/out.mp4"],
      { platform: "win32", spawn: fakeSpawn, sigintGraceMs: 50, sigtermGraceMs: 25 },
    );

    children[0]!.stdout.emit("data", "12345\r\n");
    const exit = await proc.stop();
    expect(exit).toEqual({ code: 0, signal: null, stderr: "" });
    expect(spawns).toEqual([
      {
        cmd: "C:\\Android\\adb.exe",
        args: ["-s", "emulator-5554", "shell", "screenrecord /sdcard/out.mp4 & echo $!; wait $!"],
        opts: { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
      },
      {
        cmd: "C:\\Android\\adb.exe",
        args: ["-s", "emulator-5554", "shell", "kill", "-INT", "12345"],
        opts: { stdio: "ignore", windowsHide: true },
      },
    ]);
    expect(spawns.some((s) => s.args.includes("pkill"))).toBe(false);
  });

  it("stops the on-device recorder off Windows too, leaving local adb alone", async () => {
    const signals: string[] = [];
    const spawns: Array<readonly string[]> = [];
    const children: Array<ReturnType<typeof makeFakeChild>> = [];
    const fakeSpawn = ((_cmd: string, args: readonly string[]) => {
      spawns.push(args);
      const child = makeFakeChild();
      child.kill = (signal?: string) => signals.push(signal ?? "") > 0;
      children.push(child);
      if (args.includes("kill")) queueMicrotask(() => children[0]!.emit("close", 0, null));
      return child as unknown as ChildProcess;
    }) as unknown as typeof spawn;

    const proc = spawnNativeVideoProcess("adb", ["shell", "screenrecord", "/sdcard/out.mp4"], {
      platform: "linux",
      spawn: fakeSpawn,
    });
    children[0]!.stdout.emit("data", "12345\n");
    await proc.stop();
    expect(spawns[1]).toEqual(["shell", "kill", "-INT", "12345"]);
    expect(signals).toEqual([]);
  });

  it("delivers targeted kill -INT as soon as PID arrives if stop() is called first", async () => {
    const spawns: Array<{ cmd: string; args: readonly string[] }> = [];
    const children: Array<ReturnType<typeof makeFakeChild>> = [];
    const fakeSpawn = ((cmd: string, args: readonly string[]) => {
      spawns.push({ cmd, args });
      const child = makeFakeChild();
      children.push(child);
      if (args.includes("kill")) {
        queueMicrotask(() => children[0]!.emit("close", 0, null));
      }
      return child as unknown as ChildProcess;
    }) as unknown as typeof spawn;

    const proc = spawnNativeVideoProcess(
      "C:\\Android\\adb.exe",
      ["-s", "emulator-5554", "shell", "screenrecord", "/sdcard/out.mp4"],
      { platform: "win32", spawn: fakeSpawn, sigintGraceMs: 200, sigtermGraceMs: 50 },
    );

    const stopPromise = proc.stop();
    expect(spawns).toHaveLength(1);
    children[0]!.stdout.emit("data", "67");
    children[0]!.stdout.emit("data", "89\n");

    const exit = await stopPromise;
    expect(exit).toEqual({ code: 0, signal: null, stderr: "" });
    expect(spawns[1]?.args).toEqual(["-s", "emulator-5554", "shell", "kill", "-INT", "6789"]);
  });
});
