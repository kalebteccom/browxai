// Named value validators for the settings registry (RFC 0023 section 2.2).
//
// Each validator accepts the typed JSON value stored in the app settings file
// and matches what the daemon's own reader accepts after env serialisation.
// Canonical enum tables are imported directly from their owning modules so
// validators cannot drift from runtime readers.

import { ALL_CAPABILITIES, ALL_CONFIRM_HOOKS } from "../util/capabilities.js";
import { CHROMIUM_SANDBOX_MODES } from "../util/chromium-sandbox.js";
import { ALL_PROVIDERS } from "../util/credentials-contract.js";
import { isValidNpmPackageName } from "../util/npm-package-name.js";
import { TOOL_LIST_MODES } from "../util/tool-list.js";
import { TOOL_PROFILES } from "../util/tool-profile.js";
import { IMPLEMENTED_ENGINES } from "../engine/select.js";
import {
  MAX_DESKTOP_ID_LENGTH,
  MAX_DESKTOP_LIST_ENTRIES,
  MAX_SETTING_LIST_ITEMS,
  MAX_SETTING_STRING_LENGTH,
  OK,
  SCHEME_RE,
  checkBundleId,
  checkCredentialOriginsMap,
  checkEnum,
  checkNavigateScheme,
  checkOrigin,
  checkStringArray,
  checkUrl,
  checkViewport,
  fail,
  isSafeInt,
  isTrimmedNonEmpty,
  type ValueCheckResult,
} from "./settings-validators-lists.js";
import { checkPath, normalizeSettingDirPath } from "./settings-validators-paths.js";

export {
  MAX_DESKTOP_ID_LENGTH,
  MAX_DESKTOP_LIST_ENTRIES,
  MAX_SETTING_LIST_ITEMS,
  MAX_SETTING_STRING_LENGTH,
  normalizeSettingDirPath,
  type ValueCheckResult,
};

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
  "npm-package-name-list",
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

/** Capabilities excluded from the settings file by hard line H1. */
const HARD_LINE_CAPABILITIES = new Set<string>(["operator-channel", "live-view"]);
const SETTABLE_CAPABILITIES = new Set<string>(
  ALL_CAPABILITIES.filter((c) => !HARD_LINE_CAPABILITIES.has(c)),
);

const CONFIRM_HOOKS = new Set<string>(ALL_CONFIRM_HOOKS);
const ENGINE_KINDS = new Set<string>(IMPLEMENTED_ENGINES);
const IOS_TARGETS = new Set<string>(["simulator", "device"]);
const CAPTCHA_PROVIDERS = new Set<string>(["2captcha", "capmonster"]);
const CREDENTIALS_PROVIDERS = new Set<string>(ALL_PROVIDERS);
const SANDBOX_MODES = new Set<string>(CHROMIUM_SANDBOX_MODES);
const LIST_MODES = new Set<string>(TOOL_LIST_MODES);
const PROFILES = new Set<string>(TOOL_PROFILES);

const ANDROID_PACKAGE_RE = /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)+$/;
const EMULATOR_SERIAL_RE = /^emulator-\d+$/;
const SECRET_NAME_RE = /^[A-Z][A-Z0-9_]*$/;

export interface ValidateSettingOptions {
  readonly platform?: NodeJS.Platform;
}

/** Validate one typed JSON setting value against a named registry validator. */
export function validateSettingValue(
  validator: SettingValidatorName,
  value: unknown,
  opts?: ValidateSettingOptions,
): ValueCheckResult {
  const platform = opts?.platform ?? process.platform;
  switch (validator) {
    case "capability-list":
      return checkStringArray(
        value,
        (c) => (SETTABLE_CAPABILITIES.has(c) ? null : "invalid-capability"),
        { nonEmpty: true },
      );
    case "confirm-hook-list":
      return checkStringArray(
        value,
        (h) => (CONFIRM_HOOKS.has(h) ? null : "invalid-confirm-hook"),
        { nonEmpty: true },
      );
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
      if (typeof value !== "string") return fail("invalid-channel");
      if (value.length > MAX_SETTING_STRING_LENGTH) return fail("string-too-long");
      return isTrimmedNonEmpty(value) && !/\s/.test(value) ? OK : fail("invalid-channel");
    case "firefox-channel":
      if (typeof value !== "string") return fail("invalid-firefox-channel");
      if (value.length > MAX_SETTING_STRING_LENGTH) return fail("string-too-long");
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
      if (typeof value !== "string") return fail("empty-string");
      if (value.length > MAX_SETTING_STRING_LENGTH) return fail("string-too-long");
      return isTrimmedNonEmpty(value) ? OK : fail("empty-string");
    case "non-empty-string-list":
      return checkStringArray(value, (s) =>
        isTrimmedNonEmpty(s) && !s.includes(",") ? null : "invalid-list-item",
      );
    case "npm-package-name-list":
      return checkStringArray(value, (s) =>
        isValidNpmPackageName(s) ? null : "invalid-npm-package-name",
      );
    case "absolute-path":
      return checkPath(value, "absolute", platform);
    case "workspace-path":
    case "profile-dir-path":
      return checkPath(value, "dir", platform);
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
      return checkStringArray(value, checkBundleId, {
        caseInsensitiveUnique: true,
        maxItems: MAX_DESKTOP_LIST_ENTRIES,
      });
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
      if (typeof value !== "string") return fail("invalid-android-package");
      if (value.length > MAX_SETTING_STRING_LENGTH) return fail("string-too-long");
      return ANDROID_PACKAGE_RE.test(value) ? OK : fail("invalid-android-package");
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
