// Native blind-secret policy (RFC 0019, slice S1: policy, gates and sinks).
//
// A `<NAME>` alias passed to `fill` on `android-app` or `ios-app` is a request
// to type a registered secret the agent never sees. This module decides whether
// that request may proceed, in the order RFC 0019 D8 lists the refusals:
//
//   1. `native-secrets` off (no gate)        -> `nativeAliasRefusal`, unchanged
//   2. alias not registered                 -> the standard unregistered message
//   3. name off BROWX_NATIVE_SECRET_NAMES     -> native-secret-name-not-allowed
//   4. no `app://<id>` scope                 -> native-secret-scope-required
//   5. native video recording                -> native-secret-video-active
//   6. bare `coords` target                   -> native-secret-field-unverified
//   7. field not a verified password field   -> non-secure-field / field-unverified
//   8. foreground app off the secret's scope  -> native-secret-scope-mismatch
//   9. a person says no (`native_secret_type`) -> native-secret-confirm-denied
//  10. the safe transport                     -> native-secret-unsupported
//
// Step 10 is a refusal in this release. The device-side transports (a stdin-fed
// Android helper and a silent WebDriverAgent call) are separate slices, and
// until they land no secret byte leaves the server. Nothing here reads a secret
// value: the registry is consulted for names and scope origins only.

import type { NativeSessionHandle } from "../engine/native-types.js";
import type { NativeSecretPrompt } from "../policy/confirm.js";
import type { SecretRegistry } from "../util/secrets.js";
import type { ActionTarget } from "./actions-types.js";
import { nativeAliasRefusal } from "./native-secrets.js";
import { holdNativeSecret, nativeVideoActive } from "./native-video.js";

/** The environment variable that lists the secret names a native engine may type. */
export const NATIVE_SECRET_NAMES_ENV = "BROWX_NATIVE_SECRET_NAMES";

const NAME_RE = /^[A-Z][A-Z0-9_]*$/;
const ALIAS_RE = /^<([A-Z][A-Z0-9_]*)>$/;
const APP_SCOPE_PREFIX = "app://";

/** Parse BROWX_NATIVE_SECRET_NAMES. Unset or empty means no name is eligible.
 *  A malformed entry throws, so a typo cannot quietly leave a name out. */
