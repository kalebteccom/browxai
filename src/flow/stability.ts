// RFC 0006 Prerequisite 2: locator stability contract for flow files.
//
// `SelectorStability` ("high" | "medium" | "low") records how uniquely a
// locator identified an element in a single snapshot at record time. It does
// NOT mean the locator survives a deploy. A flow file separates those two
// properties explicitly (`stability` vs `durability`) and enforces a miss /
// ambiguity policy so a compiled flow refuses or warns loudly instead of
// silently matching a different element.

import type { SelectorStability } from "../util/action-descriptor.js";

/** Whether a locator has only been observed in a single recorded snapshot or
 *  was explicitly verified by the flow author to survive deploys. */
export type LocatorDurability = "snapshot-only" | "verified-durable";

/** Policy applied when a locator matches zero elements at flow run time. */
export type LocatorMissPolicy = "refuse" | "warn";

/** Structured locator entry in a flow file's `locators:` block. */
export interface FlowLocatorSpec {
  selector: string;
  /** Snapshot-time uniqueness tier. Inferred from `selector` when omitted. */
  stability?: SelectorStability;
  /** Cross-deploy durability claim. Defaults to `"snapshot-only"` so a
   *  recorded `stability: "high"` never silently implies deploy survival. */
  durability?: LocatorDurability;
  /** Miss handling override. Low-stability locators default to `"refuse"`. */
  onMiss?: LocatorMissPolicy;
  /** Optional secondary selector hint for human review or recovery notes. */
  fallback?: string;
}

/** A locator entry may be a bare selector string (matching `end_recording`
 *  YAML drafts) or a structured `FlowLocatorSpec`. */
export type FlowLocatorInput = string | FlowLocatorSpec;

/** Canonicalized locator entry carrying both declared and inferred stability
 *  plus the resolved miss policy. */
export interface NormalizedFlowLocator {
  name: string;
  selector: string;
  stability: SelectorStability;
  inferredStability: SelectorStability;
  durability: LocatorDurability;
  onMiss: LocatorMissPolicy;
  explicitOnMiss: boolean;
  fallback?: string;
}

export type LocatorDiagnosticCode =
  "low-stability-locator" | "unverified-durability" | "stability-overstated";

export interface LocatorDiagnostic {
  code: LocatorDiagnosticCode;
  severity: "error" | "warning";
  locator: string;
  message: string;
}

export interface LocatorContractOptions {
  /** When true (compile-time check), low-stability locators and overstated
   *  stability declarations fail validation unless explicitly allowed. */
  strict?: boolean;
  /** Permits `stability: "low"` locators under `strict: true` while still
   *  emitting a warning diagnostic. Overstated stability stays an error. */
  allowLowStability?: boolean;
}

export interface LocatorContractSummary {
  total: number;
  high: number;
  medium: number;
  low: number;
  unverifiedDurability: number;
}

export interface LocatorContractReport {
  ok: boolean;
  diagnostics: LocatorDiagnostic[];
  summary: LocatorContractSummary;
}

export type LocatorMatchOutcome =
  | { ok: true; matched: 1 }
  | {
      ok: false;
      action: LocatorMissPolicy;
      code: "locator-miss" | "locator-ambiguous";
      locator: string;
      matchCount: number;
      stability: SelectorStability;
      durability: LocatorDurability;
      message: string;
    };

const STABILITY_RANK: Readonly<Record<SelectorStability, number>> = {
  low: 1,
  medium: 2,
  high: 3,
};

const TIER1_ATTR_RE = /^\[(data-[a-zA-Z0-9-]+)=("([^"]+)"|'([^']+)')\]$/;
const ROLE_NAME_RE =
  /^role=([a-zA-Z][a-zA-Z0-9-]*)\[name=("((?:\\.|[^"\\])+)"|'((?:\\.|[^'\\])+)')\]$/;
