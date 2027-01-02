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
import { contextBindingBudget, type BindingHost } from "./context-binding-budget.js";

const LOCALE_NAVIGATOR_INIT_KEY = "emulation:locale-navigator";

// The plain-data emulation vocabulary lives in `emulation-types.ts` so the
// EmulationSubstrate port can name it without reaching playwright-core through
// this module's appliers. Re-exported here so every existing importer is
// unchanged.
export type {
  ColorScheme,
  ReducedMotion,
  GeolocationCoords,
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
   *  geolocation per page via CDP, patch `navigator.language(s)` on this page
   *  only, and skip context-wide `grantPermissions`. */
  attached?: boolean;
  /** What the permission policy grants, kept in every per-origin grant. */
  policyGrants?: PolicyGrants;
}

/** The names the permission policy allows, as the browser has to be given them.
 *  A Chromium browser reads a grant for one origin as that origin's whole set,
 *  so there the names go with it too. */
export interface PolicyGrants {
  everywhere: readonly string[];
  perOrigin: readonly string[];
}

const NO_POLICY_GRANTS: PolicyGrants = { everywhere: [], perOrigin: [] };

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
  if (state.locale !== undefined) {
    await applyLocaleCdp(cdp, state.locale).catch(() => undefined);
    // Elsewhere the context-wide init script already covers a new page.
    if (opts.attached) await applyLocaleNavigator(page, page, state.locale).catch(() => undefined);
  }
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
    await grantFor(context, origin, perms, opts.policyGrants ?? NO_POLICY_GRANTS).catch(
      () => undefined,
    );
  }
}

// ---------------- locale (CDP override + navigator patch) ----------------

/** `Emulation.setLocaleOverride` moves the ICU/`Intl` default locale only. It
 *  does NOT change the `Accept-Language` request header, which keeps the
 *  browser's own languages, nor `navigator.language` / `navigator.languages`
 *  (JS getters fixed at document creation), so the tool pairs this with
 *  `applyLocaleNavigator`. Passing empty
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
 *  Registers an init script on `target` (future documents inherit it, and new
 *  tabs too when it is the context) AND re-runs it in the current document for
 *  immediate effect. An attached session passes its page: the context holds
 *  tabs of other sessions and of the person. Pass an empty locale to restore
 *  the captured originals. */
export async function applyLocaleNavigator(
  target: BindingHost,
  page: Page,
  locale: string,
): Promise<void> {
  const script = localeNavigatorScript(locale);
  await contextBindingBudget.installInitScript(target, LOCALE_NAVIGATOR_INIT_KEY, script);
  await page.evaluate(script).catch(() => undefined);
}

/** Change the locale of a popup an attached session opened earlier, or clear it.
 *  `cdp` is the session the popup's overrides go through. A popup in the process of
 *  the session's tab already has that tab's `Intl` override, and Chromium refuses a
 *  second one there, so a failed override still leaves the navigator patch to do. */
export async function applyLocaleToPopup(
  page: Page,
  cdp: Promise<CDPSession>,
  locale: string | undefined,
): Promise<void> {
  // Side by side: a CDP session that does not answer leaves the navigator half to work.
  await Promise.all([
    cdp
      .then((s) => (locale === undefined ? clearLocaleCdp(s) : applyLocaleCdp(s, locale)))
      .catch(() => undefined),
    applyLocaleNavigator(page, page, locale ?? ""),
  ]);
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

/** Grant `permissions` to `origin`, with what the policy gives every origin. */
async function grantFor(
  context: BrowserContext,
  origin: string,
  permissions: readonly string[],
  policy: PolicyGrants,
): Promise<void> {
  const names = [...new Set([...policy.perOrigin, ...permissions])];
  await context.grantPermissions(names, { origin });
}

/** Clear the context's grants, then give back the policy's and every recorded one. */
async function regrant(
  context: BrowserContext,
  grants: ReadonlyMap<string, string[]>,
  policy: PolicyGrants,
): Promise<void> {
  await context.clearPermissions();
  if (policy.everywhere.length > 0) {
    // Best effort, as when the policy was applied: an engine can lack a name.
    await context.grantPermissions([...policy.everywhere]).catch(() => undefined);
  }
  for (const [origin, perms] of grants) await grantFor(context, origin, perms, policy);
}

/** Replace the grant for one origin and leave the other origins' as they are.
 *  Playwright only adds to an origin's grants and can only clear all of them, so
 *  a set that drops a name clears and gives back the rest. The state bag changes only on success; a
 *  refused set is undone, because Playwright would repeat it on the next grant. */
export async function applyPermissions(
  context: BrowserContext,
  state: EmulationState,
  permissions: string[],
  origin: string,
  policy: PolicyGrants = NO_POLICY_GRANTS,
): Promise<void> {
  const next = new Map(state.permissions).set(origin, [...permissions]);
  const dropped = (state.permissions.get(origin) ?? []).some((p) => !permissions.includes(p));
  try {
    if (dropped) await regrant(context, next, policy);
    else await grantFor(context, origin, permissions, policy);
  } catch (err) {
    await regrant(context, state.permissions, policy).catch(() => undefined);
    throw err;
  }
  state.permissions.set(origin, [...permissions]);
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
