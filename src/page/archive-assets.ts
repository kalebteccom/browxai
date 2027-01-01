// page_archive asset helpers — the per-URL page-side fetch script, the
// filename/mime/ext/subdir naming, HTML rewriting, and directory-size walk.
// Split out of archive.ts so the orchestrator stays under the size budget;
// behavior-identical.

import { extname, join, sep } from "node:path";
import { statSync, readdirSync } from "node:fs";
import { toDiskName } from "../util/filename-chars.js";
import { ensurePrivateDir, writePrivateFile } from "../util/private-write.js";

import { rewriteHtmlWithin } from "../util/rewrite-refs.js";

export { rewriteHtml } from "../util/rewrite-refs.js";

/** One linked resource the discovery script found. `kind` drives subdir
 *  placement in directory mode + content-type inference in single-file mode. */
export interface DiscoveredResource {
  url: string;
  kind: "image" | "font" | "script" | "stylesheet" | "media" | "other";
  /** Original attribute text the discovery script saw — used to rewrite the
   *  HTML to point at the asset sidecar in directory mode. */
  rawRef: string;
  /** Named only by a style sheet, so the HTML is never rewritten for it. */
  cssOnly?: boolean;
}

/** Per-resource hard ceiling in MB and bytes. Enforced inside the page BEFORE
 *  buffering or base64-encoding so a huge resource never crosses CDP. */
export const PER_RESOURCE_HARD_MB = 50;
export const PER_RESOURCE_HARD_BYTES = PER_RESOURCE_HARD_MB * 1024 * 1024;

/** Hard ceiling for single-file archives (MB). V8's string limit is ~512 MiB;
 *  inlining past 400 MB risks OOM before the HTML string can be built. */
export const SINGLE_FILE_HARD_MAX_MB = 400;

/** Bounded in-flight resource fetches per batch. */
export const ARCHIVE_FETCH_CONCURRENCY = 4;

/** Compute the raw-byte fetch ceiling for one resource given the remaining
 *  cumulative archive budget. Single-file mode accounts for ~4/3 base64 growth. */
export function fetchLimitForRemaining(remainingBytes: number, singleFile: boolean): number {
  const budgetCap = singleFile ? Math.floor((remainingBytes * 3) / 4) : remainingBytes;
  return Math.min(PER_RESOURCE_HARD_BYTES, Math.max(1, budgetCap));
}

/** Fetch one URL from inside the page, enforcing `maxBytes` BEFORE buffering
 *  the full body or calling `btoa` (Content-Length pre-check + streaming
 *  ReadableStream chunk accumulator that cancels and aborts immediately once
 *  the cap is exceeded). Failures are caught; the caller drops and counts them. */
export function buildFetchScript(url: string, maxBytes: number = PER_RESOURCE_HARD_BYTES): string {
  // page.evaluate(string) treats the string as an expression — `await` only
  // works inside an async IIFE. Encode the URL and byte cap once at compose time.
  const literal = JSON.stringify(url);
  const cap = Number.isFinite(maxBytes) ? Math.floor(maxBytes) : 0;
  const capLiteral = JSON.stringify(Math.max(0, cap));
  return `(async () => {
  try {
    var maxBytes = ${capLiteral};
    if (!(maxBytes > 0)) {
      return { ok: false, tooLarge: true, bytes: 0, contentType: '', error: 'resource exceeded size cap' };
    }
    var ac = typeof AbortController === 'function' ? new AbortController() : null;
    var r = await fetch(${literal}, { credentials: 'include', cache: 'no-store', signal: ac ? ac.signal : undefined });
    if (!r.ok) return { ok: false, status: r.status, contentType: r.headers.get('content-type') || '' };
    var ct = r.headers.get('content-type') || '';
    var cl = r.headers.get('content-length');
    if (cl !== null && maxBytes > 0) {
      var clNum = Number(cl);
      if (Number.isFinite(clNum) && clNum > maxBytes) {
        try { if (r.body && typeof r.body.cancel === 'function') await r.body.cancel(); } catch (_) {}
        try { if (ac) ac.abort(); } catch (_) {}
        return { ok: false, tooLarge: true, bytes: clNum, contentType: ct, error: 'resource exceeded size cap' };
      }
    }
    var bytes;
    if (r.body && typeof r.body.getReader === 'function' && maxBytes > 0) {
      var reader = r.body.getReader();
      var chunks = [];
      var total = 0;
      for (;;) {
        var step = await reader.read();
        if (step.done) break;
        var val = step.value;
        total += val.byteLength;
        if (total > maxBytes) {
          try { await reader.cancel(); } catch (_) {}
          try { if (ac) ac.abort(); } catch (_) {}
          return { ok: false, tooLarge: true, bytes: total, contentType: ct, error: 'resource exceeded size cap' };
        }
        chunks.push(val);
      }
      bytes = new Uint8Array(total);
      var off = 0;
      for (var c = 0; c < chunks.length; c++) {
        bytes.set(chunks[c], off);
        off += chunks[c].byteLength;
      }
    } else {
      var buf = await r.arrayBuffer();
      if (maxBytes > 0 && buf.byteLength > maxBytes) {
        return { ok: false, tooLarge: true, bytes: buf.byteLength, contentType: ct, error: 'resource exceeded size cap' };
      }
      bytes = new Uint8Array(buf);
    }
    // chunked base64 — TextDecoder + btoa for portability inside the page
    var CHUNK = 0x8000, parts = [];
    for (var i = 0; i < bytes.length; i += CHUNK) {
      parts.push(String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK)));
    }
    return { ok: true, base64: btoa(parts.join('')), contentType: ct, bytes: bytes.length, url: r.url };
  } catch (e) {
    return { ok: false, error: (e && e.message) ? String(e.message) : String(e) };
  }
})()`;
}

