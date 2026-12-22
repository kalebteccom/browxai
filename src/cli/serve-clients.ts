// How `browxai serve` lets go of its socket clients when it stops. A client that
// stopped reading (suspended, wedged) never drains what the daemon queued for it, and
// one that never hangs up keeps its socket half open. Neither may hold the shutdown:
// session teardown runs after this, and it is what scrubs a HAR being recorded.

import type { Duplex } from "node:stream";

/** Longest a stopping daemon waits for one client to take its queued output. */
export const CLIENT_CLOSE_BOUND_MS = 1_000;

export interface ServeClient {
  readonly stream: Duplex;
  /** Close the MCP connection. Resolves once the queued output is flushed. */
  readonly close: () => Promise<void>;
}

/** Close every client at once, waiting at most `boundMs` in total, then destroy
 *  every stream in `streams`. `streams` also holds connections still being set up,
 *  which have no `ServeClient` yet. Never rejects. */
export async function closeClients(
  clients: Iterable<ServeClient>,
  streams: Iterable<Duplex>,
  boundMs: number = CLIENT_CLOSE_BOUND_MS,
): Promise<void> {
  const closing = Promise.allSettled([...clients].map((c) => c.close()));
  let timer: NodeJS.Timeout | undefined;
  const bound = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, boundMs);
  });
  await Promise.race([closing, bound]);
  clearTimeout(timer);
  for (const stream of [...streams]) stream.destroy();
}
