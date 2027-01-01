// Keeps the in-page `await_human` control out of what the agent reads and what
// the recorder keeps.
//
// The control is one host element with a random tag (`mintControlTag`) holding
// a closed shadow root. Page JS walks cannot enter a closed root, so the readers
// filtered here are the ones that can: the CDP accessibility tree (`snapshot`,
// `find`, `text_search`, the action deltas), the CDP pierced document
// (`includeShadow:"closed"`, `shadow_trees`), and the serialisations that carry
// the empty host element (`dom_export`, `element_export`, `page_archive`, the
// rrweb stream).
//
// The CDP readers filter by node identity: the server resolves each shown
// host's backend node id through the isolated world (`registerShownHost`), and
// a node is dropped only when its id is registered and its tag is the one shown
// with it. That finds the host wherever the page moves it, and a page that
// learned the tag cannot use it to hide its own content. The serialisations have
// no node ids, so they drop only an EMPTY element carrying a tag shown now (or
// in the last few seconds, for events still in flight): the real host has no
// light children, and a page wrapping content in that tag keeps its content.

import { randomBytes } from "node:crypto";
import type { CDPSession } from "playwright-core";

/** How long a tag still counts after its prompt ended, for recorder events and
 *  exports already in flight. */
const TAG_GRACE_MS = 5_000;

const shownHosts = new Map<number, Map<string, number>>();
const shownTags = new Map<string, number>();

/** A fresh host tag: a letter, then hex, with the hyphen a custom element name
 *  needs (so `attachShadow` accepts it). Nothing in it names browxai. */
export function mintControlTag(): string {
  const b = randomBytes(8);
  return `${String.fromCharCode(97 + (b[0]! % 26))}${b.subarray(1, 4).toString("hex")}-${b.subarray(4).toString("hex")}`;
}

/** A prompt's tag is on screen from now until `noteTagHidden`. */
export function noteTagShown(tag: string): void {
  shownTags.set(tag, (shownTags.get(tag) ?? 0) + 1);
}

export function noteTagHidden(tag: string): void {
  setTimeout(() => {
    const n = (shownTags.get(tag) ?? 0) - 1;
    if (n > 0) shownTags.set(tag, n);
    else shownTags.delete(tag);
  }, TAG_GRACE_MS).unref();
}

export function registerShownHost(backendNodeId: number, tag: string): void {
  let tags = shownHosts.get(backendNodeId);
  if (!tags) {
    tags = new Map();
    shownHosts.set(backendNodeId, tags);
  }
  tags.set(tag, (tags.get(tag) ?? 0) + 1);
}

export function unregisterShownHost(backendNodeId: number, tag: string): void {
  const tags = shownHosts.get(backendNodeId);
  if (!tags) return;
  const count = tags.get(tag);
  if (count === undefined) return;
  if (count > 1) tags.set(tag, count - 1);
  else tags.delete(tag);
  if (tags.size === 0) shownHosts.delete(backendNodeId);
}

/** True when `name` is the tag of a control shown now (or just now). */
export function isShownControlTag(name: unknown): boolean {
  return typeof name === "string" && shownTags.has(name.toLowerCase());
}

/** True when any control host is registered. */
export function controlShown(): boolean {
  return shownHosts.size > 0;
}

interface AxLike {
  nodeId: string;
  childIds?: string[];
  backendDOMNodeId?: number;
}

interface DomLike {
  localName?: string;
  backendNodeId?: number;
  children?: DomLike[];
  shadowRoots?: DomLike[];
  contentDocument?: DomLike;
}

const isShownHost = (n: DomLike): boolean =>
  n.backendNodeId !== undefined &&
  typeof n.localName === "string" &&
  (shownHosts.get(n.backendNodeId)?.has(n.localName) ?? false);

/** Registered hosts that are in the document `cdp` speaks for. Backend node
 *  ids are per renderer, so each is checked against its tag there. */
