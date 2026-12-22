// Profile snapshot / restore — capability `human`.
//
// A destructive authenticated-SPA test mutates the persistent profile (an
// accidental timeline edit, a half-finished form, dirty local state). Repeat
// runs then start from a polluted baseline. This copies a session's profile
// directory to/from a named snapshot under the workspace, so a test can
// checkpoint a clean state and restore it between runs.
//
// Copying a profile dir while Chromium has it open yields a corrupt copy
// (locked SQLite, in-flight writes) — the caller MUST close sessions first;
// the server tool enforces that guard.

import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  chmodSync,
  closeSync,
  cpSync,
  existsSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { assertValidProfileName } from "../util/profile-name.js";
import { PRIVATE_DIR_MODE, tightenMode } from "../util/private-write.js";
import { renameSyncWithRetry, rmSyncWithRetry } from "../util/win32-fs.js";
import { assertSafeName, assertWriteStaysInside } from "../util/workspace.js";

// Provenance. `profile_restore` copies a snapshot over a browser profile, and a
// browser profile holds cookies and saved logins, so a snapshot must be one
// `profile_snapshot` wrote. The write tools already refuse
// `profile-snapshots/` (src/util/workspace.ts); on top of that each snapshot
// carries a manifest: a digest of its file tree, MACed with a key kept in the
// workspace (also write-protected). Restore recomputes both and refuses on any
// mismatch, so bytes that reached the directory any other way never land in a
// profile.

const MANIFEST = ".browx-snapshot.json";
/** Also listed in the workspace's protected files. */
export const SNAPSHOT_KEY_FILE = ".browx-snapshot-key";
/** Bound on the tree walk, so a pathological directory cannot stall a call. */
const MAX_ENTRIES = 200_000;

function snapshotKey(workspaceRoot: string): Buffer {
  const p = join(workspaceRoot, SNAPSHOT_KEY_FILE);
  if (!existsSync(p)) {
    try {
      writeFileSync(p, randomBytes(32), { mode: 0o600, flag: "wx" });
    } catch {
      /* created concurrently: read it below */
    }
  }
  const key = readFileSync(p);
  if (key.length < 32)
    throw new Error(
      `the profile snapshot key (${SNAPSHOT_KEY_FILE} in the workspace) is corrupt. Delete it and take the snapshot again. Older snapshots cannot be restored after that.`,
    );
  return key;
}

/** Feed a file into `h` in fixed-size chunks, so a large profile file never
 *  sits in memory whole. */
function hashFile(h: ReturnType<typeof createHash>, path: string): void {
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.allocUnsafe(1 << 20);
    let n: number;
    // cap: ends at EOF; each read advances the file position.
    while ((n = readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n));
  } finally {
    closeSync(fd);
  }
}

/** Digest of every entry under `dir` except the manifest: relative path, kind,
 *  and content (a symlink contributes its target string, never what it points
 *  at). Sorted, so the digest does not depend on readdir order. Exported, with
 *  the entry cap as a parameter, for tests. */
export function treeDigest(dir: string, maxEntries = MAX_ENTRIES): string {
  const h = createHash("sha256");
  const entries: string[] = [];
  const walk = (rel: string): void => {
    for (const name of readdirSync(join(dir, rel)).sort()) {
      const r = rel ? `${rel}/${name}` : name;
      if (r === MANIFEST) continue;
      if (entries.length >= maxEntries)
        throw new Error(
          `profile snapshot has too many entries (limit ${maxEntries}). Remove files from the profile and try again.`,
        );
      entries.push(r);
      const st = lstatSync(join(dir, r));
      if (st.isSymbolicLink()) h.update(`L\0${r}\0${readlinkSync(join(dir, r))}\0`);
      else if (st.isDirectory()) {
        h.update(`D\0${r}\0`);
        walk(r);
      } else if (st.isFile()) {
        h.update(`F\0${r}\0${st.size}\0`);
        hashFile(h, join(dir, r));
      } else
        throw new Error(
          `profile snapshot holds an unsupported entry: "${r}" is not a file, directory or symlink. Remove it from the profile and try again.`,
        );
    }
  };
  walk("");
  return h.digest("hex");
}

