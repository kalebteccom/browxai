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
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { assertValidProfileName } from "../util/profile-name.js";
import { PRIVATE_DIR_MODE, tightenMode } from "../util/private-write.js";
import { renameSyncWithRetry, rmSyncWithRetry } from "../util/win32-fs.js";
import { assertSafeName, assertWriteStaysInside, staysInsideRealRoot } from "../util/workspace.js";
import {
  AT_REST_OLD_KEY_FILES_ENV,
  AT_REST_SEAL_COMMAND,
  AtRestError,
  loadAtRestKeyring,
  type AtRestKey,
  type AtRestKeyring,
} from "../util/at-rest.js";
import { isRestoreLeftover, restoreStagingName, stagingTag } from "../util/restore-staging.js";
import {
  SEAL_STAGE_PREFIX,
  isLink,
  swapSnapshotIn,
  type SnapshotSwapOps,
} from "./snapshot-swap.js";
import { copyTreeEncrypted, decryptTreeInPlace } from "./profile-snapshot-crypt.js";

// Provenance. `profile_restore` copies a snapshot over a browser profile, and a
// browser profile holds cookies and saved logins, so a snapshot must be one
// `profile_snapshot` wrote. The write tools already refuse
// `profile-snapshots/` (src/util/workspace.ts); on top of that each snapshot
// carries a manifest: a digest of its file tree, MACed with a key kept in the
// workspace (also write-protected). Restore recomputes both and refuses on any
// mismatch, so bytes that reached the directory any other way never land in a
// profile.
//
// Encryption at rest. With an at-rest key configured (util/at-rest.ts) each
// file in the snapshot is an AES-256-GCM envelope and the manifest is version
// 2: its MAC covers the digest of the encrypted tree, the algorithm and the key
// id. That MAC stops the agent's tools, which cannot read the snapshot key; it
// does not stop anyone who can read the workspace. So with a current key
// configured a version 1 (plaintext) snapshot is refused, and the GCM tags under
// the operator's key are what authenticate a snapshot. `browxai at-rest seal`
// encrypts existing plaintext snapshots. Without a key, snapshots and their
// version 1 manifests are exactly what they were before.

const MANIFEST = ".browx-snapshot.json";
/** Also listed in the workspace's protected files. */
export const SNAPSHOT_KEY_FILE = ".browx-snapshot-key";
/** Bound on the tree walk, so a pathological directory cannot stall a call. */
const MAX_ENTRIES = 200_000;

function snapshotKey(workspaceRoot: string): Buffer {
  // A fixed name in the workspace root (BROWX_WORKSPACE).
  const p = join(workspaceRoot, SNAPSHOT_KEY_FILE);
  if (!existsSync(p) && !isLink(p)) {
    try {
      writeFileSync(p, randomBytes(32), { mode: 0o600, flag: "wx" });
    } catch {
      /* created concurrently: read it below */
    }
  }
  const st = lstatSync(p);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(
      `the profile snapshot key (${SNAPSHOT_KEY_FILE} in the workspace) is not a regular file.`,
    );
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

const SNAPSHOT_ALG = "A256GCM";
const KEY_ID = /^[0-9a-f]{16}$/;

function macV2(key: Buffer, snapshot: string, digest: string, keyId: string): string {
  return createHmac("sha256", key)
    .update(`browx-snapshot\0v2\0${snapshot}\0${digest}\0${SNAPSHOT_ALG}\0${keyId}`)
    .digest("hex");
}

/** Sign and write the manifest of the snapshot `snapshot` in `dir`: version 2
 *  naming the key when `atRest` is set, else version 1. */
function writeManifest(
  workspaceRoot: string,
  snapshot: string,
  dir: string,
  digest: string,
  atRest: AtRestKey | null,
): void {
  const key = snapshotKey(workspaceRoot);
  const manifest = atRest
    ? {
        version: 2,
        digest,
        encryption: { alg: SNAPSHOT_ALG, keyId: atRest.id },
        mac: macV2(key, snapshot, digest, atRest.id),
      }
    : { version: 1, digest, mac: mac(key, snapshot, digest) };
  // `dir` is under `<workspace.root>/profile-snapshots/`, workspace-rooted.
  writeFileSync(join(dir, MANIFEST), JSON.stringify(manifest));
}

/** Run `fn` with at-rest failures prefixed by the tool name. */
function withToolPrefix<T>(tool: string, fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    if (e instanceof AtRestError) throw new AtRestError(e.code, `${tool}: ${e.message}`);
    throw e;
  }
}

