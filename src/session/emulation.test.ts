// Unit tests for per-primitive emulation appliers + reapply-all.
//
// Each of the 7 primitives has a runtime-vs-context-time choice; this file
// asserts both happy paths and the reset semantics, and that `reapplyAll`
// re-issues every set knob (the "new tab in the same context" path).

import { describe, it, expect, vi } from "vitest";
import type { BrowserContext, CDPSession, Page } from "playwright-core";
import {
  newEmulationState,
  reapplyAll,
  clearLocaleCdp,
  applyLocaleNavigator,
  applyLocaleToPopup,
  applyGeolocation,
  applyPermissions,
  clearPermissions,
  type EmulationState,
} from "./emulation.js";

// --- fakes ----------------------------------------------------------------

interface FakeCdp {
  send: ReturnType<typeof vi.fn>;
}
interface FakeContext {
  setGeolocation: ReturnType<typeof vi.fn>;
  grantPermissions: ReturnType<typeof vi.fn>;
  clearPermissions: ReturnType<typeof vi.fn>;
  newCDPSession: ReturnType<typeof vi.fn>;
  addInitScript: ReturnType<typeof vi.fn>;
}
interface FakePage {
  addInitScript: ReturnType<typeof vi.fn>;
  emulateMedia: ReturnType<typeof vi.fn>;
  evaluate: ReturnType<typeof vi.fn>;
}

function fakeCdp(): FakeCdp {
  return { send: vi.fn(async () => undefined) };
}
function fakeContext(): FakeContext {
  return {
    setGeolocation: vi.fn(async () => undefined),
    grantPermissions: vi.fn(async () => undefined),
    clearPermissions: vi.fn(async () => undefined),
    newCDPSession: vi.fn(async () => fakeCdp()),
    addInitScript: vi.fn(async () => ({ dispose: vi.fn(async () => undefined) })),
  };
}
function fakePage(): FakePage {
  return {
    addInitScript: vi.fn(async () => ({ dispose: vi.fn(async () => undefined) })),
    emulateMedia: vi.fn(async () => undefined),
    evaluate: vi.fn(async () => undefined),
  };
}

const asCdp = (c: FakeCdp) => c as unknown as CDPSession;
const asContext = (c: FakeContext) => c as unknown as BrowserContext;
const asPage = (p: FakePage) => p as unknown as Page;

// --- per-primitive --------------------------------------------------------

describe("locale (CDP-only mid-session)", () => {
  it("clear sends Emulation.setLocaleOverride with empty string", async () => {
    const cdp = fakeCdp();
    await clearLocaleCdp(asCdp(cdp));
    expect(cdp.send).toHaveBeenCalledWith("Emulation.setLocaleOverride", { locale: "" });
  });

  it.each([
    { name: "sets", locale: "fr-FR", sent: "fr-FR" },
    { name: "clears", locale: undefined, sent: "" },
  ])("applyLocaleToPopup $name both halves through the popup", async ({ locale, sent }) => {
    const cdp = fakeCdp();
    const popup = fakePage();
    await applyLocaleToPopup(asPage(popup), Promise.resolve(asCdp(cdp)), locale);
    expect(cdp.send).toHaveBeenCalledWith("Emulation.setLocaleOverride", { locale: sent });
    expect(popup.addInitScript).toHaveBeenCalledTimes(1);
    expect(popup.evaluate).toHaveBeenCalledTimes(1);
  });

  it("applyLocaleToPopup patches the navigator when the override is refused", async () => {
    const popup = fakePage();
    const refused = Promise.reject(new Error("Another locale override is already in effect"));
    await applyLocaleToPopup(asPage(popup), refused, "fr-FR");
    expect(popup.evaluate).toHaveBeenCalledTimes(1);
  });

  it("applyLocaleToPopup patches the navigator while the CDP session does not answer", async () => {
    const popup = fakePage();
    void applyLocaleToPopup(asPage(popup), new Promise(() => undefined), "fr-FR");
    await vi.waitFor(() => expect(popup.evaluate).toHaveBeenCalledTimes(1));
  });

  it("applyLocaleNavigator deduplicates identical init scripts and disposes prior on change", async () => {
    const disposers: Array<ReturnType<typeof vi.fn>> = [];
    const ctx = fakeContext();
    ctx.addInitScript.mockImplementation(async () => {
      const dispose = vi.fn(async () => undefined);
      disposers.push(dispose);
      return { dispose };
    });
    const page = fakePage();

    await applyLocaleNavigator(asContext(ctx), asPage(page), "fr-FR");
    await applyLocaleNavigator(asContext(ctx), asPage(page), "fr-FR");
    expect(ctx.addInitScript).toHaveBeenCalledTimes(1);
    expect(page.evaluate).toHaveBeenCalledTimes(2);

    await applyLocaleNavigator(asContext(ctx), asPage(page), "de-DE");
    expect(ctx.addInitScript).toHaveBeenCalledTimes(2);
    expect(disposers[0]).toHaveBeenCalledTimes(1);

    await applyLocaleNavigator(asContext(ctx), asPage(page), "fr-FR");
    expect(ctx.addInitScript).toHaveBeenCalledTimes(3);
    expect(disposers[1]).toHaveBeenCalledTimes(1);
  });
});

