// Pure deterministic comparator for RFC 0007 Phase 5 re-execution.
// Compares a recorded session baseline against a single re-execution run
// across actions, assertions, network sequences, console errors and page errors.

export interface RecordedActionOutcome {
  index: number;
  tool: string;
  ok: boolean;
  error?: string;
  /** Made by another recorded call, so a re-execution does not repeat it. */
  nested?: boolean;
}

export interface RecordedAssertionOutcome {
  index: number;
  tool: string;
  ok: boolean;
  error?: string;
  expected?: unknown;
  actual?: unknown;
  nested?: boolean;
}

export interface NetworkOutcomeRecord {
  method: string;
  url: string;
  outcome: "response" | "failed" | "incomplete";
  status?: number;
  errorText?: string;
}

export interface SignalSummary {
  consoleErrorCount: number;
  consoleWarningCount?: number;
  pageErrorCount: number;
}

export interface ReexecutionBaseline {
  actions: readonly RecordedActionOutcome[];
  assertions: readonly RecordedAssertionOutcome[];
  network: readonly NetworkOutcomeRecord[];
  signals: SignalSummary;
}

export interface ReexecutionRunResult {
  actions: readonly RecordedActionOutcome[];
  assertions: readonly RecordedAssertionOutcome[];
  network: readonly NetworkOutcomeRecord[];
  signals: SignalSummary;
}

export type DivergenceCategory = "action" | "assert" | "network" | "console" | "page-error";

export type DivergenceKind =
  | "action-count"
  | "action-tool"
  | "action-outcome"
  | "action-error"
  | "assert-count"
  | "assert-tool"
  | "assert-outcome"
  | "network-count"
  | "network-request"
  | "network-outcome"
  | "network-status"
  | "console-error-count"
  | "page-error-count";

export interface ReexecutionDivergence {
  category: DivergenceCategory;
  kind: DivergenceKind;
  index?: number;
  detail: string;
  recorded?: unknown;
  reexecuted?: unknown;
}

export interface ReexecutionDiffSummary {
  actionsChecked: number;
  assertsChecked: number;
  networkChecked: number;
  divergenceCount: number;
}

export interface ReexecutionDiffResult {
  deterministic: boolean;
  divergences: ReexecutionDivergence[];
  summary: ReexecutionDiffSummary;
}

function normalizeError(value: string | undefined): string {
  return (value ?? "").trim();
}

function compareActions(
  recorded: readonly RecordedActionOutcome[],
  reexecuted: readonly RecordedActionOutcome[],
  out: ReexecutionDivergence[],
): number {
  const checked = Math.max(recorded.length, reexecuted.length);
  if (recorded.length !== reexecuted.length) {
    out.push({
      category: "action",
      kind: "action-count",
      detail: `Action count mismatch: recorded ${recorded.length}, re-executed ${reexecuted.length}.`,
      recorded: recorded.length,
      reexecuted: reexecuted.length,
    });
  }
  const pairs = Math.min(recorded.length, reexecuted.length);
  for (let i = 0; i < pairs; i++) {
    const rec = recorded[i];
    const run = reexecuted[i];
    if (!rec || !run) continue;
    if (rec.tool !== run.tool) {
      out.push({
        category: "action",
        kind: "action-tool",
        index: i,
        detail: `Action #${i} tool mismatch: recorded "${rec.tool}", re-executed "${run.tool}".`,
        recorded: rec.tool,
        reexecuted: run.tool,
      });
    }
    if (rec.ok !== run.ok) {
      out.push({
        category: "action",
        kind: "action-outcome",
        index: i,
        detail: `Action #${i} (${rec.tool}) outcome mismatch: recorded ok=${String(rec.ok)}, re-executed ok=${String(run.ok)}.`,
        recorded: { ok: rec.ok, error: rec.error },
        reexecuted: { ok: run.ok, error: run.error },
      });
      continue;
    }
    if (!rec.ok && !run.ok) {
      const recErr = normalizeError(rec.error);
      const runErr = normalizeError(run.error);
      if (recErr !== runErr) {
        out.push({
          category: "action",
          kind: "action-error",
          index: i,
          detail: `Action #${i} (${rec.tool}) error mismatch: recorded "${recErr}", re-executed "${runErr}".`,
          recorded: rec.error,
          reexecuted: run.error,
        });
      }
    }
  }
  return checked;
}

function compareAssertions(
  recorded: readonly RecordedAssertionOutcome[],
  reexecuted: readonly RecordedAssertionOutcome[],
  out: ReexecutionDivergence[],
): number {
  const checked = Math.max(recorded.length, reexecuted.length);
  if (recorded.length !== reexecuted.length) {
    out.push({
      category: "assert",
      kind: "assert-count",
      detail: `Assertion count mismatch: recorded ${recorded.length}, re-executed ${reexecuted.length}.`,
      recorded: recorded.length,
      reexecuted: reexecuted.length,
    });
  }
  const pairs = Math.min(recorded.length, reexecuted.length);
  for (let i = 0; i < pairs; i++) {
    const rec = recorded[i];
    const run = reexecuted[i];
    if (!rec || !run) continue;
    if (rec.tool !== run.tool) {
      out.push({
        category: "assert",
        kind: "assert-tool",
        index: i,
        detail: `Assertion #${i} tool mismatch: recorded "${rec.tool}", re-executed "${run.tool}".`,
        recorded: rec.tool,
        reexecuted: run.tool,
      });
    }
    if (rec.ok !== run.ok) {
      out.push({
        category: "assert",
        kind: "assert-outcome",
        index: i,
        detail: `Assertion #${i} (${rec.tool}) outcome mismatch: recorded ok=${String(rec.ok)}, re-executed ok=${String(run.ok)}.`,
        recorded: { ok: rec.ok, expected: rec.expected, actual: rec.actual },
        reexecuted: { ok: run.ok, expected: run.expected, actual: run.actual },
      });
    }
  }
  return checked;
}

