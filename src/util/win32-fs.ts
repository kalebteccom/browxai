// Windows filesystem, path, and environment primitives.
//
// Pure leaf utility (node:fs + node:path only) so core modules across util/,
// session/, setup/, cli/, and plugin/ can share retry-safe atomic file
// operations, case-insensitive env lookups, tilde expansion, and path-prefix
// containment checks with zero behavior change on macOS and Linux.

import { existsSync, renameSync, rmSync } from "node:fs";
import { sep, win32 } from "node:path";

/** Errno codes Windows returns transiently when Defender, Search Indexer, or a
 *  sync client holds a brief handle on a target file or directory. */
const TRANSIENT_WIN32_RENAME_CODES: ReadonlySet<string> = new Set(["EPERM", "EBUSY", "EACCES"]);

const DEFAULT_RENAME_ATTEMPTS = 5;
const DEFAULT_RENAME_BASE_DELAY_MS = 25;
const DEFAULT_RM_MAX_RETRIES = 5;
const DEFAULT_RM_RETRY_DELAY_MS = 100;

/** Synchronous sleep without busy-spinning, used only between bounded Windows
 *  retry attempts (total <= 250 ms by default). */
function defaultSleepSync(ms: number): void {
  if (ms <= 0) return;
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      /* fallback when SharedArrayBuffer is unavailable */
    }
  }
}

function errnoCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | undefined)?.code;
}

export interface RenameRetryOptions {
  readonly platform?: NodeJS.Platform;
  readonly rename?: (from: string, to: string) => void;
  readonly sleepSync?: (ms: number) => void;
  readonly maxAttempts?: number;
  readonly baseDelayMs?: number;
}

/**
 * Atomic `renameSync` with bounded retry/backoff on Windows for transient
 * `EPERM` / `EBUSY` / `EACCES` errors. On macOS and Linux this calls
 * `renameSync` directly once with no retry or delay.
 */
export function renameSyncWithRetry(from: string, to: string, opts: RenameRetryOptions = {}): void {
  const platform = opts.platform ?? process.platform;
  const rename = opts.rename ?? renameSync;
  if (platform !== "win32") {
    rename(from, to);
    return;
  }
  const maxAttempts = Math.max(1, opts.maxAttempts ?? DEFAULT_RENAME_ATTEMPTS);
  const baseDelayMs = Math.max(0, opts.baseDelayMs ?? DEFAULT_RENAME_BASE_DELAY_MS);
  const sleep = opts.sleepSync ?? defaultSleepSync;

  // cap: bounded by maxAttempts (default 5).
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      rename(from, to);
      return;
    } catch (err) {
      const code = errnoCode(err);
      if (attempt === maxAttempts || !code || !TRANSIENT_WIN32_RENAME_CODES.has(code)) {
        throw err;
      }
      sleep(baseDelayMs * attempt);
    }
  }
}

export interface RmRetryOptions {
  readonly recursive?: boolean;
  readonly force?: boolean;
  readonly platform?: NodeJS.Platform;
  readonly rm?: typeof rmSync;
}

/**
 * `rmSync` that configures Node's built-in retry/backoff options on Windows to
 * absorb transient `EBUSY` / `EPERM` / `ENOTEMPTY` races right after child exit
 * or tree copies. On macOS and Linux this forwards directly without retries.
 */
export function rmSyncWithRetry(target: string, opts: RmRetryOptions = {}): void {
  const platform = opts.platform ?? process.platform;
  const rm = opts.rm ?? rmSync;
  const recursive = opts.recursive ?? true;
  const force = opts.force ?? true;
  if (platform === "win32") {
    rm(target, {
      recursive,
      force,
      maxRetries: DEFAULT_RM_MAX_RETRIES,
      retryDelay: DEFAULT_RM_RETRY_DELAY_MS,
    });
    return;
  }
  rm(target, { recursive, force });
}

/**
 * Look up an environment variable name. On Windows, plain-object copies of
 * `process.env` lose Node's case-insensitive Proxy (`Path` vs `PATH`,
 * `ProgramFiles` vs `PROGRAMFILES`), so this falls back to a case-insensitive
 * scan on `win32`. On macOS and Linux it performs an exact key lookup.
 */
export function getEnvValue(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (env[key] !== undefined) return env[key];
  if (platform !== "win32") return undefined;
  const lower = key.toLowerCase();
  for (const k of Object.keys(env)) {
    if (k.toLowerCase() === lower) return env[k];
  }
  return undefined;
}

/**
 * Return a shallow copy of `env` with `dir` prepended to the PATH variable.
 * On Windows, updates the existing `Path`/`PATH` key in place (avoiding
 * duplicate keys that confuse child processes) and joins with `;`.
 */
export function prependEnvPath(
  env: Readonly<Record<string, string | undefined>>,
  dir: string,
  platform: NodeJS.Platform = process.platform,
): Record<string, string | undefined> {
  const next: Record<string, string | undefined> = { ...env };
  const delim = platform === "win32" ? ";" : ":";
  let pathKey = platform === "win32" ? "Path" : "PATH";
  if (platform === "win32") {
    const existing = Object.keys(next).find((k) => k.toLowerCase() === "path");
    if (existing) pathKey = existing;
  }
  const current = next[pathKey];
  next[pathKey] = current ? `${dir}${delim}${current}` : dir;
  return next;
}

