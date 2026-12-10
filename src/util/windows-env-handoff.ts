// Windows child-process environment scrubbing and R7 desktop handoff rules
// (RFC 0028 sections 4.1, 7.3, and 12.1).
//
// Keeps secret values, `NODE_OPTIONS`, inherited operator-channel credentials,
// and spoofed `BROWX_DESKTOP_APPS_SOURCE` / `BROWX_DESKTOP_APPS_TEAMS` out of
// spawned Windows processes while preserving row R7 prompt behavior for
// inherited high-reach allows and stricter-than-default inherited limits on
// fail-closed handoff.

/** Essential Windows system variables retained in scrubbed child environments. */
export const WINDOWS_SYSTEM_ALLOWED_ENV = [
  "PATH",
  "Path",
  "USERPROFILE",
  "LOCALAPPDATA",
  "APPDATA",
  "TEMP",
  "TMP",
  "SystemRoot",
  "SYSTEMROOT",
  "ComSpec",
  "COMSPEC",
  "WINDIR",
  "USERNAME",
  "USERDOMAIN",
] as const;

/** Inherited variables unconditionally stripped before Windows daemon or helper spawn. */
export const STRIPPED_INHERITED_ENV_KEYS = [
  "NODE_OPTIONS",
  "BROWX_OPERATOR_SOCKET",
  "BROWX_OPERATOR_TOKEN",
  "BROWX_DESKTOP_APPS_SOURCE",
  "BROWX_DESKTOP_APPS_TEAMS",
] as const;

const STRIPPED_UPPER = new Set(STRIPPED_INHERITED_ENV_KEYS.map((k) => k.toUpperCase()));
const SYSTEM_ALLOWED_UPPER = new Set(WINDOWS_SYSTEM_ALLOWED_ENV.map((k) => k.toUpperCase()));

function getCaseInsensitive(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const exact = env[key];
  if (exact !== undefined) return exact;
  const target = key.toUpperCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toUpperCase() === target) return v;
  }
  return undefined;
}

