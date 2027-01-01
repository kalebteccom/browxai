// Page text as the `number` or `boolean` an `extract` schema asks for.

const TRUTHY_TOKENS = new Set<unknown>(["true", 1, "1", "yes", "on"]);
const FALSY_TOKENS = new Set<unknown>(["false", 0, "0", "no", "off"]);

/** One number in text: a sign that touches it and follows no letter or digit (so
 *  "Items - 5" and "SKU-5" are 5), a currency symbol, digits, a decimal part and an
 *  exponent. Groups may be parted by commas, or by apostrophes or no-break spaces.
 *  A plain space, a tab or a line break also parts two neighbouring values ("4" and
 *  "123" in adjacent cells), so it always ends a number. The bound on groups keeps a
 *  long run of them linear to scan. */
const NUMBER =
  /(?:(?<![\p{L}\p{N}])([-\u2212]))?(?:\p{Sc}[ \u00a0\u202f]?([-\u2212]?))?((?:\d{1,3}(?:,\d{2,3}){0,8},\d{3}(?!\d)|\d{1,3}(['\u2019\u00a0\u202f])\d{3}(?:\4\d{3}){0,8}(?!\d)|\d+)(?:\.\d+)?|\.\d+)(e[-+]?\d+(?![a-z\d]))?/giu;

/** The number in `raw`, or null when it holds none or more than one ("4.5 out of 5",
 *  "10-20", a date): joining their digits would make up a value. */
export function coerceNumber(raw: unknown): number | null {
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
  const found = String(raw).matchAll(NUMBER);
  const first = found.next();
  if (first.done || !found.next().done) return null;
  const [, before, afterCurrency, digits, , exponent = ""] = first.value;
  const n = Number(digits!.replace(/[,'\u2019\u00a0\u202f]/g, "") + exponent);
  if (!Number.isFinite(n)) return null;
  return (before || afterCurrency) && n !== 0 ? -n : n;
}

export function coerceBoolean(raw: unknown): boolean {
  if (typeof raw === "boolean") return raw;
  const token = typeof raw === "string" ? raw.trim().toLowerCase() : raw;
  if (TRUTHY_TOKENS.has(token)) return true;
  if (FALSY_TOKENS.has(token)) return false;
  return Boolean(token);
}
