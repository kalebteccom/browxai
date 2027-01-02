// DesktopActionSubstrate: shared ActionSubstrate for desktop-app engines
// (`macos-app`, `windows-app`, `linux-app`, RFC 0016).
//
// Every input verb enforces the daemon-side guard rails (human-first pause,
// foreground fence, window-bounds + hit-test fence, rate limits, secure-field
// protection, and `nativeAliasRefusal` when `secrets` is enabled) before calling
// the platform helper, which re-checks the last-moment fences in-process.
//
// Every mutating ActionResult verb computes `ActionResult.structure` region
// diffs through the shared `observeStructure` helper (`src/page/native-structure.ts`).

import {
  DESKTOP_EXTRA_CODES,
  type DesktopSessionHandle,
  type DesktopWindow,
  type NativePoint,
} from "../engine/index.js";
import type { SecretRegistry } from "../util/secrets.js";
import type { A11yNode } from "./a11y-types.js";
import type { ActionResult, DispatchedAction } from "./actionresult-types.js";
import type {
  ActionSubstrate,
  SubstrateDoubleClickResult,
  SubstrateDragArgs,
  SubstrateDragResult,
  SubstrateMouseResult,
  SubstrateShortcutArgs,
  SubstrateShortcutResult,
} from "./action-substrate-types.js";
import { directDispatchUnsupported } from "./actions-direct-dispatch.js";
import type * as actions from "./actions-types.js";
import {
  assertNotSecureField,
  isActionFallbackError,
  isDesktopElementRefusal,
  parseDesktopKeyChord,
  preflightDesktopInput,
  sendDesktopPointer,
  rectCenter,
  resolveDesktopElement,
  screenToWindowCoords,
  verifyPointerPoint,
  windowCoordsToScreen,
  type ResolvedDesktopElement,
} from "./desktop-action-guard.js";
import {
  descriptorFor,
  DESKTOP_ENVELOPE_NOTE,
  desktopResult,
  messageOf,
  refusedDesktopVerb,
  resolvePointTarget,
  runDesktopDrag,
  runDesktopMenuPick,
  runDesktopMouse,
  runDesktopWaitFor,
  scrollDeltas,
  wantsScrollIntoView,
  windowCenter,
  type DesktopActionDeps,
} from "./desktop-action-helpers.js";
import { DESKTOP_ACTION_MAX_AGE_MS, type DesktopScreen } from "./desktop-screen.js";
import { typeReplacing } from "./desktop-fill.js";
import { runDesktopShortcut } from "./desktop-shortcut.js";
import type { GestureRequest, GestureResult, Point } from "./gesture-types.js";
import { nativeAliasRefusal } from "./native-secrets.js";
import { observeStructure } from "./native-structure.js";
import type { RefRegistry } from "./refs.js";

/** Retained refusal code constant for read-only helpers that refuse mutations. */
export const DESKTOP_INPUT_NOT_BUILT = DESKTOP_EXTRA_CODES.inputNotBuilt;

const DESKTOP_SECRET_WHY = "the desktop helper has no scoped secret materialisation path yet";

// `host-build.ts` builds a fresh `DesktopActionSubstrate` per tool call via
// `makeSubstrates`, so keeping `lastPointer` on the instance loses it between
// `mouse_move` and a follow-up no-coords `mouse_down` / `mouse_up`. Keying on
// `DesktopSessionHandle` preserves per-session pointer position across tool
// calls (matching Playwright's `page.mouse`) and drops automatically when the
// session closes.
const lastPointerByHandle = new WeakMap<DesktopSessionHandle, NativePoint>();

export class DesktopActionSubstrate implements ActionSubstrate {
  readonly engine: string;
  private readonly deps: DesktopActionDeps;

