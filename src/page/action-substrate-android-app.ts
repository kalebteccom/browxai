// NativeActionSubstrate: the ActionSubstrate implementation over adb's input
// pipeline. `click` is a tap, `press` is a keyevent, `scroll` is a swipe, and
// `gesture` reaches the three primitives the platform actually exposes.
//
// GESTURES ARE PRIMITIVES HERE, NOT SYNTHESISED. RFC 0009 P3 moved touch, swipe
// and pinch behind one `gesture(req)` member with a closed union specifically so
// a native adapter could answer each with its own primitive, and the header of
// `gesture-types.ts` says why: "on a native engine a swipe is a PRIMITIVE, not
// three touch dispatches". That holds for two of the three:
//
//   - `swipe` -> `input swipe x1 y1 x2 y2 ms`, one platform call.
//   - `touch` -> `input motionevent DOWN|MOVE|UP x y`, one pointer per call,
//     which is the exact shape of `touch_start` / `touch_move` / `touch_end`.
//     Added in API 30; the device refuses below that by name.
//   - `pinch` -> REFUSED. There is no two-finger primitive in `adb shell input`,
//     and the ways to fake one are worse than a refusal: two concurrent `input
//     swipe` processes produce two INDEPENDENT pointer-id-0 streams, which an app
//     sees as two unrelated drags rather than a pinch, and `sendevent` against
//     `/dev/input` needs the touchscreen's device node and ABS ranges read per
//     device and is root-only off an emulator. Real multi-touch needs a
//     device-side UiAutomator2 instrumentation server, which is RFC 0008's
//     unresolved "driver integration shape" question and a second binary to ship.
//     A refusal naming that is worth more than a gesture that reports success and
//     did something else.
//
// Dependency direction (architecture doctrine section 1): tool handler ->
// ActionSubstrate (the port in `action-substrate-types.ts`) -> this
// implementation -> adb.

import type { ActionResult } from "./actionresult-types.js";
import type { ActionSubstrate } from "./action-substrate-types.js";
import type * as actions from "./actions-types.js";
import type { ElementSubstrate } from "./element-substrate-types.js";
import type { GestureRequest, GestureResult } from "./gesture-types.js";
import {
  ANDROID_KEYS,
  NATIVE_ENVELOPE_NOTE,
  androidKeyCode,
  descriptorFor,
  nativeResult,
  nativeUnsupportedAction,
  pointFor,
} from "./native-actions.js";
import {
  replaceFieldText,
  secureFieldRefusal,
  type AndroidFieldContext,
  type FieldOutcome,
} from "./android-fill.js";
import { ANDROID_SECRET_WHY, androidSecretFill } from "./android-secret-field.js";
import { blindSecretPress, type NativeSecretAccess } from "./native-secret-policy.js";
import { observeStructure } from "./native-structure.js";
import {
  NATIVE_PINCH_REFUSAL,
  SCROLL_DURATION_MS,
  clampTo,
  dispatchAndroidGesture,
  messageOf,
  probeAndDiffAndroid,
  scrollDelta,
  type AndroidStructureSource,
  type NativeInputIO,
} from "./action-substrate-android-helpers.js";

export { NATIVE_PINCH_REFUSAL };
export type { AndroidStructureSource, NativeInputIO };

export class NativeActionSubstrate implements ActionSubstrate {
  readonly engine: string;

  constructor(
    private readonly io: NativeInputIO,
    private readonly elements: ElementSubstrate,
    engine = "android-app",
    private readonly structure?: AndroidStructureSource,
    private readonly secrets?: NativeSecretAccess,
  ) {
    this.engine = engine;
  }

  private fieldContext(): AndroidFieldContext {
    return { io: this.io, structure: this.structure, secrets: this.secrets };
  }

  private async observe(run: () => Promise<ActionResult>): Promise<ActionResult> {
    return this.structure ? observeStructure(this.structure.read, run) : run();
  }

  /** `navigate` is a DEEP LINK on a native session. A native screen has no
   *  address bar, so a URL only means anything as an `android.intent.action.VIEW`
   *  intent - which is exactly how a QA flow reaches a screen directly. */
  async navigate(args: actions.NavigateArgs): Promise<ActionResult> {
    const action = { type: "navigate" as const, value: args.url };
    return this.observe(async () => {
      try {
        await this.io.openDeepLink(args.url);
        return nativeResult(action, true);
      } catch (err) {
        return nativeResult(action, false, { error: messageOf(err) });
      }
    });
  }

