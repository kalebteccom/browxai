// Step lowering and runtime helper emitters for the RFC 0006 TypeScript target.
//
// Lowers action, read, and assert steps into injection-safe TypeScript statements
// with explicit stability warnings, runtime locator miss/ambiguity checks, and
// single-pass template expressions. Pure TypeScript with zero playwright-core imports.

import type { FlowActionStep, FlowReadStep, NormalizedFlowDocument } from "./schema.js";
import type { NormalizedFlowLocator } from "./stability.js";
import {
  commentSafe,
  jsJson,
  jsString,
  locatorExprFromSelector,
  lowerTemplateExpr,
  stepVarName,
} from "./compile-shared.js";
import {
  lowerAssertStep,
  type LocatorResolveFn,
  type TemplateLowerFn,
} from "./compile-ts-assert.js";
import { flowReadsActionState } from "./compile-ts-ancestors.js";
import { wrapStepLinesWithFailurePolicy } from "./compile-ts-runtime.js";
import { resolveStepFailurePolicy } from "./failure-policy.js";

export interface LoweredStepsResult {
  lines: string[];
  stepVars: Map<string, string>;
  nullableOutputStepIds: Set<string>;
  usesLocatorHelper: boolean;
  usesElementBagHelper: boolean;
  usesActionState: boolean;
  usesPredicateHelper: boolean;
  usesRequireInputHelper: boolean;
  usesContinueHelper: boolean;
  usesRetryHelper: boolean;
  usesRequireOutputHelper: boolean;
}

function referencedOutputSteps(flow: NormalizedFlowDocument): Set<string> {
  const ids = new Set<string>();
  for (const spec of Object.values(flow.outputs)) {
    const dot = spec.from.indexOf(".");
    if (dot > 0 && dot < spec.from.length - 1) {
      ids.add(spec.from.slice(dot + 1));
    }
  }
  return ids;
}