/** The on-disk dir for a session profile. `default`/undefined → the default
 *  session's profile (`defaultProfileDir`, i.e. BROWX_DEFAULT_PROFILE when set,
 *  else `<root>/profile`); a name → `<root>/profiles/<name>`. */
export function snapshotProfileDir(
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
  /** Present, and true, only when the snapshot is encrypted at rest. */
  encrypted?: true;
}

export interface ProfileSnapshotOps extends SnapshotSwapOps {
  readonly chmod?: (path: string, mode: number) => void;
}

/** Copy a profile directory into a named snapshot. An existing snapshot of the
 *  same name is replaced only once the new copy is complete and signed, so a
 *  copy that fails leaves the old one as it was. */
export function snapshotProfile(
  workspaceRoot: string,
  profile: string | undefined,
  snapshot: string,
  defaultProfileDir?: string,
  ops: ProfileSnapshotOps = {},
): ProfileSnapshotResult {
  const src = snapshotProfileDir(workspaceRoot, profile, defaultProfileDir);
  const dest = snapshotDir(workspaceRoot, snapshot);
  const externalDefault = (!profile || profile === "default") && defaultProfileDir !== undefined;
  if (!externalDefault && !staysInsideRealRoot(workspaceRoot, src)) {
    throw new Error(
      `profile_snapshot: refusing to read "${src}": it resolves through a link to a path outside $BROWX_WORKSPACE.`,
    );
  }
  if (!existsSync(src) && !isLink(src)) {
    throw new Error(
      `profile_snapshot: no profile directory for profile "${profile ?? "default"}". Open a persistent session with this profile first.`,
    );
  }
  const srcStat = lstatSync(src);
  if (srcStat.isSymbolicLink()) {
    throw new Error(
      `profile_snapshot: the profile directory "${src}" is a symlink, so nothing was snapshotted.`,
    );
  }
  if (!srcStat.isDirectory()) {
    throw new Error(`profile_snapshot: "${src}" is not a directory, so nothing was snapshotted.`);
  }
  // A misconfigured key refuses here, before anything is copied.
  const atRest = withToolPrefix("profile_snapshot", () => loadAtRestKeyring())?.current ?? null;
  const tag = stagingTag();
  const stage = join(dirname(dest), `${SEAL_STAGE_PREFIX}${tag}`);
  try {
    if (atRest) copyTreeEncrypted(atRest, src, stage, MAX_ENTRIES);
    else cpSync(src, stage, { recursive: true, force: true, verbatimSymlinks: true });
    // A snapshot is a copy of a profile's cookie store and saved logins. The
    // files keep the profile's own modes; the snapshot directory is owner-only.
    tightenMode(stage, PRIVATE_DIR_MODE, ops.platform);
    writeManifest(workspaceRoot, snapshot, stage, treeDigest(stage), atRest);
  } catch (e) {
    rmSyncWithRetry(stage, { platform: ops.platform, rm: ops.rm });
    throw e;
  }
  // Replace, never merge: a leftover file would not be covered by intent.
  swapSnapshotIn(stage, dest, tag, ops);
  const result: ProfileSnapshotResult = {
    ok: true,
    action: "snapshot",
    profile: profile ?? "default",
    snapshot,
  };
  return atRest ? { ...result, encrypted: true } : result;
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
  const dest = snapshotProfileDir(workspaceRoot, profile, defaultProfileDir);
  const externalDefault = (!profile || profile === "default") && defaultProfileDir !== undefined;
  if (!externalDefault) {
    assertWriteStaysInside(workspaceRoot, dest, "profile_restore");
  }
  if (!existsSync(src)) {
    throw new Error(
      `profile_restore: no snapshot "${snapshot}". Take one with profile_snapshot first.`,
    );
  }
  const verified = verifySnapshot(workspaceRoot, snapshot, src);
  replaceWithSnapshot(src, dest, verified, snapshot, ops);
  const result: ProfileSnapshotResult = {
    ok: true,
    action: "restore",
    profile: profile ?? "default",
    snapshot,
  };
  return verified.decrypt ? { ...result, encrypted: true } : result;
}

/** A snapshot whose manifest checked out: the digest its tree must match, and
 *  for an encrypted one the step that decrypts the staging copy. */
interface VerifiedSnapshot {
  readonly digest: string;
  readonly decrypt: ((dir: string) => void) | null;
}

/** The keyring for an encrypted snapshot, checked before anything is copied:
 *  no key, or not the key it was written with, refuses up front. */
