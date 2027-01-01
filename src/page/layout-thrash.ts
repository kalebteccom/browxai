// Layout-thrash trace — capability `read`. Focused CDP trace just for
// forced-synchronous-layout + layout-shift events, with origin-of-event
// stacks aggregated so the agent sees "this rAF loop is causing 200 forced
// layouts" at a glance instead of paging through a 100MB chromium trace.
//
// Pattern mirrors `src/page/perf.ts` (same `Tracing.dataCollected` →
// `Tracing.tracingComplete` flush flow) but the lifecycle is one-shot —
// caller doesn't manage state, this function arms + waits + parses + writes
// in one go.
//
// CDP `stackTrace` is populated on relevant trace events when DevTools is
// attached. We pick the topmost frame as `originatingStack` for the
// aggregation — that's the function name + url:line:col the agent acts on.

import type { CDPSession } from "playwright-core";
import { dirname, join, resolve, sep } from "node:path";
import { PerfTracingState, type TraceEvent } from "./perf.js";
import { captureBytesInFlight, type CaptureBytesInFlight } from "../util/capture-limits.js";
import { ensurePrivateParent, writePrivateFile } from "../util/private-write.js";
import { redactKnownSecrets } from "../util/secret-patterns.js";
import type { SecretRegistry } from "../util/secrets.js";
import { assertWritableWorkspacePath } from "../util/workspace.js";

/** Default categories for the focused trace — same set DevTools uses when
 *  it highlights "Forced Reflow" + "Layout Shift" lanes. */
export const LAYOUT_THRASH_CATEGORIES = [
  "devtools.timeline",
  "disabled-by-default-devtools.timeline",
  "blink.user_timing",
];

/** Per-origin aggregate: how many events fired from this call-stack + total
 *  cumulative time, plus a top-N representative origin string. */
export interface LayoutThrashOrigin {
  /** Topmost frame: `${functionName}@${url}:${lineNumber}:${columnNumber}` —
   *  or `"<anonymous>"` if no stack was attached. */
  originatingStack: string;
  count: number;
  totalDurationMs: number;
}

export interface LayoutThrashResult {
  forcedLayoutsCount: number;
  layoutShiftsCount: number;
  /** Sorted by count desc. Capped at 50. */
  eventsByOrigin: LayoutThrashOrigin[];
  /** Workspace-rooted path the trace was written to. */
  tracePath: string;
  durationMs: number;
}

export interface LayoutThrashOptions {
  durationMs?: number;
  inFlight?: CaptureBytesInFlight;
  /** Optional session secrets registry used to mask trace JSON before writing to disk. */
  secrets?: SecretRegistry | null;
}

const DEFAULT_DURATION_MS = 5_000;
const MAX_DURATION_MS = 30_000;
const MAX_ORIGINS = 50;
// Narrow `sk-` to avoid matching common trace words (`task-`, `mask-`, `disk-`,
// `desk-`); no lookbehind so JSON-escaped prefixes like `foo\nsk-ant-...` match.
// `sk-proj-` is covered by the `sk-[A-Za-z0-9_-]{32}` branch.
const BUILTIN_TOKEN_PREFIX_RE =
  /cf[ua]t_|sk-(?:ant-[A-Za-z0-9_-]{20}|[A-Za-z0-9_-]{32})|github_pat_|gh[pousr]_|xox[abprs]-|AKIA/;

/** Redact built-in high-confidence token patterns inside decoded JSON strings
 *  and object keys (using `Object.fromEntries` so `__proto__` stays an own data
 *  property). Fast-paths unchanged JSON without parsing. */
function redactTraceJson(json: string): string {
  if (!BUILTIN_TOKEN_PREFIX_RE.test(json)) return json;
  let changed = false;
  const parsed: unknown = JSON.parse(json, (_key, v: unknown) => {
    if (typeof v === "string") {
      const next = redactKnownSecrets(v);
      if (next !== v) changed = true;
      return next;
    }
    if (!v || typeof v !== "object" || Array.isArray(v)) return v;
    const obj = v as Record<string, unknown>;
    const keys = Object.keys(obj);
    let keyChanged = false;
    const mapped = keys.map((k): [string, unknown] => {
      const next = redactKnownSecrets(k);
      if (next !== k) keyChanged = true;
      return [next, obj[k]];
    });
    if (!keyChanged) return v;
    changed = true;
    return Object.fromEntries(mapped);
  });
  return changed ? JSON.stringify(parsed) : json;
}

