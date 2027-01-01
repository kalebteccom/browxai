// Windows NTFS ACL verifier for desktop helper binaries and directories
// (RFC 0027 Slice HS4).
//
// Runs System32 `icacls.exe` (and `whoami.exe` for the current process token
// SID/account) with no shell interpolation and bounded timeouts, then verifies
// that no non-owner, non-Administrator, non-SYSTEM, non-CREATOR-OWNER
// principal holds write, modify, delete, take-ownership, or change-permissions
// rights. Fails closed on tool errors, timeouts, empty/unparseable output,
// missing current-user SID, or unresolved unknown principals.

import { execFileSync } from "node:child_process";
import { win32 } from "node:path";
import { parseWhoamiUserSid } from "./win32-acl.js";
import { foldAsciiCase, resolveWindowsPowerShellPath, windowsSystemToolPath } from "./win32-fs.js";

export { resolveWindowsPowerShellPath };

const DEFAULT_ACL_TIMEOUT_MS = 5_000;
const DEFAULT_PS_TIMEOUT_MS = 10_000;
const MIN_ACL_TIMEOUT_MS = 500;
const MAX_ACL_TIMEOUT_MS = 15_000;
const MAX_PRINCIPAL_CHARS = 256;
const WIN32_SID_RE = /^S-1-\d+(?:-\d+)+$/i;
const WIN32_DRIVE_PATH_RE = /^[A-Za-z]:[\\/]/;
const POSIX_MULTI_SEG_PATH_RE = /^\/[^\\/]+\/.+/;
const ACE_LINE_RE = /^(.+?):((?:\([^()]*\))+)$/;
const PAREN_GROUP_RE = /\(([^()]*)\)/g;
const PATH_PREFIX_RE = /^(?:[A-Za-z]:[\\/]|\\\\|\/)/;
const ENGLISH_SUCCESS_SUMMARY_RE =
  /^Successfully processed 1 files;\s*Failed processing 0 files\.?$/i;

/** Well-known Windows SIDs permitted to hold write/modify/full rights. */
export const TRUSTED_WINDOWS_WRITE_SIDS: ReadonlySet<string> = new Set([
  "S-1-5-32-544", // BUILTIN\Administrators
  "S-1-5-18", // NT AUTHORITY\SYSTEM
  "S-1-3-0", // CREATOR OWNER
]);

const TRUSTED_WINDOWS_WRITE_NAMES: ReadonlySet<string> = new Set([
  "builtin\\administrators",
  "nt authority\\system",
  "creator owner",
]);

const KNOWN_UNTRUSTED_NAMES: ReadonlySet<string> = new Set([
  "everyone",
  "\\everyone",
  "users",
  "builtin\\users",
  "authenticated users",
  "nt authority\\authenticated users",
  "interactive",
  "nt authority\\interactive",
  "guests",
  "builtin\\guests",
  "anonymous logon",
  "nt authority\\anonymous logon",
]);

const INHERIT_FLAGS: ReadonlySet<string> = new Set(["I", "OI", "CI", "IO", "NP", "ID"]);
const READ_ONLY_RIGHTS: ReadonlySet<string> = new Set([
  "N",
  "R",
  "RX",
  "RD",
  "REA",
  "RA",
  "X",
  "GR",
  "GE",
  "RC",
  "S",
  "SYNCHRONIZE",
  "NW",
  "NR",
  "NX",
]);

/** Write, modify, full, delete, change-ACL, and take-ownership tokens. */
export const WINDOWS_WRITE_RIGHTS: ReadonlySet<string> = new Set([
  "F",
  "M",
  "W",
  "D",
  "DE",
  "WDAC",
  "WO",
  "GA",
  "GW",
  "WD",
  "AD",
  "WA",
  "WEA",
  "DC",
  "MA",
  "AS",
]);

export const RESOLVE_SID_PS_SCRIPT =
  "[Console]::InputEncoding = [System.Text.Encoding]::UTF8; $n = [Console]::In.ReadToEnd().Trim(); if ($n) { ([System.Security.Principal.NTAccount]::new($n)).Translate([System.Security.Principal.SecurityIdentifier]).Value }";

