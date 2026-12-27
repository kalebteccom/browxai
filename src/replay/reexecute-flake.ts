// Pure vendor-free multi-run flake classifier for RFC 0007 Phase 5.
// Compares 2..MAX_FLAKE_RUNS ReexecutionRunResults (from live re-execution or
// decoded `.browx` archives) against run 0 via `compareReexecution`, groups
// flaky divergences deterministically, and never leaks `userAgent`.

import type { ReplayArtifact } from "./artifact.js";
import {
  compareReexecution,
  type DivergenceCategory,
  type DivergenceKind,
  type ReexecutionDivergence,
  type ReexecutionRunResult,
} from "./reexecute-diff.js";
import { buildReexecutionPlan } from "./reexecute-plan.js";
import type { CaptureTier, ReplayManifest } from "./schema.js";

export const MIN_FLAKE_RUNS = 2;
export const MAX_FLAKE_RUNS = 20;

export type FlakeClassification = "deterministic" | "flaky";

export interface FlakeRunComparison {
  readonly runIndex: number;
  readonly baselineRunIndex: 0;
  readonly deterministic: boolean;
  readonly divergences: readonly ReexecutionDivergence[];
}

export interface FlakeFinding {
  readonly category: DivergenceCategory;
  readonly kind: DivergenceKind;
  readonly index?: number;
  readonly affectedRuns: readonly number[];
  readonly occurrences: number;
  readonly sampleDetail: string;
}

export interface FlakeClassificationSummary {
  readonly runsAnalyzed: number;
  readonly matchingRuns: number;
  readonly divergingRuns: number;
  readonly totalDivergences: number;
  readonly flakyFindingCount: number;
  readonly byCategory: Readonly<Record<DivergenceCategory, number>>;
}

export interface ReexecutionFlakeClassification {
  readonly classification: FlakeClassification;
  readonly deterministic: boolean;
  readonly flaky: boolean;
  readonly runsAnalyzed: number;
  readonly summary: FlakeClassificationSummary;
  readonly flakyFindings: readonly FlakeFinding[];
  readonly runComparisons: readonly FlakeRunComparison[];
}

export interface ReplayArchiveRunMeta {
  readonly runIndex: number;
  readonly path?: string;
  readonly sessionId: string;
  readonly schemaVersion: number;
  readonly browxaiVersion: string;
  readonly tier: CaptureTier;
  readonly engine: string;
  readonly clockOrigin: number;
  readonly eventsDigest: string;
  readonly viewport?: { readonly width: number; readonly height: number };
  readonly truncated?: ReplayManifest["truncated"];
  readonly eventCount: number;
  readonly malformedCount: number;
  readonly assetCount: number;
  readonly readinessReady: boolean;
}

export interface ArchiveFlakeInput {
  readonly path?: string;
  readonly artifact: ReplayArtifact;
}

export interface ArchiveFlakeObservation {
  readonly meta: ReplayArchiveRunMeta;
  readonly result: ReexecutionRunResult;
}

export interface ReplayArchiveFlakeReport extends ReexecutionFlakeClassification {
  readonly runs: readonly ReplayArchiveRunMeta[];
}

interface MutableFinding {
  readonly category: DivergenceCategory;
  readonly kind: DivergenceKind;
  readonly index?: number;
  readonly affectedRuns: Set<number>;
  occurrences: number;
  readonly sampleDetail: string;
}

