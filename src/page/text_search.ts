// `text_search` read primitive.
//
// Verification and absence checks: "is the bad value gone?" / "did 'Saved' appear?".
// Distinct from `find()` (which ranks actionable targets) — `text_search` simply
// counts matches of a text query against rendered node names, optionally scoped
// to a subtree, with structural context attached to each match.

import type { CDPSession } from "playwright-core";
import { walk, type A11yNode, type StructuralContext } from "./a11y.js";
import type { RefRegistry } from "./refs.js";
import type { SnapshotSubstrate } from "./snapshot-substrate.js";
import { visibleRect, type VisibleRect } from "./bbox.js";
import { findByRef } from "./snapshot.js";
import { isDocumentRoot, maskRowText, secretSpansRows } from "./snapshot-text.js";
import { withMaskedContexts } from "./structural.js";
import type { TextCut } from "../util/frame-cap.js";

export interface TextSearchOptions {
  text: string;
  /** Default false — substring (case-insensitive). When true, the match is
   *  case-sensitive equality on the trimmed node name. */
  exact?: boolean;
  /** Limit the search to descendants of this ref (a prior snapshot/find result). */
  scope?: string;
  /** Default false — only visible (bbox-having) matches are returned. */
  includeHidden?: boolean;
  /** Default 20; hard cap 200. */
  maxMatches?: number;
  testAttributes: string[];
  /** Secrets mask for page text a read cut (names, row context). */
  textCut?: TextCut;
}

export interface TextSearchMatch {
  ref: string;
  role: string;
  text: string;
  context?: StructuralContext;
  bbox: VisibleRect | null;
  clipped: boolean;
}

export interface TextSearchResult {
  count: number;
  matches: TextSearchMatch[];
  warnings: string[];
}

export async function textSearch(
  substrate: SnapshotSubstrate,
  refs: RefRegistry,
  opts: TextSearchOptions,
  /** Raw CDP handle for the visible-rect bbox fast path — chromium only.
   *  Off Chromium the walker mints no `backendDOMNodeId`, so this is unused and
   *  hidden/visible classification rides the bbox being null (clipped). */
  cdp?: CDPSession,
): Promise<TextSearchResult> {
  const { tree } = await substrate.compose(refs, opts.testAttributes, { textCut: opts.textCut });
  if (!tree) return { count: 0, matches: [], warnings: [] };

  const warnings: string[] = [];
  let walkRoot: A11yNode = tree;
  if (opts.scope) {
    const sub = findByRef(tree, opts.scope);
    if (sub) walkRoot = sub;
    else warnings.push(`scope=${opts.scope} not found; searching the full tree instead.`);
  }

  // The whole tree is checked, also under `scope`: a scope can hold one piece of a value.
  const mask = opts.textCut?.mask ?? undefined;
  const withheld = mask !== undefined && secretSpansRows(tree, mask);
  if (withheld) {
    warnings.push(
      "plain text matches withheld: a registered secret spans more than one text node, so a count of 0 does not show that the text is absent.",
    );
  }

  const max = Math.min(opts.maxMatches ?? 20, 200);
  const includeHidden = opts.includeHidden ?? false;
  const candidates = searchTreeForText(walkRoot, opts.text, opts.exact ?? false, max * 4, withheld);

  const matches: TextSearchMatch[] = [];
  const returned = new Map<A11yNode, TextSearchMatch>();
  const repeatsAncestor = ancestorTextCheck(walkRoot, returned);
  // A batch holds as many candidates as matches still wanted. Each adds at most
  // one, so these are the nodes a one-at-a-time loop would probe too.
  // bound: `next` grows by at least 1 per pass, up to `candidates.length`.
  for (let next = 0; next < candidates.length && matches.length < max;) {
    const batch = candidates.slice(next, next + max - matches.length);
    next += batch.length;
    const probed = await Promise.all(batch.map((n) => classifyMatch(n, includeHidden, mask, cdp)));
    probed.forEach((match, i) => {
      const node = batch[i]!;
      if (!match || repeatsAncestor(node, match)) return;
      returned.set(node, match);
      matches.push(match);
    });
  }

  const masked = withMaskedContexts(matches, opts.textCut);
  return {
    count: matches.length,
    matches: withheld ? masked.map(withoutRowText) : masked,
    warnings,
  };
}

