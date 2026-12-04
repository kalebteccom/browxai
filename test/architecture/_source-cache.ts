// Per-worker source walk and UTF-8 file read cache for architecture scans.
//
// Multiple fitness tests walk `src/` (and `test/keystone/`, CI workflow dirs)
// and read the same source files several times across suites and `it()` blocks.
// Under load, repeated synchronous `readdirSync` / `statSync` / `readFileSync`
// scans can spend seconds on redundant disk I/O inside a single vitest worker.
//
// Each cache is a module-level `Map` keyed by normalized absolute path, so
// state stays strictly inside the current vitest worker with no cross-worker
// sharing. Failed reads are never cached.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

interface CachedDirEntry {
  readonly name: string;
  readonly isDirectory: boolean;
}

const dirEntryCache = new Map<string, readonly CachedDirEntry[]>();
const dirNameCache = new Map<string, readonly string[]>();
const walkCache = new Map<string, readonly string[]>();
const tsSourceCache = new Map<string, readonly string[]>();
const fileCache = new Map<string, string>();

function readDirEntries(absDir: string): readonly CachedDirEntry[] {
  const cached = dirEntryCache.get(absDir);
  if (cached !== undefined) return cached;

  const entries: CachedDirEntry[] = [];
  for (const entry of readdirSync(absDir, { withFileTypes: true })) {
    const isDirectory =
      entry.isDirectory() ||
      (entry.isSymbolicLink() && statSync(join(absDir, entry.name)).isDirectory());
    entries.push({ name: entry.name, isDirectory });
  }
  dirEntryCache.set(absDir, entries);
  return entries;
}

/** Direct entry names in `dirPath` (non-recursive), cached per normalized path. */
export function listCachedDirNames(dirPath: string): readonly string[] {
  const absDir = resolve(dirPath);
  const cached = dirNameCache.get(absDir);
  if (cached !== undefined) return cached;

  const names = readDirEntries(absDir).map((entry) => entry.name);
  dirNameCache.set(absDir, names);
  return names;
}

/** Recursive pre-order list of absolute file paths under `dirPath`, cached per directory. */
export function walkCachedFiles(dirPath: string): readonly string[] {
  const absDir = resolve(dirPath);
  const cached = walkCache.get(absDir);
  if (cached !== undefined) return cached;

  const files: string[] = [];
  for (const entry of readDirEntries(absDir)) {
    const full = join(absDir, entry.name);
    if (entry.isDirectory) files.push(...walkCachedFiles(full));
    else files.push(full);
  }
  walkCache.set(absDir, files);
  return files;
}

/** Recursive list of non-test `.ts` files (`*.ts` excluding `*.test.ts`) under `dirPath`. */
export function walkCachedTsSources(dirPath: string): readonly string[] {
  const absDir = resolve(dirPath);
  const cached = tsSourceCache.get(absDir);
  if (cached !== undefined) return cached;

  const sources = walkCachedFiles(absDir).filter(
    (file) => file.endsWith(".ts") && !file.endsWith(".test.ts"),
  );
  tsSourceCache.set(absDir, sources);
  return sources;
}

/** UTF-8 contents of `filePath`, cached per normalized absolute path on success. */
export function readCachedFile(filePath: string): string {
  const absPath = resolve(filePath);
  const cached = fileCache.get(absPath);
  if (cached !== undefined) return cached;

  const content = readFileSync(absPath, "utf8");
  fileCache.set(absPath, content);
  return content;
}
