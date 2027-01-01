// The secret arm of `await_human`: an `input` whose answer is a password, a
// one-time code or another value the transcript must not hold. The operator
// channel's app shows a masked field for it, and the answer never goes back as
// text. It is registered in the session's secrets registry, so the agent gets
// the `<NAME>` alias, `fill` types the value, and every output that would carry
// the value shows the alias. Registering needs the `secrets` capability; without
// it the call refuses before anyone is asked.

import type { SecretRegistry } from "../util/secrets.js";

/** The alias a secret answer is registered under when no `secretName` is given. */
export const DEFAULT_HUMAN_SECRET_NAME = "HUMAN_SECRET";

/** The refusal for a secret `input` while the `secrets` capability is off. */
export const AWAIT_HUMAN_SECRETS_REQUIRED =
  "await_human with `secret: true` needs the `secrets` capability: the answer is registered " +
  "and masked as a secret, and without it the typed text would land in the transcript. Add " +
  "`secrets` to BROWX_CAPABILITIES, then restart.";

const SECRET_NAME_RE = /^[A-Z][A-Z0-9_]*$/;
const MAX_SECRET_NAME_LEN = 64;

/** Why a call's secret arguments are refused before anyone is asked, or null. */
export function secretArgError(
  kind: string,
  secret: boolean,
  secretName: string | undefined,
): string | null {
  if (!secret && secretName !== undefined) {
    return "await_human: `secretName` applies only with `secret: true`.";
  }
  if (secret && kind !== "input") {
    return `await_human: \`secret\` applies only to \`kind: "input"\`, not "${kind}".`;
  }
  if (
    secret &&
    secretName !== undefined &&
    (secretName.length === 0 ||
      secretName.length > MAX_SECRET_NAME_LEN ||
      !SECRET_NAME_RE.test(secretName))
  ) {
    return "await_human: `secretName` must match /^[A-Z][A-Z0-9_]*$/ and be at most 64 characters.";
  }
  return null;
}

/** The refusal for a call before anyone is asked, or null. Arguments that can
 *  never work are refused before the `secrets` gate, so nobody is told to turn a
 *  capability on for them. A secret answer is registered and masked, which needs
 *  `secrets`: without it the typed text would reach the transcript. `gateCheck`
 *  is the host's capability gate. */
export function awaitHumanPrecheck<R>(
  gateCheck: (tool: string, extra?: readonly "secrets"[], reason?: string) => R | null,
  refuse: (error: string) => R,
  args: { kind: string; secret: boolean; secretName?: string | undefined },
): R | null {
  const g = gateCheck("await_human");
  if (g) return g;
  const bad = secretArgError(args.kind, args.secret, args.secretName);
  if (bad) return refuse(bad);
  return args.secret ? gateCheck("await_human", ["secrets"], AWAIT_HUMAN_SECRETS_REQUIRED) : null;
}

/** What a secret answer returns. An empty answer has nothing to hide and
 *  nothing to register, so it comes back as `""` with no alias. */
export function secretAnswer(
  secrets: SecretRegistry,
  name: string,
  value: unknown,
): { value: string; secretName?: string } {
  const text = typeof value === "string" ? value : "";
  if (text === "") return { value: "" };
  secrets.register({ name, value: text });
  return { value: `<${name}>`, secretName: name };
}
