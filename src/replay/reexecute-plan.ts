// Tier (b) re-execution planner for RFC 0007 Phase 5.
// Converts a decoded `.browx` ReplayArtifact into a vendor-free ReexecutionPlan:
// readiness checks, ordered per-(method, url) network response queues with
// content-addressed asset lookups, action/assertion steps, signal summaries,
// WebSocket counts, and explicit RFC 0007 fidelity caveats.

import type { ReplayArtifact } from "./artifact.js";
import type { RecordedActionOutcome, RecordedAssertionOutcome } from "./reexecute-diff.js";
import { NetworkPlan } from "./reexecute-plan-network.js";
import { isRedacted } from "./schema.js";
import {
  STANDARD_REEXECUTION_CAVEATS,
  type ReexecutionConsoleSummary,
  type ReexecutionNetworkSummary,
  type ReexecutionPageErrorSummary,
  type ReexecutionPlan,
  type ReexecutionReadiness,
  type ReexecutionRouteEntry,
  type ReexecutionRouteQueue,
  type ReexecutionSessionMeta,
  type ReexecutionStep,
  type ReexecutionWsSummary,
  type ResponseBodyStatus,
} from "./reexecute-plan-types.js";

export {
  STANDARD_REEXECUTION_CAVEATS,
  type ReexecutionConsoleSummary,
  type ReexecutionNetworkSummary,
  type ReexecutionPageErrorSummary,
  type ReexecutionPlan,
  type ReexecutionReadiness,
  type ReexecutionRouteEntry,
  type ReexecutionRouteQueue,
  type ReexecutionSessionMeta,
  type ReexecutionStep,
  type ReexecutionWsSummary,
  type ResponseBodyStatus,
};

type Rec = Readonly<Record<string, unknown>>;

const SKIPPED_META_TOOLS = new Set(["start_recording", "end_recording"]);

const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);
const asStr = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

function containsRedacted(value: unknown, depth = 0): boolean {
  if (depth > 12 || value === null || value === undefined) return false;
  if (isRedacted(value)) return true;
  if (Array.isArray(value)) return value.some((item) => containsRedacted(item, depth + 1));
  if (typeof value === "object") {
    return Object.values(value as Rec).some((item) => containsRedacted(item, depth + 1));
  }
  return false;
}

function appendWarnings(
  warnings: string[],
  net: ReexecutionNetworkSummary,
  ws: ReexecutionWsSummary,
  pendingCalls: number,
  redactedArgs: number,
  skippedMeta: number,
): void {
  const rules: Array<[boolean, string]> = [
    [
      net.incomplete > 0,
      `${net.incomplete} network request(s) had no matching response or failure event.`,
    ],
    [
      net.redactedBodies > 0,
      `${net.redactedBodies} response body/bodies were redacted at capture time; no replacement bytes were invented.`,
    ],
    [
      net.missingAssets > 0,
      `${net.missingAssets} content-addressed response asset(s) referenced in the log were missing from archive assets/.`,
    ],
    [
      net.missingBodies > 0,
      `${net.missingBodies} response(s) had no recorded body (omitted or uncaptured); no replacement bytes were invented.`,
    ],
    [
      net.serviceWorkerResponses > 0,
      `${net.serviceWorkerResponses} recorded response(s) came from a service worker.`,
    ],
    [pendingCalls > 0, `${pendingCalls} recorded tool call(s) had no matching result event.`],
    [
      redactedArgs > 0,
      `${redactedArgs} tool call(s) carry redacted argument fields and may need runtime secret injection.`,
    ],
    [skippedMeta > 0, `Skipped ${skippedMeta} recording lifecycle tool call(s) during planning.`],
    [
      ws.openCount > 0 || ws.frameCount > 0,
      `Archive includes WebSocket/SSE traffic (${ws.openCount} open, ${ws.frameCount} frame(s)); HTTP route queues alone do not replay live sockets.`,
    ],
  ];
  for (const [cond, msg] of rules) if (cond) warnings.push(msg);
}

