// The CLI's reader and writer of the shared setup record (RFC 0024 section
// 2.4). Browxai.app writes the same file through its Swift safe writer; both
// follow the RFC 0020 rules:
//
// - the directory chain is trusted (each directory owned by this user or root;
//   an ancestor writable by others only when sticky with an entry on the path
//   owned by this user or root, or group `admin` on macOS), and the record's own
//   directory is a real directory owned by this user, writable by nobody else,
//   created 0700 when missing;
// - the file is a regular file owned by this user, not a symlink, at most 64 KB,
//   read through the descriptor that was checked;
// - a write re-reads the record, changes only the fields it sets, puts the new
//   bytes in a 0600 temp file in the same directory, syncs it, and renames it
//   over the record only if the record still holds the bytes it read.
//
// Reading never throws for a bad record: the caller starts from facts only.
// A record that is malformed, fails the schema or is readable or writable by
// others is replaced by the next write, after a 0600 backup. A symlink, another
// owner's file, an oversized file or a newer version is never replaced.

import {
  closeSync,
  constants as fsConstants,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
  type Stats,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, parse, resolve } from "node:path";
import {
  ConfigWriteError,
  readCheckedFile,
  sameBytes,
  syncDirectory,
  writeTemp,
  type CheckedFile,
} from "../util/config-file-write.js";
import { setupDirectory, type SetupDirHost } from "../util/setup-dir.js";
import { renameSyncWithRetry } from "../util/win32-fs.js";
import {
  SETUP_RECORD_FILE,
  SETUP_RECORD_MAX_BYTES,
  checkSetupRecord,
  type SetupRecord,
} from "./setup-record-schema.js";
import { mergeSetupRecord, type SetupRecordUpdate } from "./setup-record-merge.js";

/** Why a record on disk was not used. The caller starts from facts only. */
export type SetupRecordIgnored =
  | "symlink"
  | "not-regular"
  | "other-owner"
  | "too-large"
  | "unreadable"
  | "permissions"
  | "malformed"
  | "invalid"
  | "unsupported-version"
  | "untrusted-directory";

export type SetupRecordRead =
  | { readonly state: "absent" }
  | { readonly state: "ok"; readonly record: SetupRecord }
  | { readonly state: "ignored"; readonly reason: SetupRecordIgnored; readonly detail: string };

/** A write that changed nothing on disk. */
export class SetupRecordWriteError extends Error {
  readonly code = "setup-record-not-written";
  constructor(
    readonly reason: SetupRecordIgnored | "changing" | "io",
    detail: string,
  ) {
    super(`setup record not written: ${detail}. Nothing was changed.`);
    this.name = "SetupRecordWriteError";
  }
}

/** Backups of a replaced record kept beside it, newest first. */
export const SETUP_RECORD_BACKUPS_KEPT = 3;
const BACKUP_INFIX = ".browxai-bak-";
const MAX_ATTEMPTS = 3;
const NOFOLLOW = typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;
/** The group id macOS gives `admin`, which owns group-writable system folders. */
const DARWIN_ADMIN_GID = 80;
/** The sticky bit. `fs.constants` does not export it. */
const S_ISVTX = 0o1000;

/** The record's path for this user, or for `host` in a test. */
export function setupRecordPath(
  host: SetupDirHost = { platform: process.platform, env: process.env, home: homedir() },
): string {
  return join(setupDirectory(host), SETUP_RECORD_FILE);
}

const myUid = (): number | undefined => process.getuid?.();

export interface DirectoryTrustDeps {
  readonly platform?: NodeJS.Platform;
  readonly getuid?: () => number | undefined;
  readonly lstat?: (path: string) => Stats;
  readonly stat?: (path: string) => Stats;
  readonly realpath?: (path: string) => string;
}

