// Writes a plugin's pin into the lock after `browxai plugin install`, `upgrade` or
// `sync` ran the package manager. The manager does not notice a file edited inside an
// installed package, so a new hash at an unchanged version is an edit nobody
// installed. It is kept out of the lock until the operator passes ACCEPT_CHANGED_FLAG.

import { readdirSync, readFileSync, realpathSync } from "node:fs";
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

/** The copies of each package on disk before the package manager ran: the content
 *  hash by real path, `""` for a copy that cannot be hashed. pnpm keeps copies that
 *  nothing links to in `.pnpm`, and can link one again without fetching it. Null when
 *  the copies could not be listed. */
export type InstalledBefore = ReadonlyMap<string, ReadonlyMap<string, string> | null>;

const isAbsent = (e: unknown): boolean =>
  ["ENOENT", "ENOTDIR"].includes((e as NodeJS.ErrnoException).code ?? "");

/** The directories that can hold a copy: `node_modules` and each one in `.pnpm`. */
function copyDirs(paths: PluginPaths): string[] | null {
  const store = join(paths.nodeModulesDir, ".pnpm");
  try {
    const inStore = readdirSync(store).map((d) => join(store, d, "node_modules"));
    return [paths.nodeModulesDir, ...inStore];
  } catch (e) {
    return isAbsent(e) ? [paths.nodeModulesDir] : null;
  }
}

function copiesOf(dirs: readonly string[], name: string): Map<string, string> | null {
  const copies = new Map<string, string>();
  for (const dir of dirs) {
    try {
      const real = realpathSync(join(dir, name));
      if (!copies.has(real)) copies.set(real, sha256OfPackage(real));
    } catch (e) {
      if (!isAbsent(e)) return null;
    }
  }
  return copies;
}

export function installedBefore(paths: PluginPaths, names: readonly string[]): InstalledBefore {
  const dirs = copyDirs(paths);
  return new Map(
    names
      .filter((name) => isValidNpmPackageName(name) && !name.startsWith("-"))
      .map((name) => [name, dirs && copiesOf(dirs, name)]),
  );
}

/** True when this run of the package manager wrote the files: the copy that is
 *  installed now was not on disk, or its contents changed. The manager leaves a copy
 *  it takes for installed alone, and its lockfile then says nothing about the files.
 *  False for a copy outside the places `installedBefore` looked in. */
function writtenByManager(paths: PluginPaths, before: InstalledBefore, entry: LockEntry): boolean {
  const copies = before.get(entry.name);
  if (!copies) return false;
  try {
    const root = realpathSync(paths.nodeModulesDir);
    const real = realpathSync(join(root, entry.name));
    if (real !== join(root, entry.name) && !isSameOrWithinPath(real, join(root, ".pnpm"))) {
      return false;
    }
    const old = copies.get(real);
    return old === undefined || (old !== "" && old !== entry.contentSha256);
  } catch {
    return false;
  }
}

/** Pin entry for `plugins-lock.json`: the installed version and content hash, with no
 *  integrity. */
function pinEntry(paths: PluginPaths, name: string, source: string): LockEntry | null {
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
    return { name, version, source, contentSha256, pinVersion: PIN_VERSION };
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
    readonly before: InstalledBefore;
  },
): RepinResult {
  const entry = pinEntry(paths, name, opts.source);
  if (!entry) return { entry: null, held: false };
  const prev = Object.hasOwn(lock.entries, name) ? lock.entries[name] : undefined;
  const renewed = prev && checkPin(prev, join(paths.nodeModulesDir, name)).renewed;
  if (prev && (renewed !== undefined || prev.contentSha256 === entry.contentSha256)) {
    // The same contents, and so the same version. The package manager's lockfile still
    // names the registry tarball after an edit the operator accepted, so the integrity,
    // or its absence, comes from the entry and never from that lockfile.
    const next: LockEntry = prev.integrity ? { ...entry, integrity: prev.integrity } : entry;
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
      lock.entries[name] = entry;
      return { entry, held: false };
    }
  }
  const next = withRegistryIntegrity(paths, entry, opts);
  lock.entries[name] = next;
  return { entry: next, held: false };
}

/** `entry` with the integrity the package manager recorded, when the manager wrote
 *  these files in this run. Otherwise says on stderr how to get it. */
function withRegistryIntegrity(
  paths: PluginPaths,
  entry: LockEntry,
  opts: { readonly activePm?: PackageManager; readonly before: InstalledBefore },
): LockEntry {
  const { name, version } = entry;
  const integrity = readRegistryIntegrity(paths.installDir, name, version, opts.activePm);
  if (!integrity) return entry;
  if (writtenByManager(paths, opts.before, entry)) return { ...entry, integrity };
  process.stderr.write(
    `browxai plugin: ${name} was already installed, so it is pinned without its registry integrity. ` +
      `To record it, run \`browxai plugin remove ${name}\` and install it again.\n`,
  );
  return entry;
}
