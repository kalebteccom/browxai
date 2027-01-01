// Writes a plugin's pin into the lock after `browxai plugin install`, `upgrade` or
// `sync` ran the package manager. The manager does not notice a file edited inside an
// installed package, so a new hash at an unchanged version is an edit nobody
// installed. It is kept out of the lock until the operator passes ACCEPT_CHANGED_FLAG.

import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { isValidNpmPackageName } from "../util/npm-package-name.js";
import { isSameOrWithinPath } from "../util/win32-fs.js";
import { checkPin, isFileInstall } from "./content-pin.js";
import { type LockEntry, type LockFile, PIN_VERSION, sha256OfPackage } from "./lock-store.js";
import type { PackageManager } from "./package-manager.js";
import { packagePathProblem } from "./package-paths.js";
import { readRegistryIntegrity } from "./registry-integrity.js";
import type { PluginPaths } from "./resolver.js";

export const ACCEPT_CHANGED_FLAG = "--accept-changed";

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Pin entry for `plugins-lock.json`: the installed version and content hash. */
function pinEntry(
  paths: PluginPaths,
  name: string,
  source: string,
  opts: { readonly activePm?: PackageManager; readonly omitIntegrity?: boolean } = {},
): LockEntry | null {
  if (!isValidNpmPackageName(name) || name.startsWith("-")) return null;
  const resolvedModulesDir = resolve(paths.nodeModulesDir);
  const pkgRoot = resolve(resolvedModulesDir, name);
  if (pkgRoot === resolvedModulesDir || !isSameOrWithinPath(pkgRoot, resolvedModulesDir)) {
    return null;
  }
  if (packagePathProblem(pkgRoot, "package.json") !== null) return null;
  const pkgJsonPath = join(pkgRoot, "package.json");
  try {
    const parsed = JSON.parse(readFileSync(pkgJsonPath, "utf8")) as unknown;
    if (!isRecord(parsed)) return null;
    if (parsed.name !== name) return null;
    const version =
      typeof parsed.version === "string" && parsed.version.length > 0 ? parsed.version : "0.0.0";
    const contentSha256 = sha256OfPackage(pkgRoot);
    if (!contentSha256) return null;
    const integrity = opts.omitIntegrity
      ? undefined
      : readRegistryIntegrity(paths.installDir, name, version, opts.activePm);
    return {
      name,
      version,
      source,
      contentSha256,
      pinVersion: PIN_VERSION,
      ...(integrity ? { integrity } : {}),
    };
  } catch {
    return null;
  }
}

export interface RepinResult {
  /** The entry on disk now, or null when the package is not installed. */
  readonly entry: LockEntry | null;
  /** True when the old pin was kept because the contents changed at one version. */
  readonly held: boolean;
}

/** Re-pin `name` in `lock` (in memory) and say on stderr when its hash moved. */
export function repin(
  paths: PluginPaths,
  lock: LockFile,
  name: string,
  opts: {
    readonly source: string;
    readonly acceptChanged: boolean;
    readonly activePm?: PackageManager;
    readonly omitIntegrity?: boolean;
  },
): RepinResult {
  const entry = pinEntry(paths, name, opts.source, {
    activePm: opts.activePm,
    omitIntegrity: opts.omitIntegrity,
  });
  if (!entry) return { entry: null, held: false };
  const prev = Object.hasOwn(lock.entries, name) ? lock.entries[name] : undefined;
  const renewed = prev && checkPin(prev, join(paths.nodeModulesDir, name)).renewed;
  if (prev && (renewed !== undefined || prev.contentSha256 === entry.contentSha256)) {
    // The same contents, and so the same version. The package manager's lockfile still
    // names the registry tarball after an edit the operator accepted, so the integrity,
    // or its absence, comes from the entry and never from that lockfile.
    const { integrity: _fromManager, ...rest } = entry;
    const next: LockEntry = prev.integrity ? { ...rest, integrity: prev.integrity } : rest;
    lock.entries[name] = next;
    if (renewed !== undefined) {
      process.stderr.write(
        `browxai plugin: ${name} matches its older pin, which was rewritten in the current format\n`,
      );
    }
    return { entry: next, held: false };
  }
  if (prev) {
    const hashes =
      `  pinned:  ${prev.version} ${prev.contentSha256}\n` +
      `  on disk: ${entry.version} ${entry.contentSha256}\n`;
    const expected = prev.version !== entry.version || isFileInstall(prev) || isFileInstall(entry);
    if (!expected && !opts.acceptChanged) {
      process.stderr.write(
        `browxai plugin: ${name} changed on disk at the same version. The old pin was kept, and the server refuses to load the plugin.\n${hashes}` +
          `  Audit ${join(paths.nodeModulesDir, name)}. To pin the new contents, run \`browxai plugin sync ${ACCEPT_CHANGED_FLAG}\`. ` +
          `To drop them, run \`browxai plugin remove ${name}\` and install it again.\n`,
      );
      return { entry, held: true };
    }
    process.stderr.write(`browxai plugin: ${name} has a new pin\n${hashes}`);
    if (!expected && opts.acceptChanged) {
      // Locally-modified code accepted at an unchanged version cannot retain
      // registry-verified first-party integrity.
      const { integrity: _dropped, ...unverified } = entry;
      lock.entries[name] = unverified;
      return { entry: unverified, held: false };
    }
  }
  lock.entries[name] = entry;
  return { entry, held: false };
}
