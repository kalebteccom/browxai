// Shared desktop action guard rails, key-chord parsing, coordinate projection,
// and element resolution for `DesktopActionSubstrate` (RFC 0016).
//
// Enforces the daemon-side pre-flight checks before every input dispatch:
//   - G8 human-first pause (`humanFirstFence`, default 1500 ms via BROWX_DESKTOP_HUMAN_IDLE_MS)
//   - G5 foreground fence (`foregroundFence`, redacting unlisted frontmost apps)
//     and the window lock: the session's granted window must be the key window
//   - G2/G7 window bounds + hit-test fence (`insideWindowFence`, `hitTestFence`)
//   - G11 per-session and per-second rate limits (`guard.take("input")`)
//   - Fail-closed fallback rule: guard-rail refusals NEVER degrade to pointer or typed fallbacks.

import {
  DesktopError,
  DESKTOP_CODES,
  DESKTOP_EXTRA_CODES,
  foregroundFence,
  hitTestFence,
  humanFirstFence,
  humanIdleMsFrom,
  insideWindowFence,
  lockableWindowId,
  unlockableWindowError,
  type DesktopElementPath,
  type DesktopInputTarget,
  type DesktopKeyChord,
  type DesktopNode,
  type DesktopPlatform,
  type DesktopPointerEvent,
  type DesktopSessionHandle,
  type DesktopWindow,
  type NativePoint,
} from "../engine/index.js";
import type * as actions from "./actions-types.js";
import { desktopElementPathOf } from "./desktop-hierarchy.js";
import {
  DESKTOP_ACTION_MAX_AGE_MS,
  UNSCALED,
  type DesktopScreen,
  type DesktopScreenView,
  type PixelScale,
} from "./desktop-screen.js";
import { elementQueryFor } from "./element-query.js";
import type { ElementQuery, ElementRefusal } from "./element-substrate-types.js";
import {
  matchNativeQuery,
  parseNativeQuery,
  resolveRecipe,
  SHARED_REF_HINT,
  storedRecipe,
  type NativeMatch,
} from "./native-query.js";
import type { RefRegistry } from "./refs.js";

/** Per platform, the helper error codes that mean "this element has no
 *  accessibility route for the verb", so the substrate may try a pointer or
 *  typed fallback. Every other error propagates.
 *
 *  - macOS: only `desktop-action-unsupported`, which the helper sends when the
 *    element does not list the action or its value is not settable. An
 *    Accessibility call that fails for any other reason (a busy app, an element
 *    that went away) reports `desktop-action-failed` and is returned as it is,
 *    so a slow app never turns into a pointer click. A helper that predates the
 *    split sends `desktop-action-failed` for both cases and so never falls back.
 *  - Windows: the helper reports a missing UI Automation pattern as
 *    `desktop-action-failed`, so that code still falls back there.
 *  - Linux: the helper reports both cases as `linux-app-action-unsupported`. */
export const DESKTOP_ACTION_FALLBACK_CODES: Readonly<Record<DesktopPlatform, ReadonlySet<string>>> =
  {
    macos: new Set([DESKTOP_EXTRA_CODES.actionUnsupported]),
    windows: new Set([DESKTOP_EXTRA_CODES.actionUnsupported, DESKTOP_EXTRA_CODES.actionFailed]),
    linux: new Set([
      DESKTOP_EXTRA_CODES.actionUnsupported,
      DESKTOP_EXTRA_CODES.actionFailed,
      DESKTOP_CODES.linuxActionUnsupported,
    ]),
  };

/** True only when the error says the element lacks the accessibility action or
 *  a writable value on this platform's helper; every guard refusal, transport
 *  error or failed call returns false so it propagates without a fallback. */
export function isActionFallbackError(err: unknown, platform: DesktopPlatform): boolean {
  return err instanceof DesktopError && DESKTOP_ACTION_FALLBACK_CODES[platform].has(err.code);
}

