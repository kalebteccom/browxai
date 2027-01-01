// `screenshot_schedule` — periodic screenshot captures at a fixed interval,
// stopped by a hard count or a wall-clock duration. Sibling of
// `screenshot_on` (event-driven). The controller itself is browser-agnostic:
// the *snap* function is injected, so the policy (cadence + stop) and the
// path-write side stay independently unit-testable.
//
// Anti-wedge: every call is bounded — either `count` OR `durationMs` must be
// supplied (mutually exclusive), so an unbounded interval-fire-forever loop
// can't exist. The outer MCP handler additionally wraps the controller in
// `withDeadline` against the action-timeout so the call returns even if a
// single `snap` wedges. Capability `file-io` (the bytes hit disk).

import { statSync } from "node:fs";
import { join, resolve as resolvePath } from "node:path";
import { resolveWorkspaceWritePath } from "../session/storage.js";
import { safePathId } from "../util/filename-chars.js";
import { ensurePrivateParent, writePrivateFile } from "../util/private-write.js";

export const MIN_INTERVAL_MS = 100;
export const MAX_INTERVAL_MS = 60_000;
/** Hard cap on total planned schedule duration (1 hour), enforced for both
 *  `durationMs` and `count * everyMs`. */
export const MAX_DURATION_MS = 3_600_000;
/** Hard cap on captures-per-call. The schedule is already bounded by
 *  count/durationMs; this is a belt-and-braces ceiling so a 100ms cadence over
 *  the 1h action-timeout ceiling can't blow up disk space in one call. */
export const MAX_CAPTURES_PER_CALL = 1000;

export interface ScheduleArgs {
  everyMs: number;
  /** Mutually exclusive with `durationMs`. */
  count?: number;
  /** Mutually exclusive with `count`. */
  durationMs?: number;
  /** Destination directory (workspace-rooted). Defaulted by the server
   *  handler before this layer ever sees it (so the controller's contract
   *  stays "give me a resolved dir"). */
  intoDir: string;
  /** Image format — `"png"` (default) or `"jpeg"`. Recorded in each file's
   *  extension so the caller can spot the format from the dir alone. */
  format?: "png" | "jpeg";
}

export interface ScheduleResult {
  intoDir: string;
  count: number;
  capturedAt: number[];
  paths: string[];
  warnings: string[];
}

function validateDuration(everyMs: number, durationMs: number): void {
  if (!Number.isFinite(durationMs) || durationMs < everyMs || durationMs > MAX_DURATION_MS) {
    throw new Error(
      `screenshot_schedule: \`durationMs\` must be in [everyMs (${everyMs}), ${MAX_DURATION_MS}], got durationMs=${durationMs}`,
    );
  }
}

/** Validate the shape; throw early so the MCP handler can return a structured
 *  error before any disk write. */
export function validateScheduleArgs(args: ScheduleArgs): void {
  if (
    !Number.isFinite(args.everyMs) ||
    args.everyMs < MIN_INTERVAL_MS ||
    args.everyMs > MAX_INTERVAL_MS
  ) {
    throw new Error(
      `screenshot_schedule: \`everyMs\` must be in [${MIN_INTERVAL_MS}, ${MAX_INTERVAL_MS}] — got ${args.everyMs}`,
    );
  }
  const hasCount = typeof args.count === "number";
  const hasDuration = typeof args.durationMs === "number";
  if (hasCount === hasDuration) {
    throw new Error(
      hasCount
        ? `screenshot_schedule: \`count\` and \`durationMs\` are mutually exclusive; pass exactly one`
        : `screenshot_schedule: pass either \`count\` (N captures) or \`durationMs\` (window length, ms); unbounded schedules are refused`,
    );
  }
  if (
    hasCount &&
    (!Number.isInteger(args.count) ||
      (args.count as number) < 1 ||
      (args.count as number) > MAX_CAPTURES_PER_CALL)
  ) {
    throw new Error(
      `screenshot_schedule: \`count\` must be an integer in [1, ${MAX_CAPTURES_PER_CALL}] — got ${args.count}`,
    );
  }
  if (hasCount && (args.count as number) * args.everyMs > MAX_DURATION_MS) {
    const plannedMs = (args.count as number) * args.everyMs;
    throw new Error(
      `screenshot_schedule: planned duration count * everyMs (${plannedMs}ms) exceeds MAX_DURATION_MS (${MAX_DURATION_MS}ms)`,
    );
  }
  if (hasDuration) validateDuration(args.everyMs, args.durationMs as number);
}

