// Named value validators for the settings registry (RFC 0023 section 2.2).
//
// Each validator accepts the typed JSON value stored in the app settings file
// and matches what the daemon's own reader accepts after env serialisation.
// Keeping this module dependency-free makes the rules explicit and straightforward
// to mirror in Swift.

import { ALL_CAPABILITIES } from "../util/capabilities.js";
import { CHROMIUM_SANDBOX_MODES } from "../util/chromium-sandbox.js";
import { ACCOUNT_RE, ALL_PROVIDERS } from "../util/credentials-contract.js";
import { parseScopeEntry } from "../util/secret-scope.js";
import { TOOL_LIST_MODES } from "../util/tool-list.js";
import { TOOL_PROFILES } from "../util/tool-profile.js";

/** Closed set of named validators referenced by `src/settings/registry.json`. */
export const SETTING_VALIDATORS = [
  "capability-list",
  "confirm-hook-list",
  "origin-list",
  "navigate-extra-scheme-list",
  "bool-flag",
  "bool-01",
  "bool-one",
  "chromium-sandbox",
  "engine-kind",
  "chromium-channel",
  "firefox-channel",
  "tool-list-mode",
  "tool-profile",
  "action-timeout-ms",
  "viewport",
  "non-negative-int",
  "positive-int",
  "non-empty-string",
  "non-empty-string-list",
  "non-empty-path",
  "absolute-path",
  "workspace-path",
  "profile-dir-path",
  "loopback-url",
  "non-loopback-http-url",
  "https-or-loopback-url",
  "absolute-url",
  "macos-bundle-id",
  "macos-bundle-id-list",
  "ios-target",
  "device-scheme-list",
  "android-physical-serial-list",
  "android-package-name",
  "credentials-provider",
  "credential-origins-map",
  "captcha-provider",
  "secret-name-list",
] as const;

export type SettingValidatorName = (typeof SETTING_VALIDATORS)[number];

export type ValueCheckResult = { ok: true } | { ok: false; code: string };

const OK: ValueCheckResult = { ok: true };
const fail = (code: string): ValueCheckResult => ({ ok: false, code });

/** Capabilities excluded from the settings file by hard line H1. */
const HARD_LINE_CAPABILITIES = new Set<string>(["operator-channel", "live-view"]);
const SETTABLE_CAPABILITIES = new Set<string>(
  ALL_CAPABILITIES.filter((c) => !HARD_LINE_CAPABILITIES.has(c)),
);

const CONFIRM_HOOKS = new Set<string>([
  "navigate_off_allowlist",
  "file_download",
  "file_upload",
  "byob_action",
  "native_device_app",
  "native_desktop_app",
  "native_secret_type",
]);

const ENGINE_KINDS = new Set<string>([
  "chromium",
  "firefox",
  "webkit",
  "android",
  "safari",
  "ios-app",
  "android-app",
  "electron",
  "macos-app",
  "windows-app",
  "linux-app",
]);

const IOS_TARGETS = new Set<string>(["simulator", "device"]);
const CAPTCHA_PROVIDERS = new Set<string>(["2captcha", "capmonster"]);
const CREDENTIALS_PROVIDERS = new Set<string>(ALL_PROVIDERS);
const SANDBOX_MODES = new Set<string>(CHROMIUM_SANDBOX_MODES);
const LIST_MODES = new Set<string>(TOOL_LIST_MODES);
const PROFILES = new Set<string>(TOOL_PROFILES);

const SCHEME_RE = /^[a-z][a-z0-9+.-]*$/;
const CAPABILITY_GATED_SCHEMES = new Set<string>([
  "file",
  "javascript",
  "chrome-extension",
  "moz-extension",
]);
const BUNDLE_ID_RE = /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;
const SELF_BUNDLE_IDS = new Set<string>([
  "com.kalebtec.browxai",
  "com.kalebtec.browxai.desktop-helper",
]);
const ANDROID_PACKAGE_RE = /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)+$/;
const EMULATOR_SERIAL_RE = /^emulator-\d+$/;
const SECRET_NAME_RE = /^[A-Z][A-Z0-9_]*$/;
const ATTACH_LOOPBACK_HOSTS = new Set<string>(["127.0.0.1", "localhost", "::1", "[::1]"]);
const CAPTCHA_LOOPBACK_HOSTS = new Set<string>(["127.0.0.1", "[::1]", "localhost"]);

function hasControlChar(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function isSafeInt(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && Number.isSafeInteger(v);
}

function isTrimmedNonEmpty(v: unknown): v is string {
  return typeof v === "string" && v.length > 0 && v.trim() === v && !hasControlChar(v);
}

function isIosLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h.endsWith(".localhost")) return true;
  if (h === "::1" || h === "::" || h === "0.0.0.0") return true;
  if (/^127\./.test(h)) return true;
  return /^::ffff:(127\.|7f[0-9a-f]{2}:|0\.0\.0\.0$|0:0$)/.test(h);
}

