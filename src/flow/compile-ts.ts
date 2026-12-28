// RFC 0006 Slice 2: TypeScript flow compiler (`--target ts`).
//
// Compiles a validated FlowDocument into a self-contained, strictly typed
// TypeScript module exposing typed Inputs/Outputs interfaces and an async
// runner `(page: Page, inputs) => Promise<Outputs>`. Every string, URL,
// selector, value, and comment is escaped via `jsString`/`jsJson`/`commentSafe`
// to prevent code injection from untrusted YAML. Pure TS with zero
// `playwright-core` imports in `src/flow/` itself.

import type { Capability } from "../util/capabilities.js";
import type { FlowInputSpec, FlowInputType } from "./interpolation.js";
import type { FlowDocument, NormalizedFlowDocument } from "./schema.js";
import type { FlowStalenessAssessment } from "./staleness.js";
import type { LocatorContractReport } from "./stability.js";
import {
  assertNoSecretInputsForStandaloneTarget,
  commentSafe,
  inputIsRequired,
  jsJson,
  jsString,
  outputTsType,
  prepareFlowForCompile,
  propKey,
  toCamelIdentifier,
  toPascalIdentifier,
  toSafeFilenameSlug,
  type CompileCommonOptions,
  type PreparedFlow,
} from "./compile-shared.js";
import { emitNavigationGuard, NAVIGATION_GUARD_IMPORTS } from "./compile-mcp-guard.js";
import { emitRuntimeHelpers } from "./compile-ts-runtime.js";
import { lowerFlowSteps } from "./compile-ts-steps.js";

export interface CompileTsOptions extends CompileCommonOptions {
  /** Optional custom name for the exported async runner function. */
  functionName?: string;
}

export interface CompileTsResult {
  code: string;
  suggestedFilename: string;
  functionName: string;
  inputsTypeName: string;
  outputsTypeName: string;
  warnings: string[];
  derivedCapabilities: Capability[];
  stability: LocatorContractReport;
  staleness: FlowStalenessAssessment;
}

export interface RenderedFlowRunner {
  lines: string[];
  functionName: string;
  inputsTypeName: string;
  outputsTypeName: string;
  usesLocatorType: boolean;
  usesFailurePolicy: boolean;
  /** Extra module imports the emitted helpers need. */
  imports: readonly string[];
}

function inputTsType(kind: FlowInputType): string {
  switch (kind) {
    case "string":
    case "secret":
      return "string";
    case "number":
      return "number";
    case "boolean":
      return "boolean";
  }
}

/** Render the typed interfaces, runtime input validator, runtime helpers, and
 *  exported async runner function for a prepared flow. Shared by both `--target ts`
 *  and `--target mcp` so both targets lower steps identically. */
export function renderFlowRunnerBody(
  prepared: PreparedFlow,
  options: { functionName?: string; target?: "ts" | "mcp" } = {},
): RenderedFlowRunner {
  assertNoSecretInputsForStandaloneTarget(prepared.flow, options.target ?? "ts");
  const { flow } = prepared;
  const pascal = toPascalIdentifier(flow.name, "Flow");
  const defaultFnName = `run${pascal}`;
  const functionName =
    options.functionName !== undefined && options.functionName.trim().length > 0
      ? toCamelIdentifier(options.functionName, defaultFnName)
      : defaultFnName;
  const inputsTypeName = `${pascal}Inputs`;
  const outputsTypeName = `${pascal}Outputs`;

  const lines: string[] = [];
  lines.push(...renderInputsInterface(inputsTypeName, flow.inputs));
  lines.push(...renderOutputsInterface(outputsTypeName, flow));

  const guardNavigation =
    options.target === "mcp" &&
    flow.steps.some((step) => "action" in step && step.action === "navigate");
  const lowered = lowerFlowSteps(flow, { guardNavigation });
  lines.push(...renderInputResolver(inputsTypeName, flow.inputs));
  lines.push(...emitRuntimeHelpers(lowered));
  if (guardNavigation) lines.push(...emitNavigationGuard());
  const imports = [
    ...(guardNavigation ? NAVIGATION_GUARD_IMPORTS : []),
    ...(lowered.usesRegexHelper ? ['import { createContext, Script } from "node:vm";'] : []),
  ];

  const inputEntries = Object.entries(flow.inputs);
  const hasRequiredInput = inputEntries.some(([, spec]) => inputIsRequired(spec));
  const usesFailurePolicy = lowered.usesContinueHelper || lowered.usesRetryHelper;
  const paramDecl = hasRequiredInput
    ? `inputs: ${inputsTypeName}`
    : `inputs: ${inputsTypeName} = {}`;
  const optsDecl = usesFailurePolicy ? ", options?: FlowRunOptions" : "";

  if (flow.description !== undefined) {
    lines.push(`/** ${commentSafe(flow.description)} */`);
  }
  lines.push(
    `export async function ${functionName}(page: Page, ${paramDecl}${optsDecl}): Promise<${outputsTypeName}> {`,
  );
  lines.push("  const resolvedInputs = resolveFlowInputsRuntime(inputs);");
  if (inputEntries.length === 0) {
    lines.push("  void resolvedInputs;");
  }
  for (const stepLine of lowered.lines) {
    lines.push(`  ${stepLine}`);
  }
  lines.push(...renderOutputsReturn(flow, lowered.stepVars, lowered.nullableOutputStepIds));
  lines.push("}");

  return {
    lines,
    functionName,
    inputsTypeName,
    outputsTypeName,
    usesLocatorType: lowered.usesLocatorHelper || lowered.usesElementBagHelper,
    usesFailurePolicy,
    imports,
  };
}

