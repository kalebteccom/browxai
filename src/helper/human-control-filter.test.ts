import { describe, expect, it } from "vitest";
import type { CDPSession } from "playwright-core";
import {
  controlShown,
  dropControlEntries,
  dropControlFromRrweb,
  isShownControlTag,
  mintControlTag,
  noteTagShown,
  pruneControlHosts,
  registerShownHost,
  stripControlHosts,
  unregisterShownHost,
  withoutControlAxNodes,
} from "./human-control-filter.js";

describe("human control tags", () => {
  it("mints valid custom element names that name nothing", () => {
    const a = mintControlTag();
    expect(a).toMatch(/^[a-z][0-9a-f]{6}-[0-9a-f]{8}$/);
    expect(a).not.toBe(mintControlTag());
    expect(a).not.toMatch(/browx/);
    expect(isShownControlTag(a), "a tag counts only once it is shown").toBe(false);
    noteTagShown(a);
    expect(isShownControlTag(a.toUpperCase())).toBe(true);
  });
});

describe("serialised output", () => {
  const tag = mintControlTag();
  noteTagShown(tag);

  it("strips the empty host element and keeps a same-tag element with content", () => {
    const html =
      `<html><head></head><${tag} popover="manual"></${tag}><body>` +
      `<${tag}><p>kept</p></${tag}></body></html>`;
    expect(stripControlHosts(html)).toBe(
      `<html><head></head><body><${tag}><p>kept</p></${tag}></body></html>`,
    );
  });

  it("strips uppercase-only hosts without a lowercase match", () => {
    const upper = tag.toUpperCase();
    const html = `<div><${upper} data-x="1"></${upper}><span>ok</span></div>`;
    expect(stripControlHosts(html)).toBe(`<div><span>ok</span></div>`);
  });

  it("strips attributed and upper-case hosts and leaves longer tag names", () => {
    const upper = tag.toUpperCase();
    const html = `a<${upper} x="1"></${upper}>b<${tag}x></${tag}>c<${tag}></${tag}>d`;
    expect(stripControlHosts(html)).toBe(`ab<${tag}x></${tag}>cd`);
  });

  it("stays fast on an opening tag repeated with nothing closing it", () => {
    const html = `<!--${`<${tag} `.repeat(50_000)}`;
    const started = performance.now();
    expect(stripControlHosts(html)).toBe(html);
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it("strips hosts from a large page of alternating case", () => {
    const filler = "Aa".repeat(4_000_000);
    const started = performance.now();
    const out = stripControlHosts(`${filler}<${tag}></${tag}>${filler}`);
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(out === filler + filler).toBe(true);
  });

  it("drops only empty host entries from dom_export jsonl", () => {
    const nodes = [
      { tag: "html", depth: 0 },
      { tag, depth: 1 },
      { tag: "body", depth: 1 },
      { tag, depth: 2 },
      { tag: "p", depth: 3 },
      { tag, depth: Number.NaN },
      { tag },
    ];
    expect(dropControlEntries(nodes).map((n) => `${n.tag}@${n.depth}`)).toEqual([
      "html@0",
      "body@1",
      `${tag}@2`,
      "p@3",
      `${tag}@NaN`,
      `${tag}@undefined`,
    ]);
  });

  it("drops only empty hosts from rrweb full snapshots and added nodes", () => {
    const full = {
      type: 2,
      data: {
        node: {
          childNodes: [
            {
              tagName: "html",
              childNodes: [
                { tagName: "body" },
                { tagName: tag },
                { tagName: tag, childNodes: [{ tagName: "p" }] },
              ],
            },
          ],
        },
      },
    };
    dropControlFromRrweb(full);
    expect(full.data.node.childNodes[0]!.childNodes.map((c) => c.tagName)).toEqual(["body", tag]);
    const added = {
      type: 3,
      data: {
        source: 0,
        adds: [
          { node: { tagName: tag } },
          {
            node: {
              tagName: "div",
              childNodes: [
                { tagName: "span", childNodes: [{ tagName: tag }] },
                { tagName: tag, childNodes: [{ tagName: "p" }] },
              ],
            },
          },
          { node: { tagName: "p" } },
        ],
      },
    };
    dropControlFromRrweb(added);
    expect(added.data.adds.map((a) => a.node.tagName)).toEqual(["div", "p"]);
    const wrapped = added.data.adds[1 - 1]!.node.childNodes!;
    expect(wrapped[0]!.childNodes).toEqual([]);
    expect(wrapped[1]!.tagName).toBe(tag);
  });
});

describe("identity filters", () => {
  const tag = mintControlTag();
  const cdp = {
    send: async (_m: string, p: { backendNodeId: number }) => {
      if (p.backendNodeId === 7) return { node: { localName: tag } };
      throw new Error("no node");
    },
  } as unknown as CDPSession;
  const nodes = [
    { nodeId: "1", childIds: ["2", "3"], backendDOMNodeId: 1 },
    { nodeId: "2", childIds: [], backendDOMNodeId: 2 },
    { nodeId: "3", childIds: ["4"], backendDOMNodeId: 7 },
    { nodeId: "4", childIds: ["5"] },
    { nodeId: "5", childIds: [] },
  ];

  it("keeps every node while no host is registered", async () => {
    expect(controlShown()).toBe(false);
    expect(await withoutControlAxNodes(cdp, nodes)).toHaveLength(5);
  });

  it("drops the registered host and its subtree wherever it sits", async () => {
    registerShownHost(7, tag);
    try {
      const kept = await withoutControlAxNodes(cdp, nodes);
      expect(kept.map((n) => n.nodeId)).toEqual(["1", "2"]);
      const root = {
        children: [
          {
            localName: "html",
            children: [
              {
                localName: "body",
                children: [
                  { localName: tag, backendNodeId: 7 },
                  { localName: tag, backendNodeId: 9 },
                ],
              },
            ],
          },
        ],
      };
      pruneControlHosts(root);
      const body = root.children[0]!.children[0]!;
      expect(body.children.map((c) => c.backendNodeId)).toEqual([9]);
    } finally {
      unregisterShownHost(7, tag);
    }
    expect(controlShown()).toBe(false);
  });

  it("handles cross-renderer backendNodeId collisions with per-tag refcounts", async () => {
    const otherTag = mintControlTag();
    registerShownHost(7, tag);
    registerShownHost(7, tag);
    registerShownHost(7, otherTag);
    try {
      unregisterShownHost(7, tag);
      const otherCdp = {
        send: async (_m: string, p: { backendNodeId: number }) => {
          if (p.backendNodeId === 7) return { node: { localName: otherTag } };
          throw new Error("no node");
        },
      } as unknown as CDPSession;
      expect((await withoutControlAxNodes(cdp, nodes)).map((n) => n.nodeId)).toEqual(["1", "2"]);
      expect((await withoutControlAxNodes(otherCdp, nodes)).map((n) => n.nodeId)).toEqual([
        "1",
        "2",
      ]);

      unregisterShownHost(7, tag);
      expect(await withoutControlAxNodes(cdp, nodes)).toHaveLength(5);
      expect((await withoutControlAxNodes(otherCdp, nodes)).map((n) => n.nodeId)).toEqual([
        "1",
        "2",
      ]);
    } finally {
      unregisterShownHost(7, otherTag);
    }
    expect(controlShown()).toBe(false);
  });

  it("ignores a registered id whose node has another tag in this document", async () => {
    registerShownHost(7, "zzz-other");
    try {
      expect(await withoutControlAxNodes(cdp, nodes)).toHaveLength(5);
    } finally {
      unregisterShownHost(7, "zzz-other");
    }
  });
});
