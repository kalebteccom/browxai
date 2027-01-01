// The ios-app action verbs. They build the same `ActionResult` every other engine
// returns, so the tool surface above stays engine-blind — the shape
// `safari-actions.ts` established for a no-Playwright-Page engine.
//
// EVERY VERB RE-RESOLVES. A target is resolved through the `ElementSubstrate`
// immediately before dispatch and the tap point is computed from the element that
// resolution just returned, in the same call. No coordinate is carried across
// calls and no element handle is held (RFC 0008 §3). That is why each verb takes
// the element port rather than a node: there is exactly one re-resolution path on
// this engine and both the verbs and the verify family go through it.
//
// The action envelope's structure / console / network deltas are NOT captured
// here. A native session has no protocol-level taps, and the honest empty slices
// plus a warning are what Safari does for the same reason. `act_and_diff` diffs
// a DOM and refuses on `ios-app`; read screen state with `snapshot` before and
// after an action instead.

import type { IosNativeHandle, NativePoint } from "../engine/native-types.js";
import type { RegionDiff } from "./actionresult-shape.js";
import type { ActionResult, DispatchedAction, ElementProbe } from "./actionresult-types.js";
import type * as actions from "./actions-types.js";
import type { ElementRefusal, ElementSubstrate, Rect } from "./element-substrate-types.js";
import { elementQueryFor } from "./element-query.js";
import {
  hasFilledIosFieldAt,
  hasFocusedSecureIosNode,
  hasSecureIosNodeAt,
  isSecureIosNode,
  isSoleIosIdentifier,
} from "./ios-hierarchy.js";
import {
  blindFillOutcome,
  blindSecretPress,
  type BlindTypeContext,
  type NativeSecretAccess,
  type SecretField,
} from "./native-secret-policy.js";
import { emptyStructure } from "./native-structure.js";

const EMPTY_NETWORK = { summary: { total: 0, byType: {}, failed: 0 } };

export const IOS_SECRET_WHY =
  "a secret is typed on ios-app only with the `native-secrets` capability on";

/** Characters per WebDriverAgent call when typing a secret (RFC 0019 D7). */
export const IOS_SECRET_CHUNK_CHARS = 16;

const SECRET_TYPED_NOTE =
  "the secret was typed through the on-screen keyboard. The keyboard draws a preview of each " +
  "pressed key and the field can show its last character briefly, so a screenshot taken right " +
  "after the fill can show part of it. The field reads back as `<secure>`.";

export const IOS_SECURE_FIELD_ERROR =
  "ios-secure-field: refused to enter text into a SecureTextField on ios-app. " +
  "Have a person enter the password directly on the device or simulator.";

const ENVELOPE_NOTE =
  "the ios-app engine drives XCUITest: console and network slices are not captured (a native " +
  "app has no protocol-level tap). `structure` lists dialogs, menus, tab bars and toolbars that " +
  "appeared or went inside the app's own hierarchy (system prompts live in SpringBoard and do " +
  "not appear); call `snapshot` to read the full screen.";

/** What every verb needs. `elements` is the session's own `IosElementSubstrate`,
 *  so re-resolution is the same code path the verify family uses. `secrets` is
 *  supplied only when the `secrets` capability is active on the server. */
export interface IosActionDeps {
  readonly handle: IosNativeHandle;
  readonly elements: ElementSubstrate;
  readonly secrets?: NativeSecretAccess;
}

function descriptorFor(
  type: DispatchedAction["type"],
  target: actions.ActionTarget,
): DispatchedAction {
  if (target.ref) return { type, ref: target.ref };
  if (target.selector) return { type, selector: target.selector };
  return { type };
}

export function iosResult(
  action: DispatchedAction,
  ok: boolean,
  extra: {
    error?: string;
    hint?: string;
    element?: ElementProbe;
    warnings?: string[];
    structure?: RegionDiff;
  } = {},
): ActionResult {
  return {
    ok,
    action,
    navigation: { changed: false, from: "", to: "", kind: null },
    structure: extra.structure ?? emptyStructure(),
    console: { errors: [], warnings: 0 },
    pageErrors: [],
    network: EMPTY_NETWORK,
    tokensEstimate: 0,
    warnings: extra.warnings ?? [ENVELOPE_NOTE],
    ...(extra.element ? { element: extra.element } : {}),
    ...(extra.error ? { error: extra.error + (extra.hint ? ` ${extra.hint}` : "") } : {}),
  };
}