export function parseNativeSecretNames(raw: string | undefined): ReadonlySet<string> {
  const names = (raw ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const bad = names.filter((n) => !NAME_RE.test(n));
  if (bad.length > 0) {
    throw new Error(
      `${NATIVE_SECRET_NAMES_ENV}: ${bad.map((b) => JSON.stringify(b)).join(", ")} ` +
        `${bad.length === 1 ? "is not a secret name" : "are not secret names"}. A name matches ` +
        "/^[A-Z][A-Z0-9_]*$/, for example APP_PASSWORD. Fix the entry, then restart the server.",
    );
  }
  return new Set(names);
}

/** The server-side half of the gate: built once per server when `native-secrets`
 *  and `secrets` are both on. */
export interface NativeSecretServer {
  /** BROWX_NATIVE_SECRET_NAMES, read from the environment only. */
  readonly allowedNames: ReadonlySet<string>;
  /** Names and scope origins. Never a value. */
  readonly registry: Pick<SecretRegistry, "names" | "scopeOrigins">;
  /** The `native_secret_type` hold for this session. */
  confirm(prompt: NativeSecretPrompt): Promise<{ ok: boolean; reason: string }>;
}

/** The full gate a native action substrate consults: the server half plus what
 *  only the session handle knows. */
export interface NativeSecretGate extends NativeSecretServer {
  /** True on a real phone. */
  readonly physical: boolean;
  /** True while native video recording runs on the session. */
  videoActive(): boolean;
  /** Mark a blind secret call in flight. Returns the release. */
  hold(): () => void;
  /** The foreground app id, or undefined mid-transition. */
  foregroundApp(): Promise<string | undefined>;
}

/** What a native action substrate is handed for secrets. A plain
 *  `SecretRegistry` fits (no gate: `native-secrets` is off). */
export interface NativeSecretAccess {
  names(): string[];
  readonly gate?: NativeSecretGate;
}

/** How the engine classified the field a `<NAME>` fill targets. */
export type SecretField = { kind: "secure" } | { kind: "plain" } | { kind: "unverified" };

/** The engine-specific half of a blind fill: the field check. */
export interface BlindFillRequest {
  raw: string;
  engine: string;
  /** Why the engine refuses aliases when `native-secrets` is off. */
  why: string;
  target: ActionTarget;
  /** Resolve the target against a fresh hierarchy and say what it is. */
  classify: () => Promise<SecretField>;
}

/** True when secrets are on and `raw` has the `<NAME>` alias shape, so the
 *  call ends in a secret decision and never types `raw` itself. */
export function looksLikeSecretAlias(access: NativeSecretAccess | undefined, raw: string): boolean {
  return access !== undefined && ALIAS_RE.test(raw);
}

/** A refusal string, `code: sentence`. */
function refusal(code: string, text: string): string {
  return `native-secret-${code}: ${text}`;
}

/** The `app://` ids a secret is scoped to, lowercased as the scope parser
 *  stores them. Empty when the secret has no app scope. */
function appScopes(registry: NativeSecretServer["registry"], name: string): string[] {
  return (registry.scopeOrigins(name) ?? [])
    .filter((o) => o.startsWith(APP_SCOPE_PREFIX))
    .map((o) => o.slice(APP_SCOPE_PREFIX.length));
}

/** Steps 2 to 6: the checks that need no device read. Returns the alias's name
 *  and app scopes, or a refusal. */
export function nativeSecretPrecheck(
  gate: NativeSecretServer & Pick<NativeSecretGate, "videoActive">,
  name: string,
  target: ActionTarget,
): { scopes: string[] } | { error: string } {
  if (!gate.registry.names().includes(name)) {
    return {
      error:
        `value "<${name}>" looks like a secret alias but no secret named "${name}" is ` +
        "registered on this session. Call register_secret({name,value}) first.",
    };
  }
  if (!gate.allowedNames.has(name)) {
    return {
      error: refusal(
        "name-not-allowed",
        `"<${name}>" is not listed in ${NATIVE_SECRET_NAMES_ENV}, so a native session does not ` +
          "type it. Ask the operator to list the name in the server environment.",
      ),
    };
  }
  const scopes = appScopes(gate.registry, name);
  if (scopes.length === 0) {
    return {
      error: refusal(
        "scope-required",
        `"<${name}>" has no \`app://<id>\` scope. Register it again with ` +
          '`scope: "app://<package or bundle id>"` naming the app that may receive it.',
      ),
    };
  }
  if (gate.videoActive()) {
    return {
      error: refusal(
        "video-active",
        "native video recording is running on this session, and it would capture the keyboard. " +
          "Call `stop_video` first.",
      ),
    };
  }
  if (target.coords) {
    return {
      error: refusal(
        "field-unverified",
        "a secret is typed only into a field resolved by `ref` or `selector`, never at bare " +
          "`coords`. Pass the password field's ref from `snapshot`.",
      ),
    };
  }
  return { scopes };
}

/** Step 7: turn the engine's field classification into a refusal, if any. */
function fieldRefusal(field: SecretField, name: string): string | undefined {
  if (field.kind === "plain") {
    return refusal(
      "non-secure-field",
      `"<${name}>" is typed only into a password field, and the target is an ordinary text ` +
        "field whose text the agent could read back.",
    );
  }
  if (field.kind === "unverified") {
    return refusal(
      "field-unverified",
      "the target did not resolve to exactly one password field. Take a fresh `snapshot` and " +
        "pass the password field's ref.",
    );
  }
  return undefined;
}

/** Steps 7 to 10, with the call marked in flight so video cannot start meanwhile. */
async function authorize(
  gate: NativeSecretGate,
  req: BlindFillRequest,
  name: string,
  scopes: string[],
): Promise<string> {
  const fieldErr = fieldRefusal(await req.classify(), name);
  if (fieldErr) return fieldErr;
  const fg = (await gate.foregroundApp())?.toLowerCase();
  if (!fg || !scopes.includes(fg)) {
    return refusal(
      "scope-mismatch",
      `"<${name}>" is scoped to ${scopes.map((s) => `app://${s}`).join(", ")}, and the ` +
        `foreground app is ${fg ? `"${fg}"` : "unknown"}. Bring the scoped app to the front first.`,
    );
  }
  if (gate.videoActive()) {
    return refusal("video-active", "native video recording started during the call.");
  }
  const field = req.target.ref ?? req.target.selector ?? "the focused field";
  const answer = await gate.confirm({
    alias: `<${name}>`,
    appId: fg,
    field,
    physical: gate.physical,
  });
  if (!answer.ok) return refusal("confirm-denied", answer.reason);
  return refusal(
    "unsupported",
    `every gate passed for "<${name}>", but ${req.engine} has no input transport that keeps ` +
      "a secret out of process arguments in this release, so nothing was typed. Type the " +
      "password on the device, or use a browser session.",
  );
}

/**
 * Decide a native `fill` whose value may be a `<NAME>` alias. Returns a refusal
 * string, or undefined when the value is not an alias and is typed as given.
 * Without a gate (`native-secrets` off) the pre-existing refusal stands.
 */
export async function blindSecretFill(
  access: NativeSecretAccess | undefined,
  req: BlindFillRequest,
): Promise<string | undefined> {
  const gate = access?.gate;
  if (!gate) return nativeAliasRefusal(access, req.raw, req.engine, req.why);
  const match = ALIAS_RE.exec(req.raw);
  if (!match) return undefined;
  const name = match[1]!;
  const pre = nativeSecretPrecheck(gate, name, req.target);
  if ("error" in pre) return pre.error;
  const release = gate.hold();
  try {
    return await authorize(gate, req, name, pre.scopes);
  } finally {
    release();
  }
}

/** Decide a native `press` whose key may be a `<NAME>` alias. `press` never
 *  types a secret: with the gate on, a registered alias refuses by its own code. */
export function blindSecretPress(
  access: NativeSecretAccess | undefined,
  raw: string,
  engine: string,
  why: string,
): string | undefined {
  const gate = access?.gate;
  const match = ALIAS_RE.exec(raw);
  if (!gate || !match || !gate.registry.names().includes(match[1]!)) {
    return nativeAliasRefusal(access, raw, engine, why);
  }
  return refusal(
    "press-unsupported",
    `"<${match[1]}>" is a registered secret, and \`press\` never types one on a native ` +
      "session. Use `fill` on the password field.",
  );
}

/** Complete the server half of the gate with what the session handle knows: a
 *  real phone carries an app guard, and the foreground fence reads the
 *  lifecycle. */
export function nativeSecretGate(
  server: NativeSecretServer,
  handle: NativeSessionHandle,
): NativeSecretGate {
  return {
    allowedNames: server.allowedNames,
    registry: server.registry,
    confirm: (prompt) => server.confirm(prompt),
    physical: handle.appGuard !== undefined,
    videoActive: () => nativeVideoActive(handle),
    hold: () => holdNativeSecret(handle),
    foregroundApp: async () => (await handle.lifecycle.foreground())?.appId,
  };
}

/** The secrets access a native bundle hands its action substrate: the registry
 *  as before, plus the gate when `native-secrets` is on. */
export function nativeSecretAccess(
  registry: Pick<SecretRegistry, "names"> | undefined,
  server: NativeSecretServer | undefined,
  handle: NativeSessionHandle,
): NativeSecretAccess | undefined {
  if (!registry) return undefined;
  if (!server) return registry;
  return { names: () => registry.names(), gate: nativeSecretGate(server, handle) };
}
