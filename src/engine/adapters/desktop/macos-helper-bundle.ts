// The signed Browxai Desktop Helper inside Browxai.app, and how a macos-app
// session starts it when its socket is gone (RFC 0016 section 5).
//
// Only the helper bundle nested in the Browxai.app this daemon runs from is ever
// started. Before a start, the bundle path must resolve inside that app with no
// symlink on the way, both Info.plists must carry the pinned bundle ids, and
// codesign must report the pinned helper identifier, a Developer ID team equal to
// the app's, the hardened runtime and a strict verify. These are the checks
// `browxai doctor` runs on the same bundle. The start goes through LaunchServices
// (`/usr/bin/open`, fixed argv, no shell), the same path Browxai.app's Start
// Helper takes, so the helper keeps its own TCC identity.

import { execFile } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import { join } from "node:path";
import type { MacosHelperAutoStart } from "./connect-macos.js";

/** Bundle id of Browxai.app, which every macOS permission grant names. */
export const MACOS_BROWXAI_APP_BUNDLE_ID = "com.kalebtec.browxai";
/** Bundle id and signing identifier of Browxai Desktop Helper. */
export const MACOS_DESKTOP_HELPER_BUNDLE_ID = "com.kalebtec.browxai.desktop-helper";
/** Where the helper bundle sits inside Browxai.app. */
export const MACOS_DESKTOP_HELPER_APP_REL =
  "Contents/Library/LoginItems/Browxai Desktop Helper.app";
/** Arguments a started helper gets: serve, and stay up under management. */
export const MACOS_DESKTOP_HELPER_ARGS = ["serve", "--managed"] as const;

const PLUTIL = "/usr/bin/plutil";
const CODESIGN = "/usr/bin/codesign";
const OPEN = "/usr/bin/open";
const RUN_TIMEOUT_MS = 10_000;

/** What `codesign -dv --verbose=4` says about a bundle. */
export interface SignatureFacts {
  identifier?: string;
  /** Undefined when the signature carries no team (an ad hoc signature). */
  team?: string;
  adhoc: boolean;
  runtime: boolean;
}

/** Reads identifier, team, ad hoc and runtime out of `codesign -dv --verbose=4` output. */
export function parseSignature(text: string): SignatureFacts {
  const identifier = /^Identifier=(.+)$/m.exec(text)?.[1]?.trim();
  const rawTeam = /^TeamIdentifier=(.+)$/m.exec(text)?.[1]?.trim();
  const flags = /^CodeDirectory\b.*\bflags=0x[0-9a-f]+\(([^)]*)\)/im.exec(text)?.[1] ?? "";
  const flagNames = flags.split(",").map((f) => f.trim().toLowerCase());
  const adhoc = /^Signature=adhoc$/m.test(text) || flagNames.includes("adhoc");
  const team = rawTeam && rawTeam.toLowerCase() !== "not set" ? rawTeam : undefined;
  return {
    ...(identifier ? { identifier } : {}),
    ...(team ? { team } : {}),
    adhoc,
    runtime: flagNames.includes("runtime"),
  };
}

export interface MacosCommandResult {
  /** Exit status, or null when the command did not run or was killed. */
  status: number | null;
  stdout: string;
  stderr: string;
  /** True when the command hit the execution timeout. */
  timedOut?: boolean;
  /** Error message when the command failed to spawn or was killed without an exit status. */
  error?: string;
}

/** Runs one program with an argument list, never through a shell. Tests pass a fake. */
export type MacosCommandRunner = (
  file: string,
  args: readonly string[],
) => Promise<MacosCommandResult>;

/** Variables passed through to plutil, codesign and open. `open` hands its
 *  environment to the app it starts, so the daemon's own settings stay out. */
const COMMAND_ENV_KEYS = ["HOME", "USER", "LOGNAME", "TMPDIR", "BROWX_DESKTOP_HUMAN_IDLE_MS"];

/** The minimal environment for the helper commands: a fixed PATH plus the allowlist. */
export function macosHelperCommandEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { PATH: "/usr/bin:/bin" };
  for (const key of COMMAND_ENV_KEYS) {
    const value = env[key];
    if (value !== undefined) out[key] = value;
  }
  return out;
}

