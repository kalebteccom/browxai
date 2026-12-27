// Linear O(N) XML tag scanner and pure attribute/bounds/entity decoders for
// UiAutomator hierarchy dumps. Avoids backtracking regex scans on large or
// unclosed inputs.

/** A rectangle in device pixels, as UiAutomator reports node bounds. Declared
 *  here rather than imported so this module stays a leaf. */
export interface NativeRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ScannedXmlTag {
  name: string;
  body: string;
  closing: boolean;
  selfClose: boolean;
}

const ENTITIES: Record<string, string> = Object.assign(
  Object.create(null) as Record<string, string>,
  {
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
  },
);

/** Decode the five XML entities plus numeric references. UiAutomator escapes
 *  label text, so an app whose button reads `Save & Close` arrives as
 *  `Save &amp; Close` and would otherwise be matched on the wrong string. */
export function decodeEntities(raw: string): string {
  return raw.replace(/&(#x?[0-9a-fA-F]+|\w+);/g, (whole, body: string) => {
    if (body.startsWith("#")) {
      const code = body.startsWith("#x")
        ? Number.parseInt(body.slice(2), 16)
        : Number.parseInt(body.slice(1), 10);
      if (!Number.isInteger(code) || code <= 0 || code > 0x10ffff) return whole;
      if (code >= 0xd800 && code <= 0xdfff) return whole;
      return String.fromCodePoint(code);
    }
    return Object.hasOwn(ENTITIES, body) ? (ENTITIES[body] ?? whole) : whole;
  });
}

/** `bounds="[0,0][1080,2220]"` → a rect. Returns null for the malformed or
 *  absent form rather than a zero rect, because "no box" and "a box at the
 *  origin with no size" are different facts and only one of them is tappable. */
export function parseBounds(raw: string): NativeRect | null {
  const m = /^\[(-?\d+),(-?\d+)]\[(-?\d+),(-?\d+)]$/.exec(raw.trim());
  if (!m) return null;
  const [x1, y1, x2, y2] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  return { x: x1, y: y1, width: x2 - x1, height: y2 - y1 };
}

const ATTR_RE = /([\w:-]+)\s*=\s*"([^"]*)"/g;

export function parseXmlAttrs(tagBody: string): Record<string, string> {
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  ATTR_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = ATTR_RE.exec(tagBody)) !== null) out[m[1]!] = decodeEntities(m[2]!);
  return out;
}

function isTagNameChar(code: number): boolean {
  return (
    (code >= 48 && code <= 57) || // 0-9
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) || // a-z
    code === 95 || // _
    code === 58 || // :
    code === 45 // -
  );
}

function findTagEnd(xml: string, start: number): number {
  const len = xml.length;
  let inQuote = false;
  for (let cur = start; cur < len; cur++) {
    const ch = xml.charCodeAt(cur);
    if (ch === 34) inQuote = !inQuote;
    else if (!inQuote && ch === 62) return cur;
  }
  return -1;
}

/** Scan tags in `xml` in strictly linear time, respecting double-quoted attributes
 *  (so `>` inside `"..."` does not terminate a tag). Preserves the exact token
 *  stream of valid UiAutomator XML: closing tags, self-closing tags, and
 *  colons/hyphens/underscores in tag names. When an unclosed tag reaches EOF
 *  without a matching `>`, stops immediately rather than rescanning. */
export function scanXmlTags(xml: string, onTag: (tag: ScannedXmlTag) => void): void {
  const len = xml.length;
  let pos = 0;
  while (pos < len) {
    const lt = xml.indexOf("<", pos);
    if (lt === -1) break;
    let cur = lt + 1;
    const closing = cur < len && xml.charCodeAt(cur) === 47; // '/'
    if (closing) cur++;
    const nameStart = cur;
    while (cur < len && isTagNameChar(xml.charCodeAt(cur))) cur++;
    if (cur === nameStart) {
      pos = lt + 1;
      continue;
    }
    const end = findTagEnd(xml, cur);
    if (end === -1) break;
    const selfClose = end > cur && xml.charCodeAt(end - 1) === 47; // '/'
    onTag({
      name: xml.slice(nameStart, cur),
      body: xml.slice(cur, selfClose ? end - 1 : end),
      closing,
      selfClose,
    });
    pos = end + 1;
  }
}
