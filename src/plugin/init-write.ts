// The filesystem side of `browxai plugin init`: resolve and vet the target
// directory, then write the scaffold into it.
//
// Rules, checked before any byte is written and again right before the first one:
//   - a `..` segment, a Windows device name (con, nul, com1 ...) or a
//     drive-relative path (`C:foo`) in `--dir` is refused;
//   - the target and every existing directory between the base (the working
//     directory, or the parent of an absolute `--dir`) and the target must be a
//     real directory, not a symlink;
//   - an existing target must be an empty directory, and it must be the same
//     directory (device and inode) when the write starts as when it was checked.
// Files are created with the exclusive flag, so a path that appears between the
// check and the write is never overwritten or followed. Every subdirectory the
// writer touches is checked the same way. A failed write removes only what this
// run created: each file is compared by device and inode before it is unlinked,
// and cleanup is skipped, with the leftovers reported, once any component of the
// target has turned into a symlink.

import {
  closeSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  rmdirSync,
  unlinkSync,
  writeSync,
  type BigIntStats,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isWindowsReservedOrTrailingDotSpace } from "../util/win32-fs.js";
import type { ScaffoldPlan } from "./scaffold.js";

/** Device and inode of a filesystem object, as read from `lstat`. */
export interface Identity {
  readonly dev: bigint;
  readonly ino: bigint;
}

export const identityOf = (st: BigIntStats): Identity => ({ dev: st.dev, ino: st.ino });
const sameIdentity = (a: Identity, b: Identity): boolean => a.dev === b.dev && a.ino === b.ino;

