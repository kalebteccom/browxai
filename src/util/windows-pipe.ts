// Hardened Windows named-pipe naming, strict path validation, and owner-only
// D:P SDDL builders/validators (RFC 0028 sections 5.1, 5.2, and 12.1).
//
// Mirrors `helpers/desktop/crates/backend-windows/src/pipe.rs` verbatim so
// TypeScript tests on Linux/macOS and Rust/Win32 code on Windows enforce the
// exact same SID-hash + 128-bit nonce format and protected `D:P` DACL rules.

import type { ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";

/** Local Windows named-pipe prefix required on every hardened pipe path. */
export const WINDOWS_PIPE_PREFIX = "\\\\.\\pipe\\";

/** Supported roles for hardened browxai Windows named pipes. */
export const WINDOWS_PIPE_ROLES = ["daemon", "operator", "desktop"] as const;
export type WindowsPipeRole = (typeof WINDOWS_PIPE_ROLES)[number];

/** First 16 lowercase hex chars of SHA-256(canonical_user_sid). */
export const PIPE_SID_HASH_HEX_LEN = 16;

/** 128 random bits encoded as 32 lowercase hex chars. */
export const PIPE_NONCE_HEX_LEN = 32;

const MAX_PIPE_LEAF_LEN = 240;
const HEX_16_RE = /^[0-9a-f]{16}$/;
const HEX_32_RE = /^[0-9a-f]{32}$/;

/** True for any Windows named-pipe spelling (`\\.\pipe\name` or `//./pipe/name`). */
export function isPipePath(path: string): boolean {
  return /^(\\\\|\/\/)[.?][\\/]pipe[\\/]/i.test(path);
}

const MAX_SID_LEN = 256;
const MAX_SID_PARTS = 18;
const MAX_SID_AUTHORITY = 0xffff_ffff_ffffn;
const MAX_SID_SUBAUTH = 0xffff_ffffn;
const CANONICAL_DECIMAL_RE = /^(?:0|[1-9][0-9]*)$/;

/** Strict validation for string-form Windows SIDs (`S-1-<authority>-<subauth>...`). */
export function isValidWindowsSid(sid: string): boolean {
  if (sid.length > MAX_SID_LEN) return false;
  const parts = sid.split("-");
  if (parts.length < 4 || parts.length > MAX_SID_PARTS) return false;
  if (parts[0] !== "S" && parts[0] !== "s") return false;
  if (parts[1] !== "1") return false;
  for (let i = 2; i < parts.length; i += 1) {
    const seg = parts[i] ?? "";
    if (seg.length === 0 || seg.length > 15 || !CANONICAL_DECIMAL_RE.test(seg)) return false;
    const val = BigInt(seg);
    const max = i === 2 ? MAX_SID_AUTHORITY : MAX_SID_SUBAUTH;
    if (val > max) return false;
  }
  return true;
}

/** Return the trimmed uppercase canonical Windows SID or throw on invalid syntax. */
export function canonicalWindowsSid(sid: string): string {
  const trimmed = sid.trim();
  if (!isValidWindowsSid(trimmed)) {
    throw new Error("invalid Windows SID");
  }
  return trimmed.toUpperCase();
}

/** First 16 lowercase hex chars (8 bytes) of `SHA-256(canonical_user_sid)`. */
export function sidHashForWindowsPipe(userSid: string): string {
  const canonical = canonicalWindowsSid(userSid);
  return createHash("sha256").update(canonical, "utf8").digest().subarray(0, 8).toString("hex");
}

/** True when `nonce` is exactly 32 lowercase hex characters (128 random bits). */
export function isValidPipeNonce(nonce: string): boolean {
  return HEX_32_RE.test(nonce);
}

/** Generate 128 cryptographically random bits as 32 lowercase hex characters. */
export function generatePipeNonce(): string {
  return randomBytes(16).toString("hex");
}

function hasControlOrNonAscii(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code >= 0x7f) return true;
  }
  return false;
}

