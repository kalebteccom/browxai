// Public types and structured error classes for the RFC 0006 direct flow
// execution engine (`src/flow/runner.ts`). Kept separate so each module stays
// well below the 450-line cap with one reason to change.

import type { Capability } from "../util/capabilities.js";
import type { FlowFailureMode } from "./failure-policy.js";
import type { FlowInputScalar, InputResolutionError } from "./interpolation.js";
import type { FlowOutputSpec, FlowValidationIssue } from "./schema.js";
import type { FlowStalenessAssessment } from "./staleness.js";
import type {
  LocatorContractSummary,
  LocatorDiagnostic,
  NormalizedFlowLocator,
} from "./stability.js";

export type FlowRunErrorCode =
  | "invalid-flow"
  | "secret-input-unsafe-sink"
  | "capability-refused"
  | "policy-refused"
  | "strict-stability-refused"
  | "unsafe-identifier"
  | "input-resolution-failed"
  | "aborted"
  | "assertion-failed"
  | "locator-refused"
  | "output-type-mismatch"
  | "missing-step-result"
  | "step-execution-failed";

export interface FlowRunErrorDetails {
  readonly stepId?: string;
  readonly attempts?: number;
  readonly issues?: readonly FlowValidationIssue[];
  readonly diagnostics?: readonly LocatorDiagnostic[];
  readonly inputErrors?: readonly InputResolutionError[];
  readonly missingCapabilities?: readonly Capability[];
  readonly cause?: unknown;
}

export class FlowRunError extends Error {
  readonly code: FlowRunErrorCode;
  readonly stepId?: string;
  readonly attempts?: number;
  readonly issues: readonly FlowValidationIssue[];
  readonly diagnostics: readonly LocatorDiagnostic[];
  readonly inputErrors: readonly InputResolutionError[];
  readonly missingCapabilities: readonly Capability[];

  constructor(code: FlowRunErrorCode, message: string, details: FlowRunErrorDetails = {}) {
    super(message, details.cause !== undefined ? { cause: details.cause } : undefined);
    this.name = "FlowRunError";
    this.code = code;
    if (details.stepId !== undefined) this.stepId = details.stepId;
    if (details.attempts !== undefined) this.attempts = details.attempts;
    this.issues = details.issues ?? [];
    this.diagnostics = details.diagnostics ?? [];
    this.inputErrors = details.inputErrors ?? [];
    this.missingCapabilities = details.missingCapabilities ?? [];
  }
}

export class FlowAssertionError extends FlowRunError {
  override readonly stepId: string;
  readonly reason: string;
  readonly onFail: FlowFailureMode;
  override readonly attempts: number;

  constructor(stepId: string, reason: string, onFail: FlowFailureMode = "abort", attempts = 1) {
    const attemptSuffix = attempts > 1 ? ` after ${attempts} attempts` : "";
    super(
      "assertion-failed",
      `assert step "${stepId}" failed (${onFail}${attemptSuffix}): ${reason}`,
      { stepId, attempts },
    );
    this.name = "FlowAssertionError";
    this.stepId = stepId;
    this.reason = reason;
    this.onFail = onFail;
    this.attempts = attempts;
  }
}

export interface FlowStepErrorRecord {
  readonly stepId: string;
  readonly mode: "continue" | "retry";
  readonly code: FlowRunErrorCode;
  readonly message: string;
  readonly attempts: number;
  readonly recovered: boolean;
}

export interface FlowLocatorTarget {
  readonly name: string;
  readonly selector: string;
  readonly locator: NormalizedFlowLocator;
}

export interface FlowElementBag {
  readonly element?: {
    readonly displayText?: string;
    readonly value?: string | null;
    readonly ownerControl?: {
      readonly displayTextAfter?: string;
      readonly changed?: boolean;
    };
    readonly container?: {
      readonly rowText?: string;
    };
  };
  readonly actionResult?: unknown;
  readonly snapshot?: unknown;
  readonly value?: unknown;
  readonly expect?: unknown;
  readonly [key: string]: unknown;
}

