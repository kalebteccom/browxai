// Unit tests for the shadow-piercing primitives. The CDP path is
// fakeable through a stub `CDPSession` — we feed in a synthetic
// `DOM.getDocument` payload and assert the harvester produces the right
// `ShadowTreeEntry[]` / `ClosedShadowDomEntry[]` shapes.
//
// No real Playwright / Chromium here — that lives in the keystone test.

import { describe, it, expect, vi } from "vitest";
import type { CDPSession } from "playwright-core";
import { textCutFor } from "../util/frame-cap.js";
import { SecretRegistry } from "../util/secrets.js";
import {
  collectShadowTrees,
  fetchPiercedDocument,
  harvestClosedShadowElements,
  runOpenShadowWalk,
} from "./shadow.js";

// CDP-shaped DOM node literal. Helper so tests stay readable.
interface FakeNode {
  nodeId?: number;
  backendNodeId?: number;
  nodeType?: number;
  nodeName?: string;
  localName?: string;
  attributes?: string[];
  children?: FakeNode[];
  shadowRoots?: FakeNode[];
  shadowRootType?: "open" | "closed" | "user-agent";
  contentDocument?: FakeNode;
  nodeValue?: string;
}

function el(tag: string, fields: Partial<FakeNode> = {}): FakeNode {
  return {
    nodeType: 1,
    nodeName: tag.toUpperCase(),
    localName: tag,
    backendNodeId: fields.backendNodeId ?? 0,
    attributes: fields.attributes ?? [],
    children: fields.children ?? [],
    shadowRoots: fields.shadowRoots ?? [],
    ...fields,
  };
}
function text(value: string): FakeNode {
  return { nodeType: 3, nodeValue: value };
}
function shadowRoot(mode: "open" | "closed" | "user-agent", children: FakeNode[]): FakeNode {
  return {
    nodeType: 9, // DOCUMENT_FRAGMENT_NODE equivalent for CDP shadow roots
    nodeName: "#document-fragment",
    shadowRootType: mode,
    children,
  };
}

function fakeCdp(impl: { send?: (m: string, p?: unknown) => Promise<unknown> } = {}): CDPSession {
  return {
    send: vi.fn(impl.send ?? (async () => ({}))),
  } as unknown as CDPSession;
}

describe("collectShadowTrees", () => {
  it("surfaces every non-user-agent shadow host with mode + child summaries", () => {
    const tree: FakeNode = el("html", {
      backendNodeId: 1,
      children: [
        el("my-widget", {
          backendNodeId: 10,
          shadowRoots: [
            shadowRoot("open", [
              el("div", { backendNodeId: 11, children: [text("hello")] }),
              el("span", { backendNodeId: 12 }),
            ]),
          ],
        }),
        el("vid-player", {
          backendNodeId: 20,
          shadowRoots: [shadowRoot("user-agent", [el("button", { backendNodeId: 21 })])],
        }),
        el("closed-shell", {
          backendNodeId: 30,
          shadowRoots: [
            shadowRoot("closed", [el("button", { backendNodeId: 31, children: [text("Secret")] })]),
          ],
        }),
      ],
    });
    const { entries } = collectShadowTrees(tree, {});
    expect(entries).toHaveLength(2);
    const widget = entries.find((e) => e.hostTag === "my-widget");
    const closed = entries.find((e) => e.hostTag === "closed-shell");
    expect(widget?.mode).toBe("open");
    expect(widget?.children.map((c) => c.tag)).toEqual(["div", "span"]);
    expect(widget?.children[0]?.text).toBe("hello");
    expect(closed?.mode).toBe("closed");
    expect(closed?.children[0]?.text).toBe("Secret");
    // user-agent shadow root is skipped, never surfaced as a tree.
    expect(entries.some((e) => e.hostTag === "vid-player")).toBe(false);
  });

  it("scopes the walk to a single backend id when rootBackendNodeId is given", () => {
    const inner = el("inner-widget", {
      backendNodeId: 99,
      shadowRoots: [shadowRoot("open", [el("p", { backendNodeId: 100 })])],
    });
    const tree: FakeNode = el("html", {
      backendNodeId: 1,
      children: [
        el("other-widget", {
          backendNodeId: 50,
          shadowRoots: [shadowRoot("open", [el("p", { backendNodeId: 51 })])],
        }),
        el("section", { backendNodeId: 90, children: [inner] }),
      ],
    });
    const { entries } = collectShadowTrees(tree, { rootBackendNodeId: 99 });
    expect(entries.map((e) => e.hostTag)).toEqual(["inner-widget"]);
  });

  it("honours maxHosts with a cappedAt marker", () => {
    const hosts: FakeNode[] = Array.from({ length: 10 }, (_, i) =>
      el(`host-${i}`, {
        backendNodeId: 100 + i,
        shadowRoots: [shadowRoot("open", [el("span", { backendNodeId: 200 + i })])],
      }),
    );
    const tree: FakeNode = el("html", { backendNodeId: 1, children: hosts });
    const { entries, cappedAt } = collectShadowTrees(tree, { maxHosts: 3 });
    expect(entries.length).toBe(3);
    expect(cappedAt).toBe(3);
  });
});

