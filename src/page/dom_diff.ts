// Scoped DOM diff around an action.
//
// For selection-heavy UIs (timeline editors, kanban, custom toggles) the
// state change an agent must verify — "which clip became selected" — is
// expressed only as class / `aria-*` / `data-*` / inline-style changes, not
// visible text or accessibility-tree changes that snapshot/find would catch.
// `act_and_diff` captures a structural DOM map before and after one action
// and reports exactly which elements changed which of those fields.

import type { Page } from "playwright-core";

export interface DomNode {
  tag: string;
  testId?: string;
  classes: string;
  style: string;
  attrs: Record<string, string>; // aria-* and data-* only
}
/** keyed by a structural index path from the scope root, e.g. "0/2/1". */
export type DomMap = Record<string, DomNode>;

const MAX_NODES = 3000;

// Fixed in-page snapshot — no agent JS. Walks the scope subtree, recording
// each element's class/style and only its aria-*/data-* attributes (the
// fields selection state hides in), keyed by structural index path.
//
// `page.evaluate(string)` treats the string as an *expression* (a
// `function(arg){…}` string is never called, args ignored) — so this is an
// arg-less IIFE with the scope selector interpolated as a JSON string literal.
function buildSnapScript(scopeSelector: string | null): string {
  return `(() => {
  var scopeSel = ${JSON.stringify(scopeSelector)};
  var root = scopeSel ? document.querySelector(scopeSel) : document.body;
  if (!root) return null;
  var out = {};
  var count = 0;
  function walk(el, path) {
    if (count >= ${MAX_NODES}) return;
    count++;
    var attrs = {};
    for (var i = 0; i < el.attributes.length; i++) {
      var a = el.attributes[i];
      if (a.name.indexOf('aria-') === 0 || a.name.indexOf('data-') === 0) attrs[a.name] = a.value;
    }
    out[path] = {
      tag: el.tagName.toLowerCase(),
      testId: el.getAttribute('data-testid') || undefined,
      classes: el.getAttribute('class') || '',
      style: el.getAttribute('style') || '',
      attrs: attrs,
    };
    var k = 0;
    for (var c = 0; c < el.children.length; c++) walk(el.children[c], path + '/' + (k++));
  }
  walk(root, '0');
  return out;
})()`;
}

export async function captureDomMap(page: Page, scopeSelector?: string): Promise<DomMap | null> {
  return await page.evaluate(buildSnapScript(scopeSelector ?? null));
}

export interface DomChange {
  path: string;
  tag: string;
  tagDelta?: { before: string; after: string };
  testId?: string;
  classDelta?: { added: string[]; removed: string[] };
  styleDelta?: { before: string; after: string };
  attrDelta?: Record<string, { before?: string; after?: string }>;
}
export interface DomDiff {
  changed: DomChange[];
  added: Array<{ path: string; tag: string; testId?: string }>;
  removed: Array<{ path: string; tag: string; testId?: string }>;
  counts: { changed: number; added: number; removed: number };
  note?: string;
}

function tokens(s: string): Set<string> {
  return new Set(s.split(/\s+/).filter(Boolean));
}

/** Pure structural diff of two DOM maps. Exported for unit tests. */
/** Compute the per-attribute delta between two attribute maps, or null when
 *  nothing changed. */
function attrDeltaOf(
  b: Record<string, string>,
  a: Record<string, string>,
): Record<string, { before?: string; after?: string }> | null {
  const delta: Record<string, { before?: string; after?: string }> = {};
  for (const k of new Set([...Object.keys(b), ...Object.keys(a)])) {
    const bv = Object.hasOwn(b, k) ? b[k] : undefined;
    const av = Object.hasOwn(a, k) ? a[k] : undefined;
    if (bv !== av) {
      Object.defineProperty(delta, k, {
        value: { before: bv, after: av },
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  return Object.keys(delta).length ? delta : null;
}

/** Diff one node (present before AND after) into a `DomChange`, or null when it
 *  is unchanged across tag / class / style / attribute dimensions. */
function diffNode(path: string, b: DomNode, a: DomNode): DomChange | null {
  const change: DomChange = { path, tag: a.tag, ...(a.testId ? { testId: a.testId } : {}) };
  let dirty = false;
  if (b.tag !== a.tag) {
    change.tagDelta = { before: b.tag, after: a.tag };
    dirty = true;
  }
  if (b.classes !== a.classes) {
    const bt = tokens(b.classes);
    const at = tokens(a.classes);
    change.classDelta = {
      added: [...at].filter((t) => !bt.has(t)),
      removed: [...bt].filter((t) => !at.has(t)),
    };
    dirty = true;
  }
  if (b.style !== a.style) {
    change.styleDelta = { before: b.style, after: a.style };
    dirty = true;
  }
  const attrDelta = attrDeltaOf(b.attrs, a.attrs);
  if (attrDelta) {
    change.attrDelta = attrDelta;
    dirty = true;
  }
  return dirty ? change : null;
}

export function diffDomMaps(before: DomMap | null, after: DomMap | null): DomDiff {
  const changed: DomChange[] = [];
  const added: DomDiff["added"] = [];
  const removed: DomDiff["removed"] = [];
  if (!before || !after) {
    return {
      changed,
      added,
      removed,
      counts: { changed: 0, added: 0, removed: 0 },
      note: "scope did not resolve before and/or after the action — pass a `scope` selector that exists across the transition",
    };
  }
  for (const [path, b] of Object.entries(before)) {
    const a = Object.hasOwn(after, path) ? after[path] : undefined;
    if (!a) {
      removed.push({ path, tag: b.tag, ...(b.testId ? { testId: b.testId } : {}) });
      continue;
    }
    const change = diffNode(path, b, a);
    if (change) changed.push(change);
  }
  for (const [path, a] of Object.entries(after)) {
    if (!Object.hasOwn(before, path))
      added.push({ path, tag: a.tag, ...(a.testId ? { testId: a.testId } : {}) });
  }
  return {
    changed,
    added,
    removed,
    counts: { changed: changed.length, added: added.length, removed: removed.length },
  };
}
