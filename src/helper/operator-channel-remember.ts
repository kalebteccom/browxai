// RFC 0025 P3/P5 operator-channel settlement helpers: advertised feature flags
// on `ready`, reconnect-downgrade abort for pending `rememberable` requests,
// and inbound `answer` validation (including fail-closed immediate deny on an
// invalid `remember` field).

import { capabilityMissing, type CapabilityConfig } from "../util/capabilities.js";
import { CLASS_LIMIT, MAX_PENDING, SESSION_LIMIT, type PromptClass } from "./operator-frames.js";
import {
  OPERATOR_DOWNGRADED,
  checkAnswer,
  isInvalidRemember,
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

/** How a request ended, sent to the daemon in `resolved`. `detected`: sign-in
 *  detection ended an `acknowledge` wait (RFC 0029); no person answered. */
export type OperatorOutcome = "approved" | "denied" | "done" | "aborted" | "timeout" | "detected";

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
    if (isInvalidRemember(p.rules, frame) && p.rules.answers.includes("deny")) {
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

/** Capabilities that let a request skip the daemon when `operator-channel` is on.
 *  A grant made by `approve_actions` is consumed before the ask, and a policy the
 *  agent moved off `ask-human` never asks. Both are the operator's own opt-ins,
 *  so this is a warning, not a refusal. */
export function operatorCombinationWarnings(caps: CapabilityConfig): string[] {
  const out: string[] = [];
  if (!capabilityMissing("self-approval", caps)) {
    out.push(
      "operator-channel is on together with self-approval: a confirm scope the agent pre-approves with approve_actions is consumed BEFORE the daemon is asked, so the daemon never sees those requests. Drop self-approval if the daemon is meant to decide every confirm hook.",
    );
  }
  if (!capabilityMissing("human-gate-override", caps)) {
    out.push(
      "operator-channel is on together with human-gate-override: the agent can move a permission, notification or file-picker policy off ask-human (or reopen a session name with a looser one), and a request on a policy that no longer asks never reaches the daemon. Drop human-gate-override if the daemon is meant to decide every such prompt.",
    );
  }
  return out;
}

/** Where the server's start-time capability list came from. `ceiling` is
 *  BROWX_CAPABILITIES from the start-time environment (the default set when it
 *  is unset), before a saved `capabilities` list narrows it. */
export interface OperatorChannelSources {
  ceiling: readonly string[];
}

/** Whether this start opens the channel. `operator-channel` is a
 *  launcher-hosted safety channel, not an agent power, so with `sources` the
 *  start-time ceiling decides: a saved list that leaves the name out does not
 *  close it. A saved list cannot open it either, because a name the ceiling
 *  leaves out is off whatever the saved list says. A saved list that leaves the
 *  name out while a variable is missing keeps the channel closed, so a start
 *  that was never handed a socket and a token does not fail on their absence.
 *  Without `sources` the decision is `caps` alone. */
export function operatorChannelWanted(
  caps: CapabilityConfig,
  handedOver: boolean,
  sources?: OperatorChannelSources,
): boolean {
  const inSavedSet = !capabilityMissing("operator-channel", caps);
  if (!sources) return inSavedSet;
  if (!sources.ceiling.includes("operator-channel")) return false;
  return inSavedSet || handedOver;
}

/** Room under the total cap, the class share and the per-session limit. */
export function hasPendingRoom(
  pending: ReadonlyMap<string, PendingOperatorRequest>,
  cls: PromptClass,
  session: string,
): boolean {
  let total = 0;
  let inClass = 0;
  let inSession = 0;
  for (const p of pending.values()) {
    total++;
    if (p.cls !== cls) continue;
    inClass++;
    if (p.session === session) inSession++;
  }
  return total < MAX_PENDING && inClass < CLASS_LIMIT[cls] && inSession < SESSION_LIMIT[cls];
}