function mac(key: Buffer, snapshot: string, digest: string): string {
  return createHmac("sha256", key).update(`browx-snapshot\0${snapshot}\0${digest}`).digest("hex");
}

/** The on-disk dir for a session profile. `default`/undefined → the default
 *  session's profile (`defaultProfileDir`, i.e. BROWX_DEFAULT_PROFILE when set,
 *  else `<root>/profile`); a name → `<root>/profiles/<name>`. */
function profileDir(
  workspaceRoot: string,
  profile: string | undefined,
  defaultProfileDir?: string,
): string {
  if (!profile || profile === "default") return defaultProfileDir ?? join(workspaceRoot, "profile");
  assertValidProfileName("profile", profile);
  return join(workspaceRoot, "profiles", profile);
}

function snapshotDir(workspaceRoot: string, snapshot: string): string {
  // One plain segment, never `.` or `..`: a snapshot is replaced with a
  // recursive delete, so its directory must sit inside `profile-snapshots/`.
  assertSafeName("snapshot", snapshot);
  const dir = join(workspaceRoot, "profile-snapshots", snapshot);
  assertWriteStaysInside(workspaceRoot, dir, "profile_snapshot");
  return dir;
}

export interface ProfileSnapshotResult {
  ok: boolean;
  action: "snapshot" | "restore";
  profile: string;
  snapshot: string;
}

export interface ProfileSnapshotOps {
  readonly platform?: NodeJS.Platform;
  readonly rename?: (from: string, to: string) => void;
  readonly chmod?: (path: string, mode: number) => void;
  readonly rm?: typeof rmSync;
  readonly sleepSync?: (ms: number) => void;
}

/** Copy a profile directory into a named snapshot (overwrites an existing
 *  snapshot of the same name). */
export function snapshotProfile(
  workspaceRoot: string,
  profile: string | undefined,
  snapshot: string,
  defaultProfileDir?: string,
  ops: ProfileSnapshotOps = {},
): ProfileSnapshotResult {
  const src = profileDir(workspaceRoot, profile, defaultProfileDir);
  const dest = snapshotDir(workspaceRoot, snapshot);
  if (!existsSync(src)) {
    throw new Error(
      `profile_snapshot: no profile directory for profile "${profile ?? "default"}". Open a persistent session with this profile first.`,
    );
  }
  // Replace, never merge: a leftover file would not be covered by intent.
  rmSyncWithRetry(dest, { platform: ops.platform, rm: ops.rm });
  cpSync(src, dest, { recursive: true, force: true, verbatimSymlinks: true });
  // A snapshot is a copy of a profile's cookie store and saved logins. The
  // files keep the profile's own modes; the snapshot directory is owner-only.
  tightenMode(dest, PRIVATE_DIR_MODE, ops.platform);
  const digest = treeDigest(dest);
  writeFileSync(
    join(dest, MANIFEST),
    JSON.stringify({ version: 1, digest, mac: mac(snapshotKey(workspaceRoot), snapshot, digest) }),
  );
  return { ok: true, action: "snapshot", profile: profile ?? "default", snapshot };
}

/** Restore a named snapshot back over a profile directory. */
export function restoreProfile(
  workspaceRoot: string,
  profile: string | undefined,
  snapshot: string,
  defaultProfileDir?: string,
  ops: ProfileSnapshotOps = {},
): ProfileSnapshotResult {
  const src = snapshotDir(workspaceRoot, snapshot);
  const dest = profileDir(workspaceRoot, profile, defaultProfileDir);
  if (!existsSync(src)) {
    throw new Error(
      `profile_restore: no snapshot "${snapshot}". Take one with profile_snapshot first.`,
    );
  }
  const digest = verifySnapshot(workspaceRoot, snapshot, src);
  replaceWithSnapshot(src, dest, digest, snapshot, ops);
  return { ok: true, action: "restore", profile: profile ?? "default", snapshot };
}

