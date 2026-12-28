// Vendor-free Tier (b) re-execution harness for RFC 0007 Phase 5.
// Drives an abstract ReexecutionDriver over a ReexecutionPlan, supports
// multi-run flake verification (1..10 runs), fails closed on non-reexecutable
// archives unless allowPartial is set, and aggregates determinism and
// trustworthiness into a structured ReexecutionReport.

import type { ReplayArtifact } from "./artifact.js";
import {
  compareReexecution,
  type NetworkOutcomeRecord,
  type RecordedActionOutcome,
  type RecordedAssertionOutcome,
  type ReexecutionDiffResult,
  type ReexecutionDivergence,
  type ReexecutionRunResult,
} from "./reexecute-diff.js";
import {
  buildReexecutionPlan,
  type ReexecutionPlan,
  type ReexecutionReadiness,
  type ReexecutionRouteQueue,
  type ReexecutionStep,
} from "./reexecute-plan.js";

export type {
  NetworkOutcomeRecord,
  RecordedActionOutcome,
  RecordedAssertionOutcome,
  ReexecutionDiffResult,
  ReexecutionDivergence,
  ReexecutionPlan,
  ReexecutionReadiness,
  ReexecutionRouteQueue,
  ReexecutionRunResult,
  ReexecutionStep,
};
export { buildReexecutionPlan, compareReexecution };

export const MIN_REEXECUTE_RUNS = 1;
export const MAX_REEXECUTE_RUNS = 10;

export interface ReexecutionSessionConfig {
  runIndex: number;
  sessionId: string;
  clockOrigin: number;
  viewport?: { width: number; height: number };
  userAgent?: string;
}

export interface ReexecutionToolCallResult {
  ok: boolean;
  error?: string;
  expected?: unknown;
  actual?: unknown;
}

export interface ReexecutionCollectedSignals {
  network: readonly NetworkOutcomeRecord[];
  consoleErrorCount: number;
  consoleWarningCount?: number;
  pageErrorCount: number;
}

/** Vendor-free driver contract for re-executing a planned archive. */
export interface ReexecutionDriver {
  configureSession(config: ReexecutionSessionConfig, signal?: AbortSignal): Promise<void>;
  installRoutes(queues: readonly ReexecutionRouteQueue[], signal?: AbortSignal): Promise<void>;
  callTool(step: ReexecutionStep, signal?: AbortSignal): Promise<ReexecutionToolCallResult>;
  collectSignals(signal?: AbortSignal): Promise<ReexecutionCollectedSignals>;
  resetRun?(runIndex: number, signal?: AbortSignal): Promise<void>;
}

export interface ReexecuteOptions {
  /** Number of consecutive re-execution runs (integer 1..10, default 1). */
  runs?: number;
  /** Proceed even when plan.readiness.ready is false. Defaults to false (fail closed). */
  allowPartial?: boolean;
  /** Stop immediately when aborted; returns an aborted report without extra driver calls. */
  signal?: AbortSignal;
}

export interface ReexecutionRunReport {
  runIndex: number;
  result: ReexecutionRunResult;
  diff: ReexecutionDiffResult;
}

export interface CrossRunDivergence {
  runIndex: number;
  baselineRunIndex: number;
  divergences: ReexecutionDivergence[];
}

export type ReexecutionStatus = "completed" | "refused" | "aborted";

export interface ReexecutionReport {
  status: ReexecutionStatus;
  error?: string;
  deterministic: boolean;
  trustworthy: boolean;
  trustworthinessReasons: string[];
  crossRunConsistent: boolean;
  flaky: boolean;
  runsRequested: number;
  runsCompleted: number;
  runs: ReexecutionRunReport[];
  crossRunDivergences: CrossRunDivergence[];
  plan: ReexecutionPlan;
  caveats: string[];
}

function validateRuns(runs: number | undefined): number {
  const count = runs ?? MIN_REEXECUTE_RUNS;
  if (!Number.isInteger(count) || count < MIN_REEXECUTE_RUNS || count > MAX_REEXECUTE_RUNS) {
    throw new RangeError(
      `reexecuteArchive: runs must be an integer between ${MIN_REEXECUTE_RUNS} and ${MAX_REEXECUTE_RUNS}, got ${String(runs)}`,
    );
  }
  return count;
}

