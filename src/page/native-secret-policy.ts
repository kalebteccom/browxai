// Native blind-secret policy (RFC 0019: policy, gates and sinks, and the
// transport hand-off).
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
//  8b. transport cannot run (Android helper)  -> the transport's own code
//   9. value over 256 UTF-8 bytes             -> native-secret-too-long
//  10. 5 fills in 60 s on this session        -> native-secret-rate-limited
//  11. a person says no (`native_secret_type`) -> native-secret-confirm-denied
//  12. the engine's safe transport            -> typed, or native-secret-unsupported
//
// Steps 8b, 9 and 10 run only for an engine that brings a transport. Step 8b
// (`prepare`, Android: the helper DEX resolves, a phone's `show_password`)
// reads no value and charges no budget. An engine
// without one keeps refusing at step 12 with `native-secret-unsupported`, and
// for it nothing here reads a secret value. With a transport, the value is
// read once, after the scope check, through `materialize` against the verified
// foreground app, and handed to the transport alone. It never enters a return
// value, and every refusal the transport raises is masked first.

import type { NativeSessionHandle } from "../engine/native-types.js";
import type { NativeSecretPrompt } from "../policy/confirm.js";
import type { SecretRegistry } from "../util/secrets.js";
import type { ActionTarget } from "./actions-types.js";
import { nativeAliasRefusal } from "./native-secrets.js";
import { holdNativeSecret, nativeVideoActive } from "./native-video.js";

/** The environment variable that lists the secret names a native engine may type. */
export const NATIVE_SECRET_NAMES_ENV = "BROWX_NATIVE_SECRET_NAMES";

/** The longest secret a native fill types, in UTF-8 bytes (RFC 0019 D7). */
export const NATIVE_SECRET_MAX_BYTES = 256;

/** Blind fills a session may start in any `NATIVE_SECRET_WINDOW_MS` (D7). */
export const NATIVE_SECRET_FILL_LIMIT = 5;
export const NATIVE_SECRET_WINDOW_MS = 60_000;

const NAME_RE = /^[A-Z][A-Z0-9_]*$/;
const ALIAS_RE = /^<([A-Z][A-Z0-9_]*)>$/;
const APP_SCOPE_PREFIX = "app://";

/** Start times of the blind fills each session ran inside the window. */
const FILL_TIMES = new WeakMap<NativeSessionHandle, number[]>();

/** Count one blind fill against `handle`'s budget. False, and nothing counted,
 *  when the session already started `NATIVE_SECRET_FILL_LIMIT` in the window. */
export function takeNativeSecretFill(handle: NativeSessionHandle, now = Date.now()): boolean {
  const recent = (FILL_TIMES.get(handle) ?? []).filter((t) => now - t < NATIVE_SECRET_WINDOW_MS);
  if (recent.length >= NATIVE_SECRET_FILL_LIMIT) {
    FILL_TIMES.set(handle, recent);
    return false;
  }
  recent.push(now);
  FILL_TIMES.set(handle, recent);
  return true;
}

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
  /** Names and scope origins for the gates; `materialize` only for an engine
   *  with a transport, after every gate but the person; the mask for every
   *  refusal the transport raises. */
  readonly registry: Pick<
    SecretRegistry,
    "names" | "scopeOrigins" | "materialize" | "applyMaskInText"
  >;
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
  /** Count one blind fill against the session's budget; false when spent. */
  takeFill(): boolean;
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

/** What a transport gets besides the value: the app the gate verified, and the
 *  foreground read it re-checks before and after every chunk. */
export interface BlindTypeContext {
  /** The verified foreground app id, lowercased. */
  readonly appId: string;
  foregroundApp(): Promise<string | undefined>;
}

/** An engine's safe transport. Resolves to undefined once the value is typed,
 *  or to a refusal. The policy masks whatever it returns or throws. */
export type BlindTransport = (value: string, ctx: BlindTypeContext) => Promise<string | undefined>;

/** An engine's check that its transport can run, before the value is read or
 *  anyone is asked. Resolves to warnings for the result; throws a
 *  `code: sentence` refusal. */
export type BlindPrepare = () => Promise<readonly string[]>;

/** The engine half of a blind fill with a transport. */
export interface BlindFillTransport {
  type?: BlindTransport | undefined;
  prepare?: BlindPrepare | undefined;
}

/** How a `<NAME>` fill ended. `literal` means the value is not an alias and the
 *  engine types it as given. `typed` carries `prepare`'s warnings, if any. */
export type BlindFillOutcome =
  | { kind: "literal" }
  | { kind: "refused"; error: string }
  | { kind: "typed"; warnings?: readonly string[] };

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

/** Steps 9 and 10: read the value for the verified app, cap its length and
 *  count the fill. The refusals name neither the value nor its length. */
