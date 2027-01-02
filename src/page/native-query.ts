// The native selector vocabulary and the pure matcher behind it.
//
// TIER 1 IS testID, AND NOTHING ELSE COMPETES (RFC 0008 §3). A query that names a
// testID matches on the testID alone; a query that does not is matched by label,
// then by rendered text, then by role. The tiers are ordered, and a match at a
// higher tier stops the search — so `find`'s selector hint can say which tier it
// queried and an exported step reads `~checkout-submit` rather than a pixel pair.
//
// AMBIGUITY IS A REFUSAL HERE. RFC 0009's `ElementSubstrate` doc says zero or many
// matches is a refusal, and its 2026-09-16 amendment records that web does NOT do
// that: `locatorFromInputs` narrows every tier through `.first()`, so an ambiguous
// web ref silently acts on the first match. The amendment is explicit that a
// native engine, with no legacy to preserve, refuses — and that the silent
// first-match pick is "the same mistap that got mobile-mcp rejected in the owner's
// trial". So this matcher returns ALL matches and the substrate above it refuses
// on a count other than one, naming the ref and the count.
//
// Pure: a parsed query and a composed view in, matches out. No adb, no clock.

import type { A11yNode } from "./a11y-types.js";
import { walk } from "./a11y-types.js";
import { TEXT_FIELD_ROLE, type NativeRefRecipe } from "./native-hierarchy.js";
import type { NativeScreenView } from "./native-screen.js";
import type { RefLocatorInputs } from "./refs.js";

/** Minimum view shape the matcher reads. Both phone and desktop screens satisfy it. */
export type NativeRecipeView = Pick<NativeScreenView, "root" | "recipes">;

/** One matched element: its ref in the current view, the composed node, and the
 *  recipe carrying its bounds. */
export interface NativeMatch {
  ref: string;
  node: A11yNode;
  recipe: NativeRefRecipe;
}

/** Which tier a query addressed, reported so a selector hint says what it
 *  actually queried. */
export type NativeQueryTier = "testid" | "label" | "text" | "role" | "any";

/** A parsed native selector. */
export interface NativeQuery {
  tier: NativeQueryTier;
  value: string;
  /** Set by the `role=button[name="x"]` form. */
  role?: string;
}

/** The text a double-quoted selector value stands for. `find` writes the value as
 *  a JSON string. */
export function unquoteSelectorValue(body: string): string {
  try {
    return JSON.parse(`"${body}"`) as string;
  } catch {
    return body.replace(/\\(["\\])/g, "$1");
  }
}

/** Parse the agent-facing native selector vocabulary.
 *
 *  - `~value` / `testID=value` / `id=value` — the testID tier. `~` is Appium's
 *    accessibility-id prefix and is carried because it is what a mobile-QA agent
 *    already types.
 *  - `[resource-id="x"]` / `[identifier="x"]` is the same tier, in the form `find`
 *    returns as a selector hint.
 *  - `label=value` — the accessibility label.
 *  - `text=value` — the rendered string.
 *  - `role=button[name="Save"]` — role plus label, the shape the web selector
 *    vocabulary already uses.
 *  - anything else — matched across testID, then label, then text, in that order.
 *    The bare form is a convenience and it reports the tier it landed on, so an
 *    agent can see it resolved by label when it expected a testID. */
export function parseNativeQuery(raw: string): NativeQuery {
  const s = raw.trim();
  if (s.startsWith("~")) return { tier: "testid", value: s.slice(1) };
  const attrForm = /^\[(?:identifier|resource-id)="((?:\\.|[^"\\])*)"\]$/.exec(s);
  if (attrForm) return { tier: "testid", value: unquoteSelectorValue(attrForm[1]!) };
  const roleForm = /^role=([\w-]+)(?:\[name="((?:\\.|[^"\\])*)"])?$/.exec(s);
  if (roleForm) {
    return { tier: "role", value: unquoteSelectorValue(roleForm[2] ?? ""), role: roleForm[1] };
  }
  const prefixed = /^(testID|testid|id|identifier|label|text)=(.*)$/s.exec(s);
  if (prefixed) {
    const key = prefixed[1]!.toLowerCase();
    const tier: NativeQueryTier = key === "label" ? "label" : key === "text" ? "text" : "testid";
    return { tier, value: prefixed[2]! };
  }
  return { tier: "any", value: s };
}

/** Every `(ref, node, recipe)` triple in a view, in document order. */
function entries(view: NativeRecipeView): NativeMatch[] {
  const out: NativeMatch[] = [];
  for (const { node } of walk(view.root)) {
    const recipe = view.recipes.get(node.ref);
    if (recipe) out.push({ ref: node.ref, node, recipe });
  }
  return out;
}

function eq(a: string | undefined, b: string): boolean {
  return (a ?? "").trim() === b.trim();
}

/** Whether a node still fits a recipe a size cap cut. A name is matched by the
 *  head that was kept, a test id only when it was kept. */
function fitsCutRecipe(node: A11yNode, recipe: NativeRefRecipe): boolean {
  if (!recipe.name || node.role !== recipe.role) return false;
  return (node.name ?? "").trim().startsWith(recipe.name.trim());
}

/** Match a parsed query against a composed view. Returns every match, because
 *  the count is the caller's decision and hiding it is the defect. */