function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function computeTrustworthinessReasons(
  plan: ReexecutionPlan,
  status: ReexecutionStatus,
  deterministic: boolean,
  crossRunConsistent: boolean,
): string[] {
  const reasons: string[] = [];
  if (status === "refused") {
    reasons.push(...plan.readiness.blockingReasons);
    return reasons;
  }
  if (status === "aborted") {
    reasons.push("Re-execution was aborted before completing all requested runs.");
  }
  if (!plan.readiness.ready) {
    reasons.push(...plan.readiness.blockingReasons);
  }
  if (plan.session.truncated) {
    reasons.push(
      `Recorded archive was truncated (${plan.session.truncated.reason}) with ${plan.session.truncated.droppedEvents} dropped event(s).`,
    );
  }
  if (plan.networkSummary.redactedBodies > 0) {
    reasons.push(
      `${plan.networkSummary.redactedBodies} response body/bodies were redacted in the archive.`,
    );
  }
  if (plan.networkSummary.missingAssets > 0) {
    reasons.push(
      `${plan.networkSummary.missingAssets} content-addressed response asset(s) were missing from the archive.`,
    );
  }
  if (plan.networkSummary.missingBodies > 0) {
    reasons.push(`${plan.networkSummary.missingBodies} recorded response(s) had missing bodies.`);
  }
  if (plan.websockets.openCount > 0 || plan.websockets.frameCount > 0) {
    reasons.push("Archive contains WebSocket/SSE traffic not replayed by HTTP route queues.");
  }
  if (!crossRunConsistent) {
    reasons.push("Consecutive re-execution runs diverged from each other (flaky replay).");
  }
  if (!deterministic) {
    reasons.push("Re-execution diverged from the recorded session baseline.");
  }
  return reasons;
}

/** The recorded outcomes a run produces again: nested calls have no step. */
function repeatable<T extends { index: number; nested?: boolean }>(recorded: readonly T[]): T[] {
  return recorded.filter((o) => !o.nested).map((o, index) => ({ ...o, index }));
}

function buildCrossRunDivergences(runs: readonly ReexecutionRunReport[]): CrossRunDivergence[] {
  const first = runs[0];
  if (!first || runs.length <= 1) return [];
  const out: CrossRunDivergence[] = [];
  for (let i = 1; i < runs.length; i++) {
    const current = runs[i];
    if (!current) continue;
    const diff = compareReexecution(first.result, current.result);
    if (!diff.deterministic) {
      out.push({
        runIndex: current.runIndex,
        baselineRunIndex: first.runIndex,
        divergences: diff.divergences,
      });
    }
  }
  return out;
}

