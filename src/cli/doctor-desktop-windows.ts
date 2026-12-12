// `browxai doctor` Windows desktop helper rows (RFC 0016 section 11).
//
// Checks helper presence and SHA-256 digest against the D20 pin, Authenticode
// signer via an injectable command runner, interactive console session,
// non-elevated integrity level, and Windows build floor for capture (1903,
// build 18362). Every row is informational, passing or a warning; none fails doctor.

import { execFileSync } from "node:child_process";
import { release as osRelease } from "node:os";
import type { Check } from "./doctor.js";
import { AUTHENTICODE_SCRIPT, windowsProbeTimeoutMs } from "./doctor-windows-env.js";
import {
  desktopHelperStatus,
  type InstallHelperDeps,
} from "../engine/adapters/desktop/helper-installer.js";
import { realHelperContext } from "../engine/adapters/desktop/helper-layout.js";
import {
  getEnvValue,
  resolveWindowsPowerShellPath,
  windowsSystemToolPath,
} from "../util/win32-fs.js";

const NAME = "desktop";
/** Windows 10 version 1903 build number (minimum for Windows.Graphics.Capture). */
export const WINDOWS_CAPTURE_MIN_BUILD = 18362;

const pass = (detail: string): Check => ({ name: NAME, ok: true, detail });
const info = (detail: string): Check => ({ name: NAME, ok: true, info: true, detail });
const warn = (detail: string, fix: string): Check => ({
  name: NAME,
  ok: true,
  warn: true,
  detail,
  fix,
});

export type WindowsProbeRunner = (
  cmd: string,
  args: readonly string[],
  opts?: { env?: NodeJS.ProcessEnv },
) => string;

export interface WindowsDoctorDeps extends Omit<InstallHelperDeps, "fetcher"> {
  env?: NodeJS.ProcessEnv;
  run?: WindowsProbeRunner;
  osRelease?: string;
}

const defaultRun: WindowsProbeRunner = (cmd, args, opts) =>
  execFileSync(cmd, [...args], {
    timeout: windowsProbeTimeoutMs(cmd),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    ...(opts?.env ? { env: { ...process.env, ...opts.env } } : {}),
  });

/** Parse the Windows build number from `os.release()` (for example `10.0.22631` -> 22631). */
export function parseWindowsBuild(releaseString: string): number | undefined {
  const parts = releaseString.trim().split(".");
  if (parts.length < 3) return undefined;
  const build = Number(parts[2]);
  return Number.isSafeInteger(build) && build > 0 ? build : undefined;
}

function authenticodeRow(
  binaryPath: string | undefined,
  run: WindowsProbeRunner,
  env: NodeJS.ProcessEnv,
): Check {
  if (!binaryPath) {
    return info(
      "Authenticode signer: no helper binary installed yet (Authenticode release signing requires a code-signing certificate)",
    );
  }
  try {
    const out = run(
      resolveWindowsPowerShellPath(env),
      ["-NoProfile", "-NonInteractive", "-Command", AUTHENTICODE_SCRIPT],
      { env: { BROWX_DOCTOR_TARGET_PATH: binaryPath } },
    ).trim();
    const [status, subject = ""] = out.split("|");
    if (status === "Valid") {
      return pass(`Authenticode signer: valid (${subject || "signed"})`);
    }
    return warn(
      `Authenticode signer: ${status || "unknown"} for ${binaryPath}`,
      "Authenticode signing requires a release code-signing certificate; use BROWX_DESKTOP_HELPER_PATH only for local development.",
    );
  } catch {
    return info("Authenticode signer: could not inspect signature with Get-AuthenticodeSignature");
  }
}

function sessionRow(env: NodeJS.ProcessEnv): Check {
  const get = (key: string): string | undefined => getEnvValue(env, key, "win32");
  if (get("SSH_CONNECTION") || get("SSH_CLIENT") || get("SSH_TTY")) {
    return warn(
      "Windows session: SSH session (not an interactive desktop session)",
      "run the desktop helper inside an interactive logged-on Windows console or RDP session.",
    );
  }
  const sessionName = get("SESSIONNAME")?.trim() ?? "";
  if (!sessionName) {
    // Windows Terminal and the VS Code terminal can leave SESSIONNAME unset.
    if (get("WT_SESSION") || get("TERM_PROGRAM")) {
      return info("Windows session: interactive terminal host (SESSIONNAME is unset)");
    }
    return warn(
      "Windows session: SESSIONNAME is unset (likely non-interactive SSH or service session)",
      "run the desktop helper inside an interactive logged-on Windows session (for example a scheduled task with 'run only when user is logged on').",
    );
  }
  if (/^console$/i.test(sessionName)) {
    return pass(`Windows session: interactive console (${sessionName})`);
  }
  if (/^rdp-/i.test(sessionName)) {
    return info(`Windows session: interactive RDP session (${sessionName})`);
  }
  return warn(
    `Windows session: "${sessionName}" is not an interactive desktop session`,
    "run the desktop helper in an unlocked interactive console or RDP session.",
  );
}

