// Unit tests for the deterministic-extract primitive. The full
// `extract()` entry composes a snapshot + resolves scope, so it needs a
// live Page/CDP — those paths are exercised by `extract:keystone` against
// the real harness. These tests cover the schema validator, the tree-walk
// resolver, the coercion rules, and the failure shapes, all pure-tree so
// they run under vitest without Playwright.

import { describe, it, expect, vi } from "vitest";
import type { Page } from "playwright-core";
import {
  validateSchema,
  resolveAgainstTree,
  scanTreeForBestMatch,
  coerceLeaf,
  collectUnknownHintKeys,
  applySchemaRelaxations,
  cloneSchema,
  extract,
  __resetLlmAssistedWarnedForTests,
  __resetExplicitNlQueryWarnedForTests,
  type ExtractSchema,
} from "./extract.js";
import type { A11yNode } from "./a11y.js";

let seq = 0;
function n(
  role: string,
  name?: string,
  children: A11yNode[] = [],
  extra: Partial<A11yNode> = {},
): A11yNode {
  return { ref: `e${++seq}`, role, name, children, ...extra };
}

/** Placeholder Page — never reached by the pure-tree tests; throws on use. Like a
 *  real Page it has no `then`, which an async function returning it looks up. */
const noPage = new Proxy(
  {},
  {
    get(_t, prop: string) {
      if (prop === "then") return undefined;
      throw new Error(`pure-tree test must not touch page.${String(prop)}`);
    },
  },
) as unknown as Page;

/** Substrate stub returning an empty tree — mirrors the "the page couldn't be
 *  reached → null a11y tree" outcome the old `composeSnapshot`-throws path
 *  produced (it caught the error internally and returned `{tree:null}`). Used by
 *  the tests that exercise extract()'s post-validate, empty-snapshot branch
 *  (which surfaces as scope-not-found) without standing up a real engine. */
const emptySubstrate = {
  engine: "test",
  compose: async () => ({
    tree: null,
    stats: { a11yInteractive: 0, domWalkEntries: 0, domWalkNew: 0, domWalkCombined: 0 },
    warnings: [],
  }),
  a11yTree: async () => null,
} as unknown as Parameters<typeof extract>[1];

describe("validateSchema", () => {
  it("accepts a well-formed object schema", () => {
    expect(
      validateSchema({ type: "object", properties: { x: { type: "string" } } }, ""),
    ).toBeNull();
  });

  it.each([
    {
      name: "an object schema without properties",
      schema: { type: "object" },
      hint: /requires `properties`/,
    },
    { name: "an array schema without items", schema: { type: "array" }, hint: /requires `items`/ },
  ] as Array<{ name: string; schema: ExtractSchema; hint: RegExp }>)(
    "rejects $name",
    ({ schema, hint }) => {
      expect(validateSchema(schema, "")).toMatch(hint);
    },
  );

  it('rejects `integer` with a "did you mean number?" hint', () => {
    // Regression — the adopter trial-1 turn 2 burned a full retry cycle here.
    // The validator still rejects (contract preserved); the message now
    // tells the agent the closest valid alias on the first hop.
    // @ts-expect-error — deliberately invalid
    const e = validateSchema({ type: "integer" }, "");
    expect(e).toContain('did you mean "number"?');
    expect(e).toMatch(/supported: object, array, string, number, boolean/);
  });

  it("walks into nested properties", () => {
    const bad: ExtractSchema = {
      type: "object",
      properties: { inner: { type: "object" } },
    };
    expect(validateSchema(bad, "")).toMatch(/inner: object schema requires/);
  });
});

describe("scanTreeForBestMatch", () => {
  it.each([
    {
      name: "exact name match wins over substring",
      build: () =>
        n("WebArea", undefined, [n("text", "Engineering and design"), n("text", "Engineering")]),
      query: "Engineering",
      field: "name" as const,
    },
    {
      name: "matches against testId",
      build: () => n("WebArea", undefined, [n("text", "label", [], { testId: "price-input" })]),
      query: "price-input",
      field: "testId" as const,
    },
  ])("$name", ({ build, query, field }) => {
    seq = 0;
    expect(scanTreeForBestMatch(build(), query)?.[field]).toBe(query);
  });
});

