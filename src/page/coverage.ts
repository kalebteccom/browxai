// Coverage — capability split: `coverage_start` is `action` (arms CDP state
// on the target); `coverage_stop` is `read` (pure stop + parse, no file
// written, no further mutation past releasing the in-flight state).
//
// "Half of this CSS file is dead — which selectors?" + "We ship 200KB of JS
// but boot only uses 30KB — what's unused?" have no diagnostic surface in
// the existing perf primitives (`perf_audit` consumes coverage *output*; the
// production of that output is here). Wraps two CDP primitives in lockstep:
//
//   - `Profiler.startPreciseCoverage`     — per-script byte-level use counts.
//   - `CSS.startRuleUsageTracking`        — per-stylesheet rule-level use
//                                            counts (which selectors fired).
//
// Lifecycle:
//   - coverage_start({session?})  → enables both trackers on this session's
//                                   CDP target. Idempotent restart: a fresh
//                                   `coverage_start` while one is already
//                                   running cleanly stops the in-flight pair
//                                   and starts new.
//   - coverage_stop({session?})   → stops both trackers, fetches the buffered
//                                   results (Profiler.takePreciseCoverage +
//                                   CSS.takeCoverageDelta), parses into the
//                                   structured shape the agent reads, and
//                                   surfaces it. Composes inside `perf_audit`
//                                   when the audit window spans them.
//
// Both shapes are surfaced as `usagePercent` so the agent can scan a table
// of "delete me first" candidates without bringing a calculator. JS scripts
// with `usagePercent < 100` and CSS files with `usagePercent < 100` indicate
// dead code. The audit's `unused-code` category uses a 30% floor (anything
// below that is "obviously dead, fix first").

import type { CDPSession } from "playwright-core";
import { DeadlineError, teardownCall, withDeadline } from "../util/deadline.js";
import { redactUrlForLog } from "../util/url-sanitizer.js";
import { capMasked, clipMasked, PLAIN_CUT, textCutFor, type TextCut } from "../util/frame-cap.js";

/** Per-script JS coverage entry — one per Script URL the profiler observed. */
export interface JsCoverageEntry {
  url: string;
  totalBytes: number;
  usedBytes: number;
  /** 0-100. `totalBytes:0` is reported as `usagePercent:100` (no code → no
   *  dead code). */
  usagePercent: number;
  /** Optional list of dead byte ranges (only emitted when small enough to
   *  surface — top 50 ranges per script). */
  deadRanges?: Array<{ start: number; end: number }>;
}

/** Per-stylesheet CSS coverage entry — one per <style>/<link rel=stylesheet>
 *  the page used. */
export interface CssCoverageEntry {
  url: string;
  totalBytes: number;
  usedBytes: number;
  /** Approximate count derived from used-rule ranges. */
  usedRules: number;
  /** Same approximation against total ranges. */
  totalRules: number;
  /** 0-100. */
  usagePercent: number;
  /** Dead-rule byte ranges (top 50 per stylesheet). */
  deadRules?: Array<{ start: number; end: number }>;
}

/** Result of `coverage_stop` — the parsed report. */
export interface CoverageStopResult {
  jsCoverage: JsCoverageEntry[];
  cssCoverage: CssCoverageEntry[];
  durationMs: number;
  /** Number of JS coverage entries omitted past `MAX_COVERAGE_ENTRIES`. */
  jsTruncated?: number;
  /** Number of CSS coverage entries omitted past `MAX_COVERAGE_ENTRIES`. */
  cssTruncated?: number;
}

/** CDP Profiler.takePreciseCoverage response shape (only the fields we touch). */
interface CdpScriptCoverage {
  url?: string;
  functions?: Array<{
    functionName?: string;
    isBlockCoverage?: boolean;
    ranges?: Array<{ startOffset: number; endOffset: number; count: number }>;
  }>;
}

/** CDP CSS.takeCoverageDelta response shape. */
interface CdpRuleUsage {
  styleSheetId: string;
  startOffset: number;
  endOffset: number;
  used: boolean;
}
interface CdpStyleSheetHeader {
  styleSheetId: string;
  sourceURL?: string;
  length?: number;
}