type DesktopModifier = DesktopKeyChord["modifiers"][number];

const MODIFIER_ALIASES: Readonly<Record<string, DesktopModifier>> = {
  shift: "shift",
  control: "control",
  ctrl: "control",
  alt: "alt",
  option: "alt",
  opt: "alt",
  meta: "meta",
  command: "meta",
  cmd: "meta",
  super: "meta",
};

/** Split a chord at each `+` that follows a token, so `Control++` ends in the
 *  plus key. */
function chordTokens(raw: string): string[] {
  const tokens = [""];
  for (const char of raw) {
    if (char === "+" && tokens.at(-1)) tokens.push("");
    else tokens[tokens.length - 1] += char;
  }
  return tokens;
}

/** Parse Playwright-style key or chord syntax ("Enter", "Control+A",
 *  "Meta+Shift+S", "Control++", " ", "a") into a `DesktopKeyChord`. */
export function parseDesktopKeyChord(raw: string): DesktopKeyChord {
  if (raw !== " " && !raw.trim()) {
    throw new DesktopError("desktop-key-invalid", "press requires a non-empty key or chord.");
  }
  const parts = chordTokens(raw);
  const last = parts.pop()!;
  const key = last === " " ? "Space" : last.trim();
  if (!key) {
    throw new DesktopError("desktop-key-invalid", `invalid key chord "${raw}".`);
  }
  const modifiers: DesktopModifier[] = [];
  for (const rawMod of parts) {
    const mod = MODIFIER_ALIASES[rawMod.trim().toLowerCase()];
    if (!mod) {
      throw new DesktopError(
        "desktop-key-invalid",
        `unknown modifier "${rawMod}" in key chord "${raw}". Use Shift, Control, Alt or Meta.`,
      );
    }
    if (!modifiers.includes(mod)) modifiers.push(mod);
  }
  return { key, modifiers };
}

/** Project a pixel of the window screenshot into screen coordinates. A scaled
 *  point keeps its fraction, so the last pixel row stays inside the window. */
export function projectWindowCoords(
  coords: NativePoint,
  window: DesktopWindow,
  scale: PixelScale = UNSCALED,
): NativePoint {
  const project = (origin: number, at: number, per: number): number =>
    per === 1 ? Math.round(origin + at) : origin + at / per;
  return {
    x: project(window.frame.x, coords.x, scale.x),
    y: project(window.frame.y, coords.y, scale.y),
  };
}

/** `projectWindowCoords`, and enforce that the point lies strictly inside the
 *  target window's frame (RFC 0016 §5.2). */
export function windowCoordsToScreen(
  coords: NativePoint,
  window: DesktopWindow,
  scale: PixelScale = UNSCALED,
): NativePoint {
  const point = projectWindowCoords(coords, window, scale);
  const insideErr = insideWindowFence(point, window.frame);
  if (insideErr) throw insideErr;
  return point;
}

/** A screen point as `coords`: the inverse of `windowCoordsToScreen`, for a
 *  point a result reports. Thousandths, so a scale that is not exact in binary
 *  leaves no tail. */
export function screenToWindowCoords(
  point: NativePoint,
  window: DesktopWindow,
  scale: PixelScale = UNSCALED,
): NativePoint {
  const unproject = (at: number, origin: number, per: number): number =>
    Math.round((at - origin) * per * 1000) / 1000;
  return {
    x: unproject(point.x, window.frame.x, scale.x),
    y: unproject(point.y, window.frame.y, scale.y),
  };
}

/** Compute the rounded centre of an element's bounding rect in screen coordinates. */
export function rectCenter(node: DesktopNode): NativePoint {
  return {
    x: Math.round(node.rect.x + node.rect.width / 2),
    y: Math.round(node.rect.y + node.rect.height / 2),
  };
}