/** Workspace-rooted path helper — same shape as `resolvePerfTracePath`. */
function resolveLayoutThrashPath(workspaceRoot: string, p: string, tool: string): string {
  const resolved = resolve(workspaceRoot, p);
  if (resolved !== workspaceRoot && !resolved.startsWith(workspaceRoot + sep)) {
    throw new Error(
      `${tool}: \`path\` must resolve inside $BROWX_WORKSPACE, got "${p}". Use a path relative to the workspace root.`,
    );
  }
  assertWritableWorkspacePath(workspaceRoot, resolved, tool);
  return resolved;
}

/** Default trace filename under `<workspace>/perf/<sessionId>-layout-thrash-<ts>.json`. */
export function defaultLayoutThrashPath(workspaceRoot: string, sessionId: string): string {
  const safe = (sessionId || "default").replace(/[^A-Za-z0-9._-]/g, "_");
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  return join(workspaceRoot, "perf", `${safe}-layout-thrash-${ts}.json`);
}

/** Run a focused layout-thrash trace. Records for `durationMs`, holds the
 *  global capture budget through JSON serialization and disk write, and
 *  returns the aggregated finding. */
export async function runLayoutThrashTrace(
  cdp: CDPSession,
  workspaceRoot: string,
  sessionId: string,
  opts: LayoutThrashOptions = {},
): Promise<LayoutThrashResult> {
  const durationMs = clampDuration(opts.durationMs);
  const trace = new PerfTracingState(opts.inFlight ?? captureBytesInFlight, "layout_thrash_trace");
  try {
    await trace.start(cdp, { categories: LAYOUT_THRASH_CATEGORIES });
    await new Promise<void>((res) => setTimeout(res, durationMs));
    const events = (await trace.stop(cdp, true)).events;

    // Write the raw trace events file (workspace-rooted) so the agent can
    // re-open it in the DevTools Performance panel if desired.
    const tracePath = defaultLayoutThrashPath(workspaceRoot, sessionId);
    const resolved = resolveLayoutThrashPath(workspaceRoot, tracePath, "layout_thrash_trace");
    const parent = dirname(resolved);
    // ws.sub-style: ensure parent exists under workspace.root (mode 0700).
    if (parent) ensurePrivateParent(parent);
    const rawPayload = {
      traceEvents: events,
      metadata: {
        source: "browxai",
        sessionId,
        categories: LAYOUT_THRASH_CATEGORIES,
        durationMs,
        eventCount: events.length,
        capturedAt: new Date().toISOString(),
        kind: "layout-thrash",
      },
    };
    const maskedPayload = opts.secrets ? opts.secrets.applyMaskDeep(rawPayload) : rawPayload;
    const traceJson = redactTraceJson(JSON.stringify(maskedPayload));
    // ws.root-rooted path: see resolveLayoutThrashPath above for the guard.
    writePrivateFile(resolved, traceJson);

    const agg = aggregateLayoutThrash(maskedPayload.traceEvents);
    return {
      forcedLayoutsCount: agg.forcedLayoutsCount,
      layoutShiftsCount: agg.layoutShiftsCount,
      eventsByOrigin: agg.eventsByOrigin.map((o) => ({
        ...o,
        originatingStack: redactKnownSecrets(o.originatingStack),
      })),
      tracePath: resolved,
      durationMs,
    };
  } finally {
    await trace.closeIfRunning(cdp).catch(() => undefined);
    trace.releaseHeld();
  }
}

function clampDuration(d?: number): number {
  if (typeof d !== "number" || !Number.isFinite(d) || d <= 0) return DEFAULT_DURATION_MS;
  if (d > MAX_DURATION_MS) return MAX_DURATION_MS;
  return Math.floor(d);
}

/** Aggregate trace events into the result shape. Pure — exported for unit
 *  tests against synthetic fixture event blobs. */
const RECALC_NAMES = new Set(["UpdateLayoutTree", "Recalc Style", "RecalculateStyles"]);

/** Classify a trace event for the thrash aggregation: a forced/sync layout, a
 *  layout shift, or a recalc — `relevant` is true when it should be bucketed by
 *  origin. Returns null for non-object / unnamed events. */