function checkStringArray(
  v: unknown,
  itemCheck: (item: string) => string | null,
  opts: { caseInsensitiveUnique?: boolean; nonEmpty?: boolean; maxItems?: number } = {},
): ValueCheckResult {
  if (!Array.isArray(v)) return fail("not-a-list");
  if (opts.nonEmpty && v.length === 0) return fail("empty-list");
  if (opts.maxItems !== undefined && v.length > opts.maxItems) return fail("too-many-items");
  const seen = new Set<string>();
  for (const item of v) {
    if (typeof item !== "string") return fail("item-not-string");
    const err = itemCheck(item);
    if (err !== null) return fail(err);
    const key = opts.caseInsensitiveUnique ? item.toLowerCase() : item;
    if (seen.has(key)) return fail("duplicate-item");
    seen.add(key);
  }
  return OK;
}

function checkOrigin(item: string): string | null {
  if (!isTrimmedNonEmpty(item) || item.includes(",")) return "invalid-origin";
  let parsed: URL;
  try {
    parsed = new URL(item);
  } catch {
    return "invalid-origin";
  }
  return parsed.hostname.length > 0 ? null : "invalid-origin";
}

function checkNavigateScheme(item: string): string | null {
  if (!SCHEME_RE.test(item)) return "invalid-scheme";
  if (CAPABILITY_GATED_SCHEMES.has(item)) return "capability-gated-scheme";
  return null;
}

function checkBundleId(item: string): string | null {
  if (!BUNDLE_ID_RE.test(item)) return "invalid-bundle-id";
  if (SELF_BUNDLE_IDS.has(item.toLowerCase())) return "self-bundle-id";
  return null;
}

function checkPath(v: unknown, mode: "any" | "absolute" | "dir"): ValueCheckResult {
  if (!isTrimmedNonEmpty(v)) return fail("invalid-path");
  if (mode === "any") return OK;
  if (mode === "absolute") return v.startsWith("/") ? OK : fail("path-not-absolute");
  if (!v.startsWith("/") && !v.startsWith("~/")) return fail("path-not-absolute");
  if (v === "/" || v === "~" || v === "~/") return fail("path-too-broad");
  return OK;
}

function checkUrl(
  v: unknown,
  mode: "loopback" | "non-loopback-http" | "https-or-loopback" | "absolute",
): ValueCheckResult {
  if (!isTrimmedNonEmpty(v)) return fail("invalid-url");
  let url: URL;
  try {
    url = new URL(v);
  } catch {
    return fail("invalid-url");
  }
  if (mode === "absolute") return OK;
  if (mode === "loopback") {
    if (!["http:", "https:", "ws:", "wss:"].includes(url.protocol)) return fail("invalid-scheme");
    return ATTACH_LOOPBACK_HOSTS.has(url.hostname) ? OK : fail("non-loopback-host");
  }
  if (mode === "non-loopback-http") {
    if (url.protocol !== "http:" && url.protocol !== "https:") return fail("invalid-scheme");
    return isIosLoopbackHost(url.hostname) ? fail("loopback-host") : OK;
  }
  if (url.protocol === "https:") return OK;
  if (url.protocol === "http:" && CAPTCHA_LOOPBACK_HOSTS.has(url.hostname)) return OK;
  return fail("https-required");
}

function checkViewport(v: unknown): ValueCheckResult {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return fail("not-an-object");
  const obj = v as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length !== 2 || !("width" in obj) || !("height" in obj)) return fail("invalid-viewport");
  if (!isSafeInt(obj.width) || obj.width <= 0 || !isSafeInt(obj.height) || obj.height <= 0) {
    return fail("invalid-viewport");
  }
  return OK;
}

function checkCredentialOriginsMap(v: unknown): ValueCheckResult {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return fail("not-an-object");
  for (const [account, origins] of Object.entries(v as Record<string, unknown>)) {
    if (!ACCOUNT_RE.test(account) || account.includes(",") || account.includes("=")) {
      return fail("invalid-account");
    }
    const res = checkStringArray(
      origins,
      (entry) => {
        if (!isTrimmedNonEmpty(entry) || entry.includes(",") || entry.includes("|")) {
          return "invalid-scope-origin";
        }
        try {
          parseScopeEntry(entry);
          return null;
        } catch {
          return "invalid-scope-origin";
        }
      },
      { nonEmpty: true },
    );
    if (!res.ok) return res;
  }
  return OK;
}

function checkEnum(v: unknown, allowed: ReadonlySet<string>, code: string): ValueCheckResult {
  return typeof v === "string" && allowed.has(v) ? OK : fail(code);
}

