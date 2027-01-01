// RFC 0006 Slice 3: pure, vendor-free direct flow execution engine.
//
// Executes a validated RFC 0006 flow sequentially through an engine-blind
// `FlowStepExecutor` port. Zero `playwright-core` imports and zero CLI/server/
// tool-layer dependencies: CLI adapters, tests, and embedded hosts supply their
// own executor implementation.

import { assertReadsElement, evaluateFlowAssert, type FlowAssertOutcome } from "./assert.js";
import { FlowCompileError, prepareFlowForCompile, type PreparedFlow } from "./compile-shared.js";
import { resolveStepFailurePolicy } from "./failure-policy.js";
import {
  FlowInterpolationError,
  resolveFlowInputs,
  secretInputNames,
  type FlowInputScalar,
  splitSelectValue,
} from "./interpolation.js";
import type {
  FlowActionStep,
  FlowAssertStep,
  FlowDocument,
  FlowReadStep,
  NormalizedFlowDocument,
} from "./schema.js";
import { evaluateLocatorMatch } from "./stability.js";
import {
  bindFlowOutputs,
  enforceRunCapabilities,
  executeStepWithFailurePolicy,
  interpStepTemplate,
  mapCompileError,
  validateParamKeys,
} from "./runner-helpers.js";
import {
  FlowAssertionError,
  FlowRunError,
  type FlowDryRunPlan,
  type FlowDryRunStep,
  type FlowLocatorTarget,
  type FlowPlanOptions,
  type FlowRunOptions,
  type FlowRunResult,
  type FlowStepErrorRecord,
  type FlowStepExecutor,
} from "./runner-types.js";

export * from "./runner-types.js";

interface PreparedExecution {
  readonly prepared: PreparedFlow;
  readonly resolvedInputs: Record<string, FlowInputScalar>;
}

function prepareExecution(
  doc: FlowDocument | NormalizedFlowDocument,
  options: FlowPlanOptions = {},
): PreparedExecution {
  const params = options.params ?? {};
  validateParamKeys(params);

  let prepared: PreparedFlow;
  try {
    prepared = prepareFlowForCompile(doc, {
      ...(options.strictStability !== undefined
        ? { strictStability: options.strictStability }
        : {}),
      ...(options.allowLowStability !== undefined
        ? { allowLowStability: options.allowLowStability }
        : {}),
      ...(options.now !== undefined ? { now: options.now } : {}),
      ...(options.maxAgeDays !== undefined ? { maxAgeDays: options.maxAgeDays } : {}),
    });
  } catch (err) {
    if (err instanceof FlowCompileError) throw mapCompileError(err);
    throw err;
  }

  const resolved = resolveFlowInputs(prepared.flow.inputs, params, { allowUnknown: false });
  if (!resolved.ok) {
    throw new FlowRunError(
      "input-resolution-failed",
      resolved.errors.map((e) => e.message).join("; "),
      { inputErrors: resolved.errors },
    );
  }

  return { prepared, resolvedInputs: resolved.values };
}

/** Validate a flow, resolve inputs, enforce stability policy, and build a
 *  dry-run execution plan without running any steps. */
export function planFlowRun(
  doc: FlowDocument | NormalizedFlowDocument,
  options: FlowPlanOptions = {},
): FlowDryRunPlan {
  const { prepared, resolvedInputs } = prepareExecution(doc, options);
  const { flow, stability, staleness, warnings, derivedCapabilities } = prepared;
  const steps: FlowDryRunStep[] = flow.steps.map((step) => {
    const locName = step.target?.startsWith("$") ? step.target.slice(1) : undefined;
    const selector = locName !== undefined ? flow.locators[locName]?.selector : undefined;
    const policy = resolveStepFailurePolicy(step);
    const base = {
      id: step.id,
      ...(step.target !== undefined ? { target: step.target } : {}),
      ...(selector !== undefined ? { selector } : {}),
      onError: policy.mode,
      ...(policy.mode === "retry"
        ? { retries: policy.retries, retryDelayMs: policy.retryDelayMs }
        : {}),
    };
    if ("read" in step) return { ...base, kind: "read", op: step.read };
    if (step.action === "assert") return { ...base, kind: "assert", op: "assert" };
    return { ...base, kind: "action", op: step.action };
  });

  return {
    ok: true,
    dryRun: true,
    flow: flow.name,
    ...(flow.description !== undefined ? { description: flow.description } : {}),
    ...(flow.recordedAgainst !== undefined ? { recordedAgainst: flow.recordedAgainst } : {}),
    staleness: { ...staleness },
    resolvedInputs,
    steps,
    outputs: { ...flow.outputs },
    warnings: [...warnings],
    derivedCapabilities: [...derivedCapabilities],
    stability: { ...stability.summary },
  };
}

function checkAborted(signal: AbortSignal | undefined, stepId?: string): void {
  if (signal?.aborted) {
    const suffix = stepId !== undefined ? ` before step "${stepId}"` : "";
    throw new FlowRunError("aborted", `flow execution aborted${suffix}`, {
      ...(stepId !== undefined ? { stepId } : {}),
      ...(signal.reason !== undefined ? { cause: signal.reason } : {}),
    });
  }
}

