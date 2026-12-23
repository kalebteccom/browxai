// Names of the sibling directories `profile_restore` stages in, beside the
// profile it replaces: `.<profile>.restore-<tag>` (the decrypted copy being
// built) and `.<profile>.old-<tag>` (the previous profile, until it is
// removed). Both hold a browser profile, so the workspace protects them like
// `profile/` itself, and a restore sweeps any a crashed restore left behind.
// Protection goes by the prefix. The sweep deletes, so it also needs the exact
// tag `stagingTag` writes: a directory a person named `.profile.old-backup` is
// theirs.

import { basename, sep } from "node:path";

const KINDS = ["restore", "old"] as const;

const TAG = /^([1-9]\d{0,9})-([0-9a-z]{8})$/;
/** 2025-01-01. No staging directory is older. */
const FIRST_TAG_MS = 1_735_689_600_000;
const DAY_MS = 86_400_000;

/** A tag for a staging directory: `<pid>-<epoch ms in base 36>`. */
export function stagingTag(): string {
  return `${process.pid}-${Date.now().toString(36)}`;
}

/** The writer's pid and the time (epoch ms) in a tag `stagingTag` wrote, or
 *  null when `tag` is not one. The second part must decode to a time this code
 *  could have written, so almost no eight-letter word passes. */
export function parseStagingTag(tag: string): { pid: number; at: number } | null {
  const m = TAG.exec(tag);
  if (!m) return null;
  const at = parseInt(m[2]!, 36);
  return at >= FIRST_TAG_MS && at <= Date.now() + DAY_MS ? { pid: Number(m[1]), at } : null;
}

/** The staging directory name for `profileBase` (a profile directory's own
 *  name) of `kind`, tagged `tag`. */
export function restoreStagingName(
  profileBase: string,
  kind: (typeof KINDS)[number],
  tag: string,
): string {
  return `.${profileBase}.${kind}-${tag}`;
}

/** True when `name` has the prefix of a staging directory for `profileBase`.
 *  For protecting paths; deleting needs `isRestoreLeftover`. */
export function isRestoreStagingName(name: string, profileBase: string): boolean {
  return KINDS.some((k) => name.startsWith(`.${profileBase}.${k}-`));
}

/** True when `name` is exactly a name `restoreStagingName` built for
 *  `profileBase` with a `stagingTag` tag. */
export function isRestoreLeftover(name: string, profileBase: string): boolean {
  return KINDS.some((k) => {
    const prefix = restoreStagingName(profileBase, k, "");
    return name.startsWith(prefix) && parseStagingTag(name.slice(prefix.length)) !== null;
  });
}

/** True when `target` is, or sits in, a staging directory of the workspace
 *  default profile (`<root>/profile`). Named profiles stage inside `profiles/`,
 *  which is protected as a whole. Both paths are real and lower-cased. */
export function isInRootRestoreStaging(rootReal: string, target: string): boolean {
  const prefix = rootReal.endsWith(sep) ? rootReal : rootReal + sep;
  if (!target.startsWith(prefix)) return false;
  const first = target.slice(prefix.length).split(sep)[0] ?? "";
  return isRestoreStagingName(basename(first), "profile");
}