function splitCsv(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function unionCaseInsensitive(primary: readonly string[], secondary: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of [...primary, ...secondary]) {
    const key = item.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

/**
 * Build a scrubbed child environment for Windows helper/connector spawns:
 * keeps only essential Windows system variables (plus any explicit allowlisted
 * keys) and unconditionally strips `NODE_OPTIONS`, `BROWX_OPERATOR_*`,
 * `BROWX_DESKTOP_APPS_SOURCE`, `BROWX_DESKTOP_APPS_TEAMS`, and all secrets.
 */
export function scrubWindowsChildEnv(
  inheritedEnv: NodeJS.ProcessEnv,
  extraAllowedKeys: readonly string[] = [],
): Record<string, string> {
  const extraUpper = new Set(extraAllowedKeys.map((k) => k.toUpperCase()));
  const out: Record<string, string> = {};
  for (const [key, val] of Object.entries(inheritedEnv)) {
    if (val === undefined || val === "") continue;
    const upper = key.toUpperCase();
    if (STRIPPED_UPPER.has(upper)) continue;
    if (!SYSTEM_ALLOWED_UPPER.has(upper) && !extraUpper.has(upper)) continue;
    out[key] = val;
  }
  return out;
}

export interface VerifiedFileAllowEntry {
  readonly id: string;
  /** True when the entry is eligible for R4/R5 (confirmed by owner, not migrated high-reach). */
  readonly eligibleForSource: boolean;
}

export interface WindowsDaemonHandoffInput {
  readonly inheritedEnv: NodeJS.ProcessEnv;
  /** Freshly minted hardened daemon pipe path (`BROWX_SOCKET`). */
  readonly daemonPipe: string;
  /** Freshly minted operator-channel pipe + 256-bit token (never inherited). */
  readonly operatorChannel?: { readonly pipe: string; readonly token: string };
  /** True only when the sealed settings file and key store both verified cleanly. */
  readonly sealedFileValid: boolean;
  /** Verified file desktop allows (ignored when `sealedFileValid` is false). */
  readonly fileDesktopAllows?: readonly VerifiedFileAllowEntry[];
  /** File permabans (still enforced on seal failure). */
  readonly fileDesktopPermaban?: readonly string[];
  /** Key-store mirrored last-good permabans (always enforced). */
  readonly mirroredPermaban?: readonly string[];
  /** Optional stricter inherited capability ceiling preserved on fail-closed. */
  readonly stricterInheritedVars?: Readonly<Record<string, string>>;
}

/**
 * Build the child daemon environment for Windows with RFC 0028 R7 and
 * fail-closed parity:
 * - Unconditionally strips inherited `NODE_OPTIONS`, `BROWX_OPERATOR_SOCKET`,
 *   `BROWX_OPERATOR_TOKEN`, `BROWX_DESKTOP_APPS_SOURCE`, `BROWX_DESKTOP_APPS_TEAMS`.
 * - Populates `BROWX_DESKTOP_APPS_SOURCE` strictly from verified sealed file
 *   allows minus effective permabans (so inherited `BROWX_DESKTOP_APPS` stays
 *   on row R7 and always prompts for high-reach apps).
 * - On fail-closed (`sealedFileValid === false`), drops all file desktop allows
 *   and unverified wider inherited vars while keeping mirrored/file/inherited
 *   permabans, `BROWX_CONFIG_READONLY`, and explicitly verified stricter inherited vars.
 */
export function buildWindowsDaemonHandoffEnv(
  input: WindowsDaemonHandoffInput,
): Record<string, string> {
  const out = scrubWindowsChildEnv(input.inheritedEnv);
  out.BROWX_SOCKET = input.daemonPipe;

  if (input.operatorChannel) {
    out.BROWX_OPERATOR_SOCKET = input.operatorChannel.pipe;
    out.BROWX_OPERATOR_TOKEN = input.operatorChannel.token;
  }

  const readOnly = getCaseInsensitive(input.inheritedEnv, "BROWX_CONFIG_READONLY")?.trim();
  if (readOnly) out.BROWX_CONFIG_READONLY = readOnly;

  const inheritedBans = splitCsv(getCaseInsensitive(input.inheritedEnv, "BROWX_DESKTOP_PERMABAN"));
  const effectiveBans = unionCaseInsensitive(
    unionCaseInsensitive(input.fileDesktopPermaban ?? [], input.mirroredPermaban ?? []),
    inheritedBans,
  );
  if (effectiveBans.length > 0) {
    out.BROWX_DESKTOP_PERMABAN = effectiveBans.join(",");
  }

  if (input.stricterInheritedVars) {
    for (const [key, val] of Object.entries(input.stricterInheritedVars)) {
      if (STRIPPED_UPPER.has(key.toUpperCase())) continue;
      if (val.trim().length > 0) out[key] = val;
    }
  }

  if (!input.sealedFileValid) {
    return out;
  }

  const banSet = new Set(effectiveBans.map((b) => b.toLowerCase()));
  const inheritedAllows = splitCsv(getCaseInsensitive(input.inheritedEnv, "BROWX_DESKTOP_APPS"));
  const fileAllows = (input.fileDesktopAllows ?? []).filter(
    (entry) => !banSet.has(entry.id.toLowerCase()),
  );
  const allAllows = unionCaseInsensitive(
    fileAllows.map((e) => e.id),
    inheritedAllows,
  );
  if (allAllows.length > 0) {
    out.BROWX_DESKTOP_APPS = allAllows.join(",");
  }

  const eligibleSource = unionCaseInsensitive(
    fileAllows.filter((e) => e.eligibleForSource).map((e) => e.id),
    [],
  );
  if (eligibleSource.length > 0) {
    out.BROWX_DESKTOP_APPS_SOURCE = eligibleSource.join(",");
  }
  return out;
}

/** Return sorted env key names only (zero values) for safe diagnostics/logging. */
export function redactEnvKeysForLog(env: Readonly<Record<string, string | undefined>>): string[] {
  return Object.keys(env)
    .filter((k) => env[k] !== undefined)
    .sort();
}