/** A refusal for a verb this engine genuinely has no primitive for. Names the
 *  reason, never "unsupported" alone. */
export function iosUnsupported(type: DispatchedAction["type"], why: string): ActionResult {
  return iosResult({ type }, false, {
    error: `\`${type}\` is not supported on the ios-app engine — ${why}`,
  });
}

/** The centre of the element a target resolves to, re-read from a fresh
 *  hierarchy, or the refusal explaining why there is none. A `coords` target
 *  short-circuits: a pixel is not an element and there is nothing to re-resolve. */
export async function pointFor(
  deps: IosActionDeps,
  target: actions.ActionTarget,
): Promise<NativePoint | ElementRefusal> {
  if (target.coords) return target.coords;
  const query = elementQueryFor(target);
  if (!query) {
    return {
      kind: "refusal",
      reason: "unaddressable-target",
      error: "the target names neither a ref, a selector nor coords",
    };
  }
  const resolved = await deps.elements.resolve(query);
  if (resolved.kind === "refusal") return resolved;
  const bounds = await deps.elements.bounds(resolved.el);
  if (bounds.kind === "refusal") return bounds;
  if (!bounds.rect) {
    return {
      kind: "refusal",
      reason: "stale-element",
      error:
        "the element resolved but XCUITest reports a zero-area frame for it, so there is no point to tap",
      hint: "The element is off-screen or collapsed. Scroll it into view, then re-snapshot.",
    };
  }
  const point = centreOf(bounds.rect);
  const screen = (await deps.handle.driver.hierarchy()).rect;
  if (isOffScreen(point, screen)) {
    return {
      kind: "refusal",
      reason: "stale-element",
      error: "the element is off screen, so a tap at its centre would not reach it",
      hint: "Scroll it into view with `scroll({by})`, then re-snapshot.",
    };
  }
  return point;
}

/** A root that reports no size says nothing about what is on screen. */
function isOffScreen({ x, y }: NativePoint, screen: Rect): boolean {
  if (screen.width <= 0 || screen.height <= 0) return false;
  return (
    x < screen.x || y < screen.y || x >= screen.x + screen.width || y >= screen.y + screen.height
  );
}

export function centreOf(rect: Rect): NativePoint {
  return { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) };
}

/** Render an element refusal as the action's own failure envelope, so a caller
 *  sees one shape whether the refusal came from resolution or from dispatch. */
export function refusedAction(descriptor: DispatchedAction, refusal: ElementRefusal): ActionResult {
  return iosResult(descriptor, false, {
    error: `${refusal.reason}: ${refusal.error}`,
    ...(refusal.hint ? { hint: refusal.hint } : {}),
  });
}

export async function iosNavigate(deps: IosActionDeps, url: string): Promise<ActionResult> {
  if (!/^[a-zA-Z][\w+.-]*:/.test(url)) {
    return iosResult({ type: "navigate", url }, false, {
      error:
        "`navigate` on the ios-app engine opens a URL SCHEME (a deep link) — a native screen has " +
        "no address bar. Pass a full scheme, e.g. `myapp://checkout/42`.",
    });
  }
  await deps.handle.driver.openUrl(url);
  return {
    ...iosResult({ type: "navigate", url }, true),
    navigation: { changed: true, from: "", to: url, kind: "full_load" },
  };
}

export async function iosClick(
  deps: IosActionDeps,
  target: actions.ActionTarget,
): Promise<ActionResult> {
  const descriptor = descriptorFor("click", target);
  const point = await pointFor(deps, target);
  if ("kind" in point) return refusedAction(descriptor, point);
  await deps.handle.driver.tap(point);
  return iosResult(descriptor, true, {
    element: { ref: target.ref, stillAttached: true },
  });
}

function secureFieldResult(
  type: DispatchedAction["type"],
  target?: actions.ActionTarget,
): ActionResult {
  return iosResult(target ? descriptorFor(type, target) : { type }, false, {
    error: IOS_SECURE_FIELD_ERROR,
  });
}

/** Check whether a ref or selector target is itself a SecureTextField or has a
 *  centre overlapping a SecureTextField before dispatching set-value or tap. */
