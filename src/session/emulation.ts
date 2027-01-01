// Per-primitive device-emulation state + appliers.
//
// Sits alongside `device.ts` (which resolves a Playwright preset at *context-
// creation* time). The primitives here are the runtime-mutable surface: 7 MCP
// tools that each set ONE Playwright/CDP emulation knob on a live session, so
// agents don't have to over-specify a bundled `emulate({...})` payload on
// every call.
//
// Persistence model. Each setting's resolved value is stored on the
// `SessionEntry.deviceEmulation` bag for the session's lifetime. One re-apply
// path: new page in the same context — a `BrowserContext.on("page")` hook
// re-runs the applier so a tab opened mid-session inherits the overrides.
//
// Runtime-vs-context-time. Playwright's `BrowserContext` bakes some options
// (`locale`, `timezoneId`, `userAgent`) at creation; there is no public mutator
// for them on an existing context. CDP `Emulation.setLocaleOverride`,
// `Emulation.setTimezoneOverride`, and `Network.setUserAgentOverride` DO take
// effect post-creation, so this module routes those three through the
// per-page CDP session. The remaining four — geolocation, colour scheme,
// reduced motion, permissions — have stable Playwright mid-session mutators
// and use those. See per-applier comments for the exact mechanism.

import type { BrowserContext, CDPSession, Page } from "playwright-core";
import { contextBindingBudget } from "./context-binding-budget.js";

const LOCALE_NAVIGATOR_INIT_KEY = "emulation:locale-navigator";

// The plain-data emulation vocabulary lives in `emulation-types.ts` so the
// EmulationSubstrate port can name it without reaching playwright-core through
// this module's appliers. Re-exported here so every existing importer is
// unchanged.
export type {
  ColorScheme,
  ReducedMotion,
  GeolocationCoords,
  PermissionGrant,
  EmulationState,
} from "./emulation-types.js";
export { newEmulationState } from "./emulation-types.js";
import type {
  ColorScheme,
  ReducedMotion,
  GeolocationCoords,
  EmulationState,
} from "./emulation-types.js";

export interface ReapplyEmulationOptions {
  /** When true (attached session sharing a browser context), apply
   *  geolocation per page via CDP and skip context-wide `grantPermissions`. */
  attached?: boolean;
}

/** Re-apply every set knob to a freshly attached page/context. Used on
 *  `BrowserContext.on("page")` and on session re-attach. Best-effort: each
 *  applier swallows its own error and the next still runs.
 *
 *  `cdpFor(page)` returns the CDP session for the page — owned by the caller
 *  (the registry creates one CDP session per primary page). For secondary
 *  pages opened via `on("page")`, the caller passes a freshly-created CDP. */
export async function reapplyAll(
  context: BrowserContext,
  page: Page,
  cdp: CDPSession,
  state: EmulationState,
  opts: ReapplyEmulationOptions = {},
): Promise<void> {
  if (state.locale !== undefined) await applyLocaleCdp(cdp, state.locale).catch(() => undefined);
  if (state.timezoneId !== undefined)
    await applyTimezoneCdp(cdp, state.timezoneId).catch(() => undefined);
  if (state.userAgent !== undefined)
    await applyUserAgentCdp(cdp, state.userAgent).catch(() => undefined);
  if (state.geolocation !== undefined) {
    const geo = opts.attached
      ? applyGeolocationCdp(cdp, state.geolocation)
      : applyGeolocation(context, state.geolocation);
    await geo.catch(() => undefined);
  }
  if (state.colorScheme !== undefined)
    await applyColorScheme(page, state.colorScheme).catch(() => undefined);
  if (state.reducedMotion !== undefined)
    await applyReducedMotion(page, state.reducedMotion).catch(() => undefined);
  if (opts.attached) return;
  for (const [origin, perms] of state.permissions) {
    const permOpts = origin ? { origin } : undefined;
    await context.grantPermissions(perms, permOpts).catch(() => undefined);
  }
}

// ---------------- locale (CDP override + navigator patch) ----------------

/** `Emulation.setLocaleOverride` — moves the `Accept-Language` header AND the
 *  ICU/`Intl` default locale. It does NOT change `navigator.language` /
 *  `navigator.languages` (those are JS getters fixed at document creation), so a
 *  full locale emulation pairs this with `applyLocaleNavigator`. Passing empty
 *  string clears the override (CDP semantics). */
export async function applyLocaleCdp(cdp: CDPSession, locale: string): Promise<void> {
  await cdp.send("Emulation.setLocaleOverride", { locale });
}

export async function clearLocaleCdp(cdp: CDPSession): Promise<void> {
  // Per CDP, omitting `locale` clears the override. Playwright's send() is
  // strict-typed so we pass empty-string which the protocol treats as clear.
  await cdp.send("Emulation.setLocaleOverride", { locale: "" });
}

/** BCP-47 tag → a `navigator.languages` chain: "fr-FR" → ["fr-FR","fr"]. */
function localeChain(locale: string): string[] {
  const base = locale.split("-")[0];
  return base && base !== locale ? [locale, base] : [locale];
}

/** The page-side patch that makes `navigator.language` / `navigator.languages`
 *  report the emulated locale — the JS signal `setLocaleOverride` leaves alone.
 *  Idempotent via a window flag: the first run captures the originals and
 *  installs configurable getters; every run only updates the value, so repeated
 *  `set_locale` calls (and the context re-running the script on new documents)
 *  never stack property redefinitions. An empty locale restores the original. */
