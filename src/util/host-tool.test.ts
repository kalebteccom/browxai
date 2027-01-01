import { execFile } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { defaultAdbRunner } from "../engine/adapters/adb.js";
import { defaultDeviceIO } from "../engine/adapters/android-app/device.js";
import { spawnNativeVideoProcess } from "../engine/native-video-process.js";
import { hostToolCommand } from "./host-tool.js";

const WIN = { SystemRoot: "C:\\Windows", Path: ".;tools;C:\\sdk\\platform-tools;C:\\other" };
const win = (files: string[]) => ({
  platform: "win32" as const,
  env: WIN,
  exists: (p: string) => files.includes(p),
});

describe("hostToolCommand", () => {
  it("leaves the command alone off Windows", () => {
    expect(hostToolCommand("adb", { platform: "linux", exists: () => true })).toBe("adb");
    expect(hostToolCommand("xcrun", { platform: "darwin", exists: () => true })).toBe("xcrun");
  });

  it("leaves a path alone on Windows", () => {
    expect(hostToolCommand("C:\\sdk\\adb.exe", win([]))).toBe("C:\\sdk\\adb.exe");
  });

  it("resolves a bare name on absolute PATH entries only", () => {
    const deps = win(["adb.exe", "tools\\adb.exe", "C:\\sdk\\platform-tools\\adb.exe"]);
    expect(hostToolCommand("adb", deps)).toBe("C:\\sdk\\platform-tools\\adb.exe");
    expect(hostToolCommand("adb.exe", deps)).toBe("C:\\sdk\\platform-tools\\adb.exe");
  });

  it("gives an absolute path when PATH has no match", () => {
    expect(hostToolCommand("adb", win(["adb.exe"]))).toBe("C:\\Windows\\System32\\adb.exe");
  });

  it("leaves dot and empty-stem names unchanged on Windows", () => {
    const deps = win([".exe", "..exe", "C:\\sdk\\platform-tools\\.exe"]);
    for (const cmd of [".", "..", ".exe", "..exe", "...exe"]) {
      expect(hostToolCommand(cmd, deps)).toBe(cmd);
    }
  });
});

describe("spawnNativeVideoProcess on Windows", () => {
  it("spawns an absolute path for a bare name", async () => {
    const commands: string[] = [];
    const spawn = ((command: string) => {
      commands.push(command);
      return execFile(process.execPath, ["--version"]);
    }) as unknown as typeof import("node:child_process").spawn;
    await spawnNativeVideoProcess("adb", ["version"], { platform: "win32", spawn }).exited;
    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatch(/^[A-Za-z]:\\.+\\adb\.exe$/i);
  });
});

describe.runIf(process.platform === "win32")("the default adb runners on Windows", () => {
  it("resolve adb on PATH only", async () => {
    const dir = mkdtempSync(join(tmpdir(), "browxai-host-tool-"));
    const cwd = process.cwd();
    const env = { ...process.env };
    try {
      copyFileSync(process.execPath, join(dir, "adb.exe"));
      for (const k of Object.keys(process.env)) if (/^path$/i.test(k)) delete process.env[k];
      process.env.PATH = "C:\\Windows\\System32";
      process.chdir(dir);
      await expect(defaultAdbRunner(["--version"])).rejects.toThrow(/adb-missing/);
      await expect(defaultDeviceIO().text(["--version"])).rejects.toThrow(/adb/);
    } finally {
      process.chdir(cwd);
      for (const k of Object.keys(process.env)) if (/^path$/i.test(k)) delete process.env[k];
      Object.assign(process.env, env);
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});
