// Leaf symlink, directory, and post-pull descriptor verification helpers for
// `src/page/native-file-paths.ts`. Kept acyclic under `native-file-paths.ts`.

import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fchmodSync,
  fstatSync,
  lstatSync,
  openSync,
  realpathSync,
  unlinkSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { PRIVATE_FILE_MODE } from "../util/private-write.js";
import { assertWritableWorkspacePath } from "../util/workspace.js";

/** Hard file-size ceiling (50 MiB) enforced on both push and pull. */
export const NATIVE_FILE_MAX_BYTES = 50 * 1024 * 1024;

export function errnoCodeOf(err: unknown): string | undefined {
  return err !== null && typeof err === "object" && "code" in err && typeof err.code === "string"
    ? err.code
    : undefined;
}

export function isDanglingSymlink(p: string): boolean {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

export function assertNotExistingDir(absPath: string, message: string): void {
  try {
    if (lstatSync(absPath).isDirectory()) throw new Error(message);
  } catch (err) {
    if (errnoCodeOf(err) !== "ENOENT") throw err;
  }
}

/** Delete a refused pull target. A target whose parent path leaves `root`,
 *  or crosses a symbolic link under it, is left in place. */
function tryUnlinkUnderRoot(root: string, p: string): void {
  try {
    assertNoSymlinkSegmentsUnderRoot(root, dirname(p));
    unlinkSync(p);
  } catch {
    /* best-effort */
  }
}

/** Verify no existing path component strictly under `root` is a symbolic link.
 *  Fails closed when `root` cannot be resolved or `absPath` sits outside both
 *  the lexical root and its canonical realpath (e.g. macOS `/var -> /private/var`). */
export function assertNoSymlinkSegmentsUnderRoot(root: string, absPath: string): void {
  const resolvedRoot = resolve(root);
  const resolvedTarget = resolve(absPath);
  let realRoot: string;
  try {
    realRoot = realpathSync(resolvedRoot);
  } catch (err) {
    throw new Error(
      `native-file-invalid-path: cannot resolve root "${root}" (${err instanceof Error ? err.message : String(err)}).`,
    );
  }
  const relUnder = (base: string): string | null => {
    const r = relative(base, resolvedTarget);
    if (!r || r === ".") return "";
    if (r === ".." || r.startsWith(`..${sep}`) || isAbsolute(r)) return null;
    return r;
  };
  const rel = relUnder(resolvedRoot) ?? relUnder(realRoot);
  if (rel === null) {
    throw new Error(`native-file-invalid-path: path "${absPath}" is outside root "${root}".`);
  }
  if (rel === "") return;
  const segments = rel.split(sep).filter(Boolean);
  for (let i = 0; i < segments.length; i++) {
    const current = join(realRoot, ...segments.slice(0, i + 1));
    if (
      (existsSync(current) || isDanglingSymlink(current)) &&
      lstatSync(current).isSymbolicLink()
    ) {
      throw new Error(
        `native-file-symlink-refused: refusing symbolic link "${segments[i]}" inside $BROWX_WORKSPACE.`,
      );
    }
  }
}

/** Open a pulled file without following symlinks or blocking on FIFOs. */
function openPulledFd(workspaceRoot: string, absPath: string): number {
  const noFollow = fsConstants.O_NOFOLLOW > 0 ? fsConstants.O_NOFOLLOW : 0;
  if (noFollow === 0 && isDanglingSymlink(absPath)) {
    tryUnlinkUnderRoot(workspaceRoot, absPath);
    throw new Error("native-file-symlink-refused: refused symlink pulled from device.");
  }
  try {
    return openSync(absPath, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0) | noFollow);
  } catch (err) {
    const code = errnoCodeOf(err);
    if (code === "ENOENT") {
      throw new Error("app_file_pull: pulled file is missing from the workspace destination.");
    }
    if (code === "ELOOP" || (process.platform === "win32" && isDanglingSymlink(absPath))) {
      tryUnlinkUnderRoot(workspaceRoot, absPath);
      throw new Error("native-file-symlink-refused: refused symlink pulled from device.");
    }
    if (code === "EISDIR") {
      throw new Error("native-file-not-regular: pulled target is not a regular file.");
    }
    throw err;
  }
}

/** Verify a file just pulled into `$BROWX_WORKSPACE`: must not be a symlink,
 *  must be a regular file, must stay under `maxBytes`, tightens mode to 0600
 *  via fchmod on the open descriptor, and must still sit inside the writable
 *  workspace. Deletes offending files before throwing. */
export function verifyPulledLocalFile(
  workspaceRoot: string,
  absPath: string,
  maxBytes = NATIVE_FILE_MAX_BYTES,
): number {
  const fd = openPulledFd(workspaceRoot, absPath);
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new Error("native-file-not-regular: pulled target is not a regular file.");
    }
    if (st.size > maxBytes) {
      tryUnlinkUnderRoot(workspaceRoot, absPath);
      throw new Error(
        `native-file-too-large: pulled file is ${st.size} bytes, exceeding the ${maxBytes}-byte limit.`,
      );
    }
    if (process.platform !== "win32" && (st.mode & 0o7777 & ~PRIVATE_FILE_MODE) !== 0) {
      fchmodSync(fd, PRIVATE_FILE_MODE);
    }
    assertNoSymlinkSegmentsUnderRoot(workspaceRoot, absPath);
    assertWritableWorkspacePath(workspaceRoot, absPath, "app_file_pull");
    return st.size;
  } finally {
    closeSync(fd);
  }
}
