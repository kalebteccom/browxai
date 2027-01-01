// Step and output-binding semantic validators for RFC 0006 typed flows.
//
// Validates step id uniqueness, `$locator` targets, targeted action
// requirements, read-step required fields, `{{...}}` template resolution,
// secret-sink placement, and `outputs.*.from` bindings. Pure TypeScript with
// zero `playwright-core` imports.

import { validateAssertExpect } from "./assert.js";
import { validateTemplate } from "./interpolation.js";
import {
  checkNoSecretPlaceholders,
  checkOutputSecretSink,
  checkStepMetaSecretSinks,
  scanValueForSecretPlaceholders,
} from "./secret-sinks.js";
import type { NormalizedFlowLocator } from "./stability.js";
import {
  IDENT_RE,
  type FlowActionStep,
  type FlowActionType,
  type FlowOutputSpec,
  type FlowReadStep,
  type FlowStep,
  type FlowValidationIssue,
} from "./types.js";

const TARGETED_ACTIONS: ReadonlySet<FlowActionType> = new Set([
  "click",
  "fill",
  "hover",
  "select",
  "chooseOption",
]);

export function validateSteps(
  steps: readonly FlowStep[],
  locators: Readonly<Record<string, NormalizedFlowLocator>>,
  declaredInputs: ReadonlySet<string>,
  secretInputs: ReadonlySet<string>,
  issues: FlowValidationIssue[],
): Map<string, FlowStep> {
  const byId = new Map<string, FlowStep>();
  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i];
    if (step === undefined) continue;
    const base = `steps[${i}]`;
    if (byId.has(step.id)) {
      issues.push({
        code: "duplicate-step-id",
        path: `${base}.id`,
        message: `duplicate step id "${step.id}"`,
      });
    } else {
      byId.set(step.id, step);
    }

    checkStepMetaSecretSinks(step, secretInputs, base, issues);
    if (step.target !== undefined) {
      validateTargetRef(step.target, locators, `${base}.target`, issues);
    }

    if ("read" in step) {
      validateReadStep(step, declaredInputs, secretInputs, base, issues);
    } else if (step.action === "assert") {
      issues.push(
        ...validateAssertExpect(step.expect, declaredInputs, `${base}.expect`, secretInputs),
      );
    } else {
      validateActionStep(step, declaredInputs, secretInputs, base, issues);
    }
  }
  return byId;
}

function validateTargetRef(
  target: string,
  locators: Readonly<Record<string, NormalizedFlowLocator>>,
  path: string,
  issues: FlowValidationIssue[],
): void {
  if (!target.startsWith("$")) {
    issues.push({
      code: "invalid-target-ref",
      path,
      message: `step target "${target}" must reference a named locator as "$<name>"`,
    });
    return;
  }
  const name = target.slice(1);
  if (!Object.prototype.hasOwnProperty.call(locators, name)) {
    issues.push({
      code: "unknown-locator-ref",
      path,
      message: `step target "${target}" references undeclared locator "${name}"`,
    });
  }
}

function validateActionStep(
  step: FlowActionStep,
  declaredInputs: ReadonlySet<string>,
  secretInputs: ReadonlySet<string>,
  base: string,
  issues: FlowValidationIssue[],
): void {
  if (TARGETED_ACTIONS.has(step.action) && step.target === undefined) {
    issues.push({
      code: "missing-step-target",
      path: `${base}.target`,
      message: `action "${step.action}" requires a "$<locator>" target`,
    });
  }
  if (step.exact !== undefined && step.action !== "chooseOption") {
    issues.push({
      code: "unsupported-step-field",
      path: `${base}.exact`,
      message: '`exact` applies only to action "chooseOption"',
    });
  }
  if (step.values !== undefined) {
    if (step.action !== "select" || step.value !== undefined) {
      issues.push({
        code: "unsupported-step-field",
        path: `${base}.values`,
        message: '`values` applies only to action "select", in place of `value`',
      });
    }
    step.values.forEach((value, i) => {
      issues.push(
        ...validateTemplate(value, declaredInputs, `${base}.values[${i}]`, {
          secretInputs,
          allowSecret: false,
        }),
      );
    });
  }
  if (step.value !== undefined) {
    issues.push(
      ...validateTemplate(step.value, declaredInputs, `${base}.value`, {
        secretInputs,
        allowSecret: step.action === "fill",
      }),
    );
  }
}

