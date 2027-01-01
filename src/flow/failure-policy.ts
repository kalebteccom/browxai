// RFC 0006 non-abort step failure modes: `"abort" | "continue" | "retry"`.
//
// Preserves `"abort"` as the fail-closed default for every step. Supports
// `"continue"` (record structured error and advance) and bounded `"retry"`
// (capped retry count and delay, aborting if all attempts fail). Security and
// control-flow errors (capability refusals, secret sink violations, abort
// signals, and static contract errors) are never swallowed or retried.

export const FLOW_FAILURE_MODES = ["abort", "continue", "retry"] as const;
export type FlowFailureMode = (typeof FLOW_FAILURE_MODES)[number];

/** Default retry count after the initial attempt when `onError: "retry"` is set. */
export const DEFAULT_STEP_RETRIES = 2;
/** Hard upper bound on per-step retries (total attempts = retries + 1). */
export const MAX_STEP_RETRIES = 5;
/** Default delay in milliseconds between retry attempts. */
export const DEFAULT_RETRY_DELAY_MS = 250;
/** Hard upper bound on per-retry delay in milliseconds (30 seconds). */
export const MAX_RETRY_DELAY_MS = 30_000;

export interface FlowStepFailurePolicyFields {
  /** Failure mode for this step. Defaults to `"abort"` (fail-closed). */
  onError?: FlowFailureMode;
  /** Retry count after the initial attempt (valid only when mode is `"retry"`). */
  retries?: number;
  /** Delay in ms between retries (valid only when mode is `"retry"`). */
  retryDelayMs?: number;
}

export interface FlowStepPolicyInput {
  readonly action?: string;
  readonly onError?: FlowFailureMode;
  readonly onFail?: FlowFailureMode;
  readonly retries?: number;
  readonly retryDelayMs?: number;
}

export interface FailurePolicyIssue {
  code: string;
  path: string;
  message: string;
}

export interface ResolvedStepFailurePolicy {
  readonly mode: FlowFailureMode;
  readonly retries: number;
  readonly retryDelayMs: number;
}

export function isFlowFailureMode(value: unknown): value is FlowFailureMode {
  return value === "abort" || value === "continue" || value === "retry";
}

function renderUnknown(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value);
}

/** Validate raw untrusted step failure-policy fields before Zod parsing so
 *  unsupported modes, conflicting `onFail`/`onError`, and out-of-bounds retry
 *  settings fail closed with clear, deterministic issue codes. */
export function precheckStepFailurePolicy(
  step: Record<string, unknown>,
  index: number,
  issues: FailurePolicyIssue[],
): void {
  const base = `steps[${index}]`;
  const isAssert = step.action === "assert";
  const hasOnFail = step.onFail !== undefined;
  const hasOnError = step.onError !== undefined;

  let validOnFail: FlowFailureMode | undefined;
  if (hasOnFail) {
    if (!isAssert) {
      issues.push({
        code: "unsupported-on-fail",
        path: `${base}.onFail`,
        message: 'onFail is only valid on "assert" steps; use "onError" on action and read steps',
      });
    } else if (!isFlowFailureMode(step.onFail)) {
      issues.push({
        code: "unsupported-on-fail",
        path: `${base}.onFail`,
        message:
          `assert onFail "${renderUnknown(step.onFail)}" is unsupported; ` +
          'expected "abort", "continue", or "retry"',
      });
    } else {
      validOnFail = step.onFail;
    }
  }

  let validOnError: FlowFailureMode | undefined;
  if (hasOnError) {
    if (!isFlowFailureMode(step.onError)) {
      issues.push({
        code: "unsupported-on-error",
        path: `${base}.onError`,
        message:
          `step onError "${renderUnknown(step.onError)}" is unsupported; ` +
          'expected "abort", "continue", or "retry"',
      });
    } else {
      validOnError = step.onError;
    }
  }

  if (isAssert && hasOnFail && hasOnError) {
    issues.push({
      code: "conflicting-failure-policy",
      path: `${base}.onError`,
      message: 'assert step cannot specify both "onFail" and "onError"; declare only one',
    });
  }

  const effectiveMode: FlowFailureMode = validOnError ?? validOnFail ?? "abort";
  const hasRetries = step.retries !== undefined;
  const hasRetryDelay = step.retryDelayMs !== undefined;

  if (hasRetries) {
    if (
      typeof step.retries !== "number" ||
      !Number.isInteger(step.retries) ||
      step.retries < 1 ||
      step.retries > MAX_STEP_RETRIES
    ) {
      issues.push({
        code: "invalid-retry-count",
        path: `${base}.retries`,
        message: `step retries must be an integer between 1 and ${MAX_STEP_RETRIES}`,
      });
    }
  }

  if (hasRetryDelay) {
    if (
      typeof step.retryDelayMs !== "number" ||
      !Number.isInteger(step.retryDelayMs) ||
      step.retryDelayMs < 0 ||
      step.retryDelayMs > MAX_RETRY_DELAY_MS
    ) {
      issues.push({
        code: "invalid-retry-delay",
        path: `${base}.retryDelayMs`,
        message: `step retryDelayMs must be an integer between 0 and ${MAX_RETRY_DELAY_MS}`,
      });
    }
  }

  if (
    (hasRetries || hasRetryDelay) &&
    effectiveMode !== "retry" &&
    !hasInvalidMode(step, isAssert)
  ) {
    const field = hasRetries ? "retries" : "retryDelayMs";
    issues.push({
      code: "retry-config-requires-retry-mode",
      path: `${base}.${field}`,
      message:
        `step sets ${field} but its failure mode is "${effectiveMode}"; ` +
        'set onError: "retry" (or onFail: "retry" on assert steps) to enable retries',
    });
  }
}

function hasInvalidMode(step: Record<string, unknown>, isAssert: boolean): boolean {
  if (step.onError !== undefined && !isFlowFailureMode(step.onError)) return true;
  if (isAssert && step.onFail !== undefined && !isFlowFailureMode(step.onFail)) return true;
  return false;
}

/** Resolve the normalized failure policy for a validated flow step. */
export function resolveStepFailurePolicy(step: FlowStepPolicyInput): ResolvedStepFailurePolicy {
  const mode: FlowFailureMode =
    step.action === "assert" ? (step.onError ?? step.onFail ?? "abort") : (step.onError ?? "abort");
  if (mode !== "retry") {
    return { mode, retries: 0, retryDelayMs: 0 };
  }
  return {
    mode: "retry",
    retries: step.retries ?? DEFAULT_STEP_RETRIES,
    retryDelayMs: step.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS,
  };
}

/** Return true if any step in the flow uses a non-abort failure mode. */
export function flowUsesNonAbortFailureModes(steps: readonly FlowStepPolicyInput[]): boolean {
  return steps.some((step) => resolveStepFailurePolicy(step).mode !== "abort");
}

const MAX_TIMER_MS = 2_147_483_647;

/** Abort-aware bounded delay used between step retry attempts. Resolves early
 *  and clears its timer when `signal` aborts so no timers leak. */
export function sleepWithAbort(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (Number.isNaN(delayMs) || delayMs <= 0 || signal?.aborted) return Promise.resolve();
  const boundedMs = Math.min(delayMs, MAX_TIMER_MS);
  return new Promise<void>((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, boundedMs);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