export type PipePathValidation =
  { readonly ok: true; readonly leaf: string } | { readonly ok: false; readonly reason: string };

/**
 * Strictly validate a local Windows named-pipe path (`\\.\pipe\<leaf>`).
 * Refusal reasons never include the raw path so callers can log safely.
 */
export function validateWindowsPipePathStrict(path: string): PipePathValidation {
  if (!path.startsWith(WINDOWS_PIPE_PREFIX)) {
    return { ok: false, reason: "the Windows pipe path must start with the local pipe prefix" };
  }
  const leaf = path.slice(WINDOWS_PIPE_PREFIX.length);
  if (leaf.length === 0) {
    return { ok: false, reason: "the Windows pipe name is empty" };
  }
  if (leaf.length > MAX_PIPE_LEAF_LEN) {
    return { ok: false, reason: "the Windows pipe name exceeds the length cap" };
  }
  if (hasControlOrNonAscii(leaf)) {
    return { ok: false, reason: "the Windows pipe name contains non-ASCII or control characters" };
  }
  if (leaf.includes("\\") || leaf.includes("/") || leaf.includes("..")) {
    return { ok: false, reason: "the Windows pipe name contains path separators or traversal" };
  }
  return { ok: true, leaf };
}

/** Format `\\.\pipe\browxai-<role>-<sid-hash>-<nonce>` (RFC 0028 section 5.1). */
export function formatHardenedWindowsPipeName(
  role: WindowsPipeRole,
  userSid: string,
  nonce: string = generatePipeNonce(),
): string {
  if (!isValidPipeNonce(nonce)) {
    throw new Error("Windows pipe nonce must be exactly 32 lowercase hex characters");
  }
  const sidHash = sidHashForWindowsPipe(userSid);
  const pipe = `${WINDOWS_PIPE_PREFIX}browxai-${role}-${sidHash}-${nonce}`;
  const check = validateWindowsPipePathStrict(pipe);
  if (!check.ok) throw new Error(check.reason);
  return pipe;
}

export interface ParsedHardenedPipe {
  readonly role: WindowsPipeRole;
  readonly sidHash: string;
  readonly nonce: string;
}

/** Parse a hardened pipe name `\\.\pipe\browxai-<role>-<sid-hash>-<nonce>` or return null. */
export function parseHardenedWindowsPipeName(path: string): ParsedHardenedPipe | null {
  const check = validateWindowsPipePathStrict(path);
  if (!check.ok) return null;
  if (!check.leaf.startsWith("browxai-")) return null;
  const parts = check.leaf.slice("browxai-".length).split("-");
  if (parts.length !== 3) return null;
  const [roleRaw, sidHash, nonce] = parts;
  if (roleRaw !== "daemon" && roleRaw !== "operator" && roleRaw !== "desktop") return null;
  if (!sidHash || !HEX_16_RE.test(sidHash)) return null;
  if (!nonce || !HEX_32_RE.test(nonce)) return null;
  return { role: roleRaw, sidHash, nonce };
}

/** Mode distinguishing single-instance pipes from multi-instance listener pipes. */
export type PipeInstanceMode = "single" | "multi";

/** Narrowed single-instance pipe DACL rights (omits WRITE_DAC, WRITE_OWNER, DELETE, FILE_CREATE_PIPE_INSTANCE). */
export const PIPE_SINGLE_INSTANCE_ACCESS_SDDL = "0x0012019b";

/** Narrowed multi-instance pipe DACL rights (omits WRITE_DAC, WRITE_OWNER, DELETE). */
export const PIPE_MULTI_INSTANCE_ACCESS_SDDL = "0x0012019f";

const SINGLE_INSTANCE_RIGHTS = [PIPE_SINGLE_INSTANCE_ACCESS_SDDL, "0x12019b"] as const;
const MULTI_INSTANCE_RIGHTS = [PIPE_MULTI_INSTANCE_ACCESS_SDDL, "0x12019f", "FRFW"] as const;