const runCommand: MacosCommandRunner = (file, args) =>
  new Promise((resolve) => {
    execFile(
      file,
      [...args],
      {
        encoding: "utf8",
        timeout: RUN_TIMEOUT_MS,
        killSignal: "SIGKILL",
        maxBuffer: 1 << 20,
        env: macosHelperCommandEnv(),
      },
      (err, stdout, stderr) => {
        const code = err?.code;
        const status = err ? (typeof code === "number" ? code : null) : 0;
        const timedOut = Boolean(err && err.killed && typeof code !== "number");
        const fallbackErr =
          typeof code === "string" && code ? code : (err?.signal ?? "command failed");
        const error = err && typeof code !== "number" ? err.message || fallbackErr : undefined;
        resolve({
          status,
          stdout: stdout ?? "",
          stderr: stderr ?? "",
          ...(timedOut ? { timedOut: true } : {}),
          ...(error ? { error } : {}),
        });
      },
    );
  });

export interface MacosHelperBundleDeps {
  /** The running node binary. Inside the app: `<app>/Contents/Resources/node/bin/node`. */
  execPath?: string;
  run?: MacosCommandRunner;
  realpath?: (path: string) => Promise<string>;
}

export type MacosHelperBundleCheck =
  { ok: true; helperApp: string } | { ok: false; reason: string };

function commandFailureReason(r: MacosCommandResult): string | undefined {
  if (r.timedOut) return r.error ? `timed out (${r.error})` : "timed out";
  if (r.error) return r.error;
  const firstErrLine = r.stderr.trim().split("\n")[0]?.trim();
  return firstErrLine || undefined;
}

async function plistId(
  run: MacosCommandRunner,
  bundle: string,
): Promise<{ id?: string; error?: string }> {
  const r = await run(PLUTIL, [
    "-extract",
    "CFBundleIdentifier",
    "raw",
    "-o",
    "-",
    `${bundle}/Contents/Info.plist`,
  ]);
  if (r.status === 0) return { id: r.stdout.trim() || undefined };
  if (r.timedOut || r.error) return { error: commandFailureReason(r) };
  return {};
}

async function signatureOf(
  run: MacosCommandRunner,
  bundle: string,
): Promise<{ facts?: SignatureFacts; error?: string }> {
  const r = await run(CODESIGN, ["-dv", "--verbose=4", bundle]);
  if (r.status === 0) return { facts: parseSignature(`${r.stderr}\n${r.stdout}`) };
  if (r.timedOut || r.error) return { error: commandFailureReason(r) };
  return {};
}

function signatureProblem(helper: SignatureFacts | undefined, app: SignatureFacts | undefined) {
  if (!helper) return "the helper bundle is not signed";
  if (helper.identifier !== MACOS_DESKTOP_HELPER_BUNDLE_ID) {
    return `the helper signing identifier is "${helper.identifier ?? "none"}"`;
  }
  if (!helper.team || helper.adhoc) return "the helper signature has no Developer ID team";
  if (!app || app.identifier !== MACOS_BROWXAI_APP_BUNDLE_ID || app.adhoc || !app.runtime) {
    if (app && app.identifier && app.identifier !== MACOS_BROWXAI_APP_BUNDLE_ID) {
      return `Browxai.app is not signed as ${MACOS_BROWXAI_APP_BUNDLE_ID} (got "${app.identifier}") with the hardened runtime`;
    }
    return `Browxai.app is not signed as ${MACOS_BROWXAI_APP_BUNDLE_ID} with the hardened runtime`;
  }
  if (!app.team || app.team !== helper.team) return "the helper team differs from Browxai.app's";
  if (!helper.runtime) return "the helper is not signed with the hardened runtime";
  return undefined;
}