  /** A tap, at the point a fresh hierarchy read just returned. */
  async click(args: actions.ClickArgs): Promise<ActionResult> {
    const action = descriptorFor("click", args.target);
    if (args.target.coords) {
      return this.observe(async () => {
        try {
          await this.io.tap(args.target.coords!.x, args.target.coords!.y);
          return nativeResult(action, true);
        } catch (err) {
          return nativeResult(action, false, { error: messageOf(err) });
        }
      });
    }
    const at = await pointFor(this.elements, args.target);
    if ("error" in at) return nativeResult(action, false, { error: at.error });
    const pre = this.structure?.peek?.();
    try {
      await this.io.tap(at.point.x, at.point.y);
    } catch (err) {
      return nativeResult(action, false, { error: messageOf(err) });
    }
    const after = await probeAndDiffAndroid(
      this.elements,
      this.structure,
      pre,
      args.target,
      args.mode === "none",
    );
    return nativeResult(action, true, {
      element: after.element,
      structure: after.structure,
      warnings: after.warning ? [NATIVE_ENVELOPE_NOTE, after.warning] : [NATIVE_ENVELOPE_NOTE],
    });
  }

  /** Replace the field's value: tap it, empty it, type (`android-fill.ts`). */
  async fill(args: actions.FillArgs): Promise<ActionResult> {
    const safeAction = descriptorFor("fill", args.target);
    const action = { ...safeAction, value: args.value };
    const secret = await androidSecretFill(
      {
        secrets: this.secrets,
        io: this.io,
        elements: this.elements,
        readRoots: this.structure?.readRoots,
        engine: this.engine,
      },
      args,
    );
    if (secret.kind === "refused") return nativeResult(action, false, { error: secret.error });
    if (secret.kind === "typed") {
      // No element probe and no structure read: the result carries the alias
      // and warnings only (RFC 0019 D6).
      return nativeResult(action, true, { warnings: [NATIVE_ENVELOPE_NOTE, ...secret.warnings] });
    }
    if (args.target.coords) {
      return this.observe(async () => {
        try {
          const done = await replaceFieldText(
            this.fieldContext(),
            args.target.coords!,
            args.value,
            false,
          );
          if ("refused" in done) return nativeResult(safeAction, false, { error: done.refused });
          return nativeResult(action, true, {
            warnings: [NATIVE_ENVELOPE_NOTE, ...done.warnings],
          });
        } catch (err) {
          return nativeResult(action, false, { error: messageOf(err) });
        }
      });
    }
    const at = await pointFor(this.elements, args.target);
    if ("error" in at) return nativeResult(action, false, { error: at.error });
    const pre = this.structure?.peek?.();
    let done: FieldOutcome;
    try {
      done = await replaceFieldText(this.fieldContext(), at.point, args.value, true);
    } catch (err) {
      return nativeResult(action, false, { error: messageOf(err) });
    }
    if ("refused" in done) return nativeResult(safeAction, false, { error: done.refused });
    const after = await probeAndDiffAndroid(
      this.elements,
      this.structure,
      pre,
      args.target,
      args.mode === "none",
    );
    const probe = after.element;
    const warnings = [NATIVE_ENVELOPE_NOTE, ...done.warnings];
    return nativeResult(action, true, {
      element: probe ? { ...probe, valueRequested: args.value } : probe,
      structure: after.structure,
      warnings: after.warning ? [...warnings, after.warning] : warnings,
    });
  }

  /** A hardware or software key. A single printable character is TEXT and is
   *  typed, matching what the web engines do with `press("a")`. */
  async press(args: actions.PressArgs): Promise<ActionResult> {
    const safeAction = descriptorFor("press", args.target);
    const action = { ...safeAction, value: args.key };
    const aliasErr = blindSecretPress(this.secrets, args.key, this.engine, ANDROID_SECRET_WHY);
    if (aliasErr) return nativeResult(action, false, { error: aliasErr });
    const keycode = androidKeyCode(args.key);
    const isRawKeycode = keycode !== null && ANDROID_KEYS[args.key.toLowerCase()] === undefined;
    if (!keycode && args.key.length !== 1) {
      return nativeResult(action, false, {
        error:
          `"${args.key}" is not an Android key. Use a name (\`back\`, \`home\`, \`enter\`, ` +
          "`tab`, `escape`, `backspace`, `delete`, `menu`, `search`, `appswitch`, the four " +
          "arrows), a raw `KEYCODE_*`, or a single character to type it.",
      });
    }
    if (keycode) {
      try {
        this.io.assertKeyAllowed?.(keycode, { raw: isRawKeycode });
      } catch (err) {
        return nativeResult(action, false, { error: messageOf(err) });
      }
    }
    return this.observe(async () => {
      if (args.target) {
        const at = await pointFor(this.elements, args.target);
        if ("error" in at) return nativeResult(action, false, { error: at.error });
        if (!keycode) {
          try {
            const secErr = await secureFieldRefusal(this.fieldContext(), at.point, true);
            if (secErr) return nativeResult(safeAction, false, { error: secErr });
          } catch (err) {
            return nativeResult(action, false, { error: messageOf(err) });
          }
        }
        try {
          await this.io.tap(at.point.x, at.point.y);
        } catch (err) {
          const msg = messageOf(err);
          if (this.io.refuseSecureField || /^android-device-/.test(msg)) {
            return nativeResult(action, false, { error: msg });
          }
        }
      }
      if (!keycode) {
        try {
          const secErr = await secureFieldRefusal(this.fieldContext());
          if (secErr) return nativeResult(safeAction, false, { error: secErr });
        } catch (err) {
          return nativeResult(action, false, { error: messageOf(err) });
        }
      }
      try {
        if (keycode) await this.io.keyEvent(keycode, { raw: isRawKeycode });
        else await this.io.typeText(args.key);
      } catch (err) {
        return nativeResult(action, false, { error: messageOf(err) });
      }
      return nativeResult(action, true);
    });
  }

