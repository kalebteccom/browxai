// The UiAutomator view hierarchy, parsed and composed into the `A11yNode` shape
// the snapshot / find / ref machinery already speaks. Pure: a string in, plain
// data out. No adb, no Playwright, no engine type — this module is the reason a
// native tree needs no second ref model.
//
// THE SELECTOR MODEL LIVES HERE (RFC 0008 §3). The owner's trial rejected a
// competing tool because its POSITIONAL refs misreported tapping the wrong
// element twice, and a reported tap on the wrong element is worse than a failed
// tap: it poisons the evidence the whole workflow exists to produce. So:
//
//   - `testID` (Android: the view's `resource-id`) is the only tier-1 selector.
//   - When a node carries one, `elementKey` is minted with an EMPTY `path`, so
//     identity rests on type + label + testID and the ref survives a layout
//     change that moves the node. `native-hierarchy.test.ts` moves a node two
//     levels and asserts the ref holds.
//   - Without a testID the full index path applies and the ref is snapshot-local,
//     which is the honest status of an unlabelled element.
//
// `testIdAttr` records WHICH attribute matched, so a selector hint says what it
// actually queried rather than implying a convention the app did not use.

import { createHash } from "node:crypto";
import type { A11yNode } from "./a11y-types.js";
import {
  decodeEntities,
  parseBounds,
  parseXmlAttrs,
  scanXmlTags,
  type NativeRect,
} from "./native-hierarchy-scan.js";
import { elementKey, pathInGeneration, type RefRegistry } from "./refs.js";

export { decodeEntities, parseBounds, type NativeRect };

/** One node of the raw UiAutomator tree, before any role mapping. Field names
 *  mirror the XML attributes so a reader can check them against a `uiautomator
 *  dump` without a translation table. */
export interface NativeNode {
  className: string;
  packageName: string;
  text: string;
  contentDesc: string;
  /** Placeholder text, on the dumps that report one. */
  hint?: string;
  resourceId: string;
  bounds: NativeRect | null;
  index: number;
  clickable: boolean;
  longClickable: boolean;
  checkable: boolean;
  checked: boolean;
  enabled: boolean;
  focusable: boolean;
  focused: boolean;
  scrollable: boolean;
  selected: boolean;
  password: boolean;
  children: NativeNode[];
}

/** Raised when the XML is not a hierarchy dump at all. Named so a substrate
 *  reports "the dump was malformed" rather than a parser stack trace. */
export class NativeHierarchyParseError extends Error {
  constructor(detail: string) {
    super(`native-hierarchy-malformed: ${detail}`);
    this.name = "NativeHierarchyParseError";
  }
}

// ─── XML → NativeNode ─────────────────────────────────────────────────────────

/** Hard bounds on parsed UiAutomator XML hierarchy dumps. */
export const MAX_NATIVE_HIERARCHY_NODES = 50_000;
export const MAX_NATIVE_HIERARCHY_DEPTH = 128;

/** The package qualifier the PLATFORM's own view ids carry. Not an engine name:
 *  `android:id/content` is the window chrome every app on the device shares. */
const PLATFORM_ID_NAMESPACE = "android";

function nodeFrom(a: Record<string, string>): NativeNode {
  const bool = (k: string): boolean => a[k] === "true";
  return {
    className: a["class"] ?? "",
    packageName: a["package"] ?? "",
    text: a["text"] ?? "",
    contentDesc: a["content-desc"] ?? "",
    ...(a["hint"] ? { hint: a["hint"] } : {}),
    resourceId: a["resource-id"] ?? "",
    bounds: parseBounds(a["bounds"] ?? ""),
    index: Number(a["index"] ?? "0") || 0,
    clickable: bool("clickable"),
    longClickable: bool("long-clickable"),
    checkable: bool("checkable"),
    checked: bool("checked"),
    enabled: a["enabled"] !== "false",
    focusable: bool("focusable"),
    focused: bool("focused"),
    scrollable: bool("scrollable"),
    selected: bool("selected"),
    password: bool("password"),
    children: [],
  };
}