describe("fetchPiercedDocument", () => {
  it("returns null + warning when CDP refuses pierce", async () => {
    const cdp = fakeCdp({
      send: async () => {
        throw new Error("DOM.getDocument: pierce parameter unsupported");
      },
    });
    const r = await fetchPiercedDocument(cdp);
    expect(r.root).toBeNull();
    expect(r.closedAvailable).toBe(false);
    expect(r.warning).toContain("closed-shadow piercing unavailable");
  });

  it("returns root + closedAvailable=false when only open shadow is present", async () => {
    const root: FakeNode = el("html", {
      backendNodeId: 1,
      children: [
        el("open-widget", {
          backendNodeId: 10,
          shadowRoots: [shadowRoot("open", [el("p", { backendNodeId: 11 })])],
        }),
      ],
    });
    const cdp = fakeCdp({ send: async () => ({ root }) });
    const r = await fetchPiercedDocument(cdp);
    expect(r.closedAvailable).toBe(false);
  });
});

describe("harvestClosedShadowElements", () => {
  it("surfaces interactive + test-attr-bearing elements behind closed shadow only", async () => {
    const root: FakeNode = el("html", {
      backendNodeId: 1,
      children: [
        el("open-widget", {
          backendNodeId: 10,
          shadowRoots: [
            shadowRoot("open", [
              // Element inside OPEN shadow — must NOT appear in the
              // closed-shadow harvest (the page-side dom-walk covers it).
              el("button", {
                attributes: ["data-testid", "open-btn"],
                backendNodeId: 11,
              }),
            ]),
          ],
        }),
        el("closed-widget", {
          backendNodeId: 20,
          shadowRoots: [
            shadowRoot("closed", [
              el("button", {
                attributes: ["data-testid", "closed-btn", "aria-label", "Press me"],
                backendNodeId: 21,
              }),
              el("div", {
                attributes: ["role", "tab"],
                backendNodeId: 22,
              }),
              el("p", {
                // bare paragraph — no role / interactive tag / test attr →
                // must be skipped to keep the harvest signal-to-noise high.
                backendNodeId: 23,
              }),
            ]),
          ],
        }),
      ],
    });
    const cdp = fakeCdp({ send: async () => ({ root }) });
    const r = await harvestClosedShadowElements(cdp, ["data-testid", "data-test"], 100);
    expect(r.warning).toBeUndefined();
    expect(r.entries).toHaveLength(2);
    const btn = r.entries.find((e) => e.testId === "closed-btn");
    expect(btn?.closedShadow).toBe(true);
    expect(btn?.testIdAttr).toBe("data-testid");
    expect(btn?.name).toBe("Press me");
    expect(btn?.role).toBe("button");
    const tab = r.entries.find((e) => e.role === "tab");
    expect(tab).toBeTruthy();
    expect(tab?.closedShadow).toBe(true);
    // Open-shadow button must not leak into the closed-only harvest.
    expect(r.entries.some((e) => e.testId === "open-btn")).toBe(false);
  });

  it("finds a closed root inside an open one", async () => {
    const inner = el("closed-widget", {
      backendNodeId: 12,
      shadowRoots: [
        shadowRoot("closed", [
          el("button", { attributes: ["data-testid", "closed-btn"], backendNodeId: 13 }),
        ]),
      ],
    });
    const openButton = el("button", {
      attributes: ["data-testid", "open-btn"],
      backendNodeId: 11,
    });
    const root: FakeNode = el("html", {
      backendNodeId: 1,
      children: [
        el("app-shell", {
          backendNodeId: 10,
          shadowRoots: [shadowRoot("open", [openButton, el("main", { children: [inner] })])],
        }),
      ],
    });
    const r = await harvestClosedShadowElements(
      fakeCdp({ send: async () => ({ root }) }),
      ["data-testid"],
      100,
    );
    expect(r.entries.map((e) => e.testId)).toEqual(["closed-btn"]);
  });
});

