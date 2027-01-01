// Bridge from RFC 0006 Prerequisite 1 (`Recorder` trace in `src/page/recording.ts`)
// to Prerequisite 2 (`src/flow/schema.ts` typed flow document + stability contract).
//
// Converts a recorded `RecordedStep[]` trace into a validated `NormalizedFlowDocument`
// whose locators carry explicit snapshot-time stability, `durability: "snapshot-only"`,
// and the contract's default miss policy.

import { locatorNameFor, type RecordedStep } from "../page/recording.js";
import { invariant } from "../util/invariant.js";
import { DENIED_IDENTIFIERS } from "./compile-primitives.js";
import {
  FLOW_ACTION_TYPES,
  validateFlow,
  type FlowActionType,
  type FlowDocument,
  type FlowInputSpec,
  type FlowStep,
  type NormalizedFlowDocument,
} from "./schema.js";
import { formatIsoDate } from "./staleness.js";
import type {
  FlowLocatorInput,
  LocatorContractOptions,
  LocatorContractReport,
} from "./stability.js";

const VALID_ACTIONS: ReadonlySet<string> = new Set(FLOW_ACTION_TYPES);

export interface RecordedTraceBridgeOptions extends LocatorContractOptions {
  /** Explicit ISO-8601 date (`YYYY-MM-DD`) or UTC timestamp for `recordedAgainst`. */
  recordedAgainst?: string;
  /** Optional clock; sets `recordedAgainst` to its UTC date (`YYYY-MM-DD`) when
   *  `recordedAgainst` is not explicitly provided. */
  now?: Date;
}

export interface RecordedTraceBridgeResult {
  flow: NormalizedFlowDocument;
  stability: LocatorContractReport;
  warnings: string[];
}

interface HoistContext {
  inputs: Record<string, FlowInputSpec>;
  warnings: string[];
  literalCounter: number;
}

/** Convert a recorded trace into a typed, contract-validated flow document.
 *  Steps with unsupported action types or targeted actions missing a recorded
 *  selectorHint are skipped with explicit warnings rather than producing an
 *  invalid flow. Recorded string literals containing `{{` or `}}` are hoisted
 *  into string inputs with default values so single-pass interpolation
 *  preserves them verbatim. */
export function flowFromRecordedTrace(
  flowName: string,
  steps: ReadonlyArray<RecordedStep>,
  opts: RecordedTraceBridgeOptions = {},
): RecordedTraceBridgeResult {
  const locators: Record<string, FlowLocatorInput> = {};
  const flowSteps: FlowStep[] = [];
  const ctx: HoistContext = { inputs: {}, warnings: [], literalCounter: 0 };

  for (const step of steps) {
    const hasNamedTarget =
      step.selectorHint !== undefined &&
      step.selectorHint.trim().length > 0 &&
      (step.kind === "read" || step.action.type !== "navigate");

    let target: string | undefined;
    if (hasNamedTarget && step.selectorHint !== undefined) {
      const selector = step.selectorHint.trim();
      const baseName = normalizeLocatorIdentifier(locatorNameFor(step));
      const locName = assignLocatorName(locators, baseName, selector);
      if (!Object.prototype.hasOwnProperty.call(locators, locName)) {
        locators[locName] = {
          selector: step.selectorHint,
          ...(step.stability !== undefined ? { stability: step.stability } : {}),
          durability: "snapshot-only",
        };
      }
      target = `$${locName}`;
    }

    const converted = convertStep(step, target, ctx);
    if (converted) flowSteps.push(converted);
  }

  const recordedAgainst =
    opts.recordedAgainst ?? (opts.now !== undefined ? formatIsoDate(opts.now) : undefined);

  const doc: FlowDocument = {
    name: flowName.trim() || "recorded-flow",
    ...(recordedAgainst !== undefined ? { recordedAgainst } : {}),
    locators,
    ...(Object.keys(ctx.inputs).length > 0 ? { inputs: ctx.inputs } : {}),
    steps: flowSteps,
  };
  const result = validateFlow(doc, { ...opts, strict: false });
  invariant(
    result.ok,
    `flowFromRecordedTrace produced invalid flow: ${
      result.ok ? "" : result.issues.map((i) => `${i.path}: ${i.message}`).join("; ")
    }`,
  );
  const report = opts.strict ? validateFlow(doc, opts) : result;
  return {
    flow: result.flow,
    stability: report.stability ?? result.stability,
    warnings: ctx.warnings,
  };
}