async function secureQueryCheck(
  deps: IosActionDeps,
  target: actions.ActionTarget,
): Promise<
  { kind: "ok"; type?: string } | { kind: "secure" } | { kind: "refusal"; refusal: ElementRefusal }
> {
  const query = elementQueryFor(target);
  if (!query) return { kind: "ok" };
  const resolved = await deps.elements.resolve(query);
  if (resolved.kind === "refusal") return { kind: "refusal", refusal: resolved };
  const typeRead = await deps.elements.probe(resolved.el, { attribute: "type" });
  if (typeRead.kind === "refusal") return { kind: "refusal", refusal: typeRead };
  if (isSecureIosNode({ type: typeRead.attribute ?? "" })) return { kind: "secure" };
  const measured = await deps.elements.bounds(resolved.el);
  if (measured.kind === "bounds" && measured.rect) {
    const tree = await deps.handle.driver.hierarchy();
    if (hasSecureIosNodeAt(tree, centreOf(measured.rect))) return { kind: "secure" };
  }
  return { kind: "ok", type: typeRead.attribute ?? "" };
}

/** What a `<NAME>` fill's target is: a SecureTextField (or a wrapper over one),
 *  an ordinary field, or a target that did not resolve to one element. */
async function classifySecretField(
  deps: IosActionDeps,
  target: actions.ActionTarget,
): Promise<SecretField> {
  const sec = await secureQueryCheck(deps, target);
  if (sec.kind === "refusal" || !elementQueryFor(target)) return { kind: "unverified" };
  return { kind: sec.kind === "secure" ? "secure" : "plain" };
}

/** The G5 fence and the focus check a blind fill runs before and after every
 *  chunk: the verified app is still in front and a SecureTextField holds focus.
 *  A read that fails counts as lost focus. */
async function secureFocusHeld(deps: IosActionDeps, ctx: BlindTypeContext): Promise<boolean> {
  try {
    if ((await ctx.foregroundApp())?.toLowerCase() !== ctx.appId) return false;
    return hasFocusedSecureIosNode(await deps.handle.driver.hierarchy());
  } catch {
    return false;
  }
}

/** The fence a blind fill runs right before it taps the field: the verified app
 *  is still in front and a SecureTextField still sits under `point` in a fresh
 *  hierarchy. The confirm prompt can wait long enough for another app or an
 *  in-app modal to take the screen. A read that fails counts as a miss. */
async function secureFieldStillAt(
  deps: IosActionDeps,
  ctx: BlindTypeContext,
  point: NativePoint,
): Promise<boolean> {
  try {
    if ((await ctx.foregroundApp())?.toLowerCase() !== ctx.appId) return false;
    return hasSecureIosNodeAt(await deps.handle.driver.hierarchy(), point);
  } catch {
    return false;
  }
}

function focusLost(typedSome: boolean): string {
  return (
    "native-secret-focus-lost: the password field lost focus or the app left the foreground " +
    (typedSome
      ? "while or right after the secret was typed. Some or all of it was sent, and it may not " +
        "be in the password field. "
      : "before the secret was typed, so nothing was sent. ") +
    "browxai does not retry. Read the screen, clear the field, and fill it again."
  );
}

/** The iOS transport for a blind secret (RFC 0019 D5, D7): re-resolve the field,
 *  check the app and the field again, tap it, then send the value in chunks of `IOS_SECRET_CHUNK_CHARS` through
 *  `typeSecretChunk`, re-checking the foreground app and the focused
 *  SecureTextField before and after every chunk. A failed check stops the fill
 *  with nothing more sent. No refusal names the value, its length or the number
 *  of chunks. */
async function iosTypeSecret(
  deps: IosActionDeps,
  target: actions.ActionTarget,
  value: string,
  ctx: BlindTypeContext,
): Promise<string | undefined> {
  const driver = deps.handle.driver;
  const typeChunk = driver.typeSecretChunk?.bind(driver);
  if (!typeChunk) {
    return (
      "native-secret-unsupported: this ios-app driver has no secret input path, so nothing " +
      "was typed."
    );
  }
  const point = await pointFor(deps, target);
  if ("kind" in point) {
    return (
      "native-secret-field-unverified: the password field did not resolve again before typing " +
      `(${point.reason}). Take a fresh \`snapshot\` and pass the password field's ref.`
    );
  }
  if (!(await secureFieldStillAt(deps, ctx, point))) return focusLost(false);
  await driver.tap(point);
  // Split by code point, so a chunk never ends inside a surrogate pair.
  const chars = Array.from(value);
  for (let at = 0; at < chars.length; at += IOS_SECRET_CHUNK_CHARS) {
    if (!(await secureFocusHeld(deps, ctx))) return focusLost(at > 0);
    await typeChunk(chars.slice(at, at + IOS_SECRET_CHUNK_CHARS).join(""));
  }
  if (!(await secureFocusHeld(deps, ctx))) return focusLost(true);
  return undefined;
}

