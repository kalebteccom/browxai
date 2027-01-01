// anti-wedge deadline.
//
// Several inner paths have no Playwright/CDP timeout (`page.evaluate`,
// CDP `send`, a wedged renderer). `withDeadline` races the operation against
// a timer so the *tool always returns* within the deadline. It cannot cancel
// a hung CDP send (the orphaned op settles/errors in the background) — but the
// agent is unblocked with a structured error instead of stalling forever.

export const DEFAULT_ACTION_TIMEOUT_MS = 5_000;
export const COLD_FIRST_NAVIGATE_TIMEOUT_MS = 15_000;
export const MIN_ACTION_TIMEOUT_MS = 1;
export const MAX_ACTION_TIMEOUT_MS = 3_600_000; // 1h hard ceiling

export class DeadlineError extends Error {
  public readonly label: string;
  public readonly ms: number;
  constructor(label: string, ms: number) {
    super(
      `anti-wedge timeout: "${label}" did not complete within ${ms}ms. ` +
        `Retry the call once. If snapshot, navigate or screenshot keep timing out on ` +
        `this session, it is wedged: call \`close_session\`, then \`open_session\` for a ` +
        `fresh one. Raise \`timeoutMs\` only for a single call you know is slow. ` +
        `A larger value does not recover a wedged session.`,
    );
    this.name = "DeadlineError";
    this.label = label;
    this.ms = ms;
  }
}

/**
 * Clamp a requested timeout into [MIN, MAX]. Returns the effective value plus
 * an optional warning when the request was out of range (so the tool can
 * surface "you asked for an insane timeout; clamped").
 */
export function clampTimeout(
  requested: number | undefined,
  fallback: number,
): {
  ms: number;
  warning?: string;
} {
  const safeFallback = Number.isFinite(fallback) ? fallback : DEFAULT_ACTION_TIMEOUT_MS;
  const raw = requested !== undefined && !Number.isNaN(requested) ? requested : safeFallback;
  if (raw > MAX_ACTION_TIMEOUT_MS) {
    return {
      ms: MAX_ACTION_TIMEOUT_MS,
      warning:
        `timeoutMs=${raw} exceeds the 1h hard ceiling, so it was clamped to ${MAX_ACTION_TIMEOUT_MS}ms. ` +
        `A multi-minute action timeout is essentially always a mistake (a real ` +
        `op completes in well under 5s; longer means a no-op/wedge).`,
    };
  }
  if (raw < MIN_ACTION_TIMEOUT_MS) return { ms: MIN_ACTION_TIMEOUT_MS };
  return { ms: raw };
}

/**
 * Resolve the effective anti-wedge deadline for `navigate`. A session's first
 * navigation off `about:blank` gets a cold-start floor of
 * `COLD_FIRST_NAVIGATE_TIMEOUT_MS` when the caller passed no explicit
 * `timeoutMs` and the configured `fallback` was not lowered below
 * `DEFAULT_ACTION_TIMEOUT_MS`. Warm navigations, explicit `timeoutMs`, and
 * lowered configured budgets behave like `clampTimeout`.
 */
export function resolveNavigateTimeout(
  requested: number | undefined,
  fallback: number,
  coldFirstNavigate: boolean,
): {
  ms: number;
  warning?: string;
} {
  if (coldFirstNavigate && requested === undefined && fallback >= DEFAULT_ACTION_TIMEOUT_MS) {
    return clampTimeout(undefined, Math.max(fallback, COLD_FIRST_NAVIGATE_TIMEOUT_MS));
  }
  return clampTimeout(requested, fallback);
}

/** Signed 32-bit int ceiling for Node's `setTimeout` (higher values overflow to 1 ms). */
const MAX_TIMER_MS = 0x7fff_ffff;

/**
 * Race `p` against `ms`. Rejects with `DeadlineError` on expiry. The timer is
 * always cleared (no leaked handles) whichever side wins.
 */
export function withDeadline<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  const safeMs = Number.isFinite(ms)
    ? Math.min(Math.max(0, ms), MAX_TIMER_MS)
    : ms === Number.POSITIVE_INFINITY
      ? MAX_ACTION_TIMEOUT_MS
      : DEFAULT_ACTION_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new DeadlineError(label, safeMs)), safeMs);
  });
  return Promise.race([p, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/** How long a trace may take to send the rest of its events after `Tracing.end`. */
const TRACE_FLUSH_MS = 30_000;

/** Wait for a trace's `Tracing.tracingComplete`, for at most `TRACE_FLUSH_MS`. Leaves no
 *  timer behind. Never throws. */
export async function traceFlushed(complete: Promise<void>): Promise<void> {
  await withDeadline(complete, TRACE_FLUSH_MS, "trace-flush").catch(() => undefined);
}

/** How long teardown waits for one answer from a page. */
export const TEARDOWN_PAGE_CALL_MS = 1_000;

/** How long a best-effort per-page init-script injection during session
 *  post-wiring may wait before skipping that page. */
export const POST_WIRE_PAGE_CALL_MS = 2_000;

/** Wait for a clean-up call the page has to answer, such as removing a CDP
 *  binding, for at most `TEARDOWN_PAGE_CALL_MS`. A page stuck in a loop never
 *  answers, and the close that follows ends the call anyway. Detaching a page's CDP
 *  session is such a call: Playwright first sends the page
 *  `Runtime.runIfWaitingForDebugger` and waits for the answer. Never throws. */
export async function teardownCall(p: Promise<unknown>): Promise<void> {
  await withDeadline(p, TEARDOWN_PAGE_CALL_MS, "teardown").catch(() => undefined);
}

/** Run a best-effort per-page injection/probe with a bounded deadline so a hung
 *  tab cannot stall session startup forever. Calls `onTimeout` if the deadline
 *  fires, and swallows rejections. Never throws. */
export async function boundPageCall(
  p: Promise<unknown>,
  label: string,
  onTimeout?: (err: DeadlineError) => void,
  ms: number = POST_WIRE_PAGE_CALL_MS,
): Promise<void> {
  try {
    await withDeadline(p, ms, label);
  } catch (err) {
    if (err instanceof DeadlineError) onTimeout?.(err);
  }
}