describe("coerceLeaf", () => {
  it.each([
    { name: "strips $ from a number string", value: "$1,234.50", type: "number", out: 1234.5 },
    {
      name: "returns null when a number cannot be parsed",
      value: "not a number",
      type: "number",
      out: null,
    },
    { name: "returns null for text with no digit", value: "N/A", type: "number", out: null },
    { name: "returns null for an empty string", value: "", type: "number", out: null },
    { name: "keeps a real zero", value: "$0.00", type: "number", out: 0 },
    { name: "reads past a word with an e in it", value: "Price: 5", type: "number", out: 5 },
    { name: "drops a unit after the number", value: "1,299 EUR each", type: "number", out: 1299 },
    { name: "keeps a sign before the currency", value: "-$5", type: "number", out: -5 },
    { name: "reads an exponent", value: "1.5e3", type: "number", out: 1500 },
    { name: "does not join two numbers", value: "4.5 out of 5", type: "number", out: null },
    { name: "does not guess at a decimal comma", value: "12,50", type: "number", out: null },
    { name: "ends a number at a space", value: "4 123", type: "number", out: null },
    { name: "ends a number at a tab", value: "4\t123", type: "number", out: null },
    { name: "ends a number at a line break", value: "4\n123", type: "number", out: null },
    {
      name: "reads a no-break space as a group",
      value: "1\u00a0299 kr",
      type: "number",
      out: 1299,
    },
    {
      name: "reads a narrow one too",
      value: "12\u202f345\u202f678",
      type: "number",
      out: 12345678,
    },
    { name: "groups by three digits there", value: "1\u00a029", type: "number", out: null },
    { name: "takes a spaced dash as punctuation", value: "Items - 5", type: "number", out: 5 },
    { name: "takes a joining dash as punctuation", value: "SKU-5", type: "number", out: 5 },
    { name: "keeps a sign after a word and a space", value: "Change -5", type: "number", out: -5 },
    { name: "keeps a sign after the currency", value: "$-5", type: "number", out: -5 },
    { name: "ignores case in a boolean", value: " No ", type: "boolean", out: false },
    { name: "coerces a true boolean-ish string", value: "true", type: "boolean", out: true },
    { name: "coerces a false boolean-ish string", value: "0", type: "boolean", out: false },
    { name: "stringifies non-strings", value: 42, type: "string", out: "42" },
  ] as Array<{
    name: string;
    value: unknown;
    type: "number" | "boolean" | "string";
    out: unknown;
  }>)("coerceLeaf $name", ({ value, type, out }) => {
    expect(coerceLeaf(value, type)).toBe(out);
  });
});

describe("resolveAgainstTree — implicit property-name = query rule", () => {
  it("reports a partialMiss for an unmatched property and skips it in data", async () => {
    seq = 0;
    const tree = n("WebArea", undefined, [n("text", "price")]);
    const out = await resolveAgainstTree({
      schema: {
        type: "object",
        properties: {
          price: { type: "string" },
          phantom: { type: "string" },
        },
      },
      page: noPage,
      scopeTree: tree,
    });
    expect(out.data).toEqual({ price: "price" });
    expect(out.evidence.partialMisses).toEqual(["phantom"]);
    expect(out.requiredMisses).toEqual([]);
  });

  it("required: true raises a required-miss", async () => {
    seq = 0;
    const tree = n("WebArea", undefined, [n("text", "price")]);
    const out = await resolveAgainstTree({
      schema: {
        type: "object",
        properties: {
          phantom: { type: "string", required: true },
        },
      },
      page: noPage,
      scopeTree: tree,
    });
    expect(out.requiredMisses).toEqual(["phantom"]);
  });

  it("applies `default` when an optional miss occurs", async () => {
    seq = 0;
    const tree = n("WebArea", undefined, [n("text", "title")]);
    const out = await resolveAgainstTree({
      schema: {
        type: "object",
        properties: {
          missing: { type: "string", default: "fallback" },
        },
      },
      page: noPage,
      scopeTree: tree,
    });
    expect(out.data).toEqual({ missing: "fallback" });
  });
});

describe("resolveAgainstTree — a number field over text with no number", () => {
  const over = (price: Partial<ExtractSchema>) => {
    seq = 0;
    return resolveAgainstTree({
      schema: { type: "object", properties: { price: { type: "number", ...price } } },
      page: noPage,
      scopeTree: n("WebArea", undefined, [n("text", "Sold out", [], { testId: "price" })]),
    });
  };

  it("is a partial miss, with no value in data", async () => {
    const out = await over({});
    expect(out.data).toEqual({});
    expect(out.evidence.partialMisses).toEqual(["price"]);
  });

  it("fails a required field and applies a default", async () => {
    expect((await over({ required: true })).requiredMisses).toEqual(["price"]);
    expect((await over({ default: -1 })).data).toEqual({ price: -1 });
  });
});