describe("geolocation (Playwright context mutator)", () => {
  it("apply preserves explicit accuracy", async () => {
    const ctx = fakeContext();
    await applyGeolocation(asContext(ctx), { latitude: 1, longitude: 2, accuracy: 50 });
    expect(ctx.setGeolocation).toHaveBeenCalledWith({ latitude: 1, longitude: 2, accuracy: 50 });
  });
});

/** A context that keeps grants as Playwright does: a grant adds to its origin's
 *  list, a name it does not know stays in that list, and only a clear empties it. */
function grantingContext() {
  const kept = new Map<string, Set<string>>();
  const grantPermissions = vi.fn(async (names: string[], opts?: { origin?: string }) => {
    const key = opts?.origin ?? "*";
    const list = kept.get(key) ?? new Set<string>();
    kept.set(key, list);
    for (const n of names) list.add(n);
    if (list.has("bogus")) throw new Error("Unknown permission: bogus");
  });
  const clearPermissions = vi.fn(async () => kept.clear());
  return {
    context: { grantPermissions, clearPermissions } as unknown as BrowserContext,
    clearPermissions,
    grants: () => Object.fromEntries([...kept].map(([k, v]) => [k, [...v].sort()])),
  };
}

describe("permissions", () => {
  const A = "https://a.example";
  const B = "https://b.example";

  it("grants to the given origin and records it there", async () => {
    const c = grantingContext();
    const state = newEmulationState();
    await applyPermissions(c.context, state, ["geolocation", "clipboard-read"], A);
    expect(c.grants()).toEqual({ [A]: ["clipboard-read", "geolocation"] });
    expect(state.permissions.get(A)).toEqual(["geolocation", "clipboard-read"]);
  });

  it("replaces an origin's grant and keeps the other origins' and the policy's", async () => {
    const c = grantingContext();
    const state = newEmulationState();
    const policy = { everywhere: ["midi"], perOrigin: ["midi"] };
    await applyPermissions(c.context, state, ["geolocation"], A, policy);
    await applyPermissions(c.context, state, ["camera"], B, policy);
    await applyPermissions(c.context, state, ["clipboard-read"], A, policy);
    expect(c.grants()).toEqual({
      "*": ["midi"],
      [A]: ["clipboard-read", "midi"],
      [B]: ["camera", "midi"],
    });
    expect(Object.fromEntries(state.permissions)).toEqual({
      [A]: ["clipboard-read"],
      [B]: ["camera"],
    });
  });

  it("adds to an origin's grant without clearing anything", async () => {
    const c = grantingContext();
    const state = newEmulationState();
    await applyPermissions(c.context, state, ["geolocation"], A);
    await applyPermissions(c.context, state, ["geolocation", "camera"], A);
    expect(c.clearPermissions).not.toHaveBeenCalled();
    expect(c.grants()).toEqual({ [A]: ["camera", "geolocation"] });
  });

  it("undoes a refused grant, so the next one for that origin works", async () => {
    const c = grantingContext();
    const state = newEmulationState();
    await applyPermissions(c.context, state, ["geolocation"], A);
    await expect(applyPermissions(c.context, state, ["bogus"], A)).rejects.toThrow("bogus");
    expect(state.permissions.get(A)).toEqual(["geolocation"]);
    expect(c.grants()).toEqual({ [A]: ["geolocation"] });
    await applyPermissions(c.context, state, ["geolocation", "camera"], A);
    expect(c.grants()).toEqual({ [A]: ["camera", "geolocation"] });
  });

  it("clearPermissions wipes the state bag AND calls Playwright clearPermissions (context-wide)", async () => {
    const ctx = fakeContext();
    const state = newEmulationState();
    state.permissions.set("https://a.com", ["geolocation"]);
    state.permissions.set("https://b.com", ["notifications"]);
    await clearPermissions(asContext(ctx), state);
    expect(ctx.clearPermissions).toHaveBeenCalled();
    expect(state.permissions.size).toBe(0);
  });

  it("does not mutate state.permissions when Playwright rejects grantPermissions or clearPermissions", async () => {
    const ctx = fakeContext();
    const state = newEmulationState();
    state.permissions.set("https://a.com", ["geolocation"]);
    ctx.grantPermissions.mockRejectedValueOnce(new Error("grant failed"));
    await expect(
      applyPermissions(asContext(ctx), state, ["notifications"], "https://b.com"),
    ).rejects.toThrow("grant failed");
    expect(state.permissions.has("https://b.com")).toBe(false);
    expect(state.permissions.get("https://a.com")).toEqual(["geolocation"]);

    ctx.clearPermissions.mockRejectedValueOnce(new Error("clear failed"));
    await expect(clearPermissions(asContext(ctx), state)).rejects.toThrow("clear failed");
    expect(state.permissions.get("https://a.com")).toEqual(["geolocation"]);
  });
});

