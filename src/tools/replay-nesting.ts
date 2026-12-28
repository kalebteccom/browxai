// Which replay logs already hold an enclosing tool call. `batch` and the
// composing tools run their inner calls through the same handlers, so an inner
// call is recorded beside the call that made it, and has to say so.

import { AsyncLocalStorage } from "node:async_hooks";

interface Frame {
  /** Replay logs that recorded this call or one around it. */
  readonly recordedIn: Set<object>;
  /** False once the call returned: work it left behind is not inside it. */
  open: boolean;
}

const frames = new AsyncLocalStorage<Frame>();

/** Run one tool call, so that the calls it makes can tell they are inside it. */
export async function inToolCall<T>(run: () => Promise<T>): Promise<T> {
  const outer = frames.getStore();
  const frame: Frame = {
    recordedIn: new Set(outer?.open ? outer.recordedIn : []),
    open: true,
  };
  try {
    return await frames.run(frame, run);
  } finally {
    frame.open = false;
  }
}

/** Note that the current call is being recorded in `log`. True when a call
 *  around it was recorded there too, which makes this one a nested call. */
export function enterRecordedCall(log: object): boolean {
  const frame = frames.getStore();
  if (!frame) return false;
  const nested = frame.recordedIn.has(log);
  frame.recordedIn.add(log);
  return nested;
}