export interface FetchedResource {
  ok: boolean;
  base64?: string;
  contentType?: string;
  bytes?: number;
  status?: number;
  tooLarge?: boolean;
  error?: string;
  /** The response URL, after redirects. */
  url?: string;
}

/** Write one accepted resource directly into `<assetsRoot>/<subdir>/<file>` so
 *  directory-mode exports never buffer all fetched base64 strings in daemon
 *  memory until the end. Returns the HTML replacement entry, or null if empty. */
export function writeStreamedAsset(
  assetsRoot: string,
  res: DiscoveredResource,
  r: FetchedResource,
): { rawRef: string; replacement: string } | null {
  if (!r.ok || !r.base64) return null;
  const subdir = subdirForKind(res.kind);
  const dir = join(assetsRoot, subdir);
  // workspace-rooted: under $BROWX_WORKSPACE (resolveWorkspaceWritePath).
  ensurePrivateDir(dir);
  const filename = assetFilename(res.url, res.kind, r.contentType ?? "");
  writePrivateFile(join(dir, filename), Buffer.from(r.base64, "base64"));
  return { rawRef: res.rawRef, replacement: `assets/${subdir}/${filename}` };
}

/** The bytes a successful in-page fetch will write, measured from the base64
 *  it returned. The fetch script runs in the page's main world, so a page can
 *  replace `fetch` or `btoa` and report any `bytes` it likes; the size budgets
 *  use this count instead. `null` when the result carries no base64 string. */
export function fetchedBytes(r: { base64?: unknown }): number | null {
  return typeof r.base64 === "string" ? Buffer.byteLength(r.base64, "base64") : null;
}

/** The most characters of a fetched `contentType` read for a single-file
 *  `data:` URL. The page reports it and can make it any length. */
export const MAX_CONTENT_TYPE_CHARS = 256;
const MIME_TOKEN = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/;
const BASE64_TEXT = /^[A-Za-z0-9+/=]*$/;

/** The MIME type a single-file export writes into a `data:` URL: the fetched
 *  `contentType` cut to `MAX_CONTENT_TYPE_CHARS`, without parameters, when it is
 *  a plain `type/subtype` token, else `fallback`. */
export function inlineMime(contentType: unknown, fallback: string): string {
  if (typeof contentType !== "string") return fallback;
  const head = contentType.slice(0, MAX_CONTENT_TYPE_CHARS).split(";")[0]!.trim().toLowerCase();
  return MIME_TOKEN.test(head) ? head : fallback;
}

/** The `data:` URL a single-file export inlines for one fetched resource, or
 *  null when its `base64` is not a string of base64 characters. */
export function inlineDataUrl(r: FetchedResource, fallbackMime: string): string | null {
  if (typeof r.base64 !== "string" || !BASE64_TEXT.test(r.base64)) return null;
  return `data:${inlineMime(r.contentType, fallbackMime)};base64,${r.base64}`;
}

/** The most linked resources one export fetches. The page decides how many it
 *  links, and each is a round-trip into the page even when the fetch fails, so
 *  `maxSizeMb` does not bound a list of links that answer nothing. */
