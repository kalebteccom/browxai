import { describe, it, expect } from "vitest";
import type { A11yNode } from "./a11y.js";
import type { CDPSession } from "playwright-core";
import { searchTreeForText, textSearch } from "./text_search.js";
import { RefRegistry } from "./refs.js";
import type { SnapshotSubstrate } from "./snapshot-substrate.js";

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