function keyringFor(snapshot: string, keyId: string): AtRestKeyring {
  const keyring = withToolPrefix("profile_restore", () => loadAtRestKeyring());
  if (!keyring)
    throw new AtRestError(
      "key-missing",
      `profile_restore: snapshot "${snapshot}" is encrypted at rest and no key is configured. Set BROWX_AT_REST_KEY_FILE to the key file it was taken with`,
    );
  if (!keyring.byId.has(keyId))
    throw new AtRestError(
      "unknown-key",
      `profile_restore: snapshot "${snapshot}" was encrypted with key ${keyId}, which is not configured. Name its key file in BROWX_AT_REST_KEY_FILE or BROWX_AT_REST_OLD_KEY_FILES`,
    );
  return keyring;
}

/** The signed digest and key id (null for a plaintext snapshot) of `dir`.
 *  Refuses through `refuse` unless this workspace's key signed the manifest
 *  and the tree still matches the digest in it. */
function checkSnapshot(
  workspaceRoot: string,
  snapshot: string,
  dir: string,
  refuse: (why: string) => never,
): { digest: string; keyId: string | null } {
  const { digest, mac: macHex, keyId } = readManifest(dir, refuse);
  const key = snapshotKey(workspaceRoot);
  const expected = keyId ? macV2(key, snapshot, digest, keyId) : mac(key, snapshot, digest);
  const want = Buffer.from(expected, "hex");
  const got = Buffer.from(macHex, "hex");
  if (got.length !== want.length || !timingSafeEqual(got, want))
    refuse("its manifest was not signed by this workspace");
  if (treeDigest(dir) !== digest) refuse("its files changed after it was taken");
  return { digest, keyId };
}

/** Throws unless `dir` is a snapshot `restoreProfile` may restore: signed and
 *  unchanged, and encrypted under a configured key whenever a current key is
 *  configured. Anyone who can read the workspace can read the snapshot key and
 *  sign a plaintext snapshot, so with a key configured only the GCM tags under
 *  the operator's key are trusted. */
function verifySnapshot(workspaceRoot: string, snapshot: string, dir: string): VerifiedSnapshot {
  const refuse = (why: string): never => {
    throw new Error(
      `profile_restore: refusing snapshot "${snapshot}": ${why}. Only a snapshot profile_snapshot ` +
        "wrote, unmodified since, can be restored; take a new one.",
    );
  };
  const { digest, keyId } = checkSnapshot(workspaceRoot, snapshot, dir, refuse);
  if (!keyId) {
    if (withToolPrefix("profile_restore", () => loadAtRestKeyring())?.current)
      throw new AtRestError(
        "plaintext-refused",
        `profile_restore: snapshot "${snapshot}" is not encrypted at rest and an at-rest key is configured, so it was not restored. ` +
          `Run \`${AT_REST_SEAL_COMMAND}\` once to encrypt the existing plaintext snapshots with the current key`,
      );
    return { digest, decrypt: null };
  }
  const keyring = keyringFor(snapshot, keyId);
  return {
    digest,
    decrypt: (stage) =>
      withToolPrefix("profile_restore", () => decryptTreeInPlace(keyring, stage, snapshot)),
  };
}

/** The fields of `dir`'s manifest, or a refusal through `refuse`. `keyId` is
 *  null for a version 1 (plaintext) snapshot. */
function readManifest(
  dir: string,
  refuse: (why: string) => never,
): { digest: string; mac: string; keyId: string | null } {
  const mf = join(dir, MANIFEST);
  if (!existsSync(mf)) refuse("it has no snapshot manifest");
  let m: { version?: unknown; digest?: unknown; mac?: unknown; encryption?: unknown };
  try {
    m = JSON.parse(readFileSync(mf, "utf8")) as typeof m;
  } catch {
    return refuse("its manifest is unreadable");
  }
  if (typeof m.digest !== "string" || typeof m.mac !== "string")
    return refuse("its manifest is malformed");
  if (m.version === 1) return { digest: m.digest, mac: m.mac, keyId: null };
  const keyId = m.version === 2 ? manifestKeyId(m.encryption) : null;
  if (keyId === null) return refuse("its manifest is malformed");
  return { digest: m.digest, mac: m.mac, keyId };
}

/** The key id of a version 2 manifest's `encryption` block, or null when the
 *  block is not one this browxai wrote. */