function assertValidRunCount(count: number, caller: string): void {
  if (!Number.isInteger(count) || count < MIN_FLAKE_RUNS || count > MAX_FLAKE_RUNS) {
    throw new RangeError(
      `${caller}: expected between ${MIN_FLAKE_RUNS} and ${MAX_FLAKE_RUNS} runs, got ${count}`,
    );
  }
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareFindingOrder(a: FlakeFinding, b: FlakeFinding): number {
  const catCmp = compareCodeUnits(a.category, b.category);
  if (catCmp !== 0) return catCmp;
  const kindCmp = compareCodeUnits(a.kind, b.kind);
  if (kindCmp !== 0) return kindCmp;
  return (a.index ?? -1) - (b.index ?? -1);
}

/**
 * Classify determinism vs flakiness across 2..MAX_FLAKE_RUNS execution runs.
 * Run 0 acts as the reference run; every subsequent run is compared via
 * `compareReexecution` and divergences are aggregated into deterministic
 * `flakyFindings`.
 */
export function classifyReexecutionFlake(
  runs: readonly ReexecutionRunResult[],
): ReexecutionFlakeClassification {
  assertValidRunCount(runs.length, "classifyReexecutionFlake");
  const baseline = runs[0]!;
  const runComparisons: FlakeRunComparison[] = [];
  const findingsMap = new Map<string, MutableFinding>();
  const byCategory: Record<DivergenceCategory, number> = {
    action: 0,
    assert: 0,
    network: 0,
    console: 0,
    "page-error": 0,
  };

  let matchingRuns = 1;
  let divergingRuns = 0;
  let totalDivergences = 0;

  for (let runIndex = 1; runIndex < runs.length; runIndex++) {
    const candidate = runs[runIndex]!;
    const diff = compareReexecution(baseline, candidate);
    runComparisons.push({
      runIndex,
      baselineRunIndex: 0,
      deterministic: diff.deterministic,
      divergences: diff.divergences,
    });
    if (diff.deterministic) {
      matchingRuns++;
      continue;
    }
    divergingRuns++;
    totalDivergences += diff.divergences.length;

    for (const d of diff.divergences) {
      if (Object.prototype.hasOwnProperty.call(byCategory, d.category)) {
        byCategory[d.category] += 1;
      }
      const key = `${d.category}\0${d.kind}\0${d.index === undefined ? "" : String(d.index)}`;
      const existing = findingsMap.get(key);
      if (existing) {
        existing.affectedRuns.add(runIndex);
        existing.occurrences += 1;
      } else {
        findingsMap.set(key, {
          category: d.category,
          kind: d.kind,
          ...(d.index !== undefined ? { index: d.index } : {}),
          affectedRuns: new Set<number>([runIndex]),
          occurrences: 1,
          sampleDetail: d.detail,
        });
      }
    }
  }

  const flakyFindings: FlakeFinding[] = [...findingsMap.values()]
    .map((entry) => ({
      category: entry.category,
      kind: entry.kind,
      ...(entry.index !== undefined ? { index: entry.index } : {}),
      affectedRuns: [...entry.affectedRuns].sort((a, b) => a - b),
      occurrences: entry.occurrences,
      sampleDetail: entry.sampleDetail,
    }))
    .sort(compareFindingOrder);

  const deterministic = divergingRuns === 0;
  return {
    classification: deterministic ? "deterministic" : "flaky",
    deterministic,
    flaky: !deterministic,
    runsAnalyzed: runs.length,
    summary: {
      runsAnalyzed: runs.length,
      matchingRuns,
      divergingRuns,
      totalDivergences,
      flakyFindingCount: flakyFindings.length,
      byCategory,
    },
    flakyFindings,
    runComparisons,
  };
}

/**
 * Extract compact, privacy-safe metadata and behavioral outcomes from a single
 * decoded `.browx` archive so callers can discard raw assets/screenshots/video
 * before loading subsequent archives. Never includes `userAgent`.
 */
export function extractArchiveFlakeObservation(
  artifact: ReplayArtifact,
  runIndex: number,
  path?: string,
): ArchiveFlakeObservation {
  const plan = buildReexecutionPlan(artifact);
  const { manifest } = artifact;
  const meta: ReplayArchiveRunMeta = {
    runIndex,
    ...(path !== undefined ? { path } : {}),
    sessionId: manifest.sessionId,
    schemaVersion: manifest.schemaVersion,
    browxaiVersion: manifest.browxaiVersion,
    tier: manifest.tier,
    engine: manifest.engine,
    clockOrigin: manifest.clockOrigin,
    eventsDigest: manifest.eventsDigest,
    ...(manifest.viewport
      ? { viewport: { width: manifest.viewport.width, height: manifest.viewport.height } }
      : {}),
    ...(manifest.truncated
      ? {
          truncated: {
            at: manifest.truncated.at,
            reason: manifest.truncated.reason,
            droppedEvents: manifest.truncated.droppedEvents,
          },
        }
      : {}),
    eventCount: artifact.events.length,
    malformedCount: artifact.malformed.length,
    assetCount: artifact.assets.size,
    readinessReady: plan.readiness.ready,
  };
  return { meta, result: plan.baseline };
}

/** Classify flakiness from pre-extracted archive observations (2..MAX_FLAKE_RUNS). */
export function classifyArchiveObservations(
  observations: readonly ArchiveFlakeObservation[],
): ReplayArchiveFlakeReport {
  assertValidRunCount(observations.length, "classifyArchiveObservations");
  const classification = classifyReexecutionFlake(observations.map((obs) => obs.result));
  return {
    ...classification,
    runs: observations.map((obs) => obs.meta),
  };
}

/** Classify flakiness directly across 2..MAX_FLAKE_RUNS decoded `.browx` archives. */
export function classifyArchiveFlake(
  inputs: readonly ArchiveFlakeInput[],
): ReplayArchiveFlakeReport {
  assertValidRunCount(inputs.length, "classifyArchiveFlake");
  const observations = inputs.map((input, idx) =>
    extractArchiveFlakeObservation(input.artifact, idx, input.path),
  );
  return classifyArchiveObservations(observations);
}