  constructor(
    private readonly handle: DesktopSessionHandle,
    private readonly screen: DesktopScreen,
    private readonly refs: RefRegistry,
    private readonly secrets?: Pick<SecretRegistry, "names">,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {
    this.engine = handle.engine;
    this.deps = { handle, screen, refs, env };
  }

  private rememberPointer(pt: NativePoint): void {
    lastPointerByHandle.set(this.handle, pt);
  }

  private readUnprunedTree = async (): Promise<A11yNode | null> => {
    const view = await this.screen.read(this.refs, {
      maxAgeMs: DESKTOP_ACTION_MAX_AGE_MS,
      prune: false,
    });
    return view.root;
  };

  private observe(run: () => Promise<ActionResult>): Promise<ActionResult> {
    return observeStructure(this.readUnprunedTree, run);
  }

  navigate(args: actions.NavigateArgs): Promise<ActionResult> {
    return Promise.resolve(
      refusedDesktopVerb(
        this.engine,
        { type: "navigate", url: args.url },
        "desktop apps have no URL bar; use `desktop_app_launch` for allowlisted apps.",
      ),
    );
  }

  goBack(_args: actions.GoBackArgs): Promise<ActionResult> {
    return Promise.resolve(
      refusedDesktopVerb(this.engine, { type: "go_back" }, "desktop apps have no browser history."),
    );
  }

  goForward(_args: actions.GoForwardArgs): Promise<ActionResult> {
    return Promise.resolve(
      refusedDesktopVerb(
        this.engine,
        { type: "go_forward" },
        "desktop apps have no browser history.",
      ),
    );
  }

  setViewport(_args: actions.SetViewportArgs): Promise<ActionResult> {
    return Promise.resolve(
      refusedDesktopVerb(
        this.engine,
        { type: "set_viewport" },
        "resizing desktop windows is not supported in v1.",
      ),
    );
  }

  async click(args: actions.ClickArgs): Promise<ActionResult> {
    if (args.dispatch === "direct") {
      return directDispatchUnsupported(args.target, this.engine);
    }
    const action = descriptorFor("click", args.target);
    const button = args.button ?? "left";
    return this.observe(async () => {
      try {
        if (args.target.coords) {
          return await this.clickCoords(action, args.target.coords, button);
        }
        const resolved = await resolveDesktopElement(this.screen, this.refs, args.target);
        if (isDesktopElementRefusal(resolved)) {
          return desktopResult(action, false, { error: `${resolved.error}. ${resolved.hint}` });
        }
        return await this.clickElement(action, resolved, button);
      } catch (err) {
        return desktopResult(action, false, { error: messageOf(err) });
      }
    });
  }

  private async clickCoords(
    action: DispatchedAction,
    coords: Point,
    button: "left" | "right" | "middle",
  ): Promise<ActionResult> {
    const window = await this.screen.targetWindow();
    const scale = await this.screen.pixelScale(window);
    const point = windowCoordsToScreen(coords, window, scale);
    const inputTarget = await preflightDesktopInput(this.handle, window, this.env, { point });
    await sendDesktopPointer(this.handle, inputTarget, { kind: "click", at: point, button });
    this.rememberPointer(point);
    return desktopResult(action, true);
  }

  private async clickElement(
    action: DispatchedAction,
    resolved: ResolvedDesktopElement,
    button: "left" | "right" | "middle",
  ): Promise<ActionResult> {
    const el = { ref: resolved.match.ref, stillAttached: true };
    if (button === "left") {
      await preflightDesktopInput(this.handle, resolved.window, this.env);
      try {
        await this.handle.driver.act(resolved.elementPath, "press");
        return desktopResult(action, true, { element: el });
      } catch (err) {
        if (!isActionFallbackError(err, this.handle.platform)) throw err;
      }
      const center = rectCenter(resolved.raw);
      const inputTarget = await verifyPointerPoint(this.handle, resolved.window, center);
      await sendDesktopPointer(this.handle, inputTarget, { kind: "click", at: center, button });
      this.rememberPointer(center);
      return desktopResult(action, true, { element: el });
    }
    const center = rectCenter(resolved.raw);
    const inputTarget = await preflightDesktopInput(this.handle, resolved.window, this.env, {
      point: center,
    });
    await sendDesktopPointer(this.handle, inputTarget, { kind: "click", at: center, button });
    this.rememberPointer(center);
    return desktopResult(action, true, { element: el });
  }

  async fill(args: actions.FillArgs): Promise<ActionResult> {
    const action: DispatchedAction = { ...descriptorFor("fill", args.target), value: args.value };
    // Refuse `<NAME>` secret aliases BEFORE any tree read or helper round trip.
    const aliasErr = nativeAliasRefusal(this.secrets, args.value, this.engine, DESKTOP_SECRET_WHY);
    if (aliasErr) return desktopResult(action, false, { error: aliasErr });

    return this.observe(async () => {
      try {
        if (args.target.coords) {
          return await this.fillCoords(action, args.target.coords, args.value);
        }
        const resolved = await resolveDesktopElement(this.screen, this.refs, args.target);
        if (isDesktopElementRefusal(resolved)) {
          return desktopResult(action, false, { error: `${resolved.error}. ${resolved.hint}` });
        }
        return await this.fillElement(action, resolved, args.value);
      } catch (err) {
        return desktopResult(action, false, { error: messageOf(err) });
      }
    });
  }

  private async fillCoords(
    action: DispatchedAction,
    coords: Point,
    value: string,
  ): Promise<ActionResult> {
    const window = await this.screen.targetWindow();
    const scale = await this.screen.pixelScale(window);
    const point = windowCoordsToScreen(coords, window, scale);
    const inputTarget = await preflightDesktopInput(this.handle, window, this.env, { point });
    await sendDesktopPointer(this.handle, inputTarget, {
      kind: "click",
      at: point,
      button: "left",
    });
    this.rememberPointer(point);
    const notes = await typeReplacing(this.deps, inputTarget, point, value);
    return desktopResult(action, true, { warnings: [DESKTOP_ENVELOPE_NOTE, ...notes] });
  }

  private async fillElement(
    action: DispatchedAction,
    resolved: ResolvedDesktopElement,
    value: string,
  ): Promise<ActionResult> {
    assertNotSecureField(resolved.raw);
    const el = { ref: resolved.match.ref, stillAttached: true, valueRequested: value };
    const inputTarget = await preflightDesktopInput(this.handle, resolved.window, this.env);
    try {
      await this.handle.driver.setValue(resolved.elementPath, value);
      return desktopResult(action, true, { element: el });
    } catch (err) {
      if (!isActionFallbackError(err, this.handle.platform)) throw err;
    }
    const center = rectCenter(resolved.raw);
    await verifyPointerPoint(this.handle, resolved.window, center);
    await sendDesktopPointer(this.handle, inputTarget, {
      kind: "click",
      at: center,
      button: "left",
    });
    this.rememberPointer(center);
    const notes = await typeReplacing(this.deps, inputTarget, center, value);
    return desktopResult(action, true, {
      element: el,
      warnings: [DESKTOP_ENVELOPE_NOTE, ...notes],
    });
  }

  async press(args: actions.PressArgs): Promise<ActionResult> {
    const action: DispatchedAction = { ...descriptorFor("press", args.target), value: args.key };
    // Refuse `<NAME>` secret aliases BEFORE any tree read or helper round trip.
    const aliasErr = nativeAliasRefusal(this.secrets, args.key, this.engine, DESKTOP_SECRET_WHY);
    if (aliasErr) return desktopResult(action, false, { error: aliasErr });

    let chord;
    try {
      chord = parseDesktopKeyChord(args.key);
    } catch (err) {
      return desktopResult(action, false, { error: messageOf(err) });
    }

    return this.observe(async () => {
      try {
        let window: DesktopWindow;
        let resolved: ResolvedDesktopElement | undefined;
        if (args.target) {
          const found = await resolveDesktopElement(this.screen, this.refs, args.target);
          if (isDesktopElementRefusal(found)) {
            return desktopResult(action, false, { error: `${found.error}. ${found.hint}` });
          }
          assertNotSecureField(found.raw);
          resolved = found;
          window = found.window;
        } else {
          window = await this.screen.targetWindow();
        }
        const inputTarget = await preflightDesktopInput(this.handle, window, this.env);
        if (resolved) {
          await this.handle.driver.act(resolved.elementPath, "focus").catch((err: unknown) => {
            if (!isActionFallbackError(err, this.handle.platform)) throw err;
          });
        }
        await this.handle.driver.keys(inputTarget, chord);
        return desktopResult(action, true);
      } catch (err) {
        return desktopResult(action, false, { error: messageOf(err) });
      }
    });
  }

  async hover(args: actions.HoverArgs): Promise<ActionResult> {
    const action = descriptorFor("hover", args.target);
    return this.observe(async () => {
      try {
        const { point, window, resolved } = await resolvePointTarget(this.deps, args.target);
        const inputTarget = await preflightDesktopInput(this.handle, window, this.env, { point });
        await sendDesktopPointer(this.handle, inputTarget, {
          kind: "move",
          at: point,
          button: "left",
        });
        this.rememberPointer(point);
        return desktopResult(
          action,
          true,
          resolved ? { element: { ref: resolved.match.ref, stillAttached: true } } : {},
        );
      } catch (err) {
        return desktopResult(action, false, { error: messageOf(err) });
      }
    });
  }

  async scroll(args: actions.ScrollArgs): Promise<ActionResult> {
    const action = descriptorFor("scroll", args.target);
    return this.observe(async () => {
      try {
        if (wantsScrollIntoView(args) && args.target) {
          return await this.scrollIntoView(action, args.target);
        }
        const { dx, dy } = scrollDeltas(args);
        if (dx === 0 && dy === 0) {
          return desktopResult(action, false, {
            error: "scroll requires `to`, `by` with a non-zero delta, or an element target.",
          });
        }
        const loc = args.target
          ? await resolvePointTarget(this.deps, args.target)
          : await this.windowScrollPoint();
        const inputTarget = await preflightDesktopInput(this.handle, loc.window, this.env, {
          point: loc.point,
        });
        await this.handle.driver.scroll(inputTarget, loc.point, dx, dy);
        this.rememberPointer(loc.point);
        return desktopResult(action, true);
      } catch (err) {
        return desktopResult(action, false, { error: messageOf(err) });
      }
    });
  }

  private async scrollIntoView(
    action: DispatchedAction,
    target: actions.ActionTarget,
  ): Promise<ActionResult> {
    const resolved = await resolveDesktopElement(this.screen, this.refs, target);
    if (isDesktopElementRefusal(resolved)) {
      return desktopResult(action, false, { error: `${resolved.error}. ${resolved.hint}` });
    }
    await preflightDesktopInput(this.handle, resolved.window, this.env);
    await this.handle.driver.act(resolved.elementPath, "scrollToVisible");
    return desktopResult(action, true, {
      element: { ref: resolved.match.ref, stillAttached: true },
    });
  }

  private async windowScrollPoint(): Promise<{ window: DesktopWindow; point: NativePoint }> {
    const window = await this.screen.targetWindow();
    return { window, point: windowCenter(window) };
  }

  select(args: actions.SelectArgs): Promise<ActionResult> {
    const first = args.values[0];
    if (!first) {
      return Promise.resolve(
        desktopResult(descriptorFor("select", args.target), false, {
          error: "select requires at least one value.",
        }),
      );
    }
    if (args.values.length > 1) {
      return Promise.resolve(
        desktopResult(descriptorFor("select", args.target), false, {
          error:
            `select picks one option on a desktop session and got ${args.values.length} values. ` +
            "Nothing was selected. Call it once per option.",
        }),
      );
    }
    const action: DispatchedAction = { ...descriptorFor("select", args.target), value: first };
    return this.observe(() =>
      runDesktopMenuPick(this.deps, action, args.target, first, true).catch((err: unknown) =>
        desktopResult(action, false, { error: messageOf(err) }),
      ),
    );
  }

  chooseOption(args: actions.ChooseOptionArgs): Promise<ActionResult> {
    const action: DispatchedAction = {
      ...descriptorFor("choose_option", args.target),
      value: args.option,
    };
    return this.observe(() =>
      runDesktopMenuPick(this.deps, action, args.target, args.option, args.exact ?? true).catch(
        (err: unknown) => desktopResult(action, false, { error: messageOf(err) }),
      ),
    );
  }

  waitFor(args: actions.WaitForArgs): Promise<ActionResult> {
    return runDesktopWaitFor(this.deps, args);
  }

  async doubleClick(target: actions.ActionTarget): Promise<SubstrateDoubleClickResult> {
    const { point, window } = await resolvePointTarget(this.deps, target);
    const scale = await this.screen.pixelScale(window);
    const inputTarget = await preflightDesktopInput(this.handle, window, this.env, { point });
    await sendDesktopPointer(this.handle, inputTarget, {
      kind: "doubleClick",
      at: point,
      button: "left",
    });
    this.rememberPointer(point);
    return { ok: true, point: screenToWindowCoords(point, window, scale) };
  }

  drag(args: SubstrateDragArgs): Promise<SubstrateDragResult> {
    return runDesktopDrag(this.deps, args, (pt) => {
      this.rememberPointer(pt);
    });
  }

  mouse(phase: "down" | "move" | "up", coords?: Point): Promise<SubstrateMouseResult> {
    return runDesktopMouse(this.deps, phase, coords, lastPointerByHandle.get(this.handle), (pt) => {
      this.rememberPointer(pt);
    });
  }

  shortcut(args: SubstrateShortcutArgs): Promise<SubstrateShortcutResult> {
    return runDesktopShortcut(this.deps, args, this.secrets);
  }

  gesture(req: GestureRequest): Promise<GestureResult> {
    return Promise.resolve({
      kind: "refusal",
      engine: this.engine,
      error: `gesture "${req.kind}" is not supported on the "${this.engine}" engine: desktop apps have no touch pipeline.`,
      hint: "Use pointer actions (`click`, `double_click`, `drag`, `scroll`, `mouse_move`) instead.",
    });
  }
}
