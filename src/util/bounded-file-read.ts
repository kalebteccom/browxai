// Bounded, single-descriptor regular-file reader and prototype-safe JSON reviver.
// Opening with O_RDONLY | O_NONBLOCK (and optional O_NOFOLLOW) and validating
// fstat(fd) binds type and size checks to the descriptor being read, preventing
// symlink swaps, FIFO hangs, and unbounded memory reads.

import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
} from "node:fs";

/** JSON.parse reviver that drops `__proto__` keys to prevent prototype mutation. */
export function stripProtoReviver(key: string, value: unknown): unknown {
  return key === "__proto__" ? undefined : value;
}

export interface BoundedFileReadOptions {
  /** Hard byte ceiling for the read. Must be a positive finite integer. */
  readonly maxBytes: number;
  /** Tool or subsystem label for refusal error messages. */
  readonly tool: string;
  /** When true, refuse symlinks via O_NOFOLLOW (where supported by the OS). */
  readonly noFollow?: boolean;
  /** Optional custom error factory when the file exceeds `maxBytes`. */
  readonly onTooLarge?: (sizeBytes: number) => Error;
}

const READ_CHUNK_MAX_BYTES = 1024 * 1024;

/** Read a regular file into a Buffer up to `opts.maxBytes`. Fails closed on
 *  NUL bytes, symlinks (when `noFollow` is set), non-regular files (FIFOs,
 *  directories, sockets), and files exceeding `opts.maxBytes`. */
export function readBoundedRegularFile(path: string, opts: BoundedFileReadOptions): Buffer {
  const { maxBytes, tool, noFollow = false, onTooLarge } = opts;
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new RangeError(`${tool}: maxBytes must be a positive integer (got ${String(maxBytes)})`);
  }
  if (!path || path.includes("\0")) {
    throw new Error(`${tool}: invalid file path`);
  }
  const hasNoFollow = fsConstants.O_NOFOLLOW > 0;
  if (noFollow && !hasNoFollow) {
    const st = lstatSync(path);
    if (st.isSymbolicLink()) {
      throw new Error(`${tool}: refusing to read "${path}": it is a symbolic link`);
    }
    if (!st.isFile()) {
      throw new Error(`${tool}: "${path}" is not a regular file`);
    }
  }
  const flags =
    fsConstants.O_RDONLY |
    (fsConstants.O_NONBLOCK ?? 0) |
    (noFollow && hasNoFollow ? fsConstants.O_NOFOLLOW : 0);
  let fd: number;
  try {
    fd = openSync(path, flags);
  } catch (err) {
    const code =
      err !== null && typeof err === "object" && "code" in err && typeof err.code === "string"
        ? err.code
        : undefined;
    if (noFollow && code === "ELOOP") {
      throw new Error(`${tool}: refusing to read "${path}": it is a symbolic link`);
    }
    if (code === "EISDIR") {
      throw new Error(`${tool}: "${path}" is not a regular file`);
    }
    if (process.platform === "win32" && (code === "EPERM" || code === "EACCES")) {
      let isSymlink = false;
      let isNonFile = false;
      try {
        const st = lstatSync(path);
        isSymlink = st.isSymbolicLink();
        isNonFile = !st.isFile();
      } catch {
        // Original openSync error is more accurate if lstatSync fails.
      }
      if (noFollow && isSymlink) {
        throw new Error(`${tool}: refusing to read "${path}": it is a symbolic link`);
      }
      if (isNonFile) {
        throw new Error(`${tool}: "${path}" is not a regular file`);
      }
    }
    throw err;
  }
  const tooLarge = (size: number): Error =>
    onTooLarge
      ? onTooLarge(size)
      : new Error(`${tool}: "${path}" exceeds the ${maxBytes}-byte limit`);
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) {
      throw new Error(`${tool}: "${path}" is not a regular file`);
    }
    if (info.size > maxBytes) {
      throw tooLarge(info.size);
    }
    const chunks: Buffer[] = [];
    let total = 0;
    // cap: stops at EOF or one byte past maxBytes.
    for (;;) {
      const nextChunk = Math.min(READ_CHUNK_MAX_BYTES, maxBytes + 1 - total);
      const buf = Buffer.allocUnsafe(nextChunk);
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      total += n;
      if (total > maxBytes) {
        throw tooLarge(total);
      }
      chunks.push(buf.subarray(0, n));
    }
    return Buffer.concat(chunks, total);
  } finally {
    closeSync(fd);
  }
}
