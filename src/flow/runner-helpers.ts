// Pure runtime helpers for the RFC 0006 direct flow execution engine
// (`src/flow/runner.ts`): parameter hygiene, capability enforcement,
// defense-in-depth secret template interpolation, and typed output binding.

import type { Capability } from "../util/capabilities.js";
import { DENIED_IDENTIFIERS, type FlowCompileError } from "./compile-shared.js";
import { resolveStepFailurePolicy, sleepWithAbort } from "./failure-policy.js";
import {
  FlowInterpolationError,
  findSecretPlaceholders,
  resolveTemplate,
  type FlowInputScalar,
} from "./interpolation.js";
import type { FlowOutputSpec, FlowOutputType, FlowStep } from "./schema.js";
import {
  FlowAssertionError,
  FlowRunError,
  type FlowRunErrorCode,
  type FlowStepErrorRecord,
} from "./runner-types.js";

export function validateParamKeys(params: Readonly<Record<string, unknown>>): void {
  if (typeof params !== "object" || params === null || Array.isArray(params)) {
    throw new FlowRunError("input-resolution-failed", "flow params must be a plain object");
  }
  for (const key of Object.keys(params)) {
    if (DENIED_IDENTIFIERS.has(key)) {
      throw new FlowRunError("unsafe-identifier", `forbidden input key "${key}"`);
    }
  }
}

export function mapCompileError(err: FlowCompileError): FlowRunError {
  const code: FlowRunErrorCode =
    err.code === "unsupported-target" || err.code === "secret-input-requires-daemon"
      ? "invalid-flow"
      : err.code;
  return new FlowRunError(code, err.message, {
    issues: err.issues,
    diagnostics: err.diagnostics,
    cause: err,
  });
}

export function enforceRunCapabilities(
  required: readonly Capability[],
  granted: ReadonlySet<Capability> | readonly Capability[] | undefined,
): void {
  if (granted !== undefined) {
    const allowed = granted instanceof Set ? granted : new Set(granted);
    const missing = required.filter((cap) => !allowed.has(cap));
    if (missing.length > 0) {
      throw new FlowRunError(
        "capability-refused",
        `missing required capability: ${missing.join(", ")}. Grant them in BROWX_CAPABILITIES.`,
        { missingCapabilities: missing },
      );
    }
    return;
  }
  if (required.includes("secrets")) {
    throw new FlowRunError(
      "capability-refused",
      'flow declares type "secret" input(s) requiring the "secrets" capability; grant "secrets" in BROWX_CAPABILITIES',
      { missingCapabilities: ["secrets"] },
    );
  }
}

export function interpStepTemplate(
  text: string,
  inputs: Readonly<Record<string, FlowInputScalar>>,
  stepId: string,
  secretInputs: ReadonlySet<string>,
  allowSecret: boolean,
): string {
  if (!allowSecret && secretInputs.size > 0) {
    const scan = findSecretPlaceholders(text, secretInputs);
    if (scan.found.length > 0 || scan.limitExceeded) {
      throw new FlowRunError(
        "secret-input-unsafe-sink",
        `step "${stepId}": secret input placeholder is only permitted inside a "fill" step value`,
        { stepId },
      );
    }
  }
  try {
    return resolveTemplate(text, inputs, { secretInputs, allowSecret });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const code: FlowRunErrorCode =
      err instanceof FlowInterpolationError && err.code === "secret-input-unsafe-sink"
        ? "secret-input-unsafe-sink"
        : "input-resolution-failed";
    throw new FlowRunError(code, `step "${stepId}": ${msg}`, {
      stepId,
      cause: err,
    });
  }
}

function matchesOutputType(value: unknown, expected: FlowOutputType): boolean {
  switch (expected) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "boolean":
      return typeof value === "boolean";
    case "array":
      return Array.isArray(value);
    case "object":
      return typeof value === "object" && value !== null && !Array.isArray(value);
  }
}

function describeOutputValue(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number" && !Number.isFinite(value)) return "non-finite number";
  return typeof value;
}

export function bindFlowOutputs(
  specs: Readonly<Record<string, FlowOutputSpec>>,
  stepResults: ReadonlyMap<string, unknown>,
): Record<string, unknown> {
  const outputs: Record<string, unknown> = {};
  for (const [name, spec] of Object.entries(specs)) {
    const dot = spec.from.indexOf(".");
    const stepId = spec.from.slice(dot + 1);
    if (!stepResults.has(stepId)) {
      throw new FlowRunError(
        "missing-step-result",
        `output "${name}" references step "${stepId}" which produced no result`,
        { stepId },
      );
    }
    const value = stepResults.get(stepId);
    if (!matchesOutputType(value, spec.type)) {
      throw new FlowRunError(
        "output-type-mismatch",
        `output "${name}" from "${spec.from}" expects ${spec.type}, got ${describeOutputValue(value)}`,
        { stepId },
      );
    }
    outputs[name] = value;
  }
  return outputs;
}

