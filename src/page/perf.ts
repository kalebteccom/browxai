// Performance tracing — capability `action` (writes a file).
//
// "This click took 4s — why?" has no diagnostic surface in browxai's read-only
// tools: a screenshot/snapshot/network slice shows *what* happened, not *why*
// it was slow. CDP `Tracing.start` / `Tracing.end` produces a chromium trace
// blob that's the same shape Lighthouse / DevTools Performance consume; this
// module wraps it as a per-session lifecycle and pairs it with a minimal
// insights extractor over the resulting JSON so the agent gets a structured
// summary (long tasks, layout shifts, render-blocking resources, LCP /
// navigation timing candidates) without having to ship a megabyte of trace
// back through the MCP channel.
//
// Lifecycle (per session):
//   - perf_start({categories?})  → enables tracing on the CDP target.
//   - perf_stop({path?})         → flushes events to a workspace-rooted file
//                                  (default `<workspace>/perf-traces/<id>-<ts>.json`),
//                                  returns the path + a tiny inline summary.
//                                  Always idempotent: a second `perf_stop`
//                                  without a matching `perf_start` returns
//                                  `notRunning:true`, not an error.
//   - perf_insights({tracePath}) → reads the trace JSON and returns
//                                  structured insights.
//
// Idempotency guarantee (invariant 6): `perf_start` while a trace is already
// running first cleanly stops the in-flight one (events discarded) before
// starting fresh, so an agent that lost track of state can always recover by
// just calling `perf_start` again. `perf_stop` is safe to call any number of
// times.

import type { CDPSession } from "playwright-core";
import { traceFlushed } from "../util/deadline.js";
import { DEFAULT_TRACE_CATEGORIES, type TraceEvent } from "./perf-trace-io.js";
import {
  MAX_CAPTURE_LIMITS_MB,
  PERF_TRACE_MAX_MB_ENV,
  captureBytesInFlight,
  captureLimitsFrom,
  mib,
  raiseHint,
  type CaptureBytesInFlight,
} from "../util/capture-limits.js";

// Public surface preserved at this path: the trace-I/O helpers and the pure
// insights extractor now live in sibling leaves (perf-trace-io.ts,
// perf-insights.ts) but every importer + colocated test still resolves them
// through `perf.js`. perf.ts itself owns only the CDP tracing lifecycle below.
export {
  DEFAULT_TRACE_CATEGORIES,
  resolvePerfTracePath,
  defaultTracePath,
  writeTraceFile,
  readTraceFile,
} from "./perf-trace-io.js";
export type { TraceEvent } from "./perf-trace-io.js";
export { extractInsights } from "./perf-insights.js";
export type { PerfInsights } from "./perf-insights.js";

/** Per-session trace state machine. One instance per SessionEntry. */
export class PerfTracingState {
  private running = false;
  private events: TraceEvent[] = [];
  /** Hook teardowns from the most recent `start`. */
  private listeners: Array<() => void> = [];
  /** Resolved-when the in-flight `Tracing.end` flushes all events. */
  private completePromise: Promise<void> | null = null;
  private completeResolve: (() => void) | null = null;
  /** Categories the current/last trace was started with — surfaced on stop. */
  private categories: string[] = [];
  private startedAt = 0;
  /** Serialized size of the events received in the current trace. */
  private bytes = 0;
  /** Set once the current trace passed its byte limit (or the daemon-wide
   *  capture budget): its events are gone. */
  private overflow: { bytes: number; limit: number; global: boolean } | null = null;

  constructor(
    private readonly inFlight: CaptureBytesInFlight = captureBytesInFlight,
    /** The tool a limit is reported by. */
    private readonly tool = "perf_stop",
  ) {}

  /** Give the held events' bytes back to the daemon-wide budget. */
  releaseHeld(): void {
    this.inFlight.release(this.bytes);
    this.bytes = 0;
  }

  /** True iff a trace is currently being collected. */
  isRunning(): boolean {
    return this.running;
  }

