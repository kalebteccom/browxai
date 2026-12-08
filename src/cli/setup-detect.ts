// Machine detection for `browxai setup` (RFC 0024 sections 2.1 and 4):
// personal vs server default, verified Browxai.app lookup on macOS, Homebrew
// availability, and temporary (npx) run check. All probes are injectable so
// unit tests stay pure and platform-independent.

import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";
import type { DeviceKind } from "../setup/setup-record-schema.js";
import { macosAppFacts } from "./doctor-macos-app.js";
import { inNpxCache } from "./init-entries.js";
import {
  MACOS_APP_BUNDLE_ID,
  runCommand,
  runningAppBundle,
  type CommandRunner,
} from "./macos-app.js";
import { realExecutable, type ExecutableLookup } from "./short-command.js";

const LAUNCHCTL = "/bin/launchctl";
/** An Apple Developer ID team identifier: ten uppercase letters or digits. */
const APPLE_TEAM_ID = /^[A-Z0-9]{10}$/;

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
  /** Optional Apple Team ID pin (defaults to `BROWXAI_EXPECT_TEAM_ID` when set). */
  readonly expectedTeam?: string;
  readonly exists?: (path: string) => boolean;
  readonly run?: CommandRunner;
}

/**
 * Verify that `candidate` is a strictly signed Browxai.app bundle using the
 * same `doctor-macos-app` check (`plutil`, `codesign -dv --verbose=4`, and
 * `codesign --verify --strict`): pinned bundle id, hardened runtime, non-adhoc
 * Developer ID team, and optional team ID match.
 */
export function verifySignedMacosApp(
  candidate: string,
  opts: { readonly run: CommandRunner; readonly expectedTeam?: string },
): boolean {
  if (!candidate.endsWith(".app")) return false;
  const facts = macosAppFacts({
    platform: "darwin",
    execPath: `${candidate}/Contents/Resources/node/bin/node`,
    run: opts.run,
  });
  if (!facts || facts.app !== candidate) return false;
  if (facts.signatureValid !== true) return false;
  if (facts.identifier !== MACOS_APP_BUNDLE_ID || facts.adhoc !== false) return false;
  if (!facts.team || !APPLE_TEAM_ID.test(facts.team)) return false;
  const pinnedTeam = opts.expectedTeam?.trim();
  if (pinnedTeam && facts.team !== pinnedTeam) return false;
  return true;
}

/**
 * Find a verified, signed Browxai.app bundle on macOS: the bundle this process
 * runs from, `/Applications/Browxai.app`, or `~/Applications/Browxai.app`.
 * Never trusts `CFBundleIdentifier` alone or unverified Spotlight (`mdfind`)
 * locations; every candidate must pass strict signature + team verification.
 */
export function findInstalledMacosApp(input: MacosAppDetectInput): string | undefined {
  if (input.platform !== "darwin") return undefined;
  const run = input.run ?? runCommand;
  const exists = input.exists ?? existsSync;
  const expectedTeam = input.expectedTeam ?? input.env?.BROWXAI_EXPECT_TEAM_ID?.trim() ?? undefined;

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
