// At-rest key files (see util/at-rest.ts): where the environment names them,
// how they are checked, and how they are read.
//
// A key file must be a regular file (checked before it is opened, and opened
// non-blocking, so a FIFO cannot hang the process), owned by this user, with
// no group or other permission bits, in a directory others cannot write
// (unless it is sticky, as /tmp is). On Windows, System32 `icacls.exe` and
// `whoami.exe` verify that read/write access on the key file is restricted to
// the current user, Administrators, and SYSTEM, and that the parent directory
// grants no write rights to untrusted principals. Nothing here prints key bytes.

import { createHash } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
  type Stats,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute } from "node:path";
import {
  clampTimeout,
  defaultExecWindowsTool,
  isTrustedWindowsPrincipal,
  isValidWindowsAclPath,
  parseIcaclsOutput,
  resolveCurrentWindowsIdentity,
  verifyWindowsPathAcl,
  type ParsedIcaclsAce,
  type TrustedPrincipalPolicy,
  type WindowsAclDeps,
  type WindowsAclIdentity,
} from "./windows-acl.js";
import { expandTilde, windowsSystemToolPath } from "./win32-fs.js";

export const AT_REST_KEY_FILE_ENV = "BROWX_AT_REST_KEY_FILE";
export const AT_REST_OLD_KEY_FILES_ENV = "BROWX_AT_REST_OLD_KEY_FILES";

/** Bytes of the key id: a SHA-256 prefix of the key. */
export const KEY_ID_BYTES = 8;
const KEY_BYTES = 32;
const MAX_KEY_FILE_BYTES = 1024;
// A canonical 32-byte (256-bit) base64 key has 42 full 6-bit chars (252 bits),
// a 43rd char carrying the remaining 4 bits with 2 zero padding bits
// ([AEIMQUYcgkosw048]), and a single `=` pad.
const BASE64_KEY = /^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/;
const NONBLOCK = typeof fsConstants.O_NONBLOCK === "number" ? fsConstants.O_NONBLOCK : 0;

export type AtRestErrorCode =
  | "key-config"
  | "key-missing"
  | "unknown-key"
  | "unsupported-version"
  | "truncated"
  | "auth-failed"
  | "plaintext-refused";

export class AtRestError extends Error {
  constructor(
    readonly code: AtRestErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "AtRestError";
  }
}

export interface AtRestKey {
  /** Hex SHA-256 prefix of the key. Safe to print. */
  readonly id: string;
  readonly key: Buffer;
}

export interface AtRestKeyring {
  /** The key new files are written with, or null when only old keys are set. */
  readonly current: AtRestKey | null;
  readonly byId: ReadonlyMap<string, AtRestKey>;
}

export interface KeyFileDeps {
  readonly platform?: NodeJS.Platform;
  readonly uid?: () => number | undefined;
  readonly home?: string;
  readonly statSync?: (path: string) => Stats;
  readonly windowsAcl?: WindowsAclDeps;
}

const WIN32_PRIVATE_FILE_POLICY: TrustedPrincipalPolicy = {
  sids: new Set([
    "S-1-5-32-544", // BUILTIN\Administrators
    "S-1-5-18", // NT AUTHORITY\SYSTEM
  ]),
  names: new Set(["builtin\\administrators", "nt authority\\system"]),
};

interface WinAclState {
  identity?: WindowsAclIdentity;
  readonly sidCache: Map<string, string | undefined>;
}

function resolveWinIdentity(deps: KeyFileDeps, state: WinAclState): WindowsAclIdentity {
  if (state.identity) return state.identity;
  const identity = resolveCurrentWindowsIdentity(deps.windowsAcl);
  if (!identity) {
    throw configError(
      "could not determine current Windows user SID to verify key file NTFS ACL (whoami.exe failed)",
    );
  }
  state.identity = identity;
  return identity;
}

function aceGrantsAnyAccess(ace: ParsedIcaclsAce): boolean {
  return !ace.isDeny && ace.rights.some((r) => r !== "N");
}

/** Verify a Windows key file's NTFS ACL via System32 `icacls.exe`, failing
 *  closed unless every read/write grant belongs to the current user,
 *  BUILTIN\Administrators, or NT AUTHORITY\SYSTEM. */
