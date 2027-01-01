// `cookies_delete` from the tool down to the browser context: which cookies a `url`
// reaches on an attached session, where the page's origin bounds the call.

import type { BrowserContext } from "playwright-core";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { cookiesDelete } from "../session/storage.js";
import type { ToolHost, ToolResponse } from "./host.js";
import { registerStorageStateCookiesTools } from "./storage-state-cookies-tools.js";

interface Cookie {
  name: string;
  domain: string;
  path: string;
}
type Handler = (args: Record<string, unknown>) => Promise<ToolResponse>;

const HOST_ONLY = { name: "sid", domain: "app.example.test", path: "/" };
const DOMAIN_WIDE = { name: "sid", domain: ".example.test", path: "/" };
const SIBLING = { name: "sid", domain: "other.example.test", path: "/" };
const OTHER_NAME = { name: "theme", domain: ".example.test", path: "/" };

function setup(mode: "attached" | "incognito") {
  let jar: Cookie[] = [HOST_ONLY, DOMAIN_WIDE, SIBLING, OTHER_NAME];
  const context = {
    cookies: async () => jar,
    clearCookies: async (f: Partial<Cookie>) => {
      jar = jar.filter(
        (c) =>
          (f.name !== undefined && c.name !== f.name) ||
          (f.domain !== undefined && c.domain !== f.domain) ||
          (f.path !== undefined && c.path !== f.path),
      );
    },
  } as unknown as BrowserContext;
  const handlers: Record<string, Handler> = {};
  const host = {
    z,
    register: (name: string, _def: unknown, handler: Handler) => {
      handlers[name] = handler;
    },
    gateCheck: () => null,
    subInterfaceGate: () => null,
    entryFor: async () => ({
      id: "s",
      mode,
      session: {
        playwright: () => ({ page: { url: () => "https://app.example.test/inbox" } }),
      },
    }),
    okText: (body: unknown) => ({ content: [{ type: "text", text: JSON.stringify(body) }] }),
    errText: (tool: string, err: unknown) => {
      throw new Error(`${tool}: ${String(err)}`);
    },
    storageFor: () => ({
      cookiesDelete: (req: Parameters<typeof cookiesDelete>[1]) => cookiesDelete(context, req),
    }),
    workspace: { root: "/nonexistent" },
    cfgActionTimeout: () => 1_000,
  } as unknown as ToolHost;
  registerStorageStateCookiesTools(host);
  const call = async (args: Record<string, unknown>) =>
    JSON.parse(
      ((await handlers.cookies_delete!(args)).content[0] as { text: string }).text,
    ) as Record<string, unknown>;
  return { call, left: () => jar };
}

describe("cookies_delete", () => {
  it.each(["attached", "incognito"] as const)(
    "with url, deletes host-only and domain-wide cookies of the name (%s)",
    async (mode) => {
      const { call, left } = setup(mode);
      expect(await call({ name: "sid", url: "https://app.example.test/inbox" })).toEqual({
        ok: true,
        name: "sid",
      });
      expect(left()).toEqual([SIBLING, OTHER_NAME]);
    },
  );

  it("narrows by an explicit domain on an attached session", async () => {
    const { call, left } = setup("attached");
    await call({
      name: "sid",
      url: "https://app.example.test/",
      domain: "app.example.test",
    });
    expect(left()).toEqual([DOMAIN_WIDE, SIBLING, OTHER_NAME]);
  });

  it("refuses another origin on an attached session and deletes nothing", async () => {
    const { call, left } = setup("attached");
    const body = await call({ name: "sid", url: "https://other.example.test/" });
    expect(body.code).toBe("byob-cookie-scope-mismatch");
    expect(left()).toHaveLength(4);
  });
});