export type WindowsAclRefusalCode =
  | "windows-acl-unsafe-principal"
  | "windows-acl-icacls-failed"
  | "windows-acl-parse-failed"
  | "windows-acl-empty"
  | "windows-acl-user-sid-unavailable"
  | "windows-acl-invalid-path";

export type WindowsAclCheckResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code: WindowsAclRefusalCode;
      readonly reason: string;
      readonly targetLabel: string;
    };

export interface ParsedIcaclsAce {
  readonly principal: string;
  readonly flags: readonly string[];
  readonly rights: readonly string[];
  readonly isDeny: boolean;
}

export type ParseIcaclsResult =
  | { readonly ok: true; readonly aces: readonly ParsedIcaclsAce[] }
  | { readonly ok: false; readonly code: "windows-acl-empty" | "windows-acl-parse-failed" };

export interface WindowsAclIdentity {
  readonly sid: string;
  readonly account?: string;
}

export type ExecWindowsToolFn = (
  file: string,
  args: readonly string[],
  opts: { encoding: "utf8"; timeout: number; windowsHide: true; input?: string },
) => string;

export interface WindowsAclDeps {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly execTool?: ExecWindowsToolFn;
  readonly currentUserSid?: string | (() => string | undefined);
  readonly currentUserAccount?: string;
  readonly resolvePrincipalSid?: (principal: string) => string | undefined;
  readonly timeoutMs?: number;
}

export const clampTimeout = (ms: number | undefined, fallback = DEFAULT_ACL_TIMEOUT_MS): number =>
  ms === undefined || !Number.isFinite(ms)
    ? fallback
    : Math.min(MAX_ACL_TIMEOUT_MS, Math.max(MIN_ACL_TIMEOUT_MS, Math.trunc(ms)));

const hasControlChar = (value: string): boolean => {
  for (let i = 0; i < value.length; i += 1) {
    const c = value.charCodeAt(i);
    if (c <= 0x1f || c === 0x7f) return true;
  }
  return false;
};

/** True when `targetPath` is safe to pass as the path argument to `icacls.exe`:
 *  non-empty, no control chars or wildcards, not UNC, and never a leading-`/`
 *  flag such as `/reset`. On real `win32` hosts, requires a drive-letter path. */
export function isValidWindowsAclPath(
  targetPath: string,
  hostPlatform: NodeJS.Platform = process.platform,
): boolean {
  if (!targetPath || hasControlChar(targetPath) || /[*?]/.test(targetPath)) return false;
  if (WIN32_DRIVE_PATH_RE.test(targetPath)) return !targetPath.slice(2).includes(":");
  if (hostPlatform === "win32") return false;
  return POSIX_MULTI_SEG_PATH_RE.test(targetPath);
}

export const isValidWindowsSid = (value: string): boolean => WIN32_SID_RE.test(value.trim());

export const defaultExecWindowsTool: ExecWindowsToolFn = (file, args, opts) =>
  execFileSync(file, [...args], {
    encoding: "utf8",
    timeout: opts.timeout,
    windowsHide: true,
    stdio: [opts.input !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
    ...(opts.input !== undefined ? { input: opts.input } : {}),
  });

/** Parse `"DOMAIN\user","S-1-5-21-..."` from `whoami.exe /user /fo csv /nh`. */
export function parseWhoamiUserIdentity(out: string): WindowsAclIdentity | undefined {
  const sid = parseWhoamiUserSid(out);
  if (!sid) return undefined;
  const line = out.split(/\r?\n/).find((l) => l.trim().length > 0);
  const fields = line?.match(/"([^"]*)"/g)?.map((f) => f.slice(1, -1).trim());
  const account = fields && fields.length >= 2 && fields[0] ? fields[0] : undefined;
  return account ? { sid, account } : { sid };
}

/** Resolve the current Windows user SID (and account name when available). */
export function resolveCurrentWindowsIdentity(
  deps: WindowsAclDeps = {},
): WindowsAclIdentity | undefined {
  if (deps.currentUserSid !== undefined) {
    const rawSid =
      typeof deps.currentUserSid === "function" ? deps.currentUserSid() : deps.currentUserSid;
    if (!rawSid || !isValidWindowsSid(rawSid)) return undefined;
    const account = deps.currentUserAccount?.trim();
    return account ? { sid: rawSid.trim(), account } : { sid: rawSid.trim() };
  }
  try {
    const out = (deps.execTool ?? defaultExecWindowsTool)(
      windowsSystemToolPath("whoami.exe", deps.env ?? process.env),
      ["/user", "/fo", "csv", "/nh"],
      { encoding: "utf8", timeout: clampTimeout(deps.timeoutMs), windowsHide: true },
    );
    return parseWhoamiUserIdentity(out);
  } catch {
    return undefined;
  }
}