// --- reapplyAll: the persistence-across-new-pages / reconnect path ---------

describe("reapplyAll — persistence across new pages / reconnect", () => {
  it("re-issues every set knob in one pass", async () => {
    const ctx = fakeContext();
    const page = fakePage();
    const cdp = fakeCdp();
    const state: EmulationState = {
      locale: "de-DE",
      timezoneId: "Europe/Berlin",
      geolocation: { latitude: 52.5, longitude: 13.4 },
      colorScheme: "dark",
      reducedMotion: "reduce",
      userAgent: "Bot/2.0",
      permissions: new Map([
        ["https://maps.example", ["geolocation"]],
        ["https://example.com", ["clipboard-read"]],
      ]),
    };
    await reapplyAll(asContext(ctx), asPage(page), asCdp(cdp), state);
    expect(cdp.send).toHaveBeenCalledWith("Emulation.setLocaleOverride", { locale: "de-DE" });
    expect(cdp.send).toHaveBeenCalledWith("Emulation.setTimezoneOverride", {
      timezoneId: "Europe/Berlin",
    });
    expect(cdp.send).toHaveBeenCalledWith("Network.setUserAgentOverride", { userAgent: "Bot/2.0" });
    expect(ctx.setGeolocation).toHaveBeenCalledWith({
      latitude: 52.5,
      longitude: 13.4,
      accuracy: 0,
    });
    expect(page.emulateMedia).toHaveBeenCalledWith({ colorScheme: "dark" });
    expect(page.emulateMedia).toHaveBeenCalledWith({ reducedMotion: "reduce" });
    expect(ctx.grantPermissions).toHaveBeenCalledWith(["geolocation"], {
      origin: "https://maps.example",
    });
    // The context-wide init script covers the page already.
    expect(page.addInitScript).not.toHaveBeenCalled();
    expect(ctx.grantPermissions).toHaveBeenCalledWith(["clipboard-read"], {
      origin: "https://example.com",
    });
  });

  it("patches navigator.language on the page itself when attached, and grants nothing", async () => {
    const ctx = fakeContext();
    const page = fakePage();
    const state: EmulationState = {
      locale: "fr-FR",
      permissions: new Map([["https://example.com", ["clipboard-read"]]]),
    };
    await reapplyAll(asContext(ctx), asPage(page), asCdp(fakeCdp()), state, { attached: true });
    expect(page.addInitScript).toHaveBeenCalledTimes(1);
    expect(ctx.addInitScript).not.toHaveBeenCalled();
    expect(ctx.grantPermissions).not.toHaveBeenCalled();
  });

  it("skips unset knobs (no CDP / Playwright calls for them)", async () => {
    const ctx = fakeContext();
    const page = fakePage();
    const cdp = fakeCdp();
    const state: EmulationState = {
      locale: "ja-JP",
      permissions: new Map(),
    };
    await reapplyAll(asContext(ctx), asPage(page), asCdp(cdp), state);
    expect(cdp.send).toHaveBeenCalledTimes(1);
    expect(cdp.send).toHaveBeenCalledWith("Emulation.setLocaleOverride", { locale: "ja-JP" });
    expect(ctx.setGeolocation).not.toHaveBeenCalled();
    expect(ctx.grantPermissions).not.toHaveBeenCalled();
    expect(page.emulateMedia).not.toHaveBeenCalled();
  });

  it("a single failing applier doesn't abort the others", async () => {
    const ctx = fakeContext();
    const page = fakePage();
    const cdp = fakeCdp();
    cdp.send.mockImplementationOnce(async () => {
      throw new Error("CDP locale failed");
    });
    const state: EmulationState = {
      locale: "fr-FR",
      colorScheme: "dark",
      permissions: new Map(),
    };
    await reapplyAll(asContext(ctx), asPage(page), asCdp(cdp), state);
    expect(page.emulateMedia).toHaveBeenCalledWith({ colorScheme: "dark" });
  });
});