function renderInputsInterface(
  typeName: string,
  inputs: Readonly<Record<string, FlowInputSpec>>,
): string[] {
  const entries = Object.entries(inputs);
  if (entries.length === 0) {
    return [
      `export type ${typeName} = Record<string, never>;`,
      `export type FlowInputs = ${typeName};`,
      "",
    ];
  }
  const lines = [`export interface ${typeName} {`];
  for (const [name, spec] of entries) {
    if (spec.type === "secret") {
      const prefix = spec.description !== undefined ? `${commentSafe(spec.description)} ` : "";
      lines.push(
        `  /** ${prefix}(registered secret alias name from register_secret; never pass a raw secret value) */`,
      );
    } else if (spec.description !== undefined) {
      lines.push(`  /** ${commentSafe(spec.description)} */`);
    }
    const opt = inputIsRequired(spec) ? "" : "?";
    lines.push(`  ${propKey(name)}${opt}: ${inputTsType(spec.type)};`);
  }
  lines.push("}", `export type FlowInputs = ${typeName};`, "");
  return lines;
}

function renderOutputsInterface(typeName: string, flow: NormalizedFlowDocument): string[] {
  const entries = Object.entries(flow.outputs);
  if (entries.length === 0) {
    return [
      `export type ${typeName} = Record<string, never>;`,
      `export type FlowOutputs = ${typeName};`,
      "",
    ];
  }
  const lines = [`export interface ${typeName} {`];
  for (const [name, spec] of entries) {
    if (spec.description !== undefined) {
      lines.push(`  /** ${commentSafe(spec.description)} */`);
    }
    lines.push(`  ${propKey(name)}: ${outputTsType(spec.type)};`);
  }
  lines.push("}", `export type FlowOutputs = ${typeName};`, "");
  return lines;
}

function renderInputResolver(
  inputsTypeName: string,
  inputs: Readonly<Record<string, FlowInputSpec>>,
): string[] {
  const entries = Object.entries(inputs);
  if (entries.length === 0) {
    return [
      `function resolveFlowInputsRuntime(raw: ${inputsTypeName}): Record<string, never> {`,
      '  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {',
      '    throw new Error("Flow inputs must be an object");',
      "  }",
      "  const extra = Object.keys(raw);",
      "  if (extra.length > 0) {",
      '    throw new Error("Unknown flow input(s): " + extra.join(", "));',
      "  }",
      "  return {};",
      "}",
      "",
    ];
  }

  const lines: string[] = ["interface ResolvedFlowInputs {"];
  for (const [name, spec] of entries) {
    const guaranteed = spec.required === true || spec.default !== undefined;
    lines.push(`  ${propKey(name)}${guaranteed ? "" : "?"}: ${inputTsType(spec.type)};`);
  }
  lines.push("}", "");

  const allowedNames = entries.map(([name]) => name);
  lines.push(
    `const ALLOWED_FLOW_INPUTS = new Set<string>(${jsJson(allowedNames)});`,
    "",
    `function resolveFlowInputsRuntime(raw: ${inputsTypeName}): ResolvedFlowInputs {`,
    '  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {',
    '    throw new Error("Flow inputs must be an object");',
    "  }",
    "  const bag = raw as unknown as Record<string, unknown>;",
    "  for (const key of Object.keys(bag)) {",
    "    if (!ALLOWED_FLOW_INPUTS.has(key)) {",
    '      throw new Error("Unknown flow input: " + key);',
    "    }",
    "  }",
  );

  for (const [name, spec] of entries) {
    const rawVar = `raw_${name}`;
    const resolvedVar = `val_${name}`;
    const hasProp = `Object.prototype.hasOwnProperty.call(bag, ${jsString(name)})`;
    lines.push(`  const ${rawVar} = ${hasProp} ? bag[${jsString(name)}] : undefined;`);
    lines.push(
      `  let ${resolvedVar}: ${inputTsType(spec.type)}${spec.required === true || spec.default !== undefined ? "" : " | undefined"};`,
    );
    lines.push(`  if (${rawVar} === undefined) {`);
    if (spec.default !== undefined) {
      lines.push(`    ${resolvedVar} = ${jsJson(spec.default)};`);
    } else if (spec.required === true) {
      lines.push(
        `    throw new Error(${jsString(`Missing required input "${name}" (${spec.type})`)});`,
      );
    } else {
      lines.push(`    ${resolvedVar} = undefined;`);
    }
    lines.push("  } else {");
    lines.push(`    if (!(${runtimeTypeCheck(rawVar, spec.type)})) {`);
    lines.push(
      `      throw new Error(${jsString(`Invalid type for input "${name}": expected ${spec.type}`)});`,
    );
    lines.push("    }");
    lines.push(`    ${resolvedVar} = ${rawVar};`);
    lines.push("  }");
  }

  lines.push("  return {");
  for (const [name, spec] of entries) {
    const resolvedVar = `val_${name}`;
    if (spec.required === true || spec.default !== undefined) {
      lines.push(`    ${propKey(name)}: ${resolvedVar},`);
    } else {
      lines.push(
        `    ...(${resolvedVar} !== undefined ? { ${propKey(name)}: ${resolvedVar} } : {}),`,
      );
    }
  }
  lines.push("  };", "}", "");
  return lines;
}

