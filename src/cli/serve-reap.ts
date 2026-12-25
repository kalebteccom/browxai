// Opt-in idle session reaping for `browxai serve`.
//
// A long-lived daemon (`browxai serve --socket ...`) holds one browser process
// per open session. When an MCP client disconnects or crashes without calling
// `close_session`, those browsers would otherwise accumulate until daemon exit
// and block version drains (`serve-drain.ts`).
//
// `BROWX_SESSION_IDLE_REAP_MS` turns it on with an idle window in ms. Unset or
// `0` (the default) leaves every session open until it is closed. Reaping runs
// on an `unref()`'d interval and delegates to `SessionRegistry.closeMatching`,
// which skips any session with an in-flight tool call (`inflightCount > 0`).

export const SESSION_IDLE_REAP_ENV = "BROWX_SESSION_IDLE_REAP_MS";

/** Default idle threshold: 0, so no daemon session is reaped unless the
 *  operator sets one. A session an agent holds open across a long pause is
 *  not closed under it. */
export const DEFAULT_SESSION_IDLE_REAP_MS = 0;

/** Bounds for the periodic sweep cadence. */
export const MIN_REAP_INTERVAL_MS = 1_000;
export const MAX_REAP_INTERVAL_MS = 60_000;

export type IdleReapSetting =
  | { readonly on: true; readonly idleMs: number; readonly warning?: string }
  | { readonly on: false; readonly warning?: string };

/** Parse `BROWX_SESSION_IDLE_REAP_MS`. Off when unset, blank or `0`; a
 *  positive integer turns it on; a malformed value leaves it off with a warning. */
export function reapSetting(env: NodeJS.ProcessEnv): IdleReapSetting {
  const raw = env[SESSION_IDLE_REAP_ENV]?.trim();
  if (!raw || raw === "0") return { on: false };
  if (/^\d+$/.test(raw)) {
    const n = Number(raw);
    if (Number.isSafeInteger(n) && n > 0) return { on: true, idleMs: n };
  }
  return {
    on: false,
    warning: `${SESSION_IDLE_REAP_ENV}=${raw} is not a non-negative integer; idle sessions are not reaped`,
  };
}

/** Sweep cadence for a given idle threshold, clamped to [1s, 60s]. */
export function reapIntervalMs(idleMs: number): number {
  return Math.max(MIN_REAP_INTERVAL_MS, Math.min(MAX_REAP_INTERVAL_MS, Math.floor(idleMs / 2)));
}

/** A clock a test can drive: `every` runs `fn` each `ms` until cancelled. */
export interface ReapClock {
  every: (ms: number, fn: () => void) => () => void;
}

export const systemReapClock: ReapClock = {
  every: (ms, fn) => {
    const t = setInterval(fn, ms);
    // Idle reaping must never keep the daemon process alive on its own.
    t.unref();
    return () => clearInterval(t);
  },
};

export interface IdleReaperDeps {
  readonly idleMs: number;
  readonly reap: (idleMs: number) => Promise<string[]>;
  readonly onReaped: (sessionId: string) => void;
  readonly onError?: (err: unknown) => void;
  readonly clock?: ReapClock;
  readonly intervalMs?: number;
}

export interface IdleReaper {
  readonly sweep: () => Promise<string[]>;
  readonly stop: () => void;
}

export function startIdleReaper(deps: IdleReaperDeps): IdleReaper {
  const clock = deps.clock ?? systemReapClock;
  const intervalMs = deps.intervalMs ?? reapIntervalMs(deps.idleMs);
  let stopped = false;
  let running = false;

  const sweep = async (): Promise<string[]> => {
    if (stopped || running) return [];
    running = true;
    try {
      const closed = await deps.reap(deps.idleMs);
      for (const id of closed) deps.onReaped(id);
      return closed;
    } catch (err) {
      deps.onError?.(err);
      return [];
    } finally {
      running = false;
    }
  };

  const cancel = clock.every(intervalMs, () => {
    void sweep();
  });

  return {
    sweep,
    stop: () => {
      if (stopped) return;
      stopped = true;
      cancel();
    },
  };
}