async function executeSingleRun(
  runIndex: number,
  plan: ReexecutionPlan,
  driver: ReexecutionDriver,
  signal: AbortSignal | undefined,
): Promise<ReexecutionRunReport | undefined> {
  if (signal?.aborted) return undefined;
  if (runIndex > 0 && driver.resetRun) {
    await driver.resetRun(runIndex, signal);
    if (signal?.aborted) return undefined;
  }

  const sessionConfig: ReexecutionSessionConfig = {
    runIndex,
    sessionId: plan.session.sessionId,
    clockOrigin: plan.session.clockOrigin,
    ...(plan.session.viewport ? { viewport: plan.session.viewport } : {}),
    ...(plan.session.userAgent ? { userAgent: plan.session.userAgent } : {}),
  };
  await driver.configureSession(sessionConfig, signal);
  if (signal?.aborted) return undefined;

  await driver.installRoutes(plan.routeQueues, signal);
  if (signal?.aborted) return undefined;

  const actions: RecordedActionOutcome[] = [];
  const assertions: RecordedAssertionOutcome[] = [];

  for (const step of plan.steps) {
    if (signal?.aborted) return undefined;
    let outcome: ReexecutionToolCallResult;
    try {
      outcome = await driver.callTool(step, signal);
    } catch (err) {
      if (signal?.aborted) return undefined;
      outcome = { ok: false, error: formatError(err) };
    }
    if (signal?.aborted) return undefined;

    if (step.kind === "assert") {
      assertions.push({
        index: assertions.length,
        tool: step.tool,
        ok: outcome.ok,
        ...(outcome.error !== undefined ? { error: outcome.error } : {}),
        ...(outcome.expected !== undefined ? { expected: outcome.expected } : {}),
        ...(outcome.actual !== undefined ? { actual: outcome.actual } : {}),
      });
    } else {
      actions.push({
        index: actions.length,
        tool: step.tool,
        ok: outcome.ok,
        ...(outcome.error !== undefined ? { error: outcome.error } : {}),
      });
    }
  }

  if (signal?.aborted) return undefined;
  const collected = await driver.collectSignals(signal);
  if (signal?.aborted) return undefined;

  const result: ReexecutionRunResult = {
    actions,
    assertions,
    network: [...collected.network],
    signals: {
      consoleErrorCount: collected.consoleErrorCount,
      ...(collected.consoleWarningCount !== undefined
        ? { consoleWarningCount: collected.consoleWarningCount }
        : {}),
      pageErrorCount: collected.pageErrorCount,
    },
  };
  const { actions: ran, assertions: asserted } = plan.baseline;
  const baseline = {
    ...plan.baseline,
    actions: repeatable(ran),
    assertions: repeatable(asserted),
  };
  const diff = compareReexecution(baseline, result);
  return { runIndex, result, diff };
}

export async function reexecuteArchive(
  artifact: ReplayArtifact,
  driver: ReexecutionDriver,
  options: ReexecuteOptions = {},
): Promise<ReexecutionReport> {
  const runsRequested = validateRuns(options.runs);
  const allowPartial = options.allowPartial === true;
  const signal = options.signal;
  const plan = buildReexecutionPlan(artifact);

  if (!plan.readiness.ready && !allowPartial) {
    const error = `Refusing to re-execute archive: ${plan.readiness.blockingReasons.join(" ")}`;
    return {
      status: "refused",
      error,
      deterministic: false,
      trustworthy: false,
      trustworthinessReasons: computeTrustworthinessReasons(plan, "refused", false, false),
      crossRunConsistent: false,
      flaky: false,
      runsRequested,
      runsCompleted: 0,
      runs: [],
      crossRunDivergences: [],
      plan,
      caveats: [...plan.readiness.caveats],
    };
  }

  const runs: ReexecutionRunReport[] = [];
  let aborted = signal?.aborted === true;

  for (let runIndex = 0; runIndex < runsRequested; runIndex++) {
    if (signal?.aborted) {
      aborted = true;
      break;
    }
    try {
      const report = await executeSingleRun(runIndex, plan, driver, signal);
      if (!report) {
        aborted = true;
        break;
      }
      runs.push(report);
    } catch (err) {
      if (signal?.aborted) {
        aborted = true;
        break;
      }
      throw err;
    }
  }

  const status: ReexecutionStatus = aborted ? "aborted" : "completed";
  const crossRunDivergences = buildCrossRunDivergences(runs);
  const crossRunConsistent = runs.length > 0 && crossRunDivergences.length === 0;
  const allRunsMatchedBaseline = runs.length > 0 && runs.every((r) => r.diff.deterministic);
  const deterministic = status === "completed" && allRunsMatchedBaseline && crossRunConsistent;
  const trustworthinessReasons = computeTrustworthinessReasons(
    plan,
    status,
    deterministic,
    crossRunConsistent,
  );
  const trustworthy = trustworthinessReasons.length === 0;

  return {
    status,
    ...(aborted ? { error: "Re-execution aborted by signal." } : {}),
    deterministic,
    trustworthy,
    trustworthinessReasons,
    crossRunConsistent,
    flaky: runs.length > 1 && !crossRunConsistent,
    runsRequested,
    runsCompleted: runs.length,
    runs,
    crossRunDivergences,
    plan,
    caveats: [...plan.readiness.caveats],
  };
}
