// Generic three-outcome gate for desktop helper keystones (macOS, Linux, Windows).
//
// Modelled on `android-device-gate.ts`:
//   - "absent"   wrong OS, or BROWX_KEYSTONE_DESKTOP_HELPER is unset. Skip via `hostGate`.
//   - "ready"    right OS, env var names a helper path or Windows pipe that checks out.
//   - "unusable" env var IS set on the right OS, but the path is missing or fails the
//                optional probe. The keystone must FAIL loudly rather than silently skipping.

import { existsSync } from "node:fs";
import type { DesktopPlatform } from "../../src/engine/index.js";
import { desktopPlatformOf } from "../../src/engine/index.js";

/** Env var that enables a desktop helper keystone and names the helper socket, pipe, or binary. */
export const DESKTOP_HELPER_KEYSTONE_ENV = "BROWX_KEYSTONE_DESKTOP_HELPER";

export type DesktopHelperGate =
  | { kind: "absent"; reason: string }
  | { kind: "ready"; helper: string }
  | { kind: "unusable"; reason: string };

export interface DesktopHelperGateOptions {
  /** Required desktop OS for this keystone file. */
  platform: DesktopPlatform;
  env?: NodeJS.ProcessEnv;
  hostPlatform?: string;
  exists?: (path: string) => boolean;
  /** Optional extra check (for example verifying DISPLAY on Linux). Return failure reason or undefined. */
  probe?: (helper: string) => string | undefined;
}

function isWindowsPipePath(target: string): boolean {
  return target.startsWith("\\\\.\\pipe\\");
}

/** Decide whether a desktop helper keystone skips ("absent"), runs ("ready"), or fails ("unusable"). */
export function desktopHelperGate(opts: DesktopHelperGateOptions): DesktopHelperGate {
  const env = opts.env ?? process.env;
  const host = opts.hostPlatform ?? process.platform;
  const currentPlatform = desktopPlatformOf(host);
  if (currentPlatform !== opts.platform) {
    return {
      kind: "absent",
      reason: `requires ${opts.platform} host (running on ${host})`,
    };
  }
  const helper = env[DESKTOP_HELPER_KEYSTONE_ENV]?.trim();
  if (!helper) {
    return {
      kind: "absent",
      reason: `${DESKTOP_HELPER_KEYSTONE_ENV} is unset (manual desktop helper keystone)`,
    };
  }
  const exists = opts.exists ?? existsSync;
  if (!isWindowsPipePath(helper) && !exists(helper)) {
    return {
      kind: "unusable",
      reason: `${DESKTOP_HELPER_KEYSTONE_ENV} points to missing path "${helper}"`,
    };
  }
  const extraFailure = opts.probe?.(helper);
  if (extraFailure) {
    return { kind: "unusable", reason: extraFailure };
  }
  return { kind: "ready", helper };
}