  /** A swipe in the opposite direction to the requested scroll. Scrolling a list
   *  DOWN means dragging the content UP, and getting that backwards is the
   *  classic native-automation bug, so the inversion is stated here once. */
  async scroll(args: actions.ScrollArgs): Promise<ActionResult> {
    const action = descriptorFor("scroll", args.target);
    const size = await this.io.screenSize();
    const delta = scrollDelta(args, size);
    if (!delta) {
      return nativeResult(action, false, {
        error:
          "`scroll` on android-app needs a direction: pass `to` (`top`/`bottom`/`left`/`right`) " +
          "or `by` ({x, y} in device pixels). Scrolling an element into view is not a native " +
          "primitive: `scroll({by})` until `snapshot` shows it.",
      });
    }
    return this.observe(async () => {
      const centre = await this.scrollCentre(args, size);
      if ("error" in centre) return nativeResult(action, false, { error: centre.error });
      const from = centre.point;
      const to = { x: from.x - delta.x, y: from.y - delta.y };
      try {
        await this.io.swipe(from, clampTo(to, size), SCROLL_DURATION_MS);
      } catch (err) {
        return nativeResult(action, false, { error: messageOf(err) });
      }
      return nativeResult(action, true);
    });
  }

  private async scrollCentre(
    args: actions.ScrollArgs,
    size: { width: number; height: number },
  ): Promise<{ point: { x: number; y: number } } | { error: string }> {
    if (!args.target) return { point: { x: size.width / 2, y: size.height / 2 } };
    return pointFor(this.elements, args.target);
  }

  async goBack(): Promise<ActionResult> {
    // The one navigation verb Android really has. `go_forward` does not exist on
    // the platform at all, which is why it refuses below.
    return this.observe(async () => {
      try {
        await this.io.keyEvent("KEYCODE_BACK");
      } catch (err) {
        return nativeResult({ type: "goBack" }, false, { error: messageOf(err) });
      }
      return nativeResult({ type: "goBack" }, true);
    });
  }

  async goForward(): Promise<ActionResult> {
    return nativeUnsupportedAction(
      "goForward",
      "has no Android analogue: the platform's navigation stack is back-only. Use `navigate` " +
        "with a deep link to reach a screen directly.",
    );
  }

  async hover(): Promise<ActionResult> {
    return nativeUnsupportedAction(
      "hover",
      "has no meaning on a touch screen: there is no pointer to rest anywhere. Use `click`, or " +
        "`gesture_swipe` for a drag.",
    );
  }

  async select(): Promise<ActionResult> {
    return nativeUnsupportedAction(
      "select",
      "is an HTML `<select>` operation. An Android picker is a normal view: `click` it open, " +
        "`snapshot`, then `click` the option.",
    );
  }

  async chooseOption(): Promise<ActionResult> {
    return nativeUnsupportedAction(
      "chooseOption",
      "is an HTML `<select>` operation. Tap the picker, `snapshot`, then tap the option.",
    );
  }

  async setViewport(): Promise<ActionResult> {
    return nativeUnsupportedAction(
      "setViewport",
      "would resize the device display. browxai does not reshape the operator's device; boot an " +
        "emulator with the screen geometry you want instead.",
    );
  }

  /** Polling `wait_for` belongs to the handler, which owns the deadline and the
   *  predicate. What this engine cannot offer is a locator-state wait, so the
   *  refusal names the loop to run instead. */
  async waitFor(): Promise<ActionResult> {
    return nativeUnsupportedAction(
      "waitFor",
      "has no locator-state equivalent on a view hierarchy. Poll `snapshot` or `verify_visible` " +
        "until the element appears; a UiAutomator dump already blocks until the window is idle.",
    );
  }

  /** The three gesture primitives. See the module header for why `pinch`
   *  refuses. */
  async gesture(req: GestureRequest): Promise<GestureResult> {
    return dispatchAndroidGesture(this.io, this.engine, req);
  }
}
