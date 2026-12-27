// Tier (b) re-execution planner for RFC 0007 Phase 5.
// Converts a decoded `.browx` ReplayArtifact into a vendor-free ReexecutionPlan:
// readiness checks, ordered per-(method, url) network response queues with
// content-addressed asset lookups, action/assertion steps, signal summaries,
// WebSocket counts, and explicit RFC 0007 fidelity caveats.

import type { ReplayArtifact } from "./artifact.js";
import type {
  NetworkOutcomeRecord,
  RecordedActionOutcome,
  RecordedAssertionOutcome,
} from "./reexecute-diff.js";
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
type BodyInfo = Pick<
  ReexecutionRouteEntry,
  "bodyStatus" | "bodyText" | "bodyBytes" | "assetDigest" | "redactedReason"
>;

const SKIPPED_META_TOOLS = new Set(["start_recording", "end_recording"]);
const NO_BODY_STATUSES = new Set([204, 205, 304]);

const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);
const asStr = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const asNum = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined;
const asBool = (v: unknown): boolean | undefined => (typeof v === "boolean" ? v : undefined);

function containsRedacted(value: unknown, depth = 0): boolean {
  if (depth > 12 || value === null || value === undefined) return false;
  if (isRedacted(value)) return true;
  if (Array.isArray(value)) return value.some((item) => containsRedacted(item, depth + 1));
  if (typeof value === "object") {
    return Object.values(value as Rec).some((item) => containsRedacted(item, depth + 1));
  }
  return false;
}

function extractHeaders(raw: unknown): {
  headers: Record<string, string>;
  redactedHeaders: string[];
} {
  const headers: Record<string, string> = {};
  const redactedHeaders: string[] = [];
  if (!isRec(raw)) return { headers, redactedHeaders };
  for (const [k, v] of Object.entries(raw)) {
    if (k === "__proto__") continue;
    if (isRedacted(v)) redactedHeaders.push(k);
    else if (typeof v === "string") headers[k] = v;
  }
  return { headers, redactedHeaders };
}

function resolveBody(payload: Rec, assets: ReadonlyMap<string, Uint8Array>): BodyInfo {
  const digest =
    ["bodyAsset", "bodyDigest", "assetDigest", "bodySha256"]
      .map((f) => asStr(payload[f]))
      .find(Boolean) ??
    (isRec(payload.body) && !isRedacted(payload.body)
      ? ["asset", "digest", "sha256"].map((f) => asStr((payload.body as Rec)[f])).find(Boolean)
      : undefined);
  if (digest !== undefined) {
    const blob = assets.get(digest);
    if (!blob) return { bodyStatus: "missing-asset", assetDigest: digest };
    return {
      bodyStatus: "asset",
      assetDigest: digest,
      bodyBytes: blob,
      bodyText: Buffer.from(blob.buffer, blob.byteOffset, blob.byteLength).toString("utf8"),
    };
  }
  if (isRedacted(payload.body))
    return { bodyStatus: "redacted", redactedReason: payload.body.reason };
  if (typeof payload.body === "string") {
    return {
      bodyStatus: "inline",
      bodyText: payload.body,
      bodyBytes: Buffer.from(payload.body, "utf8"),
    };
  }
  return { bodyStatus: "missing" };
}

function pushRouteEntry(
  queues: Map<string, ReexecutionRouteQueue>,
  method: string,
  url: string,
  entry: Omit<ReexecutionRouteEntry, "index">,
): void {
  const normMethod = method.toUpperCase();
  const key = `${normMethod} ${url}`;
  const queue = queues.get(key) ?? { key, method: normMethod, url, entries: [] };
  if (!queues.has(key)) queues.set(key, queue);
  queue.entries.push({ ...entry, index: queue.entries.length });
}

