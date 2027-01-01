// Pure result builders and compound desktop action helpers shared by
// `DesktopActionSubstrate` (RFC 0016): envelope assembly, scroll-delta
// resolution, menu option picking, bounded wait polling, and drag/mouse dispatch.

import {
  DesktopError,
  type DesktopSessionHandle,
  type DesktopWindow,
  type NativePoint,
} from "../engine/index.js";
import { estimateTokens } from "../util/tokens.js";
import { walk, type A11yNode } from "./a11y-types.js";
import type { RegionDiff } from "./actionresult-shape.js";
import type { ActionResult, DispatchedAction, ElementProbe } from "./actionresult-types.js";
import type {
  SubstrateDragArgs,
  SubstrateDragResult,
  SubstrateMouseResult,
} from "./action-substrate-types.js";
import type * as actions from "./actions-types.js";
import {
  isActionFallbackError,
  isDesktopElementRefusal,
  holdsMouseButton,
  preflightDesktopInput,
  projectWindowCoords,
  releaseInputTarget,
  sendDesktopPointer,
  rectCenter,
  resolveDesktopElement,
  screenToWindowCoords,
  verifyPointerPoint,
  windowCoordsToScreen,
  type ResolvedDesktopElement,
} from "./desktop-action-guard.js";
import { desktopElementPathOf } from "./desktop-hierarchy.js";
import { DESKTOP_ACTION_MAX_AGE_MS, type DesktopScreen } from "./desktop-screen.js";
import type { Point } from "./gesture-types.js";
import {
  MOUSE_RELEASED_EARLY,
  MOUSE_STILL_HELD,
  releaseAndRethrow,
  stillHeldError,
} from "./held-release.js";
import { emptyStructure } from "./native-structure.js";
import type { RefRegistry } from "./refs.js";

export const DESKTOP_ENVELOPE_NOTE =
  "desktop-app session: console and network slices are not captured (no protocol-level tap). " +
  "`structure` lists landmark regions (dialogs, menus, tab bars, toolbars) that appeared or " +
  "disappeared in the target window; call `snapshot` to read the full window.";

const EMPTY_NETWORK = { summary: { total: 0, byType: {}, failed: 0 } };
const WAIT_POLL_MS = 150;
const SCROLL_EDGE_PX = 600;
const MAX_WAIT_POLLS = 24_000; // cap: 1h hard wait_for deadline at 150 ms intervals

export function descriptorFor(
  type: DispatchedAction["type"],
  target?: actions.ActionTarget,
): DispatchedAction {
  if (!target) return { type };
  if (target.ref) return { type, ref: target.ref };
  if (target.selector) return { type, selector: target.selector };
  return { type };
}

export function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function desktopResult(
  action: DispatchedAction,
  ok: boolean,
  extra: {
    error?: string;
    element?: ElementProbe;
    structure?: RegionDiff;
    warnings?: string[];
  } = {},
): ActionResult {
  const body = {
    ok,
    action,
    navigation: { changed: false, from: "", to: "", kind: null },
    structure: extra.structure ?? emptyStructure(),
    console: { errors: [], warnings: 0 },
    pageErrors: [],
    network: EMPTY_NETWORK,
    warnings: extra.warnings ?? (ok ? [DESKTOP_ENVELOPE_NOTE] : []),
    ...(extra.element ? { element: extra.element } : {}),
    ...(extra.error ? { error: extra.error } : {}),
  };
  return { ...body, tokensEstimate: estimateTokens(JSON.stringify(body)) };
}

export function refusedDesktopVerb(
  engine: string,
  action: DispatchedAction,
  why: string,
): ActionResult {
  return desktopResult(action, false, {
    error: `tool "${action.type}" is refused on the "${engine}" engine: ${why}`,
  });
}

export function scrollDeltas(args: actions.ScrollArgs): { dx: number; dy: number } {
  const edgeX = args.to === "right" ? SCROLL_EDGE_PX : args.to === "left" ? -SCROLL_EDGE_PX : 0;
  const edgeY = args.to === "bottom" ? SCROLL_EDGE_PX : args.to === "top" ? -SCROLL_EDGE_PX : 0;
  return {
    dx: args.by?.x ?? edgeX,
    dy: args.by?.y ?? edgeY,
  };
}

export function wantsScrollIntoView(args: actions.ScrollArgs): boolean {
  return (
    Boolean(args.target && !args.target.coords) && args.intoView !== false && !args.to && !args.by
  );
}

export function windowCenter(window: DesktopWindow): NativePoint {
  return {
    x: Math.round(window.frame.x + window.frame.width / 2),
    y: Math.round(window.frame.y + window.frame.height / 2),
  };
}