function checkPosixChain(
  dir: string,
  me: number,
  platform: NodeJS.Platform,
  deps: DirectoryTrustDeps,
  leafChildUid?: number,
): boolean {
  const realpath = deps.realpath ?? realpathSync;
  const stat = deps.stat ?? statSync;
  let current: string;
  try {
    current = realpath(dir);
  } catch {
    return false;
  }
  const ownedByMeOrRoot = (uid: number) => uid === me || uid === 0;
  // The leaf holds the record: nobody else may write in it, sticky or not.
  // When validating an existing proper ancestor before mkdirSync, pass the
  // future child's uid so sticky parents like `/tmp` are accepted.
  let child: { readonly uid: number } | undefined =
    leafChildUid !== undefined ? { uid: leafChildUid } : undefined;
  // cap: one step per path segment; `dirname` reaches the root and stops.
  for (;;) {
    let st: Stats;
    try {
      st = stat(current);
    } catch {
      return false;
    }
    if (!st.isDirectory() || !ownedByMeOrRoot(st.uid)) return false;
    if ((st.mode & 0o022) !== 0) {
      if (child === undefined) return false;
      // An ancestor: a sticky directory (`/tmp`) lets no other writer rename or
      // remove an entry it does not own, so it is trusted when the entry on the
      // path is owned by this user or root. macOS keeps some system folders
      // group-writable by `admin`.
      const stickyOk = (st.mode & S_ISVTX) !== 0 && ownedByMeOrRoot(child.uid);
      const adminOk =
        (st.mode & 0o002) === 0 && platform === "darwin" && st.gid === DARWIN_ADMIN_GID;
      if (!stickyOk && !adminOk) return false;
    }
    const parent = dirname(current);
    if (parent === current || current === parse(current).root) return true;
    child = st;
    current = parent;
  }
}

/** Every directory from `dir` up to the root is owned by this user or root.
 *  `dir` itself is writable by nobody else. An ancestor may be writable by
 *  others only when it is sticky (`/tmp`) and the next directory down is owned
 *  by this user or root, or, on macOS, group-writable by `admin`.
 *  On Windows, walks the ancestor chain with `lstat` to reject missing paths,
 *  non-directories, and symlinks or directory junctions. */
export function directoryChainIsTrusted(dir: string, deps: DirectoryTrustDeps = {}): boolean {
  const platform = deps.platform ?? process.platform;
  const getuid = deps.getuid ?? myUid;
  const me = platform === "win32" ? undefined : getuid();
  if (me === undefined) {
    const lstat = deps.lstat ?? lstatSync;
    let current = resolve(dir);
    // cap: one step per path segment; `dirname` reaches the root and stops.
    for (;;) {
      let st: Stats;
      try {
        st = lstat(current);
      } catch {
        return false;
      }
      if (st.isSymbolicLink() || !st.isDirectory()) return false;
      const parent = dirname(current);
      if (parent === current || current === parse(current).root) return true;
      current = parent;
    }
  }
  return checkPosixChain(dir, me, platform, deps);
}

const MISSING = "missing";

/** Why the record's own directory cannot hold it, `missing`, or undefined when it can. */
function directoryProblem(dir: string): string | undefined {
  let st;
  try {
    st = lstatSync(dir);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return MISSING;
    if (code === "ELOOP") return "a folder above it is a symbolic link loop";
    if (code === "ENOTDIR") return "a path component above it is not a directory";
    return `the folder could not be checked (${code ?? String(e)})`;
  }
  if (st.isSymbolicLink()) return "the folder is a symbolic link";
  if (!st.isDirectory()) return "the folder is not a directory";
  const me = myUid();
  if (me !== undefined && st.uid !== me) return "another user owns the folder";
  if (!directoryChainIsTrusted(dir))
    return "the folder or one above it can be changed by another user";
  return undefined;
}

/** Check the deepest existing ancestor before `mkdirSync` creates missing folders. */
function existingAncestorProblem(dir: string): string | undefined {
  const me = process.platform === "win32" ? undefined : myUid();
  let current = resolve(dir);
  // cap: one step per path segment; `dirname` reaches the root and stops.
  for (;;) {
    let st: Stats;
    try {
      st = lstatSync(current);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        const parent = dirname(current);
        if (parent === current || current === parse(current).root) return undefined;
        current = parent;
        continue;
      }
      if (code === "ELOOP") return "a folder above it is a symbolic link loop";
      if (code === "ENOTDIR") return "a path component above it is not a directory";
      return `the folder could not be checked (${code ?? String(e)})`;
    }
    if (st.isSymbolicLink()) {
      if (me === undefined) return "a folder above it is a symbolic link";
      if (st.uid !== me && st.uid !== 0) return "a folder above it can be changed by another user";
      const parent = dirname(current);
      if (parent !== current && !checkPosixChain(parent, me, process.platform, {}, st.uid))
        return "a folder above it can be changed by another user";
      return checkPosixChain(current, me, process.platform, {}, me)
        ? undefined
        : "a folder above it can be changed by another user";
    }
    if (!st.isDirectory()) return "a path component above it is not a directory";
    if (me === undefined) {
      return directoryChainIsTrusted(current)
        ? undefined
        : "a folder above it is a symbolic link or not a directory";
    }
    return checkPosixChain(current, me, process.platform, {}, me)
      ? undefined
      : "a folder above it can be changed by another user";
  }
}

