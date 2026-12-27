// timed observation window with no driving action.
//
// `ActionResult`'s structure diff is endpoint-only (pre vs post) — a *transient*
// element that appears AND disappears inside the window is invisible to it.
// `watch` samples the top-level regions across the window, so double-fire /
// missing-broadcast / flash-of-content classes are caught: each region gets
// `appearedAtMs` and `disappearedAtMs` (null = still present at the end).
//
// Console / network / WS are time-stamped buffers already — sliced over the
// same window.

import { textCutFor } from "../util/frame-cap.js";
import { walk } from "./a11y.js";
import type { WsFrame } from "./network.js";
import type { WindowNetwork } from "./network-window.js";
import type { ActionContext } from "./actionresult.js";

/** Roles that signal a page-level transient/notification surface. */
const WATCHED_ROLES = new Set([
  "dialog",
  "alertdialog",
  "alert",
  "status",
  "banner",
  "tooltip",
  "log",
  "marquee",
  "timer",
]);

export interface WatchedRegion {
  role: string;
  name?: string;
  ref: string;
  appearedAtMs: number;
  /** ms offset when it vanished, or null if still present at window end. */
  disappearedAtMs: number | null;
}

export interface WatchResult {
  durationMs: number;
  samples: number;
  regions: WatchedRegion[];
  console: { errors: string[]; warnings: number; pageErrors: string[] };
  network: Omit<WindowNetwork, "mutations">;
  wsFrames: WsFrame[];
}

const MAX_DURATION_MS = 60_000;
const DEFAULT_SAMPLE_MS = 250;

interface SeenRegion {
  role: string;
  name?: string;
  firstMs: number;
  lastMs: number;
}

function clampWatchOptions(opts: { durationMs: number; sampleMs?: number }): {
  durationMs: number;
  sampleMs: number;
} {
  const rawDuration = Number.isFinite(opts.durationMs) ? opts.durationMs : 1;
  const durationMs = Math.min(Math.max(rawDuration, 1), MAX_DURATION_MS);
  const rawSample =
    opts.sampleMs !== undefined && Number.isFinite(opts.sampleMs)
      ? opts.sampleMs
      : DEFAULT_SAMPLE_MS;
  return { durationMs, sampleMs: Math.max(rawSample, 50) };
}

async function sampleOnce(
  ctx: ActionContext,
  seen: Map<string, SeenRegion>,
  tStart: number,
): Promise<boolean> {
  const tree = await ctx.refs
    .sample(() => ctx.snapshot.a11yTree(ctx.refs, ctx.testAttributes, textCutFor(ctx.secrets)))
    .catch(() => null);
  if (!tree) return false;
  const nowMs = Date.now() - tStart;
  for (const { node } of walk(tree)) {
    if (!WATCHED_ROLES.has(node.role)) continue;
    const rec = seen.get(node.ref);
    if (rec) {
      rec.lastMs = nowMs;
    } else {
      seen.set(node.ref, { role: node.role, name: node.name, firstMs: nowMs, lastMs: nowMs });
    }
  }
  return true;
}

async function runWatchLoop(
  ctx: ActionContext,
  durationMs: number,
  sampleMs: number,
  tStart: number,
): Promise<{ seen: Map<string, SeenRegion>; samples: number; endMs: number }> {
  const seen = new Map<string, SeenRegion>();
  let samples = 0;
  if (await sampleOnce(ctx, seen, tStart)) samples++;
  // bound: loop terminates once elapsed time reaches durationMs (capped at MAX_DURATION_MS).
  for (;;) {
    const remaining = durationMs - (Date.now() - tStart);
    if (remaining <= 0) break;
    await new Promise((r) => setTimeout(r, Math.min(sampleMs, remaining)));
    if (await sampleOnce(ctx, seen, tStart)) samples++;
  }
  return { seen, samples, endMs: Date.now() - tStart };
}

function buildWatchedRegions(
  seen: Map<string, SeenRegion>,
  endMs: number,
  sampleMs: number,
): WatchedRegion[] {
  // A region "disappeared" if its last sighting was more than ~1.5 sample
  // intervals before the final sample (i.e. it wasn't in the last sample).
  const staleCut = endMs - sampleMs * 1.5;
  const regions: WatchedRegion[] = [];
  for (const [ref, r] of seen.entries()) {
    regions.push({
      role: r.role,
      name: r.name,
      ref,
      appearedAtMs: r.firstMs,
      disappearedAtMs: r.lastMs < staleCut ? r.lastMs : null,
    });
  }
  return regions;
}

export async function watchWindow(
  ctx: ActionContext,
  opts: { durationMs: number; sampleMs?: number },
): Promise<WatchResult> {
  const { durationMs, sampleMs } = clampWatchOptions(opts);
  const tStart = Date.now();

  // Thread the session's secrets registry (when capability `secrets` is
  // active and the registry exists on the action context) so the network
  // tap's literal-value sanitisation runs over URLs / mutation
  // responseShape keys during the watch window.
  // The per-action network tap comes from the engine's substrate:
  // chromium uses the CDP NetworkTap; firefox/webkit use the Playwright context-event
  // tap. Same close shape on every engine, so the watch result is engine-blind.
  const net = ctx.network ? ctx.network.openActionTap() : null;
  let tapOpen = false;
  let network: Omit<WindowNetwork, "mutations"> = {
    summary: { total: 0, byType: {}, failed: 0 },
    requests: [],
  };
  let seen = new Map<string, SeenRegion>();
  let samples = 0;
  let endMs = 0;
  try {
    if (net) {
      await net.open();
      tapOpen = true;
    }
    ({ seen, samples, endMs } = await runWatchLoop(ctx, durationMs, sampleMs, tStart));
    if (net && tapOpen) {
      tapOpen = false;
      network = await net.close();
    }
  } finally {
    if (net && tapOpen) {
      await net.close().catch(() => undefined);
    }
  }

  return {
    durationMs,
    samples,
    regions: buildWatchedRegions(seen, endMs, sampleMs),
    console: {
      errors: ctx.console.errorsSince(tStart),
      warnings: ctx.console.warningCountSince(tStart),
      pageErrors: ctx.console.pageErrorsSince(tStart),
    },
    network: {
      summary: network.summary,
      requests: network.requests,
      ...(network.dropped ? { dropped: network.dropped } : {}),
    },
    wsFrames: ctx.ws ? ctx.ws.since(tStart, 100) : [],
  };
}
