// Assert and predicate step lowering for the RFC 0006 TypeScript target.
//
// Kept separate from `compile-ts-steps.ts` so each module stays well below the
// repository's 450-line cap with one reason to change. Zero playwright-core imports.

import type { CompositePredicate, Predicate } from "../util/predicates.js";
import { assertReadsElement } from "./assert.js";
import type { FlowAssertStep } from "./schema.js";
import type { NormalizedFlowLocator } from "./stability.js";
import { jsJson, jsString, stepVarName } from "./compile-shared.js";

export type TemplateLowerFn = (tpl: string) => string;
export type LocatorResolveFn = (
  target: string,
  localName: string,
  awaited?: boolean,
) => { lines: string[]; locator: NormalizedFlowLocator | undefined };

function isCompositePredicate(p: Predicate): p is CompositePredicate {
  return p.kind === "and" || p.kind === "or" || p.kind === "not";
}

/** Lower an RFC 0006 `assert` step into injection-safe TypeScript statements. */
export function lowerAssertStep(
  step: FlowAssertStep,
  varName: string | undefined,
  usedVars: Set<string>,
  lowerTpl: TemplateLowerFn,
  resolveLoc: LocatorResolveFn,
  context: {
    readonly prior?: { readonly selector: string | undefined };
    /** Variable holding the preceding step's result. */
    readonly actionResult?: string;
  } = {},
): string[] {
  const { prior, actionResult } = context;
  const lines: string[] = [];
  const bagVar = stepVarName(`${step.id}_bag`, usedVars);
  let targetExpr = 'page.locator("body")';
  if (step.target !== undefined) {
    const locVar = stepVarName(`${step.id}_loc`, usedVars);
    lines.push(...resolveLoc(step.target, locVar).lines);
    targetExpr = locVar;
    if (assertReadsElement(step.expect)) {
      lines.push(
        `if ((await ${locVar}.count()) === 0) {`,
        `  throw new Error(${jsString(`assert ${step.id} failed: target ${step.target} matched no element`)});`,
        "}",
      );
    }
  }
  // With no target the assert describes whatever the prior action touched.
  const priorArg =
    prior === undefined
      ? ""
      : prior.selector === undefined
        ? ", flowPrior"
        : `, flowPrior?.selector === ${jsString(prior.selector)} ? flowPrior : undefined`;
  const read = `await readFlowElementBag(${targetExpr}${priorArg})`;
  lines.push(
    actionResult === undefined
      ? `const ${bagVar} = ${read};`
      : `const ${bagVar} = { ...(${actionResult} !== undefined ? { actionResult: ${actionResult} } : {}), ...(${read}) };`,
  );

  const exp = step.expect;
  const includesChecks: Array<[string | undefined, string, string]> = [
    [exp.textIncludes, `${bagVar}.element.displayText`, "element.displayText"],
    [exp.displayTextIncludes, `${bagVar}.element.displayText`, "element.displayText"],
    [
      exp.controlDisplayTextIncludes,
      `${bagVar}.element.ownerControl.displayTextAfter`,
      "element.ownerControl.displayTextAfter",
    ],
    [exp.containerTextIncludes, `${bagVar}.element.container.rowText`, "element.container.rowText"],
  ];
  for (const [rawExpected, actualExpr, label] of includesChecks) {
    if (rawExpected === undefined) continue;
    const expected = lowerTpl(rawExpected);
    lines.push(
      `if (typeof ${actualExpr} !== "string" || !${actualExpr}.includes(${expected})) {`,
      `  throw new Error(${jsString(`assert ${step.id} failed: ${label} does not include `)} + JSON.stringify(${expected}));`,
      "}",
    );
  }
  if (exp.valueEquals !== undefined) {
    const expected = lowerTpl(exp.valueEquals);
    lines.push(
      `if (${bagVar}.element.value !== (${expected})) {`,
      `  throw new Error(${jsString(`assert ${step.id} failed: element.value !== `)} + JSON.stringify(${expected}));`,
      "}",
    );
  }
  if (exp.controlChanged !== undefined) {
    lines.push(
      `if (${bagVar}.element.ownerControl.changed !== ${exp.controlChanged ? "true" : "false"}) {`,
      `  throw new Error(${jsString(`assert ${step.id} failed: element.ownerControl.changed !== ${String(exp.controlChanged)}`)});`,
      "}",
    );
  }
  if (exp.predicate !== undefined) {
    const predExpr = lowerPredicateExpr(exp.predicate, lowerTpl);
    lines.push(
      `if (!evalFlowPredicate(${predExpr}, ${bagVar})) {`,
      `  throw new Error(${jsString(`assert ${step.id} failed: predicate did not hold`)});`,
      "}",
    );
  }
  if (varName !== undefined) {
    lines.push(`const ${varName} = true;`);
  }
  return lines;
}

function lowerPredicateExpr(predicate: Predicate, lowerTpl: TemplateLowerFn): string {
  if (isCompositePredicate(predicate)) {
    const kids = predicate.predicates
      .map((child) => lowerPredicateExpr(child, lowerTpl))
      .join(", ");
    return `{ kind: ${jsString(predicate.kind)}, predicates: [${kids}] }`;
  }
  const fields: string[] = [`kind: ${jsString(predicate.kind)}`, `key: ${jsString(predicate.key)}`];
  if (predicate.value !== undefined) {
    const valExpr =
      typeof predicate.value === "string" ? lowerTpl(predicate.value) : jsJson(predicate.value);
    fields.push(`value: ${valExpr}`);
  }
  if (predicate.lo !== undefined) fields.push(`lo: ${jsJson(predicate.lo)}`);
  if (predicate.hi !== undefined) fields.push(`hi: ${jsJson(predicate.hi)}`);
  return `{ ${fields.join(", ")} }`;
}
