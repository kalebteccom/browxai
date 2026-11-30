// Shared accessibility-tree structure diff for non-Playwright engines
// (`ios-app`, `android-app`, and the desktop engines).
//
// Reuses the web action window's `topLevelRegions` and `diffRegions` over two
// `A11yNode` trees so every engine reports landmark appearances and removals
// (dialogs, alerts, menus, tab bars, toolbars) in the same `ActionResult.structure`
// shape. A failed tree read leaves `structure` empty, appends one warning naming
// the cause, and never flips `ok`.

import type { A11yNode } from "./a11y-types.js";
import { diffRegions, topLevelRegions, type RegionDiff } from "./actionresult-shape.js";
import type { ActionResult } from "./actionresult-types.js";

/** Async reader that returns the current unpruned accessibility tree (or null). */
export type TreeReader = () => Promise<A11yNode | null>;

/** Optional structure-observation seam for native action substrates.
 *  `peek` lets a verb that already forced a fresh tree read (such as `pointFor`
 *  or `probeAfter` on `NativeScreen`) reuse that tree without paying for a
 *  second round trip. */
export interface NativeStructureSource {
  read: TreeReader;
  peek?: () => A11yNode | undefined;
}

/** An empty `ActionResult.structure` slice. */
export function emptyStructure(): RegionDiff {
  return { appeared: [], removed: [], newTabs: [] };
}

/** Format the warning added when a pre- or post-action hierarchy read fails. */
export function structureWarning(phase: "before" | "after", cause: string): string {
  return `structure diff unavailable (hierarchy read ${phase} action failed: ${cause})`;
}

/** Compute appeared and removed landmark regions between two `A11yNode` trees.
 *  Returns an empty delta when either tree is absent or malformed; never throws. */
export function nativeStructureDelta(
  pre: A11yNode | null | undefined,
  post: A11yNode | null | undefined,
): RegionDiff {
  if (!pre || !post || typeof pre !== "object" || typeof post !== "object") {
    return emptyStructure();
  }
  try {
    return diffRegions(topLevelRegions(pre), topLevelRegions(post));
  } catch {
    return emptyStructure();
  }
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Read the accessibility tree before and after one action verb and merge the
 *  resulting region diff into `ActionResult.structure`.
 *
 *  Rules:
 *  - If the verb returns `ok: false`, no post read runs and the refusal is
 *    returned unchanged.
 *  - If either tree read throws, `structure` stays empty, one warning naming
 *    the cause is appended, and `ok` is never flipped. */
export async function observeStructure(
  read: TreeReader,
  run: () => Promise<ActionResult>,
): Promise<ActionResult> {
  let pre: A11yNode | null = null;
  let preErr: string | undefined;
  try {
    pre = await read();
  } catch (err) {
    preErr = messageOf(err);
  }

  const result = await run();
  if (!result.ok) return result;

  if (preErr !== undefined) {
    return {
      ...result,
      structure: emptyStructure(),
      warnings: [...result.warnings, structureWarning("before", preErr)],
    };
  }

  let post: A11yNode | null = null;
  try {
    post = await read();
  } catch (err) {
    return {
      ...result,
      structure: emptyStructure(),
      warnings: [...result.warnings, structureWarning("after", messageOf(err))],
    };
  }

  return {
    ...result,
    structure: nativeStructureDelta(pre, post),
  };
}
