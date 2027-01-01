// Centralized URL/identity redaction for everything that leaves the server
// carrying *captured* page traffic — HTTP request lists, WebSocket/SSE frame
// endpoints, and URL substrings inside console / page-error text.
//
// browxai output is meant to be shareable (issue repros, adoption reports)
// and the server is heading public, so this is a default-on posture, not a
// per-call opt-in: credential / identity-bearing material (query strings,
// fragments, userinfo, token-shaped path segments) is stripped at the egress
// boundary while the analytically useful shape — scheme, host, path pattern —
// is preserved. One implementation; HTTP / WS / SSE / console all route here.

/** A single path segment → itself, or `:id` when it looks like an identifier
 *  or an opaque credential/token (numeric, UUID, long hex, or a long
 *  high-entropy token). Conservative on length so human-readable route words
 *  ("profile", "avatar", "v2") are preserved. */
export function patterniseSegment(seg: string): string {
  if (!seg) return seg;
  if (/^\d+$/.test(seg)) return ":id";
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(seg)) return ":id";
  if (/^[0-9a-f]{12,}$/i.test(seg)) return ":id";
  // Opaque token / JWT-ish: long, only token-safe chars, and mixes a letter
  // with a digit (route words like "documentation" never match — no digit).
  if (
    seg.length >= 20 &&
    /^[A-Za-z0-9._~-]+$/.test(seg) &&
    /[A-Za-z]/.test(seg) &&
    /\d/.test(seg)
  ) {
    return ":id";
  }
  return seg;
}

export interface SanitizeUrlOptions {
  /** Preserve a trailing static asset filename (.js, .mjs, .cjs, .css, .wasm, .map)
   *  even when it contains a content hash that looks like an opaque token.
   *  Earlier path segments, userinfo, query strings and fragments are still redacted. */
  preserveAssetFilename?: boolean;
}

const STATIC_ASSET_FILENAME_RE = /^[A-Za-z0-9._~-]+\.(?:[mc]?js|css|wasm|map)$/i;

/** True when a final path segment is a static asset filename whose hashed name
 *  should stay readable (e.g. in coverage reports). Rejects dot-prefixed bare
 *  extensions like ".js". */
function isStaticAssetFilename(seg: string): boolean {
  return !seg.startsWith(".") && STATIC_ASSET_FILENAME_RE.test(seg);
}

/** Patternise every segment of a pathname. */
export function patternisePath(pathname: string, opts?: SanitizeUrlOptions): string {
  const parts = pathname.split("/");
  const lastIdx = parts.length - 1;
  return parts
    .map((seg, idx) =>
      opts?.preserveAssetFilename && idx === lastIdx && isStaticAssetFilename(seg)
        ? seg
        : patterniseSegment(seg),
    )
    .join("/");
}

const OPAQUE_PROTOCOLS = new Set(["blob:", "data:", "filesystem:", "view-source:", "javascript:"]);

/**
 * Redact a single URL: keep scheme + host + patternised path; drop the query
 * string, fragment, and any `user:pass@` userinfo. A present-but-stripped
 * query/fragment is signalled with `?…` / `#…` so the agent still knows it
 * existed without seeing its contents. Opaque schemes (`blob:`, `data:`,
 * `filesystem:`, `view-source:`, `javascript:`) collapse to just the scheme -
 * their body can itself embed a full URL. Non-URL input is returned unchanged.
 */
export function sanitizeUrl(raw: string, opts?: SanitizeUrlOptions): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return raw;
  }
  if (OPAQUE_PROTOCOLS.has(u.protocol)) return `${u.protocol}…`;
  const path = patternisePath(u.pathname, opts);
  const q = u.search ? "?…" : "";
  const frag = u.hash ? "#…" : "";
  // u.origin excludes userinfo; for ws/wss/http/https it is `scheme://host`.
  const base = u.origin && u.origin !== "null" ? u.origin : `${u.protocol}//${u.host}`;
  return `${base}${path}${q}${frag}`;
}

/** Strip only `user:pass@` userinfo from a URL while preserving its path, query
 *  string, and fragment (for HAR records that scrub credentials without
 *  collapsing queries). Falls back to `sanitizeUrlsInText` when unparseable. */
