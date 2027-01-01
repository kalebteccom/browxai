// The integrity hash the package manager recorded when it fetched an installed
// plugin from the registry, read from the manager's own lockfile in
// `<workspace>/plugins/`. `browxai plugin` copies it into plugins-lock.json, and
// the first-party trust tier requires it (see `./trust.js`).
//
// Only a registry fetch of the package under its own name and version yields a
// value. An aliased install (`name@npm:other`), a git dependency, a `file:` path
// or a tarball URL yields undefined, because the manager records it under a
// different key, a non-registry resolution, or no integrity at all.
//
// Leaf module: node stdlib only.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { PackageManager } from "./package-manager.js";

const STRONG_SRI_RE = /^sha(?:256|384|512)-[A-Za-z0-9+/]+=*$/;

interface NpmLockPackage {
  readonly name?: unknown;
  readonly version?: unknown;
  readonly resolved?: unknown;
  readonly integrity?: unknown;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** npm: `package-lock.json` (lockfileVersion 2 and 3). An alias carries a
 *  `name` field and resolves to the other package's tarball. */
function fromNpmLock(installDir: string, name: string, version: string): string | undefined {
  const file = join(installDir, "package-lock.json");
  if (!existsSync(file)) return undefined;
  let entry: NpmLockPackage | undefined;
  try {
    const lock = JSON.parse(readFileSync(file, "utf8")) as unknown;
    if (!isRecord(lock) || !isRecord(lock.packages)) return undefined;
    const key = `node_modules/${name}`;
    if (!Object.hasOwn(lock.packages, key)) return undefined;
    const candidate = lock.packages[key];
    if (!isRecord(candidate)) return undefined;
    entry = candidate;
  } catch {
    return undefined;
  }
  if (!entry || entry.name !== undefined || entry.version !== version) return undefined;
  const bare = name.slice(name.lastIndexOf("/") + 1);
  const tarball = `/${name}/-/${bare}-${version}.tgz`;
  if (typeof entry.resolved !== "string") return undefined;
  let url: URL;
  try {
    url = new URL(entry.resolved);
  } catch {
    return undefined;
  }
  if (
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.port !== "" ||
    url.search !== "" ||
    url.hash !== "" ||
    url.hostname !== "registry.npmjs.org" ||
    url.pathname !== tarball
  ) {
    return undefined;
  }
  return typeof entry.integrity === "string" && STRONG_SRI_RE.test(entry.integrity)
    ? entry.integrity
    : undefined;
}

function quoteRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
}

/** Extract the body of a top-level YAML mapping key, stopping at the next top-level key. */
function yamlTopLevelSection(text: string, key: string): string | undefined {
  const header = new RegExp(`^${quoteRe(key)}:[ \\t]*$`, "m").exec(text);
  if (!header) return undefined;
  const start = header.index + header[0].length;
  const rest = text.slice(start);
  const nextKey = /\n[A-Za-z0-9_'"-][^\n]*:/.exec(rest);
  return nextKey ? rest.slice(0, nextKey.index) : rest;
}

/** Extract the root `.` importer block from a pnpm `importers:` section. */
function pnpmRootImporterSection(importersSection: string): string | undefined {
  const header = /^ {2}(?:'\.'|"\."|\.):[ \t]*$/m.exec(importersSection);
  if (!header) return undefined;
  const start = header.index + header[0].length;
  const rest = importersSection.slice(start);
  const nextImporter = /\n {2}[^\s#]/.exec(rest);
  return nextImporter ? rest.slice(0, nextImporter.index) : rest;
}

/** pnpm: `pnpm-lock.yaml` (lockfile format 9, pnpm 9 and 10). The root `.`
 *  importer entry must name the plain version (an alias reads
 *  `version: other@1.0.0`, a path `version: file:...`), and the `packages:`
 *  entry must carry a registry `integrity` with no custom `tarball:` field. */
function fromPnpmLock(installDir: string, name: string, version: string): string | undefined {
  const file = join(installDir, "pnpm-lock.yaml");
  if (!existsSync(file)) return undefined;
  let text: string;
  try {
    text = readFileSync(file, "utf8").replace(/\r\n/g, "\n");
  } catch {
    return undefined;
  }
  const importersSection = yamlTopLevelSection(text, "importers");
  if (!importersSection) return undefined;
  const rootImporter = pnpmRootImporterSection(importersSection);
  if (!rootImporter) return undefined;
  const packagesSection = yamlTopLevelSection(text, "packages");
  if (!packagesSection) return undefined;

  const n = quoteRe(name);
  const importer = new RegExp(
    `^ {6}'?${n}'?:\\n {8}specifier: [^\\n]*\\n {8}version: ([^\\s(]+)`,
    "m",
  ).exec(rootImporter);
  if (!importer || importer[1] !== version) return undefined;
  const pkg = new RegExp(
    `^ {2}'?${n}@${quoteRe(version)}'?:\\n {4}resolution: \\{integrity: (sha(?:256|384|512)-[A-Za-z0-9+/]+=*)\\}[ \\t]*$`,
    "m",
  ).exec(packagesSection);
  const integrity = pkg?.[1];
  return integrity && STRONG_SRI_RE.test(integrity) ? integrity : undefined;
}

/** The registry integrity recorded for `name@version` in the install dir, or
 *  undefined when the package was not fetched from the registry under that
 *  name. When `activePm` is given, only that manager's lockfile is consulted;
 *  when omitted and both lockfiles exist, returns undefined rather than
 *  cross-falling back to a potentially stale lockfile. */
export function readRegistryIntegrity(
  installDir: string,
  name: string,
  version: string,
  activePm?: PackageManager,
): string | undefined {
  const hasNpm = existsSync(join(installDir, "package-lock.json"));
  const hasPnpm = existsSync(join(installDir, "pnpm-lock.yaml"));
  if (activePm === "npm") return hasNpm ? fromNpmLock(installDir, name, version) : undefined;
  if (activePm === "pnpm") return hasPnpm ? fromPnpmLock(installDir, name, version) : undefined;
  if (hasNpm && hasPnpm) return undefined;
  if (hasNpm) return fromNpmLock(installDir, name, version);
  if (hasPnpm) return fromPnpmLock(installDir, name, version);
  return undefined;
}