/** Parse a `uiautomator dump` document into its root nodes.
 *
 *  A hand-written scanner rather than a dependency: the grammar UiAutomator emits
 *  is one element name with double-quoted attributes and no mixed content, no
 *  namespaces, no CDATA and no processing instructions past the header. Adding an
 *  XML library to parse it would be a supply-chain surface for ~60 lines of
 *  scanning, and browxai bundles no parser it does not need. */
export function parseHierarchy(xml: string): NativeNode[] {
  const roots: NativeNode[] = [];
  const stack: NativeNode[] = [];
  let seenHierarchy = false;
  let nodeCount = 0;
  scanXmlTags(xml, ({ name, body, closing, selfClose }) => {
    if (name === "hierarchy") {
      seenHierarchy = true;
      return;
    }
    if (name !== "node") return;
    if (closing) {
      stack.pop();
      return;
    }
    nodeCount += 1;
    if (nodeCount > MAX_NATIVE_HIERARCHY_NODES) {
      throw new NativeHierarchyParseError(
        `node count exceeds maximum (${MAX_NATIVE_HIERARCHY_NODES})`,
      );
    }
    if (!selfClose && stack.length >= MAX_NATIVE_HIERARCHY_DEPTH) {
      throw new NativeHierarchyParseError(
        `nesting depth exceeds maximum (${MAX_NATIVE_HIERARCHY_DEPTH})`,
      );
    }
    const node = nodeFrom(parseXmlAttrs(body));
    const parent = stack[stack.length - 1];
    if (parent) parent.children.push(node);
    else roots.push(node);
    if (!selfClose) stack.push(node);
  });
  if (!seenHierarchy) {
    throw new NativeHierarchyParseError("no <hierarchy> element in the dump");
  }
  return roots;
}

// ─── NativeNode → A11yNode ────────────────────────────────────────────────────

/** Android widget class → the role vocabulary `snapshot` already emits. Keyed on
 *  the SHORT class name so a vendor subclass (`androidx.appcompat.widget.
 *  AppCompatButton`) maps like its base. */
const ROLE_BY_CLASS: Record<string, string> = {
  Button: "button",
  ImageButton: "button",
  AppCompatButton: "button",
  EditText: "textbox",
  AppCompatEditText: "textbox",
  TextView: "text",
  AppCompatTextView: "text",
  ImageView: "img",
  AppCompatImageView: "img",
  CheckBox: "checkbox",
  RadioButton: "radio",
  Switch: "switch",
  SwitchCompat: "switch",
  ToggleButton: "switch",
  SeekBar: "slider",
  ProgressBar: "progressbar",
  ScrollView: "scrollable",
  HorizontalScrollView: "scrollable",
  RecyclerView: "list",
  ListView: "list",
  GridView: "grid",
  ViewPager: "tablist",
  TabWidget: "tablist",
  WebView: "document",
  Spinner: "combobox",
};

/** The role of an editable text field, whose name can be the text typed into it. */
export const TEXT_FIELD_ROLE = "textbox";

/** Optional context for role mapping heuristics that depend on tree position. */
export interface RoleForOptions {
  /** True for a top-level window root from the hierarchy dump. */
  isRoot?: boolean;
  /** Package name of the app under test; a root from another package maps to `dialog`. */
  appPackage?: string;
}

/** The role for one node.
 *
 *  Class alone is not enough on React Native. RN renders `Pressable` /
 *  `TouchableOpacity` as a bare `android.view.ViewGroup` with `clickable="true"`
 *  - no Button class anywhere - so a class-only mapping would report the app's
 *  entire tap surface as `group` and `find` would rank real buttons below inert
 *  containers. Clickability is therefore consulted before the generic fallbacks,
 *  which is also how TalkBack decides to announce a view as a button.
 *
 *  Dialog heuristics: a node whose resource id ends in `/parentPanel` (Android's
 *  AlertDialog layout container) maps to `alertdialog`, and a top-level window
 *  root whose package differs from the app under test maps to `dialog`. */
