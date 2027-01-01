// `await_human`'s in-page control: when to show it and what it says.
//
// Shown for the length of one `await_human` wait when the operator channel is
// off. With the channel on, the app card stays the only answer path and nothing
// is drawn in the page. Confirm hooks and `ask-human` policies never come
// through here. The control answers through the same isolated-world `__browx`
// helper a DevTools call uses, so the wait it ends is the one this call opened;
// nothing in this module decides an answer.
//
// The copy comes from the shipped catalogs in the language the locale
// environment selects (`LC_ALL`, `LC_MESSAGES`, `LANG`). The agent's prompt and
// choices are untrusted text: cleaned to one line, URLs sanitised, cut, and set
// with `textContent` in the page.
//
// Each prompt's spec carries a random token the control sends with its
// answers, so the bridge can mark them `via: "control"`. While the control is
// shown it is the bridge's detection listener: when detection would end the
// wait, the person sees a 3 s countdown with Not yet, and Done still ends it at
// once.

import { randomBytes } from "node:crypto";
import type { BrowxBridge } from "../helper/bridge.js";
import { DETECTION_COUNTDOWN_MS } from "../helper/human-detection.js";
import { mintControlTag } from "../helper/human-control-filter.js";
import type { HumanControlKind, HumanControlSpec } from "../helper/human-control-types.js";
import { HUMAN_CONTROL_CSS } from "../helper/human-control-style.js";
import { MAX_CHOICES } from "../helper/operator-frames.js";
import { resolveLang } from "../i18n/locale.js";
import { createTranslator } from "../i18n/translate.js";
import { log } from "../util/logging.js";
import { sanitizeUrlsInText } from "../util/url-sanitizer.js";

/** A click counts only this long after the control was last shown or moved. */
export const CONTROL_ARM_MS = 600;
/** How long a counted click waits for the visibility observer before it sends. */
const CONTROL_SETTLE_MS = 250;
const MAX_PROMPT_CHARS = 500;
const MAX_CHOICE_CHARS = 100;

export interface ControlAsk {
  kind: HumanControlKind;
  prompt: string;
  choices?: string[];
  secret: boolean;
  ticket: string;
}

/** The `omittedChoices` field of an `await_human` result: how many choices the
 *  panel and the operator app leave out of a `choose` list longer than they
 *  draw. Empty when both show the whole list. */
export function omittedChoices(
  kind: string,
  choices: readonly string[] | undefined,
): { omittedChoices?: number } {
  const over = kind === "choose" ? (choices?.length ?? 0) - MAX_CHOICES : 0;
  return over > 0 ? { omittedChoices: over } : {};
}

/** One line of plain text: control characters and runs of space become one
 *  space, and format characters (bidi overrides, zero-width marks) go, so the
 *  agent's text cannot reorder or hide what the person reads. */
function oneLine(text: string, max: number): string {
  const flat = sanitizeUrlsInText(text)
    .replace(/\p{Cf}+/gu, "")
    .replace(/[\s\p{Cc}]+/gu, " ")
    .trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** The spec the page draws for `ask`. Pure apart from the random tag and
 *  token. `cue` is the session's check phrase. `mask` is the session's secret
 *  masker: the page is an egress like stderr and the operator card, so a
 *  registered secret value in the agent's prompt or choices shows as its
 *  `<NAME>` alias, masked before the text is cut. */
export function controlSpec(
  ask: ControlAsk,
  world: string,
  cue: string,
  mask: (text: string) => string = (text) => text,
): HumanControlSpec {
  const { t } = createTranslator(resolveLang({ env: process.env }).lang);
  const titles: Record<HumanControlKind, string> = {
    acknowledge: t("prompt.human.control.title.acknowledge"),
    confirm: t("prompt.human.control.title.confirm"),
    choose: t("prompt.human.control.title.choose"),
    input: t("prompt.human.control.title.input"),
  };
  const call = `__browx.input('…', "${ask.ticket}")`;
  const notice = ask.secret
    ? t("prompt.human.control.notice.secret", { world: `"${world}"`, call })
    : t("prompt.human.control.notice.input");
  const { omittedChoices: left } = omittedChoices(ask.kind, ask.choices);
  return {
    tag: mintControlTag(),
    kind: ask.kind,
    prompt: oneLine(mask(ask.prompt), MAX_PROMPT_CHARS),
    choices: (ask.choices ?? [])
      .slice(0, MAX_CHOICES)
      .map((c) => oneLine(mask(c), MAX_CHOICE_CHARS)),
    secret: ask.kind === "input" && ask.secret,
    ticket: ask.ticket,
    token: randomBytes(16).toString("hex"),
    strings: {
      region: t("prompt.human.control.region"),
      brand: t("prompt.human.control.brand"),
      cue: t("prompt.human.control.cue", { cue }),
      title: titles[ask.kind],
      done: t("prompt.human.control.button.done"),
      cancel: t("prompt.human.control.button.cancel"),
      yes: t("prompt.human.control.button.yes"),
      no: t("prompt.human.control.button.no"),
      ok: t("prompt.human.control.button.ok"),
      choice: t("prompt.human.control.choice"),
      pick: t("prompt.human.control.pick"),
      omitted: left ? t("prompt.human.control.omitted", { count: left }) : "",
      field: t("prompt.human.control.field"),
      notice,
      clickAgain: t("prompt.human.control.click-again"),
      sent: t("prompt.human.control.sent"),
      inert: t("prompt.human.control.inert"),
      notYet: t("prompt.human.control.button.not-yet"),
      // The page fills `{seconds}` as the countdown runs.
      countdown: t("prompt.human.control.countdown", { seconds: "{seconds}" }),
    },
    css: HUMAN_CONTROL_CSS,
    armMs: CONTROL_ARM_MS,
    settleMs: CONTROL_SETTLE_MS,
    countdownMs: DETECTION_COUNTDOWN_MS,
  };
}

/** Run `wait` with the control drawn in the session's pages, and take it down
 *  when `wait` settles, whichever way. */
export async function withHumanControl<T>(
  bridge: BrowxBridge,
  ask: ControlAsk,
  wait: () => Promise<T>,
): Promise<T> {
  if (bridge.usesOperatorChannel()) return wait();
  const cue = bridge.control.cue;
  log.info(`await_human: the page shows a panel for this prompt; check it reads "${cue}"`);
  const spec = controlSpec(ask, bridge.world, cue, (text) => bridge.maskText(text));
  const shown = bridge.control.show(spec);
  let unlisten: (() => void) | undefined;
  try {
    unlisten = bridge.onDetectionPending((pending) => bridge.control.countdown(pending));
    return await wait();
  } finally {
    unlisten?.();
    await shown.hide();
  }
}
