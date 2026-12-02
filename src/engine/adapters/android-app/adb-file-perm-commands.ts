// PURE adb argv builders and parsers for runtime permissions (`pm grant` /
// `pm revoke`) and confined emulator file transfer (`push` / `pull` / `stat` /
// `run-as` app-data staging).
//
// Every command is an argv array handed to `execFile("adb", argv)` with
// device-side shell arguments routed through `shellQuote`. Scratch paths are
// strictly confined to `/sdcard/Download/browx-<16hex>(/<safe-segments>)?`,
// and `run-as` paths are strictly confined to `files/<safe-segments>`.

import { shellQuote } from "./adb-commands.js";

const SCRATCH_DIR_RE = /^\/sdcard\/Download\/browx-[0-9a-f]{16}$/;
const SCRATCH_FILE_RE =
  /^\/sdcard\/Download\/browx-[0-9a-f]{16}(?:\/[A-Za-z0-9_][A-Za-z0-9._-]{0,127}){1,4}$/;
const APP_DATA_REL_RE =
  /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}(?:\/[A-Za-z0-9_][A-Za-z0-9._-]{0,127}){0,3}$/;
const ANDROID_PERM_RE = /^android\.permission\.[A-Z0-9_]+$/;
const ANDROID_PKG_RE = /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)+$/;

function serialFlag(serial?: string): readonly string[] {
  return serial ? ["-s", serial] : [];
}

function assertValidAppId(appId: string): void {
  if (!ANDROID_PKG_RE.test(appId)) {
    throw new Error(`native-invalid-app-id: invalid Android package "${appId}".`);
  }
}

function assertValidAndroidPerm(permission: string): void {
  if (!ANDROID_PERM_RE.test(permission)) {
    throw new Error(`native-permission-not-allowed: invalid Android permission "${permission}".`);
  }
}

export function isManagedAndroidScratchDirPath(dir: string): boolean {
  return SCRATCH_DIR_RE.test(dir);
}

export function isManagedAndroidScratchFilePath(filePath: string): boolean {
  return SCRATCH_FILE_RE.test(filePath) && !filePath.includes("..");
}

function assertManagedScratchDir(dir: string): void {
  if (!isManagedAndroidScratchDirPath(dir)) {
    throw new Error(`android-file-scratch-invalid: refused unmanaged scratch dir "${dir}".`);
  }
}

function assertManagedScratchFile(filePath: string): void {
  if (!isManagedAndroidScratchFilePath(filePath)) {
    throw new Error(
      `android-file-remote-path-invalid: refused unmanaged remote path "${filePath}".`,
    );
  }
}

function assertAppDataRelPath(relPath: string): string {
  if (!APP_DATA_REL_RE.test(relPath) || relPath.includes("..")) {
    throw new Error(`native-file-invalid-path: invalid app-data relative path "${relPath}".`);
  }
  return `files/${relPath}`;
}

/** `adb -s <serial> shell pm grant <appId> <android.permission.X>`. */
export function pmGrantArgs(appId: string, permission: string, serial?: string): readonly string[] {
  assertValidAppId(appId);
  assertValidAndroidPerm(permission);
  return [...serialFlag(serial), "shell", "pm", "grant", shellQuote(appId), shellQuote(permission)];
}

/** `adb -s <serial> shell pm revoke <appId> <android.permission.X>`. */
export function pmRevokeArgs(
  appId: string,
  permission: string,
  serial?: string,
): readonly string[] {
  assertValidAppId(appId);
  assertValidAndroidPerm(permission);
  return [
    ...serialFlag(serial),
    "shell",
    "pm",
    "revoke",
    shellQuote(appId),
    shellQuote(permission),
  ];
}

/** `adb -s <serial> shell mkdir -p <scratchDir>`. Confined to managed scratch dirs. */
export function mkdirScratchArgs(scratchDir: string, serial?: string): readonly string[] {
  assertManagedScratchDir(scratchDir);
  return [...serialFlag(serial), "shell", "mkdir", "-p", shellQuote(scratchDir)];
}

