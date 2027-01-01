// Pluggable credentials / TOTP hook (capability `credentials`, off by default).
//
// Why it exists: agents driving real auth flows routinely block on 2FA or
// stored-credential vault lookups. Without a hook here, the only escapes are
// (a) bake the seed/password into the prompt — which leaks into transcripts
// and eval datasets, defeating the SecretRegistry masking — or (b) hand-fly
// the step every time. Substrate-tier solution: a thin provider abstraction
// that reads from a configured vault, with no provider bundled by default.
//
// This module is the barrel + SecretRegistry integration. The port contract
// (types, shell helper, alias/seed/JSON parsing) lives in
// `credentials-contract.js`; the five vendor adapters and provider
// resolution live in `credentials-providers.js`. Both of those are
// re-exported here so the public surface is importable from this path.
//
// Integration with SecretRegistry masking: `get_credential` does NOT echo
// the password back in cleartext. It auto-registers the password into the
// per-session SecretRegistry under an alias derived from the account name
// (`<PASSWORD_<account>>`), and the returned object carries the alias —
// the agent then uses `fill({value:"<PASSWORD_acct>"})` and Playwright
// receives the real value at dispatch via the registry's materialise path.
// The egress-masking layer also catches the value in every other sink.
// The registration carries a scope: the origins the operator listed for the
// account in BROWX_CREDENTIAL_ORIGINS, so `fill` materialises the password
// only into a frame on one of those origins. An unlisted account is refused.
// `get_totp` returns the 6-digit code directly (TOTPs are single-use and short-lived
// — the value is "spent" the moment it's typed, so masking buys little
// and complicates the agent's verify-step flow).

import { aliasFromAccount } from "./credentials-contract.js";
import type { CredentialResult, ProviderCredentialInternal } from "./credentials-contract.js";
import type { SecretRegistry } from "./secrets.js";

// Re-export the full public surface so importers keep using "./credentials.js".
export * from "./credentials-contract.js";
export * from "./credentials-providers.js";

// ---------------------------------------------------------------------------
// SecretRegistry integration
// ---------------------------------------------------------------------------

/** The refusal for a password lookup while the `secrets` capability is off. */
export const SECRETS_REQUIRED_ERROR =
  "credentials lookup refused: the `secrets` capability is not enabled. " +
  "Returning a password without secrets-masking would leak it into transcripts. " +
  "Add `secrets` to BROWX_CAPABILITIES alongside `credentials`, then restart.";

/** Tracks which vault account owns each derived alias on a registry, so two
 *  distinct accounts that fold to the same alias (e.g. `foo-bar` and `foo_bar`)
 *  cannot silently overwrite each other. */
const aliasAccounts = new WeakMap<SecretRegistry, Map<string, string>>();

/**
 * Apply a credential lookup to the per-session secrets registry:
 * registers the password under an account-derived alias, scoped to `origins`,
 * then returns the public credential shape (username + aliasName only, NEVER
 * the password). An empty `origins` refuses: a vault password is never
 * registered without the origins it may be typed into.
 *
 * Callers pass `registry` only when the `secrets` capability is enabled.
 * When it's not, the function returns a structured refusal — registering
 * a password without the egress-masking layer engaged would leak the
 * password into transcripts the first time the agent referenced it.
 */
export function applyCredentialToRegistry(
  result: ProviderCredentialInternal,
  registry: SecretRegistry | null,
  account: string,
  origins: readonly string[],
): CredentialResult {
  if (!result.ok) {
    // Surface refusal verbatim; never carries a password.
    return stripInternal(result);
  }
  if (!result._password || !result.username) {
    return {
      ok: false,
      provider: result.provider,
      error:
        "provider returned an incomplete credential (missing username or password). Check that the vault item has both fields.",
    };
  }
  if (!registry) {
    return {
      ok: false,
      provider: result.provider,
      error: SECRETS_REQUIRED_ERROR,
    };
  }
  if (origins.length === 0) {
    return {
      ok: false,
      provider: result.provider,
      error:
        "credentials lookup refused: no origin to bind the password to. List the " +
        "account's origins in BROWX_CREDENTIAL_ORIGINS, then restart.",
    };
  }
  const aliasName = aliasFromAccount(account);
  let bound = aliasAccounts.get(registry);
  const existingAccount = bound?.get(aliasName);
  if (existingAccount !== undefined && existingAccount !== account) {
    return {
      ok: false,
      provider: result.provider,
      error:
        `credentials lookup refused: account "${account}" maps to alias "${aliasName}", ` +
        `which is already bound to account "${existingAccount}". Use a distinct account name.`,
    };
  }
  try {
    registry.register({
      name: aliasName,
      value: result._password,
      scope: origins,
    });
  } catch (e) {
    return {
      ok: false,
      provider: result.provider,
      error: `could not register the password as a secret, which is needed to mask it: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
  if (!bound) {
    bound = new Map<string, string>();
    aliasAccounts.set(registry, bound);
  }
  bound.set(aliasName, account);
  return {
    ok: true,
    provider: result.provider,
    username: result.username,
    aliasName,
    origins: registry.scopeOrigins(aliasName) ?? [],
  };
}

function stripInternal(r: ProviderCredentialInternal): CredentialResult {
  const { _password, ...rest } = r;
  return rest;
}
