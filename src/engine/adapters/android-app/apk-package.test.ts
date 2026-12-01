// Unit tests for APK package inspection via `aapt2 dump packagename` (RFC 0017 D13).

import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NativeDeviceError } from "./device.js";
import {
  aapt2Candidates,
  aapt2PackageNameArgs,
  readApkPackageName,
  type Aapt2Runner,
} from "./apk-package.js";

describe("readApkPackageName", () => {
  it("invokes `aapt2 dump packagename <apkPath>` and returns the parsed package", async () => {
    const seen: string[][] = [];
    const run: Aapt2Runner = async (args) => {
      seen.push([...args]);
      return "com.acme.sample_app\n";
    };
    const pkg = await readApkPackageName("/ws/app.apk", run);
    expect(pkg).toBe("com.acme.sample_app");
    expect(seen).toEqual([aapt2PackageNameArgs("/ws/app.apk")]);
  });

  it("refuses with android-device-install-unverifiable when aapt2 fails or is missing", async () => {
    const failing: Aapt2Runner = async () => {
      throw new Error("aapt2 not found on PATH");
    };
    await expect(readApkPackageName("/ws/app.apk", failing)).rejects.toSatisfy(
      (e: unknown) =>
        e instanceof NativeDeviceError && e.code === "android-device-install-unverifiable",
    );
  });

  it.each(["", "   \n", "notapackage", "com.acme; rm -rf /", "123.bad"])(
    "refuses invalid aapt2 output %j with android-device-install-unverifiable",
    async (stdout) => {
      const run: Aapt2Runner = async () => stdout;
      await expect(readApkPackageName("/ws/app.apk", run)).rejects.toSatisfy(
        (e: unknown) =>
          e instanceof NativeDeviceError && e.code === "android-device-install-unverifiable",
      );
    },
  );
});

describe("aapt2Candidates", () => {
  it("lists PATH first and then ANDROID_HOME/build-tools/* newest version first", () => {
    const sdk = mkdtempSync(join(tmpdir(), "browx-aapt2-sdk-"));
    try {
      const exe = process.platform === "win32" ? "aapt2.exe" : "aapt2";
      for (const ver of ["33.0.2", "35.0.0", "34.0.0"]) {
        const dir = join(sdk, "build-tools", ver);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, exe), "");
      }
      const list = aapt2Candidates({ ANDROID_HOME: sdk });
      expect(list).toEqual([
        exe,
        join(sdk, "build-tools", "35.0.0", exe),
        join(sdk, "build-tools", "34.0.0", exe),
        join(sdk, "build-tools", "33.0.2", exe),
      ]);
    } finally {
      rmSync(sdk, { recursive: true, force: true });
    }
  });
});
