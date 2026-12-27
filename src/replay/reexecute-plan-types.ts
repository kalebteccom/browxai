// Pure data types and constants for the Tier (b) re-execution planner.

import type {
  NetworkOutcomeRecord,
  RecordedActionOutcome,
  RecordedAssertionOutcome,
  ReexecutionBaseline,
} from "./reexecute-diff.js";
import type { ActionCallPayload, CaptureTier, Redacted, ReplayManifest } from "./schema.js";

export const STANDARD_REEXECUTION_CAVEATS: readonly string[] = [
  "Timing races: concurrent in-flight responses can settle in a different order on replay; a fixed clock removes wall-clock drift, not scheduler nondeterminism.",
  "Service workers: a service worker that caches across loads can behave differently if cache state differs from the recording.",
  "Unrecorded entropy: APIs outside the recorded inputs (such as crypto.getRandomValues beyond seeded surfaces, live device APIs, WebRTC, or worker timers) can diverge on replay.",
  "Asset drift: content-addressed assets pin what this session received, not third-party or region-specific bundles that were never captured.",
];

export type ResponseBodyStatus = "inline" | "asset" | "redacted" | "missing-asset" | "missing";

export interface ReexecutionReadiness {
  ready: boolean;
  blockingReasons: string[];
  warnings: string[];
  caveats: string[];
}

export interface ReexecutionRouteEntry {
  index: number;
  requestId?: string;
  t: number;
  outcome: "response" | "failed" | "incomplete";
  status?: number;
  statusText?: string;
  mimeType?: string;
  headers: Record<string, string>;
  redactedHeaders: string[];
  bodyStatus: ResponseBodyStatus;
  bodyText?: string;
  bodyBytes?: Uint8Array;
  assetDigest?: string;
  redactedReason?: Redacted["reason"];
  errorText?: string;
  canceled?: boolean;
  fromServiceWorker?: boolean;
}

export interface ReexecutionRouteQueue {
  key: string;
  method: string;
  url: string;
  entries: ReexecutionRouteEntry[];
}

export interface ReexecutionStep {
  index: number;
  kind: "action" | "assert";
  t: number;
  tool: string;
  args: unknown;
  target?: ActionCallPayload["target"];
  recordedOutcome?: { ok: boolean; error?: string; expected?: unknown; actual?: unknown };
  hasRedactedArgs: boolean;
}

export interface ReexecutionConsoleSummary {
  total: number;
  errors: number;
  warnings: number;
  byLevel: Record<string, number>;
  errorMessages: string[];
}

export interface ReexecutionPageErrorSummary {
  count: number;
  messages: string[];
}

export interface ReexecutionWsSummary {
  openCount: number;
  frameCount: number;
  sentFrames: number;
  recvFrames: number;
  sseFrames: number;
  closeCount: number;
  urls: string[];
}

export interface ReexecutionNetworkSummary {
  totalRequests: number;
  responses: number;
  failed: number;
  incomplete: number;
  inlineBodies: number;
  assetBodies: number;
  redactedBodies: number;
  missingBodies: number;
  missingAssets: number;
  serviceWorkerResponses: number;
}

export interface ReexecutionSessionMeta {
  sessionId: string;
  schemaVersion: number;
  tier: CaptureTier;
  engine: string;
  clockOrigin: number;
  viewport?: { width: number; height: number };
  userAgent?: string;
  truncated?: ReplayManifest["truncated"];
}

export interface ReexecutionPlan {
  session: ReexecutionSessionMeta;
  readiness: ReexecutionReadiness;
  routeQueues: ReexecutionRouteQueue[];
  network: NetworkOutcomeRecord[];
  networkSummary: ReexecutionNetworkSummary;
  steps: ReexecutionStep[];
  actions: RecordedActionOutcome[];
  assertions: RecordedAssertionOutcome[];
  console: ReexecutionConsoleSummary;
  pageErrors: ReexecutionPageErrorSummary;
  websockets: ReexecutionWsSummary;
  baseline: ReexecutionBaseline;
}
