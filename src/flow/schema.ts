// RFC 0006 load-time semantic validator for typed flow files.
//
// Validates flow structure, section bounds, locator stability contracts
// (Prerequisite 2), typed input defaults (including `type: "secret"` alias
// handles routed through `register_secret`), and delegates step and output
// binding validation to `schema-steps.ts`. Pure TypeScript with zero
// `playwright-core` imports.

import { DENIED_IDENTIFIERS } from "./compile-primitives.js";
import { precheckStepFailurePolicy } from "./failure-policy.js";
import {
  isValidSecretAlias,
  matchesInputType,
  secretInputNames,
  type FlowInputSpec,
} from "./interpolation.js";
import { validateOutputsSection, validateSteps } from "./schema-steps.js";
import { checkLocatorSecretSinks } from "./secret-sinks.js";
import {
  evaluateLocatorContract,
  normalizeFlowLocator,
  type FlowLocatorInput,
  type LocatorContractOptions,
  type NormalizedFlowLocator,
} from "./stability.js";
import { describeInvalidRecordedAgainst, isValidRecordedAgainst } from "./staleness.js";
import {
  FLOW_ACTION_TYPES,
  FLOW_OUTPUT_TYPES,
  FLOW_READ_TYPES,
  IDENT_RE,
  MAX_FLOW_INPUTS,
  MAX_FLOW_LOCATORS,
  MAX_FLOW_OUTPUTS,
  MAX_FLOW_STEPS,
  flowDocumentSchema,
  type FlowActionStep,
  type FlowActionType,
  type FlowAnnotation,
  type FlowAssertStep,
  type FlowDocument,
  type FlowInputScalar,
  type FlowInputType,
  type FlowOutputSpec,
  type FlowOutputType,
  type FlowReadStep,
  type FlowReadType,
  type FlowStep,
  type FlowValidationIssue,
  type FlowValidationResult,
  type NormalizedFlowDocument,
} from "./types.js";

/** Validate an untrusted flow object at load time: structure, bounds, locator
 *  stability contract, typed input defaults, `{{...}}` template resolution,
 *  `$locator` references, `assert` predicates, and `outputs.*.from` bindings. */
export function validateFlow(
  raw: unknown,
  opts: LocatorContractOptions = {},
): FlowValidationResult {
  const preIssues = precheckUnsupportedConstructs(raw);
  if (preIssues.length > 0) return { ok: false, issues: preIssues };

  const parsed = flowDocumentSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      issues: parsed.error.issues.map((iss) => ({
        code: "schema-error",
        path: iss.path.join(".") || "$",
        message: iss.message,
      })),
    };
  }

  const doc = parsed.data;
  const issues: FlowValidationIssue[] = [];
  const rawLocators = doc.locators ?? {};
  const inputs = doc.inputs ?? {};
  const outputs = doc.outputs ?? {};

  checkSectionBounds(rawLocators, inputs, outputs, issues);
  validateInputsSection(inputs, issues);

  const normalizedLocators: Record<string, NormalizedFlowLocator> = {};
  for (const [name, input] of Object.entries(rawLocators)) {
    if (!IDENT_RE.test(name)) {
      issues.push({
        code: "invalid-locator-name",
        path: `locators.${name}`,
        message: `locator name "${name}" must match ${IDENT_RE.source}`,
      });
      continue;
    }
    normalizedLocators[name] = normalizeFlowLocator(name, input);
  }

  const stability = evaluateLocatorContract(normalizedLocators, opts);
  for (const diag of stability.diagnostics) {
    if (diag.severity === "error") {
      issues.push({
        code: diag.code,
        path: `locators.${diag.locator}`,
        message: diag.message,
      });
    }
  }

  const declaredInputs = new Set(Object.keys(inputs));
  const secretInputs = secretInputNames(inputs);
  checkLocatorSecretSinks(normalizedLocators, secretInputs, issues);
  const stepById = validateSteps(
    doc.steps,
    normalizedLocators,
    declaredInputs,
    secretInputs,
    issues,
  );
  validateOutputsSection(outputs, stepById, secretInputs, issues);

  if (issues.length > 0) return { ok: false, issues, stability };

  const flow: NormalizedFlowDocument = {
    name: doc.name,
    ...(doc.description !== undefined ? { description: doc.description } : {}),
    ...(doc.recordedAgainst !== undefined ? { recordedAgainst: doc.recordedAgainst } : {}),
    locators: normalizedLocators,
    inputs,
    outputs,
    steps: doc.steps,
  };
  return { ok: true, flow, stability };
}

