// Machine detection for `browxai setup` (RFC 0024 sections 2.1 and 4):
// personal vs server default, installed Browxai.app lookup on macOS, Homebrew
// availability, and temporary (npx) run check. All probes are injectable so
// unit tests stay pure and platform-independent.

import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";
import type { DeviceKind } from "../setup/setup-record-schema.js";
import { inNpxCache } from "./init-entries.js";
import {
  MACOS_APP_BUNDLE_ID,
  plistString,
  runCommand,
  runningAppBundle,
  type CommandRunner,
} from "./macos-app.js";
import { realExecutable, type ExecutableLookup } from "./short-command.js";

const LAUNCHCTL = "/bin/launchctl";
const MDFIND = "/usr/bin/mdfind";

export interface DeviceDetectInput {
  readonly platform: NodeJS.Platform;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly run?: CommandRunner;
}

/**
 * Default device answer from environment and OS session detection:
 * - Any `SSH_CONNECTION` -> `server`
 * - Windows -> `personal`
 * - macOS -> `personal` when `launchctl managername` reports `Aqua`, else `server`
 * - Linux / other POSIX -> `personal` when `DISPLAY` or `WAYLAND_DISPLAY` is set, else `server`
 *
 * Detection sets defaults only, never security posture.
 */
export function detectDeviceKind(input: DeviceDetectInput): DeviceKind {
  if (input.env.SSH_CONNECTION?.trim()) return "server";
  if (input.platform === "win32") return "personal";
  if (input.platform === "darwin") {
    const run = input.run ?? runCommand;
    const r = run(LAUNCHCTL, ["managername"]);
    return r.status === 0 && r.stdout.trim() === "Aqua" ? "personal" : "server";
  }
  const hasDisplay = Boolean(input.env.DISPLAY?.trim() || input.env.WAYLAND_DISPLAY?.trim());
  return hasDisplay ? "personal" : "server";
}

export interface MacosAppDetectInput {
  readonly platform: NodeJS.Platform;
  readonly home: string;
  readonly execPath?: string;
  readonly exists?: (path: string) => boolean;
  readonly run?: CommandRunner;
}

function isBrowxaiBundle(
  candidate: string,
  exists: (path: string) => boolean,
  run: CommandRunner,
): boolean {
  if (!candidate.endsWith(".app") || !exists(candidate)) return false;
  return plistString(run, candidate, "CFBundleIdentifier") === MACOS_APP_BUNDLE_ID;
}

/**
 * Find an installed Browxai.app bundle on macOS: the bundle this process runs
 * from, standard Applications folders, or Launch Services via `mdfind`.
 * Returns undefined off macOS or when no matching bundle is installed.
 */
export function findInstalledMacosApp(input: MacosAppDetectInput): string | undefined {
  if (input.platform !== "darwin") return undefined;
  const run = input.run ?? runCommand;
  const exists = input.exists ?? existsSync;

  const running = runningAppBundle({ platform: input.platform, execPath: input.execPath, run });
  if (running) return running;

  const candidates = ["/Applications/Browxai.app", join(input.home, "Applications", "Browxai.app")];
  for (const candidate of candidates) {
    if (isBrowxaiBundle(candidate, exists, run)) return candidate;
  }

  const found = run(MDFIND, [`kMDItemCFBundleIdentifier == '${MACOS_APP_BUNDLE_ID}'`]);
  if (found.status === 0) {
    for (const raw of found.stdout.split(/\r?\n/)) {
      const candidate = raw.trim();
      if (candidate && isBrowxaiBundle(candidate, exists, run)) return candidate;
    }
  }
  return undefined;
}

/** True when `brew` resolves to an executable on `PATH` (macOS only). */
export function isBrewAvailable(input: {
  readonly platform: NodeJS.Platform;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly lookup?: ExecutableLookup;
}): boolean {
  if (input.platform !== "darwin") return false;
  const lookup = input.lookup ?? realExecutable;
  const rawPath = input.env.PATH ?? "";
  for (const dir of rawPath.split(delimiter)) {
    if (!dir) continue;
    if (lookup(join(dir, "brew")) !== undefined) return true;
  }
  return false;
}

/** True when `cli.js` is running from a temporary package-runner cache (npx). */
export function isTemporaryRun(distCli: string): boolean {
  return inNpxCache(distCli);
}