/** Lower every step in a validated flow into indented TypeScript body lines. */
export function lowerFlowSteps(
  flow: NormalizedFlowDocument,
  options: { readonly guardNavigation?: boolean } = {},
): LoweredStepsResult {
  const lines: string[] = [];
  const stepVars = new Map<string, string>();
  const usedVars = new Set<string>();
  const outputStepIds = referencedOutputSteps(flow);
  const nullableOutputStepIds = new Set<string>();
  const state = {
    usesLocatorHelper: false,
    usesElementBagHelper: false,
    usesActionState: flowReadsActionState(flow),
    usesPredicateHelper: false,
    usesRequireInputHelper: false,
    usesContinueHelper: false,
    usesRetryHelper: false,
    usesRequireOutputHelper: false,
  };

  const trackTemplate = (tpl: string): string => {
    const expr = lowerTemplateExpr(tpl, flow.inputs, "resolvedInputs");
    if (expr.includes("requireFlowInput(")) state.usesRequireInputHelper = true;
    return expr;
  };

  const resolveLocatorLines = (
    target: string,
    localName: string,
    awaited = false,
  ): { lines: string[]; locator: NormalizedFlowLocator | undefined } => {
    const locName = target.startsWith("$") ? target.slice(1) : target;
    const loc = flow.locators[locName];
    if (!loc) return { lines: [], locator: undefined };
    state.usesLocatorHelper = true;
    const out: string[] = [];
    if (loc.stability === "medium" || loc.stability === "low") {
      out.push(
        `// WARNING: ${loc.stability} stability locator ${jsString(`$${loc.name}`)} ` +
          `(durability=${loc.durability}, onMiss=${loc.onMiss})`,
      );
    }
    const meta = {
      stability: loc.stability,
      durability: loc.durability,
      onMiss: awaited ? "wait" : loc.onMiss,
      ...(loc.fallback !== undefined ? { fallback: loc.fallback } : {}),
    };
    out.push(
      `const ${localName} = await resolveFlowLocator(` +
        `${jsString(loc.name)}, ${locatorExprFromSelector(loc.selector)}, ${jsJson(meta)});`,
    );
    return { lines: out, locator: loc };
  };

  if (state.usesActionState) lines.push("let flowPrior: FlowPriorAction | undefined;");

  /** The selector a step's `$name` target stands for. */
  const selectorOf = (target: string | undefined): string | undefined =>
    target === undefined ? undefined : flow.locators[target.replace(/^\$/, "")]?.selector;

  for (const step of flow.steps) {
    const policy = resolveStepFailurePolicy(step);
    const policyTag =
      policy.mode === "continue"
        ? " (onError=continue)"
        : policy.mode === "retry"
          ? ` (onError=retry, retries=${policy.retries}, retryDelayMs=${policy.retryDelayMs})`
          : "";
    lines.push(`// step: ${commentSafe(step.id)}${policyTag}`);
    if (policy.mode === "continue") state.usesContinueHelper = true;
    if (policy.mode === "retry") state.usesRetryHelper = true;

    if ("read" in step) {
      const boundToOutput = outputStepIds.has(step.id);
      const vName = stepVarName(step.id, usedVars);
      stepVars.set(step.id, vName);
      if (policy.mode === "abort") {
        lines.push(
          ...lowerReadStep(step, vName, boundToOutput, trackTemplate, resolveLocatorLines),
        );
      } else {
        if (policy.mode === "continue" && boundToOutput) {
          state.usesRequireOutputHelper = true;
          nullableOutputStepIds.add(step.id);
        }
        const attemptVar = boundToOutput ? stepVarName(`${step.id}_attempt`, usedVars) : vName;
        const innerLines = lowerReadStep(
          step,
          attemptVar,
          boundToOutput,
          trackTemplate,
          resolveLocatorLines,
        );
        lines.push(
          ...wrapStepLinesWithFailurePolicy({
            stepId: step.id,
            policy,
            innerLines,
            kind: "read",
            ...(boundToOutput ? { outputVar: vName, attemptVar } : {}),
          }),
        );
      }
      continue;
    }
    if (step.action === "assert") {
      const bindOutput = outputStepIds.has(step.id);
      const vName = bindOutput ? stepVarName(step.id, usedVars) : undefined;
      if (vName !== undefined) stepVars.set(step.id, vName);
      state.usesElementBagHelper = true;
      const prior = state.usesActionState ? { selector: selectorOf(step.target) } : undefined;
      if (step.expect.predicate !== undefined) state.usesPredicateHelper = true;
      if (policy.mode === "abort") {
        lines.push(
          ...lowerAssertStep(step, vName, usedVars, trackTemplate, resolveLocatorLines, prior),
        );
      } else {
        const attemptVar =
          policy.mode === "retry" && vName !== undefined
            ? stepVarName(`${step.id}_attempt`, usedVars)
            : undefined;
        const innerLines = lowerAssertStep(
          step,
          attemptVar,
          usedVars,
          trackTemplate,
          resolveLocatorLines,
          prior,
        );
        lines.push(
          ...wrapStepLinesWithFailurePolicy({
            stepId: step.id,
            policy,
            innerLines,
            kind: "assert",
            ...(vName !== undefined ? { outputVar: vName } : {}),
            ...(attemptVar !== undefined ? { attemptVar } : {}),
          }),
        );
      }
      continue;
    }
    const actionLines =
      options.guardNavigation === true && step.action === "navigate"
        ? [`await openAllowedUrl(page, ${trackTemplate(step.value ?? "")});`]
        : lowerActionStep(step, usedVars, trackTemplate, resolveLocatorLines);
    // A `waitFor` is not an action on the page, so the prior one stands.
    if (state.usesActionState && step.action !== "waitFor") {
      trackPriorAction(actionLines, selectorOf(step.target), `${step.id}_owner`, usedVars);
    }
    lines.push(
      ...(policy.mode === "abort"
        ? actionLines
        : wrapStepLinesWithFailurePolicy({
            stepId: step.id,
            policy,
            innerLines: actionLines,
            kind: "action",
          })),
    );
  }

  return { lines, stepVars, nullableOutputStepIds, ...state };
}

/** Read the owner text before the action and record the action once it ran. A
 *  failed action leaves no prior one. */
