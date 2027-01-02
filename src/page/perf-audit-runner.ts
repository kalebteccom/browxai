// perf_audit runner — orchestrates trace collection + coverage capture +
// network-response gathering for the duration of the audit window, then
// hands the assembled context to `composeReport`.
//
// Kept separate from `perf-audit.ts` (analysers) so the analysers stay
// pure-function + unit-testable, and the runner can be replaced /
// stubbed without dragging the registry along.

import type { CDPSession } from "playwright-core";
import { join, dirname, resolve, sep } from "node:path";
import { PerfTracingState, type TraceEvent } from "./perf.js";
import {
  CoverageTrackerState,
  pageAnswer,
  type JsCoverageEntry,
  type CssCoverageEntry,
} from "./coverage.js";
import {
  composeReport,
  resolveCategories,
  type AuditCategory,
  type AuditReport,
  type AuditContext,
} from "./perf-audit.js";
import { captureBytesInFlight, type CaptureBytesInFlight } from "../util/capture-limits.js";
import { copyText, PLAIN_CUT, textCutFor, type TextCut } from "../util/frame-cap.js";
import { writePrivateFile, ensurePrivateParent } from "../util/private-write.js";
import { assertWritableWorkspacePath } from "../util/workspace.js";

const DEFAULT_DURATION_MS = 5_000;
const MAX_DURATION_MS = 30_000;

/** Same broad category set used by the audit's standalone trace window — we
 *  want everything render/loading/longtask-related so the analysers have
 *  enough to look at. */
const AUDIT_TRACE_CATEGORIES = [
  "devtools.timeline",
  "loading",
  "blink.user_timing",
  "disabled-by-default-devtools.timeline",
  "disabled-by-default-devtools.timeline.frame",
  // Puts the calling script's stack on a `Layout` event, which is how the
  // layout-thrashing analyser tells a forced layout from a rendering one.
  "disabled-by-default-devtools.timeline.stack",
  "latencyInfo",
];

export interface RunPerfAuditOptions {
  categories?: string[];
  durationMs?: number;
  format?: "summary" | "full";
  inFlight?: CaptureBytesInFlight;
  /** The session's registry. Header values are masked with it before they are cut. */
  secrets?: AuditSecrets;
  /** A `coverage_start` run is on. Coverage is one per target, and the audit's
   *  stop would end that run, so the audit takes none. */
  coverageInUse?: boolean;
}

/** The registry the audit masks page-supplied values with. */
type AuditSecrets = Parameters<typeof textCutFor>[0];

export interface RunPerfAuditResult {
  report: AuditReport;
  evidence: {
    tracePath: string;
    coveragePath?: string;
    memoryPath?: string;
  };
  durationMs: number;
  categoriesRun: AuditCategory[];
}

function clampDuration(d?: number): number {
  if (typeof d !== "number" || !Number.isFinite(d) || d <= 0) return DEFAULT_DURATION_MS;
  if (d > MAX_DURATION_MS) return MAX_DURATION_MS;
  return Math.floor(d);
}

function resolveAuditPath(workspaceRoot: string, p: string, tool: string): string {
  const resolved = resolve(workspaceRoot, p);
  if (resolved !== workspaceRoot && !resolved.startsWith(workspaceRoot + sep)) {
    throw new Error(
      `${tool}: \`path\` must resolve inside $BROWX_WORKSPACE, got "${p}". Use a path relative to the workspace root.`,
    );
  }
  assertWritableWorkspacePath(workspaceRoot, resolved, tool);
  return resolved;
}

/** Default trace filename under `<workspace>/perf/<sessionId>-audit-<ts>.json`. */
export function defaultAuditTracePath(workspaceRoot: string, sessionId: string): string {
  const safe = (sessionId || "default").replace(/[^A-Za-z0-9._-]/g, "_");
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  return join(workspaceRoot, "perf", `${safe}-audit-${ts}.json`);
}

function defaultCoveragePath(workspaceRoot: string, sessionId: string): string {
  const safe = (sessionId || "default").replace(/[^A-Za-z0-9._-]/g, "_");
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  return join(workspaceRoot, "perf", `${safe}-coverage-${ts}.json`);
}

/** The most responses one audit keeps, the most characters of URL they hold
 *  together, and the UTF-8 byte cap on each response's `mimeType` and
 *  `cacheControl` strings. The page and its servers decide all of them. */
export const AUDIT_MAX_RESPONSES = 5_000;
export const AUDIT_MAX_URL_CHARS = 16 * 1024 * 1024;
export const AUDIT_MAX_RESPONSE_FIELD_BYTES = 1_024;

/** Cap `value` to at most `maxBytes` UTF-8 bytes without splitting a surrogate
 *  pair or retaining the oversized backing string. */