/** `adb -s <serial> shell rm -rf <scratchDir>`. Confined strictly to managed scratch dirs. */
export function removeScratchArgs(scratchDir: string, serial?: string): readonly string[] {
  assertManagedScratchDir(scratchDir);
  return [...serialFlag(serial), "shell", "rm", "-rf", shellQuote(scratchDir)];
}

/** `adb -s <serial> shell rm -f <remoteFile>`. Confined to managed scratch files. */
export function removeScratchFileArgs(remoteFile: string, serial?: string): readonly string[] {
  assertManagedScratchFile(remoteFile);
  return [...serialFlag(serial), "shell", "rm", "-f", shellQuote(remoteFile)];
}

/** `adb -s <serial> push <localPath> <remoteFile>`. Host path is its own argv element. */
export function pushScratchFileArgs(
  localPath: string,
  remoteFile: string,
  serial?: string,
): readonly string[] {
  assertManagedScratchFile(remoteFile);
  return [...serialFlag(serial), "push", localPath, remoteFile];
}

/** `adb -s <serial> pull <remoteFile> <localPath>`. Confined to managed scratch files. */
export function pullScratchFileArgs(
  remoteFile: string,
  localPath: string,
  serial?: string,
): readonly string[] {
  assertManagedScratchFile(remoteFile);
  return [...serialFlag(serial), "pull", remoteFile, localPath];
}

const STAT_WALK_SCRIPT =
  'target="$1"; shift; for p in "$@"; do if [ -L "$p" ]; then echo "symbolic link:0"; exit 0; fi; done; stat -c "%F:%s" "$target"';

const RUN_AS_COPY_IN_SCRIPT =
  'src="$1"; dst="$2"; shift 2; if [ -L "$src" ]; then echo "native-file-symlink-refused:$src" >&2; exit 2; fi; for p in "$@"; do if [ -L "$p" ]; then echo "native-file-symlink-refused:$p" >&2; exit 2; fi; done; if [ -d "$dst" ]; then echo "native-file-not-regular:$dst" >&2; exit 2; fi; mkdir -p "$(dirname "$dst")" && cp "$src" "$dst"';

const RUN_AS_COPY_OUT_SCRIPT =
  'src="$1"; dst="$2"; shift 2; if [ -L "$dst" ]; then echo "native-file-symlink-refused:$dst" >&2; exit 2; fi; for p in "$@"; do if [ -L "$p" ]; then echo "native-file-symlink-refused:$p" >&2; exit 2; fi; done; cp "$src" "$dst"';

/** Build every prefix path from `rootDir` through each segment of `relPath` so
 *  a single device-side shell loop checks every intermediate component and the
 *  leaf for symlinks (`[ -L "$p" ]`). */
function androidPathPrefixes(rootDir: string, relPath: string): string[] {
  const segments = relPath.split("/").filter(Boolean);
  const prefixes = [rootDir];
  let cur = rootDir;
  for (const seg of segments) {
    cur = `${cur}/${seg}`;
    prefixes.push(cur);
  }
  return prefixes;
}

/** `adb -s <serial> shell sh -c <walk-and-stat> _ <remoteFile> <prefixes...>`
 *  to verify NO prefix under the managed scratch dir (nor the leaf) is a
 *  symlink and read the regular file size before pulling. */
export function statScratchFileArgs(remoteFile: string, serial?: string): readonly string[] {
  assertManagedScratchFile(remoteFile);
  const m = /^(\/sdcard\/Download\/browx-[0-9a-f]{16})\/(.+)$/.exec(remoteFile);
  if (!m) {
    throw new Error(`native-file-invalid-path: scratch path "${remoteFile}" is malformed.`);
  }
  const prefixes = androidPathPrefixes(m[1]!, m[2]!);
  return [
    ...serialFlag(serial),
    "shell",
    "sh",
    "-c",
    shellQuote(STAT_WALK_SCRIPT),
    "_",
    shellQuote(remoteFile),
    ...prefixes.map(shellQuote),
  ];
}

