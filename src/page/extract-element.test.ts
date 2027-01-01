// Property names resolved inside a CSS match. The fake below stands in for the
// few Locator calls the lookup makes, over a tree of plain objects, so what is
// under test is which scope is asked. The real selector engine is covered by
// test/keystone/extract-scope.keystone.test.ts.

import { describe, it, expect } from "vitest";
import type { Locator, Page } from "playwright-core";
import type { A11yNode } from "./a11y.js";
import { extract } from "./extract.js";
import { resolveAgainstTree } from "./extract-resolve.js";
import type { ExtractSchema } from "./extract-types.js";
import { RefRegistry } from "./refs.js";
import { bindRefFrame } from "./ref-frames.js";
import { uniqueElementForRef } from "./extract-element.js";

interface El {
  tag: string;
  attrs?: Record<string, string>;
  text?: string;
  children?: El[];
}

const below = (el: El): El[] => (el.children ?? []).flatMap((c) => [c, ...below(c)]);
const textOf = (el: El): string =>
  [el.text ?? "", ...(el.children ?? []).map(textOf)].filter(Boolean).join(" ");

/** `tag`, or a comma list of `[attr="v" i]` / `[attr*="v" i]`. */
function matches(el: El, css: string): boolean {
  return css.split(", ").some((part) => {
    const m = /^\[([\w-]+)(\*?)="(.*)" i\]$/.exec(part);
    if (!m) return el.tag === part;
    const have = el.attrs?.[m[1]!]?.toLowerCase();
    const want = m[3]!.toLowerCase();
    return have !== undefined && (m[2] ? have.includes(want) : have === want);
  });
}

function locatorOver(els: El[]): Locator {
  const inside = (test: (el: El) => boolean): Locator =>
    locatorOver(els.flatMap(below).filter(test));
  const fake = {
    count: async () => els.length,
    first: () => locatorOver(els.slice(0, 1)),
    nth: (i: number) => locatorOver(els.slice(i, i + 1)),
    locator: (css: string) => inside((el) => matches(el, css)),
    getByText: (q: string) =>
      inside((el) => (el.text ?? "").toLowerCase().includes(q.toLowerCase())),
    getByRole: (role: string) => inside((el) => role === "link" && el.tag === "a"),
    getAttribute: async (name: string) => els[0]?.attrs?.[name] ?? null,
    innerText: async () => (els[0] ? textOf(els[0]) : ""),
    evaluateAll: async (fn: (els: unknown[], arg: unknown) => unknown, arg: unknown) =>
      fn(
        els.map((el) => ({ getAttribute: (n: string) => el.attrs?.[n] ?? null })),
        arg,
      ),
  };
  return fake as unknown as Locator;
}

const pageOver = (...els: El[]): Page => locatorOver([{ tag: "html", children: els }]) as never;

/** The page's own tree holds a "price", which no scoped lookup may return. */
const pageTree: A11yNode = {
  ref: "e1",
  role: "RootWebArea",
  children: [{ ref: "e2", role: "text", name: "price elsewhere", children: [] }],
};

const row = (price: string, href: string): El => ({
  tag: "tr",
  children: [
    { tag: "td", attrs: { "data-testid": "price" }, text: price },
    { tag: "a", attrs: { href }, text: "open" },
  ],
});

const listOf = (properties: Record<string, ExtractSchema>): ExtractSchema => ({
  type: "array",
  "x-browx-source": { collection: "tr" },
  items: { type: "object", properties },
});

