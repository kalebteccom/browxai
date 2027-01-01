// Point exported HTML at the assets that were saved or inlined. Shared by
// `page_archive` and `element_export`; runs server-side only.
//
// The HTML is scanned once against every reference together (Aho-Corasick), and
// inserted text (a data: URI, an asset path) is never matched again. The page
// chooses the references, so three caps bound the matcher:
//
//   - a reference longer than MAX_REF_CHARS is skipped;
//   - references past MAX_TOTAL_REF_CHARS together are skipped, which bounds the
//     automaton's memory;
//   - the scan stops after MAX_HITS matches. References that are suffixes of each
//     other all match at the same place, so matches can outnumber characters.
//
// Under those caps, time and memory grow with the size of the HTML plus the
// caps. Whatever a cap leaves out keeps its original URL and adds a warning. A
// shorter reference can still match inside a skipped one.

export interface Replacement {
  rawRef: string;
  replacement: string;
}

export const MAX_REF_CHARS = 8_192;
export const MAX_TOTAL_REF_CHARS = 512 * 1024;
export const MAX_HITS = 2_000_000;

interface Pattern {
  /** The reference this pattern stands for. */
  ref: string;
  /** The spelling of `ref` this pattern matches. One under 4 characters has two
   *  patterns for each spelling. */
  form: string;
  text: string;
  out: string;
  /** Start offsets found in the HTML, ascending. They can overlap. */
  hits: number[];
}

/** Trie nodes are numbered in creation order; 0 is the root. */
interface Automaton {
  /** `node * 65536 + char code` to child node. */
  next: Map<number, number>;
  fail: Int32Array;
  /** Index of the pattern that ends at a node, or -1. */
  ends: Int32Array;
  /** Nearest node on the fail chain that ends a pattern, or 0. */
  shorter: Int32Array;
}

/** The ways `ref` can appear in `outerHTML`: as it is (script and style text),
 *  and as an attribute value, which older engines write with `<` and `>` bare. */
