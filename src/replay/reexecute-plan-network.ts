// The network half of the re-execution planner: pairs each `net/request` event
// with what came back for it, and lists the exchanges in the order the requests
// were made, whatever order their responses were recorded in.

import type { NetworkOutcomeRecord } from "./reexecute-diff.js";
import type {
  ReexecutionNetworkSummary,
  ReexecutionRouteEntry,
  ReexecutionRouteQueue,
} from "./reexecute-plan-types.js";
import { isRedacted } from "./schema.js";

type Rec = Readonly<Record<string, unknown>>;
type BodyInfo = Pick<
  ReexecutionRouteEntry,
  "bodyStatus" | "bodyText" | "bodyBytes" | "assetDigest" | "redactedReason"
>;

interface Pending {
  requestId: string;
  method: string;
  url: string;
  t: number;
  /** Position of the request among all requests of the log. */
  seq: number;
}

interface Exchange {
  seq: number;
  method: string;
  url: string;
  entry: Omit<ReexecutionRouteEntry, "index">;
}

const NO_BODY_STATUSES = new Set([204, 205, 304]);

const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);
const asStr = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const asNum = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined;
const asBool = (v: unknown): boolean | undefined => (typeof v === "boolean" ? v : undefined);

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

function isBodyExpected(status: number | undefined): boolean {
  return (
    status === undefined || (!(status >= 100 && status < 200) && !NO_BODY_STATUSES.has(status))
  );
}

function outcomeOf({ method, url, entry }: Exchange): NetworkOutcomeRecord {
  return {
    method,
    url,
    outcome: entry.outcome,
    ...(entry.status !== undefined ? { status: entry.status } : {}),
    ...(entry.errorText !== undefined ? { errorText: entry.errorText } : {}),
  };
}

function routeQueuesOf(exchanges: readonly Exchange[]): ReexecutionRouteQueue[] {
  const queues = new Map<string, ReexecutionRouteQueue>();
  for (const { method, url, entry } of exchanges) {
    const key = `${method} ${url}`;
    const queue = queues.get(key) ?? { key, method, url, entries: [] };
    if (!queues.has(key)) queues.set(key, queue);
    queue.entries.push({ ...entry, index: queue.entries.length });
  }
  return [...queues.values()];
}

export class NetworkPlan {
  private readonly pending = new Map<string, Pending>();
  private readonly exchanges: Exchange[] = [];
  private seq = 0;
  private readonly summary: ReexecutionNetworkSummary = {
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

  constructor(private readonly assets: ReadonlyMap<string, Uint8Array>) {}

  /** A redirect reuses the request id: the event for the next hop carries the
   *  response to the one still pending. */
  request(p: Rec, t: number): void {
    const req = isRec(p.request) ? p.request : {};
    const requestId = asStr(p.requestId);
    this.summary.totalRequests++;
    const seq = this.seq++;
    if (!requestId) return;
    const hop = this.pending.get(requestId);
    if (hop && isRec(p.redirectResponse)) {
      this.addResponse(hop, requestId, p.redirectResponse, { bodyStatus: "missing" }, t, false);
    }
    this.pending.set(requestId, {
      requestId,
      method: (asStr(req.method) ?? "GET").toUpperCase(),
      url: asStr(req.url) ?? "",
      t,
      seq,
    });
  }

  response(p: Rec, t: number): void {
    const requestId = asStr(p.requestId);
    const pending = this.take(requestId);
    const resp = isRec(p.response) ? p.response : {};
    this.addResponse(
      pending,
      requestId,
      resp,
      resolveBody(p, this.assets),
      t,
      isBodyExpected(asNum(resp.status)),
    );
  }

  failure(p: Rec, t: number): void {
    const requestId = asStr(p.requestId);
    const pending = this.take(requestId);
    const errorText = asStr(p.errorText);
    const canceled = asBool(p.canceled);
    this.summary.failed++;
    this.exchanges.push({
      seq: pending?.seq ?? this.seq++,
      method: pending?.method ?? "GET",
      url: pending?.url ?? "",
      entry: {
        t,
        outcome: "failed",
        headers: {},
        redactedHeaders: [],
        bodyStatus: "missing",
        ...(requestId ? { requestId } : {}),
        ...(errorText !== undefined ? { errorText } : {}),
        ...(canceled !== undefined ? { canceled } : {}),
      },
    });
  }

  finish(): {
    routeQueues: ReexecutionRouteQueue[];
    network: NetworkOutcomeRecord[];
    networkSummary: ReexecutionNetworkSummary;
  } {
    for (const { requestId, method, url, t, seq } of this.pending.values()) {
      this.summary.incomplete++;
      this.exchanges.push({
        seq,
        method,
        url,
        entry: {
          requestId,
          t,
          outcome: "incomplete",
          headers: {},
          redactedHeaders: [],
          bodyStatus: "missing",
        },
      });
    }
    this.pending.clear();
    const ordered = [...this.exchanges].sort((a, b) => a.seq - b.seq);
    return {
      routeQueues: routeQueuesOf(ordered),
      network: ordered.map(outcomeOf),
      networkSummary: this.summary,
    };
  }

  private take(requestId: string | undefined): Pending | undefined {
    const pending = requestId ? this.pending.get(requestId) : undefined;
    if (requestId && pending) this.pending.delete(requestId);
    return pending;
  }

  private addResponse(
    pending: Pending | undefined,
    requestId: string | undefined,
    resp: Rec,
    bodyInfo: BodyInfo,
    t: number,
    bodyExpected: boolean,
  ): void {
    const status = asNum(resp.status);
    const fromServiceWorker = asBool(resp.fromServiceWorker);
    const { headers, redactedHeaders } = extractHeaders(resp.headers);
    const net = this.summary;
    net.responses++;
    if (fromServiceWorker) net.serviceWorkerResponses++;
    if (bodyInfo.bodyStatus === "inline") net.inlineBodies++;
    else if (bodyInfo.bodyStatus === "asset") net.assetBodies++;
    else if (bodyInfo.bodyStatus === "redacted") net.redactedBodies++;
    else if (bodyInfo.bodyStatus === "missing-asset") net.missingAssets++;
    else if (bodyExpected) net.missingBodies++;

    const statusText = asStr(resp.statusText);
    const mimeType = asStr(resp.mimeType);
    this.exchanges.push({
      seq: pending?.seq ?? this.seq++,
      method: pending?.method ?? "GET",
      url: pending?.url ?? asStr(resp.url) ?? "",
      entry: {
        t,
        outcome: "response",
        headers,
        redactedHeaders,
        ...bodyInfo,
        ...(requestId ? { requestId } : {}),
        ...(status !== undefined ? { status } : {}),
        ...(statusText !== undefined ? { statusText } : {}),
        ...(mimeType !== undefined ? { mimeType } : {}),
        ...(fromServiceWorker !== undefined ? { fromServiceWorker } : {}),
      },
    });
  }
}