const isSuccessSummaryLine = (line: string): boolean => {
  const t = line.trim();
  if (!t || t.includes(":(")) return false;
  const nums = t.match(/\d+/g);
  return nums !== null && nums.length === 2 && nums[0] === "1" && nums[1] === "0";
};

function stripTargetPathPrefix(line: string, targetPath: string | undefined): string {
  const rightTrimmed = line.trimEnd();
  if (targetPath) {
    const clean = targetPath.replace(/[\\/]+$/, "");
    const candidates = clean && clean !== targetPath ? [targetPath, clean] : [targetPath];
    const normLine = foldAsciiCase(rightTrimmed.replace(/\//g, "\\"));
    for (const c of candidates) {
      const sepChar = rightTrimmed[c.length];
      if (
        normLine.startsWith(foldAsciiCase(c.replace(/\//g, "\\"))) &&
        (sepChar === " " || sepChar === "\t")
      ) {
        return rightTrimmed.slice(c.length).trim();
      }
    }
  }
  const trimmed = rightTrimmed.trim();
  if (PATH_PREFIX_RE.test(trimmed)) {
    const ws = trimmed.search(/\s/);
    if (ws > 0) return trimmed.slice(ws).trim();
  }
  return trimmed;
}

function parseAceEntry(rawEntry: string): ParsedIcaclsAce | undefined {
  const match = ACE_LINE_RE.exec(rawEntry.trim());
  if (!match) return undefined;
  const principal = match[1]!.trim();
  if (
    !principal ||
    principal.includes(":") ||
    PATH_PREFIX_RE.test(principal) ||
    hasControlChar(principal)
  ) {
    return undefined;
  }
  const flags: string[] = [];
  const rights: string[] = [];
  let isDeny = false;
  let groupCount = 0;
  PAREN_GROUP_RE.lastIndex = 0;
  let gm: RegExpExecArray | null;
  while ((gm = PAREN_GROUP_RE.exec(match[2]!)) !== null) {
    groupCount += 1;
    const rawGroup = gm[1]!.trim();
    if (!rawGroup) return undefined;
    for (const rawTok of rawGroup.split(",")) {
      const tok = rawTok.trim().toUpperCase();
      if (!tok) return undefined;
      if (tok === "DENY") isDeny = true;
      else if (INHERIT_FLAGS.has(tok)) flags.push(tok);
      else if (READ_ONLY_RIGHTS.has(tok) || WINDOWS_WRITE_RIGHTS.has(tok)) rights.push(tok);
      else return undefined;
    }
  }
  return groupCount > 0 && rights.length > 0 ? { principal, flags, rights, isDeny } : undefined;
}

/** Parse `icacls.exe <path>` output into structured ACEs, failing closed on any
 *  empty output, failed summary count, or unparseable line. */
export function parseIcaclsOutput(stdout: string, targetPath?: string): ParseIcaclsResult {
  const rawLines = stdout.split(/\r?\n/);
  let start = 0;
  while (start < rawLines.length && rawLines[start]!.trim() === "") start += 1;
  if (start >= rawLines.length) return { ok: false, code: "windows-acl-empty" };

  let end = rawLines.length - 1;
  while (end >= start && rawLines[end]!.trim() === "") end -= 1;

  const aceBlock: string[] = [];
  let idx = start;
  while (idx <= end && rawLines[idx]!.trim() !== "") aceBlock.push(rawLines[idx++]!);
  const trailerLines: string[] = [];
  while (idx <= end) {
    const trimmed = rawLines[idx++]!.trim();
    if (trimmed !== "") trailerLines.push(trimmed);
  }
  if (trailerLines.length > 1) return { ok: false, code: "windows-acl-parse-failed" };
  if (trailerLines.length === 1 && !isSuccessSummaryLine(trailerLines[0]!)) {
    return { ok: false, code: "windows-acl-parse-failed" };
  }
  if (
    trailerLines.length === 0 &&
    aceBlock.length > 1 &&
    ENGLISH_SUCCESS_SUMMARY_RE.test(aceBlock[aceBlock.length - 1]!.trim())
  ) {
    aceBlock.pop();
  }
  const aces: ParsedIcaclsAce[] = [];
  for (let i = 0; i < aceBlock.length; i += 1) {
    const entry = i === 0 ? stripTargetPathPrefix(aceBlock[i]!, targetPath) : aceBlock[i]!.trim();
    if (!entry) return { ok: false, code: "windows-acl-empty" };
    const parsed = parseAceEntry(entry);
    if (!parsed) return { ok: false, code: "windows-acl-parse-failed" };
    aces.push(parsed);
  }
  return aces.length > 0 ? { ok: true, aces } : { ok: false, code: "windows-acl-empty" };
}

/** True when an ALLOW ACE grants any write/modify/full/delete/ACL/owner right. */
export const aceGrantsWriteRight = (ace: ParsedIcaclsAce): boolean =>
  !ace.isDeny && ace.rights.some((r) => WINDOWS_WRITE_RIGHTS.has(r) || !READ_ONLY_RIGHTS.has(r));

export interface TrustedPrincipalPolicy {
  readonly sids: ReadonlySet<string>;
  readonly names: ReadonlySet<string>;
}

const WRITE_TRUST_POLICY: TrustedPrincipalPolicy = {
  sids: TRUSTED_WINDOWS_WRITE_SIDS,
  names: TRUSTED_WINDOWS_WRITE_NAMES,
};

function defaultResolvePrincipalSid(principal: string, deps: WindowsAclDeps): string | undefined {
  const trimmed = principal.trim();
  if (!trimmed || trimmed.length > MAX_PRINCIPAL_CHARS || hasControlChar(trimmed)) return undefined;
  const execTool = deps.execTool ?? defaultExecWindowsTool;
  try {
    const out = execTool(
      resolveWindowsPowerShellPath(deps.env ?? process.env),
      ["-NoProfile", "-NonInteractive", "-Command", RESOLVE_SID_PS_SCRIPT],
      {
        encoding: "utf8",
        timeout: clampTimeout(deps.timeoutMs, DEFAULT_PS_TIMEOUT_MS),
        windowsHide: true,
        input: trimmed,
      },
    ).trim();
    return isValidWindowsSid(out) ? out.toUpperCase() : undefined;
  } catch {
    return undefined;
  }
}

/** True when `principal` is the current user or matches `policy`'s trusted SIDs
 *  or account names; fails closed on unknown or unresolved principals. */
export function isTrustedWindowsPrincipal(
  principal: string,
  identity: WindowsAclIdentity,
  deps: WindowsAclDeps,
  sidCache: Map<string, string | undefined>,
  policy: TrustedPrincipalPolicy = WRITE_TRUST_POLICY,
): boolean {
  const trimmed = principal.trim();
  if (!trimmed) return false;
  const trustedSids = new Set<string>([...policy.sids, identity.sid.toUpperCase()]);
  const sidCandidate = trimmed.startsWith("*") ? trimmed.slice(1) : trimmed;
  if (WIN32_SID_RE.test(sidCandidate)) return trustedSids.has(sidCandidate.toUpperCase());

  const folded = foldAsciiCase(trimmed);
  if (policy.names.has(folded)) return true;
  if (identity.account && foldAsciiCase(identity.account.trim()) === folded) return true;
  if (KNOWN_UNTRUSTED_NAMES.has(folded)) return false;
  if (trimmed.length > MAX_PRINCIPAL_CHARS || hasControlChar(trimmed)) return false;

  let resolvedSid: string | undefined;
  if (sidCache.has(trimmed)) {
    resolvedSid = sidCache.get(trimmed);
  } else {
    const resolver =
      deps.resolvePrincipalSid ?? ((p: string) => defaultResolvePrincipalSid(p, deps));
    try {
      resolvedSid = resolver(trimmed);
    } catch {
      resolvedSid = undefined;
    }
    sidCache.set(trimmed, resolvedSid);
  }
  return Boolean(
    resolvedSid &&
    isValidWindowsSid(resolvedSid) &&
    trustedSids.has(resolvedSid.trim().toUpperCase()),
  );
}

const aclFail = (
  code: WindowsAclRefusalCode,
  targetLabel: string,
  reason: string,
): WindowsAclCheckResult => ({
  ok: false,
  code,
  targetLabel,
  reason,
});

/** Verify one Windows file or directory's NTFS ACL via System32 `icacls.exe`. */
export function verifyWindowsPathAcl(
  targetPath: string,
  targetLabel: string,
  deps: WindowsAclDeps = {},
  preResolvedIdentity?: WindowsAclIdentity,
  sidCache: Map<string, string | undefined> = new Map(),
): WindowsAclCheckResult {
  if (!isValidWindowsAclPath(targetPath)) {
    return aclFail(
      "windows-acl-invalid-path",
      targetLabel,
      `${targetLabel} path is invalid for NTFS ACL inspection (windows-acl-invalid-path).`,
    );
  }
  const identity = preResolvedIdentity ?? resolveCurrentWindowsIdentity(deps);
  if (!identity) {
    return aclFail(
      "windows-acl-user-sid-unavailable",
      targetLabel,
      `could not determine current Windows user SID to verify NTFS ACL on ${targetLabel} (windows-acl-user-sid-unavailable).`,
    );
  }
  const execTool = deps.execTool ?? defaultExecWindowsTool;
  let stdout: string;
  try {
    stdout = execTool(windowsSystemToolPath("icacls.exe", deps.env ?? process.env), [targetPath], {
      encoding: "utf8",
      timeout: clampTimeout(deps.timeoutMs),
      windowsHide: true,
    });
  } catch {
    return aclFail(
      "windows-acl-icacls-failed",
      targetLabel,
      `could not verify NTFS ACL on ${targetLabel} (windows-acl-icacls-failed): icacls.exe failed or timed out.`,
    );
  }
  const parsed = parseIcaclsOutput(stdout, targetPath);
  if (!parsed.ok) {
    const msg =
      parsed.code === "windows-acl-empty"
        ? `NTFS ACL output for ${targetLabel} contained no access control entries (windows-acl-empty).`
        : `could not parse NTFS ACL output for ${targetLabel} (windows-acl-parse-failed).`;
    return aclFail(parsed.code, targetLabel, msg);
  }
  for (const ace of parsed.aces) {
    if (
      aceGrantsWriteRight(ace) &&
      !isTrustedWindowsPrincipal(ace.principal, identity, deps, sidCache)
    ) {
      return aclFail(
        "windows-acl-unsafe-principal",
        targetLabel,
        `${targetLabel} grants write or modify access to a non-owner principal (windows-acl-unsafe-principal). Restrict its NTFS ACL to your user, BUILTIN\\Administrators, and NT AUTHORITY\\SYSTEM.`,
      );
    }
  }
  return { ok: true };
}

/** Verify both a target file/directory and its parent directory on Windows. */
export function verifyWindowsPathAndParentAcl(
  targetPath: string,
  targetLabel = "helper binary",
  parentLabel = "parent directory",
  deps: WindowsAclDeps = {},
): WindowsAclCheckResult {
  if (!isValidWindowsAclPath(targetPath)) {
    return aclFail(
      "windows-acl-invalid-path",
      targetLabel,
      `${targetLabel} path is invalid for NTFS ACL inspection (windows-acl-invalid-path).`,
    );
  }
  const identity = resolveCurrentWindowsIdentity(deps);
  if (!identity) {
    return aclFail(
      "windows-acl-user-sid-unavailable",
      targetLabel,
      `could not determine current Windows user SID to verify NTFS ACL on ${targetLabel} (windows-acl-user-sid-unavailable).`,
    );
  }
  const sidCache = new Map<string, string | undefined>();
  const fileCheck = verifyWindowsPathAcl(targetPath, targetLabel, deps, identity, sidCache);
  if (!fileCheck.ok) return fileCheck;
  const parent = win32.dirname(targetPath);
  if (parent && parent !== targetPath) {
    const parentCheck = verifyWindowsPathAcl(parent, parentLabel, deps, identity, sidCache);
    if (!parentCheck.ok) return parentCheck;
  }
  return { ok: true };
}
