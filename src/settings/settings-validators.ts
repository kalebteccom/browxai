// Named value validators for the settings registry (RFC 0023 section 2.2).
//
// Each validator accepts the typed JSON value stored in the app settings file
// and matches what the daemon's own reader accepts after env serialisation.
// Canonical enum tables are imported directly from their owning modules so
// validators cannot drift from runtime readers.

import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve as resolvePosixPath } from "node:path";
import { ALL_CAPABILITIES, ALL_CONFIRM_HOOKS } from "../util/capabilities.js";
import { CHROMIUM_SANDBOX_MODES } from "../util/chromium-sandbox.js";
import { ACCOUNT_RE, ALL_PROVIDERS } from "../util/credentials-contract.js";
import { isValidNpmPackageName } from "../util/npm-package-name.js";
import { parseScopeEntry } from "../util/secret-scope.js";
import { TOOL_LIST_MODES } from "../util/tool-list.js";
import { TOOL_PROFILES } from "../util/tool-profile.js";
import { IMPLEMENTED_ENGINES } from "../engine/select.js";
import { builtInBan } from "../engine/adapters/desktop/desktop-permaban.js";

/** Maximum length for any single setting string value or list item (env spawn safety). */
export const MAX_SETTING_STRING_LENGTH = 4096;

/** Maximum number of items in any setting list or map. */
export const MAX_SETTING_LIST_ITEMS = 64;

/** Maximum entries per desktop permission list and max id length (RFC 0025 section 3.2). */
export const MAX_DESKTOP_LIST_ENTRIES = 256;
export const MAX_DESKTOP_ID_LENGTH = 1024;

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

export type ValueCheckResult = { ok: true } | { ok: false; code: string };

const OK: ValueCheckResult = { ok: true };
const fail = (code: string): ValueCheckResult => ({ ok: false, code });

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

const SCHEME_RE = /^[a-z][a-z0-9+.-]*$/;
const CAPABILITY_GATED_SCHEMES = new Set<string>([
  "file",
  "javascript",
  "chrome-extension",
  "moz-extension",
]);
const BUNDLE_ID_RE = /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;
const ANDROID_PACKAGE_RE = /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)+$/;
const EMULATOR_SERIAL_RE = /^emulator-\d+$/;
const SECRET_NAME_RE = /^[A-Z][A-Z0-9_]*$/;
const ATTACH_LOOPBACK_HOSTS = new Set<string>(["127.0.0.1", "localhost", "::1", "[::1]"]);
const CAPTCHA_LOOPBACK_HOSTS = new Set<string>(["127.0.0.1", "[::1]", "localhost"]);

/** Reject C0/DEL/C1 controls, Unicode line/paragraph separators, bidi controls/isolates,
 *  and zero-width/BOM characters that spoof paths, URLs, or UI display. */
function hasControlChar(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
    if (code >= 0x80 && code <= 0x9f) return true;
    if (code === 0x2028 || code === 0x2029) return true;
    if (
      code === 0x061c ||
      code === 0x200e ||
      code === 0x200f ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069)
    ) {
      return true;
    }
    if ((code >= 0x200b && code <= 0x200d) || code === 0xfeff) return true;
  }
  return false;
}

function isSafeInt(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && Number.isSafeInteger(v);
}

function isTrimmedNonEmpty(v: unknown): v is string {
  return (
    typeof v === "string" &&
    v.length > 0 &&
    v.length <= MAX_SETTING_STRING_LENGTH &&
    v.trim() === v &&
    !hasControlChar(v)
  );
}

function isIosLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h.endsWith(".localhost")) return true;
  if (h === "::1" || h === "::" || h === "0.0.0.0") return true;
  if (/^127\./.test(h)) return true;
  return /^::ffff:(127\.|7f[0-9a-f]{2}:|0\.0\.0\.0$|0:0$)/.test(h);
}

function normalizePosixSegments(segments: readonly string[]): string[] {
  const out: string[] = [];
  for (const seg of segments) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (out.length > 0) out.pop();
      continue;
    }
    out.push(seg);
  }
  return out;
}

