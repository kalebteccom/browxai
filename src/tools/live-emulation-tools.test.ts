import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { registerLiveEmulationTools } from "./live-emulation-tools.js";
import type { ToolHost, ToolResponse } from "./host.js";
import type { SessionEntry } from "../session/registry.js";
import { SessionPopups } from "../session/session-popups.js";

type CapturedDef = {
  description: string;
  inputSchema?: z.ZodRawShape;
  byobPrecheck?: (args: Record<string, unknown>, e: SessionEntry) => ToolResponse | null;
};
type CapturedHandler = (args: Record<string, unknown>) => Promise<ToolResponse>;

function setup(
  entryOverride: Record<string, unknown> = {},
  extraHost: Record<string, unknown> = {},
) {
  const defs: Record<string, CapturedDef> = {};
  const handlers: Record<string, CapturedHandler> = {};
  const entry = {
    id: "s1",
    mode: "incognito",
    deviceEmulation: { permissions: new Map<string, string[]>() },
    permission: { modeFor: () => "allow" },
    session: { engine: "chromium" },
    ...entryOverride,
  } as unknown as SessionEntry;

  const setGeolocation = vi.fn(async () => ({ kind: "applied" as const }));
  const host = {
    z,
    register: (name: string, def: CapturedDef, handler: CapturedHandler) => {
      defs[name] = def;
      handlers[name] = handler;
    },
    gateCheck: () => null,
    engineGate: () => null,
    subInterfaceGate: () => null,
    entryFor: async () => entry,
    emulationFor: () => ({
      setGeolocation,
      setColorScheme: async () => ({ kind: "applied" as const }),
      setReducedMotion: async () => ({ kind: "applied" as const }),
    }),
    ...extraHost,
  } as unknown as ToolHost;

  registerLiveEmulationTools(host);
  return { defs, handlers, entry, setGeolocation };
}

function bodyOf(res: ToolResponse): Record<string, unknown> {
  return JSON.parse((res.content[0] as { type: "text"; text: string }).text) as Record<
    string,
    unknown
  >;
}