/** `adb -s <serial> shell run-as <appId> sh -c <walk-and-stat> _ files/<relPath> <prefixes...>`. */
export function runAsStatFileArgs(
  appId: string,
  relPath: string,
  serial?: string,
): readonly string[] {
  assertValidAppId(appId);
  const target = assertAppDataRelPath(relPath);
  const safeRel = target.replace(/^files\//, "");
  const prefixes = androidPathPrefixes("files", safeRel);
  return [
    ...serialFlag(serial),
    "shell",
    "run-as",
    shellQuote(appId),
    "sh",
    "-c",
    shellQuote(STAT_WALK_SCRIPT),
    "_",
    shellQuote(target),
    ...prefixes.map(shellQuote),
  ];
}

/** `adb -s <serial> shell run-as <appId> sh -c <symlink-guard-mkdir-cp> _ <stagedScratchFile> files/<relPath> <prefixes...>`.
 *  Refuses any symlink on the staged file, `files`, any intermediate directory,
 *  or the final destination before creating directories or copying. */
export function runAsCopyInArgs(
  appId: string,
  stagedScratchFile: string,
  relPath: string,
  serial?: string,
): readonly string[] {
  assertValidAppId(appId);
  assertManagedScratchFile(stagedScratchFile);
  const target = assertAppDataRelPath(relPath);
  const safeRel = target.replace(/^files\//, "");
  const prefixes = androidPathPrefixes("files", safeRel);
  return [
    ...serialFlag(serial),
    "shell",
    "run-as",
    shellQuote(appId),
    "sh",
    "-c",
    shellQuote(RUN_AS_COPY_IN_SCRIPT),
    "_",
    shellQuote(stagedScratchFile),
    shellQuote(target),
    ...prefixes.map(shellQuote),
  ];
}

/** `adb -s <serial> shell run-as <appId> sh -c <symlink-guard-cp> _ files/<relPath> <stagedScratchFile> <prefixes...>`. */
export function runAsCopyOutArgs(
  appId: string,
  relPath: string,
  stagedScratchFile: string,
  serial?: string,
): readonly string[] {
  assertValidAppId(appId);
  assertManagedScratchFile(stagedScratchFile);
  const target = assertAppDataRelPath(relPath);
  const safeRel = target.replace(/^files\//, "");
  const prefixes = androidPathPrefixes("files", safeRel);
  return [
    ...serialFlag(serial),
    "shell",
    "run-as",
    shellQuote(appId),
    "sh",
    "-c",
    shellQuote(RUN_AS_COPY_OUT_SCRIPT),
    "_",
    shellQuote(target),
    shellQuote(stagedScratchFile),
    ...prefixes.map(shellQuote),
  ];
}

export interface RemoteStatInfo {
  readonly kind: "regular" | "symlink" | "directory" | "other";
  readonly bytes: number;
}

/** Parse toybox/GNU `stat -c '%F:%s'` output (`regular file:123`, `symbolic link:10`,
 *  `regular empty file:0`, `directory:4096`). Returns null when unparseable. */
export function parseRemoteStat(stdout: string): RemoteStatInfo | null {
  const line = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.includes(":"));
  if (!line) return null;
  const idx = line.lastIndexOf(":");
  const typeText = line.slice(0, idx).trim().toLowerCase();
  const sizeText = line.slice(idx + 1).trim();
  if (!/^\d+$/.test(sizeText)) return null;
  const bytes = Number(sizeText);
  if (!Number.isSafeInteger(bytes) || bytes < 0) return null;
  if (typeText.includes("symbolic link")) return { kind: "symlink", bytes };
  if (typeText.includes("regular")) return { kind: "regular", bytes };
  if (typeText.includes("directory")) return { kind: "directory", bytes };
  return { kind: "other", bytes };
}
