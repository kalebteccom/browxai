// Structural-context detector.
//
// Annotates A11yNode entries with `context: { collection, rowKey, column,
// rowText }` when they live inside a recognised repeated layout (semantic
// table/grid, list, feed). Detection is driven by ARIA roles — generic across
// any web app, no per-target heuristics.
//
// Detection precedence (per node):
//   1. ancestor chain contains `role=row`           → row context, column from header alignment
//   2. ancestor chain contains `role=listitem`      → list context
//   3. ancestor chain contains `role=article` whose siblings are also `role=article`
//                                                    → feed/card context
// Otherwise: no annotation (the field stays undefined).

import { clipMasked, type TextCut } from "../util/frame-cap.js";
import { walk, type A11yNode, type StructuralContext } from "./a11y.js";

/** Longest `rowKey` and `rowText`, in characters, "…" included. */
const ROW_KEY_MAX = 80;
const ROW_TEXT_MAX = 200;

/** Characters of a row's text joined before the cut when nothing is masked: past
 *  `ROW_TEXT_MAX`, with room for the whitespace that collapses. */
const ROW_TEXT_READ = 800;
/** The same window for a reader with a secrets mask, plus the mask's own slack. */
const ROW_TEXT_MASK_READ = 4096;

/** The row behind a context whose text is not the page's own: it was cut, or its
 *  whitespace was collapsed. A reader with a secrets mask masks the page's text first
 *  (`maskedContext`), since a value with a newline or two spaces in it no longer matches
 *  after the collapse. It holds the row's place in the shared list of names. The row's
 *  text is joined again when it is read, up to a bound, so a page cannot make each node
 *  keep its own copy of a long row. */
const changed = new WeakMap<StructuralContext, Row>();

const collapse = (text: string): string => text.replace(/\s+/g, " ");

/** `ctx` with `rowKey` / `rowText` masked with `cut.mask` before they are collapsed and
 *  cut. The context itself when nothing is registered or its text is the page's own. */
export function maskedContext(ctx: StructuralContext, cut: TextCut): StructuralContext {
  const { mask } = cut;
  const row = mask ? changed.get(ctx) : undefined;
  if (!mask || !row) return ctx;
  // Masked again after the collapse, for a value the page wrote with extra whitespace.
  const maskAndCollapse = (text: string): string => mask(collapse(mask(text)));
  const out: StructuralContext = { ...ctx };
  const key = rowKeyOf(row);
  if (key) out.rowKey = clipMasked(key, ROW_KEY_MAX, maskAndCollapse, { marker: "…" });
  const read = readRowText(row, ROW_TEXT_MASK_READ + cut.slack);
  if (read.text) {
    out.rowText = clipMasked(read.text, ROW_TEXT_MAX, maskAndCollapse, {
      marker: "…",
      cut: read.cut,
      slack: cut.slack,
    });
  }
  return out;
}

/** `items` with each `context` through `maskedContext`. */
export function withMaskedContexts<T extends { context?: StructuralContext }>(
  items: T[],
  cut: TextCut | undefined,
): T[] {
  if (!cut?.mask) return items;
  return items.map((it) => (it.context ? { ...it, context: maskedContext(it.context, cut) } : it));
}

const COLLECTION_ROLES = new Set(["table", "grid", "treegrid", "rowgroup", "list", "feed"]);
const ROW_ROLE = "row";
const CELL_ROLES = new Set(["cell", "gridcell", "rowheader"]);

/** One row, list item or card. Its visible names are `names[start..end)`: a
 *  subtree is a contiguous run of the depth-first walk. */
interface Row {
  collection: string;
  headers?: readonly string[];
  names: readonly string[];
  start: number;
  end: number;
  /** The key and text as shown, computed once and shared by every node in the row.
   *  `differs` is set when they are not the page's own text. */
  shown?: { rowKey?: string; rowText?: string; differs: boolean };
}

interface Cell {
  /** The row the cell is a direct child of, if its parent is one. */
  row?: Row;
  index: number;
}

/** What a node hands down to its children. */
interface Scope {
  /** The row this node itself is. */
  self?: Row;
  /** Nearest `row` / `listitem`, the node included. */
  row?: Row;
  /** Nearest `row` / `listitem` / `article`, the node included. An article
   *  counts as a row only under a `feed`. */
  card?: Row;
  inFeed: boolean;
  cell?: Cell;
  collection?: { role: string; headers?: readonly string[] };
  /** Children visited so far, which is the next child's index. */
  visited: number;
}

/**
 * Walk the tree once and tag each descendant of a recognised repeated
 * container with its structural context. Mutates nodes in place.
 *
 * Idempotent — re-running on the same tree produces the same annotations
 * (each node's `context` is overwritten with the freshly computed value).
 *
 * Linear in the number of nodes. The page decides how many nodes one row holds,
 * and this runs synchronously on every snapshot, so nothing here may walk a row
 * once per node in it.
 */
