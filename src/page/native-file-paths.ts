// Confined path resolution, size caps, name sanitisation, symlink refusal, and
// per-session scratch state for native emulator/simulator file push and pull.

import { randomBytes } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  rmSync,
  unlinkSync,
} from "node:fs";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import type { NativeSessionHandle } from "../engine/native-types.js";
import {
  assertWritableWorkspacePath,
  resolveWorkspaceReadPath,
  resolveWorkspaceWritePath,
} from "../util/workspace.js";
import { sanitiseFilename } from "./downloads.js";

/** Hard file-size ceiling (50 MiB) enforced on both push and pull. */
export const NATIVE_FILE_MAX_BYTES = 50 * 1024 * 1024;

export const ANDROID_SCRATCH_BASE = "/sdcard/Download";

const SCRATCH_TOKEN_RE = /^browx-[0-9a-f]{16}$/;
const MANAGED_ANDROID_SCRATCH_DIR_RE = /^\/sdcard\/Download\/browx-[0-9a-f]{16}$/;
const SAFE_SEGMENT_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;

const IOS_MEDIA_EXTENSIONS: ReadonlySet<string> = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".heic",
  ".heif",
  ".webp",
  ".mp4",
  ".mov",
  ".m4v",
]);

export function isManagedAndroidScratchDir(dir: string): boolean {
  return MANAGED_ANDROID_SCRATCH_DIR_RE.test(dir);
}

export function isManagedScratchDirBasename(name: string): boolean {
  return SCRATCH_TOKEN_RE.test(name);
}

export function isSupportedIosMediaExtension(filePath: string): boolean {
  return IOS_MEDIA_EXTENSIONS.has(extname(filePath).toLowerCase());
}

/** Validate a confined remote relative path (no leading slash, no `..`, no
 *  backslashes, no control chars, no shell metacharacters, max 4 segments). */
export function sanitizeNativeRemoteRelativePath(raw: string): string {
  if (typeof raw !== "string") {
    throw new Error("native-file-invalid-path: remote path must be a non-empty string.");
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 200) {
    throw new Error("native-file-invalid-path: remote path must be 1 to 200 characters.");
  }
  if (trimmed.startsWith("/") || trimmed.startsWith("-") || trimmed.includes("\\")) {
    throw new Error(
      "native-file-invalid-path: remote path must be a relative path inside the confined scope.",
    );
  }
  const parts = trimmed.split("/");
  if (parts.length === 0 || parts.length > 4) {
    throw new Error(
      "native-file-invalid-path: remote path depth must be between 1 and 4 segments.",
    );
  }
  for (const part of parts) {
    if (
      !part ||
      part === "." ||
      part === ".." ||
      part.includes("..") ||
      !SAFE_SEGMENT_RE.test(part)
    ) {
      throw new Error(
        `native-file-invalid-path: invalid path segment "${part}". Use only letters, digits, '.', '_' and '-' with no '..' or leading dots.`,
      );
    }
  }
  return parts.join("/");
}

/** Produce a safe flat filename for push destinations using the shared on-disk
 *  name sanitiser, additionally replacing whitespace so remote Android/iOS paths
 *  stay strictly shell- and POSIX-safe. */
export function sanitizeNativePushName(raw: string): string {
  const disk = sanitiseFilename(raw, "disk").replace(/\s+/g, "_");
  const trimmed = disk.replace(/^[.-]+/, "");
  const fallback = trimmed && SAFE_SEGMENT_RE.test(trimmed) ? trimmed : "upload";
  return fallback;
}

/** Verify no existing path component strictly under `root` is a symbolic link.
 *  Resolves `root` with `realpathSync` first so OS-level temp symlinks (such as
 *  macOS `/var -> /private/var`) above the workspace root do not false-positive. */
