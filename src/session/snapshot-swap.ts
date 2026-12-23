// How a finished profile snapshot takes the place of the one before it, and the
// directory names used on the way. `profile_snapshot` and `browxai at-rest seal`
// both build the new copy beside the old one, so a copy that fails costs
// nothing. `seal-leftovers.ts` clears what a crash here leaves.

import { existsSync, lstatSync, mkdirSync, rmdirSync, type rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { PRIVATE_DIR_MODE } from "../util/private-write.js";
import { renameSyncWithRetry, rmSyncWithRetry } from "../util/win32-fs.js";

/** Prefixes of the directories `snapshotProfile` and `sealSnapshot` stage in,
 *  inside `profile-snapshots/`. `seal-leftovers.ts` clears any a crash left. */
export const SEAL_STAGE_PREFIX = ".seal-";
export const SEAL_OLD_PREFIX = ".sealold-";
/** The directory, inside `profile-snapshots/`, that the snapshot being replaced
 *  is moved into until its new copy is in place. The snapshot keeps its own name
 *  in there, so a later run can put it back, and a name as long as the
 *  filesystem allows still fits. */
export function sealOldName(tag: string): string {
  return `${SEAL_OLD_PREFIX}${tag}`;
}

export interface SnapshotSwapOps {
  readonly platform?: NodeJS.Platform;
  readonly rename?: (from: string, to: string) => void;
  readonly rm?: typeof rmSync;
  readonly sleepSync?: (ms: number) => void;
}

/** Put the finished copy `stage` in the place of the snapshot directory `dir`.
 *  A snapshot already there is moved aside first and removed last. When a step
 *  fails it is put back and `stage` is removed. */
export function swapSnapshotIn(
  stage: string,
  dir: string,
  tag: string,
  ops: SnapshotSwapOps = {},
): void {
  const { platform, sleepSync } = ops;
  const rename = (from: string, to: string): void =>
    renameSyncWithRetry(from, to, { platform, rename: ops.rename, sleepSync });
  const rm = (target: string): void => rmSyncWithRetry(target, { platform, rm: ops.rm });
  const aside = join(dirname(dir), sealOldName(tag));
  const old = join(aside, basename(dir));
  const replaces = existsSync(dir) || isLink(dir);
  try {
    if (replaces) {
      // Under `<workspace.root>/profile-snapshots/`, workspace-rooted.
      mkdirSync(aside, { mode: PRIVATE_DIR_MODE });
      rename(dir, old);
    }
  } catch (e) {
    removeEmptyDir(aside);
    rm(stage);
    throw e;
  }
  try {
    rename(stage, dir);
  } catch (e) {
    if (replaces) {
      rename(old, dir);
      removeEmptyDir(aside);
    }
    rm(stage);
    throw e;
  }
  if (replaces) rm(aside);
}

/** Remove `dir` if it is there and empty. One that stays is cleared by the
 *  next run. */
function removeEmptyDir(dir: string): void {
  try {
    rmdirSync(dir);
  } catch {
    /* absent, or not empty */
  }
}

/** True when `p` is a symbolic link, dangling or not. */
export function isLink(p: string): boolean {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}
