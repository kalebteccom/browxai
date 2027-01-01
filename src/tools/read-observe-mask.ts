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
import { redactKnownSecrets, redactKnownSecretsDeep } from "../util/secret-patterns.js";
import { sanitizeUrlsInText } from "../util/url-sanitizer.js";

export { redactKnownSecretsDeep };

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