describe("resolveAgainstTree — nested schemas", () => {
  it("resolves a nested object whose inner properties' implicit queries match", async () => {
    seq = 0;
    const tree = n("WebArea", undefined, [n("text", "title"), n("text", "subtitle")]);
    const out = await resolveAgainstTree({
      schema: {
        type: "object",
        properties: {
          header: {
            type: "object",
            properties: {
              title: { type: "string" },
              subtitle: { type: "string" },
            },
          },
        },
      },
      page: noPage,
      scopeTree: tree,
    });
    expect(out.data).toEqual({ header: { title: "title", subtitle: "subtitle" } });
  });
});

describe("resolveAgainstTree — list extraction", () => {
  it("resolves an array via x-browx-source.collection (tree-scan fallback)", async () => {
    seq = 0;
    const row1 = n("listitem", "Row One", [n("text", "title", [], { name: "title" })]);
    const row2 = n("listitem", "Row Two", [n("text", "title", [], { name: "title" })]);
    const tree = n("WebArea", undefined, [n("list", undefined, [row1, row2])]);
    const out = await resolveAgainstTree({
      schema: {
        type: "object",
        properties: {
          rows: {
            type: "array",
            "x-browx-source": { collection: "listitem" },
            items: {
              type: "object",
              properties: { title: { type: "string" } },
            },
          },
        },
      },
      page: noPage,
      scopeTree: tree,
    });
    const data = out.data as { rows: Array<{ title: string }> };
    expect(data.rows.length).toBeGreaterThanOrEqual(2);
    expect(data.rows[0]?.title).toBe("title");
  });
});

describe("resolveAgainstTree: which nodes a query collection takes", () => {
  const rowsOf = async (scopeTree: ReturnType<typeof n>, collection: string) => {
    const out = await resolveAgainstTree({
      schema: {
        type: "array",
        "x-browx-source": { collection },
        items: { type: "object", properties: { cell: { type: "string" } } },
      },
      page: noPage,
      scopeTree,
    });
    return out.data;
  };
  const row = (value: string) =>
    n("row", undefined, [n("rowheader", "row label"), n("cell", value, [], { testId: "cell" })]);

  it("takes only the nodes of a role when the query names one", async () => {
    seq = 0;
    const tree = n("WebArea", undefined, [
      n("button", "Add row"),
      n("table", undefined, [n("rowgroup", undefined, [row("one"), row("two")])]),
    ]);
    expect(await rowsOf(tree, "row")).toEqual([{ cell: "one" }, { cell: "two" }]);
  });

  it("does not take the scope itself as one of its items", async () => {
    seq = 0;
    const outer = n("listitem", "outer", [
      n("listitem", undefined, [n("text", "inner", [], { testId: "cell" })]),
    ]);
    expect(await rowsOf(outer, "listitem")).toEqual([{ cell: "inner" }]);
  });

  it("still matches part of a test id when no role fits", async () => {
    seq = 0;
    const card = (id: string, value: string) =>
      n("group", undefined, [n("text", value, [], { testId: "cell" })], { testId: id });
    const tree = n("WebArea", undefined, [card("plan-basic", "a"), card("plan-pro", "b")]);
    expect(await rowsOf(tree, "plan-")).toEqual([{ cell: "a" }, { cell: "b" }]);
  });
});

describe("resolveAgainstTree — scoped extraction", () => {
  it("respects scopeTree (sub-tree) — siblings outside the scope are ignored", async () => {
    seq = 0;
    const insideTitle = n("text", "title");
    const outsideTitle = n("text", "title");
    const insideSub = n("section", "panel", [insideTitle]);
    // Build the full tree so refs are minted with the same numbering an
    // extract-from-snapshot path would see, then pass insideSub as the scope.
    n("WebArea", undefined, [insideSub, outsideTitle]);
    const out = await resolveAgainstTree({
      schema: { type: "object", properties: { title: { type: "string" } } },
      page: noPage,
      scopeTree: insideSub,
    });
    expect(out.data).toEqual({ title: "title" });
    expect(out.evidence.refsUsed).toContain(insideTitle.ref);
    expect(out.evidence.refsUsed).not.toContain(outsideTitle.ref);
  });
});

