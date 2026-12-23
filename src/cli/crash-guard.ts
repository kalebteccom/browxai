// What the server does with an error nothing caught. Node's default ends the process at
// once: every session dies without its teardown, and a HAR being recorded stays on disk
// with its cookies and authorization headers.
//
// - A rejected promise nobody awaited is logged and the server goes on. It is one
//   operation that failed (usually a browser call on a page that closed), and the other
//   sessions have nothing to do with it.
// - An exception thrown out of an event handler can leave shared state half changed, so
//   the server closes its sessions and exits 1 (`crash` in serve-exit.ts).

import { log as defaultLog } from "../util/logging.js";
import { errorText, type ServeExit } from "./serve-exit.js";

/** Stray rejections logged one by one. A page can cause them, so the rest are only
 *  announced once. */
export const MAX_LOGGED_REJECTIONS = 100;

export interface CrashGuardTarget {
  on(event: "uncaughtException" | "unhandledRejection", fn: (err: unknown) => void): unknown;
  readonly stderr: { on(event: "error", fn: () => void): unknown };
}

export function installCrashGuard(
  exit: Pick<ServeExit, "crash">,
  target: CrashGuardTarget = process,
  log: Pick<typeof defaultLog, "error"> = defaultLog,
): void {
  // The log goes to stderr. When its reader is gone, a write there fails, and logging
  // that failure would fail the same way without end.
  target.stderr.on("error", () => undefined);
  target.on("uncaughtException", (err) => exit.crash(err));
  let seen = 0;
  target.on("unhandledRejection", (reason) => {
    seen++;
    if (seen > MAX_LOGGED_REJECTIONS) return;
    log.error("an operation failed with nothing waiting for it; the server goes on", {
      error: errorText(reason),
      ...(seen === MAX_LOGGED_REJECTIONS ? { note: "later ones are not logged" } : {}),
    });
  });
}
