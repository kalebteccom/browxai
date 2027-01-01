// RFC 0006 typed flow file data shapes and structural Zod schemas.
//
// Kept separate from `schema.ts` (semantic cross-reference validation) so each
// module stays well below the repository's 450-line cap with one reason to
// change.

import { z } from "zod";
import type { Predicate } from "../util/predicates.js";
import type { FlowAssertExpect } from "./assert.js";
import {
  FLOW_FAILURE_MODES,
  MAX_RETRY_DELAY_MS,
  MAX_STEP_RETRIES,
  type FlowFailureMode,
  type FlowStepFailurePolicyFields,
} from "./failure-policy.js";
import type { FlowInputScalar, FlowInputSpec, FlowInputType } from "./interpolation.js";
import type {
  FlowLocatorInput,
  LocatorContractReport,
  NormalizedFlowLocator,
} from "./stability.js";

export const MAX_FLOW_STEPS = 500;
export const MAX_FLOW_LOCATORS = 200;
export const MAX_FLOW_INPUTS = 100;
export const MAX_FLOW_OUTPUTS = 100;

export const FLOW_ACTION_TYPES = [
  "navigate",
  "click",
  "fill",
  "press",
  "hover",
  "select",
  "waitFor",
  "chooseOption",
  "goBack",
  "goForward",
] as const;
export type FlowActionType = (typeof FLOW_ACTION_TYPES)[number];

export const FLOW_READ_TYPES = ["extract", "find", "snapshot", "eval_js"] as const;
export type FlowReadType = (typeof FLOW_READ_TYPES)[number];

export const FLOW_OUTPUT_TYPES = ["string", "number", "boolean", "array", "object"] as const;
export type FlowOutputType = (typeof FLOW_OUTPUT_TYPES)[number];

export const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const STEP_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export interface FlowAnnotation {
  copy: string;
  arrow?: string;
  target?: string;
}

export interface FlowActionStep extends FlowStepFailurePolicyFields {
  id: string;
  action: FlowActionType;
  target?: string;
  value?: string;
  /** `select` only, instead of `value`: taken as written, never split. */
  values?: string[];
  /** `chooseOption` only. Option text matches exactly unless this is `false`. */
  exact?: boolean;
  annotation?: FlowAnnotation;
}

export interface FlowReadStep extends FlowStepFailurePolicyFields {
  id: string;
  read: FlowReadType;
  target?: string;
  schema?: Record<string, unknown>;
  query?: string;
  scope?: string;
  expr?: string;
  annotation?: FlowAnnotation;
}

export interface FlowAssertStep extends FlowStepFailurePolicyFields {
  id: string;
  action: "assert";
  target?: string;
  expect: FlowAssertExpect;
  /** Assert failure policy shorthand; mutually exclusive with `onError`. Defaults to `"abort"`. */
  onFail?: FlowFailureMode;
  annotation?: FlowAnnotation;
}

export type FlowStep = FlowActionStep | FlowReadStep | FlowAssertStep;

export interface FlowOutputSpec {
  type: FlowOutputType;
  /** Reference of the form `<source>.<stepId>` (e.g. `assert.send_confirmed`,
   *  `extract.recipient_list`, `eval_js.eval_1`, `find.reply_btn`, `read.step1`). */
  from: string;
  description?: string;
}

export interface FlowDocument {
  name: string;
  description?: string;
  recordedAgainst?: string;
  locators?: Record<string, FlowLocatorInput>;
  inputs?: Record<string, FlowInputSpec>;
  outputs?: Record<string, FlowOutputSpec>;
  steps: FlowStep[];
}

export interface NormalizedFlowDocument {
  name: string;
  description?: string;
  recordedAgainst?: string;
  locators: Record<string, NormalizedFlowLocator>;
  inputs: Record<string, FlowInputSpec>;
  outputs: Record<string, FlowOutputSpec>;
  steps: FlowStep[];
}

export interface FlowValidationIssue {
  code: string;
  path: string;
  message: string;
}

export type FlowValidationResult =
  | { ok: true; flow: NormalizedFlowDocument; stability: LocatorContractReport }
  | { ok: false; issues: FlowValidationIssue[]; stability?: LocatorContractReport };

const annotationSchema = z
  .object({
    copy: z.string().min(1),
    arrow: z.string().min(1).optional(),
    target: z.string().min(1).optional(),
  })
  .strict();

