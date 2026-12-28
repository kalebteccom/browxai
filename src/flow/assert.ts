// RFC 0006 `assert` step expectation contract.
//
// Reuses the predicate vocabulary that `batch.expect` (`src/util/batch.ts`)
// and `verify_predicate` (`src/util/predicates.ts`) already define rather than
// inventing a second assertion DSL. Adds RFC 0006's `textIncludes` shorthand,
// which lowers directly onto `displayTextIncludes` (`element.displayText`).

import { evaluateExpect, type BatchExpect } from "../util/batch.js";
import {
  allowedKeyRoots,
  evaluatePredicate,
  isAllowedKey,
  type CompositePredicate,
  type Predicate,
} from "../util/predicates.js";
import {
  resolveTemplate,
  validateTemplate,
  type FlowInputScalar,
  type ResolveTemplateOptions,
} from "./interpolation.js";
import { checkNoSecretPlaceholders } from "./secret-sinks.js";

function isCompositePredicate(p: Predicate): p is CompositePredicate {
  return p.kind === "and" || p.kind === "or" || p.kind === "not";
}

/** Maximum nesting depth for composite `and`/`or`/`not` predicates (L7). */
export const MAX_PREDICATE_DEPTH = 16;

export interface FlowAssertExpect extends BatchExpect {
  /** RFC 0006 shorthand: element's visible display text includes substring.
   *  Lowers onto `displayTextIncludes` (`element.displayText`). */
  textIncludes?: string;
  /** Optional general predicate from `src/util/predicates.ts`. */
  predicate?: Predicate;
}

export interface AssertValidationIssue {
  code: string;
  path: string;
  message: string;
}

export type FlowAssertOutcome = { ok: true } | { ok: false; reason: string };

function predicateReads(predicate: Predicate, root: string): boolean {
  if (isCompositePredicate(predicate)) {
    return predicate.predicates.some((child) => predicateReads(child, root));
  }
  return predicate.key.split(".")[0] === root;
}

/** True when the expectation reads the element: a shorthand, or a predicate key
 *  under `element`. */
export function assertReadsElement(expect: FlowAssertExpect): boolean {
  const { predicate, ...shorthands } = expect;
  if (Object.values(shorthands).some((v) => v !== undefined)) return true;
  return predicate !== undefined && predicateReads(predicate, "element");
}

/** True when a predicate key reads the preceding step's result. */
export function assertReadsActionResult(expect: FlowAssertExpect): boolean {
  return expect.predicate !== undefined && predicateReads(expect.predicate, "actionResult");
}

/** Validate a flow `assert` step's `expect` block at load time: at least one
 *  condition present, all `{{...}}` template refs declared, and every predicate
 *  accessor key on the `predicates.ts` allow-list. */
export function validateAssertExpect(
  expect: FlowAssertExpect,
  declaredInputs: ReadonlySet<string>,
  basePath: string,
  secretInputs?: ReadonlySet<string>,
): AssertValidationIssue[] {
  const issues: AssertValidationIssue[] = [];
  const hasAny =
    expect.textIncludes !== undefined ||
    expect.valueEquals !== undefined ||
    expect.displayTextIncludes !== undefined ||
    expect.controlDisplayTextIncludes !== undefined ||
    expect.containerTextIncludes !== undefined ||
    expect.controlChanged !== undefined ||
    expect.predicate !== undefined;

  if (!hasAny) {
    issues.push({
      code: "empty-assert-expect",
      path: basePath,
      message: "assert step `expect` must declare at least one predicate condition",
    });
    return issues;
  }

  const stringFields: ReadonlyArray<
    keyof Pick<
      FlowAssertExpect,
      | "textIncludes"
      | "valueEquals"
      | "displayTextIncludes"
      | "controlDisplayTextIncludes"
      | "containerTextIncludes"
    >
  > = [
    "textIncludes",
    "valueEquals",
    "displayTextIncludes",
    "controlDisplayTextIncludes",
    "containerTextIncludes",
  ];

  const tplOpts = secretInputs !== undefined ? { secretInputs, allowSecret: false } : {};
  for (const field of stringFields) {
    const val = expect[field];
    if (val !== undefined) {
      issues.push(...validateTemplate(val, declaredInputs, `${basePath}.${field}`, tplOpts));
    }
  }

  if (expect.predicate !== undefined) {
    validatePredicateTree(
      expect.predicate,
      declaredInputs,
      `${basePath}.predicate`,
      0,
      issues,
      secretInputs,
    );
  }
  return issues;
}