function classifyLayoutEvent(
  e: TraceEvent,
): { forced: boolean; shift: boolean; relevant: boolean } | null {
  if (!e || typeof e !== "object") return null;
  const name = typeof e.name === "string" ? e.name : "";
  if (!name) return null;
  const forced = (name === "Layout" && hasForcedFlag(e)) || name === "ForcedSyncLayout";
  const shift = name === "LayoutShift";
  const recalc = RECALC_NAMES.has(name);
  return { forced, shift, relevant: forced || shift || recalc };
}

export function aggregateLayoutThrash(events: TraceEvent[]): {
  forcedLayoutsCount: number;
  layoutShiftsCount: number;
  eventsByOrigin: LayoutThrashOrigin[];
} {
  let forcedLayoutsCount = 0;
  let layoutShiftsCount = 0;
  const byOrigin = new Map<string, { count: number; totalDurationMs: number }>();
  for (const e of events) {
    const k = classifyLayoutEvent(e);
    if (!k) continue;
    if (k.shift) layoutShiftsCount++;
    if (k.forced) forcedLayoutsCount++;
    if (!k.relevant) continue;
    const dur = typeof e.dur === "number" ? e.dur / 1000 : 0;
    const stack = extractOriginStack(e);
    const slot = byOrigin.get(stack);
    if (slot) {
      slot.count++;
      slot.totalDurationMs += dur;
    } else {
      byOrigin.set(stack, { count: 1, totalDurationMs: dur });
    }
  }
  const eventsByOrigin: LayoutThrashOrigin[] = [];
  for (const [originatingStack, { count, totalDurationMs }] of byOrigin) {
    eventsByOrigin.push({ originatingStack, count, totalDurationMs });
  }
  eventsByOrigin.sort((a, b) => b.count - a.count);
  return {
    forcedLayoutsCount,
    layoutShiftsCount,
    eventsByOrigin: eventsByOrigin.slice(0, MAX_ORIGINS),
  };
}

/** A `Layout` event is "forced sync" when chromium tags it with
 *  `args.beginData.frame` indicating a JS-driven layout pass. The reliable
 *  signal in the headless trace stream is the event itself — chromium emits
 *  `Layout` events on every forced/synchronous layout flush during the
 *  recording window. Initial page-load layouts also count; the aggregation
 *  by originating stack distinguishes one from the other.
 *
 *  Optimistic note: when DevTools is attached chromium DOES sometimes
 *  populate `args.data.stackTrace` on the event — we still prefer the
 *  flagged path when present, since it lets us split per-callsite. The
 *  bare-event fallback ensures the count surfaces even without stacks. */
function hasForcedFlag(e: TraceEvent): boolean {
  // `Layout` with a `beginData.frame` is a real layout flush — chromium
  // emits these on every synchronous layout it does during the recording
  // window. Treat any Layout event with begin/end data as a forced layout
  // for the count. The aggregation by originating stack handles
  // distinguishing per-origin contribution.
  const args = e.args as
    { beginData?: Record<string, unknown>; data?: Record<string, unknown> } | undefined;
  if (!args) return false;
  if (args.beginData && typeof args.beginData === "object") return true;
  const data = args.data ?? {};
  if (Array.isArray(data.stackTrace) && (data.stackTrace as unknown[]).length > 0) return true;
  return false;
}

/** Get the topmost stack frame as a stable origin string. Returns
 *  `"<anonymous>"` when no stack is available. */
function extractOriginStack(e: TraceEvent): string {
  const args = e.args as
    { data?: Record<string, unknown>; beginData?: Record<string, unknown> } | undefined;
  if (!args) return "<anonymous>";
  const data = args.data ?? args.beginData ?? {};
  const stack = data.stackTrace as Array<Record<string, unknown>> | undefined;
  if (!Array.isArray(stack) || stack.length === 0) return "<anonymous>";
  const top = stack[0];
  if (!top) return "<anonymous>";
  const fn =
    typeof top.functionName === "string" && top.functionName ? top.functionName : "<anonymous>";
  const url = typeof top.url === "string" ? top.url : "";
  const line = typeof top.lineNumber === "number" ? top.lineNumber : 0;
  const col = typeof top.columnNumber === "number" ? top.columnNumber : 0;
  if (!url) return fn;
  return `${fn}@${url}:${line}:${col}`;
}
