// What two recordings were asked to do, compared: the arguments of each step and
// the expected and actual values of each assertion. The behavioural comparator
// reads tool names and outcomes only. The `session` a call named and the `eN`
// refs it used differ between recordings of one flow, so neither counts.

import type { ReexecutionPlan } from "./reexecute-plan.js";

export type ArchiveInputDiffKind = "step-count" | "step-args" | "assert-expected" | "assert-actual";

export interface ArchiveInputDiffEntry {
  readonly kind: ArchiveInputDiffKind;
  readonly index?: number;
  readonly tool?: string;
  readonly baseline: unknown;
  readonly candidate: unknown;
  readonly detail: string;
}

const REF_KEY = /refs?$/i;
const REF_VALUE = /^e\d+$/;

type Rec = Record<string, unknown>;

const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);

/** `value` with object keys sorted and every ref reduced to `eN`. */
function normal(value: unknown, key = "", depth = 0): unknown {
  if (depth > 16) return value;
  if (typeof value === "string") {
    return REF_KEY.test(key) && REF_VALUE.test(value) ? "eN" : value;
  }
  if (Array.isArray(value)) return value.map((v: unknown) => normal(v, key, depth + 1));
  if (!isRec(value)) return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((k) => [k, normal(value[k], k, depth + 1)]),
  );
}

/** Call arguments without the session, in the call and in the calls it holds. */
function withoutSession(args: unknown, depth = 0): unknown {
  if (!isRec(args) || depth > 8) return args;
  const out: Rec = { ...args };
  delete out.session;
  const inner = (call: unknown): unknown =>
    isRec(call) && isRec(call.args)
      ? { ...call, args: withoutSession(call.args, depth + 1) }
      : call;
  if (Array.isArray(out.calls)) out.calls = out.calls.map(inner);
  if (out.action !== undefined) out.action = inner(out.action);
  return out;
}

const same = (a: unknown, b: unknown): boolean =>
  JSON.stringify(normal(a)) === JSON.stringify(normal(b));

function differingKeys(a: unknown, b: unknown): string {
  const left = isRec(a) ? a : {};
  const right = isRec(b) ? b : {};
  const keys = [...new Set([...Object.keys(left), ...Object.keys(right)])].sort();
  return keys.filter((k) => !same({ [k]: left[k] }, { [k]: right[k] })).join(", ");
}

function compareSteps(
  baseline: ReexecutionPlan,
  candidate: ReexecutionPlan,
  out: ArchiveInputDiffEntry[],
): void {
  const [a, b] = [baseline.steps.length, candidate.steps.length];
  if (a !== b) {
    out.push({
      kind: "step-count",
      baseline: a,
      candidate: b,
      detail: `Step count differs: baseline ${a}, candidate ${b}.`,
    });
  }
  baseline.steps.forEach((step, index) => {
    const other = candidate.steps[index];
    if (!other || other.tool !== step.tool) return;
    const left = withoutSession(step.args ?? {});
    const right = withoutSession(other.args ?? {});
    if (same(left, right)) return;
    out.push({
      kind: "step-args",
      index,
      tool: step.tool,
      baseline: left,
      candidate: right,
      detail: `Step #${index} (${step.tool}) ran with different arguments: ${differingKeys(left, right)}.`,
    });
  });
}

function compareAssertedValues(
  baseline: ReexecutionPlan,
  candidate: ReexecutionPlan,
  out: ArchiveInputDiffEntry[],
): void {
  baseline.assertions.forEach((assertion, index) => {
    const other = candidate.assertions[index];
    if (!other || other.tool !== assertion.tool) return;
    for (const field of ["expected", "actual"] as const) {
      if (same(assertion[field], other[field])) continue;
      out.push({
        kind: `assert-${field}`,
        index,
        tool: assertion.tool,
        baseline: assertion[field],
        candidate: other[field],
        detail: `Assertion #${index} (${assertion.tool}) has a different ${field} value.`,
      });
    }
  });
}

export function compareInputs(
  baseline: ReexecutionPlan,
  candidate: ReexecutionPlan,
): ArchiveInputDiffEntry[] {
  const out: ArchiveInputDiffEntry[] = [];
  compareSteps(baseline, candidate, out);
  compareAssertedValues(baseline, candidate, out);
  return out;
}