function nodeMatchesText(node: A11yNode, needle: string): boolean {
  const fields = [node.name, node.text, node.value !== "<secure>" ? node.value : undefined];
  return fields.some((f) => typeof f === "string" && f.includes(needle));
}

function findMatchingOption(root: A11yNode, option: string, exact: boolean): A11yNode | undefined {
  const want = option.trim();
  for (const { node } of walk(root)) {
    if (node.role !== "menuitem" && node.role !== "listitem" && node.role !== "button") continue;
    const text = (node.name ?? node.text ?? "").trim();
    if (!text) continue;
    if (exact ? text === want : text.toLowerCase().includes(want.toLowerCase())) {
      return node;
    }
  }
  return undefined;
}

export interface DesktopActionDeps {
  handle: DesktopSessionHandle;
  screen: DesktopScreen;
  refs: RefRegistry;
  env: NodeJS.ProcessEnv;
}

export async function resolvePointTarget(
  deps: DesktopActionDeps,
  target: actions.ActionTarget,
): Promise<{ point: NativePoint; window: DesktopWindow; resolved?: ResolvedDesktopElement }> {
  if (target.coords) {
    const window = await deps.screen.targetWindow();
    const scale = await deps.screen.pixelScale(window);
    const point = windowCoordsToScreen(target.coords, window, scale);
    return { point, window };
  }
  const resolved = await resolveDesktopElement(deps.screen, deps.refs, target);
  if (isDesktopElementRefusal(resolved)) {
    throw new Error(`${resolved.error}. ${resolved.hint}`);
  }
  return { point: rectCenter(resolved.raw), window: resolved.window, resolved };
}

export async function runDesktopMenuPick(
  deps: DesktopActionDeps,
  action: DispatchedAction,
  target: actions.ActionTarget,
  option: string,
  exact: boolean,
): Promise<ActionResult> {
  const resolved = await resolveDesktopElement(deps.screen, deps.refs, target);
  if (isDesktopElementRefusal(resolved)) {
    return desktopResult(action, false, { error: `${resolved.error}. ${resolved.hint}` });
  }
  await preflightDesktopInput(deps.handle, resolved.window, deps.env);
  try {
    await deps.handle.driver.act(resolved.elementPath, "showMenu");
  } catch (err) {
    if (!isActionFallbackError(err, deps.handle.platform)) throw err;
    await deps.handle.driver.act(resolved.elementPath, "press");
  }
  const opened = await deps.screen.read(deps.refs, {
    maxAgeMs: DESKTOP_ACTION_MAX_AGE_MS,
    prune: false,
  });
  const hit = findMatchingOption(opened.root, option, exact);
  if (!hit) {
    return desktopResult(action, false, {
      error: `option "${option}" was not found in the opened menu.`,
    });
  }
  const rawOpt = opened.rawNodes.get(hit.ref);
  if (!rawOpt) {
    return desktopResult(action, false, {
      error: `option "${option}" disappeared before selection.`,
    });
  }
  const optPath = desktopElementPathOf(rawOpt, opened.indexPaths.get(hit.ref) ?? []);
  try {
    await deps.handle.driver.act(optPath, "press");
  } catch (err) {
    if (!isActionFallbackError(err, deps.handle.platform)) throw err;
    const center = rectCenter(rawOpt);
    const inputTarget = await verifyPointerPoint(deps.handle, opened.window, center);
    await sendDesktopPointer(deps.handle, inputTarget, {
      kind: "click",
      at: center,
      button: "left",
    });
  }
  return desktopResult(action, true, {
    element: { ref: resolved.match.ref, stillAttached: true, valueRequested: option },
  });
}

async function pollWaitOnce(
  deps: DesktopActionDeps,
  action: DispatchedAction,
  args: actions.WaitForArgs,
): Promise<ActionResult | null> {
  if (args.text !== undefined) {
    const view = await deps.screen.read(deps.refs, {
      maxAgeMs: DESKTOP_ACTION_MAX_AGE_MS,
      prune: false,
    });
    for (const { node } of walk(view.root)) {
      if (nodeMatchesText(node, args.text)) return desktopResult(action, true);
    }
    return null;
  }
  if (!args.target) {
    return desktopResult(action, false, { error: "wait_for requires a target or `text`." });
  }
  const found = await resolveDesktopElement(deps.screen, deps.refs, args.target);
  if (!isDesktopElementRefusal(found) && found.raw.visible) {
    return desktopResult(action, true, { element: { ref: found.match.ref, stillAttached: true } });
  }
  return null;
}

