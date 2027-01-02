// Stable `eN` ref scheme — the cross-snapshot coherence constraint.
//
// A ref is assigned by a *stable element key* (a hash of role + accessible name +
// structural path + testid-if-any), NOT by enumeration order. When a node persists
// across snapshots it keeps its eN; new nodes get fresh ones. This is what makes
// `tree_diff` line-stable and what lets refs from a `find()` candidate survive
// the next `snapshot()`.

import { createHash } from "node:crypto";
import { copyText, textCutFor, type TextCut } from "../util/frame-cap.js";

export interface KeyInputs {
  role: string;
  name?: string;
  /** A structural path through the a11y tree, e.g. "WebArea/main/list/listitem[2]/button". */
  path: string;
  /** Optional test-id-ish attribute value to disambiguate identical roles. */
  testId?: string;
  /** stable frame ID this node lives in. Namespaces the key so two
   *  iframes with the same internal markup don't collide on the same ref.
   *  Absent / empty means the main frame, preserving the pre-v0.5.0 hash. */
  frameId?: string;
}

/** `path` within one generation of a shared name. */
export function pathInGeneration(path: string, generation: number | undefined): string {
  return generation === undefined ? path : `${path}#${generation}`;
}

export function elementKey(inputs: KeyInputs): string {
  const raw = [
    inputs.role,
    inputs.name ?? "",
    inputs.path,
    inputs.testId ?? "",
    inputs.frameId ?? "",
  ]
    .map((s) => `${s.length}:${s}`)
    .join("|");
  // Short hash — collision-resistant within a single page session.
  return createHash("sha256").update(raw).digest("hex").slice(0, 16);
}

/** What we remember about a ref so an action can rebuild a Playwright Locator for it. */
export interface RefLocatorInputs {
  role: string;
  name?: string;
  testId?: string;
  /** Attribute *name* that yielded `testId` (e.g. "data-testid", "data-type").
   *  Locator-resolution uses it to build `[<attr>=...]` so non-standard test attributes
   *  Just Work. */
  testIdAttr?: string;
  /** Ref provenance. Drives locator routing: a11y refs use role/name locators
   *  (auto-wait + strict semantics); dom refs use the structural CSS path that
   *  built the ref (refs whose role is a bare tag like `td`/`div`/`generic`
   *  produce ambiguous role-locators that don't actually find anything). `both`
   *  means the same element was discovered by both passes — a11y-tier locators
   *  win, with cssPath available as fallback. */
  source?: "a11y" | "dom" | "both";
  /** Structural CSS path captured at DOM-walk time, e.g.
   *  `body > div:nth-child(2) > table > tbody > tr:nth-child(4) > td:nth-child(3)`.
   *  Used when role/name locators would be ambiguous. Only populated for refs
   *  whose `source` includes `dom`. */
  cssPath?: string;
  /** stable frame ID the ref was minted in. Absent / `f0` means the
   *  main frame (existing behaviour). Anything else: a child iframe — locator
   *  resolution routes through `frame.locator(...)` instead of `page.locator(...)`
   *  so subsequent actions land inside the correct frame. Same-origin and
   *  cross-origin frames work transparently through Playwright's frame API. */
  frameId?: string;
  /** The structural path through a NATIVE view hierarchy, e.g.
   *  `group/scrollable/group[2]/button`. The native counterpart of `cssPath` and
   *  kept separate from it on purpose: `cssPath` is a CSS selector a browser can
   *  execute, this is an index path a hierarchy walk re-derives. Populated only
   *  by the native engines (RFC 0008), where it is the LAST-RESORT recipe — a
   *  node carrying a testID re-resolves by testID and never by this path. */
  nativePath?: string;
  /** Set when a size cap cut the name or dropped the test id or CSS path. What is
   *  left may fit several elements, so resolution refuses more than one match
   *  where it would otherwise take the first. */
  cut?: true;
  /** Native only: other nodes carried this test id when the ref was minted. */
  sharedId?: true;
  /** Native only: the node has no test id and its role and name have fitted several
   *  nodes. The value changes each time the number of them does, see
   *  `RefRegistry.nameGenerations`. */
  sharedName?: number;
  /** Native only, on a text field without a test id: how many text fields the tree had. */
  textFields?: number;
}