export function roleFor(node: NativeNode, opts: RoleForOptions = {}): string {
  if (node.resourceId.trim().endsWith("/parentPanel")) return "alertdialog";
  if (opts.isRoot && opts.appPackage && node.packageName && node.packageName !== opts.appPackage) {
    return "dialog";
  }
  const short = node.className.split(".").pop() ?? "";
  const mapped = ROLE_BY_CLASS[short];
  if (mapped) return mapped;
  if (node.checkable) return "checkbox";
  if (node.clickable) return "button";
  if (node.scrollable) return "scrollable";
  if (short.endsWith("Layout") || short === "ViewGroup") return "group";
  return "generic";
}

/** The accessible name. `content-desc` is RN's `accessibilityLabel` and wins,
 *  because it is what the app AUTHOR chose to call the element; `text` is the
 *  rendered string and is the fallback. A password field's `text` is never used
 *  as a name — it is the typed value, and on Android it arrives as literal dots
 *  or, worse, as the characters themselves. */
export function nameFor(node: NativeNode): string | undefined {
  const desc = node.contentDesc.trim();
  if (desc) return desc;
  if (node.password) return undefined;
  const text = node.text.trim();
  return text || undefined;
}

/** The testID, and the attribute that yielded it.
 *
 *  On React Native 0.81 Android, `testID` surfaces as the view's `resource-id`,
 *  fully qualified as `<package>:id/<testID>`. The qualifier is stripped so the
 *  agent sees the string the app author wrote. A framework-assigned id
 *  (`android:id/content`, `…:id/decor_content_parent`) is NOT a testID: it is the
 *  platform's own furniture, it is identical on every screen of every app, and
 *  treating it as tier-1 identity would anchor refs to the window chrome. Those
 *  are excluded by package. */
export function testIdFor(node: NativeNode): { testId: string; testIdAttr: string } | undefined {
  const raw = node.resourceId.trim();
  if (!raw) return undefined;
  const slash = raw.indexOf("/");
  const qualifier = slash === -1 ? "" : raw.slice(0, slash).replace(/:id$/, "");
  const id = slash === -1 ? raw : raw.slice(slash + 1);
  if (!id) return undefined;
  if (qualifier === PLATFORM_ID_NAMESPACE) return undefined;
  return { testId: id, testIdAttr: "resource-id" };
}

interface SiblingRoleCounts {
  totals: Map<string, number>;
  seen: Map<string, number>;
}

function countSiblingRoles(
  children: readonly NativeNode[],
  roleOpts: RoleForOptions,
): SiblingRoleCounts {
  const totals = new Map<string, number>();
  for (const child of children) {
    const role = roleFor(child, roleOpts);
    totals.set(role, (totals.get(role) ?? 0) + 1);
  }
  return { totals, seen: new Map<string, number>() };
}

function nextRoleSegment(role: string, counts: SiblingRoleCounts): string {
  const total = counts.totals.get(role) ?? 1;
  if (total <= 1) return role;
  const idx = (counts.seen.get(role) ?? 0) + 1;
  counts.seen.set(role, idx);
  return `${role}[${idx}]`;
}

/** Options for one compose pass. `frameId` namespaces refs per window so two
 *  windows with identical markup do not collide, exactly as it does for iframes. */
export interface NativeComposeOptions {
  /** The window / webview this tree belongs to. */
  frameId?: string;
  /** Package name of the app under test, for classifying foreign-package window roots as `dialog`. */
  appPackage?: string;
  /** Drop nodes with no name, no testID and no tappability. A UiAutomator dump of
   *  a real screen is roughly two-thirds layout containers; keeping them makes the
   *  snapshot large and the ranking noisy. Off for the hierarchy keyframe, which
   *  is evidence and must be complete. */
  prune?: boolean;
}

