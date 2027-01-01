// `asset_export` naming helpers — the engine-blind, pure string transforms that
// turn a response URL into a safe on-disk filename and disambiguate collisions.
//
// These carry no CDP/Playwright dependency: given a string in, they hand a
// sanitised filename out. Kept apart from the fetch+persist orchestration in
// `asset-export.ts` so the filename posture (mirrors `downloads.sanitiseFilename`)
// can be reasoned about — and unit-tested — without spinning a NetworkBuffer.

import { randomBytes } from "node:crypto";
import { trimFilenameEdges } from "../util/filename-edges.js";
import { basename } from "node:path";
import type { Mask } from "../util/frame-cap.js";
import { toDiskName } from "../util/filename-chars.js";

/** Cap on the on-disk filename length, accounting for the `-N` collision
 *  suffix room and 255-byte filesystem name limits. */
const FILENAME_MAX_CHARS = 200;

/** Replace NUL, ASCII control bytes (0x00-0x1f, 0x7f), and path separators
 *  (`/`, `\`) with `_` using character codes rather than a control regex. */
export function stripControlAndSeparators(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    out += code <= 0x1f || code === 0x7f || code === 0x2f || code === 0x5c ? "_" : raw.charAt(i);
  }
  return out;
}

/** Sanitise a URL-derived asset filename. Same posture as
 *  `downloads.sanitiseFilename`:
 *    - strip path separators (`/`, `\`) and NUL/control bytes — collapses any
 *      traversal attempt to a flat filename.
 *    - collapse runs of dots so the literal `..` substring never survives.
 *    - strip leading dots so we don't write a hidden file.
 *    - cap length (leaves room for a `-N` collision suffix).
 *    - empty / all-stripped → fall back to `"asset"`.
 *    - replace the characters Windows refuses in a file name (`<>:"|?*`) with
 *      `_`, strip trailing dots and spaces, and prefix Windows reserved device
 *      names (`CON`, `PRN`, `AUX`, `NUL`, `COM1`-`COM9`, `LPT1`-`LPT9`) with
 *      `_`, so a masked name `<NAME>` is written as `_NAME_`. The manifest's
 *      `savedAs` is this on-disk name; the masked form stays in `url`.
 *  Exported for unit tests. */
export function sanitiseAssetFilename(raw: string): string {
  if (typeof raw !== "string") return "asset";
  // strip NUL + control bytes (0x00-0x1f, 0x7f) and path separators.
  let name = stripControlAndSeparators(raw);
  // collapse runs of dots ("../.." → ".") so the literal substring `..`
  // never survives — eliminates "looks-like-traversal" even though the
  // lack of separators already makes traversal impossible.
  name = name.replace(/\.{2,}/g, ".");
  // collapse repeated underscores from the strip pass.
  name = name.replace(/_+/g, "_");
  // strip leading dots so we don't write a hidden file.
  name = name.replace(/^\.+/, "");
  // strip leading/trailing whitespace, dots, underscores — these only exist
  // because of the strip passes above.
  name = trimFilenameEdges(name);
  if (name.length > FILENAME_MAX_CHARS) name = name.slice(0, FILENAME_MAX_CHARS);
  if (!name) return "asset";
  let disk = toDiskName(name);
  if (disk.length > FILENAME_MAX_CHARS) {
    disk = disk.slice(0, FILENAME_MAX_CHARS).replace(/[. ]+$/, "");
  }
  return disk || "asset";
}

/** Opaque URL schemes whose body can embed secrets, raw payloads, or wrapped
 *  URLs with userinfo (mirrors `src/util/url-sanitizer.ts`). */
const OPAQUE_PROTOCOLS = new Set(["blob:", "data:", "filesystem:", "view-source:", "javascript:"]);
const MAX_OPAQUE_SCHEME_LEN = 12; // "view-source:".length

/** Return the canonical opaque scheme (`"data:"`, `"blob:"`, …) when an
 *  unparseable string begins with an opaque scheme prefix, ignoring leading or
 *  embedded whitespace/control bytes (via char codes, not a control regex).
 *  Bounded to `MAX_OPAQUE_SCHEME_LEN` non-ignored chars. */
export function opaqueSchemePrefix(raw: string): string | undefined {
  let prefix = "";
  for (let i = 0; i < raw.length && prefix.length < MAX_OPAQUE_SCHEME_LEN; i++) {
    const code = raw.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) continue;
    prefix += raw.charAt(i);
    if (code === 0x3a /* ':' */) {
      const lower = prefix.toLowerCase();
      return OPAQUE_PROTOCOLS.has(lower) ? lower : undefined;
    }
  }
  return undefined;
}

/** Derive a base filename from a URL: take the last path segment, decode
 *  percent-encoding, drop a query string. Falls back to `"asset"` for opaque
 *  URL schemes (`data:`, `blob:`, `filesystem:`, `view-source:`, `javascript:`)
 *  or when the URL has no usable basename (e.g. `https://example.com/`).
 *  Exported for unit tests. */
export function filenameFromUrl(url: string, mask: Mask | null = null): string {
  let pathname: string;
  try {
    const parsed = new URL(url);
    if (OPAQUE_PROTOCOLS.has(parsed.protocol)) return "asset";
    pathname = parsed.pathname;
  } catch {
    if (opaqueSchemePrefix(url) !== undefined) return "asset";
    pathname = url;
  }
  // basename strips the trailing slash; pathname like `/` → `""`.
  let base = basename(pathname);
  if (!base) base = "asset";
  try {
    base = decodeURIComponent(base);
  } catch {
    // malformed percent-encoding — keep the raw form, sanitisation handles it.
  }
  // Masked before the rewrite and the cut, which would otherwise split or
  // change a registered value so the result mask no longer matches it.
  return sanitiseAssetFilename(mask ? mask(base) : base);
}

/** Resolve a collision by appending `-N` before the extension. Pure; uses
 *  the supplied `Set` of already-used names. Exported for unit tests. */
export function resolveCollision(name: string, used: Set<string>): string {
  if (!used.has(name)) return name;
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  for (let i = 1; i < 1_000_000; i++) {
    const candidate = `${stem}-${i}${ext}`;
    if (!used.has(candidate)) return candidate;
  }
  // 1M collisions on the same stem is effectively impossible; if it happens,
  // disambiguate with the current timestamp + a random tail.
  return `${stem}-${Date.now()}-${randomBytes(4).toString("hex")}${ext}`;
}

/** ISO-8601 timestamp safe for use in a directory name (`:` replaced with `-`). */
export function timestampForDir(d = new Date()): string {
  return d.toISOString().replace(/[:.]/g, "-");
}
