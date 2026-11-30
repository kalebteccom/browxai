// The snapshot budget for a desktop tree (RFC 0016 section 3.3, D15). One
// window, 1,500 nodes, depth 40, 2,000 ms, visible nodes only. None of these
// numbers is measured yet; S2 measures them on three apps.
//
// The operator raises or lowers the node and time ceilings in the environment.
// A tool call may lower any limit and never raise one past the ceiling.

import type { DesktopTreeBudget } from "../../desktop-types.js";
import { wholeNumberFrom } from "./desktop-config.js";

export const MAX_NODES_ENV = "BROWX_DESKTOP_MAX_NODES";
export const MAX_SNAPSHOT_MS_ENV = "BROWX_DESKTOP_MAX_SNAPSHOT_MS";

export const DEFAULT_TREE_BUDGET: Readonly<DesktopTreeBudget> = {
  maxNodes: 1_500,
  maxDepth: 40,
  maxMs: 2_000,
  includeHidden: false,
  scope: "window",
};

/** The operator's ceiling: the defaults with the two variables applied. */
export function treeCeilingFrom(env: NodeJS.ProcessEnv): DesktopTreeBudget {
  return {
    ...DEFAULT_TREE_BUDGET,
    maxNodes: wholeNumberFrom(env, MAX_NODES_ENV, DEFAULT_TREE_BUDGET.maxNodes),
    maxMs: wholeNumberFrom(env, MAX_SNAPSHOT_MS_ENV, DEFAULT_TREE_BUDGET.maxMs),
  };
}

/** What one call asks for. Every field optional. */
export type TreeRequest = Partial<DesktopTreeBudget>;

/** The budget one call runs with: each numeric limit is the smaller of the
 *  ceiling and the request, so a request can only lower it. `includeHidden` and
 *  `scope` widen what is read, and a call may set them, because both stay inside
 *  the target app's own process. */
export function effectiveTreeBudget(
  ceiling: DesktopTreeBudget,
  request: TreeRequest = {},
): DesktopTreeBudget {
  const lower = (cap: number, asked: number | undefined): number =>
    asked === undefined ? cap : Math.max(0, Math.min(cap, Math.floor(asked)));
  return {
    maxNodes: lower(ceiling.maxNodes, request.maxNodes),
    maxDepth: lower(ceiling.maxDepth, request.maxDepth),
    maxMs: lower(ceiling.maxMs, request.maxMs),
    includeHidden: request.includeHidden ?? ceiling.includeHidden,
    scope: request.scope ?? ceiling.scope,
  };
}
