import { requireCdp, requirePlaywright, requirePlaywrightPage } from "../engine/index.js";
import {
  applyLocaleCdp,
  applyLocaleNavigator,
  clearLocaleCdp,
  applyTimezoneCdp,
  clearTimezoneCdp,
  applyUserAgentCdp,
  clearUserAgentCdp,
  applyPermissions,
  clearPermissions,
  BYOB_EMULATION_WARNING,
  type ReducedMotion,
} from "../session/emulation.js";
import type { SessionEntry } from "../session/registry.js";
import { setTabVisibility } from "../page/visibility.js";
import { estimateTokens } from "../util/tokens.js";
import type { EmulationResult } from "../page/emulation-substrate.js";
import type { ToolHost } from "./host.js";
import { SESSION_ARG } from "./schemas.js";
import { askHumanGrantGate } from "./ask-human-gate.js";
import { handleNativeGrantPermissions } from "./native-file-tools.js";
import { WRAPPED_PERMISSIONS } from "../session/permission-policy.js";
import { jsonResult, type TextResponse } from "./json-result.js";

/**
 * Per-primitive live emulation — the seven sibling mutators that each set ONE
 * live knob on the session (`set_locale` / `set_timezone` / `set_geolocation` /
 * `set_color_scheme` / `set_reduced_motion` / `set_user_agent` /
 * `grant_permissions`) plus `tab_visibility`. State persists on the SessionEntry.
 * Registered through the shared `ToolHost` seam.
 */
