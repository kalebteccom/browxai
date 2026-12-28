// Pure offline diff between two decoded `.browx` ReplayArtifacts (RFC 0007).
// Converts both archives with `buildReexecutionPlan` and compares behavioral
// outcomes via `compareReexecution` alongside archive metadata, without ever
// leaking `userAgent`.

import { compareInputs, type ArchiveInputDiffEntry } from "./archive-diff-inputs.js";
import type { ReplayArtifact } from "./artifact.js";
import { compareReexecution, type ReexecutionDiffResult } from "./reexecute-diff.js";
import { buildReexecutionPlan, type ReexecutionNetworkSummary } from "./reexecute-plan.js";
import type { CaptureTier, ReplayManifest } from "./schema.js";

export type ArchiveMetadataField =
  "schemaVersion" | "tier" | "engine" | "viewport" | "truncated" | "eventCount" | "malformedCount";

export interface ArchiveMetadataDiffEntry {
  readonly field: ArchiveMetadataField;
  readonly baseline: unknown;
  readonly candidate: unknown;
  readonly detail: string;
}

export interface ReplayArchiveDiffSide {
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
  readonly networkSummary: ReexecutionNetworkSummary;
}

export interface ReplayArchiveDiffReport {
  readonly deterministic: boolean;
  readonly identical: boolean;
  readonly baseline: ReplayArchiveDiffSide;
  readonly candidate: ReplayArchiveDiffSide;
  readonly metadataDiff: ArchiveMetadataDiffEntry[];
  readonly inputDiff: ArchiveInputDiffEntry[];
  readonly diff: ReexecutionDiffResult;
}

function buildSide(
  artifact: ReplayArtifact,
  readinessReady: boolean,
  networkSummary: ReexecutionNetworkSummary,
): ReplayArchiveDiffSide {
  const { manifest } = artifact;
  return {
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
    readinessReady,
    networkSummary,
  };
}

function formatViewport(v: ReplayArchiveDiffSide["viewport"]): string {
  return v ? `${v.width}x${v.height}` : "none";
}

function formatTruncated(t: ReplayManifest["truncated"]): string {
  return t ? `${t.reason} at t=${t.at}ms (${t.droppedEvents} dropped)` : "none";
}

function viewportsEqual(
  a: ReplayArchiveDiffSide["viewport"],
  b: ReplayArchiveDiffSide["viewport"],
): boolean {
  if (a === undefined && b === undefined) return true;
  if (a === undefined || b === undefined) return false;
  return a.width === b.width && a.height === b.height;
}

function truncatedEqual(a: ReplayManifest["truncated"], b: ReplayManifest["truncated"]): boolean {
  if (a === undefined && b === undefined) return true;
  if (a === undefined || b === undefined) return false;
  return a.reason === b.reason && a.at === b.at && a.droppedEvents === b.droppedEvents;
}

function compareMetadata(
  baseline: ReplayArchiveDiffSide,
  candidate: ReplayArchiveDiffSide,
): ArchiveMetadataDiffEntry[] {
  const out: ArchiveMetadataDiffEntry[] = [];

  if (baseline.schemaVersion !== candidate.schemaVersion) {
    out.push({
      field: "schemaVersion",
      baseline: baseline.schemaVersion,
      candidate: candidate.schemaVersion,
      detail: `schemaVersion differs: baseline v${baseline.schemaVersion}, candidate v${candidate.schemaVersion}.`,
    });
  }
  if (baseline.tier !== candidate.tier) {
    out.push({
      field: "tier",
      baseline: baseline.tier,
      candidate: candidate.tier,
      detail: `tier differs: baseline "${baseline.tier}", candidate "${candidate.tier}".`,
    });
  }
  if (baseline.engine !== candidate.engine) {
    out.push({
      field: "engine",
      baseline: baseline.engine,
      candidate: candidate.engine,
      detail: `engine differs: baseline "${baseline.engine}", candidate "${candidate.engine}".`,
    });
  }
  if (!viewportsEqual(baseline.viewport, candidate.viewport)) {
    out.push({
      field: "viewport",
      baseline: baseline.viewport ?? null,
      candidate: candidate.viewport ?? null,
      detail: `viewport differs: baseline ${formatViewport(baseline.viewport)}, candidate ${formatViewport(candidate.viewport)}.`,
    });
  }
  if (!truncatedEqual(baseline.truncated, candidate.truncated)) {
    out.push({
      field: "truncated",
      baseline: baseline.truncated ?? null,
      candidate: candidate.truncated ?? null,
      detail: `truncated differs: baseline ${formatTruncated(baseline.truncated)}, candidate ${formatTruncated(candidate.truncated)}.`,
    });
  }
  if (baseline.eventCount !== candidate.eventCount) {
    out.push({
      field: "eventCount",
      baseline: baseline.eventCount,
      candidate: candidate.eventCount,
      detail: `eventCount differs: baseline ${baseline.eventCount}, candidate ${candidate.eventCount}.`,
    });
  }
  if (baseline.malformedCount !== candidate.malformedCount) {
    out.push({
      field: "malformedCount",
      baseline: baseline.malformedCount,
      candidate: candidate.malformedCount,
      detail: `malformedCount differs: baseline ${baseline.malformedCount}, candidate ${candidate.malformedCount}.`,
    });
  }

  return out;
}

/** Compare two decoded `.browx` replay archives offline. */
export function diffReplayArchives(
  baseline: ReplayArtifact,
  candidate: ReplayArtifact,
): ReplayArchiveDiffReport {
  const baselinePlan = buildReexecutionPlan(baseline);
  const candidatePlan = buildReexecutionPlan(candidate);

  const baselineSide = buildSide(
    baseline,
    baselinePlan.readiness.ready,
    baselinePlan.networkSummary,
  );
  const candidateSide = buildSide(
    candidate,
    candidatePlan.readiness.ready,
    candidatePlan.networkSummary,
  );
  const metadataDiff = compareMetadata(baselineSide, candidateSide);
  const diff = compareReexecution(baselinePlan.baseline, candidatePlan.baseline);

  const inputDiff = compareInputs(baselinePlan, candidatePlan);

  return {
    deterministic: diff.deterministic,
    identical: diff.deterministic && metadataDiff.length === 0 && inputDiff.length === 0,
    baseline: baselineSide,
    candidate: candidateSide,
    metadataDiff,
    inputDiff,
    diff,
  };
}
