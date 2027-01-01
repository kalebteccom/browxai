// Deterministic extraction resolution engine — resolves an `ExtractSchema`
// against a captured a11y subtree (+ optional backing Locators). Split out of
// extract.ts to keep that file under the size budget; behavior-identical, and
// the public entry points are re-exported through `./extract.js`.

import type { Locator, Page } from "playwright-core";
import { walk, type A11yNode } from "./a11y.js";
import type { RefRegistry } from "./refs.js";
import type {
  ExtractSchema,
  ExtractEvidence,
  ExtractSourceHint,
  HintWithMarker,
} from "./extract-types.js";
import { IMPLICIT_QUERY } from "./extract-types.js";
import { warnExplicitNlQueryRetired } from "./extract-warnings.js";
import { collectUnknownHintKeys } from "./extract-schema.js";
import { findInElement, uniqueElementForRef } from "./extract-element.js";
import { coerceBoolean, coerceNumber } from "./extract-coerce.js";

interface ResolveCtx {
  schema: ExtractSchema;
  path: string;
  page: Page;
  testAttributes: readonly string[];
  /** The scope's accessibility subtree. Absent when the scope is a CSS match,
   *  which has only `scopeLocator`: the page's tree must not stand in for it, or
   *  a property name would match outside the scope. */
  scopeTree?: A11yNode;
  scopeLocator?: Locator;
  /** Set when the scope is one node of the snapshot, which has a subtree and no
   *  Locator: an item of a query-matched collection, or the call's `ref`. */
  node?: NodeScope;
  refs?: RefRegistry;
  evidence: ExtractEvidence;
  requiredMisses: string[];
  /** Selectors that matched no element, each with the first field that used it. */
  unmatched: Map<string, string>;
}

interface NodeScope {
  /** The node's element, or undefined when it cannot be told apart from others.
   *  Called only for a field that needs it. */
  element: () => Promise<Locator | undefined>;
  /** What the caller can do when there is no element, for the miss. */
  fix: string;
}

const ITEM_FIX =
  "the collection matched by query and this item's element could not be told apart from others. " +
  "Use a CSS `collection`.";
const REF_FIX =
  "the element behind `ref` could not be told apart from others. " +
  "Pass `scope` with a CSS selector that matches it, in place of `ref`.";

/** One short warning per selector that matched nothing, so an empty `data` with
 *  `ok:true` says which selector to fix. Capped so a many-field schema stays small. */
const MAX_UNMATCHED_WARNINGS = 10;
/** Hard cap on items extracted from a single array collection so a broad
 *  selector (e.g. `div`) on a huge DOM cannot wedge or OOM the host. */
const MAX_COLLECTION_ITEMS = 2_000;

function noteUnmatched(ctx: ResolveCtx, selector: string): void {
  if (!ctx.unmatched.has(selector)) ctx.unmatched.set(selector, ctx.path || "(root)");
}

function unmatchedWarnings(unmatched: Map<string, string>): string[] {
  const out = [...unmatched]
    .slice(0, MAX_UNMATCHED_WARNINGS)
    .map(([selector, path]) => `selector "${selector}" matched no element (field ${path})`);
  if (unmatched.size > MAX_UNMATCHED_WARNINGS) {
    out.push(`${unmatched.size - MAX_UNMATCHED_WARNINGS} more selectors matched no element`);
  }
  return out;
}

/** Pure-ish resolution entry point. Exported for unit testing — `extract()`
 *  composes the snapshot and resolves scope, then delegates here. */
export async function resolveAgainstTree(args: {
  schema: ExtractSchema;
  page: Page;
  scopeTree?: A11yNode;
  scopeLocator?: Locator;
  /** The ref `scopeTree` is the subtree of, when the call was scoped by `ref`. */
  scopeRef?: string;
  /** Test attributes a property name is matched against in a scope with no tree. */
  testAttributes?: readonly string[];
  /** The registry the tree's refs were minted in, to find a tree node's element. */
  refs?: RefRegistry;
}): Promise<{
  data: unknown;
  evidence: ExtractEvidence;
  requiredMisses: string[];
  warnings: string[];
}> {
  const evidence: ExtractEvidence = { refsUsed: [], selectorsUsed: [], partialMisses: [] };
  const requiredMisses: string[] = [];
  const unmatched = new Map<string, string>();
  // Surface unknown `x-browx-source` keys up-front so the agent sees the
  // typo before deciding whether the silently-wrong leaf value is "good
  // enough". Pure additive diagnostic — does not change `ok` outcome.
  collectUnknownHintKeys(args.schema, "", evidence.partialMisses);
  const data = await resolveSchema({
    schema: args.schema,
    path: "",
    page: args.page,
    testAttributes: args.testAttributes ?? ["data-testid"],
    scopeTree: args.scopeTree,
    scopeLocator: args.scopeLocator,
    refs: args.refs,
    node: args.scopeRef ? nodeScope(args, args.scopeRef, REF_FIX) : undefined,
    evidence,
    requiredMisses,
    unmatched,
  });
  return { data, evidence, requiredMisses, warnings: unmatchedWarnings(unmatched) };
}