export function matchNativeQuery(view: NativeRecipeView, query: NativeQuery): NativeMatch[] {
  const all = entries(view);
  switch (query.tier) {
    case "testid":
      return all.filter((m) => eq(m.node.testId, query.value));
    case "label":
      return all.filter((m) => eq(m.node.name, query.value));
    case "text":
      return all.filter((m) => eq(m.node.text, query.value) || eq(m.node.name, query.value));
    case "role":
      return all.filter(
        (m) => m.node.role === query.role && (!query.value || eq(m.node.name, query.value)),
      );
    case "any":
      return firstNonEmpty(all, query.value);
  }
}

/** The bare-string tiers, in order. The FIRST tier that matches anything wins —
 *  a string that is a real testID must never also drag in every node whose label
 *  happens to read the same. */
function firstNonEmpty(all: NativeMatch[], value: string): NativeMatch[] {
  const byTestId = all.filter((m) => eq(m.node.testId, value));
  if (byTestId.length) return byTestId;
  const byLabel = all.filter((m) => eq(m.node.name, value));
  if (byLabel.length) return byLabel;
  return all.filter((m) => eq(m.node.text, value));
}

/** The elements that carry `ref` in this view itself, for a read of something the
 *  caller just listed. An action resolves through `resolveRecipe`. */
export function matchShownRef(view: NativeRecipeView, ref: string): NativeMatch[] {
  return entries(view).filter((m) => m.ref === ref);
}

/** What to do about a ref that fits several elements. */
export const SHARED_REF_HINT =
  "Several elements have the same role and name, so this ref does not say which one is meant. " +
  "Act on `coords` instead (`find` gives each one's `bbox`), or give each element a testID of " +
  "its own in the app.";

/** The recipe of a ref whose screen is gone, rebuilt from the registry. */
export function storedRecipe(stored: RefLocatorInputs): NativeRefRecipe {
  return {
    role: stored.role,
    name: stored.name,
    testId: stored.testId,
    testIdAttr: stored.testIdAttr,
    path: stored.nativePath ?? "",
    frameId: stored.frameId,
    bounds: null,
    ...(stored.cut && { cut: true }),
    ...(stored.sharedId && { sharedId: true }),
    ...(stored.sharedName !== undefined && { sharedName: stored.sharedName }),
    ...(stored.textFields !== undefined && { textFields: stored.textFields }),
  };
}

/** Re-resolve a ref against a FRESH view, using the recipe it was minted with.
 *
 *  A testID-bearing ref re-resolves by testID and never by its path, which is the
 *  whole point of the native ref rule: the element is allowed to have moved. A
 *  ref without a testID falls back to label plus role, and then to the structural
 *  path it was minted at — that last tier is the snapshot-local case and it is
 *  honestly the weakest, which is why `snapshot` warns when an app is thin on
 *  testIDs.
 *
 *  A name that several elements have returns all of them, and the substrate refuses:
 *  a list that removes one row and loads another looks the same, so the place does
 *  not tell which was meant. Once a name has been shared, a single element with it
 *  fits only at the recipe's place, while the number of them has not changed since
 *  (`sharedName`). A name of its own is followed to another place. A control renamed
 *  in place no longer fits, except a text field, whose name on Android is often the
 *  text typed into it. That holds only while the number of text fields is the same:
 *  once one came or went, another field can stand at that place. */
export function resolveRecipe(view: NativeRecipeView, recipe: NativeRefRecipe): NativeMatch[] {
  const all = entries(view);
  if (recipe.testId) return matchTestId(all, recipe);
  const sameShare = (m: NativeMatch): boolean => m.recipe.sharedName === recipe.sharedName;
  // Every element that shares the head comes back, and the substrate refuses on
  // the count. The path is no fallback: it would pick whatever stands there now.
  if (recipe.cut) {
    const fits = all.filter((m) => fitsCutRecipe(m.node, recipe));
    return fits.length === 1 && !sameShare(fits[0]!) ? [] : fits;
  }
  const sameName = (m: NativeMatch): boolean => eq(m.node.name, recipe.name ?? "");
  const sameRole = all.filter((m) => m.node.role === recipe.role);
  const atPlace = sameRole.filter((m) => m.recipe.path === recipe.path);
  const fieldAtPlace =
    recipe.role === TEXT_FIELD_ROLE
      ? atPlace.filter((m) => m.recipe.textFields === recipe.textFields)
      : [];
  if (!recipe.name) {
    return recipe.role === TEXT_FIELD_ROLE ? fieldAtPlace : atPlace.filter(sameName);
  }

  const byName = sameRole.filter(sameName);
  if (byName.length === 1 && sameShare(byName[0]!)) {
    if (recipe.sharedName === undefined || byName[0]!.recipe.path === recipe.path) return byName;
  }
  if (byName.length > 1) return byName;
  // A single one left by name may be any of the earlier namesakes.
  return fieldAtPlace.filter((m) => !sameName(m));
}

function matchTestId(all: NativeMatch[], recipe: NativeRefRecipe): NativeMatch[] {
  const byTestId = all.filter((m) => eq(m.node.testId, recipe.testId!));
  // Role is a tie-breaker only. A testID that now matches two nodes of
  // different roles is still ambiguous, and the substrate refuses on the count.
  const narrowed = byTestId.filter((m) => m.node.role === recipe.role);
  const named = narrowed.filter((m) =>
    recipe.cut ? fitsCutRecipe(m.node, recipe) : eq(m.node.name, recipe.name ?? ""),
  );
  if (named.length) return named;
  // Rows often share one id, so whatever is left under it may be another row.
  if (recipe.sharedId) return [];
  return narrowed.length === 1 ? narrowed : byTestId;
}