/** What a node is addressable BY, carried alongside the tree so the element
 *  substrate can re-resolve a ref against a fresh dump without re-deriving it. */
export interface NativeRefRecipe {
  role: string;
  name?: string;
  testId?: string;
  testIdAttr?: string;
  /** The structural path, always recorded even when identity does not rest on
   *  it — a refusal that says "the testID matched nothing, and the path it was
   *  minted at now holds a different element" is a better report than either
   *  fact alone. */
  path: string;
  frameId?: string;
  bounds: NativeRect | null;
  /** Set on a recipe rebuilt from a registry record a size cap cut: `name` is
   *  then the head of the element's name, and a long test id is missing. */
  cut?: true;
  /** Set when other nodes carried the same test id when the ref was minted, so
   *  the id alone does not say which element was meant. */
  sharedId?: true;
  /** Set when the node has no test id and its role and name have fitted several
   *  nodes: the generation of that name when this recipe was made. */
  sharedName?: number;
  /** Set on a text field without a test id: how many text fields the whole tree had.
   *  After another count, a field at the same place may be another one. */
  textFields?: number;
  /** True when the underlying UiAutomator node carries `password="true"`. */
  password?: boolean;
}

/** The composed native tree plus the per-ref recipes. */
export interface NativeTree {
  root: A11yNode;
  /** ref id → how to find it again. */
  recipes: Map<string, NativeRefRecipe>;
}

/** Whether a node is worth showing an agent: it says something, it is
 *  identified, or it can be acted on. */
function interesting(node: NativeNode): boolean {
  return (
    Boolean(nameFor(node) ?? testIdFor(node)) ||
    node.clickable ||
    node.checkable ||
    node.scrollable ||
    node.focusable
  );
}

/** Mint the stable key for one native node.
 *
 *  THE NATIVE RULE (RFC 0008 §3): a node with a testID passes an EMPTY path, so
 *  its identity is type + label + testID and it survives being moved. A node
 *  without one passes the full path and its ref is snapshot-local. Both go
 *  through the SAME `elementKey` as every web ref — there is no second ref
 *  model, which is the whole point. */
export function nativeElementKey(recipe: NativeRefRecipe): string {
  return elementKey({
    role: recipe.role,
    name: recipe.name,
    // A field without a name has only its place, which another field can take.
    path: recipe.testId
      ? ""
      : pathInGeneration(recipe.path, recipe.name ? recipe.sharedName : recipe.textFields),
    testId: recipe.testId,
    frameId: recipe.frameId,
  });
}

interface BuildNodeContext {
  role: string;
  segment: string;
  parentPath: string;
  childrenAreWindowRoots: boolean;
}

/** Compose a parsed hierarchy into the `A11yNode` tree `snapshot` / `find` read,
 *  minting refs through the session's registry. */
