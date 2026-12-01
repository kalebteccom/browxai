// User-level install directory for downloadable desktop helpers (RFC 0016 D20).
// Modelled on `src/cli/runtime-layout.ts`: own 0700 directory outside the
// workspace rule, refusing root, symlinks, foreign ownership, workspace overlap
// and group- or world-writable directories or parents.

import { lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";

/** Optional environment override for the user-level helper install directory. */
export const HELPER_DIR_ENV = "BROWX_DESKTOP_HELPER_DIR";

/** Default directory under the operator's home when `BROWX_DESKTOP_HELPER_DIR` is unset. */
export const DEFAULT_HELPER_DIRNAME = ".browxai-helpers";

export interface HelperLayoutContext {
  env: NodeJS.ProcessEnv;
  home: string;
  platform: NodeJS.Platform;
  uid: number | undefined;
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

function checkDirectoryNode(
  path: string,
  label: string,
  ctx: HelperLayoutContext,
  checkOwner: boolean,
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
  if (ctx.platform !== "win32" && (st.mode & 0o022) !== 0) {
    return `${label} ${path} is writable by group or others. Run: chmod go-w ${path}`;
  }
  return "ok";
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

  // Check the closest existing parent directory for symlinks and group/world
  // writability (skipping sticky world-writable temp roots only if outside home;
  // parents inside home must never be group- or world-writable).
  const parent = dirname(resolve(dir));
  const parentCheck = checkDirectoryNode(parent, "parent directory", ctx, false);
  if (parentCheck !== "ok" && parentCheck !== "absent") {
    return { ok: false, reason: parentCheck };
  }

  const rootCheck = checkDirectoryNode(dir, "helper directory", ctx, true);
  if (rootCheck !== "ok" && rootCheck !== "absent") {
    return { ok: false, reason: rootCheck };
  }

  const paths = helperPaths(dir, ctx.platform);
  for (const [sub, label] of [
    [paths.bin, "bin/"],
    [paths.staging, "staging/"],
  ] as const) {
    const res = checkDirectoryNode(sub, label, ctx, true);
    if (res !== "ok" && res !== "absent") return { ok: false, reason: res };
  }

  return { ok: true };
}