function hoistLiteralIfTemplate(
  raw: string,
  stepId: string,
  field: string,
  ctx: HoistContext,
): string {
  if (!raw.includes("{{") && !raw.includes("}}")) return raw;
  ctx.literalCounter += 1;
  const inputName = `literal_${ctx.literalCounter}`;
  ctx.inputs[inputName] = {
    type: "string",
    default: raw,
    description: `Recorded literal from ${stepId}.${field}`,
  };
  ctx.warnings.push(
    `hoisted literal containing template braces from ${stepId}.${field} to input "${inputName}"`,
  );
  return `{{ ${inputName} }}`;
}

function convertStep(
  step: RecordedStep,
  target: string | undefined,
  ctx: HoistContext,
): FlowStep | null {
  const annotation = step.annotation
    ? {
        copy: step.annotation.copy,
        ...(step.annotation.arrow ? { arrow: step.annotation.arrow } : {}),
        ...(step.annotation.target ? { target: step.annotation.target } : {}),
      }
    : undefined;

  if (step.kind === "read") {
    const read = step.read;
    const scope =
      (read.type === "extract" || read.type === "snapshot") && read.scope !== undefined
        ? hoistLiteralIfTemplate(read.scope, step.id, "scope", ctx)
        : undefined;
    return {
      id: step.id,
      read: read.type,
      // A `find` step takes no target. Its locator still joins the block.
      ...(target !== undefined && read.type !== "find" ? { target } : {}),
      ...(read.type === "extract" ? { schema: read.schema } : {}),
      ...(read.type === "find"
        ? { query: hoistLiteralIfTemplate(read.query, step.id, "query", ctx) }
        : {}),
      ...(scope !== undefined ? { scope } : {}),
      ...(read.type === "eval_js" ? { expr: read.expr } : {}),
      ...(annotation !== undefined ? { annotation } : {}),
    };
  }

  if (!VALID_ACTIONS.has(step.action.type)) {
    ctx.warnings.push(`skipped unsupported recorded action "${step.action.type}" (${step.id})`);
    return null;
  }
  const action = step.action.type as FlowActionType;
  if (
    target === undefined &&
    (action === "click" ||
      action === "fill" ||
      action === "hover" ||
      action === "select" ||
      action === "chooseOption")
  ) {
    ctx.warnings.push(`skipped targeted action "${action}" without selectorHint (${step.id})`);
    return null;
  }
  const rawValue = step.action.url ?? step.action.value;
  const value =
    rawValue !== undefined ? hoistLiteralIfTemplate(rawValue, step.id, "value", ctx) : undefined;
  return {
    id: step.id,
    action,
    ...(target !== undefined ? { target } : {}),
    ...(value !== undefined ? { value } : {}),
    ...(annotation !== undefined ? { annotation } : {}),
  };
}

function assignLocatorName(
  locators: Readonly<Record<string, FlowLocatorInput>>,
  baseName: string,
  selector: string,
): string {
  const selectorOf = (entry: FlowLocatorInput | undefined): string | undefined =>
    entry === undefined
      ? undefined
      : typeof entry === "string"
        ? entry.trim()
        : entry.selector.trim();
  let candidate = baseName;
  // cap: bounded by existing locator count plus 1.
  for (let n = 2; Object.prototype.hasOwnProperty.call(locators, candidate); n += 1) {
    if (selectorOf(locators[candidate]) === selector) return candidate;
    candidate = `${baseName}_${n}`;
  }
  return candidate;
}

function normalizeLocatorIdentifier(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_]/g, "_");
  const candidate = /^[A-Za-z_]/.test(cleaned) ? cleaned : `loc_${cleaned}`;
  return DENIED_IDENTIFIERS.has(candidate) ? `loc_${candidate}` : candidate;
}