export function capUtf8Bytes(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  // Every UTF-16 code unit encodes to at least 1 UTF-8 byte, so any string
  // longer than `maxBytes` code units is already over the byte cap.
  if (value.length <= maxBytes && Buffer.byteLength(value, "utf8") <= maxBytes) {
    return value;
  }
  let bytes = 0;
  let end = 0;
  for (let i = 0; i < value.length;) {
    const cp = value.codePointAt(i);
    if (cp === undefined) break;
    const step = cp > 0xffff ? 2 : 1;
    const cpBytes = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
    if (bytes + cpBytes > maxBytes) break;
    bytes += cpBytes;
    i += step;
    end = i;
  }
  return copyText(value.slice(0, end));
}

/** A response header value, masked whole and then cut to its byte cap. */
function capOptionalField(raw: unknown, cut: TextCut): string | undefined {
  if (typeof raw !== "string") return undefined;
  return capUtf8Bytes(cut.mask ? cut.mask(raw) : raw, AUDIT_MAX_RESPONSE_FIELD_BYTES);
}

interface NetworkResponseMeta {
  url: string;
  status: number;
  mimeType?: string;
  encodedDataLength?: number;
  cacheControl?: string;
}

/** Run a full performance audit on `cdp`: record a trace + coverage for
 *  `durationMs`, gather network response metadata in parallel, then
 *  compose the report. Writes the trace + coverage to workspace-rooted
 *  files for the agent's reference. */
interface CollectedAuditData {
  traceEvents: TraceEvent[];
  responses: NetworkResponseMeta[];
  /** Responses past the limits, which the analysers never see. */
  omittedResponses: number;
  jsCoverage?: JsCoverageEntry[];
  cssCoverage?: CssCoverageEntry[];
}

/** The CDP network-response listeners. `loadingFinished` carries the whole
 *  transfer size, where `responseReceived` has only the bytes so far (the headers,
 *  usually), so it replaces the size of the response with the same request id. */
function makeNetworkListeners(
  data: CollectedAuditData,
  cut: TextCut = PLAIN_CUT,
): {
  onResponseReceived: (e: unknown) => void;
  onLoadingFinished: (e: unknown) => void;
} {
  const loading = new Map<string, NetworkResponseMeta>();
  let urlChars = 0;
  return {
    onResponseReceived: (raw) => {
      const e = raw as {
        requestId: string;
        response?: {
          url?: string;
          status?: number;
          mimeType?: string;
          encodedDataLength?: number;
          headers?: Record<string, string>;
        };
      };
      const r = e?.response;
      if (!r || typeof r.url !== "string") return;
      if (
        data.responses.length >= AUDIT_MAX_RESPONSES ||
        urlChars + r.url.length > AUDIT_MAX_URL_CHARS
      ) {
        data.omittedResponses++;
        return;
      }
      urlChars += r.url.length;
      const headers = r.headers ?? {};
      const meta: NetworkResponseMeta = {
        url: r.url,
        status: r.status ?? 0,
        mimeType: capOptionalField(r.mimeType, cut),
        encodedDataLength: r.encodedDataLength,
        cacheControl: capOptionalField(headers["cache-control"] ?? headers["Cache-Control"], cut),
      };
      loading.set(e.requestId, meta);
      data.responses.push(meta);
    },
    onLoadingFinished: (raw) => {
      const e = raw as { requestId: string; encodedDataLength?: number };
      const meta = loading.get(e.requestId);
      loading.delete(e.requestId);
      if (meta && typeof e.encodedDataLength === "number") {
        meta.encodedDataLength = e.encodedDataLength;
      }
    },
  };
}

async function collectAuditDataWithLease(
  cdp: CDPSession,
  durationMs: number,
  inFlight: CaptureBytesInFlight,
  secrets: AuditSecrets = null,
  coverageInUse = false,
): Promise<{ data: CollectedAuditData; release: () => void }> {
  const trace = new PerfTracingState(inFlight, "perf_audit");
  const coverage = new CoverageTrackerState(secrets);
  const data: CollectedAuditData = { traceEvents: [], responses: [], omittedResponses: 0 };
  const net = makeNetworkListeners(data, textCutFor(secrets));
  cdp.on("Network.responseReceived", net.onResponseReceived);
  cdp.on("Network.loadingFinished", net.onLoadingFinished);
  let succeeded = false;
  try {
    await pageAnswer(cdp.send("Network.enable")).catch(() => undefined);
    await trace.start(cdp, { categories: AUDIT_TRACE_CATEGORIES });
    if (!coverageInUse) await coverage.start(cdp).catch(() => undefined);
    await new Promise<void>((res) => setTimeout(res, durationMs));
    data.traceEvents = (await trace.stop(cdp, true)).events;
    const covResult = await coverage.stop(cdp).catch(() => undefined);
    if (covResult && !covResult.notRunning) {
      data.jsCoverage = covResult.jsCoverage;
      data.cssCoverage = covResult.cssCoverage;
    }
    succeeded = true;
    return { data, release: () => trace.releaseHeld() };
  } finally {
    cdp.off("Network.responseReceived", net.onResponseReceived);
    cdp.off("Network.loadingFinished", net.onLoadingFinished);
    // Both do nothing after a stop that worked.
    await trace.closeIfRunning(cdp);
    if (!succeeded) trace.releaseHeld();
    await coverage.closeIfRunning(cdp);
  }
}