async function hostsIn(cdp: CDPSession): Promise<Set<number>> {
  const ids = new Set<number>();
  for (const [backendNodeId, tags] of shownHosts) {
    try {
      const { node } = (await cdp.send("DOM.describeNode", { backendNodeId })) as {
        node: DomLike;
      };
      if (typeof node.localName === "string" && tags.has(node.localName)) ids.add(backendNodeId);
    } catch {
      // Not a node of this document.
    }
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
  const hosts = await hostsIn(cdp);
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

/** Remove shown control hosts, in place, from a CDP `DOM.getDocument` tree,
 *  wherever they sit in it. */
export function pruneControlHosts<T extends DomLike>(root: T): T {
  if (!controlShown()) return root;
  const stack: DomLike[] = [root];
  while (stack.length) {
    const n = stack.pop()!;
    if (n.children) n.children = n.children.filter((c) => !isShownHost(c));
    for (const c of n.children ?? []) stack.push(c);
    for (const c of n.shadowRoots ?? []) stack.push(c);
    if (n.contentDocument) stack.push(n.contentDocument);
  }
  return root;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Remove empty control host elements from serialised HTML. */
export function stripControlHosts(html: string): string {
  let out = html;
  for (const tag of shownTags.keys()) {
    if (!new RegExp(`<${escapeRegExp(tag)}(?!\\w)`, "i").test(out)) continue;
    out = stripEmptyElements(out, tag);
  }
  return out;
}

/** Cut every `<tag ...></tag>` out of `html`, ASCII case-insensitively. The scan
 *  never reads the same attribute text twice: page text can repeat the opening
 *  tag any number of times with no `>` after it. */
function stripEmptyElements(html: string, tag: string): string {
  const escaped = escapeRegExp(tag);
  const open = new RegExp(`<${escaped}(?!\\w)`, "gi");
  const close = new RegExp(`></${escaped}>`, "iy");
  const kept: string[] = [];
  let copied = 0;
  // cap: `open.lastIndex` moves forward on every pass
  for (let m = open.exec(html); m; m = open.exec(html)) {
    const gt = html.indexOf(">", open.lastIndex);
    if (gt < 0) break;
    open.lastIndex = gt + 1;
    close.lastIndex = gt;
    if (!close.test(html)) continue;
    kept.push(html.slice(copied, m.index));
    open.lastIndex = copied = close.lastIndex;
  }
  kept.push(html.slice(copied));
  return kept.join("");
}

/** `dom_export` jsonl entries without empty control hosts. An entry is empty
 *  when the next one is not deeper. */
export function dropControlEntries<T extends { tag?: unknown; depth?: unknown }>(nodes: T[]): T[] {
  return nodes.filter((n, i) => {
    if (!isShownControlTag(n.tag)) return true;
    if (typeof n.depth !== "number" || !Number.isFinite(n.depth)) return true;
    const next = nodes[i + 1];
    return (
      !!next &&
      typeof next.depth === "number" &&
      Number.isFinite(next.depth) &&
      next.depth > n.depth
    );
  });
}

interface RrwebNode {
  tagName?: string;
  childNodes?: RrwebNode[];
}

interface RrwebEvent {
  type?: number;
  data?: { node?: RrwebNode; source?: number; adds?: Array<{ node?: RrwebNode }> };
}

const isEmptyHost = (n: RrwebNode | undefined): boolean =>
  !!n && isShownControlTag(n.tagName) && !(n.childNodes ?? []).length;

function pruneRrwebTree(root: RrwebNode): void {
  const stack: RrwebNode[] = [root];
  while (stack.length) {
    const n = stack.pop()!;
    if (!n.childNodes) continue;
    n.childNodes = n.childNodes.filter((c) => !isEmptyHost(c));
    for (const c of n.childNodes) stack.push(c);
  }
}

/** An rrweb event without empty control hosts: pruned from a full snapshot
 *  (type 2) and from a mutation's added nodes (type 3, source 0). */
export function dropControlFromRrweb<T>(payload: T): T {
  if (!shownTags.size || !payload || typeof payload !== "object") return payload;
  const ev = payload as RrwebEvent;
  if (ev.type === 2 && ev.data?.node) {
    pruneRrwebTree(ev.data.node);
  }
  if (ev.type === 3 && ev.data?.source === 0 && Array.isArray(ev.data.adds)) {
    ev.data.adds = ev.data.adds.filter((a) => !isEmptyHost(a.node));
    for (const a of ev.data.adds) {
      if (a.node) pruneRrwebTree(a.node);
    }
  }
  return payload;
}
