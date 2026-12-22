// A browser that launched has to be closed when a later step of opening its session
// fails. Nobody holds a handle to it by then, so it would run, with its profile locked,
// until the server stops.

/** Run `step`, and close `owner` when it fails. The step's own error is thrown. */
export async function orClose<T>(
  owner: { close(): Promise<unknown> },
  step: () => Promise<T>,
): Promise<T> {
  try {
    return await step();
  } catch (err) {
    await owner.close().catch(() => undefined);
    throw err;
  }
}
