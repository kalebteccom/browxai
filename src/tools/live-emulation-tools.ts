import { requireCdp, requirePlaywright, requirePlaywrightPage } from "../engine/index.js";
import {
  applyLocaleCdp,
  applyLocaleNavigator,
  applyLocaleToPopup,
  clearLocaleCdp,
  applyTimezoneCdp,
  clearTimezoneCdp,
  applyUserAgentCdp,
  clearUserAgentCdp,
  applyPermissions,
  clearPermissions,
  type ReducedMotion,
} from "../session/emulation.js";
import { setTabVisibility } from "../page/visibility.js";
import type { ToolHost } from "./host.js";
import { SESSION_ARG } from "./schemas.js";
import { askHumanGrantGate } from "./ask-human-gate.js";
import { handleNativeGrantPermissions } from "./native-file-tools.js";
import { policyGrantsOf } from "../session/policy-grants.js";
import { WRAPPED_PERMISSIONS } from "../session/permission-policy.js";
import { jsonResult } from "./json-result.js";
import {
  buildNativeGrantInput,
  byobPermissionsRefusal,
  clearPermissionsNote,
  emulationError,
  emulationRefusal,
  emulationResult,
  emulationSchemas,
  grantOrigin,
} from "./live-emulation-helpers.js";

/**
 * Per-primitive live emulation — the seven sibling mutators that each set ONE
 * live knob on the session (`set_locale` / `set_timezone` / `set_geolocation` /
 * `set_color_scheme` / `set_reduced_motion` / `set_user_agent` /
 * `grant_permissions`) plus `tab_visibility`. State persists on the SessionEntry.
 * Registered through the shared `ToolHost` seam.
 */