/** Throws unless `dir` carries a manifest this workspace's key signed and its
 *  tree still matches the digest in it. */
function verifySnapshot(workspaceRoot: string, snapshot: string, dir: string): string {
  const refuse = (why: string): never => {
    throw new Error(
      `profile_restore: refusing snapshot "${snapshot}": ${why}. Only a snapshot profile_snapshot ` +
        "wrote, unmodified since, can be restored; take a new one.",
    );
  };
  const mf = join(dir, MANIFEST);
  if (!existsSync(mf)) refuse("it has no snapshot manifest");
  let m: { version?: unknown; digest?: unknown; mac?: unknown };
  try {
    m = JSON.parse(readFileSync(mf, "utf8")) as typeof m;
  } catch {
    return refuse("its manifest is unreadable");
  }
  if (m.version !== 1 || typeof m.digest !== "string" || typeof m.mac !== "string")
    refuse("its manifest is malformed");
  const digest = m.digest as string;
  const want = Buffer.from(mac(snapshotKey(workspaceRoot), snapshot, digest), "hex");
  const got = Buffer.from(m.mac as string, "hex");
  if (got.length !== want.length || !timingSafeEqual(got, want))
    refuse("its manifest was not signed by this workspace");
  if (treeDigest(dir) !== digest) refuse("its files changed after it was taken");
  return digest;
}

/**
 * Make `dest` exactly the snapshot. Copies into a fresh sibling directory,
 * checks the copy against the signed digest (the snapshot could change between
 * the check and the copy), then swaps it in: the old profile is renamed aside,
 * the copy renamed into place, the old one removed. Nothing is copied over the
 * existing tree, so a symlink left in the profile is never written through, a
 * leftover `Singleton*` link cannot collide with the copy, and files the
 * snapshot does not hold do not survive.
 */
function replaceWithSnapshot(
  src: string,
  dest: string,
  digest: string,
  snapshot: string,
  ops: ProfileSnapshotOps = {},
): void {
  const platform = ops.platform ?? process.platform;
  const doRename = (from: string, to: string): void =>
    renameSyncWithRetry(from, to, {
      platform,
      rename: ops.rename ?? renameSync,
      sleepSync: ops.sleepSync,
    });
  const doRm = (target: string): void => rmSyncWithRetry(target, { platform, rm: ops.rm });
  const doChmod = ops.chmod ?? chmodSync;

  let mode = 0o700;
  if (existsSync(dest) || isLink(dest)) {
    const st = lstatSync(dest);
    if (st.isSymbolicLink())
      throw new Error(
        `profile_restore: the profile directory "${dest}" is a symlink, so nothing was restored. Remove the link or restore into another profile.`,
      );
    if (!st.isDirectory())
      throw new Error(
        `profile_restore: "${dest}" exists and is not a directory, so nothing was restored. Remove it or restore into another profile.`,
      );
    mode = st.mode & 0o777;
  }
  const tag = `${process.pid}-${Date.now().toString(36)}`;
  const tmp = join(dirname(dest), `.${basename(dest)}.restore-${tag}`);
  const old = join(dirname(dest), `.${basename(dest)}.old-${tag}`);
  try {
    cpSync(src, tmp, {
      recursive: true,
      errorOnExist: true,
      force: false,
      verbatimSymlinks: true,
      filter: (from) => from !== join(src, MANIFEST),
    });
    if (treeDigest(tmp) !== digest)
      throw new Error(
        `profile_restore: snapshot "${snapshot}" changed while it was being restored, so nothing was replaced. Retry once nothing else is writing to it.`,
      );
    if (platform !== "win32") doChmod(tmp, mode);
  } catch (e) {
    doRm(tmp);
    throw e;
  }
  const hadDest = existsSync(dest);
  if (hadDest) doRename(dest, old);
  try {
    doRename(tmp, dest);
  } catch (e) {
    if (hadDest) doRename(old, dest);
    doRm(tmp);
    throw e;
  }
  if (hadDest) doRm(old);
}

function isLink(p: string): boolean {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}
