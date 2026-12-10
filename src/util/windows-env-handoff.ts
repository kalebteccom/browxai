// Windows child-process environment scrubbing and R7 desktop handoff rules
// (RFC 0028 sections 4.1, 7.3, and 12.1).
//
// Keeps secret values, `NODE_OPTIONS`, inherited operator-channel credentials,
// and spoofed `BROWX_DESKTOP_APPS_SOURCE` / `BROWX_DESKTOP_APPS_TEAMS` out of
// spawned Windows processes while preserving row R7 prompt behavior for
// inherited high-reach allows and enforcing macOS-parity fail-closed widening
// checks (`isInheritedWindowsValueEqualOrStricterThanDefault`).

import { ALL_CONFIRM_HOOKS, DEFAULT_CAPABILITIES } from "./capabilities.js";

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

/** Non-widening operational and narrowing env keys safe to forward across daemon handoff. */
const OPERATIONAL_OR_NARROWING_ENV_KEYS = [
  "BROWX_CONFIG_READONLY",
  "BROWX_ENGINE",
  "BROWX_CHANNEL",
  "BROWX_FIREFOX_CHANNEL",
  "BROWX_HEADLESS",
  "BROWX_AUTOMATION_SWITCH",
  "BROWX_TEST_ATTRIBUTES",
  "BROWX_HIDE_OVERLAY_SELECTORS",
  "BROWX_EXTRACT_STRICT",
  "BROWX_TOOL_LIST",
  "BROWX_TOOL_PROFILE",
  "BROWX_DIAGNOSTICS_RETENTION_DAYS",
  "BROWX_ATTACH_POOL_MAX",
  "BROWX_ATTACH_LEASE_TTL_MS",
  "BROWX_DESKTOP_QUIT_ON_CLOSE",
  "BROWX_DESKTOP_MAX_NODES",
  "BROWX_DESKTOP_MAX_SNAPSHOT_MS",
  "BROWX_NATIVE_SECRET_REQUIRE_MASKED_INPUT",
] as const;

const CONFIRM_HOOK_SET = new Set<string>(ALL_CONFIRM_HOOKS);
const DEFAULT_CONFIRM_REQUIRED = new Set<string>([
  "navigate_off_allowlist",
  "byob_action",
  "native_device_app",
  "native_desktop_app",
]);
const CONFIRM_WIDENS_EXCEPTIONS = new Set<string>(["native_device_app", "native_desktop_app"]);
const MAX_CONFIRM_LIST_ITEMS = 64;

type WideningRule =
  | { readonly kind: "nonEmptyList" }
  | { readonly kind: "confirmHooks" }
  | { readonly kind: "intMax"; readonly defaultValue: number }
  | { readonly kind: "intMin"; readonly defaultValue: number }
  | { readonly kind: "order"; readonly order: readonly string[]; readonly defaultValue: string }
  | { readonly kind: "boolTrue" }
  | { readonly kind: "alwaysClear" };