/** Inject a `snap()` for tests; the real wiring passes a closure over
 *  Playwright's `page.screenshot()`. Returns the encoded bytes. */
export type SnapFn = () => Promise<Buffer>;

/** Injectable timing seam (real impl uses `setTimeout` + `Date.now`). */
export interface ScheduleClock {
  now(): number;
  /** Sleep for `ms`. Returns when the timer fires or `signal` aborts; never rejects. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

const REAL_CLOCK: ScheduleClock = {
  now: () => Date.now(),
  sleep: (ms, signal) =>
    new Promise((resolve) => {
      if (signal?.aborted) {
        resolve();
        return;
      }
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(
        () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        },
        Math.max(0, ms),
      );
      signal?.addEventListener("abort", onAbort, { once: true });
    }),
};

/** Sleep using `clock`, unblocking immediately if `signal` aborts (even for
 *  custom test clocks that ignore `signal`). */
async function sleepAbortable(
  clock: ScheduleClock,
  ms: number,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) return true;
  if (!signal) {
    await clock.sleep(ms);
    return false;
  }
  await new Promise<void>((resolve) => {
    const onAbort = () => resolve();
    signal.addEventListener("abort", onAbort, { once: true });
    void clock.sleep(ms, signal).then(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    });
  });
  return signal.aborted;
}

/** Run the schedule. The caller is responsible for the outer `withDeadline`
 *  wrap (anti-wedge), and supplies `workspaceRoot` so `intoDir` resolves
 *  inside `$BROWX_WORKSPACE`. */
/** Attempt one capture; on failure surface a warning and return null (a single
 *  transient hiccup shouldn't poison the whole window). */