/** Element-scoped clear and set-value when the element carries an accessibility
 *  identifier, a tap-then-type otherwise, which appends. SecureTextField targets, wrappers overlapping one,
 *  and keyboard typing while a SecureTextField holds focus always refuse with
 *  `ios-secure-field`. The one exception is a `<NAME>` alias that passes the
 *  `native-secrets` gates, typed by `iosTypeSecret`. */
export async function iosFill(
  deps: IosActionDeps,
  target: actions.ActionTarget,
  value: string,
): Promise<ActionResult> {
  const descriptor: DispatchedAction = { ...descriptorFor("fill", target), value };
  const blind = await blindFillOutcome(deps.secrets, {
    raw: value,
    engine: "ios-app",
    why: IOS_SECRET_WHY,
    target,
    classify: () => classifySecretField(deps, target),
    type: (secret, ctx) => iosTypeSecret(deps, target, secret, ctx),
  });
  if (blind.kind === "refused") return iosResult(descriptor, false, { error: blind.error });
  if (blind.kind === "typed") {
    return iosResult(descriptor, true, {
      element: { ref: target.ref, stillAttached: true },
      warnings: [ENVELOPE_NOTE, SECRET_TYPED_NOTE],
    });
  }
  const sec = await secureQueryCheck(deps, target);
  if (sec.kind === "refusal") return refusedAction(descriptor, sec.refusal);
  if (sec.kind === "secure") return secureFieldResult("fill", target);
  const identified = await fillIdentified(deps, target, descriptor, value, sec.type);
  return identified ?? fillByTyping(deps, target, descriptor, value);
}

/** Wheels and sliders take a value that selects a position, with no text to clear. */
const UNCLEARABLE_TYPES = /(PickerWheel|Slider)$/;

/** Clear, then set, on the element behind the target's accessibility identifier.
 *  Undefined when there is none, or when another element answers to it too, so
 *  the caller taps the target itself and types. */
async function fillIdentified(
  deps: IosActionDeps,
  target: actions.ActionTarget,
  descriptor: DispatchedAction,
  value: string,
  type = "",
): Promise<ActionResult | undefined> {
  const query = elementQueryFor(target);
  if (!query) return undefined;
  const resolved = await deps.elements.resolve(query);
  if (resolved.kind === "refusal") return refusedAction(descriptor, resolved);
  const read = await deps.elements.probe(resolved.el, { attribute: "accessibilityIdentifier" });
  if (read.kind === "refusal") return refusedAction(descriptor, read);
  if (!read.attribute) return undefined;
  const tree = await deps.handle.driver.hierarchy();
  if (!isSoleIosIdentifier(tree, read.attribute)) return undefined;
  const elementId = await deps.handle.driver.findByIdentifier(read.attribute);
  if (!elementId) return undefined;
  const clears = !UNCLEARABLE_TYPES.test(type);
  // Running out after the clear would leave the field empty.
  deps.handle.driver.assertInputCapacity?.(clears && value ? 2 : 1);
  if (clears) {
    try {
      await deps.handle.driver.clearValue(elementId);
    } catch (err) {
      return iosResult(descriptor, false, {
        error:
          "ios-fill-clear-failed: the field could not be cleared, so nothing was typed. " +
          (err instanceof Error ? err.message : String(err)),
      });
    }
  }
  if (value || !clears) await deps.handle.driver.setValue(elementId, value);
  return iosResult(descriptor, true, {
    element: { ref: target.ref, stillAttached: true, value },
    warnings: [ENVELOPE_NOTE],
  });
}

const TYPED_NOTE =
  "this element carries no accessibility identifier of its own, so the value was TYPED through the " +
  "on-screen keyboard rather than set on the element. The iOS keyboard draws a character " +
  "preview above each pressed key, which a screen recording captures. Add a unique `testID` " +
  "in the app to get the element-scoped set-value path.";