describe("live-emulation-tools", () => {
  it("grant_permissions byobPrecheck refuses attached non-native sessions before prompting", () => {
    const { defs, entry } = setup({ mode: "attached" });
    const refused = defs.grant_permissions?.byobPrecheck?.({ permissions: ["geolocation"] }, entry);
    expect(refused).not.toBeNull();
    expect(bodyOf(refused!)).toMatchObject({
      ok: false,
      action: { type: "grant_permissions" },
      code: "byob-permissions-unsupported",
    });

    const nativeEntry = {
      ...entry,
      session: { engine: "android-app", native: () => ({}) },
    } as unknown as SessionEntry;
    expect(
      defs.grant_permissions?.byobPrecheck?.({ permissions: ["camera"] }, nativeEntry),
    ).toBeNull();
    expect(
      defs.grant_permissions?.byobPrecheck?.({ permissions: ["geolocation"] }, {
        ...entry,
        mode: "incognito",
      } as unknown as SessionEntry),
    ).toBeNull();
  });

  it("grant_permissions refuses action 'revoke' on browser sessions instead of granting", async () => {
    const grantPermissions = vi.fn(async () => undefined);
    const { handlers } = setup({
      session: {
        engine: "chromium",
        playwright: () => ({ context: { grantPermissions, clearPermissions: vi.fn() } }),
      },
    });
    const body = bodyOf(
      await handlers.grant_permissions!({ permissions: ["geolocation"], action: "revoke" }),
    );
    expect(body).toMatchObject({
      ok: false,
      action: { type: "grant_permissions" },
      tokensEstimate: 0,
    });
    expect(String(body.error)).toContain("revoke");
    expect(grantPermissions).not.toHaveBeenCalled();
  });

  it("grant_permissions validates origin and caps permissions length", () => {
    const { defs } = setup();
    const schema = z.object(defs.grant_permissions!.inputSchema);
    expect(schema.safeParse({ origin: "https://example.com" }).success).toBe(true);
    expect(schema.safeParse({ origin: "http://127.0.0.1:8080" }).success).toBe(true);
    expect(schema.safeParse({ origin: "https://example.com/path" }).success).toBe(false);
    expect(schema.safeParse({ origin: "javascript:alert(1)" }).success).toBe(false);
    expect(schema.safeParse({ origin: "https://example.com\r\nX: 1" }).success).toBe(false);
    expect(schema.safeParse({ origin: "https://user:pass@example.com" }).success).toBe(false);
    expect(schema.safeParse({ permissions: Array(65).fill("geolocation") }).success).toBe(false);
    expect(schema.safeParse({ permissions: [""] }).success).toBe(false);
  });

  it("rejects empty, oversized, and control-char values for locale, timezoneId, and userAgent", () => {
    const { defs } = setup();
    const locale = z.object(defs.set_locale!.inputSchema);
    expect(locale.safeParse({ locale: "en-US" }).success).toBe(true);
    expect(locale.safeParse({ locale: null }).success).toBe(true);
    expect(locale.safeParse({ locale: "" }).success).toBe(false);
    expect(locale.safeParse({ locale: "en-US\r\nInjected: 1" }).success).toBe(false);
    expect(locale.safeParse({ locale: "a".repeat(65) }).success).toBe(false);

    const tz = z.object(defs.set_timezone!.inputSchema);
    expect(tz.safeParse({ timezoneId: "America/New_York" }).success).toBe(true);
    expect(tz.safeParse({ timezoneId: "Etc/GMT+5" }).success).toBe(true);
    expect(tz.safeParse({ timezoneId: null }).success).toBe(true);
    expect(tz.safeParse({ timezoneId: "" }).success).toBe(false);
    expect(tz.safeParse({ timezoneId: "UTC\nX" }).success).toBe(false);
    expect(tz.safeParse({ timezoneId: "A".repeat(129) }).success).toBe(false);

    const ua = z.object(defs.set_user_agent!.inputSchema);
    expect(ua.safeParse({ userAgent: "CustomAgent/1.0" }).success).toBe(true);
    expect(ua.safeParse({ userAgent: null }).success).toBe(true);
    expect(ua.safeParse({ userAgent: "" }).success).toBe(false);
    expect(ua.safeParse({ userAgent: "Agent\r\nX-Evil: 1" }).success).toBe(false);
    expect(ua.safeParse({ userAgent: "Agent\x00" }).success).toBe(false);
    expect(ua.safeParse({ userAgent: "A".repeat(1025) }).success).toBe(false);
  });

  it("set_geolocation enforces finite bounds and rejects longitude/accuracy without latitude", async () => {
    const { defs, handlers, setGeolocation } = setup();
    const schema = z.object(defs.set_geolocation!.inputSchema);
    expect(schema.safeParse({ latitude: 91, longitude: 0 }).success).toBe(false);
    expect(schema.safeParse({ latitude: 0, longitude: -181 }).success).toBe(false);
    expect(schema.safeParse({ latitude: 0, longitude: 0, accuracy: 1_000_001 }).success).toBe(
      false,
    );
    expect(schema.safeParse({ latitude: Number.NaN, longitude: 0 }).success).toBe(false);
    expect(schema.safeParse({ latitude: 0, longitude: Number.POSITIVE_INFINITY }).success).toBe(
      false,
    );

    const lonOnly = bodyOf(await handlers.set_geolocation!({ longitude: 10 }));
    expect(lonOnly).toMatchObject({
      ok: false,
      action: { type: "set_geolocation" },
      error: "latitude is required when longitude or accuracy is set",
      tokensEstimate: 0,
    });
    const nullLatWithLon = bodyOf(
      await handlers.set_geolocation!({ latitude: null, longitude: 10 }),
    );
    expect(nullLatWithLon.ok).toBe(false);
    const accOnly = bodyOf(await handlers.set_geolocation!({ accuracy: 25 }));
    expect(accOnly.ok).toBe(false);
    const nullLatWithAcc = bodyOf(
      await handlers.set_geolocation!({ latitude: null, accuracy: 25 }),
    );
    expect(nullLatWithAcc.ok).toBe(false);
    expect(setGeolocation).not.toHaveBeenCalled();

    const clear = bodyOf(await handlers.set_geolocation!({ latitude: null }));
    expect(clear.ok).toBe(true);
    expect(setGeolocation).toHaveBeenCalledWith(null);
  });

  it("tab_visibility checks subInterfaceGate('page') and wraps thrown errors", async () => {
    const gateRefusal: ToolResponse = {
      content: [{ type: "text", text: JSON.stringify({ ok: false, error: "no page sub" }) }],
    };
    const subInterfaceGate = vi.fn(() => gateRefusal);
    const gated = setup({}, { subInterfaceGate });
    const res = await gated.handlers.tab_visibility!({ state: "background" });
    expect(res).toBe(gateRefusal);
    expect(subInterfaceGate).toHaveBeenCalledWith("tab_visibility", "page", gated.entry);

    const throwing = setup({ session: { engine: "stub" } });
    const errBody = bodyOf(await throwing.handlers.tab_visibility!({ state: "background" }));
    expect(errBody).toMatchObject({
      ok: false,
      action: { type: "tab_visibility" },
      tokensEstimate: 0,
    });
  });

  describe("with a page", () => {
    function withPage(url: string, mode = "incognito") {
      const grantPermissions = vi.fn(async () => undefined);
      const contextScript = vi.fn(async () => undefined);
      const pageScript = vi.fn(async () => undefined);
      const context = {
        grantPermissions,
        clearPermissions: vi.fn(async () => undefined),
        addInitScript: contextScript,
      };
      const page = {
        url: () => url,
        context: () => context,
        addInitScript: pageScript,
        evaluate: vi.fn(async () => undefined),
      };
      const cdp = { send: vi.fn(async () => undefined) };
      const { handlers, entry } = setup({
        mode,
        permission: { modeFor: () => "raise" },
        session: { engine: "chromium", playwright: () => ({ context, page }), cdp: () => cdp },
      });
      return { handlers, entry, grantPermissions, contextScript, pageScript };
    }

    it("grant_permissions without origin covers the current page's origin", async () => {
      const t = withPage("https://app.example/path?q=1");
      const body = bodyOf(await t.handlers.grant_permissions!({ permissions: ["geolocation"] }));
      expect(body).toMatchObject({
        ok: true,
        applied: { permissions: ["geolocation"], origin: "https://app.example" },
        state: { permissions: { "https://app.example": ["geolocation"] } },
      });
      expect(t.grantPermissions).toHaveBeenCalledWith(["geolocation"], {
        origin: "https://app.example",
      });
    });

    it.each(["about:blank", "data:text/html,x", "file:///tmp/x.html"])(
      "grant_permissions without origin refuses on %s",
      async (url) => {
        const t = withPage(url);
        const body = bodyOf(await t.handlers.grant_permissions!({ permissions: ["geolocation"] }));
        expect(body.ok).toBe(false);
        expect(String(body.error)).toMatch(/pass `origin`/);
        expect(t.grantPermissions).not.toHaveBeenCalled();
      },
    );

    it("set_locale goes on the context, or on the session's own page when attached", async () => {
      const own = withPage("https://app.example/");
      await own.handlers.set_locale!({ locale: "fr-FR" });
      expect(own.contextScript).toHaveBeenCalledTimes(1);
      expect(own.pageScript).not.toHaveBeenCalled();

      const attached = withPage("https://app.example/", "attached");
      await attached.handlers.set_locale!({ locale: "fr-FR" });
      expect(attached.pageScript).toHaveBeenCalledTimes(1);
      expect(attached.contextScript).not.toHaveBeenCalled();
    });

    it("set_locale reaches the popups an attached session opened earlier", async () => {
      const t = withPage("https://app.example/", "attached");
      const popup = Object.assign(new EventEmitter(), {
        isClosed: () => false,
        addInitScript: vi.fn(async () => undefined),
        evaluate: vi.fn(async () => undefined),
      });
      const cdp = { send: vi.fn(async () => undefined) };
      t.entry.popups = new SessionPopups();
      t.entry.popups.track(popup as never, Promise.resolve(cdp as never));

      await t.handlers.set_locale!({ locale: "fr-FR" });
      await t.handlers.set_locale!({ locale: null });
      expect(cdp.send.mock.calls).toEqual([
        ["Emulation.setLocaleOverride", { locale: "fr-FR" }],
        ["Emulation.setLocaleOverride", { locale: "" }],
      ]);
      expect(popup.evaluate).toHaveBeenCalledTimes(2);
    });
  });
});
