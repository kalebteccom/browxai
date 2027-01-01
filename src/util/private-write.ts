// Owner-only writes for files that hold cookies, tokens or session content.
//
// A file written with the default umask is usually 0644, so on a shared host
// any local user can read a saved login. These helpers create directories 0700
// and files 0600, and tighten an existing one whose mode is looser before new
// contents land in it. Windows has no POSIX mode bits (Node reports 0o666 or
// 0o777 for any writable entry), so there the helpers write without a chmod.
//
// Only a file's owner may chmod it. An entry another user owns (a workspace
// filled by an earlier run as root, say) or a mount with fixed modes can still
// be writable, so a chmod that fails is a warning and the write goes on.

import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  writeFileSync,
} from "node:fs";
import { log } from "./logging.js";

export const PRIVATE_DIR_MODE = 0o700;
export const PRIVATE_FILE_MODE = 0o600;

/** The mode bits of `p` when it is a real file or directory (not a link), or
 *  null when it is missing or a link. A link is left alone: chmod would follow
 *  it to its target. */
function ownMode(p: string): number | null {
  try {
    const st = lstatSync(p);
    return st.isSymbolicLink() ? null : st.mode & 0o777;
  } catch {
    return null;
  }
}

/** Entries whose chmod failed and was warned about, so each is named once. */
const warned = new Set<string>();

function warnChmodFailure(p: string, mode: number, current: number, err: unknown): void {
  if (warned.has(p)) return;
  warned.add(p);
  log.warn(
    `could not make "${p}" owner-only (${(err as Error).message}). Its mode stays ` +
      `${current.toString(8)}, so other users on this host may be able to read it. ` +
      `Change its owner to the user browxai runs as, or run chmod ${mode.toString(8)} on it as its owner.`,
  );
}

function assertNotSymlinkOrNonRegular(path: string): void {
  let st;
  try {
    st = lstatSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
  if (st.isSymbolicLink()) {
    throw new Error(`refusing to write "${path}": it is a symbolic link`);
  }
  if (!st.isFile()) {
    throw new Error(`refusing to write "${path}": it is not a regular file`);
  }
}

/** chmod `p` to `mode` when it is a real entry whose mode grants any bit `mode`
 *  does not. A chmod that fails logs one warning per entry and never throws.
 *  Returns false every time it fails, so a caller can tell the agent too. */
export function tightenMode(
  p: string,
  mode: number,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform === "win32") return true;
  const current = ownMode(p);
  if (current === null || (current & ~mode) === 0) return true;
  try {
    chmodSync(p, mode);
    return true;
  } catch (err) {
    warnChmodFailure(p, mode, current, err);
    return false;
  }
}

/** Create `dir` (and any missing parent) as 0700. An existing `dir` looser than
 *  0700 is tightened; existing parents are left as they are, because a parent
 *  can be the workspace root or a directory the person chose. */
export function ensurePrivateDir(dir: string, platform: NodeJS.Platform = process.platform): void {
  mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
  tightenMode(dir, PRIVATE_DIR_MODE, platform);
}

/** Create the directory that will hold a file whose path the caller chose.
 *  Missing directories are made 0700. One that exists keeps its mode: browxai
 *  may not have created it, and it can be the workspace root. */
export function ensurePrivateParent(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
}

/** Write `data` to `path` as an owner-only file. An existing file looser than
 *  0600 is tightened before the write, so the new contents are never readable
 *  by others even for a moment. One whose mode cannot be changed is written with
 *  the mode it has, after a warning, and the result is then false. */
export function writePrivateFile(
  path: string,
  data: string | Uint8Array,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const hasNoFollow = (constants.O_NOFOLLOW ?? 0) > 0;
  if (platform === "win32") {
    assertNotSymlinkOrNonRegular(path);
    writeFileSync(path, data, { mode: PRIVATE_FILE_MODE });
    return true;
  }
  if (!hasNoFollow) {
    assertNotSymlinkOrNonRegular(path);
  }
  const fd = openSync(
    path,
    constants.O_WRONLY |
      constants.O_CREAT |
      (constants.O_NONBLOCK ?? 0) |
      (hasNoFollow ? constants.O_NOFOLLOW : 0),
    PRIVATE_FILE_MODE,
  );
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new Error(`refusing to write "${path}": it is not a regular file`);
    }
    const current = st.mode & 0o777;
    let tightened = true;
    if ((current & ~PRIVATE_FILE_MODE) !== 0) {
      try {
        fchmodSync(fd, PRIVATE_FILE_MODE);
      } catch (err) {
        tightened = false;
        warnChmodFailure(path, PRIVATE_FILE_MODE, current, err);
      }
    }
    ftruncateSync(fd, 0);
    writeFileSync(fd, data);
    return tightened;
  } finally {
    closeSync(fd);
  }
}