export function composeNativeTree(
  roots: NativeNode[],
  refs: RefRegistry,
  opts: NativeComposeOptions = {},
): NativeTree {
  const composed: Array<{ out: A11yNode; recipe: NativeRefRecipe }> = [];
  const syntheticWrapper = roots.length !== 1;
  const sharedIds = repeatedTestIds(roots, (node) => testIdFor(node)?.testId);
  const build = (node: NativeNode, bctx: BuildNodeContext): A11yNode => {
    const { role, segment, parentPath, childrenAreWindowRoots } = bctx;
    const path = parentPath ? `${parentPath}/${segment}` : segment;
    const name = nameFor(node);
    const tid = testIdFor(node);
    const shared = tid && sharedIds.has(tid.testId) ? { sharedId: true as const } : {};
    const recipe: NativeRefRecipe = {
      ...shared,
      role,
      name,
      testId: tid?.testId,
      testIdAttr: tid?.testIdAttr,
      path,
      frameId: opts.frameId,
      bounds: node.bounds,
      ...(node.password ? { password: true } : {}),
    };
    const children: A11yNode[] = [];
    const out: A11yNode = { ref: "", role, children };
    composed.push({ out, recipe });
    const childRoleOpts: RoleForOptions = {
      isRoot: childrenAreWindowRoots,
      appPackage: opts.appPackage,
    };
    const childCounts = countSiblingRoles(node.children, childRoleOpts);
    for (const c of node.children) {
      const childRole = roleFor(c, childRoleOpts);
      const childSeg = nextRoleSegment(childRole, childCounts);
      if (!opts.prune || subtreeInteresting(c)) {
        children.push(
          build(c, {
            role: childRole,
            segment: childSeg,
            parentPath: path,
            childrenAreWindowRoots: false,
          }),
        );
      }
    }
    return decorate(out, node, recipe);
  };
  const top = syntheticWrapper ? synthesiseRoot(roots) : roots[0]!;
  const topRole = roleFor(top, { isRoot: !syntheticWrapper, appPackage: opts.appPackage });
  const root = build(top, {
    role: topRole,
    segment: topRole,
    parentPath: "",
    childrenAreWindowRoots: syntheticWrapper,
  });
  const recipes = mintRefs(composed, refs, {
    frameId: opts.frameId,
    complete: true,
    // Counted before pruning, so a pruned and a full tree of one screen agree.
    textFields: countTextFields(roots),
  });
  return { root, recipes };
}

function countTextFields(nodes: readonly NativeNode[]): number {
  return nodes.reduce(
    (count, node) =>
      count + (roleFor(node) === TEXT_FIELD_ROLE ? 1 : 0) + countTextFields(node.children),
    0,
  );
}

/** The test ids more than one node carries. */
export function repeatedTestIds<T extends { children: T[] }>(
  roots: readonly T[],
  testIdOf: (node: T) => string | undefined,
): Set<string> {
  const seen = new Set<string>();
  const repeated = new Set<string>();
  const visit = (node: T): void => {
    const id = testIdOf(node);
    if (id) (seen.has(id) ? repeated : seen).add(id);
    node.children.forEach(visit);
  };
  roots.forEach(visit);
  return repeated;
}

/** Give each composed node its ref, in document order, and return the recipes by
 *  ref. This runs after the walk because a key depends on how many nodes share the
 *  node's name. `tree` says which frame was walked and whether all of it was, and
 *  how many text fields it has when `composed` can leave some out. */
export function mintRefs(
  composed: ReadonlyArray<{ out: A11yNode; recipe: NativeRefRecipe }>,
  refs: RefRegistry,
  tree: Parameters<RefRegistry["nameGenerations"]>[1] & { textFields?: number },
): Map<string, NativeRefRecipe> {
  const recipes = new Map<string, NativeRefRecipe>();
  const generationOf = refs.nameGenerations(
    composed.map((c) => c.recipe),
    tree,
  );
  const textFields =
    tree.textFields ?? composed.filter((c) => c.recipe.role === TEXT_FIELD_ROLE).length;
  for (const { out, recipe } of composed) {
    if (recipe.role === TEXT_FIELD_ROLE && !recipe.testId) recipe.textFields = textFields;
    const generation = recipe.testId ? undefined : generationOf(recipe);
    if (generation !== undefined) recipe.sharedName = generation;
    const { role, name, testId, testIdAttr, path, frameId, sharedId, sharedName } = recipe;
    out.ref = refs.forKey(nativeElementKey(recipe), {
      role,
      name,
      testId,
      testIdAttr,
      source: "a11y",
      nativePath: path,
      frameId,
      ...(sharedId && { sharedId }),
      ...(sharedName !== undefined && { sharedName }),
      ...(recipe.textFields !== undefined && { textFields: recipe.textFields }),
    });
    recipes.set(out.ref, recipe);
  }
  return recipes;
}