const locatorObjectSchema = z
  .object({
    selector: z.string().min(1),
    stability: z.enum(["high", "medium", "low"]).optional(),
    durability: z.enum(["snapshot-only", "verified-durable"]).optional(),
    onMiss: z.enum(["refuse", "warn"]).optional(),
    fallback: z.string().min(1).optional(),
  })
  .strict();

const locatorInputSchema = z.union([z.string().min(1), locatorObjectSchema]);

const inputSpecSchema = z
  .object({
    type: z.enum(["string", "number", "boolean", "secret"]),
    required: z.boolean().optional(),
    default: z.union([z.string(), z.number().finite(), z.boolean()]).optional(),
    description: z.string().optional(),
  })
  .strict();

const outputSpecSchema = z
  .object({
    type: z.enum(FLOW_OUTPUT_TYPES),
    from: z.string().min(1),
    description: z.string().optional(),
  })
  .strict();

const predicateLeafSchema = z
  .object({
    kind: z.enum([
      "equals",
      "notEquals",
      "contains",
      "notContains",
      "gt",
      "lt",
      "gte",
      "lte",
      "between",
      "matches",
      "exists",
    ]),
    key: z.string().min(1),
    value: z.union([z.string(), z.number().finite(), z.boolean(), z.null()]).optional(),
    lo: z.number().finite().optional(),
    hi: z.number().finite().optional(),
  })
  .strict();

const predicateSchema: z.ZodType<Predicate> = z.lazy(() =>
  z.union([
    predicateLeafSchema,
    z
      .object({
        kind: z.enum(["and", "or", "not"]),
        predicates: z.array(predicateSchema),
      })
      .strict(),
  ]),
);

const assertExpectSchema = z
  .object({
    textIncludes: z.string().optional(),
    valueEquals: z.string().optional(),
    displayTextIncludes: z.string().optional(),
    controlDisplayTextIncludes: z.string().optional(),
    containerTextIncludes: z.string().optional(),
    controlChanged: z.boolean().optional(),
    predicate: predicateSchema.optional(),
  })
  .strict();

const failurePolicySchemaFields = {
  onError: z.enum(FLOW_FAILURE_MODES).optional(),
  retries: z.number().int().min(1).max(MAX_STEP_RETRIES).optional(),
  retryDelayMs: z.number().int().min(0).max(MAX_RETRY_DELAY_MS).optional(),
};

const actionStepSchema = z
  .object({
    id: z.string().regex(STEP_ID_RE),
    action: z.enum(FLOW_ACTION_TYPES),
    target: z.string().min(1).optional(),
    value: z.string().optional(),
    values: z.array(z.string()).optional(),
    exact: z.boolean().optional(),
    annotation: annotationSchema.optional(),
    ...failurePolicySchemaFields,
  })
  .strict();

const assertStepSchema = z
  .object({
    id: z.string().regex(STEP_ID_RE),
    action: z.literal("assert"),
    target: z.string().min(1).optional(),
    expect: assertExpectSchema,
    onFail: z.enum(FLOW_FAILURE_MODES).optional(),
    annotation: annotationSchema.optional(),
    ...failurePolicySchemaFields,
  })
  .strict();

const readStepSchema = z
  .object({
    id: z.string().regex(STEP_ID_RE),
    read: z.enum(FLOW_READ_TYPES),
    target: z.string().min(1).optional(),
    schema: z.record(z.string(), z.unknown()).optional(),
    query: z.string().optional(),
    scope: z.string().optional(),
    expr: z.string().optional(),
    annotation: annotationSchema.optional(),
    ...failurePolicySchemaFields,
  })
  .strict();

const flowStepSchema = z.union([assertStepSchema, actionStepSchema, readStepSchema]);

export const flowDocumentSchema = z
  .object({
    name: z.string().min(1),
    description: z.string().optional(),
    recordedAgainst: z.string().optional(),
    locators: z.record(z.string(), locatorInputSchema).optional(),
    inputs: z.record(z.string(), inputSpecSchema).optional(),
    outputs: z.record(z.string(), outputSpecSchema).optional(),
    steps: z.array(flowStepSchema).max(MAX_FLOW_STEPS),
  })
  .strict();

export type { FlowFailureMode, FlowInputScalar, FlowInputSpec, FlowInputType };
