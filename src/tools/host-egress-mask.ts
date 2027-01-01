// Tool output masks registered secrets. The `register` wrapper runs every tool
// result through `maskToolResponse` once, after the handler, so a tool family
// that never called the egress sanitiser (`extract`, `shadow_trees`,
// `cookies_get`, `idb_get`, `caches_get`, …) still returns `<NAME>` in place of
// a registered value. Sinks that already mask keep doing so; their output
// carries no registered value, so this pass leaves it untouched without
// parsing it.
//
// A handler that throws is masked too: the wrapper the MCP server calls turns
// the error into the SDK's error result and masks that (`maskedToolError`).
//
// Only text items are masked. Image items are pixels; `screenshot`'s page-text
// warning covers them. Result shapes are unchanged: an item is replaced only
// when its text changed.

import { addLogMask } from "../util/logging.js";
import {
  ASCII_JSON_ESCAPE_RE,
  BUILTIN_SECRET_PREFIX_RE,
  mayContainBuiltinSecretInJson,
  redactKnownSecrets,
} from "../util/secret-patterns.js";
import type { SecretRegistry } from "../util/secrets.js";
import { sanitizeUrlsInText } from "../util/url-sanitizer.js";
import type { ToolResponse } from "./host.js";

/** The registries the wrapper masks with: every open session's that holds at
 *  least one value. All sessions, so a tool reporting on another session (or
 *  on none) is covered too. Empty when the `secrets` capability is off. */
export function activeSecretRegistries(
  secretsEnabled: boolean,
  entries: Iterable<{ secrets: SecretRegistry }>,
): SecretRegistry[] {
  if (!secretsEnabled) return [];
  const out: SecretRegistry[] = [];
  for (const e of entries) if (e.secrets.size() > 0) out.push(e.secrets);
  return out;
}

/** Mask registered values and built-in high-confidence token patterns in every
 *  text item of a tool result. Returns `res` itself when nothing changed.
 *  Registered `<NAME>` aliases run first so they win over generic placeholders.
 *  Other fields (`isError`) are kept. */
export function maskToolResponse<T extends ToolResponse>(
  res: T,
  registries: readonly SecretRegistry[],
): T {
  let changed = false;
  const content = res.content.map((item) => {
    if (item.type !== "text") return item;
    let text = item.text;
    for (const r of registries) text = r.applyMaskInResultText(text);
    text = redactKnownSecretsInResultText(text);
    if (text === item.text) return item;
    changed = true;
    return { ...item, text };
  });
  return changed ? { ...res, content } : res;
}

/** Bound on candidate `" {"` positions probed when locating a `logging.ts` JSON
 *  object tail, so a line containing many braces cannot trigger quadratic parsing. */
const MAX_JSON_TAIL_PROBES = 8;

/** Fast pre-check for URL schemes in raw or JSON-escaped text. */
const URL_SCHEME_RE = /:(?:\/\/|\\\/\\\/|\\u002f\\u002f)/i;

function isJsonDocumentShape(text: string): boolean {
  return (
    (text.startsWith("{") && text.endsWith("}")) || (text.startsWith("[") && text.endsWith("]"))
  );
}

function isValidJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

function hasUrlScheme(text: string): boolean {
  return URL_SCHEME_RE.test(text);
}

/** Split `text` into `(head, tail)` when it is a JSON document or ends with a
 *  `logging.ts` JSON object tail (` {...}`). Probes `" {"` right-to-left so
 *  extra braces in `head` resolve on the first hit, with a bounded left-to-right
 *  fallback if a JSON string inside `tail` exhausts the right-to-left budget. */
function splitJsonTail(text: string): { head: string; tail: string } | null {
  if (
    ((text.startsWith("{") && text.endsWith("}")) ||
      (text.startsWith("[") && text.endsWith("]"))) &&
    isValidJson(text)
  ) {
    return { head: "", tail: text };
  }
  if (!text.endsWith("}")) return null;
  let from = text.length;
  let minRightIdx = text.length;
  let exhausted = true;
  for (let attempt = 0; attempt < MAX_JSON_TAIL_PROBES; attempt++) {
    const idx = text.lastIndexOf(" {", from);
    if (idx === -1) {
      exhausted = false;
      break;
    }
    minRightIdx = idx;
    const start = idx + 1;
    if (isValidJson(text.slice(start))) {
      return { head: text.slice(0, start), tail: text.slice(start) };
    }
    if (idx === 0) {
      exhausted = false;
      break;
    }
    from = idx - 1;
  }
  if (!exhausted) return null;
  from = 0;
  for (let attempt = 0; attempt < MAX_JSON_TAIL_PROBES; attempt++) {
    const idx = text.indexOf(" {", from);
    if (idx === -1 || idx >= minRightIdx) return null;
    const start = idx + 1;
    if (isValidJson(text.slice(start))) {
      return { head: text.slice(0, start), tail: text.slice(start) };
    }
    from = idx + 2;
  }
  return null;
}

/** Map `fn` over every decoded string value and object key inside a valid JSON
 *  document (using `Object.fromEntries` so `__proto__` keys stay own data
 *  properties). Preserves 2-space vs compact indentation, and returns `json`
 *  itself when nothing changed. Falls back to `fn(json)` if parsing fails. */
