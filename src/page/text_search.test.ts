import { describe, it, expect } from "vitest";
import type { A11yNode } from "./a11y.js";
import type { CDPSession } from "playwright-core";
import { searchTreeForText, textSearch, type TextSearchOptions } from "./text_search.js";
import { RefRegistry } from "./refs.js";
import type { SnapshotSubstrate } from "./snapshot-substrate.js";
import type { TextCut } from "../util/frame-cap.js";

let seq = 0;
function n(role: string, name?: string, children: A11yNode[] = []): A11yNode {
  return { ref: `e${++seq}`, role, name, children };
}

describe("searchTreeForText — pure-tree match", () => {
  it.each([
    {
      name: "finds substring matches (case-insensitive) by default",
      build: () =>
        n("WebArea", undefined, [
          n("button", "Save changes"),
          n("button", "Saved successfully"),
          n("button", "Discard"),
        ]),
      query: "save",
      exact: false,
      max: undefined,
      names: ["Save changes", "Saved successfully"],
    },
    {
      name: "respects exact mode (case-sensitive equality on trimmed name)",
      build: () =>
        n("WebArea", undefined, [
          n("text", "Engineering"),
          n("text", "engineering"),
          n("text", "Engineering and design"),
        ]),
      query: "Engineering",
      exact: true,
      max: undefined,
      names: ["Engineering"],
    },
    {
      name: "ignores nodes with empty / whitespace-only names",
      build: () =>
        n("WebArea", undefined, [n("generic", undefined), n("generic", "   "), n("text", "hit")]),
      query: "hit",
      exact: false,
      max: undefined,
      names: ["hit"],
    },
    {
      name: "walks the whole subtree, not just immediate children",
      build: () =>
        n("WebArea", undefined, [
          n("section", undefined, [n("section", undefined, [n("text", "deep target")])]),
        ]),
      query: "deep target",
      exact: true,
      max: undefined,
      names: ["deep target"],
    },
    {
      name: "respects the max cap",
      build: () =>
        n(
          "WebArea",
          undefined,
          Array.from({ length: 10 }, () => n("text", "needle")),
        ),
      query: "needle",
      exact: false,
      max: 3,
      names: ["needle", "needle", "needle"],
    },
  ])("$name", ({ build, query, exact, max, names }) => {
    seq = 0;
    const hits = searchTreeForText(build(), query, exact, max);
    expect(hits.map((h) => h.name)).toEqual(names);
  });
});

describe("textSearch — visibility probes", () => {
  it("probes in batches of the matches still wanted and keeps document order", async () => {
    const hidden = new Set([2, 3]);
    const nodes = Array.from({ length: 10 }, (_, i) => ({
      ...n("button", `hit ${i}`),
      backendDOMNodeId: i,
    }));
    const probed: number[] = [];
    let inFlight = 0;
    let peak = 0;
    const cdp = {
      send: async (method: string, params: { backendNodeId?: number; objectId?: string }) => {
        if (method === "DOM.resolveNode") {
          probed.push(params.backendNodeId!);
          peak = Math.max(peak, ++inFlight);
          await Promise.resolve();
          return { object: { objectId: String(params.backendNodeId) } };
        }
        inFlight--;
        const id = Number(params.objectId);
        return { result: { value: hidden.has(id) ? null : { x: id, y: 0, width: 1, height: 1 } } };
      },
    } as unknown as CDPSession;
    const substrate = {
      compose: async () => ({ tree: n("WebArea", undefined, nodes) }),
    } as unknown as SnapshotSubstrate;

    const out = await textSearch(
      substrate,
      new RefRegistry(),
      { text: "hit", maxMatches: 4, testAttributes: [] },
      cdp,
    );

    expect(out.matches.map((m) => m.text)).toEqual(["hit 0", "hit 1", "hit 4", "hit 5"]);
    expect(probed).toEqual([0, 1, 2, 3, 4, 5]);
    expect(peak).toBe(4);
  });
});