function elevationRow(run: WindowsProbeRunner, env: NodeJS.ProcessEnv): Check {
  try {
    const out = run(windowsSystemToolPath("whoami.exe", env), ["/groups", "/fo", "csv", "/nh"]);
    // S-1-16-12288 is High Mandatory Level (elevated); S-1-16-16384 is System.
    if (out.includes("S-1-16-12288") || out.includes("S-1-16-16384")) {
      return warn(
        "elevation: process is running elevated (High or System integrity)",
        "run browxai and its desktop helper as a standard medium-integrity user; browxai never elevates.",
      );
    }
    return pass("elevation: not elevated (standard user integrity)");
  } catch {
    return info("elevation: could not inspect token integrity level via whoami");
  }
}

function captureBuildRow(releaseString: string): Check {
  const build = parseWindowsBuild(releaseString);
  if (build === undefined) {
    return info(`Windows build: could not parse release "${releaseString}"`);
  }
  if (build >= WINDOWS_CAPTURE_MIN_BUILD) {
    return pass(
      `Windows build ${releaseString}: meets Windows.Graphics.Capture floor (build >= ${WINDOWS_CAPTURE_MIN_BUILD}; PrintWindow capture and guarded input wired, unverified on Windows hardware)`,
    );
  }
  return warn(
    `Windows build ${releaseString}: below Windows 10 1903 (build ${WINDOWS_CAPTURE_MIN_BUILD})`,
    "upgrade to Windows 10 1903 or later for Windows.Graphics.Capture support.",
  );
}

/** Build the Windows-specific doctor rows for `windows-app` (RFC 0016 section 11). */
export async function windowsDesktopHelperRows(deps: WindowsDoctorDeps = {}): Promise<Check[]> {
  const baseCtx = deps.ctx ?? realHelperContext();
  const ctx = deps.ctx
    ? baseCtx
    : {
        ...baseCtx,
        platform: "win32" as const,
        uid: undefined,
        env: deps.env ?? baseCtx.env,
      };
  const run = deps.run ?? defaultRun;
  const rows: Check[] = [];

  // 1. Helper binary + SHA-256 digest against pin.
  const status = await desktopHelperStatus({ ctx, arch: deps.arch, pins: deps.pins });
  let binaryPath: string | undefined;
  if (status.source === "override") {
    binaryPath = status.path ?? undefined;
    rows.push(pass(`helper override: ${status.path} (BROWX_DESKTOP_HELPER_PATH)`));
  } else if (status.source === "installed" && status.digestState === "match") {
    binaryPath = status.path ?? undefined;
    rows.push(pass(`helper: ${status.detail}`));
  } else if (status.source === "installed" && status.digestState === "mismatch") {
    binaryPath = status.path ?? undefined;
    rows.push(warn(status.detail, "reinstall with `browxai desktop helper install`"));
  } else if (status.source === "installed") {
    binaryPath = status.path ?? undefined;
    rows.push(info(status.detail));
  } else {
    rows.push(
      warn(
        `helper: ${status.detail}`,
        "run `browxai desktop helper install` once a release is published, or set BROWX_DESKTOP_HELPER_PATH",
      ),
    );
  }

  // 2. Authenticode signer.
  rows.push(authenticodeRow(binaryPath, run, ctx.env));

  // 3. Interactive console session.
  rows.push(sessionRow(ctx.env));

  // 4. Non-elevated integrity level.
  rows.push(elevationRow(run, ctx.env));

  // 5. Windows build capture floor (1903 / 18362).
  rows.push(captureBuildRow(deps.osRelease ?? osRelease()));

  return rows;
}

/** Alias matching `linuxDesktopDoctorRows`. */
export const windowsDesktopDoctorRows = windowsDesktopHelperRows;
