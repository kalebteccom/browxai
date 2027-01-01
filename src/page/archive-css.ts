// The files style sheets point at, for `page_archive` and `element_export`: the
// `url()` and `@import` targets of fetched sheets, of `<style>` blocks and of
// the CSS an element export carries. They are fetched under the same budgets as
// the page's own resources, and each sheet is rewritten to point at them.

import { isUtf8 } from "node:buffer";
import {
  MAX_EXPORT_RESOURCES,
  assetFilename,
  inlineDataUrl,
  mimeFromKind,
  subdirForKind,
  writeStreamedAsset,
  type DiscoveredResource,
  type Fetched,
  type FetchedResource,
} from "./archive-assets.js";
import {
  resolveCssUrl,
  rewriteCss,
  scanCssUrls,
  styleBlocks,
  type CssRewrite,
} from "../util/css-urls.js";

/** How many `@import` levels a single-file export inlines. */
const MAX_IMPORT_DEPTH = 32;

export interface CssSheet {
  css: string;
  /** What the sheet's relative URLs resolve against. */
  baseUrl: string;
}

/** The part of a fetch phase this module reads and fills. */
export interface CssPhase {
  /** Single-file: every resource. Directory: the style sheets, not yet written. */
  fetched: Fetched[];
  replacements: Array<{ rawRef: string; replacement: string }>;
  /** Directory: fetched URL to its path under `assets/`. */
  paths: Map<string, string>;
  resourceCount: number;
  droppedCount: number;
  budgetExhausted: boolean;
}

function keyOf(url: string): string {
  return resolveCssUrl(url, "")?.url ?? url;
}

const assetPath = (res: DiscoveredResource, r: FetchedResource): string =>
  `${subdirForKind(res.kind)}/${assetFilename(res.url, res.kind, r.contentType ?? "")}`;

/** A fetched sheet's text. Null for anything else, and for a sheet that is not
 *  UTF-8, which rewriting would damage. */
function sheetOf({ res, r }: Fetched): CssSheet | null {
  if (res.kind !== "stylesheet" || !r.ok || !r.base64) return null;
  const bytes = Buffer.from(r.base64, "base64");
  if (!isUtf8(bytes)) return null;
  // The final URL after redirects, when the page reports a usable one.
  const final = typeof r.url === "string" ? resolveCssUrl(r.url, "") : null;
  return { css: bytes.toString("utf8"), baseUrl: final?.url ?? res.url };
}

function kindOf(url: string, imported: boolean): DiscoveredResource["kind"] {
  const path = new URL(url).pathname.toLowerCase();
  if (imported || path.endsWith(".css")) return "stylesheet";
  return /\.(woff2?|ttf|otf|eot)$/.test(path) ? "font" : "image";
}

/** The files `sheets` name that nothing has asked for yet. */
function dependencies(
  sheets: CssSheet[],
  seen: Set<string>,
  skipped: { count: number },
): DiscoveredResource[] {
  const out: DiscoveredResource[] = [];
  for (const { css, baseUrl } of sheets) {
    for (const { ref, imported } of scanCssUrls(css)) {
      const url = resolveCssUrl(ref, baseUrl)?.url;
      if (!url || seen.has(url)) continue;
      if (seen.size >= MAX_EXPORT_RESOURCES) {
        skipped.count++;
        continue;
      }
      seen.add(url);
      out.push({ url, kind: kindOf(url, imported), rawRef: url, cssOnly: true });
    }
  }
  return out;
}

export function inlineSheets(html: string, baseUrl: string): CssSheet[] {
  return styleBlocks(html).map(({ start, end }) => ({ css: html.slice(start, end), baseUrl }));
}

/** Run `fetch` over `resources`, then over what the sheets among the results
 *  and `inline` point at, until nothing new is named or the budget is spent. */
export async function fetchWithCssFiles(
  resources: readonly DiscoveredResource[],
  inline: CssSheet[],
  phase: CssPhase,
  fetch: (batch: readonly DiscoveredResource[]) => Promise<void>,
  warnings: string[],
): Promise<void> {
  const seen = new Set(resources.map((r) => keyOf(r.url)));
  const skipped = { count: 0 };
  let batch = [...resources, ...dependencies(inline, seen, skipped)];
  let read = 0;
  // cap: every batch holds only new URLs, at most MAX_EXPORT_RESOURCES in total
  while (batch.length > 0) {
    await fetch(batch);
    if (phase.budgetExhausted) break;
    const sheets = phase.fetched.slice(read).flatMap((f) => sheetOf(f) ?? []);
    read = phase.fetched.length;
    batch = dependencies(sheets, seen, skipped);
  }
  if (skipped.count > 0) {
    warnings.push(
      `${skipped.count} reference(s) in style sheets were not fetched: the export is at its ` +
        `limit of ${MAX_EXPORT_RESOURCES} resources.`,
    );
  }
}

