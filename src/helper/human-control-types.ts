// Shapes the in-page `await_human` control and its server side share. Plain
// data only: they cross CDP as `Runtime.callFunctionOn` arguments and results.

export type HumanControlKind = "acknowledge" | "confirm" | "choose" | "input";

/** Copy for one prompt, already in the person's language. */
export interface HumanControlStrings {
  region: string;
  brand: string;
  /** The session's check phrase line, which the page cannot read. */
  cue: string;
  title: string;
  done: string;
  cancel: string;
  yes: string;
  no: string;
  ok: string;
  choice: string;
  field: string;
  notice: string;
  clickAgain: string;
  sent: string;
  /** Shown while a page dialog makes the control unclickable. */
  inert: string;
}

export interface HumanControlSpec {
  /** The host's tag name, random per prompt. */
  tag: string;
  kind: HumanControlKind;
  /** The agent's prompt, cleaned to one line. Shown as text, never as markup. */
  prompt: string;
  choices: string[];
  secret: boolean;
  ticket: string;
  strings: HumanControlStrings;
  css: string;
  armMs: number;
  settleMs: number;
}

export type HumanControlOp = "boot" | "show" | "hide" | "suspend" | "resume" | "state";

/** What the control reports back. `refused` counts clicks that did not count,
 *  and `notice` names the last reason, for logs and tests. */
export interface HumanControlState {
  top: boolean;
  shown: boolean;
  armed: boolean;
  visible: boolean;
  sent: boolean;
  /** The page fought the control (20 changes in 10 s): it is down for the
   *  rest of this prompt and refuses every click. */
  gaveUp: boolean;
  tampered: number;
  refused: number;
  notice: string;
  /** How many times the visibility observer reported the panel not visible. */
  hidden: number;
  /** The shown host's tag, or "" when nothing is shown. */
  tag: string;
  /** True when the constructed stylesheet applied (the panel lays out as a grid). */
  styled: boolean;
  /** True while a page dialog or `inert` makes the control unclickable. */
  inert: boolean;
  /** The button the pointer rests on, how long it has, and how long focus has
   *  been where it is. */
  hover: string;
  hoverMs: number;
  focusMs: number;
}
