// Native-session secret-alias guard (Phase A).
//
// When the `secrets` capability is on, a `<NAME>` alias passed to `fill` or
// `press` on a native engine must never be typed literally into a real app
// (which burns login attempts toward account lockout) and must never be
// materialised over an unsafe transport (such as `adb shell input text` argv).
//
// This helper never calls `materialize` and never reads any secret value: it
// inspects only `registry.names()`. When `registry` is undefined (`secrets`
// capability off), it returns undefined so `<NAME>` is typed literally, matching
// the web action core.

import type { SecretRegistry } from "../util/secrets.js";

const ALIAS_RE = /^<([A-Z][A-Z0-9_]*)>$/;

/** Return an error string when `raw` must be refused as a secret alias on a
 *  native engine, or `undefined` when `raw` should be typed as given. */
export function nativeAliasRefusal(
  registry: Pick<SecretRegistry, "names"> | undefined,
  raw: string,
  engine: string,
  why: string,
): string | undefined {
  if (!registry) return undefined;
  const match = ALIAS_RE.exec(raw);
  if (!match) return undefined;
  const name = match[1]!;
  if (registry.names().includes(name)) {
    return (
      `native-secret-unsupported: "<${name}>" is a registered secret, and a ${engine} session ` +
      `does not substitute secrets: ${why}. Type a value directly, or use a browser session.`
    );
  }
  return (
    `value "<${name}>" looks like a secret alias but no secret named ` +
    `"${name}" is registered on this session. Call register_secret({name,value}) first.`
  );
}