export function registerLiveEmulationTools(host: ToolHost): void {
  const { z, register, gateCheck, subInterfaceGate, engineGate, entryFor, emulationFor } = host;

  // ---------- Per-primitive device emulation ----------
  //
  // Seven sibling tools (deliberately NOT a bundled `emulate({…})`) — each
  // mutates ONE Playwright/CDP knob on the live session: `set_locale`,
  // `set_timezone`, `set_geolocation`, `set_color_scheme`, `set_reduced_motion`,
  // `set_user_agent`, `grant_permissions`. State persists on the SessionEntry
  // so new pages within the same context re-apply automatically. CONTEXT-
  // time-only Playwright settings (locale, timezone, UA) are routed through
  // their CDP equivalents (`Emulation.setLocaleOverride`,
  // `Emulation.setTimezoneOverride`, `Network.setUserAgentOverride`) — those
  // DO take effect mid-session. The other four use Playwright's stable
  // mutators. BYOB / attached sessions surface a warning that overrides
  // applied via CDP outlive browxai's detach.

  /** Wrap an emulation-tool result with the standard envelope (`ok`, `applied`,
   *  `state` snapshot, `tokensEstimate`, plus BYOB warning when applicable). */
  const emulationResult = (
    e: SessionEntry,
    applied: Record<string, unknown>,
    extra: { warnings?: string[]; note?: string } = {},
  ): TextResponse => {
    const warnings: string[] = [...(extra.warnings ?? [])];
    if (e.mode === "attached") warnings.push(BYOB_EMULATION_WARNING);
    const body: Record<string, unknown> = {
      ok: true,
      session: e.id,
      applied,
      state: {
        locale: e.deviceEmulation.locale ?? null,
        timezoneId: e.deviceEmulation.timezoneId ?? null,
        geolocation: e.deviceEmulation.geolocation ?? null,
        colorScheme: e.deviceEmulation.colorScheme ?? null,
        reducedMotion: e.deviceEmulation.reducedMotion ?? null,
        userAgent: e.deviceEmulation.userAgent ?? null,
        permissions: Object.fromEntries(e.deviceEmulation.permissions),
      },
    };
    if (warnings.length) body.warnings = warnings;
    if (extra.note) body.note = extra.note;
    body.tokensEstimate = estimateTokens(JSON.stringify(body));
    return jsonResult(body);
  };

  /** Standard emulation failure envelope. */
  const emulationError = (toolName: string, err: unknown) =>
    jsonResult({
      ok: false,
      action: { type: toolName },
      error: err instanceof Error ? err.message : String(err),
      tokensEstimate: 0,
    });

  /** Render an EmulationSubstrate refusal as the standard failure envelope (the
   *  Safari adapter has no live surface for the knob). Carries the adapter's
   *  `hint` so the agent knows where the override IS available. */
  const emulationRefusal = (toolName: string, refusal: EmulationResult & { kind: "refusal" }) =>
    jsonResult({
      ok: false,
      action: { type: toolName },
      error: refusal.error,
      ...(refusal.hint ? { hint: refusal.hint } : {}),
      tokensEstimate: 0,
    });

  register(
    "set_locale",
    {
      capability: "action",
      batchable: true,
      deep: true,
      description:
        "Override the session's browser locale (`navigator.language` and `languages`, `Intl.*` defaults, the `Accept-Language` header). It applies to the current page at once, persists across navigation and new tabs, and `locale: null` clears it. Playwright's context locale is fixed at creation, so this combines CDP `Emulation.setLocaleOverride` (Accept-Language and Intl) with an init script that patches the `navigator.language(s)` getters. On `attached` sessions both overrides stay on your Chrome until it navigates or restarts after detach.",
      inputSchema: {
        locale: z
          .union([z.string(), z.null()])
          .optional()
          .describe(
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
        if (locale === null || locale === undefined) {
          await clearLocaleCdp(requireCdp(e.session));
          await applyLocaleNavigator(localePage.context(), localePage, "");
          e.deviceEmulation.locale = undefined;
          return emulationResult(e, { locale: null });
        }
        await applyLocaleCdp(requireCdp(e.session), locale);
        await applyLocaleNavigator(localePage.context(), localePage, locale);
        e.deviceEmulation.locale = locale;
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
        timezoneId: z
          .union([z.string(), z.null()])
          .optional()
          .describe(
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
        latitude: z
          .union([z.number(), z.null()])
          .optional()
          .describe("Latitude in degrees [-90, 90]. Pass null (or omit) to clear the override."),
        longitude: z.number().optional().describe("Longitude in degrees [-180, 180]."),
        accuracy: z
          .number()
          .nonnegative()
          .optional()
          .describe("Accuracy radius in metres. Default 0."),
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
        const grantedHere = e.deviceEmulation.permissions.get("") ?? [];
        const grantedAll = [...e.deviceEmulation.permissions.values()].flat();
        if (![...grantedHere, ...grantedAll].includes("geolocation")) {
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
        userAgent: z
          .union([z.string(), z.null()])
          .optional()
          .describe(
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
      description:
        "Grant (or revoke/reset) permissions for the active session. On browsers, grants Chromium permissions in bulk (`geolocation`, `notifications`, `clipboard-read`, `clipboard-write`, `camera`, `microphone`, `midi`, `background-sync`, sensors, `payment-handler`), scoped with `origin`, and an empty/omitted `permissions` list clears all grants for the context. On `android-app` emulator (`adb shell pm grant/revoke`) and `ios-app` Simulator (`xcrun simctl privacy grant|revoke|reset`), applies allowlisted runtime permissions ONLY to the app under test (`camera`, `microphone`, `geolocation`/`location`, `notifications` under `action`; `photos`/`media`, `photos-add`, `storage` additionally require `file-io`; personal data stores such as `contacts`, `calendar`, `phone`, `sms`, `reminders` are refused; `simctl privacy` omits `camera` and `notifications`). Physical Android devices and real iPhones refuse with `android-device-permissions-refused` / `ios-device-permissions-refused`. Permissions held on `ask-human` require `human-gate-override`.",
      inputSchema: {
        permissions: z
          .array(z.string())
          .optional()
          .describe(
            "List of permission names. Pass empty array (or omit) to clear/reset grants (context-wide on browsers; scoped to the app under test on Android emulator and iOS Simulator).",
          ),
        action: z
          .enum(["grant", "revoke", "reset"])
          .optional()
          .describe(
            'Optional action for native emulator/simulator sessions: `"grant"` (default when `permissions` is non-empty), `"revoke"`, or `"reset"` (default when `permissions` is empty/omitted). Ignored on browser sessions unless `"reset"` (clears grants).',
          ),
        origin: z
          .string()
          .optional()
          .describe(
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
          return await handleNativeGrantPermissions(gateCheck, e, nativeHandle, {
            ...(permissions !== undefined ? { permissions } : {}),
            ...(action !== undefined ? { action } : {}),
          });
        }
        if (e.mode === "attached") {
          return jsonResult({
            ok: false,
            action: { type: "grant_permissions" },
            code: "byob-permissions-unsupported",
            error:
              "`grant_permissions` is not supported on attached sessions: Playwright permission grants and clears apply to every tab in the shared browser context. Use `set_permission_policy` instead.",
            tokensEstimate: 0,
          });
        }
        if (action === "reset" || !permissions || permissions.length === 0) {
          const hadOrigin = origin !== undefined;
          await clearPermissions(requirePlaywright(e.session).context, e.deviceEmulation, origin);
          const note = hadOrigin
            ? "Per-origin permission revocation isn't supported by Playwright; cleared all grants for the session context."
            : "Cleared all permission grants for the session context.";
          return emulationResult(e, { permissions: [], origin: origin ?? null }, { note });
        }
        const refused = askHumanGrantGate(
          gateCheck,
          "grant_permissions",
          permissions,
          (n) => e.permission.modeFor(n),
          WRAPPED_PERMISSIONS,
        );
        if (refused) return refused;
        await applyPermissions(
          requirePlaywright(e.session).context,
          e.deviceEmulation,
          permissions,
          origin,
        );
        return emulationResult(e, { permissions, origin: origin ?? null });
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
      const result = await setTabVisibility(
        requirePlaywrightPage(e.session),
        requirePlaywright(e.session).context,
        state,
        holdMs,
      );
      return jsonResult(result);
    },
  );
}