async function tryCapture(snap: SnapFn, i: number, warnings: string[]): Promise<Buffer | null> {
  try {
    return await snap();
  } catch (err) {
    warnings.push(`capture ${i}: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

/** Sleep until the next scheduled tick (drift-tolerant: anchored to the capture
 *  start, so a slow snap still fires the next tick on-cadence). Returns true when
 *  the window has ended (caller should break). */
async function cadenceSleep(
  clock: ScheduleClock,
  captureStart: number,
  opts: { everyMs: number; hasCount: boolean; windowEndMs: number; signal?: AbortSignal },
): Promise<boolean> {
  const sleepMs = Math.max(0, captureStart + opts.everyMs - clock.now());
  if (!opts.hasCount && clock.now() + sleepMs >= opts.windowEndMs) {
    await sleepAbortable(clock, Math.max(0, opts.windowEndMs - clock.now()), opts.signal);
    return true;
  }
  return await sleepAbortable(clock, sleepMs, opts.signal);
}

interface ScheduleRunContext {
  snap: SnapFn;
  clock: ScheduleClock;
  resolvedDir: string;
  ext: string;
  tStart: number;
  everyMs: number;
  hasCount: boolean;
  targetCount: number;
  windowEndMs: number;
  signal?: AbortSignal;
  paths: string[];
  capturedAt: number[];
  warnings: string[];
}

/** Run one capture iteration and sleep until the next cadence tick. Returns
 *  false when the schedule should stop. */
async function runScheduleStep(ctx: ScheduleRunContext, i: number): Promise<boolean> {
  if (ctx.paths.length >= MAX_CAPTURES_PER_CALL) {
    ctx.warnings.push(
      `reached MAX_CAPTURES_PER_CALL=${MAX_CAPTURES_PER_CALL}; schedule stopped early`,
    );
    return false;
  }
  const t = ctx.clock.now();
  const buf = await tryCapture(ctx.snap, i, ctx.warnings);
  if (ctx.signal?.aborted) return false;
  if (buf === null) {
    if (i + 1 < ctx.targetCount && ctx.clock.now() < ctx.windowEndMs) {
      return !(await sleepAbortable(ctx.clock, Math.max(0, ctx.everyMs), ctx.signal));
    }
    return false;
  }
  const ts = ctx.clock.now() - ctx.tStart;
  // `p` inherits its $BROWX_WORKSPACE-rooted dir from `resolvedDir`.
  const p = join(ctx.resolvedDir, `${String(i).padStart(4, "0")}-${ts}.${ctx.ext}`);
  writePrivateFile(p, buf);
  ctx.paths.push(p);
  ctx.capturedAt.push(ts);
  if (i + 1 >= ctx.targetCount) return false;
  return !(await cadenceSleep(ctx.clock, t, {
    everyMs: ctx.everyMs,
    hasCount: ctx.hasCount,
    windowEndMs: ctx.windowEndMs,
    signal: ctx.signal,
  }));
}

export async function runSchedule(
  snap: SnapFn,
  args: ScheduleArgs,
  workspaceRoot: string,
  clock: ScheduleClock = REAL_CLOCK,
  signal?: AbortSignal,
): Promise<ScheduleResult> {
  validateScheduleArgs(args);

  // Resolve + create the target dir under $BROWX_WORKSPACE. `resolveWorkspacePath`
  // rejects path-escape attempts before any byte hits disk (same chokepoint as
  // `screenshot({path})`).
  const resolvedDir = resolveWorkspaceWritePath(workspaceRoot, args.intoDir, "screenshot_schedule");
  ensurePrivateParent(resolvedDir);

  const ext = (args.format ?? "png") === "jpeg" ? "jpg" : "png";
  const hasCount = typeof args.count === "number";
  const tStart = clock.now();
  const ctx: ScheduleRunContext = {
    snap,
    clock,
    resolvedDir,
    ext,
    tStart,
    everyMs: args.everyMs,
    hasCount,
    targetCount: hasCount ? (args.count as number) : MAX_CAPTURES_PER_CALL,
    windowEndMs: hasCount ? Number.POSITIVE_INFINITY : tStart + (args.durationMs as number),
    signal,
    paths: [],
    capturedAt: [],
    warnings: [],
  };

  // cap: bounded by targetCount <= MAX_CAPTURES_PER_CALL, windowEndMs, and signal.
  for (let i = 0; i < ctx.targetCount; i++) {
    if (clock.now() >= ctx.windowEndMs || signal?.aborted) break;
    if (!(await runScheduleStep(ctx, i))) break;
  }
  if (signal?.aborted) {
    ctx.warnings.push("screenshot_schedule aborted: session closed or deadline reached");
  }

  return {
    intoDir: resolvePath(resolvedDir),
    count: ctx.paths.length,
    capturedAt: ctx.capturedAt,
    paths: ctx.paths,
    warnings: ctx.warnings,
  };
}

/** Default `intoDir` shape — `screenshots/<sessionId>-<isoTs>/`. The MCP
 *  handler joins this against `$BROWX_WORKSPACE` via `resolveWorkspacePath`,
 *  same as a user-supplied path. ISO timestamp uses `:` / `.` → `-` so the
 *  path is filesystem-friendly on every platform. */
export function defaultScheduleDir(sessionId: string, now: Date = new Date()): string {
  const safe = safePathId(sessionId);
  const ts = now.toISOString().replace(/[:.]/g, "-");
  return `screenshots/${safe}-${ts}`;
}

/** Shared dir-creation helper — re-used by `screenshot_on`. Rooted inside
 *  $BROWX_WORKSPACE (path escape is rejected by `resolveWorkspacePath`). */
export function ensureWorkspaceDir(workspaceRoot: string, intoDir: string, tool: string): string {
  const resolved = resolveWorkspaceWritePath(workspaceRoot, intoDir, tool);
  // $BROWX_WORKSPACE-rooted by construction (resolveWorkspacePath above).
  ensurePrivateParent(resolved);
  return resolved;
}

/** Stat helper used by the result envelope — best-effort byte count per file. */
export function fileBytes(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}