/** Check that the helper bundle inside the running Browxai.app is the signed one. */
export async function verifyMacosHelperBundle(
  deps: MacosHelperBundleDeps = {},
): Promise<MacosHelperBundleCheck> {
  const run = deps.run ?? runCommand;
  const resolvePath = deps.realpath ?? realpath;
  // Matches the outermost enclosing `.app/Contents/` bundle (lazy `.*?` stops at the first).
  const app = /^(.*?\.app)\/Contents\//.exec(deps.execPath ?? process.execPath)?.[1];
  if (!app) return { ok: false, reason: "browxai is not running from Browxai.app" };
  let realApp: string;
  let realHelper: string;
  try {
    realApp = await resolvePath(app);
    const helper = join(realApp, MACOS_DESKTOP_HELPER_APP_REL);
    realHelper = await resolvePath(helper);
    if (realHelper !== helper) {
      return { ok: false, reason: "the helper path leaves Browxai.app or passes a symlink" };
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === "EACCES" || code === "EPERM" || code === "ELOOP") {
      return {
        ok: false,
        reason: `could not resolve Browxai Desktop Helper.app inside Browxai.app (${code})`,
      };
    }
    return { ok: false, reason: "Browxai Desktop Helper.app is missing inside Browxai.app" };
  }
  const appPlist = await plistId(run, realApp);
  if (appPlist.error) {
    return { ok: false, reason: `could not read Browxai.app Info.plist: ${appPlist.error}` };
  }
  if (appPlist.id !== MACOS_BROWXAI_APP_BUNDLE_ID) {
    return { ok: false, reason: "the app around this daemon is not Browxai.app" };
  }
  const helperPlist = await plistId(run, realHelper);
  if (helperPlist.error) {
    return { ok: false, reason: `could not read helper Info.plist: ${helperPlist.error}` };
  }
  if (helperPlist.id !== MACOS_DESKTOP_HELPER_BUNDLE_ID) {
    return { ok: false, reason: "the helper Info.plist does not carry the helper bundle id" };
  }
  const helperSig = await signatureOf(run, realHelper);
  if (helperSig.error) {
    return { ok: false, reason: `could not inspect the helper signature: ${helperSig.error}` };
  }
  const appSig = await signatureOf(run, realApp);
  if (appSig.error) {
    return { ok: false, reason: `could not inspect Browxai.app's signature: ${appSig.error}` };
  }
  const problem = signatureProblem(helperSig.facts, appSig.facts);
  if (problem) return { ok: false, reason: problem };
  const verifyRes = await run(CODESIGN, ["--verify", "--strict", realHelper]);
  if (verifyRes.status !== 0) {
    const detail =
      verifyRes.timedOut || verifyRes.error ? commandFailureReason(verifyRes) : undefined;
    return {
      ok: false,
      reason: detail
        ? `the helper signature verification failed: ${detail}`
        : "the helper signature does not verify",
    };
  }
  return { ok: true, helperApp: realHelper };
}

/** Verify the helper bundle, then start it through LaunchServices in the background. */
export async function launchVerifiedMacosHelper(deps: MacosHelperBundleDeps = {}): Promise<void> {
  const check = await verifyMacosHelperBundle(deps);
  if (!check.ok) throw new Error(check.reason);
  const run = deps.run ?? runCommand;
  // The bundle could change between the codesign check and open; LaunchServices
  // re-checks the signature at launch, and that boundary is accepted.
  const r = await run(OPEN, ["-g", "-j", check.helperApp, "--args", ...MACOS_DESKTOP_HELPER_ARGS]);
  if (r.status !== 0) {
    const detail = commandFailureReason(r) ?? "";
    throw new Error(`LaunchServices did not start the helper${detail ? `: ${detail}` : ""}`);
  }
}

/** True when anything is at `path`. Only ENOENT means absent: any other lstat
 *  error (EACCES, EPERM, ELOOP, ENOTDIR) counts as present, so an unreadable
 *  Stop marker fails toward stopped. */
export async function stopMarkerPresent(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException | null)?.code !== "ENOENT";
  }
}

/** The auto-start a macos-app session uses on a real Mac. */
export function defaultMacosHelperAutoStart(): MacosHelperAutoStart {
  return {
    launch: () => launchVerifiedMacosHelper(),
    stopped: stopMarkerPresent,
  };
}