const MAX_DEAD_RANGES_PER_SCRIPT = 50;

/** Max live `CSS.styleSheetAdded` headers kept in memory per session. */
export const MAX_CSS_HEADERS = 10_000;

/** Max JS or CSS entries returned by `coverage_stop`. */
export const MAX_COVERAGE_ENTRIES = 2_000;

/** Max characters kept for a single coverage script/stylesheet URL. */
export const MAX_COVERAGE_URL_CHARS = 8 * 1024;

/** The registry a coverage tracker masks URLs with. */
type CoverageSecrets = Parameters<typeof textCutFor>[0];

/** Mask, cap and redact a page-controlled script/stylesheet URL before storing
 *  or returning it, while preserving hashed static bundle filenames. The
 *  registered-value mask runs before each cut, so a value that crosses the cap
 *  never leaves its head in the URL. */
function sanitizeCoverageUrl(raw: string, cut: TextCut = PLAIN_CUT): string {
  const capped = capMasked(raw, MAX_COVERAGE_URL_CHARS, cut.mask, cut.slack).payload;
  const redacted = redactUrlForLog(capped, { preserveAssetFilename: true });
  return clipMasked(redacted, MAX_COVERAGE_URL_CHARS, cut.mask);
}

/** How long the page may take to answer one coverage command. A page stuck in a loop
 *  never answers. */
export const COVERAGE_ANSWER_MS = 10_000;

/** The page's answer, or a `DeadlineError` after `COVERAGE_ANSWER_MS`. */
export function pageAnswer<T>(answer: Promise<T>): Promise<T> {
  return withDeadline(answer, COVERAGE_ANSWER_MS, "coverage");
}

/** Per-session coverage tracker. One instance per SessionEntry; the
 *  underlying CDP coverage is per-target. */
export class CoverageTrackerState {
  /** `secrets` is the session's registry. It is read on each use, so a value
   *  registered after the tracker was built is masked too. */
  constructor(private readonly secrets: CoverageSecrets = null) {}

  private running = false;
  private startedAt = 0;
  /** Snapshot of `getAllStyleSheets()` taken at `start` so `stop` can map
   *  styleSheetId → URL + total length without a second CDP roundtrip. */
  private cssHeaders: Map<string, CdpStyleSheetHeader> = new Map();
  /** CSS.styleSheetAdded event handler — kept for cleanup. */
  private onStyleSheetAdded: ((e: { header: CdpStyleSheetHeader }) => void) | null = null;
  /** CSS.styleSheetRemoved event handler; keeps the header map bounded on dynamic pages. */
  private onStyleSheetRemoved: ((e: { styleSheetId?: string }) => void) | null = null;

  isRunning(): boolean {
    return this.running;
  }

  /** Number of tracked stylesheet headers (exposed for bounded-resource tests). */
  trackedStyleSheetCount(): number {
    return this.cssHeaders.size;
  }

  /** Start both Profiler + CSS coverage on `cdp`. Returns `{restarted}` —
   *  if an instance was already running, it is cleanly stopped (results
   *  discarded) and a fresh one begins. */
  async start(cdp: CDPSession): Promise<{ startedAt: number; restarted: boolean }> {
    let restarted = false;
    if (this.running) {
      restarted = true;
      await this.stopInternal(cdp).catch(() => undefined);
    }
    this.cssHeaders = new Map();
    try {
      await this.arm(cdp);
    } catch (err) {
      // Not running, so no stop would end the JS coverage or take the listener off.
      await this.stopInternal(cdp);
      throw err;
    }
    this.running = true;
    this.startedAt = Date.now();
    return { startedAt: this.startedAt, restarted };
  }

