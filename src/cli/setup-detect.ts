// Machine detection for `browxai setup` (RFC 0024 sections 2.1 and 4):
// personal vs server default, verified Browxai.app lookup on macOS, Homebrew
// availability, and temporary (npx) run check. All probes are injectable so
// unit tests stay pure and platform-independent.

import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";
import type { DeviceKind } from "../setup/setup-record-schema.js";
import { inNpxCache } from "./init-entries.js";
import {
  MACOS_APP_BUNDLE_ID,
  runCommand,
  runningAppBundle,
  type CommandRunner,
} from "./macos-app.js";
import { realExecutable, type ExecutableLookup } from "./short-command.js";

const LAUNCHCTL = "/bin/launchctl";
const CODESIGN = "/usr/bin/codesign";

/** Pinned Apple Developer ID Team ID for Kalebtec (cannot be widened by env). */
export const KALEBTEC_APPLE_TEAM_ID = "FPXHC732KA";

/** Designated code requirement verified directly by macOS `codesign -R=...`. */
export const BROWXAI_CODESIGN_REQUIREMENT =
  `anchor apple generic and identifier "${MACOS_APP_BUNDLE_ID}" ` +
  `and certificate leaf[subject.OU] = "${KALEBTEC_APPLE_TEAM_ID}"`;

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
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly execPath?: string;
  /** Optional team ID check. Any value other than `KALEBTEC_APPLE_TEAM_ID` is rejected. */
  readonly expectedTeam?: string;
  readonly exists?: (path: string) => boolean;
  readonly run?: CommandRunner;
}

/**
 * Verify that `candidate` is a signed Kalebtec Browxai.app bundle using macOS
 * `codesign --verify --strict -R=...` directly (no `codesign -dv` text parsing
 * and no bundle execution). `expectedTeam` may never widen or replace
 * `KALEBTEC_APPLE_TEAM_ID`; passing any other value returns false.
 */
export function verifySignedMacosApp(
  candidate: string,
  opts: { readonly run: CommandRunner; readonly expectedTeam?: string },
): boolean {
  if (!candidate.endsWith(".app")) return false;
  const pinnedTeam = opts.expectedTeam?.trim();
  if (pinnedTeam && pinnedTeam !== KALEBTEC_APPLE_TEAM_ID) return false;
  const res = opts.run(CODESIGN, [
    "--verify",
    "--strict",
    `-R=${BROWXAI_CODESIGN_REQUIREMENT}`,
    candidate,
  ]);
  return res.status === 0;
}

/**
 * Find a verified, signed Kalebtec Browxai.app bundle on macOS: the bundle
 * this process runs from, `/Applications/Browxai.app`, or
 * `~/Applications/Browxai.app`. Never executes the bundle, never uses `mdfind`,
 * and rejects any `expectedTeam` / `BROWXAI_EXPECT_TEAM_ID` that differs from
 * `KALEBTEC_APPLE_TEAM_ID`.
 */
export function findInstalledMacosApp(input: MacosAppDetectInput): string | undefined {
  if (input.platform !== "darwin") return undefined;
  const run = input.run ?? runCommand;
  const exists = input.exists ?? existsSync;
  const envTeam = input.env?.BROWXAI_EXPECT_TEAM_ID?.trim();
  const expectedTeam = input.expectedTeam ?? (envTeam || undefined);
  if (expectedTeam && expectedTeam.trim() !== KALEBTEC_APPLE_TEAM_ID) return undefined;

  const running = runningAppBundle({ platform: input.platform, execPath: input.execPath, run });
  if (running && verifySignedMacosApp(running, { run, expectedTeam })) return running;

  const candidates = ["/Applications/Browxai.app", join(input.home, "Applications", "Browxai.app")];
  for (const candidate of candidates) {
    if (exists(candidate) && verifySignedMacosApp(candidate, { run, expectedTeam })) {
      return candidate;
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