function isBodyExpected(status: number | undefined): boolean {
  return (
    status === undefined || (!(status >= 100 && status < 200) && !NO_BODY_STATUSES.has(status))
  );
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

  const pendingReq = new Map<
    string,
    { requestId: string; method: string; url: string; t: number }
  >();
  const routeQueuesMap = new Map<string, ReexecutionRouteQueue>();
  const network: NetworkOutcomeRecord[] = [];
  const net: ReexecutionNetworkSummary = {
    totalRequests: 0,
    responses: 0,
    failed: 0,
    incomplete: 0,
    inlineBodies: 0,
    assetBodies: 0,
    redactedBodies: 0,
    missingBodies: 0,
    missingAssets: 0,
    serviceWorkerResponses: 0,
  };
  const pendingCalls: ReexecutionStep[] = [];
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
    if (ev.type === "net/request") {
      const req = isRec(p.request) ? p.request : {};
      const requestId = asStr(p.requestId);
      net.totalRequests++;
      if (requestId) {
        pendingReq.set(requestId, {
          requestId,
          method: (asStr(req.method) ?? "GET").toUpperCase(),
          url: asStr(req.url) ?? "",
          t: ev.t,
        });
      }
    } else if (ev.type === "net/response") {
      const requestId = asStr(p.requestId);
      const pending = requestId ? pendingReq.get(requestId) : undefined;
      if (requestId && pending) pendingReq.delete(requestId);
      const resp = isRec(p.response) ? p.response : {};
      const method = pending?.method ?? "GET";
      const url = pending?.url ?? asStr(resp.url) ?? "";
      const status = asNum(resp.status);
      const fromServiceWorker = asBool(resp.fromServiceWorker);
      const { headers, redactedHeaders } = extractHeaders(resp.headers);
      const bodyInfo = resolveBody(p, assets);

      net.responses++;
      if (fromServiceWorker) net.serviceWorkerResponses++;
      if (bodyInfo.bodyStatus === "inline") net.inlineBodies++;
      else if (bodyInfo.bodyStatus === "asset") net.assetBodies++;
      else if (bodyInfo.bodyStatus === "redacted") net.redactedBodies++;
      else if (bodyInfo.bodyStatus === "missing-asset") net.missingAssets++;
      else if (isBodyExpected(status)) net.missingBodies++;

      const statusText = asStr(resp.statusText);
      const mimeType = asStr(resp.mimeType);
      pushRouteEntry(routeQueuesMap, method, url, {
        t: ev.t,
        outcome: "response",
        headers,
        redactedHeaders,
        ...bodyInfo,
        ...(requestId ? { requestId } : {}),
        ...(status !== undefined ? { status } : {}),
        ...(statusText !== undefined ? { statusText } : {}),
        ...(mimeType !== undefined ? { mimeType } : {}),
        ...(fromServiceWorker !== undefined ? { fromServiceWorker } : {}),
      });
      network.push({
        method,
        url,
        outcome: "response",
        ...(status !== undefined ? { status } : {}),
      });
    } else if (ev.type === "net/failed") {
      const requestId = asStr(p.requestId);
      const pending = requestId ? pendingReq.get(requestId) : undefined;
      if (requestId && pending) pendingReq.delete(requestId);
      const method = pending?.method ?? "GET";
      const url = pending?.url ?? "";
      const errorText = asStr(p.errorText);
      const canceled = asBool(p.canceled);
      net.failed++;
      pushRouteEntry(routeQueuesMap, method, url, {
        t: ev.t,
        outcome: "failed",
        headers: {},
        redactedHeaders: [],
        bodyStatus: "missing",
        ...(requestId ? { requestId } : {}),
        ...(errorText !== undefined ? { errorText } : {}),
        ...(canceled !== undefined ? { canceled } : {}),
      });
      network.push({
        method,
        url,
        outcome: "failed",
        ...(errorText !== undefined ? { errorText } : {}),
      });
    } else if (ev.type === "action/call") {
      const tool = asStr(p.tool);
      if (!tool) continue;
      if (SKIPPED_META_TOOLS.has(tool)) {
        skippedMeta++;
        continue;
      }
      const hasRedactedArgs = containsRedacted(p.args);
      if (hasRedactedArgs) redactedArgs++;
      const step: ReexecutionStep = {
        index: steps.length,
        kind: "action",
        t: ev.t,
        tool,
        args: p.args,
        hasRedactedArgs,
        ...(isRec(p.target) ? { target: p.target } : {}),
      };
      steps.push(step);
      pendingCalls.push(step);
    } else if (ev.type === "action/result" || ev.type === "assert/result") {
      const tool = asStr(p.tool) ?? "unknown";
      const isAssert = ev.type === "assert/result";
      if (!isAssert && SKIPPED_META_TOOLS.has(tool)) continue;
      const ok = p.ok === true;
      const error = asStr(p.error);
      const matchIdx = pendingCalls.findIndex((s) => s.tool === tool);
      const matched = matchIdx >= 0 ? pendingCalls.splice(matchIdx, 1)[0] : undefined;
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
        });
      } else {
        actions.push({
          index: actions.length,
          tool,
          ok,
          ...(error !== undefined ? { error } : {}),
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

  for (const pending of pendingReq.values()) {
    net.incomplete++;
    pushRouteEntry(routeQueuesMap, pending.method, pending.url, {
      requestId: pending.requestId,
      t: pending.t,
      outcome: "incomplete",
      headers: {},
      redactedHeaders: [],
      bodyStatus: "missing",
    });
    network.push({ method: pending.method, url: pending.url, outcome: "incomplete" });
  }

  appendWarnings(warnings, net, ws, pendingCalls.length, redactedArgs, skippedMeta);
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
    routeQueues: [...routeQueuesMap.values()],
    network,
    networkSummary: net,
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