/** Read the bytes, or say why the file is not used. Never throws. */
function readFile(
  path: string,
): { file: CheckedFile | null } | { reason: SetupRecordIgnored; detail: string } {
  const dirWhy = directoryProblem(dirname(path));
  if (dirWhy === MISSING) return { file: null };
  if (dirWhy) return { reason: "untrusted-directory", detail: dirWhy };
  try {
    return { file: readCheckedFile(path, SETUP_RECORD_MAX_BYTES) };
  } catch (e) {
    if (e instanceof ConfigWriteError && e.refusal !== "not-written")
      return { reason: e.refusal, detail: e.reason };
    return { reason: "unreadable", detail: e instanceof Error ? e.message : String(e) };
  }
}

/** Parse checked bytes into a record, or say why it is not used. The mode check
 *  is POSIX only: Node reports 0o666 for every writable file on Windows. */
export function decodeSetupRecord(
  file: CheckedFile,
  platform: NodeJS.Platform = process.platform,
): SetupRecordRead {
  if (file.bytes.length > SETUP_RECORD_MAX_BYTES)
    return {
      state: "ignored",
      reason: "too-large",
      detail: `it is larger than ${SETUP_RECORD_MAX_BYTES} bytes`,
    };
  if (platform !== "win32" && (file.mode & 0o077) !== 0)
    return {
      state: "ignored",
      reason: "permissions",
      detail: `the file mode is ${(file.mode & 0o777).toString(8)}, not 600`,
    };
  let raw: unknown;
  try {
    raw = JSON.parse(file.bytes.toString("utf8"));
  } catch (e) {
    return { state: "ignored", reason: "malformed", detail: (e as Error).message };
  }
  const checked = checkSetupRecord(raw);
  if (checked.ok) return { state: "ok", record: checked.record };
  return { state: "ignored", reason: checked.reason, detail: checked.detail };
}

/** Read the record at `path`. A missing file is `absent`; a file that fails any
 *  check is `ignored` with the reason, and the caller starts from facts only. */
export function readSetupRecord(path: string): SetupRecordRead {
  const read = readFile(path);
  if ("reason" in read) return { state: "ignored", reason: read.reason, detail: read.detail };
  return read.file === null ? { state: "absent" } : decodeSetupRecord(read.file);
}

/** Create the record's directory at 0700 when it is missing, then check it. */
function ensureDirectory(dir: string): void {
  const existingWhy = directoryProblem(dir);
  if (existingWhy === undefined) return;
  if (existingWhy !== MISSING) throw new SetupRecordWriteError("untrusted-directory", existingWhy);
  const parentWhy = existingAncestorProblem(dir);
  if (parentWhy) throw new SetupRecordWriteError("untrusted-directory", parentWhy);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch (e) {
    throw new SetupRecordWriteError(
      "io",
      `the folder could not be created (${(e as Error).message})`,
    );
  }
  const why = directoryProblem(dir);
  if (why === MISSING) throw new SetupRecordWriteError("io", "the folder could not be created");
  if (why) throw new SetupRecordWriteError("untrusted-directory", why);
}

/** `<file>.browxai-bak-YYYYMMDD-HHMMSS`, with `-N` for the Nth attempt after the
 *  first: the name the app's writer uses, so one prune rule covers both. */
export function setupBackupName(file: string, date: Date, attempt = 0): string {
  const iso = date.toISOString();
  const stamp = `${iso.slice(0, 10).replaceAll("-", "")}-${iso.slice(11, 19).replaceAll(":", "")}`;
  return `${file}${BACKUP_INFIX}${stamp}${attempt > 0 ? `-${attempt}` : ""}`;
}

const backupPattern = (file: string) =>
  new RegExp(
    `^${file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.browxai-bak-\\d{8}-\\d{6}(-[1-9]\\d*)?$`,
  );

/** Backup names of `file` among `names` beyond the newest three, oldest first.
 *  Names that do not match the writers' own pattern are never pruned. */
export function setupBackupsToPrune(names: readonly string[], file: string): string[] {
  const re = backupPattern(file);
  const ours = names.filter((n) => re.test(n)).sort();
  return ours.slice(0, Math.max(0, ours.length - SETUP_RECORD_BACKUPS_KEPT));
}

