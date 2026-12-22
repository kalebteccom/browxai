// The HAR recordings this process has not finished with, across every session.
// With `content: "attach"` Playwright writes sidecar bodies beside the HAR while
// it records, and names them in the HAR only when the recording stops. Until
// then no file says which sidecars a running recording needs, so the discard
// step in `har-scrub.ts` asks here.

import { realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";

/** Recordings per path. Two sessions may record to one path. */
const active = new Map<string, number>();

/** `path` with its directory resolved, so two spellings of it match. */
function keyOf(path: string): string {
  try {
    return join(realpathSync.native(dirname(path)), basename(path));
  } catch {
    return path;
  }
}

/** Count a recording to `path` until `untrackHarRecording`. */
export function trackHarRecording(path: string): void {
  const key = keyOf(path);
  active.set(key, (active.get(key) ?? 0) + 1);
}

/** The recording to `path` is written and scrubbed, or never started. */
export function untrackHarRecording(path: string): void {
  const key = keyOf(path);
  const left = (active.get(key) ?? 0) - 1;
  if (left > 0) active.set(key, left);
  else active.delete(key);
}

/** The paths of every recording that is not written and scrubbed yet. */
export function unfinishedHarRecordings(): string[] {
  return [...active.keys()];
}

/** True when a recording other than the one to `path` is unfinished in the
 *  directory of `path`. */
export function otherHarRecordingBeside(path: string): boolean {
  const own = keyOf(path);
  if ((active.get(own) ?? 0) > 1) return true;
  return [...active.keys()].some((key) => key !== own && dirname(key) === dirname(own));
}