/** Directory mode: record one fetched resource, writing it unless it is a sheet,
 *  which waits until the files it names have their paths. */
export function recordAsset(assetsRoot: string, f: Fetched, phase: CssPhase): void {
  if (f.res.kind === "stylesheet" && f.r.ok && f.r.base64) {
    phase.fetched.push(f);
    phase.paths.set(keyOf(f.res.url), assetPath(f.res, f.r));
    return;
  }
  const rep = writeStreamedAsset(assetsRoot, f.res, f.r);
  if (!rep) {
    phase.droppedCount++;
    return;
  }
  phase.paths.set(keyOf(f.res.url), assetPath(f.res, f.r));
  phase.resourceCount++;
  if (!f.res.cssOnly) phase.replacements.push(rep);
}

function writeSheets(assetsRoot: string, phase: CssPhase, state: CssRewrite): void {
  // From a sheet, a sibling asset is one level up.
  state.lookup = (url) => {
    const path = phase.paths.get(url);
    return path && `../${path}`;
  };
  for (const f of phase.fetched) {
    const sheet = sheetOf(f);
    const r = sheet
      ? {
          ...f.r,
          base64: Buffer.from(rewriteCss(sheet.css, sheet.baseUrl, state)).toString("base64"),
        }
      : f.r;
    const rep = writeStreamedAsset(assetsRoot, f.res, r);
    if (!rep) continue;
    phase.resourceCount++;
    if (!f.res.cssOnly) phase.replacements.push(rep);
  }
}

/** Single-file: the `data:` URL of a fetched URL, a sheet's own URLs inlined
 *  first. An `@import` cycle keeps its original URL. */
function dataUrlLookup(fetched: Fetched[], state: CssRewrite): CssRewrite["lookup"] {
  const byUrl = new Map(fetched.filter((f) => f.r.ok).map((f) => [keyOf(f.res.url), f]));
  const done = new Map<Fetched, string | undefined>();
  const open = new Set<Fetched>();
  const lookup = (url: string): string | undefined => {
    const f = byUrl.get(url);
    if (!f || done.has(f)) return f && done.get(f);
    if (open.has(f) || open.size >= MAX_IMPORT_DEPTH) return undefined;
    open.add(f);
    const sheet = sheetOf(f);
    if (sheet) {
      const css = rewriteCss(sheet.css, sheet.baseUrl, state);
      f.r = { ...f.r, base64: Buffer.from(css).toString("base64") };
    }
    open.delete(f);
    const dataUrl = inlineDataUrl(f.r, mimeFromKind(f.res.kind)) ?? undefined;
    done.set(f, dataUrl);
    return dataUrl;
  };
  return lookup;
}

/** Rewrite every sheet of one export to point at the fetched files: the fetched
 *  sheets (written to `assetsRoot`, or inlined into their own `data:` URL), the
 *  `<style>` blocks of `html`, and `extra`. */
export function applyCss(
  input: { html: string; baseUrl: string; extra?: CssSheet[]; assetsRoot?: string },
  phase: CssPhase,
  maxBytes: number,
  warnings: string[],
): { html: string; css: string; used: Set<string> } {
  const { html, baseUrl, extra = [], assetsRoot } = input;
  const state: CssRewrite = {
    lookup: () => undefined,
    left: maxBytes,
    overBudget: 0,
    used: new Set(),
  };
  if (assetsRoot) {
    writeSheets(assetsRoot, phase, state);
    state.lookup = (url) => {
      const path = phase.paths.get(url);
      return path && `assets/${path}`;
    };
  } else {
    state.lookup = dataUrlLookup(phase.fetched, state);
    // Sheets the HTML links are inlined whether or not another sheet names them.
    for (const f of phase.fetched) {
      if (f.res.kind === "stylesheet") state.lookup(keyOf(f.res.url));
    }
  }
  const parts: string[] = [];
  let pos = 0;
  for (const { start, end } of styleBlocks(html)) {
    parts.push(html.slice(pos, start), rewriteCss(html.slice(start, end), baseUrl, state));
    pos = end;
  }
  parts.push(html.slice(pos));
  const css = extra.map((s) => rewriteCss(s.css, s.baseUrl, state)).join("\n");
  if (state.overBudget > 0) {
    warnings.push(
      `${state.overBudget} URL(s) in style sheets were left as they were: rewriting them would pass maxSizeMb.`,
    );
  }
  return { html: parts.join(""), css, used: state.used };
}