/** The input target for `window`, refused unless it is the session's locked
 *  window (RFC 0016 G5 window lock). An unbound lock binds here, once, to the
 *  window the first action addresses, so no input is dispatched with an
 *  unbound lock; a later action on another window refuses. A window id that
 *  cannot be confirmed (a synthetic macOS id) never binds and always refuses. */
function lockedInputTarget(
  handle: DesktopSessionHandle,
  window: DesktopWindow,
): DesktopInputTarget {
  if (!lockableWindowId(handle.platform, window.windowId)) {
    throw unlockableWindowError(window.windowId);
  }
  const granted = handle.windowLock.windowId;
  if (granted === undefined) {
    handle.windowLock.grant(window.windowId);
  } else if (granted !== window.windowId) {
    throw new DesktopError(
      DESKTOP_CODES.windowNotFrontmost,
      "the window this input was resolved against is not this session's window, so the input " +
        "was not sent. Call `desktop_window_focus` to move the session to that window.",
    );
  }
  return { pid: handle.target.pid, windowId: window.windowId };
}

/** Run G8 (human-first), G5 (foreground), optional G2/G7 (inside-window + hit-test),
 *  and G11 (rate limit) before sending an input event to the helper. */
export async function preflightDesktopInput(
  handle: DesktopSessionHandle,
  window: DesktopWindow,
  env: NodeJS.ProcessEnv,
  opts: { point?: NativePoint; countRate?: boolean } = {},
): Promise<DesktopInputTarget> {
  const target = lockedInputTarget(handle, window);

  if (opts.point) {
    const insideErr = insideWindowFence(opts.point, window.frame);
    if (insideErr) throw insideErr;
  }

  // With the pause off the idle time is not read: a Linux display that cannot
  // report one refuses the read.
  const pauseMs = humanIdleMsFrom(env);
  const humanErr =
    pauseMs === 0 ? null : humanFirstFence(await handle.driver.humanIdleMs(), pauseMs);
  if (humanErr) throw humanErr;

  const fg = await handle.driver.frontmost();
  const fgErr = foregroundFence(target, fg, (id) => handle.guard.listed(id));
  if (fgErr) throw fgErr;

  if (opts.point) {
    const hit = await handle.driver.hitTest(opts.point);
    const hitErr = hitTestFence(target, hit);
    if (hitErr) throw hitErr;
  }

  if (opts.countRate !== false) {
    handle.guard.take("input");
  }
  return target;
}

/** The mouse buttons each session pressed and has not released. Kept by handle:
 *  an action substrate lives for one tool call. */
const heldButtons = new WeakMap<DesktopSessionHandle, Set<DesktopPointerEvent["button"]>>();

/** Send one pointer event and record what it does to the session's held buttons. */
export async function sendDesktopPointer(
  handle: DesktopSessionHandle,
  target: DesktopInputTarget,
  event: DesktopPointerEvent,
): Promise<void> {
  await handle.driver.pointer(target, event);
  if (event.kind === "move") return;
  const held = heldButtons.get(handle) ?? new Set<DesktopPointerEvent["button"]>();
  heldButtons.set(handle, held);
  if (event.kind === "down") held.add(event.button);
  else held.delete(event.button);
}

export function holdsMouseButton(
  handle: DesktopSessionHandle,
  button: DesktopPointerEvent["button"],
): boolean {
  return heldButtons.get(handle)?.has(button) ?? false;
}

/** The input target for the release of a button this session holds. The window lock
 *  applies. The idle, focus and point checks are left to the helper, and the input
 *  limit does not count it: refused here, the release would not reach the helper
 *  and the button would stay down. */
export function releaseInputTarget(
  handle: DesktopSessionHandle,
  window: DesktopWindow,
): DesktopInputTarget {
  return lockedInputTarget(handle, window);
}

