/** Request and response headers dropped from anything written to disk by default:
 *  the replay artifact's redactor and the HAR scrubber both start from this list.
 *  Lower-case; callers compare case-insensitively. */
export const DEFAULT_DROPPED_HEADERS: readonly string[] = Object.freeze([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "api-key",
  "apikey",
  "x-auth-token",
  "x-access-token",
  "x-csrf-token",
  "x-xsrf-token",
  "x-amz-security-token",
  "x-goog-api-key",
  "private-token",
  "cf-access-client-secret",
  "cf-access-jwt-assertion",
  "x-session-token",
  "x-gitlab-token",
  "x-functions-key",
  "ocp-apim-subscription-key",
]);

const DEFAULT_DROPPED_SET: ReadonlySet<string> = new Set(DEFAULT_DROPPED_HEADERS);

/** Conservative suffix pattern for custom vendor credential headers (e.g.
 *  `x-custom-api-key`, `x-app-auth-token`, `x-client-secret`) without catching
 *  benign transport headers such as `sec-websocket-key` or `x-request-id`. */
export const SENSITIVE_HEADER_PATTERN =
  /(?:^|-)(?:api-?key|auth-?token|access-?token|refresh-?token|id-?token|session-?token|csrf-?token|xsrf-?token|client-?secret|private-?token|secret-?key|security-?token)$/;

/** True when `name` is a default-dropped credential header (either listed in
 *  `DEFAULT_DROPPED_HEADERS` or matching `SENSITIVE_HEADER_PATTERN`). */
export function isSensitiveHeader(name: string): boolean {
  const lower = name.toLowerCase();
  return DEFAULT_DROPPED_SET.has(lower) || SENSITIVE_HEADER_PATTERN.test(lower);
}