/** Whether a `StaticText` node repeats the text of an ancestor already in `returned`, as
 *  the text under a heading or button does. Document order puts the ancestor first, and
 *  one that was not returned does not hide its text. Neither does a hidden one whose text
 *  is visible, nor a document root, whose name is the page title. Ancestors above `root`
 *  do not count. */
function ancestorTextCheck(
  root: A11yNode,
  returned: ReadonlyMap<A11yNode, TextSearchMatch>,
): (node: A11yNode, match: TextSearchMatch) => boolean {
  let parents: Map<A11yNode, A11yNode> | undefined;
  return (node, match) => {
    if (node.role !== "StaticText") return false;
    parents ??= parentMap(root);
    // bound: one step up per pass, at most `MAX_WALK_DEPTH + 1` levels.
    for (let p = parents.get(node); p; p = parents.get(p)) {
      const above = isDocumentRoot(p.role) ? undefined : returned.get(p);
      if (above?.text === match.text && (match.clipped || !above.clipped)) return true;
    }
    return false;
  };
}

function parentMap(root: A11yNode): Map<A11yNode, A11yNode> {
  const parents = new Map<A11yNode, A11yNode>();
  for (const { node } of walk(root)) {
    for (const child of node.children) parents.set(child, node);
  }
  return parents;
}

/** `match` without the row text in its context, which joins the row's text nodes. */
function withoutRowText(match: TextSearchMatch): TextSearchMatch {
  if (!match.context) return match;
  const { collection, column } = match.context;
  return { ...match, context: column === undefined ? { collection } : { collection, column } };
}

/** Resolve one candidate node to a match, applying the visible-only filter.
 *  A node only reaches here if it's in the NON-IGNORED a11y tree (display:none /
 *  aria-hidden subtrees are pruned upstream). WITH a backendDOMNodeId a null bbox
 *  means off-screen → hidden. WITHOUT one (the AX tree can omit it for inline
 *  nodes) we cannot prove off-screen, so we treat the rendered node as visible
 *  rather than silently dropping the match in the default mode. The `clipped` flag still
 *  records that the rect was indeterminate. */
async function classifyMatch(
  node: A11yNode,
  includeHidden: boolean,
  mask: ((text: string) => string) | undefined,
  cdp?: CDPSession,
): Promise<TextSearchMatch | null> {
  const bbox =
    cdp !== undefined && node.backendDOMNodeId !== undefined
      ? await visibleRect(cdp, node.backendDOMNodeId)
      : null;
  const hasBackendId = cdp !== undefined && node.backendDOMNodeId !== undefined;
  const visible = hasBackendId ? bbox !== null : true;
  if (!visible && !includeHidden) return null;
  const match: TextSearchMatch = {
    ref: node.ref,
    role: node.role,
    text: maskRowText(node.name ?? "", mask ?? ((text) => text)),
    bbox,
    clipped: !visible,
  };
  if (node.context) match.context = node.context;
  return match;
}

/**
 * Pure-tree search: walk `root` and return nodes whose `name` matches `text`.
 * Exported for unit testing.
 *
 * @param max  hard cap on the *walked* candidate count (post-filter list is
 *             capped separately at the caller's `maxMatches`).
 * @param skipStaticText  leave `StaticText` nodes out.
 */
export function searchTreeForText(
  root: A11yNode,
  text: string,
  exact: boolean,
  max: number = 200,
  skipStaticText = false,
): A11yNode[] {
  const out: A11yNode[] = [];
  const target = text;
  const targetLower = text.toLowerCase();
  for (const { node } of walk(root)) {
    if (skipStaticText && node.role === "StaticText") continue;
    const name = (node.name ?? "").trim();
    if (!name) continue;
    const hit = exact ? name === target : name.toLowerCase().includes(targetLower);
    if (hit) {
      out.push(node);
      if (out.length >= max) break;
    }
  }
  return out;
}
