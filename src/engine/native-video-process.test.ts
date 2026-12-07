import { describe, expect, it } from "vitest";
import { EventEmitter } from "node:events";
import type { ChildProcess, spawn } from "node:child_process";
import { androidScreenrecordStopArgs, spawnNativeVideoProcess } from "./native-video-process.js";

describe("androidScreenrecordStopArgs", () => {
  it("builds pkill -INT screenrecord args for adb / adb.exe with or without -s serial", () => {
    expect(
      androidScreenrecordStopArgs("C:\\Android\\platform-tools\\adb.exe", [
        "-s",
        "emulator-5554",
        "shell",
        "screenrecord",
        "/sdcard/video.mp4",
      ]),
    ).toEqual(["-s", "emulator-5554", "shell", "pkill", "-INT", "screenrecord"]);

    expect(androidScreenrecordStopArgs("adb", ["shell", "screenrecord", "/sdcard/v.mp4"])).toEqual([
      "shell",
      "pkill",
      "-INT",
      "screenrecord",
    ]);

    expect(
      androidScreenrecordStopArgs("xcrun", ["simctl", "io", "booted", "recordVideo"]),
    ).toBeUndefined();
  });
});

describe("spawnNativeVideoProcess (win32)", () => {
  it("passes windowsHide and sends remote pkill -INT screenrecord on stop()", async () => {
    const spawns: Array<{ cmd: string; args: readonly string[]; opts: Record<string, unknown> }> =
      [];
    const children: Array<EventEmitter & { kill: () => boolean; unref: () => void }> = [];
    const fakeSpawn = ((cmd: string, args: readonly string[], opts: Record<string, unknown>) => {
      spawns.push({ cmd, args, opts });
      const child = Object.assign(new EventEmitter(), {
        stderr: new EventEmitter(),
        kill: () => true,
        unref: () => undefined,
      });
      (child.stderr as unknown as { setEncoding: () => void }).setEncoding = () => undefined;
      children.push(child);
      if (args.includes("pkill")) {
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

    const exit = await proc.stop();
    expect(exit).toEqual({ code: 0, signal: null, stderr: "" });
    expect(spawns).toEqual([
      {
        cmd: "C:\\Android\\adb.exe",
        args: ["-s", "emulator-5554", "shell", "screenrecord", "/sdcard/out.mp4"],
        opts: { stdio: ["ignore", "ignore", "pipe"], windowsHide: true },
      },
      {
        cmd: "C:\\Android\\adb.exe",
        args: ["-s", "emulator-5554", "shell", "pkill", "-INT", "screenrecord"],
        opts: { stdio: "ignore", windowsHide: true },
      },
    ]);
  });
});
