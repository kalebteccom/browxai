// The `native_desktop_app` prompt at desktop-app session open. It runs before
// the session exists, so there is no session bridge to ask on: the prompt goes
// straight to the server's operator channel, the only human channel that has no
// page. With no channel the decision is `confirmNativeDesktopApp`'s, word for
// word, and so is the decision when the hook is left out of
// BROWX_CONFIRM_REQUIRED.
//
// The rules `confirmPersonOnly` holds stay: no pre-approval is consulted, so
// `approve_actions` cannot answer it, and an answer's grant is ignored, so a
// person answers every open. The wait is 90 seconds, well inside the 120 second
// budget a `browxai call` gives the call that is waiting on it, so an
// unanswered prompt refuses with its reason before the caller gives up.

import type { OperatorChannel, OperatorPrompt } from "../helper/operator-channel.js";
import type { ConfirmHook } from "../util/capabilities.js";
import { log } from "../util/logging.js";
import { confirmNativeDesktopApp, type ConfirmDecision } from "./confirm.js";
import { desktopAppPrompt, type DesktopAppAsk } from "./desktop-app-prompt.js";
import { DESKTOP_PERSON_WAIT_MS, personWaitFailureReason } from "./person-wait.js";

/** How long an open waits for the operator's answer. */
export const DESKTOP_OPEN_WAIT_MS = DESKTOP_PERSON_WAIT_MS;

const HOOK: ConfirmHook = "native_desktop_app";
const TOOL = "open_session";

/** What the prompt is about. `identity` and `category` come from the operator's
 *  allowlist and the built-in high-reach table; `sessionId` is the agent's. */
export interface DesktopOpenAsk extends DesktopAppAsk {
  sessionId: string;
}

export interface DesktopOpenContext {
  hooks: ReadonlySet<ConfirmHook>;
  operator: OperatorChannel | null;
  /** Tests only. */
  waitMs?: number;
}

/** What an approved open lets the session do beyond reaching the app (RFC 0021
 *  section 4.1 and Q5). Each one that applies is named in the prompt, so a
 *  person never approves a session whose reach the text leaves out. */
export interface DesktopOpenSettings {
  /** The app is on BROWX_DESKTOP_AX_TREE_APPS. */
  axTree: boolean;
  /** The app is on BROWX_DESKTOP_AX_ENHANCED_APPS. */
  axEnhanced?: boolean;
  /** Background Accessibility input is on. No release turns it on yet, so
   *  every caller passes false until its setting exists. */
  backgroundAx: boolean;
}

/** The prompt sentence for an app on BROWX_DESKTOP_AX_TREE_APPS. */
export const AX_TREE_OPEN_WHY =
  "the session turns on the app's web accessibility tree until it closes; browser origin " +
  "rules and the byob_action hold do not apply, so the session can act on any site this " +
  "window shows";

/** The prompt sentence for an app on BROWX_DESKTOP_AX_ENHANCED_APPS. */
export const AX_ENHANCED_OPEN_WHY =
  "the session also turns on the app's screen-reader mode until it closes. Other apps with " +
  "accessibility access can read more of what the app shows, and its windows may animate or " +
  "move differently.";

/** The prompt sentence for background Accessibility input. */
export const BACKGROUND_AX_OPEN_WHY =
  "background Accessibility input is on, so actions can run without bringing the window " +
  "to the front";

/** The `why` an open asks with: the app policy's reason, then a sentence for
 *  each setting that applies. */
export function desktopOpenWhy(why: string, settings: DesktopOpenSettings): string {
  return [
    why,
    ...(settings.axTree ? [AX_TREE_OPEN_WHY] : []),
    ...(settings.axEnhanced ? [AX_ENHANCED_OPEN_WHY] : []),
    ...(settings.backgroundAx ? [BACKGROUND_AX_OPEN_WHY] : []),
  ].join("; ");
}

/** The approval the operator sees, from the builder `desktop_app_launch` uses
 *  too. The session id is listed as untrusted on the wire. */
export function desktopOpenPrompt(ask: DesktopOpenAsk): OperatorPrompt {
  return desktopAppPrompt(TOOL, ask);
}

function refused(reason: string): ConfirmDecision {
  return { ok: false, reason: `${HOOK}: ${reason}`, asked: true };
}

/** Decide a desktop-app session open that the app policy sends to a person. */
export async function confirmDesktopOpen(
  ask: DesktopOpenAsk,
  ctx: DesktopOpenContext,
): Promise<ConfirmDecision> {
  const { operator } = ctx;
  if (!operator || !ctx.hooks.has(HOOK)) {
    // Today's refusal, wording and all: the hook is off, or nobody can be asked.
    return confirmNativeDesktopApp(TOOL, ask.identity, ask.why, {
      hooks: ctx.hooks,
      policy: { allowed: [], blocked: [] },
      bridge: null,
      isByob: false,
    });
  }
  const waitMs = ctx.waitMs ?? DESKTOP_OPEN_WAIT_MS;
  log.info(`confirm ${TOOL} on the desktop: ${ask.identity} (${ask.why})`, {
    session: ask.sessionId,
    answer: "on the operator channel",
  });
  try {
    const answer = await operator.ask({
      session: ask.sessionId,
      timeoutMs: waitMs,
      // No session yet, so no secret has been registered to mask.
      mask: (v) => v,
      prompt: desktopOpenPrompt(ask),
    });
    // `answer.grant` is never read: `approve_actions` never answers this hook.
    // Defense in depth: reject invalid `remember` values even from custom
    // OperatorChannel implementations (RFC 0025 section 3.6: an invalid answer is a deny).
    if (answer.remember !== undefined) {
      const validRemember =
        answer.decision === "approve" &&
        ask.rememberable === true &&
        (answer.remember === "saved" || answer.remember === "failed");
      if (!validRemember) {
        return refused(
          `invalid-answer: unexpected remember value on ${TOOL} for "${ask.identity}", so the session did not open.`,
        );
      }
    }
    if (answer.decision === "approve") {
      return {
        ok: true,
        reason: "human-approved",
        asked: true,
        ...(answer.remember !== undefined ? { remember: answer.remember } : {}),
      };
    }
    return refused(
      `the operator denied ${TOOL} on "${ask.identity}" (${ask.why}), so the session did not open.`,
    );
  } catch (err) {
    return refused(
      personWaitFailureReason(err, {
        tool: TOOL,
        appId: ask.identity,
        waitMs,
        ...(operator.connected ? { connected: operator.connected() } : {}),
        outcome: "the session did not open",
      }),
    );
  }
}