function trackPriorAction(
  lines: string[],
  selector: string | undefined,
  name: string,
  usedVars: Set<string>,
): void {
  const at = lines.findIndex((line) => line.startsWith("await "));
  const locVar = lines.join("\n").match(/const (\w+) = await resolveFlowLocator\(/)?.[1];
  if (selector === undefined || locVar === undefined || at < 0) {
    lines.unshift("flowPrior = undefined;");
    return;
  }
  const ownerVar = stepVarName(name, usedVars);
  lines.splice(
    at,
    0,
    "flowPrior = undefined;",
    `const ${ownerVar} = (await readFlowAncestors(${locVar})).ownerText;`,
  );
  lines.push(
    `flowPrior = { selector: ${jsString(selector)}, locator: ${locVar}, ownerText: ${ownerVar} };`,
  );
}

function lowerActionStep(
  step: FlowActionStep,
  usedVars: Set<string>,
  lowerTpl: TemplateLowerFn,
  resolveLoc: LocatorResolveFn,
): string[] {
  switch (step.action) {
    case "navigate":
      return [`await page.goto(${lowerTpl(step.value ?? "")});`];
    case "goBack":
      return ["await page.goBack();"];
    case "goForward":
      return ["await page.goForward();"];
    case "click":
      return withResolvedTarget(step, usedVars, resolveLoc, (locVar) => [
        `await ${locVar}.click();`,
      ]);
    case "fill":
      return withResolvedTarget(step, usedVars, resolveLoc, (locVar) => [
        `await ${locVar}.fill(${lowerTpl(step.value ?? "")});`,
      ]);
    case "hover":
      return withResolvedTarget(step, usedVars, resolveLoc, (locVar) => [
        `await ${locVar}.hover();`,
      ]);
    case "press":
      if (step.target !== undefined) {
        return withResolvedTarget(step, usedVars, resolveLoc, (locVar) => [
          `await ${locVar}.press(${lowerTpl(step.value ?? "")});`,
        ]);
      }
      return [`await page.keyboard.press(${lowerTpl(step.value ?? "")});`];
    case "select": {
      const raw = step.value ?? "";
      return withResolvedTarget(step, usedVars, resolveLoc, (locVar) => {
        if (raw.includes("{{")) {
          const expr = lowerTpl(raw);
          return [
            `await ${locVar}.selectOption((${expr}).split(",").map((s) => s.trim()).filter((s) => s.length > 0));`,
          ];
        }
        const opts = raw
          .split(",")
          .map((s) => s.trim())
          .filter((s) => s.length > 0);
        return [`await ${locVar}.selectOption(${jsJson(opts)});`];
      });
    }
    case "waitFor": {
      const raw = step.value ?? "";
      // As `run` reads it: `text:` always names text, and a plain value names
      // text when the step has no target. Any visible match ends the wait.
      const waitForText = (text: string): string[] => [
        `await page.getByText(${lowerTpl(text)}).filter({ visible: true }).first().waitFor({ state: "visible" });`,
      ];
      if (raw.startsWith("text:")) return waitForText(raw.slice("text:".length));
      if (step.target !== undefined) {
        return withResolvedTarget(
          step,
          usedVars,
          (target, localName) => resolveLoc(target, localName, true),
          (locVar) => [`await ${locVar}.waitFor({ state: "visible" });`],
        );
      }
      if (raw.length > 0) return waitForText(raw);
      return [`// WARNING: waitFor step ${commentSafe(step.id)} has neither target nor text.`];
    }
    case "chooseOption":
      return withResolvedTarget(step, usedVars, resolveLoc, (locVar) => [
        `await ${locVar}.click();`,
        `await page.getByRole("option", { name: ${lowerTpl(step.value ?? "")} }).first().click();`,
      ]);
  }
}

function withResolvedTarget(
  step: FlowActionStep,
  usedVars: Set<string>,
  resolveLoc: LocatorResolveFn,
  build: (locVar: string) => string[],
): string[] {
  if (step.target === undefined) return [];
  const locVar = stepVarName(`${step.id}_loc`, usedVars);
  const resolved = resolveLoc(step.target, locVar);
  return [...resolved.lines, ...build(locVar)];
}

function lowerReadStep(
  step: FlowReadStep,
  varName: string,
  boundToOutput: boolean,
  lowerTpl: TemplateLowerFn,
  resolveLoc: LocatorResolveFn,
): string[] {
  switch (step.read) {
    case "extract":
      return lowerExtractStep(step, varName, boundToOutput, lowerTpl, resolveLoc);
    case "find":
      return lowerFindStep(step, varName, boundToOutput, lowerTpl, resolveLoc);
    case "eval_js": {
      const lines = [
        `// WARNING: eval_js step ${commentSafe(step.id)} runs ungated in Playwright (requires "eval" capability in browxai).`,
        `const ${varName}: unknown = await page.evaluate(${jsString(step.expr ?? "")});`,
      ];
      if (!boundToOutput) lines.push(`void ${varName};`);
      return lines;
    }
    case "snapshot": {
      const scopeNote = step.scope ? ` (scope: ${commentSafe(step.scope)})` : "";
      const lines = [
        `// WARNING: snapshot${scopeNote} is an agent orientation read with no direct Playwright script equivalent.`,
      ];
      if (boundToOutput) {
        lines.push(`const ${varName}: Record<string, unknown> = {};`);
      }
      return lines;
    }
  }
}

function lowerFindStep(
  step: FlowReadStep,
  varName: string,
  boundToOutput: boolean,
  lowerTpl: TemplateLowerFn,
  resolveLoc: LocatorResolveFn,
): string[] {
  const lines: string[] = [];
  const locVar = `${varName}_loc`;
  if (step.target !== undefined) {
    const resolved = resolveLoc(step.target, locVar);
    lines.push(...resolved.lines);
  } else {
    const queryExpr = lowerTpl(step.query ?? "");
    lines.push(
      `// WARNING: find step ${commentSafe(step.id)} has no named locator; falling back to getByText.`,
    );
    lines.push(`const ${locVar} = page.getByText(${queryExpr}).first();`);
  }
  if (boundToOutput) {
    lines.push(
      `const ${varName} = { count: await ${locVar}.count(), text: (await ${locVar}.innerText()).trim() };`,
    );
  } else {
    lines.push(`void ${locVar};`);
  }
  return lines;
}

function lowerExtractStep(
  step: FlowReadStep,
  varName: string,
  boundToOutput: boolean,
  lowerTpl: TemplateLowerFn,
  resolveLoc: LocatorResolveFn,
): string[] {
  const lines: string[] = [];
  const schema = step.schema ?? {};
  const props = asRecord(schema["properties"]);
  if (schema["type"] !== "object" || props === null) {
    lines.push(
      `// WARNING: extract step ${commentSafe(step.id)} schema is not a top-level object with properties.`,
    );
    lines.push(`const ${varName}: Record<string, unknown> = {};`);
    if (!boundToOutput) lines.push(`void ${varName};`);
    return lines;
  }

  let rootExpr = "page";
  if (step.target !== undefined) {
    const rootVar = `${varName}_root`;
    lines.push(...resolveLoc(step.target, rootVar).lines);
    rootExpr = rootVar;
  } else if (step.scope !== undefined) {
    if (/^e\d+$/.test(step.scope)) {
      lines.push(
        `// WARNING: extract scope ${jsString(step.scope)} is a session-local ref; reading page-wide.`,
      );
    } else {
      rootExpr = `page.locator(${lowerTpl(step.scope)})`;
    }
  }

  lines.push(`const ${varName}: Record<string, unknown> = {`);
  for (const [key, sub] of Object.entries(props)) {
    const prop = asRecord(sub);
    const type = prop && typeof prop["type"] === "string" ? prop["type"] : undefined;
    const keyOut = jsString(key);
    if (type === "object" || type === "array") {
      lines.push(
        `  ${keyOut}: null, // WARNING: nested ${commentSafe(type)} extract field requires manual lowering.`,
      );
      continue;
    }
    const hint = prop ? asRecord(prop["x-browx-source"]) : null;
    const selector = hint && typeof hint["selector"] === "string" ? hint["selector"] : undefined;
    if (hint === null || selector === undefined) {
      lines.push(
        `  ${keyOut}: null, // WARNING: no x-browx-source.selector recorded for extract field.`,
      );
      continue;
    }
    const leafTarget = `${rootExpr}.locator(${jsString(selector)}).first()`;
    lines.push(`  ${keyOut}: ${extractLeafExpr(leafTarget, hint)},`);
  }
  lines.push("};");
  if (!boundToOutput) lines.push(`void ${varName};`);
  return lines;
}

function extractLeafExpr(target: string, hint: Record<string, unknown>): string {
  if (typeof hint["attr"] === "string") {
    return `await ${target}.getAttribute(${jsString(hint["attr"])})`;
  }
  if (hint["value"] === true || hint["prop"] === "value") {
    return `await ${target}.inputValue()`;
  }
  if (typeof hint["prop"] === "string") {
    return `await ${target}.evaluate((el, p) => (el as unknown as Record<string, unknown>)[p], ${jsString(hint["prop"])})`;
  }
  return `(await ${target}.innerText()).trim()`;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