function compareNetwork(
  recorded: readonly NetworkOutcomeRecord[],
  reexecuted: readonly NetworkOutcomeRecord[],
  out: ReexecutionDivergence[],
): number {
  const checked = Math.max(recorded.length, reexecuted.length);
  if (recorded.length !== reexecuted.length) {
    out.push({
      category: "network",
      kind: "network-count",
      detail: `Network exchange count mismatch: recorded ${recorded.length}, re-executed ${reexecuted.length}.`,
      recorded: recorded.length,
      reexecuted: reexecuted.length,
    });
  }
  const pairs = Math.min(recorded.length, reexecuted.length);
  for (let i = 0; i < pairs; i++) {
    const rec = recorded[i];
    const run = reexecuted[i];
    if (!rec || !run) continue;
    const recMethod = rec.method.toUpperCase();
    const runMethod = run.method.toUpperCase();
    if (recMethod !== runMethod || rec.url !== run.url) {
      out.push({
        category: "network",
        kind: "network-request",
        index: i,
        detail: `Network #${i} request mismatch: recorded ${recMethod} ${rec.url}, re-executed ${runMethod} ${run.url}.`,
        recorded: `${recMethod} ${rec.url}`,
        reexecuted: `${runMethod} ${run.url}`,
      });
    }
    if (rec.outcome !== run.outcome) {
      out.push({
        category: "network",
        kind: "network-outcome",
        index: i,
        detail: `Network #${i} (${recMethod} ${rec.url}) outcome mismatch: recorded "${rec.outcome}", re-executed "${run.outcome}".`,
        recorded: { outcome: rec.outcome, status: rec.status, errorText: rec.errorText },
        reexecuted: { outcome: run.outcome, status: run.status, errorText: run.errorText },
      });
      continue;
    }
    if (rec.outcome === "response" && rec.status !== run.status) {
      out.push({
        category: "network",
        kind: "network-status",
        index: i,
        detail: `Network #${i} (${recMethod} ${rec.url}) status mismatch: recorded ${String(rec.status)}, re-executed ${String(run.status)}.`,
        recorded: rec.status,
        reexecuted: run.status,
      });
    } else if (
      rec.outcome === "failed" &&
      normalizeError(rec.errorText) !== normalizeError(run.errorText)
    ) {
      out.push({
        category: "network",
        kind: "network-outcome",
        index: i,
        detail: `Network #${i} (${recMethod} ${rec.url}) failure mismatch: recorded "${normalizeError(rec.errorText)}", re-executed "${normalizeError(run.errorText)}".`,
        recorded: rec.errorText,
        reexecuted: run.errorText,
      });
    }
  }
  return checked;
}

function compareSignals(
  recorded: SignalSummary,
  reexecuted: SignalSummary,
  out: ReexecutionDivergence[],
): void {
  if (recorded.consoleErrorCount !== reexecuted.consoleErrorCount) {
    out.push({
      category: "console",
      kind: "console-error-count",
      detail: `Console error count mismatch: recorded ${recorded.consoleErrorCount}, re-executed ${reexecuted.consoleErrorCount}.`,
      recorded: recorded.consoleErrorCount,
      reexecuted: reexecuted.consoleErrorCount,
    });
  }
  if (recorded.pageErrorCount !== reexecuted.pageErrorCount) {
    out.push({
      category: "page-error",
      kind: "page-error-count",
      detail: `Page error count mismatch: recorded ${recorded.pageErrorCount}, re-executed ${reexecuted.pageErrorCount}.`,
      recorded: recorded.pageErrorCount,
      reexecuted: reexecuted.pageErrorCount,
    });
  }
}

export function compareReexecution(
  recorded: ReexecutionBaseline,
  reexecuted: ReexecutionRunResult,
): ReexecutionDiffResult {
  const divergences: ReexecutionDivergence[] = [];
  const actionsChecked = compareActions(recorded.actions, reexecuted.actions, divergences);
  const assertsChecked = compareAssertions(recorded.assertions, reexecuted.assertions, divergences);
  const networkChecked = compareNetwork(recorded.network, reexecuted.network, divergences);
  compareSignals(recorded.signals, reexecuted.signals, divergences);

  return {
    deterministic: divergences.length === 0,
    divergences,
    summary: {
      actionsChecked,
      assertsChecked,
      networkChecked,
      divergenceCount: divergences.length,
    },
  };
}
