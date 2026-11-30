// DesktopRefusingActionSubstrate: ActionSubstrate for desktop sessions before
// the input slice lands. Every action method refuses cleanly with
// `desktop-input-not-built` in an `ActionResult` (or `GestureRefusal`) instead
// of throwing out of a proxy.

import { DESKTOP_EXTRA_CODES } from "../engine/index.js";
import type { ActionResult, DispatchedAction } from "./actionresult-types.js";
import type { ActionSubstrate } from "./action-substrate-types.js";
import type * as actions from "./actions-types.js";
import type { GestureRequest, GestureResult } from "./gesture-types.js";
import { estimateTokens } from "../util/tokens.js";

/** Refusal code returned by every action verb in a read-only desktop build. */
export const DESKTOP_INPUT_NOT_BUILT = DESKTOP_EXTRA_CODES.inputNotBuilt;

function refusedAction(engine: string, action: DispatchedAction): Promise<ActionResult> {
  const error =
    `${DESKTOP_INPUT_NOT_BUILT}: "${action.type}" is not available on the ${engine} engine in ` +
    "this read-only desktop build. Observation tools (`snapshot`, `find`, `text_search`, " +
    "`verify_*`, `screenshot`, `screenshot_region`) work now; desktop input lands in a later slice.";
  const body = {
    ok: false,
    action,
    navigation: { changed: false, from: "", to: "", kind: null },
    structure: { appeared: [], removed: [], newTabs: [] },
    console: { errors: [], warnings: 0 },
    pageErrors: [],
    network: { summary: { total: 0, byType: {}, failed: 0 } },
    warnings: [],
    error,
  };
  return Promise.resolve({ ...body, tokensEstimate: estimateTokens(JSON.stringify(body)) });
}

export class DesktopRefusingActionSubstrate implements ActionSubstrate {
  constructor(readonly engine: string) {}

  navigate(args: actions.NavigateArgs): Promise<ActionResult> {
    return refusedAction(this.engine, { type: "navigate", url: args.url });
  }

  click(_args: actions.ClickArgs): Promise<ActionResult> {
    return refusedAction(this.engine, { type: "click" });
  }

  fill(_args: actions.FillArgs): Promise<ActionResult> {
    return refusedAction(this.engine, { type: "fill" });
  }

  press(args: actions.PressArgs): Promise<ActionResult> {
    return refusedAction(this.engine, { type: "press", value: args.key });
  }

  hover(_args: actions.HoverArgs): Promise<ActionResult> {
    return refusedAction(this.engine, { type: "hover" });
  }

  select(_args: actions.SelectArgs): Promise<ActionResult> {
    return refusedAction(this.engine, { type: "select" });
  }

  scroll(_args: actions.ScrollArgs): Promise<ActionResult> {
    return refusedAction(this.engine, { type: "scroll" });
  }

  goBack(_args: actions.GoBackArgs): Promise<ActionResult> {
    return refusedAction(this.engine, { type: "go_back" });
  }

  goForward(_args: actions.GoForwardArgs): Promise<ActionResult> {
    return refusedAction(this.engine, { type: "go_forward" });
  }

  chooseOption(_args: actions.ChooseOptionArgs): Promise<ActionResult> {
    return refusedAction(this.engine, { type: "choose_option" });
  }

  setViewport(_args: actions.SetViewportArgs): Promise<ActionResult> {
    return refusedAction(this.engine, { type: "set_viewport" });
  }

  waitFor(_args: actions.WaitForArgs): Promise<ActionResult> {
    return refusedAction(this.engine, { type: "wait_for" });
  }

  gesture(req: GestureRequest): Promise<GestureResult> {
    return Promise.resolve({
      kind: "refusal",
      engine: this.engine,
      error: `${DESKTOP_INPUT_NOT_BUILT}: gesture "${req.kind}" is not available on the ${this.engine} engine in this read-only desktop build.`,
      hint: "Use read-only observation tools (`snapshot`, `find`, `screenshot`, `screenshot_region`).",
    });
  }
}