function prepareValue(
  gate: NativeSecretGate,
  name: string,
  appId: string,
): { value: string } | { error: string } {
  const m = gate.registry.materialize(`<${name}>`, `${APP_SCOPE_PREFIX}${appId}/`);
  if (!m.ok || !m.materialised) {
    return { error: m.error ?? refusal("scope-mismatch", `"<${name}>" did not resolve.`) };
  }
  if (new TextEncoder().encode(m.value).length > NATIVE_SECRET_MAX_BYTES) {
    return {
      error: refusal(
        "too-long",
        `"<${name}>" is longer than the ${NATIVE_SECRET_MAX_BYTES} UTF-8 bytes a native fill ` +
          "types, so nothing was typed.",
      ),
    };
  }
  if (!gate.takeFill()) {
    return {
      error: refusal(
        "rate-limited",
        `this session started ${NATIVE_SECRET_FILL_LIMIT} blind secret fills in the last ` +
          `${NATIVE_SECRET_WINDOW_MS / 1000} seconds. Nothing was typed. Wait, then retry once.`,
      ),
    };
  }
  return { value: m.value };
}

/** Step 12 with a transport: hand the value over, mask what comes back. A
 *  thrown error may come from mid-way through the value, and nothing retries. */
async function typeBlind(
  gate: NativeSecretGate,
  type: BlindTransport,
  value: string,
  appId: string,
): Promise<string | undefined> {
  const mask = (text: string): string => gate.registry.applyMaskInText(text);
  try {
    const err = await type(value, { appId, foregroundApp: () => gate.foregroundApp() });
    return err === undefined ? undefined : mask(err);
  } catch (e) {
    return mask(
      `${e instanceof Error ? e.message : String(e)} Part of the secret may have been typed. ` +
        "browxai does not retry a secret input: read the screen before trying again.",
    );
  }
}

/** Steps 8b to 10, for an engine with a transport (undefined without one).
 *  8b is the transport's own preflight: it reads no value and charges no
 *  budget, adds its warnings to `warnings`, and its refusal is masked. Steps
 *  9 and 10 then read the value and count the fill. */
async function preflight(
  gate: NativeSecretGate,
  req: BlindFillTransport,
  alias: { name: string; appId: string },
  warnings: string[],
): Promise<{ value: string } | { error: string } | undefined> {
  if (!req.type) return undefined;
  if (req.prepare) {
    try {
      warnings.push(...(await req.prepare()));
    } catch (e) {
      return { error: gate.registry.applyMaskInText(e instanceof Error ? e.message : String(e)) };
    }
  }
  return prepareValue(gate, alias.name, alias.appId);
}

/** Steps 7 to 12, with the call marked in flight so video cannot start
 *  meanwhile. Resolves to a refusal, or to undefined once typed. */
async function authorize(
  gate: NativeSecretGate,
  req: BlindFillRequest & BlindFillTransport,
  name: string,
  scopes: string[],
  warnings: string[],
): Promise<string | undefined> {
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
  const prepared = await preflight(gate, req, { name, appId: fg }, warnings);
  if (prepared && "error" in prepared) return prepared.error;
  const field = req.target.ref ?? req.target.selector ?? "the focused field";
  const answer = await gate.confirm({
    alias: `<${name}>`,
    appId: fg,
    field,
    physical: gate.physical,
  });
  if (!answer.ok) return refusal("confirm-denied", answer.reason);
  if (req.type && prepared) return typeBlind(gate, req.type, prepared.value, fg);
  return refusal(
    "unsupported",
    `every gate passed for "<${name}>", but ${req.engine} has no input transport that keeps ` +
      "a secret out of process arguments in this release, so nothing was typed. Type the " +
      "password on the device, or use a browser session.",
  );
}

/**
 * Decide, and with a transport carry out, a native `fill` whose value may be a
 * `<NAME>` alias. Without a gate (`native-secrets` off) the pre-existing
 * refusal stands. Without `req.type`, a fill that passes every gate refuses
 * with `native-secret-unsupported`.
 */
export async function blindFillOutcome(
  access: NativeSecretAccess | undefined,
  req: BlindFillRequest & BlindFillTransport,
): Promise<BlindFillOutcome> {
  const gate = access?.gate;
  if (!gate) {
    const error = nativeAliasRefusal(access, req.raw, req.engine, req.why);
    return error ? { kind: "refused", error } : { kind: "literal" };
  }
  const match = ALIAS_RE.exec(req.raw);
  if (!match) return { kind: "literal" };
  const name = match[1]!;
  const pre = nativeSecretPrecheck(gate, name, req.target);
  if ("error" in pre) return { kind: "refused", error: pre.error };
  const release = gate.hold();
  try {
    const warnings: string[] = [];
    const error = await authorize(gate, req, name, pre.scopes, warnings);
    if (error !== undefined) return { kind: "refused", error };
    return warnings.length > 0 ? { kind: "typed", warnings } : { kind: "typed" };
  } finally {
    release();
  }
}

/**
 * Decide a native `fill` whose value may be a `<NAME>` alias, for an engine
 * with no transport. Returns a refusal string, or undefined when the value is
 * not an alias and is typed as given.
 */
export async function blindSecretFill(
  access: NativeSecretAccess | undefined,
  req: BlindFillRequest,
): Promise<string | undefined> {
  const out = await blindFillOutcome(access, { ...req, type: undefined, prepare: undefined });
  return out.kind === "refused" ? out.error : undefined;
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
    takeFill: () => takeNativeSecretFill(handle),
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