export function assertNoSymlinkSegmentsUnderRoot(root: string, absPath: string): void {
  const resolvedRoot = resolve(root);
  const resolvedTarget = resolve(absPath);
  const rel = relative(resolvedRoot, resolvedTarget);
  if (!rel || rel === "." || rel.startsWith("..") || rel.includes(`..${sep}`)) return;
  let realRoot: string;
  try {
    realRoot = realpathSync(resolvedRoot);
  } catch {
    return;
  }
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

/** Resolve and validate a workspace file about to be pushed to an emulator or
 *  simulator. Rejects workspace escapes, protected profile dirs, symlinks (leaf
 *  or parent components inside the workspace), non-regular files, and files
 *  above `maxBytes`. */
export function resolveNativePushSourcePath(
  workspaceRoot: string,
  localPath: string,
  maxBytes = NATIVE_FILE_MAX_BYTES,
): { readonly absPath: string; readonly bytes: number; readonly defaultName: string } {
  if (!localPath || localPath.startsWith("-")) {
    throw new Error(
      `app_file_push: \`path\` must name a file inside $BROWX_WORKSPACE (got "${localPath}").`,
    );
  }
  const absPath = resolveWorkspaceReadPath(workspaceRoot, localPath, "app_file_push");
  assertNoSymlinkSegmentsUnderRoot(workspaceRoot, absPath);
  let st;
  try {
    st = lstatSync(absPath);
  } catch {
    throw new Error(`app_file_push: workspace file does not exist ("${localPath}").`);
  }
  if (st.isSymbolicLink()) {
    throw new Error(
      `native-file-symlink-refused: refusing to push symbolic link "${localPath}" from $BROWX_WORKSPACE.`,
    );
  }
  if (!st.isFile()) {
    throw new Error(`app_file_push: "${localPath}" is not a regular file.`);
  }
  if (st.size > maxBytes) {
    throw new Error(
      `native-file-too-large: "${localPath}" is ${st.size} bytes, exceeding the ${maxBytes}-byte limit.`,
    );
  }
  return {
    absPath,
    bytes: st.size,
    defaultName: sanitizeNativePushName(basename(absPath)),
  };
}

/** Resolve the host destination inside `$BROWX_WORKSPACE` for `app_file_pull`,
 *  sanitising the on-disk filename, refusing symlinked parents or targets, and
 *  verifying writable workspace confinement. */
export function resolveNativePullDestPath(
  workspaceRoot: string,
  sessionId: string,
  remoteName: string,
  destPath?: string,
): { readonly absPath: string; readonly relativePath: string; readonly suggestedFilename: string } {
  const safeRemote = sanitizeNativeRemoteRelativePath(remoteName);
  const base = safeRemote.split("/").pop() ?? "download";
  const suggestedFilename = sanitiseFilename(base, "disk");

  const candidate = destPath?.trim()
    ? destPath.trim()
    : join(".downloads", sessionId, suggestedFilename);

  const absPath = resolveWorkspaceWritePath(workspaceRoot, candidate, "app_file_pull");
  assertNoSymlinkSegmentsUnderRoot(workspaceRoot, absPath);
  const parent = dirname(absPath);
  // BROWX_WORKSPACE-derived via resolveWorkspaceWritePath above.
  mkdirSync(parent, { recursive: true });
  // Re-check after mkdir so a racing symlink cannot escape the workspace.
  assertNoSymlinkSegmentsUnderRoot(workspaceRoot, absPath);
  assertWritableWorkspacePath(workspaceRoot, absPath, "app_file_pull");

  const rel = relative(workspaceRoot, absPath).split(sep).join("/");
  return { absPath, relativePath: rel, suggestedFilename };
}

/** Verify a file just pulled into `$BROWX_WORKSPACE`: must not be a symlink,
 *  must be a regular file, must stay under `maxBytes`, and must still sit inside
 *  the writable workspace. Deletes offending files before throwing. */
export function verifyPulledLocalFile(
  workspaceRoot: string,
  absPath: string,
  maxBytes = NATIVE_FILE_MAX_BYTES,
): number {
  let st;
  try {
    st = lstatSync(absPath);
  } catch {
    throw new Error("app_file_pull: pulled file is missing from the workspace destination.");
  }
  if (st.isSymbolicLink()) {
    // BROWX_WORKSPACE-derived path verified by resolveWorkspaceWritePath.
    try {
      unlinkSync(absPath);
    } catch {
      /* best-effort */
    }
    throw new Error("native-file-symlink-refused: refused symlink pulled from device.");
  }
  if (!st.isFile()) {
    throw new Error("native-file-not-regular: pulled target is not a regular file.");
  }
  if (st.size > maxBytes) {
    // BROWX_WORKSPACE-derived path verified by resolveWorkspaceWritePath.
    try {
      unlinkSync(absPath);
    } catch {
      /* best-effort */
    }
    throw new Error(
      `native-file-too-large: pulled file is ${st.size} bytes, exceeding the ${maxBytes}-byte limit.`,
    );
  }
  assertNoSymlinkSegmentsUnderRoot(workspaceRoot, absPath);
  assertWritableWorkspacePath(workspaceRoot, absPath, "app_file_pull");
  return st.size;
}

function inspectExistingContainerSegment(
  current: string,
  seg: string,
  isLast: boolean,
  mode: "read" | "write",
  maxBytes: number,
): number | undefined {
  const st = lstatSync(current);
  if (st.isSymbolicLink()) {
    throw new Error(
      `native-file-symlink-refused: refusing symlink "${seg}" inside the simulator container.`,
    );
  }
  if (!isLast) {
    if (!st.isDirectory()) {
      throw new Error(
        `native-file-invalid-path: intermediate segment "${seg}" is not a directory.`,
      );
    }
    return undefined;
  }
  if (!st.isFile()) {
    throw new Error("native-file-not-regular: simulator container target is not a regular file.");
  }
  if (mode === "read" && st.size > maxBytes) {
    throw new Error(
      `native-file-too-large: simulator file is ${st.size} bytes, exceeding the ${maxBytes}-byte limit.`,
    );
  }
  return mode === "read" ? st.size : undefined;
}

/** Resolve and validate a relative path inside an iOS Simulator app data
 *  container without following ANY symlink along the path. */
export function resolveSimulatorContainerFile(
  containerRoot: string,
  relPath: string,
  mode: "read" | "write",
  maxBytes = NATIVE_FILE_MAX_BYTES,
): {
  readonly absPath: string;
  readonly safeRelPath: string;
  readonly containerRealRoot: string;
  readonly bytes?: number;
} {
  const safeRelPath = sanitizeNativeRemoteRelativePath(relPath);
  let root: string;
  try {
    root = realpathSync(containerRoot);
  } catch {
    throw new Error(
      "ios-simulator-container-missing: simulator app data container does not exist.",
    );
  }
  if (!lstatSync(root).isDirectory()) {
    throw new Error(
      "ios-simulator-container-missing: simulator app data container is not a directory.",
    );
  }

  const segments = safeRelPath.split("/");
  let current = root;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    const isLast = i === segments.length - 1;
    current = join(root, ...segments.slice(0, i + 1));

    if (existsSync(current) || isDanglingSymlink(current)) {
      const bytes = inspectExistingContainerSegment(current, seg, isLast, mode, maxBytes);
      if (bytes !== undefined) {
        return { absPath: current, safeRelPath, containerRealRoot: root, bytes };
      }
    } else if (mode === "read") {
      throw new Error(
        `native-file-not-found: "${safeRelPath}" does not exist in the simulator container.`,
      );
    } else if (!isLast) {
      // Simulator container root verified above via realpathSync + lstatSync.
      mkdirSync(join(root, ...segments.slice(0, i + 1)), { recursive: false });
    }
  }
  return { absPath: current, safeRelPath, containerRealRoot: root };
}