describe("extract() — top-level failure shapes", () => {
  // For these we don't need a real CDP — `extract` checks schema validity
  // and `mode` before touching the page, so we can pass an obviously-broken
  // `cdp`/`refs` and still exercise the early-return paths.

  const cdp = emptySubstrate;
  const refs = noPage as unknown as Parameters<typeof extract>[2];

  it('retired `mode:"llm-assisted"` is tolerated — warn + fall through to deterministic (v0.3.2)', async () => {
    // Regression — the retired `mode` input: an adopter's bench agent saw it in the SDK type,
    // tried `"llm-assisted"` as a fallback, and wasted LLM turns on the old
    // `kind:"llm-assisted-not-implemented"` rejection. As of v0.3.2 the arg
    // is RETIRED at the typed boundary and tolerated at runtime — passing
    // `mode:"llm-assisted"` must NOT throw, must warn once, and must produce
    // the SAME observable result as the deterministic path.
    //
    // We use the `ref + scope` early-return (an `invalid-schema` failure that
    // fires before any Page access) so the assertion runs without a real
    // CDP / Page. The point of the test is the mode-handling branch, not the
    // downstream extraction.
    const schema: ExtractSchema = {
      type: "object",
      properties: { x: { type: "string" } },
    };
    const commonOpts = {
      schema,
      ref: "e1",
      scope: ".x",
      testAttributes: ["data-testid"],
    };

    __resetLlmAssistedWarnedForTests();
    const originalWarn = console.warn;
    const warnCalls: unknown[][] = [];
    console.warn = (...args: unknown[]) => {
      warnCalls.push(args);
    };
    try {
      // (a) Does NOT throw — the call resolves to a structured failure.
      const resLegacy = await extract(noPage, cdp, refs, { ...commonOpts, mode: "llm-assisted" });
      const resDeterministic = await extract(noPage, cdp, refs, { ...commonOpts });

      // (b) Warns exactly once for the legacy mode (one-shot guard), and
      //     never for the deterministic path.
      expect(warnCalls.length).toBe(1);
      const warnMsg = String(warnCalls[0]?.[0] ?? "");
      expect(warnMsg).toMatch(/RETIRED/);
      expect(warnMsg).toMatch(/llm-assisted/);
      expect(warnMsg).toMatch(/v0\.3\.2/);

      // (c) Result is whatever deterministic mode would have returned —
      //     same `ok`, same failure kind, same source.
      expect(resLegacy.ok).toBe(false);
      expect(resDeterministic.ok).toBe(false);
      if (!resLegacy.ok && !resDeterministic.ok) {
        expect(resLegacy.failure.kind).toBe(resDeterministic.failure.kind);
        expect(resLegacy.failure.kind).toBe("invalid-schema");
        expect(resLegacy.failure.source).toBe(resDeterministic.failure.source);
      }
      expect(resLegacy.tokensEstimate).toBeGreaterThan(0);

      // (d) The one-shot guard suppresses repeat warnings within a process.
      await extract(noPage, cdp, refs, { ...commonOpts, mode: "llm-assisted" });
      expect(warnCalls.length).toBe(1);
    } finally {
      console.warn = originalWarn;
      __resetLlmAssistedWarnedForTests();
    }
  });
});

describe("collectUnknownHintKeys — the adopter trial-1 silent-typo regression", () => {
  // Regression target: trial-1 turn 6 emitted `attribute:"href"` and
  // `transform:"int"` inside `x-browx-source`. The resolver only reads
  // `attr`, `prop`, `value`, etc., so both keys were silently dropped and
  // the `url` leaf came back as the title text (innerText default). The
  // diagnostic surfaces this on the agent's next observation so the
  // typo gets fixed without a third turn of guessing.
  it("recurses into nested properties and array items", () => {
    const out: string[] = [];
    collectUnknownHintKeys(
      {
        type: "array",
        "x-browx-source": { collection: "tr.athing.submission" },
        items: {
          type: "object",
          properties: {
            url: {
              type: "string",
              "x-browx-source": { selector: "a", attribute: "href" } as never,
            },
            rank: {
              type: "number",
              "x-browx-source": { selector: "span.rank", transform: "int" } as never,
            },
          },
        },
      },
      "",
      out,
    );
    // Two diagnostics — one per typo, both with their property path.
    expect(out.length).toBe(2);
    expect(out.some((d) => d.startsWith("[].url:"))).toBe(true);
    expect(out.some((d) => d.startsWith("[].rank:"))).toBe(true);
  });

  it("returns no diagnostics for a well-formed schema", () => {
    const out: string[] = [];
    collectUnknownHintKeys(
      {
        type: "object",
        properties: {
          price: {
            type: "string",
            "x-browx-source": { selector: ".price", attr: "data-amount" },
          },
        },
      },
      "",
      out,
    );
    expect(out).toEqual([]);
  });
});