const POSITIONAL_RE = /(:nth-child\(|:nth-of-type\(|:nth-match\(|>>\s*nth=)/i;

/** Infer snapshot-time stability tier from a selector string, mirroring the
 *  preference order in `find()` and `export-playwright-script.ts`:
 *  tier-1 `data-*` attribute -> "high", role+name -> "medium", role-only /
 *  positional / raw CSS fallback -> "low". */
export function classifySelectorStability(selector: string): SelectorStability {
  const s = selector.trim();
  if (s.length === 0 || POSITIONAL_RE.test(s)) return "low";
  if (TIER1_ATTR_RE.test(s)) return "high";
  if (ROLE_NAME_RE.test(s)) return "medium";
  return "low";
}

/** Default miss policy under the locator stability contract: low-stability and
 *  verified-durable locators refuse on miss; snapshot-only medium/high locators
 *  warn loudly unless the author overrides `onMiss`. */
export function defaultMissPolicy(
  stability: SelectorStability,
  durability: LocatorDurability,
): LocatorMissPolicy {
  if (stability === "low" || durability === "verified-durable") return "refuse";
  return "warn";
}

/** Normalize a bare string or structured locator spec into its contract form. */
export function normalizeFlowLocator(name: string, input: FlowLocatorInput): NormalizedFlowLocator {
  const spec: FlowLocatorSpec = typeof input === "string" ? { selector: input } : input;
  const selector = spec.selector.trim();
  const inferredStability = classifySelectorStability(selector);
  const stability = spec.stability ?? inferredStability;
  const durability: LocatorDurability = spec.durability ?? "snapshot-only";
  const explicitOnMiss = spec.onMiss !== undefined;
  const onMiss = spec.onMiss ?? defaultMissPolicy(stability, durability);
  return {
    name,
    selector,
    stability,
    inferredStability,
    durability,
    onMiss,
    explicitOnMiss,
    ...(spec.fallback !== undefined ? { fallback: spec.fallback.trim() } : {}),
  };
}

/** Evaluate every locator in a flow against the stability contract. */
export function evaluateLocatorContract(
  locators: Readonly<Record<string, NormalizedFlowLocator>>,
  opts: LocatorContractOptions = {},
): LocatorContractReport {
  const strict = opts.strict === true;
  const allowLow = opts.allowLowStability === true;
  const diagnostics: LocatorDiagnostic[] = [];
  const summary: LocatorContractSummary = {
    total: 0,
    high: 0,
    medium: 0,
    low: 0,
    unverifiedDurability: 0,
  };

  for (const loc of Object.values(locators)) {
    summary.total += 1;
    summary[loc.stability] += 1;
    if (loc.durability === "snapshot-only") summary.unverifiedDurability += 1;
    collectLocatorDiagnostics(loc, strict, allowLow, diagnostics);
  }

  return {
    ok: diagnostics.every((d) => d.severity !== "error"),
    diagnostics,
    summary,
  };
}

function collectLocatorDiagnostics(
  loc: NormalizedFlowLocator,
  strict: boolean,
  allowLow: boolean,
  out: LocatorDiagnostic[],
): void {
  if (STABILITY_RANK[loc.stability] > STABILITY_RANK[loc.inferredStability]) {
    out.push({
      code: "stability-overstated",
      severity: strict ? "error" : "warning",
      locator: loc.name,
      message:
        `locator "${loc.name}" declares stability "${loc.stability}" but selector ` +
        `classifies as "${loc.inferredStability}"`,
    });
  }
  if (loc.stability === "low") {
    out.push({
      code: "low-stability-locator",
      severity: strict && !allowLow ? "error" : "warning",
      locator: loc.name,
      message:
        `locator "${loc.name}" has low snapshot stability (onMiss=${loc.onMiss}); ` +
        `replace with a test attribute or role+name locator before compiling`,
    });
  }
  if (loc.durability === "snapshot-only") {
    out.push({
      code: "unverified-durability",
      severity: "warning",
      locator: loc.name,
      message:
        `locator "${loc.name}" has durability "snapshot-only": snapshot stability ` +
        `"${loc.stability}" means unique in one snapshot, not proven to survive deploys`,
    });
  }
}

/** Evaluate a runtime match count for a locator under the stability contract.
 *  Zero matches follow `locator.onMiss` ("refuse" for low-stability locators).
 *  Multiple matches ALWAYS refuse so a compiled flow never silently acts on an
 *  arbitrary `.first()` element. */
export function evaluateLocatorMatch(
  locator: NormalizedFlowLocator,
  matchCount: number,
): LocatorMatchOutcome {
  if (Number.isInteger(matchCount) && matchCount === 1) {
    return { ok: true, matched: 1 };
  }
  if (Number.isInteger(matchCount) && matchCount > 1) {
    return {
      ok: false,
      action: "refuse",
      code: "locator-ambiguous",
      locator: locator.name,
      matchCount,
      stability: locator.stability,
      durability: locator.durability,
      message:
        `locator "$${locator.name}" matched ${matchCount} elements (expected exactly 1); ` +
        `refusing to guess`,
    };
  }
  const normalizedCount = Number.isInteger(matchCount) && matchCount >= 0 ? matchCount : 0;
  return {
    ok: false,
    action: locator.onMiss,
    code: "locator-miss",
    locator: locator.name,
    matchCount: normalizedCount,
    stability: locator.stability,
    durability: locator.durability,
    message:
      `locator "$${locator.name}" matched 0 elements (` +
      `stability=${locator.stability}, durability=${locator.durability}, action=${locator.onMiss})`,
  };
}
