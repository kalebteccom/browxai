// Writes the `browxai` link that decideCommandLink chose (RFC 0024 section 9).
//
// The directory is a place other programs trust, so every write re-checks it:
// each component from `/` down is a real directory (no symlink), owned by this
// user or root, and not writable by group or others, except a sticky ancestor
// whose next component is owned by this user or root. The chosen directory itself
// may never be group- or world-writable. The directory is then opened with
// O_DIRECTORY | O_NOFOLLOW and its descriptor's device, inode, owner and mode are
// checked against the path walk.
//
// Node has no symlinkat or renameat, so the link is made by path inside that
// checked directory. The window between the descriptor check and the write is
// closed by the walk itself: no other user can rename or replace any component,
// and the descriptor is checked again after the write.
//
// It never overwrites a regular file, never replaces a link unless it still points
// at the browxai install the decision saw, and replaces one only by renaming a new
// link over it. It never escalates.

import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readlinkSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  type Stats,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { isBrowxaiLinkTarget, linuxTarballInstallDirs } from "./command-link.js";

export const COMMAND_NAME = "browxai";

/** The sticky bit. `fs.constants` does not export it. */
const S_ISVTX = 0o1000;

export interface CommandLinkWrite {
  /** The real path of the directory, as the decision named it. */
  dir: string;
  /** The absolute path the link points at. */
  target: string;
  /** For a replace: the target the decision saw on the old link. The writer
   *  replaces only a link that still points there. */
  replaceTarget?: string;
  /** Runtime directories whose launcher counts as browxai's, beyond the default. */
  runtimeDirs?: string[];
  /** Linux release tarball install directories whose `bin` links count as
   *  browxai's. Default: the one the installer uses for this user. */
  installDirs?: string[];
}

/** Why the writer made no link. Stable codes. */
export type CommandLinkRefusal =
  | "relative-path"
  | "missing"
  | "not-directory"
  | "symlink-in-path"
  | "other-owner"
  | "group-writable"
  | "world-writable"
  | "ancestor-writable"
  | "not-writable"
  | "directory-changed"
  | "not-a-link"
  | "foreign-link"
  | "changed-since-decision";

export type CommandLinkWriteResult =
  | { ok: true; outcome: "created" | "replaced" | "unchanged"; path: string }
  | { ok: false; refusal: CommandLinkRefusal; path: string };

class Refused extends Error {
  constructor(readonly refusal: CommandLinkRefusal) {
    super(refusal);
  }
}

function uid(): number {
  return typeof process.getuid === "function" ? process.getuid() : -1;
}

function ownedByUserOrRoot(st: Stats, me: number): boolean {
  return st.uid === me || st.uid === 0;
}

function lstatOrRefuse(path: string): Stats {
  try {
    return lstatSync(path);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") throw new Refused("missing");
    if (code === "ENOTDIR") throw new Refused("not-directory");
    if (code === "ELOOP") throw new Refused("symlink-in-path");
    throw e;
  }
}

/** Check one directory the link would go in. */
function checkTargetDir(st: Stats, me: number): void {
  if (!ownedByUserOrRoot(st, me)) throw new Refused("other-owner");
  if (st.mode & 0o002) throw new Refused("world-writable");
  if (st.mode & 0o020) throw new Refused("group-writable");
}

/** Walk `/` down to `dir`. Returns the stats of `dir`. */
function checkChain(dir: string, me: number): Stats {
  const chain: string[] = [];
  for (let p = dir; ; p = dirname(p)) {
    chain.unshift(p);
    if (p === dirname(p)) break;
  }
  const stats = chain.map((p) => {
    const st = lstatOrRefuse(p);
    if (st.isSymbolicLink()) throw new Refused("symlink-in-path");
    if (!st.isDirectory()) throw new Refused("not-directory");
    return st;
  });
  const own = stats.pop();
  if (!own) throw new Refused("missing");
  stats.forEach((st, i) => {
    if (!ownedByUserOrRoot(st, me)) throw new Refused("ancestor-writable");
    if ((st.mode & 0o022) === 0) return;
    // A sticky directory lets others add entries but not rename one they don't own.
    const child = stats[i + 1] ?? own;
    if ((st.mode & S_ISVTX) === 0 || !ownedByUserOrRoot(child, me)) {
      throw new Refused("ancestor-writable");
    }
  });
  checkTargetDir(own, me);
  return own;
}

function sameDir(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.uid === b.uid && a.mode === b.mode;
}

/** Open the directory without following a final symlink and check the descriptor
 *  names the directory the walk checked. Returns the open descriptor. */
