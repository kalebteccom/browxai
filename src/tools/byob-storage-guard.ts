// Attached-session storage guards shared by `storage-state-cookies-tools.ts`
// and `storage-web-auth-tools.ts`. Refuses whole-context wipes and enforces
// origin/hostname scoping on cookie mutations in shared browser contexts.

import { playwrightPageUrl } from "../engine/session-playwright.js";
import type { ToolResponse } from "./host.js";
import { jsonResult } from "./json-result.js";

export type AttachedEntryLike = {
  id: string;
  mode: string;
  session: Parameters<typeof playwrightPageUrl>[0];
};

export type CookieScopeArg = {
  url?: string | undefined;
  domain?: string | undefined;
};

/** Refuse whole-context destructive storage mutations on attached sessions. */
export function attachedStorageRefusal(
  tool: string,
  e: { id: string; mode: string },
  detail: string,
): ToolResponse | null {
  if (e.mode !== "attached") return null;
  return jsonResult({
    ok: false,
    code: "byob-storage-clear-unsupported",
    session: e.id,
    error:
      `\`${tool}\` is not supported on attached sessions. ${detail} ` +
      "Open a managed session instead.",
  });
}

function normCookieHost(host: string): string {
  return host.trim().toLowerCase();
}

function parseHttpUrl(raw: string): URL | null {
  try {
    const u = new URL(raw);
    return (u.protocol === "http:" || u.protocol === "https:") && u.hostname ? u : null;
  } catch {
    return null;
  }
}

function attachedPageOriginOrRefusal(
  tool: string,
  e: AttachedEntryLike,
): { origin: URL } | { refusal: ToolResponse } {
  const raw = playwrightPageUrl(e.session);
  const pageOrigin = raw ? parseHttpUrl(raw) : null;
  if (pageOrigin) return { origin: pageOrigin };
  return {
    refusal: jsonResult({
      ok: false,
      code: "byob-cookie-scope-required",
      session: e.id,
      error:
        `${tool}: attached session page must be on an http(s) origin ` +
        "before modifying cookies.",
    }),
  };
}

function cookieScopeError(
  tool: string,
  pageOrigin: URL,
  scope: CookieScopeArg,
): { code: string; error: string } | null {
  if (!scope.url && !scope.domain) {
    return {
      code: "byob-cookie-scope-required",
      error:
        `${tool}: explicit \`url\` or \`domain\` matching ${pageOrigin.origin} ` +
        "is required on attached sessions.",
    };
  }
  if (scope.url !== undefined) {
    const target = parseHttpUrl(scope.url);
    if (!target || target.origin !== pageOrigin.origin) {
      return {
        code: "byob-cookie-scope-mismatch",
        error: `${tool}: \`url\` must match the attached page origin ${pageOrigin.origin}.`,
      };
    }
  }
  if (scope.domain !== undefined) {
    const d = normCookieHost(scope.domain);
    const pageHost = normCookieHost(pageOrigin.hostname);
    if (!d || d.startsWith(".") || d.endsWith(".") || d !== pageHost) {
      return {
        code: "byob-cookie-scope-mismatch",
        error:
          `${tool}: \`domain\` must exactly match the attached page hostname ` +
          `${pageOrigin.hostname}.`,
      };
    }
  }
  return null;
}

/** On attached sessions, require explicit `url` or `domain` scoped strictly to
 *  the leased page's current http(s) origin (no missing scope, parent domains,
 *  leading-dot wildcards, trailing dots, or sibling-tab origins). */
export function attachedCookieScopeRefusal(
  tool: string,
  e: AttachedEntryLike,
  scope: CookieScopeArg,
): ToolResponse | null {
  if (e.mode !== "attached") return null;
  const resolved = attachedPageOriginOrRefusal(tool, e);
  if ("refusal" in resolved) return resolved.refusal;
  const err = cookieScopeError(tool, resolved.origin, scope);
  return err ? jsonResult({ ok: false, ...err, session: e.id }) : null;
}

/** On attached sessions, validate every cookie entry in a bulk merge payload
 *  against the leased page's exact http(s) origin/hostname. */
export function attachedCookieListScopeRefusal(
  tool: string,
  e: AttachedEntryLike,
  cookies: ReadonlyArray<unknown>,
): ToolResponse | null {
  if (e.mode !== "attached" || cookies.length === 0) return null;
  const resolved = attachedPageOriginOrRefusal(tool, e);
  if ("refusal" in resolved) return resolved.refusal;
  for (let i = 0; i < cookies.length; i++) {
    const c = cookies[i];
    if (!c || typeof c !== "object") {
      return jsonResult({
        ok: false,
        code: "byob-cookie-scope-required",
        session: e.id,
        error: `${tool}: cookies[${i}] must be an object scoped to ${resolved.origin.origin}.`,
      });
    }
    const rec = c as { url?: unknown; domain?: unknown };
    if (
      (rec.url !== undefined && typeof rec.url !== "string") ||
      (rec.domain !== undefined && typeof rec.domain !== "string")
    ) {
      return jsonResult({
        ok: false,
        code: "byob-cookie-scope-mismatch",
        session: e.id,
        error:
          `${tool} (cookies[${i}]): \`url\` and \`domain\` must be strings ` +
          `matching ${resolved.origin.origin}.`,
      });
    }
    const scope: CookieScopeArg = {
      ...(typeof rec.url === "string" ? { url: rec.url } : {}),
      ...(typeof rec.domain === "string" ? { domain: rec.domain } : {}),
    };
    const err = cookieScopeError(`${tool} (cookies[${i}])`, resolved.origin, scope);
    if (err) return jsonResult({ ok: false, ...err, session: e.id });
  }
  return null;
}

/** Refuse `inject_storage_state` on attached sessions when `mode` is not
 *  `"merge"`, or when merging cookies outside the leased page's exact origin. */
export function attachedInjectRefusal(
  mode: "replace" | "merge" | undefined,
  e: AttachedEntryLike,
  state?: unknown,
): ToolResponse | null {
  if (mode !== "merge") {
    return attachedStorageRefusal(
      "inject_storage_state",
      e,
      '`mode:"replace"` clears every cookie, localStorage, and IndexedDB entry in the shared browser context. Pass `mode:"merge"` to add cookies without wiping unrelated tabs.',
    );
  }
  const cookies =
    state && typeof state === "object" ? (state as { cookies?: unknown }).cookies : undefined;
  return Array.isArray(cookies)
    ? attachedCookieListScopeRefusal("inject_storage_state", e, cookies)
    : null;
}