/** What makes two nodes namesakes. */
export type NamedNode = Pick<KeyInputs, "role" | "name" | "frameId">;

/** Refs held before the registry starts to forget old ones. */
export const REFS_SOFT_MAX = 20_000;
/** A ref seen in any of this many latest trees is never forgotten. */
export const REFS_KEEP_TREES = 8;
/** Most mnemonic bindings held in `refByName`; older bindings are evicted
 *  so named refs cannot grow without bound or pin arbitrary refs forever. */
export const REF_MAX_NAMES = 1_000;
/** Most repeated names whose count is remembered; older ones are forgotten. */
export const REF_MAX_SHARED_NAMES = 5_000;
/** The most characters of an accessible name a ref keeps. A cut name
 *  is matched by its head, and the record is marked `cut`: two elements can share
 *  a head. The key hashes the whole name, so they are still two refs. */
export const REF_MAX_NAME_CHARS = 512;
/** A test id or a CSS path cannot be cut and still match, so a longer one is
 *  not kept, and the ref resolves by its next best input. */
export const REF_MAX_TEST_ID_CHARS = 1024;
export const REF_MAX_CSS_PATH_CHARS = 8 * 1024;

/** The head of `raw` a ref keeps, with no registered value split by the cut: the
 *  whole-value mask would miss the head of one in a later result. Undefined when
 *  no such head is left. */
function headOf(raw: string, { mask, slack }: TextCut): string | undefined {
  const safeSlack = Number.isFinite(slack) && slack >= 0 ? slack : 0;
  let end = REF_MAX_NAME_CHARS;
  // cap: `end` falls by at least 1 each pass and the loop stops at 0.
  while (end > 0) {
    const code = raw.charCodeAt(end - 1);
    if (end < raw.length && code >= 0xd800 && code <= 0xdbff) {
      end -= 1;
      if (end <= 0) return undefined;
    }
    const head = raw.slice(0, end);
    if (
      !mask ||
      mask(raw.slice(0, end + safeSlack)) === mask(head) + mask(raw.slice(end, end + safeSlack))
    )
      return copyText(head).trimEnd() || undefined;
    end -= safeSlack + 1;
  }
  return undefined;
}

/** `inputs` with every page-sized string within its cap. */
function capInputs<T extends Partial<RefLocatorInputs>>(inputs: T, cut: () => TextCut): T {
  const { name, testId, cssPath } = inputs;
  const longName = name !== undefined && name.length > REF_MAX_NAME_CHARS;
  const longId = testId !== undefined && testId.length > REF_MAX_TEST_ID_CHARS;
  const longPath = cssPath !== undefined && cssPath.length > REF_MAX_CSS_PATH_CHARS;
  if (!longName && !longId && !longPath) return inputs;
  return {
    ...inputs,
    ...(longName ? { name: headOf(name, cut()) } : {}),
    ...(longId ? { testId: undefined, testIdAttr: undefined } : {}),
    ...(longPath ? { cssPath: undefined } : {}),
    cut: true,
  };
}

export class RefRegistry {
  private refByKey = new Map<string, string>();
  private keyByRef = new Map<string, string>();
  private locatorByRef = new Map<string, RefLocatorInputs>();
  /** persistent named refs. Maps an agent-chosen mnemonic (e.g.
   *  "play_btn") to the underlying ref. Refs themselves are stable across
   *  snapshots (see elementKey()) so the name effectively pins an element
   *  identity for the whole session. */
  private refByName = new Map<string, string>();
  private counter = 0;
  /** A name several native nodes have had → how many had it last, and since when. */
  private sharedNames = new Map<
    string,
    { count: number; generation: number; frameId: string | undefined }
  >();
  private generations = 0;
  /** ref → when it was last seen, least recently seen first: the tree of any
   *  kind, and the tree that was not a `watch` sample (0 for never). */
  private seenIn = new Map<string, { tree: number; read: number }>();
  private tree = 0;
  private read = 0;
  private sampling = 0;
  private forgetListeners: Array<(ref: string) => void> = [];

