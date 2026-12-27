// The writer's side of the `.browx` size limits: the limits one call runs
// under, and the manifest's note of events it left out.

import type { EventCapResult } from "./event-cap.js";
import { ARTIFACT_LIMITS, type ArtifactLimits } from "./limits.js";
import type { ReplayManifest } from "./schema.js";

export function limitsOf(requested: Partial<ArtifactLimits> = {}): ArtifactLimits {
  return {
    entryBytes: Math.min(requested.entryBytes ?? Infinity, ARTIFACT_LIMITS.entryBytes),
    archiveBytes: Math.min(requested.archiveBytes ?? Infinity, ARTIFACT_LIMITS.archiveBytes),
    entries: Math.min(requested.entries ?? Infinity, ARTIFACT_LIMITS.entries),
  };
}

/** The manifest's note of events left out by the writer, on top of any the
 *  capture already recorded. */
export function withCut(
  truncated: ReplayManifest["truncated"],
  cut: EventCapResult,
): ReplayManifest["truncated"] {
  if (cut.droppedEvents === 0) return truncated;
  return {
    at: truncated?.at ?? cut.at ?? 0,
    reason: truncated && truncated.reason !== "backpressure" ? truncated.reason : "size-cap",
    droppedEvents: (truncated?.droppedEvents ?? 0) + cut.droppedEvents,
  };
}