describe("runOpenShadowWalk", () => {
  it("returns an empty list when CDP throws", async () => {
    const cdp = fakeCdp({
      send: async () => {
        throw new Error("evaluation failed");
      },
    });
    const trees = await runOpenShadowWalk(cdp, undefined, 50);
    expect(trees).toEqual([]);
  });
});

describe("shadow text over the cap is masked before it is cut", () => {
  const VALUE = "tok_0123456789abcdef";
  const secrets = new SecretRegistry();
  secrets.register({ name: "TOKEN", value: VALUE });
  const cut = textCutFor(secrets);

  it("masks closed-root child text across the 80-character cut", () => {
    const tree: FakeNode = el("html", {
      backendNodeId: 1,
      children: [
        el("closed-shell", {
          backendNodeId: 30,
          shadowRoots: [
            shadowRoot("closed", [
              el("div", {
                backendNodeId: 31,
                children: [text("a".repeat(70) + VALUE + "b".repeat(20))],
              }),
            ]),
          ],
        }),
      ],
    });
    const plain = collectShadowTrees(tree, {}).entries[0]!.children[0]!.text;
    expect(plain).toBe("a".repeat(70) + "tok_01234…");
    const masked = collectShadowTrees(tree, { textCut: cut }).entries[0]!.children[0]!.text;
    expect(masked).toBe("a".repeat(70) + "<TOKEN>" + "bb…");
  });

  it("masks a closed-shadow element name across the 120-character cut", async () => {
    const root: FakeNode = el("html", {
      backendNodeId: 1,
      children: [
        el("closed-widget", {
          backendNodeId: 20,
          shadowRoots: [
            shadowRoot("closed", [
              el("button", {
                attributes: ["aria-label", "n".repeat(110) + VALUE],
                backendNodeId: 21,
              }),
            ]),
          ],
        }),
      ],
    });
    const cdp = fakeCdp({ send: async () => ({ root }) });
    const plain = await harvestClosedShadowElements(cdp, ["data-testid"], 100);
    expect(plain.entries[0]!.name).toBe("n".repeat(110) + "tok_012345");
    const r = await harvestClosedShadowElements(cdp, ["data-testid"], 100, cut.mask);
    expect(r.entries[0]!.name).toBe("n".repeat(110) + "<TOKEN>");
  });

  it("masks open-root child text the page read past the cap", async () => {
    let expr = "";
    const cdp = fakeCdp({
      send: async (_m: string, params?: unknown) => {
        expr = (params as { expression: string }).expression;
        // What the page returns: the text cut at the read length it was given.
        const read = Number(/, (\d+)\)$/.exec(expr)![1]);
        const full = "a".repeat(70) + VALUE + "b".repeat(200);
        return {
          result: {
            value: {
              trees: [
                {
                  hostTag: "x-a",
                  mode: "open",
                  children: [{ tag: "div", childCount: 0, text: full.slice(0, read) }],
                  descendantCount: 1,
                },
              ],
            },
          },
        };
      },
    });
    const plain = await runOpenShadowWalk(cdp, undefined, 50);
    expect(expr.endsWith(", 81)")).toBe(true);
    expect(plain[0]!.children[0]!.text).toBe("a".repeat(70) + "tok_01234…");
    const trees = await runOpenShadowWalk(cdp, undefined, 50, cut);
    // The page cut its read, so the last `slack` characters of the masked read
    // are dropped (they could hold the head of a value crossing the read's end).
    const text = trees[0]!.children[0]!.text!;
    expect(text).not.toContain("tok_");
    expect(text).toBe("a".repeat(68) + "…");
  });
});
