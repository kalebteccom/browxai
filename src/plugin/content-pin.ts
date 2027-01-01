// Compares an installed plugin with the content hash plugins-lock.json pins for it.
// The runtime asks before it imports an entry module, and the CLI asks before it
// replaces a pin.
//
// A `file:` install is expected to change: `npm install file:` links the working
// directory, so every rebuild of a plugin under development moves the hash. Its
// mismatch is reported and does not block. For any other source the published
// contents of one version never change, so a mismatch means an edit on disk.

import { log } from "../util/logging.js";
import { sha256OfPackage, type LockEntry, type LockState } from "./lock-store.js";

/** True when the lock records an install from a local directory. */
export function isFileInstall(entry: Pick<LockEntry, "source">): boolean {
  return typeof entry.source === "string" && entry.source.startsWith("file:");
}

export interface PinMismatch {
  readonly pinned: string;
  readonly onDisk: string;
  /** False for a `file:` install, which loads with a warning. */
  readonly blocks: boolean;
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

/** The mismatch between `entry` and the package at `pkgRoot`, or undefined when they
 *  match or nothing is pinned. An entry with no usable hash or an unreadable package
 *  counts as a mismatch. */
export function pinMismatch(
  entry: LockEntry | undefined,
  pkgRoot: string,
): PinMismatch | undefined {
  if (!entry) return undefined;
  const pinned = typeof entry.contentSha256 === "string" ? entry.contentSha256 : "";
  const onDisk = sha256OfPackage(pkgRoot);
  if (
    SHA256_HEX_RE.test(pinned) &&
    SHA256_HEX_RE.test(onDisk) &&
    onDisk.length > 0 &&
    pinned === onDisk
  ) {
    return undefined;
  }
  return {
    pinned: pinned || "(no hash)",
    onDisk: onDisk || "(unreadable)",
    blocks: !isFileInstall(entry),
  };
}

/** Why the runtime must not load `name` from `pkgRoot`, or undefined when it may. An
 *  unusable lock file blocks every plugin, since it cannot say what was pinned. A
 *  changed `file:` install is logged and allowed. */
export function pinRefusal(state: LockState, name: string, pkgRoot: string): string | undefined {
  if (state.problem) {
    return (
      `plugins-lock.json is unusable: ${state.problem}. The plugin could not be checked against its pin, so it was not loaded. ` +
      `Restore the file, or audit the installed plugins and run \`browxai plugin sync --accept-changed\` to write a new one.`
    );
  }
  const entry = Object.hasOwn(state.lock.entries, name) ? state.lock.entries[name] : undefined;
  const drift = pinMismatch(entry, pkgRoot);
  if (!drift) return undefined;
  const what =
    `installed contents do not match the pin in plugins-lock.json ` +
    `(pinned ${drift.pinned}, on disk ${drift.onDisk})`;
  if (drift.blocks) {
    return (
      `${what}, so the plugin was not loaded. Audit ${pkgRoot}, then run ` +
      `\`browxai plugin sync --accept-changed\` to pin the new contents, or remove the plugin and install it again.`
    );
  }
  log.warn(
    `plugin runtime: ${name} ${what}. It is a file: install, so it still loads. ` +
      `Run \`browxai plugin sync\` to pin the current contents.`,
  );
  return undefined;
}