/** Check G2/G7 (inside-window + hit-test) immediately before a pointer fallback. */
export async function verifyPointerPoint(
  handle: DesktopSessionHandle,
  window: DesktopWindow,
  point: NativePoint,
): Promise<DesktopInputTarget> {
  const target = lockedInputTarget(handle, window);
  const insideErr = insideWindowFence(point, window.frame);
  if (insideErr) throw insideErr;
  const hit = await handle.driver.hitTest(point);
  const hitErr = hitTestFence(target, hit);
  if (hitErr) throw hitErr;
  return target;
}

/** Assert that a target node is not a secure password field before typing into it. */
export function assertNotSecureField(node: DesktopNode): void {
  if (!node.secure) return;
  throw new DesktopError(
    DESKTOP_CODES.secureField,
    "refusing to write plaintext into a secure password field (`AXSecureTextField` / password input). " +
      "Desktop sessions do not materialise secrets into secure fields.",
  );
}

export interface ResolvedDesktopElement {
  match: NativeMatch;
  raw: DesktopNode;
  elementPath: DesktopElementPath;
  window: DesktopWindow;
  view: DesktopScreenView;
}

/** Type guard distinguishing an element refusal from a resolved desktop element. */
export function isDesktopElementRefusal(
  value: ResolvedDesktopElement | ElementRefusal,
): value is ElementRefusal {
  return "kind" in value && value.kind === "refusal";
}

function queryMatchesIn(
  view: DesktopScreenView,
  refs: RefRegistry,
  query: ElementQuery,
): NativeMatch[] | ElementRefusal {
  if (query.kind === "ref") {
    const live = view.recipes.get(query.ref);
    const stored = refs.locatorOf(query.ref);
    const recipe = live ?? (stored && storedRecipe(stored));
    if (!recipe) {
      return {
        kind: "refusal",
        reason: "no-such-element",
        error: `ref "${query.ref}" is not in this session's registry`,
        hint: "Run `snapshot` or `find` to mint refs for the current window.",
        ref: query.ref,
      };
    }
    return resolveRecipe(view, recipe);
  }
  const raw = query.kind === "selector" ? query.selector : query.expression;
  return matchNativeQuery(view, parseNativeQuery(raw));
}

/** Re-resolve an element `ActionTarget` against a fresh unpruned tree read. */
export async function resolveDesktopElement(
  screen: DesktopScreen,
  refs: RefRegistry,
  target: actions.ActionTarget,
): Promise<ResolvedDesktopElement | ElementRefusal> {
  const query = elementQueryFor(target);
  if (!query) {
    return {
      kind: "refusal",
      reason: "unaddressable-target",
      error: "action target requires a ref or selector",
      hint: "Pass a ref from `snapshot` or a selector.",
    };
  }
  const view = await screen.read(refs, { maxAgeMs: DESKTOP_ACTION_MAX_AGE_MS, prune: false });
  const found = queryMatchesIn(view, refs, query);
  if ("kind" in found && found.kind === "refusal") return found;
  const list = found as NativeMatch[];
  if (list.length === 0) {
    return {
      kind: "refusal",
      reason: "stale-element",
      error: `${DESKTOP_CODES.staleElement}: target matched no element in the target window`,
      hint: "Re-run `snapshot` or `find` to inspect the current window.",
    };
  }
  if (list.length > 1) {
    return {
      kind: "refusal",
      reason: "unaddressable-target",
      error: `target matched ${list.length} elements in the target window`,
      hint:
        query.kind === "ref"
          ? SHARED_REF_HINT
          : 'Narrow the query with `[identifier="..."]` or `role=<role>[name="<label>"]`.',
    };
  }
  const only = list[0]!;
  const raw = view.rawNodes.get(only.ref);
  if (!raw) {
    return {
      kind: "refusal",
      reason: "stale-element",
      error: `${DESKTOP_CODES.staleElement}: resolved element metadata is no longer present`,
      hint: "Re-run `snapshot` and retry.",
    };
  }
  const elementPath: DesktopElementPath = desktopElementPathOf(
    raw,
    view.indexPaths.get(only.ref) ?? [],
  );
  return { match: only, raw, elementPath, window: view.window, view };
}