const WIDENING_RULES: Readonly<Record<string, WideningRule>> = {
  BROWX_ALLOWED_ORIGINS: { kind: "nonEmptyList" },
  BROWX_BLOCKED_ORIGINS: { kind: "nonEmptyList" },
  BROWX_CONFIRM_REQUIRED: { kind: "confirmHooks" },
  BROWX_CHROMIUM_SANDBOX: { kind: "order", order: ["on", "auto", "off"], defaultValue: "auto" },
  BROWX_IOS_TARGET: { kind: "order", order: ["simulator", "device"], defaultValue: "simulator" },
  BROWX_DISABLE_WEB_SECURITY: { kind: "boolTrue" },
  BROWX_ATTACH_CLAIM_EXISTING: { kind: "boolTrue" },
  BROWX_DESKTOP_HUMAN_IDLE_MS: { kind: "intMin", defaultValue: 1500 },
  BROWX_DESKTOP_MAX_INPUTS_PER_SECOND: { kind: "intMax", defaultValue: 10 },
  BROWX_DESKTOP_MAX_INPUTS: { kind: "intMax", defaultValue: 5000 },
  BROWX_DESKTOP_MAX_LAUNCHES: { kind: "intMax", defaultValue: 20 },
  BROWX_DESKTOP_MAX_FOCUS: { kind: "intMax", defaultValue: 60 },
  BROWX_IOS_DEVICE_MAX_INSTALLS: { kind: "intMax", defaultValue: 5 },
  BROWX_IOS_DEVICE_MAX_LAUNCHES: { kind: "intMax", defaultValue: 30 },
  BROWX_IOS_DEVICE_MAX_DEEP_LINKS: { kind: "intMax", defaultValue: 20 },
  BROWX_IOS_DEVICE_MAX_INPUTS: { kind: "intMax", defaultValue: 3000 },
  BROWX_IOS_DEVICE_MAX_INPUTS_PER_SECOND: { kind: "intMax", defaultValue: 5 },
  BROWX_ANDROID_DEVICE_MAX_INSTALLS: { kind: "intMax", defaultValue: 5 },
  BROWX_ANDROID_DEVICE_MAX_LAUNCHES: { kind: "intMax", defaultValue: 30 },
  BROWX_ANDROID_DEVICE_MAX_DEEP_LINKS: { kind: "intMax", defaultValue: 20 },
  BROWX_ANDROID_DEVICE_MAX_INPUTS: { kind: "intMax", defaultValue: 3000 },
  BROWX_ANDROID_DEVICE_MAX_INPUTS_PER_SECOND: { kind: "intMax", defaultValue: 5 },
  BROWX_NAVIGATE_EXTRA_SCHEMES: { kind: "alwaysClear" },
  BROWX_PLUGINS: { kind: "alwaysClear" },
  BROWX_WORKSPACE: { kind: "alwaysClear" },
  BROWX_EXTENSIONS_DIR: { kind: "alwaysClear" },
  BROWX_ATTACH_CDP: { kind: "alwaysClear" },
  BROWX_DESKTOP_APPS: { kind: "alwaysClear" },
  BROWX_DESKTOP_AX_TREE_APPS: { kind: "alwaysClear" },
  BROWX_DESKTOP_AX_ENHANCED_APPS: { kind: "alwaysClear" },
  BROWX_IOS_APP_PATH: { kind: "alwaysClear" },
  BROWX_IOS_WDA_URL: { kind: "alwaysClear" },
  BROWX_IOS_DEVICE_ALLOWLIST: { kind: "alwaysClear" },
  BROWX_IOS_DEVICE_APPS: { kind: "alwaysClear" },
  BROWX_IOS_DEVICE_URL_SCHEMES: { kind: "alwaysClear" },
  BROWX_ANDROID_DEVICE_ALLOWLIST: { kind: "alwaysClear" },
  BROWX_ANDROID_DEVICE_APPS: { kind: "alwaysClear" },
  BROWX_ANDROID_DEVICE_URL_SCHEMES: { kind: "alwaysClear" },
  BROWX_ANDROID_WEBVIEW_APP: { kind: "alwaysClear" },
  BROWX_ANDROID_TARGET_ID: { kind: "alwaysClear" },
  BROWX_ANDROID_TARGET_URL: { kind: "alwaysClear" },
  BROWX_CREDENTIALS_PROVIDER: { kind: "alwaysClear" },
  BROWX_CREDENTIAL_ORIGINS: { kind: "alwaysClear" },
  BROWX_CAPTCHA_PROVIDER: { kind: "alwaysClear" },
  BROWX_NATIVE_SECRET_NAMES: { kind: "alwaysClear" },
  BROWX_DESKTOP_HELPER_ALLOW_UNSIGNED_PEER: { kind: "alwaysClear" },
};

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

