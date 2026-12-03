// The android-app half of the blind-secret field policy (RFC 0019 D3): what a
// `<NAME>` fill's target is, and the refusal for a literal password once
// `native-secrets` is on. Kept beside the action substrate so the substrate
// stays one reason to change.

import type * as actions from "./actions-types.js";
import type { ElementSubstrate } from "./element-substrate-types.js";
import { pointFor } from "./native-actions.js";
import { hasPasswordNodeAt, type NativeNode } from "./native-hierarchy.js";
import type { SecretField } from "./native-secret-policy.js";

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