function checkStringArray(
  v: unknown,
  itemCheck: (item: string) => string | null,
  opts: { caseInsensitiveUnique?: boolean; nonEmpty?: boolean; maxItems?: number } = {},
): ValueCheckResult {
  if (!Array.isArray(v)) return fail("not-a-list");
  if (opts.nonEmpty && v.length === 0) return fail("empty-list");
  const maxItems = opts.maxItems ?? MAX_SETTING_LIST_ITEMS;
  if (v.length > maxItems) return fail("too-many-items");
  const seen = new Set<string>();
  for (const item of v) {
    if (typeof item !== "string") return fail("item-not-string");
    if (item.length > MAX_SETTING_STRING_LENGTH) return fail("string-too-long");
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
  if (parsed.hostname.length === 0) return "invalid-origin";
  if (hasUrlUserinfo(item, parsed)) return "url-userinfo-not-allowed";
  // Strict origin form `scheme://host[:port]`: reject any path (including trailing `/`),
  // query (`?`), or fragment (`#`).
  const schemeSep = item.indexOf("://");
  if (schemeSep === -1) return "invalid-origin";
  const rest = item.slice(schemeSep + 3);
  if (/[/?#]/.test(rest)) return "invalid-origin";
  if (
    parsed.search !== "" ||
    parsed.hash !== "" ||
    (parsed.pathname !== "" && parsed.pathname !== "/")
  ) {
    return "invalid-origin";
  }
  return null;
}

function checkNavigateScheme(item: string): string | null {
  if (!SCHEME_RE.test(item)) return "invalid-scheme";
  if (CAPABILITY_GATED_SCHEMES.has(item)) return "capability-gated-scheme";
  return null;
}

function checkBundleId(item: string): string | null {
  if (item.length > MAX_DESKTOP_ID_LENGTH) return "string-too-long";
  if (!BUNDLE_ID_RE.test(item)) return "invalid-bundle-id";
  const ban = builtInBan({ platform: "macos", form: "bundle", value: item });
  if (ban) return ban.self ? "self-bundle-id" : "built-in-ban";
  return null;
}

/** Strip macOS Firmlink and volume-mount aliases (`/System/Volumes/Data/...`,
 *  and `/Volumes/<vol>` mounts pointing at home roots or the Data volume) before
 *  broad/app-support checks. */
function stripMacOSVolumeAlias(lower: readonly string[]): readonly string[] {
  let cur = lower;
  if (
    cur.length >= 3 &&
    cur[0] === "volumes" &&
    (cur[2] === "users" ||
      cur[2] === "home" ||
      (cur.length >= 5 && cur[2] === "system" && cur[3] === "volumes" && cur[4] === "data"))
  ) {
    cur = cur.slice(2);
  }
  if (cur.length >= 3 && cur[0] === "system" && cur[1] === "volumes" && cur[2] === "data") {
    cur = cur.slice(3);
  }
  return cur;
}

function isAppSupportRelative(rel: readonly string[]): boolean {
  if (rel.length === 0) return false;
  if (rel[0] === "library") {
    if (rel.length === 1) return true;
    if (rel.length === 2 && rel[1] === "application support") return true;
    return rel.length >= 3 && rel[1] === "application support" && rel[2] === "browxai";
  }
  // Windows equivalents: AppData/Local/Browxai and AppData/Roaming/browxai
  if (rel[0] === "appdata") {
    if (rel.length === 1) return true;
    if (rel.length === 2) return rel[1] === "local" || rel[1] === "roaming";
    return (rel[1] === "local" || rel[1] === "roaming") && rel[2] === "browxai";
  }
  return false;
}

function isWindowsDriveAbsolute(v: string): boolean {
  return v.length >= 3 && /^[A-Za-z]:[\\/]/.test(v);
}

function runtimeHomeSegmentLists(): string[][] {
  const out: string[][] = [];
  const add = (rawPath: string): void => {
    let tail: string;
    if (rawPath.startsWith("/")) tail = rawPath.slice(1);
    else if (isWindowsDriveAbsolute(rawPath)) tail = rawPath.slice(3);
    else return;
    const segs = stripMacOSVolumeAlias(
      normalizePosixSegments(tail.split(/[\\/]/)).map((s) => s.toLowerCase()),
    );
    if (segs.length === 0) return;
    const key = segs.join("/");
    if (!out.some((existing) => existing.join("/") === key)) {
      out.push([...segs]);
    }
  };
  const home = homedir();
  add(home);
  try {
    add(realpathSync(home));
  } catch {
    // Ignore when the runtime home directory does not exist on disk.
  }
  return out;
}

/** Check normalized lowercased POSIX path segments for overly broad targets or
 *  Browxai Application Support overlap across macOS, Linux, root, and runtime
 *  home directories (RFC 0023 section 4). */
function checkNormalizedDirSegments(rawLower: readonly string[]): string | null {
  const lower = stripMacOSVolumeAlias(rawLower);
  if (lower.length === 0) return "path-too-broad";
  if ((lower[0] === "users" || lower[0] === "home") && lower.length <= 2) {
    return "path-too-broad";
  }
  if (lower[0] === "root" && lower.length === 1) {
    return "path-too-broad";
  }
  if (lower[0] === "var" && lower[1] === "root" && lower.length === 2) {
    return "path-too-broad";
  }
  if (lower[0] === "private" && lower[1] === "var" && lower[2] === "root" && lower.length === 3) {
    return "path-too-broad";
  }
  if ((lower[0] === "users" || lower[0] === "home") && lower.length >= 3) {
    if (isAppSupportRelative(lower.slice(2))) return "path-app-support";
  }
  if (lower[0] === "root" && lower.length >= 2) {
    if (isAppSupportRelative(lower.slice(1))) return "path-app-support";
  }
  if (lower[0] === "var" && lower[1] === "root" && lower.length >= 3) {
    if (isAppSupportRelative(lower.slice(2))) return "path-app-support";
  }
  if (lower[0] === "private" && lower[1] === "var" && lower[2] === "root" && lower.length >= 4) {
    if (isAppSupportRelative(lower.slice(3))) return "path-app-support";
  }
  for (const homeSegs of runtimeHomeSegmentLists()) {
    if (lower.length < homeSegs.length) continue;
    let matches = true;
    for (let i = 0; i < homeSegs.length; i++) {
      if (lower[i] !== homeSegs[i]) {
        matches = false;
        break;
      }
    }
    if (!matches) continue;
    if (lower.length === homeSegs.length) return "path-too-broad";
    if (isAppSupportRelative(lower.slice(homeSegs.length))) return "path-app-support";
  }
  return null;
}

type DiskPathResolution =
  { kind: "resolved"; path: string } | { kind: "not-found" } | { kind: "symlink-loop" };

/** Resolve an absolute path (or its nearest existing ancestor) through `realpathSync`,
 *  also following dangling symlinks up to 16 hops so a symlink pointing into
 *  Application Support is caught even when its leaf target does not exist yet.
 *  Exceeding 16 hops or hitting a symlink loop fails CLOSED with `symlink-loop`. */
function resolveOnDiskDirPath(absPath: string): DiskPathResolution {
  let current = absPath;
  const visitedLinks = new Set<string>();
  // cap: 16 symlink hops to prevent symlink loops (exceeding fails closed).
  for (let hops = 0; hops < 16; hops++) {
    const tail: string[] = [];
    let probe = current;
    let followedDangling = false;
    // cap: 256 ancestor steps.
    for (let step = 0; step < 256; step++) {
      try {
        const real = realpathSync(probe);
        const resolved = tail.length === 0 ? real : resolvePosixPath(real, ...tail.reverse());
        return { kind: "resolved", path: resolved };
      } catch (err) {
        if ((err as NodeJS.ErrnoException | undefined)?.code === "ELOOP") {
          return { kind: "symlink-loop" };
        }
        // Check whether `probe` itself is a dangling symlink before climbing to its parent.
        try {
          const st = lstatSync(probe);
          if (st.isSymbolicLink()) {
            if (visitedLinks.has(probe)) return { kind: "symlink-loop" };
            visitedLinks.add(probe);
            const target = readlinkSync(probe);
            const joined = resolvePosixPath(dirname(probe), target);
            current = tail.length === 0 ? joined : resolvePosixPath(joined, ...tail.reverse());
            followedDangling = true;
            break;
          }
        } catch (lstatErr) {
          if ((lstatErr as NodeJS.ErrnoException | undefined)?.code === "ELOOP") {
            return { kind: "symlink-loop" };
          }
          // Does not exist on disk yet; walk up to parent.
        }
        const parent = dirname(probe);
        if (parent === probe) return { kind: "not-found" };
        const base = probe.slice(
          parent.endsWith("/") || parent.endsWith("\\") ? parent.length : parent.length + 1,
        );
        if (base) tail.push(base);
        probe = parent;
      }
    }
    if (!followedDangling) return { kind: "not-found" };
  }
  return { kind: "symlink-loop" };
}

/** Normalize a validated workspace/profile directory path lexically (resolving `.`
 *  and `..` so the returned path never carries `..`), or return null when invalid. */
export function normalizeSettingDirPath(
  v: string,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (!isTrimmedNonEmpty(v)) return null;
  if (v === "~") return null;
  if (v.startsWith("~/")) {
    const relRaw = v.slice(2).split("/");
    const out: string[] = [];
    for (const seg of relRaw) {
      if (seg === "" || seg === ".") continue;
      if (seg === "..") {
        if (out.length === 0) return null;
        out.pop();
        continue;
      }
      out.push(seg);
    }
    if (out.length === 0) return null;
    return `~/${out.join("/")}`;
  }
  if (v.startsWith("/")) {
    const segs = normalizePosixSegments(v.slice(1).split("/"));
    if (segs.length === 0) return null;
    return `/${segs.join("/")}`;
  }
  if (platform === "win32" && isWindowsDriveAbsolute(v)) {
    const drive = v.slice(0, 2);
    const segs = normalizePosixSegments(v.slice(3).split(/[\\/]/));
    if (segs.length === 0) return null;
    return `${drive}\\${segs.join("\\")}`;
  }
  return null;
}

function checkPath(
  v: unknown,
  mode: "absolute" | "dir",
  platform: NodeJS.Platform = process.platform,
): ValueCheckResult {
  if (typeof v !== "string") return fail("invalid-path");
  if (v.length > MAX_SETTING_STRING_LENGTH) return fail("string-too-long");
  if (!isTrimmedNonEmpty(v)) return fail("invalid-path");
  if (mode === "absolute") {
    if (v.startsWith("/")) {
      const segs = normalizePosixSegments(v.slice(1).split("/"));
      if (segs.length === 0) return fail("path-too-broad");
      if (`/${segs.join("/")}` !== v) return fail("path-not-normalized");
      return OK;
    }
    if (platform === "win32" && isWindowsDriveAbsolute(v)) {
      const drive = v.slice(0, 2);
      const segs = normalizePosixSegments(v.slice(3).split(/[\\/]/));
      if (segs.length === 0) return fail("path-too-broad");
      if (`${drive}\\${segs.join("\\")}` !== v) return fail("path-not-normalized");
      return OK;
    }
    return fail("path-not-absolute");
  }

  // RFC 0023 section 4 refusals for workspace-path and profile-dir-path:
  // normalize `.`, `..`, repeated separators, and macOS Firmlink/volume aliases,
  // then re-check the realpath-resolved target on disk to block symlinks into
  // App Support. Mirrors SettingsValidators.cs for Windows drive-absolute paths
  // when running on win32.
  if (platform === "win32" && isWindowsDriveAbsolute(v)) {
    const drive = v.slice(0, 2);
    const segs = normalizePosixSegments(v.slice(3).split(/[\\/]/));
    const lexicalErr = checkNormalizedDirSegments(segs.map((s) => s.toLowerCase()));
    if (lexicalErr !== null) return fail(lexicalErr);
    if (process.platform === "win32") {
      const expandedWin = `${drive}\\${segs.join("\\")}`;
      const resolution = resolveOnDiskDirPath(expandedWin);
      if (resolution.kind === "symlink-loop") return fail("path-not-normalized");
      if (resolution.kind === "resolved") {
        const resolvedTail = isWindowsDriveAbsolute(resolution.path)
          ? resolution.path.slice(3)
          : resolution.path.replace(/^\/+/, "");
        const resolvedSegs = normalizePosixSegments(resolvedTail.split(/[\\/]/));
        const resolvedErr = checkNormalizedDirSegments(resolvedSegs.map((s) => s.toLowerCase()));
        if (resolvedErr !== null) return fail(resolvedErr);
      }
    }
    return OK;
  }

  let rawSegs: string[];
  let escapesTilde = false;
  let expandedAbs: string;
  if (v === "~") {
    rawSegs = ["Users", "__home__"];
    expandedAbs = homedir();
  } else if (v.startsWith("~/")) {
    const relSegs = v.slice(2).split("/");
    rawSegs = ["Users", "__home__", ...relSegs];
    let depth = 0;
    for (const seg of relSegs) {
      if (seg === "" || seg === ".") continue;
      if (seg === "..") {
        if (depth === 0) {
          escapesTilde = true;
          break;
        }
        depth -= 1;
      } else {
        depth += 1;
      }
    }
    const home = homedir();
    if (isWindowsDriveAbsolute(home)) {
      const drive = home.slice(0, 2);
      const homeSegs = home.slice(3).split(/[\\/]/);
      const normExpanded = normalizePosixSegments([...homeSegs, ...relSegs]);
      expandedAbs = `${drive}\\${normExpanded.join("\\")}`;
    } else {
      const homeSegs = home.replace(/^\/+/, "").split("/");
      const normExpanded = normalizePosixSegments([...homeSegs, ...relSegs]);
      expandedAbs = `/${normExpanded.join("/")}`;
    }
  } else if (v.startsWith("/")) {
    rawSegs = v.slice(1).split("/");
    const normSegs = normalizePosixSegments(rawSegs);
    expandedAbs = `/${normSegs.join("/")}`;
  } else {
    return fail("path-not-absolute");
  }

  const segs = normalizePosixSegments(rawSegs);
  const lexicalErr = checkNormalizedDirSegments(segs.map((s) => s.toLowerCase()));
  if (lexicalErr !== null) return fail(lexicalErr);
  if (escapesTilde) return fail("path-not-normalized");

  const resolution = resolveOnDiskDirPath(expandedAbs);
  if (resolution.kind === "symlink-loop") return fail("path-not-normalized");
  if (resolution.kind === "resolved") {
    const resolvedTail = isWindowsDriveAbsolute(resolution.path)
      ? resolution.path.slice(3)
      : resolution.path.replace(/^\/+/, "");
    const resolvedSegs = normalizePosixSegments(resolvedTail.split(/[\\/]/));
    const resolvedErr = checkNormalizedDirSegments(resolvedSegs.map((s) => s.toLowerCase()));
    if (resolvedErr !== null) return fail(resolvedErr);
  }
  return OK;
}

function hasUrlUserinfo(raw: string, parsed: URL): boolean {
  if (parsed.username !== "" || parsed.password !== "") return true;
  const schemeSep = raw.indexOf("://");
  if (schemeSep === -1) return false;
  const authority = raw.slice(schemeSep + 3).split(/[/?#]/, 1)[0] ?? "";
  return authority.includes("@");
}

function checkUrl(
  v: unknown,
  mode: "loopback" | "non-loopback-http" | "https-or-loopback" | "absolute",
): ValueCheckResult {
  if (typeof v !== "string") return fail("invalid-url");
  if (v.length > MAX_SETTING_STRING_LENGTH) return fail("string-too-long");
  if (!isTrimmedNonEmpty(v)) return fail("invalid-url");
  let url: URL;
  try {
    url = new URL(v);
  } catch {
    return fail("invalid-url");
  }
  if (mode === "absolute") return OK;
  if (hasUrlUserinfo(v, url)) return fail("url-userinfo-not-allowed");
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
  const entries = Object.entries(v as Record<string, unknown>);
  if (entries.length > MAX_SETTING_LIST_ITEMS) return fail("too-many-items");
  for (const [account, origins] of entries) {
    if (account.length > MAX_SETTING_STRING_LENGTH) return fail("string-too-long");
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
  if (typeof v !== "string") return fail(code);
  if (v.length > MAX_SETTING_STRING_LENGTH) return fail("string-too-long");
  return allowed.has(v) ? OK : fail(code);
}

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