function runtimeTypeCheck(varName: string, kind: FlowInputType): string {
  if (kind === "string" || kind === "secret") return `typeof ${varName} === "string"`;
  if (kind === "boolean") return `typeof ${varName} === "boolean"`;
  return `typeof ${varName} === "number" && Number.isFinite(${varName})`;
}

function renderOutputsReturn(
  flow: NormalizedFlowDocument,
  stepVars: ReadonlyMap<string, string>,
  nullableOutputStepIds: ReadonlySet<string>,
): string[] {
  const entries = Object.entries(flow.outputs);
  if (entries.length === 0) return ["  return {};"];
  const lines = ["  return {"];
  for (const [name, spec] of entries) {
    const dot = spec.from.indexOf(".");
    const sourceKind = spec.from.slice(0, dot);
    const stepId = spec.from.slice(dot + 1);
    const vName = stepVars.get(stepId) ?? "undefined";
    const tsType = outputTsType(spec.type);
    const expr = nullableOutputStepIds.has(stepId)
      ? `requireFlowStepOutput(${jsString(name)}, ${jsString(stepId)}, ${vName}) as ${tsType}`
      : sourceKind === "assert" && spec.type === "boolean"
        ? vName
        : sourceKind === "extract" && spec.type === "object"
          ? vName
          : `${vName} as unknown as ${tsType}`;
    lines.push(`    ${propKey(name)}: ${expr},`);
  }
  lines.push("  };");
  return lines;
}

/** Compile a validated FlowDocument into a self-contained typed TypeScript module. */
export function compileFlowToTs(
  doc: FlowDocument | NormalizedFlowDocument,
  options: CompileTsOptions = {},
): CompileTsResult {
  const prepared = prepareFlowForCompile(doc, options);
  assertNoSecretInputsForStandaloneTarget(prepared.flow, "ts");
  const runner = renderFlowRunnerBody(prepared, {
    target: "ts",
    ...(options.functionName !== undefined ? { functionName: options.functionName } : {}),
  });

  const typeImports = runner.usesLocatorType ? "Page, Locator" : "Page";
  const header: string[] = [
    `// Generated by browxai compile --target ts`,
    `// Flow: ${commentSafe(prepared.flow.name)}`,
    ...(prepared.flow.description !== undefined
      ? [`// Description: ${commentSafe(prepared.flow.description)}`]
      : []),
    ...(prepared.flow.recordedAgainst !== undefined
      ? [`// Recorded against: ${commentSafe(prepared.flow.recordedAgainst)}`]
      : []),
    `// Derived capabilities: ${prepared.derivedCapabilities.join(", ") || "none"}`,
    `// Locator stability summary: total=${prepared.stability.summary.total}, high=${prepared.stability.summary.high}, medium=${prepared.stability.summary.medium}, low=${prepared.stability.summary.low}, snapshotOnly=${prepared.stability.summary.unverifiedDurability}`,
  ];
  for (const w of prepared.warnings) {
    header.push(`// WARNING: ${commentSafe(w)}`);
  }
  header.push(
    "",
    ...runner.imports,
    `import type { ${typeImports} } from "playwright-core";`,
    "",
    `export const REQUIRED_CAPABILITIES: readonly string[] = ${jsJson(prepared.derivedCapabilities)};`,
    "",
  );

  const code = [...header, ...runner.lines, ""].join("\n");
  const slug = toSafeFilenameSlug(prepared.flow.name);

  return {
    code,
    suggestedFilename: `${slug}.flow.ts`,
    functionName: runner.functionName,
    inputsTypeName: runner.inputsTypeName,
    outputsTypeName: runner.outputsTypeName,
    warnings: prepared.warnings,
    derivedCapabilities: prepared.derivedCapabilities,
    stability: prepared.stability,
    staleness: prepared.staleness,
  };
}
