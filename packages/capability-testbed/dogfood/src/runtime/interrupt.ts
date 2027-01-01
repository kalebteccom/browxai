/** The part of `process` this module uses, so a test can stand in for it. */
export interface InterruptTarget {
  on(event: NodeJS.Signals, listener: () => void): unknown;
  off(event: NodeJS.Signals, listener: () => void): unknown;
  exit(code: number): void;
}

const EXIT_CODES = { SIGINT: 130, SIGTERM: 143 } as const;

/** On SIGINT or SIGTERM, run `stop` once and then exit with the signal's code.
 *  Returns a function that removes the listeners. */
export function onInterrupt(
  stop: () => Promise<void>,
  target: InterruptTarget = process,
): () => void {
  let stopping = false;
  const listen = (signal: keyof typeof EXIT_CODES): (() => void) => {
    const listener = (): void => {
      if (stopping) return;
      stopping = true;
      void stop()
        .catch(() => undefined)
        .then(() => target.exit(EXIT_CODES[signal]));
    };
    target.on(signal, listener);
    return () => target.off(signal, listener);
  };
  const removers = [listen("SIGINT"), listen("SIGTERM")];
  return () => {
    for (const remove of removers) remove();
  };
}