export function registerLiveEmulationTools(host: ToolHost): void {
  const { z, register, gateCheck, subInterfaceGate, engineGate, entryFor, emulationFor } = host;
  const schemas = emulationSchemas(z);

  // Seven sibling mutators (locale, timezone, geolocation, colour scheme,
  // reduced motion, UA, permissions). State persists on `SessionEntry` so new
  // tabs inherit overrides. Context-time-only Playwright knobs route via CDP;
  // attached sessions emit a BYOB persistence warning.

  register(
    "set_locale",
    {
      capability: "action",
      batchable: true,
      deep: true,
      description:
        "Override the session's browser locale (`navigator.language` and `languages`, and the `Intl.*` defaults). The `Accept-Language` request header does not change, so a server that picks the language from it still sends the browser's own. It applies to the current page at once, persists across navigation and new tabs, and `locale: null` clears it. Playwright's context locale is fixed at creation, so this combines CDP `Emulation.setLocaleOverride` (Intl) with an init script that patches the `navigator.language(s)` getters. On `attached` sessions both cover the session's own tab and the popups opened from it, before or after the call.",
      inputSchema: {
        locale: schemas.locale.describe(
          'BCP-47 locale tag, e.g. "en-US", "de-DE", "ja-JP". Pass null (or omit) to clear the override and restore the browser default.',
        ),
        ...SESSION_ARG,
      },
    },
    async ({ locale, session }) => {
      const g = gateCheck("set_locale");
      if (g) return g;
      const e = await entryFor(session);
      const eg = engineGate("set_locale", e);
      if (eg) return eg;
      try {
        const localePage = requirePlaywrightPage(e.session);
        // The context of an attached session holds tabs it does not own.
        const scope = e.mode === "attached" ? localePage : localePage.context();
        if (locale === null || locale === undefined) {
          await clearLocaleCdp(requireCdp(e.session));
          await applyLocaleNavigator(scope, localePage, "");
          e.deviceEmulation.locale = undefined;
          await e.popups?.each((popup, cdp) => applyLocaleToPopup(popup, cdp, undefined));
          return emulationResult(e, { locale: null });
        }
        await applyLocaleCdp(requireCdp(e.session), locale);
        await applyLocaleNavigator(scope, localePage, locale);
        e.deviceEmulation.locale = locale;
        await e.popups?.each((popup, cdp) => applyLocaleToPopup(popup, cdp, locale));
        return emulationResult(e, { locale });
      } catch (err) {
        return emulationError("set_locale", err);
      }
    },
  );

  register(
    "set_timezone",
    {
      capability: "action",
      batchable: true,
      deep: true,
      description:
        "Override the session's IANA timezone for `Date`, `Intl.DateTimeFormat` and similar. Persists across navigation and new tabs; `timezoneId: null` clears it. Playwright's context timezone is fixed at creation, so this uses CDP `Emulation.setTimezoneOverride`. On `attached` sessions the override stays on your Chrome after detach.",
      inputSchema: {
        timezoneId: schemas.timezoneId.describe(
          'IANA timezone, e.g. "America/New_York", "Europe/London", "Asia/Tokyo". Pass null (or omit) to clear.',
        ),
        ...SESSION_ARG,
      },
    },
    async ({ timezoneId, session }) => {
      const g = gateCheck("set_timezone");
      if (g) return g;
      const e = await entryFor(session);
      const eg = engineGate("set_timezone", e);
      if (eg) return eg;
      try {
        if (timezoneId === null || timezoneId === undefined) {
          await clearTimezoneCdp(requireCdp(e.session));
          e.deviceEmulation.timezoneId = undefined;
          return emulationResult(e, { timezoneId: null });
        }
        await applyTimezoneCdp(requireCdp(e.session), timezoneId);
        e.deviceEmulation.timezoneId = timezoneId;
        return emulationResult(e, { timezoneId });
      } catch (err) {
        return emulationError("set_timezone", err);
      }
    },
  );

  register(
    "set_geolocation",
    {
      capability: "action",
      batchable: true,
      description:
        "Override the session's Geolocation reading (`context.setGeolocation()` on the live context). The page must also hold the `geolocation` permission (`grant_permissions`) before `navigator.geolocation` delivers it. Omit the coordinates, or pass `latitude:null`, to clear.",
      inputSchema: {
        latitude: schemas.latitude.describe(
          "Latitude in degrees [-90, 90]. Pass null (or omit) to clear the override.",
        ),
        longitude: schemas.longitude.describe("Longitude in degrees [-180, 180]."),
        accuracy: schemas.accuracy.describe("Accuracy radius in metres. Default 0."),
        ...SESSION_ARG,
      },
    },
    async ({ latitude, longitude, accuracy, session }) => {
      const g = gateCheck("set_geolocation");
      if (g) return g;
      const e = await entryFor(session);
      const sg = subInterfaceGate("set_geolocation", "emulation", e);
      if (sg) return sg;
      try {
        const isClear = latitude === null || latitude === undefined;
        if (isClear) {
          if (longitude !== undefined || accuracy !== undefined) {
            return emulationError(
              "set_geolocation",
              new Error("latitude is required when longitude or accuracy is set"),
            );
          }
          const r = await emulationFor(e).setGeolocation(null);
          if (r.kind === "refusal") return emulationRefusal("set_geolocation", r);
          e.deviceEmulation.geolocation = undefined;
          return emulationResult(e, { geolocation: null });
        }
        if (longitude === undefined) {
          return emulationError(
            "set_geolocation",
            new Error("longitude is required when latitude is set"),
          );
        }
        const coords = { latitude, longitude, accuracy };
        const r = await emulationFor(e).setGeolocation(coords);
        if (r.kind === "refusal") return emulationRefusal("set_geolocation", r);
        e.deviceEmulation.geolocation = coords;
        const warnings: string[] = [];
        if (![...e.deviceEmulation.permissions.values()].flat().includes("geolocation")) {
          warnings.push(
            'set_geolocation: pages need the `geolocation` permission for navigator.geolocation to deliver this. Call grant_permissions({ permissions: ["geolocation"] }) for the relevant origin.',
          );
        }
        return emulationResult(e, { geolocation: coords }, { warnings });
      } catch (err) {
        return emulationError("set_geolocation", err);
      }
    },
  );

  register(
    "set_color_scheme",
    {
      capability: "action",
      batchable: true,
      description:
        'Override the session\'s `prefers-color-scheme` media query to drive dark-mode rendering (`page.emulateMedia({colorScheme})`), effective at once. Pass `"no-preference"` to clear.',
      inputSchema: {
        scheme: z
          .enum(["light", "dark", "no-preference"])
          .describe(
            "`light` / `dark` force the scheme; `no-preference` clears the override and restores the system default.",
          ),
        ...SESSION_ARG,
      },
    },
    async ({ scheme, session }) => {
      const g = gateCheck("set_color_scheme");
      if (g) return g;
      const e = await entryFor(session);
      const sg = subInterfaceGate("set_color_scheme", "emulation", e);
      if (sg) return sg;
      try {
        const r = await emulationFor(e).setColorScheme(scheme);
        if (r.kind === "refusal") return emulationRefusal("set_color_scheme", r);
        e.deviceEmulation.colorScheme = scheme === "no-preference" ? undefined : scheme;
        return emulationResult(e, { colorScheme: scheme });
      } catch (err) {
        return emulationError("set_color_scheme", err);
      }
    },
  );

  register(
    "set_reduced_motion",
    {
      capability: "action",
      batchable: true,
      description:
        "Override the session's `prefers-reduced-motion` media query, to calm an animation-heavy page or to check the reduced-motion path (`page.emulateMedia({reducedMotion})`). Pass `on:false` to clear.",
      inputSchema: {
        on: z.boolean().describe("true → `reduce`; false → `no-preference` (clears the override)."),
        ...SESSION_ARG,
      },
    },
    async ({ on, session }) => {
      const g = gateCheck("set_reduced_motion");
      if (g) return g;
      const e = await entryFor(session);
      const sg = subInterfaceGate("set_reduced_motion", "emulation", e);
      if (sg) return sg;
      try {
        const motion: ReducedMotion = on ? "reduce" : "no-preference";
        const r = await emulationFor(e).setReducedMotion(motion);
        if (r.kind === "refusal") return emulationRefusal("set_reduced_motion", r);
        e.deviceEmulation.reducedMotion = on ? "reduce" : undefined;
        return emulationResult(e, { reducedMotion: motion });
      } catch (err) {
        return emulationError("set_reduced_motion", err);
      }
    },
  );

  register(
    "set_user_agent",
    {
      capability: "action",
      batchable: true,
      deep: true,
      description:
        "Override the session's User-Agent (HTTP header and `navigator.userAgent`). Persists across navigation and new tabs; `userAgent: null` clears it. Playwright's context user agent is fixed at creation, so this uses CDP `Network.setUserAgentOverride`, which updates both values. On `attached` sessions the override stays on your Chrome after detach.",
      inputSchema: {
        userAgent: schemas.userAgent.describe(
          "Full User-Agent string. Pass null (or omit) to clear and restore the browser default.",
        ),
        ...SESSION_ARG,
      },
    },
    async ({ userAgent, session }) => {
      const g = gateCheck("set_user_agent");
      if (g) return g;
      const e = await entryFor(session);
      const eg = engineGate("set_user_agent", e);
      if (eg) return eg;
      try {
        if (userAgent === null || userAgent === undefined) {
          await clearUserAgentCdp(requireCdp(e.session));
          e.deviceEmulation.userAgent = undefined;
          return emulationResult(e, { userAgent: null });
        }
        await applyUserAgentCdp(requireCdp(e.session), userAgent);
        e.deviceEmulation.userAgent = userAgent;
        return emulationResult(e, { userAgent });
      } catch (err) {
        return emulationError("set_user_agent", err);
      }
    },
  );

  register(
    "grant_permissions",
    {
      capability: "action",
      batchable: true,
      byobPrecheck: (_args, e) => byobPermissionsRefusal(e),
      description:
        "Grant (or revoke/reset) permissions for the active session. On browsers, grants Chromium permissions in bulk (`geolocation`, `notifications`, `clipboard-read`, `clipboard-write`, `camera`, `microphone`, `midi`, `background-sync`, sensors, `payment-handler`), on `origin` or, without it, on the current page's origin. A grant replaces the earlier one for the same origin and leaves other origins as they are. An empty/omitted `permissions` list clears all grants for the context. On `android-app` emulator (`adb shell pm grant/revoke`) and `ios-app` Simulator (`xcrun simctl privacy grant|revoke|reset`), applies allowlisted runtime permissions ONLY to the app under test (`camera`, `microphone`, `geolocation`/`location`, `notifications` under `action`; `photos`/`media`, `photos-add`, `storage` additionally require `file-io`; personal data stores such as `contacts`, `calendar`, `phone`, `sms`, `reminders` are refused; `simctl privacy` omits `camera` and `notifications`). Physical Android devices and real iPhones refuse with `android-device-permissions-refused` / `ios-device-permissions-refused`. Permissions held on `ask-human` require `human-gate-override`.",
      inputSchema: {
        permissions: schemas.permissions.describe(
          "List of permission names. Pass empty array (or omit) to clear/reset grants (context-wide on browsers; scoped to the app under test on Android emulator and iOS Simulator).",
        ),
        action: z
          .enum(["grant", "revoke", "reset"])
          .optional()
          .describe(
            'Optional action for native emulator/simulator sessions: `"grant"` (default when `permissions` is non-empty), `"revoke"`, or `"reset"` (default when `permissions` is empty/omitted). On browser sessions, `"revoke"` is refused (use `"reset"` to clear all grants).',
          ),
        origin: schemas.origin.describe(
          'Browser only: origin to scope the grant to (e.g. "https://example.com"). Omit to use the current page\'s origin.',
        ),
        ...SESSION_ARG,
      },
    },
    async ({ permissions, action, origin, session }) => {
      const g = gateCheck("grant_permissions");
      if (g) return g;
      const e = await entryFor(session);
      try {
        const nativeHandle = e.session.native?.();
        if (nativeHandle) {
          return await handleNativeGrantPermissions(
            gateCheck,
            e,
            nativeHandle,
            buildNativeGrantInput(permissions, action),
          );
        }
        const attachedRefusal = byobPermissionsRefusal(e);
        if (attachedRefusal) return attachedRefusal;
        if (action === "revoke") {
          return emulationError(
            "grant_permissions",
            new Error(
              'action "revoke" is not supported on browser sessions; use action "reset" (or empty/omitted `permissions`) to clear all grants.',
            ),
          );
        }
        if (action === "reset" || !permissions || permissions.length === 0) {
          await clearPermissions(requirePlaywright(e.session).context, e.deviceEmulation, origin);
          return emulationResult(
            e,
            { permissions: [], origin: origin ?? null },
            { note: clearPermissionsNote(origin) },
          );
        }
        const refused = askHumanGrantGate(
          gateCheck,
          "grant_permissions",
          permissions,
          (n) => e.permission.modeFor(n),
          WRAPPED_PERMISSIONS,
        );
        if (refused) return refused;
        const target = origin ?? grantOrigin(requirePlaywrightPage(e.session).url());
        if (target === undefined) {
          return emulationError(
            "grant_permissions",
            new Error(
              "the current page has no http(s) origin to grant to. Navigate first, or pass `origin`.",
            ),
          );
        }
        await applyPermissions(
          requirePlaywright(e.session).context,
          e.deviceEmulation,
          permissions,
          target,
          policyGrantsOf(e),
        );
        return emulationResult(e, { permissions, origin: target });
      } catch (err) {
        return emulationError("grant_permissions", err);
      }
    },
  );

  register(
    "tab_visibility",
    {
      capability: "navigation",
      description:
        'Background or foreground the session\'s tab, to reproduce bugs that appear only while the tab is hidden: throttled `setTimeout`, paused `requestAnimationFrame` (framework enter and animation hooks never run), and stale state replayed by a `visibilitychange` or focus handler on return. `state:"background"` overrides `document.visibilityState` and `hidden`, dispatches `visibilitychange`, and tries to take front focus away so real timer and rAF throttling applies (best effort under headless). With `holdMs` it backgrounds, holds hidden for that many ms, then foregrounds again, reproducing the round trip in one call. `state:"foreground"` restores visibility and focuses the tab.',
      inputSchema: {
        state: z
          .enum(["background", "foreground"])
          .describe("background = hide/deprioritise the tab; foreground = restore + re-focus."),
        holdMs: z
          .number()
          .int()
          .positive()
          .max(120_000)
          .optional()
          .describe(
            "background only: hold hidden this long (ms), then auto-foreground. Cap 120000.",
          ),
        ...SESSION_ARG,
      },
    },
    async ({ state, holdMs, session }) => {
      const g = gateCheck("tab_visibility");
      if (g) return g;
      const e = await entryFor(session);
      const sg = subInterfaceGate("tab_visibility", "page", e);
      if (sg) return sg;
      try {
        const result = await setTabVisibility(
          requirePlaywrightPage(e.session),
          requirePlaywright(e.session).context,
          state,
          holdMs,
        );
        return jsonResult(result);
      } catch (err) {
        return emulationError("tab_visibility", err);
      }
    },
  );
}
