// Cohesive validation, schema, and envelope helpers for `live-emulation-tools.ts`.

import type { z as zod } from "zod";
import type { EmulationResult } from "../page/emulation-substrate.js";
import { BYOB_EMULATION_WARNING } from "../session/emulation.js";
import type { SessionEntry } from "../session/registry.js";
import { estimateTokens } from "../util/tokens.js";
import { jsonResult, safeErrorMessage, type TextResponse } from "./json-result.js";

/** True when `value` contains ASCII control characters (0x00–0x1F or 0x7F). */
export function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/** True when `value` is a canonical `http:` or `https:` origin with no path,
 *  query, fragment, userinfo, or control chars. */
export function isValidHttpOrigin(value: string): boolean {
  if (hasControlChars(value)) return false;
  try {
    const url = new URL(value);
    return /^https?:$/.test(url.protocol) && url.origin === value;
  } catch {
    return false;
  }
}

/** Snapshot of the session's live emulation overrides for result envelopes. */
export function emulationState(e: SessionEntry): Record<string, unknown> {
  return {
    locale: e.deviceEmulation.locale ?? null,
    timezoneId: e.deviceEmulation.timezoneId ?? null,
    geolocation: e.deviceEmulation.geolocation ?? null,
    colorScheme: e.deviceEmulation.colorScheme ?? null,
    reducedMotion: e.deviceEmulation.reducedMotion ?? null,
    userAgent: e.deviceEmulation.userAgent ?? null,
    permissions: Object.fromEntries(e.deviceEmulation.permissions),
  };
}

/** Wrap an emulation-tool result with the standard envelope (`ok`, `applied`,
 *  `state` snapshot, `tokensEstimate`, plus BYOB warning when applicable). */
export function emulationResult(
  e: SessionEntry,
  applied: Record<string, unknown>,
  extra: { warnings?: string[]; note?: string } = {},
): TextResponse {
  const warnings: string[] = [...(extra.warnings ?? [])];
  if (e.mode === "attached") warnings.push(BYOB_EMULATION_WARNING);
  const body: Record<string, unknown> = {
    ok: true,
    session: e.id,
    applied,
    state: emulationState(e),
  };
  if (warnings.length) body.warnings = warnings;
  if (extra.note) body.note = extra.note;
  body.tokensEstimate = estimateTokens(JSON.stringify(body));
  return jsonResult(body);
}

/** Standard emulation failure envelope. */
export function emulationError(toolName: string, err: unknown): TextResponse {
  return jsonResult({
    ok: false,
    action: { type: toolName },
    error: safeErrorMessage(err),
    tokensEstimate: 0,
  });
}

/** Render an EmulationSubstrate refusal as the standard failure envelope. */
export function emulationRefusal(
  toolName: string,
  refusal: EmulationResult & { kind: "refusal" },
): TextResponse {
  return jsonResult({
    ok: false,
    action: { type: toolName },
    error: refusal.error,
    ...(refusal.hint ? { hint: refusal.hint } : {}),
    tokensEstimate: 0,
  });
}

/** Refuse `grant_permissions` on attached non-native sessions (Playwright
 *  permission grants/clears apply to every tab in the shared browser context).
 *  Shared by `byobPrecheck` (runs before the attached-session human prompt)
 *  and the handler body (for direct calls bypassing the register wrapper). */
export function byobPermissionsRefusal(e: SessionEntry): TextResponse | null {
  if (e.session.native?.() || e.mode !== "attached") return null;
  return jsonResult({
    ok: false,
    action: { type: "grant_permissions" },
    code: "byob-permissions-unsupported",
    error:
      "`grant_permissions` is not supported on attached sessions: Playwright permission grants and clears apply to every tab in the shared browser context. Use `set_permission_policy` instead.",
    tokensEstimate: 0,
  });
}

/** Build the optional input object forwarded to native `grant_permissions`. */
export function buildNativeGrantInput(
  permissions: string[] | undefined,
  action: "grant" | "revoke" | "reset" | undefined,
): { permissions?: string[]; action?: "grant" | "revoke" | "reset" } {
  const input: { permissions?: string[]; action?: "grant" | "revoke" | "reset" } = {};
  if (permissions !== undefined) input.permissions = permissions;
  if (action !== undefined) input.action = action;
  return input;
}

/** The origin a grant with no `origin` covers: the current page's. Undefined
 *  when the page has none to grant to (`about:blank`, `data:`, `file:`). */
export function grantOrigin(pageUrl: string): string | undefined {
  if (!URL.canParse(pageUrl)) return undefined;
  const { origin } = new URL(pageUrl);
  return isValidHttpOrigin(origin) ? origin : undefined;
}

/** Human-readable note returned when clearing browser permission grants. */
export function clearPermissionsNote(origin: string | undefined): string {
  return origin !== undefined
    ? "Per-origin permission revocation isn't supported by Playwright; cleared all grants for the session context."
    : "Cleared all permission grants for the session context.";
}

/** Bounded input schemas shared by the live emulation tools. */
export function emulationSchemas(z: typeof zod) {
  return {
    locale: z
      .union([
        z
          .string()
          .min(1)
          .max(64)
          .regex(/^[A-Za-z0-9_-]+$/),
        z.null(),
      ])
      .optional(),
    timezoneId: z
      .union([
        z
          .string()
          .min(1)
          .max(128)
          .regex(/^[A-Za-z0-9_/+.:-]+$/),
        z.null(),
      ])
      .optional(),
    userAgent: z
      .union([
        z
          .string()
          .min(1)
          .max(1024)
          .refine((v) => !hasControlChars(v), "must not contain control characters"),
        z.null(),
      ])
      .optional(),
    latitude: z.union([z.number().finite().min(-90).max(90), z.null()]).optional(),
    longitude: z.number().finite().min(-180).max(180).optional(),
    accuracy: z.number().finite().nonnegative().max(1_000_000).optional(),
    permissions: z.array(z.string().min(1).max(64)).max(64).optional(),
    origin: z
      .string()
      .min(1)
      .max(512)
      .refine(isValidHttpOrigin, 'must be a valid http(s) origin (e.g. "https://example.com")')
      .optional(),
  };
}