function isDanglingSymlink(p: string): boolean {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

/** Copy a validated workspace file into a validated simulator container path. */
export function copyIntoSimulatorContainer(srcAbsPath: string, destAbsPath: string): void {
  copyFileSync(srcAbsPath, destAbsPath);
}

/** Copy a validated simulator container file into a validated workspace path. */
export function copyFromSimulatorContainer(srcAbsPath: string, destAbsPath: string): void {
  copyFileSync(srcAbsPath, destAbsPath);
}

/** Best-effort removal of a managed iOS Simulator per-session scratch directory.
 *  Refuses symlinks on BOTH the leaf (`browx-<token>`) and its parent
 *  (`Documents`), and verifies realpath containment under `expectedContainerRoot`. */
export function removeManagedIosScratchDir(
  scratchDir: string,
  expectedContainerRoot?: string,
): void {
  const leaf = basename(scratchDir);
  if (!isManagedScratchDirBasename(leaf)) return;
  const parentDir = dirname(scratchDir);
  if (basename(parentDir) !== "Documents") return;
  try {
    const parentStat = lstatSync(parentDir);
    if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) return;
    const leafStat = lstatSync(scratchDir);
    if (leafStat.isSymbolicLink() || !leafStat.isDirectory()) return;
    const realParent = realpathSync(parentDir);
    const realLeaf = realpathSync(scratchDir);
    if (realLeaf !== join(realParent, leaf)) return;
    if (expectedContainerRoot) {
      const realExpected = realpathSync(expectedContainerRoot);
      if (realParent !== join(realExpected, "Documents")) return;
    }
    rmSync(scratchDir, { recursive: true, force: true });
  } catch {
    /* best-effort cleanup */
  }
}

// ─── Module-level WeakMap per-session scratch state ──────────────────────────

export interface NativeScratchState {
  readonly token: string;
  readonly androidScratchDir: string;
  androidScratchCreated: boolean;
  /** Verified `scratchDir -> containerRealRoot` pairs registered ONLY after
   *  `resolveSimulatorContainerFile` verifies no symlinks along the path. */
  iosScratchDirs: Map<string, string>;
  closed: boolean;
}

const scratchStates = new WeakMap<NativeSessionHandle, NativeScratchState>();

export function scratchStateFor(handle: NativeSessionHandle): NativeScratchState {
  let state = scratchStates.get(handle);
  if (!state) {
    const token = `browx-${randomBytes(8).toString("hex")}`;
    state = {
      token,
      androidScratchDir: `${ANDROID_SCRATCH_BASE}/${token}`,
      androidScratchCreated: false,
      iosScratchDirs: new Map<string, string>(),
      closed: false,
    };
    scratchStates.set(handle, state);
  }
  return state;
}
