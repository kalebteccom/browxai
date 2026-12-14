import { describe, expect, it } from "vitest";
import type { CDPSession } from "playwright-core";
import {
  controlShown,
  dropControlFromRrweb,
  isControlTag,
  mintControlTag,
  noteControlShown,
  pruneControlHosts,
  stripControlHosts,
  withoutControlAxNodes,
} from "./human-control-filter.js";

describe("human control tags", () => {
  it("mints valid custom element names that name nothing", () => {
    const a = mintControlTag();
    const b = mintControlTag();
    expect(a).toMatch(/^[a-z][0-9a-f]{6}-[0-9a-f]{8}$/);
    expect(a).not.toBe(b);
    expect(a).not.toMatch(/browx/);
    expect(isControlTag(a)).toBe(true);
    expect(isControlTag(a.toUpperCase())).toBe(true);
    expect(isControlTag("div")).toBe(false);
    expect(isControlTag(undefined)).toBe(false);
  });
});

describe("serialised output", () => {
  it("strips the host element from HTML and leaves the rest", () => {
    const tag = mintControlTag();
    const html = `<html><head></head><${tag} popover="manual"></${tag}><body><p>hi</p></body></html>`;
    expect(stripControlHosts(html)).toBe("<html><head></head><body><p>hi</p></body></html>");
  });

  it("prunes the host from a pierced CDP document", () => {
    const tag = mintControlTag();
    const root = {
      nodeType: 9,
      children: [
        {
          nodeType: 1,
          localName: "html",
          children: [
            { nodeType: 1, localName: "body", children: [] },
            { nodeType: 1, localName: tag, shadowRoots: [{ nodeType: 11, children: [] }] },
          ],
        },
      ],
    };
    pruneControlHosts(root);
    expect(root.children[0]!.children.map((c) => c.localName)).toEqual(["body"]);
  });

  it("drops the host from rrweb full snapshots and added nodes", () => {
    const tag = mintControlTag();
    const full = {
      type: 2,
      data: {
        node: {
          childNodes: [{ tagName: "html", childNodes: [{ tagName: "body" }, { tagName: tag }] }],
        },
      },
    };
    dropControlFromRrweb(full);
    expect(full.data.node.childNodes[0]!.childNodes.map((c) => c.tagName)).toEqual(["body"]);
    const added = {
      type: 3,
      data: { source: 0, adds: [{ node: { tagName: tag } }, { node: { tagName: "p" } }] },
    };
    dropControlFromRrweb(added);
    expect(added.data.adds.map((a) => a.node.tagName)).toEqual(["p"]);
  });
});

describe("accessibility tree filter", () => {
  const tag = mintControlTag();
  const cdp = {
    send: async () => ({
      root: {
        nodeType: 9,
        children: [
          {
            nodeType: 1,
            localName: "html",
            children: [
              { nodeType: 1, localName: "body", backendNodeId: 2 },
              { nodeType: 1, localName: tag, backendNodeId: 7 },
            ],
          },
        ],
      },
    }),
  } as unknown as CDPSession;
  const nodes = [
    { nodeId: "1", childIds: ["2", "3"], backendDOMNodeId: 1 },
    { nodeId: "2", childIds: [], backendDOMNodeId: 2 },
    { nodeId: "3", childIds: ["4"], backendDOMNodeId: 7 },
    { nodeId: "4", childIds: ["5"] },
    { nodeId: "5", childIds: [] },
  ];

  it("keeps every node while no control is shown", async () => {
    expect(controlShown()).toBe(false);
    expect(await withoutControlAxNodes(cdp, nodes)).toHaveLength(5);
  });

  it("drops the host and its whole subtree while one is shown", async () => {
    noteControlShown(1);
    try {
      const kept = await withoutControlAxNodes(cdp, nodes);
      expect(kept.map((n) => n.nodeId)).toEqual(["1", "2"]);
    } finally {
      noteControlShown(-1);
    }
    expect(controlShown()).toBe(false);
  });
});
