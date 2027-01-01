// The one write path for `<workspace>/config.json`.
//
// The file has more than one writer: every running browxai server (the daemon and
// each stdio server a client started) and the Browxai.app settings pane. So a
// write never puts the server's in-memory copy on disk. It re-reads the file,
// applies one edit to what it read, and replaces the file atomically:
//
// - the file must be a regular file owned by this user, not a symlink, at most
//   8 MB, and is read through a descriptor opened with O_NOFOLLOW and checked
//   again with fstat (the same rules the app's Swift writer applies);
// - a file that does not parse, or fails the store's shape check, is refused and
//   left as it is: the in-memory state never replaces a broken file;
// - unknown keys at every level survive, because the edit works on the parsed
//   file, not on the store's typed view of it;
// - the new bytes go to a 0600 temp file in the same directory (O_EXCL,
//   O_NOFOLLOW), are synced, and replace the file with rename(2) only if the file
//   still holds the bytes the edit was based on. Otherwise the edit runs again on
//   the new contents, a bounded number of times.
//
// Nothing here changes what a running server enforces. The caller decides what
// its in-memory copy holds; this module only writes the file.
//
// The checked read, the temp file and the directory sync are exported for the
// CLI's setup record writer (src/setup/), which follows the same rules with its
// own size cap.

import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { renameSyncWithRetry } from "./win32-fs.js";

/** Largest config file a write reads, as the app's writer caps it. */
export const MAX_CONFIG_FILE_BYTES = 8 * 1024 * 1024;

/** Infix of the temp file a write creates next to the file:
 *  `.<file><infix><hex>`. Workspace protection covers the pattern. */
export const CONFIG_TEMP_INFIX = ".browxai-tmp-";

/** How many times an edit is re-applied when the file changes under it. */
const MAX_ATTEMPTS = 3;

/** Why a checked read refused a file, for a caller that treats the cases apart.
 *  `not-written` covers every refusal that is not about the file read. */
export type FileRefusal =
  "symlink" | "not-regular" | "other-owner" | "too-large" | "unreadable" | "not-written";

/** A write that left the file as it was. `reason` says why, for the caller's refusal. */
export class ConfigWriteError extends Error {
  readonly code = "config-not-written";
  constructor(
    readonly path: string,
    readonly reason: string,
    readonly refusal: FileRefusal = "not-written",
  ) {
    super(`config: ${path} was not written: ${reason}. The file was left as it is.`);
    this.name = "ConfigWriteError";
  }
}

const NOFOLLOW = typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;

function errnoCode(e: unknown): string | undefined {
  return (e as NodeJS.ErrnoException | undefined)?.code;
}

/** True when the platform has user ids and `uid` is not this process's. */
function ownedByOther(uid: number): boolean {
  const me = process.getuid?.();
  return me !== undefined && uid !== me;
}

/** A file read through the descriptor that was checked: its bytes and mode bits. */
export interface CheckedFile {
  readonly bytes: Buffer;
  readonly mode: number;
}

/** The file's bytes and mode, or null when there is no file. Throws
 *  `ConfigWriteError` for a symlink, anything but a regular file, another owner,
 *  or a file over `maxBytes`. The owner and size checks run on the descriptor
 *  the bytes are read through (O_NOFOLLOW, fstat). */
export function readCheckedFile(path: string, maxBytes: number): CheckedFile | null {
  let st;
  try {
    st = lstatSync(path);
  } catch (e) {
    if (errnoCode(e) === "ENOENT") return null;
    const why = `it could not be checked (${errnoCode(e) ?? String(e)})`;
    throw new ConfigWriteError(path, why, "unreadable");
  }
  if (st.isSymbolicLink()) throw new ConfigWriteError(path, "it is a symbolic link", "symlink");
  if (!st.isFile()) throw new ConfigWriteError(path, "it is not a regular file", "not-regular");
  if (st.nlink > 1) throw new ConfigWriteError(path, "it has multiple hard links", "not-regular");
  let fd: number;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | NOFOLLOW | (fsConstants.O_NONBLOCK ?? 0));
  } catch (e) {
    const why = `it could not be opened (${errnoCode(e) ?? String(e)})`;
    throw new ConfigWriteError(path, why, errnoCode(e) === "ELOOP" ? "symlink" : "unreadable");
  }
  const tooLarge = () =>
    new ConfigWriteError(path, `it is larger than ${maxBytes} bytes`, "too-large");
  try {
    const opened = fstatSync(fd);
    if (NOFOLLOW === 0 && (opened.dev !== st.dev || opened.ino !== st.ino))
      throw new ConfigWriteError(path, "it changed while it was being opened", "symlink");
    if (!opened.isFile())
      throw new ConfigWriteError(path, "it is not a regular file", "not-regular");
    if (opened.nlink > 1)
      throw new ConfigWriteError(path, "it has multiple hard links", "not-regular");
    if (ownedByOther(opened.uid))
      throw new ConfigWriteError(path, "another user owns it", "other-owner");
    if (opened.size > maxBytes) throw tooLarge();
    const chunks: Buffer[] = [];
    let total = 0;
    // cap: stops at end of file or one read past the size cap.
    for (;;) {
      const chunk = Buffer.alloc(64 * 1024);
      const n = readSync(fd, chunk, 0, chunk.length, null);
      if (n === 0) break;
      total += n;
      if (total > maxBytes) throw tooLarge();
      chunks.push(chunk.subarray(0, n));
    }
    return { bytes: Buffer.concat(chunks, total), mode: opened.mode & 0o7777 };
  } finally {
    closeSync(fd);
  }
}