/** Validate one typed JSON setting value against a named registry validator. */
export function validateSettingValue(
  validator: SettingValidatorName,
  value: unknown,
): ValueCheckResult {
  switch (validator) {
    case "capability-list":
      return checkStringArray(
        value,
        (c) => (SETTABLE_CAPABILITIES.has(c) ? null : "invalid-capability"),
        { nonEmpty: true },
      );
    case "confirm-hook-list":
      return checkStringArray(value, (h) => (CONFIRM_HOOKS.has(h) ? null : "invalid-confirm-hook"));
    case "origin-list":
      return checkStringArray(value, checkOrigin);
    case "navigate-extra-scheme-list":
      return checkStringArray(value, checkNavigateScheme);
    case "bool-flag":
    case "bool-01":
    case "bool-one":
      return typeof value === "boolean" ? OK : fail("not-a-boolean");
    case "chromium-sandbox":
      return checkEnum(value, SANDBOX_MODES, "invalid-chromium-sandbox");
    case "engine-kind":
      return checkEnum(value, ENGINE_KINDS, "invalid-engine");
    case "chromium-channel":
      return isTrimmedNonEmpty(value) && !/\s/.test(value) ? OK : fail("invalid-channel");
    case "firefox-channel":
      return value === "moz-firefox" ? OK : fail("invalid-firefox-channel");
    case "tool-list-mode":
      return checkEnum(value, LIST_MODES, "invalid-tool-list");
    case "tool-profile":
      return checkEnum(value, PROFILES, "invalid-tool-profile");
    case "action-timeout-ms":
      return isSafeInt(value) && value >= 1 && value <= 3_600_000
        ? OK
        : fail("invalid-action-timeout");
    case "viewport":
      return checkViewport(value);
    case "non-negative-int":
      return isSafeInt(value) && value >= 0 ? OK : fail("invalid-non-negative-int");
    case "positive-int":
      return isSafeInt(value) && value >= 1 ? OK : fail("invalid-positive-int");
    case "non-empty-string":
      return isTrimmedNonEmpty(value) ? OK : fail("empty-string");
    case "non-empty-string-list":
      return checkStringArray(value, (s) =>
        isTrimmedNonEmpty(s) && !s.includes(",") ? null : "invalid-list-item",
      );
    case "non-empty-path":
      return checkPath(value, "any");
    case "absolute-path":
      return checkPath(value, "absolute");
    case "workspace-path":
    case "profile-dir-path":
      return checkPath(value, "dir");
    case "loopback-url":
      return checkUrl(value, "loopback");
    case "non-loopback-http-url":
      return checkUrl(value, "non-loopback-http");
    case "https-or-loopback-url":
      return checkUrl(value, "https-or-loopback");
    case "absolute-url":
      return checkUrl(value, "absolute");
    case "macos-bundle-id": {
      if (typeof value !== "string") return fail("invalid-bundle-id");
      const err = checkBundleId(value);
      return err === null ? OK : fail(err);
    }
    case "macos-bundle-id-list":
      return checkStringArray(value, checkBundleId, { caseInsensitiveUnique: true, maxItems: 64 });
    case "ios-target":
      return checkEnum(value, IOS_TARGETS, "invalid-ios-target");
    case "device-scheme-list":
      return checkStringArray(value, (s) => (SCHEME_RE.test(s) ? null : "invalid-scheme"));
    case "android-physical-serial-list":
      return checkStringArray(value, (s) => {
        if (!isTrimmedNonEmpty(s) || s.includes(",")) return "invalid-serial";
        return EMULATOR_SERIAL_RE.test(s) ? "emulator-serial-not-allowed" : null;
      });
    case "android-package-name":
      return typeof value === "string" && ANDROID_PACKAGE_RE.test(value)
        ? OK
        : fail("invalid-android-package");
    case "credentials-provider":
      return checkEnum(value, CREDENTIALS_PROVIDERS, "invalid-credentials-provider");
    case "credential-origins-map":
      return checkCredentialOriginsMap(value);
    case "captcha-provider":
      return checkEnum(value, CAPTCHA_PROVIDERS, "invalid-captcha-provider");
    case "secret-name-list":
      return checkStringArray(value, (s) =>
        SECRET_NAME_RE.test(s) ? null : "invalid-secret-name",
      );
  }
}

/** Serialise a validated typed JSON value into the string form its TS env reader parses. */
export function serializeSettingForEnv(value: unknown): string {
  if (typeof value === "boolean") return value ? "1" : "0";
  if (typeof value === "number") return String(value);
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.join(",");
  if (typeof value === "object" && value !== null) {
    return Object.entries(value as Record<string, readonly string[]>)
      .map(([k, list]) => `${k}=${list.join("|")}`)
      .join(",");
  }
  throw new Error(`cannot serialise setting value: ${JSON.stringify(value)}`);
}