function openChecked(dir: string, walked: Stats, me: number): number {
  let fd: number;
  try {
    const cloexec = (constants as { readonly O_CLOEXEC?: number }).O_CLOEXEC;
    fd = openSync(
      dir,
      constants.O_RDONLY |
        constants.O_DIRECTORY |
        constants.O_NOFOLLOW |
        (typeof cloexec === "number" ? cloexec : 0),
    );
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ELOOP") throw new Refused("symlink-in-path");
    if (code === "ENOTDIR") throw new Refused("not-directory");
    if (code === "ENOENT") throw new Refused("missing");
    throw e;
  }
  try {
    const st = fstatSync(fd);
    if (!sameDir(st, walked)) throw new Refused("directory-changed");
    checkTargetDir(st, me);
    return fd;
  } catch (e) {
    closeSync(fd);
    throw e;
  }
}

/** The directory as the path names it now. A directory that vanished or turned
 *  into a file during the write is a changed directory, not an unhandled error. */
function statAfterWrite(dir: string): Stats {
  try {
    return lstatSync(dir);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") throw new Refused("directory-changed");
    throw e;
  }
}

/** With group and other write already refused, only the owner's bit can let the
 *  user write. Root writes anywhere, and browxai never escalates to it. */
function writableByUser(st: Stats, me: number): boolean {
  if (me === 0) return true;
  return st.uid === me && (st.mode & 0o200) !== 0;
}

/** Turn a permission error from the write itself into a refusal. */
function permission(e: unknown): never {
  const code = (e as NodeJS.ErrnoException).code;
  if (code === "EACCES" || code === "EPERM") throw new Refused("not-writable");
  throw e;
}

/** What `<dir>/browxai` holds now. */
function existing(
  path: string,
): { kind: "none" } | { kind: "link"; target: string } | { kind: "other" } {
  let st: Stats;
  try {
    st = lstatSync(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { kind: "none" };
    throw e;
  }
  if (!st.isSymbolicLink()) return { kind: "other" };
  try {
    return { kind: "link", target: readlinkSync(path) };
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") throw new Refused("changed-since-decision");
    if (code === "EINVAL") throw new Refused("not-a-link");
    throw e;
  }
}

function linkTargetAbs(path: string, raw: string): string {
  return isAbsolute(raw) ? raw : resolve(dirname(path), raw);
}

function create(path: string, target: string): void {
  try {
    symlinkSync(target, path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") throw new Refused("changed-since-decision");
    permission(e);
  }
}

/** Put a new link at a temporary name, then rename it over the old link. */
function replace(path: string, target: string): void {
  const suffix = `${process.pid}-${randomBytes(6).toString("hex")}`;
  const temp = join(dirname(path), `.${COMMAND_NAME}-link-${suffix}`);
  try {
    symlinkSync(target, temp);
  } catch (e) {
    permission(e);
  }
  try {
    renameSync(temp, path);
  } catch (e) {
    try {
      unlinkSync(temp);
    } catch {
      /* the temporary link is ours; leaving it is harmless */
    }
    if ((e as NodeJS.ErrnoException).code === "EISDIR") throw new Refused("not-a-link");
    permission(e);
  }
}

function apply(req: CommandLinkWrite, path: string): "created" | "replaced" | "unchanged" {
  const now = existing(path);
  if (now.kind === "other") throw new Refused("not-a-link");
  if (now.kind === "none") {
    if (req.replaceTarget !== undefined) throw new Refused("changed-since-decision");
    create(path, req.target);
    return "created";
  }
  const current = linkTargetAbs(path, now.target);
  if (current === req.target) return "unchanged";
  const installDirs = req.installDirs ?? linuxTarballInstallDirs(process.env, homedir());
  if (!isBrowxaiLinkTarget(current, req.runtimeDirs, installDirs))
    throw new Refused("foreign-link");
  if (req.replaceTarget === undefined || current !== req.replaceTarget) {
    throw new Refused("changed-since-decision");
  }
  replace(path, req.target);
  return "replaced";
}

/** Make or replace `<dir>/browxai` as a link to `req.target`. */
export function writeCommandLink(req: CommandLinkWrite): CommandLinkWriteResult {
  const path = join(req.dir, COMMAND_NAME);
  if (
    req.dir.includes("\0") ||
    req.target.includes("\0") ||
    !isAbsolute(req.dir) ||
    resolve(req.dir) !== req.dir ||
    !isAbsolute(req.target) ||
    resolve(req.target) !== req.target
  ) {
    return { ok: false, refusal: "relative-path", path };
  }
  const me = uid();
  let fd: number | undefined;
  try {
    const walked = checkChain(req.dir, me);
    fd = openChecked(req.dir, walked, me);
    if (!writableByUser(walked, me)) throw new Refused("not-writable");
    const outcome = apply(req, path);
    // The write went by path, so the path must still name the checked directory.
    if (!sameDir(fstatSync(fd), statAfterWrite(req.dir))) throw new Refused("directory-changed");
    return { ok: true, outcome, path };
  } catch (e) {
    if (e instanceof Refused) return { ok: false, refusal: e.refusal, path };
    throw e;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
