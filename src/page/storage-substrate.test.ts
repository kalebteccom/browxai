import { describe, it, expect } from "vitest";
import {
  PlaywrightStorageSubstrate,
  SafariStorageSubstrate,
  type StorageSubstrate,
} from "./storage-substrate.js";
import type { SafariSessionHandle } from "../engine/index.js";
import type { BrowserContext, Page } from "playwright-core";

// The StorageSubstrate port routing/gating. The Playwright impl delegates to the
// existing `cookiesList` / `cookiesSet` / `webStorage*` / `idb*` / `caches*` helpers
// (cookies over a BrowserContext, web-storage + IndexedDB + Cache API over a Page —
// all covered by the per-engine keystones); these cover the Safari adapter's
// WebDriver cookie path, the in-adapter domain derivation, the WebDriver
// `execute/sync` web-storage path that replaced the per-handler
// `if (e.session.safari?.())` branches, and the in-adapter IndexedDB + Cache API
// refusals (both async APIs have no synchronous WebDriver path).

function safariHandle(opts?: { url?: string; scriptResult?: unknown }): {
  handle: SafariSessionHandle;
  added: Array<Record<string, unknown>>;
  scripts: string[];
  deleted: string[];
} {
  const added: Array<Record<string, unknown>> = [];
  const scripts: string[] = [];
  const deleted: string[] = [];
  const handle = {
    sessionId: "S",
    webDriver: {
      getCookies: async (sessionId: string) => {
        expect(sessionId).toBe("S");
        return [{ name: "sid", value: "abc", domain: "example.com" }];
      },
      addCookie: async (sessionId: string, cookie: Record<string, unknown>) => {
        expect(sessionId).toBe("S");
        added.push(cookie);
      },
      deleteCookie: async (_sessionId: string, name: string) => void deleted.push(name),
      deleteAllCookies: async () => void deleted.push("*"),
      currentUrl: async (sessionId: string) => {
        expect(sessionId).toBe("S");
        return opts?.url ?? "https://example.com/";
      },
      executeScript: async (sessionId: string, script: string) => {
        expect(sessionId).toBe("S");
        scripts.push(script);
        return opts?.scriptResult;
      },
    },
  } as unknown as SafariSessionHandle;
  return { handle, added, scripts, deleted };
}

