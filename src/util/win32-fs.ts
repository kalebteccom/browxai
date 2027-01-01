// Windows filesystem, path, and environment primitives.
//
// Pure leaf utility (node:fs + node:path only) so core modules across util/,
// session/, setup/, cli/, and plugin/ can share retry-safe atomic file
// operations, case-insensitive env lookups, tilde expansion, and path-prefix
// containment checks with zero behavior change on macOS and Linux.

import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
} from "node:fs";
import { win32 } from "node:path";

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
  const rawMaxAttempts = opts.maxAttempts ?? DEFAULT_RENAME_ATTEMPTS;
  const maxAttempts = Number.isFinite(rawMaxAttempts)
    ? Math.max(1, Math.floor(rawMaxAttempts))
    : DEFAULT_RENAME_ATTEMPTS;
  const rawBaseDelay = opts.baseDelayMs ?? DEFAULT_RENAME_BASE_DELAY_MS;
  const baseDelayMs = Number.isFinite(rawBaseDelay)
    ? Math.max(0, rawBaseDelay)
    : DEFAULT_RENAME_BASE_DELAY_MS;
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
 * Expand a leading `~` or `~/...` against `home`. On Windows (`win32`), also
 * expands `~\...`. On POSIX (`darwin`, `linux`), `~\...` is left untouched
 * because backslash is a literal filename character.
 */
export function expandTilde(
  raw: string,
  home: string,
  platform: NodeJS.Platform = process.platform,
): string {
  return platform === "win32"
    ? raw.replace(/^~(?=$|[\\/])/, home)
    : raw.replace(/^~(?=$|\/)/, home);
}

/**
 * Length-preserving ASCII-only case fold for Windows lexical path comparisons.
 * Avoids Unicode case-folding drift such as U+212A (Kelvin sign) -> "k" or
 * U+0130 expanding from 1 to 2 UTF-16 code units.
 */
export function foldAsciiCase(value: string): string {
  return value.replace(/[A-Z]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) + 32));
}

/**
 * True when `candidate` equals `root` or sits inside `root`. Handles trailing
 * root separators (such as `/` or `C:\`). On POSIX (`darwin` and `linux`),
 * compares strictly exact; on `win32`, folds ASCII case only.
 */