export const MAX_EXPORT_RESOURCES = 10_000;

/** The first `MAX_EXPORT_RESOURCES` of `resources`, with a warning when there are
 *  more. The caller adds `overCount` to its `droppedCount`. */
export function capResources<T>(
  resources: readonly T[],
  warnings: string[],
): { kept: readonly T[]; overCount: number } {
  const overCount = Math.max(0, resources.length - MAX_EXPORT_RESOURCES);
  if (overCount === 0) return { kept: resources, overCount };
  warnings.push(
    `The page links ${resources.length} resources. Only the first ${MAX_EXPORT_RESOURCES} were fetched; ` +
      `the other ${overCount} keep their original URLs and count in droppedCount.`,
  );
  return { kept: resources.slice(0, MAX_EXPORT_RESOURCES), overCount };
}

/** The bytes one fetched resource adds to an export, for the size budgets.
 *  A directory export writes the decoded bytes; a single-file export writes the
 *  whole `data:` URL, counted without building it. `null` when the result is
 *  malformed. */
export function exportedBytes(
  r: FetchedResource,
  singleFile: boolean,
  fallbackMime: string,
): number | null {
  if (!singleFile) return fetchedBytes(r);
  if (typeof r.base64 !== "string" || !BASE64_TEXT.test(r.base64)) return null;
  return "data:;base64,".length + inlineMime(r.contentType, fallbackMime).length + r.base64.length;
}

/** One discovered resource paired with its fetch outcome. Shared by the fetch
 *  phase (archive.ts) and the emission strategies (archive-emit.ts); it lives
 *  here in the leaf so neither importer has to import back through the
 *  archive.ts barrel (no cycle). */
export type Fetched = { res: DiscoveredResource; r: FetchedResource };

/** Outcome of one emission strategy — what the directory / single-file writers
 *  report back to `pageArchive` for the result envelope. */
export interface ArchiveEmitResult {
  resourceCount: number;
  droppedCount: number;
  sizeBytes: number;
}

/** Slugify a URL into a filesystem-safe asset filename. The hash prefix
 *  disambiguates same-name resources from different origins. */
export function assetFilename(
  url: string,
  kind: DiscoveredResource["kind"],
  contentType: string,
): string {
  let stem: string;
  let urlExt = "";
  try {
    const u = new URL(url);
    const last = u.pathname.split("/").filter(Boolean).pop() ?? "asset";
    urlExt = extname(last);
    stem = last.replace(/[^A-Za-z0-9._-]/g, "_") || "asset";
    if (urlExt) stem = stem.slice(0, -urlExt.length);
  } catch {
    stem = "asset";
  }
  // 8-char hash from the URL to disambiguate collisions across origins.
  const hash = simpleHash(url);
  // The extension is the one part of the name the allowlist above never sees.
  const ext = toDiskName(urlExt) || guessExtFromContentType(contentType) || guessExtFromKind(kind);
  return `${stem}-${hash}${ext}`;
}

