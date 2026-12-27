// Pure gesture, scroll and structure-diff helpers for
// NativeActionSubstrate (android-app). Kept in a sibling module so
// action-substrate-android-app.ts stays focused on ActionSubstrate orchestration
// with headroom under the 450-line budget.

import type { A11yNode } from "./a11y-types.js";
import type { RegionDiff } from "./actionresult-shape.js";
import type { ElementProbe } from "./actionresult-types.js";
import type * as actions from "./actions-types.js";
import type { ElementSubstrate } from "./element-substrate-types.js";
import type {
  GestureRequest,
  GestureResult,
  PinchReport,
  PinchRequest,
  SwipeRequest,
  TouchRequest,
} from "./gesture-types.js";
import { probeAfter } from "./native-actions.js";
import type { NativeNode } from "./native-hierarchy.js";
import type { AndroidSecretTypingIO } from "./android-secret-field.js";
import {
  emptyStructure,
  nativeStructureDelta,
  structureWarning,
  type NativeStructureSource,
} from "./native-structure.js";

/** The device verbs this substrate dispatches. The injected seam is the whole
 *  test strategy: a fake records the argv, and the assertions are on what would
 *  reach the device. `prepareSecretTyping` / `typeSecret` (RFC 0019) are the
 *  optional blind-secret transport; without them a gated alias refuses. */
export interface NativeInputIO extends AndroidSecretTypingIO {
  tap(x: number, y: number): Promise<void>;
  swipe(
    from: { x: number; y: number },
    to: { x: number; y: number },
    durationMs: number,
  ): Promise<void>;
  motionEvent(phase: "DOWN" | "MOVE" | "UP", x: number, y: number): Promise<void>;
  typeText(value: string): Promise<void>;
  /** A list is one input action: the field clear before a `fill`. */
  keyEvent(keycode: string | readonly string[], opts?: { raw?: boolean }): Promise<void>;
  openDeepLink(url: string): Promise<void>;
  screenSize(): Promise<{ width: number; height: number }>;
  /** True on a physical Android device so typing into `password="true"` fields refuses. */
  readonly refuseSecureField?: boolean;
  /** Optional rate-limit check for every input a `fill` will send. */
  assertInputCapacity?(count: number): void;
  /** Optional synchronous G8 key check run before tapping a target on `press`. */
  assertKeyAllowed?(keycode: string, opts?: { raw?: boolean }): void;
  /** Optional two-finger pinch helper dispatch (RFC 0018). When absent or when
   *  the helper pin/override is unconfigured, `gesture_pinch` keeps its
   *  `native-pinch-needs-multitouch-driver` refusal. */
  pinch?(req: PinchRequest): Promise<PinchReport>;
}

/** Live hierarchy-node accessor folded into `NativeStructureSource` when
 *  available so physical-device secure-field checks stay within 5 constructor params. */
export type AndroidStructureSource = NativeStructureSource & {
  peekRoots?: () => readonly NativeNode[] | undefined;
  readRoots?: () => Promise<readonly NativeNode[]>;
};

/** Default swipe duration. 300ms reads as a scroll to Android's gesture
 *  detectors; much faster registers as a fling and overshoots, much slower as a
 *  drag and may start a reorder. */
export const SCROLL_DURATION_MS = 300;

/** Fraction of the screen one `scroll` moves. */
const SCROLL_FRACTION = 0.6;

/** Greppable, and the thing a test asserts on instead of prose. */
export const NATIVE_PINCH_REFUSAL = "native-pinch-needs-multitouch-driver";

export function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Run the post-action element probe and compute the region delta from the
 *  fresh tree already read by `pointFor` (pre) and `probeAfter` (post). A
 *  failed post read never flips `ok`: it leaves `structure` empty and appends
 *  one warning naming the cause. */
export async function probeAndDiffAndroid(
  elements: ElementSubstrate,
  structure: AndroidStructureSource | undefined,
  pre: A11yNode | undefined,
  target: actions.ActionTarget,
  omitDisplayText = false,
): Promise<{ element?: ElementProbe; structure?: RegionDiff; warning?: string }> {
  const probeOpts = omitDisplayText ? { omitDisplayText: true } : undefined;
  if (!structure) {
    return { element: await probeAfter(elements, target, probeOpts) };
  }
  let element: ElementProbe | undefined;
  try {
    element = await probeAfter(elements, target, probeOpts);
  } catch (err) {
    return { structure: emptyStructure(), warning: structureWarning("after", messageOf(err)) };
  }
  const peekedPost = structure.peek?.();
  if (peekedPost && peekedPost !== pre) {
    return { element, structure: nativeStructureDelta(pre, peekedPost) };
  }
  try {
    const post = await structure.read();
    return { element, structure: nativeStructureDelta(pre, post) };
  } catch (err) {
    return {
      element,
      structure: emptyStructure(),
      warning: structureWarning("after", messageOf(err)),
    };
  }
}

