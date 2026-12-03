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
import { hasFocusedSecureIosNode, hasSecureIosNodeAt, isSecureIosNode } from "./ios-hierarchy.js";
import {
  blindSecretFill,
  blindSecretPress,
  type NativeSecretAccess,
  type SecretField,
} from "./native-secret-policy.js";
import { emptyStructure } from "./native-structure.js";

const EMPTY_NETWORK = { summary: { total: 0, byType: {}, failed: 0 } };

export const IOS_SECRET_WHY = "the engine has no scoped set-value path for secrets yet";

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
  return centreOf(bounds.rect);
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
): Promise<{ kind: "ok" } | { kind: "secure" } | { kind: "refusal"; refusal: ElementRefusal }> {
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
  return { kind: "ok" };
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

/** Element-scoped set-value when the element carries an accessibility identifier,
 *  a tap-then-type otherwise. SecureTextField targets, wrappers overlapping one,
 *  and keyboard typing while a SecureTextField holds focus always refuse with
 *  `ios-secure-field`. */
export async function iosFill(
  deps: IosActionDeps,
  target: actions.ActionTarget,
  value: string,
): Promise<ActionResult> {
  const descriptor: DispatchedAction = { ...descriptorFor("fill", target), value };
  const aliasErr = await blindSecretFill(deps.secrets, {
    raw: value,
    engine: "ios-app",
    why: IOS_SECRET_WHY,
    target,
    classify: () => classifySecretField(deps, target),
  });
  if (aliasErr) return iosResult(descriptor, false, { error: aliasErr });
  const sec = await secureQueryCheck(deps, target);
  if (sec.kind === "refusal") return refusedAction(descriptor, sec.refusal);
  if (sec.kind === "secure") return secureFieldResult("fill", target);
  const query = elementQueryFor(target);
  if (query) {
    const resolved = await deps.elements.resolve(query);
    if (resolved.kind === "refusal") return refusedAction(descriptor, resolved);
    const read = await deps.elements.probe(resolved.el, { attribute: "accessibilityIdentifier" });
    if (read.kind === "refusal") return refusedAction(descriptor, read);
    const identifier = read.attribute;
    if (identifier) {
      const elementId = await deps.handle.driver.findByIdentifier(identifier);
      if (elementId) {
        await deps.handle.driver.setValue(elementId, value);
        return iosResult(descriptor, true, {
          element: { ref: target.ref, stillAttached: true, value },
          warnings: [ENVELOPE_NOTE],
        });
      }
    }
  }
  const point = await pointFor(deps, target);
  if ("kind" in point) return refusedAction(descriptor, point);
  if (hasSecureIosNodeAt(await deps.handle.driver.hierarchy(), point)) {
    return secureFieldResult("fill", target);
  }
  await deps.handle.driver.tap(point);
  if (hasFocusedSecureIosNode(await deps.handle.driver.hierarchy())) {
    return secureFieldResult("fill", target);
  }
  await deps.handle.driver.typeText(value);
  return iosResult(descriptor, true, {
    element: { ref: target.ref, stillAttached: true, value },
    warnings: [
      ENVELOPE_NOTE,
      "this element carries no accessibility identifier, so the value was TYPED through the " +
        "on-screen keyboard rather than set on the element. The iOS keyboard draws a character " +
        "preview above each pressed key, which a screen recording captures. Add a `testID` in " +
        "the app to get the element-scoped set-value path.",
    ],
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
  if (/^(back|browserback)$/i.test(key)) {
    return iosResult(descriptor, false, {
      error:
        'iOS has no hardware back key — `press({key:"back"})` is an Android idiom. Tap the ' +
        "navigation bar's back button (it is in the snapshot), or use `gesture_swipe` for the " +
        "edge-swipe gesture.",
    });
  }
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