describe("resolveAgainstTree — the adopter trial-1 schema-discovery regressions", () => {
  // The exact schema the adopter agent emitted on turn 6 (trimmed to the
  // tree-side properties — `selector` paths need a real Page). Before this
  // patch, the schema would resolve, the leaf values would be partly
  // wrong (silently), and `evidence.partialMisses` would be empty — i.e.
  // no signal to the agent that anything was off. After: `partialMisses`
  // carries `attribute → attr` / `transform → ?` diagnostics on the same
  // observation that returns the data, in time for the agent to fix the
  // schema before deciding it's "good enough."
  it("emits unknown-hint-key diagnostics in partialMisses (silent-typo case)", async () => {
    seq = 0;
    const row1 = n("listitem", "row-1", [n("text", "Hello", [], { name: "Hello" })]);
    const row2 = n("listitem", "row-2", [n("text", "World", [], { name: "World" })]);
    const tree = n("WebArea", undefined, [n("list", undefined, [row1, row2])]);
    const out = await resolveAgainstTree({
      schema: {
        type: "array",
        "x-browx-source": { collection: "listitem" },
        items: {
          type: "object",
          properties: {
            title: {
              type: "string",
              // Trial-1 typo: `attribute` instead of `attr`. Resolver
              // silently dropped it; we now surface a diagnostic.
              "x-browx-source": { query: "title", attribute: "href" } as never,
            },
            rank: {
              type: "number",
              // Trial-1 typo: `transform` is wholly unsupported.
              "x-browx-source": { query: "rank", transform: "int" } as never,
            },
          },
        },
      },
      page: noPage,
      scopeTree: tree,
    });
    const misses = out.evidence.partialMisses.join("\n");
    expect(misses).toContain("unknown `x-browx-source` key `attribute`");
    expect(misses).toContain("unknown `x-browx-source` key `transform`");
    expect(misses).toContain("did you mean `attr`?");
  });

  it("array-without-collection partial miss now spells out the fix", async () => {
    // Trial-1 turn 5 saw "array needs `x-browx-source.collection`" and
    // ate another turn experimenting. The message now describes what
    // `collection` is and how to provide it.
    seq = 0;
    const tree = n("WebArea", undefined, [n("listitem", "Row")]);
    const out = await resolveAgainstTree({
      schema: {
        type: "object",
        properties: {
          rows: {
            type: "array",
            items: { type: "object", properties: { title: { type: "string" } } },
          },
        },
      },
      page: noPage,
      scopeTree: tree,
    });
    const miss = out.evidence.partialMisses.find((m) => m.includes("array needs"));
    expect(miss).toBeDefined();
    expect(miss).toContain("CSS selector or NL query");
    expect(miss).toContain("per-row scope");
  });
});

// ────────────────────────────────────────────────────────────────────────────
// v0.2.3 — Proposal A / B / D regression coverage
// ────────────────────────────────────────────────────────────────────────────

describe("applySchemaRelaxations — Proposal A: integer → number auto-coerce", () => {
  it("coerces a top-level `integer` to `number` and records an educational note", () => {
    // @ts-expect-error — caller-side `integer` is deliberately mis-typed
    const s: ExtractSchema = { type: "integer" };
    const notes: string[] = [];
    applySchemaRelaxations(s, "", notes);
    expect(s.type).toBe("number");
    expect(notes.length).toBe(1);
    expect(notes[0]).toContain("schema 'integer' coerced to 'number'");
    expect(notes[0]).toContain("forward-compat");
  });

  it("coerces `integer` inside an array's items.properties (the adopter trial-1 turn-2 shape)", () => {
    // Pinned to the exact trial-1 turn-2 schema shape — `integer` on
    // rank/points/comments_count under a per-row items.properties.
    const s: ExtractSchema = {
      type: "array",
      "x-browx-source": { collection: "tr.athing.submission" },
      items: {
        type: "object",
        properties: {
          // @ts-expect-error — deliberately invalid
          rank: { type: "integer" },
          // @ts-expect-error — deliberately invalid
          points: { type: "integer" },
          // @ts-expect-error — deliberately invalid
          comments_count: { type: "integer" },
          title: { type: "string" },
        },
      },
    };
    const notes: string[] = [];
    applySchemaRelaxations(s, "", notes);
    expect(s.items?.properties?.rank?.type).toBe("number");
    expect(s.items?.properties?.points?.type).toBe("number");
    expect(s.items?.properties?.comments_count?.type).toBe("number");
    expect(notes.length).toBe(3);
    // Path prefix for items-of-array is `[].…` (matching collectUnknownHintKeys).
    expect(notes.every((n) => n.startsWith("[]."))).toBe(true);
  });
});