/** Copy the bytes being replaced to a new 0600 backup, then prune old backups. */
function backUp(path: string, bytes: Buffer, now: Date): void {
  const dir = dirname(path);
  const file = basename(path);
  let written = false;
  for (let attempt = 0; attempt < 10 && !written; attempt++) {
    const backupPath = join(dir, setupBackupName(file, now, attempt));
    let fd: number;
    try {
      fd = openSync(
        backupPath,
        fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | NOFOLLOW,
        0o600,
      );
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw new SetupRecordWriteError(
        "io",
        `the backup could not be made (${(e as Error).message})`,
      );
    }
    try {
      let offset = 0;
      // cap: each write moves `offset` forward until the buffer is out.
      while (offset < bytes.length) offset += writeSync(fd, bytes, offset, bytes.length - offset);
      fsyncSync(fd);
    } catch (e) {
      try {
        closeSync(fd);
      } catch {
        /* preserve the write error and still remove the partial backup */
      }
      rmSync(backupPath, { force: true });
      throw new SetupRecordWriteError(
        "io",
        `the backup could not be written (${(e as Error).message})`,
      );
    }
    try {
      closeSync(fd);
    } catch (e) {
      rmSync(backupPath, { force: true });
      throw new SetupRecordWriteError(
        "io",
        `the backup could not be closed (${(e as Error).message})`,
      );
    }
    written = true;
  }
  if (!written) throw new SetupRecordWriteError("io", "no free backup name");
  try {
    for (const old of setupBackupsToPrune(readdirSync(dir), file))
      rmSync(join(dir, old), { force: true });
  } catch (e) {
    throw new SetupRecordWriteError(
      "io",
      `old backups could not be pruned (${(e as Error).message})`,
    );
  }
}

/** The record to merge into, or null when the file is absent or is to be
 *  replaced. Throws for a file that must stay as it is. */
function baseFor(file: CheckedFile | null, platform?: NodeJS.Platform): SetupRecord | null {
  if (file === null) return null;
  const decoded = decodeSetupRecord(file, platform);
  if (decoded.state === "ok") return decoded.record;
  if (decoded.state === "ignored" && decoded.reason === "unsupported-version")
    throw new SetupRecordWriteError("unsupported-version", decoded.detail);
  return null;
}

export interface WriteSetupRecordOptions {
  readonly platform?: NodeJS.Platform;
  readonly rename?: (from: string, to: string) => void;
  readonly sleepSync?: (ms: number) => void;
}

/**
 * Apply `update` to the record at `path` and write it. Returns the record as
 * written. Throws `SetupRecordWriteError` and leaves the file as it was when a
 * rule refuses the write.
 */
export function writeSetupRecord(
  path: string,
  update: SetupRecordUpdate,
  now: Date = new Date(),
  opts: WriteSetupRecordOptions = {},
): SetupRecord {
  ensureDirectory(dirname(path));
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const read = readFile(path);
    if ("reason" in read) throw new SetupRecordWriteError(read.reason, read.detail);
    const before = read.file;
    const base = baseFor(before, opts.platform);
    const merged = mergeSetupRecord(base, update);
    const checked = checkSetupRecord(merged);
    if (!checked.ok) throw new SetupRecordWriteError("invalid", checked.detail);
    const data = Buffer.from(JSON.stringify(checked.record, null, 2) + "\n", "utf8");
    if (data.length > SETUP_RECORD_MAX_BYTES)
      throw new SetupRecordWriteError("too-large", "the new record is over 64 KB");
    if (before !== null && base === null) backUp(path, before.bytes, now);
    let tmp: string;
    try {
      tmp = writeTemp(path, data);
    } catch (e) {
      throw new SetupRecordWriteError(
        "io",
        `the new record could not be written (${(e as Error).message})`,
      );
    }
    try {
      // Another writer replaced the file since it was read: merge again on top of it.
      const again = readFile(path);
      if ("reason" in again) throw new SetupRecordWriteError(again.reason, again.detail);
      if (!sameBytes(again.file?.bytes ?? null, before?.bytes ?? null)) continue;
      renameSyncWithRetry(tmp, path, {
        platform: opts.platform,
        rename: opts.rename ?? renameSync,
        sleepSync: opts.sleepSync,
      });
    } catch (e) {
      if (e instanceof SetupRecordWriteError) throw e;
      throw new SetupRecordWriteError(
        "io",
        `the record could not be replaced (${(e as Error).message})`,
      );
    } finally {
      rmSync(tmp, { force: true });
    }
    syncDirectory(dirname(path));
    return checked.record;
  }
  throw new SetupRecordWriteError("changing", "the record kept changing while it was written");
}