describe("SafariStorageSubstrate", () => {
  it("reads the cookie jar from the WebDriver client (urls filter is inert)", async () => {
    const { handle } = safariHandle();
    const sub = new SafariStorageSubstrate(handle);
    // `urls` is honoured by Playwright but not by WebDriver — the Safari adapter
    // ignores it and returns the current document's jar, as the pre-seam branch did.
    const jar = await sub.cookiesList({ urls: ["https://other.test/"] });
    expect(jar).toEqual([{ name: "sid", value: "abc", domain: "example.com" }]);
  });

  it("gets one cookie by name, honouring `url`", async () => {
    const sub = new SafariStorageSubstrate(safariHandle().handle);
    expect(await sub.cookiesGet({ name: "sid" })).toMatchObject({ value: "abc" });
    expect(await sub.cookiesGet({ name: "sid", url: "https://example.com/a" })).not.toBeNull();
    expect(await sub.cookiesGet({ name: "sid", url: "https://other.test/" })).toBeNull();
    expect(await sub.cookiesGet({ name: "nope" })).toBeNull();
  });

  it("deletes by name and clears the jar over WebDriver", async () => {
    const { handle, deleted } = safariHandle();
    const sub = new SafariStorageSubstrate(handle);
    await sub.cookiesDelete({ name: "sid", url: "https://example.com/a/b" });
    await sub.cookiesDelete({ name: "sid", domain: "other.test" });
    await sub.cookiesClear();
    expect(deleted).toEqual(["sid", "*"]);
  });

  it("refuses a narrowed delete that would take another cookie of the name", async () => {
    const { handle, deleted } = safariHandle();
    handle.webDriver.getCookies = async () => [
      { name: "sid", value: "1", domain: ".example.com", path: "/" },
      { name: "sid", value: "2", domain: ".example.com", path: "/app" },
    ];
    const sub = new SafariStorageSubstrate(handle);
    await expect(sub.cookiesDelete({ name: "sid", path: "/app" })).rejects.toThrow(
      /not supported on the Safari engine/,
    );
    expect(deleted).toEqual([]);
  });

  it("derives the cookie domain from `url` on set (WebDriver scopes to a domain)", async () => {
    const { handle, added } = safariHandle();
    const sub = new SafariStorageSubstrate(handle);
    const r = await sub.cookiesSet({ name: "k", value: "v", url: "https://shop.example.com/cart" });
    expect(r).toEqual({ ok: true, name: "k" });
    expect(added).toHaveLength(1);
    expect(added[0]).toMatchObject({
      name: "k",
      value: "v",
      domain: "shop.example.com",
      path: "/",
    });
  });

  it("prefers an explicit `domain` over the url-derived one and maps expires→expiry", async () => {
    const { handle, added } = safariHandle();
    const sub = new SafariStorageSubstrate(handle);
    await sub.cookiesSet({
      name: "k",
      value: "v",
      url: "https://shop.example.com/",
      domain: "example.com",
      path: "/app",
      expires: 1_700_000_000.7,
      secure: true,
      sameSite: "Lax",
    });
    expect(added[0]).toMatchObject({
      domain: "example.com",
      path: "/app",
      expiry: 1_700_000_000,
      secure: true,
      sameSite: "Lax",
    });
  });

  it("omits the domain when neither `domain` nor a valid `url` is given", async () => {
    const { handle, added } = safariHandle();
    const sub: StorageSubstrate = new SafariStorageSubstrate(handle);
    await sub.cookiesSet({ name: "k", value: "v", url: "::not a url::" });
    expect(added).toHaveLength(1);
    const cookie = added[0]!;
    expect(cookie.domain).toBeUndefined();
    expect(cookie.path).toBe("/");
  });

  it("reads web-storage via execute/sync, wrapping the IIFE in `return (…)`", async () => {
    const { handle, scripts } = safariHandle({
      scriptResult: { value: "v", origin: "https://example.com" },
    });
    const sub = new SafariStorageSubstrate(handle);
    const r = await sub.webStorageGet("localStorage", { key: "k" }, "localstorage_get");
    expect(r).toEqual({ value: "v", origin: "https://example.com" });
    // The page-side body is the same IIFE the Playwright helper evaluates, named on
    // the requested storage object and wrapped in `return (…)` for execute/sync.
    expect(scripts).toHaveLength(1);
    expect(scripts[0]).toContain("window.localStorage");
    expect(scripts[0]).toContain(`getItem("k")`);
    expect(scripts[0]!.startsWith("return (")).toBe(true);
  });

  it("sets web-storage and JSON-encodes the key + value into the script", async () => {
    const { handle, scripts } = safariHandle({ scriptResult: { ok: true, origin: "o" } });
    const sub = new SafariStorageSubstrate(handle);
    const r = await sub.webStorageSet(
      "localStorage",
      { key: "k", value: 'a"b' },
      "localstorage_set",
    );
    expect(r).toEqual({ ok: true, origin: "o" });
    // The value is JSON-encoded so a quote in the value can't break out of the call.
    expect(scripts[0]).toContain(`setItem("k", "a\\"b")`);
  });

  it("deletes and clears web-storage via execute/sync", async () => {
    const { handle, scripts } = safariHandle({ scriptResult: { ok: true, origin: "o" } });
    const sub = new SafariStorageSubstrate(handle);
    await sub.webStorageDelete("localStorage", { key: "k" }, "localstorage_delete");
    await sub.webStorageClear("localStorage", "localstorage_clear");
    expect(scripts[0]).toContain(`removeItem("k")`);
    expect(scripts[1]).toContain("s.clear()");
  });

  it.each([
    {
      name: "a blank web-storage key on get",
      call: (sub: SafariStorageSubstrate) =>
        sub.webStorageGet("localStorage", { key: "" }, "localstorage_get"),
      error: /`key` is required/,
    },
    {
      name: "a blank web-storage key on set",
      call: (sub: SafariStorageSubstrate) =>
        sub.webStorageSet("localStorage", { key: "", value: "v" }, "localstorage_set"),
      error: /`key` is required/,
    },
    {
      name: "a non-string web-storage value",
      call: (sub: SafariStorageSubstrate) =>
        sub.webStorageSet("localStorage", { key: "k", value: 42 as unknown as string }, "x"),
      error: /`value` \(string\) is required/,
    },
  ])("rejects $name WITHOUT touching the page (matches the helper)", async ({ call, error }) => {
    const { handle, scripts } = safariHandle();
    await expect(call(new SafariStorageSubstrate(handle))).rejects.toThrow(error);
    expect(scripts).toEqual([]);
  });

  interface GuardRow {
    name: string;
    opts: { url?: string; scriptResult?: unknown };
    prepare: (handle: SafariSessionHandle) => void;
    call: (sub: SafariStorageSubstrate) => Promise<unknown>;
    error: RegExp;
  }

  it.each<GuardRow>([
    {
      name: "refuses web-storage on about:blank with the same navigation hint as the helper",
      opts: { url: "about:blank" },
      prepare: (_handle: SafariSessionHandle) => undefined,
      call: (sub: SafariStorageSubstrate) =>
        sub.webStorageList("localStorage", "localstorage_list"),
      error: /origin-scoped[\s\S]*Navigate the session to the target origin/,
    },
    {
      name: "treats an unreachable currentUrl as the (unknown) navigation refusal",
      opts: {},
      // currentUrl throws: the guard catches it and reframes it as the nav refusal.
      prepare: (handle: SafariSessionHandle) => {
        (handle.webDriver as unknown as { currentUrl: () => Promise<string> }).currentUrl = () => {
          throw new Error("session gone");
        };
      },
      call: (sub: SafariStorageSubstrate) =>
        sub.webStorageClear("localStorage", "localstorage_clear"),
      error: /origin-scoped and the page is at "\(unknown\)"/,
    },
  ])("$name", async ({ opts, prepare, call, error }) => {
    const { handle, scripts } = safariHandle(opts);
    prepare(handle);
    await expect(call(new SafariStorageSubstrate(handle))).rejects.toThrow(error);
    // The guard short-circuits before any execute/sync, so no page-side write is attempted.
    expect(scripts).toEqual([]);
  });

  // IndexedDB and the Cache API are promise-based, so each needs an async page-script
  // path that safaridriver's synchronous execute/sync cannot provide. Every method
  // refuses in the adapter instead of running a script whose result is a pending
  // promise. The refusal names the tool and points at a Playwright engine, and no
  // cookie or execute/sync call is attempted.
  type Refusal = Array<[() => Promise<unknown>, RegExp]>;
  it.each([
    {
      name: "idb",
      calls: (sub: SafariStorageSubstrate): Refusal => [
        [
          () => sub.idbListDatabases("idb_list_databases"),
          /`idb_list_databases`: IndexedDB is not available on the Safari engine[\s\S]*chromium, firefox, or webkit/,
        ],
        [
          () => sub.idbListStores({ dbName: "d" }, "idb_list_stores"),
          /`idb_list_stores`: IndexedDB is not available on the Safari engine/,
        ],
        [
          () => sub.idbGet({ dbName: "d", storeName: "s", key: "k" }, "idb_get"),
          /IndexedDB is not available on the Safari engine/,
        ],
        [
          () => sub.idbPut({ dbName: "d", storeName: "s", key: "k", value: 1 }, "idb_put"),
          /IndexedDB is not available on the Safari engine/,
        ],
        [
          () => sub.idbDelete({ dbName: "d", storeName: "s", key: "k" }, "idb_delete"),
          /IndexedDB is not available on the Safari engine/,
        ],
        [
          () => sub.idbClear({ dbName: "d", storeName: "s" }, "idb_clear"),
          /IndexedDB is not available on the Safari engine/,
        ],
      ],
    },
    {
      name: "caches",
      calls: (sub: SafariStorageSubstrate): Refusal => [
        [
          () => sub.cachesListStorages("caches_list_storages"),
          /`caches_list_storages`: the Cache API is not available on the Safari engine[\s\S]*chromium, firefox, or webkit/,
        ],
        [
          () => sub.cachesList({ cacheName: "c" }, "caches_list"),
          /`caches_list`: the Cache API is not available on the Safari engine/,
        ],
        [
          () => sub.cachesGet({ cacheName: "c", url: "u" }, "caches_get"),
          /the Cache API is not available on the Safari engine/,
        ],
        [
          () => sub.cachesPut({ cacheName: "c", url: "u", response: { body: "b" } }, "caches_put"),
          /the Cache API is not available on the Safari engine/,
        ],
        [
          () => sub.cachesDelete({ cacheName: "c", url: "u" }, "caches_delete"),
          /the Cache API is not available on the Safari engine/,
        ],
        [
          () => sub.cachesClear({ cacheName: "c" }, "caches_clear"),
          /the Cache API is not available on the Safari engine/,
        ],
        [
          () => sub.cachesDeleteStorage({ cacheName: "c" }, "caches_delete_storage"),
          /the Cache API is not available on the Safari engine/,
        ],
      ],
    },
  ])("refuses every $name method cleanly WITHOUT touching the page", async ({ calls }) => {
    const { handle, scripts, added } = safariHandle();
    const sub = new SafariStorageSubstrate(handle);
    for (const [call, error] of calls(sub)) {
      await expect(call()).rejects.toThrow(error);
    }
    expect(scripts).toEqual([]);
    expect(added).toEqual([]);
  });
});

