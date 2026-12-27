// RFC 0006 Slice 5: fail-closed secret-input sink validation.
//
// `type: "secret"` inputs carry `register_secret` alias handles and are ONLY
// permitted as the entire value of a `fill` step (`value: "{{ pw }}"`). Every
// other field (URLs, scripts, assertions, reads, outputs, locators, targets,
// and annotations) refuses secret placeholders with `secret-input-unsafe-sink`.

import { MAX_TEMPLATE_PLACEHOLDERS, findSecretPlaceholders } from "./interpolation.js";
import type { NormalizedFlowLocator } from "./stability.js";
import type { FlowOutputSpec, FlowStep, FlowValidationIssue } from "./types.js";

const MAX_SCHEMA_SCAN_NODES = 1024;

export function checkNoSecretPlaceholders(
  text: string,
  secretInputs: ReadonlySet<string>,
  path: string,
  issues: FlowValidationIssue[],
): void {
  const scan = findSecretPlaceholders(text, secretInputs);
  for (const ref of scan.found) {
    issues.push({
      code: "secret-input-unsafe-sink",
      path,
      message:
        `secret input "{{ ${ref} }}" is only permitted inside a "fill" step value field ` +
        "(never in URLs, scripts, assertions, reads, outputs, locators, or annotations)",
    });
  }
  if (scan.limitExceeded) {
    issues.push({
      code: "secret-input-unsafe-sink",
      path,
      message:
        `field exceeds maximum placeholder scan limit (${MAX_TEMPLATE_PLACEHOLDERS}) ` +
        "while secret inputs are declared; refusing unbounded placeholder content",
    });
  }
}

export function scanValueForSecretPlaceholders(
  root: unknown,
  secretInputs: ReadonlySet<string>,
  basePath: string,
  issues: FlowValidationIssue[],
): void {
  if (secretInputs.size === 0) return;
  const stack: Array<{ val: unknown; path: string }> = [{ val: root, path: basePath }];
  let visited = 0;
  // cap: bounded node visit ceiling to prevent pathological schema traversal.
  while (stack.length > 0 && visited < MAX_SCHEMA_SCAN_NODES) {
    visited += 1;
    const item = stack.pop()!;
    if (typeof item.val === "string") {
      checkNoSecretPlaceholders(item.val, secretInputs, item.path, issues);
    } else if (Array.isArray(item.val)) {
      for (let i = 0; i < item.val.length; i += 1) {
        stack.push({ val: item.val[i], path: `${item.path}[${i}]` });
      }
    } else if (typeof item.val === "object" && item.val !== null) {
      for (const [k, v] of Object.entries(item.val as Record<string, unknown>)) {
        checkNoSecretPlaceholders(k, secretInputs, `${item.path}.${k}`, issues);
        stack.push({ val: v, path: `${item.path}.${k}` });
      }
    }
  }
  if (stack.length > 0) {
    issues.push({
      code: "secret-input-unsafe-sink",
      path: basePath,
      message:
        `value exceeds maximum secret-sink scan node limit (${MAX_SCHEMA_SCAN_NODES}); ` +
        "refusing truncated nested structure while secret inputs are declared",
    });
  }
}

export function checkLocatorSecretSinks(
  locators: Readonly<Record<string, NormalizedFlowLocator>>,
  secretInputs: ReadonlySet<string>,
  issues: FlowValidationIssue[],
): void {
  if (secretInputs.size === 0) return;
  for (const [name, loc] of Object.entries(locators)) {
    checkNoSecretPlaceholders(loc.selector, secretInputs, `locators.${name}.selector`, issues);
    if (loc.fallback !== undefined) {
      checkNoSecretPlaceholders(loc.fallback, secretInputs, `locators.${name}.fallback`, issues);
    }
  }
}

export function checkStepMetaSecretSinks(
  step: FlowStep,
  secretInputs: ReadonlySet<string>,
  base: string,
  issues: FlowValidationIssue[],
): void {
  if (secretInputs.size === 0) return;
  if (step.target !== undefined) {
    checkNoSecretPlaceholders(step.target, secretInputs, `${base}.target`, issues);
  }
  if (step.annotation !== undefined) {
    checkNoSecretPlaceholders(
      step.annotation.copy,
      secretInputs,
      `${base}.annotation.copy`,
      issues,
    );
    if (step.annotation.arrow !== undefined) {
      checkNoSecretPlaceholders(
        step.annotation.arrow,
        secretInputs,
        `${base}.annotation.arrow`,
        issues,
      );
    }
    if (step.annotation.target !== undefined) {
      checkNoSecretPlaceholders(
        step.annotation.target,
        secretInputs,
        `${base}.annotation.target`,
        issues,
      );
    }
  }
}

/** Check whether an output binding attempts to leak a secret input directly or
 *  via a secret-carrying `fill` step. Returns true if an issue was recorded and
 *  normal output validation for this entry should stop. */
export function checkOutputSecretSink(
  name: string,
  spec: FlowOutputSpec,
  stepById: ReadonlyMap<string, FlowStep>,
  secretInputs: ReadonlySet<string>,
  issues: FlowValidationIssue[],
): boolean {
  if (secretInputs.size === 0) return false;
  if (spec.description !== undefined) {
    checkNoSecretPlaceholders(
      spec.description,
      secretInputs,
      `outputs.${name}.description`,
      issues,
    );
  }
  const fromScan = findSecretPlaceholders(spec.from, secretInputs);
  if (fromScan.found.length > 0 || fromScan.limitExceeded) {
    checkNoSecretPlaceholders(spec.from, secretInputs, `outputs.${name}.from`, issues);
    return true;
  }
  const dot = spec.from.indexOf(".");
  if (dot <= 0 || dot === spec.from.length - 1) return false;
  const sourceKind = spec.from.slice(0, dot);
  const stepId = spec.from.slice(dot + 1);
  if ((sourceKind === "inputs" || sourceKind === "secret") && secretInputs.has(stepId)) {
    issues.push({
      code: "secret-input-unsafe-sink",
      path: `outputs.${name}.from`,
      message: `output "${name}" cannot bind directly to secret input "${stepId}"`,
    });
    return true;
  }
  const step = stepById.get(stepId);
  if (
    step !== undefined &&
    "action" in step &&
    step.action === "fill" &&
    step.value !== undefined
  ) {
    const valueScan = findSecretPlaceholders(step.value, secretInputs);
    if (valueScan.found.length > 0 || valueScan.limitExceeded) {
      issues.push({
        code: "secret-input-unsafe-sink",
        path: `outputs.${name}.from`,
        message: `output "${name}" cannot bind to fill step "${stepId}" carrying a secret input`,
      });
      return true;
    }
  }
  return false;
}
