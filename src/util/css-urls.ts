// Find and rewrite the URLs in a style sheet: `url(...)` and `@import "..."`.
// Server-side only. The page writes the CSS, so one forward pass reads it: each
// comment, string and URL is consumed once, closed or not.

import { MAX_REF_CHARS } from "./rewrite-refs.js";

export interface CssUrl {
  /** Offsets of the URL text, inside its quotes or parentheses. */
  start: number;
  end: number;
  /** The URL with CSS escapes resolved. */
  ref: string;
  /** Named by `@import`, so it is a style sheet. */
  imported: boolean;
}

const SPACE = /\s/;
const IDENT = /[A-Za-z0-9_-]/;

function unescapeCss(text: string): string {
  return text.replace(/\\(?:([0-9a-fA-F]{1,6})\s?|(.))/g, (_, hex: string, char: string) =>
    hex ? String.fromCodePoint(Math.min(parseInt(hex, 16), 0x10ffff)) : char,
  );
}

/** The offset of the first `stop` character at or after `from`, escapes skipped. */
function seek(css: string, from: number, stop: (c: string) => boolean): number {
  let i = from;
  // cap: i only grows, up to css.length
  while (i < css.length && !stop(css[i]!)) i += css[i] === "\\" ? 2 : 1;
  return Math.min(i, css.length);
}

const stringEnd = (css: string, open: number): number =>
  seek(css, open + 1, (c) => c === css[open] || c === "\n");

/** The URL of the `url(` at `at`, and where to read on from. */
function readUrl(css: string, at: number): { start: number; end: number; next: number } {
  let start = at + 4;
  // cap: start stops at the end of css
  while (SPACE.test(css[start] ?? "")) start++;
  if (css[start] === '"' || css[start] === "'") {
    const end = stringEnd(css, start);
    return { start: start + 1, end, next: end + 1 };
  }
  const close = seek(css, start, (c) => c === ")");
  let end = close;
  // cap: end only falls, down to start
  while (end > start && SPACE.test(css[end - 1]!)) end--;
  return { start, end, next: close + 1 };
}

export function scanCssUrls(css: string): CssUrl[] {
  const out: CssUrl[] = [];
  let imported = false;
  const push = (start: number, end: number): void => {
    if (end > start) {
      out.push({ start, end, ref: unescapeCss(css.slice(start, end)), imported });
    }
    imported = false;
  };
  let i = 0;
  while (i < css.length) {
    const c = css[i]!;
    if (c === "/" && css[i + 1] === "*") {
      const close = css.indexOf("*/", i + 2);
      i = close < 0 ? css.length : close + 2;
    } else if (c === '"' || c === "'") {
      const end = stringEnd(css, i);
      if (imported) push(i + 1, end);
      i = end + 1;
    } else if (c === "@" && css.slice(i, i + 7).toLowerCase() === "@import") {
      imported = true;
      i += 7;
    } else if (
      (c === "u" || c === "U") &&
      css.slice(i, i + 4).toLowerCase() === "url(" &&
      !IDENT.test(css[i - 1] ?? "")
    ) {
      const url = readUrl(css, i);
      push(url.start, url.end);
      i = url.next;
    } else {
      if (!SPACE.test(c)) imported = false;
      i += c === "\\" ? 2 : 1;
    }
  }
  return out;
}

/** `ref` resolved against `baseUrl`, split from its fragment. Null for a
 *  fragment alone, a `data:` URL, one longer than MAX_REF_CHARS, or anything
 *  else there is no file to fetch. */
export function resolveCssUrl(ref: string, baseUrl: string): { url: string; hash: string } | null {
  if (ref.startsWith("#")) return null;
  // Every reference is parsed with its base, so both are bounded first.
  if (ref.length > MAX_REF_CHARS || baseUrl.length > MAX_REF_CHARS) return null;
  try {
    const u = new URL(ref, baseUrl || undefined);
    if (u.href.length > MAX_REF_CHARS) return null;
    if (!/^(https?|ftp|file):$/.test(u.protocol)) return null;
    const hash = u.hash.replace(/['()]/g, (c) => `%${c.charCodeAt(0).toString(16)}`);
    u.hash = "";
    return { url: u.href, hash };
  } catch {
    return null;
  }
}

export interface CssRewrite {
  /** The replacement for a fetched URL, or undefined to leave it. */
  lookup: (url: string) => string | undefined;
  /** Characters the rewrites may still add, shared by every sheet of one export. */
  left: number;
  /** URLs left alone because they would pass `left`. */
  overBudget: number;
  /** URLs rewritten at one place or more. */
  used: Set<string>;
}

export function rewriteCss(css: string, baseUrl: string, state: CssRewrite): string {
  const parts: string[] = [];
  let pos = 0;
  for (const { start, end, ref } of scanCssUrls(css)) {
    const target = resolveCssUrl(ref, baseUrl);
    const replacement = target && state.lookup(target.url);
    if (!target || replacement === undefined || replacement === null) continue;
    const out = replacement + target.hash;
    const growth = Math.max(0, out.length - (end - start));
    if (growth > state.left) {
      state.overBudget++;
      continue;
    }
    state.left -= growth;
    state.used.add(target.url);
    parts.push(css.slice(pos, start), out);
    pos = end;
  }
  parts.push(css.slice(pos));
  return parts.join("");
}

/** The offsets of the text of each `<style>` element in serialized HTML. */
export function styleBlocks(html: string): Array<{ start: number; end: number }> {
  const out: Array<{ start: number; end: number }> = [];
  let from = 0;
  // cap: each pass moves `from` past one closed style element
  for (;;) {
    const open = html.indexOf("<style", from);
    if (open < 0) return out;
    const start = html.indexOf(">", open) + 1;
    const end = html.indexOf("</style", start);
    if (start === 0 || end < 0) return out;
    out.push({ start, end });
    from = end + 7;
  }
}
