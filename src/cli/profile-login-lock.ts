// Fail-closed profile lock inspection, flag/URL/argv guards, and refusal copy
// for `browxai profile login <name> [url]`.

import * as fs from "node:fs";
import { hostname } from "node:os";
import { posix, win32 } from "node:path";
import { redactUrlForLog } from "../util/url-sanitizer.js";
import { foldAsciiCase, isWin32DriveAbsoluteDir } from "../util/win32-fs.js";
import {
  checkPid,
  PID_FILE,
  PROFILE_FILE,
  systemProbes,
  type ChromeProbes,
} from "./chrome-record.js";

const SINGLETON_LOCK_RE = /^(.*)-(\d+)$/;
const MAX_POSIX_PID = 0x7fffffff;
const WIN32_LOCKED_CODES: ReadonlySet<string> = new Set(["EBUSY", "EPERM", "EACCES"]);
const BASE_ARGS: readonly string[] = ["--no-first-run", "--no-default-browser-check"];
const STRICT_HTTP_SCHEME_RE = /^https?:\/\/[^/\\]/i;

/** Flags forbidden during manual login because they expose remote control,
 *  signal automation, bypass the OS keychain, or lower browser security. */
export const FORBIDDEN_MANUAL_LOGIN_FLAGS: readonly string[] = [
  "--enable-automation",
  "--remote-debugging-port",
  "--remote-debugging-pipe",
  "--remote-debugging-address",
  "--remote-debugging-io-pipes",
  "--remote-allow-origins",
  "--use-mock-keychain",
  "--password-store",
  "--headless",
  "--disable-blink-features",
  "--disable-web-security",
  "--disable-site-isolation-trials",
  "--no-sandbox",
  "--disable-setuid-sandbox",
  "--allow-insecure-localhost",
  "--ignore-certificate-errors",
];

const FORBIDDEN_FLAG_SET: ReadonlySet<string> = new Set(FORBIDDEN_MANUAL_LOGIN_FLAGS);

export const pathOpsFor = (platform: NodeJS.Platform): typeof posix =>
  platform === "win32" ? win32 : posix;

export function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/** True when `candidate` is an absolute path for `platform`. On `win32`,
 *  requires a drive-rooted path (`C:\...` or `C:/...`), rejecting UNC shares
 *  (`\\host\share\...`) and drive-relative paths (`\chrome.exe`, `C:foo`). */
export function isAbsoluteForPlatform(candidate: string, platform: NodeJS.Platform): boolean {
  if (platform === "win32") {
    return isWin32DriveAbsoluteDir(candidate.replace(/\//g, "\\"));
  }
  return posix.isAbsolute(candidate);
}

export function errCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | undefined)?.code;
}

export function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

const LOOSE_SCHEME_RE = /^(\s*[A-Za-z][A-Za-z0-9+.-]*:\s*[/\\]*)(.*)$/s;
const KNOWN_OPAQUE_SCHEMES: ReadonlySet<string> = new Set([
  "javascript:",
  "data:",
  "blob:",
  "file:",
  "about:",
  "chrome:",
  "mailto:",
]);

function escapeDelAndC1(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
      out += `\\u00${code.toString(16).padStart(2, "0")}`;
    } else {
      out += value.charAt(i);
    }
  }
  return out;
}

/** Quote and bound untrusted strings so ASCII/DEL/C1 control sequences cannot
 *  forge terminal output or flood logs. */
export function safeText(raw: string): string {
  const shown = raw.length > 128 ? `${raw.slice(0, 128)}…` : raw;
  return escapeDelAndC1(JSON.stringify(shown));
}

/** Redact URL credentials (including malformed scheme-bearing strings and
 *  passwords containing `/`, `\`, `?`, `#`, spaces, or `:`), query strings,
 *  and fragments, then escape control/DEL/C1 characters via `safeText`. */