/** How far one scroll moves, in device pixels, and in which direction. Positive
 *  `y` means "scroll down", which drags the content UP. */
export function scrollDelta(
  args: actions.ScrollArgs,
  size: { width: number; height: number },
): { x: number; y: number } | null {
  if (args.by) return { x: args.by.x ?? 0, y: args.by.y ?? 0 };
  const span = { x: size.width * SCROLL_FRACTION, y: size.height * SCROLL_FRACTION };
  switch (args.to) {
    case "top":
      return { x: 0, y: -span.y };
    case "bottom":
      return { x: 0, y: span.y };
    case "left":
      return { x: -span.x, y: 0 };
    case "right":
      return { x: span.x, y: 0 };
    default:
      return null;
  }
}

/** Keep a swipe endpoint on the display. A swipe that ends off-screen is
 *  truncated by the driver at an arbitrary point, so the distance the app sees
 *  stops matching the distance requested. */
export function clampTo(
  p: { x: number; y: number },
  size: { width: number; height: number },
): { x: number; y: number } {
  return {
    x: Math.min(Math.max(p.x, 1), size.width - 1),
    y: Math.min(Math.max(p.y, 1), size.height - 1),
  };
}

/** Dispatch one of the three gesture primitives (`swipe`, `touch`, `pinch`). */
export function dispatchAndroidGesture(
  io: NativeInputIO,
  engine: string,
  req: GestureRequest,
): Promise<GestureResult> {
  switch (req.kind) {
    case "swipe":
      return dispatchSwipe(io, req);
    case "touch":
      return dispatchTouch(io, engine, req);
    case "pinch":
      return dispatchPinch(io, engine, req);
  }
}

async function dispatchSwipe(io: NativeInputIO, req: SwipeRequest): Promise<GestureResult> {
  const durationMs = req.durationMs ?? SCROLL_DURATION_MS;
  await io.swipe(req.from, req.to, durationMs);
  return {
    kind: "dispatched",
    report: {
      ok: true,
      from: req.from,
      to: req.to,
      // `input swipe` interpolates in the kernel driver, so there is no step
      // count to report. Echoing the caller's `steps` would claim a fidelity
      // this path does not have; 0 says "the platform chose".
      steps: 0,
      durationMs,
    },
  };
}

async function dispatchTouch(
  io: NativeInputIO,
  engine: string,
  req: TouchRequest,
): Promise<GestureResult> {
  const phase = req.phase === "start" ? "DOWN" : req.phase === "move" ? "MOVE" : "UP";
  if (!req.coords) {
    return {
      kind: "refusal",
      error: `tool "touch_${req.phase}" needs coordinates on the "${engine}" engine`,
      engine,
      hint:
        "`input motionevent` takes a point on every phase, including UP; the platform has no " +
        '"all fingers up" form. Pass `coords` with the point the finger lifts at.',
    };
  }
  await io.motionEvent(phase, req.coords.x, req.coords.y);
  return {
    kind: "dispatched",
    report: { ok: true, action: req.phase, coords: req.coords, identifier: req.identifier ?? 1 },
  };
}

async function dispatchPinch(
  io: NativeInputIO,
  engine: string,
  req: PinchRequest,
): Promise<GestureResult> {
  if (!io.pinch) return refusePinch(engine, req);
  try {
    const report = await io.pinch(req);
    return { kind: "dispatched", report };
  } catch (err) {
    if (messageOf(err).includes(NATIVE_PINCH_REFUSAL)) {
      return refusePinch(engine, req);
    }
    throw err;
  }
}

function refusePinch(engine: string, req: PinchRequest): GestureResult {
  return {
    kind: "refusal",
    error: `tool "gesture_pinch" is not supported on the "${engine}" engine`,
    engine,
    hint:
      `${NATIVE_PINCH_REFUSAL}: a two-finger gesture has no primitive in \`adb shell input\`. ` +
      "Two concurrent `input swipe` calls produce two independent single-pointer streams, " +
      "which an app sees as two unrelated drags and not a pinch, so there is no fallback and " +
      "this is a refusal rather than a degraded result. Real multi-touch needs a device-side " +
      "UiAutomator2 instrumentation server, which browxai does not ship. `gesture_swipe` and " +
      `\`touch_*\` are real primitives on this engine (scale requested: ${req.scale}).`,
  };
}
