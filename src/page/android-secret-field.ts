// The android-app half of the blind-secret field policy (RFC 0019 D3): what a
// `<NAME>` fill's target is, and the refusal for a literal password once
// `native-secrets` is on. Kept beside the action substrate so the substrate
// stays one reason to change.

import type { NativeSecretTypeReport, NativeSecretTypeRequest } from "../engine/native-types.js";
import type * as actions from "./actions-types.js";
import type { ElementSubstrate } from "./element-substrate-types.js";
import { pointFor } from "./native-actions.js";
import { hasFocusedPasswordNode, hasPasswordNodeAt, type NativeNode } from "./native-hierarchy.js";
import {
  blindFillOutcome,
  type BlindFillOutcome,
  type BlindFillTransport,
  type BlindTypeContext,
  type NativeSecretAccess,
  type SecretField,
} from "./native-secret-policy.js";

/** The device half of the Android blind-secret transport (RFC 0019 D5). Both
 *  members are optional: a device without them refuses a gated alias. */
export interface AndroidSecretTypingIO {
  tap(x: number, y: number): Promise<void>;
  /** Throws a named refusal when the helper cannot run; returns warnings. */
  prepareSecretTyping?(): Promise<NativeSecretTypeReport>;
  /** Types into the focused field over the helper's stdin, chunk by chunk. */
  typeSecret?(req: NativeSecretTypeRequest): Promise<NativeSecretTypeReport>;
}

const FOCUS_LOST =
  "native-secret-focus-lost: the password field lost focus, or the scoped app left the " +
  "foreground, before typing finished. The rest was not sent, and browxai does not retry.";

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Before every chunk and once after the last: a fresh hierarchy still shows
 *  a focused password field, and the foreground app is still the one the
 *  secret resolved for. */
async function assertStillFocused(
  readRoots: () => Promise<readonly NativeNode[]>,
  ctx: BlindTypeContext,
): Promise<void> {
  let ok: boolean;
  try {
    ok =
      hasFocusedPasswordNode(await readRoots()) &&
      (await ctx.foregroundApp())?.toLowerCase() === ctx.appId;
  } catch (err) {
    throw new Error(`${FOCUS_LOST} (${messageOf(err).split("\n")[0]})`);
  }
  if (!ok) throw new Error(FOCUS_LOST);
}

/** Tap the verified field, then type the secret through the device's helper,
 *  re-checking focus and foreground around every chunk. Resolves to undefined
 *  once typed, or to the refusal; the policy masks it. */
async function typeIntoField(
  field: {
    readonly io: AndroidSecretTypingIO;
    readonly elements: ElementSubstrate;
    readonly readRoots: () => Promise<readonly NativeNode[]>;
    readonly target: actions.ActionTarget;
  },
  value: string,
  ctx: BlindTypeContext,
): Promise<string | undefined> {
  const { io, elements, readRoots, target } = field;
  const at = await pointFor(elements, target);
  if ("error" in at) return `native-secret-field-unverified: ${at.error}`;
  try {
    await io.tap(at.point.x, at.point.y);
    await io.typeSecret!({
      value,
      clear: true,
      beforeChunk: () => assertStillFocused(readRoots, ctx),
    });
    return undefined;
  } catch (err) {
    return messageOf(err);
  }
}

/** What the Android action substrate hands the blind-secret decision. */
export interface AndroidSecretFillCtx {
  readonly secrets: NativeSecretAccess | undefined;
  readonly io: AndroidSecretTypingIO;
  readonly elements: ElementSubstrate;
  readonly readRoots: (() => Promise<readonly NativeNode[]>) | undefined;
  readonly engine: string;
}

/** Why `android-app` refuses aliases while `native-secrets` is off. */
export const ANDROID_SECRET_WHY = "the value would reach the device as `adb` arguments";

/** Decide an android-app `fill` whose value may be a `<NAME>` alias, typing it
 *  blind through the device's helper when every gate passes (RFC 0019). */
export async function androidSecretFill(
  ctx: AndroidSecretFillCtx,
  args: { readonly target: actions.ActionTarget; readonly value: string },
): Promise<AndroidSecretOutcome> {
  const out = await blindFillOutcome(ctx.secrets, {
    raw: args.value,
    engine: ctx.engine,
    why: ANDROID_SECRET_WHY,
    target: args.target,
    classify: () => classifyAndroidSecretField(ctx.elements, ctx.readRoots, args.target),
    ...androidBlindTransport(ctx.io, ctx.elements, ctx.readRoots, args.target),
  });
  return out.kind === "typed" ? { kind: "typed", warnings: out.warnings ?? [] } : out;
}

/** A blind fill's outcome with the warnings list always present. */
export type AndroidSecretOutcome =
  Exclude<BlindFillOutcome, { kind: "typed" }> | { kind: "typed"; warnings: readonly string[] };

/** The Android transport for one `fill`, spreadable into a `BlindFillRequest`.
 *  Empty when the device has no helper path or the hierarchy cannot be read,
 *  so the policy refuses with `native-secret-unsupported`. */
export function androidBlindTransport(
  io: AndroidSecretTypingIO,
  elements: ElementSubstrate,
  readRoots: (() => Promise<readonly NativeNode[]>) | undefined,
  target: actions.ActionTarget,
): BlindFillTransport {
  const prepare = io.prepareSecretTyping?.bind(io);
  if (!prepare || !io.typeSecret || !readRoots) return {};
  return {
    prepare: async () => (await prepare()).warnings,
    type: (value, ctx) => typeIntoField({ io, elements, readRoots, target }, value, ctx),
  };
}

const PHYSICAL_SECURE_FIELD_ERROR =
  "android-device-secure-field: refused to type into a password field on a physical Android " +
  "device. `adb shell input text` exposes typed values in host and device arguments, so a " +
  "person enters passwords directly on the phone.";

/** A literal value into a password field, refused on an emulator too once
 *  `native-secrets` is on, so a password reaches a device only as an alias. */
const LITERAL_SECURE_FIELD_ERROR =
  "android-device-secure-field: refused to type a literal value into a password field. With " +
  "the `native-secrets` capability on, a password reaches the device only as a registered " +
  "`<NAME>` alias.";

/** The refusal for typing into a password field: the physical-device one, or
 *  the emulator one that applies only because `native-secrets` is on. */
export function secureFieldError(literalOnly: boolean): string {
  return literalOnly ? LITERAL_SECURE_FIELD_ERROR : PHYSICAL_SECURE_FIELD_ERROR;
}

/** Resolve the target, then read a fresh hierarchy: a password field, an
 *  ordinary field, or nothing this engine can vouch for. */
export async function classifyAndroidSecretField(
  elements: ElementSubstrate,
  readRoots: (() => Promise<readonly NativeNode[]>) | undefined,
  target: actions.ActionTarget,
): Promise<SecretField> {
  if (!readRoots) return { kind: "unverified" };
  const at = await pointFor(elements, target);
  if ("error" in at) return { kind: "unverified" };
  return hasPasswordNodeAt(await readRoots(), at.point) ? { kind: "secure" } : { kind: "plain" };
}