describe("property names inside an item of a CSS collection", () => {
  it("reads each row's own element", async () => {
    const out = await resolveAgainstTree({
      schema: listOf({ price: { type: "string" } }),
      page: pageOver(row("$1", "/1"), row("$2", "/2")),
      scopeTree: pageTree,
    });
    expect(out.data).toEqual([{ price: "$1" }, { price: "$2" }]);
  });

  it("misses a row that has no match, and does not read the page for it", async () => {
    const out = await resolveAgainstTree({
      schema: listOf({ price: { type: "string" } }),
      page: pageOver(row("$1", "/1"), { tag: "tr", children: [{ tag: "td", text: "gone" }] }),
      scopeTree: pageTree,
    });
    expect(out.data).toEqual([{ price: "$1" }, {}]);
    expect(out.evidence.partialMisses).toEqual(["[1].price"]);
  });

  it("reads an attribute from the element whose role is the property name", async () => {
    const out = await resolveAgainstTree({
      schema: listOf({ link: { type: "string", "x-browx-source": { attr: "href" } } }),
      page: pageOver(row("$1", "/1"), row("$2", "/2")),
      scopeTree: pageTree,
    });
    expect(out.data).toEqual([{ link: "/1" }, { link: "/2" }]);
  });

  it("reads the item's own attribute when nothing inside it matches", async () => {
    const out = await resolveAgainstTree({
      schema: {
        type: "array",
        "x-browx-source": { collection: "a" },
        items: {
          type: "object",
          properties: { url: { type: "string", "x-browx-source": { attr: "href" } } },
        },
      },
      page: pageOver(row("$1", "/1"), row("$2", "/2")),
      scopeTree: pageTree,
    });
    expect(out.data).toEqual([{ url: "/1" }, { url: "/2" }]);
  });

  it("matches the configured test attributes, the element's own included", async () => {
    const out = await resolveAgainstTree({
      schema: { type: "object", properties: { total: { type: "number" } } },
      page: pageOver(),
      scopeLocator: locatorOver([{ tag: "b", attrs: { "data-qa": "Total" }, text: "$30" }]),
      testAttributes: ["data-testid", "data-qa"],
    });
    expect(out.data).toEqual({ total: 30 });
  });

  it("does not look for a nested collection on the whole page", async () => {
    const out = await resolveAgainstTree({
      schema: listOf({
        tags: {
          type: "array",
          "x-browx-source": { collection: "price" },
          items: { type: "string" },
        },
      }),
      page: pageOver(row("$1", "/1")),
      scopeTree: pageTree,
    });
    expect(out.data).toEqual([{ tags: [] }]);
    expect(out.evidence.partialMisses).toEqual(['[0].tags: collection "price" matched 0 elements']);
  });
});

describe("extract with a CSS `scope`", () => {
  const substrate = {
    engine: "test",
    compose: async () => ({ tree: pageTree, stats: {}, warnings: [] }),
  } as unknown as Parameters<typeof extract>[1];
  const page = pageOver(
    { tag: "p", attrs: { "data-testid": "note" }, text: "outside" },
    { tag: "aside", children: [{ tag: "b", attrs: { "data-testid": "price" }, text: "$5" }] },
  );

  it("reads a property name from inside the scope and misses one that is only outside", async () => {
    const out = await extract(page, substrate, new RefRegistry(), {
      schema: {
        type: "object",
        properties: { price: { type: "string" }, note: { type: "string" } },
      },
      scope: "aside",
      testAttributes: ["data-testid"],
    });
    expect(out).toMatchObject({
      ok: true,
      data: { price: "$5" },
      evidence: { partialMisses: ["note"] },
    });
    expect(out.ok && out.data).not.toHaveProperty("note");
  });
});

describe("a `selector` inside an item of a query-matched collection", () => {
  const item = (ref: string, name: string): A11yNode => ({
    ref,
    role: "listitem",
    name,
    children: [],
  });
  const card = (path: string, price: string): El => ({
    tag: path,
    children: [{ tag: "b", text: price }],
  });
  const schema: ExtractSchema = {
    type: "array",
    "x-browx-source": { collection: "listitem" },
    items: {
      type: "object",
      properties: { price: { type: "string", "x-browx-source": { selector: "b" } } },
    },
  };

  /** Two items minted in a registry, each with the CSS path given for it. */
  function listed(paths: Array<string | undefined>) {
    const refs = new RefRegistry();
    const items = paths.map((cssPath, i) => {
      const ref = refs.forKey(`item-${i}`, { role: "listitem", cssPath });
      return item(ref, "Item");
    });
    return { refs, tree: { ref: "e0", role: "list", children: items } satisfies A11yNode };
  }

  it("reads each item's own element", async () => {
    const { refs, tree } = listed(["li-one", "li-two"]);
    const out = await resolveAgainstTree({
      schema,
      page: pageOver(card("li-one", "$1"), card("li-two", "$2")),
      scopeTree: tree,
      refs,
    });
    expect(out.data).toEqual([{ price: "$1" }, { price: "$2" }]);
  });

  it("misses, and says why, when an item cannot be told apart", async () => {
    // Both paths match two elements, so neither item is known to be one of them.
    const { refs, tree } = listed(["li", "li"]);
    const out = await resolveAgainstTree({
      schema,
      page: pageOver(card("li", "$1"), card("li", "$2")),
      scopeTree: tree,
      refs,
    });
    expect(out.data).toEqual([{}, {}]);
    expect(out.evidence.partialMisses).toHaveLength(4);
    expect(out.evidence.partialMisses[0]).toContain('[0].price: selector "b" was not tried');
    expect(out.evidence.partialMisses[1]).toBe("[0].price");
  });
});