function parseStrictWholeInt(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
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

function checkConfirmHooksEqualOrStricter(rawValue: string): boolean {
  const items = splitCsv(rawValue);
  if (items.length === 0 || items.length > MAX_CONFIRM_LIST_ITEMS) return false;
  for (const hook of items) {
    if (!CONFIRM_HOOK_SET.has(hook)) return false;
  }
  const inheritedSet = new Set(items);
  for (const hook of DEFAULT_CONFIRM_REQUIRED) {
    if (!CONFIRM_WIDENS_EXCEPTIONS.has(hook) && !inheritedSet.has(hook)) {
      return false;
    }
  }
  for (const hook of inheritedSet) {
    if (CONFIRM_WIDENS_EXCEPTIONS.has(hook) && !DEFAULT_CONFIRM_REQUIRED.has(hook)) {
      return false;
    }
  }
  return true;
}

/**
 * True iff an inherited env string for `envKey` is valid and proven
 * equal-or-stricter than the registry default (mirrors macOS
 * `isInheritedValueEqualOrStricterThanDefault`, RFC 0023 section 2.4).
 * Wider or unparseable values return `false` so fail-closed clears them.
 */
export function isInheritedWindowsValueEqualOrStricterThanDefault(
  envKey: string,
  rawEnvValue: string,
): boolean {
  const rule = WIDENING_RULES[envKey.toUpperCase()];
  if (!rule) return false;
  switch (rule.kind) {
    case "nonEmptyList":
      return splitCsv(rawEnvValue).length > 0;
    case "confirmHooks":
      return checkConfirmHooksEqualOrStricter(rawEnvValue);
    case "intMax": {
      const n = parseStrictWholeInt(rawEnvValue);
      return n !== null && n <= rule.defaultValue;
    }
    case "intMin": {
      const n = parseStrictWholeInt(rawEnvValue);
      return n !== null && n >= rule.defaultValue;
    }
    case "order": {
      const defIdx = rule.order.indexOf(rule.defaultValue);
      const rawIdx = rule.order.indexOf(rawEnvValue.trim());
      return defIdx >= 0 && rawIdx >= 0 && rawIdx <= defIdx;
    }
    case "boolTrue": {
      const lower = rawEnvValue.trim().toLowerCase();
      return lower === "0" || lower === "false";
    }
    case "alwaysClear":
      return false;
  }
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
  /** Verified capabilities from the sealed settings file (absent keeps inherited). */
  readonly fileCapabilities?: readonly string[];
  /** Verified `settings.*` env overrides from the sealed settings file (`""` clears key). */
  readonly fileSettingsEnv?: Readonly<Record<string, string>>;
  /** Verified file desktop allows (ignored when `sealedFileValid` is false). */
  readonly fileDesktopAllows?: readonly VerifiedFileAllowEntry[];
  /** File permabans (still enforced on seal failure). */
  readonly fileDesktopPermaban?: readonly string[];
  /** Key-store mirrored last-good permabans (always enforced). */
  readonly mirroredPermaban?: readonly string[];
}

function forwardSafeOperationalAndStrictWideningEnv(
  inheritedEnv: NodeJS.ProcessEnv,
  out: Record<string, string>,
): void {
  for (const key of OPERATIONAL_OR_NARROWING_ENV_KEYS) {
    const val = getCaseInsensitive(inheritedEnv, key)?.trim();
    if (val) out[key] = val;
  }
  for (const key of Object.keys(WIDENING_RULES)) {
    const val = getCaseInsensitive(inheritedEnv, key);
    if (val !== undefined && isInheritedWindowsValueEqualOrStricterThanDefault(key, val)) {
      out[key] = val;
    }
  }
}

function applyVerifiedSettingsEnv(
  fileSettingsEnv: Readonly<Record<string, string>> | undefined,
  out: Record<string, string>,
): void {
  if (!fileSettingsEnv) return;
  for (const [key, val] of Object.entries(fileSettingsEnv)) {
    const upper = key.toUpperCase();
    if (STRIPPED_UPPER.has(upper) || upper === "BROWX_SOCKET") continue;
    if (val === "") {
      delete out[key];
    } else {
      out[key] = val;
    }
  }
}

/**
 * Build the child daemon environment for Windows with RFC 0028 R7 and
 * macOS-parity fail-closed posture rules:
 * - Unconditionally strips inherited `NODE_OPTIONS`, `BROWX_OPERATOR_SOCKET`,
 *   `BROWX_OPERATOR_TOKEN`, `BROWX_DESKTOP_APPS_SOURCE`, `BROWX_DESKTOP_APPS_TEAMS`,
 *   and secrets.
 * - Preserves equal-or-stricter inherited widening values (`BROWX_ALLOWED_ORIGINS`,
 *   `BROWX_BLOCKED_ORIGINS`, `BROWX_CONFIRM_REQUIRED`, `BROWX_CHROMIUM_SANDBOX`,
 *   caps, idle pause) while clearing wider or unparseable inherited values.
 * - When `sealedFileValid === true`, preserves inherited `BROWX_CAPABILITIES`
 *   when `fileCapabilities` is unset (matching macOS `status-daemon-env-model.swift`),
 *   applies verified `fileSettingsEnv`, and populates `BROWX_DESKTOP_APPS_SOURCE`
 *   strictly from verified sealed file allows minus effective permabans so
 *   inherited `BROWX_DESKTOP_APPS` stays on row R7.
 * - On fail-closed (`sealedFileValid === false`), resets `BROWX_CAPABILITIES`
 *   to default capabilities, drops all file desktop allows, and preserves
 *   mirrored/file/inherited permabans plus validated stricter restrictions.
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

  forwardSafeOperationalAndStrictWideningEnv(input.inheritedEnv, out);

  const inheritedBans = splitCsv(getCaseInsensitive(input.inheritedEnv, "BROWX_DESKTOP_PERMABAN"));
  const effectiveBans = unionCaseInsensitive(
    unionCaseInsensitive(input.fileDesktopPermaban ?? [], input.mirroredPermaban ?? []),
    inheritedBans,
  );
  if (effectiveBans.length > 0) {
    out.BROWX_DESKTOP_PERMABAN = effectiveBans.join(",");
  }

  if (!input.sealedFileValid) {
    out.BROWX_CAPABILITIES = DEFAULT_CAPABILITIES.join(",");
    return out;
  }

  if (input.fileCapabilities && input.fileCapabilities.length > 0) {
    out.BROWX_CAPABILITIES = input.fileCapabilities.join(",");
  } else {
    const inheritedCaps = getCaseInsensitive(input.inheritedEnv, "BROWX_CAPABILITIES")?.trim();
    if (inheritedCaps) {
      out.BROWX_CAPABILITIES = inheritedCaps;
    }
  }

  applyVerifiedSettingsEnv(input.fileSettingsEnv, out);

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

export interface WindowsDaemonSpawnSpec {
  readonly args: readonly string[];
  readonly env: Record<string, string>;
}

/** Build the scrubbed argv and environment for spawning `browxai serve` on Windows. */
export function buildWindowsDaemonSpawnSpec(
  input: WindowsDaemonHandoffInput,
): WindowsDaemonSpawnSpec {
  return {
    args: ["serve", "--socket", input.daemonPipe],
    env: buildWindowsDaemonHandoffEnv(input),
  };
}

/** Return sorted env key names only (zero values) for safe diagnostics/logging. */
export function redactEnvKeysForLog(env: Readonly<Record<string, string | undefined>>): string[] {
  return Object.keys(env)
    .filter((k) => env[k] !== undefined)
    .sort();
}