export interface FlowStepExecutor {
  navigate(args: { readonly url: string }): Promise<unknown>;
  click(args: { readonly target: FlowLocatorTarget }): Promise<unknown>;
  fill(args: { readonly target: FlowLocatorTarget; readonly value: string }): Promise<unknown>;
  press(args: { readonly key: string; readonly target?: FlowLocatorTarget }): Promise<unknown>;
  hover(args: { readonly target: FlowLocatorTarget }): Promise<unknown>;
  select(args: {
    readonly target: FlowLocatorTarget;
    readonly values: readonly string[];
  }): Promise<unknown>;
  waitFor(args: { readonly target?: FlowLocatorTarget; readonly text?: string }): Promise<unknown>;
  chooseOption(args: {
    readonly target: FlowLocatorTarget;
    readonly option: string;
    readonly exact?: boolean;
  }): Promise<unknown>;
  goBack(): Promise<unknown>;
  goForward(): Promise<unknown>;
  extract(args: {
    readonly schema: Record<string, unknown>;
    readonly target?: FlowLocatorTarget;
    readonly scope?: string;
  }): Promise<unknown>;
  find(args: { readonly query: string; readonly target?: FlowLocatorTarget }): Promise<unknown>;
  snapshot(args: { readonly scope?: string }): Promise<unknown>;
  evalJs(args: { readonly expr: string }): Promise<unknown>;
  readElementBag(args: { readonly target?: FlowLocatorTarget }): Promise<FlowElementBag>;
  /** Optional match counter for runtime locator miss/ambiguity checks. */
  countLocator?(args: { readonly target: FlowLocatorTarget }): Promise<number>;
}

export interface FlowPlanOptions {
  readonly params?: Readonly<Record<string, unknown>>;
  readonly strictStability?: boolean;
  readonly allowLowStability?: boolean;
  readonly now?: Date;
  readonly maxAgeDays?: number;
}

export interface FlowRunOptions extends FlowPlanOptions {
  readonly executor: FlowStepExecutor;
  readonly signal?: AbortSignal;
  readonly onWarning?: (warning: string) => void;
  /** Explicitly granted browxai capabilities. Flows declaring `type: "secret"`
   *  inputs fail closed unless `"secrets"` is granted. */
  readonly grantedCapabilities?: ReadonlySet<Capability> | readonly Capability[];
  /** Optional delay implementation override for step retries (useful in tests). */
  readonly sleep?: (delayMs: number, signal?: AbortSignal) => Promise<void>;
}

export interface FlowDryRunStep {
  readonly id: string;
  readonly kind: "action" | "read" | "assert";
  readonly op: string;
  readonly target?: string;
  readonly selector?: string;
  readonly onError: FlowFailureMode;
  readonly retries?: number;
  readonly retryDelayMs?: number;
}

export interface FlowDryRunPlan {
  readonly ok: true;
  readonly dryRun: true;
  readonly flow: string;
  readonly description?: string;
  readonly recordedAgainst?: string;
  readonly staleness: FlowStalenessAssessment;
  readonly resolvedInputs: Record<string, FlowInputScalar>;
  readonly steps: FlowDryRunStep[];
  readonly outputs: Record<string, FlowOutputSpec>;
  readonly warnings: string[];
  readonly derivedCapabilities: Capability[];
  readonly stability: LocatorContractSummary;
}

export interface FlowRunResult {
  readonly ok: true;
  readonly flow: string;
  readonly recordedAgainst?: string;
  readonly staleness: FlowStalenessAssessment;
  readonly outputs: Record<string, unknown>;
  readonly stepsExecuted: number;
  readonly stepErrors: FlowStepErrorRecord[];
  readonly warnings: string[];
  readonly derivedCapabilities: Capability[];
}
