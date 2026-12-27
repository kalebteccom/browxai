// The name `browxai plugin install` records for a registry, git or tarball
// spec. The spec rarely is the name: the package manager writes the package it
// added under `dependencies` in the install dir's package.json, so that file is
// read before and after the add. An `npm:` alias is written under the alias.

import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import type { LockFile } from "./lock-store.js";
import type { PluginPaths } from "./resolver.js";

const PACKAGE_NAME = /^(?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*$/i;

export type Dependencies = Readonly<Record<string, unknown>>;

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
  try {
    const parsed = JSON.parse(readFileSync(join(paths.installDir, "package.json"), "utf8")) as {
      dependencies?: Dependencies;
    } | null;
    return parsed?.dependencies ?? {};
  } catch {
    return {};
  }
}

function isInstalled(paths: PluginPaths, name: string): boolean {
  return PACKAGE_NAME.test(name) && existsSync(join(paths.nodeModulesDir, name, "package.json"));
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
  const changed = Object.keys(after).filter((k) => after[k] !== before[k]);
  let found: string | undefined;
  if (changed.length > 0) {
    found =
      changed.length === 1
        ? changed[0]
        : changed.find((k) => k === nameInSpec || after[k] === spec);
  } else {
    found =
      Object.keys(after).find((k) => after[k] === spec) ??
      Object.keys(after).find((k) => lock.entries[k]?.source === spec) ??
      nameInSpec;
  }
  return found !== undefined && isInstalled(paths, found) ? found : null;
}