  /** Start tracing on `cdp`. If a trace is already running, stops it cleanly
   *  first (events discarded) — guarantees the caller never gets stuck in a
   *  "tracing already started" CDP error from a stale start. */
  async start(
    cdp: CDPSession,
    opts: { categories?: string[]; maxBytes?: number } = {},
  ): Promise<{ categories: string[]; restarted: boolean }> {
    let restarted = false;
    if (this.overflow) {
      restarted = true;
      this.dropOverflowed();
    } else if (this.running) {
      restarted = true;
      // Clean restart: stop the in-flight trace; throw away its events.
      await this.stopInternal(cdp).catch(() => undefined);
      this.releaseHeld();
      // The flush of the old trace can pass the limit; that says nothing about
      // the new one.
      this.overflow = null;
    }
    const categories =
      opts.categories && opts.categories.length > 0 ? opts.categories : DEFAULT_TRACE_CATEGORIES;
    this.events = [];
    this.categories = [...categories];
    this.startedAt = Date.now();
    this.bytes = 0;
    const maxBytes = opts.maxBytes ?? captureLimitsFrom().perfTraceBytes;

    // The page decides how many events it emits and how long its user-timing
    // names are. Each batch is measured as the JSON the trace file will hold;
    // past `maxBytes` the events are freed and Chromium is told to stop.
    const onData = (e: { value: TraceEvent[] }) => {
      if (this.overflow || !Array.isArray(e?.value)) return;
      const n = JSON.stringify(e.value).length;
      const global = this.bytes + n <= maxBytes && !this.inFlight.reserve(n);
      if (global || this.bytes + n > maxBytes) {
        this.overflow = {
          bytes: this.bytes + n,
          limit: global ? this.inFlight.max : maxBytes,
          global,
        };
        this.events = [];
        this.releaseHeld();
        void cdp.send("Tracing.end").catch(() => undefined);
        return;
      }
      this.bytes += n;
      for (const ev of e.value) this.events.push(ev);
    };
    const onComplete = () => {
      if (this.completeResolve) this.completeResolve();
    };
    cdp.on("Tracing.dataCollected", onData);
    cdp.on("Tracing.tracingComplete", onComplete);
    this.listeners = [
      () => cdp.off("Tracing.dataCollected", onData),
      () => cdp.off("Tracing.tracingComplete", onComplete),
    ];

    // Tracing.start with traceConfig — pass `includedCategories` for fine
    // control. CDP also accepts a comma-separated `categories` string for
    // legacy; the typed `traceConfig` is the supported shape.
    try {
      await cdp.send("Tracing.start", {
        transferMode: "ReportEvents",
        traceConfig: {
          recordMode: "recordContinuously",
          includedCategories: [...categories],
        },
      });
    } catch (err) {
      // No trace runs, so no stop would take the listeners off.
      this.dropListeners();
      throw err;
    }
    this.running = true;
    return { categories: [...categories], restarted };
  }

  /** Stop tracing and return the buffered events. Safe to call when no trace
   *  is running — returns `notRunning:true` with an empty event list. With
   *  `keepHeld` the events stay counted until the caller calls `releaseHeld`. */
  async stop(
    cdp: CDPSession,
    keepHeld = false,
  ): Promise<{
    notRunning?: true;
    events: TraceEvent[];
    categories: string[];
    durationMs: number;
  }> {
    this.refuseOverflowed();
    if (!this.running) {
      return { notRunning: true, events: [], categories: [...this.categories], durationMs: 0 };
    }
    const durationMs = Date.now() - this.startedAt;
    await this.stopInternal(cdp);
    // Chromium sends most of a trace's events after `Tracing.end`, so the
    // limit is usually passed during the flush.
    this.refuseOverflowed();
    const evts = this.events;
    this.events = [];
    // The caller writes them out and drops them.
    if (!keepHeld) this.releaseHeld();
    return { events: evts, categories: [...this.categories], durationMs };
  }

  /** Force-clean teardown for session close paths. Tolerates double calls. */
  async closeIfRunning(cdp: CDPSession): Promise<void> {
    if (this.overflow) {
      this.dropOverflowed();
      return;
    }
    if (!this.running) return;
    await this.stopInternal(cdp).catch(() => undefined);
    this.events = [];
    this.releaseHeld();
    this.overflow = null;
  }

  /** Test introspection: events held for the current trace. */
  heldEvents(): number {
    return this.events.length;
  }

  /** Throw the reason, once, when the trace passed its limit. */
  private refuseOverflowed(): void {
    if (!this.overflow) return;
    const { limit, global } = this.overflow;
    const seconds = Math.round((Date.now() - this.startedAt) / 1000);
    this.dropOverflowed();
    throw new Error(
      global
        ? `${this.tool}: heap snapshots and traces running in this server together passed ${mib(limit)} after about ${seconds}s, so the trace was discarded and nothing was written. Try again when the other captures finish.`
        : `${this.tool}: the trace passed the ${mib(limit)} limit after about ${seconds}s and was discarded, nothing was written. ` +
            `Trace a shorter window${this.tool === "perf_stop" ? " or fewer categories" : ""}. ${raiseHint(PERF_TRACE_MAX_MB_ENV, MAX_CAPTURE_LIMITS_MB.perfTrace)}`,
    );
  }

  private dropListeners(): void {
    for (const off of this.listeners) {
      try {
        off();
      } catch {
        /* listener removal is best-effort */
      }
    }
    this.listeners = [];
  }

  /** Forget a trace that passed its limit. `Tracing.end` was already sent
   *  when it did, so only the listeners and the state are cleared. */
  private dropOverflowed(): void {
    this.dropListeners();
    this.events = [];
    this.overflow = null;
    this.running = false;
  }

  /** Internal stop: send `Tracing.end`, wait for the `tracingComplete` flush,
   *  detach listeners. Guarantees `running=false` even on errors so the
   *  next start always works. */
  private async stopInternal(cdp: CDPSession): Promise<void> {
    this.completePromise = new Promise((res) => {
      this.completeResolve = res;
    });
    try {
      await cdp.send("Tracing.end").catch(() => undefined);
      // Bounded wait: the `tracingComplete` flush is normally near-instant
      // but a runaway target shouldn't deadlock us.
      await traceFlushed(this.completePromise);
    } finally {
      this.dropListeners();
      this.completePromise = null;
      this.completeResolve = null;
      this.running = false;
    }
  }
}