const NON_RECOVERABLE_ERROR_CODES: ReadonlySet<FlowRunErrorCode> = new Set([
  "aborted",
  "capability-refused",
  "policy-refused",
  "secret-input-unsafe-sink",
  "invalid-flow",
  "strict-stability-refused",
  "unsafe-identifier",
  "input-resolution-failed",
]);

/** Errors that represent security gates, abort signals, or static contract
 *  violations must never be swallowed by `continue` or retried by `retry`. */
export function isNonRecoverableStepError(err: FlowRunError): boolean {
  if (NON_RECOVERABLE_ERROR_CODES.has(err.code)) return true;
  if (err.cause instanceof Error && err.cause.name === "DaemonCapabilityRefusedError") {
    return true;
  }
  return false;
}

export function normalizeStepError(err: unknown, stepId: string): FlowRunError {
  if (err instanceof FlowRunError) return err;
  const msg = err instanceof Error ? err.message : String(err);
  const code: FlowRunErrorCode =
    err instanceof Error && err.name === "DaemonPolicyRefusedError"
      ? "policy-refused"
      : "step-execution-failed";
  return new FlowRunError(code, `step "${stepId}" failed: ${msg}`, {
    stepId,
    cause: err,
  });
}

/** An action or `eval_js` step that may already have run, because its daemon call
 *  got no answer or the failure does not show it stopped before dispatch, is never
 *  sent a second time. */
function mayHaveActed(step: FlowStep, err: FlowRunError): boolean {
  const acts = "read" in step ? step.read === "eval_js" : step.action !== "assert";
  if (!acts) return false;
  if (!(err.cause instanceof Error)) return false;
  if (err.cause.name === "DaemonTransportLostError") return true;
  return (err.cause as { mayHaveDispatched?: unknown }).mayHaveDispatched === true;
}

export interface StepExecutionOutcome {
  readonly ok: boolean;
  readonly result: unknown;
}

export interface ExecuteWithPolicyContext {
  readonly step: FlowStep;
  readonly signal?: AbortSignal;
  readonly sleep?: (delayMs: number, signal?: AbortSignal) => Promise<void>;
  readonly stepErrors: FlowStepErrorRecord[];
  readonly emitWarning: (warning: string) => void;
  readonly checkAborted: (signal: AbortSignal | undefined, stepId?: string) => void;
  readonly runOnce: () => Promise<unknown>;
}

/** Execute a single step honoring its resolved failure policy (`abort`,
 *  `continue`, or bounded `retry`). Security/control errors always abort. */
export async function executeStepWithFailurePolicy(
  ctx: ExecuteWithPolicyContext,
): Promise<StepExecutionOutcome> {
  const { step, signal, stepErrors, emitWarning, checkAborted, runOnce } = ctx;
  const policy = resolveStepFailurePolicy(step);
  const maxAttempts = policy.mode === "retry" ? policy.retries + 1 : 1;
  const delayFn = ctx.sleep ?? sleepWithAbort;
  let lastError: FlowRunError | undefined;

  // cap: bounded by MAX_STEP_RETRIES + 1 (at most 6 attempts).
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    checkAborted(signal, step.id);
    try {
      const result = await runOnce();
      if (attempt > 1 && lastError !== undefined) {
        stepErrors.push({
          stepId: step.id,
          mode: "retry",
          code: lastError.code,
          message: lastError.message,
          attempts: attempt,
          recovered: true,
        });
        emitWarning(
          `[step-retried] step "${step.id}" succeeded on attempt ${attempt}/${maxAttempts} ` +
            `after ${lastError.code}: ${lastError.message}`,
        );
      }
      return { ok: true, result };
    } catch (err) {
      checkAborted(signal, step.id);
      const flowErr = normalizeStepError(err, step.id);
      if (isNonRecoverableStepError(flowErr)) throw flowErr;

      if (policy.mode === "continue") {
        stepErrors.push({
          stepId: step.id,
          mode: "continue",
          code: flowErr.code,
          message: flowErr.message,
          attempts: 1,
          recovered: false,
        });
        emitWarning(
          `[step-continued] step "${step.id}" failed (${flowErr.code}): ${flowErr.message}; continuing flow`,
        );
        return { ok: false, result: undefined };
      }

      if (policy.mode === "abort" || mayHaveActed(step, flowErr)) throw flowErr;

      lastError = flowErr;
      if (attempt >= maxAttempts) {
        if (flowErr instanceof FlowAssertionError) {
          throw new FlowAssertionError(step.id, flowErr.reason, policy.mode, attempt);
        }
        throw new FlowRunError(flowErr.code, `${flowErr.message} (after ${attempt} attempts)`, {
          stepId: step.id,
          attempts: attempt,
          cause: flowErr.cause ?? flowErr,
        });
      }

      if (policy.retryDelayMs > 0) {
        await delayFn(policy.retryDelayMs, signal);
        checkAborted(signal, step.id);
      }
    }
  }

  throw (
    lastError ??
    new FlowRunError("step-execution-failed", `step "${step.id}" failed`, {
      stepId: step.id,
    })
  );
}
