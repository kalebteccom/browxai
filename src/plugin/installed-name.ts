// The name `browxai plugin install` records for a registry, git or tarball
// spec. The spec rarely is the name: the package manager writes the package it
// added under `dependencies` in the install dir's package.json, so that file is
// read before and after the add. An `npm:` alias is written under the alias.

import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { isValidNpmPackageName } from "../util/npm-package-name.js";
import { isSameOrWithinPath } from "../util/win32-fs.js";
import type { LockFile } from "./lock-store.js";
import type { PluginPaths } from "./resolver.js";

export type Dependencies = Readonly<Record<string, unknown>>;

const isSafePackageName = (name: string): boolean =>
  isValidNpmPackageName(name) && !name.startsWith("-");

/** A bare path (`./x`, `../x`, an absolute path) as the spec to install. A
 *  directory, or a path that does not exist, becomes a `file:` spec. An existing
 *  file (a tarball) is made absolute. Any other spec is returned as it is. */
export function localPathSpec(spec: string, cwd?: string): string {
  if (!/^\.\.?(?:$|[\\/])/.test(spec) && !isAbsolute(spec)) return spec;
  const path = cwd === undefined ? resolve(spec) : resolve(cwd, spec);
  return existsSync(path) && statSync(path).isFile() ? path : `file:${path}`;
}

/** `dependencies` of the install dir's package.json, empty when there is none. */
export function installDirDependencies(paths: PluginPaths): Dependencies {
  const empty = Object.create(null) as Record<string, unknown>;
  try {
    const parsed = JSON.parse(
      readFileSync(join(paths.installDir, "package.json"), "utf8"),
    ) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return empty;
    const deps = (parsed as { dependencies?: unknown }).dependencies;
    if (!deps || typeof deps !== "object" || Array.isArray(deps)) return empty;
    const out = Object.create(null) as Record<string, unknown>;
    for (const [k, v] of Object.entries(deps)) {
      if (k === "__proto__") continue;
      out[k] = v;
    }
    return out;
  } catch {
    return empty;
  }
}

function isInstalled(paths: PluginPaths, name: string): boolean {
  if (!isSafePackageName(name)) return false;
  const modulesRoot = resolve(paths.nodeModulesDir);
  const pkgRoot = resolve(modulesRoot, name);
  if (pkgRoot === modulesRoot || !isSameOrWithinPath(pkgRoot, modulesRoot)) return false;
  return existsSync(join(pkgRoot, "package.json"));
}

/**
 * The installed package `spec` added, or null when none can be told. A
 * dependency the add wrote or changed decides. A reinstall changes none, so the
 * dependency recorded as `spec` comes next, then the lock entry pinned from
 * `spec`, then `nameInSpec`. The result always has an installed package.json.
 */
export function installedPackageName(
  paths: PluginPaths,
  opts: {
    readonly spec: string;
    readonly nameInSpec: string;
    readonly before: Dependencies;
    readonly lock: LockFile;
  },
): string | null {
  const { spec, nameInSpec, before, lock } = opts;
  const after = installDirDependencies(paths);
  const changed = Object.keys(after).filter(
    (k) => isSafePackageName(k) && (!Object.hasOwn(before, k) || after[k] !== before[k]),
  );
  let found: string | undefined;
  if (changed.length > 0) {
    found =
      changed.length === 1
        ? changed[0]
        : changed.find((k) => k === nameInSpec || after[k] === spec);
  } else {
    found =
      Object.keys(after).find((k) => isSafePackageName(k) && after[k] === spec) ??
      Object.keys(after).find(
        (k) =>
          isSafePackageName(k) &&
          Object.hasOwn(lock.entries, k) &&
          lock.entries[k]?.source === spec,
      ) ??
      nameInSpec;
  }
  return found !== undefined && isInstalled(paths, found) ? found : null;
}