/** Copy the state flags and the rendered text off a native node onto the
 *  composed one. Split from `build` so the recursion stays about STRUCTURE and
 *  this stays about one node's fields. */
function decorate(out: A11yNode, node: NativeNode, recipe: NativeRefRecipe): A11yNode {
  if (recipe.name) out.name = recipe.name;
  if (recipe.testId) {
    out.testId = recipe.testId;
    out.testIdAttr = recipe.testIdAttr;
  }
  // The rendered string, when it is not already the name. `find`'s tier-3
  // matching reads it, and on RN it is often the only human-readable thing on a
  // node whose label lives on its parent. Never for a password field.
  const text = node.text.trim();
  if (text && text !== recipe.name && !node.password) out.text = text;
  if (!node.enabled) out.disabled = true;
  if (node.checkable) out.checked = node.checked;
  if (node.selected) out.selected = true;
  if (node.focused) out.focused = true;
  out.source = "a11y";
  out.tag = node.className.split(".").pop() ?? node.className;
  return out;
}

/** Whether a subtree holds anything worth keeping. Pruning a container whose
 *  descendants are interesting would delete the interesting ones with it. */
function subtreeInteresting(node: NativeNode): boolean {
  if (interesting(node)) return true;
  return node.children.some(subtreeInteresting);
}

/** A dump can report several top-level windows (the app plus the status bar and
 *  the navigation bar are three roots on Android 12+). One tree is what the
 *  snapshot contract returns, so they are gathered under a synthetic root rather
 *  than silently dropping all but the first. */
function synthesiseRoot(roots: NativeNode[]): NativeNode {
  return {
    className: "android.view.WindowManager",
    packageName: roots[0]?.packageName ?? "",
    text: "",
    contentDesc: "",
    resourceId: "",
    bounds: null,
    index: 0,
    clickable: false,
    longClickable: false,
    checkable: false,
    checked: false,
    enabled: true,
    focusable: false,
    focused: false,
    scrollable: false,
    selected: false,
    password: false,
    children: roots,
  };
}

/** The field separator inside the digest. A unit separator rather than a space,
 *  because a label may contain spaces: `{className:"a b", text:""}` and
 *  `{className:"a", text:"b"}` would otherwise hash the same and two different
 *  screens would report one generation. Written as an escape so this file stays
 *  plain ASCII — a literal control character in source breaks `grep`, some
 *  editors and several diff tools. */
const SEP = "\u001f";

/** A content hash of a composed tree, for the snapshot-generation counter the
 *  element substrate reports when a ref was minted against an older dump. */
export function hierarchyDigest(roots: NativeNode[]): string {
  const h = createHash("sha256");
  const walk = (n: NativeNode): void => {
    h.update(`${n.className}${SEP}${n.resourceId}${SEP}${n.contentDesc}${SEP}${n.text}${SEP}`);
    for (const c of n.children) walk(c);
  };
  for (const r of roots) walk(r);
  return h.digest("hex").slice(0, 16);
}

/** True when any node in `roots` with `password="true"` has bounds containing `point`. */
export function hasPasswordNodeAt(
  roots: readonly NativeNode[],
  point: { x: number; y: number },
): boolean {
  const hit = (n: NativeNode): boolean => {
    if (n.password && n.bounds && n.bounds.width > 0 && n.bounds.height > 0) {
      const { x, y, width, height } = n.bounds;
      if (point.x >= x && point.x <= x + width && point.y >= y && point.y <= y + height) {
        return true;
      }
    }
    return n.children.some(hit);
  };
  return roots.some(hit);
}

/** True when any node in `roots` with `password="true"` currently holds focus. */
export function hasFocusedPasswordNode(roots: readonly NativeNode[]): boolean {
  const check = (n: NativeNode): boolean => (n.password && n.focused) || n.children.some(check);
  return roots.some(check);
}