async function resolveTarget(
  targetRef: string,
  flow: NormalizedFlowDocument,
  executor: FlowStepExecutor,
  stepId: string,
  emitWarning: (warning: string) => void,
  opts: { readonly awaited?: boolean; readonly onCount?: (count: number) => void } = {},
): Promise<FlowLocatorTarget> {
  const name = targetRef.startsWith("$") ? targetRef.slice(1) : targetRef;
  const locator = flow.locators[name];
  if (locator === undefined) {
    throw new FlowRunError("invalid-flow", `unknown locator "${targetRef}"`, { stepId });
  }
  const target: FlowLocatorTarget = { name, selector: locator.selector, locator };
  if (executor.countLocator !== undefined) {
    const count = await executor.countLocator({ target });
    opts.onCount?.(count);
    const outcome = evaluateLocatorMatch(locator, count);
    // A `waitFor` target may not exist yet. Waiting for it is the step.
    if (!outcome.ok && !(opts.awaited && outcome.code === "locator-miss")) {
      if (outcome.action === "refuse") {
        throw new FlowRunError("locator-refused", outcome.message, { stepId });
      }
      emitWarning(`[${outcome.code}] ${outcome.message}`);
    }
  }
  return target;
}

async function executeActionStep(
  step: FlowActionStep,
  flow: NormalizedFlowDocument,
  inputs: Readonly<Record<string, FlowInputScalar>>,
  secretInputs: ReadonlySet<string>,
  executor: FlowStepExecutor,
  emitWarning: (warning: string) => void,
): Promise<unknown> {
  const interp = (s: string, allowSecret = false) =>
    interpStepTemplate(s, inputs, step.id, secretInputs, allowSecret);
  const needTarget = (): Promise<FlowLocatorTarget> => {
    if (step.target === undefined) {
      return Promise.reject(
        new FlowRunError("invalid-flow", `action "${step.action}" requires a target`, {
          stepId: step.id,
        }),
      );
    }
    return resolveTarget(step.target, flow, executor, step.id, emitWarning);
  };

  switch (step.action) {
    case "navigate":
      return executor.navigate({ url: interp(step.value ?? "") });
    case "goBack":
      return executor.goBack();
    case "goForward":
      return executor.goForward();
    case "click":
      return executor.click({ target: await needTarget() });
    case "fill":
      return executor.fill({ target: await needTarget(), value: interp(step.value ?? "", true) });
    case "hover":
      return executor.hover({ target: await needTarget() });
    case "press": {
      const target =
        step.target !== undefined
          ? await resolveTarget(step.target, flow, executor, step.id, emitWarning)
          : undefined;
      return executor.press({
        key: interp(step.value ?? ""),
        ...(target !== undefined ? { target } : {}),
      });
    }
    case "select": {
      const target = await needTarget();
      const values =
        step.values?.map((value) => interp(value)) ?? splitSelectValue(interp(step.value ?? ""));
      return executor.select({ target, values });
    }
    case "waitFor": {
      const raw = step.value ?? "";
      if (raw.startsWith("text:")) {
        return executor.waitFor({ text: interp(raw.slice("text:".length)) });
      }
      if (step.target !== undefined) {
        const target = await resolveTarget(step.target, flow, executor, step.id, emitWarning, {
          awaited: true,
        });
        return executor.waitFor({ target });
      }
      if (raw.length > 0) {
        return executor.waitFor({ text: interp(raw) });
      }
      return executor.waitFor({});
    }
    case "chooseOption":
      return executor.chooseOption({
        target: await needTarget(),
        option: interp(step.value ?? ""),
        ...(step.exact === false ? { exact: false } : {}),
      });
  }
}

async function executeReadStep(
  step: FlowReadStep,
  flow: NormalizedFlowDocument,
  inputs: Readonly<Record<string, FlowInputScalar>>,
  secretInputs: ReadonlySet<string>,
  executor: FlowStepExecutor,
  emitWarning: (warning: string) => void,
): Promise<unknown> {
  const interp = (s: string) => interpStepTemplate(s, inputs, step.id, secretInputs, false);
  const optTarget =
    step.target !== undefined
      ? await resolveTarget(step.target, flow, executor, step.id, emitWarning)
      : undefined;

  switch (step.read) {
    case "extract": {
      const scope = step.scope !== undefined ? interp(step.scope) : undefined;
      return executor.extract({
        schema: step.schema ?? {},
        ...(optTarget !== undefined ? { target: optTarget } : {}),
        ...(scope !== undefined ? { scope } : {}),
      });
    }
    case "find":
      return executor.find({
        query: interp(step.query ?? ""),
        ...(optTarget !== undefined ? { target: optTarget } : {}),
      });
    case "snapshot": {
      const scope = step.scope !== undefined ? interp(step.scope) : undefined;
      return executor.snapshot({ ...(scope !== undefined ? { scope } : {}) });
    }
    case "eval_js":
      return executor.evalJs({ expr: step.expr ?? "" });
  }
}

