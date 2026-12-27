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

export interface BuiltinSecretPattern {
  readonly name: string;
  readonly pattern: RegExp;
  readonly replacement: string;
}

export const BUILTIN_SECRET_PATTERNS: readonly BuiltinSecretPattern[] = [
  // Cloudflare user (cfut_) and account (cfat_) API tokens.
  {
    name: "cf-token",
    pattern: /(?<![A-Za-z0-9])cf[ua]t_[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/g,
    replacement: "[REDACTED:cf-token]",
  },
  // Anthropic API keys (ordered before OpenAI so sk-ant- gets its own label).
  {
    name: "anthropic-key",
    pattern: /(?<![A-Za-z0-9])sk-ant-[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/g,
    replacement: "[REDACTED:anthropic-key]",
  },
  // OpenAI API keys (32+ trailing chars avoids short synthetic test values).
  {
    name: "openai-key",
    pattern: /(?<![A-Za-z0-9])sk-(?:proj-)?[A-Za-z0-9_-]{32,}(?![A-Za-z0-9_-])/g,
    replacement: "[REDACTED:api-key]",
  },
  // GitHub fine-grained personal access tokens.
  {
    name: "github-pat",
    pattern: /(?<![A-Za-z0-9])github_pat_[A-Za-z0-9_]{22,}(?![A-Za-z0-9_])/g,
    replacement: "[REDACTED:github-token]",
  },
  // GitHub classic prefixed tokens.
  {
    name: "github-token",
    pattern: /(?<![A-Za-z0-9])gh[pousr]_[A-Za-z0-9]{20,}(?![A-Za-z0-9])/g,
    replacement: "[REDACTED:github-token]",
  },
  // Slack bot / user / app / refresh tokens.
  {
    name: "slack-token",
    pattern: /(?<![A-Za-z0-9])xox[abprs]-[A-Za-z0-9-]{20,}(?![A-Za-z0-9-])/g,
    replacement: "[REDACTED:slack-token]",
  },
  // AWS IAM access key IDs.
  {
    name: "aws-access-key",
    pattern: /(?<![A-Za-z0-9])AKIA[0-9A-Z]{16}(?![A-Za-z0-9])/g,
    replacement: "[REDACTED:aws-key]",
  },
];

/** Replace any built-in high-confidence token pattern in `text`. Idempotent:
 *  replacement placeholders never match any pattern in the table. */
export function redactKnownSecrets(text: string): string {
  if (!text) return text;
  let out = text;
  for (const { pattern, replacement } of BUILTIN_SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

/** True when `text` contains at least one built-in high-confidence token. */
export function hasKnownSecret(text: string): boolean {
  if (!text) return false;
  for (const { pattern } of BUILTIN_SECRET_PATTERNS) {
    pattern.lastIndex = 0;
    const matched = pattern.test(text);
    pattern.lastIndex = 0;
    if (matched) return true;
  }
  return false;
}