describe("items of a query-matched collection that are the value", () => {
  const schema: ExtractSchema = {
    type: "array",
    "x-browx-source": { collection: "listitem" },
    items: { type: "string" },
  };
  const treeOf = (refs: RefRegistry, cssPaths: string[]): A11yNode => ({
    ref: "e0",
    role: "list",
    children: cssPaths.map((cssPath, i) => ({
      ref: refs.forKey(`item-${i}`, { role: "listitem", cssPath }),
      role: "listitem",
      text: `snapshot ${i}`,
      children: [],
    })),
  });
  const page = pageOver({ tag: "li-one", text: "One" }, { tag: "li-two", text: "Two" });

  it("reads the text of each item's element", async () => {
    const refs = new RefRegistry();
    const scopeTree = treeOf(refs, ["li-one", "li-two"]);
    const out = await resolveAgainstTree({ schema, page, scopeTree, refs });
    expect(out.data).toEqual(["One", "Two"]);
    expect(out.evidence.partialMisses).toEqual([]);
  });

  it("reads the snapshot's text when an element cannot be told apart", async () => {
    const refs = new RefRegistry();
    const scopeTree = treeOf(refs, ["gone", "gone"]);
    const out = await resolveAgainstTree({ schema, page, scopeTree, refs });
    expect(out.data).toEqual(["snapshot 0", "snapshot 1"]);
  });
});

describe("extract with `ref`", () => {
  const refs = new RefRegistry();
  const second = refs.forKey("second", { role: "listitem", cssPath: "li-two" });
  const nameless = refs.forKey("nameless", { role: "listitem", cssPath: "li" });
  const tree: A11yNode = {
    ref: "e0",
    role: "list",
    children: [second, nameless].map((ref) => ({ ref, role: "listitem", children: [] })),
  };
  const substrate = {
    engine: "test",
    compose: async () => ({ tree, stats: {}, warnings: [] }),
  } as unknown as Parameters<typeof extract>[1];
  const li = (tag: string, text: string): El => ({ tag, children: [{ tag: "b", text }] });
  const page = pageOver(li("li", "$1"), li("li", "$2"), li("li-two", "$3"));
  const price: ExtractSchema = { type: "string", "x-browx-source": { selector: "b" } };
  const run = (ref: string, schema: ExtractSchema) =>
    extract(page, substrate, refs, { schema, ref, testAttributes: ["data-testid"] });

  it("reads a selector inside the ref's own element", async () => {
    const out = await run(second, { type: "object", properties: { price } });
    expect(out).toMatchObject({ ok: true, data: { price: "$3" } });
  });

  it("misses when the element cannot be told apart, and names `scope` as the fix", async () => {
    const out = await run(nameless, { type: "object", properties: { price } });
    expect(out).toMatchObject({ ok: true, data: {} });
    const misses = out.ok ? out.evidence.partialMisses : [];
    expect(misses[0]).toContain('price: selector "b" was not tried');
    expect(misses[0]).toContain("Pass `scope` with a CSS selector");
  });

  it("does not read a CSS collection as a query when it has no element to search", async () => {
    const out = await run(nameless, {
      type: "array",
      "x-browx-source": { collection: "li" },
      items: { type: "object", properties: { price } },
    });
    expect(out).toMatchObject({ ok: true, data: [] });
    expect(out.ok && out.evidence.partialMisses[0]).toContain('collection "li" was not tried');
  });
});

describe("uniqueElementForRef — child-frame routing", () => {
  it("resolves a ref bound to a child Frame via that frame instead of page", async () => {
    const refs = new RefRegistry();
    const ref = refs.forKey("frame-btn", { role: "button", cssPath: "frame-btn" });
    const framePage = pageOver({ tag: "frame-btn", text: "Inside" });
    const mainPage = pageOver({ tag: "frame-btn", text: "Outside" });
    bindRefFrame(refs, ref, framePage as never);
    const loc = await uniqueElementForRef(mainPage, refs, ref);
    expect(loc).toBeDefined();
    expect(await loc!.innerText()).toBe("Inside");
  });
});
