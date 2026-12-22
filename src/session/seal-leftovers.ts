// What an interrupted `browxai at-rest seal` or `profile_snapshot` leaves in
// `profile-snapshots/`, and how the next run clears it.
//
// Both build the new copy (`.seal-<tag>`), move the snapshot it replaces aside
// (`.sealold-<tag>/<snapshot>`), move the copy into place, then remove the
// earlier one. A crash between the two renames leaves no snapshot
// under its own name; a crash after them leaves an earlier copy,
// plaintext when it was a seal, beside the new snapshot. The moved directory keeps its name, which says which
// snapshot it was, so the next run puts it back or removes it. Every action is reported,
// and a leftover that cannot be handled is a failure.

import { lstatSync, readdirSync, rmdirSync } from "node:fs";
import { uptime } from "node:os";
import { join } from "node:path";
import { loadAtRestKeyring, type AtRestKeyring } from "../util/at-rest.js";
import { log } from "../util/logging.js";
import { parseStagingTag } from "../util/restore-staging.js";
import { renameSyncWithRetry, rmSyncWithRetry } from "../util/win32-fs.js";
import { isSafeName } from "../util/workspace.js";
import { assertSnapshotUsable } from "./profile-snapshot.js";
import { SEAL_OLD_PREFIX, SEAL_STAGE_PREFIX } from "./snapshot-swap.js";

interface SealLeftover {
  readonly kind: "stage" | "old";
  readonly pid: number;
  /** When it was written, epoch ms. */
  readonly at: number;
}

/** What `name` is when a seal wrote it, else null. */
export function parseSealLeftover(name: string): SealLeftover | null {
  if (name.startsWith(SEAL_STAGE_PREFIX)) {
    const tag = parseStagingTag(name.slice(SEAL_STAGE_PREFIX.length));
    return tag && { kind: "stage", ...tag };
  }
  if (!name.startsWith(SEAL_OLD_PREFIX)) return null;
  const tag = parseStagingTag(name.slice(SEAL_OLD_PREFIX.length));
  return tag && { kind: "old", ...tag };
}

/** The snapshot a moved-aside directory holds: its one entry, a directory.
 *  Null when it is empty. Throws when it holds anything else. */
function snapshotAside(path: string): string | null {
  const entries = readdirSync(path, { withFileTypes: true });
  if (entries.length === 0) return null;
  const only = entries[0]!;
  if (entries.length > 1 || !only.isDirectory() || !isSafeName(only.name))
    throw new Error(
      "it may hold a plaintext snapshot, and its contents do not say which. Check it, then delete it",
    );
  return only.name;
}

/** No seal of one snapshot takes this long, so an older leftover's pid belongs
 *  to some other process by now. */
const MAX_SEAL_MS = 24 * 60 * 60 * 1000;
/** Slack on the boot time, which is derived from the clock and the uptime. */
const BOOT_SLACK_MS = 60_000;

/** True when the seal that wrote `left` may still run: its pid is alive, and it
 *  was written since the last boot and within `MAX_SEAL_MS`. A pid is reused, so
 *  a live one alone would hold a leftover for as long as its new owner runs.
 *  `bootMs` is a parameter for tests. */
export function sealMayStillRun(
  left: { readonly pid: number; readonly at: number },
  now = Date.now(),
  bootMs = now - uptime() * 1000,
): boolean {
  if (now - left.at > MAX_SEAL_MS || left.at < bootMs - BOOT_SLACK_MS) return false;
  return isOtherLiveProcess(left.pid);
}

/** True when another process with this pid is running. */
function isOtherLiveProcess(pid: number): boolean {
  if (pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

function exists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/** Clear one leftover and say what was done. Throws when it has to stay. */
function clearLeftover(
  workspaceRoot: string,
  keyring: AtRestKeyring | null,
  name: string,
  left: SealLeftover,
): string {
  // `<workspace.root>/profile-snapshots/<name>`, `name` from its own listing.
  const path = join(workspaceRoot, "profile-snapshots", name);
  if (sealMayStillRun(left))
    throw new Error(
      `process ${left.pid}, which wrote it, may still be running. Run this again when it has finished`,
    );
  if (left.kind === "stage") {
    rmSyncWithRetry(path);
    return `removed "${name}", an unfinished copy from an interrupted run`;
  }
  const snapshot = snapshotAside(path);
  if (snapshot === null) {
    rmdirSync(path);
    return `removed "${name}", an empty directory from an interrupted run`;
  }
  const dir = join(workspaceRoot, "profile-snapshots", snapshot);
  if (!exists(dir)) {
    renameSyncWithRetry(join(path, snapshot), dir);
    rmdirSync(path);
    return `put snapshot "${snapshot}" back, which an interrupted run had moved aside`;
  }
  try {
    assertSnapshotUsable(workspaceRoot, snapshot, keyring);
  } catch (e) {
    throw new Error(
      `it holds an earlier copy of snapshot "${snapshot}", kept because that snapshot cannot be used: ${e instanceof Error ? e.message : String(e)}`,
      { cause: e },
    );
  }
  rmSyncWithRetry(path);
  return `removed "${name}", the earlier copy of snapshot "${snapshot}" an interrupted run left`;
}

/** Clear what an interrupted run left under `workspaceRoot`. Run before the
 *  snapshots are listed, so one that is put back is sealed in the same run. A
 *  earlier copy goes only when `keyring` can open the snapshot in place. */
export function recoverSealLeftovers(
  workspaceRoot: string,
  keyring: AtRestKeyring | null,
): {
  recovered: string[];
  failures: string[];
} {
  const out = { recovered: [] as string[], failures: [] as string[] };
  let names: string[];
  try {
    names = readdirSync(join(workspaceRoot, "profile-snapshots"), { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();
  } catch {
    return out;
  }
  for (const name of names) {
    const left = parseSealLeftover(name);
    if (!left) continue;
    try {
      out.recovered.push(clearLeftover(workspaceRoot, keyring, name, left));
    } catch (e) {
      out.failures.push(`leftover "${name}": ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return out;
}

/** `recoverSealLeftovers` for the snapshot tools, before they look at a
 *  snapshot: one an interrupted run moved aside is put back first. What was
 *  done goes to the server log. Never throws: with an unusable key file nothing
 *  is cleared, and the tool reports the key itself. */
export function clearSnapshotLeftovers(workspaceRoot: string): void {
  let keyring: AtRestKeyring | null;
  try {
    keyring = loadAtRestKeyring();
  } catch {
    return;
  }
  const { recovered, failures } = recoverSealLeftovers(workspaceRoot, keyring);
  for (const line of recovered) log.info(`profile snapshots: ${line}`);
  for (const line of failures) log.warn(`profile snapshots: ${line}`);
}
