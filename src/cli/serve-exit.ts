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
// before. An uncaught exception runs the same bounded stop and exits 1
// (crash-guard.ts). The process exits once. The stdio server exits the same way.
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
import { sanitizeUrlsInText } from "../util/url-sanitizer.js";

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
  /** The only client of a stdio server went away. */
  clientGone: (why: string) => void;
  /** An exception nothing caught. Sessions are closed first, so a HAR being recorded is
   *  scrubbed, and the exit is 1, which a job manager restarts. */
  crash: (err: unknown) => void;
  /** The idle drain asked for an exit with `code`. */
  drain: (code: number) => void;
}

/** An error as one log field, with the stack when it has one. A browser error can quote
 *  the page's URL, so URLs lose their query, fragment and userinfo. */
export function errorText(err: unknown): string {
  return sanitizeUrlsInText(err instanceof Error ? (err.stack ?? err.message) : String(err));
}

export function serveExit(deps: ServeExitDeps): ServeExit {
  const clock = deps.clock ?? systemExitClock;
  const log = deps.log ?? defaultLog;
  let stopping = false;
  let exited = false;
  /** The stop began when the client went away, and no signal has come since. */
  let waitsForSignal = false;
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

  /** Shut down and exit with `code`, within SIGNAL_EXIT_BOUND_MS. */
  const stopWithin = (code: number): void => {
    stopping = true;
    startedAt = clock.now();
    cancelBound = clock.after(SIGNAL_EXIT_BOUND_MS, () => {
      log.warn(
        `shutdown did not finish in ${SIGNAL_EXIT_BOUND_MS / 1000} seconds, so the server exits ${code} without it`,
      );
      finish(code);
    });
    runShutdown().then(
      () => finish(code),
      (err: unknown) => {
        log.error(`shutdown failed; the server exits ${code}`, {
          error: sanitizeUrlsInText(err instanceof Error ? err.message : String(err)),
          ms: clock.now() - startedAt,
        });
        finish(code);
      },
    );
  };

  return {
    signal: (sig) => {
      if (exited) return;
      if (waitsForSignal) {
        // An MCP client closes standard input, then sends SIGTERM 2 seconds later. That
        // signal asks for the stop already running, so it does not cut it short.
        waitsForSignal = false;
        log.info(`shutdown (${sig}), already stopping`);
        return;
      }
      if (stopping) {
        log.info(`shutdown (${sig}) during a stop, exiting now`);
        finish(0);
        return;
      }
      log.info(`shutdown (${sig})`);
      stopWithin(0);
    },
    clientGone: (why) => {
      if (stopping || exited) return;
      log.info(`shutdown (the client is gone: ${why})`);
      waitsForSignal = true;
      stopWithin(0);
    },
    crash: (err) => {
      log.error("uncaught exception", { error: errorText(err) });
      if (stopping || exited) return;
      log.error("the server closes its sessions and exits 1");
      stopWithin(1);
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
