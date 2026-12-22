// How `browxai serve` exits. A job manager stops the daemon with SIGTERM
// (`launchctl stop`, `systemctl stop`) and a terminal with SIGINT. The macOS
// login agent has `KeepAlive` with `SuccessfulExit` false, so launchd starts
// the daemon again after any exit that is not 0, a signalled exit included.
// A stop that hung in `shutdown()` until launchd killed it would then start a
// daemon in the middle of an app swap.
//
// So a stop by signal always exits 0, within SIGNAL_EXIT_BOUND_MS: when
// `shutdown()` resolves, when it rejects (the error is logged), and when it
// hangs (the timer fires). A second signal during the stop exits 0 at once,
// and so does a signal while the idle drain is stopping the daemon. The idle
// drain keeps its own code (75, serve-drain.ts) and waits for `shutdown()` as
// before. The process exits once.
//
// Sessions are torn down at the same time, so the bound covers the slowest one,
// with a wedged page and a HAR recording:
//
//   1 s   the socket clients (CLIENT_CLOSE_BOUND_MS)
//   9 s   the page calls before and after the close (TEARDOWN_PAGE_CALL_MS each)
//   5 s   Playwright's HAR stop (HAR_STOP_DEADLINE_MS)
//   5 s   the browser close, which has no deadline of its own
//   10 s  the HAR write after the close (HAR_WRITE_DEADLINE_MS)
//
// The other 5 seconds are for the scrub, which runs on this thread. A teardown
// that needs longer than all of it is cut off. Whatever ends the process, the
// HARs that are not scrubbed by then are named in a warning. The login agent's
// plist sets `ExitTimeOut` above this bound (macos/launchagent.plist.in):
// launchd's default is shorter.

import { unfinishedHarRecordings } from "../page/har-active.js";
import { log as defaultLog } from "../util/logging.js";

export const SIGNAL_EXIT_BOUND_MS = 35_000;

/** A clock a test can drive: `after` runs `fn` once after `ms` unless cancelled. */
export interface ExitClock {
  now: () => number;
  after: (ms: number, fn: () => void) => () => void;
}

export const systemExitClock: ExitClock = {
  now: Date.now,
  after: (ms, fn) => {
    const t = setTimeout(fn, ms);
    // The bound never keeps a process alive on its own.
    t.unref();
    return () => clearTimeout(t);
  },
};

type Log = Pick<typeof defaultLog, "info" | "warn" | "error">;

export interface ServeExitDeps {
  shutdown: () => Promise<void>;
  exit: (code: number) => void;
  clock?: ExitClock;
  log?: Log;
}

/** Call `onSignal` with the signal name on every SIGINT or SIGTERM, and on
 *  Windows also on SIGBREAK, which Ctrl+Break and a console close send to a
 *  Node process there. */
export function onShutdownSignals(
  onSignal: (sig: string) => void,
  platform: NodeJS.Platform = process.platform,
  target: Pick<NodeJS.Process, "on"> = process,
): void {
  target.on("SIGINT", () => onSignal("SIGINT"));
  target.on("SIGTERM", () => onSignal("SIGTERM"));
  if (platform === "win32") target.on("SIGBREAK", () => onSignal("SIGBREAK"));
}

export interface ServeExit {
  /** SIGTERM, SIGINT or (Windows) SIGBREAK arrived. */
  signal: (sig: string) => void;
  /** The idle drain asked for an exit with `code`. */
  drain: (code: number) => void;
}

export function serveExit(deps: ServeExitDeps): ServeExit {
  const clock = deps.clock ?? systemExitClock;
  const log = deps.log ?? defaultLog;
  let stopping = false;
  let exited = false;
  let cancelBound: (() => void) | undefined;
  let startedAt = 0;

  const finish = (code: number): void => {
    if (exited) return;
    exited = true;
    cancelBound?.();
    for (const path of unfinishedHarRecordings()) {
      log.warn(
        `HAR "${path}" is not scrubbed and the daemon is exiting. It and any body files next to it may hold cookies, authorization headers and secrets in clear: check or delete the files.`,
      );
    }
    deps.exit(code);
  };

  const runShutdown = (): Promise<void> => Promise.resolve().then(() => deps.shutdown());

  return {
    signal: (sig) => {
      if (exited) return;
      if (stopping) {
        log.info(`serve shutdown (${sig}) during a stop, exiting now`);
        finish(0);
        return;
      }
      stopping = true;
      startedAt = clock.now();
      log.info(`serve shutdown (${sig})`);
      cancelBound = clock.after(SIGNAL_EXIT_BOUND_MS, () => {
        log.warn(
          `serve shutdown did not finish in ${SIGNAL_EXIT_BOUND_MS / 1000} seconds, so the daemon exits 0 without it`,
        );
        finish(0);
      });
      runShutdown().then(
        () => finish(0),
        (err: unknown) => {
          log.error("serve shutdown failed; the daemon exits 0 because a signal stopped it", {
            error: err instanceof Error ? err.message : String(err),
            ms: clock.now() - startedAt,
          });
          finish(0);
        },
      );
    },
    drain: (code) => {
      if (stopping || exited) return;
      stopping = true;
      void runShutdown()
        .catch(() => undefined)
        .finally(() => finish(code));
    },
  };
}