describe("PlaywrightStorageSubstrate", () => {
  function ctxStub(opts?: { url?: string; evalResult?: unknown }): {
    context: () => BrowserContext;
    page: () => Page;
    added: Array<Record<string, unknown>>;
    listedUrls: Array<string[] | undefined>;
    evaluated: string[];
  } {
    const added: Array<Record<string, unknown>> = [];
    const listedUrls: Array<string[] | undefined> = [];
    const evaluated: string[] = [];
    const context = (() => ({
      cookies: async (urls?: string[]) => {
        listedUrls.push(urls);
        return [{ name: "sid", value: "abc", domain: "example.com", path: "/" }];
      },
      addCookies: async (cookies: Array<Record<string, unknown>>) => {
        added.push(...cookies);
      },
    })) as unknown as () => BrowserContext;
    const page = (() => ({
      url: () => opts?.url ?? "https://example.com/",
      evaluate: async (expr: string) => {
        evaluated.push(expr);
        return opts?.evalResult;
      },
    })) as unknown as () => Page;
    return { context, page, added, listedUrls, evaluated };
  }

  it("passes the `urls` filter through to the BrowserContext (native cross-domain filter)", async () => {
    const { context, page, listedUrls } = ctxStub();
    const sub = new PlaywrightStorageSubstrate(context, page, "chromium");
    const jar = await sub.cookiesList({ urls: ["https://example.com/"] });
    expect(jar).toHaveLength(1);
    expect(listedUrls).toEqual([["https://example.com/"]]);
  });

  it("delegates get, delete and clear to the BrowserContext", async () => {
    const cleared: unknown[] = [];
    const context = (() => ({
      cookies: async () => [{ name: "sid", value: "abc", domain: "example.com", path: "/" }],
      clearCookies: async (filter?: unknown) => void cleared.push(filter),
    })) as unknown as () => BrowserContext;
    const sub = new PlaywrightStorageSubstrate(context, ctxStub().page, "chromium");
    expect(await sub.cookiesGet({ name: "sid" })).toMatchObject({ value: "abc" });
    await sub.cookiesDelete({ name: "sid" });
    await sub.cookiesClear();
    expect(cleared).toEqual([{ name: "sid" }, undefined]);
  });

  it("delegates set to addCookies and echoes back the cookie name", async () => {
    const { context, page, added } = ctxStub();
    const sub = new PlaywrightStorageSubstrate(context, page, "chromium");
    const r = await sub.cookiesSet({ name: "k", value: "v", url: "https://example.com/" });
    expect(r).toEqual({ ok: true, name: "k" });
    expect(added).toEqual([{ name: "k", value: "v", url: "https://example.com/" }]);
  });

  // The Playwright path runs the bare IIFE (no `return` wrapper, since page.evaluate
  // takes an expression): the byte-identical pre-seam helper behaviour.
  it.each([
    {
      name: "web-storage reads to the helper, evaluating the IIFE",
      evalResult: { value: "v", origin: "https://example.com" },
      read: (sub: PlaywrightStorageSubstrate) =>
        sub.webStorageGet("localStorage", { key: "k" }, "localstorage_get"),
      contains: "window.localStorage",
      prefix: "(() =>",
    },
    {
      name: "idb reads to the helper, evaluating the async IIFE",
      evalResult: { databases: [{ name: "d", version: 1 }], origin: "o", supported: true },
      read: (sub: PlaywrightStorageSubstrate) => sub.idbListDatabases("idb_list_databases"),
      contains: "indexedDB",
      prefix: "(async () =>",
    },
  ])("delegates $name on the Page", async ({ evalResult, read, contains, prefix }) => {
    const { context, page, evaluated } = ctxStub({ evalResult });
    const sub = new PlaywrightStorageSubstrate(context, page, "chromium");
    expect(await read(sub)).toEqual(evalResult);
    expect(evaluated).toHaveLength(1);
    expect(evaluated[0]).toContain(contains);
    expect(evaluated[0]!.startsWith(prefix)).toBe(true);
  });
});