function manifestKeyId(enc: unknown): string | null {
  if (!enc || typeof enc !== "object") return null;
  const e = enc as { alg?: unknown; keyId?: unknown };
  return e.alg === SNAPSHOT_ALG && typeof e.keyId === "string" && KEY_ID.test(e.keyId)
    ? e.keyId
    : null;
}

/**
 * Make `dest` exactly the snapshot. Copies into a fresh sibling directory,
 * checks the copy against the signed digest (the snapshot could change between
 * the check and the copy), decrypts it when the snapshot is encrypted, then
 * swaps it in: the old profile is renamed aside,
 * the copy renamed into place, the old one removed. Nothing is copied over the
 * existing tree, so a symlink left in the profile is never written through, a
 * leftover `Singleton*` link cannot collide with the copy, and files the
 * snapshot does not hold do not survive.
 */
function replaceWithSnapshot(
  src: string,
  dest: string,
  verified: VerifiedSnapshot,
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
    // Clamp to owner-only bits so restoring a 0700 snapshot never re-widens
    // group/other permissions on a profile directory holding cookies/logins.
    mode = st.mode & 0o700 || 0o700;
  }
  const tag = stagingTag();
  const tmp = join(dirname(dest), restoreStagingName(basename(dest), "restore", tag));
  const old = join(dirname(dest), restoreStagingName(basename(dest), "old", tag));
  try {
    cpSync(src, tmp, {
      recursive: true,
      errorOnExist: true,
      force: false,
      verbatimSymlinks: true,
      filter: (from) => from !== join(src, MANIFEST),
    });
    if (treeDigest(tmp) !== verified.digest)
      throw new Error(
        `profile_restore: snapshot "${snapshot}" changed while it was being restored, so nothing was replaced. Retry once nothing else is writing to it.`,
      );
    // Decrypt only the staging copy that matched the signed digest. A file
    // that fails its tag throws, and the catch removes the whole copy.
    verified.decrypt?.(tmp);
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
  // A restore that crashed left its staging copies here; the profile is now
  // whole, so they are removed.
  for (const e of readdirSync(dirname(dest), { withFileTypes: true }))
    if (e.isDirectory() && isRestoreLeftover(e.name, basename(dest)))
      doRm(join(dirname(dest), e.name));
}

/** Throws, with the reason, unless `snapshot` is signed by this workspace,
 *  unchanged, and either plaintext or encrypted with a key in `keyring`. The
 *  signature needs no at-rest key, so it alone does not say the snapshot can
 *  be opened. */
export function assertSnapshotUsable(
  workspaceRoot: string,
  snapshot: string,
  keyring: AtRestKeyring | null,
): void {
  const dir = snapshotDir(workspaceRoot, snapshot);
  const { keyId } = checkSnapshot(workspaceRoot, snapshot, dir, (why) => {
    throw new Error(why);
  });
  if (keyId !== null && !keyring?.byId.has(keyId))
    throw new Error(
      `it is encrypted with key ${keyId}, which is not configured. Name its key file in ${AT_REST_OLD_KEY_FILES_ENV} and run this again`,
    );
}

/** Encrypt the existing plaintext snapshot `snapshot` with `key`, in place:
 *  an encrypted copy is built beside it, signed, and swapped in. A snapshot
 *  that is not signed and unchanged is refused and left as it is. Returns
 *  what it found: "sealed", "already" (encrypted with `key`) or "other-key". */
export function sealSnapshot(
  workspaceRoot: string,
  snapshot: string,
  key: AtRestKey,
): "sealed" | "already" | "other-key" {
  const dir = snapshotDir(workspaceRoot, snapshot);
  const refuse = (why: string): never => {
    throw new Error(`refusing snapshot "${snapshot}": ${why}. It was left as it is.`);
  };
  const { digest, keyId } = checkSnapshot(workspaceRoot, snapshot, dir, refuse);
  if (keyId) return keyId === key.id ? "already" : "other-key";
  const tag = stagingTag();
  const stage = join(dirname(dir), `${SEAL_STAGE_PREFIX}${tag}`);
  try {
    copyTreeEncrypted(key, dir, stage, MAX_ENTRIES, MANIFEST);
    if (treeDigest(dir) !== digest) refuse("its files changed while it was being sealed");
    tightenMode(stage, PRIVATE_DIR_MODE);
    writeManifest(workspaceRoot, snapshot, stage, treeDigest(stage), key);
  } catch (e) {
    rmSyncWithRetry(stage);
    throw e;
  }
  swapSnapshotIn(stage, dir, tag);
  return "sealed";
}