  /** Turn both trackers on. A command the page refuses or leaves unanswered throws,
   *  except the enables: those fail when the domain is already on. */
  private async arm(cdp: CDPSession): Promise<void> {
    const enable = (domain: "Profiler" | "DOM" | "CSS"): Promise<unknown> =>
      pageAnswer(cdp.send(`${domain}.enable`)).catch((err: unknown) => {
        if (err instanceof DeadlineError) throw err;
      });
    // `detailed:true` gives us per-function block ranges (we use them to compute
    // used bytes); other params keep CPU profiling off — we just want coverage.
    await enable("Profiler");
    await pageAnswer(
      cdp.send("Profiler.startPreciseCoverage", {
        callCount: false,
        detailed: true,
        allowTriggeredUpdates: false,
      }),
    );
    const onAdded = (e: { header: CdpStyleSheetHeader }) => {
      const id = e?.header?.styleSheetId;
      if (!id) return;
      if (this.cssHeaders.size >= MAX_CSS_HEADERS && !this.cssHeaders.has(id)) return;
      const sourceURL =
        typeof e.header.sourceURL === "string"
          ? sanitizeCoverageUrl(e.header.sourceURL, textCutFor(this.secrets))
          : undefined;
      const length = typeof e.header.length === "number" ? e.header.length : undefined;
      this.cssHeaders.set(id, {
        styleSheetId: id,
        ...(sourceURL !== undefined ? { sourceURL } : {}),
        ...(length !== undefined ? { length } : {}),
      });
    };
    const onRemoved = (e: { styleSheetId?: string }) => {
      if (e?.styleSheetId) this.cssHeaders.delete(e.styleSheetId);
    };
    cdp.on("CSS.styleSheetAdded", onAdded);
    cdp.on("CSS.styleSheetRemoved", onRemoved);
    this.onStyleSheetAdded = onAdded;
    this.onStyleSheetRemoved = onRemoved;
    // CSS rule usage. The styleSheetAdded events carry the URL + length mapping
    // for styleSheetId; calling `CSS.getStyleSheetText` per id would be slow.
    // `CSS.enable` reports the sheets already on the page before it answers, so
    // the listeners are on first.
    await enable("DOM");
    await enable("CSS");
    await pageAnswer(cdp.send("CSS.startRuleUsageTracking"));
  }

  /** Stop both trackers, fetch + parse the results. Safe to call when no
   *  coverage is running — returns an empty report with `notRunning:true`. Throws
   *  when the page does not answer in time; the run is over then too. */
  async stop(cdp: CDPSession): Promise<CoverageStopResult & { notRunning?: true }> {
    if (!this.running) {
      return { jsCoverage: [], cssCoverage: [], durationMs: 0, notRunning: true };
    }
    const durationMs = Date.now() - this.startedAt;
    let jsRaw: { result?: CdpScriptCoverage[] } = {};
    let cssRaw: { ruleUsage?: CdpRuleUsage[] } = {};
    const headers = this.cssHeaders;
    const emptyOnRefusal = (err: unknown): Record<string, never> => {
      if (err instanceof DeadlineError) throw err;
      return {};
    };
    try {
      jsRaw = await pageAnswer(cdp.send("Profiler.takePreciseCoverage")).catch(emptyOnRefusal);
      cssRaw = await pageAnswer(cdp.send("CSS.stopRuleUsageTracking")).catch(emptyOnRefusal);
    } finally {
      await this.stopInternal(cdp);
    }
    const cut = textCutFor(this.secrets);
    const jsParsed = parseJsCoverageCapped(jsRaw.result ?? [], cut);
    const cssParsed = parseCssCoverageCapped(cssRaw.ruleUsage ?? [], headers, cut);
    return {
      jsCoverage: jsParsed.entries,
      cssCoverage: cssParsed.entries,
      durationMs,
      ...(jsParsed.truncated > 0 ? { jsTruncated: jsParsed.truncated } : {}),
      ...(cssParsed.truncated > 0 ? { cssTruncated: cssParsed.truncated } : {}),
    };
  }

  /** Force-clean teardown for session close. */
  async closeIfRunning(cdp: CDPSession): Promise<void> {
    if (!this.running) return;
    await this.stopInternal(cdp).catch(() => undefined);
  }