function mapJsonStrings(json: string, fn: (s: string) => string): string {
  let changed = false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(json, (_key, v: unknown) => {
      if (typeof v === "string") {
        const next = fn(v);
        if (next !== v) changed = true;
        return next;
      }
      if (v && typeof v === "object" && !Array.isArray(v)) {
        const obj = v as Record<string, unknown>;
        const keys = Object.keys(obj);
        let keyChanged = false;
        const mapped = keys.map((k): [string, unknown] => {
          const next = fn(k);
          if (next !== k) keyChanged = true;
          return [next, obj[k]];
        });
        if (!keyChanged) return v;
        changed = true;
        return Object.fromEntries(mapped);
      }
      return v;
    });
  } catch {
    return fn(json);
  }
  if (!changed) return json;
  return JSON.stringify(parsed, null, /^[[{]\r?\n/.test(json) ? 2 : undefined);
}

/** Sanitise URLs inside a valid JSON value (strings and object keys) without
 *  letting `sanitizeUrlsInText` consume a backslash escaping a closing quote
 *  right after a URL query or fragment. Returns `json` itself when unchanged. */
function sanitizeUrlsInJson(json: string): string {
  if (!hasUrlScheme(json) && !ASCII_JSON_ESCAPE_RE.test(json)) return json;
  return mapJsonStrings(json, sanitizeUrlsInText);
}

/** Redact built-in high-confidence token patterns inside decoded JSON strings
 *  and keys so JSON escapes (`\n`, `\r`, `\t`, `\b`, `\f`, `\u00XX`) cannot
 *  defeat prefix checks or word-boundary lookbehinds/lookaheads. */
function redactKnownSecretsInJson(json: string): string {
  if (!mayContainBuiltinSecretInJson(json)) return json;
  return mapJsonStrings(json, redactKnownSecrets);
}

function redactKnownSecretsInResultText(text: string): string {
  if (!text) return text;
  if (isJsonDocumentShape(text)) return redactKnownSecretsInJson(text);
  return redactKnownSecrets(text);
}

function sanitizeUrlsInResultText(text: string): string {
  if (!text) return text;
  if (isJsonDocumentShape(text)) return sanitizeUrlsInJson(text);
  return sanitizeUrlsInText(text);
}

/** Mask URL credentials, registered secret values (including JSON-escaped
 *  forms inside a JSON document or `logging.ts` JSON object tail), and built-in
 *  high-confidence token patterns in one log entry. Built-in patterns run last
 *  so registered `<NAME>` aliases win over generic placeholders. */
export function maskLogText(text: string, registries: readonly SecretRegistry[]): string {
  if (!text) return text;
  if (
    registries.length === 0 &&
    !hasUrlScheme(text) &&
    !BUILTIN_SECRET_PREFIX_RE.test(text) &&
    !ASCII_JSON_ESCAPE_RE.test(text)
  ) {
    return text;
  }
  const split = splitJsonTail(text);
  if (!split) {
    let out = sanitizeUrlsInText(text);
    for (const r of registries) out = r.applyMaskInText(out);
    return redactKnownSecrets(out);
  }
  let head = split.head ? sanitizeUrlsInText(split.head) : "";
  let tail = sanitizeUrlsInJson(split.tail);
  for (const r of registries) {
    if (head) head = r.applyMaskInText(head);
    tail = r.applyMaskInResultText(tail);
  }
  return `${redactKnownSecrets(head)}${redactKnownSecretsInJson(tail)}`;
}

/** Make the stderr log mask with one server's registries: the same ones its
 *  tool results are masked with, read per entry, so a session opened later is
 *  covered. Returns the call that removes the mask, for the server's shutdown.
 *  Each server adds its own, so two servers in one process both stay masked. */
export function installLogMask(
  secretsEnabled: boolean,
  sessions: { list(): Iterable<{ secrets: SecretRegistry }> },
): () => void {
  return addLogMask((text) =>
    maskLogText(text, activeSecretRegistries(secretsEnabled, sessions.list())),
  );
}

/** Written in place of an error message when masking itself throws, mirroring
 *  `LOG_MASK_FAILED` so an error is withheld rather than sent unmasked. */
export const TOOL_ERROR_MASK_FAILED = "(error withheld: the secret mask failed)";

function safeErrorText(err: unknown): string {
  try {
    if (err instanceof Error && typeof err.message === "string") return err.message;
    return String(err);
  } catch {
    return "[unserialisable error]";
  }
}

/** The result the MCP SDK builds for a handler that throws: the error message
 *  as one text item, with `isError: true`. Built here so URL credentials,
 *  registered secrets, and built-in token patterns are always redacted before
 *  the error is sent (even when no session secret is registered). Fails closed
 *  if converting `err` or running a secret mask throws. */
export function maskedToolError(
  err: unknown,
  registries: readonly SecretRegistry[],
): ToolResponse & { isError: true } {
  const text = safeErrorText(err);
  try {
    const sanitized = sanitizeUrlsInResultText(text);
    return maskToolResponse(
      { content: [{ type: "text", text: sanitized }], isError: true },
      registries,
    );
  } catch {
    return { content: [{ type: "text", text: TOOL_ERROR_MASK_FAILED }], isError: true };
  }
}
