// Shared compiler primitives for RFC 0006 flow targets (TypeScript and MCP).
//
// Owns fail-closed flow validation, compiler warning collection, capability
// derivation, and re-exports injection-safe escaping, identifier, template
// lowering, and locator lowering helpers from `compile-primitives.ts`. Pure
// TypeScript with zero `playwright-core` imports.

import type { Capability } from "../util/capabilities.js";
import { FlowCompileError, isUnsafeIdentifier } from "./compile-primitives.js";
import { resolveStepFailurePolicy } from "./failure-policy.js";
import { secretPlaceholderName } from "./interpolation.js";
import { validateFlow, type FlowDocument, type NormalizedFlowDocument } from "./schema.js";
import { assessFlowStaleness, type FlowStalenessAssessment } from "./staleness.js";
import type { FlowLocatorInput, LocatorContractReport } from "./stability.js";

export {
  DENIED_IDENTIFIERS,
  FlowCompileError,
  commentSafe,
  inputIsRequired,
  isUnsafeIdentifier,
  jsJson,
  jsString,
  locatorExprFromSelector,
  lowerTemplateExpr,
  outputTsType,
  propAccess,
  propKey,
  stepVarName,
  toCamelIdentifier,
  toMcpToolName,
  toPascalIdentifier,
  toSafeFilenameSlug,
} from "./compile-primitives.js";
export type { FlowCompileErrorCode } from "./compile-primitives.js";

export interface CompileCommonOptions {
  /** When true, refuse flows with low-stability or overstated locators. */
  strictStability?: boolean;
  /** Permits low-stability locators even under strictStability (overstated
   *  stability still fails). */
  allowLowStability?: boolean;
  /** Optional reference clock for staleness diagnostics. */
  now?: Date;
  /** Optional staleness threshold in days (default 90). */
  maxAgeDays?: number;
}

export interface PreparedFlow {
  flow: NormalizedFlowDocument;
  stability: LocatorContractReport;
  staleness: FlowStalenessAssessment;
  warnings: string[];
  derivedCapabilities: Capability[];
}

const CAPABILITY_ORDER: readonly Capability[] = ["navigation", "action", "read", "eval", "secrets"];

/** Deterministically derive the minimal browxai capabilities a flow needs from
 *  its declared steps and inputs. Any `type: "secret"` input requires `"secrets"`. */
export function deriveFlowCapabilities(flow: NormalizedFlowDocument): Capability[] {
  const needed = new Set<Capability>();
  for (const step of flow.steps) {
    // `run` counts the matches of a target through `verify_count`.
    if (step.target !== undefined) needed.add("read");
    if ("read" in step) {
      if (step.read === "eval_js") needed.add("eval");
      else needed.add("read");
      continue;
    }
    if (step.action === "assert") {
      needed.add("read");
      continue;
    }
    if (step.action === "navigate" || step.action === "goBack" || step.action === "goForward") {
      needed.add("navigation");
    } else {
      needed.add("action");
    }
  }
  if (Object.values(flow.inputs).some((spec) => spec.type === "secret")) {
    needed.add("secrets");
  }
  return CAPABILITY_ORDER.filter((cap) => needed.has(cap));
}

function toRawFlowDocument(doc: FlowDocument | NormalizedFlowDocument): FlowDocument {
  if (doc.locators === undefined) return doc;
  const locators: Record<string, FlowLocatorInput> = {};
  for (const [name, entry] of Object.entries(doc.locators)) {
    if (typeof entry === "string") {
      locators[name] = entry;
      continue;
    }
    locators[name] = {
      selector: entry.selector,
      ...(entry.stability !== undefined ? { stability: entry.stability } : {}),
      ...(entry.durability !== undefined ? { durability: entry.durability } : {}),
      ...(entry.onMiss !== undefined ? { onMiss: entry.onMiss } : {}),
      ...(entry.fallback !== undefined ? { fallback: entry.fallback } : {}),
    };
  }
  return {
    name: doc.name,
    ...(doc.description !== undefined ? { description: doc.description } : {}),
    ...(doc.recordedAgainst !== undefined ? { recordedAgainst: doc.recordedAgainst } : {}),
    locators,
    ...(doc.inputs !== undefined ? { inputs: doc.inputs } : {}),
    ...(doc.outputs !== undefined ? { outputs: doc.outputs } : {}),
    steps: doc.steps,
  };
}

/** Refuse standalone Playwright compilation (`--target ts` or `--target mcp`)
 *  when a flow declares any `type: "secret"` input or types a `<NAME>` alias: raw Playwright scripts have
 *  no `SecretRegistry` or `register_secret` runtime and would type literal
 *  `"<ALIAS>"` strings into form fields. */
export function assertNoSecretInputsForStandaloneTarget(
  flow: NormalizedFlowDocument,
  target: "ts" | "mcp",
): void {
  const secretNames = Object.entries(flow.inputs)
    .filter(([, spec]) => spec.type === "secret")
    .map(([name]) => name);
  for (const step of flow.steps) {
    if (!("action" in step) || (step.action !== "fill" && step.action !== "press")) continue;
    if (secretPlaceholderName(step.value ?? "") !== undefined) secretNames.push(step.value!);
  }
  if (secretNames.length === 0) return;
  throw new FlowCompileError(
    "secret-input-requires-daemon",
    `standalone --target ${target} compilation cannot resolve type "secret" input(s) or secret alias(es) ` +
      `(${secretNames.join(", ")}): raw Playwright code has no register_secret runtime and ` +
      'would literally type "<ALIAS>" into page inputs. Execute this flow with `browxai run` ' +
      'against a `browxai serve --socket` daemon (with the "secrets" capability enabled), ' +
      "where SecretRegistry materializes <ALIAS> with origin scoping and egress masking.",
  );
}