function checkWindowsKeyFileAcl(path: string, deps: KeyFileDeps, state: WinAclState): void {
  if (!isValidWindowsAclPath(path)) {
    throw configError(`the key file path ${path} is invalid for NTFS ACL inspection`);
  }
  const aclDeps = deps.windowsAcl ?? {};
  const identity = resolveWinIdentity(deps, state);
  const execTool = aclDeps.execTool ?? defaultExecWindowsTool;
  let stdout: string;
  try {
    stdout = execTool(windowsSystemToolPath("icacls.exe", aclDeps.env ?? process.env), [path], {
      encoding: "utf8",
      timeout: clampTimeout(aclDeps.timeoutMs),
      windowsHide: true,
    });
  } catch {
    throw configError(
      `the key file ${path} NTFS ACL could not be checked (icacls.exe failed or timed out)`,
    );
  }
  const parsed = parseIcaclsOutput(stdout, path);
  if (!parsed.ok) {
    throw configError(`the key file ${path} NTFS ACL could not be parsed (${parsed.code})`);
  }
  for (const ace of parsed.aces) {
    if (
      aceGrantsAnyAccess(ace) &&
      !isTrustedWindowsPrincipal(
        ace.principal,
        identity,
        aclDeps,
        state.sidCache,
        WIN32_PRIVATE_FILE_POLICY,
      )
    ) {
      throw configError(
        `the key file ${path} grants access to another principal on NTFS. Restrict its ACL to your user, BUILTIN\\Administrators, and NT AUTHORITY\\SYSTEM`,
      );
    }
  }
}

function checkWindowsKeyDirAcl(dir: string, deps: KeyFileDeps, state: WinAclState): void {
  const aclDeps = deps.windowsAcl ?? {};
  const identity = resolveWinIdentity(deps, state);
  const checked = verifyWindowsPathAcl(
    dir,
    `the key file's directory ${dir}`,
    aclDeps,
    identity,
    state.sidCache,
  );
  if (!checked.ok) throw configError(checked.reason);
}

function keyIdOf(key: Buffer): string {
  return createHash("sha256")
    .update("browx-at-rest-key-id\0")
    .update(key)
    .digest()
    .subarray(0, KEY_ID_BYTES)
    .toString("hex");
}

function configError(why: string): AtRestError {
  return new AtRestError(
    "key-config",
    `at-rest encryption: ${why}. Saved logins and profile snapshots are neither read nor written until it is fixed.`,
  );
}

function errno(e: unknown): string {
  return (e as NodeJS.ErrnoException | undefined)?.code ?? "error";
}

function modeText(mode: number): string {
  return mode.toString(8).padStart(4, "0");
}

/** Throws unless `st` is a regular file that only its owner, this user, can
 *  read or write (via POSIX mode/uid on Unix, or System32 NTFS ACL inspection
 *  on Windows). */
function checkKeyStat(st: Stats, path: string, deps: KeyFileDeps, winState: WinAclState): void {
  if (!st.isFile()) throw configError(`the key file ${path} is not a regular file`);
  if ((deps.platform ?? process.platform) === "win32") {
    checkWindowsKeyFileAcl(path, deps, winState);
  } else {
    const mode = st.mode & 0o777;
    if ((mode & 0o077) !== 0)
      throw configError(
        `the key file ${path} is open to other users (mode ${modeText(mode)}). Run chmod 600 on it`,
      );
    const me = currentUid(deps);
    if (me !== undefined && st.uid !== me)
      throw configError(`the key file ${path} belongs to another user`);
  }
  if (st.size > MAX_KEY_FILE_BYTES)
    throw configError(`the key file ${path} is larger than ${MAX_KEY_FILE_BYTES} bytes`);
}

function currentUid(deps: KeyFileDeps): number | undefined {
  return (
    deps.uid ?? (() => (typeof process.getuid === "function" ? process.getuid() : undefined))
  )();
}

/** Throws unless `dir` cannot let another user replace the key file: not
 *  world-writable (unless sticky), and not non-sticky group-writable when
 *  owned by another user. */
function checkOneKeyDir(dir: string, deps: KeyFileDeps): void {
  let st: Stats;
  try {
    st = (deps.statSync ?? statSync)(dir);
  } catch (e) {
    throw configError(`the key file's directory ${dir} could not be checked (${errno(e)})`);
  }
  const mode = st.mode & 0o7777;
  if ((mode & 0o002) !== 0 && (mode & 0o1000) === 0)
    throw configError(
      `the key file's directory ${dir} is writable by every user (mode ${modeText(mode)}), so another user could replace the key. Move the key file`,
    );
  const me = currentUid(deps);
  if ((mode & 0o020) !== 0 && (mode & 0o1000) === 0 && me !== undefined && st.uid !== me)
    throw configError(
      `the key file's directory ${dir} is group-writable and owned by another user (mode ${modeText(mode)}), so another user could replace the key. Move the key file`,
    );
}

/** Throws when the key file's directory (or its resolved real directory, when
 *  `path` traverses a symlink) lets other users replace the file. */
function checkKeyDir(path: string, deps: KeyFileDeps, winState: WinAclState): void {
  const isWin = (deps.platform ?? process.platform) === "win32";
  const dir = dirname(path);
  if (isWin) checkWindowsKeyDirAcl(dir, deps, winState);
  else checkOneKeyDir(dir, deps);
  let realDir: string;
  try {
    realDir = dirname(realpathSync(path));
  } catch (e) {
    throw configError(`the key file's directory ${dir} could not be checked (${errno(e)})`);
  }
  if (realDir !== dir) {
    if (isWin) checkWindowsKeyDirAcl(realDir, deps, winState);
    else checkOneKeyDir(realDir, deps);
  }
}

