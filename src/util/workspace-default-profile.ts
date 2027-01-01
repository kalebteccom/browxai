// `BROWX_DEFAULT_PROFILE` resolution and symlink check.
// Extracted from `src/util/workspace.ts` to keep both modules concise.

import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
} from "node:fs";
import { isAbsolute, parse, resolve, win32 } from "node:path";
import { log } from "./logging.js";
import { expandTilde, foldAsciiCase } from "./win32-fs.js";
import {
  currentWin32UserSid,
  isUnderPrivateWin32Root,
  restrictWin32PrivateDir,
  warnExistingWin32Dir,
  type ExecIcaclsFn,
} from "./win32-acl.js";

/** True when `p` exists as a symbolic link (even if dangling). */
export function isDanglingLink(p: string): boolean {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * `BROWX_DEFAULT_PROFILE=<dir>`: the persistent profile directory the default
 * session launches on, for an embedder that keeps browser profiles outside the
 * workspace. Operator-set, like `BROWX_WORKSPACE`, so it may sit anywhere; the
 * checks stop a typo or a planted link from pointing a browser profile, which
 * holds cookies and saved logins, somewhere unintended.
 *
 * Refuses a relative path, the filesystem root, the home directory itself, a
 * symlink, a non-directory, and a directory owned by another user. Creates a
 * missing directory with mode 0700. Warns (does not refuse) when an existing
 * directory is readable by group or others. Returns undefined when unset.
 */
export interface DefaultProfileDeps {
  readonly platform?: NodeJS.Platform;
  readonly home?: string;
  readonly getuid?: () => number | undefined;
  readonly openSync?: typeof openSync;
  readonly fstatSync?: typeof fstatSync;
  readonly fchmodSync?: typeof fchmodSync;
  readonly closeSync?: typeof closeSync;
  readonly execFileSync?: ExecIcaclsFn;
  readonly userSid?: () => string | undefined;
  readonly warn?: (message: string) => void;
}

export function resolveDefaultProfileDir(
  env: NodeJS.ProcessEnv = process.env,
  deps: DefaultProfileDeps = {},
): string | undefined {
  const raw = env.BROWX_DEFAULT_PROFILE?.trim();
  if (!raw) return undefined;
  const platform = deps.platform ?? process.platform;
  const home = deps.home ?? homedir();
  const getuid = deps.getuid ?? (() => process.getuid?.());
  const open = deps.openSync ?? openSync;
  const fstat = deps.fstatSync ?? fstatSync;
  const fchmod = deps.fchmodSync ?? fchmodSync;
  const close = deps.closeSync ?? closeSync;
  const execIcacls: ExecIcaclsFn =
    deps.execFileSync ?? ((file, args, opts) => execFileSync(file, [...args], opts));
  const warn = deps.warn ?? ((message: string) => log.warn(message));
  const userSid = deps.userSid ?? (() => currentWin32UserSid(env));
  const fail = (why: string): never => {
    throw new Error(`BROWX_DEFAULT_PROFILE: ${why} (got "${raw}")`);
  };
  if (raw.includes("\0")) fail("contains a NUL byte");
  const expanded = expandTilde(raw, home, platform);
  const abs = isAbsolute(expanded) || (platform === "win32" && win32.isAbsolute(expanded));
  if (!abs) fail("must be an absolute path or start with ~/");
  const dir = resolve(expanded);
  if (dir === parse(dir).root) fail("cannot be the filesystem root; name a subdirectory");
  if (
    platform === "win32"
      ? foldAsciiCase(dir) === foldAsciiCase(resolve(home))
      : dir === resolve(home)
  )
    fail("cannot be the home directory itself; name a subdirectory");
  if (existsSync(dir) || isDanglingLink(dir)) {
    const st = lstatSync(dir);
    if (st.isSymbolicLink()) fail("is a symlink; point it at the real directory");
    if (!st.isDirectory()) fail("exists and is not a directory");
    const uid = getuid();
    if (uid !== undefined && st.uid !== uid) fail("is owned by another user");
    // POSIX mode-bit checks do not apply on Windows: Node synthesizes 0o777
    // for every writable directory on NTFS. Warn when an existing Windows
    // profile sits outside user-private roots (%USERPROFILE% / %LOCALAPPDATA%).
    if (platform === "win32") {
      if (!isUnderPrivateWin32Root(dir, home, env)) {
        warnExistingWin32Dir("BROWX_DEFAULT_PROFILE", dir, warn);
      }
    } else if ((st.mode & 0o077) !== 0) {
      warn(
        `BROWX_DEFAULT_PROFILE ${dir} is accessible to group or others ` +
          `(mode ${(st.mode & 0o777).toString(8)}); a browser profile holds cookies and saved logins, chmod 700 it`,
      );
    }
    return dir;
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // Something could have swapped the path between the existence check and the
  // mkdir. Check again, then chmod through a descriptor opened with O_NOFOLLOW,
  // so the mode lands on the directory we checked and never on a link target.
  const st = lstatSync(dir);
  if (st.isSymbolicLink()) fail("became a symlink while it was being created");
  if (!st.isDirectory()) fail("is not a directory after creation");
  const uid = getuid();
  if (uid !== undefined && st.uid !== uid) fail("is owned by another user after creation");
  // Opening a directory with openSync + fchmodSync fails with EISDIR/EACCES on
  // Windows; POSIX hosts tighten mode bits through the checked descriptor, and
  // Windows restricts ACLs via System32 icacls.exe when outside user-private roots.
  if (platform === "win32") {
    if (!isUnderPrivateWin32Root(dir, home, env)) {
      restrictWin32PrivateDir("BROWX_DEFAULT_PROFILE", dir, env, warn, execIcacls, userSid);
    }
  } else {
    const fd = open(
      dir,
      fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | (fsConstants.O_DIRECTORY ?? 0),
    );
    try {
      const fdStat = fstat(fd);
      if (!fdStat.isDirectory()) fail("opened descriptor is not a directory");
      if (uid !== undefined && fdStat.uid !== uid)
        fail("opened descriptor is owned by another user");
      fchmod(fd, 0o700);
    } finally {
      close(fd);
    }
  }
  return dir;
}