async function executeAssertStep(
  step: FlowAssertStep,
  flow: NormalizedFlowDocument,
  inputs: Readonly<Record<string, FlowInputScalar>>,
  secretInputs: ReadonlySet<string>,
  executor: FlowStepExecutor,
  lastStepResult: unknown,
  emitWarning: (warning: string) => void,
): Promise<boolean> {
  let matched: number | undefined;
  const optTarget =
    step.target !== undefined
      ? await resolveTarget(step.target, flow, executor, step.id, emitWarning, {
          onCount: (count) => (matched = count),
        })
      : undefined;
  // With no element there is no text to judge, so neither polarity can pass.
  if (matched === 0 && assertReadsElement(step.expect)) {
    throw new FlowAssertionError(
      step.id,
      `target "${step.target}" matched no element`,
      resolveStepFailurePolicy(step).mode,
    );
  }
  const rawBag = await executor.readElementBag(
    optTarget !== undefined ? { target: optTarget } : {},
  );
  const bag: Record<string, unknown> = {
    ...(lastStepResult !== undefined ? { actionResult: lastStepResult } : {}),
    ...rawBag,
  };
  if (
    bag["element"] === undefined &&
    typeof lastStepResult === "object" &&
    lastStepResult !== null &&
    !Array.isArray(lastStepResult) &&
    "element" in lastStepResult
  ) {
    bag["element"] = (lastStepResult as Record<string, unknown>)["element"];
  }
  const nonSecretInputs: Record<string, FlowInputScalar> = {};
  for (const [k, v] of Object.entries(inputs)) {
    if (!secretInputs.has(k)) nonSecretInputs[k] = v;
  }
  let outcome: FlowAssertOutcome;
  try {
    outcome = evaluateFlowAssert(step.expect, bag, nonSecretInputs, { secretInputs });
  } catch (err) {
    if (err instanceof FlowInterpolationError && err.code === "secret-input-unsafe-sink") {
      throw new FlowRunError("secret-input-unsafe-sink", `step "${step.id}": ${err.message}`, {
        stepId: step.id,
        cause: err,
      });
    }
    throw err;
  }
  if (!outcome.ok) {
    const policy = resolveStepFailurePolicy(step);
    throw new FlowAssertionError(step.id, outcome.reason, policy.mode);
  }
  return true;
}

/** Execute a validated RFC 0006 flow sequentially against `options.executor`. */
export async function runFlow(
  doc: FlowDocument | NormalizedFlowDocument,
  options: FlowRunOptions,
): Promise<FlowRunResult> {
  const { prepared, resolvedInputs } = prepareExecution(doc, options);
  const { flow, derivedCapabilities } = prepared;
  enforceRunCapabilities(derivedCapabilities, options.grantedCapabilities);
  const secretInputs = secretInputNames(flow.inputs);
  const warnings = [...prepared.warnings];
  const emitWarning = (warning: string): void => {
    warnings.push(warning);
    options.onWarning?.(warning);
  };
  for (const w of prepared.warnings) {
    options.onWarning?.(w);
  }

  checkAborted(options.signal);

  const stepResults = new Map<string, unknown>();
  const stepErrors: FlowStepErrorRecord[] = [];
  let stepsExecuted = 0;
  let lastStepResult: unknown = undefined;

  for (const step of flow.steps) {
    const runOnce = (): Promise<unknown> => {
      if ("read" in step) {
        return executeReadStep(
          step,
          flow,
          resolvedInputs,
          secretInputs,
          options.executor,
          emitWarning,
        );
      }
      if (step.action === "assert") {
        return executeAssertStep(
          step,
          flow,
          resolvedInputs,
          secretInputs,
          options.executor,
          lastStepResult,
          emitWarning,
        );
      }
      return executeActionStep(
        step,
        flow,
        resolvedInputs,
        secretInputs,
        options.executor,
        emitWarning,
      );
    };

    const outcome = await executeStepWithFailurePolicy({
      step,
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      ...(options.sleep !== undefined ? { sleep: options.sleep } : {}),
      stepErrors,
      emitWarning,
      checkAborted,
      runOnce,
    });

    if (outcome.ok) {
      stepResults.set(step.id, outcome.result);
      lastStepResult = outcome.result;
    } else if ("action" in step && step.action === "assert") {
      stepResults.set(step.id, false);
      lastStepResult = false;
    } else {
      lastStepResult = undefined;
    }
    stepsExecuted += 1;
  }

  const outputs = bindFlowOutputs(flow.outputs, stepResults);

  return {
    ok: true,
    flow: flow.name,
    ...(flow.recordedAgainst !== undefined ? { recordedAgainst: flow.recordedAgainst } : {}),
    staleness: { ...prepared.staleness },
    outputs,
    stepsExecuted,
    stepErrors,
    warnings,
    derivedCapabilities: [...derivedCapabilities],
  };
}