/** Validate, check identifier hygiene, enforce stability policy, and derive
 *  capabilities before emitting any compile target. Fails closed on invalid
 *  flows, unsupported secret inputs, unsafe identifiers, or strict stability
 *  violations. */
export function prepareFlowForCompile(
  doc: FlowDocument | NormalizedFlowDocument,
  options: CompileCommonOptions = {},
): PreparedFlow {
  checkRawIdentifiers(doc);
  const raw = toRawFlowDocument(doc);
  const validation = validateFlow(raw, {
    strict: options.strictStability === true,
    allowLowStability: options.allowLowStability === true,
  });

  if (!validation.ok) {
    const unsafeSecretIssue = validation.issues.find((i) => i.code === "secret-input-unsafe-sink");
    if (unsafeSecretIssue) {
      throw new FlowCompileError("secret-input-unsafe-sink", unsafeSecretIssue.message, {
        issues: validation.issues,
      });
    }
    const stabilityError = validation.stability?.diagnostics.filter((d) => d.severity === "error");
    if (
      options.strictStability === true &&
      stabilityError !== undefined &&
      stabilityError.length > 0 &&
      validation.issues.every(
        (i) => i.code === "low-stability-locator" || i.code === "stability-overstated",
      )
    ) {
      throw new FlowCompileError(
        "strict-stability-refused",
        `strict stability refused flow "${doc.name}": ${stabilityError.map((d) => d.message).join("; ")}`,
        { issues: validation.issues, diagnostics: stabilityError },
      );
    }
    throw new FlowCompileError(
      "invalid-flow",
      `flow validation failed: ${validation.issues.map((i) => `${i.path}: ${i.message}`).join("; ")}`,
      {
        issues: validation.issues,
        ...(validation.stability !== undefined
          ? { diagnostics: validation.stability.diagnostics }
          : {}),
      },
    );
  }

  const flow = validation.flow;
  checkRawIdentifiers(flow);
  const staleness = assessFlowStaleness(flow.recordedAgainst, {
    ...(options.now !== undefined ? { now: options.now } : {}),
    ...(options.maxAgeDays !== undefined ? { maxAgeDays: options.maxAgeDays } : {}),
  });
  const warnings = collectCompilerWarnings(flow, validation.stability, staleness);
  const derivedCapabilities = deriveFlowCapabilities(flow);
  return { flow, stability: validation.stability, staleness, warnings, derivedCapabilities };
}

function checkRawIdentifiers(doc: FlowDocument | NormalizedFlowDocument): void {
  const checkMap = (section: string, record: Record<string, unknown> | undefined): void => {
    if (record === undefined) return;
    for (const key of Object.keys(record)) {
      if (isUnsafeIdentifier(key)) {
        throw new FlowCompileError(
          "unsafe-identifier",
          `forbidden identifier "${key}" in ${section} section`,
        );
      }
    }
  };
  checkMap("inputs", doc.inputs);
  checkMap("outputs", doc.outputs);
  checkMap("locators", doc.locators);
}

function collectCompilerWarnings(
  flow: NormalizedFlowDocument,
  stability: LocatorContractReport,
  staleness: FlowStalenessAssessment,
): string[] {
  const warnings: string[] = [];
  if (staleness.warning !== undefined) warnings.push(staleness.warning);
  for (const diag of stability.diagnostics) {
    warnings.push(`[${diag.code}] ${diag.message}`);
  }
  for (const loc of Object.values(flow.locators)) {
    if (loc.stability === "medium") {
      warnings.push(
        `[medium-stability-locator] locator "${loc.name}" has medium snapshot stability ` +
          `(durability=${loc.durability}, onMiss=${loc.onMiss})`,
      );
    }
  }
  if (flow.steps.some((s) => "read" in s && s.read === "eval_js")) {
    warnings.push(
      '[eval-capability] flow contains eval_js step(s); requires the off-by-default "eval" capability',
    );
  }
  if (Object.values(flow.inputs).some((spec) => spec.type === "secret")) {
    warnings.push(
      '[secrets-capability] flow declares type "secret" input(s); requires the off-by-default ' +
        '"secrets" capability and pre-registered register_secret({ name, value }) aliases',
    );
  }
  const stepById = new Map(flow.steps.map((s) => [s.id, s]));
  for (const [outName, spec] of Object.entries(flow.outputs)) {
    const dot = spec.from.indexOf(".");
    if (dot <= 0) continue;
    const step = stepById.get(spec.from.slice(dot + 1));
    if (step === undefined || ("action" in step && step.action === "assert")) continue;
    if (resolveStepFailurePolicy(step).mode === "continue") {
      warnings.push(
        `[continue-output-step] step "${step.id}" uses onError="continue" and feeds output ` +
          `"${outName}"; if it fails, output binding will fail closed with missing-step-result`,
      );
    }
  }
  return warnings;
}