export function stripUrlUserinfo(raw: string): string {
  if (!raw) return raw;
  try {
    const u = new URL(raw);
    if (!u.username && !u.password) return raw;
    u.username = "";
    u.password = "";
    return u.href;
  } catch {
    return sanitizeUrlsInText(raw);
  }
}

/**
 * A URL as a log line prints it. A URL with a host, and a `file:`, `blob:` or
 * `data:` URL, goes through `sanitizeUrl`, so the log shows it the way tool
 * output does: no userinfo, `?…` for a query, `#…` for a fragment. Anything
 * else (`about:blank`, a bare `host:port`, text that is no URL) has no
 * structure to parse, so it is cut at its first `?` or `#` and whatever sits
 * before an `@` in front of the path is dropped.
 */
export function redactUrlForLog(raw: string, opts?: SanitizeUrlOptions): string {
  let u: URL | null = null;
  try {
    u = new URL(raw);
  } catch {
    u = null;
  }
  if (u && (u.host || u.protocol === "file:" || OPAQUE_PROTOCOLS.has(u.protocol))) {
    return sanitizeUrl(raw, opts);
  }
  const cut = raw.search(/[?#]/);
  const head = cut === -1 ? raw : raw.slice(0, cut);
  const mark = cut === -1 ? "" : `${raw[cut]}…`;
  const slash = head.indexOf("/");
  const authority = slash === -1 ? head : head.slice(0, slash);
  const at = authority.lastIndexOf("@");
  return `${at === -1 ? head : head.slice(at + 1)}${mark}`;
}

const URL_SCHEME_SRC =
  "(?<![A-Za-z])(?:https?|wss?|s?ftp|postgres(?:ql)?|mysql|rediss?|mongodb(?:\\+srv)?|amqps?):\\/\\/";

// URL occurrences inside free text (console messages, page-error strings, logs).
// A URL ends at whitespace, a quote, an angle bracket or a closing bracket,
// other than those of an IPv6 host. The group is what follows a closing bracket,
// up to the next URL: it may be the rest of this one (`?f[0]=1&k=v`) or
// credentials whose password held a closing bracket (`user:p)ss@host`).
const URL_IN_TEXT = new RegExp(
  `${URL_SCHEME_SRC}(?:(?:[^\\s"'<>\`)\\]}/?#@]*@)?\\[[\\da-f:.]+\\](?:(?!${URL_SCHEME_SRC})[^\\s"'<>\`)\\]}])*|[^\\s"'<>\`)\\]}]+)([)\\]}](?:(?!${URL_SCHEME_SRC})[^\\s"'<>\`])*)?`,
  "gi",
);

/** `text` cut at its first `?` or `#` that has something after it. */
function cutQuery(text: string): string | undefined {
  const at = text.search(/[?#]./);
  return at === -1 ? undefined : `${text.slice(0, at + 1)}…`;
}

/** The brackets and punctuation that end `text`. */
function closingPunctuation(text: string): string {
  let at = text.length;
  while (at > 0 && ")]}.,;:".includes(text[at - 1]!)) at--;
  return text.slice(at);
}

/** Index of the last `@` inside the authority portion (before the first `/`,
 *  `?`, or `#`) of `body` (the substring after `://`), or `-1` when none. */
function authorityAtIndex(body: string): number {
  const authEnd = body.search(/[/?#]/);
  if (authEnd === 0) return -1;
  return authEnd === -1 ? body.lastIndexOf("@") : body.lastIndexOf("@", authEnd - 1);
}

/** Drop `userinfo@` from an unparseable URL's authority while keeping its scheme. */
function stripUnparseableUserinfo(url: string): string {
  const schemeEnd = url.indexOf("://");
  if (schemeEnd === -1) return url;
  const body = url.slice(schemeEnd + 3);
  const at = authorityAtIndex(body);
  return at === -1 ? url : url.slice(0, schemeEnd + 3) + body.slice(at + 1);
}

/** Return `\` when `match` ends with an odd run of backslashes right before
 *  `"` in `source`, so a JSON-escaping backslash is not consumed into the URL. */
function trailingJsonEscape(match: string, end: number, source: string): string {
  if (source[end] !== '"') return "";
  let backslashes = 0;
  for (let i = match.length - 1; i >= 0 && match[i] === "\\"; i--) backslashes++;
  return backslashes % 2 === 1 ? "\\" : "";
}

/** Replace a single `URL_IN_TEXT` match with its sanitised form. */
function replaceUrlMatch(
  match: string,
  rest: string | undefined = "",
  offset = 0,
  source = "",
): string {
  const jsonEscape = trailingJsonEscape(match, offset + match.length, source);
  const full = jsonEscape ? match.slice(0, -1) : match;
  const tail = jsonEscape && rest.length > 0 ? rest.slice(0, -1) : rest;
  const url = full.slice(0, full.length - tail.length);
  // If userinfo contained `)`/`]`/`}` (a password such as `p)ss`),
  // the closing bracket split the match before `@`, placing `@` inside `tail`.
  // Strip everything through the last authority `@` across `full` and re-sanitise
  // the credential-free remainder so password characters can never leak.
  const schemeEnd = full.indexOf("://");
  if (schemeEnd !== -1 && tail.length > 0) {
    const body = full.slice(schemeEnd + 3);
    const at = authorityAtIndex(body);
    if (at !== -1 && schemeEnd + 3 + at >= url.length) {
      const afterAt = body.slice(at + 1);
      const prefix = full.slice(0, schemeEnd + 3);
      if (!afterAt || ")]}".includes(afterAt[0]!)) {
        const cut = cutQuery(afterAt);
        return (
          prefix + (cut === undefined ? afterAt : cut + closingPunctuation(afterAt)) + jsonEscape
        );
      }
      return sanitizeUrlsInText(prefix + afterAt) + jsonEscape;
    }
  }
  const rawSafe = sanitizeUrl(url);
  // `sanitizeUrl` returns text it cannot parse as it is.
  const safe = rawSafe === url ? stripUnparseableUserinfo(url) : rawSafe;
  if (/[?#]/.test(url)) {
    const out = rawSafe === url ? (cutQuery(safe) ?? safe) : safe;
    return out + closingPunctuation(tail) + jsonEscape;
  }
  const cut = cutQuery(tail);
  return safe + (cut === undefined ? tail : cut + closingPunctuation(tail)) + jsonEscape;
}

/** Replace every URL substring in arbitrary text with its sanitized form.
 *  Leaves all non-URL text untouched. */
export function sanitizeUrlsInText(text: string): string {
  return text.replace(URL_IN_TEXT, replaceUrlMatch);
}

/** Sanitise URLs in `text` while tracking the output offset that corresponds
 *  to `safeRawEnd` in the input. Used by mask-first cut helpers so an earlier
 *  URL shrinking and a tail URL expanding (e.g. `/1` → `/:id` or UTF-8
 *  percent-encoding) can never shift the cut boundary into an unsafe tail. Any
 *  URL match crossing `safeRawEnd` places `safeEnd` strictly before it. */
export function sanitizeUrlsInTextWithSafeEnd(
  text: string,
  safeRawEnd: number,
): { text: string; safeEnd: number } {
  const safeEndIn = Math.max(0, Math.min(text.length, safeRawEnd));
  if (safeEndIn === 0) return { text: sanitizeUrlsInText(text), safeEnd: 0 };
  let cursor = 0;
  let out = "";
  let safeOutEnd = -1;
  for (const m of text.matchAll(URL_IN_TEXT)) {
    const index = m.index ?? 0;
    const full = m[0];
    if (safeOutEnd === -1 && index >= safeEndIn) {
      safeOutEnd = out.length + (safeEndIn - cursor);
    }
    out += text.slice(cursor, index);
    if (safeOutEnd === -1 && index + full.length > safeEndIn) {
      safeOutEnd = out.length;
    }
    out += replaceUrlMatch(full, m[1], index, text);
    cursor = index + full.length;
  }
  if (safeOutEnd === -1) {
    safeOutEnd = out.length + Math.max(0, safeEndIn - cursor);
  }
  out += text.slice(cursor);
  return { text: out, safeEnd: Math.max(0, Math.min(out.length, safeOutEnd)) };
}