function simpleHash(s: string): string {
  // tiny non-cryptographic hash — collision risk is negligible at archive
  // resource counts (low hundreds) and we want zero deps.
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h = (h ^ s.charCodeAt(i)) >>> 0;
    h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

function guessExtFromContentType(ct: string): string {
  const c = ct.split(";")[0]!.trim().toLowerCase();
  const map: Record<string, string> = {
    "text/html": ".html",
    "text/css": ".css",
    "text/javascript": ".js",
    "application/javascript": ".js",
    "application/json": ".json",
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/gif": ".gif",
    "image/svg+xml": ".svg",
    "image/webp": ".webp",
    "image/x-icon": ".ico",
    "font/woff": ".woff",
    "font/woff2": ".woff2",
    "font/ttf": ".ttf",
    "font/otf": ".otf",
    "application/font-woff": ".woff",
    "application/font-woff2": ".woff2",
    "video/mp4": ".mp4",
    "audio/mpeg": ".mp3",
  };
  return map[c] ?? "";
}

function guessExtFromKind(kind: DiscoveredResource["kind"]): string {
  switch (kind) {
    case "image":
      return ".bin";
    case "font":
      return ".font";
    case "script":
      return ".js";
    case "stylesheet":
      return ".css";
    case "media":
      return ".media";
    default:
      return ".bin";
  }
}

export function subdirForKind(kind: DiscoveredResource["kind"]): string {
  switch (kind) {
    case "image":
      return "images";
    case "font":
      return "fonts";
    case "script":
      return "scripts";
    case "stylesheet":
      return "styles";
    case "media":
      return "media";
    default:
      return "other";
  }
}

/** Inline each fetched resource as a `data:` URL at every reference, keeping
 *  the HTML within `maxBytes` less `overheadBytes` (what the caller wraps
 *  around it). A resource whose references would pass that is left as a
 *  remote reference and counted in `overBudget`. `resourceCount` holds only
 *  the resources inlined at one place or more. Shared by the single-file
 *  writers of `page_archive` and `element_export`. */
export function inlineResources<K extends string>(
  html: string,
  fetched: ReadonlyArray<{
    res: { rawRef: string; kind: K; url?: string; cssOnly?: boolean };
    r: FetchedResource;
  }>,
  mimeFor: (kind: K) => string,
  limits: { maxBytes: number; overheadBytes?: number; inCss?: ReadonlySet<string> },
  warnings: string[],
): { html: string; resourceCount: number; droppedCount: number; overBudget: number } {
  const { maxBytes, overheadBytes = 0, inCss } = limits;
  const usedByCss = (url?: string): boolean => !!url && !!inCss?.has(url.split("#")[0]!);
  const cssRefs = new Set<string>();
  let droppedCount = 0;
  let cssOnlyCount = 0;
  const replacements: Array<{ rawRef: string; replacement: string }> = [];
  for (const f of fetched) {
    if (f.res.cssOnly) {
      if (usedByCss(f.res.url)) cssOnlyCount++;
      else droppedCount++;
      continue;
    }
    if (usedByCss(f.res.url)) cssRefs.add(f.res.rawRef);
    const dataUrl = f.r.ok ? inlineDataUrl(f.r, mimeFor(f.res.kind)) : null;
    if (!dataUrl || !f.r.base64) {
      droppedCount++;
      continue;
    }
    replacements.push({ rawRef: f.res.rawRef, replacement: dataUrl });
  }
  // Characters past one byte in the page's own HTML count against the cap too.
  const maxChars = maxBytes - overheadBytes - (Buffer.byteLength(html, "utf8") - html.length);
  const out = rewriteHtmlWithin(html, replacements, maxChars, warnings);
  const countIn = (refs: string[]): number => {
    const set = new Set(refs);
    return replacements.filter((r) => set.has(r.rawRef)).length;
  };
  // A resource a style sheet uses is included even if the HTML never names it.
  const included = [...new Set([...out.rewritten, ...cssRefs])];
  const resourceCount = countIn(included);
  const overBudget = countIn(out.overBudget.filter((ref) => !cssRefs.has(ref)));
  const notFound = replacements.length - resourceCount - overBudget;
  if (notFound > 0) {
    warnings.push(
      `${notFound} resource(s) were fetched but not inlined, because no reference to them was rewritten in the HTML. They count in droppedCount.`,
    );
  }
  return {
    html: out.html,
    resourceCount: resourceCount + cssOnlyCount,
    droppedCount: droppedCount + overBudget + notFound,
    overBudget,
  };
}

/** The warning for resources a single-file export left out for size. */
export function overBudgetWarning(n: number, maxBytes: number): string {
  return `${n} resource(s) were left as remote references: inlining them at every place the page references them would pass maxSizeMb (${(maxBytes / 1024 / 1024).toFixed(1)} MB).`;
}

export function mimeFromKind(kind: DiscoveredResource["kind"]): string {
  // Fallback MIME when the response carried no Content-Type. Use a concrete
  // type the browser can render rather than a wildcard (which is not valid
  // in a `data:` URI). These are best-guesses, not authoritative — the
  // upstream response should be carrying Content-Type in any sane setup.
  switch (kind) {
    case "image":
      return "image/png";
    case "font":
      return "font/woff2";
    case "script":
      return "application/javascript";
    case "stylesheet":
      return "text/css";
    case "media":
      return "video/mp4";
    default:
      return "application/octet-stream";
  }
}

export function directorySize(dir: string): number {
  let total = 0;
  const walk = (d: string): void => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      const p = d + sep + entry.name;
      if (entry.isDirectory()) walk(p);
      else if (entry.isFile()) {
        try {
          total += statSync(p).size;
        } catch {
          /* best-effort */
        }
      }
    }
  };
  walk(dir);
  return total;
}
