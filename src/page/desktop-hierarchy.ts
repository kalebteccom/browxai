// Desktop accessibility tree composition (RFC 0016 sections 3.1 to 3.3).
//
// Maps `DesktopNode` trees reported by a platform helper into the shared
// `A11yNode` shape through `desktopRoleFor` / `shownValue` and the same
// tier-1 identifier ref rule `native-hierarchy.ts` uses:
//   - With a developer-set `identifier`, `elementKey` omits the structural path
//     so refs survive layout moves, and `testIdAttr` is `"identifier"`.
//   - Without one, the structural path applies (snapshot-local).
//   - Secure fields never leak raw values: `shownValue` returns `"<secure>"`.

import {
  desktopRoleFor,
  shownValue,
  type DesktopElementPath,
  type DesktopNode,
  type DesktopPlatform,
  type DesktopTree,
} from "../engine/index.js";
import type { A11yNode } from "./a11y-types.js";
import { walk } from "./a11y-types.js";
import { mintRefs, repeatedTestIds, type NativeRefRecipe } from "./native-hierarchy.js";
import type { RefRegistry } from "./refs.js";

/** Attribute name recorded on `A11yNode.testIdAttr` so `find` emits `[identifier="..."]`. */
export const DESKTOP_IDENTIFIER_ATTR = "identifier";

export interface DesktopComposeOptions {
  frameId?: string;
  /** Drop unnamed, unidentified generic containers with no interesting children. */
  prune?: boolean;
  /** The helper cut the tree at its budget, so a node missing from it may exist. */
  truncated?: boolean;
}

export interface DesktopComposedTree {
  root: A11yNode;
  recipes: Map<string, NativeRefRecipe>;
  rawNodes: Map<string, DesktopNode>;
  /** Exact child-index paths from the window root in the unpruned helper tree. */
  indexPaths: Map<string, number[]>;
}

const ACTIONABLE_ROLES = new Set([
  "button",
  "textbox",
  "checkbox",
  "radio",
  "combobox",
  "menuitem",
  "slider",
  "tab",
  "link",
]);

function identifierOf(node: DesktopNode): string | undefined {
  const trimmed = node.identifier?.trim();
  return trimmed ? trimmed : undefined;
}

function labelOf(node: DesktopNode): string | undefined {
  const trimmed = node.label?.trim();
  return trimmed ? trimmed : undefined;
}

function isInteresting(platform: DesktopPlatform, node: DesktopNode, parentRole?: string): boolean {
  if (identifierOf(node) || labelOf(node)) return true;
  const mapped = desktopRoleFor(platform, node, parentRole);
  if (mapped.secure) return true;
  if (ACTIONABLE_ROLES.has(mapped.role)) return true;
  return Boolean(node.focused || node.selected);
}

function subtreeInteresting(
  platform: DesktopPlatform,
  node: DesktopNode,
  parentRole?: string,
): boolean {
  if (isInteresting(platform, node, parentRole)) return true;
  return node.children.some((child) => subtreeInteresting(platform, child, node.role));
}

function segmentFor(
  platform: DesktopPlatform,
  node: DesktopNode,
  siblings: DesktopNode[],
  parentRole?: string,
): string {
  const role = desktopRoleFor(platform, node, parentRole).role;
  const sameRole = siblings.filter((s) => desktopRoleFor(platform, s, parentRole).role === role);
  if (sameRole.length <= 1) return role;
  return `${role}[${sameRole.indexOf(node) + 1}]`;
}

/** Roles whose `checked` state a snapshot row shows. A macOS radio button
 *  inside a tab group maps to `tab` and keeps `selected` only. */
const CHECKABLE_ROLES = new Set(["checkbox", "radio", "switch"]);

/** The node's checked state as a snapshot row shows it (`checked=true`,
 *  `checked=false`, `checked=mixed`), from the helper's `checked` field. */
export function checkedStateOf(role: string, node: DesktopNode): boolean | "mixed" | undefined {
  if (!CHECKABLE_ROLES.has(role) || node.checked === undefined) return undefined;
  if (node.checked === "mixed") return "mixed";
  return node.checked === "true";
}

/** The element path an act sends for a snapshot node: the index path, the
 *  identifier when there is one, and the raw role and label, so the macOS helper
 *  can check the node it finds and re-find it when its index moved. */
export function desktopElementPathOf(raw: DesktopNode, indexPath: number[]): DesktopElementPath {
  return {
    pid: raw.pid,
    windowId: raw.windowId,
    indexPath,
    ...(raw.identifier ? { identifier: raw.identifier } : {}),
    role: raw.role,
    ...(raw.label ? { label: raw.label } : {}),
  };
}

