// Shared egress secret-masking helpers for `src/tools/read-observe-*.ts`.
//
// `EgressSanitiser.maskDeep` masks session-registered secrets (`<NAME>`),
// including encoded forms and >=6-digit numeric secrets, when the `secrets`
// capability is enabled. `redactKnownSecrets` catches high-confidence built-in
// token prefixes (`cfut_`, `cfat_`, `sk-ant-`, `sk-`, `ghp_`, `github_pat_`,
// `xoxb-`, `AKIA...`) even when no session secret is registered or `secrets` is
// off. Always run session-registered masking FIRST so `<NAME>` aliases win over
// generic `[REDACTED:...]` placeholders.

import type { EgressSanitiser } from "../util/egress-sanitiser.js";
import { redactKnownSecrets } from "../util/secret-patterns.js";
import { sanitizeUrlsInText } from "../util/url-sanitizer.js";

function isPlainObject(obj: object): boolean {
  const proto: unknown = Object.getPrototypeOf(obj);
  return proto === Object.prototype || proto === null;
}

function allocateShell(src: object): unknown {
  if (Array.isArray(src)) {
    const arr: unknown[] = [];
    arr.length = src.length;
    return arr;
  }
  return Object.getPrototypeOf(src) === null ? Object.create(null) : {};
}

function defineOwnDataProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

/**
 * Recursively redact built-in high-confidence token patterns across all string
 * leaf values and own enumerable object keys.
 *
 * - Uses an explicit heap stack (no call-stack overflow on deep nesting).
 * - Cycle-safe and DAG-preserving via `WeakMap`.
 * - Preserves arrays (including sparse holes), plain objects, null-prototype
 *   objects, primitives, null/undefined, and non-plain objects.
 * - Defines output object keys via `Object.defineProperty` so own properties
 *   such as `__proto__`, `constructor`, or `prototype` never invoke setters or
 *   pollute prototypes.
 * - Never mutates the input graph.
 */
export function redactKnownSecretsDeep<T>(value: T): T {
  if (typeof value === "string") return redactKnownSecrets(value) as T;
  if (!value || typeof value !== "object") return value;
  if (value instanceof URL) return redactKnownSecrets(value.href) as T;
  if (!Array.isArray(value) && !isPlainObject(value)) return value;

  const seen = new WeakMap<object, unknown>();
  const pending: Array<{ src: object; dst: unknown }> = [];

  const queueNode = (src: object): unknown => {
    const hit = seen.get(src);
    if (hit !== undefined) return hit;
    if (src instanceof URL) return redactKnownSecrets(src.href);
    if (!Array.isArray(src) && !isPlainObject(src)) return src;
    const shell = allocateShell(src);
    seen.set(src, shell);
    pending.push({ src, dst: shell });
    return shell;
  };

  const resolveChild = (v: unknown): unknown => {
    if (typeof v === "string") return redactKnownSecrets(v);
    if (!v || typeof v !== "object") return v;
    return queueNode(v);
  };

  const out = queueNode(value);
  while (pending.length > 0) {
    const { src, dst } = pending.pop()!;
    if (Array.isArray(src)) {
      const arr = dst as unknown[];
      for (let i = 0; i < src.length; i++) {
        if (Object.prototype.hasOwnProperty.call(src, i)) arr[i] = resolveChild(src[i]);
      }
      continue;
    }
    const rec = dst as Record<string, unknown>;
    for (const [k, v] of Object.entries(src)) {
      defineOwnDataProperty(rec, redactKnownSecrets(k), resolveChild(v));
    }
  }
  return out as T;
}

/** Mask session-registered secrets first (so `<NAME>` aliases win), then
 *  redact built-in high-confidence token patterns across all string leaves and
 *  object keys. */
export function maskReadOutput<T>(egress: Pick<EgressSanitiser, "maskDeep">, value: T): T {
  return redactKnownSecretsDeep(egress.maskDeep(value));
}

/** Mask a single string (URL-sanitise + session secrets when available, then
 *  built-in high-confidence token patterns). Accepts a partial egress surface so
 *  minimal test doubles that omit `egressFor` or `maskText` stay safe. */
export function maskReadText(
  egress: Partial<Pick<EgressSanitiser, "maskText" | "maskDeep">> | undefined,
  text: string,
): string {
  const afterSession =
    typeof egress?.maskText === "function"
      ? egress.maskText(text)
      : typeof egress?.maskDeep === "function"
        ? egress.maskDeep(sanitizeUrlsInText(text))
        : sanitizeUrlsInText(text);
  return redactKnownSecrets(afterSession);
}