/** Run the trace + coverage + network collection window. Leaves no listener, trace
 *  or coverage behind, however it ends. Exported for tests. */
export async function collectAuditData(
  cdp: CDPSession,
  durationMs: number,
  inFlight: CaptureBytesInFlight = captureBytesInFlight,
  secrets: AuditSecrets = null,
): Promise<CollectedAuditData> {
  const { data, release } = await collectAuditDataWithLease(cdp, durationMs, inFlight, secrets);
  release();
  return data;
}

/** Write the trace + coverage evidence files (workspace-rooted) and return their
 *  resolved paths. */
function writeAuditEvidence(
  workspaceRoot: string,
  sessionId: string,
  durationMs: number,
  data: CollectedAuditData,
): { tracePath: string; coveragePath?: string } {
  const resolvedTrace = resolveAuditPath(
    workspaceRoot,
    defaultAuditTracePath(workspaceRoot, sessionId),
    "perf_audit",
  );
  const traceParent = dirname(resolvedTrace);
  // ws.sub-style: ensure parent exists under workspace.root.
  if (traceParent) ensurePrivateParent(traceParent);
  // ws.root-rooted path — resolveAuditPath guards the escape.
  writePrivateFile(
    resolvedTrace,
    JSON.stringify({
      traceEvents: data.traceEvents,
      metadata: {
        source: "browxai",
        sessionId,
        categories: AUDIT_TRACE_CATEGORIES,
        durationMs,
        eventCount: data.traceEvents.length,
        capturedAt: new Date().toISOString(),
        kind: "perf-audit",
      },
    }),
  );
  if (!data.jsCoverage || !data.cssCoverage) return { tracePath: resolvedTrace };
  const resolvedCov = resolveAuditPath(
    workspaceRoot,
    defaultCoveragePath(workspaceRoot, sessionId),
    "perf_audit",
  );
  // ws.root-rooted path — resolveAuditPath guards the escape.
  writePrivateFile(
    resolvedCov,
    JSON.stringify({
      jsCoverage: data.jsCoverage,
      cssCoverage: data.cssCoverage,
      durationMs,
      capturedAt: new Date().toISOString(),
    }),
  );
  return { tracePath: resolvedTrace, coveragePath: resolvedCov };
}

export async function runPerfAudit(
  cdp: CDPSession,
  workspaceRoot: string,
  sessionId: string,
  opts: RunPerfAuditOptions = {},
): Promise<RunPerfAuditResult> {
  const durationMs = clampDuration(opts.durationMs);
  const format = opts.format === "full" ? "full" : "summary";
  const categoriesRun = resolveCategories(opts.categories);

  const { data, release } = await collectAuditDataWithLease(
    cdp,
    durationMs,
    opts.inFlight ?? captureBytesInFlight,
    opts.secrets,
    opts.coverageInUse,
  );
  let evidencePaths: { tracePath: string; coveragePath?: string };
  try {
    evidencePaths = writeAuditEvidence(workspaceRoot, sessionId, durationMs, data);
  } finally {
    release();
  }

  const ctx: AuditContext = {
    trace: data.traceEvents,
    jsCoverage: data.jsCoverage,
    cssCoverage: data.cssCoverage,
    responses: data.responses,
  };
  const report = composeReport(ctx, categoriesRun, format);
  // Only `unused-code` reads the coverage.
  if (!data.jsCoverage && categoriesRun.includes("unused-code")) {
    report.warnings.push(
      opts.coverageInUse
        ? "`coverage_start` is running on this session, so unused code was not checked. Call `coverage_stop` first to include it."
        : "The page did not report coverage, so unused code was not checked.",
    );
  }
  if (data.omittedResponses > 0) {
    report.warnings.push(
      `${data.omittedResponses} network response(s) past the audit's limits were not checked.`,
    );
  }

  return {
    report,
    evidence: {
      tracePath: evidencePaths.tracePath,
      ...(evidencePaths.coveragePath ? { coveragePath: evidencePaths.coveragePath } : {}),
    },
    durationMs,
    categoriesRun,
  };
}
