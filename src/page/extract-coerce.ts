// Page text as the `number` or `boolean` an `extract` schema asks for.

const TRUTHY_TOKENS = new Set<unknown>(["true", 1, "1", "yes", "on"]);
const FALSY_TOKENS = new Set<unknown>(["false", 0, "0", "no", "off"]);

/** One number in text: a sign, which may sit before a currency symbol, then digits
 *  with or without thousands separators, a decimal part and an exponent. The bound
 *  on groups keeps a long run of them linear to scan. */
const NUMBER =
  /([-\u2212]?)\p{Sc}?\s?((?:\d{1,3}(?:[,\s'\u2019]\d{2,3}){0,8}[,\s'\u2019]\d{3}(?!\d)|\d+)(?:\.\d+)?|\.\d+)(e[-+]?\d+(?![a-z\d]))?/giu;

/** The number in `raw`, or null when it holds none or more than one ("4.5 out of 5",
 *  "10-20", a date): joining their digits would make up a value. */
export function coerceNumber(raw: unknown): number | null {
  if (typeof raw === "number") return raw;
  const found = String(raw).matchAll(NUMBER);
  const first = found.next();
  if (first.done || !found.next().done) return null;
  const [, sign, digits, exponent = ""] = first.value;
  const n = Number(digits!.replace(/[,\s'\u2019]/g, "") + exponent);
  if (!Number.isFinite(n)) return null;
  return sign && n !== 0 ? -n : n;
}

export function coerceBoolean(raw: unknown): boolean {
  if (typeof raw === "boolean") return raw;
  const token = typeof raw === "string" ? raw.trim().toLowerCase() : raw;
  if (TRUTHY_TOKENS.has(token)) return true;
  if (FALSY_TOKENS.has(token)) return false;
  return Boolean(token);
}
