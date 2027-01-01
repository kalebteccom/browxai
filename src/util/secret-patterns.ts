// Built-in high-confidence token-pattern redaction.
//
// Pure leaf module under `src/util/` (zero imports): catches well-known API
// token prefixes that may appear in page text even when no session secret was
// pre-registered via `register_secret`. Always run session-registered secret
// masking FIRST so registered `<NAME>` aliases win over generic placeholders.
//
// Every pattern requires a strict prefix + minimum length + token-safe alphabet
// so normal prose, short placeholders, and identifiers are never altered. All
// regexes are linear-time (no nested quantifiers) and free of stateful `test()`
// usage on `/g` patterns.
//
// A token starts after any character that is not a letter or digit, or after an
// escape such as the two characters `\n` in serialised text: the lookbehind
// `(?<!(?<!\\)[A-Za-z0-9])` accepts a letter that a backslash precedes.

export interface BuiltinSecretPattern {
  readonly name: string;
  readonly pattern: RegExp;
  readonly replacement: string;
}

export const BUILTIN_SECRET_PATTERNS: readonly BuiltinSecretPattern[] = [
  // Cloudflare user (cfut_) and account (cfat_) API tokens.
  {
    name: "cf-token",
    pattern: /(?<!(?<!\\)[A-Za-z0-9])cf[ua]t_[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/g,
    replacement: "[REDACTED:cf-token]",
  },
  // Anthropic API keys (ordered before OpenAI so sk-ant- gets its own label).
  {
    name: "anthropic-key",
    pattern: /(?<!(?<!\\)[A-Za-z0-9])sk-ant-[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/g,
    replacement: "[REDACTED:anthropic-key]",
  },
  // OpenAI API keys (32+ trailing chars avoids short synthetic test values).
  {
    name: "openai-key",
    pattern: /(?<!(?<!\\)[A-Za-z0-9])sk-(?:proj-)?[A-Za-z0-9_-]{32,}(?![A-Za-z0-9_-])/g,
    replacement: "[REDACTED:api-key]",
  },
  // GitHub fine-grained personal access tokens.
  {
    name: "github-pat",
    pattern: /(?<!(?<!\\)[A-Za-z0-9])github_pat_[A-Za-z0-9_]{22,}(?![A-Za-z0-9_])/g,
    replacement: "[REDACTED:github-token]",
  },
  // GitHub classic prefixed tokens.
  {
    name: "github-token",
    pattern: /(?<!(?<!\\)[A-Za-z0-9])gh[pousr]_[A-Za-z0-9]{20,}(?![A-Za-z0-9])/g,
    replacement: "[REDACTED:github-token]",
  },
  // Slack bot / user / app / refresh tokens.
  {
    name: "slack-token",
    pattern: /(?<!(?<!\\)[A-Za-z0-9])xox[abprs]-[A-Za-z0-9-]{20,}(?![A-Za-z0-9-])/g,
    replacement: "[REDACTED:slack-token]",
  },
  // AWS IAM access key IDs.
  {
    name: "aws-access-key",
    pattern: /(?<!(?<!\\)[A-Za-z0-9])AKIA[0-9A-Z]{16}(?![A-Za-z0-9])/g,
    replacement: "[REDACTED:aws-key]",
  },
  // AWS temporary STS access key IDs.
  {
    name: "aws-sts-key",
    pattern: /(?<!(?<!\\)[A-Za-z0-9])ASIA[0-9A-Z]{16}(?![A-Za-z0-9])/g,
    replacement: "[REDACTED:aws-key]",
  },
  // Google Cloud / Firebase API keys.
  {
    name: "google-api-key",
    pattern: /(?<!(?<!\\)[A-Za-z0-9])AIza[0-9A-Za-z_-]{35}(?![A-Za-z0-9_-])/g,
    replacement: "[REDACTED:google-api-key]",
  },
  // Stripe live secret (sk_live_) and restricted (rk_live_) API keys.
  {
    name: "stripe-key",
    pattern: /(?<!(?<!\\)[A-Za-z0-9])[sr]k_live_[A-Za-z0-9]{24,}(?![A-Za-z0-9])/g,
    replacement: "[REDACTED:stripe-key]",
  },
  // GitLab personal access tokens.
  {
    name: "gitlab-pat",
    pattern: /(?<!(?<!\\)[A-Za-z0-9])glpat-[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/g,
    replacement: "[REDACTED:gitlab-token]",
  },
  // npm access tokens.
  {
    name: "npm-token",
    pattern: /(?<!(?<!\\)[A-Za-z0-9])npm_[A-Za-z0-9]{36}(?![A-Za-z0-9])/g,
    replacement: "[REDACTED:npm-token]",
  },
  // PEM / PGP private key blocks. The match runs to the next private key END
  // line, or to the end of the text when there is none, and takes any character
  // between, so armour headers of any form are covered. Linear-time: one lazy
  // scan consumes everything it reads.
  {
    name: "private-key",
    pattern:
      /-----BEGIN (?:[A-Z0-9]+ ){0,4}PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ ){0,4}PRIVATE KEY(?: BLOCK)?-----|$)/g,
    replacement: "[REDACTED:private-key]",
  },
];

/** Fast pre-check for prefixes of built-in token patterns. Every match of any
 *  pattern in `BUILTIN_SECRET_PATTERNS` contains a substring matched here. */
export const BUILTIN_SECRET_PREFIX_RE =
  /cf[ua]t_|sk-(?:ant-[A-Za-z0-9_-]{20}|[A-Za-z0-9_-]{32})|github_pat_|gh[pousr]_|xox[abprs]-|A[KS]IA|AIza|[sr]k_live_|glpat-|npm_|-----BEGIN /;

/** Fast pre-check for JSON `\u00XX` escapes of 7-bit ASCII characters
 *  (`0x00`..`0x7f`), which could spell a token prefix after JSON decoding
 *  (e.g. `gh\u0070_...`) without triggering on non-ASCII Latin-1 escapes. */
export const ASCII_JSON_ESCAPE_RE = /\\u00[0-7][0-9a-f]/i;

/** True when JSON text may hold a built-in token (either a raw prefix or an
 *  ASCII `\u00XX` escape inside a JSON string that could decode into one). */
export function mayContainBuiltinSecretInJson(json: string): boolean {
  return BUILTIN_SECRET_PREFIX_RE.test(json) || ASCII_JSON_ESCAPE_RE.test(json);
}

/** Replace any built-in high-confidence token pattern in `text`. Idempotent:
 *  replacement placeholders never match any pattern in the table. */
export function redactKnownSecrets(text: string): string {
  if (!text || !BUILTIN_SECRET_PREFIX_RE.test(text)) return text;
  let out = text;
  for (const { pattern, replacement } of BUILTIN_SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

/** True when `text` contains at least one built-in high-confidence token. */
export function hasKnownSecret(text: string): boolean {
  if (!text || !BUILTIN_SECRET_PREFIX_RE.test(text)) return false;
  for (const { pattern } of BUILTIN_SECRET_PATTERNS) {
    pattern.lastIndex = 0;
    const matched = pattern.test(text);
    pattern.lastIndex = 0;
    if (matched) return true;
  }
  return false;
}

function isPlainObject(obj: object): boolean {
  const proto: unknown = Object.getPrototypeOf(obj);
  return proto === Object.prototype || proto === null;
}

function defineOwnDataProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function redactError(src: Error): Error {
  const copy = new Error(redactKnownSecrets(src.message));
  copy.name = redactKnownSecrets(src.name);
  if (src.stack !== undefined) copy.stack = redactKnownSecrets(src.stack);
  return copy;
}

function allocateContainerShell(src: object): unknown {
  if (Array.isArray(src)) {
    const arr: unknown[] = [];
    arr.length = src.length;
    return arr;
  }
  if (src instanceof Map) return new Map();
  if (src instanceof Set) return new Set();
  return Object.getPrototypeOf(src) === null
    ? (Object.create(null) as Record<string, unknown>)
    : {};
}

function isWalkableContainer(v: object): boolean {
  return Array.isArray(v) || isPlainObject(v) || v instanceof Map || v instanceof Set;
}

/** Recursively redact built-in high-confidence token patterns across all string
 *  leaves, own enumerable object keys, URLs, Errors, Maps, and Sets. Uses an
 *  explicit heap stack and `WeakMap` cycle guard so arbitrarily deep or cyclic
 *  structures never overflow the call stack. Never mutates the input graph. */
export function redactKnownSecretsDeep<T>(value: T): T {
  if (typeof value === "string") return redactKnownSecrets(value) as T;
  if (!value || typeof value !== "object") return value;
  if (value instanceof URL) return redactKnownSecrets(value.href) as T;
  if (value instanceof Error) return redactError(value) as T;
  if (!isWalkableContainer(value)) return value;

  const seen = new WeakMap<object, unknown>();
  const pending: Array<{ src: object; dst: unknown }> = [];

  const queueNode = (src: object): unknown => {
    const hit = seen.get(src);
    if (hit !== undefined) return hit;
    if (src instanceof URL) return redactKnownSecrets(src.href);
    if (src instanceof Error) {
      const copy = redactError(src);
      seen.set(src, copy);
      return copy;
    }
    if (!isWalkableContainer(src)) return src;
    const shell = allocateContainerShell(src);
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
  // cap: `seen` records every distinct container once, so work is bounded by
  // the finite number of distinct objects in the input graph.
  while (pending.length > 0) {
    const { src, dst } = pending.pop()!;
    if (Array.isArray(src)) {
      const arr = dst as unknown[];
      for (let i = 0; i < src.length; i++) {
        if (Object.prototype.hasOwnProperty.call(src, i)) arr[i] = resolveChild(src[i]);
      }
      continue;
    }
    if (src instanceof Map) {
      const map = dst as Map<unknown, unknown>;
      for (const [k, v] of src.entries()) map.set(resolveChild(k), resolveChild(v));
      continue;
    }
    if (src instanceof Set) {
      const set = dst as Set<unknown>;
      for (const v of src.values()) set.add(resolveChild(v));
      continue;
    }
    const rec = dst as Record<string, unknown>;
    for (const [k, v] of Object.entries(src)) {
      defineOwnDataProperty(rec, redactKnownSecrets(k), resolveChild(v));
    }
  }
  return out as T;
}