export function lstatOrUndefined(path: string): BigIntStats | undefined {
  try {
    return lstatSync(path, { bigint: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

/** Windows reserves these names in every directory, with or without an extension. */
const RESERVED_DEVICE_RE =
  /^(?:CON|CONIN\$|CONOUT\$|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\s*[.:]|\s*$)/i;

/** True for `con`, `CONIN$`, `CONOUT$`, `NUL.txt`, `com1 `, trailing dots/spaces, and the like. */
export function isDeviceName(segment: string): boolean {
  return isWindowsReservedOrTrailingDotSpace(segment);
}

/** A refusal reason, or the resolved absolute target and the base the symlink walk starts at. */
export type TargetResult =
  | { readonly ok: true; readonly target: string; readonly base: string }
  | { readonly ok: false; readonly error: string };

export function resolveTarget(dirArg: string, cwd: string): TargetResult {
  if (dirArg.includes("\0")) return { ok: false, error: "--dir contains a NUL byte" };
  if (/[\r\n]/.test(dirArg)) return { ok: false, error: "--dir contains a newline character" };
  if (/^[\\/]{2}/.test(dirArg)) {
    return {
      ok: false,
      error: `--dir ${JSON.stringify(dirArg)} is a UNC or Windows device path: give a local directory path`,
    };
  }
  if (/^[A-Za-z]:(?![\\/])/.test(dirArg)) {
    return {
      ok: false,
      error: `--dir ${JSON.stringify(dirArg)} is a drive-relative path: give a full path or one relative to the current directory`,
    };
  }
  const segments = dirArg.split(/[\\/]+/).filter((s) => s !== "" && s !== ".");
  if (segments.includes("..")) {
    return { ok: false, error: `--dir ${JSON.stringify(dirArg)} contains a ".." segment` };
  }
  // An absolute path names its own parent as trusted: only its last segment is vetted.
  const named = isAbsolute(dirArg) ? segments.slice(-1) : segments;
  for (const seg of named) {
    if (seg.includes(":")) {
      return {
        ok: false,
        error: `${JSON.stringify(seg)} contains a colon (":", NTFS alternate data stream): pick another directory name`,
      };
    }
    if (RESERVED_DEVICE_RE.test(seg)) {
      return {
        ok: false,
        error: `${JSON.stringify(seg)} is a reserved device name on Windows: pick another directory name`,
      };
    }
    if (/[. ]$/.test(seg)) {
      return {
        ok: false,
        error: `${JSON.stringify(seg)} ends with a dot or space, which Windows silently strips: pick another directory name`,
      };
    }
  }
  const target = resolve(cwd, dirArg);
  const base = isAbsolute(dirArg) ? dirname(target) : cwd;
  return { ok: true, target, base };
}

/** True when `path` is strictly below `base`. */
function strictlyBelow(base: string, path: string): boolean {
  const rel = relative(base, path);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** Refusal reason when a component from `base` down to `target` is a symlink or a file. */
export function chainProblem(target: string, base: string): string | undefined {
  const paths: string[] = [];
  let current = base;
  const rel = relative(base, target);
  for (const part of rel === "" ? [] : rel.split(sep)) {
    current = join(current, part);
    paths.push(current);
  }
  if (paths.length === 0) paths.push(base);
  for (const path of paths) {
    const st = lstatOrUndefined(path);
    if (st === undefined) return undefined;
    if (st.isSymbolicLink()) return `${path} is a symlink: refusing to write through it`;
    if (!st.isDirectory()) return `${path} exists and is not a directory`;
  }
  return undefined;
}

/** Refusal reason for `target`, or `undefined` when it is safe to write into. */
export function targetProblem(target: string, base: string): string | undefined {
  const chain = chainProblem(target, base);
  if (chain !== undefined) return chain;
  if (lstatOrUndefined(target) !== undefined && readdirSync(target).length > 0) {
    return `${target} already exists and is not empty: refusing to overwrite it`;
  }
  return undefined;
}

/** The target's identity at check time, or `undefined` when it does not exist yet. */
export function targetIdentity(target: string): Identity | undefined {
  const st = lstatOrUndefined(target);
  return st === undefined ? undefined : identityOf(st);
}

/** The filesystem calls the writer makes, so a test can inject a failure. */
export interface WriteOps {
  /** Create `path` exclusively and write it. `created` runs once the file exists,
   *  with its fd-derived identity when available. */
  writeFile(path: string, content: string, created: (id?: Identity) => void): void;
  mkdir(path: string): void;
  unlink(path: string): void;
  rmdir(path: string): void;
}

export const REAL_WRITE_OPS: WriteOps = {
  writeFile(path, content, created) {
    const fd = openSync(path, "wx", 0o644);
    try {
      const st = fstatSync(fd, { bigint: true });
      created(identityOf(st));
      writeSync(fd, content);
    } finally {
      closeSync(fd);
    }
  },
  mkdir: (path) => {
    mkdirSync(path);
  },
  unlink: (path) => {
    unlinkSync(path);
  },
  rmdir: (path) => {
    rmdirSync(path);
  },
};

interface Created {
  readonly path: string;
  readonly id: Identity;
}

/** Remove what a failed run created. Returns the paths it left in place. */
function cleanUp(
  target: string,
  base: string,
  files: Created[],
  dirs: Created[],
  ops: WriteOps,
): string[] {
  const left: string[] = [];
  if (chainProblem(target, base) !== undefined) {
    return [...files, ...dirs].map((c) => c.path);
  }
  for (const file of [...files].reverse()) {
    const parent = lstatOrUndefined(dirname(file.path));
    const st = lstatOrUndefined(file.path);
    if (st === undefined) continue;
    const parentOk = parent !== undefined && !parent.isSymbolicLink() && parent.isDirectory();
    if (
      !parentOk ||
      st.isSymbolicLink() ||
      !st.isFile() ||
      !sameIdentity(identityOf(st), file.id)
    ) {
      left.push(file.path);
      continue;
    }
    try {
      ops.unlink(file.path);
    } catch {
      left.push(file.path);
    }
  }
  for (const dir of [...dirs].reverse()) {
    const st = lstatOrUndefined(dir.path);
    if (st === undefined) continue;
    if (st.isSymbolicLink() || !st.isDirectory() || !sameIdentity(identityOf(st), dir.id)) {
      left.push(dir.path);
      continue;
    }
    try {
      ops.rmdir(dir.path);
    } catch {
      left.push(dir.path);
    }
  }
  return left;
}

/**
 * Write the plan under `target`. `expected` is the target's identity when it
 * was checked (`undefined` when it did not exist). Returns an error message, or
 * `undefined` on success. A failed run removes what it created.
 */
export function writePlan(
  plan: ScaffoldPlan,
  target: string,
  base: string,
  expected: Identity | undefined,
  ops: WriteOps = REAL_WRITE_OPS,
): string | undefined {
  const files: Created[] = [];
  const dirs: Created[] = [];
  let madeTarget = false;
  const ensureDir = (dir: string): void => {
    const st = lstatOrUndefined(dir);
    if (st !== undefined) {
      if (dir === target && expected === undefined && !madeTarget) {
        throw new Error(`${target} already exists: refusing to write into it`);
      }
      if (strictlyBelow(base, dir) && (st.isSymbolicLink() || !st.isDirectory())) {
        throw new Error(`${dir} is not a real directory: refusing to write through it`);
      }
      return;
    }
    ensureDir(dirname(dir));
    ops.mkdir(dir);
    if (dir === target) madeTarget = true;
    const made = lstatOrUndefined(dir);
    if (made !== undefined) dirs.push({ path: dir, id: identityOf(made) });
  };
  try {
    ensureDir(target);
    if (expected === undefined && !madeTarget) {
      throw new Error(`${target} appeared after it was checked`);
    }
    const now = lstatOrUndefined(target);
    if (now === undefined || now.isSymbolicLink() || !now.isDirectory()) {
      throw new Error(`${target} changed while it was being prepared`);
    }
    if (expected !== undefined && !sameIdentity(identityOf(now), expected)) {
      throw new Error(`${target} was replaced after it was checked`);
    }
    const problem = targetProblem(target, base);
    if (problem !== undefined) throw new Error(problem);
    for (const [path, content] of plan.files) {
      const full = join(target, ...path.split("/"));
      ensureDir(dirname(full));
      ops.writeFile(full, content, (id) => {
        if (id !== undefined) {
          files.push({ path: full, id });
          return;
        }
        const st = lstatOrUndefined(full);
        if (st !== undefined) files.push({ path: full, id: identityOf(st) });
      });
    }
    return undefined;
  } catch (err) {
    const left = cleanUp(target, base, files, dirs, ops);
    const reason = err instanceof Error ? err.message : String(err);
    return left.length === 0 ? reason : `${reason}; left in place: ${left.join(", ")}`;
  }
}

/** Quote `path` for the shell that will run the printed command. */
export function shellQuote(path: string, platform: NodeJS.Platform = process.platform): string {
  const win = platform === "win32";
  if (win) {
    if (path.includes("\0") || /[\r\n]/.test(path)) {
      throw new Error("cannot safely shell-quote a Windows path containing CR, LF, or NUL");
    }
    if (/^[A-Za-z0-9_@+=:,./\\-]+$/.test(path)) return path;
    // Characters cmd.exe or PowerShell expand/break inside double quotes use
    // PowerShell-safe single quoting (doubling literal single quotes).
    if (/["%$`]/.test(path)) {
      return `'${path.replace(/'/g, "''")}'`;
    }
    return `"${path}"`;
  }
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(path)) return path;
  return `'${path.replace(/'/g, `'\\''`)}'`;
}