/** Build strict protected DACL SDDL for NTFS files/dirs: `D:P(A;;GA;;;<sid>)` (never `D:PAI`). */
export function buildUserOnlySddl(userSid: string): string {
  const canonical = canonicalWindowsSid(userSid);
  return `D:P(A;;GA;;;${canonical})`;
}

/** Build explicit owner + protected DACL SDDL for NTFS files/dirs: `O:<sid>D:P(A;;GA;;;<sid>)`. */
export function buildOwnerAndDaclSddl(userSid: string): string {
  const canonical = canonicalWindowsSid(userSid);
  return `O:${canonical}D:P(A;;GA;;;${canonical})`;
}

/** Build explicit owner + narrowed protected DACL SDDL for named pipes. */
export function buildPipeOwnerAndDaclSddl(
  userSid: string,
  mode: PipeInstanceMode = "single",
): string {
  const canonical = canonicalWindowsSid(userSid);
  const rights =
    mode === "multi" ? PIPE_MULTI_INSTANCE_ACCESS_SDDL : PIPE_SINGLE_INSTANCE_ACCESS_SDDL;
  return `O:${canonical}D:P(A;;${rights};;;${canonical})`;
}

export type SddlValidation =
  { readonly ok: true } | { readonly ok: false; readonly reason: string };

/**
 * Verify a named-pipe SDDL string strictly uses the exact narrowed owner-only
 * `D:P` rights for `mode`:
 * - `"single"`: strictly `0x0012019b` (rejects `0x0012019f` / `FRFW`)
 * - `"multi"`: strictly `0x0012019f` / `FRFW` (rejects `0x0012019b`)
 * Always rejects `GA`, `FA`, `WRITE_DAC`, `WRITE_OWNER`, `DELETE`, `D:PAI`,
 * and any broad or secondary ACE.
 */
export function validateUserOnlyPipeSddl(
  sddl: string,
  expectedSid: string,
  mode: PipeInstanceMode,
): SddlValidation {
  let canonical: string;
  try {
    canonical = canonicalWindowsSid(expectedSid);
  } catch {
    return { ok: false, reason: "invalid expected Windows SID" };
  }
  const upper = sddl.toUpperCase();
  const allowed = mode === "multi" ? MULTI_INSTANCE_RIGHTS : SINGLE_INSTANCE_RIGHTS;
  for (const rights of allowed) {
    const dacl = `D:P(A;;${rights.toUpperCase()};;;${canonical})`;
    const owned = `O:${canonical}${dacl}`;
    if (upper === dacl || upper === owned) return { ok: true };
  }
  return {
    ok: false,
    reason: "pipe SDDL is not a strict narrowed owner-only D:P descriptor for the required mode",
  };
}

/**
 * Verify an SDDL string strictly matches narrowed pipe rights OR `D:P(A;;GA;;;<SID>)`
 * / `O:<SID>D:P(A;;GA;;;<SID>)` (rejects `D:PAI`, inherited ACEs, and any broad
 * or secondary ACE such as `WD`, `BU`, `BA`, `SY`, `AU`).
 */
export function validateUserOnlySddl(sddl: string, expectedSid: string): SddlValidation {
  if (
    validateUserOnlyPipeSddl(sddl, expectedSid, "single").ok ||
    validateUserOnlyPipeSddl(sddl, expectedSid, "multi").ok
  ) {
    return { ok: true };
  }
  let canonical: string;
  try {
    canonical = canonicalWindowsSid(expectedSid);
  } catch {
    return { ok: false, reason: "invalid expected Windows SID" };
  }
  const dacl = `D:P(A;;GA;;;${canonical})`;
  const owned = `O:${canonical}${dacl}`;
  if (sddl === dacl || sddl === owned) return { ok: true };
  return {
    ok: false,
    reason: "SDDL is not a strict protected owner-only D:P Generic All descriptor",
  };
}

