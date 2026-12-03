// The server half of the native blind-secret gate (RFC 0019 D2, D4). Built once
// per server: it exists only when `native-secrets` and `secrets` are both on
// (a native session also needs `native-device` to open at all), and it reads
// BROWX_NATIVE_SECRET_NAMES from the environment only, never from the config
// store, so no tool call can widen the list.

import { confirmNativeSecretType, type ConfirmContext } from "../policy/confirm.js";
import {
  NATIVE_SECRET_NAMES_ENV,
  parseNativeSecretNames,
  type NativeSecretServer,
} from "../page/native-secret-policy.js";
import type { SessionEntry } from "../session/registry.js";
import { capabilityMissing, type CapabilityConfig } from "../util/capabilities.js";

/** Every capability a blind secret fill needs. */
export const NATIVE_SECRET_CAPABILITIES = ["native-secrets", "secrets", "native-device"] as const;

/** The per-session server half, or undefined when any of the three
 *  capabilities is off. Throws at server build on a malformed
 *  BROWX_NATIVE_SECRET_NAMES. */
export function nativeSecretsServerFor(
  caps: CapabilityConfig,
  confirmCtxFor: (e: SessionEntry) => ConfirmContext,
  env: NodeJS.ProcessEnv = process.env,
): ((e: SessionEntry) => NativeSecretServer | undefined) | undefined {
  if (NATIVE_SECRET_CAPABILITIES.some((c) => capabilityMissing(c, caps))) return undefined;
  const allowedNames = parseNativeSecretNames(env[NATIVE_SECRET_NAMES_ENV]);
  return (e) => ({
    allowedNames,
    registry: e.secrets,
    confirm: (prompt) => confirmNativeSecretType(prompt, confirmCtxFor(e)),
  });
}