export function annotateStructuralContext(tree: A11yNode): void {
  const names: string[] = [];
  const found: Array<{ node: A11yNode; row: Row; column?: string }> = [];
  /** The scopes from the root down to the node being visited. */
  const path: Scope[] = [];
  const leaveTo = (depth: number): void => {
    // bound: `path` loses one entry per pass and holds at most `MAX_WALK_DEPTH + 1`.
    while (path.length > depth) {
      const left = path.pop()!;
      if (left.self) left.self.end = names.length;
    }
  };

  for (const { node, depth } of walk(tree)) {
    leaveTo(depth);
    const parent = path.at(-1) ?? { inFeed: false, visited: 0 };
    const own: Cell | undefined = CELL_ROLES.has(node.role)
      ? { row: parent.self, index: parent.visited }
      : undefined;
    parent.visited++;
    const scope = scopeFor(node, parent, own, names);
    path.push(scope);

    const row = parent.inFeed ? scope.card : scope.row;
    if (row) found.push({ node, row, column: columnOf(parent.cell ?? own, row) });

    const name = (node.name ?? "").trim();
    if (name) names.push(name);
  }
  leaveTo(0);

  for (const { node, row, column } of found) node.context = buildStructuralContext(row, column);
}

function scopeFor(
  node: A11yNode,
  parent: Scope,
  own: Cell | undefined,
  names: readonly string[],
): Scope {
  const isRow = node.role === ROW_ROLE || node.role === "listitem";
  const isCard = isRow || node.role === "article";
  const self: Row | undefined = isCard
    ? {
        collection: parent.collection?.role ?? `${node.role}-list`,
        headers: parent.collection?.headers,
        names,
        start: names.length,
        end: names.length,
      }
    : undefined;
  return {
    self,
    row: isRow ? self : parent.row,
    card: self ?? parent.card,
    inFeed: parent.inFeed || node.role === "feed",
    cell: own ?? parent.cell,
    collection: COLLECTION_ROLES.has(node.role)
      ? { role: node.role, headers: headersOf(node) }
      : parent.collection,
    visited: 0,
  };
}

/** Column headers of a collection root: the names in the first child row that
 *  holds `role=columnheader` cells. */
function headersOf(root: A11yNode): string[] | undefined {
  return findHeaderRow(root)
    ?.children.filter((c) => c.role === "columnheader")
    .map((c) => (c.name ?? "").trim());
}

/** The column header for a node in `row`: its cell's index among the row's
 *  children against the collection root's header list. */
function columnOf(cell: Cell | undefined, row: Row): string | undefined {
  if (!row.headers || !cell || cell.row !== row) return undefined;
  return row.headers[cell.index] || undefined;
}

function buildStructuralContext(row: Row, column: string | undefined): StructuralContext {
  const { rowKey, rowText, differs } = (row.shown ??= shownRow(row));
  const ctx: StructuralContext = { collection: row.collection };
  if (rowKey) ctx.rowKey = rowKey;
  if (column) ctx.column = column;
  if (rowText) ctx.rowText = rowText;
  if (differs) changed.set(ctx, row);
  return ctx;
}

function shownRow(row: Row): NonNullable<Row["shown"]> {
  const key = rowKeyOf(row);
  const read = readRowText(row, ROW_TEXT_READ);
  const rowText = clipMasked(read.text, ROW_TEXT_MAX, collapse, { marker: "…", cut: read.cut });
  return {
    rowKey: key && clipMasked(key, ROW_KEY_MAX, collapse, { marker: "…" }),
    rowText,
    differs: rowText !== read.text || (key?.length ?? 0) > ROW_KEY_MAX,
  };
}

/** The first non-empty name in the row. */
function rowKeyOf(row: Row): string | undefined {
  return row.start < row.end ? row.names[row.start] : undefined;
}

/** The row's names joined with spaces, their own whitespace as the page wrote it, from
 *  at most `limit` characters of them. `cut` is set when the row holds more. */
function readRowText(row: Row, limit: number): { text: string; cut: boolean } {
  const parts: string[] = [];
  let left = limit;
  let cut = false;
  // bound: `left` drops on every pass and the loop ends once it is used up.
  for (let i = row.start; i < row.end && !cut; i++) {
    const name = row.names[i]!;
    if (left > 0) parts.push(name.slice(0, left));
    cut = name.length > left;
    left -= name.length + 1;
  }
  return { text: parts.join(" "), cut };
}

function findHeaderRow(root: A11yNode): A11yNode | undefined {
  // Search at most two levels deep for a row whose children are all
  // `columnheader`s (skip nested rowgroups gracefully).
  const queue: Array<{ node: A11yNode; depth: number }> = [{ node: root, depth: 0 }];
  // bound: two levels of children under `root`, each queued once.
  for (const { node, depth } of queue) {
    if (node.role === ROW_ROLE && node.children.some((c) => c.role === "columnheader")) {
      return node;
    }
    if (depth < 2) {
      for (const c of node.children) queue.push({ node: c, depth: depth + 1 });
    }
  }
  return undefined;
}