/**
 * Verify an NTFS file/directory read-back SDDL string. Windows expands `GA` to
 * `FA` (`FILE_ALL_ACCESS`) on NTFS objects, so both `GA` and `FA` are accepted
 * while strictly requiring protected `D:P` (never `D:PAI`) and single owner ACE.
 */
export function validateUserOnlyFsSddl(sddl: string, expectedSid: string): SddlValidation {
  if (validateUserOnlySddl(sddl, expectedSid).ok) return { ok: true };
  let canonical: string;
  try {
    canonical = canonicalWindowsSid(expectedSid);
  } catch {
    return { ok: false, reason: "invalid expected Windows SID" };
  }
  const daclFa = `D:P(A;;FA;;;${canonical})`;
  const ownedFa = `O:${canonical}${daclFa}`;
  if (sddl === daclFa || sddl === ownedFa) return { ok: true };
  return {
    ok: false,
    reason: "NTFS SDDL is not a strict protected owner-only D:P descriptor",
  };
}

/**
 * Redact a Windows named-pipe path for logs and error strings: emits only role
 * plus an 8-hex digest (never the raw pipe name, nonce, or SID).
 */
export function redactedWindowsPipeLabel(path: string): string {
  const parsed = parseHardenedWindowsPipeName(path);
  const digest = createHash("sha256").update(path, "utf8").digest().subarray(0, 4).toString("hex");
  return parsed ? `pipe:${parsed.role}#${digest}` : `pipe:custom#${digest}`;
}

const HELPER_SYSTEM_ENV_UPPER = new Set([
  "PATH",
  "USERPROFILE",
  "LOCALAPPDATA",
  "APPDATA",
  "TEMP",
  "TMP",
  "SYSTEMROOT",
  "COMSPEC",
  "WINDIR",
  "USERNAME",
  "USERDOMAIN",
]);

const HELPER_STRIPPED_ENV_UPPER = new Set([
  "NODE_OPTIONS",
  "BROWX_OPERATOR_SOCKET",
  "BROWX_OPERATOR_TOKEN",
  "BROWX_DESKTOP_APPS_SOURCE",
  "BROWX_DESKTOP_APPS_TEAMS",
]);

/**
 * Build a minimal scrubbed environment for spawning `browxai-desktop-helper.exe`:
 * retains only essential Windows system variables and drops secrets,
 * `NODE_OPTIONS`, and operator-channel credentials.
 */
export function scrubWindowsHelperChildEnv(
  inheritedEnv: NodeJS.ProcessEnv,
): Record<string, string> {
  const out: Record<string, string> = {};
  const seenUpper = new Set<string>();
  for (const [key, val] of Object.entries(inheritedEnv)) {
    if (val === undefined || val === "") continue;
    const upper = key.toUpperCase();
    if (HELPER_STRIPPED_ENV_UPPER.has(upper)) continue;
    if (!HELPER_SYSTEM_ENV_UPPER.has(upper)) continue;
    if (seenUpper.has(upper)) continue;
    seenUpper.add(upper);
    out[key] = val;
  }
  return out;
}

/** Terminate a spawned helper child and clean up its staged temp directory.
 *  When a real OS child is still running on Windows, waits for `exit`/`close`
 *  before removing the staged `.exe` image so Windows does not reject deletion
 *  with EBUSY/EPERM. */
export function killChildAndCleanup(child: ChildProcess, cleanup?: () => void): void {
  let cleaned = false;
  const runCleanup = (): void => {
    if (cleaned) return;
    cleaned = true;
    try {
      cleanup?.();
    } catch {
      /* best-effort temp staging cleanup */
    }
  };
  const alreadyExited = child.exitCode !== null || child.signalCode !== null;
  const isLiveOsChild = !alreadyExited && typeof child.pid === "number";
  if (!alreadyExited) {
    child.once("exit", runCleanup);
    child.once("close", runCleanup);
  }
  try {
    if (!child.killed && child.exitCode === null) child.kill();
  } catch {
    /* process already exited */
  }
  if (!isLiveOsChild || process.platform !== "win32") {
    runCleanup();
  }
}