  /** `secrets` is the session's registry, read when a name is cut. */
  constructor(private readonly secrets?: Parameters<typeof textCutFor>[0]) {}

  private readonly cut = (): TextCut => textCutFor(this.secrets);

  /** A new tree of the page is about to mint its refs. Past `REFS_SOFT_MAX`
   *  this forgets the refs seen longest ago, but never one from the last
   *  `REFS_KEEP_TREES` trees and never a named one. A page can rename every
   *  element on every tick, and each new name is a new ref. A sample does not
   *  age what earlier reads showed, or one `watch` would use up all of
   *  `REFS_KEEP_TREES` in half a second. */
  beginTree(): void {
    this.tree++;
    if (this.sampling === 0) this.read++;
    if (this.keyByRef.size <= REFS_SOFT_MAX) return;
    const named = new Set(this.refByName.values());
    for (const [ref, seen] of this.seenIn) {
      if (this.keyByRef.size <= REFS_SOFT_MAX || seen.tree >= this.tree - REFS_KEEP_TREES) return;
      const shown = seen.read > 0 && seen.read >= this.read - REFS_KEEP_TREES;
      if (!shown && !named.has(ref)) this.forget(ref);
    }
  }

  /** Run `read`, a tree read that is one of many samples of a page. */
  async sample<T>(read: () => Promise<T>): Promise<T> {
    this.sampling++;
    try {
      return await read();
    } finally {
      this.sampling--;
    }
  }

  /** Called with each ref the registry forgets, for a table kept beside it. */
  onForget(listener: (ref: string) => void): void {
    this.forgetListeners.push(listener);
  }

  private forget(ref: string): void {
    const key = this.keyByRef.get(ref);
    if (key !== undefined) this.refByKey.delete(key);
    this.keyByRef.delete(ref);
    this.locatorByRef.delete(ref);
    this.seenIn.delete(ref);
    for (const listener of this.forgetListeners) listener(ref);
  }

  /** Resolve (or mint) the ref for a node's stable key. */
  forKey(key: string, locator?: RefLocatorInputs): string {
    let ref = this.refByKey.get(key);
    if (!ref) {
      ref = `e${++this.counter}`;
      this.refByKey.set(key, ref);
      this.keyByRef.set(ref, key);
    }
    const read = this.sampling === 0 ? this.read : (this.seenIn.get(ref)?.read ?? 0);
    this.seenIn.delete(ref);
    this.seenIn.set(ref, { tree: this.tree, read });
    if (locator) {
      // Sticky: scrolling the other rows away does not make the id any less shared.
      const sharedId = this.locatorByRef.get(ref)?.sharedId;
      this.locatorByRef.set(
        ref,
        capInputs({ ...locator, ...(sharedId && { sharedId }) }, this.cut),
      );
    }
    return ref;
  }

  has(ref: string): boolean {
    return this.keyByRef.has(ref);
  }
  hasKey(key: string): boolean {
    return this.refByKey.has(key);
  }
  keyOf(ref: string): string | undefined {
    return this.keyByRef.get(ref);
  }
  locatorOf(ref: string): RefLocatorInputs | undefined {
    return this.locatorByRef.get(ref);
  }
  updateLocator(ref: string, locator: RefLocatorInputs): void {
    if (this.keyByRef.has(ref)) this.locatorByRef.set(ref, capInputs(locator, this.cut));
  }

