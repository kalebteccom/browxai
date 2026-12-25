// `browxai at-rest seal`: encrypt the workspace's existing plaintext
// `auth_save` slots and profile snapshots with the current at-rest key.
//
// With a current key configured the readers refuse plaintext, so this is the
// migration step after an operator first sets BROWX_AT_REST_KEY_FILE. It trusts
// the plaintext slots present when it runs, so run it right after setting the
// key. A plaintext snapshot must still carry a manifest this workspace signed
// over an unchanged tree, or it is refused and left alone. Each file is
// replaced atomically (written to a temp sibling, owner-only, then renamed).
// Running it again changes nothing. It reports counts and file names, never
// contents. A directory an interrupted run left is cleared first and reported
// (seal-leftovers.ts). Files encrypted with an old key are counted and left as they are.

import { lstatSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  AT_REST_KEY_FILE_ENV,
  AtRestError,
  encryptAtRest,
  envelopeKeyId,
  loadAtRestKeyring,
  type AtRestKey,
  type AtRestKeyring,
} from "../util/at-rest.js";
import { PRIVATE_FILE_MODE } from "../util/private-write.js";
import { stagingTag } from "../util/restore-staging.js";
import { isSafeName } from "../util/workspace.js";
import { sealSnapshot } from "./profile-snapshot.js";
import { parseSealLeftover, recoverSealLeftovers } from "./seal-leftovers.js";
import { isLink } from "./snapshot-swap.js";
import { authSlotPurpose } from "./storage.js";

export interface SealCounts {
  sealed: number;
  already: number;
  otherKey: number;
  failed: number;
}

export interface SealReport {
  slots: SealCounts;
  snapshots: SealCounts;
  /** One line per directory an interrupted run left that this run cleared. */
  recovered: string[];
  /** One line per failure, naming the slot or snapshot and the reason. */
  failures: string[];
}

const zero = (): SealCounts => ({ sealed: 0, already: 0, otherKey: 0, failed: 0 });

function sealSlot(dir: string, name: string, key: AtRestKey): "sealed" | "already" | "other-key" {
  // `dir` is `<workspace.root>/.auth-states`, workspace-rooted by construction.
  const path = join(dir, `${name}.json`);
  // The rename below would replace the link and leave the plaintext it points at.
  if (isLink(path))
    throw new Error("it is a symbolic link, so it was left as it is. Replace it with the file");
  const raw = readFileSync(path);
  const id = envelopeKeyId(raw);
  if (id) return id === key.id ? "already" : "other-key";
  try {
    JSON.parse(raw.toString("utf8"));
  } catch {
    throw new Error(`slot "${name}" is not JSON, so it was left as it is`);
  }
  // Without the slot's name, which may already be as long as a file name can be.
  const tmp = join(dir, `.seal-${stagingTag()}`);
  try {
    // workspace.root-rooted temp sibling, created owner-only and exclusively.
    writeFileSync(tmp, encryptAtRest(key, raw, authSlotPurpose(name)), {
      mode: PRIVATE_FILE_MODE,
      flag: "wx",
    });
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
  return "sealed";
}

function tally(counts: SealCounts, outcome: "sealed" | "already" | "other-key"): void {
  if (outcome === "sealed") counts.sealed += 1;
  else if (outcome === "already") counts.already += 1;
  else counts.otherKey += 1;
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function listNames(dir: string, keep: (name: string) => boolean): string[] {
  try {
    return readdirSync(dir).filter(keep).sort();
  } catch {
    return [];
  }
}

/** Seal every plaintext slot and snapshot under `workspaceRoot` with the
 *  current key. Throws `AtRestError` when no current key is configured. */
export function sealWorkspace(
  workspaceRoot: string,
  keyring: AtRestKeyring | null = loadAtRestKeyring(),
): SealReport {
  const key = keyring?.current;
  if (!key)
    throw new AtRestError(
      "key-missing",
      `no current at-rest key is configured. Set ${AT_REST_KEY_FILE_ENV} to the key file first`,
    );
  const report: SealReport = { slots: zero(), snapshots: zero(), recovered: [], failures: [] };
  const slotDir = join(workspaceRoot, ".auth-states");
  const slots = listNames(slotDir, (n) => n.endsWith(".json") && isSafeName(n.slice(0, -5)));
  for (const entry of slots) {
    const name = entry.slice(0, -".json".length);
    try {
      tally(report.slots, sealSlot(slotDir, name, key));
    } catch (e) {
      report.slots.failed += 1;
      report.failures.push(`slot "${name}": ${message(e)}`);
    }
  }
  const leftovers = recoverSealLeftovers(workspaceRoot, keyring);
  report.recovered.push(...leftovers.recovered);
  report.failures.push(...leftovers.failures);
  report.snapshots.failed += leftovers.failures.length;
  const snapDir = join(workspaceRoot, "profile-snapshots");
  const isSnapshot = (n: string): boolean =>
    isSafeName(n) &&
    parseSealLeftover(n) === null &&
    (isLink(join(snapDir, n)) || lstatSync(join(snapDir, n)).isDirectory());
  for (const name of listNames(snapDir, isSnapshot)) {
    try {
      // The files behind a link would stay in clear, so it cannot go unsaid.
      if (isLink(join(snapDir, name)))
        throw new Error(
          "it is a symbolic link, so it was left as it is. Replace it with the directory",
        );
      tally(report.snapshots, sealSnapshot(workspaceRoot, name, key));
    } catch (e) {
      report.snapshots.failed += 1;
      report.failures.push(`snapshot "${name}": ${message(e)}`);
    }
  }
  return report;
}
