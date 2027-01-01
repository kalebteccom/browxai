// Compares an installed plugin with the content hash plugins-lock.json pins for it.
// The runtime asks before it imports an entry module, and the CLI asks before it
// replaces a pin.
//
// A pin records the algorithm that wrote it. One from the first algorithm is checked
// with that algorithm, and replaced with a current pin when it matches. Only the hash
// and its version change: the source and the registry integrity the trust tier rests
// on stay as recorded.
//
// A `file:` install is expected to change: `npm install file:` links the working
// directory, so every rebuild of a plugin under development moves the hash. Its
// mismatch is reported and does not block. For any other source the published
// contents of one version never change, so a mismatch means an edit on disk.

import { log } from "../util/logging.js";
import { legacySha256OfPackage } from "./legacy-pin.js";
import {
  inspectLock,
  PIN_VERSION,
  sha256OfPackage,
  writeLock,
  type LockEntry,
  type LockState,
} from "./lock-store.js";
import type { PluginPaths } from "./resolver.js";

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

export interface PinCheck {
  /** Set when the package is not what was pinned. */
  readonly mismatch?: PinMismatch;
  /** The current hash, set when the package matches a pin of the first algorithm. */
  readonly renewed?: string;
}

/** Check the package at `pkgRoot` against `entry`. An entry with no usable hash, an
 *  entry with an unknown `pinVersion` and an unreadable package count as a mismatch. So
 *  does a package the current algorithm refuses to hash, whatever wrote the pin. */
export function checkPin(entry: LockEntry, pkgRoot: string): PinCheck {
  const pinned = typeof entry.contentSha256 === "string" ? entry.contentSha256 : "";
  const onDisk = sha256OfPackage(pkgRoot);
  const version = entry.pinVersion;
  if (SHA256_HEX_RE.test(pinned) && SHA256_HEX_RE.test(onDisk)) {
    // An entry with no version can hold either hash. The two never collide, since the
    // current algorithm starts with its own prefix.
    if ((version === undefined || version === PIN_VERSION) && pinned === onDisk) return {};
    if (version === undefined && pinned === legacySha256OfPackage(pkgRoot)) {
      return { renewed: onDisk };
    }
  }
  return {
    mismatch: {
      pinned: pinned || "(no hash)",
      onDisk: onDisk || "(unreadable)",
      blocks: !isFileInstall(entry),
    },
  };
}

/** A pin of the first algorithm that matched, and the hash to replace it with. */
export interface PinRenewal {
  readonly name: string;
  readonly from: string;
  readonly to: string;
}

/** Write `renewals` into plugins-lock.json. The file is read again first, and an entry
 *  that changed since it was checked is left alone. A lock that cannot be written keeps
 *  its old pins, which still verify, so a failure is logged and the plugins load. */
export function renewPins(paths: PluginPaths, renewals: readonly PinRenewal[]): void {
  if (renewals.length === 0) return;
  try {
    const { lock, problem } = inspectLock(paths);
    if (problem) throw new Error(problem);
    const done: string[] = [];
    for (const { name, from, to } of renewals) {
      const entry = Object.hasOwn(lock.entries, name) ? lock.entries[name] : undefined;
      if (entry?.contentSha256 !== from || entry.pinVersion !== undefined) continue;
      lock.entries[name] = { ...entry, contentSha256: to, pinVersion: PIN_VERSION };
      done.push(name);
    }
    if (done.length === 0) return;
    writeLock(paths, lock);
    log.info(
      `plugin runtime: ${done.join(", ")} matched the older pin format and now has a current pin in plugins-lock.json`,
    );
  } catch (e) {
    log.warn(
      `plugin runtime: plugins-lock.json keeps its older pin format, because it could not be updated: ${e instanceof Error ? e.message : String(e)}. ` +
        `Run \`browxai plugin sync\` to update it.`,
    );
  }
}

/** What the runtime does with `name` from `pkgRoot`. `refusal` says why it must not
 *  load. An unusable lock file blocks every plugin, since it cannot say what was pinned.
 *  A changed `file:` install is logged and allowed. `renewal` is set when the pin should
 *  be replaced with a current one. */
export function inspectPin(
  state: LockState,
  name: string,
  pkgRoot: string,
): { readonly refusal?: string; readonly renewal?: PinRenewal } {
  if (state.problem) {
    return {
      refusal:
        `plugins-lock.json is unusable: ${state.problem}. The plugin could not be checked against its pin, so it was not loaded. ` +
        `Restore the file, or audit the installed plugins and run \`browxai plugin sync --accept-changed\` to write a new one.`,
    };
  }
  const entry = Object.hasOwn(state.lock.entries, name) ? state.lock.entries[name] : undefined;
  if (!entry) return {};
  const { mismatch: drift, renewed } = checkPin(entry, pkgRoot);
  if (!drift) {
    return renewed === undefined
      ? {}
      : { renewal: { name, from: entry.contentSha256, to: renewed } };
  }
  const what =
    `installed contents do not match the pin in plugins-lock.json ` +
    `(pinned ${drift.pinned}, on disk ${drift.onDisk})`;
  if (drift.blocks) {
    return {
      refusal:
        `${what}, so the plugin was not loaded. Audit ${pkgRoot}, then run ` +
        `\`browxai plugin sync --accept-changed\` to pin the new contents, or remove the plugin and install it again.`,
    };
  }
  log.warn(
    `plugin runtime: ${name} ${what}. It is a file: install, so it still loads. ` +
      `Run \`browxai plugin sync\` to pin the current contents.`,
  );
  return {};
}
