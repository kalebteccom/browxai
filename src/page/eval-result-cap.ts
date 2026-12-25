// Host-side byte cap for `eval_js` return values.
//
// Prevents a page-controlled expression returning tens of megabytes of strings
// or nested structures from blowing up egress masking, JSON serialization, or
// the MCP IPC transport. Walks the value incrementally first so a massive
// string or array fails in O(1)/early-exit without allocating a giant JSON
// string.

/** Maximum UTF-8 serialized JSON byte size accepted from an `eval_js` result: 4 MiB. */
export const EVAL_JS_MAX_RESULT_BYTES = 4 * 1024 * 1024;

export type EvalResultSizeCheck =
  | { readonly ok: true; readonly bytes: number }
  | {
      readonly ok: false;
      readonly reason: "too-large";
      readonly bytes: number;
      readonly exact: boolean;
    }
  | {
      readonly ok: false;
      readonly reason: "not-serializable";
      readonly bytes: 0;
      readonly error: string;
    };

const EXCEEDED = -1;

function addBytes(acc: number, delta: number, limit: number): number {
  const next = acc + delta;
  return next > limit ? EXCEEDED : next;
}

function estimateStringBytes(s: string, limit: number): number {
  // UTF-8 byte length is always >= UTF-16 code unit count for ASCII and >= s.length / 2
  // in general; in practice s.length > limit already guarantees UTF-8 bytes + 2 quotes > limit
  // except for surrogate pairs (max 2 code units -> 4 UTF-8 bytes, so UTF-8 bytes >= s.length!).
  // Therefore s.length + 2 > limit is a strict lower bound on JSON byte length.
  if (s.length + 2 > limit) return EXCEEDED;
  const bytes = Buffer.byteLength(s, "utf8") + 2;
  return bytes > limit ? EXCEEDED : bytes;
}

function estimateValueBytes(value: unknown, limit: number, acc: number, seen: Set<object>): number {
  if (value === null || value === undefined) return addBytes(acc, 4, limit);
  if (typeof value === "boolean") return addBytes(acc, value ? 4 : 5, limit);
  if (typeof value === "number") return addBytes(acc, String(value).length, limit);
  if (typeof value === "string") {
    const strBytes = estimateStringBytes(value, limit - acc);
    return strBytes === EXCEEDED ? EXCEEDED : acc + strBytes;
  }
  if (typeof value !== "object") return addBytes(acc, 4, limit);
  if (seen.has(value)) return acc;
  seen.add(value);
  try {
    return Array.isArray(value)
      ? estimateArrayBytes(value, limit, acc, seen)
      : estimateObjectBytes(value as Record<string, unknown>, limit, acc, seen);
  } finally {
    seen.delete(value);
  }
}

function estimateArrayBytes(arr: unknown[], limit: number, acc: number, seen: Set<object>): number {
  // "[" and "]" plus commas
  let cur = addBytes(acc, 2 + (arr.length > 1 ? arr.length - 1 : 0), limit);
  if (cur === EXCEEDED) return EXCEEDED;
  for (let i = 0; i < arr.length; i++) {
    cur = estimateValueBytes(arr[i], limit, cur, seen);
    if (cur === EXCEEDED) return EXCEEDED;
  }
  return cur;
}

function estimateObjectBytes(
  rec: Record<string, unknown>,
  limit: number,
  acc: number,
  seen: Set<object>,
): number {
  if (typeof rec.toJSON === "function") return acc;
  const keys = Object.keys(rec);
  let cur = addBytes(acc, 2, limit); // "{" and "}"
  if (cur === EXCEEDED) return EXCEEDED;
  let emitted = 0;
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]!;
    const v = rec[k];
    if (v === undefined || typeof v === "function" || typeof v === "symbol") continue;
    const keyBytes = estimateStringBytes(k, limit - cur);
    if (keyBytes === EXCEEDED) return EXCEEDED;
    cur = addBytes(cur, keyBytes + 1 + (emitted > 0 ? 1 : 0), limit); // ":" plus optional ","
    if (cur === EXCEEDED) return EXCEEDED;
    emitted += 1;
    cur = estimateValueBytes(v, limit, cur, seen);
    if (cur === EXCEEDED) return EXCEEDED;
  }
  return cur;
}

/** Check whether the JSON serialization of `value` fits within `maxBytes`.
 *  Short-circuits before calling `JSON.stringify` when the lower-bound walk
 *  already exceeds `maxBytes`, and catches non-JSON-serializable values
 *  (circular structures, BigInt, throwing getters or toJSON methods) cleanly. */
export function checkEvalResultSize(
  value: unknown,
  maxBytes: number = EVAL_JS_MAX_RESULT_BYTES,
): EvalResultSizeCheck {
  if (typeof value === "string" && value.length + 2 > maxBytes) {
    return { ok: false, reason: "too-large", bytes: value.length + 2, exact: false };
  }
  let estimated: number;
  try {
    estimated = estimateValueBytes(value, maxBytes, 0, new Set());
  } catch (err) {
    return {
      ok: false,
      reason: "not-serializable",
      bytes: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  }
  if (estimated === EXCEEDED) {
    return { ok: false, reason: "too-large", bytes: maxBytes + 1, exact: false };
  }
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value);
  } catch (err) {
    return {
      ok: false,
      reason: "not-serializable",
      bytes: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  }
  const exact = serialized === undefined ? 4 : Buffer.byteLength(serialized, "utf8");
  if (exact > maxBytes) {
    return { ok: false, reason: "too-large", bytes: exact, exact: true };
  }
  return { ok: true, bytes: exact };
}

/** Actionable error message for an oversized `eval_js` result. */
export function evalResultTooLargeError(
  bytes: number,
  maxBytes: number = EVAL_JS_MAX_RESULT_BYTES,
  exact = true,
): string {
  const rendered = exact ? String(bytes) : `>${maxBytes}`;
  return (
    `eval_js: result size (${rendered} bytes) exceeds the ${maxBytes}-byte host limit. ` +
    `Narrow the expression to return only the fields or slice you need, or use returnType: "void" for side-effect-only calls.`
  );
}