  /** Count the namesakes in one whole native tree. The returned lookup gives a
   *  node's generation once its name has been shared, else undefined. A generation
   *  ends when the count changes and never comes back. A ref keyed by place and
   *  generation ends with it: once a namesake came or went, the place alone does
   *  not tell which of them stands there. A shared name that a complete tree of
   *  its frame does not show counts as zero. */
  nameGenerations(
    nodes: Iterable<NamedNode>,
    tree: { frameId: string | undefined; complete: boolean },
  ): (node: NamedNode) => number | undefined {
    const counts = new Map<string, number>();
    const keyOf = ({ role, name, frameId }: NamedNode): string =>
      elementKey({ role, name: name?.trim(), path: "", frameId });
    // The lookup is asked for the same nodes, so each is hashed once.
    const keys = new Map<NamedNode, string>();
    for (const node of nodes) {
      if (!node.name) continue;
      const key = keyOf(node);
      keys.set(node, key);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const generations = new Map<string, number>();
    for (const [key, count] of counts) {
      let seen = this.sharedNames.get(key);
      if (!seen && count < 2) continue;
      if (seen?.count !== count)
        seen = { count, generation: ++this.generations, frameId: tree.frameId };
      this.sharedNames.delete(key);
      this.sharedNames.set(key, seen);
      generations.set(key, seen.generation);
    }
    for (const [key, seen] of this.sharedNames) {
      if (tree.complete && seen.frameId === tree.frameId && !counts.has(key)) seen.count = 0;
    }
    for (const key of this.sharedNames.keys()) {
      if (this.sharedNames.size <= REF_MAX_SHARED_NAMES) break;
      this.sharedNames.delete(key);
    }
    return (node) => (node.name ? generations.get(keys.get(node) ?? keyOf(node)) : undefined);
  }

  /**
   * Merge new locator inputs into an existing ref's record. Existing richness
   * wins (a11y-discovered `name` survives); missing fields fill in from the
   * partial; `source` combines (`a11y` + `dom` → `both`). When the ref has
   * no prior locator inputs, the partial is installed wholesale provided
   * `role` is present.
   */
  augmentLocator(ref: string, added: Partial<RefLocatorInputs>): void {
    if (!this.keyByRef.has(ref)) return;
    const partial = capInputs(added, this.cut);
    const existing = this.locatorByRef.get(ref);
    if (!existing) {
      if (partial.role !== undefined) this.locatorByRef.set(ref, partial as RefLocatorInputs);
      return;
    }
    const merged: RefLocatorInputs = {
      role: existing.role,
      name: existing.name ?? partial.name,
      testId: existing.testId ?? partial.testId,
      testIdAttr: existing.testId !== undefined ? existing.testIdAttr : partial.testIdAttr,
      cssPath: existing.cssPath ?? partial.cssPath,
      source: combineSource(existing.source, partial.source),
      frameId: existing.frameId ?? partial.frameId,
      nativePath: existing.nativePath ?? partial.nativePath,
      ...((existing.cut ?? partial.cut) ? { cut: true as const } : {}),
    };
    this.locatorByRef.set(ref, merged);
  }

  // --- frame binding ---
  // The ref → Playwright `Frame` binding is NOT a registry field: it would make
  // this module — the engine-blind ref vocabulary the substrate ports name —
  // reach playwright-core. It lives in `ref-frames.ts` (`bindRefFrame` /
  // `refFrameOf`), a side table keyed on the registry instance. (RFC 0009 P1.)

  // --- named refs ---
  /** Bind a mnemonic name to a ref. Overwrites any prior binding for that name
   *  and refreshes its recency; past `REF_MAX_NAMES` the oldest binding is evicted. */
  nameRef(name: string, ref: string): void {
    if (!this.keyByRef.has(ref)) throw new Error(`name_ref: ref "${ref}" not in registry`);
    if (this.refByName.has(name)) {
      this.refByName.delete(name);
    } else if (this.refByName.size >= REF_MAX_NAMES) {
      const oldest = this.refByName.keys().next().value;
      if (oldest !== undefined) this.refByName.delete(oldest);
    }
    this.refByName.set(name, ref);
  }
  /** Resolve a name back to a ref. */
  refByNameLookup(name: string): string | undefined {
    return this.refByName.get(name);
  }
  /** List all current name → ref bindings. */
  listNames(): Array<{ name: string; ref: string }> {
    return [...this.refByName.entries()].map(([name, ref]) => ({ name, ref }));
  }

  /** Useful for tests / introspection only. */
  size(): number {
    return this.refByKey.size;
  }
}

function combineSource(
  a: RefLocatorInputs["source"] | undefined,
  b: RefLocatorInputs["source"] | undefined,
): RefLocatorInputs["source"] | undefined {
  if (!a) return b;
  if (!b) return a;
  if (a === b) return a;
  // Any mix of a11y + dom (or already-both) ⇒ both.
  return "both";
}