function precheckUnsupportedConstructs(raw: unknown): FlowValidationIssue[] {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return [];
  const rec = raw as Record<string, unknown>;
  const issues: FlowValidationIssue[] = [];
  if (rec.recordedAgainst !== undefined && !isValidRecordedAgainst(rec.recordedAgainst)) {
    issues.push({
      code: "invalid-recorded-against",
      path: "recordedAgainst",
      message: describeInvalidRecordedAgainst(rec.recordedAgainst),
    });
  }
  for (const section of ["locators", "inputs", "outputs"] as const) {
    const map = rec[section];
    if (typeof map !== "object" || map === null || Array.isArray(map)) continue;
    for (const key of Object.keys(map)) {
      if (DENIED_IDENTIFIERS.has(key)) {
        issues.push({
          code: "unsafe-identifier",
          path: `${section}.${key}`,
          message: `forbidden identifier "${key}" in ${section} section`,
        });
      }
    }
  }
  if (Array.isArray(rec.steps)) {
    const steps: unknown[] = rec.steps;
    for (let i = 0; i < steps.length; i += 1) {
      const step = steps[i];
      if (typeof step !== "object" || step === null || Array.isArray(step)) continue;
      precheckStepFailurePolicy(step as Record<string, unknown>, i, issues);
    }
  }
  return issues;
}

function checkSectionBounds(
  locators: Record<string, FlowLocatorInput>,
  inputs: Record<string, FlowInputSpec>,
  outputs: Record<string, FlowOutputSpec>,
  issues: FlowValidationIssue[],
): void {
  if (Object.keys(locators).length > MAX_FLOW_LOCATORS) {
    issues.push({
      code: "limit-exceeded",
      path: "locators",
      message: `locators count exceeds maximum (${MAX_FLOW_LOCATORS})`,
    });
  }
  if (Object.keys(inputs).length > MAX_FLOW_INPUTS) {
    issues.push({
      code: "limit-exceeded",
      path: "inputs",
      message: `inputs count exceeds maximum (${MAX_FLOW_INPUTS})`,
    });
  }
  if (Object.keys(outputs).length > MAX_FLOW_OUTPUTS) {
    issues.push({
      code: "limit-exceeded",
      path: "outputs",
      message: `outputs count exceeds maximum (${MAX_FLOW_OUTPUTS})`,
    });
  }
}

function validateInputsSection(
  inputs: Record<string, FlowInputSpec>,
  issues: FlowValidationIssue[],
): void {
  for (const [name, spec] of Object.entries(inputs)) {
    if (!IDENT_RE.test(name)) {
      issues.push({
        code: "invalid-input-name",
        path: `inputs.${name}`,
        message: `input name "${name}" must match ${IDENT_RE.source}`,
      });
    }
    if (spec.default !== undefined) {
      if (spec.type === "secret") {
        if (!isValidSecretAlias(spec.default)) {
          issues.push({
            code: "invalid-secret-alias",
            path: `inputs.${name}.default`,
            message:
              `default for secret input "${name}" must be a registered secret alias matching ` +
              "/^[A-Z][A-Z0-9_]*$/ from register_secret({ name, value }); never put a raw secret in a flow",
          });
        }
      } else if (!matchesInputType(spec.default, spec.type)) {
        issues.push({
          code: "input-default-type-mismatch",
          path: `inputs.${name}.default`,
          message: `default for input "${name}" does not match declared type "${spec.type}"`,
        });
      }
    }
  }
}

export {
  FLOW_ACTION_TYPES,
  FLOW_OUTPUT_TYPES,
  FLOW_READ_TYPES,
  MAX_FLOW_INPUTS,
  MAX_FLOW_LOCATORS,
  MAX_FLOW_OUTPUTS,
  MAX_FLOW_STEPS,
};
export type {
  FlowActionStep,
  FlowActionType,
  FlowAnnotation,
  FlowAssertStep,
  FlowDocument,
  FlowInputScalar,
  FlowInputSpec,
  FlowInputType,
  FlowOutputSpec,
  FlowOutputType,
  FlowReadStep,
  FlowReadType,
  FlowStep,
  FlowValidationIssue,
  FlowValidationResult,
  NormalizedFlowDocument,
};