  private async stopInternal(cdp: CDPSession): Promise<void> {
    // `CSS.enable` reports only sheets it has not reported since the domain went
    // on, so it goes off here and the next run gets every sheet again.
    await Promise.allSettled([
      teardownCall(cdp.send("CSS.disable")),
      teardownCall(cdp.send("Profiler.stopPreciseCoverage")),
    ]);
    if (this.onStyleSheetAdded) {
      try {
        cdp.off("CSS.styleSheetAdded", this.onStyleSheetAdded);
      } catch {
        /* best-effort */
      }
      this.onStyleSheetAdded = null;
    }
    if (this.onStyleSheetRemoved) {
      try {
        cdp.off("CSS.styleSheetRemoved", this.onStyleSheetRemoved);
      } catch {
        /* best-effort */
      }
      this.onStyleSheetRemoved = null;
    }
    // One entry per stylesheet the page added, of no use once the run ends.
    this.cssHeaders = new Map();
    this.running = false;
  }
}

/** Parse the `Profiler.takePreciseCoverage` result into per-script entries.
 *  Exported for unit tests against a synthetic CDP payload.
 *
 *  V8 coverage shape: each script has multiple `functions` entries. The
 *  first is the synthetic "outer" anonymous wrapper covering the whole
 *  script — its count is the script-level execution counter and tells us
 *  nothing about which bytes ran. The remaining entries are real functions
 *  (or block-coverage subranges within them). The way DevTools' Coverage
 *  panel computes "used":
 *    - For each function, if its first (root) range has count:0, the entire
 *      function body is dead.
 *    - Otherwise, the function ran; if `isBlockCoverage:true`, sub-ranges
 *      with count:0 are dead blocks within the live function.
 *  We follow the same algorithm: aggregate per-function dead ranges, then
 *  total used = script length - sum of dead ranges. */
/** The script's total byte span = the largest `endOffset` across all ranges. */
function scriptTotalSpan(s: CdpScriptCoverage): number {
  let total = 0;
  for (const fn of s.functions ?? []) {
    for (const r of fn.ranges ?? []) {
      if (typeof r.endOffset === "number" && r.endOffset > total) total = r.endOffset;
    }
  }
  return total;
}

/** Collect dead (count:0) byte ranges. The first range in each `ranges[]` is the
 *  function body; subsequent ranges are sub-blocks (when isBlockCoverage:true). */
function collectDeadRanges(s: CdpScriptCoverage): Array<[number, number]> {
  const deadRanges: Array<[number, number]> = [];
  for (const fn of s.functions ?? []) {
    const ranges = fn.ranges ?? [];
    if (ranges.length === 0) continue;
    const root = ranges[0]!;
    if (typeof root.startOffset !== "number" || typeof root.endOffset !== "number") continue;
    if (root.count === 0) {
      deadRanges.push([root.startOffset, root.endOffset]); // whole body dead
      continue;
    }
    for (let i = 1; i < ranges.length; i++) {
      const r = ranges[i]!;
      if (r.count === 0 && typeof r.startOffset === "number" && typeof r.endOffset === "number") {
        deadRanges.push([r.startOffset, r.endOffset]);
      }
    }
  }
  return deadRanges;
}

/** Merge overlapping (sorted-by-start) ranges into a minimal disjoint set. */
function mergeRanges(ranges: Array<[number, number]>): Array<[number, number]> {
  const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  let dStart = -1;
  let dEnd = -1;
  for (const [s, e] of sorted) {
    if (s > dEnd) {
      if (dEnd > dStart) merged.push([dStart, dEnd]);
      dStart = s;
      dEnd = e;
    } else if (e > dEnd) {
      dEnd = e;
    }
  }
  if (dEnd > dStart) merged.push([dStart, dEnd]);
  return merged;
}

function parseScriptCoverage(s: CdpScriptCoverage, cut: TextCut): JsCoverageEntry | null {
  const rawUrl = typeof s.url === "string" ? s.url : "";
  if (!rawUrl) return null;
  const url = sanitizeCoverageUrl(rawUrl, cut);
  const total = scriptTotalSpan(s);
  const mergedDead = mergeRanges(collectDeadRanges(s));
  const deadBytes = mergedDead.reduce((sum, [s3, e3]) => sum + (e3 - s3), 0);
  const used = Math.max(0, total - deadBytes);
  const usagePercent = total === 0 ? 100 : Math.round((used / total) * 10000) / 100;
  const dead = mergedDead
    .slice(0, MAX_DEAD_RANGES_PER_SCRIPT)
    .map(([s5, e5]) => ({ start: s5, end: e5 }));
  const entry: JsCoverageEntry = { url, totalBytes: total, usedBytes: used, usagePercent };
  if (dead.length > 0) entry.deadRanges = dead;
  return entry;
}

