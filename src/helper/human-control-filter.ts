// Keeps the in-page `await_human` control out of what the agent reads and what
// the recorder keeps.
//
// The control is one host element with a random tag (`mintControlTag`), a child
// of `<html>`, holding a closed shadow root. Page JS walks cannot enter a closed
// root, so the readers that can are the ones filtered here: the CDP
// accessibility tree (`snapshot`, `find`, `text_search` and the action deltas),
// the CDP pierced document (`includeShadow:"closed"`, `shadow_trees`), the
// `dom_export` and `element_export` serialisations (the empty host element), and
// the rrweb stream (the empty host element). Every tag minted in this process is
// remembered, up to 256, so a recorder event or an export that lands after the
// prompt ended is still cleaned.

import { randomBytes } from "node:crypto";
import type { CDPSession } from "playwright-core";

const MAX_KNOWN_TAGS = 256;
const known = new Set<string>();
let shown = 0;

/** A fresh host tag: a letter, then hex, with the hyphen a custom element name
 *  needs (so `attachShadow` accepts it). Nothing in it names browxai. */
export function mintControlTag(): string {
  const b = randomBytes(8);
  const tag = `${String.fromCharCode(97 + (b[0]! % 26))}${b.subarray(1, 4).toString("hex")}-${b.subarray(4).toString("hex")}`;
  known.add(tag);
  if (known.size > MAX_KNOWN_TAGS) known.delete(known.values().next().value!);
  return tag;
}

export function isControlTag(name: unknown): boolean {
  return typeof name === "string" && known.size > 0 && known.has(name.toLowerCase());
}

/** Count of controls on screen now, across every session. The accessibility
 *  filter costs one small CDP call, paid only while this is above zero. */
export function noteControlShown(delta: 1 | -1): void {
  shown = Math.max(0, shown + delta);
}

export function controlShown(): boolean {
  return shown > 0;
}

interface AxLike {
  nodeId: string;
  childIds?: string[];
  backendDOMNodeId?: number;
}

interface DomLike {
  nodeType?: number;
  localName?: string;
  nodeName?: string;
  backendNodeId?: number;
  children?: DomLike[];
  shadowRoots?: DomLike[];
  contentDocument?: DomLike;
}

/** Backend node ids of control hosts on this page: children of `<html>` whose
 *  tag is one we minted. Two levels of `DOM.getDocument` reach them. */
async function controlHostIds(cdp: CDPSession): Promise<Set<number>> {
  const ids = new Set<number>();
  try {
    const { root } = (await cdp.send("DOM.getDocument", { depth: 2 })) as { root: DomLike };
    const html = (root.children ?? []).find((c) => c.nodeType === 1);
    for (const c of html?.children ?? []) {
      if (isControlTag(c.localName ?? c.nodeName) && c.backendNodeId !== undefined) {
        ids.add(c.backendNodeId);
      }
    }
  } catch {
    // No DOM agent right now (mid-navigation): nothing to filter by.
  }
  return ids;
}

/** `nodes` from `Accessibility.getFullAXTree` without the control's host and
 *  everything under it. */
export async function withoutControlAxNodes<T extends AxLike>(
  cdp: CDPSession,
  nodes: T[],
): Promise<T[]> {
  if (!controlShown()) return nodes;
  const hosts = await controlHostIds(cdp);
  if (!hosts.size) return nodes;
  const byId = new Map(nodes.map((n) => [n.nodeId, n]));
  const drop = new Set<string>();
  const stack = nodes
    .filter((n) => n.backendDOMNodeId !== undefined && hosts.has(n.backendDOMNodeId))
    .map((n) => n.nodeId);
  while (stack.length) {
    const id = stack.pop()!;
    if (drop.has(id)) continue;
    drop.add(id);
    for (const c of byId.get(id)?.childIds ?? []) stack.push(c);
  }
  return nodes.filter((n) => !drop.has(n.nodeId));
}

/** Remove control hosts, in place, from a CDP `DOM.getDocument` tree. */
export function pruneControlHosts<T extends DomLike>(root: T): T {
  if (!known.size) return root;
  const stack: DomLike[] = [root];
  while (stack.length) {
    const n = stack.pop()!;
    if (n.children) n.children = n.children.filter((c) => !isControlTag(c.localName));
    for (const c of n.children ?? []) stack.push(c);
    for (const c of n.shadowRoots ?? []) stack.push(c);
    if (n.contentDocument) stack.push(n.contentDocument);
  }
  return root;
}

/** Remove control host elements from serialised HTML. The host has no light
 *  children, so its open and close tags are all there is. */
export function stripControlHosts(html: string): string {
  let out = html;
  for (const tag of known) {
    if (!out.includes(`<${tag}`)) continue;
    out = out.replace(new RegExp(`<${tag}\\b[^>]*>(?:</${tag}>)?`, "gi"), "");
  }
  return out;
}

interface RrwebNode {
  tagName?: string;
  childNodes?: RrwebNode[];
}

interface RrwebEvent {
  type?: number;
  data?: { node?: RrwebNode; source?: number; adds?: Array<{ node?: RrwebNode }> };
}

/** An rrweb event without control hosts: pruned from a full snapshot (type 2)
 *  and from a mutation's added nodes (type 3, source 0). */
export function dropControlFromRrweb<T>(payload: T): T {
  if (!known.size || !payload || typeof payload !== "object") return payload;
  const ev = payload as RrwebEvent;
  if (ev.type === 2 && ev.data?.node) {
    const stack: RrwebNode[] = [ev.data.node];
    while (stack.length) {
      const n = stack.pop()!;
      if (!n.childNodes) continue;
      n.childNodes = n.childNodes.filter((c) => !isControlTag(c.tagName));
      for (const c of n.childNodes) stack.push(c);
    }
  }
  if (ev.type === 3 && ev.data?.source === 0 && Array.isArray(ev.data.adds)) {
    ev.data.adds = ev.data.adds.filter((a) => !isControlTag(a.node?.tagName));
  }
  return payload;
}