describe("applySchemaRelaxations — Proposal B: `selector` on array aliases `collection`", () => {
  it("promotes `selector` to `collection` when `collection` is absent (and drops the redundant `selector`)", () => {
    const s: ExtractSchema = {
      type: "array",
      "x-browx-source": { selector: "tr.athing" },
      items: { type: "object", properties: { title: { type: "string" } } },
    };
    const notes: string[] = [];
    applySchemaRelaxations(s, "", notes);
    expect(s["x-browx-source"]?.collection).toBe("tr.athing");
    expect(s["x-browx-source"]?.selector).toBeUndefined();
    // Pure-idiomatic alias — no partialMisses note for B by design.
    expect(notes).toEqual([]);
  });

  it("prefers `collection` when BOTH are present (collection wins, selector dropped)", () => {
    const s: ExtractSchema = {
      type: "array",
      "x-browx-source": { selector: "tr.fallback", collection: "tr.athing" },
      items: { type: "object", properties: { title: { type: "string" } } },
    };
    const notes: string[] = [];
    applySchemaRelaxations(s, "", notes);
    expect(s["x-browx-source"]?.collection).toBe("tr.athing");
    expect(s["x-browx-source"]?.selector).toBeUndefined();
  });

  it("leaves leaf-`selector` semantics untouched on non-array schemas", () => {
    const s: ExtractSchema = {
      type: "object",
      properties: {
        price: {
          type: "string",
          "x-browx-source": { selector: ".price" },
        },
      },
    };
    const notes: string[] = [];
    applySchemaRelaxations(s, "", notes);
    // Leaf selector preserved — only ARRAY selectors are aliased.
    expect(s.properties?.price?.["x-browx-source"]?.selector).toBe(".price");
    expect(s.properties?.price?.["x-browx-source"]?.collection).toBeUndefined();
  });
});

describe("extract() — Proposal D: BROWX_EXTRACT_STRICT=1 hard-reject opt-in", () => {
  const cdp = emptySubstrate;
  const refs = noPage as unknown as Parameters<typeof extract>[2];

  it.each([
    { name: "env set", env: "1", strictArg: undefined },
    {
      name: "call-arg `strictUnknownHintKeys:true` without the env var",
      env: undefined,
      strictArg: true,
    },
  ])(
    "$name → unknown-hint-key becomes a hard `invalid-schema` rejection",
    async ({ env, strictArg }) => {
      const prev = process.env.BROWX_EXTRACT_STRICT;
      if (env !== undefined) process.env.BROWX_EXTRACT_STRICT = env;
      else delete process.env.BROWX_EXTRACT_STRICT;
      try {
        const res = await extract(noPage, cdp, refs, {
          schema: {
            type: "string",
            "x-browx-source": { selector: "a", attribute: "href" },
          },
          testAttributes: ["data-testid"],
          ...(strictArg !== undefined ? { strictUnknownHintKeys: strictArg } : {}),
        });
        expect(res.ok).toBe(false);
        if (!res.ok) {
          expect(res.failure.kind).toBe("invalid-schema");
          expect(String(res.failure.actual)).toContain("unknown `x-browx-source` key `attribute`");
          expect(res.failure.source).toBe("browxai");
        }
      } finally {
        if (prev !== undefined) process.env.BROWX_EXTRACT_STRICT = prev;
        else delete process.env.BROWX_EXTRACT_STRICT;
      }
    },
  );

  it("strict mode does NOT promote integer-coerce notes (educational, not typo-like)", async () => {
    const prev = process.env.BROWX_EXTRACT_STRICT;
    process.env.BROWX_EXTRACT_STRICT = "1";
    try {
      const res = await extract(noPage, cdp, refs, {
        schema: { type: "integer" },
        testAttributes: ["data-testid"],
      });
      // The coerce runs before validate; the unknown-key check finds nothing
      // to reject on (no x-browx-source). The call gets past the strict check
      // and trips on the noPage proxy later — NOT an invalid-schema.
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.failure.kind).not.toBe("invalid-schema");
      }
    } finally {
      if (prev !== undefined) process.env.BROWX_EXTRACT_STRICT = prev;
      else delete process.env.BROWX_EXTRACT_STRICT;
    }
  });
});

