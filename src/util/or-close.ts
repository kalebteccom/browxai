// A browser that launched has to be closed when a later step of opening its session
// fails. Nobody holds a handle to it by then, so it would run, with its profile locked,
// until the server stops.

export const OR_CLOSE_TIMEOUT_MS = 5_000;

/** Call `owner.close()` with a timeout bound, clearing the timer on completion
 *  so a hung close never stalls teardown or throws. The timer stays reffed for
 *  the short bounded window so an awaited shutdown/error path still settles
 *  and rethrows even if no other event-loop handle remains. */
export async function boundedClose(
  owner: { close(): Promise<unknown> },
  timeoutMs: number = OR_CLOSE_TIMEOUT_MS,
): Promise<void> {
  const safeMs = Number.isFinite(timeoutMs) ? Math.max(0, timeoutMs) : OR_CLOSE_TIMEOUT_MS;
  let closePromise: Promise<unknown>;
  try {
    closePromise = Promise.resolve(owner.close());
  } catch {
    return;
  }
  const settled = closePromise.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, safeMs);
  });
  try {
    await Promise.race([settled, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Run `step`, and close `owner` (bounded by `timeoutMs`) when it fails. The
 *  step's own error is thrown. */
export async function orClose<T>(
  owner: { close(): Promise<unknown> },
  step: () => Promise<T>,
  timeoutMs: number = OR_CLOSE_TIMEOUT_MS,
): Promise<T> {
  try {
    return await step();
  } catch (err) {
    await boundedClose(owner, timeoutMs);
    throw err;
  }
}