function spellings(ref: string): string[] {
  const attr = ref
    .replace(/&/g, "&amp;")
    .replace(/\u00a0/g, "&nbsp;")
    .replace(/"/g, "&quot;");
  return [...new Set([ref, attr, attr.replace(/</g, "&lt;").replace(/>/g, "&gt;")])];
}

function patternsOf(ref: string, replacement: string): Pattern[] {
  return spellings(ref).flatMap((form): Pattern[] =>
    ref.length >= 4
      ? [{ ref, form, text: form, out: replacement, hits: [] }]
      : [`"`, `'`].map((q) => ({
          ref,
          form,
          text: q + form + q,
          out: q + replacement + q,
          hits: [],
        })),
  );
}

/** References within the caps, longest first, so that longer ones win where two
 *  overlap. One under 4 characters is only matched between quotes, so it cannot
 *  catch stray inline text. */
function patternsFor(replacements: Replacement[]): { patterns: Pattern[]; skipped: number } {
  const kept = new Map<string, string>();
  const over = new Set<string>();
  let total = 0;
  for (const { rawRef, replacement } of replacements) {
    if (!rawRef || kept.has(rawRef)) continue;
    if (rawRef.length > MAX_REF_CHARS || total + rawRef.length > MAX_TOTAL_REF_CHARS) {
      over.add(rawRef);
      continue;
    }
    total += rawRef.length;
    kept.set(rawRef, replacement);
  }
  // Two references can share a spelling; the one that owns it unescaped wins.
  const byText = new Map<string, Pattern>();
  for (const [ref, out] of kept) {
    for (const p of patternsOf(ref, out)) {
      if (!byText.has(p.text) || p.form === p.ref) byText.set(p.text, p);
    }
  }
  const patterns = [...byText.values()].sort((a, b) => b.text.length - a.text.length);
  return { patterns, skipped: over.size };
}

/** The node reached from `node` on `code`, falling back to shorter prefixes. */
function step({ next, fail }: Automaton, node: number, code: number): number {
  let from = node;
  let to = next.get(from * 65_536 + code);
  // cap: the fail chain gets shallower each step and ends at the root
  while (to === undefined && from !== 0) {
    from = fail[from]!;
    to = next.get(from * 65_536 + code);
  }
  return to ?? 0;
}

/** Built one depth at a time: a node's fail link points to a shallower node, so
 *  its target is complete when the node is created. */
function buildAutomaton(patterns: Pattern[]): Automaton {
  const size = 1 + patterns.reduce((sum, p) => sum + p.text.length, 0);
  const auto: Automaton = {
    next: new Map(),
    fail: new Int32Array(size),
    ends: new Int32Array(size).fill(-1),
    shorter: new Int32Array(size),
  };
  let count = 1;
  let open = patterns.map(({ text }, index) => ({ text, index, node: 0 }));
  // cap: at most MAX_REF_CHARS passes, one per character of the longest reference
  for (let depth = 0; open.length; depth++) {
    for (const p of open) {
      const code = p.text.charCodeAt(depth);
      const key = p.node * 65_536 + code;
      let child = auto.next.get(key);
      if (child === undefined) {
        const fail = p.node === 0 ? 0 : step(auto, auto.fail[p.node]!, code);
        child = count++;
        auto.next.set(key, child);
        auto.fail[child] = fail;
        auto.shorter[child] = auto.ends[fail]! >= 0 ? fail : auto.shorter[fail]!;
      }
      p.node = child;
      if (depth === p.text.length - 1) auto.ends[child] = p.index;
    }
    open = open.filter((p) => p.text.length > depth + 1);
  }
  return auto;
}

/** Records every match, overlapping ones included. False when MAX_HITS stopped
 *  the scan before the end of the HTML. */
function findHits(html: string, patterns: Pattern[]): boolean {
  const auto = buildAutomaton(patterns);
  let node = 0;
  let total = 0;
  for (let i = 0; i < html.length; i++) {
    if (total >= MAX_HITS) return false;
    node = step(auto, node, html.charCodeAt(i));
    // cap: one step per match, counted against MAX_HITS
    for (let m = auto.ends[node]! >= 0 ? node : auto.shorter[node]!; m; m = auto.shorter[m]!) {
      const { text, hits } = patterns[auto.ends[m]!]!;
      hits.push(i + 1 - text.length);
      total++;
    }
  }
  return true;
}

/** Marks the characters after every `;base64,` in the page. */
function base64Payloads(html: string): Uint8Array {
  const payload = new Uint8Array(html.length);
  for (const m of html.matchAll(/;base64,([A-Za-z0-9+/=]+)/g)) {
    payload.fill(1, m.index + ";base64,".length, m.index + m[0].length);
  }
  return payload;
}

function isFree(taken: Uint8Array, start: number, end: number): boolean {
  // Spans are claimed longest first, so an overlap with a long candidate covers
  // one of its ends. Short ones can enclose a claim and are checked in full.
  if (end - start > 5) return !taken[start] && !taken[end - 1];
  return !taken.subarray(start, end).includes(1);
}

function warnAboutCaps(skipped: number, finished: boolean, warnings: string[]): void {
  if (skipped > 0) {
    warnings.push(
      `${skipped} resource reference(s) were not rewritten and keep their original URL: over ` +
        `${MAX_REF_CHARS} characters each, or past ${MAX_TOTAL_REF_CHARS} characters in total.`,
    );
  }
  if (!finished) {
    warnings.push(
      `Reference rewriting stopped after ${MAX_HITS} matches. The rest of the HTML keeps its original URLs.`,
    );
  }
}

interface Span {
  start: number;
  end: number;
  out: string;
}

/** The matches of one pattern that no longer reference has claimed. */
function claimSpans(
  html: string,
  pattern: Pattern,
  payload: Uint8Array,
  taken: Uint8Array,
): Span[] {
  const { ref, text, out, hits } = pattern;
  // A short reference carries its own quotes.
  const quoted = ref.length < 4;
  const spans: Span[] = [];
  for (const start of hits) {
    const end = start + text.length;
    if (payload[start] || !isFree(taken, start, end)) continue;
    if (!quoted && !isDelimited(html, start, end)) continue;
    taken.fill(1, start, end);
    spans.push({ start, end, out });
  }
  return spans;
}

/** What can sit beside a whole reference: an attribute or `url()` quote, a
 *  paren, a srcset comma, whitespace, or the end of the text. A `&quot;` counts
 *  too. Without this a short reference rewrites the start of a longer URL. */
function isDelimited(html: string, start: number, end: number): boolean {
  const opens =
    start === 0 || /["'(,\s]/.test(html[start - 1]!) || html.startsWith("&quot;", start - 6);
  return (
    opens && (end === html.length || /["'),\s]/.test(html[end]!) || html.startsWith("&quot;", end))
  );
}

/** Claims spans spelling by spelling, longest first. One whose spans would grow
 *  the result past `maxChars` is left out whole. Its spans stay claimed, so a
 *  shorter reference cannot rewrite part of its URL. */
function chooseSpans(
  html: string,
  patterns: Pattern[],
  maxChars: number,
): { chosen: Span[]; rewritten: string[]; overBudget: string[] } {
  const byForm = new Map<string, Pattern[]>();
  for (const p of patterns) byForm.set(p.form, [...(byForm.get(p.form) ?? []), p]);
  const payload = base64Payloads(html);
  const taken = new Uint8Array(html.length);
  const chosen: Span[] = [];
  const rewritten = new Set<string>();
  const overBudget = new Set<string>();
  let length = html.length;
  for (const group of byForm.values()) {
    const spans = group.flatMap((p) => claimSpans(html, p, payload, taken));
    const growth = spans.reduce((sum, s) => sum + s.out.length - (s.end - s.start), 0);
    if (!spans.length) continue;
    if (growth > 0 && length + growth > maxChars) {
      overBudget.add(group[0]!.ref);
      continue;
    }
    length += growth;
    rewritten.add(group[0]!.ref);
    for (const span of spans) chosen.push(span);
  }
  chosen.sort((a, b) => a.start - b.start);
  return {
    chosen,
    rewritten: [...rewritten],
    overBudget: [...overBudget].filter((ref) => !rewritten.has(ref)),
  };
}

/** Remove `href` from every `<base>` tag of serialized HTML, so relative asset
 *  paths resolve against the saved file. The pattern only takes the serialized
 *  `name="value"` form, which keeps it linear. */
export function dropBaseHref(html: string, warnings: string[]): string {
  let dropped = false;
  const out = html.replace(/<base(?: [^\s"'<>/=]+="[^"]*")+>/g, (tag) => {
    const without = tag.replace(/ href="[^"]*"/, "");
    dropped ||= without !== tag;
    return without;
  });
  if (dropped) {
    warnings.push(
      "The page's <base href> was removed so the asset paths resolve. " +
        "Relative links that were not rewritten now resolve against the archive folder.",
    );
  }
  return out;
}

/** Replace every whole `rawRef` in `html` with its `replacement`, and push a
 *  warning for whatever a cap left out. Matching is literal: the HTML is not parsed,
 *  because the discovery script captured the raw attribute text that appears in
 *  `outerHTML`. A match that starts inside a base64 payload is ignored; one that
 *  starts before a payload and runs into it is a real reference. */
export function rewriteHtml(html: string, replacements: Replacement[], warnings: string[]): string {
  return rewriteHtmlWithin(html, replacements, Number.POSITIVE_INFINITY, warnings).html;
}

/** `rewriteHtml`, never growing the result past `maxChars`. A resource is
 *  inlined at every place the page references it, so a page that repeats one
 *  reference thousands of times multiplies its size. The growth is computed
 *  before any text is built. A reference that would pass `maxChars` keeps its
 *  original URL everywhere and is returned in `overBudget`. `rewritten` lists
 *  the references replaced at one place or more. One in neither list was not
 *  found in the HTML, or a cap left it out. */
export function rewriteHtmlWithin(
  html: string,
  replacements: Replacement[],
  maxChars: number,
  warnings: string[],
): { html: string; rewritten: string[]; overBudget: string[] } {
  const { patterns, skipped } = patternsFor(replacements);
  const finished = !patterns.length || findHits(html, patterns);
  warnAboutCaps(skipped, finished, warnings);
  if (!patterns.some((p) => p.hits.length)) return { html, rewritten: [], overBudget: [] };
  const { chosen, rewritten, overBudget } = chooseSpans(html, patterns, maxChars);
  const parts: string[] = [];
  let pos = 0;
  for (const { start, end, out } of chosen) {
    parts.push(html.slice(pos, start), out);
    pos = end;
  }
  parts.push(html.slice(pos));
  return { html: parts.join(""), rewritten, overBudget };
}