describe("resolveAgainstTree — RETIRED `x-browx-source.query` per-field hint (v0.3.3)", () => {
  it("tolerates an explicit per-field `query:` — warns once + records a partialMisses entry naming the field", async () => {
    // Regression: an adopter's smoke trial saw the LLM author a
    // prose-style `x-browx-source.query` for a per-row numeric field on
    // Hacker News and the resolver returned null for every row with no
    // partialMiss surfaced (one stale ref re-used across 30 row scopes —
    // the agent burned 14 revisions before the judge rejected it).
    //
    // Post-retirement contract: passing an explicit per-field `query:` must NOT
    // throw, must warn ONCE per process (one-shot guard), and MUST emit a
    // partialMisses entry for each field that uses it so the diagnostic
    // surfaces in `evidence` — the caller / authoring LLM now sees the
    // actionable signal on the FIRST turn instead of burning N revisions.
    //
    // The implicit "property-name = query" lowering path is unchanged
    // (a separate assertion below pins this).
    seq = 0;
    const tree = n("WebArea", undefined, [n("text", "Some Text", [], { name: "Some Text" })]);

    __resetExplicitNlQueryWarnedForTests();
    const originalWarn = console.warn;
    const warnCalls: unknown[][] = [];
    console.warn = (...args: unknown[]) => {
      warnCalls.push(args);
    };
    try {
      // (a) Does NOT throw — the call resolves normally.
      const out = await resolveAgainstTree({
        schema: {
          type: "object",
          properties: {
            comments_count: {
              type: "number",
              "x-browx-source": { query: "the number of comments on this story" },
            },
          },
        },
        page: noPage,
        scopeTree: tree,
      });

      // (b) Warns exactly once — process-scoped one-shot guard.
      expect(warnCalls.length).toBe(1);
      const warnMsg = String(warnCalls[0]?.[0] ?? "");
      expect(warnMsg).toMatch(/RETIRED/);
      expect(warnMsg).toMatch(/v0\.3\.3/);
      expect(warnMsg).toMatch(/x-browx-source\.selector/);

      // (c) partialMisses carries an entry naming the field, with the
      //     RETIRED diagnostic and the migration hint — the actionable
      //     signal the bench agent needed on turn 1.
      const retired = out.evidence.partialMisses.filter((m) =>
        /`x-browx-source\.query` is RETIRED/.test(m),
      );
      expect(retired.length).toBe(1);
      expect(retired[0]).toMatch(/comments_count/);
      expect(retired[0]).toMatch(/selector/);

      // (d) One-shot guard suppresses repeat warnings on subsequent calls.
      await resolveAgainstTree({
        schema: {
          type: "object",
          properties: {
            other: {
              type: "string",
              "x-browx-source": { query: "another prose query" },
            },
          },
        },
        page: noPage,
        scopeTree: tree,
      });
      expect(warnCalls.length).toBe(1);
    } finally {
      console.warn = originalWarn;
      __resetExplicitNlQueryWarnedForTests();
    }
  });

  it("implicit property-name lowering is UNAFFECTED — no warn, no RETIRED partialMisses entry", async () => {
    // The implicit "property-name = query" path internally stamps
    // `{ query: <name> }` on the hint, but it carries a private marker
    // so the resolver knows it's the implicit lowering (not a
    // user-authored prose query). This test pins that the implicit path
    // still works on testid-rich pages without firing the retired-query warning.
    seq = 0;
    const tree = n("WebArea", undefined, [n("text", "title", [], { name: "title" })]);

    __resetExplicitNlQueryWarnedForTests();
    const originalWarn = console.warn;
    const warnCalls: unknown[][] = [];
    console.warn = (...args: unknown[]) => {
      warnCalls.push(args);
    };
    try {
      const out = await resolveAgainstTree({
        schema: {
          type: "object",
          properties: {
            // No x-browx-source — implicit lowering applies.
            title: { type: "string" },
          },
        },
        page: noPage,
        scopeTree: tree,
      });

      // (a) No RETIRED warn fires for the implicit path.
      const retiredWarns = warnCalls.filter((c) =>
        String(c[0] ?? "").includes("`x-browx-source.query` is RETIRED"),
      );
      expect(retiredWarns.length).toBe(0);

      // (b) No RETIRED partialMisses entry — only the implicit-name path
      //     fed the tree-scan, not an explicit user query.
      const retiredMisses = out.evidence.partialMisses.filter((m) =>
        /`x-browx-source\.query` is RETIRED/.test(m),
      );
      expect(retiredMisses.length).toBe(0);

      // (c) Implicit lowering still resolves the value.
      expect((out.data as { title: string }).title).toBe("title");
    } finally {
      console.warn = originalWarn;
      __resetExplicitNlQueryWarnedForTests();
    }
  });
});

describe("cloneSchema — caller-supplied schema must not be mutated", () => {
  it("deep-clones so applySchemaRelaxations on the clone leaves the original intact", () => {
    const orig: ExtractSchema = {
      type: "object",
      properties: {
        // @ts-expect-error — deliberately invalid
        rank: { type: "integer" },
      },
    };
    const clone = cloneSchema(orig);
    applySchemaRelaxations(clone, "", []);
    expect(clone.properties?.rank?.type).toBe("number");
    // Caller's reference unchanged.
    expect(orig.properties?.rank?.type).toBe("integer");
  });
});

