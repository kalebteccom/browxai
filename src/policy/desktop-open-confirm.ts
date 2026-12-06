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

import {
  operatorAskFailure,
  type OperatorChannel,
  type OperatorPrompt,
} from "../helper/operator-channel.js";
import type { ConfirmHook } from "../util/capabilities.js";
import { log } from "../util/logging.js";
import { confirmNativeDesktopApp, type ConfirmDecision } from "./confirm.js";

/** How long an open waits for the operator's answer. */
export const DESKTOP_OPEN_WAIT_MS = 90_000;

const HOOK: ConfirmHook = "native_desktop_app";
const TOOL = "open_session";

/** What the prompt is about. `identity` and `category` come from the operator's
 *  allowlist and the built-in high-reach table; `sessionId` is the agent's. */
export interface DesktopOpenAsk {
  identity: string;
  why: string;
  sessionId: string;
  category?: string;
}

export interface DesktopOpenContext {
  hooks: ReadonlySet<ConfirmHook>;
  operator: OperatorChannel | null;
  /** Tests only. */
  waitMs?: number;
}

/** The approval the operator sees. `app` and `category` are trusted facts; the
 *  summary and the session id are listed as untrusted on the wire. */
export function desktopOpenPrompt(ask: DesktopOpenAsk): OperatorPrompt {
  return {
    kind: "approval",
    scope: HOOK,
    tool: TOOL,
    summary: `${TOOL} "${ask.identity}" on this desktop (${ask.why})`,
    app: ask.identity,
    ...(ask.category ? { category: ask.category } : {}),
  };
}

function refused(reason: string): ConfirmDecision {
  return { ok: false, reason: `${HOOK}: ${reason}`, asked: true };
}

/** Why an ask that did not come back with an answer ended, in the operator's
 *  terms. The channel's errors name no path and no token. */
function failureReason(
  err: unknown,
  ask: DesktopOpenAsk,
  operator: OperatorChannel,
  waitMs: number,
): string {
  const app = `"${ask.identity}"`;
  const seconds = Math.round(waitMs / 1000);
  switch (operatorAskFailure(err)) {
    case "closed":
      return `the operator channel is closed, so nobody could approve ${TOOL} on ${app} and the session did not open.`;
    case "timeout":
      if (operator.connected?.() === false) {
        return `the operator channel's connection dropped and was not back when the ${seconds} second wait ended, so nobody approved ${TOOL} on ${app} and the session did not open. Ask the operator to check the daemon on the channel, then call again.`;
      }
      return `nobody answered the prompt for ${TOOL} on ${app} within ${seconds} seconds, so the session did not open. Ask the operator to watch for the prompt, then call again.`;
    case "full":
      return `too many requests are waiting on the operator channel, so ${TOOL} on ${app} was not asked and the session did not open. Call again once the operator has answered the others.`;
    default:
      return `the prompt for ${TOOL} on ${app} failed (${err instanceof Error ? err.message : String(err)}), so the session did not open.`;
  }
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
    // `answer.grant` is never read: an approval covers this one open.
    if (answer.decision === "approve") return { ok: true, reason: "human-approved", asked: true };
    return refused(
      `the operator denied ${TOOL} on "${ask.identity}" (${ask.why}), so the session did not open.`,
    );
  } catch (err) {
    return refused(failureReason(err, ask, operator, waitMs));
  }
}
