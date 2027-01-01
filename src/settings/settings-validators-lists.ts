// Shared primitives and list, URL, origin, bundle-ID, viewport, and map
// validators for the settings registry (RFC 0023 section 2.2).

import { ACCOUNT_RE } from "../util/credentials-contract.js";
import { parseScopeEntry } from "../util/secret-scope.js";
import { builtInBan } from "../engine/adapters/desktop/desktop-permaban.js";

/** Maximum length for any single setting string value or list item (env spawn safety). */
export const MAX_SETTING_STRING_LENGTH = 4096;

/** Maximum number of items in any setting list or map. */
export const MAX_SETTING_LIST_ITEMS = 64;

/** Maximum entries per desktop permission list and max id length (RFC 0025 section 3.2). */
export const MAX_DESKTOP_LIST_ENTRIES = 256;
export const MAX_DESKTOP_ID_LENGTH = 1024;

export type ValueCheckResult = { ok: true } | { ok: false; code: string };

export const OK: ValueCheckResult = { ok: true };
export const fail = (code: string): ValueCheckResult => ({ ok: false, code });

export const SCHEME_RE = /^[a-z][a-z0-9+.-]*$/;
const CAPABILITY_GATED_SCHEMES = new Set<string>([
  "file",
  "javascript",
  "chrome-extension",
  "moz-extension",
]);
const BUNDLE_ID_RE = /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;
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

export function isSafeInt(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && Number.isSafeInteger(v);
}

export function isTrimmedNonEmpty(v: unknown): v is string {
  return (
    typeof v === "string" &&
    v.length > 0 &&
    v.length <= MAX_SETTING_STRING_LENGTH &&
    v.trim() === v &&
    !hasControlChar(v)
  );
}

function isIosLoopbackHost(hostname: string): boolean {
  const h = hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");
  if (h === "localhost" || h.endsWith(".localhost")) return true;
  if (h === "::1" || h === "::" || h === "0.0.0.0") return true;
  if (/^127\./.test(h)) return true;
  return /^::ffff:(127\.|7f[0-9a-f]{2}:|0\.0\.0\.0$|0:0$)/.test(h);
}

function hasUrlUserinfo(raw: string, parsed: URL): boolean {
  if (parsed.username !== "" || parsed.password !== "") return true;
  const schemeSep = raw.indexOf("://");
  if (schemeSep === -1) return false;
  const authority = raw.slice(schemeSep + 3).split(/[/?#]/, 1)[0] ?? "";
  return authority.includes("@");
}

export function checkStringArray(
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

export function checkOrigin(item: string): string | null {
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
  if (/[\\/?#]/.test(rest)) return "invalid-origin";
  if (
    parsed.search !== "" ||
    parsed.hash !== "" ||
    (parsed.pathname !== "" && parsed.pathname !== "/")
  ) {
    return "invalid-origin";
  }
  return null;
}

export function checkNavigateScheme(item: string): string | null {
  if (!SCHEME_RE.test(item)) return "invalid-scheme";
  if (CAPABILITY_GATED_SCHEMES.has(item)) return "capability-gated-scheme";
  return null;
}

export function checkBundleId(item: string): string | null {
  if (item.length > MAX_DESKTOP_ID_LENGTH) return "string-too-long";
  if (!BUNDLE_ID_RE.test(item)) return "invalid-bundle-id";
  const ban = builtInBan({ platform: "macos", form: "bundle", value: item });
  if (ban) return ban.self ? "self-bundle-id" : "built-in-ban";
  return null;
}

export function checkUrl(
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

export function checkViewport(v: unknown): ValueCheckResult {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return fail("not-an-object");
  const obj = v as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length !== 2 || !("width" in obj) || !("height" in obj)) return fail("invalid-viewport");
  if (!isSafeInt(obj.width) || obj.width <= 0 || !isSafeInt(obj.height) || obj.height <= 0) {
    return fail("invalid-viewport");
  }
  return OK;
}

export function checkCredentialOriginsMap(v: unknown): ValueCheckResult {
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

export function checkEnum(
  v: unknown,
  allowed: ReadonlySet<string>,
  code: string,
): ValueCheckResult {
  if (typeof v !== "string") return fail(code);
  if (v.length > MAX_SETTING_STRING_LENGTH) return fail("string-too-long");
  return allowed.has(v) ? OK : fail(code);
}