/** The file's bytes, or null when there is no file. Throws `ConfigWriteError`
 *  for a symlink, anything but a regular file, another owner, or a file over the cap. */
export function readConfigBytes(path: string): Buffer | null {
  return readCheckedFile(path, MAX_CONFIG_FILE_BYTES)?.bytes ?? null;
}

/** Parse the bytes read for a write. A file that does not parse, or that `check`
 *  rejects, is refused: the write never replaces a file it cannot read. */
function parseForWrite(
  path: string,
  bytes: Buffer | null,
  check: (raw: unknown) => void,
): Record<string, unknown> {
  if (bytes === null) return {};
  let raw: unknown;
  try {
    raw = JSON.parse(bytes.toString("utf8"));
  } catch (e) {
    throw new ConfigWriteError(
      path,
      `it is malformed (${e instanceof Error ? e.message : String(e)}); fix or remove it`,
    );
  }
  try {
    check(raw);
  } catch (e) {
    throw new ConfigWriteError(
      path,
      `it is malformed (${e instanceof Error ? e.message : String(e)}); fix or remove it`,
    );
  }
  return raw as Record<string, unknown>;
}

/** Write `data` to a new 0600 temp file next to `path` and sync it. Returns its path. */
export function writeTemp(path: string, data: Buffer): string {
  const tmp = join(
    dirname(path),
    `.${basename(path)}${CONFIG_TEMP_INFIX}${randomBytes(16).toString("hex")}`,
  );
  const fd = openSync(
    tmp,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | NOFOLLOW,
    0o600,
  );
  let closed = false;
  try {
    let offset = 0;
    // cap: each write moves `offset` forward until the buffer is out.
    while (offset < data.length) offset += writeSync(fd, data, offset, data.length - offset);
    fsyncSync(fd);
    closed = true;
    closeSync(fd);
  } catch (e) {
    if (!closed) {
      try {
        closeSync(fd);
      } catch {
        /* best effort: preserve original error and still remove temp file */
      }
    }
    try {
      rmSync(tmp, { force: true });
    } catch {
      /* best effort: preserve original error */
    }
    throw e;
  }
  return tmp;
}

const DIR_OPEN_FLAGS =
  fsConstants.O_RDONLY | (fsConstants.O_DIRECTORY ?? 0) | (fsConstants.O_NONBLOCK ?? 0);

/** Flush the directory entry after a rename. Some platforms cannot open a
 *  directory for this; the rename itself already happened. */
export function syncDirectory(dir: string): void {
  let fd: number | undefined;
  try {
    fd = openSync(dir, DIR_OPEN_FLAGS);
    fsyncSync(fd);
  } catch {
    /* best effort */
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function sameBytes(a: Buffer | null, b: Buffer | null): boolean {
  if (a === null || b === null) return a === b;
  return a.equals(b);
}

export interface EditConfigFileOptions {
  readonly platform?: NodeJS.Platform;
  readonly rename?: (from: string, to: string) => void;
  readonly sleepSync?: (ms: number) => void;
}

/**
 * Re-read `path`, apply `edit` to the parsed file and replace it atomically.
 * `check` is the shape check a file must pass to be edited (it throws on a bad
 * file). Throws `ConfigWriteError` when the file is left as it was.
 */
export function editConfigFile(
  path: string,
  check: (raw: unknown) => void,
  edit: (file: Record<string, unknown>) => void,
  opts: EditConfigFileOptions = {},
): void {
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const before = readConfigBytes(path);
    const file = parseForWrite(path, before, check);
    edit(file);
    const serialized = JSON.stringify(file, null, 2) + "\n";
    if (Buffer.byteLength(serialized, "utf8") > MAX_CONFIG_FILE_BYTES) {
      throw new ConfigWriteError(
        path,
        `it is larger than ${MAX_CONFIG_FILE_BYTES} bytes`,
        "too-large",
      );
    }
    const data = Buffer.from(serialized, "utf8");
    let tmp: string;
    try {
      tmp = writeTemp(path, data);
    } catch (e) {
      throw new ConfigWriteError(
        path,
        `the new contents could not be written (${errnoCode(e) ?? String(e)})`,
      );
    }
    let renamed = false;
    try {
      // Another writer may have replaced the file since it was read. Its edit
      // wins the race; this one is applied again on top of it.
      if (!sameBytes(readConfigBytes(path), before)) continue;
      renameSyncWithRetry(tmp, path, {
        platform: opts.platform,
        rename: opts.rename ?? renameSync,
        sleepSync: opts.sleepSync,
      });
      renamed = true;
    } catch (e) {
      if (e instanceof ConfigWriteError) throw e;
      throw new ConfigWriteError(path, `it could not be replaced (${errnoCode(e) ?? String(e)})`);
    } finally {
      if (!renamed) rmSync(tmp, { force: true });
    }
    syncDirectory(dirname(path));
    return;
  }
  throw new ConfigWriteError(path, "it kept changing while it was being written; try again");
}