describe("extract hardening — malformed schemas, non-finite numbers, empty fallbacks", () => {
  it("rejects non-finite numeric values in coerceLeaf", () => {
    expect(coerceLeaf(NaN, "number")).toBeNull();
    expect(coerceLeaf(Infinity, "number")).toBeNull();
    expect(coerceLeaf(-Infinity, "number")).toBeNull();
  });

  it("handles null/non-object/array/circular schemas without throwing", async () => {
    const refs = noPage as unknown as Parameters<typeof extract>[2];
    const circular: Record<string, unknown> = { type: "object" };
    circular.properties = { self: circular };
    for (const bad of [
      null,
      undefined,
      [],
      { type: "object", properties: [] },
      { type: "object", properties: { a: null } },
      { type: "object", properties: "bad" },
      circular,
    ]) {
      const res = await extract(noPage, emptySubstrate, refs, {
        schema: bad as Record<string, unknown>,
        testAttributes: ["data-testid"],
      });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.failure.kind).toBe("invalid-schema");
    }
  });

  it("rejects excessively nested schemas", () => {
    let cur: ExtractSchema = { type: "string" };
    for (let i = 0; i < 80; i++) cur = { type: "array", items: cur };
    expect(validateSchema(cur, "")).toMatch(/maximum depth/);
  });

  it("falls through to node.value / node.text when node.name is empty string", async () => {
    seq = 0;
    const tree = n("WebArea", undefined, [n("textbox", "", [], { testId: "amount", value: "42" })]);
    const out = await resolveAgainstTree({
      schema: { type: "object", properties: { amount: { type: "number" } } },
      page: noPage,
      scopeTree: tree,
    });
    expect(out.data).toEqual({ amount: 42 });
  });

  it("does not match '|' against synthetic delimiters in query collections", async () => {
    seq = 0;
    const tree = n("WebArea", undefined, [n("listitem", "one")]);
    const out = await resolveAgainstTree({
      schema: {
        type: "array",
        "x-browx-source": { collection: "|" },
        items: { type: "string" },
      },
      page: noPage,
      scopeTree: tree,
    });
    expect(out.data).toEqual([]);
  });

  it("returns undefined from scanTreeForBestMatch for empty or whitespace queries", () => {
    seq = 0;
    const tree = n("WebArea", undefined, [n("text", "")]);
    expect(scanTreeForBestMatch(tree, "")).toBeUndefined();
    expect(scanTreeForBestMatch(tree, "   ")).toBeUndefined();
  });

  it("does not pollute Object.prototype when schema has a __proto__ property", async () => {
    seq = 0;
    const tree = n("WebArea", undefined, [n("text", "__proto__")]);
    const out = await resolveAgainstTree({
      schema: JSON.parse('{"type":"object","properties":{"__proto__":{"type":"string"}}}'),
      page: noPage,
      scopeTree: tree,
    });
    expect(Object.getPrototypeOf(out.data)).toBe(Object.prototype);
    expect(Object.hasOwn(out.data as object, "__proto__")).toBe(true);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("caps oversized collections at 2000 items and reports the real totalCount", async () => {
    seq = 0;
    const total = 2_050;
    const items = Array.from({ length: total }, (_, i) => n("listitem", `row-${i}`));
    const tree = n("WebArea", undefined, [n("list", undefined, items)]);
    const out = await resolveAgainstTree({
      schema: {
        type: "array",
        "x-browx-source": { collection: "listitem" },
        items: { type: "string" },
      },
      page: noPage,
      scopeTree: tree,
    });
    expect(out.data as unknown[]).toHaveLength(2_000);
    expect(out.evidence.partialMisses).toContain(
      '(root): collection "listitem" matched 2050 elements; capped at 2000',
    );
  });

  it("caps oversized CSS collections and reports the real locator count", async () => {
    const total = 2_123;
    const nthCalls: number[] = [];
    const fakePage = {
      locator: () => ({
        count: async () => total,
        nth: (i: number) => {
          nthCalls.push(i);
          return {
            count: async () => 1,
            innerText: async () => `cell-${i}`,
          };
        },
      }),
    } as unknown as Page;
    const out = await resolveAgainstTree({
      schema: {
        type: "array",
        "x-browx-source": { collection: "div.row" },
        items: { type: "string" },
      },
      page: fakePage,
    });
    expect(out.data as unknown[]).toHaveLength(2_000);
    expect(nthCalls).toHaveLength(2_000);
    expect(out.evidence.partialMisses).toContain(
      '(root): collection "div.row" matched 2123 elements; capped at 2000',
    );
  });
});

describe("extract() page text", () => {
  it("hands its secrets cut to the snapshot", async () => {
    const compose = vi.fn(emptySubstrate.compose);
    const textCut = { slack: 0, mask: (s: string) => s };
    await extract(noPage, { ...emptySubstrate, compose }, {} as never, {
      schema: { type: "object", properties: { x: { type: "string" } } },
      testAttributes: [],
      textCut,
    });
    expect(compose).toHaveBeenCalledWith(expect.anything(), [], { textCut });
  });
});