function validatePredicateTree(
  predicate: Predicate,
  declaredInputs: ReadonlySet<string>,
  path: string,
  depth: number,
  issues: AssertValidationIssue[],
  secretInputs?: ReadonlySet<string>,
): void {
  if (depth > MAX_PREDICATE_DEPTH) {
    issues.push({
      code: "predicate-depth-exceeded",
      path,
      message: `predicate nesting exceeds maximum depth (${MAX_PREDICATE_DEPTH})`,
    });
    return;
  }
  if (isCompositePredicate(predicate)) {
    if (predicate.kind === "not" && predicate.predicates.length !== 1) {
      issues.push({
        code: "invalid-predicate",
        path,
        message: 'predicate "not" requires exactly 1 child predicate',
      });
    } else if (predicate.predicates.length === 0) {
      issues.push({
        code: "invalid-predicate",
        path,
        message: `predicate "${predicate.kind}" requires at least 1 child predicate`,
      });
    }
    for (let i = 0; i < predicate.predicates.length; i += 1) {
      validatePredicateTree(
        predicate.predicates[i]!,
        declaredInputs,
        `${path}.predicates[${i}]`,
        depth + 1,
        issues,
        secretInputs,
      );
    }
    return;
  }

  if (secretInputs !== undefined && secretInputs.size > 0) {
    checkNoSecretPlaceholders(predicate.key, secretInputs, `${path}.key`, issues);
  }
  if (!isAllowedKey(predicate.key)) {
    issues.push({
      code: "disallowed-predicate-key",
      path: `${path}.key`,
      message:
        `predicate key "${predicate.key}" is outside the allow-list ` +
        `(roots: ${allowedKeyRoots().join(", ")})`,
    });
  }
  if (typeof predicate.value === "string") {
    const tplOpts = secretInputs !== undefined ? { secretInputs, allowSecret: false } : {};
    issues.push(...validateTemplate(predicate.value, declaredInputs, `${path}.value`, tplOpts));
  }
}

export interface EvaluateFlowAssertOptions {
  /** Secret input names that must never be interpolated inside assertions. */
  readonly secretInputs?: ReadonlySet<string>;
}

/** Evaluate a flow `assert` expectation against a runtime data bag,
 *  interpolating `{{...}}` placeholders against `inputs` when supplied.
 *  Delegates directly to `evaluateExpect` and `evaluatePredicate`. */
export function evaluateFlowAssert(
  expect: FlowAssertExpect,
  body: unknown,
  inputs?: Readonly<Record<string, FlowInputScalar>>,
  options?: EvaluateFlowAssertOptions,
): FlowAssertOutcome {
  const resolveOpts: ResolveTemplateOptions =
    options?.secretInputs !== undefined
      ? { secretInputs: options.secretInputs, allowSecret: false }
      : { allowSecret: false };
  const interp = (s: string): string => (inputs ? resolveTemplate(s, inputs, resolveOpts) : s);

  if (expect.textIncludes !== undefined) {
    const textCheck = evaluateExpect({ displayTextIncludes: interp(expect.textIncludes) }, body);
    if (textCheck) return { ok: false, reason: textCheck };
  }

  const batchExpect: BatchExpect = {};
  if (expect.valueEquals !== undefined) batchExpect.valueEquals = interp(expect.valueEquals);
  if (expect.displayTextIncludes !== undefined) {
    batchExpect.displayTextIncludes = interp(expect.displayTextIncludes);
  }
  if (expect.controlDisplayTextIncludes !== undefined) {
    batchExpect.controlDisplayTextIncludes = interp(expect.controlDisplayTextIncludes);
  }
  if (expect.containerTextIncludes !== undefined) {
    batchExpect.containerTextIncludes = interp(expect.containerTextIncludes);
  }
  if (expect.controlChanged !== undefined) batchExpect.controlChanged = expect.controlChanged;

  const unread = unreadActionState(expect, body);
  if (unread) return { ok: false, reason: unread };

  const batchViolation = evaluateExpect(batchExpect, body);
  if (batchViolation) return { ok: false, reason: batchViolation };

  if (expect.predicate !== undefined) {
    const resolved = inputs
      ? interpolatePredicate(expect.predicate, inputs, 0, resolveOpts)
      : expect.predicate;
    const res = evaluatePredicate(resolved, body);
    if (!res.ok) {
      const keyPrefix = res.key ? `${res.key}: ` : "";
      return {
        ok: false,
        reason: `${keyPrefix}expected ${res.expected} (got ${JSON.stringify(res.actual ?? null)})`,
      };
    }
  }
  return { ok: true };
}

/** `controlChanged` and `containerTextIncludes` come from the prior action on
 *  the asserted target. Says so when there is no such reading. */
function unreadActionState(expect: FlowAssertExpect, body: unknown): string | null {
  const element = (body as { element?: Record<string, Record<string, unknown> | undefined> } | null)
    ?.element;
  const missing = [
    expect.controlChanged !== undefined && element?.["ownerControl"]?.["changed"] === undefined
      ? "controlChanged"
      : null,
    expect.containerTextIncludes !== undefined && element?.["container"]?.["rowText"] === undefined
      ? "containerTextIncludes"
      : null,
  ].filter((name) => name !== null);
  return missing.length === 0
    ? null
    : `${missing.join(" and ")} is read from the preceding action on the same target, and there is no reading`;
}

function interpolatePredicate(
  predicate: Predicate,
  inputs: Readonly<Record<string, FlowInputScalar>>,
  depth: number,
  resolveOpts: ResolveTemplateOptions,
): Predicate {
  if (depth > MAX_PREDICATE_DEPTH) {
    throw new Error(`interpolatePredicate: exceeded maximum depth (${MAX_PREDICATE_DEPTH})`);
  }
  if (isCompositePredicate(predicate)) {
    return {
      kind: predicate.kind,
      predicates: predicate.predicates.map((child) =>
        interpolatePredicate(child, inputs, depth + 1, resolveOpts),
      ),
    };
  }
  if (typeof predicate.value === "string") {
    return { ...predicate, value: resolveTemplate(predicate.value, inputs, resolveOpts) };
  }
  return predicate;
}
