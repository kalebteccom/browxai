// RFC 0025 P3/P5 operator-channel settlement helpers: advertised feature flags
// on `ready`, reconnect-downgrade abort for pending `rememberable` requests,
// and inbound `answer` validation (including fail-closed immediate deny on an
// invalid `remember` field).

import type { PromptClass } from "./operator-frames.js";
import {
  OPERATOR_DOWNGRADED,
  checkAnswer,
  type AnswerRules,
  type OperatorDecision,
  type OperatorGrant,
  type OperatorRemember,
} from "./operator-protocol.js";

export const DESKTOP_PROMPT_V2_FEATURE = "desktop-prompt-v2";

export interface OperatorAnswer {
  decision: OperatorDecision;
  value?: unknown;
  grant?: OperatorGrant;
  remember?: OperatorRemember;
}

export type OperatorOutcome = "approved" | "denied" | "done" | "aborted" | "timeout";

export interface PendingOperatorRequest {
  id: string;
  cls: PromptClass;
  session: string;
  frame: Record<string, unknown>;
  rules: AnswerRules;
  timer: NodeJS.Timeout;
  settle: (r: { answer: OperatorAnswer } | { error: Error }) => void;
}

export type FrameSender = (frame: Record<string, unknown>) => void;

const OUTCOME: Record<OperatorDecision, OperatorOutcome> = {
  approve: "approved",
  deny: "denied",
  done: "done",
  abort: "aborted",
};

/** Extract string feature flags advertised in a daemon `ready` frame. */
export function parseReadyFeatures(frame: Record<string, unknown>): Set<string> {
  const features = new Set<string>();
  if (Array.isArray(frame.features)) {
    for (const feat of frame.features) {
      if (typeof feat === "string") features.add(feat);
    }
  }
  return features;
}

/** Reconcile pending requests after the daemon connects or reconnects.
 *  Requests made while the channel was down, or sent to a daemon that
 *  restarted, go out again under the same id. A pending `rememberable`
 *  request is aborted with OPERATOR_DOWNGRADED if the reconnected daemon
 *  no longer advertises `desktop-prompt-v2`, so it fails closed without
 *  counting as a human denial toward the prompt cooldown. */
export function reconcilePendingOnReady(
  pending: ReadonlyMap<string, PendingOperatorRequest>,
  features: ReadonlySet<string>,
  send: FrameSender,
): void {
  const v2 = features.has(DESKTOP_PROMPT_V2_FEATURE);
  for (const p of [...pending.values()]) {
    if (p.rules.rememberable && !v2) {
      send({ type: "resolved", id: p.id, outcome: "aborted", by: "browxai" });
      p.settle({ error: new Error(OPERATOR_DOWNGRADED) });
    } else {
      send(p.frame);
    }
  }
}

/** Validate and settle an inbound `answer` frame against `pending`. */
export function handleOperatorAnswer(
  frame: Record<string, unknown>,
  pending: ReadonlyMap<string, PendingOperatorRequest>,
  send: FrameSender,
): void {
  const id = typeof frame.id === "string" ? frame.id : "";
  const p = pending.get(id);
  if (!p) {
    send({ type: "error", id: id.slice(0, 64), code: "unknown-request" });
    return;
  }
  const check = checkAnswer(p.rules, frame);
  if (!check.ok) {
    send({ type: "error", id, code: check.code });
    // RFC 0025 section 3.6: an invalid `remember` field is treated as a deny
    // immediately so the prompt does not hang waiting for timeout.
    if (frame.remember !== undefined && p.rules.answers.includes("deny")) {
      send({ type: "resolved", id, outcome: "denied", by: "browxai" });
      p.settle({ answer: { decision: "deny" } });
    }
    return;
  }
  send({ type: "resolved", id, outcome: OUTCOME[check.decision], by: "operator" });
  p.settle({
    answer: {
      decision: check.decision,
      ...(check.value !== undefined ? { value: check.value } : {}),
      ...(check.grant ? { grant: check.grant } : {}),
      ...(check.remember !== undefined ? { remember: check.remember } : {}),
    },
  });
}