async function resolveSchema(ctx: ResolveCtx): Promise<unknown> {
  const { schema } = ctx;
  switch (schema.type) {
    case "object":
      return resolveObject(ctx);
    case "array":
      return resolveArray(ctx);
    case "string":
    case "number":
    case "boolean":
      return resolveLeaf(ctx);
  }
}

async function resolveObject(ctx: ResolveCtx): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  const props = ctx.schema.properties ?? {};
  for (const [name, subSchema] of Object.entries(props)) {
    const subPath = ctx.path ? `${ctx.path}.${name}` : name;
    // implicit query = the property name; merged with explicit hint if any.
    const childSchema: ExtractSchema = { ...subSchema };
    if (
      !childSchema["x-browx-source"]?.query &&
      !childSchema["x-browx-source"]?.selector &&
      !childSchema["x-browx-source"]?.collection
    ) {
      const hint: HintWithMarker = { ...(childSchema["x-browx-source"] ?? {}), query: name };
      // Mark the implicit-lowering case so resolveLeaf knows this query
      // came from the property name (not a user-authored prose query) and
      // skips the RETIRED-query warning. The marker is a module-private
      // Symbol — won't leak into serialised schemas.
      hint[IMPLICIT_QUERY] = true;
      childSchema["x-browx-source"] = hint;
    }
    const value = await resolveSchema({
      ...ctx,
      schema: childSchema,
      path: subPath,
    });
    if (value !== MISS) {
      Object.defineProperty(out, name, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    } else if (subSchema.default !== undefined) {
      Object.defineProperty(out, name, {
        value: subSchema.default,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  return out;
}

const MISS = Symbol.for("browxai.extract.miss");

async function resolveArray(ctx: ResolveCtx): Promise<unknown[]> {
  const hint = ctx.schema["x-browx-source"];
  if (!hint?.collection) {
    ctx.evidence.partialMisses.push(
      `${ctx.path}: array needs \`x-browx-source.collection\` ` +
        `(a CSS selector or NL query for the row container; ` +
        `each match becomes a per-row scope for \`items\`)`,
    );
    if (ctx.schema.required) ctx.requiredMisses.push(ctx.path);
    return [];
  }
  const items = ctx.schema.items!;
  // Try CSS selector first; if it doesn't match, fall back to a tree-scan
  // by query (find()-style ranking restricted to repeated containers).
  const resolved = await resolveCollection(ctx, hint.collection);
  ctx.evidence.selectorsUsed.push(hint.collection);
  if (!resolved) {
    noteNotTried(ctx, "collection", hint.collection);
    if (ctx.schema.required) ctx.requiredMisses.push(ctx.path);
    return [];
  }
  if (resolved.entries.length === 0) {
    noteUnmatched(ctx, hint.collection);
    ctx.evidence.partialMisses.push(
      `${ctx.path}: collection "${hint.collection}" matched 0 elements`,
    );
    if (ctx.schema.required) ctx.requiredMisses.push(ctx.path);
    return [];
  }
  const out: unknown[] = [];
  if (resolved.totalCount > MAX_COLLECTION_ITEMS) {
    ctx.evidence.partialMisses.push(
      `${ctx.path || "(root)"}: collection "${hint.collection}" matched ${resolved.totalCount} elements; capped at ${MAX_COLLECTION_ITEMS}`,
    );
  }
  for (let i = 0; i < resolved.entries.length; i++) {
    const entry = resolved.entries[i]!;
    const itemValue = await resolveSchema({
      ...ctx,
      schema: items,
      path: `${ctx.path}[${i}]`,
      scopeTree: entry.subTree,
      scopeLocator: entry.loc,
      node: entry.subTree && nodeScope(ctx, entry.subTree.ref, ITEM_FIX),
    });
    if (itemValue !== MISS) out.push(itemValue);
  }
  return out;
}

interface CollectionEntry {
  loc?: Locator;
  subTree?: A11yNode;
}

/** The scope of one snapshot node. Finds its element on the first call and keeps
 *  the answer. */
function nodeScope(at: { page: Page; refs?: RefRegistry }, ref: string, fix: string): NodeScope {
  let found: Promise<Locator | undefined> | undefined;
  const find = async (): Promise<Locator | undefined> =>
    at.refs && uniqueElementForRef(at.page, at.refs, ref);
  return { element: () => (found ??= find()), fix };
}

function noteNotTried(ctx: ResolveCtx, key: "selector" | "collection", css: string): void {
  ctx.evidence.partialMisses.push(
    `${ctx.path || "(root)"}: ${key} "${css}" was not tried: ${ctx.node?.fix}`,
  );
}

async function countOf(page: Page, css: string): Promise<number> {
  try {
    return await page.locator(css).count();
  } catch {
    return 0;
  }
}

/** Where a CSS selector is resolved: the scope's element, or the page when there
 *  is no scope. Undefined for a snapshot node whose element is not known. The page
 *  must not stand in for it, or the field would read the page's first match. */
async function selectorRoot(ctx: ResolveCtx): Promise<Locator | Page | undefined> {
  if (ctx.scopeLocator) return ctx.scopeLocator;
  return ctx.node ? ctx.node.element() : ctx.page;
}

/** Undefined when `collection` is a CSS selector and there is no element to
 *  resolve it in. */
async function resolveCollection(
  ctx: ResolveCtx,
  collection: string,
): Promise<{ entries: CollectionEntry[]; totalCount: number } | undefined> {
  // Try as a CSS selector first.
  const { scopeTree } = ctx;
  const root = await selectorRoot(ctx);
  // A CSS selector read as a query matches by substring ("li" fits "listitem" and
  // "list"), so one that works on the page is not handed to the tree-scan.
  if (!root && (await countOf(ctx.page, collection)) > 0) return undefined;
  try {
    const loc = root?.locator(collection);
    const count = loc ? await loc.count() : 0;
    if (loc && count > 0) {
      const entries: CollectionEntry[] = [];
      const take = Math.min(count, MAX_COLLECTION_ITEMS);
      for (let i = 0; i < take; i++) entries.push({ loc: loc.nth(i) });
      return { entries, totalCount: count };
    }
  } catch {
    /* fall through to tree-scan */
  }
  // Fallback: tree-scan for nodes matching the query (containers in repeated
  // structures pick up `context.collection`). Names resolve over the subtree;
  // a `selector` needs the item's element (`nodeScope`). Adopters needing
  // attr/prop reads inside a list should use the CSS-selector form.
  if (!scopeTree) return { entries: [], totalCount: 0 };
  const matches = scanTreeForCollection(scopeTree, collection);
  const take = Math.min(matches.length, MAX_COLLECTION_ITEMS);
  const entries: CollectionEntry[] = [];
  for (let i = 0; i < take; i++) entries.push({ subTree: matches[i]! });
  return { entries, totalCount: matches.length };
}

/** Shared a11y-tree search combinator (RFC 0004 P3 / D4). Folds `visit` over
 *  every node `walk` yields, threading an accumulator — the one traversal both
 *  `scanTreeForCollection` (accumulate all matches) and `scanTreeForBestMatch`
 *  (score and keep the best) drive, instead of two hand-rolled `for … of walk`
 *  loops. `walk` is already the shared depth-first generator; this names the fold
 *  on top of it so a third tree query reuses the same shape. */
function treeSearch<TAcc>(
  tree: A11yNode,
  initial: TAcc,
  visit: (acc: TAcc, node: A11yNode) => TAcc,
): TAcc {
  let acc = initial;
  for (const { node } of walk(tree)) acc = visit(acc, node);
  return acc;
}

/** The items of a query collection under `tree`, which is the scope and so never an
 *  item itself. A query that is the role of some node there takes the nodes of that
 *  role only: as a substring, "row" also fits "rowgroup", "rowheader" and any name
 *  with "row" in it, and each would be an extra item. */
function scanTreeForCollection(tree: A11yNode, query: string): A11yNode[] {
  const lower = query.toLowerCase();
  const byRole = treeSearch<A11yNode[]>(tree, [], (out, node) => {
    if (node !== tree && node.role.toLowerCase() === lower) out.push(node);
    return out;
  });
  if (byRole.length > 0) return byRole;
  return treeSearch<A11yNode[]>(tree, [], (out, node) => {
    if (node === tree) return out;
    const fields = [node.role, node.name ?? "", node.testId ?? ""];
    if (fields.some((f) => f.toLowerCase().includes(lower))) out.push(node);
    return out;
  });
}

async function resolveLeaf(ctx: ResolveCtx): Promise<unknown> {
  const hint = ctx.schema["x-browx-source"] ?? {};
  // 1. selector path: resolve a Locator directly within scope.
  if (hint.selector) {
    ctx.evidence.selectorsUsed.push(hint.selector);
    const root = await selectorRoot(ctx);
    if (!root) {
      noteNotTried(ctx, "selector", hint.selector);
      return missLeaf(ctx);
    }
    let loc: Locator;
    try {
      loc = root.locator(hint.selector).first();
    } catch {
      return missLeaf(ctx);
    }
    return readLeafFromLocator(ctx, loc, hint, hint.selector);
  }
  // 2. query path: tree-scan within scopeTree.
  const query = hint.query ?? "";
  // Collection-item leaf with no selector/query (e.g. `{text:true}` / `{attr}`):
  // read directly from the per-item Locator that `resolveCollection` scoped onto
  // this item, instead of treating "no selector" as a definitive miss. Without
  // this, an array whose items are `{type:string, x-browx-source:{text:true}}`
  // resolves every element to a partialMiss even though the collection matched.
  if (!query && ctx.scopeLocator) {
    return readLeafFromLocator(ctx, ctx.scopeLocator, hint);
  }
  if (!query && ctx.node) return readScopeNode(ctx, ctx.node, hint);
  if (!query) return missLeaf(ctx);
  // v0.3.3: explicit per-field `query` is RETIRED. The implicit
  // name-as-query lowering still flows through here (marked via
  // IMPLICIT_QUERY) and works fine on testid-rich pages; the prose-style
  // explicit query path is the unreliable one we're deprecating. Emit a
  // one-shot warn + a per-call partialMisses entry that names the field,
  // so the caller / authoring LLM gets a concrete signal — then fall
  // through to the existing tree-scan resolution (graceful deprecation,
  // never hard-break adopters).
  const isImplicit = (hint as HintWithMarker)[IMPLICIT_QUERY] === true;
  if (!isImplicit) {
    warnExplicitNlQueryRetired();
    ctx.evidence.partialMisses.push(
      `${ctx.path}: \`x-browx-source.query\` is RETIRED (v0.3.3) — ` +
        "the NL tree-scan ranker is unreliable for explicit per-field " +
        "queries. Use `x-browx-source.selector` (raw CSS) instead.",
    );
  }
  ctx.evidence.selectorsUsed.push(query);
  if (!ctx.scopeTree) return resolveLeafInElement(ctx, query, hint);
  const node = scanTreeForBestMatch(ctx.scopeTree, query);
  if (!node) return missLeaf(ctx);
  ctx.evidence.refsUsed.push(node.ref);
  // Without a Locator we can only read the a11y-derived text/value. The
  // overwhelming majority of deterministic extract use-cases land here —
  // it's why the tree-walk is the primary path.
  return readLeafFromNode(ctx, node, hint);
}

/** A property-name leaf whose scope is a CSS match: look inside that element. An
 *  `attr` with no match inside reads the element itself, so `{attr:"href"}`
 *  works on a collection of links. */
async function resolveLeafInElement(
  ctx: ResolveCtx,
  query: string,
  hint: ExtractSourceHint,
): Promise<unknown> {
  if (!ctx.scopeLocator) return missLeaf(ctx);
  const found = await findInElement(ctx.scopeLocator, query, ctx.testAttributes, !hint.attr);
  if (found) return readLeafFromLocator(ctx, found, hint);
  return hint.attr ? readLeafFromLocator(ctx, ctx.scopeLocator, hint) : missLeaf(ctx);
}

/** The text of a snapshot node that is itself the value, such as an item of
 *  `{collection:"listitem", items:{type:"string"}}`. Read from its element, or from
 *  the snapshot when that element cannot be told apart from others. */
async function readScopeNode(
  ctx: ResolveCtx,
  node: NodeScope,
  hint: ExtractSourceHint,
): Promise<unknown> {
  const element = await node.element();
  if (element) return readLeafFromLocator(ctx, element, hint);
  return ctx.scopeTree ? readLeafFromNode(ctx, ctx.scopeTree, hint) : missLeaf(ctx);
}

function missLeaf(ctx: ResolveCtx): unknown {
  ctx.evidence.partialMisses.push(ctx.path);
  if (ctx.schema.required) ctx.requiredMisses.push(ctx.path);
  return MISS;
}

/** Pick the best node in the tree for a `query` — exact-name wins, else
 *  testId-equals, else substring on name/testId. */
/** Relevance score of one node for a lowercased query — exact name/testId wins,
 *  then testId/name substring, role-equals, then per-token substring. */
function scoreMatch(node: A11yNode, q: string): number {
  if (!q.trim()) return 0;
  const name = (node.name ?? "").toLowerCase();
  const tid = (node.testId ?? "").toLowerCase();
  const role = node.role.toLowerCase();
  let s = 0;
  if (name === q || tid === q) s += 100;
  if (tid && tid.includes(q)) s += 30;
  if (name && name.includes(q)) s += 20;
  if (role === q) s += 5;
  for (const t of q.split(/\s+/).filter((x) => x.length >= 2)) {
    if (tid.includes(t)) s += 5;
    if (name.includes(t)) s += 3;
  }
  return s;
}

export function scanTreeForBestMatch(tree: A11yNode, query: string): A11yNode | undefined {
  const q = query.toLowerCase();
  const best = treeSearch<{ node: A11yNode; score: number } | undefined>(
    tree,
    undefined,
    (acc, node) => {
      const s = scoreMatch(node, q);
      if (s > 0 && (!acc || s > acc.score)) return { node, score: s };
      return acc;
    },
  );
  return best?.node;
}

/** `raw` as the schema's type. A value that has no reading as that type ("N/A"
 *  for a number) is a miss, so it is reported and `required` / `default` apply. */
function typedLeaf(ctx: ResolveCtx, raw: unknown): unknown {
  const value = coerceLeaf(raw, ctx.schema.type);
  return value === null ? missLeaf(ctx) : value;
}

async function readLeafFromLocator(
  ctx: ResolveCtx,
  loc: Locator,
  hint: ExtractSourceHint,
  selector?: string,
): Promise<unknown> {
  try {
    const count = await loc.count();
    if (count === 0) {
      if (selector) noteUnmatched(ctx, selector);
      return missLeaf(ctx);
    }
    if (hint.attr) {
      const v = await loc.getAttribute(hint.attr);
      if (v === null) return missLeaf(ctx);
      return typedLeaf(ctx, v);
    }
    if (hint.prop || hint.value) {
      const propName = hint.prop ?? "value";
      const v = await loc.evaluate(
        (el, p) => (el as unknown as Record<string, unknown>)[p],
        propName,
      );
      if (v === undefined || v === null) return missLeaf(ctx);
      return typedLeaf(ctx, v);
    }
    // Default: visible text.
    const text = (await loc.innerText().catch(() => "")).trim();
    if (!text) return missLeaf(ctx);
    return typedLeaf(ctx, text);
  } catch {
    return missLeaf(ctx);
  }
}

function readLeafFromNode(ctx: ResolveCtx, node: A11yNode, hint: ExtractSourceHint): unknown {
  // No live Locator; the tree-only path covers what the snapshot carries.
  if (hint.attr || hint.prop) {
    // Annotation needs a page; record the miss so the caller knows the
    // tree-walk couldn't satisfy it. (The locator path would have, given
    // an explicit selector.)
    return missLeaf(ctx);
  }
  // value-bearing nodes carry CDP-side `value` on the a11y node.
  if (hint.value && node.value !== undefined) {
    return typedLeaf(ctx, node.value);
  }
  const txt =
    [node.name, node.value, node.text].map((v) => v?.toString().trim()).find(Boolean) ?? "";
  if (!txt) return missLeaf(ctx);
  return typedLeaf(ctx, txt);
}

export function coerceLeaf(raw: unknown, type: ExtractSchema["type"]): unknown {
  switch (type) {
    case "string":
      return typeof raw === "string" ? raw : String(raw);
    case "number":
      return coerceNumber(raw);
    case "boolean":
      return coerceBoolean(raw);
    case "object":
    case "array":
      return raw;
  }
}
