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

import { createHash, randomBytes, type Hash } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join, relative, sep } from "node:path";
import { isSameOrWithinPath, renameSyncWithRetry } from "../util/win32-fs.js";
import { packagePathProblem } from "./package-paths.js";
import type { PluginPaths } from "./resolver.js";

export interface LockEntry {
  /** npm package name. */
  readonly name: string;
  /** Installed version (read from the package's package.json after install). */
  readonly version: string;
  /** Where the package was installed from (`npm`, `file:./path`, etc.). */
  readonly source: string;
  /** sha256 over the installed package, the reproducibility pin. Mismatch on
   *  next install means the underlying package contents changed. */
  readonly contentSha256: string;
  /** Which algorithm wrote `contentSha256`. Absent in a lock an older browxai
   *  wrote, which used the first one (`legacy-pin.ts`). */
  readonly pinVersion?: number;
  /** The registry integrity hash (`sha512-…`) the package manager recorded
   *  for this name and version. Absent for anything not fetched from the
   *  registry under its own name. The `kalebtec` trust tier requires it. */
  readonly integrity?: string;
}

/** The algorithm `sha256OfPackage` implements. A change to what it hashes takes a
 *  new number, and `content-pin.ts` has to keep checking the previous one. */
export const PIN_VERSION = 2;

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
  const entries = Object.create(null) as Record<string, LockEntry>;
  for (const [name, entry] of Object.entries(raw.entries)) {
    if (name === "__proto__") return 'it contains an invalid "__proto__" entry';
    if (!isObject(entry)) return `its entry for ${JSON.stringify(name)} is not an object`;
    entries[name] = entry as unknown as LockEntry;
  }
  return entries;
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
  const empty: LockFile = {
    lockfileVersion: 1,
    entries: Object.create(null) as Record<string, LockEntry>,
  };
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
  try {
    const st = lstatSync(paths.lockFile);
    if (st.isSymbolicLink()) {
      throw new Error(`refusing to write ${paths.lockFile}: target is a symbolic link`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") throw err;
  }
  const tmpPath = join(paths.root, `.plugins-lock.json.${randomBytes(8).toString("hex")}.tmp`);
  writeFileSync(tmpPath, JSON.stringify(data, null, 2) + "\n", {
    encoding: "utf8",
    flag: "wx",
    mode: 0o644,
  });
  try {
    renameSyncWithRetry(tmpPath, paths.lockFile);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      /* best-effort cleanup */
    }
    throw err;
  }
}

function updateFramed(hash: Hash, tag: "F" | "L", relPosix: string, payload: Buffer): void {
  const pathBuf = Buffer.from(relPosix, "utf8");
  const pathLen = Buffer.allocUnsafe(4);
  pathLen.writeUInt32BE(pathBuf.byteLength, 0);
  const payloadLen = Buffer.allocUnsafe(8);
  payloadLen.writeBigUInt64BE(BigInt(payload.byteLength), 0);
  hash.update(tag, "utf8");
  hash.update(pathLen);
  hash.update(pathBuf);
  hash.update(payloadLen);
  hash.update(payload);
}

/** Content pin over an installed package — the same hash `plugins-lock.json`
 *  stores as `contentSha256`. Exported so `browxai doctor` can recompute it
 *  and detect drift against the pinned value. Returns `""` on any path,
 *  symlink-escape, or I/O error (fail-closed sentinel). */
export function sha256OfPackage(pkgRoot: string): string {
  if (packagePathProblem(pkgRoot, "package.json") !== null) return "";
  let rootReal: string;
  try {
    rootReal = realpathSync(pkgRoot);
  } catch {
    return "";
  }
  const hash = createHash("sha256");
  hash.update("browxai-pin-v2\0", "utf8");
  let sawPkgJson = false;

  const visit = (dir: string): boolean => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    for (const entry of entries) {
      const abs = join(dir, entry.name);
      const relPosix = relative(rootReal, abs).split(sep).join("/");
      if (entry.isSymbolicLink()) {
        // Resolve symlinks strictly: escaping links or broken/cyclic links fail closed.
        const targetReal = realpathSync(abs);
        if (!isSameOrWithinPath(targetReal, rootReal)) return false;
        if (
          relative(rootReal, targetReal)
            .split(/[\\/]/)
            .some((seg) => seg.toLowerCase() === "node_modules")
        )
          return false;
        const linkTarget = readlinkSync(abs);
        updateFramed(hash, "L", relPosix, Buffer.from(linkTarget, "utf8"));
        if (relPosix === "package.json") sawPkgJson = true;
      } else if (entry.isDirectory()) {
        if (entry.name === "node_modules") continue;
        if (!visit(abs)) return false;
      } else if (entry.isFile()) {
        const content = readFileSync(abs);
        updateFramed(hash, "F", relPosix, content);
        if (relPosix === "package.json") sawPkgJson = true;
      } else {
        // Refuse special filesystem entries (FIFOs, sockets, device nodes).
        return false;
      }
    }
    return true;
  };

  try {
    if (!visit(rootReal) || !sawPkgJson) return "";
  } catch {
    return "";
  }
  return hash.digest("hex");
}
