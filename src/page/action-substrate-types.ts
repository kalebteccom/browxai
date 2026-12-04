// The ActionSubstrate port — the engine-agnostic seam beneath the action tools
// (navigate / click / fill / press / hover / select / scroll / …). A tool handler
// asks a substrate to perform an action and gets back the universal
// `ActionResult`; an engine-specific implementation does the work. The handler
// never names Playwright, CDP, or an engine — it calls `actionsFor(e).click(args)`,
// the same shape as `snapshotSubstrateFor(e.session).compose(...)`.
//
// Dependency direction (architecture doctrine §1): tool handler → ActionSubstrate
// (this port) → implementation → Playwright | safaridriver. Split out of
// `action-substrate.ts` so the port module names no vendor type and the two
// implementations live in their own siblings (`action-substrate-playwright.ts`,
// `action-substrate-safari.ts`), the storage-substrate shape. Re-exported through
// `./action-substrate.js` so callers import unchanged. (RFC 0009 P1.)

// Both imports are vendor-free leaves, and that is the whole point of the
// split. This module used to take its argument vocabulary from `./actions.js`,
// which IS the Playwright adapter body (it imports `Page` / `Locator` and calls
// `page.mouse.click`) — a port defined by one of its own implementations. The
// shapes now live above both adapters, in `actions-types.ts`, and the result
// envelope in `actionresult-types.ts`; the Playwright barrel (`actionresult.ts`,
// `actions.ts`) is below the seam and this module no longer reaches it.
// (RFC 0009 P1.)
import type { ActionResult } from "./actionresult-types.js";
import type * as actions from "./actions-types.js";
import type { GestureRequest, GestureResult, Point } from "./gesture-types.js";

/** Result shapes for optional pointer-gesture hooks on engines without a
 *  Playwright Page (such as desktop-app engines). */
export interface SubstrateDoubleClickResult {
  ok: boolean;
  point: Point;
}

export interface SubstrateDragArgs {
  from: actions.ActionTarget;
  to: actions.ActionTarget;
  steps?: number;
  preflight?: boolean;
}

export interface SubstrateDragResult {
  ok: boolean;
  from?: Point;
  to?: Point;
  steps?: number;
  preflight?: { point: Point; hit: unknown; resizeRisk: boolean };
}

export interface SubstrateMouseResult {
  ok: boolean;
  action: "down" | "move" | "up";
  coords?: Point;
}

export interface SubstrateShortcutArgs {
  /** Ordered chords in Playwright key syntax ("Meta+T", "Control+Shift+K"). */
  keys: string[];
  target?: actions.ActionTarget;
}

/** What an engine-native `shortcut` reports. The browser path's handled report
 *  (document listeners, `preventDefault`) has no equivalent on an engine that
 *  sends OS key events, so this shape says what was sent, not what the app did. */
export interface SubstrateShortcutResult {
  ok: boolean;
  keys: string[];
  /** Chords the helper accepted, in order. Equals `keys.length` on success. */
  sent: number;
  error?: string;
  note: string;
  clipboardNote?: string;
}

/** The action capability port. One instance wraps one session's engine handle;
 *  the methods carry no engine type, so the handlers above this seam are
 *  engine-blind. Mirrors the SnapshotSubstrate / NetworkSubstrate shape. */
export interface ActionSubstrate {
  readonly engine: string;
  navigate(args: actions.NavigateArgs): Promise<ActionResult>;
  click(args: actions.ClickArgs): Promise<ActionResult>;
  fill(args: actions.FillArgs): Promise<ActionResult>;
  press(args: actions.PressArgs): Promise<ActionResult>;
  hover(args: actions.HoverArgs): Promise<ActionResult>;
  select(args: actions.SelectArgs): Promise<ActionResult>;
  scroll(args: actions.ScrollArgs): Promise<ActionResult>;
  goBack(args: actions.GoBackArgs): Promise<ActionResult>;
  goForward(args: actions.GoForwardArgs): Promise<ActionResult>;
  chooseOption(args: actions.ChooseOptionArgs): Promise<ActionResult>;
  setViewport(args: actions.SetViewportArgs): Promise<ActionResult>;
  waitFor(args: actions.WaitForArgs): Promise<ActionResult>;
  /** Touch and multi-touch, as ONE member taking a discriminated request
   *  (`touch` / `swipe` / `pinch`). The reasoning — the member-count argument
   *  from BiDi's three-command `input` module, why W3C Actions' literal sequence
   *  structure is not adopted, and why a native engine needs swipe and pinch as
   *  their own request kinds — is the header of `gesture-types.ts`.
   *
   *  This is the member that unblocks RFC 0008. Touch is the PRIMARY input on a
   *  native target and CDP is absent there, so while `touch_*` / `gesture_swipe`
   *  / `gesture_pinch` were `deep: true` the gate refused a native agent exactly
   *  the tools it needs most. The refusal moves here: an engine that cannot
   *  dispatch touch returns `GestureRefusal` carrying the same `{error, engine,
   *  hint}` the engine gate rendered, and an engine that can just answers.
   *  (RFC 0009 P3.) */
  gesture(req: GestureRequest): Promise<GestureResult>;
  /** Optional engine-native pointer hooks for Page-free engines that expose a
   *  real mouse pipeline (desktop-app engines). Browser engines leave these
   *  unset and continue using the Playwright gesture helpers. */
  doubleClick?(target: actions.ActionTarget): Promise<SubstrateDoubleClickResult>;
  drag?(args: SubstrateDragArgs): Promise<SubstrateDragResult>;
  mouse?(phase: "down" | "move" | "up", coords?: Point): Promise<SubstrateMouseResult>;
  /** Optional engine-native key-chord sequence for Page-free engines with an
   *  OS keyboard path (desktop-app engines). Browser engines leave it unset and
   *  `shortcut` runs its page-side handled report instead. */
  shortcut?(args: SubstrateShortcutArgs): Promise<SubstrateShortcutResult>;
}