function parseJsCoverageCapped(
  scripts: CdpScriptCoverage[],
  cut: TextCut,
): {
  entries: JsCoverageEntry[];
  truncated: number;
} {
  const entries: JsCoverageEntry[] = [];
  let truncated = 0;
  for (const s of scripts) {
    if (typeof s.url !== "string" || !s.url) continue;
    if (entries.length >= MAX_COVERAGE_ENTRIES) {
      truncated += 1;
      continue;
    }
    const entry = parseScriptCoverage(s, cut);
    if (entry) entries.push(entry);
  }
  return { entries, truncated };
}

export function parseJsCoverage(
  scripts: CdpScriptCoverage[],
  cut: TextCut = PLAIN_CUT,
): JsCoverageEntry[] {
  return parseJsCoverageCapped(scripts, cut).entries;
}

type CssUsageGroup = {
  used: Array<[number, number]>;
  dead: Array<[number, number]>;
  maxEnd: number;
};

function groupCssRuleUsage(ruleUsage: CdpRuleUsage[]): {
  byId: Map<string, CssUsageGroup>;
  truncated: number;
} {
  const byId = new Map<string, CssUsageGroup>();
  const droppedIds = new Set<string>();
  for (const r of ruleUsage) {
    const id = r.styleSheetId;
    if (!id) continue;
    let g = byId.get(id);
    if (!g) {
      if (byId.size >= MAX_COVERAGE_ENTRIES) {
        droppedIds.add(id);
        continue;
      }
      g = { used: [], dead: [], maxEnd: 0 };
      byId.set(id, g);
    }
    if (r.endOffset > g.maxEnd) g.maxEnd = r.endOffset;
    if (r.used) g.used.push([r.startOffset, r.endOffset]);
    else g.dead.push([r.startOffset, r.endOffset]);
  }
  return { byId, truncated: droppedIds.size };
}

function buildCssEntry(
  id: string,
  g: CssUsageGroup,
  hdr: CdpStyleSheetHeader | undefined,
  cut: TextCut,
): CssCoverageEntry {
  // Prefer the explicit header length when available; CDP sometimes reports 0
  // for inline stylesheets without sourceURL, so fall back to maxEnd.
  const total = hdr?.length && hdr.length > 0 ? hdr.length : g.maxEnd;
  let usedBytes = 0;
  for (const [s, e] of g.used) usedBytes += Math.max(0, e - s);
  const usagePercent = total === 0 ? 100 : Math.round((usedBytes / total) * 10000) / 100;
  const entry: CssCoverageEntry = {
    url: sanitizeCoverageUrl(hdr?.sourceURL || `inline:${id}`, cut),
    totalBytes: total,
    usedBytes,
    usedRules: g.used.length,
    totalRules: g.used.length + g.dead.length,
    usagePercent,
  };
  if (g.dead.length > 0) {
    entry.deadRules = g.dead
      .slice(0, MAX_DEAD_RANGES_PER_SCRIPT)
      .map(([s, e]) => ({ start: s, end: e }));
  }
  return entry;
}

/** Parse `CSS.stopRuleUsageTracking` output into per-stylesheet entries. */
function parseCssCoverageCapped(
  ruleUsage: CdpRuleUsage[],
  headers: Map<string, CdpStyleSheetHeader>,
  cut: TextCut,
): { entries: CssCoverageEntry[]; truncated: number } {
  const { byId, truncated } = groupCssRuleUsage(ruleUsage);
  const entries: CssCoverageEntry[] = [];
  for (const [id, g] of byId) {
    entries.push(buildCssEntry(id, g, headers.get(id), cut));
  }
  return { entries, truncated };
}

export function parseCssCoverage(
  ruleUsage: CdpRuleUsage[],
  headers: Map<string, CdpStyleSheetHeader>,
  cut: TextCut = PLAIN_CUT,
): CssCoverageEntry[] {
  return parseCssCoverageCapped(ruleUsage, headers, cut).entries;
}
