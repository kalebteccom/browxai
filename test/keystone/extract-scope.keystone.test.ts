// extract-scope keystone: real headless Chromium. `extract` with a CSS
// `collection` or `scope` resolves a property name inside that element. The
// lookup is built from Playwright selectors, so a fake locator cannot show that
// the selector engine accepts them or that they stay inside the element.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createServer } from "../../src/server.js";

const KEYSTONE_TIMEOUT = 120_000;

const PAGE = `<!doctype html><html><head><title>scope</title></head><body>
  <p data-testid="price">$999</p><p data-testid="note">outside</p>
  <table>
    <tr><td data-testid="row-price">$1.50</td><td><a href="/one">First</a></td></tr>
    <tr><td data-testid="Price">$2.50</td><td><a href="/two">Second</a></td></tr>
    <tr><td>sold out</td><td><a href="/three">Third</a></td></tr>
  </table>
  <ul><li data-testid="plan-a"><i>9</i></li><li data-testid="plan-b"><i>19</i></li></ul>
  <ol><li><button>Buy</button><i>1</i></li><li><button>Sell</button><i>2</i></li></ol>
  <section id="panel"><b data-testid="total">$30</b></section>
</body></html>`;

let server: Awaited<ReturnType<typeof createServer>>;
const savedEnv: Record<string, string | undefined> = {};

interface Extracted {
  ok: boolean;
  data: unknown;
  evidence: { partialMisses: string[] };
}

async function call<T>(name: string, args: Record<string, unknown>): Promise<T> {
  const fn = server.handlers[name];
  if (!fn) throw new Error(`extract-scope keystone: no handler "${name}"`);
  const res = await fn({ session: "ks-extract-scope", ...args });
  return JSON.parse((res.content[0] as { text: string }).text) as T;
}

beforeAll(async () => {
  for (const k of Object.keys(process.env)) {
    if (k.startsWith("BROWX_") && k !== "BROWX_CHANNEL") {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
  }
  process.env.BROWX_CAPABILITIES = "read,navigation,action,human";
  server = await createServer({ headless: true });
  await call("open_session", { mode: "incognito" });
  const nav = await call<{ ok: boolean }>("navigate", {
    url: `data:text/html,${encodeURIComponent(PAGE)}`,
  });
  expect(nav.ok).toBe(true);
}, KEYSTONE_TIMEOUT);

afterAll(async () => {
  await server?.shutdown().catch(() => undefined);
  delete process.env.BROWX_CAPABILITIES;
  for (const [k, v] of Object.entries(savedEnv)) if (v !== undefined) process.env[k] = v;
}, KEYSTONE_TIMEOUT);

describe("extract keystone: a property name stays inside its element", () => {
  it(
    "reads each row of a CSS collection from that row",
    async () => {
      const out = await call<Extracted>("extract", {
        schema: {
          type: "array",
          "x-browx-source": { collection: "tr" },
          items: {
            type: "object",
            properties: {
              price: { type: "number" },
              link: { type: "string", "x-browx-source": { attr: "href" } },
            },
          },
        },
      });
      expect(out.ok).toBe(true);
      expect(out.data).toEqual([
        { price: 1.5, link: "/one" },
        { price: 2.5, link: "/two" },
        { link: "/three" },
      ]);
      expect(out.evidence.partialMisses).toEqual(["[2].price"]);
    },
    KEYSTONE_TIMEOUT,
  );

  it(
    "resolves a selector inside each item of a query-matched collection",
    async () => {
      const out = await call<Extracted>("extract", {
        schema: {
          type: "array",
          "x-browx-source": { collection: "plan-" },
          items: {
            type: "object",
            properties: { cost: { type: "number", "x-browx-source": { selector: "i" } } },
          },
        },
      });
      expect(out.ok).toBe(true);
      expect(out.data).toEqual([{ cost: 9 }, { cost: 19 }]);
    },
    KEYSTONE_TIMEOUT,
  );

  it(
    "never answers for a `ref` from another list item",
    async () => {
      const res = await server.handlers.snapshot!({ session: "ks-extract-scope" });
      const rows = (res.content[0] as { text: string }).text.split("\n");
      const sell = rows.findIndex((l) => l.includes('button "Sell"'));
      const item = rows
        .slice(0, sell)
        .filter((l) => l.includes("listitem"))
        .at(-1);
      const ref = /\[ref=(e\d+)\]/.exec(item ?? "")?.[1];
      expect(ref, rows.join("\n")).toBeDefined();
      const out = await call<Extracted>("extract", {
        ref,
        schema: {
          type: "object",
          properties: { n: { type: "number", "x-browx-source": { selector: "i" } } },
        },
      });
      expect(out.ok).toBe(true);
      // Its own value, or a miss that says how to target it. Never the first item's.
      if (Object.keys(out.data as object).length > 0) expect(out.data).toEqual({ n: 2 });
      else expect(out.evidence.partialMisses.join()).toContain("Pass `scope`");
    },
    KEYSTONE_TIMEOUT,
  );

  it(
    "keeps a name under `scope` inside it",
    async () => {
      const out = await call<Extracted>("extract", {
        scope: "#panel",
        schema: {
          type: "object",
          properties: { total: { type: "number" }, note: { type: "string" } },
        },
      });
      expect(out.ok).toBe(true);
      expect(out.data).toEqual({ total: 30 });
      expect(out.evidence.partialMisses).toEqual(["note"]);
    },
    KEYSTONE_TIMEOUT,
  );
});
