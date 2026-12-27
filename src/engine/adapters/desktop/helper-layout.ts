// User-level install directory for downloadable desktop helpers (RFC 0016 D20).
// Modelled on `src/cli/runtime-layout.ts`: own 0700 directory outside the
// workspace rule, refusing root, symlinks, foreign ownership, workspace overlap
// and group- or world-writable directories or parents.

import { lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import {
  resolveCurrentWindowsIdentity,
  verifyWindowsPathAcl,
  type WindowsAclDeps,
  type WindowsAclIdentity,
} from "./helper-windows-acl.js";

/** Optional environment override for the user-level helper install directory. */
export const HELPER_DIR_ENV = "BROWX_DESKTOP_HELPER_DIR";

/** Default directory under the operator's home when `BROWX_DESKTOP_HELPER_DIR` is unset. */
export const DEFAULT_HELPER_DIRNAME = ".browxai-helpers";

export interface HelperLayoutContext {
  env: NodeJS.ProcessEnv;
  home: string;
  platform: NodeJS.Platform;
  uid: number | undefined;
  /** Optional Windows NTFS ACL verification hooks (tests and DI). */
  windowsAcl?: WindowsAclDeps;
}

export function realHelperContext(): HelperLayoutContext {
  return {
    env: process.env,
    home: homedir(),
    platform: process.platform,
    uid: typeof process.getuid === "function" ? process.getuid() : undefined,
  };
}

export interface HelperPaths {
  root: string;
  bin: string;
  staging: string;
  binary: string;
}

export function helperBinaryName(platform: NodeJS.Platform): string {
  return platform === "win32" ? "browxai-desktop-helper.exe" : "browxai-desktop-helper";
}

export function helperPaths(root: string, platform: NodeJS.Platform): HelperPaths {
  const bin = join(root, "bin");
  return {
    root,
    bin,
    staging: join(root, "staging"),
    binary: join(bin, helperBinaryName(platform)),
  };
}

function expandHome(value: string, home: string): string {
  return value.replace(/^~(?=$|\/)/, home);
}

/** Resolve the user-level helper directory (`BROWX_DESKTOP_HELPER_DIR` or `~/.browxai-helpers`). */
export function resolveHelperDir(ctx: HelperLayoutContext): { dir: string } | { error: string } {
  const fromEnv = ctx.env[HELPER_DIR_ENV]?.trim();
  if (fromEnv) {
    const expanded = expandHome(fromEnv, ctx.home);
    if (!isAbsolute(expanded)) {
      return { error: `${HELPER_DIR_ENV} must be an absolute path, got "${fromEnv}"` };
    }
    return { dir: resolve(expanded) };
  }
  return { dir: join(ctx.home, DEFAULT_HELPER_DIRNAME) };
}

function realish(p: string): string {
  const abs = resolve(p);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

function within(inner: string, outer: string): boolean {
  return inner === outer || inner.startsWith(outer.endsWith(sep) ? outer : outer + sep);
}

function overlapReason(dir: string, ctx: HelperLayoutContext): string | undefined {
  const rt = realish(dir);
  const wsRaw = ctx.env.BROWX_WORKSPACE?.trim();
  const ws = realish(wsRaw ? expandHome(wsRaw, ctx.home) : join(ctx.home, ".browxai"));
  if (within(rt, ws) || within(ws, rt)) {
    return `the helper directory ${dir} overlaps the workspace ${ws}. Keep them apart: set ${HELPER_DIR_ENV} or BROWX_WORKSPACE.`;
  }
  return undefined;
}

const MAX_ANCESTOR_WALK = 128;

function findClosestExistingAncestor(startPath: string): string | undefined {
  let cur = resolve(startPath);
  for (let i = 0; i < MAX_ANCESTOR_WALK; i += 1) {
    try {
      lstatSync(cur);
      return cur;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
    const next = dirname(cur);
    if (next === cur) return undefined;
    cur = next;
  }
  return undefined;
}

function checkDirectoryNode(
  path: string,
  label: string,
  ctx: HelperLayoutContext,
  checkOwner: boolean,
  winIdentity: WindowsAclIdentity | undefined,
  winSidCache: Map<string, string | undefined>,
): string {
  let st;
  try {
    st = lstatSync(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return "absent";
    throw e;
  }
  if (st.isSymbolicLink()) {
    return `${label} ${path} is a symlink. Use a real directory.`;
  }
  if (!st.isDirectory()) return `${label} ${path} is not a directory.`;
  if (checkOwner && ctx.uid !== undefined && st.uid !== ctx.uid) {
    return `${label} ${path} is owned by another user.`;
  }
  if (ctx.platform !== "win32") {
    if ((st.mode & 0o022) !== 0) {
      return `${label} ${path} is writable by group or others. Run: chmod go-w ${path}`;
    }
  } else {
    const acl = verifyWindowsPathAcl(
      path,
      label,
      { env: ctx.env, ...ctx.windowsAcl },
      winIdentity,
      winSidCache,
    );
    if (!acl.ok) return acl.reason;
  }
  return "ok";
}

function checkBinaryNodeWin32(
  path: string,
  ctx: HelperLayoutContext,
  winIdentity: WindowsAclIdentity | undefined,
  winSidCache: Map<string, string | undefined>,
): string {
  let st;
  try {
    st = lstatSync(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return "absent";
    throw e;
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    return "helper binary must be a regular file, not a symlink.";
  }
  const acl = verifyWindowsPathAcl(
    path,
    "helper binary",
    { env: ctx.env, ...ctx.windowsAcl },
    winIdentity,
    winSidCache,
  );
  return acl.ok ? "ok" : acl.reason;
}

/**
 * Inspect the helper directory and its existing parent chain before reading or
 * writing. Returns `{ ok: true }` or `{ ok: false, reason }`.
 */
export function inspectHelperDir(
  dir: string,
  ctx: HelperLayoutContext,
): { ok: true } | { ok: false; reason: string } {
  if (ctx.uid === 0) {
    return { ok: false, reason: "desktop helper install does not run as root." };
  }
  const overlap = overlapReason(dir, ctx);
  if (overlap) return { ok: false, reason: overlap };

  let winIdentity: WindowsAclIdentity | undefined;
  const winSidCache = new Map<string, string | undefined>();
  if (ctx.platform === "win32") {
    winIdentity = resolveCurrentWindowsIdentity({ env: ctx.env, ...ctx.windowsAcl });
    if (!winIdentity) {
      return {
        ok: false,
        reason:
          "could not determine current Windows user SID to verify NTFS ACL on helper directory (windows-acl-user-sid-unavailable).",
      };
    }
  }

  // Walk up to the closest existing ancestor directory so a nested non-existent
  // helper path cannot bypass parent-directory safety or NTFS ACL checks.
  const ancestor = findClosestExistingAncestor(dirname(resolve(dir)));
  if (!ancestor) {
    return {
      ok: false,
      reason: "could not locate an existing parent directory for helper directory.",
    };
  }
  const parentCheck = checkDirectoryNode(
    ancestor,
    "parent directory",
    ctx,
    false,
    winIdentity,
    winSidCache,
  );
  if (parentCheck !== "ok" && parentCheck !== "absent") {
    return { ok: false, reason: parentCheck };
  }

  const rootCheck = checkDirectoryNode(
    dir,
    "helper directory",
    ctx,
    true,
    winIdentity,
    winSidCache,
  );
  if (rootCheck !== "ok" && rootCheck !== "absent") {
    return { ok: false, reason: rootCheck };
  }

  const paths = helperPaths(dir, ctx.platform);
  for (const [sub, label] of [
    [paths.bin, "bin/"],
    [paths.staging, "staging/"],
  ] as const) {
    const res = checkDirectoryNode(sub, label, ctx, true, winIdentity, winSidCache);
    if (res !== "ok" && res !== "absent") return { ok: false, reason: res };
  }

  if (ctx.platform === "win32") {
    const binCheck = checkBinaryNodeWin32(paths.binary, ctx, winIdentity, winSidCache);
    if (binCheck !== "ok" && binCheck !== "absent") return { ok: false, reason: binCheck };
  }

  return { ok: true };
}