/**
 * Expand a leading `~`, `~/...`, or `~\...` against `home`.
 */
export function expandTilde(raw: string, home: string): string {
  return raw.replace(/^~(?=$|[\\/])/, home);
}

/**
 * True when `candidate` equals `root` or sits inside `root`. Handles trailing
 * root separators (such as `/` or `C:\`) and folds case on case-insensitive
 * default filesystems (`darwin` and `win32`).
 */
export function isSameOrWithinPath(
  candidate: string,
  root: string,
  platform: NodeJS.Platform = process.platform,
  pathSep?: string,
): boolean {
  const effectiveSep = pathSep ?? (platform === "win32" ? "\\" : sep);
  const normalize = (p: string): string => {
    const unified = platform === "win32" && pathSep === undefined ? p.replace(/\//g, "\\") : p;
    return platform === "darwin" || platform === "win32" ? unified.toLowerCase() : unified;
  };
  const normRoot = normalize(root);
  const normCandidate = normalize(candidate);
  if (normCandidate === normRoot) return true;
  const prefix = normRoot.endsWith(effectiveSep) ? normRoot : normRoot + effectiveSep;
  return normCandidate.startsWith(prefix);
}

/** True when `value` contains an ASCII control character (0x00..0x1f or 0x7f). */
function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/** Validated `%SystemRoot%` pattern: drive root + safe path characters only. */
const SYSTEM_ROOT_RE = /^[A-Za-z]:\\[^"<>|?*]*$/;

/**
 * Resolve `%SystemRoot%` (case-insensitive on Windows), validating it against
 * path traversal, control characters, and UNC/invalid paths before falling back
 * to `C:\Windows`.
 */
export function resolveWindowsSystemRoot(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const raw = getEnvValue(env, "SystemRoot", "win32")?.trim();
  if (raw && SYSTEM_ROOT_RE.test(raw) && !hasControlChar(raw) && !raw.split("\\").includes("..")) {
    const trimmed = raw.replace(/\\+$/, "");
    if (trimmed.length >= 2) return trimmed;
  }
  return "C:\\Windows";
}

/**
 * Resolve a Windows system executable under `%SystemRoot%\System32\...` so
 * libuv never searches `cwd` before `PATH` (preventing CWD binary hijacking).
 */
export function windowsSystemToolPath(
  relativeSystem32Path: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  return win32.join(resolveWindowsSystemRoot(env), "System32", relativeSystem32Path);
}

/** Characters that cmd.exe interprets as command separators, redirections,
 *  environment expansion, escapes, or quote breakers. Control characters
 *  (including CR, LF, NUL) are rejected by `hasControlChar`. */
const CMD_UNSAFE_CHARS = /[&|<>^%!"]/;

/** True when `value` contains no cmd.exe shell metacharacters or control chars. */
export function isSafeCmdArg(value: string): boolean {
  return !CMD_UNSAFE_CHARS.test(value) && !hasControlChar(value);
}

function quoteCmdToken(token: string): string {
  return /\s/.test(token) || token.length === 0 ? `"${token}"` : token;
}

export interface Win32SpawnSpec {
  readonly command: string;
  readonly args: readonly string[];
  readonly windowsVerbatimArguments?: boolean;
}

/**
 * Wrap a `.cmd` or `.bat` shim invocation in `%SystemRoot%\System32\cmd.exe /d /s /c`
 * so Node 22+ does not throw `EINVAL` (CVE-2024-27980), while strictly refusing any
 * path or argument containing cmd.exe metacharacters (zero shell injection surface).
 */
export function buildSafeCmdShimSpawn(
  shimPath: string,
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
): Win32SpawnSpec {
  if (!isSafeCmdArg(shimPath)) {
    throw new Error(`refusing to run unsafe Windows command shim path: "${shimPath}"`);
  }
  for (const arg of args) {
    if (!isSafeCmdArg(arg)) {
      throw new Error(
        `refusing to pass shell metacharacters to Windows command shim: "${arg.slice(0, 64)}"`,
      );
    }
  }
  const cmdExe = windowsSystemToolPath("cmd.exe", env);
  const inner = [quoteCmdToken(shimPath), ...args.map(quoteCmdToken)].join(" ");
  return {
    command: cmdExe,
    args: ["/d", "/s", "/c", `"${inner}"`],
    windowsVerbatimArguments: true,
  };
}

/**
 * Search Windows `PATH` directories (semicolon-delimited) for the first
 * existing file matching `baseName` with one of `extensions` (in order).
 */
export function findOnWin32Path(
  baseName: string,
  extensions: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
  exists: (path: string) => boolean = existsSync,
): string | undefined {
  const pathVal = getEnvValue(env, "PATH", "win32") ?? "";
  for (const rawDir of pathVal.split(";")) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, "$1");
    if (!dir) continue;
    for (const ext of extensions) {
      const candidate = win32.join(dir, `${baseName}${ext}`);
      if (exists(candidate)) return candidate;
    }
  }
  return undefined;
}
