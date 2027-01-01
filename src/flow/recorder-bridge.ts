// Bridge from RFC 0006 Prerequisite 1 (`Recorder` trace in `src/page/recording.ts`)
// to Prerequisite 2 (`src/flow/schema.ts` typed flow document + stability contract).
//
// Converts a recorded `RecordedStep[]` trace into a validated `NormalizedFlowDocument`
// whose locators carry explicit snapshot-time stability, `durability: "snapshot-only"`,
// and the contract's default miss policy.

import { draftSkipReason, locatorNames, type RecordedStep } from "../page/recording.js";
import { invariant } from "../util/invariant.js";
import { DENIED_IDENTIFIERS } from "./compile-primitives.js";
import {
  validateFlow,
  type FlowActionType,
  type FlowDocument,
  type FlowInputSpec,
  type FlowStep,
  type NormalizedFlowDocument,
} from "./schema.js";
import { fitsSelectValue } from "./interpolation.js";
import { formatIsoDate } from "./staleness.js";
import type {
  FlowLocatorInput,
  LocatorContractOptions,
  LocatorContractReport,
} from "./stability.js";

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

  const names = locatorNames(steps, normalizeLocatorIdentifier);
  for (const step of steps) {
    const skipped = draftSkipReason(step);
    if (skipped !== null) {
      ctx.warnings.push(`skipped ${step.id}: ${skipped}`);
      continue;
    }
    let target: string | undefined;
    const locName = names.get(step);
    if (locName !== undefined && step.selectorHint !== undefined) {
      if (!Object.prototype.hasOwnProperty.call(locators, locName)) {
        locators[locName] = {
          selector: step.selectorHint,
          ...(step.stability !== undefined ? { stability: step.stability } : {}),
          durability: "snapshot-only",
        };
      }
      target = `$${locName}`;
    }

    flowSteps.push(convertStep(step, target, ctx));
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

function convertStep(step: RecordedStep, target: string | undefined, ctx: HoistContext): FlowStep {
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

  // `draftSkipReason` has already dropped what a flow cannot hold.
  const action = step.action.type as FlowActionType;
  const list = step.action.values;
  const values =
    list !== undefined && !fitsSelectValue(list)
      ? list.map((v, i) => hoistLiteralIfTemplate(v, step.id, `values[${i}]`, ctx))
      : undefined;
  const rawValue = values === undefined ? (step.action.url ?? step.action.value) : undefined;
  const value =
    rawValue !== undefined ? hoistLiteralIfTemplate(rawValue, step.id, "value", ctx) : undefined;
  return {
    id: step.id,
    action,
    ...(target !== undefined ? { target } : {}),
    ...(value !== undefined ? { value } : {}),
    ...(values !== undefined ? { values } : {}),
    ...(step.action.exact === false ? { exact: false } : {}),
    ...(annotation !== undefined ? { annotation } : {}),
  };
}

function normalizeLocatorIdentifier(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_]/g, "_");
  const candidate = /^[A-Za-z_]/.test(cleaned) ? cleaned : `loc_${cleaned}`;
  return DENIED_IDENTIFIERS.has(candidate) ? `loc_${candidate}` : candidate;
}
