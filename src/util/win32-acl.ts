// Windows NTFS private-directory ACL helpers for workspace and profile dirs.
//
// Extracted from `src/util/workspace.ts` so the workspace chokepoint stays well
// within the module line budget while keeping all Windows SID / System32
// icacls logic in one focused leaf module.

import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import {
  getEnvValue,
  isSameOrWithinPath,
  isWin32DriveAbsoluteDir,
  windowsSystemToolPath,
} from "./win32-fs.js";

const ICACLS_TIMEOUT_MS = 5_000;

export type ExecIcaclsFn = (
  file: string,
  args: readonly string[],
  opts: { stdio: "ignore"; timeout: number; windowsHide: true },
) => unknown;

export type ExecWhoamiFn = (
  file: string,
  args: readonly string[],
  opts: { encoding: "utf8"; timeout: number; windowsHide: true },
) => string;

/** True when `dir` sits inside `%USERPROFILE%` (falling back to `home`) or
 *  `%LOCALAPPDATA%` on Windows, where NTFS inherits a user-private ACL. */
export function isUnderPrivateWin32Root(
  dir: string,
  home: string,
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  const userProfile = getEnvValue(env, "USERPROFILE", "win32")?.trim() || home;
  const localAppData = getEnvValue(env, "LOCALAPPDATA", "win32")?.trim();
  const roots = [userProfile, localAppData].filter(
    (r): r is string =>
      Boolean(r) &&
      (isWin32DriveAbsoluteDir(r!) ||
        (process.platform !== "win32" && r!.startsWith("/") && !r!.startsWith("//"))),
  );
  return roots.some((root) => isSameOrWithinPath(dir, resolve(root), "win32"));
}

/** A Windows security identifier as `whoami /user` prints it. */
const WIN32_SID_RE = /^S-1-\d+(?:-\d+)+$/;

/** The SID in `whoami.exe /user /fo csv /nh` output
 *  (`"DOMAIN\user","S-1-5-21-..."`), or undefined when there is none. */
export function parseWhoamiUserSid(out: string): string | undefined {
  const line = out.split(/\r?\n/).find((l) => l.trim().length > 0);
  const fields = line?.match(/"([^"]*)"/g)?.map((f) => f.slice(1, -1).trim());
  const sid = fields?.[fields.length - 1];
  return sid !== undefined && WIN32_SID_RE.test(sid) ? sid : undefined;
}

/** The current user's SID, read from System32 `whoami.exe`. The SID comes from
 *  the process token, so an edited `USERNAME` or `USERDOMAIN` cannot redirect
 *  the grant. Undefined when `whoami.exe` fails or prints no SID. */
export function currentWin32UserSid(
  env: Readonly<Record<string, string | undefined>> = process.env,
  exec: ExecWhoamiFn = (file, args, opts) => execFileSync(file, [...args], opts),
): string | undefined {
  try {
    const out = exec(windowsSystemToolPath("whoami.exe", env), ["/user", "/fo", "csv", "/nh"], {
      encoding: "utf8",
      timeout: ICACLS_TIMEOUT_MS,
      windowsHide: true,
    });
    return parseWhoamiUserSid(out);
  } catch {
    return undefined;
  }
}

/** Restrict a newly created Windows directory outside `%USERPROFILE%` and
 *  `%LOCALAPPDATA%` to the current user's SID with System32 `icacls.exe`. Best
 *  effort: when the SID cannot be read, `icacls` does not run at all (removing
 *  inheritance without a grant would lock the user out), and when either step
 *  fails the start continues with a warning that gives the command to run. */
export function restrictWin32PrivateDir(
  label: string,
  dir: string,
  env: Readonly<Record<string, string | undefined>>,
  warn: (message: string) => void,
  execIcacls: ExecIcaclsFn,
  userSid: () => string | undefined,
): void {
  const sid = userSid();
  if (sid !== undefined) {
    const icaclsPath = windowsSystemToolPath("icacls.exe", env);
    try {
      execIcacls(icaclsPath, [dir, "/inheritance:r", "/grant:r", `*${sid}:(OI)(CI)F`], {
        stdio: "ignore",
        timeout: ICACLS_TIMEOUT_MS,
        windowsHide: true,
      });
      return;
    } catch {
      /* fall through to the warning */
    }
  }
  warn(
    `${label} ${dir} is outside %USERPROFILE% and %LOCALAPPDATA% and browxai could not ` +
      `restrict its Windows ACL to your user. Browser profiles hold cookies and saved logins. ` +
      `Run icacls "${dir}" /inheritance:r /grant:r "%USERNAME%:(OI)(CI)F"`,
  );
}

/** Warn that an existing Windows directory outside the user's profile folders
 *  keeps whatever ACL it has. browxai does not change the ACL of a directory it
 *  did not create. */
export function warnExistingWin32Dir(
  label: string,
  dir: string,
  warn: (message: string) => void,
): void {
  warn(
    `${label} ${dir} is outside %USERPROFILE% and %LOCALAPPDATA% on Windows and browxai ` +
      `left its ACL as it is. Browser profiles hold cookies and saved logins, so check that ` +
      `only your user can read it, for example with icacls "${dir}" /inheritance:r /grant:r "%USERNAME%:(OI)(CI)F"`,
  );
}