export function safeUrlText(raw: string): string {
  const trimmed = raw.trim();
  try {
    const parsed = new URL(trimmed);
    if (parsed.host !== "") return safeText(redactUrlForLog(trimmed));
    return KNOWN_OPAQUE_SCHEMES.has(parsed.protocol)
      ? safeText(`${parsed.protocol}…`)
      : '"<redacted>"';
  } catch {
    // Unparseable URL string — strip credentials strictly below.
  }
  const match = LOOSE_SCHEME_RE.exec(raw);
  const prefix = match?.[1] ?? "";
  const rest = match?.[1] !== undefined && match[2] !== undefined ? match[2] : raw;
  const firstQ = rest.search(/[?#]/);
  const at = rest.lastIndexOf("@");
  if (firstQ >= 0 && at > firstQ) {
    return safeText(`${prefix}<redacted>`);
  }
  const afterUserinfo = at >= 0 ? `***@${rest.slice(at + 1)}` : rest;
  const qIdx = afterUserinfo.search(/[?#]/);
  const sanitized =
    prefix +
    (qIdx >= 0 ? `${afterUserinfo.slice(0, qIdx)}${afterUserinfo.charAt(qIdx)}…` : afterUserinfo);
  return safeText(sanitized);
}

/** Throws if any switch before `"--"` matches `FORBIDDEN_MANUAL_LOGIN_FLAGS`
 *  or the `--remote-debugging-` prefix. Normalizes leading `--`, `-`, or `/`,
 *  strips `=value`, and compares lowercased. */
export function assertNoForbiddenLoginFlags(args: readonly string[]): void {
  for (const arg of args) {
    if (arg === "--") break;
    let body: string;
    if (arg.startsWith("--")) body = arg.slice(2);
    else if (arg.startsWith("-") || arg.startsWith("/")) body = arg.slice(1);
    else continue;
    const eq = body.indexOf("=");
    const flag = `--${(eq >= 0 ? body.slice(0, eq) : body).toLowerCase()}`;
    if (FORBIDDEN_FLAG_SET.has(flag) || flag.startsWith("--remote-debugging-")) {
      throw new Error(`manual-login: refusing forbidden browser flag ${safeText(flag)}.`);
    }
  }
}

/** Strictly validate a manual-login start URL: requires explicit `http://` or
 *  `https://` authority, non-empty host, no whitespace padding, ASCII control
 *  chars, leading `"-"`, or any `@` inside the authority segment. */
export function parseManualLoginUrl(raw: string): string | undefined {
  if (!raw || raw.trim() !== raw || raw.startsWith("-") || hasControlChars(raw)) return undefined;
  if (!STRICT_HTTP_SCHEME_RE.test(raw)) return undefined;
  const afterScheme = raw.slice(raw.indexOf("://") + 3);
  const authEnd = afterScheme.search(/[/?#\\]/);
  const authority = authEnd >= 0 ? afterScheme.slice(0, authEnd) : afterScheme;
  if (!authority || authority.includes("@")) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return undefined;
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) {
    return undefined;
  }
  return parsed.username !== "" || parsed.password !== "" ? undefined : parsed.href;
}

export interface BuildManualLoginArgsInput {
  readonly profileDir: string;
  readonly url?: string;
  readonly platform?: NodeJS.Platform;
}

/** Build validated browser argv for a manual login window. */
export function buildManualLoginArgs({
  profileDir,
  url,
  platform = process.platform,
}: BuildManualLoginArgsInput): string[] {
  if (
    !profileDir ||
    profileDir.startsWith("-") ||
    hasControlChars(profileDir) ||
    !isAbsoluteForPlatform(profileDir, platform)
  ) {
    throw new Error(
      `manual-login: invalid profile directory ${safeText(profileDir)}; expected an absolute path without control characters or a leading "-".`,
    );
  }
  const args = [`--user-data-dir=${profileDir}`, ...BASE_ARGS];
  if (url !== undefined) {
    const valid = parseManualLoginUrl(url);
    if (!valid) {
      throw new Error(
        `manual-login: invalid URL ${safeUrlText(url)}; expected an http:// or https:// URL without embedded credentials or control characters.`,
      );
    }
    args.push("--", valid);
  }
  assertNoForbiddenLoginFlags(args);
  return args;
}

function normalizeForCompare(target: string, platform: NodeJS.Platform): string {
  const resolved = pathOpsFor(platform).resolve(target);
  return platform === "win32" ? foldAsciiCase(resolved) : resolved;
}

function defaultPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return errCode(err) === "EPERM";
  }
}

const defaultLstatSync = (p: string): { isSymbolicLink(): boolean } => fs.lstatSync(p);
const defaultReadlinkSync = (p: string): string => fs.readlinkSync(p);
const defaultExistsSync = (p: string): boolean => fs.existsSync(p);
const defaultReadFileSync = (p: string, encoding: "utf8"): string => fs.readFileSync(p, encoding);
const defaultOpenSync = (p: string, flags: string): number => fs.openSync(p, flags);
const defaultCloseSync = (fd: number): void => fs.closeSync(fd);

export type ManualLoginLockStatus =
  | { readonly locked: false; readonly stalePid?: number }
  | { readonly locked: true; readonly kind: "local"; readonly pid?: number }
  | {
      readonly locked: true;
      readonly kind: "foreign-host";
      readonly host: string;
      readonly pid: number;
    }
  | { readonly locked: true; readonly kind: "unreadable" }
  | { readonly locked: true; readonly kind: "browxai-chrome"; readonly pid: number };

export interface ManualLoginLockDeps {
  readonly platform?: NodeJS.Platform;
  readonly host?: string;
  readonly openSync?: (path: string, flags: string) => number;
  readonly closeSync?: (fd: number) => void;
  readonly lstatSync?: (path: string) => { isSymbolicLink(): boolean };
  readonly readlinkSync?: (path: string) => string;
  readonly existsSync?: (path: string) => boolean;
  readonly readFileSync?: (path: string, encoding: "utf8") => string;
  readonly pidAlive?: (pid: number) => boolean;
  readonly chromeProbes?: ChromeProbes;
}

const UNREADABLE: ManualLoginLockStatus = { locked: true, kind: "unreadable" };

function inspectChromeRecord(
  profileDir: string,
  workspaceRoot: string,
  platform: NodeJS.Platform,
  deps: ManualLoginLockDeps,
): ManualLoginLockStatus | undefined {
  const exists = deps.existsSync ?? defaultExistsSync;
  const readFile = deps.readFileSync ?? defaultReadFileSync;
  const ops = pathOpsFor(platform);
  const pidFile = ops.join(workspaceRoot, PID_FILE);
  if (!exists(pidFile)) return undefined;
  let pidText: string;
  let recordedProfile: string;
  try {
    pidText = readFile(pidFile, "utf8").trim();
    const profileFile = ops.join(workspaceRoot, PROFILE_FILE);
    recordedProfile = exists(profileFile) ? readFile(profileFile, "utf8").trim() : "";
  } catch (err) {
    return errCode(err) === "ENOENT" ? undefined : UNREADABLE;
  }
  if (!/^\d+$/.test(pidText)) return undefined;
  const oldPid = Number(pidText);
  if (!Number.isSafeInteger(oldPid) || oldPid < 1 || oldPid > MAX_POSIX_PID) return undefined;
  const expected = recordedProfile || ops.join(workspaceRoot, "profile");
  const normalizedProfile = ops.resolve(profileDir);
  if (
    normalizeForCompare(expected, platform) !== normalizeForCompare(normalizedProfile, platform)
  ) {
    return undefined;
  }
  const check = checkPid(oldPid, normalizedProfile, deps.chromeProbes ?? systemProbes, platform);
  if (check.kind === "ours" || check.kind === "unreadable") {
    return { locked: true, kind: "browxai-chrome", pid: oldPid };
  }
  return undefined;
}

function inspectWin32Lock(profileDir: string, deps: ManualLoginLockDeps): ManualLoginLockStatus {
  const open = deps.openSync ?? defaultOpenSync;
  const close = deps.closeSync ?? defaultCloseSync;
  const lockPath = win32.join(profileDir, "lockfile");
  let fd: number;
  try {
    fd = open(lockPath, "r+");
  } catch (err) {
    const code = errCode(err);
    if (code === "ENOENT") return { locked: false };
    if (code !== undefined && WIN32_LOCKED_CODES.has(code)) {
      return { locked: true, kind: "local" };
    }
    return UNREADABLE;
  }
  try {
    close(fd);
  } catch {
    // Best-effort close; open succeeded so no exclusive lock is held.
  }
  return { locked: false };
}

function inspectPosixLock(
  profileDir: string,
  host: string,
  deps: ManualLoginLockDeps,
): ManualLoginLockStatus {
  const lstat = deps.lstatSync ?? defaultLstatSync;
  const readlink = deps.readlinkSync ?? defaultReadlinkSync;
  const alive = deps.pidAlive ?? defaultPidAlive;
  const linkPath = posix.join(profileDir, "SingletonLock");
  let target: string;
  try {
    if (!lstat(linkPath).isSymbolicLink()) return UNREADABLE;
    target = readlink(linkPath);
  } catch (err) {
    return errCode(err) === "ENOENT" ? { locked: false } : UNREADABLE;
  }
  const match = SINGLETON_LOCK_RE.exec(target);
  if (!match || !match[1] || !match[2]) return UNREADABLE;
  const lockHost = match[1];
  const pid = Number(match[2]);
  if (!Number.isSafeInteger(pid) || pid < 1 || pid > MAX_POSIX_PID) return UNREADABLE;
  if (lockHost !== host) return { locked: true, kind: "foreign-host", host: lockHost, pid };
  return alive(pid) ? { locked: true, kind: "local", pid } : { locked: false, stalePid: pid };
}

/** Fail-closed lock inspection. Checks the workspace `chrome.pid` record
 *  first (so a running `browxai chrome start` always yields `browxai-chrome`
 *  with `chrome stop` guidance), then the platform lock file via injected deps. */
export function inspectProfileLock(
  profileDir: string,
  workspaceRoot: string,
  deps: ManualLoginLockDeps = {},
): ManualLoginLockStatus {
  const platform = deps.platform ?? process.platform;
  const host = deps.host ?? hostname();
  const chromeRecord = inspectChromeRecord(profileDir, workspaceRoot, platform, deps);
  if (chromeRecord) return chromeRecord;
  if (platform === "win32") return inspectWin32Lock(profileDir, deps);
  return inspectPosixLock(profileDir, host, deps);
}

export function formatLockRefusalMessage(
  name: string,
  profileDir: string,
  status: Extract<ManualLoginLockStatus, { readonly locked: true }>,
): string {
  const head = `Profile ${safeText(name)} (${safeText(profileDir)})`;
  if (status.kind === "browxai-chrome") {
    return (
      `${head} is in use by browxai Chrome (pid ${status.pid}). ` +
      "Run `browxai chrome stop`, then run this command again. No browser was launched.\n"
    );
  }
  if (status.kind === "foreign-host") {
    return (
      `${head} has a lock from another host (${safeText(status.host)}, pid ${status.pid}). ` +
      "Quit that browser on the other host (or verify the lock is stale before removing SingletonLock), " +
      "then run this command again. No browser was launched.\n"
    );
  }
  if (status.kind === "unreadable") {
    return (
      `${head} has an unreadable lock entry, so browxai refused to open it. ` +
      "Check permissions and make sure no browser is using this profile before removing a stale lock. " +
      "No browser was launched.\n"
    );
  }
  const holder = status.pid !== undefined ? `a browser (pid ${status.pid})` : "another browser";
  return (
    `${head} is already open in ${holder}. One browser can hold a profile at a time: ` +
    "quit that browser (or close the browxai session on it), then run this command again. " +
    "No browser was launched.\n"
  );
}