const APPENDED_NOTE =
  "the field already held text and was not cleared: typing adds to it, so it does not hold " +
  "just the requested value. Read the screen to confirm what it holds.";

async function fillByTyping(
  deps: IosActionDeps,
  target: actions.ActionTarget,
  descriptor: DispatchedAction,
  value: string,
): Promise<ActionResult> {
  const point = await pointFor(deps, target);
  if ("kind" in point) return refusedAction(descriptor, point);
  const before = await deps.handle.driver.hierarchy();
  if (hasSecureIosNodeAt(before, point)) return secureFieldResult("fill", target);
  await deps.handle.driver.tap(point);
  if (hasFocusedSecureIosNode(await deps.handle.driver.hierarchy())) {
    return secureFieldResult("fill", target);
  }
  await deps.handle.driver.typeText(value);
  const held = hasFilledIosFieldAt(before, point);
  return iosResult(descriptor, true, {
    element: { ref: target.ref, stillAttached: true, ...(held ? {} : { value }) },
    warnings: [ENVELOPE_NOTE, TYPED_NOTE, ...(held ? [APPENDED_NOTE] : [])],
  });
}

/** Hardware and software buttons an iOS simulator actually has. `back` is absent
 *  on purpose: iOS has no back key, and mapping it to a swipe would make an
 *  edge-swipe gesture look like a hardware button press. */
const IOS_BUTTONS: Readonly<Record<string, string>> = {
  home: "home",
  lock: "lock",
  power: "lock",
  volumeup: "volumeUp",
  volumedown: "volumeDown",
};

/** Why a key that is no button cannot be pressed, or undefined. Only Return and
 *  single characters can be typed: a longer name would land as its letters. */
function unsupportedKeyError(key: string): string | undefined {
  if (/^(back|browserback)$/i.test(key)) {
    return (
      'iOS has no hardware back key — `press({key:"back"})` is an Android idiom. Tap the ' +
      "navigation bar's back button (it is in the snapshot), or use `gesture_swipe` for the " +
      "edge-swipe gesture."
    );
  }
  if (/^(enter|return)$/i.test(key) || [...key].length === 1) return undefined;
  return (
    "that is not a key the ios-app engine can press. Use `enter` / `return`, a button " +
    "(`home`, `lock`, `power`, `volumeup`, `volumedown`), or a single character to type it. " +
    "Use `fill` to enter text."
  );
}

export async function iosPress(
  deps: IosActionDeps,
  key: string,
  target?: actions.ActionTarget,
): Promise<ActionResult> {
  const descriptor: DispatchedAction = {
    ...(target ? descriptorFor("press", target) : { type: "press" }),
    value: key,
  };
  const aliasErr = blindSecretPress(deps.secrets, key, "ios-app", IOS_SECRET_WHY);
  if (aliasErr) return iosResult(descriptor, false, { error: aliasErr });
  const button = IOS_BUTTONS[key.toLowerCase()];
  if (button) {
    await deps.handle.driver.pressButton(button);
    return iosResult(descriptor, true);
  }
  const unsupported = unsupportedKeyError(key);
  // The refused name stays out of the result: it may be text meant for a password field.
  if (unsupported) return iosResult({ type: "press" }, false, { error: unsupported });
  const isReturn = /^(enter|return)$/i.test(key);
  if (target) {
    if (!isReturn) {
      const sec = await secureQueryCheck(deps, target);
      if (sec.kind === "refusal") return refusedAction(descriptor, sec.refusal);
      if (sec.kind === "secure") return secureFieldResult("press", target);
    }
    const point = await pointFor(deps, target);
    if ("kind" in point) return refusedAction(descriptor, point);
    if (!isReturn && hasSecureIosNodeAt(await deps.handle.driver.hierarchy(), point)) {
      return secureFieldResult("press", target);
    }
    await deps.handle.driver.tap(point);
  }
  if (!isReturn && hasFocusedSecureIosNode(await deps.handle.driver.hierarchy())) {
    return secureFieldResult("press", target);
  }
  // Everything else is keyboard input. `Enter` / `Return` is a newline, which is
  // what the software return key sends.
  await deps.handle.driver.typeText(isReturn ? "\n" : key);
  return iosResult(descriptor, true);
}
