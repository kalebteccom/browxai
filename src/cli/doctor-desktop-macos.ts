// macOS desktop helper rows for `browxai doctor` (RFC 0016 section 11).
//
// Checks macOS 14 floor, helper bundle presence inside Browxai.app, code
// signature (fixed identifier, same team as app, hardened runtime, strict
// verify), and live helper state (version, Accessibility, Screen Recording).
// Informational / warning only: never fails doctor.

import { existsSync } from "node:fs";
import {
  connectMacosHelper,
  MACOS_DESKTOP_HELPER_APP_REL,
  MACOS_DESKTOP_HELPER_BUNDLE_ID,
  macosHelperSocketPath,
  type DesktopHello,
} from "../engine/index.js";
import type { Check } from "./doctor.js";
import { parseSignature } from "./doctor-macos-app.js";
import { plistString, runCommand, runningAppBundle, type CommandRunner } from "./macos-app.js";

const NAME = "desktop";
const CODESIGN = "/usr/bin/codesign";
const SW_VERS = "/usr/bin/sw_vers";

export const DESKTOP_HELPER_BUNDLE_ID = MACOS_DESKTOP_HELPER_BUNDLE_ID;
export const DESKTOP_HELPER_APP_REL = MACOS_DESKTOP_HELPER_APP_REL;

export interface MacosDesktopDoctorDeps {
  env?: NodeJS.ProcessEnv;
  execPath?: string;
  run?: CommandRunner;
  exists?: (path: string) => boolean;
  socketPath?: string;
  probeHelper?: (socketPath: string) => Promise<DesktopHello>;
}

const pass = (detail: string): Check => ({ name: NAME, ok: true, detail });
const info = (detail: string): Check => ({ name: NAME, ok: true, info: true, detail });
const warn = (detail: string, fix: string): Check => ({
  name: NAME,
  ok: true,
  warn: true,
  detail,
  fix,
});

async function defaultProbeHelper(socketPath: string): Promise<DesktopHello> {
  const driver = await connectMacosHelper({ socketPath });
  try {
    return await driver.hello();
  } finally {
    await driver.close().catch(() => undefined);
  }
}

function macosVersionRow(run: CommandRunner): Check {
  const res = run(SW_VERS, ["-productVersion"]);
  if (res.status !== 0) {
    return info("could not read macOS version via sw_vers");
  }
  const version = res.stdout.trim();
  const major = Number(version.split(".")[0]);
  if (!Number.isFinite(major)) {
    return info(`macOS version "${version}" could not be parsed`);
  }
  if (major < 14) {
    return warn(
      `macOS ${version} is below 14.0`,
      "macos-app requires macOS 14 or later for ScreenCaptureKit window capture.",
    );
  }
  return pass(`macOS ${version} (meets 14.0 minimum)`);
}

function readSignature(run: CommandRunner, target: string) {
  const dv = run(CODESIGN, ["-dv", "--verbose=4", target]);
  if (dv.status !== 0) return undefined;
  return parseSignature(`${dv.stderr}\n${dv.stdout}`);
}

function helperBundleRow(
  run: CommandRunner,
  exists: (p: string) => boolean,
  execPath?: string,
): Check {
  const app = runningAppBundle({ platform: "darwin", execPath, run });
  if (!app) {
    return info(
      "not running from Browxai.app; the macOS desktop helper ships only inside the signed app bundle",
    );
  }
  const helperApp = `${app}/${DESKTOP_HELPER_APP_REL}`;
  if (!exists(helperApp)) {
    return warn(
      `desktop helper missing at ${helperApp}`,
      "reinstall a release of Browxai.app that bundles Browxai Desktop Helper.app.",
    );
  }
  const version = plistString(run, helperApp, "CFBundleShortVersionString") ?? "unknown";
  const helperSig = readSignature(run, helperApp);
  if (!helperSig) {
    return warn(
      `desktop helper v${version} at ${helperApp} is not signed`,
      "reinstall the signed release build of Browxai.app.",
    );
  }
  const appSig = readSignature(run, app);
  const verified = run(CODESIGN, ["--verify", "--strict", helperApp]).status === 0;
  const issues: string[] = [];
  if (helperSig.identifier !== DESKTOP_HELPER_BUNDLE_ID) {
    issues.push(
      `identifier is "${helperSig.identifier ?? "none"}" (expected ${DESKTOP_HELPER_BUNDLE_ID})`,
    );
  }
  if (!helperSig.team || helperSig.adhoc) {
    issues.push("missing Developer ID team identifier");
  } else if (appSig?.team && helperSig.team !== appSig.team) {
    issues.push(`team ${helperSig.team} differs from app team ${appSig.team}`);
  }
  if (!helperSig.runtime) issues.push("hardened runtime off");
  if (!verified) issues.push("strict signature verification failed");

  const summary = `desktop helper v${version} (${helperSig.identifier ?? "no id"}, team ${helperSig.team ?? "none"})`;
  if (issues.length > 0) {
    return warn(
      `${summary}: ${issues.join("; ")}`,
      "reinstall the signed release build of Browxai.app so the helper keeps a stable TCC identity.",
    );
  }
  return pass(`${summary}, signed, hardened, verified`);
}

async function helperLiveRows(
  socketPath: string,
  probeHelper: (path: string) => Promise<DesktopHello>,
): Promise<Check[]> {
  let hello: DesktopHello;
  try {
    hello = await probeHelper(socketPath);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return [
      info(
        `desktop helper is not answering on ${socketPath} (${msg.slice(0, 120)}). ` +
          "Start Browxai.app or run `browxai desktop permissions`.",
      ),
    ];
  }

  const rows: Check[] = [];
  if (hello.stopped) {
    rows.push(
      warn(
        `desktop helper v${hello.helperVersion} is stopped by operator`,
        "restart Browxai Desktop Helper to re-enable desktop sessions.",
      ),
    );
  } else {
    rows.push(
      pass(`desktop helper v${hello.helperVersion} answering (protocol ${hello.protocol})`),
    );
  }

  if (hello.permissions.accessibility === true) {
    rows.push(pass("macOS Accessibility permission granted to desktop helper"));
  } else {
    rows.push(
      warn(
        "macOS Accessibility permission is not granted to desktop helper",
        "run `browxai desktop permissions` and enable Browxai Desktop Helper in System Settings > Privacy & Security > Accessibility.",
      ),
    );
  }

  if (hello.permissions.screenRecording === true) {
    rows.push(pass("macOS Screen Recording permission granted to desktop helper"));
  } else {
    rows.push(
      warn(
        "macOS Screen Recording permission is not granted to desktop helper",
        "run `browxai desktop permissions` and enable Browxai Desktop Helper in System Settings > Privacy & Security > Screen & System Audio Recording.",
      ),
    );
  }

  return rows;
}

/** Collect macOS desktop helper diagnostic rows. Never throws and never fails doctor. */
export async function macosDesktopHelperRows(deps: MacosDesktopDoctorDeps = {}): Promise<Check[]> {
  const run = deps.run ?? runCommand;
  const exists = deps.exists ?? existsSync;
  const socketPath = deps.socketPath ?? macosHelperSocketPath(deps.env);
  const probeHelper = deps.probeHelper ?? defaultProbeHelper;
  const rows: Check[] = [macosVersionRow(run), helperBundleRow(run, exists, deps.execPath)];
  rows.push(...(await helperLiveRows(socketPath, probeHelper)));
  return rows;
}