function decorateDesktopNode(
  out: A11yNode,
  platform: DesktopPlatform,
  node: DesktopNode,
  recipe: NativeRefRecipe,
  secure: boolean,
): A11yNode {
  if (recipe.name) out.name = recipe.name;
  if (recipe.testId) {
    out.testId = recipe.testId;
    out.testIdAttr = recipe.testIdAttr;
  }
  const value = shownValue(platform, node);
  const checked = secure ? undefined : checkedStateOf(out.role, node);
  if (checked !== undefined) out.checked = checked;
  if (secure) {
    out.value = "<secure>";
  } else if (checked !== undefined) {
    // The state replaces the raw value ("1", "0", "2") it was read from.
  } else if (value !== undefined && value !== "") {
    out.value = value;
    if (value !== recipe.name) out.text = value;
  }
  if (!node.enabled) out.disabled = true;
  if (node.focused) out.focused = true;
  if (node.selected) out.selected = true;
  out.source = "a11y";
  out.tag = node.role;
  return out;
}

/** Compose a helper `DesktopNode` tree into an `A11yNode` tree and per-ref recipes. */
export function composeDesktopTree(
  platform: DesktopPlatform,
  top: DesktopNode,
  refs: RefRegistry,
  opts: DesktopComposeOptions = {},
): DesktopComposedTree {
  const composed: Array<{
    out: A11yNode;
    recipe: NativeRefRecipe;
    raw: DesktopNode;
    indexPath: number[];
  }> = [];
  const sharedIds = repeatedTestIds([top], identifierOf);

  const build = (
    node: DesktopNode,
    siblings: DesktopNode[],
    parentPath: string,
    indexPath: number[],
    parentRole?: string,
  ): A11yNode => {
    const mapped = desktopRoleFor(platform, node, parentRole);
    const segment = segmentFor(platform, node, siblings, parentRole);
    const path = parentPath ? `${parentPath}/${segment}` : segment;
    const name = labelOf(node);
    const testId = identifierOf(node);
    const testIdAttr = testId ? DESKTOP_IDENTIFIER_ATTR : undefined;
    const frameId = opts.frameId ?? node.windowId;
    const shared = testId && sharedIds.has(testId) ? { sharedId: true as const } : {};
    const recipe: NativeRefRecipe = {
      ...shared,
      role: mapped.role,
      name,
      testId,
      testIdAttr,
      path,
      frameId,
      bounds: node.rect,
    };
    const children: A11yNode[] = [];
    const out: A11yNode = { ref: "", role: mapped.role, children };
    composed.push({ out, recipe, raw: node, indexPath });
    for (let idx = 0; idx < node.children.length; idx += 1) {
      const child = node.children[idx]!;
      if (!opts.prune || subtreeInteresting(platform, child, node.role)) {
        children.push(build(child, node.children, path, [...indexPath, idx], node.role));
      }
    }
    return decorateDesktopNode(out, platform, node, recipe, mapped.secure);
  };

  const root = build(top, [top], "", []);
  const recipes = mintRefs(composed, refs, {
    frameId: opts.frameId ?? top.windowId,
    complete: !opts.truncated,
  });
  return {
    root,
    recipes,
    rawNodes: new Map(composed.map((c) => [c.out.ref, c.raw])),
    indexPaths: new Map(composed.map((c) => [c.out.ref, c.indexPath])),
  };
}

/** Count nodes that carry a label, identifier, or secure marker. */
export function countDesktopAddressable(root: A11yNode): number {
  let count = 0;
  for (const { node } of walk(root)) {
    if (node.name ?? node.testId) count += 1;
  }
  return count;
}

/** Warnings for a desktop snapshot: budget truncation, empty tree, or thin identifier coverage. */
export function desktopTreeWarnings(
  tree: Pick<DesktopTree, "truncated">,
  root: A11yNode,
  addressable: number,
): string[] {
  const warnings: string[] = [];
  if (tree.truncated) {
    warnings.push(
      `snapshot tree was truncated by the ${tree.truncated.reason} budget ` +
        `(${tree.truncated.nodes} nodes in ${tree.truncated.ms} ms). ` +
        "Raise BROWX_DESKTOP_MAX_NODES or BROWX_DESKTOP_MAX_SNAPSHOT_MS if more of the window is needed.",
    );
  }
  if (addressable === 0) {
    warnings.push(
      "the desktop accessibility tree carried no addressable element. The window may be empty, " +
        "minimized, or rendered by a custom toolkit without accessibility labels.",
    );
    return warnings;
  }
  let actionable = 0;
  let identified = 0;
  for (const { node } of walk(root)) {
    if (!ACTIONABLE_ROLES.has(node.role)) continue;
    actionable += 1;
    if (node.testId) identified += 1;
  }
  if (actionable >= 4 && identified * 2 < actionable) {
    warnings.push(
      `${actionable - identified} of ${actionable} actionable controls carry no accessibility ` +
        "identifier, so their refs are anchored on the structural path and will not survive a layout move.",
    );
  }
  return warnings;
}
