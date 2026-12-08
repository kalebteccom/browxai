// The bounded wait for a `native_desktop_app` person, and the reason a wait
// that ended without an answer gives. Shared by the session open, which asks
// on the operator channel before a session exists, and by `desktop_app_launch`
// inside a session, which asks on the session's bridge. Both wait 90 seconds,
// inside the 120 seconds a `browxai call` waits, so the refusal reaches the
// caller before the caller gives up. No other confirm scope uses this bound.

import { operatorAskFailure } from "../helper/operator-protocol.js";

/** How long a `native_desktop_app` prompt waits for a person. */
export const DESKTOP_PERSON_WAIT_MS = 90_000;

export interface PersonWaitFailure {
  /** The tool the prompt holds: `open_session`, `desktop_app_launch`. */
  tool: string;
  appId: string;
  waitMs: number;
  /** False when the operator channel is known to be down at the end. */
  connected?: boolean;
  /** What did not happen, as a clause: "the session did not open". */
  outcome: string;
}

/** Why a wait for a person ended with no answer, in the operator's terms. The
 *  channel's and the bridge's errors name no socket path and no token. */
export function personWaitFailureReason(err: unknown, f: PersonWaitFailure): string {
  const app = `"${f.appId}"`;
  const seconds = Math.round(f.waitMs / 1000);
  switch (operatorAskFailure(err)) {
    case "closed":
      return `the operator channel is closed, so nobody could approve ${f.tool} on ${app} and ${f.outcome}.`;
    case "timeout":
      if (f.connected === false) {
        return `the operator channel's connection dropped and was not back when the ${seconds} second wait ended, so nobody approved ${f.tool} on ${app} and ${f.outcome}. Ask the operator to check the daemon on the channel, then call again.`;
      }
      return `nobody answered the prompt for ${f.tool} on ${app} within ${seconds} seconds, so ${f.outcome}. Ask the operator to watch for the prompt, then call again.`;
    case "full":
      return `too many requests are waiting on the operator channel, so ${f.tool} on ${app} was not asked and ${f.outcome}. Call again once the operator has answered the others.`;
    case "downgraded":
      return `the operator channel reconnected without owner-authenticated desktop prompts, so ${f.tool} on ${app} was aborted and ${f.outcome}.`;
    default:
      return `the prompt for ${f.tool} on ${app} failed (${err instanceof Error ? err.message : String(err)}), so ${f.outcome}.`;
  }
}