export function buildReexecutionPlan(artifact: ReplayArtifact): ReexecutionPlan {
  const { manifest, events, malformed, assets } = artifact;
  const blockingReasons: string[] = [];
  const warnings: string[] = [];

  if (manifest.tier !== "reexecutable") {
    blockingReasons.push(
      `Archive tier is "${manifest.tier}"; tier "reexecutable" is required for re-execution.`,
    );
  }
  if (manifest.truncated) {
    const tr = manifest.truncated;
    warnings.push(
      `Archive was truncated (${tr.reason}) at t=${tr.at}ms with ${tr.droppedEvents} dropped event(s).`,
    );
  }
  if (malformed.length > 0)
    warnings.push(`Skipped ${malformed.length} malformed event line(s) in archive.`);

  const net = new NetworkPlan(assets);
  const pendingCalls: ReexecutionStep[] = [];
  const pendingNested: ReexecutionStep[] = [];
  const steps: ReexecutionStep[] = [];
  const actions: RecordedActionOutcome[] = [];
  const assertions: RecordedAssertionOutcome[] = [];
  const con: ReexecutionConsoleSummary = {
    total: 0,
    errors: 0,
    warnings: 0,
    byLevel: {},
    errorMessages: [],
  };
  const pageErrors: ReexecutionPageErrorSummary = { count: 0, messages: [] };
  const wsUrls = new Set<string>();
  const ws: ReexecutionWsSummary = {
    openCount: 0,
    frameCount: 0,
    sentFrames: 0,
    recvFrames: 0,
    sseFrames: 0,
    closeCount: 0,
    urls: [],
  };
  let skippedMeta = 0;
  let redactedArgs = 0;

  for (const ev of events) {
    const p = isRec(ev.payload) ? ev.payload : {};
    if (ev.type === "net/request") net.request(p, ev.t);
    else if (ev.type === "net/response") net.response(p, ev.t);
    else if (ev.type === "net/failed") net.failure(p, ev.t);
    else if (ev.type === "action/call") {
      const tool = asStr(p.tool);
      if (!tool) continue;
      if (SKIPPED_META_TOOLS.has(tool)) {
        skippedMeta++;
        continue;
      }
      // A nested call is repeated by the call that made it, so it is no step.
      const nested = p.nested === true;
      const hasRedactedArgs = containsRedacted(p.args);
      if (hasRedactedArgs && !nested) redactedArgs++;
      const step: ReexecutionStep = {
        index: steps.length,
        kind: "action",
        t: ev.t,
        tool,
        args: p.args,
        hasRedactedArgs,
        ...(isRec(p.target) ? { target: p.target } : {}),
      };
      if (nested) pendingNested.push(step);
      else {
        steps.push(step);
        pendingCalls.push(step);
      }
    } else if (ev.type === "action/result" || ev.type === "assert/result") {
      const tool = asStr(p.tool) ?? "unknown";
      const isAssert = ev.type === "assert/result";
      if (!isAssert && SKIPPED_META_TOOLS.has(tool)) continue;
      const ok = p.ok === true;
      const error = asStr(p.error);
      const nested = p.nested === true;
      const open = nested ? pendingNested : pendingCalls;
      const matchIdx = open.findIndex((s) => s.tool === tool);
      const matched = matchIdx >= 0 ? open.splice(matchIdx, 1)[0] : undefined;
      if (matched) {
        matched.kind = isAssert ? "assert" : "action";
        matched.recordedOutcome = {
          ok,
          ...(error !== undefined ? { error } : {}),
          ...(isAssert && p.expected !== undefined ? { expected: p.expected } : {}),
          ...(isAssert && p.actual !== undefined ? { actual: p.actual } : {}),
        };
      } else {
        warnings.push(`Found ${ev.type} for "${tool}" without a matching action/call.`);
      }
      if (isAssert) {
        assertions.push({
          index: assertions.length,
          tool,
          ok,
          ...(error !== undefined ? { error } : {}),
          ...(p.expected !== undefined ? { expected: p.expected } : {}),
          ...(p.actual !== undefined ? { actual: p.actual } : {}),
          ...(nested ? { nested } : {}),
        });
      } else {
        actions.push({
          index: actions.length,
          tool,
          ok,
          ...(error !== undefined ? { error } : {}),
          ...(nested ? { nested } : {}),
        });
      }
    } else if (ev.type === "console/message") {
      const level = (asStr(p.type) ?? "log").toLowerCase();
      con.total++;
      const prev = Object.hasOwn(con.byLevel, level) ? (con.byLevel[level] ?? 0) : 0;
      Object.defineProperty(con.byLevel, level, {
        value: prev + 1,
        enumerable: true,
        writable: true,
        configurable: true,
      });
      if (level === "error") {
        con.errors++;
        con.errorMessages.push(asStr(p.text) ?? "");
      } else if (level === "warning" || level === "warn") con.warnings++;
    } else if (ev.type === "page/error") {
      pageErrors.count++;
      pageErrors.messages.push(asStr(p.text) ?? "");
    } else if (ev.type === "ws/open" || ev.type === "ws/frame" || ev.type === "ws/close") {
      const url = asStr(p.url);
      if (url) wsUrls.add(url);
      if (ev.type === "ws/open") ws.openCount++;
      else if (ev.type === "ws/close") ws.closeCount++;
      else {
        ws.frameCount++;
        if (asStr(p.kind) === "sse") ws.sseFrames++;
        else if (asStr(p.dir) === "sent") ws.sentFrames++;
        else if (asStr(p.dir) === "recv") ws.recvFrames++;
      }
    }
  }

  const { routeQueues, network, networkSummary } = net.finish();

  appendWarnings(warnings, networkSummary, ws, pendingCalls.length, redactedArgs, skippedMeta);
  ws.urls = [...wsUrls];

  const session: ReexecutionSessionMeta = {
    sessionId: manifest.sessionId,
    schemaVersion: manifest.schemaVersion,
    tier: manifest.tier,
    engine: manifest.engine,
    clockOrigin: manifest.clockOrigin,
    ...(manifest.viewport ? { viewport: manifest.viewport } : {}),
    ...(manifest.userAgent ? { userAgent: manifest.userAgent } : {}),
    ...(manifest.truncated ? { truncated: manifest.truncated } : {}),
  };
  return {
    session,
    readiness: {
      ready: blockingReasons.length === 0,
      blockingReasons,
      warnings,
      caveats: [...STANDARD_REEXECUTION_CAVEATS],
    },
    routeQueues,
    network,
    networkSummary,
    steps,
    actions,
    assertions,
    console: con,
    pageErrors,
    websockets: ws,
    baseline: {
      actions,
      assertions,
      network,
      signals: {
        consoleErrorCount: con.errors,
        consoleWarningCount: con.warnings,
        pageErrorCount: pageErrors.count,
      },
    },
  };
}