function localeNavigatorScript(locale: string): string {
  const value = locale ? JSON.stringify(locale) : "null";
  const list = locale ? JSON.stringify(localeChain(locale)) : "null";
  return `(() => {
  const w = window;
  if (!w.__browxLocale) {
    w.__browxLocale = {
      lang: navigator.language,
      langs: Array.prototype.slice.call(navigator.languages),
    };
    Object.defineProperty(navigator, "language", {
      configurable: true,
      get: () => (w.__browxLocale.override === undefined ? w.__browxLocale.lang : w.__browxLocale.override),
    });
    Object.defineProperty(navigator, "languages", {
      configurable: true,
      get: () => (w.__browxLocale.overrideList === undefined ? w.__browxLocale.langs : w.__browxLocale.overrideList),
    });
  }
  w.__browxLocale.override = ${value} === null ? undefined : ${value};
  w.__browxLocale.overrideList = ${list} === null ? undefined : ${list};
})();`;
}

/** Companion to `applyLocaleCdp`: patch the JS `navigator.language(s)` signal.
 *  Registers a context-level init script (future documents + new tabs inherit
 *  it) AND re-runs it in the current document for immediate effect. Pass an empty
 *  locale to restore the captured originals. */
export async function applyLocaleNavigator(
  context: BrowserContext,
  page: Page,
  locale: string,
): Promise<void> {
  const script = localeNavigatorScript(locale);
  await contextBindingBudget.installInitScript(context, LOCALE_NAVIGATOR_INIT_KEY, script);
  await page.evaluate(script).catch(() => undefined);
}

// ---------------- timezone (CDP-only mid-session) ----------------

export async function applyTimezoneCdp(cdp: CDPSession, timezoneId: string): Promise<void> {
  await cdp.send("Emulation.setTimezoneOverride", { timezoneId });
}

export async function clearTimezoneCdp(cdp: CDPSession): Promise<void> {
  await cdp.send("Emulation.setTimezoneOverride", { timezoneId: "" });
}

// ---------------- geolocation (Playwright context mutator) ----------------

export async function applyGeolocation(
  context: BrowserContext,
  coords: GeolocationCoords,
): Promise<void> {
  await context.setGeolocation({
    latitude: coords.latitude,
    longitude: coords.longitude,
    accuracy: coords.accuracy ?? 0,
  });
}

export async function clearGeolocation(context: BrowserContext): Promise<void> {
  await context.setGeolocation(null);
}

/** Per-page CDP geolocation override for attached sessions so unrelated tabs
 *  in the shared browser context keep their own geolocation. */
export async function applyGeolocationCdp(
  cdp: CDPSession,
  coords: GeolocationCoords,
): Promise<void> {
  await cdp.send("Emulation.setGeolocationOverride", {
    latitude: coords.latitude,
    longitude: coords.longitude,
    accuracy: coords.accuracy ?? 0,
  });
}

export async function clearGeolocationCdp(cdp: CDPSession): Promise<void> {
  await cdp.send("Emulation.clearGeolocationOverride");
}

// ---------------- colour scheme (Playwright page mutator) ----------------

export async function applyColorScheme(page: Page, scheme: ColorScheme): Promise<void> {
  await page.emulateMedia({ colorScheme: scheme });
}

// ---------------- reduced motion (Playwright page mutator) ----------------

export async function applyReducedMotion(page: Page, motion: ReducedMotion): Promise<void> {
  await page.emulateMedia({ reducedMotion: motion });
}

// ---------------- user agent (CDP-only mid-session) ----------------

export async function applyUserAgentCdp(cdp: CDPSession, userAgent: string): Promise<void> {
  await cdp.send("Network.setUserAgentOverride", { userAgent });
}

export async function clearUserAgentCdp(cdp: CDPSession): Promise<void> {
  // Empty-string clears the override per CDP.
  await cdp.send("Network.setUserAgentOverride", { userAgent: "" });
}

// ---------------- permissions ----------------

/** Replace the grant for a single origin (or "" = current page origin).
 *  Issues the Playwright call first, then updates the state bag only on success. */
export async function applyPermissions(
  context: BrowserContext,
  state: EmulationState,
  permissions: string[],
  origin?: string,
): Promise<void> {
  const key = origin ?? "";
  const copy = [...permissions];
  const opts = origin ? { origin } : undefined;
  await context.grantPermissions(copy, opts);
  state.permissions.set(key, copy);
}

export async function clearPermissions(
  context: BrowserContext,
  state: EmulationState,
  origin?: string,
): Promise<void> {
  // Playwright doesn't expose per-origin permission revocation — only the
  // context-wide `clearPermissions`. We mirror that semantics: clearing wipes
  // the context first, then every grant in the state bag only on success.
  if (origin !== undefined) {
    // Caller asked to clear ONE origin; we issued a full clear because the
    // platform doesn't support partial — surface as a warning at the tool layer.
  }
  await context.clearPermissions();
  state.permissions.clear();
}

/** Distinct-warning helper. BYOB / attached sessions push CDP overrides into
 *  Chrome that browxai does NOT own and CANNOT undo on detach in every case
 *  (the human's browser keeps the override until they navigate / restart).
 *  Tools surface this string in their result `warnings` whenever an emulation
 *  override is applied to an attached session. */
export const BYOB_EMULATION_WARNING =
  "BYOB caveat: this emulation override is applied through CDP to an attached " +
  "Chrome that browxai does not own. It stays on that browser after browxai " +
  "detaches, until the person using it navigates or restarts it.";