export function isSameOrWithinPath(
  candidate: string,
  root: string,
  platform: NodeJS.Platform = process.platform,
  pathSep?: string,
): boolean {
  const effectiveSep = pathSep ?? (platform === "win32" ? "\\" : "/");
  const normalize = (p: string): string => {
    if (platform !== "win32") return p;
    const unified = pathSep === undefined ? p.replace(/\//g, "\\") : p;
    return foldAsciiCase(unified);
  };
  const normRoot = normalize(root);
  const normCandidate = normalize(candidate);
  if (normCandidate === normRoot) return true;
  const prefix = normRoot.endsWith(effectiveSep) ? normRoot : normRoot + effectiveSep;
  return normCandidate.startsWith(prefix);
}

/** Windows reserved DOS device names (case-insensitive, bare or followed by
 *  optional spaces and a dot/colon, e.g. `CON`, `CONIN$`, `CONOUT$`,
 *  `NUL.txt`, `COM1 `, `AUX::$DATA`). */
const WIN32_RESERVED_DEVICE_RE =
  /^(?:CON|CONIN\$|CONOUT\$|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\s*[.:]|$)/i;

/** True when `name` is a Windows reserved DOS device name (`CON`, `PRN`, `AUX`,
 *  `NUL`, `COM1`-`COM9`, `LPT1`-`LPT9`, bare or with an extension) or ends in a
 *  trailing dot or space (which Windows silently strips and aliases). */
export function isWindowsReservedOrTrailingDotSpace(name: string): boolean {
  return /[. ]$/.test(name) || WIN32_RESERVED_DEVICE_RE.test(name);
}

/**
 * On `win32`, check every path segment of `candidate` inside `workspaceRoot`
 * for Windows NTFS naming hazards that alias protected workspace files or open
 * DOS devices:
 * - NTFS alternate data streams (`:` after any drive prefix)
 * - trailing dots or spaces (`item.json.` / `item.json ` open `item.json`)
 * - Windows reserved device names (`CON`, `CONIN$`, `CONOUT$`, `PRN`, `AUX`,
 *   `NUL`, `COM1`-`COM9`, `LPT1`-`LPT9`, with or without extensions)
 * - 8.3 short-name tilde segments (`~`, e.g. `SAMPLE~1.TXT`)
 *
 * On POSIX (`darwin`, `linux`), these NTFS/DOS rules do not apply and existing
 * legacy names such as `con` / `aux` / `nul` remain valid. Inspects only the
 * workspace-relative tail so an ancestor directory of `workspaceRoot` itself
 * (e.g. `C:\Users\RUNNER~1\AppData\Local\Temp`) is never falsely rejected.
 * Returns the first violation description, or null.
 */
export function unsafeWorkspaceSegmentReason(
  workspaceRoot: string,
  candidate: string,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (platform !== "win32") return null;
  const normRoot = workspaceRoot.replace(/[\\/]+$/, "");
  const effectiveSep = "\\";
  const toCmp = (p: string): string => foldAsciiCase(p.replace(/\//g, "\\"));
  const cmpRoot = toCmp(normRoot);
  const cmpCand = toCmp(candidate);
  if (cmpCand === cmpRoot) return null;
  const rootPrefix = cmpRoot.endsWith(effectiveSep) ? cmpRoot : cmpRoot + effectiveSep;
  const rel = cmpCand.startsWith(rootPrefix)
    ? candidate.slice(rootPrefix.length)
    : /^[A-Za-z]:/.test(candidate)
      ? candidate.slice(2)
      : candidate;
  for (const seg of rel.split(/[\\/]/)) {
    if (!seg || seg === "." || seg === "..") continue;
    if (seg.includes(":")) return "an NTFS alternate data stream (':')";
    if (/[. ]$/.test(seg)) return "a trailing dot or space";
    if (WIN32_RESERVED_DEVICE_RE.test(seg)) return "a Windows reserved device name";
    if (seg.includes("~")) return "an 8.3 short-name tilde ('~')";
  }
  return null;
}

/** Throw when any workspace-relative segment of `candidate` triggers
 *  `unsafeWorkspaceSegmentReason`. */
export function assertSafeWorkspaceSegments(
  workspaceRoot: string,
  candidate: string,
  tool: string,
  platform: NodeJS.Platform = process.platform,
): void {
  const reason = unsafeWorkspaceSegmentReason(workspaceRoot, candidate, platform);
  if (reason) {
    throw new Error(
      `${tool}: refusing unsafe workspace path "${candidate}": contains ${reason}. ` +
        "Pick a plain workspace path without ':', trailing dots/spaces, or reserved device names.",
    );
  }
}

/** True when `value` contains an ASCII control character (0x00..0x1f or 0x7f). */
function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/** A drive-rooted absolute Windows directory with no reserved characters. */
const SYSTEM_ROOT_RE = /^[A-Za-z]:\\[^<>:"|?*\\/\r\n]+(?:\\[^<>:"|?*\\/\r\n]+)*$/;

const DEFAULT_WINDOWS_SYSTEM_ROOT = "C:\\Windows";

/** A System32-relative tool path: plain names joined by backslashes. */
const SYSTEM32_REL_PATH_RE = /^[A-Za-z0-9_.-]+(?:\\[A-Za-z0-9_.-]+)*$/;

/**
 * Resolve the Windows directory from `SystemRoot`, or `WINDIR` when
 * `SystemRoot` is unset (both looked up case-insensitively). The value must be
 * a drive-rooted absolute path with no `.` or `..` segment, no control
 * character and no reserved character. Anything else, including a UNC share or
 * a relative path, falls back to `C:\Windows`.
 */
export function resolveWindowsSystemRoot(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const raw = getEnvValue(env, "SystemRoot", "win32") ?? getEnvValue(env, "WINDIR", "win32") ?? "";
  const normalized = raw.trim().replace(/\//g, "\\").replace(/\\+$/, "");
  const segments = normalized.split("\\");
  if (
    SYSTEM_ROOT_RE.test(normalized) &&
    !hasControlChar(normalized) &&
    !segments.includes("..") &&
    !segments.includes(".")
  ) {
    return normalized;
  }
  return DEFAULT_WINDOWS_SYSTEM_ROOT;
}

/**
 * Absolute path of a Windows system tool under `<SystemRoot>\System32`, for
 * example `windowsSystemToolPath("taskkill.exe")`. Spawning a bare tool name
 * lets Windows search the current directory before `PATH`, so every System32
 * tool browxai runs goes through this one resolver. `relativeSystem32Path`
 * is a fixed string in source; a value with `..`, a drive or a separator other
 * than a backslash throws.
 */
export function windowsSystemToolPath(
  relativeSystem32Path: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  if (
    !SYSTEM32_REL_PATH_RE.test(relativeSystem32Path) ||
    relativeSystem32Path.split("\\").some((part) => part === "." || part === "..")
  ) {
    throw new Error("windowsSystemToolPath: expected a plain System32-relative path");
  }
  return `${resolveWindowsSystemRoot(env)}\\System32\\${relativeSystem32Path}`;
}

/** Absolute path of Windows PowerShell 5.1. Never a bare `powershell.exe`. */
export function resolveWindowsPowerShellPath(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  return windowsSystemToolPath("WindowsPowerShell\\v1.0\\powershell.exe", env);
}

/** Characters that cmd.exe interprets as command separators, grouping,
 *  redirections, environment expansion, escapes, or quote breakers. Control
 *  characters (including CR, LF, NUL) are rejected by `hasControlChar`, and
 *  trailing backslashes (which escape closing quotes) are rejected as well. */
const CMD_UNSAFE_CHARS = /[&|<>^%!"()]/;

/** Why `value` cannot be passed safely through `cmd.exe`, or undefined if safe. */
function cmdUnsafeReason(value: string): string | undefined {
  if (hasControlChar(value)) return "control character";
  if (CMD_UNSAFE_CHARS.test(value)) return "shell metacharacter";
  if (value.endsWith("\\")) return "trailing backslash";
  return undefined;
}

/** True when `value` contains no cmd.exe shell metacharacters, control chars,
 *  or trailing backslashes that would escape a closing quote. */
export function isSafeCmdArg(value: string): boolean {
  return cmdUnsafeReason(value) === undefined;
}

function quoteCmdToken(token: string): string {
  return /\s|[,;=]/.test(token) || token.length === 0 ? `"${token}"` : token;
}

export interface Win32SpawnSpec {
  readonly command: string;
  readonly args: readonly string[];
  readonly windowsVerbatimArguments?: boolean;
}

/**
 * Wrap a `.cmd` or `.bat` shim invocation in `%SystemRoot%\System32\cmd.exe /d /s /c`
 * so Node 22+ does not throw `EINVAL` (CVE-2024-27980), while strictly refusing any
 * path or argument containing cmd.exe metacharacters, control characters, or trailing
 * backslashes (never echoing argument values, which may contain secrets/TOTP seeds).
 */
export function buildSafeCmdShimSpawn(
  shimPath: string,
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
): Win32SpawnSpec {
  const shimReason = cmdUnsafeReason(shimPath);
  if (shimReason !== undefined) {
    throw new Error(`refusing to run unsafe Windows command shim path (${shimReason})`);
  }
  for (let index = 0; index < args.length; index++) {
    const reason = cmdUnsafeReason(args[index]!);
    if (reason !== undefined) {
      throw new Error(`refusing to pass ${reason} in argument #${index} to Windows command shim`);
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

/** Standard npm/pnpm `cmd-shim` invocation pattern targeting a JS entrypoint
 *  relative to `%dp0%` or `%~dp0` with forwarded `%*` arguments. */
const NPM_CMD_SHIM_SCRIPT_RE =
  /(?:"%_prog%"|"(?:%dp0%|%~dp0)[\\/]node\.exe"|\bnode(?:\.exe)?)\s+"(?:%dp0%|%~dp0)[\\/]([^"\r\n]+\.(?:js|cjs|mjs))"\s+%\*/i;

const MAX_SHIM_BYTES = 16 * 1024;

export interface UnwrapNpmCmdShimDeps {
  readonly execPath?: string;
  readonly exists?: (path: string) => boolean;
  readonly readFile?: (path: string) => string;
}

/**
 * Attempt to unwrap an npm/pnpm `.cmd` shim (such as `bw.cmd`) directly into
 * `{ command: node.exe, args: [<script.js>, ...args] }` so no `cmd.exe` shell
 * is invoked at all. Returns undefined when the file is not a recognizable
 * Node JS shim or the target script does not exist.
 */
function readShimBounded(path: string): string | undefined {
  let fd: number;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0));
  } catch {
    return undefined;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > MAX_SHIM_BYTES) return undefined;
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const remaining = MAX_SHIM_BYTES + 1 - total;
      const buf = Buffer.allocUnsafe(remaining);
      const n = readSync(fd, buf, 0, remaining, null);
      if (n === 0) break;
      total += n;
      if (total > MAX_SHIM_BYTES) return undefined;
      chunks.push(buf.subarray(0, n));
    }
    return Buffer.concat(chunks, total).toString("utf8");
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

export function unwrapNpmCmdShim(
  shimPath: string,
  args: readonly string[],
  deps: UnwrapNpmCmdShimDeps = {},
): Win32SpawnSpec | undefined {
  const exists = deps.exists ?? existsSync;
  const execPath = deps.execPath ?? process.execPath;
  let content: string | undefined;
  if (deps.readFile) {
    try {
      content = deps.readFile(shimPath);
    } catch {
      return undefined;
    }
  } else {
    content = readShimBounded(shimPath);
  }
  if (content === undefined || Buffer.byteLength(content, "utf8") > MAX_SHIM_BYTES) {
    return undefined;
  }
  const match = NPM_CMD_SHIM_SCRIPT_RE.exec(content);
  if (!match) return undefined;
  const relScript = match[1]!.replace(/\//g, "\\");
  if (!relScript || hasControlChar(relScript) || relScript.includes("%")) return undefined;
  const shimDir = win32.dirname(shimPath);
  const scriptPath = win32.resolve(shimDir, relScript);
  if (!isWin32DriveAbsoluteDir(scriptPath) || !exists(scriptPath)) return undefined;
  const bundledNode = win32.join(shimDir, "node.exe");
  const nodeExe = exists(bundledNode) ? bundledNode : execPath;
  return { command: nodeExe, args: [scriptPath, ...args] };
}

/** Drive-rooted absolute Windows path (`C:\...`), rejecting relative dirs,
 *  drive-relative paths (`C:foo`), and UNC shares (`\\server\share`). */
const WIN32_DRIVE_ABSOLUTE_RE = /^[A-Za-z]:\\/;

/** True when `dir` is a drive-rooted absolute Windows path (`^[A-Za-z]:\\`). */
export function isWin32DriveAbsoluteDir(dir: string): boolean {
  return win32.isAbsolute(dir) && WIN32_DRIVE_ABSOLUTE_RE.test(dir);
}

/**
 * Search Windows `PATH` directories (semicolon-delimited) for the first
 * existing file matching `baseName` with one of `extensions` (in order).
 * Skips relative, empty, drive-relative, and UNC entries.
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
    if (!dir || !isWin32DriveAbsoluteDir(dir)) continue;
    for (const ext of extensions) {
      const candidate = win32.join(dir, `${baseName}${ext}`);
      if (exists(candidate)) return candidate;
    }
  }
  return undefined;
}
