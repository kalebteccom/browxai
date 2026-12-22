// Lockfile / reproducibility store for the `browxai plugin` CLI — the
// `<workspace>/plugins-lock.json` read/write seam plus the content-pin hash
// (`sha256OfPackage`) that backs every `contentSha256`. Split out of `cli.ts`
// so `browxai doctor` can read the lock and recompute the pin (drift
// detection) without depending on the CLI command surface.
//
// Lock file shape (kept small + hand-readable):
//   - <workspace>/plugins-lock.json    auto-generated pin + sha256
//
// Leaf module: imports only node stdlib + the `PluginPaths` type. It MUST NOT
// import from `./cli.js` (the barrel that re-exports it) — that would be an
// import cycle.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { packagePathProblem } from "./package-paths.js";
import type { PluginPaths } from "./resolver.js";

export interface LockEntry {
  /** npm package name. */
  readonly name: string;
  /** Installed version (read from the package's package.json after install). */
  readonly version: string;
  /** Where the package was installed from (`npm`, `file:./path`, etc.). */
  readonly source: string;
  /** sha256 over the package's package.json + main entry — the
   *  reproducibility pin. Mismatch on next install means the underlying
   *  package contents changed. */
  readonly contentSha256: string;
  /** The registry integrity hash (`sha512-…`) the package manager recorded
   *  for this name and version. Absent for anything not fetched from the
   *  registry under its own name. The `kalebtec` trust tier requires it. */
  readonly integrity?: string;
}

export interface LockFile {
  /** Version of the lock format itself. Bumped on incompatible change. */
  readonly lockfileVersion: 1;
  /** Entries keyed by package name. */
  readonly entries: Record<string, LockEntry>;
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Why the text of a lock file cannot be used, or its entries. */
function parseLock(text: string): Record<string, LockEntry> | string {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    return `it is not valid JSON (${e instanceof Error ? e.message : String(e)})`;
  }
  if (!isObject(raw)) return "it does not hold a JSON object";
  if (raw.lockfileVersion !== 1) {
    return `its lockfileVersion is ${JSON.stringify(raw.lockfileVersion) ?? "missing"}, and this browxai reads version 1`;
  }
  if (!isObject(raw.entries)) return "it has no `entries` object";
  const bad = Object.entries(raw.entries).find(([, entry]) => !isObject(entry));
  if (bad) return `its entry for ${JSON.stringify(bad[0])} is not an object`;
  return raw.entries as Record<string, LockEntry>;
}

export interface LockState {
  /** Empty when the file is missing or unusable. */
  readonly lock: LockFile;
  /** Set when the file exists and cannot be used. A missing file has no problem: it
   *  is a workspace that pinned nothing. */
  readonly problem?: string;
}

/** Read the lock and say when the file is there but unusable, so a caller that relies
 *  on the pins can refuse to treat it as "nothing is pinned". */
export function inspectLock(paths: PluginPaths): LockState {
  const empty: LockFile = { lockfileVersion: 1, entries: {} };
  let text: string;
  try {
    text = readFileSync(paths.lockFile, "utf8");
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { lock: empty };
    return { lock: empty, problem: `it cannot be read (${code ?? String(e)})` };
  }
  const parsed = parseLock(text);
  if (typeof parsed === "string") return { lock: empty, problem: parsed };
  return { lock: { lockfileVersion: 1, entries: parsed } };
}

/** Tolerant lock read, for listings and the trust tier: an unusable file reads as empty. */
export function readLock(paths: PluginPaths): LockFile {
  return inspectLock(paths).lock;
}

export function writeLock(paths: PluginPaths, data: LockFile): void {
  mkdirSync(paths.root, { recursive: true });
  writeFileSync(paths.lockFile, JSON.stringify(data, null, 2) + "\n", "utf8");
}

/** Content pin over an installed package — the same hash `plugins-lock.json`
 *  stores as `contentSha256`. Exported so `browxai doctor` can recompute it
 *  and detect drift against the pinned value. */
export function sha256OfPackage(pkgRoot: string): string {
  const hash = createHash("sha256");
  // Hash package.json verbatim + every file referenced by `files`/`main`/
  // `browxai.register`. Falls back to walking package.json + main entry
  // when the field isn't there. Keep small + deterministic.
  const pkgJsonPath = join(pkgRoot, "package.json");
  if (!existsSync(pkgJsonPath)) return "";
  const pkgJson = readFileSync(pkgJsonPath);
  hash.update(pkgJson);
  try {
    const parsed = JSON.parse(pkgJson.toString("utf8")) as {
      browxai?: { register?: string };
      main?: string;
      files?: string[];
    };
    const targets = new Set<string>();
    if (parsed.browxai?.register) targets.add(parsed.browxai.register);
    if (parsed.main) targets.add(parsed.main);
    for (const f of parsed.files ?? []) targets.add(f);
    for (const rel of [...targets].sort()) {
      // A path outside the package is not part of the package.
      if (packagePathProblem(pkgRoot, rel)) continue;
      const abs = join(pkgRoot, rel);
      if (!existsSync(abs)) continue;
      const st = statSync(abs);
      if (st.isFile()) {
        hash.update(rel);
        hash.update(readFileSync(abs));
      } else if (st.isDirectory()) {
        for (const sub of walkDir(abs)) {
          const subRel = relative(pkgRoot, sub).split(sep).join("/");
          hash.update(subRel);
          hash.update(readFileSync(sub));
        }
      }
    }
  } catch {
    /* fall through — partial hash is still meaningful for drift detection */
  }
  return hash.digest("hex");
}

/** Entries come in `readdirSync` order: sorted by byte on macOS and Linux, as the
 *  filesystem gives them on Windows. Sorting here would change the hash of plugins
 *  already pinned on Windows, so the order stays as it is. */
function* walkDir(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isFile()) yield p;
    else if (entry.isDirectory()) yield* walkDir(p);
  }
}