function validateReadStep(
  step: FlowReadStep,
  declaredInputs: ReadonlySet<string>,
  secretInputs: ReadonlySet<string>,
  base: string,
  issues: FlowValidationIssue[],
): void {
  if (step.read === "extract" && step.schema === undefined) {
    issues.push({
      code: "missing-read-field",
      path: `${base}.schema`,
      message: 'read step "extract" requires a `schema` object',
    });
  }
  if (step.read === "find" && (step.query === undefined || step.query.length === 0)) {
    issues.push({
      code: "missing-read-field",
      path: `${base}.query`,
      message: 'read step "find" requires a non-empty `query`',
    });
  }
  if (step.read === "find" && step.target !== undefined) {
    issues.push({
      code: "unsupported-find-target",
      path: `${base}.target`,
      message: 'read step "find" takes no `target`: it searches by `query`. Remove `target`.',
    });
  }
  if (step.read === "eval_js" && (step.expr === undefined || step.expr.length === 0)) {
    issues.push({
      code: "missing-read-field",
      path: `${base}.expr`,
      message: 'read step "eval_js" requires a non-empty `expr`',
    });
  }
  if (step.query !== undefined) {
    issues.push(
      ...validateTemplate(step.query, declaredInputs, `${base}.query`, {
        secretInputs,
        allowSecret: false,
      }),
    );
  }
  if (step.scope !== undefined) {
    issues.push(
      ...validateTemplate(step.scope, declaredInputs, `${base}.scope`, {
        secretInputs,
        allowSecret: false,
      }),
    );
  }
  if (step.expr !== undefined) {
    checkNoSecretPlaceholders(step.expr, secretInputs, `${base}.expr`, issues);
  }
  if (step.schema !== undefined) {
    scanValueForSecretPlaceholders(step.schema, secretInputs, `${base}.schema`, issues);
  }
}

export function validateOutputsSection(
  outputs: Record<string, FlowOutputSpec>,
  stepById: ReadonlyMap<string, FlowStep>,
  secretInputs: ReadonlySet<string>,
  issues: FlowValidationIssue[],
): void {
  for (const [name, spec] of Object.entries(outputs)) {
    if (!IDENT_RE.test(name)) {
      issues.push({
        code: "invalid-output-name",
        path: `outputs.${name}`,
        message: `output name "${name}" must match ${IDENT_RE.source}`,
      });
    }
    if (checkOutputSecretSink(name, spec, stepById, secretInputs, issues)) {
      continue;
    }
    const dot = spec.from.indexOf(".");
    if (dot <= 0 || dot === spec.from.length - 1) {
      issues.push({
        code: "invalid-output-from",
        path: `outputs.${name}.from`,
        message:
          `output "${name}" binding "${spec.from}" must have the form ` +
          '"<source>.<stepId>" (e.g. "assert.guard_1" or "extract.read_1")',
      });
      continue;
    }
    const sourceKind = spec.from.slice(0, dot);
    const stepId = spec.from.slice(dot + 1);
    const step = stepById.get(stepId);
    if (!step) {
      issues.push({
        code: "unresolved-output-step",
        path: `outputs.${name}.from`,
        message: `output "${name}" references unknown step "${stepId}"`,
      });
      continue;
    }
    if (!outputSourceMatchesStep(sourceKind, step)) {
      issues.push({
        code: "output-source-mismatch",
        path: `outputs.${name}.from`,
        message:
          `output "${name}" expects source "${sourceKind}" from step "${stepId}", ` +
          `which is ${describeStepKind(step)}`,
      });
    }
  }
}

function outputSourceMatchesStep(sourceKind: string, step: FlowStep): boolean {
  if (sourceKind === "assert") return "action" in step && step.action === "assert";
  if (sourceKind === "read") return "read" in step;
  if (
    sourceKind === "extract" ||
    sourceKind === "find" ||
    sourceKind === "eval_js" ||
    sourceKind === "snapshot"
  ) {
    return "read" in step && step.read === sourceKind;
  }
  return false;
}

function describeStepKind(step: FlowStep): string {
  if ("read" in step) return `read:${step.read}`;
  return `action:${step.action}`;
}