/** Open the key file only once it is known to be a regular file, and without
 *  blocking, so a FIFO or device at the path cannot hang the process. */
function openKeyFile(path: string, deps: KeyFileDeps): number {
  let st: Stats;
  try {
    st = (deps.statSync ?? statSync)(path);
  } catch (e) {
    throw configError(`the key file ${path} could not be opened (${errno(e)})`);
  }
  const winState: WinAclState = { sidCache: new Map() };
  checkKeyStat(st, path, deps, winState);
  checkKeyDir(path, deps, winState);
  let fd: number;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | NONBLOCK);
  } catch (e) {
    throw configError(`the key file ${path} could not be opened (${errno(e)})`);
  }
  try {
    // The path could have been swapped between the check and the open.
    checkKeyStat(fstatSync(fd), path, deps, winState);
  } catch (e) {
    closeSync(fd);
    throw e;
  }
  return fd;
}

/** Read one base64 32-byte key from an owner-only file. */
export function readAtRestKeyFile(path: string, deps: KeyFileDeps = {}): AtRestKey {
  const fd = openKeyFile(path, deps);
  const buf = Buffer.alloc(MAX_KEY_FILE_BYTES + 1);
  try {
    let total = 0;
    let n: number;
    // cap: stops at end of file or once the buffer is full.
    while (total < buf.length && (n = readSync(fd, buf, total, buf.length - total, null)) > 0)
      total += n;
    const text = buf.subarray(0, total).toString("utf8").trim();
    const key = Buffer.from(text, "base64");
    if (!BASE64_KEY.test(text) || key.length !== KEY_BYTES) {
      key.fill(0);
      throw configError(
        `the key file ${path} does not hold a base64 32-byte key. Make one with: openssl rand -base64 32`,
      );
    }
    return { id: keyIdOf(key), key };
  } finally {
    buf.fill(0);
    closeSync(fd);
  }
}

function keyFilePath(raw: string, envName: string, deps: KeyFileDeps): string {
  const p = expandTilde(raw, deps.home ?? homedir(), deps.platform);
  if (!isAbsolute(p)) throw configError(`${envName} must be an absolute path to a key file`);
  return p;
}

function keyFileSep(deps: KeyFileDeps): string {
  return (deps.platform ?? process.platform) === "win32" ? ";" : ":";
}

function oldEntries(env: NodeJS.ProcessEnv, deps: KeyFileDeps): string[] {
  return (env[AT_REST_OLD_KEY_FILES_ENV] ?? "")
    .split(keyFileSep(deps))
    .map((s) => s.trim())
    .filter(Boolean);
}

/** The key file paths the environment names: the current one first. Throws
 *  `AtRestError` ("key-config") for an entry that is not an absolute path. */
export function atRestKeyFilePaths(
  env: NodeJS.ProcessEnv = process.env,
  deps: KeyFileDeps = {},
): { current: string | null; old: string[] } {
  const raw = env[AT_REST_KEY_FILE_ENV]?.trim();
  const old = oldEntries(env, deps).map((p) => keyFilePath(p, AT_REST_OLD_KEY_FILES_ENV, deps));
  return { current: raw ? keyFilePath(raw, AT_REST_KEY_FILE_ENV, deps) : null, old };
}

/** Every key file the environment names, each entry parsed on its own, for the
 *  workspace's protected paths (no tool reads or overwrites a key file). An
 *  entry that is not an absolute path is listed as its tilde-expanded text, so
 *  one malformed entry never drops protection for the others; the at-rest code
 *  refuses the malformed entry on use. Never throws. */
export function atRestKeyFileList(
  env: NodeJS.ProcessEnv = process.env,
  deps: KeyFileDeps = {},
): string[] {
  const raw = env[AT_REST_KEY_FILE_ENV]?.trim();
  const entries = [...(raw ? [raw] : []), ...oldEntries(env, deps)];
  return entries.map((e) => expandTilde(e, deps.home ?? homedir(), deps.platform));
}

/** The configured keys, or null when no key file is named. Throws
 *  `AtRestError` ("key-config") when a named key file is unusable: a
 *  misconfigured key never falls back to plaintext. */
export function loadAtRestKeyring(
  env: NodeJS.ProcessEnv = process.env,
  deps: KeyFileDeps = {},
): AtRestKeyring | null {
  const paths = atRestKeyFilePaths(env, deps);
  if (!paths.current && paths.old.length === 0) return null;
  let current: AtRestKey | null = null;
  const byId = new Map<string, AtRestKey>();
  try {
    current = paths.current ? readAtRestKeyFile(paths.current, deps) : null;
    for (const p of paths.old) {
      const k = readAtRestKeyFile(p, deps);
      byId.set(k.id, k);
    }
    if (current) byId.set(current.id, current);
    return { current, byId };
  } catch (e) {
    current?.key.fill(0);
    for (const k of byId.values()) k.key.fill(0);
    throw e;
  }
}
