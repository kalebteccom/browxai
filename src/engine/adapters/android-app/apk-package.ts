// Inspect an APK's package name via `aapt2 dump packagename` before installing
// on a physical Android device (RFC 0017 section 2 Install, D13).
//
// `aapt2` is resolved from `PATH`, then `$ANDROID_HOME/build-tools/<version>/aapt2`
// and `$ANDROID_SDK_ROOT/build-tools/<version>/aapt2` (newest version first).
// No shell is used, and an unreadable or missing package name refuses with
// `android-device-install-unverifiable`.

import { execFile } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { hostToolCommand } from "../../../util/host-tool.js";
import { NativeDeviceError } from "./device.js";
import { ANDROID_DEVICE_APPS_ENV } from "./device-config.js";

/** Runs `aapt2` with an argv array and resolves its stdout. */
export type Aapt2Runner = (args: readonly string[]) => Promise<string>;

export function aapt2PackageNameArgs(apkPath: string): readonly string[] {
  return ["dump", "packagename", apkPath];
}

export function aapt2VersionArgs(): readonly string[] {
  return ["version"];
}

/** Compare build-tools directory names such as `35.0.0` and `34.0.0-rc3`, newest first. */
function compareBuildToolsDesc(a: string, b: string): number {
  const pa = a.split(/[.-]/).map((s) => Number.parseInt(s, 10));
  const pb = b.split(/[.-]/).map((s) => Number.parseInt(s, 10));
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const na = Number.isFinite(pa[i]) ? pa[i]! : -1;
    const nb = Number.isFinite(pb[i]) ? pb[i]! : -1;
    if (na !== nb) return nb - na;
  }
  return b.localeCompare(a);
}

/** Candidate `aapt2` binaries: `PATH` first, then SDK `build-tools/*` newest first. */
export function aapt2Candidates(env: NodeJS.ProcessEnv = process.env): string[] {
  const exe = process.platform === "win32" ? "aapt2.exe" : "aapt2";
  const out: string[] = [exe];
  const roots = [env.ANDROID_HOME, env.ANDROID_SDK_ROOT].filter((r): r is string => Boolean(r));
  for (const root of roots) {
    const btDir = join(root, "build-tools");
    if (!existsSync(btDir)) continue;
    let versions: string[];
    try {
      versions = readdirSync(btDir).sort(compareBuildToolsDesc);
    } catch {
      continue;
    }
    for (const ver of versions) {
      const candidate = join(btDir, ver, exe);
      if (existsSync(candidate) && !out.includes(candidate)) out.push(candidate);
    }
  }
  return out;
}

export function defaultAapt2Runner(env: NodeJS.ProcessEnv = process.env): Aapt2Runner {
  return async (args: readonly string[]): Promise<string> => {
    for (const bin of aapt2Candidates(env)) {
      const result = await new Promise<{ missing: true } | { missing: false; stdout: string }>(
        (resolve, reject) => {
          execFile(hostToolCommand(bin), [...args], { timeout: 15_000 }, (err, stdout, stderr) => {
            if (err) {
              if ((err as NodeJS.ErrnoException).code === "ENOENT") {
                resolve({ missing: true });
                return;
              }
              const detail = String(stderr || err.message)
                .trim()
                .split(/\r?\n/)[0];
              reject(new Error(`aapt2 failed: ${detail}`));
              return;
            }
            resolve({ missing: false, stdout });
          });
        },
      );
      if (!result.missing) return result.stdout;
    }
    throw new Error("aapt2 not found on PATH or under $ANDROID_HOME/build-tools/*");
  };
}

/** Standard Android applicationId / Java package format: two or more dot-separated identifiers. */
const ANDROID_PACKAGE_RE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/;

/** Read and validate an APK's package name, or throw `android-device-install-unverifiable`. */
export async function readApkPackageName(
  apkPath: string,
  run: Aapt2Runner = defaultAapt2Runner(),
): Promise<string> {
  let raw: string;
  try {
    raw = await run(aapt2PackageNameArgs(apkPath));
  } catch (err) {
    const detail = (err instanceof Error ? err.message : String(err)).split(/\r?\n/)[0]?.trim();
    throw new NativeDeviceError(
      "android-device-install-unverifiable",
      `could not read the APK package name with \`aapt2 dump packagename\` (${detail ?? "unknown error"}). ` +
        `A physical-device install must verify the package against ${ANDROID_DEVICE_APPS_ENV} first. ` +
        "Install Android SDK build-tools and put `aapt2` on PATH or set ANDROID_HOME.",
    );
  }
  const pkg = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  if (!pkg || !ANDROID_PACKAGE_RE.test(pkg)) {
    throw new NativeDeviceError(
      "android-device-install-unverifiable",
      `\`aapt2 dump packagename\` returned no valid Android package name. A physical-device ` +
        `install must verify the package against ${ANDROID_DEVICE_APPS_ENV} before installing.`,
    );
  }
  return pkg;
}