describe("textSearch: plain text", () => {
  const SECRET = "sk-live-12345";
  const textCut: TextCut = { mask: (s) => s.split(SECRET).join("<API_KEY>"), slack: SECRET.length };

  const search = (tree: A11yNode, opts: Partial<TextSearchOptions>, cdp?: CDPSession) =>
    textSearch(
      { compose: async () => ({ tree }) } as unknown as SnapshotSubstrate,
      new RefRegistry(),
      { text: "", testAttributes: [], ...opts },
      cdp,
    );

  const splitTree = () =>
    n("RootWebArea", "Keys", [
      n("paragraph", undefined, [n("StaticText", "Key sk-live-")]),
      n("paragraph", undefined, [n("StaticText", "12345")]),
      n("button", "Copy Key"),
    ]);

  it("withholds plain text and warns when a registered secret spans text nodes", async () => {
    for (const text of ["sk-live", "12345", "Key"]) {
      const out = await search(splitTree(), { text, textCut });
      expect(out.matches.filter((m) => m.role === "StaticText")).toEqual([]);
      expect(out.warnings.join()).toContain("plain text matches withheld");
      expect(JSON.stringify(out.matches)).not.toMatch(/sk-live|12345/);
    }
    const kept = await search(splitTree(), { text: "copy key", textCut });
    expect(kept.matches.map((m) => m.text)).toEqual(["Copy Key"]);
  });

  it("checks the whole tree when the scope holds one piece", async () => {
    const tree = splitTree();
    const out = await search(tree, { text: "sk-live", scope: tree.children[0]!.ref, textCut });
    expect(out.count).toBe(0);
    expect(out.warnings.join()).toContain("plain text matches withheld");
  });

  it("leaves the row text out of the context of other matches", async () => {
    const button = {
      ...n("button", "Copy Key"),
      context: { collection: "list", rowKey: "Key sk-live-", rowText: "Key sk-live- 12345" },
    };
    const tree = splitTree();
    tree.children.push(button);
    const out = await search(tree, { text: "copy key", textCut });
    expect(out.matches.at(-1)!.context).toEqual({ collection: "list" });
  });

  it("returns plain text without a warning when a secret sits in one node, masked", async () => {
    const tree = n("RootWebArea", "Keys", [
      n("paragraph", undefined, [n("StaticText", `Key ${SECRET} here`)]),
    ]);
    const out = await search(tree, { text: "here", textCut });
    expect(out.matches.map((m) => m.text)).toEqual(["Key <API_KEY> here"]);
    expect(out.warnings).toEqual([]);
  });

  it("masks a secret the page wrote with a zero-width character in it", async () => {
    const tree = n("RootWebArea", "Keys", [
      n("paragraph", undefined, [n("StaticText", "Key sk-live-\u200b12345 here")]),
    ]);
    const out = await search(tree, { text: "here", textCut });
    expect(out.matches.map((m) => m.text)).toEqual(["Key <API_KEY> here"]);
  });

  it("counts a heading once, and text that differs from its ancestor's too", async () => {
    const tree = n("RootWebArea", "Page", [
      n("heading", "Saved", [n("generic", undefined, [n("StaticText", "Saved")])]),
      n("paragraph", undefined, [n("StaticText", "Saved")]),
      n("button", "Saved items", [n("StaticText", "Saved")]),
    ]);
    const out = await search(tree, { text: "saved" });
    expect(out.matches.map((m) => `${m.role} ${m.text}`)).toEqual([
      "heading Saved",
      "StaticText Saved",
      "button Saved items",
      "StaticText Saved",
    ]);
  });

  /** Every node gets a rect, except the ones in `hidden`. */
  const rectsExcept = (...hidden: number[]): CDPSession =>
    ({
      send: async (method: string, params: { backendNodeId?: number; objectId?: string }) =>
        method === "DOM.resolveNode"
          ? { object: { objectId: String(params.backendNodeId) } }
          : {
              result: {
                value: hidden.includes(Number(params.objectId))
                  ? null
                  : { x: 0, y: 0, width: 1, height: 1 },
              },
            },
    }) as unknown as CDPSession;

  const savedUnder = (role: string): A11yNode => ({
    ...n(role, "Saved", [{ ...n("StaticText", "Saved"), backendDOMNodeId: 2 }]),
    backendDOMNodeId: 1,
  });

  it.each([
    { ancestor: "RootWebArea", includeHidden: false, hidden: [1], want: ["StaticText"] },
    {
      ancestor: "RootWebArea",
      includeHidden: true,
      hidden: [1],
      want: ["RootWebArea", "StaticText"],
    },
    { ancestor: "heading", includeHidden: true, hidden: [1], want: ["heading", "StaticText"] },
    { ancestor: "heading", includeHidden: true, hidden: [1, 2], want: ["heading"] },
    { ancestor: "heading", includeHidden: true, hidden: [], want: ["heading"] },
  ])(
    "$ancestor with the same text, includeHidden $includeHidden, hidden $hidden",
    async ({ ancestor, includeHidden, hidden, want }) => {
      const out = await search(
        savedUnder(ancestor),
        { text: "Saved", exact: true, includeHidden },
        rectsExcept(...hidden),
      );
      expect(out.matches.map((m) => m.role)).toEqual(want);
    },
  );
});