export async function runDesktopWaitFor(
  deps: DesktopActionDeps,
  args: actions.WaitForArgs,
): Promise<ActionResult> {
  const action: DispatchedAction =
    args.text !== undefined
      ? { type: "wait_for", value: args.text }
      : descriptorFor("wait_for", args.target);
  const budgetMs = Math.max(100, args.timeoutMs ?? args.deadlineMs ?? 5_000);
  const stopAt = Date.now() + budgetMs;

  for (let i = 0; i < MAX_WAIT_POLLS; i += 1) {
    try {
      const matched = await pollWaitOnce(deps, action, args);
      if (matched) return matched;
    } catch (err) {
      return desktopResult(action, false, { error: messageOf(err) });
    }
    const remaining = stopAt - Date.now();
    if (remaining <= 0) break;
    await new Promise((resolve) => setTimeout(resolve, Math.min(WAIT_POLL_MS, remaining)));
  }
  return desktopResult(action, false, {
    error: `wait_for timed out after ${budgetMs} ms without matching in the target window.`,
  });
}

export async function runDesktopDrag(
  deps: DesktopActionDeps,
  args: SubstrateDragArgs,
  setLastPointer: (pt: NativePoint) => void,
): Promise<SubstrateDragResult> {
  const start = await resolvePointTarget(deps, args.from);
  // Input goes out in screen units. The result reports points as `coords`.
  const asCoords = async (at: { point: NativePoint; window: DesktopWindow }) =>
    screenToWindowCoords(at.point, at.window, await deps.screen.pixelScale(at.window));
  const from = await asCoords(start);
  if (args.preflight) {
    const hit = await deps.handle.driver.hitTest(start.point);
    return { ok: true, preflight: { point: from, hit, resizeRisk: false } };
  }
  const end = await resolvePointTarget(deps, args.to);
  const to = await asCoords(end);
  const steps = Math.min(Math.max(args.steps ?? 12, 1), 100);
  const inputTarget = await preflightDesktopInput(deps.handle, start.window, deps.env, {
    point: start.point,
  });
  await verifyPointerPoint(deps.handle, start.window, end.point);
  await sendDesktopPointer(deps.handle, inputTarget, {
    kind: "down",
    at: start.point,
    button: "left",
  });
  let reached = start.point;
  const release = () => {
    // Remembered first, so a `mouse_up` without coords releases at this point.
    setLastPointer(reached);
    return sendDesktopPointer(deps.handle, inputTarget, {
      kind: "up",
      at: reached,
      button: "left",
    });
  };
  try {
    for (let i = 1; i <= steps; i += 1) {
      const t = i / steps;
      const pt: NativePoint =
        i === steps
          ? end.point
          : {
              x: Math.round(start.point.x + (end.point.x - start.point.x) * t),
              y: Math.round(start.point.y + (end.point.y - start.point.y) * t),
            };
      await sendDesktopPointer(deps.handle, inputTarget, { kind: "move", at: pt, button: "left" });
      reached = pt;
    }
  } catch (err) {
    await releaseAndRethrow(err, release, MOUSE_STILL_HELD, MOUSE_RELEASED_EARLY);
  }
  await release().catch((err: unknown) => {
    throw stillHeldError(err, MOUSE_STILL_HELD);
  });
  return { ok: true, from, to, steps };
}

export async function runDesktopMouse(
  deps: DesktopActionDeps,
  phase: "down" | "move" | "up",
  coords: Point | undefined,
  lastPointer: NativePoint | undefined,
  setLastPointer: (pt: NativePoint) => void,
): Promise<SubstrateMouseResult> {
  const window = await deps.screen.targetWindow();
  const releasing = phase === "up" && holdsMouseButton(deps.handle, "left");
  let point: NativePoint;
  if (coords) {
    const toScreen = releasing ? projectWindowCoords : windowCoordsToScreen;
    point = toScreen(coords, window, await deps.screen.pixelScale(window));
  } else if (phase !== "move" && lastPointer) {
    point = lastPointer;
  } else {
    throw new DesktopError(
      "desktop-point-not-in-target",
      `mouse_${phase} requires window-relative \`coords\` on desktop sessions.`,
    );
  }
  const inputTarget = releasing
    ? releaseInputTarget(deps.handle, window)
    : await preflightDesktopInput(deps.handle, window, deps.env, { point });
  await sendDesktopPointer(deps.handle, inputTarget, { kind: phase, at: point, button: "left" });
  setLastPointer(point);
  return { ok: true, action: phase, ...(coords ? { coords } : {}) };
}
